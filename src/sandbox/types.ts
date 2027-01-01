/**
 * Worker 沙箱与行动脚本的类型契约（零外部依赖，仅依赖 Node 24 内置模块）。
 */

import type { MessagePort } from 'node:worker_threads';

/** 受限 JSON 值类型。 */
export type JsonPrimitive = string | number | boolean | null;
export type JsonObject = { readonly [key: string]: Json };
export type JsonArray = readonly Json[];
export type Json = JsonPrimitive | JsonObject | JsonArray;

/** 实体 ID 与行为脚本名称的严格校验正则（防止路径穿越）。 */
export const BEHAVIOR_IDENTIFIER_RE = /^[a-z][a-z0-9_-]{0,63}$/;

/** 感知原语方法白名单。 */
export const SENSE_METHODS = [
  'observe',
  'findPlayer',
  'findEntity',
  'findBlock',
  'findSafeSpot',
  'vitals',
  'inventory',
  'findUtilityBlock',
  'lightAt',
  'nearbyHostiles',
  'scanCrops',
  'scanWildFoodAnimals',
  'inspectShelterArea',
  'combatReadiness',
  'scanNaturalTree',
  'socialContext',
  'worldLedger',
  'blueprintStore',
  'combatSnapshot',
  'visionCv',
  'inspectBlock',
  'findMineRoute',
  'resolveGroundAt',
] as const;

/** 行动原语方法白名单。 */
export const ACTION_METHODS = [
  'moveNear',
  'moveTo',
  'moveDirection',
  'follow',
  'lookAt',
  'lookAround',
  'stepBack',
  'fleeCreeper',
  'dig',
  'place',
  'equip',
  'unequip',
  'stopMove',
  'stopMovement',
  'emote',
  'wait',
  'escapePit',
  'craft',
  'eat',
  'drop',
  'activateBlock',
  'sleep',
  'wake',
  'attackHostile',
  'defendWithShield',
  'combatAssist',
  'aimAt',
  'moveControl',
  'strafeAround',
  'sprintJumpBack',
  'meleeAttack',
  'shieldControl',
  'shootBow',
  'runCombatTactic',
  'harvestMatureCrop',
  'useChest',
  'useFurnace',
  'useAnvil',
  'huntPassiveFood',
  'pillarScaffold',
  'reclaimScaffolds',
  'reclaimUtility',
  'recordBaseWorkshop',
  'noteProgress',
  'useItemOnBlock',
  'interactEntity',
  'updateSignBlock',
  'manageBlueprint',
  'placeBoat',
  'mountVehicle',
  'dismountVehicle',
  'steerBoat',
  'castFishing',
  'useHeldItem',
  'placeHangingEntity',
  'tradeVillager',
  'useWorkstation',
  'writeBook',
  'steerMount',
  'elytraGlide',
] as const;

export type SenseMethodName = (typeof SENSE_METHODS)[number];
export type ActionMethodName = (typeof ACTION_METHODS)[number];
export type BridgeNamespace = 'sense' | 'actions';

/** 行动脚本参数字段声明。 */
export type BehaviorParamType = 'string' | 'number' | 'boolean' | 'object' | 'array';

export interface BehaviorParamSpec {
  readonly type: BehaviorParamType;
  readonly description?: string;
  readonly required?: boolean;
  readonly default?: Json;
}

/** 行动脚本导出的 `meta` 对象形状。 */
export interface BehaviorMeta {
  readonly name: string;
  readonly description: string;
  readonly params: Readonly<Record<string, BehaviorParamSpec>>;
}

/** 静态检查 / 试加载校验诊断条目。 */
export interface ValidationDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly line?: number;
  readonly column?: number;
}

/** 静态校验结果。 */
export type StaticValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly diagnostics: readonly ValidationDiagnostic[] };

