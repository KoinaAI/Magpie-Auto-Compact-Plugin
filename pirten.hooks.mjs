import { createHash, createHmac, randomBytes } from "node:crypto";
import { lstat, mkdir, open, opendir, readFile, rename, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_ORIGIN, INTERNAL_MARKER, RELAY_FIELD, estimateTokens, historyUsage, isCompactionRequest,
  modelItemLimit, providerRule, ruleAccepts, ruleOptions, signalTokens, tokenLimit, turnLimit, turnMetadata,
} from "./pirten.middleware.js";
import { prepareRelay, receiveRelay, releaseRelay } from "./local-relay.mjs";

const LOCK_STALE_MS = 10000;
// Leave headroom for returning to Magpie's default 1 s hook deadline.
const STATE_BUDGET_MS = 750;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_MS = 90 * DAY_MS;
const lockQueues = new Map();
let lastSweep;

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function id(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 ? value : "";
}

function identityOf(body, ctx, providerScope) {
  const turn = turnMetadata(body);
  const compact = isCompactionRequest(body, ctx.path);
  if (turn.request_kind !== undefined && turn.request_kind !== 'turn' && !compact) return;
  const session = id(turn.session_id) || id(ctx.session) || id(turn.thread_id);
  const thread = id(turn.thread_id) || session;
  const window = id(turn['x-codex-window-id']) || id(turn.window_id) || id(turn.context_window_id);
  const contextWindow = id(turn.context_window_id) || window;
  if (!session || !window) return;
  return { key: id(ctx.key?.id), session, thread, window, contextWindow, providerScope, compact };
}

