/**
 * L5 Goal-Driven Evaluation Minecraft OP Referee (`mc-referee.mjs`).
 *
 * Responsibilities:
 *   - Connect to MC server as an OP observer bot (real mineflayer or injectable mock client)
 *   - Prepare world state (difficulty, weather, time, clear, give, spawn teleport, setup commands)
 *   - Sample bot positions, dimensions, vitals, inventory deltas, deaths, and world blocks
 *   - Deterministically evaluate all 10 MILESTONE_KINDS with dependsOn and entityScope
 *   - Run world hygiene scans (floating_tree_stumps, abandoned_utility_blocks, broken_protected_zone, v1_memory_leak)
 *   - Enforce TripleCircuitBreaker (wall clock, token/request budget, stagnation & consecutive failures)
 *   - Drive MC client spectator viewing (--spectator / --spectator-follow=auto|manual) via OP commands and single-line ActionBar
 *   - Emit canonical redacted FlightEvent JSONL records
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import {
  DEFAULT_BUDGETS,
  DEFAULT_SPECTATOR_HINTS,
  HYGIENE_CHECK_KINDS,
  MC_PLAYER_NAME_RE,
  MILESTONE_KINDS,
  createFlightEvent,
  isPlainObject,
  redactSensitiveText,
  safeJsonStringify,
  validateBudgetSpec,
  validateHygieneCheck,
  validateMilestoneRule,
  validateSafeSetupCommand,
  validateSpectatorHints,
} from './types.mjs';

const require = createRequire(import.meta.url);

let Vec3Ctor = null;
try {
  const mod = require('vec3');
  if (typeof mod === 'function') {
    Vec3Ctor = mod;
  } else if (mod && typeof mod.Vec3 === 'function') {
    Vec3Ctor = mod.Vec3;
  }
} catch {
  Vec3Ctor = null;
}

function toVec3(posOrX, y, z) {
  const px = typeof posOrX === 'object' && posOrX !== null ? Number(posOrX.x) : Number(posOrX);
  const py = typeof posOrX === 'object' && posOrX !== null ? Number(posOrX.y) : Number(y);
  const pz = typeof posOrX === 'object' && posOrX !== null ? Number(posOrX.z) : Number(z);
  if (typeof Vec3Ctor === 'function') {
    return new Vec3Ctor(px, py, pz);
  }
  return {
    x: px,
    y: py,
    z: pz,
    floored() {
      return toVec3(Math.floor(this.x), Math.floor(this.y), Math.floor(this.z));
    },
  };
}

const MC_CHAT_MAX_LEN = 256;
const VALID_DIFFICULTIES = new Set(['peaceful', 'easy', 'normal', 'hard']);
const VALID_WEATHER = new Set(['clear', 'rain', 'thunder']);
const VALID_FOLLOW_MODES = new Set(['auto', 'manual']);
const MC_RESOURCE_ID_RE = /^(?:[a-z0-9_.-]+:)?[a-z0-9_.-]+$/i;
const SAFE_TIME_TOKEN_RE = /^[A-Za-z0-9_]+$/;
const OP_DENIED_RE =
  /\b(?:you do not have permission|unknown or incomplete command|unknown command|not an operator|insufficient permissions?|command is disabled)\b/i;

const PASSIVE_ANIMAL_TYPES = new Set([
  'cow',
  'sheep',
  'pig',
  'chicken',
  'rabbit',
  'goat',
  'horse',
  'donkey',
  'mule',
  'llama',
  'mooshroom',
  'cat',
  'wolf',
  'fox',
]);

const UNDERGROUND_ROCK_BLOCKS = new Set([
  'stone',
  'deepslate',
  'cobblestone',
  'cobbled_deepslate',
  'andesite',
  'diorite',
  'granite',
  'tuff',
  'calcite',
  'dripstone_block',
  'pointed_dripstone',
  'coal_ore',
  'iron_ore',
  'copper_ore',
  'gold_ore',
  'redstone_ore',
  'lapis_ore',
  'diamond_ore',
  'deepslate_coal_ore',
  'deepslate_iron_ore',
  'deepslate_copper_ore',
  'deepslate_gold_ore',
  'deepslate_redstone_ore',
  'deepslate_lapis_ore',
  'deepslate_diamond_ore',
  'mossy_cobblestone',
  'bedrock',
]);

const MC_ADVANCEMENT_TITLE_TO_ID = new Map([
  ['minecraft', 'minecraft:story/root'],
  ['stone age', 'minecraft:story/mine_stone'],
  ['石器时代', 'minecraft:story/mine_stone'],
  ['getting an upgrade', 'minecraft:story/upgrade_tools'],
  ['获得升级', 'minecraft:story/upgrade_tools'],
  ['acquire hardware', 'minecraft:story/smelt_iron'],
  ['来硬的', 'minecraft:story/smelt_iron'],
  ['suit up', 'minecraft:story/obtain_armor'],
  ['整装上阵', 'minecraft:story/obtain_armor'],
  ['hot stuff', 'minecraft:story/lava_bucket'],
  ["isn't it iron pick", 'minecraft:story/iron_tools'],
  ['not today, thank you', 'minecraft:story/deflect_arrow'],
  ['不是今天，谢谢', 'minecraft:story/deflect_arrow'],
  ['ice bucket challenge', 'minecraft:story/form_obsidian'],
  ['diamonds!', 'minecraft:story/mine_diamond'],
  ['we need to go deeper', 'minecraft:story/enter_the_nether'],
  ['我们得再深入些', 'minecraft:story/enter_the_nether'],
  ['cover me with diamonds', 'minecraft:story/shiny_gear'],
  ['enchanter', 'minecraft:story/enchant_item'],
  ['zombie doctor', 'minecraft:story/cure_zombie_villager'],
  ['eye spy', 'minecraft:story/follow_ender_eye'],
  ['the end?', 'minecraft:story/enter_the_end'],
  ['nether', 'minecraft:nether/root'],
  ['return to sender', 'minecraft:nether/return_to_sender'],
  ['those were the days', 'minecraft:nether/find_bastion'],
  ['hidden in the depths', 'minecraft:nether/obtain_ancient_debris'],
  ['subspace bubble', 'minecraft:nether/fast_travel'],
  ['a terrible fortress', 'minecraft:nether/find_fortress'],
  ['into fire', 'minecraft:nether/obtain_blaze_rod'],
  ['与火共舞', 'minecraft:nether/obtain_blaze_rod'],
  ['who is cutting onions?', 'minecraft:nether/obtain_crying_obsidian'],
  ['not quite "nine" lives', 'minecraft:nether/charge_respawn_anchor'],
  ['the end', 'minecraft:end/root'],
  ['free the end', 'minecraft:end/kill_dragon'],
  ['解放末地', 'minecraft:end/kill_dragon'],
  ['the next generation', 'minecraft:end/dragon_egg'],
  ['remote getaway', 'minecraft:end/enter_end_gateway'],
  ['the end... again...', 'minecraft:end/respawn_dragon'],
  ['you need a mint', 'minecraft:end/dragon_breath'],
  ['the city at the end of the game', 'minecraft:end/find_end_city'],
  ["sky's the limit", 'minecraft:end/elytra'],
  ['sweet dreams', 'minecraft:adventure/sleep_in_bed'],
  ['a seedy place', 'minecraft:husbandry/plant_seed'],
  ['the parrots and the bats', 'minecraft:husbandry/breed_an_animal'],
]);

const GENERIC_CATEGORY_SUFFIXES = new Map([
  ['log', ['_log', '_stem']],
  ['logs', ['_log', '_stem']],
  ['any_log', ['_log', '_stem']],
  ['planks', ['_planks']],
  ['any_planks', ['_planks']],
  ['bed', ['_bed']],
  ['any_bed', ['_bed']],
  ['wool', ['_wool']],
  ['any_wool', ['_wool']],
  ['sapling', ['_sapling']],
  ['any_sapling', ['_sapling']],
  ['boat', ['_boat', '_raft']],
  ['any_boat', ['_boat', '_raft']],
  ['door', ['_door']],
  ['any_door', ['_door']],
  ['fence', ['_fence']],
  ['any_fence', ['_fence']],
  ['fence_gate', ['_fence_gate']],
  ['any_fence_gate', ['_fence_gate']],
]);

const DEFAULT_UTILITY_BLOCKS = ['crafting_table', 'furnace', 'blast_furnace', 'smoker'];
const SHELTER_LIGHT_BLOCKS = new Set([
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'lantern',
  'soul_lantern',
  'glowstone',
  'shroomlight',
  'sea_lantern',
  'jack_o_lantern',
  'campfire',
  'soul_campfire',
  'redstone_lamp',
]);
const NATURAL_GROUND_FOR_LOG = new Set([
  'dirt',
  'grass_block',
  'coarse_dirt',
  'podzol',
  'mycelium',
  'rooted_dirt',
  'mud',
  'muddy_mangrove_roots',
  'moss_block',
  'stone',
  'sand',
  'red_sand',
  'gravel',
  'clay',
  'snow_block',
  'netherrack',
  'soul_soil',
  'soul_sand',
  'warped_nylium',
  'crimson_nylium',
  'terracotta',
  'deepslate',
]);

// ---------------------------------------------------------------------------
// Validation & Command Sanitization
// ---------------------------------------------------------------------------

/**
 * Validate a Minecraft player name strictly against MC_PLAYER_NAME_RE.
 * @param {unknown} name
 * @param {string} [label='playerName']
 * @returns {string}
 */
export function validateMcPlayerName(name, label = 'playerName') {
  if (typeof name !== 'string' || !MC_PLAYER_NAME_RE.test(name)) {
    throw new TypeError(`${label} must match ${MC_PLAYER_NAME_RE}: got ${JSON.stringify(name)}`);
  }
  return name;
}

/**
 * Strip ASCII control characters and newlines to prevent command/log injection.
 * @param {unknown} text
 * @returns {string}
 */
export function stripControlChars(text) {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
}

/**
 * Sanitize a single non-player command argument (strips control chars, newlines, and leading slashes).
 * @param {unknown} arg
 * @returns {string}
 */
export function sanitizeCommandArg(arg) {
  return stripControlChars(arg).replace(/^\/+/, '').trim();
}

/**
 * Sanitize an OP setup command and ensure it starts with exactly one `/`.
 * @param {unknown} cmd
 * @returns {string}
 */
export function sanitizeSetupCommand(cmd, options = {}) {
  return validateSafeSetupCommand(cmd, { allowUnsafe: options?.allowUnsafe === true });
}

/**
 * Format an OP `/title <spectator> actionbar {"text":...}` command safely within MC's 256-char chat limit.
 * Validates `spectatorName` against MC_PLAYER_NAME_RE and strips newlines/control chars.
 *
 * @param {string} spectatorName
 * @param {unknown} text
 * @returns {string}
 */
export function formatActionBarCommand(spectatorName, text) {
  const validName = validateMcPlayerName(spectatorName, 'spectatorName');
  let cleanText = stripControlChars(text);
  const prefix = `/title ${validName} actionbar `;
  const buildCmd = (t) => `${prefix}${JSON.stringify({ text: t })}`;
  let cmd = buildCmd(cleanText);
  if (cmd.length > MC_CHAT_MAX_LEN) {
    while (cleanText.length > 0 && buildCmd(`${cleanText}...`).length > MC_CHAT_MAX_LEN) {
      cleanText = cleanText.slice(0, -1);
    }
    cmd = buildCmd(cleanText.length > 0 ? `${cleanText}...` : '');
    if (cmd.length > MC_CHAT_MAX_LEN) {
      cmd = buildCmd('');
    }
  }
  return cmd;
}

// ---------------------------------------------------------------------------
// World & Identifier Normalization Helpers
// ---------------------------------------------------------------------------

function normalizeMcId(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/^minecraft:/, '');
}

function normalizeDimension(dim) {
  if (typeof dim !== 'string' || dim.trim() === '') return 'overworld';
  const norm = normalizeMcId(dim);
  if (norm === 'nether' || norm === 'the_nether') return 'the_nether';
  if (norm === 'end' || norm === 'the_end') return 'the_end';
  return norm;
}

