/**
 * Deterministic scorecard and timeline Markdown generator for
 * `@wisp/plugin-minecraft` L5 goal-driven evaluation.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  SCHEMA_VERSION,
  TERMINATION_REASONS,
  TIERS,
  TRACK_IDS,
  isPlainObject,
  redactObject,
  redactSensitiveText,
  safeJsonStringify,
  validateScorecard,
} from './types.mjs';

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function firstNonNegNum(...values) {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  }
  return null;
}

function extractUsageTokens(usage) {
  if (!isPlainObject(usage)) return { input: 0, output: 0, total: 0, hasData: false };
  const input =
    firstNonNegNum(usage.inputTokens, usage.input_tokens, usage.prompt_tokens, usage.promptTokens) ?? 0;
  const output =
    firstNonNegNum(
      usage.outputTokens,
      usage.output_tokens,
      usage.completion_tokens,
      usage.completionTokens,
    ) ?? 0;
  const rawTotal = firstNonNegNum(usage.totalTokens, usage.total_tokens);
  const total = rawTotal !== null ? rawTotal : input + output;
  return {
    input,
    output,
    total,
    hasData: input > 0 || output > 0 || total > 0,
  };
}

function extractMilestoneId(payload) {
  if (!isPlainObject(payload)) return null;
  if (typeof payload.milestoneId === 'string' && payload.milestoneId !== '') return payload.milestoneId;
  if (typeof payload.id === 'string' && payload.id !== '') return payload.id;
  if (isPlainObject(payload.milestone) && typeof payload.milestone.id === 'string') {
    return payload.milestone.id;
  }
  return null;
}

function extractInventoryGainCount(payload) {
  if (!isPlainObject(payload)) return 0;
  if (typeof payload.addedCount === 'number' && Number.isFinite(payload.addedCount)) {
    return Math.max(0, payload.addedCount);
  }
  if (isPlainObject(payload.added)) {
    let sum = 0;
    for (const v of Object.values(payload.added)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) sum += v;
    }
    return sum;
  }
  if (Array.isArray(payload.added)) {
    return payload.added.length;
  }
  if (Array.isArray(payload.deltas)) {
    let sum = 0;
    for (const item of payload.deltas) {
      if (isPlainObject(item) && typeof item.delta === 'number' && item.delta > 0) {
        sum += item.delta;
      }
    }
    return sum;
  }
  if (typeof payload.delta === 'number' && Number.isFinite(payload.delta)) {
    return Math.max(0, payload.delta);
  }
  return 0;
}

function extractPosition(payload) {
  if (!isPlainObject(payload)) return null;
  const candidate = isPlainObject(payload.pos)
    ? payload.pos
    : isPlainObject(payload.position)
      ? payload.position
      : payload;
  if (
    typeof candidate.x === 'number' &&
    Number.isFinite(candidate.x) &&
    typeof candidate.y === 'number' &&
    Number.isFinite(candidate.y) &&
    typeof candidate.z === 'number' &&
    Number.isFinite(candidate.z)
  ) {
    return { x: candidate.x, y: candidate.y, z: candidate.z };
  }
  return null;
}

function maxPositionSpread(positions) {
  if (positions.length < 2) return 0;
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
  const dx = maxX - minX;
  const dy = maxY - minY;
  const dz = maxZ - minZ;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function normalizeBreaker(breakerEvents, terminationReason, endedAtMs) {
  const lastBreaker = breakerEvents.length > 0 ? breakerEvents[breakerEvents.length - 1] : null;
  if (lastBreaker !== null) {
    const p = isPlainObject(lastBreaker.payload) ? lastBreaker.payload : {};
    const reason =
      typeof p.reason === 'string' && p.reason !== ''
        ? p.reason
        : typeof p.code === 'string' && p.code !== ''
          ? p.code
          : typeof terminationReason === 'string' && terminationReason.startsWith('breaker_')
            ? terminationReason
            : 'breaker_stagnation';
    const detail =
      typeof p.detail === 'string'
        ? p.detail
        : typeof p.message === 'string'
          ? p.message
          : '';
    return {
      triggered: p.triggered === undefined ? true : Boolean(p.triggered),
      reason,
      detail,
      tsMs: isFiniteNum(p.tsMs) ? p.tsMs : lastBreaker.tsMs,
    };
  }

  if (typeof terminationReason === 'string' && terminationReason.startsWith('breaker_')) {
    return {
      triggered: true,
      reason: terminationReason,
      detail: 'Triggered by circuit breaker termination',
      tsMs: endedAtMs,
    };
  }

  return null;
}

function normalizeHygiene(hygieneEvents) {
  if (hygieneEvents.length === 0) {
    return { totalPenalty: 0, findings: [] };
  }

  let latestFull = null;
  for (let i = hygieneEvents.length - 1; i >= 0; i -= 1) {
    const p = hygieneEvents[i].payload;
    if (isPlainObject(p) && Array.isArray(p.findings)) {
      latestFull = p;
      break;
    }
  }

  if (latestFull !== null) {
    const findings = latestFull.findings
      .filter((f) => isPlainObject(f))
      .map((f) => ({
        kind: typeof f.kind === 'string' ? f.kind : 'unknown',
        passed: typeof f.passed === 'boolean' ? f.passed : true,
        penaltyApplied:
          typeof f.penaltyApplied === 'number' && Number.isFinite(f.penaltyApplied) && f.penaltyApplied >= 0
            ? f.penaltyApplied
            : 0,
        detail: typeof f.detail === 'string' ? f.detail : '',
      }));
    const summed = findings.reduce((acc, f) => acc + f.penaltyApplied, 0);
    const totalPenalty =
      typeof latestFull.totalPenalty === 'number' &&
      Number.isFinite(latestFull.totalPenalty) &&
      latestFull.totalPenalty >= 0
        ? latestFull.totalPenalty
        : summed;
    return { totalPenalty, findings };
  }

  const findings = [];
  let totalPenalty = 0;
  for (const ev of hygieneEvents) {
    const p = isPlainObject(ev.payload) ? ev.payload : {};
    const penaltyApplied =
      typeof p.penaltyApplied === 'number' && Number.isFinite(p.penaltyApplied) && p.penaltyApplied >= 0
        ? p.penaltyApplied
        : 0;
    totalPenalty += penaltyApplied;
    findings.push({
      kind: typeof p.kind === 'string' ? p.kind : 'unknown',
      passed: typeof p.passed === 'boolean' ? p.passed : penaltyApplied === 0,
      penaltyApplied,
      detail: typeof p.detail === 'string' ? p.detail : '',
    });
  }
  return { totalPenalty, findings };
}

function resolveTokensAndRequests({ quotaSummary, turnEvents, thoughtEvents, controlEvents }) {
  let txInput = 0;
  let txOutput = 0;
  let txTotal = 0;
  let txHasUsage = false;

  for (const ev of turnEvents) {
    const u = extractUsageTokens(ev.payload?.usage);
    if (u.hasData) {
      txInput += u.input;
      txOutput += u.output;
      txTotal += u.total;
      txHasUsage = true;
    }
  }

  if (!txHasUsage && thoughtEvents.length > 0) {
    for (const ev of thoughtEvents) {
      const u = extractUsageTokens(ev.payload?.usage);
      if (u.hasData) {
        txInput += u.input;
        txOutput += u.output;
        txTotal += u.total;
        txHasUsage = true;
      }
    }
  }

  const hasQuotaCalls =
    isPlainObject(quotaSummary) &&
    ((typeof quotaSummary.totalCalls === 'number' && quotaSummary.totalCalls > 0) ||
      (Array.isArray(quotaSummary.reserves) && quotaSummary.reserves.length > 0) ||
      (Array.isArray(quotaSummary.settles) && quotaSummary.settles.length > 0));

  const hasQuotaTokens =
    isPlainObject(quotaSummary) &&
    typeof quotaSummary.totalTokens === 'number' &&
    Number.isFinite(quotaSummary.totalTokens) &&
    quotaSummary.totalTokens > 0;

  let tokens = { input: 0, output: 0, total: 0 };
  if (hasQuotaTokens) {
    const input = firstNonNegNum(quotaSummary.totalInputTokens) ?? 0;
    const output = firstNonNegNum(quotaSummary.totalOutputTokens) ?? 0;
    const total = firstNonNegNum(quotaSummary.totalTokens) ?? input + output;
    tokens = { input, output, total };
  } else if (txHasUsage) {
    tokens = { input: txInput, output: txOutput, total: txTotal };
  } else {
    for (let i = controlEvents.length - 1; i >= 0; i -= 1) {
      const p = controlEvents[i].payload;
      const u = extractUsageTokens(p?.usage ?? p?.quota ?? p?.metrics?.usage);
      if (u.hasData) {
        tokens = { input: u.input, output: u.output, total: u.total };
        break;
      }
    }
  }

  let requests = { total: 0, ok: 0, failed: 0 };
  if (hasQuotaCalls) {
    const total = Math.max(
      Number.isSafeInteger(quotaSummary.totalCalls) ? quotaSummary.totalCalls : 0,
      Array.isArray(quotaSummary.reserves) ? quotaSummary.reserves.length : 0,
      Array.isArray(quotaSummary.settles) ? quotaSummary.settles.length : 0,
    );
    const ok =
      isPlainObject(quotaSummary.resultCodeCounts) &&
      Number.isSafeInteger(quotaSummary.resultCodeCounts.ok)
        ? Math.min(total, quotaSummary.resultCodeCounts.ok)
        : 0;
    requests = {
      total,
      ok,
      failed: Math.max(0, total - ok),
    };
  } else if (turnEvents.length > 0) {
    const total = turnEvents.length;
    let ok = 0;
    for (const ev of turnEvents) {
      const rc = ev.payload?.resultCode;
      if (rc === 'ok' || (rc === undefined && !ev.payload?.error)) {
        ok += 1;
      }
    }
    requests = {
      total,
      ok,
      failed: Math.max(0, total - ok),
    };
  }

  return { tokens, requests };
}

function buildQuotaLatencyMap(quotaSummary) {
  const map = new Map();
  if (!isPlainObject(quotaSummary)) return map;
  const reservesById = new Map();
  for (const r of Array.isArray(quotaSummary.reserves) ? quotaSummary.reserves : []) {
    if (isPlainObject(r) && typeof r.requestId === 'string') {
      reservesById.set(r.requestId, r);
    }
  }
  for (const s of Array.isArray(quotaSummary.settles) ? quotaSummary.settles : []) {
    if (!isPlainObject(s) || typeof s.requestId !== 'string') continue;
    const r = reservesById.get(s.requestId);
    if (r && isFiniteNum(s.recordAtMs) && isFiniteNum(r.recordAtMs) && s.recordAtMs >= r.recordAtMs) {
      map.set(s.requestId, s.recordAtMs - r.recordAtMs);
    }
  }
  return map;
}

function computeBottlenecks({
  events,
  turnMetrics,
  startedAtMs,
  endedAtMs,
  topN = 5,
}) {
  const candidates = [];

  for (const tm of turnMetrics) {
    if (tm.durationMs > 0) {
      candidates.push({
        kind: 'slow_turn',
        label: `Turn #${tm.turnIndex + 1} (${tm.requestId ?? 'no-req-id'})`,
        durationMs: Math.round(tm.durationMs),
        startTsMs: tm.startTsMs,
        endTsMs: tm.endTsMs,
        entityId: tm.entityId,
        requestId: tm.requestId,
        detail: `result=${tm.resultCode ?? 'unknown'}, steps=${tm.stepsCount}, productive=${tm.productive}`,
      });
    }
  }

  // Event timeline gaps
  if (events.length > 0) {
    const firstGap = events[0].tsMs - startedAtMs;
    if (firstGap >= 5_000) {
      candidates.push({
        kind: 'idle_gap',
        label: 'Startup gap before first event',
        durationMs: Math.round(firstGap),
        startTsMs: startedAtMs,
        endTsMs: events[0].tsMs,
        entityId: events[0].entityId ?? null,
        requestId: null,
        detail: `No telemetry between run start and ${events[0].type}`,
      });
    }
    for (let i = 1; i < events.length; i += 1) {
      const gap = events[i].tsMs - events[i - 1].tsMs;
      if (gap >= 5_000) {
        candidates.push({
          kind: 'idle_gap',
          label: `Telemetry gap (${events[i - 1].type} -> ${events[i].type})`,
          durationMs: Math.round(gap),
          startTsMs: events[i - 1].tsMs,
          endTsMs: events[i].tsMs,
          entityId: events[i].entityId ?? events[i - 1].entityId ?? null,
          requestId: null,
          detail: `${Math.round(gap)} ms elapsed between consecutive events`,
        });
      }
    }
    const tailGap = endedAtMs - events[events.length - 1].tsMs;
    if (tailGap >= 5_000) {
      candidates.push({
        kind: 'idle_gap',
        label: 'Tail gap after last event',
        durationMs: Math.round(tailGap),
        startTsMs: events[events.length - 1].tsMs,
        endTsMs: endedAtMs,
        entityId: null,
        requestId: null,
        detail: `No telemetry after ${events[events.length - 1].type}`,
      });
    }
  }

  // Contiguous unproductive turn segments
  let segStart = null;
  let segCount = 0;
  for (let i = 0; i < turnMetrics.length; i += 1) {
    const tm = turnMetrics[i];
    if (!tm.productive) {
      if (segStart === null) {
        segStart = tm;
        segCount = 1;
      } else {
        segCount += 1;
      }
    } else if (segStart !== null) {
      if (segCount >= 2) {
        const prev = turnMetrics[i - 1];
        candidates.push({
          kind: 'stalled_segment',
          label: `Unproductive streak (${segCount} turns: #${segStart.turnIndex + 1}..#${prev.turnIndex + 1})`,
          durationMs: Math.max(0, Math.round(prev.endTsMs - segStart.startTsMs)),
          startTsMs: segStart.startTsMs,
          endTsMs: prev.endTsMs,
          entityId: segStart.entityId,
          requestId: null,
          detail: `${segCount} consecutive turns with no milestone, inventory gain, or >=2m move`,
        });
      }
      segStart = null;
      segCount = 0;
    }
  }
  if (segStart !== null && segCount >= 2) {
    const prev = turnMetrics[turnMetrics.length - 1];
    candidates.push({
      kind: 'stalled_segment',
      label: `Unproductive streak (${segCount} turns: #${segStart.turnIndex + 1}..#${prev.turnIndex + 1})`,
      durationMs: Math.max(0, Math.round(prev.endTsMs - segStart.startTsMs)),
      startTsMs: segStart.startTsMs,
      endTsMs: prev.endTsMs,
      entityId: segStart.entityId,
      requestId: null,
      detail: `${segCount} consecutive turns with no milestone, inventory gain, or >=2m move`,
    });
  }

  for (const ev of events) {
    if (ev.type === 'blackbox.dump') {
      const p = isPlainObject(ev.payload) ? ev.payload : {};
      candidates.push({
        kind: 'blackbox_incident',
        label: `Blackbox dump: ${String(p.reason ?? 'unknown')}`,
        durationMs:
          typeof p.lastTick?.watchdogStalledMs === 'number' && Number.isFinite(p.lastTick.watchdogStalledMs)
            ? Math.round(p.lastTick.watchdogStalledMs)
            : 0,
        startTsMs: ev.tsMs,
        endTsMs: ev.tsMs,
        entityId: ev.entityId ?? null,
        requestId: null,
        detail: `consecutiveSetbacks=${p.stats?.consecutiveSetbacks ?? 0}, ticks=${p.tickCount ?? 0}`,
      });
    }
  }

  candidates.sort((a, b) => {
    if (b.durationMs !== a.durationMs) return b.durationMs - a.durationMs;
    if (a.startTsMs !== b.startTsMs) return a.startTsMs - b.startTsMs;
    return a.label.localeCompare(b.label);
  });

  return candidates.slice(0, Math.max(1, topN));
}

/**
 * Compute a deterministic Scorecard validated against `validateScorecard()` in `types.mjs`.
 *
 * @param {{
 *   runId: string,
 *   scenario: Record<string, any>,
 *   events?: readonly Record<string, any>[],
 *   quotaSummary?: Record<string, any> | null,
 *   terminationReason?: string,
 *   startedAtMs?: number,
 *   endedAtMs?: number,
 *   topNBottlenecks?: number,
 *   extraSecrets?: readonly string[],
 * }} params
 */
