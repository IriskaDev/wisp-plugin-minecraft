/**
 * Postmortem diagnostic prompt builder and optional LLM report generator
 * for `@wisp/plugin-minecraft` L5 goal-driven evaluation.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  isPlainObject,
  redactSensitiveText,
  safeJsonStringify,
} from './types.mjs';

function clipText(text, maxChars) {
  if (typeof text !== 'string') return '';
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 14))}\n...[truncated]`;
}

function summarizeInline(text, maxChars = 280) {
  if (typeof text !== 'string') return '';
  const flat = text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, Math.max(0, maxChars - 12))}...[truncated]`;
}

function selectTranscriptExcerpts(events, scorecard, maxExcerpts) {
  if (!Array.isArray(events) || events.length === 0 || maxExcerpts <= 0) {
    return [];
  }

  const normalized = events.filter((e) => isPlainObject(e));
  const incidentTimes = [];
  for (const ev of normalized) {
    if (
      ev.type === 'breaker.triggered' ||
      ev.type === 'bot.death' ||
      ev.type === 'blackbox.dump'
    ) {
      incidentTimes.push(ev.tsMs);
    }
  }
  const bottleneckReqIds = new Set();
  for (const b of Array.isArray(scorecard?.bottlenecks) ? scorecard.bottlenecks : []) {
    if (typeof b?.requestId === 'string' && b.requestId !== '') {
      bottleneckReqIds.add(b.requestId);
    }
  }

  const thoughtsByReq = new Map();
  const toolsByReq = new Map();
  for (const ev of normalized) {
    const rid = ev.payload?.requestId;
    if (typeof rid !== 'string' || rid === '') continue;
    if (ev.type === 'llm.thought') {
      if (!thoughtsByReq.has(rid)) thoughtsByReq.set(rid, []);
      thoughtsByReq.get(rid).push(ev);
    } else if (ev.type === 'tool.call') {
      if (!toolsByReq.has(rid)) toolsByReq.set(rid, []);
      toolsByReq.get(rid).push(ev);
    }
  }

  const turns = normalized.filter((e) => e.type === 'llm.turn');
  if (turns.length === 0) {
    // Fallback to standalone thought/breaker/blackbox events if no llm.turn wrapper exists
    const standalone = normalized.filter(
      (e) =>
        e.type === 'llm.thought' ||
        e.type === 'breaker.triggered' ||
        e.type === 'blackbox.dump' ||
        e.type === 'bot.death',
    );
    return standalone.slice(-maxExcerpts).map((ev) => ({
      tsMs: ev.tsMs,
      entityId: ev.entityId ?? null,
      type: ev.type,
      summary: summarizeInline(JSON.stringify(ev.payload ?? {}), 360),
    }));
  }

  const scored = turns.map((turn, idx) => {
    const rid = turn.payload?.requestId ?? `turn-${idx}`;
    const rc = turn.payload?.resultCode ?? 'ok';
    const thoughts = thoughtsByReq.get(rid) ?? [];
    const calls = toolsByReq.get(rid) ?? [];
    let priority = 0;

    if (rc !== 'ok') priority += 50;
    if (calls.some((c) => Boolean(c.payload?.parseError))) priority += 45;
    if (bottleneckReqIds.has(rid)) priority += 35;
    if (incidentTimes.some((t) => Math.abs(t - turn.tsMs) <= 20_000)) priority += 40;
    if (idx === turns.length - 1) priority += 20;
    if (idx === 0) priority += 10;

    const thoughtSummary = thoughts
      .slice(-2)
      .map((th) => {
        const r = th.payload?.reasoning ? `reasoning="${summarizeInline(th.payload.reasoning, 160)}"` : '';
        const a = th.payload?.assistantText ? `text="${summarizeInline(th.payload.assistantText, 160)}"` : '';
        return [r, a].filter(Boolean).join(' ');
      })
      .filter(Boolean)
      .join(' | ');

    const toolSummary = calls
      .slice(0, 4)
      .map(
        (c) =>
          `${c.payload?.name ?? 'unknown'}(${summarizeInline(c.payload?.argumentsSummary ?? '', 80)})${c.payload?.parseError ? '[parseError]' : ''}`,
      )
      .join(', ');

    return {
      idx,
      priority,
      tsMs: turn.tsMs,
      entityId: turn.entityId ?? null,
      requestId: rid,
      resultCode: rc,
      modelId: turn.payload?.modelId ?? null,
      thoughtSummary,
      toolSummary,
    };
  });

  scored.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return a.idx - b.idx;
  });

  const picked = scored.slice(0, maxExcerpts).sort((a, b) => a.idx - b.idx);
  return picked.map((item) => ({
    turnNumber: item.idx + 1,
    tsMs: item.tsMs,
    entityId: item.entityId,
    requestId: item.requestId,
    modelId: item.modelId,
    resultCode: item.resultCode,
    thoughtSummary: item.thoughtSummary || '(none)',
    toolSummary: item.toolSummary || '(none)',
  }));
}

/**
 * Build a concise, redacted diagnostic prompt asking the 4 core postmortem
 * questions with explicit layered root-cause attribution categories.
 *
 * @param {{
 *   scenario: Record<string, any>,
 *   scorecard: Record<string, any>,
 *   timelineMd?: string,
 *   events?: readonly Record<string, any>[],
 *   maxTranscriptExcerpts?: number,
 *   extraSecrets?: readonly string[],
 * }} params
 */
