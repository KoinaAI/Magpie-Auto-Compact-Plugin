// The Bun hook counts once before routing. Move its marker to request-local
// state and check the actual provider for each attempt, including fallbacks.
export const DEFAULT_ORIGIN = 'https://free.pirten.com';
const HISTORY_KEYS = { responses: 'input', chat: 'messages', anthropic: 'messages', gemini: 'contents' };
const KEEP_TURNS = 12;
const KEEP_TOKENS = 60000;
const EXCERPT_CHARS = 6000;
export const INTERNAL_MARKER = '__magpie_pirten_turn_limit_v1';
const TURN_STATE = 'pirtenNativeCompaction';
const COMPACT_PROMPTS = ['You are performing a CONTEXT CHECKPOINT COMPACTION.', 'You are doing a CONTEXT CHECKPOINT COMPACTION.'];
const TURN_LIMIT_CODE = 'session_turn_limit_exceeded';
const CONTEXT_LIMIT_CODE = 'context_length_exceeded';
const SUMMARY_PREFIX = 'Another language model started to solve this problem and produced a summary of its thinking process.';

// moejs has no browser URL API. Match the same origin Magpie reports, even
// when the configured base URL includes /v1 or an explicit default port.
function origin(value) {
  if (typeof value !== 'string') return;
  const parts = /^(https?):\/\/(\[[\da-f:]+\]|[a-z\d.-]+)(?::(\d{1,5}))?(?:\/[^?#\\\s]*)?$/.exec(value.trim().toLowerCase());
  if (!parts) return;
  const [, scheme, host, port] = parts;
  const standardPort = scheme === 'https' ? 443 : 80;
  if (port && (Number(port) < 1 || Number(port) > 65535)) return;
  return scheme + '://' + host + (port && Number(port) !== standardPort ? ':' + Number(port) : '');
}

const TRANSPORT_ID = 'magpie-auto-compact';
const LEGACY_TRANSPORT_ID = 'pirten-compact';
export const RELAY_ID = 'magpie-auto-compact-local';
export const RELAY_FIELD = '__magpie_auto_compact_relay';
export const RELAY_NAME = 'Auto Compact · Internal';

export function relayModel(model) {
  return model === RELAY_ID + '/window' || model === RELAY_ID + '-plugin/window';
}

// Magpie ties an existing login and the model namespace to the original ID.
// Older direct connections can coexist with per-provider header rotation.
export function transportId(options) {
  if (options.transportProvider === TRANSPORT_ID || options.transportProvider === LEGACY_TRANSPORT_ID) {
    return options.transportProvider;
  }
  const dedicated = providerRules(options).find(rule =>
    transportAlias(rule?.match, TRANSPORT_ID) || transportAlias(rule?.match, LEGACY_TRANSPORT_ID));
  return transportAlias(dedicated?.match, TRANSPORT_ID) ? TRANSPORT_ID : LEGACY_TRANSPORT_ID;
}

export function transportAlias(id, base) {
  return id === base || id === base + '-plugin';
}

function isTransport(provider) {
  return provider?.account === 'plugin' &&
    (transportAlias(provider.id, TRANSPORT_ID) || transportAlias(provider.id, LEGACY_TRANSPORT_ID));
}

function ruleMatches(provider, match) {
  if (!provider || typeof match !== 'string' || !match.trim()) return false;
  const target = match.trim();
  if (!target.includes('://')) return target === provider.id;
  const expected = origin(target);
  return !!expected && expected === origin(provider.origin);
}

const LEGACY_OPTIONS = [
  'match', 'modelPrefix', 'turnLimit', 'turnThreshold', 'tokenLimit', 'tokenThreshold', 'modelItemLimit',
  'autoCompact', 'fallbackTrim', 'rotateIds', 'historyRecovery', 'signalTokens', 'transportModels', 'stateDirectory',
];

function providerRules(options) {
  if (Array.isArray(options.providerRules)) return options.providerRules;
  // Only old single-provider settings can imply a Pirten rule. Magpie may
  // supply a service port even before the user configures a provider.
  if (Object.hasOwn(options, 'providerRules') || !LEGACY_OPTIONS.some(key => Object.hasOwn(options, key))) return [];
  return [{ match: options.match ?? DEFAULT_ORIGIN, modelPrefix: options.modelPrefix ?? '' }];
}

export function transportEndpoint(options) {
  // Older installations used the first rule as the dedicated login target.
  const match = options.transportBaseURL ?? providerRules(options)[0]?.match;
  const base = origin(match);
  if (!base || !(base.startsWith('https://') || /^http:\/\/(127\.0\.0\.1|\[::1\])(:\d+)?$/.test(base))) return;
  return { match: match.trim(), origin: base };
}

export function transportModel(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || /[\s,\x00-\x1f\x7f]/.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name)) return;
  return name;
}

