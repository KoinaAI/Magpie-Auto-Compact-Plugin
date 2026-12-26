import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { DEFAULT_ORIGIN, modelItemLimit, providerRule, signalTokens, tokenLimit, turnLimit } from './pirten.middleware.js';
import transport from './pirten.provider.mjs';

const root = import.meta.dirname;

// Run the shipped page scripts with the bridge and the subset of the DOM
// they use. Bind static controls from the HTML so a renamed ID breaks tests.
class PageElement {
  children = [];
  dataset = {};
  listeners = {};
  classList = { toggle() {} };
  value = '';
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren() { this.children = []; }
  addEventListener(type, listener) { this.listeners[type] = listener; }
  emit(type) { return this.listeners[type](); }
  querySelectorAll(selector) {
    assert.equal(selector, '.provider-rule');
    return this.children.filter(child => child.className === 'provider-rule');
  }
  querySelector(selector) {
    return this.children.flatMap(child => child.children).find(child =>
      selector === '[data-rule-field="' + child.dataset.ruleField + '"]');
  }
}

async function openSettings(options = {}, save = async values => values) {
  const html = await readFile(path.join(root, 'page/index.html'), 'utf8');
  const controls = {};
  const inputs = [];
  const labels = [];
  for (const [, tag, attributes] of html.matchAll(/<(\w+)\s+([^>]+)>/g)) {
    const element = new PageElement();
    const id = attributes.match(/\bid="([^"]+)"/)?.[1];
    const copy = attributes.match(/data-copy="([^"]+)"/)?.[1];
    if (id) controls[id] = element;
    if (tag === 'input' || tag === 'textarea') inputs.push(element);
    if (copy) {
      element.dataset.copy = copy;
      labels.push(element);
    }
  }
  const document = {
    createElement: () => new PageElement(),
    getElementById: id => controls[id],
    querySelectorAll: selector => ({
      '[data-copy]': labels,
      'input, textarea': inputs,
      'input, textarea, button': [...inputs, controls['add-provider'], controls.reset, controls.save],
    })[selector],
  };
  let changeTheme;
  const magpie = {
    ready: Promise.resolve({ lang: 'zh' }),
    onTheme(callback) { changeTheme = callback; },
    options: { get: async () => options, set: save },
  };
  const context = { document, magpie, URL };
  for (const script of ['config.js', 'app.js']) {
    vm.runInNewContext(await readFile(path.join(root, 'page', script), 'utf8'), context);
  }
  await new Promise(resolve => setImmediate(resolve));
  return { controls, changeTheme, label: key => labels.find(item => item.dataset.copy === key).textContent };
}

test('thresholds follow both switches and survive language changes and a bridge save', async () => {
  let saved;
  const { controls, changeTheme, label } = await openSettings({ autoCompact: false }, values => { saved = values; });
  for (const native of [false, true]) {
    for (const trim of [true, false]) {
      controls['auto-compact'].checked = native;
      controls['auto-compact'].emit('input');
      controls['fallback-trim'].checked = trim;
      controls['fallback-trim'].emit('input');
      assert.equal(controls['turn-limit'].disabled, !native && !trim);
      assert.equal(controls['token-limit'].disabled, !native && !trim);
      for (const id of ['item-limit', 'history-recovery', 'signal-tokens']) {
        assert.equal(controls[id].disabled, !native);
      }
    }
  }
  controls['auto-compact'].checked = false;
  controls['fallback-trim'].checked = true;
  controls['fallback-trim'].emit('input');
  controls['turn-limit'].value = '80';
  controls['turn-limit'].emit('input');
  assert.match(label('fallbackTrimHelp'), /摘要/);
  changeTheme({ lang: 'en-US' });
  assert.match(label('fallbackTrimHelp'), /checkpoint/);
  assert.equal(controls.save.textContent, 'Save settings');
  await controls.save.emit('click');
  assert.equal(saved.turnLimit, 80);
  assert.equal(saved.autoCompact, false);
  assert.equal(saved.fallbackTrim, true);
  assert.equal(controls.status.textContent, 'Settings saved');
});