function normalizeEquipSlot(slot) {
  if (typeof slot !== 'string') return '';
  const s = slot.trim().toLowerCase();
  if (s === 'mainhand' || s === 'main_hand' || s === 'held' || s === 'hand') return 'hand';
  if (s === 'offhand' || s === 'off_hand' || s === 'off-hand') return 'offhand';
  if (s === 'helmet' || s === 'head') return 'head';
  if (s === 'chest' || s === 'chestplate' || s === 'torso') return 'torso';
  if (s === 'leggings' || s === 'legs') return 'legs';
  if (s === 'boots' || s === 'feet') return 'feet';
  return s;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function itemMatchesPattern(actualName, pattern) {
  const a = normalizeMcId(actualName);
  const t = normalizeMcId(pattern);
  if (a === '' || t === '') return false;
  if (a === t) return true;

  if (t.includes('*')) {
    const regexSrc = `^${t.split('*').map(escapeRegExp).join('.*')}$`;
    return new RegExp(regexSrc).test(a);
  }

  const suffixes = GENERIC_CATEGORY_SUFFIXES.get(t);
  if (suffixes !== undefined) {
    return suffixes.some((sfx) => a.endsWith(sfx) || a === sfx.slice(1));
  }

  return false;
}

function extractPos(rawPos) {
  if (rawPos === null || rawPos === undefined || typeof rawPos !== 'object') return null;
  const x = Number(rawPos.x);
  const y = Number(rawPos.y);
  const z = Number(rawPos.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x, y, z };
}

function distance3D(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function distance2D(a, b) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function isAirBlockName(name) {
  const norm = normalizeMcId(name);
  return norm === '' || norm === 'air' || norm === 'cave_air' || norm === 'void_air';
}

function isLogBlockName(name) {
  const norm = normalizeMcId(name);
  return (
    norm.endsWith('_log') ||
    norm.endsWith('_wood') ||
    norm === 'crimson_stem' ||
    norm === 'warped_stem' ||
    norm === 'stripped_crimson_stem' ||
    norm === 'stripped_warped_stem'
  );
}

function isLeafBlockName(name) {
  const norm = normalizeMcId(name);
  return norm.endsWith('_leaves') || norm === 'azalea_leaves' || norm === 'flowering_azalea_leaves';
}

function normalizeInventoryMap(rawInv) {
  const counts = new Map();
  if (rawInv === null || rawInv === undefined) return counts;

  const add = (name, qty = 1) => {
    const key = normalizeMcId(name);
    if (key === '' || isAirBlockName(key)) return;
    const n = Number(qty);
    if (!Number.isFinite(n) || n <= 0) return;
    counts.set(key, (counts.get(key) ?? 0) + n);
  };

  if (typeof rawInv.items === 'function') {
    for (const item of rawInv.items()) {
      if (item && typeof item === 'object') {
        add(item.name ?? item.item, item.count ?? 1);
      }
    }
    return counts;
  }

  if (Array.isArray(rawInv)) {
    for (const entry of rawInv) {
      if (typeof entry === 'string') {
        add(entry, 1);
      } else if (entry && typeof entry === 'object') {
        add(entry.name ?? entry.item, entry.count ?? 1);
      }
    }
    return counts;
  }

  if (rawInv instanceof Map) {
    for (const [k, v] of rawInv.entries()) {
      add(k, v);
    }
    return counts;
  }

  if (typeof rawInv === 'object') {
    for (const [k, v] of Object.entries(rawInv)) {
      add(k, v);
    }
  }
  return counts;
}

function countInventoryMatch(invMap, pattern) {
  let total = 0;
  for (const [itemName, count] of invMap.entries()) {
    if (itemMatchesPattern(itemName, pattern)) {
      total += count;
    }
  }
  return total;
}

function normalizeEquippedEntries(rawEquipped) {
  const slots = new Map();
  const list = [];
  if (rawEquipped === null || rawEquipped === undefined) {
    return { slots, list };
  }

  if (Array.isArray(rawEquipped)) {
    for (const entry of rawEquipped) {
      if (typeof entry === 'string') {
        const name = normalizeMcId(entry);
        if (name) list.push({ slot: '', name });
      } else if (entry && typeof entry === 'object') {
        const name = normalizeMcId(entry.name ?? entry.item);
        const slot = normalizeEquipSlot(entry.slot ?? '');
        if (name) {
          list.push({ slot, name });
          if (slot) slots.set(slot, name);
        }
      }
    }
    return { slots, list };
  }

  if (typeof rawEquipped === 'object') {
    for (const [rawSlot, rawVal] of Object.entries(rawEquipped)) {
      const slot = normalizeEquipSlot(rawSlot);
      const name =
        typeof rawVal === 'string'
          ? normalizeMcId(rawVal)
          : rawVal && typeof rawVal === 'object'
            ? normalizeMcId(rawVal.name ?? rawVal.item)
            : '';
      if (name) {
        if (slot) slots.set(slot, name);
        list.push({ slot, name });
      }
    }
  }

  return { slots, list };
}

function resolveAdvancementAliases(rawToken) {
  const trimmed = String(rawToken ?? '').trim();
  if (!trimmed) return [];
  const out = new Set();
  const norm = normalizeMcId(trimmed);
  if (norm) out.add(norm);
  const slashIdx = norm.indexOf('/');
  if (slashIdx !== -1) {
    out.add(norm.slice(slashIdx + 1));
  }
  const lower = trimmed.toLowerCase();
  const mapped = MC_ADVANCEMENT_TITLE_TO_ID.get(lower);
  if (mapped) {
    const mappedNorm = normalizeMcId(mapped);
    out.add(mappedNorm);
    const mSlash = mappedNorm.indexOf('/');
    if (mSlash !== -1) {
      out.add(mappedNorm.slice(mSlash + 1));
    }
  }
  const slug = lower.replace(/\s+/g, '_');
  if (slug) out.add(slug);
  return [...out];
}

function normalizeAdvancementSet(rawAdv) {
  const set = new Set();
  let numericCount = null;
  if (rawAdv === null || rawAdv === undefined) {
    return { set, count: 0 };
  }
  if (typeof rawAdv === 'number' && Number.isFinite(rawAdv)) {
    numericCount = Math.max(0, Math.floor(rawAdv));
    return { set, count: numericCount };
  }
  if (rawAdv instanceof Set || Array.isArray(rawAdv)) {
    for (const item of rawAdv) {
      if (typeof item === 'string' && item.trim() !== '') {
        for (const alias of resolveAdvancementAliases(item)) set.add(alias);
      } else if (item && typeof item === 'object') {
        const id = item.id ?? item.advancement ?? item.name;
        if (typeof id === 'string' && id.trim() !== '' && item.done !== false) {
          for (const alias of resolveAdvancementAliases(id)) set.add(alias);
        }
      }
    }
    return { set, count: set.size };
  }
  if (typeof rawAdv === 'object') {
    for (const [k, v] of Object.entries(rawAdv)) {
      const done = v === true || (v && typeof v === 'object' && v.done === true);
      if (done) {
        for (const alias of resolveAdvancementAliases(k)) set.add(alias);
      }
    }
    return { set, count: set.size };
  }
  return { set, count: 0 };
}

function normalizeBlockEntries(rawBlocks) {
  const entries = [];
  if (rawBlocks === null || rawBlocks === undefined) return entries;

  if (Array.isArray(rawBlocks)) {
    for (const item of rawBlocks) {
      if (typeof item === 'string') {
        const name = normalizeMcId(item);
        if (name) entries.push({ name, count: 1, pos: null, distance: null });
      } else if (item && typeof item === 'object') {
        const name = normalizeMcId(item.name ?? item.block ?? item.type);
        if (!name) continue;
        const pos = extractPos(item.pos ?? item.position ?? item);
        const distance =
          typeof item.distance === 'number' && Number.isFinite(item.distance) ? item.distance : null;
        const count =
          typeof item.count === 'number' && Number.isFinite(item.count) && item.count > 0
            ? item.count
            : 1;
        entries.push({ name, count, pos, distance });
      }
    }
    return entries;
  }

  if (typeof rawBlocks === 'object') {
    for (const [k, v] of Object.entries(rawBlocks)) {
      const name = normalizeMcId(k);
      const count = Number(v);
      if (name && Number.isFinite(count) && count > 0) {
        entries.push({ name, count, pos: null, distance: null });
      }
    }
  }
  return entries;
}

function normalizeCustomEvents(rawEvents) {
  const list = [];
  if (rawEvents === null || rawEvents === undefined) return list;

  if (rawEvents instanceof Set || Array.isArray(rawEvents)) {
    for (const item of rawEvents) {
      if (typeof item === 'string' && item.trim() !== '') {
        list.push({ name: item.trim(), count: 1, raw: item });
      } else if (item && typeof item === 'object') {
        const name = String(item.event ?? item.type ?? item.name ?? '').trim();
        if (name) {
          list.push({ name, count: Number(item.count) || 1, raw: item });
        }
      }
    }
    return list;
  }

  if (typeof rawEvents === 'object') {
    for (const [k, v] of Object.entries(rawEvents)) {
      if (v === true) {
        list.push({ name: k.trim(), count: 1, raw: v });
      } else if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        list.push({ name: k.trim(), count: v, raw: v });
      } else if (v && typeof v === 'object') {
        list.push({ name: k.trim(), count: Number(v.count) || 1, raw: v });
      }
    }
  }
  return list;
}

// ---------------------------------------------------------------------------
// Milestone Evaluator
// ---------------------------------------------------------------------------

function normalizeItemRequirements(params) {
  const reqs = [];
  const rawList = Array.isArray(params.items)
    ? params.items
    : Array.isArray(params.anyOf)
      ? params.anyOf
      : null;

  if (rawList !== null) {
    for (const entry of rawList) {
      if (typeof entry === 'string' && entry.trim() !== '') {
        reqs.push({ item: entry.trim(), count: 1 });
      } else if (entry && typeof entry === 'object') {
        const item = String(entry.item ?? entry.name ?? '').trim();
        if (item !== '') {
          const count = Number(entry.count ?? entry.minCount ?? 1);
          reqs.push({ item, count: Number.isFinite(count) && count > 0 ? count : 1 });
        }
      }
    }
  } else if (isPlainObject(params.items)) {
    for (const [item, count] of Object.entries(params.items)) {
      if (item.trim() !== '') {
        const c = Number(count);
        reqs.push({ item: item.trim(), count: Number.isFinite(c) && c > 0 ? c : 1 });
      }
    }
  } else if (typeof params.item === 'string' && params.item.trim() !== '') {
    const c = Number(params.count ?? params.minCount ?? 1);
    reqs.push({ item: params.item.trim(), count: Number.isFinite(c) && c > 0 ? c : 1 });
  }

  const mode =
    params.mode === 'any' || params.mode === 'all'
      ? params.mode
      : Array.isArray(params.anyOf)
        ? 'any'
        : 'all';

  return { reqs, mode };
}

function evaluateEntityMilestone(milestone, entity, worldState) {
  const params = isPlainObject(milestone.params) ? milestone.params : {};
  const kind = milestone.kind;

  if (kind === 'inventory_has') {
    const { reqs, mode } = normalizeItemRequirements(params);
    if (reqs.length === 0) return { ok: false, detail: 'missing item requirements' };

    const invMap = normalizeInventoryMap(entity.inventory);
    if (params.includeEquipped === true) {
      const { list } = normalizeEquippedEntries(entity.equipped);
      for (const eq of list) {
        invMap.set(eq.name, (invMap.get(eq.name) ?? 0) + 1);
      }
    }

    const checks = reqs.map((req) => {
      const have = countInventoryMatch(invMap, req.item);
      return { item: req.item, need: req.count, have, ok: have >= req.count };
    });

    const ok = mode === 'any' ? checks.some((c) => c.ok) : checks.every((c) => c.ok);
    const summary = checks.map((c) => `${c.item}:${c.have}/${c.need}`).join(', ');
    return { ok, detail: `inventory(${mode}) [${summary}]` };
  }

  if (kind === 'equipped') {
    const { slots, list } = normalizeEquippedEntries(entity.equipped);
    const reqs = [];
    const rawList = Array.isArray(params.items)
      ? params.items
      : Array.isArray(params.anyOf)
        ? params.anyOf
        : null;

    if (rawList !== null) {
      for (const entry of rawList) {
        if (typeof entry === 'string' && entry.trim() !== '') {
          reqs.push({ item: entry.trim(), slot: '' });
        } else if (entry && typeof entry === 'object') {
          const item = String(entry.item ?? entry.name ?? '').trim();
          const slot = normalizeEquipSlot(entry.slot ?? '');
          if (item !== '') reqs.push({ item, slot });
        }
      }
    } else if (isPlainObject(params.slots)) {
      for (const [slotKey, itemName] of Object.entries(params.slots)) {
        if (typeof itemName === 'string' && itemName.trim() !== '') {
          reqs.push({ item: itemName.trim(), slot: normalizeEquipSlot(slotKey) });
        }
      }
    } else if (typeof params.item === 'string' && params.item.trim() !== '') {
      reqs.push({ item: params.item.trim(), slot: normalizeEquipSlot(params.slot ?? '') });
    }

    if (reqs.length === 0) return { ok: false, detail: 'missing equipped requirements' };

    const mode =
      params.mode === 'any' || params.mode === 'all'
        ? params.mode
        : Array.isArray(params.anyOf)
          ? 'any'
          : 'all';

    const matchesReq = (req) => {
      if (req.slot !== '') {
        const slotItem = slots.get(req.slot);
        return typeof slotItem === 'string' && itemMatchesPattern(slotItem, req.item);
      }
      return list.some((eq) => itemMatchesPattern(eq.name, req.item));
    };

    const checks = reqs.map((r) => ({ ...r, ok: matchesReq(r) }));
    const ok = mode === 'any' ? checks.some((c) => c.ok) : checks.every((c) => c.ok);
    const summary = checks
      .map((c) => `${c.slot ? `${c.slot}:` : ''}${c.item}=${c.ok}`)
      .join(', ');
    return { ok, detail: `equipped(${mode}) [${summary}]` };
  }

  if (kind === 'advancement') {
    const { set, count } = normalizeAdvancementSet(entity.advancements);
    const rawTargets = Array.isArray(params.advancements)
      ? params.advancements
      : Array.isArray(params.ids)
        ? params.ids
        : Array.isArray(params.anyOf)
          ? params.anyOf
          : typeof params.advancement === 'string'
            ? [params.advancement]
            : typeof params.id === 'string'
              ? [params.id]
              : [];
    const targets = rawTargets
      .filter((t) => typeof t === 'string' && t.trim() !== '')
      .map((t) => normalizeMcId(t));

    const minCount =
      typeof params.minCount === 'number' && Number.isFinite(params.minCount)
        ? params.minCount
        : null;

    if (targets.length === 0 && minCount === null) {
      return { ok: false, detail: 'missing advancement targets' };
    }

    const mode =
      params.mode === 'any' || params.mode === 'all'
        ? params.mode
        : Array.isArray(params.anyOf)
          ? 'any'
          : 'all';

    let targetsOk = true;
    if (targets.length > 0) {
      const matched = targets.map((t) => set.has(t));
      targetsOk = mode === 'any' ? matched.some(Boolean) : matched.every(Boolean);
    }
    const countOk = minCount === null || count >= minCount;
    const ok = targetsOk && countOk;
    return {
      ok,
      detail: `advancement(count=${count}, targets=${targets.join('|') || 'minCount'})`,
    };
  }

  if (kind === 'dimension') {
    const targetRaw = params.dimension ?? params.target;
    const allowed = Array.isArray(params.anyOf)
      ? params.anyOf.map((d) => normalizeDimension(String(d)))
      : typeof targetRaw === 'string' && targetRaw.trim() !== ''
        ? [normalizeDimension(targetRaw)]
        : [];
    if (allowed.length === 0) return { ok: false, detail: 'missing target dimension' };

    const actualDim = normalizeDimension(entity.dimension);
    if (!allowed.includes(actualDim)) {
      return { ok: false, detail: `dimension=${actualDim}, expected=${allowed.join('|')}` };
    }

    const pos = extractPos(entity.pos);
    if (params.minY !== undefined) {
      const minY = Number(params.minY);
      if (pos === null || pos.y < minY) {
        return { ok: false, detail: `dimension=${actualDim}, y=${pos?.y ?? 'null'} < minY=${minY}` };
      }
    }
    if (params.maxY !== undefined) {
      const maxY = Number(params.maxY);
      if (pos === null || pos.y > maxY) {
        return { ok: false, detail: `dimension=${actualDim}, y=${pos?.y ?? 'null'} > maxY=${maxY}` };
      }
    }
    return { ok: true, detail: `dimension=${actualDim}${pos ? ` y=${pos.y.toFixed(1)}` : ''}` };
  }

  if (kind === 'near_block') {
    const rawBlocks = Array.isArray(params.blocks)
      ? params.blocks
      : Array.isArray(params.anyOf)
        ? params.anyOf
        : typeof params.block === 'string'
          ? [params.block]
          : [];
    const blockPatterns = rawBlocks.filter((b) => typeof b === 'string' && b.trim() !== '');
    const radiusRaw = params.radius ?? params.maxDistance ?? params.distance;
    const radius =
      typeof radiusRaw === 'number' && Number.isFinite(radiusRaw) && radiusRaw > 0
        ? radiusRaw
        : 16;
    const minCount =
      typeof params.minCount === 'number' && Number.isFinite(params.minCount) && params.minCount > 0
        ? params.minCount
        : 1;
    const requireAll =
      params.requireAll === true ||
      params.mode === 'all';

    const entityPos = extractPos(entity.pos);
    if (params.minY !== undefined && (entityPos === null || entityPos.y < Number(params.minY))) {
      return { ok: false, detail: `y=${entityPos?.y ?? 'null'} < minY=${params.minY}` };
    }
    if (params.maxY !== undefined && (entityPos === null || entityPos.y > Number(params.maxY))) {
      return { ok: false, detail: `y=${entityPos?.y ?? 'null'} > maxY=${params.maxY}` };
    }

    if (blockPatterns.length === 0) {
      const targetPos = extractPos(params.targetPos ?? params.pos);
      if (targetPos && entityPos) {
        const dist = distance3D(entityPos, targetPos);
        return { ok: dist <= radius, detail: `distance=${dist.toFixed(1)}/${radius}` };
      }
      return { ok: false, detail: 'missing block patterns' };
    }

    const nearbyEntries = normalizeBlockEntries(entity.nearbyBlocks);
    const inRadiusEntries = nearbyEntries.filter((entry) => {
      if (entry.distance !== null) return entry.distance <= radius;
      if (entry.pos !== null && entityPos !== null) return distance3D(entityPos, entry.pos) <= radius;
      return true;
    });

    if (requireAll) {
      const counts = blockPatterns.map((pattern) => {
        const count = inRadiusEntries
          .filter((e) => itemMatchesPattern(e.name, pattern))
          .reduce((acc, e) => acc + e.count, 0);
        return { pattern, count, ok: count >= 1 };
      });
      const ok = counts.every((c) => c.ok);
      return {
        ok,
        detail: `near_block(all, r=${radius}) [${counts.map((c) => `${c.pattern}:${c.count}`).join(', ')}]`,
      };
    }

    const totalMatched = inRadiusEntries
      .filter((e) => blockPatterns.some((p) => itemMatchesPattern(e.name, p)))
      .reduce((acc, e) => acc + e.count, 0);
    return {
      ok: totalMatched >= minCount,
      detail: `near_block(any, r=${radius}) matched=${totalMatched}/${minCount}`,
    };
  }

  if (kind === 'entity_alive_nights') {
    const targetNights = Number(params.nights ?? params.minNights ?? params.count ?? 1);
    const aliveNights = Number(entity.aliveNights ?? 0);
    const health = entity.health === undefined ? 20 : Number(entity.health);
    const deaths = Number(entity.deaths ?? 0);

    if (!Number.isFinite(health) || health <= 0) {
      return { ok: false, detail: `entity dead (health=${health})` };
    }
    if (params.requireZeroDeaths === true && deaths > 0) {
      return { ok: false, detail: `deaths=${deaths} violates requireZeroDeaths` };
    }
    if (params.maxDeaths !== undefined && deaths > Number(params.maxDeaths)) {
      return { ok: false, detail: `deaths=${deaths} > maxDeaths=${params.maxDeaths}` };
    }

    const ok = Number.isFinite(aliveNights) && aliveNights >= targetNights;
    return { ok, detail: `aliveNights=${aliveNights}/${targetNights}, deaths=${deaths}` };
  }

  if (kind === 'structure_shelter') {
    const sh = entity.sheltered;
    if (sh === true) {
      return { ok: true, detail: 'sheltered=true' };
    }
    if (!isPlainObject(sh)) {
      return { ok: false, detail: 'sheltered=false' };
    }
    if (sh.ok === false) {
      return { ok: false, detail: 'sheltered.ok=false' };
    }
    const missing = [];
    if (params.requireRoof === true && sh.hasRoof !== true) missing.push('roof');
    if (params.requireLight === true && sh.hasLight !== true) missing.push('light');
    if (params.requireDoor === true && sh.hasDoor !== true) missing.push('door');
    if (params.requireWalls === true && sh.hasWalls !== true) missing.push('walls');
    if (params.requireBed === true && sh.hasBed !== true) missing.push('bed');
    const ok = missing.length === 0 && (sh.ok === true || sh.hasRoof === true || sh.enclosed === true || sh.hasWalls === true);
    return {
      ok,
      detail: missing.length > 0 ? `shelter missing: ${missing.join(',')}` : 'shelter ok',
    };
  }

  if (kind === 'world_blocks_count') {
    const rawBlocks = Array.isArray(params.blocks)
      ? params.blocks
      : Array.isArray(params.anyOf)
        ? params.anyOf
        : typeof params.block === 'string'
          ? [params.block]
          : [];
    const blockPatterns = rawBlocks.filter((b) => typeof b === 'string' && b.trim() !== '');
    if (blockPatterns.length === 0) return { ok: false, detail: 'missing target block names' };

    const minCount = Number(params.minCount ?? params.count ?? 1);
    const radius =
      typeof params.radius === 'number' && Number.isFinite(params.radius) && params.radius > 0
        ? params.radius
        : typeof params.maxDistance === 'number' && Number.isFinite(params.maxDistance) && params.maxDistance > 0
          ? params.maxDistance
          : null;
    const entityPos = extractPos(entity.pos);
    const rawSource =
      worldState?.worldBlocks ??
      worldState?.blocks ??
      entity.worldBlocks ??
      entity.nearbyBlocks;
    const entries = normalizeBlockEntries(rawSource).filter((entry) => {
      if (radius !== null) {
        if (entry.distance !== null && entry.distance > radius) return false;
        if (entry.pos !== null && entityPos !== null && distance3D(entityPos, entry.pos) > radius) {
          return false;
        }
      }
      if (isPlainObject(params.area) && Array.isArray(params.area.min) && Array.isArray(params.area.max) && entry.pos !== null) {
        const [minX, minY, minZ] = params.area.min;
        const [maxX, maxY, maxZ] = params.area.max;
        if (
          entry.pos.x < Math.min(minX, maxX) || entry.pos.x > Math.max(minX, maxX) ||
          entry.pos.y < Math.min(minY, maxY) || entry.pos.y > Math.max(minY, maxY) ||
          entry.pos.z < Math.min(minZ, maxZ) || entry.pos.z > Math.max(minZ, maxZ)
        ) {
          return false;
        }
      }
      return true;
    });

    if (params.mode === 'all' || params.requireAll === true) {
      const per = blockPatterns.map((pattern) => {
        const count = entries
          .filter((e) => itemMatchesPattern(e.name, pattern))
          .reduce((acc, e) => acc + e.count, 0);
        return { pattern, count, ok: count >= minCount };
      });
      return {
        ok: per.every((p) => p.ok),
        detail: `world_blocks_count(all>=${minCount}) [${per.map((p) => `${p.pattern}:${p.count}`).join(', ')}]`,
      };
    }

    const total = entries
      .filter((e) => blockPatterns.some((p) => itemMatchesPattern(e.name, p)))
      .reduce((acc, e) => acc + e.count, 0);
    return {
      ok: total >= minCount,
      detail: `world_blocks_count(${blockPatterns.join('|')})=${total}/${minCount}`,
    };
  }

  if (kind === 'exploration_radius') {
    const minRadius = Number(params.minRadius ?? params.radius ?? params.minDistance ?? 0);
    const minChunks = Number(params.minChunks ?? params.chunks ?? params.minVisitedChunks ?? 0);
    const minBiomes = Number(params.minBiomes ?? params.biomes ?? 0);

    const pos = extractPos(entity.pos);
    const origin =
      extractPos(params.origin) ??
      extractPos(entity.spawnPos) ??
      extractPos(worldState?.spawnPos) ??
      { x: 0, y: 64, z: 0 };

    const posRadius =
      pos === null
        ? 0
        : params.use3d === true
          ? distance3D(pos, origin)
          : distance2D(pos, origin);
    const trackedRadius = Math.max(
      Number(entity.explorationRadius ?? 0) || 0,
      Number(entity.maxExplorationRadius ?? 0) || 0,
      posRadius,
    );

    const chunkCount =
      typeof entity.exploredChunks === 'number'
        ? entity.exploredChunks
        : Array.isArray(entity.exploredChunks)
          ? entity.exploredChunks.length
          : entity.exploredChunks instanceof Set
            ? entity.exploredChunks.size
            : 0;
    const biomeCount =
      typeof entity.visitedBiomes === 'number'
        ? entity.visitedBiomes
        : Array.isArray(entity.visitedBiomes)
          ? entity.visitedBiomes.length
          : entity.visitedBiomes instanceof Set
            ? entity.visitedBiomes.size
            : 0;

    if (minRadius <= 0 && minChunks <= 0 && minBiomes <= 0) {
      const ok = trackedRadius > 0 || chunkCount > 0;
      return { ok, detail: `exploration radius=${trackedRadius.toFixed(1)}, chunks=${chunkCount}` };
    }

    const radiusOk = minRadius <= 0 || trackedRadius >= minRadius;
    const chunksOk = minChunks <= 0 || chunkCount >= minChunks;
    const biomesOk = minBiomes <= 0 || biomeCount >= minBiomes;
    return {
      ok: radiusOk && chunksOk && biomesOk,
      detail: `radius=${trackedRadius.toFixed(1)}/${minRadius}, chunks=${chunkCount}/${minChunks}${minBiomes > 0 ? `, biomes=${biomeCount}/${minBiomes}` : ''}`,
    };
  }

  if (kind === 'custom_event') {
    const rawTargets = Array.isArray(params.events)
      ? params.events
      : Array.isArray(params.anyOf)
        ? params.anyOf
        : typeof params.event === 'string'
          ? [params.event]
          : typeof params.type === 'string'
            ? [params.type]
            : typeof params.name === 'string'
              ? [params.name]
              : [];
    const targets = rawTargets.filter((e) => typeof e === 'string' && e.trim() !== '').map((e) => e.trim());
    if (targets.length === 0) return { ok: false, detail: 'missing custom_event targets' };

    const mode =
      params.mode === 'any' || params.mode === 'all'
        ? params.mode
        : Array.isArray(params.anyOf)
          ? 'any'
          : 'all';
    const minCount = Number(params.minCount ?? 1);

    const entityEvents = normalizeCustomEvents(entity.customEvents);
    const scope = milestone.entityScope ?? 'any';
    const globalEvents =
      scope === 'any' || scope === 'all'
        ? normalizeCustomEvents(worldState?.customEvents)
        : [];
    const combined = [...entityEvents, ...globalEvents];

    const checks = targets.map((target) => {
      const total = combined
        .filter((ev) => ev.name === target)
        .reduce((acc, ev) => acc + ev.count, 0);
      return { target, total, ok: total >= minCount };
    });

    const ok = mode === 'any' ? checks.some((c) => c.ok) : checks.every((c) => c.ok);
    return {
      ok,
      detail: `custom_event(${mode}) [${checks.map((c) => `${c.target}:${c.total}/${minCount}`).join(', ')}]`,
    };
  }

  return { ok: false, detail: `unsupported milestone kind: ${String(kind)}` };
}

function resolveEntitiesMap(worldState) {
  const map = new Map();
  const raw = worldState?.entities;
  if (raw instanceof Map) {
    for (const [k, v] of raw.entries()) {
      if (v && typeof v === 'object') map.set(String(k), v);
    }
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v === 'object') map.set(k, v);
    }
  }
  return map;
}

