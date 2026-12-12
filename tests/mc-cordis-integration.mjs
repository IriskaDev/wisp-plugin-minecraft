/**
 * T2.3 端到端离线集成测试（零外部 MC 服务器，使用真实 Cordis + 真实 @wisp/plugin-api + 真实 Worker 沙箱）。
 *
 * 覆盖 9 大闭环：
 *   1. 真实 Cordis Context 加载 `@wisp/plugin-minecraft` 插件并注册 `McGameAdapter` 到 `ctx.play`，
 *      验证 `dist/config-schema.json`、地址/身份 Schema 与全部 12 个 `mc_*` 工具 Schema 通过 `compileSchema`；
 *   2. `join()` 前实体有 0 个 `mc_*` 工具与 0 个 `mc-world-view`；`join()` 后精准挂载全部 12 个工具与动态上下文（多实体严格隔离）；
 *   3. `mc_observe` 过滤自身返回体征/实体/方块；`mc_say` 真实发言并触发 `exec.recordExternalSpeech({ channel: 'minecraft', text })`；
 *      入站聊天过滤自身回声并经 `ctx.play.isUserAccount` 识别用户后送入 `scope.enqueueTrigger`；
 *   4. `mc_run_behavior('follow_player', ...)` 启动真实 Worker 脚本驱动真实 `movement.ts` 原语；
 *   5. 受击事件触发 P1 毫秒级反射抢占 P2 行为脚本 + 发出 `sourceKind: 'observation'` 触发；`mc_set_reflex_policy` 守住禁攻击底线；
 *   6. 经内核 `ctx.vfs` 的 `/minecraft` 挂载读真实源码 -> `mc_replace_behavior` 为实体 A 写入自定义脚本（实体 B 不受影响）-> `mc_run_behavior` 执行自定义脚本 -> `mc_reset_behavior` 恢复内置版本；
 *   7. `ctx.serial('kernel/halt', 'emergency')` 在 <50ms（目标 <20ms）内硬终止 `while (true) {}` 死循环脚本并拦截 `mc_say`，`kernel/resume` 解除急停但不自动恢复脚本；
 *   8. `leave()` 与意外断线/死亡均彻底卸载全部 12 个 `mc_*` 工具 + `mc-world-view` 上下文，并触发 `onBodyLost` 回调；
 *   9. 实时状态槽生产端闭环：`join()` 立即上报、`pollPerceptionNow()` 节流与 50% TTL 保活、行为/反射/急停活动迁移、`leave()`/断线/死亡按 `bodyId` 清理与异常隔离。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import {
  PLAY_STATE_ACTIVITY_NAME_MAX_CHARS,
  PLAY_STATE_ACTIVITY_STATE_MAX_CHARS,
  PLAY_STATE_MAX_SLOTS,
  PLAY_STATE_MAX_WORKING_NOTES,
  PLAY_STATE_SLOT_ID_RE,
  PLAY_STATE_SLOT_TEXT_MAX_CHARS,
  PLAY_STATE_SLOT_TITLE_MAX_CHARS,
  PLAY_STATE_WORKING_NOTE_MAX_CHARS,
} from '@wisp/play-api';
import { compileSchema, validateValue } from '@wisp/plugin-api';
import mcPlugin, {
  MC_ADDRESS_SCHEMA,
  MC_IDENTITY_SCHEMA,
  MC_TOOL_NAMES,
  MC_WORLD_VIEW_CONTEXT_NAME,
  configSchema,
  inject,
  name as pluginName,
} from '../dist/index.js';
import { CharacterRuntime } from '../dist/runtime/character-runtime.js';
import { PerEntityHaltBarrier } from '../dist/runtime/halt-barrier.js';
import { McReflexChannels } from '../dist/reflex/channels.js';
import { McNarrativeTracker } from '../dist/perception/narrative.js';
import { McConnection } from '../dist/connection/bot-session.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let checks = 0;
let failures = 0;

async function test(title, fn) {
  checks += 1;
  try {
    await fn();
    console.log(`  PASS ${title}`);
  } catch (err) {
    failures += 1;
    console.error(`  FAIL ${title}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

async function waitFor(predicate, timeoutMs = 3000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

/** 构造具备真实移动/聊天/受伤/方块响应能力的可测 Fake BotLike。 */
function makeFakeBot(username) {
  const emitter = new EventEmitter();
  const state = {
    x: 0,
    y: 64,
    z: 0,
    yaw: 0,
    pitch: 0,
  };
  const chatHistory = [];
  const controlCalls = [];
  const lookCalls = [];
  const pathfinderEvents = [];
  const quitCalls = [];
  let moveTimer = null;

  const steveEntity = {
    id: 201,
    name: 'Steve',
    username: 'Steve',
    displayName: 'Steve',
    type: 'player',
    kind: 'player',
    position: { x: 8, y: 64, z: 0 },
  };
  const zombieEntity = {
    id: 202,
    name: 'zombie',
    displayName: 'Zombie',
    type: 'mob',
    kind: 'hostile',
    position: { x: 0, y: 64, z: -2.5 },
  };
  const selfEntity = {
    id: 100,
    name: username,
    username,
    displayName: username,
    type: 'player',
    kind: 'player',
    position: {
      get x() { return state.x; },
      get y() { return state.y; },
      get z() { return state.z; },
    },
  };

  const blocks = new Map([
    ['2,64,0', { name: 'oak_log', diggable: true, boundingBox: 'block', position: { x: 2, y: 64, z: 0 } }],
    ['0,63,0', { name: 'grass_block', diggable: true, boundingBox: 'block', position: { x: 0, y: 63, z: 0 } }],
    ['0,64,2', { name: 'air', diggable: false, boundingBox: 'empty', position: { x: 0, y: 64, z: 2 } }],
    ['0,63,2', { name: 'grass_block', diggable: true, boundingBox: 'block', position: { x: 0, y: 63, z: 2 } }],
    ['0,65,2', { name: 'air', diggable: false, boundingBox: 'empty', position: { x: 0, y: 65, z: 2 } }],
  ]);

  const stopAutoMove = () => {
    if (moveTimer !== null) {
      clearInterval(moveTimer);
      moveTimer = null;
    }
  };

  const bot = Object.assign(emitter, {
    username,
    entity: {
      id: 100,
      position: {
        get x() { return state.x; },
        get y() { return state.y; },
        get z() { return state.z; },
      },
      get yaw() { return state.yaw; },
      get pitch() { return state.pitch; },
    },
    health: 20,
    food: 18,
    physics: { gravity: true },
    heldItem: { name: 'iron_pickaxe', count: 1, durabilityUsed: 10, maxDurability: 250 },
    time: { timeOfDay: 6000, day: 1 },
    entities: {
      '100': selfEntity,
      '201': steveEntity,
      '202': zombieEntity,
    },
    players: {
      Steve: { username: 'Steve' },
    },
    inventory: {
      items() {
        return [{ name: 'iron_pickaxe', count: 1 }];
      },
      emptySlotCount() {
        return 35;
      },
    },
    blockAt(vec) {
      const key = `${Math.floor(vec.x)},${Math.floor(vec.y)},${Math.floor(vec.z)}`;
      return blocks.get(key) ?? { name: 'air', diggable: false, boundingBox: 'empty', position: { x: Math.floor(vec.x), y: Math.floor(vec.y), z: Math.floor(vec.z) } };
    },
    async look(yaw, pitch, force) {
      state.yaw = yaw;
      state.pitch = pitch;
      lookCalls.push({ yaw, pitch, force });
    },
    async lookAt(vec, force) {
      lookCalls.push({ vec: { x: vec.x, y: vec.y, z: vec.z }, force });
    },
    setControlState(ctrl, on) {
      controlCalls.push({ ctrl, on, ts: Date.now() });
      if (ctrl === 'forward' && on) {
        stopAutoMove();
        moveTimer = setInterval(() => {
          state.x += 1.2;
        }, 25);
        moveTimer.unref?.();
      } else if (ctrl === 'back' && on) {
        stopAutoMove();
        moveTimer = setInterval(() => {
          state.z += 0.6;
        }, 20);
        moveTimer.unref?.();
      } else if (!on) {
        stopAutoMove();
      }
    },
    clearControlStates() {
      stopAutoMove();
      controlCalls.push({ ctrl: 'CLEAR', on: false, ts: Date.now() });
    },
    pathfinder: {
      setGoal(goal, dynamic) {
        pathfinderEvents.push({ op: 'setGoal', goal, dynamic });
        if (goal === null) {
          stopAutoMove();
        } else {
          stopAutoMove();
          moveTimer = setInterval(() => {
            const dx = goal.x - state.x;
            const dz = goal.z - state.z;
            const dist = Math.hypot(dx, dz);
            if (dist > 0.5) {
              state.x += (dx / dist) * 1.5;
              state.z += (dz / dist) * 1.5;
            }
          }, 25);
          moveTimer.unref?.();
        }
      },
      stop() {
        stopAutoMove();
        pathfinderEvents.push({ op: 'stop' });
      },
      async goto(goal) {
        pathfinderEvents.push({ op: 'goto', goal });
        state.x = goal.x;
        state.y = goal.y;
        state.z = goal.z;
      },
    },
    async dig(blk) {
      blocks.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, {
        name: 'air',
        diggable: false,
        boundingBox: 'empty',
        position: blk.position,
      });
    },
    async placeBlock() {},
    async attack() {},
    async equip() {},
    async waitForTicks() {},
    chat(msg) {
      chatHistory.push(msg);
      // 模拟真实 MC 服务器回声（应被 CharacterRuntime 自身过滤）
      emitter.emit('chat', username, msg);
    },
    quit(reason) {
      stopAutoMove();
      quitCalls.push(reason ?? '');
      emitter.emit('end', reason ?? 'quit');
    },
    end(reason) {
      stopAutoMove();
      emitter.emit('end', reason ?? 'end');
    },
    _state: state,
    _chatHistory: chatHistory,
    _controlCalls: controlCalls,
    _lookCalls: lookCalls,
    _pathfinderEvents: pathfinderEvents,
    _quitCalls: quitCalls,
    _steveEntity: steveEntity,
    _zombieEntity: zombieEntity,
  });

  return bot;
}

