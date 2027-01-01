/**
 * MC 1.21.1 村民/流浪商人交易、功能工作站（制图台/附魔台/砂轮/酿造台/切石机/锻造台/织布机）
 * 以及书籍/讲台读写原语。
 *
 * 硬约束：
 *   1. 禁止在 `src/primitives/` 运行期直引 `mineflayer` 或 `minecraft-data`；
 *   2. 全部开窗操作严格走 `withBotWindowMutex` 并在 `try/finally` 内调用 `safeCloseWindowQuietly`；
 *   3. `bot.openVillager(ent)` 在 mineflayer 4.39.0 中断言 `entityType === villagerType`，
 *      遇到 `wandering_trader` 会直接抛错——因此仅对 `villager` 走 `openVillager`，
 *      对 `wandering_trader`（或缺少 `openVillager` 的替身）走 `openEntity` + `trade_list` + `select_trade`。
 */

import { Vec3 } from 'vec3';
import { normalizeMcBlockName } from '../runtime/supervisor.js';
import {
  hasSyncWindowSupport,
  safeCloseWindowQuietly,
  syncWindowBounded,
  withBotWindowMutex,
} from './craft.js';
import { equipItem } from './world.js';
import { lookAtWithTimeoutGuard, runWithTimeoutAndAbort } from './timeout-guard.js';
import {
  failure,
  interrupted,
  invalidated,
  success,
  timedOut,
  waitAbortable,
  type Json,
  type PrimitiveContext,
  type PrimitiveResult,
} from './types.js';
import {
  distanceTo,
  faceBlock,
  parseBlockPos,
  toVec3,
  type BlockPos,
  type McBotLike,
  type McEnchantmentTableWindowLike,
  type McInventoryItemView,
  type McVillagerTradeView,
  type McVillagerWindowLike,
  type McWindowLike,
} from './world.js';

const MAX_WORKSTATION_DISTANCE = 4.8;
const MAX_TRADE_DISTANCE = 4.8;

export const WORKSTATION_BLOCK_NAMES: ReadonlySet<string> = new Set([
  'cartography_table',
  'enchanting_table',
  'grindstone',
  'brewing_stand',
  'stonecutter',
  'smithing_table',
  'loom',
]);

export type WorkstationName =
  | 'cartography_table'
  | 'enchanting_table'
  | 'grindstone'
  | 'brewing_stand'
  | 'stonecutter'
  | 'smithing_table'
  | 'loom';

const STATION_ALIASES: Readonly<Record<string, WorkstationName>> = {
  cartography: 'cartography_table',
  cartography_table: 'cartography_table',
  enchant: 'enchanting_table',
  enchanting: 'enchanting_table',
  enchanting_table: 'enchanting_table',
  grindstone: 'grindstone',
  brew: 'brewing_stand',
  brewing: 'brewing_stand',
  brewing_stand: 'brewing_stand',
  stonecutter: 'stonecutter',
  smithing: 'smithing_table',
  smithing_table: 'smithing_table',
  loom: 'loom',
};

export function normalizeStationName(raw: unknown): WorkstationName | null {
  if (typeof raw !== 'string') return null;
  const n = normalizeMcBlockName(raw);
  return STATION_ALIASES[n] ?? null;
}

export interface WorkstationGuardOptions {
  readonly checkWithinRadius?: (pos: BlockPos) => {
    readonly ok: boolean;
    readonly reason?: string;
    readonly detail?: string;
  };
}

function normItemName(raw: unknown): string {
  return typeof raw === 'string' ? normalizeMcBlockName(raw) : '';
}

function jsonPos(p: BlockPos): Json {
  return { x: p.x, y: p.y, z: p.z };
}

function itemCount(it: McInventoryItemView | null | undefined): number {
  if (!it || typeof it !== 'object') return 0;
  return typeof it.count === 'number' && Number.isFinite(it.count) ? Math.max(0, Math.floor(it.count)) : 0;
}

function resolveItemNameByView(bot: McBotLike, raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const rec = raw as Record<string, unknown>;
  if (typeof rec['name'] === 'string' && rec['name'].trim() !== '') {
    return normalizeMcBlockName(rec['name']);
  }
  const id = typeof rec['itemId'] === 'number' ? rec['itemId'] : typeof rec['type'] === 'number' ? rec['type'] : null;
  if (id !== null && bot.registry?.items?.[id]?.name) {
    return normalizeMcBlockName(bot.registry.items[id].name);
  }
  return '';
}

function getBagRange(win: McWindowLike, defaultStart = 3): { readonly bagStart: number; readonly bagEnd: number } {
  const slotsLen = Array.isArray(win.slots) ? win.slots.length : defaultStart + 36;
  const bagStart =
    typeof win.inventoryStart === 'number' && Number.isFinite(win.inventoryStart) && win.inventoryStart >= 0
      ? Math.floor(win.inventoryStart)
      : defaultStart;
  const bagEnd =
    typeof win.inventoryEnd === 'number' && Number.isFinite(win.inventoryEnd) && win.inventoryEnd > bagStart
      ? Math.floor(win.inventoryEnd)
      : slotsLen;
  return { bagStart, bagEnd };
}

function findItemSlotInRange(
  win: McWindowLike,
  start: number,
  end: number,
  matcher: (item: McInventoryItemView, slot: number) => boolean,
  excludeSlots?: ReadonlySet<number>,
): number {
  const slots = win.slots;
  if (!Array.isArray(slots)) return -1;
  const hi = Math.min(end, slots.length);
  for (let i = Math.max(0, start); i < hi; i += 1) {
    if (excludeSlots?.has(i)) continue;
    const it = slots[i];
    if (it && itemCount(it) > 0 && matcher(it, i)) return i;
  }
  return -1;
}

function findEmptySlotInRange(win: McWindowLike, start: number, end: number): number {
  const slots = win.slots;
  if (!Array.isArray(slots)) return -1;
  const hi = Math.min(end, slots.length);
  for (let i = Math.max(0, start); i < hi; i += 1) {
    const it = slots[i];
    if (it === null || it === undefined || itemCount(it) <= 0) return i;
  }
  return -1;
}

async function clickWindowSafe(
  bot: McBotLike,
  slot: number,
  button: number,
  mode: number,
  ctx: PrimitiveContext,
): Promise<boolean> {
  const alive = ctx.checkAlive();
  if (!alive.ok) return false;
  if (typeof bot.clickWindow !== 'function') return false;
  const budget = Number.isFinite(ctx.remainingMs) ? Math.max(100, Math.min(ctx.remainingMs, 2_000)) : 2_000;
  const res = await runWithTimeoutAndAbort(() => bot.clickWindow!(slot, button, mode), budget, ctx);
  return res.ok;
}

async function moveSlotToSlot(
  bot: McBotLike,
  win: McWindowLike,
  srcSlot: number,
  dstSlot: number,
  ctx: PrimitiveContext,
  singleOnly = false,
): Promise<boolean> {
  const srcItem = win.slots?.[srcSlot] ?? null;
  if (!srcItem || itemCount(srcItem) <= 0) return false;
  if (typeof bot.clickWindow !== 'function') return false;

  if (singleOnly && itemCount(srcItem) > 1) {
    if (!(await clickWindowSafe(bot, srcSlot, 0, 0, ctx))) return false;
    if (!(await clickWindowSafe(bot, dstSlot, 1, 0, ctx))) return false;
    await clickWindowSafe(bot, srcSlot, 0, 0, ctx);
    return true;
  }
  if (!(await clickWindowSafe(bot, srcSlot, 0, 0, ctx))) return false;
  if (!(await clickWindowSafe(bot, dstSlot, 0, 0, ctx))) return false;
  if (win.selectedItem && itemCount(win.selectedItem) > 0) {
    await clickWindowSafe(bot, srcSlot, 0, 0, ctx);
  }
  return true;
}

async function returnSlotsToInventory(
  bot: McBotLike,
  win: McWindowLike,
  slots: readonly number[],
  bagStart: number,
  bagEnd: number,
  ctx: PrimitiveContext,
): Promise<void> {
  if (typeof bot.clickWindow !== 'function') return;
  if (win.selectedItem && itemCount(win.selectedItem) > 0) {
    const empty = findEmptySlotInRange(win, bagStart, bagEnd);
    if (empty >= 0) {
      await clickWindowSafe(bot, empty, 0, 0, ctx).catch(() => false);
    }
  }
  for (const s of slots) {
    const it = win.slots?.[s] ?? null;
    if (!it || itemCount(it) <= 0) continue;
    const empty = findEmptySlotInRange(win, bagStart, bagEnd);
    if (empty >= 0) {
      await moveSlotToSlot(bot, win, s, empty, ctx, false).catch(() => false);
    } else if (typeof bot.putAway === 'function') {
      await runWithTimeoutAndAbort(() => bot.putAway!(s), 800, ctx).catch(() => {});
    }
  }
}

