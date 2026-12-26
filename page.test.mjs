import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import { once } from 'node:events';
import vm from 'node:vm';
import { DEFAULT_ORIGIN, modelItemLimit, providerRule, ruleOptions, signalTokens, tokenLimit, turnLimit } from './pirten.middleware.js';
import transport from './index.js';
import { listedProviders, publishCatalog } from './provider-catalog.mjs';

const read = file => readFile(new URL(file, import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const manifest = JSON.parse(await read('package.json'));
const [html, configSource, appSource] = await Promise.all(['index.html', 'config.js', 'app.js'].map(file => read('page/' + file)));
const context = vm.createContext({ URL });
vm.runInContext(configSource, context);
const config = context.AutoCompactConfig;

// Run the shipped scripts against the actual control names and Chinese labels.
class PageElement {
  children = [];
  dataset = {};
  style = {};
  listeners = {};
  classList = { toggle() {} };
  value = '';
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren() { this.children = []; }
  setAttribute(name, value) { this[name] = value; }
  addEventListener(type, listener) { this.listeners[type] = listener; }
  emit(type) { return this.listeners[type](); }
  focus() { this.focused = true; }
}

async function openSettings(options = {}, overrides = {}) {
  const controls = {};
  const labels = [];
  for (const [, attributes, content] of html.matchAll(/<\w+\s+([^>]+)>([^<]*)/g)) {
    const element = new PageElement();
    const id = attributes.match(/\bid="([^"]+)"/)?.[1];
    const copy = attributes.match(/data-copy="([^"]+)"/)?.[1];
    if (id) controls[id] = element;
    element.textContent = content.trim();
    element.hidden = /\bhidden\b/.test(attributes);
    if (copy) {
      element.dataset.copy = copy;
      labels.push(element);
    }
  }
  const document = {
    createElement: () => new PageElement(),
    getElementById: id => controls[id],
    querySelectorAll: selector => {
      assert.equal(selector, '[data-copy]');
      return labels;
    },
  };
  const host = {
    options, writes: [],
    providers: [{ id: 'pirten', name: 'Pirten' }, { id: 'work', name: 'Office' }],
    listed: ['pirten', 'work'],
    ...overrides,
  };
  const magpie = {
    ready: Promise.resolve({ lang: 'zh' }),
    onTheme(callback) { host.theme = callback; },
    onVisibility(callback) { host.visibility = callback; },
    async read(name) {
      assert.equal(name, 'providers:list');
      return host.providers;
    },
    options: {
      get: async () => host.options,
      async set(values) {
        const next = structuredClone(values);
        host.writes.push(next);
        await host.beforeWrite?.();
        host.options = next;
        return next;
      },
    },
  };
  const location = { href: 'https://magpie.example/_magpie/plugin/test/index.html' };
  const messages = new Set();
  const parent = {
    postMessage({ method, id, params }) {
      assert.equal(method, 'asset');
      assert.equal(new URL(params.url).pathname, '/_magpie/plugin/test/active-providers.json');
      const payload = JSON.stringify({ ids: host.listed, updated: host.updated ?? Date.now() });
      const result = { data: new TextEncoder().encode(payload).buffer };
      const data = { magpie: 1, id, result, error: host.offline ? 'Unavailable' : undefined };
      for (const receive of messages) {
        receive({ source: {}, data: { ...data, error: 'Unrelated frame' } });
        receive({ source: parent, data: { ...data, id: 1, error: 'Other bridge request' } });
        receive({ source: parent, data });
      }
    },
  };
  const sandbox = vm.createContext({ document, magpie, URL, location, parent, TextDecoder,
    setTimeout(fn, delay) { return delay === 500 ? queueMicrotask(fn) : setTimeout(fn, delay); },
    clearTimeout,
    addEventListener(type, receive) { if (type === 'message') messages.add(receive); },
    removeEventListener(type, receive) { if (type === 'message') messages.delete(receive); },
  });
  vm.runInContext(configSource, sandbox);
  vm.runInContext(appSource, sandbox);
  await tick();
  const buttons = () => controls['provider-list'].children;
  return {
    controls, host,
    ids: () => buttons().map(button => button.dataset.provider),
    select: id => buttons().find(button => button.dataset.provider === id).emit('click'),
    label: key => labels.find(item => item.dataset.copy === key).textContent,
    input(id, value) {
      const control = controls[id];
      if (typeof value === 'boolean') control.checked = value;
      else control.value = String(value);
      control.emit('input');
    },
    save: () => controls.save.emit('click'),
    refresh: () => controls.refresh.emit('click'),
  };
}

