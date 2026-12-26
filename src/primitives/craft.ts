/**
 * MC 物品合成原语（2×2 背包合成 + 3×3 工作台合成、基础木料自动展开、精准缺料枚举与防挂死保护）。
 *
 * 针对 Mineflayer 4.39 / MC 1.21.1 的真实陷阱加固：
 *   1. `bot.craft(recipe, craftTimes, craftingTable)` 的数量参数是「合成次数」而非「产出件数」；
 *   2. 1.21.1 `stick` 有 12 条配方（首条为竹子），优选木板配方并按 `requiresTable` / 总缺料排序；
 *   3. `bot.craft` 内部在 1.21.1（`stateIdUsed=true`）点击部分配方格与结果槽 `0` 时，`waitForWindowUpdate`
 *      常因服务端不发 `set_slot(winId, 0, EMPTY)` 而永久悬挂：调用前强检距离 <= 4.5 格并取消潜行，
 *      全程串行加锁、100ms 判定无进展即触发 `bot._syncWindow` 刷新真实槽位/指针状态并解除等待，
 *      完成与异常收尾时同步并清理 2×2 指针与残留格，杜绝并发串包或 `gained=0` 假成功。
 */

import { resolveMcReadableItemId } from '../perception/narrative.js';
import { normalizeMcBlockName } from '../runtime/supervisor.js';
import {
  LOG_TO_PLANKS,
  hasItemEnchantments,
  parseToolDescriptor,
  plankYieldForLog,
  readItemDurability,
} from './tool-strategy.js';
import type { Json, PrimitiveContext, PrimitiveResult } from './types.js';
import {
  failure,
  interrupted,
  invalidated,
  success,
  timedOut,
} from './types.js';
import {
  faceBlock,
  parseBlockPos,
  toVec3,
  type BlockPos,
  type McBlockView,
  type McBotLike,
  type McInventoryItemView,
  type McRecipeLike,
  type McWindowLike,
} from './world.js';

export type { McWindowLike } from './world.js';

export interface MissingIngredientItem {
  readonly item: string;
  readonly needed: number;
  readonly have: number;
  readonly missing: number;
}

function resolveItemNameById(bot: McBotLike, itemId: number): string {
  const byId = bot.registry?.items?.[itemId];
  if (byId && typeof byId.name === 'string' && byId.name !== '') {
    return normalizeMcBlockName(byId.name);
  }
  const byName = bot.registry?.itemsByName;
  if (byName) {
    for (const [k, v] of Object.entries(byName)) {
      if (v && v.id === itemId) return normalizeMcBlockName(k);
    }
  }
  return `item#${itemId}`;
}

const CRAFT_PLURAL_AND_COLLOQUIAL_ALIASES: Readonly<Record<string, string>> = {
  torches: 'torch',
  sticks: 'stick',
  chests: 'chest',
  furnaces: 'furnace',
  beds: 'white_bed',
  crafting_tables: 'crafting_table',
  iron_pickaxes: 'iron_pickaxe',
  stone_pickaxes: 'stone_pickaxe',
  wooden_pickaxes: 'wooden_pickaxe',
  diamond_pickaxes: 'diamond_pickaxe',
  iron_swords: 'iron_sword',
  shields: 'shield',
  ladders: 'ladder',
  boats: 'oak_boat',
  doors: 'oak_door',
  buckets: 'bucket',
};

/** 归一化合成目标名称（去除尾随 `×数量`、解析中文物品名及常见英文复数/泛称 `planks`）。 */
export function normalizeCraftItemName(rawName: string, bot?: McBotLike): string {
  const trimmed = rawName.trim();
  if (trimmed === '') return '';
  const strippedCount = trimmed
    .replace(/\s*[×xX*]\s*\d+\s*$/u, '')
    .replace(/\s+\d+\s*$/u, '')
    .trim();
  const base = strippedCount !== '' ? strippedCount : trimmed;
  const resolvedCn = resolveMcReadableItemId(base);
  const candidate = normalizeMcBlockName(resolvedCn ?? base);
  if (candidate === '') return '';

  const byName = bot?.registry?.itemsByName;
  if (byName && Object.hasOwn(byName, candidate)) {
    return candidate;
  }

  if (Object.hasOwn(CRAFT_PLURAL_AND_COLLOQUIAL_ALIASES, candidate)) {
    return CRAFT_PLURAL_AND_COLLOQUIAL_ALIASES[candidate]!;
  }

  if (candidate === 'planks') {
    const items = typeof bot?.inventory?.items === 'function' ? (bot.inventory.items() ?? []) : [];
    for (const it of items) {
      if (!it || typeof it.name !== 'string') continue;
      const n = normalizeMcBlockName(it.name);
      if (n.endsWith('_planks')) return n;
      if (Object.hasOwn(LOG_TO_PLANKS, n)) return LOG_TO_PLANKS[n]!;
    }
    return 'oak_planks';
  }

  if (byName) {
    if (candidate.endsWith('es') && candidate.length > 3) {
      const noEs = candidate.slice(0, -2);
      if (Object.hasOwn(byName, noEs)) return noEs;
    }
    if (candidate.endsWith('s') && candidate.length > 2) {
      const noS = candidate.slice(0, -1);
      if (Object.hasOwn(byName, noS)) return noS;
    }
  }

  return candidate;
}

function resolveItemIdByName(bot: McBotLike, name: string): number | null {
  const normalized = normalizeMcBlockName(name);
  const byName = bot.registry?.itemsByName;
  const entry = byName && Object.hasOwn(byName, normalized) ? byName[normalized] : undefined;
  if (entry && typeof entry.id === 'number') return entry.id;
  const items = bot.registry?.items;
  if (items) {
    for (const v of Object.values(items)) {
      if (v && normalizeMcBlockName(v.name) === normalized) return v.id;
    }
  }
  return null;
}

function countItemInInventory(bot: McBotLike, itemId: number, metadata: number | null): number {
  const inv = bot.inventory;
  if (!inv) return 0;
  if (typeof inv.count === 'function') {
    const c = inv.count(itemId, metadata);
    if (typeof c === 'number' && Number.isFinite(c)) return Math.max(0, Math.floor(c));
  }
  const targetName = resolveItemNameById(bot, itemId);
  let total = 0;
  for (const it of inv.items()) {
    if (!it) continue;
    const matchId = typeof it.type === 'number' && it.type === itemId;
    const matchName =
      typeof it.name === 'string' && normalizeMcBlockName(it.name) === targetName;
    if (matchId || matchName) {
      total += typeof it.count === 'number' && Number.isFinite(it.count) ? Math.max(0, Math.floor(it.count)) : 1;
    }
  }
  return total;
}

function summarizeRecipeMissing(
  bot: McBotLike,
  recipe: McRecipeLike,
  desiredCount: number,
): {
  readonly craftTimes: number;
  readonly missing: readonly MissingIngredientItem[];
  readonly totalMissingCount: number;
  readonly reservedPlanksBySpecies: ReadonlyMap<string, number>;
  readonly neededPlanksBySpecies: ReadonlyMap<string, number>;
} {
  const yieldPerCraft = Math.max(1, recipe.result?.count ?? 1);
  const craftTimes = Math.max(1, Math.ceil(desiredCount / yieldPerCraft));
  const agg = new Map<string, { readonly id: number; readonly metadata: number | null; countPerCraft: number }>();

  for (const d of recipe.delta ?? []) {
    if (!d || d.count >= 0) continue;
    const key = `${d.id}:${d.metadata ?? 'any'}`;
    const existing = agg.get(key);
    if (existing) {
      existing.countPerCraft += -d.count;
    } else {
      agg.set(key, { id: d.id, metadata: d.metadata ?? null, countPerCraft: -d.count });
    }
  }

  const missing: MissingIngredientItem[] = [];
  const reservedPlanksBySpecies = new Map<string, number>();
  const neededPlanksBySpecies = new Map<string, number>();
  let totalMissingCount = 0;
  for (const req of agg.values()) {
    const itemName = resolveItemNameById(bot, req.id);
    const needed = req.countPerCraft * craftTimes;
    const have = countItemInInventory(bot, req.id, req.metadata);
    if (itemName.endsWith('_planks')) {
      neededPlanksBySpecies.set(
        itemName,
        (neededPlanksBySpecies.get(itemName) ?? 0) + needed,
      );
      if (have > 0) {
        reservedPlanksBySpecies.set(
          itemName,
          (reservedPlanksBySpecies.get(itemName) ?? 0) + Math.min(needed, have),
        );
      }
    }
    if (have < needed) {
      const diff = needed - have;
      totalMissingCount += diff;
      missing.push({
        item: itemName,
        needed,
        have,
        missing: diff,
      });
    }
  }

  return { craftTimes, missing, totalMissingCount, reservedPlanksBySpecies, neededPlanksBySpecies };
}

function isBambooRecipe(bot: McBotLike, recipe: McRecipeLike): boolean {
  for (const d of recipe.delta ?? []) {
    if (d && d.count < 0 && resolveItemNameById(bot, d.id) === 'bamboo') {
      return true;
    }
  }
  return false;
}

function pickPreferredRecipe(
  bot: McBotLike,
  recipes: readonly McRecipeLike[],
): McRecipeLike | null {
  if (recipes.length === 0) return null;
  const nonBamboo = recipes.filter((r) => !isBambooRecipe(bot, r));
  const pool = nonBamboo.length > 0 ? nonBamboo : recipes;
  return (
    [...pool].sort((a, b) => {
      if (a.requiresTable !== b.requiresTable) return a.requiresTable ? 1 : -1;
      return (b.result?.count ?? 1) - (a.result?.count ?? 1);
    })[0] ?? null
  );
}

interface PlankSpeciesSupply {
  existing: number;
  logsRemaining: number;
  yieldPerLog: number;
}

function buildPlankSupplyBySpecies(
  bot: McBotLike,
  reservedPlanksBySpecies?: ReadonlyMap<string, number>,
): Map<string, PlankSpeciesSupply> {
  const map = new Map<string, PlankSpeciesSupply>();
  const ensure = (plankName: string, yieldPerLog = 4): PlankSpeciesSupply => {
    let cur = map.get(plankName);
    if (!cur) {
      cur = { existing: 0, logsRemaining: 0, yieldPerLog };
      map.set(plankName, cur);
    }
    return cur;
  };

  for (const it of bot.inventory?.items?.() ?? []) {
    if (!it || typeof it.name !== 'string') continue;
    const name = normalizeMcBlockName(it.name);
    const cnt =
      typeof it.count === 'number' && Number.isFinite(it.count) ? Math.max(0, Math.floor(it.count)) : 1;
    if (name.endsWith('_planks')) {
      ensure(name, 4).existing += cnt;
    } else if (Object.hasOwn(LOG_TO_PLANKS, name)) {
      const plankName = LOG_TO_PLANKS[name]!;
      const y = plankYieldForLog(name);
      const entry = ensure(plankName, y);
      entry.logsRemaining += cnt;
      entry.yieldPerLog = y;
    }
  }

  if (reservedPlanksBySpecies) {
    for (const [plankName, reserved] of reservedPlanksBySpecies) {
      const entry = map.get(plankName);
      if (entry) {
        entry.existing = Math.max(0, entry.existing - reserved);
      }
    }
  }
  return map;
}

function evaluateWoodExpandability(
  bot: McBotLike,
  missing: readonly MissingIngredientItem[],
  reservedPlanksBySpecies?: ReadonlyMap<string, number>,
): { readonly unexpandableDeficit: number; readonly woodPlanksNeeded: number } {
  const supply = buildPlankSupplyBySpecies(bot, reservedPlanksBySpecies);
  let unexpandableDeficit = 0;
  let woodPlanksNeeded = 0;

  for (const m of missing) {
    if (m.item.endsWith('_planks')) {
      woodPlanksNeeded += m.missing;
      const entry = supply.get(m.item);
      if (!entry || entry.logsRemaining <= 0) {
        unexpandableDeficit += m.missing;
        continue;
      }
      const logsUsed = Math.min(entry.logsRemaining, Math.ceil(m.missing / entry.yieldPerLog));
      const produced = logsUsed * entry.yieldPerLog;
      const covered = Math.min(m.missing, produced);
      entry.logsRemaining -= logsUsed;
      entry.existing += produced - covered;
      unexpandableDeficit += m.missing - covered;
    } else if (m.item !== 'stick') {
      unexpandableDeficit += m.missing;
    }
  }

  const stickMissing = missing
    .filter((m) => m.item === 'stick')
    .reduce((acc, m) => acc + m.missing, 0);
  if (stickMissing > 0) {
    const neededBatches = Math.ceil(stickMissing / 4);
    woodPlanksNeeded += neededBatches * 2;
    for (let b = 0; b < neededBatches; b += 1) {
      // 优先消耗已拆出的整对余量木板，其次拆解储量充裕的原木种类
      let allocated = false;
      for (const entry of supply.values()) {
        if (entry.existing >= 2) {
          entry.existing -= 2;
          allocated = true;
          break;
        }
      }
      if (!allocated) {
        for (const entry of supply.values()) {
          if (entry.existing + entry.logsRemaining * entry.yieldPerLog >= 2) {
            while (entry.existing < 2 && entry.logsRemaining > 0) {
              entry.logsRemaining -= 1;
              entry.existing += entry.yieldPerLog;
            }
            if (entry.existing >= 2) {
              entry.existing -= 2;
              allocated = true;
              break;
            }
          }
        }
      }
      if (!allocated) {
        unexpandableDeficit += 2;
      }
    }
  }

  return { unexpandableDeficit, woodPlanksNeeded };
}