export function computeScorecard({
  runId,
  scenario,
  events = [],
  quotaSummary = null,
  terminationReason,
  startedAtMs,
  endedAtMs,
  topNBottlenecks = 5,
  entityAliases = null,
  extraSecrets = [],
}) {
  const normalizedEvents = Array.isArray(events)
    ? [...events].filter((e) => isPlainObject(e) && isFiniteNum(e.tsMs)).sort((a, b) => {
        if (a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
        const sa = isFiniteNum(a.seq) ? a.seq : 0;
        const sb = isFiniteNum(b.seq) ? b.seq : 0;
        return sa - sb;
      })
    : [];

  const resolvedRunId =
    typeof runId === 'string' && runId.trim() !== '' ? runId.trim() : 'eval-run-unknown';
  const scenarioObj = isPlainObject(scenario) ? scenario : {};
  const scenarioId =
    typeof scenarioObj.id === 'string' && scenarioObj.id.trim() !== ''
      ? scenarioObj.id.trim()
      : 'unknown-scenario';
  const track = TRACK_IDS.includes(scenarioObj.track) ? scenarioObj.track : 'track-a';
  const tier = TIERS.includes(scenarioObj.tier) ? scenarioObj.tier : 'tier-1';

  const minEventTs = normalizedEvents.length > 0 ? normalizedEvents[0].tsMs : null;
  const maxEventTs =
    normalizedEvents.length > 0 ? normalizedEvents[normalizedEvents.length - 1].tsMs : null;

  const resolvedStart = isFiniteNum(startedAtMs)
    ? startedAtMs
    : minEventTs !== null
      ? minEventTs
      : Date.now();
  const rawEnd = isFiniteNum(endedAtMs)
    ? endedAtMs
    : maxEventTs !== null
      ? maxEventTs
      : resolvedStart;
  const resolvedEnd = Math.max(resolvedStart, rawEnd);
  const wallClockMs = Math.max(0, resolvedEnd - resolvedStart);

  const turnEvents = normalizedEvents.filter((e) => e.type === 'llm.turn');
  const thoughtEvents = normalizedEvents.filter((e) => e.type === 'llm.thought');
  const toolCallEvents = normalizedEvents.filter((e) => e.type === 'tool.call');
  const milestoneEvents = normalizedEvents.filter((e) => e.type === 'milestone.reached');
  const deathEvents = normalizedEvents.filter((e) => e.type === 'bot.death');
  const hygieneEvents = normalizedEvents.filter((e) => e.type === 'hygiene.report');
  const breakerEvents = normalizedEvents.filter((e) => e.type === 'breaker.triggered');
  const controlEvents = normalizedEvents.filter((e) => e.type === 'control.snapshot');
  const refereePresence = normalizedEvents.some(
    (e) =>
      e.type === 'milestone.reached' ||
      e.type === 'bot.inventory_delta' ||
      e.type === 'bot.move_snapshot' ||
      e.type === 'hygiene.report',
  );

  // Earliest hit per milestone ID
  const reachedById = new Map();
  for (const ev of milestoneEvents) {
    const id = extractMilestoneId(ev.payload);
    if (!id || reachedById.has(id)) continue;
    const detail =
      typeof ev.payload?.detail === 'string'
        ? ev.payload.detail
        : typeof ev.payload?.title === 'string'
          ? ev.payload.title
          : '';
    reachedById.set(id, { tsMs: ev.tsMs, detail });
  }

  const rawMilestones = Array.isArray(scenarioObj.milestones) ? scenarioObj.milestones : [];
  const milestones = rawMilestones.map((m) => {
    const id = typeof m.id === 'string' ? m.id : 'unknown';
    const hit = reachedById.get(id);
    const weight = isFiniteNum(m.weight) && m.weight > 0 ? m.weight : 1;
    return {
      id,
      title: typeof m.title === 'string' ? m.title : id,
      kind: typeof m.kind === 'string' ? m.kind : 'custom_event',
      weight,
      optional: Boolean(m.optional),
      reached: hit !== undefined,
      reachedAtMs: hit !== undefined ? hit.tsMs : null,
      elapsedMs: hit !== undefined ? Math.max(0, hit.tsMs - resolvedStart) : null,
      detail: hit !== undefined ? hit.detail : null,
    };
  });

  const requiredMilestones = milestones.filter((m) => !m.optional);
  const allRequiredReached = requiredMilestones.every((m) => m.reached);

  const breaker = normalizeBreaker(breakerEvents, terminationReason, resolvedEnd);
  let resolvedTerminationReason = terminationReason;
  if (typeof resolvedTerminationReason !== 'string' || !TERMINATION_REASONS.includes(resolvedTerminationReason)) {
    if (breaker !== null && TERMINATION_REASONS.includes(breaker.reason)) {
      resolvedTerminationReason = breaker.reason;
    } else if (allRequiredReached) {
      resolvedTerminationReason = 'completed';
    } else {
      resolvedTerminationReason = 'user_abort';
    }
  }

  const passed = allRequiredReached && resolvedTerminationReason === 'completed';

  const reqWeightSum = requiredMilestones.reduce((acc, m) => acc + m.weight, 0);
  const reqReachedWeight = requiredMilestones
    .filter((m) => m.reached)
    .reduce((acc, m) => acc + m.weight, 0);
  const allWeightSum = milestones.reduce((acc, m) => acc + m.weight, 0);
  const allReachedWeight = milestones
    .filter((m) => m.reached)
    .reduce((acc, m) => acc + m.weight, 0);

  let baseMilestoneScore;
  if (reqWeightSum > 0) {
    baseMilestoneScore = allRequiredReached ? 100 : (reqReachedWeight / reqWeightSum) * 100;
  } else if (allWeightSum > 0) {
    baseMilestoneScore = (allReachedWeight / allWeightSum) * 100;
  } else {
    baseMilestoneScore = resolvedTerminationReason === 'completed' ? 100 : 0;
  }

  const hygiene = normalizeHygiene(hygieneEvents);
  const deathPenalty = deathEvents.length > 0 ? Math.min(20, deathEvents.length * 5) : 0;
  const partialScore = Math.max(
    0,
    Math.min(100, Math.round((baseMilestoneScore - hygiene.totalPenalty - deathPenalty) * 100) / 100),
  );

  const { tokens, requests } = resolveTokensAndRequests({
    quotaSummary,
    turnEvents,
    thoughtEvents,
    controlEvents,
  });

  // Steps per turn & turn durations
  const stepsByRequestId = new Map();
  const minStepTsByRequestId = new Map();
  const toolCallsByRequestId = new Map();

  for (const ev of thoughtEvents) {
    const rid = ev.payload?.requestId;
    if (typeof rid === 'string' && rid !== '') {
      if (!stepsByRequestId.has(rid)) stepsByRequestId.set(rid, new Set());
      stepsByRequestId.get(rid).add(ev.payload?.step ?? ev.seq);
      const prevMin = minStepTsByRequestId.get(rid);
      if (prevMin === undefined || ev.tsMs < prevMin) {
        minStepTsByRequestId.set(rid, ev.tsMs);
      }
    }
  }
  for (const ev of toolCallEvents) {
    const rid = ev.payload?.requestId;
    if (typeof rid === 'string' && rid !== '') {
      if (!stepsByRequestId.has(rid)) stepsByRequestId.set(rid, new Set());
      stepsByRequestId.get(rid).add(ev.payload?.step ?? ev.seq);
      if (!toolCallsByRequestId.has(rid)) toolCallsByRequestId.set(rid, []);
      toolCallsByRequestId.get(rid).push(ev);
      const prevMin = minStepTsByRequestId.get(rid);
      if (prevMin === undefined || ev.tsMs < prevMin) {
        minStepTsByRequestId.set(rid, ev.tsMs);
      }
    }
  }

  const quotaLatencyMap = buildQuotaLatencyMap(quotaSummary);

  const aliasMap = new Map();
  if (entityAliases instanceof Map) {
    for (const [k, v] of entityAliases.entries()) {
      aliasMap.set(String(k), String(v));
    }
  } else if (isPlainObject(entityAliases)) {
    for (const [k, v] of Object.entries(entityAliases)) {
      aliasMap.set(String(k), String(v));
    }
  }
  const canonicalEntityId = (rawId) => {
    if (rawId === null || rawId === undefined) return null;
    const key = String(rawId);
    return aliasMap.get(key) ?? key;
  };

  // Per-entity previous turn timestamp for inter-turn latency fallback
  const lastTurnByEntity = new Map();
  const turnMetrics = [];
  let totalStepsAcrossTurns = 0;
  let totalTurnDurationMs = 0;

  for (let i = 0; i < turnEvents.length; i += 1) {
    const ev = turnEvents[i];
    const entityKey = canonicalEntityId(ev.entityId) ?? '__default__';
    const rid = typeof ev.payload?.requestId === 'string' ? ev.payload.requestId : null;
    // Non-overlapping window per entity: (prevTurnTs, ev.tsMs]; final turn extends through resolvedEnd
    const hasPriorTurnSameEntity = lastTurnByEntity.has(entityKey);
    const prevTurnTs = lastTurnByEntity.get(entityKey) ?? resolvedStart;
    lastTurnByEntity.set(entityKey, ev.tsMs);

    const stepSetSize = rid && stepsByRequestId.has(rid) ? stepsByRequestId.get(rid).size : 0;
    const declaredSteps =
      typeof ev.payload?.reasoningStepCount === 'number' &&
      Number.isFinite(ev.payload.reasoningStepCount) &&
      ev.payload.reasoningStepCount >= 0
        ? ev.payload.reasoningStepCount
        : 0;
    const stepsCount = Math.max(stepSetSize, declaredSteps);
    totalStepsAcrossTurns += stepsCount;

    let durationMs = 0;
    if (isFiniteNum(ev.payload?.durationMs) && ev.payload.durationMs > 0) {
      durationMs = ev.payload.durationMs;
    } else if (isFiniteNum(ev.payload?.turnDurationMs) && ev.payload.turnDurationMs > 0) {
      durationMs = ev.payload.turnDurationMs;
    } else if (rid && quotaLatencyMap.has(rid) && quotaLatencyMap.get(rid) > 0) {
      durationMs = quotaLatencyMap.get(rid);
    } else if (rid && minStepTsByRequestId.has(rid) && ev.tsMs > minStepTsByRequestId.get(rid)) {
      durationMs = ev.tsMs - minStepTsByRequestId.get(rid);
    } else {
      durationMs = Math.max(0, ev.tsMs - prevTurnTs);
    }
    totalTurnDurationMs += durationMs;

    const hasLaterTurnSameEntity = turnEvents
      .slice(i + 1)
      .some((t) => (canonicalEntityId(t.entityId) ?? '__default__') === entityKey);
    const windowStart = prevTurnTs;
    const windowEnd = hasLaterTurnSameEntity ? ev.tsMs : resolvedEnd;
    const resultCode = typeof ev.payload?.resultCode === 'string' ? ev.payload.resultCode : 'ok';
    const failedTurn =
      resultCode === 'provider_error' ||
      resultCode === 'timeout' ||
      resultCode === 'format_failure' ||
      resultCode === 'cancelled' ||
      resultCode === 'not_dispatched';

    let productive = false;
    if (!failedTurn) {
      const positions = [];
      for (const candidate of normalizedEvents) {
        if (candidate.tsMs < windowStart || candidate.tsMs > windowEnd) continue;
        if (hasPriorTurnSameEntity && candidate.tsMs === windowStart && candidate.type !== 'llm.turn') {
          continue;
        }
        const candEntity = canonicalEntityId(candidate.entityId);
        if (
          ev.entityId !== null &&
          candEntity !== null &&
          candEntity !== entityKey
        ) {
          continue;
        }
        if (candidate.type === 'milestone.reached') {
          productive = true;
          break;
        }
        if (candidate.type === 'bot.inventory_delta' && extractInventoryGainCount(candidate.payload) > 0) {
          productive = true;
          break;
        }
        if (candidate.type === 'bot.move_snapshot') {
          const pos = extractPosition(candidate.payload);
          if (pos !== null) positions.push(pos);
        }
      }
      if (!productive && maxPositionSpread(positions) >= 2) {
        productive = true;
      }
      if (!productive && !refereePresence && rid && toolCallsByRequestId.has(rid)) {
        const calls = toolCallsByRequestId.get(rid);
        if (calls.some((c) => !c.payload?.parseError)) {
          productive = true;
        }
      }
    }

    turnMetrics.push({
      turnIndex: i,
      entityId: ev.entityId ?? null,
      requestId: rid,
      resultCode,
      stepsCount,
      durationMs,
      startTsMs: Math.min(windowStart, ev.tsMs),
      endTsMs: ev.tsMs,
      productive,
    });
  }

  const totalTurns = turnEvents.length > 0 ? turnEvents.length : requests.total;
  const productiveTurns = turnMetrics.filter((t) => t.productive).length;
  const productiveTurnRatio =
    totalTurns > 0
      ? Math.min(1, Math.max(0, Math.round((productiveTurns / totalTurns) * 10000) / 10000))
      : 0;

  const avgTurnMs =
    turnEvents.length > 0
      ? Math.round((totalTurnDurationMs / turnEvents.length) * 100) / 100
      : totalTurns > 0
        ? Math.round((wallClockMs / totalTurns) * 100) / 100
        : 0;

  const avgStepsPerTurn =
    turnEvents.length > 0
      ? Math.round((totalStepsAcrossTurns / turnEvents.length) * 100) / 100
      : 0;

  const bottlenecks = computeBottlenecks({
    events: normalizedEvents,
    turnMetrics,
    startedAtMs: resolvedStart,
    endedAtMs: resolvedEnd,
    topN: topNBottlenecks,
  });

  const scorecard = redactObject(
    {
      schemaVersion: SCHEMA_VERSION,
      runId: resolvedRunId,
      scenarioId,
      track,
      tier,
      passed,
      partialScore,
      terminationReason: resolvedTerminationReason,
      startedAtMs: resolvedStart,
      endedAtMs: resolvedEnd,
      wallClockMs,
      tokens,
      requests,
      avgTurnMs,
      avgStepsPerTurn,
      milestones,
      deaths: deathEvents.length,
      breaker,
      hygiene,
      efficiency: {
        totalTurns,
        productiveTurns,
        productiveTurnRatio,
      },
      bottlenecks,
    },
    extraSecrets,
  );

  const check = validateScorecard(scorecard);
  if (!check.ok) {
    throw new Error(`Internal scorecard validation failed: ${check.errors.join('; ')}`);
  }

  return scorecard;
}

function formatOffset(tsMs, startedAtMs) {
  const delta = Math.max(0, Math.round(tsMs - startedAtMs));
  const totalSec = Math.floor(delta / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  const ms = delta % 1000;
  return `+${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function truncateText(text, maxLen = 200) {
  if (typeof text !== 'string') return '';
  const singleLine = text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, Math.max(0, maxLen - 12))}...[truncated]`;
}

function escapeMdCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
}

/**
 * Render a plain technical Markdown timeline report covering run summary,
 * setup/prompt, chronological event timeline, bottlenecks, hygiene report,
 * and termination reason. Fully redacted via `redactSensitiveText`.
 *
 * @param {{
 *   runId?: string,
 *   scenario: Record<string, any>,
 *   scorecard: Record<string, any>,
 *   events?: readonly Record<string, any>[],
 *   extraSecrets?: readonly string[],
 * }} params
 */
export function renderTimelineMarkdown({
  runId,
  scenario,
  scorecard,
  events = [],
  extraSecrets = [],
}) {
  const s = isPlainObject(scenario) ? scenario : {};
  const card = isPlainObject(scorecard) ? scorecard : {};
  const resolvedRunId = runId || card.runId || 'eval-run-unknown';
  const startedAtMs = isFiniteNum(card.startedAtMs) ? card.startedAtMs : 0;
  const lines = [];

  lines.push(`# Evaluation Timeline: ${resolvedRunId}`);
  lines.push('');

  lines.push('## Run Summary');
  lines.push('');
  lines.push('| Field | Value |');
  lines.push('|---|---|');
  lines.push(`| Run ID | ${escapeMdCell(resolvedRunId)} |`);
  lines.push(`| Scenario | ${escapeMdCell(card.scenarioId ?? s.id ?? 'unknown')} (${escapeMdCell(s.title ?? '')}) |`);
  lines.push(`| Track / Tier | ${escapeMdCell(card.track ?? s.track ?? '')} / ${escapeMdCell(card.tier ?? s.tier ?? '')} |`);
  lines.push(`| Passed | ${card.passed === true ? 'PASS' : 'FAIL'} |`);
  lines.push(`| Partial Score | ${card.partialScore ?? 0} / 100 |`);
  lines.push(`| Termination Reason | ${escapeMdCell(card.terminationReason ?? 'unknown')} |`);
  lines.push(`| Wall Clock | ${card.wallClockMs ?? 0} ms |`);
  lines.push(
    `| Tokens (in / out / total) | ${card.tokens?.input ?? 0} / ${card.tokens?.output ?? 0} / ${card.tokens?.total ?? 0} |`,
  );
  lines.push(
    `| Requests (ok / total / failed) | ${card.requests?.ok ?? 0} / ${card.requests?.total ?? 0} / ${card.requests?.failed ?? 0} |`,
  );
  lines.push(`| Avg Turn Latency | ${card.avgTurnMs ?? 0} ms |`);
  lines.push(`| Avg Steps / Turn | ${card.avgStepsPerTurn ?? 0} |`);
  lines.push(`| Deaths | ${card.deaths ?? 0} |`);
  lines.push(
    `| Productive Turns | ${card.efficiency?.productiveTurns ?? 0} / ${card.efficiency?.totalTurns ?? 0} (${Math.round((card.efficiency?.productiveTurnRatio ?? 0) * 1000) / 10}%) |`,
  );
  lines.push('');

  lines.push('## Setup & Prompt');
  lines.push('');
  lines.push(`- **Entities**: ${s.entityCount ?? 1}`);
  if (s.playerName) {
    lines.push(`- **Player Name**: ${s.playerName}`);
  }
  lines.push(`- **Prompt**: ${s.prompt ? truncateText(String(s.prompt), 600) : '(none)'}`);
  lines.push('');
  if (Array.isArray(card.milestones) && card.milestones.length > 0) {
    lines.push('### Milestones');
    lines.push('');
    lines.push('| ID | Title | Kind | Weight | Optional | Reached | Elapsed (ms) |');
    lines.push('|---|---|---|---:|---|---|---:|');
    for (const m of card.milestones) {
      lines.push(
        `| ${escapeMdCell(m.id)} | ${escapeMdCell(m.title)} | ${escapeMdCell(m.kind)} | ${m.weight} | ${m.optional ? 'yes' : 'no'} | ${m.reached ? 'yes' : 'no'} | ${m.elapsedMs ?? '-'} |`,
      );
    }
    lines.push('');
  }

  lines.push('## Chronological Phase & Turn Timeline');
  lines.push('');

  const sortedEvents = Array.isArray(events)
    ? [...events].filter((e) => isPlainObject(e) && isFiniteNum(e.tsMs)).sort((a, b) => {
        if (a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
        return (a.seq ?? 0) - (b.seq ?? 0);
      })
    : [];

  if (sortedEvents.length === 0) {
    lines.push('_No events recorded._');
  } else {
    let moveCounter = 0;
    let lastLoggedDim = null;
    for (const ev of sortedEvents) {
      const offset = formatOffset(ev.tsMs, startedAtMs);
      const ent = ev.entityId ? `[${ev.entityId}] ` : '';
      const p = isPlainObject(ev.payload) ? ev.payload : {};

      switch (ev.type) {
        case 'run.start':
          lines.push(`- \`${offset}\` **run.start**: ${truncateText(JSON.stringify(p), 160)}`);
          break;
        case 'run.end':
          lines.push(`- \`${offset}\` **run.end**: ${truncateText(JSON.stringify(p), 160)}`);
          break;
        case 'llm.turn': {
          const u = extractUsageTokens(p.usage);
          lines.push(
            `- \`${offset}\` ${ent}**llm.turn** req=\`${p.requestId ?? '-'}\` model=\`${p.modelId ?? '-'}\` result=\`${p.resultCode ?? '-'}\` steps=${p.reasoningStepCount ?? 0} tokens=${u.total}`,
          );
          break;
        }
        case 'llm.thought': {
          const thought = p.reasoning ? `thought="${truncateText(p.reasoning, 180)}"` : '';
          const reply = p.assistantText ? `text="${truncateText(p.assistantText, 180)}"` : '';
          const summary = [thought, reply].filter(Boolean).join(' ');
          if (summary !== '') {
            lines.push(
              `  - \`${offset}\` ${ent}**llm.thought** (${p.phase ?? 'step'}#${p.step ?? 0}): ${summary}`,
            );
          }
          break;
        }
        case 'tool.call':
          lines.push(
            `  - \`${offset}\` ${ent}**tool.call** \`${p.name ?? 'unknown'}\` args=\`${truncateText(p.argumentsSummary ?? '', 140)}\`${p.parseError ? ` parseError=${truncateText(p.parseError, 80)}` : ''}`,
          );
          break;
        case 'tool.result':
          lines.push(
            `  - \`${offset}\` ${ent}**tool.result** \`${p.name ?? 'unknown'}\`: ${truncateText(JSON.stringify(p), 140)}`,
          );
          break;
        case 'milestone.reached':
          lines.push(
            `- \`${offset}\` ${ent}**MILESTONE REACHED** \`${extractMilestoneId(p) ?? 'unknown'}\`: ${truncateText(String(p.detail ?? p.title ?? ''), 180)}`,
          );
          break;
        case 'bot.death':
          lines.push(
            `- \`${offset}\` ${ent}**BOT DEATH**: ${truncateText(JSON.stringify(p), 180)}`,
          );
          break;
        case 'bot.inventory_delta': {
          const gain = extractInventoryGainCount(p);
          if (gain > 0 || p.removed) {
            lines.push(
              `- \`${offset}\` ${ent}**inventory_delta**: ${truncateText(JSON.stringify(p), 160)}`,
            );
          }
          break;
        }
        case 'bot.move_snapshot': {
          moveCounter += 1;
          const dim = typeof p.dimension === 'string' ? p.dimension : null;
          const dimChanged = dim !== null && dim !== lastLoggedDim;
          if (dim !== null) lastLoggedDim = dim;
          if (moveCounter === 1 || dimChanged || moveCounter % 15 === 0) {
            const pos = extractPosition(p);
            const posStr = pos
              ? `(${pos.x.toFixed(1)}, ${pos.y.toFixed(1)}, ${pos.z.toFixed(1)})`
              : '?';
            lines.push(
              `- \`${offset}\` ${ent}**move_snapshot** pos=${posStr}${dim ? ` dim=${dim}` : ''}${p.health !== undefined ? ` hp=${p.health}` : ''}`,
            );
          }
          break;
        }
        case 'blackbox.dump':
          lines.push(
            `- \`${offset}\` ${ent}**BLACKBOX DUMP** reason=\`${p.reason ?? 'unknown'}\` setbacks=${p.stats?.consecutiveSetbacks ?? 0} ticks=${p.tickCount ?? 0} events=${p.eventCount ?? 0}`,
          );
          break;
        case 'breaker.triggered':
          lines.push(
            `- \`${offset}\` ${ent}**CIRCUIT BREAKER TRIGGERED** reason=\`${p.reason ?? p.code ?? 'unknown'}\` detail="${truncateText(String(p.detail ?? p.message ?? ''), 200)}"`,
          );
          break;
        case 'spectator.sync':
          lines.push(
            `- \`${offset}\` **spectator.sync**: ${truncateText(JSON.stringify(p), 140)}`,
          );
          break;
        case 'hygiene.report':
          lines.push(
            `- \`${offset}\` **hygiene.report**: totalPenalty=${p.totalPenalty ?? 0}`,
          );
          break;
        case 'control.snapshot':
          lines.push(
            `- \`${offset}\` ${ent}**control.snapshot**: ${truncateText(JSON.stringify(p), 140)}`,
          );
          break;
        default:
          lines.push(
            `- \`${offset}\` ${ent}**${ev.type}**: ${truncateText(JSON.stringify(p), 140)}`,
          );
          break;
      }
    }
  }
  lines.push('');

  lines.push('## Bottlenecks (Top-N)');
  lines.push('');
  const bottlenecks = Array.isArray(card.bottlenecks) ? card.bottlenecks : [];
  if (bottlenecks.length === 0) {
    lines.push('_No bottlenecks detected._');
  } else {
    lines.push('| Rank | Kind | Label | Duration (ms) | Detail |');
    lines.push('|---:|---|---|---:|---|');
    bottlenecks.forEach((b, idx) => {
      lines.push(
        `| ${idx + 1} | ${escapeMdCell(b.kind)} | ${escapeMdCell(b.label)} | ${b.durationMs ?? 0} | ${escapeMdCell(b.detail)} |`,
      );
    });
  }
  lines.push('');

  lines.push('## World Hygiene Report');
  lines.push('');
  const totalPenalty = card.hygiene?.totalPenalty ?? 0;
  const findings = Array.isArray(card.hygiene?.findings) ? card.hygiene.findings : [];
  lines.push(`- **Total Hygiene Penalty**: ${totalPenalty}`);
  if (findings.length === 0) {
    lines.push('- No hygiene findings recorded.');
  } else {
    lines.push('');
    lines.push('| Check | Passed | Penalty | Detail |');
    lines.push('|---|---|---:|---|');
    for (const f of findings) {
      lines.push(
        `| ${escapeMdCell(f.kind)} | ${f.passed ? 'yes' : 'no'} | ${f.penaltyApplied ?? 0} | ${escapeMdCell(f.detail)} |`,
      );
    }
  }
  lines.push('');

  lines.push('## Termination Reason');
  lines.push('');
  lines.push(`- **Reason**: \`${card.terminationReason ?? 'unknown'}\``);
  if (card.breaker) {
    lines.push(
      `- **Breaker**: triggered=${card.breaker.triggered}, reason=\`${card.breaker.reason}\`, detail="${card.breaker.detail}"`,
    );
  } else {
    lines.push('- **Breaker**: not triggered');
  }
  lines.push('');

  return redactSensitiveText(lines.join('\n'), extraSecrets);
}

/**
 * Write redacted `scorecard.json` and `timeline.md` into `outDir`.
 *
 * @param {{
 *   outDir: string,
 *   scorecard: Record<string, any>,
 *   timelineMd: string,
 *   extraSecrets?: readonly string[],
 * }} params
 */
export async function writeScorecardArtifacts({
  outDir,
  scorecard,
  timelineMd,
  extraSecrets = [],
}) {
  await mkdir(outDir, { recursive: true });
  const scorecardPath = join(outDir, 'scorecard.json');
  const timelinePath = join(outDir, 'timeline.md');

  const scorecardJson = `${safeJsonStringify(scorecard, extraSecrets, 2)}\n`;
  const redactedTimeline = redactSensitiveText(String(timelineMd ?? ''), extraSecrets);

  await writeFile(scorecardPath, scorecardJson, 'utf8');
  await writeFile(timelinePath, redactedTimeline, 'utf8');

  return { scorecardPath, timelinePath };
}
