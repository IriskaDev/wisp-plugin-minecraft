#!/usr/bin/env node
/**
 * 离线回归测试 MC28：Wave 1 四项专项验收（#withHandAction 死锁自愈、原语超时/中止与参数容错、
 * mc-world-view 稳定与防轮询、CerebellumBlackbox 环形缓冲与异常快照转储）。
 *
 * 仅导入 ../dist/*。运行：node tests/mc-wave1-handlock-pacing-blackbox.mjs
 */

import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIST_DIR = new URL('../dist/', import.meta.url);

async function importDist(relPath) {
  return import(new URL(relPath, DIST_DIR).href);
}

const mcPluginModule = await importDist('index.js');
const {
  BEHAVIOR_API_REFERENCE,
  BUILTIN_BEHAVIOR_METAS,
  BehaviorScriptStore,
  CerebellumBlackbox,
  CharacterRuntime,
  HandActionLockError,
  McConnection,
  McSupervisor,
  PerEntityHaltBarrier,
  WorkerScriptRunner,
  createDefaultCerebellumMovementBackend,
  createMcRuntimeVfsHost,
  createMcTools,
  createMcVfsMountSpec,
  loadBuiltinBehaviors,
  makeMineflayerFactory,
} = mcPluginModule;

const { McNarrativeTracker, describeObservation } = await importDist('perception/narrative.js');
const { McReflexChannels } = await importDist('reflex/channels.js');
const { buildDefaultExecutorActions, adaptMovableToMcBot } = await importDist('primitives/movement.js');
const { linkAbortSignals, runWithTimeoutAndAbort } = await importDist('primitives/timeout-guard.js');
const { CombatCoordinator } = await importDist('runtime/combat-coordinator.js');
const {
  attackEntity,
  attackHostileEntity,
  defendWithShield,
  digBlock,
  eatFood,
  equipItem,
  placeBlock,
  waitTicks,
} = await importDist('primitives/world.js');
const { escapePit } = await importDist('primitives/pit-escape.js');

let total = 0;
let passed = 0;
const failures = [];

