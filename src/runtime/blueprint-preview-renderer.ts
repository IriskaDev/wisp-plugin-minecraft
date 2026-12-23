/**
 * 蓝图离线 3D 四宫格视觉预览渲染器 + 正交立面 ASCII 剖面生成器。
 *
 * 零外部依赖（复用 `src/vision/png-codec.ts`），毫秒级生成一张 768×576 四宫格 PNG：
 *   - 左上：ISO SE（从东南 45° 斜俯视：南立面 + 东立面 + 屋顶）
 *   - 右上：ISO NW（从西北 45° 斜俯视：北立面 + 西立面 + 屋顶）
 *   - 左下：FRONT SOUTH ELEVATION（正南正交立面图，一眼看清屋顶坡线与窗门比例）
 *   - 右下：SIDE EAST ELEVATION（正东正交侧立面图，一眼看清山墙三角与侧翼层次）
 *
 * 楼梯按真实 Minecraft `facing`（指向高背/上坡方向）与 `half` 拆分为真实台阶双子盒渲染，
 * 任何装反的楼梯、同层双排搓衣板屋顶、实心方块蛋糕顶或突兀圆石窗框在渲染图里都一目了然。
 */

import { encodeRgbaToPng, RgbaCanvas, type RgbaColor } from '../vision/png-codec.js';
import type { BlueprintBlockSpec, BlueprintSpec } from './blueprint-store.js';
import { normalizeMcBlockName } from './supervisor.js';

export interface BlueprintQuadPreviewResult {
  readonly pngBase64: string;
  readonly width: number;
  readonly height: number;
  readonly altText: string;
  readonly elevationAscii: string;
}

interface SubBox {
  readonly x0: number;
  readonly y0: number;
  readonly z0: number;
  readonly x1: number;
  readonly y1: number;
  readonly z1: number;
  readonly color: RgbaColor;
  readonly transparent: boolean;
  readonly edgeDarken: number;
}

interface Vec2D {
  readonly x: number;
  readonly y: number;
  readonly depth: number;
}

const CANVAS_W = 768;
const CANVAS_H = 576;
const PANEL_W = 384;
const PANEL_H = 288;
const HEADER_H = 20;

// ---------------------------------------------------------------------------
// Realistic Minecraft material color palette (distinct by wood/stone species)
// ---------------------------------------------------------------------------

