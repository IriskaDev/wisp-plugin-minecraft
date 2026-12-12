/**
 * 行动脚本 Worker 引导器（运行在独立 `node:worker_threads` Worker 线程内）。
 *
 * 隔离设计（双层纵深防御）：
 *   1. 外层：独立 OS 线程（`node:worker_threads`），主线程随时可 `worker.terminate()` 实现 <20ms 硬中断；
 *   2. 内层：独立 `vm.Context`（`Object.create(null)` + `codeGeneration: { strings: false, wasm: false }`），
 *      并屏蔽 VM 内建的 `SharedArrayBuffer` / `Atomics` / `WebAssembly`；
 *   3. 零宿主对象跨越边界：所有 `api.sense.*` / `api.actions.*` / `api.sleep` / `api.log` / `api.aborted`
 *      均在 VM 域内构造，仅通过私有闭包传递原始字符串/布尔值，彻底阻断借助宿主原型链获取宿主 `Function` 的逃逸路径。
 */

import vm from 'node:vm';
import { isMainThread, workerData } from 'node:worker_threads';
import type {
  BehaviorMeta,
  BehaviorParamSpec,
  BehaviorParamType,
  BridgeNamespace,
  Json,
  MainToWorkerMessage,
  ValidationDiagnostic,
  WorkerInitData,
  WorkerToMainMessage,
} from './types.js';
import {
  ACTION_METHODS,
  BEHAVIOR_IDENTIFIER_RE,
  SENSE_METHODS,
} from './types.js';
import { scanJsSource } from './static-validator.js';

const VALID_PARAM_TYPES = new Set<BehaviorParamType>([
  'string',
  'number',
  'boolean',
  'object',
  'array',
]);

const MAX_LOG_MESSAGE_LENGTH = 1024;
const MAX_SLEEP_MS = 60_000;

function formatUnknownError(err: unknown, preferStack = false): string {
  try {
    if (err instanceof Error) {
      return preferStack ? (err.stack ?? err.message) : err.message;
    }
    if (err !== null && typeof err === 'object') {
      if (preferStack) {
        const rawStack = Reflect.get(err, 'stack');
        if (typeof rawStack === 'string') return rawStack;
      }
      const rawMsg = Reflect.get(err, 'message');
      if (rawMsg !== undefined) return String(rawMsg);
    }
    return String(err);
  } catch {
    return 'Unreadable error object';
  }
}

export type ParsedModuleExportsResult =
  | {
      readonly ok: true;
      readonly bodyCode: string;
      readonly exportsMap: ReadonlyMap<string, string>;
    }
  | { readonly ok: false; readonly diagnostics: readonly ValidationDiagnostic[] };

export type ExportTransformResult =
  | { readonly ok: true; readonly wrappedCode: string }
  | { readonly ok: false; readonly diagnostics: readonly ValidationDiagnostic[] };

function isIdentChar(ch: string): boolean {
  const cc = ch.charCodeAt(0);
  return (
    (cc >= 65 && cc <= 90) ||
    (cc >= 97 && cc <= 122) ||
    (cc >= 48 && cc <= 57) ||
    cc === 95 ||
    cc === 36
  );
}

function skipWs(text: string, start: number): number {
  let i = start;
  while (i < text.length && /\s/.test(text[i]!)) {
    i += 1;
  }
  return i;
}

function readIdent(text: string, start: number): { readonly ident: string; readonly end: number } | null {
  if (start >= text.length) return null;
  const first = text[start]!;
  if (!/[A-Za-z_$]/.test(first)) return null;
  let end = start + 1;
  while (end < text.length && isIdentChar(text[end]!)) {
    end += 1;
  }
  return { ident: text.slice(start, end), end };
}