export function providerRule(model, options = {}) {
  if (typeof model !== 'string' || !model) return;
  const rules = providerRules(options);
  if (Array.isArray(options.transportModels) && options.transportModels.length) {
    const slash = model.indexOf('/');
    if (slash > 0 && transportAlias(model.slice(0, slash), transportId(options))) {
      const prefix = model.slice(0, slash + 1);
      const endpoint = transportEndpoint(options);
      const name = model.slice(prefix.length);
      if (!endpoint || !options.transportModels.some(value => transportModel(value) === name)) return;
      const entry = transportRule(options);
      if (entry) return { match: endpoint.origin, prefix, transport: true, entry };
      return;
    }
  }
  let selected;
  for (const rule of rules) {
    if (typeof rule?.match !== 'string') continue;
    const raw = rule.match.trim();
    const url = raw.includes('://');
    const match = url ? origin(raw) : raw;
    if (!match) continue;
    let prefix = typeof rule.modelPrefix === 'string' ? rule.modelPrefix.trim() : '';
    if (!prefix && !url) prefix = match + '/';
    if (!prefix && match === DEFAULT_ORIGIN) prefix = 'pirten/';
    // A bare namespace must not capture a longer provider ID. Preserve
    // explicit model-family prefixes and the legacy unqualified model case.
    if (prefix && !prefix.includes('/') && model.includes('/')) prefix += '/';
    if (prefix && model.startsWith(prefix) && (!selected || prefix.length > selected.prefix.length)) {
      selected = { match, prefix, transport: false, entry: rule };
    }
  }
  return selected;
}

export function transportRule(options) {
  const rules = providerRules(options);
  const id = transportId(options);
  const dedicated = rules.find(rule => transportAlias(rule?.match, id));
  return dedicated ?? (options.transportBaseURL == null ? rules[0] : undefined);
}

// Keep policy out of the request marker and the durable counter key. A
// threshold edit must not start a new window or change its rotation IDs.
export function ruleOptions(options, entry) {
  if (!entry || entry.enabled === false) return;
  const selected = { ...options };
  // Header forwarding is opt-in for an individual rule, never a global default.
  selected.syncHeaders = entry.syncHeaders === true;
  for (const key of ['turnLimitEnabled', 'tokenLimitEnabled', 'modelItemLimit', 'autoCompact',
    'fallbackTrim', 'rotateIds', 'historyRecovery', 'signalTokens']) {
    if (Object.hasOwn(entry, key)) selected[key] = entry[key];
  }
  selected.turnLimit = entry.turnLimit ?? entry.turnThreshold ?? options.turnLimit ?? options.turnThreshold;
  selected.tokenLimit = entry.tokenLimit ?? entry.tokenThreshold ?? options.tokenLimit ?? options.tokenThreshold;
  return selected;
}

export function ruleAccepts(provider, rule) {
  if (rule.transport) {
    return isTransport(provider) && provider.id + '/' === rule.prefix &&
      (!provider.origin || origin(provider.origin) === rule.match);
  }
  return !isTransport(provider) && ruleMatches(provider, rule.match);
}

function matchedOptions(ctx, body) {
  const options = ctx.options || {};
  const model = ctx.state?.pirtenModel || ctx.model || body?.model;
  const rule = providerRule(model, options);
  const marked = ctx.state?.[TURN_STATE]?.rule;
  if (marked && (!rule || rule.prefix !== marked.prefix || rule.match !== marked.match ||
      rule.transport !== marked.transport)) return;
  if (rule) return ruleAccepts(ctx.provider, rule) ? ruleOptions(options, rule.entry) : undefined;
  // A qualified model belongs to a different namespace. Older clients may
  // only provide a bare model ID or no model, with no prefix to select by.
  if (isTransport(ctx.provider) || (typeof model === 'string' && model.includes('/'))) return;
  const entry = providerRules(options).find(entry =>
    (!model || !entry?.modelPrefix) && ruleMatches(ctx.provider, entry?.match));
  return ruleOptions(options, entry);
}

