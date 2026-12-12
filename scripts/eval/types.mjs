/**
 * Shared contracts, schema validators, and secret redaction helpers for
 * `@wisp/plugin-minecraft` L5 goal-driven evaluation.
 *
 * Frozen in Wave 0 so Wave 1/2 modules operate against a single source of truth.
 */

import { randomBytes } from 'node:crypto';

export const SCHEMA_VERSION = 1;

export const TRACK_IDS = Object.freeze(['track-a', 'track-b']);

export const TIERS = Object.freeze(['tier-1', 'tier-2', 'tier-3', 'tier-4', 'benchmark']);

export const MILESTONE_KINDS = Object.freeze([
  'inventory_has',
  'equipped',
  'advancement',
  'dimension',
  'near_block',
  'entity_alive_nights',
  'structure_shelter',
  'world_blocks_count',
  'exploration_radius',
  'custom_event',
]);

export const HYGIENE_CHECK_KINDS = Object.freeze([
  'floating_tree_stumps',
  'abandoned_utility_blocks',
  'broken_protected_zone',
  'v1_memory_leak',
]);

export const FLIGHT_EVENT_TYPES = Object.freeze([
  'run.start',
  'run.end',
  'llm.turn',
  'llm.thought',
  'tool.call',
  'tool.result',
  'bot.move_snapshot',
  'bot.inventory_delta',
  'bot.death',
  'milestone.reached',
  'hygiene.report',
  'blackbox.dump',
  'breaker.triggered',
  'spectator.sync',
  'control.snapshot',
]);

export const TERMINATION_REASONS = Object.freeze([
  'completed',
  'breaker_wall_clock',
  'breaker_token_budget',
  'breaker_request_budget',
  'breaker_stagnation',
  'breaker_consecutive_failure',
  'kernel_error',
  'referee_error',
  'user_abort',
  'dry_run',
]);

export const DEFAULT_BUDGETS = Object.freeze({
  wallClockMs: 30 * 60_000,
  maxTokens: 300_000,
  maxRequests: 250,
  stagnationTurns: 12,
  stagnationWindowMs: 4 * 60_000,
  stagnationMoveRadius: 3,
  maxConsecutiveSameFailure: 6,
});

export const DEFAULT_SPECTATOR_HINTS = Object.freeze({
  followMode: 'auto',
  reanchorDistance: 48,
  idleBeforeReanchorMs: 5_000,
  actionBarPrefix: '[L5]',
  anchorOffset: Object.freeze({ x: 0, y: 6, z: -8 }),
});

export const MC_PLAYER_NAME_RE = /^[A-Za-z0-9_]{3,16}$/;

export const ALLOWED_SETUP_COMMAND_VERBS = Object.freeze([
  'advancement',
  'attribute',
  'clear',
  'clone',
  'difficulty',
  'effect',
  'experience',
  'fill',
  'gamemode',
  'gamerule',
  'give',
  'locate',
  'setblock',
  'setworldspawn',
  'spawnpoint',
  'spreadplayers',
  'summon',
  'teleport',
  'time',
  'title',
  'tp',
  'weather',
  'xp',
]);

const ALLOWED_SETUP_VERB_SET = new Set(ALLOWED_SETUP_COMMAND_VERBS);

/**
 * Sanitize an OP setup command and enforce the world-setup command verb allowlist
 * unless `allowUnsafe === true`.
 * @param {unknown} rawCmd
 * @param {{ allowUnsafe?: boolean }} [options={}]
 * @returns {string}
 */
export function validateSafeSetupCommand(rawCmd, { allowUnsafe = false } = {}) {
  if (typeof rawCmd !== 'string') {
    throw new TypeError('OP setup command must be a string');
  }
  const clean = rawCmd
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .replace(/^\/+/, '')
    .trim();
  if (clean === '') {
    throw new Error('OP setup command must not be empty after sanitization');
  }
  const verbMatch = /^([A-Za-z][A-Za-z0-9_-]*)(?:\s|$)/.exec(clean);
  if (!verbMatch) {
    throw new Error(`Invalid OP setup command syntax: ${JSON.stringify(clean)}`);
  }
  const verb = verbMatch[1].toLowerCase();
  if (!allowUnsafe && !ALLOWED_SETUP_VERB_SET.has(verb)) {
    throw new Error(
      `Disallowed OP setup command "/${verb}" (allowed: ${ALLOWED_SETUP_COMMAND_VERBS.join(', ')}; pass --allow-unsafe-setup-commands to override)`,
    );
  }
  return `/${clean}`;
}

