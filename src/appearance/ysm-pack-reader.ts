/**
 * YSM (Yes Steve Model) 未加密模型包（文件夹 / `.zip`）与 `--emote-meta` 标注文件安全读取器。
 *
 * 职责与安全边界：
 *   1. 仅使用 Node 内置模块（`node:fs/promises` / `node:zlib`），零第三方依赖；
 *   2. 严格防范路径穿越、符号链接跟随与 Zip 炸弹：限制压缩包总大小（32 MiB）、条目数（512）与单文件解压上限（1 MiB）；
 *   3. 所有读取自 `ysm.json`、`lang/*.json` 与 `--emote-meta` 的文本一律剥离 MC `§` 格式码及控制/Bidi/零宽字符并按码点限长。
 */

import { constants as fsConstants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

export const YSM_MAX_EMOTE_ID_CHARS = 64;
export const YSM_MAX_EMOTE_LABEL_CHARS = 80;
export const YSM_MAX_EMOTE_DESC_CHARS = 120;
export const YSM_MAX_EMOTE_ALIASES = 8;
export const YSM_MAX_MODEL_EMOTES = 48;
export const YSM_MIN_EMOTE_DURATION_MS = 300;
export const YSM_MAX_EMOTE_DURATION_MS = 30_000;
export const YSM_DEFAULT_ONESHOT_EMOTE_DURATION_MS = 2_500;
export const YSM_DEFAULT_LOOP_EMOTE_DURATION_MS = 10_000;
export const YSM_DEFAULT_UNLABELED_EMOTE_DURATION_MS = 3_000;

export const YSM_MAX_UNENCRYPTED_PACK_FILE_BYTES = 1_048_576;
export const YSM_MAX_ZIP_ARCHIVE_BYTES = 33_554_432;
export const YSM_MAX_ZIP_ENTRIES = 512;

export const YSM_SEMANTIC_EMOTE_TAGS = [
  'wave',
  'clap',
  'yes',
  'no',
  'cheer',
  'dance',
  'sit',
  'pose',
] as const;

export type YsmEmoteSemanticTag = (typeof YSM_SEMANTIC_EMOTE_TAGS)[number];

export interface YsmEmoteSlotSpec {
  readonly animId: string;
  readonly label: string;
  readonly description?: string;
  readonly aliases?: readonly string[];
  readonly semanticTag?: YsmEmoteSemanticTag | null;
  readonly loop: boolean;
  readonly defaultDurationMs: number;
  readonly labeled: boolean;
}

export interface ParsedUnencryptedYsmModel {
  readonly modelIdSuffix: string | null;
  readonly name: string | null;
  readonly free: boolean | null;
  readonly tips: string;
  readonly textures: readonly string[];
  readonly hasExtraAnimations: boolean;
  readonly emotes: readonly YsmEmoteSlotSpec[];
}

export interface YsmEmoteMetaConfig {
  readonly defaultEmotes: readonly YsmEmoteSlotSpec[];
  readonly modelEmotes: ReadonlyMap<string, readonly YsmEmoteSlotSpec[]>;
}

const NOFOLLOW_READ_FLAGS =
  fsConstants.O_RDONLY | (process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0));

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const UNSAFE_UNICODE_FORMAT_RE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0080-\u009f\u00a7\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff\ufffd]/g;
const WHITESPACE_COLLAPSE_RE = /[\s\u0085\u2028\u2029]+/g;
const MC_FORMATTING_CODE_RE = /\u00a7[0-9A-Za-z]/g;
const DISALLOWED_ANIM_ID_CHARS_RE =
  /[\u0000-\u001f\u007f\u0080-\u009f\u00a7\u00ad\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff\ufffd"'\\/;]/;

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LFH_SIGNATURE = 0x04034b50;
const MAX_READ_CHUNK_BYTES = 16_384;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 剥离 MC `§` 颜色/格式前缀码并做标准文本清洗与码点限长。 */
export function sanitizePackText(raw: string, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  const clean = raw
    .replace(MC_FORMATTING_CODE_RE, '')
    .replace(LONE_SURROGATE_RE, '')
    .replace(UNSAFE_UNICODE_FORMAT_RE, '')
    .replace(WHITESPACE_COLLAPSE_RE, ' ')
    .trim();
  if (clean === '' || maxChars <= 0) return '';
  const codepoints = [...clean];
  if (codepoints.length <= maxChars) return clean;
  if (maxChars === 1) return codepoints[0] ?? '';
  return `${codepoints.slice(0, maxChars - 1).join('')}…`;
}

/**
 * 校验 YSM 动画名称是否满足 MC 1.21.1 `/trigger` + `ysm play @s "<animId>"` 命令安全要求：
 *   - 非空且无首尾空白，长度 <= 64 码点；
 *   - 不得为 `'stop'`（大小写无关，保留给停止命令）；
 *   - 拒绝引号、反斜杠、斜杠、分号、前导 `@`、控制字符、Bidi 覆写符、零宽符与孤立代理对。
 */
export function isSafeYsmAnimId(id: string): boolean {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  if (trimmed === '' || trimmed !== id) return false;
  if (trimmed.toLowerCase() === 'stop') return false;
  if ([...id].length > YSM_MAX_EMOTE_ID_CHARS) return false;
  if (LONE_SURROGATE_RE.test(id)) {
    LONE_SURROGATE_RE.lastIndex = 0;
    return false;
  }
  LONE_SURROGATE_RE.lastIndex = 0;
  if (DISALLOWED_ANIM_ID_CHARS_RE.test(id)) return false;
  if (id.startsWith('@')) return false;
  return true;
}

export function isSemanticEmoteTag(value: unknown): value is YsmEmoteSemanticTag {
  return (
    typeof value === 'string' &&
    (YSM_SEMANTIC_EMOTE_TAGS as readonly string[]).includes(value)
  );
}

export function clampEmoteDurationMs(rawMs: unknown, fallbackMs: number): number {
  if (typeof rawMs !== 'number' || !Number.isFinite(rawMs)) {
    return fallbackMs;
  }
  return Math.max(
    YSM_MIN_EMOTE_DURATION_MS,
    Math.min(YSM_MAX_EMOTE_DURATION_MS, Math.round(rawMs)),
  );
}

/**
 * 仅对已带真实人类标签（`labeled === true`）的动作槽位做保守语义标签推断，
 * 供沙箱 `api.actions.emote({ kind: 'crouch_nod' | 'jump_cheer' | 'nod' })` 按模型能力匹配。
 */
export function inferEmoteSemanticTag(
  label: string,
  description: string,
  animId: string,
): YsmEmoteSemanticTag | null {
  const selfName = /^extra\d+$/i.test(animId) ? '' : animId;
  const combined = `${label} ${description} ${selfName}`.trim().toLowerCase();
  if (combined === '') return null;

  if (/(挥手|打招呼|招手|\bwave\b|\bgreet\b|\bhello\b)/.test(combined)) return 'wave';
  if (/(拍手|鼓掌|\bclap\b|\bapplaud\b)/.test(combined)) return 'clap';
  if (/(欢呼|胜利|比耶|\byep\b|\bcheer\b|^耶$|^好耶$)/.test(combined)) return 'cheer';
  if (/(^yes$|点头|同意|赞成|是的|没错|\bnod\b|\bagree\b)/.test(combined)) return 'yes';
  if (/(^no$|摇头|拒绝|反对|不行|不是|\bshake_head\b|\brefuse\b)/.test(combined)) return 'no';
  if (/(跳舞|舞蹈|乱舞|摆手|\bdance\b|\bswing\b|大舞)/.test(combined)) return 'dance';
  if (/(席地而坐|坐下|\bsit\b|^坐$)/.test(combined)) return 'sit';
  if (/(摆姿势|动态pose|\bpose\b)/.test(combined)) return 'pose';
  return null;
}

function normalizeSafePackRelPath(relPath: string): readonly string[] | null {
  if (typeof relPath !== 'string') return null;
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (normalized === '' || normalized.startsWith('/') || normalized.includes(':')) return null;
  if (normalized.includes('\0')) return null;
  const segs = normalized.split('/');
  for (const s of segs) {
    if (s === '' || s === '.' || s === '..') return null;
  }
  return segs;
}

export async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
): Promise<Buffer> {
  const linkStat = await lstat(filePath);
  if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
    throw new Error('目标路径不是常规文件（禁止符号链接）');
  }
  const fh = await open(filePath, NOFOLLOW_READ_FLAGS);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error('目标路径不是常规文件');
    }
    if (st.size > maxBytes) {
      throw new Error(`文件体积超过上限 ${maxBytes} 字节`);
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for (;;) {
      const remaining = maxBytes + 1 - totalBytes;
      const toRead = Math.min(MAX_READ_CHUNK_BYTES, remaining);
      if (toRead <= 0) break;
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, totalBytes);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new Error(`文件体积超过上限 ${maxBytes} 字节`);
      }
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, totalBytes);
  } finally {
    await fh.close();
  }
}