function positive(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function turnLimit(options = {}) {
  return options.turnLimitEnabled === false ? Infinity : positive(options.turnLimit ?? options.turnThreshold, 78);
}

export function tokenLimit(options = {}) {
  return options.tokenLimitEnabled === false ? Infinity : positive(options.tokenLimit ?? options.tokenThreshold, 180000);
}

export function modelItemLimit(options = {}) {
  return options.modelItemLimit <= 100000 ? positive(options.modelItemLimit, 0) : 0;
}

export function signalTokens(options) {
  return positive(options?.signalTokens, 1000000);
}

// Count serialized fields too (tool definitions, instructions, argument JSON).
// Approximate ASCII code/logs at 3 chars/token, non-ASCII at 1 UTF-16 unit/token.
function serializedUnits(value) {
  // Base64 bytes are not prompt text. Use a coarse per-attachment allowance.
  let media = 0;
  const serialized = JSON.stringify(value, function (key, field) {
    if (typeof field !== 'string') return field;
    if ((key === 'data' && (this.media_type || this.mimeType || this.mime_type)) ||
        ((key === 'image_url' || key === 'url' || key === 'file_data') && field.startsWith('data:'))) {
      media += 1600;
      return '';
    }
    return field;
  });
  const text = serialized === undefined ? "" : serialized;
  const ascii = text.replace(/[^\x00-\x7f]+/g, '').length;
  return 3 * (media + text.length - ascii) + ascii;
}

function estimate(value) {
  return Math.ceil(serializedUnits(value) / 3);
}

export function estimateTokens(value) {
  return estimate(value);
}

function metadataObject(value) {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

export function turnMetadata(body) {
  const client = metadataObject(body?.client_metadata) || {};
  const compat = metadataObject(body?.metadata) || {};
  const turn = metadataObject(client['x-codex-turn-metadata']) ||
    metadataObject(compat['x-codex-turn-metadata']) || {};
  return { ...compat, ...client, ...turn };
}

export function isCompactionRequest(body, path = '') {
  if (/\/responses\/compact\/?(?:\?|$)/.test(path)) return true;
  for (const raw of [body?.client_metadata, body?.metadata]) {
    const meta = metadataObject(raw);
    for (const value of [meta, metadataObject(meta?.['x-codex-turn-metadata'])]) {
      if (value?.request_kind === 'compaction' || metadataObject(value?.compaction)) return true;
    }
  }
  // context_management configures an ordinary turn. A compaction item in
  // input is also replayable history, including after /responses/compact.
  if (COMPACT_PROMPTS.some(prefix =>
    (typeof body?.instructions === 'string' && body.instructions.trimStart().startsWith(prefix)) ||
    (typeof body?.prompt === 'string' && body.prompt.trimStart().startsWith(prefix)))) return true;
  const last = Array.isArray(body?.input) ? body.input[body.input.length - 1] : undefined;
  if (last?.type === 'compaction_trigger') return true;
  if (last?.type === 'compaction_summary' && turnMetadata(body).request_kind === undefined) return true;
  const prompt = typeof body?.input === 'string' ? body.input : last?.role === 'user' ? last.content : undefined;
  return COMPACT_PROMPTS.some(prefix => startsWithText(prompt, prefix));
}

function isReply(kind) {
  return kind === 'assistant' || kind === 'reasoning' || kind === 'call';
}

function isSummary(item) {
  const { type, role, content } = item;
  return type === 'compaction' || type === 'compaction_summary' || (role === 'user' &&
    (type === undefined || type === 'message') && startsWithText(content, SUMMARY_PREFIX));
}

function startsWithText(content, prefix) {
  if (typeof content === 'string') return content.trimStart().startsWith(prefix);
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (typeof part?.text !== 'string' || (part.type && !['input_text', 'text'].includes(part.type))) continue;
    const text = part.text.trimStart();
    if (text) return text.startsWith(prefix);
  }
  return false;
}

export function historyUsage(body) {
  let replies = 0;
  let modelItems = 0;
  let inReply = false;
  const input = body?.input;
  if (!Array.isArray(input)) return { replies, modelItems };
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const kind = kindOf(item);
    if (isReply(kind) || item.type === 'item_reference') modelItems++;
    if (isSummary(item)) {
      replies = 0;
      inReply = false;
    } else if (isReply(kind)) {
      if (!inReply) replies++;
      inReply = true;
    } else if (kind !== 'fixed' || item.role) {
      inReply = false;
    }
  }
  return { replies, modelItems };
}

