/**
 * YSM (Yes Steve Model) 模型目录读取、`.ysm` 明文头解析与 MC 1.21.1 `/trigger` 数据包生成器。
 *
 * 职责与安全边界：
 *   1. 仅读取 `.ysm` 文件前 16 KiB 明文 `YSGP` UTF-8 头部提取 `<name>`、`<free>`、`Tips` 与 `<texture>`，
 *      不接触加密二进制载荷，也不维护任何角色名到模型的硬编码映射；
 *   2. 将 `.ysm` 元数据及 `wisp-ysm-catalog.json` 视作不可信数据，强制剥离控制字符、Bidi 覆写符、零宽字符、
 *      分节符与孤立代理对并按码点限长；错误详情不回显未清洗原值或宿主绝对路径；
 *   3. 严格校验 `objective`、`triggerId`、`fileName` 与 `modelId`，阻断引号逃逸、路径穿越与选择器注入；
 *   4. 基于同一份目录生成 MC 1.21.1（`pack_format: 48`）`/trigger` 服务端数据包，确保非 OP 实体可通过
 *      `/trigger <objective> set <triggerId>` 触发服务端执行 `ysm model set`。
 */

import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  YSM_DEFAULT_LOOP_EMOTE_DURATION_MS,
  YSM_DEFAULT_ONESHOT_EMOTE_DURATION_MS,
  YSM_DEFAULT_UNLABELED_EMOTE_DURATION_MS,
  YSM_MAX_EMOTE_ALIASES,
  YSM_MAX_EMOTE_DESC_CHARS,
  YSM_MAX_EMOTE_ID_CHARS,
  YSM_MAX_EMOTE_LABEL_CHARS,
  YSM_MAX_MODEL_EMOTES,
  YSM_MAX_EMOTE_DURATION_MS,
  YSM_MIN_EMOTE_DURATION_MS,
  YSM_SEMANTIC_EMOTE_TAGS,
  clampEmoteDurationMs,
  inferEmoteSemanticTag,
  isSafeYsmAnimId,
  isSemanticEmoteTag,
  loadYsmEmoteMetaFile,
  sanitizePackText,
  scanUnencryptedYsmFolder,
  scanUnencryptedYsmZip,
  type ParsedUnencryptedYsmModel,
  type YsmEmoteMetaConfig,
  type YsmEmoteSemanticTag,
  type YsmEmoteSlotSpec,
} from './ysm-pack-reader.js';

export {
  YSM_DEFAULT_LOOP_EMOTE_DURATION_MS,
  YSM_DEFAULT_ONESHOT_EMOTE_DURATION_MS,
  YSM_DEFAULT_UNLABELED_EMOTE_DURATION_MS,
  YSM_MAX_EMOTE_ALIASES,
  YSM_MAX_EMOTE_DESC_CHARS,
  YSM_MAX_EMOTE_ID_CHARS,
  YSM_MAX_EMOTE_LABEL_CHARS,
  YSM_MAX_MODEL_EMOTES,
  YSM_MAX_EMOTE_DURATION_MS,
  YSM_MIN_EMOTE_DURATION_MS,
  YSM_SEMANTIC_EMOTE_TAGS,
  clampEmoteDurationMs,
  inferEmoteSemanticTag,
  isSafeYsmAnimId,
  isSemanticEmoteTag,
  loadYsmEmoteMetaFile,
  sanitizePackText,
  scanUnencryptedYsmFolder,
  scanUnencryptedYsmZip,
  type ParsedUnencryptedYsmModel,
  type YsmEmoteMetaConfig,
  type YsmEmoteSemanticTag,
  type YsmEmoteSlotSpec,
};

/** 默认目录清单文件名。 */
export const YSM_CATALOG_FILE_NAME = 'wisp-ysm-catalog.json';

/** 默认 Minecraft 计分板 trigger 目标名（<=16 字符）。 */
export const YSM_DEFAULT_OBJECTIVE = 'wisp_ysm_pick';

/** 默认动作轮盘 Minecraft 计分板 trigger 目标名（<=16 字符）。 */
export const YSM_DEFAULT_EMOTE_OBJECTIVE = 'wisp_ysm_emote';

/** 默认重置为原版/默认模型的保留 triggerId。 */
export const YSM_DEFAULT_RESET_TRIGGER_ID = 999;

/** 默认停止当前额外动画的保留 triggerId（执行 `ysm play @s stop`）。 */
export const YSM_DEFAULT_EMOTE_STOP_TRIGGER_ID = 999;

/** 单个目录最多纳管的独立可触发动作槽位数量。 */
export const YSM_MAX_CATALOG_EMOTES = 128;

/** 加密 `.ysm` 在未提供 `--emote-meta` 时默认感知的标准轮盘槽位 ID。 */
export const YSM_FALLBACK_ENCRYPTED_EMOTE_SLOTS = [
  'extra0',
  'extra1',
  'extra2',
  'extra3',
  'extra4',
  'extra5',
  'extra6',
  'extra7',
] as const;

/** Minecraft 计分板目标名允许格式。 */
export const YSM_OBJECTIVE_RE = /^[A-Za-z0-9_.-]{1,16}$/;

/** 单个 `.ysm` 文件头最大读取字节数（16 KiB，仅读取明文头）。 */
export const YSM_MAX_HEADER_BYTES = 16_384;

/** `wisp-ysm-catalog.json` 最大允许体积（256 KiB）。 */
export const YSM_MAX_CATALOG_BYTES = 262_144;

/** 单个目录最多纳管的可选模型数量。 */
export const YSM_MAX_MODELS = 64;

/** 单个模型显示名称最大码点数。 */
export const YSM_MAX_NAME_CHARS = 80;

/** 单个模型描述（Tips）最大码点数。 */
export const YSM_MAX_TIPS_CHARS = 200;

/** 单个模型 ID 最大码点数。 */
export const YSM_MAX_MODEL_ID_CHARS = 128;

const YSM_MAX_TEXTURES = 16;
const YSM_MAX_TRIGGER_ID = 2_147_483_647;
const YSM_CATALOG_READ_CHUNK_BYTES = 16_384;
const NOFOLLOW_READ_FLAGS =
  fsConstants.O_RDONLY | (process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0));

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const UNSAFE_UNICODE_FORMAT_RE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0080-\u009f\u00a7\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff\ufffd]/g;
const WHITESPACE_COLLAPSE_RE = /[\s\u0085\u2028\u2029]+/g;
const DISALLOWED_MODEL_ID_CHARS_RE =
  /[\u0000-\u001f\u007f\u0080-\u009f\u00a7\u00ad\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff\ufffd"'\\:]/;
const SECTION_HEADER_RE = /^-{3,}\s*\[\s*([^\]]+?)\s*\]\s*-{3,}$/;
const TOP_LEVEL_NAME_RE = /^<name>\s+(.+)$/;
const TOP_LEVEL_FREE_RE = /^<free>\s+(true|false)\s*$/i;
const TEXTURE_LINE_RE = /^\s*<texture>\s+(.+?)\s+[0-9a-fA-F]{64}\s*$/;
const EXTRA_ANIM_LINE_RE = /^\s*<animation-extra>\s+(?:.+?\s+)?[0-9a-fA-F]{64}\s*$/i;
const AUXILIARY_TEXTURE_SUFFIX_RE = /\/(?:specular|normal|emissive)$/i;

/** 解析 `.ysm` 明文头所得的结构化元数据。 */
export interface YsmParsedHeader {
  readonly validMagic: boolean;
  readonly name: string | null;
  readonly free: boolean | null;
  readonly tips: string;
  readonly textures: readonly string[];
  readonly hasExtraAnimations: boolean;
}

/** 目录中可由 `/trigger <emoteObjective> set <triggerId>` 触发的动作条目。 */
export interface YsmCatalogEmote {
  readonly triggerId: number;
  readonly animId: string;
  readonly label: string;
  readonly description?: string;
  readonly aliases?: readonly string[];
  readonly semanticTag?: YsmEmoteSemanticTag | null;
  readonly loop: boolean;
  readonly defaultDurationMs: number;
  readonly labeled: boolean;
}

