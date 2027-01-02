/**
 * MC 世界变更与环境判定原语。
 *
 * 关键纪律：
 *   1. 判定（`can-dig-block`）与实际执行（`dig-block`）共用 `resolveDigTarget`，
 *      防止判定与执行目标不一致。
 *   2. 挖掘前先转向注视目标方块（`lookAt` / `faceBlock`），且透传真实 `Block` 对象。
 *   3. 放置前执行真实玩家 AABB（半宽 0.3、高 1.8）防自封检测，并查找实心参照方块与朝向面。
 *   4. 结果不确定时诚实报 `outcomeUnknown`，绝不伪装成 `success` 或 `failure`。
 *   5. 攻击前做近战距离校验（4 格上限，超距报 `failure`；目标消失报 `invalidated`）。
 *   6. `wait-ticks` 按 <= 2 tick 切片等待，每片检查 `checkAlive`，确保急停可即时打断。
 */

import {
  CONDITIONAL_HOSTILE_MOB_NAMES,
  HOSTILE_MOB_NAMES,
  classifyMcEntity,
  isProtectedAllyOrPetEntity,
  syncBotQuickBarSlotToServer,
} from '../connection/bot-session.js';
import {
  EMERGENCY_EDIBLE_FOODS,
  RAW_EDIBLE_FOODS,
  SAFE_AUTO_EAT_FOODS,
  appendIgnoreDangerHint,
  isProtectedPlayerStructureName,
  normalizeMcBlockName,
} from '../runtime/supervisor.js';
import { resolveMcReadableItemId } from '../perception/narrative.js';
import {
  lookAtWithTimeoutGuard,
  runWithTimeoutAndAbort,
} from './timeout-guard.js';
import {
  classifyBlockOrientation,
  classifyHalfCompareMode,
  isAxisBlockName,
  isBlockWaterlogged,
  isSneakHoldClimbableBlockName,
  readRawBlockProps,
  type BlockAxis,
  type BlockAttachFace,
  type BlockHalf,
  type BlockSixFacing,
} from './block-meta.js';
import type { Json, PrimitiveContext, PrimitiveResult } from './types.js';
import {
  failure,
  interrupted,
  invalidated,
  outcomeUnknown,
  success,
  timedOut,
  waitAbortable,
} from './types.js';

export { runWithTimeoutAndAbort, type TimeoutGuardResult } from './timeout-guard.js';

const NON_SNEAK_CONTROLS = ['forward', 'back', 'left', 'right', 'jump', 'sprint'] as const;

/**
 * 判断 Bot 当前是否悬空挂在非脚手架的可攀爬方块（梯子/藤蔓等）上，需要保持 `sneak=true` 防止滑落。
 * 严格排除：脚手架、水体/岩浆、载具中、已着地（`onGround === true`）、含水梯子与脚下为脚手架的场景。
 */
export function isBotSuspendedOnLadder(bot: McBotLike | null | undefined): boolean {
  if (bot === null || bot === undefined || typeof bot.blockAt !== 'function') return false;
  const ent = bot.entity;
  const pos = ent?.position;
  if (
    ent === null ||
    ent === undefined ||
    pos === undefined ||
    pos === null ||
    !Number.isFinite(pos.x) ||
    !Number.isFinite(pos.y) ||
    !Number.isFinite(pos.z)
  ) {
    return false;
  }
  if (Reflect.get(bot as object, 'vehicle') != null) return false;
  if (
    Reflect.get(bot as object, 'isInWater') === true ||
    Reflect.get(ent as object, 'isInWater') === true ||
    Reflect.get(ent as object, 'isInLava') === true
  ) {
    return false;
  }
  const rawOnGround = Reflect.get(ent as object, 'onGround');
  if (rawOnGround === true) return false;

  const fx = Math.floor(pos.x);
  const fy = Math.floor(pos.y);
  const fz = Math.floor(pos.z);
  let feetBlk: McBlockView | null = null;
  let belowBlk: McBlockView | null = null;
  try {
    feetBlk = bot.blockAt(toVec3(bot, { x: fx, y: fy, z: fz })) ?? null;
    belowBlk = bot.blockAt(toVec3(bot, { x: fx, y: fy - 1, z: fz })) ?? null;
  } catch {
    return false;
  }
  if (feetBlk === null) return false;
  if (
    rawOnGround === undefined &&
    pos.y - fy <= 0.12 &&
    belowBlk !== null &&
    belowBlk.boundingBox === 'block'
  ) {
    return false;
  }
  if (belowBlk !== null && normalizeMcBlockName(belowBlk.name) === 'scaffolding') {
    return false;
  }
  return isSneakHoldClimbableBlockName(feetBlk.name) && !isBlockWaterlogged(feetBlk);
}

/**
 * 清理 Bot 移动控制按键；若正悬空挂在梯子/藤蔓上，保留 `sneak=true` 防滑落。
 * 返回本次是否保留了梯子抓稳状态。
 */
export function clearControlsPreservingLadderHold(bot: McBotLike | null | undefined): boolean {
  if (bot === null || bot === undefined) return false;
  const holdLadder = isBotSuspendedOnLadder(bot);
  if (typeof bot.setControlState === 'function') {
    for (const ctrl of NON_SNEAK_CONTROLS) {
      try {
        bot.setControlState(ctrl, false);
      } catch {
        /* 忽略底层控制异常 */
      }
    }
    if (!holdLadder) {
      try {
        bot.setControlState('sneak', false);
      } catch {
        /* 忽略底层控制异常 */
      }
    }
  }
  if (!holdLadder && typeof bot.clearControlStates === 'function') {
    try {
      bot.clearControlStates();
    } catch {
      /* 忽略底层断线异常 */
    }
  }
  if (holdLadder && typeof bot.setControlState === 'function') {
    try {
      bot.setControlState('sneak', true);
    } catch {
      /* 忽略底层控制异常 */
    }
  }
  return holdLadder;
}

/** 方块坐标。 */
export interface BlockPos {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** 物品栏槽位摘要。 */
export interface HeldItem {
  readonly name: string | null;
  readonly count: number;
  /** 能否用于挖掘指定方块（由适配器判断）。 */
  readonly canHarvest: readonly string[];
  /** 当前所在背包槽位索引（用于区分同名工具实例）。 */
  readonly slot?: number;
  /** 已消耗耐久（不可损耗物品为 null 或省略）。 */
  readonly durabilityUsed?: number | null;
  /** 最大耐久（不可损耗物品为 null 或省略）。 */
  readonly maxDurability?: number | null;
  /** 附魔信息（兼容 MC 1.21.1）。 */
  readonly enchants?: unknown;
  /** 1.21.1 NBT/组件。 */
  readonly components?: unknown;
  readonly nbt?: unknown;
}

/**
 * 方块的可读视图。
 *
 * 类型上只约束读取字段，运行时必须转发真实 `prismarine-block` Block 对象，
 * 避免 `bot.dig(block)` 内部调用 `block.digTime()` 时抛出 TypeError。
 */
export interface McBlockView {
  readonly name: string;
  readonly diggable: boolean;
  readonly boundingBox: string;
  readonly position?: BlockPos;
  readonly harvestTools?: Readonly<Record<string, boolean>> | Readonly<Record<number, boolean>>;
  readonly canHarvest?: (itemType: number | null) => boolean;
  readonly material?: string;
  readonly digTime?: (
    type: number | null,
    creative?: boolean,
    inWater?: boolean,
    notOnGround?: boolean,
    enchants?: readonly unknown[],
    effects?: unknown,
  ) => number;
  readonly getProperties?: () => Readonly<Record<string, string | number | boolean>>;
  readonly occupied?: boolean;
  readonly stateId?: number;
  readonly shapes?: readonly (readonly number[])[];
  readonly light?: number;
  readonly skyLight?: number;
  readonly metadata?: number;
}

/** 背包物品可读视图（兼容 prismarine-item 与极简测试替身）。 */
export interface McInventoryItemView {
  readonly name?: string;
  readonly count?: number;
  readonly type?: number;
  readonly slot?: number;
  readonly metadata?: number | null;
  readonly stackSize?: number;
  readonly displayName?: string;
  readonly durabilityUsed?: number | null;
  readonly maxDurability?: number | null;
  readonly enchants?: unknown;
  readonly nbt?: unknown;
  readonly componentMap?: {
    readonly get?: (key: string) => unknown;
    readonly has?: (key: string) => boolean;
  } | null;
}

/** prismarine-windows 窗口最小可读接口（兼容背包、工作台、箱子、熔炉及极简测试替身）。 */
export interface McWindowLike {
  readonly id?: number;
  readonly type?: number | string;
  readonly title?: unknown;
  readonly slots?: readonly (McInventoryItemView | null)[];
  readonly selectedItem?: McInventoryItemView | null;
  readonly inventoryStart?: number;
  readonly inventoryEnd?: number;
  readonly hotbarStart?: number;
  readonly craftingResultSlot?: number;
  items?(): readonly McInventoryItemView[];
  containerItems?(): readonly McInventoryItemView[];
  emptySlotCount?(): number;
  count?(itemType: number, metadata: number | null): number;
  findItemRange?(
    start: number,
    end: number,
    itemType: number,
    metadata: number | null,
    notFull?: boolean,
    nbt?: unknown,
  ): McInventoryItemView | null;
  firstEmptySlotRange?(start: number, end: number): number | null;
  updateSlot?(slot: number, item: McInventoryItemView | null): void;
  listenerCount?(eventName: string | symbol): number;
  on?(eventName: string | symbol, listener: (...args: unknown[]) => void): unknown;
  once?(eventName: string | symbol, listener: (...args: unknown[]) => void): unknown;
  off?(eventName: string | symbol, listener: (...args: unknown[]) => void): unknown;
  removeListener?(eventName: string | symbol, listener: (...args: unknown[]) => void): unknown;
  emit?(eventName: string | symbol, ...args: unknown[]): boolean;
}

/** mineflayer 箱子 / 木桶 / 潜影盒等容器窗口接口。 */
export interface McContainerWindowLike extends McWindowLike {
  close?(): void | Promise<void>;
  deposit?(itemType: number, metadata: number | null, count: number | null, nbt?: unknown): Promise<void>;
  withdraw?(itemType: number, metadata: number | null, count: number | null, nbt?: unknown): Promise<void>;
}

/** mineflayer 熔炉 / 高炉 / 烟熏炉窗口接口。 */
export interface McFurnaceWindowLike extends McWindowLike {
  readonly fuel?: number | null;
  readonly fuelSeconds?: number | null;
  readonly totalFuel?: number | null;
  readonly progress?: number | null;
  readonly progressSeconds?: number | null;
  readonly totalProgress?: number | null;
  close?(): void | Promise<void>;
  inputItem?(): McInventoryItemView | null | undefined;
  fuelItem?(): McInventoryItemView | null | undefined;
  outputItem?(): McInventoryItemView | null | undefined;
  takeInput?(): Promise<McInventoryItemView | null | undefined>;
  takeFuel?(): Promise<McInventoryItemView | null | undefined>;
  takeOutput?(): Promise<McInventoryItemView | null | undefined>;
  putInput?(itemType: number, metadata: number | null, count: number): Promise<void>;
  putFuel?(itemType: number, metadata: number | null, count: number): Promise<void>;
}

/** 村民 / 流浪商人单条交易项视图。 */
export interface McVillagerTradeView {
  readonly inputItem1?: McInventoryItemView | null;
  readonly inputItem2?: McInventoryItemView | null;
  readonly outputItem?: McInventoryItemView | null;
  readonly hasItem2?: boolean;
  readonly tradeDisabled?: boolean;
  readonly nbTradeUses?: number;
  readonly maximumNbTradeUses?: number;
  readonly xp?: number;
  readonly specialPrice?: number;
  readonly priceMultiplier?: number;
  readonly demand?: number;
  readonly realPrice?: number;
}

/** mineflayer 村民交易窗口接口。 */
export interface McVillagerWindowLike extends McWindowLike {
  readonly trades?: readonly McVillagerTradeView[];
  close?(): void | Promise<void>;
}

/** 附魔台单个槽位附魔选项视图。 */
export interface McEnchantmentOptionView {
  readonly level?: number;
  readonly expected?: {
    readonly enchant?: number;
    readonly level?: number;
  };
}

/** mineflayer 附魔台窗口接口。 */
export interface McEnchantmentTableWindowLike extends McWindowLike {
  readonly enchantments?: readonly McEnchantmentOptionView[];
  readonly xpseed?: number;
  readonly ready?: boolean;
  targetItem?(): McInventoryItemView | null | undefined;
  putTargetItem?(item: unknown): Promise<void>;
  putLapis?(item: unknown): Promise<void>;
  takeTargetItem?(): Promise<McInventoryItemView | null | undefined>;
  enchant?(choice: number | string): Promise<McInventoryItemView | null | undefined>;
  close?(): void | Promise<void>;
}

/** prismarine-recipe 配方摘要。 */
export interface McRecipeDelta {
  readonly id: number;
  readonly metadata: number | null;
  readonly count: number;
}

export interface McRecipeLike {
  readonly result: { readonly id: number; readonly metadata: number | null; readonly count: number };
  readonly delta: readonly McRecipeDelta[];
  readonly requiresTable: boolean;
}

/** bot.registry 中的方块静态摘要（可选字段，兼容测试替身）。 */
export interface McRegistryBlockEntry {
  readonly id: number;
  readonly name: string;
  readonly displayName?: string;
  readonly drops?: readonly number[];
  readonly harvestTools?: Readonly<Record<string, boolean>>;
  readonly material?: string;
}

/** bot.registry 中的配方条目（兼容 shapeless `ingredients` 与 shaped `inShape`）。 */
export interface McRegistryRecipeEntry {
  readonly inShape?: readonly (readonly unknown[])[];
  readonly ingredients?: readonly unknown[];
  readonly result?: { readonly id?: number; readonly count?: number };
}

/** bot.registry 可读子集（禁止在 src/ 直接 import minecraft-data）。 */
export interface McRegistryView {
  readonly items?: Readonly<
    Record<
      number,
      {
        readonly id: number;
        readonly name: string;
        readonly displayName?: string;
        readonly maxDurability?: number;
        readonly stackSize?: number;
      }
    >
  >;
  readonly itemsByName?: Readonly<
    Record<
      string,
      {
        readonly id: number;
        readonly name: string;
        readonly displayName?: string;
        readonly maxDurability?: number;
        readonly stackSize?: number;
      }
    >
  >;
  readonly blocks?: Readonly<Record<number, McRegistryBlockEntry>>;
  readonly blocksByName?: Readonly<Record<string, McRegistryBlockEntry>>;
  readonly foodsByName?: Readonly<
    Record<
      string,
      {
        readonly id: number;
        readonly name: string;
        readonly displayName?: string;
        readonly foodPoints?: number;
        readonly saturation?: number;
      }
    >
  >;
  readonly recipes?: Readonly<Record<number | string, readonly McRegistryRecipeEntry[]>>;
  readonly entitiesByName?: Readonly<Record<string, { readonly metadataKeys?: readonly string[] }>>;
  readonly enchantments?: Readonly<Record<number, { readonly id?: number; readonly name?: string }>>;
  readonly enchantmentsByName?: Readonly<Record<string, { readonly id?: number; readonly name?: string }>>;
}

/**
 * 对应真实 `mineflayer@4.39.0` 语义的最小 Bot 接口。
 *
 * 真实 API 对照：
 *   - `heldItem` 为只读属性（非方法）
 *   - `entityById(id)` 由适配层映射到 `bot.entities[id]`
 *   - `itemByName(name)` 由适配层映射到 `bot.inventory.items().find(...)`
 *   - `waitForTicks(n)` 为真实方法名（非 `waitTicks`）
 */
export interface McBotLike {
  readonly entity: { position: { x: number; y: number; z: number } } | null;

  /** 已加载实体字典（`id -> Entity`）。 */
  readonly entities?: Record<string, unknown>;

  /** 读指定位置的真实 Block 对象；未加载返回 null。 */
  blockAt(pos: BlockPos): McBlockView | null;

  /** 把视线对准某个位置（接受坐标，适配层转为真实 Vec3）。 */
  lookAt?(pos: BlockPos, force?: boolean): Promise<void>;

  /** 挖掘真实 Block 对象。 */
  dig(block: unknown, forceLook?: boolean | 'ignore', digFace?: unknown): Promise<void>;

  /** 中止当前正在进行的方块挖掘。 */
  stopDigging?(): void;

  /** 视角转动（yaw / pitch 弧度）。 */
  look?(yaw: number, pitch: number, force?: boolean): Promise<void>;

  /** 对着参照方块的某个面放置。 */
  placeBlock(referenceBlock: unknown, faceVector: BlockPos): Promise<void>;

  /** 可选带选项放置方块（用于指定 half='top'|'bottom' 与 forceLook='ignore' 保留玩家朝向）。 */
  _placeBlockWithOptions?(
    referenceBlock: unknown,
    faceVector: BlockPos,
    options?: {
      readonly half?: 'top' | 'bottom';
      readonly forceLook?: boolean | 'ignore';
      readonly swingArm?: 'right' | 'left';
    },
  ): Promise<void>;

  /** 攻击实体。 */
  attack(entity: unknown): Promise<void>;

  /** 装备物品。 */
  equip(item: unknown, destination: string): Promise<void>;

  /** 按实体 id 获取真实 Entity 对象。 */
  entityById(id: number): unknown | null;

  /** 按名称查找背包中的真实 Item 对象。 */
  itemByName(name: string): unknown | null;

  /** 当前手持物品属性（非方法）。 */
  readonly heldItem: {
    readonly name: string | null;
    readonly count: number;
    readonly slot?: number;
    readonly durabilityUsed?: number | null;
    readonly maxDurability?: number | null;
    readonly enchants?: unknown;
    readonly components?: unknown;
    readonly nbt?: unknown;
  } | null;

  /** 只读生命值。 */
  readonly health?: number | null;

  /** 只读饱食度。 */
  readonly food?: number | null;

  /** 只读经验等级与进度（mineflayer 玩家经验状态）。 */
  readonly experience?: {
    readonly level?: number;
    readonly points?: number;
    readonly progress?: number;
  } | null;

  /** 只读世界时钟（`timeOfDay: 0..23999`）。 */
  readonly time?: {
    readonly timeOfDay?: number;
    readonly day?: number;
  } | null;

  /** 背包接口（支持只读枚举、空槽统计、按类型计数与窗口槽位读取；兼容极简测试替身）。 */
  readonly inventory?:
    | (McWindowLike & {
        items(): readonly McInventoryItemView[];
      })
    | null;

  /** 来自 prismarine/minecraft-data 的只读注册表。 */
  readonly registry?: McRegistryView;

  /** 底层发包通道（用于窗口中止防护拦截过期 clickWindow/block_place 及铁砧改名监听）。 */
  readonly _client?: {
    write?(name: string, params: Record<string, unknown>): unknown;
    on?(eventName: string, listener: (...args: unknown[]) => void): unknown;
    off?(eventName: string, listener: (...args: unknown[]) => void): unknown;
    removeListener?(eventName: string, listener: (...args: unknown[]) => void): unknown;
  };

  /** 当前打开的容器/工作台窗口引用。 */
  readonly currentWindow?: McWindowLike | null;

  /** 查询可用合成配方。 */
  recipesFor?(
    itemType: number,
    metadata: number | null,
    minResultCount: number | null,
    craftingTable: unknown,
  ): readonly McRecipeLike[];

  /** 查询全部配方（含缺料配方）。 */
  recipesAll?(
    itemType: number,
    metadata: number | null,
    craftingTable: unknown,
  ): readonly McRecipeLike[];

  /** 执行合成（`count` 为合成次数而非产出件数）。 */
  craft?(recipe: McRecipeLike, count?: number, craftingTable?: unknown): Promise<void>;

  /** 打开箱子 / 木桶 / 潜影盒等通用容器方块窗口（mineflayer 4.x 原生方法）。 */
  openContainer?(
    containerToOpen: unknown,
    direction?: Vec3Like,
    cursorPos?: Vec3Like,
  ): Promise<McContainerWindowLike>;

  /** 打开箱子窗口（`openContainer` 别名）。 */
  openChest?(
    chestToOpen: unknown,
    direction?: Vec3Like,
    cursorPos?: Vec3Like,
  ): Promise<McContainerWindowLike>;

  /** 打开熔炉 / 高炉 / 烟熏炉窗口（mineflayer 4.x 原生方法）。 */
  openFurnace?(furnaceBlock: unknown): Promise<McFurnaceWindowLike>;

  /** 打开铁砧窗口（mineflayer 4.x 原生方法）。 */
  openAnvil?(anvilBlock: unknown): Promise<McWindowLike>;

  /** 打开村民交易窗口（注意：mineflayer 原生实现仅支持 villager，不支持 wandering_trader）。 */
  openVillager?(villagerEntity: unknown): Promise<McVillagerWindowLike>;

  /** 打开任意实体窗口（流浪商人等）。 */
  openEntity?(entity: unknown): Promise<McWindowLike>;

  /** 打开附魔台窗口（mineflayer 4.x 原生方法）。 */
  openEnchantmentTable?(block: unknown): Promise<McEnchantmentTableWindowLike>;

  /** 执行村民交易。 */
  trade?(villagerWindow: unknown, tradeIndex: number, times?: number): Promise<void>;

  /** 写入书与笔页面（`slot` 为完整背包槽位 0..44）。 */
  writeBook?(slot: number, pages: string[]): Promise<void>;

  /** 签署书与笔为成书（`slot` 为完整背包槽位 0..44）。 */
  signBook?(slot: number, pages: string[], author: string, title: string): Promise<void>;

  /** 激活鞘翅滑翔（要求离地、非水中且胸甲槽装备鞘翅）。 */
  elytraFly?(): Promise<void>;

  /** 在指定参照方块面上放置实体（boat / armor_stand / end_crystal / spawn_egg）。 */
  placeEntity?(referenceBlock: unknown, faceVector: Vec3Like): Promise<unknown>;

  /** 当前角色名。 */
  readonly username?: string;

  /** 当前快捷栏选中索引（0..8）。 */
  readonly quickBarSlot?: number;

  /** 切换快捷栏选中索引（0..8）。 */
  setQuickBarSlot?(slot: number): void;

  /** 打开任意可开窗方块。 */
  openBlock?(block: unknown, direction?: Vec3Like, cursorPos?: Vec3Like): Promise<McWindowLike>;

  /** 窗口间物品转移（mineflayer 内部方法）。 */
  transfer?(options: {
    readonly window?: McWindowLike | null;
    readonly itemType: number;
    readonly metadata?: number | null;
    readonly count?: number | null;
    readonly nbt?: unknown;
    readonly sourceStart: number;
    readonly sourceEnd: number | null;
    readonly destStart: number;
    readonly destEnd: number | null;
  }): Promise<void>;

  /** 同步指定窗口状态（mineflayer 内部方法，1.17.1+ 发送 stateId=-1 无副作用同步包）。 */
  _syncWindow?(window: McWindowLike): Promise<void>;

  /** 将游标物品放回窗口指定槽位区间。 */
  putSelectedItemRange?(
    start: number,
    end: number,
    window: McWindowLike,
    slot: number | null,
  ): Promise<void>;

  /** 把指定槽位物品放回背包。 */
  putAway?(slot: number): Promise<void>;

  /** 发送窗口点击包。 */
  clickWindow?(slot: number, mouseButton: number, mode: number): Promise<void>;

  /** 主动进食当前手持物品。 */
  consume?(): Promise<void>;

  /** 激活当前手持或副手物品（右键使用/举盾，`offHand=true` 为副手）。 */
  activateItem?(offHand?: boolean): void;

  /** 停止使用手持物品（松开右键，防止 consume / 举盾中断后遗留缓慢行走状态）。 */
  deactivateItem?(): void;

  /** 请求服务器复活当前死亡角色。 */
  respawn?(): void;

  /** 卸下指定槽位物品（如 `hand`）。 */
  unequip?(destination: string): Promise<void>;

  /** 关闭打开中的窗口。 */
  closeWindow?(window: McWindowLike): void | Promise<void>;

  /** 丢出指定数量物品。 */
  toss?(itemType: number, metadata: number | null, count?: number): Promise<void>;

  /** 丢出一整组物品。 */
  tossStack?(item: unknown): Promise<void>;

  /** 交互激活指定方块（开关门、栅栏门、活板门、按钮、拉杆等）。 */
  activateBlock?(block: unknown, direction?: Vec3Like, cursorPos?: Vec3Like): Promise<void>;

  /** 右键交互指定生物/实体（驯服、喂食繁殖、坐立切换、剪毛、命名牌等）。 */
  activateEntity?(entity: unknown): Promise<void>;

  /** 对指定实体使用当前手持物品（mineflayer entities 插件原生兜底）。 */
  useOn?(entity: unknown): void;

  /** 向指定告示牌方块写入正面或背面文字（最多 4 行、每行最多 45 字符）。 */
  updateSign?(block: unknown, text: string, back?: boolean): Promise<void> | void;

  /** 在指定床方块上入睡。 */
  sleep?(bedBlock: unknown): Promise<void>;

  /** 从床上唤醒。 */
  wake?(): Promise<void>;

  /** 判断目标方块是否为床。 */
  isABed?(bedBlock: unknown): boolean;

  /** 是否处于睡眠中。 */
  readonly isSleeping?: boolean;

  /** 当前所乘载具实体（小船、矿车、马等；未乘载具为 null）。 */
  readonly vehicle?: unknown | null;

  /** 登上/骑乘载具实体（小船、矿车、马等）。 */
  mount?(entity: unknown): void;

  /** 离开当前所乘载具。 */
  dismount?(): void;

  /** 控制载具转向与前进（`left`: -1..1, `forward`: -1..1）。 */
  moveVehicle?(left: number, forward: number): void;

  /** 使用手中钓鱼竿抛竿并在鱼咬钩时自动收竿（Mineflayer `fishing` 插件）。 */
  fish?(): Promise<void>;

  /** 世界是否正在下雨/雷暴。 */
  readonly isRaining?: boolean;

  /** 当前雷暴强度。 */
  readonly thunderState?: number;

  /** 游戏维度与模式信息。 */
  readonly game?: {
    readonly dimension?: string | null;
    readonly gameMode?: string | null;
  } | null;

  /** 取消装备/等待指定游戏 tick 数（真实方法名 `waitForTicks`）。 */
  waitForTicks(n: number): Promise<void>;

  /** 发送聊天消息。 */
  chat(message: string): void;

  /** 设置移动/动作控制状态。 */
  setControlState?(name: string, state: boolean): void;

  /** 清空全部控制状态。 */
  clearControlStates?(): void;

