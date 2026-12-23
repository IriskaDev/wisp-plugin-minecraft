/**
 * 隔离的蓝图参数化生成脚本计算 Worker（`worker_threads` + `node:vm` 零宿主引用沙箱）。
 *
 * 纵深隔离约束：
 *   1. 运行在独立 `Worker` 线程中（`env: {}` + 内存上限 + 超时强杀）；
 *   2. `vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate' })`
 *      禁用一切动态代码生成与宿主域对象；
 *   3. `input.terrain` 仅暴露纯数据查表方法（`surfaceAt` / `blockAt` / `isProtected` / `isWaterSource`），结果通过有界 JSON 回传。
 */

import vm from 'node:vm';
import { parentPort, workerData } from 'node:worker_threads';

export interface BlueprintDraftWorkerInput {
  readonly code: string;
  readonly inputJson: string;
  /** 可选执行超时（毫秒）；省略或 `<= 0` 表示不限时运行。 */
  readonly timeoutMs?: number | null;
}

export interface BlueprintDraftWorkerOutput {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly logs: readonly string[];
  readonly logsTruncated: boolean;
  readonly error?: string;
}

const MAX_LOG_ENTRIES = 32;
const MAX_LOG_CHARS = 4096;
const MAX_ERROR_CHARS = 600;

function truncateError(msg: string): string {
  return msg.length <= MAX_ERROR_CHARS ? msg : `${msg.slice(0, MAX_ERROR_CHARS - 1)}…`;
}

function formatThrownError(err: unknown): string {
  if (err !== null && typeof err === 'object') {
    const nameRaw = Reflect.get(err, 'name');
    const msgRaw = Reflect.get(err, 'message');
    const name = typeof nameRaw === 'string' && nameRaw.length > 0 ? nameRaw : 'Error';
    const message = typeof msgRaw === 'string' ? msgRaw : String(err);
    if (name === 'Error' && message.includes('Script execution timed out')) {
      return '蓝图计算超时，请检查是否存在死循环或过大循环';
    }
    return truncateError(message.length > 0 ? `${name}: ${message}` : name);
  }
  return truncateError(String(err));
}