function canSatisfyByExpandingWood(
  bot: McBotLike,
  missing: readonly MissingIngredientItem[],
  reservedPlanksBySpecies?: ReadonlyMap<string, number>,
): boolean {
  const res = evaluateWoodExpandability(bot, missing, reservedPlanksBySpecies);
  return res.woodPlanksNeeded > 0 && res.unexpandableDeficit === 0;
}

export interface BotWindowState {
  activePromise: Promise<unknown> | null;
  activeTurnToken: symbol | null;
  activeOrphanedAt: number | null;
  activeCancel: (() => void) | null;
  queueTail: Promise<void>;
  inventoryDesynced: boolean;
}

/**
 * 已执行过关闭清理的窗口实例集合（跨 `craft.ts` 与 `CharacterRuntime` 共享）。
 * 防止同一窗口被重复调用 `closeWindow()` 引发重复 `close_window` 协议包或过期 `copyInventory` 覆盖新同步背包。
 */
export const closedWindows = new WeakSet<object>();

/**
 * `createRunScopedBot` 等包装 Proxy 通过该 Symbol 返回底层持久 `Bot` 实例以共享 1.21.1 窗口串行锁。
 * 安全约束：通过该密钥解包后绝不能跳过 `ctx.checkAlive()` 门控直接执行窗口或发包操作。
 */
export const WINDOW_STATE_KEY = Symbol.for('wisp.mc.windowStateTarget');

/** 兼容保留 `CRAFT_STATE_KEY` 导出名（与 `WINDOW_STATE_KEY` 共同支持 Proxy 解包）。 */
export const CRAFT_STATE_KEY = Symbol.for('wisp.mc.craftStateTarget');

type WindowClientLike = {
  write?: (name: string, params: Record<string, unknown>) => unknown;
};

type WindowGuardTargetBot = McBotLike & {
  clickWindow?: (slot: number, mouseButton: number, mode: number) => Promise<void>;
  putAway?: (slot: number) => Promise<void>;
  putSelectedItemRange?: (
    start: number,
    end: number,
    window: McWindowLike,
    slot: number | null,
  ) => Promise<void>;
  transfer?: NonNullable<McBotLike['transfer']>;
  activateBlock?: NonNullable<McBotLike['activateBlock']>;
  _syncWindow?: (window: McWindowLike) => Promise<void>;
  closeWindow?: (window: McWindowLike) => void | Promise<void>;
  _client?: WindowClientLike;
};

interface OrphanGuardEntry {
  count: number;
  reason: string;
  expiresAt: number;
}

interface OrphanWindowZeroEntry {
  readonly reason: string;
  readonly expiresAt: number;
  readonly onlyWhileBlocked: boolean;
  readonly checkAlive?: () => { readonly ok: boolean; readonly reason?: string };
}

interface ActiveWindowTurnGuardState {
  readonly turnToken: symbol;
  readonly isGuardTripped: () => boolean;
  readonly readBlockReason: () => string;
  readonly hasActiveOwnActivateBlock: (locKey: string) => boolean;
  readonly onActivateBlockPromise: (rawPromise: Promise<unknown>, locKey: string) => void;
}

interface WindowGuardStoreEntry {
  installed: boolean;
  generation: number;
  activeTurn: ActiveWindowTurnGuardState | null;
  orphanedWindowIds: Map<number, OrphanGuardEntry>;
  orphanedBlockPlaces: Map<string, OrphanGuardEntry>;
  orphanedWindowZeroEntries: Map<symbol, OrphanWindowZeroEntry>;
  clientWriteWrapped: boolean;
  origClick: WindowGuardTargetBot['clickWindow'];
  origPutAway: WindowGuardTargetBot['putAway'];
  origPutRange: WindowGuardTargetBot['putSelectedItemRange'];
  origTransfer: WindowGuardTargetBot['transfer'];
  origActivateBlock: WindowGuardTargetBot['activateBlock'];
  origSync: WindowGuardTargetBot['_syncWindow'];
  origClose: WindowGuardTargetBot['closeWindow'];
  origClient: WindowClientLike | undefined;
  origClientWrite: WindowClientLike['write'];
}

const botWindowStates = new WeakMap<object, BotWindowState>();
const windowGuardStores = new WeakMap<object, WindowGuardStoreEntry>();
const runtimeBlockedChecks = new WeakMap<object, () => string | null>();

const SYNC_BACKOFF_MS = [100, 250, 500] as const;
const MAX_STALL_SYNC_ATTEMPTS = 3;
const MAX_TOTAL_SYNC_PER_CRAFT = 24;
const SYNC_POLL_INTERVAL_MS = 50;
const ORPHAN_WINDOW_ID_TTL_MS = 10_000;
const ORPHAN_BLOCK_PLACE_TTL_MS = 2500;
const ORPHAN_2X2_WINDOW_ZERO_TTL_MS = 600;
const ORPHAN_DETACH_MS = 500;

/**
 * 为 `CharacterRuntime` 注册实时的运行时阻塞检查（如 `disposed` / `bot_dead` / `manual_halt`），
 * 使 120ms 排空窗期之外迟到的 `window_click(windowId: 0)` / `block_place` 在急停/死亡/停机状态下仍受拦截，
 * 且恢复运行后不阻碍正常 `bot.equip` 等 `windowId: 0` 操作。传 `null` 可注销检查。
 */
export function registerWindowRuntimeBlockCheck(
  bot: McBotLike | null | undefined,
  checkBlocked: (() => string | null) | null,
): void {
  if (bot === null || bot === undefined) return;
  const key = readUnderlyingWindowTarget(bot);
  if (checkBlocked === null) {
    runtimeBlockedChecks.delete(key);
  } else {
    runtimeBlockedChecks.set(key, checkBlocked);
  }
}

/** 判断窗口对象是否属于内部超时/中止唤醒哨兵窗口（禁止对其发 `closeWindow` 协议包）。 */
export function isAbortSentinelWindow(win: McWindowLike | null | undefined): boolean {
  if (win === null || win === undefined) return false;
  return (
    win.type === '__wisp_craft_abort__' ||
    (typeof win.id === 'number' && Number.isFinite(win.id) && win.id < 0)
  );
}

/** 解包外层 run-scoped 代理获取持久 Bot；任何底层窗口同步或关闭都必须先经 `ctx.checkAlive()` 门控（halt/超时善后除外）。 */
export function unwrapWindowBot(bot: McBotLike): McBotLike {
  let cur: unknown = bot;
  for (let depth = 0; depth < 4 && typeof cur === 'object' && cur !== null; depth += 1) {
    const byWindowKey: unknown = Reflect.get(cur, WINDOW_STATE_KEY);
    if (typeof byWindowKey === 'object' && byWindowKey !== null && byWindowKey !== cur) {
      cur = byWindowKey;
      continue;
    }
    const byCraftKey: unknown = Reflect.get(cur, CRAFT_STATE_KEY);
    if (typeof byCraftKey === 'object' && byCraftKey !== null && byCraftKey !== cur) {
      cur = byCraftKey;
      continue;
    }
    break;
  }
  return (typeof cur === 'object' && cur !== null ? cur : bot) as McBotLike;
}

function readUnderlyingWindowTarget(bot: McBotLike): object {
  const unwrapped = unwrapWindowBot(bot);
  return unwrapped.inventory ?? unwrapped;
}

export function getBotWindowState(bot: McBotLike): BotWindowState {
  const key = readUnderlyingWindowTarget(bot);
  let state = botWindowStates.get(key);
  if (state === undefined) {
    state = {
      activePromise: null,
      activeTurnToken: null,
      activeOrphanedAt: null,
      activeCancel: null,
      queueTail: Promise.resolve(),
      inventoryDesynced: false,
    };
    botWindowStates.set(key, state);
  }
  return state;
}

/** 同步触发当前活跃窗口会话的中止回调，供 `CharacterRuntime` 在急停/死亡/停机时即时断包。 */
export function cancelActiveWindowSession(bot: McBotLike | null | undefined): void {
  if (bot === null || bot === undefined) return;
  try {
    const state = botWindowStates.get(readUnderlyingWindowTarget(bot));
    state?.activeCancel?.();
  } catch {
    /* ignore */
  }
}

export function hasSyncWindowSupport(bot: McBotLike): boolean {
  return typeof unwrapWindowBot(bot)._syncWindow === 'function';
}

export async function syncWindowBounded(
  bot: McBotLike,
  window: McWindowLike | null | undefined,
  maxWaitMs: number,
  bypassAbortGuard = false,
): Promise<boolean> {
  const hostBot = unwrapWindowBot(bot);
  const rawSync = bypassAbortGuard
    ? (windowGuardStores.get(readUnderlyingWindowTarget(hostBot))?.origSync ?? hostBot._syncWindow)
    : hostBot._syncWindow;
  if (typeof rawSync !== 'function' || window === null || window === undefined) {
    return false;
  }
  const waitMs = Math.max(40, Math.min(800, maxWaitMs));
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      rawSync.call(hostBot, window).then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), waitMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function safeCloseWindowQuietly(
  bot: McBotLike,
  explicitWindow?: McWindowLike | null,
): Promise<void> {
  const hostBot = unwrapWindowBot(bot);
  const candidateExplicit =
    explicitWindow && !isAbortSentinelWindow(explicitWindow) && !closedWindows.has(explicitWindow)
      ? explicitWindow
      : null;
  const activeWin = hostBot.currentWindow ?? candidateExplicit;
  if (
    activeWin === null ||
    activeWin === undefined ||
    isAbortSentinelWindow(activeWin) ||
    closedWindows.has(activeWin)
  ) {
    return;
  }
  closedWindows.add(activeWin);

  const closable = activeWin as McWindowLike & {
    close?: () => void | Promise<void>;
    emit?: (eventName: string | symbol, ...args: unknown[]) => boolean;
  };
  if (activeWin === hostBot.currentWindow && typeof closable.close === 'function') {
    try {
      await Promise.resolve(closable.close()).catch(() => {});
    } catch {
      /* ignore cleanup error */
    }
    return;
  }
  if (typeof hostBot.closeWindow === 'function') {
    const winSlots = Array.isArray(activeWin.slots) ? (activeWin.slots as unknown[]) : null;
    const invObj = hostBot.inventory;
    const invSlots = Array.isArray(invObj?.slots) ? (invObj.slots as unknown[]) : null;
    const restores: Array<readonly [number, unknown]> = [];
    if (
      typeof closable.close !== 'function' &&
      activeWin !== invObj &&
      winSlots !== null &&
      invSlots !== null
    ) {
      const winStart =
        typeof activeWin.inventoryStart === 'number' && Number.isFinite(activeWin.inventoryStart)
          ? activeWin.inventoryStart
          : -1;
      const winEnd =
        typeof activeWin.inventoryEnd === 'number' && Number.isFinite(activeWin.inventoryEnd)
          ? activeWin.inventoryEnd
          : -1;
      if (winStart >= 0 && winEnd > winStart) {
        const botStart =
          typeof invObj?.inventoryStart === 'number' && Number.isFinite(invObj.inventoryStart)
            ? invObj.inventoryStart
            : 9;
        const slotOffset = winStart - botStart;
        const upper = Math.min(winEnd, winSlots.length);
        let allEmptyInWin = true;
        let hasAnyInvItem = false;
        for (let i = winStart; i < upper; i += 1) {
          if (winSlots[i] !== null && winSlots[i] !== undefined) {
            allEmptyInWin = false;
            break;
          }
          const invSlot = i - slotOffset;
          if (invSlot >= 0 && invSlot < invSlots.length && invSlots[invSlot] !== null && invSlots[invSlot] !== undefined) {
            hasAnyInvItem = true;
          }
        }
        if (allEmptyInWin && hasAnyInvItem) {
          for (let i = winStart; i < upper; i += 1) {
            const invSlot = i - slotOffset;
            if (invSlot >= 0 && invSlot < invSlots.length && invSlots[invSlot] !== null && invSlots[invSlot] !== undefined) {
              restores.push([i, winSlots[i]]);
              winSlots[i] = invSlots[invSlot];
            }
          }
        }
      }
    }
    try {
      await Promise.resolve(hostBot.closeWindow(activeWin)).catch(() => {});
    } catch {
      /* ignore cleanup error */
    } finally {
      if (winSlots !== null && restores.length > 0) {
        for (const [idx, prev] of restores) {
          winSlots[idx] = prev;
        }
      }
    }
    try {
      closable.emit?.('close');
    } catch {
      /* ignore */
    }
    return;
  }
  if (typeof closable.close === 'function') {
    try {
      await Promise.resolve(closable.close()).catch(() => {});
    } catch {
      /* ignore cleanup error */
    }
  }
}