/** 单个可选 YSM 模型条目。 */
export interface YsmCatalogModel {
  readonly triggerId: number;
  readonly modelId: string;
  readonly fileName: string;
  readonly name: string;
  readonly free: boolean | null;
  readonly tips: string;
  readonly textures: readonly string[];
  readonly hasExtraAnimations?: boolean;
  readonly emotes?: readonly YsmEmoteSlotSpec[];
}

/** 服务端数据包与插件共享的 YSM 模型目录清单。 */
export interface YsmCatalog {
  readonly schemaVersion: 1;
  readonly objective: string;
  readonly resetTriggerId: number | null;
  readonly generatedAt: string | null;
  readonly models: readonly YsmCatalogModel[];
  readonly emoteObjective?: string;
  readonly emoteStopTriggerId?: number | null;
  readonly emotes?: readonly YsmCatalogEmote[];
  readonly defaultEmotes?: readonly YsmEmoteSlotSpec[];
}

export type YsmCatalogParseResult =
  | { readonly ok: true; readonly catalog: YsmCatalog }
  | { readonly ok: false; readonly reason: string; readonly detail: string };

export type YsmCatalogLoadResult =
  | { readonly ok: true; readonly catalog: YsmCatalog; readonly resolvedPath: string }
  | { readonly ok: false; readonly reason: string; readonly detail: string };

export interface YsmScanSkippedEntry {
  readonly fileName: string;
  readonly reason: string;
}

export interface ScanYsmCustomDirOptions {
  readonly objective?: string;
  readonly resetTriggerId?: number | null;
  readonly existingCatalog?: YsmCatalog | null;
  readonly generatedAt?: string | null;
  readonly emoteObjective?: string | null;
  readonly emoteStopTriggerId?: number | null;
  readonly emoteMeta?: YsmEmoteMetaConfig | null;
  readonly defaultModelDir?: string | null;
  readonly emotesMode?: 'auto' | 'always' | 'none';
}

export interface ScanYsmCustomDirResult {
  readonly catalog: YsmCatalog;
  readonly skipped: readonly YsmScanSkippedEntry[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidTriggerId(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= YSM_MAX_TRIGGER_ID
  );
}

function describeFsErrorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.trim() !== '' ? code.trim() : 'IO_ERROR';
}

/**
 * 校验 YSM 模型 ID 是否满足命令与路径安全约束：
 *   - 非空且无首尾空白，长度 <= 128 码点；
 *   - 不得为 `'default'`（留给重置槽位）；
 *   - 拒绝控制字符、Bidi 覆写符、零宽字符、孤立代理对、引号、反斜杠、冒号、`..` 片段、前导/尾随 `/`、`'.'` 段与前导 `@`。
 */
export function isSafeYsmModelId(id: string): boolean {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  if (trimmed === '' || trimmed !== id) return false;
  if (trimmed === 'default') return false;
  if ([...id].length > YSM_MAX_MODEL_ID_CHARS) return false;
  if (LONE_SURROGATE_RE.test(id)) {
    LONE_SURROGATE_RE.lastIndex = 0;
    return false;
  }
  LONE_SURROGATE_RE.lastIndex = 0;
  if (DISALLOWED_MODEL_ID_CHARS_RE.test(id)) return false;
  if (id.includes('..')) return false;
  if (id.startsWith('/') || id.endsWith('/') || id.startsWith('@')) return false;
  const segments = id.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || seg.startsWith('@')) {
      return false;
    }
  }
  return true;
}

/** 校验 `fileName` 字段必须为单层安全文件名（不允许子路径 `/`）。 */
function isSafeYsmFileName(fileName: string): boolean {
  return isSafeYsmModelId(fileName) && !fileName.includes('/');
}

/**
 * 清洗并按 Unicode 码点限长来自不可信 `.ysm` 文件头的文本，防止控制字符、Bidi 覆写、零宽符、格式化符与超长文本注入。
 */
export function sanitizeYsmText(raw: string, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  const stripped = raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(UNSAFE_UNICODE_FORMAT_RE, '')
    .replace(WHITESPACE_COLLAPSE_RE, ' ')
    .trim();
  if (stripped === '' || maxChars <= 0) return '';
  const codepoints = [...stripped];
  if (codepoints.length <= maxChars) return stripped;
  if (maxChars === 1) return codepoints[0] ?? '';
  return `${codepoints.slice(0, maxChars - 1).join('')}…`;
}

/**
 * 解析 `.ysm` 文件前导明文 UTF-8 头部（首行必须为 `YSGP`，至 `[ Codec Version ]` 分节终止）。
 */
export function parseYsmHeaderText(text: string): YsmParsedHeader {
  const withoutBom = text.replace(/^\uFEFF/, '');
  const lines = withoutBom.split(/\r?\n/);

  let validMagic = false;
  for (const line of lines) {
    const trimmed = line.replace(/\uFEFF/g, '').trim();
    if (trimmed === '') continue;
    validMagic = trimmed === 'YSGP';
    break;
  }

  if (!validMagic) {
    return {
      validMagic: false,
      name: null,
      free: null,
      tips: '',
      textures: [],
      hasExtraAnimations: false,
    };
  }

  let section = '';
  let name: string | null = null;
  let free: boolean | null = null;
  let hasExtraAnimations = false;
  const tipLines: string[] = [];
  const textures: string[] = [];
  const seenTextures = new Set<string>();

  for (const rawLine of lines) {
    const line = rawLine.replace(/\uFEFF/g, '');
    const trimmed = line.trim();

    const secMatch = SECTION_HEADER_RE.exec(trimmed);
    if (secMatch !== null) {
      section = (secMatch[1] ?? '').trim().toLowerCase();
      if (section === 'codec version') {
        break;
      }
      continue;
    }

    if (section === 'metadata') {
      if (name === null) {
        const nameMatch = TOP_LEVEL_NAME_RE.exec(line);
        if (nameMatch !== null) {
          const cleanName = sanitizeYsmText(nameMatch[1] ?? '', YSM_MAX_NAME_CHARS);
          if (cleanName !== '') {
            name = cleanName;
          }
          continue;
        }
      }
      if (free === null) {
        const freeMatch = TOP_LEVEL_FREE_RE.exec(line);
        if (freeMatch !== null) {
          free = (freeMatch[1] ?? '').toLowerCase() === 'true';
        }
      }
      continue;
    }

    if (section === 'tips') {
      if (trimmed !== '') {
        tipLines.push(trimmed);
      }
      continue;
    }

    if (section === 'source sha-256') {
      if (EXTRA_ANIM_LINE_RE.test(line)) {
        hasExtraAnimations = true;
        continue;
      }
      if (textures.length >= YSM_MAX_TEXTURES) continue;
      const texMatch = TEXTURE_LINE_RE.exec(line);
      if (texMatch !== null) {
        const texName = sanitizeYsmText(texMatch[1] ?? '', YSM_MAX_NAME_CHARS);
        if (
          texName === '' ||
          AUXILIARY_TEXTURE_SUFFIX_RE.test(texName) ||
          seenTextures.has(texName)
        ) {
          continue;
        }
        seenTextures.add(texName);
        textures.push(texName);
      }
    }
  }

  const tips = sanitizeYsmText(tipLines.join(' '), YSM_MAX_TIPS_CHARS);
  return {
    validMagic,
    name,
    free,
    tips,
    textures,
    hasExtraAnimations,
  };
}

/**
 * 仅读取指定 `.ysm` 常规文件的前 `YSM_MAX_HEADER_BYTES`（16 KiB）字节并解析其明文头部。
 */
export async function readYsmFileHeader(filePath: string): Promise<YsmParsedHeader> {
  const linkSt = await lstat(filePath);
  if (linkSt.isSymbolicLink() || !linkSt.isFile()) {
    throw new Error('目标模型路径不是常规文件（禁止符号链接）');
  }
  const fh = await open(filePath, NOFOLLOW_READ_FLAGS);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error('目标模型路径不是常规文件');
    }
    const buf = Buffer.alloc(YSM_MAX_HEADER_BYTES);
    let offset = 0;
    while (offset < YSM_MAX_HEADER_BYTES) {
      const { bytesRead } = await fh.read(buf, offset, YSM_MAX_HEADER_BYTES - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const text = buf.subarray(0, offset).toString('utf8');
    return parseYsmHeaderText(text);
  } finally {
    await fh.close();
  }
}