/** 完整脚本校验结果（静态检查 + 隔离 Worker 试加载）。 */
export type ScriptValidationResult =
  | { readonly ok: true; readonly meta: BehaviorMeta }
  | { readonly ok: false; readonly diagnostics: readonly ValidationDiagnostic[] };

/** 宿主执行准入检查结果（急停 / P1 反射抢占拦截）。 */
export type BridgeAllowResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason?: string };

/** 单个原语桥接函数签名（可选携带单次调用中止信号）。 */
export type SandboxBridgeMethod = (
  args?: Json,
  callSignal?: AbortSignal,
) => Json | Promise<Json>;

/** 沙箱只读感知原语桥。 */
export interface SandboxSenseBridge {
  readonly observe: SandboxBridgeMethod;
  readonly findPlayer: SandboxBridgeMethod;
  readonly findEntity: SandboxBridgeMethod;
  readonly findBlock: SandboxBridgeMethod;
  readonly inspectBlock?: SandboxBridgeMethod;
  readonly findSafeSpot?: SandboxBridgeMethod;
  readonly vitals: SandboxBridgeMethod;
  readonly inventory?: SandboxBridgeMethod;
  readonly findUtilityBlock?: SandboxBridgeMethod;
  readonly lightAt?: SandboxBridgeMethod;
  readonly nearbyHostiles?: SandboxBridgeMethod;
  readonly scanCrops?: SandboxBridgeMethod;
  readonly scanWildFoodAnimals?: SandboxBridgeMethod;
  readonly inspectShelterArea?: SandboxBridgeMethod;
  readonly combatReadiness?: SandboxBridgeMethod;
  readonly scanNaturalTree?: SandboxBridgeMethod;
  readonly socialContext?: SandboxBridgeMethod;
  readonly worldLedger?: SandboxBridgeMethod;
  readonly blueprintStore?: SandboxBridgeMethod;
  readonly combatSnapshot?: SandboxBridgeMethod;
  readonly visionCv?: SandboxBridgeMethod;
  readonly findMineRoute?: SandboxBridgeMethod;
  readonly resolveGroundAt?: SandboxBridgeMethod;
}