export type WindowWatchdogOutcome =
  | { readonly kind: 'done' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'timeout'; readonly stallSyncAttempts: number }
  | { readonly kind: 'interrupted'; readonly reason: string };

type BotWithWindowEvents = McBotLike & {
  on?: (eventName: string, listener: (win: McWindowLike) => void) => void;
  off?: (eventName: string, listener: (win: McWindowLike) => void) => void;
  removeListener?: (eventName: string, listener: (win: McWindowLike) => void) => void;
  listenerCount?: (eventName: string) => number;
  eventNames?: () => Array<string | symbol>;
  emit?: (eventName: string | symbol, ...args: unknown[]) => boolean;
};

export async function runWithWindowSlotSyncWatchdog(
  bot: McBotLike,
  op: () => Promise<unknown>,
  maxWaitMs: number,
  checkAlive?: () => { readonly ok: boolean; readonly reason?: string },
  onObservedWindow?: (win: McWindowLike) => void,
  watchSlotEvents: readonly string[] = ['updateSlot:0'],
): Promise<WindowWatchdogOutcome> {
  const hostBot = unwrapWindowBot(bot);
  const hostEvents = hostBot as BotWithWindowEvents;
  const attachableWindows = new Set<McWindowLike>();
  let lastSlotEventAt = Date.now();
  let lastListenerSeenAt: number | null = null;
  let syncInFlight = false;
  let lastSyncAt = 0;
  let stallAttempts = 0;
  let totalSyncAttempts = 0;

  const onSlotEvent = (): void => {
    lastSlotEventAt = Date.now();
    lastListenerSeenAt = null;
    stallAttempts = 0;
  };
  const detachListener = (win: McWindowLike): void => {
    const offFn = win.removeListener ?? win.off;
    if (typeof offFn === 'function') {
      for (const evt of watchSlotEvents) {
        try {
          offFn.call(win, evt, onSlotEvent);
        } catch {
          /* ignore */
        }
      }
    }
  };
  const ensureTracked = (win: McWindowLike | null | undefined): void => {
    if (win === null || win === undefined) return;
    if (win !== hostBot.inventory) {
      onObservedWindow?.(win);
    }
    if (attachableWindows.has(win) || typeof win.on !== 'function') {
      return;
    }
    let attachedAny = false;
    for (const evt of watchSlotEvents) {
      try {
        win.on(evt, onSlotEvent);
        attachedAny = true;
      } catch {
        /* ignore */
      }
    }
    if (attachedAny) {
      attachableWindows.add(win);
    }
  };
  const onWindowOpen = (win: McWindowLike): void => {
    ensureTracked(win);
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  try {
    if (typeof hostEvents.on === 'function') {
      try {
        hostEvents.on('windowOpen', onWindowOpen);
      } catch {
        /* ignore */
      }
    }
    const opPromise: Promise<WindowWatchdogOutcome> = op().then(
      () => ({ kind: 'done' as const }),
      (err: unknown) => ({
        kind: 'error' as const,
        message: err instanceof Error ? err.message : String(err),
      }),
    );

    if (typeof hostBot._syncWindow === 'function') {
      ensureTracked(hostBot.currentWindow ?? hostBot.inventory ?? null);
    }

    const guardPromise = new Promise<WindowWatchdogOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout', stallSyncAttempts: stallAttempts }), Math.max(50, maxWaitMs));
      if (checkAlive !== undefined || typeof hostBot._syncWindow === 'function') {
        pollTimer = setInterval(() => {
          if (checkAlive !== undefined) {
            const chk = checkAlive();
            if (!chk.ok) {
              resolve({ kind: 'interrupted', reason: chk.reason ?? 'interrupted' });
              return;
            }
          }
          if (typeof hostBot._syncWindow === 'function') {
            const activeWin = hostBot.currentWindow ?? hostBot.inventory ?? null;
            ensureTracked(activeWin);
            if (activeWin !== null && typeof activeWin.listenerCount === 'function') {
              const baseline = attachableWindows.has(activeWin) ? 1 : 0;
              const hasWaitingListener = watchSlotEvents.some(
                (evt) => activeWin.listenerCount!(evt) > baseline,
              );
              if (hasWaitingListener) {
                const now = Date.now();
                if (lastListenerSeenAt === null) lastListenerSeenAt = now;
                if (
                  !syncInFlight &&
                  stallAttempts < MAX_STALL_SYNC_ATTEMPTS &&
                  totalSyncAttempts < MAX_TOTAL_SYNC_PER_CRAFT
                ) {
                  const waitBackoff =
                    SYNC_BACKOFF_MS[Math.min(stallAttempts, SYNC_BACKOFF_MS.length - 1)] ?? 500;
                  const anchor = Math.max(lastSlotEventAt, lastListenerSeenAt, lastSyncAt);
                  if (now - anchor >= waitBackoff) {
                    syncInFlight = true;
                    lastSyncAt = now;
                    stallAttempts += 1;
                    totalSyncAttempts += 1;
                    void syncWindowBounded(hostBot, activeWin, 450).finally(() => {
                      syncInFlight = false;
                      lastSyncAt = Date.now();
                    });
                  }
                }
              } else {
                lastListenerSeenAt = null;
                stallAttempts = 0;
              }
            }
          }
        }, SYNC_POLL_INTERVAL_MS);
      }
    });

    return await Promise.race([opPromise, guardPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (pollTimer !== null) clearInterval(pollTimer);
    const offBot = hostEvents.removeListener ?? hostEvents.off;
    if (typeof offBot === 'function') {
      try {
        offBot.call(hostEvents, 'windowOpen', onWindowOpen);
      } catch {
        /* ignore */
      }
    }
    for (const win of attachableWindows) detachListener(win);
  }
}

export async function recoverWindowWorkspace(
  bot: McBotLike,
  budgetMs: number,
  options: {
    readonly closeOpenWindow?: boolean;
    readonly checkAlive?: () => { readonly ok: boolean; readonly reason?: string };
  } = {},
): Promise<void> {
  const isAlive = (): boolean => options.checkAlive?.().ok ?? true;
  if (!isAlive()) return;

  const hostBot = unwrapWindowBot(bot);
  const deadline = Date.now() + Math.max(80, Math.min(1800, budgetMs));

  if (options.closeOpenWindow !== false && hostBot.currentWindow !== null && hostBot.currentWindow !== undefined) {
    if (typeof hostBot._syncWindow === 'function') {
      await syncWindowBounded(hostBot, hostBot.currentWindow, Math.min(400, deadline - Date.now()));
      if (!isAlive()) return;
    }
    await safeCloseWindowQuietly(hostBot);
    if (!isAlive()) return;
  }

  if (typeof hostBot._syncWindow !== 'function' || !hostBot.inventory) {
    return;
  }

  const inv = hostBot.inventory;
  await syncWindowBounded(hostBot, inv, Math.min(450, Math.max(50, deadline - Date.now())));
  if (!isAlive()) return;

  const invStart =
    typeof inv.inventoryStart === 'number' && Number.isFinite(inv.inventoryStart) ? inv.inventoryStart : 9;
  const invEnd =
    typeof inv.inventoryEnd === 'number' && Number.isFinite(inv.inventoryEnd) ? inv.inventoryEnd : 45;

  const flushCursor = async (): Promise<void> => {
    if (!isAlive()) return;
    if (
      inv.selectedItem !== null &&
      inv.selectedItem !== undefined &&
      typeof hostBot.putSelectedItemRange === 'function'
    ) {
      let t: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          hostBot.putSelectedItemRange(invStart, invEnd, inv, null).catch(() => {}),
          new Promise<void>((resolve) => {
            t = setTimeout(resolve, Math.min(450, Math.max(50, deadline - Date.now())));
          }),
        ]);
      } finally {
        if (t !== null) clearTimeout(t);
      }
      if (!isAlive()) return;
      await syncWindowBounded(hostBot, inv, Math.min(400, Math.max(50, deadline - Date.now())));
    }
  };

  await flushCursor();
  if (!isAlive()) return;

  // 仅当光标已成功清空（非满包阻塞）时才清理 2×2 残留合成格，避免把无法落袋的光标物品换进合成格
  if (
    (inv.selectedItem === null || inv.selectedItem === undefined) &&
    Array.isArray(inv.slots) &&
    typeof hostBot.clickWindow === 'function' &&
    typeof hostBot.putSelectedItemRange === 'function'
  ) {
    let recoveredGrid = false;
    for (const gridSlot of [1, 2, 3, 4]) {
      if (!isAlive() || Date.now() >= deadline) break;
      if (inv.selectedItem !== null && inv.selectedItem !== undefined) break;
      if (inv.slots[gridSlot] !== null && inv.slots[gridSlot] !== undefined) {
        recoveredGrid = true;
        await runWithWindowSlotSyncWatchdog(
          hostBot,
          async () => {
            await hostBot.clickWindow!(gridSlot, 0, 0);
          },
          Math.min(450, Math.max(50, deadline - Date.now())),
          options.checkAlive,
        );
        if (!isAlive()) break;
        await flushCursor();
      }
    }
    if (recoveredGrid && isAlive()) {
      await syncWindowBounded(hostBot, inv, Math.min(400, Math.max(50, deadline - Date.now())));
    }
  }
}

const DEFAULT_OPEN_WIN_WAKE_EVENTS: readonly string[] = [
  'updateSlot:0',
  'updateSlot:1',
  'updateSlot:2',
  'updateSlot:3',
  'updateSlot:4',
  'updateSlot:5',
  'updateSlot:6',
  'updateSlot:7',
  'updateSlot:8',
  'updateSlot:9',
];

const DEFAULT_INV_WAKE_EVENTS: readonly string[] = [
  'updateSlot:0',
  'updateSlot:1',
  'updateSlot:2',
  'updateSlot:3',
  'updateSlot:4',
];

function collectUpdateSlotEvents(
  emitter: McWindowLike & { eventNames?: () => Array<string | symbol> },
  baseEvents: readonly string[],
): readonly string[] {
  const merged = new Set<string>(baseEvents);
  if (typeof emitter.eventNames === 'function') {
    for (const ev of emitter.eventNames()) {
      if (typeof ev === 'string' && ev.startsWith('updateSlot:')) {
        merged.add(ev);
      }
    }
  }
  return [...merged];
}