function parseCatalogEmoteSlot(
  rawSlot: unknown,
  contextLabel: string,
): { readonly ok: true; readonly slot: YsmEmoteSlotSpec } | { readonly ok: false; readonly reason: string; readonly detail: string } {
  if (!isPlainObject(rawSlot)) {
    return { ok: false, reason: 'catalog-invalid', detail: `${contextLabel} 必须为对象` };
  }
  const animId = rawSlot['animId'];
  if (typeof animId !== 'string' || !isSafeYsmAnimId(animId) || animId.trim().toLowerCase() === 'stop') {
    return { ok: false, reason: 'catalog-invalid', detail: `${contextLabel}.animId 不合法` };
  }
  const rawLabel = rawSlot['label'];
  if (typeof rawLabel !== 'string') {
    return { ok: false, reason: 'catalog-invalid', detail: `${contextLabel}.label 必须为字符串` };
  }
  const cleanLabel = sanitizePackText(rawLabel, YSM_MAX_EMOTE_LABEL_CHARS);
  const label = cleanLabel === '' ? sanitizePackText(animId, YSM_MAX_EMOTE_LABEL_CHARS) : cleanLabel;
  if (label === '') {
    return { ok: false, reason: 'catalog-invalid', detail: `${contextLabel}.label 清洗后不能为空` };
  }

  let description = '';
  if (rawSlot['description'] !== undefined && rawSlot['description'] !== null) {
    if (typeof rawSlot['description'] !== 'string') {
      return { ok: false, reason: 'catalog-invalid', detail: `${contextLabel}.description 必须为字符串` };
    }
    description = sanitizePackText(rawSlot['description'], YSM_MAX_EMOTE_DESC_CHARS);
  }

  const aliases: string[] = [];
  const seenAliases = new Set<string>();
  if (rawSlot['aliases'] !== undefined && rawSlot['aliases'] !== null) {
    if (!Array.isArray(rawSlot['aliases'])) {
      return { ok: false, reason: 'catalog-invalid', detail: `${contextLabel}.aliases 必须为字符串数组` };
    }
    for (const a of rawSlot['aliases']) {
      if (typeof a !== 'string') {
        return { ok: false, reason: 'catalog-invalid', detail: `${contextLabel}.aliases 元素必须为字符串` };
      }
      if (aliases.length >= YSM_MAX_EMOTE_ALIASES) continue;
      const cleanAlias = sanitizePackText(a, YSM_MAX_EMOTE_ID_CHARS);
      if (cleanAlias !== '' && !seenAliases.has(cleanAlias.toLowerCase())) {
        seenAliases.add(cleanAlias.toLowerCase());
        aliases.push(cleanAlias);
      }
    }
  }

  const rawSemantic = rawSlot['semanticTag'];
  let semanticTag: YsmEmoteSemanticTag | null | undefined;
  if (rawSemantic === undefined) {
    semanticTag = undefined;
  } else if (rawSemantic === null || isSemanticEmoteTag(rawSemantic)) {
    semanticTag = rawSemantic;
  } else {
    return { ok: false, reason: 'catalog-invalid', detail: `${contextLabel}.semanticTag 不受支持` };
  }

  const rawLoop = rawSlot['loop'];
  if (rawLoop !== undefined && typeof rawLoop !== 'boolean') {
    return { ok: false, reason: 'catalog-invalid', detail: `${contextLabel}.loop 必须为布尔值` };
  }
  const loop = rawLoop === true;
  const labeled = rawSlot['labeled'] !== false;
  const fallbackDur = !labeled
    ? YSM_DEFAULT_UNLABELED_EMOTE_DURATION_MS
    : loop
      ? YSM_DEFAULT_LOOP_EMOTE_DURATION_MS
      : YSM_DEFAULT_ONESHOT_EMOTE_DURATION_MS;
  const defaultDurationMs = clampEmoteDurationMs(rawSlot['defaultDurationMs'], fallbackDur);

  return {
    ok: true,
    slot: {
      animId,
      label,
      ...(description !== '' ? { description } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
      ...(semanticTag !== undefined ? { semanticTag } : {}),
      loop,
      defaultDurationMs,
      labeled,
    },
  };
}

function parseCatalogModelEmotesField(
  rawArr: unknown,
  fieldLabel: string,
  knownAnimIds: ReadonlySet<string> | null,
): { readonly ok: true; readonly slots: readonly YsmEmoteSlotSpec[] } | { readonly ok: false; readonly reason: string; readonly detail: string } {
  if (!Array.isArray(rawArr)) {
    return { ok: false, reason: 'catalog-invalid', detail: `${fieldLabel} 必须为数组` };
  }
  if (rawArr.length > YSM_MAX_MODEL_EMOTES) {
    return {
      ok: false,
      reason: 'catalog-invalid',
      detail: `${fieldLabel} 数量 ${rawArr.length} 超过上限 ${YSM_MAX_MODEL_EMOTES}`,
    };
  }
  const slots: YsmEmoteSlotSpec[] = [];
  const seen = new Set<string>();
  for (let j = 0; j < rawArr.length; j += 1) {
    const parsed = parseCatalogEmoteSlot(rawArr[j], `${fieldLabel}[${j}]`);
    if (!parsed.ok) return parsed;
    if (knownAnimIds === null || !knownAnimIds.has(parsed.slot.animId)) {
      return {
        ok: false,
        reason: 'catalog-invalid',
        detail: `${fieldLabel}[${j}].animId 未在 emotes 触发总表中注册`,
      };
    }
    if (seen.has(parsed.slot.animId)) {
      return {
        ok: false,
        reason: 'catalog-invalid',
        detail: `${fieldLabel}[${j}].animId 在同一模型内重复`,
      };
    }
    seen.add(parsed.slot.animId);
    slots.push(parsed.slot);
  }
  return { ok: true, slots };
}

/**
 * 校验并归一化从 JSON 读取的目录对象（错误细节仅给出字段位置，不回显未清洗原值）。
 */
export function parseYsmCatalogJson(raw: unknown): YsmCatalogParseResult {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: 'catalog-invalid', detail: '目录根值必须是 JSON 对象' };
  }

  if (raw['schemaVersion'] !== 1) {
    return {
      ok: false,
      reason: 'catalog-invalid',
      detail: '不支持的目录 schemaVersion（仅支持版本 1）',
    };
  }

  const objective = raw['objective'];
  if (typeof objective !== 'string' || !YSM_OBJECTIVE_RE.test(objective)) {
    return {
      ok: false,
      reason: 'catalog-invalid',
      detail: '无效的 trigger 目标名 objective（须为 1–16 位 ASCII 安全字符）',
    };
  }

  const rawReset = raw['resetTriggerId'];
  let resetTriggerId: number | null;
  if (rawReset === undefined || rawReset === null) {
    resetTriggerId = null;
  } else if (isValidTriggerId(rawReset)) {
    resetTriggerId = rawReset;
  } else {
    return {
      ok: false,
      reason: 'catalog-invalid',
      detail: `无效的 resetTriggerId（须为 null 或 1..${YSM_MAX_TRIGGER_ID} 整数）`,
    };
  }

  const rawGeneratedAt = raw['generatedAt'];
  let generatedAt: string | null = null;
  if (rawGeneratedAt !== undefined && rawGeneratedAt !== null) {
    if (typeof rawGeneratedAt !== 'string') {
      return { ok: false, reason: 'catalog-invalid', detail: 'generatedAt 必须为字符串或 null' };
    }
    const cleanGen = sanitizeYsmText(rawGeneratedAt, 64);
    generatedAt = cleanGen === '' ? null : cleanGen;
  }

  let emoteObjective: string | undefined;
  const rawEmoteObjective = raw['emoteObjective'];
  if (rawEmoteObjective !== undefined && rawEmoteObjective !== null) {
    if (typeof rawEmoteObjective !== 'string' || !YSM_OBJECTIVE_RE.test(rawEmoteObjective)) {
      return {
        ok: false,
        reason: 'catalog-invalid',
        detail: '无效的 emoteObjective（须为 1–16 位 ASCII 安全字符）',
      };
    }
    if (rawEmoteObjective === objective) {
      return {
        ok: false,
        reason: 'catalog-invalid',
        detail: 'emoteObjective 不得与模型选择 objective 相同',
      };
    }
    emoteObjective = rawEmoteObjective;
  }

  let emoteStopTriggerId: number | null | undefined;
  const rawEmoteStop = raw['emoteStopTriggerId'];
  if (rawEmoteStop === null) {
    emoteStopTriggerId = null;
  } else if (rawEmoteStop !== undefined) {
    if (!isValidTriggerId(rawEmoteStop)) {
      return {
        ok: false,
        reason: 'catalog-invalid',
        detail: `无效的 emoteStopTriggerId（须为 null 或 1..${YSM_MAX_TRIGGER_ID} 整数）`,
      };
    }
    emoteStopTriggerId = rawEmoteStop;
  }

  let catalogEmotes: YsmCatalogEmote[] | undefined;
  const knownEmoteAnimIds = new Set<string>();
  const rawCatalogEmotes = raw['emotes'];
  if (rawCatalogEmotes !== undefined && rawCatalogEmotes !== null) {
    if (!Array.isArray(rawCatalogEmotes)) {
      return { ok: false, reason: 'catalog-invalid', detail: 'emotes 必须为数组' };
    }
    if (rawCatalogEmotes.length > YSM_MAX_CATALOG_EMOTES) {
      return {
        ok: false,
        reason: 'catalog-invalid',
        detail: `emotes 数量 ${rawCatalogEmotes.length} 超过上限 ${YSM_MAX_CATALOG_EMOTES}`,
      };
    }
    if (rawCatalogEmotes.length > 0 && emoteObjective === undefined) {
      return {
        ok: false,
        reason: 'catalog-invalid',
        detail: '存在 emotes 条目时必须指定有效的 emoteObjective',
      };
    }
    catalogEmotes = [];
    const seenEmoteTriggerIds = new Set<number>();
    for (let i = 0; i < rawCatalogEmotes.length; i += 1) {
      const item = rawCatalogEmotes[i];
      if (!isPlainObject(item)) {
        return { ok: false, reason: 'catalog-invalid', detail: `emotes[${i}] 必须为对象` };
      }
      const triggerId = item['triggerId'];
      if (!isValidTriggerId(triggerId)) {
        return {
          ok: false,
          reason: 'catalog-invalid',
          detail: `emotes[${i}].triggerId 必须为 1..${YSM_MAX_TRIGGER_ID} 的安全整数`,
        };
      }
      if (emoteStopTriggerId !== undefined && emoteStopTriggerId !== null && triggerId === emoteStopTriggerId) {
        return {
          ok: false,
          reason: 'catalog-invalid',
          detail: `emotes[${i}].triggerId 与 emoteStopTriggerId 冲突`,
        };
      }
      if (seenEmoteTriggerIds.has(triggerId)) {
        return { ok: false, reason: 'catalog-invalid', detail: `emotes[${i}].triggerId 重复` };
      }
      const parsedSlot = parseCatalogEmoteSlot(item, `emotes[${i}]`);
      if (!parsedSlot.ok) return parsedSlot;
      if (knownEmoteAnimIds.has(parsedSlot.slot.animId)) {
        return { ok: false, reason: 'catalog-invalid', detail: `emotes[${i}].animId 重复` };
      }
      seenEmoteTriggerIds.add(triggerId);
      knownEmoteAnimIds.add(parsedSlot.slot.animId);
      catalogEmotes.push({
        triggerId,
        ...parsedSlot.slot,
      });
    }
  }

  let defaultEmotes: readonly YsmEmoteSlotSpec[] | undefined;
  const rawDefaultEmotes = raw['defaultEmotes'];
  if (rawDefaultEmotes !== undefined && rawDefaultEmotes !== null) {
    const parsedDef = parseCatalogModelEmotesField(
      rawDefaultEmotes,
      'defaultEmotes',
      catalogEmotes !== undefined ? knownEmoteAnimIds : null,
    );
    if (!parsedDef.ok) return parsedDef;
    defaultEmotes = parsedDef.slots;
  }

  const rawModels = raw['models'];
  if (!Array.isArray(rawModels)) {
    return { ok: false, reason: 'catalog-invalid', detail: 'models 必须为数组' };
  }
  if (rawModels.length > YSM_MAX_MODELS) {
    return {
      ok: false,
      reason: 'catalog-invalid',
      detail: `模型数量 ${rawModels.length} 超过上限 ${YSM_MAX_MODELS}`,
    };
  }

  const models: YsmCatalogModel[] = [];
  const seenTriggerIds = new Set<number>();
  const seenModelIds = new Set<string>();

  for (let i = 0; i < rawModels.length; i += 1) {
    const item = rawModels[i];
    if (!isPlainObject(item)) {
      return { ok: false, reason: 'catalog-invalid', detail: `models[${i}] 必须为对象` };
    }

    const triggerId = item['triggerId'];
    if (!isValidTriggerId(triggerId)) {
      return {
        ok: false,
        reason: 'catalog-invalid',
        detail: `models[${i}].triggerId 必须为 1..${YSM_MAX_TRIGGER_ID} 的安全整数`,
      };
    }
    if (resetTriggerId !== null && triggerId === resetTriggerId) {
      return {
        ok: false,
        reason: 'catalog-invalid',
        detail: `models[${i}].triggerId 与 resetTriggerId 冲突`,
      };
    }
    if (seenTriggerIds.has(triggerId)) {
      return {
        ok: false,
        reason: 'catalog-invalid',
        detail: `models[${i}].triggerId 重复`,
      };
    }

    const modelId = item['modelId'];
    if (typeof modelId !== 'string' || !isSafeYsmModelId(modelId)) {
      return {
        ok: false,
        reason: 'catalog-invalid',
        detail: `models[${i}].modelId 格式不合法`,
      };
    }
    if (seenModelIds.has(modelId)) {
      return {
        ok: false,
        reason: 'catalog-invalid',
        detail: `models[${i}].modelId 存在重复条目`,
      };
    }

    const rawFileName = item['fileName'];
    let fileName: string;
    if (rawFileName === undefined) {
      const derived = basename(modelId);
      if (!isSafeYsmFileName(derived)) {
        return {
          ok: false,
          reason: 'catalog-invalid',
          detail: `models[${i}].modelId 末段文件名不合法`,
        };
      }
      fileName = derived;
    } else if (typeof rawFileName === 'string' && isSafeYsmFileName(rawFileName)) {
      fileName = rawFileName;
    } else {
      return {
        ok: false,
        reason: 'catalog-invalid',
        detail: `models[${i}].fileName 不合法`,
      };
    }

    const rawName = item['name'];
    if (typeof rawName !== 'string') {
      return {
        ok: false,
        reason: 'catalog-invalid',
        detail: `models[${i}].name 必须为字符串`,
      };
    }
    const sanitizedName = sanitizeYsmText(rawName, YSM_MAX_NAME_CHARS);
    const name = sanitizedName === '' ? sanitizeYsmText(modelId, YSM_MAX_NAME_CHARS) : sanitizedName;

    const rawFree = item['free'];
    let free: boolean | null;
    if (rawFree === undefined || rawFree === null) {
      free = null;
    } else if (typeof rawFree === 'boolean') {
      free = rawFree;
    } else {
      return {
        ok: false,
        reason: 'catalog-invalid',
        detail: `models[${i}].free 必须为布尔值或 null`,
      };
    }

    const rawTips = item['tips'];
    let tips = '';
    if (rawTips !== undefined && rawTips !== null) {
      if (typeof rawTips !== 'string') {
        return {
          ok: false,
          reason: 'catalog-invalid',
          detail: `models[${i}].tips 必须为字符串`,
        };
      }
      tips = sanitizeYsmText(rawTips, YSM_MAX_TIPS_CHARS);
    }

    const rawTextures = item['textures'];
    const textures: string[] = [];
    const seenTextures = new Set<string>();
    if (rawTextures !== undefined && rawTextures !== null) {
      if (!Array.isArray(rawTextures)) {
        return {
          ok: false,
          reason: 'catalog-invalid',
          detail: `models[${i}].textures 必须为字符串数组或 null`,
        };
      }
      for (const tex of rawTextures) {
        if (typeof tex !== 'string') {
          return {
            ok: false,
            reason: 'catalog-invalid',
            detail: `models[${i}].textures 元素必须为字符串`,
          };
        }
        if (textures.length >= YSM_MAX_TEXTURES) continue;
        const cleanTex = sanitizeYsmText(tex, YSM_MAX_NAME_CHARS);
        if (cleanTex !== '' && !seenTextures.has(cleanTex)) {
          seenTextures.add(cleanTex);
          textures.push(cleanTex);
        }
      }
    }

    const rawHasExtra = item['hasExtraAnimations'];
    let hasExtraAnimations: boolean | undefined;
    if (rawHasExtra !== undefined && rawHasExtra !== null) {
      if (typeof rawHasExtra !== 'boolean') {
        return {
          ok: false,
          reason: 'catalog-invalid',
          detail: `models[${i}].hasExtraAnimations 必须为布尔值`,
        };
      }
      hasExtraAnimations = rawHasExtra;
    }

    let modelEmotes: readonly YsmEmoteSlotSpec[] | undefined;
    const rawModelEmotes = item['emotes'];
    if (rawModelEmotes !== undefined && rawModelEmotes !== null) {
      const parsedModelEmotes = parseCatalogModelEmotesField(
        rawModelEmotes,
        `models[${i}].emotes`,
        catalogEmotes !== undefined ? knownEmoteAnimIds : null,
      );
      if (!parsedModelEmotes.ok) return parsedModelEmotes;
      modelEmotes = parsedModelEmotes.slots;
    }

    seenTriggerIds.add(triggerId);
    seenModelIds.add(modelId);
    models.push({
      triggerId,
      modelId,
      fileName,
      name,
      free,
      tips,
      textures,
      ...(hasExtraAnimations !== undefined ? { hasExtraAnimations } : {}),
      ...(modelEmotes !== undefined ? { emotes: modelEmotes } : {}),
    });
  }

  return {
    ok: true,
    catalog: {
      schemaVersion: 1,
      objective,
      resetTriggerId,
      generatedAt,
      models,
      ...(emoteObjective !== undefined ? { emoteObjective } : {}),
      ...(emoteStopTriggerId !== undefined ? { emoteStopTriggerId } : {}),
      ...(catalogEmotes !== undefined ? { emotes: catalogEmotes } : {}),
      ...(defaultEmotes !== undefined ? { defaultEmotes } : {}),
    },
  };
}