test('only enabled providers with visible models can be selected, and a fresh install starts with no rules', async () => {
  const { controls, host, ids, select, input, save } = await openSettings({ pagePort: 37111 }, {
    providers: [{ id: 'off', off: true }, { id: 'work', name: 'Office' }, { id: 'none' }, { id: 'work' },
      { id: 'hidden', enabled: false }, { id: 'paused', on: false }, { id: 'pirten' }],
    listed: ['hidden', 'paused', 'off', 'pirten', 'work', 'gone'],
  });
  assert.deepEqual(ids(), ['work', 'pirten']);
  assert.equal(controls['rule-title'].textContent, 'Office');
  assert.equal(controls.enabled.checked, false);
  assert.equal(controls['rule-fields'].hidden, true);
  assert.equal(controls.save.disabled, true);
  input('enabled', true);
  input('turn-limit', 5);
  input('token-enabled', false);
  assert.equal(controls['token-limit'].disabled, true);
  select('pirten');
  assert.equal(controls.enabled.checked, false);
  input('enabled', true);
  input('turn-enabled', false);
  input('token-limit', 72000);
  input('fallback-trim', false);
  assert.equal(controls['turn-limit'].disabled, true);
  assert.equal(controls['history-recovery'].disabled, true);
  select('work');
  assert.equal(controls['turn-limit'].value, '5');
  assert.equal(controls['token-enabled'].checked, false);
  await save();
  assert.equal(host.options.pagePort, 37111);
  assert.equal(host.options.providerRules.length, 2);
  const policy = model => ruleOptions(host.options, providerRule(model, host.options).entry);
  assert.equal(turnLimit(policy('work/gpt')), 5);
  assert.equal(tokenLimit(policy('work/gpt')), Infinity);
  assert.equal(turnLimit(policy('pirten/gpt')), Infinity);
  assert.equal(tokenLimit(policy('pirten/gpt')), 72000);
  assert.equal(policy('pirten/gpt').fallbackTrim, false);
  assert.equal(policy('work/gpt').fallbackTrim, true);
  assert.equal(controls.status.textContent, '设置已保存');
  input('enabled', false);
  await save();
  assert.equal(policy('work/gpt'), undefined);
  assert.equal(host.options.providerRules[0].turnLimit, 5);
});

test('provider logos use Magpie pictures or initials, follow the current rule and stay out of saved settings', async () => {
  const mono = { src: 'data:image/svg+xml;base64,PHN2Zy8+', mono: true };
  const color = { src: 'data:image/png;base64,iVBORw0KGgo=' };
  const { controls, host, input, save, refresh } = await openSettings({}, {
    providers: [
      { id: 'work', name: 'Office', icon: mono }, { id: 'studio', icon: color },
      { id: 'local', name: ' 本地' }, { id: 'custom', icon: { src: 'https://example.org/icon.png' } },
    ],
    listed: ['work', 'studio', 'local', 'custom'],
  });
  const buttons = controls['provider-list'].children;
  const [work, studio, local, custom] = buttons.map(button => button.children[0]);
  assert.equal(buttons[0].children[1].textContent, 'Office');
  assert.equal(work['aria-hidden'], 'true');
  work.children[0].emit('load');
  assert.equal(work.style.maskImage, 'url("' + mono.src + '")');
  assert.equal(studio.children[0].src, color.src);
  assert.equal(studio.children[0].alt, '');
  studio.children[0].emit('error');
  assert.equal(studio.textContent, 'S');
  assert.equal(local.textContent, '本');
  assert.equal(custom.textContent, 'C');
  assert.equal(buttons[0]['aria-description'], '未启用规则');
  input('enabled', true);
  assert.equal(buttons[0]['aria-description'], '已启用规则');
  await save();
  assert.equal(host.options.providerRules[0].match, 'work');
  assert.equal('icon' in host.options.providerRules[0], false);
  delete host.providers[0].icon;
  await refresh();
  assert.equal(controls['provider-list'].children[0].children[0].textContent, 'O');
});