const SCENARIO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const SENSITIVE_KEY_RE =
  /^(?:.*(?:secret|password|passphrase|api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|bearer[_-]?token|private[_-]?key|control[_-]?token|authorization|x[_-]?api[_-]?key).*|token)$/i;
const SAFE_TOKEN_METRIC_KEY_RE =
  /^(?:inputTokens|outputTokens|totalTokens|maxTokens|promptTokens|completionTokens|reservedInputTokens|reservedOutputTokens|cachedTokens|tokensPerHour)$/i;

/**
 * Returns true if value is a non-null plain object (not an Array).
 * @param {unknown} v
 * @returns {v is Record<string, unknown>}
 */
export function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== '';
}

function isFinitePositive(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function isFiniteNonNeg(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function isNonNegInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/**
 * Validate and normalize a single milestone rule.
 * @param {unknown} rule
 * @param {number} [index=0]
 */
export function validateMilestoneRule(rule, index = 0) {
  const errors = [];
  const prefix = `milestones[${index}]`;

  if (!isPlainObject(rule)) {
    return { ok: false, errors: [`${prefix} must be a plain object`], normalized: null };
  }

  if (!isNonEmptyString(rule.id)) {
    errors.push(`${prefix}.id must be a non-empty string`);
  }
  if (!isNonEmptyString(rule.title)) {
    errors.push(`${prefix}.title must be a non-empty string`);
  }
  if (typeof rule.kind !== 'string' || !MILESTONE_KINDS.includes(rule.kind)) {
    errors.push(`${prefix}.kind must be one of: ${MILESTONE_KINDS.join(', ')}`);
  }

  let params = {};
  if (rule.params !== undefined) {
    if (!isPlainObject(rule.params)) {
      errors.push(`${prefix}.params must be a plain object`);
    } else {
      params = { ...rule.params };
    }
  }

  let weight = 1;
  if (rule.weight !== undefined) {
    if (!isFinitePositive(rule.weight)) {
      errors.push(`${prefix}.weight must be a finite positive number`);
    } else {
      weight = rule.weight;
    }
  }

  let optional = false;
  if (rule.optional !== undefined) {
    if (typeof rule.optional !== 'boolean') {
      errors.push(`${prefix}.optional must be a boolean`);
    } else {
      optional = rule.optional;
    }
  }

  let dependsOn = [];
  if (rule.dependsOn !== undefined) {
    if (!Array.isArray(rule.dependsOn) || !rule.dependsOn.every((d) => isNonEmptyString(d))) {
      errors.push(`${prefix}.dependsOn must be an array of non-empty strings`);
    } else {
      dependsOn = rule.dependsOn.map((d) => d.trim());
    }
  }

  let entityScope = 'any';
  if (rule.entityScope !== undefined) {
    if (
      rule.entityScope !== 'any' &&
      rule.entityScope !== 'all' &&
      rule.entityScope !== 'entity-1' &&
      rule.entityScope !== 'entity-2'
    ) {
      errors.push(`${prefix}.entityScope must be one of: any, all, entity-1, entity-2`);
    } else {
      entityScope = rule.entityScope;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, normalized: null };
  }

  return {
    ok: true,
    errors: [],
    normalized: {
      id: rule.id.trim(),
      title: rule.title.trim(),
      kind: rule.kind,
      params,
      weight,
      optional,
      dependsOn,
      entityScope,
    },
  };
}

/**
 * Validate and normalize a world hygiene check specification.
 * @param {unknown} check
 * @param {number} [index=0]
 */
export function validateHygieneCheck(check, index = 0) {
  const errors = [];
  const prefix = `worldHygieneChecks[${index}]`;

  const raw = typeof check === 'string' ? { kind: check } : check;
  if (!isPlainObject(raw)) {
    return { ok: false, errors: [`${prefix} must be a string or plain object`], normalized: null };
  }

  if (typeof raw.kind !== 'string' || !HYGIENE_CHECK_KINDS.includes(raw.kind)) {
    errors.push(`${prefix}.kind must be one of: ${HYGIENE_CHECK_KINDS.join(', ')}`);
  }

  let penalty = 5;
  if (raw.penalty !== undefined) {
    if (!isFiniteNonNeg(raw.penalty)) {
      errors.push(`${prefix}.penalty must be a finite non-negative number`);
    } else {
      penalty = raw.penalty;
    }
  }

  let params = {};
  if (raw.params !== undefined) {
    if (!isPlainObject(raw.params)) {
      errors.push(`${prefix}.params must be a plain object`);
    } else {
      params = { ...raw.params };
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, normalized: null };
  }

  return {
    ok: true,
    errors: [],
    normalized: {
      kind: raw.kind,
      penalty,
      params,
    },
  };
}

/**
 * Validate and normalize execution budgets.
 * @param {unknown} budgets
 */
export function validateBudgetSpec(budgets) {
  if (budgets === undefined) {
    return { ok: true, errors: [], normalized: { ...DEFAULT_BUDGETS } };
  }
  if (!isPlainObject(budgets)) {
    return { ok: false, errors: ['budgets must be a plain object'], normalized: null };
  }

  const errors = [];
  const normalized = { ...DEFAULT_BUDGETS };

  const positiveFields = [
    'wallClockMs',
    'maxTokens',
    'maxRequests',
    'stagnationTurns',
    'stagnationWindowMs',
    'stagnationMoveRadius',
    'maxConsecutiveSameFailure',
  ];

  for (const field of positiveFields) {
    if (budgets[field] !== undefined) {
      if (!isFinitePositive(budgets[field])) {
        errors.push(`budgets.${field} must be a finite positive number`);
      } else {
        normalized[field] = budgets[field];
      }
    }
  }

  return errors.length > 0
    ? { ok: false, errors, normalized: null }
    : { ok: true, errors: [], normalized };
}

/**
 * Validate and normalize MC client spectator hints.
 * @param {unknown} hints
 */
export function validateSpectatorHints(hints) {
  if (hints === undefined) {
    return {
      ok: true,
      errors: [],
      normalized: {
        ...DEFAULT_SPECTATOR_HINTS,
        anchorOffset: { ...DEFAULT_SPECTATOR_HINTS.anchorOffset },
      },
    };
  }
  if (!isPlainObject(hints)) {
    return { ok: false, errors: ['spectatorHints must be a plain object'], normalized: null };
  }

  const errors = [];
  const normalized = {
    ...DEFAULT_SPECTATOR_HINTS,
    anchorOffset: { ...DEFAULT_SPECTATOR_HINTS.anchorOffset },
  };

  if (hints.followMode !== undefined) {
    if (hints.followMode !== 'auto' && hints.followMode !== 'manual') {
      errors.push('spectatorHints.followMode must be "auto" or "manual"');
    } else {
      normalized.followMode = hints.followMode;
    }
  }

  if (hints.reanchorDistance !== undefined) {
    if (!isFinitePositive(hints.reanchorDistance)) {
      errors.push('spectatorHints.reanchorDistance must be a finite positive number');
    } else {
      normalized.reanchorDistance = hints.reanchorDistance;
    }
  }

  if (hints.idleBeforeReanchorMs !== undefined) {
    if (!isFiniteNonNeg(hints.idleBeforeReanchorMs)) {
      errors.push('spectatorHints.idleBeforeReanchorMs must be a finite non-negative number');
    } else {
      normalized.idleBeforeReanchorMs = hints.idleBeforeReanchorMs;
    }
  }

  if (hints.actionBarPrefix !== undefined) {
    if (typeof hints.actionBarPrefix !== 'string') {
      errors.push('spectatorHints.actionBarPrefix must be a string');
    } else {
      normalized.actionBarPrefix = hints.actionBarPrefix;
    }
  }

  if (hints.anchorOffset !== undefined) {
    if (!isPlainObject(hints.anchorOffset)) {
      errors.push('spectatorHints.anchorOffset must be a plain object');
    } else {
      const { x, y, z } = hints.anchorOffset;
      if (
        typeof x !== 'number' ||
        !Number.isFinite(x) ||
        typeof y !== 'number' ||
        !Number.isFinite(y) ||
        typeof z !== 'number' ||
        !Number.isFinite(z)
      ) {
        errors.push('spectatorHints.anchorOffset must have finite numeric x, y, z');
      } else {
        normalized.anchorOffset = { x, y, z };
      }
    }
  }

  return errors.length > 0
    ? { ok: false, errors, normalized: null }
    : { ok: true, errors: [], normalized };
}

function validateWorldSetup(rawSetup, errors) {
  if (rawSetup === undefined) {
    return {
      timeOfDay: null,
      weather: 'clear',
      difficulty: 'normal',
      clearInventory: true,
      initialInventory: [],
      spawnPos: null,
      setupCommands: [],
      protectedZones: [],
    };
  }
  if (!isPlainObject(rawSetup)) {
    errors.push('worldSetup must be a plain object');
    return null;
  }

  const normalized = {
    timeOfDay: null,
    weather: 'clear',
    difficulty: 'normal',
    clearInventory: true,
    initialInventory: [],
    spawnPos: null,
    setupCommands: [],
    protectedZones: [],
  };

  if (rawSetup.timeOfDay !== undefined && rawSetup.timeOfDay !== null) {
    if (typeof rawSetup.timeOfDay === 'number' && Number.isFinite(rawSetup.timeOfDay)) {
      normalized.timeOfDay = rawSetup.timeOfDay;
    } else if (isNonEmptyString(rawSetup.timeOfDay)) {
      normalized.timeOfDay = rawSetup.timeOfDay.trim();
    } else {
      errors.push('worldSetup.timeOfDay must be a finite number, non-empty string, or null');
    }
  }

  if (rawSetup.weather !== undefined) {
    if (!['clear', 'rain', 'thunder'].includes(rawSetup.weather)) {
      errors.push('worldSetup.weather must be clear, rain, or thunder');
    } else {
      normalized.weather = rawSetup.weather;
    }
  }

  if (rawSetup.difficulty !== undefined) {
    if (!['peaceful', 'easy', 'normal', 'hard'].includes(rawSetup.difficulty)) {
      errors.push('worldSetup.difficulty must be peaceful, easy, normal, or hard');
    } else {
      normalized.difficulty = rawSetup.difficulty;
    }
  }

  if (rawSetup.clearInventory !== undefined) {
    if (typeof rawSetup.clearInventory !== 'boolean') {
      errors.push('worldSetup.clearInventory must be a boolean');
    } else {
      normalized.clearInventory = rawSetup.clearInventory;
    }
  }

  if (rawSetup.initialInventory !== undefined) {
    if (!Array.isArray(rawSetup.initialInventory)) {
      errors.push('worldSetup.initialInventory must be an array');
    } else {
      rawSetup.initialInventory.forEach((entry, idx) => {
        if (!isPlainObject(entry) || !isNonEmptyString(entry.item) || !isFinitePositive(entry.count)) {
          errors.push(`worldSetup.initialInventory[${idx}] must have non-empty item and positive count`);
          return;
        }
        const item = { item: entry.item.trim(), count: Math.floor(entry.count) };
        if (entry.entityIndex !== undefined) {
          if (!Number.isSafeInteger(entry.entityIndex) || entry.entityIndex < 0) {
            errors.push(`worldSetup.initialInventory[${idx}].entityIndex must be a non-negative integer`);
          } else {
            item.entityIndex = entry.entityIndex;
          }
        }
        normalized.initialInventory.push(item);
      });
    }
  }

  if (rawSetup.spawnPos !== undefined && rawSetup.spawnPos !== null) {
    if (
      !isPlainObject(rawSetup.spawnPos) ||
      typeof rawSetup.spawnPos.x !== 'number' ||
      !Number.isFinite(rawSetup.spawnPos.x) ||
      typeof rawSetup.spawnPos.y !== 'number' ||
      !Number.isFinite(rawSetup.spawnPos.y) ||
      typeof rawSetup.spawnPos.z !== 'number' ||
      !Number.isFinite(rawSetup.spawnPos.z)
    ) {
      errors.push('worldSetup.spawnPos must have finite numeric x, y, z or be null');
    } else {
      normalized.spawnPos = {
        x: rawSetup.spawnPos.x,
        y: rawSetup.spawnPos.y,
        z: rawSetup.spawnPos.z,
      };
    }
  }

  if (rawSetup.setupCommands !== undefined) {
    if (!Array.isArray(rawSetup.setupCommands) || !rawSetup.setupCommands.every((c) => isNonEmptyString(c))) {
      errors.push('worldSetup.setupCommands must be an array of non-empty strings');
    } else {
      normalized.setupCommands = rawSetup.setupCommands.map((c) => c.trim());
    }
  }

  if (rawSetup.protectedZones !== undefined) {
    if (!Array.isArray(rawSetup.protectedZones)) {
      errors.push('worldSetup.protectedZones must be an array');
    } else {
      rawSetup.protectedZones.forEach((zone, idx) => {
        const isVec3 = (arr) =>
          Array.isArray(arr) &&
          arr.length === 3 &&
          arr.every((n) => typeof n === 'number' && Number.isFinite(n));
        if (!isPlainObject(zone) || !isNonEmptyString(zone.name) || !isVec3(zone.min) || !isVec3(zone.max)) {
          errors.push(`worldSetup.protectedZones[${idx}] must have name, min[3], and max[3]`);
        } else {
          normalized.protectedZones.push({
            name: zone.name.trim(),
            min: [...zone.min],
            max: [...zone.max],
          });
        }
      });
    }
  }

  return normalized;
}

/**
 * Validate and normalize a full ScenarioSpec JSON object.
 * @param {unknown} raw
 */
export function validateScenarioSpec(raw) {
  const errors = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['ScenarioSpec must be a plain object'], normalized: null };
  }

  if (raw.schemaVersion !== undefined && raw.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  }

  if (!isNonEmptyString(raw.id) || !SCENARIO_ID_RE.test(raw.id.trim())) {
    errors.push('id must be a non-empty identifier matching ^[A-Za-z0-9][A-Za-z0-9_.-]*$');
  }
  if (typeof raw.track !== 'string' || !TRACK_IDS.includes(raw.track)) {
    errors.push(`track must be one of: ${TRACK_IDS.join(', ')}`);
  }
  if (typeof raw.tier !== 'string' || !TIERS.includes(raw.tier)) {
    errors.push(`tier must be one of: ${TIERS.join(', ')}`);
  }
  if (!isNonEmptyString(raw.title)) {
    errors.push('title must be a non-empty string');
  }
  if (!isNonEmptyString(raw.prompt)) {
    errors.push('prompt must be a non-empty string');
  }

  const description = raw.description === undefined ? '' : raw.description;
  if (typeof description !== 'string') {
    errors.push('description must be a string');
  }

  const source = raw.source === undefined ? 'internal' : raw.source;
  if (!isNonEmptyString(source)) {
    errors.push('source must be a non-empty string');
  }

  const entityCount = raw.entityCount === undefined ? 1 : raw.entityCount;
  if (entityCount !== 1 && entityCount !== 2) {
    errors.push('entityCount must be 1 or 2');
  }

  let playerName = null;
  if (raw.playerName !== undefined && raw.playerName !== null) {
    if (typeof raw.playerName !== 'string' || !MC_PLAYER_NAME_RE.test(raw.playerName)) {
      errors.push('playerName must be null or a valid Minecraft username (3-16 [A-Za-z0-9_])');
    } else {
      playerName = raw.playerName;
    }
  }

  const playerScript = [];
  if (raw.playerScript !== undefined) {
    if (!Array.isArray(raw.playerScript)) {
      errors.push('playerScript must be an array');
    } else {
      raw.playerScript.forEach((step, idx) => {
        if (!isPlainObject(step) || !isNonEmptyString(step.text)) {
          errors.push(`playerScript[${idx}] must have non-empty text`);
          return;
        }
        const entry = { text: step.text.trim() };
        if (step.atMs !== undefined) {
          if (!isFiniteNonNeg(step.atMs)) {
            errors.push(`playerScript[${idx}].atMs must be a finite non-negative number`);
          } else {
            entry.atMs = step.atMs;
          }
        }
        if (step.afterMilestone !== undefined) {
          if (!isNonEmptyString(step.afterMilestone)) {
            errors.push(`playerScript[${idx}].afterMilestone must be a non-empty string`);
          } else {
            entry.afterMilestone = step.afterMilestone.trim();
          }
        }
        if (step.entityIndex !== undefined) {
          if (!Number.isSafeInteger(step.entityIndex) || step.entityIndex < 0 || step.entityIndex > 1) {
            errors.push(`playerScript[${idx}].entityIndex must be 0 or 1`);
          } else {
            entry.entityIndex = step.entityIndex;
          }
        }
        playerScript.push(entry);
      });
    }
  }

  const entityConfigs = [];
  if (raw.entityConfigs !== undefined) {
    if (!Array.isArray(raw.entityConfigs)) {
      errors.push('entityConfigs must be an array');
    } else {
      raw.entityConfigs.forEach((cfg, idx) => {
        if (!isPlainObject(cfg)) {
          errors.push(`entityConfigs[${idx}] must be a plain object`);
          return;
        }
        const out = {};
        if (cfg.username !== undefined) {
          if (typeof cfg.username !== 'string' || !MC_PLAYER_NAME_RE.test(cfg.username)) {
            errors.push(`entityConfigs[${idx}].username must match ${MC_PLAYER_NAME_RE}`);
          } else {
            out.username = cfg.username;
          }
        }
        if (cfg.displayName !== undefined) {
          if (!isNonEmptyString(cfg.displayName)) {
            errors.push(`entityConfigs[${idx}].displayName must be a non-empty string`);
          } else {
            out.displayName = cfg.displayName.trim();
          }
        }
        if (cfg.persona !== undefined) {
          if (!isPlainObject(cfg.persona)) {
            errors.push(`entityConfigs[${idx}].persona must be a plain object`);
          } else {
            out.persona = { ...cfg.persona };
          }
        }
        entityConfigs.push(out);
      });
    }
  }

  const milestones = [];
  const milestoneIds = new Set();
  if (!Array.isArray(raw.milestones) || raw.milestones.length === 0) {
    errors.push('milestones must be a non-empty array');
  } else {
    raw.milestones.forEach((m, idx) => {
      const res = validateMilestoneRule(m, idx);
      if (!res.ok) {
        errors.push(...res.errors);
        return;
      }
      if (milestoneIds.has(res.normalized.id)) {
        errors.push(`milestones[${idx}].id duplicated: ${res.normalized.id}`);
        return;
      }
      milestoneIds.add(res.normalized.id);
      milestones.push(res.normalized);
    });
    for (const m of milestones) {
      for (const dep of m.dependsOn) {
        if (!milestoneIds.has(dep)) {
          errors.push(`milestone ${m.id} dependsOn unknown milestone: ${dep}`);
        } else if (dep === m.id) {
          errors.push(`milestone ${m.id} cannot depend on itself`);
        }
      }
    }
  }

  const worldHygieneChecks = [];
  if (raw.worldHygieneChecks !== undefined) {
    if (!Array.isArray(raw.worldHygieneChecks)) {
      errors.push('worldHygieneChecks must be an array');
    } else {
      raw.worldHygieneChecks.forEach((chk, idx) => {
        const res = validateHygieneCheck(chk, idx);
        if (!res.ok) {
          errors.push(...res.errors);
        } else {
          worldHygieneChecks.push(res.normalized);
        }
      });
    }
  }

  const worldSetup = validateWorldSetup(raw.worldSetup, errors);

  const budgetRes = validateBudgetSpec(raw.budgets);
  if (!budgetRes.ok) errors.push(...budgetRes.errors);

  const spectatorRes = validateSpectatorHints(raw.spectatorHints);
  if (!spectatorRes.ok) errors.push(...spectatorRes.errors);

  let tags = [];
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags) || !raw.tags.every((t) => isNonEmptyString(t))) {
      errors.push('tags must be an array of non-empty strings');
    } else {
      tags = raw.tags.map((t) => t.trim());
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, normalized: null };
  }

  return {
    ok: true,
    errors: [],
    normalized: {
      schemaVersion: SCHEMA_VERSION,
      id: raw.id.trim(),
      track: raw.track,
      tier: raw.tier,
      title: raw.title.trim(),
      description: description.trim(),
      source: source.trim(),
      prompt: raw.prompt.trim(),
      entityCount,
      playerName,
      playerScript,
      entityConfigs,
      worldSetup,
      milestones,
      worldHygieneChecks,
      budgets: budgetRes.normalized,
      spectatorHints: spectatorRes.normalized,
      tags,
    },
  };
}

