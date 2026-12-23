/**
 * Per-entity persistent store for model-authored OpenCV + depth vision patterns.
 *
 * Built-in patterns (`BUILTIN_VISION_PATTERNS`) are always visible and read-only;
 * the LLM can create, update, test, and delete its own custom patterns via `mc_vision_pattern`.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { BUILTIN_VISION_PATTERNS, type VisionPatternRecord } from './builtin-patterns.js';

const PATTERN_NAME_RE = /^[a-z][a-z0-9_-]{1,47}$/;
const MAX_PATTERN_CODE_BYTES = 32 * 1024;
const MAX_CUSTOM_PATTERNS = 48;

const FORBIDDEN_CODE_PATTERNS: readonly { readonly re: RegExp; readonly reason: string }[] = [
  { re: /\brequire\s*\(/, reason: '禁止调用 require()' },
  { re: /\bprocess\s*\./, reason: '禁止访问 process' },
  { re: /\bglobalThis\b/, reason: '禁止访问 globalThis' },
  { re: /\beval\s*\(/, reason: '禁止使用 eval()' },
  { re: /\bnew\s+Function\b/, reason: '禁止使用 new Function()' },
  { re: /\bimport\s*\(/, reason: '禁止动态 import()' },
  { re: /\b__proto__\b/, reason: '禁止原型污染属性' },
];

export interface SaveVisionPatternInput {
  readonly name: string;
  readonly description: string;
  readonly code: string;
  readonly defaultParams?: Readonly<Record<string, unknown>>;
}

export function validateVisionPatternCode(code: string): string | null {
  if (typeof code !== 'string' || code.trim().length < 10) {
    return '模式代码不能为空且需定义 function run(frame, cv, draw, params)';
  }
  if (Buffer.byteLength(code, 'utf8') > MAX_PATTERN_CODE_BYTES) {
    return `模式代码体积超限（上限 ${MAX_PATTERN_CODE_BYTES} 字节）`;
  }
  for (const rule of FORBIDDEN_CODE_PATTERNS) {
    if (rule.re.test(code)) {
      return `静态安全检查拦截：${rule.reason}`;
    }
  }
  if (!/\bfunction\s+(?:run|detect)\s*\(/.test(code) && !/\bconst\s+(?:run|detect)\s*=/.test(code)) {
    return '模式代码必须定义入口函数 `function run(frame, cv, draw, params)`';
  }
  return null;
}

export class VisionPatternStore {
  readonly #filePath: string | null;
  readonly #builtinByName = new Map<string, VisionPatternRecord>();
  readonly #customByName = new Map<string, VisionPatternRecord>();
  #loaded = false;

  constructor(options?: { readonly dataDir?: string; readonly entityId?: string }) {
    for (const item of BUILTIN_VISION_PATTERNS) {
      this.#builtinByName.set(item.name, item);
    }
    if (
      typeof options?.dataDir === 'string' &&
      options.dataDir.trim() !== '' &&
      typeof options?.entityId === 'string' &&
      options.entityId.trim() !== ''
    ) {
      const safeId = options.entityId.replace(/[^a-zA-Z0-9._-]/g, '_');
      this.#filePath = join(options.dataDir, 'vision-patterns', `${safeId}.json`);
    } else {
      this.#filePath = null;
    }
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    if (this.#filePath === null) return;
    try {
      const raw = await readFile(this.#filePath, 'utf8');
      const parsed = JSON.parse(raw) as { readonly patterns?: readonly VisionPatternRecord[] };
      if (Array.isArray(parsed.patterns)) {
        for (const p of parsed.patterns) {
          if (
            p !== null &&
            typeof p === 'object' &&
            typeof p.name === 'string' &&
            PATTERN_NAME_RE.test(p.name) &&
            !this.#builtinByName.has(p.name) &&
            typeof p.code === 'string'
          ) {
            this.#customByName.set(p.name, {
              name: p.name,
              description: typeof p.description === 'string' ? p.description : '',
              code: p.code,
              defaultParams:
                p.defaultParams !== null && typeof p.defaultParams === 'object'
                  ? p.defaultParams
                  : {},
              builtin: false,
              updatedAtMs: typeof p.updatedAtMs === 'number' ? p.updatedAtMs : Date.now(),
            });
          }
        }
      }
    } catch {
      // Fresh store
    }
  }

  async #persist(): Promise<void> {
    if (this.#filePath === null) return;
    await mkdir(dirname(this.#filePath), { recursive: true });
    const tmpPath = `${this.#filePath}.tmp.${process.pid}.${Date.now()}`;
    const body = JSON.stringify(
      {
        schemaVersion: 1,
        patterns: [...this.#customByName.values()],
      },
      null,
      2,
    );
    await writeFile(tmpPath, `${body}\n`, 'utf8');
    await rename(tmpPath, this.#filePath);
  }

  async list(): Promise<readonly VisionPatternRecord[]> {
    await this.#ensureLoaded();
    return [...this.#builtinByName.values(), ...this.#customByName.values()];
  }

  async get(name: string): Promise<VisionPatternRecord | null> {
    await this.#ensureLoaded();
    const key = name.trim();
    return this.#customByName.get(key) ?? this.#builtinByName.get(key) ?? null;
  }

  async save(input: SaveVisionPatternInput): Promise<{
    readonly ok: boolean;
    readonly error?: string;
    readonly pattern?: VisionPatternRecord;
  }> {
    await this.#ensureLoaded();
    const name = input.name.trim();
    if (!PATTERN_NAME_RE.test(name)) {
      return {
        ok: false,
        error: '模式名称不合法：需以小写字母开头，仅含小写字母/数字/_/-，长度 2–48',
      };
    }
    if (this.#builtinByName.has(name)) {
      return {
        ok: false,
        error: `内置模式 "${name}" 不可覆盖，请另起一个新名称保存自定义版本`,
      };
    }
    if (!this.#customByName.has(name) && this.#customByName.size >= MAX_CUSTOM_PATTERNS) {
      return {
        ok: false,
        error: `自定义视觉模式数量已达上限（${MAX_CUSTOM_PATTERNS}），请先删除不用的旧模式`,
      };
    }
    const codeErr = validateVisionPatternCode(input.code);
    if (codeErr !== null) {
      return { ok: false, error: codeErr };
    }
    const rec: VisionPatternRecord = {
      name,
      description: input.description.trim().slice(0, 300) || '自定义 OpenCV + 景深识别模式',
      code: input.code,
      defaultParams: input.defaultParams ?? {},
      builtin: false,
      updatedAtMs: Date.now(),
    };
    this.#customByName.set(name, rec);
    await this.#persist();
    return { ok: true, pattern: rec };
  }

  async delete(name: string): Promise<{ readonly ok: boolean; readonly error?: string }> {
    await this.#ensureLoaded();
    const key = name.trim();
    if (this.#builtinByName.has(key)) {
      return { ok: false, error: `内置模式 "${key}" 不可删除` };
    }
    if (!this.#customByName.delete(key)) {
      return { ok: false, error: `未找到自定义视觉模式 "${key}"` };
    }
    await this.#persist();
    return { ok: true };
  }
}