function createSandboxContext(inputJson: string): vm.Context {
  const ctx = vm.createContext(Object.create(null) as Record<string, unknown>, {
    name: 'mc-blueprint-draft-sandbox',
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: 'afterEvaluate',
  });

  const bootstrapSource = `
(function (rawInputJson) {
  "use strict";
  var _parse = JSON.parse;
  var _stringify = JSON.stringify;
  var _isFinite = Number.isFinite;
  var _isNaN = Number.isNaN;
  var _freeze = Object.freeze;
  var _defineProp = Object.defineProperty;
  var _maxLogEntries = ${String(MAX_LOG_ENTRIES)};
  var _maxLogChars = ${String(MAX_LOG_CHARS)};

  var parsedInput = _parse(rawInputJson);
  if (parsedInput && typeof parsedInput === "object" && parsedInput.terrain && typeof parsedInput.terrain === "object") {
    var t = parsedInput.terrain;
    var surfaceMap = t.surfaceYMap || {};
    var riverbedMap = t.riverbedYMap || {};
    var waterSurfaceMap = t.waterSurfaceYMap || {};
    var voxelMap = t.voxelMap || {};
    var propsMap = t.propsMap || {};
    var protSet = new Set(Array.isArray(t.protectedKeys) ? t.protectedKeys : []);
    var waterSet = new Set(Array.isArray(t.waterSourceKeys) ? t.waterSourceKeys : []);
    t.surfaceAt = function (x, z) {
      var k = Math.floor(Number(x)) + "," + Math.floor(Number(z));
      return Object.prototype.hasOwnProperty.call(surfaceMap, k) ? surfaceMap[k] : null;
    };
    t.riverbedAt = function (x, z) {
      var k = Math.floor(Number(x)) + "," + Math.floor(Number(z));
      if (Object.prototype.hasOwnProperty.call(riverbedMap, k)) return riverbedMap[k];
      return Object.prototype.hasOwnProperty.call(surfaceMap, k) ? surfaceMap[k] : null;
    };
    t.waterSurfaceAt = function (x, z) {
      var k = Math.floor(Number(x)) + "," + Math.floor(Number(z));
      return Object.prototype.hasOwnProperty.call(waterSurfaceMap, k) ? waterSurfaceMap[k] : null;
    };
    t.blockAt = function (x, y, z) {
      var k = Math.floor(Number(x)) + "," + Math.floor(Number(y)) + "," + Math.floor(Number(z));
      return Object.prototype.hasOwnProperty.call(voxelMap, k) ? voxelMap[k] : null;
    };
    t.propsAt = function (x, y, z) {
      var k = Math.floor(Number(x)) + "," + Math.floor(Number(y)) + "," + Math.floor(Number(z));
      return Object.prototype.hasOwnProperty.call(propsMap, k) ? propsMap[k] : null;
    };
    t.isProtected = function (x, y, z) {
      var k = Math.floor(Number(x)) + "," + Math.floor(Number(y)) + "," + Math.floor(Number(z));
      return protSet.has(k);
    };
    t.isWaterSource = function (x, y, z) {
      var k = Math.floor(Number(x)) + "," + Math.floor(Number(y)) + "," + Math.floor(Number(z));
      return waterSet.has(k);
    };
  }

  // Pure deterministic geometry helpers exposed on input.kit (zero host refs)
  if (parsedInput && typeof parsedInput === "object") {
    var flipFacing = function (facing, axis) {
      if (typeof facing !== "string") return facing;
      if (axis === "x") {
        if (facing === "east") return "west";
        if (facing === "west") return "east";
        return facing;
      }
      if (axis === "z") {
        if (facing === "north") return "south";
        if (facing === "south") return "north";
        return facing;
      }
      return facing;
    };
    var cloneBlockWith = function (b, nx, ny, nz, axis) {
      var out = {};
      for (var key in b) {
        if (Object.prototype.hasOwnProperty.call(b, key)) out[key] = b[key];
      }
      out.x = nx;
      out.y = ny;
      out.z = nz;
      if (typeof out.facing === "string") out.facing = flipFacing(out.facing, axis);
      return out;
    };
    var mirrorAxis = function (blocks, center, axis, includeOriginals) {
      if (!Array.isArray(blocks)) return [];
      var c = Number(center);
      if (!_isFinite(c)) return blocks.slice();
      var keepOrig = includeOriginals !== false;
      var seen = Object.create(null);
      var out = [];
      var addUnique = function (blk) {
        if (!blk || typeof blk !== "object") return;
        var k = Math.floor(Number(blk.x)) + "," + Math.floor(Number(blk.y)) + "," + Math.floor(Number(blk.z));
        if (seen[k]) return;
        seen[k] = true;
        out.push(blk);
      };
      if (keepOrig) {
        for (var i = 0; i < blocks.length; i += 1) addUnique(blocks[i]);
      }
      for (var j = 0; j < blocks.length; j += 1) {
        var b = blocks[j];
        if (!b || typeof b !== "object") continue;
        var bx = Math.floor(Number(b.x));
        var by = Math.floor(Number(b.y));
        var bz = Math.floor(Number(b.z));
        var mx = axis === "x" ? Math.round(2 * c - bx) : bx;
        var mz = axis === "z" ? Math.round(2 * c - bz) : bz;
        addUnique(cloneBlockWith(b, mx, by, mz, axis));
      }
      return out;
    };
    var fillBox = function (x0, y0, z0, x1, y1, z1, itemName, opts) {
      var ax0 = Math.floor(Math.min(Number(x0), Number(x1)));
      var ax1 = Math.floor(Math.max(Number(x0), Number(x1)));
      var ay0 = Math.floor(Math.min(Number(y0), Number(y1)));
      var ay1 = Math.floor(Math.max(Number(y0), Number(y1)));
      var az0 = Math.floor(Math.min(Number(z0), Number(z1)));
      var az1 = Math.floor(Math.max(Number(z0), Number(z1)));
      var o = opts && typeof opts === "object" ? opts : {};
      var hollow = o.hollow === true;
      var out = [];
      for (var y = ay0; y <= ay1; y += 1) {
        for (var z = az0; z <= az1; z += 1) {
          for (var x = ax0; x <= ax1; x += 1) {
            if (hollow && x > ax0 && x < ax1 && y > ay0 && y < ay1 && z > az0 && z < az1) continue;
            var blk = { x: x, y: y, z: z, itemName: String(itemName), role: o.role || "wall" };
            if (o.facing) blk.facing = o.facing;
            if (o.half) blk.half = o.half;
            if (o.axis) blk.axis = o.axis;
            if (o.face) blk.face = o.face;
            out.push(blk);
          }
        }
      }
      return out;
    };
    var columnToGround = function (x, yTop, z, itemName, opts) {
      var ix = Math.floor(Number(x));
      var iz = Math.floor(Number(z));
      var topY = Math.floor(Number(yTop));
      var o = opts && typeof opts === "object" ? opts : {};
      var maxDepth = _isFinite(Number(o.maxDepth)) ? Math.max(1, Math.min(24, Math.floor(Number(o.maxDepth)))) : 16;
      var bed = parsedInput.terrain && typeof parsedInput.terrain.riverbedAt === "function"
        ? parsedInput.terrain.riverbedAt(ix, iz)
        : null;
      var minY = _isFinite(Number(o.minY))
        ? Math.floor(Number(o.minY))
        : (bed !== null ? Math.max(topY - maxDepth, Math.floor(bed)) : topY - 4);
      var out = [];
      for (var y = topY; y >= minY; y -= 1) {
        var blk = { x: ix, y: y, z: iz, itemName: String(itemName), role: o.role || "foundation" };
        if (o.axis) blk.axis = o.axis;
        out.push(blk);
      }
      return out;
    };
    var diffAgainstExisting = function (nextBlocks) {
      var ex = parsedInput.existingBlueprint;
      if (!ex || !Array.isArray(ex.blocks)) return [];
      var nextSet = Object.create(null);
      if (Array.isArray(nextBlocks)) {
        for (var i = 0; i < nextBlocks.length; i += 1) {
          var b = nextBlocks[i];
          if (!b || typeof b !== "object") continue;
          nextSet[Math.floor(Number(b.x)) + "," + Math.floor(Number(b.y)) + "," + Math.floor(Number(b.z))] = true;
        }
      }
      var clear = [];
      for (var j = 0; j < ex.blocks.length; j += 1) {
        var pb = ex.blocks[j];
        if (!pb || typeof pb !== "object") continue;
        var k = Math.floor(Number(pb.x)) + "," + Math.floor(Number(pb.y)) + "," + Math.floor(Number(pb.z));
        if (!nextSet[k]) {
          clear.push({ x: Math.floor(Number(pb.x)), y: Math.floor(Number(pb.y)), z: Math.floor(Number(pb.z)), reason: "terrain_clear" });
        }
      }
      return clear;
    };
    parsedInput.kit = _freeze({
      flipFacing: flipFacing,
      mirrorX: function (blocks, cx, opts) { return mirrorAxis(blocks, cx, "x", opts && opts.includeOriginals); },
      mirrorZ: function (blocks, cz, opts) { return mirrorAxis(blocks, cz, "z", opts && opts.includeOriginals); },
      fillBox: fillBox,
      columnToGround: columnToGround,
      diffAgainstExisting: diffAgainstExisting,
    });
  }

  var logs = [];
  var logChars = 0;
  var logsTruncated = false;

  function formatLogArg(v) {
    if (typeof v === "string") return v;
    if (typeof v === "number" || typeof v === "boolean" || v === null || typeof v === "undefined") {
      return String(v);
    }
    try {
      return _stringify(v);
    } catch (_err) {
      return "[Object]";
    }
  }

  function pushLog() {
    if (logs.length >= _maxLogEntries || logChars >= _maxLogChars) {
      logsTruncated = true;
      return;
    }
    var parts = [];
    for (var i = 0; i < arguments.length; i += 1) {
      parts.push(formatLogArg(arguments[i]));
    }
    var line = parts.join(" ");
    var remain = _maxLogChars - logChars;
    if (line.length > remain) {
      line = line.slice(0, remain);
      logsTruncated = true;
    }
    if (line.length > 0 || parts.length > 0) {
      logs.push(line);
      logChars += line.length;
    }
  }

  function isThenable(v) {
    return v !== null && (typeof v === "object" || typeof v === "function") && typeof v.then === "function";
  }

  function safeSerializeResult(val) {
    var payload = {
      ok: true,
      result: typeof val === "undefined" ? null : val,
      logs: logs,
      logsTruncated: logsTruncated,
    };
    var encoded;
    try {
      encoded = _stringify(payload, function (_k, value) {
        if (typeof value === "bigint") return String(value) + "n";
        if (typeof value === "number") {
          if (_isNaN(value) || !_isFinite(value)) return null;
        }
        if (typeof value === "function" || typeof value === "symbol") {
          return undefined;
        }
        return value;
      });
    } catch (err) {
      return _stringify({
        ok: false,
        logs: logs,
        logsTruncated: logsTruncated,
        error: "蓝图结果无法序列化: " + (err && err.message ? err.message : String(err)),
      });
    }
    return encoded;
  }

  _defineProp(globalThis, "console", {
    value: _freeze({ log: pushLog, info: pushLog, warn: pushLog }),
    enumerable: true,
    configurable: false,
    writable: false,
  });

  _defineProp(globalThis, "__mcRunBlueprintDraft", {
    value: function (runnerFn) {
      try {
        var rawOut = runnerFn(parsedInput);
        if (isThenable(rawOut)) {
          return _stringify({
            ok: false,
            logs: logs,
            logsTruncated: logsTruncated,
            error: "蓝图生成脚本仅支持同步纯计算，请勿使用 async / Promise",
          });
        }
        return safeSerializeResult(rawOut);
      } catch (err) {
        var errName = err && typeof err === "object" && err.name ? String(err.name) : "Error";
        var errMsg = err && typeof err === "object" && typeof err.message === "string" ? err.message : String(err);
        return _stringify({
          ok: false,
          logs: logs,
          logsTruncated: logsTruncated,
          error: errMsg ? errName + ": " + errMsg : errName,
        });
      }
    },
    enumerable: false,
    configurable: false,
    writable: false,
  });

  _defineProp(globalThis, "__mcCollectBlueprintLogs", {
    value: function () {
      return _stringify({ logs: logs, logsTruncated: logsTruncated });
    },
    enumerable: false,
    configurable: false,
    writable: false,
  });
})(${JSON.stringify(inputJson)});
`;

  const bootstrapScript = new vm.Script(bootstrapSource, {
    filename: 'blueprint-draft-bootstrap.js',
  });
  bootstrapScript.runInContext(ctx);
  return ctx;
}

