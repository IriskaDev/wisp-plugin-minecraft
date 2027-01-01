/**
 * 建筑设计师工作室核心能力模块（`blueprint-studio.ts`）：
 *   1. `renderStudioCameraView`：基于 `MinecraftVisionService`（复用同一套 Electron WebGL2 + MC 原版模型/贴图引擎）
 *      渲染六向视图、四宫格、单向正交立面/俯视平面图、任意自由机位与平面切割剖面图；
 *   2. `analyzeBlueprintSymmetry`：严格对称性计算工具（支持奇/偶宽对称面、材质与镜像 `facing`/`half`/`axis` 校验）；
 *   3. `analyzeBlueprintTerrainFit`：地形贴合体检（悬空柱脚/桥墩、埋门埋窗、头顶净空不足、玩家禁区冲突）；
 *   4. `analyzeBlueprintLiveDiff`：实景与旧图差异/遗留待拆方块 & 邻近旧建筑安全间距检查；
 *   5. `applyBlueprintDraftPatch`：局部增量精修（直接增/删/换局部几格，无需重写整段 JS 脚本）。
 */

import type { BlockPos } from '../primitives/world.js';
import { encodeRgbaToPng, RgbaCanvas } from '../vision/png-codec.js';
import type { MinecraftVisionService } from '../vision/vision-service.js';
import type { Vec3Like, VisionCaptureRequest, VisionFrame } from '../vision/types.js';
import { renderBotSoftwareRgbd } from '../vision/world-scene-builder.js';
import type { BlueprintSiteSandbox, SandboxBounds } from './blueprint-sandbox.js';
import type {
  BlueprintAirSpec,
  BlueprintBlockRole,
  BlueprintBlockSpec,
  BlueprintSpec,
} from './blueprint-store.js';
import { normalizeMcBlockName } from './supervisor.js';

export type StudioCameraPreset =
  | 'quad'
  | 'six_views'
  | 'top'
  | 'north'
  | 'south'
  | 'east'
  | 'west'
  | 'iso_se'
  | 'iso_nw'
  | 'iso_ne'
  | 'iso_sw'
  | 'free';

export interface StudioCameraRequest {
  readonly view: StudioCameraPreset;
  readonly includeTerrain?: boolean;
  readonly showDiff?: boolean;
  readonly applySlices?: boolean;
  readonly cameraPos?: Vec3Like;
  readonly lookAt?: Vec3Like;
  readonly fov?: number;
  readonly entityId?: string;
}

export interface StudioCameraRenderResult {
  readonly view: StudioCameraPreset;
  readonly pngBase64: string;
  readonly width: number;
  readonly height: number;
  readonly source: VisionFrame['source'];
  readonly renderMs: number;
  readonly altText: string;
  readonly activeSlices: readonly string[];
  readonly panels: readonly string[];
}

interface SinglePanelSpec {
  readonly label: string;
  readonly req: VisionCaptureRequest;
}

function padScanBounds(
  subject: SandboxBounds,
  sandboxBounds: SandboxBounds,
  includeTerrain: boolean,
): SandboxBounds {
  if (!includeTerrain) {
    return {
      minX: subject.minX - 1,
      maxX: subject.maxX + 1,
      minY: subject.minY - 1,
      maxY: subject.maxY + 1,
      minZ: subject.minZ - 1,
      maxZ: subject.maxZ + 1,
    };
  }
  const padXZ = 10;
  return {
    minX: Math.max(sandboxBounds.minX, subject.minX - padXZ),
    maxX: Math.min(sandboxBounds.maxX, subject.maxX + padXZ),
    minY: Math.max(sandboxBounds.minY, subject.minY - 6),
    maxY: Math.min(sandboxBounds.maxY, subject.maxY + 8),
    minZ: Math.max(sandboxBounds.minZ, subject.minZ - padXZ),
    maxZ: Math.min(sandboxBounds.maxZ, subject.maxZ + padXZ),
  };
}

