#!/usr/bin/env node
/**
 * 离线回归测试 MC30：Wave 3 专项验收（T3.1–T3.7 / A3.1–A3.5）
 *
 * 覆盖清单：
 *   1. A3.1 / T3.1 (`accompany`)：
 *      - optional 拾取/闲逛移动（`optional: true`）不触发 `mode_stuck` 误杀，合作静站保持（`#isStationaryModeHolding`）完好；
 *      - 持续 >12m 跑图动态收紧跟随/舒适半径（`5–6` / `2.5–3`）并在静止停留后放宽恢复；
 *      - 玩家脱视野/失踪时有界追踪 `lastKnownPlayer` 后礼貌停候；
 *   2. A3.2 / T3.2 (`scanNaturalTreeCluster` + `gather.js`)：
 *      - `ground`、`leave_bottom_1`、`scaffold_pillar`（7–10m 云杉 -> `pillarScaffold` 1–3 格廉价块 -> 伐净树顶 -> `reclaimScaffolds` 自顶向下拆收零残留柱）、`spiral_2x2`、`partiallyFelled`；
 *      - 紧邻木屋（`planks`/`door`/`glass`/`bed`/多锚点工坊 -> `player_building_protected` 零误拆）；
 *      - 孤立地面侧箱允许采自然树且不损箱子，以及无保护浮空原木回退挖掘（`MC5` 风格安全）；
 *   3. A3.3 / T3.3 (台炉复用与熔炉硬锁)：
 *      - 野外 `crafting_table` / `furnace` 用完自动回收；
 *      - 熔炉回收硬锁拒绝：非空三槽（input / fuel / output）、燃烧中、无镐（`pickaxe_required_for_furnace`）、`isFixedBase` 与 `ProtectedZone`（`fixed_base_utility_protected`）；
 *      - 32–48m 内固定基地复用（`place_utility` 省坐标复用不重复放、`craft_item` / `ensure_tools` 复用不回收、`#collectNearbyDroppedItem` 仅拾同品类不误拾 `cobblestone`）；
 *   4. A3.4 / T3.4 (有界扇区外扩与诚实退出)：
 *      - `gather` / `forage` 3–4 跳有界扇区外扩 + `noteProgress` 推进 + `resource_not_found_after_roam` 退出（无 25s 卡死、无 `mode_stuck`）；
 *      - `forage` `rawMeat >= 4` 缺燃料/缺熔炉明确返回 `'missing_fuel'` / `'missing_furnace'`；
 *   5. T3.5 (`WorldLedger` + `worldFingerprint`)：
 *      - 同端口 `127.0.0.1:25565` 不同 `hashedSeed` / `spawnPoint` 生成不同 `worldFingerprint` 并完全隔离 `bases/<fp10>/...` 与 `containers/<fp10>/...`；
 *      - 无锁无告警诚实箱存快照（箱内物品减少再开箱时零锁字段、零少物告警）；
 *   6. T3.6 (社交礼让边界)：
 *      - `activePlayerMiningBlocks` 在 `gather` / `mine_visible_block` 中避让；
 *      - `deathDropExclusionZones` 在 `accompany` / `forage` / `gather` 中避让，气泡外安全掉落仍正常拾取；
 *   7. T3.7 (L4 演武场离线 Seam)：
 *      - 导出并运行确定性离线 L4 场景注册表/执行器钩子（`registerWave3ArenaScenario`），串联多柱云杉 + 木屋保护 + 基地工坊 + 社交礼让。
 *
 * 并发与隔离约束：全部临时目录在 `os.tmpdir()` 用 `mkdtempSync` 创建并于 `finally` 清理；严禁真实监听或连接端口。
 *
 * 运行：node tests/mc-wave3-accompany-tree-utility-ledger.mjs
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import mcPlugin, {
  BEHAVIOR_API_REFERENCE,
  BehaviorScriptStore,
  CharacterRuntime,
  MAX_SELF_PLACED_PER_WORLD,
  McConnection,
  McSupervisor,
  PerEntityHaltBarrier,
  WorkerScriptRunner,
  WorldLedger,
  computeWorldFingerprint,
  extractHashedSeedFromPacket,
  isFurnaceSafeToReclaimSnapshot,
  isNaturallyEvolvedBlockMatch,
  loadBuiltinBehaviors,
  makeMineflayerFactory,
  readWorldIdentitySeedFromBot,
  sampleChunkLandmarks,
} from '../dist/index.js';
import { scanNaturalTreeCluster } from '../dist/cerebellum/safety/building-protection.js';
import { scanShelterFacilities, utilityMatchesKind } from '../dist/perception/world-ledger.js';
import { McNarrativeTracker } from '../dist/perception/narrative.js';
import { McReflexChannels } from '../dist/reflex/channels.js';

// =========================================================================
// T3.7 离线 L4 演武场场景注册表 Seam（供离线/L4 裁判员复用）
// =========================================================================

const wave3ArenaScenarioRegistry = new Map();

/** 注册 Wave 3 L4 演武场场景钩子（确定性 id 幂等覆盖）。 */
export function registerWave3ArenaScenario(scenario) {
  if (!scenario || typeof scenario !== 'object') {
    throw new Error('registerWave3ArenaScenario: scenario must be an object');
  }
  const id = typeof scenario.id === 'string' ? scenario.id.trim() : '';
  if (id === '') {
    throw new Error('registerWave3ArenaScenario: scenario.id must be non-empty');
  }
  if (typeof scenario.setup !== 'function' || typeof scenario.run !== 'function') {
    throw new Error(`registerWave3ArenaScenario(${id}): setup and run functions are required`);
  }
  const entry = Object.freeze({
    id,
    title: typeof scenario.title === 'string' && scenario.title.trim() ? scenario.title.trim() : id,
    tags: Array.isArray(scenario.tags) ? [...scenario.tags] : [],
    setup: scenario.setup,
    run: scenario.run,
    verify: typeof scenario.verify === 'function' ? scenario.verify : null,
    teardown: typeof scenario.teardown === 'function' ? scenario.teardown : null,
  });
  wave3ArenaScenarioRegistry.set(id, entry);
  return entry;
}

/** 列出已注册的 Wave 3 L4 演武场场景。 */
export function getWave3ArenaScenarios() {
  return [...wave3ArenaScenarioRegistry.values()];
}

/** 清空已注册的 Wave 3 L4 演武场场景。 */
export function clearWave3ArenaScenarios() {
  wave3ArenaScenarioRegistry.clear();
}

/** 运行指定 Wave 3 L4 演武场场景（setup -> run -> verify -> finally teardown）。 */
export async function runWave3ArenaScenario(id, context = {}) {
  const scenario = wave3ArenaScenarioRegistry.get(id);
  if (!scenario) {
    throw new Error(`Unknown Wave 3 L4 arena scenario: ${id}`);
  }
  const state = await scenario.setup(context);
  try {
    const result = await scenario.run(state, context);
    if (scenario.verify) {
      await scenario.verify(result, state, context);
    }
    return { id: scenario.id, title: scenario.title, ok: true, result };
  } finally {
    if (scenario.teardown) {
      await scenario.teardown(state, context);
    }
  }
}

// =========================================================================
// 离线确定性测试夹具与 WorldNotesStore 桥接
// =========================================================================

const REGISTRY_ITEMS = [
  { id: 1, name: 'oak_log', stackSize: 64 },
  { id: 2, name: 'spruce_log', stackSize: 64 },
  { id: 3, name: 'oak_planks', stackSize: 64 },
  { id: 4, name: 'spruce_planks', stackSize: 64 },
  { id: 5, name: 'stick', stackSize: 64 },
  { id: 6, name: 'crafting_table', stackSize: 64 },
  { id: 7, name: 'cobblestone', stackSize: 64 },
  { id: 8, name: 'dirt', stackSize: 64 },
  { id: 9, name: 'furnace', stackSize: 64 },
  { id: 10, name: 'chest', stackSize: 64 },
  { id: 11, name: 'wooden_pickaxe', stackSize: 1, maxDurability: 59 },
  { id: 12, name: 'stone_pickaxe', stackSize: 1, maxDurability: 131 },
  { id: 13, name: 'iron_pickaxe', stackSize: 1, maxDurability: 250 },
  { id: 14, name: 'wooden_axe', stackSize: 1, maxDurability: 59 },
  { id: 15, name: 'stone_axe', stackSize: 1, maxDurability: 131 },
  { id: 16, name: 'iron_axe', stackSize: 1, maxDurability: 250 },
  { id: 17, name: 'stone_sword', stackSize: 1, maxDurability: 131 },
  { id: 18, name: 'wooden_sword', stackSize: 1, maxDurability: 59 },
  { id: 19, name: 'wooden_shovel', stackSize: 1, maxDurability: 59 },
  { id: 20, name: 'stone_shovel', stackSize: 1, maxDurability: 131 },
  { id: 21, name: 'porkchop', stackSize: 64 },
  { id: 22, name: 'cooked_porkchop', stackSize: 64 },
  { id: 23, name: 'coal', stackSize: 64 },
  { id: 24, name: 'bread', stackSize: 64 },
  { id: 25, name: 'iron_ingot', stackSize: 64 },
  { id: 26, name: 'diamond', stackSize: 64 },
  { id: 27, name: 'apple', stackSize: 64 },
  { id: 28, name: 'cooked_beef', stackSize: 64 },
  { id: 29, name: 'white_bed', stackSize: 1 },
  { id: 30, name: 'oak_door', stackSize: 64 },
];

const ITEM_BY_ID = Object.fromEntries(REGISTRY_ITEMS.map((x) => [x.id, x]));
const ITEM_BY_NAME = Object.fromEntries(REGISTRY_ITEMS.map((x) => [x.name, x]));
const RECIPES = [
  { result: { id: 3, metadata: null, count: 4 }, delta: [{ id: 1, metadata: null, count: -1 }], requiresTable: false },
  { result: { id: 4, metadata: null, count: 4 }, delta: [{ id: 2, metadata: null, count: -1 }], requiresTable: false },
  { result: { id: 5, metadata: null, count: 4 }, delta: [{ id: 3, metadata: null, count: -2 }], requiresTable: false },
  { result: { id: 5, metadata: null, count: 4 }, delta: [{ id: 4, metadata: null, count: -2 }], requiresTable: false },
  { result: { id: 6, metadata: null, count: 1 }, delta: [{ id: 3, metadata: null, count: -4 }], requiresTable: false },
  { result: { id: 6, metadata: null, count: 1 }, delta: [{ id: 4, metadata: null, count: -4 }], requiresTable: false },
  { result: { id: 11, metadata: null, count: 1 }, delta: [{ id: 3, metadata: null, count: -3 }, { id: 5, metadata: null, count: -2 }], requiresTable: true },
  { result: { id: 12, metadata: null, count: 1 }, delta: [{ id: 7, metadata: null, count: -3 }, { id: 5, metadata: null, count: -2 }], requiresTable: true },
  { result: { id: 17, metadata: null, count: 1 }, delta: [{ id: 7, metadata: null, count: -2 }, { id: 5, metadata: null, count: -1 }], requiresTable: true },
  { result: { id: 15, metadata: null, count: 1 }, delta: [{ id: 7, metadata: null, count: -3 }, { id: 5, metadata: null, count: -2 }], requiresTable: true },
  { result: { id: 20, metadata: null, count: 1 }, delta: [{ id: 7, metadata: null, count: -1 }, { id: 5, metadata: null, count: -2 }], requiresTable: true },
  { result: { id: 9, metadata: null, count: 1 }, delta: [{ id: 7, metadata: null, count: -8 }], requiresTable: true },
  { result: { id: 10, metadata: null, count: 1 }, delta: [{ id: 3, metadata: null, count: -8 }], requiresTable: true },
];