function offsetToLine(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

function eraseRangePreservingNewlines(chars: string[], start: number, end: number): void {
  for (let i = start; i < end && i < chars.length; i += 1) {
    if (chars[i] !== '\n' && chars[i] !== '\r') {
      chars[i] = ' ';
    }
  }
}

/**
 * 剥离行为脚本顶层 ESM `export` 声明并提取导出符号映射，不强制限定 `meta`/`run`。
 */
export function parseModuleExports(source: string): ParsedModuleExportsResult {
  const scanned = scanJsSource(source);
  const { masked, depths, codeFlags } = scanned;
  const outChars = source.split('');
  const exportsMap = new Map<string, string>();
  const diagnostics: ValidationDiagnostic[] = [];

  const exportRe = /\bexport\b/g;
  let match: RegExpExecArray | null;

  while ((match = exportRe.exec(masked)) !== null) {
    const idx = match.index;
    if (codeFlags[idx] !== 1) continue;

    // 跳过属性访问（如 obj.export）
    let prev = idx - 1;
    while (prev >= 0 && /\s/.test(masked[prev]!)) prev -= 1;
    if (prev >= 0 && masked[prev] === '.') continue;

    if (depths[idx] !== 0) {
      diagnostics.push({
        code: 'INVALID_EXPORT_POSITION',
        message: 'export declarations are only allowed at module top level.',
        line: offsetToLine(source, idx),
      });
      continue;
    }

    const afterExport = skipWs(masked, idx + 6);

    // 1. export { a, b as c };
    if (masked[afterExport] === '{') {
      let closeBrace = afterExport + 1;
      while (closeBrace < masked.length) {
        if (masked[closeBrace] === '}' && codeFlags[closeBrace] === 1 && depths[closeBrace] === 0) {
          break;
        }
        closeBrace += 1;
      }
      if (closeBrace >= masked.length) {
        diagnostics.push({
          code: 'UNTERMINATED_EXPORT_LIST',
          message: 'Unterminated export { ... } block.',
          line: offsetToLine(source, idx),
        });
        continue;
      }

      const afterClose = skipWs(masked, closeBrace + 1);
      const maybeFrom = readIdent(masked, afterClose);
      if (maybeFrom !== null && maybeFrom.ident === 'from') {
        diagnostics.push({
          code: 'UNSUPPORTED_EXPORT_SYNTAX',
          message: 'Re-exporting from external modules ("export { ... } from ...") is forbidden.',
          line: offsetToLine(source, idx),
        });
        continue;
      }

      const inner = masked.slice(afterExport + 1, closeBrace);
      const parts = inner.split(',');
      let listOk = true;
      for (const rawPart of parts) {
        const part = rawPart.trim();
        if (part === '') continue;
        const specMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/.exec(
          part,
        );
        if (specMatch === null) {
          diagnostics.push({
            code: 'UNSUPPORTED_EXPORT_SYNTAX',
            message: `Invalid export specifier "${part}".`,
            line: offsetToLine(source, idx),
          });
          listOk = false;
          continue;
        }
        const localName = specMatch[1]!;
        const exportedName = specMatch[2] ?? localName;
        exportsMap.set(exportedName, localName);
      }

      if (listOk) {
        let eraseEnd = closeBrace + 1;
        const semiPos = skipWs(masked, eraseEnd);
        if (masked[semiPos] === ';') {
          eraseEnd = semiPos + 1;
        }
        eraseRangePreservingNewlines(outChars, idx, eraseEnd);
      }
      continue;
    }

    const nextWord = readIdent(masked, afterExport);
    if (nextWord === null) {
      diagnostics.push({
        code: 'UNSUPPORTED_EXPORT_SYNTAX',
        message: 'Unsupported export declaration syntax.',
        line: offsetToLine(source, idx),
      });
      continue;
    }

    // 2. export const|let|var <ident> = ...
    if (nextWord.ident === 'const' || nextWord.ident === 'let' || nextWord.ident === 'var') {
      const nameStart = skipWs(masked, nextWord.end);
      const ident = readIdent(masked, nameStart);
      if (ident === null) {
        diagnostics.push({
          code: 'UNSUPPORTED_EXPORT_SYNTAX',
          message:
            'Destructured exports are not supported; use "export const meta = ..." and "export async function run(api, params)".',
          line: offsetToLine(source, idx),
        });
        continue;
      }
      eraseRangePreservingNewlines(outChars, idx, idx + 6);
      exportsMap.set(ident.ident, ident.ident);
      continue;
    }

    // 3. export async function <ident>(...)
    if (nextWord.ident === 'async') {
      const between = masked.slice(nextWord.end);
      const wsMatch = /^[ \t\r]*/.exec(between);
      const fnStart = nextWord.end + (wsMatch !== null ? wsMatch[0].length : 0);
      const fnWord = readIdent(masked, fnStart);
      if (fnWord === null || fnWord.ident !== 'function') {
        diagnostics.push({
          code: 'UNSUPPORTED_EXPORT_SYNTAX',
          message: 'Expected "function" after "export async".',
          line: offsetToLine(source, idx),
        });
        continue;
      }
      let nameStart = skipWs(masked, fnWord.end);
      if (masked[nameStart] === '*') {
        nameStart = skipWs(masked, nameStart + 1);
      }
      const ident = readIdent(masked, nameStart);
      if (ident === null) {
        diagnostics.push({
          code: 'UNSUPPORTED_EXPORT_SYNTAX',
          message: 'Exported async function must have a name.',
          line: offsetToLine(source, idx),
        });
        continue;
      }
      eraseRangePreservingNewlines(outChars, idx, idx + 6);
      exportsMap.set(ident.ident, ident.ident);
      continue;
    }

    // 4. export function <ident>(...)
    if (nextWord.ident === 'function') {
      let nameStart = skipWs(masked, nextWord.end);
      if (masked[nameStart] === '*') {
        nameStart = skipWs(masked, nameStart + 1);
      }
      const ident = readIdent(masked, nameStart);
      if (ident === null) {
        diagnostics.push({
          code: 'UNSUPPORTED_EXPORT_SYNTAX',
          message: 'Exported function must have a name.',
          line: offsetToLine(source, idx),
        });
        continue;
      }
      eraseRangePreservingNewlines(outChars, idx, idx + 6);
      exportsMap.set(ident.ident, ident.ident);
      continue;
    }

    diagnostics.push({
      code: 'UNSUPPORTED_EXPORT_SYNTAX',
      message: `Unsupported export form "export ${nextWord.ident}". Export named "meta" and "run".`,
      line: offsetToLine(source, idx),
    });
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics };
  }

  return {
    ok: true,
    bodyCode: outChars.join(''),
    exportsMap,
  };
}