function buildPresetPanel(
  view: Exclude<StudioCameraPreset, 'quad' | 'six_views' | 'free'>,
  subject: SandboxBounds,
  scanBounds: SandboxBounds,
  panelW: number,
  panelH: number,
  highlightBlocks: VisionCaptureRequest['highlightBlocks'],
): SinglePanelSpec {
  const cx = (subject.minX + subject.maxX + 1) * 0.5;
  const cy = (subject.minY + subject.maxY + 1) * 0.5;
  const cz = (subject.minZ + subject.maxZ + 1) * 0.5;
  const spanX = Math.max(3, subject.maxX - subject.minX + 1);
  const spanY = Math.max(3, subject.maxY - subject.minY + 1);
  const spanZ = Math.max(3, subject.maxZ - subject.minZ + 1);
  const diag = Math.hypot(spanX, spanY, spanZ);
  const aspect = panelW / Math.max(1, panelH);

  const common: Partial<VisionCaptureRequest> = {
    width: panelW,
    height: panelH,
    maxDistance: Math.max(48, Math.min(160, Math.ceil(diag * 3.2 + 24))),
    timeOfDayOverride: 6000,
    isRainingOverride: false,
    studioLighting: true,
    disableFog: true,
    skipEntities: true,
    scanBounds,
    ...(highlightBlocks !== undefined && highlightBlocks.size > 0 ? { highlightBlocks } : {}),
  };

  const orthoDist = Math.max(18, diag * 1.45);
  const isoDist = Math.max(11, diag * 1.18);
  const isoElev = Math.max(5.5, spanY * 0.65 + Math.max(spanX, spanZ) * 0.38);

  switch (view) {
    case 'top': {
      const halfH = Math.max(spanZ * 0.58, (spanX * 0.58) / aspect) + 2.5;
      return {
        label: 'TOP PLAN (N UP)',
        req: {
          ...common,
          cameraOrigin: { x: cx, y: subject.maxY + orthoDist, z: cz },
          yaw: 0,
          pitch: -Math.PI * 0.5,
          cameraUp: { x: 0, y: 0, z: -1 },
          projection: 'orthographic',
          orthoHalfHeight: halfH,
        },
      };
    }
    case 'south': {
      const halfH = Math.max(spanY * 0.62, (spanX * 0.58) / aspect) + 2.0;
      return {
        label: 'FRONT (SOUTH -> N)',
        req: {
          ...common,
          cameraOrigin: { x: cx, y: cy, z: subject.maxZ + orthoDist },
          lookAt: { x: cx, y: cy, z: cz },
          projection: 'orthographic',
          orthoHalfHeight: halfH,
        },
      };
    }
    case 'north': {
      const halfH = Math.max(spanY * 0.62, (spanX * 0.58) / aspect) + 2.0;
      return {
        label: 'BACK (NORTH -> S)',
        req: {
          ...common,
          cameraOrigin: { x: cx, y: cy, z: subject.minZ - orthoDist },
          lookAt: { x: cx, y: cy, z: cz },
          projection: 'orthographic',
          orthoHalfHeight: halfH,
        },
      };
    }
    case 'east': {
      const halfH = Math.max(spanY * 0.62, (spanZ * 0.58) / aspect) + 2.0;
      return {
        label: 'RIGHT (EAST -> W)',
        req: {
          ...common,
          cameraOrigin: { x: subject.maxX + orthoDist, y: cy, z: cz },
          lookAt: { x: cx, y: cy, z: cz },
          projection: 'orthographic',
          orthoHalfHeight: halfH,
        },
      };
    }
    case 'west': {
      const halfH = Math.max(spanY * 0.62, (spanZ * 0.58) / aspect) + 2.0;
      return {
        label: 'LEFT (WEST -> E)',
        req: {
          ...common,
          cameraOrigin: { x: subject.minX - orthoDist, y: cy, z: cz },
          lookAt: { x: cx, y: cy, z: cz },
          projection: 'orthographic',
          orthoHalfHeight: halfH,
        },
      };
    }
    case 'iso_se':
      return {
        label: 'ISO SE (3/4)',
        req: {
          ...common,
          cameraOrigin: { x: cx + isoDist * 0.85, y: cy + isoElev, z: cz + isoDist * 0.85 },
          lookAt: { x: cx, y: cy - 0.3, z: cz },
          fov: 44,
        },
      };
    case 'iso_nw':
      return {
        label: 'ISO NW (3/4)',
        req: {
          ...common,
          cameraOrigin: { x: cx - isoDist * 0.85, y: cy + isoElev, z: cz - isoDist * 0.85 },
          lookAt: { x: cx, y: cy - 0.3, z: cz },
          fov: 44,
        },
      };
    case 'iso_ne':
      return {
        label: 'ISO NE (3/4)',
        req: {
          ...common,
          cameraOrigin: { x: cx + isoDist * 0.85, y: cy + isoElev, z: cz - isoDist * 0.85 },
          lookAt: { x: cx, y: cy - 0.3, z: cz },
          fov: 44,
        },
      };
    case 'iso_sw':
      return {
        label: 'ISO SW (3/4)',
        req: {
          ...common,
          cameraOrigin: { x: cx - isoDist * 0.85, y: cy + isoElev, z: cz + isoDist * 0.85 },
          lookAt: { x: cx, y: cy - 0.3, z: cz },
          fov: 44,
        },
      };
  }
}

async function capturePanelFrame(
  sandbox: BlueprintSiteSandbox,
  visionService: MinecraftVisionService | null | undefined,
  virtualBot: ReturnType<BlueprintSiteSandbox['createVirtualBotView']>,
  captureReq: VisionCaptureRequest,
  entityId: string,
  signal?: AbortSignal,
): Promise<VisionFrame> {
  if (visionService !== null && visionService !== undefined) {
    const { frame } = await visionService.captureFrame(
      virtualBot,
      `__blueprint_studio__:${entityId}`,
      captureReq,
      signal,
    );
    return frame;
  }
  const w = captureReq.width ?? 400;
  const h = captureReq.height ?? 300;
  const maxD = captureReq.maxDistance ?? 80;
  return renderBotSoftwareRgbd(virtualBot, captureReq, w, h, maxD);
}

/**
 * Render real-textured architectural views (quad, six_views, single ortho/iso, or free-cam)
 * directly from `BlueprintSiteSandbox` via the shared `MinecraftVisionService`.
 */
