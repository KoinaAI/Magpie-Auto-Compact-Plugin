# Magpie Pirten Auto Compact

在同一条 Codex 对话里持续执行长任务。默认匹配 `https://free.pirten.com`，当窗口内普通模型请求次数达到 **78 次**且有普通请求成功返回，或输入量达到 **180,000 tokens** 时，插件通知 Codex 执行原生压缩。两个条件满足一个即可。压缩后沿用原聊天继续，插件持久化窗口计数和可选的 ID 轮换状态。插件页面可以配置多个 Provider 规则，并分别开关原生压缩、历史裁剪和完整 ID 轮换。

## 安装

在插件目录中运行以下命令。插件使用 Magpie 的 Bun 宿主和网关中间件，无需安装 npm 依赖。请注册整个目录，单独添加 JS 文件会缺少持久计数和 Provider 入口。

```sh
magpie plugin add "$PWD"
magpie plugin list --json
```

macOS 如果找不到 `magpie` 命令，可以在当前终端先定义下面的函数。

```sh
magpie() { /Applications/magpie.app/Contents/MacOS/magpie "$@"; }
```

插件提供两个 Bun 异步回调（`onRequest` 和 `onResponse`）、四个网关中间件回调和一个 `Pirten 自动压缩` 页面。后续命令都假定当前目录仍是插件目录。若已注册旧版单文件插件或其他自动压缩插件，请检查是否存在重复处理。

在 Magpie 的插件页面打开 `Pirten 自动压缩`，可以编辑生效的 Provider 列表。每条规则填写 Provider ID 或完整 API origin，并可以填写对应的模型前缀。页面使用 Magpie 的 `_magpie/bridge.js`、`magpie.ready`、`magpie.onTheme` 和 `magpie.options.get/set`，不读取用量、会话或本地文件，因此没有额外权限。

「Codex 原生压缩」控制持久计数、用量校准及达限信号。「本地历史裁剪兜底」和「按上下文窗口轮换 ID」可以分别启用。只开裁剪时也可设置轮数和输入阈值。单独开启轮换只需持久化轮换种子。三个选项都关闭时，异步回调跳过状态读写，网关仍处理普通请求的轮次超限错误。

### 使用已有 Provider

默认直接使用已有的 Pirten Provider。无需再次登录，ID 轮换默认关闭。要改为按 Magpie 中的 Provider ID 精确匹配，可将 `my-provider` 换成实际 ID。

```sh
magpie plugin options "$PWD" '{"match":"my-provider","turnLimit":80,"tokenLimit":200000}'
```

选项按整组保存，更新时请一起保留其他自定义项。以下命令恢复默认匹配和阈值。

```sh
magpie plugin options "$PWD" '{"match":"https://free.pirten.com","turnLimit":78,"tokenLimit":180000,"rotateIds":false}'
```

### 同步轮换请求头和请求体中的 ID

普通 Magpie 中间件能改写请求体，但标准 Codex 的会话请求头可能由网关原样转发。需要两边一致时，使用本插件提供的 **`pirten-compact`** 入口。它运行在 Magpie 内，无需额外启动代理。

1. 将示例中的 `gpt-5.4` 换成服务商实际支持的模型 ID。多个模型用 JSON 数组列出。
2. 执行以下命令，在 Magpie 的交互提示中输入该站点的 API Key。请勿把密钥写入插件选项。
3. 在 Codex 选择 Magpie 显示的 `pirten-compact/模型ID`。如果已有同名本地 Provider，请以 `magpie providers` 列出的实际名称为准。

```sh
magpie plugin options "$PWD" '{"match":"https://free.pirten.com","rotateIds":true,"transportModels":["gpt-5.4"]}'
magpie plugin login pirten-compact api
magpie providers
```

只想关闭轮换并继续用这个入口时，保留模型列表，改用下列配置。

