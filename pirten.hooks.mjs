import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  closeSync, fsyncSync, mkdirSync, openSync, readFileSync, statSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { estimateTokens, historyUsage, isCompactionRequest, signalTokens, tokenLimit, turnMetadata } from "./pirten.middleware.js";

const MARKER = "__magpie_pirten_turn_limit_v1";
const DEFAULT_TURN_LIMIT = 78;
const LOCK_STALE_MS = 10000;
const LOCK_WAIT_MS = 2000;
const ready = new Set();

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function id(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 ? value : "";
}

function providerRules(options) {
  if (Array.isArray(options.providerRules)) return options.providerRules;
  return [{ match: options.match ?? "https://free.pirten.com", modelPrefix: options.modelPrefix ?? "" }];
}

function prefixForRule(rule) {
  if (typeof rule?.modelPrefix === "string" && rule.modelPrefix.trim()) return rule.modelPrefix.trim();
  if (typeof rule?.match !== "string") return "";
  if (!rule.match.includes("://")) return rule.match.trim() + "/";
  try {
    const url = new URL(rule.match);
    const port = url.port === "443" ? "" : url.port;
    return url.protocol === "https:" && url.hostname.toLowerCase() === "free.pirten.com" && !port
      ? "pirten/" : "";
  } catch {
    return "";
  }
}

