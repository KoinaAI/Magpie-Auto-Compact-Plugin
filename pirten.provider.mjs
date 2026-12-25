// Optional OpenCode-compatible provider entry, loaded by Magpie's Bun host.
// A normal onProvider callback has no access to the outgoing HTTP headers.
const ID = 'pirten-compact';

function apiBase(match = 'https://free.pirten.com') {
  const url = new URL(match);
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('transportModels requires an HTTPS API base without credentials, query or fragment');
  }
  const base = url.pathname.replace(/\/+$/, '') || '/v1';
  return url.origin + base;
}

function requestHeaders(init, key, rotate) {
  const headers = new Headers(init.headers);
  for (const name of [...headers.keys()]) {
    if (name.startsWith('x-magpie-') || ['host', 'content-length', 'cookie', 'x-api-key', 'connection'].includes(name)) {
      headers.delete(name);
    }
  }
  headers.set('authorization', 'Bearer ' + key);
  if (!rotate || !init.body) return headers;

  // Use only the already-transformed body of this particular routing attempt.
  // Never keep a global "current window" across concurrent requests.
  const body = JSON.parse(init.body);
  const raw = body.client_metadata;
  const client = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!client?.session_id || !client['x-codex-window-id']) return headers;
  const turn = client['x-codex-turn-metadata'];
  headers.set('session-id', client.session_id);
  headers.set('thread-id', client.thread_id || client.session_id);
  headers.set('x-codex-window-id', client['x-codex-window-id']);
  if (turn) headers.set('x-codex-turn-metadata', typeof turn === 'string' ? turn : JSON.stringify(turn));
  else headers.delete('x-codex-turn-metadata');
  for (const name of ['session_id', 'thread_id', 'conversation_id']) headers.delete(name);
  return headers;
}

export default async function pirtenProvider(_input, options = {}) {
  const names = options?.transportModels;
  if (!Array.isArray(names) || !names.length) return {};
  const baseURL = apiBase(options.match);
  const models = Object.fromEntries(names.map(name => {
    if (typeof name !== 'string' || !name.trim() || ['__proto__', 'constructor', 'prototype'].includes(name)) {
      throw new Error('transportModels must contain model IDs');
    }
    return [name, { name, tool_call: true, reasoning: true }];
  }));
  return {
    config(config) {
      config.provider[ID] = {
        name: 'Pirten Compact', npm: '@ai-sdk/openai', api: baseURL, models,
      };
    },
    auth: {
      provider: ID,
      methods: [{
        type: 'api', label: 'API key for ' + baseURL,
        async authorize() { return { type: 'success', metadata: { baseURL } }; },
      }],
      async loader(getAuth) {
        const auth = await getAuth();
        if (!auth?.key || auth.metadata?.baseURL !== baseURL) {
          throw new Error('Sign in to pirten-compact again for the configured API base');
        }
        return {
          baseURL,
          async fetch(url, init) {
            const target = new URL(url);
            if (target.origin !== new URL(baseURL).origin || !target.href.startsWith(baseURL + '/')) {
              throw new Error('Refusing to forward outside the configured API base');
            }
            const headers = requestHeaders(init, auth.key, options.rotateIds === true);
            return fetch(target, { ...init, headers, redirect: 'error' });
          },
        };
      },
    },
  };
}