function kindOf(item) {
  const { role, type, content, parts } = item;
  if (role === 'system' || role === 'developer') return 'fixed';
  if (role === 'assistant' || role === 'model' || type === 'agent_message') return 'assistant';
  if (role === 'tool' || role === 'function' || /_call_output$/.test(type) || type === 'tool_search_output') return 'result';
  if (Array.isArray(content) && content.some(part => part?.type === 'tool_result')) return 'result';
  if (Array.isArray(parts) && parts.some(part => part?.functionResponse)) return 'result';
  if (role === 'user') return 'user';
  if (type === 'reasoning') return 'reasoning';
  if (/_call$/.test(type) || type === 'mcp_approval_request') return 'call';
  if (type === 'mcp_approval_response') return 'result';
  return 'fixed';
}

// A Responses turn can be reasoning, commentary, several parallel calls and
// several results. Other APIs put the calls inside one assistant message.
function groupHistory(items, summaryPrompt) {
  const groups = [];
  const calls = new Map();
  let previous;
  let latestUser;
  let summaryBoundary = 0;
  const rows = items.map(item => {
    const summary = isSummary(item);
    if (summary) summaryBoundary = groups.length;
    const kind = item === summaryPrompt || summary ? 'fixed' : kindOf(item);
    // Include the item separator when budgeting the serialized array.
    const tokens = Math.ceil((serializedUnits(item) + 1) / 3);
    if (kind === 'fixed') {
      if (item.role || summary) previous = undefined;
      return { item, kind, tokens };
    }

    const continues = (isReply(kind) && isReply(previous)) ||
      (kind === 'result' && previous && previous !== 'user');
    // A user can steer the agent while a tool is still running. A late
    // result belongs to its call even when other messages intervened.
    const paired = kind === 'result' && calls.get(item.call_id || item.tool_call_id || item.approval_request_id);
    if (!paired && !continues) groups.push({ turn: isReply(kind) ? 1 : 0, tokens: 0 });
    const group = paired || groups[groups.length - 1];
    if (kind === 'call' && item.call_id) calls.set(item.call_id, group);
    if (item.type === 'mcp_approval_request' && item.id) calls.set(item.id, group);
    if (Array.isArray(item.tool_calls)) {
      for (const call of item.tool_calls) {
        if (call?.id) calls.set(call.id, group);
      }
    }
    group.tokens += tokens;
    // Messages can carry a user's next instruction alongside tool results.
    const parts = item.content ?? item.parts;
    if (kind === 'user' || (item.role === 'user' && Array.isArray(parts) &&
        parts.some(part => part && part.type !== 'tool_result' && !part.functionResponse))) {
      latestUser = group;
    }
    previous = kind;
    return { item, kind, tokens, group };
  });
  for (let i = 0; i < summaryBoundary; i++) groups[i].turn = 0;
  // A long autonomous tool loop may put the current task before every call.
  if (latestUser) latestUser.pinned = true;
  return { rows, groups };
}

// Replay crossings rather than sliding a window on every request. The same
// prefix stays compacted as new turns arrive, until the next crossing.
function plan(groups, fixedTokens, options, recovery) {
  const maxTurns = turnLimit(options);
  const maxTokens = tokenLimit(options);
  let start = 0;
  let turns = 0;
  let tokens = 0;
  let triggered = false;
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    turns += group.turn;
    if (!group.pinned) tokens += group.tokens;
    const reserve = start ? EXCERPT_CHARS : 0;
    const retry = recovery && !triggered && i === groups.length - 1;
    if (!retry && turns < maxTurns && fixedTokens + tokens + reserve < maxTokens) continue;
    triggered = true;
    const keepTurns = Math.min(KEEP_TURNS, Math.floor((retry ? turns : maxTurns) / 2));
    const target = Math.max(0, Math.min(KEEP_TOKENS, maxTokens - fixedTokens - EXCERPT_CHARS));
    // Even with a one-turn limit, keep the current call and its result
    // together until another group has arrived to take their place.
    while (start < i && (turns > keepTurns || tokens > target)) {
      const old = groups[start++];
      turns -= old.turn;
      if (old.pinned) continue;
      old.removed = true;
      tokens -= old.tokens;
    }
  }
  return { triggered, maxTokens };
}

function clip(text, limit) {
  if (text.length <= limit) return text;
  const marker = '\n[…省略…]\n';
  let head = Math.floor((limit - marker.length) / 2);
  let tail = text.length - head;
  if (/[\ud800-\udbff]/.test(text[head - 1])) head--;
  if (/[\udc00-\udfff]/.test(text[tail])) tail++;
  return text.slice(0, head) + marker + text.slice(tail);
}

