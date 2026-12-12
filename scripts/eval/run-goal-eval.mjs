#!/usr/bin/env node
/**
 * Goal-driven L5 evaluation runner CLI (`scripts/eval/run-goal-eval.mjs`).
 *
 * Orchestrates Track A (G1-G8), Track B (B1-B4), and MINDCraft/MineCollab task
 * evaluations against an isolated `wisp` kernel (`plugins.json` v2 + `WISP_DATA_DIR`),
 * an optional Minecraft OP referee (`McReferee`) with MC client spectator viewing
 * (`--spectator` / `--spectator-follow`), and 4-source forensic artifact assembly
 * (`tape.jsonl`, `timeline.md`, `scorecard.json`, `postmortem-prompt.md`, optional `postmortem.md`).
 */

import { existsSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEFAULT_BUDGETS,
  MC_PLAYER_NAME_RE,
  collectSensitiveSecrets,
  createFlightEvent,
  formatRunId,
  isPlainObject,
  redactSensitiveText,
  validateScenarioSpec,
} from './types.mjs';
import {
  listScenarios,
  loadMindcraftFile,
  loadScenarioById,
  loadScenariosByTrack,
} from './scenario-loader.mjs';
import { createKernelDriver, resolveDefaultWispDistEntry, writePluginsConfigV2 } from './kernel-driver.mjs';
import { TripleCircuitBreaker, createMcReferee } from './mc-referee.mjs';
import { decodeQuotaJournal, mergeTelemetrySources, writeMergedTape } from './tape-merger.mjs';
import { computeScorecard, renderTimelineMarkdown, writeScorecardArtifacts } from './scorecard.mjs';
import { buildPostmortemPrompt, generatePostmortem } from './postmortem-prompt.mjs';

const EVAL_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(EVAL_DIR, '..', '..');
const DEFAULT_RUNS_ROOT = join(PLUGIN_ROOT, 'tmp', 'eval-runs');
const DEFAULT_BLACKBOX_DIR = join(PLUGIN_ROOT, 'tmp', 'blackbox');
const CLEANUP_RPC_TIMEOUT_MS = 2_500;

const VALID_TRACKS = new Set(['track-a', 'track-b']);
const VALID_FOLLOW_MODES = new Set(['auto', 'manual']);
const VALID_PROTOCOLS = new Set(['openai-compatible', 'anthropic-messages']);
const FAILURE_RESULT_CODES = new Set([
  'provider_error',
  'timeout',
  'format_failure',
  'cancelled',
  'not_dispatched',
]);

function resolveDefaultWispDist() {
  return resolveDefaultWispDistEntry(PLUGIN_ROOT);
}

function assertIsolatedDataDir(dataDir) {
  const resolved = resolve(dataDir);
  const globalWispDir = resolve(homedir(), '.wisp');
  const normResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const normGlobal = process.platform === 'win32' ? globalWispDir.toLowerCase() : globalWispDir;
  if (normResolved === normGlobal || normResolved.startsWith(`${normGlobal}${sep}`)) {
    throw new Error(`Refusing global wisp data dir "${resolved}"; provide an isolated --data-dir`);
  }
  return resolved;
}

function takeFlagValue(argv, index, inlineVal, flagName) {
  if (inlineVal !== null) {
    if (inlineVal === '') {
      throw new Error(`Flag ${flagName} requires a non-empty value`);
    }
    return { value: inlineVal, nextIndex: index };
  }
  if (index + 1 >= argv.length) {
    throw new Error(`Flag ${flagName} requires a value`);
  }
  const next = argv[index + 1];
  if (next === '' || next.startsWith('-')) {
    throw new Error(`Flag ${flagName} requires a value (got "${next}")`);
  }
  return { value: next, nextIndex: index + 1 };
}

/**
 * Parse and validate CLI arguments for `run-goal-eval.mjs`.
 * Accepts both `--flag=val` and `--flag val` forms cleanly.
 *
 * @param {readonly string[]} argv
 */