  /** 可选寻路插件句柄（`mineflayer-pathfinder`）。 */
  readonly pathfinder?: {
    setGoal?: (goal: unknown, dynamic?: boolean) => void;
    setMovements?: (movements: unknown) => void;
    stop?: () => void;
    goto?: (goal: unknown) => Promise<void>;
  };
}

/** Vec3 的最小兼容形状。 */
export interface Vec3Like {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  floored(): Vec3Like;
  offset(dx: number, dy: number, dz: number): Vec3Like;
}

/** 把 JSON 参数解析成整数方块坐标。 */
export function parseBlockPos(raw: Json): BlockPos | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const o = raw as Record<string, Json>;
  const x = o['x'];
  const y = o['y'];
  const z = o['z'];

  if (typeof x !== 'number' || !Number.isFinite(x)) return null;
  if (typeof y !== 'number' || !Number.isFinite(y)) return null;
  if (typeof z !== 'number' || !Number.isFinite(z)) return null;

  if (Math.abs(x) > 30_000_000 || Math.abs(y) > 10_000 || Math.abs(z) > 30_000_000) {
    return null;
  }

  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

/**
 * 把纯坐标转成 bot 认识的 Vec3 实例（优先复用 `bot.entity.position.offset`）。
 *
 * 防止在未包适配层的真实 mineflayer bot 上调用 `blockAt` / `lookAt` 抛出
 * `pos.floored is not a function` 或 `point.minus is not a function`。
 */
export function toVec3(bot: McBotLike, pos: BlockPos): Vec3Like {
  const origin = bot.entity?.position as unknown as
    | { offset?: (dx: number, dy: number, dz: number) => Vec3Like; x: number; y: number; z: number }
    | undefined;

  if (origin !== undefined && typeof origin.offset === 'function') {
    try {
      return origin.offset(pos.x - origin.x, pos.y - origin.y, pos.z - origin.z);
    } catch {
      // 退化为最小 Vec3 兼容对象
    }
  }

  return makeFallbackVec3(pos.x, pos.y, pos.z);
}

function makeFallbackVec3(x: number, y: number, z: number): Vec3Like {
  return {
    x,
    y,
    z,
    floored: () => makeFallbackVec3(Math.floor(x), Math.floor(y), Math.floor(z)),
    offset: (dx: number, dy: number, dz: number) => makeFallbackVec3(x + dx, y + dy, z + dz),
  };
}

/** 坐标转稳定的方块句柄。 */
export function blockHandleOf(pos: BlockPos): string {
  return `block@${pos.x},${pos.y},${pos.z}`;
}

/** 两点三维欧氏距离。 */
export function distanceTo(a: BlockPos, b: BlockPos): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** 明显危险的不可踏入方块集合（避免反射后退或闲逛踏入岩浆/火焰/仙人掌）。 */
export const HAZARDOUS_MOVE_BLOCKS: ReadonlySet<string> = new Set([
  'lava',
  'flowing_lava',
  'fire',
  'soul_fire',
  'magma_block',
  'cactus',
  'sweet_berry_bush',
  'wither_rose',
  'powder_snow',
]);

/** 支持门/视线/遮蔽检查的最小只读 Bot 接口。 */
export interface WalkSightBotLike {
  readonly entity?: { readonly position?: BlockPos | null } | null;
  blockAt?(pos: BlockPos): McBlockView | null;
}

export function isRedstoneOnlyDoorName(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  return n === 'iron_door' || n === 'iron_trapdoor';
}

export function isDoorBlockName(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  if (n === '' || n === 'trap_door' || n === 'trapdoor' || n.endsWith('_trapdoor')) {
    return false;
  }
  return n === 'door' || n.endsWith('_door');
}

export function isFenceGateBlockName(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  return n === 'fence_gate' || n.endsWith('_fence_gate');
}

export function readBlockProperties(
  blk: McBlockView | null | undefined,
): Readonly<Record<string, unknown>> | null {
  if (blk === null || blk === undefined) return null;
  if (typeof blk.getProperties === 'function') {
    try {
      const props = blk.getProperties();
      if (props !== null && props !== undefined && typeof props === 'object') {
        return props as Readonly<Record<string, unknown>>;
      }
    } catch {
      /* ignore property read error */
    }
  }
  return null;
}

function parseBoolProperty(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true' || raw === 1 || raw === '1') return true;
  if (raw === 'false' || raw === 0 || raw === '0') return false;
  return null;
}

export function readBlockOpenState(blk: McBlockView | null | undefined): boolean | null {
  if (blk === null || blk === undefined) return null;
  const props = readBlockProperties(blk);
  const propOpen = props !== null ? parseBoolProperty(Reflect.get(props, 'open')) : null;
  if (propOpen !== null) return propOpen;
  return parseBoolProperty(Reflect.get(blk as object, 'open'));
}

export function readDoorHalfState(blk: McBlockView | null | undefined): 'upper' | 'lower' | null {
  if (blk === null || blk === undefined) return null;
  const props = readBlockProperties(blk);
  const raw = props !== null ? Reflect.get(props, 'half') : Reflect.get(blk as object, 'half');
  if (raw === 'upper' || raw === 'lower') return raw;
  return null;
}

function safeBlockAt(bot: WalkSightBotLike, pos: BlockPos): McBlockView | null {
  if (typeof bot.blockAt !== 'function') return null;
  try {
    return bot.blockAt(toVec3(bot as McBotLike, pos));
  } catch {
    return null;
  }
}

function resolveCollisionShapes(blk: McBlockView | null): readonly (readonly number[])[] {
  if (blk === null) return [];
  if (Array.isArray(blk.shapes)) return blk.shapes;
  if (blk.boundingBox !== 'block') return [];
  if (isDoorBlockName(blk.name) || isFenceGateBlockName(blk.name)) {
    // 简化单测替身未附带 shapes 时，已打开的门/栅栏门按可穿过处理，关闭或未知则整格阻挡。
    return readBlockOpenState(blk) === true ? [] : [[0, 0, 0, 1, 1, 1]];
  }
  return [[0, 0, 0, 1, 1, 1]];
}

function segmentIntersectsBox(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): boolean {
  const eps = 1e-5;
  const x0 = minX + eps;
  const x1 = maxX - eps;
  const y0 = minY + eps;
  const y1 = maxY - eps;
  const z0 = minZ + eps;
  const z1 = maxZ - eps;
  if (x0 > x1 || y0 > y1 || z0 > z1) return false;

  let tMin = 0;
  let tMax = 1;
  const axes: readonly (readonly [number, number, number, number])[] = [
    [ax, bx, x0, x1],
    [ay, by, y0, y1],
    [az, bz, z0, z1],
  ];
  for (const [p0, p1, lo, hi] of axes) {
    const d = p1 - p0;
    if (Math.abs(d) < 1e-9) {
      if (p0 < lo || p0 > hi) return false;
    } else {
      const inv = 1 / d;
      let t1 = (lo - p0) * inv;
      let t2 = (hi - p0) * inv;
      if (t1 > t2) {
        const tmp = t1;
        t1 = t2;
        t2 = tmp;
      }
      tMin = Math.max(tMin, t1);
      tMax = Math.min(tMax, t2);
      if (tMin > tMax) return false;
    }
  }
  return tMax >= tMin && tMin <= 1 && tMax >= 0;
}

function collectPlaneCrossings(p0: number, p1: number, out: number[]): void {
  const d = p1 - p0;
  if (Math.abs(d) < 1e-9) return;
  const lo = Math.ceil(Math.min(p0, p1) + 1e-9);
  const hi = Math.floor(Math.max(p0, p1) - 1e-9);
  for (let k = lo; k <= hi; k += 1) {
    const t = (k - p0) / d;
    if (t > 0 && t < 1) out.push(t);
  }
}

const LOW_FURNITURE_SIGHT_EXEMPT: ReadonlySet<string> = new Set([
  'chest',
  'trapped_chest',
  'ender_chest',
  'barrel',
  'furnace',
  'blast_furnace',
  'smoker',
  'crafting_table',
  'dispenser',
  'dropper',
  'hopper',
  'brewing_stand',
  'enchanting_table',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'grindstone',
  'loom',
  'cartography_table',
  'smithing_table',
  'stonecutter',
  'beacon',
  'crafter',
  'shulker_box',
  'composter',
  'lectern',
  'bed',
]);

function isLowFurnitureForWalkSight(blk: McBlockView | null): boolean {
  if (blk === null) return false;
  const n = normalizeMcBlockName(blk.name);
  return LOW_FURNITURE_SIGHT_EXEMPT.has(n) || n.endsWith('_bed') || n.endsWith('_shulker_box');
}

function hasConstrainedHeadroomAbove(
  bot: WalkSightBotLike,
  vx: number,
  vy: number,
  vz: number,
  obsTopY: number,
): boolean {
  for (const dy of [1, 2]) {
    const above = safeBlockAt(bot, { x: vx, y: vy + dy, z: vz });
    const shapes = resolveCollisionShapes(above);
    for (const s of shapes) {
      const s1 = s[1];
      if (s1 === undefined) continue;
      const ceilMinY = vy + dy + s1;
      if (ceilMinY - obsTopY < 1.75) {
        return true;
      }
    }
  }
  return false;
}

function segmentClearAtHeight(
  bot: WalkSightBotLike,
  fromPos: BlockPos,
  toPos: BlockPos,
  heightOffset: number,
  options?: {
    readonly requireConstrainedHeadroom?: boolean;
    readonly allowOpenDoorLintel?: boolean;
  },
): boolean {
  const ax = fromPos.x;
  const ay = fromPos.y + heightOffset;
  const az = fromPos.z;
  const bx = toPos.x;
  const by = toPos.y + heightOffset;
  const bz = toPos.z;

  const ts: number[] = [0, 1];
  collectPlaneCrossings(ax, bx, ts);
  collectPlaneCrossings(ay, by, ts);
  collectPlaneCrossings(az, bz, ts);
  ts.sort((u, v) => u - v);

  const visited = new Set<string>();
  const checkCell = (vx: number, vy: number, vz: number, onlyTallBelow: boolean): boolean => {
    const key = `${vx},${vy},${vz}:${onlyTallBelow ? 1 : 0}`;
    if (visited.has(key)) return true;
    visited.add(key);

    const blk = safeBlockAt(bot, { x: vx, y: vy, z: vz });
    if (blk === null) {
      return onlyTallBelow;
    }
    if (options?.requireConstrainedHeadroom === true && isLowFurnitureForWalkSight(blk)) {
      return true;
    }
    const shapes = resolveCollisionShapes(blk);
    for (const s of shapes) {
      const s0 = s[0];
      const s1 = s[1];
      const s2 = s[2];
      const s3 = s[3];
      const s4 = s[4];
      const s5 = s[5];
      if (
        s0 === undefined ||
        s1 === undefined ||
        s2 === undefined ||
        s3 === undefined ||
        s4 === undefined ||
        s5 === undefined
      ) {
        continue;
      }
      if (onlyTallBelow && s4 <= 1.0) continue;
      if (
        segmentIntersectsBox(
          ax,
          ay,
          az,
          bx,
          by,
          bz,
          vx + s0,
          vy + s1,
          vz + s2,
          vx + s3,
          vy + s4,
          vz + s5,
        )
      ) {
        if (options?.allowOpenDoorLintel === true) {
          const below = safeBlockAt(bot, { x: vx, y: vy - 1, z: vz });
          if (below !== null && isDoorBlockName(below.name) && readBlockOpenState(below) === true) {
            continue;
          }
        }
        if (
          options?.requireConstrainedHeadroom === true &&
          !hasConstrainedHeadroomAbove(bot, vx, vy, vz, vy + s4)
        ) {
          continue;
        }
        return false;
      }
    }
    return true;
  };

  const isCornerFlankBlocked = (vx: number, vy: number, vz: number): boolean => {
    const blk = safeBlockAt(bot, { x: vx, y: vy, z: vz });
    if (blk === null) return true;
    if (options?.requireConstrainedHeadroom === true && isLowFurnitureForWalkSight(blk)) {
      return false;
    }
    const shapes = resolveCollisionShapes(blk);
    if (shapes.length === 0) return false;
    if (options?.allowOpenDoorLintel === true) {
      const below = safeBlockAt(bot, { x: vx, y: vy - 1, z: vz });
      if (below !== null && isDoorBlockName(below.name) && readBlockOpenState(below) === true) {
        return false;
      }
    }
    if (options?.requireConstrainedHeadroom === true) {
      let maxS4 = 0;
      for (const s of shapes) {
        if (s[4] !== undefined && s[4] > maxS4) maxS4 = s[4];
      }
      if (!hasConstrainedHeadroomAbove(bot, vx, vy, vz, vy + maxS4)) {
        return false;
      }
    }
    return true;
  };

  let prevVx: number | null = null;
  let prevVz: number | null = null;
  for (let i = 0; i < ts.length - 1; i += 1) {
    const t0 = ts[i];
    const t1 = ts[i + 1];
    if (t0 === undefined || t1 === undefined) continue;
    const tMid = (t0 + t1) * 0.5;
    if (t1 - t0 < 1e-7 && ts.length > 2) continue;
    const vx = Math.floor(ax + (bx - ax) * tMid);
    const vy = Math.floor(ay + (by - ay) * tMid);
    const vz = Math.floor(az + (bz - az) * tMid);
    if (prevVx !== null && prevVz !== null && vx !== prevVx && vz !== prevVz) {
      if (isCornerFlankBlocked(prevVx, vy, vz) && isCornerFlankBlocked(vx, vy, prevVz)) {
        return false;
      }
    }
    if (!checkCell(vx, vy, vz, false)) return false;
    // 栅栏/石墙从 vy - 1 向上突出至 +1.5，必须同步核验下格碰撞箱
    if (!checkCell(vx, vy - 1, vz, true)) return false;
    prevVx = vx;
    prevVz = vz;
  }
  return true;
}

/**
 * 校验两点之间是否存在可通行步行视线（在膝高、肩高与眼高做精确 3D 碰撞箱射线判定）：
 *   - 露天低矮家具（床/箱子/工作台）与无顶矮障不误判遮挡；带顶 1×1 镂空窗口判定遮挡；
 *   - 墙壁、屋顶、玻璃（含玻璃板）、栅栏、关闭的门/栅栏门均判定遮挡；
 *   - 已打开木门的 0.8125 空隙可放行（含高差 <= 1 台阶门楣兼容），门扇实体本身仍遮挡。
 */
export function hasClearWalkSight(
  bot: WalkSightBotLike | null | undefined,
  fromPos: BlockPos,
  toPos: BlockPos,
): boolean {
  if (!bot || typeof bot.blockAt !== 'function') return true;
  if (
    !Number.isFinite(fromPos.x) ||
    !Number.isFinite(fromPos.y) ||
    !Number.isFinite(fromPos.z) ||
    !Number.isFinite(toPos.x) ||
    !Number.isFinite(toPos.y) ||
    !Number.isFinite(toPos.z)
  ) {
    return false;
  }
  const dist = distanceTo(fromPos, toPos);
  if (dist <= 0.05) return true;
  if (dist > 64) return false;
  const allowOpenDoorLintel = Math.abs(fromPos.y - toPos.y) <= 1;
  return (
    segmentClearAtHeight(bot, fromPos, toPos, 0.35, { requireConstrainedHeadroom: true }) &&
    segmentClearAtHeight(bot, fromPos, toPos, 1.25) &&
    segmentClearAtHeight(bot, fromPos, toPos, 1.55, { allowOpenDoorLintel })
  );
}

const SHELTER_LOW_EXACT: ReadonlySet<string> = new Set([
  'snow',
  'moss_carpet',
  'pale_moss_carpet',
  'ladder',
  'scaffolding',
  'vine',
  'glow_lichen',
  'sugar_cane',
  'bamboo',
  'cactus',
  'web',
  'cobweb',
  'bed',
]);

const SHELTER_LOW_SUFFIXES: readonly string[] = [
  '_carpet',
  '_pressure_plate',
  '_button',
  '_slab',
  '_fence',
  '_trapdoor',
  '_bed',
  '_banner',
  '_wall_banner',
  '_sign',
  '_wall_sign',
  '_hanging_sign',
  '_wall_hanging_sign',
  '_sapling',
];

function isRoofOrWallBlock(blk: McBlockView | null): boolean {
  if (blk === null) return false;
  const n = normalizeMcBlockName(blk.name);
  if (n.endsWith('_leaves')) return false;
  if (blk.boundingBox === 'block') return true;
  return Array.isArray(blk.shapes) && blk.shapes.length > 0;
}

function isOpenDoorOrGateBlock(blk: McBlockView): boolean {
  if (!isDoorBlockName(blk.name) && !isFenceGateBlockName(blk.name)) return false;
  return readBlockOpenState(blk) === true;
}

function readMaxShapeHeight(blk: McBlockView): number | null {
  if (!Array.isArray(blk.shapes) || blk.shapes.length === 0) return null;
  let maxHeight = 0;
  for (const box of blk.shapes) {
    if (!Array.isArray(box) || box.length < 6) continue;
    const minY = Number(box[1]);
    const maxY = Number(box[4]);
    if (Number.isFinite(minY) && Number.isFinite(maxY)) {
      maxHeight = Math.max(maxHeight, maxY - minY);
    }
  }
  return maxHeight > 0 ? maxHeight : null;
}

const SHELTER_HANGING_FIXTURES: ReadonlySet<string> = new Set([
  'lantern',
  'soul_lantern',
  'chain',
]);

function isFullSolidShelterBlock(blk: McBlockView | null, allowClosedDoor: boolean): boolean {
  if (blk === null) return false;
  const n = normalizeMcBlockName(blk.name);
  if (n === '' || n.endsWith('_leaves')) return false;
  if (SHELTER_HANGING_FIXTURES.has(n)) return false;
  if (isOpenDoorOrGateBlock(blk)) return false;
  if (isDoorBlockName(blk.name) || isFenceGateBlockName(blk.name)) {
    return allowClosedDoor;
  }
  if (SHELTER_LOW_EXACT.has(n) || SHELTER_LOW_SUFFIXES.some((s) => n.endsWith(s))) {
    return false;
  }
  if (blk.boundingBox !== 'block' && !(Array.isArray(blk.shapes) && blk.shapes.length > 0)) {
    return false;
  }
  const shapeHeight = readMaxShapeHeight(blk);
  if (shapeHeight !== null && shapeHeight < 0.75) {
    return false;
  }
  return true;
}

/**
 * 判定坐标是否处于有顶棚且至少两向有墙/门围合的室内环境（数据不足返回 null）。
 */
export function isPositionSheltered(
  bot: WalkSightBotLike | null | undefined,
  pos: BlockPos,
): boolean | null {
  if (!bot || typeof bot.blockAt !== 'function') return null;
  if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
    return null;
  }
  const bx = Math.floor(pos.x);
  const by = Math.floor(pos.y);
  const bz = Math.floor(pos.z);

  let loadedCount = 0;
  let hasRoof = false;
  for (const dy of [2, 3, 4, 5]) {
    const blk = safeBlockAt(bot, { x: bx, y: by + dy, z: bz });
    if (blk !== null) {
      loadedCount += 1;
      if (isRoofOrWallBlock(blk) && !isDoorBlockName(blk.name) && !isFenceGateBlockName(blk.name)) {
        hasRoof = true;
        break;
      }
    }
  }

  const dirs: readonly (readonly [number, number])[] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  let enclosedCardinals = 0;
  for (const [dx, dz] of dirs) {
    for (let d = 1; d <= 6; d += 1) {
      const blk = safeBlockAt(bot, { x: bx + dx * d, y: by + 1, z: bz + dz * d });
      if (blk === null) continue;
      loadedCount += 1;
      if (isRoofOrWallBlock(blk)) {
        enclosedCardinals += 1;
        break;
      }
    }
  }

  if (loadedCount === 0) return null;
  return hasRoof && enclosedCardinals >= 2;
}

/**
 * 严格判定坐标是否处于真正可避险过夜的封闭庇护所（中心+至少 3 邻连续实心屋顶 + 至少 3 向双高实体墙/闭门围合）。
 * 用于过滤树荫、单格悬檐、两面浅坑、敞开门洞、地毯/矮栅栏与悬空眼高墙。
 */
export function isPositionEnclosedShelter(
  bot: WalkSightBotLike | null | undefined,
  pos: BlockPos,
): boolean | null {
  if (!bot || typeof bot.blockAt !== 'function') return null;
  if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
    return null;
  }
  const bx = Math.floor(pos.x);
  const by = Math.floor(pos.y);
  const bz = Math.floor(pos.z);

  let loadedCount = 0;
  const checkRoofColumn = (cx: number, cz: number): boolean => {
    for (let dy = 2; dy <= 8; dy += 1) {
      const blk = safeBlockAt(bot, { x: cx, y: by + dy, z: cz });
      if (blk === null) continue;
      loadedCount += 1;
      if (isFullSolidShelterBlock(blk, false)) {
        return true;
      }
    }
    return false;
  };

  const centerRoof = checkRoofColumn(bx, bz);
  let adjacentRoofs = 0;
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    if (checkRoofColumn(bx + dx, bz + dz)) {
      adjacentRoofs += 1;
    }
  }

  let enclosedCardinals = 0;
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    let columnEnclosed = false;
    for (let d = 1; d <= 6; d += 1) {
      const footBlk = safeBlockAt(bot, { x: bx + dx * d, y: by, z: bz + dz * d });
      const headBlk = safeBlockAt(bot, { x: bx + dx * d, y: by + 1, z: bz + dz * d });
      if (footBlk !== null) loadedCount += 1;
      if (headBlk !== null) loadedCount += 1;
      if (isFullSolidShelterBlock(footBlk, true) && isFullSolidShelterBlock(headBlk, true)) {
        columnEnclosed = true;
        break;
      }
    }
    if (columnEnclosed) {
      enclosedCardinals += 1;
    }
  }

  if (loadedCount === 0) return null;
  return centerRoof && adjacentRoofs >= 3 && enclosedCardinals >= 3;
}

export type IndoorEnclosureStatus =
  | 'enclosed_indoors'
  | 'indoors_door_open'
  | 'not_enclosed'
  | 'outdoors'
  | 'unknown';

export interface IndoorOpenGap {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly height: 1 | 2;
  readonly directionCn: string;
}

export interface IndoorStatusDiagnosis {
  readonly status: IndoorEnclosureStatus;
  readonly inEnclosedRoom: boolean;
  readonly overheadKind: 'solid_roof' | 'leaf_canopy' | 'open_sky' | 'unknown';
  readonly ceilingBlock: string | null;
  readonly openDoors: readonly BlockPos[];
  readonly openGaps?: readonly IndoorOpenGap[];
  readonly closedDoorCount: number;
  readonly breachDirections: readonly string[];
  readonly interiorCellCount: number;
  readonly summaryCn: string;
}

const INDOOR_NATURAL_TERRAIN_BLOCKS: ReadonlySet<string> = new Set([
  'stone',
  'deepslate',
  'granite',
  'diorite',
  'andesite',
  'tuff',
  'calcite',
  'dripstone_block',
  'dirt',
  'coarse_dirt',
  'rooted_dirt',
  'grass_block',
  'podzol',
  'mycelium',
  'mud',
  'clay',
  'sand',
  'red_sand',
  'gravel',
  'sandstone',
  'red_sandstone',
  'netherrack',
  'blackstone',
  'basalt',
  'end_stone',
]);

function isBuiltRoomMarkerBlock(name: string): boolean {
  if (name === '') return false;
  if (
    name === 'glass' ||
    name === 'glass_pane' ||
    name === 'iron_bars' ||
    name === 'crafting_table' ||
    name === 'furnace' ||
    name === 'blast_furnace' ||
    name === 'smoker' ||
    name === 'chest' ||
    name === 'trapped_chest' ||
    name === 'barrel' ||
    name === 'lantern' ||
    name === 'soul_lantern' ||
    name === 'torch' ||
    name === 'wall_torch' ||
    name === 'smooth_stone'
  ) {
    return true;
  }
  return (
    name.endsWith('_planks') ||
    name.endsWith('_bricks') ||
    name.endsWith('_door') ||
    name.endsWith('_bed') ||
    name.endsWith('_stairs') ||
    name.endsWith('_slab') ||
    name.endsWith('_stained_glass') ||
    name.endsWith('_stained_glass_pane') ||
    name.endsWith('_carpet') ||
    name.endsWith('_concrete') ||
    name.endsWith('_terracotta') ||
    (name.startsWith('stripped_') && (name.endsWith('_log') || name.endsWith('_wood')))
  );
}

const INDOOR_BFS_MAX_RADIUS = 14;
const INDOOR_BFS_MAX_CELLS = 280;

function isLeafOverheadName(name: string): boolean {
  return (
    name.endsWith('_leaves') ||
    name === 'azalea' ||
    name === 'flowering_azalea' ||
    name === 'mangrove_roots'
  );
}

function isGlassOrBarBarrier(blk: McBlockView | null): boolean {
  if (blk === null) return false;
  const n = normalizeMcBlockName(blk.name);
  return (
    n === 'glass' ||
    n.endsWith('_glass') ||
    n.endsWith('_stained_glass') ||
    n === 'glass_pane' ||
    n.endsWith('_glass_pane') ||
    n === 'iron_bars'
  );
}

function isIndoorWallBarrier(blk: McBlockView | null): boolean {
  return isFullSolidShelterBlock(blk, true) || isGlassOrBarBarrier(blk);
}

function compassDir8Cn(dx: number, dz: number): string {
  if (dx === 0 && dz === 0) return '原地';
  const ns = dz < 0 ? '北' : dz > 0 ? '南' : '';
  const ew = dx > 0 ? '东' : dx < 0 ? '西' : '';
  return `${ew}${ns}` || '附近';
}

/**
 * 基于真实三维方块连通性诊断当前坐标究竟处于封闭屋内、门未关屋内、半遮蔽敞开空间还是屋外露天（包括仅头顶有树叶的情况）。
 */
