/**
 * Scenario loader, schema validator wrapper, and MINDCraft/MineCollab task card
 * adapter for `@wisp/plugin-minecraft` L5 goal-driven evaluation.
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_BUDGETS,
  DEFAULT_SPECTATOR_HINTS,
  SCHEMA_VERSION,
  TIERS,
  TRACK_IDS,
  isPlainObject,
  validateSafeSetupCommand,
  validateScenarioSpec,
} from './types.mjs';

const EVAL_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Default root directory containing `track-a/` and `track-b/` scenario JSON files. */
export const SCENARIOS_ROOT = path.join(EVAL_DIR, 'scenarios');

const SCENARIO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const MINECRAFT_NS_PREFIX_RE = /^minecraft:/i;
const DEFAULT_SINGLE_BOT_CONFIG = Object.freeze({
  username: 'WispEvalBot1',
  displayName: 'WispBot1',
  persona: Object.freeze({
    identity: 'Minecraft task execution agent',
    conduct: 'Complete the assigned goal efficiently and safely.',
    speechStyle: '用简洁自然中文交流；遇到边界不明确时先问确认：请问当前目标的优先级和范围是什么？',
  }),
});
const DEFAULT_COOP_BOT_CONFIGS = Object.freeze([
  DEFAULT_SINGLE_BOT_CONFIG,
  Object.freeze({
    username: 'WispEvalBot2',
    displayName: 'WispBot2',
    persona: Object.freeze({
      identity: 'Minecraft cooperative task execution agent',
      conduct: 'Coordinate cleanly with WispBot1 and avoid blocking or duplicating work.',
      speechStyle: '用简洁自然中文交流；遇到边界不明确时先问确认：请问当前目标的优先级和范围是什么？',
    }),
  }),
]);

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== '';
}

function normalizeMcItemName(raw) {
  return String(raw).trim().replace(MINECRAFT_NS_PREFIX_RE, '').trim();
}

