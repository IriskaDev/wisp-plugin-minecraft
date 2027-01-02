/**
 * Cerebellum v2 Layer 4 · 自研运动执行器与冰面刹车离线测试（含真实 `prismarine-physics` 物理仿真）：
 *   1. `computeIceBrakeState`：普通 0.6(1x) / 冰 0.98(20x) / 蓝冰 0.989(36.36x)、离地不误判停稳、静止起步不误刹；
 *   2. 真实物理 ①：湖底 y=58（含水草 & y=60.20 冰底贴顶横游）经 1×1 冰洞登 y=63 冰面且带贴角外冲初速不卡死/不过冲；
 *   3. 真实物理 ②：普通冰 0.98 与蓝冰 0.989 悬崖末节点刹车停稳不滑落悬崖（含静止后追加 20 ticks 验证）；
 *   4. 真实物理 ③：受控开门（已开幂等跳过）/ 挖掘 / 潜行搭桥 / 原地跳垫脚 `pillar`；
 *   5. 控制与状态机 ④：AbortSignal 急停 / `checkAlive` 失效 / `recovering` 中断瞬间清零全部 7 键、`canPause` 暂停计时；
 *   6. 重算与边界 ⑤：动态新障碍触发 `replan` 绕行、`maxReplans` 耗尽诚实返 `blocked`/`stuck`+`blockedAt`、
 *      无 `entity.velocity` 极简替身差分测速、离散 `playerFeet` 半砖/降落 `<0.094`/水中免落稳与非放置步前瞻跳步。
 */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const rootDir = fileURLToPath(new URL('..', import.meta.url));
const distDir = join(rootDir, 'dist');
const importDist = (rel) => import(pathToFileURL(join(distDir, rel)).href);

const {
  MovementExecutor,
  computeIceBrakeState,
} = await importDist('cerebellum/executor/index.js');
const { AStarPlanner } = await importDist('cerebellum/planner/index.js');
const { normalizeStartBlockPos } = await importDist('cerebellum/planner/moves.js');
const { VirtualWorldReader } = await importDist('cerebellum/planner/virtual-world.js');
const { DigSafetyEvaluator, ProtectedZoneRegistry } = await importDist('cerebellum/safety/index.js');
const { buildDefaultExecutorActions, navigateTo } = await importDist('primitives/movement.js');
const { clearControlsPreservingLadderHold } = await importDist('primitives/world.js');
const { createDefaultCerebellumMovementBackend, installScaffoldingPhysicsPatch } = await importDist('index.js');

const minecraftData = require('minecraft-data');
const prismarineBlock = require('prismarine-block');
const prismarinePhysics = require('prismarine-physics');
const { Vec3 } = require('vec3');

const md121 = minecraftData('1.21.1');
const Block121 = prismarineBlock(md121);
const { Physics, PlayerState } = prismarinePhysics;

const ALL_CONTROLS = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'];

let totalChecks = 0;
let failedChecks = 0;

async function test(name, fn) {
  totalChecks += 1;
  const t0 = Date.now();
  try {
    await fn();
    console.log(`  PASS ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    failedChecks += 1;
    console.error(`  FAIL ${name} (${Date.now() - t0}ms): ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

function keyOf(x, y, z) {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
}

function makeBlock121(name, pos, props = {}) {
  const def = md121.blocksByName[name];
  assert.ok(def, `unknown block ${name}`);
  let blk = null;
  if (Object.keys(props).length === 0) {
    blk = Block121.fromStateId(def.minStateId, 0);
  } else {
    for (let sid = def.minStateId; sid <= def.maxStateId; sid += 1) {
      const cand = Block121.fromStateId(sid, 0);
      const bProps = cand.getProperties();
      const ok = Object.entries(props).every(([k, v]) => String(bProps[k]) === String(v));
      if (ok) {
        blk = cand;
        break;
      }
    }
    assert.ok(blk !== null, `no matching state for ${name} ${JSON.stringify(props)}`);
  }
  blk.position = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
  return blk;
}

/**
 * 构建由真实 `prismarine-physics` 驱动的离线物理仿真 Bot。
 * 每次 `waitForTicks(n)` 推进 `n` 帧真实 Minecraft 物理碰撞、摩擦与水体浮力仿真。
 */
function createPhysicsBot({ position, velocity = new Vec3(0, 0, 0), yaw = 0, blockResolver }) {
  const dynamicBlocks = new Map();
  const world = {
    getBlock(pos) {
      const x = Math.floor(pos.x);
      const y = Math.floor(pos.y);
      const z = Math.floor(pos.z);
      const k = keyOf(x, y, z);
      if (dynamicBlocks.has(k)) {
        return dynamicBlocks.get(k);
      }
      return blockResolver(x, y, z);
    },
  };

  const physics = Physics(md121, world);
  const controlState = {
    forward: false,
    back: false,
    left: false,
    right: false,
    jump: false,
    sprint: false,
    sneak: false,
  };
  let clearControlCalls = 0;

  const bot = {
    version: '1.21.1',
    registry: md121,
    physics,
    entity: {
      position: new Vec3(position.x, position.y, position.z),
      velocity: new Vec3(velocity.x, velocity.y, velocity.z),
      onGround: false,
      isInWater: false,
      isInLava: false,
      isInWeb: false,
      isCollidedHorizontally: false,
      isCollidedVertically: false,
      elytraFlying: false,
      attributes: {},
      yaw,
      pitch: 0,
      effects: {},
    },
    jumpTicks: 0,
    jumpQueued: false,
    fireworkRocketDuration: 0,
    inventory: { slots: [], items: () => [] },
    heldItem: null,
    controlState,
    get clearControlCalls() {
      return clearControlCalls;
    },
    setBlock(pos, name, props = {}) {
      dynamicBlocks.set(keyOf(pos.x, pos.y, pos.z), makeBlock121(name, pos, props));
    },
    blockAt(pos) {
      return world.getBlock(pos);
    },
    setControlState(ctrl, val) {
      if (ctrl in controlState) {
        controlState[ctrl] = Boolean(val);
      }
    },
    clearControlStates() {
      clearControlCalls += 1;
      for (const k of ALL_CONTROLS) {
        controlState[k] = false;
      }
    },
    async look(newYaw, newPitch) {
      bot.entity.yaw = newYaw;
      bot.entity.pitch = newPitch;
    },
    stepTicks(n = 1) {
      for (let i = 0; i < n; i += 1) {
        const st = new PlayerState(bot, { ...controlState });
        bot.physics.simulatePlayer(st, world);
        st.apply(bot);
      }
    },
    async waitForTicks(n = 1) {
      bot.stepTicks(n);
    },
  };

  // 初始化首拍碰撞状态（例如着地 / 水体标记）
  bot.stepTicks(1);
  bot.entity.position = new Vec3(position.x, position.y, position.z);
  bot.entity.velocity = new Vec3(velocity.x, velocity.y, velocity.z);

  return bot;
}

function makeMove(overrides) {
  const from = overrides.from;
  const to = overrides.to;
  return {
    kind: overrides.kind ?? 'traverse',
    from,
    to,
    waypoint: overrides.waypoint ?? { x: to.x + 0.5, y: to.y, z: to.z + 0.5 },
    cost: overrides.cost ?? 6,
    inWater: overrides.inWater ?? false,
    blockOps: overrides.blockOps ?? [],
    allowOvershoot: overrides.allowOvershoot ?? true,
    ...(overrides.doorCenter !== undefined ? { doorCenter: overrides.doorCenter } : {}),
  };
}

function defaultActions(overrides = {}) {
  return {
    digBlock: overrides.digBlock ?? (async () => ({ ok: true })),
    placeBlock: overrides.placeBlock ?? (async () => ({ ok: true })),
    openDoor: overrides.openDoor ?? (async () => ({ ok: true })),
    checkAlive: overrides.checkAlive ?? (() => ({ ok: true })),
    ...(overrides.canPause !== undefined ? { canPause: overrides.canPause } : {}),
  };
}

console.log('=== Cerebellum Layer 4 运动执行器与冰面刹车测试 ===');

await test('1. computeIceBrakeState：普通 0.6(1x) / 冰 0.98(20x) / 蓝冰 0.989(36.36x) 滑行预测与刹停边界', () => {
  const makeFloorBot = (floorName) => ({
    entity: { position: { x: 5.5, y: 64, z: 0.5 }, onGround: true, isInWater: false },
    blockAt(pos) {
      if (Math.floor(pos.y) === 63) return makeBlock121(floorName, pos);
      return makeBlock121('air', pos);
    },
  });

  // 普通石块 μ=0.6 -> scale = 1.0
  const stoneFast = computeIceBrakeState({
    bot: makeFloorBot('stone'),
    pos: { x: 5.55, y: 64, z: 0.5 },
    vel: { x: 0.12, y: 0, z: 0 },
    target: { x: 5, y: 64, z: 0 },
    onGround: true,
    inWater: false,
  });
  assert.equal(stoneFast.friction, 0.6);
  assert.ok(Math.abs(stoneFast.scale - 1.0) < 1e-6);
  assert.equal(stoneFast.isHighSlip, false);
  assert.equal(stoneFast.shouldBrake, false);
  assert.ok(Math.abs(stoneFast.predictedOffsetX - 0.17) < 1e-6);
  assert.equal(stoneFast.withinStopWindow, true);

  // 普通冰 μ=0.98 -> scale = 20.0，高速滑行触发刹车
  const iceBot = makeFloorBot('ice');
  const iceSlide = computeIceBrakeState({
    bot: iceBot,
    pos: { x: 5.55, y: 64, z: 0.5 },
    vel: { x: 0.08, y: 0, z: 0 },
    target: { x: 5, y: 64, z: 0 },
    onGround: true,
    inWater: false,
  });
  assert.equal(iceSlide.friction, 0.98);
  assert.ok(Math.abs(iceSlide.scale - 20.0) < 1e-6);
  assert.equal(iceSlide.isHighSlip, true);
  assert.ok(Math.abs(iceSlide.predictedOffsetX - (0.05 + 0.08 * 20)) < 1e-6);
  assert.equal(iceSlide.withinStopWindow, false);
  assert.equal(iceSlide.shouldBrake, true);
  assert.equal(iceSlide.releaseForward, true);
  assert.equal(iceSlide.holdSneak, true);
  assert.equal(iceSlide.reverseBrake, true);
  assert.equal(iceSlide.desiredThrustX, -1);

  // 蓝冰 μ=0.989 -> scale = 36.3636...
  const blueBot = makeFloorBot('blue_ice');
  const blueSlide = computeIceBrakeState({
    bot: blueBot,
    pos: { x: 5.55, y: 64, z: 0.5 },
    vel: { x: 0.02, y: 0, z: 0 },
    target: { x: 5, y: 64, z: 0 },
    onGround: true,
    inWater: false,
  });
  assert.equal(blueSlide.friction, 0.989);
  assert.ok(Math.abs(blueSlide.scale - 0.4 / 0.011) < 1e-6);
  assert.equal(blueSlide.withinStopWindow, false);
  assert.equal(blueSlide.shouldBrake, true);
  assert.equal(blueSlide.releaseForward, true);
  assert.equal(blueSlide.holdSneak, true);

  // 蓝冰静止进窗但离地（onGround=false, inWater=false）-> 不放行完成
  const blueAir = computeIceBrakeState({
    bot: blueBot,
    pos: { x: 5.52, y: 64.2, z: 0.5 },
    vel: { x: 0.001, y: -0.08, z: 0 },
    target: { x: 5, y: 64, z: 0 },
    onGround: false,
    inWater: false,
  });
  assert.equal(blueAir.withinStopWindow, false);

  // 蓝冰进窗且速度微弱 + 着地 -> withinStopWindow = true
  const blueSettled = computeIceBrakeState({
    bot: blueBot,
    pos: { x: 5.52, y: 64, z: 0.48 },
    vel: { x: 0.002, y: 0, z: -0.001 },
    target: { x: 5, y: 64, z: 0 },
    onGround: true,
    inWater: false,
  });
  assert.equal(blueSettled.withinStopWindow, true);
  assert.equal(blueSettled.shouldBrake, false);

  // 静止起步在目标前 0.5 格：不得误触发倒车刹车
  const startFromRest = computeIceBrakeState({
    bot: blueBot,
    pos: { x: 5.0, y: 64, z: 0.5 },
    vel: { x: 0, y: 0, z: 0 },
    target: { x: 5, y: 64, z: 0 },
    onGround: true,
    inWater: false,
  });
  assert.equal(startFromRest.withinStopWindow, false);
  assert.equal(startFromRest.shouldBrake, false);
  assert.equal(startFromRest.releaseForward, false);
  assert.equal(startFromRest.desiredThrustX, 1);
});

await test('2. 真实物理 ①a：湖底 y=58 经 1×1 冰洞登 y=63 冰面（带贴角外冲初速）不卡洞沿、不过冲', async () => {
  // 湖底 stone y<=57，水 y=58..61（带 seagrass/kelp_plant），y=62 为冰盖（仅 (2,62,0) 为 1×1 水洞），(3,62,0) 冰面后方 (4,62,0) 留悬崖空气以验不过冲
  const bot = createPhysicsBot({
    position: { x: 2.42, y: 58.0, z: 0.42 },
    velocity: { x: 0.18, y: 0, z: 0.18 },
    blockResolver: (x, y, z) => {
      if (y <= 57) return makeBlock121('stone', { x, y, z });
      if (y === 58 && x === 2 && z === 0) return makeBlock121('seagrass', { x, y, z });
      if (y >= 58 && y <= 61) return makeBlock121('water', { x, y, z });
      if (y === 62) {
        if (x === 2 && z === 0) return makeBlock121('water', { x, y, z });
        if (x <= 3 && x >= 0 && z >= -2 && z <= 2) return makeBlock121('ice', { x, y, z });
        return makeBlock121('air', { x, y, z });
      }
      return makeBlock121('air', { x, y, z });
    },
  });

  const executor = new MovementExecutor({ sliceMs: 20, graceTicks: 60 });
  const plan = {
    status: 'success',
    totalCost: 48,
    nodesVisited: 12,
    elapsedMs: 1,
    moves: [
      makeMove({
        kind: 'water_pillar_up',
        from: { x: 2, y: 58, z: 0 },
        to: { x: 2, y: 62, z: 0 },
        waypoint: { x: 2.5, y: 62, z: 0.5 },
        cost: 35,
        inWater: true,
      }),
      makeMove({
        kind: 'water_exit_ascend',
        from: { x: 2, y: 62, z: 0 },
        to: { x: 3, y: 63, z: 0 },
        waypoint: { x: 3.5, y: 63, z: 0.5 },
        cost: 12,
        inWater: true,
        allowOvershoot: false,
      }),
    ],
  };

  const report = await executor.execute(
    bot,
    plan,
    { kind: 'near', x: 3.5, y: 63, z: 0.5, tolerance: 0.8, verticalTolerance: 1, requireDryLand: true },
    defaultActions(),
    { timeoutMs: 8000 },
  );

  assert.equal(report.outcome, 'success', `expected success, got ${report.outcome}: ${report.reason}`);
  assert.equal(report.completedMoves, 2);
  assert.ok(bot.entity.position.y >= 62.95 && bot.entity.position.y <= 63.2, `y=${bot.entity.position.y}`);
  assert.ok(Math.abs(bot.entity.position.x - 3.5) < 0.2, `x=${bot.entity.position.x} 应停稳在 (3,63,0)`);
  assert.ok(Math.abs(bot.entity.position.z - 0.5) < 0.2, `z=${bot.entity.position.z} 应停稳在 (3,63,0)`);

  // 停步后再仿真 15 ticks，确认不会滑落 (4,62,0) 悬崖
  bot.stepTicks(15);
  assert.ok(bot.entity.position.y >= 62.95, `停稳后不得滑落悬崖，当前 y=${bot.entity.position.y}`);
});

await test('3. 真实物理 ①b：冰底 y=60.20 贴顶横游至 1×1 冰洞不顶死并登顶 y=63', async () => {
  const bot = createPhysicsBot({
    position: { x: 0.5, y: 60.2, z: 0.5 },
    velocity: { x: 0, y: 0, z: 0 },
    yaw: -Math.PI / 2,
    blockResolver: (x, y, z) => {
      if (y <= 57) return makeBlock121('stone', { x, y, z });
      if (y >= 58 && y <= 61) return makeBlock121('water', { x, y, z });
      if (y === 62) {
        if (x === 2 && z === 0) return makeBlock121('water', { x, y, z });
        if (x >= -1 && x <= 4 && z >= -2 && z <= 2) return makeBlock121('ice', { x, y, z });
      }
      return makeBlock121('air', { x, y, z });
    },
  });

  const executor = new MovementExecutor({ sliceMs: 20, graceTicks: 60 });
  const plan = {
    status: 'success',
    totalCost: 60,
    nodesVisited: 16,
    elapsedMs: 1,
    moves: [
      makeMove({ kind: 'traverse', from: { x: 0, y: 60, z: 0 }, to: { x: 1, y: 60, z: 0 }, cost: 10, inWater: true }),
      makeMove({ kind: 'traverse', from: { x: 1, y: 60, z: 0 }, to: { x: 2, y: 60, z: 0 }, cost: 10, inWater: true }),
      makeMove({
        kind: 'water_pillar_up',
        from: { x: 2, y: 60, z: 0 },
        to: { x: 2, y: 62, z: 0 },
        waypoint: { x: 2.5, y: 62, z: 0.5 },
        cost: 20,
        inWater: true,
      }),
      makeMove({
        kind: 'water_exit_ascend',
        from: { x: 2, y: 62, z: 0 },
        to: { x: 3, y: 63, z: 0 },
        waypoint: { x: 3.5, y: 63, z: 0.5 },
        cost: 12,
        inWater: true,
        allowOvershoot: false,
      }),
    ],
  };

  const report = await executor.execute(
    bot,
    plan,
    { kind: 'escape_water' },
    defaultActions(),
    { timeoutMs: 8000 },
  );

  assert.equal(report.outcome, 'success', `expected success, got ${report.outcome}: ${report.reason}`);
  assert.ok(bot.entity.position.y >= 62.95, `应成功登上 y=63 冰面，实际 y=${bot.entity.position.y}`);
  assert.equal(bot.entity.onGround, true);
});

await test('4. 真实物理 ②：普通冰 0.98 与蓝冰 0.989 末节点刹车停稳不滑落悬崖', async () => {
  for (const iceName of ['ice', 'blue_ice']) {
    const bot = createPhysicsBot({
      position: { x: 0.5, y: 64.0, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: -Math.PI / 2,
      blockResolver: (x, y, z) => {
        if (y === 63 && x >= 0 && x <= 5 && z >= -1 && z <= 1) {
          return makeBlock121(iceName, { x, y, z });
        }
        return makeBlock121('air', { x, y, z });
      },
    });
    // 确保起跑前 onGround=true
    bot.stepTicks(2);

    const executor = new MovementExecutor({ sliceMs: 20, graceTicks: 60 });
    const moves = [];
    for (let x = 0; x < 5; x += 1) {
      moves.push(
        makeMove({
          kind: 'traverse',
          from: { x, y: 64, z: 0 },
          to: { x: x + 1, y: 64, z: 0 },
          cost: 6,
          allowOvershoot: x < 4,
        }),
      );
    }

    const report = await executor.execute(
      bot,
      { status: 'success', moves, totalCost: 30, nodesVisited: 6, elapsedMs: 1 },
      { kind: 'exact', x: 5.5, y: 64, z: 0.5 },
      defaultActions(),
      { timeoutMs: 8000 },
    );

    assert.equal(report.outcome, 'success', `${iceName} outcome=${report.outcome} (${report.reason})`);
    assert.ok(bot.entity.position.y >= 63.99, `${iceName} 停步时不得滑落悬崖，y=${bot.entity.position.y}`);
    assert.ok(Math.abs(bot.entity.position.x - 5.5) < 0.2, `${iceName} x=${bot.entity.position.x}`);
    assert.ok(Math.abs(bot.entity.position.z - 0.5) < 0.2, `${iceName} z=${bot.entity.position.z}`);

    // 验证即使结束清键后继续滑行 20 ticks 依然停在 (5,64,0) 不滑落 x=6 悬崖
    bot.stepTicks(20);
    assert.ok(bot.entity.position.y >= 63.99, `${iceName} 清键后滑行不得跌落悬崖，y=${bot.entity.position.y}`);
    assert.ok(bot.entity.position.x < 5.95, `${iceName} 清键后不得越出悬崖边，x=${bot.entity.position.x}`);
  }
});

await test('5. 真实物理 ③：受控开门（含已开幂等跳过）、挖掘、潜行搭桥与原地跳放 pillar', async () => {
  const bot = createPhysicsBot({
    position: { x: 0.5, y: 64.0, z: 0.5 },
    yaw: -Math.PI / 2,
    blockResolver: (x, y, z) => {
      if (y === 63 && x >= 0 && x <= 4 && x !== 3 && z >= -1 && z <= 1) {
        return makeBlock121('stone', { x, y, z });
      }
      return makeBlock121('air', { x, y, z });
    },
  });
  // (1,64,0) 关闭木门；(2,64,0) & (2,65,0) 阻挡泥土；(3,63,0) 缺口空气等待搭桥
  bot.setBlock({ x: 1, y: 64, z: 0 }, 'oak_door', { facing: 'west', hinge: 'left', half: 'lower', open: false });
  bot.setBlock({ x: 1, y: 65, z: 0 }, 'oak_door', { facing: 'west', hinge: 'left', half: 'upper', open: false });
  bot.setBlock({ x: 2, y: 64, z: 0 }, 'dirt');
  bot.setBlock({ x: 2, y: 65, z: 0 }, 'dirt');
  bot.stepTicks(2);

  const opLog = [];
  let pillarSneakObserved = false;
  let bridgeSneakObserved = false;

  const actions = defaultActions({
    async openDoor(pos) {
      opLog.push(`open:${pos.x},${pos.y},${pos.z}`);
      bot.setBlock(pos, 'oak_door', { facing: 'west', hinge: 'left', half: 'lower', open: true });
      bot.setBlock({ x: pos.x, y: pos.y + 1, z: pos.z }, 'oak_door', { facing: 'west', hinge: 'left', half: 'upper', open: true });
      return { ok: true };
    },
    async digBlock(pos) {
      opLog.push(`dig:${pos.x},${pos.y},${pos.z}`);
      bot.setBlock(pos, 'air');
      return { ok: true };
    },
    async placeBlock(pos, itemNames) {
      opLog.push(`place:${pos.x},${pos.y},${pos.z}:${itemNames.join(',')}`);
      if (pos.y === 63) {
        bridgeSneakObserved = bot.controlState.sneak === true;
      }
      if (pos.y === 64) {
        pillarSneakObserved = bot.entity.position.y >= 64.9;
      }
      bot.setBlock(pos, itemNames[0] ?? 'cobblestone');
      return { ok: true };
    },
  });

  const executor = new MovementExecutor({ sliceMs: 20, graceTicks: 60 });
  const plan = {
    status: 'success',
    totalCost: 30,
    nodesVisited: 10,
    elapsedMs: 1,
    moves: [
      makeMove({
        kind: 'doorway',
        from: { x: 0, y: 64, z: 0 },
        to: { x: 1, y: 64, z: 0 },
        doorCenter: { x: 1.5, y: 64, z: 0.40625 },
        blockOps: [{ kind: 'open_door', pos: { x: 1, y: 64, z: 0 } }],
        allowOvershoot: false,
      }),
      makeMove({
        kind: 'traverse',
        from: { x: 1, y: 64, z: 0 },
        to: { x: 2, y: 64, z: 0 },
        blockOps: [
          { kind: 'break', pos: { x: 2, y: 64, z: 0 } },
          { kind: 'break', pos: { x: 2, y: 65, z: 0 } },
        ],
      }),
      makeMove({
        kind: 'bridge',
        from: { x: 2, y: 64, z: 0 },
        to: { x: 3, y: 64, z: 0 },
        blockOps: [{ kind: 'place', pos: { x: 3, y: 63, z: 0 }, itemNames: ['cobblestone'] }],
      }),
      makeMove({
        kind: 'pillar',
        from: { x: 3, y: 64, z: 0 },
        to: { x: 3, y: 65, z: 0 },
        blockOps: [{ kind: 'place', pos: { x: 3, y: 64, z: 0 }, itemNames: ['cobblestone'] }],
      }),
    ],
  };

  const report = await executor.execute(
    bot,
    plan,
    { kind: 'near', x: 3.5, y: 65, z: 0.5, tolerance: 1, verticalTolerance: 1 },
    actions,
    { timeoutMs: 8000 },
  );

  assert.equal(report.outcome, 'success', `outcome=${report.outcome}: ${report.reason}`);
  assert.equal(report.doorsOpened, 1);
  assert.equal(report.blocksDug, 2);
  assert.equal(report.blocksPlaced, 2);
  assert.equal(bridgeSneakObserved, true, '搭桥放置时应保持潜行护栏');
  assert.equal(pillarSneakObserved, true, 'pillar 放块应先起跳腾空再放脚下');
  assert.ok(bot.entity.position.y >= 64.99 && bot.entity.position.y <= 65.1, `pillar 后应在 y=65，实际 y=${bot.entity.position.y}`);
  assert.deepEqual(opLog, [
    'open:1,64,0',
    'dig:2,64,0',
    'dig:2,65,0',
    'place:3,63,0:cobblestone',
    'place:3,64,0:cobblestone',
  ]);
});

await test('6. 急停 / AbortSignal / checkAlive 失效瞬间清全部控制，且 canPause 暂停计步超时', async () => {
  const makeTrackedBot = () => {
    const controls = Object.fromEntries(ALL_CONTROLS.map((c) => [c, false]));
    let clearCalls = 0;
    return {
      controls,
      get clearCalls() {
        return clearCalls;
      },
      entity: { position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, pitch: 0 },
      blockAt: (pos) => makeBlock121(Math.floor(pos.y) === 63 ? 'stone' : 'air', pos),
      setControlState(c, v) {
        controls[c] = Boolean(v);
      },
      clearControlStates() {
        clearCalls += 1;
        for (const c of ALL_CONTROLS) controls[c] = false;
      },
    };
  };

  const executor = new MovementExecutor({ sliceMs: 20, graceTicks: 6 });

  // 6a. AbortSignal 急停
  const botAbort = makeTrackedBot();
  const ac = new AbortController();
  const longMoves = Array.from({ length: 10 }, (_, i) =>
    makeMove({ kind: 'traverse', from: { x: i, y: 64, z: 0 }, to: { x: i + 1, y: 64, z: 0 }, cost: 5 }),
  );
  setTimeout(() => ac.abort(), 35);
  const abortReport = await executor.execute(
    botAbort,
    { status: 'success', moves: longMoves, totalCost: 50, nodesVisited: 11, elapsedMs: 1 },
    { kind: 'near', x: 10.5, y: 64, z: 0.5, tolerance: 1, verticalTolerance: 1 },
    defaultActions(),
    { signal: ac.signal },
  );
  assert.equal(abortReport.outcome, 'interrupted');
  assert.ok(abortReport.elapsedMs < 300);
  assert.ok(botAbort.clearCalls >= 1);
  for (const c of ALL_CONTROLS) {
    assert.equal(botAbort.controls[c], false, `急停后 ${c} 必须清零`);
  }

  // 6b. checkAlive 急停（含 recovering -> interrupted 与普通急停 -> invalidated）
  let aliveOk = true;
  let aliveReason = 'emergency_stop';
  const botAlive = makeTrackedBot();
  setTimeout(() => {
    aliveOk = false;
  }, 35);
  const aliveReport = await executor.execute(
    botAlive,
    { status: 'success', moves: longMoves, totalCost: 50, nodesVisited: 11, elapsedMs: 1 },
    { kind: 'near', x: 10.5, y: 64, z: 0.5, tolerance: 1, verticalTolerance: 1 },
    defaultActions({ checkAlive: () => (aliveOk ? { ok: true } : { ok: false, reason: aliveReason }) }),
  );
  assert.equal(aliveReport.outcome, 'invalidated');
  for (const c of ALL_CONTROLS) {
    assert.equal(botAlive.controls[c], false);
  }

  // 6c. canPause 期间清控制且暂停 step/execution 超时累计
  let paused = true;
  const botPause = makeTrackedBot();
  let controlsClearedDuringPause = false;
  setTimeout(() => {
    controlsClearedDuringPause = ALL_CONTROLS.every((c) => botPause.controls[c] === false);
    paused = false;
    botPause.entity.position.x = 1.5;
  }, 180);

  const shortExecutor = new MovementExecutor({ sliceMs: 20, graceTicks: 2 });
  const pauseReport = await shortExecutor.execute(
    botPause,
    {
      status: 'success',
      moves: [makeMove({ kind: 'traverse', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 }, cost: 2 })],
      totalCost: 2,
      nodesVisited: 2,
      elapsedMs: 1,
    },
    { kind: 'near', x: 1.5, y: 64, z: 0.5, tolerance: 1, verticalTolerance: 1 },
    defaultActions({ canPause: () => paused }),
    { timeoutMs: 120 },
  );
  assert.equal(controlsClearedDuringPause, true, 'canPause 期间必须清空移动按键');
  assert.equal(pauseReport.outcome, 'success', `canPause 期间不应消耗超时预算: ${pauseReport.reason}`);
});

await test('7. 遇阻触发 replan 绕行 & 耗尽 maxReplans 诚实报 blocked/stuck + blockedAt', async () => {
  // 7a. 途中动态放置阻挡方块，触发 replan 走绕行路线成功到达
  const bot = createPhysicsBot({
    position: { x: 0.5, y: 64.0, z: 0.5 },
    yaw: -Math.PI / 2,
    blockResolver: (x, y, z) => {
      if (y === 63 && x >= -1 && x <= 5 && z >= -2 && z <= 2) {
        return makeBlock121('stone', { x, y, z });
      }
      return makeBlock121('air', { x, y, z });
    },
  });
  bot.stepTicks(2);

  // 原计划直线 (0,64,0)->(1,64,0)->(2,64,0)->(3,64,0)
  const initialPlan = {
    status: 'success',
    totalCost: 18,
    nodesVisited: 4,
    elapsedMs: 1,
    moves: [
      makeMove({ kind: 'traverse', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 } }),
      makeMove({ kind: 'traverse', from: { x: 1, y: 64, z: 0 }, to: { x: 2, y: 64, z: 0 } }),
      makeMove({ kind: 'traverse', from: { x: 2, y: 64, z: 0 }, to: { x: 3, y: 64, z: 0 } }),
    ],
  };

  let obstaclePlaced = false;
  let replanCalls = 0;
  const executor = new MovementExecutor({ sliceMs: 20, graceTicks: 40 });
  const replanReport = await executor.execute(
    bot,
    initialPlan,
    { kind: 'near', x: 3.5, y: 64, z: 0.5, tolerance: 0.8, verticalTolerance: 1 },
    defaultActions(),
    {
      maxReplans: 2,
      onStepProgress(_pos, idx) {
        if (idx === 0 && !obstaclePlaced) {
          obstaclePlaced = true;
          bot.setBlock({ x: 2, y: 64, z: 0 }, 'stone');
        }
      },
      replan(curPos) {
        replanCalls += 1;
        const cx = Math.floor(curPos.x);
        const cz = Math.floor(curPos.z);
        return {
          status: 'success',
          totalCost: 24,
          nodesVisited: 6,
          elapsedMs: 1,
          moves: [
            makeMove({ kind: 'traverse', from: { x: cx, y: 64, z: cz }, to: { x: 1, y: 64, z: 1 } }),
            makeMove({ kind: 'traverse', from: { x: 1, y: 64, z: 1 }, to: { x: 2, y: 64, z: 1 } }),
            makeMove({ kind: 'traverse', from: { x: 2, y: 64, z: 1 }, to: { x: 3, y: 64, z: 1 } }),
            makeMove({ kind: 'traverse', from: { x: 3, y: 64, z: 1 }, to: { x: 3, y: 64, z: 0 }, allowOvershoot: false }),
          ],
        };
      },
    },
  );

  assert.equal(replanCalls, 1);
  assert.equal(replanReport.outcome, 'success', `replan 后应成功到达: ${replanReport.reason}`);
  assert.ok(Math.abs(bot.entity.position.x - 3.5) < 0.45 && Math.abs(bot.entity.position.z - 0.5) < 0.45);

  // 7b. replan 返 null 时诚实报 blocked 并携带精确 blockedAt
  const blockedReport = await executor.execute(
    bot,
    {
      status: 'success',
      totalCost: 6,
      nodesVisited: 2,
      elapsedMs: 1,
      moves: [makeMove({ kind: 'traverse', from: { x: 3, y: 64, z: 0 }, to: { x: 2, y: 64, z: 0 } })],
    },
    { kind: 'near', x: 2.5, y: 64, z: 0.5, tolerance: 0.5, verticalTolerance: 1 },
    defaultActions(),
    { maxReplans: 1, replan: () => null },
  );
  assert.equal(blockedReport.outcome, 'blocked');
  assert.deepEqual(blockedReport.blockedAt, { x: 2, y: 64, z: 0 });

  // 7c. 无障碍但长时间卡死超时 -> 耗尽 maxReplans 诚实报 stuck + blockedAt
  const stuckExecutor = new MovementExecutor({ sliceMs: 20, graceTicks: 2 });
  let stuckReplans = 0;
  const frozenBot = {
    entity: { position: { x: 0.5, y: 64, z: 0.5 } },
    setControlState() {},
    clearControlStates() {},
  };
  const stuckReport = await stuckExecutor.execute(
    frozenBot,
    {
      status: 'success',
      totalCost: 4,
      nodesVisited: 2,
      elapsedMs: 1,
      moves: [makeMove({ kind: 'traverse', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 }, cost: 2 })],
    },
    { kind: 'exact', x: 1.5, y: 64, z: 0.5 },
    defaultActions(),
    {
      maxReplans: 1,
      replan: () => {
        stuckReplans += 1;
        return {
          status: 'success',
          totalCost: 4,
          nodesVisited: 2,
          elapsedMs: 1,
          moves: [makeMove({ kind: 'traverse', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 }, cost: 2 })],
        };
      },
    },
  );
  assert.equal(stuckReplans, 1);
  assert.equal(stuckReport.outcome, 'stuck');
  assert.deepEqual(stuckReport.blockedAt, { x: 1, y: 64, z: 0 });
});

