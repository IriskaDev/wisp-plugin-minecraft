/**
 * 把 Minecraft 行为脚本 / API 文档 / 战斗战术挂到内核通用虚拟文件系统 `/minecraft`。
 *
 * 设计要点：
 *   - 只消费 `@wisp/plugin-api` 的 `ctx.vfs` 契约，不注册任何 `mc_ls` / `mc_read` 之类的
 *     前缀工具：搜读与局部修改统一复用内核的 `fs_ls` / `fs_read` / `fs_grep` / `fs_edit`。
 *   - 路径全部是挂载内的相对路径，宿主真实磁盘位置不会经工具暴露给模型。
 *   - 写入严格按循环隔离：`main` 只允许改 `behaviors/`，`tactics/` 仅 `reflection` 可写，
 *     且必须走 `proposeEntityTactic`（含 3 场景动态冒烟与 `minTrials: 10` 登记）。
 *   - 急停 / 实体未绑定时，写入由宿主自身的 `#checkBehaviorWriteAllowed` 拦下。
 */

import {
  applyVfsEdits,
  type Json,
  type VfsAccessContext,
  type VfsEditInput,
  type VfsEditPatch,
  type VfsEditResult,
  type VfsEntry,
  type VfsFileContent,
  type VfsListOptions,
  type VfsMountSpec,
  type VfsSearchableFile,
  type VfsService,
} from '@wisp/plugin-api';
import type { Context } from '@deepseek-ai/cordis';

import { BEHAVIOR_API_REFERENCE } from '../builtin-behaviors/index.js';
import {
  BEHAVIOR_IDENTIFIER_RE,
  type BehaviorInspectResult,
  type BehaviorPatchEdit,
  type BehaviorReplaceResult,
  type BehaviorSaveOptions,
  type BehaviorSummary,
} from './types.js';
import {
  COMBAT_TACTIC_SLOTS,
  type CombatTacticSlot,
  type TacticMatcher,
  type TacticRecord,
} from '../combat/types.js';

/** 挂载根路径（内核 `ctx.vfs` 下的相对挂载名）。 */
export const MC_VFS_MOUNT_PATH = 'minecraft';

/** 文档文件在挂载内的相对路径。 */
export const MC_VFS_DOCS_FILE = 'docs/behavior-api.md';

/** 挂载内的三个顶层目录名（集中定义，避免路径判定散落成字符串字面量而漏判）。 */
const DIR_BEHAVIORS = 'behaviors';
const DIR_DOCS = 'docs';
const DIR_TACTICS = 'tactics';

/** 引导语必须包含的子串：防止模型在日常游玩时无故翻源码。 */
export const MC_VFS_INVOCATION_DISCIPLINE = '正常游玩与日常调度期间勿调用';

const TACTIC_SLOT_SET = new Set<string>(COMBAT_TACTIC_SLOTS);
const TACTIC_EXP_ID_RE = /^[a-zA-Z0-9._-]{1,96}$/;

/**
 * 挂载所需的最小宿主能力集合。
 *
 * `McGameAdapter` 的既有公共方法天然满足本接口（含内部 `#checkBehaviorWriteAllowed`
 * 提供的急停 / 销毁保护），因此生产链路直接传 adapter；单测可用
 * `createMcRuntimeVfsHost` 从 `CharacterRuntime` 组一个等价宿主。
 */
export interface McVfsHost {
  hasEntityBehaviorAccess(entityId: string): boolean;
  listEntityBehaviors(entityId: string): Promise<readonly BehaviorSummary[]>;
  inspectEntityBehavior(
    entityId: string,
    behaviorName: string,
    version?: number,
  ): Promise<BehaviorInspectResult | null>;
  patchEntityBehavior(
    entityId: string,
    behaviorName: string,
    edits: readonly BehaviorPatchEdit[],
    note?: string,
    options?: BehaviorSaveOptions,
  ): Promise<BehaviorReplaceResult>;
  replaceEntityBehavior(
    entityId: string,
    behaviorName: string,
    code: string,
    note?: string,
    options?: BehaviorSaveOptions,
  ): Promise<BehaviorReplaceResult>;
  listEntityTactics(entityId: string, slot?: CombatTacticSlot): Promise<readonly TacticRecord[]>;
  inspectEntityTactic(entityId: string, expId: string): Promise<TacticRecord | null>;
  proposeEntityTactic(
    entityId: string,
    input: {
      readonly slot: CombatTacticSlot;
      readonly expId?: string;
      readonly name: string;
      readonly summary?: string;
      readonly matcher: TacticMatcher;
      readonly rationale: string;
      readonly code: string;
    },
  ): Promise<{
    readonly ok: boolean;
    readonly record?: TacticRecord;
    readonly smokeReport?: {
      readonly ok: boolean;
      readonly diagnostics?: readonly { readonly code: string; readonly message: string }[];
    };
    readonly error?: string;
  }>;
}

