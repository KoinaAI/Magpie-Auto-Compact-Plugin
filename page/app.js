(() => {
  const config = globalThis.AutoCompactConfig;
  const byId = id => document.getElementById(id);
  const switches = {
    enabled: 'enabled', turnLimitEnabled: 'turn-enabled', tokenLimitEnabled: 'token-enabled',
    autoCompact: 'auto-compact', fallbackTrim: 'fallback-trim', historyRecovery: 'history-recovery', rotateIds: 'rotate-ids',
    syncHeaders: 'sync-headers',
  };
  const numbers = {
    turnLimit: 'turn-limit', tokenLimit: 'token-limit', modelItemLimit: 'item-limit', signalTokens: 'signal-tokens',
  };
  const english = {
    title: 'Magpie Auto Compact', intro: 'Choose when each provider compacts. Save changes to several providers together.',
    providersTitle: 'Active providers', refresh: 'Refresh', enable: 'Enable rules for this provider',
    turnTitle: 'Turn limit', turnLimit: 'Model requests', turnHelp: 'Each model request counts, including requests after tool calls.',
    tokenTitle: 'Context limit', tokenLimit: 'Input tokens', tokenHelp: 'Input tokens per request, including history, instructions and tool results.',
    compactTitle: 'Codex native compaction', compactHelp: 'When any limit is reached, a successful reply asks Codex for a summary.',
    fallbackTrim: 'Trim history locally', fallbackHelp: 'Shorten oversized requests, fallback histories and retries after a failed checkpoint.',
    advanced: 'More rules', recovery: 'Count previous replies in this window', rotate: 'Rotate IDs per context window',
    rotateHelp: 'Start each new context window with fresh session IDs. This may reduce prompt cache hits.',
    syncHeaders: 'Rotate header IDs too',
    syncHelp: 'For providers that check IDs in both headers and the body. Local Codex requests use the same model and sign-in through Magpie.',
    legacySyncHelp: 'Rotate the header IDs on this existing dedicated connection.',
    items: 'Model output items', itemsHelp: '0 disables this limit. Reasoning and parallel tool calls count separately.',
    signal: 'Compaction signal (total_tokens)', signalHelp: 'Set above the Codex threshold. The displayed total includes this signal.',
    shared: 'Plugin settings', stateDirectory: 'State directory',
    stateHelp: 'Stores request counts, input usage and compaction status per provider. Leave blank to use the Magpie config directory.',
    transportTitle: 'Legacy dedicated provider',
    transportIntro: 'These settings belong to your previous connection. For other providers, enable “Rotate header IDs too” directly.',
    transportURL: 'Upstream API base URL', transportURLHelp: 'Use HTTPS. Loopback addresses also support HTTP.',
    transportModels: 'Model IDs (one per line)',
    transportHelp: 'After changing the API address, sign in to Magpie Auto Compact again under Providers.',
    noTrigger: 'No compaction trigger is enabled.', reset: 'Reset this rule', save: 'Save settings',
  };
  const messages = {
    zh: {
      loading: '正在读取供应商…', dedicated: '专用入口', empty: '暂时没有可选的供应商。请在 Magpie 启用供应商并开放模型，然后刷新列表。',
      unavailable: '读取供应商失败。请检查 Magpie 网关后刷新列表。', off: '未启用规则', on: '已启用规则',
      hiddenDraft: '有供应商已停用，已保留该供应商上次保存的规则。',
      unsaved: '有未保存的修改', saved: '设置已保存', saving: '正在保存…', saveFailed: '保存失败',
      badNumber: '轮数、输入量和压缩信号需为正整数，输出项限制需为 0 到 100000 的整数。',
      badModel: '请检查模型 ID，去掉空白和控制字符，避开 __proto__、constructor 和 prototype。',
      badURL: '专用入口需要 HTTPS 地址。HTTP 仅支持 127.0.0.1 或 [::1]。',
      conflict: '设置已在其他地方更改，请重新打开页面后再编辑。',
    },
    en: {
      loading: 'Loading providers…', dedicated: 'Dedicated provider', empty: 'No providers available. Enable a provider and expose its models in Magpie, then refresh.',
      unavailable: 'Could not load providers. Check the Magpie gateway and refresh.', off: 'Rule off', on: 'Rule on',
      hiddenDraft: 'A provider is no longer active. Its last saved rule was kept.',
      unsaved: 'Unsaved changes', saved: 'Settings saved', saving: 'Saving…', saveFailed: 'Save failed',
      badNumber: 'Use positive whole numbers for limits and the signal. Output items must be between 0 and 100000.',
      badModel: 'Use model IDs without whitespace or control characters. Avoid __proto__, constructor and prototype.',
      badURL: 'Use HTTPS for the dedicated provider. HTTP is only available on 127.0.0.1 or [::1].',
      conflict: 'Settings changed elsewhere. Reopen this page before editing.',
    },
  };
  const labels = [...document.querySelectorAll('[data-copy]')].map(node => ({ node, zh: node.textContent }));
  let text = messages.zh;
  let options;
  let records = [];
  let visible = [];
  let current;
  let busy = false;
  let ready = false;
  let revision = 0;
  const sharedEdits = new Set();

  function dirty() {
    return sharedEdits.size > 0 || visible.some(row => row.draft);
  }

  function status(message = '', bad = false) {
    byId('status').textContent = message;
    byId('status').classList.toggle('bad', bad);
    byId('state-pill').textContent = dirty() ? text.unsaved : '';
  }

  function theme({ lang }) {
    const zh = lang?.startsWith('zh');
    text = zh ? messages.zh : messages.en;
    for (const label of labels) label.node.textContent = zh ? label.zh : english[label.node.dataset.copy];
    document.title = byId('title').textContent;
    render();
  }

  function providerIcon({ icon, title }) {
    const mark = document.createElement('span');
    mark.className = 'provider-icon';
    mark.setAttribute('aria-hidden', 'true');
    function showInitial() {
      mark.className = 'provider-icon fallback';
      mark.textContent = Array.from(title)[0].toUpperCase();
    }

    const src = icon?.src;
    if (typeof src !== 'string' || !src.startsWith('data:image/')) {
      showInitial();
      return mark;
    }
    const image = document.createElement('img');
    image.alt = '';
    image.addEventListener('error', showInitial);
    if (icon.mono) {
      // Magpie's one-colour marks take the text colour of their row.
      image.addEventListener('load', () => {
        mark.replaceChildren();
        mark.className = 'provider-icon mono';
        mark.style.maskImage = 'url("' + src + '")';
      });
    }
    image.src = src;
    mark.append(image);
    return mark;
  }

  function showRuleState(row, enabled) {
    const state = enabled ? text.on : text.off;
    const source = row.dedicated ? text.dedicated : row.id;
    row.button.classList.toggle('on', enabled);
    row.button.setAttribute('aria-description', state);
    row.button.title = [row.title, source === row.title ? '' : source, state].filter(Boolean).join(' · ');
    if (row === current) byId('rule-description').textContent = source + ' · ' + state;
  }

  function updateControls() {
    const enabled = byId('enabled').checked;
    const native = byId('auto-compact').checked;
    const limits = native || byId('fallback-trim').checked;
    const turns = byId('turn-enabled').checked;
    const tokens = byId('token-enabled').checked;
    byId('refresh').disabled = busy;
    byId('reset').disabled = !ready || !current;
    byId('save').disabled = busy || !ready || !current || !dirty();
    byId('rule-fields').hidden = !enabled;
    byId('turn-enabled').disabled = byId('token-enabled').disabled = !limits;
    byId('turn-limit').disabled = !limits || !turns;
    byId('token-limit').disabled = !limits || !tokens;
    byId('history-recovery').disabled = !native || !turns;
    byId('sync-headers').disabled = !enabled || !byId('rotate-ids').checked;
    byId('sync-help').hidden = !!current?.dedicated;
    byId('legacy-sync-help').hidden = !current?.dedicated;
    byId('transport-settings').hidden = !current?.dedicated;
    byId('item-limit').disabled = byId('signal-tokens').disabled = !native;
    byId('no-trigger').hidden = (limits && (tokens || turns)) || (native && Number(byId('item-limit').value) > 0);
    if (current) {
      current.button.setAttribute('aria-pressed', 'true');
      showRuleState(current, enabled);
    } else {
      byId('empty').textContent = ready ? text.empty : busy ? text.loading : text.unavailable;
    }
  }

  function select(row) {
    if (current) current.button.setAttribute('aria-pressed', 'false');
    current = row;
    if (row) {
      const values = row.draft ?? config.policy(options, row.entry, row.dedicated);
      byId('rule-title').textContent = row.title;
      for (const [key, id] of Object.entries(switches)) byId(id).checked = values[key];
      for (const [key, id] of Object.entries(numbers)) byId(id).value = String(values[key]);
    }
    updateControls();
  }

  function render() {
    const list = byId('provider-list');
    list.replaceChildren();
    byId('empty').hidden = ready && visible.length > 0;
    byId('editor').hidden = !ready || !visible.length;
    for (const row of visible) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'provider';
      button.dataset.provider = row.id;
      button.setAttribute('aria-pressed', 'false');
      const name = document.createElement('span');
      name.className = 'provider-name';
      name.textContent = row.title;
      button.append(providerIcon(row), name);
      button.addEventListener('click', () => select(row));
      row.button = button;
      showRuleState(row, (row.draft ?? config.policy(options, row.entry)).enabled);
      list.append(button);
    }
    select(visible.includes(current) ? current : visible[0]);
  }

  // Magpie's asset call reads only files inside this page's directory. Unlike
  // iframe fetch, it also works behind a browser sign-in and on another device.
  let nextRead = 0;
  function readCatalog() {
    const id = 'auto-compact-' + ++nextRead;
    const url = new URL('active-providers.json', location.href);
    url.searchParams.set('read', Date.now());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error(text.unavailable)), 3000);
      function finish(error, value) {
        clearTimeout(timer);
        removeEventListener('message', receive);
        if (error) reject(error);
        else resolve(value);
      }
      function receive({ source, data }) {
        if (source !== parent || data?.magpie !== 1 || data.id !== id) return;
        try {
          if (data.error || !data.result?.data) throw new Error(text.unavailable);
          const { ids, updated } = JSON.parse(new TextDecoder().decode(data.result.data));
          if (!Number.isSafeInteger(updated) || Date.now() - updated > 90000) throw new Error(text.unavailable);
          finish(null, ids);
        } catch (error) { finish(error); }
      }
      addEventListener('message', receive);
      parent.postMessage({ magpie: 1, id, method: 'asset', params: { url: url.href } }, '*');
    });
  }

  async function catalog() {
    const providers = await magpie.read('providers:list');
    // Give a freshly started host time to publish the first list.
    const deadline = Date.now() + 6500;
    for (let retry = 0; ; retry++) {
      try {
        return config.activeProviders(providers, await readCatalog());
      } catch (error) {
        if (ready || retry >= 12 || Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
  }

  function setProviders(providers) {
    visible = [];
    const transportId = config.transportId(options);
    for (const provider of providers) {
      const id = provider.id;
      const matches = records.filter(row => row.id === id);
      if (!matches.length) {
        const row = { id };
        records.push(row);
        matches.push(row);
      }
      const dedicated = (options.transportModels?.length > 0 || options.transportProvider === transportId) &&
        (id === transportId || id === transportId + '-plugin');
      const name = dedicated ? 'Magpie Auto Compact' : provider.name?.trim() || id;
      for (const row of matches) {
        row.icon = provider.icon;
        row.dedicated = dedicated;
        row.title = matches.length > 1 && !dedicated ? name + ' · ' + (row.entry.modelPrefix || id + '/') : name;
        visible.push(row);
      }
    }
    let dropped = false;
    for (const row of records) {
      if (row.draft && !visible.includes(row)) {
        delete row.draft;
        dropped = true;
      }
    }
    ready = true;
    render();
    return dropped;
  }

  async function refresh() {
    if (busy) return;
    busy = true;
    updateControls();
    try {
      if (!options) {
        options = config.normalize(await magpie.options.get());
        records = options.providerRules.map(entry => ({ id: config.providerId(entry), entry }));
        byId('state-directory').value = options.stateDirectory || '';
        byId('transport-models').value = config.modelNames(options.transportModels).join('\n');
        byId('transport-url').value = options.transportBaseURL ??
          (byId('transport-models').value ? options.providerRules[0]?.match || '' : '');
      }
      const dropped = setProviders(await catalog());
      status(dropped ? text.hiddenDraft : '');
    } catch {
      ready = false;
      visible = [];
      render();
      status(text.unavailable, true);
    } finally {
      busy = false;
      updateControls();
    }
  }

  function edit() {
    if (!current) return;
    if (!byId('rotate-ids').checked) byId('sync-headers').checked = false;
    const draft = {};
    for (const [key, id] of Object.entries(switches)) draft[key] = byId(id).checked;
    for (const [key, id] of Object.entries(numbers)) draft[key] = byId(id).value;
    current.draft = draft;
    revision++;
    status(text.unsaved);
    updateControls();
  }

  function editedEntry(row) {
    const entry = { match: row.id, ...row.entry, ...row.draft };
    const previous = config.policy(options, row.entry);
    for (const key of Object.keys(numbers)) {
      const value = Number(entry[key]);
      const items = key === 'modelItemLimit';
      const valid = Number.isSafeInteger(value) && (items ? value >= 0 && value <= 100000 : value >= 1);
      const inactive = !entry.enabled || (!entry.autoCompact && !entry.fallbackTrim) ||
        (key === 'turnLimit' && !entry.turnLimitEnabled) ||
        (key === 'tokenLimit' && !entry.tokenLimitEnabled) || (!entry.autoCompact && (items || key === 'signalTokens'));
      if (!valid && !inactive) {
        select(row);
        byId(numbers[key]).focus();
        throw new Error(text.badNumber);
      }
      entry[key] = valid ? value : previous[key];
    }
    return entry;
  }

  function sharedOptions() {
    const result = { ...options };
    if (sharedEdits.has('state-directory')) result.stateDirectory = byId('state-directory').value.trim();
    if (!visible.some(row => row.dedicated)) return result;
    if (!sharedEdits.has('transport-models') && !sharedEdits.has('transport-url')) return result;
    const names = config.modelNames(byId('transport-models').value);
    if (names.some(name => /[\s\x00-\x1f\x7f]/.test(name) ||
        ['__proto__', 'constructor', 'prototype'].includes(name))) throw new Error(text.badModel);
    const url = byId('transport-url').value.trim();
    if (names.length && !config.transportURL(url)) throw new Error(text.badURL);
    if (names.length || options.transportModels?.length) result.transportProvider = config.transportId(options);
    result.transportModels = names;
    const legacy = options.transportBaseURL == null && config.modelNames(options.transportModels).length > 0;
    if (!legacy || url !== options.providerRules[0]?.match) result.transportBaseURL = url;
    return result;
  }

  function snapshot(value) {
    return JSON.stringify(value, (key, item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      return Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]]));
    });
  }

  async function save() {
    if (busy || !ready || !current || !dirty()) return;
    busy = true;
    updateControls();
    status(text.saving);
    try {
      // A provider may have been switched off while this tab was open.
      // Save only visible edits and copy all other entries in their old slots.
      const [providers, stored] = await Promise.all([catalog(), magpie.options.get()]);
      const dropped = setProviders(providers);
      if (snapshot(config.normalize(stored)) !== snapshot(options)) throw new Error(text.conflict);
      if (dropped && !dirty()) return status(text.hiddenDraft);
      if (!visible.length) return status(text.empty);
      const values = sharedOptions();
      const edits = new Map();
      for (const row of visible) if (row.draft) edits.set(row, editedEntry(row));
      values.providerRules = records.filter(row => Object.hasOwn(row, 'entry') || edits.has(row))
        .map(row => edits.get(row) ?? row.entry);
      const savingRevision = revision;
      const saved = await magpie.options.set(values);
      options = config.normalize(saved || values);
      for (const [row, entry] of edits) row.entry = entry;
      if (revision === savingRevision) {
        for (const row of edits.keys()) delete row.draft;
        sharedEdits.clear();
        select(current);
        status(dropped ? text.saved + ' · ' + text.hiddenDraft : text.saved);
      } else status(text.unsaved);
    } catch (error) {
      status(text.saveFailed + ' · ' + error.message, true);
    } finally {
      busy = false;
      updateControls();
    }
  }

  async function start() {
    busy = true;
    updateControls();
    byId('refresh').addEventListener('click', refresh);
    byId('save').addEventListener('click', save);
    byId('reset').addEventListener('click', () => {
      current.draft = { ...config.policy(config.defaults), enabled: byId('enabled').checked };
      select(current);
      edit();
    });
    for (const id of [...Object.values(switches), ...Object.values(numbers)]) byId(id).addEventListener('input', edit);
    for (const id of ['state-directory', 'transport-models', 'transport-url']) {
      byId(id).addEventListener('input', () => {
        revision++;
        sharedEdits.add(id);
        status(text.unsaved);
        updateControls();
      });
    }
    try {
      theme(await magpie.ready);
      magpie.onTheme(theme);
      magpie.onVisibility(visible => { if (visible) refresh(); });
    } catch {
      busy = false;
      render();
      status(text.unavailable, true);
      return;
    }
    busy = false;
    await refresh();
  }

  start();
})();
