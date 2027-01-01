/**
 * Minecraft 专用建筑规划后台循环（`mc-blueprint`）：
 *   - 主循环仅负责勘址与写明详细设计需求（`mc_blueprint(op="design" | "revise")`），不套用任何死模板；
 *   - 后台隔离循环以 `reasoningEffort: 'max'`（除非实体模型显式设为 `'none'`）接收「设计需求 brief + 实测近场地形快照（严格标明自然地形可因地制宜挖平修整，仅 protected_player_blocks 禁碰）」；
 *   - 通过 `mc_blueprint_draft`（隔离 JS 沙箱参数化算图 + 确定性结构体检 + ASCII 逐层预览）与 `mc_blueprint_probe_terrain` 迭代至全绿后再 `mc_blueprint_commit` 持久化留档，唤醒主循环施工。
 */

import type { Context } from '@deepseek-ai/cordis';
import {
  defineTool,
  type AcpTaskTool,
  type AcpToolImageAttachment,
  type Json,
  type JsonSchema,
  type LoopSpec,
  type StepPreLlmState,
  type ToolDefinition,
} from '@wisp/plugin-api';
import type { BlockPos, McBotLike } from '../primitives/world.js';
import { toVec3 } from '../primitives/world.js';
import { runBlueprintDraftJs } from '../sandbox/blueprint-draft-runner.js';
import {
  isExemptByRenovateZones,
  validateBlueprintDraft,
  verifyBlueprintIntegrity,
  isWaterSourceBlock,
  type BlueprintBlockSpec,
  type BlueprintDesignBrief,
  type BlueprintNoTouchZone,
  type BlueprintPlayerTouchRecord,
  type BlueprintSpec,
  type BlueprintStructureKind,
} from './blueprint-store.js';
import {
  formatArchitectSkillCatalog,
  listArchitectSkills,
  readArchitectSkills,
} from './blueprint-skills.js';
import type { MinecraftVisionService } from '../vision/vision-service.js';
import {
  BlueprintSiteSandbox,
  type BlueprintKnownFacilityRef,
  type SliceAxis,
  type SliceOp,
} from './blueprint-sandbox.js';
import {
  analyzeBlueprintLiveDiff,
  analyzeBlueprintSymmetry,
  analyzeBlueprintTerrainFit,
  applyBlueprintDraftPatch,
  renderStudioCameraView,
  type BlueprintPatchInput,
  type StudioCameraPreset,
} from './blueprint-studio.js';
import { renderBlueprintQuadPreview } from './blueprint-preview-renderer.js';
import {
  classifyLiveBlock,
  collectOwnBlueprintBlockKeys,
  sampleBlueprintTerrain,
  type BlueprintTerrainSnapshot,
} from './blueprint-terrain.js';
import { normalizeMcBlockName } from './supervisor.js';

export const MC_BLUEPRINT_ARCHITECT_GUIDELINES = [
  '[Minecraft 蓝图规划设计准则（非模板 · 参数化出图 · 3D 视觉自审 · 留档可修）]',
  '- **近场地形产权与修整自由（极重要）**：近场快照里的 `editable_terrain`（草/土/石/沙/树/水等）全都是**自然地形，绝不是禁拆建筑**！你可以顺坡筑石基，也完全可以通过 `reservedAir`（`reason: "terrain_clear"`）把坡顶/杂树/土包铲平、用 `foundation` 填平低洼，唯一严禁触碰的只有 `noTouchZones` 显式禁动区、`protected_player_blocks` 与周边非蓝图人造物。**不限制建造占地大小与总方块预算**，请结合周边全部已知人造物清单自主设计最协调的体量与风格。**玩家本人（活体实体）站在选址或蓝图空地/室内绝不是冲突，严禁因此偏移锚点或另找地方建房**；施工时若玩家恰好踩在某个待放方块格上，系统会自动跳过那一格继续建完其余部分。',
  '- **把握审美主导权（严守功能与避让，主动升级平庸造型）**：必须严格满足需求里的功能点（门洞/射击口/内饰/照明边界）、站点定位与避让物（树/告示牌/玩家建筑）；若需求里顺带写了偏平庸的“偶数宽/矮平顶/极窄几十块配额/未去皮花纹原木混砌”等过渡性约束（且非主人明确要求的特殊样式），请在不突破避让边界与合理可采集建材的前提下，**主动以建筑师审美升级**（优先奇数外宽、用真斜坡人字顶/攒尖顶替代矮平顶、用去皮原木柱框+单色干净主墙+深色对比屋顶替代杂乱拼块），并在 `architectNotes` 中简要说明升级点。',
  '- **MC 立体建筑构造语法（决定房子好不好看的 5 条铁律）**：\n  1) **立体纵深（告别纸片方盒子）**：四角（及长墙中段）用原木柱 `*_log`（`axis: "y"`）做外框，优先让墙体与柱框有清晰框架层次或门口带 1–2 格小门廊雨棚；屋檐四边外挑 1 格并在山墙挑檐下配倒扣装饰楼梯（`half: "top"`），让建筑轮廓立刻有立体感。\n  2) **真斜坡屋顶数学铁律**：Minecraft 楼梯 `facing` 指向**高背/上坡方向**——西坡必须 `facing: "east"`，东坡必须 `facing: "west"`，北坡必须 `facing: "south"`，南坡必须 `facing: "north"`！作长椅/座椅时同样指**椅背方向**（与坐姿朝向相反 180°，如想面朝东看风景必须传 `facing: "west"`）！从外挑 1 格的檐口楼梯起，**每向屋脊内收 1 格必须同步抬高 1 格（`y + 1`）**，严禁在同一层并排铺两列楼梯（搓衣板）、严禁留 2 格宽平顶平台、严禁用实心木板层层堆成方块蛋糕！顶部屋脊用半砖 `*_slab`（`half: "bottom"`）或脊梁压顶，山墙两端内侧用木板填满完整三角形不漏风。\n  3) **克制三色板与干净立面**：一套建筑最多选 3 种主色调——底座深石（圆石/石砖 1 圈勒脚）+ 墙面浅色单一主木（如白桦/橡木板）+ 屋顶深色对比木楼梯（如云杉/深色橡木，或清晰明暗对比）；**窗洞直接开在木板墙上，可在窗下加倒扣半砖窗台或活板门百叶装饰，严禁在木板墙的窗洞周围乱糊一圈突兀圆石**；红砖仅成组用于修长烟囱或规整门柱。\n  4) **扩建顺接与无污染翻修**：加建厨房/储藏翼时，必须继承主屋三色板并做成低一层的顺接偏坡顶或 L 型十字坡顶，绝不在主屋旁边硬扣一个违和的方盒子；进入 `scope=renovate` 时放手重做整套外墙与屋顶美学，同时务必遍历保留 `input.preserveBlocks` 里的核心家具和主人改动格；收到 `renovateZones` 时可原地重做该区域内的普通旧墙/旧顶/旧柱并用 `reservedAir(reason:"terrain_clear")` 清理弃用的旧块，严禁触碰任何受保护容器、炼药锅、滴水石、岩浆及紧邻岩浆的围挡墙。\n  5) **严禁缺省 itemName 与显式属性**：每个方块必须显式写明 `itemName`（系统不再静默回退 `oak_planks`）与 `role`（`foundation`/`floor`/`wall`/`roof`/`window`/`door`/`furnishing`/`torch`/`farmland`/`water`/`fence`/`fence_gate`），原木立柱标 `axis: "y"`，门/壁挂火把/工作台/熔炉/箱子标明正面或墙面外法向 `facing`（功能块正面朝向室内通道）。**床（`*_bed`）朝向铁律**：Minecraft 中床的坐标是**床尾（`part=foot`）**，`facing` 指向**床头/枕头方向**（`head = pos + dir(facing)`）！床放房间中央时朝向自由不受限；**靠墙摆床时**必须把床坐标放在离墙 1 格的床尾位，并让 `facing` **指向墙体**（例如靠东墙 `x=867` 时床放 `x=865, facing="east"`，枕头自然落在 `x=866` 紧贴东墙、床尾朝向室内），避免把床尾贴在整面墙上而让枕头悬空朝向屋子中间。',
  `- **物理依附规则**：壁挂火把严禁悬空或贴空气/玻璃格，需贴着**实心墙面/装饰实心柱（含 furnishing 实心块）**或直接插在实心地面上；建筑规模不设硬上限，按实际需求与材料余量自由规划（从小木屋到大型宫殿均可）。`,
  '- **农田与水景规划**：规划封闭蓄水池 `role: "water"` 时，通常需池底（y-1）与四壁实心防漏；若规划瀑布、开放水渠、护城河等开放水景，可传 `allowOpenWater: true`（降级为 warning 提示）。农田 4 格内缺真水源、仅有流动水或未闭合围栏时质检会给 `warning` 提示；耕地正上方留空勿盖方格。',
  '- **建筑师虚拟创造沙盘工作室（8 工具协同工作流，告别盲算！）**：\n  1) **动笔前必读建筑工艺 SKILL（按需加载）**：调用 `mc_blueprint_skill(op="list")` 查看全部内置与自定义技能，在全新设计（`design`）或翻修（`renovate`）写代码前先用 `mc_blueprint_skill(op="read", names=["mc-aesthetics-core", "<对应题材技能>"])` 加载方法论（常见：`mc-roof-craft` 屋顶、`mc-cottage-house` 民居/室内、`mc-pavilion-bridge` 凉亭/桥/灯塔、`mc-organic-landmark` 沉船/雕塑/水景、`mc-parametric-js` JS 建模与 `input.kit` 速查）。\n  2) **周边环境与全部已知人造物已自动重建进你的虚拟沙盘**：需要更大范围地形/河床深度用 `mc_blueprint_probe_terrain(mode="heightmap" | "section" | "inspect")`；脚本里可直接用 `input.terrain.surfaceAt(x,z)`、`input.terrain.riverbedAt(x,z)`、`input.terrain.waterSurfaceAt(x,z)`、`input.terrain.propsAt(x,y,z)`、`input.terrain.isNoTouch(x,y,z)`、`input.noTouchZones`、`input.neighborBlueprints`、`input.externalStructures` 与 `input.knownFacilities`。\n  3) **高频结构与对称用 `input.kit` 直接算，减少返工**：自带 `mirrorX` / `mirrorZ`、`fillBox`、`columnToGround`、`diffAgainstExisting`，并新增 `frameBox`（柱梁框）、`gableRoof`（带托底双坡人字顶）、`pyramidRoof`（带托底四角攒尖凉亭顶）与 `archSpan`（拱桥弧券）。**非房屋题材**（沉船/雕塑/桥梁/功能设施）务必在 `mc_blueprint_draft` 传对应 `structureKind`（`"organic" | "bridge" | "utility" | "pavilion"`），避免触发房屋坡顶校验误杀。\n  4) **真贴图多视角 + 平面切割透视**：`mc_blueprint_draft` 通过后会自动附带**含周边真实地形与旧建筑的 MC 真贴图四宫格预览**；审图优先用一次 `mc_blueprint_camera(view="six_views", includeTerrain=true)` 看全六向以节省往返，有室内时配合 `mc_blueprint_slice(action="add"|"remove"|"clear")` 掀顶查布局。\n  5) **确定性计算体检 + 局部微调**：务必调用 `mc_blueprint_analyze` 核对 `symmetry`、`terrain_fit` 与 `live_diff`；发现小瑕疵直接用 `mc_blueprint_patch` 局部增删改，满意后调 `mc_blueprint_commit` 留档。若需求确实无法通过当前蓝图工具满足，请明确说明阻塞原因且不要勉强提交。',
].join('\n');

