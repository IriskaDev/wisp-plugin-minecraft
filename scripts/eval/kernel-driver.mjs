/**
 * Headless `wisp` kernel lifecycle and ControlApi WebSocket driver for L5 goal-driven evaluation.
 *
 * Manages strict `plugins.json` v2 assembly, isolated `kernel-entry.js` child process spawning,
 * authenticated JSON-RPC 2.0 WebSocket communication (without browser `Origin` headers),
 * secret tracking/redaction, and clean shutdown with tree-kill fallback.
 */

import { execFile, fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import {
  MC_PLAYER_NAME_RE,
  collectSensitiveSecrets,
  isPlainObject,
  redactObject,
  redactSensitiveText,
} from './types.mjs';

const execFileAsync = promisify(execFile);

const EVAL_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_DIR = resolve(EVAL_DIR, '..', '..');

const DEFAULT_START_TIMEOUT_MS = 25_000;
const DEFAULT_WS_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_SEND_TIMEOUT_MS = 180_000;
const DEFAULT_STOP_GRACE_MS = 5_000;
const MAX_TAIL_BYTES = 16_384;
const MAX_SNAPSHOTS = 50_000;
const MAX_USER_TEXT_CODEPOINTS = 4096;

const DEFAULT_ENTITY_PERSONA = Object.freeze({
  identity: 'You are an autonomous Minecraft player companion operating inside a live world.',
  conduct: 'Observe the environment carefully, stay safe, avoid destructive griefing, and pursue the user goal step by step.',
  speechStyle: '用简洁自然中文交流；遇到边界不明确时先问确认：请问当前目标的优先级和范围是什么？',
});

const ALLOWED_PROTOCOLS = new Set(['openai-compatible', 'anthropic-messages']);
const ALLOWED_STUB_MODES = new Set(['respond', 'ignore', 'malformed']);

export function resolveDefaultWispDistEntry(pluginDir = DEFAULT_PLUGIN_DIR) {
  const envOverride = process.env.WISP_KERNEL_ENTRY ?? process.env.WISP_DIST_ENTRY;
  if (typeof envOverride === 'string' && envOverride.trim() !== '') {
    return resolve(envOverride.trim());
  }
  const base = resolve(pluginDir);
  const candidates = [
    resolve(base, '..', 'wisp', 'dist', 'kernel-entry.js'),
    resolve(base, '..', '..', 'wisp', 'dist', 'kernel-entry.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

function assertNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value.trim();
}

function validateJsonValue(value, pointer) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`pluginConfig at ${pointer} must not contain non-finite numbers`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) => validateJsonValue(item, `${pointer}/${idx}`));
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) {
        throw new Error(`pluginConfig at ${pointer}/${k} must not contain undefined`);
      }
      out[k] = validateJsonValue(v, `${pointer}/${k}`);
    }
    return out;
  }
  throw new Error(`pluginConfig at ${pointer} must be JSON-serializable`);
}

function appendTail(current, chunkText, secrets) {
  const redacted = redactSensitiveText(chunkText, secrets);
  const combined = current + redacted;
  return combined.length > MAX_TAIL_BYTES ? combined.slice(-MAX_TAIL_BYTES) : combined;
}

async function decodeMessageData(data) {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  if (data !== null && typeof data === 'object' && typeof data.text === 'function') {
    return await data.text();
  }
  return String(data);
}

function attachWsHandlers(ws, handlers) {
  if (typeof ws.addEventListener === 'function') {
    const onOpen = () => handlers.onOpen?.();
    const onMessage = (ev) => handlers.onMessage?.(ev?.data ?? ev);
    const onError = (ev) => handlers.onError?.(ev);
    const onClose = (ev) => handlers.onClose?.(ev?.code, ev?.reason);

    ws.addEventListener('open', onOpen);
    ws.addEventListener('message', onMessage);
    ws.addEventListener('error', onError);
    ws.addEventListener('close', onClose);

    return () => {
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('error', onError);
      ws.removeEventListener('close', onClose);
    };
  }

  if (typeof ws.on === 'function') {
    const onOpen = () => handlers.onOpen?.();
    const onMessage = (data) => handlers.onMessage?.(data);
    const onError = (err) => handlers.onError?.(err);
    const onClose = (code, reason) => handlers.onClose?.(code, reason);

    ws.on('open', onOpen);
    ws.on('message', onMessage);
    ws.on('error', onError);
    ws.on('close', onClose);

    return () => {
      const off =
        typeof ws.off === 'function'
          ? ws.off.bind(ws)
          : typeof ws.removeListener === 'function'
            ? ws.removeListener.bind(ws)
            : null;
      if (off !== null) {
        off('open', onOpen);
        off('message', onMessage);
        off('error', onError);
        off('close', onClose);
      }
    };
  }

  throw new Error('WebSocket instance supports neither addEventListener nor EventEmitter .on');
}

function waitForChildExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolveExit) => {
    let settled = false;
    const done = (exited) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof child.off === 'function') {
        child.off('exit', onExit);
      } else if (typeof child.removeListener === 'function') {
        child.removeListener('exit', onExit);
      }
      resolveExit(exited);
    };
    const onExit = () => done(true);
    const timer = setTimeout(() => done(false), Math.max(1, timeoutMs));
    child.on('exit', onExit);
  });
}

async function treeKillChild(child, usedRealFork) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return true;
  }

  if (
    usedRealFork &&
    process.platform === 'win32' &&
    typeof child.pid === 'number' &&
    Number.isSafeInteger(child.pid) &&
    child.pid > 0
  ) {
    try {
      await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 5_000,
      });
      if (await waitForChildExit(child, 2_000)) {
        return true;
      }
    } catch {
      // Child may have exited concurrently or require direct signal fallback.
    }
  }

  try {
    child.kill('SIGTERM');
  } catch {
    // Ignore if already exited.
  }
  if (await waitForChildExit(child, 1_500)) {
    return true;
  }

  try {
    child.kill('SIGKILL');
  } catch {
    // Ignore if already exited.
  }
  return waitForChildExit(child, 1_500);
}

/**
 * Build a strict `plugins.json` v2 configuration object (zero v1 keys).
 *
 * @param {object} opts
 * @param {string} opts.pluginDir
 * @param {Record<string, unknown>} [opts.pluginConfig={}]
 * @param {boolean} [opts.allowVersionMismatch=false]
 */
export function buildPluginsConfigV2({
  pluginDir,
  pluginConfig = {},
  allowVersionMismatch = false,
} = {}) {
  if (typeof pluginDir !== 'string' || pluginDir.trim() === '') {
    throw new Error('buildPluginsConfigV2 requires a non-empty pluginDir');
  }
  if (/[\0\r\n]/.test(pluginDir)) {
    throw new Error('buildPluginsConfigV2 pluginDir must not contain control characters');
  }
  if (!isPlainObject(pluginConfig)) {
    throw new Error('buildPluginsConfigV2 pluginConfig must be a plain object');
  }
  if (typeof allowVersionMismatch !== 'boolean') {
    throw new Error('buildPluginsConfigV2 allowVersionMismatch must be a boolean');
  }

  const normalizedDir = pluginDir.startsWith('file://')
    ? resolve(fileURLToPath(pluginDir))
    : resolve(pluginDir);
  const packageUrl = pathToFileURL(normalizedDir).href;
  const validatedConfig = validateJsonValue(pluginConfig, '/plugins/0/config');

  const entry = {
    package: packageUrl,
    enabled: true,
    config: validatedConfig,
    ...(allowVersionMismatch ? { allowVersionMismatch: true } : {}),
  };

  return {
    version: 2,
    plugins: [entry],
  };
}

