/**
 * Wave 1 · 跨版本薄适配层离线测试（Layer 1）：
 *   1. BlockSemanticsAdapter：4 种水草 vs 气泡柱 vs waterlogged 实心块 vs 普通水；
 *   2. BlockSemanticsAdapter：4 种冰（ice/frosted_ice/packed_ice/blue_ice）分类与摩擦系数、重力块、爬梯、耕地、顶面偏移与门扇缝隙中心；
 *   3. ToolMiningAdapter：1.20.4 NBT vs 1.20.5+/1.21.1 Data Components 附魔解码与畸形输入防崩；
 *   4. ToolMiningAdapter.profileFor：避开 1.21.1 incorrect_for_wooden_tool 陷阱、同速省高级耐久、濒坏保护、水下无水肺 5x 与非着地 5x 惩罚；
 *   5. tool-strategy.ts：classifyNaturalResourceBlock 排除 4 种冰且显式挖冰仍正常选镐；
 *   6. bot-session.ts：>= 768 / 1.21.2+ 可选 tick_end 发包兼容与 mock bot 零副作用验证。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const rootDir = fileURLToPath(new URL('..', import.meta.url));
const distDir = join(rootDir, 'dist');
const importDist = (rel) => import(pathToFileURL(join(distDir, rel)).href);

const { BlockSemanticsAdapter, ToolMiningAdapter } = await importDist('cerebellum/adapter/index.js');
const {
  classifyNaturalResourceBlock,
  selectBestToolForBlock,
} = await importDist('primitives/tool-strategy.js');
const {
  McConnection,
  requiresClientTickEndPacket,
  emitClientTickEndIfNeeded,
  installProtocolPacketCompat,
} = await importDist('connection/bot-session.js');

const minecraftData = require('minecraft-data');
const prismarineBlock = require('prismarine-block');
const prismarineItem = require('prismarine-item');

const md121 = minecraftData('1.21.1');
const Block121 = prismarineBlock(md121);
const Item121 = prismarineItem(md121);

const md1204 = minecraftData('1.20.4');
const Item1204 = prismarineItem(md1204);

const md1205 = minecraftData('1.20.5');
const Item1205 = prismarineItem(md1205);

function makeBlock121(name, matchProps = {}) {
  const def = md121.blocksByName[name];
  assert.ok(def, `unknown block ${name}`);
  if (Object.keys(matchProps).length === 0) {
    return Block121.fromStateId(def.minStateId, 0);
  }
  for (let sid = def.minStateId; sid <= def.maxStateId; sid += 1) {
    const blk = Block121.fromStateId(sid, 0);
    const props = blk.getProperties();
    const ok = Object.entries(matchProps).every(([k, v]) => String(props[k]) === String(v));
    if (ok) return blk;
  }
  assert.fail(`no matching state for ${name} ${JSON.stringify(matchProps)}`);
}

let checks = 0;
let failures = 0;

async function test(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`  FAIL ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

console.log('=== Cerebellum Layer 1 跨版本薄适配层测试 ===');

await test('1. BlockSemanticsAdapter：4 种水草 vs 气泡柱 vs waterlogged 实心块严格区分', () => {
  const adapter = new BlockSemanticsAdapter();

  for (const name of ['water', 'flowing_water']) {
    const blk = name === 'water'
      ? makeBlock121('water', { level: 0 })
      : { name: 'flowing_water', diggable: true, boundingBox: 'empty', shapes: [] };
    const sem = adapter.classify(blk);
    assert.equal(sem.isWaterLike, true, name);
    assert.equal(sem.isSwimmableWater, true, name);
    assert.equal(sem.isBubbleColumn, false, name);
    assert.equal(sem.isWaterloggedSolid, false, name);
    assert.equal(sem.isFluid, true, name);
    assert.equal(sem.isPassable, true, name);
    assert.equal(sem.isSolidFloor, false, name);
    assert.equal(sem.isStandable, false, name);
    assert.equal(sem.diggable, false, name);
  }

  for (const plant of ['seagrass', 'tall_seagrass', 'kelp', 'kelp_plant']) {
    const sem = adapter.classify(makeBlock121(plant));
    assert.equal(sem.isWaterLike, true, plant);
    assert.equal(sem.isSwimmableWater, true, plant);
    assert.equal(sem.isBubbleColumn, false, plant);
    assert.equal(sem.isWaterloggedSolid, false, plant);
    assert.equal(sem.isFluid, true, plant);
    assert.equal(sem.isPassable, true, plant);
    assert.equal(sem.diggable, true, plant);
  }

  const bubble = adapter.classify(makeBlock121('bubble_column'));
  assert.equal(bubble.isWaterLike, true);
  assert.equal(bubble.isSwimmableWater, false);
  assert.equal(bubble.isBubbleColumn, true);
  assert.equal(bubble.isWaterloggedSolid, false);
  assert.equal(bubble.isFluid, true);
  assert.equal(bubble.isPassable, true);
  assert.equal(bubble.diggable, false);

  for (const [name, props] of [
    ['oak_stairs', { waterlogged: true }],
    ['oak_slab', { waterlogged: true, type: 'bottom' }],
    ['oak_trapdoor', { waterlogged: true, open: false }],
    ['oak_fence', { waterlogged: true }],
    ['cobblestone_wall', { waterlogged: true }],
  ]) {
    const sem = adapter.classify(makeBlock121(name, props));
    assert.equal(sem.isWaterLike, true, `${name} waterlogged`);
    assert.equal(sem.isSwimmableWater, false, `${name} not swimmable`);
    assert.equal(sem.isWaterloggedSolid, true, `${name} waterloggedSolid`);
    assert.equal(sem.isFluid, true, `${name} isFluid`);
    assert.equal(sem.isPassable, false, `${name} isPassable=false`);
  }

  // 无 shapes 极简测试替身：名字命中楼梯+waterlogged=true 同样标为 isWaterloggedSolid
  const mockStairs = adapter.classify({
    name: 'minecraft:spruce_stairs',
    diggable: true,
    boundingBox: 'empty',
    getProperties: () => ({ waterlogged: true }),
  });
  assert.equal(mockStairs.isWaterLike, true);
  assert.equal(mockStairs.isWaterloggedSolid, true);
  assert.equal(mockStairs.isSwimmableWater, false);
  assert.equal(mockStairs.isPassable, false);

  // 非含水楼梯不是水
  const dryStairs = adapter.classify(makeBlock121('oak_stairs', { waterlogged: false }));
  assert.equal(dryStairs.isWaterLike, false);
  assert.equal(dryStairs.isWaterloggedSolid, false);
  assert.equal(dryStairs.isFluid, false);
  assert.equal(dryStairs.isSolidFloor, true);
  assert.equal(dryStairs.isStandable, true);

  // 非实心含水装饰（如含水告示牌）属于广义含水但不是含水实心块
  const waterSign = adapter.classify(makeBlock121('oak_sign', { waterlogged: true }));
  assert.equal(waterSign.isWaterLike, true);
  assert.equal(waterSign.isWaterloggedSolid, false);
  assert.equal(waterSign.isSwimmableWater, false);
  assert.equal(waterSign.isPassable, true);
});

await test('2. BlockSemanticsAdapter：4 种冰分类/摩擦、重力块、爬梯、耕地、顶面高度与开放木门缝隙中心', () => {
  const adapter = new BlockSemanticsAdapter();

  const iceSem = adapter.classify(makeBlock121('ice'));
  assert.equal(iceSem.iceKind, 'fragile_ice');
  assert.equal(iceSem.friction, 0.98);
  assert.equal(iceSem.isSolidFloor, true);
  assert.equal(iceSem.isStandable, true);

  const frostedSem = adapter.classify(makeBlock121('frosted_ice'));
  assert.equal(frostedSem.iceKind, 'fragile_ice');
  assert.equal(frostedSem.friction, 0.98);

  const packedSem = adapter.classify(makeBlock121('packed_ice'));
  assert.equal(packedSem.iceKind, 'dense_ice');
  assert.equal(packedSem.friction, 0.98);

  const blueSem = adapter.classify(makeBlock121('blue_ice'));
  assert.equal(blueSem.iceKind, 'dense_ice');
  assert.equal(blueSem.friction, 0.989);

  // 有限 block.friction 优先；非有限值安全回退
  const customFriction = adapter.classify({
    name: 'slime_block',
    diggable: true,
    boundingBox: 'block',
    friction: 0.8,
  });
  assert.equal(customFriction.friction, 0.8);
  assert.equal(
    adapter.classify({ name: 'blue_ice', diggable: true, boundingBox: 'block', friction: Number.NaN }).friction,
    0.989,
  );
  assert.equal(adapter.classify(makeBlock121('stone')).friction, 0.6);

  for (const fallingName of [
    'sand',
    'red_sand',
    'gravel',
    'suspicious_sand',
    'suspicious_gravel',
    'anvil',
    'chipped_anvil',
    'damaged_anvil',
    'white_concrete_powder',
  ]) {
    assert.equal(adapter.classify(makeBlock121(fallingName)).isFalling, true, fallingName);
  }
  assert.equal(adapter.classify(makeBlock121('stone')).isFalling, false);

  const lavaSem = adapter.classify(makeBlock121('lava'));
  assert.equal(lavaSem.isLavaFire, true);
  assert.equal(lavaSem.isFluid, true);
  assert.equal(lavaSem.isStandable, false);

  const magmaSem = adapter.classify(makeBlock121('magma_block'));
  assert.equal(magmaSem.isLavaFire, true);
  assert.equal(magmaSem.isFluid, false);
  assert.equal(magmaSem.isStandable, false);

  for (const climbName of ['ladder', 'vine', 'scaffolding']) {
    const props = climbName === 'vine' ? {} : { waterlogged: false };
    const sem = adapter.classify(makeBlock121(climbName, props));
    assert.equal(sem.isClimbable, true, climbName);
    assert.equal(sem.isPassable, true, climbName);
    assert.equal(sem.isWaterloggedSolid, false, climbName);
  }
  const scafMockSem = adapter.classify({
    name: 'scaffolding',
    diggable: true,
    boundingBox: 'empty',
    shapes: [],
  });
  assert.equal(scafMockSem.topSurfaceOffset, 1);
  assert.equal(scafMockSem.isClimbable, true);
  assert.equal(scafMockSem.isPassable, true);
  assert.equal(scafMockSem.isSolidFloor, true);
  assert.equal(scafMockSem.isStandable, true);
  const wetLadder = adapter.classify(makeBlock121('ladder', { waterlogged: true }));
  assert.equal(wetLadder.isClimbable, true);
  assert.equal(wetLadder.isWaterLike, true);
  assert.equal(wetLadder.isWaterloggedSolid, true);
  assert.equal(wetLadder.isPassable, false);

  const farm = adapter.classify(makeBlock121('farmland'));
  assert.equal(farm.isFarmland, true);
  assert.equal(farm.topSurfaceOffset, 0.9375);
  assert.equal(farm.isSolidFloor, true);
  assert.equal(farm.isStandable, true);

  assert.equal(
    adapter.classify(makeBlock121('oak_slab', { type: 'bottom', waterlogged: false })).topSurfaceOffset,
    0.5,
  );
  assert.equal(adapter.classify(makeBlock121('white_carpet')).topSurfaceOffset, 0.0625);
  assert.equal(adapter.classify(makeBlock121('white_carpet')).isPassable, true);
  assert.equal(adapter.classify(makeBlock121('snow', { layers: 2 })).isPassable, true);
  assert.equal(adapter.classify(makeBlock121('snow', { layers: 4 })).isPassable, false);

  // 门扇解析（开放木门 0.59375 / 0.40625、闭门、铁门、栅栏门）
  const openNorthLeft = adapter.classify(
    makeBlock121('oak_door', { facing: 'north', hinge: 'left', half: 'lower', open: true }),
  );
  assert.equal(openNorthLeft.isDoorLike, true);
  assert.equal(openNorthLeft.doorOpen, true);
  assert.equal(openNorthLeft.doorIsIron, false);
  assert.equal(openNorthLeft.doorAllowZ, true);
  assert.equal(openNorthLeft.doorAllowX, false);
  assert.equal(openNorthLeft.doorCenterDx, 0.59375);
  assert.equal(openNorthLeft.doorCenterDz, 0.5);
  assert.equal(openNorthLeft.isPassable, true);

  const openNorthRight = adapter.classify(
    makeBlock121('oak_door', { facing: 'north', hinge: 'right', half: 'lower', open: true }),
  );
  assert.equal(openNorthRight.doorCenterDx, 0.40625);
  assert.equal(openNorthRight.doorAllowZ, true);
  assert.equal(openNorthRight.doorAllowX, false);

  const openWestLeft = adapter.classify(
    makeBlock121('oak_door', { facing: 'west', hinge: 'left', half: 'lower', open: true }),
  );
  assert.equal(openWestLeft.doorAllowX, true);
  assert.equal(openWestLeft.doorAllowZ, false);
  assert.equal(openWestLeft.doorCenterDz, 0.40625);

  const closedIron = adapter.classify(
    makeBlock121('iron_door', { facing: 'north', hinge: 'left', half: 'lower', open: false }),
  );
  assert.equal(closedIron.isDoorLike, true);
  assert.equal(closedIron.doorOpen, false);
  assert.equal(closedIron.doorIsIron, true);
  assert.equal(closedIron.doorAllowX, false);
  assert.equal(closedIron.doorAllowZ, false);
  assert.equal(closedIron.isPassable, false);

  const openGate = adapter.classify(
    makeBlock121('spruce_fence_gate', { facing: 'north', open: true }),
  );
  assert.equal(openGate.isDoorLike, true);
  assert.equal(openGate.doorOpen, true);
  assert.equal(openGate.doorAllowX, true);
  assert.equal(openGate.doorAllowZ, true);

  // 未加载与 readAt
  const unloadedBot = { blockAt: () => null };
  assert.equal(adapter.isLoaded(unloadedBot, { x: 0, y: 64, z: 0 }), false);
  const readUnloaded = adapter.readAt(unloadedBot, { x: 0, y: 64, z: 0 });
  assert.equal(readUnloaded.block, null);
  assert.equal(readUnloaded.semantics.isAir, false);
  assert.equal(readUnloaded.semantics.isPassable, false);
});

await test('3. ToolMiningAdapter.readEnchantments：1.20.4 NBT vs 1.20.5/1.21.1 Data Components 与畸形安全', () => {
  const mining = new ToolMiningAdapter();

  // 3a. 真实 MC 1.20.4 Item (prismarine-nbt)
  const item1204 = new Item1204(md1204.itemsByName.diamond_pickaxe.id, 1);
  item1204.enchants = [
    { name: 'efficiency', lvl: 4 },
    { name: 'silk_touch', lvl: 1 },
  ];
  const ench1204 = mining.readEnchantments(item1204);
  assert.deepEqual(ench1204, {
    efficiency: 4,
    silkTouch: true,
    aquaAffinity: false,
    depthStrider: 0,
    frostWalker: 0,
  });

  const armor1204 = new Item1204(md1204.itemsByName.diamond_boots.id, 1);
  armor1204.enchants = [
    { name: 'depth_strider', lvl: 3 },
    { name: 'frost_walker', lvl: 2 },
    { name: 'aqua_affinity', lvl: 1 },
  ];
  assert.deepEqual(mining.readEnchantments(armor1204), {
    efficiency: 0,
    silkTouch: false,
    aquaAffinity: true,
    depthStrider: 3,
    frostWalker: 2,
  });

  // 3b. 真实 MC 1.21.1 Item.fromNotch (Data Components componentMap + 数字 ID)
  const item1211 = Item121.fromNotch({
    itemId: md121.itemsByName.diamond_pickaxe.id,
    itemCount: 1,
    components: [
      {
        type: 'enchantments',
        data: {
          enchantments: [
            { id: md121.enchantmentsByName.efficiency.id, level: 5 },
            { id: md121.enchantmentsByName.silk_touch.id, level: 1 },
          ],
        },
      },
    ],
    removeComponents: [],
  });
  assert.deepEqual(mining.readEnchantments(item1211), {
    efficiency: 5,
    silkTouch: true,
    aquaAffinity: false,
    depthStrider: 0,
    frostWalker: 0,
  });

  // 3c. 带 registry 的 1.20.5 跨版本数字 ID（1.20.5 efficiency=20, silk_touch=21, aqua_affinity=6）
  const item1205 = Item1205.fromNotch({
    itemId: md1205.itemsByName.diamond_pickaxe.id,
    itemCount: 1,
    components: [
      {
        type: 'enchantments',
        data: {
          enchantments: [
            { id: md1205.enchantmentsByName.efficiency.id, level: 3 },
            { id: md1205.enchantmentsByName.silk_touch.id, level: 1 },
          ],
        },
      },
    ],
    removeComponents: [],
  });
  assert.deepEqual(mining.readEnchantments(item1205, md1205), {
    efficiency: 3,
    silkTouch: true,
    aquaAffinity: false,
    depthStrider: 0,
    frostWalker: 0,
  });

  // 3d. `minecraft:enchantments` + `levels` 字典变体
  const itemLevels = {
    name: 'iron_helmet',
    componentMap: new Map([
      ['minecraft:enchantments', { levels: { 'minecraft:aqua_affinity': 1 } }],
    ]),
  };
  assert.deepEqual(mining.readEnchantments(itemLevels), {
    efficiency: 0,
    silkTouch: false,
    aquaAffinity: true,
    depthStrider: 0,
    frostWalker: 0,
  });

  // 3e. 异常/畸形输入绝不抛错
  const toxicItem = {
    name: 'stone_pickaxe',
    componentMap: {
      get() {
        throw new Error('broken componentMap');
      },
    },
    get enchants() {
      throw new TypeError('broken enchants getter');
    },
    nbt: { type: 'compound', value: null },
  };
  assert.deepEqual(mining.readEnchantments(null), {
    efficiency: 0,
    silkTouch: false,
    aquaAffinity: false,
    depthStrider: 0,
    frostWalker: 0,
  });
  assert.deepEqual(mining.readEnchantments(toxicItem), {
    efficiency: 0,
    silkTouch: false,
    aquaAffinity: false,
    depthStrider: 0,
    frostWalker: 0,
  });
});

await test('4. ToolMiningAdapter.profileFor：避开 1.21.1 incorrect_for 陷阱、同速省高阶耐久、濒坏保护与水下/悬空 5x 惩罚', () => {
  const mining = new ToolMiningAdapter();

  // 4a. MC 1.21.1 iron_ore 误标 incorrect_for_wooden_tool：绝不选 wooden_axe，应选 stone_pickaxe
  const ironOre = makeBlock121('iron_ore');
  const botOre = {
    registry: md121,
    entity: { position: { x: 0, y: 64, z: 0 }, onGround: true, isInWater: false },
    inventory: {
      items: () => [
        { name: 'wooden_axe', type: md121.itemsByName.wooden_axe.id, count: 1, slot: 36 },
        { name: 'stone_pickaxe', type: md121.itemsByName.stone_pickaxe.id, count: 1, slot: 37 },
      ],
      slots: [],
    },
  };
  const profOre = mining.profileFor(botOre, ironOre);
  assert.equal(profOre.canBreak, true);
  assert.equal(profOre.canHarvest, true);
  assert.equal(profOre.requiresCorrectTool, true);
  assert.equal(profOre.bestItemName, 'stone_pickaxe');
  assert.equal(profOre.bestSlot, 37);
  assert.equal(profOre.durationTicks, 23);

  // 仅木斧+木镐面对 iron_ore -> insufficient_tool_tier，绝不误选木斧
  const botWoodOnly = {
    registry: md121,
    entity: { position: { x: 0, y: 64, z: 0 }, onGround: true, isInWater: false },
    inventory: {
      items: () => [
        { name: 'wooden_axe', type: md121.itemsByName.wooden_axe.id, count: 1, slot: 36 },
        { name: 'wooden_pickaxe', type: md121.itemsByName.wooden_pickaxe.id, count: 1, slot: 37 },
      ],
      slots: [],
    },
  };
  const profFailOre = mining.profileFor(botWoodOnly, ironOre);
  assert.equal(profFailOre.canBreak, true);
  assert.equal(profFailOre.canHarvest, false);
  assert.equal(profFailOre.bestItemName, null);
  assert.equal(profFailOre.blockedReason, 'insufficient_tool_tier');

  // 4b. 速度相同时省高级耐久：netherrack 上铁镐与钻石镐同为 2 ticks -> 选铁镐；short_grass 选空手
  const netherrack = makeBlock121('netherrack');
  const botTie = {
    registry: md121,
    entity: { position: { x: 0, y: 64, z: 0 }, onGround: true, isInWater: false },
    inventory: {
      items: () => [
        { name: 'diamond_pickaxe', type: md121.itemsByName.diamond_pickaxe.id, count: 1, slot: 36 },
        { name: 'iron_pickaxe', type: md121.itemsByName.iron_pickaxe.id, count: 1, slot: 37 },
      ],
      slots: [],
    },
  };
  const profNether = mining.profileFor(botTie, netherrack);
  assert.equal(profNether.bestItemName, 'iron_pickaxe');
  assert.equal(profNether.durationTicks, 2);

  const profGrass = mining.profileFor(botTie, makeBlock121('short_grass'));
  assert.equal(profGrass.canBreak, true);
  assert.equal(profGrass.bestItemName, null);
  assert.equal(profGrass.bestSlot, null);

  // 4c. 濒坏保护（仅钻石/下界合金/附魔受限，普通无附魔铁工具可用完） & ignoreLowDurability 开关
  const botLowDur = {
    registry: md121,
    entity: { position: { x: 0, y: 64, z: 0 }, onGround: true, isInWater: false },
    inventory: {
      items: () => [
        {
          name: 'diamond_pickaxe',
          type: md121.itemsByName.diamond_pickaxe.id,
          count: 1,
          slot: 36,
          durabilityUsed: 1558,
          maxDurability: 1561,
        },
      ],
      slots: [],
    },
  };
  const diaOre = makeBlock121('diamond_ore');
  const lowBlocked = mining.profileFor(botLowDur, diaOre);
  assert.equal(lowBlocked.canHarvest, false);
  assert.equal(lowBlocked.blockedReason, 'protected_low_durability');

  const lowIgnored = mining.profileFor(botLowDur, diaOre, { ignoreLowDurability: true });
  assert.equal(lowIgnored.canHarvest, true);
  assert.equal(lowIgnored.bestItemName, 'diamond_pickaxe');

  const botLowIron = {
    registry: md121,
    entity: { position: { x: 0, y: 64, z: 0 }, onGround: true, isInWater: false },
    inventory: {
      items: () => [
        {
          name: 'iron_pickaxe',
          type: md121.itemsByName.iron_pickaxe.id,
          count: 1,
          slot: 36,
          durabilityUsed: 247,
          maxDurability: 250,
        },
      ],
      slots: [],
    },
  };
  const ironUsedUp = mining.profileFor(botLowIron, diaOre);
  assert.equal(ironUsedUp.canHarvest, true);
  assert.equal(ironUsedUp.bestItemName, 'iron_pickaxe');

  // 4d. preferSilkTouch 优先选中带精准采集的镐
  const silkPick = Item121.fromNotch({
    itemId: md121.itemsByName.stone_pickaxe.id,
    itemCount: 1,
    components: [
      {
        type: 'enchantments',
        data: { enchantments: [{ id: md121.enchantmentsByName.silk_touch.id, level: 1 }] },
      },
    ],
    removeComponents: [],
  });
  silkPick.slot = 38;
  const botSilk = {
    registry: md121,
    entity: { position: { x: 0, y: 64, z: 0 }, onGround: true, isInWater: false },
    inventory: {
      items: () => [
        { name: 'diamond_pickaxe', type: md121.itemsByName.diamond_pickaxe.id, count: 1, slot: 36 },
        silkPick,
      ],
      slots: [],
    },
  };
  const profIceSilk = mining.profileFor(botSilk, makeBlock121('ice'), { preferSilkTouch: true });
  assert.equal(profIceSilk.bestItemName, 'stone_pickaxe');
  assert.equal(profIceSilk.hasSilkTouch, true);

  // 4e. 水下无水肺 5x 与非着地 5x 惩罚；戴水肺头盔解除水下惩罚
  const stone = makeBlock121('stone');
  const botStone = {
    registry: md121,
    entity: { position: { x: 0, y: 64, z: 0 }, onGround: true, isInWater: false },
    inventory: {
      items: () => [
        { name: 'stone_pickaxe', type: md121.itemsByName.stone_pickaxe.id, count: 1, slot: 36 },
      ],
      slots: [],
    },
  };
  const dry = mining.profileFor(botStone, stone, { inWater: false, onGround: true });
  const wetNoAqua = mining.profileFor(botStone, stone, { inWater: true, onGround: true });
  const airFloat = mining.profileFor(botStone, stone, { inWater: false, onGround: false });
  const wetFloat = mining.profileFor(botStone, stone, { inWater: true, onGround: false });

  assert.equal(dry.durationTicks, 12);
  assert.equal(wetNoAqua.durationTicks, 57);
  assert.equal(airFloat.durationTicks, 57);
  assert.equal(wetFloat.durationTicks, 282);

  const aquaHelmet = Item121.fromNotch({
    itemId: md121.itemsByName.iron_helmet.id,
    itemCount: 1,
    components: [
      {
        type: 'enchantments',
        data: { enchantments: [{ id: md121.enchantmentsByName.aqua_affinity.id, level: 1 }] },
      },
    ],
    removeComponents: [],
  });
  const slotsWithHelmet = [];
  slotsWithHelmet[5] = aquaHelmet;
  const botWithAqua = {
    ...botStone,
    inventory: {
      items: botStone.inventory.items,
      slots: slotsWithHelmet,
    },
  };
  const wetWithAqua = mining.profileFor(botWithAqua, stone, { inWater: true, onGround: true });
  assert.equal(wetWithAqua.durationTicks, 12);

  // 4f. 不可破坏方块（基岩）返回 canBreak=false
  const bedrockProf = mining.profileFor(botStone, makeBlock121('bedrock'));
  assert.equal(bedrockProf.canBreak, false);
  assert.equal(bedrockProf.durationTicks, Infinity);
  assert.equal(bedrockProf.blockedReason, 'unbreakable');
});

await test('5. tool-strategy.ts：classifyNaturalResourceBlock 排除 4 种冰且显式挖冰仍正常选镐', () => {
  for (const iceName of ['ice', 'frosted_ice', 'packed_ice', 'blue_ice', 'minecraft:ice']) {
    const res = classifyNaturalResourceBlock(iceName);
    assert.equal(res.isNatural, false, `${iceName} 不得归入天然自动采集资源`);
    assert.equal(res.priority, 0);
  }
  assert.equal(classifyNaturalResourceBlock('oak_log').isNatural, true);
  assert.equal(classifyNaturalResourceBlock('stone').isNatural, true);

  // 显式要求挖冰时，因 ice/packed_ice/blue_ice 保留在 TIER_WOOD_STONE_CONSERVE_BLOCKS，仍正常选石镐/木镐
  const bot = {
    inventory: {
      items: () => [
        { name: 'iron_pickaxe', count: 1, durabilityUsed: 10, maxDurability: 250 },
        { name: 'stone_pickaxe', count: 1, durabilityUsed: 10, maxDurability: 131 },
      ],
    },
  };
  for (const iceName of ['ice', 'packed_ice', 'blue_ice']) {
    const pickRes = selectBestToolForBlock(bot, makeBlock121(iceName));
    assert.equal(pickRes.action, 'equip_tool', `${iceName} 显式挖掘应选镐`);
    assert.equal(pickRes.tool.name, 'stone_pickaxe', `${iceName} 应优先用石镐节省铁镐`);
  }
});

await test('6. bot-session.ts：>= 768 / 1.21.2+ tick_end 发包兼容与 mock bot 零副作用', async () => {
  assert.equal(requiresClientTickEndPacket(null), false);
  assert.equal(requiresClientTickEndPacket({}), false);
  assert.equal(requiresClientTickEndPacket({ protocolVersion: 767, version: '1.21.1' }), false);
  assert.equal(requiresClientTickEndPacket({ protocolVersion: 768 }), true);
  assert.equal(requiresClientTickEndPacket({ version: '1.21.2' }), true);
  assert.equal(requiresClientTickEndPacket({ version: '1.21.4' }), true);
  assert.equal(
    requiresClientTickEndPacket({ supportFeature: (f) => f === 'sendsClientTickEndPacket' }),
    true,
  );

  // 6a. 协议 >= 768 的连接：play 态每个 physicsTick 发 tick_end，非 play 态不发，disconnect 后清理
  const packets = [];
  const isolatedErrors = [];
  const bot768 = new EventEmitter();
  bot768.protocolVersion = 768;
  bot768.entity = { id: 1, position: { x: 0, y: 64, z: 0 }, yaw: 0, pitch: 0 };
  bot768.health = 20;
  bot768.food = 20;
  bot768.physics = { gravity: 0.08 };
  bot768.entities = {};
  bot768.players = {};
  bot768._client = Object.assign(new EventEmitter(), {
    state: 'play',
    write(name, params) {
      packets.push({ name, params });
    },
  });
  bot768.quit = () => {};

  const conn768 = new McConnection(
    { host: '127.0.0.1', port: 25565, username: 'TickEndBot', offlineMode: true, viewDistance: 16 },
    async () => bot768,
    {
      onIsolatedError: (err, ctx) => {
        isolatedErrors.push({ err, ctx });
      },
    },
  );
  await conn768.connect();

  bot768.emit('physicsTick');
  assert.equal(packets.length, 1);
  assert.deepEqual(packets[0], { name: 'tick_end', params: {} });

  bot768._client.state = 'configuration';
  bot768.emit('physicsTick');
  assert.equal(packets.length, 1, 'configuration 阶段不得发送 tick_end');

  bot768._client.state = 'play';
  bot768._client.write = () => {
    throw new Error('socket closed');
  };
  assert.equal(emitClientTickEndIfNeeded(bot768, (e, ctx) => isolatedErrors.push({ err: e, ctx })), false);
  assert.equal(isolatedErrors.length, 1);
  assert.equal(isolatedErrors[0].ctx, 'protocol:tick_end');

  await conn768.disconnect();
  assert.equal(bot768.listenerCount('physicsTick'), 0, '断开后应摘除 physicsTick 监听器');

  // 6b. 极简 mock bot（无 protocolVersion / 无 _client.write）零副作用
  const bareMock = new EventEmitter();
  bareMock.entity = { id: 2, position: { x: 0, y: 64, z: 0 }, yaw: 0, pitch: 0 };
  bareMock.health = 20;
  bareMock.food = 20;
  bareMock.physics = { gravity: true };
  bareMock.entities = {};
  bareMock.players = {};
  bareMock.quit = () => {};

  const compatRes = installProtocolPacketCompat(bareMock);
  assert.equal(compatRes.installed, false);

  const connMock = new McConnection(
    { host: '127.0.0.1', port: 25565, username: 'MockBot', offlineMode: true, viewDistance: 16 },
    async () => bareMock,
  );
  await connMock.connect();
  assert.equal(bareMock.listenerCount('physicsTick'), 0, 'mock bot 不应挂载 physicsTick');
  await connMock.disconnect();
});

console.log(`\n汇总：${checks} 项，失败 ${failures} 项`);
if (failures > 0) {
  process.exit(1);
}