async function waitForSlotUpdate(
  win: McWindowLike,
  slot: number,
  timeoutMs: number,
  ctx: PrimitiveContext,
  predicate?: (item: McInventoryItemView | null) => boolean,
): Promise<McInventoryItemView | null> {
  const check = (it: McInventoryItemView | null | undefined): boolean => {
    const val = it ?? null;
    if (predicate) return predicate(val);
    return val !== null && itemCount(val) > 0;
  };
  const immediate = win.slots?.[slot] ?? null;
  if (check(immediate)) return immediate;

  const deadline = Date.now() + Math.max(20, timeoutMs);
  let resolved = false;
  let onSlot: ((_old: unknown, next: unknown) => void) | null = null;
  let wake: (() => void) | null = null;

  if (typeof win.on === 'function') {
    onSlot = (_old: unknown, next: unknown) => {
      const candidate = (next as McInventoryItemView | null | undefined) ?? win.slots?.[slot] ?? null;
      if (check(candidate)) {
        resolved = true;
        wake?.();
      }
    };
    win.on(`updateSlot:${slot}`, onSlot);
  }

  try {
    while (Date.now() < deadline && !resolved) {
      if (!ctx.checkAlive().ok) return null;
      const cur = win.slots?.[slot] ?? null;
      if (check(cur)) return cur;
      const slice = Math.min(40, Math.max(5, deadline - Date.now()));
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wake = null;
          resolve();
        }, slice);
        wake = () => {
          clearTimeout(timer);
          wake = null;
          resolve();
        };
      });
    }
  } finally {
    if (onSlot) {
      if (typeof win.off === 'function') win.off(`updateSlot:${slot}`, onSlot);
      else if (typeof win.removeListener === 'function') win.removeListener(`updateSlot:${slot}`, onSlot);
    }
  }
  return win.slots?.[slot] ?? null;
}

function countInventoryByName(bot: McBotLike, itemName: string): number {
  const target = normalizeMcBlockName(itemName);
  if (target === '') return 0;
  const items = typeof bot.inventory?.items === 'function' ? bot.inventory.items() : [];
  let total = 0;
  for (const it of items) {
    if (it && normalizeMcBlockName(it.name) === target) {
      total += itemCount(it);
    }
  }
  return total;
}

function extractTextFromPageEntry(entry: unknown): string {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object') {
    const rec = entry as Record<string, unknown>;
    if (typeof rec['raw'] === 'string') return rec['raw'];
    if (typeof rec['filtered'] === 'string') return rec['filtered'];
    if (typeof rec['value'] === 'string') return rec['value'];
    if (typeof rec['text'] === 'string') return rec['text'];
  }
  return '';
}

function readBookContent(item: McInventoryItemView | null | undefined): {
  readonly itemName: string;
  readonly title: string | null;
  readonly author: string | null;
  readonly pages: string[];
} {
  if (!item) return { itemName: '', title: null, author: null, pages: [] };
  const itemName = normalizeMcBlockName(item.name);
  let title: string | null = null;
  let author: string | null = null;
  const pages: string[] = [];

  // 1. MC 1.21.1 componentMap (written_book_content / writable_book_content)
  const cmap = item.componentMap;
  if (cmap && typeof cmap.get === 'function') {
    const written = cmap.get('written_book_content') as Record<string, unknown> | undefined;
    const writable = cmap.get('writable_book_content') as Record<string, unknown> | undefined;
    const comp = written ?? writable;
    if (comp && typeof comp === 'object') {
      const data = (comp['data'] && typeof comp['data'] === 'object'
        ? comp['data']
        : comp) as Record<string, unknown>;
      if (typeof data['author'] === 'string' && data['author'] !== '') author = data['author'];
      const rawTitle = data['title'];
      if (typeof rawTitle === 'string' && rawTitle !== '') {
        title = rawTitle;
      } else if (rawTitle && typeof rawTitle === 'object') {
        const t = extractTextFromPageEntry(rawTitle);
        if (t !== '') title = t;
      }
      if (Array.isArray(data['pages'])) {
        for (const p of data['pages']) pages.push(extractTextFromPageEntry(p));
      }
    }
  }

  // 2. Fallback: prismarine components array (mineflayer 1.21+)
  if (pages.length === 0) {
    const comps = Reflect.get(item as object, 'components');
    if (Array.isArray(comps)) {
      for (const c of comps) {
        if (!c || typeof c !== 'object') continue;
        const cRec = c as Record<string, unknown>;
        const typeName = typeof cRec['type'] === 'string' ? cRec['type'] : '';
        if (typeName === 'written_book_content' || typeName === 'writable_book_content') {
          const data = (cRec['data'] && typeof cRec['data'] === 'object'
            ? cRec['data']
            : cRec) as Record<string, unknown>;
          if (title === null && data['title'] !== undefined) {
            const t = extractTextFromPageEntry(data['title']);
            if (t !== '') title = t;
          }
          if (author === null && typeof data['author'] === 'string' && data['author'] !== '') {
            author = data['author'];
          }
          if (Array.isArray(data['pages'])) {
            for (const p of data['pages']) pages.push(extractTextFromPageEntry(p));
          }
        }
      }
    }
  }

  // 3. Fallback: legacy NBT (nbt.value.pages / title / author)
  if (pages.length === 0 && item.nbt && typeof item.nbt === 'object') {
    const nbtVal = (item.nbt as { value?: Record<string, unknown> }).value;
    if (nbtVal && typeof nbtVal === 'object') {
      const tNode = nbtVal['title'] as { value?: unknown } | undefined;
      if (title === null && typeof tNode?.value === 'string') title = tNode.value;
      const aNode = nbtVal['author'] as { value?: unknown } | undefined;
      if (author === null && typeof aNode?.value === 'string') author = aNode.value;
      const pNode = nbtVal['pages'] as { value?: { value?: unknown } | unknown } | undefined;
      const rawList =
        pNode?.value && typeof pNode.value === 'object' && 'value' in pNode.value
          ? (pNode.value as { value?: unknown }).value
          : pNode?.value;
      if (Array.isArray(rawList)) {
        for (const p of rawList) pages.push(extractTextFromPageEntry(p));
      }
    }
  }

  return { itemName, title, author, pages };
}

function summarizeItemSlot(it: McInventoryItemView | null | undefined): Json {
  if (!it || itemCount(it) <= 0) return null;
  return {
    name: normalizeMcBlockName(it.name),
    count: itemCount(it),
  };
}

function readEnchantClueName(bot: McBotLike, enchantId: unknown): string | null {
  if (typeof enchantId !== 'number' || !Number.isFinite(enchantId) || enchantId < 0) return null;
  const entry = bot.registry?.enchantments?.[Math.floor(enchantId)];
  return entry?.name ? normalizeMcBlockName(entry.name) : null;
}

// =========================================================================
// 1. 村民与流浪商人交易原语：tradeVillager
// =========================================================================

interface NormalizedTrade {
  readonly index: number;
  readonly input1: { readonly name: string; readonly count: number };
  readonly input2: { readonly name: string; readonly count: number } | null;
  readonly output: { readonly name: string; readonly count: number };
  readonly disabled: boolean;
  readonly uses: number;
  readonly maxUses: number;
  readonly remainingUses: number;
  readonly affordable: boolean;
  readonly maxAffordableTimes: number;
}

function normalizeTradeEntry(bot: McBotLike, raw: McVillagerTradeView, index: number): NormalizedTrade | null {
  const rec = raw as Record<string, unknown>;
  const in1Raw = rec['inputItem1'] as Record<string, unknown> | null | undefined;
  const outRaw = rec['outputItem'] as Record<string, unknown> | null | undefined;
  if (!in1Raw || !outRaw) return null;
  const in1Name = resolveItemNameByView(bot, in1Raw);
  const outName = resolveItemNameByView(bot, outRaw);
  if (in1Name === '' || outName === '') return null;

  const baseIn1Count = typeof in1Raw['itemCount'] === 'number'
    ? in1Raw['itemCount']
    : typeof in1Raw['count'] === 'number'
      ? in1Raw['count']
      : 1;
  const realPrice = typeof rec['realPrice'] === 'number' && Number.isFinite(rec['realPrice'])
    ? Math.max(1, Math.floor(rec['realPrice']))
    : Math.max(1, Math.floor(baseIn1Count));

  const outCount = typeof outRaw['itemCount'] === 'number'
    ? Math.max(1, Math.floor(outRaw['itemCount']))
    : typeof outRaw['count'] === 'number'
      ? Math.max(1, Math.floor(outRaw['count']))
      : 1;

  let input2: { readonly name: string; readonly count: number } | null = null;
  const in2Raw = rec['inputItem2'] as Record<string, unknown> | null | undefined;
  const hasItem2 = rec['hasItem2'] !== false && in2Raw !== null && in2Raw !== undefined;
  if (hasItem2 && in2Raw) {
    const in2Name = resolveItemNameByView(bot, in2Raw);
    const in2Count = typeof in2Raw['itemCount'] === 'number'
      ? in2Raw['itemCount']
      : typeof in2Raw['count'] === 'number'
        ? in2Raw['count']
        : 0;
    if (in2Name !== '' && in2Count > 0) {
      input2 = { name: in2Name, count: Math.floor(in2Count) };
    }
  }

  const uses = typeof rec['nbTradeUses'] === 'number' && Number.isFinite(rec['nbTradeUses'])
    ? Math.max(0, Math.floor(rec['nbTradeUses']))
    : 0;
  const maxUses = typeof rec['maximumNbTradeUses'] === 'number' && Number.isFinite(rec['maximumNbTradeUses'])
    ? Math.max(0, Math.floor(rec['maximumNbTradeUses']))
    : 12;
  const disabled = rec['tradeDisabled'] === true || (maxUses > 0 && uses >= maxUses);
  const remainingUses = Math.max(0, maxUses - uses);

  const have1 = countInventoryByName(bot, in1Name);
  const times1 = Math.floor(have1 / realPrice);
  const times2 = input2 !== null ? Math.floor(countInventoryByName(bot, input2.name) / input2.count) : Number.POSITIVE_INFINITY;
  const maxAffordableTimes = Math.max(0, Math.min(times1, times2));

  return {
    index,
    input1: { name: in1Name, count: realPrice },
    input2,
    output: { name: outName, count: outCount },
    disabled,
    uses,
    maxUses,
    remainingUses,
    affordable: !disabled && maxAffordableTimes > 0,
    maxAffordableTimes,
  };
}