const rejectDynamicImport = (): never => {
  throw new Error('import() is disabled in blueprint draft sandbox');
};

function compileDraftScript(code: string): vm.Script {
  const exprSource = `globalThis.__mcRunBlueprintDraft(function (input) {
  "use strict";
  var __r = (
${code}
  );
  return typeof __r === "function" ? __r(input) : __r;
});`;

  try {
    return new vm.Script(exprSource, {
      filename: 'blueprint-draft-user.js',
      importModuleDynamically: rejectDynamicImport,
    });
  } catch (err) {
    if (!(err instanceof SyntaxError)) {
      throw err;
    }
    const stmtSource = `globalThis.__mcRunBlueprintDraft(function (input) {
  "use strict";
${code}
  ;if (typeof generate === "function") return generate(input);
  if (typeof main === "function") return main(input);
});`;
    return new vm.Script(stmtSource, {
      filename: 'blueprint-draft-user.js',
      importModuleDynamically: rejectDynamicImport,
    });
  }
}

export function executeBlueprintDraftInVm(
  data: BlueprintDraftWorkerInput,
): BlueprintDraftWorkerOutput {
  let ctx: vm.Context;
  try {
    ctx = createSandboxContext(data.inputJson);
  } catch (err) {
    return {
      ok: false,
      logs: [],
      logsTruncated: false,
      error: formatThrownError(err),
    };
  }

  let script: vm.Script;
  try {
    script = compileDraftScript(data.code);
  } catch (err) {
    return {
      ok: false,
      logs: [],
      logsTruncated: false,
      error: formatThrownError(err),
    };
  }

  try {
    const hasTimeout =
      typeof data.timeoutMs === 'number' && Number.isFinite(data.timeoutMs) && data.timeoutMs > 0;
    const rawJson = script.runInContext(ctx, {
      ...(hasTimeout ? { timeout: Math.floor(data.timeoutMs!) } : {}),
      displayErrors: false,
    }) as unknown;
    if (typeof rawJson !== 'string') {
      return {
        ok: false,
        logs: [],
        logsTruncated: false,
        error: '蓝图计算沙箱未返回有效结果',
      };
    }
    const parsed = JSON.parse(rawJson) as BlueprintDraftWorkerOutput;
    return {
      ok: parsed.ok === true,
      ...(parsed.result !== undefined ? { result: parsed.result } : {}),
      logs: Array.isArray(parsed.logs) ? parsed.logs : [],
      logsTruncated: parsed.logsTruncated === true,
      ...(typeof parsed.error === 'string' ? { error: truncateError(parsed.error) } : {}),
    };
  } catch (err) {
    let logs: readonly string[] = [];
    let logsTruncated = false;
    try {
      const logJson = new vm.Script('globalThis.__mcCollectBlueprintLogs()').runInContext(ctx, {
        timeout: 100,
      }) as unknown;
      if (typeof logJson === 'string') {
        const parsedLogs = JSON.parse(logJson) as {
          logs?: readonly string[];
          logsTruncated?: boolean;
        };
        if (Array.isArray(parsedLogs.logs)) logs = parsedLogs.logs;
        logsTruncated = parsedLogs.logsTruncated === true;
      }
    } catch {
      /* ignore */
    }
    return {
      ok: false,
      logs,
      logsTruncated,
      error: formatThrownError(err),
    };
  }
}

if (parentPort !== null && workerData !== undefined && workerData !== null) {
  const payload = workerData as BlueprintDraftWorkerInput;
  const result = executeBlueprintDraftInVm(payload);
  parentPort.postMessage(result);
}