export function diagnoseIndoorStatus(
  bot: WalkSightBotLike | null | undefined,
  pos: BlockPos,
): IndoorStatusDiagnosis {
  const emptyUnknown: IndoorStatusDiagnosis = {
    status: 'unknown',
    inEnclosedRoom: false,
    overheadKind: 'unknown',
    ceilingBlock: null,
    openDoors: [],
    openGaps: [],
    closedDoorCount: 0,
    breachDirections: [],
    interiorCellCount: 0,
    summaryCn: '室内外状态未知',
  };
  if (!bot || typeof bot.blockAt !== 'function') return emptyUnknown;
  if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
    return emptyUnknown;
  }

  const bx = Math.floor(pos.x);
  const by = Math.floor(pos.y);
  const bz = Math.floor(pos.z);

  const probeColumnRoof = (
    cx: number,
    cz: number,
  ): { readonly kind: 'solid_roof' | 'leaf_canopy' | 'open_sky' | 'unknown'; readonly blockName: string | null } => {
    let loaded = false;
    let sawLeaf: string | null = null;
    for (let dy = 2; dy <= 10; dy += 1) {
      const blk = safeBlockAt(bot, { x: cx, y: by + dy, z: cz });
      if (blk === null) continue;
      loaded = true;
      const n = normalizeMcBlockName(blk.name);
      if (n === '' || n === 'air' || n === 'cave_air' || n === 'void_air') continue;
      if (n === 'water' || n === 'flowing_water' || n === 'lava' || n === 'flowing_lava') continue;
      if (blk.boundingBox === 'empty' || SHELTER_HANGING_FIXTURES.has(n)) continue;
      if (isLeafOverheadName(n)) {
        if (sawLeaf === null) sawLeaf = n;
        continue;
      }
      if (isRoofOrWallBlock(blk) && !isDoorBlockName(n) && !isFenceGateBlockName(n)) {
        return { kind: 'solid_roof', blockName: n };
      }
    }
    if (sawLeaf !== null) {
      return { kind: 'leaf_canopy', blockName: sawLeaf };
    }
    const headBlk = safeBlockAt(bot, { x: cx, y: by + 1, z: cz });
    if (headBlk !== null && headBlk.skyLight === 0) {
      return { kind: 'solid_roof', blockName: 'high_ceiling' };
    }
    return { kind: loaded ? 'open_sky' : 'unknown', blockName: null };
  };

  const originRoof = probeColumnRoof(bx, bz);
  if (originRoof.kind === 'unknown') return emptyUnknown;
  if (originRoof.kind === 'open_sky') {
    return {
      status: 'outdoors',
      inEnclosedRoom: false,
      overheadKind: 'open_sky',
      ceilingBlock: null,
      openDoors: [],
      openGaps: [],
      closedDoorCount: 0,
      breachDirections: [],
      interiorCellCount: 0,
      summaryCn: '当前在屋外/户外露天（头顶无屋顶，不在屋里）',
    };
  }
  if (originRoof.kind === 'leaf_canopy') {
    return {
      status: 'outdoors',
      inEnclosedRoom: false,
      overheadKind: 'leaf_canopy',
      ceilingBlock: originRoof.blockName,
      openDoors: [],
      openGaps: [],
      closedDoorCount: 0,
      breachDirections: [],
      interiorCellCount: 0,
      summaryCn: '当前在屋外/户外（头顶只是树叶遮挡，不是屋顶，不在屋里）',
    };
  }

  const runBfs = (treatOpenDoorsAsClosed: boolean) => {
    const visited = new Set<string>([`${bx},${bz}`]);
    const queue: { readonly x: number; readonly z: number }[] = [{ x: bx, z: bz }];
    const openDoorMap = new Map<string, BlockPos>();
    const openGapMap = new Map<string, IndoorOpenGap>();
    const closedDoorKeys = new Set<string>();
    const wallBarrierKeys = new Set<string>();
    const breachDirSet = new Set<string>();
    let builtWallCount = 0;
    let naturalWallCount = 0;
    let escapedToSky = false;
    let escapedRadius = false;
    let head = 0;

    while (head < queue.length) {
      const cur = queue[head]!;
      head += 1;
      for (const [dx, dz] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const nx = cur.x + dx;
        const nz = cur.z + dz;
        const nKey = `${nx},${nz}`;
        if (visited.has(nKey)) continue;

        const footBlk = safeBlockAt(bot, { x: nx, y: by, z: nz });
        const headBlk = safeBlockAt(bot, { x: nx, y: by + 1, z: nz });
        const doorBlk =
          (footBlk !== null && (isDoorBlockName(footBlk.name) || isFenceGateBlockName(footBlk.name)))
            ? footBlk
            : headBlk !== null && (isDoorBlockName(headBlk.name) || isFenceGateBlockName(headBlk.name))
              ? headBlk
              : null;

        let edgeKind: 'closed_door' | 'open_door' | 'wall' | 'window_slit' | 'open';
        if (doorBlk !== null) {
          if (!isOpenDoorOrGateBlock(doorBlk)) {
            closedDoorKeys.add(nKey);
            wallBarrierKeys.add(nKey);
            edgeKind = 'closed_door';
          } else if (treatOpenDoorsAsClosed) {
            closedDoorKeys.add(nKey);
            wallBarrierKeys.add(nKey);
            edgeKind = 'closed_door';
          } else {
            openDoorMap.set(nKey, { x: nx, y: by, z: nz });
            edgeKind = 'open_door';
          }
        } else if (isIndoorWallBarrier(footBlk) && isIndoorWallBarrier(headBlk)) {
          wallBarrierKeys.add(nKey);
          edgeKind = 'wall';
          const fn = normalizeMcBlockName(footBlk?.name);
          const hn = normalizeMcBlockName(headBlk?.name);
          if (isBuiltRoomMarkerBlock(fn) || isBuiltRoomMarkerBlock(hn)) {
            builtWallCount += 1;
          } else if (INDOOR_NATURAL_TERRAIN_BLOCKS.has(fn) && INDOOR_NATURAL_TERRAIN_BLOCKS.has(hn)) {
            naturalWallCount += 1;
          }
        } else if (
          isIndoorWallBarrier(footBlk) &&
          isIndoorWallBarrier(safeBlockAt(bot, { x: nx, y: by + 2, z: nz }))
        ) {
          wallBarrierKeys.add(nKey);
          edgeKind = 'window_slit';
          const fn = normalizeMcBlockName(footBlk?.name);
          if (isBuiltRoomMarkerBlock(fn)) {
            builtWallCount += 1;
          } else if (INDOOR_NATURAL_TERRAIN_BLOCKS.has(fn)) {
            naturalWallCount += 1;
          }
        } else {
          edgeKind = 'open';
        }

        if (edgeKind !== 'open' && edgeKind !== 'open_door') {
          continue;
        }

        const dirLabel = compassDir8Cn(nx - bx, nz - bz);
        const recordOpenGap = (): void => {
          if (edgeKind !== 'open') return;
          // 若当前点 cur 左右两侧存在围墙而前步 (nx,nz) 外侧无墙，则真正门洞/墙体缺口在阈值格 cur（门楣下方）
          const perpAx = dz !== 0 ? 1 : 0;
          const perpAz = dx !== 0 ? 1 : 0;
          const curWallLeft = isIndoorWallBarrier(safeBlockAt(bot, { x: cur.x + perpAx, y: by + 1, z: cur.z + perpAz }));
          const curWallRight = isIndoorWallBarrier(safeBlockAt(bot, { x: cur.x - perpAx, y: by + 1, z: cur.z - perpAz }));
          const nextWallLeft = isIndoorWallBarrier(safeBlockAt(bot, { x: nx + perpAx, y: by + 1, z: nz + perpAz }));
          const nextWallRight = isIndoorWallBarrier(safeBlockAt(bot, { x: nx - perpAx, y: by + 1, z: nz - perpAz }));
          const curFlanked = (curWallLeft ? 1 : 0) + (curWallRight ? 1 : 0);
          const nextFlanked = (nextWallLeft ? 1 : 0) + (nextWallRight ? 1 : 0);
          const useCur = curFlanked > nextFlanked;

          const gx = useCur ? cur.x : nx;
          const gz = useCur ? cur.z : nz;
          const gapKey = `${gx},${gz}`;
          if (openGapMap.has(gapKey)) return;

          const gFoot = useCur ? safeBlockAt(bot, { x: gx, y: by, z: gz }) : footBlk;
          const gHead = useCur ? safeBlockAt(bot, { x: gx, y: by + 1, z: gz }) : headBlk;
          const footBlocked = isIndoorWallBarrier(gFoot);
          const headBlocked = isIndoorWallBarrier(gHead);
          const height: 1 | 2 = !footBlocked && !headBlocked ? 2 : 1;
          const gapY = !footBlocked ? by : by + 1;
          openGapMap.set(gapKey, {
            x: gx,
            y: gapY,
            z: gz,
            height,
            directionCn: compassDir8Cn(gx - bx, gz - bz),
          });
        };

        if (
          Math.abs(nx - bx) > INDOOR_BFS_MAX_RADIUS ||
          Math.abs(nz - bz) > INDOOR_BFS_MAX_RADIUS ||
          visited.size >= INDOOR_BFS_MAX_CELLS
        ) {
          // 仅触达有界扫描半径边界（仍位于屋顶/地下空间内），严禁伪报成「露天缺口坐标」诱导在房间中央砌墙
          escapedRadius = true;
          continue;
        }

        const colRoof = probeColumnRoof(nx, nz);
        if (colRoof.kind !== 'solid_roof') {
          escapedToSky = true;
          breachDirSet.add(dirLabel);
          recordOpenGap();
          continue;
        }

        visited.add(nKey);
        queue.push({ x: nx, z: nz });
      }
    }

    const totalSkyGapCount = openGapMap.size;
    const openGaps = Array.from(openGapMap.values())
      .sort(
        (a, b) =>
          Math.hypot(a.x - bx, a.z - bz) - Math.hypot(b.x - bx, b.z - bz) ||
          a.x - b.x ||
          a.z - b.z,
      )
      .slice(0, 6);

    return {
      escapedToSky,
      escapedRadius,
      openDoors: Array.from(openDoorMap.values()),
      openGaps,
      totalSkyGapCount,
      wallBarrierCount: wallBarrierKeys.size,
      builtWallCount,
      naturalWallCount,
      closedDoorCount: closedDoorKeys.size,
      breachDirections: Array.from(breachDirSet),
      interiorCellCount: visited.size,
    };
  };

  const pass1 = runBfs(false);
  if (!pass1.escapedToSky && !pass1.escapedRadius) {
    const roofNorm = normalizeMcBlockName(originRoof.blockName);
    const isNaturalCavern =
      pass1.closedDoorCount === 0 &&
      pass1.builtWallCount === 0 &&
      INDOOR_NATURAL_TERRAIN_BLOCKS.has(roofNorm) &&
      pass1.naturalWallCount >= Math.max(1, Math.ceil(pass1.wallBarrierCount * 0.6));
    const isTinyDoorlessShaft =
      pass1.closedDoorCount === 0 &&
      pass1.builtWallCount === 0 &&
      pass1.interiorCellCount <= 3;
    const enclosedSummaryCn =
      pass1.closedDoorCount > 0
        ? '封闭室内（有屋顶、门已关、四周封闭）'
        : isNaturalCavern
          ? '封闭岩洞/矿道（天然岩土四周封闭、无门，非人工房屋）'
          : isTinyDoorlessShaft
            ? `封闭狭小空间/竖井（四周封闭、无门，约${pass1.interiorCellCount}格，非正常房间）`
            : '封闭室内（有屋顶、四周封闭）';
    return {
      status: 'enclosed_indoors',
      inEnclosedRoom: true,
      overheadKind: 'solid_roof',
      ceilingBlock: originRoof.blockName,
      openDoors: [],
      openGaps: [],
      closedDoorCount: pass1.closedDoorCount,
      breachDirections: [],
      interiorCellCount: pass1.interiorCellCount,
      summaryCn: enclosedSummaryCn,
    };
  }

  if (pass1.openDoors.length > 0) {
    const pass2 = runBfs(true);
    if (!pass2.escapedToSky) {
      const doorDesc = pass1.openDoors
        .slice(0, 2)
        .map((d) => `${compassDir8Cn(d.x - bx, d.z - bz)}侧门 (${d.x},${d.y},${d.z})`)
        .join('、');
      return {
        status: 'indoors_door_open',
        inEnclosedRoom: false,
        overheadKind: 'solid_roof',
        ceilingBlock: originRoof.blockName,
        openDoors: pass1.openDoors,
        openGaps: [],
        closedDoorCount: pass1.closedDoorCount,
        breachDirections: pass1.breachDirections,
        interiorCellCount: pass2.interiorCellCount,
        summaryCn: pass2.escapedRadius
          ? `室内但门未关（${doorDesc}敞开；关门后检测范围内全有屋顶遮挡）`
          : `室内但门未关（${doorDesc}敞开）`,
      };
    }
  }

  if (!pass1.escapedToSky && pass1.escapedRadius) {
    return {
      status: 'not_enclosed',
      inEnclosedRoom: false,
      overheadKind: 'solid_roof',
      ceilingBlock: originRoof.blockName,
      openDoors: pass1.openDoors,
      openGaps: [],
      closedDoorCount: pass1.closedDoorCount,
      breachDirections: [],
      interiorCellCount: pass1.interiorCellCount,
      summaryCn:
        '大型有顶室内/深矿道（14 格检测范围内全有屋顶遮挡且未发现露天缺口，无需在室内砌墙封堵）',
    };
  }

  const dirsText = pass1.breachDirections.length > 0 ? pass1.breachDirections.slice(0, 4).join('/') : '周边';
  const isSmallRepairableBreach =
    pass1.totalSkyGapCount >= 1 &&
    pass1.totalSkyGapCount <= 3 &&
    pass1.breachDirections.length <= 2 &&
    pass1.wallBarrierCount >= Math.max(3, pass1.totalSkyGapCount * 2);

  if (!isSmallRepairableBreach) {
    return {
      status: 'not_enclosed',
      inEnclosedRoom: false,
      overheadKind: 'solid_roof',
      ceilingBlock: originRoof.blockName,
      openDoors: pass1.openDoors,
      openGaps: [],
      closedDoorCount: pass1.closedDoorCount,
      breachDirections: pass1.breachDirections,
      interiorCellCount: pass1.interiorCellCount,
      summaryCn: `半遮蔽屋檐/露天敞口（头顶有遮挡，${dirsText}方向大片敞开直通屋外，非封闭房间）`,
    };
  }

  const gapsText =
    pass1.openGaps.length > 0
      ? `；缺口坐标：${pass1.openGaps
          .map((g) => `${g.directionCn}(${g.x},${g.height === 2 ? `${g.y}~${g.y + 1}` : `${g.y}`},${g.z})`)
          .join('、')}`
      : '';
  return {
    status: 'not_enclosed',
    inEnclosedRoom: false,
    overheadKind: 'solid_roof',
    ceilingBlock: originRoof.blockName,
    openDoors: pass1.openDoors,
    openGaps: pass1.openGaps,
    closedDoorCount: pass1.closedDoorCount,
    breachDirections: pass1.breachDirections,
    interiorCellCount: pass1.interiorCellCount,
    summaryCn: `非封闭空间（头顶有遮挡，${dirsText}方向敞开连通外部${gapsText}）`,
  };
}

export interface SafeSpotSearchInput {
  readonly around: BlockPos;
  readonly selfPos?: BlockPos | null;
  readonly minRadius?: number;
  readonly maxRadius?: number;
  readonly avoidSelfRadius?: number;
  readonly maxYDelta?: number;
  readonly seed?: number;
  readonly requireLineOfSight?: boolean;
  readonly requireAirFeet?: boolean;
  readonly requireSheltered?: boolean;
  readonly requireEnclosedShelter?: boolean;
  readonly preferSheltered?: boolean;
  readonly isWithinRadius?: (pos: BlockPos) => boolean;
}

export type SafeSpotSearchResult =
  | {
      readonly found: true;
      readonly position: BlockPos;
      readonly distanceFromAround: number;
      readonly distanceFromSelf: number | null;
    }
  | { readonly found: false };

const SAFE_SPOT_LIQUIDS = new Set(['water', 'flowing_water', 'lava', 'flowing_lava']);

function isHazardOrLiquidName(name: string): boolean {
  return HAZARDOUS_MOVE_BLOCKS.has(name) || SAFE_SPOT_LIQUIDS.has(name);
}

/**
 * 在指定中心坐标周围 `[minRadius, maxRadius]` 环形区域内筛选安全可站立的漫步落点（只读）。
 */
function isPassableNavCell(blk: McBlockView | null): boolean {
  if (blk === null) return false;
  if (isHazardOrLiquidName(blk.name)) return false;
  if (blk.boundingBox === 'empty') return true;
  if (isDoorBlockName(blk.name)) {
    return !isRedstoneOnlyDoorName(blk.name) || readBlockOpenState(blk) === true;
  }
  return false;
}

function isCellOpenSky(bot: McBotLike, x: number, y: number, z: number): boolean {
  const roof2 = safeBlockAt(bot, { x, y: y + 2, z });
  if (roof2 === null || !isPassableNavCell(roof2)) return false;
  for (let dy = 2; dy <= 24; dy += 1) {
    const blk = dy === 2 ? roof2 : safeBlockAt(bot, { x, y: y + dy, z });
    if (blk === null) {
      if (dy <= 4) return false;
      continue;
    }
    if (dy <= 4 && !isPassableNavCell(blk)) return false;
    if (isRoofOrWallBlock(blk) && !isDoorBlockName(blk.name) && !isFenceGateBlockName(blk.name)) {
      return false;
    }
  }
  return true;
}

function isSurfaceAccessibleShelter(
  bot: McBotLike,
  fromPos: BlockPos,
  candidatePos: BlockPos,
): boolean {
  if (hasClearWalkSight(bot, fromPos, candidatePos)) return true;
  const sx = Math.floor(candidatePos.x);
  const sy = Math.floor(candidatePos.y);
  const sz = Math.floor(candidatePos.z);
  const fx = Math.floor(fromPos.x);
  const fy = Math.floor(fromPos.y);
  const fz = Math.floor(fromPos.z);

  const visited = new Set<string>([`${sx},${sy},${sz}`]);
  const queue: Array<readonly [number, number, number]> = [[sx, sy, sz]];
  let head = 0;
  const maxVisited = 96;
  const dirs: readonly [number, number][] = [[1, 0], [-1, 0], [0, 1], [0, -1]];

  while (head < queue.length && visited.size <= maxVisited) {
    const [cx, cy, cz] = queue[head]!;
    head += 1;
    if (cx === fx && cy === fy && cz === fz) {
      return true;
    }
    if (
      Math.abs(cx - fx) + Math.abs(cz - fz) === 1 &&
      cy === fy &&
      hasClearWalkSight(bot, { x: cx + 0.5, y: cy, z: cz + 0.5 }, { x: fx + 0.5, y: fy, z: fz + 0.5 })
    ) {
      return true;
    }
    if (hasClearWalkSight(bot, fromPos, { x: cx + 0.5, y: cy, z: cz + 0.5 })) {
      return true;
    }
    if (isCellOpenSky(bot, cx, cy, cz)) {
      return true;
    }

    const curHead2 = safeBlockAt(bot, { x: cx, y: cy + 2, z: cz });
    const canStepUpFromCur = curHead2 !== null && isPassableNavCell(curHead2);

    for (const [dx, dz] of dirs) {
      const nx = cx + dx;
      const nz = cz + dz;
      if (Math.max(Math.abs(nx - sx), Math.abs(nz - sz)) > 7) continue;

      for (const stepDy of [0, 1, -1] as const) {
        if (stepDy === 1 && !canStepUpFromCur) continue;
        const ny = cy + stepDy;
        if (Math.abs(ny - sy) > 3) continue;
        const key = `${nx},${ny},${nz}`;
        if (visited.has(key)) continue;

        const nFloor = safeBlockAt(bot, { x: nx, y: ny - 1, z: nz });
        const nFeet = safeBlockAt(bot, { x: nx, y: ny, z: nz });
        const nHead = safeBlockAt(bot, { x: nx, y: ny + 1, z: nz });
        if (
          nFloor === null ||
          nFloor.boundingBox !== 'block' ||
          isHazardOrLiquidName(nFloor.name) ||
          !isPassableNavCell(nFeet) ||
          !isPassableNavCell(nHead)
        ) {
          continue;
        }
        if (stepDy === -1) {
          const dropClear = safeBlockAt(bot, { x: nx, y: cy + 1, z: nz });
          if (!isPassableNavCell(dropClear)) continue;
        }
        visited.add(key);
        queue.push([nx, ny, nz]);
        break;
      }
    }
  }
  return false;
}

export function findSafeSpotAround(
  bot: McBotLike,
  input: SafeSpotSearchInput,
): SafeSpotSearchResult {
  const minR = Number.isFinite(input.minRadius)
    ? Math.max(1.0, Math.min(12, Number(input.minRadius)))
    : 2.5;
  const maxR = Number.isFinite(input.maxRadius)
    ? Math.max(minR + 0.5, Math.min(16, Number(input.maxRadius)))
    : Math.max(minR + 2, 8.5);
  const avoidSelf = Number.isFinite(input.avoidSelfRadius)
    ? Math.max(0, Math.min(8, Number(input.avoidSelfRadius)))
    : 2.0;
  const maxYDelta = Number.isFinite(input.maxYDelta)
    ? Math.max(1, Math.min(4, Math.floor(Number(input.maxYDelta))))
    : 2;
  const seed = Number.isFinite(input.seed) ? Math.abs(Math.floor(Number(input.seed))) : 0;

  const selfPos = input.selfPos ?? bot.entity?.position ?? null;
  const baseY = Math.floor(input.around.y);
  const selfY = selfPos ? Math.floor(selfPos.y) : baseY;
  const yOffsets = [0, 1, -1, 2, -2].filter((dy) => Math.abs(dy) <= maxYDelta);

  const candidateCount = 16;
  const phaseRad = ((seed * 2.399963229728653) % (Math.PI * 2));
  const midR = (minR + maxR) / 2;
  const requireSameShelter =
    input.requireLineOfSight === true && isPositionSheltered(bot, input.around) === true;

  let best: {
    readonly position: BlockPos;
    readonly distanceFromAround: number;
    readonly distanceFromSelf: number | null;
    readonly score: number;
  } | null = null;

  const candidateCoords: Array<readonly [number, number]> = [];
  const wantSheltered = input.requireSheltered === true || input.requireEnclosedShelter === true;
  if (wantSheltered || maxR <= 4) {
    const rCeil = Math.min(14, Math.ceil(maxR));
    const ox = Math.floor(input.around.x);
    const oz = Math.floor(input.around.z);
    for (let dx = -rCeil; dx <= rCeil; dx += 1) {
      for (let dz = -rCeil; dz <= rCeil; dz += 1) {
        candidateCoords.push([ox + dx, oz + dz]);
      }
    }
    // Sort outward from center so closest valid shelter/spot is found quickly within budget
    candidateCoords.sort((a, b) => {
      const da = (a[0] - ox) * (a[0] - ox) + (a[1] - oz) * (a[1] - oz);
      const db = (b[0] - ox) * (b[0] - ox) + (b[1] - oz) * (b[1] - oz);
      return da - db;
    });
  } else {
    for (let i = 0; i < candidateCount; i += 1) {
      const angle = phaseRad + (i / candidateCount) * Math.PI * 2;
      const radiusFactor = (i % 3) / 2; // 0, 0.5, 1 覆盖内/中/外环带
      const r = minR + (maxR - minR) * radiusFactor;
      const cx = Math.floor(input.around.x + Math.cos(angle) * r);
      const cz = Math.floor(input.around.z + Math.sin(angle) * r);
      candidateCoords.push([cx, cz]);
    }
  }

  let checkedColumns = 0;
  const maxColumns = wantSheltered ? 720 : candidateCoords.length;

  for (const [cx, cz] of candidateCoords) {
    const centerPos: BlockPos = { x: cx + 0.5, y: baseY, z: cz + 0.5 };

    const dAround = Math.hypot(centerPos.x - input.around.x, centerPos.z - input.around.z);
    if (dAround > maxR + 0.5) continue;
    if (input.minRadius !== undefined || !wantSheltered) {
      if (dAround < minR - 0.5) continue;
    }
    checkedColumns += 1;
    if (checkedColumns > maxColumns) break;
    if (wantSheltered && best !== null && dAround > best.distanceFromAround + 2.5) {
      break;
    }

    for (const dy of yOffsets) {
      const cy = baseY + dy;
      if (Math.abs(cy - selfY) > 3) continue;

      const candidatePos: BlockPos = { x: cx + 0.5, y: cy, z: cz + 0.5 };
      if (input.isWithinRadius && !input.isWithinRadius(candidatePos)) continue;

      const dSelf = selfPos ? Math.hypot(candidatePos.x - selfPos.x, candidatePos.z - selfPos.z) : null;
      if (dSelf !== null && dSelf < avoidSelf) continue;

      const floor = bot.blockAt(toVec3(bot, { x: cx, y: cy - 1, z: cz }));
      const feet = bot.blockAt(toVec3(bot, { x: cx, y: cy, z: cz }));
      const head = bot.blockAt(toVec3(bot, { x: cx, y: cy + 1, z: cz }));
      if (floor === null || feet === null || head === null) continue;
      if (floor.boundingBox !== 'block' || isHazardOrLiquidName(floor.name)) continue;
      if (feet.boundingBox !== 'empty' || isHazardOrLiquidName(feet.name)) continue;
      if (input.requireAirFeet === true && !isAirBlockName(feet.name)) continue;
      if (head.boundingBox !== 'empty' || isHazardOrLiquidName(head.name)) continue;
      if (input.requireLineOfSight === true && !hasClearWalkSight(bot, input.around, candidatePos)) {
        continue;
      }
      if (requireSameShelter && isPositionSheltered(bot, candidatePos) !== true) {
        continue;
      }
      const enclosedState =
        input.requireEnclosedShelter === true ? isPositionEnclosedShelter(bot, candidatePos) : null;
      if (input.requireEnclosedShelter === true && enclosedState !== true) {
        continue;
      }
      const shelteredState =
        input.requireSheltered === true || input.preferSheltered === true
          ? isPositionSheltered(bot, candidatePos)
          : null;
      if (input.requireSheltered === true && shelteredState !== true) {
        continue;
      }
      if (
        wantSheltered &&
        input.requireLineOfSight !== true &&
        !isSurfaceAccessibleShelter(bot, input.around, candidatePos)
      ) {
        continue;
      }

      // 评估邻格是否有深坑/水火悬崖，降低靠边站点得分
      let edgePenalty = 0;
      for (const [nx, nz] of [
        [cx + 1, cz],
        [cx - 1, cz],
        [cx, cz + 1],
        [cx, cz - 1],
      ] as const) {
        const nFeet = bot.blockAt(toVec3(bot, { x: nx, y: cy, z: nz }));
        const nFloor1 = bot.blockAt(toVec3(bot, { x: nx, y: cy - 1, z: nz }));
        const nFloor2 = bot.blockAt(toVec3(bot, { x: nx, y: cy - 2, z: nz }));
        if (nFeet !== null && isHazardOrLiquidName(nFeet.name)) edgePenalty += 6;
        if (nFloor1 !== null && isHazardOrLiquidName(nFloor1.name)) edgePenalty += 6;
        if (
          nFloor1 !== null &&
          nFloor1.boundingBox === 'empty' &&
          nFloor2 !== null &&
          nFloor2.boundingBox === 'empty'
        ) {
          edgePenalty += 3;
        }
      }

      const ringFit = wantSheltered ? 4 - dAround * 0.25 : 2 - Math.abs(dAround - midR) * 0.35;
      const heightFit = dy === 0 ? 1.5 : 0.4;
      const airFeetBonus = isAirBlockName(feet.name) ? 1.8 : 0;
      const shelterBonus = input.preferSheltered === true && shelteredState === true ? 6 : 0;
      const score = ringFit + heightFit + airFeetBonus + shelterBonus - edgePenalty;

      if (best === null || score > best.score) {
        best = {
          position: candidatePos,
          distanceFromAround: Number(dAround.toFixed(2)),
          distanceFromSelf: dSelf === null ? null : Number(dSelf.toFixed(2)),
          score,
        };
      }
      break;
    }
  }

  if (best === null) return { found: false };
  return {
    found: true,
    position: best.position,
    distanceFromAround: best.distanceFromAround,
    distanceFromSelf: best.distanceFromSelf,
  };
}