export function tradeVillager(
  bot: McBotLike,
  opts?: WorkstationGuardOptions,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p = input !== null && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, Json>)
      : {};
    const mode = p['mode'] === 'trade' ? 'trade' : 'inspect';
    const rawHandle = p['handle'];
    const handleStr =
      typeof rawHandle === 'string'
        ? rawHandle.trim()
        : typeof rawHandle === 'number' && Number.isFinite(rawHandle)
          ? String(Math.floor(rawHandle))
          : '';
    const wantedSpecies = typeof p['species'] === 'string' ? normalizeMcBlockName(p['species']) : '';
    const wantOutput = typeof p['wantOutput'] === 'string' ? normalizeMcBlockName(p['wantOutput']) : '';
    const explicitIndex =
      typeof p['tradeIndex'] === 'number' && Number.isInteger(p['tradeIndex']) && p['tradeIndex'] >= 0
        ? p['tradeIndex']
        : null;
    const requestedCount =
      typeof p['count'] === 'number' && Number.isFinite(p['count']) && p['count'] > 0
        ? Math.min(64, Math.max(1, Math.floor(p['count'])))
        : 1;

    const selfPos = bot.entity?.position ?? null;
    let targetEntity: unknown | null = null;
    let targetId: number | null = null;

    if (handleStr !== '') {
      const asNum = Number(handleStr);
      if (Number.isInteger(asNum) && asNum >= 0) {
        targetEntity = bot.entityById(asNum);
        targetId = asNum;
      }
      if (targetEntity === null && bot.entities && Object.hasOwn(bot.entities, handleStr)) {
        targetEntity = bot.entities[handleStr] ?? null;
      }
    } else if (bot.entities && selfPos !== null) {
      let bestDist = Number.POSITIVE_INFINITY;
      for (const ent of Object.values(bot.entities)) {
        if (!ent || typeof ent !== 'object') continue;
        const rec = ent as Record<string, unknown>;
        const eName = normalizeMcBlockName(typeof rec['name'] === 'string' ? rec['name'] : '');
        if (eName !== 'villager' && eName !== 'wandering_trader') continue;
        if (wantedSpecies !== '' && eName !== wantedSpecies) continue;
        const ePos = rec['position'] as BlockPos | undefined;
        if (!ePos || !Number.isFinite(ePos.x) || !Number.isFinite(ePos.y) || !Number.isFinite(ePos.z)) continue;
        const d = distanceTo(selfPos, ePos);
        if (d <= MAX_TRADE_DISTANCE && d < bestDist) {
          bestDist = d;
          targetEntity = ent;
          targetId = typeof rec['id'] === 'number' ? Math.floor(rec['id']) : null;
        }
      }
    }

    if (targetEntity === null || typeof targetEntity !== 'object') {
      return failure('villager_not_found', {
        detail: '附近没有找到可交易的村民或流浪商人',
      });
    }

    const tRec = targetEntity as Record<string, unknown>;
    const entityType = typeof tRec['type'] === 'string' ? tRec['type'] : '';
    const entityName = normalizeMcBlockName(typeof tRec['name'] === 'string' ? tRec['name'] : 'villager');
    if (entityType === 'player' || entityName === 'player') {
      return failure('cannot_interact_player', { detail: '禁止对玩家发起交易' });
    }
    if (entityName !== 'villager' && entityName !== 'wandering_trader') {
      return failure('not_a_trader', { entityName, detail: `目标实体 ${entityName} 不是村民或流浪商人` });
    }

    const ePos = tRec['position'] as BlockPos | undefined;
    if (!ePos || !Number.isFinite(ePos.x) || !Number.isFinite(ePos.y) || !Number.isFinite(ePos.z)) {
      return failure('villager_not_found', { detail: '目标交易实体坐标无效' });
    }
    if (opts?.checkWithinRadius) {
      const rGuard = opts.checkWithinRadius({ x: Math.floor(ePos.x), y: Math.floor(ePos.y), z: Math.floor(ePos.z) });
      if (!rGuard.ok) {
        return failure(rGuard.reason ?? 'out_of_autonomy_radius', { detail: rGuard.detail ?? '超出活动半径' });
      }
    }
    if (selfPos !== null) {
      const center = { x: ePos.x, y: ePos.y + 1.0, z: ePos.z };
      const minDist = Math.min(
        distanceTo(selfPos, center),
        distanceTo({ x: selfPos.x, y: selfPos.y + 1.62, z: selfPos.z }, center),
      );
      if (minDist > MAX_TRADE_DISTANCE) {
        return failure('entity_too_far', {
          entityName,
          distance: Number(minDist.toFixed(2)),
          position: jsonPos(ePos),
        });
      }
    }

    const resolvedId = targetId ?? (typeof tRec['id'] === 'number' ? Math.floor(tRec['id']) : -1);
    const budgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(ctx.remainingMs, 10_000) : 10_000;

    const mutexRes = await withBotWindowMutex<Json>(
      bot,
      budgetMs,
      ctx,
      { busyReason: 'window_busy', expectsTableWindow: false },
      async () => {
        if (typeof bot.lookAt === 'function') {
          const lookRes = await lookAtWithTimeoutGuard(bot, new Vec3(ePos.x, ePos.y + 1.4, ePos.z), ctx, 1_000);
          if (lookRes.interruptedReason !== null) {
            return { ok: false, outcome: 'interrupted', reason: lookRes.interruptedReason };
          }
        }

        let win: McVillagerWindowLike | null = null;
        let usedOpenVillager = false;
        let packetTrades: readonly McVillagerTradeView[] | null = null;
        let onTradeList: ((...args: unknown[]) => void) | null = null;
        let wakeTradeList: (() => void) | null = null;

        try {
          if (entityName === 'villager' && typeof bot.openVillager === 'function') {
            usedOpenVillager = true;
            const openRes = await runWithTimeoutAndAbort(
              () => bot.openVillager!(targetEntity),
              Math.min(4_000, budgetMs),
              ctx,
            );
            if (!openRes.ok) {
              return {
                ok: false,
                outcome: openRes.kind === 'interrupted' ? 'interrupted' : openRes.kind === 'timeout' ? 'timeout' : 'failure',
                reason: openRes.reason,
              };
            }
            win = openRes.value;
          } else if (typeof bot.openEntity === 'function') {
            if (bot._client && typeof bot._client.on === 'function') {
              onTradeList = (...args: unknown[]) => {
                const pkt = args[0] as { trades?: readonly McVillagerTradeView[] } | undefined;
                if (pkt && Array.isArray(pkt.trades)) {
                  packetTrades = pkt.trades;
                  wakeTradeList?.();
                }
              };
              bot._client.on('trade_list', onTradeList);
            }
            const openRes = await runWithTimeoutAndAbort(
              () => bot.openEntity!(targetEntity),
              Math.min(4_000, budgetMs),
              ctx,
            );
            if (!openRes.ok) {
              return {
                ok: false,
                outcome: openRes.kind === 'interrupted' ? 'interrupted' : openRes.kind === 'timeout' ? 'timeout' : 'failure',
                reason: openRes.reason,
              };
            }
            win = openRes.value as McVillagerWindowLike;
            if (!Array.isArray(win.trades) && packetTrades === null) {
              await new Promise<void>((resolve) => {
                const timer = setTimeout(() => {
                  wakeTradeList = null;
                  resolve();
                }, 1_200);
                wakeTradeList = () => {
                  clearTimeout(timer);
                  wakeTradeList = null;
                  resolve();
                };
              });
            }
          } else {
            return { ok: false, outcome: 'failure', reason: 'trade_unavailable' };
          }

          if (!ctx.checkAlive().ok) return { ok: false, outcome: 'interrupted', reason: 'interrupted' };

          const rawTrades =
            Array.isArray(win.trades) && win.trades.length > 0
              ? win.trades
              : (packetTrades ?? []);
          const normalized: NormalizedTrade[] = [];
          for (let i = 0; i < rawTrades.length; i += 1) {
            const nt = normalizeTradeEntry(bot, rawTrades[i]!, i);
            if (nt !== null) normalized.push(nt);
          }

          if (mode === 'inspect') {
            return {
              ok: true,
              data: {
                mode: 'inspect',
                entityName,
                handle: String(resolvedId),
                position: jsonPos(ePos),
                tradeCount: normalized.length,
                trades: normalized.map((t) => ({
                  index: t.index,
                  input1: t.input1,
                  input2: t.input2,
                  output: t.output,
                  disabled: t.disabled,
                  uses: t.uses,
                  maxUses: t.maxUses,
                  remainingUses: t.remainingUses,
                  affordable: t.affordable,
                })),
              },
            };
          }

          // mode === 'trade'
          let chosen: NormalizedTrade | null = null;
          if (explicitIndex !== null) {
            chosen = normalized.find((t) => t.index === explicitIndex) ?? null;
          } else if (wantOutput !== '') {
            const matches = normalized.filter((t) => t.output.name === wantOutput);
            chosen = matches.find((t) => t.affordable) ?? matches.find((t) => !t.disabled) ?? matches[0] ?? null;
          } else {
            chosen = normalized.find((t) => t.affordable) ?? normalized[0] ?? null;
          }

          if (chosen === null) {
            return { ok: false, outcome: 'failure', reason: 'trade_not_found' };
          }
          if (chosen.disabled) {
            return { ok: false, outcome: 'failure', reason: 'trade_disabled' };
          }
          if (!chosen.affordable) {
            return { ok: false, outcome: 'failure', reason: 'insufficient_trade_items' };
          }

          const maxTimes = Math.max(1, Math.min(requestedCount, chosen.remainingUses || requestedCount, chosen.maxAffordableTimes));
          const { bagStart, bagEnd } = getBagRange(win, 3);
          let tradedTimes = 0;

          if (usedOpenVillager && typeof bot.trade === 'function') {
            const tradeRes = await runWithTimeoutAndAbort(
              () => bot.trade!(win, chosen!.index, maxTimes),
              Math.min(5_000, budgetMs),
              ctx,
            );
            if (!tradeRes.ok) {
              return {
                ok: false,
                outcome: tradeRes.kind === 'interrupted' ? 'interrupted' : tradeRes.kind === 'timeout' ? 'timeout' : 'failure',
                reason: tradeRes.reason,
              };
            }
            tradedTimes = maxTimes;
          } else {
            for (let k = 0; k < maxTimes; k += 1) {
              if (!ctx.checkAlive().ok) return { ok: false, outcome: 'interrupted', reason: 'interrupted' };
              bot._client?.write?.('select_trade', { slot: chosen.index });

              const s0 = win.slots?.[0] ?? null;
              if (!s0 || itemCount(s0) < chosen.input1.count) {
                const src1 = findItemSlotInRange(
                  win,
                  bagStart,
                  bagEnd,
                  (it) => normalizeMcBlockName(it.name) === chosen!.input1.name && itemCount(it) >= chosen!.input1.count,
                );
                if (src1 < 0) break;
                await moveSlotToSlot(bot, win, src1, 0, ctx, false);
              }

              if (chosen.input2 !== null) {
                const s1 = win.slots?.[1] ?? null;
                if (!s1 || itemCount(s1) < chosen.input2.count) {
                  const src2 = findItemSlotInRange(
                    win,
                    bagStart,
                    bagEnd,
                    (it) => normalizeMcBlockName(it.name) === chosen!.input2!.name && itemCount(it) >= chosen!.input2!.count,
                  );
                  if (src2 < 0) break;
                  await moveSlotToSlot(bot, win, src2, 1, ctx, false);
                }
              }

              const outItem = await waitForSlotUpdate(win, 2, 600, ctx);
              if (!outItem || itemCount(outItem) <= 0) {
                break;
              }
              const emptyBag = findEmptySlotInRange(win, bagStart, bagEnd);
              if (emptyBag < 0) {
                await returnSlotsToInventory(bot, win, [0, 1], bagStart, bagEnd, ctx);
                if (tradedTimes === 0) return { ok: false, outcome: 'failure', reason: 'inventory_full' };
                break;
              }
              await clickWindowSafe(bot, 2, 0, 0, ctx);
              await clickWindowSafe(bot, emptyBag, 0, 0, ctx);
              tradedTimes += 1;
            }
            await returnSlotsToInventory(bot, win, [0, 1], bagStart, bagEnd, ctx);
            if (tradedTimes === 0) {
              return { ok: false, outcome: 'failure', reason: 'trade_output_empty' };
            }
          }

          return {
            ok: true,
            data: {
              mode: 'trade',
              entityName,
              handle: String(resolvedId),
              position: jsonPos(ePos),
              tradeIndex: chosen.index,
              tradedTimes,
              outputItem: chosen.output.name,
              totalOutputCount: tradedTimes * chosen.output.count,
            },
          };
        } finally {
          if (onTradeList && bot._client) {
            if (typeof bot._client.off === 'function') bot._client.off('trade_list', onTradeList);
            else if (typeof bot._client.removeListener === 'function') bot._client.removeListener('trade_list', onTradeList);
          }
          if (win !== null) {
            await safeCloseWindowQuietly(bot, win);
          }
        }
      },
    );

    if (!mutexRes.ok) {
      return mutexRes.outcome === 'interrupted'
        ? interrupted(mutexRes.reason)
        : mutexRes.outcome === 'timeout'
          ? timedOut(mutexRes.reason)
          : failure(mutexRes.reason);
    }
    return success(mutexRes.data);
  };
}

