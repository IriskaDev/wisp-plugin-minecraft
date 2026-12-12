/**
 * Minecraft 专用建筑规划后台循环（`mc-blueprint`）：
 *   - 主循环仅负责勘址与写明详细设计需求（`mc_blueprint(op="design" | "revise")`），不套用任何死模板；
 *   - 后台隔离循环以 `reasoningEffort: 'max'`（除非实体模型显式设为 `'none'`）接收「设计需求 brief + 实测近场地形快照（严格标明自然地形可因地制宜挖平修整，仅 protected_player_blocks 禁碰）」；
 *   - 通过 `mc_blueprint_draft`（隔离 JS 沙箱参数化算图 + 确定性结构体检 + ASCII 逐层预览）与 `mc_blueprint_probe_terrain` 迭代至全绿后再 `mc_blueprint_commit` 持久化留档，唤醒主循环施工。
 */

import type { Context } from '@deepseek-ai/cordis';
import {
  defineTool,
  type Json,
  type JsonSchema,
  type LoopSpec,
  type StepPreLlmState,
} from '@wisp/plugin-api';
import type { BlockPos, McBotLike } from '../primitives/world.js';
import { toVec3 } from '../primitives/world.js';
import { runBlueprintDraftJs } from '../sandbox/blueprint-draft-runner.js';
import {
  MAX_BLUEPRINT_BLOCKS,
  validateBlueprintDraft,
  verifyBlueprintIntegrity,
  isWaterSourceBlock,
  type BlueprintBlockSpec,
  type BlueprintDesignBrief,
  type BlueprintSpec,
} from './blueprint-store.js';
import {
  classifyLiveBlock,
  collectOwnBlueprintBlockKeys,
  sampleBlueprintTerrain,
  type BlueprintTerrainSnapshot,
} from './blueprint-terrain.js';
import { normalizeMcBlockName } from './supervisor.js';

export const MC_BLUEPRINT_LOOP_KIND = 'mc-blueprint';
export const MC_BLUEPRINT_SECTION_NAME = 'mc-blueprint-architect-system';
export const MAX_CONCURRENT_BLUEPRINT_DESIGNS_PER_ENTITY = 4;

export const MC_BLUEPRINT_TOOL_NAMES = [
  'mc_blueprint_probe_terrain',
  'mc_blueprint_draft',
  'mc_blueprint_commit',
] as const;

export type McBlueprintToolName = (typeof MC_BLUEPRINT_TOOL_NAMES)[number];

export interface BlueprintDesignRequestInput {
  readonly entityId: string;
  readonly id: string;
  readonly mode: 'design' | 'revise';
  readonly label?: string;
  readonly anchor: BlockPos;
  readonly footprintHint?: string;
  readonly terrainSummary: string;
  readonly prompt: string;
  readonly strictMaterials?: boolean;
  readonly existingSpec?: BlueprintSpec | null;
}

export type BlueprintDesignResult =
  | {
      readonly ok: true;
      readonly mode: 'design' | 'revise';
      readonly id: string;
      readonly label: string;
      readonly totalBlocks: number;
      readonly bounds: BlueprintSpec['bounds'];
      readonly requiredMaterials: Readonly<Record<string, number>>;
      readonly materialShortfall: Readonly<Record<string, number>>;
      readonly architectNotes: string;
      readonly asciiPreview: string;
      readonly warnings: readonly string[];
      readonly overlappingBlueprints?: readonly {
        readonly id: string;
        readonly label: string;
        readonly status: string;
      }[];
    }
  | {
      readonly ok: false;
      readonly mode: 'design' | 'revise';
      readonly id: string;
      readonly reason: string;
      readonly detail: string;
    };

export interface BlueprintDispatchAck {
  readonly ok: boolean;
  readonly accepted: boolean;
  readonly status: 'designing' | 'busy' | 'halted' | 'rejected';
  readonly id: string;
  readonly detail: string;
}

export interface McBlueprintArchitectHost {
  getEntityBlueprintRuntimeContext(entityId: string): {
    readonly bot: McBotLike | null;
    readonly worldKey: string;
    readonly selfPos: BlockPos | null;
    readonly inventoryCounts: ReadonlyMap<string, number>;
    readonly ownBlueprints: readonly BlueprintSpec[];
    readonly isSelfPlaced: (pos: BlockPos, blockName?: string | null) => boolean;
    readonly isProtectedPlayerBlock: (pos: BlockPos, blockName: string) => boolean;
  } | null;
  commitDesignedBlueprint(
    entityId: string,
    spec: BlueprintSpec,
  ): Promise<
    | {
        readonly ok: true;
        readonly spec: BlueprintSpec;
        readonly overlappingBlueprints?: readonly {
          readonly id: string;
          readonly label: string;
          readonly status: string;
        }[];
      }
    | { readonly ok: false; readonly error: string }
  >;
  notifyBlueprintDesignFinished(entityId: string, result: BlueprintDesignResult): void;
}

export type BlueprintDesignPhase =
  | 'queued'
  | 'probing'
  | 'drafting'
  | 'validating'
  | 'committing'
  | 'waiting_retry'
  | 'cancelled'
  | 'completed';

export interface BlueprintDesignStatusSnapshot {
  readonly id: string;
  readonly label: string;
  readonly mode: 'design' | 'revise';
  readonly phase: BlueprintDesignPhase;
  readonly startedAtMs: number;
  readonly elapsedMs: number;
  readonly lastActivityAtMs: number;
  readonly probeCount: number;
  readonly draftCount: number;
  readonly retryCount: number;
  readonly hasValidDraft: boolean;
  readonly lastDraftErrorCount: number;
  readonly lastDraftErrors: readonly string[];
}

export interface BlueprintCancelResult {
  readonly ok: boolean;
  readonly cancelledIds: readonly string[];
  readonly notFoundId?: string;
  readonly detail: string;
}

type SubAgentLoopSpec = LoopSpec & {
  readonly loopId?: string;
  readonly timeoutMs?: number | null;
  readonly streamIdleTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly captureReasoning?: boolean;
};

export interface BlueprintArchitectController {
  dispatchDesign(req: BlueprintDesignRequestInput): BlueprintDispatchAck;
  getActiveDesignId(entityId: string): string | null;
  getActiveDesignIds(entityId: string): readonly string[];
  getDesignStatus(entityId: string, id?: string): readonly BlueprintDesignStatusSnapshot[];
  cancelDesign(entityId: string, id?: string, reason?: string): BlueprintCancelResult;
  awaitIdle(): Promise<void>;
  dispose(): void;
}