await test('8. 极简替身（无 entity.velocity 差分测速）、半砖/耕地 playerFeet、降落 <0.094、水中跳过落稳与前瞻跳步', async () => {
  const executor = new MovementExecutor({ sliceMs: 20, graceTicks: 20 });

  // 8a. 陆地 descend：半空中 dy=0.30 (>=0.094 且未着地) 绝不误判完成；落稳 <0.094 才切入下步半砖
  let landTick = 0;
  const landMockBot = {
    entity: { position: { x: 0.5, y: 65.0, z: 0.5 }, onGround: false },
    blockAt(pos) {
      const x = Math.floor(pos.x);
      const y = Math.floor(pos.y);
      if (y === 63 && x === 1) return makeBlock121('stone', { x, y, z: Math.floor(pos.z) });
      if (y === 64 && x === 2) return makeBlock121('oak_slab', { x, y, z: Math.floor(pos.z) }, { type: 'bottom', waterlogged: false });
      return makeBlock121('air', pos);
    },
    setControlState() {},
    clearControlStates() {},
    async waitForTicks() {
      landTick += 1;
      if (landTick === 1) {
        // 半空中 64.30：离目标 64 差 0.30 >= 0.094 且 onGround=false -> 必须继续等待落地
        landMockBot.entity.position = { x: 1.5, y: 64.3, z: 0.5 };
        landMockBot.entity.onGround = false;
      } else if (landTick === 2) {
        // 落地 64.02 (<0.094) -> descend 完成
        landMockBot.entity.position = { x: 1.5, y: 64.02, z: 0.5 };
        landMockBot.entity.onGround = true;
      } else {
        // 踏上半砖 y=64.5 (floor(64.5 + 0.1251) = 64)
        landMockBot.entity.position = { x: 2.5, y: 64.5, z: 0.5 };
        landMockBot.entity.onGround = true;
      }
    },
  };
  const stepOrder = [];
  const landReport = await executor.execute(
    landMockBot,
    {
      status: 'success',
      totalCost: 12,
      nodesVisited: 3,
      elapsedMs: 1,
      moves: [
        makeMove({ kind: 'descend', from: { x: 0, y: 65, z: 0 }, to: { x: 1, y: 64, z: 0 } }),
        makeMove({ kind: 'traverse', from: { x: 1, y: 64, z: 0 }, to: { x: 2, y: 64, z: 0 } }),
      ],
    },
    { kind: 'near', x: 2.5, y: 64.5, z: 0.5, tolerance: 0.8, verticalTolerance: 1 },
    defaultActions(),
    {
      onStepProgress(pos, idx) {
        stepOrder.push({ idx, y: pos.y });
      },
    },
  );
  assert.equal(landReport.outcome, 'success', `landMock outcome=${landReport.outcome}: ${landReport.reason}`);
  assert.equal(stepOrder[0].idx, 0);
  assert.ok(stepOrder[0].y < 64.094, `descend 完成时必须已落地 < 0.094，实际 y=${stepOrder[0].y}`);
  assert.equal(landTick, 3);

  // 8b. 无 entity.velocity 极简替身：前瞻跳步跳过 step0->step1(水中 y=61.3 >=0.094 凭 vy>= -0.05 跳过落稳)，并在冰面末节点因差分速度未归零多等 1 拍
  let tick = 0;
  const minimalBot = {
    entity: { position: { x: 0.5, y: 64.0, z: 0.5 }, onGround: true },
    blockAt(pos) {
      const x = Math.floor(pos.x);
      const y = Math.floor(pos.y);
      if (y === 63) return makeBlock121(x >= 3 ? 'ice' : 'stone', { x, y, z: Math.floor(pos.z) });
      if (y === 61 && x === 2) return makeBlock121('water', { x, y, z: Math.floor(pos.z) });
      return makeBlock121('air', pos);
    },
    setControlState() {},
    clearControlStates() {},
    async waitForTicks() {
      tick += 1;
      if (tick === 1) {
        minimalBot.entity.position = { x: 2.5, y: 61.3, z: 0.5 };
      } else if (tick === 2) {
        minimalBot.entity.position = { x: 2.5, y: 61.3, z: 0.5 }; // 水中浮稳 vy=0 >= -0.05 -> 前瞻跳过 step0 & 完成 step1
      } else if (tick === 3) {
        minimalBot.entity.position = { x: 3.5, y: 64.0, z: 0.5 }; // 刚滑入冰面 dx=1.0 -> 差分测速 vel.x!=0 -> 拦截完成
      } else {
        minimalBot.entity.position = { x: 3.5, y: 64.0, z: 0.5 }; // 静止 vel.x=0 -> withinStopWindow 放行
      }
    },
  };

  const seenSteps = [];
  const report = await executor.execute(
    minimalBot,
    {
      status: 'success',
      totalCost: 20,
      nodesVisited: 5,
      elapsedMs: 1,
      moves: [
        makeMove({ kind: 'traverse', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 } }),
        makeMove({ kind: 'descend', from: { x: 1, y: 64, z: 0 }, to: { x: 2, y: 61, z: 0 }, inWater: true }),
        makeMove({ kind: 'traverse', from: { x: 2, y: 61, z: 0 }, to: { x: 3, y: 64, z: 0 }, allowOvershoot: false }),
      ],
    },
    { kind: 'exact', x: 3.5, y: 64, z: 0.5 },
    defaultActions(),
    {
      onStepProgress(_pos, idx) {
        seenSteps.push(idx);
      },
    },
  );

  assert.equal(report.outcome, 'success', `outcome=${report.outcome}: ${report.reason}`);
  assert.equal(report.completedMoves, 3);
  assert.ok(tick >= 4, `冰面末节点应因差分速度未清零而多等至少 1 拍停稳，实际 tick=${tick}`);
  assert.ok(seenSteps.length >= 2, '前瞻跳步应合并跳过第 0/1 步并完成末步');
});