export function buildPostmortemPrompt({
  scenario,
  scorecard,
  timelineMd = '',
  events = [],
  maxTranscriptExcerpts = 8,
  extraSecrets = [],
}) {
  const s = isPlainObject(scenario) ? scenario : {};
  const card = isPlainObject(scorecard) ? scorecard : {};
  const excerpts = selectTranscriptExcerpts(events, card, maxTranscriptExcerpts);

  const compactScorecard = {
    runId: card.runId ?? null,
    scenarioId: card.scenarioId ?? s.id ?? null,
    track: card.track ?? s.track ?? null,
    tier: card.tier ?? s.tier ?? null,
    passed: card.passed ?? false,
    partialScore: card.partialScore ?? 0,
    terminationReason: card.terminationReason ?? 'unknown',
    wallClockMs: card.wallClockMs ?? 0,
    tokens: card.tokens ?? null,
    requests: card.requests ?? null,
    avgTurnMs: card.avgTurnMs ?? 0,
    avgStepsPerTurn: card.avgStepsPerTurn ?? 0,
    deaths: card.deaths ?? 0,
    breaker: card.breaker ?? null,
    hygiene: card.hygiene ?? null,
    efficiency: card.efficiency ?? null,
    milestones: Array.isArray(card.milestones) ? card.milestones : [],
    bottlenecks: Array.isArray(card.bottlenecks) ? card.bottlenecks : [],
  };

  const parts = [];
  parts.push('# L5 Goal-Driven Evaluation Postmortem Analysis Request');
  parts.push('');
  parts.push('Analyze the following `@wisp/plugin-minecraft` evaluation run using objective evidence only.');
  parts.push('');
  parts.push('## Required Diagnostic Questions');
  parts.push('');
  parts.push('1. **Goal Completion & Path**: Did the agent complete all required milestones? Trace the exact milestone progression, key turning points, or where progress stalled/terminated.');
  parts.push('2. **Worst Time & Token Bottlenecks**: Identify the top time/token bottlenecks from the scorecard and timeline, quantifying wasted turns, idle gaps, or retries.');
  parts.push('3. **Layered Root-Cause Attribution**: Attribute every failure, inefficiency, or hygiene penalty strictly across these four layers (specify evidence for each applicable layer):');
  parts.push('   - `LLM 规划偏差`');
  parts.push('   - `Prompt与记忆上下文`');
  parts.push('   - `行为脚本逻辑`');
  parts.push('   - `小脑寻路与护栏`');
  parts.push('4. **Concrete Verifiable Action Items**: Propose specific, testable engineering or prompt changes with measurable verification criteria.');
  parts.push('');
  parts.push('## Scenario Spec Summary');
  parts.push('');
  parts.push(`- **ID**: ${s.id ?? compactScorecard.scenarioId ?? 'unknown'}`);
  parts.push(`- **Title**: ${s.title ?? ''}`);
  parts.push(`- **Track / Tier**: ${s.track ?? compactScorecard.track} / ${s.tier ?? compactScorecard.tier}`);
  parts.push(`- **Prompt**: ${clipText(String(s.prompt ?? ''), 1200)}`);
  parts.push('');
  parts.push('## Scorecard Summary (JSON)');
  parts.push('');
  parts.push('```json');
  parts.push(safeJsonStringify(compactScorecard, extraSecrets, 2));
  parts.push('```');
  parts.push('');

  if (excerpts.length > 0) {
    parts.push(`## Key Transcript Excerpts (up to ${maxTranscriptExcerpts})`);
    parts.push('');
    for (const ex of excerpts) {
      if (ex.turnNumber !== undefined) {
        parts.push(
          `- **Turn #${ex.turnNumber}** (req=${ex.requestId}, entity=${ex.entityId ?? 'default'}, model=${ex.modelId ?? '-'}, result=${ex.resultCode})`,
        );
        parts.push(`  - Thought: ${ex.thoughtSummary}`);
        parts.push(`  - Tools: ${ex.toolSummary}`);
      } else {
        parts.push(`- **${ex.type}** (ts=${ex.tsMs}, entity=${ex.entityId ?? 'default'}): ${ex.summary}`);
      }
    }
    parts.push('');
  }

  if (typeof timelineMd === 'string' && timelineMd.trim() !== '') {
    parts.push('## Condensed Timeline');
    parts.push('');
    parts.push(clipText(timelineMd, 6000));
    parts.push('');
  }

  return redactSensitiveText(parts.join('\n'), extraSecrets);
}