```sh
magpie plugin options "$PWD" '{"match":"https://free.pirten.com","rotateIds":false,"transportModels":["gpt-5.4"]}'
```

- 开启后，第一个窗口就使用随机种子派生的上游 ID。同一窗口的正常请求、重试和摘要请求保持相同映射。Codex 完成压缩并推进窗口后，下一次普通请求换一组 ID。客户端本地线程不变。
- 同步的字段包括 `session_id`、`thread_id`、`window_id`、`context_window_id`、关联的 `prompt_cache_key`，以及 `Session-Id`、`Thread-Id`、`X-Codex-Window-Id`、`X-Codex-Turn-Metadata`。工具调用 ID 和用户正文保留。切换窗口时可能失去上游提示缓存。
- 只开启 `rotateIds`、不配置 `transportModels` 时，已有 Provider 仅改写请求体，HTTP 头可能仍带原 ID。启用专用入口后，轮换只对该入口生效，回退到普通 Provider 时保留原 ID。
- 专用入口使用 OpenAI Responses 和 Bearer API Key。登录和路由都取 `providerRules[0].match`。仅当省略 `providerRules` 时才读取顶层 `match`。第一条规则必须是 HTTPS 地址，本地测试允许 `http://127.0.0.1` 或 `http://[::1]` 加可选端口。地址需去掉凭据、查询参数和片段。只写 origin 时路径默认为 `/v1`，也可填写完整 API 基址。更换基址后需重新登录。

## 配置

| 选项 | 默认值 | 含义 |
| --- | --- | --- |
| `match` | `https://free.pirten.com` | 单 Provider 的 ID 或 URL。URL 匹配要求协议、域名和非默认端口相同，忽略路径。 |
| `providerRules` | 由单条配置推导 | 多条 `{ "match": "…", "modelPrefix": "…" }` 组成的数组。配置数组后优先使用数组内的规则。 |
| `modelPrefix` | 从 `match` 推导 | 默认 Pirten URL 用 `pirten/`，Provider ID 默认用该 ID 加斜线。其他 URL 需指定前缀。对带命名空间的模型，`pirten` 与 `pirten/` 等效，也可填 `pirten/gpt-` 限定系列。 |
| `turnLimit` | `78` | 78 至 80 的整数。一次普通模型请求计一次，工具执行后的下一次模型请求也计数。 |
| `tokenLimit` | `180000` | 180000 至 200000 的整数。上游 `usage.input_tokens` 或请求体估算值任一达限就触发。 |
| `modelItemLimit` | `0` | 默认关闭。填 1 至 100000 的整数启用额外保护，统计历史和本次成功输出中的助手消息、推理项、工具调用和条目引用。并行工具较多时可能早于轮次阈值触发。 |
| `historyRecovery` | `true` | 通过当前窗口历史补算安装前或停用期间的回复组。 |
| `rotateIds` | `false` | 按 Codex 的原生上下文窗口轮换上游标识。 |
| `autoCompact` | `true` | 是否通过成功响应通知 Codex 执行原生压缩。关闭后可单独使用本地历史裁剪。 |
| `fallbackTrim` | `true` | 缺少原生标记、关闭原生压缩、完整请求过大或文本摘要失败后重试时，尝试缩短历史。 |
| `transportModels` | `[]` | 非空时注册专用 Provider。填写上游模型 ID 数组，省略 Magpie 路由前缀。ID 中禁止空白、逗号、控制字符，保留名 `__proto__`、`constructor`、`prototype` 无效。 |
| `stateDirectory` | `$XDG_CONFIG_HOME/magpie/pirten-auto-compact/`，未设置时为 `~/.config/magpie/pirten-auto-compact/` | 存储计数、最近一次输入用量校准值及可选的本地随机种子。也可指定可写的绝对路径。 |
| `signalTokens` | `1000000` | 告知 Codex 需要压缩的 `usage.total_tokens` 值，需高于客户端的自动压缩阈值。 |