async function readSafeFolderFile(
  baseDir: string,
  relPath: string,
  maxBytes: number,
): Promise<Buffer | null> {
  const segs = normalizeSafePackRelPath(relPath);
  if (segs === null) return null;

  let cur = baseDir;
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i]!;
    cur = join(cur, seg);
    let st;
    try {
      st = await lstat(cur);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) return null;
    const isLast = i === segs.length - 1;
    if (isLast && !st.isFile()) return null;
    if (!isLast && !st.isDirectory()) return null;
  }

  try {
    return await readBoundedRegularFile(cur, maxBytes);
  } catch {
    return null;
  }
}

function parseJsonBuffer(buf: Buffer | null): Record<string, unknown> | null {
  if (buf === null) return null;
  try {
    const text = buf.toString('utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readStringMap(obj: Record<string, unknown> | null): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  if (obj === null) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') {
      out.set(k, v);
    }
  }
  return out;
}

function extractTexturesFromYsmJson(ysmJson: Record<string, unknown>): readonly string[] {
  const files = isPlainObject(ysmJson['files']) ? ysmJson['files'] : null;
  const player = files !== null && isPlainObject(files['player']) ? files['player'] : null;
  const rawTexList = player !== null ? player['texture'] : null;
  if (!Array.isArray(rawTexList)) return [];

  const textures: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawTexList) {
    if (textures.length >= 16) break;
    let rawPath: string | null = null;
    if (typeof entry === 'string') {
      rawPath = entry;
    } else if (isPlainObject(entry) && typeof entry['uv'] === 'string') {
      rawPath = entry['uv'];
    }
    if (rawPath === null) continue;
    const base = basename(rawPath.replace(/\\/g, '/')).replace(/\.png$/i, '');
    const clean = sanitizePackText(base, 80);
    if (clean !== '' && !seen.has(clean)) {
      seen.add(clean);
      textures.push(clean);
    }
  }
  return textures;
}

