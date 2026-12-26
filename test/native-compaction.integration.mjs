import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INTERNAL_MARKER, RELAY_FIELD, RELAY_ID, estimateTokens } from '../pirten.middleware.js';

const ROOT = path.resolve(import.meta.dirname, '..');
function executable(name, configured, fallback) {
  const candidates = configured ? [configured] : [
    ...process.env.PATH.split(path.delimiter).map(dir => path.join(dir, name)), fallback,
  ];
  const binary = candidates.find(file => file && existsSync(file));
  assert.ok(binary, 'Cannot find ' + name + '. Set the test executable path explicitly.');
  return realpathSync(binary);
}
const MAGPIE_SOURCE = executable('magpie', process.env.MAGPIE_TEST_BINARY, '/Applications/magpie.app/Contents/MacOS/magpie');
const CODEX_SOURCE = executable('codex', process.env.CODEX_TEST_BINARY);
const bunDir = path.join(os.homedir(), '.cache/magpie/bun');
const cachedBun = existsSync(bunDir) && readdirSync(bunDir).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  .map(version => path.join(bunDir, version, 'magpie-bun')).find(file => existsSync(file));
const BUN_SOURCE = executable('bun', process.env.MAGPIE_TEST_BUN || cachedBun);
const PROVIDER = 'pirten';
const MODEL = 'gpt-5.4';
const TURN_LIMIT = 78;
const TOOL_REQUESTS = 2 * TURN_LIMIT + 2;
const TOOL = 'pirten_fixture_step';

function parseTurnMetadata(body) {
  const raw = body.client_metadata?.['x-codex-turn-metadata'];
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return {}; }
  }
  return raw && typeof raw === 'object' ? raw : {};
}

function compactRequest(body, url) {
  const metadata = parseTurnMetadata(body);
  return metadata.request_kind === 'compaction' || Boolean(metadata.compaction) || url.endsWith('/compact') ||
    (Array.isArray(body.input) && JSON.stringify(body.input.slice(-1)).includes('CONTEXT CHECKPOINT COMPACTION'));
}