function resolveLlmProtocol(llmConfig) {
  const protocol = typeof llmConfig?.protocol === 'string' ? llmConfig.protocol.toLowerCase() : '';
  const urlHint = String(llmConfig?.endpoint ?? llmConfig?.url ?? llmConfig?.baseUrl ?? '').toLowerCase();
  if (protocol.includes('anthropic') || urlHint.endsWith('/messages')) {
    return 'anthropic-messages';
  }
  return 'openai-compatible';
}

function isAllowedLoopbackHostname(hostname) {
  const lower = String(hostname ?? '').toLowerCase();
  return lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

function validateRemoteEndpointBase(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('llmConfig.baseUrl (or url/endpoint) is not a valid URL');
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('llmConfig URL must not contain embedded username or password credentials');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('llmConfig URL must not contain query parameters or fragments');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`Unsupported llmConfig URL protocol: ${url.protocol}`);
  }
  if (url.protocol === 'http:' && !isAllowedLoopbackHostname(url.hostname)) {
    throw new Error(
      `Plaintext http llmConfig URL rejected for non-loopback host (${url.hostname}); use https:// or http://127.0.0.1`,
    );
  }
  if (!url.hostname) {
    throw new Error('llmConfig URL must specify a hostname');
  }
  return url.toString().replace(/\/+$/, '');
}

function resolveEndpointUrl(llmConfig, protocol) {
  const raw = String(llmConfig?.endpoint ?? llmConfig?.url ?? llmConfig?.baseUrl ?? '').trim();
  if (raw === '') {
    throw new Error('llmConfig.baseUrl (or url/endpoint) is required when enableLlm is true');
  }
  const noTrail = validateRemoteEndpointBase(raw);
  if (protocol === 'anthropic-messages') {
    if (noTrail.endsWith('/messages')) return noTrail;
    if (noTrail.endsWith('/v1')) return `${noTrail}/messages`;
    return `${noTrail}/v1/messages`;
  }
  if (noTrail.endsWith('/chat/completions')) return noTrail;
  return `${noTrail}/chat/completions`;
}