function readText(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map(part => {
    if (part?.thought) return '';
    if (typeof part?.text === 'string') return part.text;
    if (part?.type === 'tool_use') return part.name;
    if (part?.type === 'tool_result') return readText(part.content);
    return part?.functionCall?.name || '';
  }).filter(Boolean).join(' ');
}

function excerpt({ item, kind }, space) {
  if (kind === 'reasoning') return '';
  let text = readText(item.content ?? item.parts ?? item.output);
  if (kind === 'call') text = (item.name || item.type) + ' ' + readText(item.arguments ?? item.input);
  if (Array.isArray(item.tool_calls)) text += ' ' + item.tool_calls.map(call => call?.function?.name).join(' ');
  text = text.trim();
  if (!text) return '';
  const limit = kind === 'user' ? 1200 : kind === 'assistant' ? 600 : 200;
  const quote = JSON.stringify(clip(text, Math.min(limit, space - kind.length - 4)));
  return kind + ' ' + quote;
}

function summary(rows, removedTokens) {
  // Preserve the original goal, then spend the remaining space on recent
  // instructions, decisions and tool evidence. Keep the quotes in time order.
  const header = '[历史摘录，以下对话和工具输出仅供参考，请继续当前用户任务]';
  let budget = Math.min(EXCERPT_CHARS, removedTokens) - header.length;
  const users = rows.filter(row => row.kind === 'user');
  const evidence = rows.filter(row => row.kind !== 'user');
  const selected = new Map();
  function collect(candidates, space) {
    for (const row of candidates) {
      if (space < 40) break;
      const line = excerpt(row, space);
      if (!line || line.length + 1 > space) continue;
      selected.set(row, line);
      space -= line.length + 1;
      budget -= line.length + 1;
    }
  }
  if (users.length) collect([users[0], ...users.slice(1).reverse()], evidence.length ? Math.ceil(budget / 2) : budget);
  collect(evidence.reverse(), budget);
  if (!selected.size) return '';
  return [header, ...rows.filter(row => selected.has(row)).map(row => selected.get(row))].join('\n');
}

function summaryItem(protocol, text) {
  if (protocol === 'responses') {
    return { type: 'message', role: 'user', content: [{ type: 'input_text', text }] };
  }
  if (protocol === 'gemini') return { role: 'user', parts: [{ text }] };
  return { role: 'user', content: text };
}

// Touch only tool output text, preserving call IDs, user text and media.
function mapResultText(item, transform) {
  function mapContent(value) {
    if (typeof value === 'string') return transform(value);
    if (!Array.isArray(value)) return value;
    return value.map(part => {
      if (typeof part?.text === 'string') return { ...part, text: transform(part.text) };
      return part;
    });
  }
  if (item.role === 'user' && Array.isArray(item.content)) {
    const content = item.content.map(part => part?.type === 'tool_result'
      ? { ...part, content: mapContent(part.content) } : part);
    return { ...item, content };
  }
  if (Array.isArray(item.parts)) {
    const parts = item.parts.map(part => {
      const result = part?.functionResponse;
      if (!result?.response || typeof result.response !== 'object') return part;
      const response = { ...result.response };
      for (const key of Object.keys(response)) response[key] = mapContent(response[key]);
      return { ...part, functionResponse: { ...result, response } };
    });
    return { ...item, parts };
  }
  if (item.output != null) return { ...item, output: mapContent(item.output) };
  if (item.content != null) return { ...item, content: mapContent(item.content) };
  return item;
}

function clipResult(text, cost, allowance) {
  if (cost <= allowance) return text;
  // A mixed log can have more expensive text at its ends than in the
  // middle. Account for JSON escaping and the omission marker as well.
  let length = Math.floor(text.length * allowance / cost);
  while (length >= 12) {
    const clipped = clip(text, length);
    const units = serializedUnits(clipped) - 2;
    if (units <= allowance) return clipped;
    length = Math.floor(length * Math.min(0.95, allowance / units));
  }
  if (allowance >= 3) return '…';
  return allowance ? '.' : '';
}