/**
 * 将行为脚本中的顶层 ESM `export` 声明安全改写为可在 `vm.Script` 严格模式下执行的 IIFE，
 * 保留原始行号映射，确保报错堆栈指向用户脚本的准确行号。
 */
export function transformModuleExports(source: string): ExportTransformResult {
  const parsed = parseModuleExports(source);
  if (!parsed.ok) {
    return parsed;
  }

  const diagnostics: ValidationDiagnostic[] = [];
  if (!parsed.exportsMap.has('meta')) {
    diagnostics.push({
      code: 'MISSING_META_EXPORT',
      message: 'Behavior script must export "meta" (e.g. "export const meta = { name, description, params }").',
    });
  }
  if (!parsed.exportsMap.has('run')) {
    diagnostics.push({
      code: 'MISSING_RUN_EXPORT',
      message: 'Behavior script must export "run" (e.g. "export async function run(api, params) { ... }").',
    });
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics };
  }

  const metaLocal = parsed.exportsMap.get('meta')!;
  const runLocal = parsed.exportsMap.get('run')!;

  const wrappedCode =
    `'use strict';\n(function __wispBehaviorModule__() {\n` +
    parsed.bodyCode +
    `\n;\nreturn { meta: ${metaLocal}, run: ${runLocal} };\n})()`;

  return { ok: true, wrappedCode };
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isJsonValue(val: unknown, depth = 0): val is Json {
  if (depth > 16) return false;
  if (val === null || typeof val === 'string' || typeof val === 'boolean') return true;
  if (typeof val === 'number') return Number.isFinite(val);
  if (Array.isArray(val)) {
    return val.every((item) => isJsonValue(item, depth + 1));
  }
  if (typeof val === 'object') {
    for (const v of Object.values(val as Record<string, unknown>)) {
      if (!isJsonValue(v, depth + 1)) return false;
    }
    return true;
  }
  return false;
}

function matchesParamType(value: unknown, expected: BehaviorParamType): boolean {
  switch (expected) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
  }
}

/**
 * 校验从 VM 导出的 `meta` 对象是否符合行为脚本契约。
 */