超出范围的轮次和输入阈值回落到默认值。兼容旧选项 `turnThreshold`、`tokenThreshold`，新名称优先。

## 工作方式与限制

| 执行位置 | 职责 |
| --- | --- |
| [Bun 异步 onRequest / onResponse](./pirten.hooks.mjs) | 在路由前按网关 key ID、Provider 模型前缀、会话、线程和窗口持久计数，并用成功回复的实际输入用量校准下一请求。 |
| [中间件 onRequest](./pirten.middleware.js) | 将内部计数标记移入本次请求的 `ctx.state`，发给上游前删除标记。 |
| 中间件 onProvider | 每次路由尝试重新匹配 Provider，按选项更新元数据。异步 hook 超时或失败时由本地历史裁剪兜底。 |
| 中间件 onEvent | 处理流式 Responses 的完成或失败事件。 |
| 中间件 onResponse | 处理非流式 JSON 回复及 HTTP 错误。 |
| [可选 Provider 的 fetch](./pirten.provider.mjs) | 将本次请求体里的 ID 同步到实际发出的 HTTP 头。 |

普通请求计数取持久计数和历史回复组数的较大值再加一。连续推理、助手消息和并行调用合并为一个历史回复组。异步 hook 在路由前按 `modelPrefix` 筛选目标 Provider，计数覆盖它的客户端重试、失败和取消。Magpie 内部 Provider 回退不会重复计数。只有路由到匹配 Provider 的请求和回复会被改写。压缩、预热和记忆请求不增加普通请求计数。

计数文件以哈希命名，保存请求序号、摘要状态和用量校准数据。文件和轮换种子默认存放在 Magpie 用户配置目录。开启轮换后请保留该目录中的 `rotation-key`。每次异步回调中的锁等待、退避和文件替换重试共享 750 毫秒预算。已开始的文件系统调用仍可能超过此时限。

计数写入后，插件在后台分批检查状态目录。同一宿主持续使用同一目录时，每 24 小时最多启动一次清理，每次最多删除 64 个超过 90 天未更新的旧窗口计数文件。清理仅处理文件名和内容都符合已知格式的普通文件，跳过当前窗口、已加锁窗口和轮换种子。重新打开已清理的窗口会按现有历史恢复轮数，历史以外的请求次数和用量样本无法恢复。

多条规则按最长模型前缀选择，同长度时优先选配置靠前的规则。每次路由尝试都会核对选中的 ID 或 origin。专用入口独立匹配已配置的模型。自定义站点的状态键现在包含目标站点，升级后首次使用这些站点时会重新按历史恢复计数，并重新派生启用轮换的 ID。

完整历史的校准基准和最近一次输入用量分别保存。完整历史只在相同窗口的历史增长时做差，`previous_response_id` 和 `conversation` 增量请求在最近一次用量上加当前增量。可能经过本地裁剪的请求跳过采样。旧版状态保留计数，首次取得完整样本后建立新基准。

Magpie 当前的异步响应 hook 只能看到客户端最终收到的回复，无法确认最后实际命中的 Provider。因此这些用量样本仅供估算，不能单独触发压缩。实际信号由匹配路由的当前输入用量、原始请求大小、轮次或模型项数决定。仅当宿主明确提供匹配的最终 Provider 时，才允许用该样本补足之后缺失的输入用量。

**Codex 的累计总量会包含压缩信号。** 达限时，插件把成功响应的 `usage.total_tokens` 提高到实际总量与 `signalTokens` 中的较大值，保留上游的输入、输出和缓存明细。默认信号已从 10 亿调低到 100 万。已有配置显式保存的数值仍然生效。若 Codex 自动压缩阈值达到或超过 100 万，请将信号设为高于该阈值的整数。

核算用量时请查看上游明细。Codex 必须启用自动压缩且能调用摘要模型。摘要请求由客户端发起，可能单独计费。若任务此时已结束，通常等到下一次继续对话才会压缩。

