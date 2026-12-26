import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateTokens, historyUsage, onProvider } from './pirten.middleware.js';

const provider = { id: 'pirten', origin: 'https://free.pirten.com' };
const ctx = { protocol: 'responses', path: '/v1/responses', provider, options: { match: provider.origin } };
const task = { role: 'user', content: '修改解析器，保留兼容性。' };
const next = { role: 'user', content: '继续验证。' };

function messages(n) {
  return Array.from({ length: n }, (_, i) => [
    { role: 'user', content: 'question ' + i },
    { role: 'assistant', content: 'answer ' + i },
  ]).flat();
}

function tools(n) {
  return Array.from({ length: n }, (_, i) => [
    { type: 'reasoning', encrypted_content: 'opaque-' + i },
    { type: 'message', role: 'assistant', phase: 'commentary', content: 'checking ' + i },
    { type: 'function_call', name: 'check', arguments: '{}', call_id: 'a' + i },
    { type: 'custom_tool_call', name: 'edit', input: 'file', call_id: 'b' + i },
    { type: 'custom_tool_call_output', output: 'edit ' + i, call_id: 'b' + i },
    { type: 'function_call_output', output: 'checked ' + i, call_id: 'a' + i },
  ]).flat();
}

test('URL matching uses the exact origin, or an explicitly configured provider ID', () => {
  const body = { input: [...messages(78), next] };
  for (const origin of ['http://free.pirten.com', 'https://free.pirten.com.example.org',
    'https://free.pirten.com:9000', 'https://free.pirten.com@other.net', undefined]) {
    assert.equal(onProvider(body, { ...ctx, provider: { ...provider, origin } }), undefined);
  }
  assert.ok(onProvider(body, { ...ctx, provider: { origin: 'https://FREE.PIRTEN.COM:443' } }));
  const other = { ...ctx, provider: { id: 'custom', origin: 'http://localhost:2345' } };
  for (const match of ['custom', 'http://localhost:2345/v1/']) {
    assert.ok(onProvider(body, { ...other, options: { match } }));
    assert.equal(onProvider(body, { ...ctx, options: { match } }), undefined);
  }
  assert.ok(onProvider(body, { ...ctx, provider: { id: 'pirten' }, options: { match: 'pirten' } }));
  for (const match of [null, '', [], 'https://', 'pir']) {
    assert.equal(onProvider(body, { ...ctx, options: { match, autoCompact: false, fallbackTrim: false } }), undefined);
  }
});

test('77 / 78 boundary, fixed instructions, latest question and output settings', () => {
  const system = { role: 'system', content: 'system rules' };
  const developer = { role: 'developer', content: 'developer rules' };
  const body = {
    model: 'x', stream: true, instructions: 'instruction', prompt_cache_key: 'keep',
    tools: [{ type: 'function', name: 'check', parameters: { type: 'object' } }],
    input: [system, ...messages(77), next],
  };
  assert.equal(onProvider(body, ctx), undefined);
  body.input = [system, ...messages(10), developer, ...messages(68), next];
  const before = structuredClone(body);
  const result = onProvider(body, ctx);
  assert.deepEqual(body, before);
  assert.deepEqual({ ...result, input: [] }, { ...body, input: [] });
  assert.equal(result.input[0], system);
  assert.ok(result.input.includes(developer));
  assert.deepEqual(result.input.slice(-25), body.input.slice(-25));
  assert.equal(result.input.length, 28);
  const note = result.input[1];
  assert.equal(note.role, 'user');
  assert.equal(note.content[0].type, 'input_text');
  assert.match(note.content[0].text, /question 0/);
  assert.match(note.content[0].text, /answer 55/);
  assert.ok(JSON.stringify(result).length < JSON.stringify(body).length);
  assert.equal(onProvider(result, ctx), undefined);
  assert.deepEqual(onProvider(body, ctx), result);
  assert.equal(onProvider(body, { ...ctx, provider: { id: 'other' } }), undefined);
});

