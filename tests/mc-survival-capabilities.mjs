/**
 * MC39 专项测试：补全的 MC 1.21.1 全量生存/交互/工作站/交易/展示/书籍/坐骑/鞘翅能力回归。
 *
 * 覆盖：
 *   T1. useHeldItem + elytraGlide + use_item（开空地图->filled_map、喝牛奶/药水、投雪球/珍珠、长按望远镜、鞘翅滑翔与烟花推进）
 *   T2. placeHangingEntity + decorate_wall + use_item_on_block（item_frame/glow_item_frame/painting 走 activateBlock 而非 placeEntity/placeBlock、armor_stand、挂图旋转、唱片机插拔）
 *   T3. tradeVillager + trade_villager（villager 走 openVillager，wandering_trader 严禁走 openVillager 而走 openEntity+trade_list+select_trade，及禁售/缺绿宝石护栏）
 *   T4. useWorkstation + use_workstation（全部 7 种工作站：cartography_table/enchanting_table/grindstone/brewing_stand/stonecutter/smithing_table/loom）
 *   T5. writeBook + write_book（write/sign 传递完整背包槽位 0..44、read 1.21.1 componentMap 书与 lectern 讲台书）
 *   T6. P2 增强与契约（ender_chest/shulker_box、steerMount/ride_vehicle 骑马跳跃、useItemOnBlock 拴绳拴栅栏/堆肥桶/炼药锅、5 个新内置脚本静态校验 + meta 一致性）
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  BUILTIN_BEHAVIOR_METAS,
  BUILTIN_BEHAVIOR_NAMES,
  WorkerScriptRunner,
  elytraGlide,
  loadBuiltinBehaviorCode,
  placeHangingEntity,
  steerMount,
  tradeVillager,
  useHeldItem,
  useItemOnBlock,
  useWorkstation,
  writeBook,
} from '../dist/index.js';
import { run as runUseItem } from '../dist/builtin-behaviors/use_item.js';
import { run as runDecorateWall } from '../dist/builtin-behaviors/decorate_wall.js';
import { run as runTradeVillager } from '../dist/builtin-behaviors/trade_villager.js';
import { run as runUseWorkstation } from '../dist/builtin-behaviors/use_workstation.js';
import { run as runWriteBook } from '../dist/builtin-behaviors/write_book.js';
import { run as runUseItemOnBlock } from '../dist/builtin-behaviors/use_item_on_block.js';
import { run as runRideVehicle } from '../dist/builtin-behaviors/ride_vehicle.js';
import { run as runStoreOrFetchChest } from '../dist/builtin-behaviors/store_or_fetch_chest.js';
import { placeBlock } from '../dist/primitives/world.js';

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

function makeCtx(remainingMs = 10_000) {
  return {
    signal: new AbortController().signal,
    remainingMs,
    checkAlive: () => ({ ok: true }),
  };
}

function makeBlock(name, x, y, z, extra = {}) {
  return {
    name,
    diggable: true,
    boundingBox: 'block',
    position: { x, y, z },
    ...extra,
  };
}

function makeInventory(slotMap = {}) {
  const slots = new Array(46).fill(null);
  for (const [k, v] of Object.entries(slotMap)) {
    const idx = Number(k);
    slots[idx] = v ? { ...v, slot: idx } : null;
  }
  return {
    slots,
    items: () => slots.filter((x) => x !== null && (x.count ?? 0) > 0),
    emptySlotCount: () => slots.slice(9, 45).filter((x) => x === null).length,
  };
}

function makeMockWindow(winId, invStart, invEnd, initSlots = {}, clickHandler) {
  const win = new EventEmitter();
  win.id = winId;
  win.inventoryStart = invStart;
  win.inventoryEnd = invEnd;
  win.slots = new Array(invEnd).fill(null);
  for (const [k, v] of Object.entries(initSlots)) {
    win.slots[Number(k)] = v ? { ...v } : null;
  }
  win.selectedItem = null;
  win.closed = false;
  win.close = () => {
    win.closed = true;
  };
  win.onClick = clickHandler ?? null;
  return win;
}

function wireSimpleClickWindow(bot, getWin, onAfterClick) {
  bot.clickWindow = async (slot, button, mode) => {
    const win = getWin();
    assert.ok(win, 'clickWindow called without active window');
    if (mode !== 0) return;
    const cur = win.selectedItem;
    const target = win.slots[slot];
    if (button === 0) {
      win.selectedItem = target ? { ...target } : null;
      win.slots[slot] = cur ? { ...cur } : null;
    } else if (button === 1 && cur && cur.count > 0) {
      if (!target) {
        win.slots[slot] = { ...cur, count: 1 };
      } else if (target.name === cur.name) {
        win.slots[slot] = { ...target, count: target.count + 1 };
      }
      cur.count -= 1;
      if (cur.count <= 0) win.selectedItem = null;
    }
    if (typeof win.onClick === 'function') {
      win.onClick(slot, button, win);
    }
    if (typeof onAfterClick === 'function') {
      onAfterClick(slot, button, win);
    }
    win.emit(`updateSlot:${slot}`, target, win.slots[slot]);
  };
}

// -------------------------------------------------------------------------
// T1. useHeldItem + elytraGlide + use_item
// -------------------------------------------------------------------------
await test('T1. useHeldItem 开空地图/喝牛奶/扔雪球/望远镜 + elytraGlide', async () => {
  const inv = makeInventory({
    36: { name: 'map', count: 1 },
    37: { name: 'milk_bucket', count: 1 },
    38: { name: 'snowball', count: 4 },
    39: { name: 'spyglass', count: 1 },
    40: { name: 'firework_rocket', count: 3 },
    41: { name: 'elytra', count: 1, maxDurability: 432, durabilityUsed: 10 },
  });
  let held = inv.slots[36];
  const calls = [];
  const bot = {
    entity: { id: 1, position: { x: 0.5, y: 70, z: 0.5 }, onGround: true, isInWater: false, yaw: 0 },
    inventory: inv,
    get heldItem() { return held; },
    equip: async (item, dest) => {
      if (dest === 'torso') {
        inv.slots[6] = { ...item, slot: 6 };
        inv.slots[item.slot] = null;
        return;
      }
      held = item;
      calls.push(`equip:${item.name}:${dest}`);
    },
    itemByName: (name) => inv.items().find((it) => it.name === name) ?? null,
    activateItem: (offHand) => {
      calls.push(`activate:${held?.name}:${offHand}`);
      if (held?.name === 'map') {
        inv.slots[36] = null;
        inv.slots[42] = { name: 'filled_map', count: 1, slot: 42 };
        held = null;
      } else if (held?.name === 'snowball') {
        held.count -= 1;
      }
    },
    deactivateItem: () => calls.push('deactivate'),
    consume: async () => {
      calls.push(`consume:${held?.name}`);
      inv.slots[37] = { name: 'bucket', count: 1, slot: 37 };
      held = inv.slots[37];
    },
    setControlState: (k, v) => {
      calls.push(`ctrl:${k}:${v}`);
      if (k === 'jump' && v) bot.entity.onGround = false;
    },
    look: async (y, p) => calls.push(`look:${y.toFixed(2)}:${p.toFixed(2)}`),
    elytraFly: async () => {
      calls.push('elytraFly');
    },
  };

  // 1a. 打开空地图 -> 获得 filled_map
  const mapRes = await useHeldItem(bot)({ itemName: 'map' }, makeCtx());
  assert.equal(mapRes.outcome, 'success');
  assert.equal(mapRes.output.createdItem, 'filled_map');
  assert.equal(mapRes.output.consumed, 1);

  // 1b. 喝牛奶 -> consume
  const milkRes = await useHeldItem(bot)({ itemName: 'milk_bucket' }, makeCtx());
  assert.equal(milkRes.outcome, 'success');
  assert.equal(milkRes.output.mode, 'drink');
  assert.ok(calls.includes('consume:milk_bucket'));

  // 1c. 扔雪球
  const snowRes = await useHeldItem(bot)({ itemName: 'snowball' }, makeCtx());
  assert.equal(snowRes.outcome, 'success');
  assert.equal(snowRes.output.consumed, 1);

  // 1d. 望远镜长按 holdMs=60
  const spyRes = await useHeldItem(bot)({ itemName: 'spyglass', holdMs: 60 }, makeCtx());
  assert.equal(spyRes.outcome, 'success');
  assert.equal(spyRes.output.mode, 'hold');

  // 1e. 鞘翅滑翔（自动穿胸甲 + 起跳离地 + 烟花推进）
  const glideRes = await elytraGlide(bot)({ direction: { dx: 1, dz: 0 }, useFirework: true, fireworkCount: 1, durationMs: 500 }, makeCtx());
  assert.equal(glideRes.outcome, 'success');
  assert.equal(glideRes.output.fireworksUsed, 1);
  assert.ok(calls.includes('elytraFly'));
  assert.ok(calls.includes('activate:firework_rocket:false'));

  // 1f. use_item 行为路由中文别名 & glide 模式
  const bCalls = [];
  const fakeApi = {
    aborted: false,
    actions: {
      useHeldItem: async (a) => { bCalls.push(['use', a]); return { ok: true, outcome: 'success', ...a }; },
      elytraGlide: async (a) => { bCalls.push(['glide', a]); return { ok: true, outcome: 'success', ...a }; },
    },
  };
  const r1 = await runUseItem(fakeApi, { itemName: '空地图', count: 2 });
  assert.equal(r1.ok, true);
  assert.equal(r1.usedCount, 2);
  assert.equal(bCalls[0][1].itemName, 'map');
  const r2 = await runUseItem(fakeApi, { mode: 'glide', direction: '东' });
  assert.equal(r2.ok, true);
  assert.equal(bCalls[2][0], 'glide');
});

// -------------------------------------------------------------------------
// T2. placeHangingEntity + decorate_wall + use_item_on_block 路由
// -------------------------------------------------------------------------
await test('T2. placeHangingEntity 走 activateBlock 避开 placeEntity/placeBlock 陷阱 + decorate_wall', async () => {
  const inv = makeInventory({
    36: { name: 'item_frame', count: 2 },
    37: { name: 'glow_item_frame', count: 1 },
    38: { name: 'painting', count: 1 },
    39: { name: 'armor_stand', count: 1 },
  });
  let held = inv.slots[36];
  const entities = {};
  const calls = [];
  let nextEid = 100;

  const bot = {
    entity: { position: { x: 0.5, y: 64, z: 0.5 } },
    entities,
    inventory: inv,
    get heldItem() { return held; },
    itemByName: (name) => inv.items().find((it) => it.name === name) ?? null,
    equip: async (item) => { held = item; },
    blockAt: (pos) => makeBlock('stone', pos.x, pos.y, pos.z),
    lookAt: async () => {},
    placeBlock: async () => { throw new Error('MUST NOT call placeBlock for hanging entities!'); },
    placeEntity: async (ref, face) => {
      calls.push(`placeEntity:${held?.name}:${face.x},${face.y},${face.z}`);
      if (held?.name !== 'armor_stand') {
        throw new Error(`Mineflayer placeEntity crashes on ${held?.name}!`);
      }
      const id = nextEid++;
      entities[String(id)] = { id, name: 'armor_stand', position: { x: ref.position.x + 0.5, y: ref.position.y + 1, z: ref.position.z + 0.5 } };
      inv.slots[39] = null;
    },
    activateBlock: async (ref, face) => {
      const name = held?.name;
      calls.push(`activateBlock:${name}:${face.x},${face.y},${face.z}`);
      const id = nextEid++;
      entities[String(id)] = { id, name, position: { x: ref.position.x + face.x + 0.5, y: ref.position.y + face.y + 0.5, z: ref.position.z + face.z + 0.5 } };
      const slotItem = inv.items().find((it) => it.name === name);
      if (slotItem) slotItem.count -= 1;
    },
  };

  // item_frame 必须走 activateBlock
  const fRes = await placeHangingEntity(bot)({ itemName: 'item_frame', position: { x: 2, y: 65, z: 0 }, face: 'west' }, makeCtx());
  assert.equal(fRes.outcome, 'success');
  assert.equal(fRes.output.entityName, 'item_frame');
  assert.ok(calls.includes('activateBlock:item_frame:-1,0,0'));

  // painting 在顶面应拒绝
  const badPaint = await placeHangingEntity(bot)({ itemName: 'painting', position: { x: 2, y: 64, z: 0 }, face: 'top' }, makeCtx());
  assert.equal(badPaint.outcome, 'failure');
  assert.equal(badPaint.reason, 'painting_requires_wall_face');

  // painting 在墙面成功
  const pRes = await placeHangingEntity(bot)({ itemName: 'painting', position: { x: 2, y: 65, z: 0 }, face: 'west' }, makeCtx());
  assert.equal(pRes.outcome, 'success');
  assert.ok(calls.includes('activateBlock:painting:-1,0,0'));

  // armor_stand 走 placeEntity
  const aRes = await placeHangingEntity(bot)({ itemName: 'armor_stand', position: { x: 1, y: 63, z: 0 }, face: 'top' }, makeCtx());
  assert.equal(aRes.outcome, 'success');
  assert.ok(calls.includes('placeEntity:armor_stand:0,1,0'));

  // decorate_wall place + displayItem 连招 & rotate & jukebox
  const dLog = [];
  const dApi = {
    aborted: false,
    sense: {
      vitals: async () => ({ position: { x: 0.5, y: 64, z: 0.5 } }),
      findUtilityBlock: async () => ({ found: true, position: { x: 1, y: 64, z: 1 } }),
      observe: async () => ({ entities: [{ id: 55, name: 'item_frame', position: { x: 2, y: 65, z: 0 }, distance: 1.5 }] }),
    },
    actions: {
      moveNear: async () => ({ ok: true, outcome: 'success' }),
      placeHangingEntity: async (a) => { dLog.push(['placeHanging', a]); return { ok: true, outcome: 'success', entityId: 77 }; },
      interactEntity: async (a) => { dLog.push(['interactEntity', a]); return { ok: true, outcome: 'success' }; },
      useItemOnBlock: async (a) => { dLog.push(['useItemOnBlock', a]); return { ok: true, outcome: 'success' }; },
      activateBlock: async (a) => { dLog.push(['activateBlock', a]); return { ok: true, outcome: 'success' }; },
    },
  };
  const dr1 = await runDecorateWall(dApi, { mode: 'place', itemName: '荧光展示框', displayItem: '地图', position: { x: 2, y: 65, z: 0 }, face: 'west' });
  assert.equal(dr1.ok, true);
  assert.equal(dr1.status, 'placed_and_displayed');
  assert.equal(dLog[0][1].itemName, 'glow_item_frame');
  assert.equal(dLog[1][1].itemName, 'filled_map');

  const dr2 = await runDecorateWall(dApi, { mode: 'rotate', rotations: 3 });
  assert.equal(dr2.ok, true);
  assert.equal(dr2.rotated, 3);

  const dr3 = await runDecorateWall(dApi, { mode: 'jukebox', itemName: 'music_disc_cat' });
  assert.equal(dr3.ok, true);
  assert.equal(dLog.at(-1)[0], 'useItemOnBlock');

  // use_item_on_block 自动将 item_frame 路由到 placeHangingEntity
  const uRes = await runUseItemOnBlock(dApi, { itemName: 'item_frame', position: { x: 2, y: 65, z: 0 }, face: 'west' });
  assert.equal(uRes.ok, true);
  assert.equal(uRes.usedCount, 1);
});

// -------------------------------------------------------------------------
// T3. tradeVillager + trade_villager（villager 与 wandering_trader 双路径）
// -------------------------------------------------------------------------
await test('T3. tradeVillager 同时支持 villager 与 wandering_trader（不误调 openVillager）', async () => {
  const client = new EventEmitter();
  const packets = [];
  client.write = (name, data) => {
    packets.push({ name, data });
    if (name === 'select_trade' && activeWin) {
      activeWin.slots[2] = { name: 'blue_ice', count: 1 };
      activeWin.emit('updateSlot:2', null, activeWin.slots[2]);
    }
  };

  let activeWin = null;
  let openVillagerCalls = 0;
  let openEntityCalls = 0;
  let tradedArgs = null;

  const inv = makeInventory({
    36: { name: 'emerald', count: 10 },
    37: { name: 'paper', count: 24 },
  });
  const villagerEnt = { id: 10, type: 'mob', name: 'villager', position: { x: 1, y: 64, z: 0 } };
  const traderEnt = { id: 20, type: 'mob', name: 'wandering_trader', position: { x: 1.5, y: 64, z: 0 } };

  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    entities: { 10: villagerEnt, 20: traderEnt },
    entityById: (id) => ({ 10: villagerEnt, 20: traderEnt })[id] ?? null,
    inventory: inv,
    _client: client,
    registry: { items: { 100: { name: 'emerald' }, 101: { name: 'blue_ice' } } },
    openVillager: async (ent) => {
      openVillagerCalls += 1;
      if (ent.name === 'wandering_trader') {
        throw new Error('openVillager MUST NOT be called on wandering_trader!');
      }
      const w = makeMockWindow(5, 3, 39, {});
      w.trades = [
        { inputItem1: { name: 'paper', count: 24 }, outputItem: { name: 'emerald', count: 1 }, realPrice: 24, nbTradeUses: 0, maximumNbTradeUses: 12, tradeDisabled: false },
        { inputItem1: { name: 'emerald', count: 50 }, outputItem: { name: 'diamond_sword', count: 1 }, realPrice: 50, nbTradeUses: 0, maximumNbTradeUses: 3, tradeDisabled: false },
      ];
      activeWin = w;
      return w;
    },
    trade: async (_win, idx, times) => {
      tradedArgs = { idx, times };
    },
    openEntity: async (ent) => {
      openEntityCalls += 1;
      assert.equal(ent.name, 'wandering_trader');
      const w = makeMockWindow(6, 3, 39, { 30: { name: 'emerald', count: 10 } });
      activeWin = w;
      setTimeout(() => {
        client.emit('trade_list', {
          trades: [
            { inputItem1: { itemId: 100, itemCount: 3 }, outputItem: { itemId: 101, itemCount: 1 }, nbTradeUses: 0, maximumNbTradeUses: 6, tradeDisabled: false },
            { inputItem1: { itemId: 100, itemCount: 5 }, outputItem: { itemId: 101, itemCount: 1 }, nbTradeUses: 6, maximumNbTradeUses: 6, tradeDisabled: true },
          ],
        });
      }, 15);
      return w;
    },
  };
  wireSimpleClickWindow(bot, () => activeWin);

  // 村民 inspect + trade
  const vInsp = await tradeVillager(bot)({ mode: 'inspect', handle: 10 }, makeCtx());
  assert.equal(vInsp.outcome, 'success');
  assert.equal(vInsp.output.tradeCount, 2);
  assert.equal(vInsp.output.trades[0].affordable, true);
  assert.equal(vInsp.output.trades[1].affordable, false);

  const vTrade = await tradeVillager(bot)({ mode: 'trade', handle: 10, wantOutput: 'emerald', count: 1 }, makeCtx());
  assert.equal(vTrade.outcome, 'success');
  assert.deepEqual(tradedArgs, { idx: 0, times: 1 });

  // 买不起的交易应拦截
  const vFail = await tradeVillager(bot)({ mode: 'trade', handle: 10, tradeIndex: 1 }, makeCtx());
  assert.equal(vFail.outcome, 'failure');
  assert.equal(vFail.reason, 'insufficient_trade_items');

  // 流浪商人走 openEntity + trade_list + select_trade，绝不调 openVillager
  const prevOpenV = openVillagerCalls;
  const tInsp = await tradeVillager(bot)({ mode: 'inspect', handle: 20 }, makeCtx());
  assert.equal(tInsp.outcome, 'success');
  assert.equal(openVillagerCalls, prevOpenV);
  assert.equal(openEntityCalls, 1);
  assert.equal(tInsp.output.trades[0].output.name, 'blue_ice');

  const tDis = await tradeVillager(bot)({ mode: 'trade', handle: 20, tradeIndex: 1 }, makeCtx());
  assert.equal(tDis.outcome, 'failure');
  assert.equal(tDis.reason, 'trade_disabled');

  const tTrade = await tradeVillager(bot)({ mode: 'trade', handle: 20, wantOutput: 'blue_ice', count: 1 }, makeCtx());
  assert.equal(tTrade.outcome, 'success');
  assert.equal(tTrade.output.outputItem, 'blue_ice');
  assert.ok(packets.some((p) => p.name === 'select_trade' && p.data.slot === 0));

  // behavior 封装校验
  const tbRes = await runTradeVillager({
    aborted: false,
    sense: { observe: async () => ({ entities: [{ id: 20, name: 'wandering_trader', position: { x: 1, y: 64, z: 0 }, distance: 1 }] }), vitals: async () => ({ position: { x: 0, y: 64, z: 0 } }) },
    actions: { moveNear: async () => ({ ok: true }), tradeVillager: async (a) => ({ ok: true, outcome: 'success', ...a }) },
  }, { mode: 'trade', species: '流浪商人', wantOutput: 'blue_ice' });
  assert.equal(tbRes.ok, true);
  assert.equal(tbRes.species, 'wandering_trader');
});

// -------------------------------------------------------------------------
// T4. useWorkstation（全部 7 种工作站）
// -------------------------------------------------------------------------
await test('T4. useWorkstation 覆盖全部 7 种功能工作站', async () => {
  let activeWin = null;
  const blocks = new Map([
    ['2,64,0', makeBlock('cartography_table', 2, 64, 0)],
    ['2,64,1', makeBlock('enchanting_table', 2, 64, 1)],
    ['2,64,2', makeBlock('grindstone', 2, 64, 2)],
    ['2,64,3', makeBlock('brewing_stand', 2, 64, 3)],
    ['2,64,4', makeBlock('stonecutter', 2, 64, 4)],
    ['2,64,5', makeBlock('smithing_table', 2, 64, 5)],
    ['2,64,6', makeBlock('loom', 2, 64, 6)],
  ]);
  const client = new EventEmitter();
  let curStation = '';
  client.write = (name, data) => {
    if (name === 'enchant_item' && activeWin) {
      if (curStation === 'stonecutter') {
        const outputs = ['stone_slab', 'stone_stairs', 'stone_bricks', 'stone_brick_stairs'];
        const outName = outputs[data.enchantment];
        if (outName) {
          activeWin.slots[1] = { name: outName, count: 1 };
          activeWin.emit('updateSlot:1', null, activeWin.slots[1]);
        }
      } else if (curStation === 'loom') {
        activeWin.slots[3] = { name: 'white_banner', count: 1 };
        activeWin.emit('updateSlot:3', null, activeWin.slots[3]);
      }
    }
  };

  let curInv = makeInventory({ 36: { name: 'lapis_lazuli', count: 16 } });
  const bot = {
    entity: { position: { x: 0.5, y: 64, z: 3 } },
    experience: { level: 30 },
    game: { gameMode: 'survival' },
    get inventory() { return curInv; },
    _client: client,
    registry: { enchantments: { 16: { id: 16, name: 'sharpness' } } },
    blockAt: (p) => blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? null,
    lookAt: async () => {},
    openEnchantmentTable: async () => {
      curStation = 'enchanting_table';
      const w = makeMockWindow(11, 2, 38, {
        2: { name: 'iron_sword', count: 1 },
        3: { name: 'lapis_lazuli', count: 16 },
      });
      w.ready = false;
      w.enchantments = [];
      w.putTargetItem = async () => {
        w.slots[0] = { name: 'iron_sword', count: 1 };
        w.ready = true;
        w.enchantments = [
          { level: 7, expected: { enchant: 16, level: 1 } },
          { level: 15, expected: { enchant: 16, level: 2 } },
          { level: 30, expected: { enchant: 16, level: 3 } },
        ];
      };
      w.putLapis = async () => { w.slots[1] = { name: 'lapis_lazuli', count: 3 }; };
      w.takeTargetItem = async () => { const it = w.slots[0]; w.slots[0] = null; return it; };
      w.enchant = async (idx) => {
        assert.equal(idx, 2);
        w.slots[0] = { name: 'iron_sword', count: 1, enchants: [{ name: 'sharpness', lvl: 4 }] };
        return w.slots[0];
      };
      activeWin = w;
      return w;
    },
    openBlock: async (blk) => {
      curStation = blk.name;
      if (blk.name === 'cartography_table') {
        const w = makeMockWindow(10, 3, 39, {
          3: { name: 'filled_map', count: 1 },
          4: { name: 'paper', count: 8 },
          5: { name: 'map', count: 2 },
          6: { name: 'glass_pane', count: 2 },
        }, (_s, _b, win) => {
          if (win.slots[0]?.name === 'filled_map' && win.slots[1]) {
            win.slots[2] = { name: 'filled_map', count: win.slots[1].name === 'map' ? 2 : 1 };
          }
        });
        activeWin = w;
        return w;
      }
      if (blk.name === 'grindstone') {
        const w = makeMockWindow(12, 3, 39, {
          3: { name: 'iron_pickaxe', count: 1 },
          4: { name: 'iron_pickaxe', count: 1 },
        }, (_s, _b, win) => {
          if (win.slots[0]) win.slots[2] = { name: 'iron_pickaxe', count: 1 };
        });
        activeWin = w;
        return w;
      }
      if (blk.name === 'brewing_stand') {
        const w = makeMockWindow(13, 5, 41, {
          5: { name: 'potion', count: 1 },
          6: { name: 'potion', count: 1 },
          7: { name: 'nether_wart', count: 4 },
          8: { name: 'blaze_powder', count: 8 },
        });
        activeWin = w;
        return w;
      }
      if (blk.name === 'stonecutter') {
        const w = makeMockWindow(14, 2, 38, {
          2: { name: 'stone_bricks', count: 4 },
        });
        activeWin = w;
        return w;
      }
      if (blk.name === 'smithing_table') {
        const w = makeMockWindow(15, 4, 40, {
          4: { name: 'netherite_upgrade_smithing_template', count: 1 },
          5: { name: 'diamond_pickaxe', count: 1 },
          6: { name: 'netherite_ingot', count: 1 },
        }, (_s, _b, win) => {
          if (win.slots[0] && win.slots[1] && win.slots[2]) {
            win.slots[3] = { name: 'netherite_pickaxe', count: 1 };
          }
        });
        activeWin = w;
        return w;
      }
      // loom
      const w = makeMockWindow(16, 4, 40, {
        4: { name: 'white_banner', count: 1 },
        5: { name: 'blue_dye', count: 2 },
      });
      activeWin = w;
      return w;
    },
  };
  wireSimpleClickWindow(bot, () => activeWin);

  // 1. 制图台 expand / clone / lock
  for (const mode of ['expand', 'clone', 'lock']) {
    const r = await useWorkstation(bot)({ station: 'cartography_table', mode, position: { x: 2, y: 64, z: 0 } }, makeCtx());
    assert.equal(r.outcome, 'success', `cartography ${mode}`);
    assert.equal(r.output.resultItem, 'filled_map');
  }

  // 2. 附魔台 inspect & enchant + insufficient_xp
  const eInsp = await useWorkstation(bot)({ station: 'enchanting', mode: 'inspect', position: { x: 2, y: 64, z: 1 }, itemName: 'iron_sword' }, makeCtx());
  assert.equal(eInsp.outcome, 'success');
  assert.equal(eInsp.output.options.length, 3);
  assert.equal(eInsp.output.options[2].clueEnchant, 'sharpness');

  const eDo = await useWorkstation(bot)({ station: 'enchanting_table', mode: 'enchant', position: { x: 2, y: 64, z: 1 }, itemName: 'iron_sword', choice: 2 }, makeCtx());
  assert.equal(eDo.outcome, 'success');
  assert.equal(eDo.output.choice, 2);

  bot.experience.level = 1;
  const eNoXp = await useWorkstation(bot)({ station: 'enchanting_table', mode: 'enchant', position: { x: 2, y: 64, z: 1 }, itemName: 'iron_sword', choice: 2 }, makeCtx());
  assert.equal(eNoXp.outcome, 'failure');
  assert.equal(eNoXp.reason, 'insufficient_xp');
  bot.experience.level = 30;

  // 3. 砂轮 disenchant & repair
  const g1 = await useWorkstation(bot)({ station: 'grindstone', mode: 'disenchant', position: { x: 2, y: 64, z: 2 }, itemName: 'iron_pickaxe' }, makeCtx());
  assert.equal(g1.outcome, 'success');
  const g2 = await useWorkstation(bot)({ station: 'grindstone', mode: 'repair', position: { x: 2, y: 64, z: 2 }, itemName: 'iron_pickaxe' }, makeCtx());
  assert.equal(g2.outcome, 'success');

  // 4. 酿造台 load / inspect / take
  const bLoad = await useWorkstation(bot)({ station: 'brewing_stand', mode: 'load', position: { x: 2, y: 64, z: 3 }, itemName: 'potion', secondItem: 'nether_wart', count: 2 }, makeCtx());
  assert.equal(bLoad.outcome, 'success');
  assert.equal(bLoad.output.loadedBottles, 2);
  assert.equal(bLoad.output.loadedIngredient, true);
  assert.equal(bLoad.output.loadedFuel, true);

  // 5. 切石机 wantOutput 扫描 enchant_item
  const scRes = await useWorkstation(bot)({ station: 'stonecutter', position: { x: 2, y: 64, z: 4 }, itemName: 'stone_bricks', wantOutput: 'stone_brick_stairs', count: 2 }, makeCtx());
  assert.equal(scRes.outcome, 'success');
  assert.equal(scRes.output.resultItem, 'stone_brick_stairs');
  assert.equal(scRes.output.recipeIndex, 3);

  // 6. 锻造台 4 槽 upgrade
  const smRes = await useWorkstation(bot)({ station: 'smithing_table', mode: 'upgrade', position: { x: 2, y: 64, z: 5 }, itemName: 'diamond_pickaxe' }, makeCtx());
  assert.equal(smRes.outcome, 'success');
  assert.equal(smRes.output.resultItem, 'netherite_pickaxe');

  // 7. 织布机 pattern
  const lmRes = await useWorkstation(bot)({ station: 'loom', position: { x: 2, y: 64, z: 6 }, itemName: 'white_banner', secondItem: 'blue_dye', patternIndex: 2 }, makeCtx());
  assert.equal(lmRes.outcome, 'success');
  assert.equal(lmRes.output.patternIndex, 2);

  // behavior 中文别名校验
  const wbRes = await runUseWorkstation({
    aborted: false,
    sense: { findUtilityBlock: async () => ({ found: true, position: { x: 2, y: 64, z: 0 } }), vitals: async () => ({ position: { x: 0, y: 64, z: 0 } }) },
    actions: { moveNear: async () => ({ ok: true }), useWorkstation: async (a) => ({ ok: true, outcome: 'success', ...a }) },
  }, { station: '制图台', mode: 'expand' });
  assert.equal(wbRes.ok, true);
  assert.equal(wbRes.station, 'cartography_table');
});

// -------------------------------------------------------------------------
// T5. writeBook + write_book（write/sign 槽位 0..44 + read componentMap & lectern）
// -------------------------------------------------------------------------
await test('T5. writeBook 支持 write/sign（完整槽位号）与 read（背包组件 + 讲台）', async () => {
  const componentMap = new Map([
    ['written_book_content', { title: { raw: '冒险日志' }, author: 'Shike', pages: [{ raw: '第一页' }, { raw: '第二页' }] }],
  ]);
  const inv = makeInventory({
    12: { name: 'writable_book', count: 1 },
    20: { name: 'written_book', count: 1, componentMap },
  });
  let writeCall = null;
  let signCall = null;
  const bot = {
    username: 'Shike',
    entity: { position: { x: 0.5, y: 64, z: 0.5 } },
    inventory: inv,
    blockAt: (p) => (Math.floor(p.x) === 2 && Math.floor(p.y) === 64 && Math.floor(p.z) === 0 ? makeBlock('lectern', 2, 64, 0) : null),
    openBlock: async () => makeMockWindow(20, 1, 37, { 0: { name: 'written_book', count: 1, componentMap } }),
    writeBook: async (slot, pages) => { writeCall = { slot, pages }; },
    signBook: async (slot, pages, author, title) => { signCall = { slot, pages, author, title }; },
  };

  const wRes = await writeBook(bot)({ mode: 'write', pages: ['你好世界'] }, makeCtx());
  assert.equal(wRes.outcome, 'success');
  assert.equal(writeCall.slot, 12, '必须传完整背包槽位 12 而非快捷栏 0..8');

  const sRes = await writeBook(bot)({ mode: 'sign', text: '页一\n---\n页二', title: '小猫日记' }, makeCtx());
  assert.equal(sRes.outcome, 'success');
  assert.equal(signCall.slot, 12);
  assert.deepEqual(signCall.pages, ['页一', '页二']);
  assert.equal(signCall.title, '小猫日记');

  const rInv = await writeBook(bot)({ mode: 'read' }, makeCtx());
  assert.equal(rInv.outcome, 'success');
  assert.equal(rInv.output.source, 'inventory');
  assert.equal(rInv.output.title, '冒险日志');
  assert.deepEqual(rInv.output.pages, ['第一页', '第二页']);

  const rLec = await writeBook(bot)({ mode: 'read', position: { x: 2, y: 64, z: 0 } }, makeCtx());
  assert.equal(rLec.outcome, 'success');
  assert.equal(rLec.output.source, 'lectern');
  assert.equal(rLec.output.author, 'Shike');

  const bRes = await runWriteBook({
    aborted: false,
    sense: { inventory: async () => ({ items: [] }), findUtilityBlock: async () => ({ found: true, position: { x: 2, y: 64, z: 0 } }), vitals: async () => ({ position: { x: 0, y: 64, z: 0 } }) },
    actions: { moveNear: async () => ({ ok: true }), writeBook: async (a) => ({ ok: true, outcome: 'success', ...a }) },
  }, { mode: 'read' });
  assert.equal(bRes.ok, true);
  assert.deepEqual(bRes.position, { x: 2, y: 64, z: 0 });
});

// -------------------------------------------------------------------------
// T6. P2 增强与全部 5 个新行为脚本沙箱契约/meta 严格一致性校验
// -------------------------------------------------------------------------
await test('T6. P2 升级（ender_chest / steerMount / lead on fence）与 5 新脚本沙箱校验', async () => {
  // 6a. store_or_fetch_chest 支持 containerKind: 'ender_chest'
  const seenKinds = [];
  const chestRes = await runStoreOrFetchChest({
    aborted: false,
    sense: {
      vitals: async () => ({ position: { x: 0, y: 64, z: 0 } }),
      findUtilityBlock: async (a) => {
        seenKinds.push(a.kind);
        return a.kind === 'ender_chest' ? { found: true, position: { x: 2, y: 64, z: 0 } } : { found: false };
      },
    },
    actions: {
      moveNear: async () => ({ ok: true }),
      useChest: async () => ({ ok: true, outcome: 'success', containerType: 'ender_chest', items: [] }),
    },
  }, { mode: 'inspect', containerKind: 'ender_chest' });
  assert.equal(chestRes.ok, true);
  assert.equal(seenKinds[0], 'ender_chest');

  // 6b. steerMount + ride_vehicle 陆地坐骑
  const horse = { id: 88, name: 'horse', position: { x: 0, y: 64, z: 0 }, passengers: [{ id: 1, name: 'Shike' }] };
  const mountCtrls = [];
  const mountBot = {
    entity: { id: 1, position: { x: 0, y: 64, z: 0 }, yaw: 0 },
    entities: { 88: horse },
    vehicle: horse,
    look: async () => {},
    blockAt: () => null,
    setControlState: (k, v) => mountCtrls.push(`${k}:${v}`),
    moveVehicle: () => {},
    _client: { write: () => {} },
  };
  const mRes = await steerMount(mountBot)({ direction: { dx: 1, dz: 0 }, jump: true, sprint: true, durationMs: 320 }, makeCtx());
  assert.equal(mRes.outcome, 'success');
  assert.equal(mRes.output.jumped, true);
  assert.ok(mountCtrls.includes('forward:true'));
  assert.ok(mountCtrls.includes('sprint:true'));
  assert.ok(mountCtrls.includes('jump:true'));
  assert.ok(mountCtrls.includes('forward:false'));

  const rvRes = await runRideVehicle({
    aborted: false,
    sense: { vitals: async () => ({ inVehicle: true, vehicleName: 'horse', isVehicleDriver: true }) },
    actions: { steerMount: async (a) => ({ ok: true, outcome: 'success', ...a }) },
  }, { mode: 'ride', direction: '北', jump: true });
  assert.equal(rvRes.ok, true);
  assert.equal(rvRes.status, 'steered_mount');

  // 6c. useItemOnBlock 拴绳拴栅栏 / 堆肥桶 / 炼药锅走 activateBlock
  const blkActs = [];
  const blkInv = makeInventory({ 36: { name: 'lead', count: 1 }, 37: { name: 'wheat_seeds', count: 4 }, 38: { name: 'water_bucket', count: 1 } });
  let blkHeld = blkInv.slots[36];
  const blkBot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    inventory: blkInv,
    get heldItem() { return blkHeld; },
    itemByName: (n) => blkInv.items().find((it) => it.name === n) ?? null,
    equip: async (it) => { blkHeld = it; },
    blockAt: (p) => {
      const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      if (k === '1,64,0') return makeBlock('oak_fence', 1, 64, 0);
      if (k === '2,64,0') return makeBlock('composter', 2, 64, 0);
      if (k === '3,64,0') return makeBlock('cauldron', 3, 64, 0);
      return makeBlock('air', p.x, p.y, p.z);
    },
    lookAt: async () => {},
    activateBlock: async (blk) => { blkActs.push(`activate:${blk.name}:${blkHeld?.name}`); },
    placeBlock: async () => { throw new Error('Should use activateBlock for fence lead / composter / cauldron'); },
  };
  assert.equal((await useItemOnBlock(blkBot)({ itemName: 'lead', position: { x: 1, y: 64, z: 0 } }, makeCtx())).outcome, 'success');
  assert.equal((await useItemOnBlock(blkBot)({ itemName: 'wheat_seeds', position: { x: 2, y: 64, z: 0 } }, makeCtx())).outcome, 'success');
  assert.equal((await useItemOnBlock(blkBot)({ itemName: 'water_bucket', position: { x: 3, y: 64, z: 0 } }, makeCtx())).outcome, 'success');
  assert.deepEqual(blkActs, ['activate:oak_fence:lead', 'activate:composter:wheat_seeds', 'activate:cauldron:water_bucket']);

  // 6d. 5 个新行为脚本在沙箱校验 + meta 严格一致
  assert.equal(BUILTIN_BEHAVIOR_NAMES.length, 42);
  const runner = new WorkerScriptRunner();
  for (const name of ['use_item', 'decorate_wall', 'trade_villager', 'use_workstation', 'write_book']) {
    const code = loadBuiltinBehaviorCode(name);
    const v = await runner.validateScript(code, 1000);
    assert.equal(v.ok, true, `${name} validation failed: ${JSON.stringify(v)}`);
    assert.deepEqual(v.meta, BUILTIN_BEHAVIOR_METAS[name], `${name} meta mismatch`);
  }
});

// -------------------------------------------------------------------------
// T7. 告示牌紧邻箱子默认潜行贴壁 + face:'floor' 强制立牌 + face:'wall'+facing 贴实心墙
// -------------------------------------------------------------------------
await test('T7. placeBlock 告示牌紧邻箱子默认优先潜行贴箱壁（并 waitForTicks(1) 同步潜行）', async () => {
  const makeSignBot = (worldMap) => {
    const events = [];
    const inv = makeInventory({ 36: { name: 'oak_sign', count: 4 } });
    const held = inv.slots[36];
    const bot = {
      entity: { position: { x: 2.5, y: 64, z: 3.5 } },
      inventory: inv,
      heldItem: held,
      itemByName: (n) => inv.items().find((it) => it.name === n) ?? null,
      equip: async () => {},
      look: async () => {},
      lookAt: async () => {},
      setControlState: (k, v) => events.push(`ctrl:${k}:${v}`),
      waitForTicks: async (n) => events.push(`wait:${n}`),
      blockAt: (p) => {
        const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
        return worldMap.get(key) ?? makeBlock('air', Math.floor(p.x), Math.floor(p.y), Math.floor(p.z), { boundingBox: 'empty' });
      },
      placeBlock: async (ref, face) => {
        events.push(`place:${ref.name}:${ref.position.x},${ref.position.y},${ref.position.z}:face=${face.x},${face.y},${face.z}`);
        worldMap.set('2,64,1', makeBlock(face.y === 0 ? 'oak_wall_sign' : 'oak_sign', 2, 64, 1));
      },
      _placeBlockWithOptions: async (ref, face) => {
        events.push(`place:${ref.name}:${ref.position.x},${ref.position.y},${ref.position.z}:face=${face.x},${face.y},${face.z}`);
        worldMap.set('2,64,1', makeBlock(face.y === 0 ? 'oak_wall_sign' : 'oak_sign', 2, 64, 1));
      },
    };
    return { bot, events };
  };

  // 7a. 未传 face/supportSide：紧邻箱子 (2,64,0) 且下方有圆石 (2,63,1) -> 必须优先潜行贴箱壁，且 sneak:true -> wait:1 -> place -> sneak:false
  {
    const world = new Map([
      ['2,63,1', makeBlock('cobblestone', 2, 63, 1)],
      ['2,64,0', makeBlock('chest', 2, 64, 0)],
    ]);
    const { bot, events } = makeSignBot(world);
    const res = await placeBlock(bot)({ placePos: { x: 2, y: 64, z: 1 }, itemName: 'oak_sign' }, makeCtx());
    assert.equal(res.outcome, 'success');
    assert.equal(res.output.placed, 'oak_wall_sign');
    assert.ok(events.includes('place:chest:2,64,0:face=0,0,1'), `应贴到箱子上，实际 events=${JSON.stringify(events)}`);
    const iSneakOn = events.indexOf('ctrl:sneak:true');
    const iWait = events.indexOf('wait:1');
    const iPlace = events.findIndex((e) => e.startsWith('place:chest:'));
    const iSneakOff = events.indexOf('ctrl:sneak:false');
    assert.ok(iSneakOn >= 0 && iWait > iSneakOn && iPlace > iWait && iSneakOff > iPlace, `潜行时序须为 sneak:true -> wait:1 -> place -> sneak:false，实际=${JSON.stringify(events)}`);
  }

  // 7b. 显式传 face:'floor' -> 插在圆石上立牌
  {
    const world = new Map([
      ['2,63,1', makeBlock('cobblestone', 2, 63, 1)],
      ['2,64,0', makeBlock('chest', 2, 64, 0)],
    ]);
    const { bot, events } = makeSignBot(world);
    const res = await placeBlock(bot)({ placePos: { x: 2, y: 64, z: 1 }, itemName: 'oak_sign', face: 'floor' }, makeCtx());
    assert.equal(res.outcome, 'success');
    assert.equal(res.output.placed, 'oak_sign');
    assert.ok(events.includes('place:cobblestone:2,63,1:face=0,1,0'), `显式 floor 应立在圆石上，实际 events=${JSON.stringify(events)}`);
  }

  // 7c. 显式 face:'wall', facing:'east' -> 贴到西侧实心石砖 (1,64,1)
  {
    const world = new Map([
      ['2,63,1', makeBlock('cobblestone', 2, 63, 1)],
      ['1,64,1', makeBlock('stone_bricks', 1, 64, 1)],
    ]);
    const { bot, events } = makeSignBot(world);
    const res = await placeBlock(bot)({ placePos: { x: 2, y: 64, z: 1 }, itemName: 'oak_sign', face: 'wall', facing: 'east' }, makeCtx());
    assert.equal(res.outcome, 'success');
    assert.equal(res.output.placed, 'oak_wall_sign');
    assert.ok(events.includes('place:stone_bricks:1,64,1:face=1,0,0'), `应贴到西侧石砖，实际 events=${JSON.stringify(events)}`);
  }
});

console.log(`\nSUMMARY: ${passed} passed`);