export async function releaseHungWindow(
  hostBot: McBotLike,
  openWin: McWindowLike | null,
  markClosed: (win: McWindowLike | null) => void,
  options: {
    readonly allowSync2x2: boolean;
    readonly expectsTableWindow: boolean;
    readonly wakeSlotEvents?: readonly string[];
    readonly onCancel?: () => void;
  },
): Promise<boolean> {
  const hostEvents = hostBot as BotWithWindowEvents;
  let wokeAny = false;

  if (openWin !== null && openWin !== hostBot.inventory) {
    const syncEventName =
      openWin.id !== undefined ? `setWindowItems:${openWin.id}` : '';
    const hadSyncWaiters =
      syncEventName !== '' &&
      typeof hostEvents.listenerCount === 'function' &&
      hostEvents.listenerCount(syncEventName) > 0;
    await safeCloseWindowQuietly(hostBot, openWin);
    markClosed(openWin);
    options.onCancel?.();

    const emittable = openWin as McWindowLike & {
      eventNames?: () => Array<string | symbol>;
      emit?: (eventName: string | symbol, ...args: unknown[]) => boolean;
    };
    const wakeEvents = collectUpdateSlotEvents(
      emittable,
      options.wakeSlotEvents ?? DEFAULT_OPEN_WIN_WAKE_EVENTS,
    );
    if (typeof openWin.listenerCount === 'function' && typeof emittable.emit === 'function') {
      for (const evt of wakeEvents) {
        if (openWin.listenerCount(evt) > 0) {
          Object.assign(openWin, { selectedItem: null });
          try {
            emittable.emit(evt, null, null);
            wokeAny = true;
          } catch {
            /* ignore */
          }
        }
      }
    }
    if (hadSyncWaiters) {
      wokeAny = true;
    }
  } else {
    await safeCloseWindowQuietly(hostBot);
  }

  if (
    options.expectsTableWindow &&
    typeof hostEvents.listenerCount === 'function' &&
    hostEvents.listenerCount('windowOpen') > 0 &&
    typeof hostEvents.emit === 'function'
  ) {
    const sentinelWin: McWindowLike = {
      id: -1,
      type: '__wisp_craft_abort__',
      slots: [],
    };
    markClosed(sentinelWin);
    options.onCancel?.();
    try {
      hostEvents.emit('windowOpen', sentinelWin);
      wokeAny = true;
    } catch {
      /* fall through to pre-1.17 / 2x2 cleanup */
    }
  }

  options.onCancel?.();

  if (typeof hostEvents.eventNames === 'function' && typeof hostEvents.emit === 'function') {
    for (const evt of hostEvents.eventNames()) {
      if (typeof evt === 'string' && evt.startsWith('confirmTransaction')) {
        try {
          hostEvents.emit(evt, false);
          wokeAny = true;
        } catch {
          /* ignore */
        }
      }
    }
  }

  let wokeInv = false;
  if (hostBot.inventory) {
    const inv = hostBot.inventory as McWindowLike & {
      eventNames?: () => Array<string | symbol>;
      emit?: (eventName: string | symbol, ...args: unknown[]) => boolean;
    };
    const invWakeEvents = collectUpdateSlotEvents(inv, DEFAULT_INV_WAKE_EVENTS);
    const hasInvWaiters =
      typeof inv.listenerCount === 'function' &&
      invWakeEvents.some((evt) => inv.listenerCount!(evt) > 0);
    if (hasInvWaiters) {
      if (!wokeAny && options.allowSync2x2 && hasSyncWindowSupport(hostBot)) {
        wokeInv = await syncWindowBounded(hostBot, inv, 450, true);
      }
      const stillWaiting =
        typeof inv.listenerCount === 'function' &&
        invWakeEvents.some((evt) => inv.listenerCount!(evt) > 0);
      if (stillWaiting && typeof inv.emit === 'function') {
        for (const evt of invWakeEvents) {
          if (inv.listenerCount!(evt) > 0) {
            try {
              inv.emit(evt, null, null);
              wokeInv = true;
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
  }
  return wokeAny || wokeInv;
}

export interface WindowGuardBinding {
  readonly cancel: () => void;
  readonly isCancelled: () => boolean;
  readonly abortPromise: Promise<never>;
  readonly markClosed: (win: McWindowLike | null) => void;
  readonly restore: () => void;
  readonly hasPendingActivateBlocks: () => boolean;
  readonly getPendingActivatePromises: () => readonly Promise<unknown>[];
  readonly moveActivateBlocksToOrphans: () => void;
  readonly registerOrphanedWindowId: (winId: number) => void;
  readonly registerOrphanedWindowZero: (onlyWhileBlocked: boolean, ttlMs: number) => void;
  readonly clearOrphanedWindowIdsForTurn: () => void;
  readonly clearOrphanedWindowId: (winId: number) => void;
}

function posKeyFromBlock(rawBlock: unknown): string {
  if (rawBlock !== null && typeof rawBlock === 'object') {
    const pos = Reflect.get(rawBlock, 'position');
    if (pos !== null && typeof pos === 'object') {
      const x = Reflect.get(pos, 'x');
      const y = Reflect.get(pos, 'y');
      const z = Reflect.get(pos, 'z');
      if (
        typeof x === 'number' &&
        Number.isFinite(x) &&
        typeof y === 'number' &&
        Number.isFinite(y) &&
        typeof z === 'number' &&
        Number.isFinite(z)
      ) {
        return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
      }
    }
  }
  return '*';
}

function locKeyFromBlockPlaceParams(params: Record<string, unknown> | undefined): string {
  const loc = params?.['location'];
  if (loc !== null && typeof loc === 'object') {
    const x = Reflect.get(loc, 'x');
    const y = Reflect.get(loc, 'y');
    const z = Reflect.get(loc, 'z');
    if (
      typeof x === 'number' &&
      Number.isFinite(x) &&
      typeof y === 'number' &&
      Number.isFinite(y) &&
      typeof z === 'number' &&
      Number.isFinite(z)
    ) {
      return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
    }
  }
  return '*';
}

function sweepExpiredOrphans(store: WindowGuardStoreEntry, now = Date.now()): void {
  for (const [wid, entry] of store.orphanedWindowIds.entries()) {
    if (entry.count <= 0 || entry.expiresAt <= now) {
      store.orphanedWindowIds.delete(wid);
    }
  }
  for (const [locKey, entry] of store.orphanedBlockPlaces.entries()) {
    if (entry.count <= 0 || entry.expiresAt <= now) {
      store.orphanedBlockPlaces.delete(locKey);
    }
  }
  for (const [token, entry] of store.orphanedWindowZeroEntries.entries()) {
    if (entry.expiresAt <= now) {
      store.orphanedWindowZeroEntries.delete(token);
    }
  }
}

function incrementOrphanMap<K>(
  map: Map<K, OrphanGuardEntry>,
  key: K,
  reason: string,
  expiresAt: number,
): OrphanGuardEntry {
  const existing = map.get(key);
  if (existing !== undefined) {
    existing.count += 1;
    existing.reason = reason;
    existing.expiresAt = Math.max(existing.expiresAt, expiresAt);
    return existing;
  }
  const created: OrphanGuardEntry = { count: 1, reason, expiresAt };
  map.set(key, created);
  return created;
}

function decrementOrphanMap<K>(map: Map<K, OrphanGuardEntry>, key: K): void {
  const existing = map.get(key);
  if (existing === undefined) return;
  existing.count -= 1;
  if (existing.count <= 0) {
    map.delete(key);
  }
}

function maybeRestoreClientWrite(store: WindowGuardStoreEntry, target: WindowGuardTargetBot): void {
  sweepExpiredOrphans(store);
  const guardKey = readUnderlyingWindowTarget(target);
  const runtimeBlocked = runtimeBlockedChecks.get(guardKey)?.() ?? null;
  if (
    store.clientWriteWrapped &&
    store.activeTurn === null &&
    store.orphanedWindowIds.size === 0 &&
    store.orphanedBlockPlaces.size === 0 &&
    store.orphanedWindowZeroEntries.size === 0 &&
    runtimeBlocked === null
  ) {
    if (
      store.origClient !== undefined &&
      store.origClientWrite !== undefined &&
      target._client === store.origClient
    ) {
      store.origClient.write = store.origClientWrite;
    }
    store.clientWriteWrapped = false;
  }
}

export function installWindowAbortGuards(
  hostBot: McBotLike,
  abortReason = 'craft_aborted',
  checkAlive?: () => { readonly ok: boolean; readonly reason?: string },
  turnToken: symbol = Symbol('windowTurn'),
): WindowGuardBinding {
  let cancelled = false;
  let closedWin: McWindowLike | null = null;
  let restored = false;
  let rejectAbort: ((err: Error) => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  void abortPromise.catch(() => {});

  const readBlockReason = (): string => {
    if (cancelled) return abortReason;
    const alive = checkAlive?.();
    if (alive && !alive.ok) {
      return alive.reason ?? abortReason;
    }
    return abortReason;
  };

  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    rejectAbort?.(new Error(abortReason));
  };

  const isGuardTripped = (): boolean => {
    if (cancelled) return true;
    const alive = checkAlive?.();
    if (alive && !alive.ok) {
      cancel();
      return true;
    }
    return false;
  };

  const target = hostBot as WindowGuardTargetBot;

  if (
    typeof target._syncWindow !== 'function' &&
    typeof target.clickWindow !== 'function' &&
    typeof target.putAway !== 'function' &&
    typeof target.putSelectedItemRange !== 'function' &&
    typeof target.transfer !== 'function' &&
    typeof target.activateBlock !== 'function' &&
    typeof target.closeWindow !== 'function' &&
    typeof target._client?.write !== 'function'
  ) {
    return {
      cancel,
      isCancelled: () => isGuardTripped(),
      abortPromise,
      markClosed: (win) => {
        closedWin = win;
      },
      restore: () => {},
      hasPendingActivateBlocks: () => false,
      getPendingActivatePromises: () => [],
      moveActivateBlocksToOrphans: () => {},
      registerOrphanedWindowId: () => {},
      registerOrphanedWindowZero: () => {},
      clearOrphanedWindowIdsForTurn: () => {},
      clearOrphanedWindowId: () => {},
    };
  }

  const guardKey = readUnderlyingWindowTarget(hostBot);
  let store = windowGuardStores.get(guardKey);
  if (store === undefined) {
    store = {
      installed: false,
      generation: 0,
      activeTurn: null,
      orphanedWindowIds: new Map(),
      orphanedBlockPlaces: new Map(),
      orphanedWindowZeroEntries: new Map(),
      clientWriteWrapped: false,
      origClick: target.clickWindow,
      origPutAway: target.putAway,
      origPutRange: target.putSelectedItemRange,
      origTransfer: target.transfer,
      origActivateBlock: target.activateBlock,
      origSync: target._syncWindow,
      origClose: target.closeWindow,
      origClient: target._client,
      origClientWrite: target._client?.write,
    };
    windowGuardStores.set(guardKey, store);
  } else {
    if (!store.installed) {
      store.origClick = target.clickWindow;
      store.origPutAway = target.putAway;
      store.origPutRange = target.putSelectedItemRange;
      store.origTransfer = target.transfer;
      store.origActivateBlock = target.activateBlock;
      store.origSync = target._syncWindow;
      store.origClose = target.closeWindow;
    }
    if (!store.clientWriteWrapped) {
      store.origClient = target._client;
      store.origClientWrite = target._client?.write;
    } else if (target._client !== undefined && target._client !== store.origClient) {
      store.origClient = target._client;
      store.origClientWrite = target._client.write;
      store.clientWriteWrapped = false;
    }
  }

  const activeStore = store;
  sweepExpiredOrphans(activeStore);
  if (!isGuardTripped()) {
    activeStore.orphanedWindowZeroEntries.clear();
  }

  activeStore.generation += 1;
  const myGen = activeStore.generation;
  activeStore.installed = true;

  const syncOwnActivateCounts = new Map<string, number>();
  const bumpSyncActivate = (locKey: string, delta: 1 | -1): void => {
    const next = (syncOwnActivateCounts.get(locKey) ?? 0) + delta;
    if (next <= 0) syncOwnActivateCounts.delete(locKey);
    else syncOwnActivateCounts.set(locKey, next);
  };
  const pendingActivateEntries = new Set<{
    readonly promise: Promise<unknown>;
    readonly locKey: string;
    movedToOrphan: boolean;
  }>();
  const retiredWindowIds = new Map<number, OrphanGuardEntry>();

  const turnState: ActiveWindowTurnGuardState = {
    turnToken,
    isGuardTripped,
    readBlockReason,
    hasActiveOwnActivateBlock: (locKey: string): boolean => {
      if ((syncOwnActivateCounts.get(locKey) ?? 0) > 0 || (syncOwnActivateCounts.get('*') ?? 0) > 0) {
        return true;
      }
      for (const entry of pendingActivateEntries) {
        if (!entry.movedToOrphan && (entry.locKey === locKey || entry.locKey === '*')) {
          return true;
        }
      }
      return false;
    },
    onActivateBlockPromise: (rawPromise, locKey) => {
      const entry = { promise: rawPromise, locKey, movedToOrphan: false };
      pendingActivateEntries.add(entry);
      void rawPromise
        .finally(() => {
          pendingActivateEntries.delete(entry);
          if (entry.movedToOrphan) {
            decrementOrphanMap(activeStore.orphanedBlockPlaces, entry.locKey);
            maybeRestoreClientWrite(activeStore, target);
          }
        })
        .catch(() => {});
    },
  };
  activeStore.activeTurn = turnState;

  const origClick = activeStore.origClick;
  const origPutAway = activeStore.origPutAway;
  const origPutRange = activeStore.origPutRange;
  const origTransfer = activeStore.origTransfer;
  const origActivateBlock = activeStore.origActivateBlock;
  const origSync = activeStore.origSync;
  const origClose = activeStore.origClose;
  const origClient = activeStore.origClient;
  const origClientWrite = activeStore.origClientWrite;

  const makeHandledReject = (): Promise<never> => {
    const rejected = Promise.reject(new Error(readBlockReason()));
    void rejected.catch(() => {});
    return rejected;
  };

  const guardedClick = origClick
    ? (...args: [number, number, number]) =>
        isGuardTripped() ? makeHandledReject() : origClick.apply(target, args)
    : undefined;
  const guardedPutAway = origPutAway
    ? (...args: [number]) =>
        isGuardTripped() ? makeHandledReject() : origPutAway.apply(target, args)
    : undefined;
  const guardedPutRange = origPutRange
    ? (...args: [number, number, McWindowLike, number | null]) =>
        isGuardTripped() ? makeHandledReject() : origPutRange.apply(target, args)
    : undefined;
  const guardedTransfer = origTransfer
    ? (...args: [Parameters<NonNullable<McBotLike['transfer']>>[0]]) =>
        isGuardTripped() ? makeHandledReject() : origTransfer.apply(target, args)
    : undefined;
  const guardedActivateBlock = origActivateBlock
    ? (...args: Parameters<NonNullable<McBotLike['activateBlock']>>) => {
        if (isGuardTripped()) {
          return makeHandledReject();
        }
        const locKey = posKeyFromBlock(args[0]);
        bumpSyncActivate(locKey, 1);
        let p: Promise<void>;
        try {
          p = Promise.resolve(origActivateBlock.apply(target, args));
        } catch (err) {
          p = Promise.reject(err);
        } finally {
          bumpSyncActivate(locKey, -1);
        }
        void p.catch(() => {});
        turnState.onActivateBlockPromise(p, locKey);
        return p;
      }
    : undefined;
  const guardedSync = origSync
    ? (...args: [McWindowLike]) => {
        if (isGuardTripped()) return makeHandledReject();
        const pending = origSync.apply(target, args);
        void pending.catch(() => {});
        return Promise.race([pending, abortPromise]);
      }
    : undefined;
  const guardedClose = origClose
    ? (win: McWindowLike) => {
        if (cancelled && closedWin !== null && win === closedWin) {
          return Promise.resolve();
        }
        return origClose.call(target, win);
      }
    : undefined;

  if (origClient && typeof origClientWrite === 'function' && !activeStore.clientWriteWrapped) {
    const dispatcherWrite: NonNullable<WindowClientLike['write']> = (name, params) => {
      sweepExpiredOrphans(activeStore);
      const active = activeStore.activeTurn;
      const runtimeBlocked = runtimeBlockedChecks.get(guardKey)?.() ?? null;
      if (name === 'window_click' || name === 'block_place') {
        if (runtimeBlocked !== null) {
          throw new Error(runtimeBlocked);
        }
        if (active !== null && active.isGuardTripped()) {
          throw new Error(active.readBlockReason());
        }
        if (name === 'window_click') {
          const wid = params?.['windowId'];
          if (typeof wid === 'number' && wid > 0) {
            const orphan = activeStore.orphanedWindowIds.get(wid);
            if (orphan !== undefined) {
              throw new Error(orphan.reason);
            }
          } else if (wid === 0 && active === null) {
            const hasRuntimeCheck = runtimeBlockedChecks.get(guardKey) !== undefined;
            for (const entry of activeStore.orphanedWindowZeroEntries.values()) {
              if (!entry.onlyWhileBlocked) {
                throw new Error(entry.reason);
              }
              if (!hasRuntimeCheck && entry.checkAlive?.().ok === false) {
                throw new Error(entry.reason);
              }
            }
          }
        } else {
          const locKey = locKeyFromBlockPlaceParams(params);
          const orphan =
            activeStore.orphanedBlockPlaces.get(locKey) ??
            activeStore.orphanedBlockPlaces.get('*');
          if (
            orphan !== undefined &&
            !(active !== null && !active.isGuardTripped() && active.hasActiveOwnActivateBlock(locKey))
          ) {
            throw new Error(orphan.reason);
          }
        }
      }
      if (
        activeStore.clientWriteWrapped &&
        activeStore.activeTurn === null &&
        activeStore.orphanedWindowIds.size === 0 &&
        activeStore.orphanedBlockPlaces.size === 0 &&
        activeStore.orphanedWindowZeroEntries.size === 0 &&
        runtimeBlocked === null &&
        target._client === origClient
      ) {
        origClient.write = origClientWrite;
        activeStore.clientWriteWrapped = false;
      }
      return origClientWrite.call(origClient, name, params);
    };
    origClient.write = dispatcherWrite;
    activeStore.clientWriteWrapped = true;
  }

  if (guardedClick) target.clickWindow = guardedClick;
  if (guardedPutAway) target.putAway = guardedPutAway;
  if (guardedPutRange) target.putSelectedItemRange = guardedPutRange;
  if (guardedTransfer) target.transfer = guardedTransfer;
  if (guardedActivateBlock) target.activateBlock = guardedActivateBlock;
  if (guardedSync) target._syncWindow = guardedSync;
  if (guardedClose) target.closeWindow = guardedClose;

  return {
    cancel,
    isCancelled: () => isGuardTripped(),
    abortPromise,
    markClosed: (win) => {
      closedWin = win;
    },
    hasPendingActivateBlocks: () => pendingActivateEntries.size > 0,
    getPendingActivatePromises: () => [...pendingActivateEntries].map((e) => e.promise),
    moveActivateBlocksToOrphans: () => {
      if (pendingActivateEntries.size === 0) return;
      const reason = readBlockReason();
      const expiresAt = Date.now() + ORPHAN_BLOCK_PLACE_TTL_MS;
      for (const entry of pendingActivateEntries) {
        if (entry.movedToOrphan) continue;
        entry.movedToOrphan = true;
        incrementOrphanMap(activeStore.orphanedBlockPlaces, entry.locKey, reason, expiresAt);
      }
    },
    registerOrphanedWindowId: (winId: number) => {
      if (!(typeof winId === 'number' && Number.isFinite(winId) && winId > 0)) return;
      const entry = incrementOrphanMap(
        activeStore.orphanedWindowIds,
        winId,
        readBlockReason(),
        Date.now() + ORPHAN_WINDOW_ID_TTL_MS,
      );
      retiredWindowIds.set(winId, entry);
    },
    registerOrphanedWindowZero: (onlyWhileBlocked: boolean, ttlMs: number) => {
      activeStore.orphanedWindowZeroEntries.set(turnToken, {
        reason: readBlockReason(),
        expiresAt: Date.now() + ttlMs,
        onlyWhileBlocked,
        ...(checkAlive !== undefined ? { checkAlive } : {}),
      });
    },
    clearOrphanedWindowIdsForTurn: () => {
      for (const [wid, registeredObj] of retiredWindowIds.entries()) {
        if (activeStore.orphanedWindowIds.get(wid) === registeredObj) {
          decrementOrphanMap(activeStore.orphanedWindowIds, wid);
        }
      }
      retiredWindowIds.clear();
      activeStore.orphanedWindowZeroEntries.delete(turnToken);
      maybeRestoreClientWrite(activeStore, target);
    },
    clearOrphanedWindowId: (winId: number) => {
      activeStore.orphanedWindowIds.delete(winId);
      retiredWindowIds.delete(winId);
      maybeRestoreClientWrite(activeStore, target);
    },
    restore: () => {
      if (restored) return;
      restored = true;
      if (activeStore.activeTurn === turnState) {
        activeStore.activeTurn = null;
      }
      if (activeStore.generation === myGen) {
        if (origClick !== undefined) target.clickWindow = origClick;
        if (origPutAway !== undefined) target.putAway = origPutAway;
        if (origPutRange !== undefined) target.putSelectedItemRange = origPutRange;
        if (origTransfer !== undefined) target.transfer = origTransfer;
        if (origActivateBlock !== undefined) target.activateBlock = origActivateBlock;
        if (origSync !== undefined) target._syncWindow = origSync;
        if (origClose !== undefined) target.closeWindow = origClose;
        activeStore.installed = false;
      }
      maybeRestoreClientWrite(activeStore, target);
    },
  };
}

function clearTimedOut2x2WindowZeroOrphans(hostBot: McBotLike): void {
  const store = windowGuardStores.get(readUnderlyingWindowTarget(hostBot));
  if (store === undefined) return;
  for (const [token, entry] of store.orphanedWindowZeroEntries.entries()) {
    if (!entry.onlyWhileBlocked) {
      store.orphanedWindowZeroEntries.delete(token);
    }
  }
  maybeRestoreClientWrite(store, hostBot as WindowGuardTargetBot);
}

export async function prepareWindowWorkspaceBeforePlan(
  bot: McBotLike,
  budgetMs: number,
  ctx: PrimitiveContext,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const aliveBefore = ctx.checkAlive();
  if (!aliveBefore.ok) {
    return { ok: false, reason: aliveBefore.reason };
  }

  const hostBot = unwrapWindowBot(bot);
  const windowState = getBotWindowState(bot);

  let releasePrep: () => void = () => {};
  const myPrep = new Promise<void>((resolve) => {
    releasePrep = resolve;
  });
  const prevTail = windowState.queueTail;
  windowState.queueTail = prevTail.then(
    () => myPrep,
    () => myPrep,
  );

  const prepDeadline = Date.now() + Math.max(50, Math.min(2000, budgetMs));
  try {
    let tailPoll: ReturnType<typeof setInterval> | null = null;
    let tailTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const waitBudget = Math.max(50, Math.min(1200, prepDeadline - Date.now()));
      const prevWait = await Promise.race([
        prevTail.then(() => ({ kind: 'ready' as const })),
        new Promise<{ kind: 'timeout' } | { kind: 'interrupted'; reason: string }>((resolve) => {
          tailTimer = setTimeout(() => resolve({ kind: 'timeout' }), waitBudget);
          tailPoll = setInterval(() => {
            const chk = ctx.checkAlive();
            if (!chk.ok) resolve({ kind: 'interrupted', reason: chk.reason });
          }, 50);
        }),
      ]);
      if (prevWait.kind === 'interrupted') {
        return { ok: false, reason: prevWait.reason };
      }
      if (prevWait.kind === 'timeout') {
        return { ok: true };
      }
    } finally {
      if (tailPoll !== null) clearInterval(tailPoll);
      if (tailTimer !== null) clearTimeout(tailTimer);
    }

    const aliveNow = ctx.checkAlive();
    if (!aliveNow.ok) {
      return { ok: false, reason: aliveNow.reason };
    }

    const inv = hostBot.inventory;
    const hasDirtyGrid =
      Array.isArray(inv?.slots) &&
      [1, 2, 3, 4].some((slot) => inv.slots![slot] !== null && inv.slots![slot] !== undefined);
    const hasDirtyWorkspace =
      (hostBot.currentWindow !== null && hostBot.currentWindow !== undefined) ||
      (inv?.selectedItem !== null && inv?.selectedItem !== undefined) ||
      hasDirtyGrid;

    if (windowState.activePromise === null && (hasDirtyWorkspace || windowState.inventoryDesynced)) {
      clearTimedOut2x2WindowZeroOrphans(hostBot);
      await recoverWindowWorkspace(bot, Math.max(50, prepDeadline - Date.now()), {
        checkAlive: () => ctx.checkAlive(),
      });
      const aliveAfter = ctx.checkAlive();
      if (!aliveAfter.ok) {
        return { ok: false, reason: aliveAfter.reason };
      }
      windowState.inventoryDesynced = false;
    }
    return { ok: true };
  } finally {
    releasePrep();
  }
}

export interface BotWindowMutexTurn {
  readonly hostBot: McBotLike;
  readonly state: BotWindowState;
  readonly guards: WindowGuardBinding;
  readonly overallDeadline: number;
  readonly setTrackedPromise: (pending: Promise<unknown> | null) => void;
  readonly setObservedWindow: (win: McWindowLike | null) => void;
  readonly trackSettledPromise: <T>(rawPromise: Promise<T>) => Promise<T>;
  readonly trackUnderlying: <T>(rawPromise: Promise<T>) => Promise<T>;
  readonly markOutcome: (
    kind: 'done' | 'interrupted' | 'timeout' | 'failure',
    stallSyncAttempts?: number,
  ) => void;
}

export type WindowMutexResult<T> =
  | ({ readonly ok: true } & (T extends void ? unknown : { readonly data: T }))
  | { readonly ok: false; readonly outcome: 'interrupted' | 'timeout' | 'failure'; readonly reason: string };

export async function withBotWindowMutex<T = void>(
  bot: McBotLike,
  budgetMs: number,
  ctx: PrimitiveContext,
  options: {
    readonly busyReason: string;
    readonly expectsTableWindow: boolean;
    readonly abortReason?: string;
    readonly wakeSlotEvents?: readonly string[];
    readonly maxBudgetMs?: number;
  },
  run: (turn: BotWindowMutexTurn) => Promise<
    | { readonly ok: true; readonly data: T }
    | { readonly ok: false; readonly outcome: 'interrupted' | 'timeout' | 'failure'; readonly reason: string }
  >,
): Promise<
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly outcome: 'interrupted' | 'timeout' | 'failure'; readonly reason: string }
> {
  const aliveBefore = ctx.checkAlive();
  if (!aliveBefore.ok) {
    return { ok: false, outcome: 'interrupted', reason: aliveBefore.reason };
  }

  const hostBot = unwrapWindowBot(bot);
  const state = getBotWindowState(bot);
  const maxCap = options.maxBudgetMs ?? 12_000;
  const overallDeadline = Date.now() + Math.max(50, Math.min(budgetMs, maxCap));

  let releaseTurn: () => void = () => {};
  const myTurn = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  const prevTail = state.queueTail;
  state.queueTail = prevTail.then(
    () => myTurn,
    () => myTurn,
  );

  try {
    let tailPoll: ReturnType<typeof setInterval> | null = null;
    let tailTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const prevWait = await Promise.race([
        prevTail.then(() => ({ kind: 'ready' as const })),
        new Promise<{ kind: 'timeout' } | { kind: 'interrupted'; reason: string }>((resolve) => {
          const waitBudget = Math.max(50, Math.min(2500, overallDeadline - Date.now()));
          tailTimer = setTimeout(() => resolve({ kind: 'timeout' }), waitBudget);
          tailPoll = setInterval(() => {
            const chk = ctx.checkAlive();
            if (!chk.ok) resolve({ kind: 'interrupted', reason: chk.reason });
          }, 50);
        }),
      ]);
      if (prevWait.kind === 'interrupted') {
        return { ok: false, outcome: 'interrupted', reason: prevWait.reason };
      }
      if (prevWait.kind === 'timeout') {
        return { ok: false, outcome: 'failure', reason: options.busyReason };
      }
    } finally {
      if (tailPoll !== null) clearInterval(tailPoll);
      if (tailTimer !== null) clearTimeout(tailTimer);
    }

    if (state.activePromise !== null) {
      const pendingWin = hostBot.currentWindow ?? null;
      await releaseHungWindow(hostBot, pendingWin, () => {}, {
        allowSync2x2: ctx.checkAlive().ok,
        expectsTableWindow: true,
        ...(options.wakeSlotEvents ? { wakeSlotEvents: options.wakeSlotEvents } : {}),
      });
      const drainWaitMs = Math.max(50, Math.min(600, overallDeadline - Date.now()));
      let drainTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          state.activePromise.catch(() => {}),
          new Promise<void>((resolve) => {
            drainTimer = setTimeout(resolve, drainWaitMs);
          }),
        ]);
      } finally {
        if (drainTimer !== null) clearTimeout(drainTimer);
      }
      if (state.activePromise !== null) {
        if (
          state.activeOrphanedAt !== null &&
          Date.now() - state.activeOrphanedAt >= ORPHAN_DETACH_MS
        ) {
          state.activePromise = null;
          state.activeTurnToken = null;
          state.activeOrphanedAt = null;
          state.inventoryDesynced = true;
          clearTimedOut2x2WindowZeroOrphans(hostBot);
        } else {
          return { ok: false, outcome: 'failure', reason: options.busyReason };
        }
      }
    }

    const aliveAfterWait = ctx.checkAlive();
    if (!aliveAfterWait.ok) {
      return { ok: false, outcome: 'interrupted', reason: aliveAfterWait.reason };
    }

    clearTimedOut2x2WindowZeroOrphans(hostBot);
    await recoverWindowWorkspace(bot, Math.max(100, Math.min(1200, overallDeadline - Date.now())), {
      checkAlive: () => ctx.checkAlive(),
    });

    const aliveAfterRecover = ctx.checkAlive();
    if (!aliveAfterRecover.ok) {
      return { ok: false, outcome: 'interrupted', reason: aliveAfterRecover.reason };
    }

    if (options.expectsTableWindow) {
      try {
        bot.setControlState?.('sneak', false);
      } catch {
        /* ignore */
      }
    }

    const turnToken = Symbol('windowTurn');
    let settled = true;
    let turnExited = false;
    let outcomeKind: 'done' | 'interrupted' | 'timeout' | 'failure' = 'timeout';
    let timeoutStallAttempts = 0;
    let observedWin: McWindowLike | null = null;
    const trackedRef: { current: Promise<unknown> | null } = { current: null };
    const pendingUnderlying = new Set<Promise<unknown>>();
    const guards = installWindowAbortGuards(
      hostBot,
      options.abortReason ?? 'craft_aborted',
      () => ctx.checkAlive(),
      turnToken,
    );
    const cancelTurn = (): void => {
      guards.cancel();
    };
    state.activeCancel = cancelTurn;

    const trackUnderlying = <R>(rawPromise: Promise<R>): Promise<R> => {
      settled = false;
      let pending!: Promise<R>;
      pending = rawPromise.finally(() => {
        pendingUnderlying.delete(pending);
        if (pendingUnderlying.size === 0) {
          settled = true;
          if (state.activeTurnToken === turnToken) {
            state.activePromise = null;
            state.activeTurnToken = null;
            state.activeOrphanedAt = null;
          }
          guards.clearOrphanedWindowIdsForTurn();
        } else if (state.activeTurnToken === turnToken && state.activePromise === pending) {
          const nextPending = pendingUnderlying.values().next().value;
          state.activePromise = nextPending ?? null;
        }
      });
      void pending.catch(() => {});
      pendingUnderlying.add(pending);
      trackedRef.current = pending;
      state.activePromise = pending;
      state.activeTurnToken = turnToken;
      state.activeOrphanedAt = null;
      return pending;
    };

    try {
      const res = await run({
        hostBot,
        state,
        guards,
        overallDeadline,
        setTrackedPromise: (p) => {
          trackedRef.current = p;
        },
        setObservedWindow: (win) => {
          observedWin = win;
          if (win !== null && typeof win.id === 'number' && win.id > 0) {
            guards.clearOrphanedWindowId(win.id);
          }
        },
        trackSettledPromise: trackUnderlying,
        trackUnderlying,
        markOutcome: (kind, stallSyncAttempts = 0) => {
          outcomeKind = kind;
          timeoutStallAttempts = stallSyncAttempts;
        },
      });
      if (res.ok && outcomeKind === 'timeout') {
        outcomeKind = 'done';
      } else if (!res.ok && outcomeKind === 'timeout') {
        outcomeKind = res.outcome === 'interrupted' ? 'interrupted' : res.outcome === 'timeout' ? 'timeout' : 'failure';
      }
      return res;
    } finally {
      turnExited = true;
      void turnExited;
      if (state.activeCancel === cancelTurn) {
        state.activeCancel = null;
      }
      const capturedOpenWin = hostBot.currentWindow ?? observedWin ?? null;
      if (!settled || guards.hasPendingActivateBlocks() || outcomeKind === 'interrupted' || outcomeKind === 'timeout') {
        guards.cancel();
      }
      if ((!settled || guards.hasPendingActivateBlocks()) && (outcomeKind === 'timeout' || outcomeKind === 'interrupted')) {
        await releaseHungWindow(hostBot, capturedOpenWin, guards.markClosed, {
          allowSync2x2:
            outcomeKind === 'timeout' &&
            timeoutStallAttempts < MAX_STALL_SYNC_ATTEMPTS &&
            ctx.checkAlive().ok,
          expectsTableWindow: options.expectsTableWindow,
          ...(options.wakeSlotEvents ? { wakeSlotEvents: options.wakeSlotEvents } : {}),
          onCancel: () => guards.cancel(),
        });
      } else {
        await safeCloseWindowQuietly(hostBot);
      }

      if (!settled || guards.hasPendingActivateBlocks()) {
        const drainPromises: Promise<unknown>[] = [
          ...pendingUnderlying,
          ...guards.getPendingActivatePromises(),
        ];
        if (drainPromises.length > 0) {
          let drainTimer: ReturnType<typeof setTimeout> | null = null;
          try {
            await Promise.race([
              Promise.allSettled(drainPromises),
              new Promise<void>((resolve) => {
                drainTimer = setTimeout(resolve, 120);
              }),
            ]);
          } finally {
            if (drainTimer !== null) clearTimeout(drainTimer);
          }
        }
      }

      if (!settled) {
        if (state.activeTurnToken === turnToken) {
          state.activeOrphanedAt = Date.now();
        }
        if (capturedOpenWin !== null && typeof capturedOpenWin.id === 'number' && capturedOpenWin.id > 0) {
          guards.registerOrphanedWindowId(capturedOpenWin.id);
        }
        if (outcomeKind === 'interrupted') {
          guards.registerOrphanedWindowZero(true, ORPHAN_WINDOW_ID_TTL_MS);
        } else if (!options.expectsTableWindow && outcomeKind === 'timeout') {
          guards.registerOrphanedWindowZero(false, ORPHAN_2X2_WINDOW_ZERO_TTL_MS);
        }
      }
      guards.moveActivateBlocksToOrphans();
      guards.restore();

      if (outcomeKind !== 'interrupted' && settled && !guards.hasPendingActivateBlocks() && ctx.checkAlive().ok) {
        await recoverWindowWorkspace(bot, 900, {
          closeOpenWindow: false,
          checkAlive: () => ctx.checkAlive(),
        });
        state.inventoryDesynced = !ctx.checkAlive().ok;
      } else {
        state.inventoryDesynced = true;
      }
    }
  } finally {
    releaseTurn();
  }
}