function providerModelPrefix(body, ctx, options) {
  const model = id(ctx.model) || id(body.model);
  if (!model) return;
  const prefixes = providerRules(options).map(prefixForRule).filter(Boolean);
  if (Array.isArray(options.transportModels) && options.transportModels.length) {
    prefixes.push("pirten-compact/");
  }
  return prefixes.find(prefix => model.startsWith(prefix));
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

function ensureDirectory(directory) {
  if (ready.has(directory)) return;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  ready.add(directory);
}

function defaultStateDirectory() {
  const config = typeof process.env.XDG_CONFIG_HOME === "string" && process.env.XDG_CONFIG_HOME.length
    ? process.env.XDG_CONFIG_HOME : path.join(os.homedir(), ".config");
  return path.join(config, "magpie", "pirten-auto-compact");
}

function abortIfNeeded(signal) {
  if (signal?.aborted) throw new Error("The request was cancelled");
}

async function withLock(lockPath, signal, callback) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  let pause = 5;
  let descriptor;
  for (;;) {
    abortIfNeeded(signal);
    try {
      descriptor = openSync(lockPath, "wx", 0o600);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch (statError) {
        if (statError.code === "ENOENT") continue;
        throw statError;
      }
      if (Date.now() >= deadline) throw new Error("The conversation counter is busy");
      await new Promise(resolve => setTimeout(resolve, pause));
      pause = Math.min(50, pause * 2);
    }
  }
  try {
    abortIfNeeded(signal);
    return await callback();
  } finally {
    closeSync(descriptor);
    try { unlinkSync(lockPath); } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

async function atomicWrite(file, value, signal) {
  const temporary = file + "." + process.pid + "." + randomBytes(8).toString("hex") + ".tmp";
  const descriptor = openSync(temporary, "wx", 0o600);
  let pause = 10;
  try {
    try {
      writeFileSync(descriptor, value);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    for (;;) {
      abortIfNeeded(signal);
      try {
        await rename(temporary, file);
        return;
      } catch (error) {
        const retryable = process.platform === "win32" && pause <= 160 &&
          ["EPERM", "EBUSY", "EACCES"].includes(error.code);
        if (!retryable) throw error;
        await new Promise(resolve => setTimeout(resolve, pause));
        pause *= 2;
      }
    }
  } finally {
    try { unlinkSync(temporary); } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

function savedState(file, limit) {
  let bytes;
  try { bytes = readFileSync(file); } catch (error) {
    if (error.code === "ENOENT") return { attempts: 0 };
    throw error;
  }
  if (bytes.length > 1024) return { attempts: limit };
  try {
    const saved = JSON.parse(bytes.toString("utf8"));
    if (object(saved) && saved.version === 1 && Number.isSafeInteger(saved.attempts) && saved.attempts >= 0) {
      const state = { attempts: saved.attempts };
      if (["signalled", "running", "completed", "failed"].includes(saved.phase)) state.phase = saved.phase;
      if (Number.isSafeInteger(saved.compactSequence) && saved.compactSequence > 0) {
        state.compactSequence = saved.compactSequence;
      }
      if (Number.isSafeInteger(saved.inputTokens) && saved.inputTokens > 0 &&
          Number.isSafeInteger(saved.serializedSize) && saved.serializedSize >= 0) {
        state.inputTokens = saved.inputTokens;
        state.serializedSize = saved.serializedSize;
      }
      // Older v1 files only have the last sample, which may be a delta.
      if (Number.isSafeInteger(saved.fullInputTokens) && saved.fullInputTokens > 0 &&
          Number.isSafeInteger(saved.fullSize) && saved.fullSize > 0) {
        state.fullInputTokens = saved.fullInputTokens;
        state.fullSize = saved.fullSize;
      }
      return state;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { attempts: limit };
}

function uuidFrom(seed, purpose, scope) {
  const bytes = Buffer.from(createHmac("sha256", seed).update(JSON.stringify([purpose, scope])).digest().subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
}

async function rotationIds(directory, identity, signal) {
  return withLock(path.join(directory, "rotation-key.lock"), signal, async () => {
    const file = path.join(directory, "rotation-key");
    let seed;
    try {
      seed = Buffer.from(readFileSync(file, "utf8").trim(), "hex");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      seed = randomBytes(32);
      await atomicWrite(file, seed.toString("hex"), signal);
    }
    if (seed.length !== 32) throw new Error("The session rotation key is invalid");
    const scope = [identity.key, identity.providerScope, identity.session, identity.thread, identity.window, identity.contextWindow];
    // Codex root threads reuse the session ID. Keep that relationship and
    // the native "<thread>:<number>" shape for numbered window identifiers.
    const sessionId = uuidFrom(seed, "session", scope);
    const threadId = identity.thread === identity.session ? sessionId : uuidFrom(seed, "thread", scope);
    const suffix = identity.window.slice(identity.thread.length);
    const windowId = identity.window.startsWith(identity.thread) && /^:\d+$/.test(suffix)
      ? threadId + suffix : uuidFrom(seed, "window", scope);
    return { sessionId, threadId, windowId, contextWindowId: uuidFrom(seed, "context-window", scope) };
  });
}

export async function onRequest(body, ctx) {
  if (!object(body) || ctx.protocol !== "responses") return;
  const options = object(ctx.options) ? ctx.options : {};
  const providerScope = providerModelPrefix(body, ctx, options);
  if (!providerScope) return;
  const identity = identityOf(body, ctx, providerScope);
  if (!identity) return;

  const configuredLimit = options.turnLimit ?? options.turnThreshold;
  const limit = Number.isInteger(configuredLimit) && configuredLimit >= 78 && configuredLimit <= 80
    ? configuredLimit : DEFAULT_TURN_LIMIT;
  const directory = typeof options.stateDirectory === "string" && options.stateDirectory.length
    ? path.resolve(options.stateDirectory) : defaultStateDirectory();
  ensureDirectory(directory);
  const key = createHash("sha256").update(JSON.stringify([
    identity.key, identity.providerScope, identity.thread, identity.session, identity.window, identity.contextWindow,
  ])).digest("hex");
  const file = path.join(directory, key + ".json");
  const usage = identity.compact ? { modelItems: 0 } : historyUsage(body);
  const serializedSize = identity.compact ? 0 : estimateTokens(body);
  const incremental = Boolean(body.previous_response_id || body.conversation);
  let estimatedTokens = serializedSize;
  let compactSequence;
  let recovery = false;
  const attempts = await withLock(file + ".lock", ctx.signal, async () => {
    const previous = savedState(file, limit);
    recovery = previous.phase === "failed";
    if (identity.compact) {
      // The host delivers completion asynchronously. A retried checkpoint
      // can arrive before the failure callback for the preceding attempt.
      recovery ||= previous.phase === "running";
      compactSequence = (previous.compactSequence || 0) + 1;
      await atomicWrite(file, JSON.stringify({
        ...previous, version: 1, phase: "running", compactSequence,
      }) + "\n", ctx.signal);
      return previous.attempts;
    }
    if (incremental) {
      estimatedTokens += previous.inputTokens || 0;
    } else if (previous.fullSize && serializedSize >= previous.fullSize) {
      estimatedTokens = previous.fullInputTokens + (serializedSize - previous.fullSize);
    }
    const recovered = options.historyRecovery === false ? 0 : usage.replies;
    const next = Math.min(Number.MAX_SAFE_INTEGER, Math.max(previous.attempts, recovered) + 1);
    await atomicWrite(file, JSON.stringify({ ...previous, version: 1, attempts: next }) + "\n", ctx.signal);
    return next;
  });
  const rotation = options.rotateIds === true ? await rotationIds(directory, identity, ctx.signal) : undefined;
  const state = ctx.state || (ctx.state = {});
  // The asynchronous hook sees the pre-routing body, not onProvider's
  // trimmed history. Never pair its original size with a shortened prompt.
  const mayTrim = !incremental && options.fallbackTrim !== false &&
    (recovery || options.autoCompact === false || serializedSize >= tokenLimit(options));
  state.pirtenCounterSample = { file, attempts, serializedSize, compactSequence, incremental, mayTrim };
  return {
    ...body,
    [MARKER]: {
      version: 1,
      attempts,
      modelItems: usage.modelItems,
      estimatedTokens,
      serializedSize,
      compact: identity.compact,
      recovery,
      rotation,
    },
  };
}

export async function onResponse(reply, ctx) {
  const sample = ctx.state?.pirtenCounterSample;
  if (!sample) return;
  const completed = ctx.success !== false && reply && !reply.error && (!reply.status || reply.status === "completed");
  const inputTokens = reply?.usage?.input_tokens;
  const calibrated = completed && !sample.mayTrim && Number.isSafeInteger(inputTokens) && inputTokens > 0;
  const signalled = completed && reply.usage?.total_tokens >= signalTokens(ctx.options);
  if (!sample.compactSequence && !calibrated && !signalled) return;
  await withLock(sample.file + ".lock", ctx.signal, async () => {
    const previous = savedState(sample.file, Number.MAX_SAFE_INTEGER);
    if (sample.compactSequence) {
      if (previous.compactSequence !== sample.compactSequence || previous.phase !== "running") return;
      previous.phase = completed ? "completed" : "failed";
    } else {
      if (previous.attempts !== sample.attempts) return;
      if (calibrated) {
        previous.inputTokens = inputTokens;
        previous.serializedSize = sample.serializedSize;
        if (!sample.incremental) {
          previous.fullInputTokens = inputTokens;
          previous.fullSize = sample.serializedSize;
        }
      }
      if (signalled && !previous.compactSequence) previous.phase = "signalled";
    }
    await atomicWrite(sample.file, JSON.stringify({ ...previous, version: 1 }) + "\n", ctx.signal);
  });
}
