import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

const root = import.meta.dirname;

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