async function runCraftWithSafety(
  bot: McBotLike,
  recipe: McRecipeLike,
  craftTimes: number,
  tableBlock: McBlockView | null,
  budgetMs: number,
  ctx: PrimitiveContext,
): Promise<
  | { readonly ok: true }
  | { readonly ok: false; readonly outcome: 'interrupted' | 'timeout' | 'failure'; readonly reason: string }
> {
  if (typeof bot.craft !== 'function') {
    return { ok: false, outcome: 'failure', reason: 'craft_unavailable' };
  }

  return await withBotWindowMutex<void>(
    bot,
    budgetMs,
    ctx,
    {
      busyReason: 'craft_previous_in_flight',
      expectsTableWindow: tableBlock !== null,
      abortReason: 'craft_aborted',
      maxBudgetMs: 8000,
    },
    async (turn) => {
      if (tableBlock !== null && tableBlock.position) {
        try {
          await Promise.race([
            turn.trackUnderlying(faceBlock(bot, tableBlock.position)),
            turn.guards.abortPromise,
          ]);
        } catch {
          /* abort/scoped-bot error checked below */
        }
        const aliveAfterLook = ctx.checkAlive();
        if (!aliveAfterLook.ok) {
          turn.markOutcome('interrupted');
          return { ok: false, outcome: 'interrupted', reason: aliveAfterLook.reason };
        }
        if (turn.guards.isCancelled()) {
          turn.markOutcome('interrupted');
          return { ok: false, outcome: 'interrupted', reason: 'craft_aborted' };
        }
      }

      const effectiveTimeoutMs = Math.max(50, Math.min(8000, turn.overallDeadline - Date.now()));
      const winner = await runWithWindowSlotSyncWatchdog(
        bot,
        () => turn.trackSettledPromise(bot.craft!(recipe, craftTimes, tableBlock ?? undefined)),
        effectiveTimeoutMs,
        () => ctx.checkAlive(),
        (win) => {
          turn.setObservedWindow(win);
        },
      );
      if (winner.kind === 'done') {
        if (ctx.checkAlive().ok && hasSyncWindowSupport(bot) && bot.inventory) {
          try {
            await Promise.race([
              syncWindowBounded(bot, bot.inventory, 500),
              turn.guards.abortPromise,
            ]);
          } catch {
            /* abortPromise rejected or sync aborted */
          }
          const aliveAfterSync = ctx.checkAlive();
          if (!aliveAfterSync.ok) {
            turn.markOutcome('interrupted');
            return { ok: false, outcome: 'interrupted', reason: aliveAfterSync.reason };
          }
          if (turn.guards.isCancelled()) {
            turn.markOutcome('interrupted');
            return { ok: false, outcome: 'interrupted', reason: 'craft_aborted' };
          }
        }
        turn.markOutcome('done');
        return { ok: true, data: undefined };
      }
      if (winner.kind === 'timeout') {
        turn.markOutcome('timeout', winner.stallSyncAttempts);
        return { ok: false, outcome: 'timeout', reason: 'craft_timeout' };
      }
      if (winner.kind === 'interrupted') {
        turn.markOutcome('interrupted');
        return { ok: false, outcome: 'interrupted', reason: winner.reason };
      }
      turn.markOutcome('failure');
      return { ok: false, outcome: 'failure', reason: winner.message };
    },
  );
}