/**
 * Create and validate a canonical FlightEvent record.
 */
export function createFlightEvent({ tsMs, seq = 0, type, source, entityId = null, payload = {} }) {
  if (typeof tsMs !== 'number' || !Number.isFinite(tsMs)) {
    throw new TypeError(`FlightEvent.tsMs must be a finite number, got ${String(tsMs)}`);
  }
  if (!isNonNegInt(seq)) {
    throw new TypeError(`FlightEvent.seq must be a non-negative safe integer, got ${String(seq)}`);
  }
  if (typeof type !== 'string' || !FLIGHT_EVENT_TYPES.includes(type)) {
    throw new TypeError(`FlightEvent.type invalid: ${String(type)}`);
  }
  if (!isNonEmptyString(source)) {
    throw new TypeError('FlightEvent.source must be a non-empty string');
  }
  if (entityId !== null && typeof entityId !== 'string') {
    throw new TypeError('FlightEvent.entityId must be a string or null');
  }
  if (!isPlainObject(payload)) {
    throw new TypeError('FlightEvent.payload must be a plain object');
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    tsMs,
    seq,
    type,
    source: source.trim(),
    entityId,
    payload,
  };
}

/**
 * Validate a Scorecard JSON output object.
 * @param {unknown} card
 */
export function validateScorecard(card) {
  const errors = [];
  if (!isPlainObject(card)) {
    return { ok: false, errors: ['Scorecard must be a plain object'] };
  }

  if (card.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  }
  if (!isNonEmptyString(card.runId)) errors.push('runId must be a non-empty string');
  if (!isNonEmptyString(card.scenarioId)) errors.push('scenarioId must be a non-empty string');
  if (typeof card.track !== 'string' || !TRACK_IDS.includes(card.track)) {
    errors.push('track invalid');
  }
  if (typeof card.tier !== 'string' || !TIERS.includes(card.tier)) {
    errors.push('tier invalid');
  }
  if (typeof card.passed !== 'boolean') errors.push('passed must be a boolean');
  if (typeof card.partialScore !== 'number' || !Number.isFinite(card.partialScore) || card.partialScore < 0 || card.partialScore > 100) {
    errors.push('partialScore must be in [0, 100]');
  }
  if (typeof card.terminationReason !== 'string' || !TERMINATION_REASONS.includes(card.terminationReason)) {
    errors.push('terminationReason invalid');
  }
  if (typeof card.startedAtMs !== 'number' || !Number.isFinite(card.startedAtMs)) {
    errors.push('startedAtMs must be finite');
  }
  if (typeof card.endedAtMs !== 'number' || !Number.isFinite(card.endedAtMs)) {
    errors.push('endedAtMs must be finite');
  } else if (typeof card.startedAtMs === 'number' && card.endedAtMs < card.startedAtMs) {
    errors.push('endedAtMs must be >= startedAtMs');
  }
  if (!isFiniteNonNeg(card.wallClockMs)) errors.push('wallClockMs must be >= 0');

  if (!isPlainObject(card.tokens)) {
    errors.push('tokens must be a plain object');
  } else {
    for (const k of ['input', 'output', 'total']) {
      if (!isFiniteNonNeg(card.tokens[k])) errors.push(`tokens.${k} must be >= 0`);
    }
  }

  if (!isPlainObject(card.requests)) {
    errors.push('requests must be a plain object');
  } else {
    for (const k of ['total', 'ok', 'failed']) {
      if (!isNonNegInt(card.requests[k])) errors.push(`requests.${k} must be a non-neg integer`);
    }
  }

  if (!isFiniteNonNeg(card.avgTurnMs)) errors.push('avgTurnMs must be >= 0');
  if (!isFiniteNonNeg(card.avgStepsPerTurn)) errors.push('avgStepsPerTurn must be >= 0');
  if (!Array.isArray(card.milestones)) errors.push('milestones must be an array');
  if (!isNonNegInt(card.deaths)) errors.push('deaths must be a non-neg integer');

  if (card.breaker !== null) {
    if (
      !isPlainObject(card.breaker) ||
      typeof card.breaker.triggered !== 'boolean' ||
      typeof card.breaker.reason !== 'string' ||
      typeof card.breaker.detail !== 'string' ||
      typeof card.breaker.tsMs !== 'number'
    ) {
      errors.push('breaker must be null or { triggered, reason, detail, tsMs }');
    }
  }

  if (!isPlainObject(card.hygiene) || !isFiniteNonNeg(card.hygiene.totalPenalty) || !Array.isArray(card.hygiene.findings)) {
    errors.push('hygiene must be { totalPenalty >= 0, findings: [] }');
  }

  if (
    !isPlainObject(card.efficiency) ||
    !isNonNegInt(card.efficiency.totalTurns) ||
    !isNonNegInt(card.efficiency.productiveTurns) ||
    typeof card.efficiency.productiveTurnRatio !== 'number' ||
    !Number.isFinite(card.efficiency.productiveTurnRatio) ||
    card.efficiency.productiveTurnRatio < 0 ||
    card.efficiency.productiveTurnRatio > 1
  ) {
    errors.push('efficiency must be { totalTurns, productiveTurns, productiveTurnRatio in [0, 1] }');
  }

  if (!Array.isArray(card.bottlenecks)) errors.push('bottlenecks must be an array');

  return { ok: errors.length === 0, errors };
}