/**
 * 从已打开文件句柄分块读取至 EOF 并校验目录 JSON（消除基于 `st.size` 的 TOCTOU 大小绕过，并对外部隐藏绝对路径）。
 */
async function readCatalogFromPath(targetPath: string): Promise<
  | { readonly ok: true; readonly catalog: YsmCatalog; readonly mtimeMs: number; readonly ctimeMs: number; readonly size: number }
  | { readonly ok: false; readonly reason: string; readonly detail: string }
> {
  try {
    const linkSt = await lstat(targetPath);
    if (linkSt.isSymbolicLink() || !linkSt.isFile()) {
      return {
        ok: false,
        reason: 'catalog-unreadable',
        detail: '目录配置目标不是常规文件（禁止符号链接）',
      };
    }
  } catch (err) {
    return {
      ok: false,
      reason: 'catalog-unreadable',
      detail: `无法访问目录文件（${describeFsErrorCode(err)}）`,
    };
  }

  let fh;
  try {
    fh = await open(targetPath, NOFOLLOW_READ_FLAGS);
  } catch (err) {
    return {
      ok: false,
      reason: 'catalog-unreadable',
      detail: `无法打开目录文件（${describeFsErrorCode(err)}）`,
    };
  }

  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      return {
        ok: false,
        reason: 'catalog-unreadable',
        detail: '目录配置目标不是常规文件',
      };
    }
    if (st.size > YSM_MAX_CATALOG_BYTES) {
      return {
        ok: false,
        reason: 'catalog-too-large',
        detail: `目录文件体积超过上限 ${YSM_MAX_CATALOG_BYTES} 字节`,
      };
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for (;;) {
      const remainingAllow = YSM_MAX_CATALOG_BYTES + 1 - totalBytes;
      const toRead = Math.min(YSM_CATALOG_READ_CHUNK_BYTES, remainingAllow);
      if (toRead <= 0) break;
      const chunkBuf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(chunkBuf, 0, toRead, totalBytes);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > YSM_MAX_CATALOG_BYTES) {
        return {
          ok: false,
          reason: 'catalog-too-large',
          detail: `目录文件体积超过上限 ${YSM_MAX_CATALOG_BYTES} 字节`,
        };
      }
      chunks.push(bytesRead === chunkBuf.length ? chunkBuf : chunkBuf.subarray(0, bytesRead));
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8')) as unknown;
    } catch {
      return {
        ok: false,
        reason: 'catalog-invalid',
        detail: '目录 JSON 语法解析失败',
      };
    }

    const parsed = parseYsmCatalogJson(rawJson);
    if (!parsed.ok) return parsed;

    const afterStat = await fh.stat().catch(() => st);
    return {
      ok: true,
      catalog: parsed.catalog,
      mtimeMs: afterStat.mtimeMs,
      ctimeMs: afterStat.ctimeMs,
      size: totalBytes,
    };
  } finally {
    await fh.close();
  }
}

