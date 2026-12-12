/**
 * 按实体隔离的行为脚本持久化存储（含版本历史与连续崩溃自动回滚）。
 *
 * 目录布局：
 *   `<dataDir>/entities/<entityId>/mc-behaviors/`
 *     ├── `<name>.js`                    # 当前生效的自定义脚本
 *     ├── `metadata.json`                # 版本元数据、备注与连续失败计数
 *     └── `.history/<name>.v<N>.js`      # 历史版本快照
 *
 * 硬性安全约束：
 *   - `entityId` 与 `name` 严格校验 `/^[a-z][a-z0-9_-]{0,63}$/`，且二次核验解析路径不越界；
 *   - `replace` 落盘前必须通过 `validateScript`（静态安全检查 + 隔离 Worker 试加载），失败零落盘；
 *   - 自定义脚本连续崩溃/超时达到阈值（默认 2 次）自动切回内置 `builtin` 版本。
 */

import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import {
  BEHAVIOR_API_REFERENCE,
  loadBuiltinBehaviors,
} from '../builtin-behaviors/index.js';
import type {
  ActionMethodName,
  BehaviorFailureRecordResult,
  BehaviorInspectResult,
  BehaviorMeta,
  BehaviorOverlayKind,
  BehaviorPatchEdit,
  BehaviorReplaceResult,
  BehaviorResetResult,
  BehaviorResetTarget,
  BehaviorSaveOptions,
  BehaviorSelectResult,
  BehaviorSelectTarget,
  BehaviorSource,
  BehaviorStoredVersionSummary,
  BehaviorSuccessRecordResult,
  BehaviorSummary,
  BehaviorTestOptions,
  BehaviorTestResult,
  BehaviorTestTraceEntry,
  BuiltinBehaviorEntry,
  Json,
  SandboxActionsBridge,
  SandboxBridgeMethod,
  SandboxPrimitiveBridge,
  SandboxSenseBridge,
  ScriptValidationResult,
  SenseMethodName,
  ValidationDiagnostic,
} from './types.js';
import {
  ACTION_METHODS,
  BEHAVIOR_IDENTIFIER_RE,
  SENSE_METHODS,
} from './types.js';
import { validateScriptStatic } from './static-validator.js';
import { WorkerScriptRunner } from './script-runner.js';
import { parseModuleExports } from './worker-bootstrap.js';

export const DEFAULT_MAX_CONSECUTIVE_LOGICAL_FAILURES = 4;

const DEFAULT_MAX_CONSECUTIVE_FAILURES = 2;
const DEFAULT_VALIDATE_TIMEOUT_MS = 2_000;
const MAX_DRY_RUN_TIMEOUT_MS = 3_000;
const MAX_DRY_RUN_CALL_TIMEOUT_MS = 1_500;
const MAX_DRY_RUN_TRACE_ENTRIES = 128;
const METADATA_VERSION = 1;

interface HistorySnapshotMeta {
  readonly version: number;
  readonly file: string;
  readonly overlayKind?: BehaviorOverlayKind;
  readonly wrapperFile?: string;
  readonly patchFile?: string;
  readonly builtinHash?: string;
  readonly savedAt: string;
  readonly meta: BehaviorMeta;
  readonly note?: string;
  readonly createdBy?: 'reflection' | 'main';
  readonly everActivated?: boolean;
}

interface StoredBehaviorEntry {
  activeSource: BehaviorSource;
  overlayKind?: BehaviorOverlayKind;
  version: number;
  latestVersion: number;
  meta: BehaviorMeta;
  builtinHash?: string;
  patchEdits?: readonly BehaviorPatchEdit[];
  consecutiveFailures: number;
  consecutiveLogicalFailures?: number;
  note?: string;
  createdBy?: 'reflection' | 'main';
  updatedAt: string;
  lastError?: string;
  lastFailureAt?: string;
  lastLogicalError?: string;
  lastLogicalFailureAt?: string;
  lastRollbackReason?: string;
  history: HistorySnapshotMeta[];
}

interface EntityBehaviorManifest {
  version: number;
  behaviors: Record<string, StoredBehaviorEntry>;
}

export interface ScriptValidatorLike {
  validateScript(
    code: string,
    timeoutMs?: number,
    maxScriptBytes?: number,
  ): Promise<ScriptValidationResult>;
}

export interface BehaviorScriptStoreOptions {
  readonly dataDir: string;
  readonly builtins?: readonly BuiltinBehaviorEntry[];
  readonly validator?: ScriptValidatorLike;
  readonly apiReference?: string;
  readonly maxConsecutiveFailures?: number;
  readonly maxConsecutiveLogicalFailures?: number;
  readonly validateTimeoutMs?: number;
}

function assertValidIdentifier(value: string, label: 'entityId' | 'name'): void {
  if (typeof value !== 'string' || !BEHAVIOR_IDENTIFIER_RE.test(value)) {
    throw new Error(
      `Invalid ${label} "${String(value)}": must match ${BEHAVIOR_IDENTIFIER_RE.source}`,
    );
  }
}

function assertContainedPath(rootDir: string, targetPath: string): string {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetPath);
  const prefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(prefix)) {
    throw new Error(`Path traversal rejected: "${targetPath}" escapes "${rootDir}"`);
  }
  return resolvedTarget;
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    await writeFile(tmpPath, content, 'utf8');
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function readFileOrNull(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'ENOENT') return null;
    throw err;
  }
}

function sanitizeSingleLineNote(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/[\r\n\u0085\u2028\u2029\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned === '' ? undefined : cleaned;
}

export function computeCodeSha256(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}

/**
 * 归一化可选体积上限：仅接受**有限正数**，其余（未传 / `<= 0` / 非有限数）视为不限制。
 * 返回 `null` 表示跳过体积拦截。
 */
function resolveOptionalByteLimit(raw: number | undefined): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const floored = Math.floor(raw);
  return floored > 0 ? floored : null;
}

/**
 * 对行动脚本应用「文本补丁」编辑。
 *
 * `maxBytes` 省略 / `<= 0` 时不拦截结果体积（默认不限制）；仅显式传入有限正数时拦截。
 */
export function applyBehaviorPatchEdits(
  baseCode: string,
  edits: readonly BehaviorPatchEdit[],
  maxBytes?: number,
): { readonly ok: true; readonly code: string } | { readonly ok: false; readonly diagnostics: readonly ValidationDiagnostic[] } {
  const limit = resolveOptionalByteLimit(maxBytes);
  if (!Array.isArray(edits) || edits.length === 0) {
    return {
      ok: false,
      diagnostics: [
        {
          code: 'PATCH_EDITS_EMPTY',
          message: 'Patch edits array must contain at least one { search, replace } edit.',
        },
      ],
    };
  }

  let current = baseCode;
  for (let i = 0; i < edits.length; i += 1) {
    const edit = edits[i];
    if (
      edit === undefined ||
      edit === null ||
      typeof edit.search !== 'string' ||
      edit.search.length === 0 ||
      typeof edit.replace !== 'string'
    ) {
      return {
        ok: false,
        diagnostics: [
          {
            code: 'PATCH_EDIT_INVALID',
            message: `Patch edit #${i + 1} must have a non-empty string "search" and string "replace".`,
          },
        ],
      };
    }

    const firstIdx = current.indexOf(edit.search);
    if (firstIdx === -1) {
      const preview = edit.search.replace(/\s+/g, ' ').slice(0, 80);
      return {
        ok: false,
        diagnostics: [
          {
            code: 'PATCH_SEARCH_NOT_FOUND',
            message: `Patch edit #${i + 1} search text not found in behavior script: "${preview}"`,
          },
        ],
      };
    }

    if (current.indexOf(edit.search, firstIdx + 1) !== -1) {
      const preview = edit.search.replace(/\s+/g, ' ').slice(0, 80);
      return {
        ok: false,
        diagnostics: [
          {
            code: 'PATCH_SEARCH_AMBIGUOUS',
            message: `Patch edit #${i + 1} matched multiple locations; include more surrounding context: "${preview}"`,
          },
        ],
      };
    }

    current = `${current.slice(0, firstIdx)}${edit.replace}${current.slice(firstIdx + edit.search.length)}`;
  }

  if (limit !== null && Buffer.byteLength(current, 'utf8') > limit) {
    return {
      ok: false,
      diagnostics: [
        {
          code: 'PATCH_RESULT_TOO_LARGE',
          message: `Patched behavior script exceeds ${limit} bytes.`,
        },
      ],
    };
  }

  return { ok: true, code: current };
}

/**
 * 把原始行为与包装脚本合成单一模块源码。
 *
 * `maxBytes` 省略 / `<= 0` 时不拦截合成结果体积（默认不限制）。
 */