// =========================================================================
// 2. 七种功能工作站统一原语：useWorkstation
// =========================================================================

export function useWorkstation(
  bot: McBotLike,
  opts?: WorkstationGuardOptions,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p = input !== null && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, Json>)
      : {};
    const station = normalizeStationName(p['station']);
    if (station === null) {
      return failure('unsupported_workstation', {
        detail: '不支持的工作站类型；支持 cartography_table / enchanting_table / grindstone / brewing_stand / stonecutter / smithing_table / loom',
      });
    }

    const pos = parseBlockPos((p['position'] ?? p) as Json);
    if (pos === null) return failure('invalid_position');
    const intPos = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };

    if (opts?.checkWithinRadius) {
      const rGuard = opts.checkWithinRadius(intPos);
      if (!rGuard.ok) {
        return failure(rGuard.reason ?? 'out_of_autonomy_radius', { detail: rGuard.detail ?? '超出活动半径' });
      }
    }

    const selfPos = bot.entity?.position ?? null;
    if (selfPos !== null) {
      const center = { x: intPos.x + 0.5, y: intPos.y + 0.5, z: intPos.z + 0.5 };
      const minDist = Math.min(
        distanceTo(selfPos, center),
        distanceTo({ x: selfPos.x, y: selfPos.y + 1.62, z: selfPos.z }, center),
      );
      if (minDist > MAX_WORKSTATION_DISTANCE) {
        return failure('block_too_far', { position: jsonPos(intPos), distance: Number(minDist.toFixed(2)) });
      }
    }

    const blk = bot.blockAt(toVec3(bot, intPos));
    if (blk === null) return failure('block_not_loaded', { position: jsonPos(intPos) });
    const blkName = normalizeMcBlockName(blk.name);
    if (blkName !== station) {
      return failure('wrong_workstation_block', {
        expected: station,
        actual: blkName,
        position: jsonPos(intPos),
      });
    }

    const rawMode = typeof p['mode'] === 'string' ? p['mode'].trim().toLowerCase() : '';
    const itemName = normItemName(p['itemName']);
    const secondItem = normItemName(p['secondItem']);
    const thirdItem = normItemName(p['thirdItem']);
    const wantOutput = normItemName(p['wantOutput']);
    const choice =
      typeof p['choice'] === 'number' && Number.isInteger(p['choice']) && p['choice'] >= 0
        ? p['choice']
        : null;
    const patternIndex =
      typeof p['patternIndex'] === 'number' && Number.isInteger(p['patternIndex']) && p['patternIndex'] >= 0
        ? p['patternIndex']
        : choice ?? 1;
    const reqCount =
      typeof p['count'] === 'number' && Number.isFinite(p['count']) && p['count'] > 0
        ? Math.min(64, Math.max(1, Math.floor(p['count'])))
        : 1;
    const takeAll = p['takeAll'] === true;

    const budgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(ctx.remainingMs, 10_000) : 10_000;

    const mutexRes = await withBotWindowMutex<Json>(
      bot,
      budgetMs,
      ctx,
      { busyReason: 'window_busy', expectsTableWindow: false },
      async () => {
        try {
          await faceBlock(bot, intPos);
        } catch {
          /* ignore look errors on mocks */
        }

        let win: McWindowLike | null = null;
        try {
          if (station === 'enchanting_table' && typeof bot.openEnchantmentTable === 'function') {
            const openRes = await runWithTimeoutAndAbort(
              () => bot.openEnchantmentTable!(blk),
              Math.min(4_000, budgetMs),
              ctx,
            );
            if (!openRes.ok) {
              return { ok: false, outcome: openRes.kind === 'interrupted' ? 'interrupted' : openRes.kind === 'timeout' ? 'timeout' : 'failure', reason: openRes.reason };
            }
            win = openRes.value;
          } else if (typeof bot.openBlock === 'function') {
            const openRes = await runWithTimeoutAndAbort(
              () => bot.openBlock!(blk),
              Math.min(4_000, budgetMs),
              ctx,
            );
            if (!openRes.ok) {
              return { ok: false, outcome: openRes.kind === 'interrupted' ? 'interrupted' : openRes.kind === 'timeout' ? 'timeout' : 'failure', reason: openRes.reason };
            }
            win = openRes.value;
          } else {
            return { ok: false, outcome: 'failure', reason: 'open_block_unavailable' };
          }

          if (!ctx.checkAlive().ok) return { ok: false, outcome: 'interrupted', reason: 'interrupted' };

          // -----------------------------------------------------------------
          // A. 制图台 (cartography_table): 0=地图, 1=纸/空地图/玻璃板, 2=产出
          // -----------------------------------------------------------------
          if (station === 'cartography_table') {
            const { bagStart, bagEnd } = getBagRange(win, 3);
            const mapItem = itemName || 'filled_map';
            const mode =
              rawMode === 'expand' || rawMode === 'clone' || rawMode === 'lock'
                ? rawMode
                : secondItem === 'map'
                  ? 'clone'
                  : secondItem === 'glass_pane'
                    ? 'lock'
                    : 'expand';
            const matItem = secondItem || (mode === 'clone' ? 'map' : mode === 'lock' ? 'glass_pane' : 'paper');
            const src0 = findItemSlotInRange(win, bagStart, bagEnd, (it) => normalizeMcBlockName(it.name) === mapItem);
            if (src0 < 0) return { ok: false, outcome: 'failure', reason: 'item_not_in_inventory' };
            const src1 = findItemSlotInRange(win, bagStart, bagEnd, (it) => normalizeMcBlockName(it.name) === matItem, new Set([src0]));
            if (src1 < 0) return { ok: false, outcome: 'failure', reason: 'second_item_not_in_inventory' };

            await moveSlotToSlot(bot, win, src0, 0, ctx, true);
            await moveSlotToSlot(bot, win, src1, 1, ctx, true);
            const outItem = await waitForSlotUpdate(win, 2, 800, ctx);
            if (!outItem || itemCount(outItem) <= 0) {
              await returnSlotsToInventory(bot, win, [0, 1], bagStart, bagEnd, ctx);
              return { ok: false, outcome: 'failure', reason: 'cartography_output_empty' };
            }
            const dst = findEmptySlotInRange(win, bagStart, bagEnd);
            if (dst < 0) {
              await returnSlotsToInventory(bot, win, [0, 1], bagStart, bagEnd, ctx);
              return { ok: false, outcome: 'failure', reason: 'inventory_full' };
            }
            const resultName = normalizeMcBlockName(outItem.name) || 'filled_map';
            const resultCount = Math.max(1, itemCount(outItem));
            await clickWindowSafe(bot, 2, 0, 0, ctx);
            await clickWindowSafe(bot, dst, 0, 0, ctx);
            await returnSlotsToInventory(bot, win, [0, 1], bagStart, bagEnd, ctx);
            return {
              ok: true,
              data: {
                station,
                mode,
                position: jsonPos(intPos),
                itemName: mapItem,
                secondItem: matItem,
                resultItem: resultName,
                count: resultCount,
              },
            };
          }

          // -----------------------------------------------------------------
          // B. 附魔台 (enchanting_table): 0=目标物品, 1=青金石, 按钮=0|1|2
          // -----------------------------------------------------------------
          if (station === 'enchanting_table') {
            const table = win as McEnchantmentTableWindowLike;
            const { bagStart, bagEnd } = getBagRange(win, 2);
            const mode = rawMode === 'inspect' ? 'inspect' : 'enchant';
            if (itemName === '') return { ok: false, outcome: 'failure', reason: 'missing_item_name' };

            const targetSlot = findItemSlotInRange(win, bagStart, bagEnd, (it) => normalizeMcBlockName(it.name) === itemName);
            if (targetSlot < 0) return { ok: false, outcome: 'failure', reason: 'item_not_in_inventory' };
            const targetInvItem = win.slots?.[targetSlot] ?? null;

            const propLevels: number[] = [-1, -1, -1];
            const propClueIds: number[] = [-1, -1, -1];
            const propClueLvls: number[] = [-1, -1, -1];
            let onProg: ((...args: unknown[]) => void) | null = null;
            if (!Array.isArray(table.enchantments) && bot._client && typeof bot._client.on === 'function') {
              onProg = (...args: unknown[]) => {
                const pkt = args[0] as { windowId?: number; property?: number; value?: number } | undefined;
                if (!pkt || pkt.windowId !== win!.id || typeof pkt.property !== 'number' || typeof pkt.value !== 'number') return;
                if (pkt.property >= 0 && pkt.property <= 2) propLevels[pkt.property] = pkt.value;
                else if (pkt.property >= 4 && pkt.property <= 6) propClueIds[pkt.property - 4] = pkt.value;
                else if (pkt.property >= 7 && pkt.property <= 9) propClueLvls[pkt.property - 7] = pkt.value;
              };
              bot._client.on('craft_progress_bar', onProg);
            }

            const takeTargetBack = async (): Promise<void> => {
              if (typeof table.takeTargetItem === 'function') {
                await runWithTimeoutAndAbort(() => table.takeTargetItem!(), 1_500, ctx).catch(() => {});
              } else {
                await returnSlotsToInventory(bot, win!, [0], bagStart, bagEnd, ctx);
              }
            };

            try {
              if (typeof table.putTargetItem === 'function' && targetInvItem) {
                const putRes = await runWithTimeoutAndAbort(() => table.putTargetItem!(targetInvItem), 2_000, ctx);
                if (!putRes.ok) return { ok: false, outcome: 'failure', reason: putRes.reason };
              } else {
                await moveSlotToSlot(bot, win, targetSlot, 0, ctx, true);
              }

              const readyDeadline = Date.now() + 1_200;
              while (Date.now() < readyDeadline) {
                if (!ctx.checkAlive().ok) {
                  await takeTargetBack();
                  return { ok: false, outcome: 'interrupted', reason: 'interrupted' };
                }
                const tableReady =
                  table.ready === true ||
                  (Array.isArray(table.enchantments) && table.enchantments.some((e) => (e?.level ?? 0) > 0)) ||
                  propLevels.some((lv) => lv > 0);
                if (tableReady) break;
                await waitAbortable(50, ctx.signal);
              }

              const currentLevel =
                typeof bot.experience?.level === 'number' && Number.isFinite(bot.experience.level)
                  ? Math.floor(bot.experience.level)
                  : 0;
              const isCreative = bot.game?.gameMode === 'creative';
              const lapisCount = countInventoryByName(bot, 'lapis_lazuli');

              const options = [0, 1, 2].map((idx) => {
                const e = table.enchantments?.[idx];
                const reqLvl = typeof e?.level === 'number' ? e.level : propLevels[idx] ?? -1;
                const clueId = e?.expected?.enchant ?? propClueIds[idx];
                const clueLvl = e?.expected?.level ?? propClueLvls[idx];
                return {
                  index: idx,
                  requiredLevel: reqLvl,
                  clueEnchant: readEnchantClueName(bot, clueId),
                  clueLevel: typeof clueLvl === 'number' && clueLvl > 0 ? clueLvl : null,
                  affordable: reqLvl > 0 && (isCreative || (currentLevel >= reqLvl && lapisCount >= idx + 1)),
                };
              });

              if (mode === 'inspect') {
                await takeTargetBack();
                return {
                  ok: true,
                  data: {
                    station,
                    mode: 'inspect',
                    position: jsonPos(intPos),
                    itemName,
                    currentLevel,
                    lapisCount,
                    options,
                  },
                };
              }

              let picked = choice !== null && choice >= 0 && choice <= 2 ? choice : -1;
              if (picked < 0) {
                const affordableOpts = options.filter((o) => o.affordable);
                picked = affordableOpts.length > 0 ? affordableOpts[affordableOpts.length - 1]!.index : 0;
              }
              const opt = options[picked]!;
              if (opt.requiredLevel <= 0) {
                await takeTargetBack();
                return { ok: false, outcome: 'failure', reason: 'enchanting_slot_unavailable' };
              }
              if (!isCreative && currentLevel < opt.requiredLevel) {
                await takeTargetBack();
                return { ok: false, outcome: 'failure', reason: 'insufficient_xp' };
              }
              if (!isCreative && lapisCount < picked + 1) {
                await takeTargetBack();
                return { ok: false, outcome: 'failure', reason: 'insufficient_lapis' };
              }

              if (!isCreative) {
                const lapisSlot = findItemSlotInRange(win, bagStart, bagEnd, (it) => normalizeMcBlockName(it.name) === 'lapis_lazuli' && itemCount(it) >= picked + 1);
                if (lapisSlot < 0) {
                  await takeTargetBack();
                  return { ok: false, outcome: 'failure', reason: 'insufficient_lapis' };
                }
                const lapisItem = win.slots?.[lapisSlot] ?? null;
                if (typeof table.putLapis === 'function' && lapisItem) {
                  const lpRes = await runWithTimeoutAndAbort(() => table.putLapis!(lapisItem), 2_000, ctx);
                  if (!lpRes.ok) {
                    await takeTargetBack();
                    return { ok: false, outcome: 'failure', reason: lpRes.reason };
                  }
                } else {
                  await moveSlotToSlot(bot, win, lapisSlot, 1, ctx, false);
                }
              }

              if (typeof table.enchant === 'function') {
                const enchRes = await runWithTimeoutAndAbort(() => table.enchant!(picked), 2_500, ctx);
                if (!enchRes.ok) {
                  await takeTargetBack();
                  await returnSlotsToInventory(bot, win, [1], bagStart, bagEnd, ctx);
                  return { ok: false, outcome: 'failure', reason: enchRes.reason };
                }
              } else {
                bot._client?.write?.('enchant_item', { windowId: win.id ?? 1, enchantment: picked });
                await waitForSlotUpdate(win, 0, 800, ctx, (it) => it !== null);
              }

              const resultItemView = win.slots?.[0] ?? null;
              const enchantsOut = Array.isArray(resultItemView?.enchants) ? (resultItemView.enchants as Json) : [];
              await takeTargetBack();
              await returnSlotsToInventory(bot, win, [1], bagStart, bagEnd, ctx);

              return {
                ok: true,
                data: {
                  station,
                  mode: 'enchant',
                  position: jsonPos(intPos),
                  itemName,
                  choice: picked,
                  requiredLevel: opt.requiredLevel,
                  enchants: enchantsOut,
                },
              };
            } finally {
              if (onProg && bot._client) {
                if (typeof bot._client.off === 'function') bot._client.off('craft_progress_bar', onProg);
                else if (typeof bot._client.removeListener === 'function') bot._client.removeListener('craft_progress_bar', onProg);
              }
            }
          }

          // -----------------------------------------------------------------
          // C. 砂轮 (grindstone): 0=物品1, 1=物品2(修复可选), 2=产出
          // -----------------------------------------------------------------
          if (station === 'grindstone') {
            const { bagStart, bagEnd } = getBagRange(win, 3);
            const mode = rawMode === 'repair' ? 'repair' : 'disenchant';
            if (itemName === '') return { ok: false, outcome: 'failure', reason: 'missing_item_name' };
            const src0 = findItemSlotInRange(win, bagStart, bagEnd, (it) => normalizeMcBlockName(it.name) === itemName);
            if (src0 < 0) return { ok: false, outcome: 'failure', reason: 'item_not_in_inventory' };
            await moveSlotToSlot(bot, win, src0, 0, ctx, true);

            const sec = mode === 'repair' ? (secondItem || itemName) : '';
            if (sec !== '') {
              const src1 = findItemSlotInRange(win, bagStart, bagEnd, (it) => normalizeMcBlockName(it.name) === sec, new Set([src0]));
              if (src1 < 0) {
                await returnSlotsToInventory(bot, win, [0], bagStart, bagEnd, ctx);
                return { ok: false, outcome: 'failure', reason: 'second_item_not_in_inventory' };
              }
              await moveSlotToSlot(bot, win, src1, 1, ctx, true);
            }

            const outItem = await waitForSlotUpdate(win, 2, 800, ctx);
            if (!outItem || itemCount(outItem) <= 0) {
              await returnSlotsToInventory(bot, win, [0, 1], bagStart, bagEnd, ctx);
              return { ok: false, outcome: 'failure', reason: 'grindstone_output_empty' };
            }
            const dst = findEmptySlotInRange(win, bagStart, bagEnd);
            if (dst < 0) {
              await returnSlotsToInventory(bot, win, [0, 1], bagStart, bagEnd, ctx);
              return { ok: false, outcome: 'failure', reason: 'inventory_full' };
            }
            const resultName = normalizeMcBlockName(outItem.name) || itemName;
            await clickWindowSafe(bot, 2, 0, 0, ctx);
            await clickWindowSafe(bot, dst, 0, 0, ctx);
            await returnSlotsToInventory(bot, win, [0, 1], bagStart, bagEnd, ctx);
            return {
              ok: true,
              data: {
                station,
                mode,
                position: jsonPos(intPos),
                itemName,
                ...(sec !== '' ? { secondItem: sec } : {}),
                resultItem: resultName,
              },
            };
          }

          // -----------------------------------------------------------------
          // D. 酿造台 (brewing_stand): 0,1,2=药水瓶, 3=原料, 4=烈焰粉燃料
          // -----------------------------------------------------------------
          if (station === 'brewing_stand') {
            const { bagStart, bagEnd } = getBagRange(win, 5);
            const mode = rawMode === 'load' || rawMode === 'take' ? rawMode : 'inspect';
            const snap = () => ({
              bottles: [summarizeItemSlot(win!.slots?.[0]), summarizeItemSlot(win!.slots?.[1]), summarizeItemSlot(win!.slots?.[2])],
              ingredient: summarizeItemSlot(win!.slots?.[3]),
              fuel: summarizeItemSlot(win!.slots?.[4]),
            });

            if (mode === 'inspect') {
              return {
                ok: true,
                data: { station, mode: 'inspect', position: jsonPos(intPos), ...snap() },
              };
            }

            if (mode === 'load') {
              let loadedBottles = 0;
              let loadedIngredient = false;
              let loadedFuel = false;

              // Fuel (slot 4)
              const wantFuel = thirdItem || 'blaze_powder';
              if ((!win.slots?.[4] || itemCount(win.slots[4]) <= 0) && wantFuel === 'blaze_powder') {
                const fuelSrc = findItemSlotInRange(win, bagStart, bagEnd, (it) => normalizeMcBlockName(it.name) === 'blaze_powder');
                if (fuelSrc >= 0) {
                  await moveSlotToSlot(bot, win, fuelSrc, 4, ctx, false);
                  loadedFuel = true;
                }
              }

              // Bottles (slots 0,1,2)
              if (itemName !== '') {
                const maxBottles = Math.min(3, reqCount);
                for (let bSlot = 0; bSlot <= 2 && loadedBottles < maxBottles; bSlot += 1) {
                  if (win.slots?.[bSlot] && itemCount(win.slots[bSlot]) > 0) continue;
                  const bSrc = findItemSlotInRange(win, bagStart, bagEnd, (it) => normalizeMcBlockName(it.name) === itemName);
                  if (bSrc < 0) break;
                  await moveSlotToSlot(bot, win, bSrc, bSlot, ctx, true);
                  loadedBottles += 1;
                }
              }

              // Ingredient (slot 3)
              if (secondItem !== '' && (!win.slots?.[3] || itemCount(win.slots[3]) <= 0)) {
                const ingSrc = findItemSlotInRange(win, bagStart, bagEnd, (it) => normalizeMcBlockName(it.name) === secondItem);
                if (ingSrc >= 0) {
                  await moveSlotToSlot(bot, win, ingSrc, 3, ctx, true);
                  loadedIngredient = true;
                }
              }

              return {
                ok: true,
                data: {
                  station,
                  mode: 'load',
                  position: jsonPos(intPos),
                  loadedBottles,
                  loadedIngredient,
                  loadedFuel,
                  snapshot: snap(),
                },
              };
            }

            // mode === 'take'
            const taken: Json[] = [];
            const takeSlots = takeAll ? [0, 1, 2, 3] : [0, 1, 2];
            for (const s of takeSlots) {
              const it = win.slots?.[s] ?? null;
              if (!it || itemCount(it) <= 0) continue;
              const empty = findEmptySlotInRange(win, bagStart, bagEnd);
              if (empty < 0) break;
              const entry = { slot: s, name: normalizeMcBlockName(it.name), count: itemCount(it) };
              await moveSlotToSlot(bot, win, s, empty, ctx, false);
              taken.push(entry);
            }
            return {
              ok: true,
              data: {
                station,
                mode: 'take',
                position: jsonPos(intPos),
                taken,
                remaining: snap(),
              },
            };
          }

          // -----------------------------------------------------------------
          // E. 切石机 (stonecutter): 0=输入, 1=产出, enchant_item 选配方索引
          // -----------------------------------------------------------------
          if (station === 'stonecutter') {
            const { bagStart, bagEnd } = getBagRange(win, 2);
            if (itemName === '') return { ok: false, outcome: 'failure', reason: 'missing_item_name' };
            if (wantOutput === '' && choice === null) {
              return { ok: false, outcome: 'failure', reason: 'missing_target_output' };
            }
            const src0 = findItemSlotInRange(win, bagStart, bagEnd, (it) => normalizeMcBlockName(it.name) === itemName);
            if (src0 < 0) return { ok: false, outcome: 'failure', reason: 'item_not_in_inventory' };
            await moveSlotToSlot(bot, win, src0, 0, ctx, false);

            let pickedIdx: number | null = null;
            let matchedItem: McInventoryItemView | null = null;
            if (choice !== null) {
              bot._client?.write?.('enchant_item', { windowId: win.id ?? 1, enchantment: choice });
              const out = await waitForSlotUpdate(win, 1, 300, ctx);
              if (out && itemCount(out) > 0) {
                pickedIdx = choice;
                matchedItem = out;
              }
            } else {
              for (let idx = 0; idx < 24; idx += 1) {
                if (!ctx.checkAlive().ok) {
                  await returnSlotsToInventory(bot, win, [0], bagStart, bagEnd, ctx);
                  return { ok: false, outcome: 'interrupted', reason: 'interrupted' };
                }
                bot._client?.write?.('enchant_item', { windowId: win.id ?? 1, enchantment: idx });
                const out = await waitForSlotUpdate(win, 1, 120, ctx, (it) => it !== null && normalizeMcBlockName(it.name) === wantOutput);
                if (out && normalizeMcBlockName(out.name) === wantOutput) {
                  pickedIdx = idx;
                  matchedItem = out;
                  break;
                }
              }
            }

            if (pickedIdx === null || !matchedItem) {
              await returnSlotsToInventory(bot, win, [0], bagStart, bagEnd, ctx);
              return { ok: false, outcome: 'failure', reason: 'stonecutter_recipe_not_found' };
            }

            const resultName = normalizeMcBlockName(matchedItem.name);
            let totalTaken = 0;
            for (let k = 0; k < reqCount; k += 1) {
              if (!win.slots?.[0] || itemCount(win.slots[0]) <= 0) break;
              let curOut = win.slots?.[1] ?? null;
              if (!curOut || itemCount(curOut) <= 0) {
                bot._client?.write?.('enchant_item', { windowId: win.id ?? 1, enchantment: pickedIdx });
                curOut = await waitForSlotUpdate(win, 1, 200, ctx);
                if (!curOut || itemCount(curOut) <= 0) break;
              }
              const dst = findEmptySlotInRange(win, bagStart, bagEnd);
              if (dst < 0) break;
              const perCut = Math.max(1, itemCount(curOut));
              await clickWindowSafe(bot, 1, 0, 0, ctx);
              await clickWindowSafe(bot, dst, 0, 0, ctx);
              totalTaken += perCut;
            }
            await returnSlotsToInventory(bot, win, [0], bagStart, bagEnd, ctx);

            if (totalTaken === 0) {
              return { ok: false, outcome: 'failure', reason: 'inventory_full' };
            }
            return {
              ok: true,
              data: {
                station,
                mode: 'cut',
                position: jsonPos(intPos),
                itemName,
                resultItem: resultName,
                count: totalTaken,
                recipeIndex: pickedIdx,
              },
            };
          }

          // -----------------------------------------------------------------
          // F. 锻造台 (smithing_table, 1.21.1 四槽): 0=模板, 1=装备, 2=材料, 3=产出
          // -----------------------------------------------------------------
          if (station === 'smithing_table') {
            const { bagStart, bagEnd } = getBagRange(win, 4);
            const mode = rawMode === 'trim' ? 'trim' : 'upgrade';
            const tplName = thirdItem || (mode === 'upgrade' ? 'netherite_upgrade_smithing_template' : '');
            const baseName = itemName;
            const matName = secondItem || (mode === 'upgrade' ? 'netherite_ingot' : '');
            if (tplName === '' || baseName === '' || matName === '') {
              return { ok: false, outcome: 'failure', reason: 'missing_smithing_inputs' };
            }
            const used = new Set<number>();
            const src0 = findItemSlotInRange(win, bagStart, bagEnd, (it) => normalizeMcBlockName(it.name) === tplName, used);
            if (src0 < 0) return { ok: false, outcome: 'failure', reason: 'template_not_in_inventory' };
            used.add(src0);
            const src1 = findItemSlotInRange(win, bagStart, bagEnd, (it) => normalizeMcBlockName(it.name) === baseName, used);
            if (src1 < 0) return { ok: false, outcome: 'failure', reason: 'item_not_in_inventory' };
            used.add(src1);
            const src2 = findItemSlotInRange(win, bagStart, bagEnd, (it) => normalizeMcBlockName(it.name) === matName, used);
            if (src2 < 0) return { ok: false, outcome: 'failure', reason: 'material_not_in_inventory' };

            await moveSlotToSlot(bot, win, src0, 0, ctx, true);
            await moveSlotToSlot(bot, win, src1, 1, ctx, true);
            await moveSlotToSlot(bot, win, src2, 2, ctx, true);

            const outItem = await waitForSlotUpdate(win, 3, 800, ctx);
            if (!outItem || itemCount(outItem) <= 0) {
              await returnSlotsToInventory(bot, win, [0, 1, 2], bagStart, bagEnd, ctx);
              return { ok: false, outcome: 'failure', reason: 'smithing_output_empty' };
            }
            const dst = findEmptySlotInRange(win, bagStart, bagEnd);
            if (dst < 0) {
              await returnSlotsToInventory(bot, win, [0, 1, 2], bagStart, bagEnd, ctx);
              return { ok: false, outcome: 'failure', reason: 'inventory_full' };
            }
            const resultName = normalizeMcBlockName(outItem.name) || baseName;
            await clickWindowSafe(bot, 3, 0, 0, ctx);
            await clickWindowSafe(bot, dst, 0, 0, ctx);
            await returnSlotsToInventory(bot, win, [0, 1, 2], bagStart, bagEnd, ctx);
            return {
              ok: true,
              data: {
                station,
                mode,
                position: jsonPos(intPos),
                template: tplName,
                baseItem: baseName,
                material: matName,
                resultItem: resultName,
              },
            };
          }

          // -----------------------------------------------------------------
          // G. 织布机 (loom): 0=旗帜, 1=染料, 2=图案(可选), 3=产出, enchant_item 选图案
          // -----------------------------------------------------------------
          const { bagStart, bagEnd } = getBagRange(win, 4);
          if (itemName === '' || secondItem === '') {
            return { ok: false, outcome: 'failure', reason: 'missing_loom_inputs' };
          }
          const used = new Set<number>();
          const src0 = findItemSlotInRange(win, bagStart, bagEnd, (it) => normalizeMcBlockName(it.name) === itemName, used);
          if (src0 < 0) return { ok: false, outcome: 'failure', reason: 'item_not_in_inventory' };
          used.add(src0);
          const src1 = findItemSlotInRange(win, bagStart, bagEnd, (it) => normalizeMcBlockName(it.name) === secondItem, used);
          if (src1 < 0) return { ok: false, outcome: 'failure', reason: 'dye_not_in_inventory' };
          used.add(src1);

          await moveSlotToSlot(bot, win, src0, 0, ctx, true);
          await moveSlotToSlot(bot, win, src1, 1, ctx, true);
          if (thirdItem !== '') {
            const src2 = findItemSlotInRange(win, bagStart, bagEnd, (it) => normalizeMcBlockName(it.name) === thirdItem, used);
            if (src2 >= 0) await moveSlotToSlot(bot, win, src2, 2, ctx, true);
          }

          bot._client?.write?.('enchant_item', { windowId: win.id ?? 1, enchantment: patternIndex });
          const outItem = await waitForSlotUpdate(win, 3, 800, ctx);
          if (!outItem || itemCount(outItem) <= 0) {
            await returnSlotsToInventory(bot, win, [0, 1, 2], bagStart, bagEnd, ctx);
            return { ok: false, outcome: 'failure', reason: 'loom_output_empty' };
          }
          const dst = findEmptySlotInRange(win, bagStart, bagEnd);
          if (dst < 0) {
            await returnSlotsToInventory(bot, win, [0, 1, 2], bagStart, bagEnd, ctx);
            return { ok: false, outcome: 'failure', reason: 'inventory_full' };
          }
          const resultName = normalizeMcBlockName(outItem.name) || itemName;
          await clickWindowSafe(bot, 3, 0, 0, ctx);
          await clickWindowSafe(bot, dst, 0, 0, ctx);
          await returnSlotsToInventory(bot, win, [0, 1, 2], bagStart, bagEnd, ctx);
          return {
            ok: true,
            data: {
              station: 'loom',
              mode: 'pattern',
              position: jsonPos(intPos),
              banner: itemName,
              dye: secondItem,
              patternIndex,
              resultItem: resultName,
            },
          };
        } finally {
          if (win !== null) {
            if (hasSyncWindowSupport(bot) && ctx.checkAlive().ok) {
              await syncWindowBounded(bot, win, 300).catch(() => {});
            }
            await safeCloseWindowQuietly(bot, win);
          }
        }
      },
    );

    if (!mutexRes.ok) {
      return mutexRes.outcome === 'interrupted'
        ? interrupted(mutexRes.reason)
        : mutexRes.outcome === 'timeout'
          ? timedOut(mutexRes.reason)
          : failure(mutexRes.reason);
    }
    return success(mutexRes.data);
  };
}

