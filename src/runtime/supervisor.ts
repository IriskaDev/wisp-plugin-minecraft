/**
 * 主线程不可覆盖的 Minecraft 安全监督器（McSupervisor）。
 *
 * 所有强安全护栏全部驻留在主线程原生层，Worker JS 沙箱无法绕过或覆写：
 *   1. `selfPlacedBlocks` 账本 + 玩家建筑/功能容器防误拆保护 + Cerebellum Layer 2 安全引擎；
 *   2. `autonomyRadiusBlocks` 水平活动半径硬围栏；
 *   3. 低饱食与缺粮分级感知提醒（无后台自动进食，由角色自主决策进食时机）；
 *   4. `ProgressWatchdog`（默认 `12_000ms`）语义感知防卡死看门狗（双锚点防乒乓校验）。
 */

import { ProgressWatchdog } from '../cerebellum/recovery/progress-watchdog.js';
import { ProtectedZoneRegistry } from '../cerebellum/safety/protected-zones.js';
import type {
  BuildingProtectionClassifier,
  DigSafetyEvaluator,
  FiveNeighborSafety,
  FootingGuard,
} from '../cerebellum/safety/index.js';
import type {
  BlockPos,
  BlockSemanticsAdapterLike,
  BuildingProtectionClassifierLike,
  DigProtectionReason,
  DigSafetyContext,
  DigSafetyEvaluatorLike,
  McBotLike,
  ProtectedZone,
  ProtectedZoneRegistryLike,
} from '../cerebellum/types.js';

export interface SupervisorPos {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export type SupervisorGuardReason =
  | 'protected_player_structure'
  | 'out_of_autonomy_radius'
  | DigProtectionReason;

export type SupervisorGuardResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: SupervisorGuardReason;
      readonly detail: string;
      readonly blockName?: string;
      readonly distance?: number;
      readonly maxRadius?: number;
    };

export interface SupervisorHungerBotLike {
  readonly food?: number;
  readonly health?: number;
  readonly heldItem?: { readonly name?: string | null } | null;
  readonly inventory?: {
    items?(): readonly { readonly name?: string; readonly count?: number }[];
  };
  itemByName?(name: string): unknown | null;
}

export type HungryAlertTier = 'hungry' | 'cannot_sprint' | 'starving';

export type SupervisorHungerAlertOutcome =
  | { readonly action: 'none' }
  | { readonly action: 'no_safe_food'; readonly food: number; readonly tier: HungryAlertTier }
  | {
      readonly action: 'hungry_with_food';
      readonly food: number;
      readonly tier: Extract<HungryAlertTier, 'cannot_sprint' | 'starving'>;
      readonly itemName: string;
    };

export type SupervisorWatchdogDecision =
  | { readonly state: 'ok' }
  | { readonly state: 'recover'; readonly stalledMs: number }
  | { readonly state: 'stuck'; readonly stalledMs: number };

export interface SupervisorSafetyBundle {
  readonly semanticsAdapter: BlockSemanticsAdapterLike;
  readonly footingGuard: FootingGuard;
  readonly neighborSafety: FiveNeighborSafety;
  readonly buildingClassifier: BuildingProtectionClassifier;
  readonly safetyEvaluator: DigSafetyEvaluator;
}

export type SupervisorSafetyFactory = (input: {
  readonly protectedZones: ProtectedZoneRegistryLike;
  readonly semanticsAdapter?: BlockSemanticsAdapterLike;
  readonly footingGuard?: FootingGuard;
  readonly neighborSafety?: FiveNeighborSafety;
  readonly buildingClassifier?: BuildingProtectionClassifier;
  readonly safetyEvaluator?: DigSafetyEvaluator;
}) => SupervisorSafetyBundle;

let registeredSupervisorSafetyFactory: SupervisorSafetyFactory | null = null;

/** 注册 Layer 2 挖掘安全引擎工厂（由 `cerebellum/index.ts` 注入以避免 ESM 循环 TDZ）。 */
export function registerSupervisorSafetyFactory(factory: SupervisorSafetyFactory | null): void {
  registeredSupervisorSafetyFactory = factory;
}

export interface McSupervisorOptions {
  readonly autonomyRadiusBlocks?: number | null;
  readonly stuckTimeoutMs?: number;
  readonly noSafeFoodCooldownMs?: number;
  readonly now?: () => number;
  readonly semanticsAdapter?: BlockSemanticsAdapterLike;
  readonly protectedZones?: ProtectedZoneRegistryLike;
  readonly footingGuard?: FootingGuard;
  readonly neighborSafety?: FiveNeighborSafety;
  readonly buildingClassifier?: BuildingProtectionClassifier;
  readonly safetyEvaluator?: DigSafetyEvaluator;
  readonly watchdog?: ProgressWatchdog;
}

/** 非自放受保护方块精确名集合（容器、工作台设施、红石核心件等）。 */
export const PROTECTED_PLAYER_STRUCTURE_EXACT_NAMES: ReadonlySet<string> = new Set([
  'chest',
  'trapped_chest',
  'barrel',
  'shulker_box',
  'ender_chest',
  'furnace',
  'blast_furnace',
  'smoker',
  'crafting_table',
  'brewing_stand',
  'enchanting_table',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'hopper',
  'dispenser',
  'dropper',
  'lectern',
  'loom',
  'cartography_table',
  'smithing_table',
  'stonecutter',
  'grindstone',
  'fletching_table',
  'beacon',
  'observer',
  'jukebox',
  'note_block',
  'composter',
  'cauldron',
  'water_cauldron',
  'lava_cauldron',
  'powder_snow_cauldron',
  'chiseled_bookshelf',
  'decorated_pot',
  'crafter',
  'respawn_anchor',
  'lodestone',
  'bell',
  'armor_stand',
  'tnt',
  'bed',
  'trapdoor',
  'standing_sign',
  'wall_sign',
  'wooden_door',
  'iron_door',
  'fence_gate',
  'farmland',
]);

