/**
 * MC37 感知升级与 MC 1.21.1 真实协议兼容专项回归测试。
 *
 * 覆盖：
 *   1. 近场几何升级：2–4 格陡降/流体/门 stopKind、墙体/屋顶材质、封闭室内格数+八向、关门防透视、6 路标上限与工坊 POI、室内亮地防暗角 O(N²) 误扫；
 *   2. 紧凑 8 方向周边地貌轮廓（formatMacroPanoramaCompactLine）与自身正前方视线（formatBotForwardSightlineLine）；
 *   3. MC 1.21.1 实体感知：type='other' 分类、rawName 分桶、ChatMessage 自定义名、villagerProfession、蜜蜂 meta[18]/狼 meta[21] 激怒与升级 hostile、isBaby 白名单、展示框 Notch Slot、悬崖俯瞰防误删、掉落物 <=8 格聚类与近身保底；
 *   4. 玩家视线 Raycast：穿透玻璃与开门、拦截关门、命中拉杆/按钮/作物/多层雪、1.21.1 type='other' 掉落物与 ChatMessage 名字；
 *   5. 本体感知（乘船水面不报干地、潜行/游泳眼高防假窒息、岩浆悬边角支撑防误报）、短期足迹静止不误报卡死、下界/末地禁昼夜叙事与 skipSlots；
 *   6. 动态事件（ender_chest.open / 下划线音效、数字药水 ID、bossBarDeleted 清理、凝视热点挂机防刷屏）、WorldLedger 门/熔炉核验、实时 entityCrouch 事件与遮挡指看诚实方位提示。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BEHAVIOR_API_REFERENCE,
  BehaviorScriptStore,
  CharacterRuntime,
  McConnection,
  PerEntityHaltBarrier,
  WorkerScriptRunner,
  WorldLedger,
  computeWorldFingerprint,
  createMcTools,
  loadBuiltinBehaviors,
  makeMineflayerFactory,
} from '../dist/index.js';
import { classifyMcEntity } from '../dist/connection/bot-session.js';
import {
  classifyEntityBucket,
  enrichObservedEntities,
  formatPrioritizedEntitiesViewText,
  isLikelyUndergroundHiddenEntity,
} from '../dist/perception/entity-awareness.js';
import {
  formatLocalGeometryViewLine,
  formatLocalSurroundingsViewLine,
  sampleLocalGeometry,
} from '../dist/perception/local-geometry.js';
import {
  formatMacroPanoramaCompactLine,
  sampleMacroTopography,
} from '../dist/perception/macro-topography.js';
import {
  formatBotForwardSightlineLine,
  raycastPlayerGaze,
} from '../dist/perception/player-gaze-raycast.js';
import { sampleProprioception } from '../dist/perception/proprioception.js';
import { ShortTermTrail, formatShortTermTrailViewLine } from '../dist/perception/short-term-trail.js';
import { McNarrativeTracker, formatMcVitalsSlotText } from '../dist/perception/narrative.js';
import { McReflexChannels } from '../dist/reflex/channels.js';
import {
  NonVerbalSignalTracker,
  RecentDynamicEventsBuffer,
  classifySoundEvent,
  formatEffectNameCn,
} from '../dist/perception/dynamic-events.js';

function keyOf(x, y, z) {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
}

function makeBlock(name, x, y, z, extra = {}) {
  const emptyNames = new Set([
    'air',
    'cave_air',
    'void_air',
    'water',
    'flowing_water',
    'lava',
    'flowing_lava',
    'torch',
    'wall_torch',
    'lever',
    'stone_button',
    'wheat',
    'snow',
  ]);
  const isEmpty = emptyNames.has(name);
  return {
    name,
    type: name === 'air' ? 0 : 1,
    diggable: name !== 'air' && name !== 'water' && name !== 'lava' && name !== 'bedrock',
    boundingBox: extra.boundingBox ?? (isEmpty ? 'empty' : 'block'),
    position: { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) },
    light: extra.light ?? 0,
    skyLight: extra.skyLight ?? 15,
    biome: extra.biome ? { name: extra.biome } : undefined,
    getProperties: () => extra.properties ?? {},
  };
}

function makeMockBot(options = {}) {
  const emitter = new EventEmitter();
  const blocks = options.blocks ?? new Map();
  const state = {
    x: options.x ?? 0.5,
    y: options.y ?? 64,
    z: options.z ?? 0.5,
    yaw: options.yaw ?? 0,
    pitch: options.pitch ?? 0,
    onGround: options.onGround ?? true,
    isInWater: options.isInWater ?? false,
    isInLava: options.isInLava ?? false,
    crouching: options.crouching ?? false,
    swimming: options.swimming ?? false,
  };
  const entities = options.entities ?? {};
  const players = options.players ?? {};
  const bot = Object.assign(emitter, {
    username: options.username ?? 'DeepSeek',
    entity: {
      id: 1,
      position: {
        get x() { return state.x; },
        get y() { return state.y; },
        get z() { return state.z; },
      },
      get yaw() { return state.yaw; },
      get pitch() { return state.pitch; },
      get onGround() { return state.onGround; },
      get isInWater() { return state.isInWater; },
      get isInLava() { return state.isInLava; },
      get crouching() { return state.crouching; },
      get swimming() { return state.swimming; },
      metadata: options.selfMetadata ?? [0, 300, null, false, false, false, 0, 0, 0, 20],
      vehicle: options.vehicle ?? null,
    },
    vehicle: options.vehicle ?? null,
    health: options.health ?? 20,
    food: options.food ?? 20,
    oxygenLevel: options.oxygenLevel ?? 20,
    isRaining: false,
    thunderState: 0,
    isSleeping: options.isSleeping ?? false,
    game: { dimension: options.dimension ?? 'overworld' },
    physics: { gravity: 0.08 },
    time: { timeOfDay: options.timeOfDay ?? 6000, day: 1 },
    entities,
    players,
    inventory: {
      items: () => [],
      slots: new Array(46).fill(null),
    },
    registry: options.registry ?? {
      items: {
        777: { name: 'diamond_sword' },
        800: { name: 'golden_apple' },
      },
      effects: {
        19: { name: 'poison' },
        20: { name: 'wither' },
      },
      sounds: {
        501: { name: 'entity.creeper.primed' },
        502: { name: 'block.ender_chest.open' },
      },
    },
    blockAt: (vec) => {
      const k = keyOf(vec.x, vec.y, vec.z);
      if (blocks.has(k)) return blocks.get(k);
      if (options.defaultAir === true) {
        return makeBlock('air', vec.x, vec.y, vec.z, { skyLight: options.defaultSkyLight ?? 15, light: 0 });
      }
      return null;
    },
    quit: () => {},
  });
  return bot;
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  const t0 = performance.now();
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}  (${Math.round(performance.now() - t0)}ms)`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(err);
  }
}

async function main() {
  const tempRoot = await mkdtemp(join(tmpdir(), 'wisp-mc37-'));
  try {
    await test('1. 近场几何升级：2-4格陡降/水/门 stopKind、墙顶材质、室内格数八向、关门防透视、6路标与亮室防误暗角', async () => {
      const blocks = new Map();
      for (let x = -6; x <= 6; x += 1) {
        for (let z = -6; z <= 6; z += 1) {
          blocks.set(keyOf(x, 63, z), makeBlock('stone', x, 63, z, { light: 0, skyLight: 15 }));
          for (let y = 64; y <= 67; y += 1) {
            blocks.set(keyOf(x, y, z), makeBlock('air', x, y, z, { light: 12, skyLight: 15 }));
          }
        }
      }
      // 东面 3 格处陡降 (x=3 挖空 y=60..63)
      for (let y = 60; y <= 63; y += 1) {
        blocks.set(keyOf(3, y, 0), makeBlock('air', 3, y, 0));
      }
      // 南面 3 格处见水 (z=3, y=63)
      blocks.set(keyOf(0, 63, 3), makeBlock('water', 0, 63, 3));
      // 西面 1 格处关着的橡木门 + 门后 2 格处藏岩浆（不得穿透关门泄露）
      blocks.set(keyOf(-1, 64, 0), makeBlock('oak_door', -1, 64, 0, { properties: { open: false, half: 'lower' } }));
      blocks.set(keyOf(-1, 65, 0), makeBlock('oak_door', -1, 65, 0, { properties: { open: false, half: 'upper' } }));
      blocks.set(keyOf(-3, 63, 0), makeBlock('lava', -3, 63, 0));
      // 北面 1 格处木墙 (+3高)
      for (let y = 64; y <= 66; y += 1) {
        blocks.set(keyOf(0, y, -1), makeBlock('oak_planks', 0, y, -1));
      }
      // 放置 5 个工坊设施 + 2 个火把（检验路标上限提升至 6：4 设施 + 2 光源）
      blocks.set(keyOf(1, 64, -2), makeBlock('crafting_table', 1, 64, -2));
      blocks.set(keyOf(2, 64, -2), makeBlock('furnace', 2, 64, -2));
      blocks.set(keyOf(1, 64, 2), makeBlock('enchanting_table', 1, 64, 2));
      blocks.set(keyOf(2, 64, 2), makeBlock('anvil', 2, 64, 2));
      blocks.set(keyOf(1, 64, 1), makeBlock('torch', 1, 64, 1, { light: 14 }));
      blocks.set(keyOf(2, 64, 1), makeBlock('lantern', 2, 64, 1, { light: 15 }));
      // 头顶 y=66 放橡木木板（净空 0，低矮封顶）
      blocks.set(keyOf(0, 66, 0), makeBlock('oak_planks', 0, 66, 0));

      const bot = makeMockBot({ x: 0.5, y: 64, z: 0.5, blocks });
      const geo = sampleLocalGeometry(bot, { x: 0.5, y: 64, z: 0.5 }, { radius: 6 });

      // 关门后岩浆不得泄露进 edges
      assert.equal(geo.edges.some((e) => e.kind === 'lava_edge' && e.directionCn === '西'), false, '关门后岩浆不得透视进 edges');

      // 亮室内(air light=12, floor light=0)不得误判暗角
      assert.equal(geo.darkSpots, undefined, '脚上空气 light=12 时不得因实心地板 light=0 误判暗角');

      const surrLine = formatLocalSurroundingsViewLine(geo);
      assert.ok(surrLine && surrLine.includes('2格后陡降'), `东面 2 格后陡降应透出: ${surrLine}`);
      assert.ok(surrLine && surrLine.includes('2格后见水'), `南面 2 格后见水应透出: ${surrLine}`);
      assert.ok(surrLine && surrLine.includes('(木)'), `北面橡木墙应带材质后缀 (木): ${surrLine}`);

      const geoLine = formatLocalGeometryViewLine(geo);
      assert.ok(geoLine && geoLine.includes('头顶低矮封顶(橡木木板)'), `头顶低矮封顶应带屋顶材质: ${geoLine}`);
      assert.ok(geoLine && geoLine.includes('附魔台') && geoLine.includes('铁砧'), `路标应包含新工坊 POI 并突破 3 格旧上限: ${geoLine}`);
      assert.ok(geoLine && geoLine.includes('火把') && geoLine.includes('灯笼'), `路标应同时保留 2 个光源: ${geoLine}`);

      // 开门后允许探出西侧岩浆
      blocks.set(keyOf(-1, 64, 0), makeBlock('oak_door', -1, 64, 0, { properties: { open: true, half: 'lower' } }));
      const geoOpen = sampleLocalGeometry(bot, { x: 0.5, y: 64, z: 0.5 }, { radius: 6 });
      assert.equal(geoOpen.edges.some((e) => e.kind === 'lava_edge' && e.directionCn === '西'), true, '开门后应正常感知西侧岩浆边缘');

      // 封闭小房间：室内格数 + 八向摘要，不误报【陷坑受困】
      const room = new Map();
      for (let x = -2; x <= 2; x += 1) {
        for (let z = -2; z <= 2; z += 1) {
          room.set(keyOf(x, 63, z), makeBlock('oak_planks', x, 63, z, { skyLight: 0 }));
          const wall = Math.abs(x) === 2 || Math.abs(z) === 2;
          for (let y = 64; y <= 66; y += 1) {
            room.set(keyOf(x, y, z), makeBlock(wall || y === 66 ? 'cobblestone' : 'air', x, y, z, { skyLight: 0, light: 12 }));
          }
        }
      }
      const roomGeo = sampleLocalGeometry(makeMockBot({ x: 0.5, y: 64, z: 0.5, blocks: room }), { x: 0.5, y: 64, z: 0.5 });
      const roomSurr = formatLocalSurroundingsViewLine(roomGeo, { enclosedSheltered: true });
      assert.ok(roomSurr && roomSurr.includes('封闭室内空间') && roomSurr.includes('室内约9格') && roomSurr.includes('八向：'), `封闭室内应带面积与八向: ${roomSurr}`);
      assert.equal(roomSurr.includes('陷坑受困'), false);
    });

    await test('2. 紧凑 8 向周边地貌轮廓 + 自身正前方视线探测（反透视且零禁止词）', async () => {
      const blocks = new Map();
      for (let x = -28; x <= 28; x += 1) {
        for (let z = -28; z <= 28; z += 1) {
          const isWater = x >= 8;
          blocks.set(keyOf(x, 63, z), makeBlock(isWater ? 'water' : 'grass_block', x, 63, z, { biome: isWater ? 'river' : 'plains' }));
          blocks.set(keyOf(x, 64, z), makeBlock('air', x, 64, z, { biome: isWater ? 'river' : 'plains' }));
          blocks.set(keyOf(x, 65, z), makeBlock('air', x, 65, z, { biome: isWater ? 'river' : 'plains' }));
        }
      }
      // 北面正前方 (0, 65, -4) 放一个带牌面的告示牌；后方 (0, 65, -8) 隔石墙藏僵尸
      const sign = makeBlock('oak_sign', 0, 65, -4);
      sign.getSignText = () => ['北门集市'];
      blocks.set(keyOf(0, 65, -4), sign);
      blocks.set(keyOf(0, 65, -6), makeBlock('stone', 0, 65, -6));
      blocks.set(keyOf(0, 64, -6), makeBlock('stone', 0, 64, -6));
      const bot = makeMockBot({
        x: 0.5,
        y: 64,
        z: 0.5,
        yaw: 0, // 面朝北 (-Z)
        pitch: 0,
        blocks,
        defaultAir: true,
        entities: {
          99: { id: 99, name: 'zombie', type: 'mob', position: { x: 0.5, y: 64, z: -8.5 }, height: 1.8, width: 0.6 },
        },
      });

      const macro = sampleMacroTopography(bot, { x: 0.5, y: 64, z: 0.5 }, { radius: 24 });
      const pano = formatMacroPanoramaCompactLine(macro);
      assert.ok(pano && pano.startsWith('- 周边地貌轮廓（±24格）：'), `应产出紧凑地貌轮廓: ${pano}`);
      assert.equal(pano.includes('宏观地貌（'), false, '绝不可包含旧禁止前缀 宏观地貌（');
      assert.ok(pano.includes('水域'), `东侧水域应反映在轮廓中: ${pano}`);

      const forwardLine = formatBotForwardSightlineLine(bot, { maxDistance: 20 });
      assert.ok(forwardLine && forwardLine.includes('正前方所见（面朝北）') && forwardLine.includes('北门集市'), `应命中正前方告示牌: ${forwardLine}`);
      assert.equal(forwardLine.includes('playerGaze'), false);
      assert.equal(forwardLine.includes('视线看向'), false);
      assert.equal(forwardLine.includes('僵尸'), false, '石墙后僵尸不得穿透进正前方所见');
    });

    await test('3. MC 1.21.1 实体分类/元数据/激怒升级/isBaby 白名单/悬崖俯瞰/掉落物聚类与保底', async () => {
      // type='other' 分类
      assert.equal(classifyMcEntity({ type: 'other', name: 'tnt_minecart' }), 'object');
      assert.equal(classifyMcEntity({ type: 'other', name: 'oak_chest_boat' }), 'object');
      assert.equal(classifyMcEntity({ type: 'other', name: 'item_frame' }), 'object');
      assert.equal(classifyMcEntity({ type: 'other', name: 'wind_charge' }), 'object');

      // rawName 优于英文人类 displayName
      assert.equal(
        classifyEntityBucket({ category: 'object', displayName: 'Minecart with TNT', rawName: 'tnt_minecart' }),
        'hazard_entity',
      );
      assert.equal(
        classifyEntityBucket({ category: 'object', displayName: 'Boat with Chest', rawName: 'oak_chest_boat' }),
        'vehicle',
      );

      const entities = {
        e_vil: {
          id: 10,
          name: 'villager',
          type: 'mob',
          position: { x: 3.5, y: 64, z: 0.5 },
          getCustomName: () => ({ toString: () => '老王' }),
          metadata: { 18: { villagerProfession: 9 } }, // Record 形态 + 1.21.1 villagerProfession=图书管理员
        },
        e_bee_calm: {
          id: 11,
          name: 'bee',
          type: 'mob',
          position: { x: 4.5, y: 64, z: 0.5 },
          metadata: [0, 300, null, false, false, false, 0, 0, 0, 10, 0, 0, 0, 0, 0, 0, false, 8, 0], // meta[17]=8 采蜜，meta[18]=0 不激怒
        },
        e_bee_mad: {
          id: 12,
          name: 'bee',
          type: 'mob',
          position: { x: 5.5, y: 64, z: 0.5 },
          metadata: [0, 300, null, false, false, false, 0, 0, 0, 10, 0, 0, 0, 0, 0, 0, false, 0, 200], // meta[18]=200 激怒
        },
        e_wolf_calm: {
          id: 13,
          name: 'wolf',
          type: 'mob',
          position: { x: 6.5, y: 64, z: 0.5 },
          metadata: [0, 300, null, false, false, false, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, false, 0, null, true, 14, 0], // meta[19]=interested, meta[21]=0
        },
        e_wolf_mad: {
          id: 14,
          name: 'wolf',
          type: 'mob',
          position: { x: 7.5, y: 64, z: 0.5 },
          metadata: [0, 300, null, false, false, false, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, false, 0, null, false, 14, 150], // meta[21]=150 激怒
        },
        e_guard: {
          id: 15,
          name: 'guardian',
          type: 'mob',
          position: { x: 8.5, y: 64, z: 0.5 },
          metadata: [0, 300, null, false, false, false, 0, 0, 0, 30, 0, 0, 0, 0, 0, 0, true], // meta[16]=isMovingSpikes，绝非幼年
        },
        e_piglin: {
          id: 16,
          name: 'piglin',
          type: 'mob',
          position: { x: 9.5, y: 64, z: 0.5 },
          metadata: [0, 300, null, false, false, false, 0, 0, 0, 16, 0, 0, 0, 0, 0, 0, false, true], // piglin meta[17]=isBaby
        },
        e_frame: {
          id: 17,
          name: 'item_frame',
          type: 'other',
          position: { x: 2.5, y: 65, z: 0.5 },
          metadata: [0, 300, null, false, false, false, 0, 0, { itemId: 777, itemCount: 1 }],
        },
      };
      const bot = makeMockBot({ x: 0.5, y: 64, z: 0.5, entities });
      const observed = [
        { handle: 'e_vil', rawName: 'villager', displayName: 'Villager', category: 'passive', position: { x: 3.5, y: 64, z: 0.5 }, distance: 3 },
        { handle: 'e_bee_calm', rawName: 'bee', displayName: 'Bee', category: 'passive', position: { x: 4.5, y: 64, z: 0.5 }, distance: 4 },
        { handle: 'e_bee_mad', rawName: 'bee', displayName: 'Bee', category: 'passive', position: { x: 5.5, y: 64, z: 0.5 }, distance: 5 },
        { handle: 'e_wolf_calm', rawName: 'wolf', displayName: 'Wolf', category: 'passive', position: { x: 6.5, y: 64, z: 0.5 }, distance: 6 },
        { handle: 'e_wolf_mad', rawName: 'wolf', displayName: 'Wolf', category: 'passive', position: { x: 7.5, y: 64, z: 0.5 }, distance: 7 },
        { handle: 'e_guard', rawName: 'guardian', displayName: 'Guardian', category: 'hostileMob', position: { x: 8.5, y: 64, z: 0.5 }, distance: 8 },
        { handle: 'e_piglin', rawName: 'piglin', displayName: 'Piglin', category: 'hostileMob', position: { x: 9.5, y: 64, z: 0.5 }, distance: 9 },
        { handle: 'e_frame', rawName: 'item_frame', displayName: 'Item Frame', category: 'object', position: { x: 2.5, y: 65, z: 0.5 }, distance: 2 },
      ];
      const enriched = enrichObservedEntities(observed, bot, { x: 0.5, y: 64, z: 0.5 }, { filterHidden: false });
      const byHandle = new Map(enriched.map((e) => [e.handle, e]));

      assert.equal(byHandle.get('e_vil')?.customName, '老王');
      assert.equal(byHandle.get('e_vil')?.villagerProfession, '图书管理员');
      assert.equal(byHandle.get('e_bee_calm')?.enraged, undefined, '采蜜蜜蜂 meta[17]=8 不得误判激怒');
      assert.equal(byHandle.get('e_bee_calm')?.bucket, 'passive_land');
      assert.equal(byHandle.get('e_bee_mad')?.enraged, true, '蜜蜂 meta[18]>0 应判激怒');
      assert.equal(byHandle.get('e_bee_mad')?.bucket, 'hostile', '激怒蜜蜂应升格 hostile');
      assert.equal(byHandle.get('e_wolf_calm')?.enraged, undefined, '狼 meta[19]=true 不得误判激怒');
      assert.equal(byHandle.get('e_wolf_mad')?.enraged, true, '狼 meta[21]>0 应判激怒');
      assert.equal(byHandle.get('e_wolf_mad')?.bucket, 'hostile', '激怒狼应升格 hostile');
      assert.equal(byHandle.get('e_guard')?.isBaby, undefined, '守卫者 meta[16]=true 绝不可误标幼年');
      assert.equal(byHandle.get('e_piglin')?.isBaby, true, '猪灵 meta[17]=true 应标幼年');
      assert.equal(byHandle.get('e_frame')?.displayedItem, 'diamond_sword', '展示框 Notch Slot 应按 registry 解码');

      // 悬崖俯瞰（有天光 skyLight=10）不被误删，地下密闭洞（skyLight=0）仍被隐藏
      const cliffBlocks = new Map();
      cliffBlocks.set(keyOf(10, 70, 0), makeBlock('air', 10, 70, 0, { skyLight: 10 }));
      cliffBlocks.set(keyOf(10, 71, 0), makeBlock('air', 10, 71, 0, { skyLight: 10 }));
      cliffBlocks.set(keyOf(10, 74, 0), makeBlock('oak_planks', 10, 74, 0, { skyLight: 10 }));
      cliffBlocks.set(keyOf(10, 75, 0), makeBlock('oak_planks', 10, 75, 0, { skyLight: 10 }));
      cliffBlocks.set(keyOf(-10, 50, 0), makeBlock('cave_air', -10, 50, 0, { skyLight: 0 }));
      cliffBlocks.set(keyOf(-10, 51, 0), makeBlock('cave_air', -10, 51, 0, { skyLight: 0 }));
      cliffBlocks.set(keyOf(-10, 54, 0), makeBlock('stone', -10, 54, 0, { skyLight: 0 }));
      cliffBlocks.set(keyOf(-10, 55, 0), makeBlock('stone', -10, 55, 0, { skyLight: 0 }));
      const cliffBot = makeMockBot({ x: 0.5, y: 80, z: 0.5, blocks: cliffBlocks });
      assert.equal(
        isLikelyUndergroundHiddenEntity(cliffBot, { x: 0.5, y: 80, z: 0.5 }, { x: 10.5, y: 70, z: 0.5 }),
        false,
        '悬崖俯瞰露天檐下生物(skyLight=10)不得被误删',
      );
      assert.equal(
        isLikelyUndergroundHiddenEntity(cliffBot, { x: 0.5, y: 80, z: 0.5 }, { x: -9.5, y: 50, z: 0.5 }),
        true,
        '地下无天光岩层封闭洞穴生物(skyLight=0)仍须严格隐藏',
      );

      // 掉落物跨 25 格不误合并 + 满屏动物时 10 格内掉落物保底
      const dropAndAnimals = [
        ...Array.from({ length: 6 }, (_, i) => ({
          handle: `p_${i}`,
          displayName: `Player${i}`,
          category: 'player',
          position: { x: 2 + i, y: 64, z: 0 },
          distance: 2 + i,
        })),
        ...Array.from({ length: 4 }, (_, i) => ({
          handle: `a_${i}`,
          rawName: 'cow',
          displayName: 'cow',
          category: 'passive',
          position: { x: 3 + i, y: 64, z: 2 },
          distance: 3 + i,
        })),
        { handle: 'it_near', displayName: 'item', category: 'item', itemName: 'oak_log', itemCount: 2, position: { x: 2, y: 64, z: 0 }, distance: 2 },
        { handle: 'it_far', displayName: 'item', category: 'item', itemName: 'oak_log', itemCount: 5, position: { x: 27, y: 64, z: 0 }, distance: 27 },
      ];
      const enrichedDrops = enrichObservedEntities(dropAndAnimals, makeMockBot(), { x: 0.5, y: 64, z: 0.5 }, { filterHidden: false });
      const viewText = formatPrioritizedEntitiesViewText(enrichedDrops);
      assert.ok(viewText.includes('橡木原木×2'), `近处掉落物应获得保底展示且不把 25 格外同名堆合并成 ×7: ${viewText}`);
      assert.equal(viewText.includes('橡木原木×7'), false, '相距 25 格的同名掉落物绝不得合并到一起');
    });

    await test('4. 玩家视线 Raycast：穿透玻璃与开门、命中拉杆/作物/多层雪、1.21.1 type=other 掉落物', async () => {
      const blocks = new Map();
      // 玻璃窗后箱子
      blocks.set(keyOf(2, 65, 0), makeBlock('glass_pane', 2, 65, 0));
      blocks.set(keyOf(4, 65, 0), makeBlock('chest', 4, 65, 0));
      // 开着的门后熔炉
      blocks.set(keyOf(0, 65, 2), makeBlock('oak_door', 0, 65, 2, { properties: { open: true } }));
      blocks.set(keyOf(0, 65, 4), makeBlock('furnace', 0, 65, 4));
      // 关着的门挡住熔炉
      blocks.set(keyOf(-2, 65, 0), makeBlock('oak_door', -2, 65, 0, { properties: { open: false } }));
      blocks.set(keyOf(-4, 65, 0), makeBlock('furnace', -4, 65, 0));
      // 空碰撞箱交互块：拉杆与 3 层积雪
      blocks.set(keyOf(0, 65, -3), makeBlock('lever', 0, 65, -3, { boundingBox: 'empty' }));
      blocks.set(keyOf(0, 64, -5), makeBlock('snow', 0, 64, -5, { boundingBox: 'empty', properties: { layers: 3 } }));

      const entities = {
        701: {
          id: 701,
          name: 'item',
          type: 'other',
          kind: 'UNKNOWN',
          position: { x: 3.5, y: 65.3, z: 3.5 },
          metadata: { 8: { itemId: 800, itemCount: 4 } },
        },
        702: {
          id: 702,
          name: 'wolf',
          type: 'mob',
          position: { x: -3.5, y: 64.5, z: -3.5 },
          getCustomName: () => ({ toString: () => '旺财' }),
        },
      };
      const bot = makeMockBot({ blocks, entities, defaultAir: true });
      const mkSpeaker = (yaw, pitch = 0, pos = { x: 0.5, y: 64, z: 0.5 }) => ({
        id: 2,
        username: 'Master',
        name: 'player',
        type: 'player',
        position: pos,
        headYaw: yaw,
        yaw,
        pitch,
      });

      const glassHit = raycastPlayerGaze(bot, mkSpeaker(-Math.PI / 2), { maxDistance: 8 });
      assert.equal(glassHit?.kind, 'block');
      assert.equal(glassHit?.blockName, 'chest', '应穿透 glass_pane 命中窗后箱子');

      const openDoorHit = raycastPlayerGaze(bot, mkSpeaker(Math.PI), { maxDistance: 8 });
      assert.equal(openDoorHit?.kind, 'block');
      assert.equal(openDoorHit?.blockName, 'furnace', '应穿透开着的门命中门后熔炉');

      const closedDoorHit = raycastPlayerGaze(bot, mkSpeaker(Math.PI / 2), { maxDistance: 8 });
      assert.equal(closedDoorHit?.kind, 'block');
      assert.equal(closedDoorHit?.blockName, 'oak_door', '关着的门必须阻挡视线');

      const leverHit = raycastPlayerGaze(bot, mkSpeaker(0), { maxDistance: 8 });
      assert.equal(leverHit?.kind, 'block');
      assert.equal(leverHit?.blockName, 'lever', 'boundingBox=empty 的拉杆必须可被视线命中');

      const itemHit = raycastPlayerGaze(bot, mkSpeaker(-Math.PI * 0.75), { maxDistance: 8 });
      assert.equal(itemHit?.kind, 'entity');
      assert.ok(itemHit?.displayName.includes('金苹果×4'), `1.21.1 type=other 掉落物应按 registry 解码: ${itemHit?.displayName}`);

      const wolfHit = raycastPlayerGaze(bot, mkSpeaker(Math.PI * 0.25), { maxDistance: 8 });
      assert.equal(wolfHit?.kind, 'entity');
      assert.ok(wolfHit?.displayName.includes('旺财'), `ChatMessage 自定义名应解析: ${wolfHit?.displayName}`);
    });

    await test('5. 本体感知（乘船水面/潜行眼高/岩浆悬边）+ 短期足迹静止不卡死 + 下界禁昼夜 + 动态事件/WorldLedger', async () => {
      // 5a. 乘船在水面上不报干地
      const waterBlocks = new Map();
      waterBlocks.set(keyOf(0, 64, 0), makeBlock('air', 0, 64, 0));
      waterBlocks.set(keyOf(0, 65, 0), makeBlock('air', 0, 65, 0));
      waterBlocks.set(keyOf(0, 63, 0), makeBlock('water', 0, 63, 0));
      const boatBot = makeMockBot({
        x: 0.5,
        y: 64,
        z: 0.5,
        blocks: waterBlocks,
        vehicle: { name: 'oak_boat' },
        oxygenLevel: 4, // 模拟 Mineflayer 4.39.0 污染的 bot.oxygenLevel
        selfMetadata: [0, undefined, null, false, false, false, 0, 0, 0, 20],
      });
      const boatProp = sampleProprioception(boatBot, { health: 20, food: 20, oxygen: 20, position: { x: 0.5, y: 64, z: 0.5 }, inWater: false });
      assert.notEqual(boatProp.medium, 'dry_land', '水面乘船绝不可报 dry_land');
      assert.equal(boatProp.mediumLabelCn.includes('干地'), false);
      assert.equal(boatProp.oxygenLevel, 20, '陆地/船面 metadata[1] 缺失时不得回退到污染的 bot.oxygenLevel');

      // 5b. 潜行眼高 1.27 在 y+1 实心低檐下不误报窒息
      const crouchBlocks = new Map();
      crouchBlocks.set(keyOf(0, 63, 0), makeBlock('stone', 0, 63, 0));
      crouchBlocks.set(keyOf(0, 64, 0), makeBlock('air', 0, 64, 0));
      crouchBlocks.set(keyOf(0, 65, 0), makeBlock('air', 0, 65, 0));
      crouchBlocks.set(keyOf(0, 66, 0), makeBlock('stone', 0, 66, 0)); // y=64.5+1.62=66.12(站立卡头), y=64.5+1.27=65.77(潜行安全)
      const crouchBot = makeMockBot({
        x: 0.5,
        y: 64.5,
        z: 0.5,
        blocks: crouchBlocks,
        crouching: true,
        selfMetadata: [0, 300, null, false, false, false, 5, 0, 0, 20],
      });
      const crouchProp = sampleProprioception(crouchBot, { health: 20, food: 20, oxygen: 20, position: { x: 0.5, y: 64.5, z: 0.5 }, inWater: false });
      assert.equal(crouchProp.suffocating, false, '潜行眼高 1.27 处于空气格时不得误报窒息');

      // 5c. 脚边悬在岩浆上但角踩石头不误报 lava
      const ledgeBlocks = new Map();
      ledgeBlocks.set(keyOf(0, 64, 0), makeBlock('air', 0, 64, 0));
      ledgeBlocks.set(keyOf(0, 65, 0), makeBlock('air', 0, 65, 0));
      ledgeBlocks.set(keyOf(0, 63, 0), makeBlock('lava', 0, 63, 0));
      ledgeBlocks.set(keyOf(-1, 63, 0), makeBlock('stone', -1, 63, 0));
      const ledgeBot = makeMockBot({ x: 0.1, y: 64, z: 0.5, onGround: true, blocks: ledgeBlocks });
      const ledgeProp = sampleProprioception(ledgeBot, { health: 20, food: 20, oxygen: 20, position: { x: 0.1, y: 64, z: 0.5 }, inWater: false });
      assert.equal(ledgeProp.medium, 'dry_land', '角踩实心石台且未入岩浆时不得误报身处岩浆');

      // 5d. 短期足迹：静止待命 10 次绝不误报卡脚
      const trail = new ShortTermTrail();
      for (let i = 0; i < 10; i += 1) {
        trail.recordSample({ x: 0.5, y: 64, z: 0.5 }, 'dry_land', '平原', 'overworld', { isMoving: false });
      }
      const idleSnap = trail.snapshot({ x: 0.5, y: 64, z: 0.5 });
      assert.equal(idleSnap.stuck, false, '待命静止采样不得触发 stuck');
      assert.equal(formatShortTermTrailViewLine(idleSnap, 'dry_land', { isActivelyMoving: false }), null);

      // 5e. 下界禁昼夜/幻翼叙事与天色槽，skipSlots=true 跳过冗余槽位
      const nar = new McNarrativeTracker();
      const netherVitalsText = formatMcVitalsSlotText(
        { health: 20, food: 20, oxygen: 20, position: { x: 0, y: 64, z: 0 }, inWater: false },
        { dimension: 'the_nether', timeOfDay: 13000, isRaining: false },
      );
      assert.equal(netherVitalsText?.includes('天色'), false, `下界不应显示天色: ${netherVitalsText}`);
      const t1 = nar.evaluateTick({
        entityId: 'mc1',
        vitals: { health: 20, food: 20, oxygen: 20, position: { x: 0, y: 64, z: 0 }, inWater: false },
        observed: [{ handle: 'spec1', displayName: 'Spec', category: 'player', distance: 3, isSpectator: true }],
        extras: { dimension: 'the_nether', timeOfDay: 6000, isRaining: false },
        skipSlots: true,
        nowMs: 1000,
        occurredAt: '2026-01-01T00:00:01.000Z',
      });
      assert.equal(t1.sceneSlot, null);
      assert.equal(t1.vitalsSlot, null);
      const t2 = nar.evaluateTick({
        entityId: 'mc1',
        vitals: { health: 20, food: 20, oxygen: 20, position: { x: 0, y: 64, z: 0 }, inWater: false },
        observed: [],
        extras: { dimension: 'the_nether', timeOfDay: 13500, isRaining: false },
        skipSlots: true,
        nowMs: 5000,
        occurredAt: '2026-01-01T00:00:05.000Z',
      });
      assert.equal(t2.narratives.some((n) => n.category === 'world.dusk'), false, '下界不得发射入夜预警');
      assert.equal(t2.narratives.some((n) => n.category === 'companion.distance'), false, '旁观玩家离开不得触发同伴走散');

      // 5f. 动态事件：ender_chest.open + 下划线音效 + 数字药水 ID + bossBar delete + 凝视防挂机刷屏
      assert.equal(classifySoundEvent('block.ender_chest.open', { x: 3, y: 64, z: 0 }, { x: 0, y: 64, z: 0 })?.category, 'chest_open');
      assert.equal(classifySoundEvent('entity_creeper_primed', { x: 3, y: 64, z: 0 }, { x: 0, y: 64, z: 0 })?.category, 'creeper_primed');
      assert.equal(formatEffectNameCn(19), '中毒');
      assert.equal(formatEffectNameCn('effect_20'), '凋零');

      const evBuf = new RecentDynamicEventsBuffer();
      evBuf.push({ key: 'bossbar:w1', category: 'boss_bar', summary: '首领血条：凋灵(80%)', nowMs: 1000 });
      assert.ok(evBuf.formatLine(1500)?.includes('凋灵'));
      assert.equal(evBuf.delete('bossbar:w1'), true);
      assert.equal(evBuf.formatLine(1600), null, 'bossBarDeleted 应清除对应血条条目');

      const nv = new NonVerbalSignalTracker();
      const target = { key: 'b:chest:3,64,0', label: '箱子', position: { x: 3, y: 64, z: 0 } };
      assert.equal(nv.recordGazeSample('Master', target, 1_000), null);
      assert.equal(nv.recordGazeSample('Master', target, 2_000), null);
      assert.ok(nv.recordGazeSample('Master', target, 3_000) !== null, '首次连续注视应触发一次');
      // 冷却过后仍盯着同一目标（挂机发呆），不得重复刷屏
      assert.equal(nv.recordGazeSample('Master', target, 30_000), null);
      assert.equal(nv.recordGazeSample('Master', target, 31_000), null);
      assert.equal(nv.recordGazeSample('Master', target, 32_000), null, '未移开视线持续发呆不得重复触发');
      // 移开视线后再重新注视，恢复可触发
      nv.recordGazeSample('Master', null, 33_000);
      nv.recordGazeSample('Master', target, 34_000);
      nv.recordGazeSample('Master', target, 35_000);
      assert.ok(nv.recordGazeSample('Master', target, 36_000) !== null, '移开后再次注视应恢复触发');

      // 5g. WorldLedger：门设施不误删、熔炉换箱子正确驱逐
      const fp = computeWorldFingerprint({ host: '127.0.0.1', port: 25565, dimension: 'overworld', spawnPoint: { x: 0, y: 64, z: 0 } });
      const ledger = new WorldLedger({
        worldNotes: null,
        fingerprint: fp,
        dimension: 'overworld',
        detailFilePath: join(tempRoot, 'ledger-detail.json'),
      });
      await ledger.recordBaseWorkshop({
        baseName: '小屋',
        center: { x: 0, y: 64, z: 0 },
        utilities: [
          { kind: 'door', position: { x: 2, y: 64, z: 0 } },
          { kind: 'furnace', position: { x: -2, y: 64, z: 0 } },
        ],
      });
      const verifyBlocks = new Map();
      verifyBlocks.set(keyOf(2, 64, 0), makeBlock('oak_door', 2, 64, 0));
      verifyBlocks.set(keyOf(-2, 64, 0), makeBlock('chest', -2, 64, 0)); // 熔炉被换成箱子
      const verifyBot = makeMockBot({ x: 0.5, y: 64, z: 0.5, blocks: verifyBlocks });
      // 连续核验 2 次以触发双帧确认清理
      await ledger.verifyNearbyBaseWorkshops(verifyBot, { x: 0.5, y: 64, z: 0.5 }, 'overworld');
      await ledger.verifyNearbyBaseWorkshops(verifyBot, { x: 0.5, y: 64, z: 0.5 }, 'overworld');
      const baseAfter = ledger.listCachedBasesSync()[0];
      assert.ok(baseAfter?.utilities.some((u) => u.kind === 'door'), 'door 设施面对 oak_door 时必须保留');
      assert.equal(baseAfter?.utilities.some((u) => u.kind === 'furnace'), false, '熔炉被替换为箱子后必须被驱逐');
    });

    await test('6. CharacterRuntime 端到端：实时下蹲事件、数字音效/药水/Boss条消失、遮挡指看诚实提示与视野确定性', async () => {
      const blocks = new Map();
      for (let x = -10; x <= 10; x += 1) {
        for (let z = -10; z <= 10; z += 1) {
          blocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z, { biome: 'plains' }));
          blocks.set(keyOf(x, 64, z), makeBlock('air', x, 64, z, { biome: 'plains' }));
          blocks.set(keyOf(x, 65, z), makeBlock('air', x, 65, z, { biome: 'plains' }));
        }
      }
      // 机器人位于 (0.5,64,0.5) 面朝北；正前方 (0,65,-3) 放一个箱子
      blocks.set(keyOf(0, 65, -3), makeBlock('chest', 0, 65, -3));
      // 东侧 x=3 修一堵 3 格高实心石墙；墙后 (5,65,0) 放钻石块，玩家 Master 在 (4.5,64,0.5) 朝东看钻石块（被墙遮挡于机器人）
      for (let z = -3; z <= 3; z += 1) {
        for (let y = 64; y <= 66; y += 1) {
          blocks.set(keyOf(3, y, z), makeBlock('stone', 3, y, z));
        }
      }
      blocks.set(keyOf(6, 65, 0), makeBlock('diamond_block', 6, 65, 0));

      const masterEnt = {
        id: 20,
        type: 'player',
        username: 'Master',
        name: 'Master',
        position: { x: 4.5, y: 64, z: 0.5 },
        headYaw: -Math.PI / 2, // 朝东 (+X)
        yaw: -Math.PI / 2,
        pitch: 0,
      };
      const bot = makeMockBot({
        x: 0.5,
        y: 64,
        z: 0.5,
        yaw: 0,
        pitch: 0,
        blocks,
        defaultAir: true,
        entities: { 20: masterEnt },
        players: { Master: { username: 'Master', gamemode: 0, entity: masterEnt } },
      });

      const runner = new WorkerScriptRunner({ maxMemoryMb: 64 });
      const store = new BehaviorScriptStore({
        dataDir: join(tempRoot, 'behaviors'),
        builtins: loadBuiltinBehaviors(),
        validator: runner,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const conn = new McConnection(
        {
          host: '127.0.0.1',
          port: 25565,
          username: 'DeepSeek',
          offlineMode: true,
          viewDistance: 32,
        },
        makeMineflayerFactory(() => {
          queueMicrotask(() => bot.emit('spawn'));
          return bot;
        }),
      );
      await conn.connect();
      const observations = [];
      let simNow = 1_000_000;
      const rt = new CharacterRuntime({
        entityId: 'mc:DeepSeek',
        username: 'DeepSeek',
        connection: conn,
        scriptStore: store,
        scriptRunner: runner,
        haltBarrier: new PerEntityHaltBarrier('mc:DeepSeek'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        defaultViewDistance: 32,
        blackboxOptions: { enabled: false },
        isUserAccount: (name) => name === 'Master',
        onObservation: (obs) => observations.push(obs),
        onActionRecord: () => {},
        onError: () => {},
        now: () => simNow,
      });
      try {
        // 1) 实时 entityCrouch / entityUncrouch 毫秒级触发连续下蹲致意
        simNow += 200;
        bot.emit('entityCrouch', masterEnt);
        simNow += 200;
        bot.emit('entityUncrouch', masterEnt);
        simNow += 200;
        bot.emit('entityCrouch', masterEnt);
        simNow += 200;
        bot.emit('entityUncrouch', masterEnt);
        simNow += 200;
        bot.emit('entityCrouch', masterEnt);
        assert.ok(
          observations.some((o) => o.meta?.kind === 'nonverbal_crouch'),
          '实时 entityCrouch/entityUncrouch 应即时触发下蹲打招呼',
        );

        // 2) 数字 soundId / 数字 effectId / bossBarDeleted 均正常解析与清理
        bot.emit('hardcodedSoundEffectHeard', 501, 'hostile', { x: 2, y: 64, z: 0 });
        bot.emit('entityEffect', { id: 1 }, { id: 19, amplifier: 0, duration: 200 });
        bot.emit('bossBarCreated', { uuid: 'b1', title: '末影龙', health: 0.5 });
        const dynBefore = rt.getRecentDynamicEventsLine();
        assert.ok(dynBefore?.includes('苦力怕嗤嗤引信声'), `数字 soundId 501 应解析为苦力怕引信声: ${dynBefore}`);
        assert.ok(dynBefore?.includes('中毒'), `数字 effectId 19 应解析为中毒: ${dynBefore}`);
        assert.ok(dynBefore?.includes('末影龙'), `bossBarCreated 应入动态变化: ${dynBefore}`);
        bot.emit('bossBarDeleted', { uuid: 'b1' });
        const dynAfter = rt.getRecentDynamicEventsLine();
        assert.equal(dynAfter?.includes('末影龙') ?? false, false, `bossBarDeleted 应清除旧血条: ${dynAfter}`);

        // 3) 玩家看墙后钻石块时：聊天既不自动附带视线也不透视；按需调用 inspectPlayerGaze / mc_observe(player_gaze) 返回遮挡方位且不透视
        observations.length = 0;
        bot.emit('chat', 'Master', '你看那边是什么？');
        const chatObs = observations.find((o) => o.kind === 'chat');
        assert.ok(chatObs, '应收到聊天观察');
        assert.equal(chatObs.content.includes('钻石块'), false, '绝不可穿墙透视墙后钻石块');
        assert.equal(chatObs.meta?.playerGaze, undefined, '入站聊天不得自动挂载 playerGaze');
        assert.equal(chatObs.content.includes('指看'), false, '入站聊天不得自动拼接视线方向');

        const masterGaze = rt.inspectPlayerGaze({ playerName: 'Master' });
        assert.equal(masterGaze.ok, true);
        assert.equal(masterGaze.kind, 'occluded');
        assert.equal(masterGaze.visible, false);
        assert.equal(masterGaze.text.includes('钻石块'), false, '按需查询同样绝不可透视墙后钻石块');
        assert.ok(
          masterGaze.text.includes('朝东方向指看') && masterGaze.text.includes('被遮挡'),
          `按需查询应给出诚实的非透视方位遮挡提示: ${masterGaze.text}`,
        );
        const masterGazeViaTool = await createMcTools(rt)
          .find((t) => t.name === 'mc_observe')
          .execute({ scope: 'player_gaze', playerName: 'Master' }, {});
        assert.equal(masterGazeViaTool.ok, true);
        assert.equal(masterGazeViaTool.kind, 'occluded');
        assert.equal(masterGazeViaTool.visible, false);
        assert.equal(String(masterGazeViaTool.text).includes('钻石块'), false);

        // 4) renderWorldView 含正前方所见 + 周边地貌轮廓 + 主人标签，且重复调用字节级一致
        const viewA = await rt.renderWorldView();
        const viewB = await rt.renderWorldView();
        assert.ok(viewA !== null);
        assert.equal(viewB, viewA, 'renderWorldView 连续调用必须保持字节级确定性');
        assert.ok(viewA.includes('- 正前方所见（面朝北）：箱子'), `应显示正前方箱子: ${viewA}`);
        assert.ok(viewA.includes('- 周边地貌轮廓（±64格）：'), `应显示 1 行周边地貌轮廓: ${viewA}`);
        assert.ok(viewA.includes('Master（玩家·主人'), `显式配置的主人应带 玩家·主人 标签: ${viewA}`);
        assert.equal(viewA.includes('playerGaze'), false);
        assert.equal(viewA.includes('视线看向'), false);
        assert.equal(viewA.includes('宏观地貌（'), false);
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }

  console.log(`\nMC37 汇总：${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