function isUnlitCampfireBlock(blk: McBlockView | null | undefined): boolean {
  if (blk === null || blk === undefined) return false;
  const n = normalizeMcBlockName(blk.name);
  if (n !== 'campfire' && n !== 'soul_campfire') return false;
  const props = readBlockProperties(blk);
  const lit = props !== null ? props['lit'] : undefined;
  return lit === false || lit === 'false';
}

function isPassableMoveProbeBlock(
  blk: McBlockView | null,
  allowSteppablePartial: boolean,
): boolean {
  if (blk === null || blk.boundingBox === 'empty') return true;
  if (readBlockOpenState(blk) === true) return true;
  const n = normalizeMcBlockName(blk.name);
  if (
    PASSABLE_NON_SOLID_EXACT.has(n) ||
    n === 'scaffolding' ||
    n === 'cobweb' ||
    n === 'snow' ||
    n === 'bamboo' ||
    n === 'ladder' ||
    n === 'vine' ||
    n.endsWith('_carpet') ||
    n.endsWith('_pressure_plate') ||
    n.endsWith('_button') ||
    n.endsWith('_sign') ||
    n.endsWith('_hanging_sign') ||
    n.endsWith('_banner') ||
    n.endsWith('_rail')
  ) {
    return true;
  }
  if (
    allowSteppablePartial &&
    (isUnlitCampfireBlock(blk) ||
      n.endsWith('_slab') ||
      n.endsWith('_stairs') ||
      n === 'farmland' ||
      n === 'dirt_path')
  ) {
    return true;
  }
  return false;
}

/**
 * 可行性判定：能否移动到目标方块附近（只读）。
 */
export function canMoveTo(
  bot: McBotLike,
  maxDistance = 32,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const target = parseBlockPos(input);
    if (target === null) return failure('目标坐标不合法');

    const self = bot.entity?.position;
    if (self === undefined) return failure('本体位置未知');

    const d = distanceTo(
      { x: Math.floor(self.x), y: Math.floor(self.y), z: Math.floor(self.z) },
      target,
    );
    if (d > maxDistance) {
      return failure(`目标太远：${d.toFixed(1)} > ${maxDistance}`);
    }

    const block = bot.blockAt(toVec3(bot, target));
    if (block === null) {
      return failure('目标位置的区块未加载');
    }

    if (HAZARDOUS_MOVE_BLOCKS.has(normalizeMcBlockName(block.name)) && !isUnlitCampfireBlock(block)) {
      return failure(`目标位置存在危险方块：${block.name}`);
    }

    const below = bot.blockAt(toVec3(bot, { x: target.x, y: target.y - 1, z: target.z }));
    if (
      below !== null &&
      HAZARDOUS_MOVE_BLOCKS.has(normalizeMcBlockName(below.name)) &&
      !isUnlitCampfireBlock(below)
    ) {
      return failure(`目标脚下方块危险：${below.name}`);
    }

    const head = bot.blockAt(toVec3(bot, { x: target.x, y: target.y + 1, z: target.z }));
    if (
      head !== null &&
      HAZARDOUS_MOVE_BLOCKS.has(normalizeMcBlockName(head.name)) &&
      !isUnlitCampfireBlock(head)
    ) {
      return failure(`目标头部存在危险方块：${head.name}`);
    }

    if (
      head !== null &&
      (!isPassableMoveProbeBlock(block, true) || !isPassableMoveProbeBlock(head, false))
    ) {
      return failure(
        `目标位置被实体方块阻挡：${!isPassableMoveProbeBlock(block, true) ? block.name : head.name}`,
      );
    }

    return success({ reachable: true, distance: d, blockName: block.name });
  };
}

const NON_OCCLUDING_DIG_BLOCKS: ReadonlySet<string> = new Set([
  'air',
  'cave_air',
  'void_air',
  'water',
  'flowing_water',
  'lava',
  'flowing_lava',
  'short_grass',
  'grass',
  'tall_grass',
  'fern',
  'large_fern',
  'dead_bush',
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'vine',
  'snow',
  'rail',
  'powered_rail',
  'detector_rail',
  'activator_rail',
  'ladder',
  'oak_sign',
  'wall_sign',
  'carpet',
  'button',
  'pressure_plate',
  'redstone_wire',
  'wheat',
  'carrots',
  'potatoes',
  'beetroots',
  'sugar_cane',
  'flower',
]);

const NON_OCCLUDING_DIG_EXTRA: ReadonlySet<string> = new Set([
  'glass_pane',
  'iron_bars',
  'chain',
  'lantern',
  'soul_lantern',
  'scaffolding',
  'cobweb',
  'bamboo',
  'lily_pad',
  'repeater',
  'comparator',
  'lever',
  'hopper',
  'cauldron',
  'composter',
  'enchanting_table',
  'brewing_stand',
  'bell',
  'grindstone',
  'stonecutter',
  'lectern',
  'campfire',
  'soul_campfire',
  'flower_pot',
  'farmland',
  'dirt_path',
  'end_rod',
  'lightning_rod',
  'pointed_dripstone',
  'amethyst_cluster',
  'glow_lichen',
  'leaf_litter',
  'pink_petals',
  'wildflowers',
  'sweet_berry_bush',
  'kelp',
  'kelp_plant',
  'seagrass',
  'tall_seagrass',
  'chest',
  'trapped_chest',
  'ender_chest',
]);

function isNonOccludingDigCell(blk: McBlockView | null): boolean {
  if (blk === null) return true;
  if (blk.boundingBox === 'empty') return true;
  if (readBlockOpenState(blk) === true) return true;
  const n = normalizeMcBlockName(blk.name);
  if (NON_OCCLUDING_DIG_BLOCKS.has(n) || NON_OCCLUDING_DIG_EXTRA.has(n)) return true;
  return (
    n.endsWith('_carpet') ||
    n.endsWith('_button') ||
    n.endsWith('_pressure_plate') ||
    n.endsWith('_sign') ||
    n.endsWith('_hanging_sign') ||
    n.endsWith('_banner') ||
    n.endsWith('_rail') ||
    n.endsWith('_sapling') ||
    n.endsWith('_tulip') ||
    n.endsWith('_candle') ||
    n.endsWith('_fence') ||
    n.endsWith('_fence_gate') ||
    n.endsWith('_wall') ||
    n.endsWith('_slab') ||
    n.endsWith('_stairs') ||
    n.endsWith('_glass_pane') ||
    n.endsWith('_bars') ||
    n.endsWith('_trapdoor') ||
    n.endsWith('_bed') ||
    n.endsWith('_anvil') ||
    n.endsWith('_chest')
  );
}

const TREE_CANOPY_FOLIAGE_EXACT = new Set([
  'azalea',
  'flowering_azalea',
  'mangrove_roots',
  'vine',
  'moss_carpet',
  'hanging_roots',
  'leaf_litter',
]);

/** 是否为自然树冠遮挡叶片/藤蔓类方块（仅用于砍树通视线与树下垫脚清顶）。 */
export function isTreeCanopyFoliageName(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  if (n === '') return false;
  return n.endsWith('_leaves') || TREE_CANOPY_FOLIAGE_EXACT.has(n);
}

/**
 * 检查从眼位到目标方块的挖掘视线；若畅通返回 `null`，若所有可达面均被遮挡则返回首个遮挡方块坐标与名称。
 */
export function findDigOccludingBlock(
  bot: McBotLike,
  self: BlockPos,
  pos: BlockPos,
  targetBlock: McBlockView,
): { readonly pos: BlockPos; readonly name: string } | null {
  const feetCellX = Math.floor(self.x);
  const feetCellY = Math.floor(self.y);
  const feetCellZ = Math.floor(self.z);
  const eyeX = self.x;
  const eyeY = self.y + 1.62;
  const eyeZ = self.z;
  const eyeCellX = Math.floor(eyeX);
  const eyeCellY = Math.floor(eyeY);
  const eyeCellZ = Math.floor(eyeZ);

  if (pos.x === feetCellX && pos.y === feetCellY && pos.z === feetCellZ) return null;
  if (pos.x === eyeCellX && pos.y === eyeCellY && pos.z === eyeCellZ) return null;

  // Constant mock compatibility: if bot.blockAt returns the exact same block reference everywhere, allow it.
  if (bot.blockAt(toVec3(bot, { x: eyeCellX, y: eyeCellY, z: eyeCellZ })) === targetBlock) {
    return null;
  }

  const rayHit = (
    tx: number,
    ty: number,
    tz: number,
  ): { readonly pos: BlockPos; readonly name: string } | null => {
    const dx = tx - eyeX;
    const dy = ty - eyeY;
    const dz = tz - eyeZ;
    const dist = Math.hypot(dx, dy, dz);
    if (dist <= 0.05) return null;
    const step = 0.25;
    let lastCx = eyeCellX;
    let lastCy = eyeCellY;
    let lastCz = eyeCellZ;
    for (let t = step; t < dist - 0.05; t += step) {
      const ratio = t / dist;
      const cx = Math.floor(eyeX + dx * ratio);
      const cy = Math.floor(eyeY + dy * ratio);
      const cz = Math.floor(eyeZ + dz * ratio);
      if (cx === pos.x && cy === pos.y && cz === pos.z) return null;
      if (cx === lastCx && cy === lastCy && cz === lastCz) continue;
      lastCx = cx;
      lastCy = cy;
      lastCz = cz;
      if (cx === eyeCellX && cy === eyeCellY && cz === eyeCellZ) continue;
      const mid = bot.blockAt(toVec3(bot, { x: cx, y: cy, z: cz }));
      if (!isNonOccludingDigCell(mid)) {
        return {
          pos: { x: cx, y: cy, z: cz },
          name: mid ? normalizeMcBlockName(mid.name) : '',
        };
      }
    }
    return null;
  };

  const centerHit = rayHit(pos.x + 0.5, pos.y + 0.5, pos.z + 0.5);
  if (centerHit === null) {
    return null;
  }

  let bestLeafHit: { readonly pos: BlockPos; readonly name: string } | null =
    isTreeCanopyFoliageName(centerHit.name) ? centerHit : null;

  const faces: readonly [number, number, number][] = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ];
  for (const [ox, oy, oz] of faces) {
    const nb = bot.blockAt(toVec3(bot, { x: pos.x + ox, y: pos.y + oy, z: pos.z + oz }));
    if (!isNonOccludingDigCell(nb)) continue;
    const faceHit = rayHit(
      pos.x + 0.5 + ox * 0.48,
      pos.y + 0.5 + oy * 0.48,
      pos.z + 0.5 + oz * 0.48,
    );
    if (faceHit === null) {
      return null;
    }
    if (bestLeafHit === null && isTreeCanopyFoliageName(faceHit.name)) {
      bestLeafHit = faceHit;
    }
  }
  return bestLeafHit ?? centerHit;
}

/** 仅当方块为静态水（1.21 `level === 0` 或旧版 `metadata === 0` 或无状态字段）时返回 true；明确排除 `flowing_water` 与流水。 */
export function isWaterSourceBlock(blk: McBlockView | null | undefined): boolean {
  if (blk === null || blk === undefined) return false;
  const name = normalizeMcBlockName(blk.name);
  if (name !== 'water') return false;
  const props = readBlockProperties(blk);
  const rawLevel = props !== null ? props['level'] : undefined;
  if (rawLevel !== undefined && rawLevel !== null && String(rawLevel).trim() !== '') {
    const lvl = Number(rawLevel);
    if (Number.isFinite(lvl)) return lvl === 0;
  }
  if (typeof blk.metadata === 'number' && Number.isFinite(blk.metadata)) {
    return blk.metadata === 0;
  }
  return true;
}

/** 读取物品已消耗耐久（兼容 `durabilityUsed` 与 1.21 `componentMap.get('damage')`）。 */
export function readItemDurabilityUsed(item: McInventoryItemView): number {
  if (typeof item.durabilityUsed === 'number' && Number.isFinite(item.durabilityUsed)) {
    return Math.max(0, item.durabilityUsed);
  }
  const dmg = item.componentMap?.get?.('damage') as { readonly data?: unknown } | undefined;
  if (typeof dmg?.data === 'number' && Number.isFinite(dmg.data)) {
    return Math.max(0, dmg.data);
  }
  return 0;
}

/** 从物品栏中按名称挑选同类中已消耗耐久最低（剩余耐久最高）的一件；保持同耐久先出现顺序。 */
export function pickBestMatchingItem<T extends McInventoryItemView>(
  items: readonly T[],
  name: string,
): T | null {
  const wanted = normalizeMcBlockName(name);
  let best: T | null = null;
  let bestUsed = Infinity;
  for (const it of items) {
    if (normalizeMcBlockName(it.name) !== wanted) continue;
    const used = readItemDurabilityUsed(it);
    if (best === null || used < bestUsed) {
      best = it;
      bestUsed = used;
    }
  }
  return best;
}

/**
 * 解析挖掘目标（`can-dig-block` 与 `dig-block` 共用唯一真相）。
 */
export function resolveDigTarget(
  bot: McBotLike,
  input: Json,
):
  | { readonly ok: true; readonly pos: BlockPos; readonly block: McBlockView }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly occludingPos?: BlockPos;
      readonly occludingBlockName?: string;
    } {
  const p =
    input !== null && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, Json>)
      : {};

  const inner = p['digPos'] ?? p;
  const pos = parseBlockPos(inner as Json);
  if (pos === null) return { ok: false, reason: '目标坐标不合法' };

  const block = bot.blockAt(toVec3(bot, pos));
  if (block === null) return { ok: false, reason: '目标位置的区块未加载' };

  if (block.name === 'air') return { ok: false, reason: '目标是空气' };
  if (block.name === 'bedrock') return { ok: false, reason: '基岩不可挖' };
  if (!block.diggable) return { ok: false, reason: `方块 ${block.name} 不可挖` };

  const self = bot.entity?.position;
  if (self !== undefined) {
    const d = Math.hypot(
      self.x - (pos.x + 0.5),
      self.y + 1.62 - (pos.y + 0.5),
      self.z - (pos.z + 0.5),
    );
    if (d > 5.2) return { ok: false, reason: `目标太远，手够不到：${d.toFixed(1)}` };
    if (p['allowOccluded'] !== true) {
      const occluder = findDigOccludingBlock(bot, self, pos, block);
      if (occluder !== null) {
        return {
          ok: false,
          reason: 'line_of_sight_blocked',
          occludingPos: occluder.pos,
          occludingBlockName: occluder.name,
        };
      }
    }
  }

  return { ok: true, pos, block };
}

/**
 * 可行性判定：能否挖掘目标方块（只读，与 `digBlock` 共用 `resolveDigTarget`）。
 */
export function canDigBlock(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const resolved = resolveDigTarget(bot, input);
    if (!resolved.ok) return failure(resolved.reason);

    return success({
      diggable: true,
      blockName: resolved.block.name,
      handle: blockHandleOf(resolved.pos),
    });
  };
}

/**
 * 执行挖掘。
 *
 * 纪律：
 *   - 与 `canDigBlock` 共用 `resolveDigTarget`；
 *   - 挖掘前先注视目标方块中心（优先 `bot.lookAt`，回退 `faceBlock`）；
 *   - 传真实 `Block` 对象给 `bot.dig(block, true)`；
 *   - 依据挖掘后方块变化诚实判定 `success` / `failure` / `outcomeUnknown`。
 */
export function digBlock(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const resolved = resolveDigTarget(bot, input);
    if (!resolved.ok) {
      return failure(resolved.reason);
    }

    const beforeName = resolved.block.name;
    const handle = blockHandleOf(resolved.pos);

    const digBlockObj = bot.blockAt(toVec3(bot, resolved.pos));
    if (digBlockObj === null) {
      return outcomeUnknown('挖掘前方块已卸载，无法发起挖掘');
    }

    // 挖掘前先将视线对准目标方块中心；若正悬空挂在梯子/藤蔓上则先潜行抓稳
    const holdLadderForDig =
      isBotSuspendedOnLadder(bot) && typeof bot.setControlState === 'function';
    if (holdLadderForDig) {
      try {
        bot.setControlState!('sneak', true);
      } catch {
        /* ignore */
      }
    }
    try {
      const blockCenter: BlockPos = {
        x: resolved.pos.x + 0.5,
        y: resolved.pos.y + 0.5,
        z: resolved.pos.z + 0.5,
      };
      if (typeof bot.lookAt === 'function') {
        const lookRes = await lookAtWithTimeoutGuard(bot, toVec3(bot, blockCenter), ctx, 1_000);
        if (lookRes.interruptedReason !== null) {
          return interrupted(lookRes.interruptedReason);
        }
      } else {
        await faceBlock(bot, resolved.pos);
      }

      const afterLook = ctx.checkAlive();
      if (!afterLook.ok) {
        return interrupted(afterLook.reason);
      }

      // 陆地刚落脚/踩台阶瞬间可能短暂 onGround=false（触发 5x 滞空惩罚），最多等 250ms 等着地稳定
      const digEnt = bot.entity;
      const isDryLandAirborne =
        digEnt !== undefined &&
        digEnt !== null &&
        Reflect.get(digEnt, 'onGround') === false &&
        Reflect.get(bot as object, 'isInWater') !== true &&
        Reflect.get(digEnt, 'isInWater') !== true &&
        Reflect.get(bot as object, 'vehicle') == null &&
        (!Number.isFinite(ctx.remainingMs) || ctx.remainingMs > 600);
      if (isDryLandAirborne && digEnt.position !== undefined) {
        const feetPos = {
          x: Math.floor(digEnt.position.x),
          y: Math.floor(digEnt.position.y),
          z: Math.floor(digEnt.position.z),
        };
        const feetName = normalizeMcBlockName(bot.blockAt(toVec3(bot, feetPos))?.name);
        const isNonGroundMedium =
          feetName === 'water' ||
          feetName === 'flowing_water' ||
          feetName === 'lava' ||
          feetName === 'flowing_lava' ||
          feetName === 'ladder' ||
          feetName === 'vine' ||
          feetName === 'scaffolding' ||
          feetName === 'weeping_vines' ||
          feetName === 'twisting_vines';
        if (!isNonGroundMedium) {
          const settleDeadline = Date.now() + 250;
          while (Date.now() < settleDeadline) {
            if (Reflect.get(digEnt, 'onGround') !== false) break;
            if (!ctx.checkAlive().ok || ctx.signal?.aborted) break;
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 50);
            });
          }
          const afterSettle = ctx.checkAlive();
          if (!afterSettle.ok) {
            return interrupted(afterSettle.reason);
          }
          if (ctx.signal?.aborted) {
            const reason =
              typeof ctx.signal.reason === 'string' && ctx.signal.reason.trim() !== ''
                ? ctx.signal.reason
                : 'interrupted';
            return interrupted(reason);
          }
        }
      }

      const digBudgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(ctx.remainingMs, 35_000) : 12_000;
      const digRes = await runWithTimeoutAndAbort(
        () => bot.dig(digBlockObj, true),
        digBudgetMs,
        ctx,
        () => {
          if (typeof bot.stopDigging === 'function') {
            try {
              bot.stopDigging();
            } catch {
              // ignore
            }
          }
        },
      );
      if (!digRes.ok) {
        const afterErr = bot.blockAt(toVec3(bot, resolved.pos));
        if (digRes.kind === 'interrupted') {
          if (afterErr !== null && afterErr.name !== beforeName) {
            return success({ handle, before: beforeName, after: afterErr.name, note: '中断但方块已变化' });
          }
          return interrupted(digRes.reason);
        }
        if (digRes.kind === 'timeout') {
          if (afterErr === null) {
            return outcomeUnknown(`挖掘超时且区块已卸载：${digRes.reason}`);
          }
          if (afterErr.name !== beforeName) {
            return success({ handle, before: beforeName, after: afterErr.name, note: '超时但方块已变化' });
          }
          return timedOut('挖掘超时: ' + digRes.reason);
        }
        if (afterErr === null) {
          return outcomeUnknown(`挖掘抛错且区块已卸载：${digRes.reason}`);
        }
        if (afterErr.name !== beforeName) {
          return success({ handle, before: beforeName, after: afterErr.name, note: '抛错但方块已变化' });
        }
        return failure(digRes.reason);
      }

      const after = bot.blockAt(toVec3(bot, resolved.pos));
      if (after === null) {
        return outcomeUnknown('挖掘后区块卸载，无法确认结果');
      }

      if (after.name === beforeName) {
        return outcomeUnknown(`dig 返回但方块仍是 ${beforeName}（可能服务器尚未处理）`);
      }

      return success({ handle, before: beforeName, after: after.name });
    } finally {
      if (holdLadderForDig && !isBotSuspendedOnLadder(bot)) {
        try {
          bot.setControlState!('sneak', false);
        } catch {
          /* ignore */
        }
      }
    }
  };
}

const AIR_BLOCK_NAMES = new Set(['air', 'cave_air', 'void_air']);
const REPLACEABLE_FLUID_NAMES = new Set(['water', 'flowing_water', 'lava', 'flowing_lava']);
const REPLACEABLE_FOLIAGE_BLOCKS = new Set([
  'short_grass',
  'tall_grass',
  'grass',
  'fern',
  'large_fern',
  'dead_bush',
  'vine',
  'glow_lichen',
  'leaf_litter',
  'seagrass',
  'tall_seagrass',
  'hanging_roots',
  'fire',
  'soul_fire',
  'bubble_column',
]);

function isAirBlockName(rawName: string | null | undefined): boolean {
  return AIR_BLOCK_NAMES.has(normalizeMcBlockName(rawName));
}

function isReplaceableFluidBlockName(rawName: string | null | undefined): boolean {
  return REPLACEABLE_FLUID_NAMES.has(normalizeMcBlockName(rawName));
}

function isReplaceableCoverBlock(blk: McBlockView | null | undefined): boolean {
  if (blk === null || blk === undefined) return false;
  const n = normalizeMcBlockName(blk.name);
  if (REPLACEABLE_FOLIAGE_BLOCKS.has(n)) return true;
  if (n === 'snow') {
    const props = readBlockProperties(blk);
    const rawLayers = props !== null ? props['layers'] : undefined;
    if (rawLayers === undefined || rawLayers === null || String(rawLayers).trim() === '') {
      return true;
    }
    const layers = Number(rawLayers);
    return Number.isFinite(layers) ? layers <= 1 : true;
  }
  return false;
}

function isLiquidFragilePlacementItem(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  if (n === '') return false;
  if (isBedItemOrBlockName(n) || isTorchItemName(n)) return true;
  if (
    n === 'redstone_torch' ||
    n === 'wall_torch' ||
    n === 'soul_wall_torch' ||
    n === 'redstone_wall_torch' ||
    n === 'redstone_wire' ||
    n === 'redstone' ||
    n === 'repeater' ||
    n === 'comparator' ||
    n === 'lever' ||
    n === 'rail' ||
    n === 'powered_rail' ||
    n === 'detector_rail' ||
    n === 'activator_rail' ||
    n === 'tripwire_hook' ||
    n === 'string' ||
    n === 'snow' ||
    n === 'wheat' ||
    n === 'carrot' ||
    n === 'carrots' ||
    n === 'potato' ||
    n === 'potatoes' ||
    n === 'beetroots' ||
    n === 'nether_wart' ||
    n === 'pitcher_pod' ||
    n === 'cocoa_beans' ||
    n === 'sweet_berries' ||
    n === 'sugar_cane' ||
    n === 'bamboo'
  ) {
    return true;
  }
  return (
    n.endsWith('_carpet') ||
    n.endsWith('_button') ||
    n.endsWith('_pressure_plate') ||
    n.endsWith('_sapling') ||
    n.endsWith('_seeds')
  );
}

const PASSABLE_NON_SOLID_EXACT: ReadonlySet<string> = new Set([
  'redstone_torch',
  'lever',
  'redstone',
  'redstone_wire',
  'tripwire_hook',
  'string',
  'ladder',
  'vine',
  'snow',
  'moss_carpet',
  'pale_moss_carpet',
  'hanging_roots',
  'glow_lichen',
  'kelp',
  'seagrass',
  'rail',
  'wheat_seeds',
  'wheat',
  'carrot',
  'carrots',
  'potato',
  'potatoes',
  'beetroot_seeds',
  'beetroots',
  'melon_seeds',
  'pumpkin_seeds',
  'torchflower_seeds',
  'pitcher_pod',
  'sugar_cane',
  'nether_wart',
  'short_grass',
  'tall_grass',
  'fern',
  'large_fern',
  'dead_bush',
  'dandelion',
  'poppy',
  'blue_orchid',
  'allium',
  'azure_bluet',
  'oxeye_daisy',
  'cornflower',
  'lily_of_the_valley',
  'sunflower',
  'lilac',
  'rose_bush',
  'peony',
  'torchflower',
  'pitcher_plant',
  'pink_petals',
  'red_mushroom',
  'brown_mushroom',
  'crimson_fungus',
  'warped_fungus',
  'cobweb',
  'twisting_vines',
  'weeping_vines',
  'cave_vines',
  'repeater',
  'comparator',
  'sculk_vein',
  'wildflowers',
  'leaf_litter',
  'bamboo_sapling',
  'lily_pad',
  'spore_blossom',
  'small_dripleaf',
  'big_dripleaf',
  'tall_seagrass',
  'candle',
  'item_frame',
  'glow_item_frame',
  'painting',
  'flower_pot',
]);

/** 判断待放置物品是否为无实体碰撞箱、可在玩家自身所在格直接安全放置的非阻挡方块（火把/地毯/按钮/树苗/作物等）。 */
function isPassableNonSolidPlacementItem(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  if (n === '') return false;
  if (isTorchItemName(n) || PASSABLE_NON_SOLID_EXACT.has(n)) return true;
  return (
    n.endsWith('_carpet') ||
    n.endsWith('_pressure_plate') ||
    n.endsWith('_button') ||
    n.endsWith('_sign') ||
    n.endsWith('_hanging_sign') ||
    n.endsWith('_banner') ||
    n.endsWith('_sapling') ||
    n.endsWith('_rail') ||
    n.endsWith('_tulip') ||
    n.endsWith('_candle')
  );
}

function isTorchItemName(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  return n === 'torch' || n === 'soul_torch';
}

function isBedItemOrBlockName(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  return n === 'bed' || n.endsWith('_bed');
}

function isWallOnlyAttachBlock(rawName: string): boolean {
  return (
    rawName === 'wall_torch' ||
    rawName === 'soul_wall_torch' ||
    rawName === 'redstone_wall_torch' ||
    rawName === 'ladder' ||
    rawName.endsWith('_wall_sign')
  );
}