test('the form waits for the bridge before accepting input', async () => {
  let finish;
  const loading = new Promise(resolve => { finish = resolve; });
  const { controls } = await openSettings(loading);
  for (const id of ['save', 'add-provider', 'reset', 'turn-limit']) assert.equal(controls[id].disabled, true);
  finish({ autoCompact: false, turnLimit: 80 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(controls.save.disabled, false);
  assert.equal(controls['turn-limit'].value, '80');
  assert.equal(controls['item-limit'].disabled, true);
});

test('edits and resets while saving remain unsaved until the new draft is persisted', async () => {
  for (const reset of [false, true]) {
    const writes = [];
    let finish;
    const { controls } = await openSettings({ turnLimit: 79, extra: true }, values => {
      writes.push(values);
      return new Promise(resolve => { finish = () => resolve(values); });
    });
    controls['token-limit'].value = '190000';
    controls['token-limit'].emit('input');
    const saving = controls.save.emit('click');
    assert.equal(controls.save.disabled, true);
    if (reset) controls.reset.emit('click');
    else {
      controls['turn-limit'].value = '80';
      controls['turn-limit'].emit('input');
    }
    await controls.save.emit('click');
    assert.equal(writes.length, 1);
    finish();
    await saving;
    assert.equal(controls.save.disabled, false);
    assert.equal(controls.status.textContent, '有未保存的修改');
    assert.equal(controls['state-pill'].textContent, '有未保存的修改');
    const next = controls.save.emit('click');
    finish();
    await next;
    assert.equal(writes[0].turnLimit, 79);
    assert.equal(writes[1].turnLimit, reset ? 78 : 80);
    assert.equal(writes[1].tokenLimit, reset ? 180000 : 190000);
    assert.equal(writes[1].extra, reset ? undefined : true);
    assert.equal(controls['state-pill'].textContent, '');
  }
});

test('dedicated Provider settings accept the same endpoints and model IDs as login', async () => {
  let saved;
  const { controls, changeTheme } = await openSettings({ transportModels: ['gpt'] }, values => { saved = values; });
  const list = controls['provider-list'];
  const models = controls['transport-models'];
  const save = async (match, model) => {
    saved = undefined;
    list.children[0].querySelector('[data-rule-field="match"]').value = match;
    list.emit('input');
    models.value = model;
    models.emit('input');
    await controls.save.emit('click');
  };
  for (const match of ['pirten', 'http://ordinary.example', 'http://127.1', 'https://a:0',
    'https://a:65536', 'https://a?', 'https://a/v1#', 'https://name@a', 'https://a/b c',
    'https://a\\b', 'https://a:/v1', 'https://a?b', 'https://a/#b', 'ftp://a']) {
    await save(match, 'gpt');
    assert.equal(saved, undefined, match);
    await assert.rejects(transport({}, { match, transportModels: ['gpt'] }));
  }
  for (const name of ['constructor', ' prototype ', '__proto__', 'two names', 'a\x01b']) {
    await save('https://example.org', name);
    assert.equal(saved, undefined, name);
    assert.match(controls.status.textContent, /模型 ID/);
    await assert.rejects(transport({}, { transportModels: [name] }));
  }
  changeTheme({ lang: 'en' });
  await save('http://ordinary.example', 'gpt');
  assert.match(controls.status.textContent, /Use HTTPS/);
  await save('http://ordinary.example', '');
  assert.equal(saved.match, 'http://ordinary.example');
  for (const match of ['https://EXAMPLE.org:443/base/v1/', 'http://127.0.0.1:8090', 'http://[::1]']) {
    await save(match, ' gpt\nvendor/gpt, gpt ');
    assert.equal(saved.match, match);
    assert.deepEqual([...saved.transportModels], ['gpt', 'vendor/gpt']);
    const plugin = await transport({}, saved);
    assert.equal(plugin.auth.provider, 'pirten-compact');
  }
});

test('saving preserves namespace boundaries, model families and legacy bare model prefixes', async () => {
  const options = { providerRules: [
    { match: 'first', modelPrefix: 'vendor' }, { match: 'second', modelPrefix: 'vendor/gpt-' },
    { match: 'third', modelPrefix: 'bare-' },
  ] };
  let saved;
  const { controls } = await openSettings(options, values => { saved = values; });
  await controls.save.emit('click');
  for (const rules of [options, saved]) {
    assert.equal(providerRule('vendor/model', rules).match, 'first');
    assert.equal(providerRule('vendor/gpt-5', rules).match, 'second');
    assert.equal(providerRule('vendor2/model', rules), undefined);
    assert.equal(providerRule('bare-model', rules).match, 'third');
  }
});

test('an invalid first rule cannot silently promote another login endpoint', async () => {
  for (const providerRules of [[], [null, { match: 'https://free.pirten.com' }]]) {
    const { controls } = await openSettings({ providerRules, transportModels: ['gpt'] }, () => assert.fail());
    await controls.save.emit('click');
    assert.match(controls.status.textContent, /需要填写 ID/);
  }
});

test('Magpie page manifest and shipped assets follow the official page contract', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.magpie.page.file, 'page/index.html');
  assert.equal(pkg.magpie.page.icon, undefined);
  assert.deepEqual(pkg.magpie.permissions, []);
  for (const file of ['page/index.html', 'page/app.js', 'page/config.js', 'page/style.css']) {
    const source = await readFile(path.join(root, file), 'utf8');
    assert.ok(source.length > 100, file + ' is unexpectedly empty');
  }
  const html = await readFile(path.join(root, 'page/index.html'), 'utf8');
  assert.match(html, /_magpie\/bridge\.js/);
  assert.match(html, /magpie/);
});