/** 非自放受保护方块名称后缀集合（各材质门/床/潜影盒/告示牌等）。 */
export const PROTECTED_PLAYER_STRUCTURE_SUFFIXES: readonly string[] = [
  '_shulker_box',
  '_bed',
  '_door',
  '_trapdoor',
  '_fence_gate',
  '_sign',
  '_hanging_sign',
  '_wall_sign',
  '_wall_hanging_sign',
  '_banner',
  '_wall_banner',
  '_copper_bulb',
];

/**
 * 安全食物白名单（按优先顺序排列：常规熟食与农作物）。
 * 排除腐肉、毒马铃薯、河豚、蜘蛛眼、谜之炖菜等带负面效果食物，并保留金苹果/金胡萝卜由角色按需显式指定食用。
 */
export const SAFE_AUTO_EAT_FOODS: readonly string[] = [
  'cooked_beef',
  'cooked_porkchop',
  'cooked_chicken',
  'cooked_mutton',
  'cooked_rabbit',
  'cooked_cod',
  'cooked_salmon',
  'bread',
  'baked_potato',
  'pumpkin_pie',
  'apple',
  'carrot',
  'melon_slice',
  'sweet_berries',
  'cookie',
  'beetroot',
];

const SAFE_AUTO_EAT_EXTENDED: readonly string[] = [
  ...SAFE_AUTO_EAT_FOODS,
  'mushroom_stew',
  'beetroot_soup',
  'rabbit_stew',
  'glow_berries',
  'dried_kelp',
  'honey_bottle',
];

/** 无负面效果的生肉与生鱼：优先烧熟吃，饿极时允许在 eat_food 兜底或显式指定食用。 */
export const RAW_EDIBLE_FOODS: readonly string[] = [
  'beef',
  'porkchop',
  'mutton',
  'rabbit',
  'salmon',
  'cod',
  'potato',
  'tropical_fish',
];

/** 应急食物（腐肉/生鸡肉）：仅在极饿兜底或显式点名时食用（紫颂果会随机传送，仅支持 eat_food 显式指定）。 */
export const EMERGENCY_EDIBLE_FOODS: readonly string[] = [
  'rotten_flesh',
  'chicken',
];

const WATCHDOG_MIN_DISPLACEMENT_BLOCKS = 0.35;
const WATCHDOG_RECOVERY_ESCAPE_MIN_DISPLACEMENT_BLOCKS = 1.0;
const WATCHDOG_MAX_CONSECUTIVE_DISP_RESETS = 2;
const SIX_NEIGHBOR_OFFSETS: readonly BlockPos[] = [
  { x: 1, y: 0, z: 0 },
  { x: -1, y: 0, z: 0 },
  { x: 0, y: 1, z: 0 },
  { x: 0, y: -1, z: 0 },
  { x: 0, y: 0, z: 1 },
  { x: 0, y: 0, z: -1 },
];
const WALL_ATTACHED_ANCHOR_EXACT: ReadonlySet<string> = new Set([
  'wall_torch',
  'soul_wall_torch',
  'redstone_wall_torch',
  'ladder',
  'scaffolding',
  'lever',
  'tripwire_hook',
  'cocoa',
  'bell',
  'item_frame',
  'glow_item_frame',
  'painting',
]);
const WALL_ATTACHED_ANCHOR_SUFFIXES: readonly string[] = [
  '_wall_torch',
  '_wall_sign',
  '_wall_hanging_sign',
  '_wall_banner',
  '_button',
];

function isWallAttachedAnchorName(name: string): boolean {
  const norm = normalizeMcBlockName(name);
  if (norm === '') return false;
  if (WALL_ATTACHED_ANCHOR_EXACT.has(norm)) return true;
  return WALL_ATTACHED_ANCHOR_SUFFIXES.some((s) => norm.endsWith(s));
}
const HUNGRY_ALERT_THRESHOLD = 8;
const HUNGRY_CANNOT_SPRINT_THRESHOLD = 6;
const HUNGRY_STARVING_THRESHOLD = 2;
export const DEFAULT_SUPERVISOR_NO_SAFE_FOOD_COOLDOWN_MS = 240_000;
export const DEFAULT_PLAYER_FOOD_REFUSAL_TTL_MS = 15 * 60_000;

function clampFiniteInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function resolveOptionalAutonomyRadius(value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const floored = Math.floor(value);
  if (floored <= 0) return null;
  return Math.max(12, Math.min(512, floored));
}

function resolveHungryAlertTier(food: number): {
  readonly level: 0 | 1 | 2 | 3;
  readonly tier: HungryAlertTier | null;
} {
  if (food <= HUNGRY_STARVING_THRESHOLD) {
    return { level: 3, tier: 'starving' };
  }
  if (food <= HUNGRY_CANNOT_SPRINT_THRESHOLD) {
    return { level: 2, tier: 'cannot_sprint' };
  }
  if (food <= HUNGRY_ALERT_THRESHOLD) {
    return { level: 1, tier: 'hungry' };
  }
  return { level: 0, tier: null };
}

export function normalizeMcBlockName(blockName: string | null | undefined): string {
  if (typeof blockName !== 'string') return '';
  const trimmed = blockName.trim().toLowerCase();
  if (trimmed === '') return '';
  const colonIdx = trimmed.indexOf(':');
  return colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed;
}