interface ParsedAnimationTiming {
  readonly loop: boolean;
  readonly defaultDurationMs: number;
}

function parseExtraAnimationsJson(
  animJson: Record<string, unknown> | null,
): ReadonlyMap<string, ParsedAnimationTiming> {
  const result = new Map<string, ParsedAnimationTiming>();
  if (animJson === null) return result;
  const anims = isPlainObject(animJson['animations']) ? animJson['animations'] : null;
  if (anims === null) return result;

  for (const [animKey, rawDef] of Object.entries(anims)) {
    if (!isSafeYsmAnimId(animKey)) continue;
    const def = isPlainObject(rawDef) ? rawDef : null;
    const rawLoop = def?.['loop'];
    const loop =
      rawLoop === true ||
      (typeof rawLoop === 'string' &&
        (rawLoop.trim().toLowerCase() === 'true' ||
          rawLoop.trim().toLowerCase() === 'hold_on_last_frame'));
    const rawLen = def?.['animation_length'];
    const lenSec =
      typeof rawLen === 'number' && Number.isFinite(rawLen) && rawLen > 0 ? rawLen : null;
    let defaultDurationMs: number;
    if (lenSec !== null) {
      const rawMs = Math.round(lenSec * 1000);
      defaultDurationMs = loop
        ? clampEmoteDurationMs(Math.max(rawMs, YSM_DEFAULT_LOOP_EMOTE_DURATION_MS), YSM_DEFAULT_LOOP_EMOTE_DURATION_MS)
        : clampEmoteDurationMs(rawMs + 250, YSM_DEFAULT_ONESHOT_EMOTE_DURATION_MS);
    } else {
      defaultDurationMs = loop
        ? YSM_DEFAULT_LOOP_EMOTE_DURATION_MS
        : YSM_DEFAULT_ONESHOT_EMOTE_DURATION_MS;
    }
    result.set(animKey, { loop, defaultDurationMs });
  }
  return result;
}

