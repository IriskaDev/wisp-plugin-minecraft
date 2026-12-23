/**
 * Isolated OpenCV WASM (`@techstark/opencv-js`) + VM Sandbox Worker for fast RGB-D vision patterns.
 *
 * Keeps OpenCV WASM initialized once per worker lifetime (~400ms cold start, ~5-25ms per run),
 * executes model-authored pattern functions inside `vm.createContext` with
 * `codeGeneration: { strings: false, wasm: false }` and strict timeout, and automatically
 * deletes every allocated `cv.Mat` / `cv.MatVector` after each run to prevent WASM memory leaks.
 */

import { parentPort } from 'node:worker_threads';
import vm from 'node:vm';

if (!parentPort) {
  throw new Error('cv-worker.mjs must run inside worker_threads');
}

let cvInstance = null;
let cvInitPromise = null;

async function initOpenCv() {
  if (cvInstance !== null) return;
  if (cvInitPromise !== null) {
    await cvInitPromise;
    return;
  }
  cvInitPromise = (async () => {
    const mod = await import('@techstark/opencv-js');
    const raw = mod.default ?? mod;
    if (typeof raw.Mat === 'function') {
      cvInstance = raw;
      return;
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('OpenCV WASM init timeout')), 20_000);
      raw.onRuntimeInitialized = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    cvInstance = raw;
  })();
  await cvInitPromise;
}

function computeCameraBasis(yaw, pitch) {
  const clampedPitch = Math.max(-Math.PI * 0.495, Math.min(Math.PI * 0.495, pitch));
  const cosP = Math.cos(clampedPitch);
  const fx = -Math.sin(yaw) * cosP;
  const fy = Math.sin(clampedPitch);
  const fz = -Math.cos(yaw) * cosP;
  const fLen = Math.hypot(fx, fy, fz) || 1;
  const forward = { x: fx / fLen, y: fy / fLen, z: fz / fLen };

  const rxRaw = -forward.z;
  const rzRaw = forward.x;
  const rLen = Math.hypot(rxRaw, rzRaw);
  const right = rLen > 1e-6 ? { x: rxRaw / rLen, y: 0, z: rzRaw / rLen } : { x: 1, y: 0, z: 0 };

  const ux = right.y * forward.z - right.z * forward.y;
  const uy = right.z * forward.x - right.x * forward.z;
  const uz = right.x * forward.y - right.y * forward.x;
  const uLen = Math.hypot(ux, uy, uz) || 1;
  return { forward, right, up: { x: ux / uLen, y: uy / uLen, z: uz / uLen } };
}