export function toBlockKey(pos: SupervisorPos): string {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

export function horizontalDistance(a: SupervisorPos, b: SupervisorPos): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

export const IGNORE_DANGER_HINT = '若确认仍要执行，带 ignoreDanger: true 调用即可';

/** 若详情尚未包含 `ignoreDanger: true` 提示，则统一追加。 */
export function appendIgnoreDangerHint(detail: string): string {
  if (detail.includes('ignoreDanger')) {
    return detail;
  }
  const trimmed = detail.trim();
  return trimmed === '' ? IGNORE_DANGER_HINT : `${trimmed}；${IGNORE_DANGER_HINT}`;
}

export function isSignBlockName(blockName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(blockName);
  if (n === '') return false;
  return (
    n === 'standing_sign' ||
    n === 'wall_sign' ||
    n.endsWith('_sign') ||
    n.endsWith('_hanging_sign') ||
    n.endsWith('_wall_sign') ||
    n.endsWith('_wall_hanging_sign')
  );
}

/** 仅允许对社会归属权及主观高危风险提示 `ignoreDanger: true`；物理不可挖/未加载/超距永不提示绕过。 */
export function isDangerBypassableDigReason(reason: DigProtectionReason | string | undefined): boolean {
  if (!reason) return false;
  return reason !== 'world_unloaded' && reason !== 'unbreakable' && reason !== 'out_of_autonomy_radius';
}

export function isProtectedPlayerStructureName(blockName: string | null | undefined): boolean {
  const normalized = normalizeMcBlockName(blockName);
  if (normalized === '') return false;
  if (PROTECTED_PLAYER_STRUCTURE_EXACT_NAMES.has(normalized)) {
    return true;
  }
  return PROTECTED_PLAYER_STRUCTURE_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

const SOIL_EVOLUTION_GROUP: ReadonlySet<string> = new Set([
  'dirt',
  'grass_block',
  'farmland',
  'dirt_path',
  'coarse_dirt',
  'rooted_dirt',
  'podzol',
  'mycelium',
  'mud',
]);

const WATER_ICE_GROUP: ReadonlySet<string> = new Set([
  'water',
  'ice',
  'frosted_ice',
]);

function normalizeCopperFamilyBase(rawName: string): string | null {
  let n = rawName;
  if (n.startsWith('waxed_')) n = n.slice('waxed_'.length);
  for (const stage of ['exposed_', 'weathered_', 'oxidized_'] as const) {
    if (n.startsWith(stage)) {
      n = n.slice(stage.length);
      break;
    }
  }
  return n.includes('copper') ? n : null;
}

export function isNaturallyEvolvedBlockMatch(recorded: string, actual: string): boolean {
  if (recorded === actual) return true;
  if (SOIL_EVOLUTION_GROUP.has(recorded) && SOIL_EVOLUTION_GROUP.has(actual)) return true;
  if (WATER_ICE_GROUP.has(recorded) && WATER_ICE_GROUP.has(actual)) return true;
  if (recorded.endsWith('_concrete_powder') && actual === recorded.slice(0, -'_powder'.length)) {
    return true;
  }
  const copperA = normalizeCopperFamilyBase(recorded);
  const copperB = normalizeCopperFamilyBase(actual);
  if (copperA !== null && copperB !== null && copperA === copperB) return true;
  return false;
}

export class McSupervisor {
  readonly #autonomyRadiusBlocks: number | null;
  readonly #stuckTimeoutMs: number;
  readonly #noSafeFoodCooldownMs: number;
  readonly #now: () => number;
  #semanticsAdapterOverride: BlockSemanticsAdapterLike | undefined;
  #footingGuardCache: FootingGuard | undefined;
  #neighborSafetyCache: FiveNeighborSafety | undefined;
  #buildingClassifierCache: BuildingProtectionClassifier | undefined;
  #safetyEvaluatorCache: DigSafetyEvaluator | undefined;
  #semanticsAdapterCache: BlockSemanticsAdapterLike | undefined;

  readonly protectedZones: ProtectedZoneRegistryLike;
  readonly watchdog: ProgressWatchdog;

  readonly #selfPlacedBlocks = new Map<string, string | null>();
  #ownShelterMatcher: ((pos: BlockPos, blockName?: string | null) => boolean) | null = null;
  #ownBlueprintMatcher: ((pos: BlockPos, blockName?: string | null) => boolean) | null = null;
  #ownBlueprintStructureMatcher: ((pos: BlockPos, blockName?: string | null) => boolean) | null = null;
  #onSelfPlacedChanged: (() => void) | null = null;
  #lastHungryNoticeAtMs = -Infinity;
  #lastHungryNoticeLevel: 0 | 1 | 2 | 3 = 0;
  #lastWithFoodNoticeAtMs = -Infinity;
  #lastWithFoodNoticeLevel: 0 | 1 | 2 | 3 = 0;
  #playerFoodRefusalUntilMs = -Infinity;
  #playerFoodRefusalSetAtMs = -Infinity;
  #playerFoodRefusalSpeaker: string | null = null;

  constructor(options: McSupervisorOptions = {}) {
    this.#autonomyRadiusBlocks = resolveOptionalAutonomyRadius(options.autonomyRadiusBlocks);
    this.#stuckTimeoutMs = clampFiniteInt(options.stuckTimeoutMs, 12_000, 200, 120_000);
    this.#noSafeFoodCooldownMs = clampFiniteInt(
      options.noSafeFoodCooldownMs,
      DEFAULT_SUPERVISOR_NO_SAFE_FOOD_COOLDOWN_MS,
      0,
      3_600_000,
    );
    this.#now = options.now ?? (() => Date.now());
    this.#semanticsAdapterOverride = options.semanticsAdapter;
    this.protectedZones =
      options.protectedZones ??
      options.safetyEvaluator?.zones ??
      new ProtectedZoneRegistry({ now: this.#now });
    this.#footingGuardCache = options.footingGuard ?? options.safetyEvaluator?.footingGuard;
    this.#neighborSafetyCache = options.neighborSafety ?? options.safetyEvaluator?.neighborSafety;
    if (options.buildingClassifier !== undefined) {
      this.#buildingClassifierCache = options.buildingClassifier;
    }
    this.#safetyEvaluatorCache = options.safetyEvaluator;
    this.#ensureSafetyBundle();
    this.watchdog =
      options.watchdog ??
      new ProgressWatchdog({
        stuckTimeoutMs: this.#stuckTimeoutMs,
        minDisplacementBlocks: WATCHDOG_MIN_DISPLACEMENT_BLOCKS,
        recoveryEscapeMinDisplacement: WATCHDOG_RECOVERY_ESCAPE_MIN_DISPLACEMENT_BLOCKS,
        maxConsecutiveDispResets: WATCHDOG_MAX_CONSECUTIVE_DISP_RESETS,
        now: this.#now,
      });
  }

  #ensureSafetyBundle(): SupervisorSafetyBundle | null {
    if (
      this.#safetyEvaluatorCache !== undefined &&
      this.#buildingClassifierCache !== undefined &&
      this.#footingGuardCache !== undefined &&
      this.#neighborSafetyCache !== undefined &&
      this.#semanticsAdapterCache !== undefined
    ) {
      return {
        semanticsAdapter: this.#semanticsAdapterCache,
        footingGuard: this.#footingGuardCache,
        neighborSafety: this.#neighborSafetyCache,
        buildingClassifier: this.#buildingClassifierCache,
        safetyEvaluator: this.#safetyEvaluatorCache,
      };
    }
    if (registeredSupervisorSafetyFactory === null) {
      return null;
    }
    const bundle = registeredSupervisorSafetyFactory({
      protectedZones: this.protectedZones,
      ...(this.#semanticsAdapterOverride !== undefined
        ? { semanticsAdapter: this.#semanticsAdapterOverride }
        : {}),
      ...(this.#footingGuardCache !== undefined ? { footingGuard: this.#footingGuardCache } : {}),
      ...(this.#neighborSafetyCache !== undefined ? { neighborSafety: this.#neighborSafetyCache } : {}),
      ...(this.#buildingClassifierCache !== undefined
        ? { buildingClassifier: this.#buildingClassifierCache }
        : {}),
      ...(this.#safetyEvaluatorCache !== undefined ? { safetyEvaluator: this.#safetyEvaluatorCache } : {}),
    });
    this.#semanticsAdapterCache = bundle.semanticsAdapter;
    this.#footingGuardCache = bundle.footingGuard;
    this.#neighborSafetyCache = bundle.neighborSafety;
    this.#buildingClassifierCache = bundle.buildingClassifier;
    this.#safetyEvaluatorCache = bundle.safetyEvaluator;
    return bundle;
  }

  get footingGuard(): FootingGuard {
    const bundle = this.#ensureSafetyBundle();
    if (bundle === null) {
      throw new Error('Cerebellum safety engine not yet registered on supervisor');
    }
    return bundle.footingGuard;
  }

  get neighborSafety(): FiveNeighborSafety {
    const bundle = this.#ensureSafetyBundle();
    if (bundle === null) {
      throw new Error('Cerebellum safety engine not yet registered on supervisor');
    }
    return bundle.neighborSafety;
  }

  get buildingClassifier(): BuildingProtectionClassifier {
    const bundle = this.#ensureSafetyBundle();
    if (bundle === null) {
      throw new Error('Cerebellum safety engine not yet registered on supervisor');
    }
    return bundle.buildingClassifier;
  }

  get safetyEvaluator(): DigSafetyEvaluator {
    const bundle = this.#ensureSafetyBundle();
    if (bundle === null) {
      throw new Error('Cerebellum safety engine not yet registered on supervisor');
    }
    return bundle.safetyEvaluator;
  }

  get autonomyRadiusBlocks(): number | null {
    return this.#autonomyRadiusBlocks;
  }

  get stuckTimeoutMs(): number {
    return this.#stuckTimeoutMs;
  }

  get selfPlacedCount(): number {
    return this.#selfPlacedBlocks.size;
  }

  registerProtectedZone(
    zone: Omit<ProtectedZone, 'createdAtMs'> & { readonly createdAtMs?: number },
  ): ProtectedZone {
    return this.protectedZones.registerZone(zone);
  }

  removeProtectedZone(id: string): boolean {
    return this.protectedZones.removeZone(id);
  }

  recordSelfPlacedBlock(pos: SupervisorPos, blockName?: string | null): void {
    const normalized = normalizeMcBlockName(blockName);
    const key = toBlockKey(pos);
    const val = normalized !== '' ? normalized : null;
    if (this.#selfPlacedBlocks.get(key) === val && this.#selfPlacedBlocks.has(key)) {
      return;
    }
    this.#selfPlacedBlocks.set(key, val);
    this.#onSelfPlacedChanged?.();
  }

  /** 从持久化存储批量回填自放方块账本（先清或合并，不逐条触发变更回调）。 */
  hydrateSelfPlacedBlocks(entries: Iterable<readonly [string, string | null]>, clearExisting = false): void {
    if (clearExisting) {
      this.#selfPlacedBlocks.clear();
    }
    for (const [key, val] of entries) {
      if (!this.#selfPlacedBlocks.has(key)) {
        this.#selfPlacedBlocks.set(key, val);
      }
    }
  }

  /** 导出当前世界内存态自放方块账本快照供持久化落盘。 */
  exportSelfPlacedBlocks(): ReadonlyMap<string, string | null> {
    return new Map(this.#selfPlacedBlocks);
  }

  /** 注册自放方块变化监听（供持久化去抖落盘）。 */
  setSelfPlacedChangeListener(cb: (() => void) | null): void {
    this.#onSelfPlacedChanged = cb;
  }

  /**
   * 绑定“已保存自有蓝图范围”判定器：凡在实体自身留档蓝图范围与设计格内的方块，
   * 重启后仍视为自建方块，防止修补或改建时误报 `protected_player_structure`。
   */
  setOwnBlueprintMatcher(matcher: ((pos: BlockPos, blockName?: string | null) => boolean) | null): void {
    this.#ownBlueprintMatcher = matcher;
  }

  /**
   * 绑定“自有蓝图实体结构格”（不含 terrain_clear 预留空气）判定器，用于防砍树/采集误拆自家木屋。
   */
  setOwnBlueprintStructureMatcher(
    matcher: ((pos: BlockPos, blockName?: string | null) => boolean) | null,
  ): void {
    this.#ownBlueprintStructureMatcher = matcher;
  }

  isOwnBlueprintStructureBlock(pos: SupervisorPos, blockName?: string | null): boolean {
    if (this.#ownBlueprintStructureMatcher === null) return false;
    const intPos: BlockPos = {
      x: Math.floor(pos.x),
      y: Math.floor(pos.y),
      z: Math.floor(pos.z),
    };
    return this.#ownBlueprintStructureMatcher(intPos, blockName) === true;
  }

  /**
   * 绑定“已记录自建临时庇护所范围”判定器：允许显式拆解明显无用的自建旧窝回收材料，
   * 绝不放开他人物资箱或玩家建筑保护。
   */
  setOwnShelterMatcher(matcher: ((pos: BlockPos, blockName?: string | null) => boolean) | null): void {
    this.#ownShelterMatcher = matcher;
  }

  /**
   * 显式拆解授权判断：除直接记录的自放方块外，亦放行自建临时庇护所（`temp_shelter_*`）内的普通建材与工作台/熔炉/门，
   * 仍严格排除任何储物箱/桶/潜影盒以防误毁物品。
   */
  isOwnDismantlableBlock(pos: SupervisorPos, blockName?: string | null): boolean {
    if (this.isSelfPlacedBlock(pos, blockName)) return true;
    if (this.#ownShelterMatcher === null) return false;
    const normalized = normalizeMcBlockName(blockName);
    if (
      normalized === 'chest' ||
      normalized === 'trapped_chest' ||
      normalized === 'barrel' ||
      normalized === 'ender_chest' ||
      normalized === 'enchanting_table' ||
      normalized === 'anvil' ||
      normalized === 'chipped_anvil' ||
      normalized === 'damaged_anvil' ||
      normalized === 'beacon' ||
      normalized === 'respawn_anchor' ||
      normalized === 'lodestone' ||
      normalized === 'brewing_stand' ||
      normalized === 'farmland' ||
      normalized === 'spawner' ||
      normalized === 'jukebox' ||
      normalized.endsWith('_shulker_box')
    ) {
      return false;
    }
    const intPos: BlockPos = {
      x: Math.floor(pos.x),
      y: Math.floor(pos.y),
      z: Math.floor(pos.z),
    };
    return this.#ownShelterMatcher(intPos, normalized) === true;
  }

  isSelfPlacedBlock(pos: SupervisorPos, blockName?: string | null): boolean {
    const recorded = this.#selfPlacedBlocks.get(toBlockKey(pos));
    if (recorded !== undefined) {
      if (recorded === null) return true;
      const normalized = normalizeMcBlockName(blockName);
      if (normalized === '') return true;
      return isNaturallyEvolvedBlockMatch(recorded, normalized);
    }
    if (this.#ownBlueprintMatcher !== null) {
      const intPos: BlockPos = {
        x: Math.floor(pos.x),
        y: Math.floor(pos.y),
        z: Math.floor(pos.z),
      };
      if (this.#ownBlueprintMatcher(intPos, blockName) === true) {
        return true;
      }
    }
    return false;
  }

  forgetSelfPlacedBlock(pos: SupervisorPos): void {
    if (this.#selfPlacedBlocks.delete(toBlockKey(pos))) {
      this.#onSelfPlacedChanged?.();
    }
  }

  /**
   * 校验坐标是否处于活动半径围栏以内。
   * 当未配置活动半径（`null`）或无法取得主玩家/入服锚点时不阻断。
   */
  checkWithinAutonomyRadius(target: SupervisorPos, anchor: SupervisorPos | null): SupervisorGuardResult {
    if (this.#autonomyRadiusBlocks === null || !anchor) {
      return { ok: true };
    }
    const distance = horizontalDistance(target, anchor);
    if (distance <= this.#autonomyRadiusBlocks + 1e-6) {
      return { ok: true };
    }
    return {
      ok: false,
      reason: 'out_of_autonomy_radius',
      detail: `目标点距锚点水平距离 ${distance.toFixed(1)} 格，超出自主活动半径上限 ${this.#autonomyRadiusBlocks} 格`,
      distance: Number(distance.toFixed(2)),
      maxRadius: this.#autonomyRadiusBlocks,
    };
  }

  /**
   * 校验触碰他人归属物（容器、告示牌/改写告示牌、建筑设施）前的主线程所有权检查：
   *   - 自放方块（`isSelfPlacedBlock`）始终放行；
   *   - 位于非自放 `ProtectedZone` 内，或属于他人告示牌（含 `sign_write` 预留扩展点），
   *     或非自放容器紧邻非自放人工建筑材料时，默认拦截并附带 `ignoreDanger: true` 提示；
   *   - `ignoreDanger === true` 时直接放行。
   */
  checkBelongingAccessAllowed(input: {
    readonly position: SupervisorPos;
    readonly blockName?: string | null;
    readonly bot?: McBotLike | null;
    readonly kind: 'container' | 'sign' | 'sign_write' | 'structure';
    readonly ignoreDanger?: boolean;
  }): SupervisorGuardResult {
    if (input.ignoreDanger === true) {
      return { ok: true };
    }
    const intPos: BlockPos = {
      x: Math.floor(input.position.x),
      y: Math.floor(input.position.y),
      z: Math.floor(input.position.z),
    };
    const normName = normalizeMcBlockName(input.blockName);
    const selfPlaced = this.isSelfPlacedBlock(intPos, normName !== '' ? normName : null);
    if (selfPlaced) {
      return { ok: true };
    }

    const zone = this.protectedZones.findZoneContaining(intPos);
    if (zone !== null) {
      return {
        ok: false,
        reason: 'protected_zone',
        detail: appendIgnoreDangerHint(
          `目标 ${normName || input.kind} (${intPos.x},${intPos.y},${intPos.z}) 位于非自建保护区 ${zone.id}${zone.label ? `(${zone.label})` : ''} 内，可能属于他人归属物`,
        ),
        ...(input.blockName ? { blockName: input.blockName } : {}),
      };
    }

    if (input.kind === 'sign' || input.kind === 'sign_write') {
      const actionVerb = input.kind === 'sign_write' ? '修改告示牌内容' : '交互改动他人告示牌';
      return {
        ok: false,
        reason: 'protected_player_structure',
        detail: appendIgnoreDangerHint(
          `目标告示牌 (${intPos.x},${intPos.y},${intPos.z}) [${normName || 'sign'}] 非自身放置，默认禁止${actionVerb}`,
        ),
        ...(input.blockName ? { blockName: input.blockName } : {}),
      };
    }

    if (input.kind === 'structure' && isProtectedPlayerStructureName(normName)) {
      return {
        ok: false,
        reason: 'protected_player_structure',
        detail: appendIgnoreDangerHint(
          `目标方块 ${normName || '(unknown)'} (${intPos.x},${intPos.y},${intPos.z}) 属于他人建筑/功能设施且非自身放置`,
        ),
        ...(input.blockName ? { blockName: input.blockName } : {}),
      };
    }

    if (input.kind === 'container' && input.bot !== undefined && input.bot !== null) {
      const safetyBundle = this.#ensureSafetyBundle();
      if (safetyBundle !== null) {
        for (let dx = -1; dx <= 1; dx += 1) {
          for (let dy = -1; dy <= 1; dy += 1) {
            for (let dz = -1; dz <= 1; dz += 1) {
              if (dx === 0 && dy === 0 && dz === 0) continue;
              const npos: BlockPos = { x: intPos.x + dx, y: intPos.y + dy, z: intPos.z + dz };
              const nb = safetyBundle.semanticsAdapter.readAt(input.bot, npos);
              if (nb.block === null || nb.semantics.isAir) continue;
              if (this.isSelfPlacedBlock(npos, nb.semantics.name)) continue;
              if (safetyBundle.buildingClassifier.isArtificialMaterial(nb.semantics.name)) {
                return {
                  ok: false,
                  reason: 'protected_player_structure',
                  detail: appendIgnoreDangerHint(
                    `目标容器 (${intPos.x},${intPos.y},${intPos.z}) [${normName || 'container'}] 位于非自建人工建筑（邻近 ${nb.semantics.name}）旁，默认视作他人箱子/容器`,
                  ),
                  ...(input.blockName ? { blockName: input.blockName } : {}),
                };
              }
            }
          }
        }
      }
    }

    return { ok: true };
  }

  /**
   * 执行 `dig` 前的主线程多重校验：
   *   1. 非自身放置的功能容器与玩家建筑设施默认拦截 (`protected_player_structure`)；
   *   2. 注册保护区（`ProtectedZoneRegistry`）默认拦截 (`protected_zone`)；
   *   3. 目标坐标超出活动半径硬拦截 (`out_of_autonomy_radius`，不可绕过)；
   *   4. 若传入 `bot`，走完整 `DigSafetyEvaluator.checkCanDig`（物理不可挖/未加载硬拦；其余安全/归属仅在 `explicit_dig` 且 `ignoreDanger === true` 时放行）。
   */
  checkDigAllowed(input: {
    readonly position: SupervisorPos;
    readonly blockName?: string | null;
    readonly anchor: SupervisorPos | null;
    readonly bot?: McBotLike | null;
    readonly selfPosition?: SupervisorPos | null;
    readonly mode?: DigSafetyContext['mode'];
    readonly allowFragileIceBreak?: boolean;
    readonly ignoreDanger?: boolean;
  }): SupervisorGuardResult {
    const intPos: BlockPos = {
      x: Math.floor(input.position.x),
      y: Math.floor(input.position.y),
      z: Math.floor(input.position.z),
    };
    const mode = input.mode ?? 'explicit_dig';
    const explicitIgnoreDanger = mode === 'explicit_dig' && input.ignoreDanger === true;

    const radiusGuard = this.checkWithinAutonomyRadius(input.position, input.anchor);
    if (!radiusGuard.ok) {
      return radiusGuard;
    }

    const ownedForDig =
      mode === 'explicit_dig'
        ? this.isOwnDismantlableBlock(intPos, input.blockName)
        : this.isSelfPlacedBlock(intPos, input.blockName);
    if (
      !explicitIgnoreDanger &&
      !ownedForDig &&
      isProtectedPlayerStructureName(input.blockName)
    ) {
      return {
        ok: false,
        reason: 'protected_player_structure',
        detail: appendIgnoreDangerHint(
          `目标方块 ${input.blockName ?? '(unknown)'} 属于受保护玩家建筑或功能容器且非自身放置，禁止破坏`,
        ),
        ...(input.blockName ? { blockName: input.blockName } : {}),
      };
    }

    const zone = this.protectedZones.findZoneContaining(intPos);
    if (!explicitIgnoreDanger && zone !== null) {
      return {
        ok: false,
        reason: 'protected_zone',
        detail: appendIgnoreDangerHint(
          `目标 (${intPos.x},${intPos.y},${intPos.z}) 位于受保护区域 ${zone.id}${zone.label ? `(${zone.label})` : ''} 内，禁止破坏`,
        ),
        ...(input.blockName ? { blockName: input.blockName } : {}),
      };
    }

    if (input.bot !== undefined && input.bot !== null) {
      const safetyBundle = this.#ensureSafetyBundle();
      if (safetyBundle !== null) {
        const targetRead = safetyBundle.semanticsAdapter.readAt(input.bot, intPos);
        if (!explicitIgnoreDanger && targetRead.semantics.iceKind === 'fragile_ice') {
          for (const delta of SIX_NEIGHBOR_OFFSETS) {
            const npos: BlockPos = {
              x: intPos.x + delta.x,
              y: intPos.y + delta.y,
              z: intPos.z + delta.z,
            };
            const nb = safetyBundle.semanticsAdapter.readAt(input.bot, npos);
            if (
              nb.block !== null &&
              !this.isSelfPlacedBlock(npos, nb.semantics.name) &&
              safetyBundle.buildingClassifier.isFunctionalAnchor(nb.semantics.name)
            ) {
              return {
                ok: false,
                reason: 'functional_anchor',
                detail: appendIgnoreDangerHint(
                  `目标脆弱冰 (${intPos.x},${intPos.y},${intPos.z}) 紧邻功能锚点 ${nb.semantics.name}，禁止破坏`,
                ),
                ...(input.blockName ? { blockName: input.blockName } : {}),
              };
            }
          }
        }

        const evalDecision = safetyBundle.safetyEvaluator.checkCanDig(input.bot, intPos, {
          mode,
          ...(input.selfPosition !== undefined ? { selfPosition: input.selfPosition } : {}),
          isSelfPlaced: (p, name) =>
            mode === 'explicit_dig'
              ? this.isOwnDismantlableBlock(p, name)
              : this.isSelfPlacedBlock(p, name),
          ...(input.allowFragileIceBreak !== undefined
            ? { allowFragileIceBreak: input.allowFragileIceBreak }
            : {}),
          ...(explicitIgnoreDanger ? { ignoreDanger: true } : {}),
        });
        if (!evalDecision.allowed) {
          // 显式挖掘自然非冰、非人工块（如树干 oak_log）时，仅拦截自身为锚点、承托上方锚点（dy=+1）或附着墙挂件（wall_torch/ladder 等），
          // 避免地面旁侧箱子误伤邻近孤立原木/矿石。
          let permitExplicitNaturalBySideAnchor = false;
          if (
            evalDecision.reason === 'functional_anchor' &&
            mode === 'explicit_dig' &&
            targetRead.semantics.iceKind === 'none' &&
            !safetyBundle.buildingClassifier.isFunctionalAnchor(targetRead.semantics.name) &&
            !safetyBundle.buildingClassifier.isArtificialMaterial(targetRead.semantics.name)
          ) {
            let hasStructuralAnchorContact = false;
            for (const delta of SIX_NEIGHBOR_OFFSETS) {
              const npos: BlockPos = {
                x: intPos.x + delta.x,
                y: intPos.y + delta.y,
                z: intPos.z + delta.z,
              };
              const nb = safetyBundle.semanticsAdapter.readAt(input.bot, npos);
              if (
                nb.block === null ||
                this.isOwnDismantlableBlock(npos, nb.semantics.name) ||
                !safetyBundle.buildingClassifier.isFunctionalAnchor(nb.semantics.name)
              ) {
                continue;
              }
              if (delta.y === 1 || (delta.y === 0 && isWallAttachedAnchorName(nb.semantics.name))) {
                hasStructuralAnchorContact = true;
                break;
              }
            }
            permitExplicitNaturalBySideAnchor = !hasStructuralAnchorContact;
          }
          if (!permitExplicitNaturalBySideAnchor) {
            const detail = isDangerBypassableDigReason(evalDecision.reason)
              ? appendIgnoreDangerHint(evalDecision.detail)
              : evalDecision.detail;
            return {
              ok: false,
              reason: evalDecision.reason,
              detail,
              ...(input.blockName ? { blockName: input.blockName } : {}),
            };
          }
        }
      }
    }

    return { ok: true };
  }

  /** 标记原语成功推进或位移显著进展，重置防卡死看门狗计时。 */
  noteProgress(position: SupervisorPos | null): void {
    this.watchdog.noteProgress(position);
  }

  /** 在看门狗单次脱困动作完成后记录恢复后锚点，并从此刻开始计算宽限期。 */
  markRecoveryCompleted(positionAfter: SupervisorPos | null): void {
    this.watchdog.markRecoveryCompleted(positionAfter);
  }

  /** 重置/清空看门狗状态（用于模式停机、挂起或新模式启动）。 */
  resetWatchdog(position?: SupervisorPos | null): void {
    this.watchdog.reset(position);
  }

  /** 仅清零进行中的看门狗恢复标记（不重置计时，不伪造位移进度）。 */
  cancelWatchdogRecovery(): void {
    this.watchdog.cancelRecovery();
  }

  /**
   * 评估当前持续 Mode 是否陷入卡死（委托至 `ProgressWatchdog`）。
   * 支持 `isEating` / `inHighPriorityEscape` 暂停与 `isBreakingBlock` 挖矿进展监控。
   */
  evaluateWatchdog(input: {
    readonly activeModeRunning: boolean;
    readonly suspended: boolean;
    readonly position: SupervisorPos | null;
    readonly isEating?: boolean;
    readonly isBreakingBlock?: boolean;
    readonly breakProgressDelta?: number;
    readonly breakingTargetChanged?: boolean;
    readonly inHighPriorityEscape?: boolean;
  }): SupervisorWatchdogDecision {
    return this.watchdog.evaluate({
      activeModeRunning: input.activeModeRunning,
      suspended: input.suspended,
      isEating: input.isEating ?? false,
      isBreakingBlock: input.isBreakingBlock ?? false,
      ...(input.breakProgressDelta !== undefined
        ? { breakProgressDelta: input.breakProgressDelta }
        : {}),
      ...(input.breakingTargetChanged !== undefined
        ? { breakingTargetChanged: input.breakingTargetChanged }
        : {}),
      inHighPriorityEscape: input.inHighPriorityEscape ?? false,
      position: input.position,
    });
  }

  /** 记录玩家明确表示暂无食物/补给，在有限 TTL 内抑制非致命重复问询。 */
  markPlayerHasNoFood(
    speaker?: string | null,
    nowMs = this.#now(),
    ttlMs = DEFAULT_PLAYER_FOOD_REFUSAL_TTL_MS,
  ): void {
    const cleanSpeaker = typeof speaker === 'string' ? speaker.trim() : '';
    const clampedTtl = clampFiniteInt(ttlMs, DEFAULT_PLAYER_FOOD_REFUSAL_TTL_MS, 1_000, 3_600_000);
    this.#playerFoodRefusalSpeaker = cleanSpeaker !== '' ? cleanSpeaker : null;
    this.#playerFoodRefusalSetAtMs = nowMs;
    this.#playerFoodRefusalUntilMs = nowMs + clampedTtl;
  }

  /** 查询玩家缺食抑制窗口当前是否有效（过期自动清理）。 */
  isPlayerFoodRefusalActive(nowMs = this.#now()): boolean {
    if (this.#playerFoodRefusalUntilMs === -Infinity) return false;
    if (nowMs < this.#playerFoodRefusalSetAtMs || nowMs >= this.#playerFoodRefusalUntilMs) {
      this.clearPlayerFoodRefusal();
      return false;
    }
    return true;
  }

  get playerFoodRefusalSpeaker(): string | null {
    return this.isPlayerFoodRefusalActive() ? this.#playerFoodRefusalSpeaker : null;
  }

  clearPlayerFoodRefusal(): void {
    this.#playerFoodRefusalUntilMs = -Infinity;
    this.#playerFoodRefusalSetAtMs = -Infinity;
    this.#playerFoodRefusalSpeaker = null;
  }

  /** 清空低饱食与缺粮提醒及玩家拒食抑制状态（用于断线/离场/重置）。 */
  resetFoodAlertState(): void {
    this.#resetHungryNotice();
    this.#resetWithFoodHungryNotice();
    this.clearPlayerFoodRefusal();
  }

  /**
   * 感知周期内纯只读评估低饱食状态并按冷却与恶化边沿触发提醒（绝不后台自动抢手进食）：
   *   - 无安全/可用食物时：`<= 8`（`hungry`）/ `<= 6`（`cannot_sprint`）/ `<= 2`（`starving`）分级边沿触发 `no_safe_food`；
   *   - 包内持有可用食物时：`<= 6`（`cannot_sprint`）/ `<= 2`（`starving`）触发低噪 `hungry_with_food` 提醒，由角色自行决定是否进食。
   */
  evaluateHungerAlert(
    bot: SupervisorHungerBotLike | null | undefined,
    isAllowed: () => boolean = () => true,
  ): SupervisorHungerAlertOutcome {
    if (!bot || !isAllowed()) {
      return { action: 'none' };
    }
    const food = typeof bot.food === 'number' && Number.isFinite(bot.food) ? bot.food : null;
    if (food === null) {
      return { action: 'none' };
    }

    const now = this.#now();
    const match = this.#findFirstSafeFood(bot, food);

    if (!match) {
      this.#resetWithFoodHungryNotice();
      if (food > HUNGRY_ALERT_THRESHOLD) {
        this.#resetHungryNotice();
        this.clearPlayerFoodRefusal();
        return { action: 'none' };
      }
      const { level, tier } = resolveHungryAlertTier(food);
      if (level === 0 || tier === null) {
        return { action: 'none' };
      }
      if (level < this.#lastHungryNoticeLevel) {
        this.#lastHungryNoticeLevel = level;
      }
      const worsened = level > this.#lastHungryNoticeLevel;
      const cooldownElapsed = now - this.#lastHungryNoticeAtMs >= this.#noSafeFoodCooldownMs;
      if (worsened || cooldownElapsed) {
        this.#lastHungryNoticeLevel = level;
        this.#lastHungryNoticeAtMs = now;
        return { action: 'no_safe_food', food, tier };
      }
      return { action: 'none' };
    }

    this.#resetHungryNotice();
    this.clearPlayerFoodRefusal();

    if (food > HUNGRY_CANNOT_SPRINT_THRESHOLD) {
      this.#resetWithFoodHungryNotice();
      return { action: 'none' };
    }

    const { level, tier } = resolveHungryAlertTier(food);
    if (tier !== 'cannot_sprint' && tier !== 'starving') {
      return { action: 'none' };
    }
    if (level < this.#lastWithFoodNoticeLevel) {
      this.#lastWithFoodNoticeLevel = level;
    }
    const worsened = level > this.#lastWithFoodNoticeLevel;
    const cooldownElapsed = now - this.#lastWithFoodNoticeAtMs >= this.#noSafeFoodCooldownMs;
    if (worsened || cooldownElapsed) {
      this.#lastWithFoodNoticeLevel = level;
      this.#lastWithFoodNoticeAtMs = now;
      return { action: 'hungry_with_food', food, tier, itemName: match.name };
    }
    return { action: 'none' };
  }

  #resetHungryNotice(): void {
    this.#lastHungryNoticeLevel = 0;
    this.#lastHungryNoticeAtMs = -Infinity;
  }

  #resetWithFoodHungryNotice(): void {
    this.#lastWithFoodNoticeLevel = 0;
    this.#lastWithFoodNoticeAtMs = -Infinity;
  }

  #findFirstSafeFood(
    bot: SupervisorHungerBotLike,
    food?: number,
  ): { readonly name: string; readonly item: unknown } | null {
    const items = typeof bot.inventory?.items === 'function' ? bot.inventory.items() : undefined;
    const findInList = (
      candidates: readonly string[],
    ): { readonly name: string; readonly item: unknown } | null => {
      if (items && items.length > 0) {
        for (const name of candidates) {
          const found = items.find((it) => it && it.name === name && (it.count ?? 1) > 0);
          if (found) {
            const resolved =
              typeof bot.itemByName === 'function' ? (bot.itemByName(name) ?? found) : found;
            return { name, item: resolved };
          }
        }
      }
      if (typeof bot.itemByName === 'function') {
        for (const name of candidates) {
          const resolved = bot.itemByName(name);
          if (resolved) {
            return { name, item: resolved };
          }
        }
      }
      return null;
    };

    const safeMatch = findInList(SAFE_AUTO_EAT_EXTENDED);
    if (safeMatch !== null) return safeMatch;
    if (food !== undefined && food <= 6) {
      const rawMatch = findInList(RAW_EDIBLE_FOODS);
      if (rawMatch !== null) return rawMatch;
    }
    if (food !== undefined && food <= 2) {
      const emergencyMatch = findInList(EMERGENCY_EDIBLE_FOODS);
      if (emergencyMatch !== null) return emergencyMatch;
    }
    return null;
  }
}