export function validateMetaObject(
  rawMeta: unknown,
): { readonly ok: true; readonly meta: BehaviorMeta } | { readonly ok: false; readonly diagnostics: readonly ValidationDiagnostic[] } {
  const diagnostics: ValidationDiagnostic[] = [];

  if (!isPlainObject(rawMeta)) {
    return {
      ok: false,
      diagnostics: [
        {
          code: 'INVALID_META',
          message: 'Exported "meta" must be a plain object with { name, description, params }.',
        },
      ],
    };
  }

  const rawName = rawMeta['name'];
  const rawDescription = rawMeta['description'];
  const rawParams = rawMeta['params'];

  if (typeof rawName !== 'string' || !BEHAVIOR_IDENTIFIER_RE.test(rawName)) {
    diagnostics.push({
      code: 'INVALID_META_NAME',
      message: `meta.name must match ${BEHAVIOR_IDENTIFIER_RE.source}, received ${JSON.stringify(rawName)}.`,
    });
  }

  if (typeof rawDescription !== 'string' || rawDescription.trim().length === 0) {
    diagnostics.push({
      code: 'INVALID_META_DESCRIPTION',
      message: 'meta.description must be a non-empty string.',
    });
  }

  const cleanParams: Record<string, BehaviorParamSpec> = {};
  if (!isPlainObject(rawParams)) {
    diagnostics.push({
      code: 'INVALID_META_PARAMS',
      message: 'meta.params must be a plain object mapping parameter names to specs.',
    });
  } else {
    for (const [paramName, rawSpec] of Object.entries(rawParams)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(paramName)) {
        diagnostics.push({
          code: 'INVALID_META_PARAM_NAME',
          message: `Invalid parameter name "${paramName}" in meta.params.`,
        });
        continue;
      }
      if (!isPlainObject(rawSpec)) {
        diagnostics.push({
          code: 'INVALID_META_PARAM_SPEC',
          message: `meta.params.${paramName} must be an object.`,
        });
        continue;
      }
      const rawType = rawSpec['type'];
      if (typeof rawType !== 'string' || !VALID_PARAM_TYPES.has(rawType as BehaviorParamType)) {
        diagnostics.push({
          code: 'INVALID_META_PARAM_TYPE',
          message: `meta.params.${paramName}.type must be one of string | number | boolean | object | array.`,
        });
        continue;
      }
      const paramType = rawType as BehaviorParamType;
      const rawRequired = rawSpec['required'];
      if (rawRequired !== undefined && typeof rawRequired !== 'boolean') {
        diagnostics.push({
          code: 'INVALID_META_PARAM_SPEC',
          message: `meta.params.${paramName}.required must be a boolean if provided.`,
        });
        continue;
      }
      const rawDesc = rawSpec['description'];
      if (rawDesc !== undefined && typeof rawDesc !== 'string') {
        diagnostics.push({
          code: 'INVALID_META_PARAM_SPEC',
          message: `meta.params.${paramName}.description must be a string if provided.`,
        });
        continue;
      }
      const rawDefault = rawSpec['default'];
      if (rawDefault !== undefined) {
        if (!isJsonValue(rawDefault) || !matchesParamType(rawDefault, paramType)) {
          diagnostics.push({
            code: 'INVALID_META_PARAM_DEFAULT',
            message: `meta.params.${paramName}.default must be a valid JSON value matching type "${paramType}".`,
          });
          continue;
        }
      }

      cleanParams[paramName] = {
        type: paramType,
        ...(rawDesc !== undefined ? { description: rawDesc } : {}),
        ...(rawRequired !== undefined ? { required: rawRequired } : {}),
        ...(rawDefault !== undefined ? { default: rawDefault } : {}),
      };
    }
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics };
  }

  return {
    ok: true,
    meta: {
      name: rawName as string,
      description: (rawDescription as string).trim(),
      params: cleanParams,
    },
  };
}

function isCoordTuple(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length >= 3 &&
    typeof value[0] === 'number' &&
    Number.isFinite(value[0]) &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[1]) &&
    typeof value[2] === 'number' &&
    Number.isFinite(value[2])
  );
}

/**
 * 合并 `meta.params` 默认值并校验必填项与基本类型。
 */
function resolveAndValidateParams(
  meta: BehaviorMeta,
  rawParams: unknown,
): { readonly ok: true; readonly params: Record<string, Json> } | { readonly ok: false; readonly error: string } {
  const input: Record<string, Json> = isPlainObject(rawParams) ? { ...(rawParams as Record<string, Json>) } : {};

  for (const [paramName, spec] of Object.entries(meta.params)) {
    let val = input[paramName];
    if (val === undefined && spec.default !== undefined) {
      val = spec.default;
      input[paramName] = val;
    }
    if (val === undefined) {
      if (spec.required === true) {
        return { ok: false, error: `Missing required parameter "${paramName}".` };
      }
      continue;
    }
    const allowCoordTuple =
      paramName === 'position' && spec.type === 'object' && isCoordTuple(val);
    if (!allowCoordTuple && !matchesParamType(val, spec.type)) {
      return {
        ok: false,
        error: `Parameter "${paramName}" must be of type "${spec.type}".`,
      };
    }
  }

  return { ok: true, params: input };
}

