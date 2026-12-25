import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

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

test('page config normalizes thresholds, provider rules and model names', async () => {
  const source = await readFile(path.join(root, 'page/config.js'), 'utf8');
  const context = { globalThis: {} };
  vm.runInNewContext(source, context);
  const config = context.globalThis.PirtenPageConfig;
  const values = config.normalize({
    providerRules: [{ match: 'pirten', modelPrefix: 'pirten' }, { match: 'https://free.pirten.com' }],
    turnLimit: 99, tokenLimit: 1, modelItemLimit: -1,
    transportModels: 'gpt-5.4\n gpt-5.4, gpt-5.3 ', rotateIds: true,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(values.providerRules)), [
    { match: 'pirten', modelPrefix: 'pirten' },
    { match: 'https://free.pirten.com', modelPrefix: '' },
  ]);
  assert.equal(values.turnLimit, 78);
  assert.equal(values.tokenLimit, 180000);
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