function makeFrameApi(payload) {
  const { width, height, pose } = payload;
  const rgba = new Uint8Array(payload.rgba);
  const depth = new Float32Array(payload.depth);
  const prevRgba = payload.prevRgba ? new Uint8Array(payload.prevRgba) : null;
  const prevDepth = payload.prevDepth ? new Float32Array(payload.prevDepth) : null;
  const basis = computeCameraBasis(pose.yaw, pose.pitch);
  const aspect = width / Math.max(1, height);
  const tanHalfY = Math.tan(((pose.fov || 75) * Math.PI) / 360);
  const tanHalfX = tanHalfY * aspect;

  const depthAt = (x, y) => {
    const ix = Math.max(0, Math.min(width - 1, Math.round(Number(x) || 0)));
    const iy = Math.max(0, Math.min(height - 1, Math.round(Number(y) || 0)));
    return depth[iy * width + ix] ?? Number.POSITIVE_INFINITY;
  };

  const depthRegionStats = (x, y, w, h) => {
    const x0 = Math.max(0, Math.min(width - 1, Math.floor(Number(x) || 0)));
    const y0 = Math.max(0, Math.min(height - 1, Math.floor(Number(y) || 0)));
    const x1 = Math.max(x0 + 1, Math.min(width, Math.ceil(x0 + Math.max(1, Number(w) || 1))));
    const y1 = Math.max(y0 + 1, Math.min(height, Math.ceil(y0 + Math.max(1, Number(h) || 1))));
    const samples = [];
    let totalCount = 0;
    let sum = 0;
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (let py = y0; py < y1; py += 1) {
      const row = py * width;
      for (let px = x0; px < x1; px += 1) {
        totalCount += 1;
        const d = depth[row + px];
        if (Number.isFinite(d) && d > 0) {
          samples.push(d);
          sum += d;
          if (d < min) min = d;
          if (d > max) max = d;
        }
      }
    }
    if (samples.length === 0) {
      return { min: null, median: null, mean: null, max: null, hitCount: 0, totalCount, validRatio: 0 };
    }
    samples.sort((a, b) => a - b);
    const mid = samples.length >> 1;
    const median = samples.length % 2 === 1 ? samples[mid] : (samples[mid - 1] + samples[mid]) * 0.5;
    return {
      min: Number(min.toFixed(2)),
      median: Number(median.toFixed(2)),
      mean: Number((sum / samples.length).toFixed(2)),
      max: Number(max.toFixed(2)),
      hitCount: samples.length,
      totalCount,
      validRatio: Number((samples.length / Math.max(1, totalCount)).toFixed(3)),
    };
  };

  const projectPixelToWorld = (px, py) => {
    const ix = Math.max(0, Math.min(width - 1, Math.round(Number(px) || 0)));
    const iy = Math.max(0, Math.min(height - 1, Math.round(Number(py) || 0)));
    const d = depth[iy * width + ix];
    if (!Number.isFinite(d) || d <= 0) {
      return { hit: false, distance: Number.POSITIVE_INFINITY, x: null, y: null, z: null };
    }
    const ndcX = ((ix + 0.5) / width) * 2 - 1;
    const ndcY = 1 - ((iy + 0.5) / height) * 2;
    const dx = basis.forward.x + ndcX * tanHalfX * basis.right.x + ndcY * tanHalfY * basis.up.x;
    const dy = basis.forward.y + ndcX * tanHalfX * basis.right.y + ndcY * tanHalfY * basis.up.y;
    const dz = basis.forward.z + ndcX * tanHalfX * basis.right.z + ndcY * tanHalfY * basis.up.z;
    const len = Math.hypot(dx, dy, dz) || 1;
    return {
      hit: true,
      distance: Number(d.toFixed(2)),
      x: Number((pose.origin.x + (dx / len) * d).toFixed(2)),
      y: Number((pose.origin.y + (dy / len) * d).toFixed(2)),
      z: Number((pose.origin.z + (dz / len) * d).toFixed(2)),
    };
  };

  return Object.freeze({
    width,
    height,
    pose: Object.freeze({
      origin: Object.freeze({ ...pose.origin }),
      yaw: pose.yaw,
      pitch: pose.pitch,
      fov: pose.fov,
      cameraMode: pose.cameraMode,
    }),
    rgba,
    depth,
    prevRgba,
    prevDepth,
    depthAt,
    depthRegionStats,
    projectPixelToWorld,
  });
}