function assertPositiveCount(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a finite positive number, got ${String(value)}`);
  }
  const count = Math.floor(value);
  if (count <= 0) {
    throw new Error(`${label} must round to >= 1, got ${String(value)}`);
  }
  return count;
}

function sanitizeScenarioId(raw, fallbackSeed) {
  const cleaned = String(raw)
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (cleaned !== '' && SCENARIO_ID_RE.test(cleaned)) {
    return cleaned;
  }
  if (cleaned !== '') {
    const prefixed = `mc-${cleaned}`;
    if (SCENARIO_ID_RE.test(prefixed)) {
      return prefixed;
    }
  }
  const digest = createHash('sha256').update(String(fallbackSeed || raw || 'task')).digest('hex').slice(0, 8);
  return `mc-task-${digest}`;
}

function resolveScenarioId(rawTask, options, goalSeed) {
  const candidates = [
    ['options.id', options.id],
    ['rawTask.id', rawTask.id],
    ['rawTask.task_id', rawTask.task_id],
    ['rawTask.name', rawTask.name],
    ['options.fallbackId', options.fallbackId],
  ];

  for (const [label, val] of candidates) {
    if (val !== undefined) {
      if (!isNonEmptyString(val)) {
        throw new Error(`MINDCraft ${label} must be a non-empty string when provided`);
      }
      return sanitizeScenarioId(val, goalSeed);
    }
  }

  return sanitizeScenarioId(goalSeed.slice(0, 48), goalSeed);
}

function parseInitialInventory(rawInv, entityCount) {
  if (rawInv === undefined || rawInv === null) {
    return [];
  }

  const out = [];

  if (Array.isArray(rawInv)) {
    rawInv.forEach((entry, idx) => {
      if (typeof entry === 'string') {
        const item = normalizeMcItemName(entry);
        if (!item) {
          throw new Error(`MINDCraft initial_inventory[${idx}] string must be non-empty`);
        }
        out.push({ item, count: 1 });
        return;
      }
      if (!isPlainObject(entry)) {
        throw new Error(`MINDCraft initial_inventory[${idx}] must be a string or plain object`);
      }
      const rawItem = entry.item ?? entry.name;
      if (!isNonEmptyString(rawItem)) {
        throw new Error(`MINDCraft initial_inventory[${idx}].item must be a non-empty string`);
      }
      const item = normalizeMcItemName(rawItem);
      if (!item) {
        throw new Error(`MINDCraft initial_inventory[${idx}].item normalized to empty string`);
      }
      const rawCount = entry.count ?? entry.amount;
      const count = assertPositiveCount(rawCount, `MINDCraft initial_inventory[${idx}].count`);
      const normalized = { item, count };

      if (entry.entityIndex !== undefined) {
        if (!Number.isSafeInteger(entry.entityIndex) || entry.entityIndex < 0 || entry.entityIndex >= entityCount) {
          throw new Error(
            `MINDCraft initial_inventory[${idx}].entityIndex must be in [0, ${entityCount - 1}]`,
          );
        }
        normalized.entityIndex = entry.entityIndex;
      }
      out.push(normalized);
    });
    return out;
  }

  if (isPlainObject(rawInv)) {
    for (const [rawKey, rawCount] of Object.entries(rawInv)) {
      const item = normalizeMcItemName(rawKey);
      if (!item) {
        throw new Error('MINDCraft initial_inventory map contains an empty item key');
      }
      const count = assertPositiveCount(rawCount, `MINDCraft initial_inventory["${rawKey}"]`);
      out.push({ item, count });
    }
    return out;
  }

  throw new Error('MINDCraft initial_inventory must be an { item: count } object map or array');
}

function parseTargetEntries(rawTarget) {
  if (typeof rawTarget === 'string') {
    const item = normalizeMcItemName(rawTarget);
    if (!item) {
      throw new Error('MINDCraft target string must be non-empty');
    }
    return [{ item, count: 1, raw: rawTarget.trim() }];
  }

  if (Array.isArray(rawTarget)) {
    if (rawTarget.length === 0) {
      throw new Error('MINDCraft target array must not be empty');
    }
    const entries = [];
    rawTarget.forEach((entry, idx) => {
      if (typeof entry === 'string') {
        const item = normalizeMcItemName(entry);
        if (!item) {
          throw new Error(`MINDCraft target[${idx}] string must be non-empty`);
        }
        entries.push({ item, count: 1, raw: entry.trim() });
        return;
      }
      if (!isPlainObject(entry)) {
        throw new Error(`MINDCraft target[${idx}] must be a string or plain object`);
      }
      if ('item' in entry || 'name' in entry) {
        const rawItem = entry.item ?? entry.name;
        if (!isNonEmptyString(rawItem)) {
          throw new Error(`MINDCraft target[${idx}].item must be a non-empty string`);
        }
        const item = normalizeMcItemName(rawItem);
        if (!item) {
          throw new Error(`MINDCraft target[${idx}].item normalized to empty string`);
        }
        const rawCount = entry.count === undefined && entry.amount === undefined ? 1 : (entry.count ?? entry.amount);
        const count = assertPositiveCount(rawCount, `MINDCraft target[${idx}].count`);
        entries.push({ item, count, raw: rawItem.trim() });
        return;
      }
      const mapEntries = Object.entries(entry);
      if (mapEntries.length === 0) {
        throw new Error(`MINDCraft target[${idx}] map must not be empty`);
      }
      for (const [rawKey, rawVal] of mapEntries) {
        const item = normalizeMcItemName(rawKey);
        if (!item) {
          throw new Error(`MINDCraft target[${idx}] contains an empty item key`);
        }
        const count = assertPositiveCount(rawVal, `MINDCraft target[${idx}]["${rawKey}"]`);
        entries.push({ item, count, raw: rawKey.trim() });
      }
    });
    return entries;
  }

  if (isPlainObject(rawTarget)) {
    if ('item' in rawTarget || 'name' in rawTarget) {
      const rawItem = rawTarget.item ?? rawTarget.name;
      if (!isNonEmptyString(rawItem)) {
        throw new Error('MINDCraft target.item must be a non-empty string');
      }
      const item = normalizeMcItemName(rawItem);
      if (!item) {
        throw new Error('MINDCraft target.item normalized to empty string');
      }
      const rawCount =
        rawTarget.count === undefined && rawTarget.amount === undefined
          ? 1
          : (rawTarget.count ?? rawTarget.amount);
      const count = assertPositiveCount(rawCount, 'MINDCraft target.count');
      return [{ item, count, raw: rawItem.trim() }];
    }
    const mapEntries = Object.entries(rawTarget);
    if (mapEntries.length === 0) {
      throw new Error('MINDCraft target map must not be empty');
    }
    return mapEntries.map(([rawKey, rawVal]) => {
      const item = normalizeMcItemName(rawKey);
      if (!item) {
        throw new Error('MINDCraft target map contains an empty item key');
      }
      const count = assertPositiveCount(rawVal, `MINDCraft target["${rawKey}"]`);
      return { item, count, raw: rawKey.trim() };
    });
  }

  throw new Error('MINDCraft target must be a non-empty string, { item: count } object, or array');
}

function buildMindcraftMilestones(rawTask, taskType, goalOrPrompt, entityCount) {
  if (Array.isArray(rawTask.milestones) && rawTask.milestones.length > 0) {
    return rawTask.milestones;
  }

  const hasTarget = rawTask.target !== undefined && rawTask.target !== null;

  if (taskType === 'construction') {
    if (!hasTarget) {
      return [
        {
          id: 'M1',
          title: `Complete construction: ${goalOrPrompt.slice(0, 80)}`,
          kind: 'structure_shelter',
          params: { requireRoof: true },
          weight: 100,
          optional: false,
          dependsOn: [],
          entityScope: 'any',
        },
      ];
    }
    if (typeof rawTask.target === 'string') {
      const targetName = normalizeMcItemName(rawTask.target);
      if (!targetName) {
        throw new Error('MINDCraft construction target string must be non-empty');
      }
      return [
        {
          id: 'M1',
          title: `Construct ${targetName}`,
          kind: 'structure_shelter',
          params: { targetName, requireRoof: true },
          weight: 100,
          optional: false,
          dependsOn: [],
          entityScope: 'any',
        },
      ];
    }
    const entries = parseTargetEntries(rawTask.target);
    return entries.map((entry, idx) => ({
      id: `M${idx + 1}`,
      title: `Place ${entry.item} x${entry.count}`,
      kind: 'world_blocks_count',
      params: {
        blocks: [entry.item],
        block: entry.item,
        minCount: entry.count,
        radius: 32,
      },
      weight: 1,
      optional: false,
      dependsOn: [],
      entityScope: 'any',
    }));
  }

  if (taskType === 'multiagent' && !hasTarget) {
    return [
      {
        id: 'M1',
        title: `Complete multi-agent objective: ${goalOrPrompt.slice(0, 80)}`,
        kind: 'custom_event',
        params: {
          event: 'mindcraft_multiagent_goal',
          bots: entityCount,
        },
        weight: 100,
        optional: false,
        dependsOn: [],
        entityScope: 'any',
      },
    ];
  }

  if (!hasTarget) {
    throw new Error(`MINDCraft ${taskType} task requires a valid "target" field`);
  }

  const entries = parseTargetEntries(rawTask.target);
  const verb = taskType === 'cooking' ? 'Cook' : 'Obtain';
  return entries.map((entry, idx) => ({
    id: `M${idx + 1}`,
    title: `${verb} ${entry.item} x${entry.count}`,
    kind: 'inventory_has',
    params: {
      items: [{ item: entry.item, count: entry.count }],
      item: entry.item,
      count: entry.count,
      mode: 'all',
    },
    weight: 1,
    optional: false,
    dependsOn: [],
    entityScope: 'any',
  }));
}

function resolveWallClockMs(rawTask) {
  if (rawTask.timeoutMs !== undefined) {
    if (typeof rawTask.timeoutMs !== 'number' || !Number.isFinite(rawTask.timeoutMs) || rawTask.timeoutMs <= 0) {
      throw new Error(`MINDCraft timeoutMs must be a finite positive number, got ${String(rawTask.timeoutMs)}`);
    }
    return Math.round(rawTask.timeoutMs);
  }
  if (rawTask.timeout !== undefined) {
    if (typeof rawTask.timeout !== 'number' || !Number.isFinite(rawTask.timeout) || rawTask.timeout <= 0) {
      throw new Error(`MINDCraft timeout must be a finite positive number, got ${String(rawTask.timeout)}`);
    }
    return rawTask.timeout <= 86_400 ? Math.round(rawTask.timeout * 1000) : Math.round(rawTask.timeout);
  }
  return DEFAULT_BUDGETS.wallClockMs;
}

function parseStringArrayField(rawVal, fieldName) {
  if (rawVal === undefined) return [];
  if (!Array.isArray(rawVal) || !rawVal.every((item) => isNonEmptyString(item))) {
    throw new Error(`MINDCraft ${fieldName} must be an array of non-empty strings`);
  }
  return rawVal.map((item) => item.trim());
}

/**
 * Convert a community MINDCraft / MineCollab task JSON object into a normalized ScenarioSpec.
 * Throws a descriptive Error if input fields or resulting ScenarioSpec fail validation.
 *
 * @param {unknown} rawTask
 * @param {{ id?: string, fallbackId?: string, track?: string, tier?: string, source?: string, tags?: string[] }} [options]
 */
export function convertMindcraftTask(rawTask, options = {}) {
  if (!isPlainObject(rawTask)) {
    throw new TypeError('MINDCraft task must be a plain object');
  }
  if (!isPlainObject(options)) {
    throw new TypeError('convertMindcraftTask options must be a plain object');
  }

  if (rawTask.goal !== undefined && typeof rawTask.goal !== 'string') {
    throw new Error('MINDCraft goal must be a string when provided');
  }
  if (rawTask.prompt !== undefined && typeof rawTask.prompt !== 'string') {
    throw new Error('MINDCraft prompt must be a string when provided');
  }

  const goalText = typeof rawTask.goal === 'string' ? rawTask.goal.trim() : '';
  const promptText = typeof rawTask.prompt === 'string' ? rawTask.prompt.trim() : '';
  if (goalText === '' && promptText === '') {
    throw new Error('MINDCraft task must define a non-empty "goal" or "prompt" string');
  }

  const rawType = rawTask.type;
  if (rawType !== undefined && !isNonEmptyString(rawType)) {
    throw new Error('MINDCraft type must be a non-empty string when provided');
  }
  const taskType = rawType === undefined ? 'crafting' : rawType.trim().toLowerCase();

  const rawBots = rawTask.number_of_bots ?? rawTask.numberOfBots ?? rawTask.entityCount ?? 1;
  if (rawBots !== 1 && rawBots !== 2) {
    throw new Error(`MINDCraft number_of_bots must be 1 or 2, got ${String(rawBots)}`);
  }
  const entityCount = rawBots;

  const id = resolveScenarioId(rawTask, options, goalText || promptText);
  const blockedActions = parseStringArrayField(
    rawTask.blocked_actions ?? rawTask.blockedActions,
    'blocked_actions',
  );
  const rawSetupCommands = parseStringArrayField(
    rawTask.commands ?? rawTask.setup_commands ?? rawTask.setupCommands,
    'commands',
  );
  const setupCommands = rawSetupCommands.map((cmd) =>
    validateSafeSetupCommand(cmd, { allowUnsafe: options.allowUnsafeSetupCommands === true }),
  );

  let prompt = promptText !== '' ? promptText : goalText;
  if (promptText !== '' && goalText !== '' && !promptText.includes(goalText)) {
    prompt = `${promptText}\nGoal: ${goalText}`;
  }
  if (blockedActions.length > 0) {
    prompt = `${prompt}\nDisallowed actions: ${blockedActions.join(', ')}`;
  }

  const initialInventory = parseInitialInventory(
    rawTask.initial_inventory ?? rawTask.initialInventory,
    entityCount,
  );
  const milestones = buildMindcraftMilestones(rawTask, taskType, goalText || promptText, entityCount);
  const wallClockMs = resolveWallClockMs(rawTask);

  const track = options.track ?? 'track-b';
  const tier = options.tier ?? 'benchmark';
  const source = options.source ?? (isNonEmptyString(rawTask.source) ? rawTask.source.trim() : 'MINDCraft / MineCollab');

  const titleCandidate = [rawTask.title, rawTask.name, goalText, promptText].find((v) => isNonEmptyString(v));
  const title = titleCandidate.trim();
  const description = isNonEmptyString(rawTask.description)
    ? rawTask.description.trim()
    : `Imported MINDCraft (${taskType}) task: ${goalText || promptText}`;

  const defaultConfigs = entityCount === 2 ? DEFAULT_COOP_BOT_CONFIGS : [DEFAULT_SINGLE_BOT_CONFIG];
  const entityConfigs = rawTask.entity_configs ?? rawTask.entityConfigs ?? defaultConfigs.map((cfg) => ({
    username: cfg.username,
    displayName: cfg.displayName,
    persona: { ...cfg.persona },
  }));

  const rawBudgets = isPlainObject(rawTask.budgets) ? rawTask.budgets : {};
  const budgets = {
    ...DEFAULT_BUDGETS,
    ...rawBudgets,
    wallClockMs,
  };

  const extraTags = parseStringArrayField(rawTask.tags, 'tags');
  const optionTags = parseStringArrayField(options.tags, 'options.tags');
  const tags = [...new Set([
    'track-b',
    'mindcraft',
    taskType,
    ...(entityCount === 2 ? ['multiagent'] : []),
    ...(blockedActions.length > 0 ? ['blocked-actions'] : []),
    ...extraTags,
    ...optionTags,
  ])];

  const candidate = {
    schemaVersion: SCHEMA_VERSION,
    id,
    track,
    tier,
    title,
    description,
    source,
    prompt,
    entityCount,
    playerName: rawTask.player_name ?? rawTask.playerName ?? null,
    playerScript: rawTask.player_script ?? rawTask.playerScript ?? [],
    entityConfigs,
    worldSetup: {
      timeOfDay: rawTask.time_of_day ?? rawTask.timeOfDay ?? 'day',
      weather: rawTask.weather ?? 'clear',
      difficulty: rawTask.difficulty ?? 'normal',
      clearInventory: rawTask.clear_inventory ?? rawTask.clearInventory ?? true,
      initialInventory,
      spawnPos: rawTask.spawn_pos ?? rawTask.spawnPos ?? null,
      setupCommands,
      protectedZones: rawTask.protected_zones ?? rawTask.protectedZones ?? [],
    },
    milestones,
    worldHygieneChecks: rawTask.world_hygiene_checks ?? rawTask.worldHygieneChecks ?? ['abandoned_utility_blocks'],
    budgets,
    spectatorHints: {
      ...DEFAULT_SPECTATOR_HINTS,
      anchorOffset: { ...DEFAULT_SPECTATOR_HINTS.anchorOffset },
      ...(isPlainObject(rawTask.spectatorHints) ? rawTask.spectatorHints : {}),
      actionBarPrefix:
        (isPlainObject(rawTask.spectatorHints) && isNonEmptyString(rawTask.spectatorHints.actionBarPrefix))
          ? rawTask.spectatorHints.actionBarPrefix
          : `[L5 ${id}]`,
    },
    tags,
  };

  const validated = validateScenarioSpec(candidate);
  if (!validated.ok) {
    throw new Error(`Invalid converted MINDCraft ScenarioSpec (${id}): ${validated.errors.join('; ')}`);
  }
  return validated.normalized;
}

function readJsonFile(filePath, kindLabel) {
  let rawText;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read ${kindLabel} at ${filePath}: ${err.message}`);
  }
  try {
    return JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Invalid JSON in ${kindLabel} at ${filePath}: ${err.message}`);
  }
}

function isSingleMindcraftTaskObject(obj) {
  const singleTaskKeys = [
    'goal',
    'prompt',
    'target',
    'initial_inventory',
    'initialInventory',
    'number_of_bots',
    'numberOfBots',
    'timeout',
    'timeoutMs',
    'milestones',
  ];
  return singleTaskKeys.some((key) => key in obj);
}

/**
 * Load a MINDCraft / MineCollab JSON file containing a single task object,
 * an array of tasks, or a map of named tasks `{ [taskName]: taskObj }`.
 * Always returns an array of validated ScenarioSpec objects.
 *
 * @param {string} filePath
 * @param {{ id?: string, fallbackId?: string, track?: string, tier?: string, source?: string, tags?: string[] }} [options]
 */
export function loadMindcraftFile(filePath, options = {}) {
  if (!isNonEmptyString(filePath)) {
    throw new TypeError('loadMindcraftFile filePath must be a non-empty string');
  }
  const absPath = path.resolve(filePath);
  const parsed = readJsonFile(absPath, 'MINDCraft task file');
  const baseSlug = sanitizeScenarioId(path.basename(absPath, path.extname(absPath)), absPath);

  let rawSpecs = null;
  if (Array.isArray(parsed)) {
    rawSpecs = parsed.map((entry, idx) =>
      convertMindcraftTask(entry, {
        ...options,
        fallbackId: `${baseSlug}-${idx + 1}`,
      }),
    );
  } else if (isPlainObject(parsed)) {
    if (isSingleMindcraftTaskObject(parsed)) {
      return [
        convertMindcraftTask(parsed, {
          ...options,
          fallbackId: options.fallbackId ?? baseSlug,
        }),
      ];
    }
    rawSpecs = Object.entries(parsed).map(([taskKey, taskBody]) =>
      convertMindcraftTask(taskBody, {
        ...options,
        fallbackId: taskKey,
      }),
    );
  }

  if (rawSpecs !== null) {
    const seenIds = new Set();
    return rawSpecs.map((spec) => {
      let uniqueId = spec.id;
      let suffix = 2;
      while (seenIds.has(uniqueId)) {
        uniqueId = `${spec.id}-${suffix}`;
        suffix += 1;
      }
      seenIds.add(uniqueId);
      if (uniqueId === spec.id) return spec;
      const defaultPrefix = `[L5 ${spec.id}]`;
      const nextPrefix =
        spec.spectatorHints?.actionBarPrefix === defaultPrefix
          ? `[L5 ${uniqueId}]`
          : spec.spectatorHints?.actionBarPrefix;
      return {
        ...spec,
        id: uniqueId,
        spectatorHints: {
          ...spec.spectatorHints,
          ...(nextPrefix !== undefined ? { actionBarPrefix: nextPrefix } : {}),
        },
      };
    });
  }

  throw new Error(
    `MINDCraft file ${absPath} must contain a task object, array of tasks, or map of named tasks`,
  );
}

function assertRootDirExists(rootDir) {
  if (!isNonEmptyString(rootDir)) {
    throw new TypeError('rootDir must be a non-empty string');
  }
  const resolved = path.resolve(rootDir);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new Error(`Scenarios root directory does not exist: ${resolved}`);
  }
  return resolved;
}

function loadValidatedScenarioFile(filePath, expectedTrack = null) {
  const parsed = readJsonFile(filePath, 'scenario file');
  const res = validateScenarioSpec(parsed);
  if (!res.ok) {
    throw new Error(`Invalid scenario spec in ${filePath}: ${res.errors.join('; ')}`);
  }
  if (expectedTrack !== null && res.normalized.track !== expectedTrack) {
    throw new Error(
      `Scenario ${res.normalized.id} in ${filePath} declares track "${res.normalized.track}" inside "${expectedTrack}" directory`,
    );
  }
  return res.normalized;
}

function listTrackScenarioFiles(rootDir, track) {
  const trackDir = path.join(rootDir, track);
  if (!existsSync(trackDir)) {
    return [];
  }
  if (!statSync(trackDir).isDirectory()) {
    throw new Error(`Track path is not a directory: ${trackDir}`);
  }
  return readdirSync(trackDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.json'))
    .map((entry) => path.join(trackDir, entry.name))
    .sort((a, b) => a.localeCompare(b, 'en'));
}

function compareScenarios(a, b) {
  const trackOrder = a.track.localeCompare(b.track, 'en');
  if (trackOrder !== 0) return trackOrder;
  return a.id.localeCompare(b.id, 'en', { numeric: true });
}

/**
 * Load, validate, filter, and sort ScenarioSpec objects from `rootDir`.
 *
 * @param {{ rootDir?: string, track?: 'track-a' | 'track-b', tier?: string }} [options]
 */
export function listScenarios(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('listScenarios options must be a plain object');
  }
  const rootDir = assertRootDirExists(options.rootDir ?? SCENARIOS_ROOT);

  if (options.track !== undefined && !TRACK_IDS.includes(options.track)) {
    throw new Error(`Invalid track "${String(options.track)}"; expected one of: ${TRACK_IDS.join(', ')}`);
  }
  if (options.tier !== undefined && !TIERS.includes(options.tier)) {
    throw new Error(`Invalid tier "${String(options.tier)}"; expected one of: ${TIERS.join(', ')}`);
  }

  const tracksToScan = options.track !== undefined ? [options.track] : TRACK_IDS;
  const seenIds = new Map();
  const scenarios = [];

  for (const track of tracksToScan) {
    for (const filePath of listTrackScenarioFiles(rootDir, track)) {
      const spec = loadValidatedScenarioFile(filePath, track);
      if (seenIds.has(spec.id)) {
        throw new Error(`Duplicate scenario id "${spec.id}" in ${filePath} and ${seenIds.get(spec.id)}`);
      }
      seenIds.set(spec.id, filePath);
      if (options.tier === undefined || spec.tier === options.tier) {
        scenarios.push(spec);
      }
    }
  }

  return scenarios.sort(compareScenarios);
}

/**
 * Load and validate a single scenario by ID across track-a and track-b.
 * Throws a descriptive Error if not found or invalid.
 *
 * @param {string} id
 * @param {{ rootDir?: string }} [options]
 */
export function loadScenarioById(id, options = {}) {
  if (!isNonEmptyString(id)) {
    throw new TypeError('Scenario id must be a non-empty string');
  }
  if (!isPlainObject(options)) {
    throw new TypeError('loadScenarioById options must be a plain object');
  }

  const targetId = id.trim();
  const rootDir = assertRootDirExists(options.rootDir ?? SCENARIOS_ROOT);

  for (const track of TRACK_IDS) {
    const directPath = path.join(rootDir, track, `${targetId}.json`);
    if (existsSync(directPath) && statSync(directPath).isFile()) {
      const spec = loadValidatedScenarioFile(directPath, track);
      if (spec.id === targetId) {
        return spec;
      }
    }
  }

  const all = listScenarios({ rootDir });
  const match = all.find((spec) => spec.id === targetId);
  if (!match) {
    throw new Error(`Scenario not found: ${targetId} (searched in ${rootDir})`);
  }
  return match;
}

/**
 * Load and validate all scenarios belonging to a given track (`track-a` or `track-b`).
 *
 * @param {'track-a' | 'track-b'} track
 * @param {{ rootDir?: string }} [options]
 */
export function loadScenariosByTrack(track, options = {}) {
  if (!isNonEmptyString(track) || !TRACK_IDS.includes(track)) {
    throw new Error(`Invalid track "${String(track)}"; expected one of: ${TRACK_IDS.join(', ')}`);
  }
  if (!isPlainObject(options)) {
    throw new TypeError('loadScenariosByTrack options must be a plain object');
  }
  return listScenarios({ rootDir: options.rootDir ?? SCENARIOS_ROOT, track });
}