interface ActiveDesignSession {
  readonly sessionId: string;
  readonly request: BlueprintDesignRequestInput;
  readonly initialTerrain: BlueprintTerrainSnapshot;
  readonly startedAtMs: number;
  readonly abortController: AbortController;
  cancelled: boolean;
  cancelReason: string | null;
  phase: BlueprintDesignPhase;
  probeCount: number;
  draftCount: number;
  retryCount: number;
  lastActivityAtMs: number;
  candidateSpec: BlueprintSpec | null;
  candidateMaterials: Readonly<Record<string, number>> | null;
  candidateShortfall: Readonly<Record<string, number>> | null;
  candidateWarnings: readonly string[];
  lastDraftErrors: readonly string[];
  committedResult: BlueprintDesignResult | null;
}

const PROBE_TERRAIN_PARAMS: JsonSchema = {
  type: 'object',
  properties: {
    minX: { type: 'integer', description: '查询盒最小 X 坐标' },
    maxX: { type: 'integer', description: '查询盒最大 X 坐标' },
    minY: { type: 'integer', description: '查询盒最小 Y 坐标' },
    maxY: { type: 'integer', description: '查询盒最大 Y 坐标' },
    minZ: { type: 'integer', description: '查询盒最小 Z 坐标' },
    maxZ: { type: 'integer', description: '查询盒最大 Z 坐标' },
  },
  required: ['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ'],
  additionalProperties: false,
};

const DRAFT_BLUEPRINT_PARAMS: JsonSchema = {
  type: 'object',
  properties: {
    code: {
      type: 'string',
      minLength: 10,
      description:
        '同步纯 JS 蓝图生成脚本（推荐写 function generate(input) { ... return { label, blocks, reservedAir }; }；每个 block 推荐显式标明 role: foundation/floor/wall/roof/window/door/furnishing/torch/farmland/water/fence/fence_gate；有向方块务必标全 axis("x"|"y"|"z", 原木立柱/横梁)、facing("north"|"south"|"east"|"west"|"up"|"down", 楼梯/门/床/墙火把/箱/炉/漏斗等)、half("top"|"bottom", 倒置/正放楼梯与半砖/垂悬灯笼) 与 face("floor"|"wall"|"ceiling", 拉杆/按钮/砂轮)；可通过 input.anchor、input.terrain.surfaceAt(x,z)、input.terrain.blockAt(x,y,z)、input.terrain.isProtected(x,y,z)、input.terrain.isWaterSource(x,y,z)、input.inventory、input.existingBlueprint 获取实测上下文）。',
    },
    label: {
      type: 'string',
      maxLength: 80,
      description: '可选可读建筑标题（如 "黑橡框橡木坡顶小屋"、"河畔全封闭小麦田"）',
    },
    notes: {
      type: 'string',
      maxLength: 800,
      description: '可选结构草稿说明（建筑思路、配色层次、修整地形做法）',
    },
    strictMaterials: {
      type: 'boolean',
      description: '是否严格禁止同类木材/石料替换（默认 false）',
    },
    allowOpenWater: {
      type: 'boolean',
      description: '是否允许开放式瀑布/水渠/水电梯而不强制水格四壁全围（默认 false）',
    },
    allowAnyWoodTone: {
      type: 'boolean',
      description: '是否允许跨木料色系自由混拼替代（默认 false）',
    },
  },
  required: ['code'],
  additionalProperties: false,
};

const COMMIT_BLUEPRINT_PARAMS: JsonSchema = {
  type: 'object',
  properties: {
    label: {
      type: 'string',
      maxLength: 80,
      description: '可选覆盖最终留档标题',
    },
    architectNotes: {
      type: 'string',
      minLength: 4,
      maxLength: 1200,
      description:
        '必填留档设计说明：写清结构布局、材质层次、地形修整/引水做法、门窗朝向与施工注意事项，供后续续建或损毁修补检索参考。',
    },
  },
  required: ['architectNotes'],
  additionalProperties: false,
};

function asJsonValue<T>(v: T): Json {
  return JSON.parse(JSON.stringify(v)) as Json;
}

const PROBE_NATURAL_GROUND_NAMES = new Set([
  'dirt',
  'coarse_dirt',
  'podzol',
  'mycelium',
  'grass_block',
  'grass_path',
  'dirt_path',
  'stone',
  'andesite',
  'diorite',
  'granite',
  'deepslate',
  'short_grass',
  'tall_grass',
  'grass',
  'fern',
  'large_fern',
  'snow',
]);

function probeLayerGlyph(
  norm: string,
  cat: 'editable_terrain' | 'own_structure' | 'protected_player_block',
  waterSource?: boolean,
): string {
  if (cat === 'protected_player_block') return 'P';
  if (cat === 'own_structure') return 'B';
  if (norm === 'water' || norm === 'flowing_water') return waterSource === true ? '~' : '≈';
  if (
    norm === 'grass_block' ||
    norm === 'dirt' ||
    norm === 'coarse_dirt' ||
    norm === 'podzol' ||
    norm === 'mycelium' ||
    norm === 'grass_path' ||
    norm === 'dirt_path'
  ) {
    return 'g';
  }
  if (
    norm === 'stone' ||
    norm === 'cobblestone' ||
    norm === 'andesite' ||
    norm === 'diorite' ||
    norm === 'granite' ||
    norm === 'deepslate' ||
    norm.endsWith('_ore') ||
    norm === 'gravel' ||
    norm === 'sand' ||
    norm === 'red_sand'
  ) {
    return 's';
  }
  if (norm.endsWith('_leaves')) return 't';
  if (norm.endsWith('_log') || norm.endsWith('_wood')) return 'L';
  if (norm.endsWith('_planks') || norm.endsWith('_stairs') || norm.endsWith('_slab')) return 'w';
  if (norm.endsWith('_fence') || norm.endsWith('_fence_gate') || norm.endsWith('_wall')) return 'f';
  if (norm.endsWith('_door') || norm.endsWith('_trapdoor')) return 'D';
  if (norm === 'torch' || norm === 'wall_torch' || norm === 'lantern' || norm === 'soul_torch' || norm === 'soul_wall_torch') {
    return 'T';
  }
  return 'o';
}

function isNotableEditableBlock(norm: string): boolean {
  if (PROBE_NATURAL_GROUND_NAMES.has(norm)) return false;
  if (norm.endsWith('_leaves')) return false;
  return true;
}

function isPriorityYieldError(code?: string, message?: string, err?: unknown): boolean {
  const parts: string[] = [];
  if (typeof code === 'string') parts.push(code);
  if (typeof message === 'string') parts.push(message);
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; message?: unknown; details?: unknown; data?: unknown };
    if (typeof e.code === 'string') parts.push(e.code);
    if (typeof e.message === 'string') parts.push(e.message);
    for (const meta of [e.details, e.data]) {
      if (meta && typeof meta === 'object') {
        const scopeVal = (meta as { scope?: unknown }).scope;
        if (typeof scopeVal === 'string') parts.push(scopeVal);
      }
    }
  }
  return /priority-yield|concurrency|退让|并发暂满/i.test(parts.join(' '));
}

