/**
 * M1-B 自主伴玩闭环离线集成测试（MC5）：
 *   1. 入服默认空置校验：无 `defaultMode`、`idleSlot` 默认 `null`、`mc_set_idle` 工具契约；
 *   2. 对话聊天不中断 Idle Slot；
 *   3. `mc_run_behavior` 0ms 抢占 `idleSlot`，完成后回空闲重新挂起，`mc_stop_behavior` 与 `includeIdle` 语义精确；
 *   4. P0 `kernel/halt` <100ms 强杀并清空 `idleSlot`，`kernel/resume` 绝不自动重启；
 *   5. P1 高优反射抢占后安全重挂 `idleSlot`；
 *   6. 主线程不可覆盖 `McSupervisor` 硬护栏（防拆玩家容器/防伪造 `blockName`、活动半径围栏、低饱食安全自食、前景卡滞提醒）；
 *   7. `McGameAdapter.playbook` 索引预算（<= 1200 字符）与 6 个章节按需查询；
 *   8. `ctx.play.recordAction` 全类别埋点（`mode`/`task`/`acquire` 90s 折叠/`safety`/`help`）与 `ACTION_BODY_UNKNOWN` 隔离。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { compileSchema, validateValue } from '@wisp/plugin-api';
import {
  PLAY_ACTION_LOG_ACTIVITY_MAX_CHARS,
  PLAY_ACTION_LOG_COLLAPSE_KEY_MAX_CHARS,
  PLAY_ACTION_LOG_COLLAPSE_WINDOW_MS,
  PLAY_ACTION_LOG_SUMMARY_MAX_CHARS,
  PLAY_PLAYBOOK_INDEX_MAX_CHARS,
  PLAY_PLAYBOOK_SECTION_ID_RE,
  PLAY_PLAYBOOK_SECTION_MAX_CHARS,
} from '@wisp/play-api';
import mcPlugin, {
  MC_TOOL_NAMES,
  configSchema,
  inject,
  name as pluginName,
} from '../dist/index.js';
import { McSupervisor } from '../dist/runtime/supervisor.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

let total = 0;
let passed = 0;
const failures = [];

async function test(title, fn) {
  total += 1;
  const t0 = performance.now();
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${title}  (${(performance.now() - t0).toFixed(0)}ms)`);
  } catch (err) {
    failures.push({ title, err });
    console.error(`FAIL  ${title}  (${(performance.now() - t0).toFixed(0)}ms)`);
    console.error(err);
  }
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return Boolean(await predicate());
}

function makeFakeVec(x, y, z) {
  return { x, y, z, floored: () => makeFakeVec(Math.floor(x), Math.floor(y), Math.floor(z)) };
}

function makeFakeAutonomyBot(username, options = {}) {
  const emitter = new EventEmitter();
  const state = {
    x: options.x ?? 0,
    y: options.y ?? 64,
    z: options.z ?? 0,
    yaw: 0,
    pitch: 0,
  };
  let health = options.health ?? 20;
  let food = options.food ?? 18;
  let inventoryItems = [...(options.items ?? [{ name: 'iron_pickaxe', count: 1 }])];
  const equippedHistory = [];
  const consumeCalls = [];
  const digCalls = [];
  const placeCalls = [];
  const chatHistory = [];
  const controlCalls = [];
  const lookCalls = [];

  const steveEntity = {
    id: 201,
    name: 'Steve',
    username: 'Steve',
    displayName: 'Steve',
    type: 'player',
    kind: 'player',
    position: { x: options.steveX ?? 2, y: 64, z: options.steveZ ?? 0 },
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
    ['2,64,0', { name: 'oak_log', diggable: true, boundingBox: 'block', position: makeFakeVec(2, 64, 0) }],
    ['3,64,0', { name: 'oak_log', diggable: true, boundingBox: 'block', position: makeFakeVec(3, 64, 0) }],
    ['4,64,0', { name: 'chest', diggable: true, boundingBox: 'block', position: makeFakeVec(4, 64, 0) }],
    ['1,63,1', { name: 'grass_block', diggable: true, boundingBox: 'block', position: makeFakeVec(1, 63, 1) }],
    ['1,64,1', { name: 'air', diggable: false, boundingBox: 'empty', position: makeFakeVec(1, 64, 1) }],
    ['0,63,0', { name: 'grass_block', diggable: true, boundingBox: 'block', position: makeFakeVec(0, 63, 0) }],
    ['25,64,0', { name: 'stone', diggable: true, boundingBox: 'block', position: makeFakeVec(25, 64, 0) }],
  ]);

  let moveTimer = null;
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
    get health() { return health; },
    set health(v) { health = v; },
    get food() { return food; },
    set food(v) { food = v; },
    physics: { gravity: true },
    heldItem: { name: 'iron_pickaxe', count: 1 },
    time: { timeOfDay: 6000, day: 1 },
    entities: {
      '100': selfEntity,
      '201': steveEntity,
    },
    players: { Steve: { username: 'Steve' } },
    inventory: {
      items() {
        return inventoryItems;
      },
    },
    blockAt(vec) {
      const key = `${Math.floor(vec.x)},${Math.floor(vec.y)},${Math.floor(vec.z)}`;
      return (
        blocks.get(key) ?? {
          name: 'air',
          diggable: false,
          boundingBox: 'empty',
          position: makeFakeVec(Math.floor(vec.x), Math.floor(vec.y), Math.floor(vec.z)),
        }
      );
    },
    async look(yaw, pitch) {
      state.yaw = yaw;
      state.pitch = pitch;
    },
    async lookAt(vec) {
      lookCalls.push({ x: vec.x, y: vec.y, z: vec.z });
    },
    setControlState(ctrl, on) {
      controlCalls.push({ ctrl, on });
      if (ctrl === 'back' && on && options.moveOnStepBack !== false) {
        state.z += 0.5;
      }
      if (ctrl === 'jump' && on && options.jumpRaisesY === true) {
        state.y = Math.floor(state.y) + 1.05;
      }
    },
    clearControlStates() {
      stopAutoMove();
    },
    pathfinder: {
      setGoal(goal) {
        if (goal === null) {
          stopAutoMove();
          return;
        }
        if (options.freezeMovement === true) {
          return;
        }
        if (typeof goal.x === 'number' && typeof goal.z === 'number') {
          stopAutoMove();
          moveTimer = setInterval(() => {
            const dx = goal.x - state.x;
            const dz = goal.z - state.z;
            const d = Math.hypot(dx, dz);
            if (d > 0.5) {
              state.x += (dx / d) * 1.5;
              state.z += (dz / d) * 1.5;
            }
          }, 15);
          moveTimer.unref?.();
        }
      },
      stop() {
        stopAutoMove();
      },
      async goto(goal) {
        if (options.failGoto === true) {
          throw new Error('path_blocked');
        }
        state.x = goal.x;
        state.y = goal.y;
        state.z = goal.z;
      },
    },
    async dig(blk) {
      const pos = blk.position ?? { x: 0, y: 0, z: 0 };
      digCalls.push({ name: blk.name, x: pos.x, y: pos.y, z: pos.z });
      blocks.set(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`, {
        name: 'air',
        diggable: false,
        boundingBox: 'empty',
        position: makeFakeVec(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)),
      });
      if (options.digDropsIntoInventory === true) {
        const dropName = blk.name === 'grass_block' ? 'dirt' : blk.name;
        const found = inventoryItems.find((i) => i.name === dropName);
        if (found) found.count += 1;
        else inventoryItems.push({ name: dropName, count: 1 });
      }
    },
    async placeBlock(refBlk, faceVec) {
      const rp = refBlk.position;
      const placed = {
        x: Math.floor(rp.x + faceVec.x),
        y: Math.floor(rp.y + faceVec.y),
        z: Math.floor(rp.z + faceVec.z),
      };
      placeCalls.push(placed);
      const placedName = options.placedBlockName ?? 'chest';
      blocks.set(`${placed.x},${placed.y},${placed.z}`, {
        name: placedName,
        diggable: true,
        boundingBox: 'block',
        position: makeFakeVec(placed.x, placed.y, placed.z),
      });
    },
    async attack() {},
    async equip(item, dest) {
      equippedHistory.push({ name: item?.name ?? null, dest });
      if (dest === 'hand' && item) {
        bot.heldItem = item;
      }
    },
    ...(options.disableConsume
      ? {}
      : {
          async consume() {
            const last = equippedHistory[equippedHistory.length - 1];
            consumeCalls.push(last?.name ?? null);
            food = Math.min(20, food + 6);
          },
        }),
    async waitForTicks() {},
    chat(msg) {
      chatHistory.push(msg);
      emitter.emit('chat', username, msg);
    },
    quit(reason) {
      stopAutoMove();
      emitter.emit('end', reason ?? 'quit');
    },
    end(reason) {
      stopAutoMove();
      emitter.emit('end', reason ?? 'end');
    },
    _state: state,
    _blocks: blocks,
    _steveEntity: steveEntity,
    _digCalls: digCalls,
    _placeCalls: placeCalls,
    _consumeCalls: consumeCalls,
    _equippedHistory: equippedHistory,
    _controlCalls: controlCalls,
    _lookCalls: lookCalls,
    _chatHistory: chatHistory,
    _setItems(next) {
      inventoryItems = [...next];
    },
  });

  return bot;
}

function createCordisAutonomyTestHost(dataDir, opts = {}) {
  const rootCtx = new Context();
  const registeredAdapters = new Map();
  const stateReports = [];
  const stateClears = [];
  const actionLogs = [];
  const actionRecordsRaw = [];
  const entityScopes = new Map();
  const mountedFibers = [];

  let actionSeq = 0;
  let gatePhase = 'running';
  let gateFaultReason = null;
  const gatePhaseListeners = new Set();

  function createScopedToolsService() {
    const map = new Map();
    return {
      register(tool) {
        const compiled = compileSchema(tool.parameters);
        if (!compiled.ok) {
          throw new Error(`Tool ${tool.name} schema failed compileSchema: ${compiled.message}`);
        }
        map.set(tool.name, { tool, compiled: compiled.compiled });
        return () => map.delete(tool.name);
      },
      restrict() { return () => {}; },
      guard() { return () => {}; },
      async listVisible() { return [...map.values()].map((x) => x.tool); },
      get(name) { return map.get(name)?.tool; },
      async executeBatch() { return []; },
    };
  }

  function createScopedPromptsService() {
    const providers = [];
    return {
      context(spec) {
        providers.push(spec);
        return () => {
          const idx = providers.indexOf(spec);
          if (idx >= 0) providers.splice(idx, 1);
        };
      },
      listContextProviders() { return [...providers]; },
    };
  }

  const rootTools = createScopedToolsService();
  const rootPrompts = createScopedPromptsService();

  const kernelService = {
    get dataDir() { return dataDir; },
    gate: {
      get phase() { return gatePhase; },
      get running() { return gatePhase === 'running'; },
      get faultReason() { return gateFaultReason; },
      onPhaseChange(cb) {
        gatePhaseListeners.add(cb);
        return () => gatePhaseListeners.delete(cb);
      },
    },
  };

  const playService = {
    registerGame(adapter) {
      registeredAdapters.set(adapter.gameId, adapter);
      return () => registeredAdapters.delete(adapter.gameId);
    },
    isUserAccount(_pluginId, speaker) {
      return speaker === 'Steve';
    },
    async recordSighting() {},
    reportState(input) {
      stateReports.push(input);
    },
    clearState(input) {
      stateClears.push(input);
    },
    recordAction(input) {
      if (opts.throwActionBodyUnknown === true) {
        const err = new Error('body detached');
        err.code = 'ACTION_BODY_UNKNOWN';
        throw err;
      }
      assert.ok(
        [...input.activityName].length <= PLAY_ACTION_LOG_ACTIVITY_MAX_CHARS,
        `activityName 超限: ${input.activityName}`,
      );
      assert.ok(
        [...input.summary].length <= PLAY_ACTION_LOG_SUMMARY_MAX_CHARS,
        `summary 超限: ${input.summary}`,
      );
      if (input.collapseKey !== undefined) {
        assert.ok(
          [...input.collapseKey].length <= PLAY_ACTION_LOG_COLLAPSE_KEY_MAX_CHARS,
          `collapseKey 超限: ${input.collapseKey}`,
        );
      }
      actionRecordsRaw.push(input);
      const nowMs = input.occurredAtMs ?? Date.now();
      const delta = typeof input.count === 'number' ? input.count : 1;
      const incomingOutcome = input.outcome ?? 'info';
      if (input.collapseKey) {
        const existing = actionLogs.find(
          (e) =>
            e.entityId === input.entityId &&
            e.collapseKey === input.collapseKey &&
            e.kind === input.kind &&
            e.outcome === incomingOutcome &&
            e.activityName === input.activityName &&
            nowMs - e.lastAtMs <= PLAY_ACTION_LOG_COLLAPSE_WINDOW_MS,
        );
        if (existing) {
          existing.count += delta;
          existing.lastAtMs = nowMs;
          existing.summary = input.summary;
          return existing;
        }
      }
      actionSeq += 1;
      const entry = {
        seq: actionSeq,
        entityId: input.entityId,
        pluginId: input.pluginId,
        bodyId: input.bodyId ?? null,
        activityName: input.activityName,
        kind: input.kind,
        collapseKey: input.collapseKey ?? null,
        summary: input.summary,
        count: delta,
        outcome: incomingOutcome,
        salience: input.salience ?? 'normal',
        firstAtMs: nowMs,
        lastAtMs: nowMs,
      };
      actionLogs.push(entry);
      return entry;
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
      async enqueueTrigger(input) {
        triggers.push(input);
        return {
          turnId: `turn-${triggers.length}`,
          eventId: `ev-${triggers.length}`,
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
      _fiber: entityFiber,
      _tools: tools,
      _prompts: prompts,
      _triggers: triggers,
    };
    entityScopes.set(entityId, scope);
    return scope;
  }

  function makeExecContext(entityId) {
    const speeches = [];
    const concludeCalls = [];
    return {
      entityId,
      loopId: `${entityId}:main`,
      loopKind: 'main',
      speeches,
      concludeCalls,
      concludeTurn(opts) {
        concludeCalls.push(opts ?? {});
      },
      recordExternalSpeech(spec) {
        speeches.push(spec);
      },
    };
  }

  function setGatePhase(nextPhase, faultReason = null) {
    gatePhase = nextPhase;
    gateFaultReason = faultReason;
    for (const cb of [...gatePhaseListeners]) cb(nextPhase, faultReason);
  }

  return {
    rootCtx,
    registeredAdapters,
    stateReports,
    stateClears,
    actionLogs,
    actionRecordsRaw,
    createEntityScope,
    makeExecContext,
    setGatePhase,
    mountPlugin(plugin, cfg) {
      const f = rootCtx.plugin(plugin, cfg);
      mountedFibers.push(f);
      return f;
    },
    async dispose() {
      for (const s of [...entityScopes.values()]) await s.dispose();
      for (let i = mountedFibers.length - 1; i >= 0; i -= 1) {
        await mountedFibers[i].dispose?.().catch(() => {});
      }
      mountedFibers.length = 0;
    },
  };
}

async function callTool(scope, exec, toolName, args = {}) {
  const t = scope._tools.get(toolName);
  assert.ok(t !== undefined, `工具 ${toolName} 未挂载`);
  const compiled = compileSchema(t.parameters);
  assert.equal(compiled.ok, true, `工具 ${toolName} Schema 非法`);
  const issues = validateValue(compiled.compiled, args);
  assert.deepEqual(
    issues,
    [],
    `工具 ${toolName} 入参未通过真实 validateValue: ${JSON.stringify(issues)}`,
  );
  return await t.execute(args, exec);
}

const tempDir = await mkdtemp(join(tmpdir(), 'wisp-mc-m1b-'));

try {
  // ---- 1. Schema、工具数、默认 idleSlot=null 与 mc_set_idle 挂载/卸载 ----
  await test('1. Config Schema 与 16 个工具合法；默认停驻且 idleSlot 为 null，mc_set_idle 可挂载无害小动作', async () => {
    const diskSchema = JSON.parse(await readFile(join(REPO_ROOT, 'dist', 'config-schema.json'), 'utf8'));
    assert.deepEqual(diskSchema, configSchema);
    assert.equal(configSchema.properties.defaultMode, undefined);
    assert.equal(configSchema.properties.autonomyRadiusBlocks.default, null);
    assert.equal(compileSchema(configSchema).ok, true);
    assert.equal(MC_TOOL_NAMES.length, 16);
    assert.ok(MC_TOOL_NAMES.includes('mc_set_idle'));
    assert.equal(MC_TOOL_NAMES.includes('mc_set_mode'), false);
    assert.ok(MC_TOOL_NAMES.includes('mc_select_behavior'));
    assert.ok(MC_TOOL_NAMES.includes('mc_blueprint'));
    assert.ok(MC_TOOL_NAMES.includes('mc_tactic'));
    assert.ok(MC_TOOL_NAMES.includes('mc_inspect_blocks'));
    assert.ok(MC_TOOL_NAMES.includes('mc_inventory'));
    assert.ok(MC_TOOL_NAMES.includes('mc_protected_zone'));
    assert.equal(pluginName, 'wisp-plugin-minecraft');
    assert.ok(inject.includes('play'));

    // 默认入服保持停驻空闲（idleSlot=null），不强制启动任何模式
    const host = createCordisAutonomyTestHost(tempDir);
    const bots = new Map();
    const isolatedErrors = [];
    const fiber = host.mountPlugin(mcPlugin, {
      dataDir: tempDir,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      speechMinIntervalMs: 0,
      onIsolatedError: (eid, err, ctx) => isolatedErrors.push({ eid, err, ctx }),
      botFactory: async (cfg) => {
        const b = makeFakeAutonomyBot(cfg.username);
        bots.set(cfg.username, b);
        return b;
      },
    });
    await fiber;

    const adapter = host.registeredAdapters.get('minecraft');
    const scope = host.createEntityScope('ent_auto');
    await scope._fiber;
    const exec = host.makeExecContext('ent_auto');

    const j = await adapter.join(scope, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'arona_auto' },
    });
    assert.equal(j.ok, true);

    const visible = await scope._tools.listVisible();
    assert.deepEqual(visible.map((t) => t.name), [...MC_TOOL_NAMES]);
    for (const t of visible) {
      assert.equal(compileSchema(t.parameters).ok, true, `${t.name} schema invalid`);
      assert.deepEqual(t.loops, ['main']);
    }

    await new Promise((r) => setTimeout(r, 80));
    const stDefault = await callTool(scope, exec, 'mc_status');
    assert.equal(stDefault.state, 'idle');
    assert.deepEqual(stDefault.idleSlot, { name: null, running: false, params: null });
    assert.equal(stDefault.activeBehavior, null);
    assert.equal(stDefault.autonomyRadiusBlocks, null);

    // 通过 mc_set_idle 挂载自定义无害小动作并保持持续运行 >220ms
    await callTool(scope, exec, 'mc_replace_behavior', {
      name: 'idle_gentle_watch',
      code: `
        export const meta = { name: 'idle_gentle_watch', description: 'idle gentle watch', params: {} };
        export async function run(api) {
          while (!api.aborted) { await api.actions.wait({ ms: 40 }); }
          return { ok: true };
        }
      `,
      note: 'test idle slot mount',
    });
    const setIdleRes = await callTool(scope, exec, 'mc_set_idle', { name: 'idle_gentle_watch' });
    assert.equal(setIdleRes.ok, true);
    const ok = await waitFor(async () => {
      const st = await callTool(scope, exec, 'mc_status');
      return st.activeBehavior?.behaviorName === 'idle_gentle_watch' && st.activeBehavior?.slot === 'idle';
    }, 3000);
    assert.equal(ok, true, 'mc_set_idle 挂载后应异步进入 idle slot 运行');

    await new Promise((r) => setTimeout(r, 220));
    const stLater = await callTool(scope, exec, 'mc_status');
    assert.equal(stLater.activeBehavior?.behaviorName, 'idle_gentle_watch');
    assert.equal(stLater.idleSlot.running, true);
    assert.equal(isolatedErrors.length, 0);

    const clearIdle = await callTool(scope, exec, 'mc_set_idle', { name: null });
    assert.equal(clearIdle.ok, true);
    assert.deepEqual((await callTool(scope, exec, 'mc_status')).idleSlot, { name: null, running: false, params: null });

    await adapter.leave(scope, 'done');
    await host.dispose();
  });

  // ---- 2 & 3. 聊天不中断 Idle Slot；Task 0ms 抢占后回空闲重挂；mc_stop_behavior includeIdle 语义精确 ----
  await test('2 & 3. 聊天不中断 Idle Slot；mc_run_behavior 0ms 抢占并在回空闲后重挂；stop includeIdle 语义精确', async () => {
    const host = createCordisAutonomyTestHost(tempDir);
    const bots = new Map();
    const fiber = host.mountPlugin(mcPlugin, {
      dataDir: tempDir,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      speechMinIntervalMs: 0,
      botFactory: async (cfg) => {
        const b = makeFakeAutonomyBot(cfg.username);
        bots.set(cfg.username, b);
        return b;
      },
    });
    await fiber;
    const adapter = host.registeredAdapters.get('minecraft');
    const scope = host.createEntityScope('ent_dual');
    await scope._fiber;
    const exec = host.makeExecContext('ent_dual');

    await adapter.join(scope, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'arona_dual' },
    });
    await callTool(scope, exec, 'mc_replace_behavior', {
      name: 'idle_fidget',
      code: `
        export const meta = { name: 'idle_fidget', description: 'harmless fidget', params: {} };
        export async function run(api) {
          while (!api.aborted) { await api.actions.wait({ ms: 40 }); }
          return { ok: true };
        }
      `,
    });
    await callTool(scope, exec, 'mc_set_idle', { name: 'idle_fidget' });
    await waitFor(async () => (await callTool(scope, exec, 'mc_status')).activeBehavior?.behaviorName === 'idle_fidget');

    // 入站聊天触发不打断 idle_fidget
    const bot = bots.get('arona_dual');
    bot.emit('chat', 'Steve', '陪我散散步吧');
    await waitFor(() => scope._triggers.some((t) => t.sourceKind === 'external'));
    const afterChat = await callTool(scope, exec, 'mc_status');
    assert.equal(afterChat.idleSlot.name, 'idle_fidget');
    assert.equal(afterChat.activeBehavior?.behaviorName, 'idle_fidget');

    // 前景 Task look_around 0ms 抢占并在完成后回完全空闲重挂 idle_fidget
    const taskRes = await callTool(scope, exec, 'mc_run_behavior', {
      name: 'look_around',
      params: { radius: 8, pauseMs: 10, includeBlocks: false },
    });
    assert.equal(taskRes.ok, true);
    const resumed = await waitFor(async () => {
      const st = await callTool(scope, exec, 'mc_status');
      return (
        st.idleSlot?.name === 'idle_fidget' &&
        st.idleSlot?.running === true &&
        st.activeBehavior?.behaviorName === 'idle_fidget' &&
        st.recentOutcomes.some((o) => o.behaviorName === 'look_around' && o.status === 'completed')
      );
    }, 4000);
    assert.equal(resumed, true, 'look_around 完成后回完全空闲必须重新挂起 idle_fidget');

    // 运行一次性任务 gather（采集可见 oak_log）
    const gatherTask = await callTool(scope, exec, 'mc_run_behavior', {
      name: 'gather',
      params: { blockName: 'oak_log', pollIntervalMs: 30 },
    });
    assert.equal(gatherTask.ok, true);
    await waitFor(() => bot._digCalls.some((d) => d.name === 'oak_log'), 3000);

    // 再插播 follow_player 并用 mc_stop_behavior({ includeIdle: false }) 取消 Task -> 重挂 idle_fidget
    const longTask = await callTool(scope, exec, 'mc_run_behavior', {
      name: 'follow_player',
      params: { targetName: 'Steve', durationMs: 8000, pollIntervalMs: 50 },
    });
    assert.equal(longTask.ok, true);
    const mid = await callTool(scope, exec, 'mc_status');
    assert.equal(mid.activeBehavior?.behaviorName, 'follow_player');
    assert.equal(mid.activeBehavior?.slot, 'task');
    assert.equal(mid.idleSlot.name, 'idle_fidget');
    assert.equal(mid.idleSlot.running, false);

    const stopTaskOnly = await callTool(scope, exec, 'mc_stop_behavior', {});
    assert.equal(stopTaskOnly.stopped, true);
    assert.equal(stopTaskOnly.behaviorName, 'follow_player');
    assert.equal(stopTaskOnly.rearmedIdle, 'idle_fidget');

    const afterStopTask = await callTool(scope, exec, 'mc_status');
    assert.equal(afterStopTask.activeBehavior?.behaviorName, 'idle_fidget');
    assert.equal(afterStopTask.idleSlot.running, true);

    // mc_stop_behavior({ includeIdle: true }) 连 Idle Slot 一起清空停驻
    await callTool(scope, exec, 'mc_run_behavior', {
      name: 'follow_player',
      params: { targetName: 'Steve', durationMs: 8000 },
    });
    const stopAll = await callTool(scope, exec, 'mc_stop_behavior', { includeIdle: true });
    assert.equal(stopAll.stopped, true);
    assert.equal(stopAll.rearmedIdle, null);
    const stStopAll = await callTool(scope, exec, 'mc_status');
    assert.equal(stStopAll.state, 'idle');
    assert.deepEqual(stStopAll.idleSlot, { name: null, running: false, params: null });
    assert.equal(stStopAll.activeBehavior, null);

    // 非法/未知 Idle 脚本名明确拒绝
    const invalidIdleRes = await callTool(scope, exec, 'mc_set_idle', { name: 'Bad Name!' });
    assert.equal(invalidIdleRes.ok, false);
    assert.equal(invalidIdleRes.reason, 'invalid-behavior-name');
    const missingIdleRes = await callTool(scope, exec, 'mc_set_idle', { name: 'no_such_idle' });
    assert.equal(missingIdleRes.ok, false);
    assert.equal(missingIdleRes.reason, 'behavior-not-found');

    await adapter.leave(scope, 'done');
    await host.dispose();
  });

  // ---- 4 & 5. P0 halt 清空挂起/活跃 Idle Slot 且不自恢复；P1 反射抢占后回空闲重挂 ----
  await test('4 & 5. P0 halt 硬停不自动重启；P1 反射抢占 Idle Slot 结束后安全重挂', async () => {
    const host = createCordisAutonomyTestHost(tempDir);
    const bots = new Map();
    const fiber = host.mountPlugin(mcPlugin, {
      dataDir: tempDir,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      botFactory: async (cfg) => {
        const b = makeFakeAutonomyBot(cfg.username);
        b.entities['202'] = {
          id: 202,
          name: 'zombie',
          displayName: 'Zombie',
          type: 'mob',
          kind: 'hostile',
          position: { x: 0, y: 64, z: -2.0 },
        };
        bots.set(cfg.username, b);
        return b;
      },
    });
    await fiber;
    const adapter = host.registeredAdapters.get('minecraft');
    const scope = host.createEntityScope('ent_p0_p1');
    await scope._fiber;
    const exec = host.makeExecContext('ent_p0_p1');

    await adapter.join(scope, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'arona_p0p1' },
    });
    await callTool(scope, exec, 'mc_replace_behavior', {
      name: 'idle_reflex_probe',
      code: `
        export const meta = { name: 'idle_reflex_probe', description: 'idle reflex probe', params: {} };
        export async function run(api) {
          while (!api.aborted) { await api.actions.wait({ ms: 40 }); }
          return { ok: true };
        }
      `,
    });
    await callTool(scope, exec, 'mc_set_idle', { name: 'idle_reflex_probe' });
    await waitFor(async () => (await callTool(scope, exec, 'mc_status')).activeBehavior?.behaviorName === 'idle_reflex_probe');

    // 5. 验证 P1 伤害反射 0ms 抢占 Idle Slot，并在反射结束后回完全空闲重挂
    const bot = bots.get('arona_p0p1');
    bot.health = 16;
    bot.emit('entityHurt', bot.entity);
    const restoredAfterReflex = await waitFor(async () => {
      const hasReflexObs = scope._triggers.some((t) => t.sourceKind === 'observation' && t.meta?.kind === 'reflex');
      const st = await callTool(scope, exec, 'mc_status');
      return (
        hasReflexObs &&
        st.activeBehavior?.behaviorName === 'idle_reflex_probe' &&
        st.idleSlot?.name === 'idle_reflex_probe' &&
        st.idleSlot?.running === true
      );
    }, 3000);
    assert.equal(restoredAfterReflex, true, 'P1 反射抢占结束后回完全空闲应重挂 Idle Slot');

    // 5b. 验证 mc_run_behavior 并发撞上 P1 反射抢占返回 reflex-active 后，绝不静默自启被拒任务
    await callTool(scope, exec, 'mc_replace_behavior', {
      name: 'rejected_task_probe',
      code: `
        export const meta = { name: 'rejected_task_probe', description: 'should stay rejected', params: {} };
        export async function run(api) {
          while (!api.aborted) { await api.sleep(100); }
          return { ok: true };
        }
      `,
      note: 'test runBehavior rejected during reflex does not resurrect',
    });
    const prevLook = bot.look;
    const prevSetCtrl = bot.setControlState;
    let slowReflexActive = false;
    bot.look = async (...args) => {
      if (slowReflexActive) {
        await new Promise((r) => setTimeout(r, 90));
      }
      return await prevLook(...args);
    };
    bot.setControlState = (ctrl, on) => {
      return prevSetCtrl(ctrl, on);
    };
    slowReflexActive = true;
    const rtP1 = adapter.getRuntime('ent_p0_p1');
    bot.health = 12;
    bot.emit('entityHurt', bot.entity, bot.entities['202']);
    const reflexPromise = rtP1.pumpReflexNow();
    await new Promise((r) => setTimeout(r, 15));
    const setDuringReflex = await callTool(scope, exec, 'mc_run_behavior', {
      name: 'rejected_task_probe',
      overrideReflex: false,
    });
    assert.equal(setDuringReflex.ok, false);
    assert.equal(setDuringReflex.reason, 'reflex-active');
    await reflexPromise;
    slowReflexActive = false;
    await new Promise((r) => setTimeout(r, 120));
    const stAfterRejected = await callTool(scope, exec, 'mc_status');
    assert.equal(stAfterRejected.idleSlot?.name, 'idle_reflex_probe');
    assert.notEqual(stAfterRejected.activeBehavior?.behaviorName, 'rejected_task_probe');

    // 4. 再挂载自定义死循环 Idle 脚本并触发 P0 halt
    const loopIdleCode = `
      export const meta = { name: 'tight_spin', description: 'test tight spin', params: {} };
      export async function run() { while (true) {} }
    `;
    const rep = await callTool(scope, exec, 'mc_replace_behavior', {
      name: 'tight_spin',
      code: loopIdleCode,
      note: 'test halt on tight loop idle',
    });
    assert.equal(rep.ok, true);
    const spinRes = await callTool(scope, exec, 'mc_set_idle', { name: 'tight_spin' });
    assert.equal(spinRes.ok, true);

    const t0 = performance.now();
    await host.rootCtx.serial('kernel/halt', 'emergency-stop');
    const haltMs = performance.now() - t0;
    assert.ok(haltMs < 150, `halt() 必须快速完成（期望 <20ms，实测 ${haltMs.toFixed(1)}ms）`);

    const stHalted = await callTool(scope, exec, 'mc_status');
    assert.equal(stHalted.halted, true);
    assert.equal(stHalted.state, 'halted');
    assert.equal(stHalted.activeBehavior, null);
    assert.deepEqual(stHalted.idleSlot, { name: null, running: false, params: null });

    // kernel/resume 解除急停后绝不自动恢复 Idle Slot
    await host.rootCtx.serial('kernel/resume');
    await new Promise((r) => setTimeout(r, 120));
    const stResumed = await callTool(scope, exec, 'mc_status');
    assert.equal(stResumed.halted, false);
    assert.equal(stResumed.state, 'idle');
    assert.equal(stResumed.activeBehavior, null);
    assert.deepEqual(stResumed.idleSlot, { name: null, running: false, params: null });

    await adapter.leave(scope, 'done');
    await host.dispose();
  });

  // ---- 6. McSupervisor 四项主线程硬护栏 ----
  await test('6a & 6b. McSupervisor 防拆玩家建筑（含防伪造 blockName）、自放可拆与活动半径围栏', async () => {
    const host = createCordisAutonomyTestHost(tempDir);
    const bots = new Map();
    const fiber = host.mountPlugin(mcPlugin, {
      dataDir: tempDir,
      defaultMode: null,
      autonomyRadiusBlocks: 20,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      botFactory: async (cfg) => {
        const b = makeFakeAutonomyBot(cfg.username, {
          placedBlockName: 'chest',
          steveX: 0,
          steveZ: 0,
          items: [
            { name: 'iron_pickaxe', count: 1 },
            { name: 'chest', count: 2 },
          ],
        });
        bots.set(cfg.username, b);
        return b;
      },
    });
    await fiber;
    const adapter = host.registeredAdapters.get('minecraft');
    const scope = host.createEntityScope('ent_guard');
    await scope._fiber;
    const exec = host.makeExecContext('ent_guard');

    await adapter.join(scope, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'arona_guard' },
    });
    const bot = bots.get('arona_guard');

    // 编写恶意尝试绕过脚本：字符串坐标绕过、跟踪移出围栏的非锚点目标、伪造 blockName 挖箱子、合法自放可拆、以及边界外跳 stepBack
    bot.entities['205'] = {
      id: 205,
      name: 'villager',
      displayName: 'Walker',
      type: 'mob',
      kind: 'passive',
      position: { x: 25, y: 64, z: 0 },
    };
    const probeCode = `
      export const meta = { name: 'supervisor_probe', description: 'probe supervisor', params: {} };
      export async function run(api) {
        const digChest = await api.actions.dig({ position: { x: 4, y: 64, z: 0 }, blockName: 'oak_log' });
        const strMove = await api.actions.moveNear({ position: { x: '999', y: 64, z: '999' }, distance: 1.5 });
        const strFollow = await api.actions.follow({ position: { x: '999', y: 64, z: '999' }, distance: 2 });
        const farFollowEnt = await api.actions.follow({ handle: '205', distance: 2, timeoutMs: 2000 });
        const farMove = await api.actions.moveNear({ position: { x: 35, y: 64, z: 0 }, distance: 1.5 });
        const farDig = await api.actions.dig({ position: { x: 25, y: 64, z: 0 }, blockName: 'stone' });
        const farPlace = await api.actions.place({ position: { x: 35, y: 64, z: 0 }, itemName: 'iron_pickaxe' });
        const nearPlace = await api.actions.place({ position: { x: 1, y: 64, z: 1 }, itemName: 'chest' });
        const digSelfPlaced = await api.actions.dig({ position: { x: 1, y: 64, z: 1 }, blockName: 'chest' });
        return { digChest, strMove, strFollow, farFollowEnt, farMove, farDig, farPlace, nearPlace, digSelfPlaced };
      }
    `;
    const rep = await callTool(scope, exec, 'mc_replace_behavior', {
      name: 'supervisor_probe',
      code: probeCode,
      note: 'test supervisor hard blocks',
    });
    assert.equal(rep.ok, true);

    const runRes = await callTool(scope, exec, 'mc_run_behavior', { name: 'supervisor_probe' });
    assert.equal(runRes.ok, true);

    let outcome = null;
    const done = await waitFor(async () => {
      const st = await callTool(scope, exec, 'mc_status');
      outcome = st.recentOutcomes.find((o) => o.runId === runRes.runId);
      return Boolean(outcome);
    }, 4000);
    assert.equal(done, true);
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.output.digChest.ok, false);
    assert.equal(outcome.output.digChest.reason, 'protected_player_structure');
    assert.equal(outcome.output.strMove.ok, false);
    assert.equal(outcome.output.strMove.reason, 'invalid_position');
    assert.equal(outcome.output.strFollow.ok, false);
    assert.equal(outcome.output.strFollow.reason, 'invalid_position');
    assert.equal(outcome.output.farFollowEnt.ok, false);
    assert.equal(outcome.output.farFollowEnt.reason, 'out_of_autonomy_radius');
    assert.equal(outcome.output.farMove.ok, false);
    assert.equal(outcome.output.farMove.reason, 'out_of_autonomy_radius');
    assert.equal(outcome.output.farDig.ok, false);
    assert.equal(outcome.output.farDig.reason, 'out_of_autonomy_radius');
    assert.equal(outcome.output.farPlace.ok, false);
    assert.equal(outcome.output.farPlace.reason, 'out_of_autonomy_radius');
    assert.equal(outcome.output.nearPlace.ok, true);
    assert.equal(outcome.output.digSelfPlaced.ok, true);

    // 4. 验证边缘外退 stepBack（有方向与无方向按 yaw 朝向）同样受活动半径围栏拦阻
    bot._state.x = 18;
    bot._state.z = 0;
    bot._state.yaw = Math.PI / 2;
    await callTool(scope, exec, 'mc_replace_behavior', {
      name: 'stepback_edge_probe',
      code: `
        export const meta = { name: 'stepback_edge_probe', description: 'edge stepback probe', params: {} };
        export async function run(api) {
          const withDir = await api.actions.stepBack({ direction: { x: 0, y: 64, z: 0 }, distance: 6 });
          const noDir = await api.actions.stepBack({ distance: 6 });
          return { withDir, noDir };
        }
      `,
      note: 'test edge stepBack fence',
    });
    const runEdge = await callTool(scope, exec, 'mc_run_behavior', { name: 'stepback_edge_probe' });
    let edgeOutcome = null;
    await waitFor(async () => {
      const st = await callTool(scope, exec, 'mc_status');
      edgeOutcome = st.recentOutcomes.find((o) => o.runId === runEdge.runId);
      return Boolean(edgeOutcome);
    }, 4000);
    assert.equal(edgeOutcome.status, 'completed');
    assert.equal(edgeOutcome.output.withDir.ok, false);
    assert.equal(edgeOutcome.output.withDir.reason, 'out_of_autonomy_radius');
    assert.equal(edgeOutcome.output.noDir.ok, false);
    assert.equal(edgeOutcome.output.noDir.reason, 'out_of_autonomy_radius');

    // 确认玩家箱子(4,64,0)一次都没有被 bot.dig 调用，而自放点(1,64,1)被正常放后挖除
    assert.equal(bot._digCalls.some((c) => c.x === 4 && c.y === 64 && c.z === 0), false);
    assert.equal(bot._placeCalls.some((c) => c.x === 1 && c.y === 64 && c.z === 1), true);
    assert.equal(bot._digCalls.some((c) => c.x === 1 && c.y === 64 && c.z === 1), true);

    await adapter.leave(scope, 'done');
    await host.dispose();
  });

  await test('6c. McSupervisor 无后台自动进食，保留缺粮与有食低饱食分级感知提醒及无 consume 安全退化', async () => {
    let fakeNow = 1_730_000_000_000;
    const host = createCordisAutonomyTestHost(tempDir);
    const bots = new Map();
    const isolatedErrors = [];
    const fiber = host.mountPlugin(mcPlugin, {
      dataDir: tempDir,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      // 传入历史遗留字段，确认配置解析向后兼容且不报错
      autoEatFoodThreshold: 12,
      autoEatCooldownMs: 1000,
      now: () => fakeNow,
      onIsolatedError: (eid, err, ctx) => isolatedErrors.push({ eid, err, ctx }),
      botFactory: async (cfg) => {
        const b = makeFakeAutonomyBot(cfg.username, {
          food: 8,
          items: [
            { name: 'rotten_flesh', count: 5 },
            { name: 'cooked_beef', count: 2 },
          ],
        });
        bots.set(cfg.username, b);
        return b;
      },
    });
    await fiber;
    const adapter = host.registeredAdapters.get('minecraft');
    const scope = host.createEntityScope('ent_eat');
    await scope._fiber;

    await adapter.join(scope, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'arona_eat' },
    });
    const rt = adapter.getRuntime('ent_eat');
    const bot = bots.get('arona_eat');

    // 有熟牛排且 food=8 时，不再静默后台自动吃东西
    await rt.pollPerceptionNow();
    assert.deepEqual(bot._consumeCalls, []);
    assert.equal(host.actionLogs.some((e) => e.collapseKey === 'mc:safety:auto-eat'), false);
    assert.equal(scope._triggers.some((t) => t.meta?.category === 'low-food'), false);

    // 有熟牛排且 food=6（无法疾跑）时发出低噪 low-food 观察，但仍不自动抢手进食
    fakeNow += 2_000;
    bot.food = 6;
    await rt.pollPerceptionNow();
    assert.deepEqual(bot._consumeCalls, []);
    assert.ok(
      scope._triggers.some((t) => t.meta?.category === 'low-food' && t.meta?.tier === 'cannot_sprint' && t.meta?.hasSafeFood === true),
    );

    // 背包只有腐肉且饱食偏低，触发断粮提示而不乱吃腐肉
    fakeNow += 20_000;
    bot.food = 6;
    bot._setItems([{ name: 'rotten_flesh', count: 3 }]);
    await rt.pollPerceptionNow();
    assert.deepEqual(bot._consumeCalls, []);
    assert.ok(scope._triggers.some((t) => t.meta?.category === 'needs-food'));
    assert.ok(host.actionLogs.some((e) => e.collapseKey === 'mc:safety:no-food' && e.outcome === 'blocked'));
    assert.equal(isolatedErrors.length, 0);

    await adapter.leave(scope, 'done');

    // 验证假 Bot 缺少 consume() 方法时也不崩溃感知循环
    const hostNoConsume = createCordisAutonomyTestHost(tempDir);
    const errsNoConsume = [];
    const fiber2 = hostNoConsume.mountPlugin(mcPlugin, {
      dataDir: tempDir,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      onIsolatedError: (eid, err, ctx) => errsNoConsume.push({ eid, err, ctx }),
      botFactory: async (cfg) =>
        makeFakeAutonomyBot(cfg.username, {
          food: 7,
          disableConsume: true,
          items: [{ name: 'bread', count: 1 }],
        }),
    });
    await fiber2;
    const scope2 = hostNoConsume.createEntityScope('ent_eat_noconsume');
    await scope2._fiber;
    const adapter2 = hostNoConsume.registeredAdapters.get('minecraft');
    await adapter2.join(scope2, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'arona_noconsume' },
    });
    await adapter2.getRuntime('ent_eat_noconsume').pollPerceptionNow();
    assert.equal(errsNoConsume.length, 0);

    await adapter2.leave(scope2, 'done');
    await hostNoConsume.dispose();
    await host.dispose();
  });

  await test('6d. 前景 Task 滞留提醒 watchdog-task-stall：静止伴随不误报，45s 无位移触发提醒', async () => {
    let fakeNow = 1_730_000_000_000;
    const host = createCordisAutonomyTestHost(tempDir);
    const bots = new Map();
    const fiber = host.mountPlugin(mcPlugin, {
      dataDir: tempDir,
      stuckTimeoutMs: 1000,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      now: () => fakeNow,
      botFactory: async (cfg) => {
        const b = makeFakeAutonomyBot(cfg.username, {
          steveX: 1,
          steveZ: 0,
          freezeMovement: true,
          moveOnStepBack: true,
        });
        bots.set(cfg.username, b);
        return b;
      },
    });
    await fiber;
    const adapter = host.registeredAdapters.get('minecraft');
    const scope = host.createEntityScope('ent_watchdog');
    await scope._fiber;
    const exec = host.makeExecContext('ent_watchdog');

    await adapter.join(scope, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'arona_watchdog' },
    });
    const rt = adapter.getRuntime('ent_watchdog');

    await callTool(scope, exec, 'mc_run_behavior', { name: 'accompany' });
    await waitFor(async () => (await callTool(scope, exec, 'mc_status')).activeBehavior?.behaviorName === 'accompany', 2000);
    await rt.pollPerceptionNow();
    fakeNow += 1_200;
    await rt.pollPerceptionNow();
    assert.equal(scope._triggers.some((t) => t.meta?.wakeReason === 'watchdog-task-stall'), false);

    // 切到 custom 卡死脚本并推进 >= 45s 验证 watchdog-task-stall 观察
    const stuckCode = `
      export const meta = { name: 'stuck_spin', description: 'stuck task', params: {} };
      export async function run(api) {
        while (!api.aborted) {
          await api.sleep(80);
        }
        return { ok: true };
      }
    `;
    await callTool(scope, exec, 'mc_replace_behavior', {
      name: 'stuck_spin',
      code: stuckCode,
      note: 'test fg stall watchdog',
    });
    await callTool(scope, exec, 'mc_run_behavior', { name: 'stuck_spin' });
    await waitFor(async () => (await callTool(scope, exec, 'mc_status')).activeBehavior?.behaviorName === 'stuck_spin');

    await rt.pollPerceptionNow();
    fakeNow += 46_000;
    await rt.pollPerceptionNow();

    const stallObs = scope._triggers.find((t) => t.meta?.wakeReason === 'watchdog-task-stall');
    assert.ok(stallObs !== undefined, '前景 Task 持续 45s 无位移应发出 watchdog-task-stall 提醒');
    await callTool(scope, exec, 'mc_stop_behavior', {});

    await adapter.leave(scope, 'done');
    await host.dispose();
  });

  // ---- 7 & 8. Playbook 供给、ActionLog 90s 折叠及 ACTION_BODY_UNKNOWN 竞态隔离 ----
  await test('7 & 8. Playbook 索引与 7 章节按需读取；ActionLog 90s 折叠与 ACTION_BODY_UNKNOWN 零错误隔离', async () => {
    const host = createCordisAutonomyTestHost(tempDir);
    const isolatedErrors = [];
    const fiber = host.mountPlugin(mcPlugin, {
      dataDir: tempDir,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      speechMinIntervalMs: 0,
      onIsolatedError: (eid, err, ctx) => isolatedErrors.push({ eid, err, ctx }),
      botFactory: async (cfg) => makeFakeAutonomyBot(cfg.username),
    });
    await fiber;
    const adapter = host.registeredAdapters.get('minecraft');
    assert.ok(adapter.playbook !== undefined, 'McGameAdapter 必须挂载 playbook 提供者');
    assert.deepEqual(adapter.speechChannel, { channel: 'minecraft', toolName: 'mc_say' });

    const idx = await adapter.playbook.getIndex('ent_pb');
    const requiredSuggested = [
      'modes_overview',
      'safety_guardrails',
      'help_etiquette',
      'survival_tools_and_crafting',
      'free_play',
    ];
    for (const req of requiredSuggested) {
      assert.ok(idx.suggestedSections.includes(req), `suggestedSections 应包含 ${req}`);
    }
    assert.ok(idx.guardrails.length >= 3);
    for (const g of idx.guardrails) {
      assert.ok([...g].length <= 200, `单条 guardrail 不得超过 200 码点（实际 ${[...g].length}）：${g}`);
    }
    for (const t of idx.topics) {
      assert.ok([...t.title].length <= 64, `topic.title 不得超过 64 码点（实际 ${[...t.title].length}）`);
      assert.ok([...t.summary].length <= 160, `topic.summary 不得超过 160 码点（实际 ${[...t.summary].length}）`);
    }
    const topicIds = idx.topics.map((t) => t.sectionId);
    for (const req of [
      'modes_overview',
      'safety_guardrails',
      'help_etiquette',
      'behavior_customization',
      'survival_tools_and_crafting',
      'collaboration_navigation_and_sleep',
      'free_play',
    ]) {
      assert.ok(topicIds.includes(req), `topics 应包含章节 ${req}`);
    }
    const serializedIndexChars = [...JSON.stringify(idx)].length;
    assert.ok(
      serializedIndexChars <= PLAY_PLAYBOOK_INDEX_MAX_CHARS,
      `Playbook 索引应简洁紧凑（实际 ${serializedIndexChars} > ${PLAY_PLAYBOOK_INDEX_MAX_CHARS}）`,
    );

    for (const secId of topicIds) {
      assert.equal(PLAY_PLAYBOOK_SECTION_ID_RE.test(secId), true);
      const sec = await adapter.playbook.getSection('ent_pb', secId);
      assert.ok(sec !== null, `章节 ${secId} 必须存在`);
      assert.ok([...sec.content].length > 50 && [...sec.content].length <= PLAY_PLAYBOOK_SECTION_MAX_CHARS);
      if (secId === 'help_etiquette') {
        assert.ok(sec.content.includes('mc_say') && sec.content.includes('ui_say') && sec.content.includes('stay_silent'));
        assert.equal(sec.content.includes('按普通文本'), false, 'help_etiquette 不得残留旧普通文本直出规则');
      }
    }
    assert.equal(await adapter.playbook.getSection('ent_pb', 'nonexistent'), null);

    const scope = host.createEntityScope('ent_log');
    await scope._fiber;
    const exec = host.makeExecContext('ent_log');
    await adapter.join(scope, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'arona_log' },
    });

    // 通过自定义连挖两次 oak_log 脚本测试 acquire 90s 折叠 + help 求助日志 + mode/task 日志
    const digTwiceCode = `
      export const meta = { name: 'dig_two_logs', description: 'dig 2 logs', params: {} };
      export async function run(api) {
        const d1 = await api.actions.dig({ position: { x: 2, y: 64, z: 0 }, blockName: 'oak_log' });
        const d2 = await api.actions.dig({ position: { x: 3, y: 64, z: 0 }, blockName: 'oak_log' });
        return { d1, d2 };
      }
    `;
    await callTool(scope, exec, 'mc_replace_behavior', {
      name: 'dig_two_logs',
      code: digTwiceCode,
      note: 'test acquire log collapse',
    });
    const runTask = await callTool(scope, exec, 'mc_run_behavior', { name: 'dig_two_logs' });
    await waitFor(
      async () =>
        (await callTool(scope, exec, 'mc_status')).recentOutcomes.some(
          (o) => o.runId === runTask.runId && o.status === 'completed',
        ),
      4000,
    );

    await callTool(scope, exec, 'mc_replace_behavior', {
      name: 'idle_kind_probe',
      code: `
        export const meta = { name: 'idle_kind_probe', description: 'idle kind probe', params: {} };
        export async function run(api) {
          while (!api.aborted) { await api.actions.wait({ ms: 40 }); }
          return { ok: true };
        }
      `,
    });
    await callTool(scope, exec, 'mc_set_idle', { name: 'idle_kind_probe' });
    const sayRes = await callTool(scope, exec, 'mc_say', { text: '能过来帮我看一下这边的地形吗？' });
    assert.deepEqual(sayRes, { sent: true, text: '能过来帮我看一下这边的地形吗？' });
    assert.equal(exec.concludeCalls.length, 1, 'mc_say 成功时应默认调用 concludeTurn()');

    assert.ok(host.actionLogs.some((e) => e.kind === 'mode'));
    assert.ok(host.actionLogs.some((e) => e.kind === 'task' && e.outcome === 'completed'));
    const acquireEntry = host.actionLogs.find((e) => e.collapseKey === 'mc:acquire:oak_log');
    assert.ok(acquireEntry !== undefined, 'dig 成功后必须写入 kind=acquire ActionLog');
    assert.equal(acquireEntry.count, 2, '90s 窗内两次同类采集应就地累加为 count=2');
    assert.ok(host.actionLogs.some((e) => e.kind === 'help'));
    assert.equal(isolatedErrors.length, 0);

    await adapter.leave(scope, 'done');
    await host.dispose();

    // 验证 ACTION_BODY_UNKNOWN 竞态被静默吞并，不触发 onIsolatedError
    const raceHost = createCordisAutonomyTestHost(tempDir, { throwActionBodyUnknown: true });
    const raceErrors = [];
    const raceFiber = raceHost.mountPlugin(mcPlugin, {
      dataDir: tempDir,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      speechMinIntervalMs: 0,
      onIsolatedError: (eid, err, ctx) => raceErrors.push({ eid, err, ctx }),
      botFactory: async (cfg) => makeFakeAutonomyBot(cfg.username),
    });
    await raceFiber;
    const raceAdapter = raceHost.registeredAdapters.get('minecraft');
    const raceScope = raceHost.createEntityScope('ent_race');
    await raceScope._fiber;
    const raceExec = raceHost.makeExecContext('ent_race');
    await raceAdapter.join(raceScope, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'arona_race' },
    });
    await callTool(raceScope, raceExec, 'mc_say', { text: '测试竞态隔离' });
    await callTool(raceScope, raceExec, 'mc_set_idle', { name: null });
    assert.equal(
      raceErrors.length,
      0,
      `ACTION_BODY_UNKNOWN 必须静默忽略，实际 errors=${JSON.stringify(raceErrors)}`,
    );
    await raceAdapter.leave(raceScope, 'done');
    await raceHost.dispose();
  });

  // ---- 9. MC5 微观察降噪矩阵：预防退避 / 冷却受击 / 日常叙事 / 常规完成零唤醒 ----
  await test('9. 微观察降噪：预防退避、冷却受击、磨损/距离/黄昏叙事及常规完成只记 ActionLog 不唤醒 LLM；伤危/断工具/失败仍唤醒', async () => {
    const noiseHost = createCordisAutonomyTestHost(tempDir);
    const noiseBots = new Map();
    // 可控时钟：反射冷却（on-damaged 800ms）与叙事冷却都读 `deps.now()`，
    // 注入后即可用「推进假时钟」代替真实 sleep，测到的是同一段冷却语义。
    //
    // 之所以这里能安全替换、而 `mc-p2-1-goals-combat-readiness.mjs` 的 test5h 不能：
    // 那边是**真实 35ms 定时器**驱动周期反射，冻结时钟但定时器照跑会让判据错乱；
    // 这里 `reflexIntervalMs: 0` 关掉周期泵，反射只由下面的显式
    // `pumpReflexNow()` 触发，而 `src/reflex/pump.ts:288` 是
    // `const nowMs = deps.now()` 后把这个值传给所有 `engine.observe(sig, nowMs)`，
    // 所以 `ReflexEngine` 的 `lastFiredAt` / `#lastDamagedObsAtMs` 比较全部走假时钟。
    // 改动这段前请先确认上面两条前提仍然成立。
    let noiseNow = Date.now();
    const fiber = noiseHost.mountPlugin(mcPlugin, {
      dataDir: tempDir,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => noiseNow,
      botFactory: async (cfg) => {
        const b = makeFakeAutonomyBot(cfg.username);
        // 放置近距离敌对僵尸用于触发 on-threat-nearby 预防退避，不触发受伤
        b.entities['202'] = {
          id: 202,
          name: 'zombie',
          displayName: 'Zombie',
          type: 'mob',
          kind: 'hostile',
          position: { x: 0, y: 64, z: -2.0 },
        };
        noiseBots.set(cfg.username, b);
        return b;
      },
    });
    await fiber;

    const noiseAdapter = noiseHost.registeredAdapters.get('minecraft');
    const noiseScope = noiseHost.createEntityScope('ent_noise');
    await noiseScope._fiber;
    const noiseExec = noiseHost.makeExecContext('ent_noise');

    await noiseAdapter.join(noiseScope, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'arona_noise' },
    });
    const rtNoise = noiseAdapter.getRuntime('ent_noise');
    const botNoise = noiseBots.get('arona_noise');
    await callTool(noiseScope, noiseExec, 'mc_run_behavior', { name: 'accompany' });
    await waitFor(
      async () => (await callTool(noiseScope, noiseExec, 'mc_status')).activeBehavior?.behaviorName === 'accompany',
      2000,
    );

    // (a) 预防性 on-threat-nearby 退避：记 ActionLog (salience=normal)，发 0 条 observation
    const obsBeforeThreat = noiseScope._triggers.length;
    await rtNoise.pumpReflexNow();
    const threatLogs = noiseHost.actionLogs.filter((e) => e.collapseKey === 'mc:reflex:on-threat-nearby');
    assert.ok(threatLogs.length >= 1, '预防性退避应记入 ActionLog');
    assert.equal(threatLogs[0].salience, 'normal');
    const threatObs = noiseScope._triggers
      .slice(obsBeforeThreat)
      .filter((t) => t.sourceKind === 'observation' && t.meta?.kind === 'reflex');
    assert.equal(threatObs.length, 0, '预防性无受伤退避绝不发送 LLM observation 唤醒');

    // 移除近身僵尸并推进假时钟跨过反射 cooldown（on-threat-nearby 600ms / on-damaged 800ms）
    // 与 500ms 受伤去重窗口，后再测真实受伤 + 8s 叙事冷却内的二次受伤。
    //
    // 原本此处是两个真实 `setTimeout(1250)`，合计 2.5s 白等。改为推进注入时钟后，
    // 覆盖的仍是同一段冷却语义（`ReflexEngine` 的 `now - lastFiredAt < cooldownMs` 与
    // `#lastDamagedObsAtMs` 的 8s 窗口都以 `deps.now()` 为准），断言一条未减。
    delete botNoise.entities['202'];
    await waitFor(() => rtNoise.state !== 'reflex-active', 3000);
    noiseNow += 1250;

    // (b) 真实受击：第 1 次发 high/normal observation；8s 冷却内第 2 次受击记 ActionLog 但发 0 observation
    const zombieAttacker = { id: 202, name: 'zombie', type: 'mob' };
    const obsBeforeHit1 = noiseScope._triggers.length;
    botNoise.health = 16;
    botNoise.emit('entityHurt', botNoise.entity, zombieAttacker);
    await new Promise((r) => setTimeout(r, 80));
    await rtNoise.pumpReflexNow();
    const hit1Obs = noiseScope._triggers
      .slice(obsBeforeHit1)
      .filter((t) => t.sourceKind === 'observation' && t.meta?.reflexChannel === 'on-damaged');
    assert.equal(hit1Obs.length, 1, '第 1 次真实受击必须发出 1 条 on-damaged observation');

    // 推进到「已过 800ms 反射冷却、但仍在 8s 叙事冷却内」的窗口后再次受击
    noiseNow += 1250;
    const logsBeforeHit2 = noiseHost.actionLogs.find((e) => e.collapseKey === 'mc:reflex:on-damaged')?.count ?? 0;
    const obsBeforeHit2 = noiseScope._triggers.length;
    botNoise.health = 14;
    botNoise.emit('entityHurt', botNoise.entity, zombieAttacker);
    await new Promise((r) => setTimeout(r, 80));
    await rtNoise.pumpReflexNow();
    const hit2Obs = noiseScope._triggers
      .slice(obsBeforeHit2)
      .filter((t) => t.sourceKind === 'observation' && t.meta?.reflexChannel === 'on-damaged');
    assert.equal(hit2Obs.length, 0, '8s reflex.escape 冷却期内再次受击不得再发 observation 唤醒');
    const logsAfterHit2 = noiseHost.actionLogs.find((e) => e.collapseKey === 'mc:reflex:on-damaged')?.count ?? 0;
    assert.equal(logsAfterHit2, logsBeforeHit2 + 1, '冷却期内第 2 次受击必须真实触发 on-damaged 并累加 ActionLog count');

    // (b2) 核验同优先级 (90) 竞争：近距敌对僵尸（on-threat-nearby）与未知受击（on-unknown-damage, oneShot）同泵触发时 on-unknown-damage 胜出
    const tieScope = noiseHost.createEntityScope('ent_tie');
    await tieScope._fiber;
    await noiseAdapter.join(tieScope, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'arona_tie' },
    });
    const rtTie = noiseAdapter.getRuntime('ent_tie');
    const botTie = noiseBots.get('arona_tie');
    botTie.health = 17;
    botTie.emit('entityHurt', botTie.entity);
    await new Promise((r) => setTimeout(r, 80));
    await rtTie.pumpReflexNow();
    const tieObs = tieScope._triggers.filter(
      (t) => t.sourceKind === 'observation' && t.meta?.reflexChannel === 'on-unknown-damage',
    );
    assert.equal(tieObs.length, 1, '同优先级 90 下 oneShot=true 的 on-unknown-damage 必须优先于 on-threat-nearby 唤醒');
    await noiseAdapter.leave(tieScope, 'done');

    // (c) 日常琐碎叙事（tool.wear / companion.distance）仅记 ActionLog 不发 observation；
    //     入夜里程碑（world.dusk）与紧急叙事（vitals.critical / tool.broke）按静默高显著契约唤醒 + 记 ActionLog
    await rtNoise.pollPerceptionNow();
    botNoise.heldItem = { name: 'iron_pickaxe', count: 1, maxDurability: 250, durabilityUsed: 247 };
    botNoise.time = { timeOfDay: 12_500, day: 1 };
    botNoise.entities['201'].position = { x: 50, y: 64, z: 0 };
    const obsBeforeRoutineNar = noiseScope._triggers.length;
    await rtNoise.pollPerceptionNow();
    const routineNarObs = noiseScope._triggers
      .slice(obsBeforeRoutineNar)
      .filter((t) => t.sourceKind === 'observation' && t.meta?.channel === 'minecraft');
    assert.equal(
      routineNarObs.some((t) => t.meta?.category === 'tool.wear' || t.meta?.category === 'companion.distance'),
      false,
      'tool.wear / companion.distance 绝不发送 LLM observation 唤醒',
    );
    const duskMilestoneObs = routineNarObs.filter((t) => t.meta?.category === 'world.dusk');
    assert.equal(duskMilestoneObs.length, 1, 'world.dusk 里程碑应发 1 条静默高显著 observation');
    assert.equal(duskMilestoneObs[0].meta?.milestone, true);
    assert.ok(noiseHost.actionLogs.some((e) => e.collapseKey === 'mc:narrative:tool.wear'));
    assert.ok(noiseHost.actionLogs.some((e) => e.collapseKey === 'mc:narrative:world.dusk'));
    assert.ok(noiseHost.actionLogs.some((e) => e.collapseKey === 'mc:narrative:companion.distance'));

    botNoise.heldItem = null;
    botNoise.health = 3;
    const obsBeforeUrgentNar = noiseScope._triggers.length;
    await rtNoise.pollPerceptionNow();
    const urgentObs = noiseScope._triggers
      .slice(obsBeforeUrgentNar)
      .filter((t) => t.sourceKind === 'observation');
    assert.ok(
      urgentObs.some((t) => t.meta?.category === 'vitals.critical') &&
        urgentObs.some((t) => t.meta?.category === 'tool.broke'),
      'vitals.critical 与 tool.broke 必须保留 LLM observation 唤醒',
    );
    assert.ok(
      noiseHost.actionLogs.some((e) => e.collapseKey === 'mc:narrative:vitals.critical' && e.salience === 'critical'),
      'health<=4 时 ActionLog 必须保留 critical 显著度（不降级为 high）',
    );
    assert.ok(
      noiseHost.actionLogs.some((e) => e.collapseKey === 'mc:narrative:tool.broke' && e.salience === 'high'),
    );

    // (d) 常规 completed 行为不发 observation；failed 行为必须发 observation
    await callTool(noiseScope, noiseExec, 'mc_stop_behavior', { includeIdle: true });
    const logsBeforeCompleted = noiseHost.actionLogs.length;
    const obsBeforeCompleted = noiseScope._triggers.length;
    const okRun = await callTool(noiseScope, noiseExec, 'mc_run_behavior', { name: 'look_around' });
    assert.equal(okRun.ok, true);
    await waitFor(
      async () =>
        (await callTool(noiseScope, noiseExec, 'mc_status')).recentOutcomes.some(
          (o) => o.runId === okRun.runId && o.status === 'completed',
        ) &&
        noiseHost.actionLogs
          .slice(logsBeforeCompleted)
          .some((e) => e.activityName === 'look_around' && e.outcome === 'completed'),
      3000,
    );
    const completedBehObs = noiseScope._triggers
      .slice(obsBeforeCompleted)
      .filter((t) => t.sourceKind === 'observation' && t.meta?.kind === 'behavior');
    assert.equal(completedBehObs.length, 0, '常规 completed 行为结束绝不发送 LLM observation');

    const repFail = await callTool(noiseScope, noiseExec, 'mc_replace_behavior', {
      name: 'failing_probe',
      code: `
        export const meta = { name: 'failing_probe', description: 'fails once', params: {} };
        export async function run() { throw new Error('intentional-failure'); }
      `.trimStart(),
    });
    assert.equal(repFail.ok, true);
    const logsBeforeFailed = noiseHost.actionLogs.length;
    const obsBeforeFailed = noiseScope._triggers.length;
    const failRun = await callTool(noiseScope, noiseExec, 'mc_run_behavior', { name: 'failing_probe' });
    assert.equal(failRun.ok, true);
    await waitFor(
      async () =>
        (await callTool(noiseScope, noiseExec, 'mc_status')).recentOutcomes.some(
          (o) => o.runId === failRun.runId && o.status === 'failed',
        ) &&
        noiseHost.actionLogs
          .slice(logsBeforeFailed)
          .some((e) => e.activityName === 'failing_probe' && e.outcome === 'failed') &&
        noiseScope._triggers
          .slice(obsBeforeFailed)
          .some((t) => t.sourceKind === 'observation' && t.meta?.kind === 'behavior' && t.meta?.runId === failRun.runId),
      3000,
    );
    const failedBehObs = noiseScope._triggers
      .slice(obsBeforeFailed)
      .filter((t) => t.sourceKind === 'observation' && t.meta?.kind === 'behavior' && t.meta?.runId === failRun.runId);
    assert.equal(failedBehObs.length, 1, 'failed 行为异常必须发出 observation 提醒');
    assert.equal(failedBehObs[0].meta.status, 'failed');

    // (e) completed 但返回 outcome_unknown 仍必须诚实发出 observation
    const repUnknown = await callTool(noiseScope, noiseExec, 'mc_replace_behavior', {
      name: 'unknown_probe',
      code: `
        export const meta = { name: 'unknown_probe', description: 'returns outcome_unknown', params: {} };
        export async function run() { return { ok: false, reason: 'outcome_unknown' }; }
      `.trimStart(),
    });
    assert.equal(repUnknown.ok, true);
    const logsBeforeUnknown = noiseHost.actionLogs.length;
    const obsBeforeUnknown = noiseScope._triggers.length;
    const unknownRun = await callTool(noiseScope, noiseExec, 'mc_run_behavior', { name: 'unknown_probe' });
    assert.equal(unknownRun.ok, true);
    await waitFor(
      async () =>
        (await callTool(noiseScope, noiseExec, 'mc_status')).recentOutcomes.some(
          (o) => o.runId === unknownRun.runId && o.status === 'completed',
        ) &&
        noiseHost.actionLogs
          .slice(logsBeforeUnknown)
          .some((e) => e.activityName === 'unknown_probe' && e.outcome === 'failed') &&
        noiseScope._triggers
          .slice(obsBeforeUnknown)
          .some((t) => t.sourceKind === 'observation' && t.meta?.kind === 'behavior' && t.meta?.runId === unknownRun.runId),
      3000,
    );
    const unknownBehObs = noiseScope._triggers
      .slice(obsBeforeUnknown)
      .filter((t) => t.sourceKind === 'observation' && t.meta?.kind === 'behavior' && t.meta?.runId === unknownRun.runId);
    assert.equal(unknownBehObs.length, 1, 'outcome_unknown 行为终态不得被静默吞并，必须发出 observation');

    await noiseAdapter.leave(noiseScope, 'done');
    await noiseHost.dispose();
  });

  // ---- 10. 视线检测 (findPlayer gaze)、双锚点 McSupervisor 看门狗与 Cordis actions.escapePit 护栏 ----
  await test('10. 玩家视线注视/下蹲感知、双锚点 McSupervisor 防乒乓与 Cordis escapePit 护栏及自放块登记', async () => {
    // (a) McSupervisor 双锚点（恢复前 B + 恢复后 A）与 2 次非 noteProgress 复位上限验证
    let supNow = 1000;
    const sup = new McSupervisor({
      stuckTimeoutMs: 1000,
      now: () => supNow,
    });
    sup.evaluateWatchdog({ activeModeRunning: true, suspended: false, position: { x: 0, y: 64, z: 0 } });
    supNow += 1050;
    const rec1 = sup.evaluateWatchdog({ activeModeRunning: true, suspended: false, position: { x: 0, y: 64, z: 0 } });
    assert.equal(rec1.state, 'recover');

    // 恢复期间暂停宽限计时；完成后落恢复后锚点 A = (0.6, 64, 0)
    supNow += 800;
    assert.equal(
      sup.evaluateWatchdog({ activeModeRunning: true, suspended: false, position: { x: 0.6, y: 64, z: 0 } }).state,
      'ok',
    );
    sup.markRecoveryCompleted({ x: 0.6, y: 64, z: 0 });

    // 乒乓震荡场景：退到 (-0.5, 64, 0) 距 A(0.6) 为 1.1m >= 1.0，但距恢复前锚 B(0) 仅 0.5m < 1.0 -> 宽限期满必须判 stuck
    supNow += 150;
    assert.equal(
      sup.evaluateWatchdog({ activeModeRunning: true, suspended: false, position: { x: -0.5, y: 64, z: 0 } }).state,
      'ok',
    );
    supNow += 150;
    assert.equal(
      sup.evaluateWatchdog({ activeModeRunning: true, suspended: false, position: { x: -0.5, y: 64, z: 0 } }).state,
      'stuck',
    );

    // 真正脱困（同时离开 B(0) 和 A(0.6) >= 1.0m）最多允许 2 次无 noteProgress 复位，第 3 次收敛到 stuck
    const sup2 = new McSupervisor({ stuckTimeoutMs: 1000, now: () => supNow });
    for (const [cycle, escapeX] of [
      [1, 3.0],
      [2, 6.0],
      [3, 9.0],
    ]) {
      const baseX = (cycle - 1) * 3.0;
      sup2.evaluateWatchdog({ activeModeRunning: true, suspended: false, position: { x: baseX, y: 64, z: 0 } });
      supNow += 1050;
      const r = sup2.evaluateWatchdog({ activeModeRunning: true, suspended: false, position: { x: baseX, y: 64, z: 0 } });
      assert.equal(r.state, 'recover');
      sup2.markRecoveryCompleted({ x: baseX + 0.6, y: 64, z: 0 });
      supNow += 50;
      const post = sup2.evaluateWatchdog({
        activeModeRunning: true,
        suspended: false,
        position: { x: escapeX, y: 64, z: 0 },
      });
      assert.equal(post.state, 'ok');
      if (cycle === 3) {
        supNow += 300;
        const capped = sup2.evaluateWatchdog({
          activeModeRunning: true,
          suspended: false,
          position: { x: escapeX, y: 64, z: 0 },
        });
        assert.equal(capped.state, 'stuck', '连续 2 次无 noteProgress 复位后第 3 次必须封顶判 stuck');
      }
    }

    // 过期 markRecoveryCompleted 守卫：恢复期间调用 noteProgress 或 resetWatchdog 后，迟到的 markRecoveryCompleted 绝不能写入新模式宽限期
    const sup3 = new McSupervisor({ stuckTimeoutMs: 1000, now: () => supNow });
    sup3.evaluateWatchdog({ activeModeRunning: true, suspended: false, position: { x: 0, y: 64, z: 0 } });
    supNow += 1050;
    assert.equal(
      sup3.evaluateWatchdog({ activeModeRunning: true, suspended: false, position: { x: 0, y: 64, z: 0 } }).state,
      'recover',
    );
    sup3.noteProgress({ x: 0, y: 64, z: 0 });
    sup3.markRecoveryCompleted({ x: 0.2, y: 64, z: 0 });
    supNow += 350;
    assert.equal(
      sup3.evaluateWatchdog({ activeModeRunning: true, suspended: false, position: { x: 0.2, y: 64, z: 0 } }).state,
      'ok',
      'noteProgress 之后迟到的 markRecoveryCompleted 绝不能让看门狗在 350ms 后误判 stuck',
    );

    // (b) Cordis 全链路：findPlayer 注视角 (lookingAtSelf + crouching) 与 actions.escapePit 护栏
    const host = createCordisAutonomyTestHost(tempDir);
    const bots = new Map();
    const fiber = host.mountPlugin(mcPlugin, {
      dataDir: tempDir,
      defaultMode: 'idle',
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      speechMinIntervalMs: 0,
      botFactory: async (cfg) => {
        const b = makeFakeAutonomyBot(cfg.username, {
          x: 0.5,
          y: 62,
          z: 0.5,
          steveX: 4.5,
          steveZ: 0.5,
          items: [],
          placedBlockName: 'dirt',
          jumpRaisesY: true,
          digDropsIntoInventory: true,
        });
        // 构建 (0,62,0) 四周 2 格深坑：先清空默认方块（含 0,63,0 头高草块），y=60..61 stone 坑底；周围四壁用受保护 chest 堵死
        b._blocks.clear();
        for (let x = -3; x <= 3; x += 1) {
          for (let z = -3; z <= 3; z += 1) {
            b._blocks.set(`${x},60,${z}`, {
              name: 'stone',
              diggable: true,
              boundingBox: 'block',
              position: makeFakeVec(x, 60, z),
            });
            b._blocks.set(`${x},61,${z}`, {
              name: 'stone',
              diggable: true,
              boundingBox: 'block',
              position: makeFakeVec(x, 61, z),
            });
            if (x !== 0 || z !== 0) {
              for (const y of [62, 63]) {
                b._blocks.set(`${x},${y},${z}`, {
                  name: 'chest',
                  diggable: true,
                  boundingBox: 'block',
                  position: makeFakeVec(x, y, z),
                });
              }
            }
          }
        }
        bots.set(cfg.username, b);
        return b;
      },
    });
    await fiber;
    const adapter = host.registeredAdapters.get('minecraft');
    const scope = host.createEntityScope('ent_gaze_pit');
    await scope._fiber;
    const exec = host.makeExecContext('ent_gaze_pit');

    await adapter.join(scope, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'arona_gaze_pit' },
    });
    const bot = bots.get('arona_gaze_pit');

    await callTool(scope, exec, 'mc_replace_behavior', {
      name: 'probe_gaze_and_pit',
      code: `
        export const meta = { name: 'probe_gaze_and_pit', description: 'probe gaze or pit', params: { mode: { type: 'string', default: 'gaze' } } };
        export async function run(api, params) {
          if (params.mode === 'gaze') {
            const p = await api.sense.findPlayer({ name: 'Steve' });
            return { ok: true, player: p };
          }
          const esc = await api.actions.escapePit({ targetPosition: { x: 4.5, y: 64, z: 0.5 }, maxPillars: 3, allowHarvest: true });
          return { ok: esc.outcome === 'success', escapeRes: esc };
        }
      `,
    });

    // 1) 注视探测：Steve 在 +X=4.5, y=64 朝 -X (yaw = Math.PI/2, pitch = -0.1) 看向身处 y=62 的 bot 并下蹲
    bot._steveEntity.headYaw = Math.PI / 2;
    bot._steveEntity.pitch = -0.1;
    bot._steveEntity.crouching = true;
    const gazeOnRun = await callTool(scope, exec, 'mc_run_behavior', {
      name: 'probe_gaze_and_pit',
      params: { mode: 'gaze' },
    });
    await waitFor(
      async () =>
        (await callTool(scope, exec, 'mc_status')).recentOutcomes.some((o) => o.runId === gazeOnRun.runId),
      3000,
    );
    const gazeOnOutcome = (await callTool(scope, exec, 'mc_status')).recentOutcomes.find(
      (o) => o.runId === gazeOnRun.runId,
    );
    assert.equal(gazeOnOutcome.output.player.lookingAtSelf, true);
    assert.ok(gazeOnOutcome.output.player.gazeDot >= 0.94);
    assert.equal(gazeOnOutcome.output.player.crouching, true);

    // 2) 转头背向 (-X 改为 +X: yaw = -Math.PI/2) -> lookingAtSelf=false
    bot._steveEntity.headYaw = -Math.PI / 2;
    bot._steveEntity.pitch = 0;
    bot._steveEntity.crouching = false;
    const gazeOffRun = await callTool(scope, exec, 'mc_run_behavior', {
      name: 'probe_gaze_and_pit',
      params: { mode: 'gaze' },
    });
    await waitFor(
      async () =>
        (await callTool(scope, exec, 'mc_status')).recentOutcomes.some((o) => o.runId === gazeOffRun.runId),
      3000,
    );
    const gazeOffOutcome = (await callTool(scope, exec, 'mc_status')).recentOutcomes.find(
      (o) => o.runId === gazeOffRun.runId,
    );
    assert.equal(gazeOffOutcome.output.player.lookingAtSelf, false);
    assert.equal(gazeOffOutcome.output.player.crouching, false);

    // 3) 仅受保护 chest 包围 + 空背包 -> escapePit 拒挖受保护箱子并返回 no_cheap_materials
    const blockedPitRun = await callTool(scope, exec, 'mc_run_behavior', {
      name: 'probe_gaze_and_pit',
      params: { mode: 'pit' },
    });
    await waitFor(
      async () =>
        (await callTool(scope, exec, 'mc_status')).recentOutcomes.some((o) => o.runId === blockedPitRun.runId),
      3000,
    );
    const blockedOutcome = (await callTool(scope, exec, 'mc_status')).recentOutcomes.find(
      (o) => o.runId === blockedPitRun.runId,
    );
    assert.equal(blockedOutcome.output.escapeRes.reason, 'no_cheap_materials');
    assert.equal(bot._digCalls.length, 0, '受保护箱子不得被现采破坏');

    // 4) (-1,63,0) 变为天然草方块（并将其周围 5 格替换为天然 stone，顶封 (-1,64,0) stone 使挖开侧壁后仍需垫高且不触及其余三面 chest 支撑），允许安全现采 1 块并垫高脱坑 + 写入 ActionLog
    bot._blocks.set('-1,63,0', {
      name: 'grass_block',
      diggable: true,
      boundingBox: 'block',
      position: makeFakeVec(-1, 63, 0),
    });
    for (const [sx, sy, sz] of [
      [-1, 64, 0],
      [-1, 62, 0],
      [-2, 63, 0],
      [-1, 63, 1],
      [-1, 63, -1],
    ]) {
      bot._blocks.set(`${sx},${sy},${sz}`, {
        name: 'stone',
        diggable: true,
        boundingBox: 'block',
        position: makeFakeVec(sx, sy, sz),
      });
    }
    const logsBeforePit = host.actionLogs.length;
    const escapedPitRun = await callTool(scope, exec, 'mc_run_behavior', {
      name: 'probe_gaze_and_pit',
      params: { mode: 'pit' },
    });
    await waitFor(
      async () =>
        (await callTool(scope, exec, 'mc_status')).recentOutcomes.some((o) => o.runId === escapedPitRun.runId),
      4000,
    );
    const escapedOutcome = (await callTool(scope, exec, 'mc_status')).recentOutcomes.find(
      (o) => o.runId === escapedPitRun.runId,
    );
    assert.equal(escapedOutcome.output.ok, true);
    assert.equal(escapedOutcome.output.escapeRes.output.escaped, true);
    assert.equal(escapedOutcome.output.escapeRes.output.harvestedBlocks, 1);
    assert.equal(escapedOutcome.output.escapeRes.output.pillarsPlaced, 1);
    assert.equal(bot._digCalls.length, 1);
    assert.equal(bot._digCalls[0].name, 'grass_block');
    assert.equal(bot._placeCalls.length, 1);
    assert.ok(
      host.actionLogs
        .slice(logsBeforePit)
        .some((e) => e.collapseKey === 'mc:safety:pit-escape' && e.outcome === 'completed'),
      '脱坑成功应写入 ActionLog mc:safety:pit-escape',
    );

    await adapter.leave(scope, 'done');
    await host.dispose();
  });

  // ---- 11. 4 邻开阔方向看门狗探测、findSafeSpot/emote Cordis 集成、leashRadius=20 保活与垂直脱坑防打断 ----
  await test('11. 4 邻开阔方向看门狗探测、findSafeSpot/emote Cordis 集成、20 格舒适区保活与垂直脱坑保活', async () => {
    let fakeNow = 10_000;
    const host = createCordisAutonomyTestHost(tempDir);
    const bots = new Map();
    const fiber = host.mountPlugin(mcPlugin, {
      dataDir: tempDir,
      stuckTimeoutMs: 600,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      now: () => fakeNow,
      botFactory: async (cfg) => {
        const b = makeFakeAutonomyBot(cfg.username, {
          x: 0.5,
          y: 64,
          z: 0.5,
          steveX: 13.5,
          steveZ: 0.5,
          moveOnStepBack: false,
          freezeMovement: true,
        });
        // 西(-X)/北(-Z)/南(+Z) 全砌 stone 实壁，仅东(+X) 保持空气+草方地面，检验 bestDir 定向脱困
        for (let x = -2; x <= 6; x += 1) {
          for (let z = -2; z <= 6; z += 1) {
            b._blocks.set(`${x},63,${z}`, {
              name: 'grass_block',
              diggable: true,
              boundingBox: 'block',
              position: makeFakeVec(x, 63, z),
            });
          }
        }
        for (const [wx, wy, wz] of [
          [-1, 64, 0], [-1, 65, 0],
          [0, 64, -1], [0, 65, -1],
          [0, 64, 1], [0, 65, 1],
        ]) {
          b._blocks.set(`${wx},${wy},${wz}`, {
            name: 'stone',
            diggable: true,
            boundingBox: 'block',
            position: makeFakeVec(wx, wy, wz),
          });
        }
        const origCtrl = b.setControlState.bind(b);
        b.setControlState = (ctrl, on) => {
          origCtrl(ctrl, on);
          // look() 使 bot 面向西(-X) 时按 back 会朝东(+X)退步
          if (ctrl === 'back' && on && b._state.yaw > 0) {
            b._state.x += 0.9;
          }
        };
        bots.set(cfg.username, b);
        return b;
      },
    });
    await fiber;
    const adapter = host.registeredAdapters.get('minecraft');
    const scope = host.createEntityScope('ent_dir_emote');
    await scope._fiber;
    const exec = host.makeExecContext('ent_dir_emote');

    await adapter.join(scope, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'arona_dir_emote' },
    });
    const rt = adapter.getRuntime('ent_dir_emote');
    const bot = bots.get('arona_dir_emote');

    // (a) 切至 accompany(leashRadius=20)，Steve 在 13.0 格处（>12 但 <=20）不得触发 watchdog-task-stall
    await callTool(scope, exec, 'mc_run_behavior', {
      name: 'accompany',
      params: { leashRadius: 20, distance: 4, pollIntervalMs: 150 },
    });
    const looksBeforeAccompany = bot._lookCalls.length;
    await waitFor(() => bot._lookCalls.length >= looksBeforeAccompany + 1, 2000);
    await rt.pollPerceptionNow();
    fakeNow += 400;
    await waitFor(() => bot._lookCalls.length >= looksBeforeAccompany + 2, 2000);
    await rt.pollPerceptionNow();
    assert.equal(scope._triggers.some((t) => t.meta?.wakeReason === 'watchdog-task-stall'), false, 'leashRadius=20 时 13.0 格互动不应误判 stuck');
    assert.equal(bot._controlCalls.some((c) => c.ctrl === 'back'), false);

    // (c) 通过 Cordis 沙箱实测 findSafeSpot 与 emote
    const replaceSocialProbe = await callTool(scope, exec, 'mc_replace_behavior', {
      name: 'cordis_social_probe',
      code: `
        export const meta = { name: 'cordis_social_probe', description: 'probe safe spot & emote', params: {} };
        export async function run(api) {
          const spot = await api.sense.findSafeSpot({ around: { x: 3, y: 64, z: 3 }, minRadius: 1.5, maxRadius: 3.5, avoidSelfRadius: 0 });
          const em = await api.actions.emote({ kind: 'crouch_nod', position: { x: 16, y: 65.6, z: 0.5 } });
          return { ok: true, spot, em };
        }
      `,
    });
    assert.equal(
      replaceSocialProbe.ok,
      true,
      `mc_replace_behavior('cordis_social_probe') 应成功，实测：${JSON.stringify(replaceSocialProbe)}`,
    );
    const probeRun = await callTool(scope, exec, 'mc_run_behavior', { name: 'cordis_social_probe' });
    await waitFor(
      async () =>
        (await callTool(scope, exec, 'mc_status')).recentOutcomes.some((o) => o.runId === probeRun.runId),
      3000,
    );
    const probeOut = (await callTool(scope, exec, 'mc_status')).recentOutcomes.find(
      (o) => o.runId === probeRun.runId,
    );
    assert.equal(probeOut.output.ok, true);
    assert.equal(probeOut.output.spot.found, true);
    assert.equal(probeOut.output.em.outcome, 'success');
    assert.ok(bot._controlCalls.some((c) => c.ctrl === 'sneak' && c.on === true));
    assert.ok(bot._controlCalls.some((c) => c.ctrl === 'sneak' && c.on === false));

    // 垂直脱坑验证（独立 3 格深坑）：escapePit 正常执行垫高脱坑
    const pitHost = createCordisAutonomyTestHost(tempDir);
    let pitNow = 20_000;
    const pitBots = new Map();
    const pitFiber = pitHost.mountPlugin(mcPlugin, {
      dataDir: tempDir,
      stuckTimeoutMs: 600,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      now: () => pitNow,
      botFactory: async (cfg) => {
        const pb = makeFakeAutonomyBot(cfg.username, {
          x: 0.5,
          y: 62,
          z: 0.5,
          steveX: 6.5,
          steveZ: 0.5,
          items: [{ name: 'dirt', count: 6 }],
          placedBlockName: 'dirt',
          jumpRaisesY: true,
        });
        pb._blocks.clear();
        for (let x = -3; x <= 3; x += 1) {
          for (let z = -3; z <= 3; z += 1) {
            pb._blocks.set(`${x},60,${z}`, { name: 'stone', diggable: true, boundingBox: 'block', position: makeFakeVec(x, 60, z) });
            pb._blocks.set(`${x},61,${z}`, { name: 'stone', diggable: true, boundingBox: 'block', position: makeFakeVec(x, 61, z) });
            if (x !== 0 || z !== 0) {
              for (const y of [62, 63, 64]) {
                pb._blocks.set(`${x},${y},${z}`, { name: 'stone', diggable: true, boundingBox: 'block', position: makeFakeVec(x, y, z) });
              }
            }
          }
        }
        const origPlace = pb.placeBlock.bind(pb);
        pb.placeBlock = async (ref, face) => {
          pitNow += 400;
          await rtPit.pollPerceptionNow();
          await origPlace(ref, face);
        };
        pitBots.set(cfg.username, pb);
        return pb;
      },
    });
    await pitFiber;
    const pitAdapter = pitHost.registeredAdapters.get('minecraft');
    const pitScope = pitHost.createEntityScope('ent_v_pit');
    await pitScope._fiber;
    const pitExec = pitHost.makeExecContext('ent_v_pit');
    await pitAdapter.join(pitScope, { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'arona_v_pit' } });
    const rtPit = pitAdapter.getRuntime('ent_v_pit');
    await callTool(pitScope, pitExec, 'mc_replace_behavior', {
      name: 'v_pit_mode',
      code: `
        export const meta = { name: 'v_pit_mode', description: 'vertical escape mode', params: {} };
        export async function run(api) {
          const esc = await api.actions.escapePit({ targetPosition: { x: 6.5, y: 65, z: 0.5 }, maxPillars: 3 });
          return { ok: esc.outcome === 'success', esc };
        }
      `,
    });
    await callTool(pitScope, pitExec, 'mc_run_behavior', { name: 'v_pit_mode' });
    await waitFor(() => pitHost.actionLogs.some((e) => e.collapseKey === 'mc:safety:pit-escape'), 5000);
    assert.equal(pitScope._triggers.some((t) => t.meta?.wakeReason === 'watchdog-task-stall'), false);
    await pitAdapter.leave(pitScope, 'done');
    await pitHost.dispose();

    await adapter.leave(scope, 'done');
    await host.dispose();
  });
} finally {
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
}

console.log('');
console.log(`=== M1-B 测试汇总：${passed}/${total} 通过，${failures.length} 失败 ===`);
if (failures.length > 0) {
  process.exit(1);
}
