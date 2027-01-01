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
    var noTouchZones = Array.isArray(t.noTouchZones)
      ? t.noTouchZones
      : (Array.isArray(parsedInput.noTouchZones) ? parsedInput.noTouchZones : []);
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
    t.isNoTouch = function (x, y, z) {
      var ix = Math.floor(Number(x));
      var iy = Math.floor(Number(y));
      var iz = Math.floor(Number(z));
      for (var i = 0; i < noTouchZones.length; i += 1) {
        var zObj = noTouchZones[i];
        if (!zObj || !zObj.min || !zObj.max) continue;
        if (
          ix >= zObj.min.x && ix <= zObj.max.x &&
          iy >= zObj.min.y && iy <= zObj.max.y &&
          iz >= zObj.min.z && iz <= zObj.max.z
        ) {
          return true;
        }
      }
      return false;
    };
    t.isProtected = function (x, y, z) {
      var k = Math.floor(Number(x)) + "," + Math.floor(Number(y)) + "," + Math.floor(Number(z));
      return protSet.has(k) || t.isNoTouch(x, y, z);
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
    var frameBox = function (x0, y0, z0, x1, y1, z1, itemName, opts) {
      var ax0 = Math.floor(Math.min(Number(x0), Number(x1)));
      var ax1 = Math.floor(Math.max(Number(x0), Number(x1)));
      var ay0 = Math.floor(Math.min(Number(y0), Number(y1)));
      var ay1 = Math.floor(Math.max(Number(y0), Number(y1)));
      var az0 = Math.floor(Math.min(Number(z0), Number(z1)));
      var az1 = Math.floor(Math.max(Number(z0), Number(z1)));
      var o = opts && typeof opts === "object" ? opts : {};
      var role = o.role || "wall";
      var includeBottom = o.includeBottom === true;
      var midStep = _isFinite(Number(o.midStep)) && Number(o.midStep) >= 2 ? Math.floor(Number(o.midStep)) : 0;
      var seen = Object.create(null);
      var out = [];
      var put = function (x, y, z, axis) {
        var k = x + "," + y + "," + z;
        if (seen[k]) return;
        seen[k] = true;
        out.push({ x: x, y: y, z: z, itemName: String(itemName), role: role, axis: axis });
      };
      var xs = [ax0, ax1];
      var zs = [az0, az1];
      if (midStep > 0) {
        for (var mx = ax0 + midStep; mx < ax1; mx += midStep) xs.push(mx);
        for (var mz = az0 + midStep; mz < az1; mz += midStep) zs.push(mz);
      }
      for (var xi = 0; xi < xs.length; xi += 1) {
        for (var y = ay0; y <= ay1; y += 1) {
          put(xs[xi], y, az0, "y");
          put(xs[xi], y, az1, "y");
        }
      }
      for (var zi = 0; zi < zs.length; zi += 1) {
        for (var y2 = ay0; y2 <= ay1; y2 += 1) {
          put(ax0, y2, zs[zi], "y");
          put(ax1, y2, zs[zi], "y");
        }
      }
      var ys = includeBottom && ay1 > ay0 ? [ay0, ay1] : [ay1];
      for (var yi = 0; yi < ys.length; yi += 1) {
        var by = ys[yi];
        for (var bx = ax0 + 1; bx < ax1; bx += 1) {
          put(bx, by, az0, "x");
          put(bx, by, az1, "x");
        }
        for (var bz = az0 + 1; bz < az1; bz += 1) {
          put(ax0, by, bz, "z");
          put(ax1, by, bz, "z");
        }
      }
      return out;
    };
    var gableRoof = function (opts) {
      var o = opts && typeof opts === "object" ? opts : {};
      var ax0 = Math.floor(Math.min(Number(o.x0), Number(o.x1)));
      var ax1 = Math.floor(Math.max(Number(o.x0), Number(o.x1)));
      var az0 = Math.floor(Math.min(Number(o.z0), Number(o.z1)));
      var az1 = Math.floor(Math.max(Number(o.z0), Number(o.z1)));
      var yBase = Math.floor(Number(o.yBase));
      var ridgeAxis = o.ridgeAxis === "x" ? "x" : "z";
      var stairItem = String(o.stairItem || "spruce_stairs");
      var slabItem = o.slabItem ? String(o.slabItem) : stairItem.replace(/_stairs$/, "_slab");
      var backingItem = o.backingItem ? String(o.backingItem) : stairItem.replace(/_stairs$/, "_planks");
      var gableItem = o.gableItem ? String(o.gableItem) : backingItem;
      var overhang = o.overhang === 0 || o.overhang === false ? 0 : 1;
      var cornice = o.cornice !== false;
      var map = Object.create(null);
      var setB = function (x, y, z, itemName, role, extra, overwrite) {
        var k = x + "," + y + "," + z;
        if (!overwrite && map[k]) return;
        var blk = { x: x, y: y, z: z, itemName: String(itemName), role: role };
        if (extra) {
          if (extra.facing) blk.facing = extra.facing;
          if (extra.half) blk.half = extra.half;
          if (extra.axis) blk.axis = extra.axis;
        }
        map[k] = blk;
      };
      var rx0 = ax0 - overhang, rx1 = ax1 + overhang;
      var rz0 = az0 - overhang, rz1 = az1 + overhang;
      if (ridgeAxis === "z") {
        var step = 0;
        var lx = rx0, rx = rx1;
        while (lx <= rx) {
          var y = yBase + step;
          if (lx === rx) {
            if (step > 0) {
              for (var z0 = rz0; z0 <= rz1; z0 += 1) {
                setB(lx, y - 1, z0, backingItem, "roof", null, false);
              }
            }
            for (var z1 = rz0; z1 <= rz1; z1 += 1) {
              setB(lx, y, z1, slabItem, "roof", { half: "bottom" }, true);
            }
            if (step > 0) {
              for (var gy = yBase; gy < y; gy += 1) {
                setB(lx, gy, az0, gableItem, "wall", null, true);
                setB(lx, gy, az1, gableItem, "wall", null, true);
              }
            }
            break;
          }
          for (var z = rz0; z <= rz1; z += 1) {
            if (step > 0) {
              setB(lx, y - 1, z, backingItem, "roof", null, false);
              setB(rx, y - 1, z, backingItem, "roof", null, false);
            }
            setB(lx, y, z, stairItem, "roof", { facing: "east", half: "bottom" }, true);
            setB(rx, y, z, stairItem, "roof", { facing: "west", half: "bottom" }, true);
          }
          if (cornice && overhang > 0 && step > 0) {
            setB(lx, y - 1, rz0, stairItem, "roof", { facing: "west", half: "top" }, true);
            setB(lx, y - 1, rz1, stairItem, "roof", { facing: "west", half: "top" }, true);
            setB(rx, y - 1, rz0, stairItem, "roof", { facing: "east", half: "top" }, true);
            setB(rx, y - 1, rz1, stairItem, "roof", { facing: "east", half: "top" }, true);
          }
          if (step > 0) {
            for (var gy2 = yBase; gy2 < y; gy2 += 1) {
              setB(lx, gy2, az0, gableItem, "wall", null, true);
              setB(lx, gy2, az1, gableItem, "wall", null, true);
              setB(rx, gy2, az0, gableItem, "wall", null, true);
              setB(rx, gy2, az1, gableItem, "wall", null, true);
            }
          }
          lx += 1;
          rx -= 1;
          step += 1;
        }
      } else {
        var stepZ = 0;
        var lz = rz0, rz = rz1;
        while (lz <= rz) {
          var yz = yBase + stepZ;
          if (lz === rz) {
            if (stepZ > 0) {
              for (var x0 = rx0; x0 <= rx1; x0 += 1) {
                setB(x0, yz - 1, lz, backingItem, "roof", null, false);
              }
            }
            for (var x1 = rx0; x1 <= rx1; x1 += 1) {
              setB(x1, yz, lz, slabItem, "roof", { half: "bottom" }, true);
            }
            if (stepZ > 0) {
              for (var gy3 = yBase; gy3 < yz; gy3 += 1) {
                setB(ax0, gy3, lz, gableItem, "wall", null, true);
                setB(ax1, gy3, lz, gableItem, "wall", null, true);
              }
            }
            break;
          }
          for (var x = rx0; x <= rx1; x += 1) {
            if (stepZ > 0) {
              setB(x, yz - 1, lz, backingItem, "roof", null, false);
              setB(x, yz - 1, rz, backingItem, "roof", null, false);
            }
            setB(x, yz, lz, stairItem, "roof", { facing: "south", half: "bottom" }, true);
            setB(x, yz, rz, stairItem, "roof", { facing: "north", half: "bottom" }, true);
          }
          if (cornice && overhang > 0 && stepZ > 0) {
            setB(rx0, yz - 1, lz, stairItem, "roof", { facing: "north", half: "top" }, true);
            setB(rx1, yz - 1, lz, stairItem, "roof", { facing: "north", half: "top" }, true);
            setB(rx0, yz - 1, rz, stairItem, "roof", { facing: "south", half: "top" }, true);
            setB(rx1, yz - 1, rz, stairItem, "roof", { facing: "south", half: "top" }, true);
          }
          if (stepZ > 0) {
            for (var gy4 = yBase; gy4 < yz; gy4 += 1) {
              setB(ax0, gy4, lz, gableItem, "wall", null, true);
              setB(ax1, gy4, lz, gableItem, "wall", null, true);
              setB(ax0, gy4, rz, gableItem, "wall", null, true);
              setB(ax1, gy4, rz, gableItem, "wall", null, true);
            }
          }
          lz += 1;
          rz -= 1;
          stepZ += 1;
        }
      }
      var res = [];
      for (var mk in map) res.push(map[mk]);
      return res;
    };
    var pyramidRoof = function (opts) {
      var o = opts && typeof opts === "object" ? opts : {};
      var ax0 = Math.floor(Math.min(Number(o.x0), Number(o.x1)));
      var ax1 = Math.floor(Math.max(Number(o.x0), Number(o.x1)));
      var az0 = Math.floor(Math.min(Number(o.z0), Number(o.z1)));
      var az1 = Math.floor(Math.max(Number(o.z0), Number(o.z1)));
      var yBase = Math.floor(Number(o.yBase));
      var stairItem = String(o.stairItem || "spruce_stairs");
      var slabItem = o.slabItem ? String(o.slabItem) : stairItem.replace(/_stairs$/, "_slab");
      var backingItem = o.backingItem ? String(o.backingItem) : stairItem.replace(/_stairs$/, "_planks");
      var overhang = o.overhang === 0 || o.overhang === false ? 0 : 1;
      var rx0 = ax0 - overhang, rx1 = ax1 + overhang;
      var rz0 = az0 - overhang, rz1 = az1 + overhang;
      var map = Object.create(null);
      var setP = function (x, y, z, itemName, role, extra, overwrite) {
        var k = x + "," + y + "," + z;
        if (!overwrite && map[k]) return;
        var blk = { x: x, y: y, z: z, itemName: String(itemName), role: role };
        if (extra) {
          if (extra.facing) blk.facing = extra.facing;
          if (extra.half) blk.half = extra.half;
        }
        map[k] = blk;
      };
      var step = 0;
      var lx0 = rx0, lx1 = rx1, lz0 = rz0, lz1 = rz1;
      while (lx0 <= lx1 && lz0 <= lz1) {
        var y = yBase + step;
        if (lx0 === lx1 || lz0 === lz1) {
          for (var rz = lz0; rz <= lz1; rz += 1) {
            for (var rx = lx0; rx <= lx1; rx += 1) {
              if (step > 0) setP(rx, y - 1, rz, backingItem, "roof", null, false);
              setP(rx, y, rz, slabItem, "roof", { half: "bottom" }, true);
            }
          }
          break;
        }
        for (var x = lx0; x <= lx1; x += 1) {
          if (step > 0) {
            setP(x, y - 1, lz0, backingItem, "roof", null, false);
            setP(x, y - 1, lz1, backingItem, "roof", null, false);
          }
          var northFace = (x === lx0 && lx1 - lx0 >= lz1 - lz0) ? "east" : (x === lx1 && lx1 - lx0 >= lz1 - lz0) ? "west" : "south";
          var southFace = (x === lx0 && lx1 - lx0 >= lz1 - lz0) ? "east" : (x === lx1 && lx1 - lx0 >= lz1 - lz0) ? "west" : "north";
          setP(x, y, lz0, stairItem, "roof", { facing: northFace, half: "bottom" }, true);
          setP(x, y, lz1, stairItem, "roof", { facing: southFace, half: "bottom" }, true);
        }
        for (var z = lz0 + 1; z < lz1; z += 1) {
          if (step > 0) {
            setP(lx0, y - 1, z, backingItem, "roof", null, false);
            setP(lx1, y - 1, z, backingItem, "roof", null, false);
          }
          setP(lx0, y, z, stairItem, "roof", { facing: "east", half: "bottom" }, true);
          setP(lx1, y, z, stairItem, "roof", { facing: "west", half: "bottom" }, true);
        }
        lx0 += 1; lx1 -= 1; lz0 += 1; lz1 -= 1;
        step += 1;
      }
      var res = [];
      for (var pk in map) res.push(map[pk]);
      return res;
    };
    var archSpan = function (opts) {
      var o = opts && typeof opts === "object" ? opts : {};
      var ax0 = Math.floor(Math.min(Number(o.x0), Number(o.x1)));
      var ax1 = Math.floor(Math.max(Number(o.x0), Number(o.x1)));
      var az0 = Math.floor(Math.min(Number(o.z0), Number(o.z1)));
      var az1 = Math.floor(Math.max(Number(o.z0), Number(o.z1)));
      var yBase = Math.floor(Number(o.yBase));
      var rise = _isFinite(Number(o.rise)) ? Math.max(0, Math.min(12, Math.floor(Number(o.rise)))) : 2;
      var spanAxis = o.spanAxis === "z" ? "z" : "x";
      var deckItem = String(o.deckItem || "stone_bricks");
      var archItem = o.archItem ? String(o.archItem) : deckItem;
      var role = o.role || "floor";
      var t0 = spanAxis === "x" ? ax0 : az0;
      var t1 = spanAxis === "x" ? ax1 : az1;
      var w0 = spanAxis === "x" ? az0 : ax0;
      var w1 = spanAxis === "x" ? az1 : ax1;
      var span = Math.max(1, t1 - t0);
      var map = Object.create(null);
      var putA = function (t, y, w, itemName, r) {
        var x = spanAxis === "x" ? t : w;
        var z = spanAxis === "x" ? w : t;
        map[x + "," + y + "," + z] = { x: x, y: y, z: z, itemName: String(itemName), role: r };
      };
      var prevY = null;
      for (var t = t0; t <= t1; t += 1) {
        var u = (t - t0) / span;
        var h = Math.round(rise * 4 * u * (1 - u));
        var yDeck = yBase + h;
        var yFrom = prevY === null ? yDeck : Math.min(prevY, yDeck);
        var yTo = prevY === null ? yDeck : Math.max(prevY, yDeck);
        for (var w = w0; w <= w1; w += 1) {
          putA(t, yDeck, w, deckItem, role);
          for (var fy = yFrom; fy < yTo; fy += 1) {
            putA(t, fy, w, archItem, "foundation");
          }
          if ((w === w0 || w === w1) && h > 0) {
            var yArchEdge = Math.max(yBase, yDeck - 1);
            putA(t, yArchEdge, w, archItem, "foundation");
          }
        }
        prevY = yDeck;
      }
      var res = [];
      for (var ak in map) res.push(map[ak]);
      return res;
    };
    parsedInput.kit = _freeze({
      flipFacing: flipFacing,
      mirrorX: function (blocks, cx, opts) { return mirrorAxis(blocks, cx, "x", opts && opts.includeOriginals); },
      mirrorZ: function (blocks, cz, opts) { return mirrorAxis(blocks, cz, "z", opts && opts.includeOriginals); },
      fillBox: fillBox,
      columnToGround: columnToGround,
      diffAgainstExisting: diffAgainstExisting,
      frameBox: frameBox,
      gableRoof: gableRoof,
      pyramidRoof: pyramidRoof,
      archSpan: archSpan,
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