await test('Batch3 回归：bottom oak_slab (topSurfaceOffset=0.5，含干/含水态) 落脚判稳、partial replan 与挖石自动切铁镐', async () => {
  // 1) bottom oak_slab 位于 (1, 63, 0)，玩家站在其顶面 y = 63.5 而 step.to.y = 64
  const executor = new MovementExecutor();
  for (const kind of ['traverse', 'descend', 'ascend']) {
    const slabBot = createPhysicsBot({
      position: { x: 1.5, y: 63.5, z: 0.5 },
      blockResolver: (x, y, z) => {
        if (y <= 62) return makeBlock121('stone', { x, y, z });
        if (y === 63) {
          return x === 1 && z === 0
            ? makeBlock121('oak_slab', { x, y, z }, { type: 'bottom', waterlogged: false })
            : makeBlock121('stone', { x, y, z });
        }
        return makeBlock121('air', { x, y, z });
      },
    });
    const slabReport = await executor.execute(
      slabBot,
      {
        status: 'success',
        totalCost: 10,
        nodesVisited: 1,
        elapsedMs: 1,
        moves: [
          makeMove({
            kind,
            from: { x: 0, y: 64, z: 0 },
            to: { x: 1, y: 64, z: 0 },
            waypoint: { x: 1.5, y: 63.5, z: 0.5 },
            allowOvershoot: false,
          }),
        ],
      },
      { kind: 'exact', x: 1.5, y: 63.5, z: 0.5 },
      defaultActions(),
    );
    assert.equal(slabReport.outcome, 'success', `oak_slab ${kind} 必须判达成功: ${slabReport.reason ?? ''}`);
  }

  const waterloggedSlabBot = createPhysicsBot({
    position: { x: 1.5, y: 63.5, z: 0.5 },
    blockResolver: (x, y, z) => {
      if (y <= 62) return makeBlock121('stone', { x, y, z });
      if (y === 63) {
        return x === 1 && z === 0
          ? makeBlock121('oak_slab', { x, y, z }, { type: 'bottom', waterlogged: true })
          : makeBlock121('stone', { x, y, z });
      }
      return makeBlock121('air', { x, y, z });
    },
  });
  for (const kind of ['descend', 'traverse']) {
    waterloggedSlabBot.entity.position = new Vec3(1.5, 63.5, 0.5);
    const waterloggedSlabReport = await executor.execute(
      waterloggedSlabBot,
      {
        status: 'success',
        totalCost: 10,
        nodesVisited: 1,
        elapsedMs: 1,
        moves: [
          makeMove({
            kind,
            from: { x: 0, y: 64, z: 0 },
            to: { x: 1, y: 64, z: 0 },
            waypoint: { x: 1.5, y: 63.5, z: 0.5 },
            allowOvershoot: false,
          }),
        ],
      },
      { kind: 'exact', x: 1.5, y: 63.5, z: 0.5 },
      defaultActions(),
    );
    assert.equal(
      waterloggedSlabReport.outcome,
      'success',
      `含水 bottom oak_slab ${kind} 亦必须判达成功: ${waterloggedSlabReport.reason ?? ''}`,
    );
  }

  // 1b) 真实物理从邻格 (0.5, 64, 0.5) 步行走上干/含水 oak_slab 顶面并判稳（非出生即到位）
  for (const isWaterlogged of [false, true]) {
    const walkSlabBot = createPhysicsBot({
      position: { x: 0.5, y: 64.0, z: 0.5 },
      yaw: -Math.PI / 2,
      blockResolver: (x, y, z) => {
        if (y <= 62) return makeBlock121('stone', { x, y, z });
        if (y === 63) {
          return x === 1 && z === 0
            ? makeBlock121('oak_slab', { x, y, z }, { type: 'bottom', waterlogged: isWaterlogged })
            : makeBlock121('stone', { x, y, z });
        }
        return makeBlock121('air', { x, y, z });
      },
    });
    const walkReport = await executor.execute(
      walkSlabBot,
      {
        status: 'success',
        totalCost: 8,
        nodesVisited: 1,
        elapsedMs: 1,
        moves: [
          makeMove({
            kind: 'descend',
            from: { x: 0, y: 64, z: 0 },
            to: { x: 1, y: 64, z: 0 },
            waypoint: { x: 1.5, y: 63.5, z: 0.5 },
            allowOvershoot: false,
          }),
        ],
      },
      { kind: 'exact', x: 1.5, y: 63.5, z: 0.5 },
      defaultActions(),
      { timeoutMs: 2500 },
    );
    assert.equal(
      walkReport.outcome,
      'success',
      `物理步行走上 bottom oak_slab(waterlogged=${isWaterlogged}) 必须判达成功: ${walkReport.reason ?? ''}`,
    );
    assert.ok(walkReport.completedMoves === 1);
  }

  // 1c) 含水半砖尚处水下深位 y=63.20 (< surfaceY - 0.12 = 63.38) 时绝不得误判到位
  const submergedFrozenBot = {
    version: '1.21.1',
    registry: md121,
    entity: {
      position: new Vec3(1.5, 63.2, 0.5),
      velocity: new Vec3(0, 0, 0),
      onGround: false,
      isInWater: true,
      isInLava: false,
      yaw: 0,
      pitch: 0,
    },
    blockAt: (pos) => {
      const bx = Math.floor(pos.x);
      const by = Math.floor(pos.y);
      const bz = Math.floor(pos.z);
      if (bx === 1 && by === 63 && bz === 0) {
        return makeBlock121('oak_slab', { x: 1, y: 63, z: 0 }, { type: 'bottom', waterlogged: true });
      }
      if (by <= 62) return makeBlock121('stone', { x: bx, y: by, z: bz });
      return makeBlock121('air', { x: bx, y: by, z: bz });
    },
    setControlState: () => {},
    clearControlStates: () => {},
    look: async () => {},
    waitForTicks: async () => {},
  };
  const submergedExecutor = new MovementExecutor({ graceTicks: 4 });
  const submergedRes = await submergedExecutor.execute(
    submergedFrozenBot,
    {
      status: 'success',
      totalCost: 6,
      nodesVisited: 1,
      elapsedMs: 1,
      moves: [
        makeMove({
          kind: 'traverse',
          from: { x: 0, y: 64, z: 0 },
          to: { x: 1, y: 64, z: 0 },
          waypoint: { x: 1.5, y: 63.5, z: 0.5 },
          allowOvershoot: false,
        }),
      ],
    },
    { kind: 'exact', x: 1.5, y: 63.5, z: 0.5 },
    defaultActions(),
    { timeoutMs: 1500, maxReplans: 0 },
  );
  assert.notEqual(
    submergedRes.outcome,
    'success',
    `含水半砖尚处水下 y=63.20 绝不得误判 success: ${JSON.stringify(submergedRes)}`,
  );

  // 2) replan 返回 status === 'partial' 但 moves 非空时必须继续执行重算路径
  const replanBot = createPhysicsBot({
    position: { x: 0.5, y: 64.0, z: 0.5 },
    yaw: -Math.PI / 2,
    blockResolver: (x, y, z) => {
      if (y === 63) return makeBlock121('stone', { x, y, z });
      if (x === 1 && z === 0 && (y === 64 || y === 65)) return makeBlock121('cobblestone', { x, y, z });
      return makeBlock121('air', { x, y, z });
    },
  });
  let partialReplanCalled = 0;
  const partialReport = await executor.execute(
    replanBot,
    {
      status: 'success',
      totalCost: 10,
      nodesVisited: 2,
      elapsedMs: 1,
      moves: [
        makeMove({ kind: 'traverse', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 } }),
      ],
    },
    { kind: 'near', x: 1.5, y: 64, z: 1.5, tolerance: 0.6 },
    defaultActions(),
    {
      maxReplans: 2,
      replan: () => {
        partialReplanCalled += 1;
        return {
          status: 'partial',
          totalCost: 12,
          nodesVisited: 4,
          elapsedMs: 1,
          moves: [
            makeMove({ kind: 'traverse', from: { x: 0, y: 64, z: 0 }, to: { x: 0, y: 64, z: 1 } }),
            makeMove({ kind: 'traverse', from: { x: 0, y: 64, z: 1 }, to: { x: 1, y: 64, z: 1 }, allowOvershoot: false }),
          ],
        };
      },
    },
  );
  assert.ok(partialReplanCalled >= 1);
  assert.equal(partialReport.outcome, 'success', `partial replan 应续走成功: ${partialReport.reason ?? ''}`);
  assert.equal(partialReport.finalPlanStatus, 'partial');

  // 3) buildDefaultExecutorActions.digBlock 在挖 stone 前自动装备背包铁镐
  const equipLog = [];
  const digLog = [];
  const ironPick = {
    name: 'iron_pickaxe',
    count: 1,
    slot: 36,
    type: md121.itemsByName.iron_pickaxe.id,
  };
  let stoneDug = false;
  const mockToolBot = {
    version: '1.21.1',
    registry: md121,
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true },
    heldItem: null,
    inventory: { items: () => [ironPick], slots: [null] },
    itemByName: (n) => (n === 'iron_pickaxe' ? ironPick : null),
    blockAt: (p) => {
      if (Math.floor(p.x) === 1 && Math.floor(p.y) === 64 && Math.floor(p.z) === 0) {
        return stoneDug
          ? makeBlock121('air', p)
          : makeBlock121('stone', p);
      }
      return makeBlock121('air', p);
    },
    lookAt: async () => {},
    equip: async (item) => {
      equipLog.push(item.name);
      mockToolBot.heldItem = item;
    },
    dig: async () => {
      digLog.push(mockToolBot.heldItem?.name ?? null);
      stoneDug = true;
    },
    setControlState: () => {},
    clearControlStates: () => {},
    waitForTicks: async () => {},
  };
  const actions = buildDefaultExecutorActions(
    mockToolBot,
    mockToolBot,
    { checkAlive: () => ({ ok: true }), remainingMs: 5000, now: Date.now() },
    Date.now() + 5000,
  );
  const dRes = await actions.digBlock({ x: 1, y: 64, z: 0 });
  assert.equal(dRes.ok, true, `auto-equip dig 应成功: ${dRes.reason ?? ''}`);
  assert.deepEqual(equipLog, ['iron_pickaxe']);
  assert.deepEqual(digLog, ['iron_pickaxe']);

  // 4) buildDefaultExecutorActions 第 5 参安全屏障：ProtectedZone + autonomyChecker + water_ice_escape mode 透传
  const zones = new ProtectedZoneRegistry();
  zones.registerZone({
    id: 'exec-guard-zone',
    kind: 'shelter',
    min: { x: 5, y: 63, z: 5 },
    max: { x: 7, y: 66, z: 7 },
  });
  const safetyEvaluator = new DigSafetyEvaluator({ zones });
  const cobblestoneItem = { name: 'cobblestone', count: 8, slot: 37, type: md121.itemsByName.cobblestone.id };
  const iceDugCalls = [];
  let iceDug = false;
  const safetyBot = {
    version: '1.21.1',
    registry: md121,
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true },
    heldItem: cobblestoneItem,
    inventory: { items: () => [cobblestoneItem], slots: [null] },
    itemByName: (n) => (n === 'cobblestone' ? cobblestoneItem : null),
    blockAt: (p) => {
      const x = Math.floor(p.x);
      const y = Math.floor(p.y);
      const z = Math.floor(p.z);
      if (x === 0 && y === 63 && z === 0) return makeBlock121('stone', p);
      if (x === 6 && y === 64 && z === 6) return makeBlock121('stone', p);
      if (x === 2 && y === 64 && z === 0) return iceDug ? makeBlock121('water', p) : makeBlock121('ice', p);
      if (y === 64 && ((x === 3 && z === 0) || (x === 2 && (z === 1 || z === -1)))) {
        return makeBlock121('water', p);
      }
      if (x === 2 && y === 63 && z === 0) return makeBlock121('water', p);
      return makeBlock121('air', p);
    },
    lookAt: async () => {},
    equip: async () => {},
    dig: async (blk) => {
      iceDugCalls.push({ x: blk.position.x, y: blk.position.y, z: blk.position.z });
      if (blk.position.x === 2 && blk.position.y === 64 && blk.position.z === 0) {
        iceDug = true;
      }
    },
    placeBlock: async () => {},
    setControlState: () => {},
    clearControlStates: () => {},
    waitForTicks: async () => {},
  };
  const guardedActions = buildDefaultExecutorActions(
    safetyBot,
    safetyBot,
    {
      checkAlive: () => ({ ok: true }),
      remainingMs: 5000,
      now: Date.now(),
      plannerOptions: {
        allowFragileIceBreak: true,
        autonomyChecker: (pos) =>
          Math.abs(pos.x) > 10
            ? { ok: false, reason: 'out_of_autonomy_radius' }
            : { ok: true },
      },
    },
    Date.now() + 5000,
    { safetyEvaluator, zones },
  );
  const zoneDig = await guardedActions.digBlock({ x: 6, y: 64, z: 6 });
  assert.equal(zoneDig.ok, false);
  assert.equal(zoneDig.reason, 'protected_zone');
  const zonePlace = await guardedActions.placeBlock({ x: 6, y: 64, z: 6 }, ['cobblestone']);
  assert.equal(zonePlace.ok, false);
  assert.equal(zonePlace.reason, 'protected_zone');
  const oobDig = await guardedActions.digBlock({ x: 15, y: 64, z: 0 });
  assert.equal(oobDig.ok, false);
  assert.equal(oobDig.reason, 'out_of_autonomy_radius');
  const oobPlace = await guardedActions.placeBlock({ x: 15, y: 64, z: 0 }, ['cobblestone']);
  assert.equal(oobPlace.ok, false);
  assert.equal(oobPlace.reason, 'out_of_autonomy_radius');
  const icePathing = await guardedActions.digBlock({ x: 2, y: 64, z: 0 }, { mode: 'pathing' });
  assert.equal(icePathing.ok, false);
  assert.equal(icePathing.reason, 'adjacent_fluid');
  const iceEscape = await guardedActions.digBlock({ x: 2, y: 64, z: 0 }, { mode: 'water_ice_escape' });
  assert.equal(iceEscape.ok, true, `water_ice_escape 破邻水自然冰应放行: ${iceEscape.reason ?? ''}`);
  assert.equal(iceDugCalls.length, 1);
});