export function parseCliArgs(argv = []) {
  const opts = {
    list: false,
    help: false,
    scenario: null,
    track: null,
    mindcraft: null,
    mcHost: '127.0.0.1',
    mcPort: 25565,
    mcVersion: null,
    spectator: null,
    spectatorFollow: 'auto',
    model: null,
    providerUrl: null,
    providerProtocol: 'openai-compatible',
    apiKeyEnv: null,
    postmortemModel: null,
    maxMinutes: null,
    noPostmortem: false,
    dryRun: false,
    allowUnsafeSetupCommands: false,
    dataDir: null,
    outDir: null,
    wispDist: resolveDefaultWispDist(),
    blackboxDir: DEFAULT_BLACKBOX_DIR,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (typeof raw !== 'string') continue;

    if (raw === '-h' || raw === '--help') {
      opts.help = true;
      continue;
    }
    if (raw === '--list') {
      opts.list = true;
      continue;
    }
    if (raw === '--no-postmortem') {
      opts.noPostmortem = true;
      continue;
    }
    if (raw === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    if (raw === '--allow-unsafe-setup-commands') {
      opts.allowUnsafeSetupCommands = true;
      continue;
    }
    if (!raw.startsWith('--')) {
      throw new Error(`Unexpected argument: ${raw}`);
    }

    const eqIdx = raw.indexOf('=');
    const flagName = eqIdx === -1 ? raw : raw.slice(0, eqIdx);
    const inlineVal = eqIdx === -1 ? null : raw.slice(eqIdx + 1);

    switch (flagName) {
      case '--scenario': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        opts.scenario = value.trim();
        i = nextIndex;
        break;
      }
      case '--track': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        if (!VALID_TRACKS.has(value)) {
          throw new Error(`Invalid --track "${value}"; expected track-a or track-b`);
        }
        opts.track = value;
        i = nextIndex;
        break;
      }
      case '--mindcraft': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        opts.mindcraft = value.trim();
        i = nextIndex;
        break;
      }
      case '--mc-host': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        opts.mcHost = value.trim();
        i = nextIndex;
        break;
      }
      case '--mc-port': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        const port = Number(value);
        if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
          throw new Error(`Invalid --mc-port "${value}"; expected integer in 1..65535`);
        }
        opts.mcPort = port;
        i = nextIndex;
        break;
      }
      case '--mc-version': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        opts.mcVersion = value.trim();
        i = nextIndex;
        break;
      }
      case '--spectator': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        if (!MC_PLAYER_NAME_RE.test(value)) {
          throw new Error(`Invalid --spectator "${value}"; must match ${MC_PLAYER_NAME_RE.source}`);
        }
        opts.spectator = value;
        i = nextIndex;
        break;
      }
      case '--spectator-follow': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        if (!VALID_FOLLOW_MODES.has(value)) {
          throw new Error(`Invalid --spectator-follow "${value}"; expected auto or manual`);
        }
        opts.spectatorFollow = value;
        i = nextIndex;
        break;
      }
      case '--model': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        opts.model = value.trim();
        i = nextIndex;
        break;
      }
      case '--provider-url': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        opts.providerUrl = value.trim();
        i = nextIndex;
        break;
      }
      case '--provider-protocol': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        if (!VALID_PROTOCOLS.has(value)) {
          throw new Error(
            `Invalid --provider-protocol "${value}"; expected openai-compatible or anthropic-messages`,
          );
        }
        opts.providerProtocol = value;
        i = nextIndex;
        break;
      }
      case '--api-key-env': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        opts.apiKeyEnv = value.trim();
        i = nextIndex;
        break;
      }
      case '--postmortem-model': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        opts.postmortemModel = value.trim();
        i = nextIndex;
        break;
      }
      case '--max-minutes': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        const mins = Number(value);
        if (!Number.isFinite(mins) || mins <= 0) {
          throw new Error(`Invalid --max-minutes "${value}"; expected finite positive number`);
        }
        opts.maxMinutes = mins;
        i = nextIndex;
        break;
      }
      case '--data-dir': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        opts.dataDir = value.trim();
        i = nextIndex;
        break;
      }
      case '--out-dir': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        opts.outDir = value.trim();
        i = nextIndex;
        break;
      }
      case '--wisp-dist': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        opts.wispDist = value.trim();
        i = nextIndex;
        break;
      }
      case '--blackbox-dir': {
        const { value, nextIndex } = takeFlagValue(argv, i, inlineVal, flagName);
        opts.blackboxDir = value.trim();
        i = nextIndex;
        break;
      }
      default:
        throw new Error(`Unknown CLI flag: ${flagName}`);
    }
  }

  return opts;
}

/**
 * Format full CLI help output in plain technical prose.
 */
export function formatHelpText() {
  return [
    'Usage: node scripts/eval/run-goal-eval.mjs [options]',
    '',
    'Goal-driven L5 evaluation runner for @wisp/plugin-minecraft.',
    'Live observation uses Minecraft client spectator mode (--spectator); no web server is started.',
    '',
    'Selection flags:',
    '  --list                              List all Track A (9) and Track B (4) scenarios and MINDCraft usage',
    '  -h, --help                          Show this help text and exit',
    '  --scenario=<id>                     Run a single built-in scenario by ID',
    '  --track=track-a|track-b             Run all scenarios in a track sequentially',
    '  --mindcraft=<jsonPath>              Import and run MINDCraft / MineCollab JSON task card(s)',
    '',
    'Minecraft & Spectator flags:',
    '  --mc-host=<host>                    Minecraft server host (default: 127.0.0.1)',
    '  --mc-port=<port>                    Minecraft server port (default: 25565)',
    '  --mc-version=<ver>                  Optional Minecraft protocol version override',
    '  --spectator=<playerName>            Minecraft player name to switch into spectator mode and follow',
    '  --spectator-follow=auto|manual      Auto-reanchor after >48m and >=5s idle, or manual (default: auto)',
    '',
    'Model & Provider flags:',
    '  --model=<modelId>                   Model ID for evaluated entities',
    '  --provider-url=<url>                Provider base URL (HTTPS or loopback HTTP 127.0.0.1)',
    '  --provider-protocol=<proto>         openai-compatible | anthropic-messages (default: openai-compatible)',
    '  --api-key-env=<ENV_NAME>            Environment variable holding the provider API key (never logged)',
    '  --postmortem-model=<modelId>        Optional model ID override for postmortem.md generation',
    '',
    'Execution & Isolation flags:',
    '  --max-minutes=<n>                   Override scenario budgets.wallClockMs (minutes)',
    '  --no-postmortem                     Write postmortem-prompt.md only and skip LLM postmortem.md call',
    '  --dry-run                           Assemble isolated v2 config and dry-run artifacts without MC/LLM',
    '  --allow-unsafe-setup-commands       Bypass default worldSetup.setupCommands verb allowlist',
    '  --out-dir=<dir>                     Isolated output directory (default: tmp/eval-runs/<runId>)',
    '  --data-dir=<dir>                    Isolated WISP_DATA_DIR (default: <outDir>/wisp-data)',
    `  --wisp-dist=<path>                   Path to wisp kernel-entry.js (default: ${resolveDefaultWispDist()})`,
    `  --blackbox-dir=<dir>                Optional cerebellum blackbox JSON dir (default: ${DEFAULT_BLACKBOX_DIR})`,
    '',
    'Examples:',
    '  node scripts/eval/run-goal-eval.mjs --list',
    '  node scripts/eval/run-goal-eval.mjs --scenario=G1-camp-survive --dry-run',
    '  node scripts/eval/run-goal-eval.mjs --scenario=G1-camp-survive --spectator=Observer1 --model=gpt-4o-mini --provider-url=https://api.example.com/v1 --api-key-env=OPENAI_API_KEY',
    '  node scripts/eval/run-goal-eval.mjs --mindcraft=./tasks/crafting.json --max-minutes=15 --no-postmortem',
  ].join('\n');
}

/**
 * Format the catalog of Track A, Track B, and MINDCraft import usage.
 */