function pickPreferredStickRecipe(
  bot: McBotLike,
  recipes: readonly McRecipeLike[],
  reservedPlanksBySpecies: ReadonlyMap<string, number>,
): McRecipeLike | null {
  if (recipes.length === 0) return null;
  const nonBamboo = recipes.filter((r) => !isBambooRecipe(bot, r));
  const pool = nonBamboo.length > 0 ? nonBamboo : recipes;
  const spareScore = (r: McRecipeLike): number => {
    let minSpare = Number.POSITIVE_INFINITY;
    for (const d of r.delta ?? []) {
      if (!d || d.count >= 0) continue;
      const name = resolveItemNameById(bot, d.id);
      const have = countItemInInventory(bot, d.id, d.metadata);
      const reserved = reservedPlanksBySpecies.get(name) ?? 0;
      const spareAfterCraft = have - reserved - -d.count;
      if (spareAfterCraft < minSpare) minSpare = spareAfterCraft;
    }
    return minSpare >= 0 ? 1 : 0;
  };
  return (
    [...pool].sort((a, b) => {
      const sa = spareScore(a);
      const sb = spareScore(b);
      if (sa !== sb) return sb - sa;
      if (a.requiresTable !== b.requiresTable) return a.requiresTable ? 1 : -1;
      return (b.result?.count ?? 1) - (a.result?.count ?? 1);
    })[0] ?? null
  );
}