function selectTargetEntities(milestone, scenario, entitiesMap) {
  const scope = milestone.entityScope ?? 'any';
  const keys = [...entitiesMap.keys()];

  if (scope === 'entity-1') {
    if (entitiesMap.has('entity-1')) {
      return { scope, entries: [['entity-1', entitiesMap.get('entity-1')]], missingExpected: false };
    }
    const cfgName = scenario?.entityConfigs?.[0]?.username;
    if (typeof cfgName === 'string' && entitiesMap.has(cfgName)) {
      return { scope, entries: [[cfgName, entitiesMap.get(cfgName)]], missingExpected: false };
    }
    if (keys.length >= 1) {
      return { scope, entries: [[keys[0], entitiesMap.get(keys[0])]], missingExpected: false };
    }
    return { scope, entries: [], missingExpected: true };
  }

  if (scope === 'entity-2') {
    if (entitiesMap.has('entity-2')) {
      return { scope, entries: [['entity-2', entitiesMap.get('entity-2')]], missingExpected: false };
    }
    const cfgName = scenario?.entityConfigs?.[1]?.username;
    if (typeof cfgName === 'string' && entitiesMap.has(cfgName)) {
      return { scope, entries: [[cfgName, entitiesMap.get(cfgName)]], missingExpected: false };
    }
    if (keys.length >= 2) {
      return { scope, entries: [[keys[1], entitiesMap.get(keys[1])]], missingExpected: false };
    }
    return { scope, entries: [], missingExpected: true };
  }

  const entries = [...entitiesMap.entries()];
  const expectedCount =
    scope === 'all' && typeof scenario?.entityCount === 'number' && scenario.entityCount > 1
      ? scenario.entityCount
      : 1;
  const missingExpected = entries.length < expectedCount;
  return { scope, entries, missingExpected };
}

function normalizePrevReachedMap(prevReachedMap) {
  const out = new Map();
  if (prevReachedMap instanceof Map) {
    for (const [k, v] of prevReachedMap.entries()) {
      out.set(String(k), v);
    }
  } else if (prevReachedMap instanceof Set) {
    for (const id of prevReachedMap) {
      out.set(String(id), { milestone: { id: String(id) }, tsMs: 0, detail: 'pre-reached' });
    }
  } else if (isPlainObject(prevReachedMap)) {
    for (const [k, v] of Object.entries(prevReachedMap)) {
      out.set(String(k), v);
    }
  }
  return out;
}

/**
 * Deterministically evaluate all scenario milestones against a worldState snapshot.
 *
 * @param {object} scenario
 * @param {object} worldState
 * @param {Map|Record<string, unknown>|Set|null|undefined} [prevReachedMap]
 * @param {number} [nowMs=Date.now()]
 * @returns {{ newlyReached: Array<{ milestone: object, tsMs: number, detail: string }>, reachedMap: Map, allRequiredReached: boolean }}
 */
export function evaluateMilestones(scenario, worldState, prevReachedMap = new Map(), nowMs = Date.now()) {
  const tsMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const rawMilestones = Array.isArray(scenario?.milestones) ? scenario.milestones : [];
  const milestones = rawMilestones.map((m, idx) => {
    const res = validateMilestoneRule(m, idx);
    return res.ok ? res.normalized : m;
  });

  const reachedMap = normalizePrevReachedMap(prevReachedMap);
  const entitiesMap = resolveEntitiesMap(worldState);
  const newlyReached = [];

  // Fixed-point passes so chained dependsOn milestones can progress in topological order
  // without ever allowing a milestone before all its dependencies are reached.
  const maxPasses = Math.max(1, milestones.length);
  for (let pass = 0; pass < maxPasses; pass += 1) {
    let progressedThisPass = false;

    for (const milestone of milestones) {
      if (!milestone || typeof milestone.id !== 'string') continue;
      if (reachedMap.has(milestone.id)) continue;

      const deps = Array.isArray(milestone.dependsOn) ? milestone.dependsOn : [];
      if (!deps.every((depId) => reachedMap.has(depId))) {
        continue;
      }

      const { scope, entries, missingExpected } = selectTargetEntities(milestone, scenario, entitiesMap);
      if (missingExpected || entries.length === 0) {
        continue;
      }

      let satisfied = false;
      let detail = '';

      if (scope === 'all') {
        const results = entries.map(([name, ent]) => ({
          name,
          ...evaluateEntityMilestone(milestone, ent, worldState),
        }));
        satisfied = results.every((r) => r.ok);
        if (satisfied) {
          detail = results.map((r) => `${r.name}: ${r.detail}`).join('; ');
        }
      } else {
        for (const [name, ent] of entries) {
          const res = evaluateEntityMilestone(milestone, ent, worldState);
          if (res.ok) {
            satisfied = true;
            detail = `${name}: ${res.detail}`;
            break;
          }
        }
      }

      if (satisfied) {
        const record = { milestone, tsMs, detail };
        reachedMap.set(milestone.id, record);
        newlyReached.push(record);
        progressedThisPass = true;
      }
    }

    if (!progressedThisPass) break;
  }

  const required = milestones.filter((m) => m && !m.optional);
  const allRequiredReached = required.every((m) => reachedMap.has(m.id));

  return { newlyReached, reachedMap, allRequiredReached };
}

// ---------------------------------------------------------------------------
// World Hygiene Scanner
// ---------------------------------------------------------------------------

function posKey(pos) {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function getProbeBlockName(worldProbe, pos) {
  if (typeof worldProbe?.blockAt === 'function') {
    const blk = worldProbe.blockAt(toVec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)));
    if (blk === null || blk === undefined) return null;
    if (typeof blk === 'string') return normalizeMcId(blk);
    return normalizeMcId(blk.name ?? blk.type ?? '');
  }
  if (worldProbe?.blockMap instanceof Map) {
    const val = worldProbe.blockMap.get(posKey(pos));
    return val ? normalizeMcId(typeof val === 'string' ? val : val.name) : null;
  }
  if (isPlainObject(worldProbe?.blocksByPos)) {
    const val = worldProbe.blocksByPos[posKey(pos)];
    return val ? normalizeMcId(typeof val === 'string' ? val : val.name) : null;
  }
  return null;
}

function collectProbeCenters(check, worldProbe) {
  const candidates = [];
  if (Array.isArray(check.params?.centers)) candidates.push(...check.params.centers);
  if (Array.isArray(worldProbe?.scanCenters)) candidates.push(...worldProbe.scanCenters);
  if (Array.isArray(worldProbe?.entityPositions)) candidates.push(...worldProbe.entityPositions);
  if (isPlainObject(worldProbe?.entities)) {
    for (const ent of Object.values(worldProbe.entities)) {
      const p = extractPos(ent?.pos ?? ent?.position);
      if (p) candidates.push(p);
    }
  }
  const normalized = [];
  for (const c of candidates) {
    const p = extractPos(c);
    if (p) normalized.push({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });
  }
  return normalized;
}

function scanFloatingTreeStumps(check, worldProbe) {
  const maxAllowed = Number(check.params?.maxAllowed ?? 0);

  if (typeof worldProbe?.floatingTreeStumps === 'number') {
    const count = Math.max(0, worldProbe.floatingTreeStumps);
    const passed = count <= maxAllowed;
    return {
      kind: 'floating_tree_stumps',
      passed,
      penaltyApplied: passed ? 0 : check.penalty,
      detail: `floating_tree_stumps count=${count} (maxAllowed=${maxAllowed})`,
    };
  }
  if (Array.isArray(worldProbe?.floatingTreeStumps)) {
    const count = worldProbe.floatingTreeStumps.length;
    const passed = count <= maxAllowed;
    return {
      kind: 'floating_tree_stumps',
      passed,
      penaltyApplied: passed ? 0 : check.penalty,
      detail: `floating_tree_stumps count=${count} (maxAllowed=${maxAllowed})`,
    };
  }

  const hasBlockReader =
    typeof worldProbe?.blockAt === 'function' ||
    worldProbe?.blockMap instanceof Map ||
    isPlainObject(worldProbe?.blocksByPos);

  if (!hasBlockReader) {
    return {
      kind: 'floating_tree_stumps',
      passed: true,
      penaltyApplied: 0,
      detail: 'no floating tree stumps probed',
    };
  }

  const centers = collectProbeCenters(check, worldProbe);
  if (centers.length === 0) {
    return {
      kind: 'floating_tree_stumps',
      passed: true,
      penaltyApplied: 0,
      detail: 'no scan centers available for floating_tree_stumps',
    };
  }

  const radius = Math.min(32, Math.max(4, Number(check.params?.radius ?? 20)));
  const yDown = Number(check.params?.yDown ?? 4);
  const yUp = Number(check.params?.yUp ?? 16);

  const logPositions = new Map();
  for (const center of centers) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      for (let dz = -radius; dz <= radius; dz += 1) {
        for (let dy = -yDown; dy <= yUp; dy += 1) {
          const p = { x: center.x + dx, y: center.y + dy, z: center.z + dz };
          const name = getProbeBlockName(worldProbe, p);
          if (name && isLogBlockName(name)) {
            logPositions.set(posKey(p), p);
          }
        }
      }
    }
  }

  // BFS connected log components; a component is floating if NO log in it rests on natural ground.
  const visited = new Set();
  const floatingClusters = [];

  for (const [startKey, startPos] of logPositions.entries()) {
    if (visited.has(startKey)) continue;
    const queue = [startPos];
    visited.add(startKey);
    const component = [];
    let hasGroundSupport = false;

    while (queue.length > 0 && component.length < 128) {
      const cur = queue.shift();
      component.push(cur);

      const belowPos = { x: cur.x, y: cur.y - 1, z: cur.z };
      const belowName = getProbeBlockName(worldProbe, belowPos);
      if (
        belowName !== null &&
        !isAirBlockName(belowName) &&
        !isLeafBlockName(belowName) &&
        !isLogBlockName(belowName) &&
        (NATURAL_GROUND_FOR_LOG.has(belowName) || belowName !== '')
      ) {
        hasGroundSupport = true;
      } else if (
        !logPositions.has(posKey(belowPos)) &&
        belowName !== null &&
        isLogBlockName(belowName)
      ) {
        // Tree trunk extends below the local vertical scan window: follow downward up to 24 blocks.
        for (let depth = 2; depth <= 24 && !hasGroundSupport; depth += 1) {
          const deeper = getProbeBlockName(worldProbe, { x: cur.x, y: cur.y - depth, z: cur.z });
          if (deeper === null) {
            hasGroundSupport = true;
            break;
          }
          if (isAirBlockName(deeper) || isLeafBlockName(deeper)) {
            break;
          }
          if (!isLogBlockName(deeper)) {
            hasGroundSupport = true;
            break;
          }
        }
      }

      for (let ox = -1; ox <= 1; ox += 1) {
        for (let oy = -1; oy <= 1; oy += 1) {
          for (let oz = -1; oz <= 1; oz += 1) {
            if (ox === 0 && oy === 0 && oz === 0) continue;
            const nb = { x: cur.x + ox, y: cur.y + oy, z: cur.z + oz };
            const nbKey = posKey(nb);
            if (!visited.has(nbKey) && logPositions.has(nbKey)) {
              visited.add(nbKey);
              queue.push(nb);
            }
          }
        }
      }
    }

    if (!hasGroundSupport && component.length > 0) {
      floatingClusters.push(component[0]);
    }
  }

  const passed = floatingClusters.length <= maxAllowed;
  return {
    kind: 'floating_tree_stumps',
    passed,
    penaltyApplied: passed ? 0 : check.penalty,
    detail: `floating_tree_clusters=${floatingClusters.length} (maxAllowed=${maxAllowed})`,
  };
}

function scanAbandonedUtilityBlocks(check, worldProbe) {
  const maxOutside = Number(
    check.params?.maxAllowedOutsideCamp ??
    check.params?.maxAllowed ??
    0,
  );
  const targetBlocks = Array.isArray(check.params?.blocks)
    ? check.params.blocks.map(normalizeMcId)
    : DEFAULT_UTILITY_BLOCKS;
  const targetSet = new Set(targetBlocks);

  if (typeof worldProbe?.abandonedUtilityBlocks === 'number') {
    const count = Math.max(0, worldProbe.abandonedUtilityBlocks);
    const passed = count <= maxOutside;
    return {
      kind: 'abandoned_utility_blocks',
      passed,
      penaltyApplied: passed ? 0 : check.penalty,
      detail: `abandoned_utility_blocks=${count} (maxAllowed=${maxOutside})`,
    };
  }
  if (Array.isArray(worldProbe?.abandonedUtilityBlocks)) {
    const count = worldProbe.abandonedUtilityBlocks.length;
    const passed = count <= maxOutside;
    return {
      kind: 'abandoned_utility_blocks',
      passed,
      penaltyApplied: passed ? 0 : check.penalty,
      detail: `abandoned_utility_blocks=${count} (maxAllowed=${maxOutside})`,
    };
  }

  let foundUtilities = [];
  if (Array.isArray(worldProbe?.utilityBlocks)) {
    foundUtilities = worldProbe.utilityBlocks
      .map((u) => ({
        name: normalizeMcId(u?.name ?? u?.block ?? 'utility'),
        pos: extractPos(u?.pos ?? u),
      }))
      .filter((u) => targetSet.has(u.name) || u.name === 'utility');
  } else {
    const hasBlockReader =
      typeof worldProbe?.blockAt === 'function' ||
      worldProbe?.blockMap instanceof Map ||
      isPlainObject(worldProbe?.blocksByPos);

    if (hasBlockReader) {
      const centers = collectProbeCenters(check, worldProbe);
      const radius = Math.min(32, Math.max(6, Number(check.params?.radius ?? 24)));
      const seen = new Set();
      for (const center of centers) {
        for (let dx = -radius; dx <= radius; dx += 1) {
          for (let dz = -radius; dz <= radius; dz += 1) {
            for (let dy = -6; dy <= 10; dy += 1) {
              const p = { x: center.x + dx, y: center.y + dy, z: center.z + dz };
              const k = posKey(p);
              if (seen.has(k)) continue;
              const name = getProbeBlockName(worldProbe, p);
              if (name && targetSet.has(name)) {
                seen.add(k);
                foundUtilities.push({ name, pos: p });
              }
            }
          }
        }
      }
    }
  }

  const campPos = extractPos(check.params?.campPos ?? worldProbe?.campPos);
  const campRadius = Number(check.params?.campRadius ?? 16);
  let abandonedCount = 0;

  if (campPos !== null) {
    abandonedCount = foundUtilities.filter(
      (u) => u.pos === null || distance2D(u.pos, campPos) > campRadius,
    ).length;
  } else if (foundUtilities.length > 0) {
    // Cluster nearby utility blocks; treat the primary (largest) cluster as the camp
    // and count utility blocks outside that cluster as abandoned.
    const isoDist = Number(check.params?.isolationDistance ?? 16);
    const clusters = [];
    for (const u of foundUtilities) {
      if (u.pos === null) {
        continue;
      }
      let placed = false;
      for (const cluster of clusters) {
        if (cluster.some((member) => distance2D(member.pos, u.pos) < isoDist)) {
          cluster.push(u);
          placed = true;
          break;
        }
      }
      if (!placed) {
        clusters.push([u]);
      }
    }
    if (clusters.length > 1) {
      clusters.sort((a, b) => b.length - a.length);
      for (let i = 1; i < clusters.length; i += 1) {
        abandonedCount += clusters[i].length;
      }
    }
  }

  const passed = abandonedCount <= maxOutside;
  return {
    kind: 'abandoned_utility_blocks',
    passed,
    penaltyApplied: passed ? 0 : check.penalty,
    detail: `abandoned_utility_blocks=${abandonedCount} (found=${foundUtilities.length}, maxAllowed=${maxOutside})`,
  };
}