/**
 * Atomically write `<dataDir>/kernel/plugins.json` in strict v2 format.
 *
 * @param {string} dataDir
 * @param {object} [opts={}]
 */
export async function writePluginsConfigV2(dataDir, opts = {}) {
  const absDataDir = resolve(assertNonEmptyString(dataDir, 'dataDir'));
  const pluginDir =
    opts?.pluginDir === undefined ? DEFAULT_PLUGIN_DIR : opts.pluginDir;

  const config = buildPluginsConfigV2({
    pluginDir,
    pluginConfig: opts?.pluginConfig ?? {},
    allowVersionMismatch: opts?.allowVersionMismatch ?? false,
  });

  const kernelDir = join(absDataDir, 'kernel');
  const targetPath = join(kernelDir, 'plugins.json');
  const tmpPath = join(kernelDir, `plugins.json.tmp.${randomBytes(6).toString('hex')}`);

  await mkdir(kernelDir, { recursive: true });
  try {
    await writeFile(tmpPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    await rename(tmpPath, targetPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }

  return { path: targetPath, config };
}

/**
 * Structured error thrown when a ControlApi JSON-RPC call fails.
 */
export class ControlRpcError extends Error {
  /**
   * @param {object} opts
   * @param {string} opts.method
   * @param {string | number} opts.code
   * @param {number} [opts.rpcCode]
   * @param {string} opts.message
   * @param {Record<string, unknown>} [opts.data={}]
   */
  constructor({ method, code, rpcCode, message, data = {} }) {
    super(`ControlApi ${method} failed [${String(code)}]: ${message}`);
    this.name = 'ControlRpcError';
    this.method = method;
    this.code = code;
    this.rpcCode = rpcCode;
    this.data = data;
  }
}

/**
 * WebSocket JSON-RPC 2.0 client for the `wisp` ControlApi server.
 * Sends `Authorization: Bearer <token>` and never sets an `Origin` header.
 */
export class ControlRpcClient {
  #url;
  #token;
  #connectTimeoutMs;
  #defaultTimeoutMs;
  #webSocketFactory;
  #getSecrets;
  #ws = null;
  #detachWs = null;
  #nextId = 1;
  #pending = new Map();
  #notificationListeners = new Set();
  #connectPromise = null;

  /**
   * @param {object} [options={}]
   */
  constructor(options = {}) {
    this.#url = typeof options.url === 'string' ? options.url : null;
    this.#token = typeof options.token === 'string' ? options.token : null;
    this.#connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_WS_CONNECT_TIMEOUT_MS;
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.#webSocketFactory =
      typeof options.webSocketFactory === 'function'
        ? options.webSocketFactory
        : (wsUrl, wsOpts) => new globalThis.WebSocket(wsUrl, wsOpts);
    this.#getSecrets =
      typeof options.getSecrets === 'function'
        ? options.getSecrets
        : () => (this.#token ? [this.#token] : []);
  }

  get url() {
    return this.#url;
  }

  isOpen() {
    if (this.#ws === null) return false;
    const openState = typeof this.#ws.OPEN === 'number' ? this.#ws.OPEN : 1;
    return this.#ws.readyState === openState;
  }

  /**
   * Register a server notification listener (`{ jsonrpc: '2.0', method, params }`).
   * @param {(notification: { method: string, params: unknown }) => void} listener
   * @returns {() => void} unsubscribe callback
   */
  onNotification(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('onNotification listener must be a function');
    }
    this.#notificationListeners.add(listener);
    return () => {
      this.#notificationListeners.delete(listener);
    };
  }

  /**
   * Open the ControlApi WebSocket connection.
   * Accepts optional `(url, token)` or `({ url, token })` overrides.
   */
  async connect(urlOrOpts, maybeToken) {
    if (typeof urlOrOpts === 'string') {
      this.#url = urlOrOpts;
      if (typeof maybeToken === 'string') {
        this.#token = maybeToken;
      }
    } else if (isPlainObject(urlOrOpts)) {
      if (typeof urlOrOpts.url === 'string') this.#url = urlOrOpts.url;
      if (typeof urlOrOpts.token === 'string') this.#token = urlOrOpts.token;
    }

    if (this.isOpen()) {
      return;
    }
    if (this.#connectPromise !== null) {
      return this.#connectPromise;
    }

    const url = assertNonEmptyString(this.#url, 'ControlRpcClient.url');
    const token = assertNonEmptyString(this.#token, 'ControlRpcClient.token');

    this.#connectPromise = new Promise((resolveConnect, rejectConnect) => {
      let ws;
      try {
        ws = this.#webSocketFactory(url, {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });
      } catch (err) {
        const msg = redactSensitiveText(
          err instanceof Error ? err.message : String(err),
          this.#secrets(),
        );
        rejectConnect(new Error(`Failed to create ControlApi WebSocket: ${msg}`));
        return;
      }

      this.#ws = ws;
      let settled = false;
      let lastErrorMsg = '';

      const failHandshake = (reason) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#cleanupSocket();
        const safeReason = redactSensitiveText(reason, this.#secrets());
        rejectConnect(new Error(`ControlApi WebSocket connection failed: ${safeReason}`));
      };

      const timer = setTimeout(() => {
        failHandshake(`handshake timed out after ${this.#connectTimeoutMs}ms`);
      }, Math.max(1, this.#connectTimeoutMs));

      let detachCalledEarly = false;
      const detach = attachWsHandlers(ws, {
        onOpen: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveConnect();
        },
        onMessage: (raw) => {
          void this.#handleIncomingMessage(raw);
        },
        onError: (ev) => {
          const msg =
            ev?.error?.message ||
            ev?.message ||
            (ev instanceof Error ? ev.message : '') ||
            'socket error';
          lastErrorMsg = msg;
          if (!settled) {
            detachCalledEarly = true;
            failHandshake(msg);
          }
        },
        onClose: (code, reason) => {
          const reasonStr =
            typeof reason === 'string'
              ? reason
              : Buffer.isBuffer(reason)
                ? reason.toString('utf8')
                : '';
          if (!settled) {
            const detail = lastErrorMsg || reasonStr || `closed before open (code ${String(code ?? 1006)})`;
            detachCalledEarly = true;
            failHandshake(detail);
            return;
          }
          this.#handleSocketClosed(code, reasonStr);
        },
      });

      if (detachCalledEarly) {
        try {
          detach();
        } catch {
          // Ignore cleanup errors on already-failed handshake.
        }
        return;
      }
      this.#detachWs = detach;
      const openState = typeof ws.OPEN === 'number' ? ws.OPEN : 1;
      if (ws.readyState === openState && !settled) {
        settled = true;
        clearTimeout(timer);
        resolveConnect();
      }
    }).finally(() => {
      this.#connectPromise = null;
    });

    return this.#connectPromise;
  }

  /**
   * Send a JSON-RPC 2.0 request and await its response.
   *
   * @param {string} method
   * @param {Record<string, unknown>} [params={}]
   * @param {number} [timeoutMs]
   */
  async call(method, params = {}, timeoutMs = this.#defaultTimeoutMs) {
    assertNonEmptyString(method, 'method');
    if (!this.isOpen() || this.#ws === null) {
      throw new Error(`ControlRpcClient is not connected (cannot call ${method})`);
    }

    const id = String(this.#nextId);
    this.#nextId += 1;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params: params ?? {},
    });

    const effectiveTimeout = Math.max(1, timeoutMs);
    return await new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rejectCall(new Error(`ControlApi RPC timed out after ${effectiveTimeout}ms: ${method}`));
      }, effectiveTimeout);

      this.#pending.set(id, {
        method,
        resolve: resolveCall,
        reject: rejectCall,
        timer,
      });

      try {
        this.#ws.send(payload);
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        const msg = redactSensitiveText(
          err instanceof Error ? err.message : String(err),
          this.#secrets(),
        );
        rejectCall(new Error(`ControlApi send failed for ${method}: ${msg}`));
      }
    });
  }

  /**
   * Close the WebSocket and reject any pending requests. Idempotent.
   */
  async close() {
    this.#rejectAllPending('ControlRpcClient closed');
    const ws = this.#ws;
    if (ws === null) {
      return;
    }

    const closedState = typeof ws.CLOSED === 'number' ? ws.CLOSED : 3;
    if (ws.readyState !== closedState) {
      await new Promise((resolveClose) => {
        let done = false;
        let removeCloseListener = () => {};
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          try {
            removeCloseListener();
          } catch {
            // Ignore listener cleanup errors.
          }
          resolveClose();
        };
        const timer = setTimeout(() => {
          try {
            if (typeof ws.terminate === 'function') ws.terminate();
          } catch {
            // Ignore termination errors.
          }
          finish();
        }, 1_000);

        if (typeof ws.addEventListener === 'function') {
          ws.addEventListener('close', finish, { once: true });
          removeCloseListener = () => ws.removeEventListener?.('close', finish);
        } else if (typeof ws.once === 'function') {
          ws.once('close', finish);
          removeCloseListener = () => {
            if (typeof ws.off === 'function') ws.off('close', finish);
            else if (typeof ws.removeListener === 'function') ws.removeListener('close', finish);
          };
        }

        try {
          ws.close();
        } catch {
          try {
            if (typeof ws.terminate === 'function') ws.terminate();
          } catch {
            // Ignore.
          }
          finish();
        }
      });
    }

    this.#cleanupSocket();
  }

  #secrets() {
    return collectSensitiveSecrets(this.#getSecrets());
  }

  async #handleIncomingMessage(raw) {
    let text;
    try {
      text = await decodeMessageData(raw);
    } catch {
      return;
    }

    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (msg === null || typeof msg !== 'object') {
      return;
    }

    if ('id' in msg && msg.id !== undefined && msg.id !== null) {
      const id = String(msg.id);
      const pending = this.#pending.get(id);
      if (pending === undefined) return;
      clearTimeout(pending.timer);
      this.#pending.delete(id);

      if (msg.error !== undefined && msg.error !== null) {
        const secrets = this.#secrets();
        const errObj = isPlainObject(msg.error) ? msg.error : { message: String(msg.error) };
        const rpcCode = typeof errObj.code === 'number' ? errObj.code : undefined;
        const data = isPlainObject(errObj.data) ? redactObject(errObj.data, secrets) : {};
        const wispCode = typeof data.code === 'string' ? data.code : undefined;
        const message = redactSensitiveText(
          typeof errObj.message === 'string' ? errObj.message : 'Unknown RPC error',
          secrets,
        );
        pending.reject(
          new ControlRpcError({
            method: pending.method,
            code: wispCode ?? rpcCode ?? 'RPC_ERROR',
            rpcCode,
            message,
            data,
          }),
        );
        return;
      }

      pending.resolve(msg.result);
      return;
    }

    if (typeof msg.method === 'string') {
      const secrets = this.#secrets();
      const notification = {
        method: msg.method,
        params: redactObject(msg.params ?? {}, secrets),
      };
      for (const listener of this.#notificationListeners) {
        try {
          listener(notification);
        } catch {
          // Listener isolation.
        }
      }
    }
  }

  #handleSocketClosed(code, reason) {
    this.#cleanupSocket();
    const detail = reason ? `${String(code)} (${reason})` : String(code ?? 'unknown');
    this.#rejectAllPending(`ControlApi WebSocket closed (${detail})`);
  }

  #cleanupSocket() {
    const ws = this.#ws;
    this.#ws = null;
    if (this.#detachWs !== null) {
      try {
        this.#detachWs();
      } catch {
        // Ignore cleanup errors.
      }
      this.#detachWs = null;
    }
    if (ws !== null) {
      const closedState = typeof ws.CLOSED === 'number' ? ws.CLOSED : 3;
      const closingState = typeof ws.CLOSING === 'number' ? ws.CLOSING : 2;
      if (ws.readyState !== closedState && ws.readyState !== closingState) {
        try {
          ws.close();
        } catch {
          // Ignore.
        }
      }
    }
  }

  #rejectAllPending(reason) {
    const safeReason = redactSensitiveText(reason, this.#secrets());
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      this.#pending.delete(id);
      pending.reject(new Error(`${safeReason} (while awaiting ${pending.method})`));
    }
  }
}