async function resolveCatalogFilePath(
  configuredPath: string,
): Promise<
  | { readonly ok: true; readonly targetPath: string; readonly size: number; readonly mtimeMs: number; readonly ctimeMs: number }
  | { readonly ok: false; readonly reason: string; readonly detail: string }
> {
  const trimmed = configuredPath.trim();
  if (trimmed === '') {
    return { ok: false, reason: 'catalog-not-configured', detail: '未配置 ysmCatalogPath' };
  }

  let initialStat;
  try {
    initialStat = await lstat(trimmed);
  } catch (err) {
    return {
      ok: false,
      reason: 'catalog-unreadable',
      detail: `无法访问目录配置路径（${describeFsErrorCode(err)}）`,
    };
  }
  if (initialStat.isSymbolicLink()) {
    return {
      ok: false,
      reason: 'catalog-unreadable',
      detail: '目录配置路径不允许为符号链接',
    };
  }

  if (!initialStat.isDirectory()) {
    if (!initialStat.isFile()) {
      return {
        ok: false,
        reason: 'catalog-unreadable',
        detail: '目录配置目标既非常规文件也非目录',
      };
    }
    if (initialStat.size > YSM_MAX_CATALOG_BYTES) {
      return {
        ok: false,
        reason: 'catalog-too-large',
        detail: `目录文件体积超过上限 ${YSM_MAX_CATALOG_BYTES} 字节`,
      };
    }
    return {
      ok: true,
      targetPath: trimmed,
      size: initialStat.size,
      mtimeMs: initialStat.mtimeMs,
      ctimeMs: initialStat.ctimeMs,
    };
  }

  const targetPath = join(trimmed, YSM_CATALOG_FILE_NAME);
  let targetStat;
  try {
    targetStat = await lstat(targetPath);
  } catch (err) {
    return {
      ok: false,
      reason: 'catalog-unreadable',
      detail: `目录下无法读取 ${YSM_CATALOG_FILE_NAME}（${describeFsErrorCode(err)}）`,
    };
  }
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
    return {
      ok: false,
      reason: 'catalog-unreadable',
      detail: `目录下 ${YSM_CATALOG_FILE_NAME} 不是常规文件`,
    };
  }
  if (targetStat.size > YSM_MAX_CATALOG_BYTES) {
    return {
      ok: false,
      reason: 'catalog-too-large',
      detail: `目录文件体积超过上限 ${YSM_MAX_CATALOG_BYTES} 字节`,
    };
  }
  return {
    ok: true,
    targetPath,
    size: targetStat.size,
    mtimeMs: targetStat.mtimeMs,
    ctimeMs: targetStat.ctimeMs,
  };
}