function collectWheelEntriesFromYsmJson(
  ysmJson: Record<string, unknown>,
): readonly { readonly rawKey: string; readonly rawValue: string }[] {
  const props = isPlainObject(ysmJson['properties']) ? ysmJson['properties'] : null;
  if (props === null) return [];

  const entries: { readonly rawKey: string; readonly rawValue: string }[] = [];
  const collectMap = (mapObj: unknown): void => {
    if (!isPlainObject(mapObj)) return;
    for (const [k, v] of Object.entries(mapObj)) {
      entries.push({
        rawKey: k,
        rawValue: typeof v === 'string' ? v : '',
      });
    }
  };

  collectMap(props['extra_animation']);
  if (Array.isArray(props['extra_animation_classify'])) {
    for (const item of props['extra_animation_classify']) {
      if (isPlainObject(item)) {
        collectMap(item['extra_animation']);
      }
    }
  }
  return entries;
}

/**
 * 从未加密 YSM 模型的 JSON 集合提取真实名称、贴图与轮盘动作清单。
 */
export async function parseUnencryptedYsmModel(
  readFileFn: (relPath: string) => Promise<Buffer | null>,
  modelIdSuffix: string | null = null,
): Promise<ParsedUnencryptedYsmModel | null> {
  const ysmJson = parseJsonBuffer(await readFileFn('ysm.json'));
  if (ysmJson === null) return null;

  const langZh = readStringMap(parseJsonBuffer(await readFileFn('lang/zh_cn.json')));
  const langEn = readStringMap(parseJsonBuffer(await readFileFn('lang/en_us.json')));

  const metadata = isPlainObject(ysmJson['metadata']) ? ysmJson['metadata'] : null;
  const props = isPlainObject(ysmJson['properties']) ? ysmJson['properties'] : null;
  const files = isPlainObject(ysmJson['files']) ? ysmJson['files'] : null;
  const player = files !== null && isPlainObject(files['player']) ? files['player'] : null;
  const animationFiles =
    player !== null && isPlainObject(player['animation']) ? player['animation'] : null;

  const rawExtraAnimPath =
    animationFiles !== null && typeof animationFiles['extra'] === 'string'
      ? animationFiles['extra']
      : null;

  let extraAnimJson: Record<string, unknown> | null = null;
  if (rawExtraAnimPath !== null && normalizeSafePackRelPath(rawExtraAnimPath) !== null) {
    extraAnimJson = parseJsonBuffer(await readFileFn(rawExtraAnimPath));
  }
  if (extraAnimJson === null) {
    extraAnimJson = parseJsonBuffer(await readFileFn('animations/extra.animation.json'));
  }

  const timingMap = parseExtraAnimationsJson(extraAnimJson);
  const wheelEntries = collectWheelEntriesFromYsmJson(ysmJson);

  const resolveLangValue = (
    i18nKey: string,
    inlineVal: unknown,
    rejectPlaceholderKeys: readonly string[],
  ): string => {
    const zh = langZh.get(i18nKey);
    if (zh !== undefined && zh.trim() !== '') return zh;
    const en = langEn.get(i18nKey);
    if (en !== undefined && en.trim() !== '') return en;
    if (typeof inlineVal === 'string') {
      const trimmedInline = inlineVal.trim();
      if (trimmedInline === '' || rejectPlaceholderKeys.includes(trimmedInline)) {
        return '';
      }
      const mappedZh = langZh.get(trimmedInline);
      if (mappedZh !== undefined && mappedZh.trim() !== '') return mappedZh;
      const mappedEn = langEn.get(trimmedInline);
      if (mappedEn !== undefined && mappedEn.trim() !== '') return mappedEn;
      return trimmedInline;
    }
    return '';
  };

  const cleanName = sanitizePackText(
    resolveLangValue('metadata.name', metadata?.['name'], ['metadata.name']),
    80,
  );
  const name = cleanName !== '' ? cleanName : null;

  const free = typeof props?.['free'] === 'boolean' ? props['free'] : null;

  const tips = sanitizePackText(
    resolveLangValue('metadata.tips', metadata?.['tips'], ['metadata.tips']),
    200,
  );
  const textures = extractTexturesFromYsmJson(ysmJson);

  const emotes: YsmEmoteSlotSpec[] = [];
  const seenAnimIds = new Set<string>();

  for (const { rawKey, rawValue } of wheelEntries) {
    if (emotes.length >= YSM_MAX_MODEL_EMOTES) break;
    const trimmedKey = rawKey.trim();
    if (trimmedKey === '' || trimmedKey.startsWith('#')) continue;
    if (!isSafeYsmAnimId(trimmedKey) || seenAnimIds.has(trimmedKey)) continue;

    const trimmedVal = rawValue.trim();
    const isConfigButtonRef = trimmedVal.startsWith('#');
    const animExistsInFile = timingMap.has(trimmedKey);
    // 跳过仅用于打开配置面板的 `#button` 项，除非 `extra.animation.json` 确实存在同名可播动画
    if (isConfigButtonRef && !animExistsInFile) continue;

    const i18nAnimKey = `properties.extra_animation.${trimmedKey}`;
    const resolvedHumanLabel = sanitizePackText(
      resolveLangValue(i18nAnimKey, isConfigButtonRef ? '' : trimmedVal, [i18nAnimKey]),
      YSM_MAX_EMOTE_LABEL_CHARS,
    );
    const isSelfDescriptiveId = !/^extra\d+$/i.test(trimmedKey);
    const labeled = resolvedHumanLabel !== '' || isSelfDescriptiveId;
    const label =
      resolvedHumanLabel !== ''
        ? resolvedHumanLabel
        : sanitizePackText(trimmedKey, YSM_MAX_EMOTE_LABEL_CHARS) || trimmedKey;

    const rawDesc =
      langZh.get(`properties.extra_animation.${trimmedKey}.desc`) ??
      langEn.get(`properties.extra_animation.${trimmedKey}.desc`) ??
      '';
    const description = sanitizePackText(rawDesc, YSM_MAX_EMOTE_DESC_CHARS);
    const timing = timingMap.get(trimmedKey);
    const loop = timing?.loop ?? false;
    const defaultDurationMs = timing?.defaultDurationMs ?? YSM_DEFAULT_ONESHOT_EMOTE_DURATION_MS;
    const semanticTag = labeled ? inferEmoteSemanticTag(label, description, trimmedKey) : null;

    seenAnimIds.add(trimmedKey);
    emotes.push({
      animId: trimmedKey,
      label,
      ...(description !== '' ? { description } : {}),
      ...(semanticTag !== null ? { semanticTag } : {}),
      loop,
      defaultDurationMs,
      labeled,
    });
  }

  // 若 `ysm.json` 未显式列 `extra_animation`，但 `animations/extra.animation.json` 存在动作，兜底收录
  if (emotes.length === 0 && timingMap.size > 0) {
    for (const [animId, timing] of timingMap.entries()) {
      if (emotes.length >= YSM_MAX_MODEL_EMOTES) break;
      const zhLabel = sanitizePackText(
        langZh.get(`properties.extra_animation.${animId}`) ?? '',
        YSM_MAX_EMOTE_LABEL_CHARS,
      );
      const enLabel = sanitizePackText(
        langEn.get(`properties.extra_animation.${animId}`) ?? '',
        YSM_MAX_EMOTE_LABEL_CHARS,
      );
      const resolvedLabel = zhLabel || enLabel;
      const labeled = resolvedLabel !== '' || !/^extra\d+$/i.test(animId);
      const label = resolvedLabel !== '' ? resolvedLabel : animId;
      const semanticTag = labeled ? inferEmoteSemanticTag(label, '', animId) : null;
      emotes.push({
        animId,
        label,
        ...(semanticTag !== null ? { semanticTag } : {}),
        loop: timing.loop,
        defaultDurationMs: timing.defaultDurationMs,
        labeled,
      });
    }
  }

  const hasExtraAnimations =
    emotes.length > 0 || rawExtraAnimPath !== null || timingMap.size > 0;

  return {
    modelIdSuffix,
    name,
    free,
    tips,
    textures,
    hasExtraAnimations,
    emotes,
  };
}