test('commentary, reasoning and final messages count as one reply in both paths', () => {
  const turns = Array.from({ length: 78 }, (_, i) => [
    { role: 'user', content: 'task ' + i },
    { role: 'assistant', phase: 'commentary', content: 'thinking' },
    { role: 'assistant', phase: 'final_answer', content: 'done' },
  ]);
  for (const count of [39, 77, 78]) {
    const body = { input: turns.slice(0, count).flat() };
    assert.equal(historyUsage(body).replies, count);
    const result = onProvider(body, ctx);
    if (count < 78) assert.equal(result, undefined);
    else assert.deepEqual(result.input.slice(-36), turns.slice(-12).flat());
  }
  const summary = { role: 'user', content:
    'Another language model started to solve this problem and produced a summary of its thinking process.' };
  const body = { input: [...turns.flat(), summary, ...tools(2)] };
  assert.equal(historyUsage(body).replies, 2);
  assert.equal(onProvider(body, ctx), undefined);
});

test('one parallel tool batch is one round, with intact reasoning and paired outputs', () => {
  const history = tools(78);
  assert.equal(onProvider({ input: [task, ...history.slice(6)] }, ctx), undefined);
  const { input } = onProvider({ input: [task, ...history] }, ctx);
  assert.equal(input[0], task);
  assert.doesNotMatch(input[1].content[0].text, /opaque/);
  assert.match(input[1].content[0].text, /checked 65/);
  assert.deepEqual(input.slice(2), history.slice(-12 * 6));
});

test('a late tool result stays with its call across an intervening user message', () => {
  const history = tools(78);
  history.splice(66 * 6 - 1, 0, next);
  const { input } = onProvider({ input: [task, ...history] }, ctx);
  assert.ok(input.includes(next));
  assert.equal(input.some(item => item.call_id === 'a65'), false);
  assert.deepEqual(input.slice(-12 * 6), tools(78).slice(-12 * 6));
});

test('replaying the full transcript preserves the prefix until the next crossing', () => {
  const compact = n => onProvider({ input: [task, ...tools(n)] }, ctx).input;
  const first = compact(78);
  assert.deepEqual(compact(79).slice(0, first.length), first);
  assert.equal(compact(143).length, 2 + 77 * 6);
  assert.equal(compact(144).length, first.length);
  assert.deepEqual(compact(144).slice(2), tools(144).slice(-12 * 6));
});

test('custom thresholds extend beyond the old range and invalid values revert to defaults', () => {
  const high = { ...ctx, options: { turnThreshold: 80, tokenThreshold: 200000 } };
  assert.equal(onProvider({ input: messages(79) }, high), undefined);
  assert.ok(onProvider({ input: messages(80) }, high));
  const body = { input: [{ role: 'user', content: '字'.repeat(185000) }, ...messages(2), next] };
  assert.equal(onProvider(body, high), undefined);
  assert.equal(onProvider(body, { ...ctx, options: { tokenThreshold: 250000 } }), undefined);
  assert.equal(onProvider({ input: messages(78) }, { ...ctx, options: { turnThreshold: 100 } }), undefined);
  assert.ok(onProvider(body, { ...ctx, options: { tokenThreshold: -1 } }));
  assert.ok(onProvider({ input: messages(78) }, { ...ctx, options: { turnThreshold: 1.5 } }));
});

test('unmarked histories use only the selected provider’s active limits, including small turn limits', () => {
  const options = { providerRules: [
    { match: 'turns', turnLimit: 4, tokenLimitEnabled: false },
    { match: 'context', turnLimitEnabled: false, tokenLimit: 6000 },
    { match: 'neither', turnLimitEnabled: false, tokenLimitEnabled: false },
    { match: 'raw', fallbackTrim: false, turnLimit: 1, tokenLimit: 20 },
  ] };
  const trim = (id, input) => onProvider({ model: id + '/x', input }, { ...ctx, provider: { id }, options });
  const long = [task, { type: 'function_call', call_id: 'a' },
    { type: 'function_call_output', call_id: 'a', output: '字'.repeat(18000) }];
  assert.equal(trim('turns', long), undefined);
  assert.equal(trim('turns', [...messages(3), next]), undefined);
  assert.ok(trim('turns', [...messages(4), next]).input.length < 9);
  assert.equal(trim('context', [...messages(10), next]), undefined);
  assert.ok(estimateTokens(trim('context', long)) < 6000);
  for (const id of ['neither', 'raw']) assert.equal(trim(id, [...messages(99), ...long]), undefined);
  assert.ok(onProvider({ input: [...messages(4), next] }, { ...ctx, provider: { id: 'turns' }, options }));
  assert.equal(onProvider({ input: long }, { ...ctx, provider: { id: 'turns' }, options }), undefined);
});