async function tryAutoExpandWoodIntermediates(
  bot: McBotLike,
  missing: readonly MissingIngredientItem[],
  reservedPlanksBySpecies: ReadonlyMap<string, number>,
  neededPlanksBySpecies: ReadonlyMap<string, number>,
  deadlineAt: number,
  ctx: PrimitiveContext,
): Promise<{
  readonly progressed: boolean;
  readonly abortedReason?: { readonly outcome: 'interrupted' | 'timeout' | 'failure'; readonly reason: string };
}> {
  if (typeof bot.recipesFor !== 'function') return { progressed: false };
  let expandedAny = false;
  let lastFailure: { readonly reason: string } | null = null;

  const stickDeficit = missing
    .filter((m) => m.item === 'stick')
    .reduce((acc, m) => acc + m.missing, 0);
  const neededStickBatches = stickDeficit > 0 ? Math.ceil(stickDeficit / 4) : 0;
  const wantedPlanksBySpecies = new Map<string, number>();
  for (const m of missing) {
    if (m.item.endsWith('_planks') && m.missing > 0) {
      wantedPlanksBySpecies.set(m.item, (wantedPlanksBySpecies.get(m.item) ?? 0) + m.missing);
    }
  }

  const countSpareStickBatches = (): number => {
    const sup = buildPlankSupplyBySpecies(bot, reservedPlanksBySpecies);
    for (const [pName, wCnt] of wantedPlanksBySpecies) {
      const entry = sup.get(pName);
      if (entry) entry.existing = Math.max(0, entry.existing - wCnt);
    }
    let batches = 0;
    for (const entry of sup.values()) {
      batches += Math.floor(entry.existing / 2);
    }
    return batches;
  };

  let remainingStickPlanks = Math.max(0, (neededStickBatches - countSpareStickBatches()) * 2);

  // 第一步：优先展开配方显式缺少的同木种木板（若同木种原木够用且还需做木棍，使用加法一次合成足量木板）
  for (const [plankName, wantedPlanks] of wantedPlanksBySpecies) {
    const plankId = resolveItemIdByName(bot, plankName);
    if (plankId === null) continue;
    const invItems = bot.inventory?.items?.() ?? [];
    let neededForPlank = wantedPlanks;

    for (const it of invItems) {
      if (neededForPlank <= 0 && remainingStickPlanks <= 0) break;
      if (!it || typeof it.name !== 'string') continue;
      const logName = normalizeMcBlockName(it.name);
      if (LOG_TO_PLANKS[logName] !== plankName) continue;

      const plankRecs = bot.recipesFor(plankId, null, 1, null);
      const chosen = pickPreferredRecipe(bot, plankRecs);
      if (!chosen) continue;

      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        return { progressed: expandedAny, abortedReason: { outcome: 'timeout', reason: 'craft_timeout' } };
      }

      const yieldPer = Math.max(1, chosen.result?.count ?? plankYieldForLog(logName));
      const logCount = typeof it.count === 'number' && Number.isFinite(it.count) ? Math.floor(it.count) : 1;
      const totalWanted = neededForPlank + remainingStickPlanks;
      const craftTimes = Math.min(logCount, Math.max(1, Math.ceil(totalWanted / yieldPer)));
      const res = await runCraftWithSafety(bot, chosen, craftTimes, null, remainingMs, ctx);
      if (!res.ok) {
        if (res.outcome === 'interrupted' || res.outcome === 'timeout') {
          return { progressed: expandedAny, abortedReason: { outcome: res.outcome, reason: res.reason } };
        }
        lastFailure ??= { reason: res.reason };
        continue;
      }
      expandedAny = true;
      const produced = craftTimes * yieldPer;
      const usedForTarget = Math.min(neededForPlank, produced);
      neededForPlank -= usedForTarget;
      const surplus = produced - usedForTarget;
      if (surplus > 0 && remainingStickPlanks > 0) {
        // 只有凑够成对（2 块）余量时才能计入同一木种的木棍配额
        const coveredStickPlanks = Math.min(remainingStickPlanks, Math.floor(surplus / 2) * 2);
        remainingStickPlanks -= coveredStickPlanks;
      }
    }
  }

  // 第二步：若仍缺少合成木棍的闲置木板，用任意其余木种原木补足（不被 preferredPlankTargets 拦死）
  if (neededStickBatches > 0 && countSpareStickBatches() < neededStickBatches) {
    const invItems = bot.inventory?.items?.() ?? [];
    for (const it of invItems) {
      if (countSpareStickBatches() >= neededStickBatches) break;
      if (!it || typeof it.name !== 'string') continue;
      const logName = normalizeMcBlockName(it.name);
      const plankName = Object.hasOwn(LOG_TO_PLANKS, logName) ? LOG_TO_PLANKS[logName]! : undefined;
      if (!plankName) continue;
      const plankId = resolveItemIdByName(bot, plankName);
      if (plankId === null) continue;
      const plankRecs = bot.recipesFor(plankId, null, 1, null);
      const chosen = pickPreferredRecipe(bot, plankRecs);
      if (!chosen) continue;

      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        return { progressed: expandedAny, abortedReason: { outcome: 'timeout', reason: 'craft_timeout' } };
      }
      const yieldPer = Math.max(1, chosen.result?.count ?? plankYieldForLog(logName));
      const logCount = typeof it.count === 'number' && Number.isFinite(it.count) ? Math.floor(it.count) : 1;
      const batchesShort = Math.max(1, neededStickBatches - countSpareStickBatches());
      const craftTimes = Math.min(logCount, Math.max(1, Math.ceil((batchesShort * 2) / yieldPer)));
      const res = await runCraftWithSafety(bot, chosen, craftTimes, null, remainingMs, ctx);
      if (!res.ok) {
        if (res.outcome === 'interrupted' || res.outcome === 'timeout') {
          return { progressed: expandedAny, abortedReason: { outcome: res.outcome, reason: res.reason } };
        }
        lastFailure ??= { reason: res.reason };
        continue;
      }
      expandedAny = true;
    }
  }

  // 第三步：合成木棍（用主配方完整需求 neededPlanksBySpecies 护卫，绝不误烧刚扩出的主配方木板）
  if (stickDeficit > 0) {
    const stickId = resolveItemIdByName(bot, 'stick');
    if (stickId !== null) {
      const stickRecs = bot.recipesFor(stickId, null, stickDeficit, null);
      const chosen = pickPreferredStickRecipe(bot, stickRecs, neededPlanksBySpecies);
      if (chosen) {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
          return { progressed: expandedAny, abortedReason: { outcome: 'timeout', reason: 'craft_timeout' } };
        }
        const craftTimes = Math.max(1, Math.ceil(stickDeficit / Math.max(1, chosen.result.count)));
        const res = await runCraftWithSafety(bot, chosen, craftTimes, null, remainingMs, ctx);
        if (!res.ok) {
          if (res.outcome === 'interrupted' || res.outcome === 'timeout') {
            return { progressed: expandedAny, abortedReason: { outcome: res.outcome, reason: res.reason } };
          }
          return { progressed: expandedAny, abortedReason: { outcome: 'failure', reason: res.reason } };
        } else {
          expandedAny = true;
        }
      }
    }
  }

  if (!expandedAny && lastFailure !== null) {
    return {
      progressed: false,
      abortedReason: { outcome: 'failure', reason: lastFailure.reason },
    };
  }

  return { progressed: expandedAny };
}

/**
 * 背包 2×2 合成格免费合并两件同类无附魔受损工具（额外 +5% 耐久，严禁合并附魔装备）。
 */
export function repairTools2x2(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const rawTarget = typeof p['itemName'] === 'string' ? p['itemName'] : '';
    const requestedName = rawTarget.trim() !== '' ? normalizeCraftItemName(rawTarget, bot) : '';
    if (rawTarget.trim() !== '' && requestedName === '') {
      return failure('unknown_item', { itemName: rawTarget.trim() });
    }

    const hostBot = unwrapWindowBot(bot);
    if (
      typeof hostBot.clickWindow !== 'function' ||
      typeof hostBot.putSelectedItemRange !== 'function' ||
      !Array.isArray(hostBot.inventory?.slots)
    ) {
      return failure('repair_unavailable');
    }

    interface RepairCandidate {
      readonly slot: number;
      readonly name: string;
      readonly durabilityUsed: number;
      readonly maxDurability: number;
      readonly remainingDurability: number;
      readonly enchanted: boolean;
    }

    const scanRepairCandidates = (targetBot: McBotLike): readonly RepairCandidate[] => {
      const slots = targetBot.inventory?.slots;
      if (!Array.isArray(slots)) return [];
      const list: RepairCandidate[] = [];
      for (let slot = 9; slot <= 44; slot += 1) {
        const rawItem = slots[slot];
        if (!rawItem || typeof rawItem.name !== 'string' || rawItem.name.trim() === '') continue;
        if (typeof rawItem.count === 'number' && rawItem.count > 1) continue;
        const normName = normalizeMcBlockName(rawItem.name);
        if (requestedName !== '' && normName !== requestedName) continue;
        const parsedTool = parseToolDescriptor(normName);
        const dur = readItemDurability(targetBot, rawItem, parsedTool?.tier ?? null, normName);
        if (
          dur.maxDurability === null ||
          dur.durabilityUsed === null ||
          dur.remainingDurability === null ||
          dur.durabilityUsed <= 0
        ) {
          continue;
        }
        list.push({
          slot,
          name: normName,
          durabilityUsed: dur.durabilityUsed,
          maxDurability: dur.maxDurability,
          remainingDurability: dur.remainingDurability,
          enchanted: hasItemEnchantments(rawItem),
        });
      }
      return list;
    };

    const pickBestPair = (
      candidates: readonly RepairCandidate[],
    ):
      | { readonly ok: true; readonly name: string; readonly first: RepairCandidate; readonly second: RepairCandidate }
      | { readonly ok: false; readonly reason: string; readonly detail: string } => {
      const unenchantedGroups = new Map<string, RepairCandidate[]>();
      const enchantedGroups = new Map<string, RepairCandidate[]>();
      for (const cand of candidates) {
        const bucket = cand.enchanted ? enchantedGroups : unenchantedGroups;
        const arr = bucket.get(cand.name);
        if (arr) arr.push(cand);
        else bucket.set(cand.name, [cand]);
      }

      const validGroups: RepairCandidate[][] = [];
      for (const group of unenchantedGroups.values()) {
        if (group.length >= 2) {
          group.sort((a, b) => b.durabilityUsed - a.durabilityUsed || a.slot - b.slot);
          validGroups.push(group);
        }
      }

      if (validGroups.length === 0) {
        for (const group of enchantedGroups.values()) {
          if (group.length >= 2) {
            return {
              ok: false,
              reason: 'enchanted_tool_repair_blocked',
              detail: '2×2 二合一会清除附魔，已拒绝合并附魔工具（请使用铁砧修复）',
            };
          }
        }
        return {
          ok: false,
          reason: 'no_repairable_pair',
          detail: requestedName !== ''
            ? `背包中没有两件同种且无附魔的受损 ${requestedName} 可二合一`
            : '背包中没有两件同种且无附魔的受损工具或装备可二合一',
        };
      }

      validGroups.sort((ga, gb) => {
        const aPick = ga[0]!.name.endsWith('_pickaxe') ? 0 : 1;
        const bPick = gb[0]!.name.endsWith('_pickaxe') ? 0 : 1;
        if (aPick !== bPick) return aPick - bPick;
        return ga[0]!.remainingDurability - gb[0]!.remainingDurability;
      });
      const chosenGroup = validGroups[0]!;
      return {
        ok: true,
        name: chosenGroup[0]!.name,
        first: chosenGroup[0]!,
        second: chosenGroup[1]!,
      };
    };

    const preSelection = pickBestPair(scanRepairCandidates(hostBot));
    if (!preSelection.ok) {
      return failure(preSelection.reason, {
        ...(requestedName !== '' ? { itemName: requestedName } : {}),
        detail: preSelection.detail,
      });
    }

    const lockBudgetMs = Math.max(500, Math.min(ctx.remainingMs, 6_000));
    let failureData: Record<string, Json> | undefined;
    const mutexRes = await withBotWindowMutex<Record<string, Json>>(
      bot,
      lockBudgetMs,
      ctx,
      {
        expectsTableWindow: false,
        busyReason: 'craft_busy',
        abortReason: 'craft_aborted',
        wakeSlotEvents: ['updateSlot:0', 'updateSlot:1', 'updateSlot:2'],
      },
      async ({ hostBot: lockedBot, guards, trackUnderlying, markOutcome, overallDeadline }) => {
        const reSelection = pickBestPair(scanRepairCandidates(lockedBot));
        if (!reSelection.ok) {
          markOutcome('failure');
          failureData = {
            ...(requestedName !== '' ? { itemName: requestedName } : {}),
            detail: reSelection.detail,
          };
          return { ok: false, outcome: 'failure', reason: reSelection.reason };
        }

        const clickSlot = async (slotIdx: number, mouseButton = 0, mode = 0): Promise<void> => {
          const clickRes = await runWithWindowSlotSyncWatchdog(
            lockedBot,
            async () => {
              await Promise.race([
                trackUnderlying(lockedBot.clickWindow!(slotIdx, mouseButton, mode)),
                guards.abortPromise,
              ]);
            },
            Math.max(120, Math.min(900, overallDeadline - Date.now())),
            () => {
              const chk = ctx.checkAlive();
              if (!chk.ok) return chk;
              if (guards.isCancelled()) return { ok: false, reason: 'craft_aborted' };
              return { ok: true };
            },
          );
          void clickRes;
        };

        const placeFromBagToGrid = async (bagSlot: number, gridSlot: number): Promise<boolean> => {
          await clickSlot(bagSlot, 0, 0);
          const chk1 = ctx.checkAlive();
          if (!chk1.ok || guards.isCancelled()) return false;
          await clickSlot(gridSlot, 0, 0);
          const chk2 = ctx.checkAlive();
          if (!chk2.ok || guards.isCancelled()) return false;
          return true;
        };

        try {
          const placed1 = await placeFromBagToGrid(reSelection.first.slot, 1);
          if (!placed1) {
            markOutcome('interrupted');
            return { ok: false, outcome: 'interrupted', reason: 'craft_aborted' };
          }
          const placed2 = await placeFromBagToGrid(reSelection.second.slot, 2);
          if (!placed2) {
            markOutcome('interrupted');
            return { ok: false, outcome: 'interrupted', reason: 'craft_aborted' };
          }
        } catch (err) {
          const chk = ctx.checkAlive();
          if (!chk.ok || guards.isCancelled()) {
            markOutcome('interrupted');
            return { ok: false, outcome: 'interrupted', reason: !chk.ok ? chk.reason : 'craft_aborted' };
          }
          markOutcome('failure');
          failureData = { itemName: reSelection.name };
          return {
            ok: false,
            outcome: 'failure',
            reason: err instanceof Error ? err.message : String(err),
          };
        }

        // Wait bounded for slot 0 repair output
        const inv = lockedBot.inventory;
        let outItem = inv?.slots?.[0] ?? null;
        if (outItem === null && inv) {
          const waitUntil = Math.min(overallDeadline, Date.now() + 450);
          const waiter =
            typeof inv.once === 'function'
              ? new Promise<void>((resolve) => {
                  const onSlot0 = (): void => resolve();
                  inv.once!('updateSlot:0', onSlot0);
                  setTimeout(() => {
                    const offFn = inv.removeListener ?? inv.off;
                    offFn?.call(inv, 'updateSlot:0', onSlot0);
                    resolve();
                  }, Math.max(40, waitUntil - Date.now()));
                })
              : new Promise<void>((resolve) => setTimeout(resolve, 60));
          await Promise.race([waiter, guards.abortPromise.catch(() => {})]);
          const chkWait = ctx.checkAlive();
          if (!chkWait.ok || guards.isCancelled()) {
            markOutcome('interrupted');
            return { ok: false, outcome: 'interrupted', reason: !chkWait.ok ? chkWait.reason : 'craft_aborted' };
          }
          outItem = inv.slots?.[0] ?? null;
        }

        if (outItem === null) {
          markOutcome('failure');
          failureData = { itemName: reSelection.name };
          return { ok: false, outcome: 'failure', reason: 'repair_output_not_ready' };
        }

        const parsedTool = parseToolDescriptor(reSelection.name);
        const outDur = readItemDurability(lockedBot, outItem, parsedTool?.tier ?? null, reSelection.name);

        try {
          await clickSlot(0, 0, 1);
          const postChk = ctx.checkAlive();
          if (!postChk.ok || guards.isCancelled()) {
            markOutcome('interrupted');
            return { ok: false, outcome: 'interrupted', reason: !postChk.ok ? postChk.reason : 'craft_aborted' };
          }
          if (lockedBot.inventory?.slots?.[0] !== null && lockedBot.inventory?.slots?.[0] !== undefined) {
            await clickSlot(0, 0, 0);
            if (lockedBot.inventory?.selectedItem && typeof lockedBot.putSelectedItemRange === 'function') {
              await Promise.race([
                trackUnderlying(lockedBot.putSelectedItemRange(9, 45, lockedBot.inventory, null)),
                guards.abortPromise,
              ]);
            }
          }
        } catch (err) {
          const chk = ctx.checkAlive();
          if (!chk.ok || guards.isCancelled()) {
            markOutcome('interrupted');
            return { ok: false, outcome: 'interrupted', reason: !chk.ok ? chk.reason : 'craft_aborted' };
          }
          markOutcome('failure');
          failureData = { itemName: reSelection.name };
          return {
            ok: false,
            outcome: 'failure',
            reason: err instanceof Error ? err.message : String(err),
          };
        }

        markOutcome('done');
        return {
          ok: true,
          data: {
            mode: 'repair',
            itemName: reSelection.name,
            mergedCount: 2,
            ...(outDur.durabilityUsed !== null ? { resultDurabilityUsed: outDur.durabilityUsed } : {}),
            ...(outDur.remainingDurability !== null ? { resultRemainingDurability: outDur.remainingDurability } : {}),
            ...(outDur.maxDurability !== null ? { maxDurability: outDur.maxDurability } : {}),
          },
        };
      },
    );
    if (mutexRes.ok) return success(mutexRes.data);
    if (mutexRes.outcome === 'interrupted') return interrupted(mutexRes.reason);
    if (mutexRes.outcome === 'timeout') {
      return { outcome: 'timeout', reason: mutexRes.reason, output: null };
    }
    return failure(mutexRes.reason, failureData);
  };
}