export async function renderStudioCameraView(
  sandbox: BlueprintSiteSandbox,
  visionService: MinecraftVisionService | null | undefined,
  req: StudioCameraRequest,
  signal?: AbortSignal,
): Promise<StudioCameraRenderResult> {
  const t0 = performance.now();
  const includeTerrain = req.includeTerrain !== false;
  const showDiff = req.showDiff === true;
  const applySlices = req.applySlices !== false;
  const entityId = req.entityId ?? 'architect';

  const virtualBot = sandbox.createVirtualBotView({
    includeTerrain,
    showDiff,
    applySlices,
  });
  const highlights = showDiff ? sandbox.computeDiffHighlights() : undefined;
  const subject = sandbox.getSubjectBounds();
  const scanBounds = padScanBounds(subject, sandbox.bounds, includeTerrain);
  const activeSliceLabels = applySlices
    ? sandbox.listSlices().map((s) => `${s.id}:${s.axis}${s.op}${s.value}`)
    : [];

  let cols = 1;
  let rows = 1;
  let panelW = 640;
  let panelH = 420;
  let panels: SinglePanelSpec[] = [];

  if (req.view === 'quad') {
    cols = 2;
    rows = 2;
    panelW = 400;
    panelH = 300;
    panels = [
      buildPresetPanel('iso_se', subject, scanBounds, panelW, panelH, highlights),
      buildPresetPanel('iso_nw', subject, scanBounds, panelW, panelH, highlights),
      buildPresetPanel('south', subject, scanBounds, panelW, panelH, highlights),
      buildPresetPanel('east', subject, scanBounds, panelW, panelH, highlights),
    ];
  } else if (req.view === 'six_views') {
    cols = 3;
    rows = 2;
    panelW = 320;
    panelH = 260;
    panels = [
      buildPresetPanel('top', subject, scanBounds, panelW, panelH, highlights),
      buildPresetPanel('south', subject, scanBounds, panelW, panelH, highlights),
      buildPresetPanel('north', subject, scanBounds, panelW, panelH, highlights),
      buildPresetPanel('east', subject, scanBounds, panelW, panelH, highlights),
      buildPresetPanel('west', subject, scanBounds, panelW, panelH, highlights),
      buildPresetPanel('iso_se', subject, scanBounds, panelW, panelH, highlights),
    ];
  } else if (req.view === 'free') {
    const cx = (subject.minX + subject.maxX + 1) * 0.5;
    const cy = (subject.minY + subject.maxY + 1) * 0.5;
    const cz = (subject.minZ + subject.maxZ + 1) * 0.5;
    const camPos = req.cameraPos ?? { x: cx + 10, y: cy + 5, z: cz + 10 };
    const target = req.lookAt ?? { x: cx, y: cy, z: cz };
    const fov =
      typeof req.fov === 'number' && Number.isFinite(req.fov)
        ? Math.max(25, Math.min(105, req.fov))
        : 68;
    const distToTarget = Math.hypot(camPos.x - target.x, camPos.y - target.y, camPos.z - target.z);
    panels = [
      {
        label: `FREE (${Math.round(camPos.x)},${Math.round(camPos.y)},${Math.round(camPos.z)})`,
        req: {
          cameraOrigin: camPos,
          lookAt: target,
          fov,
          width: panelW,
          height: panelH,
          maxDistance: Math.max(48, Math.min(160, Math.ceil(distToTarget + 48))),
          timeOfDayOverride: 6000,
          isRainingOverride: false,
          studioLighting: true,
          disableFog: true,
          skipEntities: true,
          scanBounds: includeTerrain ? sandbox.bounds : scanBounds,
          ...(highlights !== undefined && highlights.size > 0 ? { highlightBlocks: highlights } : {}),
        },
      },
    ];
  } else {
    panels = [buildPresetPanel(req.view, subject, scanBounds, panelW, panelH, highlights)];
  }

  const gap = cols > 1 || rows > 1 ? 4 : 0;
  const totalW = cols * panelW + (cols - 1) * gap;
  const totalH = rows * panelH + (rows - 1) * gap;
  const canvas = new RgbaCanvas(totalW, totalH);
  canvas.fillRect(0, 0, totalW, totalH, { r: 18, g: 24, b: 36, a: 255 });

  let lastSource: VisionFrame['source'] = 'software';
  for (let i = 0; i < panels.length; i += 1) {
    const panel = panels[i]!;
    const frame = await capturePanelFrame(sandbox, visionService, virtualBot, panel.req, entityId, signal);
    lastSource = frame.source;
    const gx = (i % cols) * (panelW + gap);
    const gy = Math.floor(i / cols) * (panelH + gap);
    canvas.blit(frame.rgba, frame.width, frame.height, gx, gy);
    canvas.drawText(
      gx + 8,
      gy + 8,
      panel.label,
      { r: 248, g: 250, b: 252, a: 255 },
      { r: 15, g: 23, b: 42, a: 210 },
      1,
    );
  }

  if (activeSliceLabels.length > 0) {
    const banner = `CUTAWAY: ${activeSliceLabels.join(' & ')}`;
    canvas.drawText(
      8,
      totalH - 18,
      banner,
      { r: 253, g: 224, b: 71, a: 255 },
      { r: 30, g: 20, b: 10, a: 220 },
      1,
    );
  }
  if (showDiff) {
    canvas.drawText(
      Math.max(8, totalW - 196),
      totalH - 18,
      'DIFF: G=ADD Y=MOD R=DEL',
      { r: 226, g: 232, b: 240, a: 255 },
      { r: 15, g: 23, b: 42, a: 215 },
      1,
    );
  }

  const pngBuf = encodeRgbaToPng(canvas.data, totalW, totalH, 4);
  const sliceSuffix =
    activeSliceLabels.length > 0 ? ` [剖切: ${activeSliceLabels.join(', ')}]` : '';
  const altText = `建筑沙盘实景渲染 (${req.view}, ${includeTerrain ? '含周边实景' : '纯建筑本体'}${showDiff ? ', 含改建差异高亮' : ''}${sliceSuffix})`;

  return {
    view: req.view,
    pngBase64: pngBuf.toString('base64'),
    width: totalW,
    height: totalH,
    source: lastSource,
    renderMs: Math.round(performance.now() - t0),
    altText,
    activeSlices: activeSliceLabels,
    panels: panels.map((p) => p.label),
  };
}

