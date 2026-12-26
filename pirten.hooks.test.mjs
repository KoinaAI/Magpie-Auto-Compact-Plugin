import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import transport from './pirten.provider.mjs';
import { syncIdHeaders } from './local-relay.mjs';
import { onRequest as countRequest, onResponse as countResponse } from './pirten.hooks.mjs';
import { events, historyUsage, INTERNAL_MARKER, RELAY_FIELD, onEvent, onProvider, onRequest, onResponse } from './pirten.middleware.js';

const provider = { id: 'pirten', origin: 'https://free.pirten.com' };
const defaultOptions = { match: 'https://free.pirten.com', turnLimit: 78, modelItemLimit: 0, tokenLimit: 180000 };

function request(windowId = 'thread:0', input = []) {
  return {
    model: 'pirten/gpt-6.3-astra',
    prompt_cache_key: 'thread',
    input,
    client_metadata: {
      session_id: 'session',
      'x-codex-window-id': windowId,
      'x-codex-turn-metadata': JSON.stringify({
        session_id: 'session',
        thread_id: 'thread',
        window_id: windowId,
        context_window_id: 'context-' + windowId,
        turn_id: 'turn-1',
        request_kind: 'turn',
      }),
    },
  };
}

async function inState(options, run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pirten-hook-test-'));
  try {
    await run({ ...options, stateDirectory: directory });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function upstream(body, options, path = '/v1/responses') {
  const ctx = { protocol: 'responses', path, provider, options, state: {} };
  const clean = onRequest(body, ctx) ?? body;
  const outgoing = onProvider(clean, ctx) ?? clean;
  return { outgoing, ctx };
}

test('persistent counters recover history, separate windows, and skip compaction requests', () => {
  return inState(defaultOptions, async options => {
    const first = await countRequest(request(), { protocol: 'responses', agent: 'codex', options, session: 'session' });
    assert.equal(first.__magpie_pirten_turn_limit_v1.attempts, 1);

    const history = request('thread:0', [
      { type: 'message', role: 'assistant', content: 'first reply' },
      { role: 'user', content: 'next' },
      { type: 'function_call', name: 'run', call_id: 'call-1', arguments: '{}' },
    ]);
    const recovered = await countRequest(history, { protocol: 'responses', agent: 'codex', options, session: 'session' });
    assert.equal(recovered.__magpie_pirten_turn_limit_v1.attempts, 3);
    assert.equal(recovered.__magpie_pirten_turn_limit_v1.modelItems, 2);

    const compact = request('thread:0', [{ type: 'compaction', summary: 'short summary' }]);
    compact.client_metadata['x-codex-turn-metadata'] = JSON.stringify({ session_id: 'session', thread_id: 'thread',
      window_id: 'thread:0', context_window_id: 'context-thread:0', request_kind: 'compaction' });
    const compacted = await countRequest(compact, { protocol: 'responses', agent: 'codex', options, session: 'session' });
    assert.equal(compacted.__magpie_pirten_turn_limit_v1.attempts, 3);
    assert.equal(compacted.__magpie_pirten_turn_limit_v1.compact, true);

    const nextWindow = await countRequest(request('thread:1'), { protocol: 'responses', agent: 'codex', options, session: 'session' });
    assert.equal(nextWindow.__magpie_pirten_turn_limit_v1.attempts, 1);
  });
});

test('a removed state directory is recreated on the next request in the same host', () =>
  inState(defaultOptions, async options => {
    const ctx = { protocol: 'responses', options };
    await countRequest(request(), ctx);
    await rm(options.stateDirectory, { recursive: true });
    const marked = await countRequest(request('thread:0', [{ role: 'assistant' }]), ctx);
    assert.equal(marked.__magpie_pirten_turn_limit_v1.attempts, 2);
    assert.equal((await readdir(options.stateDirectory)).length, 1);
  }));

test('maintenance expires only idle recognized v1 counters and bounds deletions per sweep', () =>
  inState(defaultOptions, async options => {
    const directory = options.stateDirectory;
    const counter = { version: 1, attempts: 3, inputTokens: 120, serializedSize: 100 };
    const name = index => index.toString(16).padStart(64, '0') + '.json';
    async function age(filename, data = counter) {
      const file = path.join(directory, filename);
      await writeFile(file, JSON.stringify(data));
      await utimes(file, 1, 1);
    }
    const expired = Array.from({ length: 66 }, (_, index) => name(index));
    for (const filename of expired) await age(filename);
    await age(name(70), { ...counter, version: 2 });
    await age(name(71), { ...counter, unrelated: true });
    await age(name(72), { ...counter, attempts: -1 });
    await age(name(73));
    await age(name(73) + '.lock');
    await writeFile(path.join(directory, name(74)), JSON.stringify(counter));
    await mkdir(path.join(directory, name(75)));
    await age('rotation-key');
    await age('other.json');
    if (process.platform !== 'win32') await symlink('other.json', path.join(directory, name(76)));
    const retained = (await readdir(directory)).filter(file => !expired.includes(file));
    const ctx = { protocol: 'responses', options };
    await countRequest(request(), ctx);
    const remaining = async () => (await readdir(directory)).filter(file => expired.includes(file));
    const deadline = Date.now() + 3000;
    while ((await remaining()).length > 2 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await countRequest(request(), ctx);
    assert.equal((await remaining()).length, 2);
    const files = await readdir(directory);
    for (const file of retained) assert.ok(files.includes(file), file);
    assert.ok(files.includes(path.basename(ctx.state.pirtenCounterSample.file)));
  }));

test('concurrent requests are serialized and history does not recount saved attempts', () => {
  return inState(defaultOptions, async options => {
    const context = { protocol: 'responses', agent: 'codex', options, session: 'session' };
    const results = await Promise.all(Array.from({ length: 20 }, () => countRequest(request(), context)));
    assert.deepEqual(results.map(item => item.__magpie_pirten_turn_limit_v1.attempts).sort((a, b) => a - b),
      Array.from({ length: 20 }, (_, index) => index + 1));
    const saved = await readdir(options.stateDirectory);
    assert.equal(saved.filter(name => name.endsWith('.json')).length, 1);
  });
});

test('a busy counter respects the gateway deadline and cancellation without advancing state', () =>
  inState(defaultOptions, async options => {
    const ctx = { protocol: 'responses', options };
    await countRequest(request(), ctx);
    const { file } = ctx.state.pirtenCounterSample;
    await writeFile(file + '.lock', 'owner');
    const started = Date.now();
    await assert.rejects(countRequest(request(), ctx), /busy/);
    assert.ok(Date.now() - started < 1250);
    const controller = new AbortController();
    const pending = countRequest(request(), { ...ctx, signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(pending, /cancelled/);
    assert.equal(await readFile(file + '.lock', 'utf8'), 'owner');
    assert.equal(JSON.parse(await readFile(file, 'utf8')).attempts, 1);
    assert.equal((await readdir(options.stateDirectory)).length, 2);
  }));

test('cancelled waiters leave the local queue and a failed owner hands off to the next request', () =>
  inState(defaultOptions, async options => {
    const ctx = { protocol: 'responses', options };
    await countRequest(request(), ctx);
    const { file } = ctx.state.pirtenCounterSample;
    await writeFile(file + '.lock', 'other host');
    const owner = new AbortController();
    const waiter = new AbortController();
    const submit = signal => countRequest(request(), { protocol: 'responses', options, signal });
    const first = assert.rejects(submit(owner.signal), /cancelled/);
    const second = assert.rejects(submit(waiter.signal), /cancelled/);
    const next = submit();
    const independent = await countRequest(request('another'), { protocol: 'responses', options });
    assert.equal(independent.__magpie_pirten_turn_limit_v1.attempts, 1);
    waiter.abort();
    await second;
    owner.abort();
    await first;
    assert.equal(await readFile(file + '.lock', 'utf8'), 'other host');
    await unlink(file + '.lock');
    assert.equal((await next).__magpie_pirten_turn_limit_v1.attempts, 2);
    assert.equal((await submit()).__magpie_pirten_turn_limit_v1.attempts, 3);
  }));

test('only the abandoned owner is removed when concurrent requests reclaim a stale lock', () =>
  inState(defaultOptions, async options => {
    const ctx = { protocol: 'responses', options };
    await countRequest(request(), ctx);
    const { file } = ctx.state.pirtenCounterSample;
    for (const suffix of ['.lock', '.lock.reap']) {
      await writeFile(file + suffix, 'abandoned');
      await utimes(file + suffix, 1, 1);
    }
    // An independent module instance shares the files but has its own queue.
    const other = await import('./pirten.hooks.mjs?second-host');
    const requests = Array.from({ length: 20 }, (_, i) => {
      const submit = i % 2 ? other.onRequest : countRequest;
      return submit(request(), { protocol: 'responses', options });
    });
    const counts = (await Promise.all(requests)).map(body => body.__magpie_pirten_turn_limit_v1.attempts);
    assert.deepEqual(counts.sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 2));
    assert.deepEqual(await readdir(options.stateDirectory), [path.basename(file)]);
  }));

test('rotation shares one atomic seed and subsequent reads bypass the creation lock', () =>
  inState({ autoCompact: false, rotateIds: true }, async options => {
    const rotate = async () => {
      const marked = await countRequest(request(), { protocol: 'responses', options });
      return marked.__magpie_pirten_turn_limit_v1.rotation;
    };
    const rotations = await Promise.all(Array.from({ length: 10 }, rotate));
    for (const rotation of rotations) assert.deepEqual(rotation, rotations[0]);
    const file = path.join(options.stateDirectory, 'rotation-key');
    await writeFile(file + '.lock', 'busy');
    assert.deepEqual(await rotate(), rotations[0]);
    await writeFile(file, 'a'.repeat(64) + 'broken');
    await assert.rejects(rotate(), /rotation key is invalid/);
  }));

test('a later reservation alone does not discard a successful calibration', () =>
  inState(defaultOptions, async options => {
    const body1 = request('thread:0', [{ role: 'user', content: 'x'.repeat(1200) }]);
    const ctx1 = { protocol: 'responses', options, session: 'session', success: true, state: {} };
    const marked1 = await countRequest(body1, ctx1);
    await countResponse({ status: 'completed', usage: { input_tokens: 100000 } }, ctx1);

    const body2 = request('thread:0', [{ role: 'user', content: 'x'.repeat(1500) }]);
    const ctx2 = { protocol: 'responses', options, session: 'session', success: true, state: {} };
    const marked2 = await countRequest(body2, ctx2);
    assert.equal(marked2.__magpie_pirten_turn_limit_v1.estimatedTokens,
      100000 + marked2.__magpie_pirten_turn_limit_v1.serializedSize -
        marked1.__magpie_pirten_turn_limit_v1.serializedSize);

    const body3 = request('thread:0', [{ role: 'user', content: 'next incremental input' }]);
    body3.previous_response_id = 'response-2';
    const ctx3 = { protocol: 'responses', options, session: 'session', success: true, state: {} };
    const marked3 = await countRequest(body3, ctx3);
    assert.equal(marked3.__magpie_pirten_turn_limit_v1.estimatedTokens,
      100000 + marked3.__magpie_pirten_turn_limit_v1.serializedSize);

    await countResponse({ status: 'completed', usage: { input_tokens: 110000 } }, ctx2);
    const [filename] = (await readdir(options.stateDirectory)).filter(name => name.endsWith('.json'));
    const savedAfterLateResponse = JSON.parse(await readFile(path.join(options.stateDirectory, filename), 'utf8'));
    assert.equal(savedAfterLateResponse.attempts, 3);
    assert.equal(savedAfterLateResponse.inputTokens, 110000);
    assert.equal(savedAfterLateResponse.sampleAttempt, 2);

    await countResponse({ status: 'completed', usage: { input_tokens: 125000 } }, ctx3);
    const saved = JSON.parse(await readFile(path.join(options.stateDirectory, filename), 'utf8'));
    assert.equal(saved.inputTokens, 125000);
    assert.equal(saved.fullInputTokens, 110000);
    assert.equal(saved.serializedSize, marked3.__magpie_pirten_turn_limit_v1.serializedSize);
  }));

test('failed requests and late successes cannot replace the newest successful sample', () =>
  inState(defaultOptions, async options => {
    const contexts = Array.from({ length: 4 }, () => ({ protocol: 'responses', options }));
    for (const ctx of contexts) await countRequest(request(), ctx);
    const read = async () => JSON.parse(await readFile(contexts[0].state.pirtenCounterSample.file, 'utf8'));
    await countResponse(null, { ...contexts[3], success: false });
    await countResponse({ ...success, usage: { input_tokens: 300 } }, contexts[2]);
    const newest = await read();
    assert.equal(newest.attempts, 4);
    assert.equal(newest.sampleAttempt, 3);
    assert.equal(newest.inputTokens, 300);
    await countResponse({ ...success, usage: { input_tokens: 200 } }, contexts[1]);
    await countResponse({ ...success, usage: { input_tokens: 100 } }, contexts[0]);
    assert.deepEqual(await read(), newest);
  }));

test('full history uses its own baseline across incremental, shrinking and locally trimmed inputs', () =>
  inState(defaultOptions, async options => {
    for (const key of ['previous_response_id', 'conversation']) {
      const sample = async (size, usage, extra = {}) => {
        const body = { ...request(key, [{ role: 'user', content: 'x'.repeat(size) }]), ...extra };
        const ctx = { protocol: 'responses', options };
        const marked = await countRequest(body, ctx);
        const { ctx: route } = upstream(marked, options);
        const reply = { ...success, usage: { input_tokens: usage } };
        const changed = onResponse(reply, { ...route, status: 200 });
        await countResponse(changed || reply, ctx);
        return { ...marked.__magpie_pirten_turn_limit_v1, changed, file: ctx.state.pirtenCounterSample.file };
      };
      const initial = await sample(300000, 100000);
      const delta = await sample(10, 100020, { [key]: 'previous' });
      assert.equal(delta.estimatedTokens, 100000 + delta.serializedSize);
      const full = await sample(300120, 100040);
      assert.equal(full.estimatedTokens, 100000 + full.serializedSize - initial.serializedSize);
      assert.equal(full.changed, undefined);
      const shorter = await sample(30, 179999);
      assert.equal(shorter.estimatedTokens, shorter.serializedSize);
      const measured = await sample(90, 200);
      assert.ok(measured.estimatedTokens > 180000);
      assert.equal(measured.changed, undefined);
      const large = await sample(600000, 300);
      assert.ok(large.changed);
      const saved = JSON.parse(await readFile(initial.file, 'utf8'));
      assert.equal(saved.fullInputTokens, 200);
      assert.equal(saved.fullSize, measured.serializedSize);
      await writeFile(initial.file, JSON.stringify({ version: 1, attempts: 8, inputTokens: 179000, serializedSize: 10 }));
      const legacy = await sample(300000, 100000);
      assert.equal(legacy.attempts, 9);
      assert.equal(legacy.estimatedTokens, legacy.serializedSize);
    }
  }));

test('unknown or mismatched final routes cannot inflate a later signal even when usage is absent', () =>
  inState(defaultOptions, async options => {
    for (const [name, input, route] of [
      ['unrelated', 185000, { id: 'other' }], ['unknown', 185000], ['near', 179990], ['verified', 179990, provider],
    ]) {
      const ctx = { protocol: 'responses', options };
      await countRequest(request(name), ctx);
      await countResponse({ ...success, usage: { input_tokens: input, total_tokens: input + 20 } },
        { ...ctx, provider: route });
      const marked = await countRequest(request(name, [{ role: 'user', content: 'a'.repeat(300) }]),
        { protocol: 'responses', options });
      const next = { ...upstream(marked, options).ctx, status: 200 };
      assert.equal(onResponse({ ...success, usage: { input_tokens: 200 } }, next), undefined);
      assert.equal(Boolean(onResponse(success, next)), name === 'verified');
      if (input === 185000) assert.ok(marked.__magpie_pirten_turn_limit_v1.estimatedTokens < 1000);
    }
  }));

test('new profiles use auto-compact and upgraded profiles keep their original counters and rotation IDs', async () => {
  const configDirectory = await mkdtemp(path.join(os.tmpdir(), 'auto-compact-config-test-'));
  const previous = process.env.XDG_CONFIG_HOME;
  try {
    for (const folder of ['auto-compact', 'pirten-auto-compact']) {
      process.env.XDG_CONFIG_HOME = path.join(configDirectory, folder);
      const parent = path.join(process.env.XDG_CONFIG_HOME, 'magpie');
      const options = { ...defaultOptions, rotateIds: true };
      const initial = folder === 'auto-compact' ? options : { ...options, stateDirectory: path.join(parent, folder) };
      const first = await countRequest(request(), { protocol: 'responses', options: initial });
      const next = await countRequest(request(), { protocol: 'responses', options });
      assert.equal(first.__magpie_pirten_turn_limit_v1.attempts, 1);
      assert.equal(next.__magpie_pirten_turn_limit_v1.attempts, 2);
      assert.deepEqual(next.__magpie_pirten_turn_limit_v1.rotation, first.__magpie_pirten_turn_limit_v1.rotation);
      assert.deepEqual(await readdir(parent), [folder]);
      const files = await readdir(path.join(parent, folder));
      assert.equal(files.filter(name => name.endsWith('.json')).length, 1);
    }
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    await rm(configDirectory, { recursive: true, force: true });
  }
});

test('Codex rotation is stable for a window and changes on the next window', () => {
  return inState({ ...defaultOptions, rotateIds: true }, async options => {
    const ctx = { protocol: 'responses', agent: 'codex', options, session: 'session' };
    const original = request();
    const marked = await countRequest(original, ctx);
    const first = upstream(marked, options).outgoing;
    const repeated = upstream(await countRequest(request(), ctx), options).outgoing;
    assert.equal(first.client_metadata.session_id, repeated.client_metadata.session_id);
    assert.equal(first.client_metadata['x-codex-window-id'], repeated.client_metadata['x-codex-window-id']);
    assert.notEqual(first.client_metadata.session_id, 'session');
    const rotatedTurn = JSON.parse(first.client_metadata['x-codex-turn-metadata']);
    assert.match(rotatedTurn.context_window_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(rotatedTurn.turn_id, 'turn-1');
    assert.equal(JSON.parse(repeated.client_metadata['x-codex-turn-metadata']).context_window_id, rotatedTurn.context_window_id);
    assert.notEqual(first.prompt_cache_key, 'thread');
    assert.equal(first.client_metadata.thread_id, JSON.parse(first.client_metadata['x-codex-turn-metadata']).thread_id);
    assert.equal(first.client_metadata['x-codex-window-id'], JSON.parse(first.client_metadata['x-codex-turn-metadata']).window_id);
    assert.notEqual(first.client_metadata['x-codex-turn-metadata'], marked.client_metadata['x-codex-turn-metadata']);
    assert.equal(original.client_metadata.session_id, 'session');

    const next = upstream(await countRequest(request('thread:1'), ctx), options).outgoing;
    assert.notEqual(next.client_metadata.session_id, first.client_metadata.session_id);
    assert.notEqual(next.client_metadata['x-codex-window-id'], first.client_metadata['x-codex-window-id']);
  });
});

test('native compaction signal is target-provider scoped and marks both SSE and JSON replies', () => {
  return inState(defaultOptions, async options => {
    const ctx = { protocol: 'responses', agent: 'codex', options, session: 'session' };
    let body;
    for (let attempt = 0; attempt < 78; attempt++) body = await countRequest(request(), ctx);
    const stream = upstream(body, options).ctx;
    const response = { status: 'completed', output: [{ type: 'message', role: 'assistant', content: 'done' }],
      usage: { input_tokens: 40, output_tokens: 5, total_tokens: 45 } };
    const completed = onEvent({ type: 'response.completed', response }, stream);
    assert.equal(completed.response.usage.input_tokens, 40);
    assert.equal(completed.response.usage.total_tokens, 1000000);
    assert.equal(onEvent({ type: 'response.completed', response }, { ...stream, provider: { id: 'other' } }), undefined);
    const ordinary = { ...stream, state: { pirtenNativeCompaction: { version: 1, attempts: 1, modelItems: 0, estimatedTokens: 5 } } };
    assert.equal(onResponse(response, { ...ordinary, status: 200 }), undefined);
  });
});

test('token and model item limits signal, compaction does not signal again, and errors are normalized', () => {
  return inState({ ...defaultOptions, tokenLimit: 180000, modelItemLimit: 78 }, async options => {
    const tokenBody = request();
    tokenBody.input = [{ role: 'user', content: 'x'.repeat(600000) }];
    const marked = await countRequest(tokenBody, { protocol: 'responses', agent: 'codex', options, session: 'session' });
    const { ctx } = upstream(marked, options);
    const response = { status: 'completed', output: [], usage: { total_tokens: 10 } };
    assert.equal(onResponse(response, { ...ctx, status: 200 }).usage.total_tokens, 1000000);

    const compact = request();
    compact.client_metadata['x-codex-turn-metadata'] = JSON.stringify({ session_id: 'session', thread_id: 'thread',
      window_id: 'thread:0', context_window_id: 'context-thread:0', request_kind: 'compaction' });
    const compactBody = await countRequest(compact, { protocol: 'responses', agent: 'codex', options, session: 'session' });
    const compactContext = upstream(compactBody, options).ctx;
    assert.equal(onEvent({ type: 'response.completed', response }, compactContext), undefined);

    const error = onEvent({ type: 'error', sequence_number: 8,
      error: { code: 'session_turn_limit_exceeded', message: 'limit reached' } }, ctx);
    assert.equal(error.error.code, 'context_length_exceeded');
    assert.match(error.error.message, /session_turn_limit_exceeded.*limit reached/);
    assert.ok(events.includes('response.completed'));
    assert.ok(events.includes('error'));
  });
});

test('marked full turns can shed an oversized tool log before the first upstream reply', () =>
  inState(defaultOptions, async options => {
    const input = [
      { role: 'user', content: 'inspect the log' },
      { type: 'function_call', call_id: 'log', name: 'inspect', arguments: '{}' },
      { type: 'function_call_output', call_id: 'log', output: 'x'.repeat(600000) },
    ];
    const marked = await countRequest(request('big', input), { protocol: 'responses', options });
    const { ctx, outgoing } = upstream(marked, options);
    assert.ok(outgoing.input[2].output.length <= 180000);
    assert.deepEqual(outgoing.input.slice(0, 2), input.slice(0, 2));
    assert.equal(input[2].output.length, 600000);
    assert.ok(onResponse(success, { ...ctx, status: 200 }));
    assert.deepEqual(upstream(marked, { ...options, fallbackTrim: false }).outgoing.input, input);
    for (const key of ['previous_response_id', 'conversation']) {
      assert.deepEqual(upstream({ ...marked, [key]: 'prior' }, options).outgoing.input, input);
    }
  }));

test('signalling preserves usage details, larger totals and explicit legacy signals', () =>
  inState(defaultOptions, async options => {
    const marked = await countRequest(request(), { protocol: 'responses', options });
    const { ctx } = upstream(marked, options);
    const usage = { input_tokens: 180000, input_tokens_details: { cached_tokens: 150000 },
      output_tokens: 5, output_tokens_details: { reasoning_tokens: 3 }, total_tokens: 180005 };
    for (const [signalTokens, total_tokens] of [[undefined, 1000000], [1000000000, 1000000000], [100000, 180005]]) {
      const reply = onResponse({ ...success, usage }, { ...ctx, status: 200, options: { ...options, signalTokens } });
      assert.deepEqual(reply.usage, { ...usage, total_tokens });
    }
    assert.equal(usage.total_tokens, 180005);
  }));

test('genuine totals at or above a custom signal do not mark a pending checkpoint', () =>
  inState({ signalTokens: 45 }, async options => {
    const ctx = { protocol: 'responses', options };
    for (const total of [45, 46]) {
      await countRequest(request(), ctx);
      await countResponse({ ...success, usage: { input_tokens: 40, output_tokens: total - 40, total_tokens: total } }, ctx);
      const saved = JSON.parse(await readFile(ctx.state.pirtenCounterSample.file, 'utf8'));
      assert.equal(saved.phase, undefined);
      assert.equal(saved.inputTokens, 40);
    }
  }));

test('checkpoint retries reduce old history, retain the task and ignore out-of-order completions', () =>
  inState(defaultOptions, async options => {
    const system = { role: 'system', content: 'required' };
    const task = { role: 'user', content: 'finish the original task' };
    const history = [system, task, ...Array.from({ length: 12 }, (_, i) => [
      { type: 'function_call', call_id: String(i), name: 'run', arguments: '{}' },
      { type: 'function_call_output', call_id: String(i), output: 'result' },
    ]).flat()];
    const prompt = { role: 'user', content: [{ type: 'input_text',
      text: 'You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize.' }] };
    const compact = request('retry', [...history, prompt]);
    const context = () => ({ protocol: 'responses', options });
    const ordinary = context();
    const turn = await countRequest(request('retry', history), ordinary);
    const current = async () => JSON.parse(await readFile(ordinary.state.pirtenCounterSample.file, 'utf8'));
    const response = onResponse({ ...success, usage: { input_tokens: 180000 } },
      { ...upstream(turn, options).ctx, status: 200 });
    await countResponse(response, ordinary);
    assert.equal((await current()).phase, 'signalled');

    const first = context();
    const marked = await countRequest(compact, first);
    assert.deepEqual(upstream(marked, options).outgoing, compact);
    assert.equal((await current()).phase, 'running');
    await countResponse(null, { ...first, success: false });
    assert.equal((await current()).phase, 'failed');
    const retry = context();
    const next = await countRequest(compact, retry);
    const { outgoing, ctx } = upstream(next, options);
    assert.ok(outgoing.input.length < compact.input.length);
    assert.deepEqual(outgoing.input.slice(0, 2), [system, task]);
    assert.deepEqual(outgoing.input.slice(-13), compact.input.slice(-13));
    assert.equal(onResponse({ error: limitError }, { ...ctx, status: 400 }), undefined);
    assert.deepEqual(upstream(next, { ...options, fallbackTrim: false }).outgoing, compact);
    for (const extra of [{ previous_response_id: 'old' }, { conversation: 'old' },
      { input: [{ type: 'compaction' }, ...compact.input] }, { input: [{ type: 'item_reference' }, ...compact.input] }]) {
      assert.deepEqual(upstream({ ...next, ...extra }, options).outgoing, { ...compact, ...extra });
    }
    assert.deepEqual(upstream(next, options, '/v1/responses/compact').outgoing, compact);
    const last = context();
    assert.deepEqual(upstream(await countRequest(compact, last), options).outgoing, outgoing);
    await countResponse(success, last);
    await countResponse({ status: 'failed' }, retry);
    const saved = await current();
    assert.equal(saved.phase, 'completed');
    assert.equal(saved.attempts, 13);
    assert.equal(saved.compactSequence, 3);
    assert.deepEqual(upstream(await countRequest(compact, context()), options).outgoing, compact);
  }));

test('malformed or unrelated requests do not receive a counter marker', async () => {
  const result = await countRequest(request(), { protocol: 'chat', agent: 'codex', options: defaultOptions, session: 'session' });
  assert.equal(result, undefined);
  const missingWindow = { input: [], client_metadata: { session_id: 'session' } };
  assert.equal(await countRequest(missingWindow, { protocol: 'responses', agent: 'codex', options: defaultOptions }), undefined);
});

test('persistent counters only include the selected Provider model namespace', async () =>
  inState(defaultOptions, async options => {
    const unrelated = request();
    unrelated.model = 'other/gpt-6.3-astra';
    assert.equal(await countRequest(unrelated, { protocol: 'responses', options, model: unrelated.model }), undefined);
    const selected = request();
    const result = await countRequest(selected, { protocol: 'responses', options, model: selected.model });
    assert.equal(result.__magpie_pirten_turn_limit_v1.attempts, 1);

    const custom = { ...request(), model: 'local-pirten/gpt' };
    const customResult = await countRequest(custom, { protocol: 'responses',
      options: { ...options, match: 'local-pirten', modelPrefix: 'local-pirten/' }, model: custom.model });
    assert.equal(customResult.__magpie_pirten_turn_limit_v1.attempts, 1);

    const transport = { ...request(), model: 'pirten-compact/model' };
    const transportResult = await countRequest(transport, { protocol: 'responses',
      options: { ...options, transportModels: ['model'] }, model: transport.model });
    assert.equal(transportResult.__magpie_pirten_turn_limit_v1.attempts, 1);
  }));

test('provider rules keep independent model prefixes and can target multiple Providers', async () =>
  inState({ providerRules: [
    { match: 'https://free.pirten.com', modelPrefix: 'pirten/' },
    { match: 'second-provider', modelPrefix: 'second/' },
  ] }, async options => {
    const first = { ...request(), model: 'pirten/model-a' };
    const second = { ...request(), model: 'second/model-b' };
    const unrelated = { ...request(), model: 'third/model-c' };
    const context = model => ({ protocol: 'responses', options, model });
    const firstResult = await countRequest(first, context(first.model));
    const secondResult = await countRequest(second, context(second.model));
    assert.equal(firstResult.__magpie_pirten_turn_limit_v1.attempts, 1);
    assert.equal(secondResult.__magpie_pirten_turn_limit_v1.attempts, 1);
    assert.equal(await countRequest(unrelated, context(unrelated.model)), undefined);
    const saved = (await readdir(options.stateDirectory)).filter(name => name.endsWith('.json'));
    assert.equal(saved.length, 2);
  }));

test('native compression can be disabled while history fallback and turn-error compatibility stay configurable', async () =>
  inState({ autoCompact: false, fallbackTrim: false }, async options => {
    const body = request();
    const marked = await countRequest(body, { protocol: 'responses', options });
    assert.equal(marked, undefined);
    const { outgoing, ctx } = upstream(body, options);
    const reply = { status: 'completed', output: [], usage: { input_tokens: 12, total_tokens: 12 } };
    assert.equal(onResponse(reply, { ...ctx, status: 200 }), undefined);
    assert.equal(onProvider(body, ctx), undefined);
    const error = onResponse({ error: limitError }, { ...ctx, status: 400 });
    assert.equal(error.error.code, 'context_length_exceeded');
    assert.equal(outgoing.__magpie_pirten_turn_limit_v1, undefined);
  }));

const success = { status: 'completed', output: [{ role: 'assistant', content: 'ok' }] };
const limitError = { code: 'session_turn_limit_exceeded', message: 'Too many turns', request_id: 'req-1' };

test('per-provider thresholds, switches and rotation follow the selected route through both reply formats', () =>
  inState({ autoCompact: false, turnLimit: 1, tokenLimit: 1, providerRules: [
    { match: 'alpha', autoCompact: true, turnLimit: 3, tokenLimitEnabled: false, signalTokens: 900000, rotateIds: true },
    { match: 'beta', autoCompact: true, turnLimitEnabled: false, tokenLimit: 8000, signalTokens: 600000 },
    { match: 'off', enabled: false, autoCompact: true, rotateIds: true },
    { match: 'items', autoCompact: true, turnLimitEnabled: false, tokenLimitEnabled: false, modelItemLimit: 1 },
  ] }, async options => {
    async function send(id, tokens) {
      const body = { ...request(), model: id + '/model' };
      const hook = { protocol: 'responses', options };
      const marked = await countRequest(body, hook);
      const ctx = { ...hook, state: {}, provider: { id }, status: 200 };
      const clean = onRequest(marked ?? body, ctx) ?? body;
      const outgoing = onProvider(clean, ctx) ?? clean;
      const response = { ...success, usage: { input_tokens: tokens, output_tokens: 1, total_tokens: tokens + 1 } };
      const json = onResponse(response, ctx);
      const event = onEvent({ type: 'response.completed', response }, ctx);
      assert.deepEqual(json, event?.response);
      assert.equal(onResponse(response, { ...ctx, provider: { id: 'other' } }), undefined);
      await countResponse(json ?? response, hook);
      return { signal: json?.usage.total_tokens, outgoing, ctx };
    }
    const first = await send('alpha', 400000);
    assert.equal(first.signal, undefined);
    assert.notEqual(first.outgoing.client_metadata.session_id, 'session');
    const other = await send('beta', 7999);
    assert.equal(other.signal, undefined);
    assert.equal(other.outgoing.client_metadata.session_id, 'session');
    assert.equal(onResponse({ error: limitError }, { ...other.ctx, status: 400 }), undefined);
    assert.equal((await send('beta', 8000)).signal, 600000);
    assert.equal((await send('alpha', 5)).signal, undefined);
    options.providerRules.reverse();
    const third = await send('alpha', 5);
    assert.equal(third.signal, 900000);
    assert.deepEqual(third.outgoing.client_metadata, first.outgoing.client_metadata);
    assert.equal((await send('items', 1)).signal, 1000000);
    assert.equal((await send('off', 500000)).signal, undefined);
    assert.equal((await send('unknown', 500000)).signal, undefined);
    const files = (await readdir(options.stateDirectory)).filter(name => name.endsWith('.json'));
    assert.equal(files.length, 3);
    const states = await Promise.all(files.map(async name => JSON.parse(await readFile(path.join(options.stateDirectory, name)))));
    assert.ok(states.every(row => row.phase === 'signalled'));
  }));

test('provider policy edits preserve counters and entirely disabled triggers skip the counter', () =>
  inState({ providerRules: [{ match: 'pirten', turnLimit: 99, historyRecovery: false }] }, async options => {
    const rule = options.providerRules[0];
    const count = () => countRequest(request('window', [{ role: 'assistant' }]), { protocol: 'responses', options });
    assert.equal((await count()).__magpie_pirten_turn_limit_v1.attempts, 1);
    rule.turnLimit = 2;
    assert.ok(onResponse(success, { ...upstream(await count(), options).ctx, status: 200 }));
    rule.turnLimitEnabled = false;
    rule.tokenLimitEnabled = false;
    assert.equal(await count(), undefined);
    rule.rotateIds = true;
    const rotationOnly = await count();
    assert.equal(rotationOnly.__magpie_pirten_turn_limit_v1.attempts, 0);
    assert.notEqual(upstream(rotationOnly, options).outgoing.client_metadata.session_id, 'session');
  }));

test('untrusted relay tickets cannot skip provider counters and malformed metadata cannot break header sync', () =>
  inState({ providerRules: [{ match: 'alpha' }] }, async options => {
    const body = { ...request(), model: 'alpha/model', [RELAY_FIELD]: 'unissued-ticket' };
    const marked = await countRequest(body, {
      protocol: 'responses', agent: 'codex', model: body.model, options,
      origin: 'local', path: '/v1/responses',
    });
    assert.equal(Object.hasOwn(marked, RELAY_FIELD), false);
    assert.equal(marked[INTERNAL_MARKER].attempts, 1);
    const headers = new Headers({ 'session-id': 'unchanged' });
    assert.equal(syncIdHeaders(headers, { client_metadata: '{broken json' }), undefined);
    assert.equal(headers.get('session-id'), 'unchanged');
  }));

test('all eight feature combinations preserve independent rotation, trimming and signalling', async () => {
  const history = Array.from({ length: 78 }, () => [{ role: 'user' }, { role: 'assistant' }]).flat();
  for (const autoCompact of [false, true]) {
    for (const fallbackTrim of [false, true]) {
      for (const rotateIds of [false, true]) {
        await inState({ autoCompact, fallbackTrim, rotateIds }, async options => {
          for (const input of [[], history]) {
            const body = request('switches', input);
            const hook = { protocol: 'responses', options };
            const marked = await countRequest(body, hook);
            const { outgoing, ctx } = upstream(marked ?? body, options);
            assert.equal(outgoing.client_metadata.session_id !== 'session', rotateIds);
            assert.equal(outgoing.input.length < input.length, !autoCompact && fallbackTrim && input === history);
            assert.equal(Boolean(onResponse(success, { ...ctx, status: 200 })), autoCompact && input === history);
            assert.equal(Boolean(hook.state?.pirtenCounterSample), autoCompact);
            assert.equal(outgoing.__magpie_pirten_turn_limit_v1, undefined);
          }
          const files = await readdir(options.stateDirectory);
          assert.equal(files.includes('rotation-key'), rotateIds);
          assert.equal(files.some(name => name.endsWith('.json')), autoCompact);
        });
      }
    }
  }
});

test('native thresholds use the supplied range, and model items are an independent opt-in', () =>
  inState({ turnLimit: 80, tokenLimit: 200000 }, async options => {
    const many = Array.from({ length: 80 }, () => ({ type: 'function_call' }));
    const body = await countRequest(request('a', many), { protocol: 'responses', options });
    const { ctx } = upstream(body, options);
    const reply = (n, overrides = {}) => onResponse({ ...success, usage: { input_tokens: n, total_tokens: n } },
      { ...ctx, status: 200, options: { ...options, ...overrides } });
    assert.equal(reply(199999), undefined);
    assert.equal(reply(200000).usage.total_tokens, 1000000);
    assert.equal(reply(180000, { tokenLimit: 220000 }), undefined);
    assert.equal(reply(220000, { tokenLimit: 220000 }).usage.input_tokens, 220000);
    assert.equal(reply(10, { modelItemLimit: 81 }).usage.total_tokens, 1000000);
    ctx.state.pirtenNativeCompaction.attempts = 79;
    assert.equal(reply(10), undefined);
    ctx.state.pirtenNativeCompaction.attempts = 80;
    assert.equal(reply(10).usage.total_tokens, 1000000);
    assert.equal(onResponse({ ...success, status: 'incomplete' }, { ...ctx, status: 200 }), undefined);
    assert.equal(onResponse(success, { ...ctx, status: 503 }), undefined);
  }));

test('summary boundaries reset inferred replies, preserving the actual model item count', () => {
  const items = [
    { role: 'assistant' }, { type: 'function_call' }, { type: 'function_call_output' },
    { type: 'compaction' }, { type: 'reasoning' }, { type: 'function_call' }, { type: 'function_call' },
    { type: 'function_call_output' }, { role: 'assistant' }, { type: 'item_reference' },
  ];
  assert.deepEqual(historyUsage({ input: items }), { replies: 2, modelItems: 7 });
  items.push({ role: 'user', content: [{ type: 'input_text', text:
    'Another language model started to solve this problem and produced a summary of its thinking process. Continue.' }] });
  assert.deepEqual(historyUsage({ input: items }), { replies: 0, modelItems: 7 });
});

test('compaction is never signalled again, including errors and unmarked legacy requests', () => {
  const inputs = Array.from({ length: 80 }, () => ({ role: 'assistant', content: 'keep' }));
  for (const [body, url] of [
    [{ input: inputs }, '/v1/responses/compact?api-version=v1'],
    [{ input: [...inputs, { type: 'compaction_trigger' }] }],
    [{ input: [...inputs, { type: 'compaction_summary' }] }],
    [{ input: inputs, metadata: JSON.stringify({ compaction: {} }) }],
    [{ input: inputs, client_metadata: { 'x-codex-turn-metadata': JSON.stringify({ request_kind: 'compaction' }) } }],
    [{ input: [...inputs, { role: 'user', content: 'You are doing a CONTEXT CHECKPOINT COMPACTION.' }] }],
    [{ input: 'You are performing a CONTEXT CHECKPOINT COMPACTION.' }],
  ]) {
    const { outgoing, ctx } = upstream(body, {}, url);
    assert.equal(outgoing, body);
    assert.equal(onResponse({ error: limitError }, { ...ctx, status: 400 }), undefined);
    assert.equal(onEvent({ type: 'response.failed', response: { error: limitError } }, ctx), undefined);
  }
});

test('ordinary turns continue counting after remote compaction and with context management', () =>
  inState(defaultOptions, async options => {
    for (const type of ['compaction', 'compaction_summary']) {
      const body = request(type, [
        ...Array.from({ length: 77 }, () => [{ role: 'assistant' }, { role: 'user' }]).flat(),
        { type, encrypted_content: 'opaque' }, { role: 'assistant' }, { role: 'user', content: 'continue' },
      ]);
      const marked = await countRequest(body, { protocol: 'responses', options });
      const { ctx, outgoing } = upstream(marked, options);
      assert.equal(ctx.state.pirtenNativeCompaction.attempts, 2);
      assert.deepEqual(outgoing, body);
      assert.equal(onResponse({ ...success, usage: { input_tokens: 180000 } },
        { ...ctx, status: 200 }).usage.total_tokens, 1000000);
    }
    const configured = { ...request(), context_management: [{ type: 'compaction', compact_threshold: 200000 }] };
    const marked = await countRequest(configured, { protocol: 'responses', options });
    assert.equal(marked.__magpie_pirten_turn_limit_v1.attempts, 1);
    const { ctx } = upstream(marked, options);
    assert.equal(ctx.state.pirtenCompaction, false);
    for (const request_kind of ['memory', 'prewarm']) {
      const auxiliary = upstream({ metadata: { request_kind } }, options).ctx;
      assert.equal(onResponse({ error: limitError }, { ...auxiliary, status: 400 }), undefined);
    }
  }));

test('an unconfigured installation skips counting, trimming and error mapping for every provider', async () => {
  const input = Array.from({ length: 80 }, () => [{ role: 'user' }, { role: 'assistant' }]).flat();
  for (const options of [{}, { pagePort: 34861 }, { extra: true }, { providerRules: [] },
    { providerRules: null, match: provider.origin }, { providerRules: [], turnLimit: 1 }]) {
    for (const target of [provider, { id: 'work' }]) {
      const body = { ...request('new:0', input), model: target.id + '/model' };
      const ctx = { protocol: 'responses', provider: target, options, status: 400 };
      assert.equal(await countRequest(body, ctx), undefined);
      assert.equal(onRequest(body, ctx), undefined);
      assert.equal(onProvider(body, ctx), undefined);
      assert.equal(onResponse({ error: limitError }, ctx), undefined);
      assert.equal(onEvent({ type: 'error', error: limitError }, ctx), undefined);
    }
  }
});

test('only the selected provider normalizes the exact turn error and consumes the marker', () => {
  const body = { input: [], __magpie_pirten_turn_limit_v1: { version: 0 } };
  const { outgoing, ctx } = upstream(body, defaultOptions);
  assert.deepEqual(outgoing, { input: [] });
  const reply = { error: limitError };
  assert.equal(onResponse(reply, { ...ctx, status: 400 }).error.request_id, 'req-1');
  assert.equal(onResponse(reply, { ...ctx, status: 400 }).error.code, 'context_length_exceeded');
  const failed = onEvent({ type: 'response.failed', response: reply }, ctx);
  assert.equal(failed.response.error.code, 'context_length_exceeded');
  assert.equal(onResponse(reply, { ...ctx, status: 400, provider: { id: 'other' } }), undefined);
  assert.equal(onResponse({ error: { code: 'rate_limit_exceeded', message: limitError.code } },
    { ...ctx, status: 429 }), undefined);
});

test('unrelated metadata, tool results and unselected routing attempts stay untouched', () =>
  inState({ rotateIds: true }, async options => {
    const input = [{ type: 'function_call_output', call_id: 'call', output: 'keep' }];
    const original = request('thread:0', input);
    original.metadata = JSON.stringify({ session_id: 'session', context_window_id: 'context', custom: 'keep' });
    const marked = await countRequest(original, { protocol: 'responses', options });
    const { outgoing, ctx } = upstream(marked, options);
    const meta = JSON.parse(outgoing.metadata);
    assert.equal(meta.session_id, outgoing.client_metadata.session_id);
    assert.equal(meta.context_window_id, JSON.parse(outgoing.client_metadata['x-codex-turn-metadata']).context_window_id);
    assert.equal(meta.custom, 'keep');
    assert.deepEqual(outgoing.input, input);
    assert.equal(onProvider(original, { ...ctx, provider: { id: 'other' } }), undefined);
    const full = { ...ctx, options: { ...options, transportModels: ['model'] } };
    assert.equal(onProvider(original, full), undefined);
    const dedicated = { ...full, provider: { id: 'pirten-compact', account: 'plugin' } };
    assert.equal(onProvider(original, dedicated), undefined);
    const routed = await countRequest({ ...original, model: 'pirten-compact/model' },
      { protocol: 'responses', options: full.options });
    const dedicatedRoute = { ...dedicated, state: {} };
    const clean = onRequest(routed, dedicatedRoute);
    assert.notEqual(onProvider(clean, dedicatedRoute).client_metadata.session_id, 'session');
    assert.equal(onProvider(clean, { ...dedicatedRoute, provider }), undefined);
    assert.equal(onProvider(clean, { ...dedicatedRoute, provider: { ...dedicated.provider, origin: 'https://other.example' } }), undefined);
    assert.equal(onProvider(original, { ...dedicated, provider: { ...dedicated.provider, origin: 'https://other.example' } }), undefined);
    assert.equal(onProvider(original, { ...dedicated, provider: { id: 'pirten-compact' } }), undefined);
    const nextKey = await countRequest(original, { protocol: 'responses', options, key: { id: 'other' } });
    assert.equal(nextKey.__magpie_pirten_turn_limit_v1.attempts, 1);
    assert.notEqual(upstream(nextKey, options).outgoing.client_metadata.session_id, meta.session_id);
  }));

test('the longest matching prefix binds every fallback, signal, error and trim to one rule', () =>
  inState({ rotateIds: true, providerRules: [
    { match: 'second', modelPrefix: 'alias/' },
    { match: 'https://FREE.PIRTEN.COM:443/v1', modelPrefix: 'alias/main/' },
  ] }, async options => {
    const history = Array.from({ length: 78 }, () => [{ role: 'user' }, { role: 'assistant' }]).flat();
    const body = { ...request('multi', history), model: 'alias/main/gpt' };
    const marked = await countRequest(body, { protocol: 'responses', options });
    const { ctx, outgoing } = upstream(marked, options);
    assert.notEqual(outgoing.client_metadata.session_id, 'session');
    assert.ok(onResponse(success, { ...ctx, status: 200 }));
    const fallback = { ...ctx, provider: { id: 'second' }, status: 200 };
    assert.equal(onProvider(body, fallback), undefined);
    assert.equal(onResponse(success, fallback), undefined);
    assert.equal(onEvent({ type: 'response.completed', response: success }, fallback), undefined);
    assert.equal(onResponse({ error: limitError }, { ...fallback, status: 400 }), undefined);
    const other = { ...body, model: 'unrelated/gpt' };
    const unmarked = upstream(other, options);
    assert.equal(unmarked.outgoing, other);
    assert.equal(onResponse({ error: limitError }, { ...unmarked.ctx, status: 400 }), undefined);
    assert.ok(upstream(body, options).outgoing.input.length < body.input.length);
    const changed = { ...options, providerRules: [{ match: 'second', modelPrefix: 'alias/main/' }] };
    assert.equal(onProvider(body, { ...fallback, options: changed }), undefined);
    const independent = await countRequest({ ...body, input: [] }, { protocol: 'responses', options: changed });
    assert.equal(independent.__magpie_pirten_turn_limit_v1.attempts, 1);
  }));

test('memory and prewarm are excluded while serialized Codex metadata remains usable', () =>
  inState({ rotateIds: true }, async options => {
    for (const request_kind of ['memory', 'prewarm']) {
      const body = request();
      body.client_metadata['x-codex-turn-metadata'] = JSON.stringify({ request_kind });
      assert.equal(await countRequest(body, { protocol: 'responses', options }), undefined);
    }
    const body = request();
    body.client_metadata = JSON.stringify(body.client_metadata);
    const marked = await countRequest(body, { protocol: 'responses', options });
    const { outgoing } = upstream(marked, options);
    assert.notEqual(JSON.parse(outgoing.client_metadata).session_id, 'session');
  }));

test('dedicated routing and login agree on the first rule and the configured model IDs', () =>
  inState({ match: 'https://stale.example', transportModels: ['  model ', 'vendor/gpt'], providerRules: [
    { match: 'https://FIRST.example:443/api/v1/' }, { match: 'https://second.example' },
  ] }, async options => {
    const plugin = await transport({}, options);
    const config = { provider: {} };
    plugin.config(config);
    assert.equal(config.provider['pirten-compact'].api, 'https://first.example/api/v1');
    assert.deepEqual(Object.keys(config.provider['pirten-compact'].models), ['model', 'vendor/gpt']);
    const login = await plugin.auth.methods[0].authorize();
    assert.equal(login.metadata.baseURL, 'https://first.example/api/v1');
    const count = model => countRequest({ ...request(), model }, { protocol: 'responses', options });
    for (const model of ['pirten-compact/model', 'pirten-compact-plugin/vendor/gpt']) {
      const marked = await count(model);
      assert.equal(marked.__magpie_pirten_turn_limit_v1.rule.match, 'https://first.example');
    }
    assert.equal(await count('pirten-compact/unknown'), undefined);
    for (const match of ['pirten', 'http://ordinary.example', 'https://first.example?', 'https://a:0']) {
      await assert.rejects(transport({}, { ...options, providerRules: [{ match }, ...options.providerRules] }));
    }
    for (const model of ['__proto__', 'constructor', ' prototype ', 'two names', '', 1]) {
      await assert.rejects(transport({}, { ...options, transportModels: [model] }), /model IDs/);
    }
  }));

test('a dedicated provider can override legacy thresholds without changing the login URL or state directory', () =>
  inState({ transportModels: ['model'], providerRules: [
    { match: 'https://first.example', modelPrefix: 'work/', turnLimit: 50 },
    { match: 'pirten-compact', turnLimit: 1, transportBaseURL: 'https://other.example' },
  ] }, async options => {
    options.providerRules[1].stateDirectory = path.join(options.stateDirectory, 'ignored');
    const plugin = await transport({}, options);
    assert.equal((await plugin.auth.methods[0].authorize()).metadata.baseURL, 'https://first.example/v1');
    const body = { ...request(), model: 'pirten-compact/model' };
    const marked = await countRequest(body, { protocol: 'responses', options });
    const ctx = { protocol: 'responses', provider: { id: 'pirten-compact', account: 'plugin' }, options, status: 200 };
    onRequest(marked, ctx);
    assert.equal(onResponse(success, ctx).usage.total_tokens, 1000000);
    assert.equal((await readdir(options.stateDirectory)).filter(name => name.endsWith('.json')).length, 1);
    options.providerRules[1].enabled = false;
    assert.equal(await countRequest(body, { protocol: 'responses', options }), undefined);
  }));

test('the optional transport only sends credentials to the API base bound at login', async () => {
  assert.deepEqual(await transport({}, {}), {});
  const options = { transportModels: ['model'] };
  for (const match of ['http://vendor.example', 'https://example.org?key=value', 'https://a@b.example', 'provider-id']) {
    await assert.rejects(transport({}, { ...options, match }));
  }
  const { auth } = await transport({}, options);
  const { metadata } = await auth.methods[0].authorize();
  assert.equal(metadata.baseURL, 'https://free.pirten.com/v1');
  const account = async () => ({ key: 'fixture', metadata });
  const loader = await auth.loader(account);
  await assert.rejects(loader.fetch('https://free.pirten.com.example.org/v1/responses', {}), /outside/);
  await assert.rejects(loader.fetch('https://free.pirten.com/v1/../other', {}), /outside/);
  const other = await transport({}, { ...options, match: 'https://other.example/api/v1' });
  await assert.rejects(other.auth.loader(account), /Sign in/);
});
