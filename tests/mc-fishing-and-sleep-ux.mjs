/**
 * 钓鱼与睡眠体验回归测试：
 *   1. 站桩钓鱼进度保活：castFishing 在 success 与 fishing_bite_timeout 时调用 handle.touchProgress()，
 *      同时 noteProgress 站桩仍拒绝 no_meaningful_progress，且 fish.js 单竿等待上限为 45_000ms；
 *   2. 高岸/钓亭抛竿瞄准与选水：过抛（overshoot）压低仰角且不向外延伸；视线被护栏遮挡时避开东侧选南侧开阔水面；
 *      fish.js 高岸排序优先理想水平距离 (5,62,0) 而非脚下太近的 (2,62,0)；
 *   3. 睡觉诊断与黄昏可入睡提示：地下僵尸（dy = -4）上报威胁/方位/洞穴提示并透传至 sleep_in_bed.js 与 McNarrativeTracker；
 *      服务端拒睡但仅见骷髅马时说明屋下洞穴与被动生物不会拦睡；生存态势评估与早退 detail 给出入睡时段提示。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { compileSchema } from '@wisp/plugin-api';
import { Vec3 } from 'vec3';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const distDir = join(rootDir, 'dist');
const importDist = (rel) => import(pathToFileURL(join(distDir, rel)).href);

const { WorkerScriptRunner, loadBuiltinBehaviors, default: mcPlugin } = await importDist('index.js');
const { castFishing, sleepInBed } = await importDist('primitives/interaction.js');
const { formatMcSurvivalReadinessSummary, McNarrativeTracker } = await importDist('perception/narrative.js');

let checks = 0;
let failures = 0;

async function test(name, fn) {
  checks += 1;
  const t0 = Date.now();
  try {
    await fn();
    console.log(`  PASS ${name}  (${Date.now() - t0}ms)`);
  } catch (err) {
    failures += 1;
    console.error(`  FAIL ${name}  (${Date.now() - t0}ms):`, err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

function makeBlock(name, x, y, z, extra = {}) {
  return {
    name,
    type: name === 'air' || name === 'cave_air' ? 0 : 1,
    boundingBox: name === 'air' || name === 'cave_air' || name === 'water' || name === 'flowing_water' ? 'empty' : 'block',
    metadata: 0,
    position: new Vec3(x, y, z),
    ...extra,
  };
}

function makeWorldBot({ position, blocks, items = [], entities = {}, timeOfDay = 6000, isRaining = false, thunderState = 0 }) {
  const emitter = new EventEmitter();
  const bag = [...items];
  const bot = Object.assign(emitter, {
    username: 'fisher',
    health: 20,
    food: 20,
    physics: { gravity: true },
    game: { dimension: 'overworld' },
    time: { timeOfDay, day: 1 },
    isRaining,
    thunderState,
    isSleeping: false,
    entity: {
      id: 1,
      position: new Vec3(position.x, position.y, position.z),
      yaw: 0,
      pitch: 0,
    },
    entities,
    heldItem: bag[0] ?? null,
    inventory: {
      items: () => bag,
    },
    itemByName: (name) => bag.find((it) => it.name === name) ?? null,
    blockAt: (v) => {
      const x = Math.floor(v.x);
      const y = Math.floor(v.y);
      const z = Math.floor(v.z);
      return blocks.get(`${x},${y},${z}`) ?? makeBlock('air', x, y, z);
    },
    isABed: (blk) => Boolean(blk && typeof blk.name === 'string' && blk.name.endsWith('_bed')),
    equip: async (item, dest) => {
      if (dest === 'hand') bot.heldItem = item;
    },
    lookAt: async () => {},
    activateItem: () => {},
    sleep: async () => {},
    quit: () => {},
    end: () => {},
    _bag: bag,
  });
  return bot;
}

function createMinimalHost(dataDir) {
  const rootCtx = new Context();
  const registeredAdapters = new Map();
  const scopeTools = () => {
    const map = new Map();
    return {
      register(tool) {
        const compiled = compileSchema(tool.parameters);
        if (!compiled.ok) throw new Error(`Tool ${tool.name} failed schema: ${compiled.message}`);
        map.set(tool.name, { tool });
        return () => map.delete(tool.name);
      },
      restrict() { return () => {}; },
      guard() { return () => {}; },
      async listVisible() { return [...map.values()].map((x) => x.tool); },
      get(name) { return map.get(name)?.tool; },
      async executeBatch() { return []; },
    };
  };
  const scopePrompts = () => ({
    context() { return () => {}; },
    listContextProviders() { return []; },
  });

  const kernel = {
    get dataDir() { return dataDir; },
    gate: {
      phase: 'running',
      running: true,
      faultReason: null,
      onPhaseChange() { return () => {}; },
    },
  };
  const play = {
    registerGame(adapter) {
      registeredAdapters.set(adapter.gameId, adapter);
      return () => registeredAdapters.delete(adapter.gameId);
    },
    isUserAccount() { return false; },
    async recordSighting() {},
    reportState() {},
    clearState() {},
    recordAction() {},
  };

  const entityScopes = new Map();
  const entitiesService = {
    list() { return [...entityScopes.values()]; },
    get(entityId) { return entityScopes.get(entityId); },
    onAttach() { return () => {}; },
    async enqueueTrigger(entityId, input) {
      const s = entityScopes.get(entityId);
      if (!s) throw new Error(`Unknown entity: ${entityId}`);
      return await s.enqueueTrigger(input);
    },
  };

  rootCtx.provide('kernel', kernel);
  rootCtx.provide('entities', entitiesService);
  rootCtx.provide('play', play);
  rootCtx.provide('tools', scopeTools());
  rootCtx.provide('prompts', scopePrompts());

  return {
    rootCtx,
    registeredAdapters,
    createEntityScope(entityId) {
      const tools = scopeTools();
      const prompts = scopePrompts();
      const childCtx = rootCtx.isolate('tools').isolate('prompts');
      const entityFiber = childCtx.plugin((scopedCtx) => {
        scopedCtx.provide('tools', tools);
        scopedCtx.provide('prompts', prompts);
      });
      const scope = {
        entityId,
        ctx: entityFiber.ctx,
        loops: {
          main: {
            loopId: `${entityId}:main`,
            loopKind: 'main',
            ctx: entityFiber.ctx,
            async enqueueTrigger(input) { return await scope.enqueueTrigger(input); },
          },
          list() { return [this.main]; },
          get() { return this.main; },
        },
        async enqueueTrigger() {
          return { turnId: 't1', eventId: 'e1', loopId: `${entityId}:main`, loopKind: 'main', status: 'silent', text: null, externalSpeeches: [], stepsUsed: 0 };
        },
        async dispose() {
          await entityFiber.dispose();
          entityScopes.delete(entityId);
        },
        _fiber: entityFiber,
        _tools: tools,
      };
      entityScopes.set(entityId, scope);
      return scope;
    },
  };
}

async function waitFor(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

console.log('Running mc-fishing-and-sleep-ux tests...');

await test('1. 站桩钓鱼进度保活：castFishing 在 success 与 fishing_bite_timeout 时触发 touchProgress()，noteProgress 仍拒绝站桩，fish.js 单竿上限 45s', async () => {
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));

  // 1a. 验证 fish.js 单竿 timeoutMs 上限 <= 45_000
  const castTimeouts = [];
  const runner = new WorkerScriptRunner();
  const fishBehaviorRes = await runner.start(
    builtins.get('fish').code,
    { count: 1, maxDurationSec: 180, stayInPlace: true },
    {
      sense: {
        vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 }, inWater: false }),
        inventory: async () => ({ readable: true, emptySlots: 10, items: [{ name: 'fishing_rod', count: 1 }] }),
        findBlock: async () => ({ found: true, name: 'water', position: { x: 3, y: 63, z: 0 }, distance: 3 }),
      },
      actions: {
        castFishing: async (args) => {
          castTimeouts.push(args.timeoutMs);
          return { ok: true, outcome: 'success', caught: [{ itemName: 'cod', count: 1 }], totalCaughtCount: 1 };
        },
        noteProgress: async () => ({ ok: true }),
      },
    },
    { timeoutMs: 4000 },
  ).done;
  assert.equal(fishBehaviorRes.output?.ok, true);
  assert.equal(castTimeouts.length, 1);
  assert.equal(castTimeouts[0], 45_000, `单竿 timeoutMs 应封顶为 45000，实际=${castTimeouts[0]}`);

  // 1b. 通过真实 mcPlugin + spy WorkerScriptRunner.prototype.start 验证 touchProgress() 调用与 noteProgress 仍拒绝站桩
  const tempDir = await mkdtemp(join(tmpdir(), 'wisp-mc-fish-ux-'));
  const origStart = WorkerScriptRunner.prototype.start;
  let touchProgressCalls = 0;
  WorkerScriptRunner.prototype.start = function patchedStart(...args) {
    const handle = origStart.apply(this, args);
    const origTouch = handle.touchProgress?.bind(handle);
    handle.touchProgress = () => {
      touchProgressCalls += 1;
      return origTouch?.();
    };
    return handle;
  };

  try {
    const host = createMinimalHost(tempDir);
    const waterMap = new Map();
    for (let x = 2; x <= 5; x += 1) {
      for (let z = -2; z <= 2; z += 1) {
        waterMap.set(`${x},63,${z}`, makeBlock('water', x, 63, z));
      }
    }
    let botRef = null;
    const fiber = host.rootCtx.plugin(mcPlugin, {
      dataDir: tempDir,
      defaultMode: null,
      autonomyRadiusBlocks: 20,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      botFactory: async () => {
        const rod = { name: 'fishing_rod', count: 1, slot: 36, type: 346 };
        const b = makeWorldBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: waterMap, items: [rod] });
        let castSeq = 0;
        b.fish = async () => {
          castSeq += 1;
          if (castSeq === 1) {
            // 模拟成功上鱼
            b._bag.push({ name: 'cod', count: 1, slot: 37, type: 349 });
            return;
          }
          // 模拟等待超时（超过 timeoutMs）
          await new Promise((r) => setTimeout(r, 4000));
        };
        botRef = b;
        return b;
      },
    });
    await fiber;
    const adapter = host.registeredAdapters.get('minecraft');
    const scope = host.createEntityScope('ent_fish');
    await scope._fiber;
    const tools = scope._tools;
    const exec = {
      entityId: 'ent_fish',
      loopId: 'ent_fish:main',
      loopKind: 'main',
      toolCallId: 'tc_fish',
      concludeTurn() {},
      recordExternalSpeech() {},
    };

    await adapter.join(scope, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'fisher_bot' },
    });
    assert.ok(botRef !== null);

    const probeCode = `
      export const meta = { name: 'fish_progress_probe', description: 'probe fish progress', params: {} };
      export async function run(api) {
        const firstNote = await api.actions.noteProgress({ label: 'init' });
        const secondNote = await api.actions.noteProgress({ label: 'same-spot' });
        const castOk = await api.actions.castFishing({ position: { x: 3, y: 63, z: 0 }, timeoutMs: 2500 });
        const castTimeout = await api.actions.castFishing({ position: { x: 3, y: 63, z: 0 }, timeoutMs: 2000 });
        return { firstNote, secondNote, castOk, castTimeout };
      }
    `;
    const rep = await tools.get('mc_replace_behavior').execute(
      { name: 'fish_progress_probe', code: probeCode, note: 'verify touchProgress' },
      exec,
    );
    assert.equal(rep.ok, true);
    const runRes = await tools.get('mc_run_behavior').execute({ name: 'fish_progress_probe' }, exec);
    assert.equal(runRes.ok, true);

    let outcome = null;
    const done = await waitFor(async () => {
      const st = await tools.get('mc_status').execute({}, exec);
      outcome = st.recentOutcomes.find((o) => o.runId === runRes.runId);
      return Boolean(outcome);
    }, 6000);
    assert.equal(done, true, 'probe behavior should finish');
    assert.equal(outcome.output.firstNote.ok, false);
    assert.equal(outcome.output.firstNote.reason, 'no_meaningful_progress');
    assert.equal(outcome.output.secondNote.ok, false);
    assert.equal(outcome.output.secondNote.reason, 'no_meaningful_progress');
    assert.equal(outcome.output.castOk.ok, true);
    assert.equal(outcome.output.castTimeout.ok, false);
    assert.equal(outcome.output.castTimeout.reason, 'fishing_bite_timeout');
    assert.equal(
      touchProgressCalls,
      2,
      `touchProgress 应仅被 castOk(1) + castTimeout(1) 恰好调用 2 次，实际=${touchProgressCalls}`,
    );

    await scope.dispose();
    await fiber.dispose();
  } finally {
    WorkerScriptRunner.prototype.start = origStart;
    await rm(tempDir, { recursive: true, force: true });
  }
});

await test('2. 高岸/钓亭抛竿瞄准与选水：过抛压低仰角不外延、护栏视线遮挡避开东侧选南侧、fish.js 高岸优选理想距离', async () => {
  const okCtx = { checkAlive: () => ({ ok: true }), remainingMs: 12_000, now: 1000 };

  // 2a. 过抛（overshoot）重抛应压低仰角且不继续向外延伸
  {
    const blocks = new Map();
    for (let x = 2; x <= 5; x += 1) {
      for (let z = -2; z <= 2; z += 1) {
        blocks.set(`${x},63,${z}`, makeBlock('water', x, 63, z));
      }
    }
    const rod = { name: 'fishing_rod', count: 1, slot: 36, type: 346 };
    const bot = makeWorldBot({ position: { x: 0.5, y: 65, z: 0.5 }, blocks, items: [rod] });
    const lookTargets = [];
    bot.lookAt = async (pt) => {
      lookTargets.push({ x: pt.x, y: pt.y, z: pt.z });
    };
    let seq = 0;
    bot.fish = async () => {
      seq += 1;
      if (seq === 1) {
        // 浮漂飞过水面落到远岸 (8.2, 64, 0.5)
        bot.entities[501] = {
          id: 501,
          name: 'fishing_bobber',
          type: 'projectile',
          position: { x: 8.2, y: 64.0, z: 0.5 },
          velocity: { x: 0, y: 0, z: 0 },
        };
        await new Promise((r) => setTimeout(r, 8000));
        return;
      }
      bot.entities[502] = {
        id: 502,
        name: 'fishing_bobber',
        type: 'projectile',
        position: { x: 3.5, y: 63.1, z: 0.5 },
        velocity: { x: 0, y: 0, z: 0 },
      };
      await new Promise((r) => setTimeout(r, 80));
      bot._bag.push({ name: 'cod', count: 1, slot: 37, type: 349 });
    };
    const res = await castFishing(bot)({ position: { x: 3, y: 63, z: 0 }, radius: 6, timeoutMs: 8000 }, okCtx);
    assert.equal(res.outcome, 'success', `过抛重抛后应成功上鱼: ${JSON.stringify(res)}`);
    assert.ok(lookTargets.length >= 2);
    assert.ok(
      lookTargets[1].y < lookTargets[0].y,
      `过抛重抛应压低仰角: ${JSON.stringify(lookTargets)}`,
    );
    assert.ok(
      lookTargets[1].x <= 3.6,
      `过抛重抛不应继续向外延伸至深水远端: ${JSON.stringify(lookTargets)}`,
    );
  }

  // 2b. 钓亭视线遮挡惩罚：东侧 1 格视线高度有栅栏遮挡，应改选南侧无遮挡开阔水面
  {
    const blocks = new Map();
    blocks.set('1,68,0', makeBlock('oak_fence', 1, 68, 0));
    // 东侧水面 (3..6, 62, -1..1)
    for (let x = 3; x <= 6; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        blocks.set(`${x},62,${z}`, makeBlock('water', x, 62, z));
      }
    }
    // 南侧水面 (-1..1, 62, 3..6)
    for (let x = -1; x <= 1; x += 1) {
      for (let z = 3; z <= 6; z += 1) {
        blocks.set(`${x},62,${z}`, makeBlock('water', x, 62, z));
      }
    }
    const rod = { name: 'fishing_rod', count: 1, slot: 36, type: 346 };
    const bot = makeWorldBot({ position: { x: 0.5, y: 67, z: 0.5 }, blocks, items: [rod] });
    bot.fish = async () => {
      bot._bag.push({ name: 'salmon', count: 1, slot: 37, type: 349 });
    };
    const res = await castFishing(bot)({ radius: 7, timeoutMs: 3000 }, okCtx);
    assert.equal(res.outcome, 'success');
    assert.ok(
      res.output.position.z >= 3,
      `东侧有栅栏遮挡时应改选南侧开阔水面，实际选中=${JSON.stringify(res.output.position)}`,
    );
  }

  // 2c. fish.js 高岸选水排序优先 (5, 62, 0) 而非脚下太近的 (2, 62, 0)
  {
    const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
    const runner = new WorkerScriptRunner();
    let chosenPos = null;
    let probeIdx = 0;
    const pool = [
      { x: 2, y: 62, z: 0 },
      { x: 5, y: 62, z: 0 },
    ];
    const res = await runner.start(
      builtins.get('fish').code,
      { count: 1, stayInPlace: true },
      {
        sense: {
          vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 67, z: 0.5 }, inWater: false }),
          inventory: async () => ({ readable: true, emptySlots: 10, items: [{ name: 'fishing_rod', count: 1 }] }),
          findBlock: async (args) => {
            if ((args?.minWaterNeighbors ?? 0) > 0 && probeIdx === 0) {
              // 模拟两格候选依次被 findBlock 返回
              probeIdx += 1;
              return { found: true, name: 'water', position: pool[0], distance: 5.2 };
            }
            if ((args?.minWaterNeighbors ?? 0) > 0 && probeIdx === 1) {
              probeIdx += 1;
              return { found: true, name: 'water', position: pool[1], distance: 6.7 };
            }
            return { found: false };
          },
        },
        actions: {
          castFishing: async (args) => {
            chosenPos = args.position;
            return { ok: true, outcome: 'success', caught: [{ itemName: 'cod', count: 1 }], totalCaughtCount: 1 };
          },
          noteProgress: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 4000 },
    ).done;
    assert.equal(res.output?.ok, true);
    assert.deepEqual(chosenPos, { x: 5, y: 62, z: 0 }, `高岸排序应选理想距离 (5,62,0)，实际=${JSON.stringify(chosenPos)}`);
  }
});

await test('3. 睡觉 monsters_nearby 地下洞穴诊断、骷髅马提示透传与黄昏/雷暴可入睡提示', async () => {
  const okCtx = { checkAlive: () => ({ ok: true }), remainingMs: 5000, now: 1000 };
  const bedBlocks = new Map([['1,64,0', makeBlock('red_bed', 1, 64, 0)]]);

  // 3a. 地下 zombies (dy = -4) -> detail 含僵尸/下方/洞穴，并透传至 sleep_in_bed.js 与 McNarrativeTracker
  {
    const bot = makeWorldBot({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: bedBlocks,
      timeOfDay: 15000,
      entities: {
        10: { id: 10, name: 'zombie', type: 'hostile', position: { x: 2.5, y: 60, z: 0.5 } },
      },
    });
    const res = await sleepInBed(bot)({ position: { x: 1, y: 64, z: 0 } }, okCtx);
    assert.equal(res.outcome, 'failure');
    assert.equal(res.reason, 'monsters_nearby');
    assert.equal(res.output?.threat, 'zombie');
    assert.ok(Array.isArray(res.output?.blockers) && res.output.blockers.length === 1);
    const detail = String(res.output?.detail ?? '');
    assert.ok(detail.includes('僵尸') && detail.includes('下方') && detail.includes('洞穴'), `unexpected detail: ${detail}`);

    const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
    const runner = new WorkerScriptRunner();
    const behRes = await runner.start(
      builtins.get('sleep_in_bed').code,
      { position: { x: 1, y: 64, z: 0 } },
      {
        sense: {
          vitals: async () => ({ health: 20, food: 20, dimension: 'overworld', timeOfDay: 15000, isSleeping: false, position: { x: 0.5, y: 64, z: 0.5 } }),
        },
        actions: {
          stopMove: async () => ({ ok: true }),
          sleep: async () => ({ ok: false, outcome: 'failure', ...res.output, reason: 'monsters_nearby' }),
        },
      },
      { timeoutMs: 4000 },
    ).done;
    assert.equal(behRes.output?.ok, false);
    assert.equal(behRes.output?.reason, 'monsters_nearby');
    assert.equal(behRes.output?.threat, 'zombie');
    assert.equal(behRes.output?.detail, detail);

    const tracker = new McNarrativeTracker();
    const ev = tracker.recordActivityOutcome({
      entityId: 'ent_sleep',
      behaviorName: 'sleep-in-bed',
      state: 'failed',
      output: behRes.output,
      nowMs: 1000,
      occurredAt: new Date(1000).toISOString(),
    });
    assert.ok(ev !== null);
    assert.ok(ev.text.includes('僵尸') && ev.text.includes('下方') && ev.text.includes('洞穴'), `narrative text: ${ev.text}`);
  }

  // 3b. 服务端拒睡 monsters_nearby，客户端仅见骷髅马 -> 提示屋下洞穴与骷髅马等被动生物不会拦睡
  {
    const bot = makeWorldBot({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks: bedBlocks,
      timeOfDay: 15000,
      entities: {
        20: { id: 20, name: 'skeleton_horse', type: 'passive', position: { x: 3, y: 64, z: 0 } },
      },
    });
    bot.sleep = async () => {
      throw new Error('there are monsters nearby');
    };
    const res = await sleepInBed(bot)({ position: { x: 1, y: 64, z: 0 } }, okCtx);
    assert.equal(res.outcome, 'failure');
    assert.equal(res.reason, 'monsters_nearby');
    const detail = String(res.output?.detail ?? '');
    assert.ok(
      detail.includes('屋下洞穴') && detail.includes('骷髅马等被动生物不会拦睡'),
      `unexpected server-reject detail: ${detail}`,
    );
  }

  // 3c. 黄昏/可入睡/雷暴提示 + sleep_in_bed.js 早退 detail
  {
    const readiness = {
      ready: true,
      bestWeapon: 'iron_sword',
      weaponTier: 2,
      hasShield: true,
      shieldEquipped: true,
      hostilesWithin12: 0,
      hasRangedWithin12: false,
      blockReason: null,
    };
    const base = {
      inventory: null,
      readiness,
      sheltered: false,
      enclosedSheltered: false,
      indoorStatus: { status: 'outdoors', inEnclosedRoom: false, summaryCn: '在屋外' },
      dimension: 'overworld',
    };
    const preDusk = formatMcSurvivalReadinessSummary({ ...base, timeOfDay: 12200 });
    const duskSleepable = formatMcSurvivalReadinessSummary({ ...base, timeOfDay: 12700 });
    const thunderDay = formatMcSurvivalReadinessSummary({ ...base, timeOfDay: 6000, isRaining: true, thunderState: 1 });
    assert.ok(preDusk.includes('暂未到入睡时段'), preDusk);
    assert.ok(duskSleepable.includes('现可入睡'), duskSleepable);
    assert.ok(thunderDay.includes('雷暴天，现可入睡'), thunderDay);

    const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
    const runner = new WorkerScriptRunner();
    const earlyPreDusk = await runner.start(
      builtins.get('sleep_in_bed').code,
      {},
      {
        sense: {
          vitals: async () => ({ health: 20, food: 20, dimension: 'overworld', timeOfDay: 12200, isSleeping: false, isRaining: false }),
        },
        actions: { sleep: async () => ({ ok: true }) },
      },
      { timeoutMs: 4000 },
    ).done;
    assert.equal(earlyPreDusk.output?.reason, 'not_night_or_thunderstorm');
    assert.ok(String(earlyPreDusk.output?.detail ?? '').includes('暂未到入睡时段'), JSON.stringify(earlyPreDusk.output));

    const earlyDay = await runner.start(
      builtins.get('sleep_in_bed').code,
      {},
      {
        sense: {
          vitals: async () => ({ health: 20, food: 20, dimension: 'overworld', timeOfDay: 6000, isSleeping: false, isRaining: false }),
        },
        actions: { sleep: async () => ({ ok: true }) },
      },
      { timeoutMs: 4000 },
    ).done;
    assert.equal(earlyDay.output?.reason, 'not_night_or_thunderstorm');
    assert.ok(String(earlyDay.output?.detail ?? '').includes('白天'), JSON.stringify(earlyDay.output));
  }
});

console.log(`mc-fishing-and-sleep-ux: ${checks - failures}/${checks} passed`);
if (failures > 0) {
  process.exit(1);
}