test('a one-turn fallback keeps the latest tool batch and current task intact', () => {
  const options = { providerRules: [{ match: 'pirten', turnLimit: 1, tokenLimitEnabled: false }] };
  const trim = input => onProvider({ input }, { ...ctx, options });
  assert.equal(trim([task, ...tools(1)]), undefined);
  const history = tools(3);
  const result = trim([task, ...history]);
  assert.equal(result.input[0], task);
  assert.deepEqual(result.input.slice(-6), history.slice(-6));
  assert.ok(result.input.length < history.length);
  assert.equal(trim([...messages(2), next]).input.at(-1), next);
});

test('token threshold includes the tool schema and instructions, with fewer than 78 rounds', () => {
  const body = {
    instructions: 'i'.repeat(30000),
    tools: [{ type: 'function', name: 'run', description: 'd'.repeat(30000) }],
    input: [{ role: 'user', content: 'x'.repeat(460000) }, ...messages(3), next],
  };
  assert.equal(onProvider(body, ctx), undefined);
  body.input[0].content += 'x'.repeat(20000);
  const result = onProvider(body, ctx);
  assert.equal(result.tools, body.tools);
  assert.equal(result.input.at(-1), next);
  assert.ok(JSON.stringify(result).length < 70000);
});

test('oversize current tool output keeps both ends, call ID, images and Unicode', () => {
  const output = 'START' + '🙂'.repeat(100000) + 'END';
  const image = { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(600000) };
  const call = { type: 'function_call', name: 'run', arguments: '{}', call_id: 'x' };
  const reply = { type: 'function_call_output', call_id: 'x', output: [image] };
  const body = { input: [task, call, reply] };
  assert.equal(onProvider(body, ctx), undefined);
  reply.output.push({ type: 'input_text', text: output });
  const { input } = onProvider(body, ctx);
  assert.deepEqual(input.slice(0, 2), [task, call]);
  assert.equal(input[2].call_id, 'x');
  assert.deepEqual(input[2].output[0], image);
  const text = input[2].output[1].text;
  assert.match(text, /^START.*省略.*END$/s);
  assert.ok(text.length <= 60000);
  assert.equal(Buffer.from(text).toString(), text);
  assert.equal(reply.output[1].text, output);
});

test('a multipart ASCII log can retain three characters per token', () => {
  const output = Array.from({ length: 12 }, () => ({ type: 'input_text', text: 'x'.repeat(50000) }));
  const input = [task, { type: 'function_call', name: 'run', arguments: '{}', call_id: 'x' },
    { type: 'function_call_output', call_id: 'x', output }];
  const result = onProvider({ input }, ctx);
  assert.equal(result.input.at(-1).output.length, 12);
  assert.ok(JSON.stringify(result).length > 170000);
  assert.ok(estimateTokens(result) < 61000);
  assert.equal(onProvider(result, ctx), undefined);
});