- 估算包含指令、工具声明和历史。ASCII 约每 3 字符算 1 token，非 ASCII 按 UTF-16 单元估算，内嵌媒体另计。成功回复的实际输入用量会校准后续请求。长日志突然超出上游硬限制时，正常请求可能在返回成功信号前失败。
- 对普通 Responses 请求，明确的 `session_turn_limit_exceeded` 会转换为 `context_length_exceeded` 并保留原错误信息。压缩请求自身的错误原样返回。错误转换不能保证恢复已被拒绝的会话。
- 本地裁剪支持 Responses、Chat、Anthropic 和 Gemini。完整历史即使有原生标记，原始估算达到输入阈值时也会先尝试裁剪。系统指令、最新用户任务、调用 ID、媒体及其他固定内容先占用预算。多个工具文本块共享剩余空间，计算包含 JSON 转义开销。受保护内容本身超限时仍可能被上游拒绝。摘录会损失信息，Codex 本地窗口仍需通过原生摘要推进。
- 插件记录每个窗口的压缩状态。摘要失败后，如果 Codex 自行重试完整的文本摘要请求，开启的本地兜底会缩短历史，保留当前任务和末尾的摘要指令。首次摘要、增量请求、含不透明压缩项或引用的历史及 `/responses/compact` 端点均原样传递。若服务商持续拒绝摘要，客户端仍会收到错误。
- 测试使用本地模拟上游。Pirten 的实际计数依据、是否接受摘要及轮换后的会话均未通过真实账号验证。请按服务商的额度和使用规则配置。

## 验证

```sh
npm test
npm run test:integration
npm pack --dry-run
```

单测使用 Node.js 22.16 或更高版本，无第三方依赖。GitHub Actions 会在 Ubuntu（Node.js 22.16.0 和 24）及 Windows（Node.js 24）执行单测，并在 Ubuntu 上解包 npm 包后复测。

本地集成测试另需 Magpie、Codex CLI 和 Bun。找不到程序时，可设置 `MAGPIE_TEST_BINARY`、`CODEX_TEST_BINARY`、`MAGPIE_TEST_BUN` 指向对应可执行文件。

测试先复制 Magpie 和插件并检查便携数据目录，再使用独立的 HOME、CODEX_HOME、临时计数目录和本地模拟上游。集成测试还检查 Magpie 异步 `onResponse` 是否把真实模拟上游的 `usage.input_tokens` 持久化为校准样本。已在 macOS、Magpie 0.1.7643、Bun 1.5.0 和 Codex CLI 0.180.0 实测以下场景。

| 场景 | 观测结果 |
| --- | --- |
| 默认轮次，关闭轮换 | 80 次普通请求，第 79 次上游请求为摘要。输入项从 158 降到 83，Session ID 保持不变。 |
| 上游报告 179999、180000 个输入 token | 客户端自身阈值设为 220000。第 3 次上游请求为摘要。三轮结束时 Codex 累计总量依次为 180001、1180001、1180025。 |
| 首次摘要返回上下文超限 | Codex 重试时摘要输入项从 34 降到 17，成功后切换窗口并继续执行。 |
| 普通请求通过 HTTP 400 或 SSE 报告轮次超限 | 当前轮失败，下一轮先摘要再继续，窗口切换成功。 |
| 上游持续拒绝摘要 | 连续两轮均返回失败，每轮发起一次摘要请求。 |
| 1500 个工具文本块，每块 140 个汉字 | 保留全部文本块结构，缩短内容后，模拟上游收到的请求估算为 73108 tokens。 |
| 单次任务，开启完整轮换 | 157 次模拟工具调用，第 79、158 次上游请求为摘要。三个窗口普通请求计数依次为 78、78、2。请求头和请求体逐条核对一致。 |
| 真实 Responses usage 持久化 | 每个窗口的状态文件均记录了模拟上游实际返回的 `input_tokens` 和对应请求大小。 |