/**
 * Deduplicate and sort explicit secret strings (min length 4) longest-first
 * so partial sub-secret replacement cannot leak prefixes/suffixes.
 * @param {readonly string[]} [extraSecrets=[]]
 * @returns {string[]}
 */
export function collectSensitiveSecrets(extraSecrets = []) {
  if (!Array.isArray(extraSecrets)) return [];
  const set = new Set();
  for (const item of extraSecrets) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length >= 4 && trimmed !== '[REDACTED]') {
      set.add(trimmed);
    }
  }
  return [...set].sort((a, b) => b.length - a.length);
}

/**
 * Redact known secret literals and common token/API key patterns from text.
 * @param {string} text
 * @param {readonly string[]} [extraSecrets=[]]
 * @returns {string}
 */
export function redactSensitiveText(text, extraSecrets = []) {
  if (typeof text !== 'string' || text === '') return text;
  let out = text;

  const secrets = collectSensitiveSecrets(extraSecrets);
  for (const secret of secrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }

  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  out = out.replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  out = out.replace(
    /((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|wisp[_-]?control[_-]?token|x[_-]?api[_-]?key|authorization)\s*[:=]\s*["']?(?:(?:Bearer|Basic|Token)\s+)?)(\[REDACTED\]|[^\s"',;}\]]+)(["']?)/gi,
    (_, prefix, value, suffix) =>
      value === '[REDACTED]' ? `${prefix}${value}${suffix}` : `${prefix}[REDACTED]${suffix}`,
  );
  out = out.replace(
    /("(?:secret|api[_-]?key|token|controlToken|wispControlToken|password|secretRef|secretValue|accessToken|authToken|authorization|x[_-]?api[_-]?key|bearerToken|privateKey|openai_api_key|anthropic_api_key)"\s*:\s*")([^"]*)(")/gi,
    (_, prefix, value, suffix) => {
      if (value === '[REDACTED]' || value === '') return `${prefix}${value}${suffix}`;
      const authMatch = /^(Bearer|Basic|Token)\s+(.+)$/i.exec(value);
      return authMatch ? `${prefix}${authMatch[1]} [REDACTED]${suffix}` : `${prefix}[REDACTED]${suffix}`;
    },
  );

  return out;
}