export function formatScenarioList() {
  const all = listScenarios();
  const trackA = all.filter((s) => s.track === 'track-a');
  const trackB = all.filter((s) => s.track === 'track-b');

  const lines = [];
  lines.push(`L5 Goal-Driven Evaluation Scenarios (${all.length} built-in)`);
  lines.push('');
  lines.push(`Track A - Minecraft Player Goal Ladder (${trackA.length} scenarios):`);
  for (const s of trackA) {
    const mins = Math.round((s.budgets?.wallClockMs ?? DEFAULT_BUDGETS.wallClockMs) / 60_000);
    lines.push(
      `  ${s.id.padEnd(22)} ${s.tier.padEnd(10)} entities=${s.entityCount}  budget=${String(mins).padStart(3)}m  ${s.title}`,
    );
  }
  lines.push('');
  lines.push(`Track B - Community Comparable Benchmarks (${trackB.length} scenarios):`);
  for (const s of trackB) {
    const mins = Math.round((s.budgets?.wallClockMs ?? DEFAULT_BUDGETS.wallClockMs) / 60_000);
    lines.push(
      `  ${s.id.padEnd(22)} ${s.tier.padEnd(10)} entities=${s.entityCount}  budget=${String(mins).padStart(3)}m  [${s.source}] ${s.title}`,
    );
  }
  lines.push('');
  lines.push('MINDCraft / MineCollab External Task Card Import:');
  lines.push('  --mindcraft=<jsonPath>   Import a single task object, task array, or named task map');
  lines.push('                           Example: node scripts/eval/run-goal-eval.mjs --mindcraft=./task.json --dry-run');
  return lines.join('\n');
}

function resolveApiKey(apiKeyEnv, explicitApiKey, { required = true } = {}) {
  if (typeof explicitApiKey === 'string' && explicitApiKey.trim() !== '') {
    return explicitApiKey.trim();
  }
  if (typeof apiKeyEnv === 'string' && apiKeyEnv.trim() !== '') {
    const envName = apiKeyEnv.trim();
    const val = process.env[envName];
    if (typeof val !== 'string' || val.trim() === '') {
      if (required) {
        throw new Error(`Environment variable ${envName} (specified via --api-key-env) is unset or empty`);
      }
      return '';
    }
    return val.trim();
  }
  return '';
}

function applyScenarioOverrides(rawScenario, { maxMinutes = null } = {}) {
  const validated = validateScenarioSpec(rawScenario);
  if (!validated.ok) {
    throw new Error(`Invalid ScenarioSpec: ${validated.errors.join('; ')}`);
  }
  const cloned = structuredClone(validated.normalized);
  if (typeof maxMinutes === 'number' && Number.isFinite(maxMinutes) && maxMinutes > 0) {
    cloned.budgets.wallClockMs = Math.max(1, Math.round(maxMinutes * 60_000));
  }
  return cloned;
}

function resolveEntityPlan(scenario) {
  const count = scenario.entityCount === 2 ? 2 : 1;
  const plan = [];
  for (let i = 0; i < count; i += 1) {
    const cfg = scenario.entityConfigs?.[i] ?? {};
    const username = cfg.username ?? `WispEvalBot${i + 1}`;
    const displayName = cfg.displayName ?? `WispBot${i + 1}`;
    const persona = isPlainObject(cfg.persona) ? cfg.persona : undefined;
    plan.push({ index: i, username, displayName, persona });
  }
  return plan;
}

function extractLiveTelemetryCounters({ wispDataDir, metrics, quota }) {
  let totalTokens = 0;
  let totalRequests = 0;
  let resultCodeCounts = {};

  const kernelJournalPath = join(wispDataDir, 'kernel', 'quota.journal');
  if (existsSync(kernelJournalPath)) {
    const decoded = decodeQuotaJournal(kernelJournalPath);
    if (decoded.ok || decoded.records.length > 0) {
      totalTokens = decoded.totalTokens;
      totalRequests = Math.max(decoded.totalCalls, decoded.reserves.length);
      resultCodeCounts = decoded.resultCodeCounts ?? {};
    }
  }

  if (totalTokens === 0 && isPlainObject(quota?.dimensions?.globalTokensHour)) {
    const used = quota.dimensions.globalTokensHour.used;
    if (typeof used === 'number' && Number.isFinite(used) && used >= 0) {
      totalTokens = used;
    }
  }

  if (totalRequests === 0) {
    const recCalls = metrics?.recorder?.globalCallCount;
    const gwCalls = metrics?.gateway?.actualInvokeCount;
    const candidate = Math.max(
      typeof recCalls === 'number' && Number.isFinite(recCalls) ? recCalls : 0,
      typeof gwCalls === 'number' && Number.isFinite(gwCalls) ? gwCalls : 0,
    );
    totalRequests = candidate;
  }

  if (Object.keys(resultCodeCounts).length === 0 && isPlainObject(metrics?.recorder?.resultCodeCounts)) {
    resultCodeCounts = metrics.recorder.resultCodeCounts;
  }

  return { totalTokens, totalRequests, resultCodeCounts };
}

function detectSettledOutcome(prevCounts, nextCounts) {
  let settledOkDelta = 0;
  let failureCode;
  for (const [code, rawCount] of Object.entries(nextCounts)) {
    const count = typeof rawCount === 'number' && Number.isFinite(rawCount) ? rawCount : 0;
    const prev = typeof prevCounts[code] === 'number' && Number.isFinite(prevCounts[code]) ? prevCounts[code] : 0;
    const delta = count - prev;
    if (delta > 0) {
      if (code === 'ok' || code === 'ignore') {
        settledOkDelta += delta;
      } else if (FAILURE_RESULT_CODES.has(code)) {
        failureCode = code;
      }
    }
  }
  return { settledOkDelta, failureCode };
}

function extractExternalStateFromPlayState(state) {
  const snapshot = state?.snapshot;
  if (!isPlainObject(snapshot)) return null;
  const ext = {};

  if (isPlainObject(snapshot.pos)) {
    ext.pos = snapshot.pos;
  } else if (Array.isArray(snapshot.slots)) {
    const vitalsSlot = snapshot.slots.find(
      (s) => isPlainObject(s) && s.slotId === 'self.vitals' && typeof s.text === 'string',
    );
    if (vitalsSlot) {
      const m = /位置\s*\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/.exec(
        vitalsSlot.text,
      );
      if (m) {
        const x = Number(m[1]);
        const y = Number(m[2]);
        const z = Number(m[3]);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
          ext.pos = { x, y, z };
        }
      }
    }
  }

  if (typeof snapshot.dimension === 'string' && snapshot.dimension !== '') {
    ext.dimension = snapshot.dimension;
  }

  return Object.keys(ext).length > 0 ? ext : null;
}