function resolveMaterialStyle(block: BlueprintBlockSpec): {
  readonly color: RgbaColor;
  readonly transparent: boolean;
} {
  const n = normalizeMcBlockName(block.itemName);

  // Glass & water (semi-transparent pass)
  if (n.includes('glass')) {
    return { color: { r: 175, g: 224, b: 245, a: 145 }, transparent: true };
  }
  if (n === 'water' || n === 'flowing_water') {
    return { color: { r: 58, g: 132, b: 214, a: 165 }, transparent: true };
  }

  // Wood species — clear tonal separation so palette mismatches stand out immediately
  if (n.startsWith('birch_')) {
    if (n.includes('log') || n.includes('wood')) {
      return { color: { r: 224, g: 220, b: 210, a: 255 }, transparent: false };
    }
    return { color: { r: 215, g: 199, b: 142, a: 255 }, transparent: false };
  }
  if (n.startsWith('spruce_')) {
    if (n.includes('log') || n.includes('wood')) {
      return { color: { r: 62, g: 43, b: 25, a: 255 }, transparent: false };
    }
    return { color: { r: 118, g: 85, b: 52, a: 255 }, transparent: false };
  }
  if (n.startsWith('dark_oak_')) {
    if (n.includes('log') || n.includes('wood')) {
      return { color: { r: 52, g: 37, b: 22, a: 255 }, transparent: false };
    }
    return { color: { r: 74, g: 48, b: 26, a: 255 }, transparent: false };
  }
  if (n.startsWith('acacia_')) {
    if (n.includes('log') || n.includes('wood')) {
      return { color: { r: 108, g: 100, b: 91, a: 255 }, transparent: false };
    }
    return { color: { r: 178, g: 96, b: 56, a: 255 }, transparent: false };
  }
  if (n.startsWith('jungle_')) {
    return { color: { r: 166, g: 120, b: 86, a: 255 }, transparent: false };
  }
  if (n.startsWith('cherry_')) {
    return { color: { r: 224, g: 176, b: 172, a: 255 }, transparent: false };
  }
  if (n.startsWith('mangrove_')) {
    return { color: { r: 124, g: 56, b: 52, a: 255 }, transparent: false };
  }
  if (n.startsWith('oak_') || n.startsWith('stripped_oak_')) {
    if (n.includes('log') || n.includes('wood')) {
      return { color: { r: 110, g: 86, b: 52, a: 255 }, transparent: false };
    }
    return { color: { r: 176, g: 142, b: 88, a: 255 }, transparent: false };
  }
  if (n.includes('_log') || n.includes('_wood')) {
    return { color: { r: 102, g: 79, b: 48, a: 255 }, transparent: false };
  }
  if (n.includes('_planks') || n.includes('_fence') || n.includes('_trapdoor') || n.includes('_door')) {
    return { color: { r: 174, g: 140, b: 88, a: 255 }, transparent: false };
  }

  // Bricks / terracotta / copper
  if (n === 'bricks' || n.startsWith('brick_')) {
    return { color: { r: 158, g: 84, b: 68, a: 255 }, transparent: false };
  }
  if (n.includes('deepslate')) {
    return { color: { r: 78, g: 80, b: 86, a: 255 }, transparent: false };
  }
  if (n.includes('stone_brick') || n.includes('polished_')) {
    return { color: { r: 132, g: 134, b: 138, a: 255 }, transparent: false };
  }
  if (n.includes('cobblestone') || n.includes('mossy_cobble')) {
    return { color: { r: 118, g: 118, b: 122, a: 255 }, transparent: false };
  }
  if (n === 'stone' || n.includes('andesite') || n.includes('tuff')) {
    return { color: { r: 138, g: 140, b: 142, a: 255 }, transparent: false };
  }
  if (n.includes('sandstone') || n === 'sand') {
    return { color: { r: 218, g: 205, b: 158, a: 255 }, transparent: false };
  }
  if (n.includes('copper')) {
    return { color: { r: 186, g: 108, b: 78, a: 255 }, transparent: false };
  }

  // Lighting & furnishings
  if (n.includes('torch') || n.includes('lantern') || n === 'glowstone') {
    return { color: { r: 248, g: 204, b: 78, a: 255 }, transparent: false };
  }
  if (n.endsWith('_bed') || n === 'bed') {
    return { color: { r: 208, g: 76, b: 72, a: 255 }, transparent: false };
  }
  if (n.includes('chest') || n === 'barrel') {
    return { color: { r: 162, g: 112, b: 52, a: 255 }, transparent: false };
  }
  if (n.includes('furnace') || n === 'smoker') {
    return { color: { r: 96, g: 98, b: 104, a: 255 }, transparent: false };
  }
  if (n === 'crafting_table' || n === 'bookshelf') {
    return { color: { r: 152, g: 104, b: 64, a: 255 }, transparent: false };
  }
  if (n === 'farmland') {
    return { color: { r: 108, g: 72, b: 42, a: 255 }, transparent: false };
  }
  if (n === 'grass_block' || n.endsWith('_leaves')) {
    return { color: { r: 96, g: 156, b: 76, a: 255 }, transparent: false };
  }
  if (n === 'dirt' || n === 'coarse_dirt') {
    return { color: { r: 134, g: 96, b: 66, a: 255 }, transparent: false };
  }

  // Fallback distinct by role
  if (block.role === 'roof') return { color: { r: 132, g: 92, b: 58, a: 255 }, transparent: false };
  if (block.role === 'foundation') return { color: { r: 116, g: 118, b: 122, a: 255 }, transparent: false };
  return { color: { r: 168, g: 152, b: 124, a: 255 }, transparent: false };
}

// ---------------------------------------------------------------------------
// Expand each blueprint block into true sub-voxel geometry (stairs/slabs/etc.)
// ---------------------------------------------------------------------------