async function pageConfig() {
  const source = await readFile(path.join(root, 'page/config.js'), 'utf8');
  const context = { globalThis: {} };
  vm.runInNewContext(source, context);
  return context.globalThis.PirtenPageConfig;
}

test('manifest, page and gateway agree on defaults, boundaries and legacy thresholds', async () => {
  const config = await pageConfig();
  const { magpie } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const { providerRules, ...defaults } = config.defaults;
  assert.deepEqual(JSON.parse(JSON.stringify(defaults)), magpie.options);
  assert.equal(defaults.match, DEFAULT_ORIGIN);
  assert.equal(providerRule('pirten/gpt', { providerRules }).prefix, providerRule('pirten/gpt', magpie.options).prefix);
  for (const [key, read, min, max] of [
    ['turnLimit', turnLimit, 1, Number.MAX_SAFE_INTEGER], ['tokenLimit', tokenLimit, 1, Number.MAX_SAFE_INTEGER],
    ['modelItemLimit', modelItemLimit, 0, 100000], ['signalTokens', signalTokens, 1, Number.MAX_SAFE_INTEGER],
  ]) {
    assert.equal(read(), defaults[key]);
    for (const value of [min, max, min - 1, max + 1, 1.5, true, String(max)]) {
      const options = { [key]: value };
      const expected = value === min || value === max ? value : defaults[key];
      assert.equal(read(options), expected, key);
      assert.equal(config.normalize(options)[key], expected, key);
    }
  }
  const legacy = { turnThreshold: 80, tokenThreshold: 200000 };
  const current = { ...legacy, turnLimit: 79, tokenLimit: 190000 };
  for (const options of [legacy, current]) {
    assert.equal(turnLimit(options), options.turnLimit ?? 80);
    assert.equal(tokenLimit(options), options.tokenLimit ?? 200000);
    assert.equal(config.normalize(options).turnLimit, turnLimit(options));
    assert.equal(config.normalize(options).tokenLimit, tokenLimit(options));
  }
});

test('page config normalizes thresholds, provider rules and model names', async () => {
  const config = await pageConfig();
  const values = config.normalize({
    providerRules: [{ match: 'pirten', modelPrefix: 'pirten' }, { match: 'https://free.pirten.com' }],
    turnLimit: 99, tokenLimit: 1, modelItemLimit: -1,
    transportModels: 'gpt-5.4\n gpt-5.4, gpt-5.3 ', rotateIds: true,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(values.providerRules)), [
    { match: 'pirten', modelPrefix: 'pirten' },
    { match: 'https://free.pirten.com', modelPrefix: '' },
  ]);
  assert.equal(values.turnLimit, 99);
  assert.equal(values.tokenLimit, 1);
  assert.equal(values.modelItemLimit, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(values.transportModels)), ['gpt-5.4', 'gpt-5.3']);
  assert.equal(values.rotateIds, true);
});

test('page source uses only bridge options and theme APIs', async () => {
  const source = await readFile(path.join(root, 'page/app.js'), 'utf8');
  assert.match(source, /magpie\.options\.get/);
  assert.match(source, /magpie\.options\.set/);
  assert.match(source, /magpie\.ready/);
  assert.match(source, /magpie\.onTheme/);
  assert.doesNotMatch(source, /fetch\s*\(/);
  assert.doesNotMatch(source, /XMLHttpRequest/);
});