/**
 * High-level driver managing an isolated `wisp` kernel child process and its ControlApi lifecycle.
 */
export class KernelDriver {
  #options;
  #controlToken;
  #secrets = new Set();
  #child = null;
  #usedRealFork = false;
  #rpc = null;
  #bootInfo = null;
  #stdoutTail = '';
  #stderrTail = '';
  #snapshots = [];
  #pollingTimers = new Set();
  #notificationListeners = new Set();
  #rpcUnsubscribe = null;
  #stopping = false;
  #stopPromise = null;
  #detachChildWatchers = null;
  #detachStreamWatchers = null;

  /**
   * @param {object} [options={}]
   */
  constructor(options = {}) {
    this.#options = { ...options };
    this.#controlToken =
      typeof options.controlToken === 'string' && options.controlToken.trim() !== ''
        ? options.controlToken.trim()
        : randomBytes(32).toString('hex');

    this.#addSecret(this.#controlToken);
    if (Array.isArray(options.extraSecrets)) {
      for (const secret of options.extraSecrets) {
        this.#addSecret(secret);
      }
    }

    if (typeof options.onNotification === 'function') {
      this.#notificationListeners.add(options.onNotification);
    }
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return {
      running: this.isRunning(),
      connected: this.isConnected(),
      bootInfo: this.getBootInfo(),
      snapshotsCount: this.#snapshots.length,
    };
  }