// ---------------------------------------------------------------------------
// Deterministic Geometry, Symmetry, Terrain-Fit & Live-Diff Analyzers
// ---------------------------------------------------------------------------

function mirrorFacing(facing: string | undefined, axis: 'x' | 'z'): string | undefined {
  if (!facing) return undefined;
  if (axis === 'x') {
    if (facing === 'east') return 'west';
    if (facing === 'west') return 'east';
    return facing;
  }
  if (facing === 'north') return 'south';
  if (facing === 'south') return 'north';
  return facing;
}

export interface SymmetryMismatch {
  readonly pos: BlockPos;
  readonly mirrorPos: BlockPos;
  readonly reason: 'missing_mirror_block' | 'material_mismatch' | 'facing_mismatch' | 'half_mismatch' | 'axis_mismatch';
  readonly actual: string;
  readonly expected: string;
}

export interface SymmetryAnalysisResult {
  readonly axis: 'x' | 'z';
  readonly center: number;
  readonly isSymmetric: boolean;
  readonly symmetryPercent: number;
  readonly checkedBlocks: number;
  readonly matchedBlocks: number;
  readonly mismatchCount: number;
  readonly mismatches: readonly SymmetryMismatch[];
  readonly hint: string;
}

/**
 * Deterministically verify mirror symmetry across `x = center` or `z = center`
 * (supports both integer odd-width centers like `816` and half-integer even-width centers like `816.5`).
 */
export function analyzeBlueprintSymmetry(
  spec: BlueprintSpec,
  options: {
    readonly axis: 'x' | 'z';
    readonly center?: number;
    readonly ignoreFurnishings?: boolean;
  },
): SymmetryAnalysisResult {
  const axis = options.axis;
  const defaultCenter =
    axis === 'x'
      ? (spec.bounds.min.x + spec.bounds.max.x) / 2
      : (spec.bounds.min.z + spec.bounds.max.z) / 2;
  const center =
    typeof options.center === 'number' && Number.isFinite(options.center)
      ? Math.round(options.center * 2) / 2
      : defaultCenter;
  const ignoreFurn = options.ignoreFurnishings === true;

  const map = new Map<string, BlueprintBlockSpec>();
  for (const b of spec.blocks) {
    map.set(`${b.x},${b.y},${b.z}`, b);
  }

  const visitedPairs = new Set<string>();
  const mismatches: SymmetryMismatch[] = [];
  let checkedBlocks = 0;
  let matchedBlocks = 0;

  for (const b of spec.blocks) {
    if (ignoreFurn && (b.role === 'furnishing' || b.role === 'torch')) continue;
    const mx = axis === 'x' ? Math.round(2 * center - b.x) : b.x;
    const mz = axis === 'z' ? Math.round(2 * center - b.z) : b.z;
    const my = b.y;

    const kA = `${b.x},${b.y},${b.z}`;
    const kB = `${mx},${my},${mz}`;
    const pairKey = kA < kB ? `${kA}|${kB}` : `${kB}|${kA}`;
    if (visitedPairs.has(pairKey)) continue;
    visitedPairs.add(pairKey);

    const isSelfCenter = mx === b.x && mz === b.z;
    checkedBlocks += isSelfCenter ? 1 : 2;

    const other = map.get(kB);
    if (!other) {
      mismatches.push({
        pos: { x: b.x, y: b.y, z: b.z },
        mirrorPos: { x: mx, y: my, z: mz },
        reason: 'missing_mirror_block',
        actual: normalizeMcBlockName(b.itemName),
        expected: `${normalizeMcBlockName(b.itemName)} (镜像侧缺失)`,
      });
      continue;
    }

    const normA = normalizeMcBlockName(b.itemName);
    const normB = normalizeMcBlockName(other.itemName);
    if (normA !== normB) {
      mismatches.push({
        pos: { x: b.x, y: b.y, z: b.z },
        mirrorPos: { x: mx, y: my, z: mz },
        reason: 'material_mismatch',
        actual: `${normA} vs ${normB}`,
        expected: `两侧均为 ${normA}`,
      });
      continue;
    }

    const expectedFacing = mirrorFacing(b.facing, axis);
    if (!isSelfCenter && (expectedFacing ?? '') !== (other.facing ?? '')) {
      mismatches.push({
        pos: { x: b.x, y: b.y, z: b.z },
        mirrorPos: { x: mx, y: my, z: mz },
        reason: 'facing_mismatch',
        actual: `${b.facing ?? 'none'} vs ${other.facing ?? 'none'}`,
        expected: `镜像格 facing 应为 ${expectedFacing ?? 'none'}`,
      });
      continue;
    }

    if ((b.half ?? '') !== (other.half ?? '')) {
      mismatches.push({
        pos: { x: b.x, y: b.y, z: b.z },
        mirrorPos: { x: mx, y: my, z: mz },
        reason: 'half_mismatch',
        actual: `${b.half ?? 'none'} vs ${other.half ?? 'none'}`,
        expected: `两侧 half 应一致 (${b.half ?? 'none'})`,
      });
      continue;
    }

    if ((b.axis ?? '') !== (other.axis ?? '')) {
      mismatches.push({
        pos: { x: b.x, y: b.y, z: b.z },
        mirrorPos: { x: mx, y: my, z: mz },
        reason: 'axis_mismatch',
        actual: `${b.axis ?? 'none'} vs ${other.axis ?? 'none'}`,
        expected: `两侧 axis 应一致 (${b.axis ?? 'none'})`,
      });
      continue;
    }

    matchedBlocks += isSelfCenter ? 1 : 2;
  }

  const symmetryPercent =
    checkedBlocks > 0 ? Math.round((matchedBlocks / checkedBlocks) * 1000) / 10 : 100;
  const isSymmetric = mismatches.length === 0;
  const hint = isSymmetric
    ? `沿 ${axis.toUpperCase()}=${center} 平面 100% 严格对称（含坐标、材质与镜像朝向）。`
    : `沿 ${axis.toUpperCase()}=${center} 平面存在 ${mismatches.length} 处不对称（对称率 ${symmetryPercent}%），可用 mc_blueprint_patch 修正或在脚本里改用 input.kit.${axis === 'x' ? 'mirrorX' : 'mirrorZ'}。`;

  return {
    axis,
    center,
    isSymmetric,
    symmetryPercent,
    checkedBlocks,
    matchedBlocks,
    mismatchCount: mismatches.length,
    mismatches: mismatches.slice(0, 40),
    hint,
  };
}

