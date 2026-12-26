// Magpie's providers:list also includes disabled providers. Only the Bun host
// can ask the local gateway which ones currently expose a model.
import { watch } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { RELAY_NAME, relayModel } from './pirten.middleware.js';

export function localGateway(address) {
  const gateway = new URL('http://' + address);
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(gateway.hostname) || gateway.username || gateway.password ||
      gateway.pathname !== '/' || gateway.search || gateway.hash) {
    throw new Error('Expected a local Magpie gateway');
  }
  return gateway.origin;
}

export async function gatewayModels(gateway, signal) {
  // Magpie supplies local authentication for fetch to its own loopback port.
  const response = await fetch(new URL('/v1/models', gateway), {
    signal, redirect: 'error',
  });
  if (!response.ok) throw new Error('Magpie model catalog unavailable');
  const catalog = await response.json();
  if (!Array.isArray(catalog?.data)) throw new Error('Invalid model catalog');
  return catalog.data;
}

export async function listedProviders(address) {
  const models = await gatewayModels(localGateway(address), AbortSignal.timeout(6000));
  const ids = new Set();
  for (const model of models) {
    if (typeof model?.id !== 'string' || !model.id) continue;
    if (relayModel(model.id) && model.name === RELAY_NAME) continue;
    const slash = model.id.indexOf('/');
    const provider = slash > 0 ? model.id.slice(0, slash) : model.owned_by;
    if (typeof provider === 'string' && provider) ids.add(provider);
  }
  return [...ids];
}

// A middleware page runs on Magpie's own origin, including on remote Web.
// Publish only provider IDs as an atomic, non-executable page asset. Never
// include model metadata, sign-ins, gateway addresses or request contents.
export async function publishCatalog(address, destination) {
  const ids = await listedProviders(address);
  const temporary = new URL('providers-' + randomUUID() + '.tmp', destination);
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify({ ids, updated: Date.now() }));
    } finally {
      await file.close();
    }
    await rename(temporary, destination);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

export function startCatalog(directory) {
  const address = process.env.MAGPIE_ADDR;
  const destination = new URL('./page/active-providers.json', import.meta.url);
  let timer;
  let running = false;
  let pending = false;
  function schedule(delay) {
    clearTimeout(timer);
    if (running) {
      pending = true;
      return;
    }
    timer = setTimeout(refresh, delay);
    timer.unref();
  }

  async function refresh() {
    running = true;
    let next = 60000;
    try {
      await publishCatalog(address, destination);
    } catch (error) {
      // During startup the host can be ready before the gateway is.
      next = 5000;
      if (error.code === 'EACCES' || error.code === 'EROFS') {
        console.warn('Auto Compact: the plugin page directory is read-only');
        next = 60000;
      }
    }
    running = false;
    schedule(pending ? 250 : next);
    pending = false;
  }

  // The config files are atomically replaced. Watch the directory for their
  // names only. Periodic refresh also covers timed activations and missed events.
  try {
    const files = new Set(['providers.json', 'settings.json', 'plugin-providers.json', 'plugin-auth.json']);
    const watcher = watch(directory, { persistent: false }, (_, file) => {
      if (!file || files.has(file)) schedule(250);
    });
    watcher.on('error', () => watcher.close());
  } catch { /* Periodic refresh is sufficient when watching is unavailable. */ }
  schedule(0);
}