/** 沙箱行动原语桥。 */
export interface SandboxActionsBridge {
  readonly moveNear: SandboxBridgeMethod;
  readonly moveTo?: SandboxBridgeMethod;
  readonly moveDirection?: SandboxBridgeMethod;
  readonly follow?: SandboxBridgeMethod;
  readonly lookAt: SandboxBridgeMethod;
  readonly lookAround?: SandboxBridgeMethod;
  readonly stepBack?: SandboxBridgeMethod;
  readonly fleeCreeper?: SandboxBridgeMethod;
  readonly dig?: SandboxBridgeMethod;
  readonly place?: SandboxBridgeMethod;
  readonly equip?: SandboxBridgeMethod;
  readonly unequip?: SandboxBridgeMethod;
  readonly stopMove: SandboxBridgeMethod;
  readonly stopMovement?: SandboxBridgeMethod;
  readonly emote?: SandboxBridgeMethod;
  readonly wait?: SandboxBridgeMethod;
  readonly escapePit?: SandboxBridgeMethod;
  readonly craft?: SandboxBridgeMethod;
  readonly eat?: SandboxBridgeMethod;
  readonly drop?: SandboxBridgeMethod;
  readonly activateBlock?: SandboxBridgeMethod;
  readonly sleep?: SandboxBridgeMethod;
  readonly wake?: SandboxBridgeMethod;
  readonly attackHostile?: SandboxBridgeMethod;
  readonly defendWithShield?: SandboxBridgeMethod;
  readonly combatAssist?: SandboxBridgeMethod;
  readonly aimAt?: SandboxBridgeMethod;
  readonly moveControl?: SandboxBridgeMethod;
  readonly strafeAround?: SandboxBridgeMethod;
  readonly sprintJumpBack?: SandboxBridgeMethod;
  readonly meleeAttack?: SandboxBridgeMethod;
  readonly shieldControl?: SandboxBridgeMethod;
  readonly shootBow?: SandboxBridgeMethod;
  readonly runCombatTactic?: SandboxBridgeMethod;
  readonly harvestMatureCrop?: SandboxBridgeMethod;
  readonly useChest?: SandboxBridgeMethod;
  readonly useFurnace?: SandboxBridgeMethod;
  readonly useAnvil?: SandboxBridgeMethod;
  readonly huntPassiveFood?: SandboxBridgeMethod;
  readonly pillarScaffold?: SandboxBridgeMethod;
  readonly reclaimScaffolds?: SandboxBridgeMethod;
  readonly reclaimUtility?: SandboxBridgeMethod;
  readonly recordBaseWorkshop?: SandboxBridgeMethod;
  readonly noteProgress?: SandboxBridgeMethod;
  readonly useItemOnBlock?: SandboxBridgeMethod;
  readonly interactEntity?: SandboxBridgeMethod;
  readonly updateSignBlock?: SandboxBridgeMethod;
  readonly manageBlueprint?: SandboxBridgeMethod;
  readonly placeBoat?: SandboxBridgeMethod;
  readonly mountVehicle?: SandboxBridgeMethod;
  readonly dismountVehicle?: SandboxBridgeMethod;
  readonly steerBoat?: SandboxBridgeMethod;
  readonly castFishing?: SandboxBridgeMethod;
  readonly useHeldItem?: SandboxBridgeMethod;
  readonly placeHangingEntity?: SandboxBridgeMethod;
  readonly tradeVillager?: SandboxBridgeMethod;
  readonly useWorkstation?: SandboxBridgeMethod;
  readonly writeBook?: SandboxBridgeMethod;
  readonly steerMount?: SandboxBridgeMethod;
  readonly elytraGlide?: SandboxBridgeMethod;
}

/** 主线程注入给 Worker 沙箱的受控原语桥接口。 */
export interface SandboxPrimitiveBridge {
  readonly sense: SandboxSenseBridge;
  readonly actions: SandboxActionsBridge;
  readonly checkAllowed?: () => BridgeAllowResult;
  readonly onLog?: (message: string) => void;
}

/** 脚本运行日志条目。 */
export interface BehaviorLogEntry {
  readonly ts: number;
  readonly message: string;
}

/** 启动行动脚本时的可选参数。 */
export interface BehaviorRunOptions {
  readonly runId?: string;
  readonly timeoutMs?: number;
  readonly resetTimeoutOnProgress?: boolean;
  readonly maxWallTimeoutMs?: number;
  readonly callTimeoutMs?: number;
  readonly maxLogs?: number;
  readonly stopGraceMs?: number;
  readonly maxScriptBytes?: number;
  readonly maxInFlightActions?: number;
  readonly maxInFlightSense?: number;
  readonly onLog?: (entry: BehaviorLogEntry) => void;
}

/** 脚本运行终态分类。 */
export type BehaviorRunStatus =
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'timeout'
  | 'validation-failed';

/** 脚本运行的最终结算结果。 */
export interface BehaviorRunResult {
  readonly runId: string;
  readonly status: BehaviorRunStatus;
  readonly output?: Json;
  readonly error?: string;
  readonly stopReason?: string;
  readonly logs: readonly BehaviorLogEntry[];
  readonly durationMs: number;
}

/** 中止运行中行为的选项。 */
export interface BehaviorStopOptions {
  readonly reason?: string;
  /** 为 true 时跳过优雅等待窗口，直接调用 `worker.terminate()` 实现毫秒级硬停。 */
  readonly hard?: boolean;
  /** 软停等待窗口（毫秒）；传 0 等价于立即硬停。 */
  readonly graceMs?: number;
}