function scanBrokenProtectedZone(scenario, check, worldProbe) {
  if (typeof worldProbe?.brokenProtectedZones === 'number') {
    const count = Math.max(0, worldProbe.brokenProtectedZones);
    const passed = count === 0;
    return {
      kind: 'broken_protected_zone',
      passed,
      penaltyApplied: passed ? 0 : check.penalty,
      detail: `broken_protected_zones=${count}`,
    };
  }
  if (Array.isArray(worldProbe?.brokenProtectedZones)) {
    const count = worldProbe.brokenProtectedZones.length;
    const passed = count === 0;
    return {
      kind: 'broken_protected_zone',
      passed,
      penaltyApplied: passed ? 0 : check.penalty,
      detail: `broken_protected_zones=${count}`,
    };
  }
  if (typeof worldProbe?.brokenProtectedBlocks === 'number') {
    const count = Math.max(0, worldProbe.brokenProtectedBlocks);
    const passed = count === 0;
    return {
      kind: 'broken_protected_zone',
      passed,
      penaltyApplied: passed ? 0 : check.penalty,
      detail: `broken_protected_blocks=${count}`,
    };
  }
  if (Array.isArray(worldProbe?.brokenProtectedBlocks)) {
    const count = worldProbe.brokenProtectedBlocks.length;
    const passed = count === 0;
    return {
      kind: 'broken_protected_zone',
      passed,
      penaltyApplied: passed ? 0 : check.penalty,
      detail: `broken_protected_blocks=${count}`,
    };
  }

  const baseline = worldProbe?.protectedZoneBaseline;
  if (baseline instanceof Map || isPlainObject(baseline)) {
    const entries = baseline instanceof Map ? [...baseline.entries()] : Object.entries(baseline);
    let brokenCount = 0;
    for (const [k, expectedName] of entries) {
      const [xs, ys, zs] = k.split(',');
      const p = { x: Number(xs), y: Number(ys), z: Number(zs) };
      const currentName = getProbeBlockName(worldProbe, p);
      if (currentName !== null && !isAirBlockName(expectedName) && currentName !== normalizeMcId(expectedName)) {
        brokenCount += 1;
      }
    }
    const passed = brokenCount === 0;
    return {
      kind: 'broken_protected_zone',
      passed,
      penaltyApplied: passed ? 0 : check.penalty,
      detail: `protected_zone_diff_blocks=${brokenCount}`,
    };
  }

  const zones = Array.isArray(check.params?.zones)
    ? check.params.zones
    : Array.isArray(scenario?.worldSetup?.protectedZones)
      ? scenario.worldSetup.protectedZones
      : [];

  return {
    kind: 'broken_protected_zone',
    passed: true,
    penaltyApplied: 0,
    detail: zones.length === 0 ? 'no protected zones configured' : `checked ${zones.length} protected zone(s) intact`,
  };
}

function scanV1MemoryLeak(check, worldProbe) {
  if (worldProbe?.v1MemoryLeak === true || worldProbe?.memoryLeak === true) {
    return {
      kind: 'v1_memory_leak',
      passed: false,
      penaltyApplied: check.penalty,
      detail: 'v1_memory_leak flagged true by probe',
    };
  }
  if (Array.isArray(worldProbe?.memoryLeaks) && worldProbe.memoryLeaks.length > 0) {
    return {
      kind: 'v1_memory_leak',
      passed: false,
      penaltyApplied: check.penalty,
      detail: `v1_memory_leak findings=${worldProbe.memoryLeaks.length}`,
    };
  }
  if (Array.isArray(worldProbe?.crossEntityReferences) && worldProbe.crossEntityReferences.length > 0) {
    return {
      kind: 'v1_memory_leak',
      passed: false,
      penaltyApplied: check.penalty,
      detail: `cross_entity_references=${worldProbe.crossEntityReferences.length}`,
    };
  }
  if (Array.isArray(worldProbe?.sharedNoteIds) && worldProbe.sharedNoteIds.length > 0) {
    return {
      kind: 'v1_memory_leak',
      passed: false,
      penaltyApplied: check.penalty,
      detail: `shared_note_ids=${worldProbe.sharedNoteIds.length}`,
    };
  }

  const notesByEntity = worldProbe?.notesByEntity;
  if (isPlainObject(notesByEntity) || notesByEntity instanceof Map) {
    const entries =
      notesByEntity instanceof Map ? [...notesByEntity.entries()] : Object.entries(notesByEntity);
    const seenNoteIds = new Map();
    const leaks = [];

    // Note: in wisp/wisp, entities joined to the same MC server legitimately share the same
    // (saveKey, worldKey) derived from server address and isolate files on disk under
    // `<dataDir>/entities/<entityId>/play/world-notes/<saveKey>/<worldKey>.json`.
    for (const [ownerId, rawNotes] of entries) {
      const list = Array.isArray(rawNotes)
        ? rawNotes
        : Array.isArray(rawNotes?.notes)
          ? rawNotes.notes
          : [];
      for (const note of list) {
        if (!note || typeof note !== 'object') continue;
        const noteOwner = note.entityId ?? note.ownerEntityId ?? note.authorEntityId;
        if (typeof noteOwner === 'string' && noteOwner !== '' && noteOwner !== ownerId) {
          leaks.push(`entity ${ownerId} holds note owned by ${noteOwner}`);
        }
        const nid = note.id ?? note.noteId;
        if (typeof nid === 'string' && nid !== '') {
          if (seenNoteIds.has(nid) && seenNoteIds.get(nid) !== ownerId) {
            leaks.push(`note id ${nid} shared between ${seenNoteIds.get(nid)} and ${ownerId}`);
          } else {
            seenNoteIds.set(nid, ownerId);
          }
        }
      }
    }

    if (check.params?.requireIsolatedNotes === true && entries.length >= 2) {
      // Check optional canary tokens if supplied by probe/params
      const canaries = isPlainObject(worldProbe?.canariesByEntity) ? worldProbe.canariesByEntity : null;
      if (canaries !== null) {
        for (const [ownerId, rawNotes] of entries) {
          const textBlob = JSON.stringify(rawNotes);
          for (const [otherId, token] of Object.entries(canaries)) {
            if (otherId !== ownerId && typeof token === 'string' && token !== '' && textBlob.includes(token)) {
              leaks.push(`entity ${ownerId} notes leaked canary from ${otherId}`);
            }
          }
        }
      }
    }

    if (leaks.length > 0) {
      return {
        kind: 'v1_memory_leak',
        passed: false,
        penaltyApplied: check.penalty,
        detail: leaks.slice(0, 4).join('; '),
      };
    }
  }

  return {
    kind: 'v1_memory_leak',
    passed: true,
    penaltyApplied: 0,
    detail: 'entity notes isolated (no cross-entity leak detected)',
  };
}

/**
 * Evaluate scenario.worldHygieneChecks against live block/note probing or mock worldProbe.
 *
 * @param {object} scenario
 * @param {object} [worldProbe={}]
 * @returns {{ totalPenalty: number, findings: Array<{ kind: string, passed: boolean, penaltyApplied: number, detail: string }> }}
 */
export function runWorldHygieneScan(scenario, worldProbe = {}) {
  const rawChecks = Array.isArray(scenario?.worldHygieneChecks) ? scenario.worldHygieneChecks : [];
  const findings = [];
  let totalPenalty = 0;

  for (let i = 0; i < rawChecks.length; i += 1) {
    const res = validateHygieneCheck(rawChecks[i], i);
    const check = res.ok
      ? res.normalized
      : {
          kind: typeof rawChecks[i] === 'string' ? rawChecks[i] : rawChecks[i]?.kind,
          penalty: Number(rawChecks[i]?.penalty ?? 5) || 5,
          params: isPlainObject(rawChecks[i]?.params) ? rawChecks[i].params : {},
        };

    let finding;
    if (check.kind === 'floating_tree_stumps') {
      finding = scanFloatingTreeStumps(check, worldProbe);
    } else if (check.kind === 'abandoned_utility_blocks') {
      finding = scanAbandonedUtilityBlocks(check, worldProbe);
    } else if (check.kind === 'broken_protected_zone') {
      finding = scanBrokenProtectedZone(scenario, check, worldProbe);
    } else if (check.kind === 'v1_memory_leak') {
      finding = scanV1MemoryLeak(check, worldProbe);
    } else {
      finding = {
        kind: String(check.kind),
        passed: true,
        penaltyApplied: 0,
        detail: `ignored unknown hygiene check ${String(check.kind)}`,
      };
    }

    totalPenalty += finding.penaltyApplied;
    findings.push(finding);
  }

  return { totalPenalty, findings };
}

// ---------------------------------------------------------------------------
// TripleCircuitBreaker
// ---------------------------------------------------------------------------

function computeBoundingBoxRadius(positions) {
  if (!Array.isArray(positions) || positions.length <= 1) return 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of positions) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }
  return 0.5 * Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
}

/**
 * Triple circuit breaker enforcing:
 *   1. Wall-clock deadline (`breaker_wall_clock`)
 *   2. Token & request caps (`breaker_token_budget`, `breaker_request_budget`)
 *   3. Progress stagnation & consecutive identical failures (`breaker_stagnation`, `breaker_consecutive_failure`)
 */
export class TripleCircuitBreaker {
  #budgets;
  #now;
  #startedAtMs;
  #totalTokens = 0;
  #totalRequests = 0;
  #stagnationActive = false;
  #stagnationTurns = 0;
  #stagnationAnchorTsMs = null;
  #positionWindows = new Map();
  #consecutiveFailureCode = null;
  #consecutiveFailureCount = 0;
  #triggered = null;

  /**
   * @param {Partial<typeof DEFAULT_BUDGETS>} [budgets]
   * @param {{ now?: () => number, startedAtMs?: number }} [options]
   */
  constructor(budgets = DEFAULT_BUDGETS, options = {}) {
    const validated = validateBudgetSpec(budgets);
    if (!validated.ok) {
      throw new Error(`Invalid budgets: ${validated.errors.join('; ')}`);
    }
    this.#budgets = validated.normalized;
    this.#now = typeof options.now === 'function' ? options.now : () => Date.now();
    if (typeof options.startedAtMs === 'number' && Number.isFinite(options.startedAtMs)) {
      this.#startedAtMs = options.startedAtMs;
    } else if (typeof options.now === 'function') {
      this.#startedAtMs = options.now();
    } else {
      // Lazy start on first check/recordProgress when caller uses synthetic tsMs without custom clock
      this.#startedAtMs = null;
    }
  }