export function composeWrappedBehavior(
  baseCode: string,
  wrapperCode: string,
  maxBytes?: number,
): { readonly ok: true; readonly code: string } | { readonly ok: false; readonly diagnostics: readonly ValidationDiagnostic[] } {
  const limit = resolveOptionalByteLimit(maxBytes);
  const staticCheck = validateScriptStatic(wrapperCode, limit !== null ? { maxBytes: limit } : undefined);
  if (!staticCheck.ok) {
    return { ok: false, diagnostics: staticCheck.diagnostics };
  }

  const baseParsed = parseModuleExports(baseCode);
  if (!baseParsed.ok) {
    return { ok: false, diagnostics: baseParsed.diagnostics };
  }
  const baseMetaIdent = baseParsed.exportsMap.get('meta');
  const baseRunIdent = baseParsed.exportsMap.get('run');
  if (baseMetaIdent === undefined || baseRunIdent === undefined) {
    return {
      ok: false,
      diagnostics: [
        {
          code: 'WRAP_BASE_INVALID',
          message: 'Base behavior must export both "meta" and "run" to be wrapped.',
        },
      ],
    };
  }

  const wrapParsed = parseModuleExports(wrapperCode);
  if (!wrapParsed.ok) {
    return { ok: false, diagnostics: wrapParsed.diagnostics };
  }

  const wrapMetaIdent = wrapParsed.exportsMap.get('meta');
  const wrapFnIdent = wrapParsed.exportsMap.get('wrap');
  const beforeFnIdent = wrapParsed.exportsMap.get('before');
  const afterFnIdent = wrapParsed.exportsMap.get('after');

  if (wrapFnIdent === undefined && beforeFnIdent === undefined && afterFnIdent === undefined) {
    return {
      ok: false,
      diagnostics: [
        {
          code: 'WRAP_MISSING_HOOK',
          message: 'Wrapper script must export at least one hook: wrap(api, params, next), before(api, params), or after(api, params, result).',
        },
      ],
    };
  }

  const wrapBindings: string[] = [];
  if (wrapMetaIdent !== undefined) wrapBindings.push(`meta: ${wrapMetaIdent}`);
  if (wrapFnIdent !== undefined) wrapBindings.push(`wrap: ${wrapFnIdent}`);
  if (beforeFnIdent !== undefined) wrapBindings.push(`before: ${beforeFnIdent}`);
  if (afterFnIdent !== undefined) wrapBindings.push(`after: ${afterFnIdent}`);

  const composed = [
    'const __wispBaseMod = (() => {',
    baseParsed.bodyCode,
    `\n;\n  return { meta: ${baseMetaIdent}, run: ${baseRunIdent} };`,
    '})();',
    'const __wispWrapMod = (() => {',
    wrapParsed.bodyCode,
    `\n;\n  return { ${wrapBindings.join(', ')} };`,
    '})();',
    'export const meta = __wispWrapMod.meta !== undefined ? __wispWrapMod.meta : __wispBaseMod.meta;',
    'export async function run(api, params) {',
    '  const next = async (nextParams = params) => await __wispBaseMod.run(api, nextParams);',
    '  if (typeof __wispWrapMod.wrap === "function") {',
    '    return await __wispWrapMod.wrap(api, params, next);',
    '  }',
    '  let currentParams = params;',
    '  if (typeof __wispWrapMod.before === "function") {',
    '    const pre = await __wispWrapMod.before(api, currentParams);',
    '    if (pre && typeof pre === "object" && pre.shortCircuit === true) {',
    '      return pre.result;',
    '    }',
    '    if (pre && typeof pre === "object" && pre.params && typeof pre.params === "object") {',
    '      currentParams = pre.params;',
    '    }',
    '  }',
    '  const baseResult = await next(currentParams);',
    '  if (typeof __wispWrapMod.after === "function") {',
    '    return await __wispWrapMod.after(api, currentParams, baseResult);',
    '  }',
    '  return baseResult;',
    '}',
    '',
  ].join('\n');

  if (limit !== null && Buffer.byteLength(composed, 'utf8') > limit) {
    return {
      ok: false,
      diagnostics: [
        {
          code: 'WRAP_COMPOSED_TOO_LARGE',
          message: `Composed wrapped script exceeds ${limit} bytes.`,
        },
      ],
    };
  }

  return { ok: true, code: composed };
}

function defaultMockResponse(kind: 'sense' | 'action', method: string): Json {
  if (kind === 'sense') {
    switch (method) {
      case 'observe':
        return {
          ok: true,
          pos: { x: 0, y: 64, z: 0 },
          hp: 20,
          food: 20,
          threats: [],
          timeOfDay: 'day',
          vitals: {
            health: 20,
            maxHealth: 20,
            food: 20,
            saturation: 5,
            oxygen: 20,
            position: { x: 0, y: 64, z: 0 },
          },
          entities: { hostiles: [], neutrals: [], players: [] },
          self: { position: { x: 0, y: 64, z: 0 }, health: 20, food: 20 },
        };
      case 'vitals':
        return {
          ok: true,
          hp: 20,
          maxHp: 20,
          health: 20,
          food: 20,
          saturation: 5,
          oxygen: 20,
          position: { x: 0, y: 64, z: 0 },
        };
      case 'inventory':
        return {
          ok: true,
          readable: true,
          items: [],
          freeSlots: 36,
          emptySlots: 36,
          totalSlots: 36,
          tools: [],
          keyMaterials: { planks: 0, logs: 0, cobblestone: 0, ironIngots: 0, sticks: 0 },
        };
      case 'nearbyHostiles':
        return { ok: true, count: 0, hostiles: [] };
      case 'scanCrops':
      case 'scanWildFoodAnimals':
      case 'scanNaturalTree':
        return { ok: true, count: 0, items: [] };
      case 'combatReadiness':
        return { ok: true, posture: 'engage', action: 'engage', rawThreatScore: 0, powerScore: 2 };
      default:
        return { ok: false, found: false };
    }
  }
  return { ok: true, dryRun: true, method };
}

function toJsonValue(value: unknown): Json {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (Array.isArray(value)) return value.map((item) => toJsonValue(item));
  if (typeof value === 'object') {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = toJsonValue(v);
    }
    return out;
  }
  return String(value);
}

function parsePatchFileContent(raw: string | null): readonly BehaviorPatchEdit[] | undefined {
  if (raw === null) return undefined;
  try {
    const parsed = JSON.parse(raw) as { edits?: unknown };
    if (Array.isArray(parsed?.edits)) {
      return parsed.edits.filter(
        (item): item is BehaviorPatchEdit =>
          item !== null &&
          typeof item === 'object' &&
          typeof (item as { search?: unknown }).search === 'string' &&
          typeof (item as { replace?: unknown }).replace === 'string',
      );
    }
  } catch {
    // 忽略损坏的 patch 元文件
  }
  return undefined;
}

/**
 * 每实体独立的行为脚本存储与版本管理器。
 */
export class BehaviorScriptStore {
  readonly #dataDir: string;
  readonly #builtins: ReadonlyMap<string, BuiltinBehaviorEntry>;
  readonly #validator: ScriptValidatorLike;
  readonly #testRunner: WorkerScriptRunner;
  readonly #apiReference: string;
  readonly #maxConsecutiveFailures: number;
  readonly #maxConsecutiveLogicalFailures: number;
  readonly #validateTimeoutMs: number;
  readonly #entityLocks = new Map<string, Promise<void>>();

  constructor(options: BehaviorScriptStoreOptions) {
    this.#dataDir = resolve(options.dataDir);
    const builtinList = options.builtins ?? loadBuiltinBehaviors();
    const map = new Map<string, BuiltinBehaviorEntry>();
    for (const entry of builtinList) {
      assertValidIdentifier(entry.name, 'name');
      map.set(entry.name, entry);
    }
    this.#builtins = map;
    const defaultRunner = new WorkerScriptRunner();
    this.#validator = options.validator ?? defaultRunner;
    this.#testRunner = options.validator instanceof WorkerScriptRunner ? options.validator : defaultRunner;
    this.#apiReference = options.apiReference ?? BEHAVIOR_API_REFERENCE;
    this.#maxConsecutiveFailures =
      typeof options.maxConsecutiveFailures === 'number' &&
      Number.isFinite(options.maxConsecutiveFailures)
        ? Math.max(1, Math.floor(options.maxConsecutiveFailures))
        : DEFAULT_MAX_CONSECUTIVE_FAILURES;
    this.#maxConsecutiveLogicalFailures =
      typeof options.maxConsecutiveLogicalFailures === 'number' &&
      Number.isFinite(options.maxConsecutiveLogicalFailures)
        ? Math.max(1, Math.floor(options.maxConsecutiveLogicalFailures))
        : DEFAULT_MAX_CONSECUTIVE_LOGICAL_FAILURES;
    this.#validateTimeoutMs =
      typeof options.validateTimeoutMs === 'number' &&
      Number.isFinite(options.validateTimeoutMs) &&
      options.validateTimeoutMs > 0
        ? Math.min(2_147_483_647, Math.floor(options.validateTimeoutMs))
        : DEFAULT_VALIDATE_TIMEOUT_MS;
  }

  get dataDir(): string {
    return this.#dataDir;
  }

  /**
   * 列出该实体当前可见的全部行为（内置 + 实体自定义覆盖/新增）。
   */
  async list(entityId: string): Promise<readonly BehaviorSummary[]> {
    assertValidIdentifier(entityId, 'entityId');
    return await this.#withEntityLock(entityId, () => this.#listUnlocked(entityId));
  }

  async #listUnlocked(entityId: string): Promise<readonly BehaviorSummary[]> {
    const manifest = await this.#readManifest(entityId);
    const names = new Set<string>([
      ...this.#builtins.keys(),
      ...Object.keys(manifest.behaviors),
    ]);

    const result: BehaviorSummary[] = [];
    for (const name of Array.from(names).sort()) {
      const stored = manifest.behaviors[name];
      const builtin = this.#builtins.get(name);
      const storedVersions = this.#collectStoredVersions(stored);
      const hasUnactivatedCandidate = this.#hasUnactivatedCandidate(
        storedVersions,
        stored?.activeSource ?? 'builtin',
        stored?.version ?? 0,
      );

      if (stored !== undefined && stored.activeSource === 'custom') {
        const scriptPath = this.#scriptPath(entityId, name);
        const diskCode = await readFileOrNull(scriptPath);
        if (diskCode !== null) {
          const overlayKind: BehaviorOverlayKind = stored.overlayKind ?? 'full';
          const currentBuiltinHash = builtin !== undefined ? computeCodeSha256(builtin.code) : undefined;
          let builtinDrifted = false;
          if (
            overlayKind === 'patch' &&
            currentBuiltinHash !== undefined &&
            stored.builtinHash !== undefined &&
            stored.builtinHash !== currentBuiltinHash
          ) {
            const edits = stored.patchEdits ?? parsePatchFileContent(await readFileOrNull(this.#patchPath(entityId, name)));
            const rebased = edits !== undefined ? applyBehaviorPatchEdits(builtin!.code, edits) : { ok: false as const };
            builtinDrifted = !rebased.ok;
          }
          result.push({
            name,
            description: stored.meta.description,
            source: 'custom',
            overlayKind,
            version: stored.version,
            params: stored.meta.params,
            consecutiveFailures: stored.consecutiveFailures,
            ...(stored.consecutiveLogicalFailures !== undefined
              ? { consecutiveLogicalFailures: stored.consecutiveLogicalFailures }
              : {}),
            ...(builtinDrifted ? { builtinDrifted: true } : {}),
            updatedAt: stored.updatedAt,
            ...(storedVersions.length > 0 ? { storedVersions } : {}),
            ...(hasUnactivatedCandidate ? { hasUnactivatedCandidate: true } : {}),
          });
          continue;
        }
      }

      if (builtin !== undefined) {
        result.push({
          name,
          description: builtin.meta.description,
          source: 'builtin',
          version: 0,
          params: builtin.meta.params,
          consecutiveFailures: 0,
          ...(storedVersions.length > 0 ? { storedVersions } : {}),
          ...(hasUnactivatedCandidate ? { hasUnactivatedCandidate: true } : {}),
        });
      } else if (stored !== undefined && storedVersions.length > 0) {
        result.push({
          name,
          description: stored.meta.description,
          source: 'custom',
          version: 0,
          params: stored.meta.params,
          consecutiveFailures: 0,
          updatedAt: stored.updatedAt,
          storedVersions,
          ...(hasUnactivatedCandidate ? { hasUnactivatedCandidate: true } : {}),
        });
      }
    }

    return result;
  }