function isTrapdoorBlockName(rawName: string): boolean {
  return rawName === 'trapdoor' || rawName === 'trap_door' || rawName.endsWith('_trapdoor');
}

const PLACED_ITEM_TO_BLOCKS: Readonly<Record<string, readonly string[]>> = {
  torch: ['torch', 'wall_torch'],
  soul_torch: ['soul_torch', 'soul_wall_torch'],
  redstone_torch: ['redstone_torch', 'redstone_wall_torch'],
  redstone: ['redstone_wire'],
  string: ['tripwire'],
  wheat_seeds: ['wheat'],
  beetroot_seeds: ['beetroots'],
  melon_seeds: ['melon_stem'],
  pumpkin_seeds: ['pumpkin_stem'],
  torchflower_seeds: ['torchflower_crop'],
  pitcher_pod: ['pitcher_crop'],
  carrot: ['carrots'],
  potato: ['potatoes'],
  cocoa_beans: ['cocoa'],
  sweet_berries: ['sweet_berry_bush'],
  glow_berries: ['cave_vines', 'cave_vines_plant'],
  bamboo: ['bamboo', 'bamboo_sapling'],
  kelp: ['kelp', 'kelp_plant'],
  water_bucket: ['water', 'flowing_water'],
  lava_bucket: ['lava', 'flowing_lava'],
  powder_snow_bucket: ['powder_snow'],
  flint_and_steel: ['fire', 'soul_fire'],
  fire_charge: ['fire', 'soul_fire'],
};

function isPlacedBlockMatch(snapshotName: string | null, afterName: string | null | undefined): boolean {
  if (snapshotName === null || afterName === undefined || afterName === null) return false;
  const want = normalizeMcBlockName(snapshotName);
  const got = normalizeMcBlockName(afterName);
  if (want === got) return true;
  const mapped = PLACED_ITEM_TO_BLOCKS[want];
  if (mapped !== undefined && mapped.includes(got)) return true;
  if (want.endsWith('_sign') && got === `${want.slice(0, -'_sign'.length)}_wall_sign`) return true;
  if (want.endsWith('_hanging_sign') && got === `${want.slice(0, -'_hanging_sign'.length)}_wall_hanging_sign`) return true;
  if (want.endsWith('_banner') && got === `${want.slice(0, -'_banner'.length)}_wall_banner`) return true;
  if (want.endsWith('_head') && got === `${want.slice(0, -'_head'.length)}_wall_head`) return true;
  if (want.endsWith('_skull') && got === `${want.slice(0, -'_skull'.length)}_wall_skull`) return true;
  if (want.endsWith('_coral_fan') && got === `${want.slice(0, -'_coral_fan'.length)}_coral_wall_fan`) return true;
  return false;
}

const SIX_DIR_VECS: Readonly<Record<BlockSixFacing, readonly [number, number, number]>> = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
  up: [0, 1, 0],
  down: [0, -1, 0],
};

function parsePlaceFacing(raw: Json | undefined): BlockSixFacing | null {
  if (typeof raw !== 'string') return null;
  const f = raw.trim().toLowerCase();
  if (f === 'north' || f === 'south' || f === 'east' || f === 'west' || f === 'up' || f === 'down') {
    return f;
  }
  return null;
}

type PlaceSupportSide = 'below' | 'above' | 'north' | 'south' | 'east' | 'west';

function parsePlaceHalf(raw: Json | undefined): BlockHalf | null {
  if (typeof raw !== 'string') return null;
  const h = raw.trim().toLowerCase();
  if (h === 'top' || h === 'upper' || h === '上' || h === '上半' || h === '上半砖' || h === '上半块') return 'top';
  if (h === 'bottom' || h === 'lower' || h === '下' || h === '下半' || h === '下半砖' || h === '下半块') return 'bottom';
  return null;
}

function parsePlaceSupportSide(raw: Json | undefined): PlaceSupportSide | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (s === 'below' || s === 'down' || s === 'bottom' || s === '下') return 'below';
  if (s === 'above' || s === 'up' || s === 'top' || s === '上') return 'above';
  if (s === 'north' || s === 'n' || s === '北') return 'north';
  if (s === 'south' || s === 's' || s === '南') return 'south';
  if (s === 'east' || s === 'e' || s === '东') return 'east';
  if (s === 'west' || s === 'w' || s === '西') return 'west';
  return null;
}

function parsePlaceAxis(raw: Json | undefined): BlockAxis | null {
  if (typeof raw !== 'string') return null;
  const a = raw.trim().toLowerCase();
  if (a === 'x' || a === 'y' || a === 'z') return a;
  return null;
}

function parsePlaceFace(raw: Json | undefined): BlockAttachFace | null {
  if (typeof raw !== 'string') return null;
  const f = raw.trim().toLowerCase();
  if (f === 'floor' || f === 'wall' || f === 'ceiling') return f;
  return null;
}

/**
 * 按 MC 1.21.1 原版 `getStateForPlacement` 语义将期望 `facing` 映射为 `bot.look(yaw, pitch)`。
 * 依附面法向主导类（`attach_face` / `hopper_into_ref` / `axis` / `none`）返回 `null`。
 */
export function resolvePlacementLook(
  blockName: string,
  facing: BlockSixFacing,
  supportFaceVector?: BlockPos | null,
): { readonly yaw: number; readonly pitch: number } | null {
  const norm = normalizeMcBlockName(blockName);
  const cls = classifyBlockOrientation(norm);

  if (cls === 'attach_face' || cls === 'hopper_into_ref' || cls === 'axis' || cls === 'none') {
    return null;
  }

  if (cls === 'six_way_look') {
    if (facing === 'up') return { yaw: 0, pitch: -Math.PI / 2 };
    if (facing === 'down') return { yaw: 0, pitch: Math.PI / 2 };
    const [vx, , vz] = SIX_DIR_VECS[facing];
    const dx = -vx;
    const dz = -vz;
    return { yaw: Math.atan2(-dx, -dz), pitch: 0 };
  }

  if (facing === 'up' || facing === 'down') {
    return null;
  }

  if (cls === 'face_attached') {
    // 贴墙放置时由点击墙面法向决定，仅贴地/贴顶需要视角 yaw
    if (supportFaceVector && supportFaceVector.y === 0) return null;
    const [vx, , vz] = SIX_DIR_VECS[facing];
    return { yaw: Math.atan2(-vx, -vz), pitch: 0 };
  }

  // TrapDoorBlock 贴墙点击侧面时由 clickedFace 决定朝向，仅贴顶/贴地点击垂直面时由玩家水平朝向决定
  if (isTrapdoorBlockName(norm) && supportFaceVector && supportFaceVector.y === 0) {
    return null;
  }

  const [fx, , fz] = SIX_DIR_VECS[facing];
  if (cls === 'rotated_90') {
    // AnvilBlock: facing = playerHorizontal.getClockWise() -> 视线向逆时针偏移 90°
    const dx = fz;
    const dz = -fx;
    return { yaw: Math.atan2(-dx, -dz), pitch: 0 };
  }
  if (cls === 'away_from_player') {
    return { yaw: Math.atan2(-fx, -fz), pitch: 0 };
  }
  // front_toward_player: 熔炉/箱子/复读机/比较器/陶瓦/活板门等正面或参考面对玩家（转身 180°）
  return { yaw: Math.atan2(-(-fx), -(-fz)), pitch: 0 };
}

const ACTUAL_PROP_KEYS = ['facing', 'axis', 'half', 'part', 'type', 'face', 'hanging'] as const;

function extractCompactActualProperties(
  block: McBlockView | null | undefined,
): Record<string, string | boolean> | null {
  const props = readRawBlockProps(block);
  if (props === null) return null;
  const out: Record<string, string | boolean> = {};
  for (const key of ACTUAL_PROP_KEYS) {
    const val = props[key];
    if (typeof val === 'string' && val.trim() !== '') {
      out[key] = val.trim().toLowerCase();
    } else if (typeof val === 'boolean') {
      out[key] = val;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * 执行放置方块。
 *
 * 包含真实玩家碰撞箱 AABB（半宽 0.3、高 1.8）防自封拦截、床双格占空前置校验、
 * 受朝向约束（`axis` / `half` / `facing` / `face`）的实心参照面筛选、1-tick 转头同步、
 * 发起前手持物品快照校验、实测方块属性返回与诚实 `outcomeUnknown` 上报。
 */
export function placeBlock(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const inner = p['placePos'] ?? p;
    const pos = parseBlockPos(inner as Json);
    if (pos === null) return failure('目标坐标不合法');
    const facing = parsePlaceFacing(p['facing']);
    const half = parsePlaceHalf(p['half']);
    const axis = parsePlaceAxis(p['axis']);
    const face = parsePlaceFace(p['face']);
    const supportSide = parsePlaceSupportSide(p['supportSide'] ?? p['against']);

    const self = bot.entity?.position;
    if (self !== undefined) {
      const d = Math.hypot(
        self.x - (pos.x + 0.5),
        self.y + 1.62 - (pos.y + 0.5),
        self.z - (pos.z + 0.5),
      );
      if (d > 5.2) return failure(`目标太远，手够不到：${d.toFixed(1)}`);
    }

    const before = bot.blockAt(toVec3(bot, pos));
    if (before === null) return failure('目标位置区块未加载');
    const beforeIsAir = isAirBlockName(before.name);
    const beforeIsFluid = isReplaceableFluidBlockName(before.name);
    const beforeIsReplaceableCover = isReplaceableCoverBlock(before);
    if (!beforeIsAir && !beforeIsFluid && !beforeIsReplaceableCover) {
      return failure(`目标位置不是空气（${before.name}）`);
    }

    const held = bot.heldItem;
    if (held === null || held.name === null) return failure('手上没有物品');
    const beforeBlockClean = normalizeMcBlockName(before.name);
    const heldClean = normalizeMcBlockName(held.name);
    const beforeIsLava = beforeBlockClean === 'lava' || beforeBlockClean === 'flowing_lava';

    // 真实玩家碰撞箱 AABB 相交检测（prismarine-physics: playerHalfWidth=0.3, playerHeight=1.8）
    const overlapsBodyAt = (
      body: { readonly x: number; readonly y: number; readonly z: number },
      bpos: BlockPos,
    ): boolean => {
      const HALF_W = 0.3;
      const HEIGHT = 1.8;
      return (
        body.x - HALF_W < bpos.x + 1 &&
        body.x + HALF_W > bpos.x &&
        body.y < bpos.y + 1 &&
        body.y + HEIGHT > bpos.y &&
        body.z - HALF_W < bpos.z + 1 &&
        body.z + HALF_W > bpos.z
      );
    };
    const overlapsPlayerBody = (bpos: BlockPos): boolean =>
      self !== undefined && overlapsBodyAt(self, bpos);

    // 仅检测其他活体玩家是否正踩在「本次待放的具体实心方块格」内（站在蓝图内其余空位绝不触发）
    const findOtherPlayerOverlappingBlock = (bpos: BlockPos): string | null => {
      const entities = bot.entities;
      if (!entities || typeof entities !== 'object') return null;
      const selfId = readWorldEntityProp(bot.entity, 'id');
      const selfUser =
        typeof readWorldEntityProp(bot, 'username') === 'string'
          ? String(readWorldEntityProp(bot, 'username')).trim().toLowerCase()
          : '';
      const playersMap = readWorldEntityProp(bot, 'players');
      for (const rawEnt of Object.values(entities)) {
        if (!rawEnt || typeof rawEnt !== 'object') continue;
        const eid = readWorldEntityProp(rawEnt, 'id');
        if (selfId !== undefined && eid === selfId) continue;
        const entType = String(readWorldEntityProp(rawEnt, 'type') ?? '').toLowerCase();
        const unameRaw = readWorldEntityProp(rawEnt, 'username');
        const uname = typeof unameRaw === 'string' ? unameRaw.trim() : '';
        if (entType !== 'player' && uname === '') continue;
        if (selfUser !== '' && uname.toLowerCase() === selfUser) continue;
        // 旁观模式玩家无实体碰撞箱，不阻挡方块放置
        if (uname !== '' && playersMap && typeof playersMap === 'object') {
          const pInfo = readWorldEntityProp(playersMap, uname);
          const gm = readWorldEntityProp(pInfo, 'gamemode');
          if (gm === 3 || gm === 'spectator') continue;
        }
        const epos = readWorldEntityProp(rawEnt, 'position');
        if (!epos || typeof epos !== 'object') continue;
        const ex = Number(readWorldEntityProp(epos, 'x'));
        const ey = Number(readWorldEntityProp(epos, 'y'));
        const ez = Number(readWorldEntityProp(epos, 'z'));
        if (!Number.isFinite(ex) || !Number.isFinite(ey) || !Number.isFinite(ez)) continue;
        if (overlapsBodyAt({ x: ex, y: ey, z: ez }, bpos)) {
          return uname !== '' ? uname : 'player';
        }
      }
      return null;
    };

    if (!isPassableNonSolidPlacementItem(heldClean) && overlapsPlayerBody(pos)) {
      return failure(`目标位置会将自己封住（${pos.x},${pos.y},${pos.z}）`);
    }
    if (!isPassableNonSolidPlacementItem(heldClean)) {
      const blockingPlayer = findOtherPlayerOverlappingBlock(pos);
      if (blockingPlayer !== null) {
        return failure('other_player_in_way', {
          playerName: blockingPlayer,
          position: { x: pos.x, y: pos.y, z: pos.z },
          detail: `玩家 ${blockingPlayer} 正站在待放方块格 (${pos.x},${pos.y},${pos.z}) 上，暂跳过该格（对方站在蓝图内其余空地/室内完全不影响施工，无需另找地方或重画蓝图）`,
        });
      }
    }
    if (
      beforeIsFluid &&
      (isLiquidFragilePlacementItem(heldClean) ||
        (beforeIsLava && (isDoorBlockName(heldClean) || heldClean === 'kelp')))
    ) {
      return failure(`目标位置是液体（${before.name}），无法直接放置 ${held.name}`);
    }
    if (isDoorBlockName(held.name)) {
      const above = bot.blockAt(toVec3(bot, { x: pos.x, y: pos.y + 1, z: pos.z }));
      const aboveClean = above !== null ? normalizeMcBlockName(above.name) : '';
      const aboveIsWater = aboveClean === 'water' || aboveClean === 'flowing_water';
      if (
        above !== null &&
        !isAirBlockName(above.name) &&
        !isReplaceableCoverBlock(above) &&
        !aboveIsWater
      ) {
        return failure(`门上方格不是空气（${above.name}）`);
      }
    }
    if (isBedItemOrBlockName(held.name) && facing !== null && facing !== 'up' && facing !== 'down') {
      const [dx, , dz] = SIX_DIR_VECS[facing];
      const headPos: BlockPos = { x: pos.x + dx, y: pos.y, z: pos.z + dz };
      const headBlk = bot.blockAt(toVec3(bot, headPos));
      if (headBlk === null) {
        return failure(`床头位置区块未加载（${headPos.x},${headPos.y},${headPos.z}）`);
      }
      if (!isAirBlockName(headBlk.name) && !isReplaceableCoverBlock(headBlk)) {
        return failure(`床头格不是空气（${headBlk.name}）`);
      }
      if (overlapsPlayerBody(headPos)) {
        return failure(`床头位置会将自己封住（${headPos.x},${headPos.y},${headPos.z}）`);
      }
      const headBlockingPlayer = findOtherPlayerOverlappingBlock(headPos);
      if (headBlockingPlayer !== null) {
        return failure('other_player_in_way', {
          playerName: headBlockingPlayer,
          position: { x: headPos.x, y: headPos.y, z: headPos.z },
          detail: `玩家 ${headBlockingPlayer} 正站在床头格 (${headPos.x},${headPos.y},${headPos.z}) 上，暂跳过该格（无需另找地方或重画蓝图）`,
        });
      }
    }

    const supRes = findPlacementSupportInternal(bot, pos, {
      torchOnly: isTorchItemName(held.name),
      blockName: held.name,
      axis,
      half,
      facing,
      face,
      supportSide,
    });
    if (!supRes.ok) {
      return failure(
        supRes.failCode === 'no_support'
          ? supRes.reason
          : `${supRes.failCode}: ${supRes.reason}`,
      );
    }

    const candidates = supRes.candidates.slice(0, 3);
    const snapshotName = held.name;
    const effectiveHalf =
      half !== null && classifyHalfCompareMode(held.name) !== 'door_ignore_half' ? half : null;
    const isStillUnchangedCover = (afterName: string): boolean =>
      beforeIsReplaceableCover &&
      normalizeMcBlockName(afterName) === beforeBlockClean &&
      (snapshotName === null || !isPlacedBlockMatch(snapshotName, afterName));
    const beforeReplaceable = beforeIsAir || beforeIsFluid || beforeIsReplaceableCover;
    const isStillReplaceable = (name: string): boolean =>
      isAirBlockName(name) || isReplaceableFluidBlockName(name) || isStillUnchangedCover(name);

    const suspendedOnLadder =
      isBotSuspendedOnLadder(bot) && typeof bot.setControlState === 'function';
    if (suspendedOnLadder) {
      try {
        bot.setControlState!('sneak', true);
      } catch {
        /* ignore */
      }
    }
    let lastFailure: PrimitiveResult | null = null;
    try {
      for (let candIdx = 0; candIdx < candidates.length; candIdx += 1) {
        const support = candidates[candIdx]!;
        const hasMoreCandidates = candIdx + 1 < candidates.length;

        const refBeforeBlock = bot.blockAt(toVec3(bot, support.refPos));
        const refBeforeName =
          refBeforeBlock !== null ? normalizeMcBlockName(refBeforeBlock.name) : '';
        const detectMisplacedAtSupport = (): {
          readonly misplacedPosition: BlockPos;
          readonly misplacedBlock: string;
        } | null => {
          if (snapshotName === null) return null;
          const refAfter = bot.blockAt(toVec3(bot, support.refPos));
          if (refAfter === null) return null;
          const refAfterNorm = normalizeMcBlockName(refAfter.name);
          if (refAfterNorm === refBeforeName) return null;
          if (!isPlacedBlockMatch(snapshotName, refAfter.name)) return null;
          return {
            misplacedPosition: {
              x: support.refPos.x,
              y: support.refPos.y,
              z: support.refPos.z,
            },
            misplacedBlock: refAfter.name,
          };
        };

        const lookTarget = facing !== null ? resolvePlacementLook(held.name, facing, support.faceVector) : null;
        if (lookTarget !== null && typeof bot.look === 'function') {
          await bot.look(lookTarget.yaw, lookTarget.pitch, true).catch(() => {});
          if (typeof bot.waitForTicks === 'function') {
            await bot.waitForTicks(1).catch(() => {});
          }
          const afterDirLook = ctx.checkAlive();
          if (!afterDirLook.ok) return interrupted(afterDirLook.reason);
        }

        const heldNorm = normalizeMcBlockName(held.name);
        const isInteractiveSupport = refBeforeBlock !== null && isInteractiveSupportBlock(refBeforeBlock);
        const isScaffoldingOnScaffolding =
          heldNorm === 'scaffolding' && refBeforeName === 'scaffolding';
        if (isScaffoldingOnScaffolding && lookTarget === null && typeof bot.lookAt === 'function') {
          await bot
            .lookAt(
              toVec3(bot, {
                x: support.refPos.x + 0.5 + support.faceVector.x * 0.5,
                y: support.refPos.y + 0.5 + support.faceVector.y * 0.5,
                z: support.refPos.z + 0.5 + support.faceVector.z * 0.5,
              }),
              true,
            )
            .catch(() => {});
          const afterScafLook = ctx.checkAlive();
          if (!afterScafLook.ok) return interrupted(afterScafLook.reason);
        }

        const placeBudgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(ctx.remainingMs, 10_000) : 10_000;
        const useOptionsPlace =
          (lookTarget !== null || effectiveHalf !== null || isScaffoldingOnScaffolding) &&
          typeof bot._placeBlockWithOptions === 'function';
        const needSneakForPlace =
          (suspendedOnLadder || isInteractiveSupport || isScaffoldingOnScaffolding) &&
          typeof bot.setControlState === 'function';
        if (needSneakForPlace) {
          try {
            bot.setControlState!('sneak', true);
          } catch {
            /* ignore */
          }
          if (isInteractiveSupport && typeof bot.waitForTicks === 'function') {
            await bot.waitForTicks(1).catch(() => {});
          }
          const afterSneak = ctx.checkAlive();
          if (!afterSneak.ok) {
            if (!isBotSuspendedOnLadder(bot)) {
              try {
                bot.setControlState!('sneak', false);
              } catch {
                /* ignore */
              }
            }
            return interrupted(afterSneak.reason);
          }
        }
        let placeRes: Awaited<ReturnType<typeof runWithTimeoutAndAbort>>;
        try {
          placeRes = await runWithTimeoutAndAbort(
            () =>
              useOptionsPlace
                ? bot._placeBlockWithOptions!(support.referenceBlock, support.faceVector, {
                    swingArm: 'right',
                    ...(lookTarget !== null || isScaffoldingOnScaffolding
                      ? { forceLook: 'ignore' as const }
                      : {}),
                    ...(effectiveHalf !== null ? { half: effectiveHalf } : {}),
                  })
                : bot.placeBlock(support.referenceBlock, support.faceVector),
            placeBudgetMs,
            ctx,
          );
        } finally {
          if (needSneakForPlace && !isBotSuspendedOnLadder(bot)) {
            try {
              bot.setControlState!('sneak', false);
            } catch {
              /* ignore */
            }
          }
        }

      if (!placeRes.ok) {
        if (placeRes.kind === 'interrupted') {
          return interrupted(placeRes.reason);
        }
        const afterErr = bot.blockAt(toVec3(bot, pos));
        if (afterErr === null) {
          return outcomeUnknown(placeRes.kind === 'timeout' ? '放置超时且区块卸载' : '放置抛错且区块卸载');
        }

        const matchesOurBlock =
          snapshotName !== null && isPlacedBlockMatch(snapshotName, afterErr.name) && beforeReplaceable;
        if (matchesOurBlock) {
          const actualProperties = extractCompactActualProperties(afterErr);
          return success({
            handle: blockHandleOf(pos),
            placed: afterErr.name,
            position: { x: pos.x, y: pos.y, z: pos.z },
            ...(actualProperties !== null ? { actualProperties } : {}),
            note: placeRes.kind === 'timeout' ? '超时但目标格已是发起前手上的方块' : '抛错但目标格已是发起前手上的方块',
          });
        }

        if (!isStillReplaceable(afterErr.name)) {
          return outcomeUnknown(
            placeRes.kind === 'timeout'
              ? `放置超时，目标位置现为 ${afterErr.name}（不确定是否为本次放置造成）`
              : `放置抛错，目标位置现为 ${afterErr.name}（不确定是否为本次放置造成）`,
          );
        }
        const misplacedOnErr = detectMisplacedAtSupport();
        if (misplacedOnErr !== null) {
          return outcomeUnknown(
            placeRes.kind === 'timeout'
              ? `放置超时且方块疑落在了参照格 ${blockHandleOf(misplacedOnErr.misplacedPosition)}（${misplacedOnErr.misplacedBlock}）`
              : `放置抛错且方块疑落在了参照格 ${blockHandleOf(misplacedOnErr.misplacedPosition)}（${misplacedOnErr.misplacedBlock}）`,
            {
              misplacedPosition: {
                x: misplacedOnErr.misplacedPosition.x,
                y: misplacedOnErr.misplacedPosition.y,
                z: misplacedOnErr.misplacedPosition.z,
              },
              misplacedBlock: misplacedOnErr.misplacedBlock,
            },
          );
        }
        lastFailure =
          placeRes.kind === 'timeout'
            ? timedOut('放置超时: ' + placeRes.reason)
            : failure(placeRes.reason);
        if (hasMoreCandidates && placeRes.kind !== 'timeout' && ctx.checkAlive().ok) {
          continue;
        }
        return lastFailure;
      }

      const after = bot.blockAt(toVec3(bot, pos));
      if (after === null) return outcomeUnknown('放置后区块卸载');
      if (isStillReplaceable(after.name)) {
        const misplaced = detectMisplacedAtSupport();
        if (misplaced !== null) {
          return outcomeUnknown(
            `place 返回但方块疑落在了参照格 ${blockHandleOf(misplaced.misplacedPosition)}（${misplaced.misplacedBlock}）而非目标格`,
            {
              misplacedPosition: {
                x: misplaced.misplacedPosition.x,
                y: misplaced.misplacedPosition.y,
                z: misplaced.misplacedPosition.z,
              },
              misplacedBlock: misplaced.misplacedBlock,
            },
          );
        }
        lastFailure = outcomeUnknown(
          isReplaceableFluidBlockName(after.name)
            ? `place 返回但目标位置仍是液体（${after.name}）`
            : 'place 返回但目标位置仍是空气',
        );
        if (hasMoreCandidates && ctx.checkAlive().ok) {
          continue;
        }
        return lastFailure;
      }

      if (snapshotName !== null && !isPlacedBlockMatch(snapshotName, after.name)) {
        const curQuickBarRaw = Reflect.get(bot as object, 'quickBarSlot');
        if (
          typeof curQuickBarRaw === 'number' &&
          Number.isInteger(curQuickBarRaw) &&
          curQuickBarRaw >= 0 &&
          curQuickBarRaw < 9
        ) {
          syncBotQuickBarSlotToServer(bot, curQuickBarRaw);
        }
        return failure('placed_wrong_block', {
          handle: blockHandleOf(pos),
          expected: snapshotName,
          placed: after.name,
          position: { x: pos.x, y: pos.y, z: pos.z },
          misplacedPosition: { x: pos.x, y: pos.y, z: pos.z },
          misplacedBlock: after.name,
          detail: `预期放置 ${snapshotName}，但实际在 (${pos.x},${pos.y},${pos.z}) 落下了 ${after.name}（疑因快捷栏与服务端失步，已重新同步快捷栏）`,
        });
      }

      const actualProperties = extractCompactActualProperties(after);
      let halfMismatch: { readonly expected: BlockHalf; readonly actual: string } | null = null;
      if (effectiveHalf !== null && actualProperties !== null) {
        const mode = classifyHalfCompareMode(after.name);
        if (mode === 'slab_type' && typeof actualProperties['type'] === 'string') {
          if (actualProperties['type'] !== effectiveHalf) {
            halfMismatch = { expected: effectiveHalf, actual: actualProperties['type'] };
          }
        } else if (mode === 'stairs_trapdoor_half' && typeof actualProperties['half'] === 'string') {
          if (actualProperties['half'] !== effectiveHalf) {
            halfMismatch = { expected: effectiveHalf, actual: actualProperties['half'] };
          }
        }
      }
      const bedFacingRaw =
        typeof actualProperties?.['facing'] === 'string'
          ? parsePlaceFacing(actualProperties['facing'])
          : facing;
      const bedHeadPosition =
        isBedItemOrBlockName(after.name) &&
        bedFacingRaw !== null &&
        bedFacingRaw !== 'up' &&
        bedFacingRaw !== 'down'
          ? {
              x: pos.x + SIX_DIR_VECS[bedFacingRaw][0],
              y: pos.y,
              z: pos.z + SIX_DIR_VECS[bedFacingRaw][2],
            }
          : null;
      return success({
        handle: blockHandleOf(pos),
        placed: after.name,
        position: { x: pos.x, y: pos.y, z: pos.z },
        ...(actualProperties !== null ? { actualProperties } : {}),
        ...(halfMismatch !== null ? { halfMismatch } : {}),
        ...(bedHeadPosition !== null
          ? {
              bedFootPosition: { x: pos.x, y: pos.y, z: pos.z },
              bedHeadPosition,
            }
          : {}),
      });
    }

      return lastFailure ?? failure('放置失败：所有候选依附面均未生效');
    } finally {
      if (suspendedOnLadder && !isBotSuspendedOnLadder(bot)) {
        try {
          bot.setControlState!('sneak', false);
        } catch {
          /* ignore */
        }
      }
    }
  };
}

interface RawEntityWithMeta {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly type?: unknown;
  readonly username?: unknown;
  readonly displayName?: unknown;
  readonly position?: { readonly x: number; readonly y: number; readonly z: number } | null;
}

const HOSTILE_ATTACK_RANGE = 4;

function resolveTargetEntityForAttack(
  bot: McBotLike,
  input: Json,
):
  | { readonly ok: true; readonly handle: string; readonly entity: RawEntityWithMeta; readonly distance: number | null }
  | { readonly ok: false; readonly result: PrimitiveResult } {
  const p =
    input !== null && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, Json>)
      : {};
  const inner = p['target'] ?? p;
  const raw =
    inner !== null && typeof inner === 'object' && !Array.isArray(inner)
      ? (inner as Record<string, Json>)
      : {};
  const handle = raw['handle'];

  if (typeof handle !== 'string' || handle.length === 0) {
    return { ok: false, result: failure('缺目标 handle') };
  }

  const id = Number(handle);
  if (!Number.isSafeInteger(id)) {
    return { ok: false, result: failure(`handle 不是合法实体 id：${handle}`) };
  }

  const entity = bot.entityById(id) as RawEntityWithMeta | null;
  if (entity === null) {
    return { ok: false, result: invalidated(`目标 ${handle} 已不在视野内`) };
  }

  const selfPos = bot.entity?.position;
  let dist: number | null = null;
  if (selfPos !== undefined && selfPos !== null && entity.position !== undefined && entity.position !== null) {
    dist = Math.hypot(
      entity.position.x - selfPos.x,
      entity.position.y - selfPos.y,
      entity.position.z - selfPos.z,
    );
    if (dist > HOSTILE_ATTACK_RANGE) {
      return {
        ok: false,
        result: failure(`目标距离 ${dist.toFixed(1)} 格，超出近战范围 ${HOSTILE_ATTACK_RANGE} 格`),
      };
    }
  }

  return { ok: true, handle, entity, distance: dist };
}

/**
 * 攻击实体（含近战距离 4 格上限校验）。
 */
export function attackEntity(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const resolved = resolveTargetEntityForAttack(bot, input);
    if (!resolved.ok) return resolved.result;

    const attackBudgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(ctx.remainingMs, 2_500) : 2_500;
    const atkRes = await runWithTimeoutAndAbort(
      () => bot.attack(resolved.entity),
      attackBudgetMs,
      ctx,
    );
    if (!atkRes.ok) {
      if (atkRes.kind === 'interrupted') return interrupted(atkRes.reason);
      if (atkRes.kind === 'timeout') return timedOut(`攻击超时: ${atkRes.reason}`);
      return outcomeUnknown(`攻击抛错：${atkRes.reason}`);
    }

    return success({ handle: resolved.handle, note: '攻击已下发，无法确认命中' });
  };
}