export interface TerrainFitAnalysisResult {
  readonly ok: boolean;
  readonly floatingSupports: readonly { readonly x: number; readonly y: number; readonly z: number; readonly itemName: string; readonly groundY: number | null; readonly gap: number | null }[];
  readonly buriedOpenings: readonly { readonly x: number; readonly y: number; readonly z: number; readonly role: string; readonly blockedBy: string }[];
  readonly lowHeadroom: readonly { readonly x: number; readonly y: number; readonly z: number; readonly role: string; readonly blockedAtY: number; readonly blocker: string }[];
  readonly protectedCollisions: readonly { readonly x: number; readonly y: number; readonly z: number; readonly protectedBlock: string }[];
  readonly summary: string;
}

export function analyzeBlueprintTerrainFit(
  spec: BlueprintSpec,
  sandbox: BlueprintSiteSandbox,
): TerrainFitAnalysisResult {
  const draftMap = new Map<string, BlueprintBlockSpec>();
  for (const b of spec.blocks) draftMap.set(`${b.x},${b.y},${b.z}`, b);
  const airSet = new Set<string>();
  for (const a of spec.reservedAir) airSet.add(`${a.x},${a.y},${a.z}`);

  const floatingSupports: TerrainFitAnalysisResult['floatingSupports'][number][] = [];
  const buriedOpenings: TerrainFitAnalysisResult['buriedOpenings'][number][] = [];
  const lowHeadroom: TerrainFitAnalysisResult['lowHeadroom'][number][] = [];
  const protectedCollisions: TerrainFitAnalysisResult['protectedCollisions'][number][] = [];

  const isSolidAt = (x: number, y: number, z: number): boolean => {
    const k = `${x},${y},${z}`;
    if (draftMap.has(k)) return true;
    if (airSet.has(k)) return false;
    const lv = sandbox.liveVoxels.get(k);
    if (!lv) return false;
    return lv.name !== 'water' && lv.name !== 'flowing_water' && lv.name !== 'lava';
  };

  for (const b of spec.blocks) {
    const k = `${b.x},${b.y},${b.z}`;
    const liveHere = sandbox.liveVoxels.get(k);
    if (liveHere?.category === 'protected_player_block') {
      protectedCollisions.push({ x: b.x, y: b.y, z: b.z, protectedBlock: liveHere.name });
    }

    // 1. Check floating foundations / piers (bottom-most foundation block with air/water underneath)
    if (b.role === 'foundation') {
      if (!isSolidAt(b.x, b.y - 1, b.z)) {
        const bedY = sandbox.riverbedMap.get(`${b.x},${b.z}`) ?? sandbox.surfaceYMap.get(`${b.x},${b.z}`) ?? null;
        const gap = bedY !== null ? b.y - 1 - bedY : null;
        if (gap === null || gap >= 1) {
          floatingSupports.push({ x: b.x, y: b.y, z: b.z, itemName: b.itemName, groundY: bedY, gap });
        }
      }
    }

    // 2. Check buried doors/windows (neighboring exterior blocked by un-cleared live terrain)
    if (b.role === 'door' || b.role === 'window') {
      const checkDirs: readonly [number, number][] =
        b.facing === 'north'
          ? [[0, -1], [0, 1]]
          : b.facing === 'south'
            ? [[0, 1], [0, -1]]
            : b.facing === 'east'
              ? [[1, 0], [-1, 0]]
              : b.facing === 'west'
                ? [[-1, 0], [1, 0]]
                : [[1, 0], [-1, 0], [0, 1], [0, -1]];
      let blockedDirs = 0;
      let sampleBlocker = '';
      for (const [dx, dz] of checkDirs) {
        const nk = `${b.x + dx},${b.y},${b.z + dz}`;
        if (draftMap.has(nk) || airSet.has(nk)) continue;
        const lv = sandbox.liveVoxels.get(nk);
        if (lv && lv.category === 'editable_terrain' && lv.name !== 'water' && lv.name !== 'short_grass' && lv.name !== 'tall_grass') {
          blockedDirs += 1;
          sampleBlocker = lv.name;
        }
      }
      if ((b.role === 'door' && blockedDirs >= 1) || (b.role === 'window' && blockedDirs >= 2)) {
        buriedOpenings.push({ x: b.x, y: b.y, z: b.z, role: b.role, blockedBy: sampleBlocker });
      }
    }

    // 3. Check headroom above stairs (walkable step needs >= 2 air cells above unless top-half decorative inverted stairs)
    const norm = normalizeMcBlockName(b.itemName);
    if (norm.endsWith('_stairs') && b.half !== 'top' && (b.role === 'floor' || b.role === 'foundation')) {
      for (const dy of [1, 2]) {
        const up = draftMap.get(`${b.x},${b.y + dy},${b.z}`);
        if (up && up.role !== 'torch') {
          lowHeadroom.push({
            x: b.x,
            y: b.y,
            z: b.z,
            role: b.role,
            blockedAtY: b.y + dy,
            blocker: up.itemName,
          });
          break;
        }
      }
    }
  }

  const issues =
    floatingSupports.length + buriedOpenings.length + lowHeadroom.length + protectedCollisions.length;
  const summary =
    issues === 0
      ? '地形贴合体检全部通过：无悬空柱脚、无埋门埋窗、无净空不足、无玩家禁区冲突。'
      : `发现地形贴合问题：悬空地基=${floatingSupports.length}，被土埋住的门窗=${buriedOpenings.length}，净空不足=${lowHeadroom.length}，玩家禁区冲突=${protectedCollisions.length}。`;

  return {
    ok: issues === 0,
    floatingSupports: floatingSupports.slice(0, 30),
    buriedOpenings: buriedOpenings.slice(0, 20),
    lowHeadroom: lowHeadroom.slice(0, 20),
    protectedCollisions: protectedCollisions.slice(0, 20),
    summary,
  };
}

