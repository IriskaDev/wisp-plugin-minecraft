/**
 * Issue 1 回归测试：门洞穿行、门顶 y+1 防护、狭窄空间可达性 / 视线 / 室内遮蔽与内置跟随行为闭环。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Vec3 } from 'vec3';

const require = createRequire(import.meta.url);
const rootDir = fileURLToPath(new URL('..', import.meta.url));
const distDir = join(rootDir, 'dist');
const importDist = (rel) => import(pathToFileURL(join(distDir, rel)).href);

const {
  makeMineflayerFactory,
  McConnection,
} = await importDist('connection/bot-session.js');
const {
  createDoorAwareMovements,
  sanitizeDoorWaypoints,
} = await importDist('connection/door-movements.js');
const {
  hasClearWalkSight,
  isPositionSheltered,
  findSafeSpotAround,
} = await importDist('primitives/world.js');
const {
  makeNearGoal,
  makeDynamicNearGoal,
  navigateTo,
  followEntity,
} = await importDist('primitives/movement.js');
const { McSupervisor } = await importDist('runtime/supervisor.js');
const { McReflexChannels } = await importDist('reflex/channels.js');
const { PerEntityHaltBarrier } = await importDist('runtime/halt-barrier.js');
const { McNarrativeTracker } = await importDist('perception/narrative.js');
const { CharacterRuntime } = await importDist('runtime/character-runtime.js');
const { BehaviorScriptStore } = await importDist('sandbox/script-store.js');
const { WorkerScriptRunner } = await importDist('sandbox/script-runner.js');
const {
  BUILTIN_BEHAVIOR_NAMES,
  BEHAVIOR_API_REFERENCE,
  loadBuiltinBehaviors,
} = await importDist('builtin-behaviors/index.js');
void BUILTIN_BEHAVIOR_NAMES;

const pf = require('mineflayer-pathfinder');
const PfPhysics = require('mineflayer-pathfinder/lib/physics');
const minecraftData = require('minecraft-data');
const prismarineBlock = require('prismarine-block');

const registry = minecraftData('1.21.1');
const Block = prismarineBlock('1.21.1');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(err);
  }
}

function makeBlockFromState(name, props = {}, pos = new Vec3(0, 64, 0)) {
  const def = registry.blocksByName[name];
  assert.ok(def, `unknown block ${name}`);
  let blk = Block.fromStateId(def.minStateId, 0);
  if (Object.keys(props).length > 0 && Array.isArray(def.states)) {
    const stateCount = (def.maxStateId - def.minStateId) + 1;
    let matched = null;
    for (let i = 0; i < stateCount; i += 1) {
      const cand = Block.fromStateId(def.minStateId + i, 0);
      const p = cand.getProperties();
      let ok = true;
      for (const [k, v] of Object.entries(props)) {
        if (String(p[k]) !== String(v)) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matched = cand;
        break;
      }
    }
    assert.ok(matched, `no matching state for ${name} ${JSON.stringify(props)}`);
    blk = matched;
  }
  blk.position = pos.clone();
  return blk;
}

function makeWorldHarness(initialPos = new Vec3(0.5, 64, -3.5)) {
  const blocks = new Map();
  const key = (x, y, z) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
  const set = (x, y, z, name, props = {}) => {
    const pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
    blocks.set(key(x, y, z), { name, props, pos });
  };

  for (let x = -10; x <= 10; x += 1) {
    for (let z = -10; z <= 10; z += 1) {
      set(x, 63, z, 'grass_block');
    }
  }

  let factoryBot;
  const bot = new EventEmitter();
  bot.version = '1.21.1';
  bot.game = { minY: -64 };
  bot.registry = registry;
  bot.entities = {};
  bot.players = {};
  bot.entity = {
    id: 1,
    position: initialPos.clone(),
    velocity: new Vec3(0, 0, 0),
    onGround: true,
    isInWater: false,
    isInLava: false,
    isInWeb: false,
    isCollidedHorizontally: false,
    isCollidedVertically: false,
    elytraFlying: false,
    effects: {},
    yaw: 0,
    pitch: 0,
  };
  bot.controlState = {
    forward: false,
    back: false,
    left: false,
    right: false,
    jump: false,
    sprint: false,
    sneak: false,
  };
  bot.clearControlStates = () => {
    for (const k of Object.keys(bot.controlState)) bot.controlState[k] = false;
  };
  bot.setControlState = (k, v) => {
    bot.controlState[k] = Boolean(v);
  };
  bot.look = async (yaw, pitch) => {
    bot.entity.yaw = yaw;
    bot.entity.pitch = pitch;
  };
  bot.waitForTicks = async () => {};
  bot.quit = () => {};
  bot.inventory = { items: () => [], slots: [] };
  bot.physics = {
    gravity: 0.08,
    simulatePlayer(state, world) {
      // Delegate to real prismarine-physics via mineflayer physics plugin instance if needed;
      // attach lazy real prismarine physics once initialized.
      return state;
    },
  };
  const { Physics: PrismarinePhysics, PlayerState } = require('prismarine-physics');
  const physicsWorld = { getBlock: (pos) => bot.blockAt(pos, false) };
  const realPhysics = PrismarinePhysics(registry, physicsWorld);
  bot.physics.simulatePlayer = (state, world) => realPhysics.simulatePlayer(state, world);
  bot.stepPhysicsTicks = (ticks = 1) => {
    for (let t = 0; t < ticks; t += 1) {
      bot.emit('physicsTick');
      const simState = new PlayerState(bot, { ...bot.controlState });
      realPhysics.simulatePlayer(simState, physicsWorld);
      bot.entity.position.set(simState.pos.x, simState.pos.y, simState.pos.z);
      bot.entity.velocity.set(simState.vel.x, simState.vel.y, simState.vel.z);
      bot.entity.onGround = simState.onGround;
      bot.entity.isInWater = simState.isInWater;
      bot.entity.isCollidedHorizontally = simState.isCollidedHorizontally;
      bot.entity.isCollidedVertically = simState.isCollidedVertically;
    }
  };

  bot.blockAt = (pos) => {
    const k = key(pos.x, pos.y, pos.z);
    const entry = blocks.get(k);
    if (entry) return makeBlockFromState(entry.name, entry.props, entry.pos);
    const y = Math.floor(pos.y);
    if (y <= 62) return makeBlockFromState('stone', {}, new Vec3(Math.floor(pos.x), y, Math.floor(pos.z)));
    return makeBlockFromState('air', {}, new Vec3(Math.floor(pos.x), y, Math.floor(pos.z)));
  };
  bot.loadPlugin = (p) => p(bot);

  const factory = makeMineflayerFactory(() => {
    factoryBot = bot;
    queueMicrotask(() => {
      bot.emit('inject_allowed');
      bot.emit('spawn');
    });
    return bot;
  });

  const buildHouse = ({
    doorName = 'spruce_door',
    doorOpen = true,
    doorFacing = 'north',
    doorHinge = 'left',
    withLintel = true,
    withRoof = true,
  } = {}) => {
    // 5x5 wooden house centered at x=0, z=2 (walls at x=±2, z=0..4; door at (0, 64..65, 0))
    for (let x = -2; x <= 2; x += 1) {
      for (let z = 0; z <= 4; z += 1) {
        set(x, 63, z, 'oak_planks');
        const isWall = x === -2 || x === 2 || z === 0 || z === 4;
        if (isWall) {
          const isDoorCol = x === 0 && z === 0;
          if (!isDoorCol) {
            set(x, 64, z, 'spruce_planks');
            set(x, 65, z, 'spruce_planks');
          }
          if (!isDoorCol || withLintel) {
            set(x, 66, z, 'spruce_planks');
          }
        }
        if (withRoof && !isWall) {
          set(x, 66, z, 'spruce_planks');
        }
      }
    }
    if (doorName.endsWith('_fence_gate')) {
      set(0, 64, 0, doorName, { facing: doorFacing, open: doorOpen });
      set(0, 65, 0, 'air');
    } else {
      set(0, 64, 0, doorName, { facing: doorFacing, half: 'lower', hinge: doorHinge, open: doorOpen });
      set(0, 65, 0, doorName, { facing: doorFacing, half: 'upper', hinge: doorHinge, open: doorOpen });
    }
  };

  return { bot, factory, set, buildHouse, getFactoryBot: () => factoryBot };
}

await test('DoorAwareMovements + sanitizeDoorWaypoints：穿过已开木门且不落到 y+1 门顶（含无门楣与斜向接近）', async () => {
  const h = makeWorldHarness(new Vec3(-2.5, 64, -2.5));
  h.buildHouse({ doorName: 'spruce_door', doorOpen: true, doorFacing: 'north', withLintel: false });
  await h.factory({ host: '127.0.0.1', port: 25565, username: 'DoorBot', offlineMode: true, viewDistance: 8 });

  const m = h.bot.pathfinder.movements;
  assert.equal(m.canOpenDoors, false, '必须保持 canOpenDoors=false');
  assert.equal(m.scafoldingBlocks.length, 0, 'scafoldingBlocks 必须为空');
  assert.equal(h.bot.pathfinder.LOSWhenPlacingBlocks, false);

  const goal = makeNearGoal(0.5, 64, 2.5, 1.5, 1.5, { requireLineOfSight: true, bot: h.bot });
  const res = h.bot.pathfinder.getPathTo(m, goal);
  assert.equal(res.status, 'success', `expected path through open spruce_door, got ${res.status}`);

  const doorNodes = res.path.filter((p) => Math.floor(p.x) === 0 && Math.floor(p.z) === 0);
  assert.ok(doorNodes.length >= 1, '路径应经过门格 (0, *, 0)');
  for (const dn of doorNodes) {
    assert.equal(dn.y, 64, `门格路径点高度不得抬升到 y+1 门顶，实测 y=${dn.y}`);
    assert.ok(
      Math.abs(dn.x - 0.59375) < 1e-4 || Math.abs(dn.x - 0.40625) < 1e-4,
      `门格水平中心应落在 0.8125 空隙中线，实测 x=${dn.x}`,
    );
  }
  for (let i = 1; i < res.path.length; i += 1) {
    const prev = res.path[i - 1];
    const cur = res.path[i];
    const touchesDoor =
      (Math.floor(prev.x) === 0 && Math.floor(prev.z) === 0) ||
      (Math.floor(cur.x) === 0 && Math.floor(cur.z) === 0);
    if (touchesDoor) {
      const dx = Math.abs(Math.floor(cur.x) - Math.floor(prev.x));
      const dz = Math.abs(Math.floor(cur.z) - Math.floor(prev.z));
      assert.ok(dx + dz <= 1, '涉及门格的移动必须正交对齐，不得斜穿门框');
    }
  }

  // 直接验证经过门格节点前后在真实 prismarine-physics 中可直行通过，不撞门扇或跌回 stuck
  const doorIdx = res.path.findIndex((p) => Math.floor(p.x) === 0 && Math.floor(p.z) === 0);
  assert.ok(doorIdx > 0, '门格前应存在正交对齐点');
  h.bot.entity.position.set(res.path[doorIdx - 1].x, 64, res.path[doorIdx - 1].z);
  const pfPhys = new PfPhysics(h.bot);
  assert.equal(
    pfPhys.canStraightLine([new Vec3(res.path[doorIdx].x, res.path[doorIdx].y, res.path[doorIdx].z)]),
    true,
    '修正后门格坐标必须满足 prismarine-physics canStraightLine',
  );

  // 验证 path_update 局部续算路径同样自动修正门顶 y+1
  const rawBugged = [new Vec3(0.296875, 65, 0.5)];
  h.bot.emit('path_update', { status: 'partial', path: rawBugged });
  assert.equal(rawBugged[0].y, 64, 'path_update 监听应消除 partial 路径上的 y+1 门顶高度');
});

await test('DoorAwareMovements：区分开/关木门、铁门、栅栏门与侧向开启阻挡门扇', async () => {
  // 1. 关闭的木门 / 铁门 / 栅栏门不可穿过
  for (const doorName of ['spruce_door', 'iron_door', 'spruce_fence_gate']) {
    const h = makeWorldHarness(new Vec3(0.5, 64, -2.5));
    h.buildHouse({ doorName, doorOpen: false, doorFacing: 'north' });
    await h.factory({ host: '127.0.0.1', port: 25565, username: `Closed_${doorName}`, offlineMode: true, viewDistance: 8 });
    h.bot.pathfinder.searchRadius = 18;
    h.bot.pathfinder.tickTimeout = 500;
    const m = h.bot.pathfinder.movements;
    const goal = makeNearGoal(0.5, 64, 2.5, 1.5, 1.5, { requireLineOfSight: true, bot: h.bot });
    const closedPath = h.bot.pathfinder.getPathTo(m, goal);
    assert.equal(closedPath.status, 'noPath', `${doorName}[open=false] 应阻断寻路`);
  }

  // 2. 已打开的铁门 & 已打开的栅栏门可直接穿过
  for (const doorName of ['iron_door', 'spruce_fence_gate']) {
    const h = makeWorldHarness(new Vec3(0.5, 64, -2.5));
    h.buildHouse({ doorName, doorOpen: true, doorFacing: 'north' });
    await h.factory({ host: '127.0.0.1', port: 25565, username: `Open_${doorName}`, offlineMode: true, viewDistance: 8 });
    h.bot.pathfinder.tickTimeout = 500;
    const goal = makeNearGoal(0.5, 64, 2.5, 1.5, 1.5, { requireLineOfSight: true, bot: h.bot });
    const openPath = h.bot.pathfinder.getPathTo(h.bot.pathfinder.movements, goal);
    assert.equal(openPath.status, 'success', `${doorName}[open=true] 应允许穿过`);
  }

  // 3. 侧向摆放的开着门（facing=east，沿 Z 轴方向横档）必须继续阻断南北通行
  const hSide = makeWorldHarness(new Vec3(0.5, 64, -2.5));
  hSide.buildHouse({ doorName: 'spruce_door', doorOpen: true, doorFacing: 'east', doorHinge: 'left' });
  await hSide.factory({ host: '127.0.0.1', port: 25565, username: 'SideDoorBot', offlineMode: true, viewDistance: 8 });
  hSide.bot.pathfinder.searchRadius = 18;
  hSide.bot.pathfinder.tickTimeout = 500;
  const sideGoal = makeNearGoal(0.5, 64, 2.5, 1.5, 1.5, { requireLineOfSight: true, bot: hSide.bot });
  const sideRes = hSide.bot.pathfinder.getPathTo(hSide.bot.pathfinder.movements, sideGoal);
  assert.equal(sideRes.status, 'noPath', '侧向阻挡行进轴线的门扇即使 open=true 也不得穿过');
});

await test('hasClearWalkSight / isPositionSheltered / findSafeSpotAround：防屋顶与隔墙误判及优先纯空气落点', async () => {
  const h = makeWorldHarness(new Vec3(0.5, 64, -3.5));
  h.buildHouse({ doorName: 'spruce_door', doorOpen: true, doorFacing: 'north', withRoof: true });
  h.set(1, 64, 2, 'red_bed', { part: 'foot', facing: 'south' });
  h.set(1, 64, 3, 'crafting_table');
  h.set(-1, 64, 3, 'chest');

  const inside = { x: 0.5, y: 64, z: 2.5 };
  const outside = { x: 0.5, y: 64, z: -2.5 };
  const roof = { x: 0.5, y: 67, z: 2.5 };
  const behindBackWall = { x: 0.5, y: 64, z: 5.5 };

  // 经开着门正对着门缝可通行，隔屋顶 / 后墙阻挡，室内低矮家具（床/箱子/工作台）不遮挡
  assert.equal(hasClearWalkSight(h.bot, outside, inside), true, '通过开着门缝应有步行视线');
  assert.equal(hasClearWalkSight(h.bot, roof, inside), false, '屋顶到室内不得判定有步行视线');
  assert.equal(hasClearWalkSight(h.bot, behindBackWall, inside), false, '隔着后墙不得判定有步行视线');
  assert.equal(hasClearWalkSight(h.bot, { x: -0.5, y: 64, z: 1.5 }, { x: 1.5, y: 64, z: 3.5 }), true, '床/箱子/工作台不应误判遮挡');

  // 栅栏（1.5 高）与玻璃板必须阻挡步行视线
  h.set(0, 64, -1, 'oak_fence');
  assert.equal(hasClearWalkSight(h.bot, outside, inside), false, '栅栏上方应阻挡步行视线');
  h.set(0, 64, -1, 'air');
  h.set(0, 65, -1, 'glass_pane');
  assert.equal(hasClearWalkSight(h.bot, outside, inside), false, '玻璃板应阻挡步行视线');
  h.set(0, 65, -1, 'air');

  // 室内遮蔽检测
  assert.equal(isPositionSheltered(h.bot, inside), true, '带顶四壁屋内应判定 sheltered=true');
  assert.equal(isPositionSheltered(h.bot, outside), false, '屋外露天应判定 sheltered=false');
  assert.equal(isPositionSheltered({ blockAt: undefined }, inside), null, '无 blockAt 能力时返回 null');

  // findSafeSpotAround：开启 requireLineOfSight 后仅返回屋内安全点，且不选屋外/屋顶
  for (let seed = 1; seed <= 8; seed += 1) {
    const spot = findSafeSpotAround(h.bot, {
      around: inside,
      selfPos: { x: 0.5, y: 64, z: 1.5 },
      minRadius: 1.5,
      maxRadius: 4.5,
      maxYDelta: 1,
      seed,
      requireLineOfSight: true,
    });
    if (spot.found) {
      assert.equal(spot.position.y, 64, '屋内漫步不得上屋顶');
      assert.ok(spot.position.z >= 0 && spot.position.z <= 4, '屋内漫步不得落在外墙之外');
    }
  }

  // findSafeSpotAround：air 格比位于黄金环上的 short_grass 格得分更高
  const hGrass = makeWorldHarness(new Vec3(0.5, 64, 0.5));
  for (let x = -6; x <= 6; x += 1) {
    for (let z = -6; z <= 6; z += 1) {
      if (!(x === 3 && z === 3)) hGrass.set(x, 64, z, 'short_grass');
    }
  }
  const airPreferred = findSafeSpotAround(hGrass.bot, {
    around: { x: 0.5, y: 64, z: 0.5 },
    selfPos: { x: 0.5, y: 64, z: 0.5 },
    minRadius: 2.0,
    maxRadius: 4.0,
    maxYDelta: 1,
    seed: 0,
  });
  assert.equal(airPreferred.found, true);
  assert.deepEqual(airPreferred.position, { x: 3.5, y: 64, z: 3.5 }, '应优先选择 feet=air 的落脚点');

  // R1-7: 1x1 镂空窗口（下石、中空、上石）应阻挡视线；高差<=1 经已开门走下台阶不被门楣误杀
  const hWin = makeWorldHarness(new Vec3(0.5, 64, -2.5));
  hWin.set(0, 64, 0, 'stone');
  hWin.set(0, 65, 0, 'air');
  hWin.set(0, 66, 0, 'stone');
  assert.equal(
    hasClearWalkSight(hWin.bot, { x: 0.5, y: 64, z: -2.5 }, { x: 0.5, y: 64, z: 2.5 }),
    false,
    '1x1 墙洞窗口必须阻挡步行视线',
  );
  hWin.buildHouse({ doorName: 'spruce_door', doorOpen: true, doorFacing: 'north', withLintel: true });
  hWin.set(0, 64, -1, 'stone');
  assert.equal(
    hasClearWalkSight(hWin.bot, { x: 0.5, y: 65, z: -1.5 }, { x: 0.5, y: 64, z: 1.5 }),
    true,
    '门前高 1 格台阶走向已开门室内时不应被门楣误判阻挡',
  );

  // R2-2: 低天花板（y+2）下的半砖（oak_slab[type=bottom]）须被 0.35m 低射线阻挡
  const hLowSlab = makeWorldHarness(new Vec3(0.5, 64, -2.5));
  hLowSlab.set(0, 64, 0, 'oak_slab', { type: 'bottom' });
  hLowSlab.set(0, 66, 0, 'spruce_planks');
  assert.equal(
    hasClearWalkSight(hLowSlab.bot, { x: 0.5, y: 64, z: -2.5 }, { x: 0.5, y: 64, z: 2.5 }),
    false,
    'y+2 低顶棚下的 bottom oak_slab 必须阻挡步行视线',
  );

  // R1-8: requireAirFeet=true 在全草地返回 found: false，有纯空气格时仅返回纯空气格
  const hOnlyGrass = makeWorldHarness(new Vec3(0.5, 64, 0.5));
  for (let x = -6; x <= 6; x += 1) {
    for (let z = -6; z <= 6; z += 1) {
      hOnlyGrass.set(x, 64, z, 'short_grass');
    }
  }
  const strictFail = findSafeSpotAround(hOnlyGrass.bot, {
    around: { x: 0.5, y: 64, z: 0.5 },
    minRadius: 2.0,
    maxRadius: 4.0,
    maxYDelta: 1,
    requireAirFeet: true,
  });
  assert.equal(strictFail.found, false, 'requireAirFeet=true 在全 short_grass 地表不得返回非 air 格');
  hOnlyGrass.set(3, 64, 3, 'air');
  const strictHit = findSafeSpotAround(hOnlyGrass.bot, {
    around: { x: 0.5, y: 64, z: 0.5 },
    minRadius: 2.0,
    maxRadius: 4.0,
    maxYDelta: 1,
    requireAirFeet: true,
  });
  assert.equal(strictHit.found, true);
  assert.deepEqual(strictHit.position, { x: 3.5, y: 64, z: 3.5 });
});

await test('navigateTo / followEntity：闭门返回 no_path、LOS 防屋顶假到达及 noPath 1200ms 截断', async () => {
  // 1. navigateTo 面对闭锁木门（即使在 distance=3 容差内）有 requireLineOfSight=true 必须诚实报 reason='no_path'
  const h = makeWorldHarness(new Vec3(0.5, 64, -1.5));
  h.buildHouse({ doorName: 'spruce_door', doorOpen: false, doorFacing: 'north' });
  await h.factory({ host: '127.0.0.1', port: 25565, username: 'NavNoPathBot', offlineMode: true, viewDistance: 8 });
  const prevSearchRadius = h.bot.pathfinder.searchRadius;
  const pTick = setInterval(() => h.bot.emit('physicsTick'), 25);
  let navRes;
  try {
    navRes = await navigateTo(h.bot)(
      { position: { x: 0.5, y: 64, z: 1.5 }, tolerance: 3.5, verticalTolerance: 1.5, requireLineOfSight: true, timeoutMs: 2500 },
      { checkAlive: () => ({ ok: true }), remainingMs: 2500, now: Date.now() },
    );
  } finally {
    clearInterval(pTick);
  }
  assert.equal(navRes.outcome, 'failure');
  assert.equal(navRes.reason, 'no_path', `navigateTo 闭门受阻应返回 no_path，实测: ${navRes.reason}`);
  assert.equal(h.bot.pathfinder.searchRadius, prevSearchRadius, 'searchRadius 结束后必须原样恢复');

  // 2. followEntity 在 noPath 伴随移动的 partial/bestNode 路径下应在 <= 1500ms 内退出并报 no_path
  let fakeX = 0.5;
  const emitter = new EventEmitter();
  const movingNoPathBot = {
    entity: { position: { x: fakeX, y: 64, z: 0.5 } },
    on: emitter.on.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter),
    clearControlStates: () => {},
    pathfinder: {
      searchRadius: -1,
      thinkTimeout: 5000,
      goal: null,
      isMoving: () => true,
      setGoal(g) {
        this.goal = g;
        queueMicrotask(() => {
          emitter.emit('path_update', {
            status: 'noPath',
            path: [{ x: 1.5, y: 64, z: 0.5 }],
          });
        });
      },
      stop() {},
    },
  };
  const ticker = setInterval(() => {
    fakeX += 0.25;
    movingNoPathBot.entity.position.x = fakeX;
  }, 80);
  const t0 = Date.now();
  try {
    const fRes = await followEntity(movingNoPathBot, () => ({ position: { x: 10.5, y: 64, z: 0.5 } }))(
      { target: 'p-1', distance: 2.5, timeoutMs: 5000 },
      { checkAlive: () => ({ ok: true }), remainingMs: 5000, now: Date.now() },
    );
    const elapsed = Date.now() - t0;
    assert.equal(fRes.outcome, 'failure');
    assert.equal(fRes.reason, 'no_path');
    assert.ok(elapsed >= 1100 && elapsed < 1700, `持续绕行 noPath 应在 ~1200ms 截断，实测 ${elapsed}ms`);
    assert.equal(movingNoPathBot.pathfinder.searchRadius, -1, 'followEntity 必须恢复原 searchRadius');
    assert.equal(movingNoPathBot.pathfinder.thinkTimeout, 5000, 'followEntity 必须恢复原 thinkTimeout');
  } finally {
    clearInterval(ticker);
  }

  // R1-2: 真实 navigateTo 从 +X 与 +Z 侧逼近远距（>3.5 格）闭锁木门与栅栏门居中点（distance: 2.8, 无 requireLineOfSight）
  for (const [label, doorName, startPos] of [
    ['+X 侧闭锁木门', 'spruce_door', new Vec3(5.5, 64, 0.5)],
    ['+Z 侧闭锁木门', 'spruce_door', new Vec3(0.5, 64, 5.5)],
    ['+X 侧闭锁栅栏门', 'spruce_fence_gate', new Vec3(5.5, 64, 0.5)],
    ['+Z 侧闭锁栅栏门', 'spruce_fence_gate', new Vec3(0.5, 64, 5.5)],
  ]) {
    const hd = makeWorldHarness(startPos);
    if (doorName.endsWith('_fence_gate')) {
      hd.set(0, 64, 0, doorName, { facing: 'north', open: false });
    } else {
      hd.set(0, 64, 0, doorName, { facing: 'north', half: 'lower', hinge: 'left', open: false });
      hd.set(0, 65, 0, doorName, { facing: 'north', half: 'upper', hinge: 'left', open: false });
    }
    await hd.factory({ host: '127.0.0.1', port: 25565, username: 'DoorApproachReal', offlineMode: true, viewDistance: 8 });
    const simTimer = setInterval(() => hd.bot.stepPhysicsTicks(1), 25);
    let doorNavRes;
    try {
      doorNavRes = await navigateTo(hd.bot)(
        { position: { x: 0.5, y: 64, z: 0.5 }, tolerance: 2.8, verticalTolerance: 1.5, timeoutMs: 4000 },
        { checkAlive: () => ({ ok: true }), remainingMs: 4000, now: Date.now() },
      );
    } finally {
      clearInterval(simTimer);
    }
    assert.equal(doorNavRes.outcome, 'success', `${label} 远距逼近应成功抵达邻接交互位: ${doorNavRes.reason ?? ''}`);
    const endDist = Math.hypot(hd.bot.entity.position.x - 0.5, hd.bot.entity.position.z - 0.5);
    assert.ok(endDist <= 2.8 && endDist >= 0.8, `${label} 停靠距门心应在可交互范围内，实测 ${endDist.toFixed(2)}`);
  }

  // R1-5: goto Timeout 返回 path_timeout（不混为 no_path）；followEntity 在 targetShifted + partial 下不重置 noPathFirstSeenAt
  {
    const timeoutBot = {
      entity: { position: { x: 0.5, y: 64, z: 0.5 } },
      setControlState: () => {},
      clearControlStates: () => {},
      pathfinder: {
        searchRadius: -1,
        thinkTimeout: 5000,
        goto: async () => {
          const e = new Error('Took to long to decide path to goal!');
          e.name = 'Timeout';
          throw e;
        },
        stop: () => {},
      },
    };
    const tRes = await navigateTo(timeoutBot)(
      { position: { x: 8.5, y: 64, z: 0.5 }, tolerance: 1.5, timeoutMs: 3000 },
      { checkAlive: () => ({ ok: true }), remainingMs: 3000, now: Date.now() },
    );
    assert.equal(tRes.outcome, 'failure');
    assert.equal(tRes.reason, 'path_timeout', 'Timeout 不得混淆返回 no_path');

    // R2-1: followEntity 仅收到 path_update status='timeout' 时应退出为 reason='path_timeout'
    const followTimeoutEmitter = new EventEmitter();
    const followTimeoutBot = {
      entity: { position: { x: 0.5, y: 64, z: 0.5 } },
      on: followTimeoutEmitter.on.bind(followTimeoutEmitter),
      removeListener: followTimeoutEmitter.removeListener.bind(followTimeoutEmitter),
      clearControlStates: () => {},
      pathfinder: {
        searchRadius: -1,
        thinkTimeout: 5000,
        goal: null,
        isMoving: () => false,
        setGoal(g) {
          this.goal = g;
          queueMicrotask(() => {
            followTimeoutEmitter.emit('path_update', {
              status: 'timeout',
              path: [{ x: 1.5, y: 64, z: 0.5 }],
            });
          });
        },
        stop() {},
      },
    };
    const ftRes = await followEntity(followTimeoutBot, () => ({ position: { x: 8.5, y: 64, z: 0.5 } }))(
      { target: 'p-timeout', distance: 2.5, timeoutMs: 4000 },
      { checkAlive: () => ({ ok: true }), remainingMs: 4000, now: Date.now() },
    );
    assert.equal(ftRes.outcome, 'failure');
    assert.equal(ftRes.reason, 'path_timeout', 'followEntity 纯 timeout 退出必须返回 path_timeout');
    assert.equal(ftRes.output?.pathTimeout, true);

    let shiftBotX = 0.5;
    let targetX = 12.5;
    const shiftEmitter = new EventEmitter();
    const shiftBot = {
      entity: { position: { x: shiftBotX, y: 64, z: 0.5 } },
      on: shiftEmitter.on.bind(shiftEmitter),
      removeListener: shiftEmitter.removeListener.bind(shiftEmitter),
      clearControlStates: () => {},
      pathfinder: {
        searchRadius: -1,
        thinkTimeout: 5000,
        goal: null,
        isMoving: () => true,
        setGoal(g) {
          this.goal = g;
          queueMicrotask(() => {
            shiftEmitter.emit('path_update', {
              status: 'noPath',
              path: [{ x: 1.5, y: 64, z: 0.5 }],
            });
          });
        },
        stop() {},
      },
    };
    let stepTick = 0;
    const shiftTimer = setInterval(() => {
      stepTick += 1;
      shiftBotX += 0.25;
      shiftBot.entity.position.x = shiftBotX;
      targetX += 1.6;
      if (stepTick % 3 === 1) {
        shiftEmitter.emit('path_update', { status: 'partial', path: [{ x: shiftBotX + 0.5, y: 64, z: 0.5 }] });
      } else {
        shiftEmitter.emit('path_update', { status: 'noPath', path: [{ x: shiftBotX + 0.5, y: 64, z: 0.5 }] });
      }
    }, 100);
    const tShift0 = Date.now();
    try {
      const fShiftRes = await followEntity(shiftBot, () => ({ position: { x: targetX, y: 64, z: 0.5 } }))(
        { target: 'p-move', distance: 2.5, timeoutMs: 5000 },
        { checkAlive: () => ({ ok: true }), remainingMs: 5000, now: Date.now() },
      );
      const elapsed = Date.now() - tShift0;
      assert.equal(fShiftRes.outcome, 'failure');
      assert.equal(fShiftRes.reason, 'no_path', 'targetShifted 与 intermittent partial 下仍应收敛为 no_path');
      assert.ok(elapsed < 1800, `应在 ~1200ms 累计窗收口，实测 ${elapsed}ms`);
    } finally {
      clearInterval(shiftTimer);
    }
  }
});

await test('CharacterRuntime：findPlayer / vitals 暴露 LOS 与 sheltered，findUtilityBlock(preferNear) 优先面向玩家的门', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'mc-door-rt-'));
  try {
    const h = makeWorldHarness(new Vec3(0.5, 64, -3.5));
    h.buildHouse({ doorName: 'spruce_door', doorOpen: false, doorFacing: 'north' });
    // 在 bot 身旁放一扇不朝向玩家的侧门（距离 bot 更近但离玩家远）
    h.set(-2, 64, -3, 'oak_door', { facing: 'west', half: 'lower', open: false });
    h.set(-2, 65, -3, 'oak_door', { facing: 'west', half: 'upper', open: false });
    h.bot.players = { Teacher: { username: 'Teacher' } };
    h.bot.entities['p-1'] = {
      id: 2,
      type: 'player',
      kind: 'player',
      name: 'player',
      username: 'Teacher',
      displayName: 'Teacher',
      position: new Vec3(0.5, 64, 2.5),
      yaw: 0,
      pitch: 0,
    };

    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'DoorRT', offlineMode: true, viewDistance: 16 },
      h.factory,
    );
    await conn.connect();
    const scriptRunner = new WorkerScriptRunner();
    const store = new BehaviorScriptStore({
      dataDir: tempDir,
      builtins: loadBuiltinBehaviors(),
      validator: scriptRunner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const rt = new CharacterRuntime({
      entityId: 'ent-door-rt',
      username: 'Arona',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent-door-rt'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptStore: store,
      scriptRunner,
      autonomyRadiusBlocks: 24,
      stuckTimeoutMs: 12_000,
      now: () => Date.now(),
      defaultViewDistance: 16,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 10_000,
      onObservation: () => {},
      onActionRecord: () => {},
    });

    const regRes = await rt.replaceBehavior(
      'probe_door_rt',
      `export const meta = { name: 'probe_door_rt', description: 'probe', params: {} };
      export async function run(api) {
        const vitals = await api.sense.vitals({});
        const fp = await api.sense.findPlayer({ name: 'Teacher' });
        const chosenDoor = await api.sense.findUtilityBlock({
          kind: 'door',
          maxDistance: 10,
          onlyClosed: true,
          onlyInteractable: true,
          preferNear: fp.position,
        });
        return { vitals, fp, chosenDoor };
      }`,
    );
    assert.equal(regRes.ok, true, JSON.stringify(regRes));

    const started = await rt.runBehavior('probe_door_rt');
    assert.equal(started.ok, true, JSON.stringify(started));
    const dl = Date.now() + 6000;
    while (Date.now() < dl && rt.getStatus().activeBehavior !== null) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const outcome = rt.getStatus().recentOutcomes.find((o) => o.runId === started.runId);
    assert.ok(outcome !== undefined);
    assert.equal(outcome.status, 'completed', outcome.error ?? '');
    const { vitals, fp, chosenDoor } = outcome.output;
    assert.equal(vitals.sheltered, false, '屋外 bot vitals.sheltered 应为 false');

    assert.equal(fp.found, true);
    assert.equal(fp.lineOfSight, false, '门关着时 findPlayer.lineOfSight 应为 false');
    assert.equal(fp.sheltered, true, '屋内玩家 findPlayer.sheltered 应为 true');

    assert.equal(chosenDoor.found, true);
    assert.deepEqual(
      chosenDoor.position,
      { x: 0, y: 64, z: 0 },
      'preferNear 应优先选中通往玩家的正面门而非身旁无关侧门',
    );
    await conn.disconnect();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

await test('内置行为 accompany / approach_player / follow_player：8.4 格隔屋追逐、自动开门与铁门拒止不误脱坑', async () => {
  const runner = new WorkerScriptRunner();
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b.code]));

  // 1. accompany：距离 8.4（< leashRadius=10）但 lineOfSight=false & sheltered=true -> 触发追随、maxDistance=10 开门并带 requireLineOfSight=true 进屋
  {
    const calls = [];
    let doorOpen = false;
    let vitalsSheltered = false;
    let enteredInside = false;
    const bridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        findPlayer: async () => ({
          found: true,
          handle: 'p-1',
          name: 'Teacher',
          position: { x: 0.5, y: 64, z: 4.9 },
          distance: enteredInside ? 2.1 : 8.4,
          crouching: false,
          lookingAtSelf: false,
          lineOfSight: enteredInside,
          sheltered: true,
        }),
        findEntity: async () => ({ found: false }),
        findBlock: async () => ({ found: false }),
        findUtilityBlock: async (args) => {
          calls.push({ ns: 'sense', method: 'findUtilityBlock', args });
          if (args.kind === 'door' && !doorOpen) {
            return {
              found: true,
              kind: 'door',
              name: 'spruce_door',
              position: { x: 0, y: 64, z: 0 },
              distance: 3.1,
              open: false,
              interactable: true,
            };
          }
          return { found: false };
        },
        findSafeSpot: async (args) => {
          calls.push({ ns: 'sense', method: 'findSafeSpot', args });
          return { found: false };
        },
        vitals: async () => ({
          health: 20,
          food: 20,
          position: { x: 0.5, y: 64, z: enteredInside ? 2.8 : -3.5 },
          sheltered: vitalsSheltered,
        }),
      },
      actions: {
        moveNear: async () => ({ ok: true, outcome: 'success' }),
        follow: async (args) => {
          calls.push({ ns: 'actions', method: 'follow', args });
          if (!doorOpen) return { ok: false, outcome: 'failure', reason: 'no_path' };
          enteredInside = true;
          vitalsSheltered = true;
          return { ok: true, outcome: 'success' };
        },
        activateBlock: async (args) => {
          calls.push({ ns: 'actions', method: 'activateBlock', args });
          doorOpen = true;
          return { ok: true, outcome: 'success', open: true, changed: true };
        },
        lookAt: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
        escapePit: async () => {
          calls.push({ ns: 'actions', method: 'escapePit' });
          return { ok: false, outcome: 'failure', reason: 'not_trapped' };
        },
      },
    };
    const h = runner.start(builtins.get('accompany'), { leashRadius: 10, distance: 4, pollIntervalMs: 80 }, bridge, {
      timeoutMs: 6000,
    });
    const dl = Date.now() + 3000;
    while (Date.now() < dl && (!doorOpen || !vitalsSheltered)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await h.stop('done');
    const followCalls = calls.filter((c) => c.method === 'follow');
    assert.ok(followCalls.length >= 2, '8.4 格室内外阻隔应触发 accompany 追随');
    assert.equal(followCalls[0].args.requireLineOfSight, true);
    assert.equal(followCalls[0].args.verticalTolerance, 1.5);
    assert.ok(calls.some((c) => c.method === 'activateBlock'), '遇 no_path 应自动开启挡路木门');
    assert.equal(calls.filter((c) => c.method === 'escapePit').length, 0, '开门后不应误触发 escapePit');
    const findDoorCall = calls.find((c) => c.method === 'findUtilityBlock');
    assert.equal(findDoorCall.args.maxDistance, 10);
    assert.deepEqual(findDoorCall.args.preferNear, { x: 0.5, y: 64, z: 4.9 });
  }

  // 2. approach_player：闭木门受控开启进入；闭铁门诚实返回 iron_door_blocked
  {
    let woodenOpen = false;
    const { bridge: woodBridge } = (() => {
      const b = {
        sense: {
          observe: async () => ({ entities: [], nearbyBlocks: [] }),
          findPlayer: async () => ({
            found: true,
            handle: 'p-1',
            name: 'Teacher',
            position: { x: 0.5, y: 64, z: 4 },
            distance: 7,
            lineOfSight: woodenOpen,
          }),
          findUtilityBlock: async (args) =>
            args.kind === 'door' && !woodenOpen
              ? { found: true, kind: 'door', name: 'spruce_door', position: { x: 0, y: 64, z: 0 }, distance: 2.5, open: false, interactable: true }
              : { found: false },
        },
        actions: {
          moveNear: async (args) =>
            !woodenOpen && args.position.z > 0
              ? { ok: false, outcome: 'failure', reason: 'no_path' }
              : { ok: true, outcome: 'success' },
          activateBlock: async () => {
            woodenOpen = true;
            return { ok: true, outcome: 'success', open: true, changed: true };
          },
          lookAt: async () => ({ ok: true }),
          stopMove: async () => ({ ok: true }),
        },
      };
      return { bridge: b };
    })();
    const woodRes = await runner.start(builtins.get('approach_player'), { targetName: 'Teacher', timeoutMs: 5000 }, woodBridge).done;
    assert.equal(woodRes.output.ok, true);
    assert.equal(woodRes.output.doorsOpened, 1);

    const ironBridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        findPlayer: async () => ({
          found: true,
          handle: 'p-1',
          name: 'Teacher',
          position: { x: 0.5, y: 64, z: 4 },
          distance: 7,
          lineOfSight: false,
        }),
        findUtilityBlock: async (args) =>
          args.kind === 'door' && args.onlyInteractable === false
            ? { found: true, kind: 'door', name: 'iron_door', position: { x: 0, y: 64, z: 0 }, distance: 2.5, open: false, interactable: false }
            : { found: false },
      },
      actions: {
        moveNear: async () => ({ ok: false, outcome: 'failure', reason: 'no_path' }),
        activateBlock: async () => ({ ok: false, outcome: 'failure', reason: 'redstone_only_door' }),
        lookAt: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
      },
    };
    const ironRes = await runner.start(builtins.get('approach_player'), { targetName: 'Teacher', timeoutMs: 5000 }, ironBridge).done;
    assert.equal(ironRes.output.ok, false);
    assert.equal(ironRes.output.reason, 'iron_door_blocked');

    // R1-2: door.distance > 3.5 逼近闭门（居中点, distance: 2.8, 无 requireLineOfSight）；以及玩家走出视线走动时继续追近
    let farDoorOpen = false;
    const farDoorCalls = [];
    const farApproachBridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        findPlayer: async () => ({
          found: true,
          handle: 'p-1',
          name: 'Teacher',
          position: { x: 0.5, y: 64, z: 6.5 },
          distance: 10,
          lineOfSight: farDoorOpen,
        }),
        findUtilityBlock: async (args) =>
          args.kind === 'door' && !farDoorOpen
            ? { found: true, kind: 'door', name: 'spruce_door', position: { x: 0, y: 64, z: 0 }, distance: 5.5, open: false, interactable: true }
            : { found: false },
      },
      actions: {
        moveNear: async (args) => {
          farDoorCalls.push(args);
          if (args.position.z > 1 && !farDoorOpen) {
            return { ok: false, outcome: 'failure', reason: 'no_path' };
          }
          if (args.requireLineOfSight === true && !farDoorOpen && args.position.z <= 1) {
            return { ok: false, outcome: 'failure', reason: 'no_path' };
          }
          return { ok: true, outcome: 'success' };
        },
        activateBlock: async () => {
          farDoorOpen = true;
          return { ok: true, outcome: 'success', open: true, changed: true };
        },
        lookAt: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
      },
    };
    const farRes = await runner.start(builtins.get('approach_player'), { targetName: 'Teacher', timeoutMs: 5000 }, farApproachBridge).done;
    assert.equal(farRes.output.ok, true, 'door.distance > 3.5 时 approach_player 应逼近居中门坐标开门并抵达');
    const doorStepCall = farDoorCalls.find((c) => c.position.x === 0.5 && c.position.z === 0.5);
    assert.ok(doorStepCall !== undefined, '接近闭门必须使用居中坐标 { x: door.x + 0.5, z: door.z + 0.5 }');
    assert.equal(doorStepCall.distance, 2.8);
    assert.equal(doorStepCall.requireLineOfSight, undefined);

    let recheckStep = 0;
    const movingSightBridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        findPlayer: async () => {
          recheckStep += 1;
          return recheckStep <= 1
            ? { found: true, handle: 'p-1', name: 'Teacher', position: { x: 0.5, y: 64, z: 2.5 }, distance: 4, lineOfSight: true }
            : recheckStep === 2
              ? { found: true, handle: 'p-1', name: 'Teacher', position: { x: 2.5, y: 64, z: 4.5 }, distance: 3, lineOfSight: false }
              : { found: true, handle: 'p-1', name: 'Teacher', position: { x: 2.5, y: 64, z: 4.5 }, distance: 1.5, lineOfSight: true };
        },
        findUtilityBlock: async () => ({ found: false }),
      },
      actions: {
        moveNear: async () => ({ ok: true, outcome: 'success' }),
        lookAt: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
      },
    };
    const moveRetryRes = await runner.start(
      builtins.get('approach_player'),
      { targetName: 'Teacher', timeoutMs: 5000 },
      movingSightBridge,
    ).done;
    assert.equal(moveRetryRes.output.ok, true, '抵达快照点后玩家走进新位置且无闭门时应继续追近而不误退');
  }

  // 3. follow_player：铁门阻断时不调用 escapePit，近距隔墙依然追随，且 (2.2, 2.5] 同室不空转
  {
    let followCount = 0;
    let escCount = 0;
    const bridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: -2.0 }, sheltered: false }),
        findPlayer: async () => ({
          found: true,
          handle: 'p-1',
          name: 'Teacher',
          position: { x: 0.5, y: 64, z: 1.5 },
          distance: 2.2,
          lineOfSight: false,
          sheltered: true,
        }),
        findUtilityBlock: async (args) =>
          args.kind === 'door' && args.onlyInteractable === false
            ? { found: true, kind: 'door', name: 'iron_door', position: { x: 0, y: 64, z: 0 }, distance: 1.5, open: false, interactable: false }
            : { found: false },
      },
      actions: {
        follow: async () => {
          followCount += 1;
          return { ok: false, outcome: 'failure', reason: 'no_path' };
        },
        activateBlock: async () => ({ ok: false, outcome: 'failure', reason: 'redstone_only_door' }),
        escapePit: async () => {
          escCount += 1;
          return { ok: false, outcome: 'failure', reason: 'not_trapped' };
        },
        lookAt: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
      },
    };
    const h = runner.start(builtins.get('follow_player'), { targetName: 'Teacher', distance: 3, durationMs: 600, pollIntervalMs: 80 }, bridge, {
      timeoutMs: 3000,
    });
    const res = await h.done;
    assert.equal(res.status, 'completed');
    assert.ok(followCount >= 1, 'distance<=3 但隔墙无视线时 follow_player 仍应追随入室');
    assert.equal(escCount, 0, '遇到闭锁铁门时不得误调用 escapePit');

    // R1-4: 玩家与 Bot 同处室内 distance=2.3 (in (2.2, 2.5]), lineOfSight=true -> 不空转调用 follow
    let sameRoomFollows = 0;
    let sameRoomLooks = 0;
    const sameRoomBridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 1.2 }, sheltered: true }),
        findPlayer: async () => ({
          found: true,
          handle: 'p-1',
          name: 'Teacher',
          position: { x: 0.5, y: 64, z: 3.5 },
          distance: 2.3,
          lineOfSight: true,
          sheltered: true,
        }),
      },
      actions: {
        follow: async () => {
          sameRoomFollows += 1;
          return { ok: true, outcome: 'success' };
        },
        lookAt: async () => {
          sameRoomLooks += 1;
          return { ok: true };
        },
        stopMove: async () => ({ ok: true }),
      },
    };
    await runner.start(
      builtins.get('follow_player'),
      { targetName: 'Teacher', distance: 3, durationMs: 320, pollIntervalMs: 50 },
      sameRoomBridge,
      { timeoutMs: 2500 },
    ).done;
    assert.equal(sameRoomFollows, 0, '同处室内且在距离内时 follow_player 不得空转调用 follow');
    assert.ok(sameRoomLooks >= 2);
  }

  // 4. R1-3 & R1-5: 旁侧无关远距铁门不抑制 escapePit；goto_position 正向挡路铁门返回 iron_door_blocked；gather 首次 no_path 不脱坑
  {
    let unrelatedEscCalls = 0;
    const unrelatedIronBridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 }, sheltered: false }),
        findPlayer: async () => ({
          found: true,
          handle: 'p-1',
          name: 'Teacher',
          position: { x: 3.5, y: 64, z: 0.5 },
          distance: 3.0,
          lineOfSight: false,
          sheltered: false,
        }),
        findUtilityBlock: async (args) =>
          args.kind === 'door' && args.onlyInteractable === false
            ? { found: true, kind: 'door', name: 'iron_door', position: { x: -9, y: 64, z: 0 }, distance: 9.0, open: false, interactable: false }
            : { found: false },
      },
      actions: {
        follow: async () => ({ ok: false, outcome: 'failure', reason: 'no_path' }),
        escapePit: async () => {
          unrelatedEscCalls += 1;
          return { ok: false, outcome: 'failure', reason: 'not_trapped' };
        },
        lookAt: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
      },
    };
    await runner.start(
      builtins.get('follow_player'),
      { targetName: 'Teacher', distance: 2.5, durationMs: 400, pollIntervalMs: 60 },
      unrelatedIronBridge,
      { timeoutMs: 2500 },
    ).done;
    assert.ok(unrelatedEscCalls >= 1, '反方向 9 格远无关铁门不得抑制真实脱坑探测');

    let gotoEscCalls = 0;
    const gotoIronRes = await runner.start(
      builtins.get('goto_position'),
      { x: 6, y: 64, z: 0, timeoutMs: 3000 },
      {
        sense: {
          observe: async () => ({ entities: [], nearbyBlocks: [] }),
          vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
          findUtilityBlock: async (args) =>
            args.kind === 'door' && args.onlyInteractable === false
              ? { found: true, kind: 'door', name: 'iron_door', position: { x: 3, y: 64, z: 0 }, distance: 2.5, open: false, interactable: false }
              : { found: false },
        },
        actions: {
          moveNear: async () => ({ ok: false, outcome: 'failure', reason: 'no_path' }),
          activateBlock: async () => ({ ok: false, outcome: 'failure', reason: 'redstone_only_door' }),
          escapePit: async () => {
            gotoEscCalls += 1;
            return { ok: false, outcome: 'failure', reason: 'not_trapped' };
          },
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 3000 },
    ).done;
    assert.equal(gotoIronRes.output.ok, false);
    assert.equal(gotoIronRes.output.reason, 'iron_door_blocked', 'goto_position 遇挡路铁门应报 iron_door_blocked');
    assert.equal(gotoEscCalls, 0, 'goto_position 遇挡路铁门不得误调用 escapePit');

    let gatherFindCount = 0;
    let gatherMoveCount = 0;
    let gatherEscCount = 0;
    await runner.start(
      builtins.get('gather'),
      { blockName: 'oak_log', targetCount: 1, pollIntervalMs: 30, autoCollectDrops: false, autoUpgradeTools: false },
      {
        sense: {
          observe: async () => ({ entities: [], nearbyBlocks: [] }),
          vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
          inventory: async () => ({ readable: true, emptySlots: 20, items: [], tools: [] }),
          findEntity: async () => ({ found: false }),
          findBlock: async () => {
            gatherFindCount += 1;
            return gatherFindCount === 1
              ? { found: true, name: 'oak_log', position: { x: 3, y: 64, z: 0 }, distance: 3 }
              : { found: true, name: 'oak_log', position: { x: 5, y: 64, z: 0 }, distance: 5 };
          },
        },
        actions: {
          moveNear: async () => {
            gatherMoveCount += 1;
            return gatherMoveCount === 1
              ? { ok: false, outcome: 'failure', reason: 'no_path' }
              : { ok: true, outcome: 'success' };
          },
          dig: async () => ({ ok: true, outcome: 'success', before: 'oak_log', after: 'air' }),
          escapePit: async () => {
            gatherEscCount += 1;
            return { ok: false, outcome: 'failure', reason: 'not_trapped' };
          },
          lookAt: async () => ({ ok: true }),
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 3000 },
    ).done;
    assert.equal(gatherEscCount, 0, 'gather 首次遇 no_path 应先切换下一目标，连续 >=2 次失败才调用 escapePit');
  }
});

await test('Wave 3 导航回归：goto_position 柱面分轴到达/水陆 requireDryLand/escapesUsed 零虚增，approach_player 涉水不假到达', async () => {
  const runner = new WorkerScriptRunner();
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b.code]));

  // 1. goto_position：水下 (9.55, 61.21, -3.5) -> (10, 63, -2) 水平 distXZ=1.57 <= 2 但 dy=1.79 > 1 且 inWater=true，
  //    绝不得假到达；必须传入 verticalTolerance<=1.0 与 requireDryLand:true，脱水上岸后才报 arrived
  {
    let selfState = { x: 9.55, y: 61.21, z: -3.5, inWater: true, onDryLand: false };
    const moveCalls = [];
    let stepNum = 0;
    const res = await runner.start(
      builtins.get('goto_position'),
      { x: 10, y: 63, z: -2, distance: 2, timeoutMs: 6000 },
      {
        sense: {
          vitals: async () => ({
            health: 20,
            food: 20,
            position: { x: selfState.x, y: selfState.y, z: selfState.z },
            inWater: selfState.inWater,
            onDryLand: selfState.onDryLand,
          }),
          findUtilityBlock: async () => ({ found: false }),
        },
        actions: {
          moveNear: async (args) => {
            stepNum += 1;
            moveCalls.push(args);
            if (stepNum === 1) {
              // 模拟首跳仍浮在水面 y=62.5（未登岸）却返回 ok
              selfState = { x: 10, y: 62.5, z: -2.2, inWater: true, onDryLand: false };
              return { ok: true, outcome: 'success' };
            }
            selfState = { x: 10, y: 63, z: -2, inWater: false, onDryLand: true };
            return { ok: true, outcome: 'success' };
          },
          stopMove: async () => ({ ok: true }),
          escapePit: async () => ({ ok: false, outcome: 'failure', reason: 'in_water_not_pit' }),
        },
      },
      { timeoutMs: 6000 },
    ).done;
    assert.equal(res.output?.ok, true, `脱水上岸后应最终 arrived: ${JSON.stringify(res.output)}`);
    assert.equal(res.output?.reason, 'arrived');
    assert.ok(moveCalls.length >= 2, '未上岸前不得仅凭 1 跳假到达');
    assert.equal(moveCalls[0].requireDryLand, true, '水陆转换最终跳必须传 requireDryLand: true');
    assert.ok(moveCalls[0].verticalTolerance <= 1.0, `最终跳 verticalTolerance 应 <= 1.0，实际=${moveCalls[0].verticalTolerance}`);
    assert.equal(res.output?.escapesUsed, 0);
  }

  // 2. goto_position：精确定位 (distance=1) 收紧 verticalTolerance <= 0.75，且在水中 / in_water_not_pit 时 escapesUsed 绝不自增
  {
    const moveCalls = [];
    let escCalls = 0;
    const waterFail = await runner.start(
      builtins.get('goto_position'),
      { x: 10, y: 63, z: -2, distance: 1, timeoutMs: 6000 },
      {
        sense: {
          vitals: async () => ({
            health: 20,
            food: 20,
            position: { x: 9.5, y: 61.5, z: -3.5 },
            inWater: true,
            onDryLand: false,
          }),
          findUtilityBlock: async () => ({ found: false }),
        },
        actions: {
          moveNear: async (args) => {
            moveCalls.push(args);
            return { ok: false, outcome: 'failure', reason: 'no_path' };
          },
          stopMove: async () => ({ ok: true }),
          escapePit: async () => {
            escCalls += 1;
            return { ok: false, outcome: 'failure', reason: 'in_water_not_pit', output: { action: 'in_water_not_pit', pillarsPlaced: 0, escaped: false } };
          },
        },
      },
      { timeoutMs: 6000 },
    ).done;
    assert.equal(waterFail.output?.ok, false);
    assert.equal(waterFail.output?.escapesUsed, 0, '水中阻塞绝不得虚增 escapesUsed');
    assert.equal(escCalls, 0, 'vitals.inWater=true 时不应触发 escapePit');
    assert.ok(moveCalls[0].verticalTolerance <= 0.75, `精确定位 verticalTolerance 应 <= 0.75，实际=${moveCalls[0].verticalTolerance}`);

    // 即使旧 vitals 未标 inWater，若 escapePit 返回 in_water_not_pit 也绝不计入 escapesUsed
    let pitReturnCount = 0;
    const legacyInWaterFail = await runner.start(
      builtins.get('goto_position'),
      { x: 10, y: 63, z: -2, distance: 2, timeoutMs: 6000 },
      {
        sense: {
          vitals: async () => ({ health: 20, food: 20, position: { x: 9.5, y: 61.5, z: -3.5 } }),
          findUtilityBlock: async () => ({ found: false }),
        },
        actions: {
          moveNear: async () => ({ ok: false, outcome: 'failure', reason: 'no_path' }),
          stopMove: async () => ({ ok: true }),
          escapePit: async () => {
            pitReturnCount += 1;
            return { ok: false, outcome: 'failure', reason: 'in_water_not_pit', action: 'in_water_not_pit' };
          },
        },
      },
      { timeoutMs: 6000 },
    ).done;
    assert.ok(pitReturnCount >= 1);
    assert.equal(legacyInWaterFail.output?.escapesUsed, 0, 'escapePit 返回 in_water_not_pit 时 escapesUsed 必须为 0');

    // 实处封闭坑洞真实脱坑成功 -> escapesUsed === 1
    let trapped = true;
    const realPitRes = await runner.start(
      builtins.get('goto_position'),
      { x: 10, y: 64, z: 0, distance: 2, timeoutMs: 6000 },
      {
        sense: {
          vitals: async () => ({
            health: 20,
            food: 20,
            position: trapped ? { x: 0.5, y: 62, z: 0.5 } : { x: 10, y: 64, z: 0 },
            inWater: false,
            onDryLand: true,
          }),
          findUtilityBlock: async () => ({ found: false }),
        },
        actions: {
          moveNear: async () =>
            trapped
              ? { ok: false, outcome: 'failure', reason: 'no_path' }
              : { ok: true, outcome: 'success' },
          stopMove: async () => ({ ok: true }),
          escapePit: async () => {
            trapped = false;
            return { ok: true, outcome: 'success', pillarsPlaced: 2, harvestedBlocks: 0, escaped: true };
          },
        },
      },
      { timeoutMs: 6000 },
    ).done;
    assert.equal(realPitRes.output?.ok, true);
    assert.equal(realPitRes.output?.escapesUsed, 1, '实处坑洞真实脱坑成功后 escapesUsed 应为 1');
  }

  // 3. approach_player：水中接近干岸玩家时传 verticalTolerance<=1.0 + requireDryLand:true，且未上岸不假到达
  {
    let selfWater = true;
    const appMoves = [];
    const appRes = await runner.start(
      builtins.get('approach_player'),
      { targetName: 'Teacher', distance: 2, timeoutMs: 6000 },
      {
        sense: {
          vitals: async () => ({
            health: 20,
            food: 20,
            position: selfWater ? { x: 9.5, y: 61.5, z: -3.5 } : { x: 10, y: 63, z: -2.2 },
            inWater: selfWater,
            onDryLand: !selfWater,
          }),
          findPlayer: async () => ({
            found: true,
            handle: 'p-1',
            name: 'Teacher',
            position: { x: 10, y: 63, z: -2 },
            distance: 2.2,
            lineOfSight: true,
            onDryLand: true,
          }),
          findUtilityBlock: async () => ({ found: false }),
        },
        actions: {
          moveNear: async (args) => {
            appMoves.push(args);
            if (appMoves.length >= 2) {
              selfWater = false;
            }
            return { ok: true, outcome: 'success' };
          },
          lookAt: async () => ({ ok: true }),
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 6000 },
    ).done;
    assert.equal(appRes.output?.ok, true);
    assert.equal(appRes.output?.reason, 'arrived');
    assert.ok(appMoves.length >= 2, '仍处水中时不得仅凭 1 跳假到达干岸玩家');
    assert.equal(appMoves[0].requireDryLand, true, '水中接近干岸玩家必须传 requireDryLand: true');
    assert.ok(appMoves[0].verticalTolerance <= 1.0, `approach_player verticalTolerance 应 <= 1.0，实际=${appMoves[0].verticalTolerance}`);
  }

  // 4. 浅水站在实地 (inWater: true, onGround: true) 时，goto_position 与 move_direction 尊重显式 allowDig/allowPlace 并允许梯级重试
  {
    const shallowGotoMoves = [];
    let shallowPos = { x: 0.5, y: 64, z: 0.5 };
    const shallowGoto = await runner.start(
      builtins.get('goto_position'),
      { x: 3, y: 64, z: 0, distance: 1, allowDig: true, allowPlace: true, timeoutMs: 4000 },
      {
        sense: {
          vitals: async () => ({
            health: 20,
            food: 20,
            position: shallowPos,
            inWater: shallowPos.x < 1,
            onGround: true,
          }),
          findUtilityBlock: async () => ({ found: false }),
        },
        actions: {
          moveNear: async (args) => {
            shallowGotoMoves.push(args);
            shallowPos = { x: 3, y: 64, z: 0 };
            return { ok: true, outcome: 'success' };
          },
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 4000 },
    ).done;
    assert.equal(shallowGoto.output?.ok, true);
    assert.equal(shallowGotoMoves[0]?.allowDig, true, '水中不得覆写调用方显式传入的 allowDig=true');
    assert.equal(shallowGotoMoves[0]?.allowPlace, true, '水中不得覆写调用方显式传入的 allowPlace=true');

    const shallowDefaultMoves = [];
    await runner.start(
      builtins.get('move_direction'),
      { direction: 'east', steps: 2, timeoutMs: 4000 },
      {
        sense: {
          vitals: async () => ({
            health: 20,
            food: 20,
            position: { x: 0.5, y: 64, z: 0.5 },
            inWater: true,
            onGround: true,
          }),
        },
        actions: {
          moveNear: async (args) => {
            shallowDefaultMoves.push(args);
            return { ok: false, outcome: 'failure', reason: 'no_path' };
          },
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 4000 },
    ).done;
    assert.equal(
      shallowDefaultMoves.some((m) => m.allowDig === true),
      false,
      'move_direction 浅水未显式传 allowDig 时也不得隐式尝试 allowDig',
    );

    let mdDigTried = false;
    const shallowDir = await runner.start(
      builtins.get('move_direction'),
      { direction: 'east', steps: 2, allowDig: true, timeoutMs: 4000 },
      {
        sense: {
          vitals: async () => ({
            health: 20,
            food: 20,
            position: mdDigTried ? { x: 2.5, y: 64, z: 0.5 } : { x: 0.5, y: 64, z: 0.5 },
            inWater: !mdDigTried,
            onGround: true,
          }),
        },
        actions: {
          moveNear: async (args) => {
            if (args.allowDig === true) {
              mdDigTried = true;
              return { ok: true, outcome: 'success' };
            }
            return { ok: false, outcome: 'failure', reason: 'no_path' };
          },
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 4000 },
    ).done;
    assert.equal(mdDigTried, true, 'move_direction 浅水显式传 allowDig:true 时应尊重调用方');
    assert.equal(shallowDir.output?.ok, true);

    // 深水浮游 (inWater: true, onGround: false) 时，未显式传 allowDig 时仍抑制隐式 allowDig/allowPlace；显式 allowDig: true 则尊重调用方
    const deepGotoMoves = [];
    const deepGoto = await runner.start(
      builtins.get('goto_position'),
      { x: 4, y: 64, z: 0, distance: 1, timeoutMs: 3000 },
      {
        sense: {
          vitals: async () => ({
            health: 20,
            food: 20,
            position: { x: 0.5, y: 64, z: 0.5 },
            inWater: true,
            onGround: false,
          }),
          findUtilityBlock: async () => ({ found: false }),
        },
        actions: {
          moveNear: async (args) => {
            deepGotoMoves.push(args);
            return { ok: false, outcome: 'failure', reason: 'no_path' };
          },
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 4000 },
    ).done;
    assert.equal(deepGoto.output?.ok, false);
    assert.equal(
      deepGotoMoves.some((m) => m.allowDig === true),
      false,
      '深水浮游未显式传 allowDig 时不得开启隐式 allowDig 重试',
    );

    const deepMdMoves = [];
    await runner.start(
      builtins.get('move_direction'),
      { direction: 'east', steps: 2, timeoutMs: 3000 },
      {
        sense: {
          vitals: async () => ({
            health: 20,
            food: 20,
            position: { x: 0.5, y: 64, z: 0.5 },
            inWater: true,
            onGround: false,
          }),
        },
        actions: {
          moveNear: async (args) => {
            deepMdMoves.push(args);
            return { ok: false, outcome: 'failure', reason: 'no_path' };
          },
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 4000 },
    ).done;
    assert.equal(
      deepMdMoves.some((m) => m.allowDig === true),
      false,
      'move_direction 深水浮游未显式传 allowDig 时不得隐式尝试 allowDig',
    );
  }
});

console.log('');
if (failed > 0) {
  console.error(`FAIL ${failed} / ${passed + failed}`);
  process.exit(1);
}
console.log(`PASS ${passed} / ${passed + failed}`);