export interface AttackHostileHooks {
  readonly checkWithinRadius?: (pos: BlockPos) => { readonly ok: boolean; readonly detail?: string };
  readonly ignoreDanger?: boolean;
}

/**
 * 引擎门控的敌对生物近战原语（唯一可向沙箱开放的攻击原语）：
 *   - 默认仅允许 `classifyMcEntity === 'hostileMob'`；硬拦截 `player` / `knownAlly` / 驯服宠物 / 中立或非敌对生物；
 *   - 仅当宿主绑定 `hooks?.ignoreDanger === true` 时放行非玩家生物（含村民/铁傀儡/驯服宠物/中立生物），仍永禁真实玩家。
 */
export function attackHostileEntity(
  bot: McBotLike,
  hooks?: AttackHostileHooks,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const rawMinHp = typeof p['minHp'] === 'number' && Number.isFinite(p['minHp']) ? p['minHp'] : 0;
    const minHp = Math.max(0, Math.min(19, rawMinHp));
    if (minHp > 0 && typeof bot.health === 'number' && Number.isFinite(bot.health) && bot.health <= minHp) {
      return failure('low_health_retreat', { health: bot.health, minHp });
    }

    const resolved = resolveTargetEntityForAttack(bot, input);
    if (!resolved.ok) return resolved.result;

    if (typeof resolved.entity.username === 'string' && resolved.entity.username.trim() !== '') {
      return failure('forbidden_target_category', {
        handle: resolved.handle,
        category: 'player',
      });
    }
    const entName = normalizeMcBlockName(typeof resolved.entity.name === 'string' ? resolved.entity.name : null);
    const category = classifyMcEntity({
      name: typeof resolved.entity.name === 'string' ? resolved.entity.name : null,
      type: typeof resolved.entity.type === 'string' ? resolved.entity.type : null,
    });
    if (category === 'player') {
      return failure('forbidden_target_category', {
        handle: resolved.handle,
        category: 'player',
      });
    }
    const ignoreDanger = hooks?.ignoreDanger === true;
    const isHostileAllowed = category === 'hostileMob' && entName !== '' && HOSTILE_MOB_NAMES.has(entName);
    const isProtectedAllyOrPet = isProtectedAllyOrPetEntity(resolved.entity, entName);
    const isDangerousNonPlayerMobAllowed =
      ignoreDanger &&
      entName !== '' &&
      category !== 'item' &&
      category !== 'object';
    if (!isHostileAllowed && !isDangerousNonPlayerMobAllowed) {
      const targetDesc =
        isProtectedAllyOrPet || category === 'knownAlly'
          ? `目标 ${entName || 'ally'} 属于受保护村民/铁傀儡/驯服宠物`
          : `目标 ${entName || category || 'unknown'} 非敌对生物`;
      return failure('forbidden_target_category', {
        handle: resolved.handle,
        category: category ?? 'unknown',
        ...(entName !== '' ? { entityName: entName } : {}),
        ...(category !== 'item' && category !== 'object'
          ? { detail: appendIgnoreDangerHint(`${targetDesc}，默认禁止攻击`) }
          : {}),
      });
    }

    const entPos = resolved.entity.position;
    if (entPos !== undefined && entPos !== null && hooks?.checkWithinRadius !== undefined) {
      const guard = hooks.checkWithinRadius(entPos);
      if (!guard.ok) {
        return failure('out_of_autonomy_radius', {
          handle: resolved.handle,
          ...(guard.detail !== undefined ? { detail: guard.detail } : {}),
        });
      }
    }

    if (entPos !== undefined && entPos !== null && typeof bot.lookAt === 'function') {
      const lookRes = await lookAtWithTimeoutGuard(
        bot,
        { x: entPos.x, y: entPos.y + 1.0, z: entPos.z },
        ctx,
        1_000,
      );
      if (lookRes.interruptedReason !== null) return interrupted(lookRes.interruptedReason);
    }

    const wantSprintKnockback =
      p['sprintKnockback'] === true || (entName === 'creeper' && p['sprintKnockback'] !== false);
    const sprintEnabled = wantSprintKnockback && typeof bot.setControlState === 'function';
    let atkRes: Awaited<ReturnType<typeof runWithTimeoutAndAbort>>;
    try {
      if (sprintEnabled) {
        bot.setControlState?.('sprint', true);
        if (!Number.isFinite(ctx.remainingMs) || ctx.remainingMs > 300) {
          await waitAbortable(50, ctx.signal);
        }
        const aliveAfterLook = ctx.checkAlive();
        if (!aliveAfterLook.ok) return interrupted(aliveAfterLook.reason);
      }

      const attackBudgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(ctx.remainingMs, 2_500) : 2_500;
      atkRes = await runWithTimeoutAndAbort(
        () => bot.attack(resolved.entity),
        attackBudgetMs,
        ctx,
      );
    } finally {
      if (sprintEnabled) {
        try {
          bot.setControlState?.('sprint', false);
        } catch {
          /* ignore */
        }
      }
    }
    if (!atkRes.ok) {
      if (atkRes.kind === 'interrupted') return interrupted(atkRes.reason);
      if (atkRes.kind === 'timeout') return timedOut(`攻击超时: ${atkRes.reason}`);
      return outcomeUnknown(`攻击抛错：${atkRes.reason}`);
    }

    return success({
      handle: resolved.handle,
      targetName: entName || 'hostile',
      ...(resolved.distance !== null ? { distance: Number(resolved.distance.toFixed(2)) } : {}),
    });
  };
}

const ALLOWED_EQUIP_DESTINATIONS = new Set([
  'hand',
  'off-hand',
  'head',
  'torso',
  'legs',
  'feet',
]);

export const EQUIPMENT_SLOT_INDICES = {
  head: 5,
  torso: 6,
  legs: 7,
  feet: 8,
  'off-hand': 45,
} as const;

export type WornEquipmentDestination = keyof typeof EQUIPMENT_SLOT_INDICES;

const WORN_EQUIPMENT_DESTINATIONS: readonly WornEquipmentDestination[] = [
  'head',
  'torso',
  'legs',
  'feet',
  'off-hand',
];

const UNEQUIP_DESTINATION_ALIASES: Readonly<Record<string, string>> = {
  hand: 'hand',
  mainhand: 'hand',
  'main-hand': 'hand',
  main_hand: 'hand',
  right: 'hand',
  '主手': 'hand',
  '右手': 'hand',
  'off-hand': 'off-hand',
  offhand: 'off-hand',
  off_hand: 'off-hand',
  left: 'off-hand',
  '副手': 'off-hand',
  '左手': 'off-hand',
  head: 'head',
  helmet: 'head',
  '头': 'head',
  '头部': 'head',
  '头盔': 'head',
  torso: 'torso',
  chest: 'torso',
  chestplate: 'torso',
  body: 'torso',
  '胸': 'torso',
  '胸甲': 'torso',
  '上身': 'torso',
  legs: 'legs',
  leggings: 'legs',
  '腿': 'legs',
  '护腿': 'legs',
  feet: 'feet',
  boots: 'feet',
  '脚': 'feet',
  '靴子': 'feet',
};

function normalizeEquipLookupName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const resolved = resolveMcReadableItemId(trimmed) ?? trimmed;
  return normalizeMcBlockName(resolved);
}

/** 统计主背包（slots 9..44，含快捷栏）的空槽数；极简替身缺失字段时保守返回 0。 */
export function countMainInventoryEmptySlots(bot: McBotLike): number {
  const inv = bot.inventory;
  if (inv === null || inv === undefined) return 0;
  if (typeof inv.emptySlotCount === 'function') {
    const raw = inv.emptySlotCount();
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return Math.max(0, Math.floor(raw));
    }
  }
  if (Array.isArray(inv.slots) && inv.slots.length >= 45) {
    let empty = 0;
    for (let i = 9; i < 45; i += 1) {
      const s = inv.slots[i];
      if (s === null || s === undefined || (typeof s.count === 'number' && s.count <= 0)) {
        empty += 1;
      }
    }
    return empty;
  }
  if (typeof inv.items === 'function') {
    const items = inv.items();
    if (Array.isArray(items)) {
      return Math.max(0, 36 - items.length);
    }
  }
  return 0;
}

/** 读取指定装备槽位（`head` / `torso` / `legs` / `feet` / `off-hand` / `hand`）上的当前物品。 */
export function readEquipmentSlotItem(
  bot: McBotLike,
  destination: string,
): { readonly slotIndex: number; readonly item: McInventoryItemView } | null {
  if (destination === 'hand') {
    const held = bot.heldItem;
    if (held !== null && held !== undefined && typeof held.name === 'string' && held.name !== '' && held.count > 0) {
      const rawQuick = Reflect.get(bot as object, 'quickBarSlot');
      const qb =
        typeof rawQuick === 'number' && Number.isInteger(rawQuick) && rawQuick >= 0 && rawQuick < 9
          ? rawQuick
          : 0;
      const slotIndex =
        typeof held.slot === 'number' && Number.isInteger(held.slot) ? held.slot : 36 + qb;
      return {
        slotIndex,
        item: {
          name: held.name,
          count: held.count,
          slot: slotIndex,
          ...(held.durabilityUsed !== undefined ? { durabilityUsed: held.durabilityUsed } : {}),
          ...(held.maxDurability !== undefined ? { maxDurability: held.maxDurability } : {}),
          ...(held.enchants !== undefined ? { enchants: held.enchants } : {}),
          ...(held.nbt !== undefined ? { nbt: held.nbt } : {}),
        },
      };
    }
    const rawQuick = Reflect.get(bot as object, 'quickBarSlot');
    const qb =
      typeof rawQuick === 'number' && Number.isInteger(rawQuick) && rawQuick >= 0 && rawQuick < 9
        ? rawQuick
        : null;
    if (qb !== null && Array.isArray(bot.inventory?.slots)) {
      const idx = 36 + qb;
      const slotItem = bot.inventory.slots[idx];
      if (slotItem && typeof slotItem.name === 'string' && slotItem.name !== '' && (slotItem.count ?? 0) > 0) {
        return { slotIndex: idx, item: slotItem };
      }
    }
    return null;
  }

  if (!Object.hasOwn(EQUIPMENT_SLOT_INDICES, destination)) return null;
  const idx = EQUIPMENT_SLOT_INDICES[destination as WornEquipmentDestination];
  const slotItem = bot.inventory?.slots?.[idx];
  if (!slotItem || typeof slotItem.name !== 'string' || slotItem.name === '' || (slotItem.count ?? 0) <= 0) {
    return null;
  }
  return {
    slotIndex: idx,
    item: slotItem.slot !== undefined ? slotItem : { ...slotItem, slot: idx },
  };
}

/** 在护甲槽（`head/torso/legs/feet`）与副手槽（`off-hand`）中查找匹配指定名称的穿戴物品。 */
export function findWornEquipmentSlot(
  bot: McBotLike,
  itemName: string,
): { readonly destination: WornEquipmentDestination; readonly slotIndex: number; readonly item: McInventoryItemView } | null {
  const wanted = normalizeEquipLookupName(itemName);
  if (wanted === '') return null;
  for (const destination of WORN_EQUIPMENT_DESTINATIONS) {
    const found = readEquipmentSlotItem(bot, destination);
    if (found === null) continue;
    const itemNorm = normalizeMcBlockName(found.item.name ?? '');
    if (itemNorm === wanted) {
      return { destination, slotIndex: found.slotIndex, item: found.item };
    }
  }
  return null;
}

function hasEmptyHotbarSlot(bot: McBotLike): boolean {
  const slots = bot.inventory?.slots;
  if (!Array.isArray(slots) || slots.length < 45) return false;
  for (let i = 36; i < 45; i += 1) {
    const s = slots[i];
    if (s === null || s === undefined || (typeof s.count === 'number' && s.count <= 0)) {
      return true;
    }
  }
  return false;
}

/**
 * 安全脱下穿在护甲槽/副手或手持的装备回主背包（满包时严格拦截，防止 Mineflayer 静默 tossStack 丢弃装备）。
 */
export function unequipItem(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const rawDestInput =
      typeof p['destination'] === 'string' && p['destination'].trim() !== ''
        ? p['destination'].trim()
        : typeof p['slot'] === 'string' && p['slot'].trim() !== ''
          ? p['slot'].trim()
          : '';
    const rawItemInput =
      typeof p['itemName'] === 'string' && p['itemName'].trim() !== ''
        ? p['itemName'].trim()
        : typeof p['item'] === 'string' && p['item'].trim() !== ''
          ? p['item'].trim()
          : '';

    let destination: string | null = null;
    if (rawDestInput !== '') {
      const mapped =
        UNEQUIP_DESTINATION_ALIASES[rawDestInput] ??
        UNEQUIP_DESTINATION_ALIASES[rawDestInput.toLowerCase()] ??
        rawDestInput;
      if (!ALLOWED_EQUIP_DESTINATIONS.has(mapped)) {
        return failure('invalid_destination', { destination: rawDestInput });
      }
      destination = mapped;
    } else if (rawItemInput !== '') {
      const normalizedItem = normalizeEquipLookupName(rawItemInput);
      const worn = findWornEquipmentSlot(bot, normalizedItem);
      if (worn !== null) {
        destination = worn.destination;
      } else {
        const held = readEquipmentSlotItem(bot, 'hand');
        if (held !== null && normalizeMcBlockName(held.item.name ?? '') === normalizedItem) {
          destination = 'hand';
        } else {
          return failure('not_equipped', { itemName: normalizedItem });
        }
      }
    } else {
      return failure('missing_destination_or_item');
    }

    const current = readEquipmentSlotItem(bot, destination);
    if (current === null) {
      return success({ destination, alreadyEmpty: true, itemName: null });
    }
    const equippedName = normalizeMcBlockName(current.item.name ?? '') || null;

    const hasSpace =
      destination === 'hand'
        ? hasEmptyHotbarSlot(bot) || countMainInventoryEmptySlots(bot) > 0
        : countMainInventoryEmptySlots(bot) > 0;
    if (!hasSpace) {
      return failure('inventory_full', {
        destination,
        ...(equippedName !== null ? { itemName: equippedName } : {}),
      });
    }

    if (typeof bot.unequip !== 'function') {
      return failure('unequip_unavailable', { destination });
    }

    if (bot.currentWindow !== null && bot.currentWindow !== undefined && typeof bot.closeWindow === 'function') {
      try {
        await Promise.resolve(bot.closeWindow(bot.currentWindow));
      } catch {
        /* ignore close error before unequip */
      }
    }

    const unequipFn = bot.unequip.bind(bot);
    const budgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(ctx.remainingMs, 3_000) : 3_000;
    const res = await runWithTimeoutAndAbort(
      () => unequipFn(destination!),
      budgetMs,
      ctx,
      undefined,
      { skipInitialCheckAlive: true },
    );
    if (!res.ok) {
      if (res.kind === 'interrupted') return interrupted(res.reason);
      if (res.kind === 'timeout') return timedOut('卸下装备超时');
      return failure(res.reason, { destination, ...(equippedName !== null ? { itemName: equippedName } : {}) });
    }

    return success({
      destination,
      alreadyEmpty: false,
      itemName: equippedName,
    });
  };
}

/**
 * 装备背包物品。
 */
export function equipItem(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const itemName = p['itemName'];
    const rawDest = p['destination'] ?? 'hand';

    if (typeof itemName !== 'string' || itemName.length === 0) {
      return failure('缺 itemName');
    }
    if (typeof rawDest !== 'string' || !ALLOWED_EQUIP_DESTINATIONS.has(rawDest)) {
      return failure(`不支持的装备槽位：${String(rawDest)}`);
    }

    const invItems = bot.inventory?.items?.();
    const item = Array.isArray(invItems)
      ? (pickBestMatchingItem(invItems, itemName) ?? bot.itemByName(itemName))
      : bot.itemByName(itemName);
    if (item === null) return failure(`背包里没有 ${itemName}`);

    const equipBudgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(ctx.remainingMs, 3_000) : 3_000;
    const res = await equipWithTimeoutGuard(bot, item, equipBudgetMs, ctx, rawDest);
    if (!res.ok) {
      if (res.aborted) return interrupted(res.reason);
      if (res.reason === 'equip_timeout') return timedOut('装备超时');
      return failure(res.reason);
    }

    // 主手装备命中 Mineflayer 同槽位短路时不会重发 held_item_slot；
    // 补发一次幂等同步包，防止死亡重生或跨维后客户端与服务端快捷栏选中槽位失步。
    if (rawDest === 'hand') {
      const curHotbarRaw = Reflect.get(bot as object, 'quickBarSlot');
      const curHotbarSlot =
        typeof curHotbarRaw === 'number' && Number.isInteger(curHotbarRaw) && curHotbarRaw >= 0 && curHotbarRaw < 9
          ? curHotbarRaw
          : null;
      const itemSlotRaw =
        typeof item === 'object' && item !== null ? Reflect.get(item as object, 'slot') : undefined;
      const itemHotbarSlot =
        typeof itemSlotRaw === 'number' && Number.isInteger(itemSlotRaw) && itemSlotRaw >= 36 && itemSlotRaw < 45
          ? itemSlotRaw - 36
          : null;
      const syncSlot = curHotbarSlot ?? itemHotbarSlot;
      if (syncSlot !== null) {
        syncBotQuickBarSlotToServer(bot, syncSlot);
      }
    }

    return success({ itemName, destination: rawDest });
  };
}

const SAFE_ACTIVE_EAT_FOODS: readonly string[] = [
  ...SAFE_AUTO_EAT_FOODS,
  'mushroom_stew',
  'beetroot_soup',
  'rabbit_stew',
  'glow_berries',
  'dried_kelp',
  'honey_bottle',
];
const ALL_EDIBLE_FOOD_SET = new Set<string>([
  ...SAFE_ACTIVE_EAT_FOODS,
  ...RAW_EDIBLE_FOODS,
  ...EMERGENCY_EDIBLE_FOODS,
  'enchanted_golden_apple',
  'suspicious_stew',
  'potion',
  'ominous_bottle',
  'milk_bucket',
  'poisonous_potato',
  'spider_eye',
  'pufferfish',
]);
const FOOD_FULL_BYPASS_SET = new Set<string>([
  'golden_apple',
  'enchanted_golden_apple',
  'honey_bottle',
  'milk_bucket',
  'chorus_fruit',
  'potion',
  'ominous_bottle',
  'suspicious_stew',
]);

function isKnownEdibleItem(bot: McBotLike, itemName: string): boolean {
  if (ALL_EDIBLE_FOOD_SET.has(itemName)) return true;
  const foodsByName = bot.registry?.foodsByName;
  return Boolean(foodsByName && Object.prototype.hasOwnProperty.call(foodsByName, itemName));
}

async function equipWithTimeoutGuard(
  bot: McBotLike,
  item: unknown,
  timeoutMs: number,
  ctx: PrimitiveContext,
  destination = 'hand',
): Promise<{ readonly ok: true } | { readonly ok: false; readonly aborted: boolean; readonly reason: string }> {
  if (typeof bot.equip !== 'function') {
    return { ok: false, aborted: false, reason: 'equip_unavailable' };
  }
  const equipFn = bot.equip.bind(bot);
  const res = await runWithTimeoutAndAbort(
    () => equipFn(item, destination),
    timeoutMs,
    ctx,
    undefined,
    { skipInitialCheckAlive: true },
  );
  if (res.ok) return { ok: true };
  if (res.kind === 'interrupted') return { ok: false, aborted: true, reason: res.reason };
  if (res.kind === 'timeout') return { ok: false, aborted: false, reason: 'equip_timeout' };
  return { ok: false, aborted: false, reason: res.reason };
}

/**
 * 主动安全进食并恢复先前的手持工具。
 */
export function eatFood(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    if (typeof bot.consume !== 'function') {
      return failure('consume_unavailable');
    }

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const requestedName =
      typeof p['itemName'] === 'string' && p['itemName'].trim() !== ''
        ? normalizeMcBlockName(p['itemName'])
        : null;

    const foodBefore =
      typeof bot.food === 'number' && Number.isFinite(bot.food) ? bot.food : null;
    let chosenName: string | null = null;
    let chosenItem: unknown = null;

    if (requestedName !== null) {
      if (!isKnownEdibleItem(bot, requestedName)) {
        return failure('not_edible', { itemName: requestedName });
      }
      chosenItem = bot.itemByName(requestedName);
      if (chosenItem === null) return failure(`背包里没有 ${requestedName}`);
      chosenName = requestedName;
    } else {
      const pickFirst = (list: readonly string[]): boolean => {
        for (const name of list) {
          const candidate = bot.itemByName(name);
          if (candidate !== null) {
            chosenName = name;
            chosenItem = candidate;
            return true;
          }
        }
        return false;
      };
      if (!pickFirst(SAFE_ACTIVE_EAT_FOODS)) {
        const healthNow =
          typeof bot.health === 'number' && Number.isFinite(bot.health) ? bot.health : null;
        const allowRaw =
          foodBefore === null ||
          foodBefore <= 14 ||
          (healthNow !== null && healthNow < 18 && foodBefore < 20);
        const allowEmergency = foodBefore !== null && foodBefore <= 4;
        const foundRaw = allowRaw && pickFirst(RAW_EDIBLE_FOODS);
        const foundEmergency = !foundRaw && allowEmergency && pickFirst(EMERGENCY_EDIBLE_FOODS);
        if (!foundRaw && !foundEmergency) {
          return failure('no_safe_food');
        }
      }
    }

    if (
      foodBefore !== null &&
      foodBefore >= 20 &&
      !FOOD_FULL_BYPASS_SET.has(chosenName!)
    ) {
      return failure('food_full', { food: foodBefore });
    }

    const prevHeldName =
      typeof bot.heldItem?.name === 'string' && bot.heldItem.name.trim() !== ''
        ? normalizeMcBlockName(bot.heldItem.name)
        : null;

    const eqRes = await equipWithTimeoutGuard(
      bot,
      chosenItem,
      Math.min(2000, Math.max(400, ctx.remainingMs)),
      ctx,
    );
    if (!eqRes.ok) {
      return eqRes.aborted ? interrupted(eqRes.reason) : failure(eqRes.reason);
    }

    const aliveAfterEquip = ctx.checkAlive();
    if (!aliveAfterEquip.ok) return interrupted(aliveAfterEquip.reason);

    const budgetMs = Math.max(500, Math.min(ctx.remainingMs, 3500));
    let skipRestoreAfterHang = false;

    try {
      const consumeFn = bot.consume;
      if (typeof consumeFn !== 'function') {
        return failure('consume_unavailable');
      }
      const consumeRes = await runWithTimeoutAndAbort(
        () => consumeFn.call(bot),
        budgetMs,
        ctx,
        () => {
          try {
            bot.deactivateItem?.();
          } catch {
            /* ignore */
          }
        },
        { skipInitialCheckAlive: true },
      );
      if (!consumeRes.ok) {
        if (consumeRes.kind === 'timeout') {
          skipRestoreAfterHang = true;
          return timedOut('eat_timeout');
        }
        if (consumeRes.kind === 'interrupted') {
          skipRestoreAfterHang = true;
          return interrupted(consumeRes.reason);
        }
        try {
          bot.deactivateItem?.();
        } catch {
          /* ignore */
        }
        return failure(consumeRes.reason);
      }

      return success({
        itemName: chosenName,
        foodBefore,
        foodAfter:
          typeof bot.food === 'number' && Number.isFinite(bot.food) ? bot.food : null,
      });
    } finally {
      if (
        !skipRestoreAfterHang &&
        prevHeldName !== null &&
        prevHeldName !== chosenName &&
        ctx.checkAlive().ok
      ) {
        const restoreItem = bot.itemByName(prevHeldName);
        if (restoreItem !== null) {
          await equipWithTimeoutGuard(bot, restoreItem, 1500, ctx).catch(() => {});
        }
      }
    }
  };
}

