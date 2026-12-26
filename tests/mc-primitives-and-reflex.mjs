/**
 * T0.4 离线回归与安全底线测试套件：
 *   1. 源码边界检查（零 @wisp/plugin-sdk 依赖、零 as never、零假 API、零 removeAllListeners）
 *   2. mineflayer-adapter Proxy 转发真实 heldItem / entityById / itemByName / waitForTicks / Vec3 blockAt & lookAt
 *   3. McConnection 断线保留库清理监听器 + 摘除自有监听器 + bot error / 回调异步异常全隔离
 *   4. movement（lookAt 正负俯仰角与 handle、step-back 诚实失败、checkAlive 急停中止）与 world（dig 先 lookAt、place 防自封 AABB、waitForTicks 切片中断）
 *   5. ReflexEngine + ReflexExecutor + McReflexChannels + pumpReflex + PerEntityHaltBarrier
 *      （unknown/player/knownAlly 禁攻击、玩家伤害非攻击退避、P1 抢占 P2、P0 急停压制反射、oneShot 多次受击复位）
 *   6. McNarrativeTracker + SlotEmitter（self.vitals/scene.nearby 状态槽、6 类情绪叙事、独立冷却、实体隔离与 clearBody 清理）
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { Vec3 } from 'vec3';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const distDir = join(rootDir, 'dist');
const srcDir = join(rootDir, 'src');

const importDist = (rel) => import(pathToFileURL(join(distDir, rel)).href);

const {
  PrimitiveRegistry,
  emptyVitals,
} = await importDist('primitives/types.js');
const { adaptMineflayerBot } = await importDist('primitives/mineflayer-adapter.js');
const {
  buildDefaultExecutorActions,
  lookAt,
  navigateTo,
  stepBack,
  holdGuard,
  makeNearGoal,
  makeDynamicNearGoal,
  followEntity,
  emote,
} = await importDist('primitives/movement.js');
const {
  canMoveTo,
  canDigBlock,
  digBlock,
  extractMisplacedPlacement,
  findPlacementSupport,
  placeBlock,
  attackEntity,
  equipItem,
  waitTicks,
  resolveDigTarget,
  findSafeSpotAround,
} = await importDist('primitives/world.js');
const {
  CHEAP_SCAFFOLD_BLOCKS,
  isTrappedInPit,
  escapePit,
} = await importDist('primitives/pit-escape.js');
const {
  McConnection,
  makeMineflayerFactory,
  resolveMineflayerVersion,
  classifyMcEntity,
  validateMcConfig,
  installDigTimeMaterialPatch,
} = await importDist('connection/bot-session.js');
const { SlotEmitter } = await importDist('perception/slot-emitter.js');
const {
  McNarrativeTracker,
  describeMcTimeOfDay,
  formatDamageCauseCn,
} = await importDist('perception/narrative.js');
const {
  McReflexChannels,
  validateMcPolicy,
  mcReflexChannels,
  mcDefaultReflexPolicy,
} = await importDist('reflex/channels.js');
const { ReflexEngine } = await importDist('reflex/engine.js');
const { executeReflexCandidate } = await importDist('reflex/executor.js');
const { pumpReflex } = await importDist('reflex/pump.js');
const { PerEntityHaltBarrier, HaltBarrierRegistry } = await importDist('runtime/halt-barrier.js');
const { WorkerScriptRunner } = await importDist('sandbox/script-runner.js');
const { loadBuiltinBehaviors } = await importDist('builtin-behaviors/index.js');

let checks = 0;
let failures = 0;

async function test(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`  FAIL ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

function stripComments(src) {
  return src
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');
}

const OWNED_SRC_FILES = [
  'primitives/types.ts',
  'primitives/mineflayer-adapter.ts',
  'primitives/movement.ts',
  'primitives/world.ts',
  'connection/bot-session.ts',
  'perception/slot-emitter.ts',
  'perception/narrative.ts',
  'reflex/types.ts',
  'reflex/channels.ts',
  'reflex/engine.ts',
  'reflex/executor.ts',
  'reflex/pump.ts',
  'runtime/halt-barrier.ts',
];

// ============================================================
// 0. 源码级边界不变量
// ============================================================

await test('源码边界：13 个目标文件零 @wisp/plugin-sdk 依赖', async () => {
  const offenders = [];
  for (const rel of OWNED_SRC_FILES) {
    const code = stripComments(await readFile(join(srcDir, rel), 'utf8'));
    if (/@wisp\/plugin-sdk/.test(code)) {
      offenders.push(rel);
    }
  }
  assert.deepEqual(offenders, [], `不允许导入 @wisp/plugin-sdk: ${offenders.join(', ')}`);
});

await test('源码边界：mineflayer-adapter 零 as never；primitives 零假 API；bot-session 零 removeAllListeners', async () => {
  const adapterCode = stripComments(await readFile(join(srcDir, 'primitives/mineflayer-adapter.ts'), 'utf8'));
  assert.equal(/\bas\s+never\b/.test(adapterCode), false, 'mineflayer-adapter 不得出现 as never');

  for (const rel of ['primitives/mineflayer-adapter.ts', 'primitives/world.ts', 'primitives/movement.ts']) {
    const code = stripComments(await readFile(join(srcDir, rel), 'utf8'));
    assert.equal(/\.heldItem\(\)/.test(code), false, `${rel} 不得调用假方法 heldItem()`);
    assert.equal(/\.waitTicks\(/.test(code), false, `${rel} 不得调用假方法 waitTicks()`);
  }

  const sessionCode = stripComments(await readFile(join(srcDir, 'connection/bot-session.ts'), 'utf8'));
  assert.equal(/\.removeAllListeners\s*\(/.test(sessionCode), false, 'bot-session 不得调用 removeAllListeners()');
});

// ============================================================
// 1. mineflayer-adapter Proxy 转发测试
// ============================================================

await test('mineflayer-adapter：转发真实 heldItem、entityById、itemByName、waitForTicks、Vec3 blockAt/lookAt 及透传方法', async () => {
  const zombieEntity = { id: 42, name: 'zombie', height: 1.95, position: new Vec3(2, 64, 3) };
  const dirtItem = { name: 'dirt', count: 16, slot: 36, type: 3 };
  const stoneBlock = {
    name: 'stone',
    diggable: true,
    boundingBox: 'block',
    position: new Vec3(1, 64, 2),
    digTime() {
      return 300;
    },
  };

  const calls = {
    blockAtArg: null,
    lookAtArg: null,
    lookAtForce: null,
    waitForTicksArgs: [],
    controlCalls: [],
  };

  const realShapedBot = {
    _tag: 'real-bot',
    heldItem: { name: 'iron_pickaxe', count: 1, durabilityUsed: 20, maxDurability: 250 },
    entities: { '42': zombieEntity },
    inventory: {
      items() {
        return [dirtItem];
      },
    },
    entity: { position: new Vec3(0, 64, 0) },
    blockAt(vec) {
      calls.blockAtArg = vec;
      return stoneBlock;
    },
    async lookAt(vec, force) {
      calls.lookAtArg = vec;
      calls.lookAtForce = force;
    },
    async waitForTicks(n) {
      calls.waitForTicksArgs.push(n);
    },
    setControlState(name, state) {
      assert.equal(this._tag, 'real-bot', '透传方法必须绑定真实 bot 作为 this');
      calls.controlCalls.push([name, state]);
    },
    clearControlStates() {
      assert.equal(this._tag, 'real-bot');
      calls.controlCalls.push(['clear', true]);
    },
    async dig() {},
    async placeBlock() {},
    async attack() {},
    async equip() {},
    chat() {},
  };

  const adapted = adaptMineflayerBot(realShapedBot);

  // heldItem 属性（含耐久）
  assert.equal(adapted.heldItem?.name, 'iron_pickaxe');
  assert.equal(adapted.heldItem?.count, 1);
  assert.equal(adapted.heldItem?.durabilityUsed, 20);
  assert.equal(adapted.heldItem?.maxDurability, 250);

  // entityById 返回真实引用
  assert.strictEqual(adapted.entityById(42), zombieEntity);
  assert.equal(adapted.entityById(999), null);

  // itemByName 返回真实 Item 引用
  assert.strictEqual(adapted.itemByName('dirt'), dirtItem);
  assert.equal(adapted.itemByName('diamond'), null);

  // waitForTicks 转发真实方法
  await adapted.waitForTicks(5);
  assert.deepEqual(calls.waitForTicksArgs, [5]);

  // blockAt 传入真 Vec3 且返回真 Block（保留 digTime 方法）
  const blk = adapted.blockAt({ x: 1, y: 64, z: 2 });
  assert.strictEqual(blk, stoneBlock);
  assert.ok(calls.blockAtArg instanceof Vec3, 'blockAt 必须收到真实 Vec3 实例');
  assert.equal(typeof calls.blockAtArg.floored, 'function');
  assert.equal(typeof blk.digTime, 'function');

  // lookAt 传入真 Vec3
  await adapted.lookAt({ x: 3, y: 65, z: 4 }, true);
  assert.ok(calls.lookAtArg instanceof Vec3, 'lookAt 必须收到真实 Vec3 实例');
  assert.equal(typeof calls.lookAtArg.minus, 'function');
  assert.equal(calls.lookAtForce, true);

  // Proxy 透传其余方法且绑定 this
  adapted.setControlState('forward', true);
  adapted.clearControlStates();
  assert.deepEqual(calls.controlCalls, [
    ['forward', true],
    ['clear', true],
  ]);
});

// ============================================================
// 2. McConnection 断开清理与异常隔离测试
// ============================================================

function makeEmitterFakeBot() {
  const emitter = new EventEmitter();
  let physicsTicks = 0;
  let interval = null;
  let libCleanupFn = null;
  const quitCalls = [];

  const bot = Object.assign(emitter, {
    entity: { id: 100, position: { x: 0, y: 64, z: 0 }, yaw: 0, pitch: 0 },
    health: 20,
    food: 20,
    physics: { gravity: true },
    entities: {
      '100': { id: 100, name: 'plana', displayName: 'plana', type: 'player', kind: 'player', position: { x: 0, y: 64, z: 0 } },
      '101': { id: 101, name: 'zombie', displayName: 'Zombie', type: 'mob', kind: 'hostile', position: { x: 3, y: 64, z: 0 } },
      '102': { id: 102, name: 'cow', displayName: 'Cow', type: 'mob', kind: 'animal', position: { x: 4, y: 64, z: 0 } },
      '103': { id: 103, name: 'mod_golem', displayName: 'Mystery', type: 'mob', kind: 'mob', position: { x: 5, y: 64, z: 0 } },
    },
    players: {},
    quit(reason) {
      quitCalls.push(reason ?? '');
      emitter.emit('end', reason ?? 'quit');
    },
    end(reason) {
      emitter.emit('end', reason ?? 'end');
    },
    _installLibraryCleanup() {
      libCleanupFn = () => {
        if (interval !== null) {
          clearInterval(interval);
          interval = null;
        }
      };
      emitter.on('end', libCleanupFn);
      interval = setInterval(() => {
        physicsTicks += 1;
      }, 5);
    },
    _hasLibraryCleanup() {
      return libCleanupFn !== null && emitter.listeners('end').includes(libCleanupFn);
    },
    _physicsTicks() {
      return physicsTicks;
    },
    _quitCalls: quitCalls,
  });

  return bot;
}

await test('McConnection：版本自动协商、保守分类与配置校验', () => {
  assert.equal(resolveMineflayerVersion(undefined), false);
  assert.equal(resolveMineflayerVersion(null), false);
  assert.equal(resolveMineflayerVersion(''), false);
  assert.equal(resolveMineflayerVersion('auto'), false);
  assert.equal(resolveMineflayerVersion('AUTO'), false);
  assert.equal(resolveMineflayerVersion('1.21.6'), '1.21.6');

  assert.equal(classifyMcEntity({ type: 'player', name: 'Alice' }), 'player');
  assert.equal(classifyMcEntity({ type: 'mob', name: 'minecraft:zombie' }), 'hostileMob');
  assert.equal(classifyMcEntity({ type: 'mob', name: 'cow' }), 'passive');
  assert.equal(classifyMcEntity({ type: 'mob', name: 'unknown_mod_creature' }), null);
  assert.equal(classifyMcEntity({ type: 'weird', name: null }), null);

  assert.equal(
    validateMcConfig({ host: '127.0.0.1', port: 25565, username: 'plana', offlineMode: true, viewDistance: 32 }).ok,
    true,
  );
  assert.equal(
    validateMcConfig({ host: '127.0.0.1', port: 25565, username: 'plana', offlineMode: false, viewDistance: 32 }).ok,
    false,
  );
});

await test('McConnection：disconnect 保留库 end 清理、摘除自有监听器并挂载常驻被动 error 吸收器防残余 socket 崩溃', async () => {
  const fake = makeEmitterFakeBot();
  const fakeClient = new EventEmitter();
  fake._client = fakeClient;
  const postDisconnectErrors = [];
  const conn = new McConnection(
    { host: '127.0.0.1', port: 25565, username: 'plana', offlineMode: true, viewDistance: 32 },
    async () => fake,
    {
      onIsolatedError: (err, ctx) => {
        postDisconnectErrors.push({ msg: err instanceof Error ? err.message : String(err), ctx });
      },
    },
  );

  await conn.connect();
  fake._installLibraryCleanup();

  // 同时测试 observe 排除自身并保守分类
  const observed = await conn.observe();
  assert.equal(observed.some((e) => e.handle === '100'), false, '自身实体不应出现在 observe 中');
  assert.equal(observed.find((e) => e.handle === '101')?.category, 'hostileMob');
  assert.equal(observed.find((e) => e.handle === '102')?.category, 'passive');
  assert.equal(observed.find((e) => e.handle === '103')?.category, null, '未知生物必须返回 null');

  const unsubChat = conn.subscribeBotEvent('chat', () => {});
  assert.equal(typeof unsubChat, 'function');
  assert.equal(fake.listenerCount('chat'), 1);
  assert.equal(fake.listenerCount('end'), 2); // 自有 + 库清理

  await conn.disconnect();

  assert.equal(conn.state, 'disconnected');
  assert.equal(fake._hasLibraryCleanup(), true, 'disconnect 后库自己的 end 清理必须仍在');
  assert.equal(fake.listenerCount('end'), 1, '自有 end 监听器必须已摘除，仅余库清理');
  assert.equal(fake.listenerCount('kicked'), 0, '自有 kicked 监听器必须已摘除');
  assert.equal(fake.listenerCount('error'), 1, 'disconnect 后必须保留常驻被动 error 吸收器防残余 socket 错误打崩进程');
  assert.equal(fakeClient.listenerCount('error'), 1, 'disconnect 后底层 _client 也必须保留被动 error 吸收器');
  assert.equal(fake.listenerCount('chat'), 0, '自有 subscribeBotEvent 监听器必须已摘除');

  // F14 回归：断开后异步触发的残余 socket ECONNRESET / EPIPE 必须被吸收且隔离上报，绝不抛 Unhandled error
  fake.emit('error', new Error('ECONNRESET-after-disconnect'));
  fakeClient.emit('error', new Error('EPIPE-client-after-disconnect'));
  assert.equal(conn.state, 'disconnected', '断开后残余 error 不得改写 disconnected 状态');
  assert.ok(
    postDisconnectErrors.some((e) => e.msg === 'ECONNRESET-after-disconnect' && e.ctx === 'post-disconnect-error'),
  );
  assert.ok(
    postDisconnectErrors.some((e) => e.msg === 'EPIPE-client-after-disconnect' && e.ctx === 'post-disconnect-error'),
  );

  const ticksBefore = fake._physicsTicks();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(fake._physicsTicks(), ticksBefore, '断开后库 end 清理必须已停止 physicsTick');
});

await test('McConnection：bot error 与异步事件回调异常完全隔离，不影响其他实体也不崩溃进程', async () => {
  const isolated = [];
  const statesA = [];
  const statesB = [];
  const botA = makeEmitterFakeBot();
  const botB = makeEmitterFakeBot();

  const connA = new McConnection(
    { host: '127.0.0.1', port: 25565, username: 'planaA', offlineMode: true, viewDistance: 32 },
    async () => botA,
    { onIsolatedError: (err, ctx) => isolated.push({ msg: err instanceof Error ? err.message : String(err), ctx }) },
  );
  const connB = new McConnection(
    { host: '127.0.0.1', port: 25565, username: 'planaB', offlineMode: true, viewDistance: 32 },
    async () => botB,
  );

  connA.onStateChange((s, r) => statesA.push({ s, r }));
  connB.onStateChange((s, r) => statesB.push({ s, r }));

  await connA.connect();
  await connB.connect();

  // 订阅同步抛错与异步 rejection 的事件回调
  connA.subscribeBotEvent('chat', () => {
    throw new Error('sync-chat-boom');
  });
  connA.subscribeBotEvent('health', async () => {
    throw new Error('async-health-boom');
  });

  botA.emit('chat', 'Steve', 'hi');
  botA.emit('health');
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(connA.state, 'connected', '普通业务事件回调异常不应断开连接');
  assert.ok(isolated.some((e) => e.msg === 'sync-chat-boom' && e.ctx === 'bot:chat'));
  assert.ok(isolated.some((e) => e.msg === 'async-health-boom' && e.ctx === 'bot:health:async'));

  // botA 触发 error 事件（及退场期二次 error 事件）：绝不抛未捕获异常，仅隔离清理实体 A
  botA.emit('error', new Error('ECONNRESET-A'));
  botA.emit('error', new Error('trailing-socket-error'));

  assert.equal(connA.state, 'lost');
  assert.equal(connA.bot, null, '出错实体 A 的 bot 应已被清理');
  assert.equal(statesA.filter((x) => x.s === 'lost').length, 1, '二次残余 error 不得重复触发 lost');
  assert.ok(isolated.some((e) => e.msg === 'ECONNRESET-A' && e.ctx === 'bot:error'));
  assert.ok(isolated.some((e) => e.msg === 'trailing-socket-error' && e.ctx === 'bot:error:trailing'));

  // 实体 B 完全不受影响
  assert.equal(connB.state, 'connected');
  assert.notEqual(connB.bot, null);
  assert.equal(statesB.filter((x) => x.s === 'lost').length, 0);

  await connA.disconnect();
  await connB.disconnect();
});

await test('McConnection（R2-F9 回归）：服务端主动触发 end 后，bot 与 _client 的残余 error 事件均被 post-end-error 吸收且不抛未捕获异常', async () => {
  const fake = makeEmitterFakeBot();
  const fakeClient = new EventEmitter();
  fake._client = fakeClient;
  const isolated = [];
  const states = [];

  const conn = new McConnection(
    { host: '127.0.0.1', port: 25565, username: 'planaEnd', offlineMode: true, viewDistance: 32 },
    async () => fake,
    {
      onIsolatedError: (err, ctx) => {
        isolated.push({ msg: err instanceof Error ? err.message : String(err), ctx });
      },
    },
  );
  conn.onStateChange((s, r) => states.push({ s, r }));

  await conn.connect();
  assert.equal(conn.state, 'connected');

  // 模拟服务端主动断开（emit 'end'）
  fake.emit('end', 'server-closed');

  assert.equal(conn.state, 'lost');
  assert.equal(conn.bot, null);
  assert.equal(fake.listenerCount('error'), 1, '服务端 end 后 bot 必须保留常驻被动 error 吸收器');
  assert.equal(fakeClient.listenerCount('error'), 1, '服务端 end 后底层 _client 也必须保留常驻被动 error 吸收器');

  // 随后底层 socket / bot 异步抛出 error 必须被安全吸收，绝不触发 Unhandled 'error' event
  fake.emit('error', new Error('ECONNRESET-after-server-end'));
  fakeClient.emit('error', new Error('EPIPE-client-after-server-end'));

  assert.equal(conn.state, 'lost', 'post-end 残余 error 不得篡改连接状态');
  assert.equal(states.filter((x) => x.s === 'lost').length, 1, 'post-end 残余 error 不得重复触发 lost');
  assert.ok(
    isolated.some((e) => e.msg === 'ECONNRESET-after-server-end' && e.ctx === 'post-end-error'),
    `bot 残余 error 必须以 post-end-error 上报，实际：${JSON.stringify(isolated)}`,
  );
  assert.ok(
    isolated.some((e) => e.msg === 'EPIPE-client-after-server-end' && e.ctx === 'post-end-error'),
    `_client 残余 error 必须以 post-end-error 上报，实际：${JSON.stringify(isolated)}`,
  );
});

// ============================================================
// 3. movement 与 world 原语测试
// ============================================================

await test('movement.lookAt：支持 position（正负俯仰角正确）与 handle 解析，且受 checkAlive 急停拦截', async () => {
  const looks = [];
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    async look(yaw, pitch, force) {
      looks.push({ yaw, pitch, force });
    },
  };

  // 看向上方（y=70 > eyeY=65.62）-> pitch 必须 > 0（不带负号）
  const up = await lookAt(bot)(
    { position: { x: 0, y: 70, z: -4 } },
    { checkAlive: () => ({ ok: true }), remainingMs: 5000, now: 1000 },
  );
  assert.equal(up.outcome, 'success');
  assert.ok(looks[0].pitch > 0, `看向上方 pitch 应为正数，实际 ${looks[0].pitch}`);

  // 看向下方（y=60 < eyeY=65.62）-> pitch 必须 < 0
  const down = await lookAt(bot)(
    { position: { x: 0, y: 60, z: -4 } },
    { checkAlive: () => ({ ok: true }), remainingMs: 5000, now: 1000 },
  );
  assert.equal(down.outcome, 'success');
  assert.ok(looks[1].pitch < 0, `看向下方 pitch 应为负数，实际 ${looks[1].pitch}`);

  // 按 handle 解析
  const byHandle = await lookAt(bot)(
    { handle: '42' },
    {
      checkAlive: () => ({ ok: true }),
      remainingMs: 5000,
      now: 1000,
      resolveEntityPosition: (h) => (h === '42' ? { x: 3, y: 64, z: 0, eyeHeight: 1.62 } : null),
    },
  );
  assert.equal(byHandle.outcome, 'success');
  assert.deepEqual(byHandle.output.lookedAt, { x: 3, y: 65.62, z: 0 });

  // 急停拦截
  const halted = await lookAt(bot)(
    { position: { x: 1, y: 65, z: 1 } },
    { checkAlive: () => ({ ok: false, reason: '急停中' }), remainingMs: 5000, now: 1000 },
  );
  assert.equal(halted.outcome, 'invalidated');
});

await test('movement.stepBack：被挡原地不动诚实报 failure；退距不足诚实报 failure；正常后退报 success；急停报 interrupted', async () => {
  // 1. 被挡不动 -> failure
  const blockedBot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    setControlState() {},
  };
  const rBlocked = await stepBack(blockedBot)(
    { distance: 2 },
    { checkAlive: () => ({ ok: true }), remainingMs: 1500, now: 1000 },
  );
  assert.equal(rBlocked.outcome, 'failure');
  assert.match(rBlocked.reason, /没动|挡住|未生效/);

  // 2. 退距不足（要求 2 格只退 0.4 格）-> failure
  const shortState = { x: 0, z: 0 };
  let shortMoved = false;
  const shortBot = {
    entity: {
      position: {
        get x() { return shortState.x; },
        get y() { return 64; },
        get z() { return shortState.z; },
      },
    },
    setControlState(ctrl, on) {
      if (ctrl === 'back' && on && !shortMoved) {
        shortMoved = true;
        shortState.z = 0.4;
      }
    },
  };
  const rShort = await stepBack(shortBot)(
    { distance: 2 },
    { checkAlive: () => ({ ok: true }), remainingMs: 1500, now: 1000 },
  );
  assert.equal(rShort.outcome, 'failure');
  assert.match(rShort.reason, /未达到要求/);

  // 3. 正常退足 2 格并面向威胁
  const okState = { x: 0, z: 0 };
  let lookCalled = false;
  let timer = null;
  const okBot = {
    entity: {
      position: {
        get x() { return okState.x; },
        get y() { return 64; },
        get z() { return okState.z; },
      },
    },
    async look() {
      lookCalled = true;
    },
    setControlState(ctrl, on) {
      if (ctrl === 'back' && on) {
        timer = setInterval(() => {
          okState.z += 0.5;
        }, 25);
      } else if (ctrl === 'back' && !on && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
  const rOk = await stepBack(okBot)(
    { distance: 2, direction: { x: 0, z: -4 } },
    { checkAlive: () => ({ ok: true }), remainingMs: 1500, now: 1000 },
  );
  assert.equal(lookCalled, true, '提供威胁 direction 时应先面向威胁再后退');
  assert.equal(rOk.outcome, 'success');
  assert.ok(rOk.output.retreatedDistance >= 2);

  // 4. 途中急停 -> interrupted
  let alive = true;
  const haltBot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    setControlState(ctrl, on) {
      if (ctrl === 'back' && on) {
        setTimeout(() => {
          alive = false;
        }, 30);
      }
    },
  };
  const rHalted = await stepBack(haltBot)(
    { ticks: 10 },
    { checkAlive: () => (alive ? { ok: true } : { ok: false, reason: 'P0急停' }), remainingMs: 1500, now: 1000 },
  );
  assert.equal(rHalted.outcome, 'interrupted');
});

await test('movement.navigateTo：pathfinder 模式实现完整 4 方法 Goal 且急停立即 stop + setGoal(null) + clearControlStates', async () => {
  let capturedGoal = null;
  const pfEvents = [];
  let cleared = false;
  let alive = true;

  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    setControlState() {},
    clearControlStates() {
      cleared = true;
    },
    pathfinder: {
      setGoal(g) {
        pfEvents.push(['setGoal', g]);
      },
      stop() {
        pfEvents.push(['stop']);
      },
      goto(goal) {
        capturedGoal = goal;
        setTimeout(() => {
          alive = false;
        }, 40);
        return new Promise(() => {}); // 永不 resolve，验证急停可中断
      },
    },
  };

  const res = await navigateTo(bot)(
    { position: { x: 10, y: 64, z: 10 }, timeoutMs: 5000 },
    { checkAlive: () => (alive ? { ok: true } : { ok: false, reason: '急停' }), remainingMs: 5000, now: 1000 },
  );

  assert.equal(res.outcome, 'invalidated');
  assert.ok(capturedGoal !== null);
  assert.equal(typeof capturedGoal.heuristic, 'function');
  assert.equal(typeof capturedGoal.isEnd, 'function');
  assert.equal(typeof capturedGoal.hasChanged, 'function');
  assert.equal(typeof capturedGoal.isValid, 'function');
  assert.equal(capturedGoal.isValid(), true);
  assert.equal(cleared, true);
  assert.ok(pfEvents.some((e) => e[0] === 'setGoal' && e[1] === null));
  assert.ok(pfEvents.some((e) => e[0] === 'stop'));
});

await test('world.digBlock：与 canDigBlock 共用解析、先调 lookAt 再 dig、方块未变诚实报 outcomeUnknown', async () => {
  const blocks = new Map([['5,64,6', 'stone']]);
  const order = [];

  const bot = {
    entity: {
      position: {
        x: 5,
        y: 64,
        z: 5,
        offset(dx, dy, dz) {
          return { x: 5 + dx, y: 64 + dy, z: 5 + dz };
        },
      },
    },
    heldItem: { name: 'iron_pickaxe', count: 1 },
    blockAt(pos) {
      const key = `${pos.x},${pos.y},${pos.z}`;
      const name = blocks.get(key);
      if (name === undefined) return null;
      return { name, diggable: name !== 'bedrock' && name !== 'air', boundingBox: name === 'air' ? 'empty' : 'block', position: { x: pos.x, y: pos.y, z: pos.z } };
    },
    async lookAt(pos) {
      order.push(['lookAt', pos.x, pos.y, pos.z]);
    },
    async dig(blk) {
      order.push(['dig', blk.name]);
      blocks.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, 'air');
    },
    async placeBlock() {},
    async attack() {},
    async equip() {},
    entityById: () => null,
    itemByName: () => null,
    async waitForTicks() {},
    chat() {},
  };

  const ctx = { checkAlive: () => ({ ok: true }), remainingMs: 5000, now: 1000 };
  const resolved = resolveDigTarget(bot, { x: 5, y: 64, z: 6 });
  const can = await canDigBlock(bot)({ x: 5, y: 64, z: 6 }, ctx);
  assert.equal(resolved.ok, true);
  assert.equal(can.outcome, 'success');

  const dug = await digBlock(bot)({ x: 5, y: 64, z: 6 }, ctx);
  assert.equal(dug.outcome, 'success');
  assert.equal(dug.output.before, 'stone');
  assert.equal(dug.output.after, 'air');
  assert.equal(order[0][0], 'lookAt', 'dig 前必须先调用 lookAt');
  assert.equal(order[1][0], 'dig');
  assert.deepEqual(order[0].slice(1), [5.5, 64.5, 6.5]);

  // 服务器吞包：dig 返回但方块仍是 stone -> 诚实报 outcomeUnknown
  blocks.set('5,64,6', 'stone');
  bot.dig = async () => {};
  const unknown = await digBlock(bot)({ x: 5, y: 64, z: 6 }, ctx);
  assert.equal(unknown.outcome, 'outcomeUnknown');
});

await test('world.placeBlock：防自封 AABB 拦截脚格/头格/跨格边缘/半砖头顶，合法邻格可放置', async () => {
  const makePlaceBot = (selfPos, initialBlocks) => {
    const blocks = new Map(initialBlocks);
    return {
      blocks,
      bot: {
        entity: { position: selfPos },
        heldItem: { name: 'cobblestone', count: 16 },
        blockAt(pos) {
          const name = blocks.get(`${pos.x},${pos.y},${pos.z}`);
          if (name === undefined) return null;
          return { name, diggable: true, boundingBox: name === 'air' ? 'empty' : 'block', position: { x: pos.x, y: pos.y, z: pos.z } };
        },
        async dig() {},
        async placeBlock(ref, face) {
          blocks.set(`${ref.position.x + face.x},${ref.position.y + face.y},${ref.position.z + face.z}`, 'cobblestone');
        },
        async attack() {},
        async equip() {},
        entityById: () => null,
        itemByName: () => null,
        async waitForTicks() {},
        chat() {},
      },
    };
  };

  const ctx = { checkAlive: () => ({ ok: true }), remainingMs: 5000, now: 1000 };

  // 1. 跨格边缘自封：站 (0.9, 64, 0.5)，半宽 0.3 -> maxX=1.2 与 (1,64,0) 重叠
  const edge = makePlaceBot({ x: 0.9, y: 64, z: 0.5 }, [
    ['1,64,0', 'air'],
    ['1,63,0', 'stone'],
  ]);
  const rEdge = await placeBlock(edge.bot)({ x: 1, y: 64, z: 0 }, ctx);
  assert.equal(rEdge.outcome, 'failure');
  assert.match(rEdge.reason, /封住/);

  // 2. 半砖上头顶自封：站 (0.5, 64.5, 0.5)，身高 1.8 -> maxY=66.3 与 (0,66,0) 重叠
  const slab = makePlaceBot({ x: 0.5, y: 64.5, z: 0.5 }, [
    ['0,66,0', 'air'],
    ['0,65,0', 'stone'],
  ]);
  const rSlab = await placeBlock(slab.bot)({ x: 0, y: 66, z: 0 }, ctx);
  assert.equal(rSlab.outcome, 'failure');
  assert.match(rSlab.reason, /封住/);

  // 3. 合法邻格：站 (0.5, 64, 0.5)，放 (2, 64, 0)，下方有石头支撑 -> success
  const ok = makePlaceBot({ x: 0.5, y: 64, z: 0.5 }, [
    ['2,64,0', 'air'],
    ['2,63,0', 'stone'],
  ]);
  const rOk = await placeBlock(ok.bot)({ x: 2, y: 64, z: 0 }, ctx);
  assert.equal(rOk.outcome, 'success');
  assert.equal(rOk.output.placed, 'cobblestone');
});

await test('world.attackEntity & waitTicks：近战超距报 failure、切片等待急停立即中断', async () => {
  const ticksSlices = [];
  let alive = true;
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    heldItem: null,
    blockAt: () => null,
    async dig() {},
    async placeBlock() {},
    async attack() {},
    async equip() {},
    entityById: (id) => (id === 7 ? { id: 7, position: { x: 8, y: 64, z: 0 } } : null),
    itemByName: () => ({ name: 'torch' }),
    async waitForTicks(n) {
      ticksSlices.push(n);
      if (ticksSlices.length === 2) alive = false;
    },
    chat() {},
  };

  const farAtk = await attackEntity(bot)(
    { handle: '7' },
    { checkAlive: () => ({ ok: true }), remainingMs: 5000, now: 1000 },
  );
  assert.equal(farAtk.outcome, 'failure', '超近战范围 4 格应报 failure 而非 invalidated');

  const eq = await equipItem(bot)(
    { itemName: 'torch' },
    { checkAlive: () => ({ ok: true }), remainingMs: 5000, now: 1000 },
  );
  assert.equal(eq.outcome, 'success');

  const waited = await waitTicks(bot)(
    { ticks: 10 },
    { checkAlive: () => (alive ? { ok: true } : { ok: false, reason: 'P0急停' }), remainingMs: 5000, now: 1000 },
  );
  assert.equal(waited.outcome, 'interrupted');
  assert.deepEqual(ticksSlices, [2, 2], '每片最多 2 tick，第 2 片后应立即中断');
  assert.equal(waited.output.waited, 4);
});

// ============================================================
// 4. ReflexEngine + ReflexExecutor + McReflexChannels + pumpReflex + PerEntityHaltBarrier
// ============================================================

await test('McReflexChannels：高风险来源（player/knownAlly/unknown）严禁开启攻击，政策按实体隔离', () => {
  const channels = new McReflexChannels();
  const base = mcDefaultReflexPolicy();

  // 试图给 on-player-damage 开 allowAttack -> 必被拒
  const badPlayer = channels.setChannelPolicy('e1', 'on-player-damage', {
    enabled: true,
    prefer: ['retreat-step'],
    allowAttack: true,
  });
  assert.equal(badPlayer.ok, false);
  assert.equal(badPlayer.reason, 'invalid-policy');

  // 试图给 on-unknown-damage 开 allowAttack -> 必被拒
  const badUnknown = channels.setChannelPolicy('e1', 'on-unknown-damage', {
    enabled: true,
    prefer: ['retreat-step'],
    allowAttack: true,
  });
  assert.equal(badUnknown.ok, false);

  // 校验含 knownAlly 的自定义通道开 allowAttack -> 必被拒
  const customChannels = [
    ...mcReflexChannels(),
    {
      id: 'on-ally',
      type: 'encounter',
      sourceClasses: ['knownAlly'],
      priority: 50,
      triggers: [{ event: 'entity-nearby' }],
      candidates: ['look-source'],
      attackCandidates: [],
      l1Candidate: 'look-source',
      fallback: 'look-source',
      maxDurationMs: 500,
      cooldownMs: 1000,
      exitHoldMs: 1000,
    },
  ];
  const allyVerdict = validateMcPolicy(
    {
      channels: {
        ...base.channels,
        'on-ally': { enabled: true, prefer: ['look-source'], allowAttack: true },
      },
      afterReflex: base.afterReflex,
    },
    customChannels,
  );
  assert.equal(allyVerdict, 'attack-on-risky-source');

  // 合法禁用 e1 的 on-player-approach，不影响 e2
  const okUpdate = channels.setChannelPolicy('e1', 'on-player-approach', {
    enabled: false,
    prefer: ['look-source'],
    allowAttack: false,
  });
  assert.equal(okUpdate.ok, true);
  assert.equal(channels.policyOf('e1').policy.channels['on-player-approach']?.enabled, false);
  assert.equal(channels.policyOf('e2').policy.channels['on-player-approach']?.enabled, true);
});

await test('ReflexEngine + pumpReflex：unknown/passive 不误判 hostileMob；玩家伤害走非攻击撤退；oneShot 多次受击均可复位重触发', async () => {
  const channels = new McReflexChannels();
  const engine = new ReflexEngine({
    channels: channels.channels(),
    candidates: channels.candidateMap(),
  });
  const haltBarrier = new PerEntityHaltBarrier('e1');

  let currentNow = 10_000;
  let currentHealth = 20;
  let observed = [
    { handle: '50', displayName: 'Mystery', category: null, position: { x: 2, y: 64, z: 0 }, distance: 2 },
    { handle: '51', displayName: 'Cow', category: 'passive', position: { x: 2, y: 64, z: 1 }, distance: 2.2 },
    { handle: '52', displayName: 'Ally', category: 'knownAlly', position: { x: 2, y: 64, z: -1 }, distance: 2.2 },
  ];

  const lastHealth = new Map();
  const lastThreats = new Map();
  const damageMarkers = new Map();
  const owner = {};

  const deps = {
    owner,
    connectionOf: () => ({
      vitals: () => ({ health: currentHealth, food: 20, airborne: false, position: { x: 0, y: 64, z: 0 } }),
      observe: async () => observed,
    }),
    reflex: channels,
    engineFor: () => engine,
    haltBarrierFor: () => haltBarrier,
    resolveEntityPosition: () => null,
    now: () => currentNow,
    lastHealth,
    lastThreats,
    damageMarkers,
  };

  // 1. 周围仅有 unknown / passive / knownAlly -> 零信号、零触发
  const f0 = await pumpReflex('e1', deps);
  assert.equal(f0.length, 0, 'unknown/passive/knownAlly 近距绝不触发反射');

  // 2. 玩家 Alice 靠近并打一下 -> 走 on-player-damage（非攻击 retreat-step），绝不是 hostileMob 或 attack
  observed = [
    { handle: '10', displayName: 'Alice', category: 'player', position: { x: 2, y: 64, z: 0 }, distance: 2 },
  ];
  currentHealth = 16;
  damageMarkers.set('e1', {
    sourceHandle: '10',
    sourceName: 'Alice',
    rawEntity: { type: 'player', name: 'Alice' },
  });
  currentNow = 12_000;
  const f1 = await pumpReflex('e1', deps);
  const playerDmg = f1.find((d) => d.channel.id === 'on-player-damage');
  assert.ok(playerDmg !== undefined, '玩家造成伤害必须触发 on-player-damage');
  assert.equal(playerDmg.candidate.id, 'retreat-step');
  assert.equal(playerDmg.signal.sourceClass, 'player');
  assert.equal(playerDmg.signal.oneShot, true);
  assert.equal(playerDmg.channel.attackCandidates.length, 0);

  // 3. 冷却期内（+500ms < 1500ms）再次挨玩家打 -> 受冷却保护不连发
  currentHealth = 12;
  damageMarkers.set('e1', {
    sourceHandle: '10',
    sourceName: 'Alice',
    rawEntity: { type: 'player', name: 'Alice' },
  });
  currentNow = 12_500;
  const fCooldown = await pumpReflex('e1', deps);
  assert.equal(fCooldown.some((d) => d.channel.id === 'on-player-damage'), false, '冷却期内不应重复 fire');

  // 4. 冷却过后（+2000ms）再次挨玩家打 -> 因 oneShot=true episode 已复位，必须再次 fire！
  currentHealth = 8;
  damageMarkers.set('e1', {
    sourceHandle: '10',
    sourceName: 'Alice',
    rawEntity: { type: 'player', name: 'Alice' },
  });
  currentNow = 14_500;
  const f2 = await pumpReflex('e1', deps);
  assert.equal(f2.some((d) => d.channel.id === 'on-player-damage'), true, 'oneShot 伤害冷却后第二次受击必须再次 fire');

  // 5. 无攻击者环境伤害（摔伤/灼烧）-> 走 on-unknown-damage，绝不推断为 hostileMob
  observed = [];
  currentHealth = 6;
  damageMarkers.set('e1', null);
  currentNow = 17_000;
  const fUnknown = await pumpReflex('e1', deps);
  assert.equal(fUnknown.length, 1);
  assert.equal(fUnknown[0].channel.id, 'on-unknown-damage');
  assert.equal(fUnknown[0].signal.sourceClass, 'unknown');
  assert.equal(fUnknown[0].candidate.id, 'retreat-step');
});

await test('ReflexExecutor + PerEntityHaltBarrier：P1 抢占 P2、探针拦岩浆、P0 急停压制所有反射与监听器隔离', async () => {
  const channels = new McReflexChannels();
  const halt = new PerEntityHaltBarrier('e1');
  const haltLog = [];

  halt.onHalt(() => {
    throw new Error('bad-listener-should-not-block');
  });
  halt.onHalt((ev) => {
    haltLog.push(`worker-terminated:${ev.reason}`);
  });
  halt.onHalt(() => {
    haltLog.push('controls-cleared');
  });

  const order = [];
  const primitives = new PrimitiveRegistry();
  const botState = { x: 0, z: 0 };
  let moveTimer = null;
  const bot = {
    entity: {
      position: {
        get x() { return botState.x; },
        get y() { return 64; },
        get z() { return botState.z; },
      },
    },
    heldItem: null,
    blockAt(pos) {
      if (pos.x === -2 && pos.y === 64 && pos.z === 0) {
        return { name: 'lava', diggable: false, boundingBox: 'empty' };
      }
      return { name: 'air', diggable: false, boundingBox: 'empty' };
    },
    async look() {},
    setControlState(ctrl, on) {
      if (ctrl === 'back' && on) {
        moveTimer = setInterval(() => {
          botState.x -= 0.6;
        }, 20);
      } else if (ctrl === 'back' && !on && moveTimer !== null) {
        clearInterval(moveTimer);
        moveTimer = null;
      }
    },
    clearControlStates() {},
    async dig() {},
    async placeBlock() {},
    async attack() {},
    async equip() {},
    entityById: () => null,
    itemByName: () => null,
    async waitForTicks() {},
    chat() {},
  };

  primitives.register(
    {
      id: 'can-move-to',
      effect: 'read-only',
      resources: [],
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      defaultTimeoutMs: 200,
      guard: null,
    },
    canMoveTo(bot),
  );
  primitives.register(
    {
      id: 'step-back',
      effect: 'continuous-control',
      resources: ['movement'],
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      defaultTimeoutMs: 1500,
      guard: null,
    },
    async (args, ctx) => {
      order.push('execute:step-back');
      return stepBack(bot)(args, ctx);
    },
  );
  primitives.register(
    {
      id: 'hold-guard',
      effect: 'continuous-control',
      resources: ['movement', 'hands'],
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      defaultTimeoutMs: 3000,
      guard: null,
    },
    holdGuard(bot),
  );

  const execDeps = {
    primitives,
    haltOf: () => halt,
    allowAction: () => null,
    now: () => 20_000,
    preempt: async (_entityId, candidateId) => {
      order.push(`preempt:${candidateId}`);
    },
  };

  const retreatCandidate = channels.candidate('retreat-step');
  assert.ok(retreatCandidate !== null);

  // 1. 退避落点 (-2, 64, 0) 是岩浆 -> can-move-to 探针拒绝，不执行后退！
  const lavaSignal = {
    eventId: 'ev-lava',
    observedAt: new Date(20_000).toISOString(),
    sourceClass: 'hostileMob',
    sourceHandle: 'z1',
    channelId: 'on-damaged',
    threatActive: true,
    oneShot: true,
    facts: {
      distance: 2,
      threatDirection: { x: 2, z: 0 },
      retreatTarget: { x: -2, y: 64, z: 0 },
    },
  };
  const lavaRes = await executeReflexCandidate(execDeps, retreatCandidate, lavaSignal, 'e1');
  assert.equal(lavaRes.executed, false, '退避落点是岩浆时探针必须否决');
  assert.match(String(lavaRes.reason), /可行性不通过/);

  // 2. 退避落点 (0, 64, -2) 为安全空气 -> 先 P1 抢占 P2，再执行 step-back
  const safeSignal = {
    eventId: 'ev-safe',
    observedAt: new Date(20_000).toISOString(),
    sourceClass: 'hostileMob',
    sourceHandle: 'z1',
    channelId: 'on-damaged',
    threatActive: true,
    oneShot: true,
    facts: {
      distance: 2,
      threatDirection: { x: 2, z: 0 },
      retreatTarget: { x: 0, y: 64, z: -2 },
    },
  };
  const okRes = await executeReflexCandidate(execDeps, retreatCandidate, safeSignal, 'e1');
  assert.equal(okRes.executed, true);
  assert.equal(okRes.result?.outcome, 'success');
  assert.deepEqual(order, ['preempt:retreat-step', 'execute:step-back'], 'P1 必须先抢占 P2 再执行');

  // 3. P0 急停触发：通知所有监听器（坏监听器不阻塞后续监听器）且阻断后续反射执行与引擎判定
  halt.addUnresolvedAction('in-flight-1');
  halt.halt('user-emergency-stop');
  assert.equal(halt.isHalted, true);
  assert.deepEqual(haltLog, ['worker-terminated:user-emergency-stop', 'controls-cleared']);

  // 未停稳前不能解除急停
  const prematureUnhalt = halt.unhalt();
  assert.equal(prematureUnhalt.ok, false);

  // 急停期间 ReflexExecutor 拒绝执行
  const haltedExec = await executeReflexCandidate(execDeps, retreatCandidate, safeSignal, 'e1');
  assert.equal(haltedExec.executed, false);
  assert.match(String(haltedExec.reason), /急停/);

  // 急停期间 ReflexEngine 抑制信号
  const engine = new ReflexEngine({
    channels: channels.channels(),
    candidates: channels.candidateMap(),
  });
  engine.setHalted(halt.isHalted);
  const haltedDecision = engine.observe(safeSignal, 25_000);
  assert.equal(haltedDecision.kind, 'suppressed');
  assert.equal(haltedDecision.reason, 'halted');

  // 动作停稳后解除急停
  halt.markActionStopped('in-flight-1');
  assert.equal(halt.unhalt().ok, true);
  assert.equal(halt.isHalted, false);

  // HaltBarrierRegistry 全局急停联动
  const registry = new HaltBarrierRegistry();
  const bA = registry.forEntity('eA');
  const bB = registry.forEntity('eB');
  registry.haltAll('kernel-halt');
  assert.equal(bA.isHalted, true);
  assert.equal(bB.isHalted, true);
  registry.unhaltAll();
  assert.equal(bA.isHalted, false);
  assert.equal(bB.isHalted, false);
});

// ============================================================
// 5. McNarrativeTracker + SlotEmitter 测试
// ============================================================

await test('McNarrativeTracker + SlotEmitter：状态槽去重/clear/75%保活、6 类叙事、独立冷却、实体隔离与 clearBody 清理', () => {
  const slotEmitter = new SlotEmitter();
  const s1 = slotEmitter.propose('e1', {
    key: 'self.vitals',
    title: '自身状态',
    text: '生命 20/20',
    ttlMs: 10_000,
    minIntervalMs: 1_000,
    nowMs: 1_000,
  });
  assert.equal(s1.emit, true);
  // 相同内容未到 75% TTL 去重
  assert.equal(
    slotEmitter.propose('e1', { key: 'self.vitals', title: '自身状态', text: '生命 20/20', ttlMs: 10_000, nowMs: 5_000 }).emit,
    false,
  );
  // 超过 75% TTL 放行保活刷新
  const sKeep = slotEmitter.propose('e1', {
    key: 'self.vitals',
    title: '自身状态',
    text: '生命 20/20',
    ttlMs: 10_000,
    nowMs: 9_000,
  });
  assert.equal(sKeep.emit, true);
  assert.ok(sKeep.emitSeq > s1.emitSeq);

  const tracker = new McNarrativeTracker();

  // 实体 A 首帧：输出 self.vitals + scene.nearby，工具残血 4/250 -> tool.wear
  const t1 = tracker.evaluateTick({
    entityId: 'entity-A',
    vitals: { health: 20, food: 20, airborne: false, position: { x: 1, y: 64, z: 2 } },
    observed: [{ handle: 'p1', displayName: 'Steve', category: 'player', distance: 5 }],
    extras: {
      heldItem: { name: 'iron_pickaxe', count: 1, durabilityUsed: 246, maxDurability: 250 },
      timeOfDay: 6000,
      day: 1,
    },
    nowMs: 1_000,
    occurredAt: '2026-11-27T12:00:01.000Z',
  });
  assert.equal(t1.vitalsSlot?.key, 'self.vitals');
  assert.equal(t1.vitalsSlot?.mode, 'replace');
  assert.equal(t1.sceneSlot?.key, 'scene.nearby');
  assert.match(t1.sceneSlot.text, /Steve/);
  assert.equal(t1.narratives.length, 1);
  assert.equal(t1.narratives[0].category, 'tool.wear');
  assert.equal(t1.narratives[0].entityId, 'entity-A');
  assert.equal('body' in t1.narratives[0], false, '应输出干净本地 McNarrativeEvent，不含 wisp-plugin/2 RPC 信封');

  // 2 秒后（仍在 tool.wear 25s 冷却期内）：工具损坏 + 重创掉到 4/20 + 入夜 + Steve 离开视野
  const t2 = tracker.evaluateTick({
    entityId: 'entity-A',
    vitals: { health: 4, food: 18, airborne: false, position: { x: 1, y: 64, z: 2 } },
    observed: [],
    extras: { heldItem: null, timeOfDay: 12_500, day: 1 },
    nowMs: 3_000,
    occurredAt: '2026-11-27T12:00:03.000Z',
  });
  assert.equal(t2.sceneSlot?.mode, 'clear', '周围清空后 scene.nearby 应发 clear');
  const cats = t2.narratives.map((n) => n.category);
  assert.ok(cats.includes('vitals.critical'), '掉到 4/20 必须触发 vitals.critical');
  assert.ok(cats.includes('tool.broke'), 'tool.broke 独立冷却不得被 tool.wear 冷却吞掉');
  assert.ok(cats.includes('companion.distance'), 'Steve 脱离视野应触发 companion.distance');
  assert.ok(cats.includes('world.dusk'), '白天转黄昏应触发 world.dusk');
  const crit = t2.narratives.find((n) => n.category === 'vitals.critical');
  assert.equal(crit?.salience, 'critical');

  // 超过 vitals.critical 冷却期后，若血量仍停留在相同低血量 4/20（未继续掉血），不得重复刷屏；继续掉血到 2/20 才再次触发
  const sameLowTick = tracker.evaluateTick({
    entityId: 'entity-A',
    vitals: { health: 4, food: 18, airborne: false, position: { x: 1, y: 64, z: 2 } },
    observed: [],
    extras: { heldItem: null, timeOfDay: 13_000, day: 1 },
    nowMs: 120_000,
    occurredAt: '2026-11-27T12:02:00.000Z',
  });
  assert.equal(
    sameLowTick.narratives.some((n) => n.category === 'vitals.critical'),
    false,
    '低血量维持不变时即使过冷却期也不得重复触发 vitals.critical 刷屏',
  );
  const furtherDropTick = tracker.evaluateTick({
    entityId: 'entity-A',
    vitals: { health: 2, food: 18, airborne: false, position: { x: 1, y: 64, z: 2 } },
    observed: [],
    extras: { heldItem: null, timeOfDay: 13_100, day: 1 },
    nowMs: 121_000,
    occurredAt: '2026-11-27T12:02:01.000Z',
  });
  assert.equal(
    furtherDropTick.narratives.some((n) => n.category === 'vitals.critical'),
    true,
    '过冷却期后若血量继续下降 >= 1，应重新触发 vitals.critical',
  );

  // 实体 B 隔离：独立状态槽与冷却，不受实体 A 影响
  const tb = tracker.evaluateTick({
    entityId: 'entity-B',
    vitals: { health: 4, food: 20, airborne: false, position: { x: 10, y: 64, z: 10 } },
    observed: [],
    extras: { heldItem: null, timeOfDay: 6000, day: 1 },
    nowMs: 3_500,
    occurredAt: '2026-11-27T12:00:03.500Z',
  });
  assert.equal(tb.vitalsSlot?.key, 'self.vitals');
  assert.equal(tb.narratives.some((n) => n.category === 'vitals.critical'), true, '实体 B 不受实体 A 冷却影响');

  // 反射脱险与活动汇报叙事
  const esc = tracker.recordReflexOutcome({
    entityId: 'entity-A',
    channelId: 'on-damaged',
    candidateId: 'retreat-step',
    sourceClass: 'hostileMob',
    trigger: 'damaged',
    executed: true,
    outcome: 'success',
    retreatedDistance: 2.1,
    nowMs: 4_000,
    occurredAt: '2026-11-27T12:00:04.000Z',
  });
  assert.ok(esc !== null);
  assert.equal(esc.category, 'reflex.escape');
  assert.equal(esc.text.includes('retreat-step'), false);

  const act = tracker.recordActivityOutcome({
    entityId: 'entity-A',
    behaviorName: 'mine_visible_block',
    state: 'succeeded',
    output: { block: 'oak_log' },
    nowMs: 4_500,
    occurredAt: '2026-11-27T12:00:04.500Z',
  });
  assert.ok(act !== null);
  assert.equal(act.category, 'activity.outcome');
  assert.match(act.text, /橡木原木/);

  // 断线帧（仅 timeOfDay，核心体征全空）清空 self.vitals 且绝不误报 tool.broke
  const dc = tracker.evaluateTick({
    entityId: 'entity-B',
    vitals: emptyVitals(),
    observed: [],
    extras: { heldItem: null, timeOfDay: 7000, day: 1 },
    nowMs: 5_000,
    occurredAt: '2026-11-27T12:00:05.000Z',
  });
  assert.equal(dc.vitalsSlot?.mode, 'clear');
  assert.equal(dc.narratives.length, 0);

  // clearBody 仅清理实体 A，重入后能重新产出 self.vitals；实体 B 保持独立
  assert.notEqual(tracker.currentSlots('entity-A').selfVitals, null);
  tracker.clearBody('entity-A');
  assert.equal(tracker.currentSlots('entity-A').selfVitals, null);

  const reenterA = tracker.evaluateTick({
    entityId: 'entity-A',
    vitals: { health: 4, food: 18, airborne: false, position: { x: 1, y: 64, z: 2 } },
    observed: [],
    extras: { heldItem: null, timeOfDay: 12_500, day: 1 },
    nowMs: 5_200,
    occurredAt: '2026-11-27T12:00:05.200Z',
  });
  assert.equal(reenterA.vitalsSlot?.key, 'self.vitals', 'clearBody 后实体 A 重入应重新产出状态槽');
  assert.equal(reenterA.narratives.some((n) => n.category === 'vitals.critical'), true, 'clearBody 后实体 A 冷却应已清零');
  assert.equal(describeMcTimeOfDay(12_500), '黄昏');
});

await test('R2 真实 mineflayer-pathfinder + makeMineflayerFactory：禁用乱搭块、关门与深坑跳落(maxDropDown=2)', async () => {
  const requireHere = createRequire(import.meta.url);
  const pfEntry = requireHere.resolve('mineflayer-pathfinder');
  const requirePf = createRequire(pfEntry);
  const createRegistry = requirePf('prismarine-registry');
  const createBlock = requirePf('prismarine-block');

  const registry = createRegistry('1.21.1');
  const Block = createBlock(registry);

  const world = new Map();
  const setBlock = (x, y, z, name) => {
    world.set(`${x},${y},${z}`, { name, x, y, z });
  };

  // 构建 z=0 通道（z=-1 与 z=1 在 x=2..4 加 2 格高石墙防止绕开沟壑）：
  // 1) x=0..6 全在 y=62 有底石；y=63 为主路石块，但在 x=3 缺 1 格形成 1 格深小沟（应可通过 1 格下走+上跳跨过）
  for (let x = -1; x <= 7; x += 1) {
    for (let z = -1; z <= 1; z += 1) {
      setBlock(x, 62, z, 'stone');
      setBlock(x, 63, z, 'stone');
    }
  }
  // x=3, z=0 挖 1 格深小沟（y=63 air, y=62 stone floor -> 1 格台阶），z=±1 加墙防止斜穿
  setBlock(3, 63, 0, 'air');
  for (const x of [2, 3, 4]) {
    setBlock(x, 64, -1, 'stone');
    setBlock(x, 65, -1, 'stone');
    setBlock(x, 64, 1, 'stone');
    setBlock(x, 65, 1, 'stone');
  }

  let fakeBot;
  let capturedCreateOpts;
  const factory = makeMineflayerFactory((createOpts) => {
    capturedCreateOpts = createOpts;
    const bot = new EventEmitter();
    bot.version = '1.21.1';
    bot.game = { minY: -64 };
    bot.registry = registry;
    bot.entities = {};
    bot.entity = {
      position: new Vec3(0.5, 64, 0.5),
      velocity: new Vec3(0, 0, 0),
      onGround: true,
      isInWater: false,
      isInLava: false,
      isInWeb: false,
      isCollidedHorizontally: false,
      isCollidedVertically: false,
      elytraFlying: false,
      effects: {},
      yaw: 0,
      pitch: 0,
    };
    bot.controlState = {
      forward: false,
      back: false,
      left: false,
      right: false,
      jump: false,
      sprint: false,
      sneak: false,
    };
    bot.inventory = {
      items: () => [{ type: registry.itemsByName.dirt.id, name: 'dirt', count: 16 }],
    };
    bot.blockAt = (pos) => {
      const x = Math.floor(pos.x);
      const y = Math.floor(pos.y);
      const z = Math.floor(pos.z);
      const entry = world.get(`${x},${y},${z}`);
      const def = entry
        ? registry.blocksByName[entry.name]
        : y <= 59
          ? registry.blocksByName.stone
          : registry.blocksByName.air;
      const b = Block.fromStateId(def.minStateId, 0);
      b.position = new Vec3(x, y, z);
      return b;
    };
    bot.loadPlugin = (plugin) => plugin(bot);
    fakeBot = bot;
    queueMicrotask(() => {
      bot.emit('inject_allowed');
      bot.emit('spawn');
    });
    return bot;
  });

  await factory({
    host: '127.0.0.1',
    port: 25565,
    username: 'R2Bot',
    offlineMode: true,
    viewDistance: 8,
  });

  assert.equal(capturedCreateOpts?.respawn, false, 'makeMineflayerFactory 必须显式传 respawn: false 将复活发包交由 CharacterRuntime 管理');
  assert.ok(fakeBot.pathfinder?.movements, 'makeMineflayerFactory 必须注入真实 movements');
  const m = fakeBot.pathfinder.movements;
  assert.equal(m.scafoldingBlocks.length, 0, 'scafoldingBlocks 必须为空');
  assert.equal(m.canOpenDoors, false, 'canOpenDoors 必须关闭');
  assert.equal(m.maxDropDown, 2, 'maxDropDown 必须限制为 2（禁止主动跳下 >=2 格深坑）');
  assert.equal(m.infiniteLiquidDropdownDistance, false, 'infiniteLiquidDropdownDistance 必须关闭');
  assert.equal(fakeBot.pathfinder.LOSWhenPlacingBlocks, false, 'LOSWhenPlacingBlocks 必须关闭');

  const path1 = fakeBot.pathfinder.getPathTo(m, makeNearGoal(6.5, 64, 0.5, 1.5, 2));
  assert.equal(path1.status, 'success', '1 格台阶沟壑应能正常走下+跳上通过');
  const placedIn1BlockStep = path1.path.filter((node) => (node.toPlace?.length ?? 0) > 0);
  assert.equal(placedIn1BlockStep.length, 0, '即使背包带 16 个 dirt，常规寻路也绝不产生乱搭方块动作');

  // 将 x=3 掏深为 3 格落差深坑（y=63,62,61 air，floor 在 y=60 -> node.y(64) - blockLand.y(60) = 4 > maxDropDown=2）
  setBlock(3, 62, 0, 'air');
  setBlock(3, 61, 0, 'air');
  setBlock(3, 60, 0, 'air');
  setBlock(3, 59, 0, 'stone');
  const path3Drop = fakeBot.pathfinder.getPathTo(m, makeNearGoal(6.5, 64, 0.5, 1.5, 2));
  assert.equal(path3Drop.status, 'noPath', '3 格深坑不可靠瞎搭方块跨越，也不能主动跳入');
  assert.equal(
    path3Drop.path.some((node) => (node.toPlace?.length ?? 0) > 0),
    false,
    '无路深坑前 pathfinder 仍不得产生 toPlace',
  );
});

await test('movement.makeNearGoal / makeDynamicNearGoal & followEntity：零死区、hasChanged 增量更新与 noPath 提前退出', async () => {
  const offsets = [
    { x: 10.1, z: 20.1 },
    { x: 10.5, z: 20.5 },
    { x: 10.92, z: 20.88 },
    { x: -3.25, z: -7.75 },
  ];
  for (const { x, z } of offsets) {
    for (const tol of [0.5, 1.2, 1.44, 1.5, 2.5, 4.0]) {
      const g = makeNearGoal(x, 64, z, tol, 2);
      assert.equal(
        g.isEnd({ x: Math.floor(x), y: 64, z: Math.floor(z) }),
        true,
        `目标所在格 (${Math.floor(x)},${Math.floor(z)}) 在 tolerance=${tol} 下必须可达`,
      );
      if (tol >= 1.44) {
        const fx = Math.floor(x);
        const fz = Math.floor(z);
        for (let nx = fx - 5; nx <= fx + 5; nx += 1) {
          for (let nz = fz - 5; nz <= fz + 5; nz += 1) {
            if (g.isEnd({ x: nx, y: 64, z: nz })) {
              const dist = Math.hypot(nx + 0.5 - x, nz + 0.5 - z);
              assert.ok(dist <= tol, `零死区校验失败: tol=${tol}, dist=${dist.toFixed(3)}`);
            }
          }
        }
      }
    }
  }

  const dyn = makeDynamicNearGoal(10, 64, 20, 3, 2);
  assert.equal(dyn.hasChanged(), false);
  dyn.updateTarget(11.2, 64, 20.5);
  assert.equal(dyn.hasChanged(), true);
  assert.equal(dyn.hasChanged(), false);
  assert.equal(dyn.wasHasChangedPolled(), true);

  // followEntity：Mock pathfinder 若周期轮询 goal.hasChanged()，偏移 >= 1.5 触发 updateTarget（只设置 1 次 setGoal）
  let setGoalCalls = 0;
  let clearedCount = 0;
  let hasChangedTrueCount = 0;
  const targetPos = { x: 15, y: 64, z: 20 };
  const smoothBot = new EventEmitter();
  smoothBot.entity = { position: new Vec3(0, 64, 0), yaw: 0, pitch: 0 };
  smoothBot.entities = { p1: { id: 'p1', username: 'Steve', type: 'player', position: new Vec3(15, 64, 20) } };
  smoothBot.clearControlStates = () => {};
  smoothBot.pathfinder = {
    goal: null,
    isMoving: () => true,
    setGoal: (g) => {
      if (g === null) {
        clearedCount += 1;
        smoothBot.pathfinder.goal = null;
      } else {
        setGoalCalls += 1;
        smoothBot.pathfinder.goal = g;
      }
    },
    stop: () => {},
  };

  const pollTimer = setInterval(() => {
    if (smoothBot.pathfinder.goal?.hasChanged() === true) {
      hasChangedTrueCount += 1;
    }
  }, 20);
  setTimeout(() => {
    targetPos.x = 17.5;
    smoothBot.entities.p1.position = new Vec3(17.5, 64, 20);
  }, 60);
  setTimeout(() => {
    smoothBot.entity.position = new Vec3(16.0, 64, 20);
  }, 190);

  try {
    const smoothRes = await followEntity(smoothBot, (h) =>
      h === 'p1' ? { position: { ...targetPos }, eyeHeight: 1.62 } : null,
    )(
      { handle: 'p1', distance: 3, timeoutMs: 2500 },
      { remainingMs: 2500, now: Date.now(), checkAlive: () => ({ ok: true }) },
    );
    assert.equal(smoothRes.outcome, 'success');
    assert.equal(hasChangedTrueCount, 1, '目标偏移 >= 1.5 格时 hasChanged() 必须触发一次 true');
    assert.equal(setGoalCalls, 1, '支持 hasChanged() 时仅在起始设置 1 次 dynamic Goal');
    assert.ok(clearedCount >= 1);
  } finally {
    clearInterval(pollTimer);
  }

  // followEntity：离线 Mock 不轮询 hasChanged() 时，目标偏移 >= 1.5 格必须兜底重调 setGoal
  let fallbackSetGoalCalls = 0;
  const fallbackTarget = { x: 15, y: 64, z: 20 };
  const nonPollBot = new EventEmitter();
  nonPollBot.entity = { position: new Vec3(0, 64, 0), yaw: 0, pitch: 0 };
  nonPollBot.clearControlStates = () => {};
  nonPollBot.pathfinder = {
    goal: null,
    isMoving: () => true,
    setGoal: (g) => {
      if (g === null) nonPollBot.pathfinder.goal = null;
      else {
        fallbackSetGoalCalls += 1;
        nonPollBot.pathfinder.goal = g;
      }
    },
    stop: () => {},
  };
  setTimeout(() => {
    fallbackTarget.x = 18.0;
  }, 60);
  setTimeout(() => {
    nonPollBot.entity.position = new Vec3(16.5, 64, 20);
  }, 240);
  const nonPollRes = await followEntity(nonPollBot, () => ({
    position: { ...fallbackTarget },
    eyeHeight: 1.62,
  }))(
    { handle: 'p1', distance: 3, timeoutMs: 2500 },
    { remainingMs: 2500, now: Date.now(), checkAlive: () => ({ ok: true }) },
  );
  assert.equal(nonPollRes.outcome, 'success');
  assert.ok(fallbackSetGoalCalls >= 2, '不轮询 hasChanged() 的 Mock 偏移时应兜底重调 setGoal');

  // followEntity：极近容差 (<1.44，如 distance=1.0) 同格对角线微调消死区
  let fwdCount = 0;
  const closeBot = new EventEmitter();
  closeBot.entity = { position: new Vec3(10.1, 64, 20.1), yaw: 0, pitch: 0 };
  closeBot.look = async () => {};
  closeBot.setControlState = (ctrl, val) => {
    if (ctrl === 'forward' && val) {
      fwdCount += 1;
      closeBot.entity.position = new Vec3(10.75, 64, 20.75);
    }
  };
  closeBot.clearControlStates = () => {};
  closeBot.pathfinder = {
    goal: null,
    isMoving: () => false,
    setGoal: (g) => {
      closeBot.pathfinder.goal = g;
    },
    stop: () => {},
  };
  const closeRes = await followEntity(closeBot, () => ({
    position: { x: 10.9, y: 64, z: 20.9 },
    eyeHeight: 1.62,
  }))(
    { handle: 'p1', distance: 1.0, timeoutMs: 1500 },
    { remainingMs: 1500, now: Date.now(), checkAlive: () => ({ ok: true }) },
  );
  assert.equal(closeRes.outcome, 'success');
  assert.ok(fwdCount >= 1, 'tolerance < 1.44 同格对角线停驻时应触发前移微调消除死区');

  // followEntity：缺失可选 setControlState 时即使 distance=1.0 也绝不无睡自旋（经 resolve/isMoving 计数实证）
  let noCtrlGoalUpdates = 0;
  let noCtrlResolveCalls = 0;
  let noCtrlIsMovingCalls = 0;
  const noCtrlBot = new EventEmitter();
  noCtrlBot.entity = { position: new Vec3(10.1, 64, 20.1), yaw: 0, pitch: 0 };
  noCtrlBot.clearControlStates = () => {};
  noCtrlBot.pathfinder = {
    goal: null,
    isMoving: () => {
      noCtrlIsMovingCalls += 1;
      return false;
    },
    setGoal: (g) => {
      noCtrlBot.pathfinder.goal = g;
      if (g !== null) noCtrlGoalUpdates += 1;
    },
    stop: () => {},
  };
  const noCtrlRes = await followEntity(noCtrlBot, () => {
    noCtrlResolveCalls += 1;
    return {
      position: { x: 10.9, y: 64, z: 20.9 },
      eyeHeight: 1.62,
    };
  })(
    { handle: 'p1', distance: 1.0, timeoutMs: 300 },
    { remainingMs: 300, now: Date.now(), checkAlive: () => ({ ok: true }) },
  );
  assert.equal(noCtrlRes.outcome, 'failure');
  assert.equal(noCtrlGoalUpdates, 1);
  assert.ok(noCtrlResolveCalls <= 6, `无 setControlState 时 300ms 内不得高频自旋 resolveCalls=${noCtrlResolveCalls}`);
  assert.ok(noCtrlIsMovingCalls <= 6, `无 setControlState 时 300ms 内不得高频自旋 isMovingCalls=${noCtrlIsMovingCalls}`);

  // followEntity：极近容差 (<1.44) 目标仅偏移 0.2m 但跨整数格边界时，targetCellChanged 必须刷新目标格
  const cellTarget = { x: 10.9, y: 64, z: 20.5 };
  let newCellObservedInGoal = false;
  const cellBot = new EventEmitter();
  cellBot.entity = { position: new Vec3(0, 64, 0), yaw: 0, pitch: 0 };
  cellBot.clearControlStates = () => {};
  cellBot.pathfinder = {
    goal: null,
    isMoving: () => true,
    setGoal: (g) => {
      cellBot.pathfinder.goal = g;
    },
    stop: () => {},
  };
  const cellPollTimer = setInterval(() => {
    const g = cellBot.pathfinder.goal;
    if (g !== null && g.hasChanged() && g.isEnd({ x: 11, y: 64, z: 20 })) {
      newCellObservedInGoal = true;
    }
  }, 20);
  setTimeout(() => {
    cellTarget.x = 11.1; // 位移仅 0.2 < 1.5，但跨格 10 -> 11
  }, 50);
  setTimeout(() => {
    cellBot.entity.position = new Vec3(11.1, 64, 20.5);
  }, 260);
  try {
    const cellRes = await followEntity(cellBot, () => ({
      position: { ...cellTarget },
      eyeHeight: 1.62,
    }))(
      { handle: 'p1', distance: 1.0, timeoutMs: 1500 },
      { remainingMs: 1500, now: Date.now(), checkAlive: () => ({ ok: true }) },
    );
    assert.equal(cellRes.outcome, 'success');
    assert.equal(newCellObservedInGoal, true, 'distance<1.44 目标微移跨整数格必须触发 targetCellChanged 更新 Goal 格点');
  } finally {
    clearInterval(cellPollTimer);
  }

  // followEntity：isRecovering 让权 + getRecoveryEpoch 变化后强制重挂 Goal
  let recoverActive = true;
  let epoch = 0;
  let epochGoalCalls = 0;
  const epochBot = new EventEmitter();
  epochBot.entity = { position: new Vec3(0, 64, 0), yaw: 0, pitch: 0 };
  epochBot.clearControlStates = () => {};
  epochBot.pathfinder = {
    goal: null,
    isMoving: () => true,
    setGoal: (g) => {
      epochBot.pathfinder.goal = g;
      if (g !== null) epochGoalCalls += 1;
    },
    stop: () => {},
  };
  setTimeout(() => {
    recoverActive = false;
    epoch = 1;
  }, 80);
  setTimeout(() => {
    epochBot.pathfinder.goal = null;
    epoch = 2;
  }, 180);
  setTimeout(() => {
    epochBot.entity.position = new Vec3(14, 64, 0);
  }, 300);
  const epochRes = await followEntity(epochBot, () => ({
    position: { x: 16, y: 64, z: 0 },
    eyeHeight: 1.62,
  }))(
    { handle: 'p1', distance: 3, timeoutMs: 2500 },
    {
      remainingMs: 2500,
      now: Date.now(),
      checkAlive: () => ({ ok: true }),
      isRecovering: () => recoverActive,
      getRecoveryEpoch: () => epoch,
    },
  );
  assert.equal(epochRes.outcome, 'success');
  assert.ok(epochGoalCalls >= 2, '看门狗恢复导致 epoch 推进后必须重挂 Goal');

  // noPath 提前退出（含空路径及非空截断路径停滞检测，<1500ms 远小于 timeoutMs=6000）
  for (const partialPath of [[], [{ x: 2, y: 64, z: 0 }]]) {
    const blockedBot = new EventEmitter();
    blockedBot.entity = { position: new Vec3(0, 64, 0), yaw: 0, pitch: 0 };
    blockedBot.clearControlStates = () => {};
    blockedBot.pathfinder = {
      goal: null,
      isMoving: () => partialPath.length === 0 ? false : true,
      setGoal: (g) => {
        blockedBot.pathfinder.goal = g;
      },
      stop: () => {},
    };
    setTimeout(() => {
      blockedBot.emit('path_update', { status: 'noPath', path: partialPath });
    }, 40);

    const t0 = Date.now();
    const noPathRes = await followEntity(blockedBot, () => ({
      position: { x: 18, y: 64, z: 0 },
      eyeHeight: 1.62,
    }))(
      { handle: 'p1', distance: 3, timeoutMs: 6000 },
      { remainingMs: 6000, now: Date.now(), checkAlive: () => ({ ok: true }) },
    );
    const elapsedNoPath = Date.now() - t0;
    assert.equal(noPathRes.outcome, 'failure');
    assert.equal(noPathRes.reason, 'no_path');
    assert.equal(noPathRes.output?.noPath, true);
    assert.ok(elapsedNoPath < 1500, `noPath(len=${partialPath.length}) 应提前退出（实测 ${elapsedNoPath}ms）`);
  }
});

await test('pit-escape：开阔地不误判、只用廉价块、下坡目标脱坑、无块现采（禁挖脚底）与受保护容器拒挖', async () => {
  const buildPitBot = (opts) => {
    const blocks = new Map();
    const key = (x, y, z) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
    const setB = (x, y, z, name, boundingBox = name === 'air' ? 'empty' : 'block', diggable = boundingBox === 'block') => {
      blocks.set(key(x, y, z), {
        name,
        boundingBox,
        diggable,
        position: new Vec3(Math.floor(x), Math.floor(y), Math.floor(z)),
      });
    };

    // 默认 y<=61 stone，y>=64 air
    const floorWallName = opts.wallBlock ?? 'stone';
    for (let x = -4; x <= 4; x += 1) {
      for (let z = -4; z <= 4; z += 1) {
        setB(x, 60, z, 'stone', 'block', true);
        setB(x, 61, z, 'stone', 'block', true);
        if (!opts.openGround && (x !== 0 || z !== 0)) {
          // 2 格深坑：y=62 与 y=63 为四壁（y=64 顶面可踩）
          setB(x, 62, z, floorWallName, 'block', true);
          setB(x, 63, z, floorWallName, 'block', true);
        } else {
          setB(x, 62, z, 'air', 'empty', false);
          setB(x, 63, z, 'air', 'empty', false);
        }
        setB(x, 64, z, 'air', 'empty', false);
      }
    }
    if (opts.openGround) {
      // 平地面站在 y=62（61 为 floor）
    }

    const inv = [...(opts.inventory ?? [])];
    const bot = {
      entity: { position: new Vec3(0.5, 62, 0.5), yaw: 0, pitch: 0 },
      heldItem: null,
      inventory: { items: () => inv },
      itemByName: (n) => inv.find((i) => i.name === n && i.count > 0) ?? null,
      equip: async (it) => {
        bot.heldItem = it;
      },
      blockAt: (pos) => {
        const k = key(pos.x, pos.y, pos.z);
        return (
          blocks.get(k) ?? {
            name: pos.y <= 61 ? 'stone' : 'air',
            boundingBox: pos.y <= 61 ? 'block' : 'empty',
            diggable: pos.y <= 61,
            position: new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)),
          }
        );
      },
      dig: async (blk) => {
        dug.push({ name: blk.name, x: blk.position.x, y: blk.position.y, z: blk.position.z });
        setB(blk.position.x, blk.position.y, blk.position.z, 'air', 'empty', false);
        const dropName = blk.name === 'grass_block' ? 'dirt' : blk.name;
        const existing = inv.find((i) => i.name === dropName);
        if (existing) existing.count += 1;
        else inv.push({ name: dropName, count: 1 });
      },
      placeBlock: async (ref, face) => {
        const tx = ref.position.x + face.x;
        const ty = ref.position.y + face.y;
        const tz = ref.position.z + face.z;
        const mat = bot.heldItem?.name ?? 'dirt';
        placed.push({ mat, x: tx, y: ty, z: tz });
        setB(tx, ty, tz, mat, 'block', true);
      },
      setControlState: (s, v) => {
        if (s === 'jump' && v) {
          bot.entity.position = new Vec3(0.5, Math.floor(bot.entity.position.y) + 1.05, 0.5);
        }
      },
      look: async () => {},
      lookAt: async () => {},
      vec3: (x, y, z) => new Vec3(x, y, z),
    };
    const dug = [];
    const placed = [];
    return { bot, setB, dug, placed };
  };

  assert.equal(CHEAP_SCAFFOLD_BLOCKS.includes('dirt'), true);
  assert.equal(CHEAP_SCAFFOLD_BLOCKS.includes('diamond_block'), false);

  // 1) 开阔地不触发
  const openCtx = buildPitBot({ openGround: true, inventory: [{ name: 'dirt', count: 4 }] });
  assert.equal(isTrappedInPit(openCtx.bot, { x: 0, y: 62, z: 0 }), false);
  const openRes = await escapePit(openCtx.bot, {
    checkDigAllowed: () => ({ ok: true }),
    checkPlaceAllowed: () => ({ ok: true }),
  })({}, { remainingMs: 5000, now: Date.now(), checkAlive: () => ({ ok: true }) });
  assert.equal(openRes.outcome, 'failure');
  assert.equal(openRes.reason, 'not_trapped');

  // 2) 含贵重方块与泥土的 2 格深坑 + 下坡目标 (ty < rawPos.y - 1) -> 仅消耗 dirt 并成功脱坑
  const selfPlaced = [];
  const mixedCtx = buildPitBot({
    inventory: [
      { name: 'diamond_block', count: 16 },
      { name: 'chest', count: 16 },
      { name: 'dirt', count: 4 },
    ],
  });
  const mixedRes = await escapePit(mixedCtx.bot, {
    checkDigAllowed: () => ({ ok: true }),
    checkPlaceAllowed: () => ({ ok: true }),
    onSelfPlaced: (pos, name) => selfPlaced.push({ pos, name }),
  })(
    { targetPosition: { x: 6, y: 58, z: 0 }, maxPillars: 3 },
    { remainingMs: 8000, now: Date.now(), checkAlive: () => ({ ok: true }) },
  );
  assert.equal(mixedRes.outcome, 'success');
  assert.equal(mixedRes.output?.escaped, true);
  assert.ok(mixedCtx.placed.every((p) => p.mat === 'dirt'), '绝不允许使用 diamond_block / chest 垫脚');
  assert.equal(selfPlaced.length, mixedCtx.placed.length);

  // 3) 背包无垫脚块且壁为 grass_block -> 安全就近现采 1 块（绝不挖脚底 (0,61,0)）并脱坑
  const dugHooks = [];
  const harvestCtx = buildPitBot({ wallBlock: 'grass_block', inventory: [] });
  const harvestRes = await escapePit(harvestCtx.bot, {
    checkDigAllowed: () => ({ ok: true }),
    checkPlaceAllowed: () => ({ ok: true }),
    onBlockDug: (pos, name) => dugHooks.push({ pos, name }),
  })(
    { targetPosition: { x: 4, y: 64, z: 0 }, allowHarvest: true },
    { remainingMs: 8000, now: Date.now(), checkAlive: () => ({ ok: true }) },
  );
  assert.equal(harvestRes.outcome, 'success');
  assert.equal(harvestRes.output?.escaped, true);
  assert.ok(harvestCtx.dug.every((d) => d.x !== 0 || d.z !== 0), '严禁挖掘正脚下方块');
  assert.ok(dugHooks.length >= 1);

  // 4) 四壁全为受保护容器 chest 且空背包 -> 拒绝破坏并诚实报 no_cheap_materials
  const chestCtx = buildPitBot({ wallBlock: 'chest', inventory: [] });
  const chestRes = await escapePit(chestCtx.bot, {
    checkDigAllowed: (_pos, name) =>
      name === 'chest'
        ? { ok: false, reason: 'protected_player_structure', detail: '受保护容器' }
        : { ok: true },
    checkPlaceAllowed: () => ({ ok: true }),
  })(
    { allowHarvest: true },
    { remainingMs: 5000, now: Date.now(), checkAlive: () => ({ ok: true }) },
  );
  assert.equal(chestRes.outcome, 'failure');
  assert.equal(chestRes.reason, 'no_cheap_materials');
  assert.equal(chestCtx.dug.length, 0, '受保护箱子绝对不可被破坏');

  // 5) 高台/屋顶/悬崖边拓扑 (四周 >= 2 格跌落) -> isTrappedInPit=false 绝不向天空搭柱
  const roofCtx = buildPitBot({ openGround: true, inventory: [{ name: 'dirt', count: 8 }] });
  roofCtx.bot.entity.position = new Vec3(0.5, 70, 0.5);
  for (let x = -4; x <= 4; x += 1) {
    for (let z = -4; z <= 4; z += 1) {
      for (let y = 62; y <= 72; y += 1) {
        roofCtx.setB(x, y, z, 'air', 'empty', false);
      }
    }
  }
  // 2x2 高台地面于 y=69（站在 y=70），四周均为 >=3 格跌落悬崖，北侧带 1 块装饰矮墙
  for (const [rx, rz] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    roofCtx.setB(rx, 69, rz, 'stone', 'block', true);
  }
  roofCtx.setB(0, 70, -1, 'stone', 'block', true);
  assert.equal(isTrappedInPit(roofCtx.bot, { x: 0, y: 70, z: 0 }), false, '高台悬崖不得误判为封闭坑底');

  // 6) 水潭与不可替换脚下格（地毯）先行拒放，绝不在失败前先破坏周边方块
  const waterCtx = buildPitBot({ wallBlock: 'dirt', inventory: [] });
  waterCtx.setB(0, 62, 0, 'water', 'empty', false);
  assert.equal(isTrappedInPit(waterCtx.bot, { x: 0, y: 62, z: 0 }), false, '水中不判为需垫块坑');
  const carpetCtx = buildPitBot({ wallBlock: 'dirt', inventory: [] });
  carpetCtx.setB(0, 62, 0, 'white_carpet', 'empty', true);
  const carpetRes = await escapePit(carpetCtx.bot, {
    checkDigAllowed: () => ({ ok: true }),
    checkPlaceAllowed: () => ({ ok: true }),
  })({}, { remainingMs: 5000, now: Date.now(), checkAlive: () => ({ ok: true }) });
  assert.equal(carpetRes.outcome, 'failure');
  assert.equal(carpetRes.reason, 'pit_place_blocked');
  assert.equal(carpetCtx.dug.length, 0, '无法脚下放块时不得提前挖墙');

  // 6b) 三面墙 + 第四面水岸码头 (y=61 water) -> false；三面墙 + 向下 3 级矿道阶梯出口 -> false；封闭不平整凹凸坑 -> true
  const dockCtx = buildPitBot({ wallBlock: 'stone', inventory: [{ name: 'dirt', count: 4 }] });
  dockCtx.setB(1, 62, 0, 'air', 'empty', false);
  dockCtx.setB(1, 63, 0, 'air', 'empty', false);
  dockCtx.setB(1, 61, 0, 'water', 'empty', false);
  assert.equal(isTrappedInPit(dockCtx.bot, { x: 0, y: 62, z: 0 }), false, '三面墙+水岸边缘不得误判为封闭坑底');

  const mineCtx = buildPitBot({ openGround: true, inventory: [{ name: 'dirt', count: 4 }] });
  for (let x = -6; x <= 6; x += 1) {
    for (let z = -6; z <= 6; z += 1) {
      for (let y = 57; y <= 65; y += 1) {
        mineCtx.setB(x, y, z, y <= 58 ? 'stone' : 'air', y <= 58 ? 'block' : 'empty', y <= 58);
      }
    }
  }
  // 矿道入口 (0,62,0)：左右与背后封墙，且 x=1,2 走廊两侧 (z=±1, y=59..63) 完整砌墙确保必须经 (1,61,0)->(2,60,0)->(3,59,0) (ny=fy-3) 进入大厅
  for (const [wx, wy, wz] of [[-1, 62, 0], [-1, 63, 0], [0, 62, -1], [0, 63, -1], [0, 62, 1], [0, 63, 1]]) {
    mineCtx.setB(wx, wy, wz, 'stone', 'block', true);
  }
  for (const mx of [1, 2]) {
    for (let my = 59; my <= 63; my += 1) {
      mineCtx.setB(mx, my, -1, 'stone', 'block', true);
      mineCtx.setB(mx, my, 1, 'stone', 'block', true);
    }
  }
  mineCtx.setB(0, 61, 0, 'stone', 'block', true);
  mineCtx.setB(1, 60, 0, 'stone', 'block', true);
  mineCtx.setB(2, 59, 0, 'stone', 'block', true);
  assert.equal(isTrappedInPit(mineCtx.bot, { x: 0, y: 62, z: 0 }), false, '向下阶梯矿道出口不得被 ny>=fy-2 截断误判为困坑');

  const unevenPitCtx = buildPitBot({ wallBlock: 'stone', inventory: [{ name: 'dirt', count: 6 }] });
  // (1,62,0) 下沉 2 格至 y=60 凹坑（(1,59,0) 实心底，外圈 (2,*,0)/(1,*,±1) 均全封石墙）
  unevenPitCtx.setB(1, 62, 0, 'air', 'empty', false);
  unevenPitCtx.setB(1, 63, 0, 'air', 'empty', false);
  unevenPitCtx.setB(1, 61, 0, 'air', 'empty', false);
  unevenPitCtx.setB(1, 60, 0, 'air', 'empty', false);
  unevenPitCtx.setB(1, 59, 0, 'stone', 'block', true);
  assert.equal(isTrappedInPit(unevenPitCtx.bot, { x: 0, y: 62, z: 0 }), true, '四周封闭但内部有 2 格高低差的真坑仍须准确检出');

  // 7) 需镐石坑 + 隐蔽方块与下方岩浆安全过滤：跳过邻接岩浆与不可见块，合法石墙装备铁镐现采并脱坑
  const pickCtx = buildPitBot({
    wallBlock: 'stone',
    inventory: [{ name: 'iron_pickaxe', count: 1 }],
  });
  pickCtx.setB(1, 61, 0, 'lava', 'empty', false); // 正下方为岩浆的高危墙体 (1,62,0) 禁采
  pickCtx.setB(0, 62, 1, 'dirt', 'block', true); // 被视作不可见（遮挡过滤掉）
  // 让 (-1,62,0) 为安全 stone，并把 (-1,64,0) 设为胸口封顶保持脱坑仍需垫块
  pickCtx.setB(-1, 64, 0, 'chest', 'block', true);
  let equippedPick = false;
  const origEquip = pickCtx.bot.equip;
  pickCtx.bot.equip = async (it) => {
    if (it.name === 'iron_pickaxe') equippedPick = true;
    await origEquip(it);
  };
  const pickRes = await escapePit(pickCtx.bot, {
    checkDigAllowed: (_p, name) => (name === 'chest' ? { ok: false, reason: 'protected_player_structure', detail: 'protected' } : { ok: true }),
    checkPlaceAllowed: () => ({ ok: true }),
    isBlockVisible: (p) => !(p.x === 0 && p.y === 62 && p.z === 1),
  })({}, { remainingMs: 8000, now: Date.now(), checkAlive: () => ({ ok: true }) });
  assert.equal(pickRes.outcome, 'success');
  assert.equal(equippedPick, true, '采石必须先装备铁镐');
  assert.equal(pickCtx.dug.some((d) => d.x === 1 && d.y === 62 && d.z === 0), false, '下方邻接岩浆的方块禁采');
  assert.equal(pickCtx.dug.some((d) => d.x === 0 && d.y === 62 && d.z === 1), false, '不可见方块禁采');

  // 8) 3 格深坑多柱连续垫跳 + onProgress，以及各终止/错误分支
  let progressCalls = 0;
  const deepCtx = buildPitBot({ wallBlock: 'stone', inventory: [{ name: 'dirt', count: 6 }] });
  for (let x = -4; x <= 4; x += 1) {
    for (let z = -4; z <= 4; z += 1) {
      if (x !== 0 || z !== 0) deepCtx.setB(x, 64, z, 'stone', 'block', true); // 墙壁升至 y=64 (3格坑)
    }
  }
  const deepRes = await escapePit(deepCtx.bot, {
    checkDigAllowed: () => ({ ok: true }),
    checkPlaceAllowed: () => ({ ok: true }),
    onProgress: () => { progressCalls += 1; },
  })({ maxPillars: 3 }, { remainingMs: 8000, now: Date.now(), checkAlive: () => ({ ok: true }) });
  assert.equal(deepRes.outcome, 'success');
  assert.equal(deepRes.output?.pillarsPlaced, 2);
  assert.equal(progressCalls, 2);

  // 远距 targetPosition 不再受 maxTargetRange 拒绝，应正常脱坑成功
  const farCtx = buildPitBot({ inventory: [{ name: 'dirt', count: 4 }] });
  const farRes = await escapePit(farCtx.bot, {
    checkDigAllowed: () => ({ ok: true }),
    checkPlaceAllowed: () => ({ ok: true }),
  })({ targetPosition: { x: 200, y: 64, z: 0 }, maxTargetRange: 24 }, { remainingMs: 5000, now: Date.now(), checkAlive: () => ({ ok: true }) });
  assert.equal(farRes.outcome, 'success');
  assert.equal(farRes.output?.escaped, true);
  assert.equal(farRes.output?.pillarsPlaced, 1);

  // 头顶堵死 ceiling_blocked
  const ceilCtx = buildPitBot({ inventory: [{ name: 'dirt', count: 4 }] });
  ceilCtx.setB(0, 64, 0, 'stone', 'block', true);
  const ceilRes = await escapePit(ceilCtx.bot, {
    checkDigAllowed: () => ({ ok: true }),
    checkPlaceAllowed: () => ({ ok: true }),
  })({}, { remainingMs: 5000, now: Date.now(), checkAlive: () => ({ ok: true }) });
  assert.equal(ceilRes.outcome, 'failure');
  assert.equal(ceilRes.reason, 'ceiling_blocked');

  // allowHarvest=false 且空背包 -> no_cheap_materials
  const noHarvCtx = buildPitBot({ wallBlock: 'dirt', inventory: [] });
  const noHarvRes = await escapePit(noHarvCtx.bot, {
    checkDigAllowed: () => ({ ok: true }),
    checkPlaceAllowed: () => ({ ok: true }),
  })({ allowHarvest: false }, { remainingMs: 5000, now: Date.now(), checkAlive: () => ({ ok: true }) });
  assert.equal(noHarvRes.outcome, 'failure');
  assert.equal(noHarvRes.reason, 'no_cheap_materials');
  assert.equal(noHarvCtx.dug.length, 0);

  // 起跳失败 pit_jump_failed & placeBlock 急停抛错归类 interrupted
  const noJumpCtx = buildPitBot({ inventory: [{ name: 'dirt', count: 4 }] });
  noJumpCtx.bot.setControlState = () => {};
  const noJumpRes = await escapePit(noJumpCtx.bot, {
    checkDigAllowed: () => ({ ok: true }),
    checkPlaceAllowed: () => ({ ok: true }),
  })({}, { remainingMs: 5000, now: Date.now(), checkAlive: () => ({ ok: true }) });
  assert.equal(noJumpRes.outcome, 'failure');
  assert.equal(noJumpRes.reason, 'pit_jump_failed');

  let placeAlive = true;
  const intPlaceCtx = buildPitBot({ inventory: [{ name: 'dirt', count: 4 }] });
  intPlaceCtx.bot.placeBlock = async () => {
    placeAlive = false;
    throw new Error('interrupted');
  };
  const intPlaceRes = await escapePit(intPlaceCtx.bot, {
    checkDigAllowed: () => ({ ok: true }),
    checkPlaceAllowed: () => ({ ok: true }),
  })({}, { remainingMs: 5000, now: Date.now(), checkAlive: () => (placeAlive ? { ok: true } : { ok: false, reason: 'halted' }) });
  assert.equal(intPlaceRes.outcome, 'interrupted');

  // remainingMs=0 预算耗尽返回 timeout
  const toRes = await escapePit(buildPitBot({ inventory: [{ name: 'dirt', count: 4 }] }).bot, {
    checkDigAllowed: () => ({ ok: true }),
    checkPlaceAllowed: () => ({ ok: true }),
  })({}, { remainingMs: 0, now: Date.now(), checkAlive: () => ({ ok: true }) });
  assert.equal(toRes.outcome, 'timeout');

  // 9) 批 2B：雪/蕨可替换垫脚、头顶树叶自动清障、沙漠坑侧邻 sand 仍可采掘墙体、20 格封闭地下室判困
  const snowFloorCtx = buildPitBot({ inventory: [{ name: 'dirt', count: 4 }] });
  snowFloorCtx.setB(0, 62, 0, 'snow', 'empty', true);
  const snowFloorRes = await escapePit(snowFloorCtx.bot, {
    checkDigAllowed: () => ({ ok: true }),
    checkPlaceAllowed: () => ({ ok: true }),
  })({}, { remainingMs: 5000, now: Date.now(), checkAlive: () => ({ ok: true }) });
  assert.equal(snowFloorRes.outcome, 'success', '单层 snow 脚底坑位应可直接替换脱坑');

  const leavesCeilCtx = buildPitBot({ inventory: [{ name: 'dirt', count: 4 }] });
  leavesCeilCtx.setB(0, 64, 0, 'oak_leaves', 'block', true);
  const leavesCeilRes = await escapePit(leavesCeilCtx.bot, {
    checkDigAllowed: () => ({ ok: true }),
    checkPlaceAllowed: () => ({ ok: true }),
  })({}, { remainingMs: 5000, now: Date.now(), checkAlive: () => ({ ok: true }) });
  assert.equal(leavesCeilRes.outcome, 'success', '头顶单层 oak_leaves 应自动清理并脱坑');

  const desertPitCtx = buildPitBot({ wallBlock: 'dirt', inventory: [] });
  desertPitCtx.setB(2, 62, 0, 'sand', 'block', true);
  desertPitCtx.setB(-2, 62, 0, 'sand', 'block', true);
  desertPitCtx.setB(1, 62, 1, 'sand', 'block', true);
  desertPitCtx.setB(1, 62, -1, 'sand', 'block', true);
  const desertPitRes = await escapePit(desertPitCtx.bot, {
    checkDigAllowed: () => ({ ok: true }),
    checkPlaceAllowed: () => ({ ok: true }),
  })({}, { remainingMs: 6000, now: Date.now(), checkAlive: () => ({ ok: true }) });
  assert.equal(desertPitRes.outcome, 'success', '侧邻存在 sand 时应仍可现采 dirt 坑壁脱坑');

  const roomCtx = buildPitBot({ openGround: true, inventory: [{ name: 'dirt', count: 4 }] });
  for (let x = -1; x <= 4; x += 1) {
    for (let z = -1; z <= 5; z += 1) {
      const isWall = x === -1 || x === 4 || z === -1 || z === 5;
      for (const yy of [62, 63]) {
        roomCtx.setB(x, yy, z, isWall ? 'stone' : 'air', isWall ? 'block' : 'empty', isWall);
      }
    }
  }
  assert.equal(isTrappedInPit(roomCtx.bot, { x: 0.5, y: 62, z: 0.5 }), true, '5x4 (20 格) 封闭坑室在 32 格上限内应识别为受困');
});

await test('world.findSafeSpotAround & movement.emote：避险筛点/found:false、错误传播与中断释放 sneak', async () => {
  const spotsBot = {
    entity: { position: new Vec3(10.5, 64, 20.5) },
    blockAt: (pos) => {
      const x = Math.floor(pos.x);
      const y = Math.floor(pos.y);
      const z = Math.floor(pos.z);
      // 北侧放岩浆池，东侧留 2 格深悬崖，其余为安全草地
      if (z < 18 && y === 63) {
        return { name: 'lava', boundingBox: 'empty', diggable: false, position: new Vec3(x, y, z) };
      }
      if (x > 13 && y <= 63 && y >= 62) {
        return { name: 'air', boundingBox: 'empty', diggable: false, position: new Vec3(x, y, z) };
      }
      return y <= 63
        ? { name: 'grass_block', boundingBox: 'block', diggable: true, position: new Vec3(x, y, z) }
        : { name: 'air', boundingBox: 'empty', diggable: false, position: new Vec3(x, y, z) };
    },
    vec3: (x, y, z) => new Vec3(x, y, z),
  };

  const spot = findSafeSpotAround(spotsBot, {
    around: { x: 12, y: 64, z: 20 },
    selfPos: { x: 10.5, y: 64, z: 20.5 },
    minRadius: 2.5,
    maxRadius: 8.5,
    avoidSelfRadius: 2.0,
    seed: 3,
    isWithinRadius: (p) => Math.hypot(p.x - 12, p.z - 20) <= 9,
  });
  assert.equal(spot.found, true);
  assert.ok(spot.position.z >= 18, '漫步落点必须避开北侧岩浆池');
  assert.ok(spot.position.x <= 13, '漫步落点必须避开东侧悬崖');

  const sneakLog = [];
  const pitches = [];
  let aliveFlag = true;
  const emoteBot = {
    entity: { position: new Vec3(0, 64, 0), yaw: 0, pitch: 0 },
    setControlState: (state, val) => {
      if (state === 'sneak') sneakLog.push(val);
    },
    look: async (_y, p) => {
      pitches.push(p);
    },
    clearControlStates: () => {},
  };

  const okEmote = await emote(emoteBot)(
    { kind: 'crouch_nod' },
    { remainingMs: 2000, now: Date.now(), checkAlive: () => ({ ok: true }) },
  );
  assert.equal(okEmote.outcome, 'success');
  assert.equal(sneakLog[0], true);
  assert.equal(sneakLog[sneakLog.length - 1], false);
  assert.ok(pitches.some((p) => p < -0.2), 'crouch_nod 应包含低头点头动作');

  sneakLog.length = 0;
  setTimeout(() => {
    aliveFlag = false;
  }, 60);
  const intEmote = await emote(emoteBot)(
    { kind: 'crouch_nod' },
    { remainingMs: 2000, now: Date.now(), checkAlive: () => (aliveFlag ? { ok: true } : { ok: false, reason: 'halted' }) },
  );
  assert.equal(intEmote.outcome, 'interrupted');
  assert.equal(sneakLog[sneakLog.length - 1], false, '急停中断时 finally 必须立即松开 sneak');

  // findSafeSpotAround 全岩浆无落点返回 found: false
  const allLavaBot = {
    entity: { position: new Vec3(0, 64, 0) },
    blockAt: (p) => ({ name: p.y <= 63 ? 'lava' : 'air', boundingBox: 'empty', diggable: false, position: p }),
    vec3: (x, y, z) => new Vec3(x, y, z),
  };
  assert.equal(findSafeSpotAround(allLavaBot, { around: { x: 0, y: 64, z: 0 } }).found, false);

  // emote 在 look 抛出 recovering 或通用 Error('look_failed') 时均不伪报 success
  for (const errMsg of ['recovering', 'look_failed']) {
    const errEmoteBot = {
      entity: { position: new Vec3(0, 64, 0), yaw: 0, pitch: 0 },
      setControlState: (s, v) => {
        if (s === 'sneak') sneakLog.push(v);
      },
      look: async () => {
        throw new Error(errMsg);
      },
      clearControlStates: () => {},
    };
    const errEmoteRes = await emote(errEmoteBot)(
      { kind: 'crouch_nod' },
      { remainingMs: 2000, now: Date.now(), checkAlive: () => ({ ok: true }) },
    );
    assert.equal(errEmoteRes.outcome, 'failure');
    assert.equal(errEmoteRes.reason, errMsg);
    assert.equal(sneakLog[sneakLog.length - 1], false);
  }

  // emote kind="snuggle"：不潜行蹲下，低头微仰靠过去；距玩家 >0.9 且 <=3.5 格时短暂向前挪近，完成与急停时必松开 forward
  const snuggleStates = { sneak: [], forward: [] };
  const snuggleLooks = [];
  let snuggleBotPos = new Vec3(0.5, 64, 0.5);
  const snuggleBot = {
    entity: { position: snuggleBotPos, yaw: 0, pitch: 0 },
    setControlState: (s, v) => {
      if (s === 'sneak') snuggleStates.sneak.push(v);
      if (s === 'forward') {
        snuggleStates.forward.push(v);
        if (v === true) {
          snuggleBotPos.x = 1.9;
        }
      }
    },
    look: async (y, p) => {
      snuggleLooks.push({ y, p });
    },
    clearControlStates: () => {},
  };
  const snuggleOk = await emote(snuggleBot)(
    { kind: 'snuggle', handle: 'owner1', position: { x: 2.5, y: 64, z: 0.5 }, durationMs: 420 },
    {
      remainingMs: 3000,
      now: Date.now(),
      checkAlive: () => ({ ok: true }),
      resolveEntityPosition: () => ({ x: 2.5, y: 64, z: 0.5 }),
    },
  );
  assert.equal(snuggleOk.outcome, 'success');
  assert.equal(snuggleOk.output?.kind, 'snuggle');
  assert.equal(snuggleOk.output?.snuggledClose, true);
  assert.equal(snuggleStates.sneak.length, 0, 'snuggle 不应触发 sneak 潜行蹲下');
  assert.ok(snuggleLooks.some((l) => l.p <= -0.35), 'snuggle 应低头轻靠（pitch <= -0.35）');
  assert.ok(snuggleStates.forward.includes(true), 'snuggle 距离 >0.9 格时应往前挪近贴贴');
  assert.equal(snuggleStates.forward[snuggleStates.forward.length - 1], false);
  assert.ok(snuggleLooks.length >= 2);

  // 中途急停必须立即中断并释放 forward，且全程不触发 sneak
  let snuggleAlive = true;
  snuggleBotPos.x = 0.5;
  snuggleStates.sneak.length = 0;
  snuggleStates.forward.length = 0;
  setTimeout(() => {
    snuggleAlive = false;
  }, 90);
  const snuggleInt = await emote(snuggleBot)(
    { kind: 'snuggle', handle: 'owner1', position: { x: 2.5, y: 64, z: 0.5 }, durationMs: 1200 },
    {
      remainingMs: 3000,
      now: Date.now(),
      checkAlive: () => (snuggleAlive ? { ok: true } : { ok: false, reason: 'halted' }),
      resolveEntityPosition: () => ({ x: 2.5, y: 64, z: 0.5 }),
    },
  );
  assert.equal(snuggleInt.outcome, 'interrupted');
  assert.equal(snuggleStates.sneak.length, 0);
  assert.equal(snuggleStates.forward[snuggleStates.forward.length - 1], false);
});

await test('Wave 3 挖掘/采集/庇护所行为护栏回归：脚下 ±0.3 禁挖、gather 拒敲 4 种冰与换工具解锁、build_temp_shelter 输出 zoneBounds', async () => {
  const runner = new WorkerScriptRunner();
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b.code]));

  // 1. mine_visible_block：即使 findBlock 忽略 excludeFooting，仍过滤 ±0.3 脚下支撑；失败进本地黑名单并在 equip 后可重解
  {
    const findArgsLog = [];
    const dugCoords = [];
    let stage = 0;
    const mineRes = await runner.start(
      builtins.get('mine_visible_block'),
      { blockName: 'ice', count: 1, toolName: 'iron_pickaxe', reachDistance: 3 },
      {
        sense: {
          vitals: async () => ({
            health: 20,
            food: 20,
            position: { x: 8.5, y: 63, z: -7.48 },
            heldItem: { name: 'iron_pickaxe' },
          }),
          findBlock: async (args) => {
            findArgsLog.push(args);
            stage += 1;
            const excluded = args.excludePositions ?? [];
            const hasEx = (x, y, z) => excluded.some((p) => Math.floor(p.x) === x && Math.floor(p.y) === y && Math.floor(p.z) === z);
            if (!hasEx(8, 62, -8) && stage === 1) {
              return { found: true, name: 'ice', distance: 1.5, position: { x: 8, y: 62, z: -8 } };
            }
            if (!hasEx(10, 63, -7)) {
              return { found: true, name: 'ice', distance: 2.0, position: { x: 10, y: 63, z: -7 } };
            }
            return { found: false };
          },
          findEntity: async () => ({ found: false }),
        },
        actions: {
          equip: async () => ({ ok: true }),
          moveNear: async () => ({ ok: true }),
          lookAt: async () => ({ ok: true }),
          stopMove: async () => ({ ok: true }),
          dig: async ({ position }) => {
            dugCoords.push(position);
            return { ok: true, outcome: 'success', position };
          },
        },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(mineRes.output?.ok, true);
    assert.equal(findArgsLog[0]?.excludeFooting, true, 'mine_visible_block 必须向 findBlock 传 excludeFooting: true');
    assert.equal(
      dugCoords.some((p) => p.x === 8 && p.y === 62 && p.z === -8),
      false,
      'mine_visible_block 绝不得挖脚下支撑 (8,62,-8)',
    );
    assert.deepEqual(dugCoords, [{ x: 10, y: 63, z: -7 }]);
  }

  // 2. gather：naturalResourceOnly=true 绝不敲 4 种冰；脚下支撑过滤；失败本地拉黑并在工具升级后可重解
  {
    const gatherDigs = [];
    let toolUpgraded = false;
    const candidates = [
      { name: 'ice', position: { x: 8, y: 62, z: -8 }, distance: 1.5 }, // 既是脚下又是冰
      { name: 'frosted_ice', position: { x: 9, y: 62, z: -7 }, distance: 2.0 },
      { name: 'packed_ice', position: { x: 10, y: 62, z: -7 }, distance: 2.2 },
      { name: 'blue_ice', position: { x: 11, y: 62, z: -7 }, distance: 2.5 },
      { name: 'iron_ore', position: { x: 12, y: 63, z: -7 }, distance: 2.0 },
    ];
    let findIdx = 0;
    let firstOreAttempted = false;
    const gatherRes = await runner.start(
      builtins.get('gather'),
      { targetCount: 1, pollIntervalMs: 20, autoCollectDrops: false, autoUpgradeTools: false },
      {
        sense: {
          vitals: async () => ({
            health: 20,
            food: 20,
            position: { x: 8.5, y: 63, z: -7.48 },
            heldItem: { name: toolUpgraded ? 'stone_pickaxe' : 'wooden_pickaxe' },
          }),
          inventory: async () => ({
            readable: true,
            emptySlots: 20,
            items: [],
            tools: [{ name: toolUpgraded ? 'stone_pickaxe' : 'wooden_pickaxe' }],
          }),
          findBlock: async (args) => {
            assert.equal(args.excludeFooting, true, 'gather 必须传 excludeFooting: true');
            const ex = args.excludePositions ?? [];
            const isEx = (p) => ex.some((e) => Math.floor(e.x) === p.x && Math.floor(e.y) === p.y && Math.floor(e.z) === p.z);
            for (let k = 0; k < candidates.length; k += 1) {
              const cand = candidates[(findIdx + k) % candidates.length];
              if (!isEx(cand.position)) {
                findIdx += 1;
                return { found: true, ...cand };
              }
            }
            if (!toolUpgraded) {
              toolUpgraded = true;
              return { found: false };
            }
            return { found: false };
          },
          findEntity: async () => ({ found: false }),
        },
        actions: {
          moveNear: async () => ({ ok: true }),
          lookAt: async () => ({ ok: true }),
          stopMove: async () => ({ ok: true }),
          dig: async ({ position, blockName }) => {
            gatherDigs.push({ position, blockName });
            if (!firstOreAttempted) {
              firstOreAttempted = true;
              toolUpgraded = true; // 模拟工具切换升级
              return { ok: false, outcome: 'failure', reason: 'insufficient_tool_tier' };
            }
            return { ok: true, outcome: 'success', position };
          },
        },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(gatherRes.output?.ok, true, `工具升级后重解应成功采集 iron_ore: ${JSON.stringify(gatherRes.output)}`);
    assert.equal(
      gatherDigs.some((d) => ['ice', 'frosted_ice', 'packed_ice', 'blue_ice'].includes(d.blockName)),
      false,
      'gather 在自然采集模式绝不得敲任何 4 种冰',
    );
    assert.equal(gatherDigs.length, 2, 'iron_ore 在工具升级后应从本地黑名单解锁并重挖成功');
  }

  // 3. build_temp_shelter：rHut 与 rBurrow 返回 zoneBounds，且选址清理保护脚下支撑不被误挖
  {
    const clearDug = [];
    const hutRes = await runner.start(
      builtins.get('build_temp_shelter'),
      { forceBuild: true, preferBurrow: false, trySleep: false, placeTorches: false },
      {
        sense: {
          vitals: async () => ({
            health: 20,
            food: 20,
            position: { x: 0.5, y: 64, z: 0.5 },
            enclosedSheltered: true,
            sheltered: true,
          }),
          inventory: async () => ({
            readable: true,
            emptySlots: 20,
            items: [{ name: 'cobblestone', count: 32 }],
            tools: [],
          }),
          inspectShelterArea: async () => ({
            playerStructureNearby: { blocked: false },
            burrow: { found: false },
            flatHut: {
              found: true,
              center: { x: 4, y: 64, z: 0 },
              outsidePos: { x: 0.5, y: 64, z: 0.5 },
              insidePos: { x: 4, y: 64, z: 0 },
              doorPos: { x: 3, y: 64, z: 0 },
              interiorTorchPos: { x: 4, y: 65, z: 0 },
              clearPositions: [
                { x: 0, y: 63, z: 0 }, // 正站在脚下的支撑，清理阶段不得误挖！
                { x: 4, y: 64, z: 0 },
              ],
              wallPositions: [{ x: 4, y: 64, z: 1 }, { x: 5, y: 64, z: 0 }],
              roofPositions: [{ x: 4, y: 66, z: 0 }],
            },
          }),
        },
        actions: {
          moveNear: async () => ({ ok: true }),
          place: async () => ({ ok: true }),
          dig: async ({ position }) => {
            clearDug.push(position);
            return { ok: true };
          },
          activateBlock: async () => ({ ok: true, open: true }),
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(hutRes.output?.ok, true, `hut build should succeed: ${JSON.stringify(hutRes.output)}`);
    assert.equal(hutRes.output?.builtNewStructure, true);
    assert.ok(hutRes.output?.zoneBounds, 'rHut 成功时必须返回 zoneBounds');
    assert.equal(hutRes.output.zoneBounds.label, 'temp_shelter_hut');
    assert.ok(
      hutRes.output.zoneBounds.min.x <= 3 &&
        hutRes.output.zoneBounds.max.x >= 5 &&
        hutRes.output.zoneBounds.min.y <= 64 &&
        hutRes.output.zoneBounds.max.y >= 66,
      `zoneBounds 应完整包住小屋范围: ${JSON.stringify(hutRes.output.zoneBounds)}`,
    );
    assert.equal(
      clearDug.some((p) => p.x === 0 && p.y === 63 && p.z === 0),
      false,
      'build_temp_shelter 选址清理不得误挖脚下支撑 (0,63,0)',
    );

    const burrowRes = await runner.start(
      builtins.get('build_temp_shelter'),
      { forceBuild: true, preferBurrow: true, trySleep: false, placeTorches: false },
      {
        sense: {
          vitals: async () => ({
            health: 20,
            food: 20,
            position: { x: -4.5, y: 64, z: 0.5 },
            enclosedSheltered: true,
            sheltered: true,
          }),
          inventory: async () => ({
            readable: true,
            emptySlots: 20,
            items: [{ name: 'cobblestone', count: 16 }],
            tools: [{ category: 'pickaxe', tier: 'stone' }],
          }),
          inspectShelterArea: async () => ({
            playerStructureNearby: { blocked: false },
            burrow: {
              found: true,
              burrowStyle: 'compact',
              outsidePos: { x: -4.5, y: 64, z: 0.5 },
              insidePos: { x: -7.5, y: 64, z: 0.5 },
              doorPos: { x: -5, y: 64, z: 0 },
              bedOrigin: { x: -7, y: 64, z: 0 },
              digPositions: [
                { x: -6, y: 64, z: 0 },
                { x: -6, y: 65, z: 0 },
                { x: -7, y: 64, z: 0 },
                { x: -7, y: 65, z: 0 },
              ],
              sealPositions: [],
              doorSealFallbackPositions: [
                { x: -5, y: 64, z: 0 },
                { x: -5, y: 65, z: 0 },
              ],
              torchPositions: [],
            },
            flatHut: { found: false, blockedByPlayerStructure: false },
          }),
        },
        actions: {
          moveNear: async () => ({ ok: true }),
          place: async () => ({ ok: true }),
          dig: async () => ({ ok: true }),
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 5000 },
    ).done;
    assert.equal(burrowRes.output?.ok, true, `burrow build should succeed: ${JSON.stringify(burrowRes.output)}`);
    assert.equal(burrowRes.output?.builtNewStructure, true);
    assert.ok(burrowRes.output?.zoneBounds, 'rBurrow 成功时必须返回 zoneBounds');
    assert.equal(burrowRes.output.zoneBounds.label, 'temp_shelter_burrow');
    assert.ok(
      burrowRes.output.zoneBounds.min.x <= -7 &&
        burrowRes.output.zoneBounds.max.x >= -5 &&
        burrowRes.output.zoneBounds.min.y <= 64 &&
        burrowRes.output.zoneBounds.max.y >= 65,
      `rBurrow zoneBounds 应覆盖山洞腔体与封门位置: ${JSON.stringify(burrowRes.output.zoneBounds)}`,
    );
  }
});

await test('R1 放置支撑过滤非固体/可替换方块、优先非交互实心方块，并在错位落块时识别并回调 onSelfPlaced', async () => {
  const mkBlk = (name, x, y, z, boundingBox = name === 'air' ? 'empty' : 'block') => ({
    name,
    boundingBox,
    diggable: boundingBox === 'block',
    position: new Vec3(x, y, z),
  });

  // 1a. 排除 short_grass / leaf_litter / snow 与 boundingBox !== 'block'，并优先选 cobblestone 而非 below 的 crafting_table
  {
    const blocks = new Map([
      ['0,64,0', mkBlk('air', 0, 64, 0, 'empty')],
      ['0,63,0', mkBlk('crafting_table', 0, 63, 0, 'block')], // below: interactive solid
      ['0,64,-1', mkBlk('short_grass', 0, 64, -1, 'empty')], // north: non-solid
      ['0,64,1', mkBlk('leaf_litter', 0, 64, 1, 'empty')], // south: non-solid
      ['-1,64,0', mkBlk('snow', -1, 64, 0, 'empty')], // west: non-solid snow layer
      ['1,64,0', mkBlk('cobblestone', 1, 64, 0, 'block')], // east: non-interactive solid
    ]);
    const botA = { blockAt: (v) => blocks.get(`${v.x},${v.y},${v.z}`) ?? null };
    const supA = findPlacementSupport(botA, { x: 0, y: 64, z: 0 });
    assert.ok(supA !== null);
    assert.equal(supA.referenceBlock.name, 'cobblestone', '应优先选非交互实心方块而不是工作台');

    // 若只有 short_grass / snow / leaf_litter，无实心邻居 -> null
    blocks.delete('0,63,0');
    blocks.delete('1,64,0');
    const supNone = findPlacementSupport(botA, { x: 0, y: 64, z: 0 });
    assert.equal(supNone, null, '仅有非固体/可替换草叶雪层时不得返回可依附支撑');

    // 若仅剩下 crafting_table -> 降级允许回退到工作台
    blocks.set('0,63,0', mkBlk('crafting_table', 0, 63, 0, 'block'));
    const supFallback = findPlacementSupport(botA, { x: 0, y: 64, z: 0 });
    assert.ok(supFallback !== null && supFallback.referenceBlock.name === 'crafting_table');
  }

  // 1b. placeBlock 错位落到参照格（目标仍为空气）时返回 outcomeUnknown + misplacedPosition，且 buildDefaultExecutorActions.placeBlock 回调 onSelfPlaced
  {
    const worldMap = new Map([
      ['2,64,0', mkBlk('air', 2, 64, 0, 'empty')],
      ['2,63,0', mkBlk('grass_block', 2, 63, 0, 'block')],
    ]);
    const botB = {
      entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0 },
      heldItem: { name: 'dark_oak_planks', count: 16 },
      blockAt: (v) => worldMap.get(`${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`) ?? null,
      itemByName: (name) => (name === 'dark_oak_planks' ? { name, count: 16 } : null),
      equip: async () => {},
      look: async () => {},
      placeBlock: async () => {
        // 模拟实体移动/射线偏差导致方块落在了 support.refPos=(2,63,0)，目标格(2,64,0)仍为 air
        worldMap.set('2,63,0', mkBlk('dark_oak_planks', 2, 63, 0, 'block'));
      },
    };
    const pRes = await placeBlock(botB)(
      { placePos: { x: 2, y: 64, z: 0 } },
      { remainingMs: 5000, now: Date.now(), checkAlive: () => ({ ok: true }) },
    );
    assert.equal(pRes.outcome, 'outcomeUnknown');
    const extracted = extractMisplacedPlacement(pRes.output);
    assert.deepEqual(extracted, { position: { x: 2, y: 63, z: 0 }, blockName: 'dark_oak_planks' });

    // 重置并用 buildDefaultExecutorActions 验证错位与正常放置都触发 onSelfPlaced
    worldMap.set('2,63,0', mkBlk('grass_block', 2, 63, 0, 'block'));
    const recordedSelf = [];
    const actionsMisplaced = buildDefaultExecutorActions(
      botB,
      botB,
      {
        checkAlive: () => ({ ok: true }),
        plannerOptions: {
          onSelfPlaced: (pos, blockName) => recordedSelf.push({ pos, blockName }),
        },
      },
      Date.now() + 5000,
    );
    const execMis = await actionsMisplaced.placeBlock({ x: 2, y: 64, z: 0 }, ['dark_oak_planks']);
    assert.equal(execMis.ok, false);
    assert.deepEqual(recordedSelf, [{ pos: { x: 2, y: 63, z: 0 }, blockName: 'dark_oak_planks' }]);

    // 正常放置也回调 onSelfPlaced
    worldMap.set('3,64,0', mkBlk('air', 3, 64, 0, 'empty'));
    worldMap.set('3,63,0', mkBlk('grass_block', 3, 63, 0, 'block'));
    botB.placeBlock = async () => {
      worldMap.set('3,64,0', mkBlk('dark_oak_planks', 3, 64, 0, 'block'));
    };
    const execOk = await actionsMisplaced.placeBlock({ x: 3, y: 64, z: 0 }, ['dark_oak_planks']);
    assert.equal(execOk.ok, true);
    assert.deepEqual(recordedSelf[1], { pos: { x: 3, y: 64, z: 0 }, blockName: 'dark_oak_planks' });
  }
});

await test('Wave 5：damage_event 归因传递、黎明/失眠警告、tool.broke 防换手/存箱误报与 10 项缺失活动汇报', async () => {
  // 1. pumpReflex 传递 damageType / directSourceName / sourcePosition，同时保留环境伤害 unknown 安全归类
  const channels = new McReflexChannels();
  const engine = new ReflexEngine({
    channels: channels.channels(),
    candidates: channels.candidateMap(),
  });
  const haltBarrier = new PerEntityHaltBarrier('w5');
  const lastHealth = new Map();
  const lastThreats = new Map();
  const damageMarkers = new Map();
  let nowMs = 10_000;
  let curHp = 20;
  const deps = {
    owner: {},
    connectionOf: () => ({
      vitals: () => ({ health: curHp, food: 20, airborne: false, position: { x: 0, y: 64, z: 0 } }),
      observe: async () => [],
    }),
    reflex: channels,
    engineFor: () => engine,
    haltBarrierFor: () => haltBarrier,
    resolveEntityPosition: () => null,
    now: () => nowMs,
    lastHealth,
    lastThreats,
    damageMarkers,
  };
  await pumpReflex('w5', deps);
  curHp = 16;
  nowMs = 15_000;
  damageMarkers.set('w5', {
    sourceHandle: null,
    sourceName: null,
    rawEntity: null,
    damageType: 'arrow',
    directSourceName: 'arrow',
    sourcePosition: { x: 5, y: 64, z: 0 },
  });
  const fired = await pumpReflex('w5', deps);
  assert.equal(fired.length, 1);
  assert.equal(fired[0].channel.id, 'on-unknown-damage');
  assert.equal(fired[0].signal.sourceClass, 'unknown');
  assert.equal(fired[0].signal.facts.damageType, 'arrow');
  assert.equal(fired[0].signal.facts.directSourceName, 'arrow');
  assert.deepEqual(fired[0].signal.facts.retreatTarget, { x: -2, y: 64, z: 0 });

  // 2. formatDamageCauseCn + cause-aware recordReflexOutcome + world.dawn + world.insomnia + tool.broke 防误报
  assert.equal(formatDamageCauseCn('fall'), '摔落伤害');
  assert.equal(formatDamageCauseCn('lava'), '岩浆烫伤');
  assert.equal(formatDamageCauseCn('arrow', 'skeleton', 'arrow'), '骷髅的箭矢射击');
  const nar = new McNarrativeTracker({
    cooldownsMs: { 'activity.outcome': 0, 'world.dusk': 0, 'world.dawn': 0, 'world.insomnia': 0 },
  });
  const causeEsc = nar.recordReflexOutcome({
    entityId: 'w5',
    channelId: 'on-unknown-damage',
    candidateId: 'retreat-step',
    sourceClass: 'unknown',
    trigger: 'damaged',
    executed: true,
    outcome: 'success',
    damageType: 'lava',
    nowMs: 1_000,
    occurredAt: new Date(1_000).toISOString(),
  });
  assert.ok(causeEsc?.text.includes('岩浆烫伤'));

  // tool.broke：刚操作过容器或背包内仍存在残血(<=5)工具时绝不误报损坏
  nar.evaluateTick({
    entityId: 'w5',
    vitals: { health: 20, food: 20, airborne: false, position: { x: 0, y: 64, z: 0 } },
    observed: [],
    extras: { heldItem: { name: 'iron_pickaxe', count: 1, durabilityUsed: 248, maxDurability: 250 }, timeOfDay: 6000, day: 1 },
    wornToolNamesInInventory: new Set(['iron_pickaxe']),
    recentContainerInteraction: false,
    nowMs: 2_000,
    occurredAt: new Date(2_000).toISOString(),
  });
  const swapTick = nar.evaluateTick({
    entityId: 'w5',
    vitals: { health: 20, food: 20, airborne: false, position: { x: 0, y: 64, z: 0 } },
    observed: [],
    extras: { heldItem: null, timeOfDay: 6100, day: 1 },
    wornToolNamesInInventory: new Set(['iron_pickaxe']),
    recentContainerInteraction: false,
    nowMs: 3_000,
    occurredAt: new Date(3_000).toISOString(),
  });
  assert.equal(swapTick.narratives.some((n) => n.category === 'tool.broke'), false, '切换快捷栏铁镐仍在背包时不得误报碎裂');

  // 3 个昼夜循环未睡 -> 第 3 天入夜触发 world.insomnia 幻翼预警 & 昼替夜转晨触发 world.dawn
  let simT = 10_000;
  let sawDawn = false;
  let sawInsomnia = false;
  for (let d = 1; d <= 4; d += 1) {
    simT += 5_000;
    const nightOut = nar.evaluateTick({
      entityId: 'w5',
      vitals: { health: 20, food: 20, airborne: false, position: { x: 0, y: 64, z: 0 } },
      observed: [],
      extras: { timeOfDay: 13_000, day: d, isSleeping: false },
      nowMs: simT,
      occurredAt: new Date(simT).toISOString(),
    });
    if (nightOut.narratives.some((n) => n.category === 'world.insomnia')) sawInsomnia = true;
    simT += 5_000;
    const dayOut = nar.evaluateTick({
      entityId: 'w5',
      vitals: { health: 20, food: 20, airborne: false, position: { x: 0, y: 64, z: 0 } },
      observed: [],
      extras: { timeOfDay: 500, day: d + 1, isSleeping: false },
      nowMs: simT,
      occurredAt: new Date(simT).toISOString(),
    });
    if (dayOut.narratives.some((n) => n.category === 'world.dawn')) sawDawn = true;
  }
  assert.equal(sawDawn, true, '黑夜转清晨应触发 world.dawn');
  assert.equal(sawInsomnia, true, '连续>=3天未睡眠应在入夜触发 world.insomnia');

  // 3. 全部 8 项 recordActivityOutcome 分支（成功 + 失败）
  const activityCases = [
    ['build-blueprint', { label: '白桦小屋', placedCount: 12, remainingCount: 0, orientationMismatchCount: 0 }],
    ['place-blocks', { itemName: 'oak_planks', placedCount: 6, failedCount: 0 }],
    ['fight-hostile', { targetName: 'zombie', defeated: 1 }],
    ['hunt-animal', { species: 'cow', kills: 2, dropsPicked: 3 }],
    ['harvest-crops', { harvested: 8, replanted: 8 }],
    ['move-direction', { movedDistance: 6.2 }],
    ['equip-item', { itemName: 'shield', destination: 'off-hand' }],
    ['run-sequence', { completedSteps: 3, totalSteps: 3 }],
  ];
  for (const [idx, [bName, out]] of activityCases.entries()) {
    const tOk = 100_000 + idx * 20;
    const tFail = tOk + 10;
    const okEv = nar.recordActivityOutcome({
      entityId: 'w5',
      behaviorName: bName,
      state: 'succeeded',
      output: out,
      nowMs: tOk,
      occurredAt: new Date(tOk).toISOString(),
      bypassCooldown: true,
    });
    assert.ok(okEv !== null && okEv.text.length > 0, `${bName} succeeded 必须有自然语言汇报`);
    const failEv = nar.recordActivityOutcome({
      entityId: 'w5',
      behaviorName: bName,
      state: 'failed',
      output: { ...out, reason: 'path_blocked', failedStep: 'place_blocks' },
      nowMs: tFail,
      occurredAt: new Date(tFail).toISOString(),
      bypassCooldown: true,
    });
    assert.ok(failEv !== null && failEv.text.length > 0, `${bName} failed 必须有自然语言汇报`);
  }
});

await test('批 3B 回归：眼高/透视挖块(A8)、草雪覆盖与水中放门(A9/A10)、互动块自动潜行及 canMoveTo(A21)', async () => {
  const ctx = { checkAlive: () => ({ ok: true }), remainingMs: 5000, now: Date.now() };
  const mk = (name, x, y, z, boundingBox = 'block', props = {}) => ({
    name,
    diggable: name !== 'air' && name !== 'bedrock',
    boundingBox,
    position: new Vec3(x, y, z),
    getProperties: () => ({ ...props }),
  });

  // A8 + A21: 眼高够到头顶 y+5 方块，透过已开木门可挖后面石块；canMoveTo 放行已开木门与熄灭营火
  const wMap = new Map([
    ['0,63,0', mk('stone', 0, 63, 0)],
    ['0,64,0', mk('air', 0, 64, 0, 'empty')],
    ['0,65,0', mk('air', 0, 65, 0, 'empty')],
    ['0,69,0', mk('stone', 0, 69, 0)], // dist from y=64 feet = 5.0 (edge), from y=65.62 eye = 3.88
    ['1,64,0', mk('oak_door', 1, 64, 0, 'block', { open: true, half: 'lower' })],
    ['1,65,0', mk('oak_door', 1, 65, 0, 'block', { open: true, half: 'upper' })],
    ['2,65,0', mk('cobblestone', 2, 65, 0)],
    ['0,64,1', mk('campfire', 0, 64, 1, 'block', { lit: false })],
    ['0,63,1', mk('stone', 0, 63, 1)],
    ['0,65,1', mk('air', 0, 65, 1, 'empty')],
  ]);
  const digBot = {
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0 },
    blockAt: (v) => wMap.get(`${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`) ?? mk('air', v.x, v.y, v.z, 'empty'),
  };
  assert.equal(resolveDigTarget(digBot, { x: 0, y: 69, z: 0 }).ok, true, '头顶 5 格处应按眼高判为够得到');
  assert.equal(resolveDigTarget(digBot, { x: 2, y: 65, z: 0 }).ok, true, '透过已开启木门应可视并可挖后方方块');
  assert.equal((await canMoveTo(digBot)({ x: 1, y: 64, z: 0 }, ctx)).outcome, 'success', 'canMoveTo 应放行已开木门');
  assert.equal((await canMoveTo(digBot)({ x: 0, y: 64, z: 1 }, ctx)).outcome, 'success', 'canMoveTo 应放行已熄灭营火');

  // A9 + A10: short_grass / 1层 snow 可直接放置；水中可放门；scaffolding 自占不自封；工作台侧面/顶面放块自动潜行
  const sneakSeq = [];
  const pMap = new Map([
    ['0,63,0', mk('stone', 0, 63, 0)],
    ['1,63,0', mk('stone', 1, 63, 0)],
    ['1,64,0', mk('short_grass', 1, 64, 0, 'empty')],
    ['2,63,0', mk('stone', 2, 63, 0)],
    ['2,64,0', mk('snow', 2, 64, 0, 'empty', { layers: 1 })],
    ['0,62,2', mk('stone', 0, 62, 2)],
    ['0,63,2', mk('water', 0, 63, 2, 'empty')],
    ['0,64,2', mk('water', 0, 64, 2, 'empty')],
    ['-2,63,0', mk('crafting_table', -2, 63, 0, 'block')],
    ['-2,64,0', mk('air', -2, 64, 0, 'empty')],
  ]);
  let heldItem = { name: 'cobblestone', count: 16 };
  const pBot = {
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0 },
    get heldItem() { return heldItem; },
    setControlState: (k, v) => sneakSeq.push([k, v]),
    blockAt: (v) => pMap.get(`${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`) ?? mk('air', v.x, v.y, v.z, 'empty'),
    look: async () => {},
    waitForTicks: async () => {},
    placeBlock: async (ref, fv) => {
      const tx = Math.floor(ref.position.x + fv.x);
      const ty = Math.floor(ref.position.y + fv.y);
      const tz = Math.floor(ref.position.z + fv.z);
      pMap.set(`${tx},${ty},${tz}`, mk(heldItem.name, tx, ty, tz, 'block'));
    },
  };
  assert.equal((await placeBlock(pBot)({ x: 1, y: 64, z: 0 }, ctx)).outcome, 'success', '应允许直接覆盖 short_grass');
  assert.equal((await placeBlock(pBot)({ x: 2, y: 64, z: 0 }, ctx)).outcome, 'success', '应允许直接覆盖 1 层雪');

  heldItem = { name: 'wildflowers', count: 4 };
  assert.equal((await placeBlock(pBot)({ x: 0, y: 64, z: 0 }, ctx)).outcome, 'success', '站在自身格放置 wildflowers 不应误判自封');
  heldItem = { name: 'sweet_berries', count: 4 };
  assert.equal((await placeBlock(pBot)({ x: 0, y: 64, z: 0 }, ctx)).outcome, 'failure', '站在自身格放置 sweet_berries 仍须拦阻自伤');

  heldItem = { name: 'oak_door', count: 1 };
  assert.equal((await placeBlock(pBot)({ x: 0, y: 63, z: 2 }, ctx)).outcome, 'success', '应允许在水中放置木门换气');

  heldItem = { name: 'torch', count: 4 };
  sneakSeq.length = 0;
  const torchOnTable = await placeBlock(pBot)({ x: -2, y: 64, z: 0 }, ctx);
  assert.equal(torchOnTable.outcome, 'success', '应允许在工作台上插火把');
  assert.deepEqual(sneakSeq, [['sneak', true], ['sneak', false]], '贴互动方块放块应自动潜行并恢复');
});

await test('MC 1.21.1 installDigTimeMaterialPatch 修正矿石镐掘耗时、防非数组 enchants 崩且不污染全局 minecraft-data', async () => {
  const require = createRequire(import.meta.url);
  const Registry = require('prismarine-registry');
  const BlockCtor = require('prismarine-block');
  const md121 = require('minecraft-data')('1.21.1');

  const reg = Registry('1.21.1');
  const Block = BlockCtor(reg);
  const makeBlock = (name) => Block.fromStateId(reg.blocksByName[name].minStateId, 0);
  const makeItem = (name, enchants = []) => ({
    type: reg.itemsByName[name].id,
    name,
    enchants,
  });

  // 构造最小 bot 替身并在 inject_allowed 时安装真实 mineflayer digging.digTime 计算逻辑
  const bot = new EventEmitter();
  bot.registry = reg;
  bot.game = { gameMode: 'survival' };
  bot.entity = {
    position: new Vec3(0, 64, 0),
    eyeHeight: 1.62,
    onGround: true,
    effects: {},
  };
  bot.inventory = { slots: new Array(46).fill(null) };
  bot.heldItem = makeItem('stone_pickaxe');
  bot.getEquipmentDestSlot = (dest) => (dest === 'head' ? 5 : 36);
  bot._getBlockAtEyeLevel = () => ({ name: 'air' });

  installDigTimeMaterialPatch(bot);
  // 模拟 mineflayer inject_allowed 期间注入原版 digging.digTime（使用 enchantments.concat 并调用 block.digTime）
  bot.digTime = function origDigTime(block) {
    let type = null;
    let enchantments = [];
    if (this.heldItem) {
      type = this.heldItem.type;
      enchantments = this.heldItem.enchants;
    }
    const headSlot = this.getEquipmentDestSlot('head');
    const headItem = this.inventory.slots[headSlot];
    if (headItem) {
      enchantments = enchantments.concat(headItem.enchants);
    }
    return block.digTime(
      type,
      this.game.gameMode === 'creative',
      ['water', 'flowing_water'].includes(this._getBlockAtEyeLevel()?.name),
      !this.entity.onGround,
      enchantments,
      this.entity.effects,
    );
  };
  bot.emit('inject_allowed');

  const ironOre = makeBlock('iron_ore');
  const deepslateIronOre = makeBlock('deepslate_iron_ore');
  const obsidian = makeBlock('obsidian');

  // 1. 铁矿 + 石镐着地应为 1150ms（原 bug 为 4550ms），滞空应为 5650ms（原 bug 为 22500ms）
  assert.equal(bot.digTime(ironOre), 1150, 'iron_ore + stone_pickaxe 着地应恢复为 1150ms');
  bot.entity.onGround = false;
  assert.equal(bot.digTime(ironOre), 5650, 'iron_ore + stone_pickaxe 滞空应为 5650ms');
  bot.entity.onGround = true;

  // 2. 深板岩铁矿 + 石镐着地应为 1700ms
  assert.equal(bot.digTime(deepslateIronOre), 1700, 'deepslate_iron_ore + stone_pickaxe 应为 1700ms');

  // 3. 黑曜石 + 钻石镐着地应为 9400ms
  bot.heldItem = makeItem('diamond_pickaxe');
  assert.equal(bot.digTime(obsidian), 9400, 'obsidian + diamond_pickaxe 应为 9400ms');

  // 4. 木斧挖铁矿不应获得镐掘加速（保持 15000ms）
  bot.heldItem = makeItem('wooden_axe');
  assert.equal(bot.digTime(ironOre), 15000, 'wooden_axe 挖 iron_ore 仍应为 15000ms');

  // 5. 1.21.1 非数组 enchants ({ enchantments: [...] }) 不抛 TypeError 且正常套用效率附魔
  bot.heldItem = makeItem('stone_pickaxe', { enchantments: [{ name: 'efficiency', lvl: 2 }] });
  assert.doesNotThrow(() => bot.digTime(ironOre), '1.21.1 非数组 enchants 不应抛 TypeError');
  assert.ok(bot.digTime(ironOre) < 1150, '非数组 efficiency 附魔应正常生效加速');

  // 6. 绝不能就地污染全局共享的 minecraft-data.materials
  assert.equal(
    md121.materials['incorrect_for_wooden_tool']?.[String(reg.itemsByName.stone_pickaxe.id)],
    undefined,
    '全局共享 minecraft-data.materials.incorrect_for_wooden_tool 不得被就地污染',
  );
});

await test('digBlock 陆地短暂滞空（onGround=false）应等待着地稳定后再开挖，水中不盲等', async () => {
  const ctx = { checkAlive: () => ({ ok: true }), remainingMs: 5000, now: Date.now() };
  const mk = (name, x, y, z, boundingBox = 'block') => ({
    name,
    diggable: name !== 'air' && name !== 'bedrock',
    boundingBox,
    position: new Vec3(x, y, z),
  });

  // Case A: 陆地起步 onGround=false，约 60ms 后着地 onGround=true -> 调用 bot.dig 时必须已着地
  const mapA = new Map([
    ['0,63,0', mk('stone', 0, 63, 0)],
    ['0,64,0', mk('air', 0, 64, 0, 'empty')],
    ['1,64,0', mk('iron_ore', 1, 64, 0)],
  ]);
  let onGroundSeenAtDig = null;
  const botA = {
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: false, isInWater: false },
    blockAt: (v) => mapA.get(`${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`) ?? mk('air', v.x, v.y, v.z, 'empty'),
    lookAt: async () => {},
    dig: async (blk) => {
      onGroundSeenAtDig = botA.entity.onGround;
      mapA.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, mk('air', blk.position.x, blk.position.y, blk.position.z, 'empty'));
    },
  };
  setTimeout(() => {
    botA.entity.onGround = true;
  }, 60);
  const resA = await digBlock(botA)({ digPos: { x: 1, y: 64, z: 0 } }, ctx);
  assert.equal(resA.outcome, 'success', JSON.stringify(resA));
  assert.equal(onGroundSeenAtDig, true, '陆地短暂滞空应在等着地稳定后再调用 bot.dig');

  // Case B: 水中 onGround=false 不等待着地，直接开挖（< 100ms 内完成）
  const mapB = new Map([
    ['0,63,0', mk('water', 0, 63, 0, 'empty')],
    ['0,64,0', mk('water', 0, 64, 0, 'empty')],
    ['1,64,0', mk('iron_ore', 1, 64, 0)],
  ]);
  const botB = {
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: false, isInWater: true },
    isInWater: true,
    blockAt: (v) => mapB.get(`${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`) ?? mk('air', v.x, v.y, v.z, 'empty'),
    lookAt: async () => {},
    dig: async (blk) => {
      mapB.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, mk('air', blk.position.x, blk.position.y, blk.position.z, 'empty'));
    },
  };
  const t0 = Date.now();
  const resB = await digBlock(botB)({ digPos: { x: 1, y: 64, z: 0 } }, ctx);
  assert.equal(resB.outcome, 'success', JSON.stringify(resB));
  assert.ok(Date.now() - t0 < 150, `水中不应阻塞等待 onGround（实际 ${Date.now() - t0}ms）`);
});

console.log('');
if (failures > 0) {
  console.error(`${failures} / ${checks} 项失败`);
  process.exit(1);
}
console.log(`全部通过（${checks} / ${checks} 项）`);