test('disabled, unknown and legacy URL rules stay in place through saves, resets and reactivation', async () => {
  const entries = [
    { match: DEFAULT_ORIGIN, modelPrefix: 'pirten/', turnLimit: 12, note: { keep: true } },
    { match: 'gone', extra: 2 }, null, { match: 'work', tokenLimit: 96000, other: true },
  ];
  const { controls, host, ids, input, save, select } = await openSettings({
    providerRules: entries, transportModels: ['gpt'], extra: true,
  }, { listed: ['work'] });
  assert.deepEqual(ids(), ['work']);
  controls.reset.emit('click');
  input('turn-limit', 9);
  await save();
  assert.deepEqual(host.options.providerRules.slice(0, 3), entries.slice(0, 3));
  assert.equal(host.options.providerRules[3].turnLimit, 9);
  assert.equal(host.options.providerRules[3].tokenLimit, 180000);
  assert.equal(host.options.providerRules[3].other, true);
  assert.equal(host.options.extra, true);
  assert.equal((await (await transport({}, host.options)).auth.methods[0].authorize()).metadata.baseURL, DEFAULT_ORIGIN + '/v1');
  host.listed.push('pirten');
  host.visibility(true);
  await tick();
  assert.deepEqual(ids(), ['pirten', 'work']);
  select('pirten');
  assert.equal(controls['turn-limit'].value, '12');
  input('turn-limit', 42);
  select('work');
  input('turn-limit', 10);
  host.listed = ['work'];
  await save();
  assert.deepEqual(ids(), ['work']);
  assert.deepEqual(host.options.providerRules[0], entries[0]);
  assert.equal(host.options.providerRules[3].turnLimit, 10);
  assert.match(controls.status.textContent, /已停用/);
  host.listed.push('pirten');
  await controls.refresh.emit('click');
  select('pirten');
  assert.equal(controls['turn-limit'].value, '12');
});

test('refresh recovers from unavailable or invalid catalogs, preserving drafts until a confirmed removal', async () => {
  const { controls, host, ids, refresh, input, save } = await openSettings({ match: 'work' }, { offline: true });
  assert.deepEqual(ids(), []);
  assert.equal(controls.save.disabled, true);
  assert.equal(controls.editor.hidden, true);
  assert.match(controls.status.textContent, /失败/);
  assert.match(controls.empty.textContent, /失败/);
  host.offline = false;
  host.listed = {};
  await refresh();
  assert.deepEqual(ids(), []);
  host.listed = ['work'];
  await refresh();
  input('turn-limit', 23);
  host.offline = true;
  await save();
  assert.equal(host.writes.length, 0);
  host.offline = false;
  await refresh();
  assert.equal(controls['turn-limit'].value, '23');
  host.listed = [];
  await save();
  assert.deepEqual(ids(), []);
  assert.equal(controls.save.disabled, true);
  assert.equal(host.writes.length, 0);
  assert.match(controls.empty.textContent, /没有可选/);
});

test('each threshold follows its own switch, mode and language without losing its value', async () => {
  const { controls, host, label, input, save } = await openSettings({ autoCompact: false, turnThreshold: 8, tokenThreshold: 82000 });
  for (const native of [false, true]) {
    for (const trim of [true, false]) {
      input('auto-compact', native);
      input('fallback-trim', trim);
      assert.equal(controls['turn-limit'].disabled, !native && !trim);
      assert.equal(controls['token-limit'].disabled, !native && !trim);
      for (const id of ['item-limit', 'history-recovery', 'signal-tokens']) assert.equal(controls[id].disabled, !native);
    }
  }
  assert.equal(controls['turn-limit'].value, '8');
  assert.equal(controls['token-limit'].value, '82000');
  input('turn-enabled', false);
  input('token-enabled', false);
  assert.equal(controls['no-trigger'].hidden, false);
  input('item-limit', 30);
  assert.equal(controls['no-trigger'].hidden, true);
  assert.match(label('fallbackHelp'), /摘要/);
  host.theme({ lang: 'en-US' });
  assert.match(label('fallbackHelp'), /checkpoint/);
  assert.equal(controls.save.textContent, 'Save settings');
  await save();
  const rule = host.options.providerRules[0];
  assert.equal(rule.match, DEFAULT_ORIGIN);
  assert.equal(rule.turnLimit, 8);
  assert.equal(rule.tokenLimit, 82000);
  assert.equal(rule.turnLimitEnabled, false);
  assert.equal(rule.tokenLimitEnabled, false);
  assert.equal(controls.status.textContent, 'Settings saved');
});

