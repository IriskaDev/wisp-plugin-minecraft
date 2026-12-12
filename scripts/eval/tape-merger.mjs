/**
 * Multi-source telemetry merger and binary quota journal decoder for
 * `@wisp/plugin-minecraft` L5 goal-driven evaluation.
 *
 * Merges:
 *   1. Entity LLM transcripts (`<wispDataDir>/entities/<id>/transcripts/*.jsonl`)
 *   2. Binary quota journal (`<wispDataDir>/kernel/quota.journal` or legacy `<wispDataDir>/quota.journal`, WISPQL1 format)
 *   3. Referee events (`referee-events.jsonl` or FlightEvent[])
 *   4. Control snapshots (JSONL path or snapshot array)
 *   5. Optional cerebellum blackbox dumps (`tmp/blackbox/*.json`)
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { access, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import {
  FLIGHT_EVENT_TYPES,
  createFlightEvent,
  isPlainObject,
  redactObject,
  redactSensitiveText,
  safeJsonStringify,
} from './types.mjs';

export const QUOTA_JOURNAL_HEADER = Buffer.from('WISPQL1\n', 'ascii');
export const QUOTA_MAX_PAYLOAD_BYTES = 16 * 1024;
const QUOTA_LENGTH_BYTES = 4;
const QUOTA_HASH_BYTES = 32;

const SOURCE_ORDER = Object.freeze({
  'wisp.transcript': 0,
  'wisp.control': 1,
  'mc.referee': 2,
  'cerebellum.blackbox': 3,
});

function isEnoent(err) {
  return Boolean(err && typeof err === 'object' && err.code === 'ENOENT');
}

function emptyQuotaSummary(overrides = {}) {
  return {
    ok: true,
    records: [],
    reserves: [],
    settles: [],
    truncatedTailBytes: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalTokens: 0,
    totalCalls: 0,
    resultCodeCounts: {},
    errors: [],
    ...overrides,
  };
}

/**
 * Decode a `WISPQL1\n` binary quota journal buffer or file path.
 *
 * Matches `wisp/wisp/src/kernel/quota-ledger.ts`:
 *   - 7-byte ASCII header `"WISPQL1\n"`
 *   - Frames: `[uint32BE payloadLen (1..16384), payload UTF-8 JSON, 32-byte sha256(payload)]`
 *   - EOF mid-length / mid-payload / mid-digest on the last frame drops the incomplete tail
 *     and sets `truncatedTailBytes` without failing the valid prefix.
 *   - Header mismatch, invalid length, SHA-256 mismatch, or JSON parse failure records an error
 *     in `errors[]` and halts parsing.
 *
 * @param {Buffer | Uint8Array | string | URL} bufferOrPath
 */
