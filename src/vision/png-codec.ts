/**
 * Zero-dependency pure-TypeScript PNG encoder + RGBA annotation/depth-overlay canvas.
 *
 * Uses `node:zlib.deflateSync` so both real rendered frames and OpenCV annotated overlays
 * encode cleanly to PNG on Windows/Linux/macOS with zero native canvas dependencies.
 */

import { deflateSync } from 'node:zlib';

import { computeDepthRegionStats } from './types.js';

// ---------------------------------------------------------------------------
// Fast CRC32 & PNG Encoder (RGBA8 -> PNG Buffer)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array, offset = 0, length = buf.length - offset): number {
  let c = 0xffffffff;
  const end = offset + length;
  for (let i = offset; i < end; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const len = data.length;
  const out = Buffer.allocUnsafe(12 + len);
  out.writeUInt32BE(len, 0);
  out.write(type, 4, 4, 'ascii');
  if (len > 0) {
    Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  }
  const crc = crc32(out, 4, 4 + len);
  out.writeUInt32BE(crc, 8 + len);
  return out;
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Encode top-to-bottom RGBA8 pixels (`width * height * 4`) to a valid PNG Buffer. */
export function encodeRgbaToPng(
  rgba: Uint8Array,
  width: number,
  height: number,
  compressionLevel = 4,
): Buffer {
  const rowBytes = width * 4;
  const raw = Buffer.allocUnsafe((rowBytes + 1) * height);

  // Use Sub filter (type 1) on every scanline — fast and compresses blocky MC images well.
  for (let y = 0; y < height; y += 1) {
    const srcRow = y * rowBytes;
    const dstRow = y * (rowBytes + 1);
    raw[dstRow] = 1; // PNG filter type: Sub
    for (let x = 0; x < rowBytes; x += 1) {
      const cur = rgba[srcRow + x] ?? 0;
      const left = x >= 4 ? (rgba[srcRow + x - 4] ?? 0) : 0;
      raw[dstRow + 1 + x] = (cur - left) & 0xff;
    }
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const compressed = deflateSync(raw, { level: compressionLevel });
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// 5x7 Pixel Bitmap Font (ASCII printable 32..126) for crisp overlay labels
// ---------------------------------------------------------------------------

const FONT_5X7: Readonly<Record<string, readonly number[]>> = {
  ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
  '!': [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
  '#': [0x0a, 0x1f, 0x0a, 0x0a, 0x1f, 0x0a, 0x00],
  '%': [0x18, 0x19, 0x02, 0x04, 0x08, 0x13, 0x03],
  '(': [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
  ')': [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
  '+': [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
  ',': [0x00, 0x00, 0x00, 0x00, 0x04, 0x04, 0x08],
  '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x06, 0x06],
  '/': [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
  '0': [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  '1': [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  '2': [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
  '3': [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
  '4': [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  '5': [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  '6': [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  '7': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  '8': [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  '9': [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  ':': [0x00, 0x06, 0x06, 0x00, 0x06, 0x06, 0x00],
  '<': [0x02, 0x04, 0x08, 0x10, 0x08, 0x04, 0x02],
  '=': [0x00, 0x00, 0x1f, 0x00, 0x1f, 0x00, 0x00],
  '>': [0x08, 0x04, 0x02, 0x01, 0x02, 0x04, 0x08],
  '?': [0x0e, 0x11, 0x01, 0x02, 0x04, 0x00, 0x04],
  '@': [0x0e, 0x11, 0x17, 0x15, 0x17, 0x10, 0x0e],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  '[': [0x0e, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0e],
  ']': [0x0e, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0e],
  _: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f],
  '~': [0x00, 0x08, 0x15, 0x02, 0x00, 0x00, 0x00],
};

export interface RgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a?: number;
}

export function parseColor(input: string | RgbaColor | undefined, fallback: RgbaColor): RgbaColor {
  if (input === undefined) return fallback;
  if (typeof input !== 'string') {
    return {
      r: Math.max(0, Math.min(255, Math.round(input.r))),
      g: Math.max(0, Math.min(255, Math.round(input.g))),
      b: Math.max(0, Math.min(255, Math.round(input.b))),
      a: input.a === undefined ? 255 : Math.max(0, Math.min(255, Math.round(input.a))),
    };
  }
  const s = input.trim().toLowerCase();
  const named: Record<string, RgbaColor> = {
    red: { r: 239, g: 68, b: 68, a: 255 },
    green: { r: 34, g: 197, b: 94, a: 255 },
    lime: { r: 132, g: 204, b: 22, a: 255 },
    blue: { r: 59, g: 130, b: 246, a: 255 },
    cyan: { r: 6, g: 182, b: 212, a: 255 },
    yellow: { r: 250, g: 204, b: 21, a: 255 },
    orange: { r: 249, g: 115, b: 22, a: 255 },
    magenta: { r: 217, g: 70, b: 239, a: 255 },
    white: { r: 255, g: 255, b: 255, a: 255 },
    black: { r: 0, g: 0, b: 0, a: 255 },
  };
  if (named[s] !== undefined) return named[s]!;
  const hex = s.startsWith('#') ? s.slice(1) : s;
  if (hex.length === 6 || hex.length === 8) {
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) : 255;
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b) && !Number.isNaN(a)) {
      return { r, g, b, a };
    }
  }
  return fallback;
}

/** Turbo-inspired perceptual colormap for depth visualization (0 = near/warm, 1 = far/cool). */
export function depthToHeatmapRgb(distance: number, maxDist: number): readonly [number, number, number] {
  if (!Number.isFinite(distance) || distance <= 0) {
    return [18, 22, 36]; // sky / out-of-range dark slate
  }
  const t = Math.max(0, Math.min(1, distance / Math.max(1, maxDist)));
  // Smooth 5-stop near->far gradient: Red -> Yellow -> Green -> Cyan -> Deep Blue
  const stops: readonly (readonly [number, number, number])[] = [
    [239, 68, 68],   // 0.0 (very near)
    [250, 204, 21],  // 0.25
    [34, 197, 94],   // 0.50
    [56, 189, 248],  // 0.75
    [30, 58, 138],   // 1.0 (far)
  ];
  const scaled = t * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const c0 = stops[idx]!;
  const c1 = stops[idx + 1]!;
  return [
    Math.round(c0[0] + (c1[0] - c0[0]) * frac),
    Math.round(c0[1] + (c1[1] - c0[1]) * frac),
    Math.round(c0[2] + (c1[2] - c0[2]) * frac),
  ];
}

export class RgbaCanvas {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;

  constructor(width: number, height: number, initialRgba?: Uint8Array) {
    this.width = width;
    this.height = height;
    if (initialRgba !== undefined && initialRgba.length === width * height * 4) {
      this.data = new Uint8Array(initialRgba);
    } else {
      this.data = new Uint8Array(width * height * 4);
    }
  }

  blendPixel(x: number, y: number, color: RgbaColor): void {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= this.width || iy < 0 || iy >= this.height) return;
    const idx = (iy * this.width + ix) * 4;
    const a = (color.a ?? 255) / 255;
    if (a >= 0.999) {
      this.data[idx] = color.r;
      this.data[idx + 1] = color.g;
      this.data[idx + 2] = color.b;
      this.data[idx + 3] = 255;
      return;
    }
    const inv = 1 - a;
    this.data[idx] = Math.round(color.r * a + (this.data[idx] ?? 0) * inv);
    this.data[idx + 1] = Math.round(color.g * a + (this.data[idx + 1] ?? 0) * inv);
    this.data[idx + 2] = Math.round(color.b * a + (this.data[idx + 2] ?? 0) * inv);
    this.data[idx + 3] = 255;
  }

  fillRect(x: number, y: number, w: number, h: number, color: RgbaColor): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.ceil(x + w));
    const y1 = Math.min(this.height, Math.ceil(y + h));
    for (let py = y0; py < y1; py += 1) {
      for (let px = x0; px < x1; px += 1) {
        this.blendPixel(px, py, color);
      }
    }
  }

  drawRect(x: number, y: number, w: number, h: number, color: RgbaColor, thickness = 2): void {
    const t = Math.max(1, Math.min(8, Math.round(thickness)));
    this.fillRect(x, y, w, t, color);
    this.fillRect(x, y + h - t, w, t, color);
    this.fillRect(x, y, t, h, color);
    this.fillRect(x + w - t, y, t, h, color);
  }

  drawLine(x0: number, y0: number, x1: number, y1: number, color: RgbaColor, thickness = 1): void {
    let ix0 = Math.round(x0);
    let iy0 = Math.round(y0);
    const ix1 = Math.round(x1);
    const iy1 = Math.round(y1);
    const dx = Math.abs(ix1 - ix0);
    const dy = Math.abs(iy1 - iy0);
    const sx = ix0 < ix1 ? 1 : -1;
    const sy = iy0 < iy1 ? 1 : -1;
    let err = dx - dy;
    const half = Math.floor(Math.max(1, thickness) / 2);

    for (let steps = 0; steps < 4096; steps += 1) {
      for (let oy = -half; oy <= half; oy += 1) {
        for (let ox = -half; ox <= half; ox += 1) {
          this.blendPixel(ix0 + ox, iy0 + oy, color);
        }
      }
      if (ix0 === ix1 && iy0 === iy1) break;
      const e2 = err * 2;
      if (e2 > -dy) {
        err -= dy;
        ix0 += sx;
      }
      if (e2 < dx) {
        err += dx;
        iy0 += sy;
      }
    }
  }

  drawCircle(cx: number, cy: number, radius: number, color: RgbaColor, thickness = 2): void {
    const r = Math.max(1, Math.round(radius));
    const inner = Math.max(0, r - Math.max(1, thickness));
    const r2 = r * r;
    const i2 = inner * inner;
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        const d2 = dx * dx + dy * dy;
        if (d2 <= r2 && d2 >= i2) {
          this.blendPixel(cx + dx, cy + dy, color);
        }
      }
    }
  }

  drawText(
    x: number,
    y: number,
    text: string,
    color: RgbaColor = { r: 255, g: 255, b: 255, a: 255 },
    bgColor: RgbaColor | null = { r: 10, g: 14, b: 24, a: 190 },
    scale = 1,
  ): void {
    const upper = text.toUpperCase().slice(0, 64);
    const s = Math.max(1, Math.min(3, Math.round(scale)));
    const charW = 6 * s;
    const charH = 7 * s;
    if (bgColor !== null) {
      this.fillRect(x - 2, y - 2, upper.length * charW + 3, charH + 4, bgColor);
    }
    for (let ci = 0; ci < upper.length; ci += 1) {
      const glyph = FONT_5X7[upper[ci]!] ?? FONT_5X7['?']!;
      const gx = x + ci * charW;
      for (let row = 0; row < 7; row += 1) {
        const bits = glyph[row] ?? 0;
        for (let col = 0; col < 5; col += 1) {
          if ((bits & (1 << (4 - col))) !== 0) {
            for (let sy = 0; sy < s; sy += 1) {
              for (let sx = 0; sx < s; sx += 1) {
                this.blendPixel(gx + col * s + sx, y + row * s + sy, color);
              }
            }
          }
        }
      }
    }
  }

  blit(src: Uint8Array, srcW: number, srcH: number, dstX: number, dstY: number): void {
    for (let y = 0; y < srcH; y += 1) {
      const ty = dstY + y;
      if (ty < 0 || ty >= this.height) continue;
      for (let x = 0; x < srcW; x += 1) {
        const tx = dstX + x;
        if (tx < 0 || tx >= this.width) continue;
        const si = (y * srcW + x) * 4;
        const di = (ty * this.width + tx) * 4;
        this.data[di] = src[si]!;
        this.data[di + 1] = src[si + 1]!;
        this.data[di + 2] = src[si + 2]!;
        this.data[di + 3] = 255;
      }
    }
  }
}

/**
 * Draw a crisp 3x3 distance-in-blocks grid overlay directly onto a copy of the RGB image,
 * plus center crosshair + exact center distance badge.
 */
export function renderDepthGridOverlay(
  rgba: Uint8Array,
  depth: Float32Array,
  width: number,
  height: number,
): Uint8Array {
  const canvas = new RgbaCanvas(width, height, rgba);
  const cols = 3;
  const rows = 3;
  const cellW = width / cols;
  const cellH = height / rows;
  const gridColor: RgbaColor = { r: 255, g: 255, b: 255, a: 95 };

  for (let c = 1; c < cols; c += 1) {
    const x = Math.round(c * cellW);
    canvas.drawLine(x, 0, x, height - 1, gridColor, 1);
  }
  for (let r = 1; r < rows; r += 1) {
    const y = Math.round(r * cellH);
    canvas.drawLine(0, y, width - 1, y, gridColor, 1);
  }

  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const x0 = Math.floor(c * cellW);
      const y0 = Math.floor(r * cellH);
      const stats = computeDepthRegionStats(depth, width, height, x0, y0, cellW, cellH);
      const label = stats.median !== null ? `${stats.median.toFixed(1)}B` : 'SKY';
      const color: RgbaColor =
        stats.median === null
          ? { r: 148, g: 163, b: 184, a: 255 }
          : stats.median < 4
            ? { r: 252, g: 165, b: 165, a: 255 }
            : stats.median < 12
              ? { r: 253, g: 224, b: 71, a: 255 }
              : { r: 134, g: 239, b: 172, a: 255 };
      canvas.drawText(x0 + 6, y0 + 6, label, color, { r: 8, g: 12, b: 22, a: 185 }, 1);
    }
  }

  // Center crosshair
  const cx = Math.floor(width / 2);
  const cy = Math.floor(height / 2);
  const crossColor: RgbaColor = { r: 255, g: 255, b: 255, a: 220 };
  canvas.drawLine(cx - 7, cy, cx + 7, cy, crossColor, 1);
  canvas.drawLine(cx, cy - 7, cx, cy + 7, crossColor, 1);
  return canvas.data;
}

/** Compose side-by-side image: left = RGB, right = color-coded depth heatmap with meter legend. */
export function renderSideBySideDepthView(
  rgba: Uint8Array,
  depth: Float32Array,
  width: number,
  height: number,
  maxDist = 40,
): { readonly rgba: Uint8Array; readonly width: number; readonly height: number } {
  const outW = width * 2;
  const outH = height;
  const canvas = new RgbaCanvas(outW, outH);
  canvas.blit(rgba, width, height, 0, 0);

  const depthRgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const [r, g, b] = depthToHeatmapRgb(depth[i] ?? Number.POSITIVE_INFINITY, maxDist);
    const o = i * 4;
    depthRgba[o] = r;
    depthRgba[o + 1] = g;
    depthRgba[o + 2] = b;
    depthRgba[o + 3] = 255;
  }
  canvas.blit(depthRgba, width, height, width, 0);
  canvas.drawLine(width, 0, width, outH - 1, { r: 255, g: 255, b: 255, a: 180 }, 1);

  // Legend bar at bottom of depth panel
  const barX = width + 10;
  const barY = outH - 20;
  const barW = Math.min(180, width - 20);
  for (let i = 0; i < barW; i += 1) {
    const d = (i / Math.max(1, barW - 1)) * maxDist;
    const [r, g, b] = depthToHeatmapRgb(d, maxDist);
    canvas.fillRect(barX + i, barY, 1, 8, { r, g, b, a: 255 });
  }
  canvas.drawText(width + 10, 8, `DEPTH 0-${Math.round(maxDist)}B`, { r: 255, g: 255, b: 255, a: 255 });
  canvas.drawText(barX, barY - 11, '0B', { r: 252, g: 165, b: 165, a: 255 });
  canvas.drawText(
    barX + barW - 22,
    barY - 11,
    `${Math.round(maxDist)}B`,
    { r: 147, g: 197, b: 253, a: 255 },
  );

  return { rgba: canvas.data, width: outW, height: outH };
}