function buildBlueprintRevisionDiff(
  prevBlocks: readonly BlueprintBlockSpec[],
  nextBlocks: readonly BlueprintBlockSpec[],
): {
  readonly prevTotal: number;
  readonly nextTotal: number;
  readonly addedCount: number;
  readonly removedCount: number;
  readonly materialChangedCount: number;
  readonly sampleRemoved: readonly {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly role: string;
    readonly itemName: string;
  }[];
  readonly sampleChanged: readonly {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly prevItem: string;
    readonly nextItem: string;
    readonly prevRole: string;
    readonly nextRole: string;
  }[];
  readonly warning?: string;
} {
  const keyOf = (b: { readonly x: number; readonly y: number; readonly z: number }): string =>
    `${b.x},${b.y},${b.z}`;
  const prevMap = new Map<string, BlueprintBlockSpec>();
  for (const b of prevBlocks) prevMap.set(keyOf(b), b);
  const nextMap = new Map<string, BlueprintBlockSpec>();
  for (const b of nextBlocks) nextMap.set(keyOf(b), b);

  let addedCount = 0;
  const removed: BlueprintBlockSpec[] = [];
  const changed: { readonly prev: BlueprintBlockSpec; readonly next: BlueprintBlockSpec }[] = [];

  for (const [k, nb] of nextMap.entries()) {
    const pb = prevMap.get(k);
    if (!pb) {
      addedCount += 1;
    } else if (
      pb.itemName !== nb.itemName ||
      pb.role !== nb.role ||
      (pb.facing ?? '') !== (nb.facing ?? '') ||
      (pb.half ?? '') !== (nb.half ?? '') ||
      (pb.axis ?? '') !== (nb.axis ?? '') ||
      (pb.face ?? '') !== (nb.face ?? '')
    ) {
      changed.push({ prev: pb, next: nb });
    }
  }
  for (const [k, pb] of prevMap.entries()) {
    if (!nextMap.has(k)) {
      removed.push(pb);
    }
  }

  const prevTotal = prevBlocks.length;
  const nextTotal = nextBlocks.length;
  const removedCount = removed.length;
  const exceedsThreshold = removedCount > 8 || (prevTotal > 0 && removedCount / prevTotal > 0.1);

  return {
    prevTotal,
    nextTotal,
    addedCount,
    removedCount,
    materialChangedCount: changed.length,
    sampleRemoved: removed.slice(0, 8).map((b) => ({
      x: b.x,
      y: b.y,
      z: b.z,
      role: b.role,
      itemName: b.itemName,
    })),
    sampleChanged: changed.slice(0, 8).map((c) => ({
      x: c.next.x,
      y: c.next.y,
      z: c.next.z,
      prevItem: c.prev.itemName,
      nextItem: c.next.itemName,
      prevRole: c.prev.role,
      nextRole: c.next.role,
    })),
    ...(exceedsThreshold
      ? {
          warning: `警告：本次 revise 删除了原蓝图 ${removedCount}/${prevTotal} 格（超过 10% 或 >8 格），请核对 sampleRemoved 确认没有意外丢失原坡地地基或主体结构！`,
        }
      : {}),
  };
}

function buildArchitectTaskPrompt(
  req: BlueprintDesignRequestInput,
  terrain: BlueprintTerrainSnapshot,
): string {
  const parts: string[] = [
    `[蓝图规划任务 · 模式=${req.mode === 'revise' ? 'revise（在已有留档上修订）' : 'design（全新设计）'}]`,
    `- 蓝图 ID: ${req.id}`,
    ...(req.label ? [`- 指定标题: ${req.label}`] : []),
    `- 锚点坐标: (${req.anchor.x}, ${req.anchor.y}, ${req.anchor.z})`,
    ...(req.footprintHint ? [`- 期望占地提示: ${req.footprintHint}`] : []),
    `- 近场地形观察与打算:\n${req.terrainSummary}`,
    `- 完整设计需求简报:\n${req.prompt}`,
  ];

  if (req.mode === 'revise' && req.existingSpec) {
    const ex = req.existingSpec;
    parts.push(
      '',
      '[原留档蓝图快照（供 revise 修订/扩建参考）]',
      `- 原标题: ${ex.label} (${ex.blocks.length} 格, status=${ex.status})`,
      `- 原范围: [${ex.bounds.min.x}..${ex.bounds.max.x}, ${ex.bounds.min.y}..${ex.bounds.max.y}, ${ex.bounds.min.z}..${ex.bounds.max.z}]`,
      '- **revise 增量修订指引**：做局部微调/加装/修补/局部换料时，请直接克隆 `input.existingBlueprint.blocks` 与 `input.existingBlueprint.reservedAir` 做增量修改（或只覆盖局部区域），**严禁重跑依赖 `input.terrain.surfaceAt` 的地基重算逻辑**，以免丢失实景中已建好的坡地支脚或误删主体结构。',
      ...(ex.designBrief?.prompt ? [`- 原设计 brief: ${ex.designBrief.prompt}`] : []),
      ...(ex.architectNotes ? [`- 原建筑说明: ${ex.architectNotes}`] : []),
      ...(ex.asciiPreview ? [`- 原分层切片:\n${ex.asciiPreview}`] : []),
      ...(ex.generatorCode
        ? [`- 原生成脚本（可直接在之上改动并传给 mc_blueprint_draft）:\n\`\`\`js\n${ex.generatorCode.slice(0, 8000)}\n\`\`\``]
        : []),
    );
  }

  parts.push('', terrain.renderedPrompt);
  return parts.join('\n');
}