function expandBlockToSubBoxes(block: BlueprintBlockSpec): readonly SubBox[] {
  const n = normalizeMcBlockName(block.itemName);
  const { color, transparent } = resolveMaterialStyle(block);
  const bx = block.x;
  const by = block.y;
  const bz = block.z;

  // 1. Stairs: split into slab base + directional upper/lower step according to MC `facing` & `half`
  if (n.endsWith('_stairs')) {
    const isTop = block.half === 'top';
    const baseBox: SubBox = {
      x0: bx,
      y0: isTop ? by + 0.5 : by,
      z0: bz,
      x1: bx + 1,
      y1: isTop ? by + 1 : by + 0.5,
      z1: bz + 1,
      color,
      transparent,
      edgeDarken: 0.78,
    };

    const stepY0 = isTop ? by : by + 0.5;
    const stepY1 = isTop ? by + 0.5 : by + 1;
    let sx0 = bx;
    let sx1 = bx + 1;
    let sz0 = bz;
    let sz1 = bz + 1;
    // MC StairBlock `facing` points toward the HIGH BACK of the stair
    switch (block.facing) {
      case 'east':
        sx0 = bx + 0.5;
        break;
      case 'west':
        sx1 = bx + 0.5;
        break;
      case 'south':
        sz0 = bz + 0.5;
        break;
      case 'north':
        sz1 = bz + 0.5;
        break;
      default:
        sx0 = bx + 0.5;
        break;
    }
    const stepBox: SubBox = {
      x0: sx0,
      y0: stepY0,
      z0: sz0,
      x1: sx1,
      y1: stepY1,
      z1: sz1,
      color,
      transparent,
      edgeDarken: 0.74,
    };
    return [baseBox, stepBox];
  }

  // 2. Slabs
  if (n.endsWith('_slab')) {
    const isTop = block.half === 'top';
    return [
      {
        x0: bx,
        y0: isTop ? by + 0.5 : by,
        z0: bz,
        x1: bx + 1,
        y1: isTop ? by + 1 : by + 0.5,
        z1: bz + 1,
        color,
        transparent,
        edgeDarken: 0.8,
      },
    ];
  }

  // 3. Doors (render full 2-block doorway panel so entrances read crisply)
  if (n.endsWith('_door') && !n.endsWith('_trapdoor')) {
    const alongX = block.facing === 'north' || block.facing === 'south';
    return [
      {
        x0: alongX ? bx + 0.05 : bx + 0.4,
        y0: by,
        z0: alongX ? bz + 0.4 : bz + 0.05,
        x1: alongX ? bx + 0.95 : bx + 0.6,
        y1: by + 1.95,
        z1: alongX ? bz + 0.6 : bz + 0.95,
        color: { r: Math.max(0, color.r - 32), g: Math.max(0, color.g - 26), b: Math.max(0, color.b - 18), a: 255 },
        transparent: false,
        edgeDarken: 0.65,
      },
    ];
  }

  // 4. Trapdoors
  if (n.endsWith('_trapdoor')) {
    return [
      {
        x0: bx + 0.05,
        y0: block.half === 'top' ? by + 0.8 : by,
        z0: bz + 0.05,
        x1: bx + 0.95,
        y1: block.half === 'top' ? by + 1 : by + 0.2,
        z1: bz + 0.95,
        color,
        transparent: false,
        edgeDarken: 0.72,
      },
    ];
  }

  // 5. Glass panes / iron bars
  if (n.includes('glass_pane') || n === 'iron_bars') {
    return [
      {
        x0: bx + 0.28,
        y0: by,
        z0: bz + 0.28,
        x1: bx + 0.72,
        y1: by + 1,
        z1: bz + 0.72,
        color,
        transparent: true,
        edgeDarken: 0.85,
      },
    ];
  }

  // 6. Fences / walls
  if (n.endsWith('_fence') || n.endsWith('_fence_gate') || n.endsWith('_wall')) {
    return [
      {
        x0: bx + 0.3,
        y0: by,
        z0: bz + 0.3,
        x1: bx + 0.7,
        y1: by + 0.95,
        z1: bz + 0.7,
        color,
        transparent: false,
        edgeDarken: 0.78,
      },
    ];
  }

  // 7. Torches / lanterns
  if (n.includes('torch') || n.includes('lantern')) {
    return [
      {
        x0: bx + 0.36,
        y0: by + 0.08,
        z0: bz + 0.36,
        x1: bx + 0.64,
        y1: by + 0.68,
        z1: bz + 0.64,
        color,
        transparent: false,
        edgeDarken: 0.85,
      },
    ];
  }

  // 8. Beds: render full 2-block footprint (foot blanket + head white pillow along MC facing = foot->head)
  if (n.endsWith('_bed') || n === 'bed') {
    const f = block.facing;
    const dx = f === 'east' ? 1 : f === 'west' ? -1 : 0;
    const dz = f === 'south' ? 1 : f === 'north' ? -1 : 0;
    const woodFrame: RgbaColor = { r: 150, g: 112, b: 68, a: 255 };
    const pillowColor: RgbaColor = { r: 244, g: 244, b: 238, a: 255 };
    if (dx === 0 && dz === 0) {
      return [
        { x0: bx + 0.05, y0: by, z0: bz + 0.05, x1: bx + 0.95, y1: by + 0.55, z1: bz + 0.95, color, transparent: false, edgeDarken: 0.78 },
      ];
    }
    const minX = Math.min(bx, bx + dx) + 0.05;
    const maxX = Math.max(bx, bx + dx) + 0.95;
    const minZ = Math.min(bz, bz + dz) + 0.05;
    const maxZ = Math.max(bz, bz + dz) + 0.95;
    const hx = bx + dx;
    const hz = bz + dz;
    const pillowBox: SubBox =
      dx === 1
        ? { x0: hx + 0.35, y0: by + 0.18, z0: hz + 0.06, x1: hx + 0.95, y1: by + 0.58, z1: hz + 0.94, color: pillowColor, transparent: false, edgeDarken: 0.85 }
        : dx === -1
          ? { x0: hx + 0.05, y0: by + 0.18, z0: hz + 0.06, x1: hx + 0.65, y1: by + 0.58, z1: hz + 0.94, color: pillowColor, transparent: false, edgeDarken: 0.85 }
          : dz === 1
            ? { x0: hx + 0.06, y0: by + 0.18, z0: hz + 0.35, x1: hx + 0.94, y1: by + 0.58, z1: hz + 0.95, color: pillowColor, transparent: false, edgeDarken: 0.85 }
            : { x0: hx + 0.06, y0: by + 0.18, z0: hz + 0.05, x1: hx + 0.94, y1: by + 0.58, z1: hz + 0.65, color: pillowColor, transparent: false, edgeDarken: 0.85 };
    return [
      { x0: minX, y0: by, z0: minZ, x1: maxX, y1: by + 0.18, z1: maxZ, color: woodFrame, transparent: false, edgeDarken: 0.75 },
      { x0: minX, y0: by + 0.18, z0: minZ, x1: maxX, y1: by + 0.55, z1: maxZ, color, transparent: false, edgeDarken: 0.78 },
      pillowBox,
    ];
  }

  // 9. Standard full cube
  return [
    {
      x0: bx,
      y0: by,
      z0: bz,
      x1: bx + 1,
      y1: by + 1,
      z1: bz + 1,
      color,
      transparent,
      edgeDarken: 0.82,
    },
  ];
}

