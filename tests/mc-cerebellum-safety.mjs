/**
 * Cerebellum v2 Layer 2 离线回归测试：
 *   - FootingGuard（水平 ±0.3 AABB 支撑、流体/深落判定、半砖/地毯支撑层、庇护所侧上方清场放行）
 *   - FiveNeighborSafety（正上流体/含水植物/气泡柱/waterlogged、四邻水源/岩浆/非瀑布流动水 vs 瀑布放行、
 *     四邻无支撑重力块、正上连续重力块柱 overhead_falling / precleared / extraBreakColumn）
 *   - ProtectedZoneRegistry（自动规范化 min/max、查询、撤销与清空）
 *   - BuildingProtectionClassifier & DigSafetyEvaluator（#selfPlacedBlocks 绝不锁死便桥、
 *     ice/frosted_ice 与 packed_ice/blue_ice 硬规、功能锚点与 6 邻接支撑保护、
 *     强加工建材 vs 二义块 6 邻域上下文消歧、ProtectedZone 拦截与撤销恢复、自定义适配器注入）
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIST_DIR = new URL('../dist/', import.meta.url);

async function importDist(relPath) {
  return import(new URL(relPath, DIST_DIR).href);
}

const {
  FootingGuard,
  FiveNeighborSafety,
  ProtectedZoneRegistry,
  BuildingProtectionClassifier,
  DigSafetyEvaluator,
  createFallbackBlockSemanticsAdapter,
} = await importDist('cerebellum/safety/index.js');
const { scanNaturalTreeCluster } = await importDist('cerebellum/safety/building-protection.js');
const { ProtectedZoneStore } = await importDist('runtime/protected-zone-store.js');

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

function makeVec3(x, y, z) {
  return {
    x,
    y,
    z,
    floored: () => makeVec3(Math.floor(x), Math.floor(y), Math.floor(z)),
    offset: (dx, dy, dz) => makeVec3(x + dx, y + dy, z + dz),
  };
}

const EMPTY_BB_NAMES = new Set([
  'air',
  'cave_air',
  'void_air',
  'water',
  'flowing_water',
  'lava',
  'flowing_lava',
  'bubble_column',
  'seagrass',
  'tall_seagrass',
  'kelp',
  'kelp_plant',
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'redstone_torch',
  'redstone_wall_torch',
  'short_grass',
  'tall_grass',
  'fern',
  'snow',
  'vine',
]);

const NON_DIGGABLE_NAMES = new Set([
  'air',
  'cave_air',
  'void_air',
  'water',
  'flowing_water',
  'lava',
  'flowing_lava',
  'bubble_column',
  'bedrock',
  'barrier',
]);

function makeBlock(name, pos, opts = {}) {
  const props = { ...(opts.props ?? {}) };
  const isEmpty = EMPTY_BB_NAMES.has(name);
  return {
    name,
    diggable: opts.diggable ?? !NON_DIGGABLE_NAMES.has(name),
    boundingBox: opts.boundingBox ?? (isEmpty ? 'empty' : 'block'),
    position: makeVec3(pos.x, pos.y, pos.z),
    getProperties: () => ({ ...props }),
    ...(opts.shapes !== undefined ? { shapes: opts.shapes } : {}),
    ...(opts.friction !== undefined ? { friction: opts.friction } : {}),
    ...(opts.hardness !== undefined ? { hardness: opts.hardness } : {}),
    ...(opts.waterlogged !== undefined ? { waterlogged: opts.waterlogged } : {}),
  };
}

function keyOf(x, y, z) {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
}

function makeMockBot(position, entries = []) {
  const blocks = new Map();
  for (const [pos, name, opts] of entries) {
    blocks.set(keyOf(pos.x, pos.y, pos.z), makeBlock(name, pos, opts));
  }
  return {
    entity: position ? { position: makeVec3(position.x, position.y, position.z) } : null,
    _blocks: blocks,
    setBlock(pos, name, opts = {}) {
      blocks.set(keyOf(pos.x, pos.y, pos.z), makeBlock(name, pos, opts));
    },
    deleteBlock(pos) {
      blocks.delete(keyOf(pos.x, pos.y, pos.z));
    },
    blockAt(pos) {
      return blocks.get(keyOf(pos.x, pos.y, pos.z)) ?? null;
    },
  };
}

function fillFlatFloor(bot, xMin, xMax, zMin, zMax, floorY = 63, floorName = 'stone', airTopY = 68) {
  for (let x = xMin; x <= xMax; x += 1) {
    for (let z = zMin; z <= zMax; z += 1) {
      bot.setBlock({ x, y: floorY - 1, z }, 'stone');
      bot.setBlock({ x, y: floorY, z }, floorName);
      for (let y = floorY + 1; y <= airTopY; y += 1) {
        bot.setBlock({ x, y, z }, 'air');
      }
    }
  }
}

// ----------------------------------------------------------------------------
// 1. FootingGuard 测试
// ----------------------------------------------------------------------------

await test('FootingGuard: 唯一实心支撑格拒挖，边沿 ±0.3 AABB 精确投影', () => {
  const guard = new FootingGuard();
  const bot = makeMockBot({ x: 0.5, y: 64, z: 0.5 });
  fillFlatFloor(bot, -3, 3, -3, 3, 63, 'stone');

  // 正脚下唯一支撑格 (0,63,0) -> 拒绝
  const sole = guard.checkFootingSupport(bot, { x: 0, y: 63, z: 0 }, bot.entity.position);
  assert.equal(sole.allowed, false);
  assert.equal(sole.reason, 'footing_support');

  // 实体中心移至 x=1.3 -> AABB [1.0..1.6]，恰好贴边不重叠格 0
  const boundaryPos = makeVec3(1.3, 64, 0.5);
  const edgeMiss = guard.checkFootingSupport(bot, { x: 0, y: 63, z: 0 }, boundaryPos);
  assert.equal(edgeMiss.allowed, true, 'x=1.3 时 AABB [1.0..1.6] 不应误判重叠格 0');

  // 实体移至 x=0.8 -> AABB [0.5..1.1] 跨越格 0 与格 1；若格 0 为空气，格 1 是唯一支撑，不可挖
  bot.setBlock({ x: 0, y: 63, z: 0 }, 'air');
  const straddlePos = makeVec3(0.8, 64, 0.5);
  const straddleSole = guard.checkFootingSupport(bot, { x: 1, y: 63, z: 0 }, straddlePos);
  assert.equal(straddleSole.allowed, false);
  assert.equal(straddleSole.reason, 'footing_support');

  // 脚上层 / 侧上方庇护所清场格必须放行
  const sideFeet = guard.checkFootingSupport(bot, { x: 1, y: 64, z: 0 }, { x: 0.5, y: 64, z: 0.5 });
  const sideHead = guard.checkFootingSupport(bot, { x: 0, y: 65, z: 1 }, { x: 0.5, y: 64, z: 0.5 });
  assert.equal(sideFeet.allowed, true);
  assert.equal(sideHead.allowed, true);
});

await test('FootingGuard: 多格支撑下仍拦截正下方流体、岩浆跌落与 >=3 格深落空气', () => {
  const guard = new FootingGuard();
  const selfPos = makeVec3(0.8, 64, 0.5); // 重叠 (0,63,0) 与 (1,63,0)
  const bot = makeMockBot(selfPos);
  fillFlatFloor(bot, -2, 3, -2, 2, 63, 'stone');

  // 1) (1,62,0) 为实心石头 -> 多格支撑且下方安全 -> 放行
  assert.equal(guard.checkFootingSupport(bot, { x: 1, y: 63, z: 0 }, selfPos).allowed, true);

  // 2) (1,62,0) 为水 / 岩浆 / waterlogged 半砖 -> 拒绝 footing_support
  for (const [blkName, props] of [
    ['water', {}],
    ['lava', {}],
    ['oak_slab', { waterlogged: true }],
  ]) {
    bot.setBlock({ x: 1, y: 62, z: 0 }, blkName, { props });
    const res = guard.checkFootingSupport(bot, { x: 1, y: 63, z: 0 }, selfPos);
    assert.equal(res.allowed, false, `下方为 ${blkName} 时必须拦截`);
    assert.equal(res.reason, 'footing_support');
  }

  // 3) 2 格空气 + 石头底 (<3) -> 放行；3 格空气深坑 (>=3) -> 拒绝
  bot.setBlock({ x: 1, y: 62, z: 0 }, 'air');
  bot.setBlock({ x: 1, y: 61, z: 0 }, 'air');
  bot.setBlock({ x: 1, y: 60, z: 0 }, 'stone');
  assert.equal(
    guard.checkFootingSupport(bot, { x: 1, y: 63, z: 0 }, selfPos).allowed,
    true,
    '仅 2 格空气阶梯下潜应允许',
  );

  bot.setBlock({ x: 1, y: 60, z: 0 }, 'air');
  bot.setBlock({ x: 1, y: 59, z: 0 }, 'stone');
  const deepDrop = guard.checkFootingSupport(bot, { x: 1, y: 63, z: 0 }, selfPos);
  assert.equal(deepDrop.allowed, false);
  assert.equal(deepDrop.reason, 'footing_support');

  // 4) 1 格空气 + 第 2 格岩浆 -> 拒绝
  bot.setBlock({ x: 1, y: 62, z: 0 }, 'air');
  bot.setBlock({ x: 1, y: 61, z: 0 }, 'lava');
  const lavaDrop = guard.checkFootingSupport(bot, { x: 1, y: 63, z: 0 }, selfPos);
  assert.equal(lavaDrop.allowed, false);
  assert.equal(lavaDrop.reason, 'footing_support');
});

await test('FootingGuard: 兼容半砖 (y=64.5) 与地毯 (y=64.0625) 支撑层解析', () => {
  const guard = new FootingGuard();
  const bot = makeMockBot({ x: 0.5, y: 64.5, z: 0.5 });
  fillFlatFloor(bot, -2, 2, -2, 2, 63, 'stone');
  bot.setBlock({ x: 0, y: 64, z: 0 }, 'oak_slab', { props: { type: 'bottom' } });

  const slabSupport = guard.checkFootingSupport(bot, { x: 0, y: 64, z: 0 }, { x: 0.5, y: 64.5, z: 0.5 });
  assert.equal(slabSupport.allowed, false);
  assert.equal(slabSupport.reason, 'footing_support');

  // 站在地毯 (64.0625) 上时，下方真实承重格为 y=63
  bot.setBlock({ x: 0, y: 64, z: 0 }, 'white_carpet', { shapes: [[0, 0, 0, 1, 0.0625, 1]] });
  bot.setBlock({ x: 1, y: 64, z: 0 }, 'white_carpet', { shapes: [[0, 0, 0, 1, 0.0625, 1]] });
  const underCarpet = guard.checkFootingSupport(
    bot,
    { x: 0, y: 63, z: 0 },
    { x: 0.5, y: 64.0625, z: 0.5 },
  );
  assert.equal(underCarpet.allowed, false);
  assert.equal(underCarpet.reason, 'footing_support');

  const sideCarpet = guard.checkFootingSupport(
    bot,
    { x: 1, y: 64, z: 0 },
    { x: 0.5, y: 64.0625, z: 0.5 },
  );
  assert.equal(sideCarpet.allowed, true);
});

// ----------------------------------------------------------------------------
// 2. FiveNeighborSafety 测试
// ----------------------------------------------------------------------------

await test('FiveNeighborSafety: 正上流体 (含水植物/气泡柱/waterlogged) 与四邻水源/岩浆/非瀑布流拦截', () => {
  const safety = new FiveNeighborSafety();
  const bot = makeMockBot({ x: -5, y: 64, z: 0 });
  fillFlatFloor(bot, -6, 6, -4, 4, 63, 'stone');
  bot.setBlock({ x: 0, y: 64, z: 0 }, 'stone');

  // 正上 (0,65,0) 覆盖全部流体与含水方块变体
  for (const [name, opts] of [
    ['water', {}],
    ['flowing_water', {}],
    ['lava', {}],
    ['flowing_lava', {}],
    ['bubble_column', {}],
    ['seagrass', {}],
    ['tall_seagrass', {}],
    ['kelp', {}],
    ['kelp_plant', {}],
    ['oak_stairs', { props: { waterlogged: true } }],
    ['oak_slab', { waterlogged: true }],
  ]) {
    bot.setBlock({ x: 0, y: 65, z: 0 }, name, opts);
    const res = safety.check(bot, { x: 0, y: 64, z: 0 });
    assert.equal(res.allowed, false, `正上为 ${name} 必须拒绝`);
    assert.equal(res.reason, 'adjacent_fluid');
  }

  bot.setBlock({ x: 0, y: 65, z: 0 }, 'air');

  // 四邻危险流体：水源、岩浆、水平流动水(level=3)、无属性 flowing_water 落在实心块上
  for (const [name, opts] of [
    ['water', { props: { level: 0 } }],
    ['water', {}],
    ['lava', {}],
    ['flowing_lava', {}],
    ['water', { props: { level: 3 } }],
    ['flowing_water', {}],
    ['bubble_column', {}],
    ['kelp', {}],
    ['cobblestone_wall', { props: { waterlogged: true } }],
  ]) {
    bot.setBlock({ x: 1, y: 64, z: 0 }, name, opts);
    const res = safety.check(bot, { x: 0, y: 64, z: 0 });
    assert.equal(res.allowed, false, `侧邻为 ${name} (${JSON.stringify(opts)}) 必须拒绝`);
    assert.equal(res.reason, 'adjacent_fluid');
  }
});

await test('FiveNeighborSafety: 四邻垂直瀑布流放行，落地溅射流仍拦截', () => {
  const safety = new FiveNeighborSafety();
  const bot = makeMockBot({ x: -5, y: 64, z: 0 });
  fillFlatFloor(bot, -6, 6, -4, 4, 63, 'stone');
  bot.setBlock({ x: 0, y: 64, z: 0 }, 'stone');

  // 1) level=8 下落瀑布且下方为 air/water -> 放行
  bot.setBlock({ x: 1, y: 65, z: 0 }, 'water', { props: { level: 8 } });
  bot.setBlock({ x: 1, y: 64, z: 0 }, 'water', { props: { level: 8 } });
  bot.setBlock({ x: 1, y: 63, z: 0 }, 'air');
  assert.equal(safety.check(bot, { x: 0, y: 64, z: 0 }).allowed, true, '垂直瀑布应放行');

  // 2) 无 level 属性但上下连贯的 flowing_water 瀑布柱 -> 放行
  bot.setBlock({ x: 1, y: 65, z: 0 }, 'flowing_water');
  bot.setBlock({ x: 1, y: 64, z: 0 }, 'flowing_water');
  bot.setBlock({ x: 1, y: 63, z: 0 }, 'flowing_water');
  assert.equal(safety.check(bot, { x: 0, y: 64, z: 0 }).allowed, true);

  // 3) 瀑布正下方是实心石头（会侧向溅开）-> 拒绝 adjacent_fluid
  bot.setBlock({ x: 1, y: 64, z: 0 }, 'water', { props: { level: 8 } });
  bot.setBlock({ x: 1, y: 63, z: 0 }, 'stone');
  const splash = safety.check(bot, { x: 0, y: 64, z: 0 });
  assert.equal(splash.allowed, false);
  assert.equal(splash.reason, 'adjacent_fluid');
});

await test('FiveNeighborSafety: 四邻无支撑重力块与正上重力块柱 (overhead_falling vs extraBreakColumn)', () => {
  const safety = new FiveNeighborSafety();
  const bot = makeMockBot({ x: -5, y: 64, z: 0 });
  fillFlatFloor(bot, -6, 6, -4, 4, 63, 'stone');
  bot.setBlock({ x: 0, y: 64, z: 0 }, 'stone');

  // 1) 四邻重力块下方有支撑 -> 放行；下方是 air / water -> adjacent_falling
  bot.setBlock({ x: 1, y: 64, z: 0 }, 'sand');
  assert.equal(safety.check(bot, { x: 0, y: 64, z: 0 }).allowed, true);

  bot.setBlock({ x: 1, y: 63, z: 0 }, 'air');
  const adjFall = safety.check(bot, { x: 0, y: 64, z: 0 });
  assert.equal(adjFall.allowed, false);
  assert.equal(adjFall.reason, 'adjacent_falling');
  bot.setBlock({ x: 1, y: 63, z: 0 }, 'stone');
  bot.setBlock({ x: 1, y: 64, z: 0 }, 'air');

  // 2) 正上连续重力块柱 sand -> gravel -> air
  bot.setBlock({ x: 0, y: 65, z: 0 }, 'sand');
  bot.setBlock({ x: 0, y: 66, z: 0 }, 'gravel');
  bot.setBlock({ x: 0, y: 67, z: 0 }, 'air');

  // 未预清理默认拒绝 overhead_falling，且 inspect 返回 extraBreakColumn
  const inspected = safety.inspect(bot, { x: 0, y: 64, z: 0 });
  assert.equal(inspected.decision.allowed, false);
  assert.equal(inspected.decision.reason, 'overhead_falling');
  assert.deepEqual(inspected.extraBreakColumn, [
    { x: 0, y: 65, z: 0 },
    { x: 0, y: 66, z: 0 },
  ]);

  // 已预清理 -> 放行
  const precleared = safety.check(bot, { x: 0, y: 64, z: 0 }, {
    preclearedPositions: [
      { x: 0, y: 65, z: 0 },
      { x: 0, y: 66, z: 0 },
    ],
  });
  assert.equal(precleared.allowed, true);

  // 允许累加柱体代价（pathing） -> 放行并返回 extraBreakColumn 与惩罚倍率
  const pathAllowed = safety.check(bot, { x: 0, y: 64, z: 0 }, { allowOverheadColumn: true });
  assert.equal(pathAllowed.allowed, true);
  assert.ok(pathAllowed.penaltyMultiplier > 1);
  assert.deepEqual(pathAllowed.extraBreakColumn, [
    { x: 0, y: 65, z: 0 },
    { x: 0, y: 66, z: 0 },
  ]);

  // 柱顶压着水 -> 即使 allowOverheadColumn=true 也必须拦截 adjacent_fluid
  bot.setBlock({ x: 0, y: 67, z: 0 }, 'water');
  const fluidTop = safety.check(bot, { x: 0, y: 64, z: 0 }, { allowOverheadColumn: true });
  assert.equal(fluidTop.allowed, false);
  assert.equal(fluidTop.reason, 'adjacent_fluid');

  // 正上方铁砧 -> 始终拦截 overhead_falling
  bot.setBlock({ x: 0, y: 65, z: 0 }, 'anvil');
  bot.setBlock({ x: 0, y: 66, z: 0 }, 'air');
  bot.setBlock({ x: 0, y: 67, z: 0 }, 'air');
  const anvilBlocked = safety.check(bot, { x: 0, y: 64, z: 0 }, { allowOverheadColumn: true });
  assert.equal(anvilBlocked.allowed, false);
  assert.equal(anvilBlocked.reason, 'overhead_falling');
});

// ----------------------------------------------------------------------------
// 3. ProtectedZoneRegistry 测试
// ----------------------------------------------------------------------------

await test('ProtectedZoneRegistry: 规范化 min/max、查询、撤销与清空', () => {
  let nowMs = 1000;
  const reg = new ProtectedZoneRegistry({ now: () => nowMs });

  const z1 = reg.registerZone({
    id: 'shelter-1',
    kind: 'shelter',
    label: '黄昏木屋',
    min: { x: 10.9, y: 68.2, z: 5.7 },
    max: { x: 4.1, y: 64.9, z: -2.2 },
  });
  assert.deepEqual(z1.min, { x: 4, y: 64, z: -3 });
  assert.deepEqual(z1.max, { x: 10, y: 68, z: 5 });
  assert.equal(z1.createdAtMs, 1000);
  assert.equal(z1.label, '黄昏木屋');

  assert.equal(reg.isProtected({ x: 4, y: 64, z: -3 }), true);
  assert.equal(reg.isProtected({ x: 10, y: 68, z: 5 }), true);
  assert.equal(reg.isProtected({ x: 3, y: 64, z: 0 }), false);
  assert.equal(reg.findZoneContaining({ x: 7, y: 66, z: 1 })?.id, 'shelter-1');
  assert.equal(reg.listZones().length, 1);

  assert.equal(reg.removeZone('shelter-1'), true);
  assert.equal(reg.removeZone('shelter-1'), false);
  assert.equal(reg.isProtected({ x: 7, y: 66, z: 1 }), false);

  nowMs = 2000;
  reg.registerZone({
    id: 'base-a',
    kind: 'player_base',
    min: { x: -5, y: 60, z: -5 },
    max: { x: 5, y: 70, z: 5 },
  });
  assert.equal(reg.isProtected({ x: 0, y: 64, z: 0 }), true);
  reg.clear();
  assert.equal(reg.listZones().length, 0);
  assert.equal(reg.isProtected({ x: 0, y: 64, z: 0 }), false);

  assert.throws(() =>
    reg.registerZone({
      id: '   ',
      kind: 'custom_build',
      min: { x: 0, y: 0, z: 0 },
      max: { x: 1, y: 1, z: 1 },
    }),
  );
});

// ----------------------------------------------------------------------------
// 4. BuildingProtectionClassifier & DigSafetyEvaluator 测试
// ----------------------------------------------------------------------------

await test('BuildingProtection: #selfPlacedBlocks 绝不锁死随手垫块/便桥', () => {
  const evaluator = new DigSafetyEvaluator();
  const bot = makeMockBot({ x: -3, y: 64, z: 0 });
  fillFlatFloor(bot, -5, 5, -3, 3, 63, 'grass_block');

  // 即使邻接橡木木板或自身记账为 selfPlaced，也不得锁死自拆
  bot.setBlock({ x: 0, y: 64, z: 0 }, 'cobblestone');
  bot.setBlock({ x: 1, y: 64, z: 0 }, 'oak_planks');

  const selfLedger = new Set(['0,64,0', '2,64,0']);
  const isSelfPlaced = (p) => selfLedger.has(keyOf(p.x, p.y, p.z));

  const digSelfCobble = evaluator.checkCanDig(bot, { x: 0, y: 64, z: 0 }, {
    mode: 'pathing',
    selfPosition: bot.entity.position,
    isSelfPlaced,
  });
  assert.equal(digSelfCobble.allowed, true, 'selfPlaced 垫脚块不得被锁死');

  // 自放的临时火把也不应把邻接天然石头永久锁死
  bot.setBlock({ x: 2, y: 64, z: 0 }, 'torch');
  bot.setBlock({ x: 2, y: 64, z: 1 }, 'stone');
  const digStoneBesideSelfTorch = evaluator.checkCanDig(bot, { x: 2, y: 64, z: 1 }, {
    mode: 'pathing',
    selfPosition: bot.entity.position,
    isSelfPlaced,
  });
  assert.equal(digStoneBesideSelfTorch.allowed, true);
});

await test('BuildingProtection: 冰策略硬规 (ice/frosted_ice vs packed_ice/blue_ice)', () => {
  const zones = new ProtectedZoneRegistry();
  const evaluator = new DigSafetyEvaluator({ zones });
  const bot = makeMockBot({ x: -4, y: 64, z: 0 });
  fillFlatFloor(bot, -5, 5, -5, 5, 63, 'stone');

  assert.equal(evaluator.buildingClassifier.isArtificialMaterial('ice'), false);
  assert.equal(evaluator.buildingClassifier.isArtificialMaterial('frosted_ice'), false);
  assert.equal(evaluator.buildingClassifier.isArtificialMaterial('packed_ice'), false);
  assert.equal(evaluator.buildingClassifier.isArtificialMaterial('blue_ice'), false);

  // 保护区外的 ice / frosted_ice 即使紧邻火把/木板等非天然建筑块，也不纳入建筑保护
  bot.setBlock({ x: 0, y: 64, z: 0 }, 'ice');
  bot.setBlock({ x: 1, y: 64, z: 0 }, 'torch');
  bot.setBlock({ x: 0, y: 64, z: 1 }, 'frosted_ice');
  bot.setBlock({ x: 0, y: 64, z: 2 }, 'oak_planks');

  // 1) 常规 pathing (!allowFragileIceBreak) -> fragile_ice_path
  const icePath = evaluator.checkCanDig(bot, { x: 0, y: 64, z: 0 }, {
    mode: 'pathing',
    selfPosition: bot.entity.position,
  });
  assert.equal(icePath.allowed, false);
  assert.equal(icePath.reason, 'fragile_ice_path');

  const frostedPath = evaluator.checkCanDig(bot, { x: 0, y: 64, z: 1 }, {
    mode: 'pathing',
    selfPosition: bot.entity.position,
  });
  assert.equal(frostedPath.allowed, false);
  assert.equal(frostedPath.reason, 'fragile_ice_path');

  // 2) pathing + allowFragileIceBreak=true -> 放行
  assert.equal(
    evaluator.checkCanDig(bot, { x: 0, y: 64, z: 0 }, {
      mode: 'pathing',
      selfPosition: bot.entity.position,
      allowFragileIceBreak: true,
    }).allowed,
    true,
  );

  // 3) explicit_dig (非脚下支撑) -> 直接放行
  assert.equal(
    evaluator.checkCanDig(bot, { x: 0, y: 64, z: 0 }, {
      mode: 'explicit_dig',
      selfPosition: bot.entity.position,
    }).allowed,
    true,
  );

  // 4) explicit_dig 脚下唯一冰块 -> 仍受 FootingGuard 保护
  bot.setBlock({ x: -4, y: 63, z: 0 }, 'ice');
  const standOnIce = evaluator.checkCanDig(bot, { x: -4, y: 63, z: 0 }, {
    mode: 'explicit_dig',
    selfPosition: { x: -3.5, y: 64, z: 0.5 },
  });
  assert.equal(standOnIce.allowed, false);
  assert.equal(standOnIce.reason, 'footing_support');

  // 5) water_ice_escape 破冰顶盖（即使四邻冰面存在开放湖水）-> 直接放行
  zones.clear();
  bot.setBlock({ x: 3, y: 63, z: 3 }, 'water');
  bot.setBlock({ x: 3, y: 64, z: 3 }, 'ice');
  bot.setBlock({ x: 4, y: 64, z: 3 }, 'water'); // 邻接湖面水洞
  bot.setBlock({ x: 3, y: 65, z: 3 }, 'air');
  const escapeIce = evaluator.checkCanDig(bot, { x: 3, y: 64, z: 3 }, {
    mode: 'water_ice_escape',
    selfPosition: { x: 3.5, y: 62.5, z: 3.5 },
  });
  assert.equal(escapeIce.allowed, true, 'water_ice_escape 破冰顶盖即使邻水也必须放行');

  // 6) packed_ice / blue_ice：自然状态放行，在 ProtectedZone 内或紧邻功能锚点时受保护
  bot.setBlock({ x: -2, y: 64, z: -2 }, 'packed_ice');
  bot.setBlock({ x: -2, y: 64, z: -3 }, 'blue_ice');
  assert.equal(
    evaluator.checkCanDig(bot, { x: -2, y: 64, z: -2 }, { mode: 'pathing' }).allowed,
    true,
  );
  assert.equal(
    evaluator.checkCanDig(bot, { x: -2, y: 64, z: -3 }, { mode: 'pathing' }).allowed,
    true,
  );

  // 普通 torch 不再作为 functional_anchor 锁死冰块；lantern 仍属功能锚点 -> functional_anchor
  bot.setBlock({ x: -2, y: 65, z: -2 }, 'torch');
  const packedNearTorch = evaluator.checkCanDig(bot, { x: -2, y: 64, z: -2 }, { mode: 'pathing' });
  assert.equal(packedNearTorch.allowed, true);

  bot.setBlock({ x: -2, y: 65, z: -2 }, 'lantern');
  const packedNearLantern = evaluator.checkCanDig(bot, { x: -2, y: 64, z: -2 }, { mode: 'pathing' });
  assert.equal(packedNearLantern.allowed, false);
  assert.equal(packedNearLantern.reason, 'functional_anchor');
  bot.setBlock({ x: -2, y: 65, z: -2 }, 'air');

  // 放入 ProtectedZone -> protected_zone
  zones.registerZone({
    id: 'ice-highway',
    kind: 'custom_build',
    min: { x: -3, y: 64, z: -4 },
    max: { x: -1, y: 65, z: -1 },
  });
  const blueInZone = evaluator.checkCanDig(bot, { x: -2, y: 64, z: -3 }, { mode: 'pathing' });
  assert.equal(blueInZone.allowed, false);
  assert.equal(blueInZone.reason, 'protected_zone');
});

await test('BuildingProtection: 功能锚点与 6 邻接支撑块、强加工建材与二义建材上下文消歧', () => {
  const zones = new ProtectedZoneRegistry();
  const evaluator = new DigSafetyEvaluator({ zones });
  const clf = evaluator.buildingClassifier;
  const bot = makeMockBot({ x: -10, y: 64, z: 0 });
  fillFlatFloor(bot, -12, 12, -12, 12, 63, 'grass_block');

  // 二义块不得进 isArtificialMaterial
  for (const amb of ['cobblestone', 'cobbled_deepslate', 'mossy_cobblestone', 'blackstone', 'packed_mud', 'oak_log', 'spruce_wood']) {
    assert.equal(clf.isArtificialMaterial(amb), false, `${amb} 不应默认视为强加工建材`);
  }
  // 强加工建材命中
  for (const strong of ['oak_planks', 'stone_bricks', 'bricks', 'polished_blackstone_bricks', 'cobblestone_stairs', 'glass', 'white_wool', 'copper_block']) {
    assert.equal(clf.isArtificialMaterial(strong), true, `${strong} 应为强加工建材`);
  }
  assert.equal(clf.isArtificialMaterial('terracotta'), false, '自然陶瓦不得误杀');

  // 1) 孤立圆石垫脚块 / 圆石便桥 / 深板岩圆石便桥 -> 放行
  bot.setBlock({ x: 0, y: 64, z: 0 }, 'cobblestone');
  assert.equal(evaluator.checkCanDig(bot, { x: 0, y: 64, z: 0 }, { mode: 'pathing' }).allowed, true);

  bot.setBlock({ x: 1, y: 63, z: 0 }, 'water');
  bot.setBlock({ x: 2, y: 63, z: 0 }, 'water');
  bot.setBlock({ x: 1, y: 64, z: 0 }, 'cobblestone');
  bot.setBlock({ x: 2, y: 64, z: 0 }, 'cobbled_deepslate');
  assert.equal(evaluator.checkCanDig(bot, { x: 1, y: 64, z: 0 }, { mode: 'pathing' }).allowed, true);
  assert.equal(evaluator.checkCanDig(bot, { x: 2, y: 64, z: 0 }, { mode: 'pathing' }).allowed, true);

  // 2) 自然树干（oak_log + oak_leaves + grass_block）-> 放行
  bot.setBlock({ x: 5, y: 64, z: 0 }, 'oak_log');
  bot.setBlock({ x: 5, y: 65, z: 0 }, 'oak_log');
  bot.setBlock({ x: 5, y: 66, z: 0 }, 'oak_leaves');
  assert.equal(evaluator.checkCanDig(bot, { x: 5, y: 64, z: 0 }, { mode: 'pathing' }).allowed, true);

  // 3) 圆石/原木紧邻强加工建材（oak_planks / stone_bricks）-> artificial_building
  bot.setBlock({ x: 6, y: 64, z: 0 }, 'oak_planks');
  const logByPlanks = evaluator.checkCanDig(bot, { x: 5, y: 64, z: 0 }, { mode: 'pathing' });
  assert.equal(logByPlanks.allowed, false);
  assert.equal(logByPlanks.reason, 'artificial_building');

  bot.setBlock({ x: 8, y: 64, z: 0 }, 'cobblestone');
  bot.setBlock({ x: 9, y: 64, z: 0 }, 'stone_bricks');
  const cobbleByBricks = evaluator.checkCanDig(bot, { x: 8, y: 64, z: 0 }, { mode: 'pathing' });
  assert.equal(cobbleByBricks.allowed, false);
  assert.equal(cobbleByBricks.reason, 'artificial_building');

  // 4) 功能锚点自身与 6 邻接支撑/墙体块 -> functional_anchor（普通火把放行，红石火把/灯笼仍保护）
  for (const anchorName of ['chest', 'furnace', 'oak_door', 'white_bed', 'redstone_torch', 'redstone_wall_torch', 'lantern', 'campfire', 'sea_lantern', 'glowstone', 'bookshelf', 'ladder', 'scaffolding']) {
    bot.setBlock({ x: -5, y: 64, z: 5 }, anchorName);
    const selfAnchor = evaluator.checkCanDig(bot, { x: -5, y: 64, z: 5 }, { mode: 'explicit_dig' });
    assert.equal(selfAnchor.allowed, false, `锚点 ${anchorName} 本身必须拦截`);
    assert.equal(selfAnchor.reason, 'functional_anchor');

    // 支撑该锚点的下方/侧面天然石头墙体必须同样被 functional_anchor 保护
    bot.setBlock({ x: -5, y: 63, z: 5 }, 'stone');
    const supportBlock = evaluator.checkCanDig(bot, { x: -5, y: 63, z: 5 }, { mode: 'pathing' });
    assert.equal(supportBlock.allowed, false, `锚点 ${anchorName} 邻接支撑块必须拦截`);
    assert.equal(supportBlock.reason, 'functional_anchor');
  }

  for (const ordinaryTorch of ['torch', 'wall_torch', 'soul_torch', 'soul_wall_torch']) {
    assert.equal(clf.isFunctionalAnchor(ordinaryTorch), false, `普通火把 ${ordinaryTorch} 不应属于功能锚点`);
    bot.setBlock({ x: -5, y: 64, z: 5 }, ordinaryTorch);
    bot.setBlock({ x: -5, y: 63, z: 5 }, 'stone');
    assert.equal(
      evaluator.checkCanDig(bot, { x: -5, y: 64, z: 5 }, { mode: 'explicit_dig' }).allowed,
      true,
      `保护区外普通火把 ${ordinaryTorch} 应允许 explicit_dig`,
    );
    assert.equal(
      evaluator.checkCanDig(bot, { x: -5, y: 64, z: 5 }, { mode: 'pathing' }).allowed,
      true,
      `保护区外普通火把 ${ordinaryTorch} 应允许 pathing`,
    );
    assert.equal(
      evaluator.checkCanDig(bot, { x: -5, y: 63, z: 5 }, { mode: 'pathing' }).allowed,
      true,
      `普通火把 ${ordinaryTorch} 下方支撑石头应放行`,
    );
  }
  zones.registerZone({
    id: 'torch-protected-home',
    kind: 'player_base',
    min: { x: -6, y: 63, z: 4 },
    max: { x: -4, y: 65, z: 6 },
  });
  bot.setBlock({ x: -5, y: 64, z: 5 }, 'torch');
  const torchInZone = evaluator.checkCanDig(bot, { x: -5, y: 64, z: 5 }, { mode: 'explicit_dig' });
  assert.equal(torchInZone.allowed, false);
  assert.equal(torchInZone.reason, 'protected_zone');
  zones.removeZone('torch-protected-home');

  // 锚点旁的可清理草/薄雪在 shelter_clear 下不应误封
  bot.setBlock({ x: -5, y: 64, z: 5 }, 'lantern');
  bot.setBlock({ x: -4, y: 64, z: 5 }, 'short_grass');
  assert.equal(
    evaluator.checkCanDig(bot, { x: -4, y: 64, z: 5 }, { mode: 'shelter_clear' }).allowed,
    true,
  );
});

await test('DigSafetyEvaluator: world_unloaded、unbreakable 与 pathing extraBreakColumn 联动保护区', () => {
  const zones = new ProtectedZoneRegistry();
  const evaluator = new DigSafetyEvaluator({ zones });
  const bot = makeMockBot({ x: -4, y: 64, z: 0 });
  fillFlatFloor(bot, -5, 5, -5, 5, 63, 'stone');

  // 未加载坐标 -> world_unloaded
  const unloaded = evaluator.checkCanDig(bot, { x: 99, y: 64, z: 99 }, { mode: 'pathing' });
  assert.equal(unloaded.allowed, false);
  assert.equal(unloaded.reason, 'world_unloaded');

  // 基岩 / 液体直接作为目标 -> unbreakable
  bot.setBlock({ x: 0, y: 64, z: 0 }, 'bedrock');
  const bedrock = evaluator.checkCanDig(bot, { x: 0, y: 64, z: 0 }, { mode: 'explicit_dig' });
  assert.equal(bedrock.allowed, false);
  assert.equal(bedrock.reason, 'unbreakable');

  bot.setBlock({ x: 0, y: 64, z: 0 }, 'water');
  const waterTarget = evaluator.checkCanDig(bot, { x: 0, y: 64, z: 0 }, { mode: 'explicit_dig' });
  assert.equal(waterTarget.allowed, false);
  assert.equal(waterTarget.reason, 'unbreakable');
  bot.setBlock({ x: 0, y: 64, z: 0 }, 'air');

  // 自定义不可挖方块标记 -> unbreakable
  bot.setBlock({ x: 0, y: 64, z: 0 }, 'custom_obsidian', { diggable: false });
  const customUnbreakable = evaluator.checkCanDig(bot, { x: 0, y: 64, z: 0 }, { mode: 'explicit_dig' });
  assert.equal(customUnbreakable.allowed, false);
  assert.equal(customUnbreakable.reason, 'unbreakable');
  bot.setBlock({ x: 0, y: 64, z: 0 }, 'air');

  // pathing 挖掘下方石头会引落上方 sand 柱：若 sand 柱干净 -> 放行并返 extraBreakColumn
  bot.setBlock({ x: 1, y: 64, z: 0 }, 'stone');
  bot.setBlock({ x: 1, y: 65, z: 0 }, 'sand');
  bot.setBlock({ x: 1, y: 66, z: 0 }, 'sand');
  bot.setBlock({ x: 1, y: 67, z: 0 }, 'air');
  const pathCol = evaluator.checkCanDig(bot, { x: 1, y: 64, z: 0 }, { mode: 'pathing' });
  assert.equal(pathCol.allowed, true);
  assert.deepEqual(pathCol.extraBreakColumn, [
    { x: 1, y: 65, z: 0 },
    { x: 1, y: 66, z: 0 },
  ]);

  // explicit_dig 对纯沙柱/邻水方块不再硬拦（解除玩法保姆限制）
  const explicitCol = evaluator.checkCanDig(bot, { x: 1, y: 64, z: 0 }, { mode: 'explicit_dig' });
  assert.equal(explicitCol.allowed, true, 'explicit_dig 挖普通沙柱下石头不应再被 overhead_falling 拦死');

  // 普通火把顶在沙柱上不再锁死 explicit_dig；但若上方重力块柱顶着非自放 lantern -> explicit_dig 与 pathing 仍被 functional_anchor 拦住
  bot.setBlock({ x: 1, y: 67, z: 0 }, 'torch');
  const explicitOrdinaryTorchOnSand = evaluator.checkCanDig(bot, { x: 1, y: 64, z: 0 }, { mode: 'explicit_dig' });
  assert.equal(explicitOrdinaryTorchOnSand.allowed, true);
  bot.setBlock({ x: 1, y: 67, z: 0 }, 'lantern');
  const explicitLanternOnSand = evaluator.checkCanDig(bot, { x: 1, y: 64, z: 0 }, { mode: 'explicit_dig' });
  assert.equal(explicitLanternOnSand.allowed, false);
  assert.equal(explicitLanternOnSand.reason, 'functional_anchor');
  bot.setBlock({ x: 1, y: 67, z: 0 }, 'air');

  // 若 pathing 放行了上方重力块柱，且上方沙顶着灯笼 -> pathing 也必须被 functional_anchor 拦住
  bot.setBlock({ x: 1, y: 67, z: 0 }, 'lantern');
  const lanternOnSand = evaluator.checkCanDig(bot, { x: 1, y: 64, z: 0 }, { mode: 'pathing' });
  assert.equal(lanternOnSand.allowed, false);
  assert.equal(lanternOnSand.reason, 'functional_anchor');
  bot.setBlock({ x: 1, y: 67, z: 0 }, 'air');

  // 若上方重力块落入 ProtectedZone -> protected_zone，撤销区后恢复
  zones.registerZone({
    id: 'sand-art',
    kind: 'custom_build',
    min: { x: 1, y: 66, z: 0 },
    max: { x: 1, y: 66, z: 0 },
  });
  const zoneSand = evaluator.checkCanDig(bot, { x: 1, y: 64, z: 0 }, { mode: 'pathing' });
  assert.equal(zoneSand.allowed, false);
  assert.equal(zoneSand.reason, 'protected_zone');

  zones.removeZone('sand-art');
  assert.equal(evaluator.checkCanDig(bot, { x: 1, y: 64, z: 0 }, { mode: 'pathing' }).allowed, true);
});

await test('支持外部 BlockSemanticsAdapterLike 注入覆盖默认语义', () => {
  const baseAdapter = createFallbackBlockSemanticsAdapter();
  let customClassifyCalls = 0;
  const customAdapter = {
    classify(block, pos) {
      customClassifyCalls += 1;
      return baseAdapter.classify(block, pos);
    },
    isLoaded: (bot, pos) => baseAdapter.isLoaded(bot, pos),
    readAt(bot, pos) {
      const blk = bot.blockAt(pos);
      return { block: blk, semantics: this.classify(blk, pos) };
    },
  };

  const evaluator = new DigSafetyEvaluator({ adapter: customAdapter });
  const bot = makeMockBot({ x: -2, y: 64, z: 0 });
  fillFlatFloor(bot, -3, 3, -3, 3, 63, 'stone');
  bot.setBlock({ x: 0, y: 64, z: 0 }, 'dirt');

  const res = evaluator.checkCanDig(bot, { x: 0, y: 64, z: 0 }, {
    mode: 'pathing',
    selfPosition: bot.entity.position,
  });
  assert.equal(res.allowed, true);
  assert.ok(customClassifyCalls > 0, '注入的 BlockSemanticsAdapterLike 应被调用');
});

await test('Batch3 回归：fragile_ice 物理支撑锚点、pathing 禁拆自放功能锚点与 reinforced_deepslate/light 不可挖', () => {
  const evaluator = new DigSafetyEvaluator();
  const adapter = createFallbackBlockSemanticsAdapter();
  const bot = makeMockBot({ x: -5, y: 64, z: -5 });
  fillFlatFloor(bot, -8, 8, -8, 8, 63, 'stone');

  // 1) reinforced_deepslate / light 即便底层 mock 误标 diggable=true 也必须视为不可破坏
  bot.setBlock({ x: 0, y: 64, z: 0 }, 'reinforced_deepslate', { diggable: true });
  bot.setBlock({ x: 1, y: 64, z: 0 }, 'light', { boundingBox: 'empty', diggable: true });
  assert.equal(adapter.classify(bot.blockAt({ x: 0, y: 64, z: 0 }), { x: 0, y: 64, z: 0 }).diggable, false);
  assert.equal(adapter.classify(bot.blockAt({ x: 1, y: 64, z: 0 }), { x: 1, y: 64, z: 0 }).diggable, false);
  const decReinforced = evaluator.checkCanDig(bot, { x: 0, y: 64, z: 0 }, {
    mode: 'explicit_dig',
    selfPosition: bot.entity.position,
  });
  assert.equal(decReinforced.allowed, false);
  assert.equal(decReinforced.reason, 'unbreakable');

  // 2) fragile_ice 仅当正上方功能锚点 (lantern) 或侧壁附着 redstone_wall_torch/ladder 时保护物理支撑；普通 torch / wall_torch 不再锁冰
  bot.setBlock({ x: 3, y: 64, z: 0 }, 'ice');
  bot.setBlock({ x: 3, y: 65, z: 0 }, 'torch');
  const iceTopOrdinaryTorch = evaluator.checkCanDig(bot, { x: 3, y: 64, z: 0 }, {
    mode: 'explicit_dig',
    selfPosition: bot.entity.position,
  });
  assert.equal(iceTopOrdinaryTorch.allowed, true);
  bot.setBlock({ x: 3, y: 65, z: 0 }, 'lantern');
  const iceTopLantern = evaluator.checkCanDig(bot, { x: 3, y: 64, z: 0 }, {
    mode: 'explicit_dig',
    selfPosition: bot.entity.position,
  });
  assert.equal(iceTopLantern.allowed, false);
  assert.equal(iceTopLantern.reason, 'functional_anchor');

  bot.setBlock({ x: 5, y: 64, z: 0 }, 'ice');
  bot.setBlock({ x: 6, y: 64, z: 0 }, 'wall_torch', { props: { facing: 'east' } });
  const iceOrdinaryWallTorch = evaluator.checkCanDig(bot, { x: 5, y: 64, z: 0 }, {
    mode: 'water_ice_escape',
    selfPosition: bot.entity.position,
    allowFragileIceBreak: true,
  });
  assert.equal(iceOrdinaryWallTorch.allowed, true);
  bot.setBlock({ x: 6, y: 64, z: 0 }, 'redstone_wall_torch', { props: { facing: 'east' } });
  const iceWallRedstoneTorch = evaluator.checkCanDig(bot, { x: 5, y: 64, z: 0 }, {
    mode: 'water_ice_escape',
    selfPosition: bot.entity.position,
    allowFragileIceBreak: true,
  });
  assert.equal(iceWallRedstoneTorch.allowed, false);
  assert.equal(iceWallRedstoneTorch.reason, 'functional_anchor');

  // 3) pathing 模式严禁以 isSelfPlaced=true 破坏功能锚点；explicit_dig 仍允许回收自放工作台
  bot.setBlock({ x: -2, y: 64, z: 2 }, 'crafting_table');
  const pathTable = evaluator.checkCanDig(bot, { x: -2, y: 64, z: 2 }, {
    mode: 'pathing',
    selfPosition: bot.entity.position,
    isSelfPlaced: () => true,
  });
  assert.equal(pathTable.allowed, false);
  assert.equal(pathTable.reason, 'functional_anchor');

  const explicitTable = evaluator.checkCanDig(bot, { x: -2, y: 64, z: 2 }, {
    mode: 'explicit_dig',
    selfPosition: bot.entity.position,
    isSelfPlaced: () => true,
  });
  assert.equal(explicitTable.allowed, true);

  // 4) 保护区内的 fragile_ice（即便是显式/破冰模式）必须硬拒绝为 protected_zone
  const zoneForIce = new ProtectedZoneRegistry();
  zoneForIce.registerZone({
    id: 'frozen-shrine',
    kind: 'shelter',
    min: { x: 10, y: 63, z: 0 },
    max: { x: 12, y: 65, z: 2 },
  });
  const zonedEval = new DigSafetyEvaluator({ zones: zoneForIce });
  bot.setBlock({ x: 11, y: 64, z: 1 }, 'ice');
  const iceInZone = zonedEval.checkCanDig(bot, { x: 11, y: 64, z: 1 }, {
    mode: 'water_ice_escape',
    allowFragileIceBreak: true,
    selfPosition: { x: 11.5, y: 62, z: 1.5 },
  });
  assert.equal(iceInZone.allowed, false);
  assert.equal(iceInZone.reason, 'protected_zone');
  const clfInZone = zonedEval.buildingClassifier.evaluate(bot, { x: 11, y: 64, z: 1 }, {
    mode: 'explicit_dig',
    allowFragileIceBreak: true,
  });
  assert.equal(clfInZone.allowed, false);
  assert.equal(clfInZone.reason, 'protected_zone');
  assert.equal(zoneForIce.removeZone('frozen-shrine'), true);
  const iceAfterZoneRemoved = zonedEval.checkCanDig(bot, { x: 11, y: 64, z: 1 }, {
    mode: 'water_ice_escape',
    allowFragileIceBreak: true,
    selfPosition: { x: 11.5, y: 62, z: 1.5 },
  });
  assert.equal(iceAfterZoneRemoved.allowed, true);

  // 5) 脆弱冰正下方挂接 functional anchor (hanging lantern) 保护，而自然藤蔓 (vine) 邻接不误封冰
  bot.setBlock({ x: 16, y: 64, z: 0 }, 'ice');
  bot.setBlock({ x: 16, y: 63, z: 0 }, 'lantern', { props: { hanging: true } });
  const iceCeilingLantern = evaluator.checkCanDig(bot, { x: 16, y: 64, z: 0 }, {
    mode: 'water_ice_escape',
    allowFragileIceBreak: true,
  });
  assert.equal(iceCeilingLantern.allowed, false);
  assert.equal(iceCeilingLantern.reason, 'functional_anchor');
  bot.setBlock({ x: 16, y: 63, z: 0 }, 'stone');

  bot.setBlock({ x: 18, y: 64, z: 0 }, 'ice');
  bot.setBlock({ x: 19, y: 64, z: 0 }, 'vine');
  const iceNearVine = evaluator.checkCanDig(bot, { x: 18, y: 64, z: 0 }, {
    mode: 'water_ice_escape',
    allowFragileIceBreak: true,
  });
  assert.equal(iceNearVine.allowed, true, '自然 vine 不应作为功能锚点误锁脆弱冰');
});

await test('explicit_dig 放行水流旁/瀑布下采矿，同时保留 FootingGuard 与自有蓝图防误拆护栏', () => {
  const bot = makeMockBot({ x: 0.5, y: 64, z: 0.5 });
  fillFlatFloor(bot, -4, 6, -4, 4, 63, 'stone', 68);
  bot.setBlock({ x: 1, y: 64, z: 0 }, 'iron_ore');
  bot.setBlock({ x: 1, y: 65, z: 0 }, 'flowing_water', { props: { level: 8, falling: true } });
  bot.setBlock({ x: 2, y: 64, z: 0 }, 'flowing_water', { props: { level: 2 } });

  const evaluator = new DigSafetyEvaluator();
  const pathWaterOre = evaluator.checkCanDig(bot, { x: 1, y: 64, z: 0 }, {
    mode: 'pathing',
    selfPosition: { x: 0.5, y: 64, z: 0.5 },
  });
  assert.equal(pathWaterOre.allowed, false);
  assert.equal(pathWaterOre.reason, 'adjacent_fluid');

  const explicitWaterOre = evaluator.checkCanDig(bot, { x: 1, y: 64, z: 0 }, {
    mode: 'explicit_dig',
    selfPosition: { x: 0.5, y: 64, z: 0.5 },
  });
  assert.equal(explicitWaterOre.allowed, true, 'explicit_dig 挖瀑布下/流水旁铁矿必须放行');

  // FootingGuard：站在薄石壳 (0,63,0) 上、脚下 (0,62,0) 往下 4 格悬空时仍禁止直接挖掉唯一脚底板
  bot.setBlock({ x: 0, y: 62, z: 0 }, 'air');
  bot.setBlock({ x: 0, y: 61, z: 0 }, 'air');
  bot.setBlock({ x: 0, y: 60, z: 0 }, 'air');
  bot.setBlock({ x: 0, y: 59, z: 0 }, 'air');
  bot.setBlock({ x: 0, y: 58, z: 0 }, 'stone');
  const footingExplicit = evaluator.checkCanDig(bot, { x: 0, y: 63, z: 0 }, {
    mode: 'explicit_dig',
    selfPosition: { x: 0.5, y: 64, z: 0.5 },
  });
  assert.equal(footingExplicit.allowed, false);
  assert.equal(footingExplicit.reason, 'footing_support');

  // explicit_dig 仍拦岩浆（四邻与正上）
  bot.setBlock({ x: 2, y: 64, z: 1 }, 'iron_ore');
  bot.setBlock({ x: 3, y: 64, z: 1 }, 'lava');
  const lavaSideExplicit = evaluator.checkCanDig(bot, { x: 2, y: 64, z: 1 }, {
    mode: 'explicit_dig',
    selfPosition: { x: 0.5, y: 64, z: 0.5 },
  });
  assert.equal(lavaSideExplicit.allowed, false);
  assert.equal(lavaSideExplicit.reason, 'adjacent_fluid');

  // explicit_dig 高达 20 格连续落沙柱仍须绕过 16 格截断检查顶部二义建材墙/保护区
  bot.setBlock({ x: -2, y: 64, z: 0 }, 'stone');
  for (let sy = 65; sy <= 84; sy += 1) {
    bot.setBlock({ x: -2, y: sy, z: 0 }, 'sand');
  }
  bot.setBlock({ x: -2, y: 85, z: 0 }, 'cobblestone');
  bot.setBlock({ x: -1, y: 85, z: 0 }, 'oak_planks');
  const tallColCheck = evaluator.checkCanDig(bot, { x: -2, y: 64, z: 0 }, {
    mode: 'explicit_dig',
    selfPosition: { x: 0.5, y: 64, z: 0.5 },
  });
  assert.equal(tallColCheck.allowed, false, '20 格落沙柱顶上的二义建材结构墙不得因 16 格截断绕过拦截');
  assert.equal(tallColCheck.reason, 'artificial_building');

  // 含水建筑方块（waterlogged oak_stairs）压在沙柱顶时同样必须拦截，不得因 isFluid 跳过校验
  bot.setBlock({ x: -3, y: 64, z: 0 }, 'stone');
  bot.setBlock({ x: -3, y: 65, z: 0 }, 'sand');
  bot.setBlock({ x: -3, y: 66, z: 0 }, 'oak_stairs', { waterlogged: true });
  const waterloggedTopCheck = evaluator.checkCanDig(bot, { x: -3, y: 64, z: 0 }, {
    mode: 'explicit_dig',
    selfPosition: { x: 0.5, y: 64, z: 0.5 },
  });
  assert.equal(waterloggedTopCheck.allowed, false, '沙柱顶承压的含水建筑楼梯不得被 isFluid 过滤跳过');
  assert.equal(waterloggedTopCheck.reason, 'artificial_building');

  // scanNaturalTreeCluster 拦截紧邻自有蓝图木屋的角柱（哪怕 checkDigAllowed 放行了 isSelfPlaced）
  bot.setBlock({ x: 3, y: 63, z: 3 }, 'cobblestone');
  bot.setBlock({ x: 3, y: 64, z: 3 }, 'dark_oak_log');
  bot.setBlock({ x: 3, y: 65, z: 3 }, 'dark_oak_log');
  bot.setBlock({ x: 4, y: 64, z: 3 }, 'dark_oak_planks');
  const ownBpKeys = new Set(['3,63,3', '3,64,3', '3,65,3', '4,64,3']);
  const treeRes = scanNaturalTreeCluster(
    bot,
    {
      isSelfPlacedBlock: (p) => ownBpKeys.has(`${p.x},${p.y},${p.z}`),
      isOwnBlueprintStructureBlock: (p) => ownBpKeys.has(`${p.x},${p.y},${p.z}`),
      checkDigAllowed: () => ({ ok: true }),
    },
    { position: { x: 3, y: 64, z: 3 } },
  );
  assert.equal(treeRes.found, false);
  assert.equal(treeRes.isNatural, false);
  assert.equal(treeRes.rejectedReason, 'player_building_protected');

  // 自然树根脚下如果是普通自放树干垫块（而非自有蓝图结构），仍不应误判 player_building_protected
  bot.setBlock({ x: -3, y: 63, z: -3 }, 'dirt');
  bot.setBlock({ x: -3, y: 64, z: -3 }, 'oak_log');
  bot.setBlock({ x: -3, y: 65, z: -3 }, 'oak_log');
  bot.setBlock({ x: -3, y: 66, z: -3 }, 'oak_leaves');
  const natSelfTree = scanNaturalTreeCluster(
    bot,
    {
      isSelfPlacedBlock: (p) => p.x === -3 && p.y === 64 && p.z === -3,
      isOwnBlueprintStructureBlock: () => false,
      checkDigAllowed: () => ({ ok: true }),
    },
    { position: { x: -3, y: 64, z: -3 } },
  );
  assert.equal(natSelfTree.found, true, '自放临时原木（非蓝图）旁自然树不得误锁为建筑保护');
});

await test('批 2B：收窄 functional_anchor 物理依附、剔除自然方块误杀、放行自有蓝图庇护所与显式脚下安全开洞', () => {
  const zones = new ProtectedZoneRegistry();
  zones.registerZone({
    id: 'my-shelter',
    kind: 'shelter',
    min: { x: 10, y: 63, z: 10 },
    max: { x: 14, y: 68, z: 14 },
  });
  zones.registerZone({
    id: 'player-base',
    kind: 'player_base',
    min: { x: 20, y: 63, z: 20 },
    max: { x: 24, y: 68, z: 24 },
  });
  const evaluator = new DigSafetyEvaluator({ zones });
  const clf = evaluator.buildingClassifier;
  const bot = makeMockBot({ x: -10, y: 64, z: 0 });
  fillFlatFloor(bot, -15, 26, -15, 26, 63, 'stone');

  // 1) hay_block / shroomlight 不再误杀为强加工建材/功能锚点
  assert.equal(clf.isArtificialMaterial('hay_block'), false);
  assert.equal(clf.isFunctionalAnchor('shroomlight'), false);

  // 2) 水平紧邻地上 torch / chest 的天然 iron_ore 应放行（仅正下方承重/顶挂/墙面附着指向格受保护）
  bot.setBlock({ x: 0, y: 64, z: 0 }, 'torch');
  bot.setBlock({ x: 1, y: 64, z: 0 }, 'iron_ore');
  bot.setBlock({ x: 2, y: 64, z: 0 }, 'chest');
  assert.equal(
    evaluator.checkCanDig(bot, { x: 1, y: 64, z: 0 }, { mode: 'pathing' }).allowed,
    true,
    '地上火把/箱子水平侧邻的天然铁矿石不应连坐禁用',
  );
  // 普通墙面 wall_torch 不再锁死背后的天然石头；墙面附着 redstone_wall_torch 指向 east(+x) 时，背后石头仍受物理支撑保护
  bot.setBlock({ x: -4, y: 65, z: 0 }, 'stone');
  bot.setBlock({ x: -3, y: 65, z: 0 }, 'wall_torch', { props: { facing: 'east', face: 'wall' } });
  assert.equal(evaluator.checkCanDig(bot, { x: -4, y: 65, z: 0 }, { mode: 'pathing' }).allowed, true);
  bot.setBlock({ x: -3, y: 65, z: 0 }, 'redstone_wall_torch', { props: { facing: 'east', face: 'wall' } });
  const wallSupport = evaluator.checkCanDig(bot, { x: -4, y: 65, z: 0 }, { mode: 'pathing' });
  assert.equal(wallSupport.allowed, false);
  assert.equal(wallSupport.reason, 'functional_anchor');
  // 挂在顶石下的 hanging lantern：正上方石块仍受保护
  bot.setBlock({ x: -6, y: 66, z: 0 }, 'stone');
  bot.setBlock({ x: -6, y: 65, z: 0 }, 'lantern', { props: { hanging: true } });
  const ceilingSupport = evaluator.checkCanDig(bot, { x: -6, y: 66, z: 0 }, { mode: 'pathing' });
  assert.equal(ceilingSupport.allowed, false);
  assert.equal(ceilingSupport.reason, 'functional_anchor');

  // 3) allowOwnBlueprintInProtectedZone 允许 shelter 区自破蓝图，但绝不绕过 player_base
  bot.setBlock({ x: 11, y: 64, z: 11 }, 'oak_planks');
  bot.setBlock({ x: 21, y: 64, z: 21 }, 'oak_planks');
  const bpCheck = {
    mode: 'pathing',
    allowOwnBlueprintInProtectedZone: true,
    isOwnBlueprint: (p) =>
      (p.x === 11 && p.y === 64 && p.z === 11) || (p.x === 21 && p.y === 64 && p.z === 21),
    isSelfPlaced: (p) => p.x === 11 && p.y === 64 && p.z === 11,
  };
  assert.equal(
    evaluator.checkCanDig(bot, { x: 11, y: 64, z: 11 }, bpCheck).allowed,
    true,
    '自有 shelter 保护区显式放行自有蓝图结构',
  );
  const baseCheck = evaluator.checkCanDig(bot, { x: 21, y: 64, z: 21 }, bpCheck);
  assert.equal(baseCheck.allowed, false);
  assert.equal(baseCheck.reason, 'protected_zone');

  // 4) ignoreDanger: true 允许 explicit_dig 自挖脚下支撑/下方岩浆与人工建材，但 mode:'pathing' 绝不自提权
  bot.setBlock({ x: 0, y: 63, z: -5 }, 'oak_planks');
  bot.setBlock({ x: 0, y: 62, z: -5 }, 'stone');
  const blockedDefaultSelfDig = evaluator.checkCanDig(bot, { x: 0, y: 63, z: -5 }, {
    mode: 'explicit_dig',
    selfPosition: { x: 0.5, y: 64, z: -4.5 },
  });
  assert.equal(blockedDefaultSelfDig.allowed, false);
  const safeSelfDig = evaluator.checkCanDig(bot, { x: 0, y: 63, z: -5 }, {
    mode: 'explicit_dig',
    ignoreDanger: true,
    selfPosition: { x: 0.5, y: 64, z: -4.5 },
  });
  assert.equal(safeSelfDig.allowed, true);
  bot.setBlock({ x: 0, y: 62, z: -5 }, 'lava');
  const lavaSelfDigDefault = evaluator.checkCanDig(bot, { x: 0, y: 63, z: -5 }, {
    mode: 'explicit_dig',
    selfPosition: { x: 0.5, y: 64, z: -4.5 },
  });
  assert.equal(lavaSelfDigDefault.allowed, false);
  assert.equal(lavaSelfDigDefault.reason, 'footing_support');
  const lavaSelfDigIgnored = evaluator.checkCanDig(bot, { x: 0, y: 63, z: -5 }, {
    mode: 'explicit_dig',
    ignoreDanger: true,
    selfPosition: { x: 0.5, y: 64, z: -4.5 },
  });
  assert.equal(lavaSelfDigIgnored.allowed, true);
  const pathingNeverEscalates = evaluator.checkCanDig(bot, { x: 0, y: 63, z: -5 }, {
    mode: 'pathing',
    ignoreDanger: true,
    selfPosition: { x: 0.5, y: 64, z: -4.5 },
  });
  assert.equal(pathingNeverEscalates.allowed, false, '小脑隐式寻路即使传入 ignoreDanger 也不得自提权');

  // 5) shelter_clear 允许正上方安全沙柱（返回 extraBreakColumn）但仍禁铁砧
  bot.setBlock({ x: -8, y: 64, z: -8 }, 'stone');
  bot.setBlock({ x: -8, y: 65, z: -8 }, 'sand');
  bot.setBlock({ x: -8, y: 66, z: -8 }, 'air');
  const shelterSand = evaluator.checkCanDig(bot, { x: -8, y: 64, z: -8 }, { mode: 'shelter_clear' });
  assert.equal(shelterSand.allowed, true);
  assert.deepEqual(shelterSand.extraBreakColumn, [{ x: -8, y: 65, z: -8 }]);
  bot.setBlock({ x: -8, y: 66, z: -8 }, 'anvil');
  assert.equal(
    evaluator.checkCanDig(bot, { x: -8, y: 64, z: -8 }, { mode: 'shelter_clear' }).reason,
    'overhead_falling',
  );

  // 6) scanNaturalTreeCluster 放行水面上生长的自然红树（水隙追溯至 mud）
  bot.setBlock({ x: -12, y: 63, z: 12 }, 'mud');
  bot.setBlock({ x: -12, y: 64, z: 12 }, 'water');
  bot.setBlock({ x: -12, y: 65, z: 12 }, 'mangrove_log');
  bot.setBlock({ x: -12, y: 66, z: 12 }, 'mangrove_log');
  bot.setBlock({ x: -12, y: 67, z: 12 }, 'mangrove_leaves');
  const mangroveRes = scanNaturalTreeCluster(
    bot,
    {
      isSelfPlacedBlock: () => false,
      isOwnBlueprintStructureBlock: () => false,
      checkDigAllowed: () => ({ ok: true }),
    },
    { position: { x: -12, y: 65, z: 12 } },
  );
  assert.equal(mangroveRes.found, true, '涉水红树下方隔水至 mud 应识别为自然树');
});

await test('ProtectedZoneStore 持久化重载与 no_touch 保护区注册移除', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-pz-'));
  try {
    const store1 = new ProtectedZoneStore({ dataDir: dir, now: () => 1700000000000 });
    await store1.upsertZone('84038f000c:overworld', {
      id: 'iron_farm',
      kind: 'no_touch',
      label: '刷铁机',
      min: { x: 882, y: 80, z: -31 },
      max: { x: 861, y: 58, z: -53 },
      createdBy: 'Jiminai',
    });

    // 重新实例化模拟重启加载
    const store2 = new ProtectedZoneStore({ dataDir: dir });
    const list = store2.listZones('84038f000c:overworld');
    assert.equal(list.length, 1);
    assert.equal(list[0].kind, 'no_touch');
    assert.deepEqual(list[0].min, { x: 861, y: 58, z: -53 });
    assert.deepEqual(list[0].max, { x: 882, y: 80, z: -31 });

    // 注册到 ProtectedZoneRegistry 后必须拦截挖块
    const reg = new ProtectedZoneRegistry();
    reg.registerZone(list[0]);
    assert.equal(reg.findZoneContaining({ x: 879, y: 70, z: -50 })?.kind, 'no_touch');
    assert.equal(reg.isProtected({ x: 850, y: 70, z: -50 }), false);

    // 移除后持久化同步
    assert.equal(await store2.removeZone('84038f000c:overworld', 'iron_farm'), true);
    const store3 = new ProtectedZoneStore({ dataDir: dir });
    assert.equal(store3.listZones('84038f000c:overworld').length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`\nPASS ${results.length - failed.length} / ${results.length}`);
if (failed.length > 0) {
  process.exit(1);
}