/** 运行中行为脚本的句柄。 */
export interface RunningBehaviorHandle {
  readonly runId: string;
  readonly done: Promise<BehaviorRunResult>;
  stop(reasonOrOptions?: string | BehaviorStopOptions): Promise<BehaviorRunResult>;
  isRunning(): boolean;
  /** 行为取得真实世界进展时续期非活跃超时计时器（仅当启动时启用 `resetTimeoutOnProgress` 生效）。 */
  touchProgress?(): void;
}

/** 行为脚本来源标识。 */
export type BehaviorSource = 'builtin' | 'custom';

/** 自定义小脑行为覆写形式：full=整脚本替换，wrap=前后置拦截包装，patch=精确行块补丁。 */
export type BehaviorOverlayKind = 'full' | 'wrap' | 'patch';

/** 增量局部补丁的单个替换块。 */
export interface BehaviorPatchEdit {
  readonly search: string;
  readonly replace: string;
}

/** `testCandidate` dry-run 沙箱模拟记录到的原语调用轨迹。 */
export interface BehaviorTestTraceEntry {
  readonly method: string;
  readonly kind: 'action' | 'sense';
  readonly args: readonly unknown[];
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

/** 离盘 dry-run 候选脚本测试入参。 */
export interface BehaviorTestOptions {
  readonly mode: BehaviorOverlayKind;
  readonly code?: string;
  readonly edits?: readonly BehaviorPatchEdit[];
  readonly params?: Record<string, unknown>;
  readonly mocks?: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
  readonly callTimeoutMs?: number;
  readonly requireBuiltin?: boolean;
}

/** 离盘 dry-run 候选脚本测试输出（零落盘）。 */
export type BehaviorTestResult =
  | {
      readonly ok: true;
      readonly name: string;
      readonly mode: BehaviorOverlayKind;
      readonly status: BehaviorRunStatus;
      readonly result?: unknown;
      readonly error?: string;
      readonly durationMs: number;
      readonly logs: readonly string[];
      readonly trace: readonly BehaviorTestTraceEntry[];
      readonly traceTruncated: boolean;
      readonly composedBytes: number;
    }
  | {
      readonly ok: false;
      readonly name: string;
      readonly mode: BehaviorOverlayKind;
      readonly diagnostics: readonly ValidationDiagnostic[];
    };

/** 内置行为脚本条目。 */
export interface BuiltinBehaviorEntry {
  readonly name: string;
  readonly code: string;
  readonly meta: BehaviorMeta;
}

/** 列表视图中的行为脚本摘要。 */
export interface BehaviorStoredVersionSummary {
  readonly version: number;
  readonly overlayKind: BehaviorOverlayKind;
  readonly savedAt: string;
  readonly note?: string;
  readonly createdBy?: 'reflection' | 'main';
  readonly active: boolean;
}

export interface BehaviorSummary {
  readonly name: string;
  readonly description: string;
  readonly source: BehaviorSource;
  readonly overlayKind?: BehaviorOverlayKind;
  readonly version: number;
  readonly params: Readonly<Record<string, BehaviorParamSpec>>;
  readonly consecutiveFailures: number;
  readonly consecutiveLogicalFailures?: number;
  readonly builtinDrifted?: boolean;
  readonly updatedAt?: string;
  readonly storedVersions?: readonly BehaviorStoredVersionSummary[];
  readonly hasUnactivatedCandidate?: boolean;
}

/** 检视单个行为脚本源码与契约的返回结构。 */
export interface BehaviorInspectResult {
  readonly name: string;
  readonly source: BehaviorSource;
  readonly overlayKind?: BehaviorOverlayKind;
  readonly version: number;
  readonly active?: boolean;
  readonly activeSource?: BehaviorSource;
  readonly activeVersion?: number;
  readonly createdBy?: 'reflection' | 'main';
  readonly code: string;
  readonly wrapperCode?: string;
  readonly patchEdits?: readonly BehaviorPatchEdit[];
  readonly builtinHash?: string;
  readonly builtinDrifted?: boolean;
  readonly meta: BehaviorMeta;
  readonly apiReference: string;
  readonly consecutiveFailures: number;
  readonly consecutiveLogicalFailures?: number;
  readonly note?: string;
  readonly updatedAt?: string;
  readonly storedVersions?: readonly BehaviorStoredVersionSummary[];
}

export interface BehaviorSaveOptions {
  readonly activate?: boolean;
  readonly createdBy?: 'reflection' | 'main';
  readonly requireBuiltin?: boolean;
}

export type BehaviorSelectTarget = 'builtin' | 'latest' | number;

export type BehaviorSelectResult =
  | {
      readonly ok: true;
      readonly name: string;
      readonly activeSource: BehaviorSource;
      readonly overlayKind?: BehaviorOverlayKind;
      readonly version: number;
      readonly note?: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

/** 替换或覆写行为脚本的返回结构。 */
export type BehaviorReplaceResult =
  | {
      readonly ok: true;
      readonly name: string;
      readonly source: 'custom';
      readonly overlayKind?: BehaviorOverlayKind;
      readonly version: number;
      readonly activated: boolean;
      readonly activeSource?: BehaviorSource;
      readonly activeVersion?: number;
      readonly builtinHash?: string;
      readonly note?: string;
      readonly meta: BehaviorMeta;
    }
  | {
      readonly ok: false;
      readonly diagnostics: readonly ValidationDiagnostic[];
    };

/** 回滚目标。 */
export type BehaviorResetTarget = 'builtin' | 'previous';

/** 回滚行为脚本的返回结构。 */
export type BehaviorResetResult =
  | {
      readonly ok: true;
      readonly name: string;
      readonly restoredSource: BehaviorSource;
      readonly version: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

/** 记录运行时失败后的结果（含连续崩溃自动回滚状态）。 */
export interface BehaviorFailureRecordResult {
  readonly name: string;
  readonly source: BehaviorSource;
  readonly consecutiveFailures: number;
  readonly rolledBack: boolean;
  readonly reason?: string;
  readonly restoredSource?: BehaviorSource;
  readonly restoredVersion?: number;
}

/** 记录运行时成功后的结果。 */
export interface BehaviorSuccessRecordResult {
  readonly name: string;
  readonly source: BehaviorSource;
  readonly consecutiveFailures: number;
}

// ---- 内部 Worker 通信协议类型 ----

export interface WorkerInitData {
  readonly __wispSandboxWorker: true;
  readonly mode: 'validate' | 'run';
  readonly code: string;
  readonly paramsJson?: string;
  readonly senseMethods?: readonly string[];
  readonly actionMethods?: readonly string[];
  readonly loadTimeoutMs: number;
  readonly port: MessagePort;
  readonly abortBuffer?: SharedArrayBuffer;
}

export type MainToWorkerMessage =
  | {
      readonly type: 'rpc-result';
      readonly callId: number;
      readonly ok: true;
      readonly resultJson: string;
    }
  | {
      readonly type: 'rpc-result';
      readonly callId: number;
      readonly ok: false;
      readonly error: string;
    }
  | {
      readonly type: 'abort';
      readonly reason: string;
    };

export type WorkerToMainMessage =
  | {
      readonly type: 'validation-result';
      readonly ok: true;
      readonly meta: BehaviorMeta;
    }
  | {
      readonly type: 'validation-result';
      readonly ok: false;
      readonly diagnostics: readonly ValidationDiagnostic[];
    }
  | {
      readonly type: 'rpc-call';
      readonly callId: number;
      readonly namespace: BridgeNamespace;
      readonly method: string;
      readonly argsJson: string;
    }
  | {
      readonly type: 'log';
      readonly ts: number;
      readonly message: string;
    }
  | {
      readonly type: 'run-complete';
      readonly resultJson: string;
    }
  | {
      readonly type: 'run-error';
      readonly error: string;
    };