// ---------------------------------------------------------------------------
// Depth-buffered convex quad rasterizer
// ---------------------------------------------------------------------------

function shadeColor(base: RgbaColor, factor: number): RgbaColor {
  return {
    r: Math.max(0, Math.min(255, Math.round(base.r * factor))),
    g: Math.max(0, Math.min(255, Math.round(base.g * factor))),
    b: Math.max(0, Math.min(255, Math.round(base.b * factor))),
    ...(base.a !== undefined ? { a: base.a } : {}),
  };
}

function rasterizeTriangle(
  canvas: RgbaCanvas,
  depthBuf: Float32Array,
  panelX: number,
  panelY: number,
  panelW: number,
  panelH: number,
  p0: Vec2D,
  p1: Vec2D,
  p2: Vec2D,
  color: RgbaColor,
  edgeColor: RgbaColor,
  transparent: boolean,
  edgeMask: readonly [boolean, boolean, boolean] = [true, true, true],
): void {
  const minX = Math.max(0, Math.floor(Math.min(p0.x, p1.x, p2.x)));
  const maxX = Math.min(panelW - 1, Math.ceil(Math.max(p0.x, p1.x, p2.x)));
  const minY = Math.max(HEADER_H, Math.floor(Math.min(p0.y, p1.y, p2.y)));
  const maxY = Math.min(panelH - 1, Math.ceil(Math.max(p0.y, p1.y, p2.y)));
  if (minX > maxX || minY > maxY) return;

  const denom = (p1.y - p2.y) * (p0.x - p2.x) + (p2.x - p1.x) * (p0.y - p2.y);
  if (Math.abs(denom) < 1e-5) return;
  const invDenom = 1 / denom;

  for (let py = minY; py <= maxY; py += 1) {
    const sy = py + 0.5;
    for (let px = minX; px <= maxX; px += 1) {
      const sx = px + 0.5;
      const w0 = ((p1.y - p2.y) * (sx - p2.x) + (p2.x - p1.x) * (sy - p2.y)) * invDenom;
      if (w0 < -1e-4) continue;
      const w1 = ((p2.y - p0.y) * (sx - p2.x) + (p0.x - p2.x) * (sy - p2.y)) * invDenom;
      if (w1 < -1e-4) continue;
      const w2 = 1 - w0 - w1;
      if (w2 < -1e-4) continue;

      const z = w0 * p0.depth + w1 * p1.depth + w2 * p2.depth;
      const dIdx = py * panelW + px;
      const curZ = depthBuf[dIdx]!;
      // Larger depth = closer to camera
      if (transparent) {
        if (z + 0.02 < curZ) continue;
      } else {
        if (z <= curZ + 1e-5) continue;
        depthBuf[dIdx] = z;
      }

      // w0=0 is edge (p1,p2); w1=0 is edge (p0,p2); w2=0 is edge (p0,p1)
      const nearEdge =
        (edgeMask[0] && w0 < 0.055) ||
        (edgeMask[1] && w1 < 0.055) ||
        (edgeMask[2] && w2 < 0.055);
      canvas.blendPixel(panelX + px, panelY + py, nearEdge ? edgeColor : color);
    }
  }
}