/**
 * 在 VM 域内部运行的隔离装配脚手架源码。
 *
 * 关键安全保证：
 * - 在任何用户脚本执行前锁定并捕获 VM 域原生内建引用；
 * - 屏蔽 VM 自带的 `SharedArrayBuffer`、`Atomics`、`WebAssembly`；
 * - 所有暴露给脚本的函数（`api.sense.*` / `api.actions.*` / `api.sleep` / `api.log` / `console.*`）
 *   以及返回的 `Promise` / 数据对象 / `Error` 全部由 VM 域构造，绝不泄漏宿主域对象引用。
 */
const VM_HARNESS_SOURCE = `
'use strict';
(function __wispInitSandboxHarness__(senseNames, actionNames, hostDispatch, hostSleep, hostLog, hostIsAborted) {
  const _Promise = Promise;
  const _JSON_parse = JSON.parse;
  const _JSON_stringify = JSON.stringify;
  const _Error = Error;
  const _TypeError = TypeError;
  const _Object_freeze = Object.freeze;
  const _Object_defineProperty = Object.defineProperty;
  const _String = String;
  const _Number = Number;
  const _Number_isFinite = Number.isFinite;

  function _safeErrMsg(err, preferStack) {
    try {
      if (err && typeof err === 'object') {
        if (preferStack) {
          const rawStack = err.stack;
          if (typeof rawStack === 'string') return rawStack;
        }
        if ('message' in err) return _String(err.message);
      }
      return _String(err);
    } catch {
      return 'Unreadable error object';
    }
  }

  for (const blocked of ['SharedArrayBuffer', 'Atomics', 'WebAssembly', 'FinalizationRegistry', 'WeakRef']) {
    try {
      _Object_defineProperty(globalThis, blocked, {
        value: undefined,
        writable: false,
        enumerable: false,
        configurable: false,
      });
    } catch {}
  }

  function makeBridgeFn(namespace, method) {
    return function bridgeCall(args) {
      if (hostIsAborted()) {
        return _Promise.reject(new _Error('Behavior aborted'));
      }
      let argsJson;
      try {
        argsJson = _JSON_stringify(args === undefined ? null : args);
        if (argsJson === undefined) {
          argsJson = 'null';
        }
      } catch (err) {
        return _Promise.reject(
          new _TypeError('Primitive arguments must be JSON-serializable: ' + _safeErrMsg(err, false))
        );
      }
      return new _Promise((resolve, reject) => {
        hostDispatch(
          namespace,
          method,
          argsJson,
          (resultJson) => {
            try {
              resolve(_JSON_parse(resultJson));
            } catch (err) {
              reject(new _Error('Invalid JSON response from host bridge: ' + _String(err && err.message ? err.message : err)));
            }
          },
          (errorMsg) => {
            reject(new _Error(_String(errorMsg)));
          },
        );
      });
    };
  }

  const senseObj = {};
  for (let i = 0; i < senseNames.length; i += 1) {
    const name = senseNames[i];
    senseObj[name] = makeBridgeFn('sense', name);
  }
  _Object_freeze(senseObj);

  const actionsObj = {};
  for (let i = 0; i < actionNames.length; i += 1) {
    const name = actionNames[i];
    actionsObj[name] = makeBridgeFn('actions', name);
  }
  _Object_freeze(actionsObj);

  function sleep(ms) {
    if (hostIsAborted()) {
      return _Promise.resolve(false);
    }
    const n = _Number(ms);
    if (!_Number_isFinite(n) || n < 0) {
      return _Promise.reject(new _TypeError('api.sleep(ms) requires a finite non-negative number'));
    }
    return new _Promise((resolve) => {
      hostSleep(n, (completed) => {
        resolve(Boolean(completed));
      });
    });
  }

  function formatLogArg(arg) {
    if (typeof arg === 'string') return arg;
    try {
      const s = _JSON_stringify(arg);
      return s === undefined ? _String(arg) : s;
    } catch {
      return _String(arg);
    }
  }

  function log(...args) {
    const parts = [];
    for (let i = 0; i < args.length; i += 1) {
      parts.push(formatLogArg(args[i]));
    }
    hostLog(parts.join(' '));
  }

  const apiObj = {
    sense: senseObj,
    actions: actionsObj,
    sleep,
    log,
  };
  _Object_defineProperty(apiObj, 'aborted', {
    get() {
      return Boolean(hostIsAborted());
    },
    enumerable: true,
    configurable: false,
  });
  _Object_freeze(apiObj);

  const safeConsole = _Object_freeze({
    log: (...args) => log(...args),
    info: (...args) => log(...args),
    warn: (...args) => log('[warn]', ...args),
    error: (...args) => log('[error]', ...args),
  });
  _Object_defineProperty(globalThis, 'console', {
    value: safeConsole,
    writable: false,
    enumerable: false,
    configurable: false,
  });

  return {
    inspectExportsJson(mod) {
      if (!mod || typeof mod !== 'object') {
        return _JSON_stringify({ ok: false, error: 'Module did not return exports object.' });
      }
      const hasRun = typeof mod.run === 'function';
      let metaJson;
      try {
        metaJson = _JSON_stringify(mod.meta);
      } catch (err) {
        return _JSON_stringify({
          ok: false,
          error: 'Exported meta must be JSON-serializable: ' + _safeErrMsg(err, false),
        });
      }
      if (metaJson === undefined) {
        return _JSON_stringify({ ok: false, error: 'Exported meta is undefined.' });
      }
      return _JSON_stringify({ ok: true, hasRun, meta: _JSON_parse(metaJson) });
    },
    invokeRun(mod, paramsJson, onDone, onError) {
      let parsedParams;
      try {
        parsedParams = _JSON_parse(paramsJson);
      } catch (err) {
        onError('Failed to parse behavior params: ' + _safeErrMsg(err, false));
        return;
      }
      _Promise.resolve()
        .then(() => mod.run(apiObj, parsedParams))
        .then(
          (result) => {
            try {
              const serialized = _JSON_stringify(result === undefined ? null : result);
              onDone(serialized === undefined ? 'null' : serialized);
            } catch (err) {
              onError('Behavior return value must be JSON-serializable: ' + _safeErrMsg(err, false));
            }
          },
          (err) => {
            onError(_safeErrMsg(err, true));
          },
        );
    },
  };
})
`;