## 开发依据

- [magpie-chat-turn-limit v2.2.0](https://github.com/xiangyu5230/magpie-chat-turn-limit) 提供了持久计数、原生压缩信号、错误映射和隔离测试的参考实现。相关代码保留[原作者 MIT 声明](./LICENSE)。
- [magpie-pirten-handoff v0.6.1](https://github.com/jay511992/magpie-pirten-handoff/tree/ef24f49242dd27c72065bd0fb499a72d76d0382c) 把 70 轮 / 200K 作为交接启动点，为写交接文档预留时间，并用 nonce、回执、阶段状态和失败保护约束自动开新会话。本插件的验收边界是 78 至 80 轮且目标是 Codex 原生压缩，因此采用它的用户配置目录状态、实际 `usage.input_tokens` 校准、响应序号保护和可重试原子替换。参考插件的交接文档、工具限制、追问规则和 Orca 启动构成完整的新会话交接流程。具体参考了 [轮数与 token 策略](https://github.com/jay511992/magpie-pirten-handoff/blob/ef24f49242dd27c72065bd0fb499a72d76d0382c/src/policy.mjs)、[持久状态写入](https://github.com/jay511992/magpie-pirten-handoff/blob/ef24f49242dd27c72065bd0fb499a72d76d0382c/src/store.mjs)、[hook 状态机](https://github.com/jay511992/magpie-pirten-handoff/blob/ef24f49242dd27c72065bd0fb499a72d76d0382c/src/counter.hooks.mjs) 和 [压缩及归档识别](https://github.com/jay511992/magpie-pirten-handoff/blob/ef24f49242dd27c72065bd0fb499a72d76d0382c/src/preflight.mjs)。
- 两种设计的适用条件如下。

| 设计 | 优势 | 成本与边界 |
| --- | --- | --- |
| 本插件的原生压缩 | 由 Codex 生成原生摘要，压缩后继续同一聊天。可选同步轮换上游会话与上下文 ID。 | 触发依靠上游成功响应。若服务商先硬拒绝请求，压缩信号无法从该次回复发出。服务商需要接受 Codex 压缩请求。 |
| Pirten Handoff | 提前启动交接，在最多 10 轮的窗口内要求收尾、写入、回读并验证 HANDOFF 回执。可标记上游致命错误并保护旧会话。 | 需要模型正确写入和验证项目根目录文档，并依赖 Orca 或人工开启新会话。上下文连续性通过文档摘要在新会话恢复。 |
- 参考插件将阈值提前到 70，是为了给文件交接留出最多 10 轮。这里保留 78 轮默认值，避免在无需写文档的原生压缩流程中提前触发。它对账单或配额拒绝的强制交接也没有移植，因为压缩不会修复这类账户错误。
- [Magpie 异步请求 hooks](https://github.com/yetone/magpie/blob/main/docs/subsystems/gateway-request-hooks.md) 和 [Gateway Middleware](https://github.com/yetone/magpie/blob/main/docs/subsystems/gateway-middleware.md) 定义了路由前的请求钩子与各中间件回调的职责。
- [Magpie Provider 插件](https://github.com/yetone/magpie/blob/main/docs/subsystems/provider-plugins.md)、[插件宿主 fetch 实现](https://github.com/yetone/magpie/blob/main/internal/plugin/host.js) 与 [Codex 请求头转发测试](https://github.com/yetone/magpie/blob/main/internal/gateway/codex_client_headers_test.go) 说明了完整轮换为什么需要自有传输入口。
- [Magpie 插件页面运行时](https://github.com/yetone/magpie/blob/main/docs/subsystems/plugin-runtime.md) 和 [页面 bridge](https://github.com/yetone/magpie/blob/main/internal/gui/pagebridge.js) 定义了 `magpie.page`、主题令牌、`magpie.options.get/set` 与页面权限边界。页面结构和控件按 Magpie 官方内置页面及社区插件样式实现。