function responseEvents(id, text, callTool, inputTokens) {
  const item = callTool ? {
    id: 'fc-' + id, type: 'function_call', call_id: 'call-' + id, name: TOOL,
    arguments: '{}', status: 'completed',
  } : {
    id: 'message-' + id,
    type: 'message',
    role: 'assistant',
    phase: 'final_answer',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  const response = {
    id,
    object: 'response',
    status: 'completed',
    error: null,
    model: MODEL,
    output: [item],
    usage: { input_tokens: inputTokens, output_tokens: 2, total_tokens: inputTokens + 2 },
  };
  const events = [
    { type: 'response.created', response: { id, object: 'response', status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', ...(callTool ? { arguments: '' } : { content: [] }) } },
    callTool ? { type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta: '{}' } :
      { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ];
  return events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join('');
}

class AppServerClient {
  constructor(executable, env, baseUrl, route) {
    this.route = route;
    this.cwd = env.CODEX_HOME;
    this.process = spawn(executable, this.arguments(baseUrl), {
      cwd: this.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.lines = createInterface({ input: this.process.stdout });
    this.queue = [];
    this.waiters = [];
    this.pending = [];
    this.stderr = '';
    this.nextId = 1;
    this.toolCalls = 0;
    this.process.stdin.on('error', () => {});
    this.lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.id !== undefined && message.method === 'item/tool/call') {
        if (message.params.tool !== TOOL) throw new Error('Unexpected dynamic tool');
        this.toolCalls++;
        this.send({ id: message.id, result: {
          success: true, contentItems: [{ type: 'inputText', text: 'Step ' + this.toolCalls + ' complete.' }],
        } });
        return;
      }
      const waiter = this.waiters.shift();
      if (waiter) waiter(message);
      else this.queue.push(message);
    });
    this.process.stderr.on('data', chunk => {
      this.stderr = (this.stderr + chunk.toString()).slice(-6000);
    });
  }

  arguments(baseUrl) {
    const config = {
      model: this.route + '/' + MODEL,
      model_provider: PROVIDER,
      model_context_window: 270000,
      model_auto_compact_token_limit: 220000,
      model_post_turn_compact_threshold_percent: 0,
      model_reasoning_effort: 'low',
      model_reasoning_summary: 'none',
      approval_policy: 'never',
      sandbox_mode: 'read-only',
      web_search: 'disabled',
      'model_providers.pirten.name': 'Local Pirten fixture',
      'model_providers.pirten.base_url': baseUrl,
      'model_providers.pirten.wire_api': 'responses',
      'model_providers.pirten.requires_openai_auth': false,
      'model_providers.pirten.request_max_retries': 0,
      'model_providers.pirten.stream_max_retries': 0,
      'analytics.enabled': false,
    };
    const args = ['app-server', '--stdio'];
    for (const [key, value] of Object.entries(config)) args.push('-c', key + '=' + JSON.stringify(value));
    return args;
  }

  send(message) {
    this.process.stdin.write(JSON.stringify(message) + '\n');
  }

  async next(timeout = 30000) {
    if (this.queue.length) return this.queue.shift();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Codex app-server response timed out\n' + this.stderr)), timeout);
      this.waiters.push(message => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  }

  async rpc(method, params, timeout = 30000) {
    const id = this.nextId++;
    this.send({ id, method, params });
    for (;;) {
      const message = await this.next(timeout);
      if (message.id === id && !message.method) {
        if (message.error) throw new Error(method + ': ' + JSON.stringify(message.error));
        return message.result;
      }
      if (message.method && message.id !== undefined) {
        this.send({ id: message.id, error: { code: -32601, message: 'Test client tools are disabled' } });
      } else {
        this.pending.push(message);
      }
    }
  }

  async start() {
    await this.rpc('initialize', {
      clientInfo: { name: 'codex_cli_rs', version: '1.0' },
      capabilities: { experimentalApi: true },
    });
    this.send({ method: 'initialized', params: {} });
    const result = await this.rpc('thread/start', {
      model: this.route + '/' + MODEL,
      modelProvider: PROVIDER,
      cwd: this.cwd,
      ephemeral: true,
      baseInstructions: 'Continue the task after compaction. Use only the provided test tool.',
      developerInstructions: '',
      sandbox: 'read-only',
      approvalPolicy: 'never',
      dynamicTools: [{
        name: TOOL, description: 'Record one simulated step.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      }],
      environments: [],
      selectedCapabilityRoots: [],
    });
    this.threadId = result.thread.id;
  }

  async turn(text) {
    const started = await this.rpc('turn/start', {
      threadId: this.threadId,
      input: [{ type: 'text', text }],
      effort: 'low',
      summary: 'none',
      environments: [],
    });
    const events = [];
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const message = this.pending.length ? this.pending.shift() : await this.next(deadline - Date.now());
      events.push(message);
      if (message.method === 'turn/completed' && message.params?.threadId === this.threadId &&
          message.params?.turn?.id === started.turn.id) return { turn: message.params.turn, events };
    }
    throw new Error('Codex turn timed out\n' + this.stderr);
  }

  async close() {
    this.lines.close();
    await stop(this.process);
  }
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  child.kill('SIGTERM');
  try { await exited; } finally { clearTimeout(timer); }
}

function runMagpie(binary, args, env, cwd, input) {
  const result = spawnSync(binary, args, { env, cwd, input, encoding: 'utf8', timeout: 30000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Magpie ' + args.join(' ') + ' failed\n' + result.stdout + result.stderr);
  return result.stdout;
}

async function reservePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function checkProviders(binary, env, root, baseUrl, plugin) {
  const catalogFile = path.join(plugin, 'page', 'active-providers.json');
  const catalogs = [];
  async function checkCatalog(expected) {
    // The gateway reloads its provider list asynchronously after a CLI change.
    let listed;
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        listed = JSON.parse(readFileSync(catalogFile, 'utf8')).ids.sort();
        if (listed.join() === expected.join()) break;
      } catch (error) {
        listed = error.message;
      }
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.deepEqual(listed, expected);
    catalogs.push(listed);
  }
  await checkCatalog([PROVIDER]);
  assert.match(readFileSync(path.join(plugin, 'page', 'index.html'), 'utf8'), /id="provider-list"/);
  runMagpie(binary, ['provider', 'on', 'work'], env, root);
  await checkCatalog([PROVIDER, 'work']);
  const totals = [];
  for (const model of ['work/work-model', PROVIDER + '/' + MODEL, 'work/work-model']) {
    const response = await fetch(baseUrl + '/responses', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, stream: true, input: [{ role: 'user', content: 'Reply OK' }],
        client_metadata: { session_id: 'shared-session', 'x-codex-window-id': 'shared-session:0' } }),
    });
    assert.equal(response.status, 200);
    const completed = (await response.text()).split('\n').filter(line => line.startsWith('data: {'))
      .map(line => JSON.parse(line.slice(6))).find(event => event.type === 'response.completed');
    totals.push(completed?.response.usage.total_tokens);
  }
  assert.deepEqual(totals, [12, 12, 900000]);
  runMagpie(binary, ['provider', 'off', 'work'], env, root);
  await checkCatalog([PROVIDER]);
  console.log(JSON.stringify({ verified: true, catalogs, totals }));
}

async function run(root, transport) {
  const rotated = Boolean(transport);
  const local = transport === 'local';
  const dedicated = rotated && !local;
  const target = rotated ? TOOL_REQUESTS : TURN_LIMIT + 2;
  let ordinary = 0;
  let scenario = 'turns';
  const plugin = path.join(root, 'plugin');
  const portable = path.join(root, 'portable');
  mkdirSync(portable);
  mkdirSync(plugin);
  // A macOS executable must keep its signed bundle. The portable marker lives
  // beside the bundle (or beside a standalone executable on other platforms).
  const app = path.resolve(MAGPIE_SOURCE, '../../..');
  const bundled = app.endsWith('.app');
  const binary = path.join(portable, bundled ? 'magpie.app/Contents/MacOS/magpie' : 'magpie');
  if (bundled) cpSync(app, path.join(portable, 'magpie.app'), { recursive: true });
  else copyFileSync(MAGPIE_SOURCE, binary);
  writeFileSync(path.join(portable, '.portable'), '');
  for (const name of ['package.json', 'index.js', 'local-relay.mjs', 'pirten.hooks.mjs', 'pirten.middleware.js', 'pirten.provider.mjs', 'provider-catalog.mjs']) {
    copyFileSync(path.join(ROOT, name), path.join(plugin, name));
  }
  cpSync(path.join(ROOT, 'page'), path.join(plugin, 'page'), { recursive: true });
  const home = path.join(root, 'home');
  const config = path.join(root, 'config');
  const cache = path.join(root, 'cache');
  const data = path.join(root, 'data');
  const state = path.join(root, 'plugin-state');
  const codexHome = path.join(root, 'codex-home');
  for (const directory of [home, config, cache, data, codexHome, state]) mkdirSync(directory, { recursive: true });
  const expired = path.join(state, 'a'.repeat(64) + '.json');
  writeFileSync(expired, JSON.stringify({ version: 1, attempts: 10 }));
  utimesSync(expired, 1, 1);

  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    XDG_DATA_HOME: data,
    XDG_STATE_HOME: path.join(root, 'state'),
    CODEX_HOME: codexHome,
    MAGPIE_NO_KEYCHAIN: '1',
    ...(rotated ? {} : { MAGPIE_NO_ACCOUNTS: '1' }),
    MAGPIE_TEST_SANDBOX: home,
  };
  env.MAGPIE_BUN = BUN_SOURCE;
  env.TMPDIR = root;

  const server = createServer();
  const requests = [];
  const errors = [];
  server.on('request', async (request, response) => {
    try {
      if (request.method === 'GET') {
        const body = JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model', owned_by: 'local-fixture' }] });
        response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        response.end(body);
        return;
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const turn = parseTurnMetadata(body);
      const row = {
        compact: compactRequest(body, request.url),
        clientSession: body.client_metadata?.session_id,
        nestedSession: turn.session_id,
        nestedWindow: turn.window_id,
        clientThread: body.client_metadata?.thread_id,
        lastSummary: JSON.stringify(body.input).includes('SUMMARY_MARKER_' + Math.floor(ordinary / TURN_LIMIT)),
        bodyWindow: body.client_metadata?.['x-codex-window-id'],
        bodyContextWindow: turn.context_window_id,
        thread: turn.thread_id,
        cacheKey: body.prompt_cache_key,
        idHeaders: Object.keys(request.headers).filter(name =>
          /^(?:session[-_]id|thread[-_]id|x-codex-(?:window-id|turn-metadata))$/.test(name)),
        headerSession: request.headers['session-id'],
        headerThread: request.headers['thread-id'],
        headerWindow: request.headers['x-codex-window-id'],
        headerTurn: JSON.parse(request.headers['x-codex-turn-metadata'] || '{}'),
        authorized: request.headers.authorization === 'Bearer local-integration-fixture',
        inputItems: Array.isArray(body.input) ? body.input.length : 0,
        markerLeaked: Object.hasOwn(body, INTERNAL_MARKER) || Object.hasOwn(body, RELAY_FIELD),
        model: body.model,
      };
      if (process.env.PIRTEN_DEBUG && (!requests.length || row.compact || ordinary % TURN_LIMIT === 0)) {
        console.log(request.url, row);
      }
      requests.push(row);
      if (body.input?.at(-1)?.call_id === 'multipart-log') {
        row.forwardedSize = estimateTokens(body);
        row.blocks = body.input.at(-1).output.length;
      }
      if (!row.compact) ordinary++;
      assert.ok(requests.length <= target + 3, 'Unexpected compaction loop');
      const rejectTurn = (scenario === 'http' || scenario === 'sse') && !row.compact && ordinary === 2;
      if (rejectTurn || (scenario === 'refuse-checkpoint' && row.compact)) {
        const error = { code: 'session_turn_limit_exceeded', type: 'invalid_request_error', message: 'Turn limit reached' };
        if (scenario === 'sse') {
          const event = { type: 'response.failed', response: { status: 'failed', error } };
          response.writeHead(200, { 'Content-Type': 'text/event-stream' });
          response.end('event: response.failed\ndata: ' + JSON.stringify(event) + '\n\n');
        } else {
          response.writeHead(400, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error }));
        }
        return;
      }
      if (scenario === 'retry' && row.compact) {
        assert.match(body.input.at(-1).content[0].text, /CONTEXT CHECKPOINT COMPACTION/);
        assert.match(JSON.stringify(body.input), /KEEP_CURRENT_TASK/);
        if (requests.filter(item => item.compact).length === 1) {
          response.writeHead(400, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { code: 'context_length_exceeded',
            type: 'invalid_request_error', message: 'Checkpoint input too long' } }));
          return;
        }
        assert.match(JSON.stringify(body.input), /历史摘录/);
      }
      const text = row.compact ? 'SUMMARY_MARKER_' + Math.floor(ordinary / TURN_LIMIT) + ' preserved. Continue.' : 'OK';
      let inputTokens = 10;
      if (scenario === 'tokens' && !row.compact && ordinary <= 2) inputTokens = 179998 + ordinary;
      if (scenario === 'retry' && !row.compact && ordinary === 15) inputTokens = 180000;
      if (scenario === 'refuse-checkpoint' && !row.compact && ordinary === 2) inputTokens = 180000;
      const payload = responseEvents('fixture-' + requests.length, text, rotated && !row.compact && ordinary < target, inputTokens);
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Content-Length': Buffer.byteLength(payload) });
      response.end(payload);
    } catch (error) {
      errors.push(String(error));
      response.writeHead(500);
      response.end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  let gateway;
  let client;
  try {
    const upstreamPort = server.address().port;
    const gatewayPort = await reservePort();
    env.MAGPIE_ADDR = '127.0.0.1:' + gatewayPort;
    const endpoint = 'http://127.0.0.1:' + upstreamPort;

    const location = runMagpie(binary, ['data'], env, root);
    assert.ok(location.includes('files: ' + path.join(portable, 'data') + '\n') &&
      location.includes('portable:'), 'Refusing to configure a non-portable gateway');
    runMagpie(binary, ['plugin', 'add', plugin], env, root);
    const installed = JSON.parse(runMagpie(binary, ['plugin', 'list', '--json'], env, root));
    assert.deepEqual(installed.middleware[plugin].hooks.slice().sort(), ['onEvent', 'onProvider', 'onRequest', 'onResponse']);
    assert.equal(installed.middleware[plugin].failures, 0);
    const options = {
      // A stale legacy match must never override the first provider rule.
      match: rotated ? 'http://127.0.0.1:1' : endpoint,
      modelPrefix: PROVIDER + '/',
      providerRules: [
        { match: endpoint, modelPrefix: PROVIDER + '/' },
        { match: 'work', turnLimit: 2, tokenLimitEnabled: false, tokenLimit: 1, signalTokens: 900000 },
      ],
      autoCompact: true,
      turnLimit: TURN_LIMIT,
      modelItemLimit: 0,
      tokenLimit: 180000,
      rotateIds: transport === 'pirten-compact',
      fallbackTrim: true,
      transportModels: dedicated ? [MODEL] : [],
      stateDirectory: state,
    };
    if (local) {
      options.providerRules[0] = { match: PROVIDER, rotateIds: true, syncHeaders: true };
      options.providerRules[1].rotateIds = true;
    }
    if (transport === 'magpie-auto-compact') {
      options.transportProvider = transport;
      options.transportBaseURL = endpoint;
      options.providerRules.push({ match: transport, rotateIds: true });
    }
    runMagpie(binary, ['plugin', 'options', plugin, JSON.stringify(options)], env, root);
    if (dedicated) runMagpie(binary, ['plugin', 'login', transport, 'api'], env, root, 'local-integration-fixture\n');
    else {
      for (const [id, model, key] of [[PROVIDER, MODEL, 'local-integration-fixture'], ['work', 'work-model', 'local-work-fixture']]) {
        runMagpie(binary, ['provider', 'add', id, 'id=' + id, 'responses=' + endpoint + '/v1',
          'key=' + key, 'models=' + model, 'list=off', 'errors=pass', 'patience=off', 'socket=off',
          'codex=as-sent'], env, root);
      }
      runMagpie(binary, ['provider', 'off', 'work'], env, root);
    }

    gateway = spawn(binary, ['serve'], { env, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let gatewayLog = '';
    gateway.stdout.on('data', chunk => { gatewayLog = (gatewayLog + chunk.toString()).slice(-6000); });
    gateway.stderr.on('data', chunk => { gatewayLog = (gatewayLog + chunk.toString()).slice(-6000); });
    const baseUrl = 'http://' + env.MAGPIE_ADDR + '/v1';
    let ready = false;
    for (let attempt = 0; attempt < 120; attempt++) {
      if (gateway.exitCode !== null) throw new Error('Isolated Magpie exited\n' + gatewayLog);
      try {
        const response = await fetch(baseUrl + '/models');
        await response.arrayBuffer();
        if (response.ok) { ready = true; break; }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, 'Isolated Magpie did not start\n' + gatewayLog);

    const cleanClientHome = path.join(root, 'client');
    mkdirSync(cleanClientHome);
    client = new AppServerClient(CODEX_SOURCE, { ...env, CODEX_HOME: cleanClientHome }, baseUrl, dedicated ? transport : PROVIDER);
    await client.start();
    const turnEvents = [];
    for (let number = 1; number <= (rotated ? 1 : target); number++) {
      const prompt = number === 1
        ? 'Remember PIRTEN_NATIVE_COMPACTION_MARKER. Reply OK.'
        : number > TURN_LIMIT ? 'Continue the task and preserve its marker. Reply briefly.' : 'Reply OK.';
      const result = await client.turn(prompt);
      assert.equal(result.turn.status, 'completed', 'Codex turn ' + number + ' failed ' +
        JSON.stringify(result.turn.error) + '\n' + gatewayLog);
      turnEvents.push(...result.events);
      if (!rotated && number < TURN_LIMIT) assert.equal(requests.filter(item => item.compact).length, 0);
    }

    const expected = rotated ? [79, 158] : [79];
    const compactions = requests.flatMap((row, i) => row.compact ? [i + 1] : []);
    assert.deepEqual(errors, []);
    assert.deepEqual(compactions, expected, JSON.stringify(requests.slice(-3)));
    assert.equal(requests.length, target + expected.length);
    assert.equal(client.toolCalls, rotated ? target - 1 : 0);
    assert.ok(turnEvents.some(event => event.method === 'thread/compacted' ||
      (event.method === 'item/completed' && event.params?.item?.type === 'contextCompaction')));
    assert.equal(existsSync(expired), false, 'the Bun host must expire the obsolete counter');
    const counterFiles = readdirSync(state).filter(name => name.endsWith('.json'));
    const counterRows = counterFiles.map(name => JSON.parse(readFileSync(path.join(state, name), 'utf8')));
    const counters = counterRows.map(row => row.attempts).sort((a, b) => a - b);
    assert.deepEqual(counters, rotated ? [2, 78, 78] : [2, 78]);
    const calibrationDeadline = Date.now() + 2000;
    while (counterRows.some(row => !Number.isSafeInteger(row.inputTokens)) && Date.now() < calibrationDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
      for (let index = 0; index < counterFiles.length; index++) {
        counterRows[index] = JSON.parse(readFileSync(path.join(state, counterFiles[index]), 'utf8'));
      }
    }
    assert.ok(counterRows.every(row => Number.isSafeInteger(row.inputTokens) && row.inputTokens > 0 &&
      Number.isSafeInteger(row.serializedSize) && row.serializedSize > 0), 'Magpie did not persist real input-token calibration');
    assert.equal(existsSync(path.join(state, 'rotation-key')), rotated);

    const windows = new Set();
    const contexts = new Set();
    const sessions = new Set();
    let start = 0;
    for (const end of [...compactions, requests.length]) {
      const first = requests[start];
      assert.ok(first.bodyContextWindow && first.bodyWindow && first.clientSession);
      windows.add(first.bodyWindow);
      contexts.add(first.bodyContextWindow);
      sessions.add(first.clientSession);
      if (start) {
        assert.ok(first.inputItems < requests[start - 2].inputItems, 'History did not shrink');
        assert.ok(first.lastSummary, 'The new window must contain the generated summary');
      }
      for (const row of requests.slice(start, end)) {
        assert.ok(!row.markerLeaked);
        assert.equal(row.model, MODEL);
        assert.equal(row.clientSession, first.clientSession);
        assert.equal(row.clientSession, row.nestedSession);
        assert.equal(row.clientThread, row.thread);
        assert.equal(row.thread, row.clientSession);
        assert.ok(row.bodyWindow.startsWith(row.thread + ':'));
        assert.equal(row.cacheKey, row.clientSession);
        assert.equal(row.nestedWindow, row.bodyWindow);
        assert.equal(row.bodyWindow, first.bodyWindow);
        assert.equal(row.bodyContextWindow, first.bodyContextWindow);
        assert.ok(row.authorized);
        assert.equal(row.headerSession, row.clientSession);
        assert.equal(row.headerThread, row.thread);
        assert.equal(row.headerWindow, row.bodyWindow);
        assert.equal(row.headerTurn.session_id, row.clientSession);
        assert.equal(row.headerTurn.context_window_id, row.bodyContextWindow);
        assert.equal(row.headerTurn.thread_id, row.thread);
        assert.equal(row.headerTurn.window_id, row.bodyWindow);
        if (rotated) assert.notEqual(row.clientSession, client.threadId);
        else assert.equal(row.clientSession, client.threadId);
      }
      start = end;
    }
    assert.equal(windows.size, expected.length + 1);
    assert.equal(contexts.size, expected.length + 1);
    assert.equal(sessions.size, rotated ? expected.length + 1 : 1);
    console.log(JSON.stringify({
      verified: true, transport, rotation: rotated, requests: requests.length, toolCalls: client.toolCalls, compactions,
      counters, calibratedInputTokens: counterRows.map(row => row.inputTokens),
      sessions: sessions.size, contexts: contexts.size, idHeaders: requests[0].idHeaders,
      inputItems: compactions.map(n => [requests[n - 2].inputItems, requests[n].inputItems]),
    }));
    if (local) {
      const ledger = readFileSync(path.join(portable, 'data', 'usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      const original = ledger.filter(row => row.provider === PROVIDER);
      const relay = ledger.filter(row => row.provider === RELAY_ID);
      assert.equal(original.length, requests.length);
      assert.equal(relay.length, requests.length);
      assert.ok(original.every(row => row.in === 10 && row.out === 2));
      assert.ok(relay.every(row => row.in === 0 && row.out === 0 && !row.cache_read && !row.cache_write));
      console.log(JSON.stringify({ verified: true, upstreamCalls: original.length, relayTokens: 0 }));
    }
    if (!rotated) {
      async function startScenario(name) {
        await client.close();
        ordinary = 0;
        requests.length = 0;
        scenario = name;
        client = new AppServerClient(CODEX_SOURCE, { ...env, CODEX_HOME: cleanClientHome }, baseUrl, PROVIDER);
        await client.start();
      }

      // Keep the native threshold above the reported input to distinguish
      // our signal from Codex's own automatic compaction.
      await startScenario('tokens');
      const cumulativeTokens = [];
      for (let i = 0; i < 3; i++) {
        const { turn, events } = await client.turn('Check the input threshold. Reply OK.');
        assert.equal(turn.status, 'completed');
        const usage = events.findLast(event => event.method === 'thread/tokenUsage/updated');
        cumulativeTokens.push(usage?.params.tokenUsage.total.totalTokens);
      }
      assert.deepEqual(errors, []);
      assert.deepEqual(requests.map(row => row.compact), [false, false, true, false]);
      assert.ok(requests[3].lastSummary);
      assert.notEqual(requests[3].bodyContextWindow, requests[0].bodyContextWindow);
      assert.deepEqual(cumulativeTokens, [180001, 1180001, 1180025]);
      console.log(JSON.stringify({ verified: true, inputTokens: [179999, 180000], compactionRequest: 3, cumulativeTokens }));

      await startScenario('retry');
      for (let i = 1; i <= 16; i++) {
        const { turn } = await client.turn(i === 15 ? 'KEEP_CURRENT_TASK' : 'Reply OK.');
        assert.deepEqual(errors, []);
        assert.equal(turn.status, 'completed', JSON.stringify(turn.error));
      }
      const checkpoints = requests.filter(row => row.compact);
      assert.equal(checkpoints.length, 2);
      assert.ok(checkpoints[1].inputItems < checkpoints[0].inputItems - 1);
      assert.ok(requests.at(-1).lastSummary);
      assert.notEqual(requests.at(-1).bodyContextWindow, requests[0].bodyContextWindow);
      console.log(JSON.stringify({ verified: true, checkpointRetry: checkpoints.map(row => row.inputItems) }));

      const output = Array.from({ length: 1500 }, () => ({ type: 'input_text', text: '字'.repeat(140) }));
      const large = await fetch(baseUrl + '/responses', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: PROVIDER + '/' + MODEL, stream: true,
          client_metadata: { session_id: 'budget-test', 'x-codex-window-id': 'budget-test:0' },
          input: [{ role: 'user', content: 'Summarize the log' },
            { type: 'function_call', name: 'log', arguments: '{}', call_id: 'multipart-log' },
            { type: 'function_call_output', call_id: 'multipart-log', output }] }),
      });
      await large.arrayBuffer();
      assert.equal(large.status, 200);
      const last = requests.at(-1);
      assert.equal(last.markerLeaked, false);
      assert.equal(last.blocks, output.length);
      assert.ok(last.forwardedSize < 180000, 'Oversized log was forwarded: ' + last.forwardedSize + '\n' + gatewayLog);
      console.log(JSON.stringify({ verified: true, blocks: last.blocks, forwardedSize: last.forwardedSize }));

      for (const name of ['http', 'sse', 'refuse-checkpoint']) {
        await startScenario(name);
        const refused = name === 'refuse-checkpoint';
        const statuses = [];
        for (let i = 0; i < (refused ? 4 : 3); i++) {
          const { turn } = await client.turn('Continue the original task. Reply OK.');
          statuses.push(turn.status);
        }
        assert.deepEqual(errors, []);
        assert.deepEqual(statuses, refused ? ['completed', 'completed', 'failed', 'failed'] :
          ['completed', 'failed', 'completed'], name);
        assert.deepEqual(requests.map(row => row.compact), [false, false, true, refused], name);
        if (!refused) {
          assert.ok(requests[3].lastSummary);
          assert.notEqual(requests[3].bodyContextWindow, requests[0].bodyContextWindow);
        }
        console.log(JSON.stringify({ verified: true, rejection: name, statuses }));
      }
      scenario = 'providers';
      await checkProviders(binary, env, root, baseUrl, plugin);
      assert.deepEqual(errors, []);
    }
  } finally {
    if (client) await client.close();
    await stop(gateway);
    server.closeAllConnections();
    await new Promise(resolve => server.close(() => resolve()));
  }
}

async function main() {
  for (const transport of [undefined, 'local', 'pirten-compact', 'magpie-auto-compact']) {
    const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'magpie-pirten-native-'));
    try { await run(root, transport); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
}

main().catch(error => {
  console.error(error.stack || String(error));
  process.exitCode = 1;
});