function buildPostmortemLlmConfig({ providerUrl, providerProtocol, model, postmortemModel, apiKey }) {
  const effectiveModel = (typeof postmortemModel === 'string' && postmortemModel !== '' ? postmortemModel : model) ?? '';
  if (!providerUrl || !effectiveModel) {
    return null;
  }
  return {
    protocol: providerProtocol ?? 'openai-compatible',
    baseUrl: providerUrl,
    model: effectiveModel,
    ...(apiKey ? { apiKey } : {}),
  };
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolveSleep) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        resolveSleep();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
  });
}

/**
 * Execute a single scenario evaluation (dry-run or live orchestration) inside
 * isolated `outDir` and `dataDir`.
 *
 * @param {object} options
 */
export async function runSingleScenarioEval(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('runSingleScenarioEval options must be a plain object');
  }

  const rawScenario =
    options.scenario ??
    (typeof options.scenarioId === 'string' ? loadScenarioById(options.scenarioId) : null);
  if (!rawScenario) {
    throw new Error('runSingleScenarioEval requires scenario or scenarioId');
  }

  const scenario = applyScenarioOverrides(rawScenario, { maxMinutes: options.maxMinutes ?? null });
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const runId =
    typeof options.runId === 'string' && options.runId.trim() !== ''
      ? options.runId.trim()
      : formatRunId(scenario.id, new Date(now()));

  const outDir = resolve(options.outDir || join(DEFAULT_RUNS_ROOT, runId));
  const dataDir = assertIsolatedDataDir(options.dataDir || join(outDir, 'wisp-data'));
  const blackboxDir = options.blackboxDir ?? DEFAULT_BLACKBOX_DIR;
  const wispDist = options.wispDist ?? resolveDefaultWispDist();
  const mcHost = options.mcHost ?? '127.0.0.1';
  const mcPort = options.mcPort ?? 25565;
  const mcVersion = options.mcVersion ?? undefined;
  const spectator = options.spectator ?? null;
  const spectatorFollow = options.spectatorFollow ?? scenario.spectatorHints.followMode ?? 'auto';
  const dryRun = options.dryRun === true;
  const noPostmortem = options.noPostmortem === true;
  const pollIntervalMs =
    typeof options.pollIntervalMs === 'number' && Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs > 0
      ? options.pollIntervalMs
      : 2_000;

  if (spectator !== null && !MC_PLAYER_NAME_RE.test(spectator)) {
    throw new Error(`Invalid spectator name "${spectator}"; must match ${MC_PLAYER_NAME_RE.source}`);
  }
  if (!VALID_FOLLOW_MODES.has(spectatorFollow)) {
    throw new Error(`Invalid spectatorFollow "${spectatorFollow}"; expected auto or manual`);
  }

  const apiKey = resolveApiKey(options.apiKeyEnv, options.apiKey, { required: !dryRun });
  const secretPool = new Set(collectSensitiveSecrets([apiKey, ...(options.extraSecrets ?? [])]));
  const getSecrets = () => collectSensitiveSecrets([...secretPool]);

  await mkdir(outDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const entityPlan = resolveEntityPlan(scenario);
  const botNames = entityPlan.map((e) => e.username);
  const refereeEventsPath = join(outDir, 'referee-events.jsonl');
  const tapePath = join(outDir, 'tape.jsonl');

  if (dryRun) {
    const startedAtMs = now();
    const pluginsRes = await writePluginsConfigV2(dataDir, {
      pluginDir: options.pluginDir ?? PLUGIN_ROOT,
      pluginConfig: options.pluginConfig ?? {},
      allowVersionMismatch: options.allowVersionMismatch ?? false,
    });

    const dryRunEvents = [
      createFlightEvent({
        tsMs: startedAtMs,
        seq: 0,
        type: 'run.start',
        source: 'mc.referee',
        entityId: null,
        payload: {
          runId,
          scenarioId: scenario.id,
          dryRun: true,
          botNames,
          spectator,
          spectatorFollow,
          budgets: scenario.budgets,
        },
      }),
      createFlightEvent({
        tsMs: startedAtMs + 1,
        seq: 1,
        type: 'run.end',
        source: 'mc.referee',
        entityId: null,
        payload: {
          runId,
          scenarioId: scenario.id,
          dryRun: true,
          terminationReason: 'dry_run',
        },
      }),
    ];

    const merged = await mergeTelemetrySources({
      wispDataDir: dataDir,
      refereeEvents: dryRunEvents,
      blackboxDir: null,
      extraSecrets: getSecrets(),
    });
    await writeMergedTape(tapePath, merged.events, getSecrets());

    const endedAtMs = startedAtMs + 1;
    const scorecard = computeScorecard({
      runId,
      scenario,
      events: merged.events,
      quotaSummary: merged.quotaSummary,
      terminationReason: 'dry_run',
      startedAtMs,
      endedAtMs,
      extraSecrets: getSecrets(),
    });
    const timelineMd = renderTimelineMarkdown({
      runId,
      scenario,
      scorecard,
      events: merged.events,
      extraSecrets: getSecrets(),
    });
    const { scorecardPath, timelinePath } = await writeScorecardArtifacts({
      outDir,
      scorecard,
      timelineMd,
      extraSecrets: getSecrets(),
    });
    const promptMd = buildPostmortemPrompt({
      scenario,
      scorecard,
      timelineMd,
      events: merged.events,
      extraSecrets: getSecrets(),
    });
    const postmortemRes = await generatePostmortem({
      promptMd,
      outDir,
      enableLlm: false,
      extraSecrets: getSecrets(),
    });

    return {
      runId,
      scenarioId: scenario.id,
      dryRun: true,
      outDir,
      dataDir,
      terminationReason: 'dry_run',
      scorecard,
      artifacts: {
        pluginsJsonPath: pluginsRes.path,
        refereeEventsPath: null,
        tapePath,
        scorecardPath,
        timelinePath,
        postmortemPromptPath: postmortemRes.promptPath,
        postmortemPath: postmortemRes.postmortemPath,
      },
    };
  }

  const useKernelDriverFactory = typeof options.kernelDriverFactory === 'function';
  if (!useKernelDriverFactory && !options.providerUrl) {
    throw new Error('Live evaluation requires --provider-url (or --dry-run for offline artifact assembly)');
  }
  if (!useKernelDriverFactory && !options.model) {
    throw new Error('Live evaluation requires --model (or --dry-run for offline artifact assembly)');
  }

  const kernelFactory = options.kernelDriverFactory ?? ((opts) => createKernelDriver(opts));
  const refereeFactory = options.refereeFactory ?? ((opts) => createMcReferee(opts));
  const enableReferee = options.enableReferee !== false;

  const startedAtMs = now();
  let endedAtMs = startedAtMs;
  let terminationReason = null;
  let unexpectedKernelError = null;
  let providerConfigured = false;
  let driver = null;
  let referee = null;
  let pluginsJsonPath = join(dataDir, 'kernel', 'plugins.json');
  const entityRecords = [];
  const entityAliases = {};
  const sentScriptIndices = new Set();
  const reachedMilestones = new Set();
  const extraLifecycleEvents = [
    createFlightEvent({
      tsMs: startedAtMs,
      seq: 0,
      type: 'run.start',
      source: 'mc.referee',
      entityId: null,
      payload: {
        runId,
        scenarioId: scenario.id,
        dryRun: false,
        botNames,
        spectator,
        spectatorFollow,
        mcHost,
        mcPort,
      },
    }),
  ];

  const abortController = new AbortController();
  let sigintCount = 0;
  let forceStopTriggered = false;
  const onSigint = () => {
    sigintCount += 1;
    if (!terminationReason) terminationReason = 'user_abort';
    abortController.abort(new Error('SIGINT'));
    if (sigintCount >= 2 && !forceStopTriggered && driver !== null) {
      forceStopTriggered = true;
      if (typeof driver.forceKill === 'function') {
        void driver.forceKill().catch(() => {});
      } else {
        void driver.stop({ graceMs: 250 }).catch(() => {});
      }
    }
  };
  const onSigterm = () => {
    if (!terminationReason) terminationReason = 'user_abort';
    abortController.abort(new Error('SIGTERM'));
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  const fallbackBreaker = enableReferee
    ? null
    : new TripleCircuitBreaker(scenario.budgets, { now, startedAtMs });

  const wallClockTimer = setTimeout(() => {
    const ts = now();
    if (!terminationReason) {
      terminationReason = 'breaker_wall_clock';
    }
    const refereeEmitted = Boolean(
      referee?.getEvents?.().some((ev) => ev?.type === 'breaker.triggered'),
    );
    const localEmitted = extraLifecycleEvents.some((ev) => ev?.type === 'breaker.triggered');
    if (!refereeEmitted && !localEmitted) {
      extraLifecycleEvents.push(
        createFlightEvent({
          tsMs: ts,
          seq: extraLifecycleEvents.length,
          type: 'breaker.triggered',
          source: referee ? 'circuit-breaker' : 'mc.referee',
          entityId: null,
          payload: {
            triggered: true,
            reason: 'breaker_wall_clock',
            detail: `wallClockMs ${scenario.budgets.wallClockMs}ms elapsed`,
            tsMs: ts,
          },
        }),
      );
    }
    abortController.abort(new Error('breaker_wall_clock'));
  }, Math.max(1, scenario.budgets.wallClockMs));
  wallClockTimer.unref?.();

  const notesByEntity = {};
  let prevTotalRequests = 0;
  let prevResultCodeCounts = {};

  try {
    if (enableReferee) {
      referee = refereeFactory({
        scenario,
        host: mcHost,
        port: mcPort,
        version: mcVersion ?? false,
        botNames,
        spectatorName: spectator,
        spectatorFollow,
        pollIntervalMs,
        allowUnsafeSetupCommands: options.allowUnsafeSetupCommands === true,
        ...(typeof options.enableOpDataProbe === 'boolean'
          ? { enableOpDataProbe: options.enableOpDataProbe }
          : {}),
        now,
        onError: (msg) => options.onError?.(redactSensitiveText(msg, getSecrets())),
        ...(options.refereeClient ? { client: options.refereeClient } : {}),
        ...(options.refereeClientFactory ? { clientFactory: options.refereeClientFactory } : {}),
      });
      await referee.connect();
      await referee.prepareWorld({ includeEntities: false });
    }

    driver = kernelFactory({
      dataDir,
      pluginDir: options.pluginDir ?? PLUGIN_ROOT,
      pluginConfig: options.pluginConfig ?? {},
      allowVersionMismatch: options.allowVersionMismatch ?? false,
      wispDistEntry: wispDist,
      useHttpGateway: options.useHttpGateway ?? true,
      extraSecrets: getSecrets(),
      onUnexpectedExit: (info) => {
        unexpectedKernelError = new Error(
          `Kernel exited unexpectedly (code=${String(info?.code)}, signal=${String(info?.signal)})`,
        );
        if (!terminationReason) {
          terminationReason = 'kernel_error';
        }
        abortController.abort(unexpectedKernelError);
      },
    });
    for (const s of driver.getSecretRedactionList?.() ?? []) {
      secretPool.add(s);
    }

    await driver.start();
    for (const s of driver.getSecretRedactionList?.() ?? []) {
      secretPool.add(s);
    }

    await driver.configureDiagnostics({ captureReasoning: true });

    let provider = null;
    if (options.providerUrl) {
      provider = await driver.setupProvider({
        displayName: options.providerDisplayName ?? `eval-${scenario.id}`,
        baseUrl: options.providerUrl,
        protocol: options.providerProtocol ?? 'openai-compatible',
        ...(apiKey ? { secretValue: apiKey } : {}),
      });
      providerConfigured = true;
    }

    for (const ep of entityPlan) {
      const created = await driver.createEntity({
        displayName: ep.displayName,
        ...(ep.persona ? { persona: ep.persona } : {}),
        ...(provider?.id && options.model ? { providerId: provider.id, modelId: options.model } : {}),
      });
      const entityId = created?.id ?? created?.entityId;
      if (typeof entityId !== 'string' || entityId === '') {
        throw new Error(`Entity creation for ${ep.displayName} returned no entityId`);
      }
      entityRecords.push({ ...ep, entityId });
      entityAliases[ep.username] = entityId;
    }
    if (referee && typeof referee.setEntityIdMap === 'function') {
      referee.setEntityIdMap(entityAliases);
    }

    for (const ent of entityRecords) {
      await driver.joinWorld({
        entityId: ent.entityId,
        pluginId: 'wisp-plugin-minecraft',
        address: {
          host: mcHost,
          port: mcPort,
          ...(mcVersion ? { version: mcVersion } : {}),
          offlineMode: true,
        },
        identity: { username: ent.username },
      });
    }

    if (referee) {
      await referee.waitForEntitiesOnline?.();
      await referee.prepareEntities?.();
      if (spectator) {
        await referee.spectatorController?.syncInitial?.(botNames[0], now()).catch(() => {});
      }
    }

    const launchUserTurn = (entityId, text) => {
      void Promise.resolve()
        .then(() =>
          driver.sendUserMessage(entityId, text, {
            timeoutMs: scenario.budgets.wallClockMs,
          }),
        )
        .catch((err) => {
          if (abortController.signal.aborted || terminationReason !== null) {
            return null;
          }
          const msg = err instanceof Error ? err.message : String(err);
          options.onError?.(redactSensitiveText(`user.send(${entityId}) failed: ${msg}`, getSecrets()));
          return null;
        });
    };

    for (const ent of entityRecords) {
      launchUserTurn(ent.entityId, scenario.prompt);
    }

    const dispatchDuePlayerScript = (elapsedMs) => {
      const script = Array.isArray(scenario.playerScript) ? scenario.playerScript : [];
      for (let idx = 0; idx < script.length; idx += 1) {
        if (sentScriptIndices.has(idx)) continue;
        const step = script[idx];
        const atReady = step.atMs === undefined || elapsedMs >= step.atMs;
        const milestoneReady =
          step.afterMilestone === undefined || reachedMilestones.has(step.afterMilestone);
        if (!atReady || !milestoneReady) continue;

        sentScriptIndices.add(idx);
        const target = entityRecords[step.entityIndex ?? 0] ?? entityRecords[0];
        if (target && driver.isConnected()) {
          try {
            launchUserTurn(target.entityId, step.text);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            options.onError?.(redactSensitiveText(`playerScript dispatch error: ${msg}`, getSecrets()));
          }
        }
      }
    };

    const runPollIteration = async () => {
      const tsMs = now();
      let latestMetrics = null;
      let latestQuota = null;

      for (const ent of entityRecords) {
        if (abortController.signal.aborted || !driver.isConnected()) break;
        const state = await driver.pollState(ent.entityId, { includeNotes: true });
        if (state?.notes) {
          notesByEntity[ent.entityId] = state.notes;
        }
        if (referee) {
          const ext = extractExternalStateFromPlayState(state);
          if (ext !== null) {
            referee.updateExternalEntityState(ent.username, ext);
          }
        }
      }

      if (!abortController.signal.aborted && driver.isConnected()) {
        latestMetrics = await driver.getMetrics();
        latestQuota = await driver.inspectQuota();
      }

      const telemetry = extractLiveTelemetryCounters({
        wispDataDir: dataDir,
        metrics: latestMetrics,
        quota: latestQuota,
      });
      const turnDelta = Math.max(0, telemetry.totalRequests - prevTotalRequests);
      prevTotalRequests = Math.max(prevTotalRequests, telemetry.totalRequests);
      const { settledOkDelta, failureCode } = detectSettledOutcome(
        prevResultCodeCounts,
        telemetry.resultCodeCounts,
      );
      prevResultCodeCounts = { ...telemetry.resultCodeCounts };

      if (referee) {
        const ctrlBreaker = await referee.recordControlTelemetry({
          totalTokens: telemetry.totalTokens,
          totalRequests: telemetry.totalRequests,
          turnDelta,
          settledOk: settledOkDelta > 0,
          ...(failureCode !== undefined ? { failureCode } : {}),
          tsMs,
        });
        if (ctrlBreaker.triggered) {
          if (!terminationReason) terminationReason = ctrlBreaker.reason;
          return true;
        }

        const sample = await referee.sampleOnce(tsMs);
        for (const hit of sample.newlyReached ?? []) {
          reachedMilestones.add(hit.milestone.id);
        }
        if (sample.breaker?.triggered) {
          if (!terminationReason) terminationReason = sample.breaker.reason;
          return true;
        }
        if (sample.allRequiredReached) {
          if (!terminationReason) terminationReason = 'completed';
          return true;
        }
      } else if (fallbackBreaker) {
        const br = fallbackBreaker.recordProgress({
          tsMs,
          totalTokens: telemetry.totalTokens,
          totalRequests: telemetry.totalRequests,
          turnDelta,
          settledOk: settledOkDelta > 0,
          ...(failureCode !== undefined ? { failureCode } : {}),
        });
        if (br.triggered) {
          if (!terminationReason) terminationReason = br.reason;
          return true;
        }
      }

      dispatchDuePlayerScript(Math.max(0, tsMs - startedAtMs));
      return false;
    };

    while (!abortController.signal.aborted && !terminationReason) {
      const shouldStop = await runPollIteration();
      if (shouldStop || abortController.signal.aborted || terminationReason) {
        break;
      }
      await sleep(pollIntervalMs, abortController.signal);
    }

    if (unexpectedKernelError !== null && !terminationReason) {
      terminationReason = 'kernel_error';
    }
    if (!terminationReason) {
      terminationReason = abortController.signal.aborted ? 'user_abort' : 'completed';
    }
  } catch (err) {
    if (!terminationReason) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes('referee') || msg.toLowerCase().includes('mineflayer')) {
        terminationReason = 'referee_error';
      } else {
        terminationReason = 'kernel_error';
      }
    }
    options.onError?.(redactSensitiveText(err instanceof Error ? err.message : String(err), getSecrets()));
  } finally {
    clearTimeout(wallClockTimer);

    const canSendCleanupRpc =
      driver !== null &&
      driver.isConnected() &&
      terminationReason !== 'user_abort' &&
      terminationReason !== 'kernel_error';

    const withBoundedTimeout = async (promiseFactory, timeoutMs) => {
      const ac = new AbortController();
      try {
        return await Promise.race([
          promiseFactory(),
          sleep(timeoutMs, ac.signal).then(() => null),
        ]);
      } finally {
        ac.abort();
      }
    };

    if (canSendCleanupRpc) {
      for (const ent of entityRecords) {
        try {
          const notes = await withBoundedTimeout(
            () => driver.listNotes({ entityId: ent.entityId, timeoutMs: CLEANUP_RPC_TIMEOUT_MS }),
            CLEANUP_RPC_TIMEOUT_MS,
          ).catch(() => null);
          if (notes) notesByEntity[ent.entityId] = notes;
        } catch {
          // Best-effort final notes capture before hygiene & leaveWorld.
        }
      }
    }

    if (referee !== null) {
      try {
        referee.runHygieneCheck({ notesByEntity, wispDataDir: dataDir });
      } catch {
        // Ignore hygiene scan errors during teardown.
      }
    }

    if (driver !== null) {
      if (canSendCleanupRpc) {
        for (const ent of entityRecords) {
          try {
            await withBoundedTimeout(
              () =>
                driver.leaveWorld({
                  entityId: ent.entityId,
                  reason: terminationReason ?? 'eval-complete',
                  timeoutMs: CLEANUP_RPC_TIMEOUT_MS,
                }),
              CLEANUP_RPC_TIMEOUT_MS,
            );
          } catch {
            // Ensure all entities attempt clean leaveWorld within bounded timeout.
          }
        }
      }
      try {
        await driver.stop();
      } catch {
        // Ensure cleanup continues even if stop throws.
      }
    }

    if (referee !== null) {
      try {
        await referee.flushEvents(refereeEventsPath, getSecrets());
      } catch {
        // Ignore flush errors during teardown.
      }
      try {
        await referee.disconnect();
      } catch {
        // Ensure referee disconnects cleanly.
      }
    }

    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);

    endedAtMs = Math.max(startedAtMs, now());
    extraLifecycleEvents.push(
      createFlightEvent({
        tsMs: endedAtMs,
        seq: extraLifecycleEvents.length,
        type: 'run.end',
        source: 'mc.referee',
        entityId: null,
        payload: {
          runId,
          scenarioId: scenario.id,
          terminationReason: terminationReason ?? 'user_abort',
        },
      }),
    );
  }

  const finalReason = terminationReason ?? 'user_abort';
  const refereeEventsAll = [
    ...extraLifecycleEvents,
    ...(referee ? referee.getEvents() : []),
  ];

  const merged = await mergeTelemetrySources({
    wispDataDir: dataDir,
    refereeEvents: refereeEventsAll,
    controlSnapshots: driver?.getSnapshots?.() ?? [],
    blackboxDir,
    sinceMs: startedAtMs,
    untilMs: endedAtMs,
    extraSecrets: getSecrets(),
  });
  await writeMergedTape(tapePath, merged.events, getSecrets());

  const scorecard = computeScorecard({
    runId,
    scenario,
    events: merged.events,
    quotaSummary: merged.quotaSummary,
    terminationReason: finalReason,
    startedAtMs,
    endedAtMs,
    entityAliases,
    extraSecrets: getSecrets(),
  });
  const timelineMd = renderTimelineMarkdown({
    runId,
    scenario,
    scorecard,
    events: merged.events,
    extraSecrets: getSecrets(),
  });
  const { scorecardPath, timelinePath } = await writeScorecardArtifacts({
    outDir,
    scorecard,
    timelineMd,
    extraSecrets: getSecrets(),
  });
  const promptMd = buildPostmortemPrompt({
    scenario,
    scorecard,
    timelineMd,
    events: merged.events,
    extraSecrets: getSecrets(),
  });

  const llmConfig = buildPostmortemLlmConfig({
    providerUrl: options.providerUrl,
    providerProtocol: options.providerProtocol,
    model: options.model,
    postmortemModel: options.postmortemModel,
    apiKey,
  });
  const enablePostmortemLlm =
    !noPostmortem && llmConfig !== null && !(finalReason === 'kernel_error' && !providerConfigured);
  let postmortemRes;
  try {
    postmortemRes = await generatePostmortem({
      promptMd,
      outDir,
      enableLlm: enablePostmortemLlm,
      llmConfig,
      ...(typeof options.fetchImpl === 'function' ? { fetchImpl: options.fetchImpl } : {}),
      extraSecrets: getSecrets(),
    });
  } catch (err) {
    const safeErr = redactSensitiveText(err instanceof Error ? err.message : String(err), getSecrets());
    options.onError?.(`Postmortem generation failed (non-fatal): ${safeErr}`);
    postmortemRes = {
      promptPath: join(outDir, 'postmortem-prompt.md'),
      postmortemPath: null,
      written: false,
      error: safeErr,
    };
  }

  return {
    runId,
    scenarioId: scenario.id,
    dryRun: false,
    outDir,
    dataDir,
    terminationReason: finalReason,
    scorecard,
    artifacts: {
      pluginsJsonPath,
      refereeEventsPath: referee ? refereeEventsPath : null,
      tapePath,
      scorecardPath,
      timelinePath,
      postmortemPromptPath: postmortemRes.promptPath,
      postmortemPath: postmortemRes.postmortemPath,
    },
  };
}

