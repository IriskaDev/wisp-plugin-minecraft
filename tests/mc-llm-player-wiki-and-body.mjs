/**
 * MC19 离线专项测试：LLM 玩家身体与只读 Wiki 查询升级。
 *
 * 覆盖：
 *   1. MC 只读 Wiki（MC_PLAYBOOK_PROVIDER.search + createMcPlaybookProvider({ getRegistry }) + <= PLAY_PLAYBOOK_INDEX_MAX_CHARS 索引预算）；
 *   2. 严格封闭庇护所判定 isPositionEnclosedShelter（过滤 2 面浅坑与单格悬檐，接受 3 向围合多格顶棚）与诚实 L1 元数据/日志/叙事；
 *   3. 新增内置任务 #25 eat_food 与 McSupervisor 取消后台自动进食（交由角色自主进食）；
 *   4. mine_visible_block(count) 连续挖掘、summarizeNearbyTerrainResources 与 world-view 附近可采资源/当前持续行动；
 *   5. task-finished 节流观察唤醒（>= 2.5s，排除 look_around）与 McGameAdapter maxStepsPerTurn=6；
 *   6. 20s 内连续 3 次避险反射断环（暂停循环持续 Mode 转 idle 并通知慢脑）；
 *   7. DEFAULT_MODE === 'idle' 与自放生肉状态槽长度门禁。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLAY_PLAYBOOK_INDEX_MAX_CHARS, PLAY_PLAYBOOK_SECTION_MAX_CHARS } from '@wisp/play-api';

const DIST_DIR = new URL('../dist/', import.meta.url);

async function importDist(relPath) {
  return import(new URL(relPath, DIST_DIR).href);
}

const mcPluginModule = await importDist('index.js');
const {
  default: mcPlugin,
  BUILTIN_TASK_NAMES,
  MC_PLAYBOOK_PROVIDER,
  createMcPlaybookProvider,
  registerMcEntityTools,
  loadBuiltinBehaviors,
  CharacterRuntime,
  McSupervisor,
  PerEntityHaltBarrier,
  WorkerScriptRunner,
  BehaviorScriptStore,
  McConnection,
} = mcPluginModule;

const {
  isPositionEnclosedShelter,
  isPositionSheltered,
  summarizeNearbyTerrainResources,
} = await importDist('primitives/world.js');
const {
  McNarrativeTracker,
  formatMcInventorySlotText,
  formatMcSurvivalReadinessSummary,
} = await importDist('perception/narrative.js');
const { McReflexChannels } = await importDist('reflex/channels.js');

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

async function waitFor(pred, timeoutMs = 6000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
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

function makeBlock(name, pos, opts = {}) {
  const isAir = name === 'air' || name === 'cave_air' || name === 'void_air';
  return {
    name,
    type: opts.type ?? (isAir ? 0 : 1),
    metadata: 0,
    diggable: !isAir,
    boundingBox: opts.boundingBox ?? (isAir ? 'empty' : 'block'),
    shapes: opts.shapes ?? (isAir ? [] : [[0, 0, 0, 1, 1, 1]]),
    position: makeVec3(pos.x, pos.y, pos.z),
    light: opts.light ?? 12,
    skyLight: opts.skyLight ?? 0,
    getProperties: opts.getProperties ?? (() => ({})),
    ...(opts.open !== undefined ? { open: opts.open } : {}),
    canHarvest: () => true,
  };
}

function buildFlatMap(minX, maxX, minZ, maxZ, floorY = 63) {
  const map = new Map();
  for (let x = minX; x <= maxX; x += 1) {
    for (let z = minZ; z <= maxZ; z += 1) {
      map.set(`${x},${floorY},${z}`, makeBlock('grass_block', { x, y: floorY, z }));
    }
  }
  return map;
}

function readBlockFromMap(map, pos, floorY = 63) {
  const p = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
  const hit = map.get(`${p.x},${p.y},${p.z}`);
  if (hit) return hit;
  if (p.y <= floorY) return makeBlock('dirt', p);
  return makeBlock('air', p);
}

function createFakeBotFromMap(map, startPos = { x: 0.5, y: 64, z: 0.5 }, opts = {}) {
  const bot = new EventEmitter();
  let items = (opts.items ?? []).map((it, idx) => ({
    name: it.name,
    count: it.count,
    type: it.type ?? 100 + idx,
    slot: 36 + idx,
    metadata: null,
    stackSize: 64,
  }));
  let pos = makeVec3(startPos.x, startPos.y, startPos.z);

  bot.username = opts.username ?? 'Arona_Wiki';
  bot.health = opts.health ?? 20;
  bot.food = opts.food ?? 20;
  bot.heldItem = items[0] ?? null;
  bot.entities = opts.entities ?? {};
  bot.registry = opts.registry ?? null;
  bot.time = { timeOfDay: opts.timeOfDay ?? 6000, day: 1 };
  bot.physics = { gravity: 0.08 };
  bot.isSleeping = false;
  bot.entity = {
    id: 1,
    position: pos,
    velocity: makeVec3(0, 0, 0),
    yaw: 0,
    pitch: 0,
    onGround: true,
    isInWater: false,
    isInLava: false,
  };
  bot.inventory = {
    slots: new Array(46).fill(null),
    emptySlotCount: () => Math.max(0, 36 - items.length),
    items: () => items,
  };
  bot._setItems = (next) => {
    items = next.map((it, idx) => ({
      name: it.name,
      count: it.count,
      type: it.type ?? 100 + idx,
      slot: 36 + idx,
      metadata: null,
      stackSize: 64,
    }));
  };
  bot.blockAt = (v) => readBlockFromMap(map, v, opts.floorY ?? 63);
  bot.lookAt = async () => {};
  bot.look = async () => {};
  bot.equip = async (it) => {
    bot.heldItem = it ?? null;
  };
  bot.consume = async () => {
    bot.food = Math.min(20, (bot.food ?? 12) + 8);
  };
  bot.dig = async (blk) => {
    const p = blk?.position;
    if (p) {
      map.delete(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`);
    }
  };
  bot.placeBlock = async (ref, face) => {
    const target = {
      x: Math.floor(ref.position.x + face.x),
      y: Math.floor(ref.position.y + face.y),
      z: Math.floor(ref.position.z + face.z),
    };
    map.set(`${target.x},${target.y},${target.z}`, makeBlock('cobblestone', target));
  };
  bot.activateItem = () => {};
  bot.deactivateItem = () => {};
  bot.setControlState = () => {};
  bot.clearControlStates = () => {};
  bot.waitForTicks = async () => {};
  bot.chat = () => {};
  bot.quit = () => {};
  bot.pathfinder = {
    setMovements: () => {},
    setGoal: (goal) => {
      if (goal && typeof goal.x === 'number' && typeof goal.y === 'number' && typeof goal.z === 'number') {
        pos = makeVec3(goal.x + 0.5, goal.y, goal.z + 0.5);
        bot.entity.position = pos;
      }
    },
    isMoving: () => false,
    stop: () => {},
  };
  return bot;
}

function createFakeCordisPluginHost() {
  const registeredAdapters = new Map();
  const triggers = [];
  const tools = [];
  const prompts = [];
  const ctx = {
    kernel: {
      dataDir: null,
      gate: {
        phase: 'running',
        running: true,
        onPhaseChange: () => () => {},
      },
    },
    play: {
      registerGame(adapter) {
        registeredAdapters.set(adapter.gameId, adapter);
        return () => registeredAdapters.delete(adapter.gameId);
      },
      isUserAccount: () => false,
      recordSighting: async () => {},
      reportState: () => {},
      clearState: () => {},
      recordAction: () => ({ seq: 1 }),
      clearActionLog: () => {},
    },
    on: () => () => {},
    effect: () => () => {},
  };
  const makeScope = (entityId) => ({
    entityId,
    ctx: {
      tools: {
        register: (t) => {
          tools.push(t);
          return () => {};
        },
      },
      prompts: {
        context: (p) => {
          prompts.push(p);
          return () => {};
        },
      },
    },
    async enqueueTrigger(input) {
      triggers.push(input);
      return { status: 'responded', turnId: `t-${triggers.length}` };
    },
  });
  return { ctx, registeredAdapters, triggers, tools, prompts, makeScope };
}

const tempDir = mkdtempSync(join(tmpdir(), 'wisp-mc19-'));

try {
  await test('1. MC Read-Only Wiki: 静态百科、动态 Registry 配方/掉落查询、章节兜底与索引预算 <= PLAY_PLAYBOOK_INDEX_MAX_CHARS', () => {
    const idx = MC_PLAYBOOK_PROVIDER.getIndex('ent_wiki');
    const serialized = JSON.stringify(idx);
    assert.ok(
      [...serialized].length <= PLAY_PLAYBOOK_INDEX_MAX_CHARS,
      `MC PlaybookIndex 必须 <= ${PLAY_PLAYBOOK_INDEX_MAX_CHARS} 码点，实际 ${[...serialized].length}`,
    );
    assert.ok(idx.guardrails[0].includes('非强制陪伴') === false && idx.guardrails[0].includes('idle'), idx.guardrails[0]);
    assert.ok(idx.guardrails[0].includes('play_consult_playbook'), idx.guardrails[0]);

    // 静态百科检索：石炉/熔炉、生牛肉、圆石、回血
    const hitFurnace = MC_PLAYBOOK_PROVIDER.search('ent_wiki', '怎么合石炉烤生牛肉');
    assert.ok(hitFurnace.entries.length > 0);
    assert.ok(hitFurnace.entries.some((e) => e.id === 'wiki:furnace' && e.content.includes('圆石 ×8')));
    assert.ok(hitFurnace.entries.some((e) => e.id === 'wiki:raw_meat_and_cooking'));

    const hitEat = MC_PLAYBOOK_PROVIDER.search('ent_wiki', '饥饿 回血 eat_food');
    assert.ok(hitEat.entries.some((e) => e.id === 'wiki:eating_and_healing' && e.content.includes('eat_food')));

    const hitScaf = MC_PLAYBOOK_PROVIDER.search('ent_wiki', '脚手架');
    assert.ok(hitScaf.entries.some((e) => e.id === 'wiki:scaffolding' && e.content.includes('bamboo') && e.content.includes('string')));

    // 中后期远期企划百科检索：末影龙、下界要塞/酿造、珍稀方块/遗迹
    const hitDragon = MC_PLAYBOOK_PROVIDER.search('ent_wiki', '末影龙怎么打');
    assert.ok(hitDragon.entries.some((e) => e.id === 'wiki:end_and_ender_dragon' && e.content.includes('末地水晶')));

    const hitFortress = MC_PLAYBOOK_PROVIDER.search('ent_wiki', '下界要塞 酿造 抗火药水');
    assert.ok(hitFortress.entries.some((e) => e.id === 'wiki:nether_fortress_and_brewing' && e.content.includes('brewing_stand')));

    const hitRare = MC_PLAYBOOK_PROVIDER.search('ent_wiki', '珍稀方块 紫晶洞 海底神殿');
    assert.ok(hitRare.entries.some((e) => e.id === 'wiki:rare_materials_and_biomes' && e.content.includes('海晶灯')));

    const hitNameTag = MC_PLAYBOOK_PROVIDER.search('ent_wiki', '命名牌 name tag 怎么用 铁砧');
    assert.ok(hitNameTag.entries.some((e) => e.id === 'wiki:name_tag_and_anvil' && e.content.includes('铁砧')));

    const hitTame = MC_PLAYBOOK_PROVIDER.search('ent_wiki', '怎么驯狼喂骨头');
    assert.ok(hitTame.entries.some((e) => e.id === 'wiki:pet_taming_and_entity_interact' && e.content.includes('interact_entity')));

    for (const topic of idx.topics) {
      const sec = MC_PLAYBOOK_PROVIDER.getSection('ent_wiki', topic.sectionId);
      assert.ok(sec !== null, `playbook section 缺失: ${topic.sectionId}`);
      assert.ok(
        [...sec.content].length <= PLAY_PLAYBOOK_SECTION_MAX_CHARS,
        `playbook section ${topic.sectionId} 超出字符上限 ${PLAY_PLAYBOOK_SECTION_MAX_CHARS}: ${[...sec.content].length}`,
      );
    }

    // 动态 bot.registry 查非常规物品配方（铁桶 bucket、玻璃板 glass_pane、钻石镐 diamond_pickaxe）、方块掉落（raw_iron）、食物数值与畸形字段/原型键容错
    const mockRegistry = {
      items: {
        4: { id: 4, name: 'cobblestone' },
        20: { id: 20, name: 'glass' },
        102: { id: 102, name: 'glass_pane' },
        264: { id: 264, name: 'diamond' },
        274: { id: 274, name: 'stone_pickaxe' },
        276: { id: 276, name: 'diamond_sword' },
        277: { id: 277, name: 'diamond_shovel' },
        278: { id: 278, name: 'diamond_pickaxe' },
        279: { id: 279, name: 'diamond_axe' },
        280: { id: 280, name: 'stick' },
        293: { id: 293, name: 'diamond_hoe' },
        811: { id: 811, name: 'iron_ingot' },
        880: { id: 880, name: 'raw_iron' },
        908: { id: 908, name: 'bucket' },
        989: { id: 989, name: 'cooked_beef' },
        998: { id: 998, name: 'constructor' },
      },
      blocks: {
        908: { id: 908, name: 'barrier', displayName: 'Barrier' },
      },
      itemsByName: {
        diamond_ore: { id: 56, name: 'diamond_ore', displayName: 'Diamond Ore' },
        deepslate_diamond_ore: { id: 57, name: 'deepslate_diamond_ore', displayName: 'Deepslate Diamond Ore' },
        diamond_block: { id: 58, name: 'diamond_block', displayName: 'Diamond Block' },
        diamond: { id: 264, name: 'diamond', displayName: 'Diamond' },
        diamond_sword: { id: 276, name: 'diamond_sword', displayName: 'Diamond Sword' },
        diamond_shovel: { id: 277, name: 'diamond_shovel', displayName: 'Diamond Shovel' },
        diamond_axe: { id: 279, name: 'diamond_axe', displayName: 'Diamond Axe' },
        diamond_hoe: { id: 293, name: 'diamond_hoe', displayName: 'Diamond Hoe' },
        stone_pickaxe: { id: 274, name: 'stone_pickaxe', displayName: 'Stone Pickaxe' },
        bucket: { id: 908, name: 'bucket', displayName: 'Bucket' },
        glass: { id: 20, name: 'glass', displayName: 'Glass' },
        glass_pane: { id: 102, name: 'glass_pane', displayName: 'Glass Pane' },
        diamond_pickaxe: { id: 278, name: 'diamond_pickaxe', displayName: 'Diamond Pickaxe' },
        raw_iron: { id: 880, name: 'raw_iron', displayName: 'Raw Iron' },
        cooked_beef: { id: 989, name: 'cooked_beef', displayName: 'Steak' },
        broken_item: { id: 999, name: 'broken_item', displayName: 123 },
        constructor: { id: 998, name: 'constructor', displayName: 'Constructor' },
        toString: { id: 997, name: 'toString', displayName: 'ToString' },
      },
      blocksByName: {
        iron_ore: { id: 41, name: 'iron_ore', drops: [880] },
        diamond_ore_blk: { id: 56, name: 'diamond_ore', drops: [264] },
        deepslate_diamond_ore_blk: { id: 57, name: 'deepslate_diamond_ore', drops: [264] },
        proto_blk: { id: 998, name: 'constructor', drops: [998] },
      },
      foodsByName: {
        cooked_beef: { id: 989, name: 'cooked_beef', foodPoints: 8, saturation: 12.8 },
        broken_item: { id: 999, name: 'broken_item', foodPoints: 'NaN' },
      },
      recipes: {
        58: [{ inShape: [[264, 264, 264], [264, 264, 264], [264, 264, 264]], result: { id: 58, count: 1 } }],
        102: [
          {
            inShape: [
              [20, 20, 20],
              [20, 20, 20],
            ],
            result: { id: 102, count: 16 },
          },
        ],
        274: [{ inShape: [[4, 4, 4], [null, 280, null], [null, 280, null]], result: { id: 274, count: 1 } }],
        276: [{ inShape: [[null, 264, null], [null, 264, null], [null, 280, null]], result: { id: 276, count: 1 } }],
        277: [{ inShape: [[null, 264, null], [null, 280, null], [null, 280, null]], result: { id: 277, count: 1 } }],
        278: [
          {
            inShape: [
              [264, 264, 264],
              [null, 280, null],
              [null, 280, null],
            ],
            result: { id: 278, count: 1 },
          },
        ],
        279: [{ inShape: [[264, 264, null], [264, 280, null], [null, 280, null]], result: { id: 279, count: 1 } }],
        293: [{ inShape: [[264, 264, null], [null, 280, null], [null, 280, null]], result: { id: 293, count: 1 } }],
        908: [
          {
            inShape: [
              [811, null, 811],
              [null, 811, null],
            ],
            result: { id: 908, count: 1 },
          },
        ],
        998: [{ ingredients: [997], result: { id: 998, count: 1 } }],
        999: 'not_array',
        constructor: [],
      },
    };
    const providerWithReg = createMcPlaybookProvider({
      getRegistry: () => mockRegistry,
    });
    const bucketHit = providerWithReg.search('ent_wiki', '铁桶');
    const regEntry = bucketHit.entries.find((e) => e.id === 'registry:bucket');
    assert.ok(regEntry !== undefined, '应通过中文反查命中 registry:bucket');
    assert.ok(regEntry.content.includes('铁锭×3') && regEntry.content.includes('3×3 工作台'), regEntry.content);
    assert.equal(regEntry.content.includes('barrier'), false, 'blocks[908] 不得覆盖同名 id 物品 items[908]');

    const rawIronHit = providerWithReg.search('ent_wiki', 'raw_iron');
    const ironReg = rawIronHit.entries.find((e) => e.id === 'registry:raw_iron');
    assert.ok(ironReg !== undefined && ironReg.content.includes('铁矿石'), ironReg?.content);

    const steakHit = providerWithReg.search('ent_wiki', 'cooked_beef');
    const steakReg = steakHit.entries.find((e) => e.id === 'registry:cooked_beef');
    assert.ok(steakReg !== undefined && steakReg.content.includes('8 点饱食度'), steakReg?.content);

    const pickHit = providerWithReg.search('ent_wiki', '钻石镐');
    const pickReg = pickHit.entries.find((e) => e.id === 'registry:diamond_pickaxe');
    assert.ok(
      pickReg !== undefined && pickReg.content.includes('钻石×3') && pickReg.content.includes('木棍×2'),
      `在众多 diamond_* 干扰项下整词「钻石镐」仍应命中 Top-3：${JSON.stringify(pickHit.entries.map((e) => e.id))}`,
    );

    const glassHit = providerWithReg.search('ent_wiki', '玻璃');
    const glassReg = glassHit.entries.find((e) => e.id === 'registry:glass_pane');
    assert.ok(glassReg !== undefined && glassReg.content.includes('玻璃×6'), glassReg?.content);

    const brokenHit = providerWithReg.search('ent_wiki', 'broken_item');
    assert.ok(Array.isArray(brokenHit.entries));
    const protoHit = providerWithReg.search('ent_wiki', 'constructor');
    assert.ok(Array.isArray(protoHit.entries));
    const toStrHit = providerWithReg.search('ent_wiki', 'toString');
    assert.ok(Array.isArray(toStrHit.entries));
    assert.equal(providerWithReg.getSection('ent_wiki', 'constructor'), null);

    const missHit = providerWithReg.search('ent_wiki', '不存在的奇怪词条zzz');
    assert.equal(missHit.entries.length, 0);
    assert.ok(typeof missHit.note === 'string' && missHit.note.length > 0);
  });

  await test('2. isPositionEnclosedShelter 严格判定（过滤 2 面浅坑与 1 格悬檐）及 L1 诚实结果与叙事', async () => {
    // a) 两面围墙浅坑：isPositionSheltered=true（兼容半遮蔽），但 isPositionEnclosedShelter=false
    const pitMap = buildFlatMap(-6, 6, -6, 6, 63);
    for (let x = -1; x <= 1; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        pitMap.set(`${x},66,${z}`, makeBlock('stone', { x, y: 66, z }));
      }
    }
    pitMap.set('-1,65,0', makeBlock('stone', { x: -1, y: 65, z: 0 }));
    pitMap.set('0,65,-1', makeBlock('stone', { x: 0, y: 65, z: -1 }));
    const pitBot = createFakeBotFromMap(pitMap, { x: 0.5, y: 64, z: 0.5 });
    assert.equal(isPositionSheltered(pitBot, { x: 0.5, y: 64, z: 0.5 }), true);
    assert.equal(isPositionEnclosedShelter(pitBot, { x: 0.5, y: 64, z: 0.5 }), false);

    // b) 单格头顶悬檐（无周围顶棚）：isPositionEnclosedShelter=false
    const overhangMap = buildFlatMap(-6, 6, -6, 6, 63);
    overhangMap.set('0,66,0', makeBlock('stone', { x: 0, y: 66, z: 0 }));
    for (const [wx, wz] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
      overhangMap.set(`${wx},65,${wz}`, makeBlock('stone', { x: wx, y: 65, z: wz }));
    }
    const overhangBot = createFakeBotFromMap(overhangMap, { x: 0.5, y: 64, z: 0.5 });
    assert.equal(isPositionEnclosedShelter(overhangBot, { x: 0.5, y: 64, z: 0.5 }), false);

    // c) 真正 3 向 2 格高围合带多格顶棚庇护所（1 面留门洞）：true
    const enclosedMap = buildFlatMap(-6, 6, -6, 6, 63);
    for (let x = -1; x <= 1; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        enclosedMap.set(`${x},66,${z}`, makeBlock('oak_planks', { x, y: 66, z }));
      }
    }
    for (const y of [64, 65]) {
      enclosedMap.set(`-1,${y},0`, makeBlock('oak_planks', { x: -1, y, z: 0 }));
      enclosedMap.set(`1,${y},0`, makeBlock('oak_planks', { x: 1, y, z: 0 }));
      enclosedMap.set(`0,${y},1`, makeBlock('oak_planks', { x: 0, y, z: 1 }));
    }
    const enclosedBot = createFakeBotFromMap(enclosedMap, { x: 0.5, y: 64, z: 0.5 });
    assert.equal(isPositionEnclosedShelter(enclosedBot, { x: 0.5, y: 64, z: 0.5 }), true);

    // c-neg) 打开的木门、地毯或悬空仅 y=65 无脚部围墙的假屋檐均应为 false
    const openDoorMap = new Map(enclosedMap);
    openDoorMap.set(
      '0,64,1',
      makeBlock('oak_door', { x: 0, y: 64, z: 1 }, { getProperties: () => ({ open: true }) }),
    );
    openDoorMap.set(
      '0,65,1',
      makeBlock('oak_door', { x: 0, y: 65, z: 1 }, { getProperties: () => ({ open: true }) }),
    );
    assert.equal(
      isPositionEnclosedShelter(createFakeBotFromMap(openDoorMap, { x: 0.5, y: 64, z: 0.5 }), { x: 0.5, y: 64, z: 0.5 }),
      false,
    );

    const carpetWallMap = new Map(enclosedMap);
    carpetWallMap.set(
      '0,64,1',
      makeBlock('white_carpet', { x: 0, y: 64, z: 1 }, { shapes: [[0, 0, 0, 1, 0.0625, 1]] }),
    );
    carpetWallMap.set('0,65,1', makeBlock('air', { x: 0, y: 65, z: 1 }));
    assert.equal(
      isPositionEnclosedShelter(createFakeBotFromMap(carpetWallMap, { x: 0.5, y: 64, z: 0.5 }), { x: 0.5, y: 64, z: 0.5 }),
      false,
    );

    const floatingRingMap = buildFlatMap(-6, 6, -6, 6, 63);
    for (let x = -1; x <= 1; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        floatingRingMap.set(`${x},66,${z}`, makeBlock('oak_planks', { x, y: 66, z }));
      }
    }
    floatingRingMap.set('-1,65,0', makeBlock('oak_planks', { x: -1, y: 65, z: 0 }));
    floatingRingMap.set('1,65,0', makeBlock('oak_planks', { x: 1, y: 65, z: 0 }));
    floatingRingMap.set('0,65,1', makeBlock('oak_planks', { x: 0, y: 65, z: 1 }));
    assert.equal(
      isPositionEnclosedShelter(createFakeBotFromMap(floatingRingMap, { x: 0.5, y: 64, z: 0.5 }), { x: 0.5, y: 64, z: 0.5 }),
      false,
    );

    // c-neg2) 同向错列假围合（d=1 仅脚高度块 + d=3 仅头高度块）、直接 blk.open=true 门、无 shapes 的床均应为 false
    const staggeredMap = new Map(enclosedMap);
    staggeredMap.set('0,64,1', makeBlock('oak_planks', { x: 0, y: 64, z: 1 }));
    staggeredMap.set('0,65,1', makeBlock('air', { x: 0, y: 65, z: 1 }));
    staggeredMap.set('0,64,3', makeBlock('air', { x: 0, y: 64, z: 3 }));
    staggeredMap.set('0,65,3', makeBlock('oak_planks', { x: 0, y: 65, z: 3 }));
    assert.equal(
      isPositionEnclosedShelter(createFakeBotFromMap(staggeredMap, { x: 0.5, y: 64, z: 0.5 }), { x: 0.5, y: 64, z: 0.5 }),
      false,
      '同向不同距离高低错位不得拼成双高围合',
    );

    const directOpenDoorMap = new Map(enclosedMap);
    directOpenDoorMap.set('0,64,1', makeBlock('oak_door', { x: 0, y: 64, z: 1 }, { open: true }));
    directOpenDoorMap.set('0,65,1', makeBlock('oak_door', { x: 0, y: 65, z: 1 }, { open: true }));
    assert.equal(
      isPositionEnclosedShelter(createFakeBotFromMap(directOpenDoorMap, { x: 0.5, y: 64, z: 0.5 }), { x: 0.5, y: 64, z: 0.5 }),
      false,
      'blk.open=true 直挂属性开门不得计为封墙',
    );

    const bedWallMap = new Map(enclosedMap);
    bedWallMap.set('0,64,1', makeBlock('red_bed', { x: 0, y: 64, z: 1 }));
    assert.equal(
      isPositionEnclosedShelter(createFakeBotFromMap(bedWallMap, { x: 0.5, y: 64, z: 0.5 }), { x: 0.5, y: 64, z: 0.5 }),
      false,
      '床（*_bed）即使未提供 shapes 也不得计为脚部实体墙',
    );

    // d) 态势评估区分半遮蔽 vs 封闭庇护所；L1 叙事无下划线且诚实说明未新建小屋
    const emptyCtx = {
      inventory: null,
      readiness: {
        action: 'retreat',
        reason: 'unarmed',
        hardRedline: 'unarmed',
        hardRedlines: ['unarmed'],
        weaponTier: 0,
        bestWeapon: null,
        hasShield: false,
        shieldEquipped: false,
        powerScore: 0,
        rawThreatScore: 0,
        effectiveThreatScore: 0,
        creeperWithinRedline: false,
        nearestCreeperPosition: null,
        nearestThreatPosition: null,
        ownerInCombat: false,
        suppressed: false,
        recentAttacker: false,
        recommendedTarget: null,
        shouldInterject: false,
      },
      timeOfDay: 14000,
      sheltered: true,
      enclosedSheltered: false,
    };
    const semiSummary = formatMcSurvivalReadinessSummary(emptyCtx);
    assert.ok(semiSummary.includes('仅半遮蔽'), semiSummary);

    const nar = new McNarrativeTracker();
    const l1Nar = nar.recordActivityOutcome({
      entityId: 'e_l1',
      behaviorName: 'build_temp_shelter',
      state: 'succeeded',
      output: { tier: 'L1_existing_shelter', position: { x: 2, y: 64, z: 3 }, torchesPlaced: 0, builtNewStructure: false },
      nowMs: 5_000,
      occurredAt: new Date(5_000).toISOString(),
    });
    assert.ok(l1Nar && l1Nar.text.includes('未新建小屋'), l1Nar?.text);
    assert.equal(/_/.test(l1Nar.text), false);

    // e) Worker 运行 L1_existing_shelter 与 forceBuild=true
    const runner = new WorkerScriptRunner({ defaultRunTimeoutMs: 5000 });
    const shelterCode = loadBuiltinBehaviors().find((b) => b.name === 'build_temp_shelter').code;
    const l1Run = await runner.start(
      shelterCode,
      { searchRadius: 8, trySleep: false, placeTorches: false },
      {
        sense: {
          nearbyHostiles: () => ({ hostiles: [] }),
          vitals: () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 }, sheltered: true, enclosedSheltered: true }),
          inventory: () => ({ readable: true, emptySlots: 20, items: [], tools: [] }),
          findUtilityBlock: () => ({ found: false }),
          findSafeSpot: () => ({ found: false }),
          inspectShelterArea: () => ({ playerStructureNearby: { blocked: false }, burrow: { found: false }, flatHut: { found: false } }),
        },
        actions: {},
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(l1Run.output?.tier, 'L1_existing_shelter');
    assert.equal(l1Run.output?.builtNewStructure, false);
    assert.equal(l1Run.output?.placedBlockCount, 0);
    assert.equal(l1Run.output?.doorPlaced, false);

    let inspectedAreaForForceBuild = false;
    const forceRun = await runner.start(
      shelterCode,
      { searchRadius: 8, trySleep: false, placeTorches: false, forceBuild: true },
      {
        sense: {
          nearbyHostiles: () => ({ hostiles: [] }),
          vitals: () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 }, sheltered: true, enclosedSheltered: true }),
          inventory: () => ({ readable: true, emptySlots: 20, items: [], tools: [] }),
          inspectShelterArea: () => {
            inspectedAreaForForceBuild = true;
            return { playerStructureNearby: { blocked: false }, burrow: { found: false }, flatHut: { found: false } };
          },
        },
        actions: {},
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(inspectedAreaForForceBuild, true, 'forceBuild=true 应跳过 L1 并直接进入建造探测');
    assert.equal(forceRun.output?.ok, false);

    // forceBuild=true + 背包里只有床（无已有掩体要求）：跳过 L2 仅放床分支，直接走建造 L3 小屋
    let findSafeSpotCalled = false;
    let builtVitalsInside = false;
    const forceBedHutRun = await runner.start(
      shelterCode,
      { searchRadius: 8, trySleep: false, placeTorches: false, forceBuild: true },
      {
        sense: {
          nearbyHostiles: () => ({ hostiles: [] }),
          vitals: () => ({
            health: 20,
            food: 20,
            position: { x: 0.5, y: 64, z: 0.5 },
            sheltered: builtVitalsInside,
            enclosedSheltered: builtVitalsInside,
          }),
          inventory: () => ({
            readable: true,
            emptySlots: 20,
            items: [
              { name: 'red_bed', count: 1 },
              { name: 'oak_door', count: 1 },
              { name: 'dirt', count: 24 },
            ],
            tools: [],
          }),
          findSafeSpot: () => {
            findSafeSpotCalled = true;
            return { found: true, position: { x: 1, y: 64, z: 0 } };
          },
          inspectShelterArea: () => ({
            playerStructureNearby: { blocked: false },
            burrow: { found: false },
            flatHut: {
              found: true,
              center: { x: 0, y: 64, z: 0 },
              insidePos: { x: 0.5, y: 64, z: 0.5 },
              outsidePos: { x: 0.5, y: 64, z: -2.5 },
              doorPos: { x: 0, y: 64, z: -1 },
              clearPositions: [],
              wallPositions: [{ x: 1, y: 64, z: 0 }],
              roofPositions: [{ x: 0, y: 66, z: 0 }],
              interiorTorchPos: { x: 0, y: 65, z: 0 },
            },
          }),
        },
        actions: {
          moveTo: async () => ({ ok: true }),
          moveNear: async () => ({ ok: true }),
          stopMove: async () => {},
          place: async () => ({ ok: true }),
          activateBlock: async () => {
            builtVitalsInside = true;
            return { ok: true };
          },
        },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(findSafeSpotCalled, false, 'forceBuild=true 不应走 L2 仅放床路径');
    assert.equal(forceBedHutRun.output?.ok, true);
    assert.equal(forceBedHutRun.output?.tier, 'L3_enclosed_hut');
    assert.equal(forceBedHutRun.output?.builtNewStructure, true);
    assert.equal(forceBedHutRun.output?.doorPlaced, true);
  });

  await test('3. 内置任务 #25 eat_food 与 McSupervisor 仅分级提醒、不后台自动吃', async () => {
    assert.ok(BUILTIN_TASK_NAMES.includes('eat_food'));
    const runner = new WorkerScriptRunner({ defaultRunTimeoutMs: 5000 });
    const eatCode = loadBuiltinBehaviors().find((b) => b.name === 'eat_food').code;

    // already_full at food=20
    const fullRes = await runner.start(
      eatCode,
      {},
      {
        sense: {
          vitals: () => ({ health: 20, food: 20 }),
          inventory: () => ({ readable: true, items: [{ name: 'cooked_beef', count: 2 }] }),
        },
        actions: { eat: async () => ({ ok: true }) },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(fullRes.output?.ok, true);
    assert.equal(fullRes.output?.status, 'already_full');

    // raw meat only & food < 20 -> allowed directly; rotten_flesh only & food=15 -> no_safe_food
    const rawOnlyRes = await runner.start(
      eatCode,
      {},
      {
        sense: {
          vitals: () => ({ health: 12, food: 15 }),
          inventory: () => ({ readable: true, items: [{ name: 'beef', count: 3 }] }),
        },
        actions: { eat: async ({ itemName }) => ({ ok: true, outcome: 'success', itemName }) },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(rawOnlyRes.output?.ok, true);
    assert.equal(rawOnlyRes.output?.itemName, 'beef');

    const emergencySkippedRes = await runner.start(
      eatCode,
      {},
      {
        sense: {
          vitals: () => ({ health: 12, food: 15 }),
          inventory: () => ({ readable: true, items: [{ name: 'rotten_flesh', count: 3 }] }),
        },
        actions: { eat: async () => ({ ok: true }) },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(emergencySkippedRes.output?.ok, false);
    assert.equal(emergencySkippedRes.output?.reason, 'no_safe_food');

    // explicit itemName allows raw meat & rotten_flesh; non-food returns not_edible; starving falls back automatically
    const explicitMuttonRes = await runner.start(
      eatCode,
      { itemName: 'mutton' },
      {
        sense: {
          vitals: () => ({ health: 4, food: 12 }),
          inventory: () => ({ readable: true, items: [{ name: 'mutton', count: 2 }] }),
        },
        actions: { eat: async ({ itemName }) => ({ ok: true, outcome: 'success', itemName }) },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(explicitMuttonRes.output?.ok, true);
    assert.equal(explicitMuttonRes.output?.itemName, 'mutton');

    const explicitRottenRes = await runner.start(
      eatCode,
      { itemName: 'rotten_flesh' },
      {
        sense: {
          vitals: () => ({ health: 4, food: 12 }),
          inventory: () => ({ readable: true, items: [{ name: 'rotten_flesh', count: 2 }] }),
        },
        actions: { eat: async ({ itemName }) => ({ ok: true, outcome: 'success', itemName }) },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(explicitRottenRes.output?.ok, true);
    assert.equal(explicitRottenRes.output?.itemName, 'rotten_flesh');

    const nonEdibleRes = await runner.start(
      eatCode,
      { itemName: 'cobblestone' },
      {
        sense: {
          vitals: () => ({ health: 10, food: 10 }),
          inventory: () => ({ readable: true, items: [{ name: 'cobblestone', count: 4 }] }),
        },
        actions: { eat: async () => ({ ok: false, outcome: 'failure', reason: 'not_edible' }) },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(nonEdibleRes.output?.ok, false);
    assert.equal(nonEdibleRes.output?.reason, 'not_edible');

    const hungryRawFallback = await runner.start(
      eatCode,
      {},
      {
        sense: {
          vitals: () => ({ health: 10, food: 4 }),
          inventory: () => ({ readable: true, items: [{ name: 'mutton', count: 1 }] }),
        },
        actions: { eat: async ({ itemName }) => ({ ok: true, outcome: 'success', itemName }) },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(hungryRawFallback.output?.ok, true);
    assert.equal(hungryRawFallback.output?.itemName, 'mutton');

    const starvingEmergencyFallback = await runner.start(
      eatCode,
      {},
      {
        sense: {
          vitals: () => ({ health: 2, food: 0 }),
          inventory: () => ({ readable: true, items: [{ name: 'rotten_flesh', count: 1 }] }),
        },
        actions: { eat: async ({ itemName }) => ({ ok: true, outcome: 'success', itemName }) },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(starvingEmergencyFallback.output?.ok, true);
    assert.equal(starvingEmergencyFallback.output?.itemName, 'rotten_flesh');

    // cooked_beef present -> calls actions.eat and returns ate
    const ateRes = await runner.start(
      eatCode,
      {},
      {
        sense: {
          vitals: (() => {
            let called = 0;
            return () => {
              called += 1;
              return called === 1 ? { health: 12, food: 15 } : { health: 13, food: 20 };
            };
          })(),
          inventory: () => ({ readable: true, items: [{ name: 'cooked_beef', count: 2 }] }),
        },
        actions: { eat: async ({ itemName }) => ({ ok: true, outcome: 'success', itemName }) },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(ateRes.output?.ok, true);
    assert.equal(ateRes.output?.status, 'ate');
    assert.equal(ateRes.output?.itemName, 'cooked_beef');

    // beetroot + food_full -> already_full normalization
    const beetrootRes = await runner.start(
      eatCode,
      {},
      {
        sense: {
          vitals: () => ({ health: 20, food: 16 }),
          inventory: () => ({ readable: true, items: [{ name: 'beetroot', count: 1 }] }),
        },
        actions: { eat: async ({ itemName }) => ({ ok: true, outcome: 'success', itemName }) },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(beetrootRes.output?.ok, true);
    assert.equal(beetrootRes.output?.status, 'ate');
    assert.equal(beetrootRes.output?.itemName, 'beetroot');

    const foodFullActionRes = await runner.start(
      eatCode,
      {},
      {
        sense: {
          vitals: () => ({ health: 20, food: 19 }),
          inventory: () => ({ readable: true, items: [{ name: 'cooked_beef', count: 1 }] }),
        },
        actions: { eat: async () => ({ ok: false, outcome: 'failure', reason: 'food_full' }) },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(foodFullActionRes.output?.ok, true);
    assert.equal(foodFullActionRes.output?.status, 'already_full');
    assert.equal(foodFullActionRes.output?.reason, 'already_full');

    // McSupervisor 不再后台自动进食：即使残血(health=10)或 food=8 有熟食，也不静默调用 consume
    let now = 10_000;
    const sup = new McSupervisor({ now: () => now });
    let consumeCalls = 0;
    const fakeBot = {
      health: 20,
      food: 17,
      heldItem: { name: 'stone_sword' },
      inventory: { items: () => [{ name: 'cooked_beef', count: 2 }] },
      itemByName: (n) => (n === 'cooked_beef' ? { name: 'cooked_beef', count: 2 } : null),
      equip: async () => {},
      consume: async () => {
        consumeCalls += 1;
        fakeBot.food = 20;
      },
    };
    assert.equal(sup.evaluateHungerAlert(fakeBot).action, 'none');
    fakeBot.health = 10;
    assert.equal(sup.evaluateHungerAlert(fakeBot).action, 'none');
    fakeBot.food = 8;
    assert.equal(sup.evaluateHungerAlert(fakeBot).action, 'none');
    fakeBot.food = 6;
    const alert6 = sup.evaluateHungerAlert(fakeBot);
    assert.equal(alert6.action, 'hungry_with_food');
    assert.equal(alert6.tier, 'cannot_sprint');
    assert.equal(consumeCalls, 0);

    // slot text displays raw meat within limits
    const slotText = formatMcInventorySlotText({
      emptySlots: 20,
      totalSlots: 36,
      usedSlots: 16,
      tools: [],
      items: [{ name: 'beef', count: 4 }, { name: 'oak_log', count: 6 }],
      keyMaterials: { logs: 6, planks: 0, sticks: 0, cobblestone: 0, ironIngots: 0, coal: 0, diamonds: 0, safeFoodCount: 0 },
      partialSlotRooms: 0,
      heldItemName: null,
      offHandItemName: null,
      recommendedToolUpgrade: null,
    });
    assert.ok(slotText.includes('安全食物0(生肉4)'), slotText);
    assert.ok([...slotText].length <= 200 && Buffer.byteLength(slotText, 'utf8') <= 280);
  });

  await test('4. mine_visible_block(count=3) 连续挖掘与 summarizeNearbyTerrainResources 距离扫描', async () => {
    const map = buildFlatMap(-8, 8, -8, 8, 63);
    map.set('2,64,0', makeBlock('stone', { x: 2, y: 64, z: 0 }));
    map.set('3,64,0', makeBlock('stone', { x: 3, y: 64, z: 0 }));
    map.set('4,64,0', makeBlock('stone', { x: 4, y: 64, z: 0 }));
    map.set('0,64,6', makeBlock('oak_log', { x: 0, y: 64, z: 6 }));
    map.set('-3,64,0', makeBlock('crafting_table', { x: -3, y: 64, z: 0 }));

    const scanBot = createFakeBotFromMap(map, { x: 0.5, y: 64, z: 0.5 });
    const hits = summarizeNearbyTerrainResources(scanBot, { x: 0.5, y: 64, z: 0.5 }, 10);
    assert.ok(hits.length >= 3);
    assert.equal(hits[0].kind, 'stone');
    assert.equal(hits[1].kind, 'crafting_table');
    assert.equal(hits[2].kind, 'log');

    // isBlockAllowed 过滤地下/被遮挡矿石，仅返回可见/允许的资源
    const occludeMap = buildFlatMap(-8, 8, -8, 8, 63);
    occludeMap.set('1,61,0', makeBlock('iron_ore', { x: 1, y: 61, z: 0 }));
    occludeMap.set('3,64,0', makeBlock('oak_log', { x: 3, y: 64, z: 0 }));
    const occludeBot = createFakeBotFromMap(occludeMap, { x: 0.5, y: 64, z: 0.5 });
    const visibleHits = summarizeNearbyTerrainResources(occludeBot, { x: 0.5, y: 64, z: 0.5 }, 10, {
      isBlockAllowed: (pos) => pos.y >= 64,
    });
    assert.equal(visibleHits.some((h) => h.kind === 'iron_ore'), false, '地下/被遮挡矿石不得暴露');
    assert.equal(visibleHits.some((h) => h.kind === 'log'), true);

    const runner = new WorkerScriptRunner({ defaultRunTimeoutMs: 5000 });
    const mineCode = loadBuiltinBehaviors().find((b) => b.name === 'mine_visible_block').code;
    const remainingStones = [{ x: 2, y: 64, z: 0 }, { x: 3, y: 64, z: 0 }, { x: 4, y: 64, z: 0 }];
    const res = await runner.start(
      mineCode,
      { blockName: 'stone', count: 3, pickUpDrops: true },
      {
        sense: {
          findBlock: ({ excludePositions = [] }) => {
            const next = remainingStones.find(
              (p) => !excludePositions.some((e) => e.x === p.x && e.y === p.y && e.z === p.z),
            );
            if (!next) return { found: false };
            return { found: true, name: 'stone', distance: 2, position: next };
          },
          findEntity: () => ({ found: false }),
        },
        actions: {
          moveNear: async () => ({ ok: true }),
          stopMove: async () => {},
          lookAt: async () => {},
          dig: async ({ position }) => {
            const idx = remainingStones.findIndex(
              (p) => p.x === position.x && p.y === position.y && p.z === position.z,
            );
            if (idx >= 0) remainingStones.splice(idx, 1);
            return { ok: true, outcome: 'success', position };
          },
        },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(res.output?.ok, true);
    assert.equal(res.output?.minedCount, 3);
    assert.equal(res.output?.requestedCount, 3);
    assert.equal(res.output?.positions?.length, 3);
    assert.deepEqual(res.output?.positions, [
      { x: 2, y: 64, z: 0 },
      { x: 3, y: 64, z: 0 },
      { x: 4, y: 64, z: 0 },
    ]);

    // count=1 + pickUpDrops=true 应调用 findEntity 与 moveNear 拾取掉落物
    let singlePickMoves = 0;
    let dropPickedUp = false;
    const singleDropRes = await runner.start(
      mineCode,
      { blockName: 'oak_log', count: 1, pickUpDrops: true },
      {
        sense: {
          findBlock: () => ({ found: true, name: 'oak_log', distance: 2, position: { x: 2, y: 64, z: 0 } }),
          findEntity: ({ kind }) =>
            kind === 'item' && !dropPickedUp
              ? { found: true, position: { x: 2.3, y: 64, z: 0.2 } }
              : { found: false },
        },
        actions: {
          moveNear: async ({ position }) => {
            if (position.x === 2.3) {
              singlePickMoves += 1;
              dropPickedUp = true;
            }
            return { ok: true };
          },
          stopMove: async () => {},
          lookAt: async () => {},
          dig: async ({ position }) => ({ ok: true, outcome: 'success', position }),
        },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(singleDropRes.output?.ok, true);
    assert.equal(singlePickMoves, 1, 'count=1 且 pickUpDrops=true 应拾取附近掉落物');

    // 部分成功遇阻：保留 status='partial' 与 lastFailureReason
    const partialBlocks = [{ x: 2, y: 64, z: 0 }, { x: 5, y: 64, z: 0 }];
    const partialRes = await runner.start(
      mineCode,
      { blockName: 'stone', count: 3, pickUpDrops: false },
      {
        sense: {
          findBlock: ({ excludePositions = [] }) => {
            const next = partialBlocks.find(
              (p) => !excludePositions.some((e) => e.x === p.x && e.y === p.y && e.z === p.z),
            );
            if (!next) return { found: false };
            return { found: true, name: 'stone', distance: next.x, position: next };
          },
          findEntity: () => ({ found: false }),
        },
        actions: {
          moveNear: async ({ position }) =>
            position.x === 5
              ? { ok: false, outcome: 'failure', reason: 'cannot_reach_block' }
              : { ok: true },
          stopMove: async () => {},
          lookAt: async () => {},
          dig: async ({ position }) => {
            const idx = partialBlocks.findIndex(
              (p) => p.x === position.x && p.y === position.y && p.z === position.z,
            );
            if (idx >= 0) partialBlocks.splice(idx, 1);
            return { ok: true, outcome: 'success', position };
          },
        },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(partialRes.output?.ok, true);
    assert.equal(partialRes.output?.status, 'partial');
    assert.equal(partialRes.output?.minedCount, 1);
    assert.equal(partialRes.output?.lastFailureReason, 'cannot_reach_block');
  });

  await test('5. task-finished 节流观察唤醒 (>=2.5s)、Adapter maxStepsPerTurn=6、world-view 改名与 DEFAULT_MODE 已退场', async () => {
    assert.equal('DEFAULT_MODE' in mcPluginModule, false);

    let wallNow = 100_000;
    const host = createFakeCordisPluginHost();
    host.ctx.kernel.dataDir = tempDir;
    const map = buildFlatMap(-6, 6, -6, 6, 63);
    map.set('2,64,0', makeBlock('stone', { x: 2, y: 64, z: 0 }));
    const bot = createFakeBotFromMap(map, { x: 0.5, y: 64, z: 0.5 }, {
      items: [{ name: 'cooked_beef', count: 2 }],
    });
    bot.food = 15;

    mcPlugin.apply(host.ctx, {
      dataDir: tempDir,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      speechMinIntervalMs: 0,
      botFactory: async () => bot,
    });
    const adapter = host.registeredAdapters.get('minecraft');
    const scope = host.makeScope('ent_wake');
    const joinRes = await adapter.join(scope, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'Arona_Wake' },
    });
    assert.equal(joinRes.ok, true);

    // 验证 world-view 含「空闲小动作插槽（mc_set_idle）：当前 null」、「正在进行的行动：无」与「附近可采资源（12 格内）」
    const worldViewCtx = host.prompts.find((p) => p.name === 'mc-world-view');
    const worldViewText = await worldViewCtx.render(scope);
    assert.ok(worldViewText.includes('- 空闲小动作插槽（mc_set_idle）：当前 null'), worldViewText);
    assert.ok(worldViewText.includes('- 正在进行的行动：无'), worldViewText);
    assert.equal(worldViewText.includes('当前持续行动'), false);
    assert.equal(worldViewText.includes('当前陪伴方式'), false);
    assert.ok(worldViewText.includes('- 附近可采资源（12 格内）：石头/圆石'), worldViewText);

    // 验证 mc_run_behavior 完成触发 task-finished + maxStepsPerTurn=6，look_around 完成后确定不触发
    const runTool = host.tools.find((t) => t.name === 'mc_run_behavior');
    const statusTool = host.tools.find((t) => t.name === 'mc_status');
    const lookRes = await runTool.execute({ name: 'look_around', params: { radius: 4, pauseMs: 1, includeBlocks: false } });
    const lookCompleted = await waitFor(async () => {
      const st = await statusTool.execute({});
      return Array.isArray(st?.recentOutcomes) &&
        st.recentOutcomes.some((o) => o.runId === lookRes?.runId && o.status === 'completed');
    }, 3000);
    assert.equal(lookCompleted, true, '必须等待 look_around 真实完成后再检查零 task-finished');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(host.triggers.some((t) => t.meta?.wakeReason === 'task-finished'), false);

    await runTool.execute({ name: 'eat_food', params: {} });
    const woke1 = await waitFor(() => host.triggers.some((t) => t.meta?.wakeReason === 'task-finished'), 3000);
    assert.equal(woke1, true, 'eat_food 完成后应触发 task-finished 唤醒');
    const trig1 = host.triggers.find((t) => t.meta?.wakeReason === 'task-finished');
    assert.equal(trig1.maxStepsPerTurn, 6, 'task-finished 应向内核传递 maxStepsPerTurn: 6');

    // 验证 < 2.5s 内同一 CharacterRuntime 节流与无后续任务时的尾随补发、以及 halt 期间抑制唤醒
    const obsEvents = [];
    const barrier = new PerEntityHaltBarrier(join(tempDir, 'halt-wake'));
    const clkBot = createFakeBotFromMap(buildFlatMap(-4, 4, -4, 4), { x: 0.5, y: 64, z: 0.5 }, {
      food: 12,
      items: [{ name: 'cooked_beef', count: 6 }],
    });
    const clkStore = new BehaviorScriptStore({
      dataDir: join(tempDir, 'scripts-clk'),
      builtins: loadBuiltinBehaviors(),
      validator: new WorkerScriptRunner(),
    });
    const conn = new McConnection(
      {
        address: { host: '127.0.0.1', port: 25565 },
        identity: { username: 'Arona_Clk' },
        offlineMode: true,
        viewDistance: 16,
      },
      async () => clkBot,
    );
    await conn.connect();
    const rt = new CharacterRuntime({
      entityId: 'ent_clk',
      username: 'Arona_Clk',
      connection: conn,
      haltBarrier: barrier,
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: new WorkerScriptRunner({ defaultRunTimeoutMs: 5000 }),
      scriptStore: clkStore,
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => wallNow,
      onObservation: (e) => obsEvents.push(e),
    });
    await rt.runBehavior('eat_food', {});
    await waitFor(() => obsEvents.filter((e) => e.meta?.wakeReason === 'task-finished').length === 1);
    wallNow += 1000; // < 2500ms -> throttled
    clkBot.food = 12;
    await rt.runBehavior('eat_food', {});
    await waitFor(() => rt.getStatus().recentOutcomes.length === 2);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(obsEvents.filter((e) => e.meta?.wakeReason === 'task-finished').length, 1);
    wallNow += 2600; // >= 2500ms -> allowed again
    clkBot.food = 12;
    await rt.runBehavior('eat_food', {});
    await waitFor(() => obsEvents.filter((e) => e.meta?.wakeReason === 'task-finished').length === 2);

    // 窗内完成后无第 3 次任务：2500ms 尾随定时器应自动补发 coalesced task-finished
    wallNow += 2350; // remainingMs = 150ms
    clkBot.food = 12;
    await rt.runBehavior('eat_food', {});
    await waitFor(() => rt.getStatus().recentOutcomes.length === 4);
    wallNow += 200;
    const trailingDelivered = await waitFor(
      () => obsEvents.filter((e) => e.meta?.wakeReason === 'task-finished').length === 3,
      2000,
    );
    assert.equal(trailingDelivered, true, '冷却窗内最后一次任务完成后应由尾随定时器补发 task-finished');

    // 冷却窗内刚挂起 500ms 尾随定时器后立即 halt，过窗等待 600ms 也不得再发出 task-finished 唤醒
    wallNow += 2000; // elapsed = 2000ms -> remainingMs = 500ms
    clkBot.food = 12;
    await rt.runBehavior('eat_food', {});
    await waitFor(() => rt.getStatus().recentOutcomes.length === 5);
    const countBeforeHalt = obsEvents.filter((e) => e.meta?.wakeReason === 'task-finished').length;
    assert.equal(countBeforeHalt, 3);
    await rt.halt('test-halt-suppress');
    wallNow += 600;
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(
      obsEvents.filter((e) => e.meta?.wakeReason === 'task-finished').length,
      countBeforeHalt,
      '在尾随定时器已挂载状态下 halt 必须撤防且阻止后续唤醒',
    );

    await rt.dispose();
    await conn.disconnect();
    await adapter.leave(scope, 'done');
  });

  await test('6. 20s 内连续 3 次避险反射断环（暂停循环持续 Mode 转 idle 并发送观察通知）', async () => {
    let wallNow = 200_000;
    const obsEvents = [];
    const barrier = new PerEntityHaltBarrier(join(tempDir, 'halt-loop'));
    const map = buildFlatMap(-8, 8, -8, 8, 63);
    const bot = createFakeBotFromMap(map, { x: 0.5, y: 64, z: 0.5 }, {
      entities: {
        202: {
          id: 202,
          name: 'zombie',
          displayName: 'Zombie',
          type: 'mob',
          kind: 'hostile',
          position: { x: 0, y: 64, z: -2.0 },
        },
      },
    });
    const conn = new McConnection(
      {
        address: { host: '127.0.0.1', port: 25565 },
        identity: { username: 'Arona_Loop' },
        offlineMode: true,
        viewDistance: 16,
      },
      async () => bot,
    );
    await conn.connect();
    const rt = new CharacterRuntime({
      entityId: 'ent_loop',
      username: 'Arona_Loop',
      connection: conn,
      haltBarrier: barrier,
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: new WorkerScriptRunner({ defaultRunTimeoutMs: 5000 }),
      scriptStore: new BehaviorScriptStore({
        dataDir: join(tempDir, 'scripts-loop'),
        builtins: loadBuiltinBehaviors(),
        validator: new WorkerScriptRunner(),
      }),
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => wallNow,
      onObservation: (e) => obsEvents.push(e),
    });

    await rt.replaceBehavior(
      'idle_loop_probe',
      `export const meta = { name: 'idle_loop_probe', description: 'looping idle probe', params: {} };
       export async function run(api) {
         while (!api.aborted) {
           await api.actions.wait({ ms: 40 });
         }
         return { ok: true };
       }`,
    );
    rt.startLoops();
    await rt.setIdle('idle_loop_probe');
    await waitFor(() => rt.getStatus().idleSlot.name === 'idle_loop_probe' && rt.getStatus().activeBehavior?.behaviorName === 'idle_loop_probe');

    const triggerRealDamageReflex = async () => {
      bot.health = Math.max(2, (bot.health ?? 20) - 2);
      bot.emit('entityHurt', bot.entity, bot.entities[202]);
      await rt.pumpReflexNow();
      await new Promise((r) => setTimeout(r, 80));
    };

    // 第 1 次反射 -> 重新挂起 idle_loop_probe
    await triggerRealDamageReflex();
    await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_loop_probe', 3000);
    assert.equal(rt.getStatus().idleSlot.name, 'idle_loop_probe');

    // 第 2 次反射（6s 后，在 20s 窗内）-> 仍可重新挂起 idle_loop_probe
    wallNow += 6_000;
    await triggerRealDamageReflex();
    await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_loop_probe', 3000);
    assert.equal(rt.getStatus().idleSlot.name, 'idle_loop_probe');

    // 第 3 次反射（再 6s 后，合计 12s <= 20s 内 3 次）-> 触发断环，卸载 idleSlot 为 null 并发送 reflex-loop-paused 观察
    wallNow += 6_000;
    await triggerRealDamageReflex();
    const paused = await waitFor(
      () =>
        obsEvents.some((e) => e.meta?.wakeReason === 'reflex-loop-paused') &&
        rt.getStatus().idleSlot.name === null,
      3000,
    );
    assert.equal(paused, true, '20s 内第 3 次避险反射必须卸载 idleSlot 并通知慢脑');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(rt.getStatus().activeBehavior, null);

    // 已处于完全空闲（idleSlot.name === null）时再次在 20s 内连续 3 次避险反射，也应发射 reflex-loop-paused 警戒并限流
    wallNow += 12_000;
    const countBeforeIdleLoop = obsEvents.filter((e) => e.meta?.wakeReason === 'reflex-loop-paused').length;
    bot.health = 20;
    await triggerRealDamageReflex();
    wallNow += 3_000;
    await triggerRealDamageReflex();
    wallNow += 3_000;
    await triggerRealDamageReflex();
    const idleLoopEmitted = await waitFor(
      () => obsEvents.filter((e) => e.meta?.wakeReason === 'reflex-loop-paused').length === countBeforeIdleLoop + 1,
      3000,
    );
    assert.equal(idleLoopEmitted, true, 'idle 模式下 20s 内第 3 次避险反射也应通知慢脑并避免静默空转');

    await rt.dispose();
    await conn.disconnect();
  });

  await test('7. 桌面群聊回合隐藏 mc_* 工具且 mc-world-view 返回 null（在游戏回合保持正常）', async () => {
    const tools = [];
    const restricts = [];
    const contexts = [];
    const fakeScope = {
      entityId: 'ent-grp-iso',
      ctx: {
        tools: {
          register: (t) => {
            tools.push(t);
            return () => {};
          },
          restrict: (fn) => {
            restricts.push(fn);
            return () => {};
          },
        },
        prompts: {
          context: (p) => {
            contexts.push(p);
            return () => {};
          },
        },
      },
    };
    const fakeRuntime = {
      hasSelectableAppearanceModels: () => false,
      hasEmoteCatalogConfigured: () => false,
      setEmoteToolMounted: () => {},
      hasVisionEnabled: () => false,
      renderWorldView: async () => '[MC 实景]\n位置 (0, 64, 0)',
    };
    const dispose = registerMcEntityTools(fakeScope, fakeRuntime);
    try {
      const worldView = contexts.find((c) => c.name === 'mc-world-view');
      assert.ok(worldView !== undefined);
      const groupTrigger = { meta: { channel: 'group', groupId: 'r1', inWorldSession: false } };
      const worldTrigger = { meta: { inWorldSession: true } };

      assert.equal(await worldView.render(fakeScope, groupTrigger), null);
      const worldText = await worldView.render(fakeScope, worldTrigger);
      assert.ok(typeof worldText === 'string' && worldText.includes('mc_say'));

      assert.ok(restricts.length > 0);
      const fn = restricts[0];
      assert.equal(fn({ name: 'mc_say' }, { trigger: groupTrigger }), false);
      assert.equal(fn({ name: 'mc_run_behavior' }, { trigger: groupTrigger }), false);
      assert.equal(fn({ name: 'group_say' }, { trigger: groupTrigger }), true);
      assert.equal(fn({ name: 'mc_say' }, { trigger: worldTrigger }), true);
    } finally {
      dispose();
    }
  });
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

const passed = results.filter((r) => r.ok).length;
const failed = results.filter((r) => !r.ok).length;
console.log(`\nMC19 汇总：通过 ${passed} / ${results.length}，失败 ${failed}`);
if (failed > 0) process.exit(1);