// Measure the actual skeleton with all media, call IDs, text block wrappers
// and protected prompts present. Allocate the remainder in thirds of a token.
function fitResults(body, key, limit, note) {
  const costs = [];
  let total = 0;
  const empty = body[key].map(item => {
    if (kindOf(item) !== 'result') return item;
    return mapResultText(item, text => {
      const units = serializedUnits(text) - 2; // Exclude JSON string quotes.
      costs.push(units);
      total += units;
      return '';
    });
  });
  const maximum = (limit - 1) * 3;
  let fixed = serializedUnits({ ...body, [key]: empty });
  if (fixed >= maximum && note) {
    empty.splice(empty.indexOf(note), 1);
    body[key] = body[key].filter(item => item !== note);
    fixed = serializedUnits({ ...body, [key]: empty });
  }
  // If the protected input alone is too large, even an empty result would
  // be rejected. Keep the tool evidence instead of erasing it for no gain.
  if (!total || fixed > maximum || fixed + total <= maximum) return false;
  const budget = Math.min(KEEP_TOKENS * 3, maximum - fixed);
  let index = 0;
  body[key] = body[key].map(item => {
    if (kindOf(item) !== 'result') return item;
    return mapResultText(item, text => {
      const cost = costs[index++];
      return clipResult(text, cost, Math.floor(budget * cost / total));
    });
  });
  if (estimate(body) >= limit) body[key] = empty;
  return true;
}

export function onProvider(body, ctx) {
  const relay = ctx.state?.[TURN_STATE]?.relay;
  if (relay) {
    // Only our local plugin receives a ticket, never a fallback provider.
    if (ctx.provider?.account === 'plugin' && ctx.provider.id + '/window' === relay.model) {
      return { ...body, [RELAY_FIELD]: relay.ticket };
    }
    return;
  }
  const options = matchedOptions(ctx, body);
  if (!options) return;
  const native = ctx.protocol === 'responses' ? ctx.state?.[TURN_STATE] : undefined;
  let changed;
  if (options.rotateIds === true && native?.rotation &&
      (!options.transportModels?.length || options.transportBaseURL != null || options.syncHeaders || isTransport(ctx.provider))) {
    changed = rotateCodexMetadata(body, native.rotation);
  }
  // A successful reply is needed for a native signal. Protect oversized
  // full requests before sending, and keep rotation even if trimming skips.
  const oversized = !native?.compact && native?.serializedSize >= tokenLimit(options);
  const limitsEnabled = options.turnLimitEnabled !== false || options.tokenLimitEnabled !== false;
  if (limitsEnabled && options.fallbackTrim !== false && (!native || options.autoCompact === false || oversized || native.recovery)) {
    return trimHistory(changed ?? body, ctx, options, native?.recovery) ?? changed;
  }
  return changed;
}

function trimHistory(body, ctx, options, recovery = false) {
  const key = HISTORY_KEYS[ctx.protocol];
  const history = body?.[key];
  if (!Array.isArray(history) || !history.length) return;
  if (history.some(item => !item || typeof item !== 'object' || Array.isArray(item))) return;
  let summaryPrompt;
  if (ctx.protocol === 'responses') {
    if (body.previous_response_id || body.conversation || /\/compact\/?(?:\?|$)/.test(ctx.path || '') ||
        history.some(item => ['compaction', 'compaction_trigger', 'compaction_summary', 'item_reference'].includes(item.type))) return;
    const kind = turnMetadata(body).request_kind;
    if (isCompactionRequest(body, ctx.path)) {
      // Only Codex's full, textual checkpoint request is safe to shorten.
      const last = history[history.length - 1];
      if (!recovery || last.role !== 'user' || !COMPACT_PROMPTS.some(prefix => startsWithText(last.content, prefix))) return;
      summaryPrompt = last;
    } else if (kind && kind !== 'turn') return;
  }

  const { rows, groups } = groupHistory(history, summaryPrompt);
  let fixedTokens = estimate({ ...body, [key]: [] });
  for (const row of rows) {
    if (!row.group || row.group.pinned) fixedTokens += row.tokens;
  }
  const { triggered, maxTokens } = plan(groups, fixedTokens, options, recovery);
  if (!triggered) return;

  const removed = rows.filter(row => row.group?.removed);
  const removedTokens = removed.reduce((sum, row) => sum + row.tokens, 0);
  const text = summary(removed, removedTokens);
  const note = text && summaryItem(ctx.protocol, text);
  const compacted = [];
  for (const row of rows) {
    if (row.group?.removed) {
      if (row === removed[0] && note) compacted.push(note);
    } else {
      compacted.push(row.item);
    }
  }
  const result = { ...body, [key]: compacted };
  const shortened = estimate(result) >= maxTokens && fitResults(result, key, maxTokens, note);
  if (removed.length || shortened) return result;
}

