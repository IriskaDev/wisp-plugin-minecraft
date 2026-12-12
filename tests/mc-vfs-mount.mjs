/**
 * MC35：内核 `ctx.vfs` 的 `/minecraft` 挂载专项测试。
 *
 * 覆盖 9 组：
 *   1. 挂载契约：mountPath / description 纪律子串 / loops / hasAccess 实体隔离；
 *   2. 目录结构与只读语义（behaviors / docs / tactics，`@v*` 需 includeHidden）；
 *   3. 只读路径拦截（docs、`@v*` 历史版、baseline 战术）；
 *   4. 增量 patch 叠加：保留既有 patch 且结果逐字一致才追加，否则退化为 full 覆写；
 *   5. wrap / full 改写走 replaceEntityBehavior；
 *   6. reflection 候选版（`activate: false`，且禁虚构非内置行为）；
 *   7. main 禁改 tactics/（`forbidden-in-main-loop`），reflection 写回必走冒烟登记；
 *   8. `haltAll` / `ENTITY_HALTED` 写拦截透传；
 *   9. `> 32 KiB` / `> 52 KiB` 脚本经真实 Worker 端到端加载。
 *   10. registerMcVfsMount 热重载/卸载同步清理、非法战术路径、docs list 与二级访问控制隔离。
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';

import {
  BEHAVIOR_API_REFERENCE,
  MC_VFS_DOCS_FILE,
  MC_VFS_INVOCATION_DISCIPLINE,
  MC_VFS_MOUNT_PATH,
  createMcRuntimeVfsHost,
  createMcVfsMountSpec,
} from '../dist/index.js';
import { registerMcVfsMount } from '../dist/sandbox/index.js';

let checks = 0;
let failures = 0;

async function check(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`  FAIL ${name}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Fake host: 只实现 VFS 需要的 9 个方法，行为可精确断言
// ---------------------------------------------------------------------------

const BUILTIN_LOOK = `export const meta = { name: 'look_around', description: 'builtin look', params: {} };
export async function run(api) {
  await api.sense.observe({});
  return { ok: true, outcome: 'success' };
}
`;

const BUILTIN_FOLLOW = `export const meta = { name: 'follow_player', description: 'builtin follow', params: {} };
export async function run(api) {
  await api.sense.vitals();
  return { ok: true, outcome: 'success' };
}
`;

function makeHost(options = {}) {
  const entityId = options.entityId ?? 'ent-vfs';
  const behaviors = new Map();
  for (const [name, code] of [
    ['look_around', BUILTIN_LOOK],
    ['follow_player', BUILTIN_FOLLOW],
  ]) {
    behaviors.set(name, {
      name,
      code,
      source: 'builtin',
      overlayKind: undefined,
      version: 0,
      patchEdits: undefined,
      history: [],
      storedVersions: [],
      createdBy: undefined,
      note: undefined,
      callLog: [],
      writeBlocked: null,
    });
  }
  const tactics = new Map();
  const calls = [];

  const store = {
    behaviors,
    tactics,
    calls,
    writeBlocked: null,
    setBehavior(name, patch) {
      const cur = behaviors.get(name);
      behaviors.set(name, { ...cur, ...patch });
    },
    setTactic(expId, patch) {
      const cur = tactics.get(expId);
      tactics.set(expId, { ...cur, ...patch });
    },
    addTactic(record) {
      tactics.set(record.expId, record);
    },
    blockWrites(reason) {
      store.writeBlocked = reason;
    },
    unblockWrites() {
      store.writeBlocked = null;
    },
  };

  const blockedResult = () =>
    store.writeBlocked === null
      ? null
      : {
          ok: false,
          diagnostics: [{ code: store.writeBlocked, message: `write blocked: ${store.writeBlocked}` }],
        };

  const host = {
    hasEntityBehaviorAccess: (eid) => (options.accessAll === true ? true : eid === entityId),
    async listEntityBehaviors(eid) {
      calls.push({ method: 'listEntityBehaviors', eid });
      if (eid !== entityId && options.accessAll !== true) return [];
      return [...behaviors.values()].map((b) => ({
        name: b.name,
        description: b.name,
        source: b.source,
        ...(b.overlayKind !== undefined ? { overlayKind: b.overlayKind } : {}),
        version: b.version,
        params: {},
        consecutiveFailures: 0,
        ...(b.storedVersions.length > 0 ? { storedVersions: b.storedVersions } : {}),
      }));
    },
    async inspectEntityBehavior(eid, name, version) {
      calls.push({ method: 'inspectEntityBehavior', eid, name, version });
      const b = behaviors.get(name);
      if (b === undefined) return null;
      if (version === undefined) {
        return {
          name: b.name,
          source: b.source,
          ...(b.overlayKind !== undefined ? { overlayKind: b.overlayKind } : {}),
          version: b.version,
          code: b.code,
          ...(b.patchEdits !== undefined ? { patchEdits: b.patchEdits } : {}),
          ...(b.createdBy !== undefined ? { createdBy: b.createdBy } : {}),
          meta: { name: b.name, description: 'x', params: {} },
          apiReference: BEHAVIOR_API_REFERENCE,
          consecutiveFailures: 0,
          ...(b.storedVersions.length > 0 ? { storedVersions: b.storedVersions } : {}),
        };
      }
      if (version === 0) {
        return {
          name: b.name,
          source: 'builtin',
          version: 0,
          code: b.builtinCode ?? (name === 'look_around' ? BUILTIN_LOOK : BUILTIN_FOLLOW),
          meta: { name: b.name, description: 'builtin', params: {} },
          apiReference: BEHAVIOR_API_REFERENCE,
          consecutiveFailures: 0,
        };
      }
      const snap = b.history.find((h) => h.version === version);
      return snap === undefined ? null : { ...snap };
    },
    async patchEntityBehavior(eid, name, edits, note, opts) {
      calls.push({ method: 'patchEntityBehavior', eid, name, edits, note, opts });
      const blocked = blockedResult();
      if (blocked !== null) return blocked;
      const b = behaviors.get(name);
      const builtinCode = b.builtinCode ?? (name === 'look_around' ? BUILTIN_LOOK : BUILTIN_FOLLOW);
      // 与真实 BehaviorScriptStore.patch 一致：**非累积**语义 —— 只把本次传入的
      // edits 作用于内置原版，并整份覆盖 patchEdits。调用方必须自己把既有补丁带上。
      let code = builtinCode;
      for (const edit of edits) {
        code = code.replace(edit.search, edit.replace);
      }
      behaviors.set(name, {
        ...b,
        code,
        source: 'custom',
        overlayKind: 'patch',
        patchEdits: [...edits],
        version: b.version + 1,
        createdBy: opts?.createdBy,
      });
      return {
        ok: true,
        name,
        source: 'custom',
        overlayKind: 'patch',
        version: b.version + 1,
        activated: opts?.activate !== false,
      };
    },
    async replaceEntityBehavior(eid, name, code, note, opts) {
      calls.push({ method: 'replaceEntityBehavior', eid, name, code, note, opts });
      const blocked = blockedResult();
      if (blocked !== null) return blocked;
      if (opts?.requireBuiltin === true && !behaviors.has(name)) {
        return { ok: false, diagnostics: [{ code: 'BUILTIN_NOT_FOUND', message: 'no builtin' }] };
      }
      const b = behaviors.get(name);
      const nextVersion = (b?.version ?? 0) + 1;
      behaviors.set(name, {
        ...(b ?? { history: [], storedVersions: [], patchEdits: undefined }),
        name,
        code,
        source: 'custom',
        overlayKind: 'full',
        version: nextVersion,
        createdBy: opts?.createdBy,
      });
      return {
        ok: true,
        name,
        source: 'custom',
        overlayKind: 'full',
        version: nextVersion,
        activated: opts?.activate !== false,
      };
    },
    async listEntityTactics(eid) {
      calls.push({ method: 'listEntityTactics', eid });
      return [...tactics.values()];
    },
    async inspectEntityTactic(eid, expId) {
      calls.push({ method: 'inspectEntityTactic', eid, expId });
      return tactics.get(expId) ?? null;
    },
    async proposeEntityTactic(eid, input) {
      calls.push({ method: 'proposeEntityTactic', eid, input });
      const blocked = blockedResult();
      if (blocked !== null) {
        return {
          ok: false,
          smokeReport: { ok: false, diagnostics: blocked.diagnostics },
          error: blocked.diagnostics[0].code,
        };
      }
      if (options.failSmoke === true) {
        return { ok: false, smokeReport: { ok: false }, error: 'smoke test failed' };
      }
      const prev = tactics.get(input.expId);
      const record = {
        ...(prev ?? {}),
        expId: input.expId,
        slot: input.slot,
        name: input.name,
        matcher: input.matcher,
        rationale: input.rationale,
        code: input.code,
        version: (prev?.version ?? 0) + 1,
        minTrials: 10,
        status: 'testing',
      };
      tactics.set(input.expId, record);
      return { ok: true, record, smokeReport: { ok: true } };
    },
  };

  return { host, store, entityId };
}

function makeTactic(expId, overrides = {}) {
  return {
    expId,
    domain: 'game:minecraft',
    slot: 'combat_engage',
    name: `tactic ${expId}`,
    version: 1,
    matcher: { entityTypes: ['zombie'] },
    specificity: 2,
    status: 'testing',
    rationale: 'because',
    code: `export async function engage(api) { await api.actions.meleeAttack({ handle: '1' }); return { ok: true }; }`,
    minTrials: 10,
    createdAtMs: 1,
    updatedAtMs: 1,
    ...overrides,
  };
}

const mainAccess = (entityId) => ({ entityId, loopKind: 'main' });
const reflAccess = (entityId) => ({ entityId, loopKind: 'reflection' });

// ---------------------------------------------------------------------------
// 1. Mount contract
// ---------------------------------------------------------------------------

console.log('=== MC35 /minecraft VFS 挂载专项测试 ===');

await check('1. 挂载契约：mountPath / 纪律子串 / loops / hasAccess 实体隔离', async () => {
  const { host, entityId } = makeHost();
  const spec = createMcVfsMountSpec(host);

  assert.equal(MC_VFS_MOUNT_PATH, 'minecraft');
  assert.equal(spec.mountPath, 'minecraft');
  assert.deepEqual(spec.loops, ['main', 'reflection']);
  assert.equal(MC_VFS_DOCS_FILE, 'docs/behavior-api.md');
  assert.equal(MC_VFS_INVOCATION_DISCIPLINE, '正常游玩与日常调度期间勿调用');
  assert.ok(
    spec.description.includes('正常游玩与日常调度期间勿调用'),
    '描述必须保留调用纪律子串',
  );
  assert.ok(spec.description.includes('fs_ls') && spec.description.includes('fs_edit'));

  assert.equal(await spec.hasAccess(mainAccess(entityId)), true);
  assert.equal(await spec.hasAccess(reflAccess(entityId)), true);
  assert.equal(await spec.hasAccess(mainAccess('ent-other')), false);
  assert.equal(typeof spec.edit, 'function', '挂载必须声明可写能力');
});

// ---------------------------------------------------------------------------
// 2. Directory layout & readonly semantics
// ---------------------------------------------------------------------------

await check('2. 目录结构与只读语义：根/子目录、@v* 需 includeHidden、docs 只读', async () => {
  const { host, store, entityId } = makeHost();
  const spec = createMcVfsMountSpec(host);
  const access = mainAccess(entityId);

  const root = await spec.list(access, '');
  assert.deepEqual(
    root.map((e) => `${e.path}:${e.kind}`),
    ['behaviors:dir', 'docs:dir', 'tactics:dir'],
  );
  assert.equal(root.find((e) => e.path === 'docs').readonly, true);
  assert.equal(root.find((e) => e.path === 'tactics').readonly, true, 'main 循环下 tactics 只读');

  // 给 look_around 造一个历史版本
  store.setBehavior('look_around', {
    version: 2,
    storedVersions: [{ version: 1, overlayKind: 'full', savedAt: '2026-12-01', active: false }],
    history: [
      {
        name: 'look_around',
        source: 'custom',
        overlayKind: 'full',
        version: 1,
        code: "export const meta = { name: 'look_around', description: 'v1', params: {} };\nexport async function run() { return { ok: true, tag: 'v1' }; }",
        meta: { name: 'look_around', description: 'v1', params: {} },
      },
    ],
  });

  const plain = await spec.list(access, 'behaviors');
  assert.ok(plain.every((e) => e.path.endsWith('.js')));
  assert.equal(
    plain.some((e) => e.path.includes('@v')),
    false,
    '默认列表不得包含历史版本',
  );

  const withHidden = await spec.list(access, 'behaviors', { includeHidden: true });
  assert.ok(withHidden.some((e) => e.path === 'behaviors/look_around@v0.js'));
  assert.ok(withHidden.some((e) => e.path === 'behaviors/look_around@v1.js'));
  assert.equal(
    withHidden.find((e) => e.path === 'behaviors/look_around@v0.js').readonly,
    true,
  );
  assert.equal(
    withHidden.find((e) => e.path === 'behaviors/look_around@v1.js').readonly,
    true,
  );
  assert.equal(
    withHidden.find((e) => e.path === 'behaviors/look_around.js').readonly,
    false,
  );

  const docsList = await spec.list(access, 'docs');
  assert.equal(docsList.length, 1);
  assert.equal(docsList[0].path, 'docs/behavior-api.md');
  assert.equal(docsList[0].readonly, true);

  const docsRead = await spec.read(access, 'docs/behavior-api.md');
  assert.equal(docsRead.readonly, true);
  assert.equal(docsRead.content, BEHAVIOR_API_REFERENCE);
  assert.ok(docsRead.content.includes('api.sense.observe'));

  // 未知路径返回 null / 空数组，不抛错
  assert.equal(await spec.read(access, 'behaviors/nope.js'), null);
  assert.deepEqual(await spec.list(access, 'behaviors/nope.js'), []);
  assert.equal(await spec.read(access, 'nonsense.txt'), null);
});

// ---------------------------------------------------------------------------
// 3. Readonly interception
// ---------------------------------------------------------------------------

await check('3. 只读拦截：docs、@v* 历史版、baseline 战术一律 readonly-path', async () => {
  const { host, store, entityId } = makeHost();
  const spec = createMcVfsMountSpec(host);
  const access = mainAccess(entityId);

  store.setBehavior('look_around', {
    version: 2,
    storedVersions: [{ version: 1, overlayKind: 'full', savedAt: '2026-12-01', active: false }],
    history: [
      {
        name: 'look_around',
        source: 'custom',
        overlayKind: 'full',
        version: 1,
        code: 'export async function run() { return { ok: true }; }',
        meta: { name: 'look_around', description: 'v1', params: {} },
      },
    ],
  });

  const docsEdit = await spec.edit(access, 'docs/behavior-api.md', {
    edits: [{ oldText: 'Module Contract', newText: 'x' }],
    currentContent: BEHAVIOR_API_REFERENCE,
    nextContent: 'x',
  });
  assert.equal(docsEdit.ok, false);
  assert.equal(docsEdit.reason, 'readonly-path');

  // tactics 根目录应列出全部三个槽位（包含 combat_assist）
  const tacticSlotDirs = await spec.list(access, 'tactics');
  assert.deepEqual(
    tacticSlotDirs.map((e) => e.path),
    ['tactics/combat_assist', 'tactics/combat_engage', 'tactics/encounter_reaction'],
  );

  for (const path of ['behaviors/look_around@v0.js', 'behaviors/look_around@v1.js']) {
    const res = await spec.edit(access, path, {
      edits: [{ oldText: 'ok', newText: 'x' }],
      currentContent: 'ok',
      nextContent: 'x',
    });
    assert.equal(res.ok, false, `${path} 必须只读`);
    assert.equal(res.reason, 'readonly-path');
  }

  // baseline 战术：reflection 循环下也仍只读
  store.addTactic(makeTactic('baseline_engage', { status: 'baseline' }));
  const baselineEdit = await spec.edit(reflAccess(entityId), 'tactics/combat_engage/baseline_engage.js', {
    edits: [{ oldText: 'meleeAttack', newText: 'aimAt' }],
    currentContent: 'meleeAttack',
    nextContent: 'aimAt',
  });
  assert.equal(baselineEdit.ok, false);
  assert.equal(baselineEdit.reason, 'readonly-path');
});

// ---------------------------------------------------------------------------
// 4. Incremental patch composition
// ---------------------------------------------------------------------------

await check('4. 增量 patch 叠加：既有 patch 保留且结果一致才追加，否则退化 full 覆写', async () => {
  const { host, store, entityId } = makeHost();
  const spec = createMcVfsMountSpec(host);
  const access = mainAccess(entityId);

  // 4a. 已有 patch 的行为：把 builtin 的 observe 改成 lookAt
  const existingPatch = [{ search: 'await api.sense.observe({});', replace: 'await api.sense.vitals();' }];
  const patchedCode = BUILTIN_LOOK.replace(existingPatch[0].search, existingPatch[0].replace);
  store.setBehavior('look_around', {
    source: 'custom',
    overlayKind: 'patch',
    version: 1,
    patchEdits: existingPatch,
    code: patchedCode,
  });

  // 新补丁叠加在既有补丁之上 → 结果与「既有补丁 + 新补丁」作用于内置原版一致 → 走 patch
  const nextCode = patchedCode.replace("return { ok: true, outcome: 'success' };", "return { ok: true, outcome: 'success', tag: 'layered' };");
  const layered = await spec.edit(access, 'behaviors/look_around.js', {
    edits: [{ oldText: "return { ok: true, outcome: 'success' };", newText: "return { ok: true, outcome: 'success', tag: 'layered' };" }],
    currentContent: patchedCode,
    nextContent: nextCode,
    note: '叠加第二层补丁',
  });
  assert.equal(layered.ok, true, JSON.stringify(layered));
  assert.equal(layered.result.overlayKind, 'patch', '叠加补丁必须保持 patch 语义');
  const patchCall = store.calls.filter((c) => c.method === 'patchEntityBehavior').at(-1);
  assert.ok(patchCall !== undefined);
  assert.equal(patchCall.note, '叠加第二层补丁');
  assert.deepEqual(patchCall.opts, { activate: true, createdBy: 'main' });
  // 关键：下传的必须是「既有补丁 + 新补丁」，因为宿主 patch() 会整份覆盖 patchEdits。
  assert.equal(patchCall.edits.length, 2, '必须把既有补丁一并下传');
  assert.equal(patchCall.edits[0].search, existingPatch[0].search, '第一条必须是原补丁');
  assert.equal(patchCall.edits[1].oldText ?? patchCall.edits[1].search, "return { ok: true, outcome: 'success' };");
  // 两层补丁都必须真的体现在线上源码里
  const liveAfterLayer = store.behaviors.get('look_around').code;
  assert.ok(liveAfterLayer.includes('await api.sense.vitals();'), '第一层补丁不得丢');
  assert.ok(liveAfterLayer.includes("tag: 'layered'"), '第二层补丁必须生效');
  assert.equal(
    store.calls.filter((c) => c.method === 'replaceEntityBehavior').length,
    0,
    '叠加成功时不得退化为 full 覆写',
  );

  // 4b. 合成失败才退化 full：让「内置原版漂移」使既有 patch 的 search 在内置原版里消失，
  //     此时「旧补丁 + 新补丁」无法再作用于内置原版，必须整份覆写而非静默丢补丁。
  const liveNow = store.behaviors.get('look_around').code;
  assert.ok(liveNow.includes("tag: 'layered'"), '叠加后线上源码应含第二层补丁');
  store.setBehavior('look_around', {
    builtinCode: `${BUILTIN_LOOK}\n// builtin drifted: upstream changed the observe call\n`,
  });
  const fullTarget = "export const meta = { name: 'look_around', description: 'rewritten', params: {} };\nexport async function run() { return { ok: true, rewritten: true }; }\n";
  const fallback = await spec.edit(access, 'behaviors/look_around.js', {
    edits: [{ oldText: liveNow, newText: fullTarget }],
    currentContent: liveNow,
    nextContent: fullTarget,
  });
  assert.equal(fallback.ok, true, JSON.stringify(fallback));
  const replaceCall = store.calls.filter((c) => c.method === 'replaceEntityBehavior').at(-1);
  assert.ok(replaceCall !== undefined, '补丁序列无法复现时必须以 replaceEntityBehavior 落库');
  assert.equal(replaceCall.code, fullTarget);
  assert.equal(fallback.result.overlayKind, 'full');

  // 4c. 陈旧写入保护：search 在线上源码中不存在时必须显式拒绝，绝不整份覆盖
  const staleAttempt = await spec.edit(access, 'behaviors/look_around.js', {
    edits: [{ oldText: 'old-nonexistent-marker', newText: 'x' }],
    currentContent: patchedCode,
    nextContent: 'x',
  });
  assert.equal(staleAttempt.ok, false);
  assert.equal(staleAttempt.reason, 'PATCH_SEARCH_NOT_FOUND');
});

// ---------------------------------------------------------------------------
// 5. wrap / full rewrite
// ---------------------------------------------------------------------------

await check('5. wrap 与 full 改写均走 replaceEntityBehavior，且沿用 saveOpts', async () => {
  const { host, store, entityId } = makeHost();
  const spec = createMcVfsMountSpec(host);
  const access = mainAccess(entityId);

  // wrap 合成全文（overlayKind: 'wrap'）
  const composed = `${BUILTIN_LOOK}\nconst __wrapMarker = 'wrapped';\n`;
  store.setBehavior('look_around', {
    source: 'custom',
    overlayKind: 'wrap',
    version: 1,
    code: composed,
  });

  const newComposed = composed.replace("const __wrapMarker = 'wrapped';", "const __wrapMarker = 'rewrapped';");
  const res = await spec.edit(access, 'behaviors/look_around.js', {
    edits: [{ oldText: "const __wrapMarker = 'wrapped';", newText: "const __wrapMarker = 'rewrapped';" }],
    currentContent: composed,
    nextContent: newComposed,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  const call = store.calls.filter((c) => c.method === 'replaceEntityBehavior').at(-1);
  assert.ok(call !== undefined, 'wrap 改写必须走 replaceEntityBehavior');
  assert.equal(call.code, newComposed);
  assert.deepEqual(call.opts, { activate: true, createdBy: 'main' });
  // wrap 整份替换会退化为 full，必须在结果里显式告知（否则会静默丢掉自动 rebase 能力）
  assert.equal(res.result.overlayKindChanged, 'wrap->full');
  assert.match(String(res.result.warning), /rebase/);

  // full 覆盖层再改一次不应重复报警
  store.setBehavior('look_around', { overlayKind: 'full', code: newComposed });
  const secondFull = await spec.edit(access, 'behaviors/look_around.js', {
    edits: [{ oldText: "const __wrapMarker = 'rewrapped';", newText: "const __wrapMarker = 'again';" }],
    currentContent: newComposed,
    nextContent: newComposed.replace("const __wrapMarker = 'rewrapped';", "const __wrapMarker = 'again';"),
  });
  assert.equal(secondFull.ok, true, JSON.stringify(secondFull));
  assert.equal(secondFull.result.overlayKindChanged, undefined, 'full 改写不应再报 wrap 降级');

  // builtin 行为走 patch（保持 overlayKind: 'patch' 与自动 rebase 能力）
  store.setBehavior('follow_player', {
    source: 'builtin',
    overlayKind: undefined,
    version: 0,
    patchEdits: undefined,
    code: BUILTIN_FOLLOW,
  });
  const builtinEdit = await spec.edit(access, 'behaviors/follow_player.js', {
    edits: [{ oldText: 'await api.sense.vitals();', newText: 'await api.sense.observe({});' }],
    currentContent: BUILTIN_FOLLOW,
    nextContent: BUILTIN_FOLLOW.replace('await api.sense.vitals();', 'await api.sense.observe({});'),
  });
  assert.equal(builtinEdit.ok, true, JSON.stringify(builtinEdit));
  const builtinCall = store.calls.filter((c) => c.method === 'patchEntityBehavior').at(-1);
  assert.ok(builtinCall !== undefined, 'builtin 行为改写必须走 patchEntityBehavior');
});

// ---------------------------------------------------------------------------
// 6. Reflection candidate isolation
// ---------------------------------------------------------------------------

await check('6. reflection 写 behaviors 只存候选版（activate:false / createdBy:reflection / requireBuiltin）', async () => {
  const { host, store, entityId } = makeHost();
  const spec = createMcVfsMountSpec(host);
  const access = reflAccess(entityId);

  const res = await spec.edit(access, 'behaviors/look_around.js', {
    edits: [{ oldText: 'await api.sense.observe({});', newText: 'await api.sense.vitals();' }],
    currentContent: BUILTIN_LOOK,
    nextContent: BUILTIN_LOOK.replace('await api.sense.observe({});', 'await api.sense.vitals();'),
    note: '反思候选补丁',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  const call = store.calls.filter((c) => c.method === 'patchEntityBehavior').at(-1);
  assert.ok(call !== undefined);
  assert.deepEqual(call.opts, { activate: false, createdBy: 'reflection', requireBuiltin: true });

  // 禁止虚构非内置行为：reflection 的 replace 带 requireBuiltin，宿主会拒
  const fabricated = await spec.edit(access, 'behaviors/brand_new.js', {
    edits: [{ oldText: 'x', newText: 'y' }],
    currentContent: 'x',
    nextContent: 'y',
  });
  assert.equal(fabricated.ok, false, '不存在的内置行为不得被 reflection 新建');
  assert.equal(fabricated.reason, 'not-found');
});

// ---------------------------------------------------------------------------
// 7. Loop isolation for tactics
// ---------------------------------------------------------------------------

await check('7. main 禁改 tactics/，reflection 写回强制走 proposeEntityTactic 与冒烟登记', async () => {
  const { host, store, entityId } = makeHost();
  const spec = createMcVfsMountSpec(host);
  store.addTactic(makeTactic('tactic_zombie', { summary: '面对单只僵尸直接近身平砍。' }));

  const readMetaCheck = await spec.read(reflAccess(entityId), 'tactics/combat_engage/tactic_zombie.js');
  assert.equal(readMetaCheck.meta.summary, '面对单只僵尸直接近身平砍。');

  // reflection 对 combat_assist 槽位也开放读写且保留 summary
  store.addTactic(makeTactic('assist_shield', {
    slot: 'combat_assist',
    summary: '遭袭时先举盾挡一下再近战反击。',
    code: 'export async function assist(api) { await api.actions.shieldControl({ active: true }); return { ok: true }; }',
  }));
  const assistList = await spec.list(reflAccess(entityId), 'tactics/combat_assist');
  assert.equal(assistList.some((e) => e.path === 'tactics/combat_assist/assist_shield.js'), true);

  const mainEdit = await spec.edit(mainAccess(entityId), 'tactics/combat_engage/tactic_zombie.js', {
    edits: [{ oldText: 'meleeAttack', newText: 'aimAt' }],
    currentContent: 'meleeAttack',
    nextContent: 'aimAt',
  });
  assert.equal(mainEdit.ok, false);
  assert.equal(mainEdit.reason, 'forbidden-in-main-loop');
  assert.equal(
    store.calls.filter((c) => c.method === 'proposeEntityTactic').length,
    0,
    'main 循环不得触达 proposeEntityTactic',
  );

  // reflection：写回必须经 proposeEntityTactic（含冒烟 + minTrials）
  const okEdit = await spec.edit(reflAccess(entityId), 'tactics/combat_engage/tactic_zombie.js', {
    edits: [{ oldText: 'meleeAttack', newText: 'aimAt' }],
    currentContent: "export async function engage(api) { await api.actions.meleeAttack({ handle: '1' }); return { ok: true }; }",
    nextContent: "export async function engage(api) { await api.actions.aimAt({ handle: '1' }); return { ok: true }; }",
    note: '换成瞄准后再打',
  });
  assert.equal(okEdit.ok, true, JSON.stringify(okEdit));
  assert.equal(okEdit.result.smokeTestPassed, true);
  assert.equal(okEdit.result.minTrials, 10);
  const proposeCall = store.calls.filter((c) => c.method === 'proposeEntityTactic').at(-1);
  assert.ok(proposeCall !== undefined);
  assert.equal(proposeCall.input.expId, 'tactic_zombie');
  assert.equal(proposeCall.input.slot, 'combat_engage');
  assert.equal(proposeCall.input.rationale, '换成瞄准后再打');
  assert.ok(proposeCall.input.code.includes('aimAt'));
  assert.equal(store.tactics.get('tactic_zombie').code.includes('aimAt'), true);

  // 冒烟失败必须整体拒绝，且不得写入
  const failing = makeHost({ failSmoke: true });
  failing.store.addTactic(makeTactic('tactic_fail'));
  const failSpec = createMcVfsMountSpec(failing.host);
  const failRes = await failSpec.edit(
    reflAccess(failing.entityId),
    'tactics/combat_engage/tactic_fail.js',
    {
      edits: [{ oldText: 'meleeAttack', newText: 'aimAt' }],
      currentContent: 'meleeAttack',
      nextContent: 'aimAt',
    },
  );
  assert.equal(failRes.ok, false);
  assert.equal(failRes.reason, 'smoke test failed');
  assert.equal(failing.store.tactics.get('tactic_fail').code.includes('aimAt'), false);

  // 槽位不一致：路径槽位与战术 slot 不符必须拒绝（slot-mismatch 判定在 isBaselineTactic 之前）
  store.addTactic(
    makeTactic('baseline_engage', {
      slot: 'combat_engage',
      status: 'baseline',
      code: 'export async function engage(api) { return { ok: true }; }',
    }),
  );
  const mismatched = await spec.edit(reflAccess(entityId), 'tactics/encounter_reaction/baseline_engage.js', {
    edits: [{ oldText: 'engage', newText: 'x' }],
    currentContent: 'engage',
    nextContent: 'x',
  });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.reason, 'slot-mismatch');

  // 路径指向根本不存在的战术 → not-found（与槽位不符区分开）
  const missingTactic = await spec.edit(reflAccess(entityId), 'tactics/combat_engage/no_such_tactic.js', {
    edits: [{ oldText: 'a', newText: 'b' }],
    currentContent: 'a',
    nextContent: 'b',
  });
  assert.equal(missingTactic.ok, false);
  assert.equal(missingTactic.reason, 'not-found');
});

// ---------------------------------------------------------------------------
// 7b. listSearchableFiles prefix semantics (fs_grep routing)
// ---------------------------------------------------------------------------

await check('7b. listSearchableFiles 支持单文件/版本文件/目录前缀，且不做裸字符串前缀匹配', async () => {
  const { host, store, entityId } = makeHost();
  const spec = createMcVfsMountSpec(host);
  const access = mainAccess(entityId);

  store.addTactic(makeTactic('tactic_a', { slot: 'combat_engage' }));
  store.addTactic(makeTactic('tactic_b', { slot: 'encounter_reaction' }));

  const paths = async (prefix) =>
    (await spec.listSearchableFiles(access, prefix)).map((f) => f.path).sort();

  // 挂载根：全部可搜索文件
  assert.deepEqual(await paths(''), [
    'behaviors/follow_player.js',
    'behaviors/look_around.js',
    'docs/behavior-api.md',
    'tactics/combat_engage/tactic_a.js',
    'tactics/encounter_reaction/tactic_b.js',
  ]);

  // 目录前缀
  assert.deepEqual(await paths('behaviors'), [
    'behaviors/follow_player.js',
    'behaviors/look_around.js',
  ]);
  assert.deepEqual(await paths('docs'), ['docs/behavior-api.md']);
  assert.deepEqual(await paths('tactics/combat_engage'), ['tactics/combat_engage/tactic_a.js']);

  // 单文件前缀（这是 fs_grep path 传单个文件的真实形态，曾被漏判成 0 命中）
  assert.deepEqual(await paths('behaviors/look_around.js'), ['behaviors/look_around.js']);
  assert.deepEqual(await paths('docs/behavior-api.md'), ['docs/behavior-api.md']);
  assert.deepEqual(await paths('tactics/combat_engage/tactic_a.js'), [
    'tactics/combat_engage/tactic_a.js',
  ]);

  // 裸 startsWith 会误命中：`tactics/combat` 不得返回 combat_engage 下的文件
  assert.deepEqual(await paths('tactics/combat'), []);
  assert.deepEqual(await paths('behaviors/look'), []);
  assert.deepEqual(await paths('behav'), []);

  // 目录自身也支持带尾分隔符的写法
  assert.deepEqual(await paths('behaviors/'), [
    'behaviors/follow_player.js',
    'behaviors/look_around.js',
  ]);

  // 常规目录/全量 grep 只枚举线上生效版，不把 `@v*` 历史副本混入噪声；
  // 显式按 `behaviors/<name>@v<N>.js` 或 `@v0.js` 路径才可单独检索。
  store.setBehavior('look_around', {
    version: 2,
    storedVersions: [
      { version: 1, overlayKind: 'full', savedAt: '2026-12-01', active: false },
      { version: 2, overlayKind: 'full', savedAt: '2026-12-02', active: true },
    ],
    history: [
      {
        name: 'look_around',
        source: 'custom',
        overlayKind: 'full',
        version: 1,
        code: 'export async function run() { return { ok: true, tag: \'v1\' }; }',
        meta: { name: 'look_around', description: 'v1', params: {} },
      },
      {
        name: 'look_around',
        source: 'custom',
        overlayKind: 'full',
        version: 2,
        code: 'export async function run() { return { ok: true, tag: \'v2\' }; }',
        meta: { name: 'look_around', description: 'v2', params: {} },
      },
    ],
  });
  assert.deepEqual(await paths('behaviors/look_around@v0.js'), ['behaviors/look_around@v0.js']);
  assert.deepEqual(await paths('behaviors/look_around@v1.js'), ['behaviors/look_around@v1.js']);
  assert.deepEqual(await paths('behaviors/look_around@v2.js'), ['behaviors/look_around@v2.js']);
  assert.deepEqual(await paths('behaviors'), [
    'behaviors/follow_player.js',
    'behaviors/look_around.js',
  ]);
  assert.deepEqual(await paths(''), [
    'behaviors/follow_player.js',
    'behaviors/look_around.js',
    'docs/behavior-api.md',
    'tactics/combat_engage/tactic_a.js',
    'tactics/encounter_reaction/tactic_b.js',
  ]);

  // 非法行为名不得抛错，一律按「不存在」处理
  for (const bad of [
    'behaviors/Look.js',
    'behaviors/look_around@vX.js',
    'behaviors/look_around@v.js',
    'behaviors/9bad.js',
    'behaviors/a@v1@v2.js',
  ]) {
    await assert.doesNotReject(async () => {
      assert.equal(await spec.read(access, bad), null, `${bad} 不应读到内容`);
      assert.deepEqual(await spec.listSearchableFiles(access, bad), [], `${bad} 不应可 grep`);
    }, `${bad} 不得抛异常`);
  }
});

// ---------------------------------------------------------------------------
// 8. Halt / ENTITY_HALTED write interception
// ---------------------------------------------------------------------------

await check('8. haltAll / ENTITY_HALTED 写拦截透传给 fs_edit 结果', async () => {
  const { host, store, entityId } = makeHost();
  const spec = createMcVfsMountSpec(host);
  const access = mainAccess(entityId);

  store.blockWrites('ENTITY_HALTED');

  const blocked = await spec.edit(access, 'behaviors/look_around.js', {
    edits: [{ oldText: 'await api.sense.observe({});', newText: 'await api.sense.vitals();' }],
    currentContent: BUILTIN_LOOK,
    nextContent: BUILTIN_LOOK.replace('await api.sense.observe({});', 'await api.sense.vitals();'),
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'ENTITY_HALTED');
  assert.equal(blocked.diagnostics[0].code, 'ENTITY_HALTED');

  store.addTactic(
    makeTactic('tactic_x', {
      slot: 'combat_engage',
      code: 'export async function engage() { return { a: 1 }; }\n',
    }),
  );
  const blockedTactic = await spec.edit(reflAccess(entityId), 'tactics/combat_engage/tactic_x.js', {
    edits: [{ oldText: 'a: 1', newText: 'a: 2' }],
    currentContent: 'export async function engage() { return { a: 1 }; }\n',
    nextContent: 'export async function engage() { return { a: 2 }; }\n',
  });
  assert.equal(blockedTactic.ok, false, '急停期间战术写入同样被拒');
  assert.equal(blockedTactic.reason, 'ENTITY_HALTED');
  assert.equal(blockedTactic.diagnostics[0].code, 'ENTITY_HALTED');

  store.unblockWrites();
  const recovered = await spec.edit(access, 'behaviors/look_around.js', {
    edits: [{ oldText: 'await api.sense.observe({});', newText: 'await api.sense.vitals();' }],
    currentContent: BUILTIN_LOOK,
    nextContent: BUILTIN_LOOK.replace('await api.sense.observe({});', 'await api.sense.vitals();'),
  });
  assert.equal(recovered.ok, true, '解除急停后写入恢复');
});

// ---------------------------------------------------------------------------
// 9. > 32 KiB / > 52 KiB end-to-end through the real sandbox
// ---------------------------------------------------------------------------

await check('9. > 32 KiB / > 52 KiB 脚本经真实 Worker 沙箱端到端加载（无体积上限）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mc35-vfs-'));
  try {
    const { BehaviorScriptStore, WorkerScriptRunner } = await import('../dist/sandbox/index.js');
    const runner = new WorkerScriptRunner();
    const scriptStore = new BehaviorScriptStore({ dataDir: dir, validator: runner });

    // 32 KiB+：填充一大段注释与一个真实可执行函数
    const big32 =
      `export const meta = { name: 'big32', description: 'large but executable', params: {} };\n` +
      `export async function run(api) { api.log('big32-ran'); return { ok: true, size: ${'3'.repeat(1)} }; }\n` +
      `// ${'a'.repeat(33 * 1024)}\n`;
    assert.ok(Buffer.byteLength(big32, 'utf8') > 32 * 1024);

    // 静态校验默认不限制体积
    const { validateScriptStatic } = await import('../dist/sandbox/index.js');
    const staticOk = validateScriptStatic(big32);
    assert.equal(
      staticOk.ok === false
        ? staticOk.diagnostics.some((d) => d.code === 'SCRIPT_TOO_LARGE')
        : false,
      false,
      '默认不得因体积拒绝',
    );

    // 真实 Worker 试加载通过
    const validated = await runner.validateScript(big32);
    assert.equal(validated.ok, true, `> 32 KiB 脚本必须通过 Worker 试加载：${JSON.stringify(validated).slice(0, 300)}`);

    // 52 KiB+：经 script-store replace / wrap / patch 都默认放行
    const big52 =
      `export const meta = { name: 'big52', description: 'very large but executable', params: {} };\n` +
      `export async function run(api) { return { ok: true }; }\n` +
      `// ${'b'.repeat(53 * 1024)}\n`;
    assert.ok(Buffer.byteLength(big52, 'utf8') > 52 * 1024);

    const stored = await scriptStore.replace('ent-mc35', 'big52', big52, 'large script');
    assert.equal(stored.ok, true, `> 52 KiB 脚本必须能落盘：${JSON.stringify(stored).slice(0, 300)}`);
    const roundTrip = await scriptStore.inspect('ent-mc35', 'big52');
    assert.notEqual(roundTrip, null);
    assert.equal(Buffer.byteLength(roundTrip.code, 'utf8'), Buffer.byteLength(big52, 'utf8'));

    const bigPatchText = `/* ${'p'.repeat(40 * 1024)} */ await api.sense.vitals();`;
    const bigPatchedOk = await scriptStore.patch('ent-mc35', 'follow_player', [
      { search: 'await api.sense.vitals();', replace: bigPatchText },
    ]);
    assert.equal(bigPatchedOk.ok, true, `默认不限体积时大补丁应放行：${JSON.stringify(bigPatchedOk).slice(0, 300)}`);

    const bigWrapCode =
      `export async function wrap(api, params, next) {\n` +
      `  // ${'w'.repeat(40 * 1024)}\n` +
      `  return await next(params);\n` +
      `}\n`;
    const bigWrappedOk = await scriptStore.wrap('ent-mc35-wrap', 'follow_player', bigWrapCode);
    assert.equal(bigWrappedOk.ok, true, `默认不限体积时大 wrapper 应放行：${JSON.stringify(bigWrappedOk).slice(0, 300)}`);

    // 统一上限语义：宿主配置了较小的 maxScriptBytes 时，replace / patch / wrap / start 全链路一致拦截
    const tightRunner = new WorkerScriptRunner({ maxScriptBytes: 512 });
    const tightStore = new BehaviorScriptStore({ dataDir: dir, validator: tightRunner });
    const rejectBig = await tightStore.replace('ent-tight', 'follow_player', big32, 'too big');
    assert.equal(rejectBig.ok, false, '宿主正数上限必须拦截 replace');
    assert.equal(
      rejectBig.diagnostics?.some((d) => d.code === 'SCRIPT_TOO_LARGE'),
      true,
      'replace 拦截原因必须是 SCRIPT_TOO_LARGE',
    );
    const rejectPatch = await tightStore.patch('ent-tight', 'follow_player', [
      { search: 'await api.sense.vitals();', replace: 'await api.sense.observe({});' },
    ]);
    assert.equal(rejectPatch.ok, false, '宿主正数上限必须同样拦截超限 patch 产物');
    assert.equal(
      rejectPatch.diagnostics?.some((d) => d.code === 'SCRIPT_TOO_LARGE'),
      true,
      'patch 拦截原因必须是 SCRIPT_TOO_LARGE',
    );
    const rejectWrap = await tightStore.wrap('ent-tight-w', 'follow_player', 'export async function wrap(api, p, next) { return await next(p); }');
    assert.equal(rejectWrap.ok, false, '宿主正数上限必须同样拦截超限 wrap 产物');
    assert.equal(
      rejectWrap.diagnostics?.some((d) => d.code === 'SCRIPT_TOO_LARGE'),
      true,
      'wrap 拦截原因必须是 SCRIPT_TOO_LARGE',
    );
    const dummyBridge = { sense: {}, actions: {}, checkAllowed: () => ({ ok: true }) };
    const rejectStart = await tightRunner.start(big32, {}, dummyBridge).done;
    assert.equal(rejectStart.status, 'validation-failed');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 10. registerMcVfsMount reload/dispose, invalid tactic paths, docs list, isolation
// ---------------------------------------------------------------------------

await check('10. registerMcVfsMount 热重载无冲突、非法战术路径拦截、docs 单文件 list 与二次访问控制隔离', async () => {
  // 10a. registerMcVfsMount with real Cordis Context: sync disposer allows immediate reload
  const mounted = new Map();
  const vfsService = {
    mount(spec) {
      if (mounted.has(spec.mountPath)) {
        throw new Error(`Duplicate VFS mount: ${spec.mountPath}`);
      }
      mounted.set(spec.mountPath, spec);
      return () => {
        mounted.delete(spec.mountPath);
      };
    },
  };
  const ctx = new Context();
  ctx.provide('vfs', vfsService);

  const { host, entityId } = makeHost();
  const off1 = registerMcVfsMount(ctx, host);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(mounted.has(MC_VFS_MOUNT_PATH), true, '第一次挂载必须注册 /minecraft');

  // Calling off1() synchronously unmounts before async fiber disposal completes,
  // so immediate reload registerMcVfsMount() never collides with stale mount.
  off1();
  assert.equal(mounted.has(MC_VFS_MOUNT_PATH), false, 'disposer 必须同步卸载 /minecraft');
  const off2 = registerMcVfsMount(ctx, host);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(mounted.has(MC_VFS_MOUNT_PATH), true, '紧接热重载必须无冲突挂载成功');
  off2();
  await ctx.fiber.dispose();

  // Throwing ctx.vfs getter with reflect.get must degrade gracefully to no-op mount
  const proxyLikeCtx = {
    reflect: { get: () => undefined },
    get vfs() {
      throw new Error('cannot get property "vfs" without inject');
    },
  };
  assert.doesNotThrow(() => {
    const offProxy = registerMcVfsMount(proxyLikeCtx, host);
    offProxy();
  });

  // 10b. docs single-file list & invalid tactic paths
  const spec = createMcVfsMountSpec(host);
  const docsSingle = await spec.list(mainAccess(entityId), MC_VFS_DOCS_FILE);
  assert.equal(docsSingle.length, 1);
  assert.equal(docsSingle[0].path, MC_VFS_DOCS_FILE);
  assert.equal(docsSingle[0].readonly, true);

  for (const badTactic of [
    'tactics/bad_slot/tactic_a.js',
    'tactics/combat_engage/..js',
    'tactics/combat_engage/../escape.js',
    'tactics/combat_engage/bad*name.js',
  ]) {
    assert.equal(await spec.read(reflAccess(entityId), badTactic), null, `${badTactic} read 必须返回 null`);
    const ed = await spec.edit(reflAccess(entityId), badTactic, {
      edits: [{ oldText: 'a', newText: 'b' }],
      currentContent: 'a',
      nextContent: 'b',
    });
    assert.equal(ed.ok, false, `${badTactic} edit 必须拒绝`);
    assert.equal(ed.reason, 'readonly-path');
  }

  // 10c. Secondary hasEntityBehaviorAccess checks directly inside spec methods
  const denied = mainAccess('ent-stranger');
  assert.deepEqual(await spec.list(denied, ''), []);
  assert.equal(await spec.read(denied, 'behaviors/look_around.js'), null);
  assert.deepEqual(await spec.listSearchableFiles(denied, ''), []);
  const deniedEdit = await spec.edit(denied, 'behaviors/look_around.js', {
    edits: [{ oldText: 'x', newText: 'y' }],
    currentContent: 'x',
    nextContent: 'y',
  });
  assert.equal(deniedEdit.ok, false);
  assert.equal(deniedEdit.reason, 'access-denied');

  // Non-allowed loopKind must also fail closed across all spec methods
  const foreignLoop = { entityId, loopKind: 'mc-blueprint' };
  assert.equal(await spec.hasAccess(foreignLoop), false);
  assert.deepEqual(await spec.list(foreignLoop, ''), []);
  assert.equal(await spec.read(foreignLoop, 'behaviors/look_around.js'), null);
  assert.deepEqual(await spec.listSearchableFiles(foreignLoop, ''), []);
  const foreignEdit = await spec.edit(foreignLoop, 'behaviors/look_around.js', {
    edits: [{ oldText: 'x', newText: 'y' }],
    currentContent: 'x',
    nextContent: 'y',
  });
  assert.equal(foreignEdit.ok, false);
  assert.equal(foreignEdit.reason, 'access-denied');

  // 10d. createMcRuntimeVfsHost strict entityId check on every method
  const fakeRuntime = {
    entityId: 'ent-owner',
    listBehaviors: async () => [{ name: 'look_around', description: 'd', source: 'builtin', version: 0, params: {}, consecutiveFailures: 0 }],
    inspectBehavior: async () => ({ name: 'look_around', source: 'builtin', version: 0, code: BUILTIN_LOOK, meta: { name: 'look_around', description: 'd', params: {} }, apiReference: '', consecutiveFailures: 0 }),
    patchBehavior: async () => ({ ok: true, name: 'look_around', source: 'custom', version: 1, activated: true }),
    replaceBehavior: async () => ({ ok: true, name: 'look_around', source: 'custom', version: 1, activated: true }),
    listTactics: async () => [makeTactic('t_owner')],
    inspectTactic: async () => makeTactic('t_owner'),
    proposeTactic: async () => ({ ok: true, smokeReport: { ok: true } }),
  };
  const rtHost = createMcRuntimeVfsHost(fakeRuntime);
  assert.equal(rtHost.hasEntityBehaviorAccess('ent-owner'), true);
  assert.equal(rtHost.hasEntityBehaviorAccess('ent-other'), false);
  assert.equal(rtHost.hasEntityBehaviorAccess(''), false);
  assert.equal(rtHost.hasEntityBehaviorAccess('   '), false);
  assert.equal(rtHost.hasEntityBehaviorAccess(null), false);
  assert.equal(createMcRuntimeVfsHost({ ...fakeRuntime, entityId: '   ' }).hasEntityBehaviorAccess('   '), false);
  assert.deepEqual(await rtHost.listEntityBehaviors('ent-other'), []);
  assert.equal(await rtHost.inspectEntityBehavior('ent-other', 'look_around'), null);
  assert.equal((await rtHost.patchEntityBehavior('ent-other', 'look_around', [])).ok, false);
  assert.equal((await rtHost.replaceEntityBehavior('ent-other', 'look_around', '')).ok, false);
  assert.deepEqual(await rtHost.listEntityTactics('ent-other'), []);
  assert.equal(await rtHost.inspectEntityTactic('ent-other', 't_owner'), null);
  assert.equal(
    (await rtHost.proposeEntityTactic('ent-other', {
      slot: 'combat_engage',
      name: 'x',
      matcher: {},
      rationale: 'r',
      code: '',
    })).ok,
    false,
  );

  // 10e. serializeEdit per-(entityId, relPath) concurrency & queue recovery + editTactic diagnostics/note
  let concBehDelay = 25;
  let throwNextPatch = false;
  const { host: concHost, store: concStore, entityId: concEid } = makeHost();
  const basePatch = concHost.patchEntityBehavior;
  concHost.patchEntityBehavior = async (eid, name, edits, note, opts) => {
    await new Promise((r) => setTimeout(r, concBehDelay));
    if (throwNextPatch) {
      throwNextPatch = false;
      throw new Error('transient patch failure');
    }
    return await basePatch(eid, name, edits, note, opts);
  };
  const concSpec = createMcVfsMountSpec(concHost);
  const concMain = mainAccess(concEid);
  concStore.setBehavior('look_around', {
    builtinCode: 'export const meta = { name: "look_around" };\nexport async function run() {\n  const a = 1;\n  const b = 1;\n  const c = 1;\n  return { a, b, c };\n}\n',
    code: 'export const meta = { name: "look_around" };\nexport async function run() {\n  const a = 1;\n  const b = 1;\n  const c = 1;\n  return { a, b, c };\n}\n',
  });
  const [ce1, ce2] = await Promise.all([
    concSpec.edit(concMain, 'behaviors/look_around.js', {
      edits: [{ oldText: 'const a = 1;', newText: 'const a = 2;' }],
      currentContent: '',
      nextContent: '',
    }),
    concSpec.edit(concMain, 'behaviors/look_around.js', {
      edits: [{ oldText: 'const b = 1;', newText: 'const b = 2;' }],
      currentContent: '',
      nextContent: '',
    }),
  ]);
  assert.equal(ce1.ok, true);
  assert.equal(ce2.ok, true);
  const afterConcBeh = await concSpec.read(concMain, 'behaviors/look_around.js');
  assert.equal(afterConcBeh.content.includes('const a = 2;') && afterConcBeh.content.includes('const b = 2;'), true, '并发 behavior 编辑不得丢更新');

  // Queued error must NOT wedge subsequent edits on the same (entityId, relPath)
  throwNextPatch = true;
  await assert.rejects(
    () =>
      concSpec.edit(concMain, 'behaviors/look_around.js', {
        edits: [{ oldText: 'const c = 1;', newText: 'const c = 2;' }],
        currentContent: '',
        nextContent: '',
      }),
    /transient patch failure/,
  );
  const ce3 = await concSpec.edit(concMain, 'behaviors/look_around.js', {
    edits: [{ oldText: 'const c = 1;', newText: 'const c = 3;' }],
    currentContent: '',
    nextContent: '',
  });
  assert.equal(ce3.ok, true, '前一次异常不得卡死后续同路径编辑队列');
  assert.equal((await concSpec.read(concMain, 'behaviors/look_around.js')).content.includes('const c = 3;'), true);

  // Concurrent Promise.allSettled where in-flight predecessor rejects and queued successor must still finish
  throwNextPatch = true;
  concStore.setBehavior('look_around', {
    builtinCode: 'export const meta = { name: "look_around" };\nexport async function run() {\n  const d = 1;\n  return { d };\n}\n',
    code: 'export const meta = { name: "look_around" };\nexport async function run() {\n  const d = 1;\n  return { d };\n}\n',
    source: 'builtin',
    overlayKind: undefined,
    patchEdits: undefined,
  });
  const [rFail, rSucc] = await Promise.allSettled([
    concSpec.edit(concMain, 'behaviors/look_around.js', {
      edits: [{ oldText: 'const d = 1;', newText: 'const d = 2;' }],
      currentContent: '',
      nextContent: '',
    }),
    concSpec.edit(concMain, 'behaviors/look_around.js', {
      edits: [{ oldText: 'const d = 1;', newText: 'const d = 9;' }],
      currentContent: '',
      nextContent: '',
    }),
  ]);
  assert.equal(rFail.status, 'rejected');
  assert.equal(rSucc.status, 'fulfilled');
  assert.equal(rSucc.value.ok, true);
  assert.equal((await concSpec.read(concMain, 'behaviors/look_around.js')).content.includes('const d = 9;'), true);

  // Mid-edit TOCTOU revocation while queued/inspecting prevents host write
  let revoked = false;
  const toctouBase = makeHost();
  let toctouPatchCalls = 0;
  const toctouHost = {
    ...toctouBase.host,
    hasEntityBehaviorAccess: (eid) => !revoked && eid === toctouBase.entityId,
    inspectEntityBehavior: async (eid, name, version) => {
      const res = await toctouBase.host.inspectEntityBehavior(eid, name, version);
      if (revoked === false && version === undefined) revoked = true;
      return res;
    },
    patchEntityBehavior: async (...args) => {
      toctouPatchCalls += 1;
      return await toctouBase.host.patchEntityBehavior(...args);
    },
  };
  const toctouRes = await createMcVfsMountSpec(toctouHost).edit(mainAccess(toctouBase.entityId), 'behaviors/look_around.js', {
    edits: [{ oldText: 'await api.sense.observe({});', newText: 'await api.sense.vitals();' }],
    currentContent: '',
    nextContent: '',
  });
  assert.equal(toctouRes.ok, false);
  assert.equal(toctouRes.reason, 'access-denied');
  assert.equal(toctouPatchCalls, 0, 'inspect 期间权限撤销时不得继续调宿主写方法');

  // Concurrent tactic edits + blank note fallback + multi-diagnostic smoke propagation
  concBehDelay = 20;
  concStore.addTactic(
    makeTactic('tactic_conc', {
      slot: 'combat_engage',
      rationale: 'keep-original-rationale',
      code: 'export async function engage() {\n  const x = 1;\n  const y = 1;\n  return x + y;\n}\n',
    }),
  );
  let returnMultiSmoke = false;
  const basePropose = concHost.proposeEntityTactic;
  concHost.proposeEntityTactic = async (eid, input) => {
    await new Promise((r) => setTimeout(r, 20));
    if (returnMultiSmoke) {
      return {
        ok: false,
        smokeReport: {
          ok: false,
          diagnostics: [
            { code: 'SMOKE_FIRST', message: 'first detail' },
            { code: 'SMOKE_SECOND', message: 'second detail' },
          ],
        },
        error: 'SMOKE_FIRST: first detail; SMOKE_SECOND: second detail',
      };
    }
    return await basePropose(eid, input);
  };
  const concRefl = reflAccess(concEid);
  const [te1, te2] = await Promise.all([
    concSpec.edit(concRefl, 'tactics/combat_engage/tactic_conc.js', {
      edits: [{ oldText: 'const x = 1;', newText: 'const x = 10;' }],
      currentContent: '',
      nextContent: '',
      note: '   \t  ',
    }),
    concSpec.edit(concRefl, 'tactics/combat_engage/tactic_conc.js', {
      edits: [{ oldText: 'const y = 1;', newText: 'const y = 20;' }],
      currentContent: '',
      nextContent: '',
      note: '   ',
    }),
  ]);
  assert.equal(te1.ok, true);
  assert.equal(te2.ok, true);
  assert.equal(concStore.tactics.get('tactic_conc').rationale, 'keep-original-rationale', '空白 note 必须回退保留原 rationale');
  const afterConcTac = await concSpec.read(concRefl, 'tactics/combat_engage/tactic_conc.js');
  assert.equal(afterConcTac.content.includes('const x = 10;') && afterConcTac.content.includes('const y = 20;'), true, '并发 tactic 编辑不得丢更新');

  returnMultiSmoke = true;
  const multiDiagRes = await concSpec.edit(concRefl, 'tactics/combat_engage/tactic_conc.js', {
    edits: [{ oldText: 'const x = 10;', newText: 'const x = 99;' }],
    currentContent: '',
    nextContent: '',
  });
  assert.equal(multiDiagRes.ok, false);
  assert.equal(multiDiagRes.reason, 'SMOKE_FIRST');
  assert.deepEqual(multiDiagRes.diagnostics, [
    { code: 'SMOKE_FIRST', message: 'first detail' },
    { code: 'SMOKE_SECOND', message: 'second detail' },
  ]);
});

console.log(`\nMC35 总结：${checks - failures}/${checks} 通过`);
if (failures > 0) process.exit(1);
