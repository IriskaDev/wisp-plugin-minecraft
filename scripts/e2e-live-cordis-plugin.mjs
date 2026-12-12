#!/usr/bin/env node
/**
 * L3 实服联调（同进程 Cordis `@wisp/plugin-minecraft` + `CharacterRuntime` + Worker JS 沙箱）。
 *
 * 在真实 127.0.0.1:25565 MC 服务器上验证端到端闭环：
 *   1. 将 `@wisp/plugin-minecraft` 挂载到真实 `@deepseek-ai/cordis` `Context`（无假 bot，使用真实 mineflayer）；
 *   2. 实体 A 通过 `McGameAdapter.join()` 连入实服，验证 12 个 `mc_*` 工具与 `mc-world-view` 动态视野渲染实时坐标/体征/环境；
 *   3. 实服双向聊天：`mc_say` 真实送达第二个观察者 bot + 记录 `recordExternalSpeech` + 过滤自身回声；
 *      观察者 bot 发言被实体 A 作为 `observation`（`isUser: true`）接收；
 *   4. 真实 Worker JS 沙箱执行内置行为 `look_around` 与 `follow_player`；
 *   5. LLM 行为自改进与多实体隔离：经 `ctx.vfs` 的 `/minecraft` 挂载读源码 -> `mc_replace_behavior`（实体 A 自定义脚本实服运行）
 *      -> 实体 B 保持未修改内置版 -> `mc_reset_behavior` 回滚内置版；
 *   6. 实服急停时延（`< 20ms` Worker 硬终止 + 真实 bot 立即停步 + 急停拦截 + `kernel/resume` 恢复）；
 *   7. 全部 bot 与 Cordis Context 彻底清理，零幽灵玩家与残留句柄。
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { compileSchema, validateValue } from '@wisp/plugin-api';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const mineflayer = require('mineflayer');

const mcMod = await import(pathToFileURL(join(REPO_ROOT, 'dist', 'index.js')).href);
const mcPlugin = mcMod.default;
const {
  MC_TOOL_NAMES,
  MC_WORLD_VIEW_CONTEXT_NAME,
  McConnection,
  makeMineflayerFactory,
} = mcMod;

const HOST = process.env['WISP_MC_HOST'] ?? '127.0.0.1';
const PORT = Number(process.env['WISP_MC_PORT'] ?? '25565');

let checks = 0;
let failures = 0;

async function test(title, fn) {
  checks += 1;
  try {
    await fn();
    console.log(`  PASS ${title}`);
  } catch (err) {
    failures += 1;
    process.exitCode = 1;
    console.error(`  FAIL ${title}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate, timeoutMs = 15_000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function waitForChunk(bot, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pos = bot?.entity?.position;
    if (pos !== undefined && pos !== null) {
      const below = bot.blockAt(pos.floored().offset(0, -1, 0));
      if (below !== null && below !== undefined) return true;
    }
    await sleep(200);
  }
  return false;
}

/** 构造真实 Cordis Context + 实体隔离的 tools / prompts / play / kernel / entities 测试宿主。 */
function createCordisLiveHost(dataDir, userAccountsSet) {
  const rootCtx = new Context();
  const registeredAdapters = new Map();
  const sightings = [];
  const entityScopes = new Map();
  let gatePhase = 'running';

  function createScopedToolsService() {
    const map = new Map();
    return {
      _map: map,
      register(tool) {
        const compiled = compileSchema(tool.parameters);
        if (!compiled.ok) {
          throw new Error(`Tool ${tool.name} schema failed compileSchema: ${compiled.message}`);
        }
        map.set(tool.name, { tool, compiled: compiled.compiled });
        return () => {
          map.delete(tool.name);
        };
      },
      restrict() { return () => {}; },
      guard() { return () => {}; },
      async listVisible() {
        return [...map.values()].map((x) => x.tool);
      },
      get(toolName) {
        return map.get(toolName)?.tool;
      },
      async executeBatch() { return []; },
      async invoke(toolName, args, exec) {
        const entry = map.get(toolName);
        if (!entry) throw new Error(`Tool not registered: ${toolName}`);
        const diags = validateValue(entry.compiled, args);
        assert.deepEqual(diags, [], `Tool ${toolName} args invalid: ${JSON.stringify(diags)}`);
        return await entry.tool.execute(args, exec);
      },
    };
  }

  function createScopedPromptsService() {
    const sections = new Map();
    const contexts = new Map();
    return {
      _contexts: contexts,
      section(spec) {
        sections.set(spec.name, spec);
        return () => { sections.delete(spec.name); };
      },
      context(provider) {
        contexts.set(provider.name, provider);
        return () => { contexts.delete(provider.name); };
      },
      listSections() { return [...sections.values()]; },
      listContextProviders() { return [...contexts.values()]; },
    };
  }

  const rootTools = createScopedToolsService();
  const rootPrompts = createScopedPromptsService();

  rootCtx.provide('kernel', {
    bootId: 'boot-live-l3',
    dataDir,
    version: '0.2.0',
    clock: {
      wallNow: () => Date.now(),
      monotonicNow: () => performance.now(),
    },
    gate: {
      get phase() { return gatePhase; },
      get running() { return gatePhase === 'running'; },
      faultReason: null,
      onPhaseChange() { return () => {}; },
      assertAdmitting() {
        if (gatePhase !== 'running') throw new Error(`Gate not admitting: ${gatePhase}`);
      },
    },
  });

  rootCtx.provide('entities', {
    list() { return [...entityScopes.values()]; },
    get(entityId) { return entityScopes.get(entityId); },
    onAttach() { return () => {}; },
    async enqueueTrigger(entityId, input) {
      const s = entityScopes.get(entityId);
      if (!s) throw new Error(`Unknown entity: ${entityId}`);
      return await s.enqueueTrigger(input);
    },
  });

  rootCtx.provide('tools', rootTools);
  rootCtx.provide('prompts', rootPrompts);

  // 轻量 `vfs` stub：捕获插件注册的 `/minecraft` 挂载，供本脚本经挂载读源码
  const mountedSpecs = [];
  rootCtx.provide('vfs', {
    mount(spec) {
      mountedSpecs.push(spec);
      return () => {
        const idx = mountedSpecs.indexOf(spec);
        if (idx >= 0) mountedSpecs.splice(idx, 1);
      };
    },
    async listMounts() {
      return mountedSpecs.map((spec) => ({
        mountPath: spec.mountPath,
        writable: typeof spec.edit === 'function',
        entityScoped: spec.entityId !== undefined,
      }));
    },
    async hasVisibleMounts() {
      return mountedSpecs.length > 0;
    },
  });

  rootCtx.provide('play', {
    registerGame(adapter) {
      registeredAdapters.set(adapter.gameId, adapter);
      return () => {
        if (registeredAdapters.get(adapter.gameId) === adapter) {
          registeredAdapters.delete(adapter.gameId);
        }
      };
    },
    isUserAccount(_pluginId, speakerName) {
      return typeof speakerName === 'string' && userAccountsSet.has(speakerName);
    },
    async situationOf() {
      return {
        offersRevision: 'rev-live',
        current: null,
        offers: [],
        saves: [],
        userPresenceNote: null,
        inclination: null,
      };
    },
    async recordSighting(input) {
      sightings.push(input);
    },
  });

  function createEntityScope(entityId) {
    const tools = createScopedToolsService();
    const prompts = createScopedPromptsService();
    const triggers = [];

    const childCtx = rootCtx.isolate('tools').isolate('prompts');
    const entityFiber = childCtx.plugin((scopedCtx) => {
      scopedCtx.provide('tools', tools);
      scopedCtx.provide('prompts', prompts);
    });

    const scope = {
      entityId,
      ctx: entityFiber.ctx,
      memory: {
        ownerBadge: entityId,
        async append() {},
        async readRecent() { return []; },
        async search() { return []; },
        async recall() { return { profile: [], recentEpisodes: [], matchedMemories: [] }; },
        async retract() {},
        async inspect() {
          return { ownerId: entityId, threadId: 0, dbPath: ':memory:', userVersion: 1, ownerInDb: entityId, counts: {} };
        },
      },
      persona: {
        files: { 'IDENTITY.md': '', 'CONDUCT.md': '', 'SPEECH_STYLE.md': '', 'RELATIONSHIPS.md': '' },
        fingerprint: 'fp-live',
        bytes: { 'IDENTITY.md': 0, 'CONDUCT.md': 0, 'SPEECH_STYLE.md': 0, 'RELATIONSHIPS.md': 0 },
      },
      config: {
        schemaVersion: 1,
        id: entityId,
        displayName: entityId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        configVersion: 1,
        persona: { dir: 'persona', fingerprint: 'fp-live' },
        model: {
          providerId: 'stub',
          modelId: 'stub',
          params: { temperature: 0.7, topP: 1, maxOutputTokens: 512, contextWindowTokens: 8192, timeoutMs: 30000 },
        },
        flags: { memory: 'full', idle: false },
      },
      loops: {
        main: {
          loopId: `${entityId}:main`,
          loopKind: 'main',
          ctx: entityFiber.ctx,
          async enqueueTrigger(input) {
            return await scope.enqueueTrigger(input);
          },
          async dispose() {},
        },
        register() { throw new Error('not needed'); },
        async runOnce() { throw new Error('not needed'); },
        list() { return [this.main]; },
        get() { return this.main; },
      },
      async enqueueTrigger(input) {
        triggers.push(input);
        return {
          turnId: `turn-${triggers.length}`,
          eventId: input.eventId ?? `ev-${triggers.length}`,
          loopId: `${entityId}:main`,
          loopKind: 'main',
          status: 'silent',
          text: null,
          externalSpeeches: [],
          stepsUsed: 0,
        };
      },
      async dispose() {
        await entityFiber.dispose();
        entityScopes.delete(entityId);
      },
      _tools: tools,
      _prompts: prompts,
      _triggers: triggers,
      _fiber: entityFiber,
    };

    entityScopes.set(entityId, scope);
    return scope;
  }

  function makeExecContext(entityId) {
    const externalSpeeches = [];
    return {
      entityId,
      loopId: `${entityId}:main`,
      loopKind: 'main',
      turnId: 'turn-live-1',
      callId: 'call-live-1',
      trigger: {
        eventId: 'ev-live-1',
        sourceKind: 'observation',
        taskType: 'external',
        sourceActorId: 'observer',
        content: 'live-check',
        allowSilence: true,
        maxStepsPerTurn: 4,
        rootId: null,
        createdAtMs: Date.now(),
        meta: {},
      },
      stamp: {
        bootId: 'boot-live-l3',
        entityId,
        runEpoch: 1,
        controlEpoch: 1,
        configVersion: 1,
        personaFingerprint: 'fp-live',
        session: null,
      },
      signal: new AbortController().signal,
      memory: entityScopes.get(entityId)?.memory,
      concludeTurn() {},
      deferContext() {},
      recordExternalSpeech(entry) {
        externalSpeeches.push(entry);
      },
      _externalSpeeches: externalSpeeches,
    };
  }

  return {
    rootCtx,
    mountedSpecs,
    registeredAdapters,
    sightings,
    createEntityScope,
    makeExecContext,
    setGatePhase(p) { gatePhase = p; },
  };
}