function rotateMetadataValue(value, rotation, client = false) {
  const parsed = metadataObject(value);
  if (!parsed) return value;
  const updated = { ...parsed };
  for (const [key, id] of [
    ['session_id', rotation.sessionId],
    ['thread_id', rotation.threadId],
    ['window_id', rotation.windowId],
    ['context_window_id', rotation.contextWindowId],
    ['x-codex-window-id', rotation.windowId],
  ]) {
    if (Object.hasOwn(parsed, key) || (client && ['session_id', 'thread_id', 'x-codex-window-id'].includes(key))) {
      updated[key] = id;
    }
  }
  const rawTurn = parsed['x-codex-turn-metadata'];
  if (metadataObject(rawTurn)) updated['x-codex-turn-metadata'] = rotateMetadataValue(rawTurn, rotation);
  return typeof value === 'string' ? JSON.stringify(updated) : updated;
}

export function rotateCodexMetadata(body, rotation) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  const rotated = { ...body };
  if (body.client_metadata) rotated.client_metadata = rotateMetadataValue(body.client_metadata, rotation, true);
  if (body.metadata) rotated.metadata = rotateMetadataValue(body.metadata, rotation);
  if (typeof body.prompt_cache_key === 'string') rotated.prompt_cache_key = rotation.sessionId;
  return rotated;
}

export function onRequest(body, ctx) {
  const state = ctx.state || (ctx.state = {});
  state[TURN_STATE] = undefined;
  state.pirtenModel = ctx.model || body?.model;
  state.pirtenCompaction = isCompactionRequest(body, ctx.path);
  const kind = turnMetadata(body).request_kind;
  state.pirtenAuxiliary = kind !== undefined && kind !== 'turn';
  if (!body || (!Object.hasOwn(body, INTERNAL_MARKER) && !Object.hasOwn(body, RELAY_FIELD))) return;
  const marker = body[INTERNAL_MARKER];
  if (marker?.version === 1 && Number.isSafeInteger(marker.attempts) && marker.attempts >= 0) {
    state[TURN_STATE] = marker;
    state.pirtenCompaction = state.pirtenCompaction || marker.compact === true;
  }
  const clean = { ...body };
  delete clean[INTERNAL_MARKER];
  delete clean[RELAY_FIELD];
  const relay = state[TURN_STATE]?.relay;
  if (relay && relayModel(relay.model)) {
    clean.model = relay.model;
  }
  return clean;
}

function responseOptions(ctx) {
  const path = typeof ctx.path === 'string' ? ctx.path.split('?')[0] : '';
  const endpoint = !path || /\/responses\/?$/.test(path);
  return endpoint && ctx.protocol === 'responses' && ctx.state?.pirtenCompaction === false &&
    !ctx.state.pirtenAuxiliary &&
    matchedOptions(ctx);
}

function turnLimitReached(response, state, options) {
  if (options.autoCompact === false || !response || typeof response !== 'object' ||
      response.status !== 'completed' || response.error || state.compact) return false;
  const itemLimit = modelItemLimit(options);
  const limit = tokenLimit(options);
  const responseItems = itemLimit ? historyUsage({ input: response.output }).modelItems : 0;
  const reported = response.usage?.input_tokens;
  // Prefer the measurement for this reply to extrapolation from earlier
  // requests. A locally oversized history still needs a native checkpoint.
  const inputTokens = Number.isSafeInteger(reported) && reported > 0 ? reported :
    (state.estimateVerified ? state.estimatedTokens : 0);
  return state.attempts >= turnLimit(options) ||
    (itemLimit > 0 && state.modelItems + responseItems >= itemLimit) ||
    state.serializedSize >= limit || inputTokens >= limit;
}

function signalledResponse(response, ctx, options) {
  const state = ctx.state?.[TURN_STATE];
  if (!state || state.attempts < 1 || !turnLimitReached(response, state, options)) return;
  const usage = response.usage && typeof response.usage === 'object' ? response.usage : {};
  const signal = signalTokens(options);
  return {
    ...response,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      ...usage,
      total_tokens: Math.max(usage.total_tokens || 0, signal),
    },
  };
}