await test('真实物理 ④：斜偏移贴壁 +2 阶梯连爬(ascend)、孤立 1×1 悬崖台阶落稳防过冲与 pillar 起跳居中', async () => {
  const executor = new MovementExecutor({ sliceMs: 25, graceTicks: 40 });

  // 1) 4 级阶梯连爬：起点 z=0.78 偏靠 z=1 侧（紧邻 +2 岩壁，最易蹭肩卡跳），爬升 (0,64,0)->(4,68,0)
  const stairBot = createPhysicsBot({
    position: { x: 0.35, y: 64, z: 0.78 },
    yaw: -Math.PI / 2,
    blockResolver: (x, y, z) => {
      if (z >= 1 && y <= 70) return makeBlock121('stone', { x, y, z }); // z>=1 紧邻岩壁
      if (z === 0 && x >= 0 && x <= 4 && y <= 63 + x) {
        return makeBlock121('stone', { x, y, z });
      }
      if (x < 0 && y <= 63) return makeBlock121('stone', { x, y, z });
      return makeBlock121('air', { x, y, z });
    },
  });

  const lookYaws = [];
  const origLook = stairBot.look.bind(stairBot);
  stairBot.look = async (ny, np) => {
    lookYaws.push(ny);
    await origLook(ny, np);
  };

  let stairReplans = 0;
  const stairMoves = [
    makeMove({ kind: 'ascend', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 65, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'ascend', from: { x: 1, y: 65, z: 0 }, to: { x: 2, y: 66, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'ascend', from: { x: 2, y: 66, z: 0 }, to: { x: 3, y: 67, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'ascend', from: { x: 3, y: 67, z: 0 }, to: { x: 4, y: 68, z: 0 }, allowOvershoot: false }),
  ];
  const stairReport = await executor.execute(
    stairBot,
    { status: 'success', totalCost: 40, nodesVisited: 4, elapsedMs: 1, moves: stairMoves },
    { kind: 'exact', x: 4.5, y: 68, z: 0.5 },
    defaultActions(),
    {
      maxReplans: 3,
      replan: () => {
        stairReplans += 1;
        return null;
      },
    },
  );
  assert.equal(stairReport.outcome, 'success', `贴壁 4 级上坡连爬应一次成功: ${stairReport.reason ?? ''}`);
  assert.equal(stairReport.completedMoves, 4);
  assert.equal(stairReplans, 0, '贴壁连爬不应触发卡顿 replan');
  assert.ok(stairBot.entity.position.y >= 67.95 && stairBot.entity.position.x >= 4.0, `应登顶 (4,68,0)，实际: ${stairBot.entity.position}`);
  // 不应出现朝反向 (+X -> -X, yaw 接近 +PI/2) 的 180° 原地打转
  const flippedBackward = lookYaws.some((y) => Math.abs(Math.atan2(Math.sin(y - Math.PI / 2), Math.cos(y - Math.PI / 2))) < 0.6);
  assert.equal(flippedBackward, false, `连爬过程不应发生 180° 向后打转，yaws=${lookYaws.map((v) => v.toFixed(2)).join(',')}`);

  // 2) 孤立 1×1 悬崖高台 (1,65,0)：四面悬空，登上后必须空中减速落稳而非冲过头掉下台子
  const ledgeBot = createPhysicsBot({
    position: { x: 0.45, y: 64, z: 0.5 },
    yaw: -Math.PI / 2,
    blockResolver: (x, y, z) => {
      if (x === 0 && z === 0 && y <= 63) return makeBlock121('stone', { x, y, z });
      if (x === 1 && z === 0 && y <= 64) return makeBlock121('stone', { x, y, z });
      return makeBlock121('air', { x, y, z });
    },
  });
  const ledgeReport = await executor.execute(
    ledgeBot,
    {
      status: 'success',
      totalCost: 12,
      nodesVisited: 1,
      elapsedMs: 1,
      moves: [makeMove({ kind: 'ascend', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 65, z: 0 }, allowOvershoot: false })],
    },
    { kind: 'exact', x: 1.5, y: 65, z: 0.5 },
    defaultActions(),
    { maxReplans: 0 },
  );
  assert.equal(ledgeReport.outcome, 'success', `孤立 1×1 高台应稳稳停住不冲下悬崖: ${ledgeReport.reason ?? ''}`);
  assert.ok(
    ledgeBot.entity.position.y >= 64.95 &&
      Math.floor(ledgeBot.entity.position.x) === 1 &&
      Math.floor(ledgeBot.entity.position.z) === 0,
    `应停稳在 (1,65,0)，实际: ${ledgeBot.entity.position}`,
  );

  // 3) 偏心 (0.78, 64, 0.5) 触发 pillar 垫脚：先潜行居中再起跳放块并落稳到 y=65
  const pillarBot = createPhysicsBot({
    position: { x: 0.78, y: 64, z: 0.5 },
    blockResolver: (x, y, z) => {
      if (y <= 63 && Math.abs(x) <= 2 && Math.abs(z) <= 2) return makeBlock121('stone', { x, y, z });
      return makeBlock121('air', { x, y, z });
    },
  });
  let placedPos = null;
  let centeredBeforePlace = false;
  const pillarReport = await executor.execute(
    pillarBot,
    {
      status: 'success',
      totalCost: 14,
      nodesVisited: 1,
      elapsedMs: 1,
      moves: [
        makeMove({
          kind: 'pillar',
          from: { x: 0, y: 64, z: 0 },
          to: { x: 0, y: 65, z: 0 },
          blockOps: [{ kind: 'place', pos: { x: 0, y: 64, z: 0 }, itemNames: ['cobblestone'] }],
          allowOvershoot: false,
        }),
      ],
    },
    { kind: 'exact', x: 0.5, y: 65, z: 0.5 },
    defaultActions({
      placeBlock: async (pos) => {
        placedPos = pos;
        centeredBeforePlace =
          Math.abs(pillarBot.entity.position.x - 0.5) <= 0.25 &&
          Math.abs(pillarBot.entity.position.z - 0.5) <= 0.25 &&
          pillarBot.entity.position.y >= 64.8;
        pillarBot.setBlock(pos, 'cobblestone');
        return { ok: true };
      },
    }),
    { maxReplans: 0 },
  );
  assert.equal(pillarReport.outcome, 'success', `偏心 pillar 垫脚应先居中再起跳放块: ${pillarReport.reason ?? ''}`);
  assert.deepEqual(placedPos, { x: 0, y: 64, z: 0 });
  assert.equal(centeredBeforePlace, true, 'pillar 放块前必须先居中于 1x1 格子且腾空');
  assert.ok(pillarBot.entity.position.y >= 64.95);
});

await test('真实物理 ⑤：斜角上坡(diagonal dy=+1)、高精度末步锁视角防 180° 甩头与坑沿防跌潜行刹车', async () => {
  const executor = new MovementExecutor({ sliceMs: 25, graceTicks: 60 });

  // 1) 斜角上坡：从 (0, 64, 0) 斜跳登上 (1, 65, 1) 并停稳
  const diagBot = createPhysicsBot({
    position: { x: 0.5, y: 64, z: 0.5 },
    yaw: -Math.PI * 0.75,
    blockResolver: (x, y, z) => {
      if (y <= 63 && Math.abs(x) <= 2 && Math.abs(z) <= 2) return makeBlock121('stone', { x, y, z });
      if (y === 64 && x === 1 && z === 1) return makeBlock121('stone', { x, y, z });
      return makeBlock121('air', { x, y, z });
    },
  });
  const diagReport = await executor.execute(
    diagBot,
    {
      status: 'success',
      totalCost: 14,
      nodesVisited: 1,
      elapsedMs: 1,
      moves: [
        makeMove({
          kind: 'diagonal',
          from: { x: 0, y: 64, z: 0 },
          to: { x: 1, y: 65, z: 1 },
          allowOvershoot: false,
        }),
      ],
    },
    { kind: 'exact', x: 1.5, y: 65, z: 1.5 },
    defaultActions(),
    { maxReplans: 0 },
  );
  assert.equal(diagReport.outcome, 'success', `斜角上坡必须成功登顶: ${diagReport.reason ?? ''}`);
  assert.ok(diagBot.entity.position.y >= 64.95 && Math.floor(diagBot.entity.position.x) === 1 && Math.floor(diagBot.entity.position.z) === 1);

  // 2) 高精度末步平走 (allowOvershoot: true, tolerance: 0.25)：锁视角靠四向微移居中，无 >=2 次大幅掉头打转
  const tightBot = createPhysicsBot({
    position: { x: 0.5, y: 64, z: 0.5 },
    yaw: -Math.PI / 2,
    blockResolver: (x, y, z) => (y <= 63 ? makeBlock121('stone', { x, y, z }) : makeBlock121('air', { x, y, z })),
  });
  const tightYaws = [tightBot.entity.yaw];
  const origTightLook = tightBot.look.bind(tightBot);
  tightBot.look = async (ny, np) => {
    tightYaws.push(ny);
    await origTightLook(ny, np);
  };
  const tightReport = await executor.execute(
    tightBot,
    {
      status: 'success',
      totalCost: 12,
      nodesVisited: 3,
      elapsedMs: 1,
      moves: [
        makeMove({ kind: 'traverse', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 }, allowOvershoot: true }),
        makeMove({ kind: 'traverse', from: { x: 1, y: 64, z: 0 }, to: { x: 2, y: 64, z: 0 }, allowOvershoot: true }),
        makeMove({ kind: 'traverse', from: { x: 2, y: 64, z: 0 }, to: { x: 3, y: 64, z: 0 }, allowOvershoot: true }),
      ],
    },
    { kind: 'near', x: 3.5, y: 64, z: 0.5, tolerance: 0.25, verticalTolerance: 0.75 },
    defaultActions(),
    { maxReplans: 0 },
  );
  assert.equal(tightReport.outcome, 'success', `高精度末步平走应稳稳停在中心: ${tightReport.reason ?? ''}`);
  let bigYawReversals = 0;
  for (let i = 1; i < tightYaws.length; i += 1) {
    const dy = Math.abs(Math.atan2(Math.sin(tightYaws[i] - tightYaws[i - 1]), Math.cos(tightYaws[i] - tightYaws[i - 1])));
    if (dy > 2.0) bigYawReversals += 1;
  }
  assert.equal(bigYawReversals <= 1, true, `精细微调期间不得来回 180° 甩头打转, reversals=${bigYawReversals}`);

  // 3) 坑沿贴边平走：z=1..5 存在 5 格深坑，沿 (0..3,64,0) 步行时强制禁 sprint 且贴靠 z 侧边时启用 sneak
  const rimBot = createPhysicsBot({
    position: { x: 0.5, y: 64, z: 0.72 },
    yaw: -Math.PI / 2,
    blockResolver: (x, y, z) => {
      if (z >= 1 && y >= 59) return makeBlock121('air', { x, y, z });
      if (y <= 63) return makeBlock121('stone', { x, y, z });
      return makeBlock121('air', { x, y, z });
    },
  });
  let sawSprintOnRim = false;
  let sawSneakNearEdge = false;
  const origSetCtrl = rimBot.setControlState.bind(rimBot);
  rimBot.setControlState = (ctrl, val) => {
    if (ctrl === 'sprint' && val) sawSprintOnRim = true;
    if (ctrl === 'sneak' && val) sawSneakNearEdge = true;
    origSetCtrl(ctrl, val);
  };
  const rimReport = await executor.execute(
    rimBot,
    {
      status: 'success',
      totalCost: 18,
      nodesVisited: 4,
      elapsedMs: 1,
      moves: [
        makeMove({ kind: 'traverse', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 }, allowOvershoot: false }),
        makeMove({ kind: 'traverse', from: { x: 1, y: 64, z: 0 }, to: { x: 2, y: 64, z: 0 }, allowOvershoot: false }),
        makeMove({ kind: 'traverse', from: { x: 2, y: 64, z: 0 }, to: { x: 3, y: 64, z: 0 }, allowOvershoot: false }),
        makeMove({ kind: 'traverse', from: { x: 3, y: 64, z: 0 }, to: { x: 4, y: 64, z: 0 }, allowOvershoot: false }),
      ],
    },
    { kind: 'exact', x: 4.5, y: 64, z: 0.5 },
    defaultActions(),
    { maxReplans: 0 },
  );
  assert.equal(rimReport.outcome, 'success', `坑沿平行行走应安全到达不坠坑: ${rimReport.reason ?? ''}`);
  assert.equal(sawSprintOnRim, false, '邻接深坑沿不得开启 sprint');
  assert.equal(sawSneakNearEdge, true, '贴靠深坑边缘时应启用 sneak 防滑坠');
  assert.ok(rimBot.entity.position.y >= 63.95, `绝不允许滑落进深坑，当前 y=${rimBot.entity.position.y}`);

  // 4) 平原/开阔缓坡连续行进 (traverse + descend + 无侧壁 ascend)：全程 0 次触发 sneak（不再“走一段蹲一下”）
  const smoothBot = createPhysicsBot({
    position: { x: 0.5, y: 64, z: 0.5 },
    yaw: -Math.PI / 2,
    blockResolver: (x, y, z) => {
      if (x >= 3 && x <= 4) return makeBlock121(y <= 62 ? 'stone' : 'air', { x, y, z });
      if (x >= 5 && y <= 64) return makeBlock121('stone', { x, y, z });
      if (y <= 63) return makeBlock121('stone', { x, y, z });
      return makeBlock121('air', { x, y, z });
    },
  });
  let smoothSneakCount = 0;
  const origSmoothCtrl = smoothBot.setControlState.bind(smoothBot);
  smoothBot.setControlState = (ctrl, val) => {
    if (ctrl === 'sneak' && val) smoothSneakCount += 1;
    origSmoothCtrl(ctrl, val);
  };
  const smoothReport = await executor.execute(
    smoothBot,
    {
      status: 'success',
      totalCost: 24,
      nodesVisited: 5,
      elapsedMs: 1,
      moves: [
        makeMove({ kind: 'traverse', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 }, allowOvershoot: true }),
        makeMove({ kind: 'traverse', from: { x: 1, y: 64, z: 0 }, to: { x: 2, y: 64, z: 0 }, allowOvershoot: true }),
        makeMove({ kind: 'descend', from: { x: 2, y: 64, z: 0 }, to: { x: 3, y: 63, z: 0 }, allowOvershoot: false }),
        makeMove({ kind: 'traverse', from: { x: 3, y: 63, z: 0 }, to: { x: 4, y: 63, z: 0 }, allowOvershoot: true }),
        makeMove({ kind: 'ascend', from: { x: 4, y: 63, z: 0 }, to: { x: 5, y: 65, z: 0 }, allowOvershoot: false }),
      ].map((m, idx) =>
        idx === 4
          ? makeMove({ kind: 'traverse', from: { x: 4, y: 63, z: 0 }, to: { x: 4, y: 63, z: 0 }, allowOvershoot: true })
          : m,
      ).slice(0, 4),
    },
    { kind: 'near', x: 4.5, y: 63, z: 0.5, tolerance: 1.0, verticalTolerance: 1.0 },
    defaultActions(),
    { maxReplans: 0 },
  );
  // 再单独验证一次开阔草坡无侧壁连爬 + 宽容差终点，确保开阔地攀坡全程无多余下蹲
  assert.equal(smoothReport.outcome, 'success', `开阔地平走+下坡应顺利到达: ${smoothReport.reason ?? ''}`);
  assert.equal(smoothSneakCount, 0, `无深坑无侧壁的常规赶路不得频繁触发 sneak，实测 ${smoothSneakCount}`);

  const hillBot = createPhysicsBot({
    position: { x: 0.5, y: 64, z: 0.5 },
    yaw: -Math.PI / 2,
    blockResolver: (x, y, z) => {
      if (x >= 2 && y <= 65) return makeBlock121('stone', { x, y, z });
      if (x >= 1 && y <= 64) return makeBlock121('stone', { x, y, z });
      if (y <= 63) return makeBlock121('stone', { x, y, z });
      return makeBlock121('air', { x, y, z });
    },
  });
  let hillSneakCount = 0;
  const origHillCtrl = hillBot.setControlState.bind(hillBot);
  hillBot.setControlState = (ctrl, val) => {
    if (ctrl === 'sneak' && val) hillSneakCount += 1;
    origHillCtrl(ctrl, val);
  };
  const hillReport = await executor.execute(
    hillBot,
    {
      status: 'success',
      totalCost: 20,
      nodesVisited: 2,
      elapsedMs: 1,
      moves: [
        makeMove({ kind: 'ascend', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 65, z: 0 }, allowOvershoot: false }),
        makeMove({ kind: 'ascend', from: { x: 1, y: 65, z: 0 }, to: { x: 2, y: 66, z: 0 }, allowOvershoot: false }),
      ],
    },
    { kind: 'near', x: 2.5, y: 66, z: 0.5, tolerance: 1.0, verticalTolerance: 1.0 },
    defaultActions(),
    { maxReplans: 0 },
  );
  assert.equal(hillReport.outcome, 'success', `开阔山坡 2 级连爬应顺利登顶: ${hillReport.reason ?? ''}`);
  assert.equal(hillSneakCount, 0, `无侧壁无深坑的宽容差开阔爬坡中间不应触发 sneak，实测 ${hillSneakCount}`);
});

await test('12. 真实物理 ⑩: parkour 1格/2格跨沟起跳登岸（助跑/起跳/空中落稳）与失足跌落立即触发 replan', async () => {
  const executor = new MovementExecutor();

  // 1) 1格深沟 parkour：(0,64,0) 跳过 x=1 缺口落在 (2,64,0) 接着走到 (3,64,0)
  const gapBot = createPhysicsBot({
    position: { x: 0.4, y: 64, z: 0.5 },
    yaw: -Math.PI / 2,
    blockResolver: (x, y, z) => {
      if (x === 1 && y >= 59) return makeBlock121('air', { x, y, z });
      if (y <= 63) return makeBlock121('stone', { x, y, z });
      return makeBlock121('air', { x, y, z });
    },
  });
  let sawParkourJump = false;
  let sawParkourSprint = false;
  const origGapCtrl = gapBot.setControlState.bind(gapBot);
  gapBot.setControlState = (ctrl, val) => {
    if (ctrl === 'jump' && val) sawParkourJump = true;
    if (ctrl === 'sprint' && val) sawParkourSprint = true;
    origGapCtrl(ctrl, val);
  };
  const parkourReport = await executor.execute(
    gapBot,
    {
      status: 'success',
      totalCost: 18,
      nodesVisited: 2,
      elapsedMs: 1,
      moves: [
        makeMove({ kind: 'parkour', from: { x: 0, y: 64, z: 0 }, to: { x: 2, y: 64, z: 0 }, allowOvershoot: false }),
        makeMove({ kind: 'traverse', from: { x: 2, y: 64, z: 0 }, to: { x: 3, y: 64, z: 0 }, allowOvershoot: false }),
      ],
    },
    { kind: 'exact', x: 3.5, y: 64, z: 0.5 },
    defaultActions(),
    { maxReplans: 0 },
  );
  assert.equal(parkourReport.outcome, 'success', `1格深沟 parkour 真实物理应顺利跃过着陆: ${parkourReport.reason ?? ''}`);
  assert.equal(sawParkourJump, true, 'parkour 步必须在边缘起跳窗触发 jump=true');
  assert.equal(sawParkourSprint, true, 'parkour 步必须带 sprint 助跑起跳');
  assert.ok(gapBot.entity.position.y >= 63.95 && gapBot.entity.position.x >= 3.0, `实测落地坐标: ${JSON.stringify(gapBot.entity.position)}`);

  // 2) 若执行 parkour 中途不慎坠落 (y < minY - 1.5)，应立刻触发 replan 而非干等到 step_timeout
  const fellBot = createPhysicsBot({
    position: { x: 1.5, y: 61.5, z: 0.5 },
    yaw: -Math.PI / 2,
    blockResolver: (x, y, z) => (y <= 60 ? makeBlock121('stone', { x, y, z }) : makeBlock121('air', { x, y, z })),
  });
  let replanReasonPos = null;
  const fellReport = await executor.execute(
    fellBot,
    {
      status: 'success',
      totalCost: 18,
      nodesVisited: 1,
      elapsedMs: 1,
      moves: [makeMove({ kind: 'parkour', from: { x: 0, y: 64, z: 0 }, to: { x: 2, y: 64, z: 0 }, cost: 20 })],
    },
    { kind: 'exact', x: 2.5, y: 64, z: 0.5 },
    defaultActions(),
    {
      maxReplans: 1,
      replan: (curPos) => {
        replanReasonPos = curPos;
        return null;
      },
    },
  );
  assert.notEqual(replanReasonPos, null, 'parkour 失足掉进深沟时应立即回调 replan');
  assert.equal(fellReport.reason, 'parkour_fell', `replan 耗尽后应如实回报 parkour_fell，实际: ${fellReport.reason}`);
});

await test('Athlete Cerebellum：status=timeout 且 moves 非空时必须执行前沿半程路，空 moves 仍返回 timeout', async () => {
  const executor = new MovementExecutor({ sliceMs: 25, graceTicks: 40 });
  const frontierBot = createPhysicsBot({
    position: { x: 0.5, y: 64, z: 0.5 },
    yaw: -Math.PI / 2,
    blockResolver: (x, y, z) => (y <= 63 ? makeBlock121('stone', { x, y, z }) : makeBlock121('air', { x, y, z })),
  });
  const frontierReport = await executor.execute(
    frontierBot,
    {
      status: 'timeout',
      failureReason: 'planner_timeout',
      totalCost: 20,
      nodesVisited: 120,
      elapsedMs: 120,
      moves: [
        makeMove({ kind: 'traverse', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 } }),
        makeMove({ kind: 'traverse', from: { x: 1, y: 64, z: 0 }, to: { x: 2, y: 64, z: 0 }, allowOvershoot: false }),
      ],
    },
    { kind: 'near', x: 10.5, y: 64, z: 0.5, tolerance: 1.5 },
    defaultActions(),
    { maxReplans: 0 },
  );
  assert.equal(frontierReport.outcome, 'success', `timeout 前沿路径非空时应先执行半程移动: ${frontierReport.reason ?? ''}`);
  assert.equal(frontierReport.completedMoves, 2);
  assert.equal(frontierReport.finalPlanStatus, 'timeout');
  assert.ok(frontierBot.entity.position.x >= 2.0, `bot 应沿前沿路径前进到 x>=2.0，实际 x=${frontierBot.entity.position.x}`);

  const emptyTimeoutReport = await executor.execute(
    frontierBot,
    {
      status: 'timeout',
      failureReason: 'planner_timeout',
      totalCost: 0,
      nodesVisited: 50,
      elapsedMs: 120,
      moves: [],
    },
    { kind: 'near', x: 10.5, y: 64, z: 0.5, tolerance: 1.5 },
    defaultActions(),
    { maxReplans: 0 },
  );
  assert.equal(emptyTimeoutReport.outcome, 'timeout');
  assert.equal(emptyTimeoutReport.reason, 'planner_timeout');
});

await test('Athlete Cerebellum：横装门 desiredOpen=false 切关穿行与已关闭幂等跳过', async () => {
  const executor = new MovementExecutor({ sliceMs: 25, graceTicks: 40 });
  const sidewaysBot = createPhysicsBot({
    position: { x: 0.5, y: 64, z: 1.5 },
    yaw: 0,
    blockResolver: (x, y, z) => {
      if (y <= 63) return makeBlock121('stone', { x, y, z });
      if (x === 0 && z === 0 && y === 64) {
        return makeBlock121('oak_door', { x, y, z }, { facing: 'west', half: 'lower', hinge: 'left', open: true });
      }
      if (x === 0 && z === 0 && y === 65) {
        return makeBlock121('oak_door', { x, y, z }, { facing: 'west', half: 'upper', hinge: 'left', open: true });
      }
      return makeBlock121('air', { x, y, z });
    },
  });

  const doorCalls = [];
  const actions = defaultActions({
    openDoor: async (pos, opts) => {
      doorCalls.push({ pos, opts });
      sidewaysBot.setBlock({ x: 0, y: 64, z: 0 }, 'oak_door', { facing: 'west', half: 'lower', hinge: 'left', open: false });
      sidewaysBot.setBlock({ x: 0, y: 65, z: 0 }, 'oak_door', { facing: 'west', half: 'upper', hinge: 'left', open: false });
      return { ok: true };
    },
  });

  const report = await executor.execute(
    sidewaysBot,
    {
      status: 'success',
      totalCost: 12,
      nodesVisited: 4,
      elapsedMs: 1,
      moves: [
        makeMove({
          kind: 'doorway',
          from: { x: 0, y: 64, z: 1 },
          to: { x: 0, y: 64, z: 0 },
          waypoint: { x: 0.40625, y: 64, z: 0.5 },
          doorCenter: { x: 0.40625, y: 64, z: 0.5 },
          allowOvershoot: false,
          blockOps: [
            { kind: 'open_door', pos: { x: 0, y: 64, z: 0 }, expectedBlockName: 'oak_door', desiredOpen: false },
          ],
        }),
        makeMove({
          kind: 'traverse',
          from: { x: 0, y: 64, z: 0 },
          to: { x: 0, y: 64, z: -1 },
          waypoint: { x: 0.5, y: 64, z: -0.5 },
          allowOvershoot: false,
        }),
      ],
    },
    { kind: 'exact', x: 0, y: 64, z: -1 },
    actions,
    { maxReplans: 0 },
  );

  assert.equal(report.outcome, 'success', `横装门执行应成功穿出: ${report.reason ?? ''}`);
  assert.deepEqual(doorCalls, [{ pos: { x: 0, y: 64, z: 0 }, opts: { desiredOpen: false } }]);

  // 门已经处于 open=false 时应幂等跳过，不重复调用 openDoor
  sidewaysBot.entity.position = new Vec3(0.5, 64, 1.5);
  sidewaysBot.entity.velocity = new Vec3(0, 0, 0);
  const idempotentCalls = [];
  const report2 = await executor.execute(
    sidewaysBot,
    {
      status: 'success',
      totalCost: 12,
      nodesVisited: 4,
      elapsedMs: 1,
      moves: [
        makeMove({
          kind: 'doorway',
          from: { x: 0, y: 64, z: 1 },
          to: { x: 0, y: 64, z: 0 },
          waypoint: { x: 0.40625, y: 64, z: 0.5 },
          doorCenter: { x: 0.40625, y: 64, z: 0.5 },
          allowOvershoot: false,
          blockOps: [
            { kind: 'open_door', pos: { x: 0, y: 64, z: 0 }, expectedBlockName: 'oak_door', desiredOpen: false },
          ],
        }),
      ],
    },
    { kind: 'exact', x: 0, y: 64, z: 0 },
    defaultActions({
      openDoor: async (pos, opts) => {
        idempotentCalls.push({ pos, opts });
        return { ok: true };
      },
    }),
    { maxReplans: 0 },
  );
  assert.equal(report2.outcome, 'success');
  assert.equal(idempotentCalls.length, 0, '门已处于 desiredOpen=false 时应幂等跳过 openDoor');
});