function resolveScenariosForCli(opts) {
  const selectors = [
    opts.scenario ? 'scenario' : null,
    opts.track ? 'track' : null,
    opts.mindcraft ? 'mindcraft' : null,
  ].filter(Boolean);

  if (selectors.length === 0) {
    throw new Error('Specify one of --scenario=<id>, --track=track-a|track-b, --mindcraft=<jsonPath>, --list, or --help');
  }
  if (selectors.length > 1) {
    throw new Error(`Conflicting selectors (${selectors.join(', ')}); pass only one of --scenario, --track, or --mindcraft`);
  }

  if (opts.scenario) {
    return [loadScenarioById(opts.scenario)];
  }
  if (opts.track) {
    return loadScenariosByTrack(opts.track);
  }
  return loadMindcraftFile(opts.mindcraft, {
    allowUnsafeSetupCommands: opts.allowUnsafeSetupCommands === true,
  });
}

function collectCliTopSecrets(argv) {
  const secrets = [];
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (typeof raw !== 'string') continue;
    let envName = null;
    if (raw.startsWith('--api-key-env=')) {
      envName = raw.slice('--api-key-env='.length).trim();
    } else if (raw === '--api-key-env' && typeof argv[i + 1] === 'string') {
      envName = argv[i + 1].trim();
    }
    if (envName) {
      const val = process.env[envName];
      if (typeof val === 'string' && val.trim() !== '') {
        secrets.push(val.trim());
      }
    }
  }
  return collectSensitiveSecrets(secrets);
}

