(() => {
  const config = globalThis.PirtenPageConfig;
  const byId = id => document.getElementById(id);
  const state = { options: {}, rules: [], language: 'zh', dirty: false, revision: 0, saving: false };
  const language = {
    zh: {
      title: 'Pirten 自动压缩', intro: '设置生效的 Provider、压缩阈值和可能影响提示缓存的处理方式。',
      providersTitle: '生效的 Provider', providersHelp: '按 Provider ID 或 API origin 匹配。填写模型前缀可限定模型命名空间。',
      addProvider: '添加 Provider', providerMatch: 'Provider ID 或 API origin', modelPrefix: '模型前缀', needPrefix: '非默认 Pirten origin 需要填写模型前缀，供路由前请求计数使用。',
      providerPlaceholder: 'https://free.pirten.com', prefixPlaceholder: '自动推导', remove: '移除',
      compactTitle: 'Codex 原生压缩', compactHelp: '达限后通知 Codex 在下一次模型请求前压缩。', nativeToggle: '启用 Codex 原生压缩',
      turnLimit: '普通请求轮数', turnLimitHelp: '允许范围 78–80。工具调用后的模型请求也计入。',
      tokenLimit: '输入 token 阈值', tokenLimitHelp: '允许范围 180K–200K。发送前估算请求大小，原生压缩还会检查当前回复的实际输入量。',
      itemLimit: '模型输出项保护', itemLimitHelp: '0 表示关闭。推理项和并行工具项可能让它提前触发。',
      historyRecovery: '从已有历史补算轮数', historyRecoveryHelp: '包括安装插件或重新启用之前的回复组。',
      cacheTitle: '缓存相关处理', cacheHelp: '按需关闭会改写上游会话标识或请求历史的功能。',
      rotateIds: '按上下文窗口轮换 ID', rotateIdsHelp: '同一窗口保持稳定，压缩进入下一窗口后更新上游 ID。',
      fallbackTrim: '启用本地历史裁剪兜底', fallbackTrimHelp: '关闭原生压缩或缺少请求标记时，按轮数和输入量裁剪。完整请求过大或文本摘要失败后重试时，也会尝试缩短历史。',
      transportModels: '完整 ID 轮换的模型', transportModelsHelp: '每行一个上游模型 ID。pirten-compact 使用第一条规则的 HTTPS 地址，本机回环地址可用 HTTP。请在 Magpie 中登录该 Provider。',
      rotationNote: '当前未配置 pirten-compact 模型。使用已有 Provider 时，请求体中的 ID 会更新，HTTP 请求头可能仍保留原 ID。',
      advanced: '高级设置', signalTokens: '压缩信号 total_tokens', signalTokensHelp: '需高于 Codex 自动压缩阈值。显示的总用量会包含此信号值。',
      stateDirectory: '状态目录', stateDirectoryHelp: '留空时使用 Magpie 用户配置目录。', reset: '恢复默认', save: '保存设置',
      saved: '设置已保存', unsaved: '有未保存的修改', saving: '正在保存…', saveFailed: '保存失败',
      loadFailed: '读取设置失败，当前显示默认值', needMatch: '每条 Provider 规则都需要填写 ID 或 origin。',
      badUrl: 'Provider 地址需要是有效的 HTTP 或 HTTPS origin。', badTurn: '请求轮数需为 78–80 的整数。',
      badToken: '输入 token 阈值需为 180000–200000 的整数。', badItem: '模型输出项需为 0–100000 的整数。',
      badSignal: '压缩信号需为正整数。', pageUnavailable: '无法连接 Magpie 页面设置 API。',
      transportNeedsOrigin: '第一条规则需要 HTTPS 地址。HTTP 仅支持 127.0.0.1 或 [::1]。',
      badModel: '请检查模型 ID，去掉空白和控制字符，避开 __proto__、constructor 和 prototype。',
    },
    en: {
      title: 'Pirten Auto Compact', intro: 'Choose Providers, compaction thresholds, and handling that can affect prompt caching.',
      providersTitle: 'Active Providers', providersHelp: 'Match by Provider ID or API origin. Set a model prefix to limit the model namespace.',
      addProvider: 'Add Provider', providerMatch: 'Provider ID or API origin', modelPrefix: 'Model prefix', needPrefix: 'A model prefix is required for non-default Pirten origins so requests can be counted before routing.',
      providerPlaceholder: 'https://free.pirten.com', prefixPlaceholder: 'Detect automatically', remove: 'Remove',
      compactTitle: 'Codex native compaction', compactHelp: 'Notify Codex to compact before its next model request when a limit is reached.', nativeToggle: 'Enable Codex native compaction',
      turnLimit: 'Ordinary request limit', turnLimitHelp: '78–80. Model requests after tool calls count too.',
      tokenLimit: 'Input token threshold', tokenLimitHelp: '180K–200K. Request size is estimated before sending. Native compaction also checks the current reply’s reported input usage.',
      itemLimit: 'Model output item guard', itemLimitHelp: '0 disables it. Reasoning and parallel tool items can trigger it earlier.',
      historyRecovery: 'Recover turns from history', historyRecoveryHelp: 'Includes reply groups from before install or re-enabling.',
      cacheTitle: 'Cache-related handling', cacheHelp: 'Turn off features that rewrite upstream session IDs or request history.',
      rotateIds: 'Rotate IDs per context window', rotateIdsHelp: 'Keep IDs stable within a window and update upstream IDs after compaction.',
      fallbackTrim: 'Enable local history trimming fallback', fallbackTrimHelp: 'Applies turn and input limits when native compaction is off or a request marker is missing. Also shortens oversized full histories and retries of failed text checkpoints when possible.',
      transportModels: 'Models for full ID rotation', transportModelsHelp: 'One upstream model ID per line. Sign in to pirten-compact in Magpie using the first rule’s HTTPS address. Loopback addresses also support HTTP.',
      rotationNote: 'No pirten-compact models are configured. With an existing Provider, body IDs update while HTTP headers may retain their original IDs.',
      advanced: 'Advanced settings', signalTokens: 'Compaction signal total_tokens', signalTokensHelp: 'Keep it above Codex auto-compaction threshold. The displayed total includes this signal.',
      stateDirectory: 'State directory', stateDirectoryHelp: 'Leave empty to use the Magpie user configuration directory.', reset: 'Restore defaults', save: 'Save settings',
      saved: 'Settings saved', unsaved: 'Unsaved changes', saving: 'Saving…', saveFailed: 'Save failed',
      loadFailed: 'Could not read settings. Defaults are shown.', needMatch: 'Each Provider rule needs an ID or origin.',
      badUrl: 'Provider address must be a valid HTTP or HTTPS origin.', badTurn: 'Request limit must be an integer from 78 to 80.',
      badToken: 'Input threshold must be an integer from 180000 to 200000.', badItem: 'Model item limit must be an integer from 0 to 100000.',
      badSignal: 'Compaction signal must be a positive integer.', pageUnavailable: 'Magpie page settings API is unavailable.',
      transportNeedsOrigin: 'Use HTTPS in the first rule. HTTP is allowed only for 127.0.0.1 or [::1].',
      badModel: 'Remove whitespace and control characters from model IDs and avoid __proto__, constructor and prototype.',
    },
  };

  function words() {
    const dictionary = language[state.language] || language.en;
    document.querySelectorAll('[data-copy]').forEach(element => {
      const value = dictionary[element.dataset.copy];
      if (value) element.textContent = value;
    });
    renderRules();
  }

  function status(message, bad = false) {
    const element = byId('status');
    element.textContent = message;
    element.classList.toggle('bad', !!bad);
    byId('state-pill').textContent = state.dirty ? (language[state.language] || language.en).unsaved : '';
  }

  function updateThresholdState() {
    const nativeOff = !byId('auto-compact').checked;
    const bothOff = nativeOff && !byId('fallback-trim').checked;
    byId('turn-limit').disabled = bothOff;
    byId('token-limit').disabled = bothOff;
    byId('item-limit').disabled = nativeOff;
    byId('history-recovery').disabled = nativeOff;
    byId('signal-tokens').disabled = nativeOff;
    byId('rotation-note').hidden = !byId('rotate-ids').checked || byId('transport-models').value.trim().length > 0;
  }

  function makeField(label, placeholder, value, key) {
    const wrapper = document.createElement('label');
    wrapper.className = 'field';
    const title = document.createElement('span');
    title.textContent = label;
    const input = document.createElement('input');
    input.type = 'text';
    input.value = value;
    input.placeholder = placeholder;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.dataset.ruleField = key;
    wrapper.append(title, input);
    return wrapper;
  }

  function renderRules() {
    const list = byId('provider-list');
    if (!list) return;
    list.replaceChildren();
    const dictionary = language[state.language] || language.en;
    state.rules.forEach((rule, index) => {
      const row = document.createElement('div');
      row.className = 'provider-rule';
      row.append(
        makeField(dictionary.providerMatch, dictionary.providerPlaceholder, rule.match, 'match'),
        makeField(dictionary.modelPrefix, dictionary.prefixPlaceholder, rule.modelPrefix, 'modelPrefix'),
      );
      const remove = document.createElement('button');
      remove.className = 'remove-button';
      remove.type = 'button';
      remove.textContent = dictionary.remove;
      remove.disabled = state.rules.length === 1;
      remove.addEventListener('click', () => {
        state.rules.splice(index, 1);
        markDirty();
        renderRules();
      });
      row.append(remove);
      list.append(row);
    });
  }

  function readRuleFields() {
    state.rules = [...byId('provider-list').querySelectorAll('.provider-rule')].map(row => ({
      match: row.querySelector('[data-rule-field="match"]').value,
      modelPrefix: row.querySelector('[data-rule-field="modelPrefix"]').value,
    }));
  }

  function fill(options) {
    const values = config.normalize(options);
    state.rules = values.providerRules.map(rule => ({ ...rule }));
    byId('auto-compact').checked = values.autoCompact;
    byId('turn-limit').value = String(values.turnLimit);
    byId('token-limit').value = String(values.tokenLimit);
    byId('item-limit').value = String(values.modelItemLimit);
    byId('history-recovery').checked = values.historyRecovery;
    byId('rotate-ids').checked = values.rotateIds;
    byId('fallback-trim').checked = values.fallbackTrim;
    byId('transport-models').value = values.transportModels.join('\n');
    byId('signal-tokens').value = String(values.signalTokens);
    byId('state-directory').value = values.stateDirectory;
    state.options = values;
    state.dirty = false;
    updateThresholdState();
    renderRules();
    status('');
  }

  function markDirty() {
    state.revision++;
    state.dirty = true;
    status((language[state.language] || language.en).unsaved);
  }

  function integerInput(id, minimum, maximum, error) {
    const number = Number(byId(id).value);
    if (!Number.isSafeInteger(number) || number < minimum || number > maximum) throw new Error(error);
    return number;
  }

  function readDraft() {
    const dictionary = language[state.language] || language.en;
    const rules = [...byId('provider-list').querySelectorAll('.provider-rule')].map(row => ({
      match: row.querySelector('[data-rule-field="match"]').value.trim(),
      modelPrefix: row.querySelector('[data-rule-field="modelPrefix"]').value.trim(),
    }));
    const transportModels = config.modelNames(byId('transport-models').value);
    if (transportModels.some(name => /[\s\x00-\x1f\x7f]/.test(name) ||
        ['__proto__', 'constructor', 'prototype'].includes(name))) throw new Error(dictionary.badModel);
    for (const rule of rules) {
      if (!rule.match) throw new Error(dictionary.needMatch);
      const origin = config.apiOrigin(rule.match);
      if (rule.match.includes('://') && !origin) throw new Error(dictionary.badUrl);
      if (rule === rules[0] && transportModels.length && !origin?.startsWith('https://') &&
          !/^http:\/\/(127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) {
        throw new Error(dictionary.transportNeedsOrigin);
      }
      if (origin && origin !== config.defaults.match && !rule.modelPrefix) throw new Error(dictionary.needPrefix);
      if (rule.modelPrefix && !rule.modelPrefix.endsWith('/')) rule.modelPrefix += '/';
    }
    const turnLimit = integerInput('turn-limit', 78, 80, dictionary.badTurn);
    const tokenLimit = integerInput('token-limit', 180000, 200000, dictionary.badToken);
    const modelItemLimit = integerInput('item-limit', 0, 100000, dictionary.badItem);
    const signalTokens = Number(byId('signal-tokens').value);
    if (!Number.isSafeInteger(signalTokens) || signalTokens < 1) throw new Error(dictionary.badSignal);
    return config.normalize({
      ...state.options,
      match: rules[0]?.match || state.options.match,
      providerRules: rules,
      autoCompact: byId('auto-compact').checked,
      turnLimit, tokenLimit, modelItemLimit,
      historyRecovery: byId('history-recovery').checked,
      rotateIds: byId('rotate-ids').checked,
      fallbackTrim: byId('fallback-trim').checked,
      transportModels,
      signalTokens,
      stateDirectory: byId('state-directory').value.trim(),
    });
  }

  async function save() {
    if (state.saving) return;
    let values;
    try { values = readDraft(); }
    catch (error) { status(error.message, true); return; }
    const revision = state.revision;
    state.saving = true;
    byId('save').disabled = true;
    status((language[state.language] || language.en).saving);
    try {
      const saved = await magpie.options.set(values);
      if (revision !== state.revision) {
        status((language[state.language] || language.en).unsaved);
        return;
      }
      state.options = config.normalize(saved || values);
      state.dirty = false;
      status((language[state.language] || language.en).saved);
    } catch (error) {
      status((language[state.language] || language.en).saveFailed + ': ' + (error?.message || error), true);
    } finally {
      state.saving = false;
      byId('save').disabled = false;
      updateThresholdState();
    }
  }

  function bind() {
    byId('provider-list').addEventListener('input', () => { readRuleFields(); markDirty(); });
    document.querySelectorAll('input, textarea').forEach(input => {
      input.addEventListener('input', () => {
        markDirty();
        updateThresholdState();
      });
      input.addEventListener('change', updateThresholdState);
    });
    byId('add-provider').addEventListener('click', () => {
      state.rules.push({ match: '', modelPrefix: '' });
      markDirty();
      renderRules();
      byId('provider-list').lastElementChild.querySelector('[data-rule-field="match"]').focus();
    });
    byId('reset').addEventListener('click', () => {
      fill(config.defaults);
      markDirty();
    });
    byId('save').addEventListener('click', save);
  }

  async function start() {
    const controls = document.querySelectorAll('input, textarea, button');
    controls.forEach(control => { control.disabled = true; });
    if (!globalThis.magpie?.options?.get || !globalThis.magpie?.options?.set) {
      const dictionary = language[state.language];
      status(dictionary.pageUnavailable, true);
      return;
    }
    bind();
    try {
      const theme = await magpie.ready;
      state.language = theme?.lang?.startsWith('zh') ? 'zh' : 'en';
      words();
      magpie.onTheme(next => {
        state.language = next?.lang?.startsWith('zh') ? 'zh' : 'en';
        words();
      });
      fill(await magpie.options.get());
    } catch (error) {
      fill(config.defaults);
      status((language[state.language] || language.en).loadFailed + ': ' + (error?.message || error), true);
    } finally {
      controls.forEach(control => { control.disabled = false; });
      updateThresholdState();
    }
  }

  start();
})();
