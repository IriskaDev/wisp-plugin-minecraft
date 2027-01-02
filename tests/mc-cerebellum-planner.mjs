#!/usr/bin/env node
/**
 * Cerebellum v2 Layer 3 · 3D 跨版本 A* 寻路器与 DoorAwareMovements 深水增强离线回归测试。
 *
 * 覆盖：
 *   1. Baritone ActionCosts 常数、FALL_N_BLOCKS_COST[0..4096] 精确性与启发式可采纳性；
 *   2. VirtualWorldReader 分支隔离、CHEAP_SCAFFOLD_BLOCKS 统计、先挖阻挡再搭桥/垫脚、自然冰融水；
 *   3. 深水 y=58 + 4 种水草（seagrass/tall_seagrass/kelp/kelp_plant）垂升 y_surf=62 并严格 +1 登 y=63 岸，
 *      同列连续水升每 6 格折叠检查点，bubble_column 与 waterlogged 实心块避让；
 *   4. 冰盖下 allowFragileIceBreak=false 寻气穴游出 vs true 开 1x1 自然冰洞上冰，ProtectedZones/浮冰拒拆；
 *   5. 7-10+ 格绕路走木门（居中 0.59375/0.40625 + open_door + 禁斜切）严格优于破墙，铁门拒开，
 *      强建材/功能锚点保护 vs 孤立圆石拆通道；
 *   6. 3 格沟壑廉价圆石搭桥 vs 无廉价建材 no_path、先挖阻挡再垫脚；
 *   7. ProtectedZones 保护与移除后可拆旧、autonomyChecker 与 SpatialTargetBlacklist 协同；
 *   8. DoorAwareMovements 保留既有默认契约并同步通过深水 + 4 种水草 + sanitizeDoorWaypoints 幂等折叠校验。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Vec3 } from 'vec3';

const require = createRequire(import.meta.url);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = join(REPO_ROOT, 'dist');
const importDist = (rel) => import(pathToFileURL(join(DIST_DIR, rel)).href);

const {
  AStarPlanner,
  BinaryMinHeap,
  BREAK_ADDITIONAL_PENALTY,
  BRIDGE_EXTRA_PENALTY,
  COST_HEURISTIC,
  DEEP_WATER_HORIZ_PENALTY,
  DEFAULT_MAX_PATH_SCAFFOLD_BLOCKS,
  FALL_N_BLOCKS_COST,
  FARMLAND_STEP_PENALTY,
  FARMLAND_TRAMPLE_RISK_PENALTY,
  JUMP_ONE_BLOCK_COST,
  JUMP_PENALTY,
  LADDER_OR_WATER_UP_COST,
  PILLAR_EXTRA_PENALTY,
  PIT_TRAP_DROP_PENALTY,
  PLACE_BLOCK_PENALTY,
  SNEAK_ONE_BLOCK_COST,
  SPRINT_ONE_BLOCK_COST,
  UPHILL_ASCEND_EXTRA_PENALTY,
  VirtualWorldReader,
  WALK_ONE_BLOCK_COST,
  WALK_ONE_IN_WATER_COST,
  WATER_PILLAR_UP_COST,
  countCheapScaffoldInventory,
  formatDirectedMoveEdgeKey,
} = await importDist('cerebellum/planner/index.js');

const { BlockSemanticsAdapter } = await importDist('cerebellum/adapter/index.js');
const { BuildingProtectionClassifier, ProtectedZoneRegistry } = await importDist('cerebellum/safety/index.js');
const {
  BREAK_BASE_PENALTY,
  BREAK_INTERACTION_OVERHEAD_TICKS,
  FENCE_GATE_TRANSIT_PENALTY,
  OWN_BLUEPRINT_BREAK_PENALTY,
  computeBreakCost,
} = await importDist('cerebellum/planner/costs.js');
const { ProgressiveUnstuck } = await importDist('cerebellum/recovery/unstuck-ladder.js');
const { SpatialTargetBlacklist } = await importDist('cerebellum/recovery/spatial-blacklist.js');
const {
  createDoorAwareMovements,
  installDoorAwarePathfinding,
  sanitizeDoorWaypoints,
} = await importDist('connection/door-movements.js');
const { makeNearGoal, isPositionDryLand } = await importDist('primitives/movement.js');
const { isTrappedInPit } = await importDist('primitives/pit-escape.js');

const pf = require('mineflayer-pathfinder');
const minecraftData = require('minecraft-data');
const prismarineBlock = require('prismarine-block');

const registry = minecraftData('1.21.1');
const Block = prismarineBlock(registry);

let passed = 0;
let failed = 0;

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name} (${Date.now() - t0}ms)`);
    console.error(err);
  }
}

function makeBlockFromState(name, props = {}, pos = new Vec3(0, 64, 0)) {
  const def = registry.blocksByName[name];
  assert.ok(def, `unknown block ${name}`);
  let blk = Block.fromStateId(def.minStateId, 0);
  if (Object.keys(props).length > 0) {
    const stateCount = def.maxStateId - def.minStateId + 1;
    let matched = null;
    for (let i = 0; i < stateCount; i += 1) {
      const cand = Block.fromStateId(def.minStateId + i, 0);
      const p = cand.getProperties();
      const ok = Object.entries(props).every(([k, v]) => String(p[k]) === String(v));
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

function createRealBlockWorldBot(initialPos, opts = {}) {
  const blocks = new Map();
  const key = (x, y, z) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;

  const defaultFloorY = opts.defaultFloorY ?? 63;
  const defaultFloorName = opts.defaultFloorName ?? 'stone';
  const defaultAirYMin = defaultFloorY + 1;

  const setBlock = (x, y, z, name, props = {}) => {
    const fx = Math.floor(x);
    const fy = Math.floor(y);
    const fz = Math.floor(z);
    blocks.set(key(fx, fy, fz), { name, props, pos: new Vec3(fx, fy, fz) });
  };

  if (opts.flatFloor !== false) {
    for (let x = -16; x <= 16; x += 1) {
      for (let z = -16; z <= 16; z += 1) {
        setBlock(x, defaultFloorY - 1, z, 'stone');
        setBlock(x, defaultFloorY, z, defaultFloorName);
      }
    }
  }

  let items = [...(opts.items ?? [])];
  const bot = new EventEmitter();
  bot.version = '1.21.1';
  bot.registry = registry;
  bot.game = { minY: -64, dimension: opts.dimension ?? 'overworld' };
  bot.entities = {};
  bot.entity = {
    id: 1,
    position: new Vec3(initialPos.x, initialPos.y, initialPos.z),
    velocity: new Vec3(0, 0, 0),
    onGround: opts.onGround ?? true,
    isInWater: opts.isInWater ?? false,
    effects: {},
  };
  bot.heldItem = items[0] ?? null;
  bot.inventory = {
    items: () => items,
    slots: [],
  };
  bot.setItems = (nextItems) => {
    items = [...nextItems];
    bot.heldItem = items[0] ?? null;
  };
  bot.blockAt = (pos) => {
    const fx = Math.floor(pos.x);
    const fy = Math.floor(pos.y);
    const fz = Math.floor(pos.z);
    const entry = blocks.get(key(fx, fy, fz));
    if (entry) return makeBlockFromState(entry.name, entry.props, entry.pos);
    if (fy < defaultAirYMin) {
      return makeBlockFromState('stone', {}, new Vec3(fx, fy, fz));
    }
    return makeBlockFromState('air', {}, new Vec3(fx, fy, fz));
  };
  bot.dig = async () => {};
  bot.placeBlock = async () => {};
  bot.attack = async () => {};
  bot.equip = async () => {};
  bot.entityById = () => null;
  bot.itemByName = (name) => items.find((i) => i.name === name) ?? null;
  bot.waitForTicks = async () => {};
  bot.chat = () => {};
  bot.setControlState = () => {};
  bot.clearControlStates = () => {};

  return { bot, setBlock };
}

function makePickaxeItem(name = 'stone_pickaxe') {
  const itemDef = registry.itemsByName[name];
  return {
    name,
    type: itemDef.id,
    count: 1,
    slot: 36,
    maxDurability: itemDef.maxDurability ?? 131,
    durabilityUsed: 0,
  };
}

// ----------------------------------------------------------------------------
// 1. costs.ts & BinaryMinHeap & VirtualWorldReader
// ----------------------------------------------------------------------------

await test('1. costs.ts ActionCosts 常数、FALL_N_BLOCKS_COST[0..4096] 与可采纳性校验', () => {
  assert.equal(WALK_ONE_BLOCK_COST, 20 / 4.317);
  assert.equal(SPRINT_ONE_BLOCK_COST, 20 / 5.612);
  assert.equal(WALK_ONE_IN_WATER_COST, 20 / 2.2);
  assert.equal(LADDER_OR_WATER_UP_COST, 20 / 2.35);
  assert.equal(SNEAK_ONE_BLOCK_COST, 20 / 1.3);
  assert.equal(JUMP_PENALTY, 2);
  assert.equal(PLACE_BLOCK_PENALTY, 20);
  assert.equal(BREAK_ADDITIONAL_PENALTY, 2);
  assert.equal(COST_HEURISTIC, 3.563);
  assert.equal(WATER_PILLAR_UP_COST, 0.5);
  assert.equal(DEEP_WATER_HORIZ_PENALTY, 4);

  assert.equal(FALL_N_BLOCKS_COST.length, 4097);
  assert.equal(FALL_N_BLOCKS_COST[0], 0);
  for (let i = 1; i <= 4096; i += 1) {
    assert.ok(FALL_N_BLOCKS_COST[i] > FALL_N_BLOCKS_COST[i - 1], `FALL[${i}] must strictly increase`);
  }
  assert.ok(JUMP_ONE_BLOCK_COST > 3.0 && JUMP_ONE_BLOCK_COST < 4.0);
  assert.ok(COST_HEURISTIC <= SPRINT_ONE_BLOCK_COST, '启发式必须 <= 疾跑单格代价以保可采纳性');

  const heap = new BinaryMinHeap((a, b) => a.f - b.f);
  const n1 = { f: 10, heapIndex: -1 };
  const n2 = { f: 4, heapIndex: -1 };
  const n3 = { f: 7, heapIndex: -1 };
  heap.push(n1);
  heap.push(n2);
  heap.push(n3);
  n1.f = 2;
  heap.update(n1);
  assert.equal(heap.pop(), n1);
  assert.equal(heap.pop(), n2);
  assert.equal(heap.pop(), n3);
  assert.equal(heap.isEmpty(), true);
});

await test('2. VirtualWorldReader 分支隔离、廉价建材统计、先挖阻挡再放块与自然冰融水', () => {
  const { bot, setBlock } = createRealBlockWorldBot(
    { x: 0.5, y: 64, z: 0.5 },
    {
      items: [
        { name: 'diamond_block', count: 64 },
        { name: 'oak_planks', count: 32 },
        { name: 'sand', count: 16 },
        { name: 'dirt', count: 2 },
        { name: 'cobblestone', count: 3 },
      ],
    },
  );
  const inv = countCheapScaffoldInventory(bot);
  assert.equal(inv.total, 5, '仅统计 CHEAP_SCAFFOLD_BLOCKS，严禁计入钻石块/木板/沙子');
  assert.equal(inv.counts.get('dirt'), 2);
  assert.equal(inv.counts.get('cobblestone'), 3);

  setBlock(1, 63, 0, 'air');
  setBlock(1, 62, 0, 'air');
  setBlock(1, 64, 0, 'stone');

  const root = new VirtualWorldReader(bot);
  const branchA = root.clone();
  branchA.applyBreak({ x: 1, y: 64, z: 0 });
  assert.equal(branchA.readAt({ x: 1, y: 64, z: 0 }).semantics.isAir, true);
  assert.equal(root.readAt({ x: 1, y: 64, z: 0 }).semantics.name, 'stone', '分叉修改不得污染父分支');

  assert.equal(branchA.canPlaceAgainst({ x: 1, y: 63, z: 0 }).ok, true, '紧邻 (0,63,0) 可依附搭桥');
  const placed1 = branchA.applyPlace({ x: 1, y: 63, z: 0 });
  assert.equal(placed1, 'dirt');
  assert.equal(branchA.scaffoldBudget, 4);
  assert.equal(branchA.isVirtuallyPlaced({ x: 1, y: 63, z: 0 }), true);

  // 自然冰覆于水体之上破坏后应融成水，非水中冰块破坏后为空气
  setBlock(0, 61, 0, 'water', { level: 0 });
  setBlock(0, 62, 0, 'ice');
  setBlock(2, 64, 0, 'ice');
  const branchIce = root.clone();
  branchIce.applyBreak({ x: 0, y: 62, z: 0 });
  branchIce.applyBreak({ x: 2, y: 64, z: 0 });
  assert.equal(branchIce.readAt({ x: 0, y: 62, z: 0 }).semantics.isSwimmableWater, true);
  assert.equal(branchIce.readAt({ x: 2, y: 64, z: 0 }).semantics.isAir, true);
});

// ----------------------------------------------------------------------------
// 3. 深水 y=58 + 4 种水草登 y=63 岸 + 折叠检查点 + 避让气泡柱/含水实心块
// ----------------------------------------------------------------------------

await test('3. 深水 y=58 + 4 种水草垂升 y_surf=62 并严格 +1 登 y=63 岸（避开气泡柱与水logged实心块）', () => {
  const { bot, setBlock } = createRealBlockWorldBot(
    { x: 0.5, y: 58, z: 0.5 },
    { flatFloor: false, defaultFloorY: 57, isInWater: true, onGround: false },
  );

  // 湖底 y=57，水体 y=58..62（其中 x=0..3 混杂 4 种水草）
  for (let x = -1; x <= 3; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      setBlock(x, 57, z, 'stone');
      for (let y = 58; y <= 62; y += 1) {
        setBlock(x, y, z, 'water', { level: 0 });
      }
    }
  }
  setBlock(0, 58, 0, 'kelp_plant');
  setBlock(0, 59, 0, 'kelp_plant');
  setBlock(0, 60, 0, 'kelp_plant');
  setBlock(0, 61, 0, 'kelp');
  setBlock(0, 62, 0, 'seagrass');
  setBlock(1, 62, 0, 'tall_seagrass', { half: 'upper' });
  setBlock(1, 61, 0, 'tall_seagrass', { half: 'lower' });

  // 在直通岸边 (4,62,0) 放置 bubble_column 与含水楼梯阻挡，迫使路径绕开它们从 z=1 的干净岸边登岸
  setBlock(3, 62, 0, 'bubble_column', { drag: true });
  setBlock(3, 61, 0, 'bubble_column', { drag: true });
  setBlock(4, 62, 0, 'oak_stairs', { waterlogged: true });

  // 干净干岸：x >= 4 且 z !== 0 的位置在 y=62 为 grass_block（表面站位 y=63）
  for (let x = 4; x <= 6; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      if (x === 4 && z === 0) continue;
      setBlock(x, 62, z, 'grass_block');
      setBlock(x, 63, z, 'air');
      setBlock(x, 64, z, 'air');
    }
  }

  const planner = new AStarPlanner();
  const plan = planner.plan(
    bot,
    { x: 0.5, y: 58, z: 0.5 },
    { kind: 'near', x: 5.5, y: 63, z: 0.5, tolerance: 1.5, verticalTolerance: 1.5, requireDryLand: true },
  );

  assert.equal(plan.status, 'success', `期望成功登岸，实得 ${plan.status}: ${plan.failureReason ?? ''}`);
  assert.ok(plan.moves.length >= 2);
  assert.equal(plan.moves[0].kind, 'water_pillar_up', '湖底首要动作必须为竖直 water_pillar_up 上浮');
  assert.equal(plan.moves[0].from.y, 58);
  assert.equal(plan.moves[0].to.y, 62, '58->62 连续 4 格无破块 water_pillar_up 应折叠为直达 y_surf=62 检查点');

  // 严禁在 y=58..61 盲目横游
  const deepHorizMoves = plan.moves.filter(
    (m) => m.kind === 'traverse' && m.from.y < 62 && (m.to.x !== m.from.x || m.to.z !== m.from.z),
  );
  assert.equal(deepHorizMoves.length, 0, '开放水下内部格禁止盲目横游');

  // 登岸步骤必须为 water_exit_ascend 且严格 +1（62 -> 63）
  const exitStep = plan.moves.find((m) => m.kind === 'water_exit_ascend');
  assert.ok(exitStep !== undefined, '必须通过 water_exit_ascend 跨上 y=63 岸边');
  assert.equal(exitStep.from.y, 62);
  assert.equal(exitStep.to.y, 63);

  // 不得经过 bubble_column (3,62,0) 或 waterlogged oak_stairs (4,62,0)
  assert.equal(
    plan.moves.some((m) => m.to.x === 3 && m.to.z === 0),
    false,
    '必须避开 bubble_column',
  );
  assert.equal(
    plan.moves.some((m) => m.to.x === 4 && m.to.z === 0),
    false,
    '必须避开 waterlogged 实心楼梯',
  );

  // 验证超深水柱（14 格：y=48 -> y=62）按每 6 格保留检查点折叠
  for (let y = 48; y <= 57; y += 1) {
    setBlock(0, y, 0, 'water', { level: 0 });
  }
  setBlock(0, 47, 0, 'stone');
  const deepPlan = planner.plan(
    bot,
    { x: 0.5, y: 48, z: 0.5 },
    { kind: 'escape_water' },
  );
  assert.equal(deepPlan.status, 'success');
  const pillarSteps = deepPlan.moves.filter((m) => m.kind === 'water_pillar_up');
  assert.equal(pillarSteps.length, 3, '14 格垂直水升应折叠为 6+6+2 共 3 个检查点');
  assert.deepEqual(
    pillarSteps.map((s) => [s.from.y, s.to.y]),
    [
      [48, 54],
      [54, 60],
      [60, 62],
    ],
  );
});

// ----------------------------------------------------------------------------
// 4. 冰盖下 allowFragileIceBreak（避险 vs 开洞上冰）与 ProtectedZones/dense_ice 保护
// ----------------------------------------------------------------------------

await test('4. 冰盖下 allowFragileIceBreak=false 寻洞/拒拆 vs true 敲开 1x1 自然冰洞登 y=63 冰面', () => {
  const { bot, setBlock } = createRealBlockWorldBot(
    { x: 0.5, y: 58, z: 0.5 },
    { flatFloor: false, defaultFloorY: 57, isInWater: true, onGround: false },
  );

  // 水深 58..61，冰盖覆盖于 y=62（站在冰上为 y=63）
  for (let x = -2; x <= 5; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      setBlock(x, 57, z, 'stone');
      for (let y = 58; y <= 61; y += 1) {
        setBlock(x, y, z, 'water', { level: 0 });
      }
      setBlock(x, 62, z, 'ice');
    }
  }

  const zones = new ProtectedZoneRegistry();
  const planner = new AStarPlanner({ zones });
  const goal = { kind: 'near', x: 1.5, y: 63, z: 0.5, tolerance: 1.5, verticalTolerance: 1, requireDryLand: true };

  // 4a. 全封闭冰盖且 allowFragileIceBreak=false -> no_path
  const sealedNoBreak = planner.plan(bot, { x: 0.5, y: 58, z: 0.5 }, goal, {
    allowFragileIceBreak: false,
    allowDig: false,
  });
  assert.equal(sealedNoBreak.status, 'no_path', '禁止破冰时全封闭冰盖应诚实返回 no_path');

  // 4b. allowFragileIceBreak=true -> 上浮至 y=60，破 (0,62,0) 1x1 自然冰洞，登 y=63 冰面
  const iceBreakPlan = planner.plan(bot, { x: 0.5, y: 58, z: 0.5 }, goal, {
    allowFragileIceBreak: true,
    allowDig: false,
  });
  assert.equal(iceBreakPlan.status, 'success', `allowFragileIceBreak=true 应成功上冰: ${iceBreakPlan.failureReason ?? ''}`);
  const breakOps = iceBreakPlan.moves.flatMap((m) => m.blockOps.filter((op) => op.kind === 'break'));
  assert.equal(breakOps.length, 1, '应仅敲开 1 格 1x1 自然冰洞');
  assert.deepEqual(breakOps[0].pos, { x: 0, y: 62, z: 0 });
  const exitIce = iceBreakPlan.moves.find((m) => m.kind === 'water_exit_ascend');
  assert.ok(exitIce !== undefined && exitIce.from.y === 62 && exitIce.to.y === 63);

  // 4c. 冰盖位于 ProtectedZone 内（即使脆弱冰且 allowFragileIceBreak=true）或为 packed_ice -> 严禁破坏
  const iceZone = zones.registerZone({
    id: 'protected-ice',
    kind: 'custom_build',
    min: { x: -2, y: 62, z: -2 },
    max: { x: 5, y: 62, z: 2 },
  });
  const zoneIceBlocked = planner.plan(bot, { x: 0.5, y: 58, z: 0.5 }, goal, {
    allowFragileIceBreak: true,
    allowDig: true,
  });
  assert.equal(zoneIceBlocked.status, 'no_path', 'ProtectedZone 内脆弱冰即使 allowFragileIceBreak=true 也不得破除');
  zones.removeZone(iceZone.id);

  for (let x = -2; x <= 5; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      setBlock(x, 62, z, 'packed_ice');
    }
  }
  const denseIceBlocked = planner.plan(bot, { x: 0.5, y: 58, z: 0.5 }, goal, {
    allowFragileIceBreak: true,
    allowDig: true,
  });
  assert.equal(denseIceBlocked.status, 'no_path', 'packed_ice 即使 allowFragileIceBreak=true 也不得在冰逃逸中破坏');

  // 4d. 恢复自然 ice，但在 3 格处 (3,62,0) 有现成开放水洞且 allowFragileIceBreak=false -> 贴顶侧游至 (3,60,0) 再上浮
  for (let x = -2; x <= 5; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      setBlock(x, 62, z, 'ice');
    }
  }
  setBlock(3, 62, 0, 'water', { level: 0 });
  const openHolePlan = planner.plan(
    bot,
    { x: 0.5, y: 58, z: 0.5 },
    { kind: 'near', x: 4.5, y: 63, z: 0.5, tolerance: 1.5, verticalTolerance: 1, requireDryLand: true },
    { allowFragileIceBreak: false, allowDig: false },
  );
  assert.equal(openHolePlan.status, 'success', '禁破冰但有气穴冰洞时应贴顶侧游寻洞上岸');
  assert.equal(
    openHolePlan.moves.some((m) => m.blockOps.length > 0),
    false,
    '走现成冰洞不得产生破冰操作',
  );
});

// ----------------------------------------------------------------------------
// 5. 受控绕木门/绕建材 vs 孤立圆石拆通道 & 铁门拒开
// ----------------------------------------------------------------------------

await test('5. 9 格绕路走木门（0.59375 居中 + open_door + 禁斜切）严格优于拆墙，铁门拒开，孤立圆石可拆通道', () => {
  // 5a. 一堵隔离墙将 x<2 与 x>2 隔开：正前方 (2,64..65,0) 是可拆孤立圆石，旁边 z=4..5 绕到 (2,64..65,5) 是一扇闭木门
  // 走门绕路共约 10 步（2+5+3=10），成本 (~46 + 4 = 50) 严格低于拆 2 格圆石 (~120)
  const { bot, setBlock } = createRealBlockWorldBot(
    { x: 0.5, y: 64, z: 0.5 },
    { items: [makePickaxeItem('stone_pickaxe')] },
  );

  for (let z = -6; z <= 6; z += 1) {
    setBlock(2, 64, z, 'cobblestone');
    setBlock(2, 65, z, 'cobblestone');
  }
  // 绕路终点限制为 z=5 门洞（z=-6/z=6 用基岩封死，保证不从墙外无限绕走）
  setBlock(2, 64, -7, 'bedrock');
  setBlock(2, 65, -7, 'bedrock');
  setBlock(2, 64, 7, 'bedrock');
  setBlock(2, 65, 7, 'bedrock');
  for (let z = -7; z <= 7; z += 1) {
    if (z === 5) continue;
    setBlock(2, 66, z, 'bedrock');
  }
  for (let x = -4; x <= 6; x += 1) {
    for (const zWall of [-7, 7]) {
      setBlock(x, 64, zWall, 'bedrock');
      setBlock(x, 65, zWall, 'bedrock');
      setBlock(x, 66, zWall, 'bedrock');
    }
  }
  for (let z = -7; z <= 7; z += 1) {
    for (const xWall of [-4, 6]) {
      setBlock(xWall, 64, z, 'bedrock');
      setBlock(xWall, 65, z, 'bedrock');
      setBlock(xWall, 66, z, 'bedrock');
    }
  }

  // 在 (2, 64..65, 5) 放关闭的云杉木门（facing='east', hinge='left' -> 开门后允许 X 穿行，门缝 centerDz = 0.59375）
  setBlock(2, 64, 5, 'spruce_door', { facing: 'east', half: 'lower', hinge: 'left', open: false });
  setBlock(2, 65, 5, 'spruce_door', { facing: 'east', half: 'upper', hinge: 'left', open: false });
  // 门外也放 oak_planks 门框模拟真实建筑墙体
  setBlock(2, 64, 4, 'oak_planks');
  setBlock(2, 65, 4, 'oak_planks');
  setBlock(2, 64, 6, 'oak_planks');
  setBlock(2, 65, 6, 'oak_planks');
  setBlock(2, 66, 5, 'oak_planks');

  const planner = new AStarPlanner();
  const goal = { kind: 'exact', x: 4, y: 64, z: 0 };

  const doorDetourPlan = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, goal, {
    allowDig: true,
    allowOpenDoors: true,
  });
  assert.equal(doorDetourPlan.status, 'success');
  assert.equal(
    doorDetourPlan.moves.some((m) => m.blockOps.some((op) => op.kind === 'break')),
    false,
    '存在 10 格绕路走门时绝不破墙',
  );
  const doorMove = doorDetourPlan.moves.find((m) => m.kind === 'doorway');
  assert.ok(doorMove !== undefined, '必须生成 doorway 步骤走门');
  assert.deepEqual(doorMove.blockOps, [
    { kind: 'open_door', pos: { x: 2, y: 64, z: 5 }, expectedBlockName: 'spruce_door' },
  ]);
  assert.ok(
    Math.abs(doorMove.waypoint.z - 5.59375) < 1e-4,
    `木门中心应对准 0.59375，实测 z=${doorMove.waypoint.z}`,
  );
  for (const m of doorDetourPlan.moves) {
    const touchesDoor =
      (m.from.x === 2 && m.from.z === 5) || (m.to.x === 2 && m.to.z === 5);
    if (touchesDoor) {
      assert.notEqual(m.kind, 'diagonal', '严禁门格斜切');
      assert.equal(Math.abs(m.to.x - m.from.x) + Math.abs(m.to.z - m.from.z), 1);
    }
  }

  // 5b. 把木门换成关闭的铁门：allowOpenDoors=true 时仍拒开，只剩远离建筑的孤立圆石 (2,64..65,0) 可破
  setBlock(2, 64, 5, 'iron_door', { facing: 'east', half: 'lower', hinge: 'left', open: false });
  setBlock(2, 65, 5, 'iron_door', { facing: 'east', half: 'upper', hinge: 'left', open: false });

  // 把 (2, 64..65, 1..3) 改为强人工建材 oak_planks 保护墙，仅留 (2, 64..65, 0) 为孤立圆石
  for (const z of [-6, -5, -4, -3, -2, -1, 1, 2, 3]) {
    setBlock(2, 64, z, 'oak_planks');
    setBlock(2, 65, z, 'oak_planks');
  }
  // 将 (2, 64..65, -1) 和 (2, 64..65, 1) 保留为空气？不，如果是 oak_planks 邻接 (2, *, 0) 的话，6邻域消歧会把圆石判为 artificial_building！
  // 所以让 (2, 64..65, ±1) 为 bedrock（天然不可挖边界），而 (2, 64..65, 0) 周围全无人工建材或锚点（仅天然 stone 地板 + bedrock 边界）
  setBlock(2, 64, -1, 'bedrock');
  setBlock(2, 65, -1, 'bedrock');
  setBlock(2, 64, 1, 'bedrock');
  setBlock(2, 65, 1, 'bedrock');

  const breakCobblePlan = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, goal, {
    allowDig: true,
    allowOpenDoors: true,
  });
  assert.equal(breakCobblePlan.status, 'success', '铁门拒开且强建材受保护时，应挖通孤立圆石通道');
  assert.equal(
    breakCobblePlan.moves.some((m) => m.blockOps.some((op) => op.kind === 'open_door')),
    false,
    '铁门严禁生成 open_door',
  );
  const brokenKeys = breakCobblePlan.moves
    .flatMap((m) => m.blockOps.filter((op) => op.kind === 'break'))
    .map((op) => `${op.pos.x},${op.pos.y},${op.pos.z}`);
  assert.deepEqual(brokenKeys, ['2,65,0', '2,64,0'], '应先挖头顶 (2,65,0) 再挖脚部 (2,64,0)');

  // 5c. 若把孤立圆石改为紧邻箱子 (2,64,1)='chest' 的建材墙，allowDig=true 必须拒绝破坏并返回 no_path
  setBlock(2, 64, 1, 'chest');
  const anchorBlockedPlan = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, goal, {
    allowDig: true,
    allowOpenDoors: true,
  });
  assert.equal(anchorBlockedPlan.status, 'no_path', '紧邻功能锚点(chest)的圆石受保护且铁门拒开，应返回 no_path');
});

// ----------------------------------------------------------------------------
// 6. 3 格沟壑有圆石搭桥 vs 无建材 no_path & 先挖阻挡再垫脚
// ----------------------------------------------------------------------------

await test('6. 3 格沟壑有圆石搭桥 vs 无廉价建材 no_path，以及先挖头顶阻挡再垫脚', () => {
  const { bot, setBlock } = createRealBlockWorldBot(
    { x: 0.5, y: 64, z: 0.5 },
    { items: [] },
  );

  // 用基岩完全封闭出一条 1 格宽窄桥通道 (x=-1..5, z=0, y=64..65)，封顶防翻墙，在 x=1..3 挖穿 5 格深沟壑
  for (let x = -2; x <= 6; x += 1) {
    for (let y = 64; y <= 67; y += 1) {
      setBlock(x, y, -1, 'bedrock');
      setBlock(x, y, 1, 'bedrock');
    }
    setBlock(x, 67, 0, 'bedrock');
  }
  for (const xEnd of [-2, 6]) {
    setBlock(xEnd, 64, 0, 'bedrock');
    setBlock(xEnd, 65, 0, 'bedrock');
    setBlock(xEnd, 66, 0, 'bedrock');
  }
  for (const x of [1, 2, 3]) {
    for (let y = 59; y <= 63; y += 1) {
      setBlock(x, y, 0, 'air');
    }
    setBlock(x, 58, 0, 'stone');
  }

  const planner = new AStarPlanner();
  const goal = { kind: 'exact', x: 5, y: 64, z: 0 };

  // 6a. 无任何方块或仅有钻石块（非廉价白名单）-> no_path
  bot.setItems([{ name: 'diamond_block', count: 64 }]);
  const noMatPlan = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, goal, { allowPlace: true });
  assert.equal(noMatPlan.status, 'no_path', '仅有非廉价钻石块不得用于搭桥');

  // 6b. 关闭 parkour 时 2 个圆石不足跨 3 格沟壑 -> no_path；开启默认 parkour 时则可 搭桥+跨跳 多策略协同过沟
  bot.setItems([{ name: 'cobblestone', count: 2 }]);
  const shortMatPlan = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, goal, {
    allowPlace: true,
    allowParkour: false,
  });
  assert.equal(shortMatPlan.status, 'no_path', '2 格圆石且禁用 parkour 时不足以跨过 3 格沟壑');
  const hybridPlan = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, goal, { allowPlace: true });
  assert.equal(hybridPlan.status, 'success', '2 格圆石 + 默认 allowParkour 应能搭桥接跨沟跳过 3 格沟壑');

  // 6c. 持有 3 个圆石且禁用 parkour -> 完整搭出 3 格 bridge
  bot.setItems([{ name: 'cobblestone', count: 3 }]);
  const bridgePlan = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, goal, {
    allowPlace: true,
    allowParkour: false,
  });
  assert.equal(bridgePlan.status, 'success');
  const bridgeMoves = bridgePlan.moves.filter((m) => m.kind === 'bridge');
  assert.equal(bridgeMoves.length, 3);
  assert.deepEqual(
    bridgeMoves.map((m) => m.blockOps[0]),
    [
      { kind: 'place', pos: { x: 1, y: 63, z: 0 }, itemNames: ['cobblestone'] },
      { kind: 'place', pos: { x: 2, y: 63, z: 0 }, itemNames: ['cobblestone'] },
      { kind: 'place', pos: { x: 3, y: 63, z: 0 }, itemNames: ['cobblestone'] },
    ],
  );

  // 6d. 2 格高基岩台壁 + 头顶泥土阻挡：必须先挖头顶 (0,66,0) 泥土阻挡，再在 (0,64,0) 垫脚上到 (0,65,0) 并跨上 (1,66,0) 高台
  const { bot: pillarBot, setBlock: setPillar } = createRealBlockWorldBot(
    { x: 0.5, y: 64, z: 0.5 },
    { items: [{ name: 'cobblestone', count: 2 }, makePickaxeItem('stone_pickaxe')] },
  );
  for (let x = -2; x <= 3; x += 1) {
    for (let y = 64; y <= 67; y += 1) {
      setPillar(x, y, -1, 'bedrock');
      setPillar(x, y, 1, 'bedrock');
    }
  }
  setPillar(-1, 64, 0, 'bedrock');
  setPillar(-1, 65, 0, 'bedrock');
  setPillar(-1, 66, 0, 'bedrock');
  setPillar(1, 64, 0, 'bedrock');
  setPillar(1, 65, 0, 'bedrock');
  setPillar(2, 64, 0, 'bedrock');
  setPillar(2, 65, 0, 'bedrock');
  setPillar(0, 66, 0, 'dirt'); // 挡住原地起跳垫脚

  const pillarPlan = planner.plan(
    pillarBot,
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'exact', x: 2, y: 66, z: 0 },
    { allowDig: true, allowPlace: true },
  );
  assert.equal(pillarPlan.status, 'success', `先挖阻挡再垫脚应成功: ${pillarPlan.failureReason ?? ''}`);
  const pillarMove = pillarPlan.moves.find((m) => m.kind === 'pillar');
  assert.ok(pillarMove !== undefined, '必须生成 pillar 垫脚步');
  assert.deepEqual(
    pillarMove.blockOps.map((op) => op.kind),
    ['break', 'place'],
    '必须先挖掉头顶阻挡再放置垫脚块',
  );
  assert.deepEqual(pillarMove.blockOps[0].pos, { x: 0, y: 66, z: 0 });
  assert.deepEqual(pillarMove.blockOps[1].pos, { x: 0, y: 64, z: 0 });

  // 6e. 有 10+ 格步行绕路绕过 3 格沟壑时，即使背包带足圆石也严格优先走绕路而非搭桥
  const { bot: detourBot, setBlock: setDetour } = createRealBlockWorldBot(
    { x: 0.5, y: 64, z: 0.5 },
    { items: [{ name: 'cobblestone', count: 16 }] },
  );
  // x=1..3, z=-4..4 全部掏空为深沟壑，仅留 z=5 一条 12 格长的石桥绕行通道
  for (let x = 1; x <= 3; x += 1) {
    for (let z = -4; z <= 4; z += 1) {
      for (let y = 59; y <= 63; y += 1) setDetour(x, y, z, 'air');
      setDetour(x, 58, z, 'stone');
    }
  }
  const detourBridgePlan = planner.plan(
    detourBot,
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'exact', x: 4, y: 64, z: 0 },
    { allowPlace: true },
  );
  assert.equal(detourBridgePlan.status, 'success');
  assert.ok(detourBridgePlan.moves.length >= 10, `绕路步数应 >= 10，实测 ${detourBridgePlan.moves.length}`);
  assert.equal(
    detourBridgePlan.moves.some((m) => m.kind === 'bridge' || m.blockOps.length > 0),
    false,
    '存在 10+ 格地面绕路时必须绕行而不搭桥',
  );
});

// ----------------------------------------------------------------------------
// 7. ProtectedZones 保护与移除后可拆旧 + autonomyChecker + SpatialBlacklist
// ----------------------------------------------------------------------------

await test('7. ProtectedZones 保护与移除后可拆旧、autonomyChecker 与 SpatialBlacklist 协同', () => {
  const { bot, setBlock } = createRealBlockWorldBot(
    { x: 0.5, y: 64, z: 0.5 },
    { items: [makePickaxeItem('stone_pickaxe')] },
  );
  // 封闭走廊只留 (2,64..65,0) 为孤立圆石阻挡
  for (let x = -1; x <= 5; x += 1) {
    setBlock(x, 64, -1, 'bedrock');
    setBlock(x, 65, -1, 'bedrock');
    setBlock(x, 66, -1, 'bedrock');
    setBlock(x, 64, 1, 'bedrock');
    setBlock(x, 65, 1, 'bedrock');
    setBlock(x, 66, 1, 'bedrock');
  }
  for (const xEnd of [-1, 5]) {
    setBlock(xEnd, 64, 0, 'bedrock');
    setBlock(xEnd, 65, 0, 'bedrock');
    setBlock(xEnd, 66, 0, 'bedrock');
  }
  setBlock(2, 66, 0, 'bedrock');
  setBlock(2, 64, 0, 'cobblestone');
  setBlock(2, 65, 0, 'cobblestone');

  const zones = new ProtectedZoneRegistry();
  zones.registerZone({
    id: 'base-1',
    kind: 'player_base',
    min: { x: 2, y: 64, z: 0 },
    max: { x: 2, y: 66, z: 0 },
  });

  const planner = new AStarPlanner({ zones });
  const goal = { kind: 'exact', x: 4, y: 64, z: 0 };

  const protectedPlan = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, goal, { allowDig: true });
  assert.equal(protectedPlan.status, 'no_path', 'ProtectedZone 内方块严禁破除');

  assert.equal(zones.removeZone('base-1'), true);
  const unblockedPlan = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, goal, { allowDig: true });
  assert.equal(unblockedPlan.status, 'success', '撤销 ProtectedZone 后应允许拆旧孤立圆石通过');

  // autonomyChecker 边界限制
  const radiusBlocked = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, goal, {
    allowDig: true,
    autonomyChecker: (pos) =>
      pos.x <= 2.5 ? { ok: true } : { ok: false, detail: 'out_of_autonomy' },
  });
  assert.equal(radiusBlocked.status, 'no_path', '超出 autonomyChecker 范围必须阻断');

  // SpatialTargetBlacklist 阻断（> allowedFailures=2 拉黑）
  const blacklist = new SpatialTargetBlacklist();
  for (let i = 0; i < 3; i += 1) {
    blacklist.recordFailure({
      dimension: 'overworld',
      pos: { x: 2, y: 64, z: 0 },
      currentDistSq: 4,
      toolTier: 1,
      reason: 'dig_failed',
    });
  }
  const blacklistedPlan = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, goal, {
    allowDig: true,
    blacklist,
    dimension: 'overworld',
  });
  assert.equal(blacklistedPlan.status, 'no_path', '被拉黑方块坐标不得重复规划挖掘');

  // 有界迭代 maxIterations 触发 partial / timeout 返回
  const { bot: openBot } = createRealBlockWorldBot({ x: 0.5, y: 64, z: 0.5 });
  const boundedPlan = planner.plan(
    openBot,
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'exact', x: 14, y: 64, z: 14 },
    { maxIterations: 3 },
  );
  assert.ok(boundedPlan.status === 'partial' || boundedPlan.status === 'timeout');
  assert.equal(boundedPlan.nodesVisited, 3);
});

// ----------------------------------------------------------------------------
// 8. DoorAwareMovements 深水 + 4 种水草 + sanitizeDoorWaypoints 折叠与不压低水草
// ----------------------------------------------------------------------------

await test('8. DoorAwareMovements 保留契约并增强深水上浮(0.5)/未贴顶横游(+4)/登岸/4种水草/sanitize折叠幂等', () => {
  const { bot, setBlock } = createRealBlockWorldBot(
    { x: 0.5, y: 58, z: 0.5 },
    { flatFloor: false, defaultFloorY: 57, isInWater: true, onGround: false },
  );

  // 湖体 y=58..62（含 4 种水草），x=3 为 y=62 干岸（站立 y=63）
  for (let x = -1; x <= 2; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      setBlock(x, 57, z, 'stone');
      for (let y = 58; y <= 62; y += 1) {
        setBlock(x, y, z, 'water', { level: 0 });
      }
    }
  }
  setBlock(0, 58, 0, 'kelp_plant');
  setBlock(0, 59, 0, 'kelp_plant');
  setBlock(0, 60, 0, 'kelp_plant');
  setBlock(0, 61, 0, 'kelp');
  setBlock(0, 62, 0, 'seagrass');
  setBlock(1, 62, 0, 'tall_seagrass', { half: 'upper' });
  setBlock(1, 61, 0, 'tall_seagrass', { half: 'lower' });

  for (let z = -2; z <= 2; z += 1) {
    setBlock(3, 62, z, 'grass_block');
    setBlock(4, 62, z, 'grass_block');
  }

  bot.loadPlugin = (plugin) => plugin(bot);
  pf.pathfinder(bot);
  const m = installDoorAwarePathfinding(bot, pf);
  assert.ok(m !== null);
  // 既有契约默认严守
  assert.equal(m.canDig, false);
  assert.equal(m.allow1by1towers, false);
  assert.equal(m.allowParkour, false);
  assert.equal(m.canOpenDoors, false);
  assert.equal(m.scafoldingBlocks.length, 0);
  assert.equal(m.maxDropDown, 2);
  assert.equal(m.infiniteLiquidDropdownDistance, false);

  // 验证 4 种水草在 getBlock 下均被标记为 liquid=true & safe=true & physical=false
  for (const [x, y, z, label] of [
    [0, 59, 0, 'kelp_plant'],
    [0, 61, 0, 'kelp'],
    [0, 62, 0, 'seagrass'],
    [1, 62, 0, 'tall_seagrass'],
  ]) {
    const blk = m.getBlock({ x, y, z }, 0, 0, 0);
    assert.equal(blk.liquid, true, `${label} 必须识别为 liquid`);
    assert.equal(blk.safe, true, `${label} 必须识别为 safe`);
    assert.equal(blk.physical, false, `${label} 必须识别为 physical=false`);
  }

  // 验证深水 getMoveUp 代价为 0.5，未贴顶 getMoveForward 叠加 +4（> 5）
  const upNeighbors = [];
  m.getMoveUp({ x: 0, y: 58, z: 0, remainingBlocks: 0 }, upNeighbors);
  assert.equal(upNeighbors.length, 1);
  assert.equal(upNeighbors[0].y, 59);
  assert.equal(upNeighbors[0].cost, 0.5);

  const fwdSubmerged = [];
  m.getMoveForward({ x: 0, y: 58, z: 0, remainingBlocks: 0 }, { x: 1, z: 0 }, fwdSubmerged);
  assert.equal(fwdSubmerged.length, 1);
  assert.ok(fwdSubmerged[0].cost >= 5, `未贴顶深水横游必须加 +4 惩罚，实测 ${fwdSubmerged[0].cost}`);

  // 验证通过真实 mineflayer-pathfinder 从深水 (0,58,0) 寻路到岸上 (4,63,0) 成功
  const pfGoal = makeNearGoal(4.5, 63, 0.5, 1.5, 1.5);
  const pfRes = bot.pathfinder.getPathTo(m, pfGoal);
  assert.equal(pfRes.status, 'success', `DoorAwareMovements 深水含水草寻路应成功，实得 ${pfRes.status}`);
  const endPt = pfRes.path[pfRes.path.length - 1];
  assert.equal(Math.floor(endPt.y), 63, '最终落脚点应顺利跨上 y=63 干岸');
  assert.ok(
    pfRes.path.some((p) => Math.floor(p.x) === 0 && Math.floor(p.z) === 0 && Math.floor(p.y) === 62) ||
      pfRes.path.some((p) => Math.floor(p.y) === 62),
    '路径应包含水面 y=62 水草航点（不得被压低成 y=61）',
  );

  // 直接测试 sanitizeDoorWaypoints：保护水草航点不被压低 + 折叠 14 格连续水升（每 6 格保留检查点）且幂等
  for (let y = 48; y <= 57; y += 1) {
    setBlock(0, y, 0, 'water', { level: 0 });
  }
  const longWaterAscent = [];
  for (let y = 48; y <= 62; y += 1) {
    longWaterAscent.push(new Vec3(0.5, y, 0.5));
  }
  longWaterAscent.push(new Vec3(3.5, 63, 0.5));
  const sanitized = sanitizeDoorWaypoints(bot, longWaterAscent);
  assert.equal(
    sanitized.filter((p) => Math.floor(p.x) === 0 && Math.floor(p.z) === 0).length,
    3,
    '48..62 连续 15 个点应折叠为 3 个水升检查点（每 6 格保留）',
  );
  assert.equal(sanitized[sanitized.length - 2].y, 62, '水面 seagrass 航点必须保持 y=62 不被压低');
  const snapshotBeforeSecond = sanitized.map((p) => ({ x: p.x, y: p.y, z: p.z }));
  sanitizeDoorWaypoints(bot, sanitized);
  assert.deepEqual(
    sanitized.map((p) => ({ x: p.x, y: p.y, z: p.z })),
    snapshotBeforeSecond,
    'sanitizeDoorWaypoints 必须严格幂等',
  );
});

await test('Batch3 回归：extraBreakColumn 按实际坐标自顶向下破除且超距沙柱拒绝破底', () => {
  // 场景 A：3 格沙柱压在目标通道石块上，所有沙块均在眼高 5 格够到半径内
  const { bot, setBlock } = createRealBlockWorldBot(
    { x: 0.5, y: 64, z: 0.5 },
    { items: [makePickaxeItem('iron_pickaxe'), makePickaxeItem('iron_shovel')] },
  );
  // 全封防绕基岩墙（z=-1/1, 后墙 x=-1, 顶帽 (0,66,0) 阻断从 stone 踏步翻越, 及 x=1 横墙 z=-6..6 仅留 z=0 通道），通道堵在 (1,64,0)='stone' + y=65..67='sand' + y=68='air'
  for (let y = 64; y <= 70; y += 1) {
    for (let x = 0; x <= 3; x += 1) {
      setBlock(x, y, -1, 'bedrock');
      setBlock(x, y, 1, 'bedrock');
    }
    setBlock(-1, y, 0, 'bedrock');
    setBlock(-1, y, -1, 'bedrock');
    setBlock(-1, y, 1, 'bedrock');
    for (let z = -6; z <= 6; z += 1) {
      if (z === 0) continue;
      setBlock(1, y, z, 'bedrock');
    }
  }
  setBlock(0, 66, 0, 'bedrock');
  setBlock(1, 64, 0, 'stone');
  setBlock(1, 65, 0, 'sand');
  setBlock(1, 66, 0, 'sand');
  setBlock(1, 67, 0, 'sand');
  setBlock(1, 68, 0, 'air');

  const planner = new AStarPlanner();
  const plan = planner.plan(
    bot,
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'exact', x: 2.5, y: 64, z: 0.5 },
    { allowDig: true, allowPlace: false, timeoutMs: 2500 },
  );
  assert.equal(plan.status, 'success', `可及沙柱应成功规划清理路径: ${plan.reason ?? ''}`);
  const firstStepBreaks = plan.moves
    .flatMap((m) => m.blockOps)
    .filter((op) => op.kind === 'break');
  const colBreaksForFoot = firstStepBreaks.filter(
    (op) => op.pos.x === 1 && op.pos.z === 0 && op.pos.y >= 64 && op.pos.y <= 67,
  );
  assert.ok(colBreaksForFoot.length >= 2, `应对 y=64..67 按真实坐标逐层发出 break: ${JSON.stringify(colBreaksForFoot)}`);
  const sandOps = colBreaksForFoot.filter((op) => op.pos.y >= 65 && op.pos.y <= 67);
  assert.equal(
    sandOps.length,
    3,
    `3 格沙柱 y=65..67 必须全部进入 break 序列: ${JSON.stringify(colBreaksForFoot)}`,
  );
  assert.deepEqual(
    sandOps.map((op) => op.pos.y),
    [67, 66, 65],
    '沙柱必须严格自顶向下 [67, 66, 65] 逐层清理',
  );
  const footOpIdx = firstStepBreaks.findIndex((op) => op.pos.x === 1 && op.pos.y === 64 && op.pos.z === 0);
  assert.ok(footOpIdx >= 3, '底部 (1,64,0) 不能排在沙柱之前先挖');
  for (let i = 0; i < sandOps.length; i += 1) {
    const idx = firstStepBreaks.indexOf(sandOps[i]);
    assert.ok(idx < footOpIdx, '上方沙柱 break 操作必须在底部石块之前执行');
  }

  // 场景 B：沙柱高至 y=74（超出 5 格臂展），直接堵死通道应拒绝破底
  const { bot: tallBot, setBlock: setTall } = createRealBlockWorldBot(
    { x: 0.5, y: 64, z: 0.5 },
    { items: [makePickaxeItem('iron_pickaxe')] },
  );
  for (let y = 64; y <= 75; y += 1) {
    setTall(1, y, -1, 'bedrock');
    setTall(1, y, 1, 'bedrock');
    setTall(0, y, -1, 'bedrock');
    setTall(0, y, 1, 'bedrock');
    setTall(-1, y, 0, 'bedrock');
  }
  setTall(1, 64, 0, 'stone');
  for (let y = 65; y <= 73; y += 1) {
    setTall(1, y, 0, 'sand');
  }
  setTall(1, 74, 0, 'air');
  const blockedTall = planner.plan(
    tallBot,
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'exact', x: 2.5, y: 64, z: 0.5 },
    { allowDig: true, allowPlace: false, timeoutMs: 1200 },
  );
  const tallBrokeBottom = blockedTall.moves.some((m) =>
    m.blockOps.some((op) => op.kind === 'break' && op.pos.x === 1 && op.pos.y === 64 && op.pos.z === 0),
  );
  assert.equal(blockedTall.status, 'no_path', '超过 5 格臂展封顶死路必须返回 no_path');
  assert.equal(tallBrokeBottom, false, '超过 5 格臂展的顶部沙柱不得发出破底规划');
});

await test('高落差水洞避险代价(DEEP_WATER_DROP_PENALTY)：有干陆绕行时不跳 5 格水洞，但目标在水下时仍可达', () => {
  const { bot, setBlock } = createRealBlockWorldBot(
    { x: 0.5, y: 64, z: 0.5 },
    { flatFloor: false, defaultFloorY: 56 },
  );
  // 起点平台 x=-1..1, z=-1..1, y=63 实心石（站立 y=64）
  for (let x = -1; x <= 1; x += 1) {
    for (let z = -1; z <= 1; z += 1) {
      setBlock(x, 62, z, 'stone');
      setBlock(x, 63, z, 'stone');
    }
  }
  // 直线捷径 x=2..4, z=0: 落差 5 格进 y=59 深水池，再经 x=4 的水柱梯爬回 y=63 登岸 (x=5..6, z=0)
  // 无 DEEP_WATER_DROP_PENALTY 时 ~30 ticks 优于 12 格绕桥(~43 ticks)；叠加 +42 罚分后改走干陆绕桥！
  for (let x = 2; x <= 4; x += 1) {
    setBlock(x, 57, 0, 'stone');
    setBlock(x, 58, 0, 'water', { level: 0 });
    setBlock(x, 59, 0, 'water', { level: 0 });
  }
  setBlock(4, 60, 0, 'water', { level: 0 });
  setBlock(4, 61, 0, 'water', { level: 0 });
  setBlock(4, 62, 0, 'water', { level: 0 });
  setBlock(5, 62, 0, 'stone');
  setBlock(5, 63, 0, 'stone');
  setBlock(6, 62, 0, 'stone');
  setBlock(6, 63, 0, 'stone');

  // 干陆绕行桥: (0,63,1) -> (0..5,63,2) -> (5,63,1) -> (5..6,63,0)，零跌落
  setBlock(0, 62, 1, 'stone');
  setBlock(0, 63, 1, 'stone');
  for (let x = 0; x <= 5; x += 1) {
    setBlock(x, 62, 2, 'stone');
    setBlock(x, 63, 2, 'stone');
  }
  setBlock(5, 62, 1, 'stone');
  setBlock(5, 63, 1, 'stone');

  const planner = new AStarPlanner();
  const dryPlan = planner.plan(
    bot,
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'exact', x: 6.5, y: 64, z: 0.5 },
    { allowDig: false, allowPlace: false, timeoutMs: 2500 },
  );
  assert.equal(dryPlan.status, 'success', `存在干陆绕行桥时应成功到达: ${dryPlan.reason ?? ''}`);
  const droppedIntoDeepWater = dryPlan.moves.some((m) => m.to.y <= 60);
  assert.equal(
    droppedIntoDeepWater,
    false,
    `存在干陆绕行路线时不应为省几格水平路而坠崖跳进 5 格深水洞: ${JSON.stringify(dryPlan.moves.map((m) => m.to))}`,
  );

  // 目标确实在水下 (x=3, y=59, z=0) 时，仍允许正常规划入水（不盲目一刀切封死水下目标）
  const divePlan = planner.plan(
    bot,
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'near', x: 3.5, y: 59, z: 0.5, range: 1.5, verticalTolerance: 1.5 },
    { allowDig: false, allowPlace: false, timeoutMs: 2500 },
  );
  assert.equal(divePlan.status, 'success', `目标本身就在水洞/水下时仍必须可达: ${divePlan.reason ?? ''}`);
});

test('11. 深坑避险：禁斜切绕坑角、偏好内侧远离坑沿、禁跳无出口封闭深坑与 hazardPenaltyAt 记忆避让', () => {
  const planner = new AStarPlanner();

  // 11a. 对角线紧贴 4 格深坑角：禁止 diagonal 擦坑角斜穿
  {
    const blocks = new Map();
    const setB = (x, y, z, n) => blocks.set(`${x},${y},${z}`, n);
    for (let x = -2; x <= 4; x += 1) {
      for (let z = -2; z <= 4; z += 1) {
        setB(x, 63, z, 'stone');
      }
    }
    // 把 (1, *, 0) 挖成 4 格深坑（y=59..63 全空，y=58 实心底）
    setB(1, 63, 0, 'air');
    setB(1, 58, 0, 'stone');
    const bot = {
      entity: { position: new Vec3(0.5, 64, 0.5) },
      blockAt: (p) => {
        const bx = Math.floor(p.x);
        const by = Math.floor(p.y);
        const bz = Math.floor(p.z);
        const n = blocks.get(`${bx},${by},${bz}`) ?? (by < 58 ? 'stone' : 'air');
        return { name: n, diggable: n !== 'air', boundingBox: n === 'air' ? 'empty' : 'block', position: new Vec3(bx, by, bz) };
      },
    };
    const diagPitPlan = planner.plan(
      bot,
      { x: 0.5, y: 64, z: 0.5 },
      { kind: 'exact', x: 1.5, y: 64, z: 1.5 },
      { allowDig: false, allowPlace: false, timeoutMs: 2500 },
    );
    assert.equal(diagPitPlan.status, 'success');
    const usedDiagonalOverCorner = diagPitPlan.moves.some(
      (m) => m.kind === 'diagonal' && m.from.x === 0 && m.from.z === 0 && m.to.x === 1 && m.to.z === 1,
    );
    assert.equal(usedDiagonalOverCorner, false, '禁止从深坑斜角直接 diagonal 斜切擦角通过');
  }

  // 11b. 走过 5 格深坑旁时，A* 宁可向内陆退一格绕行也绝不贴坑沿跑，且靠坑沿节点 allowOvershoot=false
  {
    const bot = {
      entity: { position: new Vec3(0.5, 64, 0.5) },
      blockAt: (p) => {
        const bx = Math.floor(p.x);
        const by = Math.floor(p.y);
        const bz = Math.floor(p.z);
        // x=1..4, z=1..4 为深坑 (y=58 才是底)
        if (bx >= 1 && bx <= 4 && bz >= 1 && bz <= 4) {
          return { name: by <= 58 ? 'stone' : 'air', diggable: by <= 58, boundingBox: by <= 58 ? 'block' : 'empty', position: new Vec3(bx, by, bz) };
        }
        return { name: by <= 63 ? 'stone' : 'air', diggable: by <= 63, boundingBox: by <= 63 ? 'block' : 'empty', position: new Vec3(bx, by, bz) };
      },
    };
    const inlandPlan = planner.plan(
      bot,
      { x: 0.5, y: 64, z: 0.5 },
      { kind: 'exact', x: 5.5, y: 64, z: 0.5 },
      { allowDig: false, allowPlace: false, timeoutMs: 2500 },
    );
    assert.equal(inlandPlan.status, 'success');
    const huggedRimMid = inlandPlan.moves.some((m) => m.to.z === 0 && m.to.x >= 1 && m.to.x <= 4);
    assert.equal(
      huggedRimMid,
      false,
      `经过深坑旁应主动往内陆 (-Z) 退一格安全绕行，实际路径: ${JSON.stringify(inlandPlan.moves.map((m) => m.to))}`,
    );
  }

  // 11c. 封闭无出口深坑：非目标在坑底时，allowDig=false & allowPlace=false 严禁主动往下跌入 >=2 格深坑；而目标就在坑底时仍可达
  {
    const pitBot = {
      entity: { position: new Vec3(0.5, 64, 0.5) },
      blockAt: (p) => {
        const bx = Math.floor(p.x);
        const by = Math.floor(p.y);
        const bz = Math.floor(p.z);
        // 四周高墙把 x=1,z=0 围成 3 格深坑 (底在 y=61, 外侧墙壁高度 >= 65)
        if (bx === 1 && bz === 0) {
          return { name: by <= 60 ? 'stone' : 'air', diggable: by <= 60, boundingBox: by <= 60 ? 'block' : 'empty', position: new Vec3(bx, by, bz) };
        }
        if ((bx === 2 && bz === 0) || (bx === 1 && Math.abs(bz) === 1)) {
          return { name: by <= 64 ? 'stone' : 'air', diggable: by <= 64, boundingBox: by <= 64 ? 'block' : 'empty', position: new Vec3(bx, by, bz) };
        }
        return { name: by <= 63 ? 'stone' : 'air', diggable: by <= 63, boundingBox: by <= 63 ? 'block' : 'empty', position: new Vec3(bx, by, bz) };
      },
    };
    const trapEdgePlan = planner.plan(
      pitBot,
      { x: 0.5, y: 64, z: 0.5 },
      { kind: 'exact', x: 1.5, y: 61, z: 0.5 },
      { allowDig: false, allowPlace: false, timeoutMs: 2000 },
    );
    assert.equal(trapEdgePlan.status, 'success', '目标明确就在坑底时应允许落下');

    const unreachableThroughTrap = planner.plan(
      pitBot,
      { x: 0.5, y: 64, z: 0.5 },
      { kind: 'near', x: 5.5, y: 61, z: 5.5, tolerance: 1.0, verticalTolerance: 1.0 },
      { allowDig: false, allowPlace: false, timeoutMs: 2000 },
    );
    const fellIntoClosedPit = unreachableThroughTrap.moves.some((m) => m.to.x === 1 && m.to.z === 0 && m.to.y === 61);
    assert.equal(fellIntoClosedPit, false, '不得主动跌入既非目标又无法走出的封闭深坑');
  }

  // 11d. hazardPenaltyAt 记忆避让：对 (1..4, 64, 0) 施加记忆惩罚后自动绕走 z != 0 安全路
  {
    const flatBot = {
      entity: { position: new Vec3(0.5, 64, 0.5) },
      blockAt: (p) => {
        const by = Math.floor(p.y);
        return { name: by <= 63 ? 'stone' : 'air', diggable: by <= 63, boundingBox: by <= 63 ? 'block' : 'empty', position: new Vec3(Math.floor(p.x), by, Math.floor(p.z)) };
      },
    };
    const memPlan = planner.plan(
      flatBot,
      { x: 0.5, y: 64, z: 0.5 },
      { kind: 'exact', x: 5.5, y: 64, z: 0.5 },
      {
        allowDig: false,
        allowPlace: false,
        timeoutMs: 2000,
        hazardPenaltyAt: (pos) => (pos.z === 0 && pos.x >= 1 && pos.x <= 4 ? 90 : 0),
      },
    );
    assert.equal(memPlan.status, 'success');
    const steppedOnHazard = memPlan.moves.some((m) => m.to.z === 0 && m.to.x >= 1 && m.to.x <= 4);
    assert.equal(steppedOnHazard, false, 'hazardPenaltyAt 标记过的曾坠坑区段应主动绕开');
  }

  // 11e. 仅因 'no_path' 等移动终点失败记入黑名单的格，不得在 A* 寻路中变成不可途经的墙；'dig_failed' 仍阻断
  {
    const hallwayBot = {
      entity: { position: new Vec3(0.5, 64, 0.5) },
      blockAt: (p) => {
        const bx = Math.floor(p.x);
        const by = Math.floor(p.y);
        const bz = Math.floor(p.z);
        if (Math.abs(bz) === 1 && by >= 64) {
          return { name: 'bedrock', diggable: false, boundingBox: 'block', position: new Vec3(bx, by, bz) };
        }
        return { name: by <= 63 ? 'stone' : 'air', diggable: by <= 63, boundingBox: by <= 63 ? 'block' : 'empty', position: new Vec3(bx, by, bz) };
      },
    };
    const bl = new SpatialTargetBlacklist();
    for (let i = 0; i < 3; i += 1) {
      bl.recordFailure({
        dimension: 'overworld',
        pos: { x: 2, y: 64, z: 0 },
        currentDistSq: 4,
        toolTier: 1,
        reason: 'no_path',
      });
    }
    assert.equal(bl.isBlacklisted('overworld', { x: 2, y: 64, z: 0 }), true);
    const passThruPlan = planner.plan(
      hallwayBot,
      { x: 0.5, y: 64, z: 0.5 },
      { kind: 'exact', x: 4.5, y: 64, z: 0.5 },
      { allowDig: false, allowPlace: false, blacklist: bl, dimension: 'overworld', timeoutMs: 2000 },
    );
    assert.equal(passThruPlan.status, 'success', '曾作为终点 no_path 被拉黑的普通格不得封死正常走廊通行');
  }
});

test('12. 跨沟起跳 (parkour) 与孤立高台受控大落差下撤 (maxDropDown)', () => {
  const planner = new AStarPlanner();
  const makeGapBot = ({ food = 20, gapWidth = 1, ceilBlock = 'air', gapPitBlock = 'air', landY = 64 } = {}) => {
    const blocks = new Map();
    const setB = (x, y, z, n) => blocks.set(`${x},${y},${z}`, n);
    // 1格宽走廊 x=-1..8, z=0，两侧基岩墙限制必须正面过沟
    for (let x = -1; x <= 8; x += 1) {
      for (const zWall of [-1, 1]) {
        for (let y = 63; y <= 68; y += 1) {
          setB(x, y, zWall, 'bedrock');
        }
      }
    }
    const gapStart = 1;
    const gapEnd = gapStart + gapWidth - 1;
    for (let x = -1; x <= 8; x += 1) {
      if (x >= gapStart && x <= gapEnd) {
        setB(x, 63, 0, gapPitBlock);
        setB(x, 62, 0, gapPitBlock);
        setB(x, 61, 0, gapPitBlock);
        setB(x, 60, 0, gapPitBlock);
        setB(x, 59, 0, gapPitBlock);
        setB(x, 58, 0, 'stone');
        if (ceilBlock !== 'air') setB(x, 66, 0, ceilBlock);
      } else if (x > gapEnd) {
        for (let y = 58; y <= landY - 1; y += 1) {
          setB(x, y, 0, 'stone');
        }
      } else {
        setB(x, 63, 0, 'stone');
      }
    }
    return {
      food,
      entity: { position: new Vec3(0.5, 64, 0.5) },
      blockAt: (p) => {
        const bx = Math.floor(p.x);
        const by = Math.floor(p.y);
        const bz = Math.floor(p.z);
        const n = blocks.get(`${bx},${by},${bz}`) ?? (by < 58 ? 'stone' : 'air');
        return {
          name: n,
          diggable: n !== 'air' && n !== 'bedrock' && n !== 'lava',
          boundingBox: n === 'air' || n === 'lava' ? 'empty' : 'block',
          position: new Vec3(bx, by, bz),
        };
      },
    };
  };

  // 12a. 1格宽深沟在 allowPlace=false 时可直接规划 parkour 跳过；allowParkour=false 时返回 no_path
  const gap1Bot = makeGapBot({ gapWidth: 1 });
  const parkour1Plan = planner.plan(
    gap1Bot,
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'exact', x: 3.5, y: 64, z: 0.5 },
    { allowDig: false, allowPlace: false, timeoutMs: 2000 },
  );
  assert.equal(parkour1Plan.status, 'success', `1格窄沟应可规划 parkour 跳过: ${parkour1Plan.failureReason ?? ''}`);
  assert.equal(parkour1Plan.moves.some((m) => m.kind === 'parkour'), true, '应生成 parkour 步');

  const noParkourPlan = planner.plan(
    gap1Bot,
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'exact', x: 3.5, y: 64, z: 0.5 },
    { allowDig: false, allowPlace: false, allowParkour: false, timeoutMs: 2000 },
  );
  assert.equal(noParkourPlan.status, 'no_path', '显式关闭 allowParkour 且不允许搭桥时 1 格深沟应返回 no_path');

  // 12b. 岩浆沟 / 头顶矮天花板严禁生成 parkour
  const lavaPlan = planner.plan(
    makeGapBot({ gapWidth: 1, gapPitBlock: 'lava' }),
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'exact', x: 3.5, y: 64, z: 0.5 },
    { allowDig: false, allowPlace: false, timeoutMs: 2000 },
  );
  assert.equal(lavaPlan.status, 'no_path', '岩浆沟上方严禁盲目 parkour 起跳');

  const lowCeilPlan = planner.plan(
    makeGapBot({ gapWidth: 1, ceilBlock: 'stone' }),
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'exact', x: 3.5, y: 64, z: 0.5 },
    { allowDig: false, allowPlace: false, timeoutMs: 2000 },
  );
  assert.equal(lowCeilPlan.status, 'no_path', '头顶 y+2 矮顶阻挡时严禁 parkour 起跳');

  // 12c. 2格沟仅在 food > 6（可疾跑）时生成 parkour；food <= 6 禁止
  const parkour2Plan = planner.plan(
    makeGapBot({ gapWidth: 2, food: 20 }),
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'exact', x: 4.5, y: 64, z: 0.5 },
    { allowDig: false, allowPlace: false, timeoutMs: 2000 },
  );
  assert.equal(parkour2Plan.status, 'success', '饥饿充足时 2 格沟应可疾跑 parkour');
  assert.equal(parkour2Plan.moves.some((m) => m.kind === 'parkour' && m.to.x - m.from.x === 3), true);

  const hungryPlan = planner.plan(
    makeGapBot({ gapWidth: 2, food: 4 }),
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'exact', x: 4.5, y: 64, z: 0.5 },
    { allowDig: false, allowPlace: false, timeoutMs: 2000 },
  );
  assert.equal(hungryPlan.status, 'no_path', 'food<=6 无法疾跑时严禁强跳 2 格沟');

  // 12d. 6格高台下撤：默认 maxDropDown=3 返回 no_path，传 maxDropDown=6 时可跳落开阔地面；落入死坑则仍拒跳
  const makePerchBot = (enclosedPitLanding) => ({
    entity: { position: new Vec3(0.5, 70, 0.5) },
    blockAt: (p) => {
      const bx = Math.floor(p.x);
      const by = Math.floor(p.y);
      const bz = Math.floor(p.z);
      if (bx === 0 && bz === 0 && by <= 69) {
        return { name: 'oak_leaves', diggable: true, boundingBox: 'block', position: new Vec3(bx, by, bz) };
      }
      if (enclosedPitLanding) {
        if (bx === 1 && bz === 0) {
          const pn = by <= 63 ? 'bedrock' : 'air';
          return { name: pn, diggable: false, boundingBox: pn === 'air' ? 'empty' : 'block', position: new Vec3(bx, by, bz) };
        }
        const wn = by <= 72 ? 'bedrock' : 'air';
        return { name: wn, diggable: false, boundingBox: wn === 'air' ? 'empty' : 'block', position: new Vec3(bx, by, bz) };
      }
      const n = by <= 63 ? 'stone' : 'air';
      return { name: n, diggable: n !== 'air', boundingBox: n === 'air' ? 'empty' : 'block', position: new Vec3(bx, by, bz) };
    },
  });
  const perchGoal = { kind: 'near', x: 2.5, y: 64, z: 0.5, tolerance: 1.5, verticalTolerance: 1.5 };
  const perchBlocked = planner.plan(
    makePerchBot(false),
    { x: 0.5, y: 70, z: 0.5 },
    perchGoal,
    { allowDig: false, allowPlace: false, allowParkour: false, timeoutMs: 2000 },
  );
  assert.equal(perchBlocked.status, 'no_path', '默认 maxDropDown=3 不主动从 6 格高台直跳');

  const perchDescent = planner.plan(
    makePerchBot(false),
    { x: 0.5, y: 70, z: 0.5 },
    perchGoal,
    { allowDig: false, allowPlace: false, allowParkour: false, maxDropDown: 6, timeoutMs: 2000 },
  );
  assert.equal(perchDescent.status, 'success', '显式传 maxDropDown=6 且落点开阔时应规划受控下撤');
  assert.equal(perchDescent.moves.some((m) => m.kind === 'fall' && m.from.y - m.to.y === 6), true);

  const pitTrapDrop = planner.plan(
    makePerchBot(true),
    { x: 0.5, y: 70, z: 0.5 },
    { kind: 'exact', x: 5.5, y: 64, z: 0.5 },
    { allowDig: true, allowPlace: true, allowParkour: false, maxDropDown: 6, timeoutMs: 2000 },
  );
  assert.equal(pitTrapDrop.status, 'no_path', '即使放开 maxDropDown=6 与 allowDig，也禁止跳入无出口封闭死坑');
});

await test('13. 横装门双向穿行（关门直过 + 开门反手关闭，铁门拒切换）', () => {
  // 还原实体场景：1x1 封闭小窝 (0,64,0) 南北方向墙体封死，北口 (0,64..65,-1) 被横装橡木门 (facing='west') 挡住
  const { bot, setBlock } = createRealBlockWorldBot({ x: 0.5, y: 64, z: 0.5 });
  for (let x = -1; x <= 1; x += 1) {
    for (let z = -1; z <= 1; z += 1) {
      if (x === 0 && z === 0) continue;
      if (x === 0 && z === -1) continue;
      setBlock(x, 64, z, 'oak_planks');
      setBlock(x, 65, z, 'oak_planks');
    }
  }
  setBlock(0, 66, 0, 'oak_planks');
  setBlock(0, 66, -1, 'oak_planks');

  const planner = new AStarPlanner();
  const exitGoal = { kind: 'exact', x: 0, y: 64, z: -2 };

  // 13a. 横装木门 open=false（门板贴西边缘 x∈[0.8125,1]，南北 Z 轴实际敞开）：无需开关门直接穿出，allowOpenDoors=false 亦能通过
  setBlock(0, 64, -1, 'oak_door', { facing: 'west', half: 'lower', hinge: 'left', open: false });
  setBlock(0, 65, -1, 'oak_door', { facing: 'west', half: 'upper', hinge: 'left', open: false });

  const closedSidewaysPlan = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, exitGoal, {
    allowDig: false,
    allowOpenDoors: false,
  });
  assert.equal(closedSidewaysPlan.status, 'success', '横装木门关着但沿 Z 畅通时应直接走过');
  const directDoorMove = closedSidewaysPlan.moves.find((m) => m.kind === 'doorway');
  assert.ok(directDoorMove !== undefined, '应经过 doorway 迈出门洞');
  assert.deepEqual(directDoorMove.blockOps, [], '当前轴已通时绝不额外产生开关门操作');
  assert.ok(
    Math.abs(directDoorMove.waypoint.x - 0.40625) < 1e-4,
    `横装闭门(facing=west)通道中心应为 0.40625，实际 x=${directDoorMove.waypoint.x}`,
  );
  assert.equal(
    closedSidewaysPlan.moves.some((m) => m.to.x === 0 && m.to.z === -2),
    true,
    '穿过横装门格后应继续迈出门外至 z=-2',
  );

  // 13b. 横装木门 open=true（门板横挡南北 Z 轴）：allowOpenDoors=true 时应生成 desiredOpen=false 关门穿过
  setBlock(0, 64, -1, 'oak_door', { facing: 'west', half: 'lower', hinge: 'left', open: true });
  setBlock(0, 65, -1, 'oak_door', { facing: 'west', half: 'upper', hinge: 'left', open: true });

  const openSidewaysBlocked = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, exitGoal, {
    allowDig: false,
    allowOpenDoors: false,
  });
  assert.equal(openSidewaysBlocked.status, 'no_path', '横装开着门挡路且 allowOpenDoors=false 时不可穿过');

  const openSidewaysPlan = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, exitGoal, {
    allowDig: false,
    allowOpenDoors: true,
  });
  assert.equal(openSidewaysPlan.status, 'success', '横装木门 open=true 且 allowOpenDoors=true 时应通过切换关闭门扇穿出');
  const toggleDoorMove = openSidewaysPlan.moves.find((m) => m.kind === 'doorway');
  assert.ok(toggleDoorMove !== undefined);
  assert.deepEqual(toggleDoorMove.blockOps, [
    { kind: 'open_door', pos: { x: 0, y: 64, z: -1 }, expectedBlockName: 'oak_door', desiredOpen: false },
  ]);
  assert.ok(
    Math.abs(toggleDoorMove.waypoint.x - 0.40625) < 1e-4,
    `切换关闭后门缝中心应为 0.40625，实际 x=${toggleDoorMove.waypoint.x}`,
  );

  // 13c. 横装铁门 open=true 挡路：即使 allowOpenDoors=true 仍严禁生成开关门操作
  setBlock(0, 64, -1, 'iron_door', { facing: 'west', half: 'lower', hinge: 'left', open: true });
  setBlock(0, 65, -1, 'iron_door', { facing: 'west', half: 'upper', hinge: 'left', open: true });
  const sidewaysIronPlan = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, exitGoal, {
    allowDig: false,
    allowOpenDoors: true,
  });
  assert.equal(sidewaysIronPlan.status, 'no_path', '横装铁门被挡时绝不可主动切换门态');
});

await test('14. 自家蓝图防拆墙绕行：短/中绕路（含轻度坡沿惩罚）严格走门，彻底封死或超高绕路惩罚时破墙并标 patchBackOwnBlueprint', () => {
  assert.equal(BREAK_INTERACTION_OVERHEAD_TICKS, 36);
  assert.equal(BREAK_BASE_PENALTY, 60);
  assert.equal(OWN_BLUEPRINT_BREAK_PENALTY, 720);
  const naturalCost = computeBreakCost({ durationTicks: 10, canHarvest: true });
  const ownBpCost = computeBreakCost({ durationTicks: 10, canHarvest: true, ownBlueprint: true });
  assert.equal(naturalCost, 60 + 36 + 2 + 10);
  assert.equal(ownBpCost, naturalCost + 720);

  // 搭建 5x5 自家蓝图屋（x=-2..2, z=-2..2, 墙 y=64..65, 屋顶 y=66），南侧 (0,64..65,2) 为关闭木门
  // 屋外东侧与北侧绕行路径铺设轻度坡沿（y=64 踏步石 + y=63 常规地面），共约 18–24 格绕路到达屋后 (0,64,-4)
  const { bot, setBlock } = createRealBlockWorldBot(
    { x: 0.5, y: 64, z: 0.5 },
    { items: [makePickaxeItem('iron_axe'), makePickaxeItem('iron_pickaxe')] },
  );
  const blueprintKeys = new Set();
  const setBp = (x, y, z, name, props = {}) => {
    setBlock(x, y, z, name, props);
    blueprintKeys.add(`${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`);
  };

  for (let x = -2; x <= 2; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      const isWall = x === -2 || x === 2 || z === -2 || z === 2;
      if (isWall) {
        if (x === 0 && z === 2) {
          setBp(x, 64, z, 'oak_door', { facing: 'south', half: 'lower', hinge: 'left', open: false });
          setBp(x, 65, z, 'oak_door', { facing: 'south', half: 'upper', hinge: 'left', open: false });
        } else {
          setBp(x, 64, z, 'oak_planks');
          setBp(x, 65, z, 'oak_planks');
        }
      }
      setBp(x, 66, z, 'oak_planks');
    }
  }
  // 在门外绕行必经侧路加上轻微地形坡度（x=3..4 垫高 1 格小土坡）
  for (let z = -3; z <= 3; z += 1) {
    setBlock(4, 64, z, 'dirt');
    setBlock(-4, 64, z, 'dirt');
  }

  const isOwnBlueprint = (pos) =>
    blueprintKeys.has(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`);

  const planner = new AStarPlanner();
  const goal = { kind: 'exact', x: 0, y: 64, z: -4 };

  // 14a. 有大门可绕行且外侧有轻度坡沿惩罚：即使 allowDig=true 且 isSelfPlaced=true，也严格走大门不破后墙
  const detourPlan = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, goal, {
    allowDig: true,
    allowOpenDoors: true,
    isSelfPlaced: isOwnBlueprint,
    isOwnBlueprint,
    hazardPenaltyAt: (pos) => (Math.abs(pos.x) >= 3 ? 6 : 0),
    maxIterations: 6000,
    timeoutMs: 1500,
  });
  assert.equal(detourPlan.status, 'success', `走门绕路应成功: ${detourPlan.failureReason ?? ''}`);
  assert.equal(
    detourPlan.moves.some((m) => m.blockOps.some((op) => op.kind === 'break')),
    false,
    '存在前门绕行路线时，即使 allowDig=true 也绝不可破自家蓝图后墙',
  );
  assert.equal(
    detourPlan.moves.some((m) => m.kind === 'doorway'),
    true,
    '应从大门 doorway 走出并绕至屋后',
  );

  // 14b. 若绕路成本远超门槛（例如外侧施加极高危险记忆惩罚 >= 2000），允许破自家蓝图墙脱困且带 patchBackOwnBlueprint
  const highHazardBreakPlan = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, goal, {
    allowDig: true,
    allowOpenDoors: true,
    isSelfPlaced: isOwnBlueprint,
    isOwnBlueprint,
    hazardPenaltyAt: (pos) => (pos.z >= 2 ? 2500 : 0),
    maxIterations: 6000,
    timeoutMs: 1500,
  });
  assert.equal(highHazardBreakPlan.status, 'success', '绕路代价超过门槛时应允许破自家蓝图墙脱困');
  const highHazardBreaks = highHazardBreakPlan.moves.flatMap((m) =>
    m.blockOps.filter((op) => op.kind === 'break'),
  );
  assert.ok(highHazardBreaks.length >= 2, '破后墙应产生 2 格 break 操作');
  assert.equal(
    highHazardBreaks.every((op) => op.patchBackOwnBlueprint === true && op.expectedBlockName === 'oak_planks'),
    true,
    '破自家蓝图墙的所有 break 操作必须标记 patchBackOwnBlueprint: true 与 expectedBlockName',
  );

  // 14c. 大门也被完全封死成实墙：必须能破墙脱困并全部标记 patchBackOwnBlueprint: true
  setBp(0, 64, 2, 'oak_planks');
  setBp(0, 65, 2, 'oak_planks');
  const sealedBreakPlan = planner.plan(bot, { x: 0.5, y: 64, z: 0.5 }, goal, {
    allowDig: true,
    allowOpenDoors: true,
    isSelfPlaced: isOwnBlueprint,
    isOwnBlueprint,
    maxIterations: 6000,
    timeoutMs: 1500,
  });
  assert.equal(sealedBreakPlan.status, 'success', `彻底封死时应破自家蓝图墙脱困: ${sealedBreakPlan.failureReason ?? ''}`);
  const sealedBreaks = sealedBreakPlan.moves.flatMap((m) =>
    m.blockOps.filter((op) => op.kind === 'break'),
  );
  assert.ok(sealedBreaks.length >= 2);
  assert.equal(
    sealedBreaks.every((op) => op.patchBackOwnBlueprint === true && op.expectedBlockName === 'oak_planks'),
    true,
  );
});

await test('15. 矮顶面 chest(0.875)->满格 furnace(1.0) 低天花板 stepHeight 撞头拒边（含正交/斜角）及 blockedEdges 过滤', async () => {
  const buildRoom = (srcCeilSolid) => {
    const { bot, setBlock } = createRealBlockWorldBot(new Vec3(0.5, 74.875, 0.5), {
      defaultFloorY: 73,
      defaultFloorName: 'oak_planks',
    });
    for (let x = -3; x <= 3; x += 1) {
      for (let z = -3; z <= 3; z += 1) {
        setBlock(x, 73, z, 'oak_planks');
      }
    }
    setBlock(0, 74, 0, 'chest', { facing: 'west', waterlogged: false });
    setBlock(0, 74, 1, 'furnace', { facing: 'west' });
    setBlock(0, 77, 1, 'oak_planks');
    if (srcCeilSolid) setBlock(0, 77, 0, 'oak_planks');
    for (const [wx, wz] of [[-1, 0], [1, 0], [0, -1], [-1, 1], [1, 1]]) {
      setBlock(wx, 75, wz, 'oak_planks');
      setBlock(wx, 76, wz, 'oak_planks');
    }
    return bot;
  };

  const planner = new AStarPlanner();
  const goal = { kind: 'exact', x: 0, y: 75, z: 1 };

  const openSrcBot = buildRoom(false);
  const blockedPlan = planner.plan(openSrcBot, { x: 0.5, y: 74.875, z: 0.5 }, goal, {
    allowDig: false,
    maxIterations: 1000,
    timeoutMs: 800,
  });
  assert.equal(blockedPlan.status, 'no_path', 'srcCeil 为空而 dstCeil=y+2 为实心时，chest(0.875)->furnace(1.0) 必须禁选');

  const solidSrcBot = buildRoom(true);
  const passPlan = planner.plan(solidSrcBot, { x: 0.5, y: 74.875, z: 0.5 }, goal, {
    allowDig: false,
    maxIterations: 1000,
    timeoutMs: 800,
  });
  assert.equal(passPlan.status, 'success', `两侧同为实心天花板时应允许平步跨上熔炉: ${passPlan.failureReason ?? ''}`);

  const { bot: diagBot, setBlock: setDiag } = createRealBlockWorldBot(new Vec3(0.5, 74.875, 0.5), {
    defaultFloorY: 73,
    defaultFloorName: 'oak_planks',
  });
  for (let x = -1; x <= 2; x += 1) {
    for (let z = -1; z <= 2; z += 1) setDiag(x, 73, z, 'oak_planks');
  }
  setDiag(0, 74, 0, 'chest', { facing: 'west', waterlogged: false });
  setDiag(1, 74, 1, 'furnace', { facing: 'west' });
  setDiag(1, 77, 1, 'oak_planks');
  const diagBlocked = planner.plan(diagBot, { x: 0.5, y: 74.875, z: 0.5 }, { kind: 'exact', x: 1, y: 75, z: 1 }, {
    allowDig: false,
    maxIterations: 500,
    timeoutMs: 500,
  });
  const hasDirectDiag = diagBlocked.moves.some((m) => m.kind === 'diagonal' && m.from.x === 0 && m.from.z === 0 && m.to.x === 1 && m.to.z === 1);
  assert.equal(hasDirectDiag, false, '斜角从箱子跨向低顶面满格方块不得生成 direct diagonal 边');

  const { bot: edgeBot } = createRealBlockWorldBot(new Vec3(0.5, 64, 0.5), {
    defaultFloorY: 63,
    defaultFloorName: 'stone',
  });
  const edgeKey = formatDirectedMoveEdgeKey({ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 });
  const detour = planner.plan(edgeBot, { x: 0.5, y: 64, z: 0.5 }, { kind: 'exact', x: 1, y: 64, z: 0 }, {
    allowDig: false,
    blockedEdges: new Set([edgeKey]),
    maxIterations: 500,
    timeoutMs: 500,
  });
  assert.equal(detour.status, 'success');
  assert.equal(
    detour.moves.some((m) => formatDirectedMoveEdgeKey(m.from, m.to) === edgeKey),
    false,
    'blockedEdges 命中的有向边绝不可出现在规划结果中',
  );
});

await test('16. ±0.3 碰撞箱悬边站位（如 (63.44, 68.0, -76.06)）正确吸附支撑格并规划安全上坡/脱坑，严禁跨崖横跳', async () => {
  const { bot: overhangBot, setBlock: setO } = createRealBlockWorldBot(new Vec3(63.44, 68.0, -76.06), {
    defaultFloorY: 65,
    defaultFloorName: 'stone',
  });
  for (let x = 60; x <= 68; x += 1) {
    for (let z = -80; z <= -73; z += 1) {
      setO(x, 66, z, 'dirt');
      setO(x, 67, z, 'air');
      setO(x, 68, z, 'air');
      setO(x, 69, z, 'air');
      setO(x, 70, z, 'air');
    }
  }
  // 站立中心 (63,67,-77) 为空气（地面在 y=66），碰撞箱在 z=-76 边缘踩在 (63,67,-76) 上；东南壁 +2；东侧 +0->+1->+2 缓坡
  setO(63, 67, -76, 'dirt');
  setO(64, 67, -76, 'dirt');
  setO(64, 68, -76, 'dirt');
  setO(64, 69, -76, 'dirt');
  setO(63, 67, -75, 'dirt');
  setO(63, 68, -75, 'dirt');
  setO(63, 69, -75, 'dirt');
  setO(64, 67, -77, 'dirt');
  setO(65, 67, -77, 'dirt');
  setO(65, 68, -77, 'dirt');
  setO(66, 67, -77, 'dirt');
  setO(66, 68, -77, 'dirt');
  setO(66, 69, -77, 'dirt');

  const planner = new AStarPlanner();
  const rampPlan = planner.plan(
    overhangBot,
    { x: 63.44, y: 68.0, z: -76.06 },
    { kind: 'near', x: 66.5, y: 70, z: -76.5, tolerance: 1.0, verticalTolerance: 1.5, requireDryLand: true },
    { allowDig: false, allowPlace: false, timeoutMs: 1000 },
  );
  assert.equal(rampPlan.status, 'success', `悬边起止应经真实支撑格安全下到 (63,67,-77) 再沿东坡上去: ${rampPlan.failureReason ?? ''}`);
  assert.equal(rampPlan.moves[0]?.from.x, 63);
  assert.equal(rampPlan.moves[0]?.from.z, -76);
  assert.equal(rampPlan.moves[0]?.kind, 'descend');
  assert.equal(isPositionDryLand(overhangBot, { x: 63.44, y: 68.0, z: -76.06 }), true, '±0.3 踩在干地悬边时 isPositionDryLand 必须返回 true');

  // 反证护栏：若北/西方向（含 (63, 67, -77)）为岩浆深沟且无法绕行，严禁绕过悬边检验直接从悬空中心横穿向东
  for (let x = 60; x <= 63; x += 1) {
    for (let z = -80; z <= -76; z += 1) {
      if (x === 63 && z === -76) continue;
      for (let y = 60; y <= 67; y += 1) {
        setO(x, y, z, y <= 60 ? 'lava' : 'air');
      }
    }
  }
  const cliffLavaPlan = planner.plan(
    overhangBot,
    { x: 63.44, y: 68.0, z: -76.06 },
    { kind: 'exact', x: 64, y: 68, z: -77 },
    { allowDig: false, allowPlace: false, maxDropDown: 3, timeoutMs: 1000 },
  );
  assert.equal(cliffLavaPlan.status, 'no_path', '悬边面对岩浆深谷与南墙围堵时严禁直接横越入坑');

  // 封闭坑底悬边：isTrappedInPit 必须识别 ±0.3 悬边支撑，不再漏报 not_trapped
  const { bot: pitEdgeBot, setBlock: setP } = createRealBlockWorldBot(new Vec3(0.44, 64.0, 0.94), {
    defaultFloorY: 62,
    defaultFloorName: 'stone',
  });
  for (let x = -1; x <= 2; x += 1) {
    for (let z = -1; z <= 2; z += 1) {
      const inside = x >= 0 && x <= 1 && z >= 0 && z <= 1;
      for (let y = 63; y <= 67; y += 1) {
        setP(x, y, z, inside ? (y === 63 && (x !== 0 || z !== 0) ? 'stone' : 'air') : 'stone');
      }
    }
  }
  assert.equal(isTrappedInPit(pitEdgeBot, { x: 0.44, y: 64.0, z: 0.94 }), true, '封闭坑底悬边站位应被 isTrappedInPit 识别');
  // 正上方整数坐标角落 (0.0, 64.0, 0.0) 向 (-1,0)/(0,-1) ±0.3 悬边同样必须识别
  assert.equal(isTrappedInPit(pitEdgeBot, { x: 0.94, y: 64.0, z: 0.94 }), true);

  // 对角/正交悬边 goal 已在支撑格上时，返回居中步移而非空步丢包
  const centerMovePlan = planner.plan(
    overhangBot,
    { x: 63.85, y: 68.0, z: -76.06 },
    { kind: 'exact', x: 63, y: 68, z: -76 },
    { allowDig: false, allowPlace: false, timeoutMs: 500 },
  );
  assert.equal(centerMovePlan.status, 'success');
  assert.equal(centerMovePlan.moves.length >= 1, true, '悬边折中时应输出回到承重格中心的纠偏步');
  assert.equal(centerMovePlan.moves[centerMovePlan.moves.length - 1]?.to.x, 63);
  assert.equal(centerMovePlan.moves[centerMovePlan.moves.length - 1]?.to.z, -76);

  // 非干燥地面（magma_block / 水浸半砖）作为起点时允许平步/向上+1逃离至安全干地，且不把岩浆块当作目的落点
  const { bot: hazardBot, setBlock: setH } = createRealBlockWorldBot(new Vec3(0.5, 64, 0.5), {
    defaultFloorY: 63,
    defaultFloorName: 'stone',
  });
  setH(0, 63, 0, 'magma_block');
  setH(1, 64, 0, 'stone');
  setH(1, 63, 0, 'stone');
  const magmaEscapePlan = planner.plan(
    hazardBot,
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'exact', x: 1, y: 65, z: 0 },
    { allowDig: false, allowPlace: false, timeoutMs: 500 },
  );
  assert.equal(magmaEscapePlan.status, 'success', `站在 magma_block 上应能 +1 跳离到干燥石阶: ${magmaEscapePlan.failureReason ?? ''}`);
  assert.equal(magmaEscapePlan.moves[0]?.kind, 'ascend');
});

await test('17. 耕地软代价放行（出水/上下梯/斜切/跑酷不死锁）、带台阶木门上下穿行、drop=2 浅坑软避让', () => {
  // 17a. 1x1 水坑四面全是耕地 -> 必须能通过 water_exit_ascend 上岸，不再死锁 no_path
  const { bot: farmWaterBot, setBlock: setFW } = createRealBlockWorldBot(new Vec3(0.5, 64, 0.5), {
    defaultFloorY: 64,
    defaultFloorName: 'farmland',
  });
  setFW(0, 63, 0, 'stone');
  setFW(0, 64, 0, 'water', { level: 0 });
  const planner = new AStarPlanner();
  const exitFarmPlan = planner.plan(
    farmWaterBot,
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'exact', x: 1, y: 65, z: 0 },
    { allowDig: false, allowPlace: false, timeoutMs: 1000 },
  );
  assert.equal(exitFarmPlan.status, 'success', `1x1 水源四邻耕地必须规划 water_exit_ascend 登岸: ${exitFarmPlan.failureReason ?? ''}`);
  assert.equal(exitFarmPlan.moves[0]?.kind, 'water_exit_ascend');
  assert.equal(exitFarmPlan.moves[0]?.to.y, 65);
  assert.ok(
    exitFarmPlan.moves[0].cost >= WALK_ONE_IN_WATER_COST + JUMP_ONE_BLOCK_COST + JUMP_PENALTY + FARMLAND_STEP_PENALTY - 1e-6,
    '从水里上耕地应叠加 FARMLAND_STEP_PENALTY 软惩罚',
  );

  // 17b. 若一侧是普通 stone、其余是 farmland，水里登岸优先走 stone 避开耕地
  setFW(-1, 64, 0, 'stone');
  const preferDryPlan = planner.plan(
    farmWaterBot,
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'escape_water' },
    { allowDig: false, allowPlace: false, timeoutMs: 1000 },
  );
  assert.equal(preferDryPlan.status, 'success');
  assert.equal(preferDryPlan.moves[0]?.to.x, -1, '同时有干石岸与耕地岸时应优先选干石岸');

  // 17c. descend/diagonal 经过耕地放行但计软惩罚
  setFW(0, 64, 0, 'stone');
  const descendFarmPlan = planner.plan(
    farmWaterBot,
    { x: 0.5, y: 65, z: 0.5 },
    { kind: 'exact', x: 2, y: 65, z: 0 },
    { allowDig: false, allowPlace: false, allowParkour: false, timeoutMs: 1000 },
  );
  assert.equal(descendFarmPlan.status, 'success', '平地/台阶经过耕地不得被硬禁');
  setFW(0, 65, 0, 'stone');
  const highToFarm = planner.plan(
    farmWaterBot,
    { x: 0.5, y: 66, z: 0.5 },
    { kind: 'exact', x: 1, y: 65, z: 0 },
    { allowDig: false, allowPlace: false, allowParkour: false, timeoutMs: 1000 },
  );
  assert.equal(highToFarm.status, 'success', '从高一格台阶下到耕地不得被硬禁');
  assert.equal(highToFarm.moves[0]?.kind, 'descend');
  assert.ok(highToFarm.totalCost >= FARMLAND_TRAMPLE_RISK_PENALTY);

  // 17d. 带 1 格高低差的木门上下台阶（ascend 进门、descend 出门；铁门仍拒开）
  const { bot: stepDoorBot, setBlock: setSD } = createRealBlockWorldBot(new Vec3(0.5, 64, 0.5), {
    defaultFloorY: 63,
    defaultFloorName: 'stone',
  });
  // x=1 全堵死为墙，仅 z=0 处留带 1 格门槛的门洞
  for (let z = -12; z <= 12; z += 1) {
    setSD(1, 64, z, 'oak_planks');
    setSD(1, 65, z, 'oak_planks');
    setSD(1, 66, z, 'oak_planks');
  }
  setSD(1, 65, 0, 'oak_door', { facing: 'east', half: 'lower', hinge: 'left', open: false });
  setSD(1, 66, 0, 'oak_door', { facing: 'east', half: 'upper', hinge: 'left', open: false });
  setSD(2, 64, 0, 'oak_planks');
  const ascendDoorPlan = planner.plan(
    stepDoorBot,
    { x: 0.5, y: 64, z: 0.5 },
    { kind: 'exact', x: 2, y: 65, z: 0 },
    { allowDig: false, allowPlace: false, allowParkour: false, allowOpenDoors: true, timeoutMs: 1000 },
  );
  assert.equal(ascendDoorPlan.status, 'success', `上 1 格门槛过木门必须成功: ${ascendDoorPlan.failureReason ?? ''}`);
  assert.equal(ascendDoorPlan.moves[0]?.kind, 'ascend');
  assert.equal(ascendDoorPlan.moves[0]?.blockOps.some((op) => op.kind === 'open_door'), true);

  // 反向：从高台 (2,65,0) 下 1 格台阶穿过门槛木门到 (0,64,0)
  // 下 1 格台阶：在 (1,64..65,0) 装木门，bot 从 (2,65,0) 下门到 (0,64,0)
  setSD(1, 63, 0, 'stone');
  setSD(1, 64, 0, 'oak_door', { facing: 'east', half: 'lower', hinge: 'left', open: false });
  setSD(1, 65, 0, 'oak_door', { facing: 'east', half: 'upper', hinge: 'left', open: false });
  setSD(1, 66, 0, 'air');
  const descendDoorPlan = planner.plan(
    stepDoorBot,
    { x: 2.5, y: 65, z: 0.5 },
    { kind: 'exact', x: 0, y: 64, z: 0 },
    { allowDig: false, allowPlace: false, allowParkour: false, allowOpenDoors: true, timeoutMs: 1000 },
  );
  assert.equal(descendDoorPlan.status, 'success', `下 1 格台阶过木门必须成功: ${descendDoorPlan.failureReason ?? ''}`);
  assert.equal(descendDoorPlan.moves[0]?.kind, 'descend');
  assert.equal(descendDoorPlan.moves[0]?.blockOps.some((op) => op.kind === 'open_door'), true);

  // 铁门在台阶处仍拒开（用封闭墙体包围 (2,65,0) 防止绕行）
  for (let x = 1; x <= 3; x += 1) {
    for (let z = -1; z <= 1; z += 1) {
      if (x === 2 && z === 0) continue;
      setSD(x, 64, z, 'oak_planks');
      setSD(x, 65, z, 'oak_planks');
      setSD(x, 66, z, 'oak_planks');
    }
  }
  setSD(2, 67, 0, 'oak_planks');
  setSD(1, 64, 0, 'iron_door', { facing: 'east', half: 'lower', hinge: 'left', open: false });
  setSD(1, 65, 0, 'iron_door', { facing: 'east', half: 'upper', hinge: 'left', open: false });
  const ironStepBlocked = planner.plan(
    stepDoorBot,
    { x: 2.5, y: 65, z: 0.5 },
    { kind: 'exact', x: 0, y: 64, z: 0 },
    { allowDig: false, allowPlace: false, allowParkour: false, allowOpenDoors: true, timeoutMs: 1000 },
  );
  assert.equal(ironStepBlocked.status, 'no_path', '铁门台阶在 allowOpenDoors=true 时仍拒开');

  // 15e. drop=2 无平走出口浅坑即使 allowDig=false & allowPlace=false 也不再硬封死，只加高软惩罚
  const { bot: shallowPitBot, setBlock: setSP } = createRealBlockWorldBot(new Vec3(0.5, 66, 0.5), {
    defaultFloorY: 63,
    defaultFloorName: 'bedrock',
  });
  for (let y = 64; y <= 65; y += 1) {
    setSP(0, y, 0, 'stone');
  }
  for (const [wx, wz] of [[2, 0], [1, 1], [1, -1]]) {
    for (let y = 64; y <= 67; y += 1) {
      setSP(wx, y, wz, 'bedrock');
    }
  }
  const shallowDropPlan = planner.plan(
    shallowPitBot,
    { x: 0.5, y: 66, z: 0.5 },
    { kind: 'exact', x: 1, y: 64, z: 0 },
    { allowDig: false, allowPlace: false, maxDropDown: 3, timeoutMs: 1000 },
  );
  assert.equal(shallowDropPlan.status, 'success', 'drop=2 目标坑内应当允许进入而非硬禁');
});

await test('16. 批 2A：熄灭营火非火害、脚手架可站、allowDig 清蜘蛛网、水下贴顶/悬崖横游与跨层门旁斜切放行', async () => {
  const semAdapter = new BlockSemanticsAdapter();
  const unlitCamp = makeBlockFromState('campfire', { lit: false, waterlogged: false }, new Vec3(0, 64, 0));
  const litCamp = makeBlockFromState('campfire', { lit: true, waterlogged: false }, new Vec3(0, 64, 0));
  const scaff = makeBlockFromState('scaffolding', { waterlogged: false }, new Vec3(0, 64, 0));
  assert.equal(semAdapter.classify(unlitCamp).isLavaFire, false, '熄灭营火不应标为岩浆/火焰');
  assert.equal(semAdapter.classify(litCamp).isLavaFire, true, '点燃营火保持热害标记');
  assert.equal(semAdapter.classify(scaff).isClimbable, true);
  assert.equal(semAdapter.classify(scaff).isSolidFloor, true, '脚手架顶面应标为可站实体支撑');

  const planner = new AStarPlanner();

  // 16a. allowDig=true 可规划挖穿挡路蜘蛛网 cobweb
  const { bot: webBot, setBlock: setWeb } = createRealBlockWorldBot(new Vec3(0.5, 64, 0.5), {
    defaultFloorY: 63,
    defaultFloorName: 'stone',
  });
  setWeb(1, 64, 0, 'cobweb');
  for (const [bx, bz] of [[0, 1], [0, -1], [-1, 0], [1, 1], [1, -1]]) {
    setWeb(bx, 64, bz, 'bedrock');
    setWeb(bx, 65, bz, 'bedrock');
  }
  const webNoDig = planner.plan(webBot, { x: 0.5, y: 64, z: 0.5 }, { kind: 'exact', x: 2, y: 64, z: 0 }, { allowDig: false, timeoutMs: 800 });
  assert.equal(webNoDig.status, 'no_path', '未开 allowDig 时不主动拆蜘蛛网');
  const webWithDig = planner.plan(webBot, { x: 0.5, y: 64, z: 0.5 }, { kind: 'exact', x: 2, y: 64, z: 0 }, { allowDig: true, timeoutMs: 800 });
  assert.equal(webWithDig.status, 'success', `allowDig=true 应规划清理蜘蛛网通行: ${webWithDig.failureReason ?? ''}`);

  // 16b. 水下非贴顶内部格（头顶还有 1 格水再顶石板阻挡）也能水平游出悬崖找到干燥上岸路
  const { bot: archBot, setBlock: setArch } = createRealBlockWorldBot(new Vec3(0.5, 61, 0.5), {
    defaultFloorY: 60,
    defaultFloorName: 'stone',
  });
  // 水深 y=61,62，但上方 y=63 有低矮石盖覆盖 x=0..2；x=3 为露天水面 y=62，x=4 为岸 y=63
  for (let x = -2; x <= 4; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      if (x <= 3) {
        setArch(x, 61, z, 'water');
        setArch(x, 62, z, 'water');
      } else {
        setArch(x, 61, z, 'stone');
        setArch(x, 62, z, 'stone');
      }
      if (x <= 2) {
        setArch(x, 63, z, 'stone'); // overhang blocking surface at y=62 directly above
      }
    }
  }
  const archPlan = planner.plan(archBot, { x: 0.5, y: 61, z: 0.5 }, { kind: 'near', x: 4.5, y: 63, z: 0.5, tolerance: 1.5, verticalTolerance: 1.5 }, { maxIterations: 2000, timeoutMs: 1000 });
  assert.equal(archPlan.status, 'success', `水下低矮悬崖拱洞应当允许水下横游出洞上岸: ${archPlan.failureReason ?? ''}`);

  // 16c. 一楼脚下 dy=-1 处有门不应阻挡二楼平台斜切
  const { bot: floor2Bot, setBlock: setF2 } = createRealBlockWorldBot(new Vec3(0.5, 66, 0.5), {
    defaultFloorY: 65,
    defaultFloorName: 'oak_planks',
  });
  setF2(1, 65, 0, 'oak_door', { facing: 'east', half: 'lower', open: false });
  // 堵住 (1,66,0) 和 (0,66,1) 的直行路，只剩 (0,66,0) -> (1,66,1) 斜切可走
  setF2(1, 66, 0, 'stone');
  setF2(0, 66, 1, 'stone');
  const diagPlan = planner.plan(floor2Bot, { x: 0.5, y: 66, z: 0.5 }, { kind: 'exact', x: 1, y: 66, z: 1 }, { allowDig: false, timeoutMs: 800 });
  assert.equal(diagPlan.status, 'success', `一楼 dy=-1 有门不应阻挡二楼斜切: ${diagPlan.failureReason ?? ''}`);
});

await test('19. 贴墙底微沿悬空（IEEE-754 ±0.3 挂壁底砖，脚下 1 格空气）脱困与安全护栏', () => {
  const planner = new AStarPlanner();

  // 19a. 实服复现：位置 (-2.2999999999999998, 63.0, 2.7000000000000002)，东侧 (-2,62,2)+(-2,63,2) 为实墙，
  // 脚正下方 (-3,62,2) 为空气、(-3,61,2) 为实心地面，向北 (-3,62,-1) 为 2 格高敞开矿道，向西 (-4,63,2) 为 1 格高石台。
  const wallMicroLedgePos = new Vec3(-2.2999999999999998, 63.0, 2.7000000000000002);
  const { bot: ledgeBot, setBlock: setL } = createRealBlockWorldBot(wallMicroLedgePos, {
    defaultFloorY: 61,
    defaultFloorName: 'stone',
  });
  for (let x = -6; x <= 0; x += 1) {
    for (let z = -3; z <= 4; z += 1) {
      for (let y = 62; y <= 66; y += 1) {
        setL(x, y, z, 'stone');
      }
    }
  }
  // X=-3 通道：Y=62,63 敞开，Z=2 上方 Y=64,65 敞开
  for (let z = -2; z <= 3; z += 1) {
    setL(-3, 62, z, 'air');
    setL(-3, 63, z, 'air');
  }
  setL(-3, 64, 2, 'air');
  setL(-3, 65, 2, 'air');
  // 西侧 (-4,63,2) 为 1 格台阶，上方 Y=64,65 敞开
  setL(-4, 64, 2, 'air');
  setL(-4, 65, 2, 'air');

  const escapeNorth = planner.plan(
    ledgeBot,
    wallMicroLedgePos,
    { kind: 'exact', x: -3, y: 62, z: -1 },
    { allowDig: false, allowPlace: false, maxDropDown: 3, timeoutMs: 800 },
  );
  assert.equal(
    escapeNorth.status,
    'success',
    `贴墙底微沿悬空应能同列落回 (-3,62,2) 并沿北向矿道离开，不得死锁 no_path: ${escapeNorth.failureReason ?? ''}`,
  );
  assert.equal(escapeNorth.moves[0]?.kind, 'descend');
  assert.deepEqual(escapeNorth.moves[0]?.from, { x: -3, y: 63, z: 2 });
  assert.deepEqual(escapeNorth.moves[0]?.to, { x: -3, y: 62, z: 2 });
  assert.deepEqual(escapeNorth.moves[0]?.waypoint, { x: -2.5, y: 62, z: 2.5 });

  const stepWestUp = planner.plan(
    ledgeBot,
    wallMicroLedgePos,
    { kind: 'exact', x: -4, y: 64, z: 2 },
    { allowDig: false, allowPlace: false, maxDropDown: 3, timeoutMs: 800 },
  );
  assert.equal(
    stepWestUp.status,
    'success',
    `贴墙底微沿悬空应能直接 +1 踏上西侧石台 (-4,64,2): ${stepWestUp.failureReason ?? ''}`,
  );

  // 19b. 反证安全护栏：微沿正下方为岩浆且四周封闭无安全踏脚时，绝不得落入岩浆
  setL(-3, 61, 2, 'lava');
  setL(-4, 64, 2, 'stone');
  setL(-3, 62, 1, 'stone');
  setL(-3, 62, 3, 'stone');
  setL(-3, 63, 1, 'stone');
  setL(-3, 63, 3, 'stone');
  const lavaNoEscape = planner.plan(
    ledgeBot,
    wallMicroLedgePos,
    { kind: 'exact', x: -3, y: 62, z: -1 },
    { allowDig: false, allowPlace: false, maxDropDown: 3, timeoutMs: 800 },
  );
  assert.equal(lavaNoEscape.status, 'no_path', '贴墙微沿正下方为岩浆且无侧向安全踏脚时严禁落入岩浆');

  // 19c. 正下方为岩浆但西侧 (-4,64,2) 存在安全 +1 干地台阶时，应直接横跳上台而不坠入岩浆
  setL(-4, 64, 2, 'air');
  const lavaSideEscape = planner.plan(
    ledgeBot,
    wallMicroLedgePos,
    { kind: 'exact', x: -4, y: 64, z: 2 },
    { allowDig: false, allowPlace: false, maxDropDown: 3, timeoutMs: 800 },
  );
  assert.equal(lavaSideEscape.status, 'success', `贴墙微沿下方为岩浆但西侧有安全台阶时应直接侧升上台: ${lavaSideEscape.failureReason ?? ''}`);
  assert.equal(
    lavaSideEscape.moves.some((m) => m.to.x === -3 && m.to.y <= 62 && m.to.z === 2),
    false,
    '绝不得经过岩浆正上方格',
  );

  // 19d. 1x1 封闭深坑底贴墙底微沿悬空：isTrappedInPit 必须识别为被困，不得漏报 not_trapped
  setL(-3, 61, 2, 'stone');
  setL(-4, 64, 2, 'stone');
  assert.equal(
    isTrappedInPit(ledgeBot, wallMicroLedgePos),
    true,
    '封闭 1x1 坑底贴墙微沿悬空必须被 isTrappedInPit 正确识别',
  );
});

await test('20. 齐平/延伸梯子上下二楼 + allowPlace=true 时优先绕走十余格现有楼梯/梯子而非就近垫柱', () => {
  const planner = new AStarPlanner();

  // 20a. 4格齐平梯 (x=0, y=71..74, z=0) 上至二楼地板顶面 (1,75,0) (y=74为二楼地板，y=78为封顶)
  const { bot: flushBot, setBlock: setFl } = createRealBlockWorldBot(new Vec3(-1.5, 71, 0.5), {
    defaultFloorY: 70,
    defaultFloorName: 'birch_planks',
  });
  for (let x = 1; x <= 4; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      setFl(x, 74, z, 'birch_planks');
    }
  }
  // 一楼支撑柱/墙 (-1, 71..74, 0) 作为贴壁梯背板；注意此处从 (-1,71,-2) 绕进 (0,71,0) 上梯
  setFl(-1, 71, 0, 'stone_bricks');
  setFl(-1, 72, 0, 'stone_bricks');
  setFl(-1, 73, 0, 'stone_bricks');
  setFl(-1, 74, 0, 'stone_bricks');
  for (let y = 71; y <= 74; y += 1) {
    setFl(0, y, 0, 'ladder', { facing: 'east', waterlogged: false });
  }
  flushBot.entity.position = new Vec3(0.5, 71, -1.5);
  const flushUpPlan = planner.plan(
    flushBot,
    { x: 0.5, y: 71, z: -1.5 },
    { kind: 'exact', x: 2.5, y: 75, z: 0.5 },
    { allowDig: false, allowPlace: false, timeoutMs: 1200 },
  );
  assert.equal(flushUpPlan.status, 'success', `allowPlace=false 应能顺4格齐平梯爬上二楼(75): ${flushUpPlan.failureReason ?? ''}`);
  assert.equal(flushUpPlan.moves.some((m) => m.kind === 'pillar'), false);

  // 从二楼 (2,75,0) 顺齐平梯下回一楼 (0,71,-1)，maxDropDown=3
  flushBot.entity.position = new Vec3(2.5, 75, 0.5);
  const flushDownPlan = planner.plan(
    flushBot,
    { x: 2.5, y: 75, z: 0.5 },
    { kind: 'exact', x: 0.5, y: 71, z: -1.5 },
    { allowDig: false, allowPlace: false, maxDropDown: 3, timeoutMs: 1200 },
  );
  assert.equal(flushDownPlan.status, 'success', `allowPlace=false 应能从二楼顺齐平梯下回一楼: ${flushDownPlan.failureReason ?? ''}`);

  // 20b. 5格延伸梯 (y=71..75 探出二楼1格) 上二楼与下回一楼
  setFl(-1, 75, 0, 'stone_bricks');
  setFl(0, 75, 0, 'ladder', { facing: 'east', waterlogged: false });
  flushBot.entity.position = new Vec3(0.5, 71, -1.5);
  const extUpPlan = planner.plan(
    flushBot,
    { x: 0.5, y: 71, z: -1.5 },
    { kind: 'exact', x: 2.5, y: 75, z: 0.5 },
    { allowDig: false, allowPlace: false, timeoutMs: 1200 },
  );
  assert.equal(extUpPlan.status, 'success', `allowPlace=false 应能顺5格延伸梯走上二楼: ${extUpPlan.failureReason ?? ''}`);

  flushBot.entity.position = new Vec3(2.5, 75, 0.5);
  const extDownPlan = planner.plan(
    flushBot,
    { x: 2.5, y: 75, z: 0.5 },
    { kind: 'exact', x: 0.5, y: 71, z: -1.5 },
    { allowDig: false, allowPlace: false, maxDropDown: 3, timeoutMs: 1200 },
  );
  assert.equal(extDownPlan.status, 'success', `allowPlace=false 应能从二楼顺延伸梯下回一楼: ${extDownPlan.failureReason ?? ''}`);

  // 20c. allowPlace=true 且背包带圆石：目标二楼屋边近在上方 (0,75,0)，但 ~12 格远处 (x=10) 有现成楼梯上二楼，必须绕走楼梯而不是原地垫脚
  const { bot: prefBot, setBlock: setPr } = createRealBlockWorldBot(new Vec3(0.5, 71, 2.5), {
    defaultFloorY: 70,
    defaultFloorName: 'stone',
    items: [{ name: 'cobblestone', count: 32 }],
  });
  for (let x = 0; x <= 10; x += 1) {
    for (let z = -1; z <= 1; z += 1) {
      setPr(x, 74, z, 'birch_planks');
    }
  }
  // 东侧 x=11..14, z=0 修一段现成4级台阶从 y=71 升到 (10,75,0) 二楼顶面
  setPr(14, 71, 0, 'stone');
  setPr(13, 71, 0, 'stone');
  setPr(13, 72, 0, 'stone');
  setPr(12, 71, 0, 'stone');
  setPr(12, 72, 0, 'stone');
  setPr(12, 73, 0, 'stone');
  setPr(11, 71, 0, 'stone');
  setPr(11, 72, 0, 'stone');
  setPr(11, 73, 0, 'stone');
  setPr(11, 74, 0, 'stone');
  const preferStairsPlan = planner.plan(
    prefBot,
    { x: 0.5, y: 71, z: 2.5 },
    { kind: 'exact', x: 0.5, y: 75, z: 0.5 },
    { allowDig: false, allowPlace: true, timeoutMs: 2000 },
  );
  assert.equal(preferStairsPlan.status, 'success', `allowPlace=true 应找到二楼路径: ${preferStairsPlan.failureReason ?? ''}`);
  assert.equal(
    preferStairsPlan.moves.some((m) => m.kind === 'pillar' || m.blockOps.some((op) => op.kind === 'place')),
    false,
    `存在 12 格绕行现成楼梯时禁止就近搭柱垫脚上二楼，实际步序: ${JSON.stringify(preferStairsPlan.moves.map((m) => `${m.kind}@${m.to.x},${m.to.y},${m.to.z}`))}`,
  );
});

await test('21. 牧场栅栏门 near 终点不停在门框格上；exact 目标允许停在栅栏门格上', async () => {
  const planner = new AStarPlanner();
  const { bot, setBlock } = createRealBlockWorldBot(new Vec3(0.5, 65, 0.5), {
    defaultFloorY: 64,
    defaultFloorName: 'grass_block',
  });
  setBlock(2, 65, -1, 'oak_fence');
  setBlock(2, 65, 0, 'oak_fence_gate', { facing: 'east', open: true });
  setBlock(2, 65, 1, 'oak_fence');

  const nearGatePlan = planner.plan(
    bot,
    { x: 0.5, y: 65, z: 0.5 },
    { kind: 'near', x: 2.5, y: 65, z: 0.5, tolerance: 2, verticalTolerance: 1 },
    { allowDig: false, allowPlace: false, timeoutMs: 1000 },
  );
  assert.equal(nearGatePlan.status, 'success');
  const nearEnd = nearGatePlan.moves.length > 0 ? nearGatePlan.moves[nearGatePlan.moves.length - 1].to : { x: 0, y: 65, z: 0 };
  assert.notEqual(
    `${nearEnd.x},${nearEnd.y},${nearEnd.z}`,
    '2,65,0',
    `near 目标靠近栅栏门时不应停在门框格 (2,65,0) 上，实际终点=${JSON.stringify(nearEnd)}`,
  );

  const exactGatePlan = planner.plan(
    bot,
    { x: 0.5, y: 65, z: 0.5 },
    { kind: 'exact', x: 2.5, y: 65, z: 0.5 },
    { allowDig: false, allowPlace: false, timeoutMs: 1000 },
  );
  assert.equal(exactGatePlan.status, 'success');
  const exactEnd = exactGatePlan.moves[exactGatePlan.moves.length - 1].to;
  assert.equal(`${exactEnd.x},${exactEnd.y},${exactEnd.z}`, '2,65,0', 'exact 指定栅栏门格时仍应允许停在 (2,65,0)');
});

await test('22. 竹脚手架(scaffolding)垂直柱攀爬登顶与从顶端潜行垂直下降回地面', async () => {
  const planner = new AStarPlanner();
  const { bot, setBlock } = createRealBlockWorldBot(new Vec3(0.5, 65, 0.5), {
    defaultFloorY: 64,
    defaultFloorName: 'grass_block',
  });
  setBlock(1, 65, 0, 'scaffolding', { waterlogged: false });
  setBlock(1, 66, 0, 'scaffolding', { waterlogged: false });
  setBlock(1, 67, 0, 'scaffolding', { waterlogged: false });

  // 从地面 (0,65,0) 走入并攀爬 3 格竹脚手架，登顶站到 (1,68,0)
  const climbUpPlan = planner.plan(
    bot,
    { x: 0.5, y: 65, z: 0.5 },
    { kind: 'exact', x: 1.5, y: 68, z: 0.5 },
    { allowDig: false, allowPlace: false, timeoutMs: 1200 },
  );
  assert.equal(climbUpPlan.status, 'success', `竹脚手架应规划出攀爬登顶路径: ${climbUpPlan.failureReason ?? ''}`);
  const endUp = climbUpPlan.moves[climbUpPlan.moves.length - 1].to;
  assert.deepEqual(endUp, { x: 1, y: 68, z: 0 });
  assert.equal(
    climbUpPlan.moves.some((m) => m.kind === 'ascend' && m.from.x === 1 && m.from.y === 67 && m.to.y === 68),
    true,
    '应包含从顶格脚手架 (1,67,0) 爬上顶面 (1,68,0) 的垂直 ascend 步',
  );

  // 从脚手架顶端 (1,68,0) 垂直潜行下回地面 (0,65,0)
  bot.entity.position = new Vec3(1.5, 68, 0.5);
  const climbDownPlan = planner.plan(
    bot,
    { x: 1.5, y: 68, z: 0.5 },
    { kind: 'exact', x: 0.5, y: 65, z: 0.5 },
    { allowDig: false, allowPlace: false, maxDropDown: 3, timeoutMs: 1200 },
  );
  assert.equal(climbDownPlan.status, 'success', `竹脚手架顶应规划出垂直向下路径: ${climbDownPlan.failureReason ?? ''}`);
  assert.equal(
    climbDownPlan.moves.some((m) => m.kind === 'downward' && m.from.x === 1 && m.from.y === 68 && m.to.y === 67),
    true,
    '应包含从顶面 (1,68,0) 潜行下落至 (1,67,0) 的 downward 步',
  );
});

await test('23. 防高空长架桥/垫柱上限 (DEFAULT_MAX_PATH_SCAFFOLD_BLOCKS) 与跨河桥梁优先于翻山', async () => {
  const planner = new AStarPlanner();

  // 23a. 默认寻路放置预算上限为 DEFAULT_MAX_PATH_SCAFFOLD_BLOCKS(4)：持 64 圆石也不能架 6 格高空长桥或连垫 6 格高柱
  {
    const { bot, setBlock } = createRealBlockWorldBot(new Vec3(0.5, 70, 0.5), {
      defaultFloorY: 69,
      defaultFloorName: 'stone',
      items: [{ name: 'cobblestone', count: 64 }],
    });
    // 用基岩封闭出 1 格宽测试走廊 x=-1..8, z=0，并在 x=1..6 掏空 6 格宽深壑
    for (let x = -2; x <= 9; x += 1) {
      for (let y = 70; y <= 73; y += 1) {
        setBlock(x, y, -1, 'bedrock');
        setBlock(x, y, 1, 'bedrock');
      }
      setBlock(x, 73, 0, 'bedrock');
    }
    for (const xEnd of [-2, 9]) {
      for (let y = 70; y <= 72; y += 1) setBlock(xEnd, y, 0, 'bedrock');
    }
    for (let x = 1; x <= 6; x += 1) {
      for (let y = 55; y <= 69; y += 1) setBlock(x, y, 0, 'air');
      setBlock(x, 54, 0, 'stone');
    }
    assert.equal(DEFAULT_MAX_PATH_SCAFFOLD_BLOCKS, 4);
    assert.equal(BRIDGE_EXTRA_PENALTY, 65);
    assert.equal(PILLAR_EXTRA_PENALTY, 65);
    assert.equal(UPHILL_ASCEND_EXTRA_PENALTY, 4);

    const cappedPlan = planner.plan(
      bot,
      { x: 0.5, y: 70, z: 0.5 },
      { kind: 'exact', x: 7.5, y: 70, z: 0.5 },
      { allowDig: false, allowPlace: true, allowParkour: false, timeoutMs: 1500 },
    );
    assert.equal(cappedPlan.status, 'no_path', '默认寻路搭桥预算 <=4，禁止凭 64 圆石架出 6 格高架桥');

    const explicitPlan = planner.plan(
      bot,
      { x: 0.5, y: 70, z: 0.5 },
      { kind: 'exact', x: 7.5, y: 70, z: 0.5 },
      { allowDig: false, allowPlace: true, allowParkour: false, maxScaffoldBlocks: 6, timeoutMs: 1500 },
    );
    assert.equal(explicitPlan.status, 'success', '显式传入 maxScaffoldBlocks=6 时允许按需搭桥');
    assert.equal(explicitPlan.moves.filter((m) => m.kind === 'bridge').length, 6);

    // 6 格孤立高台：默认 allowPlace=true 不得原地连垫 6 格直冲云霄
    const { bot: wallBot, setBlock: setWall } = createRealBlockWorldBot(new Vec3(0.5, 64, 0.5), {
      defaultFloorY: 63,
      defaultFloorName: 'stone',
      items: [{ name: 'cobblestone', count: 64 }],
    });
    for (let x = -1; x <= 2; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        if (x >= 0 && x <= 1 && z === 0) continue;
        for (let y = 64; y <= 72; y += 1) setWall(x, y, z, 'bedrock');
      }
    }
    for (let y = 64; y <= 69; y += 1) setWall(1, y, 0, 'bedrock');
    const skyPillarPlan = planner.plan(
      wallBot,
      { x: 0.5, y: 64, z: 0.5 },
      { kind: 'exact', x: 1.5, y: 70, z: 0.5 },
      { allowDig: false, allowPlace: true, timeoutMs: 1500 },
    );
    assert.equal(skyPillarPlan.status, 'no_path', '默认预算不得连续垫脚 6 格以上');
  }

  // 23b. 跨河石桥（桥面 y=70 悬空河面 y=62 之上 8 格，无护栏）不得误收悬崖惩罚，即使绕路 10 格也严格走桥而不翻旁边自然草山
  {
    const { bot, setBlock } = createRealBlockWorldBot(new Vec3(0.5, 70, 0.5), {
      defaultFloorY: 69,
      defaultFloorName: 'grass_block',
    });
    // 西南侧是 8 格宽河流峡谷 (x=2..9)，水面在 y=62（桥面下方 8 格）
    for (let x = 2; x <= 9; x += 1) {
      for (let z = -12; z <= 12; z += 1) {
        for (let y = 63; y <= 69; y += 1) setBlock(x, y, z, 'air');
        setBlock(x, 62, z, 'water', { level: 0 });
        setBlock(x, 61, z, 'water', { level: 0 });
        setBlock(x, 60, z, 'stone');
      }
    }
    // 直行正前方 z=0..2 在河岸与河中突起一座自然土山丘（登顶 y=75 再下回 y=70）
    // x=2..9, z=0 铺实心石丘山脊从 y=70 逐步抬升至 y=75 再降回 y=70
    const hillHeights = [71, 72, 73, 74, 74, 73, 72, 71];
    for (let i = 0; i < hillHeights.length; i += 1) {
      const hx = 2 + i;
      const topY = hillHeights[i];
      for (let y = 63; y < topY; y += 1) setBlock(hx, y, 0, 'dirt');
      setBlock(hx, topY - 1, 0, 'grass_block');
      // 仅留 1 格宽山脊，让上山下山需踏 grass_block/dirt
    }
    // 在 z=5 修一条平坦玩家石砖跨河大桥 (y=69 实心 stone_bricks，行走面 y=70，桥面下方 8 格就是水面 y=62，无护栏)
    for (let x = 2; x <= 9; x += 1) {
      setBlock(x, 69, 5, 'stone_bricks');
    }

    const crossRiverPlan = planner.plan(
      bot,
      { x: 0.5, y: 70, z: 0.5 },
      { kind: 'exact', x: 11.5, y: 70, z: 0.5 },
      { allowDig: false, allowPlace: false, timeoutMs: 2500 },
    );
    assert.equal(crossRiverPlan.status, 'success', `应能找到跨河路径: ${crossRiverPlan.failureReason ?? ''}`);
    const maxY = Math.max(...crossRiverPlan.moves.map((m) => m.to.y));
    const crossedBridge = crossRiverPlan.moves.some((m) => m.to.x >= 4 && m.to.x <= 7 && m.to.z === 5 && m.to.y === 70);
    assert.equal(
      crossedBridge,
      true,
      `跨河应绕走 z=5 平坦河桥而不直接翻越 z=0 山丘，实际路径 maxY=${maxY}: ${JSON.stringify(crossRiverPlan.moves.map((m) => `${m.to.x},${m.to.y},${m.to.z}`))}`,
    );
    assert.ok(maxY <= 70, `走桥不得爬山，最高 Y 应 <=70，实测 ${maxY}`);
  }

  // 23c. 人工建筑楼梯/石台阶上行单步代价严格低于自然土丘泥土草地上爬
  {
    const { bot, setBlock } = createRealBlockWorldBot(new Vec3(0.5, 65, 0.5), {
      defaultFloorY: 64,
      defaultFloorName: 'stone',
    });
    setBlock(1, 65, 0, 'oak_stairs', { waterlogged: false });
    setBlock(-1, 65, 0, 'dirt');
    const planStairs = planner.plan(
      bot,
      { x: 0.5, y: 65, z: 0.5 },
      { kind: 'exact', x: 1.5, y: 66, z: 0.5 },
      { allowDig: false, allowPlace: false },
    );
    const planDirt = planner.plan(
      bot,
      { x: 0.5, y: 65, z: 0.5 },
      { kind: 'exact', x: -0.5, y: 66, z: 0.5 },
      { allowDig: false, allowPlace: false },
    );
    assert.equal(planStairs.status, 'success');
    assert.equal(planDirt.status, 'success');
    assert.ok(
      planDirt.totalCost - planStairs.totalCost >= UPHILL_ASCEND_EXTRA_PENALTY - 1e-6,
      `自然泥土上爬代价 (${planDirt.totalCost}) 应高于人工阶梯 (${planStairs.totalCost}) 至少 UPHILL_ASCEND_EXTRA_PENALTY=${UPHILL_ASCEND_EXTRA_PENALTY}`,
    );
  }
});

await test('24. 常规寻路避让围栏/栅栏门（绕行、禁止翻越、禁止自拆围栏、脱困不误开门、进圈需显式放行、圈内自动走出）', async () => {
  const planner = new AStarPlanner();

  const buildPen = (setBlock, minX, maxX, minZ, maxZ, gatePos, gateFacing = 'north', gateOpen = false) => {
    for (let x = minX; x <= maxX; x += 1) {
      for (let z = minZ; z <= maxZ; z += 1) {
        const onEdge = x === minX || x === maxX || z === minZ || z === maxZ;
        if (!onEdge) continue;
        if (x === gatePos.x && z === gatePos.z) {
          setBlock(x, 65, z, 'oak_fence_gate', { facing: gateFacing, open: gateOpen });
        } else {
          setBlock(x, 65, z, 'oak_fence');
        }
      }
    }
  };

  // 24a. 穿过路径正中有牧场围栏（无论栅栏门关闭还是已打开）：默认绕行，绝不穿越栅栏门
  for (const gateOpen of [false, true]) {
    const { bot, setBlock } = createRealBlockWorldBot(new Vec3(0.5, 65, 0.5), {
      defaultFloorY: 64,
      defaultFloorName: 'grass_block',
    });
    buildPen(setBlock, 2, 6, -2, 2, { x: 2, z: 0 }, 'east', gateOpen);
    setBlock(6, 65, 0, 'oak_fence_gate', { facing: 'east', open: gateOpen });
    const detourPlan = planner.plan(
      bot,
      { x: 0.5, y: 65, z: 0.5 },
      { kind: 'exact', x: 8.5, y: 65, z: 0.5 },
      { allowDig: false, allowPlace: false, allowOpenDoors: true, timeoutMs: 1500 },
    );
    assert.equal(detourPlan.status, 'success', `gateOpen=${gateOpen} 应绕行围栏抵达对面: ${detourPlan.failureReason ?? ''}`);
    assert.equal(
      detourPlan.moves.some((m) => (m.to.x === 2 || m.to.x === 6) && m.to.z === 0 && m.to.y === 65),
      false,
      `gateOpen=${gateOpen} 常规寻路不得穿过栅栏门穿圈`,
    );
  }

  // 24b. 目标在闭合围栏圈内：默认返回 fence_gate_blocked；allowFenceGates=true 则开门进入
  {
    const { bot, setBlock } = createRealBlockWorldBot(new Vec3(0.5, 65, 0.5), {
      defaultFloorY: 64,
      defaultFloorName: 'grass_block',
    });
    buildPen(setBlock, 2, 6, -2, 2, { x: 2, z: 0 }, 'east', false);
    const blockedPlan = planner.plan(
      bot,
      { x: 0.5, y: 65, z: 0.5 },
      { kind: 'exact', x: 4.5, y: 65, z: 0.5 },
      { allowDig: false, allowPlace: false, allowOpenDoors: true, timeoutMs: 1500 },
    );
    assert.equal(blockedPlan.status, 'no_path');
    assert.equal(blockedPlan.failureReason, 'fence_gate_blocked', `应明确返回 fence_gate_blocked，实际=${blockedPlan.failureReason}`);

    const enterPlan = planner.plan(
      bot,
      { x: 0.5, y: 65, z: 0.5 },
      { kind: 'exact', x: 4.5, y: 65, z: 0.5 },
      { allowDig: false, allowPlace: false, allowOpenDoors: true, allowFenceGates: true, timeoutMs: 1500 },
    );
    assert.equal(enterPlan.status, 'success', `allowFenceGates=true 应允许开门进圈: ${enterPlan.failureReason ?? ''}`);
    assert.equal(
      enterPlan.moves.some((m) => m.blockOps.some((op) => op.kind === 'open_door' && op.pos.x === 2 && op.pos.z === 0)),
      true,
      'allowFenceGates=true 应生成开栅栏门步骤',
    );
  }

  // 24c. 即使 allowFenceGates=true，绕开无关围栏圈仍优于穿过双门（FENCE_GATE_TRANSIT_PENALTY）
  {
    assert.ok(FENCE_GATE_TRANSIT_PENALTY >= 15);
    const { bot, setBlock } = createRealBlockWorldBot(new Vec3(0.5, 65, 0.5), {
      defaultFloorY: 64,
      defaultFloorName: 'grass_block',
    });
    buildPen(setBlock, 2, 5, -1, 1, { x: 2, z: 0 }, 'east', true);
    setBlock(5, 65, 0, 'oak_fence_gate', { facing: 'east', open: true });
    const aroundPlan = planner.plan(
      bot,
      { x: 0.5, y: 65, z: 0.5 },
      { kind: 'exact', x: 7.5, y: 65, z: 0.5 },
      { allowDig: false, allowPlace: false, allowOpenDoors: true, allowFenceGates: true, timeoutMs: 1500 },
    );
    assert.equal(aroundPlan.status, 'success');
    assert.equal(
      aroundPlan.moves.some((m) => m.to.x === 2 && m.to.z === 0 && m.to.y === 65),
      false,
      'allowFenceGates=true 时仍应优先绕开无关牧场而非穿双门',
    );
  }

  // 24d. 角色出生在围栏圈内，默认 allowFenceGates=false 自动走出自身所在圈，但绝不进入旁边第二个圈
  {
    const { bot, setBlock } = createRealBlockWorldBot(new Vec3(4.5, 65, 0.5), {
      defaultFloorY: 64,
      defaultFloorName: 'grass_block',
    });
    buildPen(setBlock, 2, 6, -2, 2, { x: 2, z: 0 }, 'east', false);
    buildPen(setBlock, 8, 12, -2, 2, { x: 8, z: 0 }, 'east', false);

    const exitPlan = planner.plan(
      bot,
      { x: 4.5, y: 65, z: 0.5 },
      { kind: 'exact', x: 0.5, y: 65, z: 0.5 },
      { allowDig: false, allowPlace: false, allowOpenDoors: true, timeoutMs: 1500 },
    );
    assert.equal(exitPlan.status, 'success', `身处围栏圈内应自动允许开门走出: ${exitPlan.failureReason ?? ''}`);
    assert.equal(
      exitPlan.moves.some((m) => m.blockOps.some((op) => op.kind === 'open_door' && op.pos.x === 2 && op.pos.z === 0)),
      true,
    );

    const enterOtherPlan = planner.plan(
      bot,
      { x: 4.5, y: 65, z: 0.5 },
      { kind: 'exact', x: 10.5, y: 65, z: 0.5 },
      { allowDig: false, allowPlace: false, allowOpenDoors: true, timeoutMs: 1500 },
    );
    assert.equal(enterOtherPlan.status, 'no_path', '走出自身圈后仍不得擅自进入旁边第二个围栏圈');
    assert.equal(enterOtherPlan.failureReason, 'fence_gate_blocked');
  }

  // 24e. 禁止从邻近高 1 格坡面跑酷/斜切翻越 1.5 格高围栏或栅栏门
  {
    const { bot, setBlock } = createRealBlockWorldBot(new Vec3(0.5, 66, 0.5), {
      defaultFloorY: 64,
      defaultFloorName: 'grass_block',
    });
    setBlock(0, 65, 0, 'dirt');
    setBlock(1, 65, 0, 'oak_fence');
    setBlock(2, 65, 0, 'dirt');
    // 阻断绕行，验证无法 parkour 跨过 oak_fence
    for (let z = -3; z <= 3; z += 1) {
      if (z !== 0) setBlock(1, 65, z, 'oak_fence');
      setBlock(1, 66, z, 'air');
    }
    const noVault = planner.plan(
      bot,
      { x: 0.5, y: 66, z: 0.5 },
      { kind: 'exact', x: 2.5, y: 66, z: 0.5 },
      { allowDig: false, allowPlace: false, allowParkour: true, timeoutMs: 1000 },
    );
    assert.equal(
      noVault.moves.some((m) => m.kind === 'parkour' && m.from.x === 0 && m.to.x === 2 && m.from.z === 0 && m.to.z === 0),
      false,
      `不得从高 1 格处 parkour 翻越 1.5 格高围栏，实际 moves=${JSON.stringify(noVault.moves.map((m) => `${m.kind}:${m.from.x},${m.from.y},${m.from.z}->${m.to.x},${m.to.y},${m.to.z}`))}`,
    );

    // 对角翻越检验：侧翼角放 oak_fence，目标 (1,66,1) 为高 1 格泥土
    const { bot: dBot, setBlock: dSet } = createRealBlockWorldBot(new Vec3(0.5, 66, 0.5), {
      defaultFloorY: 64,
      defaultFloorName: 'grass_block',
    });
    dSet(0, 65, 0, 'dirt');
    dSet(1, 65, 1, 'dirt');
    dSet(1, 65, 0, 'oak_fence');
    dSet(0, 65, 1, 'oak_fence');
    const noDiag = planner.plan(
      dBot,
      { x: 0.5, y: 66, z: 0.5 },
      { kind: 'exact', x: 1.5, y: 66, z: 1.5 },
      { allowDig: false, allowPlace: false, allowParkour: false, timeoutMs: 1000 },
    );
    assert.equal(
      noDiag.moves.some((m) => m.kind === 'diagonal' && m.from.x === 0 && m.from.z === 0 && m.to.x === 1 && m.to.z === 1),
      false,
      `不得从对角侧翼翻越 oak_fence，实际 moves=${JSON.stringify(noDiag.moves.map((m) => `${m.kind}:${m.from.x},${m.from.y},${m.from.z}->${m.to.x},${m.to.y},${m.to.z}`))}`,
    );
  }

  // 24f. BuildingProtectionClassifier 在 pathing 模式下拒绝拆毁自放围栏
  {
    const { bot, setBlock } = createRealBlockWorldBot(new Vec3(0.5, 65, 0.5), {
      defaultFloorY: 64,
      defaultFloorName: 'grass_block',
    });
    setBlock(1, 65, 0, 'oak_fence');
    const classifier = new BuildingProtectionClassifier();
    const res = classifier.evaluate(
      bot,
      { x: 1, y: 65, z: 0 },
      { mode: 'pathing', isSelfPlaced: () => true },
    );
    assert.equal(res.allowed, false, 'pathing 模式即使自放围栏也必须禁拆');
    assert.equal(res.reason, 'artificial_building');
  }

  // 24g. ProgressiveUnstuck door_or_blacklist_retry 默认忽略栅栏门（不擅自推开）
  {
    const { bot, setBlock } = createRealBlockWorldBot(new Vec3(0.5, 65, 0.5), {
      defaultFloorY: 64,
      defaultFloorName: 'grass_block',
    });
    let activated = 0;
    bot.activateBlock = async () => { activated += 1; };
    setBlock(1, 65, 0, 'oak_fence_gate', { facing: 'east', open: false });
    const unstuck = new ProgressiveUnstuck({
      blacklist: new SpatialTargetBlacklist(),
    });
    const step = await unstuck.runTier(
      'door_or_blacklist_retry',
      bot,
      { checkAlive: () => ({ ok: true }), remainingMs: 1000 },
      { allowFenceGates: false },
    );
    assert.equal(activated, 0, 'ProgressiveUnstuck 默认不得推开栅栏门');
    assert.notEqual(step.action, 'opened_blocking_door');
  }
});

await test('25. Weighted A* (heuristicWeight=1.5) 在开阔多障碍场景显著压缩展开节点数', () => {
  const planner = new AStarPlanner();
  const { bot, setBlock } = createRealBlockWorldBot(new Vec3(0.5, 65, 0.5), {
    defaultFloorY: 64,
    defaultFloorName: 'stone',
  });
  // 横向隔墙迫使绕行，外侧留开阔空间
  for (let z = -3; z <= 3; z += 1) {
    setBlock(9, 65, z, 'stone_bricks');
    setBlock(9, 66, z, 'stone_bricks');
  }
  const goal = { kind: 'exact', x: 18.5, y: 65, z: 0.5 };
  const tightOptimal = planner.plan(bot, { x: 0.5, y: 65, z: 0.5 }, goal, {
    allowDig: false,
    allowPlace: false,
    maxIterations: 120,
    timeoutMs: 1200,
  });
  assert.ok(
    tightOptimal.status === 'partial' || tightOptimal.status === 'timeout',
    `严格 1.0 权重在 120 节点预算下应搜不穿，实际=${tightOptimal.status} (${tightOptimal.nodesVisited})`,
  );

  const weighted = planner.plan(bot, { x: 0.5, y: 65, z: 0.5 }, goal, {
    allowDig: false,
    allowPlace: false,
    heuristicWeight: 1.5,
    maxIterations: 120,
    timeoutMs: 1200,
  });
  assert.equal(weighted.status, 'success', `Weighted A* (1.5) 应在同等 120 节点预算内找到完整路径，实际=${weighted.status} (${weighted.nodesVisited})`);
  assert.ok(weighted.nodesVisited < tightOptimal.nodesVisited || tightOptimal.status !== 'success');
});

await test('26. 竹脚手架(scaffolding)规划不变量：高台下柱走 traverse+downward、悬挑平走无假上下、地面入柱无侧跳', () => {
  const planner = new AStarPlanner();
  const { bot, setBlock } = createRealBlockWorldBot(new Vec3(8.5, 70, 10.5), {
    defaultFloorY: 69,
    defaultFloorName: 'stone',
  });
  // 10 格竹脚手架柱 (10,70..79,10) + 邻接石台 (11,79,10)
  for (let y = 70; y <= 79; y += 1) {
    setBlock(10, y, 10, 'scaffolding', { waterlogged: false, distance: 0, bottom: false });
  }
  setBlock(11, 79, 10, 'stone');
  setBlock(11, 79, 11, 'stone');

  // 26a. 地面 (8,70,10) -> 高台 (11,80,10)：必须平步 traverse 进入底座 (10,70,10)，绝不斜跳 ascend(9,70,10 -> 10,71,10)
  const upPlan = planner.plan(
    bot,
    { x: 8.5, y: 70, z: 10.5 },
    { kind: 'exact', x: 11.5, y: 80, z: 10.5 },
    { allowDig: false, allowPlace: false, timeoutMs: 1500 },
  );
  assert.equal(upPlan.status, 'success', `地面爬竹脚手架上高台应成功: ${upPlan.failureReason ?? ''}`);
  assert.equal(
    upPlan.moves.some((m) => m.kind === 'ascend' && m.from.x === 9 && m.from.y === 70 && m.to.x === 10 && m.to.y === 71),
    false,
    `严禁向多格脚手架柱侧跳 ascend: ${JSON.stringify(upPlan.moves.map((m) => `${m.kind}@${m.from.x},${m.from.y},${m.from.z}->${m.to.x},${m.to.y},${m.to.z}`))}`,
  );
  assert.equal(
    upPlan.moves.some((m) => m.kind === 'traverse' && m.to.x === 10 && m.to.y === 70 && m.to.z === 10),
    true,
    '应先 traverse 步入底部脚手架格 (10,70,10)',
  );

  // 26b. 高台 (11,80,10) -> 地面 (8,70,10)：必须先 traverse 踏上脚手架顶面 (10,80,10)，再垂直 downward 下柱
  const downPlan = planner.plan(
    bot,
    { x: 11.5, y: 80, z: 10.5 },
    { kind: 'exact', x: 8.5, y: 70, z: 10.5 },
    { allowDig: false, allowPlace: false, timeoutMs: 1500 },
  );
  assert.equal(downPlan.status, 'success', `高台沿竹脚手架下回地面应成功: ${downPlan.failureReason ?? ''}`);
  assert.equal(
    downPlan.moves.some((m) => m.kind === 'descend' && m.from.x === 11 && m.from.y === 80 && m.to.x === 10 && m.to.y === 79),
    false,
    `竹脚手架顶面为可站立面，严禁生成 descend(11,80,10->10,79,10): ${JSON.stringify(downPlan.moves.map((m) => `${m.kind}@${m.from.x},${m.from.y},${m.from.z}->${m.to.x},${m.to.y},${m.to.z}`))}`,
  );
  assert.equal(downPlan.moves[0]?.kind, 'traverse');
  assert.deepEqual(downPlan.moves[0]?.to, { x: 10, y: 80, z: 10 });
  assert.equal(downPlan.moves[1]?.kind, 'downward');
  assert.deepEqual(downPlan.moves[1]?.to, { x: 10, y: 79, z: 10 });

  // 26c. 水平悬挑竹脚手架 (10,75,10) -> (11,75,10) -> (12,75,10)：全程使用 traverse，无假 descend->ascend
  const { bot: cantBot, setBlock: setC } = createRealBlockWorldBot(new Vec3(10.5, 76, 10.5), {
    defaultFloorY: 69,
    defaultFloorName: 'stone',
  });
  for (let y = 70; y <= 75; y += 1) {
    setC(10, y, 10, 'scaffolding', { waterlogged: false, distance: 0, bottom: false });
  }
  setC(11, 75, 10, 'scaffolding', { waterlogged: false, distance: 1, bottom: true });
  setC(12, 75, 10, 'scaffolding', { waterlogged: false, distance: 2, bottom: true });
  const cantPlan = planner.plan(
    cantBot,
    { x: 10.5, y: 76, z: 10.5 },
    { kind: 'exact', x: 12.5, y: 76, z: 10.5 },
    { allowDig: false, allowPlace: false, timeoutMs: 1000 },
  );
  assert.equal(cantPlan.status, 'success', `悬挑竹脚手架平走应成功: ${cantPlan.failureReason ?? ''}`);
  assert.deepEqual(
    cantPlan.moves.map((m) => `${m.kind}:${m.to.x},${m.to.y},${m.to.z}`),
    ['traverse:11,76,10', 'traverse:12,76,10'],
    '水平悬挑竹脚手架必须全程使用 traverse，禁止生成虚假的 descend->ascend 锯齿边',
  );
});

console.log('');
if (failed > 0) {
  console.error(`FAIL ${failed} / ${passed + failed}`);
  process.exit(1);
}
console.log(`PASS ${passed} / ${passed + failed}`);
