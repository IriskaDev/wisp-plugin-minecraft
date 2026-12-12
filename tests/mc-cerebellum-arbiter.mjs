/**
 * Cerebellum v2 Layer 5 · 分层资源仲裁器、可挂起槽位注册表与 ReflexEngine 护栏单元测试。
 *
 * 覆盖：
 *   1. `ResourceArbiter` 三类互斥资源（`movement` / `hands` / `view`）单一租约裁决与并发释放幂等
 *   2. 非抢占叠加请求（`preemptive === false` 或 `layer === 'overlay'`）不打断既有租约且冲突礼貌拒绝
 *   3. `minDwellMs` 滞回保护防高频切换，以及 `escape` / `reflex` 穿破常规滞回
 *   4. 高优抢占保留进度挂起（`onSuspend`）与释放后按优先级队列恢复（`onResume`）+ 防饥饿 + 并发抢占安全
 *   5. `SuspendableSlotRegistry` 状态机（`active -> suspended -> active/stopped`）与并发幂等安全
 *   6. `ReflexEngine` `oneShot: true` 通道解除后 `exitHoldMs` 真实生效（同时保留 AC-1e 持续威胁重触发）
 *   7. `on-drowning` 通道配置（`fallback: 'surface-water'`, `cooldownMs: 2000`）与 `mcDefaultReflexPolicy` 校验
 */

import assert from 'node:assert/strict';

import {
  ResourceArbiter,
  SuspendableSlotRegistry,
  compareArbiterPrecedence,
  slotLeaseCallbacks,
} from '../dist/cerebellum/arbiter/index.js';
import {
  McReflexChannels,
  mcDefaultReflexPolicy,
  mcReflexCandidates,
  mcReflexChannels,
  validateMcPolicy,
} from '../dist/reflex/channels.js';
import { ReflexEngine } from '../dist/reflex/engine.js';

let total = 0;
let passed = 0;
const failures = [];