test('an invalid draft focuses the offending provider before writing, inactive inputs retain saved values', async () => {
  const { controls, host, select, input, save } = await openSettings({ providerRules: [{ match: 'pirten', turnLimit: 8 }] });
  input('turn-limit', 0);
  select('work');
  input('enabled', true);
  await save();
  assert.equal(controls['turn-limit'].focused, true);
  assert.equal(controls['rule-title'].textContent, 'Pirten');
  input('turn-enabled', false);
  for (const [id, value] of [['item-limit', 100001], ['signal-tokens', ''], ['token-limit', 1.5]]) {
    input(id, value);
    await save();
    assert.match(controls.status.textContent, /正整数/);
    assert.equal(host.writes.length, 0);
    input(id, 1);
  }
  await save();
  assert.equal(host.options.providerRules[0].turnLimit, 8);
  assert.equal(host.options.providerRules[0].turnLimitEnabled, false);
});

test('form waits for initial options and checks for conflicting changes before writing', async () => {
  let finish;
  const loading = new Promise(resolve => { finish = resolve; });
  const { controls, host, input, save } = await openSettings(loading);
  for (const id of ['save', 'reset', 'refresh']) assert.equal(controls[id].disabled, true);
  assert.equal(controls.editor.hidden, true);
  const entry = { match: 'pirten', turnLimit: 80 };
  finish({ providerRules: [entry] });
  await tick();
  assert.equal(controls['turn-limit'].value, '80');
  input('turn-limit', 9);
  host.options = { providerRules: [entry, { match: 'elsewhere' }] };
  await save();
  assert.match(controls.status.textContent, /其他地方更改/);
  assert.equal(host.writes.length, 0);
  host.options = { providerRules: [{ turnLimit: 80, match: 'pirten' }] };
  await save();
  assert.equal(host.options.providerRules[0].turnLimit, 9);
});

test('edits and resets during a save remain unsaved until the new draft is persisted', async () => {
  for (const reset of [false, true]) {
    let finish;
    const { controls, host, input, save } = await openSettings({ turnLimit: 79, extra: true }, {
      beforeWrite: () => new Promise(resolve => { finish = resolve; }),
    });
    input('token-limit', 190000);
    const saving = save();
    await tick();
    assert.equal(controls.save.disabled, true);
    if (reset) controls.reset.emit('click');
    else input('turn-limit', 80);
    await save();
    assert.equal(host.writes.length, 1);
    finish();
    await saving;
    assert.equal(controls.save.disabled, false);
    assert.equal(controls.status.textContent, '有未保存的修改');
    assert.equal(controls['state-pill'].textContent, '有未保存的修改');
    delete host.beforeWrite;
    await save();
    assert.equal(host.writes[0].providerRules[0].turnLimit, 79);
    assert.equal(host.options.providerRules[0].turnLimit, reset ? 78 : 80);
    assert.equal(host.options.providerRules[0].tokenLimit, reset ? 180000 : 190000);
    assert.equal(host.options.extra, true);
    assert.equal(controls['state-pill'].textContent, '');
  }
});