/** 扫描一个未加密 YSM 文件夹（单模型 `<dir>/ysm.json` 或多模型包 `<dir>/ysm-pack.json`）。 */
export async function scanUnencryptedYsmFolder(
  folderPath: string,
): Promise<readonly ParsedUnencryptedYsmModel[]> {
  const rootYsm = await readSafeFolderFile(folderPath, 'ysm.json', YSM_MAX_UNENCRYPTED_PACK_FILE_BYTES);
  if (rootYsm !== null) {
    const parsed = await parseUnencryptedYsmModel(
      (rel) => readSafeFolderFile(folderPath, rel, YSM_MAX_UNENCRYPTED_PACK_FILE_BYTES),
      null,
    );
    return parsed !== null ? [parsed] : [];
  }

  const packMeta = parseJsonBuffer(
    await readSafeFolderFile(folderPath, 'ysm-pack.json', YSM_MAX_UNENCRYPTED_PACK_FILE_BYTES),
  );
  if (packMeta === null) return [];

  const subEntries = await readdir(folderPath, { withFileTypes: true });
  const subDirs = subEntries
    .filter((e) => !e.isSymbolicLink() && e.isDirectory())
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const out: ParsedUnencryptedYsmModel[] = [];
  for (const sub of subDirs) {
    const subDir = join(folderPath, sub.name);
    const parsed = await parseUnencryptedYsmModel(
      (rel) => readSafeFolderFile(subDir, rel, YSM_MAX_UNENCRYPTED_PACK_FILE_BYTES),
      sub.name,
    );
    if (parsed !== null) {
      out.push(parsed);
    }
  }
  return out;
}