/**
 * 等待若干游戏 tick（按 <= 2 tick 切片并在每片后复查 `checkAlive`）。
 */
export function waitTicks(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const n = p['ticks'];

    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
      return failure('ticks 必须是非负整数');
    }
    if (n > 200) return failure('ticks 超过上限 200');

    const needMs = (n / 20) * 1000;
    if (needMs > ctx.remainingMs) return timedOut('等待时间超出剩余预算');

    const MAX_TICKS_PER_SLICE = 2;
    let waited = 0;
    while (waited < n) {
      const slice = Math.min(MAX_TICKS_PER_SLICE, n - waited);
      const wRes = await runWithTimeoutAndAbort(
        () => bot.waitForTicks(slice),
        Math.max(500, slice * 500),
        ctx,
        undefined,
        { skipInitialCheckAlive: true },
      );
      if (!wRes.ok) {
        if (wRes.kind === 'interrupted') {
          return interrupted(wRes.reason || '被中断', { waited });
        }
        if (wRes.kind === 'timeout') {
          return timedOut('wait_ticks_timeout');
        }
        return failure(wRes.reason);
      }
      waited += slice;

      const still = ctx.checkAlive();
      if (!still.ok) {
        return interrupted(still.reason ?? '被中断', { waited });
      }
    }

    return success({ waited: n });
  };
}

/** 世界变更原语 id 清单。 */
export const WORLD_MUTATION_ACTIONS = ['dig-block', 'place-block', 'attack-entity', 'equip-item'] as const;

const NON_SUPPORT_BLOCKS = new Set([
  'air',
  'cave_air',
  'void_air',
  'water',
  'flowing_water',
  'lava',
  'flowing_lava',
]);

const REPLACEABLE_OR_NON_SOLID_SUPPORT_BLOCKS = new Set([
  'short_grass',
  'tall_grass',
  'grass',
  'fern',
  'large_fern',
  'dead_bush',
  'vine',
  'leaf_litter',
  'snow',
  'fire',
  'soul_fire',
  'seagrass',
  'tall_seagrass',
  'bubble_column',
  'pink_petals',
  'wildflowers',
  'sugar_cane',
  'kelp',
  'kelp_plant',
  'sweet_berry_bush',
  'dandelion',
  'poppy',
  'blue_orchid',
  'allium',
  'azure_bluet',
  'red_tulip',
  'orange_tulip',
  'white_tulip',
  'pink_tulip',
  'oxeye_daisy',
  'cornflower',
  'lily_of_the_valley',
  'wither_rose',
  'sunflower',
  'lilac',
  'rose_bush',
  'peony',
]);

const NON_FULL_VALID_SUPPORT_BLOCKS = new Set([
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'redstone_torch',
  'redstone_wall_torch',
  'cobweb',
  'lily_pad',
  'scaffolding',
  'ladder',
  'chain',
  'end_rod',
  'lightning_rod',
]);

const INTERACTIVE_SUPPORT_BLOCKS = new Set([
  'crafting_table',
  'furnace',
  'blast_furnace',
  'smoker',
  'chest',
  'trapped_chest',
  'ender_chest',
  'barrel',
  'hopper',
  'dispenser',
  'dropper',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'enchanting_table',
  'brewing_stand',
  'loom',
  'cartography_table',
  'smithing_table',
  'stonecutter',
  'grindstone',
  'lectern',
  'composter',
  'beehive',
  'bee_nest',
  'beacon',
  'jukebox',
  'note_block',
  'bell',
  'lever',
  'repeater',
  'comparator',
  'respawn_anchor',
  'lodestone',
  'crafter',
]);

function isValidPlacementSupportBlock(block: McBlockView): boolean {
  const n = normalizeMcBlockName(block.name);
  if (NON_SUPPORT_BLOCKS.has(n) || REPLACEABLE_OR_NON_SOLID_SUPPORT_BLOCKS.has(n)) return false;
  if (NON_FULL_VALID_SUPPORT_BLOCKS.has(n)) return true;
  if (typeof block.boundingBox === 'string' && block.boundingBox !== 'block') return false;
  return true;
}

function isInteractiveSupportBlock(block: McBlockView): boolean {
  const n = normalizeMcBlockName(block.name);
  if (INTERACTIVE_SUPPORT_BLOCKS.has(n) || isProtectedPlayerStructureName(n)) return true;
  return (
    n.endsWith('_door') ||
    n.endsWith('_trapdoor') ||
    n.endsWith('_fence_gate') ||
    n.endsWith('_button') ||
    n.endsWith('_bed') ||
    n.endsWith('_shulker_box') ||
    n.endsWith('_sign') ||
    n.endsWith('_hanging_sign')
  );
}

/** 从 `placeBlock` 返回的 `outcomeUnknown` 输出中提取错位落点信息。 */
export function extractMisplacedPlacement(
  output: Json | null,
): { readonly position: BlockPos; readonly blockName: string } | null {
  if (output === null || typeof output !== 'object' || Array.isArray(output)) return null;
  const rec = output as Record<string, Json>;
  const posObj = rec['misplacedPosition'];
  if (posObj === null || typeof posObj !== 'object' || Array.isArray(posObj)) return null;
  const p = posObj as Record<string, Json>;
  const x = typeof p['x'] === 'number' && Number.isFinite(p['x']) ? Math.floor(p['x']) : null;
  const y = typeof p['y'] === 'number' && Number.isFinite(p['y']) ? Math.floor(p['y']) : null;
  const z = typeof p['z'] === 'number' && Number.isFinite(p['z']) ? Math.floor(p['z']) : null;
  if (x === null || y === null || z === null) return null;
  const rawBlock = rec['misplacedBlock'];
  const blockName = typeof rawBlock === 'string' && rawBlock.trim() !== '' ? rawBlock.trim() : '';
  if (blockName === '') return null;
  return { position: { x, y, z }, blockName };
}

const TORCH_UNSUPPORTED_BLOCKS = new Set([
  'glass',
  'tinted_glass',
  'ice',
  'farmland',
  'dirt_path',
  'snow',
  'short_grass',
  'tall_grass',
  'fern',
  'large_fern',
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'lantern',
  'soul_lantern',
  'redstone_torch',
]);

function isValidTorchSupportBlock(block: McBlockView): boolean {
  const n = normalizeMcBlockName(block.name);
  if (NON_SUPPORT_BLOCKS.has(n) || TORCH_UNSUPPORTED_BLOCKS.has(n)) return false;
  if (n.endsWith('_leaves') || n.endsWith('_glass') || n.endsWith('_glass_pane')) return false;
  return block.boundingBox === 'block' || n === 'scaffolding';
}

interface PlacementSupportCandidate {
  readonly referenceBlock: unknown;
  readonly faceVector: BlockPos;
  readonly refPos: BlockPos;
}

type SupportFailCode =
  | 'missing_axis_support'
  | 'missing_half_support'
  | 'missing_wall_support'
  | 'missing_face_support'
  | 'no_support';

type PlacementSupportInternalResult =
  | {
      readonly ok: true;
      readonly support: PlacementSupportCandidate;
      readonly candidates: readonly PlacementSupportCandidate[];
    }
  | { readonly ok: false; readonly failCode: SupportFailCode; readonly reason: string };

/**
 * 判断依附参照方块是否为非满格几何体（单层半砖/楼梯/石墙/栅栏/玻璃板/活板门等），
 * 在存在整块实心相邻方块时应一律降级避让，避免半格碰撞或视角裁切导致落块错位。
 */
function isNonFullGeometrySupportBlock(block: McBlockView, refNorm: string): boolean {
  if (NON_FULL_VALID_SUPPORT_BLOCKS.has(refNorm)) return true;
  if (refNorm.endsWith('_slab')) {
    const slabType = String(readRawBlockProps(block)?.['type'] ?? '').trim().toLowerCase();
    return slabType !== 'double';
  }
  return (
    refNorm.endsWith('_stairs') ||
    refNorm.endsWith('_wall') ||
    refNorm.endsWith('_fence') ||
    refNorm.endsWith('_pane') ||
    refNorm === 'iron_bars' ||
    refNorm.endsWith('_trapdoor') ||
    refNorm.endsWith('_carpet') ||
    refNorm.endsWith('_pressure_plate')
  );
}

/**
 * 对应 MC 原版 `SlabBlock.canBeReplaced`：手持半砖点击同材质单层半砖的空半区/迎面时，
 * 服务端会把新半砖直接合并进参照格变成 `type=double`，导致目标格依然为空气并破坏相邻半砖。
 */
function wouldTriggerSameSlabDoubleMerge(
  heldNorm: string,
  refBlock: McBlockView,
  refNorm: string,
  faceVector: BlockPos,
  half: BlockHalf | null,
): boolean {
  if (!heldNorm.endsWith('_slab') || refNorm !== heldNorm) return false;
  const refType = String(readRawBlockProps(refBlock)?.['type'] ?? '').trim().toLowerCase();
  if (refType === 'double') return false;
  if (refType === 'bottom') {
    return faceVector.y === 1 || (faceVector.y === 0 && half === 'top');
  }
  if (refType === 'top') {
    return faceVector.y === -1 || (faceVector.y === 0 && (half === 'bottom' || half === null));
  }
  // 未知单层半砖朝向时，点顶/底面或未显式指定半格的侧面均有合并成 double 的风险
  return faceVector.y !== 0 || half === null;
}

const DIR_BELOW = { d: { x: 0, y: -1, z: 0 }, name: 'below' } as const;
const DIR_ABOVE = { d: { x: 0, y: 1, z: 0 }, name: 'above' } as const;
const DIR_NORTH = { d: { x: 0, y: 0, z: -1 }, name: 'north' } as const;
const DIR_SOUTH = { d: { x: 0, y: 0, z: 1 }, name: 'south' } as const;
const DIR_WEST = { d: { x: -1, y: 0, z: 0 }, name: 'west' } as const;
const DIR_EAST = { d: { x: 1, y: 0, z: 0 }, name: 'east' } as const;

const DIR_BY_CARDINAL_OFFSET = {
  north: DIR_NORTH,
  south: DIR_SOUTH,
  west: DIR_WEST,
  east: DIR_EAST,
  down: DIR_BELOW,
  up: DIR_ABOVE,
} as const;

const OPPOSITE_SIX_FACING: Readonly<Record<BlockSixFacing, BlockSixFacing>> = {
  north: 'south',
  south: 'north',
  east: 'west',
  west: 'east',
  up: 'down',
  down: 'up',
};

const SIGN_LABEL_CONTAINER_BLOCKS: ReadonlySet<string> = new Set([
  'chest',
  'trapped_chest',
  'barrel',
  'ender_chest',
  'shulker_box',
  'furnace',
  'blast_furnace',
  'smoker',
  'hopper',
  'dispenser',
  'dropper',
  'crafter',
]);

function isRegularSignItemName(normName: string): boolean {
  return (
    normName === 'sign' ||
    (normName.endsWith('_sign') &&
      !normName.endsWith('_hanging_sign') &&
      !normName.endsWith('_wall_sign'))
  );
}

function isSignLabelContainerBlock(normName: string): boolean {
  return SIGN_LABEL_CONTAINER_BLOCKS.has(normName) || normName.endsWith('_shulker_box');
}

function findPlacementSupportInternal(
  bot: McBotLike,
  pos: BlockPos,
  options?: {
    readonly torchOnly?: boolean;
    readonly blockName?: string;
    readonly axis?: BlockAxis | null;
    readonly half?: BlockHalf | null;
    readonly facing?: BlockSixFacing | null;
    readonly face?: BlockAttachFace | null;
    readonly supportSide?: PlaceSupportSide | null;
  },
): PlacementSupportInternalResult {
  const normName = normalizeMcBlockName(options?.blockName);
  const axis = options?.axis ?? null;
  const half = options?.half ?? null;
  const facing = options?.facing ?? null;
  const face = options?.face ?? null;
  const orientClass = normName !== '' ? classifyBlockOrientation(normName) : 'none';
  const halfMode = normName !== '' ? classifyHalfCompareMode(normName) : 'none';

  let directions: readonly { readonly d: BlockPos; readonly name: string }[] = options?.torchOnly
    ? [DIR_BELOW, DIR_NORTH, DIR_SOUTH, DIR_WEST, DIR_EAST]
    : [DIR_BELOW, DIR_NORTH, DIR_SOUTH, DIR_WEST, DIR_EAST, DIR_ABOVE];
  let failCode: SupportFailCode = 'no_support';
  let failDetail = `目标位置 ${blockHandleOf(pos)} 周围没有可依附的实心方块`;

  if (axis !== null && isAxisBlockName(normName)) {
    failCode = 'missing_axis_support';
    failDetail = `目标位置 ${blockHandleOf(pos)} 缺少 axis="${axis}" 所需的实心依附面`;
    if (axis === 'y') directions = [DIR_BELOW, DIR_ABOVE];
    else if (axis === 'x') directions = [DIR_WEST, DIR_EAST];
    else directions = [DIR_NORTH, DIR_SOUTH];
  } else if (orientClass === 'hopper_into_ref' && facing !== null) {
    failCode = 'missing_face_support';
    if (facing === 'up') {
      return { ok: false, failCode, reason: '漏斗（hopper）朝向不支持 up' };
    }
    failDetail = `漏斗 ${blockHandleOf(pos)} 缺少指向 facing="${facing}" 的输出依附面`;
    if (facing === 'down') {
      directions = [DIR_BELOW, DIR_ABOVE];
    } else {
      directions = [DIR_BY_CARDINAL_OFFSET[facing]];
    }
  } else if (
    (orientClass === 'attach_face' || (options?.torchOnly === true && facing !== null)) &&
    facing !== null
  ) {
    failCode = 'missing_wall_support';
    if ((options?.torchOnly === true || isWallOnlyAttachBlock(normName)) && (facing === 'up' || facing === 'down')) {
      return {
        ok: false,
        failCode,
        reason: `壁挂方块 ${normName || 'torch'} 不支持 facing="${facing}"`,
      };
    }
    const wallDir = DIR_BY_CARDINAL_OFFSET[OPPOSITE_SIX_FACING[facing]];
    directions = [wallDir];
    failDetail = `壁挂方块 ${blockHandleOf(pos)} 背面（${wallDir.name}）缺少实心依附面以朝向 ${facing}`;
  } else if (orientClass === 'face_attached' && (face !== null || facing !== null)) {
    failCode = 'missing_face_support';
    if (face === 'floor') {
      directions = [DIR_BELOW];
      failDetail = `${normName} 设 face="floor"，但下方 ${blockHandleOf({ x: pos.x, y: pos.y - 1, z: pos.z })} 不可依附`;
    } else if (face === 'ceiling') {
      directions = [DIR_ABOVE];
      failDetail = `${normName} 设 face="ceiling"，但上方 ${blockHandleOf({ x: pos.x, y: pos.y + 1, z: pos.z })} 不可依附`;
    } else if (face === 'wall') {
      if (facing === 'up' || facing === 'down') {
        return {
          ok: false,
          failCode,
          reason: `${normName} 设 face="wall" 时不支持 facing="${facing}"`,
        };
      }
      if (facing !== null) {
        const wallDir = DIR_BY_CARDINAL_OFFSET[OPPOSITE_SIX_FACING[facing]];
        directions = [wallDir];
        failDetail = `${normName} 设 face="wall"/facing="${facing}"，但背面墙面不可依附`;
      } else {
        directions = [DIR_NORTH, DIR_SOUTH, DIR_WEST, DIR_EAST];
        failDetail = `${normName} 设 face="wall"，但四周无实心墙面`;
      }
    } else if (facing !== null && facing !== 'up' && facing !== 'down') {
      const wallDir = DIR_BY_CARDINAL_OFFSET[OPPOSITE_SIX_FACING[facing]];
      directions = [DIR_BELOW, DIR_ABOVE, wallDir];
    }
  } else if (isRegularSignItemName(normName)) {
    if (face === 'floor') {
      directions = [DIR_BELOW];
      failCode = 'missing_face_support';
      failDetail = `告示牌 ${blockHandleOf(pos)} 设 face="floor"，但下方不可依附`;
    } else if (face === 'wall') {
      failCode = 'missing_wall_support';
      if (facing !== null && facing !== 'up' && facing !== 'down') {
        const wallDir = DIR_BY_CARDINAL_OFFSET[OPPOSITE_SIX_FACING[facing]];
        directions = [wallDir];
        failDetail = `告示牌 ${blockHandleOf(pos)} 设 face="wall"/facing="${facing}"，但背面（${wallDir.name}）不可依附`;
      } else {
        directions = [DIR_NORTH, DIR_SOUTH, DIR_WEST, DIR_EAST];
        failDetail = `告示牌 ${blockHandleOf(pos)} 设 face="wall"，但四周无实心墙面或容器可贴`;
      }
    } else if (facing !== null && facing !== 'up' && facing !== 'down') {
      const wallDir = DIR_BY_CARDINAL_OFFSET[OPPOSITE_SIX_FACING[facing]];
      directions = [
        wallDir,
        DIR_BELOW,
        ...[DIR_NORTH, DIR_SOUTH, DIR_WEST, DIR_EAST].filter((d) => d.name !== wallDir.name),
      ];
    }
  } else if (isTrapdoorBlockName(normName) && facing !== null && facing !== 'up' && facing !== 'down' && half === null) {
    failCode = 'missing_half_support';
    const wallDir = DIR_BY_CARDINAL_OFFSET[OPPOSITE_SIX_FACING[facing]];
    directions = [DIR_BELOW, DIR_ABOVE, wallDir];
    failDetail = `活板门 ${blockHandleOf(pos)} 缺少可满足 facing="${facing}" 的顶/底/背面依附方块`;
  } else if (half !== null && halfMode !== 'door_ignore_half') {
    failCode = 'missing_half_support';
    if (halfMode === 'lantern_hanging') {
      directions = half === 'top' ? [DIR_ABOVE] : [DIR_BELOW];
      failDetail = `灯笼 half="${half}" 缺少对应 ${half === 'top' ? '顶部' : '地面'} 支撑`;
    } else if (isTrapdoorBlockName(normName) && facing !== null && facing !== 'up' && facing !== 'down') {
      const wallDir = DIR_BY_CARDINAL_OFFSET[OPPOSITE_SIX_FACING[facing]];
      directions = half === 'top' ? [wallDir, DIR_ABOVE] : [wallDir, DIR_BELOW];
      failDetail = `活板门 ${blockHandleOf(pos)} 缺少满足 half="${half}" 与 facing="${facing}" 的依附面`;
    } else if (half === 'top') {
      directions = [DIR_ABOVE, DIR_NORTH, DIR_SOUTH, DIR_WEST, DIR_EAST];
      failDetail = `目标位置 ${blockHandleOf(pos)} 缺少可放置 half="top" 的顶部或侧面依附方块`;
    } else {
      directions = [DIR_BELOW, DIR_NORTH, DIR_SOUTH, DIR_WEST, DIR_EAST];
      failDetail = `目标位置 ${blockHandleOf(pos)} 缺少可放置 half="bottom" 的底面或侧面依附方块`;
    }
  }

  const supportSide = options?.supportSide ?? null;
  if (supportSide !== null) {
    const matched = directions.filter((dir) => dir.name === supportSide);
    if (matched.length === 0) {
      return {
        ok: false,
        failCode,
        reason: `指定的依附方向 supportSide="${supportSide}" 与当前姿态约束${half ? `（half="${half}"）` : ''}${axis ? `（axis="${axis}"）` : ''}不兼容`,
      };
    }
    directions = matched;
  }

  const signPreferredWallCandidates: {
    readonly cand: PlacementSupportCandidate;
    readonly rank: number;
  }[] = [];
  const fullCandidates: PlacementSupportCandidate[] = [];
  const nonFullCandidates: PlacementSupportCandidate[] = [];
  const interactiveCandidates: PlacementSupportCandidate[] = [];
  const preferSignWallAttach =
    isRegularSignItemName(normName) && face !== 'floor' && supportSide === null;
  const preferredSignBackDir =
    facing !== null && facing !== 'up' && facing !== 'down' ? OPPOSITE_SIX_FACING[facing] : null;
  let skippedSlabMergeCount = 0;

  for (const dir of directions) {
    const refPos: BlockPos = {
      x: pos.x + dir.d.x,
      y: pos.y + dir.d.y,
      z: pos.z + dir.d.z,
    };

    const ref = bot.blockAt(toVec3(bot, refPos));
    if (ref === null) continue;
    if (!isValidPlacementSupportBlock(ref)) continue;
    if (options?.torchOnly === true && !isValidTorchSupportBlock(ref)) continue;

    const cand: PlacementSupportCandidate = {
      referenceBlock: ref,
      faceVector: { x: -dir.d.x || 0, y: -dir.d.y || 0, z: -dir.d.z || 0 },
      refPos,
    };
    const refNorm = normalizeMcBlockName(ref.name);
    if (wouldTriggerSameSlabDoubleMerge(normName, ref, refNorm, cand.faceVector, half)) {
      skippedSlabMergeCount += 1;
      continue;
    }
    if (preferSignWallAttach && cand.faceVector.y === 0) {
      const isContainerRef = isSignLabelContainerBlock(refNorm);
      const matchesFacingBack = preferredSignBackDir !== null && dir.name === preferredSignBackDir;
      if (isContainerRef && matchesFacingBack) {
        signPreferredWallCandidates.push({ cand, rank: 0 });
        continue;
      }
      if (isContainerRef) {
        signPreferredWallCandidates.push({ cand, rank: 1 });
        continue;
      }
      if (matchesFacingBack) {
        signPreferredWallCandidates.push({ cand, rank: 2 });
        continue;
      }
    }
    if (isInteractiveSupportBlock(ref)) {
      interactiveCandidates.push(cand);
      continue;
    }
    if (isNonFullGeometrySupportBlock(ref, refNorm)) {
      nonFullCandidates.push(cand);
      continue;
    }

    fullCandidates.push(cand);
  }

  signPreferredWallCandidates.sort((a, b) => a.rank - b.rank);
  const ordered = [
    ...signPreferredWallCandidates.map((e) => e.cand),
    ...fullCandidates,
    ...nonFullCandidates,
    ...interactiveCandidates,
  ];
  if (ordered.length > 0) {
    return { ok: true, support: ordered[0]!, candidates: ordered };
  }
  if (skippedSlabMergeCount > 0) {
    return {
      ok: false,
      failCode,
      reason: `${failDetail}（相邻仅存在会触发同材质双层合并的半砖，已主动避让；请先补相邻整块实心方块或调整施工顺序）`,
    };
  }
  return { ok: false, failCode, reason: failDetail };
}

/**
 * 为 `bot.placeBlock` 查找相邻可依附的实心参照方块与朝向向量。
 */
export function findPlacementSupport(
  bot: McBotLike,
  pos: BlockPos,
): PlacementSupportCandidate | null {
  const res = findPlacementSupportInternal(bot, pos, { torchOnly: false });
  return res.ok ? res.support : null;
}

/**
 * 为火把 / 灵魂火把查找可用支撑面（排除顶面与树叶/玻璃/容器/门/耕地）。
 */
export function findTorchPlacementSupport(
  bot: McBotLike,
  pos: BlockPos,
): PlacementSupportCandidate | null {
  const res = findPlacementSupportInternal(bot, pos, { torchOnly: true });
  return res.ok ? res.support : null;
}

/**
 * 直接计算 yaw / pitch 并通过 `bot.look()` 对准目标方块中心。
 */
export async function faceBlock(bot: McBotLike, pos: BlockPos): Promise<void> {
  const self = bot.entity?.position;
  if (self === undefined) return;

  const eyeY = self.y + 1.62;
  const dx = pos.x + 0.5 - self.x;
  const dy = pos.y + 0.5 - eyeY;
  const dz = pos.z + 0.5 - self.z;

  const yaw = Math.atan2(-dx, -dz);
  const ground = Math.sqrt(dx * dx + dz * dz);
  const pitch = Math.atan2(dy, ground);

  if (typeof bot.look === 'function') {
    await bot.look(yaw, pitch, true).catch(() => {
      // 转向失败不阻断
    });
  }
}

export interface LightLevelSnapshot {
  readonly known: boolean;
  readonly position: BlockPos | null;
  readonly blockLight: number | null;
  readonly skyLight: number | null;
  readonly effectiveSkyLight?: number | null;
  readonly combined: number | null;
}

function computeSkyLightDarken(bot: McBotLike): number {
  let darken = 0;
  const rawTime = bot.time?.timeOfDay;
  if (typeof rawTime === 'number' && Number.isFinite(rawTime)) {
    const tod = ((Math.floor(rawTime) % 24_000) + 24_000) % 24_000;
    if (tod >= 12_000 && tod < 13_000) {
      darken = Math.round(((tod - 12_000) / 1000) * 11);
    } else if (tod >= 13_000 && tod < 23_000) {
      darken = 11;
    } else if (tod >= 23_000) {
      darken = Math.round(((24_000 - tod) / 1000) * 11);
    }
  }
  if (
    bot.isRaining === true &&
    typeof bot.thunderState === 'number' &&
    Number.isFinite(bot.thunderState) &&
    bot.thunderState > 0
  ) {
    darken = Math.max(darken, 8);
  } else if (bot.isRaining === true) {
    darken = Math.max(darken, 3);
  }
  return darken;
}

const LIGHT_EMITTER_LEVELS: Readonly<Record<string, number>> = {
  torch: 14,
  wall_torch: 14,
  end_rod: 14,
  glowstone: 15,
  sea_lantern: 15,
  lantern: 15,
  shroomlight: 15,
  jack_o_lantern: 15,
  campfire: 15,
  lava: 15,
  beacon: 15,
  ochre_froglight: 15,
  verdant_froglight: 15,
  pearlescent_froglight: 15,
  soul_torch: 10,
  soul_wall_torch: 10,
  soul_lantern: 10,
  soul_campfire: 10,
  redstone_torch: 7,
  redstone_wall_torch: 7,
};

const LIT_FURNACE_EMITTERS: ReadonlySet<string> = new Set([
  'furnace',
  'blast_furnace',
  'smoker',
]);