export const MC_BLUEPRINT_LOOP_KIND = 'mc-blueprint';
export const MC_BLUEPRINT_SECTION_NAME = 'mc-blueprint-architect-system';
export const MAX_CONCURRENT_BLUEPRINT_DESIGNS_PER_ENTITY = 4;

export const MC_BLUEPRINT_TOOL_NAMES = [
  'mc_blueprint_skill',
  'mc_blueprint_probe_terrain',
  'mc_blueprint_draft',
  'mc_blueprint_patch',
  'mc_blueprint_camera',
  'mc_blueprint_slice',
  'mc_blueprint_analyze',
  'mc_blueprint_commit',
] as const;

export type McBlueprintToolName = (typeof MC_BLUEPRINT_TOOL_NAMES)[number];

export interface BlueprintDesignRequestInput {
  readonly entityId: string;
  readonly id: string;
  readonly mode: 'design' | 'revise';
  /** `patch` = 局部增量微调；`renovate` = 原地无污染翻修美化/扩建（不注入旧丑代码，保留地基/核心家具/主人改动） */
  readonly scope?: 'patch' | 'renovate';
  readonly label?: string;
  readonly anchor: BlockPos;
  readonly footprintHint?: string;
  readonly noTouchZones?: readonly BlueprintNoTouchZone[];
  readonly renovateZones?: readonly BlueprintNoTouchZone[];
  readonly knownFacilities?: readonly BlueprintKnownFacilityRef[];
  readonly terrainSummary: string;
  readonly prompt: string;
  readonly strictMaterials?: boolean;
  readonly existingSpec?: BlueprintSpec | null;
  /** `renovate` 模式下必须原位保留的室内家具与主人实景改动方块 */
  readonly preserveBlocks?: readonly BlueprintBlockSpec[];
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
    readonly protectedZones?: readonly BlueprintNoTouchZone[];
    readonly knownFacilities?: readonly BlueprintKnownFacilityRef[];
    readonly isPlayerTouched?: (pos: BlockPos) => BlueprintPlayerTouchRecord | null;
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
  /** 可选读取插件配置的蓝图思考强度（缺省兼容 `'max'`；`'inherit'` 表示跟随伙伴主设置）。 */
  getBlueprintReasoningEffort?(): 'inherit' | 'none' | 'low' | 'medium' | 'high' | 'max';
  /** 可选读取外部 ACP 代理配置 ID（留空或未配置表示使用伙伴自身 API）。 */
  getBlueprintAcpProfile?(): string;
  /** 可选读取外部 ACP 失败时是否自动回退内置循环（缺省 `true`）。 */
  getBlueprintAcpFallbackToBuiltin?(): boolean;
  /** 可选读取用户自定义建筑师 SKILL Markdown 目录（支持 `.md` 与 `<slug>/SKILL.md`）。 */
  getArchitectSkillsDir?(): string;
  /** 可选读取共享 RGB-D WebGL2 视觉服务（复用同一套 MC 原版模型/贴图渲染器）。 */
  getVisionService?(): MinecraftVisionService | null;
}

export type BlueprintDesignPhase =
  | 'queued'
  | 'thinking'
  | 'probing'
  | 'drafting'
  | 'validating'
  | 'reviewing'
  | 'committing'
  | 'waiting_retry'
  | 'cancelled'
  | 'completed';

export interface BlueprintDesignStatusSnapshot {
  readonly id: string;
  readonly label: string;
  readonly mode: 'design' | 'revise';
  readonly phase: BlueprintDesignPhase;
  readonly backend: 'acp' | 'builtin';
  readonly activitySummary: string;
  readonly startedAtMs: number;
  readonly elapsedMs: number;
  readonly lastActivityAtMs: number;
  readonly idleSeconds: number;
  readonly statusHint: string;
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
  readonly displayName?: string;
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
  readonly worldKey: string;
  readonly request: BlueprintDesignRequestInput;
  readonly initialTerrain: BlueprintTerrainSnapshot;
  readonly sandbox: BlueprintSiteSandbox;
  readonly startedAtMs: number;
  readonly abortController: AbortController;
  cancelled: boolean;
  cancelReason: string | null;
  phase: BlueprintDesignPhase;
  backend: 'acp' | 'builtin';
  activitySummary: string;
  thoughtEventsCount: number;
  probeCount: number;
  draftCount: number;
  validDraftCount: number;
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
    mode: {
      type: 'string',
      enum: ['box', 'heightmap', 'section', 'inspect'],
      description:
        '探查模式：box=三维分层切片（默认，<=512格）；heightmap=大范围 2D 高程/水深/河床/分类图（最大 40×40）；section=沿 X 或 Z 的竖向纵剖面（最大 40×24）；inspect=查询指定坐标或小区域的精确方块名与全部属性（facing/half/type/axis）。',
    },
    minX: { type: 'integer', description: '查询盒最小 X 坐标' },
    maxX: { type: 'integer', description: '查询盒最大 X 坐标' },
    minY: { type: 'integer', description: '查询盒最小 Y 坐标（heightmap 模式可省）' },
    maxY: { type: 'integer', description: '查询盒最大 Y 坐标（heightmap 模式可省）' },
    minZ: { type: 'integer', description: '查询盒最小 Z 坐标' },
    maxZ: { type: 'integer', description: '查询盒最大 Z 坐标' },
    sectionAxis: {
      type: 'string',
      enum: ['x', 'z'],
      description: 'section 模式剖面固定轴：x=固定 X 看 Z-Y 纵剖面，z=固定 Z 看 X-Y 纵剖面',
    },
    sectionValue: { type: 'integer', description: 'section 模式固定轴坐标值' },
    coords: {
      type: 'array',
      maxItems: 48,
      description: 'inspect 模式要精确查询属性的坐标列表（最多 48 个）',
      items: {
        type: 'object',
        properties: {
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
        },
        required: ['x', 'y', 'z'],
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
};

const PATCH_BLUEPRINT_PARAMS: JsonSchema = {
  type: 'object',
  properties: {
    set: {
      type: 'array',
      maxItems: 256,
      description: '新增或覆写的方块列表（同坐标自动覆盖旧块并移出 reservedAir）',
      items: {
        type: 'object',
        properties: {
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
          itemName: { type: 'string', minLength: 1, maxLength: 80 },
          role: { type: 'string', maxLength: 32 },
          facing: { type: 'string', enum: ['north', 'south', 'east', 'west', 'up', 'down'] },
          half: { type: 'string', enum: ['top', 'bottom'] },
          axis: { type: 'string', enum: ['x', 'y', 'z'] },
          face: { type: 'string', enum: ['floor', 'wall', 'ceiling'] },
        },
        required: ['x', 'y', 'z', 'itemName'],
        additionalProperties: false,
      },
    },
    remove: {
      type: 'array',
      maxItems: 256,
      description: '从当前草稿删除的坐标列表（clearLive 默认 true，自动加入 terrain_clear 以便拆旧）',
      items: {
        type: 'object',
        properties: {
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
          clearLive: { type: 'boolean' },
        },
        required: ['x', 'y', 'z'],
        additionalProperties: false,
      },
    },
    replace: {
      type: 'array',
      maxItems: 32,
      description: '局部或全图批量换料（把 fromItem 换成 toItem，可限定 region 盒）',
      items: {
        type: 'object',
        properties: {
          fromItem: { type: 'string', minLength: 1, maxLength: 80 },
          toItem: { type: 'string', minLength: 1, maxLength: 80 },
          region: {
            type: 'object',
            properties: {
              minX: { type: 'integer' },
              maxX: { type: 'integer' },
              minY: { type: 'integer' },
              maxY: { type: 'integer' },
              minZ: { type: 'integer' },
              maxZ: { type: 'integer' },
            },
            required: ['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ'],
            additionalProperties: false,
          },
        },
        required: ['fromItem', 'toItem'],
        additionalProperties: false,
      },
    },
    addReservedAir: {
      type: 'array',
      maxItems: 256,
      description: '追加保留空气/待拆格（reason 如 terrain_clear / doorway / interior）',
      items: {
        type: 'object',
        properties: {
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
          reason: { type: 'string', enum: ['interior', 'doorway', 'window_view', 'roof_clearance', 'terrain_clear'] },
        },
        required: ['x', 'y', 'z', 'reason'],
        additionalProperties: false,
      },
    },
    removeReservedAir: {
      type: 'array',
      maxItems: 256,
      description: '移出不再需要清理的 reservedAir 坐标',
      items: {
        type: 'object',
        properties: {
          x: { type: 'integer' },
          y: { type: 'integer' },
          z: { type: 'integer' },
        },
        required: ['x', 'y', 'z'],
        additionalProperties: false,
      },
    },
    label: { type: 'string', maxLength: 80, description: '可选更新标题' },
    renderView: {
      type: 'string',
      enum: ['quad', 'six_views', 'none'],
      description: '微调通过后是否立即附带真贴图预览（默认 quad）',
    },
  },
  additionalProperties: false,
};

const CAMERA_BLUEPRINT_PARAMS: JsonSchema = {
  type: 'object',
  properties: {
    view: {
      type: 'string',
      enum: ['quad', 'six_views', 'top', 'north', 'south', 'east', 'west', 'iso_se', 'iso_nw', 'iso_ne', 'iso_sw', 'free'],
      description:
        '相机视图：six_views=俯/正/背/右/左/东南等轴测六宫格；quad=四宫格；top/north/south/east/west=无畸变正交单视图；iso_*=3/4立体视角；free=自定义 cameraPos + lookAt 自由机位（可飞进室内或桥拱下）。',
    },
    includeTerrain: {
      type: 'boolean',
      description: '是否同时渲染真实周边地形、水体与邻近旧建筑（默认 true；设 false 仅看建筑本体）',
    },
    showDiff: {
      type: 'boolean',
      description: '是否高亮改建差异（绿=新增、黄=修改、红=移出旧块，默认 false）',
    },
    applySlices: {
      type: 'boolean',
      description: '是否应用当前 mc_blueprint_slice 切面透视（默认 true）',
    },
    cameraPos: {
      type: 'object',
      description: 'free 模式相机世界坐标',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
      },
      required: ['x', 'y', 'z'],
      additionalProperties: false,
    },
    lookAt: {
      type: 'object',
      description: 'free 模式注视目标世界坐标',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
      },
      required: ['x', 'y', 'z'],
      additionalProperties: false,
    },
    fov: {
      type: 'integer',
      minimum: 25,
      maximum: 105,
      description: 'free 模式垂直视角 FOV（默认 68）',
    },
  },
  required: ['view'],
  additionalProperties: false,
};