/**
 * Deeply clone and redact secrets across any JSON-like structure.
 * @template T
 * @param {T} value
 * @param {readonly string[]} [extraSecrets=[]]
 * @returns {T}
 */
export function redactObject(value, extraSecrets = []) {
  const secrets = collectSensitiveSecrets(extraSecrets);
  const seen = new WeakSet();

  const walk = (node) => {
    if (typeof node === 'string') {
      return redactSensitiveText(node, secrets);
    }
    if (node === null || typeof node !== 'object') {
      return node;
    }
    if (seen.has(node)) {
      return '[Circular]';
    }
    seen.add(node);

    if (Array.isArray(node)) {
      return node.map((item) => walk(item));
    }

    const out = {};
    for (const [key, val] of Object.entries(node)) {
      if (!SAFE_TOKEN_METRIC_KEY_RE.test(key) && SENSITIVE_KEY_RE.test(key)) {
        if (val === null || val === undefined || typeof val === 'boolean') {
          out[key] = val;
        } else if (isPlainObject(val) && 'value' in val) {
          out[key] = { ...walk(val), value: '[REDACTED]' };
        } else {
          out[key] = '[REDACTED]';
        }
      } else {
        out[key] = walk(val);
      }
    }
    return out;
  };

  return walk(value);
}

/**
 * Generate a filesystem-safe unique run ID.
 * @param {string} scenarioId
 * @param {Date} [date=new Date()]
 */
export function formatRunId(scenarioId, date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp =
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
  const cleanId = String(scenarioId || 'eval')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'eval';
  const suffix = randomBytes(2).toString('hex');
  return `${stamp}-${cleanId}-${suffix}`;
}

/**
 * Redact and serialize an object to JSON safely.
 */
export function safeJsonStringify(obj, extraSecrets = [], space = 0) {
  return JSON.stringify(redactObject(obj, extraSecrets), null, space);
}