async function defaultStateDirectory() {
  const config = typeof process.env.XDG_CONFIG_HOME === "string" && process.env.XDG_CONFIG_HOME.length
    ? process.env.XDG_CONFIG_HOME : path.join(os.homedir(), ".config");
  const directory = path.join(config, "magpie", "auto-compact");
  const legacy = path.join(config, "magpie", "pirten-auto-compact");
  // Keep existing counters and rotation seeds together across upgrades.
  for (const candidate of [directory, legacy]) {
    try {
      await lstat(candidate);
      return candidate;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return directory;
}

function budgetError(signal) {
  return new Error(signal?.aborted ? "The request was cancelled" : "The conversation counter is busy");
}

function checkBudget({ signal, deadline }) {
  if (signal?.aborted || Date.now() >= deadline) throw budgetError(signal);
}

async function pauseForRetry(budget, delay) {
  checkBudget(budget);
  await new Promise(resolve => setTimeout(resolve, Math.min(delay, budget.deadline - Date.now())));
}

async function removeIfPresent(file) {
  try { await unlink(file); } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function reapStaleLock(lockPath, budget) {
  const lock = await lstat(lockPath);
  if (!lock.isFile() || Date.now() - lock.mtimeMs <= LOCK_STALE_MS) return false;
  // Several hosts can observe the same abandoned lock. Serialize reclamation
  // and recheck the identity before removing it, even after a long pause.
  return withLock(lockPath + ".reap", budget, async () => {
    const current = await lstat(lockPath);
    checkBudget(budget);
    if (current.dev !== lock.dev || current.ino !== lock.ino || current.mtimeMs !== lock.mtimeMs) return false;
    await unlink(lockPath);
    return true;
  });
}

// Let one request per host contend for a given file. With parallel tool
// calls this avoids repeated open/stat/reap races on the same stale lock.
async function withLock(lockPath, budget, callback) {
  let queue = lockQueues.get(lockPath);
  if (queue) {
    if (budget.skipBusy) return;
    checkBudget(budget);
    await new Promise((resolve, reject) => {
      const { signal, deadline } = budget;
      const timer = setTimeout(cancel, deadline - Date.now());
      function cleanup() {
        queue.delete(grant);
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", cancel);
      }
      function cancel() {
        cleanup();
        reject(budgetError(signal));
      }
      function grant() {
        cleanup();
        resolve();
      }
      queue.add(grant);
      signal?.addEventListener?.("abort", cancel, { once: true });
    });
  } else {
    queue = new Set();
    lockQueues.set(lockPath, queue);
  }
  try {
    return await withFileLock(lockPath, budget, callback);
  } finally {
    const next = queue.values().next().value;
    if (next) next();
    else lockQueues.delete(lockPath);
  }
}

async function withFileLock(lockPath, budget, callback) {
  let pause = 5;
  let descriptor;
  for (;;) {
    checkBudget(budget);
    try {
      descriptor = await open(lockPath, "wx", 0o600);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (budget.skipBusy) return;
      try {
        if (await reapStaleLock(lockPath, budget)) continue;
      } catch (statError) {
        if (statError.code === "ENOENT") continue;
        throw statError;
      }
      // Jitter keeps independent requests from retrying in lockstep.
      await pauseForRetry(budget, 1 + Math.floor(Math.random() * pause));
      pause = Math.min(25, pause * 2);
    }
  }
  try {
    checkBudget(budget);
    return await callback();
  } finally {
    try {
      const owned = await descriptor.stat();
      const current = await lstat(lockPath);
      if (owned.dev === current.dev && owned.ino === current.ino && Date.now() - owned.mtimeMs <= LOCK_STALE_MS) {
        await removeIfPresent(lockPath);
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    } finally {
      await descriptor.close();
    }
  }
}

async function atomicWrite(file, value, budget) {
  checkBudget(budget);
  const temporary = file + "." + process.pid + "." + randomBytes(8).toString("hex") + ".tmp";
  const descriptor = await open(temporary, "wx", 0o600);
  let pause = 10;
  try {
    try {
      await descriptor.writeFile(value);
      await descriptor.sync();
    } finally {
      await descriptor.close();
    }
    for (;;) {
      checkBudget(budget);
      try {
        await rename(temporary, file);
        return;
      } catch (error) {
        const retryable = process.platform === "win32" && pause <= 160 &&
          ["EPERM", "EBUSY", "EACCES"].includes(error.code);
        if (!retryable) throw error;
        await pauseForRetry(budget, pause);
        pause *= 2;
      }
    }
  } catch (error) {
    await removeIfPresent(temporary);
    throw error;
  }
}

async function savedState(file, limit) {
  let bytes;
  try { bytes = await readFile(file); } catch (error) {
    if (error.code === "ENOENT") return { attempts: 0 };
    throw error;
  }
  return parseState(bytes) ?? { attempts: limit };
}

function parseState(bytes, strict = false) {
  if (bytes.length > 1024) return;
  let saved;
  try {
    saved = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (!object(saved) || saved.version !== 1 || !Number.isSafeInteger(saved.attempts) || saved.attempts < 0) return;
  const state = { attempts: saved.attempts };
  for (const key of ["sampleAttempt", "fullAttempt"]) {
    if (Number.isSafeInteger(saved[key]) && saved[key] > 0 && saved[key] <= saved.attempts) {
      state[key] = saved[key];
    }
  }
  if (["signalled", "running", "completed", "failed"].includes(saved.phase)) state.phase = saved.phase;
  if (Number.isSafeInteger(saved.compactSequence) && saved.compactSequence > 0) {
    state.compactSequence = saved.compactSequence;
  }
  if (Number.isSafeInteger(saved.inputTokens) && saved.inputTokens > 0 &&
      Number.isSafeInteger(saved.serializedSize) && saved.serializedSize >= 0) {
    state.inputTokens = saved.inputTokens;
    state.serializedSize = saved.serializedSize;
    state.verified = saved.verified === true;
  }
  // Older v1 files only have the last sample, which may be a delta.
  if (Number.isSafeInteger(saved.fullInputTokens) && saved.fullInputTokens > 0 &&
      Number.isSafeInteger(saved.fullSize) && saved.fullSize > 0) {
    state.fullInputTokens = saved.fullInputTokens;
    state.fullSize = saved.fullSize;
    state.fullVerified = saved.fullVerified === true;
  }
  // Recovery tolerates optional fields from older files. Cleanup must not
  // delete files with foreign fields or an unrecognized schema.
  if (strict && Object.keys(saved).some(key => key !== "version" && saved[key] !== state[key])) return;
  return state;
}

async function removeExpiredCounter(file, cutoff) {
  const before = await lstat(file);
  if (!before.isFile() || before.mtimeMs >= cutoff || before.size > 1024) return;
  const budget = { deadline: Date.now() + STATE_BUDGET_MS, skipBusy: true };
  return withLock(file + ".lock", budget, async () => {
    // A writer may have published a fresh counter while we acquired the lock.
    const current = await lstat(file);
    if (current.dev !== before.dev || current.ino !== before.ino || current.mtimeMs !== before.mtimeMs) return;
    if (!parseState(await readFile(file), true)) return;
    checkBudget(budget);
    await unlink(file);
    return true;
  });
}

async function sweepCounters(directory, activeFile) {
  const now = Date.now();
  if (lastSweep?.directory === directory && now - lastSweep.time < DAY_MS) return;
  lastSweep = { directory, time: now };
  let examined = 0;
  let removed = 0;
  for await (const entry of await opendir(directory)) {
    // Yield between batches on large installations, off the request path.
    if (++examined % 64 === 0) await new Promise(resolve => setTimeout(resolve, 25));
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    if (file === activeFile) continue;
    const expired = await removeExpiredCounter(file, now - RETENTION_MS).catch(() => false);
    if (expired && ++removed >= 64) break;
  }
}

function uuidFrom(seed, purpose, scope) {
  const bytes = Buffer.from(createHmac("sha256", seed).update(JSON.stringify([purpose, scope])).digest().subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
}

async function readSeed(file) {
  try {
    const value = (await readFile(file, "utf8")).trim();
    if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error("The session rotation key is invalid");
    return Buffer.from(value, "hex");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function rotationIds(directory, identity, budget) {
  const file = path.join(directory, "rotation-key");
  // The seed is immutable and published by atomic rename. Only creators
  // contend on the global lock, then recheck for a concurrent winner.
  const seed = await readSeed(file) ?? await withLock(file + ".lock", budget, async () => {
    const existing = await readSeed(file);
    if (existing) return existing;
    const created = randomBytes(32);
    await atomicWrite(file, created.toString("hex"), budget);
    return created;
  });
  const scope = [identity.key, identity.providerScope, identity.session, identity.thread, identity.window, identity.contextWindow];
  // Codex root threads reuse the session ID. Keep that relationship and
  // the native "<thread>:<number>" shape for numbered window identifiers.
  const sessionId = uuidFrom(seed, "session", scope);
  const threadId = identity.thread === identity.session ? sessionId : uuidFrom(seed, "thread", scope);
  const suffix = identity.window.slice(identity.thread.length);
  const windowId = identity.window.startsWith(identity.thread) && /^:\d+$/.test(suffix)
    ? threadId + suffix : uuidFrom(seed, "window", scope);
  return { sessionId, threadId, windowId, contextWindowId: uuidFrom(seed, "context-window", scope) };
}

export async function onRequest(body, ctx) {
  const budget = { signal: ctx.signal, deadline: Date.now() + STATE_BUDGET_MS };
  const state = ctx.state || (ctx.state = {});
  delete state.pirtenCounterSample;
  if (!object(body) || ctx.protocol !== "responses") return;
  if (Object.hasOwn(body, RELAY_FIELD)) {
    const forwarded = receiveRelay(body, ctx);
    if (forwarded) return forwarded;
    body = { ...body };
    delete body[RELAY_FIELD];
  }
  const config = object(ctx.options) ? ctx.options : {};
  const selected = providerRule(id(ctx.model) || id(body.model), config);
  if (!selected) return;
  const { entry, ...rule } = selected;
  const options = ruleOptions(config, entry);
  if (!options) return;
  const count = options.autoCompact !== false && (options.turnLimitEnabled !== false ||
    options.tokenLimitEnabled !== false || modelItemLimit(options) > 0);
  if (!count && options.rotateIds !== true) return;
  // Preserve the original default window key, and separate custom rules
  // that reuse a prefix after the user changes their routing configuration.
  const providerScope = rule.match === DEFAULT_ORIGIN ? rule.prefix : JSON.stringify(rule);
  const identity = identityOf(body, ctx, providerScope);
  if (!identity) return;

  const limit = turnLimit(options);
  const directory = typeof options.stateDirectory === "string" && options.stateDirectory.length
    ? path.resolve(options.stateDirectory) : await defaultStateDirectory();
  checkBudget(budget);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const rotation = options.rotateIds === true ? await rotationIds(directory, identity, budget) : undefined;
  async function marked(fields) {
    const marker = { version: 1, rule, compact: identity.compact, rotation, ...fields };
    const relay = options.syncHeaders ? await prepareRelay(ctx, body, marker) : undefined;
    return { ...body, [INTERNAL_MARKER]: relay ? { ...marker, relay } : marker };
  }
  if (!count) {
    return marked({ attempts: 0 });
  }
  const key = createHash("sha256").update(JSON.stringify([
    identity.key, identity.providerScope, identity.thread, identity.session, identity.window, identity.contextWindow,
  ])).digest("hex");
  const file = path.join(directory, key + ".json");
  const usage = identity.compact ? { modelItems: 0 } : historyUsage(body);
  const serializedSize = identity.compact ? 0 : estimateTokens(body);
  const incremental = Boolean(body.previous_response_id || body.conversation);
  let estimatedTokens = serializedSize;
  let estimateVerified = false;
  let compactSequence;
  let recovery = false;
  const attempts = await withLock(file + ".lock", budget, async () => {
    const previous = await savedState(file, Number.isFinite(limit) ? limit : 0);
    recovery = previous.phase === "failed";
    if (identity.compact) {
      // The host delivers completion asynchronously. A retried checkpoint
      // can arrive before the failure callback for the preceding attempt.
      recovery ||= previous.phase === "running";
      compactSequence = (previous.compactSequence || 0) + 1;
      await atomicWrite(file, JSON.stringify({
        ...previous, version: 1, phase: "running", compactSequence,
      }) + "\n", budget);
      return previous.attempts;
    }
    if (incremental) {
      estimatedTokens += previous.inputTokens || 0;
      estimateVerified = previous.verified === true;
    } else if (previous.fullSize && serializedSize >= previous.fullSize) {
      estimatedTokens = previous.fullInputTokens + (serializedSize - previous.fullSize);
      estimateVerified = previous.fullVerified === true;
    }
    const recovered = options.historyRecovery === false || options.turnLimitEnabled === false ? 0 : usage.replies;
    const next = Math.min(Number.MAX_SAFE_INTEGER, Math.max(previous.attempts, recovered) + 1);
    await atomicWrite(file, JSON.stringify({ ...previous, version: 1, attempts: next }) + "\n", budget);
    return next;
  });
  // The asynchronous hook sees the pre-routing body, not onProvider's
  // trimmed history. Never pair its original size with a shortened prompt.
  const mayTrim = !incremental && options.fallbackTrim !== false &&
    (recovery || serializedSize >= tokenLimit(options));
  state.pirtenCounterSample = {
    file, attempts, serializedSize, compactSequence, incremental, mayTrim, rule,
    signal: signalTokens(options), inputLimit: tokenLimit(options),
  };
  // Maintenance failures must never change the outcome of a request.
  void sweepCounters(directory, file).catch(() => {});
  return marked({ attempts, modelItems: usage.modelItems, estimatedTokens, estimateVerified, serializedSize, recovery });
}

export async function onResponse(reply, ctx) {
  releaseRelay(ctx);
  const budget = { signal: ctx.signal, deadline: Date.now() + STATE_BUDGET_MS };
  const sample = ctx.state?.pirtenCounterSample;
  if (!sample) return;
  // Magpie currently sends this hook the client-visible reply without the
  // final route. Keep those samples advisory, even with a single rule: the
  // gateway can still have fallen back to an unrelated provider.
  if (ctx.provider && !ruleAccepts(ctx.provider, sample.rule)) return;
  const verified = Boolean(ctx.provider);
  const completed = ctx.success !== false && reply && !reply.error && (!reply.status || reply.status === "completed");
  const inputTokens = reply?.usage?.input_tokens;
  // The middleware raises only the total. A genuine high usage report can
  // reach the configured value without the gateway having sent a signal.
  const signal = sample.signal;
  const signalled = completed && reply.usage?.total_tokens === signal &&
    inputTokens + reply.usage.output_tokens < signal;
  const calibrated = completed && !sample.mayTrim && Number.isSafeInteger(inputTokens) && inputTokens > 0 &&
    (verified || signalled || inputTokens < sample.inputLimit);
  if (!sample.compactSequence && !calibrated && !signalled) return;
  await withLock(sample.file + ".lock", budget, async () => {
    const previous = await savedState(sample.file, Number.MAX_SAFE_INTEGER);
    if (sample.compactSequence) {
      if (previous.compactSequence !== sample.compactSequence || previous.phase !== "running") return;
      previous.phase = completed ? "completed" : "failed";
    } else {
      // Reservations can fail. Order only successful observations, with
      // independent sequences for cumulative usage and full-history size.
      if (sample.attempts > previous.attempts) return;
      const latest = sample.attempts > (previous.sampleAttempt || 0);
      const latestFull = !sample.incremental && sample.attempts > (previous.fullAttempt || 0);
      if (!latest && !latestFull) return;
      if (calibrated && latest) {
        previous.sampleAttempt = sample.attempts;
        previous.inputTokens = inputTokens;
        previous.serializedSize = sample.serializedSize;
        previous.verified = verified;
      }
      if (calibrated && latestFull) {
        previous.fullAttempt = sample.attempts;
        previous.fullInputTokens = inputTokens;
        previous.fullSize = sample.serializedSize;
        previous.fullVerified = verified;
      }
      if (signalled && latest && !previous.compactSequence) previous.phase = "signalled";
    }
    await atomicWrite(sample.file, JSON.stringify({ ...previous, version: 1 }) + "\n", budget);
  });
}