/** `CharacterRuntime` 上本模块需要的公共方法子集（避免整包类型耦合）。 */
export interface McRuntimeVfsSource {
  readonly entityId: string;
  listBehaviors(): Promise<readonly BehaviorSummary[]>;
  inspectBehavior(behaviorName: string, version?: number): Promise<BehaviorInspectResult | null>;
  patchBehavior(
    behaviorName: string,
    edits: readonly BehaviorPatchEdit[],
    note?: string,
    options?: BehaviorSaveOptions,
  ): Promise<BehaviorReplaceResult>;
  replaceBehavior(
    behaviorName: string,
    code: string,
    note?: string,
    options?: BehaviorSaveOptions,
  ): Promise<BehaviorReplaceResult>;
  listTactics(slot?: CombatTacticSlot): Promise<readonly TacticRecord[]>;
  inspectTactic(expId: string): Promise<TacticRecord | null>;
  proposeTactic(input: {
    readonly slot: CombatTacticSlot;
    readonly expId?: string;
    readonly name: string;
    readonly summary?: string;
    readonly matcher: TacticMatcher;
    readonly rationale: string;
    readonly code: string;
  }): Promise<{
    readonly ok: boolean;
    readonly record?: TacticRecord;
    readonly smokeReport?: {
      readonly ok: boolean;
      readonly diagnostics?: readonly { readonly code: string; readonly message: string }[];
    };
    readonly error?: string;
  }>;
}

/**
 * 把单个 `CharacterRuntime` 适配成 `McVfsHost`（供脱离 adapter 的单测直接使用）。
 *
 * 只读权限恒为“该实体就是这个 runtime”；传了 `expectedEntityId` 时还要求两者一致，
 * 避免把别的实体的 runtime 误挂到本实体名下。
 */