function drawQuad(
  canvas: RgbaCanvas,
  depthBuf: Float32Array,
  panelX: number,
  panelY: number,
  panelW: number,
  panelH: number,
  q0: Vec2D,
  q1: Vec2D,
  q2: Vec2D,
  q3: Vec2D,
  color: RgbaColor,
  edgeDarken: number,
  transparent: boolean,
): void {
  const edgeColor = shadeColor(color, edgeDarken);
  // Triangle 1 (q0,q1,q2): hide interior diagonal (q0,q2) -> w1=false
  rasterizeTriangle(canvas, depthBuf, panelX, panelY, panelW, panelH, q0, q1, q2, color, edgeColor, transparent, [true, false, true]);
  // Triangle 2 (q0,q2,q3): hide interior diagonal (q0,q2) -> w2=false
  rasterizeTriangle(canvas, depthBuf, panelX, panelY, panelW, panelH, q0, q2, q3, color, edgeColor, transparent, [true, true, false]);
}

// ---------------------------------------------------------------------------
// Camera Projections (SE Isometric, NW Isometric, South Front, East Side)
// ---------------------------------------------------------------------------

interface CameraView {
  readonly title: string;
  readonly panelX: number;
  readonly panelY: number;
  /** Visible faces of an AABB in this view */
  readonly visibleFaces: readonly ('top' | 'px' | 'nx' | 'pz' | 'nz')[];
  project(wx: number, wy: number, wz: number): Vec2D;
}