  isRunning() {
    if (this.#options.controlUrl && !this.#stopping && this.#rpc?.isOpen()) {
      return true;
    }
    return (
      this.#child !== null &&
      this.#child.exitCode === null &&
      this.#child.signalCode === null &&
      !this.#stopping
    );
  }

  isConnected() {
    return this.#rpc !== null && this.#rpc.isOpen();
  }

  /**
   * Subscribe to server notifications emitted over ControlApi WebSocket.
   * @param {(notification: { method: string, params: unknown }) => void} listener
   */
  onNotification(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('onNotification listener must be a function');
    }
    this.#notificationListeners.add(listener);
    return () => {
      this.#notificationListeners.delete(listener);
    };
  }

  /**
   * Return all active secrets (controlToken + provider secrets + extraSecrets)
   * sorted longest-first for safe text/object redaction.
   * @returns {string[]}
   */
  getSecretRedactionList() {
    return collectSensitiveSecrets([...this.#secrets]);
  }

  /**
   * Return sanitized boot metadata (never contains tokens or secrets).
   */
  getBootInfo() {
    if (this.#bootInfo === null) return null;
    return { ...this.#bootInfo };
  }

  /**
   * Return bounded, secret-redacted stdout/stderr diagnostic tails from the child kernel.
   */
  getLogTails() {
    return {
      stdoutTail: this.#stdoutTail,
      stderrTail: this.#stderrTail,
    };
  }

  /**
   * Return a copy of collected redacted `control.snapshot` events.
   */
  getSnapshots() {
    return this.#snapshots.map((item) => structuredClone(item));
  }

  /**
   * Write `plugins.json` v2 (when spawning), fork `kernel-entry.js`, verify IPC readiness,
   * and open the authenticated ControlApi WebSocket connection.
   */
  async start() {
    if (this.#rpc !== null && this.#rpc.isOpen() && this.#bootInfo !== null) {
      return this.getBootInfo();
    }

    this.#stopping = false;
    this.#stopPromise = null;
    this.#stdoutTail = '';
    this.#stderrTail = '';

    try {
      if (typeof this.#options.controlUrl === 'string' && this.#options.controlUrl.trim() !== '') {
        const parsed = new URL(this.#options.controlUrl);
        const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'wss:' ? 443 : 80;
        const dataDir =
          typeof this.#options.dataDir === 'string' && this.#options.dataDir.trim() !== ''
            ? resolve(this.#options.dataDir)
            : null;
        if (dataDir !== null && this.#options.writePluginsConfig !== false) {
          await writePluginsConfigV2(dataDir, {
            pluginDir: this.#options.pluginDir,
            pluginConfig: this.#options.pluginConfig ?? {},
            allowVersionMismatch: this.#options.allowVersionMismatch ?? false,
          });
        }
        this.#bootInfo = {
          address: this.#options.controlUrl,
          port,
          pid: null,
          bootId: this.#options.bootId ?? 'external-control',
          dataDir,
          halted: false,
          testMode: this.#options.testMode === true,
          pluginStatus: 'ready',
          pluginError: null,
        };
      } else {
        const absDataDir = resolve(assertNonEmptyString(this.#options.dataDir, 'options.dataDir'));
        if (this.#options.writePluginsConfig !== false) {
          await writePluginsConfigV2(absDataDir, {
            pluginDir: this.#options.pluginDir,
            pluginConfig: this.#options.pluginConfig ?? {},
            allowVersionMismatch: this.#options.allowVersionMismatch ?? false,
          });
        }

        const entryPath =
          typeof this.#options.wispDistEntry === 'string' && this.#options.wispDistEntry.trim() !== ''
            ? resolve(this.#options.wispDistEntry)
            : resolveDefaultWispDistEntry(this.#options.pluginDir);

        const env = this.#buildChildEnv(absDataDir);
        const useCustomFork = typeof this.#options.forkImpl === 'function';
        const forkFn = useCustomFork ? this.#options.forkImpl : fork;
        this.#usedRealFork = !useCustomFork;

        const child = forkFn(entryPath, [], {
          execArgv: [],
          env,
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          windowsHide: true,
        });
        this.#child = child;
        this.#attachChildStreams(child);

        const ready = await this.#awaitChildReady(
          child,
          this.#options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS,
        );

        if (ready.pluginStatus !== 'ready') {
          const detail = redactSensitiveText(
            String(ready.pluginError ?? 'unknown plugin load error'),
            this.getSecretRedactionList(),
          );
          throw new Error(
            `Kernel pluginStatus is '${String(ready.pluginStatus)}' (expected 'ready'): ${detail}`,
          );
        }

        this.#bootInfo = {
          address: ready.address,
          port: ready.port,
          pid: ready.pid ?? child.pid ?? null,
          bootId: ready.bootId ?? null,
          dataDir: ready.dataDir ?? absDataDir,
          halted: Boolean(ready.halted),
          testMode: Boolean(ready.testMode),
          pluginStatus: ready.pluginStatus,
          pluginError: ready.pluginError ?? null,
        };

        this.#attachUnexpectedExitWatcher(child);
      }

      const rpc = new ControlRpcClient({
        url: this.#bootInfo.address,
        token: this.#controlToken,
        connectTimeoutMs: this.#options.wsConnectTimeoutMs ?? DEFAULT_WS_CONNECT_TIMEOUT_MS,
        defaultTimeoutMs: this.#options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
        webSocketFactory: this.#options.webSocketFactory,
        getSecrets: () => this.getSecretRedactionList(),
      });
      this.#rpcUnsubscribe = rpc.onNotification((notif) => {
        for (const listener of this.#notificationListeners) {
          try {
            listener(notif);
          } catch {
            // Isolate listener failures.
          }
        }
      });
      this.#rpc = rpc;

      await rpc.connect();
      return this.getBootInfo();
    } catch (err) {
      await this.stop({ graceMs: 2_000 }).catch(() => {});
      throw err;
    }
  }

  /**
   * Gracefully stop the kernel via `kernel.stop`, wait for exit up to `graceMs`,
   * fall back to tree-kill (`taskkill /T /F` on win32 or SIGTERM/SIGKILL),
   * and clean up WebSocket + polling timers. Idempotent.
   */
  async stop({ graceMs = this.#options.graceMs ?? DEFAULT_STOP_GRACE_MS } = {}) {
    if (this.#stopPromise !== null) {
      return this.#stopPromise;
    }
    this.#stopPromise = this.#doStop(graceMs);
    return this.#stopPromise;
  }

  /**
   * Immediately force-terminate the running kernel child process tree if still alive.
   * Safe to invoke even while `stop()` is awaiting graceful shutdown (e.g. double SIGINT).
   */
  async forceKill() {
    this.#stopping = true;
    this.stopPolling();
    const child = this.#child;
    if (child !== null && child.exitCode === null && child.signalCode === null) {
      await treeKillChild(child, this.#usedRealFork);
      return true;
    }
    return false;
  }

  async #doStop(graceMs) {
    this.#stopping = true;
    this.stopPolling();

    const child = this.#child;
    const rpc = this.#rpc;
    let forcedKill = false;
    let exitCode = child?.exitCode ?? null;
    let signal = child?.signalCode ?? null;

    if (child !== null && child.exitCode === null && child.signalCode === null) {
      const canSendStop = rpc !== null && rpc.isOpen();
      const waitBudget = canSendStop ? Math.max(100, graceMs) : Math.min(Math.max(50, graceMs), 250);
      const exitPromise = waitForChildExit(child, waitBudget);
      if (canSendStop) {
        await rpc.call('kernel.stop', {}, Math.min(Math.max(100, graceMs), 3_000)).catch(() => null);
      }
      const exitedGracefully = await exitPromise;
      if (!exitedGracefully) {
        forcedKill = true;
        await treeKillChild(child, this.#usedRealFork);
      }
      exitCode = child.exitCode ?? null;
      signal = child.signalCode ?? null;
    } else if (rpc !== null && rpc.isOpen()) {
      await rpc.call('kernel.stop', {}, Math.min(Math.max(100, graceMs), 3_000)).catch(() => null);
    }

    if (this.#detachChildWatchers !== null) {
      try {
        this.#detachChildWatchers();
      } catch {
        // Ignore.
      }
      this.#detachChildWatchers = null;
    }

    if (this.#detachStreamWatchers !== null) {
      try {
        this.#detachStreamWatchers();
      } catch {
        // Ignore.
      }
      this.#detachStreamWatchers = null;
    }

    if (this.#rpcUnsubscribe !== null) {
      try {
        this.#rpcUnsubscribe();
      } catch {
        // Ignore.
      }
      this.#rpcUnsubscribe = null;
    }

    if (rpc !== null) {
      await rpc.close().catch(() => {});
      this.#rpc = null;
    }

    this.#child = null;

    return {
      stopped: true,
      forcedKill,
      exitCode,
      signal,
    };
  }

  /**
   * Invoke an arbitrary ControlApi RPC method directly.
   */
  async call(method, params = {}, timeoutMs) {
    return this.#requireRpc().call(method, params, timeoutMs);
  }

  /**
   * Call `kernel.diagnostics.set` with strictly `{ captureReasoning }`.
   *
   * @param {boolean | { captureReasoning?: boolean }} [opts={ captureReasoning: true }]
   */
  async configureDiagnostics(opts = { captureReasoning: true }) {
    let captureReasoning = true;
    if (typeof opts === 'boolean') {
      captureReasoning = opts;
    } else if (isPlainObject(opts)) {
      for (const key of Object.keys(opts)) {
        if (key !== 'captureReasoning') {
          throw new Error(`configureDiagnostics only permits 'captureReasoning', got '${key}'`);
        }
      }
      if (opts.captureReasoning !== undefined) {
        if (typeof opts.captureReasoning !== 'boolean') {
          throw new Error('configureDiagnostics captureReasoning must be a boolean');
        }
        captureReasoning = opts.captureReasoning;
      }
    } else if (opts !== undefined) {
      throw new Error('configureDiagnostics opts must be boolean or plain object');
    }

    return await this.#requireRpc().call('kernel.diagnostics.set', {
      captureReasoning,
    });
  }

  /**
   * Create a provider (`provider.create`) and optionally configure/update its secret (`secret.set`).
   */
  async setupProvider(opts = {}) {
    if (!isPlainObject(opts)) {
      throw new Error('setupProvider requires an options object');
    }

    const secretValue =
      typeof opts.secretValue === 'string'
        ? opts.secretValue
        : typeof opts.apiKey === 'string'
          ? opts.apiKey
          : isPlainObject(opts.secret) && typeof opts.secret.value === 'string'
            ? opts.secret.value
            : undefined;

    if (secretValue !== undefined && secretValue !== '') {
      this.#addSecret(secretValue);
    }

    if (opts.providerId && opts.expectedVersion !== undefined) {
      if (!secretValue) {
        throw new Error('setupProvider with providerId and expectedVersion requires secretValue');
      }
      const res = await this.setProviderSecret({
        providerId: opts.providerId,
        expectedVersion: opts.expectedVersion,
        secretValue,
      });
      const provider = res?.provider ?? res;
      return {
        id: provider?.id ?? opts.providerId,
        version: provider?.version ?? opts.expectedVersion,
        provider,
      };
    }

    const displayName = assertNonEmptyString(
      opts.displayName ?? 'eval-provider',
      'setupProvider.displayName',
    );
    const baseUrl = assertNonEmptyString(opts.baseUrl, 'setupProvider.baseUrl');
    const protocol = opts.protocol ?? 'openai-compatible';
    if (!ALLOWED_PROTOCOLS.has(protocol)) {
      throw new Error(
        `setupProvider.protocol must be one of ${[...ALLOWED_PROTOCOLS].join(', ')}; got ${String(protocol)}`,
      );
    }

    const payload = {
      displayName,
      baseUrl,
      protocol,
      ...(opts.modelsPath ? { modelsPath: assertNonEmptyString(opts.modelsPath, 'modelsPath') } : {}),
      ...(opts.preset !== undefined ? { preset: opts.preset } : {}),
      ...(secretValue && !opts.separateSecretSet
        ? { secret: { value: secretValue, acknowledgePlaintext: true } }
        : {}),
    };

    const created = await this.#requireRpc().call('provider.create', payload);
    let provider = created?.provider ?? created;
    if (!provider || typeof provider.id !== 'string') {
      throw new Error('provider.create returned unexpected payload without provider.id');
    }

    if (opts.separateSecretSet && secretValue) {
      const secretRes = await this.setProviderSecret({
        providerId: provider.id,
        expectedVersion: provider.version ?? 1,
        secretValue,
      });
      provider = secretRes?.provider ?? provider;
    }

    return {
      id: provider.id,
      version: provider.version,
      provider,
    };
  }

  /**
   * Update a provider's secret via `secret.set`.
   */
  async setProviderSecret({ providerId, expectedVersion, secretValue }) {
    const id = assertNonEmptyString(providerId, 'providerId');
    const secret = assertNonEmptyString(secretValue, 'secretValue');
    if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion)) {
      throw new Error('setProviderSecret expectedVersion must be a safe integer');
    }
    this.#addSecret(secret);
    return await this.#requireRpc().call('secret.set', {
      providerId: id,
      expectedVersion,
      secret: {
        value: secret,
        acknowledgePlaintext: true,
      },
    });
  }

  /**
   * Register a kernel entity via `entity.create`.
   */
  async createEntity(opts = {}) {
    if (!isPlainObject(opts)) {
      throw new Error('createEntity requires an options object');
    }

    const displayName = assertNonEmptyString(opts.displayName, 'createEntity.displayName');
    const rawPersona = opts.persona ?? {};
    if (!isPlainObject(rawPersona)) {
      throw new Error('createEntity.persona must be a plain object');
    }

    const persona = {
      identity:
        typeof rawPersona.identity === 'string' && rawPersona.identity !== ''
          ? rawPersona.identity
          : DEFAULT_ENTITY_PERSONA.identity,
      conduct:
        typeof rawPersona.conduct === 'string' && rawPersona.conduct !== ''
          ? rawPersona.conduct
          : DEFAULT_ENTITY_PERSONA.conduct,
      speechStyle:
        typeof rawPersona.speechStyle === 'string' && rawPersona.speechStyle !== ''
          ? rawPersona.speechStyle
          : DEFAULT_ENTITY_PERSONA.speechStyle,
      ...(rawPersona.relationships !== undefined
        ? { relationships: String(rawPersona.relationships) }
        : {}),
    };

    let model = opts.model;
    if (model === undefined && (opts.providerId !== undefined || opts.modelId !== undefined)) {
      model = {
        ...(opts.providerId !== undefined ? { providerId: opts.providerId } : {}),
        ...(opts.modelId !== undefined ? { modelId: opts.modelId } : {}),
        ...(opts.modelParams !== undefined ? { params: opts.modelParams } : {}),
      };
    }

    const payload = {
      displayName,
      persona,
      ...(model !== undefined ? { model } : {}),
      ...(opts.world !== undefined ? { world: opts.world } : {}),
      ...(opts.flags !== undefined ? { flags: opts.flags } : {}),
    };

    const res = await this.#requireRpc().call('entity.create', payload);
    if (isPlainObject(res) && res.id === undefined && typeof res.entityId === 'string') {
      return { ...res, id: res.entityId };
    }
    return res;
  }

  /**
   * Join a Minecraft world via `play.join` enforcing strict `MC_ADDRESS_SCHEMA`
   * and `MC_IDENTITY_SCHEMA` (`additionalProperties: false`, `MC_PLAYER_NAME_RE`).
   */
  async joinWorld(opts = {}) {
    if (!isPlainObject(opts)) {
      throw new Error('joinWorld requires an options object');
    }

    const entityId = assertNonEmptyString(opts.entityId, 'joinWorld.entityId');
    const pluginId = assertNonEmptyString(
      opts.pluginId ?? 'wisp-plugin-minecraft',
      'joinWorld.pluginId',
    );

    const rawAddress = opts.address ?? {};
    if (!isPlainObject(rawAddress)) {
      throw new Error('joinWorld.address must be a plain object');
    }
    const host = assertNonEmptyString(rawAddress.host ?? opts.host, 'joinWorld.host');
    const port = rawAddress.port ?? opts.port ?? 25565;
    if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new Error(`joinWorld.port must be an integer in [1, 65535], got ${String(port)}`);
    }
    const versionRaw = rawAddress.version ?? opts.version;
    const version =
      typeof versionRaw === 'string' && versionRaw.trim() !== '' ? versionRaw.trim() : undefined;
    const offlineMode = rawAddress.offlineMode ?? opts.offlineMode ?? true;
    if (typeof offlineMode !== 'boolean') {
      throw new Error('joinWorld.offlineMode must be a boolean');
    }

    const rawIdentity = opts.identity ?? {};
    if (!isPlainObject(rawIdentity)) {
      throw new Error('joinWorld.identity must be a plain object');
    }
    const username = rawIdentity.username ?? opts.username;
    if (typeof username !== 'string' || !MC_PLAYER_NAME_RE.test(username)) {
      throw new Error(
        `joinWorld.username must match ${MC_PLAYER_NAME_RE.source}, got ${String(username)}`,
      );
    }

    const payload = {
      entityId,
      pluginId,
      address: {
        host,
        port,
        ...(version !== undefined ? { version } : {}),
        offlineMode,
      },
      identity: {
        username,
      },
      ...(opts.replaceCurrent !== undefined
        ? { replaceCurrent: Boolean(opts.replaceCurrent) }
        : {}),
    };

    const res = await this.#requireRpc().call('play.join', payload);
    if (res && res.ok === false && opts.throwOnReject !== false) {
      const detail = JSON.stringify(redactObject(res.detail ?? {}, this.getSecretRedactionList()));
      throw new Error(`play.join rejected (${String(res.reason ?? 'unknown')}): ${detail}`);
    }
    return res;
  }

  /**
   * Leave the active game world via `play.leave`.
   */
  async leaveWorld(entityIdOrOpts, maybeReason = 'eval-complete', maybeOpts = {}) {
    let entityId;
    let reason = maybeReason;
    let timeoutMs;
    if (typeof entityIdOrOpts === 'string') {
      entityId = assertNonEmptyString(entityIdOrOpts, 'leaveWorld.entityId');
      timeoutMs = maybeOpts?.timeoutMs;
    } else if (isPlainObject(entityIdOrOpts)) {
      entityId = assertNonEmptyString(entityIdOrOpts.entityId, 'leaveWorld.entityId');
      if (entityIdOrOpts.reason !== undefined) {
        reason = entityIdOrOpts.reason;
      }
      timeoutMs = entityIdOrOpts.timeoutMs;
    } else {
      throw new Error('leaveWorld requires entityId string or options object');
    }

    const normalizedReason =
      typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : 'eval-complete';

    return await this.#requireRpc().call(
      'play.leave',
      {
        entityId,
        reason: normalizedReason,
      },
      timeoutMs,
    );
  }

  /**
   * Send a user message / goal prompt via `user.send` (<= 4096 Unicode code points).
   */
  async sendUserMessage(entityIdOrOpts, maybeText, maybeOpts = {}) {
    let entityId;
    let text;
    let timeoutMs;

    if (typeof entityIdOrOpts === 'string') {
      entityId = assertNonEmptyString(entityIdOrOpts, 'sendUserMessage.entityId');
      text = maybeText;
      timeoutMs = maybeOpts?.timeoutMs;
    } else if (isPlainObject(entityIdOrOpts)) {
      entityId = assertNonEmptyString(entityIdOrOpts.entityId, 'sendUserMessage.entityId');
      text = entityIdOrOpts.text;
      timeoutMs = entityIdOrOpts.timeoutMs;
    } else {
      throw new Error('sendUserMessage requires (entityId, text) or options object');
    }

    if (typeof text !== 'string' || text.trim() === '') {
      throw new Error('sendUserMessage requires a non-empty string text');
    }
    const cpCount = [...text].length;
    if (cpCount > MAX_USER_TEXT_CODEPOINTS) {
      throw new Error(
        `sendUserMessage text exceeds ${MAX_USER_TEXT_CODEPOINTS} code points (got ${cpCount})`,
      );
    }

    const effectiveTimeout = timeoutMs ?? this.#options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    return await this.#requireRpc().call('user.send', { entityId, text }, effectiveTimeout);
  }

  /**
   * Query `play.state.get` (and optionally metrics/quota/notes), recording a redacted snapshot.
   */
  async pollState(entityIdOrOpts, maybeOpts = {}) {
    let entityId;
    let opts;
    if (typeof entityIdOrOpts === 'string') {
      entityId = assertNonEmptyString(entityIdOrOpts, 'pollState.entityId');
      opts = isPlainObject(maybeOpts) ? maybeOpts : {};
    } else if (isPlainObject(entityIdOrOpts)) {
      entityId = assertNonEmptyString(entityIdOrOpts.entityId, 'pollState.entityId');
      opts = entityIdOrOpts;
    } else {
      throw new Error('pollState requires entityId string or options object');
    }

    const rawState = await this.#requireRpc().call('play.state.get', { entityId });
    const state = redactObject(rawState, this.getSecretRedactionList());

    if (opts.recordSnapshot !== false) {
      this.#pushSnapshot({
        kind: 'play.state',
        entityId,
        data: state,
      });
    }

    const extras = {};
    if (opts.includeMetrics === true) {
      extras.metrics = await this.getMetrics({ recordSnapshot: opts.recordSnapshot });
    }
    if (opts.includeQuota === true) {
      extras.quota = await this.inspectQuota({
        entityId,
        recordSnapshot: opts.recordSnapshot,
      });
    }
    if (opts.includeNotes === true) {
      extras.notes = await this.listNotes({
        entityId,
        saveKey: opts.saveKey,
        worldKey: opts.worldKey,
        recordSnapshot: opts.recordSnapshot,
      });
    }

    if (Object.keys(extras).length === 0) {
      return state;
    }
    return {
      ...(isPlainObject(state) ? state : { state }),
      ...extras,
    };
  }

  /**
   * Fetch `kernel.metrics` and record a redacted snapshot.
   */
  async getMetrics(opts = {}) {
    const raw = await this.#requireRpc().call('kernel.metrics', {});
    const metrics = redactObject(raw, this.getSecretRedactionList());
    if (opts.recordSnapshot !== false) {
      this.#pushSnapshot({
        kind: 'kernel.metrics',
        entityId: null,
        data: metrics,
      });
    }
    return metrics;
  }

  /**
   * Fetch `quota.inspect` and record a redacted snapshot.
   */
  async inspectQuota({ entityId, taskType, providerId, recordSnapshot = true } = {}) {
    const params = {
      ...(entityId ? { entityId: assertNonEmptyString(entityId, 'entityId') } : {}),
      ...(taskType ? { taskType: assertNonEmptyString(taskType, 'taskType') } : {}),
      ...(providerId ? { providerId: assertNonEmptyString(providerId, 'providerId') } : {}),
    };
    const raw = await this.#requireRpc().call('quota.inspect', params);
    const quota = redactObject(raw, this.getSecretRedactionList());
    if (recordSnapshot !== false) {
      this.#pushSnapshot({
        kind: 'quota.inspect',
        entityId: params.entityId ?? null,
        data: quota,
      });
    }
    return quota;
  }

  /**
   * Fetch `play.notes.list`. Must supply BOTH `saveKey` and `worldKey` or neither.
   */
  async listNotes(entityIdOrOpts, maybeOpts = {}) {
    let entityId;
    let opts;
    if (typeof entityIdOrOpts === 'string') {
      entityId = assertNonEmptyString(entityIdOrOpts, 'listNotes.entityId');
      opts = isPlainObject(maybeOpts) ? maybeOpts : {};
    } else if (isPlainObject(entityIdOrOpts)) {
      entityId = assertNonEmptyString(entityIdOrOpts.entityId, 'listNotes.entityId');
      opts = entityIdOrOpts;
    } else {
      throw new Error('listNotes requires entityId string or options object');
    }

    const hasSaveKey = opts.saveKey !== undefined && opts.saveKey !== null;
    const hasWorldKey = opts.worldKey !== undefined && opts.worldKey !== null;
    if (hasSaveKey !== hasWorldKey) {
      throw new Error('play.notes.list requires both saveKey and worldKey, or neither');
    }

    const params = {
      entityId,
      ...(hasSaveKey && hasWorldKey
        ? {
            saveKey: assertNonEmptyString(opts.saveKey, 'listNotes.saveKey'),
            worldKey: assertNonEmptyString(opts.worldKey, 'listNotes.worldKey'),
          }
        : {}),
    };

    const raw = await this.#requireRpc().call('play.notes.list', params, opts.timeoutMs);
    const notes = redactObject(raw, this.getSecretRedactionList());
    if (opts.recordSnapshot !== false) {
      this.#pushSnapshot({
        kind: 'play.notes',
        entityId,
        data: notes,
      });
    }
    return notes;
  }

  /**
   * Start periodic read-only polling across entities/metrics/quota.
   * All created timers are automatically cleared by `stopPolling()` and `stop()`.
   */
  startPolling({
    entityIds = [],
    intervalMs = 3_000,
    includeMetrics = true,
    includeQuota = true,
    includeNotes = false,
    onSnapshot,
    onError,
  } = {}) {
    const ids = Array.isArray(entityIds)
      ? entityIds.filter((id) => typeof id === 'string' && id.trim() !== '')
      : [];
    const period = Math.max(250, Number(intervalMs) || 3_000);
    let inFlight = false;

    const timer = setInterval(() => {
      if (this.#stopping || !this.isConnected() || inFlight) return;
      inFlight = true;
      void (async () => {
        try {
          const results = [];
          for (const entityId of ids) {
            if (this.#stopping || !this.isConnected()) break;
            results.push(await this.pollState(entityId));
            if (includeNotes && !this.#stopping && this.isConnected()) {
              results.push(await this.listNotes(entityId));
            }
          }
          if (includeMetrics && !this.#stopping && this.isConnected()) {
            results.push(await this.getMetrics());
          }
          if (includeQuota && !this.#stopping && this.isConnected()) {
            results.push(await this.inspectQuota());
          }
          if (typeof onSnapshot === 'function') {
            onSnapshot(results);
          }
        } catch (err) {
          if (typeof onError === 'function' && !this.#stopping) {
            onError(err);
          }
        } finally {
          inFlight = false;
        }
      })();
    }, period);

    timer.unref?.();
    this.#pollingTimers.add(timer);
    return () => {
      clearInterval(timer);
      this.#pollingTimers.delete(timer);
    };
  }

  /**
   * Stop all polling timers registered through `startPolling()`.
   */
  stopPolling() {
    for (const timer of this.#pollingTimers) {
      clearInterval(timer);
      clearTimeout(timer);
    }
    this.#pollingTimers.clear();
  }

  #addSecret(secret) {
    if (typeof secret !== 'string') return;
    const trimmed = secret.trim();
    if (trimmed.length >= 4 && trimmed !== '[REDACTED]') {
      this.#secrets.add(trimmed);
    }
  }

  #requireRpc() {
    if (this.#rpc === null || !this.#rpc.isOpen()) {
      throw new Error('KernelDriver ControlApi connection is not open');
    }
    return this.#rpc;
  }

  #pushSnapshot({ kind, entityId, data }) {
    if (this.#snapshots.length >= MAX_SNAPSHOTS) {
      this.#snapshots.shift();
    }
    this.#snapshots.push({
      tsMs: Date.now(),
      type: 'control.snapshot',
      source: 'kernel-driver',
      entityId: entityId ?? null,
      payload: redactObject(
        {
          kind,
          ...(isPlainObject(data) ? data : { value: data }),
        },
        this.getSecretRedactionList(),
      ),
    });
  }

  #buildChildEnv(absDataDir) {
    const allowedEnvKeys = new Set([
      'PATH',
      'Path',
      'PATHEXT',
      'SYSTEMROOT',
      'SystemRoot',
      'COMSPEC',
      'ComSpec',
      'WINDIR',
      'windir',
      'OS',
      'NUMBER_OF_PROCESSORS',
      'PROCESSOR_ARCHITECTURE',
      'TEMP',
      'TMP',
      'TMPDIR',
      'HOME',
      'HOMEPATH',
      'HOMEDRIVE',
      'USERPROFILE',
      'APPDATA',
      'LOCALAPPDATA',
      'LANG',
      'TZ',
      'NODE_EXTRA_CA_CERTS',
      'SSL_CERT_FILE',
      'SSL_CERT_DIR',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'NO_PROXY',
      'ALL_PROXY',
      'http_proxy',
      'https_proxy',
      'no_proxy',
      'all_proxy',
    ]);
    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (allowedEnvKeys.has(key) || /^LC_/i.test(key)) {
        env[key] = value;
      }
    }

    if (isPlainObject(this.#options.extraEnv)) {
      for (const [key, value] of Object.entries(this.#options.extraEnv)) {
        if (value !== undefined && value !== null) {
          env[key] = String(value);
        }
      }
    }

    env.WISP_DATA_DIR = absDataDir;
    env.WISP_CONTROL_TOKEN = this.#controlToken;

    if (typeof this.#options.limitsFile === 'string' && this.#options.limitsFile.trim() !== '') {
      env.WISP_LIMITS_FILE = resolve(this.#options.limitsFile);
    }

    if (this.#options.useHttpGateway === true) {
      env.WISP_HTTP_GATEWAY = '1';
      if (this.#options.stubMode !== undefined) {
        if (!ALLOWED_STUB_MODES.has(this.#options.stubMode)) {
          throw new Error(`Invalid stubMode: ${String(this.#options.stubMode)}`);
        }
        env.WISP_STUB_MODE = this.#options.stubMode;
      }
    } else {
      delete env.WISP_HTTP_GATEWAY;
      const stubMode = this.#options.stubMode ?? 'respond';
      if (!ALLOWED_STUB_MODES.has(stubMode)) {
        throw new Error(`Invalid stubMode: ${String(stubMode)}`);
      }
      env.WISP_STUB_MODE = stubMode;
    }

    if (this.#options.testMode === true) {
      env.WISP_TEST_MODE = '1';
    } else if (this.#options.testMode === false) {
      env.WISP_TEST_MODE = '0';
    }

    return env;
  }

  #attachChildStreams(child) {
    const cleanups = [];
    const onStdout = (chunk) => {
      const text = String(chunk);
      this.#stdoutTail = appendTail(this.#stdoutTail, text, this.getSecretRedactionList());
      if (typeof this.#options.onStdout === 'function') {
        this.#options.onStdout(redactSensitiveText(text, this.getSecretRedactionList()));
      }
    };
    const onStderr = (chunk) => {
      const text = String(chunk);
      this.#stderrTail = appendTail(this.#stderrTail, text, this.getSecretRedactionList());
      if (typeof this.#options.onStderr === 'function') {
        this.#options.onStderr(redactSensitiveText(text, this.getSecretRedactionList()));
      }
    };
    if (child.stdout) {
      child.stdout.on('data', onStdout);
      cleanups.push(() => child.stdout?.off?.('data', onStdout) ?? child.stdout?.removeListener?.('data', onStdout));
    }
    if (child.stderr) {
      child.stderr.on('data', onStderr);
      cleanups.push(() => child.stderr?.off?.('data', onStderr) ?? child.stderr?.removeListener?.('data', onStderr));
    }
    this.#detachStreamWatchers = () => {
      while (cleanups.length > 0) {
        const fn = cleanups.pop();
        try {
          fn();
        } catch {
          // Ignore.
        }
      }
    };
  }

  #awaitChildReady(child, timeoutMs) {
    return new Promise((resolveReady, rejectReady) => {
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        if (typeof child.off === 'function') {
          child.off('message', onMessage);
          child.off('exit', onExit);
          child.off('error', onError);
        } else if (typeof child.removeListener === 'function') {
          child.removeListener('message', onMessage);
          child.removeListener('exit', onExit);
          child.removeListener('error', onError);
        }
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectReady(err);
      };

      const succeed = (msg) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveReady(msg);
      };

      const timer = setTimeout(() => {
        const tail = this.#stderrTail || this.#stdoutTail;
        fail(
          new Error(
            `Kernel child did not report ready within ${timeoutMs}ms` +
              (tail ? `; log tail: ${tail.slice(-1024)}` : ''),
          ),
        );
      }, Math.max(1, timeoutMs));

      const onMessage = (msg) => {
        if (msg === null || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          if (typeof msg.address !== 'string' || msg.address === '') {
            fail(new Error('Kernel ready IPC message missing valid address'));
            return;
          }
          succeed(msg);
          return;
        }
        if (msg.type === 'failed') {
          const safeMessage = redactSensitiveText(
            String(msg.message ?? 'unknown failure'),
            this.getSecretRedactionList(),
          );
          const lockDetail = msg.lockPath ? ` lockPath=${String(msg.lockPath)}` : '';
          const pidDetail = msg.pid !== null && msg.pid !== undefined ? ` holderPid=${String(msg.pid)}` : '';
          fail(
            new Error(
              `Kernel startup failed [${String(msg.code ?? 'UNKNOWN')}]: ${safeMessage}${lockDetail}${pidDetail}`,
            ),
          );
        }
      };

      const onExit = (code, signal) => {
        const tail = this.#stderrTail || this.#stdoutTail;
        fail(
          new Error(
            `Kernel exited before ready (code=${String(code)}, signal=${String(signal)})` +
              (tail ? `; log tail: ${tail.slice(-1024)}` : ''),
          ),
        );
      };

      const onError = (err) => {
        const msg = redactSensitiveText(
          err instanceof Error ? err.message : String(err),
          this.getSecretRedactionList(),
        );
        fail(new Error(`Kernel child process error: ${msg}`));
      };

      child.on('message', onMessage);
      child.on('exit', onExit);
      child.on('error', onError);
    });
  }

  #attachUnexpectedExitWatcher(child) {
    const onExit = (code, signal) => {
      if (this.#stopping) return;
      this.stopPolling();
      if (typeof this.#options.onUnexpectedExit === 'function') {
        try {
          this.#options.onUnexpectedExit({
            code,
            signal,
            stderrTail: this.#stderrTail,
            stdoutTail: this.#stdoutTail,
          });
        } catch {
          // Ignore callback error.
        }
      }
    };
    child.on('exit', onExit);
    this.#detachChildWatchers = () => {
      if (typeof child.off === 'function') {
        child.off('exit', onExit);
      } else if (typeof child.removeListener === 'function') {
        child.removeListener('exit', onExit);
      }
    };
  }
}

/**
 * Factory helper for constructing a `KernelDriver`.
 * @param {object} [options={}]
 * @returns {KernelDriver}
 */
export function createKernelDriver(options = {}) {
  return new KernelDriver(options);
}