export function createMcRuntimeVfsHost(
  runtime: McRuntimeVfsSource,
  expectedEntityId?: string,
): McVfsHost {
  const entityId = runtime.entityId;
  const hasAccess = (candidate: string): boolean => {
    if (
      typeof candidate !== 'string' ||
      candidate.trim() === '' ||
      typeof entityId !== 'string' ||
      entityId.trim() === '' ||
      candidate !== entityId
    ) {
      return false;
    }
    return expectedEntityId === undefined || expectedEntityId === entityId;
  };
  const accessDeniedBehaviorResult = (candidate: string): BehaviorReplaceResult => ({
    ok: false,
    diagnostics: [
      {
        code: 'ACCESS_DENIED',
        message: `Entity "${candidate}" cannot access runtime owned by "${entityId}".`,
      },
    ],
  });
  return {
    hasEntityBehaviorAccess: hasAccess,
    listEntityBehaviors: async (candidate) =>
      hasAccess(candidate) ? await runtime.listBehaviors() : [],
    inspectEntityBehavior: async (candidate, name, version) =>
      hasAccess(candidate) ? await runtime.inspectBehavior(name, version) : null,
    patchEntityBehavior: async (candidate, name, edits, note, options) =>
      hasAccess(candidate)
        ? await runtime.patchBehavior(name, edits, note, options)
        : accessDeniedBehaviorResult(candidate),
    replaceEntityBehavior: async (candidate, name, code, note, options) =>
      hasAccess(candidate)
        ? await runtime.replaceBehavior(name, code, note, options)
        : accessDeniedBehaviorResult(candidate),
    listEntityTactics: async (candidate, slot) =>
      hasAccess(candidate) ? await runtime.listTactics(slot) : [],
    inspectEntityTactic: async (candidate, expId) =>
      hasAccess(candidate) ? await runtime.inspectTactic(expId) : null,
    proposeEntityTactic: async (candidate, input) =>
      hasAccess(candidate)
        ? await runtime.proposeTactic(input)
        : {
            ok: false,
            smokeReport: {
              ok: false,
              diagnostics: [
                {
                  code: 'ACCESS_DENIED',
                  message: `Entity "${candidate}" cannot propose tactic for "${entityId}".`,
                },
              ],
            },
            error: `Entity "${candidate}" cannot propose tactic for "${entityId}".`,
          },
  };
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

function basename(relPath: string): string {
  return relPath.slice(relPath.lastIndexOf('/') + 1);
}

function dirname(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx < 0 ? '' : relPath.slice(0, idx);
}

/**
 * 拆出 `behaviors/<name>.js` 的行为名；非该形态返回 `null`。
 *
 * 这里**不**校验标识符规则：`<name>@v<N>.js` 也会走到本函数，若在此拦截，
 * `parseBehaviorVersionFile` 就永远看不到候选版路径。标识符校验放在调用方按需做。
 */
function parseBehaviorFile(relPath: string): string | null {
  if (dirname(relPath) !== DIR_BEHAVIORS) return null;
  const leaf = basename(relPath);
  if (!leaf.endsWith('.js')) return null;
  return leaf.slice(0, -'.js'.length);
}

/** 拆出 `behaviors/<name>@v<N>.js`；非历史版形态返回 `null`。 */
function parseBehaviorVersionFile(
  relPath: string,
): { readonly name: string; readonly version: number } | null {
  const raw = parseBehaviorFile(relPath);
  if (raw === null) return null;
  const at = raw.lastIndexOf('@v');
  if (at <= 0) return null;
  const versionText = raw.slice(at + 2);
  if (!/^(?:0|[1-9]\d*)$/.test(versionText)) return null;
  const baseName = raw.slice(0, at);
  // 名字非法时按「不存在」处理，避免下游宿主 assertValidIdentifier 抛错。
  if (!BEHAVIOR_IDENTIFIER_RE.test(baseName)) return null;
  const version = Number(versionText);
  if (!Number.isSafeInteger(version)) return null;
  return { name: baseName, version };
}

/**
 * `behaviors/<name>.js` 的**线上生效版**行为名；历史版路径返回 `null`。
 *
 * 先排掉 `@v<N>` 形态，再校验标识符 —— 顺序不能反，否则合法候选版会被误判成非法名。
 */
function parseActiveBehaviorFile(relPath: string): string | null {
  if (parseBehaviorVersionFile(relPath) !== null) return null;
  const name = parseBehaviorFile(relPath);
  if (name === null) return null;
  if (name.includes('@v')) return null;
  if (!BEHAVIOR_IDENTIFIER_RE.test(name)) return null;
  return name;
}

/** 拆出 `tactics/<slot>/<expId>.js`；非该形态返回 `null`。 */
function parseTacticFile(
  relPath: string,
): { readonly slot: string; readonly expId: string } | null {
  const segments = relPath.split('/');
  if (segments.length !== 3) return null;
  const [head, slot, leaf] = segments;
  if (head !== DIR_TACTICS || slot === undefined || leaf === undefined) return null;
  if (!TACTIC_SLOT_SET.has(slot)) return null;
  if (!leaf.endsWith('.js')) return null;
  const expId = leaf.slice(0, -'.js'.length);
  if (expId === '.' || expId === '..' || !TACTIC_EXP_ID_RE.test(expId)) return null;
  return { slot, expId };
}

function countLines(text: string): number {
  if (text === '') return 0;
  const normalized = text.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n');
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts.length;
}

function fileEntry(relPath: string, content: string, readonly: boolean): VfsEntry {
  return {
    path: relPath,
    kind: 'file',
    bytes: Buffer.byteLength(content, 'utf8'),
    lines: countLines(content),
    readonly,
  };
}

function readonlyEditResult(reason: string, message: string): VfsEditResult {
  return { ok: false, reason, diagnostics: [{ code: reason, message }] };
}

/** 把 `@wisp/plugin-api` 的 `VfsEditPatch` 转成脚本仓库使用的 `BehaviorPatchEdit`。 */
function toBehaviorPatchEdit(patch: VfsEditPatch): BehaviorPatchEdit {
  return { search: patch.oldText, replace: patch.newText };
}

// ---------------------------------------------------------------------------
// Mount spec
// ---------------------------------------------------------------------------

/**
 * 构造 `/minecraft` 挂载定义。
 *
 * 目录结构：
 *   - `behaviors/<name>.js`：线上生效的完整源码（含 wrap 合成全文）；
 *   - `behaviors/<name>@v<N>.js`：内置原版（`@v0`）与历史/候选版本，只读，仅在
 *     `includeHidden: true` 时列出；
 *   - `docs/behavior-api.md`：沙箱契约文档，只读；
 *   - `tactics/<slot>/<expId>.js`：战斗战术源码；`baseline` 只读，其余仅
 *     `reflection` 循环可写且写回必走冒烟试跑登记。
 */
export function createMcVfsMountSpec(host: McVfsHost): VfsMountSpec {
  const description = [
    'Minecraft 行为脚本、沙箱 API 文档与战斗战术的视图：',
    '- behaviors/<name>.js：线上生效源码，可写（fs_edit 局部补丁）',
    '- behaviors/<name>@v<N>.js：内置原版与历史候选版，只读，需 fs_ls 带 includeHidden 才列出',
    '- docs/behavior-api.md：沙箱契约文档，只读',
    '- tactics/<slot>/<expId>.js：基线只读；反思循环内可写（覆盖 combat_engage / combat_assist / encounter_reaction），写回先跑 3 场景冒烟测试并只更新战术库，绝不自动改写伙伴路由表',
    '用法：先 fs_ls 看结构、fs_grep 定位、fs_read 按 offset/limit 分段精读，最后用 fs_edit 做 oldText/newText 局部补丁。',
    `纪律：${MC_VFS_INVOCATION_DISCIPLINE}。`,
  ].join('\n');

  const listBehaviors = async (entityId: string): Promise<readonly BehaviorSummary[]> => {
    const list = await host.listEntityBehaviors(entityId);
    return [...list].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  };

  const loadBehaviorSource = async (
    entityId: string,
    name: string,
  ): Promise<{ readonly code: string; readonly readonly: false } | null> => {
    const inspected = await host.inspectEntityBehavior(entityId, name);
    if (inspected === null) return null;
    return { code: inspected.code, readonly: false };
  };

  const listTactics = async (entityId: string): Promise<readonly TacticRecord[]> => {
    const all = await host.listEntityTactics(entityId);
    return [...all].sort((a, b) => {
      if (a.slot !== b.slot) return a.slot < b.slot ? -1 : 1;
      return a.expId < b.expId ? -1 : a.expId > b.expId ? 1 : 0;
    });
  };

  const isBaselineTactic = (tactic: TacticRecord): boolean =>
    tactic.status === 'baseline' || tactic.expId.startsWith('baseline_');

  const isAllowedLoopKind = (loopKind: unknown): boolean =>
    loopKind === 'main' || loopKind === 'reflection';

  const canAccess = (access: VfsAccessContext): boolean =>
    isAllowedLoopKind(access.loopKind) && host.hasEntityBehaviorAccess(access.entityId);

  const accessDeniedResult = (entityId: string): VfsEditResult =>
    readonlyEditResult(
      'access-denied',
      `Entity "${entityId}" has no access to /minecraft.`,
    );

  const editQueues = new Map<string, Promise<void>>();

  const list = async (
    access: VfsAccessContext,
    relPath: string,
    options?: VfsListOptions,
  ): Promise<readonly VfsEntry[]> => {
    if (!canAccess(access)) return [];
    const includeHidden = options?.includeHidden === true;

    if (relPath === '') {
      return [
        { path: DIR_BEHAVIORS, kind: 'dir', readonly: false },
        { path: DIR_DOCS, kind: 'dir', readonly: true },
        { path: DIR_TACTICS, kind: 'dir', readonly: access.loopKind !== 'reflection' },
      ];
    }

    if (relPath === DIR_BEHAVIORS) {
      const behaviors = await listBehaviors(access.entityId);
      const out: VfsEntry[] = [];
      for (const summary of behaviors) {
        const active = await loadBehaviorSource(access.entityId, summary.name);
        if (active !== null) {
          out.push(fileEntry(`behaviors/${summary.name}.js`, active.code, false));
        }
        if (!includeHidden) continue;

        const builtin = await host.inspectEntityBehavior(access.entityId, summary.name, 0);
        if (builtin !== null) {
          out.push(fileEntry(`behaviors/${summary.name}@v0.js`, builtin.code, true));
        }
        for (const version of summary.storedVersions ?? []) {
          if (version.version <= 0) continue;
          const snapshot = await host.inspectEntityBehavior(
            access.entityId,
            summary.name,
            version.version,
          );
          if (snapshot === null) continue;
          out.push(
            fileEntry(`behaviors/${summary.name}@v${version.version}.js`, snapshot.code, true),
          );
        }
      }
      return out;
    }

    if (relPath === DIR_DOCS || relPath === MC_VFS_DOCS_FILE) {
      return [fileEntry(MC_VFS_DOCS_FILE, BEHAVIOR_API_REFERENCE, true)];
    }

    if (relPath === DIR_TACTICS) {
      const tactics = await listTactics(access.entityId);
      const slots = new Set<string>(COMBAT_TACTIC_SLOTS);
      for (const tactic of tactics) slots.add(tactic.slot);
      return [...slots]
        .sort()
        .map((slot) => ({
          path: `tactics/${slot}`,
          kind: 'dir' as const,
          readonly: access.loopKind !== 'reflection',
        }));
    }

    const tacticSlot = relPath.startsWith('tactics/') ? relPath.slice('tactics/'.length) : null;
    if (tacticSlot !== null && !tacticSlot.includes('/')) {
      const tactics = await listTactics(access.entityId);
      return tactics
        .filter((tactic) => tactic.slot === tacticSlot)
        .map((tactic) =>
          fileEntry(
            `tactics/${tactic.slot}/${tactic.expId}.js`,
            tactic.code,
            isBaselineTactic(tactic) || access.loopKind !== 'reflection',
          ),
        );
    }

    // 目录内的散条目：把已知文件按需回填，未知路径返回空数组（由 fs_ls 呈现为空目录）。
    // 注意顺序：`<name>@v<N>.js` 也能被 `parseBehaviorFile` 吃掉（名字里带 @v1），
    // 必须先判历史版，否则会把候选版误当成一个不存在的行为名。
    const versioned = parseBehaviorVersionFile(relPath);
    if (versioned !== null) {
      const snapshot = await host.inspectEntityBehavior(
        access.entityId,
        versioned.name,
        versioned.version,
      );
      return snapshot === null ? [] : [fileEntry(relPath, snapshot.code, true)];
    }
    const behaviorName = parseActiveBehaviorFile(relPath);
    if (behaviorName !== null) {
      const source = await loadBehaviorSource(access.entityId, behaviorName);
      return source === null ? [] : [fileEntry(relPath, source.code, false)];
    }
    const tacticFile = parseTacticFile(relPath);
    if (tacticFile !== null) {
      const tactic = await host.inspectEntityTactic(access.entityId, tacticFile.expId);
      if (tactic === null || tactic.slot !== tacticFile.slot) return [];
      return [
        fileEntry(
          relPath,
          tactic.code,
          isBaselineTactic(tactic) || access.loopKind !== 'reflection',
        ),
      ];
    }
    return [];
  };

  const read = async (
    access: VfsAccessContext,
    relPath: string,
  ): Promise<VfsFileContent | null> => {
    if (!canAccess(access)) return null;
    if (relPath === MC_VFS_DOCS_FILE) {
      return { content: BEHAVIOR_API_REFERENCE, readonly: true };
    }

    // 先判历史版：`<name>@v<N>.js` 的名字段本身也满足 `<name>.js` 形态。
    const versioned = parseBehaviorVersionFile(relPath);
    if (versioned !== null) {
      const snapshot = await host.inspectEntityBehavior(
        access.entityId,
        versioned.name,
        versioned.version,
      );
      return snapshot === null ? null : { content: snapshot.code, readonly: true };
    }

    const behaviorName = parseActiveBehaviorFile(relPath);
    if (behaviorName !== null) {
      const source = await loadBehaviorSource(access.entityId, behaviorName);
      return source === null ? null : { content: source.code, readonly: false };
    }

    const tacticFile = parseTacticFile(relPath);
    if (tacticFile !== null) {
      const tactic = await host.inspectEntityTactic(access.entityId, tacticFile.expId);
      if (tactic === null) return null;
      // 槽位与文件路径必须一致，防止用 A 槽位的路径读到 B 槽位的战术。
      if (tactic.slot !== tacticFile.slot) return null;
      return {
        content: tactic.code,
        readonly: isBaselineTactic(tactic) || access.loopKind !== 'reflection',
        meta: {
          expId: tactic.expId,
          slot: tactic.slot,
          ...(tactic.summary !== undefined ? { summary: tactic.summary } : {}),
          status: tactic.status,
          version: tactic.version,
          specificity: tactic.specificity,
          minTrials: tactic.minTrials,
        },
      };
    }

    return null;
  };

  const listSearchableFiles = async (
    access: VfsAccessContext,
    relPrefix?: string,
  ): Promise<readonly VfsSearchableFile[]> => {
    if (!canAccess(access)) return [];
    // 前缀可以是挂载根、目录、单文件，也可以是单个历史版本文件。
    // 一律按「整段相等 或 以 `前缀/` 开始」判定：裸 startsWith 会让 `tactics/combat`
    // 误命中 `tactics/combat_engage/...`。尾分隔符与首分隔符都是合法装饰，先归一。
    const prefix = (relPrefix ?? '').replace(/^\/+/, '').replace(/\/+$/, '');

    // 显式指定单个历史版本文件（如 `behaviors/follow_player@v0.js`）时直接检索该快照；
    // 常规 `""` / `"behaviors"` 目录级 grep 只搜线上生效版，避免历史副本刷屏噪声。
    const explicitVersion = parseBehaviorVersionFile(prefix);
    if (explicitVersion !== null) {
      const snapshot = await host.inspectEntityBehavior(
        access.entityId,
        explicitVersion.name,
        explicitVersion.version,
      );
      return snapshot === null ? [] : [{ path: prefix, content: snapshot.code }];
    }

    const out: VfsSearchableFile[] = [];

    const wantsAll = prefix === '';
    const withinPrefix = (candidate: string): boolean =>
      wantsAll || candidate === prefix || candidate.startsWith(`${prefix}/`);
    const withinDir = (dir: string): boolean =>
      wantsAll || prefix === dir || prefix.startsWith(`${dir}/`);

    if (withinDir(DIR_BEHAVIORS)) {
      for (const summary of await listBehaviors(access.entityId)) {
        const activePath = `${DIR_BEHAVIORS}/${summary.name}.js`;
        if (!withinPrefix(activePath)) continue;
        const source = await loadBehaviorSource(access.entityId, summary.name);
        if (source !== null) {
          out.push({ path: activePath, content: source.code });
        }
      }
    }
    if (withinDir(DIR_DOCS)) {
      if (withinPrefix(MC_VFS_DOCS_FILE)) {
        out.push({ path: MC_VFS_DOCS_FILE, content: BEHAVIOR_API_REFERENCE });
      }
    }
    if (withinDir(DIR_TACTICS)) {
      for (const tactic of await listTactics(access.entityId)) {
        const path = `${DIR_TACTICS}/${tactic.slot}/${tactic.expId}.js`;
        if (!withinPrefix(path)) continue;
        out.push({ path, content: tactic.code });
      }
    }
    return out;
  };

  const editBehavior = async (
    access: VfsAccessContext,
    relPath: string,
    name: string,
    input: VfsEditInput,
  ): Promise<VfsEditResult> => {
    const inspected = await host.inspectEntityBehavior(access.entityId, name);
    if (inspected === null) {
      return { ok: false, reason: 'not-found' };
    }
    // 相对上一次读取可能已被别人改过：用宿主当前源码复算补丁，避免把陈旧文本写回去。
    const applied = applyVfsEdits(inspected.code, input.edits);
    if (!applied.ok) {
      return {
        ok: false,
        reason: applied.code,
        diagnostics: [{ code: applied.code, message: applied.message }],
      };
    }
    // 以宿主当前源码为基底复算，避免把读文件之后被并发改动的内容写回去。
    const nextContent = applied.content;

    const saveOptions: BehaviorSaveOptions =
      access.loopKind === 'reflection'
        ? { activate: false, createdBy: 'reflection', requireBuiltin: true }
        : { activate: true, createdBy: 'main' };

    const newEdits: BehaviorPatchEdit[] = input.edits.map(toBehaviorPatchEdit);

    if (inspected.source === 'builtin') {
      if (!canAccess(access)) return accessDeniedResult(access.entityId);
      const res = await host.patchEntityBehavior(
        access.entityId,
        name,
        newEdits,
        input.note,
        saveOptions,
      );
      return patchResultToEditResult(res, relPath);
    }

    if (inspected.overlayKind === 'patch') {
      // 必须保留既有 patch：只有「旧补丁 + 新补丁」作用于内置原版后与目标内容逐字一致时才追加，
      // 否则退化为一整份 full 覆写，避免静默丢掉原有补丁。
      const existing = inspected.patchEdits ?? [];
      const builtin = await host.inspectEntityBehavior(access.entityId, name, 0);
      if (builtin !== null) {
        const combined = applyVfsEdits(builtin.code, [
          ...existing.map((edit) => ({ oldText: edit.search, newText: edit.replace })),
          ...input.edits,
        ]);
        if (combined.ok && combined.content === nextContent) {
          // 宿主 `patch()` 会用本次传入的 edits 从**内置原版**重新起算并整份覆盖
          // `patchEdits`，因此必须把既有补丁一并下传，否则会静默丢掉之前的所有补丁。
          if (!canAccess(access)) return accessDeniedResult(access.entityId);
          const combinedEdits = [...existing, ...newEdits];
          const res = await host.patchEntityBehavior(
            access.entityId,
            name,
            combinedEdits,
            input.note,
            saveOptions,
          );
          return patchResultToEditResult(res, relPath);
        }
      }
    }

    if (!canAccess(access)) return accessDeniedResult(access.entityId);
    const res = await host.replaceEntityBehavior(
      access.entityId,
      name,
      nextContent,
      input.note,
      saveOptions,
    );
    // wrap 覆盖层被整份替换后会退化成 full，从此不再随内置脚本升级自动 rebase。
    // 这是真实的能力损失，必须在结果里显式告知，而不是静默降级。
    const replaced = patchResultToEditResult(res, relPath);
    if (replaced.ok === true) {
      const result: Record<string, Json> = { ...(replaced.result ?? {}) };
      if (inspected.overlayKind === 'wrap') {
        result['overlayKindChanged'] = 'wrap->full';
        result['warning'] =
          '原 wrap 覆盖层已退化为 full 整份替换：此后该行为不再随内置脚本升级自动 rebase，如需保留请改用内置版本的局部补丁。';
      }
      return { ok: true, result };
    }
    return replaced;
  };

  const editTactic = async (
    access: VfsAccessContext,
    relPath: string,
    file: { readonly slot: string; readonly expId: string },
    input: VfsEditInput,
  ): Promise<VfsEditResult> => {
    if (access.loopKind !== 'reflection') {
      return readonlyEditResult(
        'forbidden-in-main-loop',
        '战术源码只能在反思循环（reflection）内经冒烟测试登记修改；主循环请改用 behaviors/ 或直接提出现象。',
      );
    }
    const tactic = await host.inspectEntityTactic(access.entityId, file.expId);
    if (tactic === null) return { ok: false, reason: 'not-found' };
    if (tactic.slot !== file.slot) {
      return readonlyEditResult(
        'slot-mismatch',
        `战术 "${file.expId}" 属于槽位 "${tactic.slot}"，与路径槽位 "${file.slot}" 不一致。`,
      );
    }
    if (isBaselineTactic(tactic)) {
      return readonlyEditResult('readonly-path', '基线战术只读，请改成提出新的候选战术。');
    }

    const applied = applyVfsEdits(tactic.code, input.edits);
    if (!applied.ok) {
      return {
        ok: false,
        reason: applied.code,
        diagnostics: [{ code: applied.code, message: applied.message }],
      };
    }

    // 严禁绕过冒烟测试与 minTrials 登记直接写 TacticStore。
    if (!canAccess(access)) return accessDeniedResult(access.entityId);
    const trimmedNote = typeof input.note === 'string' ? input.note.trim() : '';
    const proposed = await host.proposeEntityTactic(access.entityId, {
      slot: tactic.slot,
      expId: tactic.expId,
      name: tactic.name,
      ...(tactic.summary !== undefined ? { summary: tactic.summary } : {}),
      matcher: tactic.matcher,
      rationale: trimmedNote !== '' ? trimmedNote : tactic.rationale,
      code: applied.content,
    });
    if (!proposed.ok) {
      const smokeDiags = proposed.smokeReport?.diagnostics ?? [];
      const diagnostics =
        smokeDiags.length > 0
          ? smokeDiags.map((diag) => ({ code: diag.code, message: diag.message }))
          : [{ code: 'SMOKE_TEST_FAILED', message: proposed.error ?? 'smoke test failed' }];
      return {
        ok: false,
        reason: smokeDiags[0]?.code ?? proposed.error ?? 'smoke-test-failed',
        diagnostics,
      };
    }
    return {
      ok: true,
      result: {
        path: relPath,
        expId: tactic.expId,
        slot: tactic.slot,
        version: proposed.record?.version ?? tactic.version,
        smokeTestPassed: proposed.smokeReport?.ok === true,
        minTrials: proposed.record?.minTrials ?? tactic.minTrials,
      },
    };
  };

  const serializeEdit = async (
    access: VfsAccessContext,
    relPath: string,
    fn: () => Promise<VfsEditResult>,
  ): Promise<VfsEditResult> => {
    const key = `${access.entityId}\0${relPath}`;
    const prev = editQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.catch(() => {}).then(() => gate);
    editQueues.set(key, tail);
    await prev.catch(() => {});
    try {
      if (!canAccess(access)) {
        return accessDeniedResult(access.entityId);
      }
      return await fn();
    } finally {
      release();
      if (editQueues.get(key) === tail) {
        editQueues.delete(key);
      }
    }
  };

  const edit = async (
    access: VfsAccessContext,
    relPath: string,
    input: VfsEditInput,
  ): Promise<VfsEditResult> => {
    if (!canAccess(access)) {
      return accessDeniedResult(access.entityId);
    }
    if (relPath === MC_VFS_DOCS_FILE || relPath.startsWith('docs/')) {
      return readonlyEditResult('readonly-path', '沙箱文档是插件内置契约，只读。');
    }
    if (parseBehaviorVersionFile(relPath) !== null) {
      return readonlyEditResult(
        'readonly-path',
        '历史版本与内置原版只读；请修改 behaviors/<name>.js 的线上生效源码。',
      );
    }

    const file = parseTacticFile(relPath);
    if (file !== null) {
      return await serializeEdit(
        access,
        relPath,
        async () => await editTactic(access, relPath, file, input),
      );
    }

    const behaviorName = parseActiveBehaviorFile(relPath);
    if (behaviorName !== null) {
      return await serializeEdit(
        access,
        relPath,
        async () => await editBehavior(access, relPath, behaviorName, input),
      );
    }

    return readonlyEditResult('readonly-path', `路径不可写：${relPath}`);
  };

  return {
    mountPath: MC_VFS_MOUNT_PATH,
    description,
    loops: ['main', 'reflection'],
    hasAccess: (access) => canAccess(access),
    list,
    read,
    listSearchableFiles,
    edit,
  };
}

function patchResultToEditResult(res: BehaviorReplaceResult, relPath: string): VfsEditResult {
  if (res.ok) {
    // 显式构造 Record<string, Json> 而不是整块断言：source/overlayKind 里含可选字段，
    // 直接断言会让类型检查在这层失效。
    const result: Record<string, Json> = {
      path: relPath,
      name: res.name,
      source: res.source,
      version: res.version,
      activated: res.activated,
    };
    if (res.overlayKind !== undefined) {
      result['overlayKind'] = res.overlayKind;
    }
    return { ok: true, result };
  }
  const first = res.diagnostics[0];
  return {
    ok: false,
    reason: first?.code ?? 'write-rejected',
    diagnostics: res.diagnostics.map((diag) => ({ code: diag.code, message: diag.message })),
  };
}

function getOptionalVfsService(ctx: Context): VfsService | null {
  try {
    const candidate = ctx as unknown as {
      reflect?: { get?: (name: string, active?: boolean) => unknown };
    };
    const raw =
      typeof candidate.reflect?.get === 'function'
        ? candidate.reflect.get('vfs', false)
        : Reflect.get(ctx as object, 'vfs');
    if (
      raw !== null &&
      raw !== undefined &&
      typeof (raw as { mount?: unknown }).mount === 'function'
    ) {
      return raw as VfsService;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 把挂载注册到内核 `ctx.vfs`。
 *
 * 只有当内核确实提供了 `vfs` 服务时才挂载：插件顶层 `inject` **不**声明 `'vfs'`，
 * 以兼容未安装该服务的旧单测 / 旧内核；返回的 disposer 会同步卸载挂载并释放 fiber。
 *
 * 真实 Cordis `Context` 一定有 `inject`（混入方法）；但测试里手搓的最小 ctx 桩
 * 可能没有，因此保留一条直接读取 `ctx.vfs` 的降级路径。
 */
export function registerMcVfsMount(ctx: Context, host: McVfsHost): () => void {
  const ctxWithInject = ctx as unknown as {
    inject?: (deps: readonly string[], cb: (sub: Context) => void) => { dispose?: () => unknown };
  };

  if (typeof ctxWithInject.inject === 'function') {
    let disposeCurrentMount: (() => void) | null = null;
    let disposed = false;
    const disposeSync = (): void => {
      if (disposeCurrentMount === null) return;
      const fn = disposeCurrentMount;
      disposeCurrentMount = null;
      try {
        fn();
      } catch (err) {
        console.warn('[mc-vfs-mount] failed to unmount /minecraft during dispose:', err);
      }
    };

    const fiber = ctxWithInject.inject(['vfs'], (subCtx) => {
      if (disposed) return;
      const service = getOptionalVfsService(subCtx);
      if (service === null) return;
      disposeSync();
      // 内核 `mount` 会对 mountPath 格式与重复挂载抛错；一次异常不应把整个插件
      // 加载链路带崩（重复 apply / 热重载未正确 dispose 都可能触发）。
      try {
        const disposeMount = service.mount(createMcVfsMountSpec(host));
        disposeCurrentMount = disposeMount;
        subCtx.effect(() => () => disposeSync(), 'mc-vfs-mount');
      } catch (err) {
        console.warn('[mc-vfs-mount] failed to mount /minecraft:', err);
      }
    });

    return () => {
      disposed = true;
      disposeSync();
      try {
        void Promise.resolve(fiber.dispose?.()).catch((err) => {
          console.warn('[mc-vfs-mount] fiber.dispose rejected:', err);
        });
      } catch (err) {
        console.warn('[mc-vfs-mount] fiber.dispose threw:', err);
      }
    };
  }

  // 降级：最小 ctx 桩没有 inject，直接看它是否已经提供了 vfs 服务。
  const service = getOptionalVfsService(ctx);
  if (service === null) return () => {};
  try {
    const disposeMount = service.mount(createMcVfsMountSpec(host));
    return () => {
      try {
        disposeMount();
      } catch (err) {
        console.warn('[mc-vfs-mount] failed to unmount /minecraft:', err);
      }
    };
  } catch (err) {
    console.warn('[mc-vfs-mount] failed to mount /minecraft:', err);
    return () => {};
  }
}

