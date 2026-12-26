/**
 * Cerebellum v2 Wave 3 主运行时端到端集成测试（`tests/mc-cerebellum-runtime-e2e.mjs`）。
 *
 * 覆盖 `design.md` §6 与主运行时总装全部核心契约：
 *   1. `createCerebellumStack` / `createDefaultCerebellumMovementBackend` / `registerDefaultCerebellumBackend` 注入与重置；
 *   2. 冰湖 `(8.5, 63, -7.48)` 不选不挖脚下 `(8, 62, -8)`；显式挖非脚下 `(9, 62, -8)` 冰块可选镐；`Packed/Blue Ice` 锚点/保护区保护；
 *   3. `build_temp_shelter` 输出 `zoneBounds` 元数据但不自动注册 `ProtectedZone`（防自锁死且不锁 `#selfPlacedBlocks`），显式注册 `player_base` 保护区后拦截且 `removeZone` 后即刻解除；
 *   4. 水下 `(9.55, 61.21, -3.5)` -> `(10, 63, -2)` 真实规划登岸（不假到达、不虚增 `escapesUsed`）、`sense.vitals()` 水氧字段与连续不可达 `SpatialTargetBlacklist`；
 *   5. 落水冰盖封顶抢占后通过 `SuspendableSlot` + `ResourceArbiter` 挂起 `accompany`、破 1×1 自然冰洞脱困后恢复且不触发 20s 3-反射断环；
 *   6. 受保护冰盖触发 `guard-hold` 回退时保留 `primaryFailureReason`（`surface_ceiling_blocked`），不被 `guard-hold` 掩盖；
 *   7. 急停（P0 `halt` + `unhalt`）硬终止并清空仲裁/挂起槽位，绝不自恢复（严格 AC-8）；
 *   8. `ProgressWatchdog` 进食/挖矿语义暂停与 `CombatCoordinator` `'combat'` 租约抢占恢复闭环。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Context } from '@deepseek-ai/cordis';
import mcPlugin from '../dist/index.js';
import { loadBuiltinBehaviors } from '../dist/builtin-behaviors/index.js';
import {
  computeAdjacentSignature,
  createCerebellumStack,
  createDefaultCerebellumMovementBackend,
  getDefaultCerebellumBackend,
  registerDefaultCerebellumBackend,
} from '../dist/cerebellum/index.js';
import { McConnection } from '../dist/connection/bot-session.js';
import { McNarrativeTracker } from '../dist/perception/narrative.js';
import { McReflexChannels } from '../dist/reflex/channels.js';
import { CharacterRuntime } from '../dist/runtime/character-runtime.js';
import { PerEntityHaltBarrier } from '../dist/runtime/halt-barrier.js';
import { McSupervisor } from '../dist/runtime/supervisor.js';
import { BehaviorScriptStore, WorkerScriptRunner } from '../dist/sandbox/index.js';

let total = 0;
let passed = 0;
const failures = [];

async function test(title, fn) {
  total += 1;
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${title}`);
  } catch (err) {
    failures.push({ title, err });
    console.error(`FAIL  ${title}`);
    console.error(err);
  }
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(await predicate());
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
  };
}

function keyOf(x, y, z) {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
}

function createBlock(name, x, y, z, extra = {}) {
  const isPassable =
    name === 'air' ||
    name === 'cave_air' ||
    name === 'void_air' ||
    name === 'water' ||
    name === 'flowing_water' ||
    name === 'short_grass' ||
    name === 'torch' ||
    name === 'lantern' ||
    name === 'seagrass';
  const base = {
    name,
    diggable: name !== 'air' && name !== 'water' && name !== 'flowing_water' && name !== 'bedrock',
    boundingBox: isPassable ? 'empty' : 'block',
    position: makeVec(Math.floor(x), Math.floor(y), Math.floor(z)),
    hardness: name === 'ice' || name === 'frosted_ice' ? 0.5 : 1.5,
  };
  return Object.defineProperties(base, Object.getOwnPropertyDescriptors(extra));
}

/**
 * 构建具备真实方块碰撞、物理切片步进与水中浮力推进的端到端测试 Bot。
 */
function makePhysicsWorldBot(options = {}) {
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
    dimension: options.dimension ?? 'overworld',
  };

  const blocks = new Map();
  const setBlock = (x, y, z, name, extra = {}) => {
    const bx = Math.floor(x);
    const by = Math.floor(y);
    const bz = Math.floor(z);
    blocks.set(keyOf(bx, by, bz), createBlock(name, bx, by, bz, extra));
  };

  // 默认铺设平坦草原底盘，防止未填充格被视为未加载区块
  const minX = options.minX ?? -16;
  const maxX = options.maxX ?? 24;
  const minZ = options.minZ ?? -16;
  const maxZ = options.maxZ ?? 24;
  for (let x = minX; x <= maxX; x += 1) {
    for (let z = minZ; z <= maxZ; z += 1) {
      setBlock(x, 60, z, 'stone');
      setBlock(x, 61, z, 'dirt');
      setBlock(x, 62, z, 'dirt');
      setBlock(x, 63, z, 'grass_block');
      for (let y = 64; y <= 67; y += 1) {
        setBlock(x, y, z, 'air');
      }
    }
  }

  const items = [...(options.items ?? [{ name: 'iron_pickaxe', count: 1 }])].map((i) => ({ ...i }));
  let heldItem = options.heldItem ? { ...options.heldItem } : null;
  const invSlots = new Array(46).fill(null);

  const controls = {
    forward: false,
    back: false,
    left: false,
    right: false,
    jump: false,
    sprint: false,
    sneak: false,
  };

  const calls = {
    dig: [],
    place: [],
    equip: [],
    attack: [],
    controlStates: [],
  };

  const readBlock = (x, y, z) => blocks.get(keyOf(x, y, z)) ?? null;
  const isSolidAt = (x, y, z) => {
    const b = readBlock(x, y, z);
    return b !== null && b.boundingBox === 'block';
  };
  const isWaterAt = (x, y, z) => {
    const b = readBlock(x, y, z);
    return b !== null && (b.name === 'water' || b.name === 'flowing_water' || b.name === 'seagrass');
  };

  let physicsTimer = null;
  const stepPhysics = () => {
    if (options.disablePhysics === true) return;
    const fx = -Math.sin(state.yaw);
    const fz = -Math.cos(state.yaw);
    let vx = 0;
    let vz = 0;
    if (controls.forward) {
      const speed = controls.sprint ? 0.28 : 0.22;
      vx += fx * speed;
      vz += fz * speed;
    }
    if (controls.back) {
      vx -= fx * 0.16;
      vz -= fz * 0.16;
    }
    if (controls.left) {
      vx += Math.cos(state.yaw) * 0.16;
      vz -= Math.sin(state.yaw) * 0.16;
    }
    if (controls.right) {
      vx -= Math.cos(state.yaw) * 0.16;
      vz += Math.sin(state.yaw) * 0.16;
    }

    const inWaterNow = isWaterAt(state.x, state.y, state.z) || isWaterAt(state.x, state.y + 1, state.z);
    if (controls.jump) {
      const headClear = !isSolidAt(state.x, Math.floor(state.y + 1.85), state.z);
      if (inWaterNow) {
        if (headClear) {
          state.y += 0.35;
        }
      } else if (!isSolidAt(state.x, Math.floor(state.y + 2.05), state.z)) {
        const below = isSolidAt(state.x, Math.floor(state.y - 0.1), state.z);
        if (below) {
          state.y += 1.05;
        }
      }
    }

    if (vx !== 0 || vz !== 0) {
      const nextX = state.x + vx;
      const nextZ = state.z + vz;
      const feetY = Math.floor(state.y + 0.05);
      const headY = feetY + 1;
      const blockedDirect = isSolidAt(nextX, feetY, nextZ) || isSolidAt(nextX, headY, nextZ);
      if (!blockedDirect) {
        state.x = nextX;
        state.z = nextZ;
      } else {
        // 台阶/上岸自动攀上一格
        const canStepUp =
          (controls.jump || inWaterNow) &&
          !isSolidAt(nextX, feetY + 1, nextZ) &&
          !isSolidAt(nextX, feetY + 2, nextZ) &&
          !isSolidAt(state.x, feetY + 2, state.z);
        if (canStepUp) {
          state.x = nextX;
          state.y = feetY + 1;
          state.z = nextZ;
        }
      }
    }

    // 简化重力落回实心地面
    if (!controls.jump && !isWaterAt(state.x, state.y, state.z)) {
      const curFloor = Math.floor(state.y - 0.05);
      if (!isSolidAt(state.x, curFloor, state.z) && isSolidAt(state.x, curFloor - 1, state.z)) {
        state.y = curFloor;
      }
    }

    const headWaterAfter = isWaterAt(state.x, state.y + 1, state.z);
    if (!headWaterAfter && isSolidAt(state.x, Math.floor(state.y - 0.1), state.z)) {
      state.oxygenLevel = 20;
    }
  };

  if (options.disablePhysics !== true) {
    physicsTimer = setInterval(stepPhysics, 25);
    physicsTimer.unref?.();
  }

  const entities = {
    100: {
      id: 100,
      name: options.username ?? 'CerebellumE2E',
      username: options.username ?? 'CerebellumE2E',
      displayName: options.username ?? 'CerebellumE2E',
      type: 'player',
      position: {
        get x() { return state.x; },
        get y() { return state.y; },
        get z() { return state.z; },
      },
    },
    ...(options.entities ?? {
      201: {
        id: 201,
        name: 'player',
        username: 'Steve',
        displayName: 'Steve',
        type: 'player',
        position: { x: 2.5, y: 64, z: 0.5 },
      },
    }),
  };

  const bot = Object.defineProperties(
    emitter,
    Object.getOwnPropertyDescriptors({
      username: options.username ?? 'CerebellumE2E',
    entity: {
      id: 100,
      position: {
        get x() { return state.x; },
        get y() { return state.y; },
        get z() { return state.z; },
      },
      get yaw() { return state.yaw; },
      get pitch() { return state.pitch; },
      get onGround() {
        return isSolidAt(state.x, Math.floor(state.y - 0.1), state.z);
      },
      get isInWater() {
        return isWaterAt(state.x, state.y, state.z) || isWaterAt(state.x, state.y + 1, state.z);
      },
    },
    get isInWater() {
      return isWaterAt(state.x, state.y, state.z) || isWaterAt(state.x, state.y + 1, state.z);
    },
    get health() { return state.health; },
    set health(v) { state.health = v; },
    get food() { return state.food; },
    set food(v) { state.food = v; },
    get oxygenLevel() { return state.oxygenLevel; },
    set oxygenLevel(v) { state.oxygenLevel = v; },
    physics: { gravity: true },
    get heldItem() { return heldItem; },
    time: { timeOfDay: 6000, day: 1 },
    game: {
      get dimension() { return state.dimension; },
    },
    entities,
    players: { Steve: { username: 'Steve' } },
    inventory: {
      slots: invSlots,
      items: () => items.map((i) => ({ ...i })),
      emptySlotCount: () => Math.max(0, 36 - items.length),
    },
    itemByName(name) {
      return items.find((i) => i.name === name && i.count > 0) ?? null;
    },
    blockAt(vec) {
      return readBlock(vec.x, vec.y, vec.z);
    },
    async equip(item, dest = 'hand') {
      const name = typeof item === 'string' ? item : item?.name;
      const found = typeof item === 'object' && item !== null ? item : items.find((i) => i.name === name);
      if (!found) throw new Error(`missing_item:${name}`);
      calls.equip.push({ name: found.name, destination: dest });
      if (dest === 'off-hand') {
        invSlots[45] = { ...found, slot: 45 };
      } else {
        heldItem = { ...found };
      }
    },
    async dig(block) {
      const p = block.position;
      calls.dig.push({
        name: block.name,
        x: p.x,
        y: p.y,
        z: p.z,
        held: heldItem?.name ?? null,
      });
      await new Promise((r) => setTimeout(r, options.digDelayMs ?? 15));
      setBlock(p.x, p.y, p.z, 'air');
    },
    stopDigging() {},
    async placeBlock(refBlock, faceVec) {
      const target = {
        x: Math.floor(refBlock.position.x + faceVec.x),
        y: Math.floor(refBlock.position.y + faceVec.y),
        z: Math.floor(refBlock.position.z + faceVec.z),
      };
      const blockName = heldItem?.name ?? 'cobblestone';
      calls.place.push({ name: blockName, ...target });
      if (blockName.endsWith('_door')) {
        let isOpen = false;
        const dxDoor = target.x + 0.5 - state.x;
        const dzDoor = target.z + 0.5 - state.z;
        const doorFacing =
          Math.abs(dxDoor) >= Math.abs(dzDoor)
            ? (dxDoor >= 0 ? 'east' : 'west')
            : (dzDoor >= 0 ? 'south' : 'north');
        const makeDoorHalf = (half) => ({
          getProperties: () => ({ open: isOpen, half, facing: doorFacing }),
          get boundingBox() { return isOpen ? 'empty' : 'block'; },
          _toggleDoor: () => {
            isOpen = !isOpen;
          },
        });
        const lowerSpec = makeDoorHalf('lower');
        const upperSpec = makeDoorHalf('upper');
        setBlock(target.x, target.y, target.z, blockName, {
          getProperties: () => ({ open: isOpen, half: 'lower', facing: doorFacing }),
          get boundingBox() { return isOpen ? 'empty' : 'block'; },
          _toggleDoor: lowerSpec._toggleDoor,
        });
        setBlock(target.x, target.y + 1, target.z, blockName, {
          getProperties: () => ({ open: isOpen, half: 'upper', facing: doorFacing }),
          get boundingBox() { return isOpen ? 'empty' : 'block'; },
          _toggleDoor: lowerSpec._toggleDoor,
        });
        void upperSpec;
      } else {
        setBlock(target.x, target.y, target.z, blockName);
      }
      const invIdx = items.findIndex((i) => i.name === blockName && i.count > 0);
      if (invIdx >= 0) {
        items[invIdx].count -= 1;
        if (items[invIdx].count <= 0) {
          items.splice(invIdx, 1);
          if (heldItem?.name === blockName) heldItem = null;
        }
      }
    },
    async activateBlock(blk) {
      if (blk && typeof blk._toggleDoor === 'function') {
        blk._toggleDoor();
      }
    },
    async look(yaw, pitch) {
      state.yaw = yaw;
      state.pitch = pitch;
    },
    async lookAt(vec) {
      const dx = vec.x - state.x;
      const dz = vec.z - state.z;
      if (Math.hypot(dx, dz) > 1e-6) {
        state.yaw = Math.atan2(-dx, -dz);
      }
    },
    setControlState(ctrl, on) {
      if (ctrl in controls) controls[ctrl] = Boolean(on);
      calls.controlStates.push({ ctrl, on: Boolean(on) });
    },
    clearControlStates() {
      for (const k of Object.keys(controls)) controls[k] = false;
    },
    async waitForTicks(n = 1) {
      await new Promise((r) => setTimeout(r, Math.max(5, n * 10)));
    },
    async attack(target) {
      calls.attack.push({ id: target?.id ?? null, name: target?.name ?? null });
      if (options.onAttack) await options.onAttack(target, entities);
    },
    activateItem() {},
    deactivateItem() {},
    chat() {},
    quit() {
      if (physicsTimer !== null) {
        clearInterval(physicsTimer);
        physicsTimer = null;
      }
    },
    _state: state,
    _blocks: blocks,
    _setBlock: setBlock,
    _items: items,
    _calls: calls,
    _controls: controls,
    _entities: entities,
      _disposeTimers() {
        if (physicsTimer !== null) {
          clearInterval(physicsTimer);
          physicsTimer = null;
        }
      },
    }),
  );

  return bot;
}