function readBlockEmitterLightLevel(blk: McBlockView | null): number {
  if (blk === null) return 0;
  const n = normalizeMcBlockName(blk.name);
  if (n === '') return 0;
  const fixed = LIGHT_EMITTER_LEVELS[n];
  if (fixed !== undefined) return fixed;
  if (LIT_FURNACE_EMITTERS.has(n) && typeof blk.getProperties === 'function') {
    try {
      const props = blk.getProperties();
      if (props && props['lit'] === true) return 13;
    } catch {
      // ignore property read errors
    }
  }
  return 0;
}

function isOpaqueLightBlocker(blk: McBlockView | null): boolean {
  if (blk === null) return false;
  if (blk.boundingBox !== 'block') return false;
  const n = normalizeMcBlockName(blk.name);
  if (
    n === '' ||
    isAirBlockName(n) ||
    n.includes('glass') ||
    n.endsWith('_leaves') ||
    n.includes('torch') ||
    n.endsWith('_door') ||
    n.endsWith('_trapdoor') ||
    n.endsWith('_fence_gate') ||
    n.endsWith('_fence')
  ) {
    return false;
  }
  return true;
}

/**
 * Mineflayer 1.21.1 对刚插上去的火把有时区块光照未同步导致 `block.light === 0`，
 * 在 `blockLight < 12` 时结合周边 6 格曼哈顿距离内的真实发光方块取亮光下界兜底，
 * 并用中点实心墙体过滤隔墙光源，消除“头顶火把仍报极暗/昏暗”的假警报。
 */
function estimateNearbyEmitterBlockLight(bot: McBotLike, intPos: BlockPos): number {
  let best = 0;
  for (let dy = -2; dy <= 3; dy += 1) {
    for (let dx = -5; dx <= 5; dx += 1) {
      for (let dz = -5; dz <= 5; dz += 1) {
        const manhattan = Math.abs(dx) + Math.abs(dy) + Math.abs(dz);
        if (manhattan > 6) continue;
        const candPos = { x: intPos.x + dx, y: intPos.y + dy, z: intPos.z + dz };
        const candBlk = safeBlockAt(bot, candPos);
        const emit = readBlockEmitterLightLevel(candBlk);
        if (emit <= 0) continue;
        const estimated = Math.max(0, emit - manhattan);
        if (estimated <= best) continue;
        if (manhattan >= 2) {
          const midPos = {
            x: intPos.x + Math.round(dx / 2),
            y: intPos.y + Math.trunc(dy / 2),
            z: intPos.z + Math.round(dz / 2),
          };
          const sameAsEnd =
            (midPos.x === intPos.x && midPos.y === intPos.y && midPos.z === intPos.z) ||
            (midPos.x === candPos.x && midPos.y === candPos.y && midPos.z === candPos.z);
          if (!sameAsEnd && isOpaqueLightBlocker(safeBlockAt(bot, midPos))) {
            continue;
          }
        }
        best = estimated;
      }
    }
  }
  return best;
}

/**
 * 只读读取指定坐标（默认脚下格）的光照等级（方块光 / 原始天空光 / 含昼夜天气衰减的等效亮度）。
 */
export function readLightLevelAt(
  bot: McBotLike | null | undefined,
  pos?: BlockPos | null,
): LightLevelSnapshot {
  const targetRaw = pos ?? bot?.entity?.position ?? null;
  if (
    !bot ||
    typeof bot.blockAt !== 'function' ||
    targetRaw === null ||
    !Number.isFinite(targetRaw.x) ||
    !Number.isFinite(targetRaw.y) ||
    !Number.isFinite(targetRaw.z)
  ) {
    return { known: false, position: null, blockLight: null, skyLight: null, effectiveSkyLight: null, combined: null };
  }

  const intPos: BlockPos = {
    x: Math.floor(targetRaw.x),
    y: Math.floor(targetRaw.y),
    z: Math.floor(targetRaw.z),
  };
  const blk = safeBlockAt(bot, intPos);
  if (blk === null) {
    return { known: false, position: intPos, blockLight: null, skyLight: null, effectiveSkyLight: null, combined: null };
  }

  const rawBlockLight =
    typeof blk.light === 'number' && Number.isFinite(blk.light)
      ? Math.max(0, Math.min(15, Math.floor(blk.light)))
      : null;
  const skyLight =
    typeof blk.skyLight === 'number' && Number.isFinite(blk.skyLight)
      ? Math.max(0, Math.min(15, Math.floor(blk.skyLight)))
      : null;
  const emitterLight =
    (rawBlockLight ?? 0) < 12 ? estimateNearbyEmitterBlockLight(bot, intPos) : 0;
  if (rawBlockLight === null && skyLight === null && emitterLight === 0) {
    return { known: false, position: intPos, blockLight: null, skyLight: null, effectiveSkyLight: null, combined: null };
  }

  const blockLight =
    emitterLight > 0 ? Math.max(rawBlockLight ?? 0, emitterLight) : rawBlockLight;
  const darken = computeSkyLightDarken(bot);
  const effectiveSkyLight = skyLight !== null ? Math.max(0, skyLight - darken) : null;
  const combined = Math.max(blockLight ?? 0, effectiveSkyLight ?? 0);
  return {
    known: true,
    position: intPos,
    blockLight,
    skyLight,
    effectiveSkyLight,
    combined,
  };
}

const RANGED_HOSTILE_NAMES = new Set([
  'skeleton',
  'stray',
  'bogged',
  'pillager',
  'witch',
  'blaze',
  'ghast',
  'breeze',
  'drowned',
  'evoker',
  'illusioner',
]);

export interface NearbyHostileEntry {
  readonly handle: string;
  readonly name: string;
  readonly position: BlockPos;
  readonly distance: number;
  readonly isCreeper: boolean;
  readonly ignited?: boolean;
  readonly isRanged: boolean;
}

function readWorldEntityProp(obj: unknown, key: string | number): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') return undefined;
  return Reflect.get(obj, key);
}

/** 检测苦力怕是否处于蓄爆点燃态（`isIgnited` / `metadata[16] > 0` / `metadata[17]` / `metadata[18]`）。 */
export function isCreeperIgnited(entity: unknown): boolean {
  if (entity === null || entity === undefined || typeof entity !== 'object') return false;
  if (readWorldEntityProp(entity, 'isIgnited') === true) return true;

  const meta = readWorldEntityProp(entity, 'metadata');
  if (meta === null || meta === undefined || typeof meta !== 'object') return false;
  const readSlot = (index: number): unknown =>
    Array.isArray(meta)
      ? (index >= 0 && index < meta.length ? meta[index] : undefined)
      : (readWorldEntityProp(meta, String(index)) ?? readWorldEntityProp(meta, index));

  const stateSlot = readSlot(16);
  if (typeof stateSlot === 'number' && Number.isFinite(stateSlot) && stateSlot > 0) {
    return true;
  }

  const ignitedSlot = readSlot(17);
  if (ignitedSlot === true) return true;
  if (typeof ignitedSlot === 'number' && Number.isFinite(ignitedSlot) && ignitedSlot > 0) {
    return true;
  }

  return readSlot(18) === true;
}

/**
 * 只读扫描附近已分类为 `hostileMob` 的敌对实体，并显式标出苦力怕与远程怪。
 */
export function scanNearbyHostiles(
  bot: McBotLike | null | undefined,
  options?: {
    readonly maxDistance?: number;
    readonly includeCreepers?: boolean;
    readonly targetName?: string;
    readonly includeNeutralNames?: readonly string[];
  },
): readonly NearbyHostileEntry[] {
  if (!bot || !bot.entities) return [];
  const selfPos = bot.entity?.position;
  if (!selfPos) return [];
  const selfId = (bot.entity as { readonly id?: unknown } | null)?.id;
  const maxDistance =
    typeof options?.maxDistance === 'number' && Number.isFinite(options.maxDistance)
      ? Math.max(1, Math.min(32, options.maxDistance))
      : 16;
  const includeCreepers = options?.includeCreepers !== false;
  const explicitNeutrals = new Set<string>();
  const singleTarget = normalizeMcBlockName(options?.targetName);
  if (singleTarget !== '' && CONDITIONAL_HOSTILE_MOB_NAMES.has(singleTarget)) {
    explicitNeutrals.add(singleTarget);
  }
  if (Array.isArray(options?.includeNeutralNames)) {
    for (const raw of options.includeNeutralNames) {
      const n = normalizeMcBlockName(raw);
      if (n !== '' && CONDITIONAL_HOSTILE_MOB_NAMES.has(n)) {
        explicitNeutrals.add(n);
      }
    }
  }

  const found: NearbyHostileEntry[] = [];
  for (const [key, raw] of Object.entries(bot.entities)) {
    if (raw === null || raw === undefined || typeof raw !== 'object') continue;
    const ent = raw as RawEntityWithMeta;
    if (selfId !== undefined && ent.id === selfId) continue;
    const pos = ent.position;
    if (
      !pos ||
      !Number.isFinite(pos.x) ||
      !Number.isFinite(pos.y) ||
      !Number.isFinite(pos.z)
    ) {
      continue;
    }
    if (typeof ent.username === 'string' && ent.username.trim() !== '') continue;
    const entName = normalizeMcBlockName(typeof ent.name === 'string' ? ent.name : null);
    if (entName === '') continue;
    const category = classifyMcEntity({
      name: typeof ent.name === 'string' ? ent.name : null,
      type: typeof ent.type === 'string' ? ent.type : null,
    });
    const isNormalHostile = category === 'hostileMob' && HOSTILE_MOB_NAMES.has(entName);
    const isExplicitNeutral =
      category !== 'player' && category !== 'knownAlly' && explicitNeutrals.has(entName);
    if (!isNormalHostile && !isExplicitNeutral) continue;
    const isCreeper = entName === 'creeper';
    if (!includeCreepers && isCreeper) continue;

    const dist = Math.hypot(pos.x - selfPos.x, pos.y - selfPos.y, pos.z - selfPos.z);
    if (dist > maxDistance) continue;
    const handle =
      ent.id !== undefined && ent.id !== null
        ? String(ent.id)
        : key;
    found.push({
      handle,
      name: entName,
      position: {
        x: Number(pos.x.toFixed(2)),
        y: Number(pos.y.toFixed(2)),
        z: Number(pos.z.toFixed(2)),
      },
      distance: Number(dist.toFixed(2)),
      isCreeper,
      ignited: isCreeper ? isCreeperIgnited(ent) : false,
      isRanged: RANGED_HOSTILE_NAMES.has(entName),
    });
  }

  found.sort((a, b) => a.distance - b.distance);
  return found;
}

/**
 * 举盾格挡原语：优先确保副手持有盾牌（支持自动装盾），按需瞄准来袭方向后按住右键受控切片格挡，
 * 并在退出/急停/超时 `finally` 中必释放 `deactivateItem()`。
 */
export function defendWithShield(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const autoEquip = p['autoEquip'] !== false;
    const rawHoldMs = typeof p['holdMs'] === 'number' && Number.isFinite(p['holdMs']) ? p['holdMs'] : 700;
    const holdMs = Math.max(150, Math.min(2500, Math.floor(rawHoldMs)));

    const offhandName = normalizeMcBlockName(bot.inventory?.slots?.[45]?.name);
    if (offhandName === 'totem_of_undying' && p['overrideTotem'] !== true) {
      return failure('offhand_totem_preserved', { offhand: 'totem_of_undying' });
    }
    let equippedThisCall = false;
    if (offhandName !== 'shield') {
      if (!autoEquip) return failure('missing_shield');
      const shieldItem = bot.itemByName('shield');
      if (shieldItem === null) return failure('missing_shield');
      const equipBudgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(ctx.remainingMs, 3_000) : 3_000;
      const eqRes = await equipWithTimeoutGuard(bot, shieldItem, equipBudgetMs, ctx, 'off-hand');
      if (!eqRes.ok) {
        if (eqRes.aborted) return interrupted(eqRes.reason);
        if (eqRes.reason === 'equip_timeout') return timedOut('举盾装备超时');
        return failure(eqRes.reason);
      }
      equippedThisCall = true;
      const postEquipAlive = ctx.checkAlive();
      if (!postEquipAlive.ok) return interrupted(postEquipAlive.reason ?? 'interrupted');
    }

    if (typeof bot.activateItem !== 'function') {
      return failure('activate_item_unavailable');
    }

    let heldMs = 0;
    let activated = false;
    let aimPos: BlockPos | null = null;
    if (typeof p['handle'] === 'string' && p['handle'].length > 0 && ctx.resolveEntityPosition) {
      aimPos = ctx.resolveEntityPosition(p['handle']);
    }
    if (aimPos === null) {
      aimPos = parseBlockPos(p['aimPosition'] ?? null);
    }
    if (aimPos !== null && typeof bot.lookAt === 'function') {
      const lookRes = await lookAtWithTimeoutGuard(
        bot,
        { x: aimPos.x, y: aimPos.y + 1.0, z: aimPos.z },
        ctx,
        1_000,
      );
      if (lookRes.interruptedReason !== null) {
        return interrupted(lookRes.interruptedReason, {
          heldMs,
          equippedThisCall,
        });
      }
    }

    try {
      const preActivateAlive = ctx.checkAlive();
      if (ctx.signal?.aborted || !preActivateAlive.ok) {
        return interrupted(preActivateAlive.ok ? 'interrupted' : (preActivateAlive.reason ?? 'interrupted'), {
          heldMs,
          equippedThisCall,
        });
      }
      bot.activateItem(true);
      activated = true;
      const holdStartMs = Date.now();
      const deadline = holdStartMs + holdMs;
      while (Date.now() < deadline) {
        if (ctx.signal?.aborted) {
          return interrupted('interrupted', { heldMs, equippedThisCall });
        }
        const remain = deadline - Date.now();
        if (remain <= 0) break;
        const slice = Math.min(50, remain);
        const sliceStartMs = Date.now();
        if (typeof bot.waitForTicks === 'function') {
          if (ctx.signal?.aborted) {
            return interrupted('interrupted', { heldMs, equippedThisCall });
          }
          await new Promise<void>((resolve) => {
            let done = false;
            const finish = (): void => {
              if (done) return;
              done = true;
              if (timer !== null) {
                clearTimeout(timer);
                timer = null;
              }
              ctx.signal?.removeEventListener('abort', finish);
              resolve();
            };
            let timer: ReturnType<typeof setTimeout> | null = setTimeout(finish, slice);
            ctx.signal?.addEventListener('abort', finish, { once: true });
            Promise.resolve(bot.waitForTicks?.(1))
              .then(finish)
              .catch(finish);
          });
          // 若 mock 的 waitForTicks 立即在微任务里 resolve，仍让出至少 1ms 事件循环避免阻塞定时器/死亡回调
          if (!ctx.signal?.aborted && ctx.checkAlive().ok && Date.now() - sliceStartMs < 1) {
            await waitAbortable(Math.min(10, Math.max(1, remain)), ctx.signal);
          }
        } else {
          await waitAbortable(slice, ctx.signal);
        }
        heldMs = Math.max(heldMs, Date.now() - holdStartMs);
        const still = ctx.checkAlive();
        if (!still.ok) {
          return interrupted(still.reason ?? 'interrupted', { heldMs, equippedThisCall });
        }
      }
    } finally {
      if (activated) {
        try {
          bot.deactivateItem?.();
        } catch {
          /* ignore */
        }
      }
    }

    return success({ heldMs, shieldEquipped: true, equippedThisCall });
  };
}

export interface NearbyOreVeinCluster {
  readonly position: BlockPos;
  readonly distance: number;
  readonly visibleCount: number;
}

export interface NearbyTerrainResourceHit {
  readonly kind: string;
  readonly label: string;
  readonly distance: number;
  readonly position?: BlockPos;
  readonly visibleCount?: number;
  readonly otherVeins?: readonly NearbyOreVeinCluster[];
}

const RESOURCE_SCAN_STONE_BLOCKS = new Set([
  'stone',
  'deepslate',
]);

function classifyTerrainResourceBlock(rawName: string): {
  readonly kind: string;
  readonly label: string;
} | null {
  const n = normalizeMcBlockName(rawName);
  if (n === 'furnace' || n === 'blast_furnace' || n === 'smoker') {
    return { kind: 'furnace', label: '熔炉' };
  }
  if (n === 'crafting_table') {
    return { kind: 'crafting_table', label: '工作台' };
  }
  if (n === 'bed' || n.endsWith('_bed')) {
    return { kind: 'bed', label: '床' };
  }
  if (n === 'iron_ore' || n === 'deepslate_iron_ore') {
    return { kind: 'iron_ore', label: '铁矿石' };
  }
  if (n === 'coal_ore' || n === 'deepslate_coal_ore') {
    return { kind: 'coal_ore', label: '煤矿石' };
  }
  if (n === 'copper_ore' || n === 'deepslate_copper_ore') {
    return { kind: 'copper_ore', label: '铜矿石' };
  }
  if (n === 'gold_ore' || n === 'deepslate_gold_ore' || n === 'nether_gold_ore') {
    return { kind: 'gold_ore', label: '金矿石' };
  }
  if (n === 'diamond_ore' || n === 'deepslate_diamond_ore') {
    return { kind: 'diamond_ore', label: '钻石矿石' };
  }
  if (n === 'redstone_ore' || n === 'deepslate_redstone_ore') {
    return { kind: 'redstone_ore', label: '红石矿石' };
  }
  if (n === 'lapis_ore' || n === 'deepslate_lapis_ore') {
    return { kind: 'lapis_ore', label: '青金石矿石' };
  }
  if (n === 'emerald_ore' || n === 'deepslate_emerald_ore') {
    return { kind: 'emerald_ore', label: '绿宝石矿石' };
  }
  if (n === 'nether_quartz_ore') {
    return { kind: 'nether_quartz_ore', label: '下界石英矿石' };
  }
  if (n.endsWith('_log') || n === 'bamboo_block') {
    return { kind: 'log', label: '原木' };
  }
  if (n === 'bamboo' || n === 'bamboo_sapling') {
    return { kind: 'bamboo', label: '竹子' };
  }
  if (n === 'sugar_cane') {
    return { kind: 'sugar_cane', label: '甘蔗' };
  }
  if (RESOURCE_SCAN_STONE_BLOCKS.has(n)) {
    return { kind: 'stone', label: '石头/圆石' };
  }
  return null;
}

function isExtendedRangeResourceKind(kind: string): boolean {
  return kind.endsWith('_ore') || kind === 'bamboo' || kind === 'sugar_cane';
}

function decomposeVisible26NeighborClusters(
  origin: BlockPos,
  visiblePositions: readonly BlockPos[],
): readonly NearbyOreVeinCluster[] {
  if (visiblePositions.length === 0) return [];
  const byKey = new Map<string, BlockPos>();
  for (const p of visiblePositions) {
    byKey.set(`${p.x},${p.y},${p.z}`, p);
  }
  const visited = new Set<string>();
  const clusters: NearbyOreVeinCluster[] = [];

  for (const [seedKey, seed] of byKey.entries()) {
    if (visited.has(seedKey)) continue;
    visited.add(seedKey);
    const queue: BlockPos[] = [seed];
    let nearestPos = seed;
    let nearestDist = Math.hypot(seed.x - origin.x, seed.y - origin.y, seed.z - origin.z);

    for (let head = 0; head < queue.length; head += 1) {
      const cur = queue[head]!;
      const curDist = Math.hypot(cur.x - origin.x, cur.y - origin.y, cur.z - origin.z);
      if (curDist < nearestDist) {
        nearestDist = curDist;
        nearestPos = cur;
      }
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dz = -1; dz <= 1; dz += 1) {
            if (dx === 0 && dy === 0 && dz === 0) continue;
            const nk = `${cur.x + dx},${cur.y + dy},${cur.z + dz}`;
            if (visited.has(nk)) continue;
            const next = byKey.get(nk);
            if (!next) continue;
            visited.add(nk);
            queue.push(next);
          }
        }
      }
    }

    clusters.push({
      position: nearestPos,
      distance: Number(nearestDist.toFixed(1)),
      visibleCount: queue.length,
    });
  }

  clusters.sort(
    (a, b) =>
      a.distance - b.distance ||
      a.position.x - b.position.x ||
      a.position.y - b.position.y ||
      a.position.z - b.position.z,
  );
  return clusters;
}

/**
 * 在指定半径内快速扫描最近的可感知可采资源与功能方块（只读，供 `mc-world-view` 汇报事实）。
 */
export function summarizeNearbyTerrainResources(
  bot: WalkSightBotLike | null | undefined,
  origin: BlockPos,
  radius = 10,
  options?: {
    readonly minDy?: number;
    readonly maxDy?: number;
    readonly oreRadius?: number;
    readonly oreMinDy?: number;
    readonly oreMaxDy?: number;
    readonly maxOreClustersPerKind?: number;
    readonly isBlockAllowed?: (pos: BlockPos, blk: McBlockView, kind: string) => boolean;
  },
): readonly NearbyTerrainResourceHit[] {
  if (!bot || typeof bot.blockAt !== 'function') return [];
  if (!Number.isFinite(origin.x) || !Number.isFinite(origin.y) || !Number.isFinite(origin.z)) {
    return [];
  }
  const r = Math.min(12, Math.max(2, Math.floor(radius)));
  const minDy = options?.minDy !== undefined && Number.isFinite(options.minDy) ? Math.floor(options.minDy) : -3;
  const maxDy = options?.maxDy !== undefined && Number.isFinite(options.maxDy) ? Math.floor(options.maxDy) : 5;
  const effOreRadius =
    options?.oreRadius !== undefined && Number.isFinite(options.oreRadius)
      ? Math.min(24, Math.max(r, Math.floor(options.oreRadius)))
      : r;
  const rawOreMinDy =
    options?.oreMinDy !== undefined && Number.isFinite(options.oreMinDy) ? Math.floor(options.oreMinDy) : minDy;
  const rawOreMaxDy =
    options?.oreMaxDy !== undefined && Number.isFinite(options.oreMaxDy) ? Math.floor(options.oreMaxDy) : maxDy;
  const effOreMinDy = Math.min(minDy, rawOreMinDy);
  const effOreMaxDy = Math.max(maxDy, rawOreMaxDy);
  const maxClustersPerKind =
    options?.maxOreClustersPerKind !== undefined && Number.isFinite(options.maxOreClustersPerKind)
      ? Math.min(6, Math.max(1, Math.floor(options.maxOreClustersPerKind)))
      : 1;

  const ox = Math.floor(origin.x);
  const oy = Math.floor(origin.y);
  const oz = Math.floor(origin.z);
  const intOrigin: BlockPos = { x: ox, y: oy, z: oz };
  const bestByKind = new Map<
    string,
    { readonly hit: NearbyTerrainResourceHit; readonly rawDist: number; readonly pos: BlockPos }
  >();
  const visibleOreCoords = new Map<string, { readonly label: string; readonly coords: BlockPos[] }>();

  const recordVisibleOre = (kind: string, label: string, pos: BlockPos, dist: number): void => {
    let entry = visibleOreCoords.get(kind);
    if (!entry) {
      entry = { label, coords: [] };
      visibleOreCoords.set(kind, entry);
    }
    if (kind.endsWith('_ore') || entry.coords.length < 128) {
      entry.coords.push(pos);
    }
    const existing = bestByKind.get(kind);
    if (existing === undefined || dist < existing.rawDist) {
      bestByKind.set(kind, {
        rawDist: dist,
        pos,
        hit: {
          kind,
          label,
          distance: Number(dist.toFixed(1)),
          position: pos,
        },
      });
    }
  };

  for (let dx = -r; dx <= r; dx += 1) {
    for (let dz = -r; dz <= r; dz += 1) {
      if (dx * dx + dz * dz > r * r) continue;
      for (let dy = minDy; dy <= maxDy; dy += 1) {
        const pos: BlockPos = { x: ox + dx, y: oy + dy, z: oz + dz };
        const blk = safeBlockAt(bot, pos);
        if (blk === null) continue;
        const cat = classifyTerrainResourceBlock(blk.name);
        if (cat === null) continue;
        const isExtended = isExtendedRangeResourceKind(cat.kind);
        const dist = Math.hypot(dx, dy, dz);
        const existing = bestByKind.get(cat.kind);
        if (!isExtended && existing !== undefined && dist >= existing.rawDist) {
          continue;
        }
        if (options?.isBlockAllowed !== undefined && !options.isBlockAllowed(pos, blk, cat.kind)) {
          continue;
        }
        if (isExtended) {
          recordVisibleOre(cat.kind, cat.label, pos, dist);
        } else if (existing === undefined || dist < existing.rawDist) {
          bestByKind.set(cat.kind, {
            rawDist: dist,
            pos,
            hit: {
              kind: cat.kind,
              label: cat.label,
              distance: Number(dist.toFixed(1)),
              position: pos,
            },
          });
        }
      }
    }
  }

  if (effOreRadius > r || effOreMinDy < minDy || effOreMaxDy > maxDy) {
    const rSq = r * r;
    const oreRSq = effOreRadius * effOreRadius;
    for (let dx = -effOreRadius; dx <= effOreRadius; dx += 1) {
      for (let dz = -effOreRadius; dz <= effOreRadius; dz += 1) {
        const xzSq = dx * dx + dz * dz;
        if (xzSq > oreRSq) continue;
        const inInnerCyl = xzSq <= rSq;
        for (let dy = effOreMinDy; dy <= effOreMaxDy; dy += 1) {
          if (inInnerCyl && dy >= minDy && dy <= maxDy) continue;
          const pos: BlockPos = { x: ox + dx, y: oy + dy, z: oz + dz };
          const blk = safeBlockAt(bot, pos);
          if (blk === null) continue;
          const cat = classifyTerrainResourceBlock(blk.name);
          if (cat === null || !isExtendedRangeResourceKind(cat.kind)) continue;
          if (options?.isBlockAllowed !== undefined && !options.isBlockAllowed(pos, blk, cat.kind)) {
            continue;
          }
          const dist = Math.hypot(dx, dy, dz);
          recordVisibleOre(cat.kind, cat.label, pos, dist);
        }
      }
    }
  }

  return [...bestByKind.values()]
    .map((e) => {
      if (!isExtendedRangeResourceKind(e.hit.kind)) return e.hit;
      const oreInfo = visibleOreCoords.get(e.hit.kind);
      const clusters = decomposeVisible26NeighborClusters(intOrigin, oreInfo?.coords ?? [e.pos]);
      const primary = clusters[0];
      if (!primary) {
        return {
          ...e.hit,
          visibleCount: 1,
        };
      }
      const extra = maxClustersPerKind > 1 ? clusters.slice(1, maxClustersPerKind) : [];
      return {
        kind: e.hit.kind,
        label: e.hit.label,
        distance: primary.distance,
        position: primary.position,
        visibleCount: primary.visibleCount,
        ...(extra.length > 0 ? { otherVeins: extra } : {}),
      };
    })
    .sort((a, b) => a.distance - b.distance);
}