const SLICE_BLUEPRINT_PARAMS: JsonSchema = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['add', 'remove', 'clear', 'list'],
      description:
        '无损平面切割操作：add=新增切面隐藏半空间（如 axis="y", op=">", value=72 掀屋顶看室内平面）；remove=按 sliceId 撤回单个切面；clear=一键全部还原；list=查看当前生效切面。',
    },
    axis: { type: 'string', enum: ['x', 'y', 'z'], description: 'add 模式切割轴' },
    op: { type: 'string', enum: ['>', '>=', '<', '<='], description: 'add 模式被隐藏（切掉）的半空间条件' },
    value: { type: 'integer', description: 'add 模式切面坐标阈值' },
    sliceId: { type: 'string', maxLength: 40, description: 'remove 模式要撤回的切面 ID' },
    label: { type: 'string', maxLength: 40, description: '可选切面说明（如 "掀屋顶" / "剖南墙"）' },
  },
  required: ['action'],
  additionalProperties: false,
};

const ANALYZE_BLUEPRINT_PARAMS: JsonSchema = {
  type: 'object',
  properties: {
    checks: {
      type: 'array',
      maxItems: 3,
      description: '要运行的确定性计算检查项（默认三项全跑）',
      items: {
        type: 'string',
        enum: ['symmetry', 'terrain_fit', 'live_diff'],
      },
    },
    symmetryAxis: {
      type: 'string',
      enum: ['x', 'z'],
      description: 'symmetry 检查的对称轴（沿 X=center 或 Z=center 镜像，默认 x）',
    },
    symmetryCenter: {
      type: 'number',
      description: '可选对称面坐标（支持奇宽整数如 816 与偶宽半格如 816.5；省略时自动取蓝图包围盒中线）',
    },
    ignoreFurnishings: {
      type: 'boolean',
      description: 'symmetry 检查是否忽略室内家具与火把（仅校验建筑壳体对称，默认 false）',
    },
  },
  additionalProperties: false,
};

const SKILL_BLUEPRINT_PARAMS: JsonSchema = {
  type: 'object',
  properties: {
    op: {
      type: 'string',
      enum: ['list', 'read'],
      description: 'list=列出全部内置与用户自定义建筑工艺 SKILL；read=按名称读取 SKILL 完整指南。',
    },
    names: {
      type: 'array',
      maxItems: 6,
      description: 'read 模式要读取的技能名列表（如 ["mc-aesthetics-core", "mc-pavilion-bridge"]）。',
      items: { type: 'string', minLength: 1, maxLength: 64 },
    },
  },
  required: ['op'],
  additionalProperties: false,
};