test('header rotation is opt-in per provider, follows its parent and uses the existing connection', async () => {
  const { controls, host, input, save, select, label, refresh, ids } = await openSettings({ syncHeaders: true });
  assert.equal(controls['transport-settings'].hidden, true);
  assert.doesNotMatch(html.slice(html.indexOf('id="shared"')), /transport-|sync-headers/);
  input('enabled', true);
  assert.equal(controls['sync-headers'].disabled, true);
  input('rotate-ids', true);
  assert.equal(controls['sync-headers'].disabled, false);
  assert.equal(controls['sync-headers'].checked, false);
  input('sync-headers', true);
  select('work');
  input('enabled', true);
  input('rotate-ids', true);
  assert.equal(controls['sync-headers'].checked, false);
  assert.equal(controls['transport-settings'].hidden, true);
  select('pirten');
  assert.equal(controls['sync-headers'].checked, true);
  await save();
  const policy = id => ruleOptions(host.options, providerRule(id + '/model', host.options).entry);
  assert.equal(policy('pirten').syncHeaders, true);
  assert.equal(policy('work').syncHeaders, false);
  assert.equal(policy('work').rotateIds, true);
  assert.equal(host.options.transportModels, undefined);
  assert.equal(host.options.transportBaseURL, undefined);
  host.listed = ['work'];
  await refresh();
  assert.deepEqual(ids(), ['work']);
  input('sync-headers', true);
  await save();
  assert.equal(policy('work').syncHeaders, true);
  host.listed.push('pirten');
  await refresh();
  select('pirten');
  assert.equal(controls['sync-headers'].checked, true);
  host.theme({ lang: 'en' });
  assert.match(label('syncHelp'), /same model/);
  input('rotate-ids', false);
  assert.equal(controls['sync-headers'].disabled, true);
  assert.equal(controls['sync-headers'].checked, false);
  await save();
  assert.equal(policy('pirten').syncHeaders, false);
  assert.equal(policy('work').syncHeaders, true);
});

test('legacy settings appear only under the dedicated connection and validate the same data as login', async () => {
  const id = 'magpie-auto-compact';
  const rules = [{ match: 'work' }, { match: id }];
  const { controls, host, input, save, select } = await openSettings({ providerRules: rules,
    transportModels: ['old'], transportBaseURL: 'https://example.org/v1',
  }, { providers: [{ id: 'work' }, { id }], listed: ['work', id] });
  assert.equal(controls['transport-settings'].hidden, true);
  select(id);
  assert.equal(controls['transport-settings'].hidden, false);
  const submit = async (url, model) => {
    input('transport-url', url);
    input('transport-models', model);
    await save();
  };
  for (const match of ['pirten', 'http://ordinary.example', 'http://127.1', 'https://a:0',
    'https://a:65536', 'https://a?', 'https://a/v1#', 'https://name@a', 'https://a/b c',
    'https://a\b', 'https://a:/v1', 'https://a?b', 'https://a/#b', 'ftp://a']) {
    await submit(match, 'gpt');
    assert.equal(host.writes.length, 0, match);
    await assert.rejects(transport({}, { transportBaseURL: match, transportModels: ['gpt'] }));
  }
  for (const name of ['constructor', ' prototype ', '__proto__', 'two names', 'a\x01b']) {
    await submit('https://example.org', name);
    assert.equal(host.writes.length, 0, name);
    assert.match(controls.status.textContent, /模型 ID/);
    await assert.rejects(transport({}, { transportModels: [name] }));
  }
  host.theme({ lang: 'en' });
  await submit('http://ordinary.example', 'gpt');
  assert.match(controls.status.textContent, /Use HTTPS/);
  for (const url of ['https://EXAMPLE.org:443/base/v1/', 'http://127.0.0.1:8090', 'http://[::1]']) {
    await submit(url, ' gpt\nvendor/gpt, gpt ');
    assert.equal(host.options.transportBaseURL, url);
    assert.deepEqual(host.options.transportModels, ['gpt', 'vendor/gpt']);
    assert.deepEqual(host.options.providerRules, rules);
    const plugin = await transport({}, host.options);
    assert.equal(plugin.auth.provider, 'magpie-auto-compact');
    const config = { provider: {} };
    plugin.config(config);
    assert.equal(config.provider[plugin.auth.provider].name, 'Magpie Auto Compact');
  }
});