export function registerMcBlueprintArchitect(
  ctx: Context,
  host: McBlueprintArchitectHost,
): { readonly controller: BlueprintArchitectController; readonly dispose: () => void } {
  let sessionSeq = 0;
  const sessionsById = new Map<string, ActiveDesignSession>();
  const entitySessions = new Map<string, Map<string, ActiveDesignSession>>();
  const detachedEntities = new Set<string>();
  const pendingTasks = new Set<Promise<void>>();
  const disposers: (() => void)[] = [];
  let unloaded = false;

  const toolSet = new Set<string>(MC_BLUEPRINT_TOOL_NAMES);

  const resolveSession = (exec: {
    readonly entityId: string;
    readonly trigger?: { readonly meta?: unknown };
  }): ActiveDesignSession | null => {
    const rawMeta = exec.trigger?.meta;
    if (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
      const m = rawMeta as Record<string, unknown>;
      if (typeof m['blueprintSessionId'] === 'string') {
        const s = sessionsById.get(m['blueprintSessionId']);
        if (s && s.request.entityId === exec.entityId) return s;
      }
      if (typeof m['blueprintId'] === 'string') {
        const s = entitySessions.get(exec.entityId)?.get(m['blueprintId']);
        if (s) return s;
      }
    }
    const byBp = entitySessions.get(exec.entityId);
    if (byBp && byBp.size === 1) {
      return byBp.values().next().value ?? null;
    }
    return null;
  };

  const probeTerrainTool = defineTool<
    { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number },
    Json
  >({
    name: 'mc_blueprint_probe_terrain',
    description:
      '只读探查指定三维包围盒（每次最多 512 格）内的实景方块与产权分类：明确区分自然可挖平地形 editable_terrain、己方建筑 own_structure 与唯一禁碰玩家建筑 protected_player_block，以及静态真水源(waterSource=true)与流动水。',
    mode: 'read',
    loops: [MC_BLUEPRINT_LOOP_KIND],
    parameters: PROBE_TERRAIN_PARAMS,
    async execute(args, exec) {
      const session = resolveSession(exec);
      if (!session) {
        return asJsonValue({ ok: false, reason: 'blueprint_session_or_bot_unavailable' });
      }
      if (session.cancelled || session.abortController.signal.aborted) {
        return asJsonValue({ ok: false, reason: 'design_cancelled', detail: '该蓝图设计已被取消' });
      }
      session.phase = 'probing';
      session.probeCount += 1;
      session.lastActivityAtMs = Date.now();
      const rtCtx = host.getEntityBlueprintRuntimeContext(exec.entityId);
      if (!rtCtx || !rtCtx.bot || typeof rtCtx.bot.blockAt !== 'function') {
        return asJsonValue({ ok: false, reason: 'blueprint_session_or_bot_unavailable' });
      }
      const x0 = Math.floor(Math.min(args.minX, args.maxX));
      const x1 = Math.floor(Math.max(args.minX, args.maxX));
      const y0 = Math.floor(Math.min(args.minY, args.maxY));
      const y1 = Math.floor(Math.max(args.minY, args.maxY));
      const z0 = Math.floor(Math.min(args.minZ, args.maxZ));
      const z1 = Math.floor(Math.max(args.minZ, args.maxZ));
      const vol = (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1);
      if (vol > 512) {
        return asJsonValue({
          ok: false,
          reason: 'probe_box_too_large',
          detail: `探查体积 ${vol} 格超过 512 格上限，请缩小包围盒后分次探查`,
        });
      }

      const ownKeys = collectOwnBlueprintBlockKeys(rtCtx.ownBlueprints);

      const notableEditableBlocks: unknown[] = [];
      const ownBlocks: unknown[] = [];
      const protectedBlocks: unknown[] = [];
      const layerSlices: string[] = [];
      let totalNotableEditable = 0;
      let unloadedCount = 0;

      for (let y = y0; y <= y1; y++) {
        let nonAirInLayer = 0;
        const rows: string[] = [];
        for (let z = z0; z <= z1; z++) {
          let rowChars = '';
          for (let x = x0; x <= x1; x++) {
            const p = { x, y, z };
            const blk = rtCtx.bot.blockAt(toVec3(rtCtx.bot, p));
            if (blk === null || blk === undefined) {
              unloadedCount += 1;
              rowChars += '?';
              continue;
            }
            const name = normalizeMcBlockName(blk.name);
            if (name === 'air' || name === 'cave_air' || name === 'void_air') {
              rowChars += '.';
              continue;
            }
            nonAirInLayer += 1;
            const cat = classifyLiveBlock(p, blk, {
              isSelfPlaced: rtCtx.isSelfPlaced,
              ownBlueprintKeys: ownKeys,
              isProtectedPlayerBlock: rtCtx.isProtectedPlayerBlock,
            });
            const waterSource =
              name === 'water' || name === 'flowing_water' ? isWaterSourceBlock(blk) : undefined;
            rowChars += probeLayerGlyph(name, cat, waterSource);
            const entry = { x, y, z, name, ...(waterSource !== undefined ? { waterSource } : {}) };
            if (cat === 'protected_player_block') {
              protectedBlocks.push(entry);
            } else if (cat === 'own_structure') {
              ownBlocks.push(entry);
            } else if (isNotableEditableBlock(name)) {
              totalNotableEditable += 1;
              if (notableEditableBlocks.length < 120) {
                notableEditableBlocks.push(entry);
              }
            }
          }
          rows.push(`z=${String(z).padStart(4, ' ')} | ${rowChars}`);
        }
        if (nonAirInLayer === 0) {
          layerSlices.push(`Y=${y}: (all air)`);
        } else {
          layerSlices.push(`Y=${y} (x=${x0}..${x1}):\n${rows.join('\n')}`);
        }
      }

      return asJsonValue({
        ok: true,
        volume: vol,
        unloadedCount,
        note: 'editable_terrain 均为自然地形（g草土 s石砂 t树叶 L原木 w木板/楼梯半砖 f栅栏 D门 T火把 ~真静态水 ≈流水 o其它），完全可用 reservedAir(reason="terrain_clear") 挖平修整，或用 foundation 填高顺坡建屋',
        editable_terrain_legend:
          '.空气 ?未加载 P受保护玩家方块(禁碰) B己方建筑 ~静态真水源 ≈流水 g草土 s石砂 t树叶 L原木 w木板楼梯 f栅栏 D门 T火把 o其它',
        layerSlices,
        protected_player_blocks: protectedBlocks,
        own_structures: ownBlocks,
        notableEditableBlocks,
        editableTruncated: totalNotableEditable > notableEditableBlocks.length,
      });
    },
  });

  const draftBlueprintTool = defineTool<
    { code: string; label?: string; notes?: string; strictMaterials?: boolean },
    Json
  >({
    name: 'mc_blueprint_draft',
    description:
      '在隔离纯 JS 沙箱中执行蓝图生成脚本，并立即运行确定性结构体检（防悬空、防撞受保护建筑、防窗洞插火把悬空、农田静态真水源与围栏闭合校验）及生成逐层 ASCII 俯视预览。通过后即可调用 mc_blueprint_commit 留档，未通过请按 errors 修改 code 重试。',
    mode: 'write',
    loops: [MC_BLUEPRINT_LOOP_KIND],
    parameters: DRAFT_BLUEPRINT_PARAMS,
    async execute(args, exec) {
      const session = resolveSession(exec);
      if (!session) {
        return asJsonValue({ ok: false, reason: 'blueprint_session_unavailable' });
      }
      if (session.cancelled || session.abortController.signal.aborted) {
        return asJsonValue({ ok: false, reason: 'design_cancelled', detail: '该蓝图设计已被取消' });
      }
      session.phase = 'drafting';
      session.draftCount += 1;
      session.lastActivityAtMs = Date.now();
      const rtCtx = host.getEntityBlueprintRuntimeContext(exec.entityId);
      if (!rtCtx) {
        return asJsonValue({ ok: false, reason: 'blueprint_session_unavailable' });
      }

      const freshTerrain = sampleBlueprintTerrain({
        bot: rtCtx.bot,
        anchor: session.request.anchor,
        radius: 10,
        ownBlueprints: rtCtx.ownBlueprints,
        isSelfPlaced: rtCtx.isSelfPlaced,
        isProtectedPlayerBlock: rtCtx.isProtectedPlayerBlock,
        inventoryCounts: rtCtx.inventoryCounts,
      });

      const workerInput: Record<string, unknown> = {
        anchor: session.request.anchor,
        footprintHint: session.request.footprintHint ?? null,
        prompt: session.request.prompt,
        terrain: freshTerrain.workerTerrain,
        inventory: Object.fromEntries(rtCtx.inventoryCounts),
        existingBlueprint: session.request.existingSpec
          ? {
              id: session.request.existingSpec.id,
              label: session.request.existingSpec.label,
              origin: session.request.existingSpec.origin,
              bounds: session.request.existingSpec.bounds,
              blocks: session.request.existingSpec.blocks.map((b) => ({
                x: b.x,
                y: b.y,
                z: b.z,
                role: b.role,
                itemName: b.itemName,
                ...(b.facing ? { facing: b.facing } : {}),
                ...(b.half ? { half: b.half } : {}),
                ...(b.acceptGroup ? { acceptGroup: b.acceptGroup } : {}),
              })),
              reservedAir: session.request.existingSpec.reservedAir.map((a) => ({
                x: a.x,
                y: a.y,
                z: a.z,
                reason: a.reason,
              })),
              generatorCode: session.request.existingSpec.generatorCode ?? null,
              designBrief: session.request.existingSpec.designBrief ?? null,
            }
          : null,
      };

      const jsRes = await runBlueprintDraftJs({
        code: args.code,
        input: workerInput,
        timeoutMs: 2500,
      });
      if (session.cancelled || session.abortController.signal.aborted) {
        return asJsonValue({ ok: false, reason: 'design_cancelled', detail: '该蓝图设计已被取消' });
      }
      session.lastActivityAtMs = Date.now();
      if (!jsRes.ok) {
        session.lastDraftErrors = [jsRes.error ?? 'JS 生成脚本执行失败'];
        return asJsonValue({
          ok: false,
          phase: 'sandbox_execution',
          error: jsRes.error,
          logs: jsRes.logs,
          elapsedMs: jsRes.elapsedMs,
        });
      }
      session.phase = 'validating';

      const designBrief: BlueprintDesignBrief = {
        prompt: session.request.prompt,
        terrainSummary: session.request.terrainSummary,
        anchor: session.request.anchor,
        ...(session.request.footprintHint ? { footprintHint: session.request.footprintHint } : {}),
        ...(session.request.mode === 'revise' && session.request.existingSpec?.designBrief
          ? {
              revisionHistory: [
                ...(session.request.existingSpec.designBrief.revisionHistory ?? []),
                session.request.existingSpec.designBrief.prompt,
              ].slice(-6),
            }
          : {}),
      };

      const isProtFn = (pos: BlockPos, actualName: string): boolean => {
        if (rtCtx.isSelfPlaced(pos, actualName)) return false;
        return rtCtx.isProtectedPlayerBlock(pos, actualName);
      };

      const mergedLabel =
        (typeof args.label === 'string' && args.label.trim() !== '' ? args.label.trim() : undefined) ??
        jsRes.label ??
        session.request.label ??
        session.request.existingSpec?.label ??
        session.request.id;

      const draftArgs = args as {
        readonly allowOpenWater?: boolean;
        readonly allowAnyWoodTone?: boolean;
      };
      const val = validateBlueprintDraft({
        id: session.request.id,
        worldKey: rtCtx.worldKey,
        label: mergedLabel,
        origin: session.request.anchor,
        blocks: jsRes.blocks,
        reservedAir: jsRes.reservedAir,
        strictMaterials: args.strictMaterials ?? session.request.strictMaterials ?? false,
        ...(draftArgs.allowOpenWater === true ? { allowOpenWater: true } : {}),
        ...(draftArgs.allowAnyWoodTone === true ? { allowAnyWoodTone: true } : {}),
        bot: rtCtx.bot,
        inventoryCounts: rtCtx.inventoryCounts,
        isProtectedBlock: isProtFn,
        designBrief,
        ...(typeof args.notes === 'string' && args.notes.trim() !== ''
          ? { architectNotes: args.notes.trim() }
          : {}),
        generatorCode: args.code,
      });

      if (!val.ok) {
        session.candidateSpec = null;
        session.lastDraftErrors = val.errors;
        return asJsonValue({
          ok: false,
          phase: 'validation',
          errors: val.errors,
          warnings: val.warnings,
          asciiPreview: val.asciiPreview,
          logs: jsRes.logs,
        });
      }

      session.candidateSpec = val.spec;
      session.candidateMaterials = val.requiredMaterials;
      session.candidateShortfall = val.materialShortfall;
      session.candidateWarnings = val.warnings;
      session.lastDraftErrors = [];

      const report = verifyBlueprintIntegrity(rtCtx.bot, val.spec, rtCtx.inventoryCounts);
      const draftWarnings = [...val.warnings];
      if (report.summary.state !== 'unloaded' && report.missingSupport.length > 0) {
        draftWarnings.push(
          `当前实测有 ${report.missingSupport.length} 处蓝图下方或水坑池底/池壁为空气或非实心（将在施工时尝试先垫底；若属悬空/跨沟请考虑补 foundation 地基或调整选址）`,
        );
      }
      const revisionDiff =
        session.request.mode === 'revise' && session.request.existingSpec
          ? buildBlueprintRevisionDiff(session.request.existingSpec.blocks, val.spec.blocks)
          : undefined;

      return asJsonValue({
        ok: true,
        totalBlocks: val.spec.blocks.length,
        reservedAirCount: val.spec.reservedAir.length,
        bounds: val.spec.bounds,
        requiredMaterials: report.summary.state !== 'unloaded' ? report.requiredMaterials : val.requiredMaterials,
        materialShortfall: report.summary.state !== 'unloaded' ? report.materialShortfall : val.materialShortfall,
        warnings: draftWarnings,
        ...(revisionDiff ? { revisionDiff } : {}),
        asciiPreview: val.asciiPreview,
        logs: jsRes.logs,
        nextHint:
          revisionDiff?.warning
            ? `${revisionDiff.warning} 核对无误后再调 mc_blueprint_commit 提交留档。`
            : '请肉眼审视 asciiPreview 检查对称性、屋顶挑檐、门窗门廊或农田闭合度；满意即可调 mc_blueprint_commit 提交留档。',
      });
    },
  });

  const commitBlueprintTool = defineTool<
    { label?: string; architectNotes: string },
    Json
  >({
    name: 'mc_blueprint_commit',
    description:
      '将最近一次通过 mc_blueprint_draft 质检的蓝图草稿连同设计简报、生成脚本与分层预览正式持久化留档（后续可通过 mc_blueprint(op="revise") 修订）。',
    mode: 'write',
    loops: [MC_BLUEPRINT_LOOP_KIND],
    parameters: COMMIT_BLUEPRINT_PARAMS,
    async execute(args, exec) {
      const session = resolveSession(exec);
      if (!session) {
        return asJsonValue({ ok: false, reason: 'blueprint_session_unavailable' });
      }
      if (session.cancelled || session.abortController.signal.aborted) {
        return asJsonValue({ ok: false, reason: 'design_cancelled', detail: '该蓝图设计已被取消' });
      }
      if (!session.candidateSpec) {
        return asJsonValue({
          ok: false,
          reason: 'no_valid_draft',
          detail: '尚无通过确定性质检的草稿，请先调用 mc_blueprint_draft 直到 ok=true 再提交',
        });
      }
      const notes = typeof args.architectNotes === 'string' ? args.architectNotes.trim() : '';
      if (notes.length < 4) {
        return asJsonValue({ ok: false, reason: 'missing_architect_notes', detail: '请填写完整的 architectNotes 留档说明' });
      }
      session.phase = 'committing';
      session.lastActivityAtMs = Date.now();

      const finalLabel =
        typeof args.label === 'string' && args.label.trim() !== ''
          ? args.label.trim()
          : session.candidateSpec.label;
      const specToSave: BlueprintSpec = {
        ...session.candidateSpec,
        label: finalLabel,
        architectNotes: notes,
      };

      if (session.cancelled || session.abortController.signal.aborted) {
        return asJsonValue({ ok: false, reason: 'design_cancelled', detail: '该蓝图设计已被取消' });
      }

      const saved = await host.commitDesignedBlueprint(exec.entityId, specToSave);
      if (!saved.ok) {
        return asJsonValue({ ok: false, reason: 'commit_failed', detail: saved.error });
      }
      if (session.cancelled || session.abortController.signal.aborted) {
        return asJsonValue({
          ok: false,
          reason: 'design_cancelled',
          detail: '蓝图提交期间收到取消请求，已中止留档通知',
        });
      }

      const rtCtx = host.getEntityBlueprintRuntimeContext(exec.entityId);
      const report = rtCtx
        ? verifyBlueprintIntegrity(rtCtx.bot, saved.spec, rtCtx.inventoryCounts)
        : null;
      const reqMats =
        report && report.summary.state !== 'unloaded'
          ? report.requiredMaterials
          : (session.candidateMaterials ?? {});
      const shortfall =
        report && report.summary.state !== 'unloaded'
          ? report.materialShortfall
          : (session.candidateShortfall ?? {});

      session.phase = 'completed';
      session.lastActivityAtMs = Date.now();
      const overlapList = saved.overlappingBlueprints ?? [];
      session.committedResult = {
        ok: true,
        mode: session.request.mode,
        id: saved.spec.id,
        label: saved.spec.label,
        totalBlocks: saved.spec.blocks.length,
        bounds: saved.spec.bounds,
        requiredMaterials: reqMats,
        materialShortfall: shortfall,
        architectNotes: notes,
        asciiPreview: saved.spec.asciiPreview ?? '',
        warnings: session.candidateWarnings,
        ...(overlapList.length > 0 ? { overlappingBlueprints: overlapList } : {}),
      };

      return asJsonValue({
        ok: true,
        id: saved.spec.id,
        label: saved.spec.label,
        totalBlocks: saved.spec.blocks.length,
        materialShortfall: shortfall,
        ...(overlapList.length > 0
          ? {
              overlappingBlueprints: overlapList,
              warnings: [
                ...session.candidateWarnings,
                `注意：新蓝图与既有蓝图 ${overlapList.map((o) => `「${o.label}」(${o.id}/${o.status})`).join('、')} 包围盒重叠，施工或清理前请确认是否先拆除旧结构`,
              ],
            }
          : {}),
      });
    },
  });

  if (typeof (ctx.tools as { register?: unknown } | undefined)?.register === 'function') {
    disposers.push(ctx.tools.register(probeTerrainTool));
    disposers.push(ctx.tools.register(draftBlueprintTool));
    disposers.push(ctx.tools.register(commitBlueprintTool));
  }

  if (typeof (ctx.tools as { restrict?: unknown } | undefined)?.restrict === 'function') {
    disposers.push(
      ctx.tools.restrict((tool, restrictCtx) => {
        if (restrictCtx.loopKind === MC_BLUEPRINT_LOOP_KIND) {
          return (
            toolSet.has(tool.name) &&
            (entitySessions.get(restrictCtx.scope.entityId)?.size ?? 0) > 0
          );
        }
        return !toolSet.has(tool.name);
      }),
    );
  }

  if (typeof (ctx.prompts as { section?: unknown } | undefined)?.section === 'function') {
    disposers.push(
      ctx.prompts.section({
        name: MC_BLUEPRINT_SECTION_NAME,
        order: 62,
        loops: [MC_BLUEPRINT_LOOP_KIND],
        text: [
          '[Minecraft 蓝图规划设计准则（非模板 · 参数化出图 · 留档可修）]',
          '- **近场地形产权与修整自由（极重要）**：近场快照里的 `editable_terrain`（草/土/石/沙/树/水等）全都是**自然地形，绝不是禁拆建筑**！你可以顺坡筑石基，也完全可以通过 `reservedAir`（`reason: "terrain_clear"`）把坡顶/杂树/土包铲平、用 `foundation` 填平低洼，唯一严禁触碰的只有 `protected_player_blocks`。',
          '- **建筑风格建议 & 显式 role/朝向标注**：通常建议优先设计有层次与门窗比例的建筑；若主人或角色明确需要极简平顶/混合木料结构也可按需设计。每个方块请显式标明 `role`（`foundation`/`floor`/`wall`/`roof`/`window`/`door`/`furnishing`/`torch`/`farmland`/`water`/`fence`/`fence_gate`），尤其是屋顶务必标 `role: "roof"` 以便闭合净空巡检；原木/柱体务必标 `axis: "y"`（竖柱）或 `"x" | "z"`（屋脊/横梁）；人字坡/挑檐楼梯与半砖按坡向与倒正置标 `facing` + `half`（垂悬灯笼标 `half: "top"`）；门/窗框/床/壁挂火把/工作台/熔炉/箱子标明正面或墙面外法向 `facing`（拉杆/按钮/砂轮标 `face: "floor"|"wall"|"ceiling"`），室内床头与功能块正面务必朝向室内通道且不贴实墙堵死。',
          `- **物理依附规则**：壁挂火把严禁悬空或贴空气/玻璃格，需贴着**实心墙面/装饰实心柱（含 furnishing 实心块）**或直接插在实心地面上；规模控制在 <= ${MAX_BLUEPRINT_BLOCKS} 格以内并兼顾当前背包材料余量。`,
          '- **农田与水景规划**：规划封闭蓄水池 `role: "water"` 时，通常需池底（y-1）与四壁实心防漏；若规划瀑布、开放水渠、护城河等开放水景，可传 `allowOpenWater: true`（降级为 warning 提示）。农田 4 格内缺真水源、仅有流动水或未闭合围栏时质检会给 `warning` 提示（可按需补全水源/`fence_gate` 或保持开放式布局）；耕地正上方留空勿盖方格。',
          '- **工作流**：先读实测快照，最多 1–2 次 `mc_blueprint_probe_terrain` 看清现状后立即写清晰对称的 JS 函数 `function generate(input) { ... return { label, blocks, reservedAir }; }` 调 `mc_blueprint_draft`（避免冗长重复推演）→ 认真查看返回的 `errors` 与 `asciiPreview` 逐层切片图，若结构不对称、有错位或质检报错立即改代码重测 → 全绿且满意后调 `mc_blueprint_commit` 写明 `architectNotes` 提交留档。',
        ].join('\n'),
      }),
    );
  }

  if (typeof (ctx.entities as { onAttach?: unknown } | undefined)?.onAttach === 'function') {
    const offAttach = ctx.entities.onAttach((scope) => {
      const eid = scope.entityId;
      detachedEntities.delete(eid);

      const offPreLlm = scope.ctx.on('step/pre-llm', (stepState: StepPreLlmState) => {
        if (stepState.loopKind !== MC_BLUEPRINT_LOOP_KIND) return stepState;
        const ceiling = stepState.scope.config.model.params.reasoningEffort;
        // 仅尊重模型显式禁思考 'none'；design 拉满到 'max'，revise 收束到 'medium' 减少小改动开销
        if (ceiling !== 'none') {
          const rawMeta = stepState.trigger?.meta;
          const metaObj =
            rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
              ? (rawMeta as Record<string, unknown>)
              : null;
          const sessionFromMeta =
            typeof metaObj?.['blueprintSessionId'] === 'string'
              ? sessionsById.get(metaObj['blueprintSessionId'])
              : undefined;
          const mode =
            metaObj?.['mode'] === 'revise' || sessionFromMeta?.request.mode === 'revise'
              ? 'revise'
              : 'design';
          if (mode === 'revise') {
            stepState.reasoningEffort = ceiling === 'low' ? 'low' : 'medium';
          } else {
            stepState.reasoningEffort = 'max';
          }
        }
        return stepState;
      });

      return () => {
        detachedEntities.add(eid);
        const byBp = entitySessions.get(eid);
        if (byBp) {
          for (const s of byBp.values()) {
            s.cancelled = true;
            s.phase = 'cancelled';
            s.abortController.abort('entity_detached');
            sessionsById.delete(s.sessionId);
          }
          entitySessions.delete(eid);
        }
        offPreLlm();
      };
    });
    disposers.push(offAttach);
  }

  const launchDesign = (req: BlueprintDesignRequestInput, initialTerrain: BlueprintTerrainSnapshot): void => {
    const entityId = req.entityId;
    const scope = ctx.entities.get(entityId);
    if (!scope || unloaded || detachedEntities.has(entityId)) return;

    sessionSeq += 1;
    const startedAtMs = Date.now();
    const session: ActiveDesignSession = {
      sessionId: `${entityId}:${req.id}:${sessionSeq}`,
      request: req,
      initialTerrain,
      startedAtMs,
      abortController: new AbortController(),
      cancelled: false,
      cancelReason: null,
      phase: 'queued',
      probeCount: 0,
      draftCount: 0,
      retryCount: 0,
      lastActivityAtMs: startedAtMs,
      candidateSpec: null,
      candidateMaterials: null,
      candidateShortfall: null,
      candidateWarnings: [],
      lastDraftErrors: [],
      committedResult: null,
    };
    sessionsById.set(session.sessionId, session);
    let byBp = entitySessions.get(entityId);
    if (!byBp) {
      byBp = new Map<string, ActiveDesignSession>();
      entitySessions.set(entityId, byBp);
    }
    byBp.set(req.id, session);

    const loopSpec: SubAgentLoopSpec = {
      loopId: `mc-blueprint:${req.id}:${sessionSeq}`,
      loopKind: MC_BLUEPRINT_LOOP_KIND,
      commitMode: 'side-effect-only',
      lane: 'background',
      defaultTaskType: 'external',
      maxStepsPerTurn: 16,
      includePersona: false,
      includeRecentChat: false,
      timeoutMs: null,
      streamIdleTimeoutMs: 180_000,
      signal: session.abortController.signal,
      captureReasoning: true,
    };

    const sleepDelay = (ms: number, signal: AbortSignal): Promise<void> =>
      new Promise((resolveDelay) => {
        if (signal.aborted) {
          resolveDelay();
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          resolveDelay();
        };
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolveDelay();
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
      });

    const isCancelledOrStopping = (): boolean =>
      session.cancelled ||
      session.abortController.signal.aborted ||
      unloaded ||
      detachedEntities.has(entityId);

    const task = (async () => {
      try {
        const promptContent = buildArchitectTaskPrompt(req, initialTerrain);
        let outcome: Awaited<ReturnType<typeof scope.loops.runOnce>> | null = null;
        for (;;) {
          if (isCancelledOrStopping() || !ctx.kernel.gate.running) return;
          try {
            const cand = await scope.loops.runOnce(loopSpec, {
              sourceKind: 'schedule',
              sourceActorId: scope.entityId,
              content: promptContent,
              allowSilence: true,
              meta: {
                kind: MC_BLUEPRINT_LOOP_KIND,
                blueprintId: req.id,
                blueprintSessionId: session.sessionId,
                mode: req.mode,
              },
            });
            if (isCancelledOrStopping()) return;
            if (
              cand.status === 'failed' &&
              isPriorityYieldError(cand.errorCode, cand.errorMessage)
            ) {
              session.retryCount += 1;
              session.phase = 'waiting_retry';
              session.lastActivityAtMs = Date.now();
              await sleepDelay(1200 + Math.floor(Math.random() * 800), session.abortController.signal);
              continue;
            }
            outcome = cand;
            break;
          } catch (err) {
            if (isCancelledOrStopping()) return;
            if (isPriorityYieldError(undefined, undefined, err)) {
              session.retryCount += 1;
              session.phase = 'waiting_retry';
              session.lastActivityAtMs = Date.now();
              await sleepDelay(1200 + Math.floor(Math.random() * 800), session.abortController.signal);
              continue;
            }
            throw err;
          }
        }
        if (isCancelledOrStopping()) return;

        if (session.committedResult !== null) {
          host.notifyBlueprintDesignFinished(entityId, session.committedResult);
          return;
        }

        const errDetail =
          session.lastDraftErrors.length > 0
            ? session.lastDraftErrors.join('；')
            : outcome?.status === 'failed'
              ? (outcome.errorMessage ?? outcome.errorCode ?? '蓝图规划执行失败')
              : '蓝图规划未能在轮次内提交合法蓝图（mc_blueprint_commit 未被调用）';
        host.notifyBlueprintDesignFinished(entityId, {
          ok: false,
          mode: req.mode,
          id: req.id,
          reason: 'blueprint_design_incomplete',
          detail: errDetail,
        });
      } catch (err) {
        if (!isCancelledOrStopping()) {
          host.notifyBlueprintDesignFinished(entityId, {
            ok: false,
            mode: req.mode,
            id: req.id,
            reason: 'blueprint_design_error',
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        sessionsById.delete(session.sessionId);
        const curMap = entitySessions.get(entityId);
        if (curMap?.get(req.id) === session) {
          curMap.delete(req.id);
          if (curMap.size === 0) {
            entitySessions.delete(entityId);
          }
        }
      }
    })();

    pendingTasks.add(task);
    void task.finally(() => {
      pendingTasks.delete(task);
    });
  };

  const toStatusSnapshot = (session: ActiveDesignSession, nowMs: number): BlueprintDesignStatusSnapshot => ({
    id: session.request.id,
    label: session.request.label || session.request.id,
    mode: session.request.mode,
    phase: session.phase,
    startedAtMs: session.startedAtMs,
    elapsedMs: Math.max(0, nowMs - session.startedAtMs),
    lastActivityAtMs: session.lastActivityAtMs,
    probeCount: session.probeCount,
    draftCount: session.draftCount,
    retryCount: session.retryCount,
    hasValidDraft: session.candidateSpec !== null,
    lastDraftErrorCount: session.lastDraftErrors.length,
    lastDraftErrors: [...session.lastDraftErrors],
  });

  const controller: BlueprintArchitectController = {
    dispatchDesign(req: BlueprintDesignRequestInput): BlueprintDispatchAck {
      if (unloaded || !ctx.kernel.gate.running) {
        return {
          ok: false,
          accepted: false,
          status: 'halted',
          id: req.id,
          detail: '内核未处于运行状态，无法启动蓝图规划',
        };
      }
      if (!ctx.entities.get(req.entityId) || detachedEntities.has(req.entityId)) {
        return {
          ok: false,
          accepted: false,
          status: 'rejected',
          id: req.id,
          detail: `实体 "${req.entityId}" 未绑定有效作用域`,
        };
      }
      const existingByBp = entitySessions.get(req.entityId);
      if (existingByBp?.has(req.id)) {
        return {
          ok: false,
          accepted: false,
          status: 'busy',
          id: req.id,
          detail: `蓝图 "${req.id}" 正在起草中，请稍候完成后再对该 ID 重新发起`,
        };
      }
      if ((existingByBp?.size ?? 0) >= MAX_CONCURRENT_BLUEPRINT_DESIGNS_PER_ENTITY) {
        return {
          ok: false,
          accepted: false,
          status: 'busy',
          id: req.id,
          detail: `当前已有 ${existingByBp!.size} 张蓝图同时起草中，请待任一张落稿后再发起新设计`,
        };
      }
      const rtCtx = host.getEntityBlueprintRuntimeContext(req.entityId);
      if (!rtCtx) {
        return {
          ok: false,
          accepted: false,
          status: 'rejected',
          id: req.id,
          detail: '实体当前未绑定 Minecraft 运行时上下文',
        };
      }
      const initialTerrain = sampleBlueprintTerrain({
        bot: rtCtx.bot,
        anchor: req.anchor,
        radius: 10,
        ownBlueprints: rtCtx.ownBlueprints,
        isSelfPlaced: rtCtx.isSelfPlaced,
        isProtectedPlayerBlock: rtCtx.isProtectedPlayerBlock,
        inventoryCounts: rtCtx.inventoryCounts,
      });
      launchDesign(req, initialTerrain);
      return {
        ok: true,
        accepted: true,
        status: 'designing',
        id: req.id,
        detail: `已在后台起草「${req.label || req.id}」的蓝图设计，画好后会自动提醒；期间请不要原地干等，可先整理背包或采集基础木材/石料。`,
      };
    },
    getActiveDesignId(entityId: string): string | null {
      const byBp = entitySessions.get(entityId);
      if (!byBp || byBp.size === 0) return null;
      return byBp.keys().next().value ?? null;
    },
    getActiveDesignIds(entityId: string): readonly string[] {
      const byBp = entitySessions.get(entityId);
      return byBp ? [...byBp.keys()] : [];
    },
    getDesignStatus(entityId: string, id?: string): readonly BlueprintDesignStatusSnapshot[] {
      const byBp = entitySessions.get(entityId);
      if (!byBp || byBp.size === 0) return [];
      const nowMs = Date.now();
      if (typeof id === 'string' && id.trim() !== '') {
        const one = byBp.get(id.trim());
        return one ? [toStatusSnapshot(one, nowMs)] : [];
      }
      return [...byBp.values()].map((s) => toStatusSnapshot(s, nowMs));
    },
    cancelDesign(entityId: string, id?: string, reason?: string): BlueprintCancelResult {
      const byBp = entitySessions.get(entityId);
      const trimmedId = typeof id === 'string' && id.trim() !== '' ? id.trim() : '';
      const cancelReason =
        typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : 'user_cancelled';
      if (trimmedId !== '') {
        const session = byBp?.get(trimmedId);
        if (!session) {
          return {
            ok: false,
            cancelledIds: [],
            notFoundId: trimmedId,
            detail: `当前没有进行中的蓝图设计 "${trimmedId}"`,
          };
        }
        session.cancelled = true;
        session.cancelReason = cancelReason;
        session.phase = 'cancelled';
        byBp!.delete(trimmedId);
        sessionsById.delete(session.sessionId);
        if (byBp!.size === 0) {
          entitySessions.delete(entityId);
        }
        session.abortController.abort(cancelReason);
        return {
          ok: true,
          cancelledIds: [trimmedId],
          detail: `已取消后台蓝图设计 "${trimmedId}"（${cancelReason}）`,
        };
      }
      if (!byBp || byBp.size === 0) {
        return {
          ok: true,
          cancelledIds: [],
          detail: '当前没有进行中的蓝图设计需要取消',
        };
      }
      const entries = [...byBp.entries()];
      entitySessions.delete(entityId);
      const cancelledIds: string[] = [];
      for (const [bpId, session] of entries) {
        session.cancelled = true;
        session.cancelReason = cancelReason;
        session.phase = 'cancelled';
        sessionsById.delete(session.sessionId);
        session.abortController.abort(cancelReason);
        cancelledIds.push(bpId);
      }
      return {
        ok: true,
        cancelledIds,
        detail: `已取消 ${cancelledIds.length} 项后台蓝图设计（${cancelledIds.join(', ')}）`,
      };
    },
    async awaitIdle(): Promise<void> {
      while (pendingTasks.size > 0) {
        await Promise.allSettled([...pendingTasks]);
      }
    },
    dispose(): void {
      if (unloaded) return;
      unloaded = true;
      for (const session of sessionsById.values()) {
        session.cancelled = true;
        session.phase = 'cancelled';
        session.abortController.abort('architect_disposed');
      }
      sessionsById.clear();
      entitySessions.clear();
      for (let i = disposers.length - 1; i >= 0; i -= 1) {
        try {
          disposers[i]?.();
        } catch {
          /* ignore */
        }
      }
      disposers.length = 0;
    },
  };

  return {
    controller,
    dispose: () => controller.dispose(),
  };
}