/**
 * 加载并校验 YSM 模型目录清单（`configuredPath` 可为 JSON 文件或包含 `wisp-ysm-catalog.json` 的目录）。
 */
export async function loadYsmCatalog(configuredPath: string): Promise<YsmCatalogLoadResult> {
  const resolved = await resolveCatalogFilePath(configuredPath);
  if (!resolved.ok) return resolved;

  const loaded = await readCatalogFromPath(resolved.targetPath);
  if (!loaded.ok) return loaded;

  return {
    ok: true,
    catalog: loaded.catalog,
    resolvedPath: resolved.targetPath,
  };
}

/**
 * 按文件路径与文件元信息缓存已校验通过的 YSM 目录；支持并发单飞去重与 `clear()` 世代防回填。
 */
export class YsmCatalogCache {
  readonly #configuredPath: string;
  #generation = 0;
  #inFlight: Promise<YsmCatalogLoadResult> | null = null;
  #cached: {
    readonly resolvedPath: string;
    readonly mtimeMs: number;
    readonly ctimeMs: number;
    readonly size: number;
    readonly catalog: YsmCatalog;
  } | null = null;

  constructor(configuredPath: string) {
    this.#configuredPath = configuredPath.trim();
  }

  get configuredPath(): string {
    return this.#configuredPath;
  }

  clear(): void {
    this.#generation += 1;
    this.#cached = null;
    this.#inFlight = null;
  }

  async load(): Promise<YsmCatalogLoadResult> {
    if (this.#inFlight !== null) {
      return await this.#inFlight;
    }

    const startGeneration = this.#generation;
    const task = (async (): Promise<YsmCatalogLoadResult> => {
      const resolved = await resolveCatalogFilePath(this.#configuredPath);
      if (!resolved.ok) {
        if (this.#generation === startGeneration) {
          this.#cached = null;
        }
        return resolved;
      }

      if (
        this.#generation === startGeneration &&
        this.#cached !== null &&
        this.#cached.resolvedPath === resolved.targetPath &&
        this.#cached.mtimeMs === resolved.mtimeMs &&
        this.#cached.ctimeMs === resolved.ctimeMs &&
        this.#cached.size === resolved.size
      ) {
        return {
          ok: true,
          catalog: this.#cached.catalog,
          resolvedPath: resolved.targetPath,
        };
      }

      const loaded = await readCatalogFromPath(resolved.targetPath);
      if (!loaded.ok) {
        if (this.#generation === startGeneration) {
          this.#cached = null;
        }
        return loaded;
      }

      if (this.#generation === startGeneration) {
        this.#cached = {
          resolvedPath: resolved.targetPath,
          mtimeMs: loaded.mtimeMs,
          ctimeMs: loaded.ctimeMs,
          size: loaded.size,
          catalog: loaded.catalog,
        };
      }

      return {
        ok: true,
        catalog: loaded.catalog,
        resolvedPath: resolved.targetPath,
      };
    })();

    this.#inFlight = task;
    try {
      return await task;
    } finally {
      if (this.#inFlight === task) {
        this.#inFlight = null;
      }
    }
  }
}

interface CollectedCustomEntry {
  readonly modelId: string;
  readonly fileName: string;
  readonly name: string | null;
  readonly free: boolean | null;
  readonly tips: string;
  readonly textures: readonly string[];
  readonly hasExtraAnimations: boolean;
  readonly baseEmotes: readonly YsmEmoteSlotSpec[];
  readonly fromEncryptedYsm: boolean;
}

function buildEncryptedFallbackSlots(): readonly YsmEmoteSlotSpec[] {
  return YSM_FALLBACK_ENCRYPTED_EMOTE_SLOTS.map((slotId) => ({
    animId: slotId,
    label: slotId,
    loop: false,
    defaultDurationMs: YSM_DEFAULT_UNLABELED_EMOTE_DURATION_MS,
    labeled: false,
  }));
}

function mergeEmoteSlotOverrides(
  baseSlots: readonly YsmEmoteSlotSpec[],
  overrideSlots: readonly YsmEmoteSlotSpec[] | undefined,
): readonly YsmEmoteSlotSpec[] {
  if (overrideSlots === undefined || overrideSlots.length === 0) {
    return baseSlots.slice(0, YSM_MAX_MODEL_EMOTES);
  }
  const merged = new Map<string, YsmEmoteSlotSpec>();
  for (const s of baseSlots) {
    if (merged.size >= YSM_MAX_MODEL_EMOTES) break;
    merged.set(s.animId, s);
  }
  for (const o of overrideSlots) {
    if (!merged.has(o.animId) && merged.size >= YSM_MAX_MODEL_EMOTES) continue;
    merged.set(o.animId, o);
  }
  return [...merged.values()];
}

function resolveDefaultDisplayName(modelId: string, fallbackFileName: string): string {
  const clean = sanitizeYsmText(fallbackFileName.replace(/\.(?:ysm|zip)$/i, ''), YSM_MAX_NAME_CHARS);
  return clean !== '' ? clean : sanitizeYsmText(modelId, YSM_MAX_NAME_CHARS) || modelId;
}

/**
 * 扫描 YSM `custom/` 目录下的常规 `.ysm` 文件及未加密包（文件夹 / `.zip`）并构建 `YsmCatalog`：
 *   - 确定性按 `modelId` 排序；
 *   - 忽略符号链接、非模型目录、非 `YSGP` 魔数及非法文件名；
 *   - 为未加密包解析真实轮盘动作名称与时长，为加密 `.ysm` 仅在无 `--emote-meta` 时诚实标记为未标注（绝不套用 `default` 标签误导）；
 *   - 若传入 `existingCatalog`，优先保留原有 `modelId` / `animId` 对应的合法 `triggerId` 以保持稳定性。
 */
