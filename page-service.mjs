// The Magpie bridge lists configured providers, including those switched off.
// Only the Bun host can consult the gateway's current model catalog. Keep the
// service read-only: settings, provider names and icons use the window bridge.
import { readFile } from 'node:fs/promises';

const assets = new Map([
  ['/', ['settings.html', 'text/html']],
  ['/bridge.js', ['bridge.js', 'text/javascript']],
  ['/config.js', ['config.js', 'text/javascript']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
]);

export async function listedProviders(address) {
  const gateway = new URL('http://' + address);
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(gateway.hostname) || gateway.username || gateway.password) {
    throw new Error('Expected a local Magpie gateway');
  }
  // Magpie supplies local authentication for fetch to its own loopback port.
  const response = await fetch(new URL('/v1/models', gateway), {
    signal: AbortSignal.timeout(6000), redirect: 'error',
  });
  if (!response.ok) throw new Error('Magpie model catalog unavailable');
  const catalog = await response.json();
  if (!Array.isArray(catalog?.data)) throw new Error('Invalid model catalog');
  const ids = new Set();
  for (const model of catalog.data) {
    if (typeof model?.id !== 'string' || !model.id) continue;
    const slash = model.id.indexOf('/');
    const provider = slash > 0 ? model.id.slice(0, slash) : model.owned_by;
    if (typeof provider === 'string' && provider) ids.add(provider);
  }
  return [...ids];
}

export function settingsHandler(port, address) {
  const host = '127.0.0.1:' + port;
  const policy = [
    "default-src 'none'", "base-uri 'none'", "frame-ancestors 'self' wails: http://wails.localhost",
    "script-src 'self' http://" + host, "style-src 'self' 'unsafe-inline' http://" + host,
    "connect-src 'self' http://" + host, 'img-src data:',
  ].join('; ');
  return async request => {
    const origin = request.headers.get('origin');
    if (request.headers.get('host') !== host || (origin && origin !== 'null')) return new Response(null, { status: 403 });
    if (request.method !== 'GET') return new Response(null, { status: 405 });
    const path = new URL(request.url).pathname;
    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
    if (path === '/enabled') {
      // A sandboxed plugin page has an opaque origin, even via magpie web.
      headers['Access-Control-Allow-Origin'] = 'null';
      try {
        return Response.json(await listedProviders(address), { headers });
      } catch {
        return new Response(null, { status: 503, headers });
      }
    }
    const asset = assets.get(path);
    if (!asset) return new Response(null, { status: 404 });
    const [name, mime] = asset;
    headers['Content-Security-Policy'] = policy;
    headers['Content-Type'] = mime + '; charset=utf-8';
    return new Response(await readFile(new URL('./page/' + name, import.meta.url)), { headers });
  };
}

export function startSettings(options) {
  const port = Number(options.pagePort ?? 34861);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  try {
    const server = Bun.serve({ hostname: '127.0.0.1', port, fetch: settingsHandler(port, process.env.MAGPIE_ADDR) });
    server.unref();
  } catch (error) {
    // A failed settings page must not disable an existing gateway rule.
    console.warn('Magpie Auto Compact settings unavailable on port ' + port, error.message);
  }
}