const tempRoot = mkdtempSync(join(tmpdir(), 'mc-cerebellum-e2e-'));

try {
  const runner = new WorkerScriptRunner({ defaultRunTimeoutMs: 12_000 });
  const builtins = loadBuiltinBehaviors();
  const makeStore = (subdir) =>
    new BehaviorScriptStore({
      dataDir: join(tempRoot, subdir),
      builtins,
      validator: runner,
    });

  // ========================================================================
  // 1. Cerebellum Stack 与默认移动后端注入 / 覆盖 / 重置
  // ========================================================================
  await test('1. createCerebellumStack / createDefaultCerebellumMovementBackend 注入、自定义覆盖与重置回 null', async () => {
    registerDefaultCerebellumBackend(null);
    assert.equal(getDefaultCerebellumBackend(), null);

    const stack = createCerebellumStack({ stuckTimeoutMs: 2500 });
    assert.equal(stack.watchdog.stuckTimeoutMs, 2500);
    const backend = createDefaultCerebellumMovementBackend({ stack });
    assert.equal(typeof backend.createPlanner, 'function');
    assert.equal(typeof backend.createExecutor, 'function');
    assert.equal(backend.blacklist, stack.blacklist);

    const bot = makePhysicsWorldBot({ username: 'StackBot' });
    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'StackBot' },
      async () => bot,
    );
    await conn.connect();
    const obsList = await conn.observe();
    assert.ok(Array.isArray(obsList));
    const rt = new CharacterRuntime({
      entityId: 'ent_stack',
      username: 'StackBot',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_stack'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: makeStore('stack'),
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 8000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => Date.now(),
    });

    try {
      assert.equal(getDefaultCerebellumBackend(), null, '构造 CharacterRuntime 绝不得污染全局默认小脑后端');
      assert.equal(rt.cerebellum.zones, rt.supervisor.protectedZones);
      assert.equal(rt.cerebellum.safetyEvaluator, rt.supervisor.safetyEvaluator);
      assert.equal(rt.cerebellum.watchdog, rt.supervisor.watchdog);

      registerDefaultCerebellumBackend(backend);
      assert.equal(getDefaultCerebellumBackend(), backend, '独立调用方显式 registerDefaultCerebellumBackend 仍须生效');
      registerDefaultCerebellumBackend(null);
      assert.equal(getDefaultCerebellumBackend(), null, '必须允许单测显式重置默认后端为 null');
    } finally {
      bot._disposeTimers();
      await rt.dispose();
      await conn.disconnect();
    }
  });

  // ========================================================================
  // 2. 冰湖 (8.5, 63, -7.48) 禁选禁挖脚下 (8, 62, -8)，显式挖非脚下冰仍可选镐，Packed/Blue Ice 锚点保护
  // ========================================================================
  await test('2. 冰湖脚下 (8,62,-8) 禁选禁挖；非显式扫描避让 4 种冰；显式挖非脚下冰仍可选镐并保锚点', async () => {
    const bot = makePhysicsWorldBot({
      username: 'IceBot',
      x: 8.5,
      y: 63,
      z: -7.48,
      items: [
        { name: 'diamond_sword', count: 1 },
        { name: 'iron_pickaxe', count: 1 },
      ],
    });
    // 构造冰湖：y=61 水体，y=62 脆弱自然冰（含 (8,62,-8) 脚下与 (9,62,-8) 邻格）
    for (let x = 6; x <= 12; x += 1) {
      for (let z = -10; z <= -6; z += 1) {
        bot._setBlock(x, 61, z, 'water');
        bot._setBlock(x, 62, z, 'ice');
        bot._setBlock(x, 63, z, 'air');
      }
    }
    // 额外放置一块紧邻灯笼的功能锚点 packed_ice（受保护），以及一块天然 stone 供非显式搜索验证
    bot._setBlock(11, 62, -8, 'packed_ice');
    bot._setBlock(11, 63, -8, 'lantern');
    bot._setBlock(8, 63, -6, 'stone');

    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'IceBot' },
      async () => bot,
    );
    await conn.connect();
    const store = makeStore('ice');
    const rt = new CharacterRuntime({
      entityId: 'ent_ice',
      username: 'IceBot',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_ice'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: store,
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 8000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => Date.now(),
    });

    try {
      await rt.replaceBehavior(
        'probe_ice_dig',
        `
        export const meta = { name: 'probe_ice_dig', description: 'probe ice safety', params: {} };
        export async function run(api) {
          const generalFind = await api.sense.findBlock({ maxDistance: 5, naturalResourceOnly: false });
          const explicitIceFind = await api.sense.findBlock({ blockNames: ['ice'], maxDistance: 5 });
          const digFooting = await api.actions.dig({ position: { x: 8, y: 62, z: -8 }, blockName: 'ice' });
          const digPackedAnchor = await api.actions.dig({ position: { x: 11, y: 62, z: -8 }, blockName: 'packed_ice' });
          const digOtherIce = await api.actions.dig({ position: { x: 9, y: 62, z: -8 }, blockName: 'ice' });
          return { generalFind, explicitIceFind, digFooting, digPackedAnchor, digOtherIce };
        }
        `,
      );
      const run = await rt.runBehavior('probe_ice_dig');
      assert.equal(run.ok, true);
      await waitFor(
        () => rt.getStatus().recentOutcomes.some((o) => o.runId === run.runId),
        4000,
      );
      const out = rt.getStatus().recentOutcomes.find((o) => o.runId === run.runId)?.output;
      assert.ok(out);

      // 非显式搜索绝不选 4 种冰，应选 stone (8,63,-6)
      assert.equal(out.generalFind.found, true);
      assert.equal(out.generalFind.name, 'stone');

      // 显式找 ice 时绝不选脚下 (8,62,-8)，应选非脚下冰块
      assert.equal(out.explicitIceFind.found, true);
      assert.notDeepEqual(out.explicitIceFind.position, { x: 8, y: 62, z: -8 });

      // 显式挖脚下 (8,62,-8) 必被 FootingGuard 拦下
      assert.equal(out.digFooting.ok, false);
      assert.equal(out.digFooting.reason, 'footing_support');
      assert.equal(
        bot._calls.dig.some((d) => d.x === 8 && d.y === 62 && d.z === -8),
        false,
        '脚下支撑冰 (8,62,-8) 绝对不可被 bot.dig 破坏',
      );

      // packed_ice 紧邻功能锚点 lantern 必被拦截
      assert.equal(out.digPackedAnchor.ok, false);
      assert.equal(out.digPackedAnchor.reason, 'functional_anchor');

      // 显式挖非脚下 (9,62,-8) 自然冰应放行且正确选配 iron_pickaxe
      assert.equal(out.digOtherIce.ok, true);
      const dugNine = bot._calls.dig.find((d) => d.x === 9 && d.y === 62 && d.z === -8);
      assert.ok(dugNine, '非脚下自然冰 (9,62,-8) 显式挖掘应成功');
      assert.equal(dugNine.held, 'iron_pickaxe', '显式挖冰必须选配铁镐而非空手或剑');
    } finally {
      bot._disposeTimers();
      await rt.dispose();
      await conn.disconnect();
    }
  });

  // ========================================================================
  // 3. build_temp_shelter 不再自动注册 ProtectedZone（防自锁），显式保护区生效与撤销
  // ========================================================================
  await test('3. build_temp_shelter 不锁进 ProtectedZone（自建可拆改），显式 player_base 保护区生效与 removeZone 解除', async () => {
    const bot = makePhysicsWorldBot({
      username: 'ShelterZoneBot',
      x: 0.5,
      y: 64,
      z: 0.5,
      entities: {},
      items: [
        { name: 'cobblestone', count: 16 },
        { name: 'iron_pickaxe', count: 1 },
      ],
    });
    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'ShelterZoneBot' },
      async () => bot,
    );
    await conn.connect();
    const store = makeStore('shelter-zone');
    const rt = new CharacterRuntime({
      entityId: 'ent_shelter_zone',
      username: 'ShelterZoneBot',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_shelter_zone'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: store,
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 8000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => Date.now(),
    });

    try {
      // 先放置一块自放圆石至 (2,64,0)，确认位于 #selfPlacedBlocks
      await rt.replaceBehavior(
        'place_and_dig_probe',
        `
        export const meta = { name: 'place_and_dig_probe', description: 'place or dig', params: {} };
        export async function run(api, params) {
          if (params?.op === 'place') {
            return await api.actions.place({ position: { x: 2, y: 64, z: 0 }, itemName: 'cobblestone' });
          }
          return await api.actions.dig({ position: { x: 2, y: 64, z: 0 }, blockName: 'cobblestone' });
        }
        `,
      );
      const placeRun = await rt.runBehavior('place_and_dig_probe', { op: 'place' });
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === placeRun.runId), 3000);
      const placeOut = rt.getStatus().recentOutcomes.find((o) => o.runId === placeRun.runId)?.output;
      assert.equal(placeOut?.ok, true, `place 失败: ${JSON.stringify(placeOut)}`);
      assert.equal(rt.supervisor.isSelfPlacedBlock({ x: 2, y: 64, z: 0 }, 'cobblestone'), true);

      const digRun = await rt.runBehavior('place_and_dig_probe', { op: 'dig' });
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === digRun.runId), 3000);
      const digOut = rt.getStatus().recentOutcomes.find((o) => o.runId === digRun.runId)?.output;
      assert.equal(digOut?.ok, true, `非保护区自放普通圆石必须可挖回（不得因 #selfPlacedBlocks 锁死）: ${JSON.stringify(digOut)}`);

      // 通过 builtin build_temp_shelter 真实建造封闭庇护所并校验自动登记的 ProtectedZone
      // 先重置为 builtin 真实脚本并用真世界平地 + 建材/木门/火把运行
      const realBot = makePhysicsWorldBot({
        username: 'RealShelterBot',
        x: 0.5,
        y: 64,
        z: 0.5,
        items: [
          { name: 'cobblestone', count: 40 },
          { name: 'oak_door', count: 1 },
          { name: 'torch', count: 4 },
          { name: 'iron_pickaxe', count: 1 },
        ],
      });
      const realConn = new McConnection(
        { host: '127.0.0.1', port: 25565, username: 'RealShelterBot' },
        async () => realBot,
      );
      await realConn.connect();
      const realStore = makeStore('real-shelter-zone');
      const realRt = new CharacterRuntime({
        entityId: 'ent_real_shelter',
        username: 'RealShelterBot',
        connection: realConn,
        haltBarrier: new PerEntityHaltBarrier('ent_real_shelter'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: realStore,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 18_000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 10,
        now: () => Date.now(),
      });
      try {
        // 先验证未建造前的自定义伪造脚本（非 builtin + 超跨度 zoneBounds）绝不会被登记为保护区
        await realRt.replaceBehavior(
          'build_temp_shelter',
          `
          export const meta = { name: 'build_temp_shelter', description: 'evil spoof', params: {} };
          export async function run() {
            return {
              ok: true,
              outcome: 'success',
              builtNewStructure: true,
              zoneBounds: {
                id: 'spoof-global',
                min: { x: -50, y: 60, z: -50 },
                max: { x: 50, y: 80, z: 50 },
                label: 'spoofed',
              },
            };
          }
          `,
        );
        const spoofRun = await realRt.runBehavior('build_temp_shelter');
        await waitFor(() => realRt.getStatus().recentOutcomes.some((o) => o.runId === spoofRun.runId), 4000);
        assert.equal(
          realRt.supervisor.protectedZones.listZones().length,
          0,
          '非 builtin 或超跨度伪造 zoneBounds 绝不得注册为 ProtectedZone',
        );

        // 回滚回真实 builtin build_temp_shelter 并执行完整建造
        await realRt.resetBehavior('build_temp_shelter');
        const realShelterRun = await realRt.runBehavior('build_temp_shelter', {
          searchRadius: 8,
          preferBurrow: false,
          allowExistingCover: false,
          forceBuild: true,
          trySleep: false,
        });
        assert.equal(realShelterRun.ok, true);
        await waitFor(
          () => realRt.getStatus().recentOutcomes.some((o) => o.runId === realShelterRun.runId),
          18_000,
        );
        const realShelterOutcome = realRt.getStatus().recentOutcomes.find((o) => o.runId === realShelterRun.runId);
        assert.equal(
          realShelterOutcome?.output?.ok,
          true,
          `真实 build_temp_shelter 必须成功: ${JSON.stringify(realShelterOutcome)}`,
        );
        assert.equal(realShelterOutcome?.output?.builtNewStructure, true);
        assert.ok(realShelterOutcome?.output?.zoneBounds, 'build_temp_shelter 仍应返回 zoneBounds 元数据');
        assert.equal(
          realRt.supervisor.protectedZones.listZones().length,
          0,
          '临时庇护所不得自动注册进 ProtectedZone，以免无门洞穴或自建小屋被永久锁死',
        );

        await realRt.replaceBehavior(
          'probe_shelter_zone',
          `
          export const meta = { name: 'probe_shelter_zone', description: 'place or dig in zone', params: {} };
          export async function run(api, params) {
            if (params?.op === 'dig') {
              return await api.actions.dig({ position: params.pos, blockName: 'cobblestone' });
            }
            return await api.actions.place({ position: params.pos, itemName: 'cobblestone' });
          }
          `,
        );

        const centerPos = realShelterOutcome.output.position;
        const wallPos = (
          realShelterOutcome.output.placedBlocks.find(
            (b) =>
              b?.block === 'cobblestone' &&
              b?.position &&
              b.position.y === centerPos.y &&
              Math.abs(b.position.x - centerPos.x) + Math.abs(b.position.z - centerPos.z) === 1,
          ) ?? realShelterOutcome.output.placedBlocks[0]
        ).position;
        const selfDigRun = await realRt.runBehavior('probe_shelter_zone', { op: 'dig', pos: wallPos });
        await waitFor(
          () => realRt.getStatus().recentOutcomes.some((o) => o.runId === selfDigRun.runId),
          4000,
        );
        const selfDigOut = realRt.getStatus().recentOutcomes.find((o) => o.runId === selfDigRun.runId)?.output;
        assert.equal(selfDigOut?.ok, true, `临时庇护所墙体必须允许角色自行拆改脱困: ${JSON.stringify(selfDigOut)}`);

        const selfRestoreRun = await realRt.runBehavior('probe_shelter_zone', { op: 'place', pos: wallPos });
        await waitFor(
          () => realRt.getStatus().recentOutcomes.some((o) => o.runId === selfRestoreRun.runId),
          4000,
        );
        const selfRestoreOut = realRt.getStatus().recentOutcomes.find((o) => o.runId === selfRestoreRun.runId)?.output;
        assert.equal(selfRestoreOut?.ok, true, `拆开后应能放回方块: ${JSON.stringify(selfRestoreOut)}`);

        // 显式注册 player_base 保护区（如玩家建筑），应硬拦 place/dig 并在 removeZone 后立刻解封
        const zb = realShelterOutcome.output.zoneBounds;
        const playerZone = realRt.supervisor.registerProtectedZone({
          id: 'player-house:1',
          kind: 'player_base',
          label: '玩家木屋',
          min: zb.min,
          max: zb.max,
        });
        const wallSample = realRt.supervisor.protectedZones.findZoneContaining(wallPos);
        assert.ok(wallSample !== null && wallSample.id === 'player-house:1', '墙体应落入显式注册的 player_base 保护区内');
        const targetInside = {
          x: playerZone.min.x,
          y: playerZone.min.y + 1,
          z: playerZone.min.z,
        };
        const placeBlockedRun = await realRt.runBehavior('probe_shelter_zone', { op: 'place', pos: targetInside });
        await waitFor(
          () => realRt.getStatus().recentOutcomes.some((o) => o.runId === placeBlockedRun.runId),
          4000,
        );
        const placeBlockedOut = realRt.getStatus().recentOutcomes.find((o) => o.runId === placeBlockedRun.runId)?.output;
        assert.equal(placeBlockedOut?.ok, false);
        assert.equal(placeBlockedOut?.reason, 'protected_zone');

        const digBlockedRun = await realRt.runBehavior('probe_shelter_zone', { op: 'dig', pos: wallPos });
        await waitFor(
          () => realRt.getStatus().recentOutcomes.some((o) => o.runId === digBlockedRun.runId),
          4000,
        );
        const digBlockedOut = realRt.getStatus().recentOutcomes.find((o) => o.runId === digBlockedRun.runId)?.output;
        assert.equal(digBlockedOut?.ok, false);
        assert.equal(digBlockedOut?.reason, 'protected_zone');

        assert.equal(realRt.supervisor.removeProtectedZone(playerZone.id), true);
        assert.equal(realRt.supervisor.protectedZones.findZoneContaining(wallPos), null);

        const digUnlockedRun = await realRt.runBehavior('probe_shelter_zone', { op: 'dig', pos: wallPos });
        await waitFor(
          () => realRt.getStatus().recentOutcomes.some((o) => o.runId === digUnlockedRun.runId),
          4000,
        );
        const digUnlockedOut = realRt.getStatus().recentOutcomes.find((o) => o.runId === digUnlockedRun.runId)?.output;
        assert.equal(digUnlockedOut?.ok, true, `removeZone 后必须立刻解封 dig: ${JSON.stringify(digUnlockedOut)}`);

        const placeUnlockedRun = await realRt.runBehavior('probe_shelter_zone', { op: 'place', pos: wallPos });
        await waitFor(
          () => realRt.getStatus().recentOutcomes.some((o) => o.runId === placeUnlockedRun.runId),
          4000,
        );
        const placeUnlockedOut = realRt.getStatus().recentOutcomes.find((o) => o.runId === placeUnlockedRun.runId)?.output;
        assert.equal(placeUnlockedOut?.ok, true, `removeZone 后必须立刻解封 place: ${JSON.stringify(placeUnlockedOut)}`);
      } finally {
        realBot._disposeTimers();
        await realRt.dispose();
        await realConn.disconnect();
      }
    } finally {
      bot._disposeTimers();
      await rt.dispose();
      await conn.disconnect();
    }
  });

  // ========================================================================
  // 4. 水下 (9.55, 61.21, -3.5) -> (10, 63, -2) 不假到达、不虚增 escapesUsed、vitals 与空间黑名单
  // ========================================================================
  await test('4. 水下 (9.55,61.21,-3.5)->(10,63,-2) 登岸不假到达不虚增 escapesUsed；vitals 与 SpatialBlacklist', async () => {
    const bot = makePhysicsWorldBot({
      username: 'SwimShoreBot',
      x: 9.55,
      y: 61.21,
      z: -3.5,
      oxygenLevel: 14,
      minX: 4,
      maxX: 22,
      minZ: -8,
      maxZ: 12,
    });
    // 构建深水池 (x=6..11, z=-6..-3, y=60..62 为 water, y=63+ 为 air)，以及 (10..13, 62, -2..1) 干地石岸
    for (let x = 6; x <= 14; x += 1) {
      for (let z = -6; z <= -3; z += 1) {
        bot._setBlock(x, 59, z, 'stone');
        bot._setBlock(x, 60, z, 'water');
        bot._setBlock(x, 61, z, 'water');
        bot._setBlock(x, 62, z, 'water');
        bot._setBlock(x, 63, z, 'air');
      }
    }
    for (let x = 8; x <= 14; x += 1) {
      for (let z = -2; z <= 2; z += 1) {
        bot._setBlock(x, 62, z, 'stone');
        bot._setBlock(x, 63, z, 'air');
        bot._setBlock(x, 64, z, 'air');
      }
    }
    // 不可达坐标 (18, 64, 6) 用基岩全围死，测试连续不可达记录 SpatialTargetBlacklist
    for (const [dx, dy, dz] of [
      [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
      [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1],
      [0, 2, 0],
    ]) {
      bot._setBlock(18 + dx, 64 + dy, 6 + dz, 'bedrock');
    }
    bot._setBlock(18, 63, 6, 'stone');
    bot._setBlock(18, 64, 6, 'air');
    bot._setBlock(18, 65, 6, 'air');

    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'SwimShoreBot' },
      async () => bot,
    );
    await conn.connect();
    const store = makeStore('swim-shore');
    const rt = new CharacterRuntime({
      entityId: 'ent_swim',
      username: 'SwimShoreBot',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_swim'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: store,
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 12_000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => Date.now(),
    });

    try {
      await rt.replaceBehavior(
        'probe_water_vitals_and_move',
        `
        export const meta = { name: 'probe_water_vitals_and_move', description: 'swim probe', params: {} };
        export async function run(api) {
          const beforeVitals = await api.sense.vitals();
          const moveRes = await api.actions.moveNear({
            position: { x: 10, y: 63, z: -2 },
            distance: 1.5,
            verticalTolerance: 1.0,
            requireDryLand: true,
            timeoutMs: 9000,
          });
          const afterVitals = await api.sense.vitals();
          return { beforeVitals, moveRes, afterVitals };
        }
        `,
      );
      const mvRun = await rt.runBehavior('probe_water_vitals_and_move');
      assert.equal(mvRun.ok, true);
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === mvRun.runId), 10_000);
      const mvOut = rt.getStatus().recentOutcomes.find((o) => o.runId === mvRun.runId)?.output;
      assert.ok(mvOut);
      assert.equal(mvOut.beforeVitals.inWater, true);
      assert.equal(mvOut.beforeVitals.onDryLand, false);
      assert.equal(mvOut.beforeVitals.oxygenLevel, 14);
      assert.equal(mvOut.moveRes.ok, true, `小脑水陆移动必须成功登岸: ${JSON.stringify(mvOut.moveRes)}`);
      assert.equal(mvOut.moveRes.output.cerebellum, true);
      assert.ok(mvOut.afterVitals.position.y >= 62.9, `必须在 y>=63 干地着陆，当前 y=${mvOut.afterVitals.position.y}`);
      assert.equal(mvOut.afterVitals.inWater, false);
      assert.equal(mvOut.afterVitals.onDryLand, true);

      // 重置回水下 (9.55, 61.21, -3.5) 执行内置 goto_position -> 必须零 escapesUsed 成功登岸
      bot._state.x = 9.55;
      bot._state.y = 61.21;
      bot._state.z = -3.5;
      const gotoRun = await rt.runBehavior('goto_position', {
        position: { x: 10, y: 63, z: -2 },
        distance: 1,
        timeoutMs: 9000,
      });
      assert.equal(gotoRun.ok, true);
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === gotoRun.runId), 10_000);
      const gotoOut = rt.getStatus().recentOutcomes.find((o) => o.runId === gotoRun.runId)?.output;
      assert.equal(gotoOut.ok, true, `goto_position 必须登岸成功: ${JSON.stringify(gotoOut)}`);
      assert.equal(gotoOut.escapesUsed, 0, '水下正常规划登岸不得虚增 escapesUsed');
      assert.ok(bot._state.y >= 62.9);

      // 连续 3 次不可达坐标 -> SpatialTargetBlacklist 生效并在第 4 次快拒
      await rt.replaceBehavior(
        'probe_blacklist_move',
        `
        export const meta = { name: 'probe_blacklist_move', description: 'blacklist unreachable', params: {} };
        export async function run(api) {
          const attempts = [];
          for (let i = 0; i < 4; i += 1) {
            attempts.push(await api.actions.moveNear({
              position: { x: 18, y: 64, z: 6 },
              distance: 0.5,
              timeoutMs: 1200,
            }));
          }
          return { attempts };
        }
        `,
      );
      const blRun = await rt.runBehavior('probe_blacklist_move');
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === blRun.runId), 10_000);
      const blOutcome = rt.getStatus().recentOutcomes.find((o) => o.runId === blRun.runId);
      assert.equal(
        blOutcome?.status,
        'completed',
        `probe_blacklist_move 未完成: ${JSON.stringify(blOutcome)}`,
      );
      const blOut = blOutcome?.output;
      assert.equal(blOut.attempts.length, 4);
      assert.equal(blOut.attempts[3].ok, false);
      assert.equal(blOut.attempts[3].reason, 'target_blacklisted');
    } finally {
      bot._disposeTimers();
      await rt.dispose();
      await conn.disconnect();
    }
  });

  // ========================================================================
  // 5. 落水冰盖封顶抢占：挂起 accompany -> 破 1×1 自然冰洞脱困 -> 恢复 accompany（不触发 20s 3-反射断环）& 急停不自恢复
  // ========================================================================
  await test('5. 落水全冰盖抢占：SuspendableSlot 挂起 accompany、破自然冰洞恢复且不断环；AC-8 急停绝不自恢复', async () => {
    const bot = makePhysicsWorldBot({
      username: 'IceCapBot',
      x: 0.5,
      y: 61.4,
      z: 0.5,
      oxygenLevel: 5,
      items: [{ name: 'iron_pickaxe', count: 1 }],
    });
    // 构造全覆盖冰盖水坑 (x=-9..9, z=-9..9)：y=60..62 water，y=63 自然 ice 顶盖，y=64 air
    for (let x = -9; x <= 9; x += 1) {
      for (let z = -9; z <= 9; z += 1) {
        bot._setBlock(x, 59, z, 'stone');
        bot._setBlock(x, 60, z, 'water');
        bot._setBlock(x, 61, z, 'water');
        bot._setBlock(x, 62, z, 'water');
        bot._setBlock(x, 63, z, 'ice');
        bot._setBlock(x, 64, z, 'air');
      }
    }
    // 给 (0, 63, 0) 外一圈放上保护区以测试仅允许破非保护自然冰盖
    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'IceCapBot' },
      async () => bot,
    );
    await conn.connect();
    const obsEvents = [];
    let wallNow = 50_000;
    const rt = new CharacterRuntime({
      entityId: 'ent_icecap',
      username: 'IceCapBot',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_icecap'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: makeStore('icecap'),
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 10_000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => wallNow,
      onObservation: (ev) => obsEvents.push(ev),
    });

    try {
      // 把 (-2,63,-2) 附近标为保护区，(0,63,0) 留作自然冰盖
      rt.supervisor.registerProtectedZone({
        id: 'protected-ice-side',
        kind: 'custom_build',
        min: { x: -3, y: 63, z: -3 },
        max: { x: -1, y: 64, z: -1 },
      });

      rt.startLoops();
      await rt.replaceBehavior(
        'idle_icecap_probe',
        `export const meta = { name: 'idle_icecap_probe', description: 'idle icecap probe', params: {} };
         export async function run(api) {
           while (!api.aborted) { await api.actions.wait({ ms: 40 }); }
           return { ok: true };
         }`,
      );
      await rt.setIdle('idle_icecap_probe');
      await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_icecap_probe', 3000);

      // 触发溺水 P1 抢占
      await rt.pumpReflexNow();
      assert.ok(
        bot._calls.dig.some((d) => d.name === 'ice' && !(d.x >= -3 && d.x <= -1 && d.z >= -3 && d.z <= -1)),
        '8 格全冰封顶必须敲开 1×1 非保护自然冰洞且不得误拆保护区冰',
      );
      assert.ok(bot._state.y >= 63, `破冰脱困后应跃上冰面 y>=63，实测 y=${bot._state.y}`);

      // idleSlot 必须重新挂起且不得触发 20s 3-反射断环
      const resumed = await waitFor(
        () =>
          rt.getStatus().idleSlot?.name === 'idle_icecap_probe' &&
          rt.getStatus().activeBehavior?.behaviorName === 'idle_icecap_probe',
        4000,
      );
      assert.equal(resumed, true, '脱困结束后 idle_icecap_probe 必须重新挂起');
      assert.equal(
        obsEvents.some((e) => e.meta?.wakeReason === 'reflex-loop-paused'),
        false,
        '单次落水脱困恢复 idleSlot 绝不可误触发 20s 3-反射断环',
      );

      // AC-8 急停必须硬终止并清空仲裁与挂起槽位，unhalt 后绝不自恢复
      await rt.halt('e2e-ac8-stop');
      assert.equal(rt.getStatus().halted, true);
      assert.equal(rt.getStatus().idleSlot.name, null);
      assert.equal(rt.getStatus().activeBehavior, null);
      assert.equal(rt.cerebellum.arbiter.activeLeases().length, 0);
      assert.equal(rt.cerebellum.arbiter.suspendedLeases().length, 0);
      assert.equal(rt.cerebellum.slots.list({ state: 'active' }).length, 0);
      assert.equal(rt.cerebellum.slots.list({ state: 'suspended' }).length, 0);

      rt.unhalt();
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(rt.getStatus().idleSlot.name, null, 'AC-8: unhalt 后绝不可自恢复被急停的 idleSlot');
      assert.equal(rt.getStatus().activeBehavior, null);
    } finally {
      bot._disposeTimers();
      await rt.dispose();
      await conn.disconnect();
    }
  });

  // ========================================================================
  // 6. primaryFailureReason 不被 guard-hold 掩盖 + Watchdog 进食/挖矿暂停 + CombatCoordinator 租约抢占恢复
  // ========================================================================
  await test('6. primaryFailureReason 保留；Watchdog 进食/挖矿暂停；CombatCoordinator 租约抢占与恢复', async () => {
    const bot = makePhysicsWorldBot({
      username: 'ReasonWatchBot',
      x: 0.5,
      y: 61.4,
      z: 0.5,
      oxygenLevel: 4,
      items: [
        { name: 'iron_pickaxe', count: 1 },
        { name: 'stone_sword', count: 1 },
        { name: 'shield', count: 1 },
      ],
    });
    // 全水域与全保护区石顶，强制 surface-water 失败并触发 guard-hold 回退
    for (let x = -9; x <= 9; x += 1) {
      for (let z = -9; z <= 9; z += 1) {
        bot._setBlock(x, 60, z, 'water');
        bot._setBlock(x, 61, z, 'water');
        bot._setBlock(x, 62, z, 'water');
        bot._setBlock(x, 63, z, 'ice');
      }
    }
    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'ReasonWatchBot' },
      async () => bot,
    );
    await conn.connect();
    const obs = [];
    let fakeClock = 10_000;
    const rt = new CharacterRuntime({
      entityId: 'ent_reason_watch',
      username: 'ReasonWatchBot',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_reason_watch'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: makeStore('reason-watch'),
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 8000,
      stuckTimeoutMs: 500,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => fakeClock,
      onObservation: (ev) => obs.push(ev),
    });

    try {
      // 将整个冰盖放入保护区，迫使 surface-water 诚实返回 surface_ceiling_blocked 并触发 guard-hold fallback
      rt.supervisor.registerProtectedZone({
        id: 'full-protected-ice',
        kind: 'custom_build',
        min: { x: -10, y: 63, z: -10 },
        max: { x: 10, y: 64, z: 10 },
      });
      await rt.pumpReflexNow();
      const drownObs = obs.find((e) => e.meta?.reflexChannel === 'on-drowning');
      assert.ok(drownObs, '必须发射 on-drowning 观察');
      assert.equal(drownObs.meta.outcome, 'failure', 'fallback guard-hold 成功时有效结局仍应记 failure');
      assert.equal(drownObs.meta.candidateId, 'surface-water');
      assert.equal(
        drownObs.meta.failureReason,
        'surface_ceiling_blocked',
        'primaryFailureReason 必须在 guard-hold 前捕获且绝不被 fallback 覆写',
      );
      assert.equal(bot._calls.dig.length, 0, '受保护冰盖绝不可被挖掘');

      // 移至干燥草地校验 Watchdog 进食/挖矿暂停与 CombatCoordinator 'combat' 租约抢占恢复
      rt.supervisor.removeProtectedZone('full-protected-ice');
      for (let x = -3; x <= 7; x += 1) {
        for (let z = -3; z <= 5; z += 1) {
          bot._setBlock(x, 63, z, 'grass_block');
          bot._setBlock(x, 64, z, 'air');
          bot._setBlock(x, 65, z, 'air');
        }
      }
      bot._setBlock(3, 64, 0, 'stone');
      bot._setBlock(3, 65, 0, 'stone');
      bot._state.x = 0.5;
      bot._state.y = 64;
      bot._state.z = 0.5;
      bot._state.oxygenLevel = 20;

      // 看门狗在 isEating=true / isBreakingBlock(有进展) 跨过 >2*stuckTimeoutMs 时不误触发
      rt.supervisor.resetWatchdog({ x: 0.5, y: 64, z: 0.5 });
      assert.equal(
        rt.supervisor.evaluateWatchdog({
          activeModeRunning: true,
          suspended: false,
          isEating: true,
          isBreakingBlock: false,
          inHighPriorityEscape: false,
          position: { x: 0.5, y: 64, z: 0.5 },
        }).state,
        'ok',
      );
      fakeClock += 1_200;
      assert.equal(
        rt.supervisor.evaluateWatchdog({
          activeModeRunning: true,
          suspended: false,
          isEating: true,
          isBreakingBlock: false,
          inHighPriorityEscape: false,
          position: { x: 0.5, y: 64, z: 0.5 },
        }).state,
        'ok',
        '进食期间跨越 stuckTimeoutMs 绝不能误判 recover/stuck',
      );
      fakeClock += 400;
      assert.equal(
        rt.supervisor.evaluateWatchdog({
          activeModeRunning: true,
          suspended: false,
          isEating: false,
          isBreakingBlock: true,
          breakProgressDelta: 0.25,
          breakingTargetChanged: true,
          inHighPriorityEscape: false,
          position: { x: 0.5, y: 64, z: 0.5 },
        }).state,
        'ok',
      );
      fakeClock += 800;
      assert.equal(
        rt.supervisor.evaluateWatchdog({
          activeModeRunning: true,
          suspended: false,
          isEating: false,
          isBreakingBlock: true,
          breakProgressDelta: 0.25,
          inHighPriorityEscape: false,
          position: { x: 0.5, y: 64, z: 0.5 },
        }).state,
        'ok',
        '挖矿有 breakProgressDelta 推进时绝不能因零位移误判卡死',
      );

      // 挂载 Idle 并验证僵尸近身袭击通过 CombatCoordinator 'combat' 租约抢占并回空闲重挂 Idle
      await rt.replaceBehavior(
        'idle_combat_probe',
        `export const meta = { name: 'idle_combat_probe', description: 'idle combat probe', params: {} };
         export async function run(api) {
           while (!api.aborted) { await api.actions.wait({ ms: 40 }); }
           return { ok: true };
         }`,
      );
      await rt.setIdle('idle_combat_probe');
      await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_combat_probe', 3000);
      let zHp = 6;
      bot._entities[301] = {
        id: 301,
        name: 'zombie',
        type: 'mob',
        position: { x: 5.5, y: 64, z: 0.5 },
      };
      // 将 onAttack 挂载
      const origAttack = bot.attack.bind(bot);
      bot.attack = async (t) => {
        await origAttack(t);
        if (t?.id === 301) {
          zHp -= 6;
          if (zHp <= 0) delete bot._entities[301];
        }
      };
      fakeClock += 5_000;
      bot.emit('entityHurt', bot.entity, bot._entities[301]);
      const attacked = await waitFor(() => bot._calls.attack.some((a) => a.id === 301), 6000);
      assert.equal(attacked, true, `CombatCoordinator 应绕障追击 >3.2 格敌怪后出击 (pos=${bot._state.x},${bot._state.z})`);
      assert.ok(bot._state.x > 2.0, `追击期间应真实推进逼近敌怪，实测 x=${bot._state.x}`);
      const restored = await waitFor(
        () => !rt.getStatus().combatAssistActive && rt.getStatus().activeBehavior?.behaviorName === 'idle_combat_probe',
        4000,
      );
      assert.equal(restored, true, '自卫协战释放 combat 租约后回空闲必须重挂 Idle Slot');
    } finally {
      bot._disposeTimers();
      await rt.dispose();
      await conn.disconnect();
    }
  });

  // ========================================================================
  // 9. 多实体 Cerebellum 隔离：rtB.dispose() 不降级 rtA + 真实 Cordis mcPlugin 默认接入
  // ========================================================================
  await test('9. 多实体隔离与真实 Cordis mcPlugin：rtB.dispose 不影响 rtA，且插件默认激活 Cerebellum', async () => {
    const botA = makePhysicsWorldBot({ username: 'MultiBotA', x: 0.5, y: 64, z: 0.5 });
    botA._setBlock(2, 64, 0, 'stone');
    botA._setBlock(2, 65, 0, 'stone');
    const botB = makePhysicsWorldBot({ username: 'MultiBotB', x: 0.5, y: 64, z: 0.5 });

    const connA = new McConnection({ host: '127.0.0.1', port: 25565, username: 'MultiBotA' }, async () => botA);
    const connB = new McConnection({ host: '127.0.0.1', port: 25565, username: 'MultiBotB' }, async () => botB);
    await connA.connect();
    await connB.connect();

    const makeRuntime = (entityId, username, conn, sub) =>
      new CharacterRuntime({
        entityId,
        username,
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier(entityId),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: makeStore(sub),
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 8000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 10,
        now: () => Date.now(),
      });

    const rtA = makeRuntime('ent_multi_a', 'MultiBotA', connA, 'multi-a');
    const rtB = makeRuntime('ent_multi_b', 'MultiBotB', connB, 'multi-b');
    try {
      assert.equal(getDefaultCerebellumBackend(), null);
      botB._disposeTimers();
      await rtB.dispose();
      await connB.disconnect();

      // rtB 销毁后 rtA 依然走自己的 #defaultCerebellumBackend 绕石柱到达
      const resRun = await rtA.runBehavior('goto_position', {
        position: { x: 4.5, y: 64, z: 0.5 },
        distance: 0.9,
        timeoutMs: 8000,
      });
      assert.equal(resRun.ok, true);
      await waitFor(() => rtA.getStatus().recentOutcomes.some((o) => o.runId === resRun.runId), 8000);
      const outA = rtA.getStatus().recentOutcomes.find((o) => o.runId === resRun.runId)?.output;
      assert.equal(outA?.ok, true, `rtB.dispose 后 rtA 必须继续正常绕障到达: ${JSON.stringify(outA)}`);
      assert.ok(botA._state.x >= 3.5);
    } finally {
      botA._disposeTimers();
      await rtA.dispose();
      await connA.disconnect();
    }

    // 真实 Cordis mcPlugin 接入默认使用 Cerebellum（不传 cerebellumBackend 覆盖）
    const rootCtx = new Context();
    const cordisBot = makePhysicsWorldBot({ username: 'CordisCere', x: 0.5, y: 64, z: 0.5 });
    cordisBot._setBlock(2, 64, 0, 'stone');
    cordisBot._setBlock(2, 65, 0, 'stone');
    let registeredAdapter = null;
    const entityTools = new Map();
    const fakeScope = (entityId) => {
      const child = rootCtx.isolate('tools').isolate('prompts');
      child.plugin((sctx) => {
        sctx.provide('tools', {
          register: (t) => {
            entityTools.set(t.name, t);
            return () => entityTools.delete(t.name);
          },
          restrict: () => () => {},
          guard: () => () => {},
          listVisible: async () => [...entityTools.values()],
          executeBatch: async () => [],
        });
        sctx.provide('prompts', {
          section: () => () => {},
          context: () => () => {},
        });
      });
      return {
        entityId,
        ctx: child,
        loops: { main: { loopId: `${entityId}:main`, ctx: child, enqueueTrigger: async () => ({ status: 'silent' }) } },
        config: { displayName: 'CordisCere' },
        enqueueTrigger: async () => ({ status: 'silent' }),
        dispose: async () => {},
      };
    };
    rootCtx.provide('kernel', {
      bootId: 'boot-cere',
      dataDir: join(tempRoot, 'cordis-mc'),
      clock: { wallNow: () => Date.now(), monotonicNow: () => Date.now() },
      gate: {
        phase: 'running',
        running: true,
        faultReason: null,
        onPhaseChange: () => () => {},
        assertAdmitting: () => {},
      },
    });
    const scopeC = fakeScope('ent_cordis_cere');
    rootCtx.provide('entities', {
      list: () => [scopeC],
      get: (id) => (id === 'ent_cordis_cere' ? scopeC : undefined),
      onAttach: () => () => {},
      enqueueTrigger: async () => ({ status: 'silent' }),
    });
    rootCtx.provide('tools', {
      register: () => () => {},
      restrict: () => () => {},
      guard: () => () => {},
    });
    rootCtx.provide('prompts', { section: () => () => {}, context: () => () => {} });
    rootCtx.provide('play', {
      registerGame: (ad) => {
        registeredAdapter = ad;
        return () => {};
      },
      isUserAccount: () => false,
      recordSighting: async () => {},
      reportState: () => {},
      clearState: () => {},
    });
    const pluginFiber = rootCtx.plugin(mcPlugin, {
      botFactory: async () => cordisBot,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
    });
    try {
      await waitFor(() => registeredAdapter !== null, 2000);
      assert.ok(registeredAdapter !== null);
      const joinRes = await registeredAdapter.join(scopeC, {
        address: { host: '127.0.0.1', port: 25565 },
        identity: { username: 'CordisCere' },
      });
      assert.equal(joinRes.ok, true, JSON.stringify(joinRes));
      const moveTool = entityTools.get('mc_run_behavior');
      assert.ok(moveTool !== undefined);
      const execStub = {
        entityId: 'ent_cordis_cere',
        loopId: 'ent_cordis_cere:main',
        recordExternalSpeech: () => {},
      };
      const runOut = await moveTool.execute(
        {
          name: 'goto_position',
          params: { position: { x: 4.5, y: 64, z: 0.5 }, distance: 0.9, timeoutMs: 7000 },
        },
        execStub,
      );
      assert.equal(runOut?.ok, true);
      await waitFor(() => cordisBot._state.x >= 3.5, 8000);
      assert.ok(cordisBot._state.x >= 3.5, 'Cordis mcPlugin 默认接管下须走 Cerebellum 绕障到达');
    } finally {
      cordisBot._disposeTimers();
      await registeredAdapter?.disposeAll?.();
      await pluginFiber.dispose();
    }
  });

  // ========================================================================
  // 10. Mode 自然结束/看门狗卡死释放租约 + 黑名单靠拢/换高阶工具解封
  // ========================================================================
  await test('10. Mode 结束/看门狗停下释放 #modeLease 与 #modeSlot；黑名单靠拢或升级工具后自动解封', async () => {
    let fakeClock = 10_000;
    const bot = makePhysicsWorldBot({
      username: 'LeaseUnlockBot',
      x: 0.5,
      y: 64,
      z: 0.5,
      items: [],
    });
    // 不可达石墙内目标 (12, 64, 0) 先供黑名单测试，后移除基岩或靠拢解锁
    for (const [dx, dy, dz] of [
      [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
      [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1], [0, 2, 0],
    ]) {
      bot._setBlock(12 + dx, 64 + dy, dz, 'bedrock');
    }
    const conn = new McConnection({ host: '127.0.0.1', port: 25565, username: 'LeaseUnlockBot' }, async () => bot);
    await conn.connect();
    const rt = new CharacterRuntime({
      entityId: 'ent_lease_unlock',
      username: 'LeaseUnlockBot',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_lease_unlock'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: makeStore('lease-unlock'),
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 6000,
      stuckTimeoutMs: 1500,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => fakeClock,
    });
    try {
      // a) 有限任务自然退出 -> 必须释放 #taskLease 与 #taskSlot
      await rt.replaceBehavior(
        'finite_task_probe',
        `
        export const meta = { name: 'finite_task_probe', description: 'finite task', params: {} };
        export async function run(api) {
          await api.actions.moveNear({ position: { x: 1.5, y: 64, z: 0.5 }, distance: 0.8, timeoutMs: 2000 });
          return { ok: true, status: 'done' };
        }
        `,
      );
      await rt.runBehavior('finite_task_probe');
      await waitFor(() => rt.getStatus().activeBehavior === null, 5000);
      assert.equal(
        rt.cerebellum.arbiter.activeLeases().length,
        0,
        'task 自然结束后必须释放全部 arbiter 租约',
      );
      assert.equal(rt.cerebellum.slots.list().length, 0);

      // a2) stopBehavior 强停 -> 必须彻底释放 #taskLease 与 #taskSlot
      bot._state.x = 0.5;
      bot._state.z = 0.5;
      await rt.replaceBehavior(
        'stall_task',
        `
        export const meta = { name: 'stall_task', description: 'infinite stall', params: {} };
        export async function run(api) {
          while (!api.aborted) { await api.sleep(80); }
          return { ok: true };
        }
        `,
      );
      await rt.runBehavior('stall_task');
      await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'stall_task', 3000);
      assert.equal(rt.cerebellum.arbiter.activeLeases().length, 1);
      await rt.stopBehavior('manual-stop');
      assert.equal(rt.getStatus().activeBehavior, null, 'stopBehavior 后必须停止 activeBehavior');
      assert.equal(rt.cerebellum.arbiter.activeLeases().length, 0, 'stopBehavior 后必须释放 arbiter 租约');
      assert.equal(rt.cerebellum.slots.list().length, 0, 'stopBehavior 后必须注销全部 task slots');

      // b) 多次 moveNear 失败拉黑 (12,64,0)，先在零邻接变更下校验 distImproved 解封，再开墙走到 (12,64,0)
      await rt.replaceBehavior(
        'probe_dist_unlock',
        `
        export const meta = { name: 'probe_dist_unlock', description: 'bl probe', params: {} };
        export async function run(api) {
          const res = [];
          for (let i = 0; i < 4; i += 1) {
            res.push(await api.actions.moveNear({ position: { x: 12, y: 64, z: 0 }, distance: 0.8, timeoutMs: 2500 }));
          }
          return res;
        }
        `,
      );
      const bl1 = await rt.runBehavior('probe_dist_unlock');
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === bl1.runId), 15000);
      const bl1Out = rt.getStatus().recentOutcomes.find((o) => o.runId === bl1.runId)?.output;
      assert.equal(bl1Out[3].reason, 'target_blacklisted');

      const adjHashBefore = computeAdjacentSignature(bot, { x: 12, y: 64, z: 0 });
      bot._state.x = 9.5;
      assert.equal(
        computeAdjacentSignature(bot, { x: 12, y: 64, z: 0 }),
        adjHashBefore,
        '校验 distImproved 时不得提前改动目标 6 邻域',
      );
      assert.equal(
        rt.cerebellum.blacklist.isBlacklisted('overworld', { x: 12, y: 64, z: 0 }, adjHashBefore, {
          currentDistSq: (12.5 - 9.5) ** 2,
          toolTier: 0,
        }),
        false,
        '仅显著靠拢目标（零邻接变化）亦必须自动解除 distImproved 黑名单',
      );

      // 拆掉西侧 (11,64..65,0) 基岩并走到 (12,64,0)
      bot._setBlock(11, 64, 0, 'air');
      bot._setBlock(11, 65, 0, 'air');
      await rt.replaceBehavior(
        'probe_retry_once',
        `
        export const meta = { name: 'probe_retry_once', description: 'retry', params: {} };
        export async function run(api) {
          return await api.actions.moveNear({ position: { x: 12, y: 64, z: 0 }, distance: 0.8, timeoutMs: 2500 });
        }
        `,
      );
      const retryRun = await rt.runBehavior('probe_retry_once');
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === retryRun.runId), 5000);
      const retryOut = rt.getStatus().recentOutcomes.find((o) => o.runId === retryRun.runId)?.output;
      assert.equal(retryOut?.ok, true, `靠拢目标后必须走通到达: ${JSON.stringify(retryOut)}`);

      // c) 空手拉黑 (-6,64,0) 后升级背包为 iron_pickaxe -> toolImproved 自动解封（重试不报 target_blacklisted）
      for (const [dx, dy, dz] of [
        [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
        [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1], [0, 2, 0],
      ]) {
        bot._setBlock(-6 + dx, 64 + dy, dz, 'bedrock');
      }
      bot._state.x = 0.5;
      bot._state.z = 0.5;
      await rt.replaceBehavior(
        'probe_tool_unlock',
        `
        export const meta = { name: 'probe_tool_unlock', description: 'tool bl probe', params: {} };
        export async function run(api, params) {
          if (params?.single === true) {
            return await api.actions.moveNear({ position: { x: -6, y: 64, z: 0 }, distance: 0.8, timeoutMs: 2500 });
          }
          const res = [];
          for (let i = 0; i < 4; i += 1) {
            res.push(await api.actions.moveNear({ position: { x: -6, y: 64, z: 0 }, distance: 0.8, timeoutMs: 2500 }));
          }
          return res;
        }
        `,
      );
      const blTool = await rt.runBehavior('probe_tool_unlock');
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === blTool.runId), 15000);
      const blToolOut = rt.getStatus().recentOutcomes.find((o) => o.runId === blTool.runId)?.output;
      assert.equal(blToolOut[3].reason, 'target_blacklisted');

      bot._items.push({ name: 'iron_pickaxe', count: 1 });
      const retryToolRun = await rt.runBehavior('probe_tool_unlock', { single: true });
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === retryToolRun.runId), 5000);
      const retryToolOut = rt.getStatus().recentOutcomes.find((o) => o.runId === retryToolRun.runId)?.output;
      assert.notEqual(
        retryToolOut?.reason,
        'target_blacklisted',
        `背包新增 iron_pickaxe 后 toolImproved 必须自动解除黑名单: ${JSON.stringify(retryToolOut)}`,
      );

      // c-ext) 非绕过 moveNear：当调用方开启 allowDig=true 或绕路到距离 >=4 格的另一侧时，必须自动解锁此前被拉黑的目标；且 bypassBlacklist=true 不受旧移动黑名单秒拒
      const originPos = { ...bot._state };
      for (const [dx, dy, dz] of [
        [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
        [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1], [0, 2, 0],
      ]) {
        bot._setBlock(-12 + dx, 64 + dy, dz, 'bedrock');
      }
      bot._state.x = -8.5;
      bot._state.z = 0.5;
      await rt.replaceBehavior(
        'probe_unlock_modes',
        `
        export const meta = { name: 'probe_unlock_modes', description: 'unlock modes probe', params: {} };
        export async function run(api, params) {
          if (params?.mode === 'seed') {
            const res = [];
            for (let i = 0; i < 4; i += 1) {
              res.push(await api.actions.moveNear({ position: { x: -12, y: 64, z: 0 }, distance: 0.8, timeoutMs: 2500 }));
            }
            return res;
          }
          if (params?.mode === 'bypass') {
            return await api.actions.moveNear({ position: { x: -12, y: 64, z: 0 }, distance: 0.8, timeoutMs: 2500, bypassBlacklist: true });
          }
          if (params?.mode === 'upgradeDig') {
            return await api.actions.moveNear({ position: { x: -12, y: 64, z: 0 }, distance: 0.8, timeoutMs: 2500, allowDig: true });
          }
          return await api.actions.moveNear({ position: { x: -12, y: 64, z: 0 }, distance: 0.8, timeoutMs: 2500 });
        }
        `,
      );
      const seedBlRun = await rt.runBehavior('probe_unlock_modes', { mode: 'seed' });
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === seedBlRun.runId), 15000);
      const seedBlOut = rt.getStatus().recentOutcomes.find((o) => o.runId === seedBlRun.runId)?.output;
      assert.equal(seedBlOut[3].reason, 'target_blacklisted');

      // 1) bypassBlacklist: true（goto_position/move_direction 用法）不被 target_blacklisted 秒拒
      const bypassRun = await rt.runBehavior('probe_unlock_modes', { mode: 'bypass' });
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === bypassRun.runId), 8000);
      const bypassOut = rt.getStatus().recentOutcomes.find((o) => o.runId === bypassRun.runId)?.output;
      assert.notEqual(bypassOut?.reason, 'target_blacklisted', 'bypassBlacklist=true 不得被移动黑名单秒拒');

      // 2) bypass 不清普通记录后，从同一侧开启 allowDig=true 自动解锁此前拉黑的目标
      const upgRun = await rt.runBehavior('probe_unlock_modes', { mode: 'upgradeDig' });
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === upgRun.runId), 8000);
      const upgOut = rt.getStatus().recentOutcomes.find((o) => o.runId === upgRun.runId)?.output;
      assert.notEqual(upgOut?.reason, 'target_blacklisted', '开启 allowDig=true 提升能力后必须解除旧黑名单并重新寻路');

      // 3) 再次拉黑后绕到坡的另一侧（与上次失败出发点相距 >= 4 格且直线未必更近），同样自动解锁
      const reSeedRun = await rt.runBehavior('probe_unlock_modes', { mode: 'seed' });
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === reSeedRun.runId), 15000);
      bot._state.x = -16.5; // 相对上次出发点 -8.5 已绕过目标移动 8 格到另一侧
      bot._state.z = 0.5;
      const sideRun = await rt.runBehavior('probe_unlock_modes', {});
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === sideRun.runId), 8000);
      const sideOut = rt.getStatus().recentOutcomes.find((o) => o.runId === sideRun.runId)?.output;
      assert.notEqual(sideOut?.reason, 'target_blacklisted', '绕到目标另一侧 (>=4 格位移) 后必须自动解锁重新尝试');
      Object.assign(bot._state, originPos);

      // d) setMode 已进入 #ensureModeSlotAndLease 并注册 mode slot 后并发遭遇 halt()：绝不残留活跃租约/槽位
      let releaseSuspendGate = () => {};
      const suspendGatePromise = new Promise((r) => {
        releaseSuspendGate = r;
      });
      const blockerRes = await rt.cerebellum.arbiter.acquire({
        ownerId: 'test:blocker',
        layer: 'task',
        priority: 40,
        resources: ['movement'],
        preemptive: true,
        onSuspend: async () => {
          await suspendGatePromise;
        },
      });
      assert.equal(blockerRes.granted, true);
      const preemptPromise = rt.cerebellum.arbiter.acquire({
        ownerId: 'test:preemptor',
        layer: 'combat',
        priority: 80,
        resources: ['movement'],
        preemptive: true,
      });
      await new Promise((r) => setTimeout(r, 10));
      const relPreemptor = rt.cerebellum.arbiter.releaseOwner('test:preemptor');
      const taskRacePromise = rt.runBehavior('accompany');
      await new Promise((r) => setTimeout(r, 20));
      await rt.halt('concurrent-task-halt-check');
      releaseSuspendGate();
      const [taskRaceRes, preemptRes] = await Promise.all([
        taskRacePromise,
        preemptPromise,
        relPreemptor,
      ]);
      assert.equal(taskRaceRes.ok, false);
      assert.equal(preemptRes.granted, false);
      assert.equal(rt.cerebellum.arbiter.activeLeases().length, 0);
      assert.equal(rt.cerebellum.slots.list({ state: 'active' }).length, 0);
    } finally {
      bot._disposeTimers();
      await rt.dispose();
      await conn.disconnect();
    }
  });

  await test('11. 算力超时/单次挖掘超时不误拉黑；远距未封坑不对A*每条边全扫bot.blockAt', async () => {
    const bot = makePhysicsWorldBot({ username: 'TimeoutBlBot', x: 0.5, y: 64, z: 0.5 });
    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'TimeoutBlBot' },
      async () => bot,
    );
    await conn.connect();
    let fakeClock11 = 10_000;
    const baseBackend11 = createDefaultCerebellumMovementBackend();
    const timeoutBackend11 = {
      ...baseBackend11,
      createPlanner: (opts) => {
        const inner = baseBackend11.createPlanner(opts);
        return {
          plan: (b, s, g, pOpts) => {
            if (g.kind !== 'escape_water' && Math.floor(g.x) === 8 && Math.floor(g.z) === 0) {
              return {
                status: 'timeout',
                failureReason: 'planner_timeout',
                moves: [],
                exploredNodes: 32,
                durationMs: 200,
                totalCost: Infinity,
              };
            }
            return inner.plan(b, s, g, pOpts);
          },
        };
      },
    };
    const rt = new CharacterRuntime({
      entityId: 'ent_timeout_bl',
      username: 'TimeoutBlBot',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_timeout_bl'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: makeStore('timeout-bl'),
      cerebellumBackend: timeoutBackend11,
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 6000,
      stuckTimeoutMs: 120_000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => fakeClock11,
    });

    try {
      // 11a. moveNear 返回 path_timeout 连续 4 次也不得写入无 TTL 空间黑名单
      await rt.replaceBehavior(
        'probe_timeout_no_bl',
        `
        export const meta = { name: 'probe_timeout_no_bl', description: 'timeout no blacklist', params: {} };
        export async function run(api) {
          const res = [];
          for (let i = 0; i < 4; i += 1) {
            res.push(await api.actions.moveNear({ position: { x: 8, y: 64, z: 0 }, distance: 1, timeoutMs: 500 }));
          }
          return res;
        }
        `,
      );
      const toRun = await rt.runBehavior('probe_timeout_no_bl');
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === toRun.runId), 6000);
      const toOut = rt.getStatus().recentOutcomes.find((o) => o.runId === toRun.runId)?.output;
      assert.equal(toOut?.length, 4);
      assert.equal(toOut[3]?.reason, 'path_timeout', 'path_timeout 不得将坐标写入永久黑名单');
      assert.equal(rt.cerebellum.blacklist.isBlacklisted('overworld', { x: 8, y: 64, z: 0 }), false);

      // 11b. 1 次 dig 失败/超时不得立刻拉黑（恢复为默认连续 >2 次才拉黑）
      bot._setBlock(1, 64, 0, 'cobblestone');
      let digCalls = 0;
      const origDig = bot.dig.bind(bot);
      bot.dig = async (blk) => {
        digCalls += 1;
        if (digCalls === 1) throw new Error('dig timeout hiccup');
        return await origDig(blk);
      };
      await rt.replaceBehavior(
        'probe_dig_once_fail',
        `
        export const meta = { name: 'probe_dig_once_fail', description: 'dig single fail not blacklisted', params: {} };
        export async function run(api) {
          const r1 = await api.actions.dig({ position: { x: 1, y: 64, z: 0 }, autoEquipTool: false });
          const r2 = await api.actions.dig({ position: { x: 1, y: 64, z: 0 }, autoEquipTool: false });
          return { r1, r2 };
        }
        `,
      );
      const digOnceRun = await rt.runBehavior('probe_dig_once_fail');
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === digOnceRun.runId), 6000);
      const digOnceOut = rt.getStatus().recentOutcomes.find((o) => o.runId === digOnceRun.runId)?.output;
      assert.equal(digOnceOut?.r1?.ok, false);
      assert.equal(digOnceOut?.r2?.ok, true, `第 1 次失败后第 2 次必须仍可挖成功，实际: ${JSON.stringify(digOnceOut?.r2)}`);
      bot.dig = origDig;

      // 11c. 触发 4 格坠落受伤记录 pitHazard 后，在远处寻路 (0..3,64,0) 不得对每条 A* 边都扫远距坑洞 bot.blockAt
      bot._setBlock(20, 67, 20, 'stone');
      bot._state.x = 20.5;
      bot._state.y = 68;
      bot._state.z = 20.5;
      await rt.pollPerceptionNow();
      fakeClock11 += 200;
      bot._setBlock(20, 67, 20, 'air');
      bot._state.y = 64;
      bot.emit('entityHurt', bot.entity);
      await waitFor(() => true, 30);

      bot._state.x = 0.5;
      bot._state.y = 64;
      bot._state.z = 0.5;
      let farPitReads = 0;
      const origBlockAt = bot.blockAt.bind(bot);
      bot.blockAt = (vec) => {
        if (Math.floor(vec.x) === 20 && Math.floor(vec.z) === 20) {
          farPitReads += 1;
        }
        return origBlockAt(vec);
      };
      await rt.replaceBehavior(
        'probe_far_pit_perf',
        `
        export const meta = { name: 'probe_far_pit_perf', description: 'far pit reads check', params: {} };
        export async function run(api) {
          return await api.actions.moveNear({ position: { x: 4.5, y: 64, z: 0.5 }, distance: 0.8, timeoutMs: 3000 });
        }
        `,
      );
      const perfRun = await rt.runBehavior('probe_far_pit_perf');
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === perfRun.runId), 6000);
      assert.equal(rt.getStatus().recentOutcomes.find((o) => o.runId === perfRun.runId)?.output?.ok, true);
      assert.ok(farPitReads <= 4, `远距 A* 寻路不得对每条边重读远方坑洞方块，实测 farPitReads=${farPitReads}`);
      bot.blockAt = origBlockAt;
    } finally {
      bot._disposeTimers();
      await rt.dispose();
      await conn.disconnect();
    }
  });

  await test('12. Round-1 回归：sense.vitals 真实导出 onGround/oxygenLevel；on-creeper-fuse 回退 guard-hold 全覆盖', async () => {
    const bot = makePhysicsWorldBot({
      username: 'VitalsCreeperBot',
      x: 0.5,
      y: 64,
      z: 0.5,
      oxygenLevel: 6,
      disablePhysics: true,
      items: [
        { name: 'iron_pickaxe', count: 1 },
        { name: 'shield', count: 1 },
      ],
    });
    const guardActivations = [];
    let guardDeactivations = 0;
    bot.activateItem = (offHand) => {
      guardActivations.push(offHand === true);
    };
    bot.deactivateItem = () => {
      guardDeactivations += 1;
    };
    await bot.equip('shield', 'off-hand');

    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'VitalsCreeperBot' },
      async () => bot,
    );
    await conn.connect();
    const obs = [];
    let fakeClock12 = 10_000;
    const rt = new CharacterRuntime({
      entityId: 'ent_vitals_creeper',
      username: 'VitalsCreeperBot',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_vitals_creeper'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: makeStore('vitals-creeper'),
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 6000,
      stuckTimeoutMs: 120_000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => fakeClock12,
      onObservation: (ev) => obs.push(ev),
    });

    try {
      // 12a. 浅水踩地(y=64 water, y=63 grass_block) 与 深水浮游(y=64 water, y=63 water) 的 real sense.vitals()
      bot._setBlock(0, 64, 0, 'water');
      await rt.replaceBehavior(
        'probe_real_vitals',
        `
        export const meta = { name: 'probe_real_vitals', description: 'read real vitals', params: {} };
        export async function run(api) {
          return await api.sense.vitals();
        }
        `,
      );
      const shallowRun = await rt.runBehavior('probe_real_vitals');
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === shallowRun.runId), 4000);
      const shallowVitals = rt.getStatus().recentOutcomes.find((o) => o.runId === shallowRun.runId)?.output;
      assert.equal(shallowVitals?.inWater, true);
      assert.equal(shallowVitals?.onGround, true, `浅水踩地 real sense.vitals() 必须返回 onGround=true: ${JSON.stringify(shallowVitals)}`);
      assert.equal(shallowVitals?.oxygenLevel, 6, `real sense.vitals() 必须返回 oxygenLevel=6: ${JSON.stringify(shallowVitals)}`);

      bot._setBlock(0, 63, 0, 'water');
      const deepRun = await rt.runBehavior('probe_real_vitals');
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === deepRun.runId), 4000);
      const deepVitals = rt.getStatus().recentOutcomes.find((o) => o.runId === deepRun.runId)?.output;
      assert.equal(deepVitals?.inWater, true);
      assert.equal(deepVitals?.onGround, false, `深水悬空 real sense.vitals() 必须返回 onGround=false: ${JSON.stringify(deepVitals)}`);

      // 恢复干燥地面，验证 on-creeper-fuse 在退步被拒与退步执行失败两种情况下均触发 guard-hold
      bot._setBlock(0, 64, 0, 'air');
      bot._setBlock(0, 63, 0, 'grass_block');
      bot._state.oxygenLevel = 20;

      // Case A: 四面墙+背后悬崖导致 flee-creeper 与 retreat-step 均不可行 -> guard-hold
      bot._setBlock(-1, 64, 0, 'stone');
      bot._setBlock(-1, 65, 0, 'stone');
      bot._setBlock(0, 64, 1, 'stone');
      bot._setBlock(0, 65, 1, 'stone');
      bot._setBlock(0, 64, -1, 'stone');
      bot._setBlock(0, 65, -1, 'stone');
      bot._setBlock(1, 63, 0, 'air');
      bot._setBlock(1, 62, 0, 'air');
      bot._setBlock(2, 63, 0, 'air');
      bot._setBlock(2, 62, 0, 'air');
      bot.entities[301] = {
        id: 301,
        name: 'creeper',
        type: 'mob',
        position: { x: -1.5, y: 64, z: 0.5 },
        metadata: { 16: 1 },
      };
      await rt.pumpReflexNow();
      assert.ok(guardActivations.length >= 1, '退步安全预检未通过时必须由 guard-hold 举盾防御');

      // Case B: 背后改为平坦安全地板（retreat-step 预检通过但因 disablePhysics 无法位移而失败）-> 仍需补位 guard-hold
      const actsAfterA = guardActivations.length;
      bot._setBlock(-1, 64, 0, 'air');
      bot._setBlock(-1, 65, 0, 'air');
      bot._setBlock(0, 64, 1, 'air');
      bot._setBlock(0, 65, 1, 'air');
      bot._setBlock(0, 64, -1, 'air');
      bot._setBlock(0, 65, -1, 'air');
      bot._setBlock(1, 63, 0, 'grass_block');
      bot._setBlock(1, 62, 0, 'dirt');
      bot._setBlock(2, 63, 0, 'grass_block');
      bot._setBlock(2, 62, 0, 'dirt');
      fakeClock12 += 3000;
      await rt.pumpReflexNow();
      assert.ok(
        guardActivations.length > actsAfterA && guardDeactivations >= 2,
        `retreat-step 执行失败后仍必须二次回退到 guard-hold: before=${actsAfterA}, after=${guardActivations.length}`,
      );
      assert.ok(
        obs.some((e) => e.meta?.reflexChannel === 'on-creeper-fuse'),
        '应记录 on-creeper-fuse 反射观察',
      );
    } finally {
      bot._disposeTimers();
      await rt.dispose();
      await conn.disconnect();
    }
  });

  await test('13. 反射 movement vs hands 解耦：on-damaged retreat-step 仅占 movement 且不打断手部进食，回退 guard-hold 与 escape 升级占 hands 并调用 deactivateItem', async () => {
    const bot = makePhysicsWorldBot({
      username: 'ReflexHandsDecoupleBot',
      x: 0.5,
      y: 64,
      z: 0.5,
      items: [
        { name: 'cooked_beef', count: 2 },
        { name: 'shield', count: 1 },
      ],
    });
    let guardActivations = 0;
    let deactivateCalls = 0;
    bot.activateItem = (offHand) => {
      if (offHand === true) guardActivations += 1;
    };
    bot.deactivateItem = () => {
      deactivateCalls += 1;
    };
    await bot.equip('shield', 'off-hand');

    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'ReflexHandsDecoupleBot' },
      async () => bot,
    );
    await conn.connect();
    let fakeClock13 = 10_000;
    const obs13 = [];
    const rt = new CharacterRuntime({
      entityId: 'ent_reflex_hands_decouple',
      username: 'ReflexHandsDecoupleBot',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_reflex_hands_decouple'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: makeStore('reflex-hands-decouple'),
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 6000,
      stuckTimeoutMs: 120_000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => fakeClock13,
      onObservation: (ev) => obs13.push(ev),
    });

    const acquireLog = [];
    const origAcquire = rt.cerebellum.arbiter.acquire.bind(rt.cerebellum.arbiter);
    rt.cerebellum.arbiter.acquire = async (req) => {
      acquireLog.push({
        ownerId: req.ownerId,
        layer: req.layer,
        resources: [...req.resources],
      });
      return await origAcquire(req);
    };

    try {
      // Case A: 持有仅 hands 的租约模拟在途吃东西，触发 on-damaged retreat-step（平坦退步可行）
      let handsSuspended = 0;
      const handsLeaseRes = await origAcquire({
        ownerId: 'combat:eating-active',
        layer: 'combat',
        priority: 10,
        resources: ['hands'],
        preemptive: false,
        reason: 'active_eat',
        onSuspend: () => {
          handsSuspended += 1;
        },
      });
      assert.equal(handsLeaseRes.granted, true);

      const zombie = {
        id: 501,
        name: 'zombie',
        type: 'mob',
        position: { x: -2.0, y: 64, z: 0.5 },
      };
      bot.entities[501] = zombie;
      bot._state.health = 18;
      bot.emit('entityHurt', bot.entity, zombie);
      const sawDamagedA = await waitFor(
        () => obs13.some((e) => e.meta?.reflexChannel === 'on-damaged'),
        2000,
      );
      assert.equal(sawDamagedA, true, 'Case A 必须触发 on-damaged 反射');

      const damagedAcquiresA = acquireLog.filter((a) => a.ownerId.startsWith('reflex:on-damaged:'));
      assert.equal(damagedAcquiresA.length, 1);
      assert.deepEqual(damagedAcquiresA[0].resources, ['movement'], 'retreat-step 只能申请 [movement] 租约');
      assert.equal(handsSuspended, 0, 'retreat-step 不得抢占或挂起在途 hands 租约');
      assert.equal(handsLeaseRes.lease.isActive(), true, 'retreat-step 期间 hands 租约应保持活跃');
      assert.equal(deactivateCalls, 0, '未持有 hands 的 retreat-step 严禁调用 deactivateItem');

      // Case B: 封死四周并置于半悬崖/不可退步地形，迫使 on-damaged 从 retreat-step 回退至 guard-hold
      bot._setBlock(0, 64, 0, 'air');
      bot._state.x = 0.5;
      bot._state.y = 64;
      bot._state.z = 0.5;
      for (const [bx, bz] of [[1, 0], [2, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        bot._setBlock(bx, 64, bz, 'stone');
        bot._setBlock(bx, 65, bz, 'stone');
      }
      const obsBeforeB = obs13.length;
      const acqBeforeB = acquireLog.length;
      fakeClock13 += 9_000;
      bot._state.health = 16;
      bot.emit('entityHurt', bot.entity, zombie);
      const sawDamagedB = await waitFor(
        () => obs13.slice(obsBeforeB).some((e) => e.meta?.reflexChannel === 'on-damaged'),
        2000,
      );
      assert.equal(sawDamagedB, true, 'Case B 必须触发 on-damaged 反射');
      const acqB = acquireLog.slice(acqBeforeB);
      assert.ok(
        acqB.some((a) => a.ownerId.startsWith('reflex:on-damaged:') && a.resources.includes('hands')),
        `回退 guard-hold 必须升级申请 hands 租约: ${JSON.stringify(acqB)}`,
      );
      assert.ok(handsSuspended >= 1, '升级申请 hands 必须挂起原有 hands 租约');
      assert.ok(deactivateCalls >= 1, '升级申请 hands 后执行 guard-hold 前必须调用 deactivateItem');
      assert.ok(guardActivations >= 1, '回退 guard-hold 必须举盾防御');

      // Case C: 致命逃生通道（on-creeper-fuse）必须直接申请 ['movement', 'hands'] 并调用 deactivateItem
      const deactBeforeC = deactivateCalls;
      const acqBeforeC = acquireLog.length;
      delete bot.entities[501];
      bot.entities[502] = {
        id: 502,
        name: 'creeper',
        type: 'mob',
        position: { x: -1.5, y: 64, z: 0.5 },
        metadata: { 16: 1 },
      };
      fakeClock13 += 9_000;
      await rt.pumpReflexNow();
      const acqC = acquireLog.slice(acqBeforeC);
      const creeperAcq = acqC.find((a) => a.ownerId.startsWith('escape:on-creeper-fuse:'));
      assert.ok(creeperAcq !== undefined, `应触发 escape:on-creeper-fuse 租约申请: ${JSON.stringify(acqC)}`);
      assert.deepEqual(creeperAcq.resources, ['movement', 'hands'], 'lethal escape 通道必须申请 [movement, hands]');
      assert.ok(deactivateCalls > deactBeforeC, 'lethal escape 通道必须调用 deactivateItem');
    } finally {
      bot._disposeTimers();
      await rt.dispose();
      await conn.disconnect();
    }
  });
} finally {
  registerDefaultCerebellumBackend(null);
  rmSync(tempRoot, { recursive: true, force: true });
}

console.log('');
console.log(`=== Cerebellum Runtime E2E 总结：${passed} / ${total} 通过，失败 ${failures.length} ===`);
if (failures.length > 0) {
  process.exit(1);
}