await test('自家蓝图破墙后穿过离开顺手回填（patchBackOwnBlueprint），且补块失败绝不阻断主导航', async () => {
  const executor = new MovementExecutor({ sliceMs: 25, graceTicks: 40 });

  // 1) 真实物理穿过自家蓝图木板墙 (2, 64..65, 0) 并走出至 (4.5, 64, 0.5) 后自动补回原方块
  const wallBot = createPhysicsBot({
    position: { x: 0.5, y: 64, z: 0.5 },
    yaw: -Math.PI / 2,
    blockResolver: (x, y, z) => {
      if (y <= 63) return makeBlock121('stone', { x, y, z });
      if (x === 2 && z === 0 && (y === 64 || y === 65)) {
        return makeBlock121('oak_planks', { x, y, z });
      }
      return makeBlock121('air', { x, y, z });
    },
  });

  const dugPositions = [];
  const patchBackCalls = [];
  const patchActions = defaultActions({
    digBlock: async (pos) => {
      dugPositions.push({ ...pos });
      wallBot.setBlock(pos, 'air');
      return { ok: true };
    },
    placeBlock: async (pos, itemNames) => {
      const horizDist = Math.hypot(
        wallBot.entity.position.x - (pos.x + 0.5),
        wallBot.entity.position.z - (pos.z + 0.5),
      );
      patchBackCalls.push({ pos: { ...pos }, itemNames: [...itemNames], horizDist });
      wallBot.setBlock(pos, itemNames[0]);
      return { ok: true };
    },
  });

  const patchPlan = {
    status: 'success',
    totalCost: 1650,
    nodesVisited: 10,
    elapsedMs: 1,
    moves: [
      makeMove({ kind: 'traverse', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 } }),
      makeMove({
        kind: 'traverse',
        from: { x: 1, y: 64, z: 0 },
        to: { x: 2, y: 64, z: 0 },
        allowOvershoot: false,
        blockOps: [
          {
            kind: 'break',
            pos: { x: 2, y: 65, z: 0 },
            expectedBlockName: 'oak_planks',
            patchBackOwnBlueprint: true,
          },
          {
            kind: 'break',
            pos: { x: 2, y: 64, z: 0 },
            expectedBlockName: 'oak_planks',
            patchBackOwnBlueprint: true,
          },
        ],
      }),
      makeMove({ kind: 'traverse', from: { x: 2, y: 64, z: 0 }, to: { x: 3, y: 64, z: 0 } }),
      makeMove({
        kind: 'traverse',
        from: { x: 3, y: 64, z: 0 },
        to: { x: 4, y: 64, z: 0 },
        allowOvershoot: false,
      }),
    ],
  };

  const patchReport = await executor.execute(
    wallBot,
    patchPlan,
    { kind: 'exact', x: 4.5, y: 64, z: 0.5 },
    patchActions,
    { maxReplans: 0 },
  );

  assert.equal(patchReport.outcome, 'success', `破墙穿过并回填应成功: ${patchReport.reason ?? ''}`);
  assert.equal(patchReport.blocksDug, 2);
  assert.equal(patchReport.blocksPlaced, 2);
  assert.equal(dugPositions.length, 2);
  assert.equal(patchBackCalls.length, 2, `应回填 2 格蓝图墙体，实测 ${JSON.stringify(patchBackCalls)}`);
  assert.deepEqual(
    patchBackCalls.map((c) => c.pos),
    [
      { x: 2, y: 64, z: 0 },
      { x: 2, y: 65, z: 0 },
    ],
    '应按自底向上顺序补回破洞方块',
  );
  assert.equal(
    patchBackCalls.every((c) => c.itemNames[0] === 'oak_planks' && c.horizDist >= 1.35),
    true,
    '回填时角色水平距离该格中心必须 >= 1.35 且使用原方块名',
  );
  assert.equal(wallBot.blockAt({ x: 2, y: 64, z: 0 }).name, 'oak_planks');
  assert.equal(wallBot.blockAt({ x: 2, y: 65, z: 0 }).name, 'oak_planks');

  // 2) 补块失败（返回 ok:false 或抛异常）绝不影响主导航返回 success；且未带 patchBackOwnBlueprint 的挖掘不触发补块
  const failPatchBot = createPhysicsBot({
    position: { x: 1.5, y: 64, z: 0.5 },
    yaw: -Math.PI / 2,
    blockResolver: (x, y, z) => {
      if (y <= 63) return makeBlock121('stone', { x, y, z });
      if (x === 2 && z === 0 && (y === 64 || y === 65)) {
        return makeBlock121('oak_planks', { x, y, z });
      }
      if (x === 3 && z === 0 && y === 64) {
        return makeBlock121('dirt', { x, y, z });
      }
      return makeBlock121('air', { x, y, z });
    },
  });
  let failCallIdx = 0;
  const attemptedPositions = [];
  const failPatchReport = await executor.execute(
    failPatchBot,
    {
      status: 'success',
      totalCost: 1700,
      nodesVisited: 10,
      elapsedMs: 1,
      moves: [
        makeMove({
          kind: 'traverse',
          from: { x: 1, y: 64, z: 0 },
          to: { x: 2, y: 64, z: 0 },
          blockOps: [
            {
              kind: 'break',
              pos: { x: 2, y: 65, z: 0 },
              expectedBlockName: 'oak_planks',
              patchBackOwnBlueprint: true,
            },
            {
              kind: 'break',
              pos: { x: 2, y: 64, z: 0 },
              expectedBlockName: 'oak_planks',
              patchBackOwnBlueprint: true,
            },
          ],
        }),
        makeMove({
          kind: 'traverse',
          from: { x: 2, y: 64, z: 0 },
          to: { x: 3, y: 64, z: 0 },
          blockOps: [
            {
              kind: 'break',
              pos: { x: 3, y: 64, z: 0 },
              expectedBlockName: 'dirt',
            },
          ],
        }),
        makeMove({
          kind: 'traverse',
          from: { x: 3, y: 64, z: 0 },
          to: { x: 4, y: 64, z: 0 },
          allowOvershoot: false,
        }),
      ],
    },
    { kind: 'exact', x: 4.5, y: 64, z: 0.5 },
    defaultActions({
      digBlock: async (pos) => {
        failPatchBot.setBlock(pos, 'air');
        return { ok: true };
      },
      placeBlock: async (pos) => {
        attemptedPositions.push({ ...pos });
        failCallIdx += 1;
        if (failCallIdx === 1) {
          return { ok: false, reason: 'no_scaffold_material' };
        }
        throw new Error('simulated_place_error');
      },
    }),
    { maxReplans: 0 },
  );
  assert.equal(
    failPatchReport.outcome,
    'success',
    `补块失败或抛错绝不得导致主导航失败，实得 ${failPatchReport.outcome}: ${failPatchReport.reason ?? ''}`,
  );
  assert.equal(failPatchReport.blocksPlaced, 0);
  assert.equal(attemptedPositions.length, 2, '仅 patchBackOwnBlueprint: true 的 2 格尝试回填，未标记的 dirt 不应回填');

  // 3) 跑远 > 5.5 格时清理待回填队列且不远程调用 placeBlock
  let farTick = 0;
  const farPlaces = [];
  const farBot = {
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, onGround: true },
    setControlState() {},
    clearControlStates() {},
    async waitForTicks() {
      farTick += 1;
      if (farTick === 1) {
        farBot.entity.position = { x: 1.5, y: 64, z: 0.5 };
      } else {
        farBot.entity.position = { x: 8.5, y: 64, z: 0.5 };
      }
    },
  };
  const farReport = await executor.execute(
    farBot,
    {
      status: 'success',
      totalCost: 20,
      nodesVisited: 2,
      elapsedMs: 1,
      moves: [
        makeMove({
          kind: 'traverse',
          from: { x: 0, y: 64, z: 0 },
          to: { x: 1, y: 64, z: 0 },
          blockOps: [
            {
              kind: 'break',
              pos: { x: 1, y: 64, z: 0 },
              expectedBlockName: 'oak_planks',
              patchBackOwnBlueprint: true,
            },
          ],
        }),
        makeMove({
          kind: 'traverse',
          from: { x: 1, y: 64, z: 0 },
          to: { x: 8, y: 64, z: 0 },
          allowOvershoot: false,
        }),
      ],
    },
    { kind: 'exact', x: 8.5, y: 64, z: 0.5 },
    defaultActions({
      placeBlock: async (pos) => {
        farPlaces.push(pos);
        return { ok: true };
      },
    }),
    { maxReplans: 0 },
  );
  assert.equal(farReport.outcome, 'success');
  assert.equal(farPlaces.length, 0, '跑远 > 5.5 格时应直接清理残留队列而不再远程补块');
});

await test('step_timeout 触发 replan 时传入 reason="step_timeout" 与 exact failedStep', async () => {
  const executor = new MovementExecutor({ sliceMs: 5, graceTicks: 2 });
  const replanContexts = [];
  const bot = {
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, onGround: true },
    setControlState() {},
    clearControlStates() {},
    async waitForTicks() {
      // 原地卡住不动直到 step_timeout；一旦切到绕行计划（z=1），再步进到终点
      if (replanContexts.length > 0) {
        bot.entity.position = { x: 1.5, y: 64, z: 1.5 };
      }
    },
  };
  const failedStep = makeMove({
    kind: 'traverse',
    from: { x: 0, y: 64, z: 0 },
    to: { x: 1, y: 64, z: 0 },
    cost: 1,
  });
  const rep = await executor.execute(
    bot,
    { status: 'success', totalCost: 1, nodesVisited: 1, elapsedMs: 1, moves: [failedStep] },
    { kind: 'exact', x: 1.5, y: 64, z: 1.5 },
    defaultActions(),
    {
      maxReplans: 2,
      replan: (_curPos, ctx) => {
        replanContexts.push(ctx);
        return {
          status: 'success',
          totalCost: 2,
          nodesVisited: 2,
          elapsedMs: 1,
          moves: [
            makeMove({
              kind: 'traverse',
              from: { x: 0, y: 64, z: 0 },
              to: { x: 1, y: 64, z: 1 },
              cost: 20,
              allowOvershoot: false,
            }),
          ],
        };
      },
    },
  );
  assert.equal(rep.outcome, 'success');
  assert.equal(replanContexts.length, 1);
  assert.equal(replanContexts[0]?.reason, 'step_timeout');
  assert.deepEqual(replanContexts[0]?.failedStep?.from, { x: 0, y: 64, z: 0 });
  assert.deepEqual(replanContexts[0]?.failedStep?.to, { x: 1, y: 64, z: 0 });
});

await test('带 doorCenter 的台阶门洞 ascend 步按 doorCenter 居中并收紧 0.22 容差且不越级跳过', async () => {
  const executor = new MovementExecutor({ sliceMs: 5, graceTicks: 2 });

  // Part A: 多步计划中的非终步 ascend(doorCenter) + near 目标，验证中间步收紧到 0.22 容差而非 0.35
  let tickA = 0;
  let yawA = 0;
  const botA = {
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, onGround: true, isInWater: false },
    setControlState() {},
    clearControlStates() {},
    async look(y) {
      yawA = y;
    },
    async waitForTicks() {
      tickA += 1;
      if (tickA === 1) {
        // 距 doorCenter (1.59375, 0.5) 为 0.29375 格（>0.22 但 <0.35）：非终步 ascend+doorCenter 必须继续居中而不切到下一步
        botA.entity.position = { x: 1.30, y: 65, z: 0.5 };
      } else if (tickA === 2) {
        botA.entity.position = { x: 1.59, y: 65, z: 0.5 };
      } else if (tickA === 3) {
        botA.entity.position = { x: 2.5, y: 65, z: 0.5 };
      }
    },
  };
  let ticksOnStep1 = 0;
  const repA = await executor.execute(
    botA,
    {
      status: 'success',
      totalCost: 14,
      nodesVisited: 3,
      elapsedMs: 1,
      moves: [
        makeMove({
          kind: 'ascend',
          from: { x: 0, y: 64, z: 0 },
          to: { x: 1, y: 65, z: 0 },
          waypoint: { x: 1.59375, y: 65, z: 0.5 },
          doorCenter: { x: 1.59375, y: 65, z: 0.5 },
          allowOvershoot: false,
          blockOps: [],
        }),
        makeMove({
          kind: 'traverse',
          from: { x: 1, y: 65, z: 0 },
          to: { x: 2, y: 65, z: 0 },
          allowOvershoot: true,
        }),
      ],
    },
    { kind: 'near', x: 2.5, y: 65, z: 0.5, tolerance: 0.6 },
    defaultActions({
      checkAlive: () => {
        if (tickA <= 1) ticksOnStep1 += 1;
        return { ok: true };
      },
    }),
    { maxReplans: 0 },
  );
  assert.equal(repA.outcome, 'success');
  assert.ok(tickA >= 3, `非终步门洞 0.29 格偏差(>0.22)绝不能提前切步，tickA=${tickA}`);
  assert.ok(ticksOnStep1 >= 1);
  assert.ok(Math.abs(yawA - (-Math.PI / 2)) < 0.05, `应始终面向 doorCenter，实得 yawA=${yawA}`);

  // Part B: 门已开(blockOps=[])且第 2 步已满足时，canLookaheadSkip 仍禁止跳过带 doorCenter 的门洞步
  let tickB = 0;
  let yawLookingAtDoor = false;
  const botB = {
    entity: { position: { x: 2.5, y: 65, z: 0.5 }, yaw: 0, onGround: true, isInWater: false },
    setControlState() {},
    clearControlStates() {},
    async look(y) {
      // 从 x=2.5 朝 doorCenter x=1.59375（-X 方向）对应 yaw ≈ +PI/2
      if (Math.abs(y - Math.PI / 2) < 0.05) yawLookingAtDoor = true;
    },
    async waitForTicks() {
      tickB += 1;
      if (tickB === 1) {
        botB.entity.position = { x: 1.59, y: 65, z: 0.5 };
      } else if (tickB === 2) {
        botB.entity.position = { x: 2.5, y: 65, z: 0.5 };
      }
    },
  };
  const repB = await executor.execute(
    botB,
    {
      status: 'success',
      totalCost: 14,
      nodesVisited: 3,
      elapsedMs: 1,
      moves: [
        makeMove({
          kind: 'ascend',
          from: { x: 0, y: 64, z: 0 },
          to: { x: 1, y: 65, z: 0 },
          waypoint: { x: 1.59375, y: 65, z: 0.5 },
          doorCenter: { x: 1.59375, y: 65, z: 0.5 },
          allowOvershoot: false,
          blockOps: [],
        }),
        makeMove({
          kind: 'traverse',
          from: { x: 1, y: 65, z: 0 },
          to: { x: 2, y: 65, z: 0 },
          allowOvershoot: false,
        }),
      ],
    },
    { kind: 'exact', x: 2.5, y: 65, z: 0.5 },
    defaultActions(),
    { maxReplans: 0 },
  );
  assert.equal(repB.outcome, 'success');
  assert.equal(yawLookingAtDoor, true, '带 doorCenter 且 blockOps=[] 绝不可被 canLookaheadSkip 跳过');
  assert.ok(tickB >= 2, `禁止越级跳过后必须先后穿过 doorCenter 再完成终点步，tickB=${tickB}`);
});