console.log('=== L3 实服联调 · 同进程 Cordis 插件 + Worker 沙箱 ===\n');

const tempDataDir = await mkdtemp(join(tmpdir(), 'wisp-mc-live-l3-'));
const suffix = String(Date.now()).slice(-5);
const userA = `wispA_${suffix}`;
const userB = `wispB_${suffix}`;
const userObs = `wispO_${suffix}`;

const realFactory = makeMineflayerFactory(mineflayer.createBot);
const liveBots = new Map();
const trackingRealFactory = async (cfg) => {
  const bot = await realFactory(cfg);
  liveBots.set(cfg.username, bot);
  return bot;
};

const userAccounts = new Set([userObs]);
const host = createCordisLiveHost(tempDataDir, userAccounts);

let pluginFiber = null;
let scopeA = null;
let scopeB = null;
let obsConn = null;
let adapter = null;

try {
  pluginFiber = host.rootCtx.plugin(mcPlugin, {
    botFactory: trackingRealFactory,
    dataDir: tempDataDir,
    speechMinIntervalMs: 100,
    perceptionIntervalMs: 0,
    reflexIntervalMs: 0,
    damageCoalesceMs: 25,
    behaviorTimeoutMs: 25_000,
  });
  await pluginFiber;

  adapter = host.registeredAdapters.get('minecraft');
  assert.ok(adapter !== undefined, 'McGameAdapter 未注册到 ctx.play');

  scopeA = host.createEntityScope('wisp_live_a');
  scopeB = host.createEntityScope('wisp_live_b');
  await scopeA._fiber;
  await scopeB._fiber;

  // ---- 1. 实体 A 通过 McGameAdapter.join() 连入实服并验证 12 个工具与动态视野 ----
  await test('1. 实体 A 连入实服：挂载 12 个 mc_* 工具且 mc-world-view 渲染实时坐标、体征与周围环境', async () => {
    assert.equal((await scopeA._tools.listVisible()).length, 0);

    const joinedA = await adapter.join(scopeA, {
      address: { host: HOST, port: PORT, offlineMode: true },
      identity: { username: userA },
    });
    assert.equal(joinedA.ok, true, JSON.stringify(joinedA));
    assert.equal(adapter.isBodyLive('wisp_live_a'), true);

    const botA = liveBots.get(userA);
    assert.ok(botA !== undefined, '应通过真实 mineflayer 工厂创建 botA');
    const chunkReady = await waitForChunk(botA, 15_000);
    assert.equal(chunkReady, true, '15 秒内 botA 区块未就绪');

    const toolsA = await scopeA._tools.listVisible();
    const namesA = toolsA.map((t) => t.name);
    assert.equal(namesA.length, MC_TOOL_NAMES.length, `应挂载 ${MC_TOOL_NAMES.length} 个工具，实际 ${namesA.length}`);
    assert.deepEqual(namesA, [...MC_TOOL_NAMES]);

    // 实体 B 未入服时零污染
    assert.equal((await scopeB._tools.listVisible()).length, 0);

    const providers = scopeA._prompts.listContextProviders();
    assert.equal(providers.length, 1);
    assert.equal(providers[0].name, MC_WORLD_VIEW_CONTEXT_NAME);

    const worldView = await providers[0].render(scopeA, host.makeExecContext('wisp_live_a').trigger);
    assert.equal(typeof worldView, 'string');
    assert.ok(worldView.includes(userA), `mc-world-view 应含用户名 ${userA}：\n${worldView}`);
    assert.ok(/生命\s*\d+|血量|健康|\/20/.test(worldView), `mc-world-view 应含生命/体征信息：\n${worldView}`);
    assert.ok(/饱食|饥饿|\/20/.test(worldView), `mc-world-view 应含饱食度信息：\n${worldView}`);
    assert.ok(/\(-?\d+,\s*-?\d+,\s*-?\d+\)|位置/.test(worldView), `mc-world-view 应含实时坐标：\n${worldView}`);
    assert.ok(worldView.includes('周围视野'), `mc-world-view 应含周围视野：\n${worldView}`);

    // mc_observe 验证真实体征与排除自身
    const execA = host.makeExecContext('wisp_live_a');
    const obs = await scopeA._tools.invoke('mc_observe', { radius: 16, includeBlocks: true }, execA);
    assert.ok(obs.position !== null && Number.isFinite(obs.position.x));
    assert.equal(obs.entities.some((e) => e.name === userA), false, 'mc_observe 必须排除自身');
    assert.ok(obs.nearbyBlocks.length > 0, 'mc_observe(includeBlocks:true) 应扫到真实周围方块');
  });

  // ---- 2. 双向实服聊天：mc_say 真实送达观察者 bot + 过滤自身回声 + 观察者发言触发 observation ----
  await test('2. 实服双向聊天：mc_say 真实送达观察者 bot、过滤自身回声并接收观察者发言为 observation', async () => {
    obsConn = new McConnection(
      { host: HOST, port: PORT, username: userObs, offlineMode: true, viewDistance: 32 },
      realFactory,
    );
    await obsConn.connect();
    const obsBot = obsConn.bot;
    assert.ok(obsBot !== null);
    assert.equal(await waitForChunk(obsBot, 15_000), true, '观察者 bot 区块未就绪');

    // 让观察者稍微走开 4-5 格，避免和实体 A 重叠（同时给后续 follow_player 准备空间）
    const botA = liveBots.get(userA);
    const startA = botA.entity.position.clone();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (obsBot.entity.position.distanceTo(startA) >= 4.5) break;
      await obsBot.look((attempt * Math.PI) / 2, 0, true).catch(() => {});
      obsBot.setControlState('forward', true);
      obsBot.setControlState('jump', true);
      await sleep(750);
      obsBot.setControlState('forward', false);
      obsBot.setControlState('jump', false);
    }
    await sleep(300);

    const obsReceived = [];
    obsBot.on('chat', (speaker, message) => {
      obsReceived.push({ speaker, message });
    });

    const execA = host.makeExecContext('wisp_live_a');
    const triggersBeforeSay = scopeA._triggers.length;
    const outboundText = `hello-from-wispA-${suffix}`;
    const sayRes = await scopeA._tools.invoke('mc_say', { text: outboundText }, execA);
    assert.equal(sayRes.sent, true, JSON.stringify(sayRes));
    assert.deepEqual(execA._externalSpeeches, [{ channel: 'minecraft', text: outboundText }]);

    // 等待观察者 bot 在实服上真实收到这条聊天
    await waitFor(
      () => obsReceived.some((m) => m.speaker === userA && m.message.includes(outboundText)),
      8_000,
    );

    // 实体 A 自己的回声绝不能进入自身 triggers
    await sleep(300);
    const selfEchoTriggered = scopeA._triggers
      .slice(triggersBeforeSay)
      .some(
        (t) =>
          (t.sourceKind === 'external' || t.sourceKind === 'observation') &&
          t.meta?.kind === 'chat' &&
          t.sourceActorId === userA,
      );
    assert.equal(selfEchoTriggered, false, '实体 A 不得把自己的聊天回声当作入站观察');

    // 观察者 bot 在实服公屏发言 -> 实体 A 收到 sourceKind='external'（识别为 isUser: true）
    const inboundText = `ping-from-obs-${suffix}`;
    obsBot.chat(inboundText);

    await waitFor(
      () =>
        scopeA._triggers
          .slice(triggersBeforeSay)
          .some(
            (t) =>
              t.sourceKind === 'external' &&
              t.meta?.kind === 'chat' &&
              t.sourceActorId === userObs &&
              t.content.includes(inboundText),
          ),
      8_000,
    );

    const chatTrig = scopeA._triggers
      .slice(triggersBeforeSay)
      .find((t) => t.sourceActorId === userObs && t.content.includes(inboundText));
    assert.equal(chatTrig.sourceKind, 'external', '玩家聊天触发的 sourceKind 必须为 external');
    assert.equal(chatTrig.meta.isUser, true, '已登记用户账号发言应标记 isUser=true');
    assert.equal(chatTrig.allowSilence, true);
  });

  // ---- 3. 真实 Worker JS 沙箱执行内置行为 look_around 与 follow_player ----
  await test("3. 真实 Worker JS 沙箱实服执行内置行为 'look_around' 与 'follow_player'", async () => {
    const execA = host.makeExecContext('wisp_live_a');

    // 3a. look_around
    const lookRun = await scopeA._tools.invoke(
      'mc_run_behavior',
      { name: 'look_around', params: { radius: 12, pauseMs: 80, includeBlocks: true } },
      execA,
    );
    assert.equal(lookRun.ok, true, JSON.stringify(lookRun));
    assert.equal(lookRun.source, 'builtin');

    await waitFor(async () => {
      const st = await scopeA._tools.invoke('mc_status', {}, execA);
      return st.activeBehavior === null && st.recentOutcomes.some((o) => o.runId === lookRun.runId);
    }, 15_000);

    const stAfterLook = await scopeA._tools.invoke('mc_status', {}, execA);
    const lookOutcome = stAfterLook.recentOutcomes.find((o) => o.runId === lookRun.runId);
    assert.ok(lookOutcome !== undefined);
    assert.equal(lookOutcome.status, 'completed', JSON.stringify(lookOutcome));
    assert.equal(lookOutcome.output?.ok, true, JSON.stringify(lookOutcome.output));
    assert.equal(lookOutcome.output?.directionsScanned?.length, 4);

    // 3b. follow_player（先确认实体 A 视野内能看到观察者 bot）
    await waitFor(async () => {
      const obs = await scopeA._tools.invoke('mc_observe', { radius: 32, includeBlocks: false }, execA);
      return obs.entities.some((e) => e.name === userObs && e.category === 'player');
    }, 8_000);

    const followRun = await scopeA._tools.invoke(
      'mc_run_behavior',
      {
        name: 'follow_player',
        params: { targetName: userObs, distance: 3, durationMs: 3000, pollIntervalMs: 250 },
      },
      execA,
    );
    assert.equal(followRun.ok, true, JSON.stringify(followRun));
    assert.equal(followRun.source, 'builtin');

    await waitFor(async () => {
      const st = await scopeA._tools.invoke('mc_status', {}, execA);
      return st.activeBehavior === null && st.recentOutcomes.some((o) => o.runId === followRun.runId);
    }, 15_000);

    const stAfterFollow = await scopeA._tools.invoke('mc_status', {}, execA);
    const followOutcome = stAfterFollow.recentOutcomes.find((o) => o.runId === followRun.runId);
    assert.ok(followOutcome !== undefined);
    assert.equal(followOutcome.status, 'completed', JSON.stringify(followOutcome));
    assert.equal(followOutcome.output?.ok, true, JSON.stringify(followOutcome.output));
    assert.ok((followOutcome.output?.iterations ?? 0) >= 1, 'follow_player 至少应执行 1 轮跟随循环');
  });

  // ---- 4. LLM 行为自改进 + 多实体隔离 + 回滚 ----
  await test('4. 实服自改进闭环：VFS 挂载读源码 -> mc_replace_behavior -> 实服运行 -> 实体 B 隔离 -> mc_reset_behavior', async () => {
    const execA = host.makeExecContext('wisp_live_a');

    // 4a. 经内核 `/minecraft` 挂载读内置源码与 API 文档
    const mcMount = host.mountedSpecs.find((spec) => spec.mountPath === 'minecraft');
    assert.ok(mcMount !== undefined, '插件必须通过 ctx.vfs.mount 注册 /minecraft 挂载');
    const accessA = { entityId: 'wisp_live_a', loopKind: 'main' };
    const accessB = { entityId: 'wisp_live_b', loopKind: 'main' };
    const readA0 = await mcMount.read(accessA, 'behaviors/look_around.js');
    assert.notEqual(readA0, null, '必须能经 VFS 读取内置源码');
    assert.ok(readA0.content.includes('export async function run'));
    const docsA = await mcMount.read(accessA, 'docs/behavior-api.md');
    assert.equal(docsA.readonly, true);
    assert.ok(docsA.content.includes('api.actions.lookAt'));

    // 4b. 替换实体 A 的 look_around 为自定义行为脚本（真实调 api.sense.vitals + api.actions.lookAt）
    const customCode = `
export const meta = {
  name: 'look_around',
  description: 'Live entity A custom scan with lookAt',
  params: { tag: { type: 'string', default: 'live-mod-v1' } },
};
export async function run(api, params) {
  const v = await api.sense.vitals();
  const origin = v.position ?? { x: 0, y: 64, z: 0 };
  await api.actions.lookAt({ position: { x: origin.x + 5, y: origin.y + 1.62, z: origin.z } });
  api.log('live_custom_behavior_ran');
  return {
    ok: true,
    customMarker: params.tag ?? 'live-mod-v1',
    position: origin,
    health: v.health,
  };
}
`.trimStart();

    const repA = await scopeA._tools.invoke(
      'mc_replace_behavior',
      { name: 'look_around', code: customCode, note: 'live self-modification test' },
      execA,
    );
    assert.equal(repA.ok, true, JSON.stringify(repA));
    assert.equal(repA.source, 'custom');
    assert.equal(repA.version, 1);

    // 4c. 在实服上运行实体 A 的自定义脚本并验证输出
    const runCustom = await scopeA._tools.invoke(
      'mc_run_behavior',
      { name: 'look_around', params: { tag: `live-custom-${suffix}` } },
      execA,
    );
    assert.equal(runCustom.ok, true);
    assert.equal(runCustom.source, 'custom');
    assert.equal(runCustom.version, 1);

    await waitFor(async () => {
      const st = await scopeA._tools.invoke('mc_status', {}, execA);
      return st.activeBehavior === null && st.recentOutcomes.some((o) => o.runId === runCustom.runId);
    }, 10_000);

    const stCustom = await scopeA._tools.invoke('mc_status', {}, execA);
    const customOutcome = stCustom.recentOutcomes.find((o) => o.runId === runCustom.runId);
    assert.equal(customOutcome.status, 'completed', JSON.stringify(customOutcome));
    assert.equal(customOutcome.output?.customMarker, `live-custom-${suffix}`);
    assert.ok(Number.isFinite(customOutcome.output?.position?.x));

    // 4d. 实体 B 连入实服并验证其 BehaviorScriptStore 仍读到未修改的 builtin look_around
    const joinedB = await adapter.join(scopeB, {
      address: { host: HOST, port: PORT, offlineMode: true },
      identity: { username: userB },
    });
    assert.equal(joinedB.ok, true, JSON.stringify(joinedB));

    const execB = host.makeExecContext('wisp_live_b');
    const readB = await mcMount.read(accessB, 'behaviors/look_around.js');
    assert.notEqual(readB, null);
    assert.equal(readB.content, readA0.content, '实体 A 的自定义脚本不得影响实体 B');

    // 实体 B 及时离服并验证工具彻底卸载
    await adapter.leave(scopeB, 'isolation-verified');
    assert.equal(adapter.isBodyLive('wisp_live_b'), false);
    assert.equal((await scopeB._tools.listVisible()).length, 0);

    // 4e. 实体 A 回滚至 builtin
    const resetA = await scopeA._tools.invoke(
      'mc_reset_behavior',
      { name: 'look_around', target: 'builtin' },
      execA,
    );
    assert.equal(resetA.ok, true);
    assert.equal(resetA.restoredSource, 'builtin');
    assert.equal(resetA.version, 0);

    const readAAfter = await mcMount.read(accessA, 'behaviors/look_around.js');
    assert.notEqual(readAAfter, null);
    assert.equal(readAAfter.content, readA0.content, '回滚后源码必须与内置版逐字一致');
  });

  // ---- 5. 实服急停时延（< 20ms Worker 硬终止 + 立即停步 + 解除急停恢复）----
  await test("5. 实服急停：kernel/halt 在 <20ms 内强杀死循环 Worker 并立即清零移动控制，kernel/resume 后可恢复", async () => {
    const execA = host.makeExecContext('wisp_live_a');
    const botA = liveBots.get(userA);
    assert.ok(botA !== undefined);

    const spinCode = `
export const meta = {
  name: 'live_spin_halt',
  description: 'Infinite loop script to measure live Worker hard-termination latency',
  params: {},
};
export async function run(api) {
  await api.sense.vitals();
  while (true) {}
}
`.trimStart();

    const repSpin = await scopeA._tools.invoke(
      'mc_replace_behavior',
      { name: 'live_spin_halt', code: spinCode },
      execA,
    );
    assert.equal(repSpin.ok, true, JSON.stringify(repSpin));

    // 先让真实 botA 处于前进状态，确保同时验证真实物理移动立即被急停压住
    let moving = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await botA.look((attempt * Math.PI) / 2, 0, true).catch(() => {});
      const p0 = botA.entity.position.clone();
      botA.setControlState('forward', true);
      await sleep(350);
      if (p0.distanceTo(botA.entity.position) > 0.2) {
        moving = true;
        break;
      }
      botA.setControlState('forward', false);
    }
    if (!moving) {
      // 即使地形贴墙也保持 forward=true 验证控制位被立即清零
      botA.setControlState('forward', true);
    }

    const spinStart = await scopeA._tools.invoke('mc_run_behavior', { name: 'live_spin_halt' }, execA);
    assert.equal(spinStart.ok, true, JSON.stringify(spinStart));

    // 等 Worker 进入同步死循环
    await sleep(100);
    const stBefore = await scopeA._tools.invoke('mc_status', {}, execA);
    assert.equal(stBefore.state, 'running-script');

    // 触发真实 kernel/halt 并精确测量 Worker 硬中断 + 停步时延
    host.setGatePhase('halted');
    const t0 = performance.now();
    await host.rootCtx.serial('kernel/halt', 'live-emergency');
    const haltMs = performance.now() - t0;
    const forwardAfterHalt = botA.controlState?.forward === true;

    console.log(`    [metric] live kernel/halt worker termination + stop: ${haltMs.toFixed(2)}ms (forward=${String(forwardAfterHalt)})`);

    assert.ok(haltMs < 20, `实服 kernel/halt 硬终止耗时必须 <20ms，实测 ${haltMs.toFixed(2)}ms`);
    assert.equal(forwardAfterHalt, false, '急停返回瞬间 botA forward 控制位必须已清零');

    const stHalted = await scopeA._tools.invoke('mc_status', {}, execA);
    assert.equal(stHalted.state, 'halted');
    assert.equal(stHalted.halted, true);
    assert.equal(stHalted.activeBehavior, null);

    // 验证物理坐标确实停稳（允许正在下落的重力先落地，最多等 2.5s 后连续 150ms 无位移）
    let settledStopMs = null;
    const stopCheckStart = performance.now();
    let prevPos = botA.entity.position.clone();
    while (performance.now() - stopCheckStart < 2500) {
      await sleep(100);
      const curPos = botA.entity.position.clone();
      if (prevPos.distanceTo(curPos) < 0.03) {
        await sleep(150);
        if (curPos.distanceTo(botA.entity.position) < 0.03) {
          settledStopMs = performance.now() - stopCheckStart;
          break;
        }
      }
      prevPos = curPos;
    }
    assert.ok(settledStopMs !== null, '急停后 2.5 秒内 bot 物理坐标仍未停稳');

    // 急停期间 mc_say 与 mc_run_behavior 均被拦截
    await sleep(120);
    const blockedSay = await scopeA._tools.invoke('mc_say', { text: 'halted-no-say' }, execA);
    assert.equal(blockedSay.sent, false);
    assert.equal(blockedSay.reason, 'halted');

    const blockedRun = await scopeA._tools.invoke('mc_run_behavior', { name: 'look_around' }, execA);
    assert.equal(blockedRun.ok, false);
    assert.equal(blockedRun.reason, 'halted');

    // 解除急停后恢复可用且不自动重启旧脚本
    host.setGatePhase('running');
    await host.rootCtx.serial('kernel/resume');

    const stResumed = await scopeA._tools.invoke('mc_status', {}, execA);
    assert.equal(stResumed.state, 'idle');
    assert.equal(stResumed.halted, false);
    assert.equal(stResumed.activeBehavior, null);

    const resumedSay = await scopeA._tools.invoke('mc_say', { text: `resumed-ok-${suffix}` }, execA);
    assert.equal(resumedSay.sent, true);

    const resumedLook = await scopeA._tools.invoke(
      'mc_run_behavior',
      { name: 'look_around', params: { radius: 8, pauseMs: 40, includeBlocks: false } },
      execA,
    );
    assert.equal(resumedLook.ok, true);
    await waitFor(async () => {
      const st = await scopeA._tools.invoke('mc_status', {}, execA);
      return st.activeBehavior === null && st.recentOutcomes.some((o) => o.runId === resumedLook.runId);
    }, 10_000);
  });

  // ---- 6. 干净离服与插件卸载 ----
  await test('6. leave() 与插件卸载彻底清理全部工具、上下文与连接', async () => {
    await adapter.leave(scopeA, 'l3-complete');
    assert.equal(adapter.isBodyLive('wisp_live_a'), false);
    assert.equal((await scopeA._tools.listVisible()).length, 0);
    assert.equal(scopeA._prompts.listContextProviders().length, 0);

    await pluginFiber.dispose();
    pluginFiber = null;
    assert.equal(host.registeredAdapters.has('minecraft'), false);
  });
} finally {
  if (obsConn !== null) {
    await obsConn.disconnect().catch(() => {});
  }
  if (pluginFiber !== null) {
    await pluginFiber.dispose().catch(() => {});
  }
  if (scopeA !== null) {
    await scopeA.dispose().catch(() => {});
  }
  if (scopeB !== null) {
    await scopeB.dispose().catch(() => {});
  }
  await rm(tempDataDir, { recursive: true, force: true }).catch(() => {});
  await sleep(400);
}

console.log('');
if (failures > 0) {
  console.error(`L3 实服联调失败：${failures} / ${checks} 项`);
  process.exit(1);
}
console.log(`L3 实服联调通过：${checks} 项`);
process.exit(0);