function makeCameraViews(bounds: BlueprintSpec['bounds']): readonly CameraView[] {
  const cx = (bounds.min.x + bounds.max.x + 1) / 2;
  const cy = (bounds.min.y + bounds.max.y + 1) / 2;
  const cz = (bounds.min.z + bounds.max.z + 1) / 2;
  const spanX = Math.max(1, bounds.max.x - bounds.min.x + 1);
  const spanY = Math.max(1, bounds.max.y - bounds.min.y + 1);
  const spanZ = Math.max(1, bounds.max.z - bounds.min.z + 1);

  const usableW = PANEL_W - 28;
  const usableH = PANEL_H - HEADER_H - 24;
  const midX = PANEL_W / 2;
  const midY = HEADER_H + (PANEL_H - HEADER_H) / 2;

  // Isometric scale: horizontal projection width = (spanX + spanZ) * cos30, height = (spanX + spanZ) * sin30 + spanY
  const cos30 = 0.8660254;
  const sin30 = 0.5;
  const isoW = (spanX + spanZ) * cos30;
  const isoH = (spanX + spanZ) * sin30 + spanY;
  const isoScale = Math.max(4, Math.min(26, Math.min(usableW / Math.max(1, isoW), usableH / Math.max(1, isoH))));

  // Front (South) elevation scale: X width, Y height
  const frontScale = Math.max(
    5,
    Math.min(28, Math.min(usableW / Math.max(1, spanX), usableH / Math.max(1, spanY))),
  );
  // Side (East) elevation scale: Z width, Y height
  const sideScale = Math.max(
    5,
    Math.min(28, Math.min(usableW / Math.max(1, spanZ), usableH / Math.max(1, spanY))),
  );

  // 1. ISO SE: camera at (+X, +Y, +Z), looking at center.
  // Screen right = (+X - Z), screen up = +Y - (+X + Z)*sin30, depth = +X + Z + Y*0.75
  const isoSE: CameraView = {
    title: '3D ISO SE (SOUTH+EAST+ROOF)',
    panelX: 0,
    panelY: 0,
    visibleFaces: ['top', 'px', 'pz'],
    project(wx, wy, wz) {
      const dx = wx - cx;
      const dy = wy - cy;
      const dz = wz - cz;
      const sx = midX + (dx - dz) * cos30 * isoScale;
      const sy = midY + ((dx + dz) * sin30 - dy) * isoScale;
      const depth = dx + dz + dy * 0.75;
      return { x: sx, y: sy, depth };
    },
  };

  // 2. ISO NW: camera at (-X, +Y, -Z), looking at center (180° around Y from SE).
  const isoNW: CameraView = {
    title: '3D ISO NW (NORTH+WEST+ROOF)',
    panelX: PANEL_W,
    panelY: 0,
    visibleFaces: ['top', 'nx', 'nz'],
    project(wx, wy, wz) {
      const dx = wx - cx;
      const dy = wy - cy;
      const dz = wz - cz;
      const sx = midX + (-dx + dz) * cos30 * isoScale;
      const sy = midY + ((-dx - dz) * sin30 - dy) * isoScale;
      const depth = -dx - dz + dy * 0.75;
      return { x: sx, y: sy, depth };
    },
  };

  // 3. FRONT SOUTH ELEVATION: camera at +Z looking North (-Z); X goes left->right, Y goes bottom->top
  const frontSouth: CameraView = {
    title: 'FRONT ELEVATION (LOOKING NORTH)',
    panelX: 0,
    panelY: PANEL_H,
    visibleFaces: ['pz'],
    project(wx, wy, wz) {
      const dx = wx - cx;
      const dy = wy - cy;
      const dz = wz - cz;
      return {
        x: midX + dx * frontScale,
        y: midY - dy * frontScale,
        depth: dz,
      };
    },
  };

  // 4. SIDE EAST ELEVATION: camera at +X looking West (-X); -Z goes left->right, Y goes bottom->top
  const sideEast: CameraView = {
    title: 'SIDE ELEVATION (LOOKING WEST)',
    panelX: PANEL_W,
    panelY: PANEL_H,
    visibleFaces: ['px'],
    project(wx, wy, wz) {
      const dx = wx - cx;
      const dy = wy - cy;
      const dz = wz - cz;
      return {
        x: midX - dz * sideScale,
        y: midY - dy * sideScale,
        depth: dx,
      };
    },
  };

  return [isoSE, isoNW, frontSouth, sideEast];
}