/**
 * Programmatic CLI entrypoint for `run-goal-eval.mjs`.
 *
 * @param {readonly string[]} argv
 * @param {{ stdout?: (line: string) => void, stderr?: (line: string) => void }} [io]
 */
export async function runGoalEvalCli(argv = process.argv.slice(2), io = {}) {
  const writeOut = typeof io.stdout === 'function' ? io.stdout : (line) => console.log(line);

  const opts = parseCliArgs(argv);
  if (opts.help) {
    writeOut(formatHelpText());
    return { exitCode: 0, mode: 'help', results: [] };
  }
  if (opts.list) {
    writeOut(formatScenarioList());
    return { exitCode: 0, mode: 'list', results: [] };
  }

  const scenarios = resolveScenariosForCli(opts);
  const isBatch = scenarios.length > 1;
  const batchId = formatRunId(opts.track ?? 'mindcraft');
  const batchOutDir = isBatch ? resolve(opts.outDir || join(DEFAULT_RUNS_ROOT, batchId)) : null;

  const results = [];
  for (const scenario of scenarios) {
    const runId = formatRunId(scenario.id);
    const outDir = isBatch
      ? join(batchOutDir, scenario.id)
      : opts.outDir || join(DEFAULT_RUNS_ROOT, runId);
    const dataDir = isBatch
      ? (opts.dataDir ? join(opts.dataDir, scenario.id) : join(outDir, 'wisp-data'))
      : (opts.dataDir || join(outDir, 'wisp-data'));

    const res = await runSingleScenarioEval({
      scenario,
      runId,
      outDir,
      dataDir,
      mcHost: opts.mcHost,
      mcPort: opts.mcPort,
      mcVersion: opts.mcVersion,
      spectator: opts.spectator,
      spectatorFollow: opts.spectatorFollow,
      model: opts.model,
      providerUrl: opts.providerUrl,
      providerProtocol: opts.providerProtocol,
      apiKeyEnv: opts.apiKeyEnv,
      postmortemModel: opts.postmortemModel,
      maxMinutes: opts.maxMinutes,
      noPostmortem: opts.noPostmortem,
      dryRun: opts.dryRun,
      allowUnsafeSetupCommands: opts.allowUnsafeSetupCommands,
      wispDist: opts.wispDist,
      blackboxDir: opts.blackboxDir,
    });
    results.push(res);

    writeOut(
      `[${res.scenarioId}] runId=${res.runId} reason=${res.terminationReason} ` +
        `passed=${res.scorecard.passed} score=${res.scorecard.partialScore}`,
    );
    writeOut(`  outDir:            ${res.outDir}`);
    writeOut(`  wispDataDir:        ${res.dataDir}`);
    writeOut(`  pluginsJson:       ${res.artifacts.pluginsJsonPath}`);
    writeOut(`  tapeJsonl:         ${res.artifacts.tapePath}`);
    writeOut(`  scorecardJson:     ${res.artifacts.scorecardPath}`);
    writeOut(`  timelineMd:        ${res.artifacts.timelinePath}`);
    writeOut(`  postmortemPrompt:  ${res.artifacts.postmortemPromptPath}`);
    if (res.artifacts.postmortemPath) {
      writeOut(`  postmortemMd:      ${res.artifacts.postmortemPath}`);
    }
  }

  if (isBatch && batchOutDir) {
    await mkdir(batchOutDir, { recursive: true });
    const summaryPath = join(batchOutDir, 'batch-summary.json');
    const summaryPayload = results.map((r) => ({
      runId: r.runId,
      scenarioId: r.scenarioId,
      passed: r.scorecard.passed,
      partialScore: r.scorecard.partialScore,
      terminationReason: r.terminationReason,
      wallClockMs: r.scorecard.wallClockMs,
      outDir: r.outDir,
    }));
    await writeFile(summaryPath, `${JSON.stringify(summaryPayload, null, 2)}\n`, 'utf8');
    writeOut(`Batch summary:       ${summaryPath}`);
  }

  const hasInfraError = results.some(
    (r) =>
      r.terminationReason === 'kernel_error' ||
      r.terminationReason === 'referee_error' ||
      r.terminationReason === 'user_abort',
  );
  return {
    exitCode: opts.dryRun ? 0 : hasInfraError ? 1 : 0,
    mode: opts.dryRun ? 'dry-run' : 'live',
    results,
  };
}

function isDirectCliInvocation() {
  const argPath = process.argv[1];
  if (typeof argPath !== 'string' || argPath.trim() === '') return false;
  try {
    const resolvedArg = realpathSync(resolve(argPath));
    const resolvedSelf = realpathSync(fileURLToPath(import.meta.url));
    if (process.platform === 'win32') {
      return resolvedArg.toLowerCase() === resolvedSelf.toLowerCase();
    }
    return pathToFileURL(resolvedArg).href === pathToFileURL(resolvedSelf).href;
  } catch {
    return pathToFileURL(resolve(argPath)).href === import.meta.url;
  }
}

if (isDirectCliInvocation()) {
  const rawArgv = process.argv.slice(2);
  const topSecrets = collectCliTopSecrets(rawArgv);
  try {
    const outcome = await runGoalEvalCli(rawArgv);
    process.exitCode = outcome.exitCode;
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${redactSensitiveText(rawMsg, topSecrets)}`);
    process.exitCode = 1;
  }
}