export function decodeQuotaJournal(bufferOrPath) {
  let buffer;
  if (Buffer.isBuffer(bufferOrPath)) {
    buffer = bufferOrPath;
  } else if (bufferOrPath instanceof Uint8Array) {
    buffer = Buffer.from(bufferOrPath.buffer, bufferOrPath.byteOffset, bufferOrPath.byteLength);
  } else if (typeof bufferOrPath === 'string' || bufferOrPath instanceof URL) {
    try {
      buffer = readFileSync(bufferOrPath);
    } catch (err) {
      return emptyQuotaSummary({
        ok: false,
        errors: [`Failed to read quota journal: ${err instanceof Error ? err.message : String(err)}`],
      });
    }
  } else {
    return emptyQuotaSummary({
      ok: false,
      errors: ['decodeQuotaJournal expects a Buffer, Uint8Array, string path, or URL'],
    });
  }

  const records = [];
  const reserves = [];
  const settles = [];
  const errors = [];
  const resultCodeCounts = {};
  let truncatedTailBytes = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCalls = 0;

  if (buffer.byteLength < QUOTA_JOURNAL_HEADER.byteLength) {
    errors.push(
      `Quota journal header incomplete: expected ${QUOTA_JOURNAL_HEADER.byteLength} bytes, got ${buffer.byteLength}`,
    );
    return emptyQuotaSummary({ ok: false, errors });
  }

  if (!buffer.subarray(0, QUOTA_JOURNAL_HEADER.byteLength).equals(QUOTA_JOURNAL_HEADER)) {
    errors.push('Quota journal header mismatch: expected "WISPQL1\\n"');
    return emptyQuotaSummary({ ok: false, errors });
  }

  let offset = QUOTA_JOURNAL_HEADER.byteLength;
  while (offset < buffer.byteLength) {
    const rest = buffer.byteLength - offset;
    if (rest < QUOTA_LENGTH_BYTES) {
      truncatedTailBytes = rest;
      break;
    }

    const payloadLen = buffer.readUInt32BE(offset);
    if (payloadLen < 1 || payloadLen > QUOTA_MAX_PAYLOAD_BYTES) {
      errors.push(
        `Invalid quota journal frame length ${payloadLen} at offset ${offset} (expected 1..${QUOTA_MAX_PAYLOAD_BYTES})`,
      );
      break;
    }

    const frameEnd = offset + QUOTA_LENGTH_BYTES + payloadLen + QUOTA_HASH_BYTES;
    if (frameEnd > buffer.byteLength) {
      truncatedTailBytes = rest;
      break;
    }

    const payloadBytes = buffer.subarray(
      offset + QUOTA_LENGTH_BYTES,
      offset + QUOTA_LENGTH_BYTES + payloadLen,
    );
    const digestBytes = buffer.subarray(offset + QUOTA_LENGTH_BYTES + payloadLen, frameEnd);
    const expectedDigest = createHash('sha256').update(payloadBytes).digest();

    if (!expectedDigest.equals(digestBytes)) {
      errors.push(
        `Quota journal SHA-256 mismatch at offset ${offset} (payloadLen=${payloadLen})`,
      );
      break;
    }

    let parsed;
    try {
      parsed = JSON.parse(payloadBytes.toString('utf8'));
    } catch (err) {
      errors.push(
        `Quota journal JSON parse error at offset ${offset}: ${err instanceof Error ? err.message : String(err)}`,
      );
      break;
    }

    if (!isPlainObject(parsed)) {
      errors.push(`Quota journal frame at offset ${offset} is not a JSON object`);
      break;
    }

    records.push(parsed);
    if (parsed.kind === 'reserve') {
      reserves.push(parsed);
      const calls =
        typeof parsed.calls === 'number' && Number.isFinite(parsed.calls) && parsed.calls >= 0
          ? parsed.calls
          : 1;
      totalCalls += calls;
    } else if (parsed.kind === 'settle') {
      settles.push(parsed);
      if (typeof parsed.resultCode === 'string' && parsed.resultCode !== '') {
        resultCodeCounts[parsed.resultCode] = (resultCodeCounts[parsed.resultCode] ?? 0) + 1;
      }
      if (isPlainObject(parsed.usage)) {
        const inTok =
          typeof parsed.usage.inputTokens === 'number' && Number.isFinite(parsed.usage.inputTokens) && parsed.usage.inputTokens >= 0
            ? parsed.usage.inputTokens
            : 0;
        const outTok =
          typeof parsed.usage.outputTokens === 'number' && Number.isFinite(parsed.usage.outputTokens) && parsed.usage.outputTokens >= 0
            ? parsed.usage.outputTokens
            : 0;
        totalInputTokens += inTok;
        totalOutputTokens += outTok;
      }
    }

    offset = frameEnd;
  }

  return {
    ok: errors.length === 0,
    records,
    reserves,
    settles,
    truncatedTailBytes,
    totalInputTokens,
    totalOutputTokens,
    totalTokens: totalInputTokens + totalOutputTokens,
    totalCalls,
    resultCodeCounts,
    errors,
  };
}