test('dedicated connections keep their login and model prefix while the page uses the current brand', async () => {
  for (const id of ['magpie-auto-compact', 'magpie-auto-compact-plugin', 'pirten-compact', 'pirten-compact-plugin']) {
    const login = id.replace(/-plugin$/, '');
    const options = {
      providerRules: [{ match: id, turnLimit: 12, rotateIds: true }], transportModels: ['model'], transportBaseURL: 'https://example.org/v1',
    };
    assert.equal((await transport({}, options)).auth.provider, login);
    const { controls, host, label, input, save } = await openSettings(options, {
      providers: [{ id }], listed: [id],
    });
    assert.equal(controls['rule-title'].textContent, 'Magpie Auto Compact');
    assert.equal(controls['sync-headers'].checked, true);
    assert.equal(controls['legacy-sync-help'].hidden, false);
    input('sync-headers', false);
    assert.equal(controls['rule-description'].textContent, '专用入口 · 已启用规则');
    assert.doesNotMatch(controls['provider-list'].children[0].title, /pirten/i);
    assert.match(label('transportHelp'), /Magpie Auto Compact/);
    host.theme({ lang: 'en' });
    assert.match(label('transportHelp'), /Magpie Auto Compact/);
    assert.equal(controls['rule-description'].textContent, 'Dedicated provider · Rule on');
    input('turn-limit', 20);
    input('transport-models', 'model\nvendor/new');
    await save();
    const plugin = await transport({}, host.options);
    assert.equal(plugin.auth.provider, login);
    const rule = providerRule(id + '/vendor/new', host.options);
    assert.equal(rule.entry.turnLimit, 20);
    assert.equal(rule.entry.syncHeaders, false);
    assert.equal(rule.transport, true);
    assert.equal(providerRule(id + '/missing', host.options), undefined);
  }
});

test('temporarily clearing the model list preserves a previous login even before a rule is created', async () => {
  const { host, input, save } = await openSettings({
    providerRules: [], transportModels: ['gpt'], transportBaseURL: 'https://example.org/v1',
  }, { providers: [{ id: 'pirten-compact' }], listed: ['pirten-compact'] });
  input('transport-models', '');
  await save();
  assert.deepEqual(await transport({}, host.options), {});
  input('transport-models', 'gpt');
  await save();
  assert.equal((await transport({}, host.options)).auth.provider, 'pirten-compact');
});

test('saving preserves namespace boundaries, model families, bare prefixes and an invalid first slot', async () => {
  const options = { transportModels: ['gpt'], providerRules: [null, { match: DEFAULT_ORIGIN },
    { match: 'first', modelPrefix: 'vendor' }, { match: 'second', modelPrefix: 'vendor/gpt-' },
    { match: 'third', modelPrefix: 'bare-' },
  ] };
  const { host, input, save } = await openSettings(options);
  input('state-directory', '/new/state');
  await save();
  assert.deepEqual(host.options.providerRules, options.providerRules);
  assert.equal(host.options.stateDirectory, '/new/state');
  await assert.rejects(transport({}, host.options));
  for (const rules of [options, host.options]) {
    assert.equal(providerRule('vendor/model', rules).match, 'first');
    assert.equal(providerRule('vendor/gpt-5', rules).match, 'second');
    assert.equal(providerRule('vendor2/model', rules), undefined);
    assert.equal(providerRule('bare-model', rules).match, 'third');
  }
});

test('Magpie discovers middleware and loads the provider catalog through the packaged index', async () => {
  assert.equal(manifest.main, undefined);
  assert.equal(manifest.exports, undefined);
  assert.equal(manifest.magpie.middleware, './pirten.middleware.js');
  assert.equal(manifest.magpie.hooks, './pirten.hooks.mjs');
  assert.ok(manifest.files.includes('index.js'));
  assert.deepEqual(await transport({}, manifest.magpie.options), {});
});