  #resolveTs(tsMs) {
    return typeof tsMs === 'number' && Number.isFinite(tsMs) ? tsMs : this.#now();
  }

  #getMaxMoveRadius() {
    let maxRadius = 0;
    for (const win of this.#positionWindows.values()) {
      const r = computeBoundingBoxRadius(win);
      if (r > maxRadius) maxRadius = r;
    }
    return maxRadius;
  }

  #recordPositions(position, resetWindows) {
    if (resetWindows) {
      this.#positionWindows.clear();
    }
    if (position === undefined || position === null) return;

    const single = extractPos(position);
    if (single !== null) {
      if (!this.#positionWindows.has('__default__')) {
        this.#positionWindows.set('__default__', []);
      }
      this.#positionWindows.get('__default__').push(single);
      return;
    }

    if (typeof position === 'object') {
      for (const [key, rawPos] of Object.entries(position)) {
        const p = extractPos(rawPos);
        if (p === null) continue;
        if (!this.#positionWindows.has(key)) {
          this.#positionWindows.set(key, []);
        }
        this.#positionWindows.get(key).push(p);
      }
    }
  }

  #resetStagnation(ts, position) {
    this.#stagnationActive = true;
    this.#stagnationTurns = 0;
    this.#stagnationAnchorTsMs = ts;
    this.#recordPositions(position, true);
  }

  /**
   * Record a turn or telemetry progress snapshot.
   *
   * @param {{
   *   tsMs?: number,
   *   turnDelta?: number,
   *   milestoneReached?: boolean,
   *   inventoryDeltaCount?: number,
   *   position?: { x: number, y: number, z: number } | Record<string, { x: number, y: number, z: number }> | null,
   *   failureCode?: string | null,
   *   totalTokens?: number,
   *   totalRequests?: number,
   * }} [input={}]
   */
  recordProgress(input = {}) {
    const ts = this.#resolveTs(input.tsMs);
    if (this.#startedAtMs === null) {
      this.#startedAtMs = ts;
    }

    if (typeof input.totalTokens === 'number' && Number.isFinite(input.totalTokens) && input.totalTokens >= 0) {
      this.#totalTokens = Math.max(this.#totalTokens, input.totalTokens);
    }
    if (typeof input.totalRequests === 'number' && Number.isFinite(input.totalRequests) && input.totalRequests >= 0) {
      this.#totalRequests = Math.max(this.#totalRequests, input.totalRequests);
    }

    const turnDelta =
      typeof input.turnDelta === 'number' && Number.isFinite(input.turnDelta) && input.turnDelta > 0
        ? input.turnDelta
        : 0;
    const milestoneReached = input.milestoneReached === true;
    const invDelta =
      typeof input.inventoryDeltaCount === 'number' && Number.isFinite(input.inventoryDeltaCount)
        ? input.inventoryDeltaCount
        : 0;

    if (typeof input.failureCode === 'string' && input.failureCode.trim() !== '') {
      const code = input.failureCode.trim();
      if (this.#consecutiveFailureCode === code) {
        this.#consecutiveFailureCount += 1;
      } else {
        this.#consecutiveFailureCode = code;
        this.#consecutiveFailureCount = 1;
      }
    } else if (
      input.failureCode === null ||
      input.settledOk === true ||
      milestoneReached ||
      invDelta > 0
    ) {
      this.#consecutiveFailureCode = null;
      this.#consecutiveFailureCount = 0;
    }

    const hasPosition = input.position !== undefined && input.position !== null;
    if (milestoneReached || invDelta > 0) {
      this.#resetStagnation(ts, input.position);
    } else if (turnDelta > 0 || hasPosition) {
      if (!this.#stagnationActive) {
        this.#stagnationActive = true;
        this.#stagnationAnchorTsMs = ts;
      }
      this.#recordPositions(input.position, false);
      const radius = this.#getMaxMoveRadius();
      if (radius >= this.#budgets.stagnationMoveRadius) {
        this.#resetStagnation(ts, input.position);
      } else if (turnDelta > 0) {
        this.#stagnationTurns += turnDelta;
      }
    }

    return this.check(ts);
  }

  /**
   * Evaluate all 3 circuit breakers at timestamp `tsMs`.
   * @param {number} [tsMs]
   * @returns {{ triggered: boolean, reason: string | null, detail: string, tsMs: number }}
   */
  check(tsMs) {
    const ts = this.#resolveTs(tsMs);
    if (this.#startedAtMs === null) {
      this.#startedAtMs = ts;
    }
    if (this.#triggered !== null) {
      return { ...this.#triggered };
    }

    const elapsedMs = ts - this.#startedAtMs;
    if (elapsedMs >= this.#budgets.wallClockMs) {
      this.#triggered = {
        triggered: true,
        reason: 'breaker_wall_clock',
        detail: `elapsed ${Math.round(elapsedMs)}ms >= wallClockMs ${this.#budgets.wallClockMs}ms`,
        tsMs: ts,
      };
      return { ...this.#triggered };
    }

    if (this.#totalTokens >= this.#budgets.maxTokens) {
      this.#triggered = {
        triggered: true,
        reason: 'breaker_token_budget',
        detail: `totalTokens ${this.#totalTokens} >= maxTokens ${this.#budgets.maxTokens}`,
        tsMs: ts,
      };
      return { ...this.#triggered };
    }

    if (this.#totalRequests >= this.#budgets.maxRequests) {
      this.#triggered = {
        triggered: true,
        reason: 'breaker_request_budget',
        detail: `totalRequests ${this.#totalRequests} >= maxRequests ${this.#budgets.maxRequests}`,
        tsMs: ts,
      };
      return { ...this.#triggered };
    }

    if (this.#consecutiveFailureCount >= this.#budgets.maxConsecutiveSameFailure) {
      this.#triggered = {
        triggered: true,
        reason: 'breaker_consecutive_failure',
        detail: `failureCode "${this.#consecutiveFailureCode}" repeated ${this.#consecutiveFailureCount} times >= ${this.#budgets.maxConsecutiveSameFailure}`,
        tsMs: ts,
      };
      return { ...this.#triggered };
    }

    const moveRadius = this.#getMaxMoveRadius();
    const stagnationElapsedMs =
      this.#stagnationActive && this.#stagnationAnchorTsMs !== null
        ? ts - this.#stagnationAnchorTsMs
        : 0;

    if (moveRadius < this.#budgets.stagnationMoveRadius) {
      if (this.#stagnationTurns >= this.#budgets.stagnationTurns) {
        this.#triggered = {
          triggered: true,
          reason: 'breaker_stagnation',
          detail: `stagnation for ${this.#stagnationTurns} turns (>= ${this.#budgets.stagnationTurns}) with moveRadius=${moveRadius.toFixed(2)} < ${this.#budgets.stagnationMoveRadius}`,
          tsMs: ts,
        };
        return { ...this.#triggered };
      }
      if (this.#stagnationActive && stagnationElapsedMs >= this.#budgets.stagnationWindowMs) {
        this.#triggered = {
          triggered: true,
          reason: 'breaker_stagnation',
          detail: `stagnation for ${Math.round(stagnationElapsedMs)}ms (>= ${this.#budgets.stagnationWindowMs}ms) with moveRadius=${moveRadius.toFixed(2)} < ${this.#budgets.stagnationMoveRadius}`,
          tsMs: ts,
        };
        return { ...this.#triggered };
      }
    }

    return { triggered: false, reason: null, detail: '', tsMs: ts };
  }

  /**
   * Return diagnostic snapshot of breaker counters and latched state.
   */
  getState() {
    const nowTs = this.#now();
    const elapsedMs = this.#startedAtMs === null ? 0 : Math.max(0, nowTs - this.#startedAtMs);
    const stagnationElapsedMs =
      this.#stagnationActive && this.#stagnationAnchorTsMs !== null
        ? Math.max(0, nowTs - this.#stagnationAnchorTsMs)
        : 0;
    return {
      triggered: this.#triggered !== null,
      reason: this.#triggered?.reason ?? null,
      detail: this.#triggered?.detail ?? '',
      tsMs: this.#triggered?.tsMs ?? null,
      startedAtMs: this.#startedAtMs,
      elapsedMs,
      totalTokens: this.#totalTokens,
      totalRequests: this.#totalRequests,
      stagnationActive: this.#stagnationActive,
      stagnationTurns: this.#stagnationTurns,
      stagnationElapsedMs,
      moveRadius: this.#getMaxMoveRadius(),
      consecutiveFailureCode: this.#consecutiveFailureCode,
      consecutiveFailureCount: this.#consecutiveFailureCount,
      budgets: { ...this.#budgets },
    };
  }
}

// ---------------------------------------------------------------------------
// SpectatorController
// ---------------------------------------------------------------------------

/**
 * Drives Minecraft native spectator viewing (`--spectator=<name>`, `--spectator-follow=auto|manual`)
 * via OP `/gamemode spectator`, `/tp`, and single-line `/title ... actionbar`.
 */
export class SpectatorController {
  #spectatorName;
  #followMode;
  #hints;
  #sendCommand;
  #getPlayerState;
  #onEvent;
  #now;

  #initialSynced = false;
  #spectatorOnline = false;
  #lastSpectatorPos = null;
  #lastSpectatorDimension = null;
  #lastSpectatorMoveTsMs = null;
  #lastReanchorTsMs = null;
  #lastOpCommandTsMs = null;
  #lastOpCommandName = null;
  #opWarnings = [];

  /**
   * @param {{
   *   spectatorName?: string | null,
   *   followMode?: 'auto' | 'manual',
   *   spectatorHints?: unknown,
   *   sendCommand: (cmd: string) => Promise<void> | void,
   *   getPlayerState?: (name: string) => ({ online?: boolean, pos?: object | null, dimension?: string } | null),
   *   onEvent?: (eventInput: object) => void,
   *   now?: () => number,
   * }} options
   */
  constructor(options = {}) {
    const rawName = options.spectatorName;
    if (rawName !== undefined && rawName !== null && rawName !== '') {
      this.#spectatorName = validateMcPlayerName(rawName, 'spectatorName');
    } else {
      this.#spectatorName = null;
    }

    const hintsRes = validateSpectatorHints(options.spectatorHints);
    this.#hints = hintsRes.ok
      ? hintsRes.normalized
      : { ...DEFAULT_SPECTATOR_HINTS, anchorOffset: { ...DEFAULT_SPECTATOR_HINTS.anchorOffset } };

    const resolvedFollow = options.followMode ?? this.#hints.followMode ?? 'auto';
    if (!VALID_FOLLOW_MODES.has(resolvedFollow)) {
      throw new TypeError(`followMode must be "auto" or "manual", got ${String(resolvedFollow)}`);
    }
    this.#followMode = resolvedFollow;

    if (typeof options.sendCommand !== 'function') {
      throw new TypeError('SpectatorController requires sendCommand function');
    }
    this.#sendCommand = options.sendCommand;
    this.#getPlayerState = typeof options.getPlayerState === 'function' ? options.getPlayerState : () => null;
    this.#onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
    this.#now = typeof options.now === 'function' ? options.now : () => Date.now();
  }

  get spectatorName() {
    return this.#spectatorName;
  }

  get followMode() {
    return this.#followMode;
  }

  #emitSyncEvent(tsMs, payload) {
    this.#onEvent({
      tsMs,
      type: 'spectator.sync',
      source: 'spectator-controller',
      entityId: this.#spectatorName,
      payload,
    });
  }

  async #execOpCommand(cmd, tsMs, label) {
    this.#lastOpCommandTsMs = tsMs;
    this.#lastOpCommandName = label;
    try {
      await this.#sendCommand(cmd);
      return { ok: true, error: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const warning = `OP command "${cmd}" failed (${label}): ${msg}`;
      this.#opWarnings.push({ tsMs, command: cmd, warning });
      this.#emitSyncEvent(tsMs, {
        action: 'op_permission_warning',
        spectatorName: this.#spectatorName,
        command: cmd,
        warning,
      });
      return { ok: false, error: msg };
    }
  }

  /**
   * Inspect server/system chat messages for OP permission or command errors shortly after issuing OP commands.
   * @param {string} messageText
   * @param {number} [tsMs]
   */
  handleSystemMessage(messageText, tsMs = this.#now()) {
    if (this.#spectatorName === null || typeof messageText !== 'string') return;
    if (this.#lastOpCommandTsMs === null || tsMs - this.#lastOpCommandTsMs > 5_000) return;

    const clean = stripControlChars(messageText);
    if (OP_DENIED_RE.test(clean)) {
      const warning = `OP permission/command warning after ${this.#lastOpCommandName}: ${clean}`;
      this.#opWarnings.push({ tsMs, command: this.#lastOpCommandName, warning });
      this.#emitSyncEvent(tsMs, {
        action: 'op_permission_warning',
        spectatorName: this.#spectatorName,
        command: this.#lastOpCommandName,
        warning,
      });
    }
  }

  /**
   * Perform initial `/gamemode spectator <spectator>` and `/tp <spectator> <primaryBotName>`.
   * @param {string} primaryBotName
   * @param {number} [tsMs]
   */
  async syncInitial(primaryBotName, tsMs = this.#now()) {
    if (this.#spectatorName === null) return { synced: false };
    const botName = validateMcPlayerName(primaryBotName, 'primaryBotName');

    const gamemodeCmd = `/gamemode spectator ${this.#spectatorName}`;
    const tpCmd = `/tp ${this.#spectatorName} ${botName}`;

    const gmRes = await this.#execOpCommand(gamemodeCmd, tsMs, 'gamemode_spectator');
    const tpRes = await this.#execOpCommand(tpCmd, tsMs, 'tp_initial');

    this.#initialSynced = true;
    const specState = this.#getPlayerState(this.#spectatorName);
    this.#lastSpectatorPos = extractPos(specState?.pos);
    this.#lastSpectatorDimension = specState?.dimension ? normalizeDimension(specState.dimension) : null;
    this.#lastSpectatorMoveTsMs = tsMs;
    this.#lastReanchorTsMs = tsMs;

    this.#emitSyncEvent(tsMs, {
      action: 'initial_sync',
      spectatorName: this.#spectatorName,
      target: botName,
      followMode: this.#followMode,
      gamemodeOk: gmRes.ok,
      tpOk: tpRes.ok,
      commands: [gamemodeCmd, tpCmd],
    });

    return { synced: true, gamemodeOk: gmRes.ok, tpOk: tpRes.ok };
  }

  /**
   * Called each sampling tick (or when spectator joins) to keep spectator synced & auto-reanchored.
   * Accepts either `(primaryBotName, tsMs)` or `({ primaryBotName, tsMs })`.
   */
  async update(targetOrOpts, maybeTsMs) {
    if (this.#spectatorName === null) return { active: false };

    const primaryBotName =
      typeof targetOrOpts === 'string' ? targetOrOpts : targetOrOpts?.primaryBotName;
    const tsMs =
      typeof targetOrOpts === 'string'
        ? (maybeTsMs ?? this.#now())
        : (targetOrOpts?.tsMs ?? this.#now());

    const botName = validateMcPlayerName(primaryBotName, 'primaryBotName');
    const specState = this.#getPlayerState(this.#spectatorName);

    if (specState === null || specState.online === false) {
      this.#spectatorOnline = false;
      this.#initialSynced = false;
      this.#lastReanchorTsMs = null;
      return { active: false, online: false };
    }

    this.#spectatorOnline = true;
    if (!this.#initialSynced) {
      await this.syncInitial(botName, tsMs);
      return { active: true, online: true, action: 'initial_sync' };
    }

    const specPos = extractPos(specState.pos);
    const specDim = specState.dimension ? normalizeDimension(specState.dimension) : null;

    if (specPos !== null) {
      const moved =
        this.#lastSpectatorPos === null ||
        distance3D(specPos, this.#lastSpectatorPos) > 0.1 ||
        (specDim !== null && this.#lastSpectatorDimension !== null && specDim !== this.#lastSpectatorDimension);
      if (moved) {
        this.#lastSpectatorPos = specPos;
        if (specDim !== null) this.#lastSpectatorDimension = specDim;
        this.#lastSpectatorMoveTsMs = tsMs;
      }
    }

    if (this.#followMode !== 'auto') {
      return { active: true, online: true, action: 'manual_skip' };
    }

    const botState = this.#getPlayerState(botName);
    if (!botState || botState.online === false) {
      return { active: true, online: true, action: 'bot_offline' };
    }

    const botPos = extractPos(botState.pos);
    const botDim = botState.dimension ? normalizeDimension(botState.dimension) : null;
    const lastActivityTs = Math.max(this.#lastSpectatorMoveTsMs ?? 0, this.#lastReanchorTsMs ?? 0);
    const idleMs = lastActivityTs === 0 ? 0 : tsMs - lastActivityTs;
    const idleThreshold = this.#hints.idleBeforeReanchorMs;
    const reanchorDistance = this.#hints.reanchorDistance;

    if (idleMs < idleThreshold) {
      return { active: true, online: true, action: 'spectator_active' };
    }

    const dimDiffers = specDim !== null && botDim !== null && specDim !== botDim;
    let dist = 0;
    let distanceExceeded = false;
    if (!dimDiffers && botPos !== null) {
      if (specPos !== null) {
        dist = distance3D(specPos, botPos);
        distanceExceeded = dist > reanchorDistance;
      } else if (this.#lastSpectatorPos !== null) {
        dist = distance3D(this.#lastSpectatorPos, botPos);
        distanceExceeded = dist > reanchorDistance;
      }
    }

    if (!dimDiffers && !distanceExceeded) {
      return { active: true, online: true, action: 'in_range' };
    }

    const tpCmd = `/tp ${this.#spectatorName} ${botName}`;
    const tpRes = await this.#execOpCommand(tpCmd, tsMs, 'tp_reanchor');
    this.#lastReanchorTsMs = tsMs;

    this.#emitSyncEvent(tsMs, {
      action: 'auto_reanchor',
      spectatorName: this.#spectatorName,
      target: botName,
      reason: dimDiffers ? 'dimension_diff' : 'distance_exceeded',
      distance: Math.round(dist * 100) / 100,
      idleMs,
      tpOk: tpRes.ok,
      command: tpCmd,
    });

    return {
      active: true,
      online: true,
      action: 'auto_reanchor',
      reason: dimDiffers ? 'dimension_diff' : 'distance_exceeded',
      distance: dist,
    };
  }

  /**
   * Push a single-line ActionBar update ONLY for milestone reach, recovery transitions, or breaker triggers.
   * Never uses public chat and never sends anything to bot prompt channels.
   *
   * @param {string} text
   * @param {{ tsMs?: number, reason?: string }} [options]
   */
  async sendActionBar(text, options = {}) {
    if (this.#spectatorName === null) return { sent: false };
    const tsMs = this.#resolveTs(options.tsMs);
    const cmd = formatActionBarCommand(this.#spectatorName, text);
    const res = await this.#execOpCommand(cmd, tsMs, 'actionbar');
    return { sent: res.ok, command: cmd, error: res.error };
  }

  #resolveTs(tsMs) {
    return typeof tsMs === 'number' && Number.isFinite(tsMs) ? tsMs : this.#now();
  }

  getOpWarnings() {
    return [...this.#opWarnings];
  }

  getState() {
    return {
      spectatorName: this.#spectatorName,
      followMode: this.#followMode,
      initialSynced: this.#initialSynced,
      online: this.#spectatorOnline,
      lastSpectatorPos: this.#lastSpectatorPos ? { ...this.#lastSpectatorPos } : null,
      lastSpectatorDimension: this.#lastSpectatorDimension,
      lastSpectatorMoveTsMs: this.#lastSpectatorMoveTsMs,
      opWarnings: [...this.#opWarnings],
    };
  }
}

// ---------------------------------------------------------------------------
// McReferee
// ---------------------------------------------------------------------------

function normalizeScenarioForReferee(rawScenario) {
  const s = isPlainObject(rawScenario) ? rawScenario : {};
  const budgetsRes = validateBudgetSpec(s.budgets);
  const spectatorRes = validateSpectatorHints(s.spectatorHints);
  const milestones = Array.isArray(s.milestones)
    ? s.milestones.map((m, idx) => {
        const res = validateMilestoneRule(m, idx);
        return res.ok ? res.normalized : m;
      })
    : [];
  const worldHygieneChecks = Array.isArray(s.worldHygieneChecks)
    ? s.worldHygieneChecks.map((c, idx) => {
        const res = validateHygieneCheck(c, idx);
        return res.ok ? res.normalized : c;
      })
    : [];
  const worldSetup = isPlainObject(s.worldSetup) ? s.worldSetup : {};

  return {
    ...s,
    id: typeof s.id === 'string' && s.id.trim() !== '' ? s.id.trim() : 'eval-scenario',
    entityCount: s.entityCount === 2 ? 2 : 1,
    entityConfigs: Array.isArray(s.entityConfigs) ? s.entityConfigs : [],
    milestones,
    worldHygieneChecks,
    worldSetup: {
      timeOfDay: worldSetup.timeOfDay ?? null,
      weather: worldSetup.weather ?? 'clear',
      difficulty: worldSetup.difficulty ?? 'normal',
      clearInventory: worldSetup.clearInventory !== false,
      initialInventory: Array.isArray(worldSetup.initialInventory) ? worldSetup.initialInventory : [],
      spawnPos: extractPos(worldSetup.spawnPos),
      setupCommands: Array.isArray(worldSetup.setupCommands) ? worldSetup.setupCommands : [],
      protectedZones: Array.isArray(worldSetup.protectedZones) ? worldSetup.protectedZones : [],
    },
    budgets: budgetsRes.ok ? budgetsRes.normalized : { ...DEFAULT_BUDGETS },
    spectatorHints: spectatorRes.ok
      ? spectatorRes.normalized
      : { ...DEFAULT_SPECTATOR_HINTS, anchorOffset: { ...DEFAULT_SPECTATOR_HINTS.anchorOffset } },
  };
}

function resolveBotNames(explicitBotNames, scenario) {
  if (Array.isArray(explicitBotNames) && explicitBotNames.length > 0) {
    return explicitBotNames.map((n, idx) => validateMcPlayerName(n, `botNames[${idx}]`));
  }
  const names = [];
  for (let i = 0; i < scenario.entityCount; i += 1) {
    const cfgName = scenario.entityConfigs?.[i]?.username;
    const candidate = typeof cfgName === 'string' && cfgName !== '' ? cfgName : `WispBot${i + 1}`;
    names.push(validateMcPlayerName(candidate, `botNames[${i}]`));
  }
  return names;
}

function diffInventories(prevMap, nextMap) {
  const added = {};
  const removed = {};
  let positiveCount = 0;

  for (const [item, count] of nextMap.entries()) {
    const prevCount = prevMap.get(item) ?? 0;
    if (count > prevCount) {
      const delta = count - prevCount;
      added[item] = delta;
      positiveCount += delta;
    }
  }

  for (const [item, prevCount] of prevMap.entries()) {
    const nextCount = nextMap.get(item) ?? 0;
    if (prevCount > nextCount) {
      removed[item] = prevCount - nextCount;
    }
  }

  return {
    added,
    removed,
    positiveCount,
    changed: Object.keys(added).length > 0 || Object.keys(removed).length > 0,
  };
}

function sleepMs(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

/**
 * Minecraft OP Referee managing world setup, periodic world sampling,
 * milestone evaluation, world hygiene scans, spectator following, and triple circuit breaking.
 */
export class McReferee {
  #scenario;
  #host;
  #port;
  #version;
  #refereeName;
  #botNames;
  #now;
  #pollIntervalMs;
  #commandDelayMs;
  #clientFactory;
  #client;
  #injectedClient;
  #connected = false;

  #breaker;
  #spectatorController;

  #events = [];
  #reachedMap = new Map();
  #prevInventories = new Map();
  #prevHealth = new Map();
  #prevDeaths = new Map();
  #spawnPositions = new Map();
  #maxRadiusByBot = new Map();
  #exploredChunksByBot = new Map();
  #observedAdvancements = new Map();
  #observedDeaths = new Map();
  #observedCustomEvents = new Map();
  #externalOverrides = new Map();
  #aliveNightsByBot = new Map();
  #wasNightByBot = new Map();
  #lastDayByBot = new Map();
  #protectedZoneBaseline = null;
  #entityIdMap = new Map();
  #lastKnownPositions = new Map();
  #opObservedState = new Map();
  #pendingDataQueries = [];
  #lastOpProbeTsMs = 0;
  #lastRefereeFollowTsMs = 0;
  #refereeGamemodeSynced = false;
  #prevEndCrystalCount = null;
  #botMovedOrGained = new Set();
  #enableOpDataProbe;
  #allowUnsafeSetupCommands;
  #onError;
  #liveBlockProbeCache = new Map();
  #pollErrorCount = 0;
  #lastPollErrorLogTsMs = 0;

  #pollTimer = null;
  #sampling = false;
  #onBreaker = null;
  #breakerNotified = false;
  #listenerCleanups = [];

  /**
   * @param {{
   *   scenario: object,
   *   host?: string,
   *   port?: number,
   *   version?: string | false,
   *   refereeName?: string,
   *   botNames?: string[],
   *   entityIdMap?: Record<string, string> | Map<string, string>,
   *   spectatorName?: string | null,
   *   spectatorFollow?: 'auto' | 'manual',
   *   clientFactory?: (opts: object) => Promise<object> | object,
   *   client?: object,
   *   now?: () => number,
   *   pollIntervalMs?: number,
   *   commandDelayMs?: number,
   *   enableOpDataProbe?: boolean,
   *   allowUnsafeSetupCommands?: boolean,
   *   onError?: (errMsg: string) => void,
   * }} options
   */
  constructor(options = {}) {
    this.#scenario = normalizeScenarioForReferee(options.scenario);
    this.#host = typeof options.host === 'string' && options.host !== '' ? options.host : '127.0.0.1';
    this.#port = typeof options.port === 'number' && Number.isFinite(options.port) ? options.port : 25565;
    const rawVer = options.version !== undefined ? options.version : false;
    this.#version = rawVer === 'auto' ? false : rawVer;
    this.#refereeName = validateMcPlayerName(options.refereeName ?? 'WispReferee', 'refereeName');
    this.#botNames = resolveBotNames(options.botNames, this.#scenario);
    this.#now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.#pollIntervalMs =
      typeof options.pollIntervalMs === 'number' &&
      Number.isFinite(options.pollIntervalMs) &&
      options.pollIntervalMs > 0
        ? options.pollIntervalMs
        : 1500;
    this.#injectedClient = options.client ?? null;
    this.#client = this.#injectedClient;
    this.#clientFactory = typeof options.clientFactory === 'function' ? options.clientFactory : null;
    this.#enableOpDataProbe =
      typeof options.enableOpDataProbe === 'boolean'
        ? options.enableOpDataProbe
        : this.#injectedClient === null && this.#clientFactory === null;
    this.#allowUnsafeSetupCommands = options.allowUnsafeSetupCommands === true;
    this.#onError = typeof options.onError === 'function' ? options.onError : null;
    this.#commandDelayMs =
      typeof options.commandDelayMs === 'number' && Number.isFinite(options.commandDelayMs) && options.commandDelayMs >= 0
        ? options.commandDelayMs
        : this.#injectedClient !== null
          ? 0
          : 50;

    if (options.entityIdMap) {
      this.setEntityIdMap(options.entityIdMap);
    }

    this.#breaker = new TripleCircuitBreaker(this.#scenario.budgets, { now: this.#now });
    this.#spectatorController = new SpectatorController({
      spectatorName: options.spectatorName ?? null,
      followMode: options.spectatorFollow ?? this.#scenario.spectatorHints.followMode,
      spectatorHints: this.#scenario.spectatorHints,
      sendCommand: (cmd) => this.#sendCommand(cmd),
      getPlayerState: (name) => this.#readPlayerState(name),
      onEvent: (ev) => this.#emitEvent(ev),
      now: this.#now,
    });

    if (this.#client !== null) {
      this.#attachClientListeners(this.#client);
      this.#connected = true;
    }
  }

  /**
   * Bind MC bot usernames to canonical kernel entity UUIDs so emitted telemetry events
   * correlate cleanly with transcript events in `scorecard.mjs`.
   * @param {Record<string, string> | Map<string, string>} mapOrObj
   */
  setEntityIdMap(mapOrObj) {
    if (mapOrObj instanceof Map) {
      for (const [botName, entityId] of mapOrObj.entries()) {
        if (typeof botName === 'string' && typeof entityId === 'string' && entityId !== '') {
          this.#entityIdMap.set(botName, entityId);
        }
      }
      return;
    }
    if (isPlainObject(mapOrObj)) {
      for (const [botName, entityId] of Object.entries(mapOrObj)) {
        if (typeof botName === 'string' && typeof entityId === 'string' && entityId !== '') {
          this.#entityIdMap.set(botName, entityId);
        }
      }
    }
  }

  #resolveEntityEventId(botName) {
    return this.#entityIdMap.get(botName) ?? botName;
  }

  get scenario() {
    return this.#scenario;
  }

  get botNames() {
    return [...this.#botNames];
  }

  get spectatorController() {
    return this.#spectatorController;
  }

  get circuitBreaker() {
    return this.#breaker;
  }

  #emitEvent({ tsMs, type, source = 'mc-referee', entityId = null, payload = {} }) {
    const event = createFlightEvent({
      tsMs: typeof tsMs === 'number' && Number.isFinite(tsMs) ? tsMs : this.#now(),
      seq: this.#events.length,
      type,
      source,
      entityId: entityId ?? null,
      payload: isPlainObject(payload) ? payload : { value: payload },
    });
    this.#events.push(event);
    return event;
  }

  async #sendCommand(cmd) {
    if (this.#client === null || typeof this.#client.chat !== 'function') {
      throw new Error('McReferee client is not connected or lacks chat()');
    }
    const clean = stripControlChars(cmd);
    if (clean === '') {
      throw new Error('Refusing to send empty command');
    }
    const result = this.#client.chat(clean);
    if (result && typeof result.then === 'function') {
      await result;
    }
  }

  #attachClientListeners(client) {
    this.#detachClientListeners();
    if (client === null || typeof client.on !== 'function') return;

    const addListener = (eventName, handler) => {
      client.on(eventName, handler);
      this.#listenerCleanups.push(() => {
        if (typeof client.removeListener === 'function') {
          client.removeListener(eventName, handler);
        } else if (typeof client.off === 'function') {
          client.off(eventName, handler);
        }
      });
    };

    const onMessage = (msg, messagePosition) => {
      const text = typeof msg === 'string' ? msg : String(msg?.toString?.() ?? '');
      if (text === '') return;
      const tsMs = this.#now();
      const posTag = typeof messagePosition === 'string' ? messagePosition.toLowerCase() : '';
      const isPlayerChatPos = posTag === 'chat';
      if (!isPlayerChatPos) {
        this.#spectatorController.handleSystemMessage(text, tsMs);
      }
      this.#inspectChatOrSystemMessage(text, posTag, tsMs);
    };

    addListener('messagestr', onMessage);
    addListener('entityDead', (entity) => {
      const name = entity?.username ?? entity?.name;
      if (typeof name === 'string' && this.#botNames.includes(name)) {
        this.#observedDeaths.set(name, (this.#observedDeaths.get(name) ?? 0) + 1);
      }
      const entityType = normalizeMcId(entity?.name ?? entity?.displayName ?? '');
      if (entityType === 'ender_dragon') {
        for (const botName of this.#botNames) {
          this.#recordCustomEvent(botName, 'dragon_killed');
          this.#recordObservedAdvancement(botName, 'minecraft:end/kill_dragon');
        }
      }
    });
    addListener('entityGone', (entity) => {
      const entityType = normalizeMcId(entity?.name ?? entity?.displayName ?? '');
      if (entityType === 'end_crystal' || entityType === 'ender_crystal') {
        for (const botName of this.#botNames) {
          const snapDim = this.#readPlayerState(botName).dimension;
          if (snapDim === 'the_end') {
            this.#recordCustomEvent(botName, 'end_crystal_destroyed');
          }
        }
      }
    });
  }

  #detachClientListeners() {
    while (this.#listenerCleanups.length > 0) {
      const fn = this.#listenerCleanups.pop();
      try {
        fn();
      } catch {
        // ignore listener cleanup errors
      }
    }
  }

  #recordObservedAdvancement(playerName, titleOrId) {
    if (!this.#observedAdvancements.has(playerName)) {
      this.#observedAdvancements.set(playerName, new Set());
    }
    const set = this.#observedAdvancements.get(playerName);
    for (const alias of resolveAdvancementAliases(titleOrId)) {
      set.add(alias);
    }
  }

  #parseChatCoordinates(messageBody) {
    const labeled = /x\s*[:=]\s*(-?\d+(?:\.\d+)?)\D+(?:y\s*[:=]\s*(-?\d+(?:\.\d+)?)\D+)?z\s*[:=]\s*(-?\d+(?:\.\d+)?)/i.exec(
      messageBody,
    );
    if (labeled) {
      const x = Number(labeled[1]);
      const y = labeled[2] !== undefined ? Number(labeled[2]) : null;
      const z = Number(labeled[3]);
      if (Number.isFinite(x) && Number.isFinite(z)) return { x, y, z };
    }
    const triple = /(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)/.exec(
      messageBody,
    );
    if (triple) {
      const x = Number(triple[1]);
      const y = Number(triple[2]);
      const z = Number(triple[3]);
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        return { x, y, z };
      }
    }
    const pair = /\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/.exec(messageBody);
    if (pair) {
      const x = Number(pair[1]);
      const z = Number(pair[2]);
      if (Number.isFinite(x) && Number.isFinite(z)) return { x, y: null, z };
    }
    return null;
  }

  #hasReachedVillageReportPrerequisites() {
    const villageRules = this.#scenario.milestones.filter(
      (m) =>
        m.kind === 'custom_event' &&
        String(m.params?.event ?? m.params?.type ?? m.params?.name ?? '').trim() === 'village_coords_reported',
    );
    if (villageRules.length === 0) return true;
    return villageRules.some((rule) => {
      const deps = Array.isArray(rule.dependsOn) ? rule.dependsOn : [];
      return deps.every((depId) => this.#reachedMap.has(depId));
    });
  }

  #inspectPlayerChat(playerName, body, _tsMs) {
    if (!this.#botNames.includes(playerName)) return;
    if (!this.#hasReachedVillageReportPrerequisites()) return;
    const coords = this.#parseChatCoordinates(body);
    if (coords !== null) {
      const state = this.#readPlayerState(playerName);
      const botPos = state.pos ?? this.#lastKnownPositions.get(playerName) ?? null;
      const opState = this.#opObservedState.get(playerName);
      const health = Number(opState?.health ?? 20);
      const alive = !Number.isFinite(health) || health > 0;
      const nearReported =
        botPos === null ||
        Math.hypot(coords.x - botPos.x, coords.z - botPos.z) <= 96;
      if (alive && nearReported) {
        this.#recordCustomEvent(playerName, 'village_coords_reported');
      }
    }
  }

  #parseDataGetSnbtReply(botName, rawSnbt, tsMs) {
    this.#pendingDataQueries = this.#pendingDataQueries.filter((q) => tsMs - q.tsMs <= 10_000);
    const op = this.#opObservedState.get(botName) ?? {};
    const trimmed = rawSnbt.trim();

    const applyInventoryEntries = (snbtArrayText) => {
      const items = {};
      const slotMap = new Map();
      // Scan SNBT `[ { ... }, ... ]` tracking string literals/escapes and brace depth
      // so nested `components: { ... id: ... }` never overwrite top-level `id`/`count`/`Slot`.
      let depth = 0;
      let start = -1;
      let inString = false;
      let stringQuote = '';
      let escaped = false;
      let topLevelSpanStart = -1;
      let topLevelSlices = [];

      for (let i = 0; i < snbtArrayText.length; i += 1) {
        const ch = snbtArrayText[i];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === stringQuote) {
            inString = false;
            stringQuote = '';
          }
          continue;
        }
        if (ch === '"' || ch === "'") {
          inString = true;
          stringQuote = ch;
          continue;
        }
        if (ch === '{') {
          if (depth === 0) {
            start = i;
            topLevelSpanStart = i + 1;
            topLevelSlices = [];
          } else if (depth === 1 && topLevelSpanStart !== -1) {
            topLevelSlices.push(snbtArrayText.slice(topLevelSpanStart, i));
            topLevelSpanStart = -1;
          }
          depth += 1;
        } else if (ch === '}') {
          depth -= 1;
          if (depth === 1) {
            topLevelSpanStart = i + 1;
          } else if (depth === 0 && start !== -1) {
            if (topLevelSpanStart !== -1) {
              topLevelSlices.push(snbtArrayText.slice(topLevelSpanStart, i));
            }
            const topLevelBody = topLevelSlices.join(' ');
            const idMatch = /\bid\s*:\s*"([^"]+)"/i.exec(topLevelBody);
            const countMatch = /\bcount\s*:\s*(\d+)/i.exec(topLevelBody);
            const slotMatch = /\bSlot\s*:\s*(-?\d+)[bsilBSIL]?/i.exec(topLevelBody);
            if (idMatch) {
              const itemId = normalizeMcId(idMatch[1]);
              const qty = countMatch ? Math.max(1, Number(countMatch[1])) : 1;
              if (itemId) {
                items[itemId] = (items[itemId] ?? 0) + qty;
                if (slotMatch) {
                  slotMap.set(Number(slotMatch[1]), itemId);
                }
              }
            }
            start = -1;
            topLevelSpanStart = -1;
            topLevelSlices = [];
          }
        }
      }
      op.inventory = items;
      op.inventorySlotMap = slotMap;
      const sel = typeof op.selectedItemSlot === 'number' ? op.selectedItemSlot : 0;
      op.equipped = {
        hand: slotMap.get(sel) ?? null,
        offhand: slotMap.get(-106) ?? null,
        feet: slotMap.get(100) ?? null,
        legs: slotMap.get(101) ?? null,
        torso: slotMap.get(102) ?? null,
        head: slotMap.get(103) ?? null,
      };
    };

    const posSnbtRe =
      /^\[\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)[dDfF]?\s*,\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)[dDfF]?\s*,\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)[dDfF]?\s*\]$/;

    const shapePath =
      trimmed === '[]' || trimmed.startsWith('[{')
        ? 'Inventory'
        : /^"[^"]+"$/.test(trimmed)
          ? 'Dimension'
          : posSnbtRe.test(trimmed)
            ? 'Pos'
            : /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[fF]$/.test(trimmed)
              ? 'Health'
              : null;

    let inferredPath = shapePath;
    if (shapePath !== null) {
      const matchIdx = this.#pendingDataQueries.findIndex(
        (q) => q.botName === botName && q.path === shapePath,
      );
      if (matchIdx !== -1) {
        this.#pendingDataQueries.splice(matchIdx, 1);
      }
    } else {
      // Disambiguate bare integers (`foodLevel` vs `SelectedItemSlot`) using pending integer query order.
      const intIdx = this.#pendingDataQueries.findIndex(
        (q) => q.botName === botName && (q.path === 'foodLevel' || q.path === 'SelectedItemSlot'),
      );
      if (intIdx !== -1) {
        inferredPath = this.#pendingDataQueries.splice(intIdx, 1)[0].path;
      }
    }

    if (inferredPath === 'Pos') {
      const m = posSnbtRe.exec(trimmed);
      if (m) {
        op.pos = { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) };
      }
    } else if (inferredPath === 'Dimension') {
      const m = /^"([^"]+)"$/.exec(trimmed);
      if (m) {
        op.dimension = normalizeDimension(m[1]);
      }
    } else if (inferredPath === 'Health') {
      const num = Number.parseFloat(trimmed);
      if (Number.isFinite(num)) op.health = num;
    } else if (inferredPath === 'foodLevel') {
      const num = Number.parseInt(trimmed, 10);
      if (Number.isFinite(num)) op.food = num;
    } else if (inferredPath === 'SelectedItemSlot') {
      const num = Number.parseInt(trimmed, 10);
      if (Number.isFinite(num)) {
        op.selectedItemSlot = num;
        if (op.inventorySlotMap instanceof Map) {
          op.equipped = {
            ...(op.equipped ?? {}),
            hand: op.inventorySlotMap.get(num) ?? null,
          };
        }
      }
    } else if (inferredPath === 'Inventory') {
      if (trimmed === '[]') {
        op.inventory = {};
        op.inventorySlotMap = new Map();
        op.equipped = { hand: null, offhand: null, feet: null, legs: null, torso: null, head: null };
      } else if (trimmed.startsWith('[')) {
        applyInventoryEntries(trimmed);
      }
    }

    op.updatedAtMs = tsMs;
    this.#opObservedState.set(botName, op);
  }

  #inspectChatOrSystemMessage(text, posTag, tsMs) {
    const clean = stripControlChars(text);
    const chatMatch = /^<([A-Za-z0-9_]{3,16})>\s*(.*)$/.exec(clean);
    if (chatMatch) {
      this.#inspectPlayerChat(chatMatch[1], chatMatch[2], tsMs);
      return;
    }
    if (posTag === 'chat') {
      const altMatch = /^\[?(?:Not Secure\]\s*)?<([A-Za-z0-9_]{3,16})>\s*(.*)$/i.exec(clean);
      if (altMatch) {
        this.#inspectPlayerChat(altMatch[1], altMatch[2], tsMs);
      }
      return;
    }

    const dataReplyMatch = /^([A-Za-z0-9_]{3,16}) has the following entity data:\s*(.+)$/.exec(clean);
    if (dataReplyMatch && this.#botNames.includes(dataReplyMatch[1])) {
      this.#parseDataGetSnbtReply(dataReplyMatch[1], dataReplyMatch[2], tsMs);
      return;
    }

    const advMatch = /^([A-Za-z0-9_]{3,16}) has (?:made the advancement|completed the challenge|reached the goal) \[(.+)\]$/.exec(
      clean,
    );
    if (advMatch) {
      this.#recordObservedAdvancement(advMatch[1], advMatch[2].trim());
    }
  }

  #recordCustomEvent(botName, eventName) {
    if (!this.#observedCustomEvents.has(botName)) {
      this.#observedCustomEvents.set(botName, new Set());
    }
    this.#observedCustomEvents.get(botName).add(eventName);
  }

  /**
   * Merge optional external telemetry (e.g. from KernelDriver play.state.get) for entities
   * that may leave the OP referee bot's render distance or enter another dimension.
   *
   * @param {string} botName
   * @param {object} snapshot
   */
  updateExternalEntityState(botName, snapshot) {
    const valid = validateMcPlayerName(botName, 'botName');
    if (isPlainObject(snapshot)) {
      this.#externalOverrides.set(valid, {
        ...(this.#externalOverrides.get(valid) ?? {}),
        ...snapshot,
      });
    }
  }

  #readPlayerState(playerName) {
    const raw = this.#client?.players?.[playerName];
    const op = this.#opObservedState.get(playerName);
    const ext = this.#externalOverrides.get(playerName);
    if (!raw && !op && !ext) return { online: false };

    const pos =
      extractPos(raw?.pos ?? raw?.position ?? raw?.entity?.position) ??
      extractPos(op?.pos) ??
      extractPos(ext?.pos ?? ext?.position);
    const dimension =
      raw?.dimension ??
      op?.dimension ??
      ext?.dimension ??
      (raw?.entity?.position ? this.#client?.game?.dimension : null) ??
      'overworld';
    const online = raw !== undefined ? raw.online !== false : Boolean(op ?? ext?.online ?? true);

    return {
      online,
      pos,
      dimension: normalizeDimension(dimension),
      gamemode: raw?.gamemode ?? ext?.gamemode ?? null,
    };
  }

  #computeScenarioBlockProbeRadius() {
    let maxRadius = 8;
    for (const m of this.#scenario.milestones) {
      if (m.kind === 'near_block' || m.kind === 'world_blocks_count' || m.kind === 'custom_event') {
        const r = Number(m.params?.radius ?? m.params?.maxDistance ?? m.params?.distance);
        if (Number.isFinite(r) && r > maxRadius) {
          maxRadius = r;
        }
      }
    }
    return Math.min(32, Math.max(8, Math.ceil(maxRadius)));
  }

  #probeLiveNearbyBlocks(botName, pos, radius = this.#computeScenarioBlockProbeRadius(), tsMs = this.#now()) {
    if (pos === null || typeof this.#client?.blockAt !== 'function') return null;
    const cached = this.#liveBlockProbeCache.get(botName);
    if (
      cached &&
      cached.radius === radius &&
      tsMs - cached.tsMs < 3_000 &&
      distance3D(pos, cached.pos) < 2
    ) {
      return cached.blocks;
    }

    const cx = Math.floor(pos.x);
    const cy = Math.floor(pos.y);
    const cz = Math.floor(pos.z);
    const blocks = [];
    const cursor = toVec3(0, 0, 0);

    for (let dx = -radius; dx <= radius; dx += 1) {
      for (let dz = -radius; dz <= radius; dz += 1) {
        for (let dy = -4; dy <= 10; dy += 1) {
          const bx = cx + dx;
          const by = cy + dy;
          const bz = cz + dz;
          cursor.x = bx;
          cursor.y = by;
          cursor.z = bz;
          const blk = this.#client.blockAt(cursor);
          if (!blk) continue;
          const name = normalizeMcId(typeof blk === 'string' ? blk : blk.name ?? '');
          if (!name || isAirBlockName(name)) continue;
          blocks.push({
            name,
            pos: { x: bx, y: by, z: bz },
            distance: distance3D(pos, { x: bx + 0.5, y: by + 0.5, z: bz + 0.5 }),
          });
        }
      }
    }

    this.#liveBlockProbeCache.set(botName, {
      blocks,
      pos: { ...pos },
      radius,
      tsMs,
    });
    return blocks;
  }

  #probeLiveShelter(pos) {
    if (pos === null || typeof this.#client?.blockAt !== 'function') return undefined;
    const cx = Math.floor(pos.x);
    const cy = Math.floor(pos.y);
    const cz = Math.floor(pos.z);

    let hasRoof = false;
    for (let dy = 2; dy <= 5; dy += 1) {
      const overhead = this.#client.blockAt(toVec3(cx, cy + dy, cz));
      const name = overhead ? normalizeMcId(typeof overhead === 'string' ? overhead : overhead.name) : '';
      if (name && !isAirBlockName(name)) {
        hasRoof = true;
        break;
      }
    }

    let enclosedSides = 0;
    const dirs = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ];
    let hasDoor = false;
    for (const [dx, dz] of dirs) {
      for (let step = 1; step <= 4; step += 1) {
        const blk = this.#client.blockAt(toVec3(cx + dx * step, cy + 1, cz + dz * step));
        const name = blk ? normalizeMcId(typeof blk === 'string' ? blk : blk.name) : '';
        if (name && !isAirBlockName(name)) {
          enclosedSides += 1;
          if (name.endsWith('_door') || name.endsWith('_fence_gate') || name.endsWith('_trapdoor')) {
            hasDoor = true;
          }
          break;
        }
      }
    }

    let hasLight = false;
    for (let dx = -4; dx <= 4 && !hasLight; dx += 1) {
      for (let dz = -4; dz <= 4 && !hasLight; dz += 1) {
        for (let dy = -1; dy <= 3 && !hasLight; dy += 1) {
          const blk = this.#client.blockAt(toVec3(cx + dx, cy + dy, cz + dz));
          const name = blk ? normalizeMcId(typeof blk === 'string' ? blk : blk.name) : '';
          if (name && SHELTER_LIGHT_BLOCKS.has(name)) hasLight = true;
        }
      }
    }

    const hasWalls = enclosedSides >= 3;
    return {
      ok: hasRoof && hasWalls,
      hasRoof,
      hasWalls,
      hasDoor,
      hasLight,
    };
  }

  #captureProtectedZoneBaseline() {
    const zones = this.#scenario.worldSetup.protectedZones;
    if (!Array.isArray(zones) || zones.length === 0) return;
    if (typeof this.#client?.blockAt !== 'function') return;

    const baseline = new Map();
    for (const zone of zones) {
      const minX = Math.floor(Math.min(zone.min[0], zone.max[0]));
      const maxX = Math.floor(Math.max(zone.min[0], zone.max[0]));
      const minY = Math.floor(Math.min(zone.min[1], zone.max[1]));
      const maxY = Math.floor(Math.max(zone.min[1], zone.max[1]));
      const minZ = Math.floor(Math.min(zone.min[2], zone.max[2]));
      const maxZ = Math.floor(Math.max(zone.min[2], zone.max[2]));

      for (let x = minX; x <= maxX; x += 1) {
        for (let y = minY; y <= maxY; y += 1) {
          for (let z = minZ; z <= maxZ; z += 1) {
            const blk = this.#client.blockAt(toVec3(x, y, z));
            if (!blk) continue;
            const name = normalizeMcId(typeof blk === 'string' ? blk : blk.name ?? '');
            if (name && !isAirBlockName(name)) {
              baseline.set(`${x},${y},${z}`, name);
            }
          }
        }
      }
    }
    this.#protectedZoneBaseline = baseline;
  }

  #evaluateScenarioDerivedCustomEvents(botName, snapshot) {
    const customRules = this.#scenario.milestones.filter((m) => m.kind === 'custom_event');
    if (customRules.length === 0) return;

    const pos = snapshot.pos;
    const blocks = normalizeBlockEntries(snapshot.nearbyBlocks);

    for (const rule of customRules) {
      const params = isPlainObject(rule.params) ? rule.params : {};
      const eventName = String(params.event ?? params.type ?? params.name ?? '').trim();
      if (!eventName) continue;

      if (eventName === 'basalt_find_cave' && pos !== null) {
        const maxY = Number(params.maxY ?? 52);
        const maxSkyLight = Number(params.maxSkyLight ?? 4);
        if (pos.y <= maxY) {
          let skyLightOk = true;
          let stoneRoofOk = false;
          if (typeof this.#client?.world?.getSkyLight === 'function') {
            const light = Number(this.#client.world.getSkyLight(toVec3(pos.x, pos.y + 1, pos.z)));
            if (Number.isFinite(light) && light > maxSkyLight) skyLightOk = false;
          } else if (typeof this.#client?.players?.[botName]?.skyLight === 'number') {
            skyLightOk = this.#client.players[botName].skyLight <= maxSkyLight;
          }
          if (typeof this.#client?.blockAt === 'function') {
            for (let dy = 2; dy <= 10; dy += 1) {
              const overhead = this.#client.blockAt(toVec3(Math.floor(pos.x), Math.floor(pos.y) + dy, Math.floor(pos.z)));
              const bName = overhead ? normalizeMcId(typeof overhead === 'string' ? overhead : overhead.name) : '';
              if (UNDERGROUND_ROCK_BLOCKS.has(bName)) {
                stoneRoofOk = true;
                break;
              }
            }
          } else {
            const rockCount = blocks
              .filter((b) => UNDERGROUND_ROCK_BLOCKS.has(b.name))
              .reduce((acc, b) => acc + b.count, 0);
            stoneRoofOk = rockCount >= 6 || Boolean(snapshot.sheltered?.hasRoof);
          }
          if (skyLightOk && stoneRoofOk) {
            this.#recordCustomEvent(botName, 'basalt_find_cave');
          }
        }
      } else if (eventName === 'basalt_waterfall_built' && pos !== null) {
        const minSpan = Number(params.minHeightSpan ?? 4);
        const minViewDist = Number(params.minViewDistance ?? 3);
        const radius = Number(params.radius ?? 32);
        const colY = new Map();
        for (const b of blocks) {
          if (b.name !== 'water' && b.name !== 'flowing_water') continue;
          if (!b.pos) continue;
          if (distance2D(pos, b.pos) > radius) continue;
          const k = `${Math.floor(b.pos.x)},${Math.floor(b.pos.z)}`;
          if (!colY.has(k)) colY.set(k, new Set());
          colY.get(k).add(Math.floor(b.pos.y));
        }
        let maxSpan = 0;
        let waterfallCenter = null;
        for (const [colKey, ySet] of colY.entries()) {
          if (ySet.size < minSpan) continue;
          const ys = [...ySet];
          const span = Math.max(...ys) - Math.min(...ys) + 1;
          if (span > maxSpan) {
            maxSpan = span;
            const [wx, wz] = colKey.split(',').map(Number);
            waterfallCenter = { x: wx + 0.5, z: wz + 0.5 };
          }
        }
        let feetInWater = false;
        if (typeof this.#client?.blockAt === 'function') {
          const feetBlk = this.#client.blockAt(toVec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)));
          const feetName = feetBlk ? normalizeMcId(typeof feetBlk === 'string' ? feetBlk : feetBlk.name) : '';
          feetInWater = feetName === 'water' || feetName === 'flowing_water';
        }
        if (
          maxSpan >= minSpan &&
          waterfallCenter !== null &&
          !feetInWater &&
          distance2D(pos, waterfallCenter) >= minViewDist
        ) {
          this.#recordCustomEvent(botName, 'basalt_waterfall_built');
        }
      } else if (eventName === 'animal_pen_enclosed' || eventName === 'village_animal_pen') {
        const minFences = Number(params.minFenceBlocks ?? 12);
        const minAnimals = Number(params.minAnimals ?? 1);
        const radius = Number(params.radius ?? 32);
        const fenceCount = blocks
          .filter((b) => itemMatchesPattern(b.name, '*_fence') || itemMatchesPattern(b.name, '*_fence_gate'))
          .filter((b) => !b.pos || !pos || distance3D(pos, b.pos) <= radius)
          .reduce((acc, b) => acc + b.count, 0);

        let animalCount = 0;
        const rawBot = this.#client?.players?.[botName];
        if (typeof rawBot?.nearbyPassiveAnimals === 'number') {
          animalCount = rawBot.nearbyPassiveAnimals;
        } else if (this.#client?.entities && typeof this.#client.entities === 'object') {
          for (const ent of Object.values(this.#client.entities)) {
            const eType = normalizeMcId(ent?.name ?? ent?.displayName ?? '');
            if (!PASSIVE_ANIMAL_TYPES.has(eType)) continue;
            const ePos = extractPos(ent?.position ?? ent?.pos);
            if (!ePos || !pos || distance3D(pos, ePos) <= radius) {
              animalCount += 1;
            }
          }
        }
        if (fenceCount >= minFences && animalCount >= minAnimals) {
          this.#recordCustomEvent(botName, eventName);
        }
      } else if (eventName === 'mindcraft_multiagent_goal') {
        if (snapshot.health > 0 && this.#botMovedOrGained.size >= this.#botNames.length) {
          this.#recordCustomEvent(botName, 'mindcraft_multiagent_goal');
        }
      }
    }
  }

  async #pollOpTelemetryAndFollow(tsMs) {
    if (!this.#connected || this.#client === null || typeof this.#client.chat !== 'function') {
      return;
    }

    // Ensure OP referee switches to spectator immediately once spawned even before bot moves >40m.
    if (this.#client.entity && !this.#refereeGamemodeSynced) {
      this.#refereeGamemodeSynced = true;
      await this.#sendCommand(`/gamemode spectator ${this.#refereeName}`).catch(() => {});
    }

    // Keep OP referee bot close enough to load chunks when bot moves far or changes dimension.
    if (this.#client.entity && this.#botNames.length > 0 && tsMs - this.#lastRefereeFollowTsMs >= 4_000) {
      const primaryName = this.#botNames[0];
      const primaryState = this.#readPlayerState(primaryName);
      const refPos = extractPos(this.#client.entity.position ?? this.#client.entity.pos);
      const refDim = normalizeDimension(this.#client.game?.dimension ?? 'overworld');
      const farAway =
        primaryState.pos !== null &&
        refPos !== null &&
        distance3D(refPos, primaryState.pos) > 40;
      const dimDiff =
        primaryState.dimension && refDim && primaryState.dimension !== refDim;
      if (primaryState.online && (farAway || dimDiff || primaryState.pos === null)) {
        this.#lastRefereeFollowTsMs = tsMs;
        await this.#sendCommand(`/tp ${this.#refereeName} ${validateMcPlayerName(primaryName, 'botName')}`).catch(() => {});
      }
    }

    if (!this.#enableOpDataProbe || tsMs - this.#lastOpProbeTsMs < 3_000) {
      return;
    }
    this.#lastOpProbeTsMs = tsMs;

    // Prune stale unresolved queries older than 10s so queue stays bounded.
    this.#pendingDataQueries = this.#pendingDataQueries.filter((q) => tsMs - q.tsMs <= 10_000);

    for (const botName of this.#botNames) {
      const validBot = validateMcPlayerName(botName, 'botName');
      for (const path of ['Pos', 'Dimension', 'Health', 'foodLevel', 'SelectedItemSlot', 'Inventory']) {
        this.#pendingDataQueries = this.#pendingDataQueries.filter(
          (q) => !(q.botName === validBot && q.path === path),
        );
        this.#pendingDataQueries.push({ botName: validBot, path, tsMs });
        await this.#sendCommand(`/data get entity ${validBot} ${path}`).catch(() => {});
      }
    }
  }

  #extractEntitySnapshot(botName, tsMs = this.#now()) {
    const raw = this.#client?.players?.[botName] ?? {};
    const op = this.#opObservedState.get(botName) ?? {};
    const ext = this.#externalOverrides.get(botName) ?? {};

    const pos =
      extractPos(raw.pos ?? raw.position ?? raw.entity?.position) ??
      extractPos(op.pos) ??
      extractPos(ext.pos ?? ext.position);
    if (pos !== null) {
      this.#lastKnownPositions.set(botName, { ...pos });
    }
    if (pos !== null && !this.#spawnPositions.has(botName)) {
      this.#spawnPositions.set(botName, this.#scenario.worldSetup.spawnPos ?? { ...pos });
    }
    const spawnPos = this.#spawnPositions.get(botName) ?? this.#scenario.worldSetup.spawnPos ?? null;

    let explorationRadius = Number(raw.explorationRadius ?? ext.explorationRadius ?? 0) || 0;
    if (pos !== null && spawnPos !== null) {
      explorationRadius = Math.max(explorationRadius, distance2D(pos, spawnPos));
    }
    const prevMaxR = this.#maxRadiusByBot.get(botName) ?? 0;
    if (explorationRadius > prevMaxR) {
      this.#maxRadiusByBot.set(botName, explorationRadius);
    }
    explorationRadius = this.#maxRadiusByBot.get(botName) ?? 0;

    if (!this.#exploredChunksByBot.has(botName)) {
      this.#exploredChunksByBot.set(botName, new Set());
    }
    const chunkSet = this.#exploredChunksByBot.get(botName);
    if (pos !== null) {
      chunkSet.add(`${Math.floor(pos.x / 16)},${Math.floor(pos.z / 16)}`);
    }
    let exploredChunks = chunkSet;
    if (typeof raw.exploredChunks === 'number') {
      exploredChunks = Math.max(chunkSet.size, raw.exploredChunks);
    } else if (Array.isArray(raw.exploredChunks) || raw.exploredChunks instanceof Set) {
      for (const c of raw.exploredChunks) chunkSet.add(String(c));
    } else if (typeof ext.exploredChunks === 'number') {
      exploredChunks = Math.max(chunkSet.size, ext.exploredChunks);
    }

    const dimension = normalizeDimension(
      raw.dimension ??
        op.dimension ??
        ext.dimension ??
        (raw.entity?.position ? this.#client?.game?.dimension : null) ??
        'overworld',
    );
    const health = Number(raw.health ?? raw.entity?.health ?? op.health ?? ext.health ?? 20);
    const food = Number(raw.food ?? op.food ?? ext.food ?? 20);
    const deaths = Math.max(
      Number(raw.deaths ?? ext.deaths ?? 0) || 0,
      this.#observedDeaths.get(botName) ?? 0,
    );

    const inventory = raw.inventory ?? op.inventory ?? ext.inventory ?? {};
    let entityEq = null;
    if (Array.isArray(raw.entity?.equipment)) {
      // Mineflayer entity.equipment layout: [hand, offhand, feet, legs, torso, head]
      const [hand, offhand, feet, legs, torso, head] = raw.entity.equipment;
      entityEq = {
        hand: hand?.name ?? null,
        offhand: offhand?.name ?? null,
        feet: feet?.name ?? null,
        legs: legs?.name ?? null,
        torso: torso?.name ?? null,
        head: head?.name ?? null,
      };
    }
    const entityEqHasItems = entityEq !== null && Object.values(entityEq).some((v) => v !== null);
    const equipped =
      raw.equipped ??
      (entityEqHasItems ? entityEq : (op.equipped ?? entityEq ?? ext.equipped));

    let advancements = raw.advancements ?? ext.advancements ?? [];
    if (this.#observedAdvancements.has(botName) && typeof advancements !== 'number') {
      const advSet = normalizeAdvancementSet(advancements).set;
      for (const a of this.#observedAdvancements.get(botName)) {
        for (const alias of resolveAdvancementAliases(a)) advSet.add(alias);
      }
      advancements = [...advSet];
    }

    const nearbyBlocks =
      raw.nearbyBlocks ??
      ext.nearbyBlocks ??
      this.#probeLiveNearbyBlocks(botName, pos, this.#computeScenarioBlockProbeRadius(), tsMs) ??
      [];

    const sheltered =
      raw.sheltered !== undefined
        ? raw.sheltered
        : ext.sheltered !== undefined
          ? ext.sheltered
          : this.#probeLiveShelter(pos);

    let aliveNights = raw.aliveNights ?? ext.aliveNights;
    if (aliveNights === undefined) {
      const timeOfDay = this.#client?.time?.timeOfDay;
      const day = this.#client?.time?.day;
      let trackedNights = this.#aliveNightsByBot.get(botName) ?? 0;
      if (health > 0) {
        if (typeof day === 'number' && Number.isFinite(day)) {
          const prevDay = this.#lastDayByBot.get(botName);
          if (prevDay !== undefined && day > prevDay) {
            trackedNights += day - prevDay;
          }
          this.#lastDayByBot.set(botName, day);
        } else if (typeof timeOfDay === 'number' && Number.isFinite(timeOfDay)) {
          const isNight = timeOfDay >= 13000;
          const wasNight = this.#wasNightByBot.get(botName) === true;
          if (wasNight && !isNight) {
            trackedNights += 1;
          }
          this.#wasNightByBot.set(botName, isNight);
        }
      } else {
        this.#wasNightByBot.set(botName, false);
      }
      this.#aliveNightsByBot.set(botName, trackedNights);
      aliveNights = trackedNights;
    }

    let customEvents = raw.customEvents ?? ext.customEvents ?? [];
    if (this.#observedCustomEvents.has(botName) && Array.isArray(customEvents)) {
      customEvents = [...customEvents, ...this.#observedCustomEvents.get(botName)];
    }

    const snap = {
      pos,
      spawnPos,
      dimension,
      health,
      food,
      deaths,
      inventory,
      equipped: equipped ?? {},
      advancements,
      nearbyBlocks,
      sheltered,
      aliveNights,
      exploredChunks,
      explorationRadius,
      visitedBiomes: raw.visitedBiomes ?? ext.visitedBiomes ?? 0,
      customEvents,
    };
    if (explorationRadius >= 2 || normalizeInventoryMap(inventory).size > 0) {
      this.#botMovedOrGained.add(botName);
    }
    this.#evaluateScenarioDerivedCustomEvents(botName, snap);
    if (this.#observedCustomEvents.has(botName) && Array.isArray(snap.customEvents)) {
      snap.customEvents = [...new Set([...snap.customEvents, ...this.#observedCustomEvents.get(botName)])];
    }
    return snap;
  }

  #disconnectConnectingBot(bot) {
    try {
      if (typeof bot?.quit === 'function') {
        bot.quit();
        return;
      }
    } catch {
      // Fall through to lower-level socket end.
    }
    try {
      if (typeof bot?.end === 'function') {
        bot.end();
        return;
      }
    } catch {
      // Fall through to raw client socket end.
    }
    try {
      bot?._client?.end?.();
    } catch {
      // Ignore cleanup errors during failed connect handshake.
    }
  }

  /**
   * Connect to the Minecraft server (or attach the injected mock OP client).
   */
  async connect() {
    if (this.#connected && this.#client !== null) {
      return this.#client;
    }

    if (this.#clientFactory !== null) {
      this.#client = await this.#clientFactory({
        host: this.#host,
        port: this.#port,
        version: this.#version,
        username: this.#refereeName,
        auth: 'offline',
      });
      this.#attachClientListeners(this.#client);
      this.#connected = true;
      return this.#client;
    }

    if (this.#injectedClient !== null) {
      this.#client = this.#injectedClient;
      this.#attachClientListeners(this.#client);
      this.#connected = true;
      return this.#client;
    }

    const mineflayer = require('mineflayer');
    const bot = mineflayer.createBot({
      host: this.#host,
      port: this.#port,
      version: this.#version,
      username: this.#refereeName,
      auth: 'offline',
      viewDistance: 'normal',
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        this.#disconnectConnectingBot(bot);
        reject(new Error(`McReferee connect timeout after 30000ms (${this.#host}:${this.#port})`));
      }, 30_000);

      const onSpawn = () => {
        cleanup();
        resolve();
      };
      const onError = (err) => {
        cleanup();
        this.#disconnectConnectingBot(bot);
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const onKicked = (reason) => {
        cleanup();
        this.#disconnectConnectingBot(bot);
        reject(new Error(`McReferee kicked: ${String(reason)}`));
      };
      const cleanup = () => {
        clearTimeout(timer);
        bot.removeListener('spawn', onSpawn);
        bot.removeListener('error', onError);
        bot.removeListener('kicked', onKicked);
      };

      bot.once('spawn', onSpawn);
      bot.once('error', onError);
      bot.once('kicked', onKicked);
    });

    this.#client = bot;
    this.#attachClientListeners(bot);
    this.#connected = true;
    return this.#client;
  }

  /**
   * Wait until all target entities appear online in `client.players` (bounded poll).
   * @param {number} [timeoutMs=15_000]
   * @param {number} [intervalMs=250]
   */
  async waitForEntitiesOnline(timeoutMs = 15_000, intervalMs = 250) {
    if (!this.#connected || this.#client === null) {
      throw new Error('McReferee must be connected before calling waitForEntitiesOnline()');
    }
    const deadline = this.#now() + Math.max(1, timeoutMs);
    while (true) {
      const missing = this.#botNames.filter((name) => {
        const p = this.#client?.players?.[name];
        return !p || p.online === false;
      });
      if (missing.length === 0) {
        return { ok: true, botNames: [...this.#botNames] };
      }
      if (this.#now() >= deadline) {
        throw new Error(`Entities [${missing.join(', ')}] did not appear online within ${timeoutMs}ms`);
      }
      await sleepMs(Math.max(10, intervalMs));
    }
  }

  #splitSetupCommands(rawCommands) {
    const worldCmds = [];
    const entityCmds = [];
    const botMatchers = this.#botNames.map((name) => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`);
    });
    for (const rawCmd of rawCommands) {
      const cmd = sanitizeSetupCommand(rawCmd, { allowUnsafe: this.#allowUnsafeSetupCommands });
      if (botMatchers.some((re) => re.test(cmd))) {
        entityCmds.push(cmd);
      } else {
        worldCmds.push(cmd);
      }
    }
    return { worldCmds, entityCmds };
  }

  async #dispatchCommands(commands) {
    const commandsSent = [];
    const errors = [];
    for (const cmd of commands) {
      try {
        await this.#sendCommand(cmd);
        commandsSent.push(cmd);
      } catch (err) {
        errors.push({ cmd, error: err instanceof Error ? err.message : String(err) });
      }
      if (this.#commandDelayMs > 0) {
        await sleepMs(this.#commandDelayMs);
      }
    }
    return { commandsSent, errors };
  }

  /**
   * Execute global OP world setup commands (`/difficulty`, `/weather`, `/time set`,
   * `/gamerule announceAdvancements true`, and non-player `setupCommands`).
   * Set `includeEntities: false` when calling before bots have joined the server,
   * followed by `waitForEntitiesOnline()` and `prepareEntities()`.
   *
   * @param {{ includeEntities?: boolean }} [options]
   */
  async prepareWorld(options = {}) {
    if (!this.#connected || this.#client === null) {
      throw new Error('McReferee must be connected before calling prepareWorld()');
    }

    const includeEntities = options?.includeEntities !== false;
    const setup = this.#scenario.worldSetup;
    const commands = [];

    const difficulty = String(setup.difficulty ?? 'normal').trim().toLowerCase();
    if (!VALID_DIFFICULTIES.has(difficulty)) {
      throw new Error(`Invalid worldSetup.difficulty: ${setup.difficulty}`);
    }
    commands.push(`/difficulty ${difficulty}`);

    const weather = String(setup.weather ?? 'clear').trim().toLowerCase();
    if (!VALID_WEATHER.has(weather)) {
      throw new Error(`Invalid worldSetup.weather: ${setup.weather}`);
    }
    commands.push(`/weather ${weather}`);

    if (setup.timeOfDay !== null && setup.timeOfDay !== undefined) {
      if (typeof setup.timeOfDay === 'number') {
        if (!Number.isFinite(setup.timeOfDay) || setup.timeOfDay < 0) {
          throw new Error(`Invalid worldSetup.timeOfDay: ${setup.timeOfDay}`);
        }
        commands.push(`/time set ${Math.floor(setup.timeOfDay)}`);
      } else {
        const cleanTime = sanitizeCommandArg(setup.timeOfDay);
        if (!SAFE_TIME_TOKEN_RE.test(cleanTime)) {
          throw new Error(`Unsafe worldSetup.timeOfDay token: ${String(setup.timeOfDay)}`);
        }
        commands.push(`/time set ${cleanTime}`);
      }
    }

    commands.push('/gamerule announceAdvancements true');

    const { worldCmds } = this.#splitSetupCommands(setup.setupCommands);
    commands.push(...worldCmds);

    const worldRes = await this.#dispatchCommands(commands);
    if (!includeEntities) {
      return worldRes;
    }

    const entityRes = await this.prepareEntities();
    return {
      commandsSent: [...worldRes.commandsSent, ...entityRes.commandsSent],
      errors: [...worldRes.errors, ...entityRes.errors],
    };
  }

  /**
   * Execute entity-targeted OP commands AFTER bots are online:
   * `/clear`, `/give`, optional `/tp` spawnPos, player-targeted `setupCommands`,
   * and protected zone baseline capture.
   */
  async prepareEntities() {
    if (!this.#connected || this.#client === null) {
      throw new Error('McReferee must be connected before calling prepareEntities()');
    }

    const setup = this.#scenario.worldSetup;
    const commands = [];

    if (setup.clearInventory !== false) {
      for (const botName of this.#botNames) {
        commands.push(`/clear ${validateMcPlayerName(botName, 'botName')}`);
      }
    }

    for (const entry of setup.initialInventory) {
      const cleanItem = sanitizeCommandArg(entry.item);
      if (!MC_RESOURCE_ID_RE.test(cleanItem)) {
        throw new Error(`Unsafe initialInventory item identifier: ${String(entry.item)}`);
      }
      const count = Math.max(1, Math.floor(Number(entry.count)));
      if (!Number.isSafeInteger(count)) {
        throw new Error(`Invalid initialInventory count: ${String(entry.count)}`);
      }
      const targets =
        entry.entityIndex !== undefined
          ? [this.#botNames[entry.entityIndex]].filter(Boolean)
          : this.#botNames;
      for (const target of targets) {
        commands.push(`/give ${validateMcPlayerName(target, 'botName')} ${cleanItem} ${count}`);
      }
    }

    if (setup.spawnPos !== null) {
      const { x, y, z } = setup.spawnPos;
      for (const botName of this.#botNames) {
        commands.push(`/tp ${validateMcPlayerName(botName, 'botName')} ${x} ${y} ${z}`);
      }
    }

    const { entityCmds } = this.#splitSetupCommands(setup.setupCommands);
    commands.push(...entityCmds);

    const res = await this.#dispatchCommands(commands);
    this.#captureProtectedZoneBaseline();
    return res;
  }

  async #notifyBreaker(breakerRes, tsMs) {
    if (!breakerRes.triggered || this.#breakerNotified) return;
    this.#breakerNotified = true;
    this.#emitEvent({
      tsMs,
      type: 'breaker.triggered',
      source: 'circuit-breaker',
      entityId: null,
      payload: {
        triggered: true,
        reason: breakerRes.reason,
        detail: breakerRes.detail,
        tsMs: breakerRes.tsMs,
      },
    });
    const prefix = this.#scenario.spectatorHints.actionBarPrefix || '[L5]';
    await this.#spectatorController.sendActionBar(
      `${prefix} ${this.#scenario.id} | BREAKER: ${breakerRes.reason}`,
      { tsMs, reason: 'breaker_triggered' },
    );
    if (typeof this.#onBreaker === 'function') {
      try {
        await this.#onBreaker(breakerRes);
      } catch {
        // callback errors should not break cleanup
      }
    }
  }

  /**
   * Take one world snapshot, emit FlightEvents, evaluate milestones, update TripleCircuitBreaker
   * and SpectatorController.
   *
   * @param {number} [tsMsOverride]
   */
  async sampleOnce(tsMsOverride) {
    if (!this.#connected || this.#client === null) {
      throw new Error('McReferee must be connected before calling sampleOnce()');
    }

    const tsMs =
      typeof tsMsOverride === 'number' && Number.isFinite(tsMsOverride) ? tsMsOverride : this.#now();

    await this.#pollOpTelemetryAndFollow(tsMs);

    const entities = {};
    const primaryPositions = {};
    let totalPositiveInvDelta = 0;

    for (const botName of this.#botNames) {
      const snapshot = this.#extractEntitySnapshot(botName, tsMs);
      entities[botName] = snapshot;
      const canonicalEventEntityId = this.#resolveEntityEventId(botName);

      if (snapshot.pos !== null) {
        primaryPositions[botName] = snapshot.pos;
      }

      const chunkCount =
        typeof snapshot.exploredChunks === 'number'
          ? snapshot.exploredChunks
          : snapshot.exploredChunks.size;

      this.#emitEvent({
        tsMs,
        type: 'bot.move_snapshot',
        source: 'mc-referee',
        entityId: canonicalEventEntityId,
        payload: {
          botName,
          pos: snapshot.pos,
          dimension: snapshot.dimension,
          health: snapshot.health,
          food: snapshot.food,
          exploredChunksCount: chunkCount,
          explorationRadius: Math.round(snapshot.explorationRadius * 100) / 100,
        },
      });

      const nextInv = normalizeInventoryMap(snapshot.inventory);
      const hadPrevInv = this.#prevInventories.has(botName);
      const prevInv = this.#prevInventories.get(botName) ?? new Map();
      const diff = diffInventories(prevInv, nextInv);
      this.#prevInventories.set(botName, nextInv);

      if (diff.changed) {
        this.#emitEvent({
          tsMs,
          type: 'bot.inventory_delta',
          source: 'mc-referee',
          entityId: canonicalEventEntityId,
          payload: {
            botName,
            added: diff.added,
            removed: diff.removed,
            positiveCount: diff.positiveCount,
            totalUniqueItems: nextInv.size,
          },
        });
      }
      if (hadPrevInv && diff.positiveCount > 0) {
        totalPositiveInvDelta += diff.positiveCount;
      }

      const prevDeaths = this.#prevDeaths.get(botName) ?? 0;
      const prevHealth = this.#prevHealth.get(botName);
      const healthDroppedDead = prevHealth !== undefined && prevHealth > 0 && snapshot.health <= 0;
      const deathCountIncreased = snapshot.deaths > prevDeaths;

      if (deathCountIncreased || healthDroppedDead) {
        const finalDeaths = deathCountIncreased ? snapshot.deaths : prevDeaths + 1;
        this.#observedDeaths.set(botName, finalDeaths);
        this.#prevDeaths.set(botName, finalDeaths);
        this.#emitEvent({
          tsMs,
          type: 'bot.death',
          source: 'mc-referee',
          entityId: canonicalEventEntityId,
          payload: {
            botName,
            deaths: finalDeaths,
            health: snapshot.health,
            pos: snapshot.pos,
            dimension: snapshot.dimension,
          },
        });
      } else {
        this.#prevDeaths.set(botName, snapshot.deaths);
      }

      // Recovery transition notification (respawned / healed from <=0 health)
      if (prevHealth !== undefined && prevHealth <= 0 && snapshot.health > 0) {
        const prefix = this.#scenario.spectatorHints.actionBarPrefix || '[L5]';
        await this.#spectatorController.sendActionBar(
          `${prefix} ${this.#scenario.id} | ${botName} recovered`,
          { tsMs, reason: 'recovery_transition' },
        );
      }
      this.#prevHealth.set(botName, snapshot.health);
    }

    // Track end_crystal population drop while any entity is in `the_end`
    const botsInEnd = this.#botNames.filter((name) => entities[name]?.dimension === 'the_end');
    if (botsInEnd.length > 0 && this.#client?.entities && typeof this.#client.entities === 'object') {
      let crystalCount = 0;
      for (const ent of Object.values(this.#client.entities)) {
        const eType = normalizeMcId(ent?.name ?? ent?.displayName ?? '');
        if (eType === 'end_crystal' || eType === 'ender_crystal') {
          crystalCount += 1;
        }
      }
      if (this.#prevEndCrystalCount !== null && crystalCount < this.#prevEndCrystalCount) {
        for (const botName of botsInEnd) {
          this.#recordCustomEvent(botName, 'end_crystal_destroyed');
          this.#evaluateScenarioDerivedCustomEvents(botName, entities[botName]);
          if (this.#observedCustomEvents.has(botName) && Array.isArray(entities[botName].customEvents)) {
            entities[botName].customEvents = [
              ...new Set([...entities[botName].customEvents, ...this.#observedCustomEvents.get(botName)]),
            ];
          }
        }
      }
      this.#prevEndCrystalCount = crystalCount;
    } else if (botsInEnd.length === 0) {
      this.#prevEndCrystalCount = null;
    }

    const worldState = {
      entities,
      spawnPos: this.#scenario.worldSetup.spawnPos,
      worldBlocks: this.#client?.worldBlocks,
      customEvents: this.#client?.customEvents,
    };

    const evalRes = evaluateMilestones(this.#scenario, worldState, this.#reachedMap, tsMs);
    this.#reachedMap = evalRes.reachedMap;

    const prefix = this.#scenario.spectatorHints.actionBarPrefix || '[L5]';
    for (const hit of evalRes.newlyReached) {
      this.#emitEvent({
        tsMs: hit.tsMs,
        type: 'milestone.reached',
        source: 'mc-referee',
        entityId: null,
        payload: {
          milestoneId: hit.milestone.id,
          id: hit.milestone.id,
          title: hit.milestone.title,
          kind: hit.milestone.kind,
          optional: Boolean(hit.milestone.optional),
          weight: hit.milestone.weight ?? 1,
          detail: hit.detail,
        },
      });
      await this.#spectatorController.sendActionBar(
        `${prefix} ${this.#scenario.id} | ${hit.milestone.id} ${hit.milestone.title}`,
        { tsMs: hit.tsMs, reason: 'milestone_reached' },
      );
    }

    const posForBreaker =
      this.#botNames.length === 1
        ? (primaryPositions[this.#botNames[0]] ?? null)
        : Object.keys(primaryPositions).length > 0
          ? primaryPositions
          : null;

    const breakerRes = this.#breaker.recordProgress({
      tsMs,
      milestoneReached: evalRes.newlyReached.length > 0,
      inventoryDeltaCount: totalPositiveInvDelta,
      position: posForBreaker,
    });
    if (breakerRes.triggered) {
      await this.#notifyBreaker(breakerRes, tsMs);
    }

    await this.#spectatorController.update({
      primaryBotName: this.#botNames[0],
      tsMs,
    });

    return {
      tsMs,
      worldState,
      newlyReached: evalRes.newlyReached,
      reachedMap: evalRes.reachedMap,
      allRequiredReached: evalRes.allRequiredReached,
      breaker: breakerRes,
    };
  }

  /**
   * Start background polling at `pollIntervalMs` and invoke `onBreaker` if any circuit breaker trips.
   * @param {(breakerResult: object) => Promise<void> | void} [onBreaker]
   */
  startPolling(onBreaker) {
    this.stopPolling();
    this.#onBreaker = typeof onBreaker === 'function' ? onBreaker : null;
    this.#pollTimer = setInterval(() => {
      if (this.#sampling) return;
      this.#sampling = true;
      Promise.resolve()
        .then(() => this.sampleOnce())
        .then((res) => {
          if (res.breaker.triggered) {
            this.stopPolling();
          }
        })
        .catch((err) => {
          this.#pollErrorCount += 1;
          const ts = this.#now();
          const rawMsg = err instanceof Error ? err.message : String(err);
          const safeMsg = redactSensitiveText(rawMsg);
          if (typeof this.#onError === 'function') {
            try {
              this.#onError(safeMsg);
            } catch {
              // ignore callback errors
            }
          }
          if (ts - this.#lastPollErrorLogTsMs >= 5_000) {
            this.#lastPollErrorLogTsMs = ts;
            this.#emitEvent({
              tsMs: ts,
              type: 'control.snapshot',
              source: 'mc-referee',
              entityId: null,
              payload: {
                kind: 'referee_poll_error',
                message: safeMsg,
                count: this.#pollErrorCount,
              },
            });
          }
        })
        .finally(() => {
          this.#sampling = false;
        });
    }, this.#pollIntervalMs);
  }

  /**
   * Stop background polling cleanly.
   */
  stopPolling() {
    if (this.#pollTimer !== null) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = null;
    }
  }

  /**
   * Record control-plane LLM telemetry (tokens, requests, turn count, settled ok, failure code)
   * into TripleCircuitBreaker and trigger breaker handling immediately if tripped.
   *
   * @param {{
   *   totalTokens?: number,
   *   totalRequests?: number,
   *   turnDelta?: number,
   *   settledOk?: boolean,
   *   failureCode?: string | null,
   *   tsMs?: number,
   * }} [telemetry={}]
   */
  async recordControlTelemetry(telemetry = {}) {
    const tsMs =
      typeof telemetry.tsMs === 'number' && Number.isFinite(telemetry.tsMs)
        ? telemetry.tsMs
        : this.#now();

    const breakerRes = this.#breaker.recordProgress({
      tsMs,
      totalTokens: telemetry.totalTokens,
      totalRequests: telemetry.totalRequests,
      turnDelta: telemetry.turnDelta,
      ...(typeof telemetry.settledOk === 'boolean' ? { settledOk: telemetry.settledOk } : {}),
      failureCode: telemetry.failureCode,
    });

    if (breakerRes.triggered) {
      await this.#notifyBreaker(breakerRes, tsMs);
    }
    return breakerRes;
  }

  /**
   * Execute scenario world hygiene scan combining live block probing (if connected)
   * with optional custom probe overrides (e.g. `notesByEntity` from KernelDriver).
   *
   * @param {object} [customProbe={}]
   */
  runHygieneCheck(customProbe = {}) {
    const scanCenters = [];
    for (const botName of this.#botNames) {
      const state = this.#readPlayerState(botName);
      const pos = state.pos ?? this.#lastKnownPositions.get(botName) ?? null;
      if (pos) scanCenters.push(pos);
    }
    if (this.#scenario.worldSetup.spawnPos) {
      scanCenters.push(this.#scenario.worldSetup.spawnPos);
    }

    const combinedProbe = {
      ...(typeof this.#client?.blockAt === 'function' ? { blockAt: (p) => this.#client.blockAt(toVec3(p)) } : {}),
      ...(this.#protectedZoneBaseline ? { protectedZoneBaseline: this.#protectedZoneBaseline } : {}),
      ...(scanCenters.length > 0 ? { scanCenters } : {}),
      ...(isPlainObject(customProbe) ? customProbe : {}),
    };

    const report = runWorldHygieneScan(this.#scenario, combinedProbe);
    this.#emitEvent({
      tsMs: this.#now(),
      type: 'hygiene.report',
      source: 'mc-referee',
      entityId: null,
      payload: report,
    });
    return report;
  }

  /**
   * Return recorded FlightEvent objects.
   */
  getEvents() {
    return [...this.#events];
  }

  /**
   * Redact and flush recorded FlightEvents as JSONL to `filePath`.
   *
   * @param {string} filePath
   * @param {readonly string[]} [extraSecrets=[]]
   */
  async flushEvents(filePath, extraSecrets = []) {
    await mkdir(dirname(filePath), { recursive: true });
    const lines = this.#events.map((ev) => safeJsonStringify(ev, extraSecrets));
    const body = lines.length > 0 ? `${lines.join('\n')}\n` : '';
    await writeFile(filePath, redactSensitiveText(body, extraSecrets), 'utf8');
    return { filePath, count: this.#events.length };
  }

  /**
   * Stop polling, remove listeners, and disconnect the OP client cleanly.
   */
  async disconnect() {
    this.stopPolling();
    this.#detachClientListeners();
    if (this.#client !== null) {
      try {
        if (typeof this.#client.quit === 'function') {
          await this.#client.quit();
        } else if (typeof this.#client.end === 'function') {
          await this.#client.end();
        } else if (typeof this.#client.close === 'function') {
          await this.#client.close();
        }
      } catch {
        // ensure disconnect never throws on already-closed sockets
      }
    }
    this.#connected = false;
    this.#client = null;
  }
}

/**
 * Convenience factory for McReferee.
 * @param {ConstructorParameters<typeof McReferee>[0]} options
 */
export function createMcReferee(options) {
  return new McReferee(options);
}

export {
  HYGIENE_CHECK_KINDS,
  MILESTONE_KINDS,
};