function makeCvArena(cv) {
  const tracked = [];
  const track = (obj) => {
    if (obj && typeof obj.delete === 'function') {
      tracked.push(obj);
    }
    return obj;
  };
  const cleanup = () => {
    for (let i = tracked.length - 1; i >= 0; i -= 1) {
      const item = tracked[i];
      try {
        if (item && typeof item.isDeleted === 'function' && !item.isDeleted()) {
          item.delete();
        } else if (item && typeof item.delete === 'function') {
          item.delete();
        }
      } catch {
        // Already deleted
      }
    }
    tracked.length = 0;
  };

  const matFromRgba = (rgba, width, height) => {
    const m = track(new cv.Mat(height, width, cv.CV_8UC4));
    m.data.set(rgba);
    return m;
  };

  const matFromDepth = (depth, width, height, maxDist = 40) => {
    const m = track(new cv.Mat(height, width, cv.CV_8UC1));
    const out = m.data;
    const maxD = Math.max(1, Number(maxDist) || 40);
    for (let i = 0; i < width * height; i += 1) {
      const d = depth[i];
      if (!Number.isFinite(d) || d <= 0 || d > maxD) {
        out[i] = 0;
      } else {
        out[i] = Math.max(1, Math.min(255, Math.round((1 - d / maxD) * 255)));
      }
    }
    return m;
  };

  const depthMask = (depth, width, height, minDist = 0.2, maxDist = 20) => {
    const m = track(new cv.Mat(height, width, cv.CV_8UC1));
    const out = m.data;
    const lo = Number(minDist) || 0;
    const hi = Number(maxDist) || 40;
    for (let i = 0; i < width * height; i += 1) {
      const d = depth[i];
      out[i] = Number.isFinite(d) && d >= lo && d <= hi ? 255 : 0;
    }
    return m;
  };

  const hsvMask = (rgbaMat, lowerHsv, upperHsv) => {
    const rgb = track(new cv.Mat());
    const hsv = track(new cv.Mat());
    const mask = track(new cv.Mat());
    cv.cvtColor(rgbaMat, rgb, cv.COLOR_RGBA2RGB);
    cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
    const lo = track(
      new cv.Mat(hsv.rows, hsv.cols, hsv.type(), [
        Number(lowerHsv[0] ?? 0),
        Number(lowerHsv[1] ?? 0),
        Number(lowerHsv[2] ?? 0),
        0,
      ]),
    );
    const hi = track(
      new cv.Mat(hsv.rows, hsv.cols, hsv.type(), [
        Number(upperHsv[0] ?? 180),
        Number(upperHsv[1] ?? 255),
        Number(upperHsv[2] ?? 255),
        255,
      ]),
    );
    cv.inRange(hsv, lo, hi, mask);
    return mask;
  };

  const findContoursSummary = (binaryMat, opts = {}) => {
    const minArea = Number(opts.minArea ?? 25);
    const maxCount = Math.max(1, Math.min(80, Number(opts.maxCount ?? 30)));
    const contours = track(new cv.MatVector());
    const hierarchy = track(new cv.Mat());
    const work = track(binaryMat.clone());
    cv.findContours(work, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    const items = [];
    for (let i = 0; i < contours.size(); i += 1) {
      const cnt = track(contours.get(i));
      const area = cv.contourArea(cnt);
      if (area < minArea) continue;
      const rect = cv.boundingRect(cnt);
      const perimeter = cv.arcLength(cnt, true);
      items.push({
        x: rect.x,
        y: rect.y,
        w: rect.width,
        h: rect.height,
        cx: Math.round(rect.x + rect.width * 0.5),
        cy: Math.round(rect.y + rect.height * 0.5),
        area: Math.round(area),
        perimeter: Number(perimeter.toFixed(1)),
        aspectRatio: Number((rect.width / Math.max(1, rect.height)).toFixed(2)),
      });
    }
    items.sort((a, b) => b.area - a.area);
    return items.slice(0, maxCount);
  };

  const findLinesSummary = (edgeMat, opts = {}) => {
    const threshold = Number(opts.threshold ?? 45);
    const minLineLength = Number(opts.minLineLength ?? 24);
    const maxLineGap = Number(opts.maxLineGap ?? 8);
    const maxCount = Math.max(1, Math.min(120, Number(opts.maxCount ?? 50)));
    const lines = track(new cv.Mat());
    cv.HoughLinesP(edgeMat, lines, 1, Math.PI / 180, threshold, minLineLength, maxLineGap);
    const out = [];
    for (let i = 0; i < lines.rows; i += 1) {
      const x1 = lines.data32S[i * 4];
      const y1 = lines.data32S[i * 4 + 1];
      const x2 = lines.data32S[i * 4 + 2];
      const y2 = lines.data32S[i * 4 + 3];
      const length = Math.hypot(x2 - x1, y2 - y1);
      const angleDeg = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
      out.push({
        x1,
        y1,
        x2,
        y2,
        length: Number(length.toFixed(1)),
        angleDeg: Number(angleDeg.toFixed(1)),
      });
    }
    out.sort((a, b) => b.length - a.length);
    return out.slice(0, maxCount);
  };

  const api = Object.freeze({
    // Managed constructors (auto-cleaned on exit)
    mat: (rows = 0, cols = 0, type = cv.CV_8UC1, scalar) =>
      rows > 0 && cols > 0
        ? track(scalar !== undefined ? new cv.Mat(rows, cols, type, scalar) : new cv.Mat(rows, cols, type))
        : track(new cv.Mat()),
    matVector: () => track(new cv.MatVector()),
    matFromRgba,
    matFromDepth,
    depthMask,
    hsvMask,
    findContoursSummary,
    findLinesSummary,
    size: (w, h) => new cv.Size(w, h),
    point: (x, y) => new cv.Point(x, y),
    rect: (x, y, w, h) => new cv.Rect(x, y, w, h),
    scalar: (a = 0, b = 0, c = 0, d = 0) => new cv.Scalar(a, b, c, d),
    getStructuringElement: (shape, ksize) => track(cv.getStructuringElement(shape, ksize)),

    // Real OpenCV WASM operations
    cvtColor: (...args) => cv.cvtColor(...args),
    GaussianBlur: (...args) => cv.GaussianBlur(...args),
    medianBlur: (...args) => cv.medianBlur(...args),
    Canny: (...args) => cv.Canny(...args),
    Sobel: (...args) => cv.Sobel(...args),
    Laplacian: (...args) => cv.Laplacian(...args),
    threshold: (...args) => cv.threshold(...args),
    adaptiveThreshold: (...args) => cv.adaptiveThreshold(...args),
    inRange: (...args) => cv.inRange(...args),
    morphologyEx: (...args) => cv.morphologyEx(...args),
    dilate: (...args) => cv.dilate(...args),
    erode: (...args) => cv.erode(...args),
    findContours: (...args) => cv.findContours(...args),
    contourArea: (...args) => cv.contourArea(...args),
    arcLength: (...args) => cv.arcLength(...args),
    boundingRect: (...args) => cv.boundingRect(...args),
    HoughLinesP: (...args) => cv.HoughLinesP(...args),
    connectedComponentsWithStats: (...args) => cv.connectedComponentsWithStats(...args),
    absdiff: (...args) => cv.absdiff(...args),
    bitwise_and: (...args) => cv.bitwise_and(...args),
    bitwise_or: (...args) => cv.bitwise_or(...args),
    bitwise_not: (...args) => cv.bitwise_not(...args),
    countNonZero: (...args) => cv.countNonZero(...args),
    meanStdDev: (...args) => cv.meanStdDev(...args),
    minMaxLoc: (...args) => cv.minMaxLoc(...args),
    resize: (...args) => cv.resize(...args),

    // Key OpenCV constants
    CV_8UC1: cv.CV_8UC1,
    CV_8UC3: cv.CV_8UC3,
    CV_8UC4: cv.CV_8UC4,
    CV_16S: cv.CV_16S,
    CV_32F: cv.CV_32F,
    COLOR_RGBA2GRAY: cv.COLOR_RGBA2GRAY,
    COLOR_RGBA2RGB: cv.COLOR_RGBA2RGB,
    COLOR_RGB2HSV: cv.COLOR_RGB2HSV,
    COLOR_RGB2GRAY: cv.COLOR_RGB2GRAY,
    THRESH_BINARY: cv.THRESH_BINARY,
    THRESH_BINARY_INV: cv.THRESH_BINARY_INV,
    THRESH_OTSU: cv.THRESH_OTSU,
    ADAPTIVE_THRESH_GAUSSIAN_C: cv.ADAPTIVE_THRESH_GAUSSIAN_C,
    RETR_EXTERNAL: cv.RETR_EXTERNAL,
    RETR_LIST: cv.RETR_LIST,
    CHAIN_APPROX_SIMPLE: cv.CHAIN_APPROX_SIMPLE,
    MORPH_OPEN: cv.MORPH_OPEN,
    MORPH_CLOSE: cv.MORPH_CLOSE,
    MORPH_GRADIENT: cv.MORPH_GRADIENT,
    MORPH_RECT: cv.MORPH_RECT,
    MORPH_ELLIPSE: cv.MORPH_ELLIPSE,
  });

  return { api, cleanup };
}

function makeDrawRecorder(maxCommands = 256) {
  const commands = [];
  const push = (cmd) => {
    if (commands.length < maxCommands) commands.push(cmd);
  };
  const api = Object.freeze({
    rect: (x, y, w, h, color = 'lime', thickness = 2) =>
      push({ kind: 'rect', x: Number(x) || 0, y: Number(y) || 0, w: Number(w) || 0, h: Number(h) || 0, color: String(color), thickness: Number(thickness) || 2 }),
    fillRect: (x, y, w, h, color = 'rgba') =>
      push({ kind: 'fillRect', x: Number(x) || 0, y: Number(y) || 0, w: Number(w) || 0, h: Number(h) || 0, color: String(color) }),
    line: (x1, y1, x2, y2, color = 'cyan', thickness = 1) =>
      push({ kind: 'line', x1: Number(x1) || 0, y1: Number(y1) || 0, x2: Number(x2) || 0, y2: Number(y2) || 0, color: String(color), thickness: Number(thickness) || 1 }),
    circle: (cx, cy, radius, color = 'yellow', thickness = 2) =>
      push({ kind: 'circle', cx: Number(cx) || 0, cy: Number(cy) || 0, radius: Number(radius) || 4, color: String(color), thickness: Number(thickness) || 2 }),
    text: (x, y, text, color = 'white') =>
      push({ kind: 'text', x: Number(x) || 0, y: Number(y) || 0, text: String(text).slice(0, 64), color: String(color) }),
    depthHeatmap: (alpha = 0.45, maxDist = 40) =>
      push({ kind: 'depthHeatmap', alpha: Math.max(0.05, Math.min(1, Number(alpha) || 0.45)), maxDist: Number(maxDist) || 40 }),
  });
  return { api, commands };
}

function toSafeJson(value, depth = 0) {
  if (depth > 8) return '[max-depth]';
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => toSafeJson(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (count >= 64) break;
      out[k] = toSafeJson(v, depth + 1);
      count += 1;
    }
    return out;
  }
  return String(value);
}

