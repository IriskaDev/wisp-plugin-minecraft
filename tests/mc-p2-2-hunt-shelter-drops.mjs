/**
 * MC18 回归测试：P2-2 受控野生动物狩猎、forage 自给食物链、世界视野附近设施、
 * 雪层/草地/半砖/斜坡掉落物拾遗修复与黄昏临时庇护所（build_temp_shelter）。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLAY_PLAYBOOK_INDEX_MAX_CHARS } from '@wisp/play-api';

const DIST_DIR = new URL('../dist/', import.meta.url);

async function importDist(relPath) {
  return import(new URL(relPath, DIST_DIR).href);
}

const mcPluginModule = await importDist('index.js');
const {
  MC_TOOL_NAMES,
  BUILTIN_BEHAVIOR_NAMES,
  BUILTIN_MODE_NAMES,
  BUILTIN_TASK_NAMES,
  BUILTIN_BEHAVIOR_METAS,
  BEHAVIOR_API_REFERENCE,
  loadBuiltinBehaviors,
  MC_PLAYBOOK_PROVIDER,
  McConnection,
  McSupervisor,
  PerEntityHaltBarrier,
  WorkerScriptRunner,
  BehaviorScriptStore,
  CharacterRuntime,
  StaticValidator,
} = mcPluginModule;
const { McNarrativeTracker } = await importDist('perception/narrative.js');
const { McReflexChannels } = await importDist('reflex/channels.js');
const { SENSE_METHODS, ACTION_METHODS } = await importDist('sandbox/types.js');
const {
  WILD_FOOD_ANIMAL_NAMES,
  evaluateWildFoodCandidate,
  huntPassiveFood,
  inspectLivestockProtection,
  isCustomNamedEntity,
  isLeashedOrTamedEntity,
  isWildFoodAnimalName,
  scanWildFoodAnimals,
} = await importDist('primitives/hunting.js');
const { attackHostileEntity, findSafeSpotAround, hasClearWalkSight, isPositionEnclosedShelter } = await importDist('primitives/world.js');
const { inspectShelterArea } = await importDist('primitives/shelter.js');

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
  const props = { ...(opts.props ?? {}) };
  const emptyBB =
    name === 'air' ||
    name === 'cave_air' ||
    name === 'void_air' ||
    name === 'wheat' ||
    name === 'carrots' ||
    name === 'potatoes' ||
    name === 'beetroots' ||
    name === 'sweet_berry_bush' ||
    name === 'torch' ||
    name === 'wall_torch' ||
    name === 'soul_torch' ||
    name === 'soul_wall_torch' ||
    name === 'short_grass' ||
    name === 'snow' ||
    name === 'water' ||
    name === 'flowing_water' ||
    name === 'lava';
  return {
    name,
    diggable: name !== 'air' && name !== 'cave_air' && name !== 'bedrock',
    boundingBox: opts.boundingBox ?? (emptyBB ? 'empty' : 'block'),
    position: makeVec3(pos.x, pos.y, pos.z),
    getProperties: () => ({ ...props }),
    _setProp: (k, v) => {
      props[k] = v;
    },
    ...(opts.light !== undefined ? { light: opts.light } : {}),
    ...(opts.skyLight !== undefined ? { skyLight: opts.skyLight } : {}),
  };
}

function buildFlatWorldMap(xMin = -20, xMax = 20, zMin = -20, zMax = 20, floorY = 63, extra = {}) {
  const blocks = new Map();
  const key = (x, y, z) => `${x},${y},${z}`;
  for (let x = xMin; x <= xMax; x += 1) {
    for (let z = zMin; z <= zMax; z += 1) {
      blocks.set(
        key(x, floorY, z),
        makeBlock(extra.floorBlock ?? 'grass_block', { x, y: floorY, z }, {
          light: extra.defaultLight ?? 15,
          skyLight: extra.defaultSkyLight ?? 15,
        }),
      );
      for (let y = floorY + 1; y <= floorY + 5; y += 1) {
        blocks.set(
          key(x, y, z),
          makeBlock('air', { x, y, z }, {
            light: extra.defaultLight ?? 15,
            skyLight: extra.defaultSkyLight ?? 15,
          }),
        );
      }
    }
  }
  return blocks;
}

const REGISTRY_ITEM_IDS = {
  oak_log: 1,
  oak_planks: 2,
  crafting_table: 3,
  cobblestone: 4,
  furnace: 5,
  oak_door: 6,
  white_wool: 7,
  white_bed: 8,
  porkchop: 9,
  cooked_porkchop: 10,
  beef: 11,
  cooked_beef: 12,
  coal: 13,
  torch: 14,
  stone_sword: 15,
  stone_pickaxe: 16,
  wheat: 17,
  wheat_seeds: 18,
  dirt: 19,
  stick: 20,
  crimson_planks: 21,
  cooked_mutton: 22,
  bamboo_block: 23,
  bamboo_planks: 24,
  spruce_log: 25,
  spruce_planks: 26,
  spruce_door: 27,
  wooden_pickaxe: 28,
  snow_block: 29,
  crimson_door: 30,
  iron_pickaxe: 31,
};

function makeRegistry() {
  const itemsByName = {};
  const items = {};
  for (const [name, id] of Object.entries(REGISTRY_ITEM_IDS)) {
    itemsByName[name] = {
      id,
      name,
      stackSize: name.endsWith('_pickaxe') ? 1 : 64,
      ...(name === 'iron_pickaxe' ? { maxDurability: 250 } : {}),
    };
    items[id] = itemsByName[name];
  }
  const blocksByName = {
    crafting_table: { id: 101, name: 'crafting_table' },
    furnace: { id: 102, name: 'furnace' },
    oak_door: { id: 103, name: 'oak_door' },
    spruce_door: { id: 105, name: 'spruce_door' },
    crimson_door: { id: 106, name: 'crimson_door' },
    white_bed: { id: 104, name: 'white_bed' },
  };
  return { itemsByName, items, blocksByName };
}

function makeMockBot(options = {}) {
  const emitter = new EventEmitter();
  const state = {
    x: options.position?.x ?? 0.5,
    y: options.position?.y ?? 64,
    z: options.position?.z ?? 0.5,
    yaw: 0,
    pitch: 0,
    health: options.health ?? 20,
    food: options.food ?? 20,
    isAlive: true,
    onGround: true,
    isSleeping: false,
  };

  const blocks = options.blocks ?? buildFlatWorldMap();
  const invSlots = new Array(46).fill(null);
  const items = [];
  const nextFreeSlot = () => {
    for (let s = 9; s <= 44; s += 1) {
      if (invSlots[s] === null) return s;
    }
    return 9;
  };
  const addItem = (name, count) => {
    const id = REGISTRY_ITEM_IDS[name] ?? 900;
    const existing = items.find((i) => i.name === name);
    if (existing) {
      existing.count += count;
      return;
    }
    const slot = nextFreeSlot();
    const entry = { name, count, type: id, slot };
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
    const slot = it.slot ?? nextFreeSlot();
    const id = it.type ?? REGISTRY_ITEM_IDS[it.name] ?? 900;
    const entry = {
      name: it.name,
      count: it.count ?? 1,
      type: id,
      slot,
      ...(typeof it.durabilityUsed === 'number' ? { durabilityUsed: it.durabilityUsed } : {}),
      ...(typeof it.maxDurability === 'number' ? { maxDurability: it.maxDurability } : {}),
      ...(Array.isArray(it.enchants) ? { enchants: it.enchants } : {}),
    };
    items.push(entry);
    invSlots[slot] = entry;
  }

  let heldItem = options.heldItem ?? null;
  let currentWindow = null;
  const entities = { ...(options.entities ?? {}) };
  const furnaceStates = new Map();
  let nextEntityId = 500;
  const key = (x, y, z) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;

  const calls = {
    attack: [],
    equip: [],
    dig: [],
    placeBlock: [],
    craft: [],
    sleep: [],
    consume: [],
    openFurnace: [],
    activateBlock: [],
    moves: [],
  };

  const registry = makeRegistry();

  const bot = {
    username: options.username ?? 'p2_bot',
    isAlive: true,
    physics: { gravity: true },
    players: {},
    entities,
    registry,
    get currentWindow() { return currentWindow; },
    entity: {
      id: 999,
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
      get onGround() { return state.onGround; },
    },
    get health() { return state.health; },
    set health(v) { state.health = v; },
    get food() { return state.food; },
    set food(v) { state.food = v; },
    get heldItem() { return heldItem; },
    get isSleeping() { return state.isSleeping; },
    time: { timeOfDay: options.timeOfDay ?? 6000, day: 1 },
    game: { dimension: 'overworld' },
    isRaining: options.isRaining ?? false,
    thunderState: options.thunderState ?? 0,
    inventory: {
      slots: invSlots,
      inventoryStart: 9,
      inventoryEnd: 45,
      emptySlotCount: () => Math.max(0, 36 - items.length),
      items: () => items.map((i) => ({ ...i })),
    },
    _addItem: addItem,
    _removeItem: removeItem,
    _setFood: (f) => { state.food = f; },
    blockAt(vec) {
      return blocks.get(key(vec.x, vec.y, vec.z)) ?? null;
    },
    entityById(id) {
      return entities[String(id)] ?? null;
    },
    itemByName(name) {
      return items.find((i) => i.name === name && i.count > 0) ?? null;
    },
    async lookAt(vec) {
      state.yaw = Math.atan2(-(vec.x - state.x), -(vec.z - state.z));
    },
    async look(yaw, pitch) {
      state.yaw = yaw;
      state.pitch = pitch;
    },
    async equip(item, dest) {
      calls.equip.push({ name: item?.name ?? null, dest });
      if (dest === 'hand') heldItem = item;
    },
    async consume() {
      const foodName = heldItem?.name ?? '';
      calls.consume.push({ name: foodName });
      if (foodName) {
        removeItem(foodName, 1);
        state.food = Math.min(20, state.food + 8);
        if (!items.some((i) => i.name === foodName)) heldItem = null;
      }
    },
    async attack(target) {
      const ent = entities[String(target?.id)] ?? target;
      calls.attack.push({ id: ent?.id ?? null, name: ent?.name ?? null });
      if (!ent || ent.invulnerable === true) return;
      const dmg = heldItem?.name === 'stone_sword' ? 6 : 4;
      let remainingHp = 0;
      if (typeof ent.health === 'number') {
        ent.health -= dmg;
        remainingHp = ent.health;
      } else if (ent.metadata && typeof ent.metadata[9] === 'number') {
        ent.metadata[9] -= dmg;
        remainingHp = ent.metadata[9];
      } else {
        ent.health = 0;
      }
      if (remainingHp <= 0) {
        delete entities[String(ent.id)];
        if (typeof options.onKillDrop === 'function') {
          const dropSpec = options.onKillDrop(ent);
          if (dropSpec) {
            const eid = nextEntityId++;
            entities[String(eid)] = {
              id: eid,
              name: 'item',
              type: 'object',
              itemName: dropSpec.itemName,
              itemCount: dropSpec.count ?? 1,
              position: { x: ent.position.x, y: ent.position.y, z: ent.position.z },
            };
          }
        }
      }
    },
    async dig(blk) {
      calls.dig.push({ name: blk.name, pos: { x: blk.position.x, y: blk.position.y, z: blk.position.z } });
      if (blk.name === 'stone' || blk.name === 'cobblestone') {
        addItem('cobblestone', 1);
      } else if (blk.name === 'wheat') {
        addItem('wheat', 1);
        addItem('wheat_seeds', 1);
      }
      blocks.set(
        key(blk.position.x, blk.position.y, blk.position.z),
        makeBlock('air', blk.position, { light: blk.light ?? 12, skyLight: blk.skyLight ?? 15 }),
      );
      if (blk.name && blk.name.endsWith('_bed')) {
        const bp = blk.getProperties?.();
        const dirMap = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };
        const vec = dirMap[bp?.facing];
        if (vec && (bp?.part === 'foot' || bp?.part === 'head')) {
          const sign = bp.part === 'foot' ? 1 : -1;
          const px = blk.position.x + vec[0] * sign;
          const pz = blk.position.z + vec[1] * sign;
          blocks.set(key(px, blk.position.y, pz), makeBlock('air', { x: px, y: blk.position.y, z: pz }));
        }
      }
      if (blk.name && blk.name.endsWith('_door')) {
        const bp = blk.getProperties?.();
        const dy = bp?.half === 'upper' ? -1 : 1;
        const paired = blocks.get(key(blk.position.x, blk.position.y + dy, blk.position.z));
        if (paired && paired.name === blk.name) {
          blocks.set(
            key(blk.position.x, blk.position.y + dy, blk.position.z),
            makeBlock('air', { x: blk.position.x, y: blk.position.y + dy, z: blk.position.z }),
          );
        }
      }
    },
    async placeBlock(refBlock, faceVector) {
      const dest = {
        x: Math.floor(refBlock.position.x + faceVector.x),
        y: Math.floor(refBlock.position.y + faceVector.y),
        z: Math.floor(refBlock.position.z + faceVector.z),
      };
      const itemName = heldItem?.name ?? 'cobblestone';
      const placedName =
        itemName === 'torch' && faceVector.y === 0
          ? 'wall_torch'
          : itemName === 'wheat_seeds'
            ? 'wheat'
            : itemName;
      let bedFacing = 'east';
      let bedHeadDx = 1;
      let bedHeadDz = 0;
      if (placedName.endsWith('_bed') && options.enforceBedHeadDirection === true) {
        const vx = dest.x + 0.5 - state.x;
        const vz = dest.z + 0.5 - state.z;
        if (Math.abs(vx) >= Math.abs(vz)) {
          bedFacing = vx >= 0 ? 'east' : 'west';
          bedHeadDx = vx >= 0 ? 1 : -1;
          bedHeadDz = 0;
        } else {
          bedFacing = vz >= 0 ? 'south' : 'north';
          bedHeadDx = 0;
          bedHeadDz = vz >= 0 ? 1 : -1;
        }
        const headBlk = blocks.get(key(dest.x + bedHeadDx, dest.y, dest.z + bedHeadDz));
        const headIsAir = Boolean(headBlk && (headBlk.name === 'air' || headBlk.name === 'cave_air' || headBlk.name === 'void_air'));
        if (!headIsAir) {
          throw new Error('bed_head_blocked');
        }
      }
      calls.placeBlock.push({ itemName, placedName, dest });
      removeItem(itemName, 1);
      if (!items.some((i) => i.name === itemName)) heldItem = null;
      blocks.set(
        key(dest.x, dest.y, dest.z),
        makeBlock(placedName, dest, {
          props:
            placedName === 'wheat'
              ? { age: 0 }
              : placedName.endsWith('_door')
                ? { open: false, half: 'lower' }
                : placedName.endsWith('_bed')
                  ? { part: 'foot', facing: bedFacing, occupied: false }
                  : {},
          light: placedName.includes('torch') ? 14 : 8,
          skyLight: 15,
        }),
      );
      if (placedName.endsWith('_door')) {
        blocks.set(
          key(dest.x, dest.y + 1, dest.z),
          makeBlock(placedName, { x: dest.x, y: dest.y + 1, z: dest.z }, {
            props: { open: false, half: 'upper' },
            light: 8,
            skyLight: 15,
          }),
        );
      }
      if (placedName.endsWith('_bed')) {
        blocks.set(
          key(dest.x + bedHeadDx, dest.y, dest.z + bedHeadDz),
          makeBlock(placedName, { x: dest.x + bedHeadDx, y: dest.y, z: dest.z + bedHeadDz }, {
            props: { part: 'head', facing: bedFacing, occupied: false },
            light: 8,
            skyLight: 15,
          }),
        );
      }
    },
    recipesFor(itemType, _meta, _minCount, craftingTable) {
      const hasTable = Boolean(craftingTable);
      const countOf = (n) => items.filter((i) => i.name === n).reduce((s, i) => s + i.count, 0);
      if (itemType === REGISTRY_ITEM_IDS.oak_planks && countOf('oak_log') >= 1) {
        return [{ result: { id: itemType, metadata: null, count: 4 }, delta: [], requiresTable: false }];
      }
      if (itemType === REGISTRY_ITEM_IDS.spruce_planks && countOf('spruce_log') >= 1) {
        return [{ result: { id: itemType, metadata: null, count: 4 }, delta: [], requiresTable: false }];
      }
      if (itemType === REGISTRY_ITEM_IDS.crafting_table) {
        if (countOf('oak_planks') >= 4) {
          return [{ result: { id: itemType, metadata: null, count: 1 }, delta: [{ id: REGISTRY_ITEM_IDS.oak_planks, metadata: null, count: -4 }], requiresTable: false }];
        }
        if (countOf('spruce_planks') >= 4) {
          return [{ result: { id: itemType, metadata: null, count: 1 }, delta: [{ id: REGISTRY_ITEM_IDS.spruce_planks, metadata: null, count: -4 }], requiresTable: false }];
        }
        if (countOf('crimson_planks') >= 4) {
          return [{ result: { id: itemType, metadata: null, count: 1 }, delta: [{ id: REGISTRY_ITEM_IDS.crimson_planks, metadata: null, count: -4 }], requiresTable: false }];
        }
      }
      if (itemType === REGISTRY_ITEM_IDS.furnace && hasTable && countOf('cobblestone') >= 8) {
        return [{ result: { id: itemType, metadata: null, count: 1 }, delta: [], requiresTable: true }];
      }
      if (itemType === REGISTRY_ITEM_IDS.oak_door && hasTable && countOf('oak_planks') >= 6) {
        return [{ result: { id: itemType, metadata: null, count: 3 }, delta: [], requiresTable: true }];
      }
      if (itemType === REGISTRY_ITEM_IDS.spruce_door && hasTable && countOf('spruce_planks') >= 6) {
        return [{ result: { id: itemType, metadata: null, count: 3 }, delta: [], requiresTable: true }];
      }
      if (itemType === REGISTRY_ITEM_IDS.crimson_door && hasTable && countOf('crimson_planks') >= 6) {
        return [{ result: { id: itemType, metadata: null, count: 3 }, delta: [], requiresTable: true }];
      }
      if (itemType === REGISTRY_ITEM_IDS.white_bed && hasTable && countOf('white_wool') >= 3 && countOf('oak_planks') >= 3) {
        return [{ result: { id: itemType, metadata: null, count: 1 }, delta: [], requiresTable: true }];
      }
      return [];
    },
    recipesAll(itemType) {
      const m = REGISTRY_ITEM_IDS;
      const all = {
        [m.oak_planks]: [{
          result: { id: m.oak_planks, metadata: null, count: 4 },
          delta: [{ id: m.oak_log, metadata: null, count: -1 }, { id: m.oak_planks, metadata: null, count: 4 }],
          requiresTable: false,
        }],
        [m.spruce_planks]: [{
          result: { id: m.spruce_planks, metadata: null, count: 4 },
          delta: [{ id: m.spruce_log, metadata: null, count: -1 }, { id: m.spruce_planks, metadata: null, count: 4 }],
          requiresTable: false,
        }],
        [m.crafting_table]: [
          {
            result: { id: m.crafting_table, metadata: null, count: 1 },
            delta: [{ id: m.oak_planks, metadata: null, count: -4 }, { id: m.crafting_table, metadata: null, count: 1 }],
            requiresTable: false,
          },
          {
            result: { id: m.crafting_table, metadata: null, count: 1 },
            delta: [{ id: m.spruce_planks, metadata: null, count: -4 }, { id: m.crafting_table, metadata: null, count: 1 }],
            requiresTable: false,
          },
          {
            result: { id: m.crafting_table, metadata: null, count: 1 },
            delta: [{ id: m.crimson_planks, metadata: null, count: -4 }, { id: m.crafting_table, metadata: null, count: 1 }],
            requiresTable: false,
          },
        ],
        [m.furnace]: [{
          result: { id: m.furnace, metadata: null, count: 1 },
          delta: [{ id: m.cobblestone, metadata: null, count: -8 }, { id: m.furnace, metadata: null, count: 1 }],
          requiresTable: true,
        }],
        [m.oak_door]: [{
          result: { id: m.oak_door, metadata: null, count: 3 },
          delta: [{ id: m.oak_planks, metadata: null, count: -6 }, { id: m.oak_door, metadata: null, count: 3 }],
          requiresTable: true,
        }],
        [m.spruce_door]: [{
          result: { id: m.spruce_door, metadata: null, count: 3 },
          delta: [{ id: m.spruce_planks, metadata: null, count: -6 }, { id: m.spruce_door, metadata: null, count: 3 }],
          requiresTable: true,
        }],
        [m.crimson_door]: [{
          result: { id: m.crimson_door, metadata: null, count: 3 },
          delta: [{ id: m.crimson_planks, metadata: null, count: -6 }, { id: m.crimson_door, metadata: null, count: 3 }],
          requiresTable: true,
        }],
        [m.white_bed]: [{
          result: { id: m.white_bed, metadata: null, count: 1 },
          delta: [
            { id: m.white_wool, metadata: null, count: -3 },
            { id: m.oak_planks, metadata: null, count: -3 },
            { id: m.white_bed, metadata: null, count: 1 },
          ],
          requiresTable: true,
        }],
      };
      return all[itemType] ?? [];
    },
    async craft(recipe, count = 1) {
      const id = recipe?.result?.id;
      const name = Object.entries(REGISTRY_ITEM_IDS).find(([, v]) => v === id)?.[0];
      calls.craft.push({ name, count });
      if (name === 'oak_planks') {
        removeItem('oak_log', count);
        addItem('oak_planks', count * 4);
      } else if (name === 'spruce_planks') {
        removeItem('spruce_log', count);
        addItem('spruce_planks', count * 4);
      } else if (name === 'crafting_table') {
        const useCrimson = recipe?.delta?.some((d) => d.id === REGISTRY_ITEM_IDS.crimson_planks && d.count < 0);
        const useSpruce = recipe?.delta?.some((d) => d.id === REGISTRY_ITEM_IDS.spruce_planks && d.count < 0)
          || (!useCrimson && items.filter((i) => i.name === 'oak_planks').reduce((s, i) => s + i.count, 0) < 4 * count && items.filter((i) => i.name === 'spruce_planks').reduce((s, i) => s + i.count, 0) >= 4 * count);
        removeItem(useCrimson ? 'crimson_planks' : (useSpruce ? 'spruce_planks' : 'oak_planks'), 4 * count);
        addItem('crafting_table', count);
      } else if (name === 'furnace') {
        removeItem('cobblestone', 8 * count);
        addItem('furnace', count);
      } else if (name === 'oak_door') {
        removeItem('oak_planks', 6 * count);
        addItem('oak_door', 3 * count);
      } else if (name === 'spruce_door') {
        removeItem('spruce_planks', 6 * count);
        addItem('spruce_door', 3 * count);
      } else if (name === 'crimson_door') {
        removeItem('crimson_planks', 6 * count);
        addItem('crimson_door', 3 * count);
      } else if (name === 'white_bed') {
        removeItem('white_wool', 3 * count);
        removeItem('oak_planks', 3 * count);
        addItem('white_bed', count);
      }
    },
    async openFurnace(blk) {
      const fKey = key(blk.position.x, blk.position.y, blk.position.z);
      calls.openFurnace.push({ pos: { x: blk.position.x, y: blk.position.y, z: blk.position.z } });
      if (!furnaceStates.has(fKey)) {
        furnaceStates.set(fKey, { input: null, fuel: null, output: null, timer: null });
      }
      const fState = furnaceStates.get(fKey);
      const smeltMap = {
        porkchop: 'cooked_porkchop',
        beef: 'cooked_beef',
        mutton: 'cooked_mutton',
        chicken: 'cooked_chicken',
        rabbit: 'cooked_rabbit',
        cod: 'cooked_cod',
        salmon: 'cooked_salmon',
      };
      const finishCook = () => {
        fState.timer = null;
        if (fState.input && fState.fuel && smeltMap[fState.input.name]) {
          const outName = smeltMap[fState.input.name];
          const qty = fState.input.count;
          fState.input = null;
          fState.output = { name: outName, count: qty, type: REGISTRY_ITEM_IDS[outName] ?? 950 };
        }
      };
      const tryInstantCook = () => {
        if (!(fState.input && fState.fuel && smeltMap[fState.input.name])) return;
        const delay = typeof options.smeltDelayMs === 'number' && options.smeltDelayMs > 0 ? options.smeltDelayMs : 0;
        if (delay > 0) {
          if (!fState.timer) {
            fState.timer = setTimeout(finishCook, delay);
          }
          return;
        }
        finishCook();
      };
      const win = {
        id: 77,
        type: 'minecraft:furnace',
        slots: invSlots,
        inventoryStart: 3,
        inventoryEnd: 39,
        get fuel() { return fState.timer ? 0.5 : 0; },
        get progress() { return fState.timer ? 0.45 : 0; },
        items: () => items.map((i) => ({ ...i })),
        inputItem: () => fState.input,
        fuelItem: () => fState.fuel,
        outputItem: () => fState.output,
        async putInput(itemType, _meta, count) {
          const name = registry.items[itemType]?.name;
          if (!name) return;
          const moved = removeItem(name, count);
          fState.input = { name, count: (fState.input?.count ?? 0) + moved, type: itemType };
          tryInstantCook();
        },
        async putFuel(itemType, _meta, count) {
          const name = registry.items[itemType]?.name;
          if (!name) return;
          const moved = removeItem(name, count);
          fState.fuel = { name, count: (fState.fuel?.count ?? 0) + moved, type: itemType };
          tryInstantCook();
        },
        async takeOutput() {
          if (!fState.output) return null;
          const out = { ...fState.output };
          addItem(out.name, out.count);
          fState.output = null;
          return out;
        },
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
    async activateBlock(blk) {
      calls.activateBlock.push({ name: blk.name, pos: blk.position });
      if (typeof blk._setProp === 'function') {
        const curOpen = blk.getProperties?.()?.open === true;
        blk._setProp('open', !curOpen);
      }
    },
    isABed(blk) {
      return Boolean(blk?.name && (blk.name === 'bed' || blk.name.endsWith('_bed')));
    },
    async sleep(blk) {
      calls.sleep.push({ name: blk.name, pos: blk.position });
      state.isSleeping = true;
    },
    async wake() {
      state.isSleeping = false;
    },
    pathfinder: {
      setMovements() {},
      stop() {},
      async goto(goal) {
        const gx = goal.x ?? state.x;
        const gz = goal.z ?? state.z;
        const tx = Number.isInteger(gx) ? gx + 0.5 : gx;
        const ty = goal.y ?? state.y;
        const tz = Number.isInteger(gz) ? gz + 0.5 : gz;
        calls.moves.push({ x: tx, y: ty, z: tz });
        state.x = tx;
        state.y = ty;
        state.z = tz;
        // Auto-pick drops landed closely after arrival
        for (const [eid, ent] of Object.entries(entities)) {
          if (ent?.name === 'item' && Math.hypot(ent.position.x - state.x, ent.position.z - state.z) <= 1.2) {
            addItem(ent.itemName ?? 'porkchop', ent.itemCount ?? 1);
            delete entities[eid];
          }
        }
      },
    },
    async waitForTicks() {},
    setControlState() {},
    clearControlStates() {},
    chat() {},
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter),
    quit() {},
    _calls: calls,
    _state: state,
    _blocks: blocks,
    _entities: entities,
  };
  return bot;
}

function makeAliveCtx() {
  return {
    checkAlive: () => ({ ok: true }),
    remainingMs: 15_000,
    now: Date.now(),
    entityId: 'ent_test',
  };
}

function makeTestRuntime(entityId, username, conn, runner, store, extra = {}) {
  return new CharacterRuntime({
    entityId,
    username,
    connection: conn,
    cerebellumBackend: null, // makeMockBot 仅实现 pathfinder.goto 坐标步进
    haltBarrier: new PerEntityHaltBarrier(entityId),
    reflexChannels: new McReflexChannels(),
    narrative: new McNarrativeTracker(),
    scriptRunner: runner,
    scriptStore: store,
    defaultViewDistance: 16,
    speechMinIntervalMs: 0,
    behaviorTimeoutMs: 15_000,
    perceptionIntervalMs: 0,
    reflexIntervalMs: 0,
    damageCoalesceMs: 0,
    now: () => Date.now(),
    ...extra,
  });
}

// =========================================================================
// 1. hunting.ts 白名单与四重原生硬护栏验证（物理隔离 attackHostile）
// =========================================================================
await test('1. hunting.ts 严格白名单与核心保护护栏（隔离 attackHostile、拦非食物/命名/拴绳/围栏/棚内/半径，可选 minHp/creeperSafeDistance，maxKills<=64）', async () => {
  const blocks = buildFlatWorldMap(-20, 20, -20, 20, 63);
  // Build a fenced pen around (6, 64, 6) from x=4..8, z=4..8 with oak_fence & oak_fence_gate
  for (let x = 4; x <= 8; x += 1) {
    blocks.set(`${x},64,4`, makeBlock('oak_fence', { x, y: 64, z: 4 }));
    blocks.set(`${x},64,8`, makeBlock('oak_fence', { x, y: 64, z: 8 }));
  }
  for (let z = 4; z <= 8; z += 1) {
    blocks.set(`4,64,${z}`, makeBlock('oak_fence', { x: 4, y: 64, z }));
    blocks.set(`8,64,${z}`, makeBlock('oak_fence', { x: 8, y: 64, z }));
  }
  blocks.set('6,64,8', makeBlock('oak_fence_gate', { x: 6, y: 64, z: 8 }));

  // Build roofed barn around (-6, 64, 6)
  for (let x = -8; x <= -4; x += 1) {
    for (let z = 4; z <= 8; z += 1) {
      blocks.set(`${x},66,${z}`, makeBlock('oak_planks', { x, y: 66, z }));
    }
    blocks.set(`${x},64,4`, makeBlock('cobblestone_wall', { x, y: 64, z: 4 }));
    blocks.set(`${x},64,8`, makeBlock('cobblestone_wall', { x, y: 64, z: 8 }));
  }
  for (let z = 4; z <= 8; z += 1) {
    blocks.set(`-8,64,${z}`, makeBlock('cobblestone_wall', { x: -8, y: 64, z }));
    blocks.set(`-4,64,${z}`, makeBlock('oak_door', { x: -4, y: 64, z }));
  }

  const entities = {
    1: { id: 1, name: 'pig', displayName: 'Pig', type: 'animal', health: 10, position: { x: 1.5, y: 64, z: 0.5 } },
    2: { id: 2, name: 'cow', displayName: 'Cow', type: 'animal', health: 10, position: { x: 2.0, y: 64, z: 1.5 } },
    3: { id: 3, name: 'sheep', type: 'animal', health: 8, position: { x: -1.5, y: 64, z: 1.0 } },
    4: { id: 4, name: 'chicken', type: 'animal', health: 4, position: { x: 0.5, y: 64, z: -2.0 } },
    5: { id: 5, name: 'rabbit', type: 'animal', health: 3, position: { x: -2.0, y: 64, z: -1.5 } },
    6: { id: 6, name: 'salmon', type: 'water_creature', health: 3, position: { x: 2.5, y: 64, z: -1.5 } },
    7: { id: 7, name: 'cod', type: 'water_creature', health: 3, position: { x: 3.0, y: 64, z: 0.5 } },
    // Protected & blocked entities:
    10: { id: 10, name: 'player', username: 'Steve', type: 'player', position: { x: 1, y: 64, z: 1 } },
    11: { id: 11, name: 'villager', type: 'mob', position: { x: 1.5, y: 64, z: 1.5 } },
    12: { id: 12, name: 'wandering_trader', type: 'mob', position: { x: 2, y: 64, z: 2 } },
    13: { id: 13, name: 'iron_golem', type: 'mob', position: { x: 1, y: 64, z: 2 } },
    14: { id: 14, name: 'wolf', type: 'animal', position: { x: 2, y: 64, z: -1 } },
    15: { id: 15, name: 'horse', type: 'animal', position: { x: -2, y: 64, z: 1 } },
    16: { id: 16, name: 'cat', type: 'animal', position: { x: -1, y: 64, z: -2 } },
    17: { id: 17, name: 'llama', type: 'animal', position: { x: 1, y: 64, z: -2 } },
    18: { id: 18, name: 'fox', type: 'animal', position: { x: 2.2, y: 64, z: 0.5 } },
    19: { id: 19, name: 'pig', customName: 'Peppa', type: 'animal', position: { x: 1.5, y: 64, z: -1.5 } },
    20: { id: 20, name: 'cow', displayName: '小白牛', type: 'animal', position: { x: -1.5, y: 64, z: 2.0 } },
    21: { id: 21, name: 'sheep', leashed: true, leashHolder: 10, type: 'animal', position: { x: 2.5, y: 64, z: 2.0 } },
    22: { id: 22, name: 'rabbit', tamed: true, owner: 'Steve', type: 'animal', position: { x: -2.5, y: 64, z: 2.0 } },
    23: { id: 23, name: 'cow', type: 'animal', position: { x: 6, y: 64, z: 6 } }, // fenced pen
    24: { id: 24, name: 'sheep', type: 'animal', position: { x: -6, y: 64, z: 6 } }, // roofed barn
    25: { id: 25, name: 'pig', isBaby: true, type: 'animal', position: { x: 0.5, y: 64, z: 2.5 } },
  };

  const bot = makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks, entities });
  const ctx = makeAliveCtx();

  assert.equal(WILD_FOOD_ANIMAL_NAMES.size, 12);
  assert.equal(isWildFoodAnimalName('pig'), true);
  assert.equal(isWildFoodAnimalName('wolf'), false);
  assert.equal(isCustomNamedEntity(entities[19], 'pig'), true);
  assert.equal(isCustomNamedEntity(entities[1], 'pig'), false);
  assert.equal(isLeashedOrTamedEntity(entities[21]), true);
  assert.equal(isLeashedOrTamedEntity(entities[22]), true);
  assert.equal(inspectLivestockProtection(bot, entities[23].position).protected, true);
  assert.equal(inspectLivestockProtection(bot, entities[24].position).protected, true);

  const scan = scanWildFoodAnimals(bot, { maxDistance: 16 });
  const scannedSpecies = new Set(scan.animals.map((a) => a.species));
  assert.deepEqual(
    scannedSpecies,
    new Set(['pig', 'cow', 'sheep', 'chicken', 'rabbit', 'salmon', 'cod']),
    '只允许扫描出全部 7 种野生无主食物动物',
  );
  assert.equal(scan.blocked.protectedLivestock, 2, '栅栏与有屋顶家畜均应计入 protectedLivestock');
  assert.equal(scan.blocked.protectedOwnership, 5, '命名/拴绳/驯服/幼年应被拦下');
  assert.ok(scan.blocked.blockedSpeciesOrClass >= 8, '非白名单动物/村民/玩家应被拦下');

  // Direct targeted hunt checks on protected entities
  assert.equal((await huntPassiveFood(bot)({ handle: '19' }, ctx)).reason, 'protected_ownership');
  assert.equal((await huntPassiveFood(bot)({ handle: '20' }, ctx)).reason, 'protected_ownership');
  assert.equal((await huntPassiveFood(bot)({ handle: '21' }, ctx)).reason, 'protected_ownership');
  assert.equal((await huntPassiveFood(bot)({ handle: '23' }, ctx)).reason, 'protected_livestock');
  assert.equal((await huntPassiveFood(bot)({ handle: '24' }, ctx)).reason, 'protected_livestock');
  assert.equal((await huntPassiveFood(bot)({ handle: '11' }, ctx)).reason, 'not_wild_food_animal');
  assert.equal((await huntPassiveFood(bot)({ handle: '10' }, ctx)).reason, 'blocked_entity_class');

  // attackHostile still strictly blocks passive wild pig
  assert.equal((await attackHostileEntity(bot)({ handle: '1' }, ctx)).outcome, 'failure');

  // checkWithinRadius blocks out-of-radius pig
  const radiusVerdict = evaluateWildFoodCandidate(bot, entities[1], {
    checkWithinRadius: () => ({ ok: false, detail: '超出半径' }),
  });
  assert.equal(radiusVerdict.allowed, false);
  assert.equal(radiusVerdict.reason, 'out_of_autonomy_radius');

  // Explicit creeperSafeDistance blocks huntPassiveFood; default (0) lets player decide
  bot._entities[90] = { id: 90, name: 'creeper', type: 'mob', position: { x: 4, y: 64, z: 0.5 } };
  const creeperOptIn = await huntPassiveFood(bot)({ maxKills: 2, creeperSafeDistance: 8 }, ctx);
  assert.equal(creeperOptIn.outcome, 'failure');
  assert.equal(creeperOptIn.reason, 'creeper_nearby');
  delete bot._entities[90];

  // Low HP blocks huntPassiveFood when explicit minHp > 0
  bot.health = 5;
  const lowHpRes = await huntPassiveFood(bot)({ maxKills: 2, minHp: 8 }, ctx);
  assert.equal(lowHpRes.outcome, 'failure');
  assert.equal(lowHpRes.reason, 'low_health');
  bot.health = 20;

  // Cap maxKills <= 64 even when caller requests 99
  const cappedRes = await huntPassiveFood(bot)({ maxKills: 99 }, ctx);
  assert.equal(cappedRes.outcome, 'success');
  assert.equal(cappedRes.output.maxKills, 64);
  assert.ok(cappedRes.output.killedCount >= 5, `单次上限放宽至 64，实际击杀 ${cappedRes.output.killedCount}`);
  assert.equal(Boolean(bot._entities[23]), true, '栅栏里的牛绝不能被击杀');
  assert.equal(Boolean(bot._entities[24]), true, '棚里的羊绝不能被击杀');
  assert.equal(Boolean(bot._entities[19]), true, '命名动物绝不能被击杀');

  // Interrupted check
  const interruptedRes = await huntPassiveFood(bot)(
    { maxKills: 2 },
    { ...ctx, checkAlive: () => ({ ok: false, reason: 'halted' }) },
  );
  assert.equal(interruptedRes.outcome, 'interrupted');

  // 1b. Realistic MC 1.21.1/mineflayer protocol ownership, metadata[9], enclosure edge cases & safety floors
  {
    const blocks1b = buildFlatWorldMap(-22, 17, -22, 22, 63);
    // Large 10x10 fenced pen (x=6..15, z=6..15) so center (11,64,11) is >4 blocks from fence wall
    for (let x = 6; x <= 15; x += 1) {
      blocks1b.set(`${x},64,6`, makeBlock('oak_fence', { x, y: 64, z: 6 }));
      blocks1b.set(`${x},64,15`, makeBlock('oak_fence', { x, y: 64, z: 15 }));
    }
    for (let z = 6; z <= 15; z += 1) {
      blocks1b.set(`6,64,${z}`, makeBlock('oak_fence', { x: 6, y: 64, z }));
      blocks1b.set(`15,64,${z}`, makeBlock('oak_fence', { x: 15, y: 64, z }));
    }
    // Sloped/0.9375 farmland pen around (-11, 64, 11) (x=-13..-9, z=9..13)
    for (let x = -13; x <= -9; x += 1) {
      for (let z = 9; z <= 13; z += 1) {
        blocks1b.set(`${x},63,${z}`, makeBlock('farmland', { x, y: 63, z }));
      }
      blocks1b.set(`${x},64,9`, makeBlock('oak_fence', { x, y: 64, z: 9 }));
      blocks1b.set(`${x},64,13`, makeBlock('oak_fence', { x, y: 64, z: 13 }));
    }
    for (let z = 9; z <= 13; z += 1) {
      blocks1b.set(`-13,64,${z}`, makeBlock('oak_fence', { x: -13, y: 64, z }));
      blocks1b.set(`-9,64,${z}`, makeBlock('oak_fence', { x: -9, y: 64, z }));
    }
    // iron_bars / glass_pane / oak_trapdoor enclosure around (-11, 64, -11)
    for (let x = -13; x <= -9; x += 1) {
      blocks1b.set(`${x},64,-13`, makeBlock('iron_bars', { x, y: 64, z: -13 }));
      blocks1b.set(`${x},64,-9`, makeBlock('glass_pane', { x, y: 64, z: -9 }));
    }
    for (let z = -13; z <= -9; z += 1) {
      blocks1b.set(`-13,64,${z}`, makeBlock('oak_trapdoor', { x: -13, y: 64, z }));
      blocks1b.set(`-9,64,${z}`, makeBlock('iron_bars', { x: -9, y: 64, z }));
    }
    // Solid opaque wall blocking visibility of animal behind x=0, z=-5
    for (let wx = -2; wx <= 2; wx += 1) {
      for (let wy = 64; wy <= 66; wy += 1) {
        blocks1b.set(`${wx},${wy},-5`, makeBlock('stone', { x: wx, y: wy, z: -5 }));
      }
    }

    const entities1b = {
      101: { id: 101, name: 'pig', type: 'animal', vehicle: { id: 999, name: 'boat' }, position: { x: 1.5, y: 64, z: 1 } },
      102: { id: 102, name: 'cow', type: 'animal', passengers: [{ id: 998, name: 'zombie' }], position: { x: -1.5, y: 64, z: 1 } },
      103: { id: 103, name: 'pig', type: 'animal', metadata: { 16: true }, position: { x: 2.0, y: 64, z: -1 } }, // baby via metadata[16]
      104: { id: 104, name: 'salmon', type: 'water_creature', metadata: { 16: true }, position: { x: -2.0, y: 64, z: -1 } }, // from_bucket
      105: { id: 105, name: 'pig', type: 'animal', metadata: { 17: true }, position: { x: 2.5, y: 64, z: 0 } }, // saddled pig
      106: {
        id: 106,
        name: 'cow',
        type: 'animal',
        customName: { type: 'compound', value: { text: { type: 'string', value: 'Lucky' } } },
        position: { x: 1.0, y: 64, z: 2.5 },
      },
      107: {
        id: 107,
        name: 'sheep',
        type: 'animal',
        getCustomName: () => 'Bella',
        position: { x: -1.0, y: 64, z: 2.5 },
      },
      108: { id: 108, name: 'cow', type: 'animal', position: { x: 11, y: 64, z: 11 } }, // 10x10 pen center
      109: { id: 109, name: 'cow', type: 'animal', position: { x: -11, y: 63.9375, z: 11 } }, // farmland 0.9375 height
      110: { id: 110, name: 'sheep', type: 'animal', position: { x: -11, y: 64, z: -11 } }, // iron_bars/glass/trapdoor pen
      111: { id: 111, name: 'pig', type: 'animal', position: { x: 16.5, y: 64, z: 0.5 } }, // touches unloaded chunk x>=18
      112: { id: 112, name: 'pig', type: 'animal', position: { x: 0.5, y: 64, z: -8.5 } }, // occluded behind stone wall
      113: { id: 113, name: 'pig', type: 'animal', metadata: { 9: 6 }, position: { x: 3.0, y: 64, z: 0.5 } }, // metadata[9] health only
      114: { id: 114, name: 'pig', type: 'animal', invulnerable: true, health: 10, position: { x: -3.0, y: 64, z: 0.5 } }, // stall guard
    };

    const bot1b = makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: blocks1b, entities: entities1b });
    assert.equal(isLeashedOrTamedEntity(entities1b[101]), true, 'vehicle 挂载应受保护');
    assert.equal(isLeashedOrTamedEntity(entities1b[102]), true, 'passengers 乘客应受保护');
    assert.equal(isLeashedOrTamedEntity(entities1b[103]), true, 'metadata[16] 幼年猪应受保护');
    assert.equal(isLeashedOrTamedEntity(entities1b[104]), true, 'metadata[16] 桶装鱼应受保护');
    assert.equal(isLeashedOrTamedEntity(entities1b[105]), true, 'metadata[17] 带鞍猪应受保护');
    assert.equal(isCustomNamedEntity(entities1b[106], 'cow'), true, 'Compound NBT customName 应识别为命名动物');
    assert.equal(isCustomNamedEntity(entities1b[107], 'sheep'), true, 'getCustomName() 应识别为命名动物');

    assert.equal(inspectLivestockProtection(bot1b, entities1b[108].position).protected, true, '10x10 大围栏 BFS 应拦截');
    assert.equal(inspectLivestockProtection(bot1b, entities1b[109].position).protected, true, '0.9375 耕地高度围栏应拦截');
    assert.equal(inspectLivestockProtection(bot1b, entities1b[110].position).protected, true, '铁栏杆/玻璃板/活板门围栏应拦截');
    const unloadedCheck = inspectLivestockProtection(bot1b, entities1b[111].position);
    assert.equal(unloadedCheck.protected, true, '接触未加载区块应 fail-closed');
    assert.equal(unloadedCheck.detail, 'unloaded_enclosure_unknown');

    const scan1b = scanWildFoodAnimals(bot1b, { maxDistance: 20 });
    const ids1b = new Set(scan1b.animals.map((a) => a.handle));
    assert.equal(ids1b.has('112'), false, '墙后/地下盲区动物不得进入候选');
    assert.ok(scan1b.blocked.outOfSight >= 1, '遮挡动物应统计入 blocked.outOfSight');
    assert.deepEqual(ids1b, new Set(['113', '114']), '仅暴露可直视的野生无主猪进入候选');

    // Default / low minHp lets AI evaluate harmless passive-animal risk herself; explicit minHp > 0 is still honored
    bot1b.health = 5;
    assert.equal((await huntPassiveFood(bot1b)({ maxKills: 1, minHp: 6 }, ctx)).reason, 'low_health');
    bot1b._entities[115] = { id: 115, name: 'sheep', type: 'animal', health: 8, position: { x: 2.0, y: 64, z: 0.5 } };
    const lowHpKill = await huntPassiveFood(bot1b)({ handle: '115', maxKills: 1 }, ctx);
    assert.equal(lowHpKill.outcome, 'success', '低血默认不应禁止狩猎无攻击力的羊，应由角色自行评估');
    assert.equal(Boolean(bot1b._entities[115]), false);
    bot1b.health = 20;

    bot1b._entities[190] = { id: 190, name: 'creeper', type: 'mob', position: { x: 2.5, y: 64, z: 0.5 } };
    assert.equal((await huntPassiveFood(bot1b)({ maxKills: 1, creeperSafeDistance: 3 }, ctx)).reason, 'creeper_nearby');
    delete bot1b._entities[190];

    // Kill metadata[9]: 6 pig (2 hits), verify finite stop on invulnerable pig 114 (no_damage_progress)
    const kill113 = await huntPassiveFood(bot1b)({ handle: '113', maxKills: 1 }, ctx);
    assert.equal(kill113.outcome, 'success', 'metadata[9] 血量猪应正常击杀');
    assert.equal(Boolean(bot1b._entities[113]), false);

    const stallRes = await huntPassiveFood(bot1b)({ handle: '114', maxKills: 1 }, ctx);
    assert.equal(stallRes.outcome, 'failure');
    assert.equal(stallRes.reason, 'attack_no_damage', '无伤目标应触发 attack_no_damage 停机而非无限挥刀');
    const stallSwings = bot1b._calls.attack.filter((a) => a.id === 114).length;
    assert.ok(stallSwings >= 2 && stallSwings <= 4, `连续 >=2 次无伤才中止，实挥刀 ${stallSwings} 次`);

    // MC 1.21.5+ entity.equipment saddle + transient no-damage tolerance + live 2.85m melee reach tighten
    {
      const eqPig = { id: 120, name: 'pig', type: 'animal', equipment: [null, null, null, null, null, null, { name: 'saddle' }], position: { x: 2.0, y: 64, z: 0.5 } };
      assert.equal(isLeashedOrTamedEntity(eqPig), true, 'MC 1.21.5+ equipment 槽鞍猪应受坐骑保护');
      bot1b._entities[120] = eqPig;
      assert.equal((await huntPassiveFood(bot1b)({ handle: '120', maxKills: 1 }, ctx)).reason, 'protected_ownership');
      delete bot1b._entities[120];

      // 1st swing knocks back without damage (invulnerable once), 2nd swing kills cleanly (tolerance >=2)
      let pig121Hits = 0;
      const moveCalls = [];
      const botReach = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: blocks1b,
        entities: {
          121: { id: 121, name: 'pig', type: 'animal', health: 4, position: { x: 3.7, y: 64, z: 0.5 } },
        },
      });
      const origAttack = botReach.attack.bind(botReach);
      botReach.attack = async (target) => {
        pig121Hits += 1;
        if (pig121Hits === 1) {
          botReach._calls.attack.push({ id: target?.id ?? null, name: target?.name ?? null });
          return;
        }
        return await origAttack(target);
      };
      const reachRes = await huntPassiveFood(botReach, {
        moveNear: async (pos, tolerance) => {
          moveCalls.push({ pos, tolerance });
          botReach._state.x = pos.x - 1.5;
          botReach._state.z = pos.z;
          return { ok: true };
        },
      })({ handle: '121', maxKills: 1 }, ctx);
      assert.equal(reachRes.outcome, 'success', '单次未命中后应允许继续攻击击杀，不应误判 attack_no_damage');
      assert.ok(moveCalls.length >= 1 && moveCalls[0].tolerance <= 2.0, '有 moveNear 钩子时应在 2.85m 外缩紧追击且 tolerance<=2.0');
    }

    // P1 #8: MC 1.21.5+ metadataKeys omitting 'saddle' (boost_time at idx 17) + Map / object / type-id entity.equipment
    {
      const blocksMeta = buildFlatWorldMap(-10, 10, -10, 10, 63);
      const botMeta = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: blocksMeta,
        entities: {
          130: { id: 130, name: 'pig', type: 'animal', health: 8, metadata: { 17: 1 }, position: { x: 2.0, y: 64, z: 0.5 } },
          131: { id: 131, name: 'pig', type: 'animal', health: 8, equipment: new Map([[0, null], [6, { name: 'saddle' }]]), position: { x: 2.5, y: 64, z: 0.5 } },
          132: { id: 132, name: 'pig', type: 'animal', health: 8, equipment: { saddle: true }, position: { x: 3.0, y: 64, z: 0.5 } },
          133: { id: 133, name: 'pig', type: 'animal', health: 8, equipment: [{ type: 777 }], position: { x: 3.5, y: 64, z: 0.5 } },
          134: { id: 134, name: 'pig', type: 'animal', health: 8, equipment: 'saddle', position: { x: 4.0, y: 64, z: 0.5 } },
        },
      });
      botMeta.registry.entitiesByName = {
        pig: { metadataKeys: ['flags', 'air_ticks', 'custom_name', 'boost_time'] },
      };
      botMeta.registry.items[777] = { id: 777, name: 'saddle', stackSize: 1 };
      const scanMeta = scanWildFoodAnimals(botMeta, { maxDistance: 10 });
      assert.deepEqual(
        scanMeta.animals.map((a) => a.handle),
        ['130'],
        'metadataKeys 不含 saddle 时 metadata[17](boost_time) 绝不可误判成有鞍，其余 Map/对象/type/string 鞍具必须全拦截',
      );
      assert.equal(isLeashedOrTamedEntity(botMeta._entities[130], 'pig', botMeta), false);
      assert.equal(isLeashedOrTamedEntity(botMeta._entities[131], 'pig', botMeta), true);
      assert.equal(isLeashedOrTamedEntity(botMeta._entities[132], 'pig', botMeta), true);
      assert.equal(isLeashedOrTamedEntity(botMeta._entities[133], 'pig', botMeta), true);
      assert.equal(isLeashedOrTamedEntity(botMeta._entities[134], 'pig', botMeta), true);
    }

    // P1 #4: hunting deadlineAt clamps late moveNear / attack / waitTicks cleanly within remaining budget
    {
      let moveTimeoutPassed = null;
      const botSlow = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: blocks1b,
        entities: { 140: { id: 140, name: 'pig', type: 'animal', health: 8, position: { x: 6.0, y: 64, z: 0.5 } } },
      });
      const tightCtx = { remainingMs: 500, now: Date.now(), checkAlive: () => ({ ok: true }) };
      const t0 = Date.now();
      const resSlow = await huntPassiveFood(botSlow, {
        moveNear: async (_pos, _tol, tmo) => {
          moveTimeoutPassed = tmo;
          await new Promise((r) => setTimeout(r, Math.min(tmo, 350)));
          return { ok: false, reason: 'timeout' };
        },
      })({ handle: '140', maxKills: 1 }, tightCtx);
      const elapsed = Date.now() - t0;
      assert.ok(moveTimeoutPassed !== null && moveTimeoutPassed <= 520, `late moveNear 超时须受 deadlineAt 钳制: ${moveTimeoutPassed}`);
      assert.ok(elapsed < 1000, `hunting 整体耗时须受 remainingMs 约束: ${elapsed}ms`);
      assert.equal(resSlow.outcome === 'failure' || resSlow.outcome === 'interrupted', true);

      // P2 #7: mid-fight atkBudget exhaustion inside lookAt/attack returns timeout without calling attack()
      const botAtkBudget = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: blocks1b,
        entities: { 141: { id: 141, name: 'pig', type: 'animal', health: 8, position: { x: 2.0, y: 64, z: 0.5 } } },
      });
      botAtkBudget.lookAt = async () => {
        await new Promise((r) => setTimeout(r, 220));
      };
      let budgetNow = 5000;
      const budgetStart = Date.now();
      const budgetCtx = {
        get remainingMs() {
          return Math.max(0, 260 - (Date.now() - budgetStart));
        },
        now: budgetNow,
        checkAlive: () => ({ ok: true }),
      };
      const atkBudgetRes = await huntPassiveFood(botAtkBudget)({ handle: '141', maxKills: 1 }, budgetCtx);
      assert.equal(atkBudgetRes.outcome, 'interrupted', `lookAt 耗尽剩余预算后应立即中止攻击: ${JSON.stringify(atkBudgetRes)}`);
      assert.equal(atkBudgetRes.reason, 'timeout');
      assert.equal(botAtkBudget._calls.attack.length, 0, '剩余预算 < 80ms 时绝不可再挥刀');
    }

    // P1 #9: Deterministic P1 reflex interruption mid-moveNear AND mid-attack (no health race)
    {
      const runWdScenario = async (phase) => {
        const tmpWd = mkdtempSync(join(tmpdir(), `mc18-hunt-wd-${phase}-`));
        try {
          const runnerWd = new WorkerScriptRunner();
          const storeWd = new BehaviorScriptStore({
            dataDir: join(tmpWd, 'scripts'),
            builtins: loadBuiltinBehaviors(),
            validator: runnerWd,
            apiReference: BEHAVIOR_API_REFERENCE,
          });
          await storeWd.replace(`ent_hunt_wd_${phase}`, 'look_around', `
            export const meta = { name: 'look_around', description: 'wd probe', params: {} };
            export async function run(api) {
              const r = await api.actions.huntPassiveFood({ handle: '250', maxKills: 1 });
              return { interruptedDuringWd: r };
            }
          `, 'reflex hunt guard test');
          const blocksWd = buildFlatWorldMap(-16, 16, -16, 16, 63);
          const pigPos = phase === 'move' ? { x: 6.0, y: 64, z: 0.5 } : { x: 1.5, y: 64, z: 0.5 };
          const botWd = makeMockBot({
            position: { x: 0.5, y: 64, z: 0.5 },
            blocks: blocksWd,
            entities: { 250: { id: 250, name: 'pig', type: 'animal', health: 20, position: pigPos } },
          });
          let enteredTargetPhase;
          const enteredP = new Promise((r) => { enteredTargetPhase = r; });
          let releaseTargetPhase;
          const releaseP = new Promise((r) => { releaseTargetPhase = r; });
          if (phase === 'move') {
            const origGoto = botWd.pathfinder.goto.bind(botWd.pathfinder);
            botWd.pathfinder.goto = async (goal) => {
              enteredTargetPhase();
              await Promise.race([releaseP, new Promise((r) => setTimeout(r, 1500))]);
              return await origGoto(goal);
            };
          } else {
            const origAttack = botWd.attack.bind(botWd);
            botWd.attack = async (target) => {
              enteredTargetPhase();
              await Promise.race([releaseP, new Promise((r) => setTimeout(r, 1500))]);
              return await origAttack(target);
            };
          }
          let fakeNow = 10_000;
          const connWd = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: `hunt_wd_${phase}` } }, async () => botWd);
          await connWd.connect();
          const rtWd = makeTestRuntime(`ent_hunt_wd_${phase}`, `hunt_wd_${phase}`, connWd, runnerWd, storeWd, {
            stuckTimeoutMs: 500,
            now: () => fakeNow,
          });
          try {
            const runRes = await rtWd.runBehavior('look_around', {});
            assert.equal(runRes.ok, true);
            await enteredP;
            const haltP = rtWd.halt('interrupt-hunt');
            releaseTargetPhase();
            await haltP;
            await waitFor(
              () => rtWd.getStatus().recentOutcomes.some((o) => o.runId === runRes.runId),
              4000,
              10,
            );
            const outcome = rtWd.getStatus().recentOutcomes.find((o) => o.runId === runRes.runId);
            assert.ok(outcome && (outcome.status === 'stopped' || outcome.status === 'aborted' || outcome.output?.interruptedDuringWd?.outcome === 'interrupted'), `${phase}: ${JSON.stringify(outcome)}`);
            if (phase === 'move') {
              assert.equal(botWd._calls.attack.length, 0, 'moveNear 阶段中断后绝不得继续挥刀');
            }
          } finally {
            releaseTargetPhase?.();
            await rtWd.dispose();
            await connWd.disconnect();
          }
        } finally {
          rmSync(tmpWd, { recursive: true, force: true });
        }
      };
      await runWdScenario('move');
      await runWdScenario('attack');
    }

    // CharacterRuntime huntPassiveFood bridge: autonomy radius block + multi-species ActionLogs even on partial run
    const tempRoot1b = mkdtempSync(join(tmpdir(), 'mc18-hunt-rt-'));
    try {
      const runner1b = new WorkerScriptRunner();
      const store1b = new BehaviorScriptStore({
        dataDir: join(tempRoot1b, 'scripts'),
        builtins: loadBuiltinBehaviors(),
        validator: runner1b,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const rep1b = await store1b.replace('ent_hunt_rt', 'look_around', `
        export const meta = { name: 'look_around', description: 'test', params: {} };
        export async function run(api) {
          const outOfRad = await api.actions.huntPassiveFood({ handle: '203', maxKills: 1 });
          const huntAll = await api.actions.huntPassiveFood({ maxKills: 3, maxDistance: 12 });
          return { outOfRad, huntAll };
        }
      `, 'mc18 test');
      assert.equal(rep1b.ok, true);
      const blocksRt = buildFlatWorldMap(-25, 25, -25, 25, 63);
      const entsRt = {
        201: { id: 201, name: 'pig', type: 'animal', health: 4, position: { x: 2.5, y: 64, z: 0.5 } },
        202: { id: 202, name: 'cow', type: 'animal', health: 4, position: { x: -2.5, y: 64, z: 0.5 } },
        203: { id: 203, name: 'sheep', type: 'animal', health: 4, position: { x: 14.5, y: 64, z: 0.5 } },
      };
      const botRt = makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: blocksRt, entities: entsRt });
      const connRt = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'hunt_rt' } }, async () => botRt);
      await connRt.connect();
      const logsRt = [];
      const rt1b = makeTestRuntime('ent_hunt_rt', 'hunt_rt', connRt, runner1b, store1b, {
        autonomyRadiusBlocks: 12,
        onActionRecord: (e) => logsRt.push(e),
      });
      try {
        const run = await rt1b.runBehavior('look_around', {});
        assert.equal(run.ok, true);
        await waitFor(() => rt1b.getStatus().recentOutcomes.some((o) => o.runId === run.runId), 8000);
        const out = rt1b.getStatus().recentOutcomes.find((o) => o.runId === run.runId);
        assert.equal(out.status, 'completed', JSON.stringify(out));
        assert.equal(out.output.outOfRad.reason, 'out_of_autonomy_radius', 'CharacterRuntime 桥接必须拦截越界狩猎');
        assert.equal(Boolean(botRt._entities[203]), true, '超出活动半径的羊绝不能被击杀');
        assert.ok(logsRt.some((l) => l.summary.includes('猪×1')), `应按物种汇总 ActionLog: ${JSON.stringify(logsRt.map((l) => l.summary))}`);
        assert.ok(logsRt.some((l) => l.summary.includes('牛×1')), `应按物种汇总 ActionLog: ${JSON.stringify(logsRt.map((l) => l.summary))}`);
      } finally {
        await rt1b.dispose();
        await connRt.disconnect();
      }
    } finally {
      rmSync(tempRoot1b, { recursive: true, force: true });
    }
  }
});

// =========================================================================
// 2. collect_drops.js 雪层/半砖/斜坡拾遗修复与延迟同步
// =========================================================================
await test('2. collect_drops.js 解决雪层/半砖延迟同步与受限单步侧移恢复，绝不误报 pickup_blocked 或死循环', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'mc18-drops-'));
  try {
    const runner = new WorkerScriptRunner();
    const builtins = loadBuiltinBehaviors();
    const collectScript = builtins.find((b) => b.name === 'collect_drops').code;

    // Case 2a: snow layer (y=64.125) delayed disappearance (~310ms > old 250ms wait) -> collected cleanly!
    {
      let dropPresent = true;
      let moveCalled = 0;
      const res = await runner.start(
        collectScript,
        { maxItems: 1, maxDistance: 10 },
        {
          sense: {
            inventory: () => ({ readable: true, emptySlots: 10, items: [] }),
            vitals: () => ({ health: 20, food: 20, position: { x: 2.5, y: 64, z: 0.5 } }),
            findEntity: (args) =>
              args?.kind === 'item' && dropPresent
                ? { found: true, handle: 'd_snow', name: 'item', itemName: 'porkchop', itemCount: 2, position: { x: 2.6, y: 64.125, z: 0.4 }, distance: 2.1 }
                : { found: false },
            observe: () => ({
              vitals: { health: 20, food: 20, position: { x: 2.5, y: 64, z: 0.5 } },
              entities: dropPresent
                ? [{ handle: 'd_snow', name: 'item', category: 'item', itemName: 'porkchop', itemCount: 2, position: { x: 2.6, y: 64.125, z: 0.4 } }]
                : [],
            }),
            findPlayer: () => ({ found: false }),
            findBlock: () => ({ found: false }),
          },
          actions: {
            moveNear: async (args) => {
              moveCalled += 1;
              assert.equal(args.position.y, 64, '雪层微浮高应归整到可行走落脚高度 64');
              setTimeout(() => {
                dropPresent = false;
              }, 310);
              return { ok: true, outcome: 'success' };
            },
            follow: async () => ({ ok: true }),
            lookAt: async () => ({ ok: true }),
            stepBack: async () => ({ ok: true }),
            dig: async () => ({ ok: true }),
            place: async () => ({ ok: true }),
            equip: async () => ({ ok: true }),
            stopMove: async () => ({ ok: true }),
          },
        },
        { timeoutMs: 8000 },
      ).done;
      assert.equal(res.status, 'completed');
      assert.equal(res.output.ok, true);
      assert.equal(res.output.collected, 1, '超过 250ms 的服务器拾遗同步延迟不应误报 pickup_blocked');
      assert.equal(moveCalled, 1);
    }

    // Case 2b: slab/slope edge arrival (1.1m away, inventory unchanged) -> single bounded lateral nudge picks up!
    {
      let dropPresent = true;
      let movePositions = [];
      let invItems = [];
      const res = await runner.start(
        collectScript,
        { maxItems: 1, maxDistance: 10 },
        {
          sense: {
            inventory: () => ({ readable: true, emptySlots: 10, items: invItems }),
            vitals: () => ({ health: 20, food: 20, position: { x: 3.1, y: 64, z: 0.5 } }),
            findEntity: (args) =>
              args?.kind === 'item' && dropPresent
                ? { found: true, handle: 'd_slab', name: 'item', itemName: 'beef', itemCount: 1, position: { x: 4.1, y: 64.5, z: 0.5 }, distance: 1.0 }
                : { found: false },
            observe: () => ({
              vitals: { health: 20, food: 20, position: { x: 3.1, y: 64, z: 0.5 } },
              entities: dropPresent
                ? [{ handle: 'd_slab', name: 'item', category: 'item', itemName: 'beef', itemCount: 1, position: { x: 4.1, y: 64.5, z: 0.5 } }]
                : [],
            }),
            findPlayer: () => ({ found: false }),
            findBlock: () => ({ found: false }),
          },
          actions: {
            moveNear: async (args) => {
              movePositions.push(args.position);
              if (movePositions.length === 2) {
                // Bounded 1-step lateral nudge completes pickup via inventory delta!
                dropPresent = false;
                invItems = [{ name: 'beef', count: 1 }];
              }
              return { ok: true, outcome: 'success' };
            },
            follow: async () => ({ ok: true }),
            lookAt: async () => ({ ok: true }),
            stepBack: async () => ({ ok: true }),
            dig: async () => ({ ok: true }),
            place: async () => ({ ok: true }),
            equip: async () => ({ ok: true }),
            stopMove: async () => ({ ok: true }),
          },
        },
        { timeoutMs: 8000 },
      ).done;
      assert.equal(res.status, 'completed');
      assert.equal(res.output.collected, 1, '单步侧向微调应成功完成半砖/斜坡掉落物拾取');
      assert.equal(movePositions.length, 2, '初始靠近 + 恰好 1 次单步微调');
      assert.ok(movePositions[1].x > 4.1, '微调点应沿朝向越过掉落物中心');
    }

    // Case 2c: Mixed-item allCount trap with non-teleport movement: picking unrelated dirt MUST NOT satisfy or blacklist target porkchop
    {
      let porkchopPresent = true;
      let dirtPresent = true;
      let botX = 0.5;
      let moveCalls = 0;
      const invItems = [];
      const res = await runner.start(
        collectScript,
        { itemName: 'porkchop', maxItems: 1, maxDistance: 10 },
        {
          sense: {
            inventory: () => ({ readable: true, emptySlots: 10, totalSlots: 36, usedSlots: invItems.length, items: invItems.map((x) => ({ ...x })) }),
            vitals: () => ({ health: 20, food: 20, position: { x: botX, y: 64, z: 0.5 } }),
            findEntity: (args) => {
              if (args?.kind !== 'item') return { found: false };
              if (porkchopPresent && (!args.name || args.name === 'porkchop')) {
                return { found: true, handle: 'd_pork', name: 'item', itemName: 'porkchop', itemCount: 2, position: { x: 4.1, y: 64, z: 0.5 }, distance: Math.abs(4.1 - botX) };
              }
              return { found: false };
            },
            observe: () => {
              const ents = [];
              if (dirtPresent) ents.push({ handle: 'd_dirt', name: 'item', category: 'item', itemName: 'dirt', itemCount: 1, position: { x: 2.0, y: 64, z: 0.5 } });
              if (porkchopPresent) ents.push({ handle: 'd_pork', name: 'item', category: 'item', itemName: 'porkchop', itemCount: 2, position: { x: 4.1, y: 64, z: 0.5 } });
              return { vitals: { health: 20, food: 20, position: { x: botX, y: 64, z: 0.5 } }, entities: ents };
            },
            findPlayer: () => ({ found: false }),
            findBlock: () => ({ found: false }),
            findSafeSpot: (args) => {
              const distFromAround = Math.hypot(4.5 - (args?.around?.x ?? 0), 0.5 - (args?.around?.z ?? 0));
              return distFromAround >= 1.0 && distFromAround <= (args?.maxRadius ?? 2.5)
                ? { found: true, position: { x: 4.5, y: 64, z: 0.5 } }
                : { found: false };
            },
          },
          actions: {
            moveNear: async (args) => {
              moveCalls += 1;
              if (moveCalls === 1) {
                // Non-teleport partial approach: stops short of porkchop and accidentally collects unrelated dirt
                botX = 2.9;
                if (dirtPresent) {
                  dirtPresent = false;
                  invItems.push({ name: 'dirt', count: 1 });
                }
              } else {
                // Nudge step reaches porkchop cleanly
                botX = args.position.x;
                porkchopPresent = false;
                invItems.push({ name: 'porkchop', count: 2 });
              }
              return { ok: true, outcome: 'success' };
            },
            follow: async () => ({ ok: true }),
            lookAt: async () => ({ ok: true }),
            stepBack: async () => ({ ok: true }),
            dig: async () => ({ ok: true }),
            place: async () => ({ ok: true }),
            equip: async () => ({ ok: true }),
            stopMove: async () => ({ ok: true }),
          },
        },
        { timeoutMs: 8000 },
      ).done;
      assert.equal(res.status, 'completed');
      assert.equal(res.output.collected, 1, '混入其它物品增量绝不能误判或拉黑真正目标 porkchop');
      assert.equal(porkchopPresent, false);
      assert.equal(moveCalls, 2);
    }

    // Case 2d: Full slots (emptySlots === 0) with stackable partial stack room -> still picks up porkchop
    {
      let dropPresent = true;
      const invItems = [{ name: 'porkchop', count: 4 }];
      const res = await runner.start(
        collectScript,
        { itemName: 'porkchop', maxItems: 1, maxDistance: 10 },
        {
          sense: {
            inventory: () => ({ readable: true, emptySlots: 0, totalSlots: 36, usedSlots: 36, items: invItems.map((x) => ({ ...x })) }),
            vitals: () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
            findEntity: (args) =>
              args?.kind === 'item' && dropPresent && (!args.name || args.name === 'porkchop')
                ? { found: true, handle: 'd_stack', name: 'item', itemName: 'porkchop', itemCount: 2, position: { x: 2.0, y: 64, z: 0.5 }, distance: 1.5 }
                : { found: false },
            observe: () => ({
              vitals: { health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } },
              entities: dropPresent ? [{ handle: 'd_stack', name: 'item', category: 'item', itemName: 'porkchop', itemCount: 2, position: { x: 2.0, y: 64, z: 0.5 } }] : [],
            }),
            findPlayer: () => ({ found: false }),
            findBlock: () => ({ found: false }),
          },
          actions: {
            moveNear: async () => {
              dropPresent = false;
              invItems[0].count += 2;
              return { ok: true, outcome: 'success' };
            },
            follow: async () => ({ ok: true }),
            lookAt: async () => ({ ok: true }),
            stepBack: async () => ({ ok: true }),
            dig: async () => ({ ok: true }),
            place: async () => ({ ok: true }),
            equip: async () => ({ ok: true }),
            stopMove: async () => ({ ok: true }),
          },
        },
        { timeoutMs: 8000 },
      ).done;
      assert.equal(res.status, 'completed');
      assert.equal(res.output.collected, 1, '空槽为 0 但存在未满堆叠同类物品时应继续拾取');
    }

    // Case 2e & 2f: 16-stack cap (ender_pearl full 16 vs 12) and split-stack 32+32=64 trap at emptySlots===0
    {
      const runStackCheck = async (itemName, invItems, dropCount) => {
        let dropPresent = true;
        let moveCount = 0;
        const out = await runner.start(
          collectScript,
          { itemName, maxItems: 1, maxDistance: 10 },
          {
            sense: {
              inventory: () => ({ readable: true, emptySlots: 0, totalSlots: 36, usedSlots: 36, items: invItems.map((x) => ({ ...x })) }),
              vitals: () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
              findEntity: (args) =>
                args?.kind === 'item' && dropPresent && (!args.name || args.name === itemName)
                  ? { found: true, handle: 'd_cap', name: 'item', itemName, itemCount: dropCount, position: { x: 2.0, y: 64, z: 0.5 }, distance: 1.5 }
                  : { found: false },
              observe: () => ({
                vitals: { health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } },
                entities: dropPresent ? [{ handle: 'd_cap', name: 'item', category: 'item', itemName, itemCount: dropCount, position: { x: 2.0, y: 64, z: 0.5 } }] : [],
              }),
              findPlayer: () => ({ found: false }),
              findBlock: () => ({ found: false }),
            },
            actions: {
              moveNear: async () => {
                moveCount += 1;
                dropPresent = false;
                invItems[0].count += dropCount;
                return { ok: true, outcome: 'success' };
              },
              follow: async () => ({ ok: true }),
              lookAt: async () => ({ ok: true }),
              stepBack: async () => ({ ok: true }),
              dig: async () => ({ ok: true }),
              place: async () => ({ ok: true }),
              equip: async () => ({ ok: true }),
              stopMove: async () => ({ ok: true }),
            },
          },
          { timeoutMs: 8000 },
        ).done;
        return { out, moveCount };
      };

      const pearlFull = await runStackCheck('ender_pearl', [{ name: 'ender_pearl', count: 16 }], 1);
      assert.equal(pearlFull.out.output.reason, 'inventory_full', '16 堆叠满槽 ender_pearl 不可误判为可叠入');
      assert.equal(pearlFull.moveCount, 0);

      const pearlTwoFull = await runStackCheck('ender_pearl', [{ name: 'ender_pearl', count: 16 }, { name: 'ender_pearl', count: 16 }], 1);
      assert.equal(pearlTwoFull.out.output.reason, 'inventory_full', '两满格 16+16=32 ender_pearl 不可受 %64 陷阱误判');

      const pearlRoom = await runStackCheck('ender_pearl', [{ name: 'ender_pearl', count: 12 }], 2);
      assert.equal(pearlRoom.out.output.collected, 1, '16 堆叠仍有余量应允许拾取');

      const porkSplit = await runStackCheck('porkchop', [{ name: 'porkchop', count: 32 }, { name: 'porkchop', count: 32 }], 2);
      assert.equal(porkSplit.out.output.collected, 1, '两组各 32 合计 64 仍有余量，不得因 %64===0 误报满包');
    }

    // Case 2g (P1 #1): End-to-end CharacterRuntime sense.inventory() partialSlotRooms on 32+32, 64+64, and 16-stack ender_pearl
    {
      const tmpCd = mkdtempSync(join(tmpdir(), 'mc18-cd-rt-'));
      try {
        const storeCd = new BehaviorScriptStore({
          dataDir: join(tmpCd, 'scripts'),
          builtins: loadBuiltinBehaviors(),
          validator: runner,
          apiReference: BEHAVIOR_API_REFERENCE,
        });
        const runRtCollect = async (tag, invList, dropName, dropCount) => {
          const blocksRt = buildFlatWorldMap(-10, 10, -10, 10, 63);
          const entitiesRt = {
            901: { id: 901, name: 'item', type: 'object', itemName: dropName, itemCount: dropCount, position: { x: 2.0, y: 64, z: 0.5 } },
          };
          const full36 = [...invList];
          let fillerIdx = 0;
          while (full36.length < 36) {
            full36.push({ name: `stone_slot_${fillerIdx++}`, count: 64, stackSize: 64 });
          }
          const botRt = makeMockBot({
            position: { x: 0.5, y: 64, z: 0.5 },
            blocks: blocksRt,
            entities: entitiesRt,
            items: full36,
          });
          const connRt = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: `cd_${tag}` } }, async () => botRt);
          await connRt.connect();
          const rtCd = makeTestRuntime(`ent_cd_${tag}`, `cd_${tag}`, connRt, runner, storeCd);
          try {
            const rCd = await rtCd.runBehavior('collect_drops', { itemName: dropName, maxItems: 1, maxDistance: 10 });
            assert.equal(rCd.ok, true);
            await waitFor(() => rtCd.getStatus().recentOutcomes.some((o) => o.runId === rCd.runId), 6000);
            return rtCd.getStatus().recentOutcomes.find((o) => o.runId === rCd.runId);
          } finally {
            await rtCd.dispose();
            await connRt.disconnect();
          }
        };

        const splitOk = await runRtCollect('split_room', [{ name: 'cobblestone', count: 32 }, { name: 'cobblestone', count: 32 }], 'cobblestone', 2);
        assert.equal(splitOk.output.collected, 1, `真实 sense.inventory partialSlotRooms 应识别 32+32 可叠入: ${JSON.stringify(splitOk)}`);

        const splitFull = await runRtCollect('split_full', [{ name: 'cobblestone', count: 64 }, { name: 'cobblestone', count: 64 }], 'cobblestone', 2);
        assert.equal(splitFull.output.reason, 'inventory_full', '两满组 64+64 无剩余槽容必须拒绝');

        const pearlFull16 = await runRtCollect('pearl_full', [{ name: 'ender_pearl', count: 16 }], 'ender_pearl', 1);
        assert.equal(pearlFull16.output.reason, 'inventory_full', '真实 sense.inventory 满 16 组 ender_pearl 必须拦截');

        const pearlSplit8 = await runRtCollect('pearl_split', [{ name: 'ender_pearl', count: 8 }, { name: 'ender_pearl', count: 8 }], 'ender_pearl', 1);
        assert.equal(pearlSplit8.output.collected, 1, '两组各 8 的 ender_pearl 合计 16 仍有 16 余量应可拾取');
      } finally {
        rmSync(tmpCd, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

// =========================================================================
// 3. mc-world-view「附近设施」渲染 + forage 自给食物链（猎野猪 + 自建熔炉烧肉 + 农田不破耕地）
// =========================================================================
await test('3. CharacterRuntime 世界视野「附近设施」与 forage 缺粮自给食物链闭环', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'mc18-rt-forage-'));
  try {
    const runner = new WorkerScriptRunner();
    const store = new BehaviorScriptStore({
      dataDir: join(tempRoot, 'scripts'),
      builtins: loadBuiltinBehaviors(),
      validator: runner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });

    // 3a. 「附近设施」最多 6 个、12 格内、中文名 + 整数坐标、床头去重、排除远距离与地下暗箱
    {
      const blocks = buildFlatWorldMap(-20, 20, -20, 20, 63);
      blocks.set('2,64,0', makeBlock('crafting_table', { x: 2, y: 64, z: 0 }));
      blocks.set('3,64,1', makeBlock('furnace', { x: 3, y: 64, z: 1 }, { props: { facing: 'south' } }));
      blocks.set('3,64,-2', makeBlock('smoker', { x: 3, y: 64, z: -2 }));
      blocks.set('-2,64,2', makeBlock('chest', { x: -2, y: 64, z: 2 }, { props: { facing: 'east' } }));
      blocks.set('-2,65,2', makeBlock('stone', { x: -2, y: 65, z: 2 }));
      blocks.set('-2,64,-2', makeBlock('barrel', { x: -2, y: 64, z: -2 }));
      blocks.set('0,64,3', makeBlock('white_bed', { x: 0, y: 64, z: 3 }, { props: { part: 'foot' } }));
      blocks.set('1,64,3', makeBlock('white_bed', { x: 1, y: 64, z: 3 }, { props: { part: 'head' } }));
      blocks.set('-5,64,0', makeBlock('blast_furnace', { x: -5, y: 64, z: 0 }));
      blocks.set('16,64,0', makeBlock('chest', { x: 16, y: 64, z: 0 })); // >12 blocks away
      // Occluded hidden chest underground at y=60 beneath solid stone floor (y=63, 62, 61)
      blocks.set('2,62,2', makeBlock('stone', { x: 2, y: 62, z: 2 }));
      blocks.set('2,61,2', makeBlock('stone', { x: 2, y: 61, z: 2 }));
      blocks.set('2,60,2', makeBlock('chest', { x: 2, y: 60, z: 2 }));

      const bot = makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'fac_bot' } }, async () => bot);
      await conn.connect();
      const rt = makeTestRuntime('ent_fac', 'fac_bot', conn, runner, store);
      try {
        const view = await rt.renderWorldView();
        assert.ok(view !== null);
        const facLine = view.split('\n').find((l) => l.startsWith('- 附近设施：'));
        assert.ok(facLine, `世界视野必须输出「附近设施」行:\n${view}`);
        const entries = facLine.replace('- 附近设施：', '').split('、');
        assert.equal(entries.length, 6, `附近设施最多列出 6 个: ${facLine}`);
        assert.ok(facLine.includes('工作台 (2, 64, 0)'));
        assert.ok(facLine.includes('熔炉 (3, 64, 1)[朝南]'), `熔炉应展示[朝南]: ${facLine}`);
        assert.ok(facLine.includes('箱子 (-2, 64, 2)[朝东,顶被挡]'), `箱子应展示[朝东,顶被挡]: ${facLine}`);
        assert.ok(facLine.includes('烟熏炉 (3, 64, -2)'));
        assert.ok(!facLine.includes('(16, 64, 0)'), '超过 12 格不得列出');
        assert.ok(!facLine.includes('(2, 60, 2)'), '地下被遮挡箱子不得透视泄漏');
        assert.equal(/crafting_table|blast_furnace|white_bed/.test(facLine), false, '不得泄漏英文下划线 ID');
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 3a-2. dy=-3 地下暗箱屏蔽、非自放同名校验遮蔽、相邻双床 foot 去重不互相屏蔽
    {
      const blocks = buildFlatWorldMap(-12, 12, -12, 12, 63);
      // dy = -3 buried chest directly beneath stone + grass
      blocks.set('2,62,2', makeBlock('stone', { x: 2, y: 62, z: 2 }));
      blocks.set('2,61,2', makeBlock('chest', { x: 2, y: 61, z: 2 }));
      // Adjacent double beds side by side (two foot blocks at x=0 and x=1, heads at z=4)
      blocks.set('0,64,3', makeBlock('white_bed', { x: 0, y: 64, z: 3 }, { props: { part: 'foot' } }));
      blocks.set('0,64,4', makeBlock('white_bed', { x: 0, y: 64, z: 4 }, { props: { part: 'head' } }));
      blocks.set('1,64,3', makeBlock('white_bed', { x: 1, y: 64, z: 3 }, { props: { part: 'foot' } }));
      blocks.set('1,64,4', makeBlock('white_bed', { x: 1, y: 64, z: 4 }, { props: { part: 'head' } }));
      // Sealed stone room around (-4, 64, -4) where a self-placed crafting_table is later replaced by non-self chest
      for (let x = -5; x <= -3; x += 1) {
        for (let z = -5; z <= -3; z += 1) {
          for (let y = 64; y <= 66; y += 1) {
            if (x === -4 && z === -4 && y === 64) continue;
            blocks.set(`${x},${y},${z}`, makeBlock('stone', { x, y, z }));
          }
        }
      }
      const bot = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks,
        items: [{ name: 'crafting_table', count: 1 }],
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'fac_edge' } }, async () => bot);
      await conn.connect();
      const rt = makeTestRuntime('ent_fac_edge', 'fac_edge', conn, runner, store);
      try {
        // Place crafting_table cleanly at open (-2, 64, 0) via place_utility, then also replace sealed (-4,64,-4)
        // Put non-selfPlaced chest inside sealed stone box (-4,64,-4) and verify even if same coords were marked differently, chest without matching selfPlaced name stays hidden
        blocks.set('-4,64,-4', makeBlock('chest', { x: -4, y: 64, z: -4 }));
        const view = await rt.renderWorldView();
        assert.ok(view !== null);
        const facLine = view.split('\n').find((l) => l.startsWith('- 附近设施：'));
        assert.ok(facLine, `应输出附近设施行:\n${view}`);
        assert.ok(facLine.includes('床 (0, 64, 3)'), `第 1 张相邻床 foot 应列出: ${facLine}`);
        assert.ok(facLine.includes('床 (1, 64, 3)'), `第 2 张相邻床 foot 不得被 <=1 去重误吞: ${facLine}`);
        assert.ok(!facLine.includes('(0, 64, 4)') && !facLine.includes('(1, 64, 4)'), '床头 head 不得列出');
        assert.ok(!facLine.includes('(2, 61, 2)'), 'dy=-3 地下暗箱不得透视泄漏');
        assert.ok(!facLine.includes('(-4, 64, -4)'), '墙内非自放箱子不得透视泄漏');
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 3a-3. isSurfaceAccessibleShelter 2格高连通校验（拦截地下密室与1格矮缝）+ maxColumns>=720 覆盖 13-14m 远距庇护所
    {
      const blocks = buildFlatWorldMap(-18, 18, -18, 18, 63);
      // Sealed underground chamber at x=-6..-4, z=-1..1 with 1-high crawl gap (y=64 air, y=65 stone) and skylight pocket under y=68 stone
      for (let x = -6; x <= -4; x += 1) {
        for (let z = -1; z <= 1; z += 1) {
          blocks.set(`${x},66,${z}`, makeBlock('stone', { x, y: 66, z }));
          blocks.set(`${x},68,${z}`, makeBlock('stone', { x, y: 68, z }));
          if (x === -6 || x === -4 || z === -1 || z === 1) {
            blocks.set(`${x},65,${z}`, makeBlock('stone', { x, y: 65, z }));
            if (!(x === -4 && z === 0)) blocks.set(`${x},64,${z}`, makeBlock('stone', { x, y: 64, z }));
          }
        }
      }
      blocks.set('-5,66,0', makeBlock('air', { x: -5, y: 66, z: 0 })); // sealed 2-high pocket under y=68 stone
      blocks.set('-5,67,0', makeBlock('air', { x: -5, y: 67, z: 0 }));
      const botSealed = makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks });
      const sealedSpot = findSafeSpotAround(botSealed, {
        around: { x: 0.5, y: 64, z: 0.5 },
        minRadius: 1,
        maxRadius: 10,
        requireSheltered: true,
        requireLineOfSight: false,
      });
      assert.equal(sealedSpot.found, false, '地下密室(顶盖封死且无 2 格高门口)绝不可通过反透视');

      // Now place an authentic 2-high doorway shelter 13m away at x=12..14, z=-1..1 (tests maxColumns >= 720)
      for (let x = 12; x <= 14; x += 1) {
        for (let z = -1; z <= 1; z += 1) {
          blocks.set(`${x},66,${z}`, makeBlock('oak_planks', { x, y: 66, z }));
          if (x === 12 || x === 14 || z === -1 || z === 1) {
            blocks.set(`${x},64,${z}`, makeBlock('oak_planks', { x, y: 64, z }));
            blocks.set(`${x},65,${z}`, makeBlock('oak_planks', { x, y: 65, z }));
          }
        }
      }
      blocks.set('12,64,0', makeBlock('air', { x: 12, y: 64, z: 0 }));
      blocks.set('12,65,0', makeBlock('air', { x: 12, y: 65, z: 0 }));
      const farSpot = findSafeSpotAround(botSealed, {
        around: { x: 0.5, y: 64, z: 0.5 },
        minRadius: 1,
        maxRadius: 14,
        requireSheltered: true,
        requireLineOfSight: false,
      });
      assert.equal(farSpot.found, true, 'maxColumns 放宽后应能找到 13-14 格远的可达 2 格高门洞庇护所');
      assert.ok(farSpot.position.x >= 12, `应选到 x=13 远处真实庇护所，实际 ${JSON.stringify(farSpot.position)}`);
    }

    // 3a-4 (P1 #7): Anti-xray rejects 1-block diagonal corner walls, high-ceiling >= y+6 caves, and unloaded null columns
    {
      const cornerBlocks = buildFlatWorldMap(-10, 10, -10, 10, 63);
      cornerBlocks.set('1,64,0', makeBlock('stone', { x: 1, y: 64, z: 0 }));
      cornerBlocks.set('1,65,0', makeBlock('stone', { x: 1, y: 65, z: 0 }));
      cornerBlocks.set('0,64,1', makeBlock('stone', { x: 0, y: 64, z: 1 }));
      cornerBlocks.set('0,65,1', makeBlock('stone', { x: 0, y: 65, z: 1 }));
      for (const [rx, rz] of [[2, 1], [1, 2], [2, 2]]) {
        cornerBlocks.set(`${rx},64,${rz}`, makeBlock('stone', { x: rx, y: 64, z: rz }));
        cornerBlocks.set(`${rx},65,${rz}`, makeBlock('stone', { x: rx, y: 65, z: rz }));
      }
      cornerBlocks.set('1,66,1', makeBlock('stone', { x: 1, y: 66, z: 1 }));
      const cornerBot = makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: cornerBlocks });
      assert.equal(
        hasClearWalkSight(cornerBot, { x: 0.5, y: 64, z: 0.5 }, { x: 1.5, y: 64, z: 1.5 }),
        false,
        '1 格对角封角墙必须阻断步行视线',
      );
      const cornerSpot = findSafeSpotAround(cornerBot, {
        around: { x: 0.5, y: 64, z: 0.5 }, minRadius: 1, maxRadius: 4, requireSheltered: true, requireLineOfSight: false,
      });
      assert.equal(cornerSpot.found, false, '反透视 BFS 绝不可穿过 1 格对角封墙选中封死拐角室');

      // Deep cave pocket: low-roofed sheltered entry cell (3,64,0) with y=66 stone roof (so isPositionSheltered=true)
      // opening internally (2-high air at 4,64..65,0) ONLY into a dy=7 high-ceiling pocket (4..5,64,0) roofed solely at y=71
      const tallCaveBlocks = buildFlatWorldMap(-10, 10, -10, 10, 63);
      for (let x = 2; x <= 6; x += 1) {
        for (let z = -1; z <= 1; z += 1) {
          if (x === 3 && z === 0) {
            tallCaveBlocks.set(`${x},66,${z}`, makeBlock('stone', { x, y: 66, z }));
            tallCaveBlocks.set(`${x},71,${z}`, makeBlock('stone', { x, y: 71, z }));
          } else if (x >= 4 && x <= 5 && z === 0) {
            for (let ay = 64; ay <= 70; ay += 1) {
              tallCaveBlocks.set(`${x},${ay},${z}`, makeBlock('air', { x, y: ay, z }));
            }
            tallCaveBlocks.set(`${x},71,${z}`, makeBlock('stone', { x, y: 71, z }));
          } else {
            for (let wy = 64; wy <= 71; wy += 1) {
              tallCaveBlocks.set(`${x},${wy},${z}`, makeBlock('stone', { x, y: wy, z }));
            }
          }
        }
      }
      const tallBot = makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: tallCaveBlocks });
      const tallSpot = findSafeSpotAround(tallBot, {
        around: { x: 0.5, y: 64, z: 0.5 }, minRadius: 1, maxRadius: 6, requireSheltered: true, requireLineOfSight: false,
      });
      assert.equal(tallSpot.found, false, '经低顶掩护格内部连通 y+7(dy=7) 封顶的高顶密室绝不可误判露天并放行');

      // Unloaded sky column: sheltered pocket (3,64,0) with back doorway (4,64..65,0) facing AWAY from fromPos,
      // leading to (4..5,64,0) whose sky ceiling columns (4..5,66..68,0) are deleted (null)
      const nullSkyBlocks = buildFlatWorldMap(-10, 10, -10, 10, 63);
      for (let x = 2; x <= 6; x += 1) {
        for (let z = -1; z <= 1; z += 1) {
          if (x === 3 && z === 0) {
            nullSkyBlocks.set(`${x},66,${z}`, makeBlock('stone', { x, y: 66, z }));
          } else if ((x === 4 || x === 5) && z === 0) {
            nullSkyBlocks.set(`${x},64,${z}`, makeBlock('air', { x, y: 64, z }));
            nullSkyBlocks.set(`${x},65,${z}`, makeBlock('air', { x, y: 65, z }));
          } else {
            nullSkyBlocks.set(`${x},64,${z}`, makeBlock('stone', { x, y: 64, z }));
            nullSkyBlocks.set(`${x},65,${z}`, makeBlock('stone', { x, y: 65, z }));
            nullSkyBlocks.set(`${x},66,${z}`, makeBlock('stone', { x, y: 66, z }));
          }
        }
      }
      for (const ux of [4, 5]) {
        for (const uy of [66, 67, 68]) nullSkyBlocks.delete(`${ux},${uy},0`);
      }
      const nullSkyBot = makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: nullSkyBlocks });
      const nullSpot = findSafeSpotAround(nullSkyBot, {
        around: { x: 0.5, y: 64, z: 0.5 }, minRadius: 1, maxRadius: 6, requireSheltered: true, requireLineOfSight: false,
      });
      assert.equal(nullSpot.found, false, '背向门洞直达未加载 null 天空列时必须由 isCellOpenSky fail-closed 拦截');
      // Restore explicit air ceiling above (4..5,66..68,0) -> now authentic sheltered room passes!
      for (const ux of [4, 5]) {
        for (const uy of [66, 67, 68]) nullSkyBlocks.set(`${ux},${uy},0`, makeBlock('air', { x: ux, y: uy, z: 0 }));
      }
      const restoredSpot = findSafeSpotAround(nullSkyBot, {
        around: { x: 0.5, y: 64, z: 0.5 }, minRadius: 1, maxRadius: 6, requireSheltered: true, requireLineOfSight: false,
      });
      assert.equal(restoredSpot.found, true, '补齐背向门洞外侧空气列后应能通过真实可达性检查');

      // Closed iron_door must NOT pass isSurfaceAccessibleShelter (P2 #1)
      const ironDoorBlocks = buildFlatWorldMap(-10, 10, -10, 10, 63);
      for (let x = 3; x <= 5; x += 1) {
        for (let z = -1; z <= 1; z += 1) {
          ironDoorBlocks.set(`${x},66,${z}`, makeBlock('stone', { x, y: 66, z }));
          if (x === 3 || x === 5 || z === -1 || z === 1) {
            ironDoorBlocks.set(`${x},64,${z}`, makeBlock('stone', { x, y: 64, z }));
            ironDoorBlocks.set(`${x},65,${z}`, makeBlock('stone', { x, y: 65, z }));
          }
        }
      }
      ironDoorBlocks.set('3,64,0', makeBlock('iron_door', { x: 3, y: 64, z: 0 }, { props: { open: false, half: 'lower' } }));
      ironDoorBlocks.set('3,65,0', makeBlock('iron_door', { x: 3, y: 65, z: 0 }, { props: { open: false, half: 'upper' } }));
      const ironBot = makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: ironDoorBlocks });
      const ironSpot = findSafeSpotAround(ironBot, {
        around: { x: 0.5, y: 64, z: 0.5 }, minRadius: 1, maxRadius: 6, requireSheltered: true, requireLineOfSight: false,
      });
      assert.equal(ironSpot.found, false, '关闭的纯红石铁门不得在反透视可达性判定中视作可通过');
    }

    // 3b. forage escalation: hungry + empty crops + wild pig + cobblestone>=8 -> hunt -> drop pickup -> craft+place furnace -> smelt cooked_porkchop
    {
      const blocks = buildFlatWorldMap(-20, 20, -20, 20, 63);
      // Add fenced protected cow that MUST NOT be hunted
      for (let x = -7; x <= -3; x += 1) {
        blocks.set(`${x},64,-7`, makeBlock('oak_fence', { x, y: 64, z: -7 }));
        blocks.set(`${x},64,-3`, makeBlock('oak_fence', { x, y: 64, z: -3 }));
      }
      for (let z = -7; z <= -3; z += 1) {
        blocks.set(`-7,64,${z}`, makeBlock('oak_fence', { x: -7, y: 64, z }));
        blocks.set(`-3,64,${z}`, makeBlock('oak_fence', { x: -3, y: 64, z }));
      }
      const entities = {
        31: { id: 31, name: 'cow', type: 'animal', health: 10, position: { x: -5, y: 64, z: -5 } },
        32: { id: 32, name: 'pig', displayName: 'Pig', type: 'animal', health: 8, position: { x: 4.5, y: 64, z: 0.5 } },
      };
      const actionLogs = [];
      const bot = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        food: 11,
        blocks,
        entities,
        items: [
          { name: 'cobblestone', count: 10 },
          { name: 'oak_log', count: 2 },
          { name: 'coal', count: 2 },
          { name: 'stone_sword', count: 1 },
        ],
        onKillDrop: (ent) => ({ itemName: ent.name === 'pig' ? 'porkchop' : 'beef', count: 2 }),
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'forage_self' } }, async () => bot);
      await conn.connect();
      const rt = makeTestRuntime('ent_forage_self', 'forage_self', conn, runner, store, {
        onActionRecord: (e) => actionLogs.push(e),
      });
      try {
        const res = await rt.runBehavior('forage', { targetCount: 1, maxDistance: 12, pollIntervalMs: 120 });
        assert.equal(res.ok, true);
        const done = await waitFor(
          () => bot._calls.openFurnace.length >= 1 && (bot.itemByName('cooked_porkchop') !== null || bot._calls.consume.some((c) => c.name === 'cooked_porkchop')),
          10_000,
        );
        assert.equal(
          done,
          true,
          `缺粮 forage 应自动狩猎野猪并自制熔炉烤出熟猪排: calls=${JSON.stringify(bot._calls)} items=${JSON.stringify(bot.inventory.items())} logs=${JSON.stringify(actionLogs.map((l) => l.summary))}`,
        );
        assert.equal(Boolean(bot._entities[31]), true, '栅栏内家畜绝不能被误杀');
        assert.equal(Boolean(bot._entities[32]), false, '野生猪应被狩猎');
        assert.ok(rt.getStatus().selfPlacedCount >= 1, '自建工作台/熔炉必须记入 selfPlacedBlocks');
        assert.ok(
          actionLogs.some((l) => l.summary.includes('野外狩猎') && l.summary.includes('猪')),
          `应产生含中文物种名的狩猎 ActionLog: ${JSON.stringify(actionLogs.map((l) => l.summary))}`,
        );
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 3c. Non-instant furnace smelting (smeltingActiveUntil guard) + crimson_planks fuel exclusion + allowHunting=false + 15s player-gift window
    {
      // 3c-1: Delayed smelt + crimson_planks ignored in favor of oak_log->oak_planks, no mid-smelt double hunt
      const blocks = buildFlatWorldMap(-20, 20, -20, 20, 63);
      blocks.set('2,64,0', makeBlock('furnace', { x: 2, y: 64, z: 0 }));
      const entities = {
        41: { id: 41, name: 'pig', type: 'animal', health: 4, position: { x: 4.0, y: 64, z: 0.5 } },
        42: { id: 42, name: 'pig', type: 'animal', health: 4, position: { x: -6.5, y: 64, z: 0.5 } },
      };
      const fuelUsed = [];
      const bot = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        food: 11,
        blocks,
        entities,
        smeltDelayMs: 2400,
        items: [
          { name: 'crimson_planks', count: 8 },
          { name: 'oak_log', count: 1 },
          { name: 'stone_sword', count: 1 },
        ],
        onKillDrop: () => ({ itemName: 'porkchop', count: 2 }),
      });
      const origOpenFurnace = bot.openFurnace.bind(bot);
      bot.openFurnace = async (blk) => {
        const win = await origOpenFurnace(blk);
        const origPutFuel = win.putFuel;
        win.putFuel = async (itemType, meta, count) => {
          fuelUsed.push(bot.registry.items[itemType]?.name ?? String(itemType));
          return origPutFuel(itemType, meta, count);
        };
        return win;
      };
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'forage_delay' } }, async () => bot);
      await conn.connect();
      const rt = makeTestRuntime('ent_forage_delay', 'forage_delay', conn, runner, store);
      try {
        const res = await rt.runBehavior('forage', { targetCount: 1, maxDistance: 12, pollIntervalMs: 120 });
        assert.equal(res.ok, true);
        const done = await waitFor(
          () => bot._calls.openFurnace.length >= 3 && (bot.itemByName('cooked_porkchop') !== null || bot._calls.consume.some((c) => c.name === 'cooked_porkchop')),
          10_000,
        );
        assert.equal(done, true, `非瞬时熔炉(2.4s > 2s检查冷却)应等待烧炼完成并跨 poll 取出熟肉: openFurnace=${bot._calls.openFurnace.length}`);
        assert.ok(fuelUsed.length >= 1 && !fuelUsed.includes('crimson_planks'), `绝不可把下界绯红木板当熔炉燃料: ${JSON.stringify(fuelUsed)}`);
        assert.equal(Boolean(bot._entities[42]), true, '烧炼等待期内绝不得二次狩猎其它野猪');
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    {
      // 3c-2: allowHunting: false never hunts wild animals and remains stationary cleanly without mode_stuck
      const blocks = buildFlatWorldMap(-12, 12, -12, 12, 63);
      const entities = {
        51: { id: 51, name: 'pig', type: 'animal', health: 6, position: { x: 3.0, y: 64, z: 0.5 } },
      };
      const actionLogs = [];
      const bot = makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, food: 10, blocks, entities });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'forage_nohunt' } }, async () => bot);
      await conn.connect();
      const rt = makeTestRuntime('ent_forage_nohunt', 'forage_nohunt', conn, runner, store, {
        onActionRecord: (e) => actionLogs.push(e),
      });
      try {
        const res = await rt.runBehavior('forage', { allowHunting: false, maxDistance: 10, pollIntervalMs: 120 });
        assert.equal(res.ok, true);
        await new Promise((r) => setTimeout(r, 450));
        assert.equal(bot._calls.attack.length, 0, 'allowHunting=false 时绝不允许攻击动物');
        assert.equal(Boolean(bot._entities[51]), true);
        assert.equal(rt.getStatus().activeBehavior?.behaviorName, 'forage', '静止等待期间 forage 应稳定运行');
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    {
      // 3c-3: 15s recent player drop gift suppression respected on post-hunt pickup
      const blocks = buildFlatWorldMap(-16, 16, -16, 16, 63);
      const entities = {
        60: { id: 60, name: 'player', username: 'Alex', type: 'player', position: { x: -4.0, y: 64, z: 0.5 } },
        62: { id: 62, name: 'pig', type: 'animal', health: 4, position: { x: 4.5, y: 64, z: 0.5 } },
      };
      const bot = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        food: 11,
        blocks,
        entities,
        items: [{ name: 'wheat', count: 1 }, { name: 'stone_sword', count: 1 }],
        onKillDrop: () => ({ itemName: 'porkchop', count: 2 }),
      });
      bot.tossStack = async () => {};
      bot.toss = async (_type, _meta, count) => { bot._removeItem('wheat', count ?? 1); };
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'forage_gift' } }, async () => bot);
      await conn.connect();
      const rt = makeTestRuntime('ent_forage_gift', 'forage_gift', conn, runner, store);
      try {
        // Trigger drop_to_player so msSinceLastDrop < 15s is active cleanly via runtime
        const dropRun = await rt.runBehavior('drop_to_player', { itemName: 'wheat', count: 1, targetName: 'Alex' });
        assert.equal(dropRun.ok, true);
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === dropRun.runId), 6000);
        // Spawn player gift drop near Alex after drop_to_player returns, and place bot back at origin
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        bot._entities[61] = { id: 61, name: 'item', type: 'object', itemName: 'beef', itemCount: 1, position: { x: -3.5, y: 64, z: 0.5 } };
        const modeRes = await rt.runBehavior('forage', { maxDistance: 12, pollIntervalMs: 120 });
        assert.equal(modeRes.ok, true);
        const gotPork = await waitFor(() => bot.itemByName('porkchop') !== null || bot._calls.consume.some((c) => c.name === 'porkchop'), 8000);
        assert.equal(gotPork, true, '远离玩家的野猪战利品应正常拾取');
        assert.equal(Boolean(bot._entities[61]), true, '15 秒赠物窗口内绝不能捡回玩家身边的掉落物');
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 3c-4: blast_furnace skip in step 1b + f.progressRatio/f.burning without f.progress + rawMeatTotal>=4 no-furnace/no-cobble stationary hold
    {
      const blocks = buildFlatWorldMap(-16, 16, -16, 16, 63);
      blocks.set('1,64,0', makeBlock('blast_furnace', { x: 1, y: 64, z: 0 })); // closer blast furnace
      blocks.set('3,64,0', makeBlock('furnace', { x: 3, y: 64, z: 0 })); // real cooking furnace behind it
      const bot = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        food: 12,
        blocks,
        smeltDelayMs: 3200,
        items: [{ name: 'porkchop', count: 2 }, { name: 'coal', count: 1 }],
      });
      const origOpen = bot.openFurnace.bind(bot);
      const openedCoords = [];
      let midPollSawBurning = false;
      let loadInputs = 0;
      bot.openFurnace = async (blk) => {
        openedCoords.push(`${blk.position.x},${blk.position.z}`);
        const w = await origOpen(blk);
        const origPutIn = w.putInput.bind(w);
        w.putInput = async (t, m, c) => {
          loadInputs += 1;
          return await origPutIn(t, m, c);
        };
        if (openedCoords.filter((c) => c === '3,0').length >= 4 && w.fuel > 0 && w.progress > 0) {
          midPollSawBurning = true;
        }
        return w;
      };
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'forage_blast' } }, async () => bot);
      await conn.connect();
      const rt = makeTestRuntime('ent_forage_blast', 'forage_blast', conn, runner, store);
      try {
        const res = await rt.runBehavior('forage', { targetCount: 2, maxDistance: 12, pollIntervalMs: 120 });
        assert.equal(res.ok, true);
        const cookedOk = await waitFor(
          () => bot.itemByName('cooked_porkchop') !== null || bot._calls.consume.some((c) => c.name === 'cooked_porkchop'),
          10_000,
        );
        assert.equal(cookedOk, true, `step 1b/3 应跳过高炉从普通熔炉烤熟并取出: opened=${JSON.stringify(openedCoords)}`);
        assert.equal(midPollSawBurning, true, '非瞬时烧炼(>2450ms)须在过 2000ms 冷却后的第 >=4 次开窗仍观测到烧炼进度');
        assert.ok(openedCoords.filter((c) => c === '3,0').length >= 4, `应经历 >=4 次普通熔炉开窗轮询: ${JSON.stringify(openedCoords)}`);
        assert.equal(loadInputs, 1, '等待期跨 poll 重入 Step 1b 不得重复投料');
        assert.ok(openedCoords.includes('3,0') && !openedCoords.includes('1,0'), '绝不应打开 blast_furnace 烤肉');
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // P1 #6 + #10: Stationary watchdog exemptions with >=1 reachable wild pig present across 3 polls past derived recoveryGraceMs (150ms):
    // (a) rawMeatTotal>=4 no furnace/cobble/fuel; (b) hasCookingFurnace without fuel; (c) cobble>=8+coal without table or >=4 single-species planks; (d) mixed wood control
    for (const [tag, extraBlocks, items] of [
      ['raw_no_res', [], [{ name: 'porkchop', count: 4 }]],
      ['furnace_no_fuel', [['2,64,0', 'furnace']], [{ name: 'porkchop', count: 4 }, { name: 'crimson_planks', count: 8 }]],
      ['no_table_wood', [], [{ name: 'porkchop', count: 4 }, { name: 'cobblestone', count: 10 }, { name: 'coal', count: 2 }, { name: 'oak_planks', count: 2 }, { name: 'bamboo_block', count: 1 }]],
    ]) {
      const blocks = buildFlatWorldMap(-12, 12, -12, 12, 63);
      for (const [k, bName] of extraBlocks) {
        const [bx, by, bz] = k.split(',').map(Number);
        blocks.set(k, makeBlock(bName, { x: bx, y: by, z: bz }));
      }
      const bot = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        food: 11,
        blocks,
        entities: {
          70: { id: 70, name: 'pig', type: 'animal', health: 8, position: { x: 4.5, y: 64, z: 0.5 } },
        },
        items,
      });
      const observations = [];
      const actionRecords = [];
      let fakeNow = 5000;
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: `forage_${tag}` } }, async () => bot);
      await conn.connect();
      // stuckTimeoutMs: 220 derives recoveryGraceMs = max(150, min(3000, floor(220 * 0.25))) = 150ms automatically
      const rt = makeTestRuntime(`ent_forage_${tag}`, `forage_${tag}`, conn, runner, store, {
        stuckTimeoutMs: 220,
        now: () => fakeNow,
        onObservation: (o) => observations.push(o),
        onActionRecord: (rec) => actionRecords.push(rec),
      });
      try {
        const modeRes = await rt.runBehavior('forage', { maxDistance: 10, pollIntervalMs: 120 });
        assert.equal(modeRes.ok, true);
        await waitFor(() => rt.getStatus().activeBehavior !== null, 2000, 10);
        if (tag === 'furnace_no_fuel') {
          await waitFor(() => bot._calls.openFurnace.length >= 1, 3000, 10);
        }
        await rt.pollPerceptionNow();
        fakeNow += 300;
        await rt.pollPerceptionNow();
        fakeNow += 200; // past derived recoveryGraceMs (150ms) -> 3rd poll would escalate if unexempted
        await rt.pollPerceptionNow();
        assert.equal(rt.getStatus().activeBehavior?.behaviorName, 'forage', `${tag}: 三轮真实 poll 后仍因生肉满4不可再猎/缺料不可烧而保持运行`);
        assert.equal(observations.some((o) => o.meta?.wakeReason === 'watchdog-task-stall'), false, `${tag} 不应触发 watchdog-task-stall`);
        assert.equal(
          actionRecords.some((r) => String(r.collapseKey ?? '').startsWith('mc:watchdog:recover:')),
          false,
          `${tag} 三轮 poll 不应触发 watchdog recover`,
        );
        assert.equal(bot._calls.attack.length, 0, `${tag} 生肉已满4不应再攻击野猪`);
        assert.equal(bot._calls.craft.length, 0, `${tag} 混木种或缺料不得误拆竹块/合成`);
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // Non-exempt control group with identical stuckTimeoutMs=220 & 3-poll fakeNow cadence MUST trip recover + mode_stuck
    {
      const blocksCtrl = buildFlatWorldMap(-12, 12, -12, 12, 63);
      const botCtrl = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        food: 11,
        blocks: blocksCtrl,
        entities: {
          70: { id: 70, name: 'pig', type: 'animal', health: 8, position: { x: 4.5, y: 64, z: 0.5 } },
        },
        items: [],
      });
      botCtrl.pathfinder.goto = async () => {}; // Stalls at (0.5, 0.5) while wild pig stays reachable -> NOT exempt!
      const ctrlObs = [];
      const ctrlActions = [];
      let ctrlNow = 5000;
      const connCtrl = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'forage_ctrl_stuck' } }, async () => botCtrl);
      await connCtrl.connect();
      const rtCtrl = makeTestRuntime('ent_forage_ctrl', 'forage_ctrl_stuck', connCtrl, runner, store, {
        stuckTimeoutMs: 220,
        now: () => ctrlNow,
        onObservation: (o) => ctrlObs.push(o),
        onActionRecord: (rec) => ctrlActions.push(rec),
      });
      try {
        await rtCtrl.runBehavior('forage', { maxDistance: 10, pollIntervalMs: 120 });
        await waitFor(() => rtCtrl.getStatus().activeBehavior !== null, 2000, 10);
        await rtCtrl.pollPerceptionNow();
        ctrlNow += 46_000;
        await rtCtrl.pollPerceptionNow();
        assert.equal(
          ctrlObs.some((o) => o.meta?.wakeReason === 'watchdog-task-stall'),
          true,
          '对照组：前景 Task 持续 45s 无进展必须触发 watchdog-task-stall',
        );
      } finally {
        await rtCtrl.dispose();
        await connCtrl.disconnect();
      }
    }

    // R6 P1 #1 / R7 P1 #2: Out-of-autonomy-radius furnace clears lastFurnacePos AND smeltingActiveUntil promptly so hunting resumes well before 10.5s lock
    {
      const blocksRad = buildFlatWorldMap(-22, 22, -16, 16, 63);
      blocksRad.set('-10,64,0', makeBlock('furnace', { x: -10, y: 64, z: 0 })); // initially in radius (10.5 <= 12)
      blocksRad.set('-14,64,0', makeBlock('furnace', { x: -14, y: 64, z: 0 })); // decoy always out of radius (14.5 > 12)
      const botRad = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        food: 11,
        blocks: blocksRad,
        smeltDelayMs: 2500,
        entities: {
          77: { id: 77, name: 'player', username: 'Steve', type: 'player', position: { x: 0.5, y: 64, z: 0.5 } },
          78: { id: 78, name: 'pig', displayName: 'Pig', type: 'animal', health: 8, position: { x: 15.5, y: 64, z: 0.5 } }, // initially out of radius (15 > 12), in radius after anchor shifts east
        },
        items: [{ name: 'porkchop', count: 4 }, { name: 'coal', count: 4 }],
      });
      const connRad = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'forage_rad_rst' } }, async () => botRad);
      await connRad.connect();
      const runtimeRad = makeTestRuntime('ent_forage_rad', 'forage_rad_rst', connRad, runner, store, {
        autonomyRadiusBlocks: 12,
      });
      try {
        await runtimeRad.runBehavior('forage', { maxDistance: 16, pollIntervalMs: 200 });
        const loadedA = await waitFor(
          () => botRad._calls.openFurnace.filter((c) => c.pos.x === -10).length >= 3,
          5000,
          25,
        );
        assert.equal(loadedA, true, '初始半径内熔炉 (-10,64,0) 应先装入全部 4 块生肉并锁定 lastFurnacePos/smeltingActiveUntil');
        assert.equal(botRad._calls.attack.length, 0, '装炉后且野猪仍在 12 格半径外时不得出猎');
        assert.equal(botRad._calls.openFurnace.some((c) => c.pos.x === -14), false, '超自治半径熔炉不得被打开');

        // Move owner player & bot east -> (-10,64,0) becomes out_of_autonomy_radius while wild pig (15.5,64,0.5) enters radius; rawMeatTotal is 0 so Step 3 cannot mask!
        const aCountAtMove = botRad._calls.openFurnace.filter((c) => c.pos.x === -10).length;
        botRad._entities[77].position = { x: 12.5, y: 64, z: 0.5 };
        botRad._state.x = 12.5;
        botRad._state.z = 0.5;

        const huntedPig = await waitFor(
          () => botRad._calls.attack.some((c) => c.id === 78),
          5500,
          50,
        );
        assert.equal(huntedPig, true, 'lastFurnacePos 超自治半径后必须立刻清零 lastFurnacePos/smeltingActiveUntil，使 5.5s 内（远早于 10.5s 锁）即可恢复狩猎');
        assert.equal(botRad._calls.openFurnace.filter((c) => c.pos.x === -10).length, aCountAtMove, '旧超界熔炉不可再被打开');
        assert.equal(botRad._calls.openFurnace.some((c) => c.pos.x === -14), false, '始终超界诱饵熔炉不得被打开');
        assert.equal(runtimeRad.getStatus().activeBehavior?.behaviorName, 'forage');
      } finally {
        await runtimeRad.dispose();
        await connRad.disconnect();
      }
    }

    // R6 P1 #2: Genuine same-species wood (bamboo_planks:2 + bamboo_block:1 & pale_oak_log:1) crafts table + furnace cleanly (no cross-species recipe mock)
    {
      for (const [tag, extraIds, woodItems] of [
        ['bamboo_same', { bamboo_block: 23, bamboo_planks: 24 }, [{ name: 'bamboo_planks', count: 2 }, { name: 'bamboo_block', count: 1 }]],
        ['pale_oak', { pale_oak_log: 25, pale_oak_planks: 26 }, [{ name: 'pale_oak_log', count: 1 }]],
      ]) {
        const blocksSame = buildFlatWorldMap(-12, 12, -12, 12, 63);
        const botSame = makeMockBot({
          position: { x: 0.5, y: 64, z: 0.5 },
          food: 11,
          blocks: blocksSame,
          items: [
            { name: 'porkchop', count: 4 },
            { name: 'cobblestone', count: 10 },
            { name: 'coal', count: 2 },
            ...woodItems,
          ],
        });
        for (const [k, id] of Object.entries(extraIds)) {
          botSame.registry.itemsByName[k] = { id, name: k, stackSize: 64 };
          botSame.registry.items[id] = { id, name: k, stackSize: 64 };
        }
        const origRecipes = botSame.recipesFor.bind(botSame);
        const origRecipesAll = botSame.recipesAll.bind(botSame);
        const origCraft = botSame.craft.bind(botSame);
        botSame.recipesFor = (itemType, m, mc, tbl) => {
          if (tag === 'bamboo_same') {
            if (itemType === 24 && (botSame.itemByName('bamboo_block')?.count ?? 0) >= 1) {
              return [{ result: { id: 24, metadata: null, count: 2 }, delta: [], requiresTable: false }];
            }
            if (itemType === REGISTRY_ITEM_IDS.crafting_table && (botSame.itemByName('bamboo_planks')?.count ?? 0) >= 4) {
              return [{ result: { id: itemType, metadata: null, count: 1 }, delta: [], requiresTable: false }];
            }
          } else if (tag === 'pale_oak') {
            if (itemType === 26 && (botSame.itemByName('pale_oak_log')?.count ?? 0) >= 1) {
              return [{ result: { id: 26, metadata: null, count: 4 }, delta: [], requiresTable: false }];
            }
            if (itemType === REGISTRY_ITEM_IDS.crafting_table && (botSame.itemByName('pale_oak_planks')?.count ?? 0) >= 4) {
              return [{ result: { id: itemType, metadata: null, count: 1 }, delta: [], requiresTable: false }];
            }
          }
          return origRecipes(itemType, m, mc, tbl);
        };
        botSame.recipesAll = (itemType) => {
          if (itemType === REGISTRY_ITEM_IDS.crafting_table) {
            return [
              ...origRecipesAll(itemType),
              {
                result: { id: itemType, metadata: null, count: 1 },
                delta: [{ id: 24, metadata: null, count: -4 }, { id: itemType, metadata: null, count: 1 }],
                requiresTable: false,
              },
              {
                result: { id: itemType, metadata: null, count: 1 },
                delta: [{ id: 26, metadata: null, count: -4 }, { id: itemType, metadata: null, count: 1 }],
                requiresTable: false,
              },
            ];
          }
          if (itemType === 24) {
            return [{ result: { id: 24, metadata: null, count: 2 }, delta: [{ id: 23, metadata: null, count: -1 }, { id: 24, metadata: null, count: 2 }], requiresTable: false }];
          }
          if (itemType === 26) {
            return [{ result: { id: 26, metadata: null, count: 4 }, delta: [{ id: 25, metadata: null, count: -1 }, { id: 26, metadata: null, count: 4 }], requiresTable: false }];
          }
          return origRecipesAll(itemType);
        };
        botSame.craft = async (recipe, count = 1) => {
          const id = recipe?.result?.id;
          if (id === 24) { botSame._removeItem('bamboo_block', count); botSame._addItem('bamboo_planks', count * 2); return; }
          if (id === 26) { botSame._removeItem('pale_oak_log', count); botSame._addItem('pale_oak_planks', count * 4); return; }
          if (id === REGISTRY_ITEM_IDS.crafting_table && tag === 'bamboo_same') {
            botSame._removeItem('bamboo_planks', 4); botSame._addItem('crafting_table', 1); return;
          }
          if (id === REGISTRY_ITEM_IDS.crafting_table && tag === 'pale_oak') {
            botSame._removeItem('pale_oak_planks', 4); botSame._addItem('crafting_table', 1); return;
          }
          return await origCraft(recipe, count);
        };
        const connSame = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: `forage_${tag}` } }, async () => botSame);
        await connSame.connect();
        const rtSame = makeTestRuntime(`ent_forage_${tag}`, `forage_${tag}`, connSame, runner, store);
        try {
          const modeSame = await rtSame.runBehavior('forage', { targetCount: 1, maxDistance: 12, pollIntervalMs: 120 });
          assert.equal(modeSame.ok, true);
          const sameCooked = await waitFor(
            () => botSame.itemByName('cooked_porkchop') !== null || botSame._calls.consume.some((c) => c.name === 'cooked_porkchop'),
            8000,
          );
          assert.equal(sameCooked, true, `${tag}: 同木种等效木板 >= 4 须合成工作台与熔炉烤出生肉`);
        } finally {
          await rtSame.dispose();
          await connSame.disconnect();
        }
      }
    }
    // R1 Issue 3: 解除 20m 觅食实体扫描截断、空图有界巡查与 resource_not_found_after_roam 退出、mc-world-view 诚实子状态、以及动态追猎逃跑兔子
    {
      // (a) 26m 外野生兔子（超过旧 20m 硬上限但在自治半径 40m 内）应被 forage 找到并狩猎；60m 外兔子仍受自治半径拦截
      const blocksFar = buildFlatWorldMap(-44, 44, -12, 12, 63);
      const botFar = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        food: 10,
        blocks: blocksFar,
        entities: {
          7001: { id: 7001, name: 'rabbit', type: 'animal', health: 3, position: { x: 26.5, y: 64, z: 0.5 } },
          7002: { id: 7002, name: 'rabbit', type: 'animal', health: 3, position: { x: 60.5, y: 64, z: 0.5 } },
        },
        items: [{ name: 'stone_sword', count: 1 }],
        onKillDrop: () => ({ itemName: 'rabbit', count: 1 }),
      });
      const connFar = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'forage_26m' } },
        async () => botFar,
      );
      await connFar.connect();
      const rtFar = makeTestRuntime('ent_forage_26m', 'forage_26m', connFar, runner, store, {
        autonomyRadiusBlocks: 40,
      });
      try {
        await rtFar.runBehavior('forage', { pollIntervalMs: 120 });
        const killedFarRabbit = await waitFor(() => botFar._calls.attack.some((a) => a.id === 7001), 6000);
        assert.equal(killedFarRabbit, true, '26m 外（超过旧 20m 截断但在自治半径 40m 内）的野生兔子应被发现并狩猎');
        assert.equal(botFar._calls.attack.some((a) => a.id === 7002), false, '超出自治半径 40m 的 60m 外兔子绝不得越界追猎');
      } finally {
        await rtFar.dispose();
        await connFar.disconnect();
      }

      // (b) 空地无任何作物或可猎动物：
      //   - targetCount=1 时应执行有界巡查移动并在无食源时诚实结束（reason='resource_not_found_after_roam'），绝不无限空转；
      //   - targetCount=0 时应在巡查期间向 mc-world-view 汇报诚实子状态提示，绝不幻觉声称在打兔子
      const blocksDry = buildFlatWorldMap(-24, 24, -24, 24, 63);
      const botDry = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        food: 10,
        blocks: blocksDry,
        entities: {},
      });
      const connDry = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'forage_dry' } },
        async () => botDry,
      );
      await connDry.connect();
      const rtDry = makeTestRuntime('ent_forage_dry', 'forage_dry', connDry, runner, store, {
        autonomyRadiusBlocks: 24,
      });
      try {
        const resDryTarget = await rtDry.runBehavior('forage', { targetCount: 1, pollIntervalMs: 200 });
        assert.equal(resDryTarget.ok, true);
        const endedCleanly = await waitFor(
          () => rtDry.getStatus().recentOutcomes.some((o) => o.behaviorName === 'forage'),
          9000,
        );
        assert.equal(endedCleanly, true, 'targetCount=1 在无食源空地完成有界巡查后必须退出而非永久挂死');
        const dryOutcome = rtDry.getStatus().recentOutcomes.find((o) => o.behaviorName === 'forage');
        assert.equal(dryOutcome?.output?.reason, 'resource_not_found_after_roam', `应明确回报 resource_not_found_after_roam: ${JSON.stringify(dryOutcome)}`);
        assert.ok(botDry._calls.moves.length >= 2, `退出前应实际执行过有界巡查走位: moves=${botDry._calls.moves.length}`);

        await rtDry.runBehavior('forage', { targetCount: 0, pollIntervalMs: 200 });
        const sawSubStatus = await waitFor(async () => {
          const wv = await rtDry.renderWorldView();
          return wv.includes('进行中·') && (wv.includes('暂无熟食') || wv.includes('巡查'));
        }, 5000);
        assert.equal(sawSubStatus, true, '持续 forage 无食源时 mc-world-view 必须展示诚实巡查/待机子状态提示');
      } finally {
        await rtDry.dispose();
        await connDry.disconnect();
      }

      // (c) 追击逃跑中的兔子：pursueAndKillTarget 在首次挥击未致死且目标跑开时调用 followEntity 动态追击而非原地干等
      const blocksChase = buildFlatWorldMap(-16, 16, -16, 16, 63);
      let chaseFollowCalls = 0;
      const botChase = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: blocksChase,
        entities: {
          7003: { id: 7003, name: 'rabbit', type: 'animal', health: 3, position: { x: 2.0, y: 64, z: 0.5 } },
        },
        items: [{ name: 'stone_sword', count: 1 }],
      });
      botChase.attack = async (target) => {
        botChase._calls.attack.push({ id: target?.id ?? null, name: target?.name ?? null });
        if (target?.id === 7003) {
          if (botChase._calls.attack.length === 1) {
            // 第一下未死且兔子逃离 4m（超出近战 2.9m 距离），测冷却期动态 followEntity 追上补刀
            botChase._entities[7003].health = 1;
            botChase._entities[7003].position = { x: 6.5, y: 64, z: 0.5 };
          } else {
            botChase._entities[7003].health = 0;
            delete botChase._entities[7003];
          }
        }
      };
      const chaseRes = await huntPassiveFood(botChase, {
        followEntity: async (handle) => {
          chaseFollowCalls += 1;
          const ent = botChase._entities[handle];
          if (!ent) return { ok: false, reason: 'entity_missing' };
          botChase._state.x = ent.position.x - 1.2;
          botChase._state.z = ent.position.z;
          return { ok: true };
        },
      })({ handle: '7003', maxKills: 1 }, makeAliveCtx());
      assert.equal(chaseRes.outcome, 'success', `动态追猎逃跑兔子应成功击杀: ${JSON.stringify(chaseRes)}`);
      assert.ok(chaseFollowCalls >= 1, `未致死目标逃开后应通过 followEntity 追击: calls=${chaseFollowCalls}`);
      assert.equal(botChase._calls.attack.length, 2);

      // (d) >16m 隔墙遮挡兔子不得触发 escapePit 脱困（nearOutOfSight === 0），targetCount=1 诚实退出 resource_not_found_after_roam
      const blocksWallScan = buildFlatWorldMap(-28, 28, -12, 12, 63);
      for (let wz = -3; wz <= 3; wz += 1) {
        for (let wy = 64; wy <= 66; wy += 1) {
          blocksWallScan.set(`10,${wy},${wz}`, makeBlock('stone', { x: 10, y: wy, z: wz }));
        }
      }
      const botWallScan = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        food: 10,
        blocks: blocksWallScan,
        entities: {
          7004: { id: 7004, name: 'rabbit', type: 'animal', health: 3, position: { x: 20.5, y: 64, z: 0.5 } },
        },
        items: [
          { name: 'stone_sword', count: 1 },
          { name: 'dirt', count: 8 },
        ],
      });
      const scanWall = scanWildFoodAnimals(botWallScan, { maxDistance: 64 });
      assert.equal(scanWall.animals.length, 0);
      assert.equal(scanWall.blocked.nearOutOfSight, 0, '>16m 隔墙被遮挡动物不得计入 nearOutOfSight');
      assert.ok(scanWall.blocked.outOfSight >= 1);
      const connWall = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'forage_wall' } },
        async () => botWallScan,
      );
      await connWall.connect();
      const rtWall = makeTestRuntime('ent_forage_wall', 'forage_wall', connWall, runner, store, {
        autonomyRadiusBlocks: 40,
      });
      try {
        await rtWall.runBehavior('forage', { targetCount: 1, pollIntervalMs: 120 });
        const wallEnded = await waitFor(
          () => rtWall.getStatus().recentOutcomes.some((o) => o.behaviorName === 'forage'),
          9000,
        );
        assert.equal(wallEnded, true);
        const wallOut = rtWall.getStatus().recentOutcomes.find((o) => o.behaviorName === 'forage');
        assert.equal(wallOut?.output?.reason, 'resource_not_found_after_roam');
        assert.equal(botWallScan._calls.placeBlock.length, 0, '>16m 隔墙场景绝不可误触发 escapePit 垫脚');
      } finally {
        await rtWall.dispose();
        await connWall.disconnect();
      }

      // (e) <=16m 兔子且角色处于 1x1x2 深坑：nearOutOfSight >= 1 触发 escapePit 脱困并追杀兔子
      const blocksPit = buildFlatWorldMap(-16, 16, -16, 16, 63);
      for (let px = -1; px <= 1; px += 1) {
        for (let pz = -1; pz <= 1; pz += 1) {
          if (px === 0 && pz === 0) continue;
          blocksPit.set(`${px},64,${pz}`, makeBlock('stone', { x: px, y: 64, z: pz }));
          blocksPit.set(`${px},65,${pz}`, makeBlock('stone', { x: px, y: 65, z: pz }));
        }
      }
      const botPit = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        food: 10,
        blocks: blocksPit,
        entities: {
          7005: { id: 7005, name: 'rabbit', type: 'animal', health: 3, position: { x: 5.5, y: 64, z: 0.5 } },
        },
        items: [
          { name: 'stone_sword', count: 1 },
          { name: 'dirt', count: 8 },
        ],
        onKillDrop: () => ({ itemName: 'rabbit', count: 1 }),
      });
      let maxYInPitEscape = 64;
      botPit.setControlState = (ctrl, pressed) => {
        if (ctrl === 'jump' && pressed) {
          const nextY = Math.floor(botPit._state.y) + 1.15;
          botPit._state.y = nextY;
          maxYInPitEscape = Math.max(maxYInPitEscape, nextY);
        }
      };
      const scanPit = scanWildFoodAnimals(botPit, { maxDistance: 64 });
      assert.equal(scanPit.animals.length, 0);
      assert.ok(scanPit.blocked.nearOutOfSight >= 1, '<=16m 深坑遮挡必须计入 nearOutOfSight');
      const connPit = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'forage_pit' } },
        async () => botPit,
      );
      await connPit.connect();
      const rtPit = makeTestRuntime('ent_forage_pit', 'forage_pit', connPit, runner, store, {
        autonomyRadiusBlocks: 24,
      });
      try {
        await rtPit.runBehavior('forage', { pollIntervalMs: 120 });
        const escapedAndHunted = await waitFor(
          () =>
            botPit._calls.placeBlock.some((c) => c.placedName === 'dirt') &&
            maxYInPitEscape >= 65 &&
            botPit._calls.attack.some((a) => a.id === 7005),
          8000,
        );
        assert.equal(escapedAndHunted, true, '深坑内 <=16m 动物遮挡应触发 escapePit 垫高脱困并进而追猎目标');
      } finally {
        await rtPit.dispose();
        await connPit.disconnect();
      }

      // (f) 追击途中目标死亡结算（swung=true + followEntity entity_missing）与 CharacterRuntime 端到端追猎逃跑兔子
      const blocksMidKill = buildFlatWorldMap(-16, 16, -16, 16, 63);
      const botMidKill = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: blocksMidKill,
        entities: {
          7006: { id: 7006, name: 'rabbit', type: 'animal', health: 3, position: { x: 2.0, y: 64, z: 0.5 } },
        },
        items: [{ name: 'stone_sword', count: 1 }],
      });
      botMidKill.attack = async (target) => {
        botMidKill._calls.attack.push({ id: target?.id ?? null, name: target?.name ?? null });
        if (target?.id === 7006) {
          botMidKill._entities[7006].health = 1;
          botMidKill._entities[7006].position = { x: 6.5, y: 64, z: 0.5 };
        }
      };
      const midKillRes = await huntPassiveFood(botMidKill, {
        followEntity: async (handle) => {
          delete botMidKill._entities[handle];
          return { ok: false, reason: 'entity_missing' };
        },
      })({ handle: '7006', maxKills: 1 }, makeAliveCtx());
      assert.equal(midKillRes.outcome, 'success', `追击补刀途中目标已死亡应结算为 success: ${JSON.stringify(midKillRes)}`);
      assert.ok((midKillRes.output?.killedCount ?? 0) >= 1);

      const blocksRtChase = buildFlatWorldMap(-16, 16, -16, 16, 63);
      const botRtChase = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        food: 10,
        blocks: blocksRtChase,
        entities: {
          7007: { id: 7007, name: 'rabbit', type: 'animal', health: 3, position: { x: 2.0, y: 64, z: 0.5 } },
        },
        items: [{ name: 'stone_sword', count: 1 }],
        onKillDrop: () => ({ itemName: 'rabbit', count: 1 }),
      });
      const origRtAtk = botRtChase.attack.bind(botRtChase);
      botRtChase.attack = async (target) => {
        if (target?.id === 7007 && botRtChase._calls.attack.filter((a) => a.id === 7007).length === 0) {
          botRtChase._calls.attack.push({ id: target.id, name: target.name });
          botRtChase._entities[7007].health = 1;
          botRtChase._entities[7007].position = { x: 6.5, y: 64, z: 0.5 };
          return;
        }
        return origRtAtk(target);
      };
      const connRtChase = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'forage_rt_chase' } },
        async () => botRtChase,
      );
      await connRtChase.connect();
      const rtChase = makeTestRuntime('ent_forage_rt_chase', 'forage_rt_chase', connRtChase, runner, store, {
        autonomyRadiusBlocks: 24,
      });
      try {
        await rtChase.runBehavior('forage', { targetCount: 1, pollIntervalMs: 120 });
        const rtKilledChase = await waitFor(
          () => !botRtChase._entities[7007] && botRtChase._calls.attack.filter((a) => a.id === 7007).length >= 2,
          7000,
        );
        assert.equal(rtKilledChase, true, 'CharacterRuntime forage 端到端追猎逃跑兔子须完成二次追击补刀');
      } finally {
        await rtChase.dispose();
        await connRtChase.disconnect();
      }
    }

    // (g) targetCount=1 下因 allowHunting=false / 饱食且有干粮 / rawMeat>=4且缺燃料 无法猎捕时均须干净退出（resource_not_found_after_roam / missing_fuel）
    {
      const gCases = [
        {
          tag: 'allowHunting_false',
          food: 10,
          items: [{ name: 'stone_sword', count: 1 }],
          modeParams: { targetCount: 1, allowHunting: false, pollIntervalMs: 120 },
          expectedReason: 'resource_not_found_after_roam',
        },
        {
          tag: 'full_with_bread',
          food: 20,
          items: [{ name: 'bread', count: 5 }, { name: 'stone_sword', count: 1 }],
          modeParams: { targetCount: 1, allowHunting: true, pollIntervalMs: 120 },
          expectedReason: 'resource_not_found_after_roam',
        },
        {
          tag: 'raw_meat_4_no_furnace',
          food: 10,
          items: [{ name: 'porkchop', count: 4 }, { name: 'stone_sword', count: 1 }],
          modeParams: { targetCount: 1, allowHunting: true, pollIntervalMs: 120 },
          expectedReason: 'missing_fuel',
        },
      ];
      for (const gc of gCases) {
        const botG = makeMockBot({
          position: { x: 0.5, y: 64, z: 0.5 },
          food: gc.food,
          blocks: buildFlatWorldMap(-16, 16, -16, 16, 63),
          entities: {
            7008: { id: 7008, name: 'rabbit', type: 'animal', health: 3, position: { x: 4.5, y: 64, z: 0.5 } },
          },
          items: gc.items,
        });
        const connG = new McConnection(
          { address: { host: '127.0.0.1', port: 25565 }, identity: { username: `forage_g_${gc.tag}` } },
          async () => botG,
        );
        await connG.connect();
        const rtG = makeTestRuntime(`ent_fg_${gc.tag}`, `forage_g_${gc.tag}`, connG, runner, store, {
          autonomyRadiusBlocks: 24,
        });
        try {
          const runG = await rtG.runBehavior('forage', gc.modeParams);
          assert.equal(runG.ok, true);
          const gotOutcome = await waitFor(
            () => rtG.getStatus().recentOutcomes.some((o) => o.behaviorName === 'forage'),
            8000,
          );
          assert.equal(gotOutcome, true, `${gc.tag}: targetCount=1 应退出并记录 outcome`);
          const outG = rtG.getStatus().recentOutcomes.find((o) => o.behaviorName === 'forage');
          assert.equal(outG?.output?.ok, false, `${gc.tag}: output.ok 应为 false`);
          assert.equal(outG?.output?.outcome, 'failure', `${gc.tag}: output.outcome 应为 failure`);
          assert.equal(outG?.output?.reason, gc.expectedReason, `${gc.tag}: 退出原因须为 ${gc.expectedReason}`);
        } finally {
          await rtG.dispose();
          await connG.disconnect();
        }
      }
    }

    // (h) 无敌兔子 0 伤害挥剑后实体消失：绝不可虚报 killedCount >= 1
    {
      const blocksInvuln = buildFlatWorldMap(-16, 16, -16, 16, 63);
      const botInvuln = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: blocksInvuln,
        entities: {
          7009: { id: 7009, name: 'rabbit', type: 'animal', health: 8, position: { x: 2.0, y: 64, z: 0.5 } },
        },
        items: [{ name: 'stone_sword', count: 1 }],
      });
      botInvuln.attack = async (target) => {
        botInvuln._calls.attack.push({ id: target?.id ?? null, name: target?.name ?? null });
        if (target?.id === 7009 && botInvuln._entities[7009]) {
          botInvuln._entities[7009].position = { x: 7.0, y: 64, z: 0.5 };
        }
      };
      const invulnRes = await huntPassiveFood(botInvuln, {
        followEntity: async (handle) => {
          delete botInvuln._entities[handle];
          return { ok: false, reason: 'entity_missing' };
        },
      })({ handle: '7009', maxKills: 1 }, makeAliveCtx());
      assert.notEqual(invulnRes.outcome, 'success', `未造成任何掉血时实体消失绝不得误判成功击杀: ${JSON.stringify(invulnRes)}`);
      assert.equal(invulnRes.output?.killedCount ?? 0, 0, '0 伤害情况下 killedCount 必须为 0');
    }

    // (i) B#2: api.sense.scanWildFoodAnimals({ maxDistance: 0 }) 与 huntPassiveFood({ maxDistance: 0 }) 必须按 64 格视野放行而非钳为 1 格
    {
      const blocksZeroDist = buildFlatWorldMap(-24, 24, -24, 24, 63);
      const botZeroDist = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: blocksZeroDist,
        entities: {
          7010: { id: 7010, name: 'rabbit', type: 'animal', health: 3, position: { x: 20.5, y: 64, z: 0.5 } },
        },
        items: [{ name: 'stone_sword', count: 1 }],
        onKillDrop: () => ({ itemName: 'rabbit', count: 1 }),
      });
      const repZero = await store.replace('ent_zero_scan', 'look_around', `
        export const meta = {
          name: 'look_around',
          description: 'probe',
          params: {
            step: { type: 'string', default: 'zero', description: 'step' },
          },
        };
        export async function run(api, params) {
          if (params?.step === 'short') {
            return await api.sense.scanWildFoodAnimals({ maxDistance: 5 });
          }
          if (params?.step === 'huntShort') {
            return await api.actions.huntPassiveFood({ maxDistance: 5, maxKills: 1 });
          }
          if (params?.step === 'hunt') {
            return await api.actions.huntPassiveFood({ maxDistance: 0, maxKills: 1 });
          }
          return await api.sense.scanWildFoodAnimals({ maxDistance: 0 });
        }
      `, 'mc18 test maxDistance 0 and positive radius');
      assert.equal(repZero.ok, true);
      const connZero = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'forage_zero_scan' } }, async () => botZeroDist);
      await connZero.connect();
      const rtZero = makeTestRuntime('ent_zero_scan', 'forage_zero_scan', connZero, runner, store, {
        autonomyRadiusBlocks: 32,
      });
      try {
        const runZ = await rtZero.runBehavior('look_around', { step: 'zero' });
        await waitFor(() => rtZero.getStatus().recentOutcomes.some((o) => o.runId === runZ.runId), 8000);
        const outZ = rtZero.getStatus().recentOutcomes.find((o) => o.runId === runZ.runId);
        assert.equal(outZ?.output?.animals?.length, 1, `沙箱 scanWildFoodAnimals({ maxDistance: 0 }) 不得钳为 1 格: ${JSON.stringify(outZ)}`);
        assert.equal(outZ?.output?.animals?.[0]?.handle, '7010');

        const runShort = await rtZero.runBehavior('look_around', { step: 'short' });
        await waitFor(() => rtZero.getStatus().recentOutcomes.some((o) => o.runId === runShort.runId), 8000);
        const outShort = rtZero.getStatus().recentOutcomes.find((o) => o.runId === runShort.runId);
        assert.equal(outShort?.output?.animals?.length, 0, `沙箱 scanWildFoodAnimals({ maxDistance: 5 }) 须排掉 20m 兔子: ${JSON.stringify(outShort)}`);

        const runHuntShort = await rtZero.runBehavior('look_around', { step: 'huntShort' });
        await waitFor(() => rtZero.getStatus().recentOutcomes.some((o) => o.runId === runHuntShort.runId), 8000);
        const outHuntShort = rtZero.getStatus().recentOutcomes.find((o) => o.runId === runHuntShort.runId);
        assert.equal(outHuntShort?.status, 'completed', `huntShort 必须正常完成返回失败结果: ${JSON.stringify(outHuntShort)}`);
        assert.equal(outHuntShort?.output?.outcome, 'failure', `沙箱 api.actions.huntPassiveFood({ maxDistance: 5 }) 不得越界猎杀 20m 兔子: ${JSON.stringify(outHuntShort)}`);
        assert.equal(outHuntShort?.output?.reason, 'no_huntable_animal');
        assert.equal(outHuntShort?.output?.killedCount ?? 0, 0);

        const runHuntBridge = await rtZero.runBehavior('look_around', { step: 'hunt' });
        await waitFor(() => rtZero.getStatus().recentOutcomes.some((o) => o.runId === runHuntBridge.runId), 8000);
        const outHuntBridge = rtZero.getStatus().recentOutcomes.find((o) => o.runId === runHuntBridge.runId);
        assert.equal(outHuntBridge?.output?.outcome, 'success', `沙箱 api.actions.huntPassiveFood({ maxDistance: 0 }) 须成功击杀 20m 兔子: ${JSON.stringify(outHuntBridge)}`);
        assert.equal(outHuntBridge?.output?.killedCount, 1);
      } finally {
        await rtZero.dispose();
        await connZero.disconnect();
      }
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

// =========================================================================
// 4. build_temp_shelter.js 分级避难（L1/L2/L3山壁洞/L3平地3x3/玩家建筑保护）
// =========================================================================
await test('4. build_temp_shelter.js L1/L2/L3(山壁洞与平地3x3带门火把小屋) 及玩家建筑严格避让', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'mc18-shelter-'));
  try {
    const runner = new WorkerScriptRunner();
    const store = new BehaviorScriptStore({
      dataDir: join(tempRoot, 'scripts'),
      builtins: loadBuiltinBehaviors(),
      validator: runner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });

    // 4a. L1: existing reachable sheltered room in dark -> moves inside & places torch
    {
      const blocks = buildFlatWorldMap(-12, 12, -12, 12, 63, { defaultLight: 2, defaultSkyLight: 0 });
      for (let x = 4; x <= 6; x += 1) {
        for (let z = 4; z <= 6; z += 1) {
          blocks.set(`${x},66,${z}`, makeBlock('stone', { x, y: 66, z }, { light: 2, skyLight: 0 }));
        }
        for (const y of [64, 65]) {
          blocks.set(`${x},${y},4`, makeBlock('cobblestone', { x, y, z: 4 }, { light: 2 }));
          blocks.set(`${x},${y},6`, makeBlock('cobblestone', { x, y, z: 6 }, { light: 2 }));
        }
      }
      for (let z = 4; z <= 6; z += 1) {
        for (const y of [64, 65]) {
          blocks.set(`4,${y},${z}`, makeBlock('cobblestone', { x: 4, y, z }, { light: 2 }));
          blocks.set(`6,${y},${z}`, makeBlock('cobblestone', { x: 6, y, z }, { light: 2 }));
        }
      }
      // Doorway opening facing the bot (2 blocks high) so room is reachable and visible
      blocks.set('5,64,4', makeBlock('air', { x: 5, y: 64, z: 4 }, { light: 2 }));
      blocks.set('5,65,4', makeBlock('air', { x: 5, y: 65, z: 4 }, { light: 2 }));
      const bot = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks,
        items: [{ name: 'torch', count: 4 }],
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_l1' } }, async () => bot);
      await conn.connect();
      const rt = makeTestRuntime('ent_sh_l1', 'sh_l1', conn, runner, store);
      try {
        const run = await rt.runBehavior('build_temp_shelter', { searchRadius: 12 });
        assert.equal(run.ok, true);
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === run.runId), 6000);
        const out = rt.getStatus().recentOutcomes.find((o) => o.runId === run.runId);
        assert.equal(out.status, 'completed', JSON.stringify(out));
        assert.equal(out.output.tier, 'L1_existing_shelter', JSON.stringify(out));
        assert.equal(out.output.torchesPlaced, 1);
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 4b. L2: >=3 white_wool + oak_planks at night -> crafts white_bed, places safely (selfPlacedBlocks), sleeps
    {
      const blocks = buildFlatWorldMap(-12, 12, -12, 12, 63);
      const bot = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        timeOfDay: 13000,
        blocks,
        items: [
          { name: 'white_wool', count: 3 },
          { name: 'oak_planks', count: 8 },
        ],
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_l2' } }, async () => bot);
      await conn.connect();
      const rt = makeTestRuntime('ent_sh_l2', 'sh_l2', conn, runner, store);
      try {
        const run = await rt.runBehavior('build_temp_shelter', { searchRadius: 10 });
        assert.equal(run.ok, true);
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === run.runId), 6000);
        const out = rt.getStatus().recentOutcomes.find((o) => o.runId === run.runId);
        assert.equal(out.status, 'completed', JSON.stringify(out));
        assert.equal(out.output.tier, 'L2_crafted_bed', JSON.stringify(out));
        assert.equal(out.output.bedItem, 'white_bed');
        assert.equal(out.output.slept, true);
        assert.ok(rt.getStatus().selfPlacedCount >= 2, '工作台与白床均应记入 selfPlacedBlocks');
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 4c. L3-A: hillside natural dirt/stone bank -> digs 2x2x3 alcove burrow
    {
      const blocks = buildFlatWorldMap(-16, 16, -16, 16, 63);
      // Create solid hillside from x=4..8, z=-2..3, y=64..67
      for (let x = 4; x <= 8; x += 1) {
        for (let z = -2; z <= 3; z += 1) {
          for (let y = 64; y <= 67; y += 1) {
            blocks.set(`${x},${y},${z}`, makeBlock('dirt', { x, y, z }, { light: 4, skyLight: 15 }));
          }
        }
      }
      const bot = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks,
        items: [
          { name: 'cobblestone', count: 8 },
          { name: 'oak_door', count: 1 },
          { name: 'torch', count: 4 },
        ],
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_burrow' } }, async () => bot);
      await conn.connect();
      const rt = makeTestRuntime('ent_sh_burrow', 'sh_burrow', conn, runner, store);
      try {
        const run = await rt.runBehavior('build_temp_shelter', { searchRadius: 12, preferBurrow: true });
        assert.equal(run.ok, true);
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === run.runId), 8000);
        const out = rt.getStatus().recentOutcomes.find((o) => o.runId === run.runId);
        assert.equal(out.status, 'completed', JSON.stringify(out));
        assert.equal(out.output.tier, 'L3_hillside_burrow', JSON.stringify(out));
        assert.ok(out.output.dugCount >= 8, `山体 2x2x3 挖洞数应充足: ${out.output.dugCount}`);
        assert.ok(
          out.output.torchesPlaced >= 1,
          `4c torch failed: out=${JSON.stringify(out.output)} places=${JSON.stringify(bot._calls.placeBlock)} digs=${JSON.stringify(bot._calls.dig.length)} state=${JSON.stringify(bot._state)}`,
        );
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 4d. L3-B: pure flat outdoors -> 3x3 enclosed roofed hut + wooden door + interior torch + selfPlacedBlocks + ActionLog coords
    {
      const blocks = buildFlatWorldMap(-15, 15, -15, 15, 63);
      const actionLogs = [];
      const bot = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks,
        items: [
          { name: 'cobblestone', count: 32 },
          { name: 'oak_planks', count: 10 },
          { name: 'torch', count: 4 },
        ],
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_hut' } }, async () => bot);
      await conn.connect();
      const rt = makeTestRuntime('ent_sh_hut', 'sh_hut', conn, runner, store, {
        onActionRecord: (e) => actionLogs.push(e),
      });
      try {
        const run = await rt.runBehavior('build_temp_shelter', { searchRadius: 10, preferBurrow: false });
        assert.equal(run.ok, true);
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === run.runId), 10_000);
        const out = rt.getStatus().recentOutcomes.find((o) => o.runId === run.runId);
        assert.equal(out.status, 'completed', JSON.stringify(out));
        assert.equal(out.output.tier, 'L3_enclosed_hut', JSON.stringify(out));
        assert.equal(out.output.doorPlaced, true, '必须安装可交互木门');
        assert.ok(out.output.torchesPlaced >= 1, '必须放置室内火把');
        const c = out.output.position;
        const dp = out.output.doorPosition;
        assert.ok(dp && Math.abs(dp.x - c.x) + Math.abs(dp.z - c.z) === 1 && dp.y === c.y, `门口坐标应位于 3x3 小屋四周邻边: ${JSON.stringify(out.output)}`);
        const doorBlk = bot.blockAt(makeVec3(dp.x, dp.y, dp.z));
        assert.ok(doorBlk && doorBlk.name.endsWith('_door'), '门口必须是真实木门');
        // Solid roof blocks spiders directly above center & walls
        for (let ox = -1; ox <= 1; ox += 1) {
          for (let oz = -1; oz <= 1; oz += 1) {
            const roof = bot.blockAt(makeVec3(c.x + ox, c.y + 2, c.z + oz));
            assert.ok(roof && roof.name !== 'air', `屋顶 (${c.x + ox},${c.y + 2},${c.z + oz}) 必须实心封闭防蜘蛛`);
          }
        }
        assert.ok(rt.getStatus().selfPlacedCount >= 24, '自建墙顶门火把均须计入 selfPlacedBlocks');
        assert.ok(
          actionLogs.some((l) => l.activityName === 'build_temp_shelter' && l.summary.includes(`(${c.x}, ${c.y}, ${c.z})`)),
          'ActionLog 必须含庇护所整数坐标',
        );
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 4e. Non-selfPlaced player structure nearby -> strictly refuses L3 burrow/hut!
    {
      const blocks = buildFlatWorldMap(-12, 12, -12, 12, 63);
      blocks.set('3,64,1', makeBlock('chest', { x: 3, y: 64, z: 1 }));
      const bot = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks,
        items: [
          { name: 'cobblestone', count: 32 },
          { name: 'oak_door', count: 1 },
          { name: 'torch', count: 4 },
        ],
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_prot' } }, async () => bot);
      await conn.connect();
      const rt = makeTestRuntime('ent_sh_prot', 'sh_prot', conn, runner, store);
      try {
        const run = await rt.runBehavior('build_temp_shelter', { searchRadius: 10 });
        assert.equal(run.ok, true);
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === run.runId), 6000);
        const out = rt.getStatus().recentOutcomes.find((o) => o.runId === run.runId);
        assert.equal(out.output.ok, false);
        assert.equal(out.output.reason, 'player_structure_nearby');
        assert.equal(bot._calls.dig.length, 0, '严禁挖掘玩家建筑周围地形');
        assert.equal(bot._calls.placeBlock.length, 0, '严禁在玩家建筑旁覆盖搭盖');
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 4f. preferBurrow=true over flat terrain with 1-high dirt bump falls back cleanly to L3_enclosed_hut & clears short_grass/snow
    {
      const blocks = buildFlatWorldMap(-14, 14, -14, 14, 63);
      // 1-high bump only (not a valid 2x2x3 cave) + foliage/snow scattered across nearby open flat tiles
      blocks.set('5,64,0', makeBlock('dirt', { x: 5, y: 64, z: 0 }));
      blocks.set('5,64,1', makeBlock('dirt', { x: 5, y: 64, z: 1 }));
      for (let x = -4; x <= 4; x += 1) {
        for (let z = -4; z <= 4; z += 1) {
          if (Math.abs(x) <= 1 && Math.abs(z) <= 1) continue;
          blocks.set(`${x},64,${z}`, makeBlock((x + z) % 2 === 0 ? 'short_grass' : 'snow', { x, y: 64, z }));
        }
      }
      const bot = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks,
        items: [
          { name: 'cobblestone', count: 32 },
          { name: 'oak_door', count: 1 },
          { name: 'torch', count: 4 },
        ],
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_fb' } }, async () => bot);
      await conn.connect();
      const rt = makeTestRuntime('ent_sh_fb', 'sh_fb', conn, runner, store);
      try {
        const run = await rt.runBehavior('build_temp_shelter', { searchRadius: 10, preferBurrow: true });
        assert.equal(run.ok, true);
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === run.runId), 10_000);
        const out = rt.getStatus().recentOutcomes.find((o) => o.runId === run.runId);
        assert.equal(out.status, 'completed', JSON.stringify(out));
        assert.equal(out.output.tier, 'L3_enclosed_hut', '不完整 1 格土包不可强行挖洞，应回退至平地 3x3 小屋');
        assert.equal(out.output.doorPlaced, true);
        assert.ok(
          bot._calls.dig.some((d) => d.name === 'short_grass' || d.name === 'snow'),
          '平地建屋前必须先清理地表杂草或雪层',
        );
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 4g. 7-11 block player structure on narrow flat platform surrounded by loaded water (clear around bot at x=0, blocks all candidate hut centers) -> refuses L3
    {
      const blocks = buildFlatWorldMap(-12, 12, -12, 12, 63, { floorBlock: 'water' });
      for (let bx = 2; bx <= 12; bx += 1) {
        for (let bz = -2; bz <= 2; bz += 1) {
          blocks.set(`${bx},63,${bz}`, makeBlock('grass_block', { x: bx, y: 63, z: bz }));
        }
      }
      for (const bx of [0, 1]) {
        blocks.set(`${bx},63,0`, makeBlock('grass_block', { x: bx, y: 63, z: 0 }));
      }
      blocks.set('9,64,0', makeBlock('oak_planks', { x: 9, y: 64, z: 0 }));
      blocks.set('9,65,0', makeBlock('oak_planks', { x: 9, y: 65, z: 0 }));
      const bot = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks,
        items: [
          { name: 'cobblestone', count: 32 },
          { name: 'oak_door', count: 1 },
          { name: 'torch', count: 4 },
        ],
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_farprot' } }, async () => bot);
      await conn.connect();
      const rt = makeTestRuntime('ent_sh_farprot', 'sh_farprot', conn, runner, store);
      try {
        const run = await rt.runBehavior('build_temp_shelter', { searchRadius: 10 });
        assert.equal(run.ok, true);
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === run.runId), 8000);
        const out = rt.getStatus().recentOutcomes.find((o) => o.runId === run.runId);
        assert.ok(out && out.output, `Expected structured failure output in 4g, got: ${JSON.stringify(out)}`);
        assert.equal(out.output.ok, false, JSON.stringify(out));
        assert.equal(out.output.reason, 'player_structure_nearby', '选址周边 8 格存在人造木板建筑必须拦截');
        assert.equal(bot._calls.dig.length, 0);
        assert.equal(bot._calls.placeBlock.length, 0);
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 4h. Creeper proximity abort + insufficient materials + mid-run abort
    {
      const blocks = buildFlatWorldMap(-12, 12, -12, 12, 63);
      const entities = { 701: { id: 701, name: 'creeper', type: 'mob', position: { x: 5.0, y: 64, z: 0.5 } } };
      const bot = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks,
        entities,
        items: [{ name: 'cobblestone', count: 5 }],
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_fail' } }, async () => bot);
      await conn.connect();
      const rt = makeTestRuntime('ent_sh_fail', 'sh_fail', conn, runner, store);
      try {
        const rCreeper = await rt.runBehavior('build_temp_shelter', { searchRadius: 10 });
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === rCreeper.runId), 6000);
        const oCreeper = rt.getStatus().recentOutcomes.find((o) => o.runId === rCreeper.runId);
        assert.equal(oCreeper.output.reason, 'creeper_nearby');

        delete bot._entities[701];
        const rShort = await rt.runBehavior('build_temp_shelter', { searchRadius: 10 });
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === rShort.runId), 6000);
        const oShort = rt.getStatus().recentOutcomes.find((o) => o.runId === rShort.runId);
        assert.equal(oShort.output.ok, false);
        assert.equal(oShort.output.reason, 'insufficient_shelter_materials');
        assert.equal(bot._calls.placeBlock.length, 0);

        const buildScript = loadBuiltinBehaviors().find((b) => b.name === 'build_temp_shelter').code;
        let onMoveStarted;
        const moveStartedP = new Promise((r) => { onMoveStarted = r; });
        const runHandle = runner.start(
          buildScript,
          { searchRadius: 10 },
          {
            sense: {
              nearbyHostiles: () => ({ hostiles: [] }),
              vitals: () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 }, sheltered: false }),
              inventory: () => ({ readable: true, emptySlots: 20, items: [{ name: 'cobblestone', count: 32 }, { name: 'oak_door', count: 1 }] }),
              findUtilityBlock: () => ({ found: false }),
              findSafeSpot: () => ({ found: false }),
              inspectShelterArea: () => ({
                playerStructureNearby: { blocked: false },
                burrow: { found: false },
                flatHut: {
                  found: true,
                  center: { x: 4, y: 64, z: 0 },
                  outsidePos: { x: 4.5, y: 64, z: 2.5 },
                  insidePos: { x: 4.5, y: 64, z: 0.5 },
                  doorPos: { x: 4, y: 64, z: 1 },
                  interiorTorchPos: { x: 4, y: 65, z: 0 },
                  clearPositions: [],
                  wallPositions: [],
                  roofPositions: [],
                },
              }),
            },
            actions: {
              moveNear: async () => {
                onMoveStarted();
                await new Promise((r) => setTimeout(r, 800));
                return { ok: false, outcome: 'aborted' };
              },
            },
          },
          { timeoutMs: 8000 },
        );
        await moveStartedP;
        const abortDone = await runHandle.stop('halt_test');
        assert.ok(
          abortDone.status === 'aborted' || abortDone.output?.reason === 'aborted' || abortDone.status === 'stopped',
          `中途 stop/abort 必须立刻退出: ${JSON.stringify(abortDone)}`,
        );
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 4i. L1a unoccupied existing bed at night + symmetric double-block selfPlacedBlocks (bed head & door upper)
    {
      const blocks = buildFlatWorldMap(-12, 12, -12, 12, 63);
      for (let x = 2; x <= 6; x += 1) {
        for (let z = -2; z <= 2; z += 1) {
          blocks.set(`${x},66,${z}`, makeBlock('oak_planks', { x, y: 66, z }));
        }
      }
      blocks.set('4,64,0', makeBlock('white_bed', { x: 4, y: 64, z: 0 }, { props: { part: 'foot', occupied: false } }));
      blocks.set('5,64,0', makeBlock('white_bed', { x: 5, y: 64, z: 0 }, { props: { part: 'head', occupied: false } }));
      const bot = makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, timeOfDay: 14000, blocks });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_bed' } }, async () => bot);
      await conn.connect();
      const rt = makeTestRuntime('ent_sh_bed', 'sh_bed', conn, runner, store);
      try {
        const run = await rt.runBehavior('build_temp_shelter', { searchRadius: 10, trySleep: true });
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === run.runId), 6000);
        const out = rt.getStatus().recentOutcomes.find((o) => o.runId === run.runId);
        assert.equal(out.status, 'completed', JSON.stringify(out));
        assert.equal(out.output.tier, 'L1_existing_bed');
        assert.equal(out.output.slept, true);
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }

      // Verify double-block selfPlacedBlocks symmetry when MC server clears paired half inside dig()
      // Plus verify adjacent separate bed stays untouched in selfPlacedBlocks
      const repPlace = await store.replace('ent_dbl', 'look_around', `
        export const meta = { name: 'look_around', description: 'test', params: {} };
        export async function run(api) {
          await api.actions.place({ position: { x: 2, y: 64, z: 0 }, itemName: 'white_bed' });
          await api.actions.place({ position: { x: 2, y: 64, z: 1 }, itemName: 'white_bed' });
          await api.actions.place({ position: { x: -2, y: 64, z: 0 }, itemName: 'oak_door' });
          return { placed: true };
        }
      `, 'mc18 test place');
      assert.equal(repPlace.ok, true);
      const blocksDbl = buildFlatWorldMap(-8, 8, -8, 8, 63);
      const botDbl = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: blocksDbl,
        items: [{ name: 'white_bed', count: 2 }, { name: 'oak_door', count: 1 }],
      });
      const connDbl = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_dbl' } }, async () => botDbl);
      await connDbl.connect();
      const rtDbl = makeTestRuntime('ent_dbl', 'sh_dbl', connDbl, runner, store);
      try {
        const rPlace = await rtDbl.runBehavior('look_around', {});
        await waitFor(() => rtDbl.getStatus().recentOutcomes.some((o) => o.runId === rPlace.runId), 6000);
        // 2 beds (foot + head each = 4) + door (lower + upper = 2) = 6 tracked coordinates
        assert.equal(rtDbl.getStatus().selfPlacedCount, 6, '两张床头尾与木门上下共 6 格均须计入 selfPlacedBlocks');
        // Now dig bed 1 foot and door lower via custom script and confirm bed 1 + door clear while bed 2 stays tracked
        const repDig = await store.replace('ent_dbl', 'equip_item', `
          export const meta = { name: 'equip_item', description: 'test', params: {} };
          export async function run(api) {
            await api.actions.dig({ position: { x: 2, y: 64, z: 0 } });
            await api.actions.dig({ position: { x: -2, y: 64, z: 0 } });
            return { dug: true };
          }
        `, 'mc18 test clear');
        assert.equal(repDig.ok, true);
        const rDig = await rtDbl.runBehavior('equip_item', {});
        await waitFor(() => rtDbl.getStatus().recentOutcomes.some((o) => o.runId === rDig.runId), 6000);
        assert.equal(rtDbl.getStatus().selfPlacedCount, 2, '服务端清空床对侧格后仍应精确清除自身配对两格并保留邻床两格');
      } finally {
        await rtDbl.dispose();
        await connDbl.disconnect();
      }
    }

    // 4j. inspectShelterArea unloaded boundary fail-closed (no bed fallback) + flat hut 23-block & doorway AABB distance >= 1.35
    {
      const unloadedBlocks = buildFlatWorldMap(-5, 5, -5, 5, 63); // edge at +/-5 leaves r=8 outer ring unloaded
      const botUnloaded = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: unloadedBlocks,
        items: [
          { name: 'white_wool', count: 3 },
          { name: 'oak_planks', count: 8 },
          { name: 'cobblestone', count: 32 },
        ],
      });
      const areaCheck = inspectShelterArea(botUnloaded, { searchRadius: 10 });
      assert.equal(areaCheck.playerStructureNearby.blocked, true);
      assert.equal(areaCheck.playerStructureNearby.reason, 'unloaded_terrain', '未加载外环边界必须 fail-closed 判为 unloaded_terrain');

      const connU = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_unload' } }, async () => botUnloaded);
      await connU.connect();
      const rtU = makeTestRuntime('ent_sh_unload', 'sh_unload', connU, runner, store);
      try {
        const runU = await rtU.runBehavior('build_temp_shelter', { searchRadius: 10 });
        await waitFor(() => rtU.getStatus().recentOutcomes.some((o) => o.runId === runU.runId), 6000);
        const outU = rtU.getStatus().recentOutcomes.find((o) => o.runId === runU.runId);
        assert.equal(outU.output.ok, false);
        assert.equal(outU.output.reason, 'unloaded_terrain', '未加载边界绝不允许降级原地放床');
        assert.equal(botUnloaded._calls.placeBlock.length, 0);
      } finally {
        await rtU.dispose();
        await connU.disconnect();
      }

      // Check flat hut doorway AABB distance >= 1.35 before placing door + 23 wall/roof blocks
      const blocksHut = buildFlatWorldMap(-15, 15, -15, 15, 63);
      const botHut = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks: blocksHut,
        items: [
          { name: 'cobblestone', count: 24 },
          { name: 'oak_door', count: 1 },
          { name: 'torch', count: 2 },
        ],
      });
      let doorPlaceDist = null;
      const origPlace = botHut.placeBlock.bind(botHut);
      botHut.placeBlock = async (refBlock, faceVector) => {
        if (botHut.heldItem?.name?.endsWith('_door')) {
          const dx = Math.floor(refBlock.position.x + faceVector.x) + 0.5 - botHut._state.x;
          const dz = Math.floor(refBlock.position.z + faceVector.z) + 0.5 - botHut._state.z;
          doorPlaceDist = Math.hypot(dx, dz);
        }
        return await origPlace(refBlock, faceVector);
      };
      const connH = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_door_aabb' } }, async () => botHut);
      await connH.connect();
      const rtH = makeTestRuntime('ent_sh_aabb', 'sh_door_aabb', connH, runner, store);
      try {
        const runH = await rtH.runBehavior('build_temp_shelter', { searchRadius: 10, preferBurrow: false });
        await waitFor(() => rtH.getStatus().recentOutcomes.some((o) => o.runId === runH.runId), 8000);
        const outH = rtH.getStatus().recentOutcomes.find((o) => o.runId === runH.runId);
        assert.equal(outH.status, 'completed', JSON.stringify(outH));
        assert.equal(outH.output.tier, 'L3_enclosed_hut');
        assert.equal(outH.output.placedBlocks.filter((b) => b.block === 'cobblestone').length, 23, '平地小屋墙+顶必须满建 23 块');
        assert.ok(doorPlaceDist !== null && doorPlaceDist >= 1.35, `放木门时距门格中心须 >= 1.35 避免 AABB self_blocking，实际 ${doorPlaceDist}`);
      } finally {
        await rtH.dispose();
        await connH.disconnect();
      }
    }

    // 4k (P0 #1, P1 #2-#4 & P2 #7/#12): real CharacterRuntime api.actions.moveNear({ distance: 0.2 }) multi-step convergence, watchdog moveNear isolation, L1b far-table return & honest failure, pre-seal burrow bed prep
    {
      // P0 #1 + P2 #7: Real CharacterRuntime api.actions.moveNear({ distance: 0.2 }) converges via multi-step nudge (no 0.5m clamp)
      const tmpNav = mkdtempSync(join(tmpdir(), 'mc18-rt-nav-'));
      try {
        const storeNav = new BehaviorScriptStore({
          dataDir: join(tmpNav, 'scripts'),
          builtins: loadBuiltinBehaviors(),
          validator: runner,
          apiReference: BEHAVIOR_API_REFERENCE,
        });
        await storeNav.replace('ent_nav_p0', 'look_around', `
          export const meta = { name: 'look_around', description: 'nav02', params: {} };
          export async function run(api) {
            return await api.actions.moveNear({ position: { x: 4.5, y: 64, z: 0.5 }, distance: 0.2, timeoutMs: 3000 });
          }
        `, 'test moveNear 0.2 through CharacterRuntime');
        const blocksNav = buildFlatWorldMap(-8, 8, -8, 8, 63);
        const botNav = makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: blocksNav });
        let nudgeCount = 0;
        botNav.pathfinder.goto = async () => {
          botNav._state.x = 4.02; // 0.48m from inside center (4.5, 0.5): would pass >=0.5 clamp without nudging!
          botNav._state.z = 0.5;
        };
        botNav.setControlState = (ctrl, val) => {
          if (ctrl === 'forward' && val) {
            nudgeCount += 1;
            botNav._state.x += -Math.sin(botNav._state.yaw) * 0.21;
            botNav._state.z += -Math.cos(botNav._state.yaw) * 0.21;
          }
        };
        const connNav = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'nav_p0' } }, async () => botNav);
        await connNav.connect();
        const rtNav = makeTestRuntime('ent_nav_p0', 'nav_p0', connNav, runner, storeNav);
        try {
          const runNav = await rtNav.runBehavior('look_around', {});
          assert.equal(runNav.ok, true);
          await waitFor(() => rtNav.getStatus().recentOutcomes.some((o) => o.runId === runNav.runId), 6000);
          const navOut = rtNav.getStatus().recentOutcomes.find((o) => o.runId === runNav.runId)?.output;
          assert.equal(navOut?.outcome, 'success', `CharacterRuntime 必须透传 distance=0.2 完成多步微调: ${JSON.stringify(navOut)}`);
          assert.ok(nudgeCount >= 2, `0.48m -> <=0.2m 应触发多步 nudge（实 ${nudgeCount} 步）`);
          assert.ok(Math.hypot(botNav._state.x - 4.5, botNav._state.z - 0.5) <= 0.2, `最终距格中心须 <= 0.2m: ${botNav._state.x}`);
        } finally {
          await rtNav.dispose();
          await connNav.disconnect();
        }
      } finally {
        rmSync(tmpNav, { recursive: true, force: true });
      }

      // P1 #2: actions.moveNear aborted cleanly when P1 reflex preempts active task
      {
        const tmpMwd = mkdtempSync(join(tmpdir(), 'mc18-rt-mwd-'));
        try {
          const storeMwd = new BehaviorScriptStore({
            dataDir: join(tmpMwd, 'scripts'),
            builtins: loadBuiltinBehaviors(),
            validator: runner,
            apiReference: BEHAVIOR_API_REFERENCE,
          });
          await storeMwd.replace('ent_mwd', 'look_around', `
            export const meta = { name: 'look_around', description: 'wd move', params: {} };
            export async function run(api) {
              const r = await api.actions.moveNear({ position: { x: 5.5, y: 64, z: 0.5 }, distance: 0.5, timeoutMs: 3000 });
              return { moveOut: r };
            }
          `, 'test moveNear reflex interruption');
          const blocksMwd = buildFlatWorldMap(-10, 10, -10, 10, 63);
          const botMwd = makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: blocksMwd });
          let enteredGoto;
          const enteredGotoP = new Promise((r) => { enteredGoto = r; });
          let releaseGoto;
          const releaseGotoP = new Promise((r) => { releaseGoto = r; });
          botMwd.pathfinder.goto = async () => {
            enteredGoto();
            await releaseGotoP;
          };
          let fakeNow = 20_000;
          const connMwd = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'mwd' } }, async () => botMwd);
          await connMwd.connect();
          const rtMwd = makeTestRuntime('ent_mwd', 'mwd', connMwd, runner, storeMwd, {
            stuckTimeoutMs: 300,
            now: () => fakeNow,
          });
          try {
            const mRes = await rtMwd.runBehavior('look_around', {});
            assert.equal(mRes.ok, true);
            await enteredGotoP;
            const stopP = rtMwd.stopBehavior('interrupt-movenear');
            releaseGoto();
            await stopP;
            await waitFor(() => rtMwd.getStatus().recentOutcomes.some((o) => o.runId === mRes.runId), 4000, 10);
            const outcome = rtMwd.getStatus().recentOutcomes.find((o) => o.runId === mRes.runId);
            assert.ok(outcome && (outcome.status === 'stopped' || outcome.status === 'aborted' || outcome.output?.moveOut?.outcome === 'interrupted'), `抢占后 moveNear 必须判为中断/中止: ${JSON.stringify(outcome)}`);
          } finally {
            releaseGoto?.();
            await rtMwd.dispose();
            await connMwd.disconnect();
          }
        } finally {
          rmSync(tmpMwd, { recursive: true, force: true });
        }
      }

      // P1 #3/#4: L1b walks back inside reach cleanly when outdoor crafting_table sits behind non-collinear side wall, AND fails honestly if shelter lost
      {
        const blocksL1b = buildFlatWorldMap(-16, 16, -16, 16, 63);
        // Existing 2x2 interior sheltered stone room at x=1..4, z=-1..2 (interior x=2..3, z=0..1) with doorway ONLY at (1,64..65,0)
        for (let x = 1; x <= 4; x += 1) {
          for (let z = -1; z <= 2; z += 1) {
            blocksL1b.set(`${x},66,${z}`, makeBlock('stone', { x, y: 66, z }));
            if (x === 1 || x === 4 || z === -1 || z === 2) {
              blocksL1b.set(`${x},64,${z}`, makeBlock('cobblestone', { x, y: 64, z }));
              blocksL1b.set(`${x},65,${z}`, makeBlock('cobblestone', { x, y: 65, z }));
            }
          }
        }
        blocksL1b.set('1,64,0', makeBlock('air', { x: 1, y: 64, z: 0 }));
        blocksL1b.set('1,65,0', makeBlock('air', { x: 1, y: 65, z: 0 }));
        // Non-collinear outdoor crafting_table behind the z=2 side wall at (3, 64, 4): visible via (3,65,2) glass window, but wall+glass blocks direct walk sight
        blocksL1b.set('3,65,2', makeBlock('glass', { x: 3, y: 65, z: 2 }));
        blocksL1b.set('3,64,4', makeBlock('crafting_table', { x: 3, y: 64, z: 4 }));
        const botL1b = makeMockBot({
          position: { x: 3.5, y: 64, z: 1.5 }, // starts already inside shelter!
          timeOfDay: 14000,
          blocks: blocksL1b,
          items: [
            { name: 'white_wool', count: 3 },
            { name: 'oak_planks', count: 4 },
            { name: 'torch', count: 2 },
          ],
        });
        let botPosAtBedPlace = null;
        let movesBeforeBedPlace = null;
        const origPlaceL1b = botL1b.placeBlock.bind(botL1b);
        botL1b.placeBlock = async (refBlock, faceVector) => {
          if (botL1b.heldItem?.name?.endsWith('_bed')) {
            botPosAtBedPlace = { x: botL1b._state.x, y: botL1b._state.y, z: botL1b._state.z };
            movesBeforeBedPlace = botL1b._calls.moves.slice();
          }
          return origPlaceL1b(refBlock, faceVector);
        };
        const connL1b = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_l1b_bed' } }, async () => botL1b);
        await connL1b.connect();
        const rtL1b = makeTestRuntime('ent_sh_l1b_bed', 'sh_l1b_bed', connL1b, runner, store);
        try {
          const runL1b = await rtL1b.runBehavior('build_temp_shelter', { searchRadius: 12, trySleep: true });
          await waitFor(() => rtL1b.getStatus().recentOutcomes.some((o) => o.runId === runL1b.runId), 8000);
          const outL1b = rtL1b.getStatus().recentOutcomes.find((o) => o.runId === runL1b.runId);
          assert.equal(outL1b?.status, 'completed', JSON.stringify(outL1b));
          assert.equal(outL1b?.output?.tier, 'L2_bed_in_shelter', `L1b 侧墙非共线室外工作台合床后必须回到室内合法站位放床成功: ${JSON.stringify(outL1b)}`);
          assert.equal(outL1b?.output?.slept, true);
          assert.ok(Array.isArray(movesBeforeBedPlace), '必须记录 placeBlock(white_bed) 之前的 moves 切片');
          const tableMoveIdx = movesBeforeBedPlace.findIndex((m) => m.z >= 3.5);
          assert.ok(tableMoveIdx >= 0, `放床前必须先移向室外工作台 (3,64,4): movesBefore=${JSON.stringify(movesBeforeBedPlace)}`);
          assert.ok(
            movesBeforeBedPlace.slice(tableMoveIdx + 1).some((m) => m.x >= 2 && m.x < 4 && m.z >= 0 && m.z < 2),
            `必须在调用 placeBlock(white_bed) 之前已回到室内 [2,4)x[0,2): movesBefore=${JSON.stringify(movesBeforeBedPlace)}`,
          );
          assert.ok(
            botPosAtBedPlace !== null &&
              botPosAtBedPlace.x >= 2 &&
              botPosAtBedPlace.x < 4 &&
              botPosAtBedPlace.z >= 0 &&
              botPosAtBedPlace.z < 2,
            `调用 placeBlock(white_bed) 瞬间实体位置必须在室内 [2,4)x[0,2): pos=${JSON.stringify(botPosAtBedPlace)}`,
          );
        } finally {
          await rtL1b.dispose();
          await connL1b.disconnect();
        }

        // L1b failure honesty: if bed place fails AND bot cannot reach shelter (stays unsheltered outside), MUST NOT claim status='sheltered'
        const buildScriptCode = loadBuiltinBehaviors().find((b) => b.name === 'build_temp_shelter').code;
        let shelteredNow = true;
        let atTable = false;
        const l1bFailRes = await runner.start(
          buildScriptCode,
          { searchRadius: 10, trySleep: true },
          {
            sense: {
              nearbyHostiles: () => ({ hostiles: [] }),
              vitals: () => ({
                health: 20,
                food: 20,
                timeOfDay: 14000,
                position: atTable ? { x: -6.5, y: 64, z: 0.5 } : { x: 2.5, y: 64, z: 0.5 },
                sheltered: shelteredNow,
              }),
              inventory: () => ({
                readable: true,
                emptySlots: 20,
                items: [{ name: 'white_wool', count: 3 }, { name: 'oak_planks', count: 4 }],
                tools: [],
              }),
              findUtilityBlock: (a) => a?.kind === 'crafting_table' ? { found: true, position: { x: -6, y: 64, z: 0 } } : { found: false },
              findSafeSpot: () => ({ found: true, position: { x: 2, y: 64, z: 1 } }),
              lightAt: () => ({ known: true, combined: 12 }),
            },
            actions: {
              moveNear: async (args) => {
                if (args?.position?.x < 0) {
                  atTable = true;
                  shelteredNow = false;
                  return { ok: true, outcome: 'success' };
                }
                return { ok: false, outcome: 'failure', reason: 'path_blocked' }; // blocked returning to shelter!
              },
              craft: async () => ({ ok: true, outcome: 'success', craftedCount: 1 }),
              place: async () => ({ ok: false, outcome: 'failure', reason: 'place_bed_failed' }),
            },
          },
          { timeoutMs: 8000 },
        ).done;
        assert.equal(l1bFailRes.output?.ok, false, `L1b 放床失败且回不去掩体滞留屋外时绝不可伪报 sheltered: ${JSON.stringify(l1bFailRes)}`);

        // R7 P1 #1: Initial goto stops off-center at cx + 0.95 (HALF_W=0.3 overlaps adjacent bed block [3,4]) -> mv(..., 0.2) nudge separates AABB so placeBlock succeeds cleanly
        const blocksOff = buildFlatWorldMap(-10, 10, -10, 10, 63);
        for (let x = 2; x <= 4; x += 1) {
          for (let z = 0; z <= 2; z += 1) {
            blocksOff.set(`${x},66,${z}`, makeBlock('stone', { x, y: 66, z }));
            if (x === 4 || z === 0 || z === 2) {
              blocksOff.set(`${x},64,${z}`, makeBlock('cobblestone', { x, y: 64, z }));
              blocksOff.set(`${x},65,${z}`, makeBlock('cobblestone', { x, y: 65, z }));
            }
          }
        }
        const botOff = makeMockBot({
          position: { x: 0.5, y: 64, z: 1.5 }, // starts outside; L1 moves inside to (2,64,1) where goto lands off-center at x=2.95
          timeOfDay: 14000,
          blocks: blocksOff,
          items: [{ name: 'white_bed', count: 1 }],
        });
        botOff.pathfinder.goto = async (goal) => {
          const gx = goal.x ?? botOff._state.x;
          const gz = goal.z ?? botOff._state.z;
          const tx = Math.floor(gx) + 0.95; // intentionally off-center near eastern block boundary
          const ty = goal.y ?? botOff._state.y;
          const tz = Math.floor(gz) + 0.5;
          botOff._calls.moves.push({ x: tx, y: ty, z: tz });
          botOff._state.x = tx;
          botOff._state.y = ty;
          botOff._state.z = tz;
        };
        let offNudgeSteps = 0;
        botOff.setControlState = (ctrl, pressed) => {
          if (ctrl === 'forward' && pressed) {
            offNudgeSteps += 1;
            botOff._state.x += -Math.sin(botOff._state.yaw) * 0.22;
            botOff._state.z += -Math.cos(botOff._state.yaw) * 0.22;
          }
        };
        let offPosAtPlace = null;
        const origPlaceOff = botOff.placeBlock.bind(botOff);
        botOff.placeBlock = async (refBlock, faceVector) => {
          if (botOff.heldItem?.name?.endsWith('_bed')) {
            offPosAtPlace = { x: botOff._state.x, y: botOff._state.y, z: botOff._state.z };
          }
          return origPlaceOff(refBlock, faceVector);
        };
        const offRecords = [];
        const connOff = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_off_nudge' } }, async () => botOff);
        await connOff.connect();
        const rtOff = makeTestRuntime('ent_sh_off', 'sh_off_nudge', connOff, runner, store, {
          onActionRecord: (rec) => offRecords.push(rec),
        });
        try {
          const runOff = await rtOff.runBehavior('build_temp_shelter', { searchRadius: 8, trySleep: true, placeTorches: false });
          await waitFor(() => rtOff.getStatus().recentOutcomes.some((o) => o.runId === runOff.runId), 8000);
          const outOff = rtOff.getStatus().recentOutcomes.find((o) => o.runId === runOff.runId);
          assert.equal(outOff?.status, 'completed', JSON.stringify(outOff));
          assert.equal(outOff?.output?.tier, 'L2_bed_in_shelter', `偏离中心停在 cx+0.95 时经精确微调后放床必须成功: ${JSON.stringify(outOff)}`);
          assert.equal(outOff?.output?.slept, true);
          assert.ok(offNudgeSteps >= 1, 'tolerance=0.15 必须触发 nudgeTowardTarget 精确微调');
          assert.ok(offPosAtPlace !== null && offPosAtPlace.x <= 2.65 && offPosAtPlace.x + 0.3 <= 2.95, `放床瞬间已从 2.95 退至 <=2.65 脱开 HALF_W=0.3 AABB: ${JSON.stringify(offPosAtPlace)}`);
          assert.ok(botOff._calls.placeBlock.some((c) => c.placedName === 'white_bed' && c.dest.x === 3 && c.dest.z === 1), '必须实际在 (3,64,1) 成功放置 white_bed');
        } finally {
          await rtOff.dispose();
          await connOff.disconnect();
        }

        // R8 P1 #1: Indoor stop at cx + 0.74 (0.24m off-center toward adjacent bed [3,4]) -> mv(..., 0.15) still fires and ensures >=5cm AABB margin
        const blocksEdge = buildFlatWorldMap(-10, 10, -10, 10, 63);
        for (let x = 2; x <= 4; x += 1) {
          for (let z = 0; z <= 2; z += 1) {
            blocksEdge.set(`${x},66,${z}`, makeBlock('stone', { x, y: 66, z }));
            if (x === 4 || z === 0 || z === 2) {
              blocksEdge.set(`${x},64,${z}`, makeBlock('cobblestone', { x, y: 64, z }));
              blocksEdge.set(`${x},65,${z}`, makeBlock('cobblestone', { x, y: 65, z }));
            }
          }
        }
        const botEdge = makeMockBot({
          position: { x: 2.74, y: 64, z: 1.5 }, // starts already inside at cx + 0.74 (self.x + 0.3 = 3.04 overlaps [3,4])
          timeOfDay: 14000,
          blocks: blocksEdge,
          items: [{ name: 'white_bed', count: 1 }],
        });
        botEdge.pathfinder.goto = async (goal) => {
          const gx = goal.x ?? botEdge._state.x;
          const gz = goal.z ?? botEdge._state.z;
          const tx = Math.floor(gx) + 0.74; // stops at 0.24m edge offset
          const ty = goal.y ?? botEdge._state.y;
          const tz = Math.floor(gz) + 0.5;
          botEdge._calls.moves.push({ x: tx, y: ty, z: tz });
          botEdge._state.x = tx;
          botEdge._state.y = ty;
          botEdge._state.z = tz;
        };
        let edgeNudgeSteps = 0;
        botEdge.setControlState = (ctrl, pressed) => {
          if (ctrl === 'forward' && pressed) {
            edgeNudgeSteps += 1;
            botEdge._state.x += -Math.sin(botEdge._state.yaw) * 0.1;
            botEdge._state.z += -Math.cos(botEdge._state.yaw) * 0.1;
          }
        };
        let edgePosAtPlace = null;
        const origPlaceEdge = botEdge.placeBlock.bind(botEdge);
        botEdge.placeBlock = async (refBlock, faceVector) => {
          if (botEdge.heldItem?.name?.endsWith('_bed')) {
            edgePosAtPlace = { x: botEdge._state.x, y: botEdge._state.y, z: botEdge._state.z };
          }
          return origPlaceEdge(refBlock, faceVector);
        };
        const edgeRecords = [];
        const connEdge = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_edge_74' } }, async () => botEdge);
        await connEdge.connect();
        const rtEdge = makeTestRuntime('ent_sh_edge', 'sh_edge_74', connEdge, runner, store, {
          onActionRecord: (rec) => edgeRecords.push(rec),
        });
        try {
          const runEdge = await rtEdge.runBehavior('build_temp_shelter', { searchRadius: 8, trySleep: true, placeTorches: false });
          await waitFor(() => rtEdge.getStatus().recentOutcomes.some((o) => o.runId === runEdge.runId), 8000);
          const outEdge = rtEdge.getStatus().recentOutcomes.find((o) => o.runId === runEdge.runId);
          assert.equal(outEdge?.status, 'completed', JSON.stringify(outEdge));
          assert.equal(outEdge?.output?.tier, 'L2_bed_in_shelter', `cx+0.74 边界停靠经 mv(...,0.15) 微调后放床必须成功: ${JSON.stringify(outEdge)}`);
          assert.equal(outEdge?.output?.slept, true);
          assert.ok(edgeNudgeSteps >= 1, '0.24m 偏置必须触发 mv(..., 0.15) 与 nudgeTowardTarget');
          assert.ok(edgePosAtPlace !== null && edgePosAtPlace.x <= 2.65 && edgePosAtPlace.x + 0.3 <= 2.95, `放床瞬间已退至 <=2.65 (>=5cm AABB 安全余量): ${JSON.stringify(edgePosAtPlace)}`);
          assert.ok(botEdge._calls.placeBlock.some((c) => c.placedName === 'white_bed' && c.dest.x === 3 && c.dest.z === 1), '必须实际在 (3,64,1) 成功放置 white_bed');
        } finally {
          await rtEdge.dispose();
          await connEdge.disconnect();
        }

        // R8 P1 #2: Outdoor L2 diagonal corner (1.25, 64, 1.25) vs (0.5, 64, 0.5) (hypot=1.06 < 1.15; |dx|=|dz|=0.75 < 0.85)
        {
          const blocksDiag = buildFlatWorldMap(-10, 10, -10, 10, 63);
          const botDiag = makeMockBot({
            position: { x: 1.25, y: 64, z: 1.25 },
            timeOfDay: 14000,
            blocks: blocksDiag,
            items: [{ name: 'white_bed', count: 1 }],
          });
          const connDiag = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_diag_l2' } }, async () => botDiag);
          await connDiag.connect();
          const rtDiag = makeTestRuntime('ent_sh_diag', 'sh_diag_l2', connDiag, runner, store);
          try {
            const runDiag = await rtDiag.runBehavior('build_temp_shelter', { searchRadius: 8, trySleep: true, placeTorches: false });
            await waitFor(() => rtDiag.getStatus().recentOutcomes.some((o) => o.runId === runDiag.runId), 8000);
            const outDiag = rtDiag.getStatus().recentOutcomes.find((o) => o.runId === runDiag.runId);
            assert.equal(outDiag?.status, 'completed', JSON.stringify(outDiag));
            assert.equal(outDiag?.output?.tier, 'L2_crafted_bed', `室外 L2 对角角点 (1.25,64,1.25) 经 avoidSelfRadius=1.15 放床必须成功: ${JSON.stringify(outDiag)}`);
            const placedBed = botDiag._calls.placeBlock.find((c) => c.placedName === 'white_bed');
            assert.ok(placedBed, '必须成功放置 white_bed');
            assert.ok(
              Math.abs((placedBed.dest.x + 0.5) - 1.25) >= 0.85 || Math.abs((placedBed.dest.z + 0.5) - 1.25) >= 0.85,
              `床格中心不可落入斜角 Minkowski 自封禁区 (<0.85): dest=${JSON.stringify(placedBed.dest)}`,
            );
          } finally {
            await rtDiag.dispose();
            await connDiag.disconnect();
          }

          // Also directly verify nearAabb square guard catches (0.5,64,0.5) when bot stands at (1.25,64,1.25)
          let diagPos = { x: 1.25, y: 64, z: 1.25 };
          const diagMoves = [];
          const diagRunnerRes = await runner.start(
            buildScriptCode,
            { searchRadius: 8, trySleep: true, placeTorches: false },
            {
              sense: {
                nearbyHostiles: () => ({ hostiles: [] }),
                vitals: () => ({ health: 20, food: 20, timeOfDay: 14000, position: { ...diagPos }, sheltered: false }),
                inventory: () => ({ readable: true, emptySlots: 20, items: [{ name: 'white_bed', count: 1 }], tools: [] }),
                findUtilityBlock: () => ({ found: false }),
                findSafeSpot: (args) => {
                  if (args?.requireSheltered === true) return { found: false };
                  if (args?.minRadius === 1.5) return { found: true, position: { x: 2.5, y: 64, z: 1.5 } };
                  assert.ok((args?.avoidSelfRadius ?? 0) >= 1.15, `室外 L2 必须传 avoidSelfRadius>=1.15: ${JSON.stringify(args)}`);
                  return { found: true, position: { x: 0.5, y: 64, z: 0.5 } };
                },
                lightAt: () => ({ known: true, combined: 12 }),
              },
              actions: {
                moveNear: async (args) => {
                  diagMoves.push({ pos: args?.position, distance: args?.distance });
                  diagPos = { ...args.position };
                  return { ok: true, outcome: 'success' };
                },
                place: async (args) => {
                  assert.ok(
                    Math.abs(diagPos.x - 0.5) >= 0.85 || Math.abs(diagPos.z - 0.5) >= 0.85,
                    `nearAabb 必须先将对角站位 (1.25,1.25) 移出方形禁区再放床于 (0.5,0.5): diagPos=${JSON.stringify(diagPos)}`,
                  );
                  return { ok: true, outcome: 'success', position: args.position };
                },
                sleep: async () => ({ ok: true, outcome: 'success' }),
              },
            },
            { timeoutMs: 8000 },
          ).done;
          assert.equal(diagRunnerRes.output?.tier, 'L2_crafted_bed', JSON.stringify(diagRunnerRes));
          assert.ok(diagMoves.some((m) => m.distance <= 0.15 && m.pos?.x === 2.5), `nearAabb 触发后应以 <=0.15 容差退至 standPos: ${JSON.stringify(diagMoves)}`);
        }
      }

      // Burrow bed craft BEFORE door seal + accurate planksTotal (with real generic_place bed head direction check)
      const blocksB = buildFlatWorldMap(-16, 16, -16, 16, 63);
      for (let x = 4; x <= 8; x += 1) {
        for (let z = -2; z <= 3; z += 1) {
          for (let y = 64; y <= 67; y += 1) {
            blocksB.set(`${x},${y},${z}`, makeBlock('dirt', { x, y, z }, { light: 4, skyLight: 15 }));
          }
        }
      }
      // Keep wild site free of pre-built player tables; bot crafts+places its own crafting_table & bed outside doorway before sealing!
      const botB = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        timeOfDay: 12000, // dusk (<12542) + cheapBlockCount>=23 -> enters L3 hillside burrow directly, night falls mid-dig
        blocks: blocksB,
        enforceBedHeadDirection: true,
        items: [
          { name: 'cobblestone', count: 20 },
          { name: 'white_wool', count: 3 },
          { name: 'oak_planks', count: 7 },
          { name: 'torch', count: 2 },
        ],
      });
      // Advance dusk -> night once burrow digging begins + track order of craft(white_bed) vs final doorway seal at x=4
      let bedCraftIdx = -1;
      const origDigB = botB.dig.bind(botB);
      botB.dig = async (blk) => {
        botB.time.timeOfDay = 14000;
        return await origDigB(blk);
      };
      const origCraftB = botB.craft.bind(botB);
      botB.craft = async (recipe, cnt) => {
        await origCraftB(recipe, cnt);
        if (botB._calls.craft[botB._calls.craft.length - 1]?.name === 'white_bed') {
          bedCraftIdx = botB._calls.placeBlock.length;
        }
      };
      const connB = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_burrow_bed' } }, async () => botB);
      await connB.connect();
      const rtB = makeTestRuntime('ent_sh_burrow_bed', 'sh_burrow_bed', connB, runner, store);
      try {
        const runB = await rtB.runBehavior('build_temp_shelter', { searchRadius: 12, preferBurrow: true, trySleep: true });
        await waitFor(() => rtB.getStatus().recentOutcomes.some((o) => o.runId === runB.runId), 10_000);
        const outB = rtB.getStatus().recentOutcomes.find((o) => o.runId === runB.runId);
        assert.equal(outB.status, 'completed', JSON.stringify(outB));
        assert.equal(outB.output.tier, 'L3_hillside_burrow', JSON.stringify(outB));
        assert.equal(outB.output.slept, true, `山体洞应先完成造床再封门入睡: out=${JSON.stringify(outB.output)} craft=${JSON.stringify(botB._calls.craft)} places=${JSON.stringify(botB._calls.placeBlock)} sleep=${JSON.stringify(botB._calls.sleep)}`);
        assert.equal(botB._blocks.get('5,64,1')?.getProperties?.()?.part, 'foot');
        assert.equal(botB._blocks.get('6,64,1')?.getProperties?.()?.part, 'head');
        const fullSealPlaceIdx = botB._calls.placeBlock.findIndex((p) => p.dest.x === 4 && p.dest.z === 0 && (p.dest.y === 64 || p.dest.y === 65));
        assert.ok(bedCraftIdx >= 0 && fullSealPlaceIdx >= bedCraftIdx, `造床必须在封门之前完成: bedCraftIdx=${bedCraftIdx}, sealIdx=${fullSealPlaceIdx}`);
      } finally {
        await rtB.dispose();
        await connB.disconnect();
      }

      // R10 P1 #1: Westward (-x) burrow with bed + enforceBedHeadDirection=true verifies foot=(d=1,w=1) (-5,64,-1) and head=(d=2,w=1) (-6,64,-1) without hitting walls
      {
        const blocksBWest = buildFlatWorldMap(-16, 16, -16, 16, 63);
        for (let x = -8; x <= -4; x += 1) {
          for (let z = -3; z <= 2; z += 1) {
            for (let y = 64; y <= 67; y += 1) {
              blocksBWest.set(`${x},${y},${z}`, makeBlock('dirt', { x, y, z }, { light: 4, skyLight: 15 }));
            }
          }
        }
        const botBWest = makeMockBot({
          position: { x: -0.5, y: 64, z: 0.5 },
          timeOfDay: 12000,
          blocks: blocksBWest,
          enforceBedHeadDirection: true,
          items: [
            { name: 'cobblestone', count: 20 },
            { name: 'white_wool', count: 3 },
            { name: 'oak_planks', count: 7 },
            { name: 'torch', count: 2 },
          ],
        });
        const origDigW = botBWest.dig.bind(botBWest);
        botBWest.dig = async (blk) => {
          botBWest.time.timeOfDay = 14000;
          return await origDigW(blk);
        };
        const connBWest = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_burrow_west' } }, async () => botBWest);
        await connBWest.connect();
        const rtBWest = makeTestRuntime('ent_sh_burrow_w', 'sh_burrow_west', connBWest, runner, store);
        try {
          const runW = await rtBWest.runBehavior('build_temp_shelter', { searchRadius: 12, preferBurrow: true, trySleep: true });
          await waitFor(() => rtBWest.getStatus().recentOutcomes.some((o) => o.runId === runW.runId), 10_000);
          const outW = rtBWest.getStatus().recentOutcomes.find((o) => o.runId === runW.runId);
          assert.equal(outW?.status, 'completed', JSON.stringify(outW));
          assert.equal(outW?.output?.tier, 'L3_hillside_burrow', JSON.stringify(outW));
          assert.equal(outW?.output?.slept, true, `向西 (-x) 挖洞放床必须按 real facing=west 朝向纵深入睡: ${JSON.stringify(outW)}`);
          assert.deepEqual(outW?.output?.bedPosition, { x: -5, y: 64, z: -1 });
          assert.equal(botBWest._blocks.get('-5,64,-1')?.name, 'white_bed');
          assert.equal(botBWest._blocks.get('-5,64,-1')?.getProperties?.()?.part, 'foot');
          assert.equal(botBWest._blocks.get('-5,64,-1')?.getProperties?.()?.facing, 'west');
          assert.equal(botBWest._blocks.get('-6,64,-1')?.name, 'white_bed');
          assert.equal(botBWest._blocks.get('-6,64,-1')?.getProperties?.()?.part, 'head');
          assert.equal(botBWest._blocks.get('-7,64,-1')?.name, 'dirt', '外侧背墙 (-7,64,-1) 绝不可被床头覆盖');
          assert.equal(botBWest._blocks.get('-5,64,-2')?.name, 'dirt', '侧墙 (-5,64,-2) 绝不可被床头覆盖');
        } finally {
          await rtBWest.dispose();
          await connBWest.disconnect();
        }
      }

      // R9 P1 #1 / R10 P1 #2: Doorless executeBurrowPlan with off-center goto stopping at cx+0.31 (distance 0.19 in (0.15, 0.20] fails old 0.2, passes 0.15 -> >=2.35)
      {
        const blocksBNoDoor = buildFlatWorldMap(-16, 16, -16, 16, 63);
        for (let x = 1; x <= 5; x += 1) {
          for (let z = -2; z <= 3; z += 1) {
            for (let y = 64; y <= 67; y += 1) {
              blocksBNoDoor.set(`${x},${y},${z}`, makeBlock('dirt', { x, y, z }, { light: 4, skyLight: 15 }));
            }
          }
        }
        const botBNoDoor = makeMockBot({
          position: { x: -2.5, y: 64, z: 0.5 },
          timeOfDay: 14000,
          blocks: blocksBNoDoor,
          items: [
            { name: 'cobblestone', count: 24 },
            { name: 'torch', count: 2 },
          ],
        });
        botBNoDoor.pathfinder.goto = async (goal) => {
          const gx = goal.x ?? botBNoDoor._state.x;
          const gz = goal.z ?? botBNoDoor._state.z;
          const tx = Math.floor(gx) + 0.31; // 0.19m from center (fails 0.2m tolerance without nudge, passes 0.15m nudge!)
          const ty = goal.y ?? botBNoDoor._state.y;
          const tz = Math.floor(gz) + 0.5;
          botBNoDoor._calls.moves.push({ x: tx, y: ty, z: tz });
          botBNoDoor._state.x = tx;
          botBNoDoor._state.y = ty;
          botBNoDoor._state.z = tz;
        };
        let sealNudgeSteps = 0;
        botBNoDoor.setControlState = (ctrl, pressed) => {
          if (ctrl === 'forward' && pressed) {
            sealNudgeSteps += 1;
            botBNoDoor._state.x += -Math.sin(botBNoDoor._state.yaw) * 0.08;
            botBNoDoor._state.z += -Math.cos(botBNoDoor._state.yaw) * 0.08;
          }
        };
        let sealPosAtPlace = null;
        const origPlaceSeal = botBNoDoor.placeBlock.bind(botBNoDoor);
        botBNoDoor.placeBlock = async (refBlock, faceVector) => {
          const destX = Math.floor(refBlock.position.x + faceVector.x);
          const destZ = Math.floor(refBlock.position.z + faceVector.z);
          if (destX === 1 && destZ === 0) {
            sealPosAtPlace = { x: botBNoDoor._state.x, y: botBNoDoor._state.y, z: botBNoDoor._state.z };
          }
          return origPlaceSeal(refBlock, faceVector);
        };
        const connBNoDoor = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_burrow_nodoor' } }, async () => botBNoDoor);
        await connBNoDoor.connect();
        const rtBNoDoor = makeTestRuntime('ent_sh_burrow_nd', 'sh_burrow_nodoor', connBNoDoor, runner, store);
        try {
          const runNd = await rtBNoDoor.runBehavior('build_temp_shelter', { searchRadius: 12, preferBurrow: true, trySleep: false });
          await waitFor(() => rtBNoDoor.getStatus().recentOutcomes.some((o) => o.runId === runNd.runId), 10_000);
          const outNd = rtBNoDoor.getStatus().recentOutcomes.find((o) => o.runId === runNd.runId);
          assert.equal(outNd?.status, 'completed', JSON.stringify(outNd));
          assert.equal(outNd?.output?.tier, 'L3_hillside_burrow', JSON.stringify(outNd));
          assert.equal(outNd?.output?.doorPlaced, false);
          assert.ok(sealNudgeSteps >= 1, '0.19m 偏置下 mv(..., 0.15) 必须触发 nudgeTowardTarget 收敛进洞');
          assert.ok(sealPosAtPlace !== null && sealPosAtPlace.x >= 2.35 && sealPosAtPlace.x - 0.3 >= 2.05, `封洞瞬间位置必须收敛至 >=2.35 (x-0.3>=2.05): ${JSON.stringify(sealPosAtPlace)}`);
          assert.ok(botBNoDoor._calls.placeBlock.some((c) => c.dest.x === 1 && c.dest.y === 64 && c.dest.z === 0), '必须成功封堵洞口 (1,64,0)');
          assert.ok(botBNoDoor._calls.placeBlock.some((c) => c.dest.x === 1 && c.dest.y === 65 && c.dest.z === 0), '必须成功封堵洞口 (1,65,0)');
        } finally {
          await rtBNoDoor.dispose();
          await connBNoDoor.disconnect();
        }
      }

      // R10 P1 #2: executeFlatHutPlan (line 389) off-center goto stopping at cx+0.31 -> mv(plan.insidePos, 0.15) nudges to >=2.35 before closing door
      {
        const blocksHut = buildFlatWorldMap(-12, 12, -12, 12, 63, { floorBlock: 'water' });
        blocksHut.set('0,63,0', makeBlock('grass_block', { x: 0, y: 63, z: 0 }));
        for (let x = 1; x <= 3; x += 1) {
          for (let z = -1; z <= 1; z += 1) {
            blocksHut.set(`${x},63,${z}`, makeBlock('grass_block', { x, y: 63, z }));
          }
        }
        const botHut = makeMockBot({
          position: { x: 0.5, y: 64, z: 0.5 },
          timeOfDay: 14000,
          blocks: blocksHut,
          items: [
            { name: 'cobblestone', count: 32 },
            { name: 'oak_door', count: 1 },
            { name: 'torch', count: 2 },
          ],
        });
        botHut.pathfinder.goto = async (goal) => {
          const gx = goal.x ?? botHut._state.x;
          const gz = goal.z ?? botHut._state.z;
          const tx = Math.floor(gx) + 0.31; // stops at 2.31 inside center (2,64,0) -> 0.19m from center
          const ty = goal.y ?? botHut._state.y;
          const tz = Math.floor(gz) + 0.5;
          botHut._calls.moves.push({ x: tx, y: ty, z: tz });
          botHut._state.x = tx;
          botHut._state.y = ty;
          botHut._state.z = tz;
        };
        let hutInsideNudge = 0;
        botHut.setControlState = (ctrl, pressed) => {
          if (ctrl === 'forward' && pressed) {
            if (botHut._state.x >= 2.0) hutInsideNudge += 1;
            botHut._state.x += -Math.sin(botHut._state.yaw) * 0.08;
            botHut._state.z += -Math.cos(botHut._state.yaw) * 0.08;
          }
        };
        let hutPosAtClose = null;
        const origActivateHut = botHut.activateBlock.bind(botHut);
        botHut.activateBlock = async (blk) => {
          if (blk?.name?.endsWith('_door') && blk.getProperties?.()?.open === true) {
            hutPosAtClose = { x: botHut._state.x, y: botHut._state.y, z: botHut._state.z };
          }
          return origActivateHut(blk);
        };
        const connHut = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_flathut_31' } }, async () => botHut);
        await connHut.connect();
        const rtHut = makeTestRuntime('ent_sh_flathut', 'sh_flathut_31', connHut, runner, store);
        try {
          const runHut = await rtHut.runBehavior('build_temp_shelter', { searchRadius: 8, preferBurrow: true, trySleep: false });
          await waitFor(() => rtHut.getStatus().recentOutcomes.some((o) => o.runId === runHut.runId), 10_000);
          const outHut = rtHut.getStatus().recentOutcomes.find((o) => o.runId === runHut.runId);
          assert.equal(outHut?.status, 'completed', JSON.stringify(outHut));
          assert.equal(outHut?.output?.tier, 'L3_enclosed_hut', JSON.stringify(outHut));
          assert.equal(outHut?.output?.doorPlaced, true);
          assert.deepEqual(outHut?.output?.doorPosition, { x: 1, y: 64, z: 0 });
          assert.ok(hutInsideNudge >= 1, '平地小屋 mv(plan.insidePos, 0.15) 必须触发室内微调');
          assert.ok(hutPosAtClose !== null && hutPosAtClose.x >= 2.35 && hutPosAtClose.x - 0.3 >= 2.05, `关门瞬间必须微调至 >=2.35 (x-0.3>=2.05): ${JSON.stringify(hutPosAtClose)}`);
          assert.equal(botHut._blocks.get('1,64,0')?.getProperties?.()?.open, false);
        } finally {
          await rtHut.dispose();
          await connHut.disconnect();
        }
      }

      // P2 #12: ARTIFICIAL_BUILDING_EXACT expansion & outsidePos checkWithinRadius enforcement
      const blocksWall = buildFlatWorldMap(-12, 12, -12, 12, 63);
      blocksWall.set('6,64,0', makeBlock('polished_blackstone_bricks', { x: 6, y: 64, z: 0 }));
      blocksWall.set('6,65,0', makeBlock('copper_block', { x: 6, y: 65, z: 0 }));
      const areaStruct = inspectShelterArea(makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: blocksWall }), { searchRadius: 10 });
      assert.equal(areaStruct.playerStructureNearby.blocked, true, '新增人造建材白名单须拦截玩家建筑');

      const blocksRad = buildFlatWorldMap(-12, 12, -12, 12, 63);
      for (let x = 5; x <= 8; x += 1) {
        for (let z = -2; z <= 2; z += 1) {
          for (let y = 64; y <= 67; y += 1) {
            blocksRad.set(`${x},${y},${z}`, makeBlock('dirt', { x, y, z }));
          }
        }
      }
      // outsideCenter is at x=4.5 -> x=4.1 (outsidePos steps -0.4 further to x=4.1), reject x < 4.3!
      const areaRad = inspectShelterArea(makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: blocksRad }), {
        searchRadius: 10,
        checkWithinRadius: (p) => ({ ok: p.x >= 4.3 }),
      });
      assert.equal(areaRad.burrow.found, false, '山体洞候选必须用最终偏移后的 outsidePos 校验自治半径');

      // 4l (Issue 4 R1): 雪坡紧凑山洞(1x2x2) + Turn #30背包(5云杉原木+3木板+木镐) + 紧凑小屋 + 无门cobblestone密封 + 低料零损耗拒建 + 细雪拦截
      // (1) 45° 雪云杉山坡：紧凑 1x2x2 山体洞成功，isPositionEnclosedShelter === true
      {
        const blocksSnowHill = buildFlatWorldMap(-14, 14, -14, 14, 63, { floorBlock: 'snow_block' });
        for (let x = -12; x <= 3; x += 1) {
          for (let z = -6; z <= 6; z += 1) {
            if ((x + z) % 2 === 0 && !(x === 0 && z === 0)) {
              blocksSnowHill.set(`${x},64,${z}`, makeBlock('snow', { x, y: 64, z }));
            }
          }
        }
        // Outside doorway approach (3, 64..65, 0) has hanging spruce_leaves + snow carpet; slope rises from x=4 (y=64..66) to x=5..8 (y=64..67)
        blocksSnowHill.set('3,65,0', makeBlock('spruce_leaves', { x: 3, y: 65, z: 0 }));
        for (let x = 4; x <= 8; x += 1) {
          const topY = x === 4 ? 66 : 67;
          for (let z = -2; z <= 2; z += 1) {
            for (let y = 64; y <= topY; y += 1) {
              blocksSnowHill.set(`${x},${y},${z}`, makeBlock(y === topY ? 'snow_block' : 'dirt', { x, y, z }));
            }
          }
        }
        const botSnowHill = makeMockBot({
          position: { x: 0.5, y: 64, z: 0.5 },
          timeOfDay: 14000,
          blocks: blocksSnowHill,
          items: [
            { name: 'wooden_pickaxe', count: 1 },
            { name: 'spruce_log', count: 5 },
            { name: 'spruce_planks', count: 3 },
            { name: 'stick', count: 2 },
            { name: 'torch', count: 2 },
          ],
        });
        const areaSH = inspectShelterArea(botSnowHill, { searchRadius: 12 });
        assert.equal(areaSH.burrow.found, true);
        const connSH = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_snow_hill' } }, async () => botSnowHill);
        await connSH.connect();
        const rtSH = makeTestRuntime('ent_sh_snow_hill', 'sh_snow_hill', connSH, runner, store);
        try {
          const runSH = await rtSH.runBehavior('build_temp_shelter', { searchRadius: 12, preferBurrow: true, trySleep: false });
          await waitFor(() => rtSH.getStatus().recentOutcomes.some((o) => o.runId === runSH.runId), 10_000);
          const outSH = rtSH.getStatus().recentOutcomes.find((o) => o.runId === runSH.runId);
          assert.equal(outSH?.status, 'completed', `雪地云杉 45° 坡 + Turn#30 背包必须成功建洞: ${JSON.stringify(outSH)}`);
          assert.equal(outSH?.output?.tier, 'L3_hillside_burrow', `预期山体洞，实得 ${JSON.stringify(outSH?.output)}`);
          assert.ok((outSH?.output?.torchesPlaced ?? 0) >= 1, `山洞内须成功插火把: ${JSON.stringify(outSH?.output)}`);
          assert.equal(isPositionEnclosedShelter(botSnowHill, outSH.output.position), true, '建成后须真正满足 enclosedShelter');
        } finally {
          await rtSH.dispose();
          await connSH.disconnect();
        }

        // 4l(1b) 仅 3 格深浅土丘（满格 2x2x3 不适配 -> 严格选紧凑 1x2x2 山洞 compact_burrow 并实机插火把封门）
        {
          const bCompactHill = buildFlatWorldMap(-14, 14, -14, 14, 63, { floorBlock: 'snow_block' });
          for (let bx = 4; bx <= 6; bx += 1) {
            for (let bz = -1; bz <= 1; bz += 1) {
              for (let by = 64; by <= 66; by += 1) {
                bCompactHill.set(`${bx},${by},${bz}`, makeBlock(by === 66 ? 'snow_block' : 'dirt', { x: bx, y: by, z: bz }));
              }
            }
          }
          const botCompactHill = makeMockBot({
            position: { x: 0.5, y: 64, z: 0.5 },
            timeOfDay: 14000,
            blocks: bCompactHill,
            items: [
              { name: 'wooden_pickaxe', count: 1 },
              { name: 'spruce_log', count: 1 },
              { name: 'torch', count: 2 },
            ],
          });
          const areaCompact = inspectShelterArea(botCompactHill, { searchRadius: 10 });
          assert.equal(areaCompact.burrow.found, true);
          assert.equal(areaCompact.burrow.burrowStyle, 'compact', '仅 2 格深山丘应选 compact 1x2x2 山洞');
          const connCH = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_compact_burrow' } }, async () => botCompactHill);
          await connCH.connect();
          const rtCH = makeTestRuntime('ent_sh_compact_burrow', 'sh_compact_burrow', connCH, runner, store);
          try {
            const runCH = await rtCH.runBehavior('build_temp_shelter', { searchRadius: 10, preferBurrow: true, trySleep: false });
            await waitFor(() => rtCH.getStatus().recentOutcomes.some((o) => o.runId === runCH.runId), 10_000);
            const outCH = rtCH.getStatus().recentOutcomes.find((o) => o.runId === runCH.runId);
            assert.equal(outCH?.status, 'completed', `浅丘 1x2x2 compact 山洞必须成功: ${JSON.stringify(outCH)}`);
            assert.equal(outCH?.output?.tier, 'L3_hillside_burrow');
            assert.ok((outCH?.output?.torchesPlaced ?? 0) >= 1, 'compact 山洞入口插火把必须成功');
            assert.equal(isPositionEnclosedShelter(botCompactHill, outCH.output.position), true);
          } finally {
            await rtCH.dispose();
            await connCH.disconnect();
          }
        }

        // 4l(1) 负例校验：松散顶层 gravel/powder_snow、树叶侧壁、以及木镐挖铁矿山壁必须拒选
        for (const roofBlk of ['gravel', 'powder_snow']) {
          const bRoof = buildFlatWorldMap(-14, 14, -14, 14, 63);
          for (let bx = 4; bx <= 6; bx += 1) {
            for (let bz = -1; bz <= 1; bz += 1) {
              for (let by = 64; by <= 66; by += 1) {
                const name = (bx === 4 && by === 66) ? roofBlk : 'dirt';
                bRoof.set(`${bx},${by},${bz}`, makeBlock(name, { x: bx, y: by, z: bz }, roofBlk === 'powder_snow' && name === roofBlk ? { boundingBox: 'empty' } : {}));
              }
            }
          }
          const areaRoof = inspectShelterArea(makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: bRoof }), { searchRadius: 8 });
          assert.equal(areaRoof.burrow.found, false, `compact 山洞顶 (hx, fy+2, hz) 为 ${roofBlk} 时绝不可选为山洞`);
        }

        const bLeavesSide = buildFlatWorldMap(-14, 14, -14, 14, 63);
        for (let bx = 4; bx <= 6; bx += 1) {
          for (let bz = -1; bz <= 1; bz += 1) {
            for (let by = 64; by <= 66; by += 1) {
              const name = Math.abs(bz) === 1 && by <= 65 ? 'spruce_leaves' : 'dirt';
              bLeavesSide.set(`${bx},${by},${bz}`, makeBlock(name, { x: bx, y: by, z: bz }));
            }
          }
        }
        assert.equal(
          inspectShelterArea(makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: bLeavesSide }), { searchRadius: 8 }).burrow.found,
          false,
          'spruce_leaves 作为山洞侧壁必须拒选',
        );

        const bLeavesBack = buildFlatWorldMap(-14, 14, -14, 14, 63);
        for (let bx = 4; bx <= 6; bx += 1) {
          for (let bz = -1; bz <= 1; bz += 1) {
            for (let by = 64; by <= 66; by += 1) {
              const name = bx === 6 && bz === 0 && by <= 65 ? 'spruce_leaves' : 'dirt';
              bLeavesBack.set(`${bx},${by},${bz}`, makeBlock(name, { x: bx, y: by, z: bz }));
            }
          }
        }
        assert.equal(
          inspectShelterArea(makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: bLeavesBack }), { searchRadius: 8 }).burrow.found,
          false,
          'spruce_leaves 作为山洞后壁必须拒选',
        );

        const bSandstone = buildFlatWorldMap(-14, 14, -14, 14, 63);
        for (let bx = 4; bx <= 6; bx += 1) {
          for (let bz = -1; bz <= 1; bz += 1) {
            for (let by = 64; by <= 66; by += 1) {
              bSandstone.set(`${bx},${by},${bz}`, makeBlock('sandstone', { x: bx, y: by, z: bz }));
            }
          }
        }
        assert.equal(
          inspectShelterArea(makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: bSandstone }), { searchRadius: 8, allowStoneBurrow: false }).burrow.found,
          false,
          'allowStoneBurrow=false 时无镐不得将 sandstone 山体选作山洞',
        );
        assert.equal(
          inspectShelterArea(makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: bSandstone, items: [{ name: 'wooden_pickaxe', count: 1 }] }), { searchRadius: 8, allowStoneBurrow: true }).burrow.found,
          true,
          '持 wooden_pickaxe 且 allowStoneBurrow=true 时应允许 sandstone 山洞',
        );

        const bOre = buildFlatWorldMap(-14, 14, -14, 14, 63);
        for (let bx = 4; bx <= 6; bx += 1) {
          for (let bz = -1; bz <= 1; bz += 1) {
            for (let by = 64; by <= 66; by += 1) {
              bOre.set(`${bx},${by},${bz}`, makeBlock('iron_ore', { x: bx, y: by, z: bz }));
            }
          }
        }
        assert.equal(
          inspectShelterArea(makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: bOre, items: [{ name: 'wooden_pickaxe', count: 1 }] }), { searchRadius: 8, allowStoneBurrow: true }).burrow.found,
          false,
          '仅持 wooden_pickaxe 不得把 iron_ore 山体选作山洞',
        );
        assert.equal(
          inspectShelterArea(
            makeMockBot({
              position: { x: 0.5, y: 64, z: 0.5 },
              blocks: bOre,
              items: [{ name: 'diamond_pickaxe', count: 1, durabilityUsed: 1559, maxDurability: 1561 }],
            }),
            { searchRadius: 8, allowStoneBurrow: true },
          ).burrow.found,
          false,
          '受保护低耐久 diamond_pickaxe (剩余2耐久) 不得用于挖 iron_ore 山洞',
        );
        assert.equal(
          inspectShelterArea(
            makeMockBot({
              position: { x: 0.5, y: 64, z: 0.5 },
              blocks: bOre,
              items: [{ name: 'iron_pickaxe', count: 1, durabilityUsed: 248, maxDurability: 250 }],
            }),
            { searchRadius: 8, allowStoneBurrow: true },
          ).burrow.found,
          true,
          '普通无附魔 iron_pickaxe (剩余2耐久) 不再锁死，允许挖 iron_ore 山洞用完',
        );
        assert.equal(
          inspectShelterArea(makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: bOre, items: [{ name: 'stone_pickaxe', count: 1 }] }), { searchRadius: 8, allowStoneBurrow: true }).burrow.found,
          true,
          '持有 stone_pickaxe 时应允许挖 iron_ore 山体筑洞',
        );

        const repInspect = await store.replace('ent_sh_tier_probe', 'look_around', `
          export const meta = { name: 'look_around', description: 'probe', params: {} };
          export async function run(api) {
            return await api.sense.inspectShelterArea({ searchRadius: 8, allowStoneBurrow: true, pickaxeTier: 2 });
          }
        `, 'mc18 test pickaxeTier');
        assert.equal(repInspect.ok, true);
        const botTierProbe = makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: bOre });
        const connTierProbe = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_tier_probe' } }, async () => botTierProbe);
        await connTierProbe.connect();
        const rtTierProbe = makeTestRuntime('ent_sh_tier_probe', 'sh_tier_probe', connTierProbe, runner, store);
        try {
          const runTP = await rtTierProbe.runBehavior('look_around', {});
          await waitFor(() => rtTierProbe.getStatus().recentOutcomes.some((o) => o.runId === runTP.runId), 8000);
          const outTP = rtTierProbe.getStatus().recentOutcomes.find((o) => o.runId === runTP.runId);
          assert.equal(outTP?.output?.burrow?.found, true, '沙箱透传 pickaxeTier=2 须允许无背包镐下选出 iron_ore 山洞');
        } finally {
          await rtTierProbe.dispose();
          await connTierProbe.disconnect();
        }
      }

      // (1c) full 主选山洞遇封门材料不足(2 dirt < 4)时，不得直接中断，应继续尝试 alternatives 中的 compact 备选成功
      {
        const bFallback = buildFlatWorldMap(-24, 24, -24, 24, 63);
        for (let bx = 4; bx <= 7; bx += 1) {
          for (let bz = -1; bz <= 2; bz += 1) {
            for (let by = 64; by <= 66; by += 1) {
              const isFullDirt = bx >= 4 && bx <= 6 && bz >= 0 && bz <= 1 && by <= 65;
              bFallback.set(`${bx},${by},${bz}`, makeBlock(isFullDirt ? 'dirt' : 'stone', { x: bx, y: by, z: bz }));
            }
          }
        }
        for (let bx = -6; bx <= -4; bx += 1) {
          for (let bz = -1; bz <= 1; bz += 1) {
            for (let by = 64; by <= 66; by += 1) {
              const isCompactDirt = bx >= -5 && bx <= -4 && bz === 0 && by <= 65;
              bFallback.set(`${bx},${by},${bz}`, makeBlock(isCompactDirt ? 'dirt' : 'stone', { x: bx, y: by, z: bz }));
            }
          }
        }
        const preArea = inspectShelterArea(
          makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: bFallback }),
          { searchRadius: 10, allowStoneBurrow: false },
        );
        assert.equal(preArea.burrow.found, true);
        assert.equal(preArea.burrow.burrowStyle, 'full');
        assert.ok(
          Array.isArray(preArea.burrow.alternatives) && preArea.burrow.alternatives.some((a) => a.burrowStyle === 'compact'),
          'alternatives 中须包含 compact 备选洞穴',
        );

        const botFb = makeMockBot({
          position: { x: 0.5, y: 64, z: 0.5 },
          timeOfDay: 14000,
          blocks: bFallback,
          items: [{ name: 'dirt', count: 2 }],
        });
        const connFb = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_burrow_fb' } }, async () => botFb);
        await connFb.connect();
        const rtFb = makeTestRuntime('ent_sh_burrow_fb', 'sh_burrow_fb', connFb, runner, store);
        try {
          const runFb = await rtFb.runBehavior('build_temp_shelter', { searchRadius: 10, preferBurrow: true, trySleep: false });
          await waitFor(() => rtFb.getStatus().recentOutcomes.some((o) => o.runId === runFb.runId), 10_000);
          const outFb = rtFb.getStatus().recentOutcomes.find((o) => o.runId === runFb.runId);
          assert.equal(outFb?.status, 'completed', `full 山洞缺封门料时应回退 compact 备选成功: ${JSON.stringify(outFb)}`);
          assert.equal(outFb?.output?.tier, 'L3_hillside_burrow');
          assert.equal(outFb?.output?.dugCount, 4);
          assert.equal(outFb?.output?.placedBlockCount, 2);
          assert.equal(isPositionEnclosedShelter(botFb, outFb.output.position), true);
        } finally {
          await rtFb.dispose();
          await connFb.disconnect();
        }
      }

      // (2) 平地雪林 + Turn #30 背包（wooden_pickaxe + 5 spruce_log + 3 spruce_planks + 2 stick = 23）：紧凑无门密封小屋 compact_sealed (13块) 成功
      {
        const blocksSnowFlat = buildFlatWorldMap(-14, 14, -14, 14, 63, { floorBlock: 'snow_block' });
        blocksSnowFlat.set('4,64,0', makeBlock('snow', { x: 4, y: 64, z: 0 }));
        blocksSnowFlat.set('4,65,-1', makeBlock('spruce_leaves', { x: 4, y: 65, z: -1 }));
        blocksSnowFlat.set('5,64,1', makeBlock('spruce_leaves', { x: 5, y: 64, z: 1 }));
        const botSnowFlat = makeMockBot({
          position: { x: 0.5, y: 64, z: 0.5 },
          timeOfDay: 14000,
          blocks: blocksSnowFlat,
          items: [
            { name: 'wooden_pickaxe', count: 1 },
            { name: 'spruce_log', count: 5 },
            { name: 'spruce_planks', count: 3 },
            { name: 'stick', count: 2 },
          ],
        });
        const connSF = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_snow_flat' } }, async () => botSnowFlat);
        await connSF.connect();
        const rtSF = makeTestRuntime('ent_sh_snow_flat', 'sh_snow_flat', connSF, runner, store);
        try {
          const runSF = await rtSF.runBehavior('build_temp_shelter', { searchRadius: 12, preferBurrow: false, trySleep: false });
          await waitFor(() => rtSF.getStatus().recentOutcomes.some((o) => o.runId === runSF.runId), 10_000);
          const outSF = rtSF.getStatus().recentOutcomes.find((o) => o.runId === runSF.runId);
          assert.equal(outSF?.status, 'completed', `Turn#30 背包在平地雪林必须造出无门密封紧凑小屋: ${JSON.stringify(outSF)}`);
          assert.equal(outSF?.output?.tier, 'L3_enclosed_hut');
          assert.equal(outSF?.output?.shelterKind, 'compact_enclosed_hut');
          assert.equal(outSF?.output?.doorPlaced, false);
          assert.equal(outSF?.output?.placedBlockCount, 13);
          assert.equal(isPositionEnclosedShelter(botSnowFlat, outSF.output.position), true);
        } finally {
          await rtSF.dispose();
          await connSF.disconnect();
        }
      }

      // (2b) 平地雪林 + 6 spruce_log + 3 spruce_planks (=27)：带完整 4 块门框 + 云杉门 compact_door (16块)
      {
        const blocksSF2 = buildFlatWorldMap(-14, 14, -14, 14, 63, { floorBlock: 'snow_block' });
        const botSF2 = makeMockBot({
          position: { x: 0.5, y: 64, z: 0.5 },
          timeOfDay: 14000,
          blocks: blocksSF2,
          items: [
            { name: 'wooden_pickaxe', count: 1 },
            { name: 'spruce_log', count: 6 },
            { name: 'spruce_planks', count: 3 },
          ],
        });
        const connSF2 = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_sf_door' } }, async () => botSF2);
        await connSF2.connect();
        const rtSF2 = makeTestRuntime('ent_sh_sf_door', 'sh_sf_door', connSF2, runner, store);
        try {
          const runSF2 = await rtSF2.runBehavior('build_temp_shelter', { searchRadius: 12, preferBurrow: false, trySleep: false });
          await waitFor(() => rtSF2.getStatus().recentOutcomes.some((o) => o.runId === runSF2.runId), 10_000);
          const outSF2 = rtSF2.getStatus().recentOutcomes.find((o) => o.runId === runSF2.runId);
          assert.equal(outSF2?.status, 'completed', `27木板配额必须造出带门帧紧凑云杉木门小屋: ${JSON.stringify(outSF2)}`);
          assert.equal(outSF2?.output?.tier, 'L3_enclosed_hut');
          assert.equal(outSF2?.output?.shelterKind, 'compact_enclosed_hut');
          assert.equal(outSF2?.output?.doorPlaced, true);
          assert.equal(outSF2?.output?.placedBlockCount, 16);
          assert.ok(botSF2._calls.placeBlock.some((c) => c.placedName === 'spruce_door'), '必须实际放下 spruce_door');
          const dp = outSF2.output.doorPosition;
          assert.ok(dp, 'compact_door 输出须附带 doorPosition');
          assert.equal(botSF2._blocks.get(`${dp.x},${dp.y},${dp.z}`)?.getProperties?.()?.open, false, '进屋后木门最终状态必须为 closed (open=false)');
          assert.ok(botSF2._calls.activateBlock.length >= 2, '须至少调用两次 activateBlock（开门进入+关门密封）');
          assert.equal(isPositionEnclosedShelter(botSF2, outSF2.output.position), true);
        } finally {
          await rtSF2.dispose();
          await connSF2.disconnect();
        }
      }

      // (2c) 混木背包 (6 oak_planks + 4 spruce_planks + 13 dirt)：同种木板不足同时做工作台+门 -> 直接选 compact_sealed，0 次无效合成
      {
        const blocksMix = buildFlatWorldMap(-14, 14, -14, 14, 63);
        const botMix = makeMockBot({
          position: { x: 0.5, y: 64, z: 0.5 },
          timeOfDay: 14000,
          blocks: blocksMix,
          items: [
            { name: 'oak_planks', count: 6 },
            { name: 'spruce_planks', count: 4 },
            { name: 'dirt', count: 13 },
          ],
        });
        const connMix = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_mix_sealed' } }, async () => botMix);
        await connMix.connect();
        const rtMix = makeTestRuntime('ent_sh_mix_sealed', 'sh_mix_sealed', connMix, runner, store);
        try {
          const runMix = await rtMix.runBehavior('build_temp_shelter', { searchRadius: 12, preferBurrow: false, trySleep: false });
          await waitFor(() => rtMix.getStatus().recentOutcomes.some((o) => o.runId === runMix.runId), 10_000);
          const outMix = rtMix.getStatus().recentOutcomes.find((o) => o.runId === runMix.runId);
          assert.equal(outMix?.status, 'completed', `混木背包须无废料直建 compact_sealed: ${JSON.stringify(outMix)}`);
          assert.equal(outMix?.output?.tier, 'L3_enclosed_hut');
          assert.equal(outMix?.output?.doorPlaced, false);
          assert.equal(outMix?.output?.placedBlockCount, 13);
          assert.equal(botMix._calls.craft.length, 0, '混木无法合成门+工作台时绝不浪费合成工作台或木门');
          assert.equal(isPositionEnclosedShelter(botMix, outMix.output.position), true);
        } finally {
          await rtMix.dispose();
          await connMix.disconnect();
        }
      }

      // (2d) 下界木板 (crimson_planks) 做门与造紧凑封闭屋均可使用
      {
        const blocksCrimson1 = buildFlatWorldMap(-14, 14, -14, 14, 63);
        const botCrimson1 = makeMockBot({
          position: { x: 0.5, y: 64, z: 0.5 },
          timeOfDay: 14000,
          blocks: blocksCrimson1,
          items: [
            { name: 'crimson_planks', count: 10 },
            { name: 'cobblestone', count: 23 },
          ],
        });
        const connCr1 = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_crimson_door' } }, async () => botCrimson1);
        await connCr1.connect();
        const rtCr1 = makeTestRuntime('ent_sh_crimson_door', 'sh_crimson_door', connCr1, runner, store);
        try {
          const runCr1 = await rtCr1.runBehavior('build_temp_shelter', { searchRadius: 12, preferBurrow: false, trySleep: false });
          await waitFor(() => rtCr1.getStatus().recentOutcomes.some((o) => o.runId === runCr1.runId), 10_000);
          const outCr1 = rtCr1.getStatus().recentOutcomes.find((o) => o.runId === runCr1.runId);
          assert.equal(outCr1?.status, 'completed', `10 crimson_planks + 23 cobblestone 须合成并安装 crimson_door: ${JSON.stringify(outCr1)}`);
          assert.equal(outCr1?.output?.doorPlaced, true);
          assert.ok(botCrimson1._calls.placeBlock.some((c) => c.placedName === 'crimson_door'), '必须实际放下 crimson_door');
          assert.equal(isPositionEnclosedShelter(botCrimson1, outCr1.output.position), true);
        } finally {
          await rtCr1.dispose();
          await connCr1.disconnect();
        }

        const blocksCrimson2 = buildFlatWorldMap(-14, 14, -14, 14, 63);
        const botCrimson2 = makeMockBot({
          position: { x: 0.5, y: 64, z: 0.5 },
          timeOfDay: 14000,
          blocks: blocksCrimson2,
          items: [{ name: 'crimson_planks', count: 15 }],
        });
        const connCr2 = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_crimson_sealed' } }, async () => botCrimson2);
        await connCr2.connect();
        const rtCr2 = makeTestRuntime('ent_sh_crimson_sealed', 'sh_crimson_sealed', connCr2, runner, store);
        try {
          const runCr2 = await rtCr2.runBehavior('build_temp_shelter', { searchRadius: 12, preferBurrow: false, trySleep: false });
          await waitFor(() => rtCr2.getStatus().recentOutcomes.some((o) => o.runId === runCr2.runId), 10_000);
          const outCr2 = rtCr2.getStatus().recentOutcomes.find((o) => o.runId === runCr2.runId);
          assert.equal(outCr2?.status, 'completed', `15 crimson_planks 须建成 13 块无门紧凑密封屋: ${JSON.stringify(outCr2)}`);
          assert.equal(outCr2?.output?.shelterKind, 'compact_enclosed_hut');
          assert.equal(outCr2?.output?.doorPlaced, false);
          assert.equal(outCr2?.output?.placedBlockCount, 13);
          assert.equal(isPositionEnclosedShelter(botCrimson2, outCr2.output.position), true);
        } finally {
          await rtCr2.dispose();
          await connCr2.disconnect();
        }
      }

      // (3) 纯 15 cobblestone 无木料 -> 13 格无门密封紧凑小屋 (compact_enclosed_hut, doorPlaced: false)
      {
        const blocksCobble = buildFlatWorldMap(-12, 12, -12, 12, 63);
        const botCobble = makeMockBot({
          position: { x: 0.5, y: 64, z: 0.5 },
          timeOfDay: 14000,
          blocks: blocksCobble,
          items: [{ name: 'cobblestone', count: 15 }],
        });
        const connCb = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_cobble15' } }, async () => botCobble);
        await connCb.connect();
        const rtCb = makeTestRuntime('ent_sh_cobble15', 'sh_cobble15', connCb, runner, store);
        try {
          const runCb = await rtCb.runBehavior('build_temp_shelter', { searchRadius: 12, preferBurrow: false, trySleep: false });
          await waitFor(() => rtCb.getStatus().recentOutcomes.some((o) => o.runId === runCb.runId), 10_000);
          const outCb = rtCb.getStatus().recentOutcomes.find((o) => o.runId === runCb.runId);
          assert.equal(outCb?.status, 'completed', `15 圆石无木料须建成 13 块无门紧凑密封屋: ${JSON.stringify(outCb)}`);
          assert.equal(outCb?.output?.tier, 'L3_enclosed_hut');
          assert.equal(outCb?.output?.shelterKind, 'compact_enclosed_hut');
          assert.equal(outCb?.output?.doorPlaced, false);
          assert.equal(outCb?.output?.placedBlockCount, 13);
          assert.equal(isPositionEnclosedShelter(botCobble, outCb.output.position), true);
        } finally {
          await rtCb.dispose();
          await connCb.disconnect();
        }
      }

      // (4) 材料不足 (<13：2 spruce_log + 1 spruce_planks = 9) -> 原子预校验拒建且 0 合成 0 放置
      {
        const blocksLow = buildFlatWorldMap(-12, 12, -12, 12, 63);
        const botLow = makeMockBot({
          position: { x: 0.5, y: 64, z: 0.5 },
          timeOfDay: 14000,
          blocks: blocksLow,
          items: [{ name: 'spruce_log', count: 2 }, { name: 'spruce_planks', count: 1 }],
        });
        const connLow = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_low_atomic' } }, async () => botLow);
        await connLow.connect();
        const rtLow = makeTestRuntime('ent_sh_low', 'sh_low_atomic', connLow, runner, store);
        try {
          const runLow = await rtLow.runBehavior('build_temp_shelter', { searchRadius: 12, preferBurrow: false, trySleep: false });
          await waitFor(() => rtLow.getStatus().recentOutcomes.some((o) => o.runId === runLow.runId), 8000);
          const outLow = rtLow.getStatus().recentOutcomes.find((o) => o.runId === runLow.runId);
          assert.equal(outLow?.output?.ok, false);
          assert.equal(outLow?.output?.reason, 'insufficient_shelter_materials');
          assert.equal(botLow._calls.craft.length, 0, '预算不足绝不能先浪费合成工作台或木板');
          assert.equal(botLow._calls.placeBlock.length, 0, '预算不足绝不能落地任何方块');
        } finally {
          await rtLow.dispose();
          await connLow.disconnect();
        }
      }

      // (5) powder_snow 地面与山体严格拒选（never stand/build/burrow on powder_snow）
      {
        const blocksPowder = buildFlatWorldMap(-10, 10, -10, 10, 63, { floorBlock: 'powder_snow' });
        for (let x = 3; x <= 6; x += 1) {
          for (let z = -2; z <= 2; z += 1) {
            for (let y = 64; y <= 67; y += 1) {
              blocksPowder.set(`${x},${y},${z}`, makeBlock('powder_snow', { x, y, z }, { boundingBox: 'empty' }));
            }
          }
        }
        blocksPowder.set('0,63,0', makeBlock('grass_block', { x: 0, y: 63, z: 0 }));
        const areaPowder = inspectShelterArea(makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: blocksPowder }), { searchRadius: 8 });
        assert.equal(areaPowder.burrow.found, false, 'powder_snow 山体绝不可作为山洞选址');
        assert.equal(areaPowder.flatHut.found, false, 'powder_snow 地基绝不可作为小屋建址');

        const flatFloorMap = buildFlatWorldMap(-14, 14, -14, 14, 63);
        const flatBot = makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: flatFloorMap });
        assert.equal(inspectShelterArea(flatBot, { searchRadius: 8 }).flatHut.found, true);
        assert.equal(
          inspectShelterArea(flatBot, {
            searchRadius: 8,
            isProtectedPos: (p) => p.y === 63,
          }).flatHut.found,
          false,
          'floorPositions 命中保护区时绝不可选作平地小屋建址',
        );
      }

      // (6) B#1: 山洞放门开门进入后关门两次均失败（状态未变）-> 必须先挖除未闭木门再以 2 格土块封口完成
      {
        const bDoorFail = buildFlatWorldMap(-16, 16, -16, 16, 63);
        for (let bx = 4; bx <= 6; bx += 1) {
          for (let bz = -1; bz <= 1; bz += 1) {
            for (let by = 64; by <= 66; by += 1) {
              const isDoorFailDirt = bx >= 4 && bx <= 5 && bz === 0 && by <= 65;
              bDoorFail.set(`${bx},${by},${bz}`, makeBlock(isDoorFailDirt ? 'dirt' : 'stone', { x: bx, y: by, z: bz }));
            }
          }
        }
        const botDF = makeMockBot({
          position: { x: 0.5, y: 64, z: 0.5 },
          timeOfDay: 14000,
          blocks: bDoorFail,
          items: [{ name: 'oak_door', count: 1 }, { name: 'dirt', count: 2 }],
        });
        const origActivateDF = botDF.activateBlock.bind(botDF);
        let activateCountDF = 0;
        botDF.activateBlock = async (blk) => {
          activateCountDF += 1;
          if (activateCountDF === 1) {
            return origActivateDF(blk); // 第一次开门成功
          }
          // 后续关门不翻转状态，模拟关门失败触发 fbP 封口回退
          botDF._calls.activateBlock.push({ name: blk.name, pos: blk.position });
        };
        const connDF = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_door_fail_seal' } }, async () => botDF);
        await connDF.connect();
        const rtDF = makeTestRuntime('ent_sh_door_fail', 'sh_door_fail_seal', connDF, runner, store);
        try {
          const runDF = await rtDF.runBehavior('build_temp_shelter', { searchRadius: 8, preferBurrow: true, trySleep: false });
          await waitFor(() => rtDF.getStatus().recentOutcomes.some((o) => o.runId === runDF.runId), 10_000);
          const outDF = rtDF.getStatus().recentOutcomes.find((o) => o.runId === runDF.runId);
          assert.equal(outDF?.status, 'completed', `关门失败回退封口必须先挖门再成功封洞: ${JSON.stringify(outDF)}`);
          assert.equal(outDF?.output?.tier, 'L3_hillside_burrow');
          assert.equal(outDF?.output?.doorPlaced, false);
          assert.equal(outDF?.output?.placedBlockCount, 2, `挖门重封后 placedBlockCount 须扣除已挖除的门仅计 2 块封堵方块: ${JSON.stringify(outDF?.output)}`);
          assert.equal(outDF?.output?.placedBlocks?.some((b) => b.block === 'oak_door'), false, 'pb 退栈后 placedBlocks 不得再保留被挖除的 oak_door');
          assert.equal(botDF._calls.dig.some((d) => d.name === 'oak_door'), true, '回退封门前必须先挖除未能关闭的 oak_door');
          assert.equal(isPositionEnclosedShelter(botDF, outDF.output.position), true);
        } finally {
          await rtDF.dispose();
          await connDF.disconnect();
        }

        // (6b) R5-P2-3: 关门失败回退封口且背包只有 1 根 oak_log（0 现成便宜方块）-> 必须经过 expLogs 合出木板再完成封口
        const bDoorLog = buildFlatWorldMap(-16, 16, -16, 16, 63);
        for (let bx = 4; bx <= 6; bx += 1) {
          for (let bz = -1; bz <= 1; bz += 1) {
            for (let by = 64; by <= 66; by += 1) {
              const isDoorFailDirt = bx >= 4 && bx <= 5 && bz === 0 && by <= 65;
              bDoorLog.set(`${bx},${by},${bz}`, makeBlock(isDoorFailDirt ? 'dirt' : 'stone', { x: bx, y: by, z: bz }));
            }
          }
        }
        const botDLog = makeMockBot({
          position: { x: 0.5, y: 64, z: 0.5 },
          timeOfDay: 14000,
          blocks: bDoorLog,
          items: [{ name: 'oak_door', count: 1 }, { name: 'oak_log', count: 1 }],
        });
        const origActivateDLog = botDLog.activateBlock.bind(botDLog);
        let activateCountDLog = 0;
        botDLog.activateBlock = async (blk) => {
          activateCountDLog += 1;
          if (activateCountDLog === 1) {
            return origActivateDLog(blk);
          }
          botDLog._calls.activateBlock.push({ name: blk.name, pos: blk.position });
        };
        const connDLog = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_door_fail_log' } }, async () => botDLog);
        await connDLog.connect();
        const rtDLog = makeTestRuntime('ent_sh_door_fail_log', 'sh_door_fail_log', connDLog, runner, store);
        try {
          const runDLog = await rtDLog.runBehavior('build_temp_shelter', { searchRadius: 8, preferBurrow: true, trySleep: false });
          await waitFor(() => rtDLog.getStatus().recentOutcomes.some((o) => o.runId === runDLog.runId), 10_000);
          const outDLog = rtDLog.getStatus().recentOutcomes.find((o) => o.runId === runDLog.runId);
          assert.equal(outDLog?.status, 'completed', `关门失败仅持原木时须通过 expLogs 合出木板封洞: ${JSON.stringify(outDLog)}`);
          assert.equal(outDLog?.output?.ok, true, `4(6b) output.ok 必须为 true: ${JSON.stringify(outDLog?.output)}`);
          assert.equal(outDLog?.output?.doorPlaced, false);
          assert.equal(outDLog?.output?.placedBlockCount, 2);
          assert.equal(outDLog?.output?.placedBlocks?.some((b) => b.block === 'oak_door'), false, '4(6b) pb 退栈后 placedBlocks 不得保留 oak_door');
          assert.equal(botDLog._calls.craft.some((c) => c.name === 'oak_planks'), true, '必须触发 oak_log -> oak_planks 合成封洞');
          assert.equal(isPositionEnclosedShelter(botDLog, outDLog.output.position), true);
        } finally {
          await rtDLog.dispose();
          await connDLog.disconnect();
        }
      }

      // (7) B#3: 仅持 oak_door 且 0 方块（totPot=0）：full 主选山洞 ISM 后不得提前 break，须回退 compact 山洞凭木门成功
      {
        const bDoorOnly = buildFlatWorldMap(-24, 24, -24, 24, 63);
        for (let bx = 4; bx <= 7; bx += 1) {
          for (let bz = -1; bz <= 2; bz += 1) {
            for (let by = 64; by <= 66; by += 1) {
              const isFullDirt = bx >= 4 && bx <= 6 && bz >= 0 && bz <= 1 && by <= 65;
              bDoorOnly.set(`${bx},${by},${bz}`, makeBlock(isFullDirt ? 'dirt' : 'stone', { x: bx, y: by, z: bz }));
            }
          }
        }
        for (let bx = -6; bx <= -4; bx += 1) {
          for (let bz = -1; bz <= 1; bz += 1) {
            for (let by = 64; by <= 66; by += 1) {
              const isCompactDirt = bx >= -5 && bx <= -4 && bz === 0 && by <= 65;
              bDoorOnly.set(`${bx},${by},${bz}`, makeBlock(isCompactDirt ? 'dirt' : 'stone', { x: bx, y: by, z: bz }));
            }
          }
        }
        const botDO = makeMockBot({
          position: { x: 0.5, y: 64, z: 0.5 },
          timeOfDay: 14000,
          blocks: bDoorOnly,
          items: [{ name: 'oak_door', count: 1 }],
        });
        const connDO = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'sh_door_only_compact' } }, async () => botDO);
        await connDO.connect();
        const rtDO = makeTestRuntime('ent_sh_door_only', 'sh_door_only_compact', connDO, runner, store);
        try {
          const runDO = await rtDO.runBehavior('build_temp_shelter', { searchRadius: 10, preferBurrow: true, trySleep: false });
          await waitFor(() => rtDO.getStatus().recentOutcomes.some((o) => o.runId === runDO.runId), 10_000);
          const outDO = rtDO.getStatus().recentOutcomes.find((o) => o.runId === runDO.runId);
          assert.equal(outDO?.status, 'completed', `仅持木门零方块时 full ISM 不得中断，须转入 compact 建成山洞: ${JSON.stringify(outDO)}`);
          assert.equal(outDO?.output?.tier, 'L3_hillside_burrow');
          assert.equal(outDO?.output?.dugCount, 4);
          assert.equal(outDO?.output?.doorPlaced, true);
          assert.equal(isPositionEnclosedShelter(botDO, outDO.output.position), true);
        } finally {
          await rtDO.dispose();
          await connDO.disconnect();
        }
      }
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

// =========================================================================
// 5. 叙事中文化、37 内置校验、Playbook 码点预算 <= PLAY_PLAYBOOK_INDEX_MAX_CHARS 与核心 13 工具基线
// =========================================================================
await test('5. 叙事中文化无泄漏、35 内置脚本契约全过、PlaybookIndex <= PLAY_PLAYBOOK_INDEX_MAX_CHARS 与 16 工具基线', async () => {
  assert.equal(BUILTIN_MODE_NAMES.length, 0);
  assert.equal(BUILTIN_TASK_NAMES.length, 42);
  assert.equal(BUILTIN_BEHAVIOR_NAMES.length, 42);
  assert.equal(MC_TOOL_NAMES.length, 16);
  assert.ok(MC_TOOL_NAMES.includes('mc_set_idle'));
  assert.ok(MC_TOOL_NAMES.includes('mc_tactic'));
  assert.ok(MC_TOOL_NAMES.includes('mc_inspect_blocks'));
  assert.ok(MC_TOOL_NAMES.includes('mc_inventory'));
  assert.ok(MC_TOOL_NAMES.includes('mc_protected_zone'));
  assert.ok(BUILTIN_TASK_NAMES.includes('eat_food'));
  assert.ok(BUILTIN_TASK_NAMES.includes('build_temp_shelter'));
  assert.ok(BUILTIN_TASK_NAMES.includes('build_blueprint'));
  assert.ok(BUILTIN_TASK_NAMES.includes('place_blocks'));
  assert.ok(BUILTIN_TASK_NAMES.includes('run_sequence'));
  assert.ok(SENSE_METHODS.includes('scanWildFoodAnimals'));
  assert.ok(SENSE_METHODS.includes('inspectShelterArea'));
  assert.ok(SENSE_METHODS.includes('blueprintStore'));
  assert.ok(ACTION_METHODS.includes('huntPassiveFood'));
  assert.ok(ACTION_METHODS.includes('useItemOnBlock'));
  assert.ok(ACTION_METHODS.includes('manageBlueprint'));
  assert.ok(BEHAVIOR_API_REFERENCE.includes('api.sense.scanWildFoodAnimals'));
  assert.ok(BEHAVIOR_API_REFERENCE.includes('api.sense.inspectShelterArea'));
  assert.ok(BEHAVIOR_API_REFERENCE.includes('api.actions.huntPassiveFood'));

  const runner5 = new WorkerScriptRunner();
  const loaded = loadBuiltinBehaviors();
  assert.equal(loaded.length, 42);
  for (const entry of loaded) {
    const vRes = await runner5.validateScript(entry.code, 1000);
    assert.equal(vRes.ok, true, `${entry.name} 运行时静态校验通过: ${JSON.stringify(vRes)}`);
    assert.deepEqual(vRes.meta, BUILTIN_BEHAVIOR_METAS[entry.name], `${entry.name} 提取 meta 须与 index.ts 权威一致`);
  }

  const indexCodepoints = [...JSON.stringify(MC_PLAYBOOK_PROVIDER.getIndex('ent'))].length;
  assert.ok(
    indexCodepoints <= PLAY_PLAYBOOK_INDEX_MAX_CHARS,
    `PlaybookIndexCodepoints=${indexCodepoints} 必须 <= ${PLAY_PLAYBOOK_INDEX_MAX_CHARS}`,
  );

  const nar = new McNarrativeTracker();
  const shelterOk = nar.recordActivityOutcome({
    entityId: 'ent_n',
    behaviorName: 'build_temp_shelter',
    state: 'succeeded',
    output: { tier: 'L3_enclosed_hut', position: { x: 4, y: 64, z: -2 }, torchesPlaced: 1 },
    nowMs: 1000,
    occurredAt: new Date(1000).toISOString(),
  });
  assert.ok(shelterOk && shelterOk.text.includes('(4, 64, -2)'));
  assert.equal(/_/.test(shelterOk.text), false, `不得泄漏下划线内部码: ${shelterOk.text}`);

  const shelterFail = nar.recordActivityOutcome({
    entityId: 'ent_n2',
    behaviorName: 'build_temp_shelter',
    state: 'failed',
    output: { reason: 'player_structure_nearby' },
    nowMs: 60_000,
    occurredAt: new Date(60_000).toISOString(),
  });
  assert.ok(shelterFail && shelterFail.text.includes('玩家的建筑'));
  assert.equal(/_/.test(shelterFail.text), false, `失败叙事不得泄漏下划线: ${shelterFail.text}`);

  const shelterFailNamed = nar.recordActivityOutcome({
    entityId: 'ent_n2_named',
    behaviorName: 'build_temp_shelter',
    state: 'failed',
    output: {
      reason: 'player_structure_nearby',
      structure: 'dark_oak_planks',
      position: { x: -16, y: 64, z: -4 },
    },
    nowMs: 65_000,
    occurredAt: new Date(65_000).toISOString(),
  });
  assert.ok(shelterFailNamed && shelterFailNamed.text.includes('玩家的建筑'));
  assert.ok(shelterFailNamed.text.includes('(-16, 64, -4)'), `应包含具体坐标: ${shelterFailNamed.text}`);
  assert.equal(
    shelterFailNamed.text.includes('dark_oak_planks'),
    false,
    `不得泄漏原始方块 ID: ${shelterFailNamed.text}`,
  );
  assert.equal(/_/.test(shelterFailNamed.text), false, `失败叙事不得泄漏下划线: ${shelterFailNamed.text}`);

  const shelterIncomplete = nar.recordActivityOutcome({
    entityId: 'ent_n2b',
    behaviorName: 'build_temp_shelter',
    state: 'failed',
    output: { reason: 'shelter_incomplete' },
    nowMs: 120_000,
    occurredAt: new Date(120_000).toISOString(),
  });
  assert.ok(shelterIncomplete && shelterIncomplete.text.includes('封顶'));
  assert.equal(/_/.test(shelterIncomplete.text), false);

  const forageHunt = nar.recordActivityOutcome({
    entityId: 'ent_n3',
    behaviorName: 'forage',
    state: 'succeeded',
    output: { harvestedCount: 0, replantedCount: 0, huntedCount: 2, cookedCount: 3 },
    nowMs: 3000,
    occurredAt: new Date(3000).toISOString(),
  });
  assert.ok(forageHunt && forageHunt.text.includes('打猎') && forageHunt.text.includes('烤熟'));
  const forageNoFood = nar.recordActivityOutcome({
    entityId: 'ent_n4',
    behaviorName: 'forage',
    state: 'failed',
    output: { reason: 'no_food_source_nearby' },
    nowMs: 4000,
    occurredAt: new Date(4000).toISOString(),
  });
  assert.ok(forageNoFood && forageNoFood.text.includes('暂无成熟作物或可猎野生动物'));
  const shelterSealed = nar.recordActivityOutcome({
    entityId: 'ent_n5',
    behaviorName: 'build_temp_shelter',
    state: 'succeeded',
    output: { tier: 'L3_enclosed_hut', doorPlaced: false },
    nowMs: 5000,
    occurredAt: new Date(5000).toISOString(),
  });
  assert.ok(shelterSealed && shelterSealed.text.includes('封好出入口'));

  const digOkRem = nar.recordActivityOutcome({
    entityId: 'ent_n6',
    behaviorName: 'dig_blocks',
    state: 'succeeded',
    output: {
      dugCount: 5,
      dropsPicked: 3,
      remainingDropsNearby: 2,
      remainingDropNames: ['oak_log', 'oak_sapling'],
    },
    nowMs: 6000,
    occurredAt: new Date(6000).toISOString(),
  });
  assert.ok(digOkRem && digOkRem.text.includes('5') && digOkRem.text.includes('3'));
  assert.ok(digOkRem.text.includes('橡木原木') && digOkRem.text.includes('橡木树苗'));
  assert.equal(/_/.test(digOkRem.text), false, `dig-blocks 叙事不得泄漏下划线: ${digOkRem.text}`);

  const digNoDrops = nar.recordActivityOutcome({
    entityId: 'ent_n7',
    behaviorName: 'dig_blocks',
    state: 'succeeded',
    output: { dugCount: 4, dropsPicked: 0 },
    nowMs: 7000,
    occurredAt: new Date(7000).toISOString(),
  });
  assert.ok(digNoDrops && digNoDrops.text.includes('4') && digNoDrops.text.includes('未拾取'));
  assert.equal(/_/.test(digNoDrops.text), false);

  const digRoofFail = nar.recordActivityOutcome({
    entityId: 'ent_n8',
    behaviorName: 'dig_blocks',
    state: 'failed',
    output: { reason: 'own_blueprint_roof', dugCount: 0, dropsPicked: 0 },
    nowMs: 8000,
    occurredAt: new Date(8000).toISOString(),
  });
  assert.ok(digRoofFail && digRoofFail.text.includes('蓝图屋顶'));
  assert.equal(/_/.test(digRoofFail.text), false);
});

await test('6. dig_blocks/mine_visible_block 掉落物去重续捡、残留扫描、拒收 escape_pit 与 stairs_down 水下安全停手', async () => {
  const runner6 = new WorkerScriptRunner();
  const builtins6 = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
  const digCode = builtins6.get('dig_blocks').code;
  const mineCode = builtins6.get('mine_visible_block').code;

  // 6a. dig_blocks 砍树后：树冠卡叶掉落失败后不 break，回退 observe 续捡地面掉落（含 y=64.125 对齐与死亡排除圈过滤），并汇总 remainingDropsNearby
  {
    let felled = false;
    const drops = new Map([
      ['h_leaf', { handle: 'h_leaf', category: 'item', itemName: 'oak_log', position: { x: 4.5, y: 69, z: 0.5 }, distance: 4.2 }],
      ['h_dead', { handle: 'h_dead', category: 'item', itemName: 'diamond', position: { x: -8.5, y: 64, z: 0.5 }, distance: 9.0 }],
      ['h_snow', { handle: 'h_snow', category: 'item', itemName: 'oak_log', position: { x: 2.5, y: 64.125, z: 0.5 }, distance: 2.0 }],
      ['h_leftover', { handle: 'h_leftover', category: 'item', itemName: 'oak_sapling', position: { x: 3.5, y: 64, z: 1.5 }, distance: 3.2 }],
    ]);
    const moveTargets = [];
    let stopMoveCalls = 0;
    const res = await runner6.start(
      digCode,
      { blockName: 'oak_log', count: 4, collectDrops: true },
      {
        sense: {
          vitals: async () => ({ health: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
          socialContext: async () => ({
            deathDropExclusionZones: [{ x: -8.5, y: 64, z: 0.5, radius: 4 }],
          }),
          scanNaturalTree: async ({ excludePositions = [] }) => {
            if (felled || excludePositions.length > 0) return { found: false };
            return {
              found: true,
              isNatural: true,
              logName: 'oak_log',
              basePositions: [{ x: 2, y: 64, z: 0 }],
              logs: [{ x: 2, y: 64, z: 0 }, { x: 2, y: 65, z: 0 }],
              minY: 64,
            };
          },
          findBlock: async () => ({ found: false }),
          findEntity: async ({ kind }) => {
            if (kind !== 'item') return { found: false };
            const leaf = drops.get('h_leaf');
            return leaf ? { found: true, ...leaf } : { found: false };
          },
          observe: async () => ({
            vitals: { position: { x: 0.5, y: 64, z: 0.5 } },
            entities: [...drops.values()],
          }),
        },
        actions: {
          dig: async () => {
            felled = true;
            return { ok: true, outcome: 'success' };
          },
          moveNear: async ({ position }) => {
            moveTargets.push({ ...position });
            if (Math.abs(position.y - 69) < 0.5) return { ok: false, outcome: 'failure', reason: 'no_path' };
            if (Math.hypot(position.x - 2.5, position.z - 0.5) <= 1.0) drops.delete('h_snow');
            if (Math.hypot(position.x - 3.5, position.z - 1.5) <= 1.0) return { ok: false, outcome: 'failure', reason: 'no_path' };
            return { ok: true, outcome: 'success' };
          },
          stopMove: async () => {
            stopMoveCalls += 1;
            return { ok: true };
          },
        },
      },
      { timeoutMs: 6000 },
    ).done;
    assert.equal(res.output?.ok, true, `dig_blocks 应成功: ${JSON.stringify(res.output)}`);
    assert.ok(res.output.dropsPicked >= 1, `应跳过树冠失败继续捡起地面雪层掉落: ${JSON.stringify(res.output)}`);
    assert.ok(stopMoveCalls >= 1, 'collectNearbyDrops 必须在 finally 中调用 stopMove');
    const snowApproach = moveTargets.find((p) => Math.hypot(p.x - 2.5, p.z - 0.5) < 0.5);
    assert.equal(snowApproach?.y, 64, `y=64.125 必须对齐为 64: ${JSON.stringify(snowApproach)}`);
    assert.equal(
      moveTargets.some((p) => Math.hypot(p.x + 8.5, p.z - 0.5) < 1.5),
      false,
      '死亡排除圈内掉落物不得靠近',
    );
    assert.equal(res.output.remainingDropsNearby, 1, `应扫描到地面残留树苗: ${JSON.stringify(res.output)}`);
    assert.deepEqual(res.output.remainingDropNames, ['oak_sapling']);
  }

  // 6b. dig_blocks({ pattern: 'escape_pit' }) 已被移除：无论是否在蓝图内，均应直接拒绝且不得调用 escapePit 或挖掘
  {
    let digCalls = 0;
    let escCalls = 0;
    const escRejectRes = await runner6.start(
      digCode,
      { pattern: 'escape_pit', direction: 'east' },
      {
        sense: {
          vitals: async () => ({ health: 20, position: { x: 3.5, y: 69, z: 3.5 } }),
          blueprintStore: async () => ({
            ok: true,
            blueprints: [
              { id: 'bp_home', status: 'completed', bounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 6, y: 71, z: 6 } } },
            ],
          }),
        },
        actions: {
          dig: async () => { digCalls += 1; return { ok: true, outcome: 'success' }; },
          escapePit: async () => { escCalls += 1; return { ok: true, escaped: true }; },
        },
      },
      { timeoutMs: 4000 },
    ).done;
    assert.equal(escRejectRes.output?.ok, false, 'dig_blocks 不得再接受 pattern:"escape_pit"');
    assert.equal(escRejectRes.output?.reason, 'invalid_pattern');
    assert.equal(escCalls, 0, '不得隐式转发至 escapePit');
    assert.equal(digCalls, 0, '不得执行挖掘');
  }

  // 6d. dig_blocks({ pattern: 'stairs_down' }) 浅水高氧(oxygenLevel=20)继续掘进，水下低氧(oxygenLevel<=8)按 water_hazard 安全停手
  {
    let stepVitalsCalls = 0;
    let dugDownCount = 0;
    const highOxyRes = await runner6.start(
      digCode,
      { pattern: 'stairs_down', direction: 'east', steps: 2 },
      {
        sense: {
          vitals: async () => {
            stepVitalsCalls += 1;
            return {
              health: 20,
              position: { x: Math.min(2, stepVitalsCalls - 1) + 0.5, y: Math.max(62, 64 - (stepVitalsCalls - 1)), z: 0.5 },
              inWater: true,
              onGround: true,
              oxygenLevel: 20,
            };
          },
          blueprintStore: async () => ({ ok: true, blueprints: [] }),
        },
        actions: {
          dig: async () => { dugDownCount += 1; return { ok: true, outcome: 'success' }; },
          moveNear: async () => ({ ok: true, outcome: 'success' }),
        },
      },
      { timeoutMs: 4000 },
    ).done;
    assert.equal(highOxyRes.output?.ok, true, `浅水高氧 stairs_down 应继续掘进: ${JSON.stringify(highOxyRes.output)}`);
    assert.ok(dugDownCount >= 3);

    const lowOxyRes = await runner6.start(
      digCode,
      { pattern: 'stairs_down', direction: 'east', steps: 2 },
      {
        sense: {
          vitals: async () => ({
            health: 20,
            position: { x: 0.5, y: 64, z: 0.5 },
            inWater: true,
            onGround: false,
            oxygenLevel: 8,
          }),
          blueprintStore: async () => ({ ok: true, blueprints: [] }),
        },
        actions: {
          dig: async () => ({ ok: true, outcome: 'success' }),
          moveNear: async () => ({ ok: true, outcome: 'success' }),
        },
      },
      { timeoutMs: 4000 },
    ).done;
    assert.equal(lowOxyRes.output?.ok, false);
    assert.equal(lowOxyRes.output?.reason, 'water_hazard', `水下低氧(oxygenLevel<=8)必须以 water_hazard 安全中止: ${JSON.stringify(lowOxyRes.output)}`);
  }

  // 6c. mine_visible_block 多棵砍树每棵砍完立即清理掉落，且 collectNearbyItemDrops 跳过失败不 return
  {
    let treeIdx = 0;
    const drops = new Map([
      ['m_bad', { handle: 'm_bad', category: 'item', itemName: 'oak_log', position: { x: 5.5, y: 69, z: 0.5 }, distance: 4.5 }],
      ['m_ok', { handle: 'm_ok', category: 'item', itemName: 'oak_log', position: { x: 2.5, y: 64.25, z: 0.5 }, distance: 2.0 }],
    ]);
    const mvLog = [];
    const mRes = await runner6.start(
      mineCode,
      { blockName: 'oak_log', count: 4, pickUpDrops: true },
      {
        sense: {
          vitals: async () => ({ health: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
          scanNaturalTree: async ({ excludePositions = [] }) => {
            const ex = new Set(excludePositions.map((p) => `${p.x},${p.y},${p.z}`));
            if (treeIdx === 0 && !ex.has('2,64,0')) {
              return { found: true, isNatural: true, logName: 'oak_log', basePositions: [{ x: 2, y: 64, z: 0 }], logs: [{ x: 2, y: 64, z: 0 }, { x: 2, y: 65, z: 0 }], minY: 64 };
            }
            if (!ex.has('10,64,0')) {
              return { found: true, isNatural: true, logName: 'oak_log', basePositions: [{ x: 10, y: 64, z: 0 }], logs: [{ x: 10, y: 64, z: 0 }, { x: 10, y: 65, z: 0 }], minY: 64 };
            }
            return { found: false };
          },
          findBlock: async () => ({ found: false }),
          findEntity: async ({ kind }) => (kind === 'item' && drops.has('m_bad') ? { found: true, ...drops.get('m_bad') } : { found: false }),
          observe: async () => ({ vitals: { position: { x: 0.5, y: 64, z: 0.5 } }, entities: [...drops.values()] }),
        },
        actions: {
          dig: async ({ position }) => {
            if (position.x === 2 && position.y === 64) treeIdx = 1;
            return { ok: true, outcome: 'success' };
          },
          moveNear: async ({ position }) => {
            mvLog.push({ ...position });
            if (Math.abs(position.y - 69) < 0.5) return { ok: false, outcome: 'failure', reason: 'no_path' };
            if (Math.hypot(position.x - 2.5, position.z - 0.5) < 1.0) drops.delete('m_ok');
            return { ok: true, outcome: 'success' };
          },
          stopMove: async () => ({ ok: true }),
          lookAt: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 6000 },
    ).done;
    assert.equal(mRes.output?.ok, true);
    assert.equal(drops.has('m_ok'), false, 'mine_visible_block 砍完第一棵树应跳过失败树冠掉落并捡起地面 m_ok');
    assert.equal(mvLog.some((p) => Math.hypot(p.x - 2.5, p.z - 0.5) < 0.5 && p.y === 64), true, '应将 y=64.25 对齐到 64');
  }
});

await test('批 3A 狩猎回归：哞菇/鱿鱼等扩充物种、血条标签不误杀、L角野生放行、与 allowProtectedLivestock 显式宰畜', async () => {
  const { huntPassiveFood } = await importDist('primitives/hunting.js');
  for (const sp of ['mooshroom', 'squid', 'glow_squid', 'pufferfish', 'tropical_fish']) {
    assert.equal(isWildFoodAnimalName(sp), true);
  }

  // displayName 带服务端血条 [10/10] 仍识为默认野生猪；真自定义名 小白牛 仍保护
  assert.equal(isCustomNamedEntity({ id: 1, name: 'pig', displayName: '§aPig [10/10]' }, 'pig'), false);
  assert.equal(isCustomNamedEntity({ id: 2, name: 'cow', displayName: '小白牛' }, 'cow'), true);

  // 屋外仅 2 面直角拐角墙 & 自然树冠遮蔽不再误判家畜
  const lBlocks = buildFlatWorldMap(-20, 20, -20, 20, 63);
  lBlocks.set('6,64,4', makeBlock('oak_fence', { x: 6, y: 64, z: 4 }));
  lBlocks.set('4,64,6', makeBlock('oak_fence', { x: 4, y: 64, z: 6 }));
  // 橡树叶天然树冠遮蔽 (-5, 67, 5) + 两株旁树干
  lBlocks.set('-5,67,5', makeBlock('oak_leaves', { x: -5, y: 67, z: 5 }));
  lBlocks.set('-4,65,5', makeBlock('oak_log', { x: -4, y: 65, z: 5 }));
  lBlocks.set('-5,65,6', makeBlock('oak_log', { x: -5, y: 65, z: 6 }));
  const lBot = makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: lBlocks });
  assert.equal(inspectLivestockProtection(lBot, { x: 6, y: 64, z: 6 }).protected, false, '屋外双邻拐角围栏不应误判为圈养围栏');
  assert.equal(inspectLivestockProtection(lBot, { x: -5, y: 64, z: 5 }).protected, false, '天然树叶树冠下野生动物不应误判为屋顶畜棚');

  // 仅宿主 ignoreDanger: true 允许显式屠宰围栏内动物，沙箱入参 allowProtectedLivestock/allowLivestock 不得提权
  const penBlocks = buildFlatWorldMap(-8, 8, -8, 8, 63);
  for (let x = 2; x <= 6; x += 1) {
    penBlocks.set(`${x},64,2`, makeBlock('oak_fence', { x, y: 64, z: 2 }));
    penBlocks.set(`${x},64,6`, makeBlock('oak_fence', { x, y: 64, z: 6 }));
  }
  for (let z = 2; z <= 6; z += 1) {
    penBlocks.set(`2,64,${z}`, makeBlock('oak_fence', { x: 2, y: 64, z }));
    penBlocks.set(`6,64,${z}`, makeBlock('oak_fence', { x: 6, y: 64, z }));
  }
  const penBot = makeMockBot({
    position: { x: 3.5, y: 64, z: 3.5 },
    blocks: penBlocks,
    entities: { 50: { id: 50, name: 'cow', type: 'animal', health: 4, position: { x: 4.5, y: 64, z: 4.5 } } },
  });
  const ctxOk = makeAliveCtx();
  const penDefault = await huntPassiveFood(penBot)({ handle: '50' }, ctxOk);
  assert.equal(penDefault.reason, 'protected_livestock');
  assert.ok(String(penDefault.output?.detail ?? '').includes('ignoreDanger: true'));
  assert.equal((await huntPassiveFood(penBot)({ handle: '50', allowProtectedLivestock: true, allowLivestock: true }, ctxOk)).reason, 'protected_livestock');
  assert.equal((await huntPassiveFood(penBot, { ignoreDanger: true })({ handle: '50' }, ctxOk)).outcome, 'success');
});

await test('批 3B 庇护所回归(B9)：恶地橙色陶瓦山洞 + ignoreDanger 统一放行玩家建筑旁与保护区避险', async () => {
  const badlands = buildFlatWorldMap(-10, 10, -10, 10, 63, { floorBlock: 'orange_terracotta' });
  // 在 x=4..6, z=-1..1 搭一座 4..6 高的恶地陶瓦山丘供 2x2x3 山洞选址
  for (let x = 4; x <= 7; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      for (let y = 64; y <= 67; y += 1) {
        badlands.set(`${x},${y},${z}`, makeBlock('orange_terracotta', { x, y, z }));
      }
    }
  }
  // 中心旁边放一根非保护建筑区木材，验证默认拦截 vs ignoreDanger: true 放行
  badlands.set('1,64,2', makeBlock('oak_planks', { x: 1, y: 64, z: 2 }));
  const shBot = makeMockBot({
    position: { x: 0.5, y: 64, z: 0.5 },
    blocks: badlands,
    items: [{ name: 'wooden_pickaxe', count: 1 }],
  });
  const blockedRes = inspectShelterArea(shBot, { searchRadius: 8, allowStoneBurrow: true });
  assert.equal(blockedRes.playerStructureNearby.blocked, true);

  const looseRes = inspectShelterArea(shBot, {
    searchRadius: 8,
    allowStoneBurrow: true,
    ignoreDanger: true,
    allowUnloadedOuterRing: true,
  });
  assert.equal(looseRes.playerStructureNearby.blocked, false);
  assert.equal(looseRes.burrow.found, true, '允许恶地橙色陶瓦山洞在 ignoreDanger 放开后命中选址');

  // 保护区默认拦截，ignoreDanger: true 时按统一总闸门放行
  const protDefault = inspectShelterArea(shBot, {
    searchRadius: 8,
    allowStoneBurrow: true,
    isProtectedPos: () => true,
  });
  assert.equal(protDefault.burrow.found, false);
  assert.equal(protDefault.flatHut.found, false);
  const protIgnored = inspectShelterArea(shBot, {
    searchRadius: 8,
    allowStoneBurrow: true,
    ignoreDanger: true,
    isProtectedPos: () => true,
  });
  assert.equal(protIgnored.burrow.found, true);
});

const failed = results.filter((r) => !r.ok);
console.log(`\nMC18 汇总：共 ${results.length} 项，失败 ${failed.length} 项`);
if (failed.length > 0) {
  process.exitCode = 1;
}