async function test(title, fn) {
  total += 1;
  const t0 = Date.now();
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${title}  (${Date.now() - t0}ms)`);
  } catch (err) {
    failures.push({ title, err });
    console.error(`FAIL  ${title}  (${Date.now() - t0}ms)`);
    console.error(err);
  }
}

async function waitFor(predicate, timeoutMs = 5000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(await predicate());
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeVec(x, y, z) {
  return {
    x,
    y,
    z,
    floored() {
      return makeVec(Math.floor(x), Math.floor(y), Math.floor(z));
    },
    offset(dx, dy, dz) {
      return makeVec(x + dx, y + dy, z + dz);
    },
    distanceTo(other) {
      return Math.hypot(x - other.x, y - other.y, z - other.z);
    },
    clone() {
      return makeVec(x, y, z);
    },
  };
}

function keyOf(x, y, z) {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
}

function makeBlock(name, x, y, z, extra = {}) {
  const isPassable =
    name === 'air' ||
    name === 'cave_air' ||
    name === 'void_air' ||
    name === 'water' ||
    name === 'flowing_water' ||
    name === 'short_grass';
  const props = { ...(extra.properties ?? {}) };
  const blk = {
    name,
    type: extra.type ?? 1,
    diggable: extra.diggable ?? (name !== 'air' && name !== 'bedrock' && name !== 'water'),
    boundingBox: extra.boundingBox ?? (isPassable ? 'empty' : 'block'),
    position: makeVec(Math.floor(x), Math.floor(y), Math.floor(z)),
    hardness: extra.hardness ?? 1.5,
    ...(extra.open !== undefined ? { open: extra.open } : {}),
    getProperties() {
      return { ...props };
    },
    _properties: props,
  };
  return blk;
}

function buildFlatWorld(minX = -10, maxX = 10, minZ = -10, maxZ = 10, floorY = 63) {
  const blocks = new Map();
  for (let x = minX; x <= maxX; x += 1) {
    for (let z = minZ; z <= maxZ; z += 1) {
      blocks.set(keyOf(x, floorY - 1, z), makeBlock('stone', x, floorY - 1, z));
      blocks.set(keyOf(x, floorY, z), makeBlock('grass_block', x, floorY, z));
      for (let y = floorY + 1; y <= floorY + 4; y += 1) {
        blocks.set(keyOf(x, y, z), makeBlock('air', x, y, z, { diggable: false, boundingBox: 'empty' }));
      }
    }
  }
  return blocks;
}

function makeMockBot(options = {}) {
  const emitter = new EventEmitter();
  const state = {
    x: options.x ?? 0.5,
    y: options.y ?? 64,
    z: options.z ?? 0.5,
    yaw: options.yaw ?? 0,
    pitch: 0,
    health: options.health ?? 20,
    food: options.food ?? 20,
    oxygenLevel: options.oxygenLevel ?? 20,
    onGround: options.onGround ?? true,
    isInWater: options.isInWater ?? false,
    isSleeping: false,
    dimension: options.dimension ?? 'overworld',
    timeOfDay: options.timeOfDay ?? 1000,
  };

  const blocks = options.blocks ?? buildFlatWorld();
  const setBlock = (x, y, z, name, extra = {}) => {
    const bx = Math.floor(x);
    const by = Math.floor(y);
    const bz = Math.floor(z);
    blocks.set(keyOf(bx, by, bz), makeBlock(name, bx, by, bz, extra));
  };

  const invSlots = new Array(46).fill(null);
  const items = [];
  for (const rawItem of options.items ?? []) {
    const slot = rawItem.slot ?? (items.length < 36 ? 9 + items.length : 36);
    const item = { name: rawItem.name, count: rawItem.count ?? 1, type: rawItem.type ?? 1, slot };
    items.push(item);
    invSlots[slot] = item;
  }
  if (options.offHandItem) {
    invSlots[45] = { ...options.offHandItem, slot: 45 };
  }
  let heldItem = options.heldItem ? { ...options.heldItem } : null;

  const entities = { ...(options.entities ?? {}) };
  const players = { ...(options.players ?? {}) };
  const timers = new Set();
  const trackTimer = (id) => {
    timers.add(id);
    return id;
  };
  const delayTracked = (ms) =>
    new Promise((resolve) => {
      const id = setTimeout(() => {
        timers.delete(id);
        resolve();
      }, ms);
      timers.add(id);
    });

  const calls = {
    dig: [],
    stopDigging: 0,
    placeBlock: [],
    attack: [],
    equip: [],
    unequip: [],
    activateBlock: [],
    activateItem: [],
    deactivateItem: 0,
    lookAt: [],
    look: [],
    controlStates: [],
    clearControlStates: 0,
  };

  const bot = Object.assign(emitter, {
    username: options.username ?? 'Wave1Bot',
    entity: {
      id: 1,
      name: 'player',
      username: options.username ?? 'Wave1Bot',
      type: 'player',
      position: {
        get x() {
          return state.x;
        },
        set x(v) {
          state.x = v;
        },
        get y() {
          return state.y;
        },
        set y(v) {
          state.y = v;
        },
        get z() {
          return state.z;
        },
        set z(v) {
          state.z = v;
        },
      },
      velocity: { x: 0, y: 0, z: 0 },
      get yaw() {
        return state.yaw;
      },
      set yaw(v) {
        state.yaw = v;
      },
      get pitch() {
        return state.pitch;
      },
      get onGround() {
        return state.onGround;
      },
      set onGround(v) {
        state.onGround = v;
      },
      get isInWater() {
        return state.isInWater;
      },
      get isAlive() {
        return state.health > 0;
      },
    },
    get health() {
      return state.health;
    },
    set health(v) {
      state.health = v;
    },
    get food() {
      return state.food;
    },
    set food(v) {
      state.food = v;
    },
    foodSaturation: 5,
    get oxygenLevel() {
      return state.oxygenLevel;
    },
    get isInWater() {
      return state.isInWater;
    },
    get isSleeping() {
      return state.isSleeping;
    },
    get heldItem() {
      return heldItem;
    },
    set heldItem(v) {
      heldItem = v;
    },
    game: {
      get dimension() {
        return state.dimension;
      },
      gameMode: 'survival',
    },
    time: {
      get timeOfDay() {
        return state.timeOfDay;
      },
      day: 1,
    },
    isRaining: false,
    thunderState: 0,
    physics: { gravity: 0.08 },
    entities,
    players,
    inventory: {
      hotbarStart: 36,
      slots: invSlots,
      items: () => items.filter((i) => i.count > 0),
      emptySlotCount: () => Math.max(0, 36 - items.length),
    },
    itemByName: (name) => items.find((i) => i.name === name && i.count > 0) ?? null,
    entityById: (id) => entities[String(id)] ?? null,
    blockAt: (pos) => {
      if (pos === null || pos === undefined) return null;
      return blocks.get(keyOf(pos.x, pos.y, pos.z)) ?? null;
    },
    lookAt: async (pos, force) => {
      calls.lookAt.push({ pos, force });
      if (options.onLookAt) return options.onLookAt(pos, force, delayTracked);
    },
    look: async (yaw, pitch, force) => {
      state.yaw = yaw;
      state.pitch = pitch;
      calls.look.push({ yaw, pitch, force });
    },
    dig: async (blk, forceLook) => {
      calls.dig.push({ pos: blk?.position, name: blk?.name, forceLook });
      if (options.onDig) return options.onDig(blk, delayTracked);
      if (blk?.position) {
        setBlock(blk.position.x, blk.position.y, blk.position.z, 'air', {
          diggable: false,
          boundingBox: 'empty',
        });
      }
    },
    stopDigging: () => {
      calls.stopDigging += 1;
      if (options.onStopDigging) options.onStopDigging();
    },
    placeBlock: async (refBlock, faceVec) => {
      calls.placeBlock.push({ ref: refBlock?.position, face: faceVec });
      if (options.onPlaceBlock) return options.onPlaceBlock(refBlock, faceVec, delayTracked);
      if (refBlock?.position && faceVec) {
        const px = Math.floor(refBlock.position.x + faceVec.x);
        const py = Math.floor(refBlock.position.y + faceVec.y);
        const pz = Math.floor(refBlock.position.z + faceVec.z);
        setBlock(px, py, pz, heldItem?.name ?? 'cobblestone');
      }
    },
    attack: async (ent) => {
      calls.attack.push({ id: ent?.id, name: ent?.name });
      if (options.onAttack) return options.onAttack(ent, delayTracked);
    },
    equip: async (item, destination = 'hand') => {
      calls.equip.push({ name: item?.name, destination });
      if (options.onEquip) await options.onEquip(item, destination, delayTracked);
      if (destination === 'off-hand') {
        invSlots[45] = item ? { ...item, slot: 45 } : null;
      } else if (destination === 'hand') {
        heldItem = item ? { ...item } : null;
        bot.heldItem = heldItem;
      }
    },
    unequip: async (destination = 'hand') => {
      calls.unequip.push({ destination });
      if (options.onUnequip) await options.onUnequip(destination, delayTracked);
      if (destination === 'off-hand') {
        invSlots[45] = null;
      } else if (destination === 'hand') {
        heldItem = null;
        bot.heldItem = null;
      }
    },
    activateBlock: async (blk) => {
      calls.activateBlock.push({ pos: blk?.position, name: blk?.name });
      if (options.onActivateBlock) return options.onActivateBlock(blk, delayTracked);
      if (blk?.position) {
        const nextOpen = !(blk.open === true);
        setBlock(blk.position.x, blk.position.y, blk.position.z, blk.name, {
          open: nextOpen,
          properties: { ...(blk._properties ?? {}), open: nextOpen },
        });
      }
    },
    activateItem: (offHand = false) => {
      calls.activateItem.push({ offHand });
    },
    deactivateItem: () => {
      calls.deactivateItem += 1;
    },
    setControlState: (control, val) => {
      calls.controlStates.push({ control, val });
      if (options.onSetControlState) options.onSetControlState(control, val, state);
    },
    clearControlStates: () => {
      calls.clearControlStates += 1;
    },
    waitForTicks: async (n) => {
      if (options.onWaitForTicks) return options.onWaitForTicks(n, delayTracked);
    },
    once: (ev, cb) => {
      EventEmitter.prototype.once.call(bot, ev, cb);
      if (ev === 'spawn') queueMicrotask(() => cb());
    },
    quit: () => {},
    _calls: calls,
    _state: state,
    _blocks: blocks,
    _setBlock: setBlock,
    _items: items,
    _invSlots: invSlots,
    _delayTracked: delayTracked,
    _trackTimer: trackTimer,
    _disposeTimers: () => {
      for (const id of timers) clearTimeout(id);
      timers.clear();
    },
  });

  if (options.omitStopDigging === true) {
    delete bot.stopDigging;
  }

  entities['1'] = {
    id: 1,
    name: 'player',
    username: bot.username,
    type: 'player',
    position: bot.entity.position,
  };

  return bot;
}

async function createTestRuntime(tempRoot, label, bot, opts = {}) {
  const dataDir = mkdtempSync(join(tempRoot, `rt-${label}-`));
  const dumpDir = opts.blackboxDumpDir ?? mkdtempSync(join(tempRoot, `bb-${label}-`));
  const conn = new McConnection(
    {
      host: '127.0.0.1',
      port: 25565,
      username: bot.username,
      offlineMode: true,
      viewDistance: opts.viewDistance ?? 24,
    },
    makeMineflayerFactory(() => bot),
  );
  await conn.connect();

  const runner = new WorkerScriptRunner({
    defaultCallTimeoutMs: opts.callTimeoutMs ?? 15_000,
    maxInFlightActions: opts.maxInFlightActions ?? 1,
  });
  const store = new BehaviorScriptStore({
    dataDir,
    builtins: loadBuiltinBehaviors(),
    validator: runner,
    apiReference: BEHAVIOR_API_REFERENCE,
  });

  const rt = new CharacterRuntime({
    entityId: `ent_${label}`,
    username: bot.username,
    connection: conn,
    haltBarrier: new PerEntityHaltBarrier(`ent_${label}`),
    reflexChannels: new McReflexChannels(),
    narrative: new McNarrativeTracker(),
    scriptRunner: runner,
    scriptStore: store,
    defaultViewDistance: opts.viewDistance ?? 24,
    speechMinIntervalMs: 0,
    behaviorTimeoutMs: opts.behaviorTimeoutMs ?? 15_000,
    defaultMode: null,
    perceptionIntervalMs: 0,
    reflexIntervalMs: 0,
    damageCoalesceMs: opts.damageCoalesceMs ?? 10,
    ...(opts.stuckTimeoutMs !== undefined ? { stuckTimeoutMs: opts.stuckTimeoutMs } : {}),
    ...(opts.deathRecovery !== undefined ? { deathRecovery: opts.deathRecovery } : {}),
    ...(opts.cerebellumBackend !== undefined ? { cerebellumBackend: opts.cerebellumBackend } : {}),
    blackboxOptions: {
      dumpDir,
      enabled: opts.enableBlackboxDump ?? true,
    },
    now: opts.now ?? (() => Date.now()),
  });

  return { rt, conn, store, runner, dumpDir, dataDir };
}

function makePrimCtx(overrides = {}) {
  const start = Date.now();
  const budget = overrides.remainingMs ?? 5_000;
  return {
    entityId: 'test-prim',
    get remainingMs() {
      return Math.max(0, start + budget - Date.now());
    },
    now: start,
    checkAlive: overrides.checkAlive ?? (() => ({ ok: true })),
    ...(overrides.signal !== undefined ? { signal: overrides.signal } : {}),
  };
}

function collectForbiddenLeakKeys(value, path = 'root', hits = []) {
  if (value === null || value === undefined) return hits;
  if (typeof value === 'string') {
    if (value.includes('SECRET_CHAT_TOKEN')) {
      hits.push(`${path}: leaked chat/secret content`);
    }
    return hits;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      collectForbiddenLeakKeys(value[i], `${path}[${i}]`, hits);
    }
    return hits;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (/(?:chat|message|memory|memories|secret|token|apikey|password|credential)/i.test(k)) {
        hits.push(`${path}.${k}`);
      }
      collectForbiddenLeakKeys(v, `${path}.${k}`, hits);
    }
  }
  return hits;
}

const tempRoot = mkdtempSync(join(tmpdir(), 'wisp-mc28-wave1-'));

try {
  // ============================================================================
  // 1. A1.1a: #withHandAction Queue AbortSignal + Next Waiter Recovery
  // ============================================================================
  await test('1. A1.1a: #withHandAction 排队期 AbortSignal 立即中断退出、写 handlock.queue_abort 且后续恢复不毒化队列', async () => {
    const lookGate = createDeferred();
    let lookEntered = false;
    const bot = makeMockBot({
      username: 'hand_abort_bot',
      items: [{ name: 'iron_sword', count: 1, slot: 36 }],
      heldItem: { name: 'iron_sword', count: 1, slot: 36 },
      onActivateBlock: async () => {
        lookEntered = true;
        await lookGate.promise;
      },
    });
    bot._setBlock(2, 64, 0, 'oak_door', {
      open: false,
      properties: { facing: 'east', hinge: 'left', half: 'lower', open: false },
    });

    const { rt, conn, store } = await createTestRuntime(tempRoot, 'a11a', bot, {
      behaviorTimeoutMs: 10_000,
      maxInFlightActions: 4,
    });
    try {
      const repHold = await rt.replaceBehavior(
        'hold_lock',
        `export const meta = { name: 'hold_lock', description: 'hold lock', params: {} };
         export async function run(api) {
           const h1 = api.actions.activateBlock({ position: { x: 2, y: 64, z: 0 }, desiredState: 'open' });
           await api.sleep(30);
           const h2 = api.actions.equip({ itemName: 'iron_sword', destination: 'hand' });
           return await Promise.all([h1, h2]);
         }`,
      );
      assert.equal(repHold.ok, true);

      const run1 = await rt.runBehavior('hold_lock', {});
      assert.equal(run1.ok, true);
      assert.equal(await waitFor(() => lookEntered, 3000, 10), true, 'h1 必须已持锁进入 #withHandAction');

      const queuedOk = await waitFor(
        () => {
          bot.emit('physicsTick');
          return (rt.blackbox?.getLatestTick()?.handActionQueueLen ?? 0) >= 1;
        },
        3000,
        10,
      );
      assert.equal(queuedOk, true, 'h2 必须已进入 #withHandAction 排队队列');

      // 主动 stopBehavior 触发 AbortSignal，须毫秒级取消排队 h2 并释放 h1 锁而不等 lookGate
      const abortT0 = Date.now();
      await rt.stopBehavior('cancel_queued');
      const abortedOk = await waitFor(
        () => rt.blackbox?.getEvents().some((e) => e.kind === 'handlock.queue_abort' && e.label === 'equip') ?? false,
        500,
        5,
      );
      const abortElapsedMs = Date.now() - abortT0;
      assert.equal(abortedOk, true, '排队等待者收到 AbortSignal 必须迅速写入 handlock.queue_abort');
      assert.ok(abortElapsedMs < 400, `排队 AbortSignal 应毫秒级响应，实际 ${abortElapsedMs}ms`);

      bot.emit('physicsTick');
      assert.equal(
        rt.blackbox?.getLatestTick()?.handActionQueueLen,
        0,
        '被中止排队项退出后队列计数必须归零',
      );
      assert.equal(
        rt.blackbox?.getLatestTick()?.handActionHolder,
        null,
        '中止信号须同步释放 holder 持锁而不毒化队列',
      );
      assert.equal(bot._calls.equip.length, 0, '排队中止后绝不可继续执行 equip');

      // 不等 lookGate.resolve()，后续新行为也必须立即拿到手锁并成功
      const followUp = await rt.runBehavior('equip_item', { itemName: 'iron_sword', destination: 'hand' });
      assert.equal(followUp.ok, true);
      assert.equal(
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === followUp.runId), 4000, 15),
        true,
      );
      const followOutcome = rt.getStatus().recentOutcomes.find((o) => o.runId === followUp.runId);
      assert.equal(followOutcome?.output?.ok, true, `中止清理后下一手部动作必须立即成功: ${JSON.stringify(followOutcome)}`);
    } finally {
      lookGate.resolve();
      bot._disposeTimers();
      await rt.dispose();
      await conn.disconnect();
    }
  });

  // ============================================================================
  // 2. A1.1b: #withHandAction 排队超时 + 持锁硬破除（< 15s）+ 异常转储 + 无毒化恢复
  // ============================================================================
  await test('2. A1.1b: #withHandAction 排队超时(hand_lock_queue_timeout)、硬破除(hand_action_timeout <15s + handlock.break + dump)与零毒化恢复', async () => {
    const bbDumpDir = mkdtempSync(join(tempRoot, 'bb-handlock-'));
    let equipDelayMs = 2_200;
    let lookDelayOnceMs = 0;
    const bot = makeMockBot({
      username: 'hand_break_bot',
      items: [
        { name: 'iron_pickaxe', count: 1, slot: 36 },
        { name: 'iron_sword', count: 1, slot: 37 },
        { name: 'shield', count: 1, slot: 45 },
      ],
      offHandItem: { name: 'shield', count: 1 },
      onEquip: async (_item, _dest, delayTracked) => {
        if (equipDelayMs > 0) {
          await delayTracked(equipDelayMs);
        }
      },
      onLookAt: async (_pos, _force, delayTracked) => {
        const ms = lookDelayOnceMs;
        lookDelayOnceMs = 0;
        if (ms > 0) {
          await delayTracked(ms);
        }
      },
    });
    bot._setBlock(2, 64, 0, 'oak_door', {
      open: false,
      properties: { facing: 'east', hinge: 'left', half: 'lower', open: false },
    });
    bot._setBlock(2, 65, 0, 'oak_door', {
      open: false,
      properties: { facing: 'east', hinge: 'left', half: 'upper', open: false },
    });

    const { rt, conn, store } = await createTestRuntime(tempRoot, 'a11b', bot, {
      maxInFlightActions: 4,
      behaviorTimeoutMs: 25_000,
      callTimeoutMs: 15_000,
      blackboxDumpDir: bbDumpDir,
    });
    try {
      // 2a. 排队超时 (hand_lock_queue_timeout)：equip 持锁 2.2s；defendWithShield({holdMs:150}) queueTimeout=1.65s 先超时；
      // 紧随其后的 activateBlock(queueTimeout=4.5s) 不被 p2 超时毒化，在 equip 完成后成功执行
      const repQueue = await rt.replaceBehavior(
        'queue_timeout_test',
        `export const meta = { name: 'queue_timeout_test', description: 'queue timeout test', params: {} };
         export async function run(api) {
           const p1 = api.actions.equip({ itemName: 'iron_pickaxe', destination: 'hand' });
           await api.sleep(30);
           const p2 = api.actions.defendWithShield({ holdMs: 150 });
           await api.sleep(30);
           const p3 = api.actions.activateBlock({ position: { x: 2, y: 64, z: 0 }, desiredState: 'open' });
           const results = await Promise.all([p1, p2, p3]);
           return { results };
         }`,
      );
      assert.equal(repQueue.ok, true);

      const qRun = await rt.runBehavior('queue_timeout_test', {});
      assert.equal(qRun.ok, true);
      assert.equal(
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === qRun.runId), 8000, 20),
        true,
        'queue_timeout_test 应在超时与恢复后顺利结束',
      );
      const qOut = rt.getStatus().recentOutcomes.find((o) => o.runId === qRun.runId)?.output;
      const [r1, r2, r3] = qOut?.results ?? [];
      assert.equal(r1?.ok, true, `持锁者 equip 应正常完成: ${JSON.stringify(r1)}`);
      assert.equal(r2?.ok, false);
      assert.equal(r2?.outcome, 'timeout');
      assert.equal(r2?.reason, 'hand_lock_queue_timeout', `排队超时原因须为 hand_lock_queue_timeout: ${JSON.stringify(r2)}`);
      assert.equal(r3?.ok, true, `p2 超时后下一排队者 p3 应顺利拿锁成功: ${JSON.stringify(r3)}`);
      assert.equal(
        rt.blackbox?.getEvents().some(
          (e) =>
            e.kind === 'handlock.queue_abort' &&
            e.label === 'defendWithShield' &&
            e.code === 'hand_lock_queue_timeout',
        ),
        true,
        'blackbox 须记录 hand_lock_queue_timeout 对应的 handlock.queue_abort 事件',
      );

      // 2b-1: bot.lookAt 阻塞 7s 被 lookAtWithTimeoutGuard 在 ~1s 内截断，不再拖垮 #withHandAction
      equipDelayMs = 0;
      lookDelayOnceMs = 7_000;
      const repLookBounded = await rt.replaceBehavior(
        'look_bounded_test',
        `export const meta = { name: 'look_bounded_test', description: 'look bounded test', params: {} };
         export async function run(api) {
           const t0 = Date.now();
           const res = await api.actions.defendWithShield({ holdMs: 150, aimPosition: { x: 2, y: 64, z: 0 } });
           return { res, elapsedMs: Date.now() - t0 };
         }`,
      );
      assert.equal(repLookBounded.ok, true);
      const lbRun = await rt.runBehavior('look_bounded_test', {});
      assert.equal(lbRun.ok, true);
      assert.equal(
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === lbRun.runId), 4000, 15),
        true,
      );
      const lbOut = rt.getStatus().recentOutcomes.find((o) => o.runId === lbRun.runId)?.output;
      assert.equal(lbOut?.res?.ok, true, `lookAt 阻塞应被 1s 守卫放行后继续举盾: ${JSON.stringify(lbOut)}`);
      assert.ok(
        typeof lbOut?.elapsedMs === 'number' && lbOut.elapsedMs < 2_500,
        `lookAt 阻塞后总体须 < 2.5s 结束而非拖入破锁，实际 ${lbOut?.elapsedMs}ms`,
      );

      // 2b-2: 多段耗时越过 hardHoldMs -> 触发 hand_action_timeout 硬破除 + holdSignal 中止持盾 + dump + 无毒化恢复
      let holdNow = 300_000;
      let holdEquipDelayMs = 2_800;
      let holdLookDelayOnceMs = 900;
      const holdBot = makeMockBot({
        username: 'hold_break_clock_bot',
        items: [
          { name: 'iron_sword', count: 1, slot: 36 },
          { name: 'shield', count: 1, slot: 37 },
          { name: 'dirt', count: 4, slot: 38 },
        ],
        onEquip: async (item, dest, delayTracked) => {
          if (dest === 'off-hand' && item?.name === 'shield' && holdEquipDelayMs > 0) {
            const ms = holdEquipDelayMs;
            holdEquipDelayMs = 0;
            await delayTracked(ms);
          }
        },
        onLookAt: async (_pos, _force, delayTracked) => {
          if (holdLookDelayOnceMs > 0) {
            const ms = holdLookDelayOnceMs;
            holdLookDelayOnceMs = 0;
            await delayTracked(ms);
          }
        },
      });
      const holdDumpDir = mkdtempSync(join(tempRoot, 'bb-holdbreak-'));
      const holdEnv = await createTestRuntime(tempRoot, 'a11b-hold', holdBot, {
        maxInFlightActions: 4,
        behaviorTimeoutMs: 25_000,
        callTimeoutMs: 15_000,
        blackboxDumpDir: holdDumpDir,
        now: () => holdNow,
      });
      try {
        holdBot.emit('physicsTick');
        const repHoldBreak = await holdEnv.rt.replaceBehavior(
          'hold_break_test',
          `export const meta = { name: 'hold_break_test', description: 'hold break test', params: {} };
           export async function run(api) {
             const t0 = Date.now();
             const h1 = api.actions.defendWithShield({
               holdMs: 2_500,
               aimPosition: { x: 2, y: 64, z: 0 },
             });
             await api.sleep(40);
             const h2 = api.actions.place({
               position: { x: 2, y: 64, z: 0 },
               itemName: 'dirt',
             });
             const [broken, recovered] = await Promise.all([h1, h2]);
             const breakPlusRecoverMs = Date.now() - t0;
             const nextSeq = await api.actions.equip({ itemName: 'iron_sword', destination: 'hand' });
             return { broken, recovered, nextSeq, breakPlusRecoverMs };
           }`,
        );
        assert.equal(repHoldBreak.ok, true);

        const bRun = await holdEnv.rt.runBehavior('hold_break_test', {});
        assert.equal(bRun.ok, true);
        assert.equal(
          await waitFor(() => holdEnv.rt.getStatus().recentOutcomes.some((o) => o.runId === bRun.runId), 12_000, 20),
          true,
          'hold_break_test 必须在 <12s 内完成硬破除与恢复',
        );
        const bOut = holdEnv.rt.getStatus().recentOutcomes.find((o) => o.runId === bRun.runId)?.output;
        assert.equal(bOut?.broken?.ok, false);
        assert.equal(bOut?.broken?.outcome, 'timeout');
        assert.equal(bOut?.broken?.reason, 'hand_action_timeout', `硬破除须返回 hand_action_timeout: ${JSON.stringify(bOut?.broken)}`);
        assert.ok(
          typeof bOut?.breakPlusRecoverMs === 'number' && bOut.breakPlusRecoverMs < 15_000,
          `持锁硬破除+恢复耗时必须 < 15_000ms，实际 ${bOut?.breakPlusRecoverMs}ms`,
        );
        assert.equal(bOut?.recovered?.ok, true, `硬破除后排队等待者必须立即接手成功: ${JSON.stringify(bOut?.recovered)}`);
        assert.equal(bOut?.nextSeq?.ok, true, `后续手部动作必须零链式毒化: ${JSON.stringify(bOut?.nextSeq)}`);
        assert.ok(holdBot._calls.deactivateItem >= 1, 'holdSignal 中止举盾必须触发 deactivateItem 收盾');

        const breakEvent = holdEnv.rt.blackbox
          ?.getEvents()
          .find((e) => e.kind === 'handlock.break' && e.label === 'defendWithShield');
        assert.ok(breakEvent, 'blackbox 须记录 handlock.break 事件');
        assert.equal(breakEvent.code, 'hand_action_timeout');
        assert.equal(breakEvent.tsMs, holdNow, 'handlock.break 事件须复用 runtime 注入时钟');

        const dumpFound = await waitFor(
          () => readdirSync(holdDumpDir).some((f) => f.endsWith('-handlock_break.json')),
          3000,
          20,
        );
        assert.equal(dumpFound, true, 'handlock.break 必须触发黑匣子异步转储 *-handlock_break.json');
        const dumpFile = readdirSync(holdDumpDir).find((f) => f.endsWith('-handlock_break.json'));
        const dumpJson = JSON.parse(readFileSync(join(holdDumpDir, dumpFile), 'utf8'));
        assert.equal(dumpJson.reason, 'handlock_break');
        assert.deepEqual(dumpJson.voxelSlice?.dims, { x: 9, y: 7, z: 9 });
        assert.equal(dumpJson.voxelSlice?.blocks?.length, 567);
        assert.ok(Array.isArray(dumpJson.ticks) && dumpJson.ticks.length >= 1, '落盘快照须至少包含 1 条前置 Tick 帧');
        assert.ok(Array.isArray(dumpJson.events) && dumpJson.events.length > 0);
        assert.deepEqual(collectForbiddenLeakKeys(dumpJson), []);
      } finally {
        holdBot._disposeTimers();
        await holdEnv.rt.dispose();
        await holdEnv.conn.disconnect();
      }
      assert.ok(new HandActionLockError('timeout', 'hand_action_timeout') instanceof Error);
    } finally {
      bot._disposeTimers();
      await rt.dispose();
      await conn.disconnect();
    }
  });

  // ============================================================================
  // 3. A1.2a: 原语层全部裸调超时/AbortSignal 守卫 + stopDigging + pit-escape
  // ============================================================================
  await test('3. A1.2a: digBlock(含 stopDigging 正常/抛错/缺失)/placeBlock/attackEntity/attackHostileEntity/equipItem/defendWithShield/pit-escape 超时与中止守卫', async () => {
    // 3a. runWithTimeoutAndAbort 直接契约：pre-aborted signal、同步抛错、竞态落败抑制 UnhandledRejection
    {
      const preAc = new AbortController();
      preAc.abort('pre_aborted_reason');
      const rPre = await runWithTimeoutAndAbort(
        () => Promise.resolve('nope'),
        500,
        makePrimCtx({ signal: preAc.signal }),
      );
      assert.deepEqual(rPre, { ok: false, kind: 'interrupted', reason: 'pre_aborted_reason' });

      const rSyncErr = await runWithTimeoutAndAbort(
        () => {
          throw new Error('sync_boom');
        },
        500,
        makePrimCtx(),
      );
      assert.deepEqual(rSyncErr, { ok: false, kind: 'error', reason: 'sync_boom' });

      let cancelCalled = 0;
      const rLose = await runWithTimeoutAndAbort(
        () =>
          new Promise((_, reject) => {
            setTimeout(() => reject(new Error('late_reject')), 120);
          }),
        60,
        makePrimCtx(),
        () => {
          cancelCalled += 1;
        },
      );
      assert.equal(rLose.ok, false);
      assert.equal(rLose.kind, 'timeout');
      assert.equal(cancelCalled, 1);
      await new Promise((r) => setTimeout(r, 150));

      // 后序信号已 aborted 时，linkAbortSignals 必须先注销前面已挂载监听器，避免 AbortSignal 泄漏
      const unAbortedAc = new AbortController();
      const postAbortedAc = new AbortController();
      postAbortedAc.abort('post_aborted');
      const linked = linkAbortSignals(unAbortedAc.signal, postAbortedAc.signal);
      assert.equal(linked.signal?.aborted, true);
      assert.equal(linked.signal?.reason, 'post_aborted');
      assert.equal(
        getEventListeners(unAbortedAc.signal, 'abort').length,
        0,
        'linkAbortSignals 遇到后序已 aborted 信号时不得遗留前序监听器',
      );
      linked.dispose();
    }

    // 3b. digBlock: 超时调 stopDigging()、AbortSignal 调 stopDigging()、容忍 stopDigging 抛错与缺失
    {
      const digBot = makeMockBot({
        onDig: () => new Promise(() => {}),
      });
      digBot._setBlock(2, 64, 0, 'stone');

      // 超时
      const dTimeout = await digBlock(digBot)({ digPos: { x: 2, y: 64, z: 0 } }, makePrimCtx({ remainingMs: 80 }));
      assert.equal(dTimeout.outcome, 'timeout');
      assert.ok(String(dTimeout.reason).startsWith('挖掘超时:'));
      assert.equal(digBot._calls.stopDigging, 1);

      // AbortSignal
      const digAc = new AbortController();
      setTimeout(() => digAc.abort('dig_abort_signal'), 25);
      const dAbort = await digBlock(digBot)(
        { digPos: { x: 2, y: 64, z: 0 } },
        makePrimCtx({ remainingMs: 2000, signal: digAc.signal }),
      );
      assert.equal(dAbort.outcome, 'interrupted');
      assert.equal(dAbort.reason, 'dig_abort_signal');
      assert.equal(digBot._calls.stopDigging, 2);

      // 容忍 stopDigging 抛错
      const throwBot = makeMockBot({
        onDig: () => new Promise(() => {}),
        onStopDigging: () => {
          throw new Error('stopDigging threw');
        },
      });
      throwBot._setBlock(2, 64, 0, 'stone');
      const dThrow = await digBlock(throwBot)({ digPos: { x: 2, y: 64, z: 0 } }, makePrimCtx({ remainingMs: 70 }));
      assert.equal(dThrow.outcome, 'timeout');
      assert.equal(throwBot._calls.stopDigging, 1);

      // 容忍 stopDigging 缺失
      const noStopBot = makeMockBot({
        omitStopDigging: true,
        onDig: () => new Promise(() => {}),
      });
      noStopBot._setBlock(2, 64, 0, 'stone');
      const dMissing = await digBlock(noStopBot)({ digPos: { x: 2, y: 64, z: 0 } }, makePrimCtx({ remainingMs: 70 }));
      assert.equal(dMissing.outcome, 'timeout');
    }

    // 3c. placeBlock 超时与 AbortSignal
    {
      const pBot = makeMockBot({
        heldItem: { name: 'cobblestone', count: 4 },
        onPlaceBlock: () => new Promise(() => {}),
      });
      const pTimeout = await placeBlock(pBot)({ placePos: { x: 2, y: 64, z: 0 } }, makePrimCtx({ remainingMs: 80 }));
      assert.equal(pTimeout.outcome, 'timeout');
      assert.ok(String(pTimeout.reason).startsWith('放置超时:'));

      const pAc = new AbortController();
      setTimeout(() => pAc.abort('place_abort_sig'), 25);
      const pAbort = await placeBlock(pBot)(
        { placePos: { x: 2, y: 64, z: 0 } },
        makePrimCtx({ remainingMs: 2000, signal: pAc.signal }),
      );
      assert.equal(pAbort.outcome, 'interrupted');
      assert.equal(pAbort.reason, 'place_abort_sig');
    }

    // 3d. attackEntity & attackHostileEntity 超时与 AbortSignal
    {
      const zombie = { id: 55, name: 'zombie', type: 'mob', position: makeVec(2, 64, 0) };
      const aBot = makeMockBot({
        entities: { '55': zombie },
        onAttack: () => new Promise(() => {}),
      });

      const a1Timeout = await attackEntity(aBot)({ handle: '55' }, makePrimCtx({ remainingMs: 80 }));
      assert.equal(a1Timeout.outcome, 'timeout');
      assert.ok(String(a1Timeout.reason).startsWith('攻击超时:'));

      const a1Ac = new AbortController();
      setTimeout(() => a1Ac.abort('atk_abort_sig'), 25);
      const a1Abort = await attackEntity(aBot)(
        { handle: '55' },
        makePrimCtx({ remainingMs: 2000, signal: a1Ac.signal }),
      );
      assert.equal(a1Abort.outcome, 'interrupted');
      assert.equal(a1Abort.reason, 'atk_abort_sig');

      const a2Timeout = await attackHostileEntity(aBot)({ handle: '55' }, makePrimCtx({ remainingMs: 80 }));
      assert.equal(a2Timeout.outcome, 'timeout');
      assert.ok(String(a2Timeout.reason).startsWith('攻击超时:'));

      const a2Ac = new AbortController();
      setTimeout(() => a2Ac.abort('hostile_abort_sig'), 25);
      const a2Abort = await attackHostileEntity(aBot)(
        { handle: '55' },
        makePrimCtx({ remainingMs: 2000, signal: a2Ac.signal }),
      );
      assert.equal(a2Abort.outcome, 'interrupted');
      assert.equal(a2Abort.reason, 'hostile_abort_sig');
    }

    // 3e. equipItem ('hand' & 'off-hand') 与 defendWithShield 超时与 AbortSignal
    {
      const eqBot = makeMockBot({
        items: [
          { name: 'iron_sword', count: 1, slot: 36 },
          { name: 'shield', count: 1, slot: 37 },
        ],
        onEquip: () => new Promise(() => {}),
      });

      const ehTimeout = await equipItem(eqBot)(
        { itemName: 'iron_sword', destination: 'hand' },
        makePrimCtx({ remainingMs: 80 }),
      );
      assert.equal(ehTimeout.outcome, 'timeout');
      assert.equal(ehTimeout.reason, '装备超时');

      const eoAc = new AbortController();
      setTimeout(() => eoAc.abort('equip_offhand_abort'), 25);
      const eoAbort = await equipItem(eqBot)(
        { itemName: 'shield', destination: 'off-hand' },
        makePrimCtx({ remainingMs: 2000, signal: eoAc.signal }),
      );
      assert.equal(eoAbort.outcome, 'interrupted');
      assert.equal(eoAbort.reason, 'equip_offhand_abort');
      assert.equal(eqBot._calls.equip.at(-1)?.destination, 'off-hand');

      const eoTimeout = await equipItem(eqBot)(
        { itemName: 'shield', destination: 'off-hand' },
        makePrimCtx({ remainingMs: 80 }),
      );
      assert.equal(eoTimeout.outcome, 'timeout');
      assert.equal(eoTimeout.reason, '装备超时');

      // defendWithShield 副手装备超时与中止
      const shTimeout = await defendWithShield(eqBot)(
        { holdMs: 200, autoEquip: true },
        makePrimCtx({ remainingMs: 80 }),
      );
      assert.equal(shTimeout.outcome, 'timeout');
      assert.equal(shTimeout.reason, '举盾装备超时');

      const shAc = new AbortController();
      setTimeout(() => shAc.abort('shield_equip_abort'), 25);
      const shAbort = await defendWithShield(eqBot)(
        { holdMs: 200, autoEquip: true },
        makePrimCtx({ remainingMs: 2000, signal: shAc.signal }),
      );
      assert.equal(shAbort.outcome, 'interrupted');
      assert.equal(shAbort.reason, 'shield_equip_abort');

      // 举盾格挡阶段中途 AbortSignal 中止，必须释放 deactivateItem()
      const shHoldBot = makeMockBot({
        offHandItem: { name: 'shield', count: 1 },
      });
      const shHoldAc = new AbortController();
      setTimeout(() => shHoldAc.abort('shield_hold_abort'), 30);
      const shHoldAbort = await defendWithShield(shHoldBot)(
        { holdMs: 600, autoEquip: true },
        makePrimCtx({ remainingMs: 2000, signal: shHoldAc.signal }),
      );
      assert.equal(shHoldAbort.outcome, 'interrupted');
      assert.equal(shHoldBot._calls.deactivateItem >= 1, true, '举盾中止必须释放 deactivateItem()');
    }

    // 3f. pit-escape.ts 异步步骤超时与中止（equip 阶段 & jump 后 placeBlock 阶段）
    {
      const buildPitBot = (overrides = {}) => {
        const b = makeMockBot({
          x: 0.5,
          y: 64,
          z: 0.5,
          items: [{ name: 'cobblestone', count: 8, slot: 36 }],
          ...overrides,
        });
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          b._setBlock(dx, 64, dz, 'stone');
          b._setBlock(dx, 65, dz, 'stone');
        }
        return b;
      };

      // 无垫脚料时现采 dirt 触发 dig 超时
      const pitHarvestBot = makeMockBot({
        x: 0.5,
        y: 64,
        z: 0.5,
        onDig: () => new Promise(() => {}),
      });
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        pitHarvestBot._setBlock(dx, 64, dz, 'stone');
        pitHarvestBot._setBlock(dx, 65, dz, 'stone');
      }
      // 在可安全采掘的邻格 (1,65,0) 放一块 dirt（侧壁仅需保留其一成坑即可，确保 isTrappedInPit 为 true 且头顶无遮挡）
      pitHarvestBot._setBlock(1, 65, 0, 'dirt');
      const pitHarvestTimeout = await escapePit(pitHarvestBot, {
        checkDigAllowed: () => ({ ok: true }),
        checkPlaceAllowed: () => ({ ok: true }),
      })({ maxPillars: 1, allowHarvest: true }, makePrimCtx({ remainingMs: 90 }));
      assert.equal(pitHarvestTimeout.outcome, 'timeout');
      assert.equal(pitHarvestTimeout.reason, '现采廉价脱坑材料超时');

      // equip 垫脚材料超时
      const pitEqBot = buildPitBot({
        onEquip: () => new Promise(() => {}),
      });
      const pitEqTimeout = await escapePit(pitEqBot, {
        checkDigAllowed: () => ({ ok: true }),
        checkPlaceAllowed: () => ({ ok: true }),
      })({ maxPillars: 1, allowHarvest: false }, makePrimCtx({ remainingMs: 90 }));
      assert.equal(pitEqTimeout.outcome, 'timeout');
      assert.equal(pitEqTimeout.reason, '装备垫脚方块超时');

      // jump 后 placeBlock 阶段超时
      const pitPlaceBot = buildPitBot({
        heldItem: { name: 'cobblestone', count: 8, slot: 36 },
        onSetControlState: (ctrl, val, state) => {
          if (ctrl === 'jump' && val === true) {
            state.y = 65.15;
          }
        },
        onPlaceBlock: () => new Promise(() => {}),
      });
      const pitPlaceTimeout = await escapePit(pitPlaceBot, {
        checkDigAllowed: () => ({ ok: true }),
        checkPlaceAllowed: () => ({ ok: true }),
      })({ maxPillars: 1, allowHarvest: false }, makePrimCtx({ remainingMs: 180 }));
      assert.equal(pitPlaceTimeout.outcome, 'timeout');
      assert.ok(String(pitPlaceTimeout.reason).includes('脱坑垫脚放置超时'));

      // jump 后 placeBlock 阶段 AbortSignal 中止
      const pitAc = new AbortController();
      const pitAbortBot = buildPitBot({
        heldItem: { name: 'cobblestone', count: 8, slot: 36 },
        onSetControlState: (ctrl, val, state) => {
          if (ctrl === 'jump' && val === true) {
            state.y = 65.15;
          }
        },
        onPlaceBlock: () => {
          setTimeout(() => pitAc.abort('pit_place_abort'), 20);
          return new Promise(() => {});
        },
      });
      const pitPlaceAbort = await escapePit(pitAbortBot, {
        checkDigAllowed: () => ({ ok: true }),
        checkPlaceAllowed: () => ({ ok: true }),
      })({ maxPillars: 1, allowHarvest: false }, makePrimCtx({ remainingMs: 2500, signal: pitAc.signal }));
      assert.equal(pitPlaceAbort.outcome, 'interrupted');
      assert.equal(pitPlaceAbort.reason, 'pit_place_abort');
    }
  });

  // ============================================================================
  // 4. A1.2b: 运行时 openDoor(open_door_timeout) / actions.dig unequip('hand') + 行为脚本参数容错
  // ============================================================================
  await test('4. A1.2b: actions.openDoor(open_door_timeout)、actions.dig unequip(hand) 守卫，以及 approach_player 单人自动锁定与 equip_item 缺参报错', async () => {
    // 4a. actions.openDoor 超时 -> open_door_timeout
    {
      const doorWorld = buildFlatWorld(-4, 6, -4, 4, 63);
      for (let z = -3; z <= 3; z += 1) {
        if (z === 0) continue;
        doorWorld.set(keyOf(2, 64, z), makeBlock('oak_planks', 2, 64, z));
        doorWorld.set(keyOf(2, 65, z), makeBlock('oak_planks', 2, 65, z));
      }
      doorWorld.set(
        keyOf(2, 64, 0),
        makeBlock('oak_door', 2, 64, 0, {
          open: false,
          properties: { facing: 'east', hinge: 'left', half: 'lower', open: false },
        }),
      );
      doorWorld.set(
        keyOf(2, 65, 0),
        makeBlock('oak_door', 2, 65, 0, {
          open: false,
          properties: { facing: 'east', hinge: 'left', half: 'upper', open: false },
        }),
      );

      const doorBot = makeMockBot({
        username: 'open_door_bot',
        x: 1.5,
        y: 64,
        z: 0.5,
        blocks: doorWorld,
        onActivateBlock: () => new Promise(() => {}),
      });
      const baseDoorBackend = createDefaultCerebellumMovementBackend({
        defaultPlannerOptions: { allowOpenDoors: true },
      });
      let doorPlanCalls = 0;
      const doorBackend = {
        ...baseDoorBackend,
        createPlanner: () => {
          const innerPlanner = baseDoorBackend.createPlanner();
          return {
            plan: (b, from, goal, opts) => {
              doorPlanCalls += 1;
              if (doorPlanCalls > 1) {
                return {
                  status: 'no_path',
                  moves: [],
                  expandedNodes: 0,
                  elapsedMs: 0,
                  failureReason: 'skip_replan_for_open_door_timeout',
                };
              }
              return innerPlanner.plan(b, from, goal, opts);
            },
          };
        },
      };
      const { rt, conn, store } = await createTestRuntime(tempRoot, 'a12-door', doorBot, {
        cerebellumBackend: doorBackend,
        behaviorTimeoutMs: 10_000,
      });
      try {
        const repDoor = await rt.replaceBehavior(
          'door_timeout_probe',
          `export const meta = { name: 'door_timeout_probe', description: 'openDoor timeout probe', params: {} };
           export async function run(api) {
             return await api.actions.moveNear({ position: { x: 3.5, y: 64, z: 0.5 }, distance: 1.0, timeoutMs: 8000 });
           }`,
        );
        assert.equal(repDoor.ok, true);
        const run = await rt.runBehavior('door_timeout_probe', {});
        assert.equal(run.ok, true);
        assert.equal(
          await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === run.runId), 8000, 20),
          true,
        );
        const out = rt.getStatus().recentOutcomes.find((o) => o.runId === run.runId)?.output;
        assert.equal(out?.ok, false);
        assert.equal(out?.reason, 'open_door_timeout', `openDoor 卡死必须返回 open_door_timeout: ${JSON.stringify(out)}`);
        assert.equal(doorBot._calls.activateBlock.length, 1);
      } finally {
        doorBot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 4b. actions.dig 中的 bot.unequip('hand') 超时与中止
    {
      const unequipBot = makeMockBot({
        username: 'unequip_bot',
        items: [{ name: 'iron_pickaxe', count: 1, slot: 36 }],
        heldItem: { name: 'iron_pickaxe', count: 1, slot: 36 },
        onUnequip: () => new Promise(() => {}),
      });
      unequipBot._setBlock(2, 64, 0, 'dirt');
      const { rt, conn, store } = await createTestRuntime(tempRoot, 'a12-unequip', unequipBot, {
        behaviorTimeoutMs: 10_000,
      });
      try {
        const repUnequip = await rt.replaceBehavior(
          'unequip_dig_probe',
          `export const meta = { name: 'unequip_dig_probe', description: 'unequip timeout probe', params: {} };
           export async function run(api) {
             return await api.actions.dig({ position: { x: 2, y: 64, z: 0 } });
           }`,
        );
        assert.equal(repUnequip.ok, true);

        // 超时 (~2000ms)
        const uRun = await rt.runBehavior('unequip_dig_probe', {});
        assert.equal(uRun.ok, true);
        assert.equal(
          await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === uRun.runId), 5000, 20),
          true,
        );
        const uOut = rt.getStatus().recentOutcomes.find((o) => o.runId === uRun.runId)?.output;
        assert.equal(uOut?.ok, false);
        assert.equal(uOut?.outcome, 'timeout', `actions.dig unequip('hand') 卡死须走 timeout: ${JSON.stringify(uOut)}`);
        assert.equal(unequipBot._calls.unequip.length, 1);
        assert.equal(unequipBot._calls.unequip[0]?.destination, 'hand');

        // AbortSignal 立即中断
        const uAbortRun = await rt.runBehavior('unequip_dig_probe', {});
        assert.equal(uAbortRun.ok, true);
        assert.equal(
          await waitFor(() => unequipBot._calls.unequip.length >= 2, 2000, 10),
          true,
          '第二次 unequip 必须已进入调用',
        );
        const stopT0 = Date.now();
        await rt.stopBehavior('abort-unequip');
        assert.equal(
          await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === uAbortRun.runId), 1000, 10),
          true,
        );
        assert.ok(Date.now() - stopT0 < 500, 'unequip 中止后行为应迅速结束');
      } finally {
        unequipBot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 4c. approach_player 参数容错 + equip_item 缺参明确报错
    {
      assert.equal(BUILTIN_BEHAVIOR_METAS.approach_player.params.targetName.required, false);
      assert.equal(BUILTIN_BEHAVIOR_METAS.approach_player.params.targetName.default, '');

      const alice = { id: 10, name: 'player', username: 'Alice', type: 'player', position: makeVec(2, 64, 0) };
      const bob = { id: 11, name: 'player', username: 'Bob', type: 'player', position: makeVec(3, 64, 0) };
      const paramBot = makeMockBot({
        username: 'param_bot',
        entities: { '10': alice },
      });

      const { rt, conn } = await createTestRuntime(tempRoot, 'a12-params', paramBot, {
        behaviorTimeoutMs: 10_000,
      });
      try {
        // 单玩家留空 targetName -> 自动锁定 Alice
        const rSingle = await rt.runBehavior('approach_player', {});
        assert.equal(rSingle.ok, true);
        assert.equal(
          await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === rSingle.runId), 4000, 15),
          true,
        );
        const outSingle = rt.getStatus().recentOutcomes.find((o) => o.runId === rSingle.runId)?.output;
        assert.equal(outSingle?.ok, true, `单玩家省略 targetName 应自动锁定抵达: ${JSON.stringify(outSingle)}`);
        assert.equal(outSingle?.reason, 'arrived');
        assert.equal(outSingle?.targetName, 'Alice');

        // 多玩家留空 targetName -> 自动选择最近可识别玩家 Alice
        paramBot.entities['11'] = bob;
        const rMulti = await rt.runBehavior('approach_player', {});
        assert.equal(rMulti.ok, true);
        assert.equal(
          await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === rMulti.runId), 4000, 15),
          true,
        );
        const outMulti = rt.getStatus().recentOutcomes.find((o) => o.runId === rMulti.runId)?.output;
        assert.equal(outMulti?.ok, true, `多玩家省略 targetName 应自动靠近最近玩家: ${JSON.stringify(outMulti)}`);
        assert.equal(outMulti?.reason, 'arrived');
        assert.equal(outMulti?.targetName, 'Alice');

        // 无玩家留空 targetName -> missing_target_name
        delete paramBot.entities['10'];
        delete paramBot.entities['11'];
        const rNone = await rt.runBehavior('approach_player', {});
        assert.equal(rNone.ok, true);
        assert.equal(
          await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === rNone.runId), 4000, 15),
          true,
        );
        const outNone = rt.getStatus().recentOutcomes.find((o) => o.runId === rNone.runId)?.output;
        assert.equal(outNone?.ok, false);
        assert.equal(outNone?.reason, 'missing_target_name');

        // equip_item 缺 itemName 明确报错 & autoArmor 非布尔拒载
        const rEquipMissing = await rt.runBehavior('equip_item', {});
        assert.equal(rEquipMissing.ok, true);
        assert.equal(
          await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === rEquipMissing.runId), 4000, 15),
          true,
        );
        const outEquipMissing = rt.getStatus().recentOutcomes.find((o) => o.runId === rEquipMissing.runId)?.output;
        assert.equal(outEquipMissing?.ok, false);
        assert.equal(outEquipMissing?.outcome, 'failure');
        assert.equal(outEquipMissing?.reason, 'missing_item_name');
        assert.ok(String(outEquipMissing?.detail).includes('autoArmor: true'));

        const rBadBool = await rt.runBehavior('equip_item', { autoArmor: 'false' });
        assert.equal(rBadBool.ok, false, `autoArmor 非布尔应在启动 Worker 前被同步 Schema 拒载: ${JSON.stringify(rBadBool)}`);
        assert.equal(rBadBool.reason, 'invalid-params');
        assert.ok(String(rBadBool.detail).includes('boolean'), `同步 Schema 报错应指明期望 boolean: ${JSON.stringify(rBadBool)}`);
        assert.equal(rBadBool.expectedParams?.autoArmor?.type, 'boolean');
        const equipItemMod = await importDist('builtin-behaviors/equip_item.js');
        const directBadBool = await equipItemMod.run({}, { autoArmor: 'false' });
        assert.equal(directBadBool?.ok, false);
        assert.equal(directBadBool?.reason, 'invalid_param');
      } finally {
        paramBot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }

      // observe 异常 + 场内存在玩家时，approach_player({}) 绝不得回退 findPlayer({}) 盲锁最近玩家
      let throwObserve = false;
      const obsFailBot = makeMockBot({
        username: 'obs_fail_bot',
        entities: { '10': alice, '11': bob },
      });
      const origEntGet = obsFailBot.entities;
      Object.defineProperty(obsFailBot, 'entities', {
        get() {
          if (throwObserve) {
            throw new Error('synthetic_observe_fault');
          }
          return origEntGet;
        },
      });
      const failEnv = await createTestRuntime(tempRoot, 'a12-obsfail', obsFailBot, {
        behaviorTimeoutMs: 10_000,
      });
      try {
        throwObserve = true;
        const rObsFail = await failEnv.rt.runBehavior('approach_player', {});
        assert.equal(rObsFail.ok, true);
        assert.equal(
          await waitFor(() => failEnv.rt.getStatus().recentOutcomes.some((o) => o.runId === rObsFail.runId), 4000, 15),
          true,
        );
        const outObsFail = failEnv.rt.getStatus().recentOutcomes.find((o) => o.runId === rObsFail.runId)?.output;
        assert.equal(outObsFail?.ok, false, 'observe 失败时绝不能退回 findPlayer({}) 盲锁最近玩家');
        assert.equal(outObsFail?.reason, 'missing_target_name');
        assert.ok(
          String(outObsFail?.detail).includes('周边感知暂不可用'),
          `observe 失败详情须明确提示周边感知暂不可用: ${JSON.stringify(outObsFail)}`,
        );
      } finally {
        throwObserve = false;
        obsFailBot._disposeTimers();
        await failEnv.rt.dispose();
        await failEnv.conn.disconnect();
      }
    }

    // 4d. 补测 eatFood restore-equip 超时、movement.openDoor 超时、eatFood/waitTicks 中止守卫
    {
      let equipCount = 0;
      const eatBot = makeMockBot({
        username: 'eat_restore_bot',
        food: 10,
        heldItem: { name: 'iron_sword', count: 1, slot: 36 },
        items: [
          { name: 'iron_sword', count: 1, slot: 36 },
          { name: 'cooked_beef', count: 2, slot: 37 },
        ],
        onEquip: async (item) => {
          equipCount += 1;
          if (item?.name === 'iron_sword' && equipCount >= 2) {
            // 挂起的恢复装备不得永久卡死 eatFood 退出
            await new Promise(() => {});
          }
        },
        onWaitForTicks: async () => new Promise(() => {}),
      });
      eatBot.consume = async () => {
        eatBot.food = 20;
      };
      const tEat0 = Date.now();
      const eatRes = await eatFood(eatBot)(
        {},
        { remainingMs: 2_000, now: Date.now(), checkAlive: () => ({ ok: true }) },
      );
      assert.equal(eatRes.outcome, 'success');
      assert.ok(Date.now() - tEat0 < 2_500, 'eatFood 恢复手持挂起必须在 <2.5s 内脱身并释放状态');
      eatBot._disposeTimers();

      const waitAbort = new AbortController();
      setTimeout(() => waitAbort.abort('stop_wait'), 40);
      const waitT0 = Date.now();
      const wtRes = await waitTicks(eatBot)({ ticks: 4 }, {
        remainingMs: 3000,
        now: Date.now(),
        signal: waitAbort.signal,
        checkAlive: () => (waitAbort.signal.aborted ? { ok: false, reason: 'stop_wait' } : { ok: true }),
      });
      assert.equal(wtRes.outcome, 'interrupted');
      assert.ok(Date.now() - waitT0 < 400);

      const moveDoorBot = makeMockBot({
        username: 'move_door_bot',
        onActivateBlock: async () => new Promise(() => {}),
      });
      moveDoorBot._setBlock(2, 64, 0, 'oak_door', {
        open: false,
        properties: { facing: 'east', hinge: 'left', half: 'lower', open: false },
      });
      const execActions = buildDefaultExecutorActions(
        moveDoorBot,
        adaptMovableToMcBot(moveDoorBot),
        {
          remainingMs: 120,
          now: Date.now(),
          checkAlive: () => ({ ok: true }),
        },
        Date.now() + 120,
      );
      const dRes = await execActions.openDoor({ x: 2, y: 64, z: 0 });
      assert.equal(dRes.ok, false);
      assert.equal(dRes.reason, 'open_door_timeout');
      moveDoorBot._disposeTimers();

      // 4d-2. movement.openDoor 幂等跳过已开启木门 + 等待服务端延迟翻开后再返回
      let openDoorActivateCount = 0;
      const openSkipBot = makeMockBot({
        username: 'open_skip_bot',
        onActivateBlock: async () => {
          openDoorActivateCount += 1;
        },
      });
      openSkipBot._setBlock(2, 64, 0, 'oak_door', {
        open: true,
        properties: { facing: 'east', hinge: 'left', half: 'lower', open: true },
      });
      const skipActions = buildDefaultExecutorActions(
        openSkipBot,
        adaptMovableToMcBot(openSkipBot),
        { remainingMs: 2000, now: Date.now(), checkAlive: () => ({ ok: true }) },
        Date.now() + 2000,
      );
      const skipRes = await skipActions.openDoor({ x: 2, y: 64, z: 0 });
      assert.equal(skipRes.ok, true);
      assert.equal(openDoorActivateCount, 0, '已打开的门绝不得再次 activateBlock 误拍关');
      openSkipBot._disposeTimers();

      const delayedDoorBot = makeMockBot({
        username: 'delayed_door_bot',
        onActivateBlock: async () => {
          setTimeout(() => {
            delayedDoorBot._setBlock(2, 64, 0, 'oak_door', {
              open: true,
              properties: { facing: 'east', hinge: 'left', half: 'lower', open: true },
            });
          }, 70);
        },
      });
      delayedDoorBot._setBlock(2, 64, 0, 'oak_door', {
        open: false,
        properties: { facing: 'east', hinge: 'left', half: 'lower', open: false },
      });
      const delayedActions = buildDefaultExecutorActions(
        delayedDoorBot,
        adaptMovableToMcBot(delayedDoorBot),
        { remainingMs: 2000, now: Date.now(), checkAlive: () => ({ ok: true }) },
        Date.now() + 2000,
      );
      const delayedRes = await delayedActions.openDoor({ x: 2, y: 64, z: 0 });
      assert.equal(delayedRes.ok, true);
      assert.equal(
        delayedDoorBot.blockAt({ x: 2, y: 64, z: 0 })._properties.open,
        true,
        'openDoor 返回时服务端门状态必须已更新为 open=true',
      );
      delayedDoorBot._disposeTimers();

      const consumeAbortBot = makeMockBot({
        username: 'consume_abort_bot',
        food: 10,
        items: [{ name: 'cooked_beef', count: 2, slot: 37 }],
        heldItem: { name: 'cooked_beef', count: 2, slot: 37 },
      });
      consumeAbortBot.consume = async () => new Promise(() => {});
      const eatAc = new AbortController();
      setTimeout(() => eatAc.abort('eat_aborted'), 40);
      const eT0 = Date.now();
      const eRes = await eatFood(consumeAbortBot)({}, {
        remainingMs: 3000,
        now: Date.now(),
        signal: eatAc.signal,
        checkAlive: () => (eatAc.signal.aborted ? { ok: false, reason: 'eat_aborted' } : { ok: true }),
      });
      assert.equal(eRes.outcome, 'interrupted');
      assert.ok(Date.now() - eT0 < 300);
      consumeAbortBot._disposeTimers();
    }
  });

  // ============================================================================
  // 5. A1.3: mc-world-view 稳定性、距离分桶与防轮询工具契约
  // ============================================================================
  await test('5. A1.3: 行为活跃下 1500ms 时钟推进 renderWorldView() 字节级一致、describeObservation 距离分桶、running+note 与工具描述', async () => {
    // 5a. describeObservation 距离分桶（<=12m 与 hostileMob/player 精确整数；>12m 其他实体 约 N 格）
    const obsSummary = describeObservation([
      { displayName: 'Cow', category: 'passive', distance: 8.4 },
      { displayName: 'apple', itemName: 'apple', itemCount: 1, category: 'item', distance: 11.6 },
      { displayName: 'Zombie', category: 'hostileMob', distance: 18.3 },
      { displayName: 'Steve', category: 'player', distance: 21.7 },
      { displayName: 'Cow', category: 'passive', distance: 18.3 },
      { displayName: 'oak_log', itemName: 'oak_log', itemCount: 2, category: 'item', distance: 23.1 },
    ]);
    assert.ok(obsSummary.includes('牛（动物 8 格）'), `<=12m passive 应为整数格: ${obsSummary}`);
    assert.ok(obsSummary.includes('苹果（掉落物 12 格）'), `<=12m item 应为整数格: ${obsSummary}`);
    assert.ok(obsSummary.includes('僵尸（敌对生物 18 格）'), `>12m hostileMob 应保留精确整数格: ${obsSummary}`);
    assert.ok(obsSummary.includes('Steve（玩家 22 格）'), `>12m player 应保留精确整数格: ${obsSummary}`);
    assert.ok(obsSummary.includes('牛（动物 约 20 格）'), `>12m passive 应 4 格分桶: ${obsSummary}`);
    assert.ok(obsSummary.includes('橡木原木×2（掉落物 约 24 格）'), `>12m item 应 4 格分桶: ${obsSummary}`);

    // 5b. 活跃行为运行中推进 1500ms：renderWorldView() 在 t 与 t+1500ms 字节级一致
    let simNow = 1_000_000;
    const viewBot = makeMockBot({
      username: 'world_view_bot',
      entities: {
        '2': { id: 2, name: 'player', username: 'Steve', type: 'player', position: makeVec(5, 64, 0) },
        '3': { id: 3, name: 'cow', type: 'mob', displayName: 'Cow', position: makeVec(18, 64, 0) },
        '4': { id: 4, name: 'zombie', type: 'mob', displayName: 'Zombie', position: makeVec(16, 64, 0) },
      },
    });
    viewBot._setBlock(3, 64, 0, 'oak_log');

    const { rt, conn, store } = await createTestRuntime(tempRoot, 'a13-view', viewBot, {
      now: () => simNow,
      behaviorTimeoutMs: 15_000,
    });
    try {
      // 先记录一次玩家可见位置，随后玩家离开视野（age 从 5000ms -> 6500ms，均处「刚刚」档内）
      await rt.pollPerceptionNow();
      delete viewBot.entities['2'];
      simNow += 5_000;

      const repSteady = await rt.replaceBehavior(
        'steady_task',
        `export const meta = { name: 'steady_task', description: 'steady active task', params: {} };
         export async function run(api) {
           await api.sleep(6000);
           return { ok: true };
         }`,
      );
      assert.equal(repSteady.ok, true);

      const tools = createMcTools(rt);
      const toolMap = new Map(tools.map((t) => [t.name, t]));

      // 工具描述规范校验
      const setIdleDesc = toolMap.get('mc_set_idle')?.description ?? '';
      const runBehaviorDesc = toolMap.get('mc_run_behavior')?.description ?? '';
      const statusDesc = toolMap.get('mc_status')?.description ?? '';
      const stopDesc = toolMap.get('mc_stop_behavior')?.description ?? '';
      assert.equal(toolMap.has('mc_set_mode'), false);
      assert.ok(setIdleDesc.includes('严禁同回合调用 mc_status 或 mc_observe 轮询进度'));
      assert.ok(runBehaviorDesc.includes('不要在同回合调用 mc_status 或 mc_observe 轮询进度'));
      assert.ok(statusDesc.includes('严禁在刚调用完 mc_run_behavior 或 mc_set_idle 的同一回合内调用本工具轮询进度'));
      assert.ok(stopDesc.includes('includeIdle'));
      // 旧的整篇检视工具已退场；「勿在正常游玩期翻源码」的纪律改由 VFS 挂载的 description 承担
      assert.equal(toolMap.has('mc_inspect_behavior'), false);
      const vfsSpec = createMcVfsMountSpec(createMcRuntimeVfsHost(rt, 'ent-wave1'));
      assert.ok(
        vfsSpec.description.includes('正常游玩与日常调度期间勿调用'),
        `VFS 挂载 description 必须保留调用纪律：${vfsSpec.description}`,
      );

      // 验证 mc_set_idle 工具返回 status: 'running' + 防轮询 note
      const setIdleRes = await toolMap.get('mc_set_idle').execute({ name: 'steady_task' });
      assert.equal(setIdleRes.ok, true);
      assert.equal(setIdleRes.status, 'running');
      assert.ok(
        typeof setIdleRes.note === 'string' &&
          setIdleRes.note.includes('禁同回合轮询') &&
          setIdleRes.note.includes('mc_status / mc_observe'),
        `mc_set_idle 返回必须含防轮询 note: ${JSON.stringify(setIdleRes)}`,
      );
      await toolMap.get('mc_set_idle').execute({ name: null });

      // 验证 mc_run_behavior 工具返回 status: 'running' + 防轮询 note，并保持活跃行为运行
      const runToolRes = await toolMap.get('mc_run_behavior').execute({ name: 'steady_task' });
      assert.equal(runToolRes.ok, true);
      assert.equal(runToolRes.status, 'running');
      assert.ok(
        typeof runToolRes.note === 'string' &&
          runToolRes.note.includes('禁止同回合轮询') &&
          runToolRes.note.includes('mc_status / mc_observe'),
        `mc_run_behavior 返回必须含防轮询 note: ${JSON.stringify(runToolRes)}`,
      );
      assert.equal(rt.getStatus().activeBehavior?.behaviorName, 'steady_task');

      // 在 steady_task 活跃期间对比 t 与 t+1500ms 的 renderWorldView()
      const viewAtT0 = await rt.renderWorldView();
      assert.ok(viewAtT0 !== null && viewAtT0.includes('- 正在进行的行动：'));
      assert.equal(viewAtT0.includes('- 正在进行的行动：无'), false);

      simNow += 1_500;
      const viewAtT1500 = await rt.renderWorldView();
      assert.equal(rt.getStatus().activeBehavior?.behaviorName, 'steady_task');
      assert.equal(
        viewAtT1500,
        viewAtT0,
        '活跃行为期间世界无变化推进 1500ms，renderWorldView() 必须字节级完全一致',
      );
    } finally {
      viewBot._disposeTimers();
      await rt.dispose();
      await conn.disconnect();
    }
  });

  // ============================================================================
  // 6. A1.4: CerebellumBlackbox 双环容量/内存/零写盘 + 回弹检测 + 三类异常转储与隐私红线
  // ============================================================================
  await test('6. A1.4: CerebellumBlackbox 400 tick/250 event 环覆盖与 <100KB 零写盘、checkSetback、death/handlock_break/unstuck_fail 567 体素切片转储且零隐私字段', async () => {
    // 6a. 单元契约：checkSetback 阈值 0.5m 与 wasLocalTeleport=true 抑制
    {
      const unitDir = mkdtempSync(join(tempRoot, 'bb-unit-'));
      let unitNow = 10_000;
      const bb = new CerebellumBlackbox({ dumpDir: unitDir, now: () => unitNow });

      assert.equal(bb.checkSetback({ x: 0, y: 64, z: 0 }, { x: 0.4, y: 64, z: 0 }, false), false);
      assert.equal(bb.getStats().consecutiveSetbacks, 0);

      assert.equal(bb.checkSetback({ x: 0, y: 64, z: 0 }, { x: 0.75, y: 64, z: 0 }, false), true);
      assert.equal(bb.getStats().consecutiveSetbacks, 1);
      assert.equal(bb.getEvents().at(-1)?.kind, 'server.setback');

      // 本地传送抑制 setback 并清零连击
      assert.equal(bb.checkSetback({ x: 0.75, y: 64, z: 0 }, { x: 50, y: 64, z: 50 }, true), false);
      assert.equal(bb.getStats().consecutiveSetbacks, 0);
      assert.equal(bb.getEvents().length, 1);
      assert.equal(readdirSync(unitDir).length, 0);
    }

    // 6b. 集成到 CharacterRuntime：400 physicsTick + 250 事件 + forcedMove 抑制 + death & unstuck_fail 异常转储
    const bbDir = mkdtempSync(join(tempRoot, 'bb-rt-'));
    let rtNow = 200_000;
    const world = buildFlatWorld(-6, 6, -6, 6, 63);
    // 围住 (0, 64..65, 0) 四面墙，使看门狗恢复走入 ProgressiveUnstuck 且无门无开阔格
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      world.set(keyOf(dx, 64, dz), makeBlock('stone', dx, 64, dz));
      world.set(keyOf(dx, 65, dz), makeBlock('stone', dx, 65, dz));
    }

    const bbBot = makeMockBot({
      username: 'blackbox_bot',
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: world,
      items: [{ name: 'iron_sword', count: 1, slot: 36 }],
    });

    const { rt, conn, store } = await createTestRuntime(tempRoot, 'a14-rt', bbBot, {
      blackboxDumpDir: bbDir,
      stuckTimeoutMs: 200,
      deathRecovery: 'respawn',
      now: () => rtNow,
    });

    try {
      const bb = rt.blackbox;
      assert.ok(bb, 'CharacterRuntime 必须挂载 blackbox');

      // 注入合成聊天与敏感字串，稍后校验所有转储 JSON 绝不包含
      bbBot.emit('chat', 'Steve', 'SECRET_CHAT_TOKEN_9981');

      // 连续推入 400 个 physicsTick（步长 0.05m <= 0.5m，不触发回弹）
      for (let i = 0; i < 400; i += 1) {
        rtNow += 50;
        bbBot._state.x = 0.5 + (i % 6) * 0.05;
        bbBot.emit('physicsTick');
      }
      assert.equal(readdirSync(bbDir).length, 0, '400 次高频 physicsTick 常态运行必须零磁盘 I/O');
      const ticks = bb.getTicks();
      assert.equal(ticks.length, 300, 'tick 环容量上限必须严格保持 300');
      assert.equal(ticks[0]?.tick, 101, '最旧 100 帧必须被 evicted');
      assert.equal(ticks[299]?.tick, 400);
      const memBytes = bb.estimateMemoryBytes();
      assert.ok(memBytes < 100_000, `黑匣子估算内存占用必须 < 100_000 bytes，实际 ${memBytes}`);

      // 推入 250 条离散事件 -> 上限 200 条；且 getTicks(NaN) 不得抛 RangeError
      for (let i = 1; i <= 250; i += 1) {
        bb.recordEvent({ kind: 'planner.plan', label: `step_${i}` });
      }
      const events = bb.getEvents();
      assert.equal(events.length, 200, 'event 环容量上限必须严格保持 200');
      assert.equal(events[0]?.seq, 51, '最旧 50 条事件必须被 evicted');
      assert.equal(events[199]?.seq, 250);
      assert.deepEqual(bb.getTicks(Number.NaN), []);
      assert.deepEqual(bb.getEvents(Number.NaN), []);

      // 常态服务端 forcedMove（回拉）不得抑制 server.setback；仅 respawn/spawn 本地传送可抑制
      bbBot._state.x = 0.5;
      bbBot.emit('physicsTick');
      const countBeforeSetback = bb.getEvents().filter((e) => e.kind === 'server.setback').length;
      bbBot._state.x = 3.5; // > 0.5m 且未走本地传送
      bbBot.emit('physicsTick');
      const countAfterSetback = bb.getEvents().filter((e) => e.kind === 'server.setback').length;
      assert.equal(countAfterSetback, countBeforeSetback + 1, '未经过本地传送的 >0.5m 位移须记 server.setback');
      assert.equal(bb.getStats().consecutiveSetbacks, 1);

      bbBot.emit('forcedMove');
      bbBot._state.x = 6.5; // > 0.5m 的服务端 position 回拉，不得屏蔽 server.setback
      bbBot.emit('physicsTick');
      assert.equal(bb.getStats().consecutiveSetbacks, 2, '存活期服务端 forcedMove 回拉必须计入 server.setback 连击');
      assert.equal(
        bb.getEvents().filter((e) => e.kind === 'server.setback').length,
        countAfterSetback + 1,
      );

      bbBot.emit('respawn');
      bbBot._state.x = 0.5; // > 0.5m 但带有 respawn 本地传送标记
      bbBot.emit('physicsTick');
      assert.equal(bb.getStats().consecutiveSetbacks, 0, 'respawn 后大位移须抑制回弹判定并清零连击');
      assert.equal(
        bb.getEvents().filter((e) => e.kind === 'server.setback').length,
        countAfterSetback + 1,
      );

      // 触发 unstuck_fail 异常转储：先将梯级推过 tier 0 (micro_turn) 来到 tier 1 (door_or_blacklist_retry)
      await rt.cerebellum.unstuck.runNextTier(
        bbBot,
        {
          checkAlive: () => ({ ok: true }),
          remainingMs: 500,
          now: rtNow,
        },
        { dimension: 'overworld', allowWorldMutation: false },
        {},
      );
      bb.recordEvent({
        kind: 'unstuck.fail',
        label: 'unstuck_exhausted',
        pos: { x: bbBot._state.x, y: bbBot._state.y, z: bbBot._state.z },
      });
      await bb.dumpSnapshot('unstuck_fail', { bot: bbBot });

      assert.equal(
        await waitFor(() => readdirSync(bbDir).some((f) => f.endsWith('-unstuck_fail.json')), 3000, 15),
        true,
        'unstuck.fail 必须触发 *-unstuck_fail.json 转储',
      );
      assert.equal(
        bb.getEvents().some((e) => e.kind === 'unstuck.fail'),
        true,
        'blackbox 须记录 unstuck.fail 事件',
      );

      // 触发 death 异常转储
      bbBot.emit('death');
      assert.equal(
        await waitFor(() => readdirSync(bbDir).some((f) => f.endsWith('-death.json')), 3000, 15),
        true,
        'death 必须触发 *-death.json 转储',
      );

      // maxDumpFiles 滚动淘汰校验 + 非黑匣子/子目录/跨实体隔离
      const pruneDir = mkdtempSync(join(tempRoot, 'bb-prune-'));
      writeFileSync(join(pruneDir, 'other.json'), '{"keep":true}\n', 'utf8');
      mkdirSync(join(pruneDir, 'sub.json'));
      let pruneNow = 900_000;
      const pruneSiblingBb = new CerebellumBlackbox({
        dumpDir: pruneDir,
        entityId: 'bot-1',
        maxDumpFiles: 10,
        dumpCooldownMs: 0,
        now: () => (pruneNow += 1_000),
      });
      await pruneSiblingBb.dumpSnapshot('mode_stuck');
      const pruneBb = new CerebellumBlackbox({
        dumpDir: pruneDir,
        entityId: 'bot',
        maxDumpFiles: 2,
        dumpCooldownMs: 0,
        now: () => (pruneNow += 1_000),
      });
      for (let i = 0; i < 4; i += 1) {
        await pruneBb.dumpSnapshot(`reason_${i}`);
      }
      const pruneEntries = readdirSync(pruneDir).sort();
      assert.equal(pruneEntries.includes('other.json'), true, '非黑匣子 json 文件不得被误删');
      assert.equal(pruneEntries.includes('sub.json'), true, '同名 .json 目录不得触发异常或被删除');
      const siblingEntries = pruneEntries.filter((f) => f.includes('-bot_1-'));
      assert.equal(siblingEntries.length, 1, '同目录其他实体(-bot_1-)快照不得被 bot 实体淘汰');
      const ownEntries = pruneEntries.filter((f) => /-bot-reason_\d\.json$/.test(f));
      assert.equal(ownEntries.length, 2, '超过 maxDumpFiles 上限时必须只保留本实体最新 2 份快照');
      assert.equal(
        ownEntries.some((f) => f.endsWith('-bot-reason_2.json')) && ownEntries.some((f) => f.endsWith('-bot-reason_3.json')),
        true,
        `须精准淘汰最旧两份而保留最新两份，实际: ${JSON.stringify(ownEntries)}`,
      );

      // dumpCooldownMs 节流校验：冷却窗口内同 reason 必须直接返回 null 且零次采样 bot.blockAt
      const cdDir = mkdtempSync(join(tempRoot, 'bb-cooldown-'));
      let cdNow = 1_200_000;
      let blockAtCalls = 0;
      const cdBot = {
        entity: { position: { x: 0.5, y: 64, z: 0.5 } },
        blockAt: () => {
          blockAtCalls += 1;
          return { name: 'stone' };
        },
      };
      const cdBb = new CerebellumBlackbox({
        dumpDir: cdDir,
        entityId: 'ent_cd',
        dumpCooldownMs: 5_000,
        now: () => cdNow,
      });
      const firstCdDump = await cdBb.dumpSnapshot('mode_stuck', { bot: cdBot });
      assert.ok(firstCdDump && /-000001-ent_cd-mode_stuck\.json$/.test(firstCdDump), `首份快照文件名须含 6 位补零序号: ${firstCdDump}`);
      const firstCdJson = JSON.parse(readFileSync(firstCdDump, 'utf8'));
      assert.deepEqual(firstCdJson.hotbarItems, [], 'bot.heldItem === undefined 且无 inventory 时 hotbarItems 应安全降级为 []');
      assert.equal(firstCdJson.capturedAtMs, 1_200_000, '同次 dumpSnapshot 须复用单次时钟读数');
      assert.ok(blockAtCalls > 0, '首份触发的快照应采样周边体素');
      const callsAfterFirst = blockAtCalls;
      cdNow += 2_000;
      const secondCdDump = await cdBb.dumpSnapshot('mode_stuck', { bot: cdBot });
      assert.equal(secondCdDump, null, 'dumpCooldownMs 冷却窗口内同 reason 不得重复落盘');
      assert.equal(blockAtCalls, callsAfterFirst, '冷却跳过必须在 buildSnapshot / blockAt 前发生（零体素采样开销）');
      assert.equal(readdirSync(cdDir).length, 1);
      cdNow += 3_500;
      const thirdCdDump = await cdBb.dumpSnapshot('mode_stuck', { bot: cdBot });
      assert.ok(thirdCdDump && /-000002-ent_cd-mode_stuck\.json$/.test(thirdCdDump), `冷却结束后应恢复落盘且序号递增: ${thirdCdDump}`);
      assert.equal(readdirSync(cdDir).length, 2);

      // 同时通过黑匣子直接验证 handlock_break 快照格式，结合上面真实落盘文件共检三类异常转储
      const hbPath = await bb.dumpSnapshot('handlock_break', { bot: bbBot, pos: { x: 0.5, y: 64, z: 0.5 } });
      assert.ok(hbPath && hbPath.endsWith('-handlock_break.json'));

      const files = readdirSync(bbDir);
      for (const suffix of ['-death.json', '-unstuck_fail.json', '-handlock_break.json']) {
        const match = files.find((f) => f.endsWith(suffix));
        assert.ok(match, `缺少异常转储文件 *${suffix}`);
        const rawText = readFileSync(join(bbDir, match), 'utf8');
        assert.equal(rawText.includes('SECRET_CHAT_TOKEN_9981'), false, `${match} 不得包含聊天内容`);
        const parsed = JSON.parse(rawText);
        assert.equal(parsed.version, 1);
        assert.ok(parsed.voxelSlice !== null, `${match} 必须包含 voxelSlice`);
        assert.deepEqual(parsed.voxelSlice.dims, { x: 9, y: 7, z: 9 });
        assert.equal(parsed.voxelSlice.blocks.length, 567, `${match} 切片须包含 9x7x9 = 567 个条目`);
        assert.ok(parsed.voxelSlice.blocks.includes('stone'), `${match} 体素切片须采样到周边实心方块`);
        assert.ok(Array.isArray(parsed.ticks) && parsed.ticks.length > 0);
        assert.ok(Array.isArray(parsed.events) && parsed.events.length > 0);
        const leaks = collectForbiddenLeakKeys(parsed);
        assert.deepEqual(leaks, [], `${match} 发现禁止字段或敏感内容: ${JSON.stringify(leaks)}`);
      }
    } finally {
      bbBot._disposeTimers();
      await rt.dispose();
      await conn.disconnect();
    }
  });

  // ============================================================================
  // 7. CombatCoordinator: HandActionLockError 分流与 15s backoff 免误罚
  // ============================================================================
  await test('7. CombatCoordinator: HandActionLockError(timeout/interrupted) 正确归因且不触发 15s co-combat backoff', async () => {
    let ccNow = 2_000_000;
    let nextLockErr = null;
    let advanceDuringWithHandMs = 0;
    const ownerPos = makeVec(1, 64, 0);
    const zombieEnt = {
      id: 77,
      name: 'zombie',
      type: 'mob',
      displayName: 'Zombie',
      position: makeVec(2.2, 64, 0),
    };
    const ccBot = makeMockBot({
      username: 'cc_lock_bot',
      items: [
        { name: 'iron_sword', count: 1, slot: 36 },
        { name: 'shield', count: 1, slot: 37 },
      ],
      heldItem: { name: 'iron_sword', count: 1, slot: 36 },
      entities: {
        '10': { id: 10, name: 'player', username: 'Steve', type: 'player', position: ownerPos },
        '77': zombieEnt,
      },
    });
    const ccAttackBot = makeMockBot({
      username: 'cc_atk_lock_bot',
      items: [{ name: 'iron_sword', count: 1, slot: 36 }],
      heldItem: { name: 'iron_sword', count: 1, slot: 36 },
      entities: {
        '10': { id: 10, name: 'player', username: 'Steve', type: 'player', position: ownerPos },
        '77': zombieEnt,
      },
    });
    let activeCcBot = ccBot;
    const supervisor = new McSupervisor({ now: () => ccNow });
    const cc = new CombatCoordinator({
      entityId: 'ent_cc_lock',
      now: () => ccNow,
      supervisor,
      getAutonomyAnchor: () => null,
      guardRadiusOrBlock: () => null,
      getBotRaw: () => activeCcBot,
      getAdaptedBot: () => activeCcBot,
      getScopedBot: () => activeCcBot,
      isOperational: () => true,
      isReflexActive: () => false,
      isWatchdogRecovering: () => false,
      getWatchdogRecoveryEpoch: () => 0,
      isUserAccount: (n) => n === 'Steve',
      isSelfSpeaker: (n) => n === activeCcBot.username,
      locateOwnerPlayer: () => ({
        handle: '10',
        name: 'Steve',
        position: { x: ownerPos.x, y: ownerPos.y, z: ownerPos.z },
        distance: 0.7,
      }),
      selfPosition: () => ({
        x: activeCcBot.entity.position.x,
        y: activeCcBot.entity.position.y,
        z: activeCcBot.entity.position.z,
      }),
      resolveEntityPosition: (h) =>
        h === '77'
          ? {
              pos: { x: zombieEnt.position.x, y: zombieEnt.position.y, z: zombieEnt.position.z },
              isHostileMob: true,
              isPlayer: false,
              handle: '77',
              name: 'zombie',
            }
          : null,
      resolveEntityByHandleOrName: () => null,
      withHandAction: async () => {
        if (advanceDuringWithHandMs > 0) {
          ccNow += advanceDuringWithHandMs;
        }
        if (nextLockErr !== null) throw nextLockErr;
        return { outcome: 'failed' };
      },
      trackMoveOp: async (fn) => fn(),
      executeGuardedStepBack: async () => ({ ok: true }),
      stopBotMovement: () => {},
      safeDeactivateItem: () => {},
      getActiveActivityName: () => 'combat_assist',
      getModeGeneration: () => 1,
      enqueueBehaviorOp: async (fn) => fn(),
      publishStateNow: () => {},
      emitActionRecord: () => {},
      emitMilestone: () => {},
      reportIsolatedError: () => {},
    });

    const runLoopOnce = async (maxDurationMs = 2_000) => {
      cc.markOwnerCombatState({
        ownerHandle: '10',
        ownerName: 'Steve',
        ownerPosition: { x: ownerPos.x, y: ownerPos.y, z: ownerPos.z },
        reason: 'owner_hurt',
        targetHandle: '77',
        nowMs: ccNow,
        triggerForagePreempt: false,
      });
      return cc.runCombatAssistLoop({
        getBot: () => activeCcBot,
        checkAllowed: () => ({ ok: true }),
        makePrimCtx: (budgetMs, callSignal) => makePrimCtx({ remainingMs: budgetMs, signal: callSignal }),
        maxDurationMs,
        ownerName: 'Steve',
        withinActiveBehavior: true,
      });
    };

    try {
      // 7a. HandActionLockError('timeout', 'hand_action_timeout') + 0 攻击/撤退 -> outcome: 'timeout'，不进 15s backoff
      nextLockErr = new HandActionLockError('timeout', 'hand_action_timeout');
      const rTimeout = await runLoopOnce();
      assert.equal(rTimeout.ok, false);
      assert.equal(rTimeout.outcome, 'timeout', `timeout 破锁须归因为 timeout: ${JSON.stringify(rTimeout)}`);
      assert.equal(rTimeout.reason, 'hand_action_timeout');

      ccNow += 2_600; // 越过 2.5s COMBAT_COOLDOWN_MS，仍在 15s COCOMBAT_EXTENDED_BACKOFF_MS 内
      cc.markOwnerCombatState({
        ownerHandle: '10',
        ownerName: 'Steve',
        ownerPosition: { x: ownerPos.x, y: ownerPos.y, z: ownerPos.z },
        reason: 'owner_hurt',
        targetHandle: '77',
        nowMs: ccNow,
        triggerForagePreempt: false,
      });
      assert.equal(
        cc.shouldTriggerCombatInterjection(),
        true,
        'HandActionLockError(timeout) 不得误锁进 15s co-combat backoff',
      );

      // 7b. HandActionLockError('interrupted', 'custom_abort') -> outcome: 'interrupted'，同样不进 15s backoff
      nextLockErr = new HandActionLockError('interrupted', 'custom_abort');
      const rInterrupted = await runLoopOnce();
      assert.equal(rInterrupted.ok, false);
      assert.equal(rInterrupted.outcome, 'interrupted', `自定义 interrupted 原因须归因为 interrupted: ${JSON.stringify(rInterrupted)}`);
      assert.equal(rInterrupted.reason, 'custom_abort');

      ccNow += 2_600;
      cc.markOwnerCombatState({
        ownerHandle: '10',
        ownerName: 'Steve',
        ownerPosition: { x: ownerPos.x, y: ownerPos.y, z: ownerPos.z },
        reason: 'owner_hurt',
        targetHandle: '77',
        nowMs: ccNow,
        triggerForagePreempt: false,
      });
      assert.equal(
        cc.shouldTriggerCombatInterjection(),
        true,
        'HandActionLockError(interrupted) 不得误锁进 15s co-combat backoff',
      );

      // 7c. equipLockAbort 阶段期间挂钟越过 deadline（now >= deadline）时仍保留 HandActionLockError 归因且不触发 15s backoff
      advanceDuringWithHandMs = 5_000;
      nextLockErr = new HandActionLockError('timeout', 'hand_action_timeout');
      const rEquipPastDeadline = await runLoopOnce(1_500);
      assert.equal(rEquipPastDeadline.ok, false);
      assert.equal(
        rEquipPastDeadline.outcome,
        'timeout',
        `equipLockAbort 在 now>=deadline 时不得被 bounded_timeout 掩蔽: ${JSON.stringify(rEquipPastDeadline)}`,
      );
      assert.equal(rEquipPastDeadline.reason, 'hand_action_timeout');
      ccNow += 2_600;
      cc.markOwnerCombatState({
        ownerHandle: '10',
        ownerName: 'Steve',
        ownerPosition: { x: ownerPos.x, y: ownerPos.y, z: ownerPos.z },
        reason: 'owner_hurt',
        targetHandle: '77',
        nowMs: ccNow,
        triggerForagePreempt: false,
      });
      assert.equal(
        cc.shouldTriggerCombatInterjection(),
        true,
        'now>=deadline 时的 equipLockAbort 不得误锁进 15s co-combat backoff',
      );

      // 7d. 已持剑无盾直接进入 handleLockedStep(combat:attack)，且 now >= deadline 时精确保留 interrupted/timeout 归因
      activeCcBot = ccAttackBot;
      nextLockErr = new HandActionLockError('interrupted', 'threat_cleared');
      const rAtkInterruptedPastDeadline = await runLoopOnce(1_500);
      assert.equal(rAtkInterruptedPastDeadline.ok, false);
      assert.equal(
        rAtkInterruptedPastDeadline.outcome,
        'interrupted',
        `handleLockedStep 自定义 reason(含 threat_cleared) 在 now>=deadline 时仍须归因为 interrupted: ${JSON.stringify(rAtkInterruptedPastDeadline)}`,
      );
      assert.equal(rAtkInterruptedPastDeadline.reason, 'threat_cleared');

      ccNow += 2_600;
      nextLockErr = new HandActionLockError('timeout', 'hand_lock_queue_timeout');
      const rAtkTimeoutPastDeadline = await runLoopOnce(1_500);
      assert.equal(rAtkTimeoutPastDeadline.ok, false);
      assert.equal(
        rAtkTimeoutPastDeadline.outcome,
        'timeout',
        `handleLockedStep 排队超时在 now>=deadline 时仍须归因为 timeout: ${JSON.stringify(rAtkTimeoutPastDeadline)}`,
      );
      assert.equal(rAtkTimeoutPastDeadline.reason, 'hand_lock_queue_timeout');
    } finally {
      advanceDuringWithHandMs = 0;
      ccBot._disposeTimers();
      ccAttackBot._disposeTimers();
    }
  });
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

console.log('');
console.log(`PASS ${passed}`);
console.log(`=== MC28 Wave 1 总结：通过 ${passed} / ${total}，失败 ${failures.length} ===`);
if (failures.length > 0) {
  process.exitCode = 1;
}