parentPort.on('message', async (msg) => {
  const { id, type } = msg;
  if (type === 'ping') {
    try {
      await initOpenCv();
      parentPort.postMessage({ id, ok: true, data: { ready: true } });
    } catch (err) {
      parentPort.postMessage({
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (type !== 'run') return;

  const t0 = performance.now();
  let arena = null;
  try {
    await initOpenCv();
    arena = makeCvArena(cvInstance);
    const frameApi = makeFrameApi(msg.frame);
    const drawRec = makeDrawRecorder();
    const params = msg.params && typeof msg.params === 'object' ? structuredClone(msg.params) : {};
    const timeoutMs = Math.max(100, Math.min(4000, Number(msg.timeoutMs) || 1500));

    const sandbox = Object.create(null);
    sandbox.Math = Math;
    sandbox.Number = Number;
    sandbox.String = String;
    sandbox.Boolean = Boolean;
    sandbox.Array = Array;
    sandbox.Object = Object;
    sandbox.JSON = JSON;
    sandbox.Uint8Array = Uint8Array;
    sandbox.Float32Array = Float32Array;
    sandbox.Int32Array = Int32Array;
    sandbox.isFinite = Number.isFinite;
    sandbox.isNaN = Number.isNaN;
    sandbox.parseInt = Number.parseInt;
    sandbox.parseFloat = Number.parseFloat;
    sandbox.__frame = frameApi;
    sandbox.__cv = arena.api;
    sandbox.__draw = drawRec.api;
    sandbox.__params = params;

    const context = vm.createContext(sandbox, {
      name: 'wisp-vision-cv-sandbox',
      codeGeneration: { strings: false, wasm: false },
    });

    const wrapped = `"use strict";
const __patternFn = (function() {
${msg.code}
  if (typeof run === 'function') return run;
  if (typeof detect === 'function') return detect;
  throw new Error('Vision pattern must define function run(frame, cv, draw, params)');
})();
__patternFn(__frame, __cv, __draw, __params);`;

    const rawResult = vm.runInContext(wrapped, context, {
      timeout: timeoutMs,
      filename: `vision-pattern:${msg.patternName || 'inline'}.js`,
    });

    const jsonResult = toSafeJson(rawResult);
    parentPort.postMessage({
      id,
      ok: true,
      data: {
        result: jsonResult,
        drawCommands: drawRec.commands,
        durationMs: Math.round(performance.now() - t0),
      },
    });
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (arena !== null) arena.cleanup();
  }
});