interface VmHarness {
  inspectExportsJson(mod: unknown): string;
  invokeRun(
    mod: unknown,
    paramsJson: string,
    onDone: (resultJson: string) => void,
    onError: (errorMsg: string) => void,
  ): void;
}

function runWorkerMain(init: WorkerInitData): void {
  const { port } = init;
  const abortView = init.abortBuffer !== undefined ? new Int32Array(init.abortBuffer) : null;

  let localAborted = false;
  let finished = false;
  let nextCallId = 1;

  const pendingCalls = new Map<
    number,
    {
      readonly onResolve: (resultJson: string) => void;
      readonly onReject: (errorMsg: string) => void;
    }
  >();
  const pendingSleeps = new Set<{
    readonly timer: ReturnType<typeof setTimeout>;
    readonly onResolve: (completed: boolean) => void;
  }>();

  const isAborted = (): boolean => {
    return localAborted || (abortView !== null && Atomics.load(abortView, 0) !== 0);
  };

  const post = (msg: WorkerToMainMessage): void => {
    if (finished) return;
    try {
      port.postMessage(msg);
    } catch {
      // 主线程可能已主动关闭端口
    }
  };

  const cleanupTimersAndCalls = (reason: string): void => {
    for (const entry of pendingSleeps) {
      clearTimeout(entry.timer);
      try {
        entry.onResolve(false);
      } catch {
        // ignore
      }
    }
    pendingSleeps.clear();

    for (const [, pending] of pendingCalls) {
      try {
        pending.onReject(reason);
      } catch {
        // ignore
      }
    }
    pendingCalls.clear();
  };

  const finishAndClose = (finalMsg: WorkerToMainMessage): void => {
    if (finished) return;
    post(finalMsg);
    finished = true;
    cleanupTimersAndCalls('Behavior finished');
    try {
      port.close();
    } catch {
      // ignore
    }
  };

  process.on('uncaughtException', (err: unknown) => {
    const msg = formatUnknownError(err, true);
    if (init.mode === 'validate') {
      finishAndClose({
        type: 'validation-result',
        ok: false,
        diagnostics: [{ code: 'VALIDATION_UNCAUGHT_ERROR', message: msg }],
      });
    } else {
      finishAndClose({ type: 'run-error', error: msg });
    }
  });

  process.on('unhandledRejection', (reason: unknown) => {
    const msg = formatUnknownError(reason, true);
    if (init.mode === 'validate') {
      finishAndClose({
        type: 'validation-result',
        ok: false,
        diagnostics: [{ code: 'VALIDATION_UNHANDLED_REJECTION', message: msg }],
      });
    } else {
      finishAndClose({ type: 'run-error', error: msg });
    }
  });

  // 1. 改写 ESM 导出声明
  const transformed = transformModuleExports(init.code);
  if (!transformed.ok) {
    if (init.mode === 'validate') {
      finishAndClose({
        type: 'validation-result',
        ok: false,
        diagnostics: transformed.diagnostics,
      });
    } else {
      const summary = transformed.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ');
      finishAndClose({ type: 'run-error', error: summary });
    }
    return;
  }

  // 2. 创建零宿主原型的隔离 vm.Context，在 V8 层彻底禁用 strings/wasm 动态代码生成
  const sandboxGlobals = Object.create(null) as Record<string, unknown>;
  const context = vm.createContext(sandboxGlobals, {
    name: 'wisp-mc-behavior-sandbox',
    codeGeneration: {
      strings: false,
      wasm: false,
    },
  });

  // 3. 构造纯原始类型边界回调（绝不让任何宿主 Error/Object 跨入 VM，同步回退均经 queueMicrotask 切断调用栈）
  const hostDispatch = (
    namespace: string,
    method: string,
    argsJson: string,
    onResolve: (resultJson: string) => void,
    onReject: (errorMsg: string) => void,
  ): void => {
    try {
      if (finished || isAborted()) {
        queueMicrotask(() => onReject('Behavior aborted'));
        return;
      }
      if (namespace !== 'sense' && namespace !== 'actions') {
        const badNs = String(namespace);
        queueMicrotask(() => onReject(`Unknown bridge namespace: ${badNs}`));
        return;
      }
      const callId = nextCallId;
      nextCallId += 1;
      pendingCalls.set(callId, { onResolve, onReject });
      post({
        type: 'rpc-call',
        callId,
        namespace: namespace as BridgeNamespace,
        method: String(method),
        argsJson: String(argsJson),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      queueMicrotask(() => onReject(msg));
    }
  };

  const hostSleep = (ms: number, onResolve: (completed: boolean) => void): void => {
    try {
      if (finished || isAborted()) {
        queueMicrotask(() => onResolve(false));
        return;
      }
      const clamped = Math.min(Math.max(0, Math.floor(ms)), MAX_SLEEP_MS);
      const entry: { timer: ReturnType<typeof setTimeout>; onResolve: (completed: boolean) => void } = {
        timer: setTimeout(() => {
          pendingSleeps.delete(entry);
          onResolve(!isAborted());
        }, clamped),
        onResolve,
      };
      pendingSleeps.add(entry);
    } catch {
      queueMicrotask(() => onResolve(false));
    }
  };

  const hostLog = (msg: string): void => {
    try {
      const text = String(msg).slice(0, MAX_LOG_MESSAGE_LENGTH);
      post({ type: 'log', ts: Date.now(), message: text });
    } catch {
      // ignore
    }
  };

  const hostIsAborted = (): boolean => {
    try {
      return isAborted();
    } catch {
      return true;
    }
  };

  // 4. 在 VM 内初始化冻结 api 与受控脚手架
  let harness: VmHarness;
  try {
    const initFactory = vm.runInContext(VM_HARNESS_SOURCE, context, {
      filename: 'wisp-sandbox-harness.js',
    }) as (
      senseNames: readonly string[],
      actionNames: readonly string[],
      dispatch: typeof hostDispatch,
      sleep: typeof hostSleep,
      log: typeof hostLog,
      aborted: typeof hostIsAborted,
    ) => VmHarness;

    const allowedSenseSet = new Set<string>(SENSE_METHODS);
    const allowedActionSet = new Set<string>(ACTION_METHODS);
    const senseNames = Array.isArray(init.senseMethods)
      ? init.senseMethods.filter((name) => allowedSenseSet.has(name))
      : [...SENSE_METHODS];
    const actionNames = Array.isArray(init.actionMethods)
      ? init.actionMethods.filter((name) => allowedActionSet.has(name))
      : [...ACTION_METHODS];

    harness = initFactory(
      senseNames,
      actionNames,
      hostDispatch,
      hostSleep,
      hostLog,
      hostIsAborted,
    );
  } catch (err) {
    const msg = formatUnknownError(err, false);
    if (init.mode === 'validate') {
      finishAndClose({
        type: 'validation-result',
        ok: false,
        diagnostics: [{ code: 'SANDBOX_INIT_ERROR', message: msg }],
      });
    } else {
      finishAndClose({ type: 'run-error', error: msg });
    }
    return;
  }

  // 5. 编译并执行模块顶层代码（带 V8 同步超时保护）
  let moduleExports: unknown;
  try {
    const script = new vm.Script(transformed.wrappedCode, {
      filename: 'behavior.js',
      lineOffset: -2,
    });
    moduleExports = script.runInContext(context, {
      timeout: Math.max(50, init.loadTimeoutMs),
    });
  } catch (err) {
    const msg = formatUnknownError(err, false);
    const isTimeout = /Script execution timed out/i.test(msg);
    if (init.mode === 'validate') {
      finishAndClose({
        type: 'validation-result',
        ok: false,
        diagnostics: [
          {
            code: isTimeout ? 'VALIDATION_TIMEOUT' : 'MODULE_EVAL_ERROR',
            message: msg,
          },
        ],
      });
    } else {
      finishAndClose({ type: 'run-error', error: msg });
    }
    return;
  }

  // 6. 校验导出的 meta 与 run
  let inspected: { readonly ok: boolean; readonly hasRun?: boolean; readonly meta?: unknown; readonly error?: string };
  try {
    inspected = JSON.parse(harness.inspectExportsJson(moduleExports)) as typeof inspected;
  } catch (err) {
    const msg = formatUnknownError(err, false);
    if (init.mode === 'validate') {
      finishAndClose({
        type: 'validation-result',
        ok: false,
        diagnostics: [{ code: 'INVALID_EXPORTS', message: msg }],
      });
    } else {
      finishAndClose({ type: 'run-error', error: msg });
    }
    return;
  }

  if (!inspected.ok) {
    const errMsg = inspected.error ?? 'Invalid module exports.';
    if (init.mode === 'validate') {
      finishAndClose({
        type: 'validation-result',
        ok: false,
        diagnostics: [{ code: 'INVALID_EXPORTS', message: errMsg }],
      });
    } else {
      finishAndClose({ type: 'run-error', error: errMsg });
    }
    return;
  }

  const diagnostics: ValidationDiagnostic[] = [];
  if (inspected.hasRun !== true) {
    diagnostics.push({
      code: 'INVALID_RUN_EXPORT',
      message: 'Exported "run" must be a function (async function run(api, params)).',
    });
  }

  const metaCheck = validateMetaObject(inspected.meta);
  if (!metaCheck.ok) {
    diagnostics.push(...metaCheck.diagnostics);
  }

  if (diagnostics.length > 0 || !metaCheck.ok) {
    if (init.mode === 'validate') {
      finishAndClose({
        type: 'validation-result',
        ok: false,
        diagnostics,
      });
    } else {
      finishAndClose({
        type: 'run-error',
        error: diagnostics.map((d) => `${d.code}: ${d.message}`).join('; '),
      });
    }
    return;
  }

  if (init.mode === 'validate') {
    finishAndClose({
      type: 'validation-result',
      ok: true,
      meta: metaCheck.meta,
    });
    return;
  }

  // 7. 运行模式：解析并填充默认参数，挂接 MessagePort 并执行 run(api, params)
  let rawParams: unknown = {};
  if (init.paramsJson !== undefined && init.paramsJson !== '') {
    try {
      rawParams = JSON.parse(init.paramsJson) as unknown;
    } catch (err) {
      finishAndClose({
        type: 'run-error',
        error: `Invalid params JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
  }

  const resolvedParams = resolveAndValidateParams(metaCheck.meta, rawParams);
  if (!resolvedParams.ok) {
    finishAndClose({ type: 'run-error', error: resolvedParams.error });
    return;
  }

  port.on('message', (msg: MainToWorkerMessage) => {
    if (msg.type === 'abort') {
      localAborted = true;
      cleanupTimersAndCalls(`Behavior aborted: ${msg.reason}`);
      return;
    }
    if (msg.type === 'rpc-result') {
      const pending = pendingCalls.get(msg.callId);
      if (pending === undefined) return;
      pendingCalls.delete(msg.callId);
      if (msg.ok) {
        pending.onResolve(msg.resultJson);
      } else {
        pending.onReject(msg.error);
      }
    }
  });

  harness.invokeRun(
    moduleExports,
    JSON.stringify(resolvedParams.params),
    (resultJson) => {
      finishAndClose({ type: 'run-complete', resultJson });
    },
    (errorMsg) => {
      finishAndClose({ type: 'run-error', error: errorMsg });
    },
  );
}

if (
  !isMainThread &&
  workerData !== null &&
  typeof workerData === 'object' &&
  (workerData as Record<string, unknown>)['__wispSandboxWorker'] === true
) {
  runWorkerMain(workerData as WorkerInitData);
}
