/**
 * T0.3 BehaviorScriptStore 多实体隔离、校验门禁、版本回滚与连续崩溃自动回滚测试。
 *
 * 覆盖：
 *   1. 实体 A 替换 `follow_player` 不影响实体 B（实体 B 仍读到 `builtin`）；
 *   2. 越权/非法脚本在 `replace` 时被拒绝且不修改磁盘文件；
 *   3. 路径穿越型 `entityId` / `name` 被严格正则拒绝；
 *   4. `reset(entityId, 'follow_player', 'previous')` 与 `reset(..., 'builtin')` 精确恢复源码；
 *   5. `recordFailure` 连续 2 次失败自动回滚自定义脚本至 `builtin`（且 `recordSuccess` 清零连续计数）；
 *   6. 跨实例重启重新加载磁盘持久化状态保持一致。
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BehaviorScriptStore } from '../dist/sandbox/index.js';
import { loadBuiltinBehaviors } from '../dist/builtin-behaviors/index.js';

let checks = 0;
let failures = 0;

async function check(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`  FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function makeCustomFollowCode(tag) {
  return `
export const meta = {
  name: 'follow_player',
  description: 'Custom follow implementation (${tag})',
  params: {
    targetName: { type: 'string', required: true },
    distance: { type: 'number', default: 2 },
  },
};

export async function run(api, params) {
  api.log('custom:${tag}');
  return { ok: true, tag: '${tag}', target: params.targetName };
}
`.trimStart();
}

console.log('=== MC 行为脚本多实体存储与回滚测试 ===');

const tempRoot = await mkdtemp(join(tmpdir(), 'wisp-mc-sandbox-store-'));

try {
  const builtins = loadBuiltinBehaviors();
  const builtinFollowCode = builtins.find((b) => b.name === 'follow_player').code;

  const store = new BehaviorScriptStore({ dataDir: tempRoot });

  const codeV1 = makeCustomFollowCode('v1');
  const codeV2 = makeCustomFollowCode('v2');
  const codeV3 = makeCustomFollowCode('v3');

  // ---- 1. 多实体物理隔离 ----
  await check('实体 A 替换 follow_player 不影响实体 B，且文件落盘路径物理隔离', async () => {
    const replaceRes = await store.replace('entity_a', 'follow_player', codeV1, 'initial tweak');
    assert.equal(replaceRes.ok, true, JSON.stringify(replaceRes));
    assert.equal(replaceRes.source, 'custom');
    assert.equal(replaceRes.version, 1);

    const inspectA = await store.inspect('entity_a', 'follow_player');
    assert.ok(inspectA !== null);
    assert.equal(inspectA.source, 'custom');
    assert.equal(inspectA.version, 1);
    assert.equal(inspectA.code, codeV1);
    assert.equal(inspectA.note, 'initial tweak');
    assert.ok(inspectA.apiReference.includes('api.sense.findPlayer'));

    const inspectB = await store.inspect('entity_b', 'follow_player');
    assert.ok(inspectB !== null);
    assert.equal(inspectB.source, 'builtin');
    assert.equal(inspectB.version, 0);
    assert.equal(inspectB.code, builtinFollowCode);

    const listA = await store.list('entity_a');
    const listB = await store.list('entity_b');
    assert.equal(listA.find((x) => x.name === 'follow_player')?.source, 'custom');
    assert.equal(listB.find((x) => x.name === 'follow_player')?.source, 'builtin');

    // 验证物理路径在 <dataDir>/entities/entity_a/mc-behaviors/follow_player.js
    const diskPath = join(tempRoot, 'entities', 'entity_a', 'mc-behaviors', 'follow_player.js');
    const diskContent = await readFile(diskPath, 'utf8');
    assert.equal(diskContent, codeV1);
  });

  // ---- 2. 非法与恶意脚本被 replace 拒绝且不改动磁盘 ----
  await check('恶意或非法脚本在 replace 阶段被拒且不污染磁盘', async () => {
    const malicious = `
      export const meta = { name: 'follow_player', description: 'evil', params: {} };
      export async function run() { process.exit(1); }
    `;
    const r1 = await store.replace('entity_a', 'follow_player', malicious);
    assert.equal(r1.ok, false);
    assert.ok(r1.diagnostics.some((d) => d.code === 'FORBIDDEN_PROCESS'));

    const wrongName = `
      export const meta = { name: 'other_name', description: 'mismatch', params: {} };
      export async function run() { return { ok: true }; }
    `;
    const r2 = await store.replace('entity_a', 'follow_player', wrongName);
    assert.equal(r2.ok, false);
    assert.ok(r2.diagnostics.some((d) => d.code === 'META_NAME_MISMATCH'));

    const missingRun = `
      export const meta = { name: 'follow_player', description: 'broken', params: {} };
    `;
    const r3 = await store.replace('entity_a', 'follow_player', missingRun);
    assert.equal(r3.ok, false);
    assert.ok(r3.diagnostics.some((d) => d.code === 'MISSING_RUN_EXPORT'));

    // 磁盘内容与版本丝毫未变
    const inspectAfter = await store.inspect('entity_a', 'follow_player');
    assert.equal(inspectAfter.version, 1);
    assert.equal(inspectAfter.code, codeV1);

    const dirEntries = await readdir(join(tempRoot, 'entities', 'entity_a', 'mc-behaviors'));
    assert.ok(
      dirEntries.every((f) => !f.includes('.tmp.')),
      `不应残留临时文件：${dirEntries.join(', ')}`,
    );
  });

  // ---- 3. 路径穿越与非法标识符拦截 ----
  await check('路径穿越型 entityId / name 均被严格正则拒绝', async () => {
    const badIds = ['../escape', 'EntityA', 'a/b', 'a\\b', '1starts_digit', '', 'a'.repeat(70)];
    for (const bad of badIds) {
      await assert.rejects(() => store.inspect(bad, 'follow_player'), /Invalid entityId/);
      await assert.rejects(() => store.inspect('entity_a', bad), /Invalid name/);
    }
  });

  // ---- 4. 历史版本快照与 reset('previous') / reset('builtin') ----
  await check("reset('previous') 与 reset('builtin') 精确恢复对应版本源码", async () => {
    // v1 -> v2
    const r2 = await store.replace('entity_a', 'follow_player', codeV2, 'second tweak');
    assert.equal(r2.ok, true);
    assert.equal(r2.version, 2);

    // 验证 .history/follow_player.v1.js 已存档
    const histV1 = await readFile(
      join(tempRoot, 'entities', 'entity_a', 'mc-behaviors', '.history', 'follow_player.v1.js'),
      'utf8',
    );
    assert.equal(histV1, codeV1);

    // reset('previous') -> 回到 v1
    const resetPrev = await store.reset('entity_a', 'follow_player', 'previous');
    assert.equal(resetPrev.ok, true, JSON.stringify(resetPrev));
    assert.equal(resetPrev.restoredSource, 'custom');
    assert.equal(resetPrev.version, 1);

    const inspectAfterPrev = await store.inspect('entity_a', 'follow_player');
    assert.equal(inspectAfterPrev.source, 'custom');
    assert.equal(inspectAfterPrev.version, 1);
    assert.equal(inspectAfterPrev.code, codeV1);

    // reset('builtin') -> 回到内置版本
    const resetBuiltin = await store.reset('entity_a', 'follow_player', 'builtin');
    assert.equal(resetBuiltin.ok, true, JSON.stringify(resetBuiltin));
    assert.equal(resetBuiltin.restoredSource, 'builtin');
    assert.equal(resetBuiltin.version, 0);

    const inspectAfterBuiltin = await store.inspect('entity_a', 'follow_player');
    assert.equal(inspectAfterBuiltin.source, 'builtin');
    assert.equal(inspectAfterBuiltin.version, 0);
    assert.equal(inspectAfterBuiltin.code, builtinFollowCode);
  });

  // ---- 5. 连续 2 次运行时失败自动回滚至 builtin（成功清零连续计数） ----
  await check('自定义脚本连续 2 次 recordFailure 自动回滚至 builtin，recordSuccess 清零连续计数', async () => {
    const r3 = await store.replace('entity_a', 'follow_player', codeV3, 'unstable v3');
    assert.equal(r3.ok, true);
    assert.equal(r3.version, 3);

    // 第 1 次失败：不回滚，计数为 1
    const f1 = await store.recordFailure('entity_a', 'follow_player', 'TypeError: boom 1');
    assert.equal(f1.rolledBack, false);
    assert.equal(f1.consecutiveFailures, 1);
    assert.equal(f1.source, 'custom');

    // 中间成功 1 次：计数清零
    const s1 = await store.recordSuccess('entity_a', 'follow_player');
    assert.equal(s1.consecutiveFailures, 0);
    assert.equal(s1.source, 'custom');

    // 再次第 1 次失败：计数重新变为 1，不回滚
    const f2 = await store.recordFailure('entity_a', 'follow_player', 'Timeout after 5000ms');
    assert.equal(f2.rolledBack, false);
    assert.equal(f2.consecutiveFailures, 1);
    assert.equal(f2.source, 'custom');

    // 连续第 2 次失败：立即自动回滚至 builtin
    const f3 = await store.recordFailure('entity_a', 'follow_player', 'ReferenceError: crash 2');
    assert.equal(f3.rolledBack, true);
    assert.equal(f3.source, 'builtin');
    assert.equal(f3.restoredSource, 'builtin');
    assert.equal(f3.restoredVersion, 0);
    assert.ok(typeof f3.reason === 'string' && f3.reason.includes('2 consecutive failures'));

    const inspectRolledBack = await store.inspect('entity_a', 'follow_player');
    assert.equal(inspectRolledBack.source, 'builtin');
    assert.equal(inspectRolledBack.version, 0);
    assert.equal(inspectRolledBack.code, builtinFollowCode);
    assert.equal(inspectRolledBack.consecutiveFailures, 0);

    // 故障版本 v3 应已被归档在 .history/
    const archivedV3 = await readFile(
      join(tempRoot, 'entities', 'entity_a', 'mc-behaviors', '.history', 'follow_player.v3.js'),
      'utf8',
    );
    assert.equal(archivedV3, codeV3);
  });

  // ---- 6. 跨 Store 实例持久化一致性 ----
  await check('新建 BehaviorScriptStore 实例可准确恢复磁盘上已持久化的自定义版本', async () => {
    const customMine = `
export const meta = {
  name: 'mine_visible_block',
  description: 'Custom miner for entity_c',
  params: { blockName: { type: 'string', default: 'iron_ore' } },
};
export async function run(api, params) {
  return { ok: true, target: params.blockName };
}
`.trimStart();

    const r = await store.replace('entity_c', 'mine_visible_block', customMine, 'prefer iron');
    assert.equal(r.ok, true);
    assert.equal(r.version, 1);

    const freshStore = new BehaviorScriptStore({ dataDir: tempRoot });
    const inspected = await freshStore.inspect('entity_c', 'mine_visible_block');
    assert.ok(inspected !== null);
    assert.equal(inspected.source, 'custom');
    assert.equal(inspected.version, 1);
    assert.equal(inspected.code, customMine);
    assert.equal(inspected.note, 'prefer iron');
  });

  // ---- 7. F17 版本号校验：过期版本的 recordFailure / recordSuccess 不得污染新版本 ----
  await check('F17 recordFailure / recordSuccess 带 expectedVersion 时忽略过期版本结算，不误回滚或不误清零新版本', async () => {
    const r1 = await store.replace('entity_d', 'follow_player', codeV1, 'v1');
    assert.equal(r1.ok, true);
    assert.equal(r1.version, 1);

    const r2 = await store.replace('entity_d', 'follow_player', codeV2, 'v2-fixed');
    assert.equal(r2.ok, true);
    assert.equal(r2.version, 2);

    // 连续两次来自过期 v1 的失败结算，均应被忽略，不得累加 v2 的失败计数或触发回滚
    const staleF1 = await store.recordFailure('entity_d', 'follow_player', 'stale v1 crash 1', 1);
    assert.equal(staleF1.rolledBack, false);
    assert.equal(staleF1.consecutiveFailures, 0);
    assert.equal(staleF1.source, 'custom');

    const staleF2 = await store.recordFailure('entity_d', 'follow_player', 'stale v1 crash 2', 1);
    assert.equal(staleF2.rolledBack, false);
    assert.equal(staleF2.consecutiveFailures, 0);
    assert.equal(staleF2.source, 'custom');

    const inspectStillV2 = await store.inspect('entity_d', 'follow_player');
    assert.equal(inspectStillV2.source, 'custom');
    assert.equal(inspectStillV2.version, 2);
    assert.equal(inspectStillV2.consecutiveFailures, 0);

    // v2 真实失败 1 次后，过期 v1 的 recordSuccess 不得误清零 v2 的失败计数
    const realF1 = await store.recordFailure('entity_d', 'follow_player', 'v2 crash 1', 2);
    assert.equal(realF1.rolledBack, false);
    assert.equal(realF1.consecutiveFailures, 1);

    const staleS1 = await store.recordSuccess('entity_d', 'follow_player', 1);
    assert.equal(staleS1.consecutiveFailures, 1);

    // v2 第二次真实失败立即回滚至 builtin
    const realF2 = await store.recordFailure('entity_d', 'follow_player', 'v2 crash 2', 2);
    assert.equal(realF2.rolledBack, true);
    assert.equal(realF2.restoredSource, 'builtin');
    assert.equal(realF2.restoredVersion, 0);
  });
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}

console.log('');
if (failures > 0) {
  console.error(`FAIL ${failures} / ${checks}`);
  process.exit(1);
}
console.log(`PASS ${checks}`);