/** 构造真实 Cordis Context + 实体隔离的 tools / prompts / play / kernel / entities 测试宿主。 */
function createCordisTestHost(dataDir) {
  const rootCtx = new Context();
  const registeredAdapters = new Map();
  const sightings = [];
  const stateReports = [];
  const stateClears = [];
  const stateValidationErrors = [];
  const entityScopes = new Map();

  let gatePhase = 'running';
  let gateFaultReason = null;
  const gatePhaseListeners = new Set();

  // Per-entity isolated tool & prompt registries (mirroring wisp-kernel's L0/L1 EntityScope)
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
      /** 辅助方法：经真实 compileSchema + validateValue 校验后调用工具并返回结果。 */
      async invoke(toolName, args, exec) {
        const entry = map.get(toolName);
        if (!entry) throw new Error(`Tool not registered: ${toolName}`);
        const diags = validateValue(entry.compiled, args);
        assert.deepEqual(diags, [], `Tool ${toolName} args failed schema validation: ${JSON.stringify(diags)}`);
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

  const kernelService = {
    bootId: 'boot-test-1',
    dataDir,
    version: '0.2.0',
    clock: {
      wallNow: () => Date.now(),
      monotonicNow: () => performance.now(),
    },
    gate: {
      get phase() { return gatePhase; },
      get running() { return gatePhase === 'running'; },
      get faultReason() { return gateFaultReason; },
      onPhaseChange(listener) {
        gatePhaseListeners.add(listener);
        return () => {
          gatePhaseListeners.delete(listener);
        };
      },
      assertAdmitting() {
        if (gatePhase !== 'running') throw new Error(`Gate not admitting: ${gatePhase}`);
      },
    },
  };

  const playService = {
    registerGame(adapter) {
      registeredAdapters.set(adapter.gameId, adapter);
      return () => {
        if (registeredAdapters.get(adapter.gameId) === adapter) {
          registeredAdapters.delete(adapter.gameId);
        }
      };
    },
    isUserAccount(_pluginId, speakerName) {
      return speakerName === 'Steve';
    },
    async situationOf() {
      return {
        offersRevision: 'rev-1',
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
    reportState(input) {
      // 对齐 @wisp/play-api 与 GameAdapterRegistry 校验红线：校验 isBodyLive、字段正则与码点上限；
      // 同时记入 stateValidationErrors，防止被生产侧异常隔离吞掉导致假绿。
      try {
        const adapter = [...registeredAdapters.values()].find((a) => a.pluginId === input.pluginId);
        assert.ok(adapter !== undefined, `reportState 必须由已注册插件发起: ${input.pluginId}`);
        assert.equal(adapter.isBodyLive(input.entityId), true, `reportState 上报时刻 isBodyLive(${input.entityId}) 必须为 true`);
        assert.ok(Array.isArray(input.slots) && input.slots.length <= PLAY_STATE_MAX_SLOTS);
        for (const s of input.slots) {
          assert.match(s.slotId, PLAY_STATE_SLOT_ID_RE);
          assert.ok([...s.title].length >= 1 && [...s.title].length <= PLAY_STATE_SLOT_TITLE_MAX_CHARS);
          assert.ok([...s.text].length <= PLAY_STATE_SLOT_TEXT_MAX_CHARS, `slot ${s.slotId} text 超上限`);
        }
        if (input.activity !== null && input.activity !== undefined) {
          assert.ok([...input.activity.name].length >= 1 && [...input.activity.name].length <= PLAY_STATE_ACTIVITY_NAME_MAX_CHARS);
          if (input.activity.state !== undefined && input.activity.state !== null) {
            assert.ok([...input.activity.state].length <= PLAY_STATE_ACTIVITY_STATE_MAX_CHARS);
          }
        }
        if (input.workingNotes !== undefined) {
          assert.ok(Array.isArray(input.workingNotes) && input.workingNotes.length <= PLAY_STATE_MAX_WORKING_NOTES);
          for (const n of input.workingNotes) {
            assert.ok([...n].length <= PLAY_STATE_WORKING_NOTE_MAX_CHARS, `workingNote 超上限: ${n}`);
            assert.equal(/[\r\n]/.test(n), false, `workingNote 不应含换行符: ${n}`);
          }
        }
        stateReports.push(input);
      } catch (err) {
        stateValidationErrors.push(err);
        throw err;
      }
    },
    clearState(input) {
      stateClears.push(input);
    },
  };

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

  rootCtx.provide('kernel', kernelService);
  rootCtx.provide('entities', entitiesService);
  rootCtx.provide('tools', rootTools);
  rootCtx.provide('prompts', rootPrompts);
  rootCtx.provide('play', playService);

  // 轻量 `vfs` stub：捕获插件经 `ctx.vfs.mount` 注册的 `/minecraft` 挂载，
  // 供本套件直接调用挂载的 read/list/edit，等价于内核 `fs_read` / `fs_ls` / `fs_edit` 的路由。
  const mountedSpecs = [];
  const vfsStub = {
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
  };
  rootCtx.provide('vfs', vfsStub);

  function createEntityScope(entityId) {
    const tools = createScopedToolsService();
    const prompts = createScopedPromptsService();
    const triggers = [];

    // Isolated Cordis child context for this entity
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
        fingerprint: 'fp-test',
        bytes: { 'IDENTITY.md': 0, 'CONDUCT.md': 0, 'SPEECH_STYLE.md': 0, 'RELATIONSHIPS.md': 0 },
      },
      config: {
        schemaVersion: 1,
        id: entityId,
        displayName: entityId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        configVersion: 1,
        persona: { dir: 'persona', fingerprint: 'fp-test' },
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
        register() { throw new Error('not needed in test'); },
        async runOnce() { throw new Error('not needed in test'); },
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
    const concludeCalls = [];
    const exec = {
      entityId,
      loopId: `${entityId}:main`,
      loopKind: 'main',
      turnId: 'turn-1',
      callId: 'call-1',
      trigger: {
        eventId: 'ev-1',
        sourceKind: 'observation',
        taskType: 'external',
        sourceActorId: 'Steve',
        content: 'hello',
        allowSilence: true,
        maxStepsPerTurn: 4,
        rootId: null,
        createdAtMs: Date.now(),
        meta: {},
      },
      stamp: {
        bootId: 'boot-test-1',
        entityId,
        runEpoch: 1,
        controlEpoch: 1,
        configVersion: 1,
        personaFingerprint: 'fp-test',
        session: null,
      },
      signal: new AbortController().signal,
      memory: entityScopes.get(entityId)?.memory,
      concludeTurn(opts) {
        concludeCalls.push(opts ?? {});
      },
      deferContext() {},
      recordExternalSpeech(entry) {
        externalSpeeches.push(entry);
      },
      _externalSpeeches: externalSpeeches,
      _concludeCalls: concludeCalls,
    };
    return exec;
  }

  return {
    rootCtx,
    mountedSpecs,
    registeredAdapters,
    sightings,
    stateReports,
    stateClears,
    stateValidationErrors,
    createEntityScope,
    makeExecContext,
    setGatePhase(p, faultReason = null) {
      gatePhase = p;
      gateFaultReason = faultReason;
      for (const listener of [...gatePhaseListeners]) {
        listener(gatePhase, gateFaultReason);
      }
    },
  };
}

console.log('=== MC 同进程 Cordis 插件端到端离线集成测试 ===');

const tempDataDir = await mkdtemp(join(tmpdir(), 'wisp-mc-cordis-int-'));

try {
  const host = createCordisTestHost(tempDataDir);
  const botsByUsername = new Map();
  let botCreateCount = 0;

  const botFactory = async (cfg) => {
    botCreateCount += 1;
    const bot = makeFakeBot(cfg.username);
    botsByUsername.set(cfg.username, bot);
    return bot;
  };

  // 加载真实 Cordis 插件（显式设 defaultMode: null 保留低层初始 idle 路径校验；pathfinder 替身测试禁用小脑后端）
  const pluginFiber = host.rootCtx.plugin(mcPlugin, {
    botFactory,
    cerebellumBackend: null,
    dataDir: tempDataDir,
    defaultMode: null,
    deathRecovery: 'teardown',
    speechMinIntervalMs: 50,
    perceptionIntervalMs: 0,
    reflexIntervalMs: 0,
    damageCoalesceMs: 10,
    behaviorTimeoutMs: 15_000,
  });
  await pluginFiber;

  const adapter = host.registeredAdapters.get('minecraft');

  // ---- 1. 插件加载、GameAdapter 注册与全量 Schema 校验 ----
  await test('1. 插件加载进真实 Cordis Context，注册 McGameAdapter 且全部 Schema 通过 compileSchema', async () => {
    assert.equal(pluginName, 'wisp-plugin-minecraft');
    assert.deepEqual([...inject], ['kernel', 'entities', 'tools', 'prompts', 'play']);
    assert.ok(adapter !== undefined, 'McGameAdapter 必须注册到 ctx.play');
    assert.equal(adapter.gameId, 'minecraft');
    assert.equal(adapter.pluginId, 'wisp-plugin-minecraft');
    assert.equal(adapter.displayName, 'Minecraft');
    assert.equal(adapter.identityUsernameOnly, true);

    // 校验 dist/config-schema.json 存在且与导出一致并过 compileSchema
    const diskSchemaRaw = await readFile(join(REPO_ROOT, 'dist', 'config-schema.json'), 'utf8');
    const diskSchema = JSON.parse(diskSchemaRaw);
    assert.deepEqual(diskSchema, configSchema);

    for (const [label, schema] of [
      ['configSchema', configSchema],
      ['MC_ADDRESS_SCHEMA', MC_ADDRESS_SCHEMA],
      ['MC_IDENTITY_SCHEMA', MC_IDENTITY_SCHEMA],
    ]) {
      const compiled = compileSchema(schema);
      assert.equal(compiled.ok, true, `${label} 必须通过 compileSchema：${JSON.stringify(compiled)}`);
    }

    // 校验非法地址被拒绝
    const scopeProbe = host.createEntityScope('entity_probe');
    const badAddr = await adapter.join(scopeProbe, {
      address: { host: '127.0.0.1', port: 99999 },
      identity: { username: 'probe' },
    });
    assert.equal(badAddr.ok, false);
    assert.equal(badAddr.reason, 'address-invalid');
    await scopeProbe.dispose();
  });

  // 准备实体 A 与实体 B（多实体隔离测试）
  const scopeA = host.createEntityScope('entity_a');
  const scopeB = host.createEntityScope('entity_b');
  await scopeA._fiber;
  await scopeB._fiber;

  // ---- 2. join() 前 0 个 mc_* 工具，join() 后挂载全部 12 个工具 + mc-world-view ----
  await test('2. join() 前 0 个 mc_* 工具；join() 后挂载全部 12 个工具与 mc-world-view 且实体间隔离', async () => {
    assert.equal((await scopeA._tools.listVisible()).length, 0);
    assert.equal(scopeA._prompts.listContextProviders().length, 0);
    assert.equal(adapter.isBodyLive('entity_a'), false);
    const mcMountBeforeJoin = host.mountedSpecs.find((s) => s.mountPath === 'minecraft');
    assert.ok(mcMountBeforeJoin !== undefined);
    assert.equal(
      await mcMountBeforeJoin.hasAccess({ entityId: 'entity_a', loopKind: 'main' }),
      false,
      'join() 前 VFS hasAccess 必须返回 false',
    );

    const joinedA = await adapter.join(scopeA, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'plana_a' },
    });
    assert.equal(joinedA.ok, true, JSON.stringify(joinedA));
    assert.ok(joinedA.bodyId.startsWith('mc-entity_a-'));
    assert.equal(adapter.isBodyLive('entity_a'), true);

    const toolsA = await scopeA._tools.listVisible();
    const namesA = toolsA.map((t) => t.name);
    assert.equal(namesA.length, MC_TOOL_NAMES.length, `应挂载全部 ${MC_TOOL_NAMES.length} 个工具，实际 ${namesA.length}: ${namesA.join(',')}`);
    assert.deepEqual(namesA, [...MC_TOOL_NAMES]);

    // 逐个验证所有 12 个工具的 parameters 均通过 compileSchema 且默认 loops=['main']
    for (const tool of toolsA) {
      const c = compileSchema(tool.parameters);
      assert.equal(c.ok, true, `工具 ${tool.name} Schema 必须合法：${JSON.stringify(c)}`);
      assert.deepEqual(tool.loops, ['main']);
    }

    // 动态上下文 mc-world-view 正常渲染
    const providersA = scopeA._prompts.listContextProviders();
    assert.equal(providersA.length, 1);
    assert.equal(providersA[0].name, MC_WORLD_VIEW_CONTEXT_NAME);
    assert.equal(providersA[0].stepRefresh, 'turn-start-only', 'mc-world-view 必须设置为仅回合首步刷新');
    const rendered = await providersA[0].render(scopeA, host.makeExecContext('entity_a').trigger);
    assert.ok(typeof rendered === 'string' && rendered.includes('plana_a'));
    assert.ok(rendered.includes('Steve'));
    assert.ok(rendered.includes('mc_say'), 'mc-world-view 应附带 mc_say 渠道提醒');
    assert.deepEqual(adapter.speechChannel, { channel: 'minecraft', toolName: 'mc_say' });

    // 实体 B 未入服时必须仍是 0 个 mc_* 工具
    assert.equal((await scopeB._tools.listVisible()).length, 0);
    assert.equal(scopeB._prompts.listContextProviders().length, 0);
    assert.equal(adapter.isBodyLive('entity_b'), false);
  });

  const botA = botsByUsername.get('plana_a');
  assert.ok(botA !== undefined);

  // ---- 3. mc_observe 过滤自身 + mc_say 触发 recordExternalSpeech + 聊天入站与回声过滤 ----
  await test('3. mc_observe 排除自身返回体征/实体/方块/背包/掉落物；mc_say 发言并调用 recordExternalSpeech；聊天识别用户且过滤回声', async () => {
    const execA = host.makeExecContext('entity_a');
    botA.entities['203'] = {
      id: 203,
      type: 'other',
      name: 'item',
      position: { x: 3, y: 64, z: 4 },
      itemName: 'raw_iron',
      itemCount: 2,
    };
    let obs;
    try {
      obs = await scopeA._tools.invoke('mc_observe', { radius: 32, includeBlocks: true }, execA);
    } finally {
      delete botA.entities['203'];
    }
    assert.equal(obs.vitals.health, 20);
    assert.equal(obs.heldItem.name, 'iron_pickaxe');
    assert.equal('timeOfDay' in obs, false, 'mc_observe 不得把原始 numeric timeOfDay 喂给 LLM 防止换算剩余分钟焦虑');
    assert.equal(obs.skyPhase, '正午');
    assert.equal(obs.skyCue, '太阳当头，光线充足');
    assert.equal(obs.inventory?.emptySlots, 35);
    assert.equal(obs.inventory?.totalSlots, 36);
    assert.ok(obs.inventory?.tools?.some((t) => t.name === 'iron_pickaxe'));
    assert.ok(obs.inventory?.keyMaterials !== undefined);
    assert.equal(obs.entities.some((e) => e.handle === '100' || e.name === 'plana_a'), false, '必须排除自身实体');
    assert.ok(obs.entities.some((e) => e.name === 'Steve' && e.category === 'player'));
    assert.ok(obs.entities.some((e) => e.name === 'Zombie' && e.category === 'hostileMob'));
    assert.ok(
      obs.entities.some((e) => e.category === 'item' && e.itemName === 'raw_iron' && e.itemCount === 2),
      'mc_observe 必须透传掉落物 itemName/itemCount',
    );
    assert.ok(obs.nearbyBlocks.some((b) => b.name === 'oak_log'));

    // mc_say 成功路径（默认调用 concludeTurn）
    const triggersBeforeSay = scopeA._triggers.length;
    const sayRes = await scopeA._tools.invoke('mc_say', { text: '你好 Steve！' }, execA);
    assert.deepEqual(sayRes, { sent: true, text: '你好 Steve！' });
    assert.deepEqual(botA._chatHistory, ['你好 Steve！']);
    assert.deepEqual(execA._externalSpeeches, [{ channel: 'minecraft', text: '你好 Steve！' }]);
    assert.equal(execA._concludeCalls.length, 1, 'mc_say 默认必须调用 exec.concludeTurn()');
    // 自身回声不得触发 observation
    assert.equal(scopeA._triggers.length, triggersBeforeSay, 'bot 自身回声必须被过滤');

    // mc_say 限速拦截（不调用 recordExternalSpeech 与 concludeTurn）
    const sayRateLimited = await scopeA._tools.invoke('mc_say', { text: '第二句太快' }, execA);
    assert.equal(sayRateLimited.sent, false);
    assert.equal(sayRateLimited.reason, 'rate-limited');
    assert.equal(execA._externalSpeeches.length, 1);
    assert.equal(execA._concludeCalls.length, 1, 'mc_say 失败时严禁调用 concludeTurn');

    // mc_say 超长拒发（不截断、不调用 recordExternalSpeech）
    await new Promise((r) => setTimeout(r, 60));
    const longRes = await adapter.getRuntime('entity_a').say('a'.repeat(257));
    assert.equal(longRes.sent, false);
    assert.equal(longRes.reason, 'text-too-long');
    assert.equal(botA._chatHistory.length, 1);

    // mc_say continueTurn: true 跳过 concludeTurn
    const contRes = await scopeA._tools.invoke(
      'mc_say',
      { text: '正在赶路，马上继续！', continueTurn: true },
      execA,
    );
    assert.deepEqual(contRes, { sent: true, text: '正在赶路，马上继续！', continuing: true });
    assert.equal(execA._concludeCalls.length, 1, 'continueTurn=true 不得调用 concludeTurn');
    assert.equal(execA._externalSpeeches.length, 2);

    // mc_say 清洗 \r\n 与控制字符（同时透传清洗后文本至 recordExternalSpeech 与 bot.chat）
    await new Promise((r) => setTimeout(r, 60));
    const ctrlRes = await scopeA._tools.invoke(
      'mc_say',
      { text: '第一行\r\n第二行\x00\x07\x7f' },
      execA,
    );
    assert.deepEqual(ctrlRes, { sent: true, text: '第一行 第二行' });
    assert.equal(botA._chatHistory.at(-1), '第一行 第二行');
    assert.deepEqual(execA._externalSpeeches.at(-1), {
      channel: 'minecraft',
      text: '第一行 第二行',
    });
    assert.equal(execA._concludeCalls.length, 2);

    // 纯控制字符/空白字符串经真实 mc_say 工具端与 runtime.say() 均必须拒发并报 empty-text
    await new Promise((r) => setTimeout(r, 60));
    const toolBlankRes = await scopeA._tools.invoke('mc_say', { text: '\r\n\x00  ' }, execA);
    assert.equal(toolBlankRes.sent, false);
    assert.equal(toolBlankRes.reason, 'empty-text');
    assert.equal(execA._externalSpeeches.length, 3);
    assert.equal(execA._concludeCalls.length, 2);

    const blankCtrlRes = await adapter.getRuntime('entity_a').say('\r\n\x00\x1f  ');
    assert.equal(blankCtrlRes.sent, false);
    assert.equal(blankCtrlRes.reason, 'empty-text');

    // 工具层 >256 字符经真实 mc_say 传入 runtime.say() 必须拒发并报 text-too-long（无截断、无副作用）
    const toolLongRes = await scopeA._tools.invoke('mc_say', { text: 'a'.repeat(257) }, execA);
    assert.equal(toolLongRes.sent, false);
    assert.equal(toolLongRes.reason, 'text-too-long');
    assert.equal(execA._externalSpeeches.length, 3);
    assert.equal(execA._concludeCalls.length, 2);

    // 禁止通过 mc_say 发送 "/" 开头的服务端斜杠指令（含前导空白/换行/C0/C1 剥离后的 "/"）
    for (const cmdText of ['/op Steve', ' \n/tp @a 0 100 0', '\x00/op Steve', '\u0085/op Steve']) {
      const cmdRes = await scopeA._tools.invoke('mc_say', { text: cmdText }, execA);
      assert.equal(cmdRes.sent, false);
      assert.equal(cmdRes.reason, 'command-forbidden');
    }
    assert.equal(botA._chatHistory.length, 3);
    assert.equal(execA._externalSpeeches.length, 3);
    assert.equal(execA._concludeCalls.length, 2);

    // \t / \u2028 / \u0085 折叠为单空格且 C1 \u009b 与 § (\u00a7) 被剥离
    const uniRes = await scopeA._tools.invoke(
      'mc_say',
      { text: 'a\tb\u2028c\u0085d\u009b \u00a7' },
      execA,
    );
    assert.deepEqual(uniRes, { sent: true, text: 'a b c d' });
    assert.equal(botA._chatHistory.at(-1), 'a b c d');
    assert.deepEqual(execA._externalSpeeches.at(-1), {
      channel: 'minecraft',
      text: 'a b c d',
    });
    assert.equal(execA._concludeCalls.length, 3);

    // 前导空白 > 256 但清洗后 <= 256 的文本经 schema(maxLength=512) 放行；>512 被 schema 拒绝
    await new Promise((r) => setTimeout(r, 60));
    const paddedOk = await scopeA._tools.invoke(
      'mc_say',
      { text: `${' '.repeat(260)}hello` },
      execA,
    );
    assert.deepEqual(paddedOk, { sent: true, text: 'hello' });
    assert.equal(botA._chatHistory.at(-1), 'hello');
    assert.equal(execA._concludeCalls.length, 4);

    const mcSaySchema = compileSchema(scopeA._tools.get('mc_say').parameters);
    assert.equal(mcSaySchema.ok, true);
    assert.equal(validateValue(mcSaySchema.compiled, { text: 'a'.repeat(513) }).length, 1);

    // 玩家聊天入站 -> 经 ctx.play.isUserAccount 识别 Steve 为用户并以 sourceKind='external' 推送触发
    botA.emit('chat', 'Steve', '跟我来挖矿吧');
    assert.equal(scopeA._triggers.length, triggersBeforeSay + 1);
    const chatTrig = scopeA._triggers[scopeA._triggers.length - 1];
    assert.equal(chatTrig.sourceKind, 'external');
    assert.equal(chatTrig.sourceActorId, 'Steve');
    assert.equal(chatTrig.allowSilence, true);
    assert.equal(chatTrig.meta.isUser, true);
    assert.ok(chatTrig.content.includes('跟我来挖矿吧'));
  });

  // ---- 4. mc_run_behavior('follow_player') 在真实 Worker 中驱动移动原语 ----
  await test("4. mc_run_behavior('follow_player') 在真实 Worker 沙箱运行并驱动 movement 原语", async () => {
    const execA = host.makeExecContext('entity_a');
    botA._state.x = 0;
    botA._state.z = 0;
    botA._pathfinderEvents.length = 0;

    const runRes = await scopeA._tools.invoke(
      'mc_run_behavior',
      {
        name: 'follow_player',
        params: { targetName: 'Steve', distance: 3, durationMs: 350, pollIntervalMs: 30 },
      },
      execA,
    );
    assert.equal(runRes.ok, true, JSON.stringify(runRes));
    assert.equal(runRes.behaviorName, 'follow_player');
    assert.equal(runRes.source, 'builtin');
    assert.equal(runRes.status, 'running');

    // 等待 follow_player 驱动 pathfinder.setGoal 并移动到 Steve 附近
    await waitFor(() => botA._pathfinderEvents.some((e) => e.op === 'setGoal' && e.goal !== null), 3000);
    await waitFor(async () => {
      const st = await scopeA._tools.invoke('mc_status', {}, execA);
      return st.activeBehavior === null && st.recentOutcomes.some((o) => o.runId === runRes.runId);
    }, 4000);

    const statusAfter = await scopeA._tools.invoke('mc_status', {}, execA);
    assert.equal(statusAfter.state, 'idle');
    const outcome = statusAfter.recentOutcomes.find((o) => o.runId === runRes.runId);
    assert.ok(outcome !== undefined);
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.output.ok, true);
    assert.ok(botA._state.x > 2, `follow_player 应实际推动 bot 向 Steve 靠近，当前 x=${botA._state.x}`);
  });

  // ---- 5. 受击触发 P1 反射抢占 P2 + observation 触发 + mc_set_reflex_policy 禁攻击底线 ----
  await test('5. 受击事件触发 P1 反射抢占 P2 脚本并送出 observation；mc_set_reflex_policy 守住禁攻击底线', async () => {
    const execA = host.makeExecContext('entity_a');

    // 5a. 安全底线校验：player / unknown 通道严禁 allowAttack: true
    const badPlayerPolicy = await scopeA._tools.invoke(
      'mc_set_reflex_policy',
      {
        channel: 'on-player-damage',
        policy: { enabled: true, prefer: ['retreat-step'], allowAttack: true },
      },
      execA,
    );
    assert.equal(badPlayerPolicy.ok, false);
    assert.equal(badPlayerPolicy.reason, 'invalid-policy');

    const badUnknownPolicy = await scopeA._tools.invoke(
      'mc_set_reflex_policy',
      {
        channel: 'on-unknown-damage',
        policy: { allowAttack: true },
      },
      execA,
    );
    assert.equal(badUnknownPolicy.ok, false);
    assert.equal(badUnknownPolicy.reason, 'invalid-policy');

    // 合法非攻击策略更新应通过
    const okPolicy = await scopeA._tools.invoke(
      'mc_set_reflex_policy',
      {
        channel: 'on-damaged',
        policy: { enabled: true, prefer: ['retreat-step'], allowAttack: false },
      },
      execA,
    );
    assert.equal(okPolicy.ok, true);
    assert.equal(okPolicy.channels?.['on-damaged'], true);

    // 只读查询与单通道关闭/恢复回显
    const qPol = await scopeA._tools.invoke('mc_set_reflex_policy', { channel: 'all' }, execA);
    assert.equal(qPol.ok, true);
    assert.deepEqual(qPol.disabledChannels, []);
    const disPol = await scopeA._tools.invoke(
      'mc_set_reflex_policy',
      { channel: 'on-drowning', policy: { enabled: false } },
      execA,
    );
    assert.equal(disPol.ok, true);
    assert.deepEqual(disPol.disabledChannels, ['on-drowning']);
    const rePol = await scopeA._tools.invoke(
      'mc_set_reflex_policy',
      { channel: 'on-drowning', policy: { enabled: true } },
      execA,
    );
    assert.equal(rePol.ok, true);
    assert.deepEqual(rePol.disabledChannels, []);

    const blankCh = await scopeA._tools.invoke('mc_set_reflex_policy', { channel: '   ' }, execA);
    assert.equal(blankCh.ok, false);
    assert.equal(blankCh.reason, 'unsupported');
    const badCh = await scopeA._tools.invoke('mc_set_reflex_policy', { channel: 'no-such-channel' }, execA);
    assert.equal(badCh.ok, false);
    assert.equal(badCh.reason, 'unsupported');
    const allWrite = await scopeA._tools.invoke('mc_set_reflex_policy', { channel: 'all', policy: {} }, execA);
    assert.equal(allWrite.ok, false);
    assert.equal(allWrite.reason, 'unsupported');
    const badPol = await scopeA._tools.invoke(
      'mc_set_reflex_policy',
      { channel: 'on-drowning', policy: {} },
      execA,
    );
    assert.equal(badPol.ok, false);
    assert.equal(badPol.reason, 'invalid-policy');

    // 5b. 启动长时间 follow_player 行为，随后注入受击事件验证 P1 抢占 P2
    botA._state.x = 0;
    botA._state.z = 0;
    botA._controlCalls.length = 0;

    const longRun = await scopeA._tools.invoke(
      'mc_run_behavior',
      {
        name: 'follow_player',
        params: { targetName: 'Steve', distance: 2, durationMs: 15_000, pollIntervalMs: 50 },
      },
      execA,
    );
    assert.equal(longRun.ok, true);
    const triggersBeforeHit = scopeA._triggers.length;

    // 模拟被僵尸攻击（entityHurt 命中自身 id=100，附带 zombie 攻击者，同时掉血）
    botA.health = 16;
    botA.emit('entityHurt', { id: 100 }, botA._zombieEntity);

    // 等待 P1 反射抢占停止 P2 脚本并向实体发送 observation 触发
    await waitFor(async () => {
      const st = await scopeA._tools.invoke('mc_status', {}, execA);
      const hasReflexObs = scopeA._triggers
        .slice(triggersBeforeHit)
        .some((t) => t.sourceKind === 'observation' && t.meta?.kind === 'reflex');
      return st.activeBehavior === null && hasReflexObs;
    }, 3000);

    const reflexObs = scopeA._triggers
      .slice(triggersBeforeHit)
      .find((t) => t.sourceKind === 'observation' && t.meta?.kind === 'reflex');
    assert.ok(reflexObs !== undefined, 'P1 反射必须推送 observation 触发给实体');
    assert.equal(reflexObs.meta.reflexChannel, 'on-damaged');
    assert.equal(reflexObs.meta.preemptedBehavior, 'follow_player');
    assert.equal(reflexObs.meta.salience, 'high', 'R2-F7: 反射观察触发必须携带 meta.salience');
    assert.equal(reflexObs.meta.memoryHint, 'highlight', 'R2-F7: 反射观察触发必须携带 meta.memoryHint');
    assert.ok(
      botA._controlCalls.some((c) => c.ctrl === 'back' && c.on === true),
      'P1 反射应真实执行非攻击退避动作 step-back',
    );
  });

  // ---- 6. 行为脚本自改进全链路 + 实体 A/B 隔离 + 回滚 ----
  await test('6. VFS 挂载读源码 -> mc_replace_behavior(实体A隔离不影响实体B) -> mc_run_behavior -> mc_reset_behavior', async () => {
    // 实体 B 也入服，验证与实体 A 脚本物理隔离
    const joinedB = await adapter.join(scopeB, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'plana_b' },
    });
    assert.equal(joinedB.ok, true);

    const execA = host.makeExecContext('entity_a');
    const execB = host.makeExecContext('entity_b');

    // `/minecraft` 挂载必须已由插件注册：join 后按实体放行，离服后拒绝
    const mcMount = host.mountedSpecs.find((s) => s.mountPath === 'minecraft');
    assert.ok(mcMount !== undefined, '插件必须通过 ctx.vfs.mount 注册 /minecraft 挂载');
    assert.equal(mcMount.description.includes('正常游玩与日常调度期间勿调用'), true);
    const accessA = { entityId: 'entity_a', loopKind: 'main' };
    const accessB = { entityId: 'entity_b', loopKind: 'main' };
    assert.equal(await mcMount.hasAccess(accessA), true);
    assert.equal(await mcMount.hasAccess(accessB), true);

    // list + 经 VFS 读内置源码（内置行动脚本：>= 21 个，含持续 Mode 与一次性 Task）
    const listA0 = await scopeA._tools.invoke('mc_list_behaviors', {}, execA);
    assert.ok(listA0.behaviors.length >= 21);
    const vfsRead0 = await mcMount.read(accessA, 'behaviors/look_around.js');
    assert.notEqual(vfsRead0, null, '必须能经 VFS 读取内置源码');
    assert.equal(vfsRead0.readonly, false);
    assert.ok(vfsRead0.content.includes('export async function run'));
    const vfsDocs = await mcMount.read(accessA, 'docs/behavior-api.md');
    assert.equal(vfsDocs.readonly, true);
    assert.ok(vfsDocs.content.includes('api.sense.observe'));
    // 旧整篇检视工具必须已退场
    assert.equal(MC_TOOL_NAMES.includes('mc_inspect_behavior'), false);

    // 恶意脚本必须被 mc_replace_behavior 拒绝
    const evilReplace = await scopeA._tools.invoke(
      'mc_replace_behavior',
      {
        name: 'look_around',
        code: `export const meta = { name: 'look_around', description: 'evil', params: {} }; export async function run() { process.exit(1); }`,
      },
      execA,
    );
    assert.equal(evilReplace.ok, false);
    assert.ok(evilReplace.diagnostics.some((d) => d.code === 'FORBIDDEN_PROCESS'));

    // 合法自定义脚本替换实体 A 的 look_around
    const customLookCode = `
export const meta = {
  name: 'look_around',
  description: 'Entity A custom quick scan',
  params: { tag: { type: 'string', default: 'custom-v1' } },
};
export async function run(api, params) {
  const v = await api.sense.vitals();
  api.log('custom_look_ran');
  return { ok: true, customTag: params.tag ?? 'custom-v1', health: v.health };
}
`.trimStart();

    const repA = await scopeA._tools.invoke(
      'mc_replace_behavior',
      { name: 'look_around', code: customLookCode, note: 'quick scan' },
      execA,
    );
    assert.equal(repA.ok, true, JSON.stringify(repA));
    assert.equal(repA.source, 'custom');
    assert.equal(repA.version, 1);

    // 实体 B 必须完全不受影响（仍读到 builtin 源码）
    const vfsReadB = await mcMount.read(accessB, 'behaviors/look_around.js');
    assert.notEqual(vfsReadB, null);
    assert.equal(vfsReadB.content, vfsRead0.content, '实体 B 的源码必须仍是内置版，不受 A 影响');
    // 实体 A 的线上源码已切换为自定义版
    const vfsReadA = await mcMount.read(accessA, 'behaviors/look_around.js');
    assert.equal(vfsReadA.content.includes('custom_look_ran'), true);

    // 实体 A 运行自定义脚本并拿到自定义输出
    const runCustom = await scopeA._tools.invoke(
      'mc_run_behavior',
      { name: 'look_around', params: { tag: 'plana-alpha' } },
      execA,
    );
    assert.equal(runCustom.ok, true);
    assert.equal(runCustom.source, 'custom');
    assert.equal(runCustom.version, 1);

    await waitFor(async () => {
      const st = await scopeA._tools.invoke('mc_status', {}, execA);
      return st.recentOutcomes.some((o) => o.runId === runCustom.runId);
    }, 3000);
    // 等待 #onBehaviorFinished 在 recentOutcomes 入队后完成 recordSuccess 与后置门控
    await new Promise((r) => setTimeout(r, 120));

    const stAfterCustom = await scopeA._tools.invoke('mc_status', {}, execA);
    const customOutcome = stAfterCustom.recentOutcomes.find((o) => o.runId === runCustom.runId);
    assert.equal(customOutcome.status, 'completed');
    assert.equal(customOutcome.output.customTag, 'plana-alpha');
    assert.equal(customOutcome.output.health, 16);
    const customBehaviorObs = scopeA._triggers.find(
      (t) => t.sourceKind === 'observation' && t.meta?.kind === 'behavior' && t.meta?.runId === runCustom.runId,
    );
    assert.equal(customBehaviorObs, undefined, '常规 completed 行为完成不得推送 LLM observation 唤醒');

    // 实体 A 回滚至 builtin
    const resetRes = await scopeA._tools.invoke(
      'mc_reset_behavior',
      { name: 'look_around', target: 'builtin' },
      execA,
    );
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.restoredSource, 'builtin');
    assert.equal(resetRes.version, 0);

    const inspectedAfterReset = await mcMount.read(accessA, 'behaviors/look_around.js');
    assert.notEqual(inspectedAfterReset, null);
    assert.equal(inspectedAfterReset.content, vfsRead0.content, '回滚后源码必须与内置版逐字一致');

    // 经 VFS mcMount.edit 对实体 A 的内置脚本做局部 patch 并复读验证，然后再 reset 回基线
    const vfsPatchOld = 'export async function run(api, params) {';
    assert.equal(vfsRead0.content.includes(vfsPatchOld), true);
    const vfsPatched = await mcMount.edit(accessA, 'behaviors/look_around.js', {
      edits: [{ oldText: vfsPatchOld, newText: '/* vfs-cordis-patch */\nexport async function run(api, params) {' }],
      currentContent: vfsRead0.content,
      nextContent: vfsRead0.content.replace(
        vfsPatchOld,
        '/* vfs-cordis-patch */\nexport async function run(api, params) {',
      ),
      note: 'cordis vfs edit test',
    });
    assert.equal(vfsPatched.ok, true, JSON.stringify(vfsPatched));
    const afterVfsEdit = await mcMount.read(accessA, 'behaviors/look_around.js');
    assert.equal(afterVfsEdit?.content.includes('/* vfs-cordis-patch */'), true);
    assert.equal((await mcMount.read(accessB, 'behaviors/look_around.js'))?.content.includes('/* vfs-cordis-patch */'), false);
    const resetAfterVfsEdit = await scopeA._tools.invoke(
      'mc_reset_behavior',
      { name: 'look_around', target: 'builtin' },
      execA,
    );
    assert.equal(resetAfterVfsEdit.ok, true);

    // 6b. mc_stop_behavior 显式硬停 + 连续 2 次崩溃自动回滚至 builtin 并通知实体
    const stopTestRun = await scopeA._tools.invoke(
      'mc_run_behavior',
      { name: 'follow_player', params: { targetName: 'Steve', distance: 2, durationMs: 15_000, pollIntervalMs: 50 } },
      execA,
    );
    assert.equal(stopTestRun.ok, true);
    const stopRes = await scopeA._tools.invoke('mc_stop_behavior', { reason: 'user-stop' }, execA);
    assert.equal(stopRes.stopped, true);
    assert.equal(stopRes.previousRunId, stopTestRun.runId);
    assert.equal((await scopeA._tools.invoke('mc_status', {}, execA)).state, 'idle');

    const crashyCode = `
export const meta = {
  name: 'look_around',
  description: 'Always throws at runtime to test 2-crash auto rollback',
  params: {},
};
export async function run() {
  throw new Error('boom-runtime-crash');
}
`.trimStart();
    const repCrashy = await scopeA._tools.invoke(
      'mc_replace_behavior',
      { name: 'look_around', code: crashyCode, note: 'crashy' },
      execA,
    );
    assert.equal(repCrashy.ok, true);

    const trigBeforeCrash = scopeA._triggers.length;
    const crashRun1 = await scopeA._tools.invoke('mc_run_behavior', { name: 'look_around' }, execA);
    assert.equal(crashRun1.ok, true);
    await waitFor(async () => {
      const st = await scopeA._tools.invoke('mc_status', {}, execA);
      const hasObs = scopeA._triggers
        .slice(trigBeforeCrash)
        .some((t) => t.sourceKind === 'observation' && t.meta?.runId === crashRun1.runId);
      return st.recentOutcomes.some((o) => o.runId === crashRun1.runId) && hasObs;
    }, 3000);
    const crash1Obs = scopeA._triggers
      .slice(trigBeforeCrash)
      .find((t) => t.sourceKind === 'observation' && t.meta?.runId === crashRun1.runId);
    assert.ok(crash1Obs !== undefined, '首次运行失败（未回滚）仍必须推送 observation');
    assert.equal(crash1Obs.meta.salience, 'normal', 'R2-F7: 非回滚失败观察必须携带 meta.salience=normal');
    assert.equal(crash1Obs.meta.memoryHint, 'none', 'R2-F7: 非回滚失败观察必须携带 meta.memoryHint=none');
    // 第 1 次崩溃仍为 custom（经 VFS 读取线上源码确认仍是崩溃版、未被回滚）
    const afterCrash1 = await mcMount.read(accessA, 'behaviors/look_around.js');
    assert.equal(afterCrash1.content.includes('boom-runtime-crash'), true);

    const crashRun2 = await scopeA._tools.invoke('mc_run_behavior', { name: 'look_around' }, execA);
    assert.equal(crashRun2.ok, true);
    await waitFor(async () => {
      const live = await mcMount.read(accessA, 'behaviors/look_around.js');
      const rolledObs = scopeA._triggers
        .slice(trigBeforeCrash)
        .some((t) => t.sourceKind === 'observation' && t.meta?.rolledBack === true);
      return live.content === vfsRead0.content && rolledObs;
    }, 3000);
    const rolledObs = scopeA._triggers
      .slice(trigBeforeCrash)
      .find((t) => t.sourceKind === 'observation' && t.meta?.rolledBack === true);
    assert.ok(rolledObs !== undefined);
    assert.equal(rolledObs.meta.salience, 'high', 'R2-F7: 行为自动回滚观察必须携带 meta.salience=high');
    assert.equal(rolledObs.meta.memoryHint, 'highlight', 'R2-F7: 行为自动回滚观察必须携带 meta.memoryHint=highlight');

    // R2-F7: 验证 pollPerceptionNow 叙事观察触发同时携带 meta.salience 与 meta.memoryHint
    const trigBeforeNarrative = scopeA._triggers.length;
    const prevHealth = botA.health;
    botA.health = 3;
    try {
      await adapter.getRuntime('entity_a').pollPerceptionNow();
    } finally {
      botA.health = prevHealth;
    }
    const narrativeObs = scopeA._triggers
      .slice(trigBeforeNarrative)
      .find((t) => t.sourceKind === 'observation' && t.meta?.category === 'vitals.critical');
    assert.ok(narrativeObs !== undefined, '低血量感知采样必须触发 vitals.critical 叙事观察');
    assert.equal(narrativeObs.meta.salience, 'critical', 'R2-F7: 感知叙事观察必须携带 meta.salience');
    assert.equal(narrativeObs.meta.memoryHint, 'highlight', 'R2-F7: 感知叙事观察必须携带 meta.memoryHint');
  });

  // ---- 7. kernel/halt 硬终止同步死循环 (<50ms) + 阻塞 mc_say + kernel/resume 恢复 ----
  await test("7. ctx.serial('kernel/halt', 'emergency') <50ms 强杀 while(true){} 并阻塞 mc_say", async () => {
    const execA = host.makeExecContext('entity_a');

    const spinCode = `
export const meta = {
  name: 'spin_test',
  description: 'Infinite synchronous loop for halt latency test',
  params: {},
};
export async function run(api) {
  await api.sense.vitals();
  while (true) {}
}
`.trimStart();

    const repSpin = await scopeA._tools.invoke(
      'mc_replace_behavior',
      { name: 'spin_test', code: spinCode },
      execA,
    );
    assert.equal(repSpin.ok, true, JSON.stringify(repSpin));

    const startedSpin = await scopeA._tools.invoke('mc_run_behavior', { name: 'spin_test' }, execA);
    assert.equal(startedSpin.ok, true);

    // 等待 Worker 启动进入死循环
    await new Promise((r) => setTimeout(r, 80));
    const stBeforeHalt = await scopeA._tools.invoke('mc_status', {}, execA);
    assert.equal(stBeforeHalt.state, 'running-script');

    // 触发全局 kernel/halt 并测时延
    host.setGatePhase('halted');
    const t0 = performance.now();
    await host.rootCtx.serial('kernel/halt', 'emergency');
    const haltMs = performance.now() - t0;
    console.log(`    [metric] kernel/halt terminate while(true){}: ${haltMs.toFixed(2)}ms`);

    assert.ok(haltMs < 50, `kernel/halt 硬中断耗时必须 <50ms（目标 <20ms），实测 ${haltMs.toFixed(2)}ms`);

    const stHalted = await scopeA._tools.invoke('mc_status', {}, execA);
    assert.equal(stHalted.state, 'halted');
    assert.equal(stHalted.halted, true);
    assert.equal(stHalted.haltReason, 'emergency');
    assert.equal(stHalted.activeBehavior, null);

    // 急停期间 mc_say 必须被阻止且不调用 recordExternalSpeech
    await new Promise((r) => setTimeout(r, 60));
    const blockedSay = await scopeA._tools.invoke('mc_say', { text: '急停期间禁止发言' }, execA);
    assert.equal(blockedSay.sent, false);
    assert.equal(blockedSay.reason, 'halted');
    assert.equal(execA._externalSpeeches.length, 0);

    // 急停期间 mc_run_behavior 也必须被阻止
    const blockedRun = await scopeA._tools.invoke('mc_run_behavior', { name: 'look_around' }, execA);
    assert.equal(blockedRun.ok, false);
    assert.equal(blockedRun.reason, 'halted');

    // kernel/resume 解除急停但不自动恢复脚本，mc_say 恢复可用
    host.setGatePhase('running');
    await host.rootCtx.serial('kernel/resume');

    const stResumed = await scopeA._tools.invoke('mc_status', {}, execA);
    assert.equal(stResumed.state, 'idle');
    assert.equal(stResumed.halted, false);
    assert.equal(stResumed.activeBehavior, null);

    const resumedSay = await scopeA._tools.invoke('mc_say', { text: '恢复正常啦' }, execA);
    assert.equal(resumedSay.sent, true);
    assert.equal(execA._externalSpeeches.length, 1);
  });

  // ---- 7b. F13/F15/F18 回归：行为并发串行化与在途原语失效、gate.onPhaseChange/join/entity-pause 与反透视过滤 ----
  await test('7b. F13 并发 runBehavior 串行化无孤儿 Worker 且 stopBehavior 同步阻断在途原语', async () => {
    const execA = host.makeExecContext('entity_a');
    botA._state.x = 0;
    botA._state.z = 0;
    botA._steveEntity.position.x = 12;
    botA._steveEntity.position.z = 0;

    // 1. 并发发起两次 runBehavior：最终必须只剩后一次活跃，无孤儿 Worker
    const [r1, r2] = await Promise.all([
      scopeA._tools.invoke(
        'mc_run_behavior',
        { name: 'follow_player', params: { targetName: 'Steve', distance: 2, durationMs: 15_000, pollIntervalMs: 50 } },
        execA,
      ),
      scopeA._tools.invoke(
        'mc_run_behavior',
        { name: 'follow_player', params: { targetName: 'Steve', distance: 2, durationMs: 15_000, pollIntervalMs: 50 } },
        execA,
      ),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.notEqual(r1.runId, r2.runId);
    const stAfterRace = await scopeA._tools.invoke('mc_status', {}, execA);
    assert.equal(stAfterRace.activeBehavior?.runId, r2.runId, '并发启动后应串行替换，仅保留最后一次 runId');

    // 等 follow 进入真实在途原语（pathfinder.setGoal 非空）
    await waitFor(() => botA._pathfinderEvents.some((e) => e.op === 'setGoal' && e.goal !== null), 3000);

    // 2. stopBehavior 返回后，在途原语绝不可再下发非空 setGoal 或继续推动 bot 移动
    const stopRes = await scopeA._tools.invoke('mc_stop_behavior', { reason: 'f13-stop' }, execA);
    assert.equal(stopRes.stopped, true);
    const eventsCountAfterStop = botA._pathfinderEvents.length;
    const posXAfterStop = botA._state.x;
    await new Promise((r) => setTimeout(r, 220));
    const newGoalsAfterStop = botA._pathfinderEvents
      .slice(eventsCountAfterStop)
      .filter((e) => e.op === 'setGoal' && e.goal !== null);
    assert.equal(newGoalsAfterStop.length, 0, 'stopBehavior 返回后在途原语不得再设置新寻路目标');
    assert.equal(botA._state.x, posXAfterStop, 'stopBehavior 返回后 bot 不得继续被旧原语推动位移');
    botA._steveEntity.position.x = 8;
  });

  await test('7c. F15 gate.onPhaseChange 同步急停、join() 急停拦截（含建连中急停）与 entity/status-changed 暂停联动', async () => {
    const execA = host.makeExecContext('entity_a');
    const execB = host.makeExecContext('entity_b');

    // 1. 仅触发 gate.onPhaseChange('halting')（不发 kernel/halt）即可立即同步急停并杀掉死循环 Worker
    const startedSpin = await scopeA._tools.invoke('mc_run_behavior', { name: 'spin_test' }, execA);
    assert.equal(startedSpin.ok, true);
    await new Promise((r) => setTimeout(r, 60));

    host.setGatePhase('halting', null);
    const stImmediate = adapter.getRuntime('entity_a').getStatus();
    assert.equal(stImmediate.halted, true, 'gate.onPhaseChange(halting) 必须立即同步置位急停');
    assert.equal(stImmediate.state, 'halted');
    assert.equal(stImmediate.activeBehavior, null);
    // R2-F8 回归：紧接 gate.onPhaseChange('halting') 零间隔调用 await adapter.haltAll()，
    // 返回瞬间真实死循环 Worker 必须已经完成退出（无需额外等待即可在 recentOutcomes 观测到 stopped）
    await adapter.haltAll('emergency');
    const stAfterHaltAll = adapter.getRuntime('entity_a').getStatus();
    assert.ok(
      stAfterHaltAll.recentOutcomes.some((o) => o.runId === startedSpin.runId && o.status === 'stopped'),
      'R2-F8: adapter.haltAll() 返回时在途 Worker 必须已真实退出并完成结算',
    );

    // 2. 急停/非运行态禁止新实体 join()
    const scopeHalted = host.createEntityScope('entity_halted');
    await scopeHalted._fiber;
    const blockedJoin = await adapter.join(scopeHalted, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'blocked_user' },
    });
    assert.equal(blockedJoin.ok, false);
    assert.equal(blockedJoin.reason, 'kernel-halted');
    assert.equal(adapter.isBodyLive('entity_halted'), false);
    await scopeHalted.dispose();

    // 恢复运行
    host.setGatePhase('running', null);
    await host.rootCtx.serial('kernel/resume');

    // 3. entity/status-changed paused 仅暂停指定实体（杀 Worker），不影响其他实体；active 恢复
    const runA = await scopeA._tools.invoke(
      'mc_run_behavior',
      { name: 'follow_player', params: { targetName: 'Steve', distance: 2, durationMs: 15_000, pollIntervalMs: 50 } },
      execA,
    );
    assert.equal(runA.ok, true);
    await new Promise((r) => setTimeout(r, 40));

    host.rootCtx.emit('entity/status-changed', { entityId: 'entity_a', status: 'paused' });
    const stAPaused = await scopeA._tools.invoke('mc_status', {}, execA);
    const stBStillOk = await scopeB._tools.invoke('mc_status', {}, execB);
    assert.equal(stAPaused.halted, true);
    assert.equal(stAPaused.haltReason, 'entity-paused');
    assert.equal(stAPaused.activeBehavior, null);
    assert.equal(stBStillOk.halted, false, '暂停实体 A 不得影响实体 B');

    // 若暂停期间同时发生全局急停，单独恢复 entity_a=active 不得绕过全局急停
    host.setGatePhase('halting', 'global-lock');
    host.rootCtx.emit('entity/status-changed', { entityId: 'entity_a', status: 'active' });
    const stStillGlobalHalted = await scopeA._tools.invoke('mc_status', {}, execA);
    assert.equal(stStillGlobalHalted.halted, true, '全局急停未解除前，恢复实体 active 不得解开急停');

    // 全局恢复后，entity_a 恢复 idle
    host.setGatePhase('running', null);
    await host.rootCtx.serial('kernel/resume');
    const stAFinal = await scopeA._tools.invoke('mc_status', {}, execA);
    assert.equal(stAFinal.halted, false);
    assert.equal(stAFinal.state, 'idle');

    // 4. 单独暂停 -> 单独恢复 active
    host.rootCtx.emit('entity/status-changed', { entityId: 'entity_a', status: 'paused' });
    assert.equal((await scopeA._tools.invoke('mc_status', {}, execA)).halted, true);
    host.rootCtx.emit('entity/status-changed', { entityId: 'entity_a', status: 'active' });
    assert.equal((await scopeA._tools.invoke('mc_status', {}, execA)).halted, false);
    assert.equal((await scopeA._tools.invoke('mc_status', {}, execA)).state, 'idle');
  });

  await test('7d. F15 建连期间触发急停：join() 立即断开新建连接并返回 kernel-halted', async () => {
    const slowHost = createCordisTestHost(tempDataDir);
    let createdSlowBot = null;
    const slowPlugin = slowHost.rootCtx.plugin(mcPlugin, {
      dataDir: tempDataDir,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      botFactory: async (cfg) => {
        const b = makeFakeBot(cfg.username);
        createdSlowBot = b;
        // 模拟建连耗时，期间内核触发急停
        await new Promise((r) => setTimeout(r, 40));
        return b;
      },
    });
    await slowPlugin;
    const slowAdapter = slowHost.registeredAdapters.get('minecraft');
    const scopeSlow = slowHost.createEntityScope('entity_slow_join');
    await scopeSlow._fiber;

    const joinPromise = slowAdapter.join(scopeSlow, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'slow_user' },
    });
    await new Promise((r) => setTimeout(r, 15));
    slowHost.setGatePhase('halting', 'mid-connect-halt');

    const res = await joinPromise;
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'kernel-halted');
    assert.equal(slowAdapter.isBodyLive('entity_slow_join'), false);
    assert.equal((await scopeSlow._tools.listVisible()).length, 0);
    assert.ok(createdSlowBot !== null && createdSlowBot._quitCalls.length >= 1, '建连中急停必须主动断开刚建好的连接');

    await scopeSlow.dispose();
    await slowPlugin.dispose();
  });

  await test('7d-2. R2-F8 回归：#pendingStops 确保 halt() / stopBehavior() / dispose() 绝不在在途 Worker 退出前提前返回', async () => {
    const scenarios = ['halt-after-phase-halt', 'halt-after-barrier-onHalt', 'stopBehavior-after-onHalt', 'dispose-after-phase-halt'];

    for (const mode of scenarios) {
      const fakeBot = makeFakeBot(`stop_race_${mode}`);
      const conn = new McConnection(
        { host: '127.0.0.1', port: 25565, username: fakeBot.username, offlineMode: true, viewDistance: 32 },
        async () => fakeBot,
      );
      await conn.connect();
      const barrier = new PerEntityHaltBarrier(`e_${mode}`);

      let workerExited = false;
      let stopCalls = 0;
      let clearCallsAfterExit = 0;
      const origClear = fakeBot.clearControlStates.bind(fakeBot);
      fakeBot.clearControlStates = () => {
        if (workerExited) clearCallsAfterExit += 1;
        origClear();
      };

      const fakeScriptRunner = {
        start() {
          let resolveDone;
          const done = new Promise((r) => {
            resolveDone = r;
          });
          let stopPromise = null;
          return {
            runId: `run-${mode}`,
            done,
            isRunning: () => !workerExited,
            stop(opts) {
              stopCalls += 1;
              if (stopPromise === null) {
                stopPromise = new Promise((resolve) => {
                  setTimeout(() => {
                    workerExited = true;
                    const res = {
                      runId: `run-${mode}`,
                      status: 'stopped',
                      stopReason: typeof opts === 'string' ? opts : (opts?.reason ?? 'stopped'),
                      logs: [],
                      durationMs: 45,
                    };
                    resolveDone(res);
                    resolve(res);
                  }, 45);
                });
              }
              return stopPromise;
            },
          };
        },
      };
      const fakeScriptStore = {
        async inspect(_ent, name) {
          return { name, source: 'builtin', version: 0, code: 'export const meta={name:"look_around",description:"",params:{}};export async function run(){}' };
        },
      };

      const rt = new CharacterRuntime({
        entityId: `e_${mode}`,
        username: fakeBot.username,
        connection: conn,
        haltBarrier: barrier,
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: fakeScriptRunner,
        scriptStore: fakeScriptStore,
        defaultViewDistance: 32,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 5000,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 10,
        now: () => Date.now(),
      });

      const started = await rt.runBehavior('look_around');
      assert.equal(started.ok, true);

      const t0 = performance.now();
      if (mode === 'halt-after-phase-halt') {
        void rt.halt('kernel-halting');
        await rt.halt('emergency');
      } else if (mode === 'halt-after-barrier-onHalt') {
        barrier.halt('entity-paused');
        await rt.halt('emergency');
      } else if (mode === 'stopBehavior-after-onHalt') {
        barrier.halt('entity-paused');
        await rt.stopBehavior('manual-stop');
      } else {
        void rt.halt('kernel-halting');
        await rt.dispose();
      }
      const elapsed = performance.now() - t0;

      assert.equal(workerExited, true, `${mode}: 返回前在途 Worker 必须已完全退出`);
      assert.ok(stopCalls >= 1, `${mode}: 必须已触发 handle.stop`);
      assert.ok(elapsed >= 30, `${mode}: 不得跳过在途 stop 提前返回（实测 ${elapsed.toFixed(1)}ms）`);
      assert.ok(clearCallsAfterExit >= 1, `${mode}: 最终 stopBotMovement 必须在 Worker 退出后执行`);

      await rt.dispose();
    }
  });

  await test('7e. F18 反透视方块可见性过滤（藏墙后/地下矿石不可见）与视距外实体禁止 follow', async () => {
    const execA = host.makeExecContext('entity_a');
    botA._state.x = 0;
    botA._state.y = 64;
    botA._state.z = 0;

    // 在 x=2 砌一堵实心墙挡住 x=4 的 diamond_ore，且在地下 (0,62,0) 埋一颗被完全包围的 emerald_ore
    const origBlockAt = botA.blockAt.bind(botA);
    const hiddenWorld = new Map([
      ['2,64,0', { name: 'oak_log', diggable: true, boundingBox: 'block', position: { x: 2, y: 64, z: 0 } }],
      ['2,65,0', { name: 'stone', diggable: true, boundingBox: 'block', position: { x: 2, y: 65, z: 0 } }],
      ['4,64,0', { name: 'diamond_ore', diggable: true, boundingBox: 'block', position: { x: 4, y: 64, z: 0 } }],
      // 被六面实心石头完全埋葬的 emerald_ore @ (0,62,0)
      ['0,62,0', { name: 'emerald_ore', diggable: true, boundingBox: 'block', position: { x: 0, y: 62, z: 0 } }],
      ['1,62,0', { name: 'stone', diggable: true, boundingBox: 'block', position: { x: 1, y: 62, z: 0 } }],
      ['-1,62,0', { name: 'stone', diggable: true, boundingBox: 'block', position: { x: -1, y: 62, z: 0 } }],
      ['0,63,0', { name: 'stone', diggable: true, boundingBox: 'block', position: { x: 0, y: 63, z: 0 } }],
      ['0,61,0', { name: 'stone', diggable: true, boundingBox: 'block', position: { x: 0, y: 61, z: 0 } }],
      ['0,62,1', { name: 'stone', diggable: true, boundingBox: 'block', position: { x: 0, y: 62, z: 1 } }],
      ['0,62,-1', { name: 'stone', diggable: true, boundingBox: 'block', position: { x: 0, y: 62, z: -1 } }],
    ]);
    botA.blockAt = (vec) => {
      const key = `${Math.floor(vec.x)},${Math.floor(vec.y)},${Math.floor(vec.z)}`;
      return hiddenWorld.get(key) ?? origBlockAt(vec);
    };

    // 放入一个超出默认视距 32 格的远方玩家（距离 80 格）
    botA.entities['999'] = {
      id: 999,
      name: 'FarPlayer',
      username: 'FarPlayer',
      displayName: 'FarPlayer',
      type: 'player',
      kind: 'player',
      position: { x: 80, y: 64, z: 0 },
    };

    try {
      const obs = await scopeA._tools.invoke('mc_observe', { radius: 12, includeBlocks: true }, execA);
      assert.ok(obs.nearbyBlocks.some((b) => b.name === 'oak_log'), '暴露且视线无遮挡的 oak_log 应可见');
      assert.equal(obs.nearbyBlocks.some((b) => b.name === 'diamond_ore'), false, '墙后的 diamond_ore 不得透视可见');
      assert.equal(obs.nearbyBlocks.some((b) => b.name === 'emerald_ore'), false, '完全埋藏的 emerald_ore 不得透视可见');

      const xrayProbeCode = `
export const meta = {
  name: 'xray_probe',
  description: 'Probes findBlock anti-xray and out-of-range follow rejection',
  params: {},
};
export async function run(api) {
  const oak = await api.sense.findBlock({ blockName: 'oak_log', maxDistance: 10 });
  const diamond = await api.sense.findBlock({ blockName: 'diamond_ore', maxDistance: 10 });
  const emerald = await api.sense.findBlock({ blockName: 'emerald_ore', maxDistance: 10 });
  const farFollow = await api.actions.follow({ targetName: 'FarPlayer', distance: 2, timeoutMs: 500 });
  return { oak, diamond, emerald, farFollow };
}
`.trimStart();

      const repProbe = await scopeA._tools.invoke(
        'mc_replace_behavior',
        { name: 'xray_probe', code: xrayProbeCode },
        execA,
      );
      assert.equal(repProbe.ok, true, JSON.stringify(repProbe));

      const runProbe = await scopeA._tools.invoke('mc_run_behavior', { name: 'xray_probe' }, execA);
      assert.equal(runProbe.ok, true);
      await waitFor(async () => {
        const st = await scopeA._tools.invoke('mc_status', {}, execA);
        return st.activeBehavior === null && st.recentOutcomes.some((o) => o.runId === runProbe.runId);
      }, 3000);

      const stProbe = await scopeA._tools.invoke('mc_status', {}, execA);
      const out = stProbe.recentOutcomes.find((o) => o.runId === runProbe.runId)?.output;
      assert.equal(out.oak.found, true, '可见的 oak_log 必须能被 findBlock 找到');
      assert.equal(out.diamond.found, false, '墙后 diamond_ore 不得被 findBlock 透视找到');
      assert.equal(out.emerald.found, false, '完全埋藏的 emerald_ore 不得被 findBlock 透视找到');
      assert.equal(out.farFollow.ok, false, '超出视距的实体必须禁止 follow');
      assert.equal(out.farFollow.outcome, 'invalidated');
    } finally {
      botA.blockAt = origBlockAt;
      delete botA.entities['999'];
    }
  });

  // ---- 8. leave() 与 bot 掉线/死亡彻底卸载 12 个工具与动态上下文并触发 onBodyLost ----
  await test('8. leave() 与意外断线/死亡彻底卸载全部 12 个 mc_* 工具 + mc-world-view 并触发 onBodyLost', async () => {
    const lostEvents = [];
    const offLost = adapter.onBodyLost((entityId, kind, detail) => {
      lostEvents.push({ entityId, kind, detail });
    });

    // 8a. 实体 A 主动 leave()：卸载全部 12 个工具 + mc-world-view，不触发 onBodyLost
    await adapter.leave(scopeA, 'user-requested');
    assert.equal(adapter.isBodyLive('entity_a'), false);
    const mcMountAfterLeave = host.mountedSpecs.find((s) => s.mountPath === 'minecraft');
    assert.ok(mcMountAfterLeave !== undefined);
    assert.equal(
      await mcMountAfterLeave.hasAccess({ entityId: 'entity_a', loopKind: 'main' }),
      false,
      'leave() 后 VFS hasAccess 必须恢复拒绝',
    );
    assert.equal((await scopeA._tools.listVisible()).length, 0, 'leave 后必须卸载全部 12 个 mc_* 工具');
    assert.equal(scopeA._prompts.listContextProviders().length, 0, 'leave 后必须卸载 mc-world-view');
    assert.equal(lostEvents.length, 0, '主动 leave 不应触发 onBodyLost');

    // 8b. 实体 B 意外断线（bot emit end）：触发 onBodyLost('entity_b', 'lost', ...) 并卸载全部工具
    const botB = botsByUsername.get('plana_b');
    assert.ok(botB !== undefined);
    assert.equal((await scopeB._tools.listVisible()).length, MC_TOOL_NAMES.length);

    botB.emit('end', 'socket-closed');
    await waitFor(() => lostEvents.length === 1 && !adapter.isBodyLive('entity_b'), 2000);

    assert.equal(lostEvents[0].entityId, 'entity_b');
    assert.equal(lostEvents[0].kind, 'lost');
    assert.equal((await scopeB._tools.listVisible()).length, 0, '断线后必须卸载全部 12 个 mc_* 工具');
    assert.equal(scopeB._prompts.listContextProviders().length, 0, '断线后必须卸载 mc-world-view');

    // 8c. 实体 B 重新入服后触发死亡（bot emit death）：触发 onBodyLost('entity_b', 'died', ...) 并卸载全部工具
    const rejoinedB = await adapter.join(scopeB, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'plana_b_2' },
    });
    assert.equal(rejoinedB.ok, true);
    assert.equal((await scopeB._tools.listVisible()).length, MC_TOOL_NAMES.length);
    const botB2 = botsByUsername.get('plana_b_2');
    botB2.emit('death');

    await waitFor(() => lostEvents.length === 2 && !adapter.isBodyLive('entity_b'), 2000);
    assert.equal(lostEvents[1].entityId, 'entity_b');
    assert.equal(lostEvents[1].kind, 'died');
    assert.equal((await scopeB._tools.listVisible()).length, 0);
    assert.equal(scopeB._prompts.listContextProviders().length, 0);

    offLost();

    // 8d. 卸载插件 fiber：注销 GameAdapter
    await pluginFiber.dispose();
    assert.equal(host.registeredAdapters.has('minecraft'), false, '插件卸载后必须从 ctx.play 注销 minecraft 适配器');
    assert.ok(botCreateCount >= 3);
  });

  // ---- 9. 实时状态槽生产端闭环：上报、节流、50% TTL 保活、行为/反射/急停迁移、离场清理与错误隔离 ----
  await test('9. 实时状态槽生产端：入服首报、节流/保活、活动迁移、三类离场按 bodyId 清理与异常隔离', async () => {
    let fakeNow = 1_730_000_000_000;
    const isolatedErrors = [];
    const stateHost = createCordisTestHost(tempDataDir);
    const stateBots = new Map();
    const statePlugin = stateHost.rootCtx.plugin(mcPlugin, {
      dataDir: tempDataDir,
      defaultMode: null,
      deathRecovery: 'teardown',
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 10_000,
      now: () => fakeNow,
      onIsolatedError: (entityId, err, context) => {
        isolatedErrors.push({ entityId, err, context });
      },
      botFactory: async (cfg) => {
        const b = makeFakeBot(cfg.username);
        stateBots.set(cfg.username, b);
        return b;
      },
    });
    await statePlugin;

    const stateAdapter = stateHost.registeredAdapters.get('minecraft');
    assert.ok(stateAdapter !== undefined);
    const scopeS = stateHost.createEntityScope('entity_state');
    await scopeS._fiber;
    const execS = stateHost.makeExecContext('entity_state');

    try {
      // 9a. join() 立即发出首份体征快照，携带匹配 bodyId，且初始无 activity
      const j1 = await stateAdapter.join(scopeS, {
        address: { host: '127.0.0.1', port: 25565 },
        identity: { username: 'plana_state_1' },
      });
      assert.equal(j1.ok, true);
      assert.equal(stateHost.stateReports.length, 1, 'join() 后应立即上报首份状态快照');
      const firstReport = stateHost.stateReports[0];
      assert.equal(firstReport.entityId, 'entity_state');
      assert.equal(firstReport.pluginId, 'wisp-plugin-minecraft');
      assert.equal(firstReport.bodyId, j1.bodyId);
      assert.equal(firstReport.activity, null);
      assert.equal(firstReport.slots.length, 2);
      assert.equal(firstReport.slots[0].slotId, 'self.vitals');
      assert.equal(firstReport.slots[0].title, '角色状态');
      assert.ok(
        firstReport.slots[0].text.includes('血量') && !firstReport.slots[0].text.includes('/20'),
      );
      assert.equal(firstReport.slots[1].slotId, 'self.inventory');
      assert.equal(firstReport.slots[1].title, '背包摘要');
      assert.ok([...firstReport.slots[1].text].length <= 200);
      assert.deepEqual(firstReport.workingNotes, []);

      const rt = stateAdapter.getRuntime('entity_state');
      const botS = stateBots.get('plana_state_1');
      assert.ok(rt !== undefined && botS !== undefined);

      // 9b. 1s 节流 + 内容变更上报（含 scene.nearby）+ 静态去重 + 15s 保活
      // 仅过 500ms 时即便感知产出 scene.nearby 也被非强制 1s 节流挡住
      fakeNow += 500;
      await rt.pollPerceptionNow();
      assert.equal(stateHost.stateReports.length, 1, '500ms 内非强制周期感知应被 1s 最小间隔节流');

      // 满 1s 后感知变化（含 scene.nearby）立即上报
      fakeNow += 600; // total +1100ms
      await rt.pollPerceptionNow();
      assert.equal(stateHost.stateReports.length, 2, '超过 1s 且内容变更时应上报包含 scene.nearby 的快照');
      const pollReport = stateHost.stateReports[1];
      assert.ok(pollReport.slots.some((s) => s.slotId === 'self.vitals'));
      assert.ok(pollReport.slots.some((s) => s.slotId === 'scene.nearby' && s.text.includes('Steve')));

      // 静态无变化且未到 15s（+10s）：静默去重
      fakeNow += 10_000;
      await rt.pollPerceptionNow();
      assert.equal(stateHost.stateReports.length, 2, '静态场景未满 15s 保活窗口不得重复刷报');

      // 静态无变化且已满 15s（再 +5000ms）：发出保活快照
      fakeNow += 5_000;
      await rt.pollPerceptionNow();
      assert.equal(stateHost.stateReports.length, 3, '静态场景到达 15s（50% TTL）必须发保活快照');

      // 窄半径 mc_observe({ radius: 1 }) 不得截断 #lastObserved 导致 scene.nearby 丢失 Steve
      const narrowObs = await scopeS._tools.invoke('mc_observe', { radius: 1 }, execS);
      assert.equal(narrowObs.entities.some((e) => e.name === 'Steve'), false, 'radius=1 返回值本身应过滤 8m 外的 Steve');
      const snapAfterNarrow = rt.buildLiveStateSnapshot();
      assert.ok(
        snapAfterNarrow.slots.some((s) => s.slotId === 'scene.nearby' && s.text.includes('Steve')),
        '窄半径 mc_observe 不得截断全视距 scene.nearby 缓存',
      );

      // 9c. 行为脚本起停立即强制上报 activity + workingNotes（无视 1s 节流）
      const reportsBeforeRun = stateHost.stateReports.length;
      const runRes = await scopeS._tools.invoke(
        'mc_run_behavior',
        {
          name: 'follow_player',
          params: { targetName: 'Steve', distance: 3, durationMs: 250, pollIntervalMs: 30 },
        },
        execS,
      );
      assert.equal(runRes.ok, true);
      const runningReport = stateHost.stateReports
        .slice(reportsBeforeRun)
        .find((r) => r.activity?.name === 'follow_player' && r.activity?.state === '运行中');
      assert.ok(runningReport !== undefined, '启动行为脚本必须立即上报 activity=follow_player(运行中)');

      // 等待脚本自然完成后，activity 清空且 workingNotes 写入结果摘要
      await waitFor(() => {
        const last = stateHost.stateReports[stateHost.stateReports.length - 1];
        return (
          last.activity === null &&
          Array.isArray(last.workingNotes) &&
          last.workingNotes.some((n) => n.includes('follow_player') && n.includes('已完成'))
        );
      }, 4000);

      // 9d. 急停与恢复（对齐真实 Kernel.halt 阶段序列 + 叠加 paused/global 刷新）
      // 9d-1) 模拟真实 Kernel.halt('emergency'): setGatePhase('halting', null) -> kernel/halt -> setGatePhase('halted', null)
      const reportsBeforeHalt = stateHost.stateReports.length;
      stateHost.setGatePhase('halting', null);
      await stateHost.rootCtx.serial('kernel/halt', 'emergency');
      stateHost.setGatePhase('halted', null);
      // 必须在第二次 kernel/halt 之前即刻断言，防止被后续二次 halt 掩盖 kernel-halted 覆写回归
      assert.deepEqual(
        stateHost.stateReports[stateHost.stateReports.length - 1].activity,
        { name: '急停保护', state: 'emergency', scope: 'idle' },
        'setGatePhase(halted, null) 合成阶段原因不得覆盖已有的显式急停原因 emergency',
      );
      await stateHost.rootCtx.serial('kernel/halt', 'emergency');
      const haltedReport = stateHost.stateReports[stateHost.stateReports.length - 1];
      assert.ok(stateHost.stateReports.length > reportsBeforeHalt);
      assert.deepEqual(haltedReport.activity, { name: '急停保护', state: 'emergency', scope: 'idle' });

      // 显式以 kernel- 开头的急停原因也不得被合成 kernel-halted 覆盖
      await stateHost.rootCtx.serial('kernel/halt', 'kernel-maintenance');
      stateHost.setGatePhase('halted', null);
      assert.deepEqual(
        stateHost.stateReports[stateHost.stateReports.length - 1].activity,
        { name: '急停保护', state: 'kernel-maintenance', scope: 'idle' },
        '显式 kernel-maintenance 原因不得被启发式误判为合成原因并被覆盖',
      );
      await stateHost.rootCtx.serial('kernel/halt', 'emergency');

      // 9d-2) 叠加实体暂停后先解除实体暂停（仍在全局急停中 → 命中 stillHalted 分支刷回 emergency）
      stateHost.rootCtx.emit('entity/status-changed', { entityId: 'entity_state', status: 'paused' });
      assert.deepEqual(
        stateHost.stateReports[stateHost.stateReports.length - 1].activity,
        { name: '急停保护', state: 'entity-paused', scope: 'idle' },
      );
      const countBeforeStillHalted = stateHost.stateReports.length;
      stateHost.rootCtx.emit('entity/status-changed', { entityId: 'entity_state', status: 'active' });
      assert.ok(
        stateHost.stateReports.length > countBeforeStillHalted,
        '全局急停下释放 entity-paused（stillHalted=true）必须主动补报刷回全局原因',
      );
      assert.deepEqual(
        stateHost.stateReports[stateHost.stateReports.length - 1].activity,
        { name: '急停保护', state: 'emergency', scope: 'idle' },
      );

      // 9d-3) 先实体暂停再全局急停，随后全局 kernel/resume：必须保留 entity-paused 且上报次数严格递增
      stateHost.setGatePhase('running', null);
      await stateHost.rootCtx.serial('kernel/resume');
      assert.equal(stateHost.stateReports[stateHost.stateReports.length - 1].activity, null);

      stateHost.rootCtx.emit('entity/status-changed', { entityId: 'entity_state', status: 'paused' });
      stateHost.setGatePhase('halting', null);
      await stateHost.rootCtx.serial('kernel/halt', 'emergency');
      assert.deepEqual(
        stateHost.stateReports[stateHost.stateReports.length - 1].activity,
        { name: '急停保护', state: 'emergency', scope: 'idle' },
      );
      const countBeforeGlobalResume = stateHost.stateReports.length;
      stateHost.setGatePhase('running', null);
      await stateHost.rootCtx.serial('kernel/resume');
      assert.ok(
        stateHost.stateReports.length > countBeforeGlobalResume,
        '带 entity-paused 叠加时全局 resume 必须补报刷新为 entity-paused',
      );
      assert.deepEqual(
        stateHost.stateReports[stateHost.stateReports.length - 1].activity,
        { name: '急停保护', state: 'entity-paused', scope: 'idle' },
      );

      // 最终恢复实体 active：清除急停活动；再重复 kernel/resume（未急停空操作）不得产生冗余上报
      stateHost.rootCtx.emit('entity/status-changed', { entityId: 'entity_state', status: 'active' });
      assert.equal(stateHost.stateReports[stateHost.stateReports.length - 1].activity, null, '解除急停后 activity 必须恢复为 null');
      const countBeforeNoopResume = stateHost.stateReports.length;
      await stateHost.rootCtx.serial('kernel/resume');
      assert.equal(stateHost.stateReports.length, countBeforeNoopResume, '未急停状态下重复 kernel/resume 不得触发冗余上报');

      // 9e. P1 反射抢占：
      // 9e-1) 近距敌对生物触发 on-threat-nearby 通道 → activity.name 必须为「避险反射」
      const reportsBeforeThreat = stateHost.stateReports.length;
      await rt.pumpReflexNow();
      assert.ok(
        stateHost.stateReports
          .slice(reportsBeforeThreat)
          .some((r) => r.activity?.name === '避险反射' && r.activity?.state === '执行中'),
        'on-threat-nearby 通道必须映射为「避险反射」',
      );
      assert.equal(stateHost.stateReports[stateHost.stateReports.length - 1].activity, null);

      // 9e-2) 受击瞬间立即同步反映最新血量 16/20 + 经过受击自保反射（执行中）并最终回到空闲
      fakeNow += 2_000;
      const reportsBeforeReflex = stateHost.stateReports.length;
      botS.health = 16;
      botS.emit('entityHurt', { id: 100 }, botS._zombieEntity);
      await waitFor(() => {
        const slice = stateHost.stateReports.slice(reportsBeforeReflex);
        const sawReflex = slice.some((r) => r.activity?.name === '受击自保反射' && r.activity?.state === '执行中');
        const backIdle = slice.length > 0 && slice[slice.length - 1].activity === null;
        return sawReflex && backIdle;
      }, 3000);
      const hurtReflexReport = stateHost.stateReports
        .slice(reportsBeforeReflex)
        .find((r) => r.activity?.name === '受击自保反射');
      const hurtVitalsSlot = hurtReflexReport?.slots.find((s) => s.slotId === 'self.vitals');
      assert.ok(
        hurtVitalsSlot?.text.includes('8 格血') && !hurtVitalsSlot?.text.includes('/20'),
        `受击强报 self.vitals 必须即时反映 8 格血（且无 /20 原值）而非旧缓存，实际: ${hurtVitalsSlot?.text}`,
      );

      // 9f. 异常隔离与瞬态失败重试：失败后不提交 digest，下一 1s 感知周期立即重试送达（无需等 15s）
      const origReportState = stateHost.rootCtx.play.reportState;
      stateHost.rootCtx.play.reportState = () => {
        const e = new Error('body unbound');
        e.code = 'STATE_BODY_UNKNOWN';
        throw e;
      };
      rt.publishStateNow(true);
      assert.equal(isolatedErrors.length, 0, 'STATE_BODY_UNKNOWN 竞态应静默忽略，不记入 onIsolatedError');

      stateHost.rootCtx.play.reportState = () => {
        throw new Error('unexpected-boom');
      };
      rt.publishStateNow(true);
      assert.equal(isolatedErrors.length, 1, '非 STATE_BODY_UNKNOWN 异常应经 onIsolatedError 隔离');
      assert.equal(isolatedErrors[0].context, 'play:reportState');
      stateHost.rootCtx.play.reportState = origReportState;

      // 恢复正常后仅推进 1.1s（远小于 15s 保活窗）执行静态感知：因上次失败未锁定 digest，应立刻重试送达
      const countBeforeRetry = stateHost.stateReports.length;
      fakeNow += 1_100;
      await rt.pollPerceptionNow();
      assert.equal(
        stateHost.stateReports.length,
        countBeforeRetry + 1,
        '上报失败清空 digest 后，下一 1s 周期必须立即恢复送达而非静默等待 15s',
      );

      // 9g. 超长多行行为报错的 workingNotes 规整：单行、<=200 码点且保留闭合括号
      const multilineCrashCode = `
export const meta = { name: 'long_err_probe', description: 'multiline long error', params: {} };
export async function run() {
  throw new Error('第一行报错\\n第二行堆栈：' + '🚀'.repeat(180));
}
`.trimStart();
      assert.equal(
        (await scopeS._tools.invoke('mc_replace_behavior', { name: 'long_err_probe', code: multilineCrashCode }, execS)).ok,
        true,
      );
      assert.equal(
        (await scopeS._tools.invoke('mc_run_behavior', { name: 'long_err_probe' }, execS)).ok,
        true,
      );
      await waitFor(() => {
        const last = stateHost.stateReports[stateHost.stateReports.length - 1];
        return last.workingNotes.some((n) => n.startsWith('long_err_probe：失败（'));
      }, 3000);
      const longNote = stateHost.stateReports[stateHost.stateReports.length - 1].workingNotes.find((n) =>
        n.startsWith('long_err_probe：失败（'),
      );
      assert.ok(longNote !== undefined && longNote.endsWith('）'), `超长工作备忘应保留闭合括号，实际: ${longNote}`);

      // 9h. 四类离场路径（leave / lost / died / 在线 scope.dispose）与死亡后立即重连串行化
      const clearsBeforeLeave = stateHost.stateClears.length;
      await stateAdapter.leave(scopeS, 'manual-leave');
      assert.equal(stateHost.stateClears.length, clearsBeforeLeave + 1);
      assert.deepEqual(stateHost.stateClears[stateHost.stateClears.length - 1], {
        entityId: 'entity_state',
        pluginId: 'wisp-plugin-minecraft',
        bodyId: j1.bodyId,
      });

      // 重连 -> 意外断线 end
      const j2 = await stateAdapter.join(scopeS, {
        address: { host: '127.0.0.1', port: 25565 },
        identity: { username: 'plana_state_2' },
      });
      assert.equal(j2.ok, true);
      assert.notEqual(j2.bodyId, j1.bodyId);
      const clearsBeforeLost = stateHost.stateClears.length;
      stateBots.get('plana_state_2').emit('end', 'disconnect-test');
      await waitFor(() => !stateAdapter.isBodyLive('entity_state'), 2000);
      assert.equal(stateHost.stateClears.length, clearsBeforeLost + 1);
      assert.deepEqual(stateHost.stateClears[stateHost.stateClears.length - 1], {
        entityId: 'entity_state',
        pluginId: 'wisp-plugin-minecraft',
        bodyId: j2.bodyId,
      });

      // 重连 -> 死亡 death 后**零间隔**立即重连，验证：
      //   1) onBodyLost 同步先于零间隔 join 发出（保证上层 PlayBroker 先抢锁结算旧会话）；
      //   2) #teardownPromises 串行化等待旧销毁完成后才建立新连接，不破坏新身体
      const j3 = await stateAdapter.join(scopeS, {
        address: { host: '127.0.0.1', port: 25565 },
        identity: { username: 'plana_state_3' },
      });
      assert.equal(j3.ok, true);
      const timeline = [];
      const offTimelineLost = stateAdapter.onBodyLost((_eid, kind) => {
        timeline.push(`lost:${kind}`);
      });
      const clearsBeforeDeath = stateHost.stateClears.length;
      stateBots.get('plana_state_3').emit('death');
      assert.deepEqual(timeline, ['lost:died'], 'death 必须同步先于后续零间隔 join() 发出 onBodyLost');
      const j4 = await stateAdapter.join(scopeS, {
        address: { host: '127.0.0.1', port: 25565 },
        identity: { username: 'plana_state_4' },
      });
      timeline.push('rejoined');
      offTimelineLost();
      assert.deepEqual(timeline, ['lost:died', 'rejoined'], 'onBodyLost 必须严格早于零间隔重连完成');
      assert.equal(j4.ok, true);
      assert.notEqual(j4.bodyId, j3.bodyId);
      assert.equal(stateAdapter.isBodyLive('entity_state'), true, '死亡后立即重连的新身体不得被旧 teardown 破坏');
      assert.ok(
        stateHost.stateClears.slice(clearsBeforeDeath).some((c) => c.bodyId === j3.bodyId),
        '旧死亡身体必须完成按 bodyId 清理',
      );
      assert.equal(
        stateHost.stateClears.slice(clearsBeforeDeath).some((c) => c.bodyId === j4.bodyId),
        false,
        '旧 teardown 不得误清重连新身体 j4',
      );

      // 在线状态直接 scope.dispose() 必须经 Cordis effect 自动触发 clearState(j4.bodyId)
      const clearsBeforeDispose = stateHost.stateClears.length;
      await scopeS.dispose();
      assert.equal(stateHost.stateClears.length, clearsBeforeDispose + 1);
      assert.deepEqual(stateHost.stateClears[stateHost.stateClears.length - 1], {
        entityId: 'entity_state',
        pluginId: 'wisp-plugin-minecraft',
        bodyId: j4.bodyId,
      });
      assert.equal(stateAdapter.isBodyLive('entity_state'), false);
      assert.deepEqual(stateHost.stateValidationErrors, [], '所有 reportState 上报必须全部满足 @wisp/play-api 契约上限');
      assert.deepEqual(host.stateValidationErrors, [], '主宿主所有 reportState 上报必须全部满足 @wisp/play-api 契约上限');
    } finally {
      await scopeS.dispose();
      await statePlugin.dispose();
    }
  });

  await scopeA.dispose();
  await scopeB.dispose();
} finally {
  await rm(tempDataDir, { recursive: true, force: true });
}

console.log('');
if (failures > 0) {
  console.error(`FAIL ${failures} / ${checks}`);
  process.exit(1);
}
console.log(`PASS ${checks}`);