await test('真实物理 ⑪：顺齐平梯(y=71..74)与延伸梯(y=71..75)上下二楼（含离梯落稳 & 顺梯回一楼）', async () => {
  const executor = new MovementExecutor({ sliceMs: 25, graceTicks: 60 });

  const buildLadderBot = (topLadderY, startPos) =>
    createPhysicsBot({
      position: startPos,
      yaw: -Math.PI / 2,
      blockResolver: (x, y, z) => {
        if (y <= 70) return makeBlock121('stone', { x, y, z });
        if (x === -1 && z === 0 && y >= 71 && y <= topLadderY) {
          return makeBlock121('stone_bricks', { x, y, z });
        }
        if (x === 0 && z === 0 && y >= 71 && y <= topLadderY) {
          return makeBlock121('ladder', { x, y, z }, { facing: 'east', waterlogged: false });
        }
        if (x >= 1 && x <= 3 && z >= -1 && z <= 1 && y === 74) {
          return makeBlock121('birch_planks', { x, y, z });
        }
        return makeBlock121('air', { x, y, z });
      },
    });

  // 1) 齐平梯 y=71..74 爬上二楼 (1,75,0)
  const flushBot = buildLadderBot(74, { x: 0.5, y: 71, z: 0.5 });
  const flushUpMoves = [
    makeMove({ kind: 'ascend', from: { x: 0, y: 71, z: 0 }, to: { x: 0, y: 72, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'ascend', from: { x: 0, y: 72, z: 0 }, to: { x: 0, y: 73, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'ascend', from: { x: 0, y: 73, z: 0 }, to: { x: 0, y: 74, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'ascend', from: { x: 0, y: 74, z: 0 }, to: { x: 1, y: 75, z: 0 }, allowOvershoot: false }),
  ];
  const flushReport = await executor.execute(
    flushBot,
    { status: 'success', totalCost: 30, nodesVisited: 4, elapsedMs: 1, moves: flushUpMoves },
    { kind: 'exact', x: 1.5, y: 75, z: 0.5 },
    defaultActions(),
    { maxReplans: 0, timeoutMs: 8000 },
  );
  assert.equal(flushReport.outcome, 'success', `齐平梯爬上二楼应一次成功: ${flushReport.reason ?? ''}`);
  assert.ok(flushBot.entity.position.y >= 74.95 && flushBot.entity.onGround, `应稳稳站上二楼 (1,75,0)，实际=${flushBot.entity.position}, onGround=${flushBot.entity.onGround}`);

  // 2) 延伸梯 y=71..75 爬上二楼 (1,75,0) 并稳稳下回一楼 (0,71,0)
  const extBot = buildLadderBot(75, { x: 0.5, y: 71, z: 0.5 });
  const extUpMoves = [
    makeMove({ kind: 'ascend', from: { x: 0, y: 71, z: 0 }, to: { x: 0, y: 72, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'ascend', from: { x: 0, y: 72, z: 0 }, to: { x: 0, y: 73, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'ascend', from: { x: 0, y: 73, z: 0 }, to: { x: 0, y: 74, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'ascend', from: { x: 0, y: 74, z: 0 }, to: { x: 0, y: 75, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'traverse', from: { x: 0, y: 75, z: 0 }, to: { x: 1, y: 75, z: 0 }, allowOvershoot: false }),
  ];
  const extUpReport = await executor.execute(
    extBot,
    { status: 'success', totalCost: 35, nodesVisited: 5, elapsedMs: 1, moves: extUpMoves },
    { kind: 'exact', x: 1.5, y: 75, z: 0.5 },
    defaultActions(),
    { maxReplans: 0, timeoutMs: 8000 },
  );
  assert.equal(extUpReport.outcome, 'success', `延伸梯爬上二楼应一次成功: ${extUpReport.reason ?? ''}`);
  assert.ok(extBot.entity.position.y >= 74.95 && extBot.entity.onGround, `延伸梯顶应站稳二楼 (1,75,0)，实际=${extBot.entity.position}`);

  const extDownMoves = [
    makeMove({ kind: 'traverse', from: { x: 1, y: 75, z: 0 }, to: { x: 0, y: 75, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'downward', from: { x: 0, y: 75, z: 0 }, to: { x: 0, y: 74, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'downward', from: { x: 0, y: 74, z: 0 }, to: { x: 0, y: 73, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'downward', from: { x: 0, y: 73, z: 0 }, to: { x: 0, y: 72, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'downward', from: { x: 0, y: 72, z: 0 }, to: { x: 0, y: 71, z: 0 }, allowOvershoot: false }),
  ];
  const extDownReport = await executor.execute(
    extBot,
    { status: 'success', totalCost: 35, nodesVisited: 5, elapsedMs: 1, moves: extDownMoves },
    { kind: 'exact', x: 0.5, y: 71, z: 0.5 },
    defaultActions(),
    { maxReplans: 0, timeoutMs: 8000 },
  );
  assert.equal(extDownReport.outcome, 'success', `顺延伸梯从二楼下回一楼应成功: ${extDownReport.reason ?? ''}`);
  assert.ok(extBot.entity.position.y <= 71.2 && extBot.entity.onGround, `顺梯下楼应落稳一楼 (0,71,0)，实际=${extBot.entity.position}`);
});

await test('19. 真实物理 ⑫：穿过关闭/已开栅栏门后自动关闭（有其他玩家在门边时跳过防夹人）', async () => {
  const executor = new MovementExecutor({ sliceMs: 25, graceTicks: 60 });

  const makeGateScenario = ({ initialOpen, otherPlayers = {} }) => {
    const bot = createPhysicsBot({
      position: { x: 0.5, y: 65, z: 0.5 },
      yaw: -Math.PI / 2,
      blockResolver: (x, y, z) => {
        if (y <= 64) return makeBlock121('grass_block', { x, y, z });
        if (x === 2 && y === 65 && (z === -1 || z === 1)) return makeBlock121('oak_fence', { x, y, z });
        if (x === 2 && y === 65 && z === 0) return makeBlock121('oak_fence_gate', { x, y, z }, { facing: 'east', open: initialOpen });
        return makeBlock121('air', { x, y, z });
      },
    });
    bot.entities = otherPlayers;
    const doorCalls = [];
    const moves = [
      makeMove({ kind: 'traverse', from: { x: 0, y: 65, z: 0 }, to: { x: 1, y: 65, z: 0 } }),
      makeMove({
        kind: 'traverse',
        from: { x: 1, y: 65, z: 0 },
        to: { x: 2, y: 65, z: 0 },
        allowOvershoot: false,
        blockOps: initialOpen ? [] : [{ kind: 'open_door', pos: { x: 2, y: 65, z: 0 }, expectedBlockName: 'oak_fence_gate', desiredOpen: true }],
      }),
      makeMove({ kind: 'traverse', from: { x: 2, y: 65, z: 0 }, to: { x: 3, y: 65, z: 0 } }),
    ];
    const actions = defaultActions({
      openDoor: async (pos, opts) => {
        const wantOpen = opts?.desiredOpen !== false;
        doorCalls.push({ pos: { ...pos }, desiredOpen: wantOpen });
        bot.setBlock(pos, 'oak_fence_gate', { facing: 'east', open: wantOpen });
        return { ok: true };
      },
    });
    return { bot, moves, actions, doorCalls };
  };

  // 19a: 关闭的栅栏门 -> 自动开门穿出后自动关门，doorsOpened 保持为 1
  const sA = makeGateScenario({ initialOpen: false });
  const rA = await executor.execute(
    sA.bot,
    { status: 'success', totalCost: 20, nodesVisited: 4, elapsedMs: 1, moves: sA.moves },
    { kind: 'exact', x: 3.5, y: 65, z: 0.5 },
    sA.actions,
    { maxReplans: 0, timeoutMs: 6000 },
  );
  assert.equal(rA.outcome, 'success');
  assert.equal(rA.doorsOpened, 1, '自动回关栅栏门不应重复计入 doorsOpened');
  assert.equal(sA.doorCalls.length, 2, `19a 应开一次再关一次，实际=${JSON.stringify(sA.doorCalls)}`);
  assert.equal(sA.doorCalls[0].desiredOpen, true);
  assert.equal(sA.doorCalls[1].desiredOpen, false);
  assert.equal(sA.bot.blockAt({ x: 2, y: 65, z: 0 }).getProperties().open, false, '穿出后栅栏门应已恢复关闭');

  // 19b: 原先已打开的栅栏门且无人靠近 -> 穿出后自动关门
  const sB = makeGateScenario({ initialOpen: true });
  const rB = await executor.execute(
    sB.bot,
    { status: 'success', totalCost: 16, nodesVisited: 4, elapsedMs: 1, moves: sB.moves },
    { kind: 'exact', x: 3.5, y: 65, z: 0.5 },
    sB.actions,
    { maxReplans: 0, timeoutMs: 6000 },
  );
  assert.equal(rB.outcome, 'success');
  assert.equal(sB.doorCalls.length, 1, `19b 穿过已打开的栅栏门后应自动关门，实际=${JSON.stringify(sB.doorCalls)}`);
  assert.equal(sB.doorCalls[0].desiredOpen, false);
  assert.equal(sB.bot.blockAt({ x: 2, y: 65, z: 0 }).getProperties().open, false);

  // 19c: 原先已打开的栅栏门且 2.5 格内有其他玩家 -> 跳过自动关门防夹人
  const sC = makeGateScenario({
    initialOpen: true,
    otherPlayers: {
      p1: { id: 99, type: 'player', username: 'IriskaDev', position: new Vec3(2.5, 65, 2.2) },
    },
  });
  const rC = await executor.execute(
    sC.bot,
    { status: 'success', totalCost: 16, nodesVisited: 4, elapsedMs: 1, moves: sC.moves },
    { kind: 'exact', x: 3.5, y: 65, z: 0.5 },
    sC.actions,
    { maxReplans: 0, timeoutMs: 6000 },
  );
  assert.equal(rC.outcome, 'success');
  assert.equal(sC.doorCalls.length, 0, '其他玩家在门边 2.5 格内时应跳过自动关门，避免夹人');
  assert.equal(sC.bot.blockAt({ x: 2, y: 65, z: 0 }).getProperties().open, true);

  // 19d: 同伴结伴出门：前一个伙伴已走出目标侧（x=3.9, 距门心 1.4m），后者穿出后应顺手关门；若后者仍在出发侧（x=1.5）则先保持开启
  const sDWait = makeGateScenario({
    initialOpen: true,
    otherPlayers: {
      pTrail: { id: 100, type: 'player', username: 'DeepSeekChan', position: new Vec3(1.5, 65, 0.5) },
    },
  });
  const rDWait = await executor.execute(
    sDWait.bot,
    { status: 'success', totalCost: 16, nodesVisited: 4, elapsedMs: 1, moves: sDWait.moves },
    { kind: 'exact', x: 3.5, y: 65, z: 0.5 },
    sDWait.actions,
    { maxReplans: 0, timeoutMs: 6000 },
  );
  assert.equal(rDWait.outcome, 'success');
  assert.equal(sDWait.doorCalls.length, 0, '同伴仍在出发侧等待穿过时应保持栅栏门开启');
  assert.equal(sDWait.bot.blockAt({ x: 2, y: 65, z: 0 }).getProperties().open, true);

  const sDClose = makeGateScenario({
    initialOpen: true,
    otherPlayers: {
      pAhead: { id: 101, type: 'player', username: 'Jiminai', position: new Vec3(3.9, 65, 0.5) },
    },
  });
  const rDClose = await executor.execute(
    sDClose.bot,
    { status: 'success', totalCost: 16, nodesVisited: 4, elapsedMs: 1, moves: sDClose.moves },
    { kind: 'exact', x: 3.5, y: 65, z: 0.5 },
    sDClose.actions,
    { maxReplans: 0, timeoutMs: 6000 },
  );
  assert.equal(rDClose.outcome, 'success');
  assert.equal(sDClose.doorCalls.length, 1, '前方同伴已离开门框来到目标侧时，最后穿过的同伴应顺手关门');
  assert.equal(sDClose.doorCalls[0].desiredOpen, false);
  assert.equal(sDClose.bot.blockAt({ x: 2, y: 65, z: 0 }).getProperties().open, false);

  // 19e: 起步邻格有自身此前用 interact_block 打开的栅栏门 -> 走开时应自动关回
  const sE = makeGateScenario({ initialOpen: true });
  const adjMoves = [
    makeMove({ kind: 'traverse', from: { x: 0, y: 65, z: 0 }, to: { x: 0, y: 65, z: 1 } }),
    makeMove({ kind: 'traverse', from: { x: 0, y: 65, z: 1 }, to: { x: 0, y: 65, z: 2 }, allowOvershoot: false }),
  ];
  const rE = await executor.execute(
    sE.bot,
    { status: 'success', totalCost: 10, nodesVisited: 3, elapsedMs: 1, moves: adjMoves },
    { kind: 'exact', x: 0.5, y: 65, z: 2.5 },
    {
      ...sE.actions,
      isSelfOpenedGate: (p) => p.x === 2 && p.y === 65 && p.z === 0,
    },
    { maxReplans: 0, timeoutMs: 6000 },
  );
  // (2,65,0) 距 (0,65,0) 为 2 格不属正交邻格；改用起点正邻格 (1,65,0) 测一次
  assert.equal(rE.outcome, 'success');
  const sEAdj = makeGateScenario({
    initialOpen: false,
    otherPlayers: {},
  });
  const adjBot = createPhysicsBot({
    position: { x: 1.5, y: 65, z: 0.5 },
    yaw: Math.PI,
    blockResolver: (x, y, z) => {
      if (y <= 64) return makeBlock121('grass_block', { x, y, z });
      if (x === 2 && y === 65 && z === 0) return makeBlock121('oak_fence_gate', { x, y, z }, { facing: 'east', open: true });
      return makeBlock121('air', { x, y, z });
    },
  });
  const adjCalls = [];
  const rEAdj = await executor.execute(
    adjBot,
    { status: 'success', totalCost: 10, nodesVisited: 3, elapsedMs: 1, moves: [
      makeMove({ kind: 'traverse', from: { x: 1, y: 65, z: 0 }, to: { x: 0, y: 65, z: 0 }, allowOvershoot: false }),
    ] },
    { kind: 'exact', x: 0.5, y: 65, z: 0.5 },
    {
      ...sEAdj.actions,
      openDoor: async (pos, opts) => {
        adjCalls.push({ pos, desiredOpen: opts?.desiredOpen ?? true });
        adjBot.setBlock(pos, 'oak_fence_gate', { facing: 'east', open: opts?.desiredOpen ?? true });
        return { ok: true };
      },
      isSelfOpenedGate: (p) => p.x === 2 && p.y === 65 && p.z === 0,
    },
    { maxReplans: 0, timeoutMs: 6000 },
  );
  assert.equal(rEAdj.outcome, 'success');
  assert.equal(adjCalls.length, 1, '起步邻格自身打开的栅栏门离开时应自动关闭');
  assert.equal(adjCalls[0].desiredOpen, false);
});

await test('20. checkTargetShiftReplan 在行进中途无急刹切换新路径，无多余 clearControlStates', async () => {
  const executor = new MovementExecutor({ sliceMs: 25, graceTicks: 60 });
  const bot = createPhysicsBot({
    position: { x: 0.5, y: 65, z: 0.5 },
    yaw: -Math.PI / 2,
    blockResolver: (x, y, z) => (y <= 64 ? makeBlock121('grass_block', { x, y, z }) : makeBlock121('air', { x, y, z })),
  });
  let shifted = false;
  let clearCallsDuringMove = 0;
  const origClear = bot.clearControlStates;
  bot.clearControlStates = () => {
    clearCallsDuringMove += 1;
    origClear();
  };
  const initialMoves = [
    makeMove({ kind: 'traverse', from: { x: 0, y: 65, z: 0 }, to: { x: 1, y: 65, z: 0 } }),
    makeMove({ kind: 'traverse', from: { x: 1, y: 65, z: 0 }, to: { x: 2, y: 65, z: 0 } }),
    makeMove({ kind: 'traverse', from: { x: 2, y: 65, z: 0 }, to: { x: 3, y: 65, z: 0 }, allowOvershoot: false }),
  ];
  let clearCallsBeforeSwitch = 0;
  const rep = await executor.execute(
    bot,
    { status: 'success', totalCost: 15, nodesVisited: 4, elapsedMs: 1, moves: initialMoves },
    { kind: 'exact', x: 3.5, y: 65, z: 0.5 },
    defaultActions(),
    {
      maxReplans: 0,
      timeoutMs: 6000,
      checkTargetShiftReplan: (curPos) => {
        if (!shifted && curPos.x >= 1.2) {
          shifted = true;
          clearCallsBeforeSwitch = clearCallsDuringMove;
          return {
            goal: { kind: 'exact', x: 2.5, y: 65, z: 2.5 },
            plan: {
              status: 'success',
              totalCost: 14,
              nodesVisited: 3,
              elapsedMs: 1,
              moves: [
                makeMove({ kind: 'traverse', from: { x: 1, y: 65, z: 0 }, to: { x: 2, y: 65, z: 0 } }),
                makeMove({ kind: 'traverse', from: { x: 2, y: 65, z: 0 }, to: { x: 2, y: 65, z: 1 } }),
                makeMove({ kind: 'traverse', from: { x: 2, y: 65, z: 1 }, to: { x: 2, y: 65, z: 2 }, allowOvershoot: false }),
              ],
            },
          };
        }
        return null;
      },
    },
  );
  assert.equal(rep.outcome, 'success', `热切换新路径应到达新目标: ${rep.reason ?? ''}`);
  assert.equal(shifted, true);
  assert.equal(clearCallsBeforeSwitch, 0, 'checkTargetShiftReplan 切换前及切换瞬间不得调用 clearControlStates 急刹');
  assert.ok(Math.hypot(bot.entity.position.x - 2.5, bot.entity.position.z - 2.5) <= 0.65, `应抵达新终点 (2.5,65,2.5)，实际=${bot.entity.position}`);
});

await test('21. 竹脚手架(scaffolding)执行器：登顶门槛 >= step.to.y - 0.005、潜行下降开 sneak、站顶不误触 sneak/jump', async () => {
  const executor = new MovementExecutor({ sliceMs: 20, graceTicks: 60 });

  const makeMockVerticalBot = ({ startPos, blockAt }) => {
    const controls = Object.fromEntries(ALL_CONTROLS.map((k) => [k, false]));
    const sneakSnapshots = [];
    const jumpSnapshots = [];
    let tickCount = 0;
    const bot = {
      entity: {
        position: new Vec3(startPos.x, startPos.y, startPos.z),
        velocity: new Vec3(0, 0, 0),
        yaw: -Math.PI / 2,
        pitch: 0,
        onGround: true,
        isInWater: false,
      },
      blockAt,
      setControlState(name, val) {
        controls[name] = Boolean(val);
      },
      clearControlStates() {
        for (const k of ALL_CONTROLS) controls[k] = false;
      },
      async waitForTicks(n = 1) {
        for (let i = 0; i < n; i += 1) {
          tickCount += 1;
          sneakSnapshots.push({ tick: tickCount, y: bot.entity.position.y, x: bot.entity.position.x, sneak: controls.sneak });
          jumpSnapshots.push({ tick: tickCount, y: bot.entity.position.y, x: bot.entity.position.x, jump: controls.jump });
          if (controls.jump) {
            bot.entity.position = new Vec3(bot.entity.position.x, bot.entity.position.y + 0.03, bot.entity.position.z);
            bot.entity.onGround = false;
          } else if (controls.sneak && Math.floor(bot.entity.position.y) >= 65) {
            const curCell = blockAt(bot.entity.position);
            const belowCell = blockAt(new Vec3(bot.entity.position.x, bot.entity.position.y - 0.1, bot.entity.position.z));
            if (curCell?.name === 'scaffolding' || belowCell?.name === 'scaffolding') {
              bot.entity.position = new Vec3(bot.entity.position.x, Math.max(65, bot.entity.position.y - 0.12), bot.entity.position.z);
            }
          }
          if (controls.forward) {
            bot.entity.position = new Vec3(bot.entity.position.x + 0.12, bot.entity.position.y, bot.entity.position.z);
          }
          if (bot.entity.position.y >= 67.995 && !controls.sneak && !controls.jump) {
            bot.entity.onGround = true;
          }
        }
      },
    };
    return { bot, sneakSnapshots, jumpSnapshots };
  };

  const scafBlockAt = (pos) => {
    const x = Math.floor(pos.x);
    const y = Math.floor(pos.y);
    const z = Math.floor(pos.z);
    if (y <= 64) return makeBlock121('stone', { x, y, z });
    if (x === 0 && z === 0 && y >= 65 && y <= 67) return makeBlock121('scaffolding', { x, y, z }, { waterlogged: false });
    if (x === 1 && z === 0 && y === 67) return makeBlock121('stone', { x, y, z });
    return makeBlock121('air', { x, y, z });
  };

  // 21a. 从脚手架顶部 (0,67,0) 爬上顶面 (0,68,0)：在 y=67.95 时未达门槛不得提前结束，必须跳上 >= 67.995 才算完成
  {
    const { bot, sneakSnapshots } = makeMockVerticalBot({ startPos: { x: 0.5, y: 67.93, z: 0.5 }, blockAt: scafBlockAt });
    const rep = await executor.execute(
      bot,
      {
        status: 'success',
        totalCost: 8,
        nodesVisited: 1,
        elapsedMs: 1,
        moves: [makeMove({ kind: 'ascend', from: { x: 0, y: 67, z: 0 }, to: { x: 0, y: 68, z: 0 }, allowOvershoot: false })],
      },
      { kind: 'exact', x: 0.5, y: 68, z: 0.5 },
      defaultActions(),
      { maxReplans: 0, timeoutMs: 4000 },
    );
    assert.equal(rep.outcome, 'success');
    assert.ok(bot.entity.position.y >= 67.995, `离开脚手架顶端必须高于 67.995 顶碰撞面才判成功，实际=${bot.entity.position.y}`);
    assert.equal(sneakSnapshots.some((s) => s.sneak), false, '爬上脚手架顶端过程不得触发 sneak');
  }

  // 21b. 垂直沿脚手架 downward 下降必须按住 sneak=true（与梯子 sneak=false 严格区分）
  {
    const { bot, sneakSnapshots } = makeMockVerticalBot({ startPos: { x: 0.5, y: 68, z: 0.5 }, blockAt: scafBlockAt });
    const downMoves = [
      makeMove({ kind: 'downward', from: { x: 0, y: 68, z: 0 }, to: { x: 0, y: 67, z: 0 }, allowOvershoot: false }),
      makeMove({ kind: 'downward', from: { x: 0, y: 67, z: 0 }, to: { x: 0, y: 66, z: 0 }, allowOvershoot: false }),
      makeMove({ kind: 'downward', from: { x: 0, y: 66, z: 0 }, to: { x: 0, y: 65, z: 0 }, allowOvershoot: false }),
    ];
    const downRep = await executor.execute(
      bot,
      { status: 'success', totalCost: 20, nodesVisited: 3, elapsedMs: 1, moves: downMoves },
      { kind: 'exact', x: 0.5, y: 65, z: 0.5 },
      defaultActions(),
      { maxReplans: 0, timeoutMs: 4000 },
    );
    assert.equal(downRep.outcome, 'success', `竹脚手架潜行下降应成功: ${downRep.reason ?? ''}`);
    assert.ok(sneakSnapshots.some((s) => s.sneak === true), '沿竹脚手架 downward 下降时必须持续按住 sneak=true');

    // 对比：普通梯子 downward 保持 sneak=false
    const ladderOnlyAt = (pos) => {
      const x = Math.floor(pos.x);
      const y = Math.floor(pos.y);
      const z = Math.floor(pos.z);
      if (y <= 64) return makeBlock121('stone', { x, y, z });
      if (x === 0 && z === 0 && y >= 65 && y <= 67) return makeBlock121('ladder', { x, y, z }, { facing: 'east', waterlogged: false });
      return makeBlock121('air', { x, y, z });
    };
    const { bot: lBot, sneakSnapshots: lSneak } = makeMockVerticalBot({ startPos: { x: 0.5, y: 67, z: 0.5 }, blockAt: ladderOnlyAt });
    await lBot.waitForTicks(1);
    lBot.waitForTicks = async () => {
      lBot.entity.position = new Vec3(0.5, 65, 0.5);
      lBot.entity.onGround = true;
    };
    const origSetL = lBot.setControlState;
    const lSneakRecorded = [];
    lBot.setControlState = (n, v) => {
      if (n === 'sneak') lSneakRecorded.push(Boolean(v));
      origSetL(n, v);
    };
    await executor.execute(
      lBot,
      { status: 'success', totalCost: 8, nodesVisited: 1, elapsedMs: 1, moves: [makeMove({ kind: 'downward', from: { x: 0, y: 67, z: 0 }, to: { x: 0, y: 65, z: 0 }, allowOvershoot: false })] },
      { kind: 'exact', x: 0.5, y: 65, z: 0.5 },
      defaultActions(),
      { maxReplans: 0, timeoutMs: 2000 },
    );
    assert.equal(lSneakRecorded.some((v) => v === true), false, '梯子 downward 下降不得按 sneak');
  }

  // 21c. 站在竹脚手架顶端 horizontal traverse 走上邻接实心块时（且紧邻深坑），绝不误按 sneak 下沉也绝不误按 jump
  {
    const { bot, sneakSnapshots, jumpSnapshots } = makeMockVerticalBot({ startPos: { x: 0.25, y: 68, z: 0.5 }, blockAt: scafBlockAt });
    const travRep = await executor.execute(
      bot,
      {
        status: 'success',
        totalCost: 8,
        nodesVisited: 1,
        elapsedMs: 1,
        moves: [makeMove({ kind: 'traverse', from: { x: 0, y: 68, z: 0 }, to: { x: 1, y: 68, z: 0 }, allowOvershoot: false })],
      },
      { kind: 'exact', x: 1.5, y: 68, z: 0.5 },
      defaultActions(),
      { maxReplans: 0, timeoutMs: 4000 },
    );
    assert.equal(travRep.outcome, 'success');
    assert.equal(
      sneakSnapshots.filter((s) => s.x < 1.3).some((s) => s.sneak),
      false,
      '站在脚手架顶或碰撞箱仍压着脚手架边沿走动时不得误按 sneak 下沉',
    );
    assert.equal(jumpSnapshots.some((s) => s.jump), false, '站在脚手架实顶面平走离开时不得误按 jump');
  }

  // 21d. 直接停在脚手架顶面居中微调 (needsFineCenter)，也绝不误按 sneak 下沉
  {
    const { bot, sneakSnapshots } = makeMockVerticalBot({ startPos: { x: 0.32, y: 68, z: 0.5 }, blockAt: scafBlockAt });
    const centerRep = await executor.execute(
      bot,
      {
        status: 'success',
        totalCost: 6,
        nodesVisited: 1,
        elapsedMs: 1,
        moves: [makeMove({ kind: 'traverse', from: { x: 0, y: 68, z: 0 }, to: { x: 0, y: 68, z: 0 }, allowOvershoot: false })],
      },
      { kind: 'exact', x: 0.5, y: 68, z: 0.5 },
      defaultActions(),
      { maxReplans: 0, timeoutMs: 4000 },
    );
    assert.equal(centerRep.outcome, 'success');
    assert.equal(sneakSnapshots.some((s) => s.sneak), false, '在脚手架顶端居中停步不得触发 sneak 下沉');
  }
});

// ---------------------------------------------------------------------------
// 22. 真实 prismarine-physics MC 1.21.1 竹脚手架攀爬、停顶与潜行下降端到端测试
// ---------------------------------------------------------------------------
await test('22. 真实 prismarine-physics 1.21.1 + installScaffoldingPhysicsPatch：走入竹脚手架、爬顶、踏屋顶及潜行降落', async () => {
  const executor = new MovementExecutor({ sliceMs: 50, graceTicks: 60 });

  const scaffoldWorld = (x, y, z) => {
    if (y <= 64) return makeBlock121('stone', { x, y, z });
    if (x === 0 && z === 0 && y >= 65 && y <= 67) {
      return makeBlock121('scaffolding', { x, y, z }, { bottom: false, distance: 0, waterlogged: false });
    }
    if (x === 1 && z === 0 && y === 67) {
      return makeBlock121('stone', { x, y, z });
    }
    return makeBlock121('air', { x, y, z });
  };

  // 22d 对照：确认 1.21.1 原版 scaffolding 的静态 shapes 非空（未打补丁时会被外圈腿柱挡住无法走进柱体）
  const rawScaff = makeBlock121('scaffolding', { x: 0, y: 65, z: 0 }, { bottom: false, distance: 0, waterlogged: false });
  assert.ok(Array.isArray(rawScaff.shapes) && rawScaff.shapes.length > 0, 'MC 1.21.1 原版 scaffolding shapes 应非空');

  // 22a: 从地面 (0.5,65,1.5) 走入脚手架柱 -> 攀爬至顶 -> 翻上 y=68 顶面 -> 横踏上 y=68 相邻平台 (1.5,68,0.5)
  {
    const bot = createPhysicsBot({
      position: { x: 0.5, y: 65, z: 1.5 },
      yaw: 0,
      blockResolver: scaffoldWorld,
    });
    installScaffoldingPhysicsPatch(bot);

    const climbAndStepPlan = {
      status: 'success',
      totalCost: 24,
      nodesVisited: 6,
      elapsedMs: 1,
      moves: [
        makeMove({ kind: 'traverse', from: { x: 0, y: 65, z: 1 }, to: { x: 0, y: 65, z: 0 }, allowOvershoot: false }),
        makeMove({ kind: 'ascend', from: { x: 0, y: 65, z: 0 }, to: { x: 0, y: 66, z: 0 }, allowOvershoot: false }),
        makeMove({ kind: 'ascend', from: { x: 0, y: 66, z: 0 }, to: { x: 0, y: 67, z: 0 }, allowOvershoot: false }),
        makeMove({ kind: 'ascend', from: { x: 0, y: 67, z: 0 }, to: { x: 0, y: 68, z: 0 }, allowOvershoot: false }),
        makeMove({ kind: 'traverse', from: { x: 0, y: 68, z: 0 }, to: { x: 1, y: 68, z: 0 }, allowOvershoot: false }),
      ],
    };
    const rep = await executor.execute(
      bot,
      climbAndStepPlan,
      { kind: 'exact', x: 1.5, y: 68, z: 0.5 },
      defaultActions(),
      { maxReplans: 0, timeoutMs: 8000 },
    );
    assert.equal(rep.outcome, 'success', `真实物理攀爬竹脚手架踏上平台应成功，实际: ${JSON.stringify(rep)} pos=${JSON.stringify(bot.entity.position)}`);
    assert.ok(Math.abs(bot.entity.position.x - 1.5) <= 0.35 && Math.abs(bot.entity.position.y - 68) <= 0.1);
    assert.equal(bot.entity.onGround, true);
  }

  // 22b: 直接停在脚手架顶端 (0.5,68,0.5)，松键等待 5 ticks 后不得掉回柱内
  {
    const bot = createPhysicsBot({
      position: { x: 0.5, y: 65, z: 1.5 },
      yaw: 0,
      blockResolver: scaffoldWorld,
    });
    installScaffoldingPhysicsPatch(bot);

    const climbTopPlan = {
      status: 'success',
      totalCost: 20,
      nodesVisited: 5,
      elapsedMs: 1,
      moves: [
        makeMove({ kind: 'traverse', from: { x: 0, y: 65, z: 1 }, to: { x: 0, y: 65, z: 0 }, allowOvershoot: false }),
        makeMove({ kind: 'ascend', from: { x: 0, y: 65, z: 0 }, to: { x: 0, y: 66, z: 0 }, allowOvershoot: false }),
        makeMove({ kind: 'ascend', from: { x: 0, y: 66, z: 0 }, to: { x: 0, y: 67, z: 0 }, allowOvershoot: false }),
        makeMove({ kind: 'ascend', from: { x: 0, y: 67, z: 0 }, to: { x: 0, y: 68, z: 0 }, allowOvershoot: false }),
      ],
    };
    const topRep = await executor.execute(
      bot,
      climbTopPlan,
      { kind: 'exact', x: 0.5, y: 68, z: 0.5 },
      defaultActions(),
      { maxReplans: 0, timeoutMs: 8000 },
    );
    assert.equal(topRep.outcome, 'success', `攀爬至竹脚手架顶端应成功，实际: ${JSON.stringify(topRep)} pos=${JSON.stringify(bot.entity.position)}`);
    await bot.waitForTicks(5);
    assert.ok(bot.entity.position.y >= 67.999, `站稳脚手架顶端后 5 ticks 不得下沉，实际 y=${bot.entity.position.y}`);
    assert.equal(bot.entity.onGround, true);
  }

  // 22c: 从脚手架顶端 (0.5,68,0.5) 潜行向下穿过脚手架直达地面 (0.5,65,0.5)
  {
    const bot = createPhysicsBot({
      position: { x: 0.5, y: 68, z: 0.5 },
      yaw: 0,
      blockResolver: scaffoldWorld,
    });
    installScaffoldingPhysicsPatch(bot);
    await bot.waitForTicks(1);

    const descendPlan = {
      status: 'success',
      totalCost: 15,
      nodesVisited: 3,
      elapsedMs: 1,
      moves: [
        makeMove({ kind: 'downward', from: { x: 0, y: 68, z: 0 }, to: { x: 0, y: 67, z: 0 }, allowOvershoot: false }),
        makeMove({ kind: 'downward', from: { x: 0, y: 67, z: 0 }, to: { x: 0, y: 66, z: 0 }, allowOvershoot: false }),
        makeMove({ kind: 'downward', from: { x: 0, y: 66, z: 0 }, to: { x: 0, y: 65, z: 0 }, allowOvershoot: false }),
      ],
    };
    const descRep = await executor.execute(
      bot,
      descendPlan,
      { kind: 'exact', x: 0.5, y: 65, z: 0.5 },
      defaultActions(),
      { maxReplans: 0, timeoutMs: 8000 },
    );
    assert.equal(descRep.outcome, 'success', `真实物理潜行降落竹脚手架应成功，实际: ${JSON.stringify(descRep)} pos=${JSON.stringify(bot.entity.position)}`);
    assert.ok(Math.abs(bot.entity.position.y - 65) <= 0.05 && bot.entity.onGround === true);
  }
});

// ---------------------------------------------------------------------------
// 23. 连续平地/缓坡/45°斜直切换丝滑疾跑（无每格脉冲断跑），急弯与深崖安全收速
// ---------------------------------------------------------------------------
await test('23. 连续平地/缓坡/45°斜直切换保持丝滑连贯疾跑，无每格脉冲断跑，且急弯与深崖仍安全收速', async () => {
  const executor = new MovementExecutor({ sliceMs: 25, graceTicks: 60 });

  // 23a. 8 格平坦草地直跑：中间段 (x ∈ [1.2, 5.5]) 应全程保持 sprint=true，0 次脉冲断跑
  {
    const flatBot = createPhysicsBot({
      position: { x: 0.5, y: 64, z: 0.5 },
      yaw: -Math.PI / 2,
      blockResolver: (_x, y, _z) => makeBlock121(y <= 63 ? 'grass_block' : 'air', { x: _x, y, z: _z }),
    });
    const sprintEvents = [];
    const origSet = flatBot.setControlState.bind(flatBot);
    flatBot.setControlState = (ctrl, val) => {
      if (ctrl === 'sprint') {
        sprintEvents.push({ x: flatBot.entity.position.x, val: Boolean(val) });
      }
      origSet(ctrl, val);
    };
    const moves = [];
    for (let x = 0; x < 8; x += 1) {
      moves.push(makeMove({ kind: 'traverse', from: { x, y: 64, z: 0 }, to: { x: x + 1, y: 64, z: 0 }, allowOvershoot: true }));
    }
    const rep = await executor.execute(
      flatBot,
      { status: 'success', totalCost: 40, nodesVisited: 8, elapsedMs: 1, moves },
      { kind: 'near', x: 8.5, y: 64, z: 0.5, tolerance: 0.8 },
      defaultActions(),
      { maxReplans: 0, timeoutMs: 8000 },
    );
    assert.equal(rep.outcome, 'success', JSON.stringify(rep));
    assert.equal(rep.completedMoves, 8);
    const midEvents = sprintEvents.filter((e) => e.x >= 1.2 && e.x <= 5.5);
    assert.ok(midEvents.length > 0 && midEvents.every((e) => e.val === true), `平地中段不应脉冲断跑: ${JSON.stringify(midEvents)}`);
  }

  // 23b. 开阔 1 格缓坡起伏：(0,65,0)->(1,65,0)->(2,64,0) descend->(3,64,0)->(4,65,0) ascend->(5..7,65,0)
  {
    const hillBot = createPhysicsBot({
      position: { x: 0.5, y: 65, z: 0.5 },
      yaw: -Math.PI / 2,
      blockResolver: (x, y, _z) => {
        const floorY = x === 2 || x === 3 ? 63 : 64;
        return makeBlock121(y <= floorY ? 'grass_block' : 'air', { x, y, z: _z });
      },
    });
    const sprintEvents = [];
    const origSet = hillBot.setControlState.bind(hillBot);
    hillBot.setControlState = (ctrl, val) => {
      if (ctrl === 'sprint') {
        sprintEvents.push({ x: hillBot.entity.position.x, val: Boolean(val) });
      }
      origSet(ctrl, val);
    };
    const moves = [
      makeMove({ kind: 'traverse', from: { x: 0, y: 65, z: 0 }, to: { x: 1, y: 65, z: 0 }, allowOvershoot: true }),
      makeMove({ kind: 'descend', from: { x: 1, y: 65, z: 0 }, to: { x: 2, y: 64, z: 0 }, allowOvershoot: false }),
      makeMove({ kind: 'traverse', from: { x: 2, y: 64, z: 0 }, to: { x: 3, y: 64, z: 0 }, allowOvershoot: true }),
      makeMove({ kind: 'ascend', from: { x: 3, y: 64, z: 0 }, to: { x: 4, y: 65, z: 0 }, allowOvershoot: false }),
      makeMove({ kind: 'traverse', from: { x: 4, y: 65, z: 0 }, to: { x: 5, y: 65, z: 0 }, allowOvershoot: true }),
      makeMove({ kind: 'traverse', from: { x: 5, y: 65, z: 0 }, to: { x: 6, y: 65, z: 0 }, allowOvershoot: true }),
      makeMove({ kind: 'traverse', from: { x: 6, y: 65, z: 0 }, to: { x: 7, y: 65, z: 0 }, allowOvershoot: true }),
    ];
    const rep = await executor.execute(
      hillBot,
      { status: 'success', totalCost: 42, nodesVisited: 7, elapsedMs: 1, moves },
      { kind: 'near', x: 7.5, y: 65, z: 0.5, tolerance: 0.8 },
      defaultActions(),
      { maxReplans: 0, timeoutMs: 8000 },
    );
    assert.equal(rep.outcome, 'success', JSON.stringify(rep));
    const slopeEvents = sprintEvents.filter((e) => e.x >= 1.5 && e.x <= 4.5);
    assert.ok(slopeEvents.length > 0 && slopeEvents.every((e) => e.val === true), `1格开阔缓坡上下应保持连贯疾跑: ${JSON.stringify(slopeEvents)}`);
  }

  // 23c. 45° 斜直切换：中间过渡不得误松 forward
  {
    const diagBot = createPhysicsBot({
      position: { x: 0.5, y: 64, z: 0.5 },
      yaw: -Math.PI / 2,
      blockResolver: (_x, y, _z) => makeBlock121(y <= 63 ? 'grass_block' : 'air', { x: _x, y, z: _z }),
    });
    const forwardEvents = [];
    const origSet = diagBot.setControlState.bind(diagBot);
    diagBot.setControlState = (ctrl, val) => {
      if (ctrl === 'forward') {
        forwardEvents.push({ x: diagBot.entity.position.x, val: Boolean(val) });
      }
      origSet(ctrl, val);
    };
    const moves = [
      makeMove({ kind: 'traverse', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 }, allowOvershoot: true }),
      makeMove({ kind: 'diagonal', from: { x: 1, y: 64, z: 0 }, to: { x: 2, y: 64, z: 1 }, allowOvershoot: true }),
      makeMove({ kind: 'diagonal', from: { x: 2, y: 64, z: 1 }, to: { x: 3, y: 64, z: 2 }, allowOvershoot: true }),
      makeMove({ kind: 'traverse', from: { x: 3, y: 64, z: 2 }, to: { x: 4, y: 64, z: 2 }, allowOvershoot: true }),
      makeMove({ kind: 'traverse', from: { x: 4, y: 64, z: 2 }, to: { x: 5, y: 64, z: 2 }, allowOvershoot: true }),
      makeMove({ kind: 'traverse', from: { x: 5, y: 64, z: 2 }, to: { x: 6, y: 64, z: 2 }, allowOvershoot: true }),
    ];
    const rep = await executor.execute(
      diagBot,
      { status: 'success', totalCost: 36, nodesVisited: 6, elapsedMs: 1, moves },
      { kind: 'near', x: 6.5, y: 64, z: 2.5, tolerance: 0.8 },
      defaultActions(),
      { maxReplans: 0, timeoutMs: 8000 },
    );
    assert.equal(rep.outcome, 'success', JSON.stringify(rep));
    const midFwd = forwardEvents.filter((e) => e.x >= 0.8 && e.x <= 4.0);
    assert.ok(midFwd.length > 0 && midFwd.every((e) => e.val === true), `45°斜直切换不应松 forward 急刹: ${JSON.stringify(midFwd)}`);
  }

  // 23d. 90° 急拐弯：入弯前必须收掉 sprint
  {
    const turnBot = createPhysicsBot({
      position: { x: 0.5, y: 64, z: 0.5 },
      yaw: -Math.PI / 2,
      blockResolver: (_x, y, _z) => makeBlock121(y <= 63 ? 'grass_block' : 'air', { x: _x, y, z: _z }),
    });
    const sprintAtCorner = [];
    const origSet = turnBot.setControlState.bind(turnBot);
    turnBot.setControlState = (ctrl, val) => {
      if (ctrl === 'sprint' && turnBot.entity.position.x >= 2.2 && turnBot.entity.position.z <= 1.2) {
        sprintAtCorner.push(Boolean(val));
      }
      origSet(ctrl, val);
    };
    const moves = [
      makeMove({ kind: 'traverse', from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 0 }, allowOvershoot: true }),
      makeMove({ kind: 'traverse', from: { x: 1, y: 64, z: 0 }, to: { x: 2, y: 64, z: 0 }, allowOvershoot: true }),
      makeMove({ kind: 'traverse', from: { x: 2, y: 64, z: 0 }, to: { x: 3, y: 64, z: 0 }, allowOvershoot: true }),
      makeMove({ kind: 'traverse', from: { x: 3, y: 64, z: 0 }, to: { x: 3, y: 64, z: 1 }, allowOvershoot: true }),
      makeMove({ kind: 'traverse', from: { x: 3, y: 64, z: 1 }, to: { x: 3, y: 64, z: 2 }, allowOvershoot: true }),
      makeMove({ kind: 'traverse', from: { x: 3, y: 64, z: 2 }, to: { x: 3, y: 64, z: 3 }, allowOvershoot: true }),
    ];
    const rep = await executor.execute(
      turnBot,
      { status: 'success', totalCost: 36, nodesVisited: 6, elapsedMs: 1, moves },
      { kind: 'near', x: 3.5, y: 64, z: 3.5, tolerance: 0.8 },
      defaultActions(),
      { maxReplans: 0, timeoutMs: 8000 },
    );
    assert.equal(rep.outcome, 'success', JSON.stringify(rep));
    assert.ok(sprintAtCorner.includes(false), `90° 急拐弯入弯前应关闭 sprint: ${JSON.stringify(sprintAtCorner)}`);
  }
});

await test('24. 真实 prismarine-physics 1.21.1 封闭 1x1 梯子井：下滑不反向上飘 + 井底平走退出不误按 jump 飙升', async () => {
  const executor = new MovementExecutor({ sliceMs: 25, graceTicks: 60 });
  const shaftBot = createPhysicsBot({
    position: { x: 0.62, y: 76, z: 0.5 },
    blockResolver: (x, y, z) => {
      if (y <= 70) return makeBlock121('stone', { x, y, z });
      // 四面封闭的 1x1 梯子井 (x=0, z=0, y=71..76)，西墙贴东向梯子，仅井底南侧 (0,71..72,1) 开出口
      if (x === 0 && z === 0 && y >= 71 && y <= 76) {
        return makeBlock121('ladder', { x, y, z }, { facing: 'east', waterlogged: false });
      }
      if (
        (x === -1 && z === 0 && y >= 71 && y <= 77) ||
        (x === 1 && z === 0 && y >= 71 && y <= 77) ||
        (x === 0 && z === -1 && y >= 71 && y <= 77) ||
        (x === 0 && z === 1 && y >= 73 && y <= 77)
      ) {
        return makeBlock121('stone_bricks', { x, y, z });
      }
      return makeBlock121('air', { x, y, z });
    },
  });

  let maxYDuringDescent = shaftBot.entity.position.y;
  const origWait = shaftBot.waitForTicks.bind(shaftBot);
  shaftBot.waitForTicks = async (n) => {
    await origWait(n);
    if (shaftBot.entity.position.y > maxYDuringDescent) {
      maxYDuringDescent = shaftBot.entity.position.y;
    }
  };

  const downMoves = [
    makeMove({ kind: 'downward', from: { x: 0, y: 76, z: 0 }, to: { x: 0, y: 75, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'downward', from: { x: 0, y: 75, z: 0 }, to: { x: 0, y: 74, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'downward', from: { x: 0, y: 74, z: 0 }, to: { x: 0, y: 73, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'downward', from: { x: 0, y: 73, z: 0 }, to: { x: 0, y: 72, z: 0 }, allowOvershoot: false }),
    makeMove({ kind: 'downward', from: { x: 0, y: 72, z: 0 }, to: { x: 0, y: 71, z: 0 }, allowOvershoot: false }),
  ];
  const downRep = await executor.execute(
    shaftBot,
    { status: 'success', totalCost: 34, nodesVisited: 5, elapsedMs: 1, moves: downMoves },
    { kind: 'exact', x: 0.5, y: 71, z: 0.5 },
    defaultActions(),
    { maxReplans: 0, timeoutMs: 8000 },
  );
  assert.equal(downRep.outcome, 'success', `封闭 1x1 梯子井下滑应成功: ${JSON.stringify(downRep)}`);
  assert.ok(maxYDuringDescent <= 76.15, `下滑期间严禁反向上飘，maxY=${maxYDuringDescent}`);
  assert.ok(shaftBot.entity.position.y <= 71.15 && shaftBot.entity.onGround, `应稳稳落到井底，实际 y=${shaftBot.entity.position.y}, onGround=${shaftBot.entity.onGround}`);

  // 从井底梯子格平走南出口 (0,71,0) -> (0,71,1) -> (0,71,2)
  let maxYDuringExit = shaftBot.entity.position.y;
  shaftBot.waitForTicks = async (n) => {
    await origWait(n);
    if (shaftBot.entity.position.y > maxYDuringExit) {
      maxYDuringExit = shaftBot.entity.position.y;
    }
  };
  const exitMoves = [
    makeMove({ kind: 'traverse', from: { x: 0, y: 71, z: 0 }, to: { x: 0, y: 71, z: 1 }, allowOvershoot: false }),
    makeMove({ kind: 'traverse', from: { x: 0, y: 71, z: 1 }, to: { x: 0, y: 71, z: 2 }, allowOvershoot: false }),
  ];
  const exitRep = await executor.execute(
    shaftBot,
    { status: 'success', totalCost: 12, nodesVisited: 2, elapsedMs: 1, moves: exitMoves },
    { kind: 'exact', x: 0.5, y: 71, z: 2.5 },
    defaultActions(),
    { maxReplans: 0, timeoutMs: 6000 },
  );
  assert.equal(exitRep.outcome, 'success', `井底平走退出梯子格应成功: ${JSON.stringify(exitRep)}`);
  assert.ok(maxYDuringExit <= 71.25, `井底平走离开梯子不得误按 jump 往上飙升，maxY=${maxYDuringExit}`);
  assert.ok(shaftBot.entity.position.z >= 1.8 && shaftBot.entity.position.y <= 71.2, `应走出南门洞至地面，实际=${JSON.stringify(shaftBot.entity.position)}`);
});

await test('25. 真实 prismarine-physics 1.21.1 竹脚手架(scaffolding)：攀爬登高台、高台顶垂直下降、悬挑平走与偏心横移居中', async () => {
  const planner = new AStarPlanner();
  const executor = new MovementExecutor({ sliceMs: 25, graceTicks: 60 });

  // 25a. 地面 -> 10格竹脚手架 -> 踏上高台 (11,80,10)
  {
    const towerBot = createPhysicsBot({
      position: { x: 8.5, y: 70, z: 10.5 },
      blockResolver: (x, y, z) => {
        if (y <= 69) return makeBlock121('stone', { x, y, z });
        if (x === 10 && z === 10 && y >= 70 && y <= 79) {
          return makeBlock121('scaffolding', { x, y, z }, { waterlogged: false, distance: 0, bottom: false });
        }
        if (x === 11 && (z === 10 || z === 11) && y === 79) return makeBlock121('stone', { x, y, z });
        return makeBlock121('air', { x, y, z });
      },
    });
    installScaffoldingPhysicsPatch(towerBot);
    const goalUp = { kind: 'exact', x: 11.5, y: 80, z: 10.5 };
    const planUp = planner.plan(towerBot, towerBot.entity.position, goalUp, { allowDig: false, allowPlace: false });
    assert.equal(planUp.status, 'success', `攀爬规划失败: ${planUp.failureReason ?? ''}`);
    const repUp = await executor.execute(towerBot, planUp, goalUp, defaultActions(), { maxReplans: 0, timeoutMs: 12000 });
    assert.equal(repUp.outcome, 'success', `攀爬10格脚手架登高台失败: ${JSON.stringify(repUp)}`);
    assert.ok(towerBot.entity.position.y >= 79.95 && Math.floor(towerBot.entity.position.x) === 11);

    // 25b. 高台 (11,80,10) -> 踏上脚手架顶 -> 潜行垂直下降回地面 (8,70,10)
    towerBot.entity.position = new Vec3(11.5, 80, 10.5);
    towerBot.entity.velocity = new Vec3(0, 0, 0);
    towerBot.entity.onGround = true;
    const goalDown = { kind: 'exact', x: 8.5, y: 70, z: 10.5 };
    const planDown = planner.plan(towerBot, towerBot.entity.position, goalDown, { allowDig: false, allowPlace: false });
    assert.equal(planDown.status, 'success', `下降规划失败: ${planDown.failureReason ?? ''}`);
    const repDown = await executor.execute(towerBot, planDown, goalDown, defaultActions(), { maxReplans: 0, timeoutMs: 12000 });
    assert.equal(repDown.outcome, 'success', `高台沿脚手架顶垂直下降失败: ${JSON.stringify(repDown)}`);
    assert.ok(towerBot.entity.position.y <= 70.1 && Math.floor(towerBot.entity.position.x) === 8);
  }

  // 25c. 水平悬挑竹脚手架 (10,76,10) -> (12,76,10) 平走零掉落
  {
    const cantBot = createPhysicsBot({
      position: { x: 10.5, y: 76, z: 10.5 },
      blockResolver: (x, y, z) => {
        if (y <= 69) return makeBlock121('stone', { x, y, z });
        if (x === 10 && z === 10 && y >= 70 && y <= 75) {
          return makeBlock121('scaffolding', { x, y, z }, { waterlogged: false, distance: 0, bottom: false });
        }
        if (x === 11 && z === 10 && y === 75) {
          return makeBlock121('scaffolding', { x, y, z }, { waterlogged: false, distance: 1, bottom: true });
        }
        if (x === 12 && z === 10 && y === 75) {
          return makeBlock121('scaffolding', { x, y, z }, { waterlogged: false, distance: 2, bottom: true });
        }
        return makeBlock121('air', { x, y, z });
      },
    });
    installScaffoldingPhysicsPatch(cantBot);
    const goalCant = { kind: 'exact', x: 12.5, y: 76, z: 10.5 };
    const planCant = planner.plan(cantBot, cantBot.entity.position, goalCant, { allowDig: false, allowPlace: false });
    assert.equal(planCant.status, 'success');
    const repCant = await executor.execute(cantBot, planCant, goalCant, defaultActions(), { maxReplans: 0, timeoutMs: 8000 });
    assert.equal(repCant.outcome, 'success', `悬挑竹脚手架平走失败: ${JSON.stringify(repCant)}`);
    assert.ok(cantBot.entity.position.y >= 75.95 && Math.floor(cantBot.entity.position.x) === 12);
  }

  // 25d. 偏心位置 (10.16, 70, 10.82) 垂直爬高脚手架：侧移居中且不掉出柱体
  {
    const offBot = createPhysicsBot({
      position: { x: 10.16, y: 70, z: 10.82 },
      yaw: 0,
      blockResolver: (x, y, z) => {
        if (y <= 69) return makeBlock121('stone', { x, y, z });
        if (x === 10 && z === 10 && y >= 70 && y <= 77) {
          return makeBlock121('scaffolding', { x, y, z }, { waterlogged: false, distance: 0, bottom: false });
        }
        return makeBlock121('air', { x, y, z });
      },
    });
    installScaffoldingPhysicsPatch(offBot);
    const goalTop = { kind: 'exact', x: 10.5, y: 78, z: 10.5 };
    const planTop = planner.plan(offBot, offBot.entity.position, goalTop, { allowDig: false, allowPlace: false });
    assert.equal(planTop.status, 'success');
    const repTop = await executor.execute(offBot, planTop, goalTop, defaultActions(), { maxReplans: 0, timeoutMs: 12000 });
    assert.equal(repTop.outcome, 'success', `偏心爬竹脚手架登顶失败: ${JSON.stringify(repTop)}`);
    assert.ok(offBot.entity.position.y >= 77.95 && Math.floor(offBot.entity.position.x) === 10 && Math.floor(offBot.entity.position.z) === 10);
  }
});

// -------------------------------------------------------------------------
// 26. 1x1 四面封墙梯子竖井：站在梯子顶沿 0.1875 碰撞凸起处 (0.5, 75.0, 0.3) 不得吸偏邻格且须主动偏离顶沿顺利下滑到底
// -------------------------------------------------------------------------
await test('26. 1x1 梯子竖井顶沿防卡死：normalizeStartBlockPos 保留梯顶格且执行器挪出 0.1875 凸沿顺利下滑到底', async () => {
  const planner = new AStarPlanner();
  const executor = new MovementExecutor({ sliceMs: 25, graceTicks: 60 });
  const shaftBot = createPhysicsBot({
    position: { x: 0.5, y: 75.0, z: 0.3 },
    yaw: 0,
    blockResolver: (x, y, z) => {
      if (y <= 70) return makeBlock121('stone', { x, y, z });
      if (x === 0 && z === 0 && y >= 71 && y <= 74) {
        return makeBlock121('ladder', { x, y, z }, { facing: 'south', waterlogged: false });
      }
      if (y >= 71 && y <= 75 && Math.abs(x) + Math.abs(z) === 1) {
        return makeBlock121('stone', { x, y, z });
      }
      return makeBlock121('air', { x, y, z });
    },
  });
  const startNode = normalizeStartBlockPos(new VirtualWorldReader(shaftBot), shaftBot.entity.position);
  assert.deepEqual(startNode, { x: 0, y: 75, z: 0 }, `站在梯顶 0.1875 凸沿上不应被吸偏到邻格，实际=${JSON.stringify(startNode)}`);

  const goalBottom = { kind: 'exact', x: 0.5, y: 71, z: 0.5 };
  const planDown = planner.plan(shaftBot, shaftBot.entity.position, goalBottom, { allowDig: false, allowPlace: false });
  assert.equal(planDown.status, 'success', `1x1 梯顶下降规划失败: ${planDown.failureReason ?? ''}`);
  const repDown = await executor.execute(shaftBot, planDown, goalBottom, defaultActions(), { maxReplans: 0, timeoutMs: 10000 });
  assert.equal(repDown.outcome, 'success', `站在梯子顶沿时应主动挪离 0.1875 凸沿并顺利下滑到底: ${JSON.stringify(repDown)}`);
  assert.ok(shaftBot.entity.position.y <= 71.2, `终态 y 应降到井底 <=71.2，实际=${shaftBot.entity.position.y}`);
});

// -------------------------------------------------------------------------
// 27. 1x1 梯子竖井攀爬防滑落（sneak 抓稳）与终步高度齐平（根治 0.08 格假 no_path）
// -------------------------------------------------------------------------
await test('27. 1x1 梯子竖井攀爬终步到位且保持 sneak 防滑落（绝不对脚手架误按 sneak）', async () => {
  const planner = new AStarPlanner();
  const executor = new MovementExecutor({ sliceMs: 25, graceTicks: 60 });
  const buildShaftBot = (startPos) =>
    createPhysicsBot({
      position: startPos,
      yaw: 0,
      blockResolver: (x, y, z) => {
        if (y <= 71) return makeBlock121('cobblestone', { x, y, z });
        if (x === 0 && z === 0 && y >= 72 && y <= 91) {
          return makeBlock121('ladder', { x, y, z }, { facing: 'south', waterlogged: false });
        }
        if (x === 0 && z === 0 && y >= 92 && y <= 94) {
          return makeBlock121('air', { x, y, z });
        }
        if (Math.abs(x) <= 1 && Math.abs(z) <= 1 && y >= 72 && y <= 95) {
          return makeBlock121('cobblestone', { x, y, z });
        }
        return makeBlock121('air', { x, y, z });
      },
    });

  // 1) AStarPlanner + MovementExecutor 爬向 y=93(vt=2) -> 终步达 y>=90.99、sneak=true、静止 30 ticks 不下滑
  {
    const bot = buildShaftBot({ x: 0.5, y: 72, z: 0.6 });
    const goal = { kind: 'near', x: 0.5, y: 93, z: -0.5, tolerance: 2.8, verticalTolerance: 2 };
    const plan = planner.plan(bot, bot.entity.position, goal, { allowDig: false, allowPlace: false });
    assert.equal(plan.status, 'success', `梯子竖井规划失败: ${plan.failureReason ?? ''}`);
    const rep = await executor.execute(bot, plan, goal, defaultActions(), { maxReplans: 0, timeoutMs: 20000 });
    assert.equal(rep.outcome, 'success', `梯子竖井爬升失败: ${JSON.stringify(rep)}`);
    assert.ok(bot.entity.position.y >= 90.99, `终步爬梯应真正到达 >=90.99，实际=${bot.entity.position.y}`);
    assert.equal(bot.controlState.sneak, true, '悬空停在梯子上时应保持 sneak=true 抓稳');
    const yHold = bot.entity.position.y;
    await bot.waitForTicks(30);
    assert.ok(bot.entity.position.y >= yHold - 0.05 && bot.entity.position.y >= 90.95, `空闲 30 ticks 后不应滑落，yHold=${yHold}, yAfter=${bot.entity.position.y}`);
  }

  // 2) navigateTo 同样应对 y=93(vt=2, tol=2.8) 与 y=91(vt=1, tol=2, precisionFirst=true) 一次成功并保持 sneak=true
  {
    const backend = createDefaultCerebellumMovementBackend();
    const bot1 = buildShaftBot({ x: 0.5, y: 83, z: 0.6 });
    const res1 = await navigateTo(bot1)(
      { position: { x: 0.5, y: 93, z: -0.5 }, tolerance: 2.8, verticalTolerance: 2, timeoutMs: 15000 },
      { checkAlive: () => ({ ok: true }), remainingMs: 15000, cerebellumBackend: backend, plannerOptions: { allowDig: false, allowPlace: false } },
    );
    assert.equal(res1.outcome, 'success', `navigateTo(y=93,vt=2) 不应误报 no_path: ${JSON.stringify(res1)}`);
    assert.ok(bot1.entity.position.y >= 90.95, `navigateTo(y=93,vt=2) 终态 y 应 >=90.95，实际=${bot1.entity.position.y}`);
    assert.equal(bot1.controlState.sneak, true, 'navigateTo 悬停梯子结束时应保持 sneak=true');

    const bot2 = buildShaftBot({ x: 0.5, y: 83, z: 0.6 });
    const res2 = await navigateTo(bot2)(
      { position: { x: 0.5, y: 91, z: 0.5 }, tolerance: 2, verticalTolerance: 1, precisionFirst: true, timeoutMs: 15000 },
      { checkAlive: () => ({ ok: true }), remainingMs: 15000, cerebellumBackend: backend, plannerOptions: { allowDig: false, allowPlace: false } },
    );
    assert.equal(res2.outcome, 'success', `navigateTo(y=91,precisionFirst) 应命中精确档一次成功: ${JSON.stringify(res2)}`);
    assert.equal(res2.output?.precisionTier, 'exact', `梯子目标格应命中 exact 精确档，实际=${JSON.stringify(res2.output)}`);
    assert.ok(bot2.entity.position.y >= 90.95, `navigateTo(y=91) 终态 y 应 >=90.95，实际=${bot2.entity.position.y}`);
    assert.equal(bot2.controlState.sneak, true, 'navigateTo(y=91) 结束时应保持 sneak=true');
  }

  // 3) 脚手架上调用 clearControlsPreservingLadderHold 绝不得保留 sneak=true
  {
    const scafBot = createPhysicsBot({
      position: { x: 0.5, y: 74, z: 0.5 },
      yaw: 0,
      blockResolver: (x, y, z) => {
        if (y <= 71) return makeBlock121('stone', { x, y, z });
        if (x === 0 && z === 0 && y >= 72 && y <= 76) {
          return makeBlock121('scaffolding', { x, y, z }, { waterlogged: false, distance: 0, bottom: false });
        }
        return makeBlock121('air', { x, y, z });
      },
    });
    scafBot.entity.onGround = false;
    scafBot.setControlState('sneak', true);
    const held = clearControlsPreservingLadderHold(scafBot);
    assert.equal(held, false, '脚手架绝不得判定为需要 sneak 抓稳');
    assert.equal(scafBot.controlState.sneak, false, '脚手架清键后必须释放 sneak=false');
  }
});

console.log(`\n汇总：${totalChecks} 项，失败 ${failedChecks} 项`);
if (failedChecks > 0) {
  process.exit(1);
}
