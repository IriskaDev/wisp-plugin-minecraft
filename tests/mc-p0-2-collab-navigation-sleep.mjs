/**
 * MC9 回归测试：P0-2 协作递物、坐标导航、受控开关门、主世界过夜休眠与 accompany / seek_attention 升级。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLAY_PLAYBOOK_INDEX_MAX_CHARS } from '@wisp/play-api';

const DIST_DIR = new URL('../dist/', import.meta.url);

async function importDist(relPath) {
  return import(new URL(relPath, DIST_DIR).href);
}

const {
  dropItem,
  activateBlock,
  sleepInBed,
  updateSignBlock,
  wakeFromBed,
  isActivatableBlockName,
  isRedstoneOnlyDoorName,
  isContainerBlockName,
  isSignBlockName,
  isOverworldDimension,
  isNightOrThunderstorm,
} = await importDist('primitives/interaction.js');
const { McConnection } = await importDist('connection/bot-session.js');
const { CharacterRuntime } = await importDist('runtime/character-runtime.js');
const { McReflexChannels } = await importDist('reflex/channels.js');
const { PerEntityHaltBarrier } = await importDist('runtime/halt-barrier.js');
const { McNarrativeTracker } = await importDist('perception/narrative.js');
const { McSupervisor } = await importDist('runtime/supervisor.js');
const { WorkerScriptRunner } = await importDist('sandbox/script-runner.js');
const { BehaviorScriptStore } = await importDist('sandbox/script-store.js');
const { ACTION_METHODS } = await importDist('sandbox/types.js');
const { BUILTIN_BEHAVIOR_NAMES, BEHAVIOR_API_REFERENCE, loadBuiltinBehaviors } = await importDist(
  'builtin-behaviors/index.js',
);
const { MC_PLAYBOOK_PROVIDER } = await importDist('playbook.js');

const results = [];

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}  (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`FAIL  ${name}  (${Date.now() - t0}ms)`);
    console.error(err);
  }
}

function makeCtx(overrides = {}) {
  return {
    checkAlive: () => ({ ok: true }),
    remainingMs: 10_000,
    now: Date.now(),
    ...overrides,
  };
}

function makeVec3(x, y, z) {
  return {
    x,
    y,
    z,
    floored: () => makeVec3(Math.floor(x), Math.floor(y), Math.floor(z)),
    offset: (dx, dy, dz) => makeVec3(x + dx, y + dy, z + dz),
  };
}

function makeBlock(name, pos, props = {}, extra = {}) {
  const mutableProps = { ...props };
  return {
    name,
    diggable: name !== 'air' && name !== 'bedrock',
    boundingBox: name === 'air' ? 'empty' : 'block',
    position: makeVec3(pos.x, pos.y, pos.z),
    getProperties: () => ({ ...mutableProps }),
    _setProp: (k, v) => {
      mutableProps[k] = v;
    },
    ...extra,
  };
}

function makeInteractiveBot(options = {}) {
  const emitter = new EventEmitter();
  const pos = options.position ?? makeVec3(0, 64, 0);
  const items = [...(options.items ?? [])];
  const blocks = new Map(options.blocks ?? []);
  const calls = {
    lookAt: [],
    toss: [],
    tossStack: [],
    activateBlock: [],
    sleep: [],
    wake: 0,
    consume: 0,
    quit: 0,
  };

  const bot = {
    username: options.username ?? 'Arona',
    entity: {
      id: 1,
      position: pos,
      yaw: 0,
      pitch: 0,
    },
    health: options.health ?? 20,
    food: options.food ?? 20,
    physics: { gravity: true },
    entities: options.entities ?? {},
    players: options.players ?? { IriskaDev: { username: 'IriskaDev' } },
    heldItem: options.heldItem ?? null,
    time: options.time ?? { timeOfDay: 14000, day: 1 },
    isRaining: options.isRaining ?? false,
    thunderState: options.thunderState ?? 0,
    isSleeping: options.isSleeping ?? false,
    game: 'game' in options ? options.game : { dimension: 'minecraft:overworld' },
    inventory: {
      items: () => items.map((x) => ({ ...x })),
      emptySlotCount: () => Math.max(0, 36 - items.length),
    },
    registry: options.registry ?? {
      itemsByName: {
        oak_log: { id: 17, name: 'oak_log' },
        bread: { id: 297, name: 'bread' },
        cooked_beef: { id: 364, name: 'cooked_beef' },
      },
    },
    itemByName: (name) => items.find((it) => it.name === name) ?? null,
    blockAt: (p) => blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? null,
    lookAt: async (p, force) => {
      calls.lookAt.push({ x: p.x, y: p.y, z: p.z, force: Boolean(force) });
    },
    look: async () => {},
    dig: async () => {},
    placeBlock: async () => {},
    attack: async () => {},
    equip: async () => {},
    consume: async () => {
      calls.consume += 1;
      bot.food = 20;
    },
    waitForTicks: async () => {},
    chat: () => {},
    clearControlStates: () => {},
    setControlState: () => {},
    toss: async (itemType, metadata, count) => {
      calls.toss.push({ itemType, metadata, count });
      const idx = items.findIndex((it) => (it.type ?? bot.registry.itemsByName[it.name]?.id) === itemType);
      if (idx >= 0) {
        const cur = items[idx];
        const rem = cur.count - count;
        if (rem <= 0) items.splice(idx, 1);
        else items[idx] = { ...cur, count: rem };
      }
    },
    tossStack: async (item) => {
      calls.tossStack.push(item);
      const idx = items.findIndex((it) => it.name === item.name);
      if (idx >= 0) items.splice(idx, 1);
    },
    activateBlock: async (blk) => {
      calls.activateBlock.push(blk.name);
      if (typeof options.onActivate === 'function') {
        await options.onActivate(blk);
      } else {
        const props = blk.getProperties?.();
        if (props && typeof props.open === 'boolean') {
          blk._setProp?.('open', !props.open);
        }
      }
    },
    isABed: (blk) => blk?.name === 'bed' || String(blk?.name ?? '').endsWith('_bed'),
    sleep: async (blk) => {
      calls.sleep.push(blk?.name ?? null);
      if (typeof options.onSleep === 'function') {
        await options.onSleep(blk);
      } else {
        bot.isSleeping = true;
      }
    },
    wake: async () => {
      calls.wake += 1;
      if (!bot.isSleeping) throw new Error('already awake');
      bot.isSleeping = false;
    },
    pathfinder: {
      setGoal: () => {},
      stop: () => {},
      setMovements: () => {},
    },
    once: emitter.once.bind(emitter),
    on: emitter.on.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter),
    quit: () => {
      calls.quit += 1;
    },
    calls,
    emitter,
    _items: items,
    _blocks: blocks,
  };
  return bot;
}

// ---- 1. 环境感知扩展 + 维度/时段/门类工具 ----
await test('1. readEnvironmentExtras 兼容缺省与透传天气/睡眠/维度，辅助分类正确', async () => {
  const minBot = makeInteractiveBot({
    time: { timeOfDay: 6000, day: 2 },
    isRaining: undefined,
    thunderState: undefined,
    isSleeping: undefined,
    game: undefined,
  });
  const conn = new McConnection(
    { host: '127.0.0.1', port: 25565, username: 'Arona', offlineMode: true, viewDistance: 32 },
    async () => {
      queueMicrotask(() => minBot.emitter.emit('spawn'));
      return minBot;
    },
  );
  await conn.connect();
  const minExtras = conn.readEnvironmentExtras();
  assert.equal(minExtras.isRaining, false);
  assert.equal(minExtras.thunderState, 0);
  assert.equal(minExtras.isSleeping, false);
  assert.equal(minExtras.dimension, null);

  minBot.isRaining = true;
  minBot.thunderState = 1.5;
  minBot.isSleeping = true;
  minBot.game = { dimension: 'minecraft:the_nether' };
  const richExtras = conn.readEnvironmentExtras();
  assert.equal(richExtras.isRaining, true);
  assert.equal(richExtras.thunderState, 1.5);
  assert.equal(richExtras.isSleeping, true);
  assert.equal(richExtras.dimension, 'minecraft:the_nether');
  await conn.disconnect();

  assert.equal(isActivatableBlockName('oak_door'), true);
  assert.equal(isActivatableBlockName('minecraft:cherry_door'), true);
  assert.equal(isActivatableBlockName('copper_door'), true);
  assert.equal(isActivatableBlockName('bamboo_fence_gate'), true);
  assert.equal(isActivatableBlockName('spruce_trapdoor'), true);
  assert.equal(isActivatableBlockName('stone_button'), true);
  assert.equal(isActivatableBlockName('lever'), true);
  assert.equal(isRedstoneOnlyDoorName('iron_door'), true);
  assert.equal(isRedstoneOnlyDoorName('minecraft:iron_trapdoor'), true);
  assert.equal(isActivatableBlockName('iron_door'), false);
  assert.equal(isContainerBlockName('chest'), true);
  assert.equal(isContainerBlockName('white_shulker_box'), true);
  assert.equal(isActivatableBlockName('chest'), false);
  assert.equal(isOverworldDimension('minecraft:overworld'), true);
  assert.equal(isOverworldDimension('overworld'), true);
  assert.equal(isOverworldDimension(null), false, '维度未知/null 必须 Fail-Closed 禁睡防炸床');
  assert.equal(isOverworldDimension(undefined), false);
  assert.equal(isOverworldDimension(''), false);
  assert.equal(isOverworldDimension('minecraft:the_nether'), false);
  assert.equal(isOverworldDimension('the_end'), false);
  assert.equal(isNightOrThunderstorm({ timeOfDay: 13000 }), true);
  assert.equal(isNightOrThunderstorm({ timeOfDay: 38000 }), true, '累计 tick 应按 24000 取模判定夜晚');
  assert.equal(isNightOrThunderstorm({ timeOfDay: 6000 }), false);
  assert.equal(isNightOrThunderstorm({ timeOfDay: 6000, isRaining: true, thunderState: 1 }), true);
});

// ---- 2. dropItem 原语 ----
await test('2. dropItem 库存检查、朝玩家胸口转向、数量裁剪、tossStack 回退、outcomeUnknown 与急停中断', async () => {
  const bot = makeInteractiveBot({
    items: [
      { name: 'oak_log', count: 5, type: 17, slot: 10 },
      { name: 'apple', count: 3, type: 260, slot: 11 },
    ],
  });

  // 缺货诚实失败 & 非法数量拒绝
  const missing = await dropItem(bot)({ itemName: 'diamond', count: 1 }, makeCtx());
  assert.equal(missing.outcome, 'failure');
  assert.equal(missing.reason, 'item_not_in_inventory');

  const badCount = await dropItem(bot)({ itemName: 'oak_log', count: 0 }, makeCtx());
  assert.equal(badCount.outcome, 'failure');
  assert.equal(badCount.reason, 'invalid_drop_count');

  // 超出库存夹紧并面向目标 y + 1.0 丢出（使用非强制 lookAt 发包对齐真实服）
  const okRes = await dropItem(bot)(
    { itemName: 'minecraft:oak_log', count: 10, targetPosition: { x: 2, y: 64, z: 0 } },
    makeCtx(),
  );
  assert.equal(okRes.outcome, 'success');
  assert.equal(okRes.output.droppedCount, 5);
  assert.equal(okRes.output.remainingCount, 0);
  assert.equal(okRes.output.verifiedDelta, 5);
  assert.equal(bot.calls.lookAt.length, 1);
  assert.equal(bot.calls.lookAt[0].y, 65);
  assert.equal(bot.calls.lookAt[0].force, false);
  assert.deepEqual(bot.calls.toss[0], { itemType: 17, metadata: null, count: 5 });

  // 没有 toss 仅可对整组使用 tossStack
  const botStack = makeInteractiveBot({
    items: [{ name: 'bread', count: 4, type: 297, slot: 12 }],
  });
  delete botStack.toss;
  const partialBlocked = await dropItem(botStack)({ itemName: 'bread', count: 2 }, makeCtx());
  assert.equal(partialBlocked.outcome, 'failure');
  assert.equal(partialBlocked.reason, 'toss_primitive_unavailable');
  const fullStack = await dropItem(botStack)({ itemName: 'bread', count: 4 }, makeCtx());
  assert.equal(fullStack.outcome, 'success');
  assert.equal(botStack.calls.tossStack.length, 1);

  // toss 成功返回但背包数量未扣减 -> 诚实返回 outcomeUnknown（绝不伪报成功）
  const unconfirmedBot = makeInteractiveBot({
    items: [{ name: 'oak_log', count: 4, type: 17, slot: 10 }],
  });
  unconfirmedBot.toss = async () => {};
  const unconfRes = await dropItem(unconfirmedBot)({ itemName: 'oak_log', count: 1 }, makeCtx());
  assert.equal(unconfRes.outcome, 'outcomeUnknown');
  assert.equal(unconfRes.reason, 'drop_unconfirmed');

  // toss 抛错 & 超时
  unconfirmedBot.toss = async () => {
    throw new Error('window_busy');
  };
  const errRes = await dropItem(unconfirmedBot)({ itemName: 'oak_log', count: 1 }, makeCtx());
  assert.equal(errRes.outcome, 'failure');
  assert.equal(errRes.reason, 'drop_failed:window_busy');

  unconfirmedBot.toss = () => new Promise(() => {});
  const toRes = await dropItem(unconfirmedBot)({ itemName: 'oak_log', count: 1, timeoutMs: 80 }, makeCtx());
  assert.equal(toRes.outcome, 'timeout');
  assert.equal(toRes.reason, 'drop_timeout');

  // 急停中断
  let alive = true;
  const slowBot = makeInteractiveBot({
    items: [{ name: 'oak_log', count: 3, type: 17, slot: 10 }],
  });
  slowBot.toss = () => new Promise(() => {});
  setTimeout(() => {
    alive = false;
  }, 60);
  const aborted = await dropItem(slowBot)(
    { itemName: 'oak_log', count: 1 },
    makeCtx({ checkAlive: () => (alive ? { ok: true } : { ok: false, reason: 'halted' }) }),
  );
  assert.equal(aborted.outcome, 'interrupted');
});

// ---- 3. activateBlock 原语 ----
await test('3. activateBlock 白名单开关门/延迟回包/toggle/幂等与红石铁门/容器/超距硬拒绝', async () => {
  const oakDoor = makeBlock('oak_door', { x: 1, y: 64, z: 0 }, { open: false, half: 'lower' });
  const cherryDoor = makeBlock('cherry_door', { x: 1, y: 64, z: 1 }, { open: false, half: 'lower' });
  const copperDoor = makeBlock('copper_door', { x: -1, y: 64, z: 1 }, { open: false, half: 'lower' });
  const trapDoor = makeBlock('spruce_trapdoor', { x: 0, y: 64, z: 1 }, { open: false });
  const lever = makeBlock('lever', { x: -1, y: 65, z: 0 });
  const ironDoor = makeBlock('iron_door', { x: 2, y: 64, z: 0 }, { open: false, half: 'lower' });
  const chest = makeBlock('chest', { x: 0, y: 64, z: 2 });
  const bed = makeBlock('red_bed', { x: 0, y: 64, z: -2 }, { occupied: false });
  const stone = makeBlock('stone', { x: -1, y: 64, z: 0 });
  const farDoor = makeBlock('oak_door', { x: 10, y: 64, z: 0 }, { open: false });
  const stuckDoor = makeBlock('dark_oak_door', { x: 0, y: 64, z: -1 }, { open: false, half: 'lower' });

  const bot = makeInteractiveBot({
    blocks: [
      ['1,64,0', oakDoor],
      ['1,64,1', cherryDoor],
      ['-1,64,1', copperDoor],
      ['0,64,1', trapDoor],
      ['-1,65,0', lever],
      ['2,64,0', ironDoor],
      ['0,64,2', chest],
      ['0,64,-2', bed],
      ['-1,64,0', stone],
      ['10,64,0', farDoor],
      ['0,64,-1', stuckDoor],
    ],
  });

  // 打开关闭的橡木门 + 1.21.1 cherry_door / copper_door + trapdoor + lever + 关闭流程
  const rOpen = await activateBlock(bot)(
    { position: { x: 1, y: 64, z: 0 }, desiredState: 'open' },
    makeCtx(),
  );
  assert.equal(rOpen.outcome, 'success');
  assert.equal(rOpen.output.open, true);
  assert.equal(rOpen.output.changed, true);

  // 幂等再次 open -> 不重复点击
  const beforeClicks = bot.calls.activateBlock.length;
  const rIdem = await activateBlock(bot)(
    { position: { x: 1, y: 64, z: 0 }, desiredState: 'open' },
    makeCtx(),
  );
  assert.equal(rIdem.outcome, 'success');
  assert.equal(rIdem.output.alreadyInDesiredState, true);
  assert.equal(rIdem.output.changed, false);
  assert.equal(bot.calls.activateBlock.length, beforeClicks);

  // closed 关闭已打开的门
  const rClose = await activateBlock(bot)(
    { position: { x: 1, y: 64, z: 0 }, desiredState: 'closed' },
    makeCtx(),
  );
  assert.equal(rClose.outcome, 'success');
  assert.equal(rClose.output.open, false);
  assert.equal(rClose.output.changed, true);

  const rCherry = await activateBlock(bot)(
    { position: { x: 1, y: 64, z: 1 }, desiredState: 'open' },
    makeCtx(),
  );
  assert.equal(rCherry.outcome, 'success');
  const rCopper = await activateBlock(bot)(
    { position: { x: -1, y: 64, z: 1 }, desiredState: 'open' },
    makeCtx(),
  );
  assert.equal(rCopper.outcome, 'success');
  const rTrap = await activateBlock(bot)(
    { position: { x: 0, y: 64, z: 1 }, desiredState: 'open' },
    makeCtx(),
  );
  assert.equal(rTrap.outcome, 'success');
  const rLever = await activateBlock(bot)(
    { position: { x: -1, y: 65, z: 0 }, desiredState: 'toggle' },
    makeCtx(),
  );
  assert.equal(rLever.outcome, 'success');

  // 模拟真实 Mineflayer 异步 block_change 回包：activateBlock 立即 resolve，第 2 次 waitForTicks 才改状态
  let pendingDelayDoor = makeBlock('acacia_door', { x: 1, y: 64, z: -1 }, { open: false, half: 'lower' });
  let waitTickCount = 0;
  const asyncBot = makeInteractiveBot({
    blocks: [['1,64,-1', pendingDelayDoor]],
    onActivate: async () => {
      // 不在 activateBlock 同步篡改，模拟等待服务端回包
      waitTickCount = 0;
    },
  });
  asyncBot.waitForTicks = async () => {
    waitTickCount += 1;
    if (waitTickCount >= 2) {
      pendingDelayDoor._setProp('open', true);
    }
  };
  const rAsyncOpen = await activateBlock(asyncBot)(
    { position: { x: 1, y: 64, z: -1 }, desiredState: 'open' },
    makeCtx(),
  );
  assert.equal(rAsyncOpen.outcome, 'success', '应等待服务端异步 block_change 回包而非 0 tick 假失败');
  assert.equal(rAsyncOpen.output.open, true);
  assert.equal(rAsyncOpen.output.changed, true);

  // 状态始终不变时：open/closed 报 failure，toggle 报 outcomeUnknown（不谎报 changed: true）
  const noopBot = makeInteractiveBot({
    blocks: [['0,64,-1', stuckDoor]],
    onActivate: async () => {},
  });
  const rStuckOpen = await activateBlock(noopBot)(
    { position: { x: 0, y: 64, z: -1 }, desiredState: 'open' },
    makeCtx(),
  );
  assert.equal(rStuckOpen.outcome, 'failure');
  assert.equal(rStuckOpen.reason, 'activate_state_unchanged');

  const rStuckToggle = await activateBlock(noopBot)(
    { position: { x: 0, y: 64, z: -1 }, desiredState: 'toggle' },
    makeCtx(),
  );
  assert.equal(rStuckToggle.outcome, 'outcomeUnknown');
  assert.equal(rStuckToggle.reason, 'activate_state_unchanged');

  // 拒绝铁门 / 容器 / 床 / 普通方块 / 超距
  const rIron = await activateBlock(bot)({ position: { x: 2, y: 64, z: 0 } }, makeCtx());
  assert.equal(rIron.outcome, 'failure');
  assert.equal(rIron.reason, 'redstone_only_door');

  const rChest = await activateBlock(bot)({ position: { x: 0, y: 64, z: 2 } }, makeCtx());
  assert.equal(rChest.outcome, 'failure');
  assert.equal(rChest.reason, 'container_interaction_not_allowed');

  const rBed = await activateBlock(bot)({ position: { x: 0, y: 64, z: -2 } }, makeCtx());
  assert.equal(rBed.outcome, 'failure');
  assert.equal(rBed.reason, 'use_sleep_action_for_bed');

  const rStone = await activateBlock(bot)({ position: { x: -1, y: 64, z: 0 } }, makeCtx());
  assert.equal(rStone.outcome, 'failure');
  assert.equal(rStone.reason, 'block_not_activatable');

  const rFar = await activateBlock(bot)({ position: { x: 10, y: 64, z: 0 } }, makeCtx());
  assert.equal(rFar.outcome, 'failure');
  assert.equal(rFar.reason, 'block_too_far');
});

// ---- 4. sleepInBed & wakeFromBed 原语（含防炸床维度锁） ----
await test('4. sleepInBed Overworld 防炸床 Fail-Closed 维度锁、昼夜/雷暴/占床/近怪校验与 wakeFromBed', async () => {
  const bed = makeBlock('blue_bed', { x: 1, y: 64, z: 0 }, { occupied: false }, { occupied: false });
  const occupiedBed = makeBlock('red_bed', { x: -1, y: 64, z: 0 }, { occupied: true }, { occupied: true });
  const farBed = makeBlock('white_bed', { x: 6, y: 64, z: 0 }, { occupied: false });
  const stone = makeBlock('stone', { x: 0, y: 64, z: 1 });

  // 非主世界维度不再硬拦床，交由原生 bot.sleep 执行
  for (const dim of ['minecraft:the_nether', 'minecraft:the_end', 'nether', undefined, null, '']) {
    const dimBot = makeInteractiveBot({
      game: dim === undefined ? undefined : dim === null ? null : { dimension: dim },
      blocks: [['1,64,0', bed]],
    });
    const res = await sleepInBed(dimBot)({ position: { x: 1, y: 64, z: 0 } }, makeCtx());
    assert.equal(res.outcome, 'success');
    assert.equal(dimBot.calls.sleep.length, 1);
  }

  // 白天无雷暴拒绝；雷暴允许
  const dayBot = makeInteractiveBot({
    time: { timeOfDay: 6000, day: 1 },
    isRaining: false,
    thunderState: 0,
    blocks: [
      ['1,64,0', bed],
      ['-1,64,0', occupiedBed],
      ['6,64,0', farBed],
      ['0,64,1', stone],
    ],
  });
  const dayReject = await sleepInBed(dayBot)({ position: { x: 1, y: 64, z: 0 } }, makeCtx());
  assert.equal(dayReject.outcome, 'failure');
  assert.equal(dayReject.reason, 'not_night_or_thunderstorm');

  const occReject = await sleepInBed(dayBot)({ position: { x: -1, y: 64, z: 0 } }, makeCtx());
  assert.equal(occReject.outcome, 'failure');
  assert.equal(occReject.reason, 'bed_occupied');

  const tooFar = await sleepInBed(dayBot)({ position: { x: 6, y: 64, z: 0 } }, makeCtx());
  assert.equal(tooFar.outcome, 'failure');
  assert.equal(tooFar.reason, 'bed_too_far');

  const notBed = await sleepInBed(dayBot)({ position: { x: 0, y: 64, z: 1 } }, makeCtx());
  assert.equal(notBed.outcome, 'failure');
  assert.equal(notBed.reason, 'not_a_bed');

  // 白天雷暴 -> 允许入睡 & 幂等 alreadySleeping
  dayBot.isRaining = true;
  dayBot.thunderState = 1;
  const stormSleep = await sleepInBed(dayBot)({ position: { x: 1, y: 64, z: 0 } }, makeCtx());
  assert.equal(stormSleep.outcome, 'success');
  assert.equal(dayBot.isSleeping, true);

  const alreadySleepRes = await sleepInBed(dayBot)({ position: { x: 1, y: 64, z: 0 } }, makeCtx());
  assert.equal(alreadySleepRes.outcome, 'success');
  assert.equal(alreadySleepRes.output.alreadySleeping, true);

  // 唤醒（含已清醒幂等 + 异步等待 entityWake）
  const wakeRes = await wakeFromBed(dayBot)({}, makeCtx());
  assert.equal(wakeRes.outcome, 'success');
  assert.equal(wakeRes.output.alreadyAwake, false);
  assert.equal(dayBot.isSleeping, false);

  const alreadyAwakeRes = await wakeFromBed(dayBot)({}, makeCtx());
  assert.equal(alreadyAwakeRes.outcome, 'success');
  assert.equal(alreadyAwakeRes.output.alreadyAwake, true);

  // 延迟 entityWake：第 2 tick 才醒来 -> success；始终未醒 -> outcomeUnknown
  let delayWakeTicks = 0;
  const delayWakeBot = makeInteractiveBot({ isSleeping: true });
  delayWakeBot.wake = async () => {
    delayWakeTicks = 0;
  };
  delayWakeBot.waitForTicks = async () => {
    delayWakeTicks += 1;
    if (delayWakeTicks >= 2) delayWakeBot.isSleeping = false;
  };
  const dWakeOk = await wakeFromBed(delayWakeBot)({}, makeCtx());
  assert.equal(dWakeOk.outcome, 'success');
  assert.equal(dWakeOk.output.isSleeping, false);

  const stuckAwakeBot = makeInteractiveBot({ isSleeping: true });
  stuckAwakeBot.wake = async () => {};
  const wakeUnconf = await wakeFromBed(stuckAwakeBot)({}, makeCtx());
  assert.equal(wakeUnconf.outcome, 'outcomeUnknown');
  assert.equal(wakeUnconf.reason, 'wake_unconfirmed');

  // physicsTick 卡死导致 waitForTicks 永久挂起时，halt 应在 ~50ms 内中断且不拖成 5050ms 死等
  let wakeAlive = true;
  const hungWaitBot = makeInteractiveBot({ isSleeping: true });
  hungWaitBot.wake = async () => {};
  hungWaitBot.waitForTicks = () => new Promise(() => {});
  setTimeout(() => {
    wakeAlive = false;
  }, 40);
  const tWakeHungStart = Date.now();
  const wakeHungRes = await wakeFromBed(hungWaitBot)(
    { timeoutMs: 2000 },
    makeCtx({ checkAlive: () => (wakeAlive ? { ok: true } : { ok: false, reason: 'halted' }) }),
  );
  assert.equal(wakeHungRes.outcome, 'interrupted');
  assert.ok(Date.now() - tWakeHungStart < 1000, 'waitForTicks 挂起期间应毫秒级中断');

  // cant click the bed 错误归一化 + sleep_timeout
  const clickErrBot = makeInteractiveBot({
    time: { timeOfDay: 14000, day: 1 },
    blocks: [['1,64,0', bed]],
    onSleep: async () => {
      throw new Error('cant click the bed');
    },
  });
  const clickErrRes = await sleepInBed(clickErrBot)({ position: { x: 1, y: 64, z: 0 } }, makeCtx());
  assert.equal(clickErrRes.outcome, 'failure');
  assert.equal(clickErrRes.reason, 'bed_too_far');

  // 近距敌对怪阻睡，而羊/玩家不阻睡
  const mobBot = makeInteractiveBot({
    time: { timeOfDay: 14000, day: 1 },
    blocks: [['1,64,0', bed]],
    entities: {
      10: { id: 10, name: 'sheep', type: 'mob', kind: 'Passive mobs', position: { x: 2, y: 64, z: 0 } },
      11: { id: 11, name: 'IriskaDev', type: 'player', position: { x: 3, y: 64, z: 0 } },
    },
  });
  const peacefulOk = await sleepInBed(mobBot)({ position: { x: 1, y: 64, z: 0 } }, makeCtx());
  assert.equal(peacefulOk.outcome, 'success');
  await wakeFromBed(mobBot)({}, makeCtx());

  mobBot.entities[12] = { id: 12, name: 'zombie', type: 'mob', kind: 'Hostile mobs', position: { x: 5, y: 64, z: 2 } };
  const mobBlocked = await sleepInBed(mobBot)({ position: { x: 1, y: 64, z: 0 } }, makeCtx());
  assert.equal(mobBlocked.outcome, 'failure');
  assert.equal(mobBlocked.reason, 'monsters_nearby');
});

// ---- 5. CharacterRuntime 原语桥、safeWakeQuietly、#lastDropAtMs 与 findUtilityBlock 门/床过滤 ----
await test('5. CharacterRuntime 沙箱桥、急停/停机自动唤醒、msSinceLastDrop 与 findUtilityBlock 过滤', async () => {
  for (const m of ['drop', 'activateBlock', 'sleep', 'wake']) {
    assert.ok(ACTION_METHODS.includes(m), `ACTION_METHODS 必须包含 ${m}`);
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'mc-p0-2-rt-'));
  try {
    const air = makeBlock('air', { x: 0, y: 65, z: 0 });
    const openDoor = makeBlock('oak_door', { x: -1, y: 64, z: 0 }, { open: true, half: 'lower' });
    // 将关闭的 birch_door 放在紧贴站位 (1,64,0) 下格 + (1,65,0) 上格，验证贴门自身上半格不自遮挡
    const closedDoor = makeBlock('birch_door', { x: 1, y: 64, z: 0 }, { open: false, half: 'lower' });
    const upperDoor = makeBlock('birch_door', { x: 1, y: 65, z: 0 }, { open: false, half: 'upper' });
    const ironDoor = makeBlock('iron_door', { x: 1, y: 64, z: 1 }, { open: false, half: 'lower' });
    const occBed = makeBlock('red_bed', { x: 0, y: 64, z: 2 }, { occupied: true }, { occupied: true });
    const freeBed = makeBlock('blue_bed', { x: 0, y: 64, z: -2 }, { occupied: false }, { occupied: false });
    const farBed = makeBlock('white_bed', { x: 45, y: 64, z: 0 }, { occupied: false }, { occupied: false });

    const bot = makeInteractiveBot({
      position: makeVec3(0, 64, 0),
      time: { timeOfDay: 14000, day: 1 },
      items: [{ name: 'oak_log', count: 4, type: 17, slot: 9 }],
      blocks: [
        ['0,65,0', air],
        ['-1,64,0', openDoor],
        ['1,64,0', closedDoor],
        ['1,65,0', upperDoor],
        ['1,64,1', ironDoor],
        ['0,64,2', occBed],
        ['0,64,-2', freeBed],
        ['45,64,0', farBed],
      ],
    });
    // 让视线探测透视时默认除特殊位置外返回 air
    const origBlockAt = bot.blockAt;
    bot.blockAt = (p) => origBlockAt(p) ?? makeBlock('air', { x: p.x, y: p.y, z: p.z });

    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'Arona', offlineMode: true, viewDistance: 32 },
      async () => {
        queueMicrotask(() => bot.emitter.emit('spawn'));
        return bot;
      },
    );
    await conn.connect();

    let logicNow = 10_000;
    const actionLogs = [];
    const obsEvents = [];
    const scriptRunner = new WorkerScriptRunner();
    const runtime = new CharacterRuntime({
      entityId: 'ent_p0_2',
      username: 'Arona',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_p0_2'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner,
      scriptStore: new BehaviorScriptStore({
        dataDir: tempDir,
        builtins: loadBuiltinBehaviors(),
        validator: scriptRunner,
        apiReference: BEHAVIOR_API_REFERENCE,
      }),
      autonomyRadiusBlocks: 40,
      stuckTimeoutMs: 12_000,
      now: () => logicNow,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      defaultViewDistance: 32,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 20_000,
      damageCoalesceMs: 50,
      onObservation: (ev) => obsEvents.push(ev),
      onActionRecord: (r) => actionLogs.push(r),
    });

    // 通过真实 Worker + runBehavior 检查 vitals / findUtilityBlock / drop / activateBlock / sleep / halt
    const vRes = await runtime.replaceBehavior(
      'probe_p02',
      `export const meta = { name: 'probe_p02', description: 'probe', params: {} };
      export async function run(api) {
        const v0 = await api.sense.vitals();
        const door = await api.sense.findUtilityBlock({ kind: 'door', maxDistance: 6, onlyClosed: true, onlyInteractable: true });
        const bed = await api.sense.findUtilityBlock({ kind: 'bed', maxDistance: 6, onlyUnoccupied: true });
        const outBed = await api.actions.sleep({ position: { x: 45, y: 64, z: 0 } });
        const openRes = await api.actions.activateBlock({ position: door.position, desiredState: 'open' });
        const dropRes = await api.actions.drop({ itemName: 'oak_log', count: 2, targetPosition: { x: 1, y: 64, z: 0 } });
        const v1 = await api.sense.vitals();
        const sleepRes = await api.actions.sleep({ position: bed.position });
        return { v0, door, bed, outBed, openRes, dropRes, v1, sleepRes };
      }`,
    );
    assert.equal(vRes.ok, true, JSON.stringify(vRes));

    const started = await runtime.runBehavior('probe_p02');
    assert.equal(started.ok, true);
    const dlProbe = Date.now() + 8000;
    while (Date.now() < dlProbe && runtime.getStatus().activeBehavior !== null) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const outcome = runtime.getStatus().recentOutcomes.find((o) => o.runId === started.runId);
    assert.ok(outcome !== undefined);
    assert.equal(outcome.status, 'completed', outcome.error ?? '');
    const out = outcome.output;
    assert.equal(out.v0.msSinceLastDrop, null);
    assert.equal(out.door.found, true);
    assert.equal(out.door.name, 'birch_door');
    assert.deepEqual(out.door.position, { x: 1, y: 64, z: 0 }, '贴门时上半格不得遮挡下格并跳过 upper');
    assert.equal(out.door.open, false);
    assert.equal(out.door.interactable, true);
    assert.equal(out.bed.found, true);
    assert.equal(out.bed.name, 'blue_bed');
    assert.equal(out.bed.occupied, false);
    assert.equal(out.outBed.reason, 'out_of_autonomy_radius', '45 格超界睡眠必须被护栏拒绝');
    assert.equal(out.openRes.ok, true);
    assert.equal(out.openRes.open, true);
    assert.equal(out.dropRes.ok, true);
    assert.equal(out.dropRes.droppedCount, 2);
    assert.equal(out.v1.msSinceLastDrop, 0);
    assert.equal(out.sleepRes.ok, true);
    assert.equal(bot.isSleeping, true);

    // 急停必须自动唤醒躺床角色；且后续若迟到 entitySleep('sleep') 到来也必须立即补唤
    const wakeBefore = bot.calls.wake;
    await runtime.halt('test-halt-wake');
    assert.equal(bot.calls.wake, wakeBefore + 1);
    assert.equal(bot.isSleeping, false);
    bot.isSleeping = true;
    bot.emitter.emit('sleep');
    assert.equal(bot.isSleeping, false, '急停期间收到迟到 sleep 事件必须立即唤醒');
    assert.equal(bot.calls.wake, wakeBefore + 2);
    assert.ok(actionLogs.some((a) => a.collapseKey === 'mc:drop:oak_log'));
    assert.ok(actionLogs.some((a) => a.collapseKey === 'mc:activate:birch_door'));
    assert.ok(actionLogs.some((a) => a.collapseKey === 'mc:safety:sleep'));

    // 解急停后挂载无害 Idle，再用 sleep_in_bed(waitUntilMorning:true,maxWaitMs:2000) 验证：
    // (1) sleeping_waiting_other_players 通过 CharacterRuntime 真实发出提醒观察；
    // (2) 重挂 Idle 后看门狗与低饱食自动进食在躺床期间不得唤醒角色
    const unhaltRes = runtime.unhalt({ force: true });
    assert.equal(unhaltRes.ok, true);
    await runtime.replaceBehavior(
      'idle_sleep_probe',
      `export const meta = { name: 'idle_sleep_probe', description: 'idle sleep probe', params: {} };
       export async function run(api) {
         while (!api.aborted) { await api.actions.wait({ ms: 50 }); }
         return { ok: true };
       }`,
    );
    const idleSleepRes = await runtime.setIdle('idle_sleep_probe');
    assert.equal(idleSleepRes.ok, true);

    obsEvents.length = 0;
    const sleepTask = await runtime.runBehavior('sleep_in_bed', { waitUntilMorning: true, maxWaitMs: 2000 });
    assert.equal(sleepTask.ok, true);
    const dlSleepTask = Date.now() + 8000;
    while (
      Date.now() < dlSleepTask &&
      !runtime.getStatus().recentOutcomes.some((o) => o.runId === sleepTask.runId)
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const dlResume = Date.now() + 5000;
    while (
      Date.now() < dlResume &&
      !(runtime.getStatus().idleSlot?.running === true && runtime.getStatus().activeBehavior?.behaviorName === 'idle_sleep_probe')
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(bot.isSleeping, true, 'sleep_in_bed 结束重挂 idle 后仍应保持躺床状态');
    assert.equal(runtime.getStatus().activeBehavior?.behaviorName, 'idle_sleep_probe');
    assert.ok(
      obsEvents.some((e) => e.kind === 'behavior' && e.content.includes('躺到床上')),
      'sleep_in_bed 进入 sleeping_waiting_other_players 必须通过 CharacterRuntime 发出等待同伴入睡观察',
    );

    bot.food = 6;
    bot._items.push({ name: 'cooked_beef', count: 2, type: 364, slot: 10 });
    const wakeBeforeWatchdog = bot.calls.wake;
    const consumeBefore = bot.calls.consume;

    logicNow += 15_000;
    await runtime.pollPerceptionNow();
    logicNow += 15_000;
    await runtime.pollPerceptionNow();

    assert.equal(bot.isSleeping, true, '躺床期间看门狗超时与低饱食轮询均不得强制叫醒');
    assert.equal(bot.calls.wake, wakeBeforeWatchdog);
    assert.equal(bot.calls.consume, consumeBefore, '躺床期间自动进食不得打断睡眠');
    assert.ok(
      !actionLogs.some((a) => String(a.collapseKey ?? '').startsWith('mc:watchdog:')),
      '躺床等待期间不应触发看门狗 recover 或 stuck',
    );

    // 启动非睡眠 Task 必须先自动唤醒
    const regPing = await runtime.replaceBehavior(
      'quick_ping',
      `export const meta = { name: 'quick_ping', description: 'ping', params: {} };
      export async function run() { return { ok: true }; }`,
    );
    assert.equal(regPing.ok, true);
    const pingStart = await runtime.runBehavior('quick_ping');
    assert.equal(pingStart.ok, true);
    assert.equal(bot.isSleeping, false, '显式执行非睡眠任务前应先自动唤醒');
    assert.equal(bot.calls.wake, wakeBeforeWatchdog + 1);
    const dlPing = Date.now() + 5000;
    while (
      Date.now() < dlPing &&
      !runtime.getStatus().recentOutcomes.some((o) => o.runId === pingStart.runId)
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }

    // 显式 setIdle(null) 清空后 stopBehavior({ includeIdle: true }) 唤醒躺床角色
    const gSleepTask = await runtime.runBehavior('sleep_in_bed', { waitUntilMorning: false });
    const dlGSleep = Date.now() + 6000;
    while (
      Date.now() < dlGSleep &&
      !runtime.getStatus().recentOutcomes.some((o) => o.runId === gSleepTask.runId)
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(bot.isSleeping, true);
    const idleRes = await runtime.setIdle(null);
    assert.equal(idleRes.ok, true);

    // idle 状态下 stopBehavior() 同样唤醒躺床角色
    bot.isSleeping = true;
    await runtime.stopBehavior('idle-stop');
    assert.equal(bot.isSleeping, false, 'stopBehavior 无在跑脚本时亦应唤醒躺床角色');

    // 脚本失败退出（failed）必须唤醒躺床角色
    await runtime.replaceBehavior(
      'crash_while_sleeping',
      `export const meta = { name: 'crash_while_sleeping', description: 'fail', params: {} };
      export async function run(api) {
        await api.actions.sleep({ position: { x: 0, y: 64, z: -2 } });
        throw new Error('boom');
      }`,
    );
    const crashStart = await runtime.runBehavior('crash_while_sleeping');
    const dlCrash = Date.now() + 6000;
    while (
      Date.now() < dlCrash &&
      !runtime.getStatus().recentOutcomes.some((o) => o.runId === crashStart.runId)
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(bot.isSleeping, false, '脚本异常崩溃退出时必须自动唤醒');

    // 脚本正常返回 { ok: false }（activityState='failed'）但仍躺床时，结束亦必须清理唤醒
    await runtime.replaceBehavior(
      'return_false_while_sleeping',
      `export const meta = { name: 'return_false_while_sleeping', description: 'fail-soft', params: {} };
      export async function run(api) {
        await api.actions.sleep({ position: { x: 0, y: 64, z: -2 } });
        return { ok: false, outcome: 'failure', reason: 'soft_fail' };
      }`,
    );
    const softFailStart = await runtime.runBehavior('return_false_while_sleeping');
    const dlSoftFail = Date.now() + 6000;
    while (
      Date.now() < dlSoftFail &&
      !runtime.getStatus().recentOutcomes.some((o) => o.runId === softFailStart.runId)
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(bot.isSleeping, false, '脚本返回 ok:false（activityState=failed）结束时必须自动唤醒');

    // 在 #wakeAndSettleQuietly 异步等待窗口内并发 halt()：必须拒绝启动新 P2 Worker 且绝不挂死
    await runtime.replaceBehavior(
      'post_wake_probe',
      `export const meta = { name: 'post_wake_probe', description: 'probe', params: {} };
      export async function run() { return { ok: true }; }`,
    );
    const origWake = bot.wake;
    const origWaitTicks = bot.waitForTicks;
    bot.isSleeping = true;
    bot.wake = async () => {};
    bot.waitForTicks = () => new Promise(() => {});
    const raceRunPromise = runtime.runBehavior('post_wake_probe');
    setTimeout(() => {
      void runtime.halt('race-during-wake');
    }, 25);
    const raceRunRes = await raceRunPromise;
    assert.equal(raceRunRes.ok, false, '唤醒等待窗口被急停打断时不得继续启动 P2 Worker');
    assert.equal(raceRunRes.reason, 'halted');
    assert.equal(runtime.getStatus().activeBehavior, null);
    bot.wake = origWake;
    bot.waitForTicks = origWaitTicks;
    bot.isSleeping = false;
    runtime.unhalt({ force: true });

    // P1 反射抢占（近距离敌对怪）必须先唤醒躺床角色
    bot.isSleeping = true;
    const wakeBeforeReflex = bot.calls.wake;
    bot.entities[99] = {
      id: 99,
      name: 'zombie',
      type: 'mob',
      kind: 'Hostile mobs',
      position: makeVec3(-2, 64, 0),
    };
    logicNow += 5_000;
    await runtime.pumpReflexNow();
    assert.equal(bot.isSleeping, false, 'P1 反射抢占必须唤醒躺床角色');
    assert.equal(bot.calls.wake, wakeBeforeReflex + 1);

    // dispose() 必须唤醒仍在躺床的角色
    bot.isSleeping = true;
    await runtime.dispose();
    assert.equal(bot.isSleeping, false, 'dispose 停机必须唤醒躺床角色');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ---- 6. Real Worker 沙箱运行 3 个新内置 Task + 2 个升级 Mode + Playbook + Narrative ----
await test('6. Real Worker 运行 goto_position / drop_to_player / sleep_in_bed 与升级版 accompany / seek_attention', async () => {
  assert.ok(BUILTIN_BEHAVIOR_NAMES.length >= 21);
  assert.ok(BEHAVIOR_API_REFERENCE.includes('api.actions.drop'));
  assert.ok(BEHAVIOR_API_REFERENCE.includes('api.actions.activateBlock'));
  assert.ok(BEHAVIOR_API_REFERENCE.includes('api.actions.sleep'));

  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b.code]));
  const runner = new WorkerScriptRunner();

  // 6a. goto_position：真实动态坐标 + 开门通过 + 护栏/脱坑/连续 no_path 失败
  {
    let doorOpen = false;
    let calls = 0;
    let botPos = { x: 0, y: 64, z: 0 };
    let rejectReason = null;
    let pitEscaped = 0;
    const bridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        findPlayer: async () => ({ found: false }),
        findEntity: async () => ({ found: false }),
        findBlock: async () => ({ found: false }),
        findUtilityBlock: async (args) => {
          if (args.kind === 'door' && !doorOpen) {
            return {
              found: true,
              kind: 'door',
              name: 'oak_door',
              position: { x: 3, y: 64, z: 0 },
              distance: 2.0,
              open: false,
              interactable: true,
            };
          }
          return { found: false };
        },
        vitals: async () => ({ health: 20, food: 20, position: botPos }),
      },
      actions: {
        moveNear: async (args) => {
          calls += 1;
          if (rejectReason) return { ok: false, outcome: 'failure', reason: rejectReason };
          if (!doorOpen && args.position.x === 8) {
            return { ok: false, outcome: 'failure', reason: 'no_path' };
          }
          botPos = { ...args.position };
          return { ok: true, outcome: 'success' };
        },
        follow: async () => ({ ok: true }),
        lookAt: async () => ({ ok: true }),
        stepBack: async () => ({ ok: true }),
        dig: async () => ({ ok: true }),
        place: async () => ({ ok: true }),
        equip: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
        escapePit: async () => {
          pitEscaped += 1;
          return { ok: false, outcome: 'failure', reason: 'not_in_pit' };
        },
        activateBlock: async () => {
          doorOpen = true;
          return { ok: true, outcome: 'success', open: true, changed: true };
        },
      },
    };
    const h = runner.start(builtins.get('goto_position'), { x: 8, y: 64, z: 0 }, bridge);
    const res = await h.done;
    assert.equal(res.status, 'completed');
    assert.equal(res.output.ok, true);
    assert.equal(res.output.doorsOpened, 1);
    assert.deepEqual(res.output.finalPosition, { x: 8, y: 64, z: 0 });
    assert.ok(calls >= 2);

    // 传入 null 坐标不得强转成 (0, 0, 0) 行走（顶层 Schema 拦截 + position 嵌套对象拦截）
    const callsBeforeNull = calls;
    const nullTopRes = await runner.start(
      builtins.get('goto_position'),
      { x: null, y: null, z: null },
      bridge,
    ).done;
    assert.equal(nullTopRes.status, 'failed');
    assert.equal(calls, callsBeforeNull, '顶层 null 坐标不得误走向 (0,0,0)');

    const nullPosRes = await runner.start(
      builtins.get('goto_position'),
      { position: { x: null, y: null, z: null } },
      bridge,
    ).done;
    assert.equal(nullPosRes.status, 'completed');
    assert.equal(nullPosRes.output.ok, false);
    assert.equal(nullPosRes.output.reason, 'invalid_position');
    assert.equal(calls, callsBeforeNull, '嵌套 null 坐标不得误走向 (0,0,0)');

    // 活动半径超限直拒
    botPos = { x: 0, y: 64, z: 0 };
    rejectReason = 'out_of_autonomy_radius';
    const radiusRes = await runner.start(builtins.get('goto_position'), { x: 60, y: 64, z: 0 }, bridge).done;
    assert.equal(radiusRes.output.ok, false);
    assert.equal(radiusRes.output.reason, 'out_of_autonomy_radius');

    // 无门且两次 no_path -> 调用 escapePit 并诚实报 no_path
    doorOpen = true;
    rejectReason = 'no_path';
    const noPathRes = await runner.start(builtins.get('goto_position'), { x: 8, y: 64, z: 0 }, bridge).done;
    assert.equal(noPathRes.output.ok, false);
    assert.equal(noPathRes.output.reason, 'no_path');
    assert.ok(pitEscaped >= 1);
  }

  // 6b. drop_to_player：缺货/非法数量/找不到人/遇障禁丢脚下/走近后重追踪递出
  {
    let invCount = 0;
    let botPos = { x: 0, y: 64, z: 0 };
    let playerPos = { x: 8, y: 64, z: 0 };
    let tossed = 0;
    let barrierMode = false;
    let dropForceOutcome = null;
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
    const bridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        findPlayer: async () => ({
          found: true,
          name: 'IriskaDev',
          position: playerPos,
          distance: dist(botPos, playerPos),
        }),
        findEntity: async () => ({ found: false }),
        findBlock: async () => ({ found: false }),
        inventory: async () => ({
          readable: true,
          emptySlots: 20,
          items: invCount > 0 ? [{ name: 'iron_pickaxe', count: invCount }] : [],
        }),
        vitals: async () => ({ health: 20, food: 20, position: botPos }),
      },
      actions: {
        moveNear: async (args) => {
          if (barrierMode) return { ok: false, outcome: 'failure', reason: 'no_path' };
          botPos = { x: args.position.x - 1.5, y: args.position.y, z: args.position.z };
          if (playerPos.x === 8) playerPos = { x: 10, y: 64, z: 0 };
          return { ok: true, outcome: 'success' };
        },
        follow: async () => ({ ok: true }),
        lookAt: async () => ({ ok: true }),
        stepBack: async () => ({ ok: true }),
        dig: async () => ({ ok: true }),
        place: async () => ({ ok: true }),
        equip: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
        escapePit: async () => ({ ok: false, outcome: 'failure', reason: 'not_in_pit' }),
        drop: async (args) => {
          if (dropForceOutcome === 'outcomeUnknown') {
            return { ok: false, outcome: 'outcomeUnknown', reason: 'drop_unconfirmed' };
          }
          tossed += args.count;
          invCount -= args.count;
          return {
            ok: true,
            outcome: 'success',
            itemName: args.itemName,
            droppedCount: args.count,
            remainingCount: invCount,
          };
        },
      },
    };

    const badCountRes = await runner.start(
      builtins.get('drop_to_player'),
      { itemName: 'iron_pickaxe', count: 0 },
      bridge,
    ).done;
    assert.equal(badCountRes.output.ok, false);
    assert.equal(badCountRes.output.reason, 'invalid_drop_count');

    const emptyRes = await runner.start(
      builtins.get('drop_to_player'),
      { itemName: 'iron_pickaxe', count: 1 },
      bridge,
    ).done;
    assert.equal(emptyRes.output.ok, false);
    assert.equal(emptyRes.output.reason, 'item_not_in_inventory');

    // 隔墙 4 格（reachDistance+2 容差之内但 3 次寻路全部 no_path）绝对不得丢在脚下
    invCount = 1;
    botPos = { x: 0, y: 64, z: 0 };
    playerPos = { x: 4, y: 64, z: 0 };
    barrierMode = true;
    const blockedRes = await runner.start(
      builtins.get('drop_to_player'),
      { itemName: 'iron_pickaxe', count: 1 },
      bridge,
    ).done;
    assert.equal(blockedRes.output.ok, false);
    assert.equal(blockedRes.output.reason, 'no_path');
    assert.equal(tossed, 0, '未能靠近玩家时绝不能把物品丢在自己脚下');

    // 正常动态追踪 + outcomeUnknown 上报
    barrierMode = false;
    botPos = { x: 0, y: 64, z: 0 };
    playerPos = { x: 8, y: 64, z: 0 };
    dropForceOutcome = 'outcomeUnknown';
    const unkRes = await runner.start(
      builtins.get('drop_to_player'),
      { itemName: 'iron_pickaxe', count: 1 },
      bridge,
    ).done;
    assert.equal(unkRes.output.ok, false);
    assert.equal(unkRes.output.outcome, 'outcomeUnknown');

    dropForceOutcome = null;
    botPos = { x: 0, y: 64, z: 0 };
    playerPos = { x: 8, y: 64, z: 0 };
    const okRes = await runner.start(
      builtins.get('drop_to_player'),
      { itemName: 'iron_pickaxe', count: 1 },
      bridge,
    ).done;
    assert.equal(okRes.status, 'completed');
    assert.equal(okRes.output.ok, true);
    assert.equal(okRes.output.droppedCount, 1);
    assert.equal(tossed, 1);
  }

  // 6c. sleep_in_bed：天亮唤醒 + 多人保持躺床 + 维度锁 + 睡中遇怪 wake + 白天/无床
  {
    let isSleeping = false;
    let timeOfDay = 14000;
    let dimension = 'minecraft:overworld';
    let hasBed = true;
    let hasThreat = false;
    let wakeCalls = 0;
    const makeSleepBridge = () => ({
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        findPlayer: async () => ({ found: false }),
        findEntity: async (args) =>
          args.kind === 'hostileMob' && hasThreat
            ? { found: true, handle: 'z1', name: 'zombie', distance: 3 }
            : { found: false },
        findBlock: async () => ({ found: false }),
        findUtilityBlock: async (args) =>
          args.kind === 'bed' && hasBed
            ? { found: true, kind: 'bed', name: 'blue_bed', position: { x: 1, y: 64, z: 0 }, distance: 1.5, occupied: false }
            : { found: false },
        vitals: async () => ({
          health: 20,
          food: 20,
          position: { x: 0, y: 64, z: 0 },
          timeOfDay,
          isRaining: false,
          thunderState: 0,
          isSleeping,
          dimension,
        }),
      },
      actions: {
        moveNear: async () => ({ ok: true, outcome: 'success' }),
        follow: async () => ({ ok: true }),
        lookAt: async () => ({ ok: true }),
        stepBack: async () => ({ ok: true }),
        dig: async () => ({ ok: true }),
        place: async () => ({ ok: true }),
        equip: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
        sleep: async () => {
          isSleeping = true;
          return { ok: true, outcome: 'success', isSleeping: true };
        },
        wake: async () => {
          wakeCalls += 1;
          isSleeping = false;
          return { ok: true, outcome: 'success' };
        },
      },
    });

    // 非主世界（下界 / null）不再提前硬拦截，直接放行到 actions.sleep
    for (const dimVal of [null, 'minecraft:the_nether']) {
      dimension = dimVal;
      isSleeping = false;
      const dimRes = await runner.start(builtins.get('sleep_in_bed'), { waitUntilMorning: false }, makeSleepBridge()).done;
      assert.equal(dimRes.output.ok, true);
      assert.equal(dimRes.output.isSleeping, true);
    }
    isSleeping = false;
    dimension = 'minecraft:overworld';

    // 白天无雷暴 & 无床拒绝
    timeOfDay = 6000;
    const dayRes = await runner.start(builtins.get('sleep_in_bed'), {}, makeSleepBridge()).done;
    assert.equal(dayRes.output.ok, false);
    assert.equal(dayRes.output.reason, 'not_night_or_thunderstorm');

    timeOfDay = 14000;
    hasBed = false;
    const noBedRes = await runner.start(builtins.get('sleep_in_bed'), {}, makeSleepBridge()).done;
    assert.equal(noBedRes.output.ok, false);
    assert.equal(noBedRes.output.reason, 'no_bed_found');
    hasBed = true;

    // 多人等其他玩家：超时保持躺床不强行 wake()
    isSleeping = false;
    wakeCalls = 0;
    const waitRes = await runner.start(
      builtins.get('sleep_in_bed'),
      { waitUntilMorning: true, maxWaitMs: 2000 },
      makeSleepBridge(),
    ).done;
    assert.equal(waitRes.status, 'completed');
    assert.equal(waitRes.output.ok, true);
    assert.equal(waitRes.output.status, 'sleeping_waiting_other_players');
    assert.equal(waitRes.output.isSleeping, true);
    assert.equal(wakeCalls, 0, '多人等待超时不得主动起床');

    // 睡着后附近刷怪：默认不强制踢醒；显式传入 wakeOnNearbyHostile: true 且 safeHostileRadius > 0 时立即 wake() 并回报 woke_by_threat
    isSleeping = false;
    wakeCalls = 0;
    const mobSleepBridge = makeSleepBridge();
    mobSleepBridge.sense.findEntity = async (args) => {
      if (args.kind === 'hostileMob' && isSleeping) {
        return { found: true, handle: 'z9', name: 'creeper', distance: 4 };
      }
      return { found: false };
    };
    const wokeThreatRes = await runner.start(
      builtins.get('sleep_in_bed'),
      { waitUntilMorning: true, maxWaitMs: 2500, wakeOnNearbyHostile: true, safeHostileRadius: 8 },
      mobSleepBridge,
    ).done;
    assert.equal(wokeThreatRes.output.ok, false);
    assert.equal(wokeThreatRes.output.status, 'woke_by_threat');
    assert.equal(wakeCalls, 1, '显式开启 wakeOnNearbyHostile 时睡中遇怪必须主动调用 wake 起身警戒');

    isSleeping = false;
    wakeCalls = 0;
    const keepSleepRes = await runner.start(
      builtins.get('sleep_in_bed'),
      { waitUntilMorning: true, maxWaitMs: 2000 },
      mobSleepBridge,
    ).done;
    assert.equal(keepSleepRes.output.ok, true, '默认睡着后不主动自踢起床');
    assert.equal(wakeCalls, 0);

    // 天亮服务器醒来
    isSleeping = false;
    timeOfDay = 14000;
    const bridgeMorning = makeSleepBridge();
    bridgeMorning.sense.vitals = async () => {
      if (isSleeping) {
        isSleeping = false;
        timeOfDay = 500;
      }
      return {
        health: 20,
        food: 20,
        position: { x: 0, y: 64, z: 0 },
        timeOfDay,
        isRaining: false,
        thunderState: 0,
        isSleeping,
        dimension: 'minecraft:overworld',
      };
    };
    const wokeMorning = await runner.start(
      builtins.get('sleep_in_bed'),
      { waitUntilMorning: true, maxWaitMs: 3000 },
      bridgeMorning,
    ).done;
    assert.equal(wokeMorning.output.ok, true);
    assert.equal(wokeMorning.output.status, 'woke_morning');
  }

  // 6d. accompany 递物后 15s 抑制拾取；超时解禁后安全拾取并验证消失
  {
    let msSinceDrop = 2000;
    let movedToDrop = 0;
    let dropPicked = false;
    const logs = [];
    let handleRef = null;
    const appleDrop = {
      handle: 'drop-apple-1',
      category: 'item',
      itemName: 'apple',
      position: { x: 2, y: 64, z: 0 },
      distance: 2,
    };
    const bridge = {
      sense: {
        observe: async () => ({ entities: dropPicked ? [] : [appleDrop], nearbyBlocks: [] }),
        findPlayer: async () => ({
          found: true,
          handle: 'p1',
          name: 'IriskaDev',
          position: { x: 3, y: 64, z: 0 },
          distance: 3,
          crouching: false,
          lookingAtSelf: false,
        }),
        findEntity: async (args) => {
          if (args.kind === 'item' && !dropPicked) {
            return { found: true, ...appleDrop };
          }
          return { found: false };
        },
        findBlock: async () => ({ found: false }),
        inventory: async () => ({ readable: true, emptySlots: 10, items: [] }),
        vitals: async () => ({
          health: 20,
          food: 20,
          position: { x: 0, y: 64, z: 0 },
          msSinceLastDrop: msSinceDrop,
        }),
      },
      actions: {
        moveNear: async (args) => {
          if (args.position.x === 2) {
            movedToDrop += 1;
            dropPicked = true;
          }
          return { ok: true, outcome: 'success' };
        },
        follow: async () => ({ ok: true }),
        lookAt: async () => ({ ok: true }),
        stepBack: async () => ({ ok: true }),
        dig: async () => ({ ok: true }),
        place: async () => ({ ok: true }),
        equip: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
        emote: async () => ({ ok: true }),
      },
    };
    handleRef = runner.start(
      builtins.get('accompany'),
      { pollIntervalMs: 150 },
      bridge,
      { timeoutMs: 0, onLog: (e) => logs.push(e.message) },
    );
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(movedToDrop, 0, '递物后 15 秒抑制窗口内不得捡回掉落物');

    msSinceDrop = 16_000;
    const deadlineWait = Date.now() + 6000;
    while (!logs.some((m) => m.includes('apple')) && Date.now() < deadlineWait) {
      await new Promise((r) => setTimeout(r, 80));
    }
    await handleRef.stop('test-done');
    assert.ok(movedToDrop >= 1, '超出递物抑制窗口且安全有空槽时 accompany 应顺手拾取附近掉落物');
    assert.ok(logs.some((m) => m.includes('apple')));
  }

  // 6d-2. accompany 躺床静默 + unpickupable 掉落物 observe 复核拉黑 + 第二候选回退 + 超距追赶开门
  {
    let isSleepingNow = true;
    let lookCalls = 0;
    let moveCalls = 0;
    let pickedGoodDrop = false;
    let playerFar = false;
    let doorOpen = false;
    let goodPickedOnce = false;
    const logs = [];
    const obsEntities = [
      {
        handle: 'drop-unpickupable',
        category: 'item',
        itemName: 'dirt',
        position: { x: 4, y: 64, z: 0 },
        distance: 4,
      },
      {
        handle: 'drop-good',
        category: 'item',
        itemName: 'diamond',
        position: { x: 1, y: 64, z: 0 },
        distance: 1.5,
      },
    ];
    const bridge2 = {
      sense: {
        observe: async () => ({
          entities: goodPickedOnce ? [obsEntities[0]] : obsEntities,
          nearbyBlocks: [],
        }),
        findPlayer: async () => ({
          found: true,
          handle: 'p1',
          name: 'IriskaDev',
          position: { x: playerFar ? 18 : 3, y: 64, z: 0 },
          distance: playerFar ? 18 : 3,
          crouching: false,
          lookingAtSelf: false,
        }),
        findEntity: async (args) => {
          if (args.kind === 'item') {
            return { found: true, ...obsEntities[0] };
          }
          return { found: false };
        },
        findBlock: async () => ({ found: false }),
        findUtilityBlock: async (args) =>
          args.kind === 'door' && !doorOpen
            ? { found: true, kind: 'door', name: 'oak_door', position: { x: 3, y: 64, z: 0 }, distance: 2, open: false, interactable: true }
            : { found: false },
        inventory: async () => ({ readable: true, emptySlots: 10, items: [] }),
        vitals: async () => ({
          health: 20,
          food: 20,
          position: { x: 0, y: 64, z: 0 },
          msSinceLastDrop: 30_000,
          isSleeping: isSleepingNow,
        }),
      },
      actions: {
        moveNear: async (args) => {
          moveCalls += 1;
          if (args.position.x === 4) {
            // 走到边上但物品仍在场（simulate unpickupable），不得日志报拾取成功并应拉黑！
            return { ok: true, outcome: 'success' };
          }
          if (args.position.x === 1) {
            goodPickedOnce = true;
            pickedGoodDrop = true;
          }
          return { ok: true, outcome: 'success' };
        },
        follow: async () => {
          moveCalls += 1;
          if (!doorOpen) return { ok: false, outcome: 'failure', reason: 'no_path' };
          return { ok: true, outcome: 'success' };
        },
        activateBlock: async () => {
          doorOpen = true;
          return { ok: true, outcome: 'success', open: true, changed: true };
        },
        lookAt: async () => {
          lookCalls += 1;
          return { ok: true };
        },
        stepBack: async () => ({ ok: true }),
        dig: async () => ({ ok: true }),
        place: async () => ({ ok: true }),
        equip: async () => ({ ok: true }),
        stopMove: async () => {
          moveCalls += 1;
          return { ok: true };
        },
        emote: async () => {
          moveCalls += 1;
          return { ok: true };
        },
      },
    };
    const h2 = runner.start(
      builtins.get('accompany'),
      { pollIntervalMs: 150 },
      bridge2,
      { timeoutMs: 0, onLog: (e) => logs.push(e.message) },
    );
    await new Promise((r) => setTimeout(r, 950));
    assert.equal(lookCalls, 0, 'accompany 在 isSleeping=true 时不得执行转头动作');
    assert.equal(moveCalls, 0, 'accompany 在 isSleeping=true 时不得移动或停步');

    isSleepingNow = false;
    const dlPick = Date.now() + 9000;
    while (!pickedGoodDrop && Date.now() < dlPick) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(lookCalls >= 1);
    assert.equal(pickedGoodDrop, true, '未能拾取的第一个掉落物被 observe 拉黑后应回退拾取第二个掉落物');
    assert.ok(!logs.some((m) => m.includes('dirt')), '未从 observe 消失的掉落物严禁假报拾取日志');

    // 超出舒适区追赶遇 no_path 应先尝试开门
    playerFar = true;
    const dlDoor = Date.now() + 5000;
    while (!doorOpen && Date.now() < dlDoor) {
      await new Promise((r) => setTimeout(r, 80));
    }
    await h2.stop('test-done');
    assert.equal(doorOpen, true, 'accompany 超舒适区追赶 no_path 应自动开启挡路门');
  }

  // 6f. Playbook 与 Narrative 检查
  const pbIdx = MC_PLAYBOOK_PROVIDER.getIndex('e');
  assert.ok(
    [...JSON.stringify(pbIdx)].length <= PLAY_PLAYBOOK_INDEX_MAX_CHARS,
    `Playbook 索引序列化不得超过 ${PLAY_PLAYBOOK_INDEX_MAX_CHARS} 码点`,
  );
  assert.ok(pbIdx.topics.some((t) => t.sectionId === 'collaboration_navigation_and_sleep'));
  const pbSec = MC_PLAYBOOK_PROVIDER.getSection('e', 'collaboration_navigation_and_sleep');
  assert.ok(
    pbSec !== null &&
      pbSec.content.includes('goto_position') &&
      pbSec.content.includes('drop_to_player') &&
      pbSec.content.includes('activateBlock') &&
      pbSec.content.includes('sleep_in_bed') &&
      pbSec.content.includes('原生游戏机制'),
  );

  const nar = new McNarrativeTracker();
  assert.equal(
    nar.recordActivityOutcome({
      entityId: 'e1',
      behaviorName: 'mine-resource',
      state: 'succeeded',
      output: { mined: 3 },
      nowMs: 1000,
      occurredAt: '2026-12-01T17:00:00Z',
    }),
    null,
    '废弃旧分支 mine-resource 应已清理',
  );
  const dropNar = nar.recordActivityOutcome({
    entityId: 'e1',
    behaviorName: 'drop_to_player',
    state: 'succeeded',
    output: { itemName: 'bread', droppedCount: 2 },
    nowMs: 2000,
    occurredAt: '2026-12-01T17:00:02Z',
  });
  assert.ok(dropNar !== null && dropNar.text.includes('面包') && !dropNar.text.includes('bread'));
  const dropUnkNar = nar.recordActivityOutcome({
    entityId: 'e1',
    behaviorName: 'drop_to_player',
    state: 'outcome-unknown',
    output: { itemName: 'diamond', reason: 'outcome_unknown' },
    nowMs: 25_000,
    occurredAt: '2026-12-01T17:00:25Z',
  });
  assert.ok(dropUnkNar !== null && dropUnkNar.text.includes('钻石') && !dropUnkNar.text.includes('diamond'));
  const gotoFailNar = nar.recordActivityOutcome({
    entityId: 'e1',
    behaviorName: 'goto_position',
    state: 'failed',
    output: { reason: 'out_of_autonomy_radius' },
    nowMs: 45_000,
    occurredAt: '2026-12-01T17:00:45Z',
  });
  assert.ok(gotoFailNar !== null && gotoFailNar.text.includes('安全范围'));
  const gatherLowNar = nar.recordActivityOutcome({
    entityId: 'e1',
    behaviorName: 'gather',
    state: 'failed',
    output: { gathered: 5, reason: 'inventory_low' },
    nowMs: 65_000,
    occurredAt: '2026-12-01T17:01:05Z',
  });
  assert.ok(gatherLowNar !== null && gatherLowNar.text.includes('5'));
  const sleepNar = nar.recordActivityOutcome({
    entityId: 'e1',
    behaviorName: 'sleep_in_bed',
    state: 'succeeded',
    output: { status: 'sleeping_waiting_other_players' },
    nowMs: 85_000,
    occurredAt: '2026-12-01T17:01:25Z',
  });
  assert.ok(sleepNar !== null && sleepNar.text.includes('躺到床上'));
});

await test('批 3B 回归：红石与功能方块激活(A11)、useItemOnBlock 工具扩展(A12)、白天设重生/雨天/史莱姆放行(A13) 与新作物(A14)', async () => {
  const { useItemOnBlock, scanNearbyCrops, harvestMatureCrop } = await importDist('primitives/interaction.js');

  assert.equal(isActivatableBlockName('repeater'), true);
  assert.equal(isActivatableBlockName('campfire'), true);
  assert.equal(isActivatableBlockName('composter'), true);
  assert.equal(isNightOrThunderstorm({ timeOfDay: 12050, isRaining: true }), true, '雨天 12010+ 应允许入睡');

  // 白天 setSpawnOnly + 史莱姆不阻睡 + cave_vines / sugar_cane / nether_wart 扫描与收获
  const blocks = new Map([
    ['1,64,0', makeBlock('red_bed', { x: 1, y: 64, z: 0 }, { occupied: false }, { occupied: false })],
    ['2,64,0', makeBlock('repeater', { x: 2, y: 64, z: 0 }, { delay: 1 })],
    ['0,63,1', makeBlock('soul_sand', { x: 0, y: 63, z: 1 })],
    ['0,64,1', makeBlock('nether_wart', { x: 0, y: 64, z: 1 }, { age: 3 })],
    ['0,63,2', makeBlock('sand', { x: 0, y: 63, z: 2 })],
    ['0,64,2', makeBlock('sugar_cane', { x: 0, y: 64, z: 2 }, { age: 0 })],
    ['0,65,2', makeBlock('sugar_cane', { x: 0, y: 65, z: 2 }, { age: 0 })],
    ['-1,65,0', makeBlock('cave_vines', { x: -1, y: 65, z: 0 }, { berries: true })],
    ['0,64,-1', makeBlock('air', { x: 0, y: 64, z: -1 }, {}, {})],
  ]);
  const bag = [
    { name: 'glass_bottle', count: 1 },
    { name: 'nether_wart', count: 2 },
  ];
  let activateCount = 0;
  let sleepCount = 0;
  const origMake = makeBlock('dirt', { x: 0, y: 63, z: 0 });
  const bot = {
    entity: { id: 1, position: makeVec3(0.5, 64, 0.5), yaw: 0, pitch: 0 },
    time: { timeOfDay: 6000, day: 1 },
    isRaining: false,
    thunderState: 0,
    game: { dimension: 'minecraft:overworld' },
    isSleeping: false,
    heldItem: null,
    entities: {
      10: { id: 10, name: 'slime', type: 'hostile', position: makeVec3(3, 64, 0) },
    },
    inventory: { items: () => bag },
    itemByName: (n) => bag.find((x) => x.name === n) ?? null,
    blockAt: (v) => blocks.get(`${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`) ?? makeBlock('air', v),
    lookAt: async () => {},
    equip: async (it) => { bot.heldItem = it; },
    activateBlock: async (blk) => {
      activateCount += 1;
      if (blk.name === 'cave_vines') {
        blocks.set('-1,65,0', makeBlock('cave_vines', { x: -1, y: 65, z: 0 }, { berries: false }));
      }
    },
    sleep: async () => { sleepCount += 1; bot.isSleeping = true; },
    dig: async (blk) => {
      const p = blk.position;
      blocks.set(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`, makeBlock('air', p));
    },
    placeBlock: async (ref, fv) => {
      const tx = Math.floor(ref.position.x + fv.x);
      const ty = Math.floor(ref.position.y + fv.y);
      const tz = Math.floor(ref.position.z + fv.z);
      blocks.set(`${tx},${ty},${tz}`, makeBlock('nether_wart', { x: tx, y: ty, z: tz }, { age: 0 }));
    },
  };
  assert.equal(origMake.name, 'dirt');

  // 白天 setSpawnOnly 与 activateBlock({ setSpawn: true })
  const rSpawn = await sleepInBed(bot)({ position: { x: 1, y: 64, z: 0 }, setSpawnOnly: true }, makeCtx());
  assert.equal(rSpawn.outcome, 'success');
  assert.equal(rSpawn.output.spawnPointSet, true);
  assert.equal(sleepCount, 0);

  const rBedAct = await activateBlock(bot)({ position: { x: 1, y: 64, z: 0 }, setSpawn: true }, makeCtx());
  assert.equal(rBedAct.outcome, 'success');
  assert.equal((await activateBlock(bot)({ position: { x: 2, y: 64, z: 0 } }, makeCtx())).outcome, 'success');

  // 夜晚旁有史莱姆时允许入睡
  bot.time.timeOfDay = 14000;
  const rSlimeSleep = await sleepInBed(bot)({ position: { x: 1, y: 64, z: 0 } }, makeCtx());
  assert.equal(rSlimeSleep.outcome, 'success', '史莱姆不应阻止玩家入睡');

  // useItemOnBlock 扩展：glass_bottle 走 activateBlock 而非 placeBlock
  const beforeActs = activateCount;
  const rBottle = await useItemOnBlock(bot)({ position: { x: 2, y: 64, z: 0 }, itemName: 'glass_bottle' }, makeCtx());
  assert.equal(rBottle.outcome, 'success');
  assert.equal(activateCount, beforeActs + 1);

  // scanNearbyCrops & harvestMatureCrop：nether_wart / cave_vines / sugar_cane(只收上节保留底节)
  const crops = scanNearbyCrops(bot, { maxDistance: 5 });
  assert.ok(crops.some((c) => c.name === 'nether_wart'));
  assert.ok(crops.some((c) => c.name === 'cave_vines'));
  assert.ok(crops.some((c) => c.name === 'sugar_cane' && c.position.y === 65));
  assert.ok(!crops.some((c) => c.name === 'sugar_cane' && c.position.y === 64), '甘蔗底节应保留以供再生');

  const rVines = await harvestMatureCrop(bot)({ position: { x: -1, y: 65, z: 0 } }, makeCtx());
  assert.equal(rVines.outcome, 'success');
  const rWart = await harvestMatureCrop(bot)({ position: { x: 0, y: 64, z: 1 } }, makeCtx());
  assert.equal(rWart.outcome, 'success');
  assert.equal(rWart.output.replanted, true);
  const rCane = await harvestMatureCrop(bot)({ position: { x: 0, y: 65, z: 2 } }, makeCtx());
  assert.equal(rCane.outcome, 'success');
});

await test('8. sleep_in_bed 指定坐标（position/target/x,y,z）寻路靠近后入睡与默认回退', async () => {
  const runner = new WorkerScriptRunner();
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b.code]));

  const runSleepWithParams = async (params, { nearBed = { x: 1, y: 64, z: 0 }, selfPos = { x: 0, y: 64, z: 0 }, hasNearBed = true } = {}) => {
    const movedTo = [];
    const sleptAt = [];
    let findUtilityCalls = 0;
    const res = await runner.start(
      builtins.get('sleep_in_bed'),
      params,
      {
        sense: {
          vitals: async () => ({
            health: 20,
            food: 20,
            position: selfPos,
            timeOfDay: 14000,
            isRaining: false,
            thunderState: 0,
            isSleeping: false,
            dimension: 'minecraft:overworld',
          }),
          findUtilityBlock: async (args) => {
            findUtilityCalls += 1;
            if (args.kind === 'bed' && hasNearBed) {
              return { found: true, kind: 'bed', name: 'red_bed', position: nearBed, distance: 1.5, occupied: false };
            }
            return { found: false };
          },
          findEntity: async () => ({ found: false }),
        },
        actions: {
          moveNear: async (args) => {
            movedTo.push(args.position);
            return { ok: true, outcome: 'success' };
          },
          stopMove: async () => ({ ok: true }),
          sleep: async (args) => {
            sleptAt.push(args.position);
            return { ok: true, outcome: 'success', isSleeping: true };
          },
        },
      },
      { timeoutMs: 3000 },
    ).done;
    return { res, movedTo, sleptAt, findUtilityCalls };
  };

  // 8a. position 对象 { x, y, z }
  const rObj = await runSleepWithParams({ position: { x: 8, y: 64, z: -5 }, waitUntilMorning: false });
  assert.equal(rObj.res.output.ok, true);
  assert.deepEqual(rObj.movedTo, [{ x: 8, y: 64, z: -5 }]);
  assert.deepEqual(rObj.sleptAt, [{ x: 8, y: 64, z: -5 }]);
  assert.equal(rObj.findUtilityCalls, 0, '显式传入 position 时不应再去泛搜其他床');

  // 8b. position 数组 [x, y, z]
  const rArr = await runSleepWithParams({ position: [9.7, 64, 3.2], waitUntilMorning: false });
  assert.equal(rArr.res.output.ok, true);
  assert.deepEqual(rArr.sleptAt, [{ x: 9, y: 64, z: 3 }]);

  // 8c. target 对象与字符串
  const rTargetObj = await runSleepWithParams({ target: { x: 5, y: 64, z: 5 }, waitUntilMorning: false });
  assert.equal(rTargetObj.res.output.ok, true);
  assert.deepEqual(rTargetObj.sleptAt, [{ x: 5, y: 64, z: 5 }]);

  const rTargetStr = await runSleepWithParams({ target: '4, 65, -2', waitUntilMorning: false });
  assert.equal(rTargetStr.res.output.ok, true);
  assert.deepEqual(rTargetStr.sleptAt, [{ x: 4, y: 65, z: -2 }]);

  // 8d. 顶层 x, y, z 别名
  const rXYZ = await runSleepWithParams({ x: -3, y: 64, z: 6, waitUntilMorning: false });
  assert.equal(rXYZ.res.output.ok, true);
  assert.deepEqual(rXYZ.sleptAt, [{ x: -3, y: 64, z: 6 }]);

  // 8e. 无效显式坐标不悄悄回退找最近床，直接报 invalid_position
  const rBad = await runSleepWithParams({ position: { x: 'bad', y: 64, z: 0 }, waitUntilMorning: false });
  assert.equal(rBad.res.output.ok, false);
  assert.equal(rBad.res.output.reason, 'invalid_position');
  assert.equal(rBad.findUtilityCalls, 0);

  // 8f. 未传坐标保持既有找最近床逻辑
  const rFallback = await runSleepWithParams({ waitUntilMorning: false }, { nearBed: { x: 2, y: 64, z: 1 } });
  assert.equal(rFallback.res.output.ok, true);
  assert.equal(rFallback.findUtilityCalls, 1);
  assert.deepEqual(rFallback.sleptAt, [{ x: 2, y: 64, z: 1 }]);

  // 8g. CharacterRuntime.runBehavior 入参校验放行 position({x,y,z} / [x,y,z]) / target / x,y,z
  const tmpDir = mkdtempSync(join(tmpdir(), 'wisp-sleep-pos-rt-'));
  try {
    const bedBlocks = new Map();
    bedBlocks.set('1,64,0', makeBlock('red_bed', { x: 1, y: 64, z: 0 }, { occupied: false }));
    bedBlocks.set('2,64,0', makeBlock('blue_bed', { x: 2, y: 64, z: 0 }, { occupied: false }));
    const sleptPositions = [];
    const rtBot = Object.assign(new EventEmitter(), {
      username: 'SleepPosBot',
      version: '1.21.1',
      players: {},
      physics: { gravity: 0.08 },
      entity: { id: 1, position: makeVec3(0.5, 64, 0.5), velocity: { x: 0, y: 0, z: 0 }, onGround: true, height: 1.8, yaw: 0, pitch: 0 },
      entities: {},
      heldItem: null,
      health: 20,
      food: 20,
      time: { timeOfDay: 14000, day: 1 },
      isRaining: false,
      thunderState: 0,
      game: { dimension: 'minecraft:overworld' },
      isSleeping: false,
      inventory: { items: () => [], emptySlotCount: () => 36 },
      blockAt: (v) => bedBlocks.get(`${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`) ?? makeBlock('air', v),
      waitForTicks: async () => {},
      chat: () => {},
      clearControlStates: () => {},
      sleep: async (blk) => {
        sleptPositions.push({ x: blk.position.x, y: blk.position.y, z: blk.position.z });
        rtBot.isSleeping = true;
      },
    });
    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'SleepPosBot', offlineMode: true, viewDistance: 16 },
      async () => rtBot,
    );
    await conn.connect();
    const rtRunner = new WorkerScriptRunner();
    const store = new BehaviorScriptStore({
      dataDir: tmpDir,
      builtins: loadBuiltinBehaviors(),
      validator: rtRunner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const rt = new CharacterRuntime({
      entityId: 'ent_sleep_pos',
      username: 'SleepPosBot',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_sleep_pos'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: rtRunner,
      scriptStore: store,
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      now: () => Date.now(),
    });

    for (const paramCase of [
      { position: { x: 2, y: 64, z: 0 }, waitUntilMorning: false },
      { position: [2, 64, 0], waitUntilMorning: false },
      { target: { x: 2, y: 64, z: 0 }, waitUntilMorning: false },
      { x: 2, y: 64, z: 0, waitUntilMorning: false },
    ]) {
      rtBot.isSleeping = false;
      const runStart = await rt.runBehavior('sleep_in_bed', paramCase);
      assert.equal(runStart.ok, true, `CharacterRuntime 应放行 sleep_in_bed 参数 ${JSON.stringify(paramCase)}: ${JSON.stringify(runStart)}`);
      const deadline = Date.now() + 3000;
      while (rt.getStatus().activeBehavior !== null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(rtBot.isSleeping, true);
    }
    assert.deepEqual(sleptPositions, [
      { x: 2, y: 64, z: 0 },
      { x: 2, y: 64, z: 0 },
      { x: 2, y: 64, z: 0 },
      { x: 2, y: 64, z: 0 },
    ]);
    await rt.dispose();
    await conn.disconnect();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test('9. updateSignBlock 受控告示牌写字原语：正反面、4行/45字边界与不可写校验', async () => {
  assert.equal(isSignBlockName('oak_sign'), true);
  assert.equal(isSignBlockName('spruce_wall_sign'), true);
  assert.equal(isSignBlockName('bamboo_hanging_sign'), true);
  assert.equal(isSignBlockName('cherry_wall_hanging_sign'), true);
  assert.equal(isSignBlockName('oak_planks'), false);

  const calls = [];
  const blocks = new Map();
  blocks.set('1,64,0', makeBlock('oak_sign', { x: 1, y: 64, z: 0 }));
  blocks.set('2,64,0', makeBlock('cherry_hanging_sign', { x: 2, y: 64, z: 0 }));
  blocks.set('3,64,0', makeBlock('oak_sign', { x: 3, y: 64, z: 0 }, {}, { entity: { is_waxed: 1 } }));
  blocks.set('1,64,1', makeBlock('stone', { x: 1, y: 64, z: 1 }));
  blocks.set('10,64,0', makeBlock('oak_sign', { x: 10, y: 64, z: 0 }));

  const bot = {
    entity: { id: 1, position: makeVec3(0.5, 64, 0.5), yaw: 0, pitch: 0 },
    blockAt: (v) => blocks.get(`${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`) ?? null,
    lookAt: async () => {},
    updateSign: (blk, text, back = false) => {
      calls.push({ pos: blk.position, name: blk.name, text, back });
    },
  };

  // 正面 4 行 x 45 字符边界通过
  const line45 = 'a'.repeat(45);
  const rFront = await updateSignBlock(bot)(
    { position: { x: 1, y: 64, z: 0 }, text: `L1\nL2\nL3\n${line45}` },
    makeCtx(),
  );
  assert.equal(rFront.outcome, 'success');
  assert.equal(rFront.output.back, false);
  assert.equal(rFront.output.lineCount, 4);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].back, false);

  // 背面写 *_hanging_sign 通过
  const rBack = await updateSignBlock(bot)(
    { position: { x: 2, y: 64, z: 0 }, text: '背面提示', back: true },
    makeCtx(),
  );
  assert.equal(rBack.outcome, 'success');
  assert.equal(rBack.output.back, true);
  assert.equal(rBack.output.blockName, 'cherry_hanging_sign');
  assert.equal(calls[1].back, true);
  assert.equal(calls[1].text, '背面提示');

  // 超过 4 行报错
  const rTooManyLines = await updateSignBlock(bot)(
    { position: { x: 1, y: 64, z: 0 }, text: '1\n2\n3\n4\n5' },
    makeCtx(),
  );
  assert.equal(rTooManyLines.outcome, 'failure');
  assert.equal(rTooManyLines.reason, 'sign_too_many_lines');

  // 超过 45 字符报错
  const rTooLong = await updateSignBlock(bot)(
    { position: { x: 1, y: 64, z: 0 }, text: 'b'.repeat(46) },
    makeCtx(),
  );
  assert.equal(rTooLong.outcome, 'failure');
  assert.equal(rTooLong.reason, 'sign_line_too_long');

  // 涂蜡告示牌不可写
  const rWaxed = await updateSignBlock(bot)(
    { position: { x: 3, y: 64, z: 0 }, text: '试写' },
    makeCtx(),
  );
  assert.equal(rWaxed.outcome, 'failure');
  assert.equal(rWaxed.reason, 'sign_not_writable');

  // 非告示牌方块报错
  const rNotSign = await updateSignBlock(bot)(
    { position: { x: 1, y: 64, z: 1 }, text: '试写' },
    makeCtx(),
  );
  assert.equal(rNotSign.outcome, 'failure');
  assert.equal(rNotSign.reason, 'not_a_sign');

  // 超距报错
  const rTooFar = await updateSignBlock(bot)(
    { position: { x: 10, y: 64, z: 0 }, text: '太远了' },
    makeCtx(),
  );
  assert.equal(rTooFar.outcome, 'failure');
  assert.equal(rTooFar.reason, 'block_too_far');

  // 不可写（缺少 bot.updateSign）报错
  const botNoUpdate = { ...bot, updateSign: undefined };
  const rUnavailable = await updateSignBlock(botNoUpdate)(
    { position: { x: 1, y: 64, z: 0 }, text: '无能力' },
    makeCtx(),
  );
  assert.equal(rUnavailable.outcome, 'failure');
  assert.equal(rUnavailable.reason, 'update_sign_unavailable');
  assert.equal(calls.length, 2, '所有校验失败分支不得触发 bot.updateSign');
});

await test('10. goto_position 已知矿道跨层复用与大高差非破坏首轮防线', async () => {
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b.code]));
  const runner = new WorkerScriptRunner();

  // 10a. |ΔY| >= 12 时自动调用 api.sense.findMineRoute 依次沿矿道路点前行，且首轮禁 allowDig/allowPlace
  {
    let botPos = { x: 0, y: 64, z: 0 };
    const moveCalls = [];
    const routeCalls = [];
    const bridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        findPlayer: async () => ({ found: false }),
        findEntity: async () => ({ found: false }),
        findBlock: async () => ({ found: false }),
        findUtilityBlock: async () => ({ found: false }),
        findMineRoute: async (args) => {
          routeCalls.push(args);
          return {
            found: true,
            direction: 'down',
            waypoints: [
              { x: 10, y: 58, z: 0 },
              { x: 20, y: 46, z: 0 },
            ],
            passage: { label: '火把阶梯矿道', isStairs: true, hasTorches: true },
          };
        },
        vitals: async () => ({ health: 20, food: 20, position: botPos }),
      },
      actions: {
        moveNear: async (args) => {
          moveCalls.push({
            pos: { ...args.position },
            allowDig: args.allowDig === true,
            allowPlace: args.allowPlace === true,
          });
          botPos = { ...args.position };
          return { ok: true, outcome: 'success' };
        },
        follow: async () => ({ ok: true }),
        lookAt: async () => ({ ok: true }),
        stepBack: async () => ({ ok: true }),
        dig: async () => ({ ok: true }),
        place: async () => ({ ok: true }),
        equip: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
        escapePit: async () => ({ ok: false, outcome: 'failure', reason: 'not_in_pit' }),
        activateBlock: async () => ({ ok: false }),
      },
    };

    const h = runner.start(
      builtins.get('goto_position'),
      { x: 24, y: 46, z: 2, allowDig: true, allowPlace: true },
      bridge,
    );
    const res = await h.done;
    assert.equal(res.status, 'completed');
    assert.equal(res.output.ok, true);
    assert.equal(res.output.usedMinePassage, true);
    assert.equal(routeCalls.length, 1);
    assert.equal(moveCalls.length, 3, `应依次经两段矿道路点再到终点: ${JSON.stringify(moveCalls)}`);
    assert.deepEqual(moveCalls[0].pos, { x: 10, y: 58, z: 0 });
    assert.equal(moveCalls[0].allowDig, false, '矿道段首轮必须禁止随手挖洞');
    assert.equal(moveCalls[0].allowPlace, false, '矿道段首轮必须禁止随手垫块');
    assert.deepEqual(moveCalls[1].pos, { x: 20, y: 46, z: 0 });
    assert.equal(moveCalls[1].allowDig, false);
    assert.deepEqual(moveCalls[2].pos, { x: 24, y: 46, z: 2 });
  }

  // 10b. 无已知矿道但 |ΔY| >= 15 且水平<=12 时，即使入参传 allowDig:true，首轮也先走非破坏探路，no_path 后再允许挖
  {
    let botPos = { x: 0, y: 64, z: 0 };
    const attempts = [];
    const bridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        findPlayer: async () => ({ found: false }),
        findEntity: async () => ({ found: false }),
        findBlock: async () => ({ found: false }),
        findUtilityBlock: async () => ({ found: false }),
        findMineRoute: async () => ({ found: false, reason: 'no_passages_recorded' }),
        vitals: async () => ({ health: 20, food: 20, position: botPos }),
      },
      actions: {
        moveNear: async (args) => {
          attempts.push({
            allowDig: args.allowDig === true,
            allowPlace: args.allowPlace === true,
          });
          if (attempts.length === 1) {
            return { ok: false, outcome: 'failure', reason: 'no_path' };
          }
          botPos = { ...args.position };
          return { ok: true, outcome: 'success' };
        },
        follow: async () => ({ ok: true }),
        lookAt: async () => ({ ok: true }),
        stepBack: async () => ({ ok: true }),
        dig: async () => ({ ok: true }),
        place: async () => ({ ok: true }),
        equip: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
        escapePit: async () => ({ ok: false, outcome: 'failure', reason: 'not_in_pit' }),
        activateBlock: async () => ({ ok: false }),
      },
    };

    const h = runner.start(
      builtins.get('goto_position'),
      { x: 4, y: 44, z: 3, allowDig: true, allowPlace: true },
      bridge,
    );
    const res = await h.done;
    assert.equal(res.status, 'completed');
    assert.equal(res.output.ok, true);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].allowDig, false, '大高差近水平首轮应先禁用 allowDig 避免直接打 1x1 竖井');
    assert.equal(attempts[0].allowPlace, false);
    assert.equal(attempts[1].allowDig, true, '首轮 no_path 后第二轮应恢复入参显式 allowDig');
    assert.equal(attempts[1].allowPlace, true);
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`\nMC9 总结：通过 ${results.length - failed.length} / ${results.length}`);
if (failed.length > 0) process.exit(1);