test('thousands of tool blocks share one serialized budget including escaped text and media', () => {
  const image = { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(60000) };
  for (const text of ['字'.repeat(140), '🙂'.repeat(20) + '\n\t'.repeat(120) + '🙂'.repeat(20)]) {
    const blocks = Array.from({ length: 1500 }, () => ({ type: 'input_text', text }));
    const body = { instructions: '指'.repeat(135000), input: [task,
      { type: 'function_call', call_id: 'log', name: 'run', arguments: '{}' },
      { type: 'function_call_output', call_id: 'log', output: [...blocks, image] }] };
    const result = onProvider(body, ctx);
    assert.ok(estimateTokens(result) < 180000);
    assert.equal(result.instructions, body.instructions);
    assert.equal(result.input[0], task);
    assert.equal(result.input[2].call_id, 'log');
    assert.equal(result.input[2].output.at(-1), image);
    assert.equal(result.input[2].output.length, 1501);
    assert.ok(result.input[2].output.slice(0, -1).every(part => Buffer.from(part.text).toString() === part.text));
    assert.equal(body.input[2].output[0].text, text);
    assert.equal(onProvider(result, ctx), undefined);
  }
});

test('protected input that exceeds the entire budget is preserved', () => {
  const body = { input: [{ role: 'user', content: '字'.repeat(200000) }] };
  assert.equal(onProvider(body, ctx), undefined);
  body.input.push({ type: 'function_call', call_id: 'a' },
    { type: 'function_call_output', call_id: 'a', output: 'important result' });
  assert.equal(onProvider(body, ctx), undefined);
});

test('Chat, Anthropic and Gemini use their own user and tool message shapes', () => {
  for (const protocol of ['chat', 'anthropic', 'gemini']) {
    const key = protocol === 'gemini' ? 'contents' : 'messages';
    const prompt = protocol === 'gemini' ? { role: 'user', parts: [{ text: task.content }] } : task;
    const turns = Array.from({ length: 78 }, (_, i) => {
      const id = String(i);
      if (protocol === 'chat') return [
        { role: 'assistant', tool_calls: [{ id, type: 'function', function: { name: 'run', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: id, content: 'ok' },
      ];
      if (protocol === 'anthropic') return [
        { role: 'assistant', content: [{ type: 'tool_use', id, name: 'run', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
      ];
      return [
        { role: 'model', parts: [{ functionCall: { name: 'run', args: {} } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'run', response: { output: 'ok' } } }] },
      ];
    }).flat();
    assert.equal(onProvider({ [key]: [prompt, ...turns.slice(2)] }, { ...ctx, protocol }), undefined);
    const result = onProvider({ [key]: [prompt, ...turns] }, { ...ctx, protocol })[key];
    assert.equal(result[0], prompt);
    assert.equal(result[1].role, 'user');
    assert.match(protocol === 'gemini' ? result[1].parts[0].text : result[1].content, /历史摘录/);
    assert.deepEqual(result.slice(2), turns.slice(-24));
  }
});

test('a user instruction alongside an oversized tool_result survives verbatim', () => {
  const userText = { type: 'text', text: 'new instruction' };
  const reply = { type: 'tool_result', tool_use_id: 'run', content: '日志'.repeat(100000) };
  const messages = [task, { role: 'assistant', content: [{ type: 'tool_use', id: 'run', name: 'run', input: {} }] },
    { role: 'user', content: [reply, userText] }];
  const result = onProvider({ messages }, { ...ctx, protocol: 'anthropic' });
  assert.equal(result.messages.at(-1).content[1], userText);
  assert.ok(result.messages.at(-1).content[0].content.length <= 60000);
  assert.equal(result.messages.at(-1).content[0].tool_use_id, 'run');
});

test('pass through native compaction, incremental, unknown and malformed histories', () => {
  const input = messages(80);
  for (const body of [{ input, previous_response_id: 'resp_old' }, { input, conversation: 'conv' },
    { input: [...input, { type: 'compaction_trigger' }] }, { input: [{ type: 'item_reference', id: 'old' }, ...input] },
    { input: [null, ...input] }, { input: 'text' }, {}, null]) {
    assert.equal(onProvider(body, ctx), undefined);
  }
  assert.equal(onProvider({ input }, { ...ctx, path: '/v1/responses/compact' }), undefined);
  assert.equal(onProvider({ input }, { ...ctx, protocol: 'unknown' }), undefined);
});