// =========================================================================
// 3. 书籍与讲台读写原语：writeBook
// =========================================================================

function sanitizeBookPages(rawPages: unknown): string[] {
  let list: string[] = [];
  if (typeof rawPages === 'string') {
    list = rawPages.split(/\n---\n/);
  } else if (Array.isArray(rawPages)) {
    list = rawPages.filter((x): x is string => typeof x === 'string');
  }
  const out: string[] = [];
  for (const raw of list) {
    const cleaned = raw.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').slice(0, 1024);
    out.push(cleaned);
    if (out.length >= 100) break;
  }
  return out;
}

export function writeBook(
  bot: McBotLike,
  opts?: WorkstationGuardOptions,
): (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult> {
  return async (input, ctx) => {
    const alive = ctx.checkAlive();
    if (!alive.ok) return invalidated(alive.reason);

    const p = input !== null && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, Json>)
      : {};
    const mode = p['mode'] === 'sign' ? 'sign' : p['mode'] === 'read' ? 'read' : 'write';
    const wantTitle = typeof p['title'] === 'string' ? p['title'].trim() : '';

    // ---------------------------------------------------------------------
    // mode === 'read'
    // ---------------------------------------------------------------------
    if (mode === 'read') {
      const pos = p['position'] !== undefined && p['position'] !== null ? parseBlockPos(p['position'] as Json) : null;
      if (pos !== null) {
        const intPos = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
        if (opts?.checkWithinRadius) {
          const rGuard = opts.checkWithinRadius(intPos);
          if (!rGuard.ok) {
            return failure(rGuard.reason ?? 'out_of_autonomy_radius', { detail: rGuard.detail ?? '超出活动半径' });
          }
        }
        const selfPos = bot.entity?.position ?? null;
        if (selfPos !== null) {
          const center = { x: intPos.x + 0.5, y: intPos.y + 0.5, z: intPos.z + 0.5 };
          if (distanceTo(selfPos, center) > MAX_WORKSTATION_DISTANCE) {
            return failure('block_too_far', { position: jsonPos(intPos) });
          }
        }
        const blk = bot.blockAt(toVec3(bot, intPos));
        if (blk === null) return failure('block_not_loaded', { position: jsonPos(intPos) });
        if (normalizeMcBlockName(blk.name) !== 'lectern') {
          return failure('not_a_lectern', { actual: normalizeMcBlockName(blk.name), position: jsonPos(intPos) });
        }
        if (typeof bot.openBlock !== 'function') {
          return failure('open_block_unavailable');
        }
        const budgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(ctx.remainingMs, 6_000) : 6_000;
        const mRes = await withBotWindowMutex<Json>(
          bot,
          budgetMs,
          ctx,
          { busyReason: 'window_busy', expectsTableWindow: false },
          async () => {
            let win: McWindowLike | null = null;
            try {
              const openRes = await runWithTimeoutAndAbort(() => bot.openBlock!(blk), Math.min(4_000, budgetMs), ctx);
              if (!openRes.ok) {
                return { ok: false, outcome: openRes.kind === 'interrupted' ? 'interrupted' : openRes.kind === 'timeout' ? 'timeout' : 'failure', reason: openRes.reason };
              }
              win = openRes.value;
              const book = win.slots?.[0] ?? null;
              if (!book || itemCount(book) <= 0) {
                return { ok: false, outcome: 'failure', reason: 'lectern_empty' };
              }
              const parsed = readBookContent(book);
              return {
                ok: true,
                data: {
                  mode: 'read',
                  source: 'lectern',
                  position: jsonPos(intPos),
                  itemName: parsed.itemName,
                  title: parsed.title,
                  author: parsed.author,
                  pages: parsed.pages,
                  pageCount: parsed.pages.length,
                },
              };
            } finally {
              if (win !== null) await safeCloseWindowQuietly(bot, win);
            }
          },
        );
        if (!mRes.ok) {
          return mRes.outcome === 'interrupted'
            ? interrupted(mRes.reason)
            : mRes.outcome === 'timeout'
              ? timedOut(mRes.reason)
              : failure(mRes.reason);
        }
        return success(mRes.data);
      }

      // Read from inventory
      const invItems = typeof bot.inventory?.items === 'function' ? bot.inventory.items() : [];
      const candidates: McInventoryItemView[] = [];
      if (bot.heldItem && (normalizeMcBlockName(bot.heldItem.name) === 'written_book' || normalizeMcBlockName(bot.heldItem.name) === 'writable_book')) {
        candidates.push(bot.heldItem as McInventoryItemView);
      }
      for (const it of invItems) {
        if (!it) continue;
        const n = normalizeMcBlockName(it.name);
        if (n === 'written_book' || n === 'writable_book') candidates.push(it);
      }
      if (candidates.length === 0) {
        return failure('book_not_in_inventory', { detail: '背包中没有可阅读的成书或书与笔' });
      }
      let picked = candidates[0]!;
      let parsed = readBookContent(picked);
      if (wantTitle !== '') {
        const lower = wantTitle.toLowerCase();
        for (const c of candidates) {
          const info = readBookContent(c);
          if ((info.title ?? '').toLowerCase().includes(lower)) {
            picked = c;
            parsed = info;
            break;
          }
        }
      } else {
        // 优先选择成书（written_book）或已有正文的书，避免被前面的空白书与笔遮蔽
        const scored = candidates.map((c) => {
          const info = readBookContent(c);
          const score =
            (info.itemName === 'written_book' ? 10 : 0) +
            (info.title !== null ? 5 : 0) +
            (info.pages.length > 0 ? 3 : 0);
          return { c, info, score };
        });
        scored.sort((a, b) => b.score - a.score);
        if (scored[0]) {
          picked = scored[0].c;
          parsed = scored[0].info;
        }
      }
      return success({
        mode: 'read',
        source: 'inventory',
        itemName: parsed.itemName || normalizeMcBlockName(picked.name),
        title: parsed.title,
        author: parsed.author,
        pages: parsed.pages,
        pageCount: parsed.pages.length,
      });
    }

    // ---------------------------------------------------------------------
    // mode === 'write' | 'sign'
    // ---------------------------------------------------------------------
    const pages = sanitizeBookPages(p['pages'] ?? p['text']);
    if (pages.length === 0) {
      return failure('invalid_book_pages', { detail: '必须提供至少一页书籍正文（pages 或 text）' });
    }
    const cleanTitle = wantTitle.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 32);
    if (mode === 'sign' && cleanTitle === '') {
      return failure('invalid_book_title', { detail: '签署成书（mode: "sign"）必须提供标题 title' });
    }
    const author =
      typeof p['author'] === 'string' && p['author'].trim() !== ''
        ? p['author'].trim().slice(0, 32)
        : typeof bot.username === 'string' && bot.username.trim() !== ''
          ? bot.username.trim()
          : 'Player';

    // 定位 writable_book 在完整背包中的槽位索引（0..44，mineflayer book.js 要求完整槽位号）
    let bookSlot = -1;
    const invSlots = bot.inventory?.slots;
    if (Array.isArray(invSlots)) {
      for (let i = 0; i <= 44 && i < invSlots.length; i += 1) {
        const it = invSlots[i];
        if (it && normalizeMcBlockName(it.name) === 'writable_book' && itemCount(it) > 0) {
          bookSlot = i;
          break;
        }
      }
    }
    if (bookSlot < 0) {
      const invItems = typeof bot.inventory?.items === 'function' ? bot.inventory.items() : [];
      const found = invItems.find((it) => it && normalizeMcBlockName(it.name) === 'writable_book' && itemCount(it) > 0);
      if (found && typeof found.slot === 'number' && found.slot >= 0 && found.slot <= 44) {
        bookSlot = Math.floor(found.slot);
      }
    }
    if (bookSlot < 0) {
      return failure('writable_book_not_in_inventory', { detail: '背包中没有找到书与笔（writable_book）' });
    }

    const budgetMs = Number.isFinite(ctx.remainingMs) ? Math.min(ctx.remainingMs, 8_000) : 8_000;
    const mRes = await withBotWindowMutex<Json>(
      bot,
      budgetMs,
      ctx,
      { busyReason: 'window_busy', expectsTableWindow: false },
      async () => {
        if (mode === 'write' && typeof bot.writeBook === 'function') {
          const wRes = await runWithTimeoutAndAbort(() => bot.writeBook!(bookSlot, pages), Math.min(6_000, budgetMs), ctx);
          if (!wRes.ok) {
            return { ok: false, outcome: wRes.kind === 'interrupted' ? 'interrupted' : wRes.kind === 'timeout' ? 'timeout' : 'failure', reason: wRes.reason };
          }
        } else if (mode === 'sign' && typeof bot.signBook === 'function') {
          const sRes = await runWithTimeoutAndAbort(
            () => bot.signBook!(bookSlot, pages, author, cleanTitle),
            Math.min(6_000, budgetMs),
            ctx,
          );
          if (!sRes.ok) {
            return { ok: false, outcome: sRes.kind === 'interrupted' ? 'interrupted' : sRes.kind === 'timeout' ? 'timeout' : 'failure', reason: sRes.reason };
          }
        } else if (bot._client && typeof bot._client.write === 'function') {
          const eqRes = await equipItem(bot)({ itemName: 'writable_book', destination: 'hand' }, ctx);
          if (eqRes.outcome !== 'success') {
            return { ok: false, outcome: eqRes.outcome === 'interrupted' ? 'interrupted' : 'failure', reason: eqRes.reason ?? 'equip_failed' };
          }
          const handSlot = typeof bot.quickBarSlot === 'number' && Number.isFinite(bot.quickBarSlot)
            ? Math.max(0, Math.min(8, Math.floor(bot.quickBarSlot)))
            : 0;
          bot._client.write('edit_book', {
            hand: handSlot,
            pages,
            title: mode === 'sign' ? cleanTitle : null,
          });
        } else {
          return { ok: false, outcome: 'failure', reason: 'book_api_unavailable' };
        }

        return {
          ok: true,
          data: {
            mode,
            slot: bookSlot,
            itemName: mode === 'sign' ? 'written_book' : 'writable_book',
            pageCount: pages.length,
            ...(mode === 'sign' ? { title: cleanTitle, author } : {}),
          },
        };
      },
    );

    if (!mRes.ok) {
      return mRes.outcome === 'interrupted'
        ? interrupted(mRes.reason)
        : mRes.outcome === 'timeout'
          ? timedOut(mRes.reason)
          : failure(mRes.reason);
    }
    return success(mRes.data);
  };
}