const DRAFT_BLUEPRINT_PARAMS: JsonSchema = {
  type: 'object',
  properties: {
    code: {
      type: 'string',
      minLength: 10,
      description:
        '同步纯 JS 蓝图生成脚本（推荐写 function generate(input) { ... return { label, structureKind, blocks, reservedAir }; }；每个 block 须显式标明 role 与 axis/facing/half/face；可直接使用 input.kit.{mirrorX,mirrorZ,fillBox,columnToGround,diffAgainstExisting,frameBox,gableRoof,pyramidRoof,archSpan} 与 input.terrain.{surfaceAt,riverbedAt,waterSurfaceAt,blockAt,propsAt,isProtected,isWaterSource}）。',
    },
    structureKind: {
      type: 'string',
      enum: ['building', 'pavilion', 'bridge', 'organic', 'utility'],
      description:
        '建筑类型：building（默认房屋/工坊）、pavilion（凉亭/观景台）、bridge（桥梁/栈桥）、organic（沉船/雕塑/景观，放宽坡顶楼梯硬校验）、utility（纯功能设施，放宽坡顶楼梯硬校验）。',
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
      description: '是否严格精准匹配原定材质（默认 true，禁止同类降级替换）',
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
  sandbox: BlueprintSiteSandbox,
  userSkillsDir?: string,
): string {
  const isRenovate = req.mode === 'revise' && req.scope === 'renovate';
  const modeDesc =
    req.mode === 'design'
      ? 'design（全新设计）'
      : isRenovate
        ? 'revise · scope=renovate（无污染原地翻修美化/扩建）'
        : 'revise · scope=patch（在已有留档上局部微调）';
  const parts: string[] = [
    `[蓝图规划任务 · 模式=${modeDesc}]`,
    `- 蓝图 ID: ${req.id}`,
    ...(req.label ? [`- 指定标题: ${req.label}`] : []),
    `- 锚点坐标: (${req.anchor.x}, ${req.anchor.y}, ${req.anchor.z})`,
    '- 建造尺度权限: 不限制建造占地大小与方块预算，请根据周边实际地形、既有建筑与禁动区域，自主设计最协调舒展的体量与比例。',
    `- 近场地形观察与打算:\n${req.terrainSummary}`,
    `- 完整设计需求简报:\n${req.prompt}`,
  ];

  if (req.mode === 'revise' && req.existingSpec) {
    const ex = req.existingSpec;
    if (isRenovate) {
      const floorBlocks = ex.blocks.filter((b) => b.role === 'floor');
      const floorY = floorBlocks.length > 0 ? floorBlocks[0]!.y : ex.origin.y;
      const preserve = req.preserveBlocks ?? [];
      const preserveLines = preserve
        .slice(0, 48)
        .map(
          (p) =>
            `  (${p.x},${p.y},${p.z}) ${p.itemName} [role=${p.role}${p.facing ? ` facing=${p.facing}` : ''}${p.half ? ` half=${p.half}` : ''}]`,
        );
      parts.push(
        '',
        '[无污染翻修/扩建边界契约（已刻意隔离旧丑脚本与旧屋顶切片，请从零写出漂亮优雅的新设计）]',
        `- 原建筑标题: ${ex.label} | 原占地范围: X=[${ex.bounds.min.x}..${ex.bounds.max.x}], Y=[${ex.bounds.min.y}..${ex.bounds.max.y}], Z=[${ex.bounds.min.z}..${ex.bounds.max.z}] | 地板基准 Y=${floorY}`,
        '- **翻修美化要求**：请**从零编写全新、整洁、对称且有立体纵深的参数化 `generate(input)` 脚本**！彻底重做外墙立面、挑檐斜坡屋顶、门廊窗框及本次要求的扩建侧翼（如厨房/储藏翼），**不要沿用旧版的平平台、圆石窗框或错乱双排楼梯**。',
        `- **必须原位保留的核心家具与主人改动（共 ${preserve.length} 格，也已作为 \`input.preserveBlocks\` 传入脚本）**：请直接遍历 \`input.preserveBlocks\` 原样保留坐标、材质与朝向，并在其上方留出室内通行空间，其余墙体/屋顶/外饰均可放手翻新升级！`,
        ...(preserveLines.length > 0 ? preserveLines : ['  (无额外锁定项，只需保持原地板/地基位置稳固)']),
      );
    } else {
      parts.push(
        '',
        '[原留档蓝图快照（供 patch 局部修订参考）]',
        `- 原标题: ${ex.label} (${ex.blocks.length} 格, status=${ex.status})`,
        `- 原范围: [${ex.bounds.min.x}..${ex.bounds.max.x}, ${ex.bounds.min.y}..${ex.bounds.max.y}, ${ex.bounds.min.z}..${ex.bounds.max.z}]`,
        '- **patch 增量修订指引**：做局部微调/加装/修补/局部换料时，请直接克隆 `input.existingBlueprint.blocks` 与 `input.existingBlueprint.reservedAir` 做增量修改（或只覆盖局部区域），**严禁重跑依赖 `input.terrain.surfaceAt` 的地基重算逻辑**，以免丢失实景中已建好的坡地支脚或误删主体结构。',
        ...(ex.designBrief?.prompt ? [`- 原设计 brief: ${ex.designBrief.prompt}`] : []),
        ...(ex.architectNotes ? [`- 原建筑说明: ${ex.architectNotes}`] : []),
        ...(ex.asciiPreview ? [`- 原分层切片:\n${ex.asciiPreview}`] : []),
        ...(ex.generatorCode
          ? [`- 原生成脚本（可直接在之上改动并传给 mc_blueprint_draft）:\n\`\`\`js\n${ex.generatorCode.slice(0, 8000)}\n\`\`\``]
          : []),
      );
    }
  }

  parts.push(
    '',
    `[可用建筑工艺 SKILL 目录（动笔前请先调 mc_blueprint_skill 按题材 read 加载）]`,
    formatArchitectSkillCatalog(userSkillsDir),
    '',
    `[虚拟创造沙盘范围与周边已知人造物/禁动区上下文]`,
    `- 沙盘已自动打包周边实景范围: X=[${sandbox.bounds.minX}..${sandbox.bounds.maxX}], Y=[${sandbox.bounds.minY}..${sandbox.bounds.maxY}], Z=[${sandbox.bounds.minZ}..${sandbox.bounds.maxZ}]（已载入 ${sandbox.loadedColumnCount} 列，实景非空气方块 ${sandbox.liveVoxels.size} 格）`,
    sandbox.formatEnvironmentContext(),
    '',
    terrain.renderedPrompt,
  );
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

  const skillBlueprintTool = defineTool<
    { op: 'list' | 'read'; names?: readonly string[] },
    Json
  >({
    name: 'mc_blueprint_skill',
    description:
      '查询和按需读取内置及用户自定义的 Minecraft 建筑工艺 SKILL 指南（op="list" 看目录，op="read" 传 names 数组读全文）。在全新设计（design）或翻修（renovate）动笔前建议先加载 mc-aesthetics-core 与对应题材技能。',
    mode: 'read',
    loops: [MC_BLUEPRINT_LOOP_KIND],
    parameters: SKILL_BLUEPRINT_PARAMS,
    async execute(args, exec) {
      const session = resolveSession(exec);
      if (!session) {
        return asJsonValue({ ok: false, reason: 'blueprint_session_unavailable' });
      }
      if (session.cancelled || session.abortController.signal.aborted) {
        return asJsonValue({ ok: false, reason: 'design_cancelled', detail: '该蓝图设计已被取消' });
      }
      session.phase = 'thinking';
      session.activitySummary = args.op === 'read' ? '查阅建筑工艺 SKILL' : '浏览建筑 SKILL 目录';
      session.lastActivityAtMs = Date.now();
      const userDir = host.getArchitectSkillsDir?.();
      if (args.op === 'list') {
        const skills = listArchitectSkills(userDir);
        return asJsonValue({ ok: true, count: skills.length, skills });
      }
      const names = Array.isArray(args.names) ? args.names : [];
      if (names.length === 0) {
        return asJsonValue({
          ok: false,
          reason: 'missing_skill_names',
          detail: 'read 模式请提供 names 数组（先用 op="list" 查看可用技能名）',
        });
      }
      const { found, missing } = readArchitectSkills(names, userDir);
      return asJsonValue({
        ok: true,
        skills: found.map((s) => ({
          name: s.name,
          source: s.source,
          description: s.description,
          content: s.content,
        })),
        ...(missing.length > 0 ? { missing } : {}),
      });
    },
  });

  const probeTerrainTool = defineTool<
    {
      mode?: 'box' | 'heightmap' | 'section' | 'inspect';
      minX?: number;
      maxX?: number;
      minY?: number;
      maxY?: number;
      minZ?: number;
      maxZ?: number;
      sectionAxis?: 'x' | 'z';
      sectionValue?: number;
      coords?: readonly { readonly x: number; readonly y: number; readonly z: number }[];
    },
    Json
  >({
    name: 'mc_blueprint_probe_terrain',
    description:
      '只读探查周边实景地形与旧建筑：支持 box（三维分层切片，<=512格）、heightmap（大范围 2D 高程/水深/河床图，最大 40×40）、section（竖向纵剖面，最大 40×24）与 inspect（精确查询坐标方块名及 facing/half/type/axis 全部属性）。',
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
      const mode = args.mode ?? 'box';
      const ownKeys = collectOwnBlueprintBlockKeys(rtCtx.ownBlueprints);
      const effectiveProtected = (pos: BlockPos, name: string): boolean => {
        if (!rtCtx.isProtectedPlayerBlock(pos, name)) return false;
        return !isExemptByRenovateZones(pos, name, {
          renovateZones: session.sandbox.renovateZones,
          noTouchZones: session.sandbox.noTouchZones,
          bot: rtCtx.bot,
        });
      };
      const readPropsSafe = (blk: unknown): Record<string, string> => {
        if (!blk || typeof blk !== 'object') return {};
        try {
          const gp = Reflect.get(blk as object, 'getProperties');
          const raw =
            typeof gp === 'function'
              ? (gp as () => Record<string, unknown>).call(blk)
              : (Reflect.get(blk as object, 'properties') as Record<string, unknown> | undefined);
          if (!raw || typeof raw !== 'object') return {};
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(raw)) {
            if (v !== undefined && v !== null) out[k] = String(v);
          }
          return out;
        } catch {
          return {};
        }
      };

      if (mode === 'heightmap') {
        const x0 = Math.floor(Math.min(args.minX ?? session.sandbox.bounds.minX, args.maxX ?? session.sandbox.bounds.maxX));
        const x1 = Math.floor(Math.max(args.minX ?? session.sandbox.bounds.minX, args.maxX ?? session.sandbox.bounds.maxX));
        const z0 = Math.floor(Math.min(args.minZ ?? session.sandbox.bounds.minZ, args.maxZ ?? session.sandbox.bounds.maxZ));
        const z1 = Math.floor(Math.max(args.minZ ?? session.sandbox.bounds.minZ, args.maxZ ?? session.sandbox.bounds.maxZ));
        const cols = (x1 - x0 + 1) * (z1 - z0 + 1);
        if (cols > 1600) {
          return asJsonValue({
            ok: false,
            reason: 'probe_heightmap_too_large',
            detail: `heightmap 面积 ${cols} 列超过 1600 (40×40) 上限，请缩小范围`,
          });
        }
        const ay = session.request.anchor.y;
        const heightRows: string[] = [];
        const bedRows: string[] = [];
        const matRows: string[] = [];
        let waterColumns = 0;
        let maxWaterDepth = 0;
        for (let z = z0; z <= z1; z += 1) {
          const hCells: string[] = [];
          const bCells: string[] = [];
          let mRow = '';
          for (let x = x0; x <= x1; x += 1) {
            const k2 = `${x},${z}`;
            const surf = session.sandbox.surfaceYMap.get(k2);
            const wTop = session.sandbox.waterSurfaceMap.get(k2);
            const bed = session.sandbox.riverbedMap.get(k2);
            if (surf === undefined) {
              hCells.push(' ?');
              bCells.push(' ?');
              mRow += '?';
              continue;
            }
            const rel = surf - ay;
            const relStr = rel >= 0 ? `+${rel}` : `${rel}`;
            hCells.push(relStr.length <= 2 ? relStr.padStart(2, ' ') : rel > 9 ? '+^' : '-v');
            if (wTop !== undefined && bed !== undefined) {
              waterColumns += 1;
              const depth = Math.max(0, wTop - bed);
              if (depth > maxWaterDepth) maxWaterDepth = depth;
              bCells.push(`w${Math.min(9, depth)}`);
              mRow += '~';
            } else {
              const bedRel = (bed ?? surf) - ay;
              const bStr = bedRel >= 0 ? `+${bedRel}` : `${bedRel}`;
              bCells.push(bStr.length <= 2 ? bStr.padStart(2, ' ') : bedRel > 9 ? '+^' : '-v');
              const topVoxel = session.sandbox.liveVoxels.get(`${x},${surf},${z}`);
              if (!topVoxel) mRow += '.';
              else if (topVoxel.category === 'protected_player_block') mRow += 'P';
              else if (topVoxel.category === 'own_structure') mRow += 'B';
              else mRow += probeLayerGlyph(topVoxel.name, topVoxel.category, topVoxel.waterSource);
            }
          }
          heightRows.push(`z=${String(z).padStart(4, ' ')} | ${hCells.join(' ')}`);
          bedRows.push(`z=${String(z).padStart(4, ' ')} | ${bCells.join(' ')}`);
          matRows.push(`z=${String(z).padStart(4, ' ')} | ${mRow}`);
        }
        return asJsonValue({
          ok: true,
          mode: 'heightmap',
          range: { minX: x0, maxX: x1, minZ: z0, maxZ: z1 },
          anchorY: ay,
          waterColumns,
          maxWaterDepth,
          surfaceRelMatrix: heightRows,
          waterDepthOrBedMatrix: bedRows,
          materialMatrix: matRows,
          legend: 'wN=水深N格(河床=水面-N), ~水, B己方建筑, P玩家禁区, g草土, s石砂, t树, ?未加载或超沙盘范围',
        });
      }

      if (mode === 'section') {
        const axis = args.sectionAxis ?? 'z';
        const fixedVal = Math.floor(args.sectionValue ?? (axis === 'z' ? session.request.anchor.z : session.request.anchor.x));
        const h0 = Math.floor(
          axis === 'z'
            ? Math.min(args.minX ?? session.request.anchor.x - 16, args.maxX ?? session.request.anchor.x + 16)
            : Math.min(args.minZ ?? session.request.anchor.z - 16, args.maxZ ?? session.request.anchor.z + 16),
        );
        const h1 = Math.floor(
          axis === 'z'
            ? Math.max(args.minX ?? session.request.anchor.x - 16, args.maxX ?? session.request.anchor.x + 16)
            : Math.max(args.minZ ?? session.request.anchor.z - 16, args.maxZ ?? session.request.anchor.z + 16),
        );
        const y0 = Math.floor(Math.min(args.minY ?? session.request.anchor.y - 6, args.maxY ?? session.request.anchor.y + 12));
        const y1 = Math.floor(Math.max(args.minY ?? session.request.anchor.y - 6, args.maxY ?? session.request.anchor.y + 12));
        const spanH = h1 - h0 + 1;
        const spanY = y1 - y0 + 1;
        if (spanH > 40 || spanY > 24) {
          return asJsonValue({
            ok: false,
            reason: 'probe_section_too_large',
            detail: `纵剖面尺寸 ${spanH}×${spanY} 超过 40×24 上限，请缩小跨度`,
          });
        }
        const rows: string[] = [];
        for (let y = y1; y >= y0; y -= 1) {
          let line = '';
          for (let h = h0; h <= h1; h += 1) {
            const p = axis === 'z' ? { x: h, y, z: fixedVal } : { x: fixedVal, y, z: h };
            const blk = rtCtx.bot.blockAt(toVec3(rtCtx.bot, p));
            if (!blk) {
              line += '?';
              continue;
            }
            const name = normalizeMcBlockName(blk.name);
            if (name === 'air' || name === 'cave_air' || name === 'void_air') {
              line += '.';
              continue;
            }
            const cat = classifyLiveBlock(p, blk, {
              isSelfPlaced: rtCtx.isSelfPlaced,
              ownBlueprintKeys: ownKeys,
              isProtectedPlayerBlock: effectiveProtected,
            });
            const ws = name === 'water' || name === 'flowing_water' ? isWaterSourceBlock(blk) : undefined;
            line += probeLayerGlyph(name, cat, ws);
          }
          rows.push(`y=${String(y).padStart(3, ' ')} | ${line}`);
        }
        return asJsonValue({
          ok: true,
          mode: 'section',
          fixed: `${axis}=${fixedVal}`,
          horizontalAxis: axis === 'z' ? 'x' : 'z',
          horizontalRange: [h0, h1],
          yRange: [y0, y1],
          rows,
          legend: '.空气 ?未加载 P玩家禁区 B己方建筑 ~静水 ≈流水 g草土 s石砂 L原木 w木板楼梯 f墙栅栏 D门 T火把',
        });
      }

      if (mode === 'inspect') {
        const targets: BlockPos[] = [];
        if (Array.isArray(args.coords) && args.coords.length > 0) {
          for (const c of args.coords.slice(0, 48)) {
            targets.push({ x: Math.floor(c.x), y: Math.floor(c.y), z: Math.floor(c.z) });
          }
        } else if (
          args.minX !== undefined &&
          args.maxX !== undefined &&
          args.minY !== undefined &&
          args.maxY !== undefined &&
          args.minZ !== undefined &&
          args.maxZ !== undefined
        ) {
          const x0 = Math.floor(Math.min(args.minX, args.maxX));
          const x1 = Math.floor(Math.max(args.minX, args.maxX));
          const y0 = Math.floor(Math.min(args.minY, args.maxY));
          const y1 = Math.floor(Math.max(args.minY, args.maxY));
          const z0 = Math.floor(Math.min(args.minZ, args.maxZ));
          const z1 = Math.floor(Math.max(args.minZ, args.maxZ));
          const vol = (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1);
          if (vol > 64) {
            return asJsonValue({
              ok: false,
              reason: 'inspect_box_too_large',
              detail: `inspect 盒体积 ${vol} 超过 64 格上限，请传 coords 列表或缩小区域`,
            });
          }
          for (let y = y0; y <= y1; y += 1) {
            for (let z = z0; z <= z1; z += 1) {
              for (let x = x0; x <= x1; x += 1) {
                targets.push({ x, y, z });
              }
            }
          }
        } else {
          return asJsonValue({
            ok: false,
            reason: 'missing_inspect_targets',
            detail: 'inspect 模式请提供 coords 坐标列表或 minX..maxZ 小范围包围盒',
          });
        }

        const draftMap = new Map<string, BlueprintBlockSpec>();
        for (const b of session.candidateSpec?.blocks ?? []) {
          draftMap.set(`${b.x},${b.y},${b.z}`, b);
        }

        const items = targets.map((p) => {
          const blk = rtCtx.bot!.blockAt(toVec3(rtCtx.bot!, p));
          const draftHit = draftMap.get(`${p.x},${p.y},${p.z}`);
          if (!blk) {
            return { x: p.x, y: p.y, z: p.z, live: null, ...(draftHit ? { draft: draftHit } : {}) };
          }
          const name = normalizeMcBlockName(blk.name);
          const cat = classifyLiveBlock(p, blk, {
            isSelfPlaced: rtCtx.isSelfPlaced,
            ownBlueprintKeys: ownKeys,
            isProtectedPlayerBlock: effectiveProtected,
          });
          const properties = readPropsSafe(blk);
          return {
            x: p.x,
            y: p.y,
            z: p.z,
            live: {
              name,
              category: cat,
              ...(Object.keys(properties).length > 0 ? { properties } : {}),
            },
            ...(draftHit ? { draft: draftHit } : {}),
          };
        });
        return asJsonValue({ ok: true, mode: 'inspect', count: items.length, blocks: items });
      }

      // Default legacy/standard `box` mode (100% backwards compatible)
      if (
        args.minX === undefined ||
        args.maxX === undefined ||
        args.minY === undefined ||
        args.maxY === undefined ||
        args.minZ === undefined ||
        args.maxZ === undefined
      ) {
        return asJsonValue({
          ok: false,
          reason: 'missing_box_bounds',
          detail: 'box 模式必须提供 minX, maxX, minY, maxY, minZ, maxZ',
        });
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
          detail: `探查体积 ${vol} 格超过 512 格上限，请缩小包围盒，或改用 mode:"heightmap" / mode:"section" 大范围查看`,
        });
      }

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
              isProtectedPlayerBlock: effectiveProtected,
            });
            const waterSource =
              name === 'water' || name === 'flowing_water' ? isWaterSourceBlock(blk) : undefined;
            rowChars += probeLayerGlyph(name, cat, waterSource);
            const props = readPropsSafe(blk);
            const entry = {
              x,
              y,
              z,
              name,
              ...(waterSource !== undefined ? { waterSource } : {}),
              ...(Object.keys(props).length > 0 && cat !== 'editable_terrain' ? { properties: props } : {}),
            };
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
        mode: 'box',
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

      const workerTerrain = session.sandbox.toWorkerTerrainInput();
      const isRenovate = session.request.mode === 'revise' && session.request.scope === 'renovate';
      const preserveBlocks = session.request.preserveBlocks ?? [];
      const workerInput: Record<string, unknown> = {
        anchor: session.request.anchor,
        footprintHint: session.request.footprintHint ?? null,
        prompt: session.request.prompt,
        scope: session.request.scope ?? (session.request.mode === 'revise' ? 'patch' : 'design'),
        terrain: workerTerrain,
        noTouchZones: session.sandbox.noTouchZones,
        renovateZones: session.sandbox.renovateZones,
        neighborBlueprints: session.sandbox.neighborBlueprints,
        externalStructures: session.sandbox.externalStructures,
        knownFacilities: session.sandbox.knownFacilities,
        inventory: Object.fromEntries(rtCtx.inventoryCounts),
        preserveBlocks: preserveBlocks.map((b) => ({
          x: b.x,
          y: b.y,
          z: b.z,
          role: b.role,
          itemName: b.itemName,
          ...(b.facing ? { facing: b.facing } : {}),
          ...(b.half ? { half: b.half } : {}),
          ...(b.axis ? { axis: b.axis } : {}),
          ...(b.face ? { face: b.face } : {}),
        })),
        existingBlueprint: session.request.existingSpec
          ? {
              id: session.request.existingSpec.id,
              label: session.request.existingSpec.label,
              origin: session.request.existingSpec.origin,
              bounds: session.request.existingSpec.bounds,
              blocks: isRenovate
                ? preserveBlocks.map((b) => ({
                    x: b.x,
                    y: b.y,
                    z: b.z,
                    role: b.role,
                    itemName: b.itemName,
                    ...(b.facing ? { facing: b.facing } : {}),
                    ...(b.half ? { half: b.half } : {}),
                    ...(b.axis ? { axis: b.axis } : {}),
                    ...(b.face ? { face: b.face } : {}),
                  }))
                : session.request.existingSpec.blocks.map((b) => ({
                    x: b.x,
                    y: b.y,
                    z: b.z,
                    role: b.role,
                    itemName: b.itemName,
                    ...(b.facing ? { facing: b.facing } : {}),
                    ...(b.half ? { half: b.half } : {}),
                    ...(b.axis ? { axis: b.axis } : {}),
                    ...(b.face ? { face: b.face } : {}),
                    ...(b.acceptGroup ? { acceptGroup: b.acceptGroup } : {}),
                  })),
              reservedAir: isRenovate
                ? []
                : session.request.existingSpec.reservedAir.map((a) => ({
                    x: a.x,
                    y: a.y,
                    z: a.z,
                    reason: a.reason,
                  })),
              generatorCode: isRenovate ? null : (session.request.existingSpec.generatorCode ?? null),
              designBrief: session.request.existingSpec.designBrief ?? null,
            }
          : null,
      };

      const jsRes = await runBlueprintDraftJs({
        code: args.code,
        input: workerInput,
        signal: session.abortController.signal,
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
        ...(session.sandbox.noTouchZones.length > 0 ? { noTouchZones: session.sandbox.noTouchZones } : {}),
        ...(session.sandbox.renovateZones.length > 0 ? { renovateZones: session.sandbox.renovateZones } : {}),
        ...(session.request.mode === 'revise' && session.request.existingSpec?.designBrief
          ? {
              revisionHistory: [
                ...(session.request.existingSpec.designBrief.revisionHistory ?? []),
                session.request.existingSpec.designBrief.prompt,
              ].slice(-6),
            }
          : {}),
      };

      const ownBpKeysForDraft = collectOwnBlueprintBlockKeys(rtCtx.ownBlueprints);
      const isProtFn = (pos: BlockPos, actualName: string): boolean => {
        if (rtCtx.isSelfPlaced(pos, actualName)) return false;
        if (ownBpKeysForDraft.has(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`)) {
          return false;
        }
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
        readonly structureKind?: BlueprintStructureKind;
      };
      const resolvedStructureKind: BlueprintStructureKind =
        draftArgs.structureKind ?? jsRes.structureKind ?? 'building';
      const val = validateBlueprintDraft({
        id: session.request.id,
        worldKey: rtCtx.worldKey,
        label: mergedLabel,
        structureKind: resolvedStructureKind,
        origin: session.request.anchor,
        blocks: jsRes.blocks,
        reservedAir: jsRes.reservedAir,
        strictMaterials: args.strictMaterials ?? session.request.strictMaterials ?? true,
        ...(draftArgs.allowOpenWater === true ? { allowOpenWater: true } : {}),
        ...(draftArgs.allowAnyWoodTone === true ? { allowAnyWoodTone: true } : {}),
        bot: rtCtx.bot,
        inventoryCounts: rtCtx.inventoryCounts,
        isProtectedBlock: isProtFn,
        ...(session.sandbox.noTouchZones.length > 0 ? { noTouchZones: session.sandbox.noTouchZones } : {}),
        ...(session.sandbox.renovateZones.length > 0 ? { renovateZones: session.sandbox.renovateZones } : {}),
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
      session.validDraftCount += 1;
      session.sandbox.setDraft(val.spec);

      const report = verifyBlueprintIntegrity(rtCtx.bot, val.spec, rtCtx.inventoryCounts, undefined, {
        isSelfPlaced: rtCtx.isSelfPlaced,
        ...(rtCtx.isPlayerTouched ? { isPlayerTouched: rtCtx.isPlayerTouched } : {}),
        worldBlueprints: rtCtx.ownBlueprints,
      });
      const draftWarnings = [...val.warnings];
      if (report.summary.state !== 'unloaded' && report.missingSupport.length > 0) {
        draftWarnings.push(
          `当前实测有 ${report.missingSupport.length} 处蓝图下方或水坑池底/池壁为空气或非实心（将在施工时尝试先垫底；若属悬空/跨沟请考虑补 foundation 地基或调整选址）`,
        );
      }

      // 优先用共享 WebGL2 原版模型/贴图渲染器在真实周边地形沙盘里拍四宫格预览；不可用时退回离线纯色渲染
      let elevationAscii: string | undefined;
      try {
        elevationAscii = renderBlueprintQuadPreview(val.spec).elevationAscii;
      } catch {
        elevationAscii = undefined;
      }

      let previewAttached = false;
      let previewSource: string | undefined;
      try {
        const studioShot = await renderStudioCameraView(
          session.sandbox,
          host.getVisionService?.(),
          {
            view: 'quad',
            includeTerrain: true,
            showDiff: session.request.mode === 'revise',
            applySlices: true,
            entityId: exec.entityId,
          },
          session.abortController.signal,
        );
        exec.attachImages?.([
          {
            type: 'image',
            mimeType: 'image/png',
            base64: studioShot.pngBase64,
            altText: studioShot.altText,
          },
        ]);
        previewAttached = true;
        previewSource = studioShot.source;
      } catch {
        try {
          const fallback = renderBlueprintQuadPreview(val.spec);
          exec.attachImages?.([
            {
              type: 'image',
              mimeType: 'image/png',
              base64: fallback.pngBase64,
              altText: fallback.altText,
            },
          ]);
          previewAttached = true;
          previewSource = 'fallback-flat';
        } catch {
          previewAttached = false;
        }
      }

      let revisionDiff: ReturnType<typeof buildBlueprintRevisionDiff> | undefined;
      if (session.request.mode === 'revise' && session.request.existingSpec) {
        const rawDiff = buildBlueprintRevisionDiff(session.request.existingSpec.blocks, val.spec.blocks);
        if (isRenovate) {
          // renovate 允许推翻重做旧屋顶/外立面，不弹 >10% 恐吓警告，仅校验必须保留的核心家具/主人改动格是否丢失
          const nextMap = new Map<string, BlueprintBlockSpec>();
          for (const nb of val.spec.blocks) nextMap.set(`${nb.x},${nb.y},${nb.z}`, nb);
          const droppedPreserve = preserveBlocks.filter((p) => {
            const hit = nextMap.get(`${p.x},${p.y},${p.z}`);
            return !hit || normalizeMcBlockName(hit.itemName) !== normalizeMcBlockName(p.itemName);
          });
          revisionDiff = {
            prevTotal: rawDiff.prevTotal,
            nextTotal: rawDiff.nextTotal,
            addedCount: rawDiff.addedCount,
            removedCount: rawDiff.removedCount,
            materialChangedCount: rawDiff.materialChangedCount,
            sampleRemoved: rawDiff.sampleRemoved,
            sampleChanged: rawDiff.sampleChanged,
            ...(droppedPreserve.length > 0
              ? {
                  warning: `注意：本次 renovate 丢失了 ${droppedPreserve.length} 处要求原位保留的家具或主人改动（如 ${droppedPreserve
                    .slice(0, 4)
                    .map((p) => `(${p.x},${p.y},${p.z}:${p.itemName})`)
                    .join(', ')}），请补回后再提交！`,
                }
              : {}),
          };
        } else {
          revisionDiff = rawDiff;
        }
      }

      const visualCritiqueHint =
        previewAttached
          ? session.validDraftCount === 1
            ? '【工作室自审】已附上含真实周边地形/旧建筑的 MC 真贴图四宫格预览！建议：1) 用 mc_blueprint_analyze 跑 symmetry / terrain_fit / live_diff 校验对称性、柱脚落地与遗留旧块；2) 用 mc_blueprint_camera(view="six_views") 查全向立面，或用 mc_blueprint_slice 切开屋顶/外墙看室内布局再 clear 还原；3) 局部小瑕疵可直接用 mc_blueprint_patch 精修，满意后再 mc_blueprint_commit。'
            : '请核对新附上的真贴图沙盘预览确认瑕疵已修好；需要多角度或剖切检查可调 mc_blueprint_camera / mc_blueprint_slice，满意即可调 mc_blueprint_commit 提交。'
          : '请审视 asciiPreview 与 elevationAscii，并用 mc_blueprint_analyze 核对对称与贴合地形后提交。';

      return asJsonValue({
        ok: true,
        totalBlocks: val.spec.blocks.length,
        reservedAirCount: val.spec.reservedAir.length,
        bounds: val.spec.bounds,
        requiredMaterials: report.summary.state !== 'unloaded' ? report.requiredMaterials : val.requiredMaterials,
        materialShortfall: report.summary.state !== 'unloaded' ? report.materialShortfall : val.materialShortfall,
        warnings: draftWarnings,
        ...(revisionDiff ? { revisionDiff } : {}),
        preview3dAttached: previewAttached,
        ...(previewSource ? { previewSource } : {}),
        ...(elevationAscii ? { elevationAscii } : {}),
        asciiPreview: val.asciiPreview,
        logs: jsRes.logs,
        nextHint: revisionDiff?.warning ? `${revisionDiff.warning} ${visualCritiqueHint}` : visualCritiqueHint,
      });
    },
  });

  const patchBlueprintTool = defineTool<
    BlueprintPatchInput & { readonly renderView?: 'quad' | 'six_views' | 'none' },
    Json
  >({
    name: 'mc_blueprint_patch',
    description:
      '对当前已通过质检的草稿做局部增量精修（直接 set 新增/覆写、remove 删格、replace 局部换料、增删 reservedAir），无需重写整段 JS 脚本；通过后自动同步虚拟沙盘并可附带最新真贴图预览。',
    mode: 'write',
    loops: [MC_BLUEPRINT_LOOP_KIND],
    parameters: PATCH_BLUEPRINT_PARAMS,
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
          detail: '尚无草稿可微调，请先调用 mc_blueprint_draft 生成初稿',
        });
      }
      const rtCtx = host.getEntityBlueprintRuntimeContext(exec.entityId);
      if (!rtCtx) {
        return asJsonValue({ ok: false, reason: 'blueprint_session_unavailable' });
      }

      session.phase = 'drafting';
      session.lastActivityAtMs = Date.now();
      const patched = applyBlueprintDraftPatch(session.candidateSpec, args);
      const ownBpKeysForPatch = collectOwnBlueprintBlockKeys(rtCtx.ownBlueprints);
      const isProtFn = (pos: BlockPos, actualName: string): boolean => {
        if (rtCtx.isSelfPlaced(pos, actualName)) return false;
        if (ownBpKeysForPatch.has(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`)) {
          return false;
        }
        return rtCtx.isProtectedPlayerBlock(pos, actualName);
      };

      const val = validateBlueprintDraft({
        id: session.request.id,
        worldKey: rtCtx.worldKey,
        label: patched.label,
        origin: session.request.anchor,
        blocks: patched.blocks,
        reservedAir: patched.reservedAir,
        strictMaterials: session.request.strictMaterials ?? true,
        bot: rtCtx.bot,
        inventoryCounts: rtCtx.inventoryCounts,
        isProtectedBlock: isProtFn,
        ...(session.sandbox.noTouchZones.length > 0 ? { noTouchZones: session.sandbox.noTouchZones } : {}),
        ...(session.sandbox.renovateZones.length > 0 ? { renovateZones: session.sandbox.renovateZones } : {}),
        ...(session.candidateSpec.designBrief ? { designBrief: session.candidateSpec.designBrief } : {}),
        ...(session.candidateSpec.architectNotes ? { architectNotes: session.candidateSpec.architectNotes } : {}),
        ...(session.candidateSpec.generatorCode ? { generatorCode: session.candidateSpec.generatorCode } : {}),
      });

      if (!val.ok) {
        session.lastDraftErrors = val.errors;
        return asJsonValue({
          ok: false,
          phase: 'patch_validation',
          stats: patched.stats,
          errors: val.errors,
          warnings: val.warnings,
        });
      }

      session.candidateSpec = val.spec;
      session.candidateMaterials = val.requiredMaterials;
      session.candidateShortfall = val.materialShortfall;
      session.candidateWarnings = val.warnings;
      session.lastDraftErrors = [];
      session.sandbox.setDraft(val.spec);

      const renderView = args.renderView ?? 'quad';
      let previewAttached = false;
      if (renderView !== 'none') {
        try {
          const shot = await renderStudioCameraView(
            session.sandbox,
            host.getVisionService?.(),
            {
              view: renderView,
              includeTerrain: true,
              showDiff: session.request.mode === 'revise',
              applySlices: true,
              entityId: exec.entityId,
            },
            session.abortController.signal,
          );
          exec.attachImages?.([
            {
              type: 'image',
              mimeType: 'image/png',
              base64: shot.pngBase64,
              altText: shot.altText,
            },
          ]);
          previewAttached = true;
        } catch {
          previewAttached = false;
        }
      }

      return asJsonValue({
        ok: true,
        stats: patched.stats,
        totalBlocks: val.spec.blocks.length,
        reservedAirCount: val.spec.reservedAir.length,
        bounds: val.spec.bounds,
        warnings: val.warnings,
        preview3dAttached: previewAttached,
      });
    },
  });

  const cameraBlueprintTool = defineTool<
    {
      view: StudioCameraPreset;
      includeTerrain?: boolean;
      showDiff?: boolean;
      applySlices?: boolean;
      cameraPos?: { x: number; y: number; z: number };
      lookAt?: { x: number; y: number; z: number };
      fov?: number;
    },
    Json
  >({
    name: 'mc_blueprint_camera',
    description:
      '在建筑师虚拟创造沙盘中用 MC 真贴图 WebGL2 引擎多角度拍照查看设计成果（可带真实周边地形与邻近旧建筑）：支持 six_views 六视图、quad 四宫格、top/north/south/east/west 正交单视图、iso_* 立体视角与 free 任意坐标机位；自动应用当前 mc_blueprint_slice 剖切状态。',
    mode: 'read',
    loops: [MC_BLUEPRINT_LOOP_KIND],
    parameters: CAMERA_BLUEPRINT_PARAMS,
    async execute(args, exec) {
      const session = resolveSession(exec);
      if (!session) {
        return asJsonValue({ ok: false, reason: 'blueprint_session_unavailable' });
      }
      if (session.cancelled || session.abortController.signal.aborted) {
        return asJsonValue({ ok: false, reason: 'design_cancelled', detail: '该蓝图设计已被取消' });
      }
      session.lastActivityAtMs = Date.now();

      try {
        const shot = await renderStudioCameraView(
          session.sandbox,
          host.getVisionService?.(),
          {
            view: args.view,
            ...(args.includeTerrain !== undefined ? { includeTerrain: args.includeTerrain } : {}),
            ...(args.showDiff !== undefined ? { showDiff: args.showDiff } : {}),
            ...(args.applySlices !== undefined ? { applySlices: args.applySlices } : {}),
            ...(args.cameraPos !== undefined ? { cameraPos: args.cameraPos } : {}),
            ...(args.lookAt !== undefined ? { lookAt: args.lookAt } : {}),
            ...(args.fov !== undefined ? { fov: args.fov } : {}),
            entityId: exec.entityId,
          },
          session.abortController.signal,
        );
        exec.attachImages?.([
          {
            type: 'image',
            mimeType: 'image/png',
            base64: shot.pngBase64,
            altText: shot.altText,
          },
        ]);
        return asJsonValue({
          ok: true,
          view: shot.view,
          width: shot.width,
          height: shot.height,
          source: shot.source,
          renderMs: shot.renderMs,
          panels: shot.panels,
          activeSlices: shot.activeSlices,
          hasDraft: session.candidateSpec !== null,
          subjectBounds: session.sandbox.getSubjectBounds(),
        });
      } catch (err) {
        return asJsonValue({
          ok: false,
          reason: 'camera_render_failed',
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    },
  });

  const sliceBlueprintTool = defineTool<
    {
      action: 'add' | 'remove' | 'clear' | 'list';
      axis?: SliceAxis;
      op?: SliceOp;
      value?: number;
      sliceId?: string;
      label?: string;
    },
    Json
  >({
    name: 'mc_blueprint_slice',
    description:
      '虚拟创造沙盘无损平面切割工具：按 X/Y/Z 轴正交平面叠加切割隐藏外墙或屋顶以便透视查看室内布局（不修改任何蓝图方块），支持多切面叠加、按 sliceId 撤销单个切面或 action="clear" 一键零损耗全部还原。',
    mode: 'read',
    loops: [MC_BLUEPRINT_LOOP_KIND],
    parameters: SLICE_BLUEPRINT_PARAMS,
    async execute(args, exec) {
      const session = resolveSession(exec);
      if (!session) {
        return asJsonValue({ ok: false, reason: 'blueprint_session_unavailable' });
      }
      if (session.cancelled || session.abortController.signal.aborted) {
        return asJsonValue({ ok: false, reason: 'design_cancelled', detail: '该蓝图设计已被取消' });
      }
      session.lastActivityAtMs = Date.now();

      if (args.action === 'add') {
        if (!args.axis || !args.op || typeof args.value !== 'number' || !Number.isFinite(args.value)) {
          return asJsonValue({
            ok: false,
            reason: 'invalid_slice_args',
            detail: 'add 操作必须提供 axis("x"|"y"|"z")、op(">"|">="|"<"|"<=") 与整数 value',
          });
        }
        const added = session.sandbox.addSlice({
          axis: args.axis,
          op: args.op,
          value: args.value,
          ...(args.label ? { label: args.label } : {}),
        });
        return asJsonValue({
          ok: true,
          action: 'add',
          added,
          activeSlices: session.sandbox.listSlices(),
          hint: '切面已生效（原蓝图方块零改动），请调 mc_blueprint_camera(view="top"|"iso_se"|"free") 查看剖切后的内部视图；看完调 action="clear" 即可瞬间还原。',
        });
      }

      if (args.action === 'remove') {
        if (!args.sliceId) {
          return asJsonValue({ ok: false, reason: 'missing_slice_id', detail: 'remove 操作需要 sliceId' });
        }
        const removed = session.sandbox.removeSlice(args.sliceId);
        return asJsonValue({
          ok: removed,
          action: 'remove',
          sliceId: args.sliceId,
          activeSlices: session.sandbox.listSlices(),
        });
      }

      if (args.action === 'clear') {
        const clearedCount = session.sandbox.clearSlices();
        return asJsonValue({
          ok: true,
          action: 'clear',
          clearedCount,
          activeSlices: [],
          hint: '已一键无损还原全部切面。',
        });
      }

      return asJsonValue({
        ok: true,
        action: 'list',
        activeSlices: session.sandbox.listSlices(),
      });
    },
  });

  const analyzeBlueprintTool = defineTool<
    {
      checks?: readonly ('symmetry' | 'terrain_fit' | 'live_diff')[];
      symmetryAxis?: 'x' | 'z';
      symmetryCenter?: number;
      ignoreFurnishings?: boolean;
    },
    Json
  >({
    name: 'mc_blueprint_analyze',
    description:
      '确定性几何与结构计算检查器：脚本化校验对称性（symmetry，支持奇/偶宽对称面与镜像朝向 facing/half/axis 校验）、地形贴合体检（terrain_fit，查悬空柱脚/埋门/净空/玩家禁区）以及与旧蓝图/周边旧建筑的实景差异（live_diff，查遗留未拆旧块与邻居碰撞）。',
    mode: 'read',
    loops: [MC_BLUEPRINT_LOOP_KIND],
    parameters: ANALYZE_BLUEPRINT_PARAMS,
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
          detail: '尚无已通过质检的草稿可供分析，请先调用 mc_blueprint_draft',
        });
      }
      session.lastActivityAtMs = Date.now();
      const checks =
        Array.isArray(args.checks) && args.checks.length > 0
          ? args.checks
          : (['symmetry', 'terrain_fit', 'live_diff'] as const);

      const out: Record<string, unknown> = {
        ok: true,
        bounds: session.candidateSpec.bounds,
        totalBlocks: session.candidateSpec.blocks.length,
      };
      if (checks.includes('symmetry')) {
        out['symmetry'] = analyzeBlueprintSymmetry(session.candidateSpec, {
          axis: args.symmetryAxis ?? 'x',
          ...(typeof args.symmetryCenter === 'number' && Number.isFinite(args.symmetryCenter)
            ? { center: args.symmetryCenter }
            : {}),
          ...(args.ignoreFurnishings === true ? { ignoreFurnishings: true } : {}),
        });
      }
      if (checks.includes('terrain_fit')) {
        out['terrainFit'] = analyzeBlueprintTerrainFit(session.candidateSpec, session.sandbox);
      }
      if (checks.includes('live_diff')) {
        out['liveDiff'] = analyzeBlueprintLiveDiff(session.candidateSpec, session.sandbox);
      }
      return asJsonValue(out);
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
        ? verifyBlueprintIntegrity(rtCtx.bot, saved.spec, rtCtx.inventoryCounts, undefined, {
            isSelfPlaced: rtCtx.isSelfPlaced,
            ...(rtCtx.isPlayerTouched ? { isPlayerTouched: rtCtx.isPlayerTouched } : {}),
            worldBlueprints: rtCtx.ownBlueprints,
          })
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
      const finalWarnings = [...session.candidateWarnings];
      const liveDiff = analyzeBlueprintLiveDiff(saved.spec, session.sandbox);
      if (liveDiff.orphanedOldBlocksCount > 0) {
        finalWarnings.push(
          `注意：本次改建有 ${liveDiff.orphanedOldBlocksCount} 格原建筑实景方块不在新蓝图内也未标入 terrain_clear，施工后可能残留需手动清理`,
        );
      }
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
        warnings: finalWarnings,
        ...(overlapList.length > 0 ? { overlappingBlueprints: overlapList } : {}),
      };

      const commitWarnings =
        overlapList.length > 0
          ? [
              ...finalWarnings,
              `注意：新蓝图与既有蓝图 ${overlapList.map((o) => `「${o.label}」(${o.id}/${o.status})`).join('、')} 包围盒重叠，施工或清理前请确认是否先拆除旧结构`,
            ]
          : finalWarnings;

      return asJsonValue({
        ok: true,
        id: saved.spec.id,
        label: saved.spec.label,
        totalBlocks: saved.spec.blocks.length,
        materialShortfall: shortfall,
        ...(overlapList.length > 0 ? { overlappingBlueprints: overlapList } : {}),
        ...(commitWarnings.length > 0 ? { warnings: commitWarnings } : {}),
      });
    },
  });

  if (typeof (ctx.tools as { register?: unknown } | undefined)?.register === 'function') {
    disposers.push(ctx.tools.register(skillBlueprintTool));
  disposers.push(ctx.tools.register(probeTerrainTool));
    disposers.push(ctx.tools.register(draftBlueprintTool));
    disposers.push(ctx.tools.register(patchBlueprintTool));
    disposers.push(ctx.tools.register(cameraBlueprintTool));
    disposers.push(ctx.tools.register(sliceBlueprintTool));
    disposers.push(ctx.tools.register(analyzeBlueprintTool));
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
        text: MC_BLUEPRINT_ARCHITECT_GUIDELINES,
      }),
    );
  }

  const allStudioTools: readonly ToolDefinition<any, Json>[] = [
    skillBlueprintTool,
    probeTerrainTool,
    draftBlueprintTool,
    patchBlueprintTool,
    cameraBlueprintTool,
    sliceBlueprintTool,
    analyzeBlueprintTool,
    commitBlueprintTool,
  ];

  const createSessionAcpTools = (session: ActiveDesignSession): AcpTaskTool[] =>
    allStudioTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters,
      async execute(args: Record<string, Json>, signal: AbortSignal) {
        const collectedImages: AcpToolImageAttachment[] = [];
        const syntheticExec = {
          entityId: session.request.entityId,
          loopKind: MC_BLUEPRINT_LOOP_KIND,
          signal,
          trigger: {
            meta: {
              kind: MC_BLUEPRINT_LOOP_KIND,
              blueprintId: session.request.id,
              blueprintSessionId: session.sessionId,
              mode: session.request.mode,
            },
          },
          attachImages(
            imgs: readonly {
              readonly type: 'image';
              readonly mimeType: string;
              readonly base64: string;
              readonly altText?: string;
            }[],
          ) {
            for (const img of imgs) {
              collectedImages.push({
                mimeType: img.mimeType,
                base64: img.base64,
                ...(img.altText !== undefined ? { altText: img.altText } : {}),
              });
            }
          },
        };
        const content = await tool.execute(args as any, syntheticExec as any);
        return {
          content,
          ...(collectedImages.length > 0 ? { images: collectedImages } : {}),
        };
      },
    }));

  if (typeof (ctx.entities as { onAttach?: unknown } | undefined)?.onAttach === 'function') {
    const offAttach = ctx.entities.onAttach((scope) => {
      const eid = scope.entityId;
      detachedEntities.delete(eid);

      const offPreLlm = scope.ctx.on('step/pre-llm', (stepState: StepPreLlmState) => {
        if (stepState.loopKind !== MC_BLUEPRINT_LOOP_KIND) return stepState;
        const base = stepState.scope.config.model.params.reasoningEffort ?? null;
        const configured = host.getBlueprintReasoningEffort?.() ?? 'max';
        if (configured === 'inherit') {
          stepState.reasoningEffort = base;
        } else if (base !== 'none' || configured === 'none') {
          stepState.reasoningEffort = configured;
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

  const launchDesign = (
    req: BlueprintDesignRequestInput,
    worldKey: string,
    initialTerrain: BlueprintTerrainSnapshot,
    sandbox: BlueprintSiteSandbox,
  ): void => {
    const entityId = req.entityId;
    const scope = ctx.entities.get(entityId);
    if (!scope || unloaded || detachedEntities.has(entityId)) return;

    sessionSeq += 1;
    const startedAtMs = Date.now();
    const session: ActiveDesignSession = {
      sessionId: `${entityId}:${req.id}:${sessionSeq}`,
      worldKey,
      request: req,
      initialTerrain,
      sandbox,
      startedAtMs,
      abortController: new AbortController(),
      cancelled: false,
      cancelReason: null,
      phase: 'queued',
      backend: 'builtin',
      activitySummary: '排队启动中',
      thoughtEventsCount: 0,
      probeCount: 0,
      draftCount: 0,
      validDraftCount: 0,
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
      displayName: '蓝图设计',
      commitMode: 'side-effect-only',
      lane: 'background',
      defaultTaskType: 'external',
      maxStepsPerTurn: 24,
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
        const promptContent = buildArchitectTaskPrompt(
          req,
          initialTerrain,
          sandbox,
          host.getArchitectSkillsDir?.(),
        );

        // 若插件已配置外部 CLI / ACP 代理（例如 AGY），优先外包给 ACP；
        // 未配置时完全保持既有伙伴自身 API 循环。
        const acpProfileId = host.getBlueprintAcpProfile?.()?.trim() ?? '';
        const fallbackToBuiltin = host.getBlueprintAcpFallbackToBuiltin?.() !== false;
        if (acpProfileId !== '') {
          const acpService = ctx.acp;
          if (acpService && acpService.isProfileReady(acpProfileId)) {
            session.backend = 'acp';
            session.phase = 'thinking';
            session.activitySummary = `外部设计师 ${acpProfileId} 启动中`;
            session.lastActivityAtMs = Date.now();
            const skillCatalogText = formatArchitectSkillCatalog(host.getArchitectSkillsDir?.());
            const acpRes = await acpService.runTask({
              profileId: acpProfileId,
              prompt: promptContent,
              systemPromptAppend: `${MC_BLUEPRINT_ARCHITECT_GUIDELINES}\n\n[当前可用 SKILL 目录]\n${skillCatalogText}`,
              mcpServerName: 'wisp_mc_blueprint',
              tools: createSessionAcpTools(session),
              idleTimeoutMs: 300_000,
              signal: session.abortController.signal,
              onProgress: (ev) => {
                session.lastActivityAtMs = Date.now();
                if (ev.kind === 'thought') {
                  session.thoughtEventsCount += 1;
                  if (session.phase === 'queued' || session.phase === 'drafting' || session.phase === 'thinking') {
                    session.phase = 'thinking';
                  }
                  session.activitySummary =
                    session.validDraftCount > 0
                      ? `深度思考精修中（已出第 ${session.validDraftCount} 稿）`
                      : `深度思考构思中（思考脉冲 ${session.thoughtEventsCount}）`;
                } else if (ev.kind === 'tool_call' && ev.toolName) {
                  if (ev.toolName.includes('skill')) {
                    session.phase = 'thinking';
                    session.activitySummary = '查阅建筑工艺 SKILL';
                  } else if (ev.toolName.includes('probe_terrain')) {
                    session.phase = 'probing';
                    session.activitySummary = `勘测地形中（第 ${session.probeCount + 1} 次）`;
                  } else if (ev.toolName.includes('draft')) {
                    session.phase = 'drafting';
                    session.activitySummary = `编写并体检蓝图脚本（第 ${session.draftCount + 1} 稿）`;
                  } else if (ev.toolName.includes('patch')) {
                    session.phase = 'drafting';
                    session.activitySummary = '局部精修蓝图细节';
                  } else if (ev.toolName.includes('camera') || ev.toolName.includes('slice')) {
                    session.phase = 'reviewing';
                    session.activitySummary = '多视角看图自审中';
                  } else if (ev.toolName.includes('analyze')) {
                    session.phase = 'reviewing';
                    session.activitySummary = '对称/地形贴合确定性体检中';
                  } else if (ev.toolName.includes('commit')) {
                    session.phase = 'committing';
                    session.activitySummary = '正在提交蓝图留档';
                  }
                }
              },
            });
            if (isCancelledOrStopping()) return;
            process.stderr.write(
              `[mc-blueprint] ACP(${acpProfileId}) id=${req.id} ok=${String(acpRes.ok)} stop=${String(acpRes.stopReason)} committed=${String(session.committedResult !== null)} tools=${acpRes.toolCallsCount} ms=${acpRes.durationMs} err=${acpRes.errorCode ?? 'none'}\n`,
            );
            if (session.committedResult !== null) {
              host.notifyBlueprintDesignFinished(entityId, session.committedResult);
              return;
            }
            if (
              acpRes.ok &&
              acpRes.stopReason === 'end_turn' &&
              acpRes.text.trim() !== '' &&
              session.lastDraftErrors.length === 0
            ) {
              host.notifyBlueprintDesignFinished(entityId, {
                ok: false,
                mode: req.mode,
                id: req.id,
                reason: 'blueprint_design_declined',
                detail: acpRes.text.trim().slice(0, 800),
              });
              return;
            }
            const failDetail =
              session.lastDraftErrors.length > 0
                ? session.lastDraftErrors.join('；')
                : (acpRes.errorMessage ?? acpRes.errorCode ?? '外部 ACP 代理未能在任务内调用 mc_blueprint_commit 提交合法蓝图');
            if (!fallbackToBuiltin) {
              host.notifyBlueprintDesignFinished(entityId, {
                ok: false,
                mode: req.mode,
                id: req.id,
                reason: 'acp_design_failed',
                detail: failDetail,
              });
              return;
            }
            session.backend = 'builtin';
            session.phase = 'drafting';
            session.activitySummary = '外部 ACP 异常，已回退内置设计师继续';
            process.stderr.write(
              `[mc-blueprint] 外部 ACP(${acpProfileId}) 异常未完成提交，自动回退伙伴自身 API：${failDetail}\n`,
            );
          } else if (!fallbackToBuiltin) {
            host.notifyBlueprintDesignFinished(entityId, {
              ok: false,
              mode: req.mode,
              id: req.id,
              reason: 'acp_profile_unavailable',
              detail: `外部 ACP 代理 "${acpProfileId}" 未启用或不可用`,
            });
            return;
          } else {
            process.stderr.write(
              `[mc-blueprint] 外部 ACP(${acpProfileId}) 当前未就绪，自动回退伙伴自身 API\n`,
            );
          }
        }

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
              const backoffMs =
                Math.min(15_000, Math.round(2_000 * Math.pow(1.6, Math.min(6, session.retryCount - 1)))) +
                Math.floor(Math.random() * 1_000);
              await sleepDelay(backoffMs, session.abortController.signal);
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
              const backoffMs =
                Math.min(15_000, Math.round(2_000 * Math.pow(1.6, Math.min(6, session.retryCount - 1)))) +
                Math.floor(Math.random() * 1_000);
              await sleepDelay(backoffMs, session.abortController.signal);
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

  const toStatusSnapshot = (session: ActiveDesignSession, nowMs: number): BlueprintDesignStatusSnapshot => {
    const idleSeconds = Math.max(0, Math.round((nowMs - session.lastActivityAtMs) / 1000));
    const statusHint =
      idleSeconds <= 180
        ? '设计师正在后台正常推进（高思考强度下精装设计常需数分钟），请先备料或忙别的，切勿轻易 cancel；画好后会自动提醒。'
        : '已超过 3 分钟无新心跳，可继续观察或视情况 cancel 重试。';
    return {
      id: session.request.id,
      label: session.request.label || session.request.id,
      mode: session.request.mode,
      phase: session.phase,
      backend: session.backend,
      activitySummary: session.activitySummary,
      startedAtMs: session.startedAtMs,
      elapsedMs: Math.max(0, nowMs - session.startedAtMs),
      lastActivityAtMs: session.lastActivityAtMs,
      idleSeconds,
      statusHint,
      probeCount: session.probeCount,
      draftCount: session.draftCount,
      retryCount: session.retryCount,
      hasValidDraft: session.candidateSpec !== null,
      lastDraftErrorCount: session.lastDraftErrors.length,
      lastDraftErrors: [...session.lastDraftErrors],
    };
  };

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
      // 同世界共享蓝图防撞：若队友已在起草/修订同一蓝图 ID，禁止第二位伙伴重复开同一份图纸
      for (const active of sessionsById.values()) {
        if (
          !active.cancelled &&
          active.worldKey === rtCtx.worldKey &&
          active.request.id === req.id &&
          active.request.entityId !== req.entityId
        ) {
          return {
            ok: false,
            accepted: false,
            status: 'busy',
            id: req.id,
            detail: `队友正在起草/修订共享蓝图 "${req.id}"（当前阶段: ${active.phase}），无需重复起草同一份图纸，请先等对方出图或沟通分工`,
          };
        }
      }
      const mergedNoTouchZones: BlueprintNoTouchZone[] = [];
      const seenZoneKey = new Set<string>();
      for (const z of [...(req.noTouchZones ?? []), ...(rtCtx.protectedZones ?? [])]) {
        const zk = `${z.min.x},${z.min.y},${z.min.z}:${z.max.x},${z.max.y},${z.max.z}:${z.label ?? ''}`;
        if (seenZoneKey.has(zk)) continue;
        seenZoneKey.add(zk);
        mergedNoTouchZones.push(z);
      }
      const mergedKnownFacilities: BlueprintKnownFacilityRef[] = [
        ...(req.knownFacilities ?? []),
        ...(rtCtx.knownFacilities ?? []),
      ];
      const dedupedFacilities: BlueprintKnownFacilityRef[] = [];
      const seenFacKey = new Set<string>();
      for (const f of mergedKnownFacilities) {
        const fk = `${f.source}:${f.id ?? ''}:${f.label}:${f.position ? `${f.position.x},${f.position.y},${f.position.z}` : ''}:${f.bounds ? `${f.bounds.min.x},${f.bounds.min.y},${f.bounds.min.z}:${f.bounds.max.x},${f.bounds.max.y},${f.bounds.max.z}` : ''}`;
        if (seenFacKey.has(fk)) continue;
        seenFacKey.add(fk);
        dedupedFacilities.push(f);
      }

      const initialTerrain = sampleBlueprintTerrain({
        bot: rtCtx.bot,
        anchor: req.anchor,
        radius: 12,
        ownBlueprints: rtCtx.ownBlueprints,
        isSelfPlaced: rtCtx.isSelfPlaced,
        isProtectedPlayerBlock: rtCtx.isProtectedPlayerBlock,
        inventoryCounts: rtCtx.inventoryCounts,
      });
      const sandbox = new BlueprintSiteSandbox({
        bot: rtCtx.bot,
        anchor: req.anchor,
        ...(req.existingSpec !== undefined ? { existingSpec: req.existingSpec } : {}),
        ownBlueprints: rtCtx.ownBlueprints,
        currentBlueprintId: req.id,
        ...(mergedNoTouchZones.length > 0 ? { noTouchZones: mergedNoTouchZones } : {}),
        ...(req.renovateZones && req.renovateZones.length > 0 ? { renovateZones: req.renovateZones } : {}),
        ...(dedupedFacilities.length > 0 ? { knownFacilities: dedupedFacilities } : {}),
        isSelfPlaced: rtCtx.isSelfPlaced,
        isProtectedPlayerBlock: rtCtx.isProtectedPlayerBlock,
      });
      launchDesign(req, rtCtx.worldKey, initialTerrain, sandbox);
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