function renderPanel(
  canvas: RgbaCanvas,
  view: CameraView,
  opaqueBoxes: readonly SubBox[],
  transBoxes: readonly SubBox[],
  bounds: BlueprintSpec['bounds'],
): void {
  // Subtle sky-to-horizon backdrop
  for (let py = HEADER_H; py < PANEL_H; py += 1) {
    const t = (py - HEADER_H) / Math.max(1, PANEL_H - HEADER_H);
    const r = Math.round(212 - t * 24);
    const g = Math.round(229 - t * 18);
    const b = Math.round(245 - t * 22);
    canvas.fillRect(view.panelX, view.panelY + py, PANEL_W, 1, { r, g, b, a: 255 });
  }

  // Header bar
  canvas.fillRect(view.panelX, view.panelY, PANEL_W, HEADER_H, { r: 24, g: 30, b: 44, a: 255 });
  canvas.drawText(
    view.panelX + 8,
    view.panelY + 6,
    view.title,
    { r: 240, g: 246, b: 255, a: 255 },
    null,
    1,
  );

  const depthBuf = new Float32Array(PANEL_W * PANEL_H);
  depthBuf.fill(-1e9);

  // Ground reference plane under min.y for 3D views (helps judge foundation & overhang)
  if (view.visibleFaces.includes('top')) {
    const gx0 = bounds.min.x - 1;
    const gx1 = bounds.max.x + 2;
    const gz0 = bounds.min.z - 1;
    const gz1 = bounds.max.z + 2;
    const gy = bounds.min.y;
    const gColor: RgbaColor = { r: 122, g: 168, b: 96, a: 255 };
    const p0 = view.project(gx0, gy, gz0);
    const p1 = view.project(gx1, gy, gz0);
    const p2 = view.project(gx1, gy, gz1);
    const p3 = view.project(gx0, gy, gz1);
    drawQuad(
      canvas,
      depthBuf,
      view.panelX,
      view.panelY,
      PANEL_W,
      PANEL_H,
      { ...p0, depth: p0.depth - 0.15 },
      { ...p1, depth: p1.depth - 0.15 },
      { ...p2, depth: p2.depth - 0.15 },
      { ...p3, depth: p3.depth - 0.15 },
      gColor,
      0.92,
      false,
    );
  }

  const drawBox = (box: SubBox): void => {
    const { x0, y0, z0, x1, y1, z1, color, transparent, edgeDarken } = box;
    for (const face of view.visibleFaces) {
      if (face === 'top') {
        const c = shadeColor(color, 1.06);
        drawQuad(
          canvas,
          depthBuf,
          view.panelX,
          view.panelY,
          PANEL_W,
          PANEL_H,
          view.project(x0, y1, z0),
          view.project(x1, y1, z0),
          view.project(x1, y1, z1),
          view.project(x0, y1, z1),
          c,
          edgeDarken,
          transparent,
        );
      } else if (face === 'pz') {
        const c = shadeColor(color, 0.9);
        drawQuad(
          canvas,
          depthBuf,
          view.panelX,
          view.panelY,
          PANEL_W,
          PANEL_H,
          view.project(x0, y0, z1),
          view.project(x1, y0, z1),
          view.project(x1, y1, z1),
          view.project(x0, y1, z1),
          c,
          edgeDarken,
          transparent,
        );
      } else if (face === 'nz') {
        const c = shadeColor(color, 0.88);
        drawQuad(
          canvas,
          depthBuf,
          view.panelX,
          view.panelY,
          PANEL_W,
          PANEL_H,
          view.project(x1, y0, z0),
          view.project(x0, y0, z0),
          view.project(x0, y1, z0),
          view.project(x1, y1, z0),
          c,
          edgeDarken,
          transparent,
        );
      } else if (face === 'px') {
        const c = shadeColor(color, 0.74);
        drawQuad(
          canvas,
          depthBuf,
          view.panelX,
          view.panelY,
          PANEL_W,
          PANEL_H,
          view.project(x1, y0, z1),
          view.project(x1, y0, z0),
          view.project(x1, y1, z0),
          view.project(x1, y1, z1),
          c,
          edgeDarken,
          transparent,
        );
      } else if (face === 'nx') {
        const c = shadeColor(color, 0.76);
        drawQuad(
          canvas,
          depthBuf,
          view.panelX,
          view.panelY,
          PANEL_W,
          PANEL_H,
          view.project(x0, y0, z0),
          view.project(x0, y0, z1),
          view.project(x0, y1, z1),
          view.project(x0, y1, z0),
          c,
          edgeDarken,
          transparent,
        );
      }
    }
  };

  for (const b of opaqueBoxes) drawBox(b);
  for (const b of transBoxes) drawBox(b);

  // Subtle panel divider border
  canvas.drawRect(view.panelX, view.panelY, PANEL_W, PANEL_H, { r: 34, g: 42, b: 58, a: 255 }, 1);
}

// ---------------------------------------------------------------------------
// Orthographic ASCII Elevation Projections (South Front & East Side)
// ---------------------------------------------------------------------------

function elevationGlyphForBlock(b: BlueprintBlockSpec, viewAxis: 'south' | 'east'): string {
  const n = normalizeMcBlockName(b.itemName);
  if (n.endsWith('_stairs')) {
    if (b.half === 'top') return '^';
    if (viewAxis === 'south') {
      if (b.facing === 'east') return '/';
      if (b.facing === 'west') return '\\';
      return '=';
    }
    // east elevation: -Z is left, +Z is right
    if (b.facing === 'south') return '/';
    if (b.facing === 'north') return '\\';
    return '=';
  }
  if (n.endsWith('_slab')) return b.half === 'top' ? '-' : '_';
  if (n.includes('glass')) return 'G';
  if (n.endsWith('_door') && !n.endsWith('_trapdoor')) return 'D';
  if (n.endsWith('_log') || n.endsWith('_wood')) return '|';
  if (n === 'bricks' || n.startsWith('brick_')) return 'B';
  if (n.includes('cobblestone') || n.includes('stone')) return '#';
  if (n.includes('torch') || n.includes('lantern')) return 'T';
  if (n.endsWith('_fence') || n.endsWith('_fence_gate')) return 'f';
  return 'W';
}