interface ZipCentralEntry {
  readonly fileName: string;
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

function findEocdOffset(tail: Buffer): number {
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === EOCD_SIGNATURE) {
      const commentLen = tail.readUInt16LE(i + 20);
      if (i + 22 + commentLen === tail.length) {
        return i;
      }
    }
  }
  return -1;
}

function normalizeZipEntryName(raw: string): string | null {
  if (raw === '' || raw.endsWith('/')) return null;
  const cleaned = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  if (cleaned === '' || cleaned.startsWith('/') || cleaned.includes('\0')) return null;
  const segs = cleaned.split('/');
  for (const seg of segs) {
    if (seg === '' || seg === '.' || seg === '..') return null;
  }
  return cleaned;
}

/** 扫描一个未加密 `.zip` YSM 模型包（严格校验中央目录边界与解压大小，防 Zip 炸弹）。 */
export async function scanUnencryptedYsmZip(
  zipPath: string,
): Promise<readonly ParsedUnencryptedYsmModel[]> {
  let linkStat;
  try {
    linkStat = await lstat(zipPath);
  } catch {
    return [];
  }
  if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
    return [];
  }
  const fh = await open(zipPath, NOFOLLOW_READ_FLAGS);
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size < 22 || st.size > YSM_MAX_ZIP_ARCHIVE_BYTES) {
      return [];
    }

    const tailSize = Math.min(st.size, 65_557);
    const tailOffset = st.size - tailSize;
    const tailBuf = Buffer.allocUnsafe(tailSize);
    const tailRead = await fh.read(tailBuf, 0, tailSize, tailOffset);
    const eocdRel = findEocdOffset(tailBuf.subarray(0, tailRead.bytesRead));
    if (eocdRel === -1) return [];

    const eocd = tailBuf.subarray(eocdRel, eocdRel + 22);
    const diskNum = eocd.readUInt16LE(4);
    const cdDisk = eocd.readUInt16LE(6);
    const totalEntries = eocd.readUInt16LE(10);
    const cdSize = eocd.readUInt32LE(12);
    const cdOffset = eocd.readUInt32LE(16);
    if (
      diskNum !== 0 ||
      cdDisk !== 0 ||
      totalEntries === 0xffff ||
      totalEntries > YSM_MAX_ZIP_ENTRIES ||
      cdSize === 0xffffffff ||
      cdOffset === 0xffffffff ||
      cdOffset + cdSize > tailOffset + eocdRel ||
      cdSize > 4 * 1024 * 1024
    ) {
      return [];
    }

    const cdBuf = Buffer.allocUnsafe(cdSize);
    const cdRead = await fh.read(cdBuf, 0, cdSize, cdOffset);
    if (cdRead.bytesRead !== cdSize) return [];

    const entryMap = new Map<string, ZipCentralEntry>();
    let pos = 0;
    for (let i = 0; i < totalEntries && pos + 46 <= cdSize; i += 1) {
      if (cdBuf.readUInt32LE(pos) !== CD_SIGNATURE) return [];
      const flags = cdBuf.readUInt16LE(pos + 8);
      const compressionMethod = cdBuf.readUInt16LE(pos + 10);
      const compressedSize = cdBuf.readUInt32LE(pos + 20);
      const uncompressedSize = cdBuf.readUInt32LE(pos + 24);
      const fileNameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const externalAttrs = cdBuf.readUInt32LE(pos + 38);
      const localHeaderOffset = cdBuf.readUInt32LE(pos + 42);

      const headerEnd = pos + 46 + fileNameLen + extraLen + commentLen;
      if (headerEnd > cdSize) return [];

      const rawName = cdBuf.subarray(pos + 46, pos + 46 + fileNameLen).toString('utf8');
      pos = headerEnd;

      const isSymlink = ((externalAttrs >>> 16) & 0o170000) === 0o120000;
      const isEncrypted = (flags & 0x01) !== 0;
      if (isSymlink || isEncrypted) continue;

      const normalizedName = normalizeZipEntryName(rawName);
      if (normalizedName !== null && !entryMap.has(normalizedName)) {
        entryMap.set(normalizedName, {
          fileName: normalizedName,
          compressionMethod,
          compressedSize,
          uncompressedSize,
          localHeaderOffset,
        });
      }
    }

    const readZipEntry = async (entryName: string): Promise<Buffer | null> => {
      const normalized = normalizeSafePackRelPath(entryName)?.join('/') ?? null;
      if (normalized === null) return null;
      const meta = entryMap.get(normalized);
      if (meta === undefined) return null;
      if (
        meta.compressedSize > YSM_MAX_UNENCRYPTED_PACK_FILE_BYTES ||
        meta.uncompressedSize > YSM_MAX_UNENCRYPTED_PACK_FILE_BYTES ||
        (meta.compressionMethod !== 0 && meta.compressionMethod !== 8)
      ) {
        return null;
      }

      const lfh = Buffer.allocUnsafe(30);
      const lfhRead = await fh.read(lfh, 0, 30, meta.localHeaderOffset);
      if (lfhRead.bytesRead !== 30 || lfh.readUInt32LE(0) !== LFH_SIGNATURE) return null;
      const lfhNameLen = lfh.readUInt16LE(26);
      const lfhExtraLen = lfh.readUInt16LE(28);
      const dataOffset = meta.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
      if (dataOffset + meta.compressedSize > st.size) return null;

      const compBuf = Buffer.allocUnsafe(meta.compressedSize);
      const dataRead = await fh.read(compBuf, 0, meta.compressedSize, dataOffset);
      if (dataRead.bytesRead !== meta.compressedSize) return null;

      if (meta.compressionMethod === 0) {
        return compBuf;
      }
      try {
        const inflated = inflateRawSync(compBuf, {
          maxOutputLength: YSM_MAX_UNENCRYPTED_PACK_FILE_BYTES,
        });
        return inflated.length <= YSM_MAX_UNENCRYPTED_PACK_FILE_BYTES ? inflated : null;
      } catch {
        return null;
      }
    };

    if (entryMap.has('ysm.json')) {
      const parsed = await parseUnencryptedYsmModel(readZipEntry, null);
      return parsed !== null ? [parsed] : [];
    }

    // 兼容将单模型文件夹整体压缩后多一层顶级目录的场景（`<top>/ysm.json`）
    const ysmPaths = [...entryMap.keys()].filter((k) => k === 'ysm.json' || k.endsWith('/ysm.json'));
    if (ysmPaths.length === 1 && !entryMap.has('ysm-pack.json')) {
      const only = ysmPaths[0]!;
      const parts = only.split('/');
      if (parts.length === 2) {
        const prefix = `${parts[0]!}/`;
        const parsed = await parseUnencryptedYsmModel((rel) => {
          const segs = normalizeSafePackRelPath(rel);
          if (segs === null) return Promise.resolve(null);
          return readZipEntry(`${prefix}${segs.join('/')}`);
        }, null);
        return parsed !== null ? [parsed] : [];
      }
    }

    return [];
  } catch {
    return [];
  } finally {
    await fh.close();
  }
}