function parseJsonlLines(content, { skipMalformedTrailing = true, skipMalformed = false, sourceLabel = 'jsonl', onWarning = null } = {}) {
  const rawLines = content.split(/\r?\n/);
  const nonEmptyEntries = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (trimmed !== '') {
      nonEmptyEntries.push({ lineNumber: i + 1, text: trimmed });
    }
  }

  const parsed = [];
  for (let idx = 0; idx < nonEmptyEntries.length; idx += 1) {
    const entry = nonEmptyEntries[idx];
    const isLastNonEmpty = idx === nonEmptyEntries.length - 1;
    try {
      parsed.push(JSON.parse(entry.text));
    } catch (err) {
      if (skipMalformed || (skipMalformedTrailing && isLastNonEmpty)) {
        if (typeof onWarning === 'function') {
          onWarning({
            source: sourceLabel,
            lineNumber: entry.lineNumber,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        continue;
      }
      throw new SyntaxError(
        `Invalid JSON at ${sourceLabel}:${entry.lineNumber}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return parsed;
}

function attachSortOrder(event, tieRank, orderIndex) {
  Object.defineProperty(event, '__sortMeta', {
    value: { tieRank, orderIndex },
    enumerable: false,
    configurable: true,
  });
  return event;
}

function getSortMeta(event, fallbackIndex) {
  return event && typeof event === 'object' && event.__sortMeta
    ? event.__sortMeta
    : { tieRank: 0, orderIndex: fallbackIndex };
}

function resolveFiniteTs(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Scan `<wispDataDir>/entities/<entityId>/transcripts/*.jsonl` and emit
 * `'llm.turn'`, `'llm.thought'`, and `'tool.call'` FlightEvent records.
 *
 * @param {string | null | undefined} wispDataDir
 * @param {{
 *   skipMalformedTrailing?: boolean,
 *   skipMalformed?: boolean,
 *   strict?: boolean,
 *   extraSecrets?: readonly string[],
 *   onWarning?: (info: { source: string, lineNumber: number, error: string }) => void,
 * }} [options]
 */
export async function readEntityTranscripts(wispDataDir, options = {}) {
  if (typeof wispDataDir !== 'string' || wispDataDir.trim() === '') {
    return [];
  }

  const skipMalformedTrailing =
    options.strict === true ? false : (options.skipMalformedTrailing ?? true);
  const skipMalformed = options.strict === true ? false : (options.skipMalformed ?? false);
  const extraSecrets = Array.isArray(options.extraSecrets) ? options.extraSecrets : [];
  const entitiesDir = join(wispDataDir, 'entities');

  let entityDirs;
  try {
    entityDirs = await readdir(entitiesDir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }

  const sortedEntities = entityDirs
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const events = [];
  let seqCounter = 0;

  for (const entityDirName of sortedEntities) {
    const transcriptsDir = join(entitiesDir, entityDirName, 'transcripts');
    let files;
    try {
      files = await readdir(transcriptsDir, { withFileTypes: true });
    } catch (err) {
      if (isEnoent(err)) continue;
      throw err;
    }

    const jsonlFiles = files
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    for (const fileName of jsonlFiles) {
      const fullPath = join(transcriptsDir, fileName);
      const rawContent = await readFile(fullPath, 'utf8');
      const records = parseJsonlLines(rawContent, {
        skipMalformedTrailing,
        skipMalformed,
        sourceLabel: fullPath,
        onWarning: options.onWarning,
      });

      for (const rec of records) {
        if (!isPlainObject(rec)) continue;
        const entityId =
          typeof rec.entityId === 'string' && rec.entityId.trim() !== ''
            ? rec.entityId
            : entityDirName;
        const turnTsMs = resolveFiniteTs(rec.recordedAtMs, 0);
        const steps = Array.isArray(rec.reasoningSteps) ? rec.reasoningSteps : [];

        const stepTimestamps = steps
          .map((s) => (isPlainObject(s) && typeof s.recordedAtMs === 'number' && Number.isFinite(s.recordedAtMs) ? s.recordedAtMs : null))
          .filter((n) => n !== null);
        const minStepTs = stepTimestamps.length > 0 ? Math.min(...stepTimestamps) : null;
        const inferredDurationMs =
          typeof rec.durationMs === 'number' && Number.isFinite(rec.durationMs) && rec.durationMs >= 0
            ? rec.durationMs
            : minStepTs !== null && turnTsMs >= minStepTs
              ? turnTsMs - minStepTs
              : null;

        const turnEvent = redactObject(
          createFlightEvent({
            tsMs: turnTsMs,
            seq: seqCounter,
            type: 'llm.turn',
            source: 'wisp.transcript',
            entityId,
            payload: {
              bootId: typeof rec.bootId === 'string' ? rec.bootId : basename(fileName, '.jsonl'),
              requestId: typeof rec.requestId === 'string' ? rec.requestId : null,
              taskType: typeof rec.taskType === 'string' ? rec.taskType : null,
              providerId: typeof rec.providerId === 'string' ? rec.providerId : null,
              modelId: typeof rec.modelId === 'string' ? rec.modelId : null,
              resultCode: typeof rec.resultCode === 'string' ? rec.resultCode : null,
              usage: rec.usage ?? null,
              prompt: typeof rec.prompt === 'string' ? rec.prompt : null,
              rawResponse: typeof rec.rawResponse === 'string' ? rec.rawResponse : null,
              segments: Array.isArray(rec.segments) ? rec.segments : [],
              sentEventIds: Array.isArray(rec.sentEventIds) ? rec.sentEventIds : [],
              reasoningStepCount: steps.length,
              durationMs: inferredDurationMs,
              recordedAtMs: turnTsMs,
            },
          }),
          extraSecrets,
        );
        attachSortOrder(turnEvent, 0, seqCounter);
        events.push(turnEvent);
        seqCounter += 1;

        for (let stepIdx = 0; stepIdx < steps.length; stepIdx += 1) {
          const step = steps[stepIdx];
          if (!isPlainObject(step)) continue;
          const stepTsMs = resolveFiniteTs(step.recordedAtMs, turnTsMs);
          const stepNum = typeof step.step === 'number' && Number.isFinite(step.step) ? step.step : stepIdx;
          const requestId =
            typeof step.requestId === 'string'
              ? step.requestId
              : typeof rec.requestId === 'string'
                ? rec.requestId
                : null;
          const phase = typeof step.phase === 'string' ? step.phase : 'step';
          const providerId =
            typeof step.providerId === 'string'
              ? step.providerId
              : typeof rec.providerId === 'string'
                ? rec.providerId
                : null;
          const modelId =
            typeof step.modelId === 'string'
              ? step.modelId
              : typeof rec.modelId === 'string'
                ? rec.modelId
                : null;
          const toolCalls = Array.isArray(step.toolCalls) ? step.toolCalls : [];
          const hasReasoning = typeof step.reasoning === 'string' && step.reasoning !== '';
          const hasAssistantText = typeof step.assistantText === 'string' && step.assistantText !== '';

          if (hasReasoning || hasAssistantText || toolCalls.length === 0) {
            const thoughtEvent = redactObject(
              createFlightEvent({
                tsMs: stepTsMs,
                seq: seqCounter,
                type: 'llm.thought',
                source: 'wisp.transcript',
                entityId,
                payload: {
                  bootId: typeof rec.bootId === 'string' ? rec.bootId : basename(fileName, '.jsonl'),
                  requestId,
                  step: stepNum,
                  phase,
                  providerId,
                  modelId,
                  reasoning: typeof step.reasoning === 'string' ? step.reasoning : null,
                  reasoningTruncated: step.reasoningTruncated === true,
                  assistantText: typeof step.assistantText === 'string' ? step.assistantText : '',
                  assistantTextTruncated: step.assistantTextTruncated === true,
                  stopReason: typeof step.stopReason === 'string' ? step.stopReason : null,
                  usage: step.usage ?? null,
                  toolCallCount: toolCalls.length,
                },
              }),
              extraSecrets,
            );
            attachSortOrder(thoughtEvent, 1, seqCounter);
            events.push(thoughtEvent);
            seqCounter += 1;
          }

          for (let tcIdx = 0; tcIdx < toolCalls.length; tcIdx += 1) {
            const tc = toolCalls[tcIdx];
            if (!isPlainObject(tc)) continue;
            let argumentsSummary = '';
            if (typeof tc.argumentsSummary === 'string') {
              argumentsSummary = tc.argumentsSummary;
            } else if (tc.arguments !== undefined) {
              try {
                argumentsSummary = JSON.stringify(tc.arguments) ?? '';
              } catch {
                argumentsSummary = String(tc.arguments);
              }
            }

            const callEvent = redactObject(
              createFlightEvent({
                tsMs: stepTsMs,
                seq: seqCounter,
                type: 'tool.call',
                source: 'wisp.transcript',
                entityId,
                payload: {
                  bootId: typeof rec.bootId === 'string' ? rec.bootId : basename(fileName, '.jsonl'),
                  requestId,
                  step: stepNum,
                  phase,
                  callId: typeof tc.callId === 'string' ? tc.callId : null,
                  name: typeof tc.name === 'string' && tc.name !== '' ? tc.name : 'unknown',
                  argumentsSummary,
                  ...(typeof tc.parseError === 'string' ? { parseError: tc.parseError } : {}),
                },
              }),
              extraSecrets,
            );
            attachSortOrder(callEvent, 2, seqCounter);
            events.push(callEvent);
            seqCounter += 1;
          }
        }
      }
    }
  }

  events.sort((a, b) => {
    if (a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
    const ma = getSortMeta(a, a.seq);
    const mb = getSortMeta(b, b.seq);
    if (ma.tieRank !== mb.tieRank) return ma.tieRank - mb.tieRank;
    return ma.orderIndex - mb.orderIndex;
  });

  return events.map((ev, index) => {
    const updated = { ...ev, seq: index };
    attachSortOrder(updated, getSortMeta(ev, index).tieRank, index);
    return updated;
  });
}

function inferBlackboxTs(data, fileName, fallbackMs) {
  if (typeof data.capturedAtMs === 'number' && Number.isFinite(data.capturedAtMs)) {
    return data.capturedAtMs;
  }
  if (typeof data.tsMs === 'number' && Number.isFinite(data.tsMs)) {
    return data.tsMs;
  }
  if (typeof data.timestampMs === 'number' && Number.isFinite(data.timestampMs)) {
    return data.timestampMs;
  }
  if (Array.isArray(data.ticks) && data.ticks.length > 0) {
    const last = data.ticks[data.ticks.length - 1];
    if (isPlainObject(last) && typeof last.tsMs === 'number' && Number.isFinite(last.tsMs)) {
      return last.tsMs;
    }
  }
  const match = /^(\d{10,16})(?:[-_.]|$)/.exec(fileName);
  if (match) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

/**
 * Optional reader for `tmp/blackbox/*.json` snapshots.
 * Returns `[]` silently when `blackboxDir` is absent or missing.
 *
 * @param {string | null | undefined} blackboxDir
 * @param {{ sinceMs?: number, untilMs?: number, extraSecrets?: readonly string[] }} [options]
 */
export async function readBlackboxDumps(blackboxDir, options = {}) {
  if (typeof blackboxDir !== 'string' || blackboxDir.trim() === '') {
    return [];
  }

  let entries;
  try {
    entries = await readdir(blackboxDir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err) || err?.code === 'ENOTDIR') return [];
    throw err;
  }

  const sinceMs = typeof options.sinceMs === 'number' && Number.isFinite(options.sinceMs) ? options.sinceMs : null;
  const untilMs = typeof options.untilMs === 'number' && Number.isFinite(options.untilMs) ? options.untilMs : null;
  const extraSecrets = Array.isArray(options.extraSecrets) ? options.extraSecrets : [];

  const jsonFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  const out = [];
  for (const fileName of jsonFiles) {
    const fullPath = join(blackboxDir, fileName);
    let raw;
    try {
      raw = await readFile(fullPath, 'utf8');
    } catch {
      continue;
    }

    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isPlainObject(data)) continue;

    let fallbackMs = 0;
    try {
      const st = await stat(fullPath);
      fallbackMs = Math.floor(st.mtimeMs);
    } catch {
      fallbackMs = 0;
    }

    const tsMs = inferBlackboxTs(data, fileName, fallbackMs);
    if (sinceMs !== null && tsMs < sinceMs) continue;
    if (untilMs !== null && tsMs > untilMs) continue;

    const ticks = Array.isArray(data.ticks) ? data.ticks : [];
    const bbEvents = Array.isArray(data.events) ? data.events : [];
    const lastTick = ticks.length > 0 && isPlainObject(ticks[ticks.length - 1]) ? ticks[ticks.length - 1] : null;

    const payload = {
      file: fileName,
      version: typeof data.version === 'number' ? data.version : 1,
      capturedAtMs: tsMs,
      reason: typeof data.reason === 'string' ? data.reason : 'unknown',
      ...(typeof data.extraReasonDetail === 'string' ? { extraReasonDetail: data.extraReasonDetail } : {}),
      stats: isPlainObject(data.stats) ? data.stats : { tickCount: ticks.length, eventCount: bbEvents.length },
      tickCount: ticks.length,
      eventCount: bbEvents.length,
      lastTick,
      events: bbEvents.slice(-50),
      hotbarItems: Array.isArray(data.hotbarItems) ? data.hotbarItems : [],
      protectedZones: Array.isArray(data.protectedZones) ? data.protectedZones : [],
      voxelSliceOrigin: isPlainObject(data.voxelSlice?.origin) ? data.voxelSlice.origin : null,
    };

    const ev = redactObject(
      createFlightEvent({
        tsMs,
        seq: out.length,
        type: 'blackbox.dump',
        source: 'cerebellum.blackbox',
        entityId: typeof data.entityId === 'string' ? data.entityId : null,
        payload,
      }),
      extraSecrets,
    );
    attachSortOrder(ev, 0, out.length);
    out.push(ev);
  }

  out.sort((a, b) => (a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : a.seq - b.seq));
  return out.map((ev, index) => {
    const updated = { ...ev, seq: index };
    attachSortOrder(updated, 0, index);
    return updated;
  });
}

/**
 * Read control snapshots from a JSONL/JSON file path or an in-memory array.
 *
 * @param {string | URL | readonly unknown[] | null | undefined} snapshotsPathOrArray
 * @param {{ extraSecrets?: readonly string[], skipMalformedTrailing?: boolean }} [options]
 */
export async function readControlSnapshots(snapshotsPathOrArray, options = {}) {
  if (snapshotsPathOrArray === null || snapshotsPathOrArray === undefined) {
    return [];
  }

  const extraSecrets = Array.isArray(options.extraSecrets) ? options.extraSecrets : [];
  const skipMalformedTrailing = options.skipMalformedTrailing ?? true;

  let items = [];
  if (Array.isArray(snapshotsPathOrArray)) {
    items = snapshotsPathOrArray;
  } else if (typeof snapshotsPathOrArray === 'string' || snapshotsPathOrArray instanceof URL) {
    let raw;
    try {
      raw = await readFile(snapshotsPathOrArray, 'utf8');
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }
    const trimmed = raw.trim();
    if (trimmed === '') return [];
    if (trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed);
      items = Array.isArray(parsed) ? parsed : [];
    } else {
      items = parseJsonlLines(raw, {
        skipMalformedTrailing,
        sourceLabel: String(snapshotsPathOrArray),
      });
    }
  } else {
    throw new TypeError('readControlSnapshots expects a file path, URL, array, or null/undefined');
  }

  const out = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!isPlainObject(item)) continue;

    const rawPayload =
      item.type === 'control.snapshot' && isPlainObject(item.payload) ? item.payload : item;
    const tsMs = resolveFiniteTs(
      item.tsMs ?? item.recordedAtMs ?? item.timestampMs ?? item.timestamp ?? rawPayload.tsMs ?? rawPayload.recordedAtMs,
      0,
    );
    const entityId =
      typeof item.entityId === 'string'
        ? item.entityId
        : typeof rawPayload.entityId === 'string'
          ? rawPayload.entityId
          : null;

    const ev = redactObject(
      createFlightEvent({
        tsMs,
        seq: out.length,
        type: 'control.snapshot',
        source: typeof item.source === 'string' && item.source.trim() !== '' ? item.source : 'wisp.control',
        entityId,
        payload: { ...rawPayload },
      }),
      extraSecrets,
    );
    attachSortOrder(ev, 0, out.length);
    out.push(ev);
  }

  out.sort((a, b) => (a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : a.seq - b.seq));
  return out.map((ev, index) => {
    const updated = { ...ev, seq: index };
    attachSortOrder(updated, 0, index);
    return updated;
  });
}

/**
 * Read referee FlightEvent records from a JSONL file or an array.
 *
 * @param {string | URL | readonly unknown[] | null | undefined} refereePathOrArray
 * @param {{ extraSecrets?: readonly string[], skipMalformedTrailing?: boolean }} [options]
 */
export async function readRefereeEvents(refereePathOrArray, options = {}) {
  if (refereePathOrArray === null || refereePathOrArray === undefined) {
    return [];
  }

  const extraSecrets = Array.isArray(options.extraSecrets) ? options.extraSecrets : [];
  const skipMalformedTrailing = options.skipMalformedTrailing ?? true;

  let items = [];
  if (Array.isArray(refereePathOrArray)) {
    items = refereePathOrArray;
  } else if (typeof refereePathOrArray === 'string' || refereePathOrArray instanceof URL) {
    let raw;
    try {
      raw = await readFile(refereePathOrArray, 'utf8');
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }
    if (raw.trim() === '') return [];
    items = parseJsonlLines(raw, {
      skipMalformedTrailing,
      sourceLabel: String(refereePathOrArray),
    });
  } else {
    throw new TypeError('readRefereeEvents expects a file path, URL, array, or null/undefined');
  }

  const out = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!isPlainObject(item)) continue;
    const type = typeof item.type === 'string' && FLIGHT_EVENT_TYPES.includes(item.type)
      ? item.type
      : null;
    if (type === null) continue;

    const tsMs = resolveFiniteTs(item.tsMs ?? item.recordedAtMs ?? item.timestampMs, 0);
    const source =
      typeof item.source === 'string' && item.source.trim() !== '' ? item.source : 'mc.referee';
    const entityId = typeof item.entityId === 'string' ? item.entityId : null;
    const payload = isPlainObject(item.payload) ? item.payload : {};

    const ev = redactObject(
      createFlightEvent({
        tsMs,
        seq: out.length,
        type,
        source,
        entityId,
        payload,
      }),
      extraSecrets,
    );
    attachSortOrder(ev, typeof item.seq === 'number' ? item.seq : out.length, out.length);
    out.push(ev);
  }

  return out;
}

function eventPhaseRank(type) {
  if (type === 'run.start') return -1;
  if (type === 'run.end') return 99;
  return 0;
}

/**
 * Merge all 4 telemetry sources (transcripts + quota.journal, referee events,
 * control snapshots, optional blackbox dumps) into chronologically sorted,
 * sequentially numbered, fully redacted `FlightEvent[]` plus decoded `quotaSummary`.
 *
 * @param {{
 *   wispDataDir?: string | null,
 *   quotaJournalPath?: string | null,
 *   refereeEventsPath?: string | readonly unknown[] | null,
 *   refereeEvents?: readonly unknown[] | null,
 *   controlSnapshots?: string | readonly unknown[] | null,
 *   blackboxDir?: string | null,
 *   sinceMs?: number,
 *   untilMs?: number,
 *   extraSecrets?: readonly string[],
 *   skipMalformedTrailing?: boolean,
 * }} [options]
 */
export async function mergeTelemetrySources(options = {}) {
  const extraSecrets = Array.isArray(options.extraSecrets) ? options.extraSecrets : [];
  const skipMalformedTrailing = options.skipMalformedTrailing ?? true;

  const transcriptEvents = await readEntityTranscripts(options.wispDataDir, {
    extraSecrets,
    skipMalformedTrailing,
  });

  const refereeInput = options.refereeEvents ?? options.refereeEventsPath ?? null;
  const refereeEvents = await readRefereeEvents(refereeInput, {
    extraSecrets,
    skipMalformedTrailing,
  });

  const controlEvents = await readControlSnapshots(options.controlSnapshots, {
    extraSecrets,
    skipMalformedTrailing,
  });

  const blackboxEvents = await readBlackboxDumps(options.blackboxDir, {
    sinceMs: options.sinceMs,
    untilMs: options.untilMs,
    extraSecrets,
  });

  let quotaSummary = emptyQuotaSummary({ missing: true });
  let resolvedQuotaPath = null;
  if (typeof options.quotaJournalPath === 'string' && options.quotaJournalPath.trim() !== '') {
    resolvedQuotaPath = options.quotaJournalPath.trim();
  } else if (typeof options.wispDataDir === 'string' && options.wispDataDir.trim() !== '') {
    const kernelPath = join(options.wispDataDir, 'kernel', 'quota.journal');
    const rootPath = join(options.wispDataDir, 'quota.journal');
    try {
      await access(kernelPath);
      resolvedQuotaPath = kernelPath;
    } catch {
      resolvedQuotaPath = rootPath;
    }
  }

  if (resolvedQuotaPath !== null) {
    let exists = false;
    try {
      await access(resolvedQuotaPath);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      const decoded = decodeQuotaJournal(resolvedQuotaPath);
      quotaSummary = {
        ...redactObject(decoded, extraSecrets),
        errors: decoded.errors.map((e) => redactSensitiveText(e, extraSecrets)),
      };
    }
  }

  const tagged = [];
  const pushBatch = (list, defaultSourceKey) => {
    for (let i = 0; i < list.length; i += 1) {
      const ev = list[i];
      const meta = getSortMeta(ev, i);
      tagged.push({
        event: ev,
        sourceRank: SOURCE_ORDER[defaultSourceKey] ?? 10,
        tieRank: meta.tieRank,
        orderIndex: meta.orderIndex,
      });
    }
  };

  pushBatch(transcriptEvents, 'wisp.transcript');
  pushBatch(controlEvents, 'wisp.control');
  pushBatch(refereeEvents, 'mc.referee');
  pushBatch(blackboxEvents, 'cerebellum.blackbox');

  tagged.sort((a, b) => {
    if (a.event.tsMs !== b.event.tsMs) return a.event.tsMs - b.event.tsMs;
    const phaseA = eventPhaseRank(a.event.type);
    const phaseB = eventPhaseRank(b.event.type);
    if (phaseA !== phaseB) return phaseA - phaseB;
    if (a.sourceRank !== b.sourceRank) return a.sourceRank - b.sourceRank;
    if (a.tieRank !== b.tieRank) return a.tieRank - b.tieRank;
    return a.orderIndex - b.orderIndex;
  });

  const events = tagged.map((item, idx) =>
    redactObject(
      createFlightEvent({
        tsMs: item.event.tsMs,
        seq: idx,
        type: item.event.type,
        source: item.event.source,
        entityId: item.event.entityId,
        payload: item.event.payload,
      }),
      extraSecrets,
    ),
  );

  const countsByType = {};
  const countsBySource = {};
  for (const ev of events) {
    countsByType[ev.type] = (countsByType[ev.type] ?? 0) + 1;
    countsBySource[ev.source] = (countsBySource[ev.source] ?? 0) + 1;
  }

  return {
    events,
    quotaSummary,
    stats: {
      totalEvents: events.length,
      transcriptEvents: transcriptEvents.length,
      refereeEvents: refereeEvents.length,
      controlEvents: controlEvents.length,
      blackboxEvents: blackboxEvents.length,
      countsByType,
      countsBySource,
    },
  };
}

/**
 * Write merged FlightEvent[] to JSONL with full redaction on every line.
 *
 * @param {string} outputPath
 * @param {readonly unknown[] | { events: readonly unknown[] }} events
 * @param {readonly string[]} [extraSecrets=[]]
 */
export async function writeMergedTape(outputPath, events, extraSecrets = []) {
  const list = Array.isArray(events)
    ? events
    : isPlainObject(events) && Array.isArray(events.events)
      ? events.events
      : [];

  await mkdir(dirname(outputPath), { recursive: true });
  const lines = list.map((ev) => safeJsonStringify(ev, extraSecrets));
  const text = lines.length > 0 ? `${lines.join('\n')}\n` : '';
  await writeFile(outputPath, text, 'utf8');
  return { outputPath, eventCount: list.length };
}
