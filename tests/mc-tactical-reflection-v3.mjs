/**
 * MC34 专项测试：Minecraft 战术反思演化 v3（Phase 2）。
 *
 * 覆盖 6 大核心模块：
 *   1. CombatPerceptionTracker & buildSnapshot：敌我动作/速度/趋近速度/朝向视线/拉弓/引信/飞弹/掩体/逃生扇面 + detach 清理
 *   2. 7 个细粒度战斗微原语：aimAt / moveControl / strafeAround / sprintJumpBack / meleeAttack / shieldControl / shootBow + 越权/中止保护
 *   3. TacticRouter 确定性路由：specificity (L3>L2>L1>L0) 优先 → testing>proven>baseline → 排除 retired/crashed + 组合签名
 *   4. TacticSandboxPool 常驻预热沙箱：热启动低延迟、while(true) <250ms 硬杀与无泄漏自动重建、VM 域纵深隔离与错误跨界安全
 *   5. runTacticSmokeTest 3 场景动态冒烟：合法策略全过；空指针崩/NaN参数/超限RPC 循环一律拦截
 *   6. McTacticRuntime + CharacterRuntime + 3 个 mc_tactic_* 工具 + 槽位契约 + L0 环境反射隔离 + 战中组合变化重选 + 崩溃瞬退基线 + 去术语化
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { compileSchema } from '@wisp/plugin-api';
import {
  BASELINE_ASSIST_DEFAULT_ID,
  BASELINE_ENCOUNTER_STEP_BACK_ID,
  BASELINE_ENGAGE_CHARGE_ID,
  BASELINE_ENGAGE_FLEE_ID,
  BehaviorScriptStore,
  COMBAT_TACTIC_SLOTS,
  CharacterRuntime,
  CombatPerceptionTracker,
  MC_DEFAULT_MIN_TRIALS,
  MC_REFLECTION_DOMAIN,
  MC_REFLECTION_SECTION_NAME,
  MC_REFLECTION_TOOL_NAMES,
  MC_TOOL_NAMES,
  McConnection,
  McTacticRuntime,
  PerEntityHaltBarrier,
  TacticSandboxPool,
  WorkerScriptRunner,
  aimAt,
  buildCompositionSignature,
  computeMatcherSpecificity,
  createMcReflectionTools,
  createMcRuntimeVfsHost,
  createMcTools,
  createMcVfsMountSpec,
  meleeAttack,
  moveControl,
  registerMcCombatReflectionSlots,
  registerMcReflectionTools,
  matchesTacticContext,
  runTacticSmokeTest,
  selectTacticForContext,
  shieldControl,
  shootBow,
  sprintJumpBack,
  strafeAround,
} from '../dist/index.js';
import { McNarrativeTracker } from '../dist/perception/narrative.js';
import { McReflexChannels } from '../dist/reflex/channels.js';

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}  (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`FAIL  ${name}  (${Date.now() - t0}ms)`);
    console.error(err);
  }
}

function makeVec3(x, y, z) {
  return {
    x,
    y,
    z,
    floored: () => makeVec3(Math.floor(x), Math.floor(y), Math.floor(z)),
    offset: (dx, dy, dz) => makeVec3(x + dx, y + dy, z + dz),
    distanceTo: (o) => Math.hypot(x - o.x, y - o.y, z - o.z),
  };
}

function makeBlock(name, x, y, z, opts = {}) {
  const emptyBB =
    name === 'air' ||
    name === 'cave_air' ||
    name === 'void_air' ||
    name === 'water' ||
    name === 'flowing_water' ||
    name === 'lava';
  return {
    name,
    diggable: name !== 'air' && name !== 'water' && name !== 'lava',
    boundingBox: opts.boundingBox ?? (emptyBB ? 'empty' : 'block'),
    position: makeVec3(x, y, z),
    getProperties: () => ({}),
  };
}

function makeFlatFloorBlocks(radius = 12, baseY = 63) {
  const blocks = new Map();
  for (let x = -radius; x <= radius; x += 1) {
    for (let z = -radius; z <= radius; z += 1) {
      blocks.set(`${x},${baseY},${z}`, makeBlock('stone', x, baseY, z));
      blocks.set(`${x},${baseY + 1},${z}`, makeBlock('air', x, baseY + 1, z));
      blocks.set(`${x},${baseY + 2},${z}`, makeBlock('air', x, baseY + 2, z));
    }
  }
  return blocks;
}

function makeFakeBot({
  position = { x: 0.5, y: 64, z: 0.5 },
  blocks = makeFlatFloorBlocks(),
  items = [],
  entities = {},
  offhand = null,
  health = 20,
  food = 20,
} = {}) {
  const emitter = new EventEmitter();
  const controlState = {
    forward: false,
    back: false,
    left: false,
    right: false,
    sprint: false,
    jump: false,
    sneak: false,
  };
  const state = {
    x: position.x,
    y: position.y,
    z: position.z,
    yaw: 0,
    pitch: 0,
    health,
    food,
    onGround: true,
    held: null,
    isUsingItem: false,
    shieldRaised: false,
  };
  const calls = {
    lookAt: [],
    look: [],
    attack: [],
    activateItem: [],
    deactivateItem: 0,
    equip: [],
    controlHistory: [],
  };
  const keyOf = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const slots = new Array(46).fill(null);
  if (offhand) slots[45] = offhand;

  const bot = {
    username: 'miao34',
    version: '1.21.1',
    game: { dimension: 'overworld' },
    physics: { gravity: 0.08 },
    oxygenLevel: 20,
    on: (ev, cb) => {
      emitter.on(ev, cb);
      return bot;
    },
    once: (ev, cb) => {
      emitter.once(ev, cb);
      return bot;
    },
    removeListener: (ev, cb) => {
      emitter.removeListener(ev, cb);
      return bot;
    },
    off: (ev, cb) => {
      emitter.off(ev, cb);
      return bot;
    },
    emit: (ev, ...args) => emitter.emit(ev, ...args),
    listenerCount: (ev) => emitter.listenerCount(ev),
    entity: {
      id: 1,
      get position() {
        return makeVec3(state.x, state.y, state.z);
      },
      velocity: { x: 0, y: 0, z: 0 },
      height: 1.8,
      get yaw() {
        return state.yaw;
      },
      get pitch() {
        return state.pitch;
      },
      get onGround() {
        return state.onGround;
      },
      isInWater: false,
      maxHealth: 20,
    },
    get health() {
      return state.health;
    },
    set health(v) {
      state.health = v;
    },
    get food() {
      return state.food;
    },
    get heldItem() {
      return state.held;
    },
    get isUsingItem() {
      return state.isUsingItem;
    },
    get shieldRaised() {
      return state.shieldRaised;
    },
    controlState,
    entities,
    players: {},
    time: { timeOfDay: 14000, day: 1 },
    inventory: {
      items: () => items,
      slots,
    },
    heldItemMatches: () => true,
    blockAt: (p) => blocks.get(keyOf(p)) ?? makeBlock('air', p.x, p.y, p.z),
    itemByName: (name) => items.find((i) => i.name === name) ?? null,
    entityById: (id) => Object.values(entities).find((e) => e.id === id) ?? null,
    lookAt: async (pos) => {
      calls.lookAt.push({ x: pos.x, y: pos.y, z: pos.z });
    },
    look: async (yaw, pitch) => {
      state.yaw = yaw;
      state.pitch = pitch;
      calls.look.push({ yaw, pitch });
    },
    setControlState: (k, v) => {
      controlState[k] = Boolean(v);
      calls.controlHistory.push({ k, v: Boolean(v) });
    },
    clearControlStates: () => {
      for (const k of Object.keys(controlState)) controlState[k] = false;
    },
    equip: async (item, dest) => {
      calls.equip.push({ name: item?.name, dest });
      if (dest === 'off-hand') slots[45] = item;
      else state.held = item;
    },
    activateItem: (offHand = false) => {
      state.isUsingItem = true;
      if (offHand) state.shieldRaised = true;
      calls.activateItem.push({ offHand });
    },
    deactivateItem: () => {
      state.isUsingItem = false;
      state.shieldRaised = false;
      calls.deactivateItem += 1;
    },
    attack: (ent) => {
      calls.attack.push({ id: ent?.id, name: ent?.name });
    },
    waitForTicks: async () => {},
    quit: () => {},
    _state: state,
    _calls: calls,
    _blocks: blocks,
  };
  return bot;
}

function makePrimCtx(overrides = {}) {
  const ac = new AbortController();
  return {
    signal: ac.signal,
    abort: (reason) => ac.abort(reason),
    remainingMs: 3000,
    checkAlive: () => (ac.signal.aborted ? { ok: false, reason: 'aborted' } : { ok: true }),
    resolveEntityPosition: () => null,
    ...overrides,
  };
}

function makeFakeReflectionService(opts = {}) {
  const maxLiveTrials = Number.isFinite(opts.maxLiveTrials) ? opts.maxLiveTrials : 3000;
  const slots = new Map();
  const experiments = new Map(); // key = `${entityId}:${expId}`
  const trials = [];
  const references = new Map(); // key = `${entityId}:${expId}`
  const listeners = new Set();

  const signals = [];

  return {
    slots,
    experiments,
    trials,
    references,
    signals,
    notifySignal(entityId, signal) {
      signals.push({ entityId, ...signal });
    },
    registerSlot(def) {
      const k = `${def.domain}:${def.slot}`;
      slots.set(k, def);
      return () => slots.delete(k);
    },
    async listExperiments(entityId, filter = {}) {
      const list = [];
      for (const exp of experiments.values()) {
        if (exp.entityId !== entityId) continue;
        if (filter.domain && exp.domain !== filter.domain) continue;
        if (filter.slot && exp.slot !== filter.slot) continue;
        list.push(exp);
      }
      return list;
    },
    async registerExperiment(entityId, input) {
      const now = Date.now();
      const rec = {
        entityId,
        expId: input.expId,
        domain: input.domain,
        slot: input.slot,
        name: input.name,
        version: input.version,
        matcher: input.matcher,
        specificity: input.specificity,
        artifactRef: input.artifactRef,
        rationale: input.rationale,
        status: input.status ?? 'testing',
        minTrials: input.minTrials ?? 10,
        createdAtMs: now,
        updatedAtMs: now,
      };
      experiments.set(`${entityId}:${rec.expId}`, rec);
      return rec;
    },
    async recordTrial(entityId, input) {
      const t = {
        trialId: `trl-${trials.length + 1}`,
        entityId,
        ...input,
        recordedAtMs: input.recordedAtMs ?? Date.now(),
      };
      trials.push(t);
      const refKey = `${entityId}:${input.expId}`;
      const prevRef = references.get(refKey) ?? {
        expId: input.expId,
        domain: input.domain,
        slot: input.slot,
        totalTrials: 0,
        outcomeCounts: { success: 0, partial: 0, failure: 0, died: 0, timeout: 0, crashed: 0 },
        metrics: {},
        contextSlices: [],
        referenceTrials: [],
        updatedAtMs: 0,
      };
      const outcomeCounts = {
        ...prevRef.outcomeCounts,
        [input.outcome]: (prevRef.outcomeCounts[input.outcome] ?? 0) + 1,
      };
      const metrics = { ...prevRef.metrics };
      for (const [k, v] of Object.entries(input.metrics ?? {})) {
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        const old = metrics[k] ?? { count: 0, sum: 0, avg: 0, median: 0, min: v, max: v };
        const count = old.count + 1;
        const sum = old.sum + v;
        metrics[k] = {
          count,
          sum,
          avg: Math.round((sum / count) * 100) / 100,
          median: v,
          min: Math.min(old.min, v),
          max: Math.max(old.max, v),
        };
      }
      references.set(refKey, {
        ...prevRef,
        totalTrials: prevRef.totalTrials + 1,
        outcomeCounts,
        metrics,
        referenceTrials: [t, ...prevRef.referenceTrials].slice(0, 6),
        updatedAtMs: Math.max(prevRef.updatedAtMs, t.recordedAtMs),
      });

      const entityTrialIndices = [];
      for (let i = 0; i < trials.length; i += 1) {
        if (trials[i].entityId === entityId) entityTrialIndices.push(i);
      }
      while (entityTrialIndices.length > maxLiveTrials) {
        const dropIdx = entityTrialIndices.shift();
        trials.splice(dropIdx, 1);
        for (let i = 0; i < entityTrialIndices.length; i += 1) {
          entityTrialIndices[i] -= 1;
        }
      }

      const exp = experiments.get(`${entityId}:${input.expId}`);
      if (exp && input.outcome === 'crashed') {
        const updated = { ...exp, status: 'crashed', updatedAtMs: Date.now() };
        experiments.set(`${entityId}:${input.expId}`, updated);
        for (const fn of listeners) {
          fn({ entityId, domain: exp.domain, experiment: updated, reason: 'crashed' });
        }
      }
      return t;
    },
    async queryTrials(entityId, filter = {}) {
      return trials
        .filter(
          (t) =>
            t.entityId === entityId &&
            (!filter.domain || t.domain === filter.domain) &&
            (!filter.slot || t.slot === filter.slot) &&
            (!filter.expId || t.expId === filter.expId) &&
            (!filter.outcome || t.outcome === filter.outcome) &&
            (filter.sinceMs === undefined || t.recordedAtMs >= filter.sinceMs),
        )
        .sort((a, b) => b.recordedAtMs - a.recordedAtMs)
        .slice(0, filter.limit ?? 200);
    },
    async listExperimentReferences(entityId, filter = {}) {
      const out = [];
      for (const ref of references.values()) {
        if (filter.domain && ref.domain !== filter.domain) continue;
        if (filter.slot && ref.slot !== filter.slot) continue;
        if (filter.expId && ref.expId !== filter.expId) continue;
        const belongs = references.get(`${entityId}:${ref.expId}`) === ref;
        if (belongs) out.push(ref);
      }
      return out.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    },
    onExperimentChanged(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    emitExperimentChanged(ev) {
      const exp = experiments.get(`${ev.entityId}:${ev.experiment.expId}`);
      if (exp) experiments.set(`${ev.entityId}:${exp.expId}`, ev.experiment);
      for (const fn of listeners) fn(ev);
    },
  };
}

// =========================================================================
// T1. CombatPerceptionTracker & buildSnapshot 敌我动作与空间位置感知
// =========================================================================
await test('T1. CombatPerceptionTracker 感知敌方速度/拉弓/引信/视线/飞弹/地形与 detach 清理', async () => {
  let nowMs = 10_000;
  const tracker = new CombatPerceptionTracker(() => nowMs);
  const blocks = makeFlatFloorBlocks(12, 63);
  // Wall blocks LoS to zombie at (0.5, 64, 6.5) AND gives a cover column
  blocks.set('0,64,3', makeBlock('cobblestone', 0, 64, 3));
  blocks.set('0,65,3', makeBlock('cobblestone', 0, 65, 3));

  const entities = {
    s1: {
      id: 101,
      name: 'skeleton',
      type: 'mob',
      position: makeVec3(10.5, 64, 0.5),
      velocity: { x: -0.25, y: 0, z: 0 },
      yaw: Math.PI / 2, // facing -X towards bot at x=0.5
      pitch: 0,
      heldItem: { name: 'bow' },
      metadata: { 8: 0x01 },
      onGround: true,
      health: 20,
    },
    c1: {
      id: 102,
      name: 'creeper',
      type: 'mob',
      position: makeVec3(4.5, 64, 0.5),
      yaw: Math.PI / 2,
      metadata: { 16: 1 },
      fuseElapsedMs: 450,
      onGround: true,
      health: 20,
    },
    z1: {
      id: 103,
      name: 'zombie',
      type: 'mob',
      position: makeVec3(0.5, 64, 6.5),
      yaw: 0,
      onGround: true,
      health: 18,
    },
    a1: {
      id: 201,
      name: 'arrow',
      type: 'projectile',
      position: makeVec3(5.5, 65, 0.5),
      velocity: { x: -1.5, y: 0, z: 0 },
    },
  };

  const bot = makeFakeBot({
    blocks,
    entities,
    items: [{ name: 'iron_sword', count: 1 }, { name: 'shield', count: 1 }],
    offhand: { name: 'shield', count: 1 },
  });
  bot._state.held = { name: 'iron_sword', count: 1 };

  tracker.attach(bot);
  assert.equal(bot.listenerCount('entitySwingArm'), 1);
  assert.equal(bot.listenerCount('entityHurt'), 1);
  assert.equal(bot.listenerCount('physicsTick'), 1);

  tracker.sampleBotState(bot, nowMs);
  bot.emit('entitySwingArm', entities.s1);
  bot.emit('entityHurt', entities.z1);

  nowMs += 250;
  const snap = tracker.buildSnapshot(bot, { maxDistance: 24, nowMs });

  assert.equal(snap.composition.count, 3);
  assert.equal(snap.composition.countTier, 'pack');
  assert.equal(snap.composition.hasRanged, true);
  assert.equal(snap.composition.hasExplosive, true);
  assert.equal(snap.composition.hasMelee, true);
  assert.equal(snap.composition.foeKey, 'creeper+skeleton+zombie');

  // Ignited creeper sorted first
  assert.equal(snap.enemies[0].name, 'creeper');
  assert.equal(snap.enemies[0].isIgnited, true);
  assert.equal(snap.enemies[0].fuseElapsedMs, 450);
  assert.equal(snap.enemies[0].fuseRemainingEstMs, 1050);

  const skel = snap.enemies.find((e) => e.name === 'skeleton');
  assert.ok(skel);
  assert.equal(skel.isDrawingBow, true);
  assert.equal(skel.handActiveMs, 250);
  assert.equal(skel.facingSelf, true);
  assert.ok((skel.facingSelfDot ?? 0) > 0.9);
  assert.equal(skel.hasLineOfSight, true);
  assert.ok(skel.closingSpeed > 0.2, `skeleton closingSpeed=${skel.closingSpeed}`);
  assert.equal(skel.lastSwingMsAgo, 250);

  const zomb = snap.enemies.find((e) => e.name === 'zombie');
  assert.ok(zomb);
  assert.equal(zomb.hasLineOfSight, false, 'stone wall at z=3 blocks LoS to z=6.5');
  assert.equal(zomb.lastHurtMsAgo, 250);

  assert.equal(snap.projectiles.length, 1);
  assert.equal(snap.projectiles[0].kind, 'arrow');
  assert.ok((snap.projectiles[0].etaMs ?? 0) > 0);
  assert.ok(Math.abs(snap.projectiles[0].lateralDodgeDir?.z ?? 0) > 0.9);

  assert.ok(snap.terrain.openEscapeBearings.length > 0);
  assert.equal(snap.terrain.flankBearings.leftClear || snap.terrain.flankBearings.rightClear, true);
  assert.ok(snap.terrain.nearestCover !== null);
  assert.ok(snap.recentEvents.some((e) => e.kind === 'bow_draw' && e.name === 'skeleton'));

  tracker.detach();
  assert.equal(bot.listenerCount('entitySwingArm'), 0);
  assert.equal(bot.listenerCount('entityHurt'), 0);
  assert.equal(bot.listenerCount('physicsTick'), 0);
  tracker.dispose();
});

// =========================================================================
// T2. 7 个细粒度战斗微原语 + 越权/中止保护
// =========================================================================
await test('T2. 7 个战斗微原语行为正确、仅打明确敌怪、并在完成/中止后清理按键与盾/弓态', async () => {
  const entities = {
    h1: {
      id: 101,
      name: 'skeleton',
      type: 'hostile',
      position: makeVec3(8.5, 64, 0.5),
      velocity: { x: 0, y: 0, z: 2.0 },
    },
    p1: {
      id: 202,
      name: 'Alex',
      type: 'player',
      position: makeVec3(2.5, 64, 0.5),
    },
    a1: {
      id: 203,
      name: 'wolf',
      type: 'mob',
      position: makeVec3(2.5, 64, 2.5),
    },
  };
  const blocks = makeFlatFloorBlocks(12, 63);
  const bowItem = { name: 'bow', count: 1 };
  const arrowItem = { name: 'arrow', count: 16 };
  const shieldItem = { name: 'shield', count: 1 };
  const bot = makeFakeBot({
    entities,
    blocks,
    items: [bowItem, arrowItem, shieldItem],
    offhand: shieldItem,
  });

  // 1. aimAt with lead prediction
  const ctx = makePrimCtx();
  const aimRes = await aimAt(bot)({ handle: '101', leadMs: 500, yOffset: 1.0 }, ctx);
  assert.equal(aimRes.outcome, 'success');
  assert.ok(Math.abs(aimRes.output.aimedAt.z - 1.5) < 0.05, 'leadMs=500 * vz=2.0 -> z=1.5');

  // 2. moveControl clears control state
  const mvRes = await moveControl(bot)({ forward: true, sprint: true, durationMs: 70 }, ctx);
  assert.equal(mvRes.outcome, 'success');
  assert.equal(bot.controlState.forward, false);
  assert.equal(bot.controlState.sprint, false);

  // 3. strafeAround auto-side avoids blocked/lava left if needed
  const stRes = await strafeAround(bot)({ handle: '101', direction: 'left', desiredDistance: 4, durationMs: 90 }, ctx);
  assert.equal(stRes.outcome, 'success');
  assert.equal(stRes.output.direction, 'left');
  assert.equal(bot.controlState.left, false);

  // 4. sprintJumpBack + abort mid-slice clears controls
  const sjbAbortCtx = makePrimCtx();
  setTimeout(() => sjbAbortCtx.abort('user-stop'), 40);
  const sjbRes = await sprintJumpBack(bot)({ handle: '101', durationMs: 400 }, sjbAbortCtx);
  assert.notEqual(sjbRes.outcome, 'success');
  assert.equal(bot.controlState.forward, false);
  assert.equal(bot.controlState.jump, false);

  // 5. meleeAttack hits hostile, rejects player & passive wolf
  bot.entities.zClose = { id: 109, name: 'zombie', type: 'hostile', position: makeVec3(2.2, 64, 0.5) };
  const meleeOk = await meleeAttack(bot)({ handle: '109' }, ctx);
  assert.equal(meleeOk.outcome, 'success');
  assert.equal(bot._calls.attack.length, 1);

  const meleeRejectPlayer = await meleeAttack(bot)({ handle: '202' }, ctx);
  assert.equal(meleeRejectPlayer.outcome, 'failure');
  assert.equal(meleeRejectPlayer.reason, 'forbidden_target_category');

  const meleeRejectWolf = await meleeAttack(bot)({ handle: '203' }, ctx);
  assert.equal(meleeRejectWolf.outcome, 'failure');

  // 6. shieldControl activate & deactivate
  const shOn = await shieldControl(bot)({ active: true, aimHandle: '101', holdMs: 160 }, ctx);
  assert.equal(shOn.outcome, 'success');
  assert.equal(bot.isUsingItem, false, 'defendWithShield releases after holdMs');
  const shOff = await shieldControl(bot)({ active: false }, ctx);
  assert.equal(shOff.outcome, 'success');

  // 7. shootBow charges & releases item, rejects player target
  const bowOk = await shootBow(bot)({ handle: '101', chargeMs: 320, leadMs: 200 }, ctx);
  assert.equal(bowOk.outcome, 'success');
  assert.equal(bowOk.output.fired, true);
  assert.equal(bot.isUsingItem, false, 'bow deactivated in finally');
  assert.ok(bot._calls.deactivateItem >= 1);

  const bowReject = await shootBow(bot)({ handle: '202', chargeMs: 320 }, ctx);
  assert.equal(bowReject.outcome, 'failure');
  assert.equal(bowReject.reason, 'forbidden_target_category');
});

// =========================================================================
// T3. TacticRouter 确定性路由 & 战中组合变化签名
// =========================================================================
await test('T3. TacticRouter 严格按 specificity(L3>L2>L1>L0) → testing>proven>baseline 路由并排除 retired/crashed', async () => {
  const sL3 = computeMatcherSpecificity({ entityTypes: ['skeleton'], countTier: 'pair', isEnclosed: false });
  const sL2 = computeMatcherSpecificity({ entityTypes: ['skeleton'] });
  const sL1 = computeMatcherSpecificity({ countTier: 'pair' });
  const sL0 = computeMatcherSpecificity({});
  assert.ok(sL3 >= 300 && sL2 >= 100 && sL2 < 300 && sL1 >= 10 && sL1 < 100 && sL0 === 0);

  const tracker = new CombatPerceptionTracker(() => 5000);
  const bot = makeFakeBot({
    entities: {
      s1: { id: 101, name: 'skeleton', type: 'hostile', position: makeVec3(6, 64, 0) },
      s2: { id: 102, name: 'skeleton', type: 'hostile', position: makeVec3(7, 64, 2) },
    },
  });
  const snapPair = tracker.buildSnapshot(bot);

  const makeRec = (expId, status, matcher, extra = {}) => ({
    expId,
    domain: MC_REFLECTION_DOMAIN,
    slot: 'combat_engage',
    name: expId,
    version: 1,
    matcher,
    specificity: computeMatcherSpecificity(matcher),
    status,
    rationale: 'test',
    code: 'export async function engage() { return { ok: true }; }',
    minTrials: 10,
    createdAtMs: 1,
    updatedAtMs: 1,
    ...extra,
  });

  // L3 proven MUST beat L1 testing!
  const chosen1 = selectTacticForContext(
    [
      makeRec('base', 'baseline', {}),
      makeRec('l1-testing', 'testing', { hasRanged: true }),
      makeRec('l3-proven', 'proven', { entityTypes: ['skeleton'], countTier: 'pair', isEnclosed: false }),
      makeRec('l3-crashed', 'crashed', { entityTypes: ['skeleton'], countTier: 'pair', isEnclosed: false }),
    ],
    { snapshot: snapPair },
  );
  assert.equal(chosen1?.expId, 'l3-proven');

  // Same specificity: testing > proven > baseline, retired excluded
  const chosen2 = selectTacticForContext(
    [
      makeRec('l1-retired', 'retired', { hasRanged: true }, { version: 9 }),
      makeRec('l1-proven', 'proven', { hasRanged: true }),
      makeRec('l1-testing', 'testing', { hasRanged: true }),
    ],
    { snapshot: snapPair },
  );
  assert.equal(chosen2?.expId, 'l1-testing');

  // Composition signature shifts when zombie enters
  const sigBefore = buildCompositionSignature(snapPair);
  bot.entities.z1 = { id: 3, name: 'zombie', type: 'hostile', position: makeVec3(4, 64, 0) };
  const snapMixed = tracker.buildSnapshot(bot);
  const sigAfter = buildCompositionSignature(snapMixed);
  assert.notEqual(sigBefore, sigAfter);
});

// =========================================================================
// T4. TacticSandboxPool 常驻预热沙箱、<250ms 硬杀与无泄漏自动重建、VM 隔离
// =========================================================================
await test('T4. TacticSandboxPool 预热复用、同步死循环硬杀后自动重建、以及 VM 逃逸与跨界错误拦截', async () => {
  const pool = new TacticSandboxPool();
  try {
    await pool.warmup();
    const dummyBridge = {
      sense: { combatSnapshot: async () => ({ enemies: [] }) },
      actions: {},
      checkAllowed: () => ({ ok: true }),
    };

    const tWarm0 = Date.now();
    const okRes = await pool.run(
      'export async function react(api, snap) { const s = await api.sense.combatSnapshot({}); return { ok: true, count: s.enemies.length }; }',
      dummyBridge,
      { entrypoint: 'react', arg: {}, timeoutMs: 1000 },
    );
    const warmElapsed = Date.now() - tWarm0;
    assert.equal(okRes.ok, true);
    assert.equal(okRes.output?.count, 0);
    assert.ok(warmElapsed < 350, `warm worker execution should be fast, got ${warmElapsed}ms`);

    // Hard terminate while(true){}
    const tKill0 = Date.now();
    const hangRes = await pool.run(
      'export async function react() { while (true) {} }',
      dummyBridge,
      { entrypoint: 'react', arg: {}, timeoutMs: 70 },
    );
    const killElapsed = Date.now() - tKill0;
    assert.equal(hangRes.ok, false);
    assert.equal(hangRes.status, 'timeout');
    assert.ok(killElapsed < 400, `hard terminate took ${killElapsed}ms`);

    // Next run automatically respawns worker and completes cleanly
    const recoverRes = await pool.run(
      'export async function engage() { return { ok: true, recovered: true }; }',
      dummyBridge,
      { entrypoint: 'engage', arg: {}, timeoutMs: 1500 },
    );
    assert.equal(recoverRes.ok, true);
    assert.equal(recoverRes.output?.recovered, true);

    // VM realm isolation: static validator blocks process/constructor escape, AND runtime error stays inside VM realm
    const staticBlocked = await pool.run(
      'export async function react() { return process.env; }',
      dummyBridge,
      { entrypoint: 'react', arg: {}, timeoutMs: 500 },
    );
    assert.equal(staticBlocked.ok, false);
    assert.equal(staticBlocked.status, 'validation-failed');

    const rpcErrBridge = {
      sense: {
        combatSnapshot: async () => {
          throw new Error('boom-from-host');
        },
      },
      actions: {},
    };
    const caughtErrRes = await pool.run(
      `export async function react(api) {
        try {
          await api.sense.combatSnapshot({});
          return { ok: true };
        } catch (e) {
          let escaped = false;
          try {
            const ctorKey = 'constr' + 'uctor';
            const Ctor = e[ctorKey][ctorKey];
            const fn = Ctor('return typeof pro' + 'cess');
            escaped = fn() === 'object';
          } catch {
            escaped = false;
          }
          return { ok: true, msg: String(e.message), escaped };
        }
      }`,
      rpcErrBridge,
      { entrypoint: 'react', arg: {}, timeoutMs: 1000 },
    );
    assert.equal(caughtErrRes.ok, true);
    assert.equal(caughtErrRes.output?.msg, 'boom-from-host');
    assert.equal(caughtErrRes.output?.escaped, false);
  } finally {
    await pool.dispose();
  }
});

// =========================================================================
// T5. runTacticSmokeTest 3 场景动态冒烟
// =========================================================================
await test('T5. runTacticSmokeTest 放行合法战术、拦下空指针崩溃/NaN参数/超限RPC死循环', async () => {
  const pool = new TacticSandboxPool();
  await pool.warmup();
  try {
    const validEngage = `
      export async function engage(api, params) {
        const snap = await api.sense.combatSnapshot({});
        if (!snap || !Array.isArray(snap.enemies) || snap.enemies.length === 0) {
          return { ok: true, outcome: 'partial' };
        }
        const t = snap.enemies[0];
        if (t && t.handle) {
          await api.actions.aimAt({ handle: t.handle, yOffset: 1.0 });
          await api.actions.strafeAround({ handle: t.handle, direction: 'auto', desiredDistance: 3.5, durationMs: 120 });
          await api.actions.meleeAttack({ handle: t.handle });
        }
        return { ok: true, outcome: 'success' };
      }
    `;
    const okEngage = await runTacticSmokeTest({
      slot: 'combat_engage',
      code: validEngage,
      matcher: { entityTypes: ['zombie'], countTier: 'single' },
      pool,
    });
    assert.equal(okEngage.ok, true, `valid engage failed: ${JSON.stringify(okEngage)}`);
    assert.equal(okEngage.scenarios.length, 3);

    const validReact = `
      export async function react(api, snap) {
        const foes = Array.isArray(snap?.enemies) ? snap.enemies : [];
        if (foes.length === 0) return { ok: true, action: 'none' };
        if (snap?.self?.hasShield && snap?.composition?.hasRanged) {
          await api.actions.shieldControl({ active: true, aimHandle: foes[0].handle, holdMs: 250 });
        } else {
          await api.actions.sprintJumpBack({ handle: foes[0].handle, durationMs: 250 });
        }
        return { ok: true };
      }
    `;
    const okReact = await runTacticSmokeTest({
      slot: 'encounter_reaction',
      code: validReact,
      matcher: { hasRanged: true, hasShield: true },
      pool,
    });
    assert.equal(okReact.ok, true, `valid react failed: ${JSON.stringify(okReact)}`);

    // Bad 1: crashes when enemies[0] is missing / null-unsafe on some tick
    const crashScript = `
      export async function engage(api) {
        const snap = await api.sense.combatSnapshot({});
        if (snap.terrain.isEnclosed) {
          throw new Error('forgot enclosed handling');
        }
        return { ok: true };
      }
    `;
    const crashRes = await runTacticSmokeTest({
      slot: 'combat_engage',
      code: crashScript,
      matcher: { entityTypes: ['zombie'] },
      pool,
    });
    assert.equal(crashRes.ok, false);

    // Bad 2: passes NaN into micro-primitive
    const nanScript = `
      export async function engage(api) {
        const snap = await api.sense.combatSnapshot({});
        await api.actions.moveControl({ forward: true, durationMs: Number('bad') });
        return { ok: true };
      }
    `;
    const nanRes = await runTacticSmokeTest({
      slot: 'combat_engage',
      code: nanScript,
      matcher: {},
      pool,
    });
    assert.equal(nanRes.ok, false);
    assert.ok(nanRes.diagnostics.some((d) => d.code === 'SMOKE_NAN_PARAM'));

    // Bad 3: excessive RPC loop (>120 calls)
    const spamScript = `
      export async function engage(api) {
        for (let i = 0; i < 135; i += 1) {
          await api.sense.combatSnapshot({});
        }
        return { ok: true };
      }
    `;
    const spamRes = await runTacticSmokeTest({
      slot: 'combat_engage',
      code: spamScript,
      matcher: {},
      pool,
    });
    assert.equal(spamRes.ok, false);

    // T5b: >32 KiB 战术脚本默认允许，显式传入 maxScriptBytes 时按正数上限拒绝
    const hugeEngage =
      `${validEngage}\n// ${'t'.repeat(33 * 1024)}\n`;
    assert.ok(Buffer.byteLength(hugeEngage, 'utf8') > 32 * 1024);
    const defaultHugeTactic = await runTacticSmokeTest({
      slot: 'combat_engage',
      code: hugeEngage,
      matcher: { entityTypes: ['zombie'] },
      pool,
    });
    assert.equal(
      defaultHugeTactic.ok,
      true,
      `>32 KiB 战术脚本默认不得被拒绝: ${JSON.stringify(defaultHugeTactic)}`,
    );
    const limitedHugeTactic = await runTacticSmokeTest({
      slot: 'combat_engage',
      code: hugeEngage,
      matcher: { entityTypes: ['zombie'] },
      pool,
      maxScriptBytes: 32_768,
    });
    assert.equal(limitedHugeTactic.ok, false);
    assert.equal(
      limitedHugeTactic.diagnostics.some((d) => d.code === 'SCRIPT_TOO_LARGE'),
      true,
    );
  } finally {
    await pool.dispose();
  }
});

// =========================================================================
// T6. McTacticRuntime + CharacterRuntime + 3 工具 + L0 隔离 + 战中重选 + 崩溃回退
// =========================================================================
await test('T6. 完整集成：3 mc_tactic_* 工具、Cordis 槽位注册、战中重选、崩溃瞬退基线、去保姆与 L0/L1 分层', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-mc34-'));
  const reflectionSvc = makeFakeReflectionService();

  // Cordis root ctx slot registration with reflection service
  const rootCtx = new Context();
  rootCtx.provide('reflection', reflectionSvc);
  const disposeSlots = registerMcCombatReflectionSlots(rootCtx);
  await new Promise((r) => setTimeout(r, 20));

  const engageSlot = reflectionSvc.slots.get(`${MC_REFLECTION_DOMAIN}:combat_engage`);
  const assistSlot = reflectionSvc.slots.get(`${MC_REFLECTION_DOMAIN}:combat_assist`);
  const reactSlot = reflectionSvc.slots.get(`${MC_REFLECTION_DOMAIN}:encounter_reaction`);
  assert.ok(engageSlot && assistSlot && reactSlot, 'all 3 slots (combat_engage, combat_assist, encounter_reaction) must register under game:minecraft');
  assert.equal(engageSlot.minTrials, MC_DEFAULT_MIN_TRIALS);
  assert.equal(assistSlot.minTrials, MC_DEFAULT_MIN_TRIALS);
  assert.equal(reactSlot.minTrials, MC_DEFAULT_MIN_TRIALS);

  const entities = {
    z1: {
      id: 301,
      name: 'zombie',
      type: 'hostile',
      position: makeVec3(2.2, 64, 0.5),
      yaw: Math.PI / 2,
      health: 20,
    },
  };
  const blocks = makeFlatFloorBlocks(12, 63);
  const bot = makeFakeBot({
    entities,
    blocks,
    items: [{ name: 'iron_sword', count: 1 }, { name: 'shield', count: 1 }],
    offhand: { name: 'shield', count: 1 },
    health: 3, // Deliberately low HP to prove NO nanny threshold blocks testing!
  });
  bot._state.held = { name: 'iron_sword', count: 1 };

  const conn = new McConnection(
    { host: '127.0.0.1', port: 25565, username: 'miao34', offlineMode: true, viewDistance: 16 },
    async () => bot,
  );
  await conn.connect();
  const runner = new WorkerScriptRunner();
  const scriptStore = new BehaviorScriptStore({ dataDir: dir, validator: runner });
  const rt = new CharacterRuntime({
    entityId: 'ent-mc34',
    username: 'miao34',
    connection: conn,
    haltBarrier: new PerEntityHaltBarrier('ent-mc34'),
    reflexChannels: new McReflexChannels(),
    narrative: new McNarrativeTracker(),
    scriptRunner: runner,
    scriptStore,
    getReflection: () => reflectionSvc,
    defaultViewDistance: 16,
    speechMinIntervalMs: 0,
    behaviorTimeoutMs: 10_000,
    perceptionIntervalMs: 0,
    reflexIntervalMs: 0,
    damageCoalesceMs: 10,
    now: () => Date.now(),
  });
  await rt.tacticRuntime.init();

  try {
    // 6a. 3 mc_tactic_* tools, schema validity, loop isolation (loops: ['reflection'])
    assert.deepEqual([...MC_REFLECTION_TOOL_NAMES], [
      'mc_tactic_list',
      'mc_tactic_test',
      'mc_tactic_propose',
    ]);
    assert.equal(MC_REFLECTION_TOOL_NAMES.includes('mc_tactic_inspect'), false, 'mc_tactic_inspect 必须已退场');
    assert.equal(MC_REFLECTION_SECTION_NAME, 'mc-tactical-reflection');

    const host = {
      hasEntityBehaviorAccess: (eid) => eid === 'ent-mc34',
      listEntityTactics: async (_eid, slot) => await rt.listTactics(slot),
      testEntityTactic: async (_eid, input) => await rt.testTacticCandidate(input),
      proposeEntityTactic: async (_eid, input) => await rt.proposeTactic(input),
    };
    const tools = createMcReflectionTools(host);
    assert.equal(tools.length, 3);
    for (const t of tools) {
      assert.equal(compileSchema(t.parameters).ok, true, `schema invalid for ${t.name}`);
    }

    const registeredTools = [];
    const restrictFns = [];
    const registeredSections = [];
    const mockCtx = {
      tools: {
        register: (tool) => {
          registeredTools.push(tool);
          return () => {};
        },
        restrict: (fn) => {
          restrictFns.push(fn);
          return () => {};
        },
      },
      prompts: {
        section: (sec) => {
          registeredSections.push(sec);
          return () => {};
        },
      },
    };
    const disposeTools = registerMcReflectionTools(mockCtx, host);
    assert.equal(registeredTools.length, 3);
    assert.equal(restrictFns.length, 1);
    assert.equal(registeredSections.length, 1);
    assert.deepEqual([...registeredSections[0].loops], ['reflection']);
    for (const tool of registeredTools) {
      assert.equal(restrictFns[0](tool, { loopKind: 'main', scope: { entityId: 'ent-mc34' } }), false);
      assert.equal(restrictFns[0](tool, { loopKind: 'reflection', scope: { entityId: 'ent-mc34' } }), true);
      assert.equal(restrictFns[0](tool, { loopKind: 'reflection', scope: { entityId: 'other-ent' } }), false);
    }
    disposeTools();

    // 6b. Propose single-zombie tactic + mixed pack tactic (with mid-fight composition change!)
    const proposeTool = tools.find((t) => t.name === 'mc_tactic_propose');
    const listTool = tools.find((t) => t.name === 'mc_tactic_list');
    assert.ok(proposeTool && listTool);

    // 战术源码检视改由内核 VFS 挂载承接（`tactics/<slot>/<expId>.js`）
    const tacticVfsSpec = createMcVfsMountSpec(createMcRuntimeVfsHost(rt, 'ent-mc34'));
    const reflAccess = { entityId: 'ent-mc34', loopKind: 'reflection' };
    const mainAccess = { entityId: 'ent-mc34', loopKind: 'main' };

    const singleProp = await proposeTool.execute(
      {
        slot: 'combat_engage',
        expId: 'tactic_single_zombie',
        name: '单僵尸近身斩',
        matcher: { entityTypes: ['zombie'], countTier: 'single' },
        rationale: '测试低血量不设保姆也能正常上场迎击，并在群怪加入时重选',
        code: `
          export async function engage(api) {
            const snap1 = await api.sense.combatSnapshot({});
            if (!snap1 || snap1.enemies.length === 0) return { ok: true, outcome: 'partial' };
            await api.actions.meleeAttack({ handle: snap1.enemies[0].handle });
            await api.sleep(60);
            // Poll again so composition-change trigger catches the newly spawned skeleton
            await api.sense.combatSnapshot({});
            await api.sleep(180);
            return { ok: true, outcome: 'success' };
          }
        `,
      },
      { entityId: 'ent-mc34' },
    );
    assert.equal(singleProp.ok, true, JSON.stringify(singleProp));

    const packProp = await proposeTool.execute(
      {
        slot: 'combat_engage',
        expId: 'tactic_zombie_skel_pack',
        name: '僵尸骷髅混合走位',
        matcher: { entityTypes: ['zombie', 'skeleton'], countTier: 'pair' },
        rationale: '组合变化后切到混合应对战术',
        code: `
          export async function engage(api) {
            const snap = await api.sense.combatSnapshot({});
            const foes = snap?.enemies ?? [];
            if (foes.length > 0) {
              await api.actions.aimAt({ handle: foes[0].handle });
              await api.actions.meleeAttack({ handle: foes[0].handle });
            }
            return { ok: true, outcome: 'success' };
          }
        `,
      },
      { entityId: 'ent-mc34' },
    );
    assert.equal(packProp.ok, true, JSON.stringify(packProp));

    // Verify minTrials === 10 recorded on reflection service, auto_trial mounted into router.json, and clean world view notice (NO code leaked!)
    const registeredSingle = reflectionSvc.experiments.get('ent-mc34:tactic_single_zombie');
    assert.equal(registeredSingle?.minTrials, 10);
    assert.equal(registeredSingle?.domain, MC_REFLECTION_DOMAIN);
    assert.equal(singleProp.autoMounted, true);
    assert.equal(packProp.autoMounted, true);
    const routerAfterPropose = await rt.tacticRuntime.reloadRouter();
    assert.equal(routerAfterPropose.routes.combat_engage.length, 2, 'Scheme A: 冒烟通过后应自动以 auto_trial 挂载试跑路由');
    assert.equal(
      routerAfterPropose.routes.combat_engage.every((r) => r.source === 'auto_trial'),
      true,
      '自动挂载规则应标记 source === auto_trial',
    );
    const view = await rt.renderWorldView();
    assert.equal(view.includes('反思待审候选脚本'), false);
    assert.equal(view.includes('新整理好的战斗应对方案'), true, 'propose 后应向伙伴给出轻量自然说明提醒');
    assert.equal(view.includes('自动试跑 2 条'), true, '世界视图应简洁显示当前启用的自动试跑战术数');

    // 自动挂载后无需手动 set_route 即可直接运行并在战中组合变化重选
    setTimeout(() => {
      entities.sNew = {
        id: 302,
        name: 'skeleton',
        type: 'hostile',
        position: makeVec3(5.5, 64, 0.5),
        yaw: Math.PI / 2,
        health: 20,
      };
    }, 35);

    const autoEngageRes = await rt.tacticRuntime.executeCombatEngage({ maxDistance: 24, collectDrops: false });
    assert.equal(autoEngageRes.ok, true, `auto-mounted engageRes failed: ${JSON.stringify(autoEngageRes)}`);
    assert.ok(autoEngageRes.rerouteCount >= 1, `expected mid-fight reroute on auto_trial routes, got ${autoEngageRes.rerouteCount}`);
    assert.equal(autoEngageRes.expId, 'tactic_zombie_skel_pack');

    // 伙伴通过 mc_tactic 主动固定路由时，升级为 source === 'partner' 且无 10 场限制
    delete entities.sNew;
    const mountSingle = await rt.handleTacticTool({
      op: 'set_route',
      slot: 'combat_engage',
      tacticId: 'tactic_single_zombie',
      matcher: { entityTypes: ['zombie'], countTier: 'single' },
    });
    assert.equal(mountSingle.ok, true);
    assert.equal(mountSingle.rule?.source, 'partner');
    const mountPack = await rt.handleTacticTool({
      op: 'set_route',
      slot: 'combat_engage',
      tacticId: 'tactic_zombie_skel_pack',
      matcher: { entityTypes: ['zombie', 'skeleton'], countTier: 'pair' },
    });
    assert.equal(mountPack.ok, true);
    assert.equal(mountPack.rule?.source, 'partner');

    // Trigger mid-fight composition change shortly after single_zombie engages (now partner-pinned)
    setTimeout(() => {
      entities.sNew = {
        id: 302,
        name: 'skeleton',
        type: 'hostile',
        position: makeVec3(5.5, 64, 0.5),
        yaw: Math.PI / 2,
        health: 20,
      };
    }, 35);

    const engageRes = await rt.tacticRuntime.executeCombatEngage({ maxDistance: 24, collectDrops: false });
    assert.equal(engageRes.ok, true, `engageRes failed even at hp=3 (no nanny): ${JSON.stringify(engageRes)}`);
    assert.ok(engageRes.rerouteCount >= 1, `expected mid-fight reroute, got ${engageRes.rerouteCount}`);
    assert.equal(engageRes.expId, 'tactic_zombie_skel_pack');

    // 6c. Crashing tactic logs crashed trial, marks crashed, and immediately falls back to baseline_naive_charge
    const spiderBotEntities = {
      sp1: { id: 303, name: 'spider', type: 'hostile', position: makeVec3(2.2, 64, 0.5), health: 16 },
    };
    bot.entities = spiderBotEntities;
    const crashProp = await proposeTool.execute(
      {
        slot: 'combat_engage',
        expId: 'tactic_crash_spider',
        name: '故意崩掉的蜘蛛策略',
        matcher: { entityTypes: ['spider'], countTier: 'single' },
        rationale: '验证战中首轮崩溃立即标记 crashed 并退回基线保命',
        code: `
          export async function engage(api) {
            const snap = await api.sense.combatSnapshot({});
            if (!snap.terrain.isEnclosed && snap.enemies.some((e) => e.name === 'spider')) {
              // Simulated logic bug when facing real spider entity handle 303
              if (snap.enemies[0].handle === '303') throw new Error('spider_bug');
            }
            return { ok: true, outcome: 'success' };
          }
        `,
      },
      { entityId: 'ent-mc34' },
    );
    assert.equal(crashProp.ok, true, JSON.stringify(crashProp));
    await rt.handleTacticTool({
      op: 'set_route',
      slot: 'combat_engage',
      tacticId: 'tactic_crash_spider',
      matcher: { entityTypes: ['spider'], countTier: 'single' },
    });

    const crashEngageRes = await rt.tacticRuntime.executeCombatEngage({ maxDistance: 24, targetName: 'spider', collectDrops: false });
    assert.equal(crashEngageRes.fallbackUsed, true, 'must fall back to baseline_naive_charge on crash');
    assert.equal(crashEngageRes.expId, BASELINE_ENGAGE_CHARGE_ID);
    const crashedRec = await rt.inspectTactic('tactic_crash_spider');
    assert.equal(crashedRec?.status, 'crashed');
    assert.ok(
      reflectionSvc.trials.some((t) => t.expId === 'tactic_crash_spider' && t.outcome === 'crashed'),
      'crashed trial must be recorded in reflectionSvc',
    );

    // 6d. encounter_reaction evolved warm execution (<1500ms) vs baseline delegation & L0 lava protection
    const reactProp = await proposeTool.execute(
      {
        slot: 'encounter_reaction',
        expId: 'react_shield_skeleton',
        name: '骷髅遇敌秒举盾',
        matcher: { entityTypes: ['spider'], triggerKind: 'nearby' },
        rationale: '遇敌瞬时反应快速举盾',
        code: `
          export async function react(api, snap) {
            const foes = snap?.enemies ?? [];
            if (foes.length > 0 && snap?.self?.hasShield) {
              await api.actions.shieldControl({ active: true, aimHandle: foes[0].handle, holdMs: 160 });
            }
            return { ok: true };
          }
        `,
      },
      { entityId: 'ent-mc34' },
    );
    assert.equal(reactProp.ok, true, JSON.stringify(reactProp));
    await rt.handleTacticTool({
      op: 'set_route',
      slot: 'encounter_reaction',
      tacticId: 'react_shield_skeleton',
      matcher: { entityTypes: ['spider'], triggerKind: 'nearby' },
    });

    const reactRun = await rt.tacticRuntime.tryRunEncounterReaction({ triggerKind: 'nearby' });
    assert.equal(reactRun.handled, true);
    assert.equal(reactRun.expId, 'react_shield_skeleton');
    assert.ok(reactRun.durationMs < 1500, `warm encounter_reaction took ${reactRun.durationMs}ms`);

    // Baseline-only case -> delegates back to P1 reflex (handled: false)
    bot.entities = { cOnly: { id: 304, name: 'creeper', type: 'hostile', position: makeVec3(3.0, 64, 0.5), health: 20 } };
    const reactBase = await rt.tacticRuntime.tryRunEncounterReaction({ triggerKind: 'creeper_fuse' });
    assert.equal(reactBase.handled, false);
    assert.equal(reactBase.baselineExpId, BASELINE_ENCOUNTER_STEP_BACK_ID);

    // L0 environmental reflex (lava at feet) remains untouched
    blocks.set('0,64,0', makeBlock('lava', 0, 64, 0));
    await rt.pumpReflexNow();
    // Wait briefly for reflex completion/trigger verification without throwing
    const listOut = await listTool.execute({}, { entityId: 'ent-mc34' });
    assert.equal(listOut.ok, true);
    assert.ok(listOut.tactics.some((t) => t.expId === 'react_shield_skeleton'));
    const inspOut = await tacticVfsSpec.read(reflAccess, 'tactics/combat_engage/tactic_zombie_skel_pack.js');
    assert.notEqual(inspOut, null, '必须能经 VFS 读取战术源码');
    assert.equal(inspOut.readonly, false, 'reflection 循环下自定义战术可写');
    assert.ok(inspOut.content.includes('strafeAround') === false && inspOut.content.includes('meleeAttack'));

    // 6d. VFS 战术路径的三条硬门禁：main 禁改、baseline 只读、写回必须走冒烟登记
    const mainTacticEdit = await tacticVfsSpec.edit(mainAccess, 'tactics/combat_engage/tactic_zombie_skel_pack.js', {
      edits: [{ oldText: 'meleeAttack', newText: 'strafeAround' }],
      currentContent: inspOut.content,
      nextContent: inspOut.content,
    });
    assert.equal(mainTacticEdit.ok, false);
    assert.equal(mainTacticEdit.reason, 'forbidden-in-main-loop');

    const baselineEdit = await tacticVfsSpec.edit(
      reflAccess,
      `tactics/combat_engage/${BASELINE_ENGAGE_CHARGE_ID}.js`,
      { edits: [{ oldText: 'engage', newText: 'x' }], currentContent: 'a', nextContent: 'x' },
    );
    assert.equal(baselineEdit.ok, false);
    assert.equal(baselineEdit.reason, 'readonly-path');

    // 真实写回：必须在 reflection 循环内经 proposeEntityTactic（含 3 场景冒烟 + minTrials 登记）
    const patchedCode = inspOut.content.replace('meleeAttack', 'aimAt');
    assert.notEqual(patchedCode, inspOut.content, '补丁必须真实改写源码');
    const writeBack = await tacticVfsSpec.edit(reflAccess, 'tactics/combat_engage/tactic_zombie_skel_pack.js', {
      edits: [{ oldText: 'meleeAttack', newText: 'aimAt' }],
      currentContent: inspOut.content,
      nextContent: patchedCode,
      note: 'VFS 局部补丁验证',
    });
    assert.equal(writeBack.ok, true, JSON.stringify(writeBack));
    assert.equal(writeBack.result.smokeTestPassed, true, '写回必须真的跑过 3 场景冒烟测试');
    assert.equal(writeBack.result.minTrials >= MC_DEFAULT_MIN_TRIALS, true);
    const afterWrite = await tacticVfsSpec.read(reflAccess, 'tactics/combat_engage/tactic_zombie_skel_pack.js');
    assert.equal(afterWrite.content.includes('aimAt'), true);

    // 槽位不一致的路径必须拒绝读取（防止跨槽位串读）
    const mismatched = await tacticVfsSpec.read(reflAccess, 'tactics/encounter_reaction/tactic_zombie_skel_pack.js');
    assert.equal(mismatched, null);

    // expId 超过 64 字符且含首尾空白：写盘前须先归一截断到 64 字符，并正确命中共用缓存递增 version
    const rawLongExpId = `  ${'tactic_long_id_'.repeat(5)}end  `;
    const firstLong = await rt.proposeTactic({
      slot: 'combat_engage',
      expId: rawLongExpId,
      name: 'long-exp-1',
      matcher: { entityTypes: ['zombie'] },
      rationale: 'first proposal',
      code: 'export async function engage(api) { await api.sense.combatSnapshot({}); return { ok: true, v: 1 }; }',
    });
    assert.equal(firstLong.ok, true, JSON.stringify(firstLong));
    assert.equal(firstLong.record.expId.length, 64);
    assert.equal(firstLong.record.version, 1);

    const secondLong = await rt.proposeTactic({
      slot: 'combat_engage',
      expId: rawLongExpId,
      name: 'long-exp-2',
      matcher: { entityTypes: ['zombie'] },
      rationale: 'second proposal',
      code: 'export async function engage(api) { await api.sense.combatSnapshot({}); return { ok: true, v: 2 }; }',
    });
    assert.equal(secondLong.ok, true, JSON.stringify(secondLong));
    assert.equal(secondLong.record.expId, firstLong.record.expId);
    assert.equal(secondLong.record.version, 2, '重复提交同归一 expId 必须命中缓存递增 version=2');
    assert.equal(secondLong.record.createdAtMs, firstLong.record.createdAtMs);
  } finally {
    await rt.dispose();
    await conn.disconnect().catch(() => {});
    disposeSlots();
    await rootCtx.stop?.().catch?.(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// T7. Task B 回归：B2 崩溃无双记账 + B3 冒烟池隔离 / 切阵容指标重置 / VM 隔离
// =========================================================================
await test('T7. B2/B3 回归：基线崩溃单次记账、冒烟不堵遇敌反应、切阵容重置单段指标与 VM 隔离', async () => {
  // B3.3: 同一 codeHash 连续在 TacticSandboxPool 执行两次，模块顶层变量与 globalThis 不得跨次污染
  const isoPool = new TacticSandboxPool();
  await isoPool.warmup();
  try {
    const statefulCode = `
      let moduleCounter = 0;
      export async function react(api) {
        moduleCounter += 1;
        globalThis.__wispLeakCounter = (globalThis.__wispLeakCounter || 0) + 1;
        return { ok: true, moduleCounter, globalLeak: globalThis.__wispLeakCounter };
      }
    `;
    const noopBridge = {
      sense: { combatSnapshot: async () => ({ enemies: [] }) },
      actions: {},
    };
    const r1 = await isoPool.run(statefulCode, noopBridge, { entrypoint: 'react', arg: {}, timeoutMs: 1000 });
    const r2 = await isoPool.run(statefulCode, noopBridge, { entrypoint: 'react', arg: {}, timeoutMs: 1000 });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.deepEqual(r1.output, { ok: true, moduleCounter: 1, globalLeak: 1 });
    assert.deepEqual(r2.output, { ok: true, moduleCounter: 1, globalLeak: 1 }, '同一 codeHash 多次执行不得共享模块状态');
  } finally {
    await isoPool.dispose();
  }

  // B2 + B3.1 + B3.2
  const dir = await mkdtemp(join(tmpdir(), 'wisp-mc-b23-'));
  const reflectionSvc = makeFakeReflectionService();
  let curHp = 20;
  let hitsToEmit = 0;
  let enemies = [{ handle: '101', name: 'zombie', type: 'hostile', distance: 2.5, health: 20 }];
  let currentBridgeHooks = null;
  let onMeleeAttackHook = null;

  const runtime = new McTacticRuntime({
    entityId: 'ent-b23',
    dataDir: dir,
    getReflection: () => reflectionSvc,
    perception: new CombatPerceptionTracker(),
    getBotHealth: () => curHp,
    buildSnapshot: () =>
      enemies.length === 0
        ? {
            ts: Date.now(),
            self: { health: curHp, maxHealth: 20, food: 20, hasShield: true, weaponTier: 'iron' },
            enemies: [],
            composition: { foeKey: 'none', types: [], countTier: 'none', count: 0, hasRanged: false, hasExplosive: false },
            terrain: { isEnclosed: false, coverScore: 0, openEscapeBearings: [0] },
            projectiles: [],
          }
        : {
            ts: Date.now(),
            self: { health: curHp, maxHealth: 20, food: 20, hasShield: true, weaponTier: 'iron' },
            enemies: enemies.map((e) => ({
              handle: e.handle,
              name: e.name,
              type: e.type,
              distance: e.distance,
              health: e.health,
              closingSpeed: 0,
              facingSelfDot: 1,
              isDrawingBow: false,
              handActiveMs: 0,
              isIgnited: false,
              fuseRemainingEstMs: null,
            })),
            composition: {
              foeKey: enemies.map((e) => e.name).sort().join('+'),
              types: [...new Set(enemies.map((e) => e.name))],
              countTier: enemies.length === 1 ? 'single' : 'pair',
              count: enemies.length,
              hasRanged: enemies.some((e) => e.name === 'skeleton'),
              hasExplosive: false,
            },
            terrain: { isEnclosed: false, coverScore: 0, openEscapeBearings: [0] },
            projectiles: [],
          },
    buildBridge: (hooks) => {
      currentBridgeHooks = hooks ?? null;
      return {
        sense: {
          combatSnapshot: async () => {
            const snap = runtime && enemies.length > 0
              ? {
                  ts: Date.now(),
                  self: { health: curHp, maxHealth: 20, food: 20, hasShield: true, weaponTier: 'iron' },
                  enemies: enemies.map((e) => ({ ...e })),
                  composition: {
                    foeKey: enemies.map((e) => e.name).sort().join('+'),
                    types: [...new Set(enemies.map((e) => e.name))],
                    countTier: enemies.length === 1 ? 'single' : 'pair',
                    count: enemies.length,
                    hasRanged: enemies.some((e) => e.name === 'skeleton'),
                    hasExplosive: false,
                  },
                  terrain: { isEnclosed: false, coverScore: 0, openEscapeBearings: [0] },
                  projectiles: [],
                }
              : {
                  ts: Date.now(),
                  self: { health: curHp, maxHealth: 20, food: 20, hasShield: true, weaponTier: 'iron' },
                  enemies: [],
                  composition: { foeKey: 'none', types: [], countTier: 'none', count: 0, hasRanged: false, hasExplosive: false },
                  terrain: { isEnclosed: false, coverScore: 0, openEscapeBearings: [0] },
                  projectiles: [],
                };
            currentBridgeHooks?.onCombatSnapshot?.(snap);
            return snap;
          },
        },
        actions: {
          meleeAttack: async () => {
            hitsToEmit += 1;
            currentBridgeHooks?.onHitRecorded?.();
            onMeleeAttackHook?.();
            return { ok: true, outcome: 'success' };
          },
          shieldControl: async () => ({ ok: true, outcome: 'success' }),
        },
      };
    },
    now: () => Date.now(),
  });

  await runtime.init();
  try {
    // B3.1: 慢速离线 smoke test 运行期间，tryRunEncounterReaction 不得被 #pool 队列卡住
    const propReact = await runtime.proposeTactic({
      slot: 'encounter_reaction',
      expId: 'react_fast_b31',
      name: '快速遇敌测试',
      matcher: { entityTypes: ['zombie'], triggerKind: 'nearby' },
      rationale: '测试池隔离',
      code: `
        export async function react(api) {
          await api.actions.shieldControl({ active: true, holdMs: 50 });
          return { ok: true };
        }
      `,
    });
    assert.equal(propReact.ok, true);
    await runtime.setPartnerRoute({
      slot: 'encounter_reaction',
      tacticId: 'react_fast_b31',
      matcher: { entityTypes: ['zombie'], triggerKind: 'nearby' },
    });

    const slowSmokePromise = runtime.testTacticCandidate({
      slot: 'combat_engage',
      matcher: {},
      code: `
        export async function engage(api) {
          await api.sense.combatSnapshot({});
          await api.sleep(850);
          return { ok: true };
        }
      `,
    });
    await new Promise((r) => setTimeout(r, 40));
    const reactT0 = Date.now();
    const fastReact = await runtime.tryRunEncounterReaction({ triggerKind: 'nearby' });
    const reactWallMs = Date.now() - reactT0;
    assert.equal(fastReact.handled, true);
    assert.ok(
      reactWallMs < 650,
      `tryRunEncounterReaction 被 smoke test 阻塞: wallMs=${reactWallMs}ms`,
    );
    await slowSmokePromise;

    // B3.2: composition-changed 切换新战术后，新战术的 trial 指标必须重置，不得背负上一战术的伤害和命中
    await runtime.proposeTactic({
      slot: 'combat_engage',
      expId: 't1_single_z',
      name: '单僵尸',
      matcher: { entityTypes: ['zombie'], countTier: 'single' },
      rationale: 'phase 1',
      code: `
        export async function engage(api) {
          await api.actions.meleeAttack({ handle: '101' });
          await api.sense.combatSnapshot({});
          await api.sleep(150);
          return { ok: true, outcome: 'success' };
        }
      `,
    });
    await runtime.proposeTactic({
      slot: 'combat_engage',
      expId: 't2_pair_zs',
      name: '混合双怪',
      matcher: { entityTypes: ['zombie', 'skeleton'], countTier: 'pair' },
      rationale: 'phase 2',
      code: `
        export async function engage(api) {
          await api.actions.meleeAttack({ handle: '101' });
          return { ok: true, outcome: 'success' };
        }
      `,
    });
    await runtime.setPartnerRoute({
      slot: 'combat_engage',
      tacticId: 't1_single_z',
      matcher: { entityTypes: ['zombie'], countTier: 'single' },
    });
    await runtime.setPartnerRoute({
      slot: 'combat_engage',
      tacticId: 't2_pair_zs',
      matcher: { entityTypes: ['zombie', 'skeleton'], countTier: 'pair' },
    });

    // 在 T1 首次 meleeAttack 落地瞬间确定性注入 6 点伤害并刷出骷髅，完全消除 wall-clock 竞态
    let rerouteInjected = false;
    onMeleeAttackHook = () => {
      if (rerouteInjected) return;
      rerouteInjected = true;
      curHp = 14;
      enemies = [
        { handle: '101', name: 'zombie', type: 'hostile', distance: 2.5, health: 20 },
        { handle: '102', name: 'skeleton', type: 'hostile', distance: 5.0, health: 20 },
      ];
    };

    const trialsBeforeReroute = reflectionSvc.trials.length;
    const rerouteRes = await runtime.executeCombatEngage({ collectDrops: false });
    onMeleeAttackHook = null;
    assert.equal(rerouteRes.expId, 't2_pair_zs');
    assert.equal(rerouteRes.damageTaken, 6, '整场 engage 结果仍应汇总全过程受伤 6');
    assert.equal(rerouteRes.hpDelta, -6);

    const newTrials = reflectionSvc.trials.slice(trialsBeforeReroute);
    const t2Trial = newTrials.find((t) => t.expId === 't2_pair_zs');
    assert.ok(t2Trial, '必须记录切换后的 t2_pair_zs 战绩');
    assert.equal(t2Trial.metrics.damageTaken, 0, '切路由后新战术不得背负切换前的 6 点伤害');
    assert.equal(t2Trial.metrics.hpDelta, 0, '切路由后新战术 hpDelta 应以切换时 HP 为基线');
    assert.equal(t2Trial.metrics.hitsLanded, 1, '切路由后新战术 hitsLanded 应从 0 重新累计');

    // B2-ripple: tryRunEncounterReaction 在 aborted 时不得误记 failure 且必须返回 handled: false
    await runtime.proposeTactic({
      slot: 'encounter_reaction',
      expId: 'react_abort_spider',
      name: '蜘蛛慢速遇敌',
      matcher: { entityTypes: ['spider'], triggerKind: 'nearby' },
      rationale: '测试遇敌中止回退',
      code: `
        export async function react(api) {
          await api.sleep(800);
          return { ok: true };
        }
      `,
    });
    await runtime.setPartnerRoute({
      slot: 'encounter_reaction',
      tacticId: 'react_abort_spider',
      matcher: { entityTypes: ['spider'], triggerKind: 'nearby' },
    });
    enemies = [{ handle: '201', name: 'spider', type: 'hostile', distance: 2.0, health: 16 }];
    const acAbort = new AbortController();
    const trialsBeforeAbortReact = reflectionSvc.trials.length;
    const abortReactPromise = runtime.tryRunEncounterReaction({
      triggerKind: 'nearby',
      signal: acAbort.signal,
    });
    setTimeout(() => acAbort.abort('test-cancel'), 25);
    const abortReactRes = await abortReactPromise;
    assert.equal(abortReactRes.handled, false, '遇怪反应被中止时必须交回默认反射 (handled: false)');
    assert.equal(
      reflectionSvc.trials.length,
      trialsBeforeAbortReact,
      '遇怪反应被外部 signal 中止时不得向策略记入 failure trial',
    );

    // B2: baseline 本身崩溃时，只记 1 条 crashed trial，不得顺流再记一条 failure trial
    const baselineRec = await runtime.inspectTactic(BASELINE_ENGAGE_CHARGE_ID);
    assert.ok(baselineRec);
    await runtime.store.save('ent-b23', {
      ...baselineRec,
      code: `export async function engage() { throw new Error('boom_baseline'); }`,
    });
    const trialsBeforeCrash = reflectionSvc.trials.length;
    const crashRes = await runtime.executeCombatEngage({ collectDrops: false });
    assert.equal(crashRes.ok, false);
    const crashTrials = reflectionSvc.trials
      .slice(trialsBeforeCrash)
      .filter((t) => t.expId === BASELINE_ENGAGE_CHARGE_ID);
    assert.equal(
      crashTrials.length,
      1,
      `baseline 崩溃只允许记 1 条 trial，实际 ${crashTrials.length}: ${JSON.stringify(crashTrials)}`,
    );
    assert.equal(crashTrials[0].outcome, 'crashed');
  } finally {
    await runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// T8. Task C 全链路闭环：三槽位伙伴路由、combat_assist 接入、mode:'flee'、完整 timelineText 与双层隔离
// =========================================================================
await test('T8. Task C 完整闭环：mc_tactic 主脑路由(零代码/零门槛)、combat_assist 反击+护栏、flee与tacticId、无截断轨迹与双层隔离', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-mc-taskc-'));
  const reflectionSvc = makeFakeReflectionService({ maxLiveTrials: 5 });
  const entities = {
    '401': {
      id: 401,
      name: 'zombie',
      type: 'hostile',
      position: makeVec3(2.2, 64, 0.5),
      yaw: Math.PI / 2,
      health: 20,
    },
  };
  const blocks = makeFlatFloorBlocks(12, 63);
  const bot = makeFakeBot({
    entities,
    blocks,
    items: [{ name: 'iron_sword', count: 1 }, { name: 'shield', count: 1 }],
    offhand: { name: 'shield', count: 1 },
    health: 20,
  });
  bot._state.held = { name: 'iron_sword', count: 1 };

  const conn = new McConnection(
    { host: '127.0.0.1', port: 25565, username: 'miao34', offlineMode: true, viewDistance: 16 },
    async () => bot,
  );
  await conn.connect();
  const runner = new WorkerScriptRunner();
  const scriptStore = new BehaviorScriptStore({ dataDir: dir, validator: runner });
  let nowMs = 1_700_500_000_000;
  const rt = new CharacterRuntime({
    entityId: 'ent-taskc',
    username: 'miao34',
    connection: conn,
    haltBarrier: new PerEntityHaltBarrier('ent-taskc'),
    reflexChannels: new McReflexChannels(),
    narrative: new McNarrativeTracker(),
    scriptRunner: runner,
    scriptStore,
    getReflection: () => reflectionSvc,
    defaultViewDistance: 16,
    speechMinIntervalMs: 0,
    behaviorTimeoutMs: 10_000,
    perceptionIntervalMs: 0,
    reflexIntervalMs: 0,
    damageCoalesceMs: 10,
    now: () => nowMs,
  });
  await rt.tacticRuntime.init();

  try {
    // 8a. 工具清单与 schema：mc_tactic 存在、只有 4 种 op（无 'request'）
    assert.equal(MC_TOOL_NAMES.includes('mc_tactic'), true);
    const mainTools = createMcTools(rt);
    const mcTacticTool = mainTools.find((t) => t.name === 'mc_tactic');
    assert.ok(mcTacticTool);
    assert.equal(compileSchema(mcTacticTool.parameters).ok, true);
    assert.deepEqual(mcTacticTool.parameters.properties.op.enum, ['list', 'set_route', 'remove_route', 'reset']);
    const reqReject = await mcTacticTool.execute({ op: 'request' });
    assert.equal(reqReject.ok, false);

    // 8b. 后台提议三个槽位新脚本（绝不写 router，也不向 list 返回 code）
    const pEng = await rt.proposeTactic({
      slot: 'combat_engage',
      expId: 'engage_zombie_smart',
      name: '僵尸卡距斩',
      summary: '打僵尸时先瞄准再贴身挥砍。',
      matcher: { entityTypes: ['zombie'], countTier: 'single' },
      rationale: '优化单僵尸出刀节奏',
      code: `export async function engage(api) {
        const snap = await api.sense.combatSnapshot({});
        if (snap.enemies[0]) await api.actions.meleeAttack({ handle: snap.enemies[0].handle });
        return { ok: true, outcome: 'success' };
      }`,
    });
    const pAssist = await rt.proposeTactic({
      slot: 'combat_assist',
      expId: 'assist_lowfreq_guard',
      name: '举盾贴身反击',
      summary: '遭偷袭时先举盾格挡一下再反手劈砍。',
      matcher: {},
      rationale: '日常被偷袭先保血线再还击',
      code: `export async function assist(api, params) {
        const foes = params?.snapshot?.enemies ?? [];
        if (foes[0]) {
          await api.actions.shieldControl({ active: true, aimHandle: foes[0].handle, holdMs: 120 });
          await api.actions.meleeAttack({ handle: foes[0].handle });
        }
        return { ok: true, outcome: 'engaged' };
      }`,
    });
    const pReact = await rt.proposeTactic({
      slot: 'encounter_reaction',
      expId: 'react_step_quick',
      name: '遇怪退步举盾',
      summary: '突发近敌瞬间后撤半步稳住身位。',
      matcher: { triggerKind: 'nearby' },
      rationale: '第一拍先拉距离',
      code: `export async function react(api) {
        await api.actions.sprintJumpBack({ durationMs: 120 });
        return { ok: true };
      }`,
    });
    assert.equal(pEng.ok && pAssist.ok && pReact.ok, true);

    const listInit = await mcTacticTool.execute({ op: 'list' });
    assert.equal(listInit.ok, true);
    assert.equal(listInit.library.length, 3);
    assert.equal(listInit.library.every((item) => item.code === undefined && typeof item.summary === 'string'), true, 'mc_tactic list 严禁暴露 JS code');
    assert.equal(listInit.routesBySlot.combat_engage.length, 1);
    assert.equal(listInit.routesBySlot.combat_engage[0]?.source, 'auto_trial');
    assert.equal(listInit.routesBySlot.combat_assist.length, 1);
    assert.equal(listInit.routesBySlot.combat_assist[0]?.source, 'auto_trial');
    assert.equal(listInit.routesBySlot.encounter_reaction.length, 1);
    assert.equal(listInit.routesBySlot.encounter_reaction[0]?.source, 'auto_trial');

    // 8c. fight_hostile({ mode: 'flee' }) 即使手持铁剑也要走 baseline_flee
    const fleeRes = await rt.tacticRuntime.executeCombatEngage({ mode: 'flee', maxDistance: 24, collectDrops: false });
    assert.equal(fleeRes.expId, BASELINE_ENGAGE_FLEE_ID, '持武器传 mode=flee 必须走 baseline_flee 而非 baseline_naive_charge');

    // 手动传 tacticId 可单次试跑指定战术
    const forcedRes = await rt.tacticRuntime.executeCombatEngage({ tacticId: 'engage_zombie_smart', maxDistance: 24, collectDrops: false });
    assert.equal(forcedRes.expId, 'engage_zombie_smart');

    // 伙伴显式 reset combat_assist 停用自动试跑后，reloadCache 不得复活它，且默认反击记入 baseline_assist_default
    const resetAssistForBase = await mcTacticTool.execute({ op: 'reset', slot: 'combat_assist' });
    assert.equal(resetAssistForBase.ok, true);
    await rt.tacticRuntime.reloadCache();
    const afterAssistResetList = await mcTacticTool.execute({ op: 'list', slot: 'combat_assist' });
    assert.equal(afterAssistResetList.routesBySlot.combat_assist.length, 0, 'reset combat_assist 后重载也不得复活已停用的试跑规则');

    // 未挂载时：CombatCoordinator 自卫反击走默认环并向 baseline_assist_default 写入完整 trial
    const makeBotGetter = () => bot;
    rt.combatCoordinator.recordBotHostileHit('401', 'zombie', nowMs);
    rt.combatCoordinator.cancelRuntimeCombatAssist('test-manual');
    await rt.combatCoordinator.awaitRuntimeCombatAssist();
    const baseAssistLoopRes = await rt.combatCoordinator.runCombatAssistLoop({
      getBot: makeBotGetter,
      checkAllowed: () => ({ ok: true }),
      makePrimCtx: (budgetMs, signal) => ({
        entityId: 'ent-taskc',
        remainingMs: budgetMs,
        now: nowMs,
        resolveEntityPosition: () => makeVec3(2.2, 64, 0.5),
        checkAlive: () => (signal?.aborted ? { ok: false, reason: 'interrupted' } : { ok: true }),
      }),
      maxDurationMs: 2_500,
    });
    assert.ok(baseAssistLoopRes.outcome === 'engaged' || baseAssistLoopRes.outcome === 'noop');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      reflectionSvc.trials.some((t) => t.expId === BASELINE_ASSIST_DEFAULT_ID && t.slot === 'combat_assist'),
      true,
      '未设自卫脚本时，默认反击必须写入 baseline_assist_default 实战记录',
    );

    // 8d. 伙伴主动 set_route 挂载 combat_assist（0 场门槛限制，立即上场）-> 再拔除/reset -> 立即回退默认
    const setAssist = await mcTacticTool.execute({
      op: 'set_route',
      slot: 'combat_assist',
      tacticId: 'assist_lowfreq_guard',
      matcher: {},
    });
    assert.equal(setAssist.ok, true);
    nowMs += 10_000;
    rt.combatCoordinator.recordBotHostileHit('401', 'zombie', nowMs);
    rt.combatCoordinator.cancelRuntimeCombatAssist('test-manual');
    await rt.combatCoordinator.awaitRuntimeCombatAssist();
    const customAssistRes = await rt.combatCoordinator.runCombatAssistLoop({
      getBot: makeBotGetter,
      checkAllowed: () => ({ ok: true }),
      makePrimCtx: (budgetMs, signal) => ({
        entityId: 'ent-taskc',
        remainingMs: budgetMs,
        now: nowMs,
        resolveEntityPosition: () => makeVec3(2.2, 64, 0.5),
        checkAlive: () => (signal?.aborted ? { ok: false, reason: 'interrupted' } : { ok: true }),
      }),
      maxDurationMs: 2_500,
    });
    assert.equal(customAssistRes.outcome, 'engaged');
    assert.equal(customAssistRes.shieldBlocks >= 1, true, 'mounted combat_assist 战术举盾计数必须生效');
    assert.equal(customAssistRes.attacksIssued >= 1, true, 'mounted combat_assist 战术攻击计数必须生效');
    assert.equal(
      reflectionSvc.trials.some((t) => t.expId === 'assist_lowfreq_guard' && t.slot === 'combat_assist'),
      true,
    );

    // 玩家喊停护栏对 mounted combat_assist 同样有效
    rt.combatCoordinator.suppressByPlayer(nowMs);
    const stoppedRes = await rt.combatCoordinator.runCombatAssistLoop({
      getBot: makeBotGetter,
      checkAllowed: () => ({ ok: true }),
      makePrimCtx: () => ({ entityId: 'ent-taskc', remainingMs: 1000, now: nowMs, checkAlive: () => ({ ok: true }) }),
      maxDurationMs: 2_500,
    });
    assert.equal(stoppedRes.outcome, 'interrupted');
    assert.equal(stoppedRes.reason, 'player_stop_combat');
    rt.combatCoordinator.resumeByPlayer();

    // 挂载一个必定崩溃的 combat_assist 脚本：崩溃后必须单次记账并无缝回退默认自卫闭环
    await rt.proposeTactic({
      slot: 'combat_assist',
      expId: 'assist_crash_once',
      name: '会崩的护主脚本',
      matcher: { entityTypes: ['zombie'] },
      rationale: '验证 combat_assist 崩溃自动回退默认循环',
      code: `export async function assist(api, params) {
        if ((params?.snapshot?.enemies ?? []).some((e) => e.handle === '401')) throw new Error('assist_boom');
        return { ok: true };
      }`,
    });
    await mcTacticTool.execute({
      op: 'set_route',
      slot: 'combat_assist',
      tacticId: 'assist_crash_once',
      matcher: { entityTypes: ['zombie'] },
    });
    nowMs += 10_000;
    rt.combatCoordinator.recordBotHostileHit('401', 'zombie', nowMs);
    rt.combatCoordinator.cancelRuntimeCombatAssist('test-manual');
    await rt.combatCoordinator.awaitRuntimeCombatAssist();
    const crashAssistRes = await rt.combatCoordinator.runCombatAssistLoop({
      getBot: makeBotGetter,
      checkAllowed: () => ({ ok: true }),
      makePrimCtx: (budgetMs, signal) => ({
        entityId: 'ent-taskc',
        remainingMs: budgetMs,
        now: nowMs,
        resolveEntityPosition: () => makeVec3(2.2, 64, 0.5),
        checkAlive: () => (signal?.aborted ? { ok: false, reason: 'interrupted' } : { ok: true }),
      }),
      maxDurationMs: 2_500,
    });
    assert.equal(crashAssistRes.outcome, 'engaged', 'combat_assist 崩溃后必须立即回退默认自卫闭环继续保命反击');
    assert.equal(
      reflectionSvc.trials.some((t) => t.expId === 'assist_crash_once' && t.outcome === 'crashed'),
      true,
    );

    // 禁止把内置基线挂载进 router.json（baseline_* 仅作未设路由的默认兜底）
    const rejBaseline = await mcTacticTool.execute({
      op: 'set_route',
      slot: 'combat_assist',
      tacticId: BASELINE_ASSIST_DEFAULT_ID,
      matcher: {},
    });
    assert.equal(rejBaseline.ok, false);
    assert.equal(rejBaseline.reason, 'baseline_is_default_fallback');

    // 验证 combat_engage 挂载后：正常打僵尸走挂载脚本，但传 mode: 'flee' 依然走 baseline_flee
    const setEng = await mcTacticTool.execute({
      op: 'set_route',
      slot: 'combat_engage',
      tacticId: 'engage_zombie_smart',
      matcher: { entityTypes: ['zombie'], countTier: 'single' },
    });
    assert.equal(setEng.ok, true);
    const mountedFleeRes = await rt.tacticRuntime.executeCombatEngage({ mode: 'flee', maxDistance: 24, collectDrops: false });
    assert.equal(mountedFleeRes.expId, BASELINE_ENGAGE_FLEE_ID, '即使挂载了 zombie 迎敌路由，mode=flee 仍必须走 baseline_flee');

    // remove_route + reset 立即生效并切回默认，且被 remove_route 卸载的 ID 在 reloadCache 后保持抑制不复活
    const rmRes = await mcTacticTool.execute({
      op: 'remove_route',
      slot: 'combat_assist',
      ruleId: setAssist.rule.ruleId,
    });
    assert.equal(rmRes.ok, true);
    assert.equal(rmRes.removedCount, 1);
    await rt.tacticRuntime.reloadCache();
    const afterRemoveList = await mcTacticTool.execute({ op: 'list', slot: 'combat_assist' });
    assert.equal(
      afterRemoveList.routesBySlot.combat_assist.some((r) => r.tacticId === 'assist_lowfreq_guard'),
      false,
      'remove_route 卸载的战术在 reloadCache 后不得重新挂载',
    );

    // 验证 set_route 省略 matcher 时默认沿用战术自身的 suggestedMatcher
    const setEngDefaultMatcher = await mcTacticTool.execute({
      op: 'set_route',
      slot: 'combat_engage',
      tacticId: 'engage_zombie_smart',
    });
    assert.equal(setEngDefaultMatcher.ok, true);
    assert.deepEqual(setEngDefaultMatcher.rule.matcher, { entityTypes: ['zombie'], countTier: 'single' });

    // 验证自定义 combat_assist 超时不向 baseline_assist_default 双记账，且返回 timeout
    await rt.proposeTactic({
      slot: 'combat_assist',
      expId: 'assist_timeout_loop',
      name: '慢超时护主',
      matcher: { entityTypes: ['zombie'] },
      rationale: '验证超时不双记账与正确退出态',
      code: `export async function assist(api) {
        await api.sleep(1500);
        return { ok: true };
      }`,
    });
    await mcTacticTool.execute({
      op: 'set_route',
      slot: 'combat_assist',
      tacticId: 'assist_timeout_loop',
      matcher: { entityTypes: ['zombie'] },
    });
    const baseTotalBeforeTimeout = reflectionSvc.references.get(`ent-taskc:${BASELINE_ASSIST_DEFAULT_ID}`)?.totalTrials ?? 0;
    nowMs += 10_000;
    rt.combatCoordinator.recordBotHostileHit('401', 'zombie', nowMs);
    rt.combatCoordinator.cancelRuntimeCombatAssist('test-manual');
    await rt.combatCoordinator.awaitRuntimeCombatAssist();
    const timeoutAssistRes = await rt.combatCoordinator.runCombatAssistLoop({
      getBot: makeBotGetter,
      checkAllowed: () => ({ ok: true }),
      makePrimCtx: (budgetMs, signal) => ({
        entityId: 'ent-taskc',
        remainingMs: budgetMs,
        now: nowMs,
        resolveEntityPosition: () => makeVec3(2.2, 64, 0.5),
        checkAlive: () => (signal?.aborted ? { ok: false, reason: 'interrupted' } : { ok: true }),
      }),
      maxDurationMs: 500,
    });
    assert.equal(timeoutAssistRes.outcome, 'timeout');
    assert.equal(timeoutAssistRes.ok, false);
    assert.equal(
      reflectionSvc.trials.some((t) => t.expId === 'assist_timeout_loop' && t.outcome === 'timeout'),
      true,
    );
    assert.equal(
      reflectionSvc.references.get(`ent-taskc:${BASELINE_ASSIST_DEFAULT_ID}`)?.totalTrials ?? 0,
      baseTotalBeforeTimeout,
      '自定义 combat_assist 超时不得给 baseline_assist_default 双记账',
    );

    const rstRes = await mcTacticTool.execute({ op: 'reset' });
    assert.equal(rstRes.ok, true);
    assert.deepEqual([...rstRes.clearedSlots], [...COMBAT_TACTIC_SLOTS]);
    const afterResetEngage = await rt.tacticRuntime.executeCombatEngage({ maxDistance: 24, collectDrops: false });
    assert.equal(afterResetEngage.expId, 'baseline_naive_charge', 'reset 后必须立即回退默认 baseline_naive_charge');

    // 8e. 零截断 timelineText (>1000 字符) 与层 1 FIFO 淘汰 vs 层 2 隔离保护 + mc_tactic list 读出统计
    const verboseTimeline = `完整实战过程轨迹:${'S'.repeat(1100)}:战局结算`;
    nowMs += 10_000;
    await rt.tacticRuntime.recordTrial({
      expId: 'react_step_quick',
      slot: 'encounter_reaction',
      context: { foeKey: 'zombie', triggerKind: 'nearby' },
      outcome: 'success',
      damageTaken: 1.5,
      hpDelta: -1.5,
      durationMs: 420,
      timelineText: verboseTimeline,
    });
    const beforePushLive = await reflectionSvc.queryTrials('ent-taskc', { domain: MC_REFLECTION_DOMAIN, limit: 20 });
    assert.equal(beforePushLive[0].timelineText, verboseTimeline, '禁止 480 字符截断：>1000 字符完整轨迹必须原文保留');

    // 再写 6 条其他槽位战报将 layer 1 (maxLiveTrials=5) 滚动刷掉 react_step_quick 与 assist_lowfreq_guard
    for (let i = 0; i < 6; i += 1) {
      nowMs += 1_000;
      await rt.tacticRuntime.recordTrial({
        expId: 'engage_zombie_smart',
        slot: 'combat_engage',
        context: { foeKey: 'zombie', countTier: 'single' },
        outcome: 'success',
        damageTaken: 2,
        hpDelta: -2,
        durationMs: 1100,
        timelineText: `spam-live-${i}`,
      });
    }
    const afterPushLive = await reflectionSvc.queryTrials('ent-taskc', { domain: MC_REFLECTION_DOMAIN, limit: 20 });
    assert.equal(afterPushLive.length, 5, '层 1 严格维持 maxLiveTrials=5 的 FIFO 上限');
    assert.equal(afterPushLive.some((t) => t.expId === 'react_step_quick'), false);

    // 验证层 2 对照参考与 mc_tactic({ op: 'list' }) 仍完整保留低频战术战绩与 >1000 字符对照轨迹
    const refsAfter = await reflectionSvc.listExperimentReferences('ent-taskc', {
      domain: MC_REFLECTION_DOMAIN,
      expId: 'react_step_quick',
    });
    assert.equal(refsAfter.length, 1);
    assert.equal(refsAfter[0].totalTrials, 1);
    assert.equal(refsAfter[0].referenceTrials[0].timelineText, verboseTimeline);

    const listFinal = await mcTacticTool.execute({ op: 'list' });
    const assistLib = listFinal.library.find((item) => item.tacticId === 'assist_lowfreq_guard');
    const reactLib = listFinal.library.find((item) => item.tacticId === 'react_step_quick');
    assert.equal(assistLib.stats.trials >= 1, true, '层 1 被挤出后 mc_tactic list 仍须展示层 2 保留战绩');
    assert.equal(reactLib.stats.trials, 1);
  } finally {
    await rt.dispose();
    await conn.disconnect().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

await test('T9 (批 3A): shootBow 支持普通弩 1250ms 蓄力+烟花火箭、击打末地水晶且仍拒绝玩家', async () => {
  const ctx = makePrimCtx();
  const invItems = [
    { name: 'crossbow', count: 1 },
    { name: 'firework_rocket', count: 4 },
  ];
  let held = { name: 'crossbow', count: 1 };
  let deacts = 0;
  const entities = {
    10: { id: 10, name: 'end_crystal', type: 'object', position: makeVec3(8, 68, 0.5) },
    20: { id: 20, name: 'player', username: 'Steve', type: 'player', position: makeVec3(4, 64, 0.5) },
  };
  const bot = {
    entity: { position: makeVec3(0.5, 64, 0.5), yaw: 0, pitch: 0 },
    get heldItem() { return held; },
    inventory: { items: () => invItems },
    itemByName: (n) => invItems.find((i) => i.name === n) ?? null,
    entities,
    entityById: (id) => entities[id] ?? null,
    equip: async (it) => { held = it; },
    lookAt: async () => {},
    activateItem: () => {},
    deactivateItem: () => { deacts += 1; },
    clearControlStates: () => {},
    setControlState: () => {},
  };
  const okCrossbow = await shootBow(bot)({ handle: '10', chargeMs: 1250 }, ctx);
  assert.equal(okCrossbow.outcome, 'success');
  assert.equal(okCrossbow.output.chargeMs, 1250);
  assert.equal(deacts, 1);

  const rejectPlayer = await shootBow(bot, { ignoreDanger: true })({ handle: '20' }, ctx);
  assert.equal(rejectPlayer.outcome, 'failure');
  assert.equal(rejectPlayer.reason, 'forbidden_target_category');
});

await test('T10. 自定义战斗战术支持 api.actions.eat（冒烟 3 场景 + combat_assist / encounter_reaction 实跑与恢复武器）', async () => {
  const eatTacticAssist = `
    export async function assist(api, params) {
      const snap = params?.snapshot ?? await api.sense.combatSnapshot({ maxDistance: 16 });
      if (snap?.self?.food <= 10) {
        if (snap?.terrain?.nearestCover?.standPos) {
          await api.actions.moveNear({ position: snap.terrain.nearestCover.standPos, distance: 1.5, timeoutMs: 800 });
        }
        const eatRes = await api.actions.eat({});
        return { ok: Boolean(eatRes?.ok), outcome: eatRes?.ok ? 'retreat' : 'failure', ate: eatRes?.itemName ?? null };
      }
      return { ok: true, outcome: 'noop' };
    }
  `;
  const eatTacticReact = `
    export async function react(api, snapshot) {
      if ((snapshot?.self?.food ?? 20) <= 8) {
        const res = await api.actions.eat({});
        return { ok: Boolean(res?.ok), ate: res?.itemName ?? null };
      }
      return { ok: true, outcome: 'success' };
    }
  `;

  const smokePool = new TacticSandboxPool();
  await smokePool.warmup();
  try {
    const assistSmoke = await runTacticSmokeTest({
      slot: 'combat_assist',
      code: eatTacticAssist,
      matcher: { entityTypes: ['skeleton'], hasRanged: true },
      pool: smokePool,
    });
    assert.equal(assistSmoke.ok, true, `combat_assist eat smoke failed: ${JSON.stringify(assistSmoke)}`);

    const reactSmoke = await runTacticSmokeTest({
      slot: 'encounter_reaction',
      code: eatTacticReact,
      matcher: { entityTypes: ['zombie'] },
      pool: smokePool,
    });
    assert.equal(reactSmoke.ok, true, `encounter_reaction eat smoke failed: ${JSON.stringify(reactSmoke)}`);
  } finally {
    await smokePool.dispose();
  }

  const dir = await mkdtemp(join(tmpdir(), 'wisp-mc34-eat-'));
  const reflectionSvc = makeFakeReflectionService();
  let nowMs = 80_000;
  let consumeCalls = 0;
  const bot = makeFakeBot({
    entities: {
      z1: { id: 601, name: 'zombie', type: 'hostile', position: makeVec3(3.5, 64, 0.5), yaw: Math.PI / 2, health: 20 },
    },
    blocks: makeFlatFloorBlocks(10, 63),
    items: [
      { name: 'iron_sword', count: 1 },
      { name: 'cooked_beef', count: 3 },
      { name: 'shield', count: 1 },
    ],
    offhand: { name: 'shield', count: 1 },
    health: 16,
    food: 6,
  });
  bot._state.held = { name: 'iron_sword', count: 1 };
  bot.consume = async () => {
    consumeCalls += 1;
    bot._state.food = Math.min(20, bot._state.food + 8);
  };

  const conn = new McConnection(
    { host: '127.0.0.1', port: 25565, username: 'miao34_eat', offlineMode: true, viewDistance: 16 },
    async () => bot,
  );
  await conn.connect();
  const runner = new WorkerScriptRunner();
  const scriptStore = new BehaviorScriptStore({ dataDir: dir, validator: runner });
  const rt = new CharacterRuntime({
    entityId: 'ent-t10-eat',
    username: 'miao34_eat',
    connection: conn,
    haltBarrier: new PerEntityHaltBarrier('ent-t10-eat'),
    reflexChannels: new McReflexChannels(),
    narrative: new McNarrativeTracker(),
    scriptRunner: runner,
    scriptStore,
    defaultViewDistance: 16,
    speechMinIntervalMs: 0,
    behaviorTimeoutMs: 6000,
    defaultMode: null,
    perceptionIntervalMs: 0,
    reflexIntervalMs: 0,
    damageCoalesceMs: 10,
    now: () => nowMs,
    getReflection: () => reflectionSvc,
  });

  try {
    const propAssist = await rt.proposeTactic({
      slot: 'combat_assist',
      expId: 'assist_eat_in_cover',
      name: '低饱食掩体进食',
      matcher: { entityTypes: ['zombie'] },
      rationale: '在自卫时检测到低饱食，主动调用 actions.eat 进食并恢复武器',
      code: eatTacticAssist,
    });
    assert.equal(propAssist.ok, true, JSON.stringify(propAssist));

    const routeAssist = await rt.tacticRuntime.setPartnerRoute({
      slot: 'combat_assist',
      matcher: { entityTypes: ['zombie'] },
      tacticId: 'assist_eat_in_cover',
    });
    assert.equal(routeAssist.ok, true, JSON.stringify(routeAssist));

    const assistOut = await rt.tacticRuntime.tryRunCombatAssist({
      maxDurationMs: 4000,
      triggeredByOwner: false,
      initialTargetHandle: '601',
    });
    assert.equal(assistOut.handled, true, JSON.stringify(assistOut));
    assert.equal(assistOut.result.ok, true, JSON.stringify(assistOut));
    assert.equal(consumeCalls, 1, 'combat_assist 战术调用 actions.eat 必须真实触发 consume');
    assert.equal(bot._state.food, 14);
    assert.equal(bot.heldItem?.name, 'iron_sword', 'actions.eat 结束后必须恢复原手持铁剑');

    // 再测 encounter_reaction 调用 actions.eat
    bot._state.food = 5;
    const propReact = await rt.proposeTactic({
      slot: 'encounter_reaction',
      expId: 'react_quick_bite',
      name: '遇怪低饱食快吃',
      matcher: { entityTypes: ['zombie'] },
      rationale: '遇怪第一拍饱食极低时尝试进食',
      code: eatTacticReact,
    });
    assert.equal(propReact.ok, true, JSON.stringify(propReact));
    await rt.tacticRuntime.setPartnerRoute({
      slot: 'encounter_reaction',
      matcher: { entityTypes: ['zombie'] },
      tacticId: 'react_quick_bite',
    });
    const reactOut = await rt.tacticRuntime.tryRunEncounterReaction({ triggerKind: 'nearby' });
    assert.equal(reactOut.handled, true, JSON.stringify(reactOut));
    assert.equal(reactOut.ok, true, JSON.stringify(reactOut));
    assert.equal(consumeCalls, 2);
    assert.equal(bot._state.food, 13);
    assert.equal(bot.heldItem?.name, 'iron_sword');

    // 再测经由 pumpReflexNow 真实触发 encounter_reaction 时：先补申 'hands' 租约并释放原右击态，且可被 overrideReflex 立即中止
    bot._state.food = 5;
    let deactivateCount = 0;
    bot.deactivateItem = () => { deactivateCount += 1; };
    let preemptedCount = 0;
    const existingHandsLeaseRes = await rt.cerebellum.arbiter.acquire({
      ownerId: 'overlay:test-hold',
      layer: 'overlay',
      priority: 10,
      resources: ['hands'],
      preemptive: false,
      reason: 'test-preempt-hands',
      onSuspend: () => { preemptedCount += 1; },
    });
    assert.equal(existingHandsLeaseRes.granted, true);
    try {
      await rt.pumpReflexNow();
      assert.equal(preemptedCount, 1, '命中 encounter_reaction 时必须通过 ResourceArbiter 补申 hands 并抢占已有 hands 租约');
      assert.ok(deactivateCount >= 1, '命中 encounter_reaction 时必须触发 safeDeactivateItem');
      assert.equal(consumeCalls, 3);
    } finally {
      await existingHandsLeaseRes.lease.release().catch(() => {});
    }

    // 再测在途 encounter_reaction 被 runBehavior({ overrideReflex: true }) 立即中止，且绝不回退写入 baseline_encounter_step_back 假失败
    const savedZ1 = bot.entities.z1;
    delete bot.entities.z1;
    nowMs += 3_000;
    await rt.pumpReflexNow();
    bot.entities.z1 = savedZ1;
    nowMs += 5_000;
    bot._state.food = 5;
    let releaseConsumeGate = () => {};
    let notifyConsumeEntered = () => {};
    const consumeEntered = new Promise((resolve) => {
      notifyConsumeEntered = resolve;
    });
    bot.consume = () =>
      new Promise((resolve) => {
        releaseConsumeGate = resolve;
        notifyConsumeEntered();
      });
    const baselineCountBefore = reflectionSvc.trials.filter(
      (t) => t.expId === 'baseline_encounter_step_back',
    ).length;
    const pumpPromise = rt.pumpReflexNow();
    await Promise.race([
      consumeEntered,
      new Promise((_, rej) => setTimeout(() => rej(new Error('encounter_reaction did not enter consume')), 3000)),
    ]);
    const overrideRes = await rt.runBehavior(
      'equip_item',
      { itemName: 'iron_sword' },
      { overrideReflex: true },
    );
    releaseConsumeGate();
    await pumpPromise;
    assert.equal(overrideRes.ok, true, `overrideReflex 必须立即中止在途 encounter_reaction: ${JSON.stringify(overrideRes)}`);
    const baselineTrialsAfter = reflectionSvc.trials.filter(
      (t) => t.expId === 'baseline_encounter_step_back',
    );
    assert.equal(
      baselineTrialsAfter.length,
      baselineCountBefore,
      `overrideReflex 中止 encounter_reaction 后绝不得回退写入基线假失败: ${JSON.stringify(baselineTrialsAfter.slice(baselineCountBefore))}`,
    );
  } finally {
    await rt.dispose();
    await conn.disconnect().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// T9. Scheme A 闭环增强：同族群 entityTypes 匹配、磁盘存量激活、伙伴主权与连败自动回滚
// =========================================================================
await test('T11. 同族群 entityTypes 匹配与特异度、存量未挂载战术激活、伙伴固定优先权及连败自动回滚', async () => {
  // 9a. 族群归并 matcher 语义与 specificity 排序
  const rangedFamilySnap = {
    observedAtMs: 1,
    self: {
      position: { x: 0, y: 64, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      health: 20,
      maxHealth: 20,
      food: 20,
      onGround: true,
      inWater: false,
      sprinting: false,
      sneaking: false,
      heldItem: 'iron_sword',
      offHandItem: 'shield',
      hasShield: true,
      shieldRaised: false,
      attackCooldownRemainingMs: 0,
      hasBow: false,
      arrowCount: 0,
      weaponTier: 'melee',
      armorScore: 0,
    },
    enemies: [
      { handle: 'p1', name: 'pillager', role: 'ranged', position: { x: 5, y: 64, z: 0 }, distance: 5, horizontalDistance: 5, dy: 0, velocity: { x: 0, y: 0, z: 0 }, speed: 0, closingSpeed: 0, bearingRad: 0, relativeAngleRad: 0, yaw: 0, pitch: 0, facingSelfDot: 1, facingSelf: true, hasLineOfSight: true, heldItem: 'crossbow', isDrawingBow: true, handActiveMs: 400, isIgnited: false, fuseElapsedMs: 0, fuseRemainingEstMs: null, lastSwingMsAgo: null, lastHurtMsAgo: null, onGround: true, inWater: false, health: 24 },
    ],
    composition: { foeKey: 'pillager', types: ['pillager'], count: 1, countTier: 'single', hasRanged: true, hasExplosive: false, hasMelee: false },
    projectiles: [],
    terrain: { isEnclosed: false, overheadClearance: 10, flankBearings: { leftClear: true, rightClear: true, leftPos: null, rightPos: null }, openEscapeBearings: [], nearestCover: null },
    recentEvents: [],
  };
  assert.equal(matchesTacticContext({ entityTypes: ['skeleton', 'stray', 'pillager'], hasRanged: true }, { snapshot: rangedFamilySnap }), true, '同远程人形变体应任一命中 pillager');
  assert.equal(matchesTacticContext({ entityTypes: ['skeleton'], hasRanged: true }, { snapshot: rangedFamilySnap }), false, '单写 skeleton 不应误匹配 pillager');

  const zombieSingleSnap = {
    ...rangedFamilySnap,
    enemies: [{ ...rangedFamilySnap.enemies[0], handle: 'z1', name: 'zombie', role: 'melee' }],
    composition: { foeKey: 'zombie', types: ['zombie'], count: 1, countTier: 'single', hasRanged: false, hasExplosive: false, hasMelee: true },
  };
  assert.equal(matchesTacticContext({ entityTypes: ['zombie', 'husk', 'drowned', 'zombie_villager'], countTier: 'single' }, { snapshot: zombieSingleSnap }), true, '僵尸四变体+single应命中单只zombie');

  const creeperHuskSnap = {
    ...rangedFamilySnap,
    composition: { foeKey: 'creeper+husk', types: ['creeper', 'husk'], count: 2, countTier: 'pair', hasRanged: false, hasExplosive: true, hasMelee: true },
  };
  const creeperOnlySnap = {
    ...rangedFamilySnap,
    composition: { foeKey: 'creeper', types: ['creeper'], count: 1, countTier: 'single', hasRanged: false, hasExplosive: true, hasMelee: false },
  };
  const zombiePairSnap = {
    ...rangedFamilySnap,
    composition: { foeKey: 'zombie', types: ['zombie'], count: 2, countTier: 'pair', hasRanged: false, hasExplosive: false, hasMelee: true },
  };
  assert.equal(matchesTacticContext({ entityTypes: ['creeper', 'zombie', 'husk'] }, { snapshot: creeperHuskSnap }), true, '跨族群组合应命中 creeper+husk');
  assert.equal(matchesTacticContext({ entityTypes: ['creeper', 'zombie', 'husk'] }, { snapshot: creeperOnlySnap }), false, '缺少僵尸族群时不应命中跨族群组合');
  assert.equal(matchesTacticContext({ entityTypes: ['zombie', 'skeleton'] }, { snapshot: zombiePairSnap }), false, '缺少 skeleton 时 zombie+skeleton 不应命中两只 zombie');

  const specSingleExact = computeMatcherSpecificity({ entityTypes: ['zombie'] });
  const specSingleFam = computeMatcherSpecificity({ entityTypes: ['zombie', 'husk', 'drowned', 'zombie_villager'] });
  const specCombo = computeMatcherSpecificity({ entityTypes: ['creeper', 'zombie', 'husk'] });
  assert.ok(specCombo > specSingleExact && specSingleExact > specSingleFam, `specificity order unexpected: combo=${specCombo}, exact=${specSingleExact}, fam=${specSingleFam}`);

  // 9b & 9c. 磁盘已有未挂载战术激活、省略 matcher 的 set_route、伙伴固定优先权、连败 4 场自动回滚
  const dir = await mkdtemp(join(tmpdir(), 'wisp-mc34-t9-'));
  let nowMs = 1_800_000_000_000;
  const reflectionSvc = makeFakeReflectionService();
  const signals = reflectionSvc.signals;
  let curHp = 20;
  let enemies = [{ id: 501, name: 'zombie', type: 'hostile', position: makeVec3(2.4, 64, 0.5), health: 20 }];
  const fakeBot = Object.assign(new EventEmitter(), {
    entity: { position: makeVec3(0.5, 64, 0.5), yaw: 0, pitch: 0, velocity: makeVec3(0, 0, 0), onGround: true },
    health: curHp,
    food: 20,
    heldItem: { name: 'iron_sword', count: 1 },
    inventory: {
      items: () => [{ name: 'iron_sword', count: 1 }],
      slots: Array.from({ length: 46 }, (_, i) => (i === 45 ? { name: 'shield', count: 1 } : null)),
    },
    entities: { z501: enemies[0] },
    blockAt: (p) => (p.y < 64 ? makeBlock('stone', p.x, p.y, p.z) : makeBlock('air', p.x, p.y, p.z)),
    attack: async () => {},
    lookAt: async () => {},
    look: async () => {},
    equip: async () => {},
    activateItem: () => {},
    deactivateItem: () => {},
    setControlState: () => {},
    clearControlStates: () => {},
  });
  const conn = new McConnection({ host: '127.0.0.1', port: 25565, username: 't9bot', offlineMode: true }, async () => fakeBot);
  await conn.connect();
  const rt = new McTacticRuntime({
    entityId: 'ent-t9',
    dataDir: dir,
    getReflection: () => reflectionSvc,
    perception: new CombatPerceptionTracker(),
    getBotHealth: () => curHp,
    buildSnapshot: (opts) =>
      rt.pool && fakeBot
        ? (() => {
            fakeBot.health = curHp;
            const list = enemies.map((e) => ({
              handle: String(e.id),
              name: e.name,
              role: 'melee',
              position: { ...e.position },
              distance: Math.hypot(e.position.x - 0.5, e.position.z - 0.5),
              horizontalDistance: Math.hypot(e.position.x - 0.5, e.position.z - 0.5),
              dy: 0,
              bearingRad: 0,
              relativeAngleRad: 0,
              velocity: { x: 0, y: 0, z: 0 },
              speed: 0,
              closingSpeed: 0,
              yaw: 0,
              pitch: 0,
              facingSelfDot: 1,
              facingSelf: true,
              hasLineOfSight: true,
              heldItem: null,
              isDrawingBow: false,
              handActiveMs: 0,
              isIgnited: false,
              fuseElapsedMs: 0,
              fuseRemainingEstMs: null,
              lastSwingMsAgo: null,
              lastHurtMsAgo: null,
              onGround: true,
              inWater: false,
              health: e.health,
            }));
            const types = [...new Set(list.map((x) => x.name))];
            return {
              observedAtMs: nowMs,
              self: {
                position: { x: 0.5, y: 64, z: 0.5 },
                velocity: { x: 0, y: 0, z: 0 },
                yaw: 0,
                pitch: 0,
                health: curHp,
                maxHealth: 20,
                food: 20,
                onGround: true,
                inWater: false,
                sprinting: false,
                sneaking: false,
                heldItem: 'iron_sword',
                offHandItem: 'shield',
                hasShield: true,
                shieldRaised: false,
                attackCooldownRemainingMs: 0,
                hasBow: false,
                arrowCount: 0,
                weaponTier: 'melee',
                armorScore: 0,
              },
              enemies: opts?.targetName ? list.filter((e) => e.name === opts.targetName) : list,
              composition: {
                foeKey: types.sort().join('+') || 'none',
                types,
                count: list.length,
                countTier: list.length <= 1 ? 'single' : list.length === 2 ? 'pair' : 'pack',
                hasRanged: false,
                hasExplosive: false,
                hasMelee: list.length > 0,
              },
              projectiles: [],
              terrain: {
                isEnclosed: false,
                overheadClearance: 10,
                flankBearings: { leftClear: true, rightClear: true, leftPos: null, rightPos: null },
                openEscapeBearings: [],
                nearestCover: null,
              },
              recentEvents: [],
            };
          })()
        : null,
    buildBridge: () => ({
      sense: { combatSnapshot: async () => rt.pool && fakeBot ? ({ enemies: [{ handle: '501', name: 'zombie', distance: 1.9 }] }) : null },
      actions: {
        meleeAttack: async () => ({ ok: true, outcome: 'success' }),
        equip: async () => ({ ok: true, outcome: 'success' }),
        follow: async () => ({ ok: true, outcome: 'success' }),
      },
      log: () => {},
    }),
    now: () => (nowMs += 10),
  });

  // 预先把未挂载但已落盘的旧版战术写进 Store（模拟现网 16 条存量战术无 router.json 的场景）
  await rt.store.save('ent-t9', {
    expId: 'legacy_disk_zombie',
    domain: MC_REFLECTION_DOMAIN,
    slot: 'combat_engage',
    name: '存量僵尸战术',
    summary: '历史落盘的打僵尸策略。',
    version: 1,
    matcher: { entityTypes: ['zombie'], countTier: 'single' },
    specificity: computeMatcherSpecificity({ entityTypes: ['zombie'], countTier: 'single' }),
    status: 'testing',
    rationale: '验证存量自动激活',
    code: `export async function engage() { return { ok: false, outcome: 'failure' }; }`,
    minTrials: MC_DEFAULT_MIN_TRIALS,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  });
  await rt.store.save('ent-t9', {
    expId: 'legacy_retired_skip',
    domain: MC_REFLECTION_DOMAIN,
    slot: 'combat_engage',
    name: '已退役战术',
    summary: '不应激活。',
    version: 1,
    matcher: { entityTypes: ['skeleton'] },
    specificity: computeMatcherSpecificity({ entityTypes: ['skeleton'] }),
    status: 'retired',
    rationale: 'retired skip',
    code: `export async function engage() { return { ok: true, outcome: 'success' }; }`,
    minTrials: MC_DEFAULT_MIN_TRIALS,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  });

  await rt.init();
  try {
    const routerOnInit = await rt.reloadRouter();
    assert.equal(
      routerOnInit.routes.combat_engage.some((r) => r.tacticId === 'legacy_disk_zombie' && r.source === 'auto_trial'),
      true,
      'init() 必须自动激活存量未挂载的 testing 战术为 auto_trial',
    );
    assert.equal(
      routerOnInit.routes.combat_engage.some((r) => r.tacticId === 'legacy_retired_skip'),
      false,
      'retired 存量战术不得被自动挂载',
    );

    // 连续 4 场 failure -> 第 4 场后自动卸载回退默认基线并发出 setback 信号
    for (let i = 1; i <= 4; i += 1) {
      const r = await rt.executeCombatEngage({ maxDistance: 24, collectDrops: false });
      assert.equal(r.expId, 'legacy_disk_zombie', `第 ${i} 场试跑应命中 auto_trial 战术`);
    }
    const routerAfterRollback = await rt.reloadRouter();
    assert.equal(
      routerAfterRollback.routes.combat_engage.some((r) => r.tacticId === 'legacy_disk_zombie'),
      false,
      '连续 4 场失利后必须自动从路由卸载',
    );
    assert.equal(
      signals.some((s) => s.kind === 'setback' && s.summary.includes('legacy_disk_zombie')),
      true,
      '连败自动回滚后应发出 setback 反思信号',
    );
    const afterRollbackEngage = await rt.executeCombatEngage({ maxDistance: 24, collectDrops: false });
    assert.equal(afterRollbackEngage.expId, BASELINE_ENGAGE_CHARGE_ID, '自动回滚后第 5 场应退回默认基线');

    // 提交同一 expId 的 v2：应解除抑制并重新自动试跑挂载
    const propV2 = await rt.proposeTactic({
      slot: 'combat_engage',
      expId: 'legacy_disk_zombie',
      name: '存量僵尸战术 v2',
      matcher: { entityTypes: ['zombie'], countTier: 'single' },
      rationale: '修复后重新试跑',
      code: `export async function engage(api) { await api.sense.combatSnapshot({}); return { ok: true, outcome: 'success' }; }`,
    });
    assert.equal(propV2.ok, true);
    assert.equal(propV2.autoMounted, true);

    // 伙伴用 setPartnerRoute 固定后，新 propose 同 matcher 规则应保留伙伴固定（autoMounted === false）
    const pinRes = await rt.setPartnerRoute({
      slot: 'combat_engage',
      matcher: { entityTypes: ['zombie'], countTier: 'single' },
      tacticId: 'legacy_disk_zombie',
    });
    assert.equal(pinRes.ok, true);
    assert.equal(pinRes.rule.source, 'partner');

    const competingProp = await rt.proposeTactic({
      slot: 'combat_engage',
      expId: 'competing_zombie_tactic',
      name: '竞争方案',
      matcher: { entityTypes: ['zombie'], countTier: 'single' },
      rationale: '不覆盖伙伴手动固定的规则',
      code: `export async function engage(api) { await api.sense.combatSnapshot({}); return { ok: true, outcome: 'success' }; }`,
    });
    assert.equal(competingProp.ok, true);
    assert.equal(competingProp.autoMounted, false, '伙伴手动固定同条件规则时，新提案不得强行覆盖');
    const finalEngage = await rt.executeCombatEngage({ maxDistance: 24, collectDrops: false });
    assert.equal(finalEngage.expId, 'legacy_disk_zombie', '仍应优先跑伙伴固定的规则');
  } finally {
    await rt.dispose();
    await conn.disconnect().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

let failed = 0;
for (const r of results) {
  if (!r.ok) failed += 1;
}
console.log(`\nMC34 总结: ${results.length - failed}/${results.length} 通过`);
if (failed > 0) process.exitCode = 1;