export interface LiveDiffAnalysisResult {
  readonly addedCount: number;
  readonly removedFromExistingCount: number;
  readonly changedCount: number;
  readonly orphanedOldBlocksCount: number;
  readonly orphanedOldBlocksSample: readonly { readonly x: number; readonly y: number; readonly z: number; readonly liveName: string }[];
  readonly neighborOverlaps: readonly { readonly id: string; readonly label: string; readonly distanceBlocks: number; readonly overlappingCells: number }[];
  readonly externalStructureOverlaps?: readonly { readonly id: string; readonly label: string; readonly distanceBlocks: number; readonly overlappingCells: number; readonly isProtected: boolean }[];
  readonly noTouchZoneOverlaps?: readonly { readonly label: string; readonly overlappingCells: number }[];
  readonly summary: string;
}

export function analyzeBlueprintLiveDiff(
  spec: BlueprintSpec,
  sandbox: BlueprintSiteSandbox,
): LiveDiffAnalysisResult {
  const draftMap = new Map<string, BlueprintBlockSpec>();
  for (const b of spec.blocks) draftMap.set(`${b.x},${b.y},${b.z}`, b);
  const clearSet = new Set<string>();
  for (const a of spec.reservedAir) clearSet.add(`${a.x},${a.y},${a.z}`);

  let addedCount = 0;
  let changedCount = 0;
  let removedFromExistingCount = 0;
  const orphaned: { x: number; y: number; z: number; liveName: string }[] = [];

  if (sandbox.existingSpec !== null) {
    const prevMap = new Map<string, BlueprintBlockSpec>();
    for (const pb of sandbox.existingSpec.blocks) prevMap.set(`${pb.x},${pb.y},${pb.z}`, pb);

    for (const [k, nb] of draftMap.entries()) {
      const pb = prevMap.get(k);
      if (!pb) {
        addedCount += 1;
      } else if (
        normalizeMcBlockName(pb.itemName) !== normalizeMcBlockName(nb.itemName) ||
        (pb.facing ?? '') !== (nb.facing ?? '') ||
        (pb.half ?? '') !== (nb.half ?? '')
      ) {
        changedCount += 1;
      }
    }
    for (const [k, pb] of prevMap.entries()) {
      if (!draftMap.has(k)) {
        removedFromExistingCount += 1;
        const lv = sandbox.liveVoxels.get(k);
        if (lv && !clearSet.has(k)) {
          orphaned.push({ x: pb.x, y: pb.y, z: pb.z, liveName: lv.name });
        }
      }
    }
  } else {
    addedCount = spec.blocks.length;
  }

  const neighborOverlaps: LiveDiffAnalysisResult['neighborOverlaps'][number][] = [];
  for (const n of sandbox.neighborBlueprints) {
    const overlapsBox =
      spec.bounds.min.x <= n.bounds.max.x &&
      spec.bounds.max.x >= n.bounds.min.x &&
      spec.bounds.min.y <= n.bounds.max.y &&
      spec.bounds.max.y >= n.bounds.min.y &&
      spec.bounds.min.z <= n.bounds.max.z &&
      spec.bounds.max.z >= n.bounds.min.z;
    if (overlapsBox) {
      let cells = 0;
      for (const b of spec.blocks) {
        if (
          b.x >= n.bounds.min.x &&
          b.x <= n.bounds.max.x &&
          b.y >= n.bounds.min.y &&
          b.y <= n.bounds.max.y &&
          b.z >= n.bounds.min.z &&
          b.z <= n.bounds.max.z
        ) {
          cells += 1;
        }
      }
      neighborOverlaps.push({
        id: n.id,
        label: n.label,
        distanceBlocks: n.distanceBlocks,
        overlappingCells: cells,
      });
    }
  }

  const externalStructureOverlaps: {
    readonly id: string;
    readonly label: string;
    readonly distanceBlocks: number;
    readonly overlappingCells: number;
    readonly isProtected: boolean;
  }[] = [];
  for (const ext of sandbox.externalStructures) {
    const overlapsBox =
      spec.bounds.min.x <= ext.bounds.max.x &&
      spec.bounds.max.x >= ext.bounds.min.x &&
      spec.bounds.min.y <= ext.bounds.max.y &&
      spec.bounds.max.y >= ext.bounds.min.y &&
      spec.bounds.min.z <= ext.bounds.max.z &&
      spec.bounds.max.z >= ext.bounds.min.z;
    if (overlapsBox) {
      let cells = 0;
      for (const b of spec.blocks) {
        if (
          b.x >= ext.bounds.min.x &&
          b.x <= ext.bounds.max.x &&
          b.y >= ext.bounds.min.y &&
          b.y <= ext.bounds.max.y &&
          b.z >= ext.bounds.min.z &&
          b.z <= ext.bounds.max.z
        ) {
          cells += 1;
        }
      }
      externalStructureOverlaps.push({
        id: ext.id,
        label: ext.label,
        distanceBlocks: ext.distanceBlocks,
        overlappingCells: cells,
        isProtected: ext.isProtected,
      });
    }
  }

  const noTouchZoneOverlaps: { readonly label: string; readonly overlappingCells: number }[] = [];
  for (const z of sandbox.noTouchZones) {
    const overlapsBox =
      spec.bounds.min.x <= z.max.x &&
      spec.bounds.max.x >= z.min.x &&
      spec.bounds.min.y <= z.max.y &&
      spec.bounds.max.y >= z.min.y &&
      spec.bounds.min.z <= z.max.z &&
      spec.bounds.max.z >= z.min.z;
    if (overlapsBox) {
      let cells = 0;
      for (const b of spec.blocks) {
        if (
          b.x >= z.min.x &&
          b.x <= z.max.x &&
          b.y >= z.min.y &&
          b.y <= z.max.y &&
          b.z >= z.min.z &&
          b.z <= z.max.z
        ) {
          cells += 1;
        }
      }
      noTouchZoneOverlaps.push({
        label: z.label || '禁动区',
        overlappingCells: cells,
      });
    }
  }

  const parts: string[] = [];
  if (sandbox.existingSpec !== null) {
    parts.push(`相对原蓝图：新增 ${addedCount} 格、修改 ${changedCount} 格、移出 ${removedFromExistingCount} 格`);
    if (orphaned.length > 0) {
      parts.push(
        `注意：有 ${orphaned.length} 格原建筑实景方块已移出新蓝图但尚未加入 reservedAir(reason:"terrain_clear")，施工时若不标明将残留在原地！`,
      );
    }
  } else {
    parts.push(`全新蓝图共 ${addedCount} 格`);
  }
  if (neighborOverlaps.length > 0) {
    parts.push(
      `与邻近建筑包围盒重叠：${neighborOverlaps.map((o) => `「${o.label}」(${o.overlappingCells}格)`).join('、')}`,
    );
  }
  if (externalStructureOverlaps.length > 0) {
    parts.push(
      `与周边非蓝图人造物包围盒重叠：${externalStructureOverlaps.map((o) => `「${o.label}」(${o.overlappingCells}格${o.isProtected ? '/受保护' : ''})`).join('、')}`,
    );
  }
  if (noTouchZoneOverlaps.length > 0) {
    parts.push(
      `警告：与显式禁动区重叠：${noTouchZoneOverlaps.map((o) => `「${o.label}」(${o.overlappingCells}格)`).join('、')}`,
    );
  }

  return {
    addedCount,
    removedFromExistingCount,
    changedCount,
    orphanedOldBlocksCount: orphaned.length,
    orphanedOldBlocksSample: orphaned.slice(0, 30),
    neighborOverlaps,
    externalStructureOverlaps,
    noTouchZoneOverlaps,
    summary: parts.join('；'),
  };
}