/**
 * 合成指定物品原语（或 `mode: 'repair'` 执行 2×2 无附魔工具二合一）。
 */
export function craftItem(
  bot: McBotLike,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p =
      input !== null && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, Json>)
        : {};
    const mode = typeof p['mode'] === 'string' ? p['mode'].trim().toLowerCase() : 'craft';
    if (mode === 'repair') {
      return await repairTools2x2(bot)(input, ctx);
    }

    const rawName = typeof p['itemName'] === 'string' ? normalizeCraftItemName(p['itemName'], bot) : '';
    if (rawName === '') return failure('缺 itemName');

    const rawCount = typeof p['count'] === 'number' && Number.isFinite(p['count']) ? Math.floor(p['count']) : 1;
    const desiredCount = Math.max(1, Math.min(64, rawCount));
    const autoExpandBase = p['autoExpandBase'] !== false;

    if (typeof bot.recipesFor !== 'function' || typeof bot.craft !== 'function') {
      return failure('craft_unavailable');
    }

    const itemId = resolveItemIdByName(bot, rawName);
    if (itemId === null) {
      return failure('unknown_item', { itemName: rawName });
    }

    let tableBlock: McBlockView | null = null;
    let tablePos: BlockPos | null = null;
    if (p['tablePos'] !== undefined && p['tablePos'] !== null) {
      const parsedPos = parseBlockPos(p['tablePos']);
      if (parsedPos === null) {
        return failure('invalid_crafting_table');
      }
      const blk = bot.blockAt(toVec3(bot, parsedPos));
      if (blk === null || normalizeMcBlockName(blk.name) !== 'crafting_table') {
        return failure('invalid_crafting_table');
      }
      const self = bot.entity?.position;
      if (self !== undefined) {
        const feetDist = Math.hypot(
          parsedPos.x + 0.5 - self.x,
          parsedPos.y + 0.5 - self.y,
          parsedPos.z + 0.5 - self.z,
        );
        const eyeDist = Math.hypot(
          parsedPos.x + 0.5 - self.x,
          parsedPos.y + 0.5 - (self.y + 1.62),
          parsedPos.z + 0.5 - self.z,
        );
        const d = Math.min(feetDist, eyeDist);
        if (d > 4.8) {
          return failure('crafting_table_too_far', { distance: Number(d.toFixed(2)) });
        }
      }
      tableBlock = blk;
      tablePos = parsedPos;
    }

    const prepRes = await prepareWindowWorkspaceBeforePlan(
      bot,
      Math.min(800, Math.max(100, ctx.remainingMs)),
      ctx,
    );
    if (!prepRes.ok) {
      return interrupted(prepRes.reason);
    }

    const tryFindCraftable = (): McRecipeLike | null => {
      const direct2x2 = bot.recipesFor!(itemId, null, desiredCount, null);
      const pick2x2 = pickPreferredRecipe(bot, direct2x2);
      if (pick2x2 !== null) return pick2x2;
      if (tableBlock !== null) {
        const tableRecs = bot.recipesFor!(itemId, null, desiredCount, tableBlock);
        return pickPreferredRecipe(bot, tableRecs);
      }
      return null;
    };

    const inspectBestRecipeMissing = (
      allowTable: boolean,
    ): {
      readonly recipe: McRecipeLike | null;
      readonly missing: readonly MissingIngredientItem[];
      readonly totalMissing: number;
      readonly reservedPlanksBySpecies: ReadonlyMap<string, number>;
      readonly neededPlanksBySpecies: ReadonlyMap<string, number>;
    } => {
      const all =
        typeof bot.recipesAll === 'function'
          ? bot.recipesAll(itemId, null, allowTable ? (tableBlock ?? true) : false)
          : [];
      let best: {
        readonly recipe: McRecipeLike | null;
        readonly missing: readonly MissingIngredientItem[];
        readonly totalMissing: number;
        readonly reservedPlanksBySpecies: ReadonlyMap<string, number>;
        readonly neededPlanksBySpecies: ReadonlyMap<string, number>;
        readonly unexpandableDeficit: number;
        readonly isBamboo: boolean;
      } | null = null;

      for (const r of all) {
        if (!allowTable && r.requiresTable) continue;
        const sum = summarizeRecipeMissing(bot, r, desiredCount);
        const exp = evaluateWoodExpandability(bot, sum.missing, sum.reservedPlanksBySpecies);
        const bamboo = isBambooRecipe(bot, r);
        const betterUnexpandable =
          best !== null && exp.unexpandableDeficit < best.unexpandableDeficit;
        const tiedUnexpandable =
          best !== null && exp.unexpandableDeficit === best.unexpandableDeficit;
        if (
          best === null ||
          betterUnexpandable ||
          (tiedUnexpandable &&
            (sum.totalMissingCount < best.totalMissing ||
              (sum.totalMissingCount === best.totalMissing && best.isBamboo && !bamboo)))
        ) {
          best = {
            recipe: r,
            missing: sum.missing,
            totalMissing: sum.totalMissingCount,
            reservedPlanksBySpecies: sum.reservedPlanksBySpecies,
            neededPlanksBySpecies: sum.neededPlanksBySpecies,
            unexpandableDeficit: exp.unexpandableDeficit,
            isBamboo: bamboo,
          };
        }
      }
      return (
        best ?? {
          recipe: null,
          missing: [],
          totalMissing: Number.POSITIVE_INFINITY,
          reservedPlanksBySpecies: new Map(),
          neededPlanksBySpecies: new Map(),
        }
      );
    };

    const deadlineAt = Date.now() + Math.max(50, Math.min(ctx.remainingMs, 10_000));
    let chosenRecipe = tryFindCraftable();

    // 若材料暂不直接满足且开启基础木料展开，最多尝试 2 轮将原木 -> 木板 -> 木棍
    if (chosenRecipe === null && autoExpandBase) {
      for (let pass = 0; pass < 2 && chosenRecipe === null; pass += 1) {
        const chk = ctx.checkAlive();
        if (!chk.ok) return interrupted(chk.reason);

        const candidateInfo = inspectBestRecipeMissing(tableBlock !== null);
        // 仅当不需要工作台或工作台已在身边时，才展开中间木料，避免无台时提前消耗原木
        if (candidateInfo.recipe === null || candidateInfo.missing.length === 0) break;
        const exp = await tryAutoExpandWoodIntermediates(
          bot,
          candidateInfo.missing,
          candidateInfo.reservedPlanksBySpecies,
          candidateInfo.neededPlanksBySpecies,
          deadlineAt,
          ctx,
        );
        if (exp.abortedReason) {
          if (exp.abortedReason.outcome === 'timeout') return timedOut(exp.abortedReason.reason);
          if (exp.abortedReason.outcome === 'interrupted') return interrupted(exp.abortedReason.reason);
          return failure(exp.abortedReason.reason, { itemName: rawName });
        }
        if (!exp.progressed) break;
        chosenRecipe = tryFindCraftable();
      }
    }

    if (chosenRecipe === null) {
      const withTableCheck = inspectBestRecipeMissing(true);
      if (withTableCheck.recipe === null) {
        return failure('no_recipe', { itemName: rawName });
      }
      if (
        tableBlock === null &&
        withTableCheck.recipe.requiresTable &&
        (withTableCheck.missing.length === 0 ||
          canSatisfyByExpandingWood(
            bot,
            withTableCheck.missing,
            withTableCheck.reservedPlanksBySpecies,
          ))
      ) {
        return failure('needs_crafting_table', { itemName: rawName, needsTable: true });
      }
      if (tableBlock === null && withTableCheck.recipe.requiresTable) {
        return failure('missing_ingredients', {
          itemName: rawName,
          needsTable: true,
          missing: withTableCheck.missing.map((m) => ({
            item: m.item,
            needed: m.needed,
            have: m.have,
            missing: m.missing,
          })),
        });
      }
      return failure('missing_ingredients', {
        itemName: rawName,
        needsTable: withTableCheck.recipe.requiresTable,
        missing: withTableCheck.missing.map((m) => ({
          item: m.item,
          needed: m.needed,
          have: m.have,
          missing: m.missing,
        })),
      });
    }

    const yieldPerCraft = Math.max(1, chosenRecipe.result?.count ?? 1);
    const craftTimes = Math.max(1, Math.ceil(desiredCount / yieldPerCraft));
    const useTable = chosenRecipe.requiresTable ? tableBlock : null;
    const beforeTotal = countItemInInventory(bot, itemId, null);
    const remainingForFinal = Math.max(50, deadlineAt - Date.now());

    const execRes = await runCraftWithSafety(
      bot,
      chosenRecipe,
      craftTimes,
      useTable,
      remainingForFinal,
      ctx,
    );
    if (!execRes.ok) {
      if (execRes.outcome === 'timeout') return timedOut(execRes.reason);
      if (execRes.outcome === 'interrupted') return interrupted(execRes.reason);
      return failure(execRes.reason, { itemName: rawName });
    }

    const afterTotal = countItemInInventory(bot, itemId, null);
    const gained = Math.max(0, afterTotal - beforeTotal);
    if (gained <= 0) {
      return failure('craft_result_not_in_inventory', {
        itemName: rawName,
        requestedCount: desiredCount,
      });
    }
    return success({
      itemName: rawName,
      requestedCount: desiredCount,
      craftedCount: gained,
      usedTable: tablePos !== null && chosenRecipe.requiresTable,
    });
  };
}