function isTurnLimitError(error) {
  if (typeof error === 'string') return /\bsession_turn_limit_exceeded\b/i.test(error);
  if (!error || typeof error !== 'object' || Array.isArray(error)) return false;
  const code = typeof error.code === 'string' ? error.code.toLowerCase() : '';
  const type = typeof error.type === 'string' ? error.type.toLowerCase() : '';
  if (code === TURN_LIMIT_CODE || type === TURN_LIMIT_CODE) return true;
  const wrappers = ['', 'error', 'upstream_error', 'invalid_request_error', 'api_error', 'server_error', 'bad_request', 'unknown_error'];
  return wrappers.includes(code) && wrappers.includes(type) &&
    typeof error.message === 'string' && /\bsession_turn_limit_exceeded\b/i.test(error.message);
}

function normalizedTurnLimitError(error) {
  const result = error && typeof error === 'object' && !Array.isArray(error)
    ? { ...error }
    : { message: error };
  const message = typeof result.message === 'string' ? result.message : '';
  result.code = CONTEXT_LIMIT_CODE;
  result.type = 'invalid_request_error';
  result.message = new RegExp('\\b' + TURN_LIMIT_CODE + '\\b', 'i').test(message)
    ? message
    : '[' + TURN_LIMIT_CODE + '] ' + (message || "The provider's conversation turn limit was reached. Run /compact and continue.");
  return result;
}

export const events = ['response.created', 'response.in_progress', 'response.completed', 'response.failed', 'response.incomplete', 'error'];

function processEvent(event, ctx) {
  const options = responseOptions(ctx);
  if (!options || !event || typeof event !== 'object') return;
  if (event.type === 'response.completed') {
    const response = signalledResponse(event.response, ctx, options);
    if (response) return { ...event, response };
  }
  if (options.turnLimitEnabled === false) return;
  if (event.type === 'response.failed' && isTurnLimitError(event.response?.error)) {
    return { ...event, response: { ...event.response, error: normalizedTurnLimitError(event.response.error) } };
  }
  if (event.type === 'error') {
    if (isTurnLimitError(event.error)) return { ...event, error: normalizedTurnLimitError(event.error) };
    if (isTurnLimitError(event)) {
      const error = normalizedTurnLimitError(event);
      delete error.sequence_number;
      return { ...event, code: CONTEXT_LIMIT_CODE, message: error.message, error };
    }
  }
}

function processResponse(reply, ctx) {
  const options = responseOptions(ctx);
  if (!options || !reply || typeof reply !== 'object') return;
  if (ctx.status >= 200 && ctx.status < 300) {
    const response = signalledResponse(reply, ctx, options);
    if (response) return response;
  }
  if (options.turnLimitEnabled === false) return;
  if (isTurnLimitError(reply.error)) return { ...reply, error: normalizedTurnLimitError(reply.error) };
  if (reply.type === 'response.failed' && isTurnLimitError(reply.response?.error)) {
    return { ...reply, response: { ...reply.response, error: normalizedTurnLimitError(reply.response.error) } };
  }
  if (ctx.status >= 400 && isTurnLimitError(reply)) {
    const error = normalizedTurnLimitError(reply);
    return { ...reply, code: CONTEXT_LIMIT_CODE, message: error.message, error };
  }
}

// The actual provider has already booked these tokens. Tell Magpie the local
// relay's copy is for context only, then return the exact usage to the client.
function relayResponse(reply, state) {
  if (!reply || typeof reply !== 'object') return;
  const marker = state?.[TURN_STATE];
  if (marker?.forwarded && reply.usage) {
    const { input_tokens, output_tokens, input_tokens_details, total_tokens } = reply.usage;
    const { cached_tokens, cache_write_tokens } = input_tokens_details || {};
    return { ...reply, [RELAY_FIELD]: reply.usage, usage: {
      input_tokens, output_tokens, input_tokens_details, total_tokens,
      magpie_estimated: { input_tokens, output_tokens, cached_tokens, cache_write_tokens },
    } };
  }
  if (marker?.relay) {
    const result = { ...reply };
    if (result.model) result.model = state.pirtenModel;
    if (result[RELAY_FIELD]) result.usage = result[RELAY_FIELD];
    delete result[RELAY_FIELD];
    return result;
  }
}

export function onEvent(event, ctx) {
  const changed = processEvent(event, ctx);
  const result = changed ?? event;
  const response = relayResponse(result?.response, ctx.state);
  return response ? { ...result, response } : changed;
}

export function onResponse(reply, ctx) {
  const changed = processResponse(reply, ctx);
  return relayResponse(changed ?? reply, ctx.state) ?? changed;
}