// ---------------------------------------------------------------------------
// Incremental Blueprint Patcher (`mc_blueprint_patch`)
// ---------------------------------------------------------------------------

export interface BlueprintPatchInput {
  readonly set?: readonly {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly itemName: string;
    readonly role?: BlueprintBlockRole;
    readonly facing?: BlueprintBlockSpec['facing'];
    readonly half?: BlueprintBlockSpec['half'];
    readonly axis?: BlueprintBlockSpec['axis'];
    readonly face?: BlueprintBlockSpec['face'];
  }[];
  readonly remove?: readonly {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly clearLive?: boolean;
  }[];
  readonly replace?: readonly {
    readonly fromItem: string;
    readonly toItem: string;
    readonly region?: {
      readonly minX: number;
      readonly maxX: number;
      readonly minY: number;
      readonly maxY: number;
      readonly minZ: number;
      readonly maxZ: number;
    };
  }[];
  readonly addReservedAir?: readonly BlueprintAirSpec[];
  readonly removeReservedAir?: readonly BlockPos[];
  readonly label?: string;
}

export function applyBlueprintDraftPatch(
  baseSpec: BlueprintSpec,
  patch: BlueprintPatchInput,
): {
  readonly label: string;
  readonly blocks: BlueprintBlockSpec[];
  readonly reservedAir: BlueprintAirSpec[];
  readonly stats: {
    readonly setCount: number;
    readonly removedCount: number;
    readonly replacedCount: number;
    readonly addedAirCount: number;
    readonly removedAirCount: number;
  };
} {
  const blockMap = new Map<string, BlueprintBlockSpec>();
  for (const b of baseSpec.blocks) {
    blockMap.set(`${b.x},${b.y},${b.z}`, { ...b });
  }
  const airMap = new Map<string, BlueprintAirSpec>();
  for (const a of baseSpec.reservedAir) {
    airMap.set(`${a.x},${a.y},${a.z}`, { ...a });
  }

  let removedCount = 0;
  let setCount = 0;
  let replacedCount = 0;
  let addedAirCount = 0;
  let removedAirCount = 0;

  // 1. Remove blocks
  for (const r of patch.remove ?? []) {
    const x = Math.floor(r.x);
    const y = Math.floor(r.y);
    const z = Math.floor(r.z);
    const k = `${x},${y},${z}`;
    if (blockMap.delete(k)) {
      removedCount += 1;
    }
    if (r.clearLive !== false) {
      if (!airMap.has(k)) {
        airMap.set(k, { x, y, z, reason: 'terrain_clear' });
        addedAirCount += 1;
      }
    }
  }

  // 2. Material replace
  for (const rep of patch.replace ?? []) {
    const fromNorm = normalizeMcBlockName(rep.fromItem);
    const toNorm = normalizeMcBlockName(rep.toItem);
    const reg = rep.region;
    for (const [k, b] of blockMap.entries()) {
      if (normalizeMcBlockName(b.itemName) !== fromNorm) continue;
      if (
        reg !== undefined &&
        (b.x < reg.minX || b.x > reg.maxX || b.y < reg.minY || b.y > reg.maxY || b.z < reg.minZ || b.z > reg.maxZ)
      ) {
        continue;
      }
      blockMap.set(k, { ...b, itemName: toNorm });
      replacedCount += 1;
    }
  }

  // 3. Set / overwrite blocks
  for (const s of patch.set ?? []) {
    const x = Math.floor(s.x);
    const y = Math.floor(s.y);
    const z = Math.floor(s.z);
    const k = `${x},${y},${z}`;
    const prev = blockMap.get(k);
    const next: BlueprintBlockSpec = {
      x,
      y,
      z,
      itemName: normalizeMcBlockName(s.itemName),
      role: s.role ?? prev?.role ?? 'wall',
      ...(s.facing !== undefined ? { facing: s.facing } : {}),
      ...(s.half !== undefined ? { half: s.half } : {}),
      ...(s.axis !== undefined ? { axis: s.axis } : {}),
      ...(s.face !== undefined ? { face: s.face } : {}),
    };
    blockMap.set(k, next);
    airMap.delete(k);
    setCount += 1;
  }

  // 4. Explicit reservedAir edits
  for (const pos of patch.removeReservedAir ?? []) {
    const k = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    if (airMap.delete(k)) removedAirCount += 1;
  }
  for (const a of patch.addReservedAir ?? []) {
    const x = Math.floor(a.x);
    const y = Math.floor(a.y);
    const z = Math.floor(a.z);
    const k = `${x},${y},${z}`;
    if (!blockMap.has(k)) {
      airMap.set(k, { x, y, z, reason: a.reason });
      addedAirCount += 1;
    }
  }

  const label =
    typeof patch.label === 'string' && patch.label.trim() !== ''
      ? patch.label.trim()
      : baseSpec.label;

  return {
    label,
    blocks: [...blockMap.values()],
    reservedAir: [...airMap.values()],
    stats: { setCount, removedCount, replacedCount, addedAirCount, removedAirCount },
  };
}