export async function scanYsmCustomDirAndBuildCatalog(
  customDir: string,
  options: ScanYsmCustomDirOptions = {},
): Promise<ScanYsmCustomDirResult> {
  const objective = options.objective ?? YSM_DEFAULT_OBJECTIVE;
  if (!YSM_OBJECTIVE_RE.test(objective)) {
    throw new Error(`无效的 trigger 目标名 objective：${objective}`);
  }

  const resetTriggerId =
    options.resetTriggerId === undefined ? YSM_DEFAULT_RESET_TRIGGER_ID : options.resetTriggerId;
  if (resetTriggerId !== null && !isValidTriggerId(resetTriggerId)) {
    throw new Error(`无效的 resetTriggerId：${String(resetTriggerId)}`);
  }

  const emotesMode = options.emotesMode ?? 'auto';
  if (options.emoteObjective !== undefined && options.emoteObjective !== null) {
    if (!YSM_OBJECTIVE_RE.test(options.emoteObjective)) {
      throw new Error(`无效的 emoteObjective：${options.emoteObjective}`);
    }
    if (options.emoteObjective === objective) {
      throw new Error('emoteObjective 不得与模型选择 objective 相同');
    }
  }
  const requestedEmoteStopId =
    options.emoteStopTriggerId === undefined
      ? YSM_DEFAULT_EMOTE_STOP_TRIGGER_ID
      : options.emoteStopTriggerId;
  if (requestedEmoteStopId !== null && !isValidTriggerId(requestedEmoteStopId)) {
    throw new Error(`无效的 emoteStopTriggerId：${String(requestedEmoteStopId)}`);
  }

  let defaultDirSlots: readonly YsmEmoteSlotSpec[] = [];
  if (typeof options.defaultModelDir === 'string' && options.defaultModelDir.trim() !== '') {
    const defDir = options.defaultModelDir.trim();
    const defParsed = await scanUnencryptedYsmFolder(defDir);
    if (defParsed.length === 0) {
      throw new Error('defaultModelDir 中未找到合法的未加密 YSM 模型（缺少 ysm.json）');
    }
    defaultDirSlots = defParsed[0]!.emotes;
  }

  const entries = (await readdir(customDir, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );

  const skipped: YsmScanSkippedEntry[] = [];
  const validEntries: CollectedCustomEntry[] = [];
  const seenScannedModelIds = new Set<string>();

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;

    if (entry.isFile()) {
      const lower = entry.name.toLowerCase();
      if (lower.endsWith('.ysm')) {
        if (!isSafeYsmFileName(entry.name)) {
          skipped.push({ fileName: entry.name, reason: 'unsafe-model-id' });
          continue;
        }
        let header: YsmParsedHeader;
        try {
          header = await readYsmFileHeader(join(customDir, entry.name));
        } catch {
          skipped.push({ fileName: entry.name, reason: 'unreadable-ysm-file' });
          continue;
        }
        if (!header.validMagic) {
          skipped.push({ fileName: entry.name, reason: 'invalid-ysm-magic' });
          continue;
        }
        if (validEntries.length >= YSM_MAX_MODELS) {
          skipped.push({ fileName: entry.name, reason: 'exceeds-max-models' });
          continue;
        }
        if (seenScannedModelIds.has(entry.name)) continue;
        seenScannedModelIds.add(entry.name);
        validEntries.push({
          modelId: entry.name,
          fileName: entry.name,
          name: header.name,
          free: header.free,
          tips: header.tips,
          textures: header.textures,
          hasExtraAnimations: header.hasExtraAnimations,
          baseEmotes: [],
          fromEncryptedYsm: true,
        });
        continue;
      }

      if (lower.endsWith('.zip')) {
        if (!isSafeYsmFileName(entry.name)) {
          skipped.push({ fileName: entry.name, reason: 'unsafe-model-id' });
          continue;
        }
        const zipModels = await scanUnencryptedYsmZip(join(customDir, entry.name));
        if (zipModels.length === 0) continue;
        if (validEntries.length >= YSM_MAX_MODELS) {
          skipped.push({ fileName: entry.name, reason: 'exceeds-max-models' });
          continue;
        }
        const parsed = zipModels[0]!;
        if (seenScannedModelIds.has(entry.name)) continue;
        seenScannedModelIds.add(entry.name);
        validEntries.push({
          modelId: entry.name,
          fileName: entry.name,
          name: parsed.name,
          free: parsed.free,
          tips: parsed.tips,
          textures: parsed.textures,
          hasExtraAnimations: parsed.hasExtraAnimations,
          baseEmotes: parsed.emotes,
          fromEncryptedYsm: false,
        });
      }
      continue;
    }

    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || !isSafeYsmFileName(entry.name)) continue;
      const folderModels = await scanUnencryptedYsmFolder(join(customDir, entry.name));
      if (folderModels.length === 0) continue;
      for (const parsed of folderModels) {
        const modelId =
          parsed.modelIdSuffix === null ? entry.name : `${entry.name}/${parsed.modelIdSuffix}`;
        const fileName = parsed.modelIdSuffix === null ? entry.name : parsed.modelIdSuffix;
        if (!isSafeYsmModelId(modelId) || !isSafeYsmFileName(fileName)) {
          skipped.push({ fileName: modelId, reason: 'unsafe-model-id' });
          continue;
        }
        if (validEntries.length >= YSM_MAX_MODELS) {
          skipped.push({ fileName: modelId, reason: 'exceeds-max-models' });
          continue;
        }
        if (seenScannedModelIds.has(modelId)) continue;
        seenScannedModelIds.add(modelId);
        validEntries.push({
          modelId,
          fileName,
          name: parsed.name,
          free: parsed.free,
          tips: parsed.tips,
          textures: parsed.textures,
          hasExtraAnimations: parsed.hasExtraAnimations,
          baseEmotes: parsed.emotes,
          fromEncryptedYsm: false,
        });
      }
    }
  }

  validEntries.sort((a, b) => (a.modelId < b.modelId ? -1 : a.modelId > b.modelId ? 1 : 0));

  const preservedByModelId = new Map<string, number>();
  const usedTriggerIds = new Set<number>();
  if (resetTriggerId !== null) {
    usedTriggerIds.add(resetTriggerId);
  }

  const acceptedSet = new Set(validEntries.map((v) => v.modelId));
  if (options.existingCatalog !== undefined && options.existingCatalog !== null) {
    for (const prev of options.existingCatalog.models) {
      if (!acceptedSet.has(prev.modelId)) continue;
      if (preservedByModelId.has(prev.modelId)) continue;
      if (!isValidTriggerId(prev.triggerId)) continue;
      if (usedTriggerIds.has(prev.triggerId)) continue;
      preservedByModelId.set(prev.modelId, prev.triggerId);
      usedTriggerIds.add(prev.triggerId);
    }
  }

  let nextTriggerCandidate = 1;
  const allocateNextTriggerId = (): number => {
    while (usedTriggerIds.has(nextTriggerCandidate)) {
      nextTriggerCandidate += 1;
    }
    const id = nextTriggerCandidate;
    usedTriggerIds.add(id);
    nextTriggerCandidate += 1;
    return id;
  };

  const resolvedMetaDefaults = options.emoteMeta?.defaultEmotes ?? [];
  const mergedDefaultEmotes = mergeEmoteSlotOverrides(defaultDirSlots, resolvedMetaDefaults);

  const resolvedPerModelEmotes = validEntries.map((entry) => {
    const metaForModel =
      options.emoteMeta?.modelEmotes.get(entry.modelId) ??
      options.emoteMeta?.modelEmotes.get(entry.fileName);

    if (entry.fromEncryptedYsm) {
      if (metaForModel !== undefined && metaForModel.length > 0) {
        return {
          hasExtraAnimations: true,
          slots: metaForModel.slice(0, YSM_MAX_MODEL_EMOTES),
        };
      }
      if (entry.hasExtraAnimations) {
        return {
          hasExtraAnimations: true,
          slots: buildEncryptedFallbackSlots(),
        };
      }
      return { hasExtraAnimations: false, slots: [] as readonly YsmEmoteSlotSpec[] };
    }

    const merged = mergeEmoteSlotOverrides(entry.baseEmotes, metaForModel);
    return {
      hasExtraAnimations: entry.hasExtraAnimations || merged.length > 0,
      slots: merged,
    };
  });

  const hasAnyEmotesSignal =
    resolvedPerModelEmotes.some((m) => m.hasExtraAnimations || m.slots.length > 0) ||
    mergedDefaultEmotes.length > 0 ||
    (options.emoteObjective !== undefined && options.emoteObjective !== null);

  const includeEmotes =
    emotesMode === 'always' || (emotesMode === 'auto' && hasAnyEmotesSignal);

  let emoteObjective: string | undefined;
  let emoteStopTriggerId: number | null | undefined;
  let catalogEmotes: YsmCatalogEmote[] | undefined;
  let allowedMasterAnimIds: Set<string> | null = null;
  let finalDefaultEmotes: readonly YsmEmoteSlotSpec[] | undefined;

  if (includeEmotes) {
    emoteObjective = options.emoteObjective ?? YSM_DEFAULT_EMOTE_OBJECTIVE;
    if (emoteObjective === objective) {
      throw new Error('emoteObjective 不得与模型选择 objective 相同');
    }
    emoteStopTriggerId = requestedEmoteStopId;

    const aggregatedSlots = new Map<string, YsmEmoteSlotSpec>();
    const collectSlot = (slot: YsmEmoteSlotSpec): void => {
      if (slot.animId.trim().toLowerCase() === 'stop') return;
      const existing = aggregatedSlots.get(slot.animId);
      if (existing === undefined) {
        if (aggregatedSlots.size < YSM_MAX_CATALOG_EMOTES) {
          aggregatedSlots.set(slot.animId, slot);
        }
        return;
      }
      if (!existing.labeled && slot.labeled) {
        aggregatedSlots.set(slot.animId, slot);
      }
    };

    for (const s of mergedDefaultEmotes) {
      collectSlot(s);
    }
    for (const m of resolvedPerModelEmotes) {
      for (const s of m.slots) {
        collectSlot(s);
      }
    }

    const preservedEmoteTriggers = new Map<string, number>();
    const usedEmoteTriggerIds = new Set<number>();
    if (emoteStopTriggerId !== null && emoteStopTriggerId !== undefined) {
      usedEmoteTriggerIds.add(emoteStopTriggerId);
    }
    if (options.existingCatalog?.emotes !== undefined) {
      for (const prev of options.existingCatalog.emotes) {
        if (!aggregatedSlots.has(prev.animId)) continue;
        if (preservedEmoteTriggers.has(prev.animId)) continue;
        if (!isValidTriggerId(prev.triggerId)) continue;
        if (usedEmoteTriggerIds.has(prev.triggerId)) continue;
        preservedEmoteTriggers.set(prev.animId, prev.triggerId);
        usedEmoteTriggerIds.add(prev.triggerId);
      }
    }

    let nextEmoteCandidate = 1;
    const allocateNextEmoteTriggerId = (): number => {
      while (usedEmoteTriggerIds.has(nextEmoteCandidate)) {
        nextEmoteCandidate += 1;
      }
      const id = nextEmoteCandidate;
      usedEmoteTriggerIds.add(id);
      nextEmoteCandidate += 1;
      return id;
    };

    catalogEmotes = [];
    for (const slot of aggregatedSlots.values()) {
      const triggerId = preservedEmoteTriggers.get(slot.animId) ?? allocateNextEmoteTriggerId();
      catalogEmotes.push({
        triggerId,
        ...slot,
      });
    }
    catalogEmotes.sort((a, b) => a.triggerId - b.triggerId);
    allowedMasterAnimIds = new Set(catalogEmotes.map((e) => e.animId));
    if (mergedDefaultEmotes.length > 0) {
      finalDefaultEmotes = mergedDefaultEmotes.filter((s) => allowedMasterAnimIds!.has(s.animId));
    }
  }

  const models: YsmCatalogModel[] = [];
  for (let i = 0; i < validEntries.length; i += 1) {
    const entry = validEntries[i]!;
    const triggerId = preservedByModelId.get(entry.modelId) ?? allocateNextTriggerId();
    const displayName = entry.name ?? resolveDefaultDisplayName(entry.modelId, entry.fileName);
    const modelEmoteInfo = resolvedPerModelEmotes[i]!;

    models.push({
      triggerId,
      modelId: entry.modelId,
      fileName: entry.fileName,
      name: displayName,
      free: entry.free,
      tips: entry.tips,
      textures: entry.textures,
      ...(includeEmotes
        ? {
            hasExtraAnimations: modelEmoteInfo.hasExtraAnimations,
            emotes: modelEmoteInfo.slots.filter((s) => allowedMasterAnimIds!.has(s.animId)),
          }
        : {}),
    });
  }

  models.sort((a, b) => a.triggerId - b.triggerId);

  const generatedAt =
    options.generatedAt === undefined ? new Date().toISOString() : options.generatedAt;

  return {
    catalog: {
      schemaVersion: 1,
      objective,
      resetTriggerId,
      generatedAt,
      models,
      ...(emoteObjective !== undefined ? { emoteObjective } : {}),
      ...(emoteStopTriggerId !== undefined ? { emoteStopTriggerId } : {}),
      ...(catalogEmotes !== undefined ? { emotes: catalogEmotes } : {}),
      ...(finalDefaultEmotes !== undefined ? { defaultEmotes: finalDefaultEmotes } : {}),
    },
    skipped,
  };
}