  /**
   * 检视指定行为的完整可读源码、元信息与沙箱 API 契约说明；传入 `version` 可查看内置原版(0)或仓库历史/候选版本。
   */
  async inspect(
    entityId: string,
    name: string,
    version?: number,
  ): Promise<BehaviorInspectResult | null> {
    assertValidIdentifier(entityId, 'entityId');
    assertValidIdentifier(name, 'name');
    return await this.#withEntityLock(entityId, () => this.#inspectUnlocked(entityId, name, version));
  }

  async #inspectUnlocked(
    entityId: string,
    name: string,
    version?: number,
  ): Promise<BehaviorInspectResult | null> {
    const manifest = await this.#readManifest(entityId);
    const stored = manifest.behaviors[name];
    const builtin = this.#builtins.get(name);
    const activeSource: BehaviorSource = stored?.activeSource ?? 'builtin';
    const activeVersion = activeSource === 'custom' ? (stored?.version ?? 0) : 0;
    const storedVersions = this.#collectStoredVersions(stored);

    if (typeof version === 'number') {
      if (!Number.isInteger(version) || version < 0) return null;
      if (version === 0) {
        if (builtin === undefined) return null;
        return {
          name,
          source: 'builtin',
          version: 0,
          active: activeSource === 'builtin',
          activeSource,
          activeVersion,
          code: builtin.code,
          meta: builtin.meta,
          apiReference: this.#apiReference,
          consecutiveFailures: 0,
          ...(storedVersions.length > 0 ? { storedVersions } : {}),
        };
      }
      if (stored !== undefined && stored.activeSource === 'custom' && stored.version === version) {
        const resolved = await this.#resolveCustomBehavior(entityId, name, stored, builtin);
        if (resolved !== null) {
          return {
            name,
            source: 'custom',
            overlayKind: resolved.overlayKind,
            version: stored.version,
            active: true,
            activeSource,
            activeVersion,
            ...(stored.createdBy !== undefined ? { createdBy: stored.createdBy } : {}),
            code: resolved.code,
            ...(resolved.wrapperCode !== undefined ? { wrapperCode: resolved.wrapperCode } : {}),
            ...(resolved.patchEdits !== undefined ? { patchEdits: resolved.patchEdits } : {}),
            ...(resolved.builtinHash !== undefined ? { builtinHash: resolved.builtinHash } : {}),
            ...(resolved.builtinDrifted ? { builtinDrifted: true } : {}),
            meta: stored.meta,
            apiReference: this.#apiReference,
            consecutiveFailures: stored.consecutiveFailures,
            ...(stored.consecutiveLogicalFailures !== undefined
              ? { consecutiveLogicalFailures: stored.consecutiveLogicalFailures }
              : {}),
            ...(stored.note !== undefined ? { note: stored.note } : {}),
            updatedAt: stored.updatedAt,
            ...(storedVersions.length > 0 ? { storedVersions } : {}),
          };
        }
      }
      const snap = stored?.history.find((h) => h.version === version);
      if (snap === undefined) return null;
      const resolvedSnap = await this.#resolveHistorySnapshot(entityId, snap, builtin);
      if (resolvedSnap === null) return null;
      return {
        name,
        source: 'custom',
        overlayKind: resolvedSnap.overlayKind,
        version: snap.version,
        active: false,
        activeSource,
        activeVersion,
        ...(snap.createdBy !== undefined ? { createdBy: snap.createdBy } : {}),
        code: resolvedSnap.code,
        ...(resolvedSnap.wrapperCode !== undefined ? { wrapperCode: resolvedSnap.wrapperCode } : {}),
        ...(resolvedSnap.patchEdits !== undefined ? { patchEdits: resolvedSnap.patchEdits } : {}),
        ...(resolvedSnap.builtinHash !== undefined ? { builtinHash: resolvedSnap.builtinHash } : {}),
        ...(resolvedSnap.builtinDrifted ? { builtinDrifted: true } : {}),
        meta: snap.meta,
        apiReference: this.#apiReference,
        consecutiveFailures: 0,
        ...(snap.note !== undefined ? { note: snap.note } : {}),
        updatedAt: snap.savedAt,
        ...(storedVersions.length > 0 ? { storedVersions } : {}),
      };
    }

    if (stored !== undefined && stored.activeSource === 'custom') {
      const resolved = await this.#resolveCustomBehavior(entityId, name, stored, builtin);
      if (resolved !== null) {
        return {
          name,
          source: 'custom',
          overlayKind: resolved.overlayKind,
          version: stored.version,
          active: true,
          activeSource,
          activeVersion,
          ...(stored.createdBy !== undefined ? { createdBy: stored.createdBy } : {}),
          code: resolved.code,
          ...(resolved.wrapperCode !== undefined ? { wrapperCode: resolved.wrapperCode } : {}),
          ...(resolved.patchEdits !== undefined ? { patchEdits: resolved.patchEdits } : {}),
          ...(resolved.builtinHash !== undefined ? { builtinHash: resolved.builtinHash } : {}),
          ...(resolved.builtinDrifted ? { builtinDrifted: true } : {}),
          meta: stored.meta,
          apiReference: this.#apiReference,
          consecutiveFailures: stored.consecutiveFailures,
          ...(stored.consecutiveLogicalFailures !== undefined
            ? { consecutiveLogicalFailures: stored.consecutiveLogicalFailures }
            : {}),
          ...(stored.note !== undefined ? { note: stored.note } : {}),
          updatedAt: stored.updatedAt,
          ...(storedVersions.length > 0 ? { storedVersions } : {}),
        };
      }
    }

    if (builtin !== undefined) {
      return {
        name,
        source: 'builtin',
        version: 0,
        active: true,
        activeSource: 'builtin',
        activeVersion: 0,
        code: builtin.code,
        meta: builtin.meta,
        apiReference: this.#apiReference,
        consecutiveFailures: 0,
        ...(storedVersions.length > 0 ? { storedVersions } : {}),
      };
    }

    return null;
  }

  /**
   * 校验并持久化实体行为脚本（`activate: false` 时仅写入版本仓，不切换线上激活脚本）。
   */
  async replace(
    entityId: string,
    name: string,
    code: string,
    note?: string,
    options?: BehaviorSaveOptions,
  ): Promise<BehaviorReplaceResult> {
    assertValidIdentifier(entityId, 'entityId');
    assertValidIdentifier(name, 'name');

    if (options?.requireBuiltin === true && !this.#builtins.has(name)) {
      return {
        ok: false,
        diagnostics: [
          {
            code: 'BUILTIN_NOT_FOUND',
            message: `Cannot replace behavior "${name}": reflection can only optimize existing builtin behaviors and cannot create new custom behaviors.`,
          },
        ],
      };
    }

    const validation = await this.#validator.validateScript(code, this.#validateTimeoutMs);
    if (!validation.ok) {
      return { ok: false, diagnostics: validation.diagnostics };
    }

    if (validation.meta.name !== name) {
      return {
        ok: false,
        diagnostics: [
          {
            code: 'META_NAME_MISMATCH',
            message: `Script meta.name ("${validation.meta.name}") does not match target behavior name ("${name}").`,
          },
        ],
      };
    }

    const activate = options?.activate !== false;
    const createdBy = options?.createdBy;
    const cleanNote = sanitizeSingleLineNote(note);

    return await this.#withEntityLock(entityId, async () => {
      const manifest = await this.#readManifest(entityId);
      const existing = manifest.behaviors[name];
      const now = new Date().toISOString();

      if (!activate) {
        const stored = await this.#storeUnactivatedCandidate({
          entityId,
          name,
          manifest,
          existing,
          overlayKind: 'full',
          composedCode: code,
          validationMeta: validation.meta,
          now,
          ...(cleanNote !== undefined ? { note: cleanNote } : {}),
          ...(createdBy !== undefined ? { createdBy } : {}),
        });
        return {
          ok: true,
          name,
          source: 'custom',
          overlayKind: 'full',
          version: stored.nextVersion,
          activated: false,
          activeSource: stored.activeSource,
          activeVersion: stored.activeVersion,
          ...(cleanNote !== undefined ? { note: cleanNote } : {}),
          meta: validation.meta,
        };
      }

      const history: HistorySnapshotMeta[] = existing !== undefined ? [...existing.history] : [];

      // 若磁盘上存在当前生效的自定义版本，先归档快照再覆盖
      await this.#archiveActiveSnapshot(entityId, name, existing, history, now);

      const nextVersion = (existing?.latestVersion ?? 0) + 1;
      await atomicWriteFile(this.#scriptPath(entityId, name), code);
      await rm(this.#wrapperPath(entityId, name), { force: true });
      await rm(this.#patchPath(entityId, name), { force: true });

      const nextEntry: StoredBehaviorEntry = {
        activeSource: 'custom',
        overlayKind: 'full',
        version: nextVersion,
        latestVersion: nextVersion,
        meta: validation.meta,
        consecutiveFailures: 0,
        consecutiveLogicalFailures: 0,
        updatedAt: now,
        history,
        ...(cleanNote !== undefined ? { note: cleanNote } : {}),
        ...(createdBy !== undefined ? { createdBy } : {}),
      };

      manifest.behaviors[name] = nextEntry;
      await this.#writeManifest(entityId, manifest);

      return {
        ok: true,
        name,
        source: 'custom',
        overlayKind: 'full',
        version: nextVersion,
        activated: true,
        activeSource: 'custom',
        activeVersion: nextVersion,
        ...(cleanNote !== undefined ? { note: cleanNote } : {}),
        meta: validation.meta,
      };
    });
  }

  /**
   * 推荐优先形式：用薄包装层 (`wrap`/`before`/`after`) 覆写指定内置行为，不复制整套大脚本，并随内置脚本自动 rebase。
   */
  async wrap(
    entityId: string,
    name: string,
    wrapperCode: string,
    note?: string,
    options?: BehaviorSaveOptions,
  ): Promise<BehaviorReplaceResult> {
    assertValidIdentifier(entityId, 'entityId');
    assertValidIdentifier(name, 'name');

    const builtin = this.#builtins.get(name);
    if (builtin === undefined) {
      return {
        ok: false,
        diagnostics: [
          {
            code: 'BUILTIN_NOT_FOUND',
            message: `Cannot wrap behavior "${name}": no builtin script exists to wrap.`,
          },
        ],
      };
    }

    const composed = composeWrappedBehavior(builtin.code, wrapperCode);
    if (!composed.ok) {
      return { ok: false, diagnostics: composed.diagnostics };
    }

    // 体积上限继承 `#validator` 自身配置（默认 0 不限；显式传入正整数时统一受限）。
    const validation = await this.#validator.validateScript(
      composed.code,
      this.#validateTimeoutMs,
    );
    if (!validation.ok) {
      return { ok: false, diagnostics: validation.diagnostics };
    }
    if (validation.meta.name !== name) {
      return {
        ok: false,
        diagnostics: [
          {
            code: 'META_NAME_MISMATCH',
            message: `Wrapped script meta.name ("${validation.meta.name}") does not match target behavior name ("${name}").`,
          },
        ],
      };
    }

    const activate = options?.activate !== false;
    const createdBy = options?.createdBy;
    const cleanNote = sanitizeSingleLineNote(note);
    const builtinHash = computeCodeSha256(builtin.code);
    return await this.#withEntityLock(entityId, async () => {
      const manifest = await this.#readManifest(entityId);
      const existing = manifest.behaviors[name];
      const now = new Date().toISOString();

      if (!activate) {
        const stored = await this.#storeUnactivatedCandidate({
          entityId,
          name,
          manifest,
          existing,
          overlayKind: 'wrap',
          composedCode: composed.code,
          wrapperCode,
          builtinHash,
          validationMeta: validation.meta,
          now,
          ...(cleanNote !== undefined ? { note: cleanNote } : {}),
          ...(createdBy !== undefined ? { createdBy } : {}),
        });
        return {
          ok: true,
          name,
          source: 'custom',
          overlayKind: 'wrap',
          version: stored.nextVersion,
          activated: false,
          activeSource: stored.activeSource,
          activeVersion: stored.activeVersion,
          builtinHash,
          ...(cleanNote !== undefined ? { note: cleanNote } : {}),
          meta: validation.meta,
        };
      }

      const history: HistorySnapshotMeta[] = existing !== undefined ? [...existing.history] : [];

      await this.#archiveActiveSnapshot(entityId, name, existing, history, now);

      const nextVersion = (existing?.latestVersion ?? 0) + 1;
      await atomicWriteFile(this.#wrapperPath(entityId, name), wrapperCode);
      await atomicWriteFile(this.#scriptPath(entityId, name), composed.code);
      await rm(this.#patchPath(entityId, name), { force: true });

      const nextEntry: StoredBehaviorEntry = {
        activeSource: 'custom',
        overlayKind: 'wrap',
        version: nextVersion,
        latestVersion: nextVersion,
        meta: validation.meta,
        builtinHash,
        consecutiveFailures: 0,
        consecutiveLogicalFailures: 0,
        updatedAt: now,
        history,
        ...(cleanNote !== undefined ? { note: cleanNote } : {}),
        ...(createdBy !== undefined ? { createdBy } : {}),
      };

      manifest.behaviors[name] = nextEntry;
      await this.#writeManifest(entityId, manifest);

      return {
        ok: true,
        name,
        source: 'custom',
        overlayKind: 'wrap',
        version: nextVersion,
        activated: true,
        activeSource: 'custom',
        activeVersion: nextVersion,
        builtinHash,
        ...(cleanNote !== undefined ? { note: cleanNote } : {}),
        meta: validation.meta,
      };
    });
  }

  /**
   * 增量精确补丁：在指定内置行为源码上按 `{ search, replace }` 顺序局部改写并验证落盘，携带 `builtinHash` 以检测漂移并支持 rebase。
   */
  async patch(
    entityId: string,
    name: string,
    edits: readonly BehaviorPatchEdit[],
    note?: string,
    options?: BehaviorSaveOptions,
  ): Promise<BehaviorReplaceResult> {
    assertValidIdentifier(entityId, 'entityId');
    assertValidIdentifier(name, 'name');

    const builtin = this.#builtins.get(name);
    if (builtin === undefined) {
      return {
        ok: false,
        diagnostics: [
          {
            code: 'BUILTIN_NOT_FOUND',
            message: `Cannot patch behavior "${name}": no builtin script exists to patch.`,
          },
        ],
      };
    }

    const patched = applyBehaviorPatchEdits(builtin.code, edits);
    if (!patched.ok) {
      return { ok: false, diagnostics: patched.diagnostics };
    }

    // 同 wrap：补丁产物继承 `#validator` 自身配置，与 replace/dryRun 保持单一体积上限口径。
    const validation = await this.#validator.validateScript(
      patched.code,
      this.#validateTimeoutMs,
    );
    if (!validation.ok) {
      return { ok: false, diagnostics: validation.diagnostics };
    }
    if (validation.meta.name !== name) {
      return {
        ok: false,
        diagnostics: [
          {
            code: 'META_NAME_MISMATCH',
            message: `Patched script meta.name ("${validation.meta.name}") does not match target behavior name ("${name}").`,
          },
        ],
      };
    }

    const activate = options?.activate !== false;
    const createdBy = options?.createdBy;
    const cleanNote = sanitizeSingleLineNote(note);
    const builtinHash = computeCodeSha256(builtin.code);
    const savedEdits = edits.map((e) => ({ search: e.search, replace: e.replace }));
    const patchPayload = `${JSON.stringify({ builtinHash, edits: savedEdits }, null, 2)}\n`;

    return await this.#withEntityLock(entityId, async () => {
      const manifest = await this.#readManifest(entityId);
      const existing = manifest.behaviors[name];
      const now = new Date().toISOString();

      if (!activate) {
        const stored = await this.#storeUnactivatedCandidate({
          entityId,
          name,
          manifest,
          existing,
          overlayKind: 'patch',
          composedCode: patched.code,
          patchPayload,
          builtinHash,
          validationMeta: validation.meta,
          now,
          ...(cleanNote !== undefined ? { note: cleanNote } : {}),
          ...(createdBy !== undefined ? { createdBy } : {}),
        });
        return {
          ok: true,
          name,
          source: 'custom',
          overlayKind: 'patch',
          version: stored.nextVersion,
          activated: false,
          activeSource: stored.activeSource,
          activeVersion: stored.activeVersion,
          builtinHash,
          ...(cleanNote !== undefined ? { note: cleanNote } : {}),
          meta: validation.meta,
        };
      }

      const history: HistorySnapshotMeta[] = existing !== undefined ? [...existing.history] : [];

      await this.#archiveActiveSnapshot(entityId, name, existing, history, now);

      const nextVersion = (existing?.latestVersion ?? 0) + 1;
      await atomicWriteFile(this.#patchPath(entityId, name), patchPayload);
      await atomicWriteFile(this.#scriptPath(entityId, name), patched.code);
      await rm(this.#wrapperPath(entityId, name), { force: true });

      const nextEntry: StoredBehaviorEntry = {
        activeSource: 'custom',
        overlayKind: 'patch',
        version: nextVersion,
        latestVersion: nextVersion,
        meta: validation.meta,
        builtinHash,
        patchEdits: savedEdits,
        consecutiveFailures: 0,
        consecutiveLogicalFailures: 0,
        updatedAt: now,
        history,
        ...(cleanNote !== undefined ? { note: cleanNote } : {}),
        ...(createdBy !== undefined ? { createdBy } : {}),
      };

      manifest.behaviors[name] = nextEntry;
      await this.#writeManifest(entityId, manifest);

      return {
        ok: true,
        name,
        source: 'custom',
        overlayKind: 'patch',
        version: nextVersion,
        activated: true,
        activeSource: 'custom',
        activeVersion: nextVersion,
        builtinHash,
        ...(cleanNote !== undefined ? { note: cleanNote } : {}),
        meta: validation.meta,
      };
    });
  }

  /**
   * 离盘 dry-run 候选脚本冒烟测试（零磁盘写入，注入 mock 原语并采集调用 trace 与日志）。
   */
  async testCandidate(
    entityId: string,
    name: string,
    options: BehaviorTestOptions,
  ): Promise<BehaviorTestResult> {
    assertValidIdentifier(entityId, 'entityId');
    assertValidIdentifier(name, 'name');

    const builtin = this.#builtins.get(name);
    let candidateCode: string;

    if (options.mode === 'wrap') {
      if (builtin === undefined) {
        return {
          ok: false,
          name,
          mode: 'wrap',
          diagnostics: [
            {
              code: 'BUILTIN_NOT_FOUND',
              message: `Cannot test wrapper for "${name}": no builtin script exists.`,
            },
          ],
        };
      }
      if (typeof options.code !== 'string' || options.code.trim().length === 0) {
        return {
          ok: false,
          name,
          mode: 'wrap',
          diagnostics: [{ code: 'EMPTY_WRAPPER', message: 'Wrapper code must be a non-empty string.' }],
        };
      }
      const composed = composeWrappedBehavior(builtin.code, options.code);
      if (!composed.ok) {
        return { ok: false, name, mode: 'wrap', diagnostics: composed.diagnostics };
      }
      candidateCode = composed.code;
    } else if (options.mode === 'patch') {
      if (builtin === undefined) {
        return {
          ok: false,
          name,
          mode: 'patch',
          diagnostics: [
            {
              code: 'BUILTIN_NOT_FOUND',
              message: `Cannot test patch for "${name}": no builtin script exists.`,
            },
          ],
        };
      }
      const patched = applyBehaviorPatchEdits(builtin.code, options.edits ?? []);
      if (!patched.ok) {
        return { ok: false, name, mode: 'patch', diagnostics: patched.diagnostics };
      }
      candidateCode = patched.code;
    } else {
      if (options.requireBuiltin === true && builtin === undefined) {
        return {
          ok: false,
          name,
          mode: 'full',
          diagnostics: [
            {
              code: 'BUILTIN_NOT_FOUND',
              message: `Cannot test full candidate for "${name}": reflection can only test existing builtin behaviors and cannot create new custom behaviors.`,
            },
          ],
        };
      }
      if (typeof options.code !== 'string' || options.code.trim().length === 0) {
        return {
          ok: false,
          name,
          mode: 'full',
          diagnostics: [{ code: 'EMPTY_SCRIPT', message: 'Full candidate script code must be a non-empty string.' }],
        };
      }
      candidateCode = options.code;
    }

    const composedBytes = Buffer.byteLength(candidateCode, 'utf8');
    // 体积上限完全继承 `#validator` 自身配置：此处**刻意省略** maxScriptBytes，
    // 避免用 0（不限）反向覆盖宿主注入的正数上限。
    const validation = await this.#validator.validateScript(candidateCode, this.#validateTimeoutMs);
    if (!validation.ok) {
      return { ok: false, name, mode: options.mode, diagnostics: validation.diagnostics };
    }
    if (validation.meta.name !== name) {
      return {
        ok: false,
        name,
        mode: options.mode,
        diagnostics: [
          {
            code: 'META_NAME_MISMATCH',
            message: `Candidate meta.name ("${validation.meta.name}") does not match target behavior name ("${name}").`,
          },
        ],
      };
    }

    const trace: BehaviorTestTraceEntry[] = [];
    let traceTruncated = false;
    const logs: string[] = [];
    const mocks = options.mocks ?? {};

    const createMethodHandler = (kind: 'sense' | 'action', method: string): SandboxBridgeMethod => {
      return (args) => {
        const namespacedKey = `${kind === 'sense' ? 'sense' : 'actions'}.${method}`;
        const hasExact = Object.prototype.hasOwnProperty.call(mocks, method);
        const hasNamespaced = Object.prototype.hasOwnProperty.call(mocks, namespacedKey);
        const rawOverride = hasNamespaced ? mocks[namespacedKey] : hasExact ? mocks[method] : undefined;

        try {
          if (typeof rawOverride === 'string' && rawOverride.startsWith('__THROW__:')) {
            throw new Error(rawOverride.slice('__THROW__:'.length) || `Mocked error in ${method}`);
          }
          if (
            rawOverride !== null &&
            typeof rawOverride === 'object' &&
            !Array.isArray(rawOverride) &&
            typeof (rawOverride as { __throw?: unknown }).__throw === 'string'
          ) {
            throw new Error((rawOverride as { __throw: string }).__throw);
          }

          const out: Json =
            rawOverride !== undefined ? toJsonValue(rawOverride) : defaultMockResponse(kind, method);
          if (trace.length < MAX_DRY_RUN_TRACE_ENTRIES) {
            trace.push({
              method,
              kind,
              args: args === undefined ? [] : [args],
              ok: true,
              result: out,
            });
          } else {
            traceTruncated = true;
          }
          return out;
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if (trace.length < MAX_DRY_RUN_TRACE_ENTRIES) {
            trace.push({
              method,
              kind,
              args: args === undefined ? [] : [args],
              ok: false,
              error: errMsg,
            });
          } else {
            traceTruncated = true;
          }
          throw err;
        }
      };
    };

    const senseBridgeObj: Record<SenseMethodName, SandboxBridgeMethod> = {} as Record<
      SenseMethodName,
      SandboxBridgeMethod
    >;
    for (const m of SENSE_METHODS) {
      senseBridgeObj[m] = createMethodHandler('sense', m);
    }
    const actionsBridgeObj: Record<ActionMethodName, SandboxBridgeMethod> = {} as Record<
      ActionMethodName,
      SandboxBridgeMethod
    >;
    for (const m of ACTION_METHODS) {
      actionsBridgeObj[m] = createMethodHandler('action', m);
    }

    const bridge: SandboxPrimitiveBridge = {
      sense: senseBridgeObj as SandboxSenseBridge,
      actions: actionsBridgeObj as SandboxActionsBridge,
      checkAllowed: () => ({ ok: true }),
      onLog: (msg) => {
        if (logs.length < 100) logs.push(msg);
      },
    };

    const timeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.min(MAX_DRY_RUN_TIMEOUT_MS, Math.floor(options.timeoutMs))
        : 2_000;
    const callTimeoutMs =
      typeof options.callTimeoutMs === 'number' &&
      Number.isFinite(options.callTimeoutMs) &&
      options.callTimeoutMs > 0
        ? Math.min(MAX_DRY_RUN_CALL_TIMEOUT_MS, Math.floor(options.callTimeoutMs))
        : 1_000;

    const jsonParams: Record<string, Json> = {};
    if (options.params !== undefined) {
      for (const [k, v] of Object.entries(options.params)) {
        if (v !== undefined) jsonParams[k] = toJsonValue(v);
      }
    }

    const handle = this.#testRunner.start(candidateCode, jsonParams, bridge, {
      timeoutMs,
      callTimeoutMs,
    });
    const runResult = await handle.done;

    return {
      ok: true,
      name,
      mode: options.mode,
      status: runResult.status,
      ...(runResult.output !== undefined ? { result: runResult.output } : {}),
      ...(runResult.error !== undefined ? { error: runResult.error } : {}),
      durationMs: runResult.durationMs,
      logs: runResult.logs.length > 0 ? runResult.logs.map((entry) => entry.message) : logs,
      trace,
      traceTruncated,
      composedBytes,
    };
  }

  /**
   * 由主脑显式切换指定行为的线上生效版本：`builtin`（原版）、`latest`（仓库最新候选版）或指定自定义版本号 `version >= 1`。
   */
  async selectVersion(
    entityId: string,
    name: string,
    target: BehaviorSelectTarget,
  ): Promise<BehaviorSelectResult> {
    assertValidIdentifier(entityId, 'entityId');
    assertValidIdentifier(name, 'name');

    return await this.#withEntityLock(entityId, async () => {
      const manifest = await this.#readManifest(entityId);
      const existing = manifest.behaviors[name];
      const builtin = this.#builtins.get(name);
      const now = new Date().toISOString();

      if (target === 'builtin') {
        if (builtin === undefined) {
          return { ok: false, reason: `No builtin behavior exists for "${name}".` };
        }
        await this.#archiveActiveSnapshot(entityId, name, existing, existing?.history ?? [], now);
        await rm(this.#scriptPath(entityId, name), { force: true });
        await rm(this.#wrapperPath(entityId, name), { force: true });
        await rm(this.#patchPath(entityId, name), { force: true });

        if (existing !== undefined) {
          existing.activeSource = 'builtin';
          delete existing.overlayKind;
          delete existing.builtinHash;
          delete existing.patchEdits;
          existing.version = 0;
          existing.consecutiveFailures = 0;
          existing.consecutiveLogicalFailures = 0;
          existing.meta = builtin.meta;
          existing.updatedAt = now;
          delete existing.note;
          delete existing.createdBy;
          await this.#writeManifest(entityId, manifest);
        }

        return { ok: true, name, activeSource: 'builtin', version: 0 };
      }

      const versions = this.#collectStoredVersions(existing);
      const targetVersion =
        target === 'latest'
          ? versions.length > 0
            ? versions[versions.length - 1]!.version
            : -1
          : Number.isInteger(target) && target > 0
            ? target
            : -1;

      if (existing === undefined || targetVersion <= 0) {
        return { ok: false, reason: `No stored version found for behavior "${name}".` };
      }

      if (existing.activeSource === 'custom' && existing.version === targetVersion) {
        if (existing.consecutiveFailures !== 0 || (existing.consecutiveLogicalFailures ?? 0) !== 0) {
          existing.consecutiveFailures = 0;
          existing.consecutiveLogicalFailures = 0;
          existing.updatedAt = now;
          await this.#writeManifest(entityId, manifest);
        }
        return {
          ok: true,
          name,
          activeSource: 'custom',
          overlayKind: existing.overlayKind ?? 'full',
          version: existing.version,
          ...(existing.note !== undefined ? { note: existing.note } : {}),
        };
      }

      const snap = existing.history.find((h) => h.version === targetVersion);
      if (snap === undefined) {
        return {
          ok: false,
          reason: `Stored version v${targetVersion} not found for behavior "${name}".`,
        };
      }

      const resolved = await this.#resolveHistorySnapshot(entityId, snap, builtin);
      if (resolved === null) {
        return {
          ok: false,
          reason: `History snapshot "${snap.file}" is missing on disk.`,
        };
      }
      const activationCheck = await this.#validator.validateScript(
        resolved.code,
        this.#validateTimeoutMs,
      );
      if (!activationCheck.ok || activationCheck.meta.name !== name) {
        return {
          ok: false,
          reason: activationCheck.ok
            ? `Version v${snap.version} meta.name ("${activationCheck.meta.name}") mismatches "${name}".`
            : `Version v${snap.version} failed validation before activation: ${activationCheck.diagnostics.map((d) => d.message).join('; ')}`,
        };
      }

      // 先将原生效自定义版本归档到 history，再从 history 移除被激活的快照
      await this.#archiveActiveSnapshot(entityId, name, existing, existing.history, now);
      const pickedIdx = existing.history.findIndex((h) => h.version === targetVersion);
      if (pickedIdx >= 0) {
        existing.history.splice(pickedIdx, 1);
      }

      await atomicWriteFile(this.#scriptPath(entityId, name), resolved.code);
      if (resolved.overlayKind === 'wrap' && resolved.wrapperCode !== undefined) {
        await atomicWriteFile(this.#wrapperPath(entityId, name), resolved.wrapperCode);
        await rm(this.#patchPath(entityId, name), { force: true });
        delete existing.patchEdits;
      } else if (resolved.overlayKind === 'patch' && resolved.patchEdits !== undefined) {
        await atomicWriteFile(
          this.#patchPath(entityId, name),
          `${JSON.stringify({ builtinHash: resolved.builtinHash, edits: resolved.patchEdits }, null, 2)}\n`,
        );
        await rm(this.#wrapperPath(entityId, name), { force: true });
        existing.patchEdits = resolved.patchEdits;
      } else {
        await rm(this.#wrapperPath(entityId, name), { force: true });
        await rm(this.#patchPath(entityId, name), { force: true });
        delete existing.patchEdits;
      }

      existing.activeSource = 'custom';
      existing.overlayKind = resolved.overlayKind;
      if (resolved.builtinHash !== undefined) {
        existing.builtinHash = resolved.builtinHash;
      } else {
        delete existing.builtinHash;
      }
      existing.version = snap.version;
      existing.meta = snap.meta;
      existing.consecutiveFailures = 0;
      existing.consecutiveLogicalFailures = 0;
      existing.updatedAt = now;
      if (snap.note !== undefined) {
        existing.note = snap.note;
      } else {
        delete existing.note;
      }
      if (snap.createdBy !== undefined) {
        existing.createdBy = snap.createdBy;
      } else {
        delete existing.createdBy;
      }
      await this.#writeManifest(entityId, manifest);

      return {
        ok: true,
        name,
        activeSource: 'custom',
        overlayKind: existing.overlayKind,
        version: existing.version,
        ...(existing.note !== undefined ? { note: existing.note } : {}),
      };
    });
  }

  /**
   * 回滚指定行为至插件内置默认实现（`builtin`）或上一历史版本（`previous`）。
   */
  async reset(
    entityId: string,
    name: string,
    target: BehaviorResetTarget = 'builtin',
  ): Promise<BehaviorResetResult> {
    assertValidIdentifier(entityId, 'entityId');
    assertValidIdentifier(name, 'name');

    return await this.#withEntityLock(entityId, async () => {
      const manifest = await this.#readManifest(entityId);
      const existing = manifest.behaviors[name];
      const builtin = this.#builtins.get(name);
      const now = new Date().toISOString();

      if (target === 'builtin') {
        if (builtin === undefined) {
          return {
            ok: false,
            reason: `No builtin behavior exists for "${name}".`,
          };
        }

        await this.#archiveActiveSnapshot(entityId, name, existing, existing?.history ?? [], now);

        await rm(this.#scriptPath(entityId, name), { force: true });
        await rm(this.#wrapperPath(entityId, name), { force: true });
        await rm(this.#patchPath(entityId, name), { force: true });

        if (existing !== undefined) {
          existing.activeSource = 'builtin';
          delete existing.overlayKind;
          delete existing.builtinHash;
          delete existing.patchEdits;
          existing.version = 0;
          existing.consecutiveFailures = 0;
          existing.consecutiveLogicalFailures = 0;
          existing.meta = builtin.meta;
          existing.updatedAt = now;
          delete existing.note;
          delete existing.createdBy;
          await this.#writeManifest(entityId, manifest);
        }

        return {
          ok: true,
          name,
          restoredSource: 'builtin',
          version: 0,
        };
      }

      // target === 'previous'
      if (existing === undefined) {
        return {
          ok: false,
          reason: `Behavior "${name}" has no custom history to roll back.`,
        };
      }

      let prevIdx = -1;
      for (let i = existing.history.length - 1; i >= 0; i -= 1) {
        const candidate = existing.history[i]!;
        if (candidate.everActivated === false) continue;
        if (existing.activeSource === 'custom' && candidate.version >= existing.version) continue;
        prevIdx = i;
        break;
      }
      const prevSnapshot = prevIdx >= 0 ? existing.history[prevIdx] : undefined;
      if (prevSnapshot !== undefined) {
        const resolved = await this.#resolveHistorySnapshot(entityId, prevSnapshot, builtin);
        if (resolved === null) {
          return {
            ok: false,
            reason: `History snapshot "${prevSnapshot.file}" is missing on disk.`,
          };
        }
        const rollbackCheck = await this.#validator.validateScript(
          resolved.code,
          this.#validateTimeoutMs,
        );
        if (!rollbackCheck.ok || rollbackCheck.meta.name !== name) {
          return {
            ok: false,
            reason: rollbackCheck.ok
              ? `Previous version v${prevSnapshot.version} meta.name ("${rollbackCheck.meta.name}") mismatches "${name}".`
              : `Previous version v${prevSnapshot.version} failed validation: ${rollbackCheck.diagnostics.map((d) => d.message).join('; ')}`,
          };
        }

        existing.history.splice(prevIdx, 1);
        await this.#archiveActiveSnapshot(entityId, name, existing, existing.history, now);

        await atomicWriteFile(this.#scriptPath(entityId, name), resolved.code);
        if (resolved.overlayKind === 'wrap' && resolved.wrapperCode !== undefined) {
          await atomicWriteFile(this.#wrapperPath(entityId, name), resolved.wrapperCode);
          await rm(this.#patchPath(entityId, name), { force: true });
          delete existing.patchEdits;
        } else if (resolved.overlayKind === 'patch' && resolved.patchEdits !== undefined) {
          await atomicWriteFile(
            this.#patchPath(entityId, name),
            `${JSON.stringify({ builtinHash: resolved.builtinHash, edits: resolved.patchEdits }, null, 2)}\n`,
          );
          await rm(this.#wrapperPath(entityId, name), { force: true });
          existing.patchEdits = resolved.patchEdits;
        } else {
          await rm(this.#wrapperPath(entityId, name), { force: true });
          await rm(this.#patchPath(entityId, name), { force: true });
          delete existing.patchEdits;
        }

        existing.activeSource = 'custom';
        existing.overlayKind = resolved.overlayKind;
        if (resolved.builtinHash !== undefined) {
          existing.builtinHash = resolved.builtinHash;
        } else {
          delete existing.builtinHash;
        }
        existing.version = prevSnapshot.version;
        existing.meta = prevSnapshot.meta;
        existing.consecutiveFailures = 0;
        existing.consecutiveLogicalFailures = 0;
        existing.updatedAt = now;
        if (prevSnapshot.note !== undefined) {
          existing.note = prevSnapshot.note;
        } else {
          delete existing.note;
        }
        if (prevSnapshot.createdBy !== undefined) {
          existing.createdBy = prevSnapshot.createdBy;
        } else {
          delete existing.createdBy;
        }
        await this.#writeManifest(entityId, manifest);

        return {
          ok: true,
          name,
          restoredSource: 'custom',
          version: prevSnapshot.version,
        };
      }

      // 若无更早自定义快照，但当前覆盖了内置行为，则回退至内置版本
      if (existing.activeSource === 'custom' && builtin !== undefined) {
        await rm(this.#scriptPath(entityId, name), { force: true });
        await rm(this.#wrapperPath(entityId, name), { force: true });
        await rm(this.#patchPath(entityId, name), { force: true });
        existing.activeSource = 'builtin';
        delete existing.overlayKind;
        delete existing.builtinHash;
        delete existing.patchEdits;
        existing.version = 0;
        existing.meta = builtin.meta;
        existing.consecutiveFailures = 0;
        existing.consecutiveLogicalFailures = 0;
        existing.updatedAt = now;
        delete existing.note;
        delete existing.createdBy;
        await this.#writeManifest(entityId, manifest);

        return {
          ok: true,
          name,
          restoredSource: 'builtin',
          version: 0,
        };
      }

      return {
        ok: false,
        reason: `No previous version available for behavior "${name}".`,
      };
    });
  }

  /**
   * 记录一次运行时崩溃或超时；自定义脚本连续失败达到阈值（默认 2 次）自动回滚至内置版本。
   * 传入 `expectedVersion` 时若当前生效版本已变化，则忽略过期结算防止误污染新版本。
   */
  async recordFailure(
    entityId: string,
    name: string,
    error: string,
    expectedVersion?: number,
  ): Promise<BehaviorFailureRecordResult> {
    assertValidIdentifier(entityId, 'entityId');
    assertValidIdentifier(name, 'name');

    return await this.#withEntityLock(entityId, async () => {
      const manifest = await this.#readManifest(entityId);
      const existing = manifest.behaviors[name];
      const builtin = this.#builtins.get(name);
      const now = new Date().toISOString();

      if (existing === undefined || existing.activeSource !== 'custom') {
        return {
          name,
          source: 'builtin',
          consecutiveFailures: 0,
          rolledBack: false,
        };
      }

      if (expectedVersion !== undefined && existing.version !== expectedVersion) {
        return {
          name,
          source: existing.activeSource,
          consecutiveFailures: existing.consecutiveFailures,
          rolledBack: false,
        };
      }

      const failCount = existing.consecutiveFailures + 1;
      existing.consecutiveFailures = failCount;
      existing.lastError = error;
      existing.lastFailureAt = now;
      existing.updatedAt = now;

      if (failCount >= this.#maxConsecutiveFailures) {
        if (builtin !== undefined) {
          // 归档故障版本，切回内置版本
          await this.#archiveActiveSnapshot(entityId, name, existing, existing.history, now);

          await rm(this.#scriptPath(entityId, name), { force: true });
          await rm(this.#wrapperPath(entityId, name), { force: true });
          await rm(this.#patchPath(entityId, name), { force: true });

          const reason =
            `Auto-rolled back custom behavior "${name}" (v${existing.version}) to builtin after ` +
            `${failCount} consecutive failures. Last error: ${error}`;

          existing.activeSource = 'builtin';
          delete existing.overlayKind;
          delete existing.builtinHash;
          delete existing.patchEdits;
          existing.version = 0;
          existing.meta = builtin.meta;
          existing.consecutiveFailures = 0;
          existing.consecutiveLogicalFailures = 0;
          existing.lastRollbackReason = reason;
          delete existing.note;
          delete existing.createdBy;

          await this.#writeManifest(entityId, manifest);

          return {
            name,
            source: 'builtin',
            consecutiveFailures: failCount,
            rolledBack: true,
            reason,
            restoredSource: 'builtin',
            restoredVersion: 0,
          };
        }

        await this.#writeManifest(entityId, manifest);
        return {
          name,
          source: 'custom',
          consecutiveFailures: failCount,
          rolledBack: false,
          reason: `Custom behavior "${name}" failed ${failCount} consecutive times, but no builtin fallback exists.`,
        };
      }

      await this.#writeManifest(entityId, manifest);
      return {
        name,
        source: 'custom',
        consecutiveFailures: failCount,
        rolledBack: false,
      };
    });
  }

  /**
   * 记录一次“逻辑任务失败”（脚本未崩溃/超时但返回未达成），连续达到阈值（默认 4 次）自动回滚至内置版本。
   */
  async recordLogicalFailure(
    entityId: string,
    name: string,
    error: string,
    expectedVersion?: number,
  ): Promise<BehaviorFailureRecordResult> {
    assertValidIdentifier(entityId, 'entityId');
    assertValidIdentifier(name, 'name');

    return await this.#withEntityLock(entityId, async () => {
      const manifest = await this.#readManifest(entityId);
      const existing = manifest.behaviors[name];
      const builtin = this.#builtins.get(name);
      const now = new Date().toISOString();

      if (existing === undefined || existing.activeSource !== 'custom') {
        return {
          name,
          source: 'builtin',
          consecutiveFailures: 0,
          rolledBack: false,
        };
      }

      if (expectedVersion !== undefined && existing.version !== expectedVersion) {
        return {
          name,
          source: existing.activeSource,
          consecutiveFailures: existing.consecutiveLogicalFailures ?? 0,
          rolledBack: false,
        };
      }

      const failCount = (existing.consecutiveLogicalFailures ?? 0) + 1;
      existing.consecutiveLogicalFailures = failCount;
      existing.lastLogicalError = error;
      existing.lastLogicalFailureAt = now;
      existing.updatedAt = now;

      if (failCount >= this.#maxConsecutiveLogicalFailures) {
        if (builtin !== undefined) {
          await this.#archiveActiveSnapshot(entityId, name, existing, existing.history, now);

          await rm(this.#scriptPath(entityId, name), { force: true });
          await rm(this.#wrapperPath(entityId, name), { force: true });
          await rm(this.#patchPath(entityId, name), { force: true });

          const reason =
            `Auto-rolled back custom behavior "${name}" (v${existing.version}) to builtin after ` +
            `${failCount} consecutive logical failures. Last error: ${error}`;

          existing.activeSource = 'builtin';
          delete existing.overlayKind;
          delete existing.builtinHash;
          delete existing.patchEdits;
          existing.version = 0;
          existing.meta = builtin.meta;
          existing.consecutiveFailures = 0;
          existing.consecutiveLogicalFailures = 0;
          existing.lastRollbackReason = reason;
          delete existing.note;
          delete existing.createdBy;

          await this.#writeManifest(entityId, manifest);

          return {
            name,
            source: 'builtin',
            consecutiveFailures: failCount,
            rolledBack: true,
            reason,
            restoredSource: 'builtin',
            restoredVersion: 0,
          };
        }

        await this.#writeManifest(entityId, manifest);
        return {
          name,
          source: 'custom',
          consecutiveFailures: failCount,
          rolledBack: false,
          reason: `Custom behavior "${name}" had ${failCount} consecutive logical failures, but no builtin fallback exists.`,
        };
      }

      await this.#writeManifest(entityId, manifest);
      return {
        name,
        source: 'custom',
        consecutiveFailures: failCount,
        rolledBack: false,
      };
    });
  }

  /**
   * 记录一次成功运行，清零该行为的连续崩溃与连续逻辑失败计数。
   * 传入 `expectedVersion` 时若当前生效版本已变化，则忽略过期结算防止误清零新版本失败计数。
   */
  async recordSuccess(
    entityId: string,
    name: string,
    expectedVersion?: number,
  ): Promise<BehaviorSuccessRecordResult> {
    assertValidIdentifier(entityId, 'entityId');
    assertValidIdentifier(name, 'name');

    return await this.#withEntityLock(entityId, async () => {
      const manifest = await this.#readManifest(entityId);
      const existing = manifest.behaviors[name];

      if (existing === undefined || existing.activeSource !== 'custom') {
        return {
          name,
          source: 'builtin',
          consecutiveFailures: 0,
        };
      }

      if (expectedVersion !== undefined && existing.version !== expectedVersion) {
        return {
          name,
          source: existing.activeSource,
          consecutiveFailures: existing.consecutiveFailures,
        };
      }

      if (existing.consecutiveFailures !== 0 || (existing.consecutiveLogicalFailures ?? 0) !== 0) {
        existing.consecutiveFailures = 0;
        existing.consecutiveLogicalFailures = 0;
        existing.updatedAt = new Date().toISOString();
        await this.#writeManifest(entityId, manifest);
      }

      return {
        name,
        source: 'custom',
        consecutiveFailures: 0,
      };
    });
  }

  #entityRoot(entityId: string): string {
    const entitiesDir = join(this.#dataDir, 'entities');
    return assertContainedPath(entitiesDir, join(entitiesDir, entityId, 'mc-behaviors'));
  }

  #scriptPath(entityId: string, name: string): string {
    const root = this.#entityRoot(entityId);
    return assertContainedPath(root, join(root, `${name}.js`));
  }

  #wrapperPath(entityId: string, name: string): string {
    const root = this.#entityRoot(entityId);
    return assertContainedPath(root, join(root, `${name}.wrap.js`));
  }

  #patchPath(entityId: string, name: string): string {
    const root = this.#entityRoot(entityId);
    return assertContainedPath(root, join(root, `${name}.patch.json`));
  }

  async #archiveActiveSnapshot(
    entityId: string,
    name: string,
    existing: StoredBehaviorEntry | undefined,
    history: HistorySnapshotMeta[],
    now: string,
  ): Promise<void> {
    if (existing === undefined || existing.activeSource !== 'custom' || existing.version <= 0) {
      return;
    }
    const currentCode = await readFileOrNull(this.#scriptPath(entityId, name));
    if (currentCode === null) return;

    const histFile = `${name}.v${existing.version}.js`;
    await atomicWriteFile(this.#historyFilePath(entityId, histFile), currentCode);

    let wrapperFile: string | undefined;
    let patchFile: string | undefined;
    if (existing.overlayKind === 'wrap') {
      const wrapCode = await readFileOrNull(this.#wrapperPath(entityId, name));
      if (wrapCode !== null) {
        wrapperFile = `${name}.v${existing.version}.wrap.js`;
        await atomicWriteFile(this.#historyFilePath(entityId, wrapperFile), wrapCode);
      }
    } else if (existing.overlayKind === 'patch') {
      const patchRaw = await readFileOrNull(this.#patchPath(entityId, name));
      if (patchRaw !== null) {
        patchFile = `${name}.v${existing.version}.patch.json`;
        await atomicWriteFile(this.#historyFilePath(entityId, patchFile), patchRaw);
      }
    }

    if (!history.some((h) => h.version === existing.version || h.file === histFile)) {
      history.push({
        version: existing.version,
        file: histFile,
        ...(existing.overlayKind !== undefined ? { overlayKind: existing.overlayKind } : {}),
        ...(wrapperFile !== undefined ? { wrapperFile } : {}),
        ...(patchFile !== undefined ? { patchFile } : {}),
        ...(existing.builtinHash !== undefined ? { builtinHash: existing.builtinHash } : {}),
        savedAt: now,
        meta: existing.meta,
        ...(existing.note !== undefined ? { note: existing.note } : {}),
        ...(existing.createdBy !== undefined ? { createdBy: existing.createdBy } : {}),
        everActivated: true,
      });
    }
  }

  async #storeUnactivatedCandidate(input: {
    readonly entityId: string;
    readonly name: string;
    readonly manifest: EntityBehaviorManifest;
    readonly existing: StoredBehaviorEntry | undefined;
    readonly overlayKind: BehaviorOverlayKind;
    readonly composedCode: string;
    readonly wrapperCode?: string;
    readonly patchPayload?: string;
    readonly builtinHash?: string;
    readonly validationMeta: BehaviorMeta;
    readonly note?: string;
    readonly createdBy?: 'reflection' | 'main';
    readonly now: string;
  }): Promise<{
    readonly nextVersion: number;
    readonly activeSource: BehaviorSource;
    readonly activeVersion: number;
  }> {
    const { entityId, name, manifest, existing, overlayKind, composedCode, now } = input;
    const nextVersion = (existing?.latestVersion ?? 0) + 1;
    const histFile = `${name}.v${nextVersion}.js`;
    await atomicWriteFile(this.#historyFilePath(entityId, histFile), composedCode);

    let wrapperFile: string | undefined;
    let patchFile: string | undefined;
    if (overlayKind === 'wrap' && input.wrapperCode !== undefined) {
      wrapperFile = `${name}.v${nextVersion}.wrap.js`;
      await atomicWriteFile(this.#historyFilePath(entityId, wrapperFile), input.wrapperCode);
    } else if (overlayKind === 'patch' && input.patchPayload !== undefined) {
      patchFile = `${name}.v${nextVersion}.patch.json`;
      await atomicWriteFile(this.#historyFilePath(entityId, patchFile), input.patchPayload);
    }

    const history: HistorySnapshotMeta[] = existing !== undefined ? [...existing.history] : [];
    if (!history.some((h) => h.version === nextVersion || h.file === histFile)) {
      history.push({
        version: nextVersion,
        file: histFile,
        overlayKind,
        ...(wrapperFile !== undefined ? { wrapperFile } : {}),
        ...(patchFile !== undefined ? { patchFile } : {}),
        ...(input.builtinHash !== undefined ? { builtinHash: input.builtinHash } : {}),
        savedAt: now,
        meta: input.validationMeta,
        ...(input.note !== undefined ? { note: input.note } : {}),
        ...(input.createdBy !== undefined ? { createdBy: input.createdBy } : {}),
        everActivated: false,
      });
    }

    const builtin = this.#builtins.get(name);
    if (existing !== undefined) {
      existing.latestVersion = nextVersion;
      existing.updatedAt = now;
      existing.history = history;
    } else {
      manifest.behaviors[name] = {
        activeSource: 'builtin',
        version: 0,
        latestVersion: nextVersion,
        meta: builtin?.meta ?? input.validationMeta,
        consecutiveFailures: 0,
        consecutiveLogicalFailures: 0,
        updatedAt: now,
        history,
      };
    }

    await this.#writeManifest(entityId, manifest);
    const activeEntry = manifest.behaviors[name]!;
    return {
      nextVersion,
      activeSource: activeEntry.activeSource,
      activeVersion: activeEntry.activeSource === 'custom' ? activeEntry.version : 0,
    };
  }

  #collectStoredVersions(stored: StoredBehaviorEntry | undefined): readonly BehaviorStoredVersionSummary[] {
    if (stored === undefined) return [];
    const byVersion = new Map<number, BehaviorStoredVersionSummary>();
    for (const h of stored.history) {
      const isActive = stored.activeSource === 'custom' && stored.version === h.version;
      byVersion.set(h.version, {
        version: h.version,
        overlayKind: h.overlayKind ?? 'full',
        savedAt: h.savedAt,
        ...(h.note !== undefined ? { note: h.note } : {}),
        ...(h.createdBy !== undefined ? { createdBy: h.createdBy } : {}),
        active: isActive,
      });
    }
    if (stored.activeSource === 'custom' && stored.version > 0) {
      byVersion.set(stored.version, {
        version: stored.version,
        overlayKind: stored.overlayKind ?? 'full',
        savedAt: stored.updatedAt,
        ...(stored.note !== undefined ? { note: stored.note } : {}),
        ...(stored.createdBy !== undefined ? { createdBy: stored.createdBy } : {}),
        active: true,
      });
    }
    return [...byVersion.values()].sort((a, b) => a.version - b.version);
  }

  #hasUnactivatedCandidate(
    storedVersions: readonly BehaviorStoredVersionSummary[],
    activeSource: BehaviorSource,
    activeVersion: number,
  ): boolean {
    return storedVersions.some(
      (v) => !v.active && (activeSource !== 'custom' || v.version > activeVersion),
    );
  }

  async #resolveHistorySnapshot(
    entityId: string,
    snap: HistorySnapshotMeta,
    builtin: BuiltinBehaviorEntry | undefined,
  ): Promise<{
    readonly code: string;
    readonly overlayKind: BehaviorOverlayKind;
    readonly wrapperCode?: string;
    readonly patchEdits?: readonly BehaviorPatchEdit[];
    readonly builtinHash?: string;
    readonly builtinDrifted: boolean;
  } | null> {
    const snapCode = await readFileOrNull(this.#historyFilePath(entityId, snap.file));
    if (snapCode === null) return null;

    const overlayKind: BehaviorOverlayKind = snap.overlayKind ?? 'full';
    const currentBuiltinHash = builtin !== undefined ? computeCodeSha256(builtin.code) : undefined;

    if (overlayKind === 'wrap' && snap.wrapperFile !== undefined) {
      const wrapperCode = await readFileOrNull(this.#historyFilePath(entityId, snap.wrapperFile));
      if (builtin !== undefined && wrapperCode !== null) {
        if (snap.builtinHash === currentBuiltinHash) {
          return {
            code: snapCode,
            overlayKind: 'wrap',
            wrapperCode,
            ...(currentBuiltinHash !== undefined ? { builtinHash: currentBuiltinHash } : {}),
            builtinDrifted: false,
          };
        }
        const rebased = composeWrappedBehavior(builtin.code, wrapperCode);
        if (rebased.ok) {
          const check = await this.#validator.validateScript(
            rebased.code,
            this.#validateTimeoutMs,
          );
          if (check.ok) {
            return {
              code: rebased.code,
              overlayKind: 'wrap',
              wrapperCode,
              ...(currentBuiltinHash !== undefined ? { builtinHash: currentBuiltinHash } : {}),
              builtinDrifted: false,
            };
          }
        }
        return {
          code: snapCode,
          overlayKind: 'wrap',
          wrapperCode,
          ...(snap.builtinHash !== undefined ? { builtinHash: snap.builtinHash } : {}),
          builtinDrifted: true,
        };
      }
      return {
        code: snapCode,
        overlayKind: 'wrap',
        ...(wrapperCode !== null ? { wrapperCode } : {}),
        ...(snap.builtinHash !== undefined ? { builtinHash: snap.builtinHash } : {}),
        builtinDrifted: currentBuiltinHash !== undefined && snap.builtinHash !== currentBuiltinHash,
      };
    }

    if (overlayKind === 'patch' && snap.patchFile !== undefined) {
      const patchRaw = await readFileOrNull(this.#historyFilePath(entityId, snap.patchFile));
      const edits = parsePatchFileContent(patchRaw);
      if (builtin !== undefined && edits !== undefined) {
        if (snap.builtinHash === currentBuiltinHash) {
          return {
            code: snapCode,
            overlayKind: 'patch',
            patchEdits: edits,
            ...(currentBuiltinHash !== undefined ? { builtinHash: currentBuiltinHash } : {}),
            builtinDrifted: false,
          };
        }
        const rebased = applyBehaviorPatchEdits(builtin.code, edits);
        if (rebased.ok) {
          const check = await this.#validator.validateScript(
            rebased.code,
            this.#validateTimeoutMs,
          );
          if (check.ok) {
            return {
              code: rebased.code,
              overlayKind: 'patch',
              patchEdits: edits,
              ...(currentBuiltinHash !== undefined ? { builtinHash: currentBuiltinHash } : {}),
              builtinDrifted: false,
            };
          }
        }
        return {
          code: snapCode,
          overlayKind: 'patch',
          patchEdits: edits,
          ...(snap.builtinHash !== undefined ? { builtinHash: snap.builtinHash } : {}),
          builtinDrifted: true,
        };
      }
      return {
        code: snapCode,
        overlayKind: 'patch',
        ...(edits !== undefined ? { patchEdits: edits } : {}),
        ...(snap.builtinHash !== undefined ? { builtinHash: snap.builtinHash } : {}),
        builtinDrifted: currentBuiltinHash !== undefined && snap.builtinHash !== currentBuiltinHash,
      };
    }

    return {
      code: snapCode,
      overlayKind: 'full',
      builtinDrifted: false,
    };
  }

  async #resolveCustomBehavior(
    entityId: string,
    name: string,
    stored: StoredBehaviorEntry,
    builtin: BuiltinBehaviorEntry | undefined,
  ): Promise<{
    readonly code: string;
    readonly overlayKind: BehaviorOverlayKind;
    readonly wrapperCode?: string;
    readonly patchEdits?: readonly BehaviorPatchEdit[];
    readonly builtinHash?: string;
    readonly builtinDrifted: boolean;
  } | null> {
    const diskCode = await readFileOrNull(this.#scriptPath(entityId, name));
    if (diskCode === null) return null;

    const overlayKind: BehaviorOverlayKind = stored.overlayKind ?? 'full';
    const currentBuiltinHash = builtin !== undefined ? computeCodeSha256(builtin.code) : undefined;

    if (overlayKind === 'wrap') {
      const wrapperCode = await readFileOrNull(this.#wrapperPath(entityId, name));
      if (builtin !== undefined && wrapperCode !== null) {
        if (stored.builtinHash === currentBuiltinHash) {
          return {
            code: diskCode,
            overlayKind: 'wrap',
            wrapperCode,
            ...(currentBuiltinHash !== undefined ? { builtinHash: currentBuiltinHash } : {}),
            builtinDrifted: false,
          };
        }
        const rebased = composeWrappedBehavior(builtin.code, wrapperCode);
        if (rebased.ok) {
          const check = await this.#validator.validateScript(
            rebased.code,
            this.#validateTimeoutMs,
          );
          if (check.ok) {
            return {
              code: rebased.code,
              overlayKind: 'wrap',
              wrapperCode,
              ...(currentBuiltinHash !== undefined ? { builtinHash: currentBuiltinHash } : {}),
              builtinDrifted: false,
            };
          }
        }
        return {
          code: diskCode,
          overlayKind: 'wrap',
          wrapperCode,
          ...(stored.builtinHash !== undefined ? { builtinHash: stored.builtinHash } : {}),
          builtinDrifted: true,
        };
      }
      return {
        code: diskCode,
        overlayKind: 'wrap',
        ...(wrapperCode !== null ? { wrapperCode } : {}),
        ...(stored.builtinHash !== undefined ? { builtinHash: stored.builtinHash } : {}),
        builtinDrifted: currentBuiltinHash !== undefined && stored.builtinHash !== currentBuiltinHash,
      };
    }

    if (overlayKind === 'patch') {
      const edits =
        stored.patchEdits ??
        parsePatchFileContent(await readFileOrNull(this.#patchPath(entityId, name)));
      if (builtin !== undefined && edits !== undefined) {
        if (stored.builtinHash === currentBuiltinHash) {
          return {
            code: diskCode,
            overlayKind: 'patch',
            patchEdits: edits,
            ...(currentBuiltinHash !== undefined ? { builtinHash: currentBuiltinHash } : {}),
            builtinDrifted: false,
          };
        }
        const rebased = applyBehaviorPatchEdits(builtin.code, edits);
        if (rebased.ok) {
          const check = await this.#validator.validateScript(
            rebased.code,
            this.#validateTimeoutMs,
          );
          if (check.ok) {
            return {
              code: rebased.code,
              overlayKind: 'patch',
              patchEdits: edits,
              ...(currentBuiltinHash !== undefined ? { builtinHash: currentBuiltinHash } : {}),
              builtinDrifted: false,
            };
          }
        }
        return {
          code: diskCode,
          overlayKind: 'patch',
          patchEdits: edits,
          ...(stored.builtinHash !== undefined ? { builtinHash: stored.builtinHash } : {}),
          builtinDrifted: true,
        };
      }
      return {
        code: diskCode,
        overlayKind: 'patch',
        ...(edits !== undefined ? { patchEdits: edits } : {}),
        ...(stored.builtinHash !== undefined ? { builtinHash: stored.builtinHash } : {}),
        builtinDrifted: currentBuiltinHash !== undefined && stored.builtinHash !== currentBuiltinHash,
      };
    }

    return {
      code: diskCode,
      overlayKind: 'full',
      builtinDrifted: false,
    };
  }

  #historyFilePath(entityId: string, fileName: string): string {
    const historyDir = assertContainedPath(
      this.#entityRoot(entityId),
      join(this.#entityRoot(entityId), '.history'),
    );
    return assertContainedPath(historyDir, join(historyDir, fileName));
  }

  #manifestPath(entityId: string): string {
    const root = this.#entityRoot(entityId);
    return assertContainedPath(root, join(root, 'metadata.json'));
  }

  async #readManifest(entityId: string): Promise<EntityBehaviorManifest> {
    const raw = await readFileOrNull(this.#manifestPath(entityId));
    if (raw === null) {
      return { version: METADATA_VERSION, behaviors: {} };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<EntityBehaviorManifest>;
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        parsed.behaviors !== undefined &&
        typeof parsed.behaviors === 'object' &&
        !Array.isArray(parsed.behaviors)
      ) {
        return {
          version: typeof parsed.version === 'number' ? parsed.version : METADATA_VERSION,
          behaviors: parsed.behaviors,
        };
      }
    } catch {
      // 损坏的元数据退化为空，避免阻断内置行为读取
    }
    return { version: METADATA_VERSION, behaviors: {} };
  }

  async #writeManifest(entityId: string, manifest: EntityBehaviorManifest): Promise<void> {
    await atomicWriteFile(
      this.#manifestPath(entityId),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
  }

  async #withEntityLock<T>(entityId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.#entityLocks.get(entityId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.#entityLocks.set(entityId, chained);

    await prev;
    try {
      return await task();
    } finally {
      release();
      if (this.#entityLocks.get(entityId) === chained) {
        this.#entityLocks.delete(entityId);
      }
    }
  }
}