function keyOf(x, y, z) {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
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

function makeBlock(name, x, y, z, extra = {}) {
  const passable =
    name === 'air' ||
    name === 'cave_air' ||
    name === 'void_air' ||
    name === 'water' ||
    name === 'flowing_water' ||
    name === 'short_grass' ||
    name === 'tall_grass' ||
    name === 'snow' ||
    name === 'torch';
  const props = { ...(extra.props ?? {}) };
  return {
    name,
    type: extra.type ?? (passable ? 0 : 1),
    diggable: extra.diggable ?? (name !== 'air' && name !== 'water' && name !== 'bedrock'),
    boundingBox: extra.boundingBox ?? (passable ? 'empty' : 'block'),
    position: makeVec(Math.floor(x), Math.floor(y), Math.floor(z)),
    hardness: extra.hardness ?? 1.5,
    light: extra.light ?? 12,
    skyLight: extra.skyLight ?? 15,
    getProperties() {
      return { ...props };
    },
    _setProp(k, v) {
      props[k] = v;
    },
  };
}

function buildFlatWorldMap(minX = -32, maxX = 32, minZ = -32, maxZ = 32, surfaceY = 63) {
  const map = new Map();
  for (let x = minX; x <= maxX; x += 1) {
    for (let z = minZ; z <= maxZ; z += 1) {
      map.set(keyOf(x, surfaceY - 1, z), makeBlock('dirt', x, surfaceY - 1, z));
      map.set(keyOf(x, surfaceY, z), makeBlock('grass_block', x, surfaceY, z));
      for (let y = surfaceY + 1; y <= surfaceY + 12; y += 1) {
        map.set(keyOf(x, y, z), makeBlock('air', x, y, z));
      }
    }
  }
  return map;
}

function makeWave3Bot(options = {}) {
  const emitter = new EventEmitter();
  const clientEmitter = new EventEmitter();
  const username = options.username ?? 'arona_w3';
  const blocks = options.blocks ?? buildFlatWorldMap(-40, 48, -40, 40, 63);

  const state = {
    x: options.position?.x ?? 0.5,
    y: options.position?.y ?? 64,
    z: options.position?.z ?? 0.5,
    yaw: options.yaw ?? 0,
    pitch: options.pitch ?? 0,
    health: options.health ?? 20,
    food: options.food ?? 20,
    isAlive: true,
    onGround: true,
    isSleeping: false,
    dimension: options.dimension ?? 'overworld',
    timeOfDay: options.timeOfDay ?? 6000,
    jumping: false,
  };

  const invSlots = new Array(46).fill(null);
  const items = [];
  const nextFreeSlot = () => {
    for (let s = 9; s <= 44; s += 1) {
      if (invSlots[s] === null) return s;
    }
    return 9;
  };
  const addItem = (name, count) => {
    if (count <= 0) return;
    const spec = ITEM_BY_NAME[name] ?? { id: 900, stackSize: 64 };
    if (spec.stackSize > 1) {
      const existing = items.find((i) => i.name === name);
      if (existing) {
        existing.count += count;
        return;
      }
    }
    const slot = nextFreeSlot();
    const entry = {
      name,
      count,
      type: spec.id,
      slot,
      stackSize: spec.stackSize,
      ...(typeof spec.maxDurability === 'number' ? { maxDurability: spec.maxDurability, durabilityUsed: 0 } : {}),
    };
    items.push(entry);
    invSlots[slot] = entry;
  };
  const removeItem = (name, count) => {
    let rem = count;
    for (let i = items.length - 1; i >= 0 && rem > 0; i -= 1) {
      if (items[i].name !== name) continue;
      const take = Math.min(items[i].count, rem);
      items[i].count -= take;
      rem -= take;
      if (items[i].count <= 0) {
        invSlots[items[i].slot] = null;
        items.splice(i, 1);
      }
    }
    return count - rem;
  };
  for (const it of options.items ?? []) {
    if (it.slot !== undefined) {
      const spec = ITEM_BY_NAME[it.name] ?? { id: 900, stackSize: 64 };
      const entry = {
        name: it.name,
        count: it.count ?? 1,
        type: it.type ?? spec.id,
        slot: it.slot,
        stackSize: spec.stackSize,
        ...(typeof it.durabilityUsed === 'number' ? { durabilityUsed: it.durabilityUsed } : {}),
        ...(typeof it.maxDurability === 'number' ? { maxDurability: it.maxDurability } : {}),
      };
      items.push(entry);
      invSlots[it.slot] = entry;
    } else {
      addItem(it.name, it.count ?? 1);
    }
  }

  let heldItem = options.heldItem ?? null;
  let currentWindow = null;
  let nextEid = 800;
  const furnaceStates = new Map(Object.entries(options.furnaces ?? {}));
  const chestStates = new Map(Object.entries(options.chests ?? {}));
  const calls = {
    dig: [],
    placeBlock: [],
    equip: [],
    craft: [],
    moves: [],
    failedMoves: [],
    openFurnace: [],
    openContainer: [],
    look: [],
    lookAt: [],
    attack: [],
    stopMove: 0,
  };

  const selfEntity = {
    id: 1,
    username,
    name: username,
    type: 'player',
    kind: 'player',
    position: {
      get x() { return state.x; },
      set x(v) { state.x = v; },
      get y() { return state.y; },
      set y(v) { state.y = v; },
      get z() { return state.z; },
      set z(v) { state.z = v; },
    },
    get yaw() { return state.yaw; },
    set yaw(v) { state.yaw = v; },
    get pitch() { return state.pitch; },
    set pitch(v) { state.pitch = v; },
    height: 1.8,
    width: 0.6,
  };

  const entities = {
    '1': selfEntity,
    ...(options.entities ?? {}),
  };
  const players = {
    [username]: { username, entity: selfEntity },
    ...(options.players ?? {}),
  };

  const isSolidAt = (x, y, z) => {
    const b = blocks.get(keyOf(x, y, z));
    return Boolean(b && b.boundingBox === 'block');
  };

  const applyGravity = () => {
    if (state.jumping) return;
    const fx = Math.floor(state.x);
    const fz = Math.floor(state.z);
    let cy = Math.floor(state.y + 0.05);
    while (cy > 50 && !isSolidAt(fx, cy - 1, fz)) {
      cy -= 1;
    }
    state.y = cy;
  };

  const bot = Object.defineProperties(
    emitter,
    Object.getOwnPropertyDescriptors({
      username,
      version: '1.21.1',
      isAlive: true,
      entity: selfEntity,
      entities,
      players,
      physics: { gravity: true },
      registry: { items: ITEM_BY_ID, itemsByName: ITEM_BY_NAME },
      spawnPoint: options.spawnPoint ?? { x: 0, y: 64, z: 0 },
      game: { dimension: state.dimension, gameMode: 'survival', difficulty: 'normal' },
      time: { timeOfDay: state.timeOfDay, day: 1 },
      isRaining: false,
      thunderState: 0,
      _client: clientEmitter,
      get currentWindow() { return currentWindow; },
      get heldItem() { return heldItem; },
      set heldItem(v) { heldItem = v; },
      get health() { return state.health; },
      set health(v) { state.health = v; },
      get food() { return state.food; },
      set food(v) { state.food = v; },
      get isSleeping() { return state.isSleeping; },
      set isSleeping(v) { state.isSleeping = v; },
      inventory: {
        slots: invSlots,
        inventoryStart: 9,
        inventoryEnd: 45,
        emptySlotCount: () => Math.max(0, 36 - items.length),
        items: () => items.map((i) => ({ ...i })),
        count: (id) => items.filter((i) => i.type === id).reduce((s, i) => s + i.count, 0),
      },
      _addItem: addItem,
      _removeItem: removeItem,
      _blocks: blocks,
      _state: state,
      _calls: calls,
      _entities: entities,
      _players: players,
      _furnaces: furnaceStates,
      _chests: chestStates,
      blockAt(vec) {
        if (!vec || typeof vec.x !== 'number') return null;
        const bx = Math.floor(vec.x);
        const by = Math.floor(vec.y);
        const bz = Math.floor(vec.z);
        return blocks.get(keyOf(bx, by, bz)) ?? null;
      },
      itemByName(name) {
        return items.find((i) => i.name === name && i.count > 0) ?? null;
      },
      async look(yaw, pitch) {
        calls.look.push({ yaw, pitch });
        state.yaw = yaw;
        state.pitch = pitch;
      },
      async lookAt(vec) {
        calls.lookAt.push({ x: vec.x, y: vec.y, z: vec.z });
        const dx = vec.x - state.x;
        const dz = vec.z - state.z;
        if (Math.hypot(dx, dz) > 1e-6) {
          state.yaw = Math.atan2(-dx, -dz);
        }
      },
      setControlState(ctrl, on) {
        if (ctrl === 'jump') {
          state.jumping = Boolean(on);
          if (on) {
            const fx = Math.floor(state.x);
            const fy = Math.floor(state.y);
            const fz = Math.floor(state.z);
            if (isSolidAt(fx, fy - 1, fz) && !isSolidAt(fx, fy + 2, fz)) {
              state.y = fy + 1.05;
            }
          } else {
            applyGravity();
          }
        }
      },
      clearControlStates() {
        state.jumping = false;
        applyGravity();
      },
      async equip(item, dest = 'hand') {
        const name = typeof item === 'string' ? item : item?.name;
        const found =
          (typeof item === 'object' && item !== null ? items.find((i) => i.name === item.name && i.count > 0) ?? item : null) ??
          items.find((i) => i.name === name && i.count > 0);
        if (!found) throw new Error(`missing_item:${String(name)}`);
        calls.equip.push({ name: found.name, destination: dest });
        if (dest === 'off-hand') {
          invSlots[45] = { ...found, slot: 45 };
        } else {
          heldItem = { ...found };
        }
      },
      async dig(blk) {
        if (options.digOverride) {
          await options.digOverride(blk, { state, blocks, heldItem });
        }
        const p = blk.position;
        calls.dig.push({
          name: blk.name,
          x: Math.floor(p.x),
          y: Math.floor(p.y),
          z: Math.floor(p.z),
          held: heldItem?.name ?? null,
        });
        if (options.collectBlockOnDig !== false) {
          addItem(blk.name, 1);
        }
        if (options.spawnDropOnDig === true) {
          const eid = nextEid++;
          entities[String(eid)] = {
            id: eid,
            name: 'item',
            type: 'object',
            itemName: blk.name,
            itemCount: 1,
            position: makeVec(Math.floor(p.x) + 0.5, Math.floor(p.y) + 0.25, Math.floor(p.z) + 0.5),
            getDroppedItem: () => ({ name: blk.name, count: 1 }),
          };
        }
        blocks.set(keyOf(p.x, p.y, p.z), makeBlock('air', p.x, p.y, p.z));
        applyGravity();
      },
      stopDigging() {},
      async placeBlock(refBlock, faceVec) {
        const dest = {
          x: Math.floor(refBlock.position.x + faceVec.x),
          y: Math.floor(refBlock.position.y + faceVec.y),
          z: Math.floor(refBlock.position.z + faceVec.z),
        };
        const blockName = heldItem?.name ?? 'dirt';
        if (options.placeOverride) {
          await options.placeOverride(dest, blockName);
        }
        calls.placeBlock.push({ itemName: blockName, ...dest });
        removeItem(blockName, 1);
        if (!items.some((i) => i.name === blockName)) heldItem = null;
        blocks.set(keyOf(dest.x, dest.y, dest.z), makeBlock(blockName, dest.x, dest.y, dest.z));
        if (
          Math.floor(state.x) === dest.x &&
          Math.floor(state.z) === dest.z &&
          state.y >= dest.y + 0.9
        ) {
          state.y = dest.y + 1;
        }
      },
      recipesAll(itemType, _m, table) {
        return RECIPES.filter((r) => r.result.id === itemType && (!r.requiresTable || Boolean(table)));
      },
      recipesFor(itemType, _m, minCount, table) {
        return RECIPES.filter((r) => {
          if (r.result.id !== itemType || (r.requiresTable && !table)) return false;
          const times = Math.ceil((minCount ?? 1) / r.result.count);
          return r.delta.every((d) => {
            const have = items.filter((i) => i.type === d.id).reduce((s, i) => s + i.count, 0);
            return have + d.count * times >= 0;
          });
        });
      },
      async craft(recipe, count = 1) {
        const outId = recipe?.result?.id;
        const outName = ITEM_BY_ID[outId]?.name;
        calls.craft.push({ name: outName, count });
        for (const d of recipe?.delta ?? []) {
          const dName = ITEM_BY_ID[d.id]?.name;
          if (dName && d.count < 0) removeItem(dName, Math.abs(d.count) * count);
        }
        if (outName) addItem(outName, (recipe?.result?.count ?? 1) * count);
      },
      async openFurnace(blk) {
        const fKey = keyOf(blk.position.x, blk.position.y, blk.position.z);
        calls.openFurnace.push({ pos: { x: Math.floor(blk.position.x), y: Math.floor(blk.position.y), z: Math.floor(blk.position.z) } });
        if (options.openFurnaceOverride) {
          return await options.openFurnaceOverride(blk, fKey);
        }
        if (!furnaceStates.has(fKey)) {
          furnaceStates.set(fKey, { input: null, fuel: null, output: null, fuelRatio: 0, progressRatio: 0 });
        }
        const fs = furnaceStates.get(fKey);
        const win = {
          id: 77,
          type: 'minecraft:furnace',
          slots: invSlots,
          inventoryStart: 3,
          inventoryEnd: 39,
          get fuel() { return fs.fuelRatio ?? 0; },
          get progress() { return fs.progressRatio ?? 0; },
          items: () => items.map((i) => ({ ...i })),
          inputItem: () => fs.input ?? null,
          fuelItem: () => fs.fuel ?? null,
          outputItem: () => fs.output ?? null,
          async putInput(itemType, _m, cnt) {
            const name = ITEM_BY_ID[itemType]?.name;
            if (!name) return;
            const moved = removeItem(name, cnt);
            fs.input = { name, count: (fs.input?.count ?? 0) + moved, type: itemType };
          },
          async putFuel(itemType, _m, cnt) {
            const name = ITEM_BY_ID[itemType]?.name;
            if (!name) return;
            const moved = removeItem(name, cnt);
            fs.fuel = { name, count: (fs.fuel?.count ?? 0) + moved, type: itemType };
          },
          async takeOutput() {
            if (!fs.output) return null;
            const out = { ...fs.output };
            addItem(out.name, out.count);
            fs.output = null;
            return out;
          },
          close() {
            if (currentWindow === win) currentWindow = null;
          },
        };
        currentWindow = win;
        return win;
      },
      async openContainer(blk) {
        const cKey = keyOf(blk.position.x, blk.position.y, blk.position.z);
        calls.openContainer.push({ pos: { x: Math.floor(blk.position.x), y: Math.floor(blk.position.y), z: Math.floor(blk.position.z) } });
        if (!chestStates.has(cKey)) {
          chestStates.set(cKey, []);
        }
        const cItems = chestStates.get(cKey);
        const slots = new Array(63).fill(null);
        for (let i = 0; i < Math.min(27, cItems.length); i += 1) {
          const entry = cItems[i];
          const spec = ITEM_BY_NAME[entry.name] ?? { id: 900, stackSize: 64 };
          slots[i] = { name: entry.name, count: entry.count, type: spec.id, slot: i, stackSize: spec.stackSize };
        }
        for (let s = 9; s <= 44; s += 1) {
          slots[27 + (s - 9)] = invSlots[s];
        }
        const win = {
          id: 88,
          type: 'minecraft:chest',
          slots,
          inventoryStart: 27,
          inventoryEnd: 63,
          containerItems: () => slots.slice(0, 27).filter(Boolean),
          close() {
            if (currentWindow === win) currentWindow = null;
          },
        };
        currentWindow = win;
        return win;
      },
      closeWindow(win) {
        win?.close?.();
        if (currentWindow === win) currentWindow = null;
      },
      pathfinder: {
        setMovements() {},
        stop() {
          calls.stopMove += 1;
        },
        async goto(goal) {
          if (options.gotoOverride) {
            try {
              await options.gotoOverride(goal, { state, blocks, entities });
            } catch (err) {
              calls.failedMoves.push({ x: goal?.x ?? null, y: goal?.y ?? null, z: goal?.z ?? null });
              throw err;
            }
          }
          const gx = typeof goal.x === 'number' ? goal.x : state.x;
          const gz = typeof goal.z === 'number' ? goal.z : state.z;
          const tx = Number.isInteger(gx) ? gx + 0.5 : gx;
          const tz = Number.isInteger(gz) ? gz + 0.5 : gz;
          const ty = typeof goal.y === 'number' ? goal.y : state.y;
          calls.moves.push({ x: tx, y: ty, z: tz });
          state.x = tx;
          state.z = tz;
          if (typeof goal.y === 'number') {
            state.y = ty;
          }
          applyGravity();
          if (options.autoPickupOnMove !== false) {
            for (const [eid, ent] of Object.entries(entities)) {
              if (
                ent?.name === 'item' &&
                Math.hypot(ent.position.x - state.x, ent.position.y - state.y, ent.position.z - state.z) <= 1.15
              ) {
                if (ent.itemName) addItem(ent.itemName, ent.itemCount ?? 1);
                delete entities[eid];
              }
            }
          }
        },
      },
      async waitForTicks() {},
      async attack(target) {
        calls.attack.push({ id: target?.id ?? null, name: target?.name ?? null });
      },
      async activateBlock() {},
      chat() {},
      quit() {
        emitter.emit('end', 'quit');
      },
      end() {
        emitter.emit('end', 'end');
      },
    }),
  );

  queueMicrotask(() => {
    if (options.loginPacket) {
      clientEmitter.emit('login', options.loginPacket);
    }
    emitter.emit('spawn');
  });

  return bot;
}

function makeWorldNotesBridgeForStore(store, entityId, saveKey, worldKey) {
  return {
    get: (key) => store.get(entityId, saveKey, worldKey, key),
    upsert: (input) =>
      store.upsert(entityId, saveKey, worldKey, input.key, input.value, {
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
      }),
    query: (filter) => store.query(entityId, saveKey, worldKey, filter),
    remove: (key) => store.remove(entityId, saveKey, worldKey, key),
  };
}

async function waitFor(predicate, timeoutMs = 6000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(await predicate());
}

function makeTestRuntime(entityId, username, conn, runner, store, extra = {}) {
  return new CharacterRuntime({
    entityId,
    username,
    connection: conn,
    cerebellumBackend: null,
    haltBarrier: new PerEntityHaltBarrier(entityId),
    reflexChannels: new McReflexChannels(),
    narrative: new McNarrativeTracker(),
    scriptRunner: runner,
    scriptStore: store,
    defaultViewDistance: 24,
    speechMinIntervalMs: 0,
    behaviorTimeoutMs: 12_000,
    perceptionIntervalMs: 0,
    reflexIntervalMs: 0,
    damageCoalesceMs: 0,
    now: () => Date.now(),
    ...extra,
  });
}

async function runBehaviorAndWait(rt, name, params = {}, timeoutMs = 10_000, runOptions = undefined) {
  const start = await rt.runBehavior(name, params, runOptions);
  assert.equal(start.ok, true, `${name} 启动失败: ${JSON.stringify(start)}`);
  const settled = await waitFor(
    () =>
      rt.getStatus().activeBehavior === null &&
      rt.getStatus().recentOutcomes.some((o) => o.runId === start.runId),
    timeoutMs,
  );
  assert.equal(settled, true, `${name} 未在 ${timeoutMs}ms 内结束`);
  return rt.getStatus().recentOutcomes.find((o) => o.runId === start.runId);
}

// 注册默认 T3.7 L4 演武场场景钩子
registerWave3ArenaScenario({
  id: 'wave3_l4_multi_pillar_cabin_workshop_social',
  title: 'Wave 3 L4 演武场：多柱云杉 + 木屋保护 + 基地工坊复用 + 社交礼让',
  tags: ['wave3', 'L4', 'scaffold_pillar', 'cabin', 'workshop', 'social'],
  async setup(ctx) {
    const blocks = buildFlatWorldMap(-40, 48, -24, 24, 63);
    // 1. 8m 自然云杉树 @ (6, 64..71, 0) -> scaffold_pillar
    for (let y = 64; y <= 71; y += 1) {
      blocks.set(keyOf(6, y, 0), makeBlock('spruce_log', 6, y, 0));
    }
    // 2. 玩家木屋 @ (-6, 64..66, 0..2) 含 planks + door + glass + white_bed + 原木角柱
    for (let y = 64; y <= 66; y += 1) {
      blocks.set(keyOf(-6, y, 0), makeBlock('spruce_log', -6, y, 0));
      blocks.set(keyOf(-6, y, 1), makeBlock('oak_planks', -6, y, 1));
      blocks.set(keyOf(-7, y, 0), makeBlock('oak_planks', -7, y, 0));
    }
    blocks.set(keyOf(-6, 65, 1), makeBlock('glass', -6, 65, 1));
    blocks.set(keyOf(-7, 64, 1), makeBlock('white_bed', -7, 64, 1, { props: { part: 'foot', facing: 'west', occupied: false } }));
    blocks.set(keyOf(-7, 64, 2), makeBlock('oak_door', -7, 64, 2, { props: { half: 'lower', open: false } }));
    // 3. 36m 外固定基地工坊 @ (36, 64, 0)
    blocks.set(keyOf(36, 64, 0), makeBlock('crafting_table', 36, 64, 0));
    blocks.set(keyOf(38, 64, 0), makeBlock('furnace', 38, 64, 0));
    // 4. 玩家正在采挖的橡木 @ (0, 64, -5)
    blocks.set(keyOf(0, 64, -5), makeBlock('oak_log', 0, 64, -5));

    const steveEntity = {
      id: 201,
      name: 'Steve',
      username: 'Steve',
      displayName: 'Steve',
      type: 'player',
      kind: 'player',
      position: makeVec(1.5, 64, -4.5),
      yaw: Math.PI,
      headYaw: Math.PI,
      pitch: 0,
    };

    const bot = makeWave3Bot({
      username: 'L4ArenaBot',
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks,
      spawnPoint: { x: 0, y: 64, z: 0 },
      loginPacket: { worldState: { hashedSeed: 9001n } },
      items: [
        { name: 'iron_axe', count: 1 },
        { name: 'iron_pickaxe', count: 1 },
        { name: 'dirt', count: 16 },
        { name: 'cobblestone', count: 4 },
        { name: 'oak_planks', count: 4 },
        { name: 'stick', count: 4 },
        { name: 'bread', count: 4 },
      ],
      entities: {
        '201': steveEntity,
        '901': {
          id: 901,
          name: 'item',
          type: 'object',
          itemName: 'cooked_beef',
          itemCount: 1,
          position: makeVec(-9, 64, 0.5),
          getDroppedItem: () => ({ name: 'cooked_beef', count: 1 }),
        },
        '902': {
          id: 902,
          name: 'item',
          type: 'object',
          itemName: 'apple',
          itemCount: 1,
          position: makeVec(1.5, 64, 4.5),
          getDroppedItem: () => ({ name: 'apple', count: 1 }),
        },
      },
      players: { Steve: { username: 'Steve', entity: steveEntity } },
    });

    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'L4ArenaBot', offlineMode: true, viewDistance: 32 },
      async () => bot,
    );
    await conn.connect();
    const rt = makeTestRuntime('ent_l4_arena', 'L4ArenaBot', conn, ctx.runner, ctx.store, {
      autonomyRadiusBlocks: 64,
      worldNotes: ctx.worldNotes,
    });
    await rt.recordBaseWorkshop({
      baseName: 'primary',
      center: { x: 37, y: 64, z: 0 },
      utilities: [
        { kind: 'crafting_table', position: { x: 36, y: 64, z: 0 } },
        { kind: 'furnace', position: { x: 38, y: 64, z: 0 } },
      ],
      pinned: true,
    });
    return { bot, conn, rt, steveEntity };
  },
  async run(state) {
    const { bot, rt, steveEntity } = state;
    // 1. 玩家在 (0, 64, -5) 正挖橡木；倒地同伴掉落在 (-12, 64, 0.5) 附近
    bot.emit('blockBreakProgressObserved', { position: { x: 0, y: 64, z: -5 } }, 3, steveEntity);
    rt.recordPlayerDownedAt('AllyDowned', { x: -12, y: 64, z: 0.5 }, { radius: 6, ttlMs: 120_000 });

    const yieldOut = await runBehaviorAndWait(rt, 'mine_visible_block', {
      blockName: 'oak_log',
      count: 1,
      maxDistance: 12,
    });
    // 2. 社交拾遗礼让：跳过倒地圈 (-12,64,0.5) 的 diamond，仅拾取安全区 apple
    const forageStart = await rt.runBehavior('forage', {
      targetCount: 0,
      maxDistance: 16,
      allowHunting: false,
      pollIntervalMs: 80,
    });
    assert.equal(forageStart.ok, true);
    const pickedApple = await waitFor(() => bot._entities['902'] === undefined, 4500);
    await rt.stopBehavior('test-done');
    // 3. 尝试采集近邻木屋（紧邻 -6,64,0 原木柱）被保护；采集 8m 云杉树（6,64..71,0）垫柱+自顶向下拆柱
    const cabinTreeScan = scanNaturalTreeCluster(bot, null, { position: { x: -6, y: 64, z: 0 } });
    const gatherRes = await runBehaviorAndWait(rt, 'gather', {
      blockName: 'spruce_log',
      targetCount: 8,
      maxDistance: 16,
      autoUpgradeTools: false,
      autoCollectDrops: false,
    });
    // 4. 36m 外固定基地工坊复用合成 stone_pickaxe，且不回收工作台
    const craftRes = await runBehaviorAndWait(rt, 'craft_item', {
      itemName: 'stone_pickaxe',
      count: 1,
    });

    return { yieldOut, cabinTreeScan, gatherRes, craftRes, pickedApple };
  },
  verify(result, state) {
    const { bot } = state;
    assert.equal(result.yieldOut?.output?.ok, false);
    assert.equal(result.yieldOut?.output?.reason, 'player_mining_yield');
    assert.equal(result.cabinTreeScan.found, false);
    assert.equal(result.cabinTreeScan.rejectedReason, 'player_building_protected');
    assert.equal(result.gatherRes?.output?.ok, true, JSON.stringify(result.gatherRes));
    assert.equal(result.gatherRes?.output?.gathered, 8);
    // 树桩与树顶全部伐净，脚手架拆收零残留，木屋零破坏
    for (let y = 64; y <= 71; y += 1) {
      assert.equal(bot.blockAt(makeVec(6, y, 0))?.name, 'air', `云杉树干 (${6},${y},0) 应全伐净`);
    }
    for (const d of bot._calls.dig) {
      assert.ok(!(d.x <= -6 && d.z >= 0 && d.z <= 2), `绝不能破坏木屋方块: ${JSON.stringify(d)}`);
    }
    const leftoverScaffolds = bot._calls.placeBlock.filter(
      (p) => bot.blockAt(makeVec(p.x, p.y, p.z))?.name !== 'air',
    );
    assert.equal(leftoverScaffolds.length, 0, '演武场脚手架必须零残留');
    assert.equal(result.craftRes?.output?.ok, true);
    assert.equal(result.craftRes?.output?.reusedTable, true);
    assert.equal(result.craftRes?.output?.isFixedBase, true);
    assert.equal(bot.blockAt(makeVec(36, 64, 0))?.name, 'crafting_table', '基地工作台绝不可被回收');
    assert.equal(result.pickedApple, true, '演武场应先拾取倒地圈外安全 apple');
    assert.ok(bot._entities['901'] !== undefined, '倒地排除圈内 cooked_beef 绝不可被拾取');
    assert.equal(bot._entities['902'], undefined, '安全区 apple 应被正常拾取');
  },
  async teardown(state) {
    await state.rt.dispose().catch(() => {});
    await state.conn.disconnect('l4-arena-done').catch(() => {});
  },
});

// =========================================================================
// 主测试执行（仅直接运行脚本时触发，import 时零副作用）
// =========================================================================

