/**
 * Issue 2 离线全链路回归测试（零外部 MC 服务器）：
 *   1. 真实 mineflayer@4.39.0 (`inventory` + `craft`) + `minecraft-data` 1.21.1 协议仿真：
 *      验证 `stateIdUsed=true` 缺省 `set_slot(winId, 0, EMPTY)` 时 2x2（spruce_planks、crafting_table）、
 *      3x3（wooden_pickaxe）与原木->木板->木棍->木镐全链路合成无 `craft_timeout` 卡死；
 *   2. 脏指针（selectedItem）与 2x2 残留格（slots[1..4]）战前回收（防 craft.js:136 AssertionError）；
 *   3. `gained === 0` 拒绝假成功（`craft_result_not_in_inventory`）、木料展开异常透传与单 Bot 串行互斥锁；
 *   4. `craft_item.js` Worker 保留 `place_utility` / 建工作台真实失败原因；
 *   5. `mc_run_behavior` / `mc_list_behaviors` 描述、Playbook 索引预算、Narrative 合成叙事，
 *      以及 `CharacterRuntime.renderWorldView()` 实时任务能力清单与 `{ ok: false }` 失败态诚实展示。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Vec3 } from 'vec3';
import { PLAY_PLAYBOOK_INDEX_MAX_CHARS, PLAY_PLAYBOOK_SECTION_MAX_CHARS } from '@wisp/play-api';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const distDir = join(rootDir, 'dist');
const importDist = (rel) => import(pathToFileURL(join(distDir, rel)).href);

const require = createRequire(import.meta.url);
const mfDir = dirname(require.resolve('mineflayer/package.json'));

// ---- 退出前空转治理（仅本测试进程，不影响任何断言）----
//
// mineflayer 的 `lib/promise_utils.js#once(emitter, event, timeout = 20000)` 每次调用都会
// `sleep(timeout)` 起一个 20s 计时器；该计时器**从不被显式 clearTimeout**（`.then` 里只在
// task 未完成时 `task.cancel()`，句柄本身仍保持 ref）。本套件的合成/窗口路径会反复打进
// `_syncWindow -> once()`，实测残留 250+ 个 20s 句柄，导致**全部断言跑完后进程仍空转近 20s**
// 才退出——这部分时间纯属白等，不参与任何判定。
//
// 处理方式：只把「调用栈来自 promise_utils.js 的内部 sleep」且时长为 20000ms 的句柄 unref。
// `unref()` 只改变「是否阻止进程退出」，**不会取消计时器** —— 只要进程内还有其它在途工作，
// 该 20s 超时仍会照常触发，语义完全不变。
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = function patchedSetTimeout(fn, ms, ...rest) {
  const handle = realSetTimeout(fn, ms, ...rest);
  if (ms === 20_000 && typeof handle === 'object' && handle !== null) {
    // 判据必须同时命中 `onceWithCleanup`，不能只认 `promise_utils.js` + `sleep`：
    // 同一个 `sleep()` 也被 `withTimeout()` 复用（promise_utils.js:109），栈里
    // 同样含那两个词。只按那两个词匹配会把 20000ms 的 withTimeout 一并 unref ——
    // 那是「超时该抛错」的守卫，unref 后一旦进程内还有其它在途工作，
    // 它就不再按预期阻止退出时机。实测两处栈帧互不包含（once 的栈有
    // onceWithCleanup 无 withTimeout，反之亦然），所以能精确区分。
    const stack = new Error().stack ?? '';
    if (stack.includes('promise_utils.js') && stack.includes('onceWithCleanup')) {
      handle.unref?.();
    }
  }
  return handle;
};

const mfRequire = createRequire(join(mfDir, 'package.json'));
const inventoryPlugin = mfRequire('./lib/plugins/inventory');
const simpleInventoryPlugin = mfRequire('./lib/plugins/simple_inventory');
const craftPlugin = mfRequire('./lib/plugins/craft');
const mcData = mfRequire('minecraft-data')('1.21.1');
const Item = mfRequire('prismarine-item')('1.21.1');

const { adaptMineflayerBot } = await importDist('primitives/mineflayer-adapter.js');
const { craftItem, CRAFT_STATE_KEY } = await importDist('primitives/craft.js');
const { McConnection } = await importDist('connection/bot-session.js');
const { McNarrativeTracker } = await importDist('perception/narrative.js');
const { McReflexChannels } = await importDist('reflex/channels.js');
const { PerEntityHaltBarrier } = await importDist('runtime/halt-barrier.js');
const { CharacterRuntime } = await importDist('runtime/character-runtime.js');
const { BehaviorScriptStore, WorkerScriptRunner } = await importDist('sandbox/index.js');
const { loadBuiltinBehaviors, BEHAVIOR_API_REFERENCE } = await importDist('builtin-behaviors/index.js');
const { createMcTools } = await importDist('tools.js');
const { MC_PLAYBOOK_PROVIDER } = await importDist('playbook.js');

let checks = 0;
let failures = 0;

process.on('unhandledRejection', (err) => {
  failures += 1;
  console.error('  UNHANDLED REJECTION:', err instanceof Error ? err.stack ?? err.message : String(err));
});

async function test(name, fn) {
  checks += 1;
  const t0 = Date.now();
  try {
    await fn();
    console.log(`  PASS ${name}  (${Date.now() - t0}ms)`);
  } catch (err) {
    failures += 1;
    console.error(
      `  FAIL ${name}  (${Date.now() - t0}ms):`,
      err instanceof Error ? err.stack ?? err.message : String(err),
    );
  }
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeSim1211CraftBot(initialBag, opts = {}) {
  const bot = new EventEmitter();
  bot.version = '1.21.1';
  bot.registry = mcData;
  bot.quickBarSlot = 0;
  bot.entity = { id: 1, position: new Vec3(0, 64, 0) };
  bot.game = { gameMode: 'survival' };
  bot.supportFeature = (f) => ({
    stateIdUsed: true,
    transactionPacketExists: false,
    doesntHaveOffHandSlot: false,
    blockPlaceHasInsideBlock: true,
    useItemWithOwnPacket: true,
  })[f] ?? false;
  bot.waitForTicks = async () => {};
  bot.lookAt = async () => {};
  bot.swingArm = () => {};
  bot.setControlState = () => {};

  const tableBlock = {
    name: 'crafting_table',
    diggable: true,
    boundingBox: 'block',
    position: new Vec3(2, 64, 0),
  };
  bot.blockAt = (pos) => {
    if (Math.floor(pos.x) === 2 && Math.floor(pos.y) === 64 && Math.floor(pos.z) === 0) {
      return tableBlock;
    }
    return { name: 'air', diggable: false, boundingBox: 'empty', position: pos };
  };

  let serverStateId = 1;
  let nextWinId = 1;
  let openWin = null;
  const playerSlots = new Array(46).fill(null);
  let slotIdx = 36;
  for (const [name, cnt] of Object.entries(initialBag)) {
    playerSlots[slotIdx++] = new Item(mcData.itemsByName[name].id, cnt, 0);
  }
  let serverCursor = opts.initialCursor
    ? new Item(mcData.itemsByName[opts.initialCursor.name].id, opts.initialCursor.count, 0)
    : null;
  if (opts.initialGridSlot1) {
    playerSlots[1] = new Item(
      mcData.itemsByName[opts.initialGridSlot1.name].id,
      opts.initialGridSlot1.count,
      0,
    );
  }

  const LOG = mcData.itemsByName.spruce_log.id;
  const PLANK = mcData.itemsByName.spruce_planks.id;
  const STICK = mcData.itemsByName.stick.id;
  const TABLE = mcData.itemsByName.crafting_table.id;
  const PICK = mcData.itemsByName.wooden_pickaxe.id;

  const evaluateGrid = (slots, is3x3) => {
    const w = is3x3 ? 3 : 2;
    const active = [];
    for (let i = 1; i <= w * w; i++) {
      if (slots[i]) active.push({ i, type: slots[i].type });
    }
    if (active.length === 1 && active[0].type === LOG) {
      return new Item(PLANK, 4, 0);
    }
    // 2x1 vertical sticks in 2x2 or 3x3
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < w - 1; y++) {
        const top = 1 + x + w * y;
        const botS = 1 + x + w * (y + 1);
        if (active.length === 2 && slots[top]?.type === PLANK && slots[botS]?.type === PLANK) {
          return new Item(STICK, 4, 0);
        }
      }
    }
    // 2x2 planks -> crafting_table
    if (!is3x3 && active.length === 4 && active.every((a) => a.type === PLANK)) {
      return new Item(TABLE, 1, 0);
    }
    if (is3x3) {
      for (let ox = 0; ox <= 1; ox++) {
        for (let oy = 0; oy <= 1; oy++) {
          const s1 = 1 + ox + 3 * oy;
          const s2 = 1 + ox + 1 + 3 * oy;
          const s3 = 1 + ox + 3 * (oy + 1);
          const s4 = 1 + ox + 1 + 3 * (oy + 1);
          if (
            active.length === 4 &&
            slots[s1]?.type === PLANK &&
            slots[s2]?.type === PLANK &&
            slots[s3]?.type === PLANK &&
            slots[s4]?.type === PLANK
          ) {
            return new Item(TABLE, 1, 0);
          }
        }
      }
      if (
        active.length === 5 &&
        slots[1]?.type === PLANK &&
        slots[2]?.type === PLANK &&
        slots[3]?.type === PLANK &&
        slots[5]?.type === STICK &&
        slots[8]?.type === STICK
      ) {
        return new Item(PICK, 1, 0);
      }
    }
    return null;
  };

  const giveBackServerItem = (it) => {
    if (!it) return;
    for (let i = 36; i < 45; i++) {
      if (playerSlots[i] && playerSlots[i].type === it.type) {
        playerSlots[i].count += it.count;
        return;
      }
    }
    const empty = playerSlots.findIndex((s, idx) => idx >= 9 && !s);
    if (empty >= 0) playerSlots[empty] = it;
  };

  bot._client = new EventEmitter();
  bot._client.write = (name, pkt) => {
    opts.onPacket?.(name, pkt);
    setImmediate(() => {
      if (name === 'block_place') {
        if (opts.shouldDropBlockPlace?.()) return;
        const id = nextWinId++;
        openWin = { id, slots: new Array(46).fill(null) };
        for (let i = 9; i < 45; i++) openWin.slots[i + 1] = playerSlots[i];
        bot._client.emit('open_window', {
          windowId: id,
          inventoryType: 'minecraft:crafting',
          windowTitle: 'Crafting',
          slotCount: 46,
        });
        serverStateId += 1;
        bot._client.emit('window_items', {
          windowId: id,
          stateId: serverStateId,
          items: openWin.slots.map((it) => Item.toNotch(it)),
          carriedItem: Item.toNotch(serverCursor),
        });
        return;
      }
      if (name === 'close_window') {
        if (pkt.windowId === 0) return;
        if (openWin) {
          for (let i = 10; i < 46; i++) playerSlots[i - 1] = openWin.slots[i];
          for (let g = 1; g <= 9; g++) {
            if (openWin.slots[g]) giveBackServerItem(openWin.slots[g]);
          }
          if (serverCursor) {
            giveBackServerItem(serverCursor);
            serverCursor = null;
          }
          openWin = null;
        }
        return;
      }
      if (name !== 'window_click') return;
      if (opts.shouldStallPacket?.(name, pkt, Boolean(openWin), openWin)) {
        return;
      }
      const winId = openWin ? openWin.id : 0;
      const slots = openWin ? openWin.slots : playerSlots;

      if (pkt.mode === 5 && pkt.stateId === -1) {
        serverStateId += 1;
        bot._client.emit('window_items', {
          windowId: winId,
          stateId: serverStateId,
          items: slots.map((it) => Item.toNotch(it)),
          carriedItem: Item.toNotch(serverCursor),
        });
        return;
      }

      if (pkt.stateId !== serverStateId) {
        serverStateId += 1;
        bot._client.emit('window_items', {
          windowId: winId,
          stateId: serverStateId,
          items: slots.map((it) => Item.toNotch(it)),
          carriedItem: Item.toNotch(serverCursor),
        });
        return;
      }

      const s = pkt.slot;
      const gridMax = openWin ? 9 : 4;
      if (s === 0) {
        const out = slots[0];
        if (out && !serverCursor) {
          for (let g = 1; g <= gridMax; g++) {
            if (slots[g]) {
              slots[g].count -= 1;
              if (slots[g].count <= 0) slots[g] = null;
            }
          }
          serverCursor = out;
          slots[0] = evaluateGrid(slots, Boolean(openWin));
          // 真实 MC 1.21.1：client changedSlots 已标 0 为 EMPTY，若重算后仍 EMPTY 则不发 set_slot(0)
          if (slots[0]) {
            serverStateId += 1;
            bot._client.emit('set_slot', {
              windowId: winId,
              stateId: serverStateId,
              slot: 0,
              item: Item.toNotch(slots[0]),
            });
          }
        }
        return;
      }

      if (s === -999 && pkt.mouseButton === 0 && pkt.mode === 0) {
        serverCursor = null;
        return;
      }

      if (pkt.mouseButton === 0 && pkt.mode === 0 && s >= 0) {
        if (slots[s] && serverCursor && slots[s].type === serverCursor.type) {
          slots[s].count += serverCursor.count;
          serverCursor = null;
        } else {
          const tmp = slots[s];
          slots[s] = serverCursor;
          serverCursor = tmp;
        }
      } else if (pkt.mouseButton === 1 && pkt.mode === 0 && s >= 1) {
        if (serverCursor) {
          if (!slots[s]) slots[s] = new Item(serverCursor.type, 1, 0);
          else slots[s].count += 1;
          serverCursor.count -= 1;
          if (serverCursor.count <= 0) serverCursor = null;
        }
      }

      if (openWin) {
        for (let i = 10; i < 46; i++) playerSlots[i - 1] = openWin.slots[i];
      }

      if (s >= 1 && s <= gridMax) {
        const prev = slots[0];
        slots[0] = evaluateGrid(slots, Boolean(openWin));
        // 仅当 slot 0 状态变化时回传 set_slot(0)；中间槽放料不发 set_slot(0, EMPTY)
        if ((prev?.type ?? null) !== (slots[0]?.type ?? null) || (prev?.count ?? 0) !== (slots[0]?.count ?? 0)) {
          serverStateId += 1;
          bot._client.emit('set_slot', {
            windowId: winId,
            stateId: serverStateId,
            slot: 0,
            item: Item.toNotch(slots[0]),
          });
        }
      }
    });
  };

  inventoryPlugin(bot, { hideErrors: true });
  simpleInventoryPlugin(bot);
  craftPlugin(bot);
  bot._client.emit('window_items', {
    windowId: 0,
    stateId: serverStateId,
    items: playerSlots.map((it) => Item.toNotch(it)),
    carriedItem: Item.toNotch(serverCursor),
  });

  return {
    bot,
    adapted: adaptMineflayerBot(bot),
    getCursor: () => serverCursor,
  };
}

const ctxOk = () => ({ remainingMs: 8000, now: Date.now(), checkAlive: () => ({ ok: true }) });

await test('1. MC 1.21.1 真实 mineflayer 合成（2x2 木板/工作台、3x3 木镐、原木自动展开）无卡死且清零 cursor', async () => {
  // 1a. 2x2 spruce_planks
  {
    const sim = makeSim1211CraftBot({ spruce_log: 6 });
    const t0 = Date.now();
    const res = await craftItem(sim.adapted)({ itemName: 'spruce_planks', count: 4 }, ctxOk());
    const elapsed = Date.now() - t0;
    assert.equal(res.outcome, 'success', JSON.stringify(res));
    assert.equal(res.output.craftedCount, 4);
    assert.ok(elapsed < 1500, `spruce_planks 耗时过长: ${elapsed}ms`);
    assert.equal(sim.getCursor(), null);
    assert.equal(sim.bot.inventory.selectedItem, null);
    assert.equal(sim.bot.inventory.count(mcData.itemsByName.spruce_log.id, null), 5);
    assert.equal(sim.bot.inventory.count(mcData.itemsByName.spruce_planks.id, null), 4);
  }

  // 1b. 2x2 多槽 crafting_table（中间格放置时不回传 set_slot(0, EMPTY)）
  {
    const sim = makeSim1211CraftBot({ spruce_planks: 4 });
    const res = await craftItem(sim.adapted)({ itemName: 'crafting_table', count: 1 }, ctxOk());
    assert.equal(res.outcome, 'success', JSON.stringify(res));
    assert.equal(res.output.craftedCount, 1);
    assert.equal(sim.getCursor(), null);
    assert.equal(sim.bot.inventory.count(mcData.itemsByName.crafting_table.id, null), 1);
  }

  // 1c. 3x3 工作台 wooden_pickaxe + 原木自动展开（3 spruce_log -> 12 planks -> 4 sticks -> 1 wooden_pickaxe）
  {
    const sim = makeSim1211CraftBot({ spruce_log: 3 });
    const res = await craftItem(sim.adapted)(
      { itemName: 'wooden_pickaxe', count: 1, autoExpandBase: true, tablePos: { x: 2, y: 64, z: 0 } },
      ctxOk(),
    );
    assert.equal(res.outcome, 'success', JSON.stringify(res));
    assert.equal(res.output.usedTable, true);
    assert.equal(sim.bot.currentWindow, null);
    assert.equal(sim.getCursor(), null);
    assert.equal(sim.bot.inventory.count(mcData.itemsByName.wooden_pickaxe.id, null), 1);
  }
});

await test('2. 脏 cursor(selectedItem) 与 2x2 残留合成格战前恢复（防 AssertionError）', async () => {
  const sim = makeSim1211CraftBot(
    { spruce_log: 4 },
    {
      initialCursor: { name: 'spruce_log', count: 1 },
      initialGridSlot1: { name: 'spruce_log', count: 1 },
    },
  );
  const res = await craftItem(sim.adapted)({ itemName: 'spruce_planks', count: 4 }, ctxOk());
  assert.equal(res.outcome, 'success', JSON.stringify(res));
  assert.equal(sim.getCursor(), null);
  assert.equal(sim.bot.inventory.slots[1], null);
  assert.equal(sim.bot.inventory.count(mcData.itemsByName.spruce_planks.id, null), 4);
});

await test('3. gained===0 禁止假成功、木料展开失败透传与单 Bot 串行互斥', async () => {
  const ITEMS = {
    oak_log: { id: 1, name: 'oak_log' },
    oak_planks: { id: 2, name: 'oak_planks' },
    stick: { id: 3, name: 'stick' },
    wooden_pickaxe: { id: 4, name: 'wooden_pickaxe' },
  };
  const byId = Object.fromEntries(Object.values(ITEMS).map((v) => [v.id, v]));
  const rPlank = {
    result: { id: ITEMS.oak_planks.id, metadata: null, count: 4 },
    delta: [{ id: ITEMS.oak_log.id, metadata: null, count: -1 }],
    requiresTable: false,
  };
  const rPick = {
    result: { id: ITEMS.wooden_pickaxe.id, metadata: null, count: 1 },
    delta: [
      { id: ITEMS.oak_planks.id, metadata: null, count: -3 },
      { id: ITEMS.stick.id, metadata: null, count: -2 },
    ],
    requiresTable: true,
  };
  const all = { [ITEMS.oak_planks.id]: [rPlank], [ITEMS.wooden_pickaxe.id]: [rPick] };

  // 3a. gained === 0 -> craft_result_not_in_inventory
  {
    const bag = new Map([['oak_log', 4]]);
    const bot = {
      entity: { position: new Vec3(0, 64, 0) },
      currentWindow: null,
      registry: { items: byId, itemsByName: ITEMS },
      inventory: {
        items: () => [...bag.entries()].map(([name, count]) => ({ name, count, type: ITEMS[name].id })),
        count: (id) => bag.get(byId[id].name) ?? 0,
      },
      recipesAll: (id) => all[id] ?? [],
      recipesFor: (id) =>
        (all[id] ?? []).filter((r) =>
          r.delta.every((d) => d.count >= 0 || (bag.get(byId[d.id].name) ?? 0) >= -d.count),
        ),
      craft: async () => {
        // 故意不向 bag 增加产物，验证不得返回 ok:true
      },
    };
    const res = await craftItem(bot)({ itemName: 'oak_planks', count: 4 }, ctxOk());
    assert.equal(res.outcome, 'failure');
    assert.equal(res.reason, 'craft_result_not_in_inventory');
  }

  // 3b. 木料展开失败透传真实 reason（不得退化为 missing_ingredients）
  {
    const bag = new Map([['oak_log', 4]]);
    const bot = {
      entity: { position: new Vec3(0, 64, 0) },
      currentWindow: null,
      registry: { items: byId, itemsByName: ITEMS },
      inventory: {
        items: () => [...bag.entries()].map(([name, count]) => ({ name, count, type: ITEMS[name].id })),
        count: (id) => bag.get(byId[id].name) ?? 0,
      },
      blockAt: () => ({ name: 'crafting_table', diggable: true, boundingBox: 'block', position: new Vec3(1, 64, 0) }),
      recipesAll: (id) => all[id] ?? [],
      recipesFor: (id) =>
        (all[id] ?? []).filter((r) =>
          r.delta.every((d) => d.count >= 0 || (bag.get(byId[d.id].name) ?? 0) >= -d.count),
        ),
      craft: async () => {
        throw new Error('craft_protocol_boom');
      },
      vec3: (x, y, z) => new Vec3(x, y, z),
    };
    const res = await craftItem(bot)(
      { itemName: 'wooden_pickaxe', count: 1, autoExpandBase: true, tablePos: { x: 1, y: 64, z: 0 } },
      ctxOk(),
    );
    assert.equal(res.outcome, 'failure');
    assert.equal(res.reason, 'craft_protocol_boom');
  }

  // 3c. 同 Bot 并发 craftItem 必须串行互斥（maxInFlight === 1）
  {
    const bag = new Map([['oak_log', 4]]);
    let inFlight = 0;
    let maxInFlight = 0;
    const bot = {
      entity: { position: new Vec3(0, 64, 0) },
      currentWindow: null,
      registry: { items: byId, itemsByName: ITEMS },
      inventory: {
        items: () => [...bag.entries()].filter(([, c]) => c > 0).map(([name, count]) => ({ name, count, type: ITEMS[name].id })),
        count: (id) => bag.get(byId[id].name) ?? 0,
      },
      recipesAll: (id) => all[id] ?? [],
      recipesFor: (id) =>
        (all[id] ?? []).filter((r) =>
          r.delta.every((d) => d.count >= 0 || (bag.get(byId[d.id].name) ?? 0) >= -d.count),
        ),
      craft: async () => {
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await new Promise((r) => setTimeout(r, 40));
        bag.set('oak_log', (bag.get('oak_log') ?? 0) - 1);
        bag.set('oak_planks', (bag.get('oak_planks') ?? 0) + 4);
        inFlight -= 1;
      },
    };
    const [r1, r2] = await Promise.all([
      craftItem(bot)({ itemName: 'oak_planks', count: 4 }, ctxOk()),
      craftItem(bot)({ itemName: 'oak_planks', count: 4 }, ctxOk()),
    ]);
    assert.equal(maxInFlight, 1, '同 Bot 并发 craft 必须串行执行');
    assert.equal(r1.outcome, 'success');
    assert.equal(r2.outcome, 'success');
    assert.equal(bag.get('oak_planks'), 8);
  }
});

await test('4. craft_item.js 保留放工作台与合工作台的真实失败原因', async () => {
  const runner = new WorkerScriptRunner();
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b.code]));
  const baseSense = {
    observe: async () => ({ entities: [], nearbyBlocks: [] }),
    findPlayer: async () => ({ found: false }),
    findEntity: async () => ({ found: false }),
    findBlock: async () => ({ found: false }),
    vitals: async () => ({ health: 20, food: 20, position: { x: 0, y: 64, z: 0 } }),
    findSafeSpot: async () => ({ found: true, position: { x: 2, y: 64, z: 0 } }),
    findUtilityBlock: async () => ({ found: false }),
    inventory: async () => ({ readable: true, emptySlots: 20, items: [{ name: 'crafting_table', count: 1 }], tools: [] }),
  };

  // 4a. 放工作台失败透传 placeRes.reason
  {
    const res = await runner.start(
      builtins.get('craft_item'),
      { itemName: 'stone_pickaxe', count: 1 },
      {
        sense: baseSense,
        actions: {
          moveNear: async () => ({ ok: true }),
          follow: async () => ({ ok: true }),
          lookAt: async () => ({ ok: true }),
          stepBack: async () => ({ ok: true }),
          dig: async () => ({ ok: true }),
          place: async () => ({ ok: false, outcome: 'failure', reason: '目标位置不是空气（short_grass）' }),
          equip: async () => ({ ok: true }),
          stopMove: async () => ({ ok: true }),
          craft: async () => ({ ok: false, outcome: 'failure', reason: 'needs_crafting_table' }),
        },
      },
      { timeoutMs: 3000 },
    ).done;
    assert.equal(res.output.ok, false);
    assert.equal(res.output.reason, '目标位置不是空气（short_grass）');
  }

  // 4b. 合成工作台遇到非缺料错误（craft_timeout）透传 craft_timeout
  {
    const res = await runner.start(
      builtins.get('craft_item'),
      { itemName: 'stone_pickaxe', count: 1 },
      {
        sense: {
          ...baseSense,
          inventory: async () => ({ readable: true, emptySlots: 20, items: [{ name: 'spruce_log', count: 4 }], tools: [] }),
        },
        actions: {
          moveNear: async () => ({ ok: true }),
          follow: async () => ({ ok: true }),
          lookAt: async () => ({ ok: true }),
          stepBack: async () => ({ ok: true }),
          dig: async () => ({ ok: true }),
          place: async () => ({ ok: true }),
          equip: async () => ({ ok: true }),
          stopMove: async () => ({ ok: true }),
          craft: async (args) => {
            if (args.itemName === 'crafting_table') {
              return { ok: false, outcome: 'failure', reason: 'craft_timeout' };
            }
            return { ok: false, outcome: 'failure', reason: 'needs_crafting_table' };
          },
        },
      },
      { timeoutMs: 3000 },
    ).done;
    assert.equal(res.output.ok, false);
    assert.equal(res.output.reason, 'craft_timeout');
  }
});

await test('5. 工具描述、Playbook 推荐章节与 Narrative 合成/工具/放置叙事', async () => {
  // 5a. Playbook
  const idx = MC_PLAYBOOK_PROVIDER.getIndex('ent_awareness');
  assert.ok(idx.suggestedSections.includes('survival_tools_and_crafting'));
  assert.ok([...JSON.stringify(idx)].length <= PLAY_PLAYBOOK_INDEX_MAX_CHARS);
  const modesSec = MC_PLAYBOOK_PROVIDER.getSection('ent_awareness', 'modes_overview');
  assert.ok(modesSec !== null && modesSec.content.includes('follow_player'));
  const collabSec = MC_PLAYBOOK_PROVIDER.getSection('ent_awareness', 'collaboration_navigation_and_sleep');
  assert.ok(
    collabSec !== null &&
      collabSec.content.includes('不自动关门') &&
      [...collabSec.content].length <= PLAY_PLAYBOOK_SECTION_MAX_CHARS,
  );

  // 5b. Narrative craft-item / ensure-tools / place-utility
  const nar = new McNarrativeTracker({
    cooldownsMs: { 'activity.outcome': 0 },
  });
  const eCraftOk = nar.recordActivityOutcome({
    entityId: 'e1',
    behaviorName: 'craft_item',
    state: 'succeeded',
    output: { itemName: 'spruce_planks', craftedCount: 4 },
    nowMs: 1000,
    occurredAt: '2026-12-02T00:00:01Z',
  });
  assert.ok(
    eCraftOk !== null &&
      eCraftOk.text.includes('云杉木板') &&
      eCraftOk.text.includes('4') &&
      !eCraftOk.text.includes('spruce_planks'),
  );

  const eCraftTimeout = nar.recordActivityOutcome({
    entityId: 'e1',
    behaviorName: 'craft_item',
    state: 'failed',
    output: { itemName: 'spruce_planks', reason: 'craft_timeout' },
    nowMs: 2000,
    occurredAt: '2026-12-02T00:00:02Z',
  });
  assert.ok(
    eCraftTimeout !== null &&
      eCraftTimeout.text.includes('背包同步超时') &&
      !eCraftTimeout.text.includes('craft_timeout'),
  );

  const eToolsOk = nar.recordActivityOutcome({
    entityId: 'e1',
    behaviorName: 'ensure_tools',
    state: 'succeeded',
    output: { crafted: [{ itemName: 'wooden_pickaxe' }], equippedPickaxe: 'wooden_pickaxe' },
    nowMs: 3000,
    occurredAt: '2026-12-02T00:00:03Z',
  });
  assert.ok(
    eToolsOk !== null && eToolsOk.text.includes('木镐') && !eToolsOk.text.includes('wooden_pickaxe'),
  );

  const eToolsFail = nar.recordActivityOutcome({
    entityId: 'e1',
    behaviorName: 'ensure_tools',
    state: 'failed',
    output: { reason: 'craft_timeout' },
    nowMs: 4000,
    occurredAt: '2026-12-02T00:00:04Z',
  });
  assert.ok(eToolsFail !== null && eToolsFail.text.includes('并非没有合成能力'));

  const ePlaceFail = nar.recordActivityOutcome({
    entityId: 'e1',
    behaviorName: 'place_utility',
    state: 'failed',
    output: { itemName: 'crafting_table', reason: '目标位置不是空气（short_grass）' },
    nowMs: 5000,
    occurredAt: '2026-12-02T00:00:05Z',
  });
  assert.ok(
    ePlaceFail !== null &&
      ePlaceFail.text.includes('工作台') &&
      ePlaceFail.text.includes('草') &&
      !ePlaceFail.text.includes('crafting_table') &&
      !ePlaceFail.text.includes('short_grass'),
  );

  // 5c. CharacterRuntime 工具描述、renderWorldView 实时任务能力清单及 { ok: false } 诚实失败渲染
  const bot = new EventEmitter();
  bot.entity = { id: 1, position: new Vec3(0, 64, 0), yaw: 0, pitch: 0 };
  bot.health = 20;
  bot.food = 20;
  bot.physics = { gravity: 0.08 };
  bot.players = {};
  bot.heldItem = null;
  bot.inventory = { items: () => [], emptySlotCount: () => 36 };
  bot.itemByName = () => null;
  bot.blockAt = () => ({ name: 'air', diggable: false, boundingBox: 'empty' });
  bot.entities = { '1': { id: 1, type: 'player', name: 'arona', position: new Vec3(0, 64, 0) } };
  bot.quit = () => {};
  bot.once = (ev, cb) => {
    EventEmitter.prototype.once.call(bot, ev, cb);
    if (ev === 'spawn') queueMicrotask(() => cb());
  };

  const conn = new McConnection(
    { host: '127.0.0.1', port: 25565, username: 'arona', offlineMode: true, viewDistance: 24 },
    async () => bot,
  );
  await conn.connect();
  const tmpRoot = mkdtempSync(join(tmpdir(), 'mc-craft-aware-'));
  const observations = [];
  const scriptRunner = new WorkerScriptRunner();
  const scriptStore = new BehaviorScriptStore({
    dataDir: tmpRoot,
    builtins: loadBuiltinBehaviors(),
    validator: scriptRunner,
    apiReference: BEHAVIOR_API_REFERENCE,
  });
  const rt = new CharacterRuntime({
    entityId: 'ent_aware',
    username: 'arona',
    connection: conn,
    haltBarrier: new PerEntityHaltBarrier('ent_aware'),
    reflexChannels: new McReflexChannels(),
    narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
    scriptRunner,
    scriptStore,
    defaultViewDistance: 24,
    speechMinIntervalMs: 0,
    behaviorTimeoutMs: 5000,
    perceptionIntervalMs: 0,
    reflexIntervalMs: 0,
    damageCoalesceMs: 250,
    onObservation: (obs) => observations.push(obs),
    now: () => Date.now(),
  });

  try {
    const tools = createMcTools(rt);
    const runTool = tools.find((t) => t.name === 'mc_run_behavior');
    const listTool = tools.find((t) => t.name === 'mc_list_behaviors');
    assert.ok(runTool.description.includes('ensure_tools') && runTool.description.includes('craft_item'));
    assert.ok(listTool.description.includes('paramsSchema') && listTool.description.includes('实时能力清单'));

    const viewBefore = await rt.renderWorldView();
    assert.ok(
      viewBefore !== null &&
        viewBefore.includes('ensure_tools') &&
        viewBefore.includes('craft_item') &&
        viewBefore.includes('gather') &&
        viewBefore.includes('accompany') &&
        viewBefore.includes('ability_limits') &&
        viewBefore.includes('空闲小动作插槽（mc_set_idle）：当前 null') &&
        !viewBefore.includes('seek_attention') &&
        !viewBefore.includes('standby'),
      `renderWorldView 必须包含实时可用任务（含 gather/accompany）、能力权威声明与默认空置 Idle 插槽，且不含已退场 mode:\n${viewBefore}`,
    );

    // 5d. outcome_unknown 在 renderWorldView 与 buildLiveStateSnapshot 中均不可误标 failed / 已完成
    await rt.replaceBehavior(
      'craft_item',
      `export const meta = { name: 'craft_item', description: 'unknown probe', params: {} };
       export async function run() {
         return { ok: false, reason: 'outcome_unknown' };
       }`,
      'test outcome_unknown rendering',
    );
    const unkRun = await rt.runBehavior('craft_item', {});
    assert.equal(unkRun.ok, true);
    await waitFor(
      () =>
        rt.getStatus().recentOutcomes.some((o) => o.runId === unkRun.runId) &&
        rt.getStatus().activeBehavior === null,
    );
    const viewUnknown = await rt.renderWorldView();
    const outcomeLineUnknown = viewUnknown?.split('\n').find((l) => l.startsWith('- 最近一次行动结果：')) ?? '';
    assert.ok(
      viewUnknown !== null &&
        outcomeLineUnknown === '- 最近一次行动结果：合成物品 -> 结果不确定' &&
        !outcomeLineUnknown.includes('已完成') &&
        !outcomeLineUnknown.includes('未成功') &&
        !outcomeLineUnknown.includes('craft_item') &&
        !outcomeLineUnknown.includes('outcome_unknown'),
      `outcome_unknown 在 renderWorldView 不得标为 failed/completed 且不应泄漏内部代号:\n${viewUnknown}`,
    );
    const snapUnknown = rt.buildLiveStateSnapshot();
    assert.ok(
      snapUnknown.workingNotes.some((w) => w.startsWith('craft_item：结果不确定')),
      `outcome_unknown 在 workingNotes 不得标为已完成/失败: ${JSON.stringify(snapUnknown.workingNotes)}`,
    );

    // 运行返回 { ok: false, outcome: 'failure', reason: 'craft_timeout' } 的脚本（ensure_tools 模拟）
    await rt.replaceBehavior(
      'ensure_tools',
      `export const meta = { name: 'ensure_tools', description: 'fail probe', params: {} };
       export async function run() {
         return { ok: false, outcome: 'failure', reason: 'craft_timeout', targetItem: 'wooden_pickaxe' };
       }`,
      'test fail outcome rendering',
    );
    const runRes = await rt.runBehavior('ensure_tools', {});
    assert.equal(runRes.ok, true);
    await waitFor(
      () =>
        rt.getStatus().recentOutcomes.some((o) => o.runId === runRes.runId) &&
        rt.getStatus().activeBehavior === null,
    );

    const viewAfter = await rt.renderWorldView();
    const outcomeLineAfter = viewAfter?.split('\n').find((l) => l.startsWith('- 最近一次行动结果：')) ?? '';
    assert.ok(
      viewAfter !== null &&
        outcomeLineAfter.startsWith('- 最近一次行动结果：制作或升级工具 -> 未成功') &&
        outcomeLineAfter.includes('并非没有合成能力') &&
        !outcomeLineAfter.includes('已完成') &&
        !outcomeLineAfter.includes('ensure_tools') &&
        !outcomeLineAfter.includes('craft_timeout'),
      `output.ok===false 时 renderWorldView 严禁报 completed 且需本地化:\n${viewAfter}`,
    );
    const snapFail = rt.buildLiveStateSnapshot();
    assert.ok(
      snapFail.workingNotes.some(
        (w) => w.startsWith('ensure_tools：失败') && w.includes('craft_timeout'),
      ),
      `output.ok===false 在 workingNotes 必须标失败而非已完成: ${JSON.stringify(snapFail.workingNotes)}`,
    );
    assert.ok(
      observations.some(
        (o) =>
          typeof o.content === 'string' &&
          o.content.includes('并非没有合成能力') &&
          !o.content.includes('craft_timeout') &&
          !o.content.includes('ensure_tools'),
      ),
      `失败观察必须包含本地化真实原因而非原始英文代号: ${JSON.stringify(observations)}`,
    );
  } finally {
    await rt.dispose();
    await conn.disconnect();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

await test('6. 跨 Proxy CRAFT_STATE_KEY 互斥：3x3 与 2x2 超时/中断后窗口释放，后续第 2 次合成即刻成功', async () => {
  const wrapWithCraftKeyProxy = (inner) =>
    new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === CRAFT_STATE_KEY) return target;
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });

  // 6a. 3x3 wooden_pickaxe 超时释放 openWin + windowCraftingTable，立即第 2 次成功
  {
    let stallTable = true;
    const strayAfterCancel = [];
    let cancelledAtMs = 0;
    let run2Started = false;
    const sim = makeSim1211CraftBot(
      { spruce_planks: 6, stick: 4 },
      {
        shouldStallPacket: (_name, pkt, is3x3) => stallTable && is3x3 && pkt.slot >= 1 && pkt.slot <= 9,
        onPacket: (name, pkt) => {
          if (
            cancelledAtMs > 0 &&
            name === 'window_click' &&
            (!run2Started || pkt.windowId === 1) &&
            !(pkt.mode === 5 && pkt.stateId === -1)
          ) {
            strayAfterCancel.push(pkt);
          }
        },
      },
    );

    const run1 = await craftItem(wrapWithCraftKeyProxy(sim.adapted))(
      { itemName: 'wooden_pickaxe', count: 1, tablePos: { x: 2, y: 64, z: 0 } },
      { remainingMs: 250, now: Date.now(), checkAlive: () => ({ ok: true }) },
    );
    cancelledAtMs = Date.now();
    assert.equal(run1.outcome, 'timeout', JSON.stringify(run1));
    assert.equal(sim.bot.currentWindow, null);
    await new Promise((r) => setTimeout(r, 20));

    // 恢复服务端响应并换一个全新的 CRAFT_STATE_KEY Proxy 立即重试第 2 次 3x3 合成
    stallTable = false;
    run2Started = true;
    const run2 = await craftItem(wrapWithCraftKeyProxy(sim.adapted))(
      { itemName: 'wooden_pickaxe', count: 1, tablePos: { x: 2, y: 64, z: 0 } },
      ctxOk(),
    );
    assert.equal(run2.outcome, 'success', `3x3 超时后 windowCraftingTable 必须已释放: ${JSON.stringify(run2)}`);
    assert.equal(strayAfterCancel.length, 0);
    assert.equal(sim.bot.currentWindow, null);
    assert.equal(sim.bot.inventory.count(mcData.itemsByName.wooden_pickaxe.id, null), 1);
  }

  // 6b. 2x2 spruce_planks 超时唤醒 bot.inventory updateSlot:0 等候，第 2 次立即成功
  {
    let stall2x2 = true;
    const sim = makeSim1211CraftBot(
      { spruce_log: 6 },
      {
        shouldStallPacket: (_name, pkt, is3x3) => stall2x2 && !is3x3 && (pkt.slot === 1 || (pkt.mode === 5 && pkt.stateId === -1)),
      },
    );
    const run1 = await craftItem(wrapWithCraftKeyProxy(sim.adapted))(
      { itemName: 'spruce_planks', count: 4 },
      { remainingMs: 220, now: Date.now(), checkAlive: () => ({ ok: true }) },
    );
    assert.equal(run1.outcome, 'timeout', JSON.stringify(run1));

    stall2x2 = false;
    const run2 = await craftItem(wrapWithCraftKeyProxy(sim.adapted))(
      { itemName: 'spruce_planks', count: 4 },
      ctxOk(),
    );
    assert.equal(run2.outcome, 'success', `2x2 超时后不得长时间返回 craft_previous_in_flight: ${JSON.stringify(run2)}`);
    assert.ok(sim.bot.inventory.count(mcData.itemsByName.spruce_planks.id, null) >= 4);
  }
});

await test('7. Watchdog 最多 3 次退避同步上限、recoverCraftWorkspace 急停守卫、满包光标防护与 Step 3 木棍失败止损', async () => {
  const ITEMS = {
    oak_log: { id: 1, name: 'oak_log' },
    oak_planks: { id: 2, name: 'oak_planks' },
    stick: { id: 3, name: 'stick' },
    wooden_pickaxe: { id: 4, name: 'wooden_pickaxe' },
  };
  const byId = Object.fromEntries(Object.values(ITEMS).map((v) => [v.id, v]));
  const rPlank = {
    result: { id: ITEMS.oak_planks.id, metadata: null, count: 4 },
    delta: [{ id: ITEMS.oak_log.id, metadata: null, count: -1 }],
    requiresTable: false,
  };
  const rStick = {
    result: { id: ITEMS.stick.id, metadata: null, count: 4 },
    delta: [{ id: ITEMS.oak_planks.id, metadata: null, count: -2 }],
    requiresTable: false,
  };
  const rPick = {
    result: { id: ITEMS.wooden_pickaxe.id, metadata: null, count: 1 },
    delta: [
      { id: ITEMS.oak_planks.id, metadata: null, count: -3 },
      { id: ITEMS.stick.id, metadata: null, count: -2 },
    ],
    requiresTable: true,
  };
  const all = {
    [ITEMS.oak_planks.id]: [rPlank],
    [ITEMS.stick.id]: [rStick],
    [ITEMS.wooden_pickaxe.id]: [rPick],
  };

  // 7a. Watchdog 在服务端无响应时最多触发 3 次 _syncWindow（含战前/收尾 0 误增）
  {
    const winEmitter = new EventEmitter();
    winEmitter.selectedItem = null;
    winEmitter.slots = new Array(46).fill(null);
    winEmitter.items = () => [{ name: 'oak_log', count: 2, type: 1 }];
    winEmitter.count = (id) => (id === 1 ? 2 : 0);

    let syncDuringCraft = 0;
    let inCraft = false;
    const bot = {
      entity: { position: new Vec3(0, 64, 0) },
      currentWindow: null,
      registry: { items: byId, itemsByName: ITEMS },
      inventory: winEmitter,
      recipesAll: (id) => all[id] ?? [],
      recipesFor: (id) => (id === ITEMS.oak_planks.id ? [rPlank] : []),
      _syncWindow: async () => {
        if (inCraft) syncDuringCraft += 1;
      },
      craft: async () => {
        inCraft = true;
        winEmitter.once('updateSlot:0', () => {});
        await new Promise((r) => {
          const timer = setTimeout(r, 2500);
          timer.unref?.();
        });
        inCraft = false;
      },
    };
    const res = await craftItem(bot)(
      { itemName: 'oak_planks', count: 4 },
      { remainingMs: 1150, now: Date.now(), checkAlive: () => ({ ok: true }) },
    );
    assert.equal(res.outcome, 'timeout');
    assert.ok(syncDuringCraft <= 3, `单次停滞 _syncWindow 退避次数必须 <= 3（实际 ${syncDuringCraft}）`);
    assert.ok(syncDuringCraft >= 2, `退避期内应触发 >= 2 次同步（实际 ${syncDuringCraft}）`);
  }

  // 7b. recoverCraftWorkspace：满包 selectedItem 仍非空时严禁点击 2x2 格；checkAlive=false 立即中止后续窗口包
  {
    const win = new EventEmitter();
    win.inventoryStart = 9;
    win.inventoryEnd = 45;
    win.selectedItem = { name: 'oak_log', count: 1, type: 1 };
    win.slots = new Array(46).fill(null);
    win.slots[1] = { name: 'oak_log', count: 1, type: 1 };
    win.items = () => [];
    win.count = () => 0;

    let clickGridCalls = 0;
    const botFullCursor = {
      entity: { position: new Vec3(0, 64, 0) },
      currentWindow: null,
      registry: { items: byId, itemsByName: ITEMS },
      inventory: win,
      recipesAll: () => [rPlank],
      recipesFor: () => [],
      _syncWindow: async () => {},
      putSelectedItemRange: async () => {
        // 模拟满包放回失败：selectedItem 依然非空
      },
      clickWindow: async () => {
        clickGridCalls += 1;
      },
      craft: async () => {},
    };
    await craftItem(botFullCursor)({ itemName: 'oak_planks', count: 4 }, ctxOk());
    assert.equal(clickGridCalls, 0, '满包致 selectedItem 未清空时严禁点击 2x2 格把光标物品换入格中');

    let alive = true;
    let putCallsAfterAbort = 0;
    const botAbortRecover = {
      ...botFullCursor,
      _syncWindow: async () => {
        alive = false;
      },
      putSelectedItemRange: async () => {
        putCallsAfterAbort += 1;
      },
    };
    const resAbort = await craftItem(botAbortRecover)(
      { itemName: 'oak_planks', count: 4 },
      { remainingMs: 5000, now: Date.now(), checkAlive: () => (alive ? { ok: true } : { ok: false, reason: 'halted' }) },
    );
    assert.equal(resAbort.outcome, 'interrupted');
    assert.equal(putCallsAfterAbort, 0, 'checkAlive() 失败后 recoverCraftWorkspace 不得继续发包');
  }

  // 7c. Step 3 木棍合成失败即使前面已扩出木板也立即终止并返回 failure，不再在 pass 2 多烧原木
  {
    const bag = new Map([['oak_log', 4]]);
    let plankCrafts = 0;
    const bot = {
      entity: { position: new Vec3(0, 64, 0) },
      currentWindow: null,
      registry: { items: byId, itemsByName: ITEMS },
      inventory: {
        items: () => [...bag.entries()].filter(([, c]) => c > 0).map(([name, count]) => ({ name, count, type: ITEMS[name].id })),
        count: (id) => bag.get(byId[id].name) ?? 0,
      },
      blockAt: () => ({ name: 'crafting_table', diggable: true, boundingBox: 'block', position: new Vec3(1, 64, 0) }),
      recipesAll: (id) => all[id] ?? [],
      recipesFor: (id, _m, minCount, table) =>
        (all[id] ?? []).filter((r) => {
          if (r.requiresTable && !table) return false;
          const times = Math.ceil((minCount ?? 1) / r.result.count);
          return r.delta.every((d) => d.count >= 0 || (bag.get(byId[d.id].name) ?? 0) >= -d.count * times);
        }),
      craft: async (rec, times = 1) => {
        if (rec.result.id === ITEMS.stick.id) {
          throw new Error('stick_craft_failed');
        }
        if (rec.result.id === ITEMS.oak_planks.id) {
          plankCrafts += 1;
          bag.set('oak_log', (bag.get('oak_log') ?? 0) - times);
          bag.set('oak_planks', (bag.get('oak_planks') ?? 0) + 4 * times);
        }
      },
      vec3: (x, y, z) => new Vec3(x, y, z),
    };
    const res = await craftItem(bot)(
      { itemName: 'wooden_pickaxe', count: 1, autoExpandBase: true, tablePos: { x: 1, y: 64, z: 0 } },
      ctxOk(),
    );
    assert.equal(res.outcome, 'failure');
    assert.equal(res.reason, 'stick_craft_failed');
    assert.equal(plankCrafts, 1, 'Step 3 木棍失败必须立刻中止，不得在 pass 2 多烧原木');
  }
});

await test('8. CharacterRuntime 端到端：halt 中断后通过 CRAFT_STATE_KEY 释放窗口，unhalt 复跑恢复并转发 requireAirFeet', async () => {
  let stallTable = true;
  let haltAtMs = 0;
  let run2Started = false;
  const strayAfterHalt = [];
  const sim = makeSim1211CraftBot(
    { spruce_planks: 6, stick: 4 },
    {
      shouldStallPacket: (_name, pkt, is3x3) => stallTable && is3x3 && pkt.slot >= 1 && pkt.slot <= 9,
      onPacket: (name, pkt) => {
        if (
          haltAtMs > 0 &&
          name === 'window_click' &&
          (!run2Started || pkt.windowId === 1) &&
          !(pkt.mode === 5 && pkt.stateId === -1)
        ) {
          strayAfterHalt.push(pkt);
        }
      },
    },
  );
  sim.bot.health = 20;
  sim.bot.food = 20;
  sim.bot.physics = { gravity: 0.08 };
  sim.bot.players = {};
  sim.bot.entities = { '1': { id: 1, type: 'player', name: 'arona', position: new Vec3(0, 64, 0) } };
  sim.bot.quit = () => {};
  sim.bot.blockAt = (pos) => {
    const bx = Math.floor(pos.x);
    const by = Math.floor(pos.y);
    const bz = Math.floor(pos.z);
    if (bx === 2 && by === 64 && bz === 0) {
      return { name: 'crafting_table', diggable: true, boundingBox: 'block', position: new Vec3(2, 64, 0) };
    }
    if (by <= 63) {
      return { name: 'stone', diggable: true, boundingBox: 'block', position: pos };
    }
    if (bx < 0 && by >= 64) {
      return { name: 'air', diggable: false, boundingBox: 'empty', position: pos };
    }
    if (by === 64 || by === 65) {
      return { name: 'tall_grass', diggable: true, boundingBox: 'empty', position: pos };
    }
    return { name: 'air', diggable: false, boundingBox: 'empty', position: pos };
  };
  sim.bot.once = (ev, cb) => {
    EventEmitter.prototype.once.call(sim.bot, ev, cb);
    if (ev === 'spawn') queueMicrotask(() => cb());
  };

  const conn = new McConnection(
    { host: '127.0.0.1', port: 25565, username: 'arona', offlineMode: true, viewDistance: 24 },
    async () => sim.bot,
  );
  await conn.connect();
  const tmpRoot = mkdtempSync(join(tmpdir(), 'mc-craft-rt-'));
  const scriptRunner = new WorkerScriptRunner();
  const scriptStore = new BehaviorScriptStore({
    dataDir: tmpRoot,
    builtins: loadBuiltinBehaviors(),
    validator: scriptRunner,
    apiReference: BEHAVIOR_API_REFERENCE,
  });
  const rt = new CharacterRuntime({
    entityId: 'ent_craft_rt',
    username: 'arona',
    connection: conn,
    haltBarrier: new PerEntityHaltBarrier('ent_craft_rt'),
    reflexChannels: new McReflexChannels(),
    narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
    scriptRunner,
    scriptStore,
    defaultViewDistance: 24,
    speechMinIntervalMs: 0,
    behaviorTimeoutMs: 6000,
    defaultMode: null,
    perceptionIntervalMs: 0,
    reflexIntervalMs: 0,
    damageCoalesceMs: 250,
    now: () => Date.now(),
  });

  try {
    const probeSource = `
export const meta = {
  name: 'craft_runtime_probe',
  description: '验证 findSafeSpot(requireAirFeet) 与 3x3 合成闭环的测试脚本。',
  params: {},
};

export async function run(api) {
  const spot = await api.sense.findSafeSpot({
    around: { x: 0, y: 64, z: 0 },
    minRadius: 1.5,
    maxRadius: 3,
    avoidSelfRadius: 0,
    requireAirFeet: true,
  });
  const craftRes = await api.actions.craft({
    itemName: 'wooden_pickaxe',
    count: 1,
    tablePos: { x: 2, y: 64, z: 0 },
  });
  return {
    ok: craftRes.ok === true,
    reason: craftRes.reason ?? null,
    spotPos: spot && spot.position ? spot.position : null,
    craftRes,
  };
}
`;
    const replaced = await scriptStore.replace('ent_craft_rt', 'craft_runtime_probe', probeSource, 'test-probe');
    assert.equal(replaced.ok, true, JSON.stringify(replaced));

    // Run 1：3x3 合成卡住时触发 halt()，验证 createRunScopedBot 通过 CRAFT_STATE_KEY 仍能安全关窗
    const start1 = await rt.runBehavior('craft_runtime_probe');
    assert.equal(start1.ok, true, JSON.stringify(start1));
    await waitFor(() => sim.bot.currentWindow !== null, 4000, 10);
    await new Promise((r) => setTimeout(r, 40));

    haltAtMs = Date.now();
    await rt.halt('test_craft_abort');
    await waitFor(
      () => rt.getStatus().activeBehavior === null && sim.bot.currentWindow === null,
      4000,
      15,
    );
    assert.equal(sim.bot.currentWindow, null, 'halt 中断后必须释放 3x3 Crafting 窗口');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sim.bot.currentWindow, null);
    assert.equal(strayAfterHalt.length, 0, `halt 后不得出现残留 window_click: ${JSON.stringify(strayAfterHalt)}`);

    // Run 2：unhalt + 恢复服务端响应后立刻重跑，新 Proxy 通过 CRAFT_STATE_KEY 互斥与恢复成功
    const outcomesBeforeRun2 = rt.getStatus().recentOutcomes.length;
    const unhaltRes = rt.unhalt({ force: true });
    assert.equal(unhaltRes.ok, true, JSON.stringify(unhaltRes));
    stallTable = false;
    run2Started = true;
    const start2 = await rt.runBehavior('craft_runtime_probe');
    assert.equal(start2.ok, true, JSON.stringify(start2));
    await waitFor(
      () =>
        rt.getStatus().activeBehavior === null &&
        rt.getStatus().recentOutcomes.length > outcomesBeforeRun2,
      5000,
      15,
    );

    const outcomes = rt.getStatus().recentOutcomes;
    const latest = outcomes[outcomes.length - 1];
    assert.equal(latest.status, 'completed', JSON.stringify(latest));
    assert.equal(latest.output?.ok, true, JSON.stringify(latest));
    assert.ok(
      latest.output?.spotPos && latest.output.spotPos.x < 0,
      `requireAirFeet=true 必须跳过 x>=0 tall_grass 格并选中 x<0 空地: ${JSON.stringify(latest.output)}`,
    );
    assert.equal(sim.bot.currentWindow, null);
    assert.equal(sim.bot.inventory.count(mcData.itemsByName.wooden_pickaxe.id, null), 1);
  } finally {
    await rt.dispose();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

await test('9. 真实 mineflayer 4.39.0 三大挂起退场：windowOpen、尾随 _syncWindow 与 2x2 超时/halt 后 tossStack 及后续合成全恢复', async () => {
  const wrapProxy = (inner) =>
    new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === CRAFT_STATE_KEY) return target;
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });

  // 9a. 3x3 craft.js:43 windowOpen 挂起：超时与 halt() 后 guards.restore() 生效，tossStack 与后续 2x2/3x3 全部恢复
  for (const mode of ['timeout', 'halt']) {
    let dropOpen = true;
    let alive = true;
    const closePackets = [];
    const sim = makeSim1211CraftBot(
      { spruce_log: 2, spruce_planks: 6, stick: 4, cobblestone: 1 },
      {
        shouldDropBlockPlace: () => dropOpen,
        onPacket: (name, pkt) => {
          if (name === 'close_window' && dropOpen) closePackets.push(pkt);
          if (mode === 'halt' && dropOpen && name === 'block_place') {
            setTimeout(() => {
              alive = false;
            }, 60);
          }
        },
      },
    );

    const run1 = await craftItem(wrapProxy(sim.adapted))(
      { itemName: 'wooden_pickaxe', count: 1, tablePos: { x: 2, y: 64, z: 0 } },
      {
        remainingMs: mode === 'timeout' ? 180 : 1200,
        now: Date.now(),
        checkAlive: () => (alive ? { ok: true } : { ok: false, reason: 'halted' }),
      },
    );
    assert.equal(run1.outcome, mode === 'timeout' ? 'timeout' : 'interrupted', JSON.stringify(run1));
    assert.equal(sim.bot.currentWindow, null);
    assert.equal(closePackets.length, 0, 'windowOpen 哨兵退出不得发送多余 close_window 包');

    const canary = sim.bot.inventory.items().find((it) => it.name === 'cobblestone');
    assert.ok(canary);
    await sim.bot.tossStack(canary);
    assert.equal(sim.bot.inventory.count(mcData.itemsByName.cobblestone.id, null), 0);

    dropOpen = false;
    alive = true;
    const follow2x2 = await craftItem(wrapProxy(sim.adapted))(
      { itemName: 'spruce_planks', count: 4 },
      ctxOk(),
    );
    assert.equal(follow2x2.outcome, 'success', `windowOpen ${mode} 后 2x2 必须立即成功: ${JSON.stringify(follow2x2)}`);
    const follow3x3 = await craftItem(wrapProxy(sim.adapted))(
      { itemName: 'wooden_pickaxe', count: 1, tablePos: { x: 2, y: 64, z: 0 } },
      ctxOk(),
    );
    assert.equal(follow3x3.outcome, 'success', `windowOpen ${mode} 后 3x3 必须立即成功: ${JSON.stringify(follow3x3)}`);
  }

  // 9b. 3x3 craft.js:26 尾随 _syncWindow(windowCraftingTable) 挂起：超时与 halt() 后仅关窗 1 次且 windowCraftingTable 清空
  for (const mode of ['timeout', 'halt']) {
    let stallTrailingSync = true;
    let tookCraftResult = false;
    let alive = true;
    const closeWindow1Calls = [];
    const sim = makeSim1211CraftBot(
      { spruce_log: 2, spruce_planks: 6, stick: 6, cobblestone: 1 },
      {
        shouldStallPacket: (_name, pkt, is3x3) =>
          stallTrailingSync && is3x3 && tookCraftResult && pkt.mode === 5 && pkt.stateId === -1,
        onPacket: (name, pkt) => {
          if (name === 'close_window' && pkt.windowId === 1) closeWindow1Calls.push(pkt);
          if (name === 'window_click' && pkt.windowId === 1 && pkt.slot === 0 && pkt.mode === 0) {
            tookCraftResult = true;
          }
          if (
            mode === 'halt' &&
            stallTrailingSync &&
            name === 'window_click' &&
            pkt.windowId === 1 &&
            tookCraftResult &&
            pkt.mode === 5 &&
            pkt.stateId === -1
          ) {
            setTimeout(() => {
              alive = false;
            }, 30);
          }
        },
      },
    );

    const run1 = await craftItem(wrapProxy(sim.adapted))(
      { itemName: 'wooden_pickaxe', count: 1, tablePos: { x: 2, y: 64, z: 0 } },
      {
        remainingMs: mode === 'timeout' ? 320 : 1800,
        now: Date.now(),
        checkAlive: () => (alive ? { ok: true } : { ok: false, reason: 'halted' }),
      },
    );
    assert.equal(run1.outcome, mode === 'timeout' ? 'timeout' : 'interrupted', JSON.stringify(run1));
    assert.equal(sim.bot.currentWindow, null);
    assert.equal(closeWindow1Calls.length, 1, `windowId=1 只能关闭一次，实际 ${closeWindow1Calls.length}`);

    const canary = sim.bot.inventory.items().find((it) => it.name === 'cobblestone');
    assert.ok(canary);
    await sim.bot.tossStack(canary);
    assert.equal(sim.bot.inventory.count(mcData.itemsByName.cobblestone.id, null), 0);

    stallTrailingSync = false;
    alive = true;
    const follow2x2 = await craftItem(wrapProxy(sim.adapted))(
      { itemName: 'spruce_planks', count: 4 },
      ctxOk(),
    );
    assert.equal(follow2x2.outcome, 'success', `尾随 _syncWindow ${mode} 后 2x2 必须立即成功: ${JSON.stringify(follow2x2)}`);
    const follow3x3 = await craftItem(wrapProxy(sim.adapted))(
      { itemName: 'wooden_pickaxe', count: 1, tablePos: { x: 2, y: 64, z: 0 } },
      ctxOk(),
    );
    assert.equal(follow3x3.outcome, 'success', `尾随 _syncWindow ${mode} 后 3x3 windowCraftingTable 必须已清理: ${JSON.stringify(follow3x3)}`);
  }

  // 9c. 2x2 bot.inventory updateSlot:0 挂起：超时及 halt() 均立即退场释放 guards，tossStack 不抛 craft_aborted 且 halt 期间零多余 sync 包
  for (const mode of ['timeout', 'halt']) {
    let stall2x2 = true;
    let alive = true;
    let haltScheduled = false;
    let syncAtHalt = 0;
    let window5Syncs = 0;
    const sim = makeSim1211CraftBot(
      { spruce_log: 6, cobblestone: 1 },
      {
        shouldStallPacket: (_name, pkt, is3x3) =>
          stall2x2 && !is3x3 && (pkt.slot === 1 || pkt.slot === 4 || (pkt.mode === 5 && pkt.stateId === -1)),
        onPacket: (name, pkt) => {
          if (name === 'window_click' && pkt.windowId === 0 && pkt.mode === 5 && pkt.stateId === -1) {
            window5Syncs += 1;
          }
          if (
            mode === 'halt' &&
            stall2x2 &&
            !haltScheduled &&
            name === 'window_click' &&
            pkt.windowId === 0 &&
            (pkt.slot === 1 || pkt.slot === 4)
          ) {
            haltScheduled = true;
            setTimeout(() => {
              syncAtHalt = window5Syncs;
              alive = false;
            }, 60);
          }
        },
      },
    );

    const run1 = await craftItem(wrapProxy(sim.adapted))(
      { itemName: 'spruce_planks', count: 4 },
      {
        remainingMs: mode === 'timeout' ? 220 : 1200,
        now: Date.now(),
        checkAlive: () => (alive ? { ok: true } : { ok: false, reason: 'halted' }),
      },
    );
    assert.equal(run1.outcome, mode === 'timeout' ? 'timeout' : 'interrupted', JSON.stringify(run1));
    if (mode === 'halt') {
      assert.equal(window5Syncs, syncAtHalt, 'halt 中断 2x2 后不得继续发送 mode:5 _syncWindow 包');
    }

    const canary = sim.bot.inventory.items().find((it) => it.name === 'cobblestone');
    assert.ok(canary);
    await sim.bot.tossStack(canary);
    assert.equal(sim.bot.inventory.count(mcData.itemsByName.cobblestone.id, null), 0);

    stall2x2 = false;
    alive = true;
    const follow2x2 = await craftItem(wrapProxy(sim.adapted))(
      { itemName: 'spruce_planks', count: 4 },
      ctxOk(),
    );
    assert.equal(follow2x2.outcome, 'success', `2x2 ${mode} 后后续合成必须立即成功: ${JSON.stringify(follow2x2)}`);
  }
});

console.log('');
if (failures > 0) {
  console.error(`FAIL ${failures} / ${checks}`);
  process.exit(1);
}
console.log(`PASS ${checks}`);
