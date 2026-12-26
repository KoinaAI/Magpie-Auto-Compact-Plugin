// Bun shares this module between the request hook and our own provider.
// Only a request admitted by that hook can use the local forwarding step.
import { randomBytes } from 'node:crypto';
import { gatewayModels, localGateway } from './provider-catalog.mjs';
import {
  INTERNAL_MARKER, RELAY_FIELD, RELAY_ID, RELAY_NAME, relayModel, rotateCodexMetadata,
  ruleOptions, transportAlias, transportId,
} from './pirten.middleware.js';

const pending = new Map();
let gateway;

function localRequest(ctx) {
  // The loopback fetch has its own local identity. Never substitute it for
  // a named gateway key or a caller on another computer.
  return ctx.origin === 'local' && !ctx.key && ctx.protocol === 'responses' &&
    /^\/v1\/responses\/?$/.test(ctx.path?.split('?')[0]);
}

function remember(record) {
  // The host can time out or cancel a request before delivering onResponse.
  const now = Date.now();
  for (const [id, route] of pending) {
    if (route.expires > now) break;
    pending.delete(id);
  }
  const ticket = randomBytes(24).toString('hex');
  pending.set(ticket, { ...record, expires: now + 60000 });
  return ticket;
}

export function releaseRelay(ctx) {
  const ticket = ctx.state?.relayTicket;
  if (ticket) pending.delete(ticket);
}

export async function prepareRelay(ctx, body, marker) {
  const model = body.model;
  if (!gateway || !localRequest(ctx) || ctx.agent !== 'codex' || !marker.rotation || marker.rule.transport ||
      typeof model !== 'string' || !model.includes('/') || model !== ctx.model || relayModel(model)) return;
  const target = model.slice(0, model.indexOf('/'));
  if (!marker.rule.match.includes('://') && marker.rule.match !== target) return;
  // Consult Magpie's current list before routing. A hidden provider, a model
  // removed since the settings page opened or an unavailable helper stays on
  // the original route. The catalog also resolves Magpie's -plugin suffix.
  let models;
  try {
    const timeout = AbortSignal.timeout(200);
    models = await gatewayModels(gateway, ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout);
  } catch { return; }
  if (!models.some(row => row?.id === model)) return;
  const helper = models.find(row => row?.name === RELAY_NAME && relayModel(row.id));
  if (!helper || ctx.signal?.aborted) return;
  const ticket = remember({ model, marker, helper: helper.id });
  ctx.state.relayTicket = ticket;
  return { ticket, model: helper.id };
}

// Consume a separate return ticket before any counter or rotation work. The
// outer request alone owns the reservation and its asynchronous completion.
export function receiveRelay(body, ctx) {
  const ticket = body[RELAY_FIELD];
  const route = pending.get(ticket);
  const clean = { ...body };
  delete clean[RELAY_FIELD];
  delete clean[INTERNAL_MARKER];
  if (!route?.forwarded || route.expires <= Date.now() || !localRequest(ctx) ||
      route.model !== body.model || route.model !== ctx.model) return;
  pending.delete(ticket);
  return { ...clean, [INTERNAL_MARKER]: { ...route.marker, forwarded: true } };
}

export function syncIdHeaders(headers, body) {
  const raw = body.client_metadata;
  let client = raw;
  if (typeof raw === 'string') {
    try { client = JSON.parse(raw); } catch { return; }
  }
  if (!client?.session_id || !client['x-codex-window-id']) return;
  const turn = client['x-codex-turn-metadata'];
  headers.set('session-id', client.session_id);
  headers.set('thread-id', client.thread_id || client.session_id);
  headers.set('x-codex-window-id', client['x-codex-window-id']);
  if (turn) headers.set('x-codex-turn-metadata', typeof turn === 'string' ? turn : JSON.stringify(turn));
  else headers.delete('x-codex-turn-metadata');
  for (const name of ['session_id', 'thread_id', 'conversation_id']) headers.delete(name);
}

async function forward(url, init) {
  const endpoint = gateway + '/v1/responses';
  if (url !== endpoint || init.method !== 'POST' || typeof init.body !== 'string') {
    return new Response(null, { status: 400 });
  }
  const body = JSON.parse(init.body);
  const ticket = body[RELAY_FIELD];
  const route = pending.get(ticket);
  if (!route?.helper || route.expires <= Date.now() || body.model !== 'window') {
    return Response.json({ error: { message: 'Select the original provider model in Codex.' } }, { status: 403 });
  }
  pending.delete(ticket);
  // The plugin receives Magpie's User-Agent. Preserve the Codex caller, but
  // start from fresh headers so only Magpie authenticates the inner request.
  const headers = new Headers({ 'content-type': 'application/json', 'user-agent': 'Codex via Magpie Auto Compact' });
  syncIdHeaders(headers, rotateCodexMetadata(body, route.marker.rotation));
  const back = remember({ model: route.model, marker: route.marker, forwarded: true });
  try {
    // The original provider gets its body changes in onProvider, once per try.
    return await fetch(endpoint, {
      method: 'POST', headers, signal: init.signal, redirect: 'error',
      body: JSON.stringify({ ...body, model: route.model, [RELAY_FIELD]: back }),
    });
  } finally {
    pending.delete(back);
  }
}

export async function localRelay(input, options = {}) {
  if (!input?.magpie || !process.env.MAGPIE_ADDR || !Array.isArray(options.providerRules)) return {};
  const legacyId = options.transportModels?.length ? transportId(options) : undefined;
  const enabled = options.providerRules.some(entry => entry?.syncHeaders === true &&
    !(legacyId && transportAlias(entry.match, legacyId)) && ruleOptions(options, entry)?.rotateIds === true);
  if (!enabled) return {};
  const path = { id: RELAY_ID };
  // Magpie routes plugin models only when they have an account. Register a
  // keyless local record under our own ID. Never touch existing sign-ins.
  try {
    const address = localGateway(process.env.MAGPIE_ADDR);
    const ready = await input.client.auth.lock({ path }, async current => {
      if (current) return current.metadata?.autoCompactLocal === true;
      await input.client.auth.set({ path, body: { type: 'api', key: '', metadata: { autoCompactLocal: true } } });
      return true;
    });
    if (ready !== true) return {};
    gateway = address;
  } catch {
    console.warn('Auto Compact: local header forwarding is unavailable');
    return {};
  }
  const baseURL = gateway + '/v1';
  return {
    config(config) {
      config.provider[RELAY_ID] = {
        name: 'Auto Compact · Local', npm: '@ai-sdk/openai', api: baseURL, searches: true,
        models: { window: { name: RELAY_NAME, tool_call: true, reasoning: true,
          modalities: { input: ['text', 'image'], output: ['text'] } } },
      };
    },
    auth: {
      provider: RELAY_ID, methods: [], single: true,
      async loader() { return { baseURL, fetch: forward }; },
    },
  };
}