async function runAllTests() {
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

  const tempRoot = mkdtempSync(join(tmpdir(), 'wisp-mc30-wave3-'));

  try {
    const runner = new WorkerScriptRunner({ defaultRunTimeoutMs: 12_000 });
    const builtins = loadBuiltinBehaviors();
    const makeStore = (sub) =>
      new BehaviorScriptStore({
        dataDir: join(tempRoot, sub),
        builtins,
        validator: runner,
        apiReference: BEHAVIOR_API_REFERENCE,
      });

    // ---------------------------------------------------------------------
    // 1. A3.1 / T3.1 (accompany)
    // ---------------------------------------------------------------------
    await test('1. A3.1 / T3.1 (accompany): optional 移动不触发 mode_stuck、长距跑图收紧放宽与有界 lastKnownPlayer 追失联', async () => {
      // 1a. CharacterRuntime: 舒适圈内 optional 拾取与闲逛失败不触发 mode_stuck，且合作静站保持完好
      {
        let fakeNowMs = 1_700_000_000_000;
        const obsEvents = [];
        const steve = {
          id: 201,
          name: 'Steve',
          username: 'Steve',
          displayName: 'Steve',
          type: 'player',
          kind: 'player',
          position: makeVec(3.5, 64, 0.5),
          yaw: 0,
          headYaw: 0,
          pitch: 0,
        };
        const blocks = buildFlatWorldMap(-16, 16, -16, 16, 63);
        const bot = makeWave3Bot({
          username: 'AccHoldBot',
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks,
          entities: {
            '201': steve,
            '301': {
              id: 301,
              name: 'item',
              type: 'object',
              itemName: 'oak_log',
              itemCount: 1,
              position: makeVec(4.5, 64, 0.5),
            },
          },
          players: { Steve: { username: 'Steve', entity: steve } },
          gotoOverride: async () => {
            throw new Error('no_path');
          },
        });
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: 'AccHoldBot', offlineMode: true, viewDistance: 24 },
          async () => bot,
        );
        await conn.connect();
        const rt = makeTestRuntime('ent_acc_hold', 'AccHoldBot', conn, runner, makeStore('acc-hold'), {
          stuckTimeoutMs: 1_500,
          now: () => fakeNowMs,
          onObservation: (ev) => obsEvents.push(ev),
        });
        try {
          const modeStart = await rt.runBehavior('accompany', {
            targetName: 'Steve',
            leashRadius: 10,
            distance: 4,
            pollIntervalMs: 150,
            pickUpNearbyDrops: true,
          });
          assert.equal(modeStart.ok, true);
          // 等到 accompany 真正执行过 look 与失败的 optional 拾取移动
          const sawOptionalTry = await waitFor(
            () => bot._calls.look.length >= 2 && bot._calls.failedMoves.length >= 1,
            3000,
          );
          assert.equal(sawOptionalTry, true);
          await new Promise((r) => setTimeout(r, 350));
          // 推过 2 倍以上 stuckTimeoutMs 并触发 watchdog 检查
          for (let step = 0; step < 3; step += 1) {
            fakeNowMs += 1_000;
            await rt.pollPerceptionNow();
          }
          assert.equal(
            obsEvents.some((e) => e.meta?.wakeReason === 'watchdog-task-stall'),
            false,
            `舒适圈内 optional 移动失败绝不可触发 watchdog-task-stall: ${JSON.stringify(obsEvents)}`,
          );
          assert.equal(rt.getStatus().activeBehavior?.behaviorName, 'accompany', 'accompany 静站保持必须完好存续');
        } finally {
          await rt.dispose();
          await conn.disconnect();
        }
      }

      // 1b. WorkerScriptRunner 精度验证：>12m 持续移动收紧舒适圈至 5.5 / 追随至 2.8，静停后放宽恢复
      {
        const accScript = builtins.find((b) => b.name === 'accompany').code;
        let botPos = { x: 0.5, y: 64, z: 0.5 };
        let playerPos = { x: 1.5, y: 64, z: 0.5 };
        const followCalls = [];
        const lookCalls = [];
        const bridge = {
          sense: {
            vitals: async () => ({ position: { ...botPos }, health: 20, food: 20, isSleeping: false, msSinceLastDrop: 60_000 }),
            findPlayer: async () => ({
              found: true,
              handle: '201',
              name: 'Steve',
              position: { ...playerPos },
              distance: Math.hypot(playerPos.x - botPos.x, playerPos.z - botPos.z),
              lineOfSight: true,
              sheltered: false,
            }),
            findEntity: async () => ({ found: false }),
            observe: async () => ({ entities: [] }),
            socialContext: async () => ({ activePlayerMiningBlocks: [], deathDropExclusionZones: [], lastKnownPlayer: null }),
          },
          actions: {
            follow: async (args) => {
              followCalls.push({ ...args, t: Date.now() });
              if (args.position) {
                botPos = { x: args.position.x - 2.0, y: args.position.y, z: args.position.z };
              }
              return { ok: true, outcome: 'success' };
            },
            moveNear: async () => ({ ok: true, outcome: 'success' }),
            lookAt: async (args) => {
              lookCalls.push({ ...args, t: Date.now() });
              return { ok: true, outcome: 'success' };
            },
            stopMove: async () => ({ ok: true, outcome: 'success' }),
          },
        };
        const handle = runner.start(accScript, {
          targetName: 'Steve',
          leashRadius: 10,
          distance: 4,
          pollIntervalMs: 150,
          pickUpNearbyDrops: false,
        }, bridge);
        try {
          await waitFor(() => lookCalls.length >= 1, 2000);
          // 连续两跳跨出 >12m 触发 travelActive
          playerPos = { x: 9.5, y: 64, z: 0.5 };
          await new Promise((r) => setTimeout(r, 200));
          playerPos = { x: 16.5, y: 64, z: 0.5 };
          await waitFor(() => followCalls.length >= 1, 2000);
          // 此时设距离为 7.0m（< 旧 10m 圈，但 > 收紧后的 5.5m 圈），验证紧跟至 <= 3m
          const followBefore = followCalls.length;
          botPos = { x: 9.5, y: 64, z: 0.5 };
          playerPos = { x: 16.5, y: 64, z: 0.5 };
          const tightened = await waitFor(() => followCalls.length > followBefore, 2000);
          assert.equal(tightened, true, '持续跑图 >12m 后距离 7m 必须触发收紧跟随');
          const tightCall = followCalls[followCalls.length - 1];
          assert.ok(tightCall.distance >= 2.5 && tightCall.distance <= 3.0, `收紧跟随距应在 2.5–3 之间: ${tightCall.distance}`);

          // 玩家原地静站超过 stationaryDwellMs (max(1500, 150*6)=1500ms) -> 放宽恢复 10m 舒适圈
          botPos = { x: 14.5, y: 64, z: 0.5 };
          await new Promise((r) => setTimeout(r, 1750));
          const callsBeforeRelaxCheck = followCalls.length;
          const looksBeforeRelaxCheck = lookCalls.length;
          botPos = { x: 9.0, y: 64, z: 0.5 }; // 7.5m: < 10m 但 > 5.5m
          await waitFor(() => lookCalls.length >= looksBeforeRelaxCheck + 2, 2000);
          assert.equal(
            followCalls.length,
            callsBeforeRelaxCheck,
            '静站足够时长放宽后，7.5m 距离应回落舒适圈不再紧追',
          );
        } finally {
          await handle.stop({ hard: true, reason: 'test-done' }).catch(() => {});
        }
      }

      // 1c. CharacterRuntime: 实体脱视野/失联后有界追踪 lastKnownPlayer（optional: true）后停候，不触发 mode_stuck
      {
        const fakeNowMs = Date.now();
        const obsEvents = [];
        const steve = {
          id: 201,
          name: 'Steve',
          username: 'Steve',
          displayName: 'Steve',
          type: 'player',
          kind: 'player',
          position: makeVec(12.5, 64, 0.5),
          yaw: 0,
          headYaw: 0,
          pitch: 0,
        };
        const blocks = buildFlatWorldMap(-20, 20, -16, 16, 63);
        const bot = makeWave3Bot({
          username: 'AccLostBot',
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks,
          entities: { '201': steve },
          players: { Steve: { username: 'Steve', entity: steve } },
        });
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: 'AccLostBot', offlineMode: true, viewDistance: 24 },
          async () => bot,
        );
        await conn.connect();
        const rt = makeTestRuntime('ent_acc_lost', 'AccLostBot', conn, runner, makeStore('acc-lost'), {
          stuckTimeoutMs: 2_000,
          now: () => fakeNowMs,
          onObservation: (ev) => obsEvents.push(ev),
        });
        try {
          await rt.pollPerceptionNow(); // 记录 lastKnownPlayer @ (12.5, 64, 0.5)
          delete bot._entities['201'];
          delete bot._players.Steve;
          const m = await rt.runBehavior('accompany', {
            targetName: 'Steve',
            leashRadius: 10,
            distance: 4,
            pollIntervalMs: 150,
            pickUpNearbyDrops: false,
          });
          assert.equal(m.ok, true);
          const pursued = await waitFor(() => bot._calls.moves.some((mv) => mv.x >= 9), 3000);
          assert.equal(pursued, true, '玩家消失后应朝 lastKnownPlayer 坐标有界追寻');
          assert.ok(bot._state.x >= 8, `追寻后位置应靠近 lastKnownPlayer: x=${bot._state.x}`);
          // 等待追寻边界耗尽并停稳
          await new Promise((r) => setTimeout(r, 400));
          const movesAfterExhaust = bot._calls.moves.length;
          await new Promise((r) => setTimeout(r, 400));
          assert.equal(bot._calls.moves.length, movesAfterExhaust, '有界追失联耗尽后应原地停候不再循环追赶');
          assert.equal(obsEvents.some((e) => e.meta?.wakeReason === 'watchdog-task-stall'), false);
        } finally {
          await rt.dispose();
          await conn.disconnect();
        }
      }
    });

    // ---------------------------------------------------------------------
    // 2. A3.2 / T3.2 (scanNaturalTreeCluster + gather.js)
    // ---------------------------------------------------------------------
    await test('2. A3.2 / T3.2 (scanNaturalTreeCluster + gather.js): 五档树形策略、脚手架自顶向下拆收、木屋保护与单箱/浮空回退', async () => {
      // 2a. scanNaturalTreeCluster 直接语义验证
      {
        const blocks = buildFlatWorldMap(-24, 24, -24, 24, 63);
        // ground (h=4: 64..68) @ (4,0)
        for (let y = 64; y <= 68; y += 1) blocks.set(keyOf(4, y, 0), makeBlock('oak_log', 4, y, 0));
        // leave_bottom_1 (h=6: 64..70) @ (8,0)
        for (let y = 64; y <= 70; y += 1) blocks.set(keyOf(8, y, 0), makeBlock('oak_log', 8, y, 0));
        // scaffold_pillar (h=7: 64..71) @ (12,0)
        for (let y = 64; y <= 71; y += 1) blocks.set(keyOf(12, y, 0), makeBlock('spruce_log', 12, y, 0));
        // spiral_2x2 (h=6: 64..70) @ (-6..-5, 6..7)
        for (let y = 64; y <= 70; y += 1) {
          for (const [tx, tz] of [[-6, 6], [-5, 6], [-6, 7], [-5, 7]]) {
            blocks.set(keyOf(tx, y, tz), makeBlock('spruce_log', tx, y, tz));
          }
        }
        // partiallyFelled (air@64, oak_log@65..67) @ (0,6)
        for (let y = 65; y <= 67; y += 1) blocks.set(keyOf(0, y, 6), makeBlock('oak_log', 0, y, 6));
        // lone ground-side chest @ (-10, 64, 1) next to natural tree @ (-10, 64..67, 0)
        for (let y = 64; y <= 67; y += 1) blocks.set(keyOf(-10, y, 0), makeBlock('oak_log', -10, y, 0));
        blocks.set(keyOf(-10, 64, 1), makeBlock('chest', -10, 64, 1));
        // unprotected floating log (air@64,65, log@66) @ (0,-8)
        blocks.set(keyOf(0, 66, -8), makeBlock('oak_log', 0, 66, -8));

        // 5 类玩家木屋紧邻场景：planks / door / glass / bed / multi-anchor workshop
        const cabinSpecs = [
          { lx: -14, lz: -4, adj: [-14, 64, -3, 'oak_planks'] },
          { lx: -14, lz: -8, adj: [-14, 64, -7, 'oak_door'] },
          { lx: -14, lz: -12, adj: [-14, 65, -11, 'glass'] },
          { lx: -18, lz: -4, adj: [-18, 64, -3, 'white_bed'] },
        ];
        for (const c of cabinSpecs) {
          for (let y = 64; y <= 66; y += 1) blocks.set(keyOf(c.lx, y, c.lz), makeBlock('spruce_log', c.lx, y, c.lz));
          blocks.set(keyOf(c.adj[0], c.adj[1], c.adj[2]), makeBlock(c.adj[3], c.adj[0], c.adj[1], c.adj[2]));
        }
        // multi-anchor workshop: chest + crafting_table adjacent to log @ (-18, 64..66, -10)
        for (let y = 64; y <= 66; y += 1) blocks.set(keyOf(-18, y, -10), makeBlock('spruce_log', -18, y, -10));
        blocks.set(keyOf(-18, 64, -9), makeBlock('chest', -18, 64, -9));
        blocks.set(keyOf(-17, 64, -10), makeBlock('crafting_table', -17, 64, -10));

        const bot = makeWave3Bot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks });
        assert.equal(scanNaturalTreeCluster(bot, null, { position: { x: 4, y: 64, z: 0 } }).strategy, 'ground');
        assert.equal(scanNaturalTreeCluster(bot, null, { position: { x: 8, y: 64, z: 0 } }).strategy, 'leave_bottom_1');
        const spRes = scanNaturalTreeCluster(bot, null, { position: { x: 12, y: 64, z: 0 } });
        assert.equal(spRes.strategy, 'scaffold_pillar');
        assert.ok(spRes.recommendedScaffoldCount >= 1 && spRes.recommendedScaffoldCount <= 3);
        const s2x2 = scanNaturalTreeCluster(bot, null, { position: { x: -6, y: 64, z: 6 } });
        assert.equal(s2x2.trunkWidth, 2);
        assert.equal(s2x2.strategy, 'spiral_2x2');
        const pfRes = scanNaturalTreeCluster(bot, null, { position: { x: 0, y: 65, z: 6 } });
        assert.equal(pfRes.found, true);
        assert.equal(pfRes.isNatural, true);
        assert.equal(pfRes.partiallyFelled, true);
        const loneChestTree = scanNaturalTreeCluster(bot, null, { position: { x: -10, y: 64, z: 0 } });
        assert.equal(loneChestTree.found, true);
        assert.equal(loneChestTree.isNatural, true);
        const floatRes = scanNaturalTreeCluster(bot, null, { position: { x: 0, y: 66, z: -8 } });
        assert.equal(floatRes.found, false);
        assert.equal(floatRes.rejectedReason, 'not_natural_ground');

        for (const c of [...cabinSpecs, { lx: -18, lz: -10 }]) {
          const rej = scanNaturalTreeCluster(bot, null, { position: { x: c.lx, y: 64, z: c.lz } });
          assert.equal(rej.found, false);
          assert.equal(rej.isNatural, false);
          assert.equal(rej.rejectedReason, 'player_building_protected', `木屋/多锚点 (${c.lx},${c.lz}) 必须拦截`);
        }
      }

      // 2b. gather.js E2E：ground / leave_bottom_1 / scaffold_pillar (7-10m 云杉全拆柱) / spiral_2x2 / partiallyFelled
      const runGatherScene = async (tag, setupFn, items, gatherParams, checkFn) => {
        const blocks = buildFlatWorldMap(-20, 20, -20, 20, 63);
        setupFn(blocks);
        const bot = makeWave3Bot({
          username: `Tree_${tag}`,
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks,
          items,
        });
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: `Tree_${tag}`, offlineMode: true, viewDistance: 24 },
          async () => bot,
        );
        await conn.connect();
        const rt = makeTestRuntime(`ent_tree_${tag}`, `Tree_${tag}`, conn, runner, makeStore(`tree-${tag}`), {
          autonomyRadiusBlocks: 40,
        });
        try {
          const out = await runBehaviorAndWait(rt, 'gather', gatherParams, 12_000);
          await checkFn(out, bot);
        } finally {
          await rt.dispose();
          await conn.disconnect();
        }
      };

      // ground
      await runGatherScene(
        'ground',
        (b) => { for (let y = 64; y <= 68; y += 1) b.set(keyOf(4, y, 0), makeBlock('oak_log', 4, y, 0)); },
        [{ name: 'iron_axe', count: 1 }],
        { blockName: 'oak_log', targetCount: 5, maxDistance: 12, autoUpgradeTools: false, autoCollectDrops: false },
        (out, bot) => {
          assert.equal(out.output.ok, true);
          assert.equal(out.output.gathered, 5);
          for (let y = 64; y <= 68; y += 1) assert.equal(bot.blockAt(makeVec(4, y, 0))?.name, 'air');
        },
      );

      // leave_bottom_1
      await runGatherScene(
        'leave_bottom_1',
        (b) => { for (let y = 64; y <= 70; y += 1) b.set(keyOf(5, y, 0), makeBlock('oak_log', 5, y, 0)); },
        [{ name: 'iron_axe', count: 1 }],
        { blockName: 'oak_log', targetCount: 7, maxDistance: 12, autoUpgradeTools: false, autoCollectDrops: false },
        (out, bot) => {
          assert.equal(out.output.ok, true);
          assert.equal(out.output.gathered, 7);
          const logDigYs = bot._calls.dig.filter((d) => d.name === 'oak_log').map((d) => d.y);
          assert.equal(logDigYs[logDigYs.length - 1], 64, `leave_bottom_1 必须最后再挖树桩 y=64: ${JSON.stringify(logDigYs)}`);
        },
      );

      // scaffold_pillar: 8m spruce (64..71) -> pillarScaffold 1-3 cheap dirt -> canopy felled -> reclaimScaffolds top-down zero leftover
      await runGatherScene(
        'scaffold_pillar',
        (b) => { for (let y = 64; y <= 71; y += 1) b.set(keyOf(5, y, 0), makeBlock('spruce_log', 5, y, 0)); },
        [{ name: 'iron_axe', count: 1 }, { name: 'dirt', count: 16 }],
        { blockName: 'spruce_log', targetCount: 8, maxDistance: 12, autoUpgradeTools: false, autoCollectDrops: false },
        (out, bot) => {
          assert.equal(out.output.ok, true, JSON.stringify(out));
          assert.equal(out.output.gathered, 8);
          for (let y = 64; y <= 71; y += 1) {
            assert.equal(bot.blockAt(makeVec(5, y, 0))?.name, 'air', `云杉树顶 (${5},${y},0) 不得残留浮空原木`);
          }
          const placed = bot._calls.placeBlock;
          assert.ok(placed.length >= 1 && placed.length <= 3, `高云杉应垫 1–3 格廉价土柱: ${placed.length}`);
          const scaffoldDigs = bot._calls.dig.filter((d) => d.name === 'dirt');
          assert.equal(scaffoldDigs.length, placed.length, '所有脚手架土柱必须全部拆收');
          for (let i = 1; i < scaffoldDigs.length; i += 1) {
            assert.ok(scaffoldDigs[i].y <= scaffoldDigs[i - 1].y, `拆柱须严格自顶向下: ${JSON.stringify(scaffoldDigs)}`);
          }
          for (const p of placed) {
            assert.equal(bot.blockAt(makeVec(p.x, p.y, p.z))?.name, 'air', `脚手架坐标 (${p.x},${p.y},${p.z}) 必须零残留`);
          }
        },
      );

      // spiral_2x2: 2x2 spruce (64..70 -> 28 logs)
      await runGatherScene(
        'spiral_2x2',
        (b) => {
          for (let y = 64; y <= 70; y += 1) {
            for (const [tx, tz] of [[5, 0], [6, 0], [5, 1], [6, 1]]) {
              b.set(keyOf(tx, y, tz), makeBlock('spruce_log', tx, y, tz));
            }
          }
        },
        [{ name: 'iron_axe', count: 1 }],
        { blockName: 'spruce_log', targetCount: 28, maxDistance: 12, autoUpgradeTools: false, autoCollectDrops: false },
        (out, bot) => {
          assert.equal(out.output.ok, true, JSON.stringify(out));
          assert.equal(out.output.gathered, 28);
          for (let y = 64; y <= 70; y += 1) {
            for (const [tx, tz] of [[5, 0], [6, 0], [5, 1], [6, 1]]) {
              assert.equal(bot.blockAt(makeVec(tx, y, tz))?.name, 'air');
            }
          }
        },
      );

      // partiallyFelled + lone ground-side chest + unprotected floating log fallback + adjacent cabin protection
      await runGatherScene(
        'partially_felled',
        (b) => { for (let y = 65; y <= 67; y += 1) b.set(keyOf(4, y, 0), makeBlock('oak_log', 4, y, 0)); },
        [{ name: 'iron_axe', count: 1 }],
        { blockName: 'oak_log', targetCount: 3, maxDistance: 12, autoUpgradeTools: false, autoCollectDrops: false },
        (out, bot) => {
          assert.equal(out.output.ok, true);
          assert.equal(out.output.gathered, 3);
          for (let y = 65; y <= 67; y += 1) assert.equal(bot.blockAt(makeVec(4, y, 0))?.name, 'air');
        },
      );

      await runGatherScene(
        'cabin_protected',
        (b) => {
          for (let y = 64; y <= 67; y += 1) b.set(keyOf(4, y, 0), makeBlock('spruce_log', 4, y, 0));
          b.set(keyOf(4, 64, 1), makeBlock('oak_planks', 4, 64, 1));
          b.set(keyOf(5, 64, 1), makeBlock('oak_door', 5, 64, 1));
          b.set(keyOf(4, 65, 1), makeBlock('glass', 4, 65, 1));
          b.set(keyOf(3, 64, 1), makeBlock('white_bed', 3, 64, 1));
        },
        [{ name: 'iron_axe', count: 1 }],
        { blockName: 'spruce_log', targetCount: 1, maxDistance: 12, autoUpgradeTools: false, autoCollectDrops: false },
        (out, bot) => {
          assert.equal(out.output.ok, false);
          assert.equal(bot._calls.dig.length, 0, '紧邻玩家木屋树干与建材必须零误拆');
        },
      );

      await runGatherScene(
        'lone_chest_and_floating_fallback',
        (b) => {
          // 孤立地面侧箱旁自然树 @ (4,64..66,0) + 箱子 @ (4,64,1)
          for (let y = 64; y <= 66; y += 1) b.set(keyOf(4, y, 0), makeBlock('oak_log', 4, y, 0));
          b.set(keyOf(4, 64, 1), makeBlock('chest', 4, 64, 1));
          // 无保护浮空原木（air@64,65, log@66） @ (-4,66,0)
          b.set(keyOf(-4, 66, 0), makeBlock('oak_log', -4, 66, 0));
        },
        [{ name: 'iron_axe', count: 1 }],
        { blockName: 'oak_log', targetCount: 4, maxDistance: 12, autoUpgradeTools: false, autoCollectDrops: false },
        (out, bot) => {
          assert.equal(out.output.ok, true, JSON.stringify(out));
          assert.equal(out.output.gathered, 4);
          assert.equal(bot.blockAt(makeVec(4, 64, 1))?.name, 'chest', '孤立地面侧箱绝不可被误拆');
          assert.equal(bot.blockAt(makeVec(-4, 66, 0))?.name, 'air', '无保护浮空原木应走回退挖掘清理');
        },
      );
    });

    // ---------------------------------------------------------------------
    // 3. A3.3 / T3.3 (Utility reuse & furnace lock)
    // ---------------------------------------------------------------------
    await test('3. A3.3 / T3.3 (Utility reuse & furnace lock): 野外自放回收、熔炉六重硬锁、32–48m 固定基地复用与限定掉落拾取', async () => {
      // 3a. isFurnaceSafeToReclaimSnapshot 单元测试
      assert.equal(isFurnaceSafeToReclaimSnapshot(null).safe, false);
      assert.equal(isFurnaceSafeToReclaimSnapshot({ input: null, fuel: null, output: null, burning: false }).safe, true);
      assert.equal(isFurnaceSafeToReclaimSnapshot({ input: { itemName: 'porkchop', count: 1 }, fuel: null, output: null, burning: false }).reason, 'furnace_input_not_empty');
      assert.equal(isFurnaceSafeToReclaimSnapshot({ input: null, fuel: { itemName: 'coal', count: 1 }, output: null, burning: false }).reason, 'furnace_fuel_not_empty');
      assert.equal(isFurnaceSafeToReclaimSnapshot({ input: null, fuel: null, output: { itemName: 'cooked_porkchop', count: 1 }, burning: false }).reason, 'furnace_output_not_empty');
      assert.equal(isFurnaceSafeToReclaimSnapshot({ input: null, fuel: null, output: null, burning: true }).reason, 'furnace_is_burning');
      assert.equal(isFurnaceSafeToReclaimSnapshot({ input: null, fuel: null, output: null, burning: false, fuelSeconds: 5 }).reason, 'furnace_fuel_burning');

      // 3b. CharacterRuntime reclaimUtility 硬锁 + #collectNearbyDroppedItem 不盗拾无关 cobblestone 掉落
      {
        const blocks = buildFlatWorldMap(-16, 16, -16, 16, 63);
        const furnaces = {
          [keyOf(2, 64, 1)]: { input: { name: 'porkchop', count: 1 }, fuel: null, output: null, fuelRatio: 0, progressRatio: 0 },
          [keyOf(2, 64, 2)]: { input: null, fuel: { name: 'coal', count: 1 }, output: null, fuelRatio: 0, progressRatio: 0 },
          [keyOf(2, 64, 3)]: { input: null, fuel: null, output: { name: 'cooked_porkchop', count: 1 }, fuelRatio: 0, progressRatio: 0 },
          [keyOf(2, 64, -1)]: { input: null, fuel: null, output: null, fuelRatio: 0.5, progressRatio: 0.2 },
          [keyOf(2, 64, -2)]: { input: null, fuel: null, output: null, fuelRatio: 0, progressRatio: 0 },
          [keyOf(-2, 64, 0)]: { input: null, fuel: null, output: null, fuelRatio: 0, progressRatio: 0 },
          [keyOf(-3, 64, 0)]: { input: null, fuel: null, output: null, fuelRatio: 0, progressRatio: 0 },
        };
        blocks.set(keyOf(2, 64, 0), makeBlock('crafting_table', 2, 64, 0));
        blocks.set(keyOf(2, 64, 1), makeBlock('furnace', 2, 64, 1));
        blocks.set(keyOf(2, 64, 2), makeBlock('furnace', 2, 64, 2));
        blocks.set(keyOf(2, 64, 3), makeBlock('furnace', 2, 64, 3));
        blocks.set(keyOf(2, 64, -1), makeBlock('furnace', 2, 64, -1));
        blocks.set(keyOf(2, 64, -2), makeBlock('furnace', 2, 64, -2)); // 正常可回收
        blocks.set(keyOf(-2, 64, 0), makeBlock('furnace', -2, 64, 0)); // isFixedBase
        blocks.set(keyOf(-3, 64, 0), makeBlock('furnace', -3, 64, 0)); // ProtectedZone
        blocks.set(keyOf(-4, 64, 0), makeBlock('furnace', -4, 64, 0)); // 非自放

        // 在 (3.5, 64, 0.5) 放置无关 cobblestone 掉落物（距 (2,64,0) 1.5m < 4.0m）
        const bot = makeWave3Bot({
          username: 'ReclaimLockBot',
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks,
          furnaces,
          items: [{ name: 'furnace', count: 7 }, { name: 'crafting_table', count: 1 }],
          entities: {
            '777': {
              id: 777,
              name: 'item',
              type: 'object',
              itemName: 'cobblestone',
              itemCount: 3,
              position: makeVec(3.5, 64, 0.5),
              getDroppedItem: () => ({ name: 'cobblestone', count: 3 }),
            },
          },
        });
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: 'ReclaimLockBot', offlineMode: true, viewDistance: 24 },
          async () => bot,
        );
        await conn.connect();
        const rt = makeTestRuntime('ent_reclaim_lock', 'ReclaimLockBot', conn, runner, makeStore('reclaim-lock'), {
          autonomyRadiusBlocks: 32,
        });
        const probeCode = `
export const meta = { name: 'reclaim_probe', description: 'probe reclaimUtility', params: { x: { type: 'number', default: 0 }, y: { type: 'number', default: 64 }, z: { type: 'number', default: 0 }, kind: { type: 'string', default: '' } } };
export async function run(api, p) {
  return await api.actions.reclaimUtility({ position: { x: p.x, y: p.y, z: p.z }, ...(p.kind ? { kind: p.kind } : {}) });
}
`;
        assert.equal((await rt.replaceBehavior('reclaim_probe', probeCode)).ok, true);
        // 通过 place 将前 6 个设施登记为自放；(-4,64,0) 保留为非自放
        const selfUtilityCoords = [
          [2, 64, 0, 'crafting_table'],
          [2, 64, 1, 'furnace'],
          [2, 64, 2, 'furnace'],
          [2, 64, 3, 'furnace'],
          [2, 64, -1, 'furnace'],
          [2, 64, -2, 'furnace'],
          [-2, 64, 0, 'furnace'],
          [-3, 64, 0, 'furnace'],
        ];
        // 直接把 blocks 先清空并让 runtime 通过 place 登记（或在测试夹具用 place_utility/place 行为放置）
        for (const [ux, uy, uz] of selfUtilityCoords) {
          blocks.set(keyOf(ux, uy, uz), makeBlock('air', ux, uy, uz));
        }
        const placeProbeCode = `
export const meta = { name: 'place_probe', description: 'place self block', params: { x: { type: 'number', default: 0 }, y: { type: 'number', default: 64 }, z: { type: 'number', default: 0 }, item: { type: 'string', default: 'furnace' } } };
export async function run(api, p) { return await api.actions.place({ position: { x: p.x, y: p.y, z: p.z }, itemName: p.item }); }
`;
        assert.equal((await rt.replaceBehavior('place_probe', placeProbeCode)).ok, true);
        try {
          for (const [ux, uy, uz, uItem] of selfUtilityCoords) {
            const pr = await runBehaviorAndWait(rt, 'place_probe', { x: ux, y: uy, z: uz, item: uItem });
            assert.equal(pr.output.ok, true, `place_probe (${ux},${uy},${uz}) failed: ${JSON.stringify(pr)}`);
          }
          // 登记 (-2,64,0) 为固定基地工坊；登记 (-3,64,0) 为 ProtectedZone
          await rt.recordBaseWorkshop({
            baseName: 'home',
            center: { x: -2, y: 64, z: 0 },
            utilities: [{ kind: 'furnace', position: { x: -2, y: 64, z: 0 } }],
            pinned: true,
          });
          rt.supervisor.registerProtectedZone({
            id: 'zone_furn',
            kind: 'shelter',
            min: { x: -3, y: 64, z: 0 },
            max: { x: -3, y: 64, z: 0 },
          });

          // 1) 无镐拒收 (2, 64, -2)
          const rNoPick = await runBehaviorAndWait(rt, 'reclaim_probe', { x: 2, y: 64, z: -2, kind: 'furnace' });
          assert.equal(rNoPick.output.ok, false);
          assert.equal(rNoPick.output.reason, 'pickaxe_required_for_furnace');
          assert.equal(bot.blockAt(makeVec(2, 64, -2))?.name, 'furnace');

          // 背包给予 stone_pickaxe，继续检验三槽非空、燃烧中、基地、保护区、非自放硬锁
          bot._addItem('stone_pickaxe', 1);
          const rIn = await runBehaviorAndWait(rt, 'reclaim_probe', { x: 2, y: 64, z: 1, kind: 'furnace' });
          assert.equal(rIn.output.reason, 'furnace_input_not_empty');
          const rFuel = await runBehaviorAndWait(rt, 'reclaim_probe', { x: 2, y: 64, z: 2, kind: 'furnace' });
          assert.equal(rFuel.output.reason, 'furnace_fuel_not_empty');
          const rOut = await runBehaviorAndWait(rt, 'reclaim_probe', { x: 2, y: 64, z: 3, kind: 'furnace' });
          assert.equal(rOut.output.reason, 'furnace_output_not_empty');
          const rBurn = await runBehaviorAndWait(rt, 'reclaim_probe', { x: 2, y: 64, z: -1, kind: 'furnace' });
          assert.equal(rBurn.output.reason, 'furnace_is_burning');
          const rBase = await runBehaviorAndWait(rt, 'reclaim_probe', { x: -2, y: 64, z: 0, kind: 'furnace' });
          assert.equal(rBase.output.reason, 'fixed_base_utility_protected');
          const rZone = await runBehaviorAndWait(rt, 'reclaim_probe', { x: -3, y: 64, z: 0, kind: 'furnace' });
          assert.equal(rZone.output.reason, 'fixed_base_utility_protected');
          const rNonSelf = await runBehaviorAndWait(rt, 'reclaim_probe', { x: -4, y: 64, z: 0, kind: 'furnace' });
          assert.equal(rNonSelf.output.reason, 'fixed_base_utility_protected');

          // 2) 空槽非燃烧自放野外熔炉 (2, 64, -2) 持镐回收成功
          const rOkFurn = await runBehaviorAndWait(rt, 'reclaim_probe', { x: 2, y: 64, z: -2, kind: 'furnace' });
          assert.equal(rOkFurn.output.ok, true, JSON.stringify(rOkFurn));
          assert.equal(rOkFurn.output.reclaimed, true);
          assert.equal(bot.blockAt(makeVec(2, 64, -2))?.name, 'air');
          assert.ok(bot._calls.dig.some((d) => d.x === 2 && d.z === -2 && d.held === 'stone_pickaxe'));

          // 3) 自放野外工作台 (2, 64, 0) 回收时，#collectNearbyDroppedItem 绝不误拾旁边无关 cobblestone 掉落
          const movesBefore = bot._calls.moves.length;
          const rOkTbl = await runBehaviorAndWait(rt, 'reclaim_probe', { x: 2, y: 64, z: 0, kind: 'crafting_table' });
          assert.equal(rOkTbl.output.ok, true, JSON.stringify(rOkTbl));
          assert.equal(bot.blockAt(makeVec(2, 64, 0))?.name, 'air');
          assert.ok(bot._entities['777'] !== undefined, '回收工作台时绝不得盗拾旁边无关 cobblestone 掉落物');
          const movesDuringTblReclaim = bot._calls.moves.slice(movesBefore);
          assert.equal(
            movesDuringTblReclaim.some((m) => Math.hypot(m.x - 3.5, m.z - 0.5) <= 1.2),
            false,
            '回收工作台不得向无关 cobblestone 掉落坐标寻路',
          );
        } finally {
          await rt.dispose();
          await conn.disconnect();
        }
      }

      // 3c. 野外 craft_item / ensure_tools 自动回收临时工作台；32–48m 固定基地复用不重复放且不回收
      {
        const blocks = buildFlatWorldMap(-16, 48, -16, 16, 63);
        const bot = makeWave3Bot({
          username: 'WildUtilBot',
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks,
          items: [
            { name: 'oak_planks', count: 8 },
            { name: 'stick', count: 6 },
            { name: 'cobblestone', count: 6 },
          ],
        });
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: 'WildUtilBot', offlineMode: true, viewDistance: 24 },
          async () => bot,
        );
        await conn.connect();
        const rt = makeTestRuntime('ent_wild_util', 'WildUtilBot', conn, runner, makeStore('wild-util'), {
          autonomyRadiusBlocks: 64,
        });
        try {
          const wildCraft = await runBehaviorAndWait(rt, 'craft_item', { itemName: 'stone_pickaxe', count: 1 });
          assert.equal(wildCraft.output.ok, true, JSON.stringify(wildCraft));
          assert.equal(wildCraft.output.reclaimedUtility, true, '野外临时工作台用完必须自动回收');
          for (const pl of bot._calls.placeBlock) {
            assert.equal(bot.blockAt(makeVec(pl.x, pl.y, pl.z))?.name, 'air', '野外工作台回收后地面应为空');
          }

          // ensure_tools 野外自放回收
          bot._addItem('oak_planks', 4);
          bot._addItem('stick', 4);
          bot._addItem('cobblestone', 3);
          const wildEnsure = await runBehaviorAndWait(rt, 'ensure_tools', { maxUpgrades: 1 });
          assert.equal(wildEnsure.output.ok, true, JSON.stringify(wildEnsure));
          assert.equal(wildEnsure.output.reclaimedUtility, true);

          // 在 36m 处登记固定基地工作台 & 熔炉，验证 place_utility(无坐标) / craft_item / ensure_tools 复用且不回收
          blocks.set(keyOf(36, 64, 0), makeBlock('crafting_table', 36, 64, 0));
          blocks.set(keyOf(38, 64, 0), makeBlock('furnace', 38, 64, 0));
          await rt.recordBaseWorkshop({
            baseName: 'primary',
            center: { x: 37, y: 64, z: 0 },
            utilities: [
              { kind: 'crafting_table', position: { x: 36, y: 64, z: 0 } },
              { kind: 'furnace', position: { x: 38, y: 64, z: 0 } },
            ],
            pinned: true,
          });
          bot._state.x = 0.5;
          bot._state.z = 0.5;
          bot._addItem('crafting_table', 1);
          bot._addItem('furnace', 1);
          bot._addItem('cobblestone', 6);
          bot._addItem('stick', 4);

          const placeCallsBefore = bot._calls.placeBlock.length;
          const digCallsBefore = bot._calls.dig.length;

          const pTbl = await runBehaviorAndWait(rt, 'place_utility', { itemName: 'crafting_table' });
          assert.equal(pTbl.output.ok, true, JSON.stringify(pTbl));
          assert.equal(pTbl.output.reused, true);
          assert.equal(pTbl.output.isFixedBase, true);
          assert.deepEqual(pTbl.output.position, { x: 36, y: 64, z: 0 });
          assert.equal(bot._calls.placeBlock.length, placeCallsBefore, '省坐标 place_utility 找到基地工作台时不得重复放置');

          bot._state.x = 0.5;
          bot._state.z = 0.5;
          const pFurn = await runBehaviorAndWait(rt, 'place_utility', { itemName: 'furnace' });
          assert.equal(pFurn.output.ok, true, JSON.stringify(pFurn));
          assert.equal(pFurn.output.reused, true);
          assert.equal(pFurn.output.isFixedBase, true);
          assert.deepEqual(pFurn.output.position, { x: 38, y: 64, z: 0 });
          assert.equal(bot._calls.placeBlock.length, placeCallsBefore);

          bot._state.x = 0.5;
          bot._state.z = 0.5;
          const baseCraft = await runBehaviorAndWait(rt, 'craft_item', { itemName: 'stone_sword', count: 1 });
          assert.equal(baseCraft.output.ok, true, JSON.stringify(baseCraft));
          assert.equal(baseCraft.output.reusedTable, true);
          assert.equal(baseCraft.output.isFixedBase, true);

          bot._state.x = 0.5;
          bot._state.z = 0.5;
          const baseEnsure = await runBehaviorAndWait(rt, 'ensure_tools', { maxUpgrades: 1 });
          assert.equal(baseEnsure.output.ok, true, JSON.stringify(baseEnsure));
          assert.equal(baseEnsure.output.reusedTable, true);
          assert.equal(baseEnsure.output.isFixedBase, true);

          assert.equal(bot._calls.placeBlock.length, placeCallsBefore, '32–48m 固定基地复用全程不得重复放置工作台或熔炉');
          assert.equal(bot._calls.dig.length, digCallsBefore, '固定基地工作台与熔炉绝不可被回收');
          assert.equal(bot.blockAt(makeVec(36, 64, 0))?.name, 'crafting_table');
          assert.equal(bot.blockAt(makeVec(38, 64, 0))?.name, 'furnace');
        } finally {
          await rt.dispose();
          await conn.disconnect();
        }
      }
    });

    // ---------------------------------------------------------------------
    // 4. A3.4 / T3.4 (Bounded sector roam & honest exit)
    // ---------------------------------------------------------------------
    await test('4. A3.4 / T3.4 (Sector roam & honest exit): gather/forage 3–4 跳有界扇区外扩 + noteProgress + missing_fuel/missing_furnace', async () => {
      const blocks = buildFlatWorldMap(-80, 80, -80, 80, 63);
      const runRoamCheck = async (tag, modeOrTask, behaviorName, params, items, food = 10) => {
        const obsEvents = [];
        const bot = makeWave3Bot({
          username: `Roam_${tag}`,
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks,
          food,
          items,
        });
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: `Roam_${tag}`, offlineMode: true, viewDistance: 24 },
          async () => bot,
        );
        await conn.connect();
        const rt = makeTestRuntime(`ent_roam_${tag}`, `Roam_${tag}`, conn, runner, makeStore(`roam-${tag}`), {
          autonomyRadiusBlocks: 80,
          stuckTimeoutMs: 4_000,
          onObservation: (ev) => obsEvents.push(ev),
        });
        try {
          const t0 = Date.now();
          const out = await runBehaviorAndWait(rt, behaviorName, params, 10_000);
          const elapsed = Date.now() - t0;
          assert.ok(elapsed < 10_000, `${tag} 不得发生 25s 卡死: elapsed=${elapsed}ms`);
          assert.equal(obsEvents.some((e) => e.meta?.wakeReason === 'watchdog-task-stall'), false, `${tag} 不得误触发 watchdog-task-stall`);
          return { out, bot };
        } finally {
          await rt.dispose();
          await conn.disconnect();
        }
      };

      const gRes = await runRoamCheck(
        'gather',
        'task',
        'gather',
        { blockName: 'oak_log', targetCount: 1, maxDistance: 16, pollIntervalMs: 50, autoUpgradeTools: false },
        [{ name: 'iron_axe', count: 1 }],
      );
      assert.equal(gRes.out.output.ok, false);
      assert.equal(gRes.out.output.reason, 'resource_not_found_after_roam');
      assert.ok(gRes.bot._calls.moves.length >= 3 && gRes.bot._calls.moves.length <= 5, `gather 应执行 3–4 跳外扩: ${gRes.bot._calls.moves.length}`);

      const fRes = await runRoamCheck(
        'forage_dry',
        'mode',
        'forage',
        { targetCount: 1, maxDistance: 12, pollIntervalMs: 60 },
        [{ name: 'stone_sword', count: 1 }],
      );
      assert.equal(fRes.out.output.ok, false);
      assert.equal(fRes.out.output.reason, 'resource_not_found_after_roam');
      assert.ok(fRes.bot._calls.moves.length >= 3 && fRes.bot._calls.moves.length <= 5, `forage 应执行 3–4 跳外扩: ${fRes.bot._calls.moves.length}`);

      const fNoFuel = await runRoamCheck(
        'forage_nofuel',
        'mode',
        'forage',
        { targetCount: 1, maxDistance: 12, pollIntervalMs: 60 },
        [{ name: 'porkchop', count: 4 }, { name: 'stone_sword', count: 1 }],
      );
      assert.equal(fNoFuel.out.output.ok, false);
      assert.equal(fNoFuel.out.output.reason, 'missing_fuel');

      const fNoFurn = await runRoamCheck(
        'forage_nofurn',
        'mode',
        'forage',
        { targetCount: 1, maxDistance: 12, pollIntervalMs: 60 },
        [{ name: 'porkchop', count: 4 }, { name: 'coal', count: 4 }, { name: 'stone_sword', count: 1 }],
      );
      assert.equal(fNoFurn.out.output.ok, false);
      assert.equal(fNoFurn.out.output.reason, 'missing_furnace');
    });

    // ---------------------------------------------------------------------
    // 5. T3.5 (WorldLedger + worldFingerprint)
    // ---------------------------------------------------------------------
    await test('5. T3.5 (WorldLedger + worldFingerprint): 同服端口切档隔离与无锁无告警诚实箱存快照', async () => {
      const resolveWorldNotesUrl = () => {
        const candidates = [
          new URL('../../wisp/dist/play/world-notes.js', import.meta.url),
          new URL('../../../wisp/dist/play/world-notes.js', import.meta.url),
        ];
        return candidates.find((u) => existsSync(u)) ?? candidates[0];
      };
      const worldNotesUrl = resolveWorldNotesUrl();
      assert.equal(existsSync(worldNotesUrl), true, `必须先构建 @wisp/wisp: 缺少 ${worldNotesUrl.href}`);
      const { WorldNotesStore } = await import(worldNotesUrl.href);
      const wnStore = new WorldNotesStore({ dataDir: join(tempRoot, 'world-notes-data') });
      const bridge = makeWorldNotesBridgeForStore(wnStore, 'ent_ledger_30', 'p-0123456789abcdef', 'mc_127_0_0_1_25565');

      // 5a. 同端口 127.0.0.1:25565 不同 hashedSeed / spawnPoint / landmark 生成不同 fp10
      const fpSeedA = computeWorldFingerprint({ host: '127.0.0.1', port: 25565, hashedSeed: 111222333n, spawnPoint: { x: 0, y: 64, z: 0 } });
      const fpSeedB = computeWorldFingerprint({ host: '127.0.0.1', port: 25565, hashedSeed: 999888777n, spawnPoint: { x: 0, y: 64, z: 0 } });
      const fpSpawnC = computeWorldFingerprint({ host: '127.0.0.1', port: 25565, hashedSeed: 111222333n, spawnPoint: { x: 120, y: 70, z: -40 } });
      assert.notEqual(fpSeedA.fp10, fpSeedB.fp10);
      assert.notEqual(fpSeedA.fp10, fpSpawnC.fp10);
      assert.equal(fpSeedA.source, 'hashedSeed+spawn');

      // 无 hashedSeed 时使用 spawn + landmark 区分同端口不同存档
      const blocksL1 = buildFlatWorldMap(-12, 12, -12, 12, 63);
      const blocksL2 = buildFlatWorldMap(-12, 12, -12, 12, 63);
      blocksL2.set(keyOf(0, 64, 4), makeBlock('spruce_log', 0, 64, 4));
      const lm1 = sampleChunkLandmarks(makeWave3Bot({ blocks: blocksL1 }), { x: 0, y: 64, z: 0 });
      const lm2 = sampleChunkLandmarks(makeWave3Bot({ blocks: blocksL2 }), { x: 0, y: 64, z: 0 });
      assert.notEqual(lm1, lm2);
      const fpLm1 = computeWorldFingerprint({ host: '127.0.0.1', port: 25565, spawnPoint: { x: 0, y: 64, z: 0 }, landmarkHash: lm1 });
      const fpLm2 = computeWorldFingerprint({ host: '127.0.0.1', port: 25565, spawnPoint: { x: 0, y: 64, z: 0 }, landmarkHash: lm2 });
      assert.notEqual(fpLm1.fp10, fpLm2.fp10);
      assert.equal(fpLm1.source, 'spawn+landmark');

      // 5b. Save A vs Save B 在真实 CharacterRuntime + WorldNotesStore 下隔离基地与箱子快照，且少物无告警无锁字段
      const chestKey = keyOf(2, 64, 0);
      const blocksA = buildFlatWorldMap(-12, 12, -12, 12, 63);
      blocksA.set(chestKey, makeBlock('chest', 2, 64, 0));
      blocksA.set(keyOf(-2, 64, 0), makeBlock('crafting_table', -2, 64, 0));
      const chestsA = {
        [chestKey]: [
          { name: 'iron_ingot', count: 12 },
          { name: 'bread', count: 6 },
        ],
      };

      const obsA = [];
      const actsA = [];
      const botA = makeWave3Bot({
        username: 'LedgerBotA',
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: blocksA,
        chests: chestsA,
        spawnPoint: { x: 0, y: 64, z: 0 },
        loginPacket: { worldState: { hashedSeed: [10, 20] } },
      });
      const connA = new McConnection(
        { host: '127.0.0.1', port: 25565, username: 'LedgerBotA', offlineMode: true, viewDistance: 16 },
        makeMineflayerFactory(() => botA),
      );
      await connA.connect();
      const rtA = makeTestRuntime('ent_ledger_a', 'LedgerBotA', connA, runner, makeStore('ledger-a'), {
        worldNotes: bridge,
        onObservation: (e) => obsA.push(e),
        onActionRecord: (a) => actsA.push(a),
      });
      const inspectChestCode = `
export const meta = { name: 'inspect_chest_probe', description: 'open chest via useChest', params: { x: { type: 'number', default: 2 }, y: { type: 'number', default: 64 }, z: { type: 'number', default: 0 } } };
export async function run(api, p) { return await api.actions.useChest({ action: 'inspect', position: { x: p.x, y: p.y, z: p.z } }); }
`;
      assert.equal((await rtA.replaceBehavior('inspect_chest_probe', inspectChestCode)).ok, true);
      let fpA = '';
      try {
        fpA = rtA.getWorldFingerprint().fp10;
        assert.equal(extractHashedSeedFromPacket({ worldState: { hashedSeed: [10, 20] } }), readWorldIdentitySeedFromBot(botA).hashedSeed);

        await rtA.recordBaseWorkshop({
          baseName: 'primary',
          center: { x: -2, y: 64, z: 0 },
          utilities: [{ kind: 'crafting_table', position: { x: -2, y: 64, z: 0 } }],
          pinned: true,
        });

        const open1 = await runBehaviorAndWait(rtA, 'inspect_chest_probe', { x: 2, y: 64, z: 0 });
        assert.equal(open1.output.ok, true);
        await waitFor(async () => (await rtA.getWorldLedger().getContainerSnapshot({ x: 2, y: 64, z: 0 })) !== null, 3000);
        const snap1 = await rtA.getWorldLedger().getContainerSnapshot({ x: 2, y: 64, z: 0 });
        assert.equal(snap1.key, `containers/${fpA}/2_64_0`);
        assert.deepEqual(snap1.items, [
          { itemName: 'iron_ingot', count: 12 },
          { itemName: 'bread', count: 6 },
        ]);

        // 模拟玩家取走大半物品：再开箱只更新诚实快照，绝对不设锁、不发少物警报
        botA._chests.set(chestKey, [{ name: 'iron_ingot', count: 3 }]);
        const obsCountBefore = obsA.length;
        const actCountBefore = actsA.length;
        const open2 = await runBehaviorAndWait(rtA, 'inspect_chest_probe', { x: 2, y: 64, z: 0 });
        assert.equal(open2.output.ok, true);
        await waitFor(
          async () => (await rtA.getWorldLedger().getContainerSnapshot({ x: 2, y: 64, z: 0 }))?.items?.[0]?.count === 3,
          3000,
        );
        const snap2 = await rtA.getWorldLedger().getContainerSnapshot({ x: 2, y: 64, z: 0 });
        assert.deepEqual(snap2.items, [{ itemName: 'iron_ingot', count: 3 }]);

        const rawNote = await bridge.get(`containers/${fpA}/2_64_0`);
        assert.ok(rawNote !== null);
        const parsedNote = JSON.parse(rawNote.value);
        for (const forbiddenLockKey of ['owner', 'locked', 'isLocked', 'isPrivate', 'private', 'public', 'acl', 'permissions']) {
          assert.equal(Object.hasOwn(parsedNote, forbiddenLockKey), false, `箱存快照不得含锁字段 ${forbiddenLockKey}`);
          assert.equal(Object.hasOwn(snap2, forbiddenLockKey), false);
        }
        const postDropObs = obsA.slice(obsCountBefore).filter(
          (o) => String(o.content || '').includes('少') || String(o.content || '').includes('偷') || o.meta?.category === 'container-missing',
        );
        assert.equal(postDropObs.length, 0, '物品减少后绝不得触发任何少物告警观察');
        const postDropActs = actsA.slice(actCountBefore).filter(
          (a) => String(a.summary || '').includes('少') || String(a.collapseKey || '').includes('missing'),
        );
        assert.equal(postDropActs.length, 0, '物品减少后绝不得发出少物 ActionRecord');
      } finally {
        await rtA.dispose();
        await connA.disconnect();
      }

      // 同 host:port 切到 Save B（不同 hashedSeed + spawnPoint）必须完全隔离 Save A 记忆
      const botB = makeWave3Bot({
        username: 'LedgerBotB',
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: buildFlatWorldMap(-12, 12, -12, 12, 63),
        spawnPoint: { x: 300, y: 72, z: -200 },
        loginPacket: { worldState: { hashedSeed: 555666777n } },
      });
      const connB = new McConnection(
        { host: '127.0.0.1', port: 25565, username: 'LedgerBotB', offlineMode: true, viewDistance: 16 },
        async () => botB,
      );
      await connB.connect();
      const rtB = makeTestRuntime('ent_ledger_b', 'LedgerBotB', connB, runner, makeStore('ledger-b'), {
        worldNotes: bridge,
      });
      try {
        const fpB = rtB.getWorldFingerprint().fp10;
        assert.notEqual(fpB, fpA);
        const ledgerB = rtB.getWorldLedger();
        assert.equal((await ledgerB.listBaseWorkshops()).length, 0, '切档后不得读到旧档基地');
        assert.equal((await ledgerB.listContainerSnapshots()).length, 0, '切档后不得读到旧档箱存');
        assert.equal(await ledgerB.findNearestBaseUtility({ x: 0, y: 64, z: 0 }, 'crafting_table', 48), null);
      } finally {
        await rtB.dispose();
        await connB.disconnect();
      }
    });

    // ---------------------------------------------------------------------
    // 6. T3.6 (Social yield)
    // ---------------------------------------------------------------------
    await test('6. T3.6 (Social yield): activePlayerMiningBlocks 避让与 deathDropExclusionZones 气泡外安全拾取', async () => {
      // 6a. gather + mine_visible_block 避让 activePlayerMiningBlocks（blockBreakProgressObserved + entitySwingArm 视线）
      {
        const blocks = buildFlatWorldMap(-16, 16, -16, 16, 63);
        blocks.set(keyOf(3, 64, 0), makeBlock('oak_log', 3, 64, 0));
        const steve = {
          id: 201,
          name: 'Steve',
          username: 'Steve',
          displayName: 'Steve',
          type: 'player',
          kind: 'player',
          position: makeVec(1.5, 64, 0.5),
          yaw: -Math.PI / 2,
          headYaw: -Math.PI / 2,
          pitch: Math.atan2(64.5 - 65.62, 1.5),
        };
        const bot = makeWave3Bot({
          username: 'SocialMineBot',
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks,
          entities: { '201': steve },
          players: { Steve: { username: 'Steve', entity: steve } },
          items: [{ name: 'iron_axe', count: 1 }],
        });
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: 'SocialMineBot', offlineMode: true, viewDistance: 24 },
          async () => bot,
        );
        await conn.connect();
        const rt = makeTestRuntime('ent_social_mine', 'SocialMineBot', conn, runner, makeStore('social-mine'), {
          autonomyRadiusBlocks: 24,
        });
        try {
          // 经由 entitySwingArm 视线 Raycast 记录 Steve 正挖 (3, 64, 0)
          bot.emit('entitySwingArm', steve);
          const mvYield = await runBehaviorAndWait(rt, 'mine_visible_block', {
            blockName: 'oak_log',
            count: 1,
            maxDistance: 12,
          });
          assert.equal(mvYield.output.ok, false);
          assert.equal(mvYield.output.reason, 'player_mining_yield');
          assert.equal(bot._calls.dig.length, 0);

          // 经由 blockBreakProgressObserved 刷新并测试 gather 全回避退让
          bot.emit('blockBreakProgressObserved', { position: { x: 3, y: 64, z: 0 } }, 4, steve);
          const gaYield = await runBehaviorAndWait(rt, 'gather', {
            blockName: 'oak_log',
            targetCount: 1,
            maxDistance: 12,
            autoUpgradeTools: false,
            autoCollectDrops: false,
          });
          assert.equal(gaYield.output.ok, false);
          assert.equal(gaYield.output.reason, 'player_mining_yield');
          assert.equal(bot._calls.dig.length, 0);

          // 新增未在挖掘的 (-3, 64, 0) -> 跳过玩家正挖的 (3, 64, 0) 并正常挖下 (-3, 64, 0)
          blocks.set(keyOf(-3, 64, 0), makeBlock('oak_log', -3, 64, 0));
          bot.emit('blockBreakProgressObserved', { position: { x: 3, y: 64, z: 0 } }, 5, steve);
          const mvOther = await runBehaviorAndWait(rt, 'mine_visible_block', {
            blockName: 'oak_log',
            count: 1,
            maxDistance: 12,
          });
          assert.equal(mvOther.output.ok, true);
          assert.equal(bot.blockAt(makeVec(3, 64, 0))?.name, 'oak_log');
          assert.equal(bot.blockAt(makeVec(-3, 64, 0))?.name, 'air');
        } finally {
          await rt.dispose();
          await conn.disconnect();
        }
      }

      // 6b. deathDropExclusionZones 在 accompany / forage / gather 中均避让倒地圈掉落，且正常拾取气泡外安全掉落
      // 倒地玩家 @ (8.5, 64, 0.5) (r=6), 气泡内掉落 @ (4.5, 64, 0.5) (d=4<=6), 气泡外安全掉落 @ (-4.5, 64, 0.5) (d=13>6)
      const setupDeathZoneWorld = (extraBlocksFn) => {
        const blocks = buildFlatWorldMap(-16, 16, -16, 16, 63);
        if (extraBlocksFn) extraBlocksFn(blocks);
        const owner = {
          id: 201,
          name: 'Steve',
          username: 'Steve',
          displayName: 'Steve',
          type: 'player',
          kind: 'player',
          position: makeVec(0.5, 64, 2.5),
          yaw: 0,
          headYaw: 0,
          pitch: 0,
        };
        const downedAlly = {
          id: 202,
          name: 'Alex',
          username: 'Alex',
          displayName: 'Alex',
          type: 'player',
          kind: 'player',
          position: makeVec(8.5, 64, 0.5),
        };
        return { blocks, owner, downedAlly };
      };

      // accompany: 气泡内跳过 diamond，气泡外拾取 apple
      {
        const { blocks, owner, downedAlly } = setupDeathZoneWorld();
        const bot = makeWave3Bot({
          username: 'DeathAccBot',
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks,
          entities: {
            '201': owner,
            '202': downedAlly,
            '601': {
              id: 601,
              name: 'item',
              type: 'object',
              itemName: 'diamond',
              itemCount: 1,
              position: makeVec(4.5, 64, 0.5),
              getDroppedItem: () => ({ name: 'diamond', count: 1 }),
            },
            '602': {
              id: 602,
              name: 'item',
              type: 'object',
              itemName: 'apple',
              itemCount: 1,
              position: makeVec(-4.5, 64, 0.5),
              getDroppedItem: () => ({ name: 'apple', count: 1 }),
            },
          },
          players: {
            Steve: { username: 'Steve', entity: owner },
            Alex: { username: 'Alex', entity: downedAlly },
          },
        });
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: 'DeathAccBot', offlineMode: true, viewDistance: 24 },
          async () => bot,
        );
        await conn.connect();
        const rt = makeTestRuntime('ent_death_acc', 'DeathAccBot', conn, runner, makeStore('death-acc'), {
          autonomyRadiusBlocks: 24,
        });
        try {
          bot.emit('entityDead', downedAlly);
          const m = await rt.runBehavior('accompany', {
            targetName: 'Steve',
            leashRadius: 10,
            pollIntervalMs: 150,
            pickUpNearbyDrops: true,
          });
          assert.equal(m.ok, true);
          const pickedSafe = await waitFor(() => bot._entities['602'] === undefined, 4500);
          assert.equal(pickedSafe, true, 'accompany 应拾取倒地排除圈外的安全掉落 apple');
          assert.ok(bot._entities['601'] !== undefined, 'accompany 绝不得拾取倒地排除圈内的 diamond');
          assert.equal(
            bot._calls.moves.some((mv) => Math.hypot(mv.x - 4.5, mv.z - 0.5) <= 1.5),
            false,
          );
        } finally {
          await rt.dispose();
          await conn.disconnect();
        }
      }

      // forage: 跳过气泡内 cooked_beef，拾取气泡外 apple
      {
        const { blocks, downedAlly } = setupDeathZoneWorld();
        const bot = makeWave3Bot({
          username: 'DeathForageBot',
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks,
          food: 10,
          entities: {
            '202': downedAlly,
            '603': {
              id: 603,
              name: 'item',
              type: 'object',
              itemName: 'cooked_beef',
              itemCount: 2,
              position: makeVec(4.5, 64, 0.5),
              getDroppedItem: () => ({ name: 'cooked_beef', count: 2 }),
            },
            '604': {
              id: 604,
              name: 'item',
              type: 'object',
              itemName: 'apple',
              itemCount: 1,
              position: makeVec(-4.5, 64, 0.5),
              getDroppedItem: () => ({ name: 'apple', count: 1 }),
            },
          },
          players: { Alex: { username: 'Alex', entity: downedAlly } },
        });
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: 'DeathForageBot', offlineMode: true, viewDistance: 24 },
          async () => bot,
        );
        await conn.connect();
        const rt = makeTestRuntime('ent_death_forage', 'DeathForageBot', conn, runner, makeStore('death-forage'), {
          autonomyRadiusBlocks: 24,
        });
        try {
          bot.emit('entityDead', downedAlly);
          const m = await rt.runBehavior('forage', { targetCount: 1, maxDistance: 12, allowHunting: false, pollIntervalMs: 80 });
          assert.equal(m.ok, true);
          const pickedSafe = await waitFor(() => bot._entities['604'] === undefined, 4500);
          assert.equal(pickedSafe, true, 'forage 应拾取安全区 apple');
          assert.ok(bot._entities['603'] !== undefined, 'forage 绝不得拾取倒地排除圈内的 cooked_beef');
        } finally {
          await rt.dispose();
          await conn.disconnect();
        }
      }

      // gather: 砍树后 collectDrops 跳过气泡内 diamond，拾取气泡外 oak_log 掉落
      {
        const { blocks, downedAlly } = setupDeathZoneWorld((b) => {
          b.set(keyOf(1, 64, 0), makeBlock('oak_log', 1, 64, 0));
          b.set(keyOf(1, 65, 0), makeBlock('oak_log', 1, 65, 0));
        });
        const bot = makeWave3Bot({
          username: 'DeathGatherBot',
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks,
          items: [{ name: 'iron_axe', count: 1 }],
          entities: {
            '202': downedAlly,
            '605': {
              id: 605,
              name: 'item',
              type: 'object',
              itemName: 'diamond',
              itemCount: 1,
              position: makeVec(4.5, 64, 0.5),
              getDroppedItem: () => ({ name: 'diamond', count: 1 }),
            },
            '606': {
              id: 606,
              name: 'item',
              type: 'object',
              itemName: 'oak_log',
              itemCount: 1,
              position: makeVec(-4.5, 64, 0.5),
              getDroppedItem: () => ({ name: 'oak_log', count: 1 }),
            },
          },
          players: { Alex: { username: 'Alex', entity: downedAlly } },
        });
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: 'DeathGatherBot', offlineMode: true, viewDistance: 24 },
          async () => bot,
        );
        await conn.connect();
        const rt = makeTestRuntime('ent_death_gather', 'DeathGatherBot', conn, runner, makeStore('death-gather'), {
          autonomyRadiusBlocks: 24,
        });
        try {
          bot.emit('entityDead', downedAlly);
          const gOut = await runBehaviorAndWait(rt, 'gather', {
            blockName: 'oak_log',
            targetCount: 2,
            maxDistance: 12,
            autoUpgradeTools: false,
            autoCollectDrops: true,
          });
          assert.equal(gOut.output.ok, true);
          assert.equal(bot._entities['606'], undefined, 'gather 应拾取排除圈外安全掉落 oak_log');
          assert.ok(bot._entities['605'] !== undefined, 'gather 绝不得拾取倒地排除圈内 diamond');
        } finally {
          await rt.dispose();
          await conn.disconnect();
        }
      }
    });

    // ---------------------------------------------------------------------
    // 7. T3.7 (L4 Arena Seam)
    // ---------------------------------------------------------------------
    await test('7. T3.7 (L4 Arena Seam): registerWave3ArenaScenario / runWave3ArenaScenario 端到端演武场联调', async () => {
      const worldNotesUrl =
        [
          new URL('../../wisp/dist/play/world-notes.js', import.meta.url),
          new URL('../../../wisp/dist/play/world-notes.js', import.meta.url),
        ].find((u) => existsSync(u)) ?? new URL('../../wisp/dist/play/world-notes.js', import.meta.url);
      const { WorldNotesStore } = await import(worldNotesUrl.href);
      const wnStore = new WorldNotesStore({ dataDir: join(tempRoot, 'l4-world-notes') });
      const worldNotes = makeWorldNotesBridgeForStore(wnStore, 'ent_l4_arena', 'p-abcdef0123456789', 'mc_l4');

      const scenarios = getWave3ArenaScenarios();
      assert.ok(
        scenarios.some((s) => s.id === 'wave3_l4_multi_pillar_cabin_workshop_social'),
        '必须导出并注册 L4 演武场场景钩子',
      );
      const l4Res = await runWave3ArenaScenario('wave3_l4_multi_pillar_cabin_workshop_social', {
        runner,
        store: makeStore('l4-arena'),
        worldNotes,
      });
      assert.equal(l4Res.ok, true);
    });

    // ---------------------------------------------------------------------
    // 8. R1 Blind Review Security, Concurrency & Contract Regressions
    // ---------------------------------------------------------------------
    await test('8. R1 Blind Review 专项回归：host/port+dimension+bed-spawn 隔离、dig/reclaimScaffolds/pillarScaffold 硬锁、recordBaseWorkshop 边界、socialContext nowMs 与 collect_drops 排除圈', async () => {
      // 8a. WorldLedger 维度隔离 + queryWorldNotes 瞬态异常保留缓存 + bed-sleep spawnPoint 不改 fp10 + McGameAdapter host/port 透传
      {
        const worldNotesUrl =
          [
            new URL('../../wisp/dist/play/world-notes.js', import.meta.url),
            new URL('../../../wisp/dist/play/world-notes.js', import.meta.url),
          ].find((u) => existsSync(u)) ?? new URL('../../wisp/dist/play/world-notes.js', import.meta.url);
        const { WorldNotesStore } = await import(worldNotesUrl.href);
        const wnStore = new WorldNotesStore({ dataDir: join(tempRoot, 'r1-wn-store') });

        // 维度隔离：overworld vs the_nether 不互锁且不跨维度误复用
        let throwQuery = false;
        const rawBridge = makeWorldNotesBridgeForStore(wnStore, 'ent_dim', 'p-0000000000000001', 'world_dim');
        const flakeyBridge = {
          ...rawBridge,
          query: async (filter) => {
            if (throwQuery) throw new Error('transient_io_failure');
            return await rawBridge.query(filter);
          },
        };
        const ledger = new WorldLedger({
          bridge: flakeyBridge,
          fingerprint: computeWorldFingerprint({ hashedSeed: 123456n, spawnPoint: { x: 0, y: 64, z: 0 } }),
          dimension: 'overworld',
          now: () => 1_700_000_000_000,
        });
        const overworldRec = await ledger.recordBaseWorkshop({
          baseName: 'primary',
          center: { x: 8, y: 64, z: 0 },
          utilities: [
            { kind: 'crafting_table', position: { x: 8, y: 64, z: 0 } },
            { kind: 'furnace', position: { x: 9, y: 64, z: 0 } },
          ],
          pinned: true,
        });
        // 追加 unnamed utility 合并进 nearby workshop，不丢原 table/furnace
        await ledger.recordBaseWorkshop({
          center: { x: 10, y: 64, z: 0 },
          utilities: [{ kind: 'chest', position: { x: 10, y: 64, z: 0 } }],
        });
        assert.equal(ledger.isFixedBaseUtility({ x: 8, y: 64, z: 0 }, 'crafting_table'), true);
        assert.equal(ledger.isFixedBaseUtility({ x: 10, y: 64, z: 0 }, 'chest'), true);
        // 抽象 <-> 具体变体对称保护 + door 家族对齐，兄弟具体变体互斥
        assert.equal(ledger.isFixedBaseUtility({ x: 9, y: 64, z: 0 }, 'blast_furnace'), true, '抽象 furnace 记录必须对称保护 blast_furnace');
        assert.equal(ledger.isFixedBaseUtility({ x: 10, y: 64, z: 0 }, 'barrel'), true, '抽象 chest 记录必须对称保护 barrel');
        assert.equal(utilityMatchesKind('oak_door', 'door'), true);
        assert.equal(utilityMatchesKind('door', 'oak_door'), true);
        assert.equal(utilityMatchesKind('trap_door', 'door'), false);
        assert.equal(utilityMatchesKind('fence_gate', 'door'), true);
        assert.equal(utilityMatchesKind('oak_fence_gate', 'fence_gate'), true);
        assert.equal(utilityMatchesKind('fence_gate', 'oak_fence_gate'), true);
        assert.equal(utilityMatchesKind('blast_furnace', 'smoker'), false);

        ledger.setDimension('the_nether');
        assert.equal(ledger.isFixedBaseUtility({ x: 8, y: 64, z: 0 }, 'crafting_table'), false, 'Overworld 基地不得误锁 Nether 同坐标');
        assert.equal(await ledger.findNearestBaseUtility({ x: 0, y: 64, z: 0 }, 'crafting_table', 48), null);
        // 跨维度同 fp10 下无名/primary 登记绝不碰撞覆盖 Overworld primary 键
        const netherRec = await ledger.recordBaseWorkshop({
          center: { x: 20, y: 64, z: 20 },
          utilities: [{ kind: 'crafting_table', position: { x: 20, y: 64, z: 20 } }],
        });
        assert.notEqual(netherRec.key, overworldRec.key, 'Nether primary 绝不可碰撞覆盖 Overworld primary 存储键');
        const foundNether = await ledger.findNearestBaseUtility({ x: 20, y: 64, z: 20 }, 'crafting_table', 48);
        assert.deepEqual(foundNether?.position, { x: 20, y: 64, z: 20 });

        ledger.setDimension('overworld');
        assert.equal(ledger.isFixedBaseUtility({ x: 8, y: 64, z: 0 }, 'crafting_table'), true);
        const overworldList = await ledger.listBaseWorkshops();
        assert.equal(overworldList.some((w) => w.key === overworldRec.key && w.center.x === 8), true, 'Nether 登记后 Overworld primary 中心与设施必须完好保留');

        // 并发切指纹期间 recordBaseWorkshop 必须中止并报错，绝不跨世界污染
        {
          let switched = false;
          const raceLedger = new WorldLedger({
            bridge: {
              ...rawBridge,
              query: async (filter) => {
                if (!switched) {
                  switched = true;
                  raceLedger.setFingerprint(computeWorldFingerprint({ hashedSeed: 999888n, spawnPoint: { x: 50, y: 64, z: 50 } }));
                }
                return await rawBridge.query(filter);
              },
            },
            fingerprint: computeWorldFingerprint({ hashedSeed: 111222n, spawnPoint: { x: 0, y: 64, z: 0 } }),
            dimension: 'overworld',
          });
          await assert.rejects(
            () => raceLedger.recordBaseWorkshop({
              center: { x: 4, y: 64, z: 4 },
              utilities: [{ kind: 'crafting_table', position: { x: 4, y: 64, z: 4 } }],
            }),
            /world_fingerprint_changed/,
          );
          assert.equal((await raceLedger.listBaseWorkshops()).length, 0, '切指纹竞态绝不可向新世界写入旧基地');
        }

        // listBaseWorkshops 并发先发 query、期间 recordBaseWorkshop upsert 落盘后旧 query 返回：绝不可擦除刚写入工坊
        {
          let releaseOldQuery = null;
          const oldQueryHold = new Promise((res) => { releaseOldQuery = res; });
          const concStore = new WorldNotesStore({ dataDir: join(tempRoot, 'r3-conc-store') });
          const concRaw = makeWorldNotesBridgeForStore(concStore, 'ent_conc', 'p-0000000000000003', 'w_conc');
          let intercepted = false;
          const concLedger = new WorldLedger({
            bridge: {
              ...concRaw,
              query: async (filter) => {
                const rows = await concRaw.query(filter);
                if (!intercepted) {
                  intercepted = true;
                  await oldQueryHold;
                }
                return rows;
              },
            },
            fingerprint: computeWorldFingerprint({ hashedSeed: 444555n, spawnPoint: { x: 0, y: 64, z: 0 } }),
            dimension: 'overworld',
          });
          const pendingList = concLedger.listBaseWorkshops();
          const wroteRec = await concLedger.recordBaseWorkshop({
            baseName: 'primary',
            center: { x: 12, y: 64, z: 12 },
            utilities: [{ kind: 'crafting_table', position: { x: 12, y: 64, z: 12 } }],
            pinned: true,
          });
          releaseOldQuery?.();
          await pendingList;
          assert.equal(
            concLedger.isFixedBaseUtility({ x: 12, y: 64, z: 12 }, 'crafting_table'),
            true,
            `并发旧 query 返回绝不得擦除新提交的固定基地 ${wroteRec.key}`,
          );
          const concListed = await concLedger.listBaseWorkshops();
          assert.equal(concListed.some((w) => w.key === wroteRec.key), true);
        }

        // 瞬态 query 错误不得清空已缓存的 #bases
        throwQuery = true;
        await assert.rejects(() => ledger.listBaseWorkshops(), /transient_io_failure/);
        assert.equal(ledger.isFixedBaseUtility({ x: 8, y: 64, z: 0 }, 'crafting_table'), true, '瞬态查询错误绝不得清空固定基地缓存');
        throwQuery = false;

        // 睡床改变 bot.spawnPoint 后 fp10 必须保持初始世界出生点不变
        const bedBot = makeWave3Bot({
          username: 'BedSpawnBot',
          blocks: buildFlatWorldMap(-12, 12, -12, 12, 63),
          spawnPoint: { x: 0, y: 64, z: 0 },
          loginPacket: { worldState: { hashedSeed: [77, 88] } },
        });
        const bedConn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: 'BedSpawnBot', offlineMode: true, viewDistance: 16 },
          async () => bedBot,
        );
        await bedConn.connect();
        // 真实建连时 login/respawn 协议包于 connect 挂监听之后异步到达
        bedBot._client.emit('login', { worldState: { hashedSeed: [77, 88] } });
        const bedRt = makeTestRuntime('ent_bed_fp', 'BedSpawnBot', bedConn, runner, makeStore('bed-fp'), {
          worldNotes: rawBridge,
        });
        try {
          const fpInitialInfo = bedRt.getWorldFingerprint();
          assert.equal(fpInitialInfo.source, 'hashedSeed+spawn');
          const fpInitial = fpInitialInfo.fp10;
          bedBot.spawnPoint = { x: 420, y: 68, z: -310 };
          bedBot.emit('game');
          assert.equal(bedRt.getWorldFingerprint().fp10, fpInitial, '睡床改变 respawn spawnPoint 后绝不可漂移 fp10');

          // 睡床后经代理 respawn 切 hashedSeed：在 spawn_position 到达前（即便 spawn 先到达），绝不得把旧世界床坐标锁进新世界 fp10
          bedBot._client.emit('respawn', { worldState: { hashedSeed: [99, 100] } });
          bedBot.emit('spawn');
          const fpDuringDefer = bedRt.getWorldFingerprint().fp10;
          const wrongHybridFp = computeWorldFingerprint({
            hashedSeed: [99, 100],
            spawnPoint: { x: 420, y: 68, z: -310 },
          }).fp10;
          assert.notEqual(fpDuringDefer, wrongHybridFp, '代理切换窗口内绝不可将旧世界床坐标锁为新世界出生点');

          bedBot.spawnPoint = { x: 800, y: 70, z: 800 };
          bedBot._client.emit('spawn_position', { location: { x: 800, y: 70, z: 800 } });
          bedBot.emit('spawn');
          const expectedWorldBFp = computeWorldFingerprint({
            hashedSeed: [99, 100],
            spawnPoint: { x: 800, y: 70, z: 800 },
          }).fp10;
          assert.equal(bedRt.getWorldFingerprint().fp10, expectedWorldBFp, '收到新世界 spawn_position 后应准确锁存新世界初始出生点');

          // 非 _client 协议包直改 bot.hashedSeed + bot.spawnPoint 时，绝不得用新 spawnPoint 自比卡死 #deferInitialSpawnLatch
          bedBot.hashedSeed = 777888n;
          bedBot.spawnPoint = { x: 950, y: 72, z: -950 };
          bedBot.emit('game');
          const expectedDirectFp = computeWorldFingerprint({
            hashedSeed: 777888n,
            spawnPoint: { x: 950, y: 72, z: -950 },
          }).fp10;
          assert.equal(bedRt.getWorldFingerprint().fp10, expectedDirectFp, '直改 bot.hashedSeed + spawnPoint 时必须立即锁存新坐标');
        } finally {
          await bedRt.dispose();
          await bedConn.disconnect();
        }

        // McGameAdapter 透传 host & port 隔离无种子+未加载地标服务器
        const mountPortFp = async (portNum) => {
          const rootCtx = new Context();
          let registeredAdapter = null;
          const emptyBlocks = new Map(); // 无区块加载，触发 host+spawn 兜底
          const queriedPrefixes = [];
          const entId = `ent_ad_${portNum}`;
          const child = rootCtx.isolate('tools').isolate('prompts');
          child.plugin((sctx) => {
            sctx.provide('tools', { register: () => () => {}, restrict: () => () => {}, guard: () => () => {}, listVisible: async () => [], executeBatch: async () => [] });
            sctx.provide('prompts', { section: () => () => {}, context: () => () => {} });
          });
          const s = {
            entityId: entId,
            ctx: child,
            loops: { main: { loopId: `${entId}:main`, ctx: child, enqueueTrigger: async () => ({ status: 'silent' }) } },
            config: { displayName: `AdBot${portNum}` },
            memory: { ownerBadge: 'b', async append() {}, async snapshot() { return ''; } },
            isPaused: () => false,
            pause: () => {},
            resume: () => {},
            enqueueTrigger: async () => ({ status: 'silent' }),
            dispose: async () => {},
          };
          rootCtx.provide('kernel', {
            bootId: `boot-ad-${portNum}`,
            dataDir: join(tempRoot, `adapter-${portNum}`),
            clock: { wallNow: () => Date.now(), monotonicNow: () => Date.now() },
            gate: { phase: 'running', running: true, faultReason: null, onPhaseChange: () => () => {}, assertAdmitting: () => {} },
          });
          rootCtx.provide('entities', { list: () => [s], get: (id) => (id === entId ? s : undefined), onAttach: () => () => {}, async enqueueTrigger() {} });
          rootCtx.provide('tools', { register: () => () => {}, restrict: () => () => {}, guard: () => () => {}, async listVisible() { return []; }, get: () => undefined, async executeBatch() { return []; } });
          rootCtx.provide('prompts', { section: () => () => {}, context: () => () => {} });
          rootCtx.provide('play', {
            registerGame: (a) => { registeredAdapter = a; return () => {}; },
            isUserAccount: () => false,
            async situationOf() { return { offersRevision: 'r1', current: null, offers: [], saves: [], userPresenceNote: null, inclination: null }; },
            async recordSighting() {},
            reportState: () => true,
            clearState() {},
            recordAction() {},
            async getWorldNote({ entityId, key }) { return await wnStore.get(entityId, 'p-0000000000000002', `mc_${portNum}`, key); },
            async upsertWorldNote({ entityId, key, value, pinned, tags }) { return await wnStore.upsert(entityId, 'p-0000000000000002', `mc_${portNum}`, key, value, { pinned, tags }); },
            async queryWorldNotes({ entityId, filter }) {
              if (typeof filter?.prefix === 'string') queriedPrefixes.push(filter.prefix);
              return await wnStore.query(entityId, 'p-0000000000000002', `mc_${portNum}`, filter);
            },
            async removeWorldNote({ entityId, key }) { return await wnStore.remove(entityId, 'p-0000000000000002', `mc_${portNum}`, key); },
          });
          const fiber = rootCtx.plugin(mcPlugin, {
            dataDir: join(tempRoot, `adapter-${portNum}`),
            cerebellumBackend: null,
            perceptionIntervalMs: 0,
            reflexIntervalMs: 0,
            botFactory: async (cfg) => makeWave3Bot({ username: cfg.username, blocks: emptyBlocks, spawnPoint: null }),
          });
          try {
            await waitFor(() => registeredAdapter !== null, 2000);
            assert.ok(registeredAdapter !== null, 'mcPlugin 必须注册 adapter');
            const joined = await registeredAdapter.join(s, { address: { host: '127.0.0.1', port: portNum }, identity: { username: `AdBot${portNum}` } });
            assert.equal(joined.ok, true, JSON.stringify(joined));
            await waitFor(() => queriedPrefixes.some((p) => p.startsWith('bases/')), 2000);
            const basePrefix = queriedPrefixes.find((p) => p.startsWith('bases/'));
            await registeredAdapter.leave(s, 'done');
            return basePrefix;
          } finally {
            await registeredAdapter?.disposeAll?.();
            await fiber.dispose();
          }
        };
        const adPrefixA = await mountPortFp(25565);
        const adPrefixB = await mountPortFp(25566);
        assert.ok(adPrefixA && adPrefixB, `McGameAdapter.join 必须触发各自世界指纹预加载: A=${adPrefixA}, B=${adPrefixB}`);
        assert.notEqual(adPrefixA, adPrefixB, 'McGameAdapter 必须向 CharacterRuntime 透传不同 host/port 以隔离 host+spawn 指纹');
      }

      // 8b. dig / reclaimScaffolds 固定基地与熔炉锁 + 工具装备 + pillarScaffold 守卫 + recordBaseWorkshop 边界 + sense.worldLedger 只读
      {
        const blocks = buildFlatWorldMap(-16, 16, -16, 16, 63);
        const furnaces = {
          [keyOf(2, 64, 1)]: { input: { name: 'porkchop', count: 1 }, fuel: null, output: null, fuelRatio: 0, progressRatio: 0 },
          [keyOf(2, 64, 2)]: { input: null, fuel: null, output: null, fuelRatio: 0, progressRatio: 0 },
        };
        const bot = makeWave3Bot({
          username: 'SecLockBot',
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks,
          furnaces,
          items: [
            { name: 'crafting_table', count: 1 },
            { name: 'furnace', count: 3 },
            { name: 'blast_furnace', count: 1 },
            { name: 'oak_door', count: 1 },
            { name: 'cobblestone', count: 2 },
            { name: 'dirt', count: 2 },
            { name: 'stone_pickaxe', count: 1 },
            { slot: 20, name: 'iron_pickaxe', count: 1, maxDurability: 250, durabilityUsed: 249 },
            { name: 'iron_axe', count: 1 },
          ],
        });
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: 'SecLockBot', offlineMode: true, viewDistance: 24 },
          async () => bot,
        );
        await conn.connect();
        const rt = makeTestRuntime('ent_sec_lock', 'SecLockBot', conn, runner, makeStore('sec-lock'), {
          autonomyRadiusBlocks: 24,
        });

        const secProbeCode = `
export const meta = { name: 'sec_probe', description: 'security probe', params: { op: { type: 'string', default: '' } } };
export async function run(api, p) {
  if (p.op === 'place_all') {
    await api.actions.place({ position: { x: 2, y: 64, z: 0 }, itemName: 'crafting_table' });
    await api.actions.place({ position: { x: 2, y: 64, z: 1 }, itemName: 'furnace' });
    await api.actions.place({ position: { x: 2, y: 64, z: 2 }, blockName: 'furnace', itemName: 'furnace' });
    await api.actions.place({ position: { x: -2, y: 64, z: 0 }, itemName: 'cobblestone' });
    return await api.actions.recordBaseWorkshop({
      baseName: 'primary',
      center: { x: 2, y: 64, z: 0 },
      utilities: [{ kind: 'crafting_table', position: { x: 2, y: 64, z: 0 } }],
      pinned: true,
    });
  }
  if (p.op === 'dig_base') return await api.actions.dig({ position: { x: 2, y: 64, z: 0 }, blockName: 'crafting_table' });
  if (p.op === 'dig_blast') return await api.actions.dig({ position: { x: 3, y: 64, z: 0 }, blockName: 'blast_furnace' });
  if (p.op === 'dig_door') return await api.actions.dig({ position: { x: 0, y: 64, z: 3 }, blockName: 'oak_door' });
  if (p.op === 'dig_door_top') return await api.actions.dig({ position: { x: 0, y: 65, z: 3 }, blockName: 'oak_door' });
  if (p.op === 'dig_full_furnace') return await api.actions.dig({ position: { x: 2, y: 64, z: 1 }, blockName: 'furnace', autoEquipTool: false });
  if (p.op === 'scaff_furnace') return await api.actions.reclaimScaffolds({ positions: [{ x: 2, y: 64, z: 1 }] });
  if (p.op === 'scaff_cobble') {
    await api.actions.equip({ itemName: 'iron_axe', destination: 'hand' });
    return await api.actions.reclaimScaffolds({ positions: [{ x: -2, y: 64, z: 0 }] });
  }
  if (p.op === 'scaff_dirt_swap') return await api.actions.reclaimScaffolds({ positions: [{ x: -3, y: 64, z: 0 }] });
  if (p.op === 'find_base_table') return await api.sense.worldLedger({ action: 'find_base_utility', kind: 'crafting_table', maxDistance: 48 });
  if (p.op === 'replace_and_reclaim_table') {
    await api.actions.place({ position: { x: 2, y: 64, z: 0 }, itemName: 'crafting_table' });
    return await api.actions.reclaimUtility({ position: { x: 2, y: 64, z: 0 }, kind: 'crafting_table' });
  }
  if (p.op === 'find_base_excl') return await api.sense.worldLedger({ action: 'find_base_utility', kind: 'crafting_table', maxDistance: 48, excludePositions: [{ x: 2, y: 64, z: 0 }] });
  if (p.op === 'sense_mutate') return await api.sense.worldLedger({ action: 'record_base_workshop', center: { x: 0, y: 64, z: 0 }, utilities: [{ kind: 'crafting_table', position: { x: 2, y: 64, z: 0 } }] });
  if (p.op === 'record_air') return await api.actions.recordBaseWorkshop({ center: { x: 0, y: 64, z: 0 }, utilities: [{ kind: 'crafting_table', position: { x: 9, y: 64, z: 9 } }] });
  if (p.op === 'record_stone') return await api.actions.recordBaseWorkshop({ center: { x: 0, y: 64, z: 0 }, utilities: [{ kind: 'stone', position: { x: 1, y: 63, z: 1 } }] });
  if (p.op === 'record_far') return await api.actions.recordBaseWorkshop({ center: { x: 100, y: 64, z: 0 }, utilities: [{ kind: 'crafting_table', position: { x: 2, y: 64, z: 0 } }] });
  if (p.op === 'pillar') return await api.actions.pillarScaffold({ count: 1, maxHeightDelta: 1, allowCheapFromInventory: true });
  if (p.op === 'reclaim_empty') return await api.actions.reclaimScaffolds({});
  return { ok: false };
}
`;
        assert.equal((await rt.replaceBehavior('sec_probe', secProbeCode)).ok, true);
        try {
          const fpBeforeBuild = rt.getWorldFingerprint().fp10;
          const setupRes = await runBehaviorAndWait(rt, 'sec_probe', { op: 'place_all' });
          assert.equal(setupRes.output.ok, true, JSON.stringify(setupRes));

          // place_utility 登记 blast_furnace 与 oak_door 进固定基地，dig 与 isFixedBaseUtility 必须锁定防拆
          const plBlast = await runBehaviorAndWait(rt, 'place_utility', {
            itemName: 'blast_furnace',
            position: { x: 3, y: 64, z: 0 },
            recordBaseWorkshop: true,
            baseName: 'primary',
            pinned: true,
          });
          assert.equal(plBlast.output.ok, true, JSON.stringify(plBlast));
          assert.equal(plBlast.output.workshopRecorded, true);
          bot._state.x = 0.5;
          bot._state.z = 0.5;
          const plDoor = await runBehaviorAndWait(rt, 'place_utility', {
            itemName: 'oak_door',
            position: { x: 0, y: 64, z: 3 },
            recordBaseWorkshop: true,
            baseName: 'primary',
            pinned: true,
          });
          assert.equal(plDoor.output.ok, true, JSON.stringify(plDoor));
          assert.equal(plDoor.output.workshopRecorded, true);

          // 显式 dig 放行小喵自主拆改自己的基地工作台/空炉/木门（由小喵自主决策，reclaimScaffolds/reclaimUtility 与 ProtectedZone 仍保底防误回收）
          const digBase = await runBehaviorAndWait(rt, 'sec_probe', { op: 'dig_base' });
          assert.equal(digBase.output.ok, true, `显式 dig 应允许自拆基地工作台: ${JSON.stringify(digBase.output)}`);
          assert.equal(bot.blockAt(makeVec(2, 64, 0))?.name, 'air');

          const afterDigLookup = await runBehaviorAndWait(rt, 'sec_probe', { op: 'find_base_table' });
          assert.equal(afterDigLookup.output?.found, false, '显式 dig 拆掉基地工作台后 WorldLedger 锚点必须已清除');
          const reclaimRebuilt = await runBehaviorAndWait(rt, 'sec_probe', { op: 'replace_and_reclaim_table' });
          assert.equal(reclaimRebuilt.output?.ok, true, `同坐标重新临时摆放的工作台不应再被误判为固定基地而拒收: ${JSON.stringify(reclaimRebuilt.output)}`);

          const digBlast = await runBehaviorAndWait(rt, 'sec_probe', { op: 'dig_blast' });
          assert.equal(digBlast.output.ok, true, `显式 dig 应允许自拆空高炉: ${JSON.stringify(digBlast.output)}`);
          assert.equal(bot.blockAt(makeVec(3, 64, 0))?.name, 'air');

          const digDoor = await runBehaviorAndWait(rt, 'sec_probe', { op: 'dig_door' });
          assert.equal(digDoor.output.ok, true, `显式 dig 应允许自拆木门: ${JSON.stringify(digDoor.output)}`);
          assert.equal(bot.blockAt(makeVec(0, 64, 3))?.name, 'air');

          // reclaimUtility / ProtectedZone 仍对非自放或保护区内设施保持硬拦；excludePositions 仍准确过滤
          blocks.set(keyOf(0, 65, 3), makeBlock('oak_door', 0, 65, 3, { props: { half: 'upper' } }));
          const digDoorOther = await runBehaviorAndWait(rt, 'sec_probe', { op: 'dig_door_top' });
          assert.equal(digDoorOther.output.ok, false);
          assert.equal(digDoorOther.output.reason, 'protected_player_structure', '非自放结构必须继续受 protected_player_structure 硬保护');

          rt.supervisor.recordSelfPlacedBlock({ x: 0, y: 65, z: 3 }, 'oak_door');
          rt.supervisor.protectedZones.registerZone({
            id: 'zone_door',
            kind: 'shelter',
            min: { x: 0, y: 65, z: 3 },
            max: { x: 0, y: 65, z: 3 },
          });
          const digDoorTop = await runBehaviorAndWait(rt, 'sec_probe', { op: 'dig_door_top' });
          assert.equal(digDoorTop.output.ok, false);
          assert.equal(digDoorTop.output.reason, 'protected_zone', 'ProtectedZone 内的建筑必须继续被硬保护');
          rt.supervisor.protectedZones.removeZone('zone_door');
          const exclBase = await runBehaviorAndWait(rt, 'sec_probe', { op: 'find_base_excl' });
          assert.equal(exclBase.output.ok, true);
          assert.equal(exclBase.output.found, false, 'sense.worldLedger find_base_utility 必须尊重 excludePositions');

          // reclaimScaffolds 面对 dirt 脚手架且主手正持受保护低耐久 iron_pickaxe 时，必须换下保护工具再挖
          blocks.set(keyOf(-3, 64, 0), makeBlock('dirt', -3, 64, 0));
          const lowDurPick = bot.inventory.items().find((it) => it.slot === 20);
          bot.heldItem = lowDurPick;
          bot._state.x = -1.5;
          bot._state.z = 0.5;
          const scaffDirt = await runBehaviorAndWait(rt, 'sec_probe', { op: 'scaff_dirt_swap' });
          assert.equal(scaffDirt.output.ok, true, JSON.stringify(scaffDirt));
          assert.ok(
            bot._calls.dig.some((d) => d.x === -3 && d.z === 0 && d.held !== 'iron_pickaxe'),
            'reclaimScaffolds 拆 dirt 前必须换下受保护低耐久 iron_pickaxe',
          );
          bot._state.x = 0.5;
          bot._state.z = 0.5;

          const digFull = await runBehaviorAndWait(rt, 'sec_probe', { op: 'dig_full_furnace' });
          assert.equal(digFull.output.ok, false);
          assert.equal(digFull.output.reason, 'furnace_input_not_empty');
          assert.equal(bot.blockAt(makeVec(2, 64, 1))?.name, 'furnace');

          const scaffFurn = await runBehaviorAndWait(rt, 'sec_probe', { op: 'scaff_furnace' });
          assert.equal(scaffFurn.output.ok, false);
          assert.equal(scaffFurn.output.reason, 'not_a_scaffold_block');
          assert.equal(bot.blockAt(makeVec(2, 64, 1))?.name, 'furnace');

          const scaffCobble = await runBehaviorAndWait(rt, 'sec_probe', { op: 'scaff_cobble' });
          assert.equal(scaffCobble.output.ok, true, JSON.stringify(scaffCobble));
          assert.ok(
            bot._calls.dig.some((d) => d.x === -2 && d.z === 0 && d.held === 'stone_pickaxe'),
            'reclaimScaffolds 挖 cobblestone 时必须先自动装备石镐',
          );

          const senseMut = await runBehaviorAndWait(rt, 'sec_probe', { op: 'sense_mutate' });
          assert.equal(senseMut.output.ok, false);
          assert.equal(senseMut.output.reason, 'mutating_action_use_actions_recordBaseWorkshop');

          const recAir = await runBehaviorAndWait(rt, 'sec_probe', { op: 'record_air' });
          assert.equal(recAir.output.ok, false);
          assert.equal(recAir.output.reason, 'unloaded_or_mismatched_utility_block');

          const recStone = await runBehaviorAndWait(rt, 'sec_probe', { op: 'record_stone' });
          assert.equal(recStone.output.ok, false);
          assert.equal(recStone.output.reason, 'unrecognized_utility_kind', '非工坊自然方块 stone 绝不可伪装成固定基地设施');

          const recFar = await runBehaviorAndWait(rt, 'sec_probe', { op: 'record_far' });
          assert.equal(recFar.output.ok, false);
          assert.equal(recFar.output.reason, 'out_of_autonomy_radius');

          // pillarScaffold 成功垫脚后：1) 出生点周边改块不漂移 spawn+landmark 指纹；2) 先离脚后再无参 reclaimScaffolds({}) 仍能回收原脚手架
          bot._state.x = 0.5;
          bot._state.y = 64;
          bot._state.z = 0.5;
          const pilOk = await runBehaviorAndWait(rt, 'sec_probe', { op: 'pillar' });
          assert.equal(pilOk.output.ok, true, JSON.stringify(pilOk));
          assert.equal(pilOk.output.placedPositions.length, 1);
          assert.equal(rt.getWorldFingerprint().fp10, fpBeforeBuild, '出生点周边建造/拆除不得在会话中漂移 spawn+landmark fp10');

          bot._state.x = -1.5;
          bot._state.y = 64;
          bot._state.z = 0.5;
          const recovEmpty = await runBehaviorAndWait(rt, 'sec_probe', { op: 'reclaim_empty' });
          assert.equal(recovEmpty.output.ok, true, JSON.stringify(recovEmpty));
          assert.equal(recovEmpty.output.reclaimedCount, 1, '跨 runBehavior 仍须保留 #activeScaffoldStack 并由无参 reclaimScaffolds({}) 回收');

          // pillarScaffold 熔岩顶阻 & 跳跃未抬升拦截
          bot._state.x = 0.5;
          bot._state.y = 64;
          bot._state.z = 0.5;
          blocks.set(keyOf(0, 66, 0), makeBlock('lava', 0, 66, 0, { diggable: false, boundingBox: 'empty' }));
          const pilLava = await runBehaviorAndWait(rt, 'sec_probe', { op: 'pillar' });
          assert.equal(pilLava.output.ok, false);
          assert.equal(pilLava.output.reason, 'ceiling_blocked');

          blocks.set(keyOf(0, 66, 0), makeBlock('air', 0, 66, 0));
          const origSetCtrl = bot.setControlState.bind(bot);
          bot.setControlState = () => {};
          const pilNoJump = await runBehaviorAndWait(rt, 'sec_probe', { op: 'pillar' });
          assert.equal(pilNoJump.output.ok, false);
          assert.equal(pilNoJump.output.reason, 'scaffold_jump_blocked');
          bot.setControlState = origSetCtrl;
        } finally {
          await rt.dispose();
          await conn.disconnect();
        }
      }

      // 8c. socialContext targetName+nowMs+bystander 隔离 + collect_drops deathDropExclusionZones + craft_item tableSearchRadius
      {
        const blocks = buildFlatWorldMap(-40, 48, -16, 16, 63);
        const alex = {
          id: 202,
          name: 'Alex',
          username: 'Alex',
          displayName: 'Alex',
          type: 'player',
          kind: 'player',
          position: makeVec(5.5, 64, 0.5),
          health: 20,
          isAlive: true,
        };
        const steve = {
          id: 201,
          name: 'Steve',
          username: 'Steve',
          displayName: 'Steve',
          type: 'player',
          kind: 'player',
          position: makeVec(1.5, 64, 0.5),
          health: 20,
          isAlive: true,
        };
        const downed = {
          id: 203,
          name: 'Bob',
          username: 'Bob',
          displayName: 'Bob',
          type: 'player',
          kind: 'player',
          position: makeVec(-6.5, 64, 0.5),
          health: 0,
          isAlive: false,
        };
        const bot = makeWave3Bot({
          username: 'SocialCdBot',
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks,
          entities: {
            '202': alex,
            '203': downed,
            '881': {
              id: 881,
              name: 'item',
              type: 'object',
              itemName: 'diamond',
              itemCount: 1,
              position: makeVec(-6.5, 64, 0.5),
              getDroppedItem: () => ({ name: 'diamond', count: 1 }),
            },
            '882': {
              id: 882,
              name: 'item',
              type: 'object',
              itemName: 'apple',
              itemCount: 1,
              position: makeVec(3.5, 64, 0.5),
              getDroppedItem: () => ({ name: 'apple', count: 1 }),
            },
          },
          players: {
            Alex: { username: 'Alex', entity: alex },
            Bob: { username: 'Bob', entity: downed },
          },
          items: [
            { name: 'oak_planks', count: 8 },
            { name: 'stick', count: 6 },
          ],
        });
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: 'SocialCdBot', offlineMode: true, viewDistance: 24 },
          async () => bot,
        );
        await conn.connect();
        let simNowMs = 5_000;
        const rt = makeTestRuntime('ent_soc_cd', 'SocialCdBot', conn, runner, makeStore('soc-cd'), {
          autonomyRadiusBlocks: 48,
          now: () => simNowMs,
        });
        const scCode = `
export const meta = { name: 'sc_probe', description: 'social probe', params: { targetName: { type: 'string', default: '' } } };
export async function run(api, p) { return await api.sense.socialContext({ maxDistance: 32, ...(p.targetName ? { targetName: p.targetName } : {}) }); }
`;
        assert.equal((await rt.replaceBehavior('sc_probe', scCode)).ok, true);
        try {
          // 仅 Alex 在场先锁定 #lastKnownPlayer = Alex，随后 Steve 现身挥臂（无 isUserAccount，#lastKnownOwnerPlayer === null）
          await rt.pollPerceptionNow();
          bot._entities['201'] = steve;
          bot.players.Steve = { username: 'Steve', entity: steve };
          bot.emit('entitySwingArm', steve);

          const scNoTarget = await runBehaviorAndWait(rt, 'sc_probe', {});
          assert.equal(scNoTarget.output.nowMs, 5_000, 'socialContext 必须透传宿主 nowMs');
          assert.equal(scNoTarget.output.lastKnownPlayer?.name, 'Alex', '未传 targetName 时路人挥臂亦不得覆写已锁定的 lastKnownPlayer');

          const scRes = await runBehaviorAndWait(rt, 'sc_probe', { targetName: 'Alex' });
          assert.equal(scRes.output.lastKnownPlayer?.name, 'Alex', '路人挥臂不得覆盖 targetName 查询目标 Alex');

          bot.emit('entityDead', downed);
          const cdOut = await runBehaviorAndWait(rt, 'collect_drops', {
            maxItems: 4,
            maxDistance: 16,
            safeHostileRadius: 0,
          });
          assert.equal(cdOut.output.ok, true);
          assert.equal(bot._entities['882'], undefined, 'collect_drops 应拾取排除圈外安全苹果');
          assert.ok(bot._entities['881'] !== undefined, 'collect_drops 绝不得拾取倒地玩家死亡排除圈内物品');

          // 30m 外固定工作台在 tableSearchRadius=12 时不触发复用（autoPlaceTable=false -> needs_crafting_table），默认 48 则复用
          blocks.set(keyOf(30, 64, 0), makeBlock('crafting_table', 30, 64, 0));
          const c12 = await runBehaviorAndWait(rt, 'craft_item', {
            itemName: 'wooden_pickaxe',
            count: 1,
            autoPlaceTable: false,
            tableSearchRadius: 12,
          });
          assert.equal(c12.output.ok, false);
          assert.equal(c12.output.reason, 'needs_crafting_table');
        } finally {
          await rt.dispose();
          await conn.disconnect();
        }
      }
    });

    await test('8. gather 砍树后 350ms 拾取上限放宽至 16/9m、单次失败 continue 且优先低 |dy| 并对齐 fracY', async () => {
      const gatherCode = loadBuiltinBehaviors().find((b) => b.name === 'gather').code;
      const treeLogs = [
        { x: 3, y: 64, z: 0 },
        { x: 3, y: 65, z: 0 },
        { x: 3, y: 66, z: 0 },
        { x: 3, y: 67, z: 0 },
        { x: 2, y: 67, z: 0 },
        { x: 4, y: 67, z: 0 },
        { x: 3, y: 67, z: 1 },
        { x: 3, y: 67, z: -1 },
      ];
      let simPos = { x: 0.5, y: 64, z: 0.5 };
      const drops = new Map([
        ['g_canopy', { handle: 'g_canopy', category: 'item', itemName: 'oak_log', position: { x: 4.5, y: 70, z: 0.5 }, distance: 4.1 }],
      ]);
      for (let i = 0; i < 7; i += 1) {
        const h = `g_ground_${i}`;
        drops.set(h, {
          handle: h,
          category: 'item',
          itemName: 'oak_log',
          position: { x: 2.5 + i * 0.8, y: i === 0 ? 64.125 : 64, z: 1.5 },
          distance: 2.5 + i * 0.8,
        });
      }
      let treeDone = false;
      const moveTargets = [];
      const res = await runner.start(
        gatherCode,
        { blockName: 'oak_log', targetCount: 8, autoUpgradeTools: false, autoCollectDrops: true },
        {
          sense: {
            vitals: async () => ({ health: 20, food: 20, position: { ...simPos } }),
            inventory: async () => ({ readable: true, emptySlots: 20, items: [], tools: [] }),
            scanNaturalTree: async ({ excludePositions = [] }) => {
              if (treeDone || excludePositions.length > 0) return { found: false };
              return {
                found: true,
                isNatural: true,
                logName: 'oak_log',
                basePositions: [{ x: 3, y: 64, z: 0 }],
                logs: treeLogs,
                minY: 64,
                maxY: 67,
                strategy: 'ground',
              };
            },
            findBlock: async () => ({ found: false }),
            findEntity: async ({ kind }) => {
              if (kind !== 'item') return { found: false };
              const canopy = drops.get('g_canopy');
              if (canopy) return { found: true, ...canopy };
              const first = [...drops.values()][0];
              return first ? { found: true, ...first } : { found: false };
            },
            observe: async ({ radius }) => ({
              vitals: { position: { ...simPos } },
              entities: [...drops.values()].filter((d) => Math.hypot(d.position.x - simPos.x, d.position.y - simPos.y, d.position.z - simPos.z) <= radius),
            }),
          },
          actions: {
            dig: async ({ position }) => {
              if (position.y === 64) treeDone = true;
              return { ok: true, outcome: 'success' };
            },
            moveNear: async ({ position }) => {
              moveTargets.push({ ...position });
              if (Math.abs(position.y - 70) < 0.5) return { ok: false, outcome: 'failure', reason: 'no_path' };
              simPos = { x: position.x, y: 64, z: position.z };
              for (const [k, d] of drops.entries()) {
                if (k !== 'g_canopy' && Math.hypot(d.position.x - position.x, d.position.z - position.z) < 0.35) {
                  drops.delete(k);
                }
              }
              return { ok: true, outcome: 'success' };
            },
            stopMove: async () => ({ ok: true }),
          },
        },
        { timeoutMs: 8000 },
      ).done;
      assert.equal(res.output?.ok, true, `gather 应成功完成砍树: ${JSON.stringify(res.output)}`);
      assert.equal(res.output.gathered, 8);
      assert.equal(res.output.pickedDrops, 7, `上限放宽至 8 (<=16) 且单次失败 continue 后应拾完 7 处地面掉落: ${JSON.stringify(res.output)}`);
      const firstGroundIdx = moveTargets.findIndex((p) => Math.abs(p.x - 2.5) < 0.3 && Math.abs(p.z - 1.5) < 0.3);
      const canopyIdx = moveTargets.findIndex((p) => Math.abs(p.y - 70) < 0.5);
      assert.ok(firstGroundIdx >= 0 && (canopyIdx === -1 || firstGroundIdx < canopyIdx), '应优先拾取低 |dy| 地面掉落物');
      assert.equal(moveTargets[firstGroundIdx].y, 64, 'y=64.125 应规范化为 64');
    });

    await test('9. Wave 6 WorldLedger 双层详表持久化/熔炉快照/价值排序/双连箱/维度隔离与庇护所工坊实时核验', async () => {
      const resolveWorldNotesUrl = () => {
        const candidates = [
          new URL('../../wisp/dist/play/world-notes.js', import.meta.url),
          new URL('../../../wisp/dist/play/world-notes.js', import.meta.url),
        ];
        return candidates.find((u) => existsSync(u)) ?? candidates[0];
      };
      const worldNotesUrl = resolveWorldNotesUrl();
      const { WorldNotesStore } = await import(worldNotesUrl.href);
      const wnStore = new WorldNotesStore({ dataDir: join(tempRoot, 'w6-wn-store') });
      const bridge = makeWorldNotesBridgeForStore(wnStore, 'ent_w6_ledger', 'p-0123456789abcdef', 'mc_127_0_0_1_25565');
      const detailFilePath = join(tempRoot, 'w6-detail', 'mc-world-ledger-detail.json');
      const fpW6 = computeWorldFingerprint({ hashedSeed: 666777n, spawnPoint: { x: 0, y: 64, z: 0 } });
      let simMs = 1_796_900_000_000;

      const ledger1 = new WorldLedger({
        bridge,
        fingerprint: fpW6,
        dimension: 'overworld',
        detailFilePath,
        now: () => simMs,
      });

      // 9a. 价值分档排序 + 笔记截断元数据(tr/tot) + 双层详表全量/附魔耐久跨重启恢复
      const manyItems = [
        { itemName: 'cobblestone', count: 64 },
        { itemName: 'dirt', count: 64 },
        { itemName: 'sand', count: 64 },
        { itemName: 'gravel', count: 32 },
        { itemName: 'rotten_flesh', count: 18 },
        { itemName: 'wheat_seeds', count: 24 },
        { itemName: 'stone', count: 48 },
        { itemName: 'netherrack', count: 32 },
        { itemName: 'oak_log', count: 16 },
        { itemName: 'oak_planks', count: 32 },
        { itemName: 'stick', count: 20 },
        { itemName: 'torch', count: 16 },
        { itemName: 'coal', count: 12 },
        { itemName: 'cooked_beef', count: 8 },
        { itemName: 'bread', count: 6 },
        { itemName: 'apple', count: 5 },
        { itemName: 'iron_ingot', count: 7 },
        { itemName: 'gold_ingot', count: 3 },
        { itemName: 'copper_ingot', count: 9 },
        { itemName: 'iron_pickaxe', count: 1, remainingDurability: 120, maxDurability: 250, enchantments: ['efficiency_3'] },
        { itemName: 'diamond', count: 2 },
        { itemName: 'emerald', count: 1 },
      ];
      await ledger1.recordContainerSnapshot({
        position: { x: 10, y: 64, z: 10 },
        containerType: 'chest',
        items: manyItems,
        observedAtMs: simMs,
        dimension: 'overworld',
      });
      assert.equal(existsSync(detailFilePath), true, 'mc-world-ledger-detail.json 应原子落盘');

      // 无详表读取桥接笔记：严格 <=240 码点、tr/tot 完整、diamond 等高价值排在 cobblestone 之前
      const rawNote = await bridge.get(`containers/${fpW6.fp10}/10_64_10`);
      assert.ok(rawNote !== null && [...rawNote.value].length <= 240, `笔记超长: ${rawNote?.value}`);
      const bridgeOnlyLedger = new WorldLedger({
        bridge,
        fingerprint: fpW6,
        dimension: 'overworld',
        now: () => simMs,
      });
      const bridgeSnap = await bridgeOnlyLedger.getContainerSnapshot({ x: 10, y: 64, z: 10 });
      assert.ok(bridgeSnap !== null);
      assert.equal(bridgeSnap.truncated, true, '桥接摘要超出 240 码点时应标 truncated=true');
      assert.equal(bridgeSnap.totalUniqueItems, 22, '应保留总种类数 tot=22');
      const dIdx = bridgeSnap.items.findIndex((it) => it.itemName === 'diamond');
      const cIdx = bridgeSnap.items.findIndex((it) => it.itemName === 'cobblestone');
      assert.ok(dIdx >= 0 && (cIdx === -1 || dIdx < cIdx), '高价值钻石应优先保留在摘要前列');

      // 带 detailFilePath 重建 WorldLedger preload：恢复全量 22 种物品 + 附魔与耐久
      const ledgerReloaded = new WorldLedger({
        bridge,
        fingerprint: fpW6,
        dimension: 'overworld',
        detailFilePath,
        now: () => simMs,
      });
      await ledgerReloaded.preload();
      const fullSnap = await ledgerReloaded.getContainerSnapshot({ x: 10, y: 64, z: 10 });
      assert.ok(fullSnap !== null && fullSnap.items.length === 22, `详表应恢复全部 22 种物品: ${fullSnap?.items.length}`);
      assert.equal(fullSnap.truncated, false);
      const pick = fullSnap.items.find((it) => it.itemName === 'iron_pickaxe');
      assert.equal(pick?.remainingDurability, 120);
      assert.deepEqual(pick?.enchantments, ['efficiency_3']);

      // 9b. 维度键隔离 + limit 饿死修复（大量 nether 容器不能挤掉 overworld 查询）
      for (let i = 0; i < 6; i += 1) {
        await ledger1.recordContainerSnapshot({
          position: { x: 10 + i * 2, y: 64, z: 10 },
          containerType: 'chest',
          items: [{ itemName: 'netherrack', count: 16 }],
          observedAtMs: simMs + 100 + i,
          dimension: 'the_nether',
        });
      }
      ledger1.setDimension('overworld');
      const owListLimited = await ledger1.listContainerSnapshots(2);
      assert.equal(owListLimited.length, 1, 'limit=2 在跨维度 3x 放大查询下仍应返回 overworld 容器');
      assert.equal(owListLimited[0].pos.x, 10);
      ledger1.setDimension('the_nether');
      const netherSameCoord = await ledger1.getContainerSnapshot({ x: 10, y: 64, z: 10 }, 'the_nether');
      assert.equal(netherSameCoord?.items[0]?.itemName, 'netherrack', '同坐标 nether 键不得被 overworld 覆盖');
      ledger1.setDimension('overworld');

      // 9c. 双连箱规范键合并 + markContainerStale
      const dbl = await ledger1.recordContainerSnapshot({
        position: { x: 21, y: 64, z: 20 },
        partnerPos: { x: 20, y: 64, z: 20 },
        containerType: 'chest',
        items: [{ itemName: 'iron_ingot', count: 12 }],
        observedAtMs: simMs + 200,
        dimension: 'overworld',
      });
      assert.deepEqual(dbl.pos, { x: 20, y: 64, z: 20 }, '双连箱应按字典序较小 (x,z) 合并');
      assert.deepEqual(dbl.partnerPos, { x: 21, y: 64, z: 20 });
      const viaSecondHalf = await ledger1.getContainerSnapshot({ x: 21, y: 64, z: 20 });
      assert.equal(viaSecondHalf?.items[0]?.count, 12, '按另一半坐标查询应命中规范双连箱');
      const staled = await ledger1.markContainerStale({ x: 21, y: 64, z: 20 }, simMs + 300);
      assert.equal(staled, true);
      const afterStale = await ledger1.getContainerSnapshot({ x: 20, y: 64, z: 20 });
      assert.equal(afterStale?.stale, true, 'markContainerStale 后两半坐标查询应标 stale=true');

      // 9d. 熔炉快照跨重启恢复 + verifyNearbyContainers 拆除清理
      await ledger1.recordFurnaceSnapshot({
        position: { x: 30, y: 64, z: 30 },
        containerType: 'blast_furnace',
        input: { itemName: 'raw_iron', count: 5 },
        fuel: { itemName: 'coal', count: 3 },
        output: { itemName: 'iron_ingot', count: 2 },
        burning: true,
        fuelRemainingSeconds: 45.2,
        progressRatio: 0.65,
        observedAtMs: simMs + 400,
        dimension: 'overworld',
      });
      const furnaceReloaded = new WorldLedger({
        bridge,
        fingerprint: fpW6,
        dimension: 'overworld',
        detailFilePath,
        now: () => simMs,
      });
      await furnaceReloaded.preload();
      const loadedFurnaces = furnaceReloaded.listCachedFurnaceSnapshotsSync();
      assert.equal(loadedFurnaces.length, 1);
      assert.equal(loadedFurnaces[0].containerType, 'blast_furnace');
      assert.equal(loadedFurnaces[0].output?.itemName, 'iron_ingot');
      await furnaceReloaded.verifyNearbyContainers(
        { entity: { position: { x: 30, y: 64, z: 30 } }, blockAt: () => makeBlock('air', 30, 64, 30) },
        { x: 30, y: 64, z: 30 },
        'overworld',
      );
      assert.equal(furnaceReloaded.listCachedFurnaceSnapshotsSync().length, 0, '熔炉拆成 air 后 verifyNearbyContainers 应清除');

      // 9e. scanShelterFacilities (dy=5 吊灯 + 熄灭 campfire + 隔墙过滤) & verifyNearbyShelters 双向复查 & verifyNearbyBaseWorkshops
      const shBlocks = new Map();
      for (let x = 36; x <= 44; x += 1) {
        for (let z = 36; z <= 44; z += 1) {
          shBlocks.set(keyOf(x, 63, z), makeBlock('stone', x, 63, z));
          shBlocks.set(keyOf(x, 70, z), makeBlock('oak_planks', x, 70, z));
        }
      }
      for (let y = 64; y <= 69; y += 1) {
        for (let i = 38; i <= 42; i += 1) {
          shBlocks.set(keyOf(i, y, 38), makeBlock('cobblestone', i, y, 38));
          shBlocks.set(keyOf(i, y, 42), makeBlock('cobblestone', i, y, 42));
          shBlocks.set(keyOf(38, y, i), makeBlock('cobblestone', 38, y, i));
          shBlocks.set(keyOf(42, y, i), makeBlock('cobblestone', 42, y, i));
        }
      }
      shBlocks.set(keyOf(40, 64, 40), makeBlock('air', 40, 64, 40));
      shBlocks.set(keyOf(40, 65, 40), makeBlock('air', 40, 65, 40));
      shBlocks.set(keyOf(40, 64, 39), { name: 'campfire', position: { x: 40, y: 64, z: 39 }, _properties: { lit: false } });
      shBlocks.set(keyOf(36, 65, 40), makeBlock('torch', 36, 65, 40));
      const shBot = {
        entity: { position: { x: 40.5, y: 64, z: 40.5 } },
        blockAt: (p) => shBlocks.get(keyOf(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))) ?? makeBlock('air', Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
      };
      const extFlags = scanShelterFacilities(shBot, { x: 40, y: 64, z: 40 }, 5);
      assert.equal(extFlags.hasTorch, false, '熄灭篝火(lit:false)与隔实墙外部火把不应计入 hasTorch');

      shBlocks.set(keyOf(40, 69, 40), makeBlock('lantern', 40, 69, 40));
      shBlocks.set(keyOf(39, 64, 40), makeBlock('furnace', 39, 64, 40));
      shBlocks.set(keyOf(38, 64, 40), makeBlock('oak_door', 38, 64, 40));
      await ledger1.recordShelter({
        pos: { x: 40, y: 64, z: 40 },
        kind: 'home',
        ...scanShelterFacilities(shBot, { x: 40, y: 64, z: 40 }, 5),
      });
      const recBeforeDemo = ledger1.listCachedSheltersSync()[0];
      assert.equal(recBeforeDemo.hasTorch, true, 'dy=5 天花板灯笼应被 scanShelterFacilities 扫描到');
      assert.equal(recBeforeDemo.hasFurnace, true);
      shBlocks.set(keyOf(39, 64, 40), makeBlock('air', 39, 64, 40));
      await ledger1.verifyNearbyShelters(shBot, { x: 40, y: 64, z: 40 }, 'overworld');
      const recAfterDemo = ledger1.listCachedSheltersSync()[0];
      assert.equal(recAfterDemo.hasFurnace, false, '拆除熔炉后 verifyNearbyShelters 必须清空 hasFurnace 棘轮');
      assert.equal(recAfterDemo.hasTorch, true);

      const baseBlocks = new Map([
        [keyOf(50, 64, 50), makeBlock('crafting_table', 50, 64, 50)],
        [keyOf(51, 64, 50), makeBlock('furnace', 51, 64, 50)],
      ]);
      const baseBot = {
        entity: { position: { x: 50.5, y: 64, z: 50.5 } },
        blockAt: (p) => baseBlocks.get(keyOf(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))) ?? makeBlock('air', Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
      };
      await ledger1.recordBaseWorkshop({
        baseName: 'primary',
        center: { x: 50, y: 64, z: 50 },
        utilities: [
          { kind: 'crafting_table', position: { x: 50, y: 64, z: 50 } },
          { kind: 'furnace', position: { x: 51, y: 64, z: 50 } },
        ],
      });
      baseBlocks.set(keyOf(51, 64, 50), makeBlock('air', 51, 64, 50));
      await ledger1.verifyNearbyBaseWorkshops(baseBot, { x: 50.5, y: 64, z: 50.5 }, 'overworld');
      assert.equal(ledger1.listCachedBasesSync()[0]?.utilities.length, 1, '拆除熔炉后工坊仅剩 crafting_table');
      baseBlocks.set(keyOf(50, 64, 50), makeBlock('air', 50, 64, 50));
      await ledger1.verifyNearbyBaseWorkshops(baseBot, { x: 50.5, y: 64, z: 50.5 }, 'overworld');
      assert.equal(ledger1.listCachedBasesSync().length, 0, '基地所有实用设施拆光后应删除整条工坊记录');

      // 9f. 盲审回归 (A1/A2/A3/B3/C3):
      // A1: listContainerSnapshots 不抹除双连箱 partnerPos
      const listAfterDbl = await ledger1.listContainerSnapshots(24);
      const dblListed = listAfterDbl.find((c) => c.pos.x === 20 && c.pos.z === 20);
      assert.deepEqual(dblListed?.partnerPos, { x: 21, y: 64, z: 20 }, 'listContainerSnapshots 后必须保留 partnerPos');
      const dblViaHalf2 = await ledger1.getContainerSnapshot({ x: 21, y: 64, z: 20 });
      assert.equal(dblViaHalf2?.pos.x, 20, 'listContainerSnapshots 后仍可凭另一半坐标查到双连箱');

      // C3: 桥接 get() 返回 null 但 detailFilePath 存在时不得删除详表条目
      await ledger1.recordContainerSnapshot({
        position: { x: 70, y: 64, z: 70 },
        containerType: 'chest',
        items: [{ itemName: 'emerald', count: 5 }],
        observedAtMs: simMs + 500,
        dimension: 'overworld',
      });
      await bridge.remove(`containers/${fpW6.fp10}/70_64_70`);
      const nullBridgeFallback = await ledger1.getContainerSnapshot({ x: 70, y: 64, z: 70 });
      assert.equal(nullBridgeFallback?.items[0]?.itemName, 'emerald', '桥接缺键时应保留详表条目而非删空返回 null');

      // A2: dimension=null 的主世界历史庇护所在 the_nether 经过同坐标不得被误删
      const nullDimLedger = new WorldLedger({ bridge: null, fingerprint: fpW6, dimension: null, now: () => simMs });
      await nullDimLedger.recordShelter({
        pos: { x: 80, y: 64, z: 80 },
        kind: 'home',
        hasBed: true,
        hasDoor: true,
        dimension: null,
      });
      nullDimLedger.setDimension('the_nether');
      await nullDimLedger.verifyNearbyShelters(
        {
          entity: { position: { x: 80.5, y: 64, z: 80.5 } },
          blockAt: () => makeBlock('netherrack', 80, 64, 80),
        },
        { x: 80.5, y: 64, z: 80.5 },
        'the_nether',
      );
      nullDimLedger.setDimension('overworld');
      assert.equal(nullDimLedger.listCachedSheltersSync().length, 1, '下界同坐标绝不得误删主世界 dimension=null 庇护所');

      // A3: 庇护所跨未加载区块边界（部分 blockAt=null）时 verifyNearbyShelters 不清空既有设施标志
      const partialLedger = new WorldLedger({ bridge: null, fingerprint: fpW6, dimension: 'overworld', now: () => simMs });
      await partialLedger.recordShelter({
        pos: { x: 90, y: 64, z: 90 },
        kind: 'home',
        hasDoor: true,
        hasTorch: true,
        hasBed: true,
        hasChest: true,
      });
      const partialBot = {
        entity: { position: { x: 90.5, y: 64, z: 90.5 } },
        blockAt: (p) => {
          const x = Math.floor(p.x);
          const y = Math.floor(p.y);
          const z = Math.floor(p.z);
          if (x > 91) return null; // 模拟未加载区块边缘
          if (x >= 88 && x <= 91 && z >= 88 && z <= 92) {
            if (y === 63 || y === 67) return makeBlock('oak_planks', x, y, z);
            if (y >= 64 && y <= 66 && (x === 88 || z === 88 || z === 92)) {
              return makeBlock('cobblestone', x, y, z);
            }
          }
          return makeBlock('air', x, y, z);
        },
      };
      await partialLedger.verifyNearbyShelters(partialBot, { x: 90.5, y: 64, z: 90.5 }, 'overworld');
      const afterPartial = partialLedger.listCachedSheltersSync()[0];
      assert.equal(afterPartial?.hasBed, true, '存在未加载区块格时不得清空已有 hasBed');
      assert.equal(afterPartial?.hasChest, true, '存在未加载区块格时不得清空已有 hasChest');

      // B3: 详情 JSON 损坏时不得回退 {} 覆盖多世界文件
      const corruptPath = join(tempRoot, 'w6-corrupt', 'mc-world-ledger-detail.json');
      const corruptLedger1 = new WorldLedger({
        bridge: null,
        fingerprint: fpW6,
        dimension: 'overworld',
        detailFilePath: corruptPath,
        now: () => simMs,
      });
      await corruptLedger1.recordContainerSnapshot({
        position: { x: 1, y: 64, z: 1 },
        containerType: 'chest',
        items: [{ itemName: 'gold_ingot', count: 3 }],
      });
      writeFileSync(corruptPath, '{CORRUPT_JSON', 'utf8');
      const corruptLedger2 = new WorldLedger({
        bridge: null,
        fingerprint: fpW6,
        dimension: 'overworld',
        detailFilePath: corruptPath,
        now: () => simMs,
      });
      await corruptLedger2.recordContainerSnapshot({
        position: { x: 2, y: 64, z: 2 },
        containerType: 'chest',
        items: [{ itemName: 'coal', count: 4 }],
      });
      const rawCorruptContent = await (await import('node:fs/promises')).readFile(corruptPath, 'utf8');
      assert.equal(rawCorruptContent, '{CORRUPT_JSON', '非 ENOENT 解析错误绝不能用 {} 静默覆写既有详表文件');

      // R2-A1 / R2-A2: overworld 双连箱 + markContainerStale 保留 d/pp/st/staleAtMs/enchantments 且不泄漏到 the_nether
      const fsp = await import('node:fs/promises');
      const r2BridgeStore = new Map();
      const fpSwapped = {
        ...fpW6,
        fp10: 'a1b2c3d4e5',
      };
      let hookOnUpsert = null;
      let hookOnRemove = null;
      const r2Bridge = {
        async get(k) {
          return r2BridgeStore.get(k) ?? null;
        },
        async upsert(input) {
          const rec = {
            key: input.key,
            value: input.value,
            pinned: input.pinned === true,
            tags: input.tags ?? [],
            updatedAtMs: simMs,
          };
          r2BridgeStore.set(input.key, rec);
          if (hookOnUpsert) await hookOnUpsert(input.key);
          return rec;
        },
        async remove(k) {
          const had = r2BridgeStore.delete(k);
          if (hookOnRemove) await hookOnRemove(k);
          return had;
        },
        async query(q) {
          const out = [];
          for (const v of r2BridgeStore.values()) {
            if (!q.prefix || v.key.startsWith(q.prefix)) out.push(v);
          }
          return out.slice(0, q.limit ?? 64);
        },
      };
      const r2DetailPath = join(tempRoot, 'r2-detail', 'mc-world-ledger-detail.json');
      const r2Ledger = new WorldLedger({
        bridge: r2Bridge,
        fingerprint: fpW6,
        dimension: 'overworld',
        detailFilePath: r2DetailPath,
        now: () => simMs,
      });
      await r2Ledger.recordContainerSnapshot({
        position: { x: 110, y: 64, z: 110 },
        partnerPos: { x: 111, y: 64, z: 110 },
        containerType: 'chest',
        items: [{ itemName: 'diamond_pickaxe', count: 1, enchantments: ['unbreaking:3'] }],
        observedAtMs: simMs,
      });
      await r2Ledger.markContainerStale({ x: 111, y: 64, z: 110 }, simMs + 50, 'overworld');
      const rawBridgeDouble = r2BridgeStore.get(`containers/${fpW6.fp10}/110_64_110`);
      assert.ok(rawBridgeDouble && rawBridgeDouble.value.includes('"pp":[111,64,110]'), 'markContainerStale 必须保留 bridge 中的 pp 双连坐标');
      assert.ok(rawBridgeDouble && rawBridgeDouble.value.includes('"d":"overworld"'), '紧凑序列化不得省略 overworld 维度字段');
      const listedOw = await r2Ledger.listContainerSnapshots();
      const gotPartner = await r2Ledger.getContainerSnapshot({ x: 111, y: 64, z: 110 });
      assert.equal(gotPartner?.dimension, 'overworld');
      assert.equal(gotPartner?.stale, true);
      assert.equal(gotPartner?.staleAtMs, simMs + 50);
      assert.equal(gotPartner?.partnerPos?.x, 111);
      assert.deepEqual(gotPartner?.items[0]?.enchantments, ['unbreaking:3']);
      assert.equal(listedOw.find((c) => c.pos.x === 110)?.dimension, 'overworld');
      r2Ledger.setDimension('the_nether');
      assert.equal((await r2Ledger.listContainerSnapshots()).length, 0, '主世界双连箱标陈旧后绝不得泄漏到下界列表');
      r2Ledger.setDimension('overworld');

      // R2-B1: markContainerStale / removeContainerSnapshot 挂起期间切世界，绝不覆写新世界详表
      r2Ledger.setFingerprint(fpSwapped);
      await r2Ledger.recordContainerSnapshot({
        position: { x: 200, y: 64, z: 200 },
        containerType: 'chest',
        items: [{ itemName: 'netherite_ingot', count: 2 }],
        observedAtMs: simMs + 100,
      });
      r2Ledger.setFingerprint(fpW6);
      await r2Ledger.listContainerSnapshots();
      hookOnUpsert = async () => {
        r2Ledger.setFingerprint(fpSwapped);
      };
      const staleSwitched = await r2Ledger.markContainerStale({ x: 110, y: 64, z: 110 }, simMs + 120, 'overworld');
      hookOnUpsert = null;
      assert.equal(staleSwitched, false, 'markContainerStale 期间切世界必须中止返回 false');
      r2Ledger.setFingerprint(fpW6);
      await r2Ledger.listContainerSnapshots();
      hookOnRemove = async () => {
        r2Ledger.setFingerprint(fpSwapped);
      };
      await r2Ledger.removeContainerSnapshot({ x: 110, y: 64, z: 110 }, 'overworld');
      hookOnRemove = null;
      const diskAfterSwitch = JSON.parse(await fsp.readFile(r2DetailPath, 'utf8'));
      const swappedContainers = diskAfterSwitch?.worlds?.[fpSwapped.fp10]?.containers ?? {};
      assert.ok(
        Object.values(swappedContainers).some((c) => c?.items?.[0]?.itemName === 'netherite_ingot'),
        '异步切世界后的陈旧回调绝不得清掉新世界详表持久化记录',
      );

      // R2-Delta: 并发连续 removeBaseUtility(A) + removeBaseUtility(B) 时，Call1 upsert 返回绝不能暂时复活已被 Call2 同步剪除的 B
      r2Ledger.setFingerprint(fpW6);
      await r2Ledger.recordBaseWorkshop({
        baseName: 'concurrent_remove',
        center: { x: 50, y: 64, z: 50 },
        utilities: [
          { kind: 'crafting_table', position: { x: 50, y: 64, z: 50 } },
          { kind: 'furnace', position: { x: 51, y: 64, z: 50 } },
        ],
        pinned: true,
      });
      let remBPending = null;
      hookOnUpsert = async (key) => {
        if (key.includes('concurrent_remove')) {
          hookOnUpsert = null;
          // Fire-and-forget 启动 Call2（同步剪除 B 后排队等 Call1 释放写链），切勿在 upsert 钩子内 await 以免互等死锁
          remBPending = r2Ledger.removeBaseUtility({ x: 51, y: 64, z: 50 }, 'furnace');
        }
      };
      await r2Ledger.removeBaseUtility({ x: 50, y: 64, z: 50 }, 'crafting_table');
      hookOnUpsert = null;
      assert.ok(remBPending !== null, 'upsert 期间应已触发并发 Call2 剪除');
      assert.equal(
        r2Ledger.isFixedBaseUtility({ x: 51, y: 64, z: 50 }, 'furnace'),
        false,
        'Call1 upsert 完成后绝不能把已被 Call2 同步删除的 B 短暂复活到内存',
      );
      await remBPending;
      assert.equal(r2Ledger.isFixedBaseUtility({ x: 50, y: 64, z: 50 }, 'crafting_table'), false);
      assert.equal(r2Ledger.isFixedBaseUtility({ x: 51, y: 64, z: 50 }, 'furnace'), false);
    });

    // ---------------------------------------------------------------------
    // 10. 批 4 松绑：SelfPlaced 16384、自然演化匹配、善意交互与 reclaimUtility 扩充
    // ---------------------------------------------------------------------
    await test('10. 批 4 松绑：SelfPlaced 16384 容量、自然演化匹配、善意物品交互与 reclaimUtility 扩充', async () => {
      assert.equal(MAX_SELF_PLACED_PER_WORLD, 16384);
      assert.equal(isNaturallyEvolvedBlockMatch('dirt', 'grass_block'), true);
      assert.equal(isNaturallyEvolvedBlockMatch('copper_block', 'oxidized_copper_block'), true);
      assert.equal(isNaturallyEvolvedBlockMatch('red_concrete_powder', 'red_concrete'), true);
      assert.equal(isNaturallyEvolvedBlockMatch('dirt', 'stone'), false);

      const sup = new McSupervisor({});
      sup.recordSelfPlacedBlock({ x: 1, y: 64, z: 1 }, 'dirt');
      sup.recordSelfPlacedBlock({ x: 2, y: 64, z: 1 }, 'copper_block');
      assert.equal(sup.isSelfPlacedBlock({ x: 1, y: 64, z: 1 }, 'grass_block'), true);
      assert.equal(sup.isSelfPlacedBlock({ x: 1, y: 64, z: 1 }, 'farmland'), true);
      assert.equal(sup.isSelfPlacedBlock({ x: 2, y: 64, z: 1 }, 'oxidized_copper_block'), true);
      assert.equal(sup.isSelfPlacedBlock({ x: 1, y: 64, z: 1 }, 'stone'), false);

      const blocks = buildFlatWorldMap(-8, 8, -8, 8, 63);
      blocks.set(keyOf(2, 64, 0), makeBlock('oak_sign', 2, 64, 0));
      blocks.set(keyOf(2, 64, 1), makeBlock('cauldron', 2, 64, 1));
      blocks.set(keyOf(2, 64, 2), makeBlock('chest', 2, 64, 2));
      blocks.set(keyOf(-2, 64, 0), makeBlock('air', -2, 64, 0)); // self-placed stonecutter
      blocks.set(keyOf(-2, 64, 1), makeBlock('air', -2, 64, 1)); // self-placed fixed-base furnace
      blocks.set(keyOf(-2, 64, 2), makeBlock('furnace', -2, 64, 2)); // non-self-placed furnace

      const bot = makeWave3Bot({
        username: 'LooseBatch4Bot',
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks,
        items: [
          { name: 'glow_ink_sac', count: 2 },
          { name: 'water_bucket', count: 1 },
          { name: 'lava_bucket', count: 1 },
          { name: 'stonecutter', count: 1 },
          { name: 'furnace', count: 1 },
        ],
      });
      const conn = new McConnection(
        { host: '127.0.0.1', port: 25565, username: 'LooseBatch4Bot', offlineMode: true, viewDistance: 24 },
        async () => bot,
      );
      await conn.connect();
      const rt = makeTestRuntime('ent_batch4_mc30', 'LooseBatch4Bot', conn, runner, makeStore('batch4-mc30'), {
        autonomyRadiusBlocks: 32,
      });
      const probeCode = `
export const meta = {
  name: 'batch4_probe',
  description: 'probe useItemOnBlock and reclaimUtility',
  params: {
    op: { type: 'string', default: 'use' },
    x: { type: 'number', default: 0 },
    y: { type: 'number', default: 64 },
    z: { type: 'number', default: 0 },
    item: { type: 'string', default: '' },
    kind: { type: 'string', default: '' },
    allowFixedBase: { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
  },
};
export async function run(api, p) {
  if (p.op === 'place') {
    return await api.actions.place({ position: { x: p.x, y: p.y, z: p.z }, itemName: p.item });
  }
  if (p.op === 'reclaim') {
    return await api.actions.reclaimUtility({
      position: { x: p.x, y: p.y, z: p.z },
      ...(p.kind ? { kind: p.kind } : {}),
      ...(p.allowFixedBase ? { allowFixedBase: true } : {}),
      ...(p.force ? { force: true } : {}),
    });
  }
  return await api.actions.useItemOnBlock({ position: { x: p.x, y: p.y, z: p.z }, itemName: p.item });
}
`;
      assert.equal((await rt.replaceBehavior('batch4_probe', probeCode)).ok, true);
      try {
        // 他人告示牌默认拦截并提示 ignoreDanger: true，放行 cauldron 善意交互，仍拦 lava_bucket，传 ignoreDanger: true 后统一放行
        const signBlocked = await runBehaviorAndWait(rt, 'batch4_probe', { op: 'use', x: 2, y: 64, z: 0, item: 'glow_ink_sac' });
        assert.equal(signBlocked.output.ok, false);
        assert.equal(signBlocked.output.reason, 'protected_player_structure');
        assert.ok(String(signBlocked.output.detail ?? '').includes('ignoreDanger: true'));
        const signUse = await runBehaviorAndWait(rt, 'batch4_probe', { op: 'use', x: 2, y: 64, z: 0, item: 'glow_ink_sac' }, 10_000, { ignoreDanger: true });
        assert.equal(signUse.output.ok, true, `ignoreDanger: true 时 glow_ink_sac 对他人 oak_sign 应放行: ${JSON.stringify(signUse)}`);
        const cauldronUse = await runBehaviorAndWait(rt, 'batch4_probe', { op: 'use', x: 2, y: 64, z: 1, item: 'water_bucket' });
        assert.equal(cauldronUse.output.ok, true, `water_bucket 对 cauldron 应放行: ${JSON.stringify(cauldronUse)}`);
        const lavaReject = await runBehaviorAndWait(rt, 'batch4_probe', { op: 'use', x: 2, y: 64, z: 2, item: 'lava_bucket' });
        assert.equal(lavaReject.output.ok, false);
        assert.equal(lavaReject.output.reason, 'protected_player_structure');
        assert.ok(String(lavaReject.output.detail ?? '').includes('ignoreDanger: true'));

        // reclaimUtility 支持 stonecutter、统一 ignoreDanger: true 放行固定基地与非自放工作站（Worker 传旧字段不得自提权）
        await runBehaviorAndWait(rt, 'batch4_probe', { op: 'place', x: -2, y: 64, z: 0, item: 'stonecutter' });
        await runBehaviorAndWait(rt, 'batch4_probe', { op: 'place', x: -2, y: 64, z: 1, item: 'furnace' });
        await rt.recordBaseWorkshop({
          baseName: 'batch4_base',
          center: { x: -2, y: 64, z: 1 },
          utilities: [{ kind: 'furnace', position: { x: -2, y: 64, z: 1 } }],
          pinned: true,
        });
        const recStonecutter = await runBehaviorAndWait(rt, 'batch4_probe', { op: 'reclaim', x: -2, y: 64, z: 0, kind: 'stonecutter' });
        assert.equal(recStonecutter.output.ok, true, `reclaimUtility 应支持回收自放 stonecutter: ${JSON.stringify(recStonecutter)}`);
        const recFixedDefault = await runBehaviorAndWait(rt, 'batch4_probe', { op: 'reclaim', x: -2, y: 64, z: 1, kind: 'furnace', allowFixedBase: true, force: true });
        assert.equal(recFixedDefault.output.reason, 'fixed_base_utility_protected');
        assert.ok(String(recFixedDefault.output.detail ?? '').includes('ignoreDanger: true'));
        const recFixedAllowed = await runBehaviorAndWait(rt, 'batch4_probe', {
          op: 'reclaim',
          x: -2,
          y: 64,
          z: 1,
          kind: 'furnace',
        }, 10_000, { ignoreDanger: true });
        assert.equal(recFixedAllowed.output.ok, true, `ignoreDanger: true 应允许回收自放固定基地炉: ${JSON.stringify(recFixedAllowed)}`);
        const recNonSelfBlocked = await runBehaviorAndWait(rt, 'batch4_probe', {
          op: 'reclaim',
          x: -2,
          y: 64,
          z: 2,
          kind: 'furnace',
          allowFixedBase: true,
          force: true,
        });
        assert.equal(recNonSelfBlocked.output.reason, 'fixed_base_utility_protected');
        const recNonSelfIgnored = await runBehaviorAndWait(rt, 'batch4_probe', {
          op: 'reclaim',
          x: -2,
          y: 64,
          z: 2,
          kind: 'furnace',
        }, 10_000, { ignoreDanger: true });
        assert.equal(recNonSelfIgnored.output.ok, true, `ignoreDanger: true 应允许回收非自放工作站: ${JSON.stringify(recNonSelfIgnored)}`);

        // 盲审 P1 修复：WorldLedger.removeBaseUtility 在未 hydrate 前调用仍须写回 WorldNotesBridge
        const preHydrateStore = new Map();
        const fpPre = computeWorldFingerprint({
          host: '127.0.0.1',
          port: 25565,
          hashedSeed: 'pre-hydrate-seed',
          spawnPoint: { x: 0, y: 64, z: 0 },
        });
        preHydrateStore.set(`mc:base:${fpPre.fp10}:overworld:camp`, {
          key: `mc:base:${fpPre.fp10}:overworld:camp`,
          value: JSON.stringify({
            baseName: 'camp',
            center: { x: 10, y: 64, z: 10 },
            utilities: [{ kind: 'furnace', position: { x: 10, y: 64, z: 10 } }],
            dimension: 'overworld',
          }),
          pinned: true,
          tags: ['base', 'workshop', fpPre.fp10],
          updatedAtMs: 1000,
        });
        let upsertCalls = 0;
        const preLedger = new WorldLedger({
          bridge: {
            async get(k) { return preHydrateStore.get(k) ?? null; },
            async upsert(inp) {
              upsertCalls += 1;
              const rec = { key: inp.key, value: inp.value, pinned: inp.pinned === true, tags: inp.tags ?? [], updatedAtMs: 2000 };
              preHydrateStore.set(inp.key, rec);
              return rec;
            },
            async remove(k) { return preHydrateStore.delete(k); },
            async query() { return [...preHydrateStore.values()]; },
          },
          fingerprint: fpPre,
          dimension: 'overworld',
          now: () => 2000,
        });
        const removedPre = await preLedger.removeBaseUtility({ x: 10, y: 64, z: 10 }, 'furnace');
        assert.equal(removedPre, true);
        assert.equal(upsertCalls, 1, '未 hydrate 前调用 removeBaseUtility 必须经 upsert 持久化删改');
        const reloadedCamp = JSON.parse(preHydrateStore.get(`mc:base:${fpPre.fp10}:overworld:camp`).value);
        assert.equal(reloadedCamp.utilities.length, 0);
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    });

    await test('11. 带实心树叶树冠砍树全净回归：gather/dig_blocks/mine_visible_block 零浮空树顶、零残留树桩与 pillarScaffold 清叶守石', async () => {
      const addLeafCanopy = (blocks, cx, cz, yMin, yMax, leafName, radius = 2) => {
        for (let y = yMin; y <= yMax; y += 1) {
          const r = y >= yMax - 1 ? 1 : radius;
          for (let dx = -r; dx <= r; dx += 1) {
            for (let dz = -r; dz <= r; dz += 1) {
              const k = keyOf(cx + dx, y, cz + dz);
              if (!blocks.has(k)) {
                blocks.set(k, makeBlock(leafName, cx + dx, y, cz + dz));
              }
            }
          }
        }
      };

      const runScene = async (tag, setupFn, items, behaviorName, params, checkFn) => {
        const blocks = buildFlatWorldMap(-20, 20, -20, 20, 63);
        setupFn(blocks);
        const bot = makeWave3Bot({
          username: `LeafTree_${tag}`,
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks,
          items,
        });
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: `LeafTree_${tag}`, offlineMode: true, viewDistance: 24 },
          async () => bot,
        );
        await conn.connect();
        const rt = makeTestRuntime(`ent_leaftree_${tag}`, `LeafTree_${tag}`, conn, runner, makeStore(`leaftree-${tag}`), {
          autonomyRadiusBlocks: 40,
        });
        try {
          const out = await runBehaviorAndWait(rt, behaviorName, params, 15_000);
          await checkFn(out, bot, rt);
        } finally {
          await rt.dispose();
          await conn.disconnect();
        }
      };

      // 11a. gather + targetCount=4 (<6) 砍带低矮密叶冠的 7 格高白桦树（64..70）：默认整棵砍完、零浮空顶、零残留树桩
      await runScene(
        'gather_leafy_birch',
        (b) => {
          for (let y = 64; y <= 70; y += 1) b.set(keyOf(5, y, 0), makeBlock('birch_log', 5, y, 0));
          addLeafCanopy(b, 5, 0, 66, 71, 'birch_leaves', 2);
        },
        [{ name: 'iron_axe', count: 1 }, { name: 'dirt', count: 8 }],
        'gather',
        { blockName: 'birch_log', targetCount: 4, maxDistance: 12, autoUpgradeTools: false, autoCollectDrops: false },
        (out, bot) => {
          assert.equal(out.output?.ok, true, JSON.stringify(out));
          assert.equal(out.output?.gathered, 7, `targetCount=4 默认 finishTree:true 也应砍完全部 7 根白桦: ${JSON.stringify(out)}`);
          for (let y = 64; y <= 70; y += 1) {
            assert.equal(bot.blockAt(makeVec(5, y, 0))?.name, 'air', `白桦树干 (5,${y},0) 不得残留树顶或树桩`);
          }
          const logDigYs = bot._calls.dig.filter((d) => d.name === 'birch_log').map((d) => d.y);
          assert.equal(logDigYs[logDigYs.length - 1], 64, `应先用树桩垫脚再最后挖掉树桩 y=64: ${JSON.stringify(logDigYs)}`);
        },
      );

      // 11b. gather 砍带四周头顶树叶的 8 格高云杉（64..71）：全砍且脚手架零残留
      await runScene(
        'gather_leafy_spruce',
        (b) => {
          for (let y = 64; y <= 71; y += 1) b.set(keyOf(5, y, 0), makeBlock('spruce_log', 5, y, 0));
          addLeafCanopy(b, 5, 0, 66, 72, 'spruce_leaves', 2);
        },
        [{ name: 'iron_axe', count: 1 }, { name: 'dirt', count: 16 }],
        'gather',
        { blockName: 'spruce_log', targetCount: 8, maxDistance: 12, autoUpgradeTools: false, autoCollectDrops: false },
        (out, bot) => {
          assert.equal(out.output?.ok, true, JSON.stringify(out));
          assert.equal(out.output?.gathered, 8, `8 格密叶云杉必须全砍完: ${JSON.stringify(out)}`);
          for (let y = 64; y <= 71; y += 1) {
            assert.equal(bot.blockAt(makeVec(5, y, 0))?.name, 'air', `云杉 (5,${y},0) 不得残留浮空树顶或树桩`);
          }
          for (const p of bot._calls.placeBlock) {
            assert.equal(bot.blockAt(makeVec(p.x, p.y, p.z))?.name, 'air', `脚手架 (${p.x},${p.y},${p.z}) 必须全部拆收`);
          }
        },
      );

      // 11c. pillarScaffold(clearLeaves:true) 破头顶树叶不报 ceiling_blocked、遇实心石仍硬拒；dig(clearOccludingLeaves:true) 穿透树叶砍树干
      {
        const blocks = buildFlatWorldMap(-10, 10, -10, 10, 63);
        blocks.set(keyOf(0, 66, 0), makeBlock('spruce_leaves', 0, 66, 0));
        blocks.set(keyOf(0, 67, 0), makeBlock('spruce_leaves', 0, 67, 0));
        // 树叶完全包裹的侧枝原木 (2,67,0) + 对角线低枝叶 (1,66,0) 真实阻断眼位视线
        blocks.set(keyOf(2, 67, 0), makeBlock('oak_log', 2, 67, 0));
        blocks.set(keyOf(1, 66, 0), makeBlock('oak_leaves', 1, 66, 0));
        for (const [ox, oy, oz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
          blocks.set(keyOf(2 + ox, 67 + oy, 0 + oz), makeBlock('oak_leaves', 2 + ox, 67 + oy, 0 + oz));
        }
        const bot = makeWave3Bot({
          username: 'LeafTree_clear_probe',
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks,
          items: [{ name: 'dirt', count: 8 }, { name: 'iron_axe', count: 1 }, { name: 'iron_pickaxe', count: 1 }],
        });
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: 'LeafTree_clear_probe', offlineMode: true, viewDistance: 24 },
          async () => bot,
        );
        await conn.connect();
        const store = makeStore('leaftree-clear-probe');
        const rt = makeTestRuntime('ent_leaftree_clear_probe', 'LeafTree_clear_probe', conn, runner, store, {
          autonomyRadiusBlocks: 24,
        });
        try {
          assert.equal((await rt.replaceBehavior('leaf_clear_probe', `
            export const meta = { name: 'leaf_clear_probe', description: 'test', params: { op: { type: 'string' } } };
            export async function run(api, p) {
              if (p.op === 'pillar') return await api.actions.pillarScaffold({ count: 2, maxHeightDelta: 3, clearLeaves: true });
              if (p.op === 'dig_leaf_occluded') return await api.actions.dig({ position: { x: 2, y: 67, z: 0 }, blockName: 'oak_log', clearOccludingLeaves: true });
              if (p.op === 'pillar_stone') return await api.actions.pillarScaffold({ count: 1, maxHeightDelta: 3, clearLeaves: true });
              return { ok: false };
            }
          `)).ok, true);
          const digOccRes = await runBehaviorAndWait(rt, 'leaf_clear_probe', { op: 'dig_leaf_occluded' }, 8_000);
          assert.equal(digOccRes.output?.ok, true, `dig(clearOccludingLeaves:true) 应清掉挡视线树叶后砍下包裹原木: ${JSON.stringify(digOccRes)}`);
          assert.equal(bot.blockAt(makeVec(2, 67, 0))?.name, 'air', '被树叶包裹的原木 (2,67,0) 应成功砍掉');
          assert.ok(bot._calls.dig.some((d) => d.name === 'oak_leaves'), '应先自动破除遮挡视线的 oak_leaves');

          const pillarLeafRes = await runBehaviorAndWait(rt, 'leaf_clear_probe', { op: 'pillar' }, 8_000);
          assert.equal(pillarLeafRes.output?.ok, true, `pillarScaffold(clearLeaves:true) 应清理头顶树叶并成功垫高: ${JSON.stringify(pillarLeafRes)}`);
          assert.equal(pillarLeafRes.output?.heightGained, 2);
          assert.equal(bot.blockAt(makeVec(0, 66, 0))?.name, 'air');
          assert.equal(bot.blockAt(makeVec(0, 67, 0))?.name, 'air');

          // 头顶替换为实心 stone：即使 clearLeaves:true 也必须报 ceiling_blocked 且不破石
          blocks.set(keyOf(0, 68, 0), makeBlock('stone', 0, 68, 0));
          const stoneRes = await runBehaviorAndWait(rt, 'leaf_clear_probe', { op: 'pillar_stone' }, 8_000);
          assert.equal(stoneRes.output?.ok, false);
          assert.equal(stoneRes.output?.reason, 'ceiling_blocked', `头顶为实心 stone 时即使 clearLeaves:true 也必须报 ceiling_blocked: ${JSON.stringify(stoneRes)}`);
          assert.equal(bot.blockAt(makeVec(0, 68, 0))?.name, 'stone', '不得破坏头顶实心石头');
        } finally {
          await rt.dispose();
          await conn.disconnect();
        }
      }

      // 11d. dig_blocks 砍带密叶树冠的 7 格高橡木（64..70）：高处自底向上砍防自遮挡、下树桩后挖光树桩
      await runScene(
        'dig_blocks_leafy_oak',
        (b) => {
          for (let y = 64; y <= 70; y += 1) b.set(keyOf(5, y, 0), makeBlock('oak_log', 5, y, 0));
          addLeafCanopy(b, 5, 0, 66, 71, 'oak_leaves', 2);
        },
        [{ name: 'iron_axe', count: 1 }, { name: 'dirt', count: 8 }],
        'dig_blocks',
        { blockName: 'oak_log', count: 3, collectDrops: false },
        (out, bot) => {
          assert.equal(out.output?.ok, true, JSON.stringify(out));
          assert.equal(out.output?.dugCount, 7, `dig_blocks 应砍完全部 7 根密叶橡木: ${JSON.stringify(out)}`);
          for (let y = 64; y <= 70; y += 1) {
            assert.equal(bot.blockAt(makeVec(5, y, 0))?.name, 'air', `dig_blocks 橡木 (5,${y},0) 不得残留`);
          }
          const logDigYs = bot._calls.dig.filter((d) => d.name === 'oak_log').map((d) => d.y);
          assert.ok(logDigYs.indexOf(69) < logDigYs.indexOf(70), `高处树干应自底向上先砍 y=69 再砍 y=70: ${JSON.stringify(logDigYs)}`);
          assert.equal(logDigYs[logDigYs.length - 1], 64, `树桩 y=64 必须最后安全踩下后砍完: ${JSON.stringify(logDigYs)}`);
        },
      );

      // 11e. mine_visible_block 砍带密叶树冠的 8 格高白桦（64..71，需踏桩并搭脚手架）：先拆收脚手架再踩下挖净树桩，全树与脚手架零残留
      await runScene(
        'mine_visible_leafy_birch',
        (b) => {
          for (let y = 64; y <= 71; y += 1) b.set(keyOf(5, y, 0), makeBlock('birch_log', 5, y, 0));
          addLeafCanopy(b, 5, 0, 66, 72, 'birch_leaves', 2);
        },
        [{ name: 'iron_axe', count: 1 }, { name: 'dirt', count: 8 }],
        'mine_visible_block',
        { blockName: 'birch_log', count: 3, pickUpDrops: false },
        (out, bot) => {
          assert.equal(out.output?.ok, true, JSON.stringify(out));
          assert.equal(out.output?.minedCount, 8, `mine_visible_block 应砍完全部 8 根密叶白桦: ${JSON.stringify(out)}`);
          for (let y = 64; y <= 71; y += 1) {
            assert.equal(bot.blockAt(makeVec(5, y, 0))?.name, 'air', `mine_visible_block 白桦 (5,${y},0) 不得残留`);
          }
          for (const p of bot._calls.placeBlock) {
            assert.equal(bot.blockAt(makeVec(p.x, p.y, p.z))?.name, 'air', `mine_visible_block 脚手架 (${p.x},${p.y},${p.z}) 必须全部拆收`);
          }
        },
      );
    });
  } finally {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  console.log(`\nMC30 汇总：${passed}/${total} 通过，${failures.length} 失败`);
  if (failures.length > 0) {
    process.exit(1);
  }
}

const IS_MAIN_MODULE =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (IS_MAIN_MODULE) {
  await runAllTests();
}