function parseMetaSlotList(rawList: unknown, contextLabel: string): readonly YsmEmoteSlotSpec[] {
  if (!Array.isArray(rawList)) {
    throw new Error(`${contextLabel} 必须是动作槽位数组`);
  }
  const out: YsmEmoteSlotSpec[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawList.length; i += 1) {
    if (out.length >= YSM_MAX_MODEL_EMOTES) break;
    const item = rawList[i];
    if (!isPlainObject(item)) {
      throw new Error(`${contextLabel}[${i}] 必须是对象`);
    }
    const animId = item['animId'];
    if (typeof animId !== 'string' || !isSafeYsmAnimId(animId)) {
      throw new Error(`${contextLabel}[${i}].animId 不合法`);
    }
    if (seen.has(animId)) continue;
    const rawLabel = item['label'];
    if (typeof rawLabel !== 'string') {
      throw new Error(`${contextLabel}[${i}].label 必须为字符串`);
    }
    const label = sanitizePackText(rawLabel, YSM_MAX_EMOTE_LABEL_CHARS);
    if (label === '') {
      throw new Error(`${contextLabel}[${i}].label 清洗后不能为空`);
    }

    const description =
      typeof item['description'] === 'string'
        ? sanitizePackText(item['description'], YSM_MAX_EMOTE_DESC_CHARS)
        : '';

    const aliases: string[] = [];
    const seenAliases = new Set<string>();
    if (Array.isArray(item['aliases'])) {
      for (const a of item['aliases']) {
        if (aliases.length >= YSM_MAX_EMOTE_ALIASES) break;
        if (typeof a !== 'string') continue;
        const clean = sanitizePackText(a, YSM_MAX_EMOTE_ID_CHARS);
        if (clean !== '' && !seenAliases.has(clean.toLowerCase())) {
          seenAliases.add(clean.toLowerCase());
          aliases.push(clean);
        }
      }
    }

    const labeled = item['labeled'] !== false;
    const loop = item['loop'] === true;
    const defaultDurationMs = clampEmoteDurationMs(
      item['defaultDurationMs'],
      loop ? YSM_DEFAULT_LOOP_EMOTE_DURATION_MS : YSM_DEFAULT_ONESHOT_EMOTE_DURATION_MS,
    );
    const rawSemantic = item['semanticTag'];
    let semanticTag: YsmEmoteSemanticTag | null;
    if (rawSemantic === undefined) {
      semanticTag = labeled ? inferEmoteSemanticTag(label, description, animId) : null;
    } else if (rawSemantic === null) {
      semanticTag = null;
    } else if (isSemanticEmoteTag(rawSemantic)) {
      semanticTag = rawSemantic;
    } else {
      throw new Error(`${contextLabel}[${i}].semanticTag 不受支持`);
    }

    seen.add(animId);
    out.push({
      animId,
      label,
      ...(description !== '' ? { description } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
      ...(rawSemantic !== undefined || semanticTag !== null ? { semanticTag } : {}),
      loop,
      defaultDurationMs,
      labeled,
    });
  }
  return out;
}

/**
 * 读取并校验操作者提供的 `--emote-meta=<json>` 动作标注 sidecar 文件（为加密 `.ysm` 提供可信标签）。
 */
export async function loadYsmEmoteMetaFile(
  metaPath: string,
  maxBytes = 262_144,
): Promise<YsmEmoteMetaConfig> {
  const buf = await readBoundedRegularFile(metaPath, maxBytes);
  let raw: unknown;
  try {
    raw = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')) as unknown;
  } catch {
    throw new Error('emote-meta JSON 语法解析失败');
  }
  if (!isPlainObject(raw)) {
    throw new Error('emote-meta 根值必须是 JSON 对象');
  }

  let defaultEmotes: readonly YsmEmoteSlotSpec[] = [];
  const modelEmotes = new Map<string, readonly YsmEmoteSlotSpec[]>();

  if (raw['default'] !== undefined && raw['default'] !== null) {
    defaultEmotes = parseMetaSlotList(raw['default'], 'default');
  }

  const rawModels = isPlainObject(raw['models']) ? raw['models'] : null;
  if (rawModels !== null) {
    for (const [modelId, slotList] of Object.entries(rawModels)) {
      modelEmotes.set(modelId, parseMetaSlotList(slotList, `models.${modelId}`));
    }
  } else {
    // 兼容简写：`{ "ba_arona.ysm": [...], "default": [...] }`
    for (const [key, val] of Object.entries(raw)) {
      if (key === 'default' || key === 'models') continue;
      modelEmotes.set(key, parseMetaSlotList(val, key));
    }
  }

  return { defaultEmotes, modelEmotes };
}