/**
 * 基于已校验的 `YsmCatalog` 构造 MC 1.21.1（`pack_format: 48`）数据包全部相对文件路径与 UTF-8 LF 内容。
 */
export function buildYsmDatapackFiles(catalog: YsmCatalog): Readonly<Record<string, string>> {
  const checked = parseYsmCatalogJson(catalog);
  if (!checked.ok) {
    throw new Error(`无法生成 YSM 数据包（${checked.reason}）：${checked.detail}`);
  }
  const valid = checked.catalog;

  const hasEmoteObjective =
    valid.emoteObjective !== undefined &&
    ((valid.emotes?.length ?? 0) > 0 || valid.emoteStopTriggerId != null);

  const packMcmeta = `${JSON.stringify(
    {
      pack: {
        pack_format: 48,
        description: 'WISP YSM companion self-select & emote trigger datapack (MC 1.21.1)',
      },
    },
    null,
    2,
  )}\n`;

  const loadTag = `${JSON.stringify({ values: ['wisp_ysm:load'] }, null, 2)}\n`;
  const tickTag = `${JSON.stringify({ values: ['wisp_ysm:tick'] }, null, 2)}\n`;

  const loadLines = [
    '# WISP YSM self-select scoreboard trigger objective (generated)',
    `scoreboard objectives add ${valid.objective} trigger`,
    `scoreboard players enable @a ${valid.objective}`,
  ];
  if (hasEmoteObjective && valid.emoteObjective !== undefined) {
    loadLines.push(
      '',
      '# WISP YSM companion emote scoreboard trigger objective (generated)',
      `scoreboard objectives add ${valid.emoteObjective} trigger`,
      `scoreboard players enable @a ${valid.emoteObjective}`,
    );
  }
  loadLines.push('');
  const loadMcfunction = loadLines.join('\n');

  const tickLines: string[] = [
    '# WISP YSM self-select trigger dispatcher (generated)',
    `# Non-OP players run: /trigger ${valid.objective} set <triggerId>`,
  ];

  for (const model of valid.models) {
    tickLines.push(
      `execute as @a[scores={${valid.objective}=${model.triggerId}}] run ysm model set @s "${model.modelId}" - true`,
    );
  }

  if (valid.resetTriggerId !== null) {
    tickLines.push('# Reset model to default when requested via reset trigger slot');
    tickLines.push(
      `execute as @a[scores={${valid.objective}=${valid.resetTriggerId}}] run ysm model set @s "default" - true`,
    );
  }

  tickLines.push('# Reset any non-zero trigger value so each selection fires once');
  tickLines.push(`scoreboard players reset @a[scores={${valid.objective}=1..}] ${valid.objective}`);
  tickLines.push(`scoreboard players reset @a[scores={${valid.objective}=..-1}] ${valid.objective}`);
  tickLines.push('# Re-enable trigger for all online players');
  tickLines.push(`scoreboard players enable @a ${valid.objective}`);

  if (hasEmoteObjective && valid.emoteObjective !== undefined) {
    const emotes = valid.emotes ?? [];
    tickLines.push(
      '',
      '# WISP YSM companion emote wheel trigger dispatcher (generated)',
      `# Non-OP players run: /trigger ${valid.emoteObjective} set <triggerId>`,
    );
    for (const emote of emotes) {
      tickLines.push(
        `execute as @a[scores={${valid.emoteObjective}=${emote.triggerId}}] run ysm play @s "${emote.animId}"`,
      );
    }
    if (valid.emoteStopTriggerId !== undefined && valid.emoteStopTriggerId !== null) {
      tickLines.push('# Stop active extra animation when requested via stop trigger slot');
      tickLines.push(
        `execute as @a[scores={${valid.emoteObjective}=${valid.emoteStopTriggerId}}] run ysm play @s stop`,
      );
    }
    tickLines.push('# Reset any non-zero emote trigger value so each trigger fires once');
    tickLines.push(
      `scoreboard players reset @a[scores={${valid.emoteObjective}=1..}] ${valid.emoteObjective}`,
    );
    tickLines.push(
      `scoreboard players reset @a[scores={${valid.emoteObjective}=..-1}] ${valid.emoteObjective}`,
    );
    tickLines.push('# Re-enable emote trigger for all online players');
    tickLines.push(`scoreboard players enable @a ${valid.emoteObjective}`);
  }

  tickLines.push('');

  return {
    'pack.mcmeta': packMcmeta,
    'data/minecraft/tags/function/load.json': loadTag,
    'data/minecraft/tags/function/tick.json': tickTag,
    'data/wisp_ysm/function/load.mcfunction': loadMcfunction,
    'data/wisp_ysm/function/tick.mcfunction': tickLines.join('\n'),
  };
}