async function test(title, fn) {
  total += 1;
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${title}`);
  } catch (err) {
    failures.push({ title, err });
    console.error(`FAIL  ${title}`);
    console.error(err);
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ============================================================
// 1. 资源互斥与非抢占 overlay
// ============================================================
await test('ResourceArbiter：三类资源互斥裁决、独立资源并行、与无效请求校验', async () => {
  let now = 1000;
  const arbiter = new ResourceArbiter({ now: () => now });

  const badEmpty = await arbiter.acquire({
    ownerId: 'empty',
    layer: 'mode',
    priority: 10,
    resources: [],
    preemptive: false,
    reason: 'noop',
  });
  assert.equal(badEmpty.granted, false);
  assert.equal(badEmpty.reason, 'empty-resources');

  const modeLeaseRes = await arbiter.acquire({
    ownerId: 'mode:accompany',
    layer: 'mode',
    priority: 10,
    resources: ['movement', 'view', 'movement'],
    preemptive: false,
    reason: 'accompany',
  });
  assert.equal(modeLeaseRes.granted, true);
  assert.deepEqual(modeLeaseRes.lease.resources, ['movement', 'view']);
  assert.equal(modeLeaseRes.lease.isActive(), true);
  assert.equal(arbiter.isResourceFree('movement'), false);
  assert.equal(arbiter.isResourceFree('view'), false);
  assert.equal(arbiter.isResourceFree('hands'), true);

  // 同资源非抢占竞争被拒绝，且不破坏原租约
  const conflictRes = await arbiter.acquire({
    ownerId: 'task:gather',
    layer: 'task',
    priority: 50,
    resources: ['hands', 'movement'],
    preemptive: false,
    reason: 'non-preemptive-conflict',
  });
  assert.equal(conflictRes.granted, false);
  assert.match(conflictRes.reason, /^resource-busy:movement:mode:accompany$/);
  assert.equal(conflictRes.blockedBy?.resource, 'movement');
  assert.equal(arbiter.isResourceFree('hands'), true, '全有或全无：冲突失败不得泄漏占用 hands');
  assert.equal(modeLeaseRes.lease.isActive(), true);

  // 释放幂等（含并发重复 release）
  await Promise.all([modeLeaseRes.lease.release(), modeLeaseRes.lease.release()]);
  assert.equal(modeLeaseRes.lease.isActive(), false);
  assert.equal(arbiter.activeLeases().length, 0);
});

await test('ResourceArbiter：非抢占 overlay（自动进食）只占 hands 不打断 movement/mode，冲突时礼貌拒绝', async () => {
  let now = 2000;
  const arbiter = new ResourceArbiter({ now: () => now });
  let modeSuspended = 0;

  const modeRes = await arbiter.acquire({
    ownerId: 'mode:accompany',
    layer: 'mode',
    priority: 10,
    resources: ['movement', 'view'],
    preemptive: false,
    reason: 'accompany',
    onSuspend: () => {
      modeSuspended += 1;
    },
    onResume: () => {},
  });
  assert.equal(modeRes.granted, true);

  // overlay 只申请 hands：与 mode 的 movement/view 正交，应成功叠加且不打断 mode
  const handRes = await arbiter.acquire({
    ownerId: 'overlay:gesture',
    layer: 'overlay',
    priority: 5,
    resources: ['hands'],
    preemptive: false,
    reason: 'gesture',
  });
  assert.equal(handRes.granted, true);
  assert.equal(modeSuspended, 0);
  assert.equal(modeRes.lease.isActive(), true);
  assert.equal(handRes.lease.isActive(), true);
  assert.equal(arbiter.activeLease('hands')?.ownerId, 'overlay:gesture');
  assert.equal(arbiter.activeLease('movement')?.ownerId, 'mode:accompany');

  await handRes.lease.release();
  await modeRes.lease.release();

  // 当 task 占用 movement + hands 时，即使 overlay 误传 preemptive: true 且高 numeric priority，也必须礼貌拒绝不打断
  const mineRes = await arbiter.acquire({
    ownerId: 'task:mine',
    layer: 'task',
    priority: 20,
    resources: ['movement', 'hands'],
    preemptive: false,
    reason: 'mining',
    onSuspend: () => {
      modeSuspended += 1;
    },
  });
  assert.equal(mineRes.granted, true);

  const handConflict = await arbiter.acquire({
    ownerId: 'overlay:gesture',
    layer: 'overlay',
    priority: 999,
    resources: ['hands'],
    preemptive: true,
    reason: 'gesture-conflict',
  });
  assert.equal(handConflict.granted, false);
  assert.match(handConflict.reason, /^resource-busy:hands:task:mine$/);
  assert.equal(modeSuspended, 0);
  assert.equal(mineRes.lease.isActive(), true);

  await mineRes.lease.release();
});

// ============================================================
// 2. minDwellMs 滞回保护与 escape/reflex 穿破滞回
// ============================================================
await test('ResourceArbiter：minDwellMs 滞回阻止高频切换，escape/reflex 可穿破滞回且恢复后重新受滞回保护', async () => {
  let now = 10_000;
  const arbiter = new ResourceArbiter({ now: () => now });
  const events = [];

  const modeRes = await arbiter.acquire({
    ownerId: 'mode:forage',
    layer: 'mode',
    priority: 10,
    resources: ['movement', 'hands'],
    preemptive: false,
    minDwellMs: 800,
    reason: 'forage',
    onSuspend: (byOwner, byLayer) => {
      events.push(`suspend:${byLayer}:${byOwner}`);
    },
    onResume: () => {
      events.push('resume:mode:forage');
    },
  });
  assert.equal(modeRes.granted, true);

  // 10_300ms（已驻留 300 < 800ms）：普通 combat/task 必须被 minDwellMs 滞回拦截
  now = 10_300;
  const blockedCombat = await arbiter.acquire({
    ownerId: 'combat:self-defense',
    layer: 'combat',
    priority: 50,
    resources: ['movement', 'hands'],
    preemptive: true,
    reason: 'hit-by-zombie',
  });
  assert.equal(blockedCombat.granted, false);
  assert.match(blockedCombat.reason, /^hysteresis-dwell:movement:500ms$/);
  assert.equal(modeRes.lease.isActive(), true);

  // 同在 10_300ms：escape 层必须穿破常规滞回抢占成功
  const escapeRes = await arbiter.acquire({
    ownerId: 'escape:water-escape',
    layer: 'escape',
    priority: 100,
    resources: ['movement'],
    preemptive: true,
    minDwellMs: 1000,
    reason: 'drowning',
  });
  assert.equal(escapeRes.granted, true);
  assert.deepEqual(escapeRes.preemptedOwnerIds, ['mode:forage']);
  assert.equal(modeRes.lease.isActive(), false);
  assert.equal(arbiter.isResourceFree('hands'), true, 'mode 被整体挂起后连带持有的 hands 也释放');

  // 10_400ms escape 释放 -> mode 恢复（此时 lastActivatedAtMs 刷新为 10_400）
  now = 10_400;
  await escapeRes.lease.release();
  assert.equal(modeRes.lease.isActive(), true);
  assert.deepEqual(events, ['suspend:escape:escape:water-escape', 'resume:mode:forage']);

  // 10_800ms（距恢复仅 400 < 800ms）：普通 task 仍被恢复后的新滞回保护拦截
  now = 10_800;
  const blockedPostResume = await arbiter.acquire({
    ownerId: 'task:goto',
    layer: 'task',
    priority: 40,
    resources: ['movement'],
    preemptive: true,
    reason: 'goto',
  });
  assert.equal(blockedPostResume.granted, false);
  assert.match(blockedPostResume.reason, /^hysteresis-dwell:/);

  // 10_900ms：reflex 层同样穿破滞回抢占
  now = 10_900;
  const reflexRes = await arbiter.acquire({
    ownerId: 'reflex:on-lava-fire',
    layer: 'reflex',
    priority: 115,
    resources: ['movement'],
    preemptive: true,
    reason: 'lava',
  });
  assert.equal(reflexRes.granted, true);
  await reflexRes.lease.release();
  assert.equal(modeRes.lease.isActive(), true);

  // 跨过 800ms 滞回（10_900 + 800 = 11_700）后 task 可正常抢占
  now = 11_700;
  const taskAfterDwell = await arbiter.acquire({
    ownerId: 'task:goto',
    layer: 'task',
    priority: 40,
    resources: ['movement'],
    preemptive: true,
    reason: 'goto-after-dwell',
  });
  assert.equal(taskAfterDwell.granted, true);
  await taskAfterDwell.lease.release();
  await modeRes.lease.release();
});

// ============================================================
// 3. 多层抢占挂起、释放恢复队列、防饥饿与并发安全
// ============================================================
await test('ResourceArbiter：多层抢占挂起与按优先级恢复队列、防饥饿及异常容错', async () => {
  let now = 1000;
  const errors = [];
  const arbiter = new ResourceArbiter({
    now: () => now,
    onError: (err, ctx) => errors.push({ err, ctx }),
  });
  const timeline = [];

  // A (mode) -> 抢占 by B (combat) -> 抢占 by C (reflex)
  const aRes = await arbiter.acquire({
    ownerId: 'mode:accompany',
    layer: 'mode',
    priority: 10,
    resources: ['movement', 'view'],
    preemptive: false,
    reason: 'accompany',
    onSuspend: (by) => timeline.push(`A:suspend:${by}`),
    onResume: () => timeline.push('A:resume'),
  });
  assert.equal(aRes.granted, true);

  now = 1100;
  const bRes = await arbiter.acquire({
    ownerId: 'combat:skeleton',
    layer: 'combat',
    priority: 50,
    resources: ['movement'],
    preemptive: true,
    reason: 'combat',
    onSuspend: (by) => timeline.push(`B:suspend:${by}`),
    onResume: () => timeline.push('B:resume'),
  });
  assert.equal(bRes.granted, true);

  now = 1200;
  const cRes = await arbiter.acquire({
    ownerId: 'reflex:creeper',
    layer: 'reflex',
    priority: 105,
    resources: ['movement'],
    preemptive: true,
    reason: 'creeper',
  });
  assert.equal(cRes.granted, true);
  assert.equal(arbiter.suspendedLeases().length, 2);
  assert.deepEqual(
    arbiter.suspendedLeases().map((s) => s.ownerId),
    ['combat:skeleton', 'mode:accompany'],
  );

  // 同优先或低优先请求无法抢占 reflex
  assert.ok(
    compareArbiterPrecedence(
      { layer: 'reflex', priority: 105 },
      { layer: 'reflex', priority: 105 },
    ) === 0,
  );
  const equalReflex = await arbiter.acquire({
    ownerId: 'reflex:other',
    layer: 'reflex',
    priority: 105,
    resources: ['movement'],
    preemptive: true,
    reason: 'same-prio',
  });
  assert.equal(equalReflex.granted, false);
  assert.match(equalReflex.reason, /^insufficient-priority:/);

  // 释放 C (reflex) -> 优先恢复 B (combat)，A (mode) 仍留在挂起队列
  await cRes.lease.release();
  assert.equal(bRes.lease.isActive(), true);
  assert.equal(aRes.lease.isActive(), false);
  assert.equal(arbiter.suspendedLeases().length, 1);

  // 释放 B (combat) -> 恢复 A (mode)
  await bRes.lease.release();
  assert.equal(aRes.lease.isActive(), true);
  assert.equal(arbiter.activeLease('movement')?.ownerId, 'mode:accompany');
  assert.equal(arbiter.activeLease('view')?.ownerId, 'mode:accompany');
  assert.deepEqual(timeline, [
    'A:suspend:combat:skeleton',
    'B:suspend:reflex:creeper',
    'B:resume',
    'A:resume',
  ]);
  await aRes.lease.release();

  // 无 onResume 的一次性租约被抢占后不再僵尸恢复占用资源
  const oneShotTask = await arbiter.acquire({
    ownerId: 'task:once',
    layer: 'task',
    priority: 20,
    resources: ['hands'],
    preemptive: false,
    reason: 'one-shot',
    onSuspend: () => timeline.push('task:once:aborted'),
  });
  assert.equal(oneShotTask.granted, true);
  const urgentReflex = await arbiter.acquire({
    ownerId: 'reflex:dig-sand',
    layer: 'reflex',
    priority: 112,
    resources: ['hands'],
    preemptive: true,
    reason: 'suffocating',
  });
  assert.equal(urgentReflex.granted, true);
  await urgentReflex.lease.release();
  assert.equal(arbiter.isResourceFree('hands'), true);
  assert.equal(oneShotTask.lease.isActive(), false);

  // 防饥饿 + onResume 异常回滚测试：
  // high (combat, ['movement', 'hands']) 与 low (mode, ['movement']) 均挂起，overlay 占着 hands；
  // 当 movement 先释放时，low 不得插队抢占 movement 饿死 high；且若 high.onResume 抛错，自动回滚并放行 low。
  const highGate = await arbiter.acquire({
    ownerId: 'combat:high',
    layer: 'combat',
    priority: 60,
    resources: ['movement', 'hands'],
    preemptive: false,
    reason: 'high',
    onResume: () => {
      throw new Error('resume-precondition-failed');
    },
  });
  assert.equal(highGate.granted, true);
  const esc = await arbiter.acquire({
    ownerId: 'escape:high',
    layer: 'escape',
    priority: 100,
    resources: ['movement', 'hands'],
    preemptive: true,
    reason: 'esc',
  });
  assert.equal(esc.granted, true);

  // 创建并挂起一个低优 mode（需先把 hands 借给 overlay，再释放后模拟分段释放）
  await esc.lease.release().catch(() => {}); // highGate onResume 抛错 -> 应回滚并释放 movement/hands
  assert.equal(errors.length, 1);
  assert.equal(arbiter.isResourceFree('movement'), true);
  assert.equal(arbiter.isResourceFree('hands'), true);

  // 分段资源释放防饥饿验证
  let lowResumedCount = 0;
  let highResumedCount = 0;
  const lowMode = await arbiter.acquire({
    ownerId: 'mode:low',
    layer: 'mode',
    priority: 10,
    resources: ['movement'],
    preemptive: false,
    reason: 'low',
    onResume: () => {
      lowResumedCount += 1;
    },
  });
  assert.equal(lowMode.granted, true);
  const highCombat = await arbiter.acquire({
    ownerId: 'combat:mid',
    layer: 'combat',
    priority: 50,
    resources: ['movement', 'hands'],
    preemptive: true,
    reason: 'combat',
    onResume: () => {
      highResumedCount += 1;
    },
  });
  assert.equal(highCombat.granted, true);
  // 两笔独立 reflex 分别抢占 movement 与 hands
  const rMove = await arbiter.acquire({
    ownerId: 'reflex:move',
    layer: 'reflex',
    priority: 110,
    resources: ['movement'],
    preemptive: true,
    reason: 'r-move',
  });
  assert.equal(rMove.granted, true);
  const rHands = await arbiter.acquire({
    ownerId: 'reflex:hands',
    layer: 'reflex',
    priority: 110,
    resources: ['hands'],
    preemptive: true,
    reason: 'r-hands',
  });
  assert.equal(rHands.granted, true);

  // 先释放 movement（hands 仍被 rHands 占用）：highCombat 被阻塞，lowMode 不得插队抢走 movement
  await rMove.lease.release();
  assert.equal(lowResumedCount, 0);
  assert.equal(highResumedCount, 0);
  assert.equal(arbiter.isResourceFree('movement'), true);

  // 再释放 hands：highCombat 立即恢复
  await rHands.lease.release();
  assert.equal(highResumedCount, 1);
  assert.equal(lowResumedCount, 0);
  assert.equal(highCombat.lease.isActive(), true);

  // 挂起期间显式 release 被挂起租约 -> 从恢复队列移除，后续不再恢复
  await lowMode.lease.release();
  await highCombat.lease.release();
  assert.equal(lowResumedCount, 0);
  assert.equal(arbiter.activeLeases().length, 0);
});

await test('ResourceArbiter：异步 onSuspend 期间被更高优抢占（acquiring 取消安全）与 clear() 不触发恢复', async () => {
  const arbiter = new ResourceArbiter();
  const suspendGate = deferred();
  let modeResumed = 0;

  const mode = await arbiter.acquire({
    ownerId: 'mode:base',
    layer: 'mode',
    priority: 10,
    resources: ['movement'],
    preemptive: false,
    reason: 'base',
    onSuspend: async () => {
      await suspendGate.promise;
    },
    onResume: () => {
      modeResumed += 1;
    },
  });
  assert.equal(mode.granted, true);

  // combat 发起抢占并卡在 mode.onSuspend 上
  const combatPromise = arbiter.acquire({
    ownerId: 'combat:pending',
    layer: 'combat',
    priority: 50,
    resources: ['movement'],
    preemptive: true,
    reason: 'pending',
    onResume: () => {},
  });

  // 等待 microtask 让 combat 进入 await onSuspend
  await Promise.resolve();

  // 在 combat 等待挂起完成期间，reflex 并发发起抢占（不先 await，等待 mode.onSuspend 放行后汇合）
  const reflexPromise = arbiter.acquire({
    ownerId: 'reflex:urgent',
    layer: 'reflex',
    priority: 115,
    resources: ['movement'],
    preemptive: true,
    reason: 'urgent',
  });
  await Promise.resolve();

  // 放行 mode.onSuspend -> combat 必须感知自己已被抢占取消，不得误返回 granted: true；reflex 获得租约
  suspendGate.resolve();
  const [combatRes, reflexRes] = await Promise.all([combatPromise, reflexPromise]);
  assert.equal(combatRes.granted, false);
  assert.equal(combatRes.reason, 'preempted-during-acquire');
  assert.equal(reflexRes.granted, true);

  // 正常释放 reflex -> mode 照常恢复
  await reflexRes.lease.release();
  assert.equal(modeResumed, 1);
  assert.equal(mode.lease.isActive(), true);

  // P0 急停 clear()：清空一切且不触发挂起恢复
  const reflex2 = await arbiter.acquire({
    ownerId: 'reflex:urgent2',
    layer: 'reflex',
    priority: 115,
    resources: ['movement'],
    preemptive: true,
    reason: 'urgent2',
  });
  assert.equal(reflex2.granted, true);
  arbiter.clear();
  assert.equal(arbiter.activeLeases().length, 0);
  assert.equal(arbiter.suspendedLeases().length, 0);
  assert.equal(modeResumed, 1);
});

// ============================================================
// 4. SuspendableSlotRegistry 状态机与并发幂等安全
// ============================================================
await test('SuspendableSlotRegistry：三态流转、并发串行与幂等、stop 终态锁死、slotLeaseCallbacks 联动', async () => {
  const registry = new SuspendableSlotRegistry();
  const order = [];
  const suspendGate = deferred();
  let suspendCalls = 0;
  let resumeCalls = 0;
  let stopCalls = 0;

  const slot = registry.register({
    slotId: 'mode:accompany',
    kind: 'mode',
    onSuspend: async (reason) => {
      suspendCalls += 1;
      order.push(`suspend:start:${reason}`);
      if (suspendCalls === 1) {
        await suspendGate.promise;
      }
      order.push(`suspend:end:${reason}`);
    },
    onResume: async () => {
      resumeCalls += 1;
      order.push('resume');
    },
    onStop: async (reason) => {
      stopCalls += 1;
      order.push(`stop:${reason}`);
    },
  });

  assert.equal(slot.state, 'active');

  // 重复注册未停止槽位必被拒
  assert.throws(() => {
    registry.register({
      slotId: 'mode:accompany',
      onSuspend: () => {},
      onResume: () => {},
    });
  });

  // 并发两次 suspend + 紧跟一次 resume：必须严格串行且仅执行一次 onSuspend
  const pS1 = slot.suspend('drowning');
  const pS2 = slot.suspend('drowning-dup');
  const pR1 = slot.resume();
  suspendGate.resolve();
  await Promise.all([pS1, pS2, pR1]);

  assert.equal(suspendCalls, 1);
  assert.equal(resumeCalls, 1);
  assert.equal(slot.state, 'active');
  assert.deepEqual(order, ['suspend:start:drowning', 'suspend:end:drowning', 'resume']);

  // 再次 suspend 后并发两次 stop + queued resume：stop 请求置位后 queued resume 不得复活槽位
  await slot.suspend('lava');
  assert.equal(slot.state, 'suspended');
  assert.equal(slot.lastSuspendReason, 'lava');

  const pResumeAfterSuspend = slot.resume();
  const pStop1 = slot.stop('p0-halt');
  const pStop2 = slot.stop('p0-halt-dup');
  await Promise.all([pResumeAfterSuspend, pStop1, pStop2]);

  assert.equal(slot.state, 'stopped');
  assert.equal(stopCalls, 1);

  // stop 后 suspend / resume 均为幂等空操作
  await slot.suspend('after-stop');
  await slot.resume();
  assert.equal(slot.state, 'stopped');
  assert.equal(suspendCalls, 2);

  // stopped 后允许同 slotId 重新注册并绑定到 ResourceArbiter
  const reborn = registry.register({
    slotId: 'mode:accompany',
    kind: 'mode',
    onSuspend: () => {
      order.push('reborn:suspend');
    },
    onResume: () => {
      order.push('reborn:resume');
    },
  });
  assert.equal(reborn.state, 'active');

  const arbiter = new ResourceArbiter();
  const leaseRes = await arbiter.acquire({
    ownerId: 'mode:accompany',
    layer: 'mode',
    priority: 10,
    resources: ['movement'],
    preemptive: false,
    reason: 'accompany',
    ...slotLeaseCallbacks(reborn),
  });
  assert.equal(leaseRes.granted, true);

  const reflex = await arbiter.acquire({
    ownerId: 'reflex:creeper',
    layer: 'reflex',
    priority: 105,
    resources: ['movement'],
    preemptive: true,
    reason: 'creeper',
  });
  assert.equal(reflex.granted, true);
  assert.equal(reborn.state, 'suspended');
  assert.equal(reborn.lastSuspendReason, 'preempted:reflex:reflex:creeper');

  await reflex.lease.release();
  assert.equal(reborn.state, 'active');
  assert.equal(reborn.resumeCount, 1);
  assert.equal(reborn.suspendCount, 1);

  await registry.stopAll('shutdown');
  assert.equal(reborn.state, 'stopped');
});

// ============================================================
// 5. ReflexEngine oneShot: true + exitHoldMs 修复与 AC-1e 兼容
// ============================================================
await test('ReflexEngine：oneShot 通道威胁解除后记录 threatClearedAt 并真实生效 exitHoldMs，同时保留持续威胁冷却重触发', () => {
  const channels = new McReflexChannels();
  const engine = new ReflexEngine({
    channels: channels.channels(),
    candidates: channels.candidateMap(),
  });

  const makeLavaSignal = (threatActive, ts) => ({
    eventId: `ev-${ts}-${threatActive}`,
    observedAt: new Date(ts).toISOString(),
    sourceClass: 'unknown',
    sourceHandle: null,
    channelId: 'on-lava-fire',
    triggerEvent: 'hazard-lava-fire',
    threatActive,
    oneShot: true,
    facts: { kind: 'lava', blockName: 'lava' },
  });

  // 先收到空清除（从未触发过）不应记录 threatClearedAt 阻断首次触发
  assert.equal(engine.observe(makeLavaSignal(false, 9_000), 9_000).kind, 'none');

  // 10_000 首次触发（oneShot: true -> episode 立即闭合为 null）
  const d1 = engine.observe(makeLavaSignal(true, 10_000), 10_000);
  assert.equal(d1.kind, 'fire');
  assert.equal(engine.activeEpisode('on-lava-fire'), null);

  // AC-1e：威胁持续存在时，10_300 冷却期抑制，10_650 (>=600ms) 重触发不被误伤
  const dSupCooldown = engine.observe(makeLavaSignal(true, 10_300), 10_300);
  assert.equal(dSupCooldown.kind, 'suppressed');
  assert.match(dSupCooldown.reason, /^冷却中/);

  const d2 = engine.observe(makeLavaSignal(true, 10_650), 10_650);
  assert.equal(d2.kind, 'fire');

  // 11_000 威胁解除：虽然 oneShot 已置 episode === null，仍必须写 threatClearedAt = 11_000
  const dClear1 = engine.observe(makeLavaSignal(false, 11_000), 11_000);
  assert.equal(dClear1.kind, 'none');

  // 11_500 再次空轮询 threatActive: false 不得覆盖 threatClearedAt（保持 11_000）
  const dClear2 = engine.observe(makeLavaSignal(false, 11_500), 11_500);
  assert.equal(dClear2.kind, 'none');

  // 11_700（距 lastFiredAt 已过 1050ms >= cooldownMs 600ms，但距 threatClearedAt 11_000 仅 700ms < exitHoldMs 800ms）
  // 修复前此处会误触发！修复后必须被 exitHoldMs 压制
  const dHeld = engine.observe(makeLavaSignal(true, 11_700), 11_700);
  assert.equal(dHeld.kind, 'suppressed');
  assert.match(dHeld.reason, /^退出保持中（还需 100ms）$/);

  // 11_800（距 threatClearedAt 已满 800ms）且冷却已满 -> 正常触发
  const dAfterHold = engine.observe(makeLavaSignal(true, 11_800), 11_800);
  assert.equal(dAfterHold.kind, 'fire');
});

// ============================================================
// 6. on-drowning 配置与 mcDefaultReflexPolicy 校验
// ============================================================
await test('channels：on-drowning 禁用 guard-hold 回退且 cooldownMs=2000，通过全部安全政策校验', () => {
  const channels = mcReflexChannels();
  const drowning = channels.find((c) => c.id === 'on-drowning');
  assert.ok(drowning !== undefined);
  assert.equal(drowning.l1Candidate, 'surface-water');
  assert.equal(drowning.fallback, 'surface-water');
  assert.equal(drowning.cooldownMs, 2000);
  assert.equal(drowning.candidates.includes('guard-hold'), false);

  const policy = mcDefaultReflexPolicy();
  assert.equal(validateMcPolicy(policy, channels), null);
  assert.equal(policy.channels['on-drowning']?.allowAttack, false);

  const candById = new Map(mcReflexCandidates().map((c) => [c.id, c]));
  for (const ch of channels) {
    if (ch.l1Candidate !== null) {
      assert.notEqual(candById.get(ch.l1Candidate)?.effect, 'world-mutation');
    }
    assert.notEqual(candById.get(ch.fallback)?.effect, 'world-mutation');
  }

  const store = new McReflexChannels();
  const rejectAttack = store.setChannelPolicy('e-1', 'on-drowning', {
    enabled: true,
    prefer: ['surface-water'],
    allowAttack: true,
  });
  assert.equal(rejectAttack.ok, false);
  assert.equal(rejectAttack.reason, 'invalid-policy');

  const rejectGuard = store.setChannelPolicy('e-1', 'on-drowning', {
    enabled: true,
    prefer: ['guard-hold'],
    allowAttack: false,
  });
  assert.equal(rejectGuard.ok, false);
  assert.equal(rejectGuard.reason, 'invalid-policy');
});

await test('12. suspending 状态护栏：victim 异步 onSuspend 未决期间释放/再抢占，onResume 绝不倒序抢跑', async () => {
  const arbiter = new ResourceArbiter({ defaultMinDwellMs: 0 });
  const events = [];
  const suspendGate = deferred();

  const lowRes = await arbiter.acquire({
    ownerId: 'mode:low',
    layer: 'mode',
    priority: 10,
    resources: ['movement'],
    preemptive: false,
    onSuspend: async () => {
      events.push('low:onSuspend:start');
      await suspendGate.promise;
      events.push('low:onSuspend:end');
    },
    onResume: () => {
      events.push('low:onResume');
    },
  });
  assert.equal(lowRes.granted, true);

  // 高优 task 发起抢占，停留在 victim.onSuspend 进行中（'suspending'）
  const highAcquirePromise = arbiter.acquire({
    ownerId: 'task:high',
    layer: 'task',
    priority: 40,
    resources: ['movement'],
    preemptive: true,
  });

  // 等待微任务调度确保 low:onSuspend 已开始但尚未 resolve
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(events, ['low:onSuspend:start']);

  // 通过 releaseOwner('task:high') 模拟交接期立即释放
  const releaseHighPromise = arbiter.releaseOwner('task:high');
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(events, ['low:onSuspend:start'], 'onSuspend 结束前绝不得抢跑触发 onResume');

  // 放行 onSuspend，随后等待 acquire & release 完成 -> onResume 必须在 onSuspend:end 之后触发
  suspendGate.resolve();
  const [highRes] = await Promise.all([highAcquirePromise, releaseHighPromise]);
  assert.equal(highRes.granted, false);
  assert.equal(highRes.reason, 'preempted-during-acquire');
  assert.deepEqual(events, ['low:onSuspend:start', 'low:onSuspend:end', 'low:onResume']);
  assert.equal(lowRes.lease.isActive(), true);
  await lowRes.lease.release();

  // 12b) victim 在 onSuspend 挂起期间主动 self-release 后，不得在抢占方释放时误触 onResume
  const selfReleaseGate = deferred();
  const selfEvents = [];
  const low2Res = await arbiter.acquire({
    ownerId: 'mode:selfrel',
    layer: 'mode',
    priority: 10,
    resources: ['movement'],
    preemptive: false,
    onSuspend: async () => {
      selfEvents.push('low2:suspend:start');
      await selfReleaseGate.promise;
      selfEvents.push('low2:suspend:end');
    },
    onResume: () => {
      selfEvents.push('low2:onResume');
    },
  });
  assert.equal(low2Res.granted, true);
  const task2Promise = arbiter.acquire({
    ownerId: 'task:p2',
    layer: 'task',
    priority: 40,
    resources: ['movement'],
    preemptive: true,
  });
  await Promise.resolve();
  await Promise.resolve();
  const low2RelPromise = low2Res.lease.release();
  selfReleaseGate.resolve();
  const [task2Res] = await Promise.all([task2Promise, low2RelPromise]);
  assert.equal(task2Res.granted, true);
  await task2Res.lease.release();
  assert.equal(selfEvents.includes('low2:onResume'), false, 'victim 已 self-release 绝不得再调用 onResume');

  // 12c) 级联抢占：'acquiring' 状态的 task 被更高优先 reflex 抢占时，reflex 必须等待 mode.onSuspend 完成才可激活
  const cascadeGate = deferred();
  const cascadeOrder = [];
  const mode3Res = await arbiter.acquire({
    ownerId: 'mode:c1',
    layer: 'mode',
    priority: 10,
    resources: ['movement', 'hands'],
    preemptive: false,
    onSuspend: async () => {
      cascadeOrder.push('mode:suspend:start');
      await cascadeGate.promise;
      cascadeOrder.push('mode:suspend:end');
    },
  });
  assert.equal(mode3Res.granted, true);
  const task3Promise = arbiter.acquire({
    ownerId: 'task:acquiring',
    layer: 'task',
    priority: 40,
    resources: ['movement', 'hands'],
    preemptive: true,
  });
  await Promise.resolve();
  const reflex3Promise = arbiter.acquire({
    ownerId: 'reflex:urgent',
    layer: 'reflex',
    priority: 95,
    resources: ['movement', 'hands'],
    preemptive: true,
  }).then((res) => {
    cascadeOrder.push('reflex:granted');
    return res;
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(cascadeOrder.includes('reflex:granted'), false, 'acquiring 中间态被抢占时 reflex 绝不得在 mode.onSuspend 结束前激活');
  cascadeGate.resolve();
  const [task3Res, reflex3Res] = await Promise.all([task3Promise, reflex3Promise]);
  assert.equal(task3Res.granted, false);
  assert.equal(reflex3Res.granted, true);
  assert.deepEqual(cascadeOrder, ['mode:suspend:start', 'mode:suspend:end', 'reflex:granted']);
  await reflex3Res.lease.release();
  await mode3Res.lease.release();

  // 12d) 部分重叠资源屏障：L1(['movement','view']) onSuspend 未决期间被 L2(['movement','hands']) 抢占，
  // 即使 L2 未覆盖 'view'，后续 L4(['view']) 也必须等待 L1.onSuspend 完成后才可激活
  const partialGate = deferred();
  const partialOrder = [];
  const l1Res = await arbiter.acquire({
    ownerId: 'mode:partial-l1',
    layer: 'mode',
    priority: 10,
    resources: ['movement', 'view'],
    preemptive: false,
    onSuspend: async () => {
      partialOrder.push('l1:suspend:start');
      await partialGate.promise;
      partialOrder.push('l1:suspend:end');
    },
    onResume: () => {
      partialOrder.push('l1:onResume');
    },
  });
  assert.equal(l1Res.granted, true);
  const l2Promise = arbiter.acquire({
    ownerId: 'combat:partial-l2',
    layer: 'combat',
    priority: 50,
    resources: ['movement', 'hands'],
    preemptive: true,
  });
  await Promise.resolve();
  assert.equal(arbiter.isResourceFree('view'), false, 'L1.onSuspend 未结束前 view 不得判定空闲');
  const l4ViewPromise = arbiter.acquire({
    ownerId: 'task:view-only',
    layer: 'task',
    priority: 40,
    resources: ['view'],
    preemptive: false,
  }).then((res) => {
    partialOrder.push('l4:granted');
    return res;
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(partialOrder.includes('l4:granted'), false, 'L1.onSuspend 完成前单占 view 的 L4 不得抢跑激活');
  partialGate.resolve();
  const [l2Res, l4Res] = await Promise.all([l2Promise, l4ViewPromise]);
  assert.equal(l2Res.granted, true);
  assert.equal(l4Res.granted, true);
  assert.deepEqual(partialOrder, ['l1:suspend:start', 'l1:suspend:end', 'l4:granted']);
  await l4Res.lease.release();
  await l2Res.lease.release();
  assert.equal(l1Res.lease.isActive(), true);
  await l1Res.lease.release();

  // 12e) acquiring 态被 releaseOwner 提前释放后，新竞争者对原受害者仍在途的资源仍须等待 onSuspend
  const relGate = deferred();
  const relOrder = [];
  const v1Res = await arbiter.acquire({
    ownerId: 'mode:rel-v1',
    layer: 'mode',
    priority: 10,
    resources: ['movement', 'view'],
    preemptive: false,
    onSuspend: async () => {
      relOrder.push('v1:suspend:start');
      await relGate.promise;
      relOrder.push('v1:suspend:end');
    },
  });
  assert.equal(v1Res.granted, true);
  const acq2Promise = arbiter.acquire({
    ownerId: 'task:acq-rel',
    layer: 'task',
    priority: 40,
    resources: ['movement', 'hands'],
    preemptive: true,
  });
  await Promise.resolve();
  const relOwnerPromise = arbiter.releaseOwner('task:acq-rel');
  const lateMovePromise = arbiter.acquire({
    ownerId: 'task:late-move',
    layer: 'task',
    priority: 45,
    resources: ['movement'],
    preemptive: false,
  }).then((res) => {
    relOrder.push('late:granted');
    return res;
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(relOrder.includes('late:granted'), false, 'releaseOwner 后在 v1.onSuspend 结束前 movement 仍须受屏障保护');
  relGate.resolve();
  const [acq2Res, , lateRes] = await Promise.all([acq2Promise, relOwnerPromise, lateMovePromise]);
  assert.equal(acq2Res.granted, false);
  assert.equal(lateRes.granted, true);
  assert.deepEqual(relOrder, ['v1:suspend:start', 'v1:suspend:end', 'late:granted']);
  await lateRes.lease.release();
});

console.log(`\nCerebellum Arbiter 汇总：${passed}/${total} 通过，失败 ${failures.length}`);
if (failures.length > 0) {
  process.exit(1);
}