function extractOpenAiContent(data) {
  const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
  const content = choice?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function extractAnthropicContent(data) {
  if (typeof data?.content === 'string') return data.content;
  if (Array.isArray(data?.content)) {
    return data.content
      .filter((block) => isPlainObject(block) && (block.type === 'text' || typeof block.text === 'string'))
      .map((block) => block.text ?? '')
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/**
 * Write redacted `postmortem-prompt.md` to `outDir`, and optionally call an
 * OpenAI-compatible (`/chat/completions`) or Anthropic (`/v1/messages`) LLM
 * endpoint to generate and write redacted `postmortem.md`.
 *
 * When `enableLlm === false`, does NOT write a fake `postmortem.md`.
 *
 * @param {{
 *   promptMd: string,
 *   outDir: string,
 *   enableLlm?: boolean,
 *   llmConfig?: {
 *     protocol?: 'openai-compatible' | 'anthropic-messages' | string,
 *     baseUrl?: string,
 *     url?: string,
 *     endpoint?: string,
 *     apiKey?: string,
 *     model?: string,
 *     maxTokens?: number,
 *     temperature?: number,
 *     timeoutMs?: number,
 *     anthropicVersion?: string,
 *   } | null,
 *   fetchImpl?: typeof globalThis.fetch,
 *   extraSecrets?: readonly string[],
 * }} params
 */
export async function generatePostmortem({
  promptMd,
  outDir,
  enableLlm = false,
  llmConfig = null,
  fetchImpl = globalThis.fetch,
  extraSecrets = [],
}) {
  const apiKey = typeof llmConfig?.apiKey === 'string' ? llmConfig.apiKey : '';
  const combinedSecrets = [
    ...(Array.isArray(extraSecrets) ? extraSecrets : []),
    ...(apiKey !== '' ? [apiKey] : []),
  ];

  await mkdir(outDir, { recursive: true });
  const promptPath = join(outDir, 'postmortem-prompt.md');
  const redactedPrompt = redactSensitiveText(String(promptMd ?? ''), combinedSecrets);
  await writeFile(promptPath, redactedPrompt, 'utf8');

  if (enableLlm !== true) {
    return { promptPath, postmortemPath: null, written: false };
  }

  if (!isPlainObject(llmConfig)) {
    throw new TypeError('llmConfig must be a plain object when enableLlm is true');
  }
  if (typeof llmConfig.model !== 'string' || llmConfig.model.trim() === '') {
    throw new Error('llmConfig.model is required when enableLlm is true');
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('fetchImpl must be a function when enableLlm is true');
  }

  const protocol = resolveLlmProtocol(llmConfig);
  const endpointUrl = resolveEndpointUrl(llmConfig, protocol);
  const systemPrompt =
    'You are an objective Minecraft agent evaluation analyst. Answer concisely in Markdown covering goal path, bottlenecks, layered root-cause attribution (LLM 规划偏差 / Prompt与记忆上下文 / 行为脚本逻辑 / 小脑寻路与护栏), and verifiable action items.';

  const headers = { 'Content-Type': 'application/json' };
  let requestBody;

  if (protocol === 'anthropic-messages') {
    headers['anthropic-version'] =
      typeof llmConfig.anthropicVersion === 'string' && llmConfig.anthropicVersion !== ''
        ? llmConfig.anthropicVersion
        : '2023-06-01';
    if (apiKey !== '') {
      headers['x-api-key'] = apiKey;
    }
    requestBody = {
      model: llmConfig.model.trim(),
      max_tokens:
        typeof llmConfig.maxTokens === 'number' && Number.isFinite(llmConfig.maxTokens) && llmConfig.maxTokens > 0
          ? Math.floor(llmConfig.maxTokens)
          : 4096,
      system: systemPrompt,
      messages: [{ role: 'user', content: redactedPrompt }],
    };
  } else {
    if (apiKey !== '') {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    requestBody = {
      model: llmConfig.model.trim(),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: redactedPrompt },
      ],
      temperature:
        typeof llmConfig.temperature === 'number' && Number.isFinite(llmConfig.temperature)
          ? llmConfig.temperature
          : 0.2,
      ...(typeof llmConfig.maxTokens === 'number' &&
      Number.isFinite(llmConfig.maxTokens) &&
      llmConfig.maxTokens > 0
        ? { max_tokens: Math.floor(llmConfig.maxTokens) }
        : {}),
    };
  }

  const timeoutMs =
    typeof llmConfig.timeoutMs === 'number' && Number.isFinite(llmConfig.timeoutMs) && llmConfig.timeoutMs > 0
      ? llmConfig.timeoutMs
      : 60_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetchImpl(endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });
  } catch (err) {
    const safeMsg = redactSensitiveText(
      err instanceof Error ? err.message : String(err),
      combinedSecrets,
    );
    throw new Error(`Postmortem LLM request failed: ${safeMsg}`);
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    let errBody = '';
    try {
      errBody = await response.text();
    } catch {
      errBody = '';
    }
    const safeErrBody = redactSensitiveText(errBody, combinedSecrets);
    throw new Error(
      `Postmortem LLM HTTP ${response.status} ${response.statusText || ''}: ${clipText(safeErrBody, 500)}`.trim(),
    );
  }

  const data = await response.json();
  const rawReport =
    protocol === 'anthropic-messages' ? extractAnthropicContent(data) : extractOpenAiContent(data);
  if (typeof rawReport !== 'string' || rawReport.trim() === '') {
    throw new Error('Postmortem LLM returned empty content');
  }

  const redactedReport = redactSensitiveText(rawReport, combinedSecrets);
  const postmortemPath = join(outDir, 'postmortem.md');
  await writeFile(
    postmortemPath,
    redactedReport.endsWith('\n') ? redactedReport : `${redactedReport}\n`,
    'utf8',
  );

  return { promptPath, postmortemPath, written: true };
}