export function renderBlueprintElevationAscii(spec: BlueprintSpec): string {
  const { min, max } = spec.bounds;
  const maxCols = 32;
  const maxRows = 18;
  const spanX = max.x - min.x + 1;
  const spanZ = max.z - min.z + 1;
  const spanY = max.y - min.y + 1;
  if (spanX > maxCols || spanZ > maxCols || spanY > maxRows) {
    return `(正交立面尺寸 ${spanX}×${spanY}×${spanZ} 较大，请以附带的 3D 四宫格渲染图为准)`;
  }

  // Front (South) elevation: pick nearest (largest z) block at each (x, y)
  const frontGrid = new Map<string, { readonly z: number; readonly b: BlueprintBlockSpec }>();
  // Side (East) elevation: pick nearest (largest x) block at each (z, y)
  const sideGrid = new Map<string, { readonly x: number; readonly b: BlueprintBlockSpec }>();

  for (const b of spec.blocks) {
    const fk = `${b.x},${b.y}`;
    const prevF = frontGrid.get(fk);
    if (!prevF || b.z > prevF.z) frontGrid.set(fk, { z: b.z, b });

    const sk = `${b.z},${b.y}`;
    const prevS = sideGrid.get(sk);
    if (!prevS || b.x > prevS.x) sideGrid.set(sk, { x: b.x, b });
  }

  const lines: string[] = [
    '[正南立面图 Front Elevation (左西→右东, / 升坡向右, \\ 升坡向左, _ 半砖, | 原木柱, W 木板, # 石材, G 玻璃, D 门, B 砖)]',
  ];
  for (let y = max.y; y >= min.y; y -= 1) {
    let row = `Y=${String(y).padStart(3)}: `;
    for (let x = min.x; x <= max.x; x += 1) {
      const hit = frontGrid.get(`${x},${y}`);
      row += hit ? elevationGlyphForBlock(hit.b, 'south') : '.';
    }
    lines.push(row);
  }

  lines.push(
    '[正东侧立面图 Side Elevation (左北→右南, / 升坡向右, \\ 升坡向左)]',
  );
  for (let y = max.y; y >= min.y; y -= 1) {
    let row = `Y=${String(y).padStart(3)}: `;
    for (let z = min.z; z <= max.z; z += 1) {
      const hit = sideGrid.get(`${z},${y}`);
      row += hit ? elevationGlyphForBlock(hit.b, 'east') : '.';
    }
    lines.push(row);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Main Public API: Render 4-panel 3D Blueprint Preview PNG + Elevation ASCII
// ---------------------------------------------------------------------------

export function renderBlueprintQuadPreview(spec: BlueprintSpec): BlueprintQuadPreviewResult {
  const opaqueBoxes: SubBox[] = [];
  const transBoxes: SubBox[] = [];

  for (const block of spec.blocks) {
    const subs = expandBlockToSubBoxes(block);
    for (const s of subs) {
      if (s.transparent) transBoxes.push(s);
      else opaqueBoxes.push(s);
    }
  }

  const canvas = new RgbaCanvas(CANVAS_W, CANVAS_H);
  const views = makeCameraViews(spec.bounds);
  for (const view of views) {
    renderPanel(canvas, view, opaqueBoxes, transBoxes, spec.bounds);
  }

  const pngBuf = encodeRgbaToPng(canvas.data, CANVAS_W, CANVAS_H, 4);
  const spanX = spec.bounds.max.x - spec.bounds.min.x + 1;
  const spanY = spec.bounds.max.y - spec.bounds.min.y + 1;
  const spanZ = spec.bounds.max.z - spec.bounds.min.z + 1;

  return {
    pngBase64: pngBuf.toString('base64'),
    width: CANVAS_W,
    height: CANVAS_H,
    altText: `蓝图「${spec.label}」(${spec.id}) 3D 四宫格预览图（${spanX}×${spanY}×${spanZ}，共 ${spec.blocks.length} 格；左上东南 45°、右上西北 45°、左下正南立面、右下正东侧立面）`,
    elevationAscii: renderBlueprintElevationAscii(spec),
  };
}