test('manifest, page and gateway agree on defaults, boundaries and legacy thresholds', () => {
  const { defaults } = config;
  assert.deepEqual(structuredClone(defaults), manifest.magpie.options);
  for (const options of [{}, { pagePort: 34861 }, { other: 42 }, { providerRules: null }, { providerRules: [], match: 'pirten' }]) {
    assert.equal(config.normalize(options).providerRules.length, 0);
    assert.equal(providerRule('pirten/gpt', options), undefined);
  }
  for (const [key, readLimit, min, max] of [
    ['turnLimit', turnLimit, 1, Number.MAX_SAFE_INTEGER], ['tokenLimit', tokenLimit, 1, Number.MAX_SAFE_INTEGER],
    ['modelItemLimit', modelItemLimit, 0, 100000], ['signalTokens', signalTokens, 1, Number.MAX_SAFE_INTEGER],
  ]) {
    assert.equal(readLimit(), defaults[key]);
    for (const value of [min, max, min - 1, max + 1, 1.5, true, String(max)]) {
      const options = { [key]: value };
      const expected = value === min || value === max ? value : defaults[key];
      assert.equal(readLimit(options), expected, key);
      assert.equal(config.policy({}, options)[key], expected, key);
      assert.equal(config.normalize(options).providerRules.length, 1);
    }
  }
  const legacy = { turnThreshold: 80, tokenThreshold: 200000 };
  const current = { ...legacy, turnLimit: 79, tokenLimit: 190000 };
  for (const options of [legacy, current]) {
    assert.equal(config.normalize(options).providerRules[0].match, providerRule('pirten/gpt', options).match);
    assert.equal(config.policy(options).turnLimit, turnLimit(options));
    assert.equal(config.policy(options).tokenLimit, tokenLimit(options));
    assert.equal(config.policy(options, legacy).turnLimit, turnLimit(ruleOptions(options, legacy)));
    assert.equal(config.policy(options, legacy).tokenLimit, tokenLimit(ruleOptions(options, legacy)));
  }
});

test('the sandboxed settings page uses the built-in bridge in Magpie Web and desktop', async () => {
  const { magpie } = manifest;
  assert.equal(magpie.name, 'Magpie 自动压缩插件');
  assert.equal(magpie.page.title, 'Auto Compact');
  assert.equal(magpie.page.titles.zh, '自动压缩');
  assert.match(await read(magpie.page.icon), /<svg\b/);
  assert.equal(magpie.page.file, 'page/index.html');
  assert.deepEqual(magpie.permissions, ['providers:list']);
  assert.match(await read(magpie.page.file), /_magpie\/bridge\.js/);
  assert.equal(magpie.page.service, undefined);
  assert.match(html, /id="provider-list"/);
  assert.doesNotMatch(appSource, /location\.replace|fetch\(/);
});

test('stale catalogs stay hidden and refresh through the parent asset bridge', async () => {
  const { controls, host, ids, refresh } = await openSettings({}, { updated: Date.now() - 120000 });
  assert.deepEqual(ids(), []);
  assert.equal(controls.save.disabled, true);
  host.updated = Date.now();
  await refresh();
  assert.deepEqual(ids(), ['pirten', 'work']);
});

test('the catalog publishes only active IDs and keeps the last valid file on a gateway failure', async t => {
  let catalog = { data: [{ id: 'work/vendor/model' }, { id: 'work/gpt' }, { id: 'plain', owned_by: 'office' }, null, {}] };
  catalog.data.push({ id: 'magpie-auto-compact-local/window', name: 'Auto Compact · Internal' });
  const server = createServer((request, response) => {
    assert.equal(request.url, '/v1/models');
    response.end(JSON.stringify(catalog));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = '127.0.0.1:' + server.address().port;
  const directory = await mkdtemp(path.join(tmpdir(), 'magpie-catalog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const destination = pathToFileURL(path.join(directory, 'active-providers.json'));
  await publishCatalog(address, destination);
  const saved = JSON.parse(await readFile(destination, 'utf8'));
  assert.ok(Number.isSafeInteger(saved.updated));
  assert.deepEqual(saved, { ids: ['work', 'office'], updated: saved.updated });
  await assert.rejects(listedProviders('example.org:3000'), /local Magpie/);
  catalog = { invalid: [] };
  await assert.rejects(publishCatalog(address, destination), /Invalid model catalog/);
  assert.deepEqual(JSON.parse(await readFile(destination, 'utf8')), saved);
  catalog = { data: [] };
  await publishCatalog(address, destination);
  assert.deepEqual(JSON.parse(await readFile(destination, 'utf8')).ids, []);
  assert.deepEqual(await readdir(directory), ['active-providers.json']);
});
