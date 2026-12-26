#!/usr/bin/env node
/**
 * 离线回归测试 MC29：Wave 2 Part B 专项验收
 *   - A2.1: mc_say 归一化 sha256 collapseKey（不同坐标/承诺独立、规范化重复消息折叠）；
 *   - A2.3: errorSignature 归一化、adapter.ts #recordAction 透传、连续同源失败 >= 3 触发 mc_status 熔断提示及成功清零；
 *   - A2.4: 任务/持续模式观察生命周期元数据（actionSlot / monotonic runSeq / runId / runStartedAtMs / runStatus / activeRunId / latestRunId / expiresAtMs / supersedeIfActive）、低优先级观测 coalesceKey、非负整数 occurredAtMs/createdAtMs；
 *   - A2.5: < 0.1ms 纯内存玩家视线 Raycast（3D DDA + 实体 AABB + headYaw/pitch + 潜行眼高 1.27/1.62 + 排己 + 仅挂载入站聊天观察、严禁污染 mc-world-view）。
 *
 * 运行：node tests/mc-wave2-context-raycast.mjs
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Context } from '@deepseek-ai/cordis';
import {
  PLAY_ACTION_LOG_COLLAPSE_KEY_MAX_CHARS,
  PLAY_ACTION_LOG_ERROR_SIGNATURE_MAX_CHARS,
} from '@wisp/play-api';
import { compileSchema, validateValue } from '@wisp/plugin-api';
import mcPlugin, {
  BEHAVIOR_API_REFERENCE,
  BehaviorScriptStore,
  CharacterRuntime,
  McConnection,
  PerEntityHaltBarrier,
  WorkerScriptRunner,
  computeMcSayCollapseKey,
  formatMcReadableName,
  loadBuiltinBehaviors,
  makeMineflayerFactory,
  normalizeMcErrorSignature,
  raycastPlayerGaze,
  raycastSpeakerGazeFromBot,
} from '../dist/index.js';
import { McNarrativeTracker } from '../dist/perception/narrative.js';
import { McReflexChannels } from '../dist/reflex/channels.js';
import { GazeHotspotTracker, resolveSpeakerEntity } from '../dist/perception/player-gaze-raycast.js';

let total = 0;
let passed = 0;
const failures = [];

async function test(title, fn) {
  total += 1;
  const t0 = Date.now();
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${title}  (${Date.now() - t0}ms)`);
  } catch (err) {
    failures.push({ title, err });
    console.error(`FAIL  ${title}  (${Date.now() - t0}ms)`);
    console.error(err);
  }
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(await predicate());
}

function makeVec(x, y, z) {
  return {
    x,
    y,
    z,
    floored() {
      return makeVec(Math.floor(x), Math.floor(y), Math.floor(z));
    },
    offset(dx, dy, dz) {
      return makeVec(x + dx, y + dy, z + dz);
    },
    distanceTo(other) {
      return Math.hypot(x - other.x, y - other.y, z - other.z);
    },
    clone() {
      return makeVec(x, y, z);
    },
  };
}

function keyOf(x, y, z) {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
}

function makeBlock(name, x, y, z, extra = {}) {
  const isPassable = name === 'air' || name === 'cave_air' || name === 'void_air';
  return {
    name,
    type: extra.type ?? (isPassable ? 0 : 1),
    diggable: extra.diggable ?? !isPassable,
    boundingBox: extra.boundingBox ?? (isPassable ? 'empty' : 'block'),
    position: makeVec(Math.floor(x), Math.floor(y), Math.floor(z)),
    hardness: extra.hardness ?? 1.5,
    getProperties() {
      return {};
    },
  };
}

function makeFakeBot(options = {}) {
  const emitter = new EventEmitter();
  const username = options.username ?? 'arona_mc';
  const blocks = new Map();
  for (let x = -12; x <= 12; x += 1) {
    for (let z = -12; z <= 12; z += 1) {
      blocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
      blocks.set(keyOf(x, 62, z), makeBlock('stone', x, 62, z));
    }
  }
  for (const [k, blk] of options.blocks ?? []) {
    blocks.set(k, blk);
  }

  const state = {
    x: options.x ?? 0.5,
    y: options.y ?? 64,
    z: options.z ?? 0.5,
    yaw: options.yaw ?? 0,
    pitch: options.pitch ?? 0,
    health: options.health ?? 20,
    food: options.food ?? 20,
    isInWater: false,
    isSleeping: false,
    dimension: 'overworld',
    timeOfDay: 1000,
  };

  const steveEntity = options.steveEntity ?? {
    id: 201,
    name: 'Steve',
    username: 'Steve',
    displayName: 'Steve',
    type: 'player',
    kind: 'player',
    position: makeVec(0.5, 64, 0.5),
    yaw: -Math.PI / 2,
    headYaw: -Math.PI / 2,
    pitch: 0,
    height: 1.8,
    width: 0.6,
    isSneaking: false,
    crouching: false,
    metadata: [],
  };

  const selfEntity = {
    id: 1,
    username,
    name: username,
    type: 'player',
    kind: 'player',
    get position() {
      return makeVec(state.x, state.y, state.z);
    },
    get yaw() {
      return state.yaw;
    },
    set yaw(v) {
      state.yaw = v;
    },
    get pitch() {
      return state.pitch;
    },
    set pitch(v) {
      state.pitch = v;
    },
    height: 1.8,
    width: 0.6,
  };

  const entities = {
    '1': selfEntity,
    ...(options.includeSteveEntity !== false ? { '201': steveEntity } : {}),
    ...(options.extraEntities ?? {}),
  };

  const chatHistory = [];
  const bot = Object.assign(emitter, {
    username,
    version: '1.21.1',
    entity: selfEntity,
    entities,
    physics: { gravity: true },
    heldItem: { name: 'iron_pickaxe', count: 1, durabilityUsed: 10, maxDurability: 250 },
    players: options.players ?? {
      [username]: { username, entity: selfEntity },
      Steve: { username: 'Steve', entity: steveEntity },
    },
    foodSaturation: 5,
    oxygenLevel: 20,
    game: { dimension: state.dimension, gameMode: 'survival', difficulty: 'normal' },
    time: { timeOfDay: state.timeOfDay, day: 1 },
    isRaining: false,
    thunderState: 0,
    inventory: {
      items() {
        return options.items ? [...options.items] : [{ name: 'iron_pickaxe', count: 1, slot: 36 }];
      },
      emptySlotCount() {
        return 35;
      },
      slots: new Array(46).fill(null),
    },
    blockAt(vec) {
      if (!vec || typeof vec.x !== 'number') return null;
      const bx = Math.floor(vec.x);
      const by = Math.floor(vec.y);
      const bz = Math.floor(vec.z);
      return (
        blocks.get(keyOf(bx, by, bz)) ??
        makeBlock('air', bx, by, bz, { diggable: false, boundingBox: 'empty' })
      );
    },
    async look(yaw, pitch) {
      state.yaw = yaw;
      state.pitch = pitch;
    },
    async lookAt() {},
    setControlState() {},
    clearControlStates() {},
    pathfinder: {
      setGoal() {},
      stop() {},
      async goto() {},
    },
    async dig() {},
    async placeBlock() {},
    async attack() {},
    async equip() {},
    async waitForTicks() {},
    chat(msg) {
      chatHistory.push(msg);
      emitter.emit('chat', username, msg);
    },
    quit() {
      emitter.emit('end', 'quit');
    },
    end() {
      emitter.emit('end', 'end');
    },
    _state: state,
    _blocks: blocks,
    _entities: entities,
    _steveEntity: steveEntity,
    _chatHistory: chatHistory,
  });
  Object.defineProperties(bot, {
    health: {
      enumerable: true,
      get() {
        return state.health;
      },
    },
    food: {
      enumerable: true,
      get() {
        return state.food;
      },
    },
    isSleeping: {
      enumerable: true,
      get() {
        return state.isSleeping;
      },
    },
  });
  queueMicrotask(() => {
    emitter.emit('spawn');
  });
  return bot;
}

function createCordisHost(dataDir) {
  const rootCtx = new Context();
  const registeredAdapters = new Map();
  const actionRecords = [];
  const entityScopes = new Map();

  function createScopedToolsService() {
    const map = new Map();
    return {
      _map: map,
      register(tool) {
        const compiled = compileSchema(tool.parameters);
        assert.equal(compiled.ok, true, `compileSchema failed for ${tool.name}`);
        map.set(tool.name, { tool, compiled: compiled.compiled });
        return () => map.delete(tool.name);
      },
      restrict() {
        return () => {};
      },
      guard() {
        return () => {};
      },
      async listVisible() {
        return [...map.values()].map((x) => x.tool);
      },
      get(name) {
        return map.get(name)?.tool;
      },
      async executeBatch() {
        return [];
      },
      async invoke(name, args, exec) {
        const entry = map.get(name);
        assert.ok(entry !== undefined, `tool ${name} must be registered`);
        const diags = validateValue(entry.compiled, args);
        assert.deepEqual(diags, [], `schema validation failed for ${name}: ${JSON.stringify(diags)}`);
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
        return () => sections.delete(spec.name);
      },
      context(provider) {
        contexts.set(provider.name, provider);
        return () => contexts.delete(provider.name);
      },
      listSections() {
        return [...sections.values()];
      },
      listContextProviders() {
        return [...contexts.values()];
      },
    };
  }

  rootCtx.provide('kernel', {
    bootId: 'boot-mc29',
    dataDir,
    version: '0.2.0',
    clock: {
      wallNow: () => Date.now(),
      monotonicNow: () => performance.now(),
    },
    gate: {
      phase: 'running',
      running: true,
      faultReason: null,
      onPhaseChange() {
        return () => {};
      },
      assertAdmitting() {},
    },
  });

  rootCtx.provide('entities', {
    list() {
      return [...entityScopes.values()];
    },
    get(entityId) {
      return entityScopes.get(entityId);
    },
    onAttach() {
      return () => {};
    },
    async enqueueTrigger(entityId, input) {
      const s = entityScopes.get(entityId);
      if (!s) throw new Error(`Unknown entity: ${entityId}`);
      return await s.enqueueTrigger(input);
    },
  });

  rootCtx.provide('tools', createScopedToolsService());
  rootCtx.provide('prompts', createScopedPromptsService());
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
    async recordSighting() {},
    reportState() {
      return true;
    },
    clearState() {},
    recordAction(entry) {
      actionRecords.push(entry);
    },
  });

  function createEntityScope(entityId) {
    const tools = createScopedToolsService();
    const prompts = createScopedPromptsService();
    const triggers = [];
    const childCtx = rootCtx.isolate('tools').isolate('prompts');
    const fiber = childCtx.plugin((scopedCtx) => {
      scopedCtx.provide('tools', tools);
      scopedCtx.provide('prompts', prompts);
    });
    const scope = {
      entityId,
      ctx: fiber.ctx,
      memory: {
        ownerBadge: entityId,
        async append() {},
        async readRecent() {
          return [];
        },
        async search() {
          return [];
        },
        async recall() {
          return { profile: [], recentEpisodes: [], matchedMemories: [] };
        },
        async retract() {},
        async inspect() {
          return { ownerId: entityId, threadId: 0, dbPath: ':memory:', userVersion: 1, ownerInDb: entityId, counts: {} };
        },
      },
      persona: {
        files: { 'IDENTITY.md': '', 'CONDUCT.md': '', 'SPEECH_STYLE.md': '', 'RELATIONSHIPS.md': '' },
        fingerprint: 'fp-mc29',
        bytes: { 'IDENTITY.md': 0, 'CONDUCT.md': 0, 'SPEECH_STYLE.md': 0, 'RELATIONSHIPS.md': 0 },
      },
      config: {
        schemaVersion: 1,
        id: entityId,
        displayName: entityId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        configVersion: 1,
        persona: { dir: 'persona', fingerprint: 'fp-mc29' },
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
          ctx: fiber.ctx,
          async enqueueTrigger(input) {
            return await scope.enqueueTrigger(input);
          },
          async dispose() {},
        },
        register() {
          throw new Error('not needed');
        },
        async runOnce() {
          throw new Error('not needed');
        },
        list() {
          return [this.main];
        },
        get() {
          return this.main;
        },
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
        await fiber.dispose();
        entityScopes.delete(entityId);
      },
      _tools: tools,
      _prompts: prompts,
      _triggers: triggers,
    };
    entityScopes.set(entityId, scope);
    return scope;
  }

  function makeExecContext(entityId) {
    return {
      entityId,
      loopId: `${entityId}:main`,
      loopKind: 'main',
      turnId: 'turn-1',
      callId: 'call-1',
      trigger: {
        eventId: 'ev-1',
        sourceKind: 'external',
        taskType: 'external',
        sourceActorId: 'Steve',
        content: 'test',
        allowSilence: true,
        maxStepsPerTurn: 4,
        rootId: null,
        createdAtMs: Date.now(),
        meta: {},
      },
      stamp: {
        bootId: 'boot-mc29',
        entityId,
        runEpoch: 1,
        controlEpoch: 1,
        configVersion: 1,
        personaFingerprint: 'fp-mc29',
        session: null,
      },
      signal: new AbortController().signal,
      memory: entityScopes.get(entityId)?.memory,
      concludeTurn() {},
      deferContext() {},
      recordExternalSpeech() {},
    };
  }

  return {
    rootCtx,
    registeredAdapters,
    actionRecords,
    createEntityScope,
    makeExecContext,
  };
}

const tempDir = mkdtempSync(join(tmpdir(), 'wisp-mc29-wave2-'));

try {
  // 1. A2.1 纯函数与 ActionLogStore 折叠契约
  await test('A2.1 mc_say computeMcSayCollapseKey：不同坐标独立、空白折叠规范化重复消息同键且 <96 字符', async () => {
    const k1 = computeMcSayCollapseKey('我在 @(10,64,20) 等你', false);
    const k2 = computeMcSayCollapseKey('我在 @(-5,64,88) 等你', false);
    const k1Repeat = computeMcSayCollapseKey('  我在   @(10,64,20)\n等你  ', false);
    assert.notEqual(k1, k2, '不同坐标发言必须生成不同 collapseKey');
    assert.equal(k1, k1Repeat, '规范化重复消息必须生成一致 collapseKey');
    assert.match(k1, /^mc:speech:say:[0-9a-f]{12}$/);
    assert.ok(k1.length > 0 && k1.length < PLAY_ACTION_LOG_COLLAPSE_KEY_MAX_CHARS);

    const h1 = computeMcSayCollapseKey('救命我在 @(10,64,20)', true);
    const h2 = computeMcSayCollapseKey('救命我在 @(-5,64,88)', true);
    assert.notEqual(h1, h2);
    assert.match(h1, /^mc:help:say:[0-9a-f]{12}$/);
    assert.ok(h1.length > 0 && h1.length < PLAY_ACTION_LOG_COLLAPSE_KEY_MAX_CHARS);
  });

  // 2. A2.3 errorSignature 归一化纯函数验证
  await test('A2.3 normalizeMcErrorSignature：剥离坐标/毫秒/时间戳/UUID、先消毒再判空并严格截断 <= 128 字符', async () => {
    const s1 = normalizeMcErrorSignature(
      'craft_failed at (12, 64, -30) in 512ms uuid=550e8400-e29b-41d4-a716-446655440000 2026-12-05T01:02:03Z',
    );
    const s2 = normalizeMcErrorSignature(
      'craft_failed at (-99, 70, 412) in 948ms uuid=123e4567-e89b-12d3-a456-426614174000 2026-12-05T09:10:11Z',
    );
    assert.equal(s1, s2, '等价错误仅坐标/耗时/UUID/时间戳不同时必须归一化为相同签名');
    assert.ok(s1.length > 0 && s1.length <= PLAY_ACTION_LOG_ERROR_SIGNATURE_MAX_CHARS);
    assert.equal(s1.includes('512'), false);
    assert.equal(s1.includes('12, 64'), false);
    assert.equal(s1.includes('550e8400'), false);

    const longRaw = 'very_long_error_token_'.repeat(12);
    const clamped = normalizeMcErrorSignature(longRaw, 'fallback');
    assert.ok([...clamped].length <= PLAY_ACTION_LOG_ERROR_SIGNATURE_MAX_CHARS);
    assert.equal(normalizeMcErrorSignature('   ', 'my_fallback'), 'my_fallback');
    assert.equal(normalizeMcErrorSignature('§123', 'my_fallback'), 'my_fallback');
    assert.equal(normalizeMcErrorSignature('\u202e§\u0085', '§\u202e'), 'error');
  });

  // 3. A2.5 纯内存 Raycast 精准性、潜行眼高、排己、实体遮挡与 < 0.1ms 基准
  await test('A2.5 player-gaze-raycast：chest/spruce_log/entity/潜行眼高/负轴边界/原点透传与 < 0.1ms 基准', async () => {
    const blocks = new Map();
    blocks.set(keyOf(1, 65, 0), makeBlock('cave_air', 1, 65, 0, { diggable: false, boundingBox: 'empty' }));
    blocks.set(keyOf(2, 65, 0), makeBlock('void_air', 2, 65, 0, { diggable: false, boundingBox: 'empty' }));
    blocks.set(keyOf(4, 65, 0), makeBlock('chest', 4, 65, 0));
    blocks.set(keyOf(0, 65, -4), makeBlock('spruce_log', 0, 65, -4));
    // 半砖站在 y=64.5 时：站立眼高 64.5+1.62=66.12(y=66), 潜行眼高 64.5+1.27=65.77(y=65)
    blocks.set(keyOf(-5, 66, 0), makeBlock('chest', -5, 66, 0));
    blocks.set(keyOf(-5, 65, 0), makeBlock('spruce_log', -5, 65, 0));

    const speakerStanding = {
      id: 201,
      username: 'Steve',
      name: 'Steve',
      type: 'player',
      position: makeVec(0.5, 64, 0.5),
      yaw: 0,
      headYaw: -Math.PI / 2, // 面向 +X，应忽略 stale body yaw=0 优先用 headYaw
      pitch: Math.atan2(65.5 - 65.62, 4),
      isSneaking: false,
      crouching: false,
      metadata: [],
    };
    const entitiesMap = {
      '201': speakerStanding,
    };
    const fakeBot = {
      entity: { id: 1, username: 'arona_mc', name: 'arona_mc', position: makeVec(0.5, 64, 0.5) },
      entities: entitiesMap,
      players: {
        arona_mc: { username: 'arona_mc', entity: null },
        Steve: { username: 'Steve', entity: speakerStanding },
      },
      blockAt(vec) {
        return (
          blocks.get(keyOf(vec.x, vec.y, vec.z)) ??
          makeBlock('air', vec.x, vec.y, vec.z, { diggable: false, boundingBox: 'empty' })
        );
      },
    };
    fakeBot.players.arona_mc.entity = fakeBot.entity;

    // resolveSpeakerEntity 绝不返回 bot 自身（含缺失 id 时回退 bot.entities 的场景）
    assert.equal(resolveSpeakerEntity(fakeBot, 'arona_mc'), null);
    assert.equal(resolveSpeakerEntity(fakeBot, 'Steve'), speakerStanding);
    const noIdSelfBot = {
      entity: { username: 'arona_mc', name: 'arona_mc', type: 'player', position: makeVec(0.5, 64, 0.5) },
      entities: { selfOnly: null },
      players: {},
    };
    noIdSelfBot.entities.selfOnly = noIdSelfBot.entity;
    assert.equal(resolveSpeakerEntity(noIdSelfBot, 'arona_mc'), null);

    // 方块与实体严格等距时方块优先：eye y=66.62 沿 (0, 0, -1) 看向 z=-4 砖楼梯前表面(z=-3.0, d=3.5)与同前表面(ez=-3.3, halfWidth=0.3 => maxZ=-3.0, d=3.5)实体
    blocks.set(keyOf(0, 66, -4), makeBlock('brick_stairs', 0, 66, -4));
    entitiesMap['307'] = {
      id: 307,
      name: 'zombie',
      type: 'mob',
      position: makeVec(0.5, 65.5, -3.3),
      height: 1.8,
      width: 0.6,
    };
    const tieSpeaker = {
      ...speakerStanding,
      position: makeVec(0.5, 65, 0.5),
      headYaw: 0,
      pitch: 0,
    };
    const tieHit = raycastPlayerGaze(fakeBot, tieSpeaker, { excludeEntity: tieSpeaker, maxDistance: 8 });
    assert.equal(tieHit.kind, 'block');
    assert.deepEqual(tieHit.position, { x: 0, y: 66, z: -4 });
    delete entitiesMap['307'];
    blocks.delete(keyOf(0, 66, -4));

    const chestHit = raycastSpeakerGazeFromBot(fakeBot, 'Steve');
    assert.ok(chestHit !== null && chestHit.kind === 'block');
    assert.equal(chestHit.blockName, 'chest');
    assert.equal(chestHit.displayName, formatMcReadableName('chest', 'block'));
    assert.deepEqual(chestHit.position, { x: 4, y: 65, z: 0 });
    assert.equal(chestHit.text, `玩家此刻视线看向：${chestHit.displayName} @(4, 65, 0)`);

    // 指向 -Z 云杉原木（yaw = 0）
    const spruceSpeaker = {
      ...speakerStanding,
      yaw: Math.PI,
      headYaw: 0,
      pitch: Math.atan2(65.5 - 65.62, 4),
    };
    const spruceHit = raycastPlayerGaze(fakeBot, spruceSpeaker, { excludeEntity: spruceSpeaker });
    assert.equal(spruceHit.kind, 'block');
    assert.equal(spruceHit.blockName, 'spruce_log');
    assert.equal(spruceHit.text, '玩家此刻视线看向：云杉原木 @(0, 65, -4)');

    // 实体在箱子前方更近处（x=2.5, y=64, z=0.5），应命中实体且消毒 entityName，并排除说话者自身
    entitiesMap['305'] = {
      id: 305,
      name: '§avillager\n\u202e',
      type: 'mob',
      position: makeVec(2.5, 64, 0.5),
      height: 1.95,
      width: 0.6,
    };
    const entityFirstHit = raycastSpeakerGazeFromBot(fakeBot, 'Steve');
    assert.equal(entityFirstHit?.kind, 'entity');
    assert.equal(entityFirstHit?.entityName, 'avillager');
    assert.equal(entityFirstHit.entityName.includes('§') || entityFirstHit.entityName.includes('\u202e'), false);
    assert.match(entityFirstHit.text, /^玩家此刻视线看向：实体 .+ @\(2, 64, 0\)$/);
    delete entitiesMap['305'];

    // 宽/高大体积实体（width=6, height=6）：在 maxDistance=4 时即使中心略远，AABB 近表面也须命中
    entitiesMap['306'] = {
      id: 306,
      name: 'ghast',
      type: 'mob',
      position: makeVec(6.2, 62.62, 0.5),
      height: 6,
      width: 6,
    };
    const bigSpeaker = {
      ...speakerStanding,
      position: makeVec(0.5, 64, 0.5),
      headYaw: -Math.PI / 2,
      pitch: 0,
    };
    const bigHit = raycastPlayerGaze(fakeBot, bigSpeaker, { excludeEntity: bigSpeaker, maxDistance: 4 });
    assert.equal(bigHit.kind, 'entity');
    assert.equal(bigHit.entityName, 'ghast');
    delete entitiesMap['306'];

    // 负向整数边界 DDA（ox=5.0, dx=-1）：应命紧邻的 x=4 体素而非误检 x=5 体素
    blocks.set(keyOf(5, 65, 8), makeBlock('chest', 5, 65, 8));
    blocks.set(keyOf(4, 65, 8), makeBlock('barrel', 4, 65, 8));
    const negBoundarySpeaker = {
      ...speakerStanding,
      position: makeVec(5.0, 64, 8.5),
      headYaw: Math.PI / 2, // -X
      pitch: 0,
    };
    const negHit = raycastPlayerGaze(fakeBot, negBoundarySpeaker, { excludeEntity: negBoundarySpeaker, maxDistance: 6 });
    assert.equal(negHit.kind, 'block');
    assert.equal(negHit.blockName, 'barrel');
    assert.deepEqual(negHit.position, { x: 4, y: 65, z: 8 });
    // 踩负向整数边界面向紧邻 water（boundingBox: 'empty'）时不得被 iter===0 原点透传误跳过（验证 !shiftedNegBoundary）
    blocks.set(keyOf(4, 65, 8), makeBlock('water', 4, 65, 8, { diggable: false, boundingBox: 'empty' }));
    const negWaterHit = raycastPlayerGaze(fakeBot, negBoundarySpeaker, { excludeEntity: negBoundarySpeaker, maxDistance: 6 });
    assert.equal(negWaterHit.kind, 'block');
    assert.equal(negWaterHit.blockName, 'water');
    assert.deepEqual(negWaterHit.position, { x: 4, y: 65, z: 8 });
    blocks.delete(keyOf(5, 65, 8));
    blocks.delete(keyOf(4, 65, 8));

    // 正交朝向站在整数网格线（oz=8.0, headYaw=Math.PI/2 使 dz≈-6.12e-17）不得因浮点微小负噪偏移至 z=7 列
    blocks.set(keyOf(3, 65, 7), makeBlock('spruce_log', 3, 65, 7));
    blocks.set(keyOf(2, 65, 8), makeBlock('chest', 2, 65, 8));
    const orthoGridSpeaker = {
      ...speakerStanding,
      position: makeVec(4.5, 64, 8.0),
      headYaw: Math.PI / 2, // 纯 -X（仅 dz 存在 IEEE-754 ~ -6e-17）
      pitch: 0,
    };
    const orthoHit = raycastPlayerGaze(fakeBot, orthoGridSpeaker, { excludeEntity: orthoGridSpeaker, maxDistance: 6 });
    assert.equal(orthoHit.kind, 'block');
    assert.equal(orthoHit.blockName, 'chest');
    assert.deepEqual(orthoHit.position, { x: 2, y: 65, z: 8 });
    blocks.delete(keyOf(3, 65, 7));
    blocks.delete(keyOf(2, 65, 8));

    // 原点非实心/水方块透传：站在齐眼水或高草中，不应命中脚下/眼位自遮挡方块
    blocks.set(keyOf(10, 65, 10), makeBlock('water', 10, 65, 10, { diggable: false, boundingBox: 'empty' }));
    blocks.set(keyOf(12, 65, 10), makeBlock('chest', 12, 65, 10));
    const inWaterSpeaker = {
      ...speakerStanding,
      position: makeVec(10.5, 64, 10.5),
      headYaw: -Math.PI / 2,
      pitch: 0,
    };
    const waterThroughHit = raycastPlayerGaze(fakeBot, inWaterSpeaker, { excludeEntity: inWaterSpeaker, maxDistance: 8 });
    assert.equal(waterThroughHit.kind, 'block');
    assert.equal(waterThroughHit.blockName, 'chest');
    assert.deepEqual(waterThroughHit.position, { x: 12, y: 65, z: 10 });

    // 潜行眼高测试（使用真实 Mineflayer crouching / isSneaking）：站立(1.62)命中 y=66 箱子，潜行(1.27)命中 y=65 云杉原木
    const slabStanding = {
      ...speakerStanding,
      position: makeVec(0.5, 64.5, 0.5),
      headYaw: Math.PI / 2, // -X
      pitch: 0,
      crouching: false,
      isSneaking: false,
    };
    const slabCrouching = {
      ...slabStanding,
      crouching: true,
    };
    const slabIsSneaking = {
      ...slabStanding,
      isSneaking: true,
    };
    const standHit = raycastPlayerGaze(fakeBot, slabStanding, { excludeEntity: slabStanding });
    const crouchHit = raycastPlayerGaze(fakeBot, slabCrouching, { excludeEntity: slabCrouching });
    const sneakHit = raycastPlayerGaze(fakeBot, slabIsSneaking, { excludeEntity: slabIsSneaking });
    assert.equal(standHit.kind, 'block');
    assert.equal(standHit.position.y, 66);
    assert.equal(standHit.blockName, 'chest');
    assert.equal(crouchHit.kind, 'block');
    assert.equal(crouchHit.position.y, 65);
    assert.equal(crouchHit.blockName, 'spruce_log');
    assert.equal(sneakHit.kind, 'block');
    assert.equal(sneakHit.position.y, 65);
    assert.equal(sneakHit.blockName, 'spruce_log');

    // 朝向空天未命中
    const skySpeaker = { ...speakerStanding, pitch: Math.PI / 2 - 0.05 };
    const missHit = raycastPlayerGaze(fakeBot, skySpeaker, { excludeEntity: skySpeaker, maxDistance: 40 });
    assert.equal(missHit.kind, 'miss');
    assert.equal(missHit.missReason, 'sky');
    assert.equal(missHit.text, '玩家此刻视线看向：看向天空/远方');

    // Wave 2 回归：iter >= 1 穿透矮草/火把/水命中后方目标，泳姿(0.40)/睡姿(0.20)眼高，过滤经验球/旁观玩家，掉落物/告示牌读字，GazeHotspotTracker
    blocks.set(keyOf(2, 65, 4), makeBlock('tall_grass', 2, 65, 4, { diggable: false, boundingBox: 'block' }));
    blocks.set(keyOf(3, 65, 4), makeBlock('torch', 3, 65, 4, { diggable: false, boundingBox: 'empty' }));
    blocks.set(keyOf(4, 65, 4), makeBlock('water', 4, 65, 4, { diggable: false, boundingBox: 'empty' }));
    const signGaze = makeBlock('oak_sign', 6, 65, 4);
    signGaze.getSignText = () => ['铁矿入口'];
    blocks.set(keyOf(6, 65, 4), signGaze);
    const gazeThroughSpeaker = {
      ...speakerStanding,
      position: makeVec(0.5, 64, 4.5),
      headYaw: -Math.PI / 2,
      pitch: 0,
    };
    const throughHit = raycastPlayerGaze(fakeBot, gazeThroughSpeaker, { excludeEntity: gazeThroughSpeaker, maxDistance: 12 });
    assert.equal(throughHit.kind, 'block');
    assert.equal(throughHit.blockName, 'oak_sign', 'iter>=1 不得被沿途 tall_grass/torch/water 截断视线');
    assert.equal(throughHit.signText, '铁矿入口');
    assert.ok(throughHit.text.includes('铁矿入口'));

    // 过滤 xp_orb 与旁观玩家，命中真实掉落物 getDroppedItem()
    entitiesMap['310'] = { id: 310, name: 'experience_orb', type: 'orb', position: makeVec(1.5, 65.2, 6.5), height: 0.6, width: 0.6 };
    entitiesMap['311'] = { id: 311, name: 'SpecUser', username: 'SpecUser', type: 'player', gamemode: 'spectator', position: makeVec(2.2, 64, 6.5), height: 1.8, width: 0.6 };
    entitiesMap['312'] = {
      id: 312,
      name: 'item',
      type: 'object',
      kind: 'Drops',
      position: makeVec(3.5, 65.2, 6.5),
      height: 0.6,
      width: 0.6,
      getDroppedItem: () => ({ name: 'diamond', count: 3 }),
    };
    const itemSpeaker = {
      ...speakerStanding,
      position: makeVec(0.5, 64, 6.5),
      headYaw: -Math.PI / 2,
      pitch: 0,
    };
    const dropHit = raycastPlayerGaze(fakeBot, itemSpeaker, { excludeEntity: itemSpeaker, maxDistance: 8 });
    assert.equal(dropHit.kind, 'entity');
    assert.ok(dropHit.displayName.includes('钻石×3'), `应解析掉落物名称与数量而非实体 item: ${dropHit.displayName}`);
    delete entitiesMap['310'];
    delete entitiesMap['311'];
    delete entitiesMap['312'];

    // 游泳姿态(0.40)眼高测试：y=64+0.40=64.40 命中 y=64 方块而非 y=65
    blocks.set(keyOf(4, 64, -6), makeBlock('diamond_block', 4, 64, -6));
    blocks.set(keyOf(4, 65, -6), makeBlock('gold_block', 4, 65, -6));
    const swimSpeaker = {
      ...speakerStanding,
      position: makeVec(0.5, 64, -5.5),
      headYaw: -Math.PI / 2,
      pitch: 0,
      swimming: true,
    };
    const swimHit = raycastPlayerGaze(fakeBot, swimSpeaker, { excludeEntity: swimSpeaker, maxDistance: 8 });
    assert.equal(swimHit.kind, 'block');
    assert.equal(swimHit.blockName, 'diamond_block', '游泳眼高 0.40 应命中 y=64 方块');
    const tracker = new GazeHotspotTracker();
    assert.equal(tracker.record('Steve', swimHit, 1_000), null);
    const hotspot = tracker.record('Steve', swimHit, 2_500);
    assert.equal(hotspot?.consecutiveHits, 2);
    blocks.delete(keyOf(2, 65, 4));
    blocks.delete(keyOf(3, 65, 4));
    blocks.delete(keyOf(4, 65, 4));
    blocks.delete(keyOf(6, 65, 4));
    blocks.delete(keyOf(4, 64, -6));
    blocks.delete(keyOf(4, 65, -6));

    // < 0.1ms 性能基准（1000 次迭代含 40 格未命中 + 方块/实体命中混合）
    for (let w = 0; w < 50; w += 1) {
      raycastSpeakerGazeFromBot(fakeBot, 'Steve');
    }
    const tStart = performance.now();
    for (let i = 0; i < 1000; i += 1) {
      const target = i % 2 === 0 ? speakerStanding : skySpeaker;
      raycastPlayerGaze(fakeBot, target, { excludeEntity: target, maxDistance: 40 });
    }
    const elapsedMs = performance.now() - tStart;
    const avgMs = elapsedMs / 1000;
    assert.ok(avgMs < 0.1, `raycast 1000 次均耗时应 < 0.1ms，实测 ${avgMs.toFixed(4)}ms`);
  });

  // 4. 完整 Cordis 集成闭环：A2.1 / A2.3 / A2.4 / A2.5 + mc-world-view 负约束
  await test('Cordis 集成：mc_say 转发折叠 + errorSignature 熔断清零 + 入站聊天视线注入 + mc-world-view 零泄露', async () => {
    const cordisDir = mkdtempSync(join(tempDir, 'cordis-'));
    const host = createCordisHost(cordisDir);
    let currentBot = null;

    const blocks = new Map();
    blocks.set(keyOf(4, 65, 2), makeBlock('chest', 4, 65, 2));
    const steve = {
      id: 201,
      name: 'Steve',
      username: 'Steve',
      displayName: 'Steve',
      type: 'player',
      kind: 'player',
      position: makeVec(0.5, 64, 2.5),
      yaw: -Math.PI / 2,
      headYaw: -Math.PI / 2,
      pitch: Math.atan2(65.5 - 65.62, 4),
      height: 1.8,
      width: 0.6,
      isSneaking: false,
      crouching: false,
      metadata: [],
    };

    const fiber = host.rootCtx.plugin(mcPlugin, {
      botFactory: async (cfg) => {
        currentBot = makeFakeBot({
          username: cfg.username,
          blocks: [...blocks.entries()],
          steveEntity: steve,
        });
        return currentBot;
      },
      cerebellumBackend: null,
      dataDir: cordisDir,
      defaultMode: null,
      deathRecovery: 'teardown',
      speechMinIntervalMs: 10,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      behaviorTimeoutMs: 10_000,
    });
    await fiber;

    const adapter = host.registeredAdapters.get('minecraft');
    assert.ok(adapter !== undefined);
    const scope = host.createEntityScope('ent_mc29');
    const exec = host.makeExecContext('ent_mc29');

    try {
      const joined = await adapter.join(scope, {
        address: { host: '127.0.0.1', port: 25565 },
        identity: { username: 'arona_mc' },
      });
      assert.equal(joined.ok, true, JSON.stringify(joined));

      // A2.1: mc_say 不同坐标不覆盖，重复文本同 key，且含求救词走 mc:help:say
      const recStart = host.actionRecords.length;
      assert.equal((await scope._tools.invoke('mc_say', { text: '宝箱在 @(10,64,20)' }, exec)).sent, true);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal((await scope._tools.invoke('mc_say', { text: '矿洞在 @(-5,64,88)' }, exec)).sent, true);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal((await scope._tools.invoke('mc_say', { text: '  宝箱在   @(10,64,20) ' }, exec)).sent, true);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal((await scope._tools.invoke('mc_say', { text: '帮我过来看 @(1,64,1)' }, exec)).sent, true);

      const sayRecords = host.actionRecords
        .slice(recStart)
        .filter(
          (r) =>
            (r.kind === 'notice' && r.collapseKey?.startsWith('mc:speech:say:')) ||
            (r.kind === 'help' && r.collapseKey?.startsWith('mc:help:say:')),
        );
      assert.equal(sayRecords.length, 4);
      assert.notEqual(sayRecords[0].collapseKey, sayRecords[1].collapseKey);
      assert.equal(sayRecords[0].collapseKey, sayRecords[2].collapseKey);
      assert.equal(sayRecords[3].kind, 'help');
      assert.match(sayRecords[3].collapseKey, /^mc:help:say:[0-9a-f]{12}$/);

      // 验证上游 @wisp/wisp ActionLogStore 已构建且真实接受并折叠全部 mc_say 记录
      const actionLogStoreUrl =
        [
          new URL('../../../wisp/dist/play/action-log-store.js', import.meta.url),
          new URL('../../wisp/dist/play/action-log-store.js', import.meta.url),
        ].find((u) => existsSync(u)) ?? new URL('../../wisp/dist/play/action-log-store.js', import.meta.url);
      assert.equal(existsSync(actionLogStoreUrl), true, `必须先构建 @wisp/wisp: 缺少 ${actionLogStoreUrl.href}`);
      const { ActionLogStore } = await import(actionLogStoreUrl.href);
      const actionLogStore = new ActionLogStore();
      for (const rec of sayRecords) {
        actionLogStore.record(rec);
      }
      const { entries: storedSayEntries } = actionLogStore.readByEntity({ entityId: 'ent_mc29' });
      assert.equal(storedSayEntries.length, 3, 'ActionLogStore 应保留 3 条独立坐标/类型发言并折叠重复项');
      assert.equal(storedSayEntries.find((e) => e.collapseKey === sayRecords[0].collapseKey)?.count, 2);

      // A2.3: 行为重复终态失败 -> adapter 透传 errorSignature -> mc_status streak >= 3 熔断提示 -> 成功后清零
      const flakyCode = `
export const meta = {
  name: 'flaky_probe',
  description: 'A2.3 test behavior',
  params: {
    succeed: { type: 'boolean', default: false },
    coord: { type: 'string', default: '(0,64,0)' },
    ms: { type: 'number', default: 100 },
  },
};
export async function run(_api, params) {
  if (params.succeed) return { ok: true };
  return { ok: false, outcome: 'failure', reason: 'path_blocked at ' + params.coord + ' ' + params.ms + 'ms' };
}
`;
      const rep = await scope._tools.invoke('mc_replace_behavior', { name: 'flaky_probe', code: flakyCode }, exec);
      assert.equal(rep.ok, true);

      const failStartIdx = host.actionRecords.length;
      const trigStartIdx = scope._triggers.length;
      const coords = ['(10, 64, 20)', '(11, 64, 21)', '(-5, 64, 88)'];
      const runIds = [];
      for (let i = 0; i < 3; i += 1) {
        const runRes = await scope._tools.invoke(
          'mc_run_behavior',
          { name: 'flaky_probe', params: { succeed: false, coord: coords[i], ms: 300 + i * 211 } },
          exec,
        );
        assert.equal(runRes.ok, true);
        runIds.push(runRes.runId);
        await waitFor(async () => {
          const st = await scope._tools.invoke('mc_status', {}, exec);
          return st.activeBehavior === null && st.recentOutcomes.some((o) => o.runId === runRes.runId);
        });
      }

      const failRecs = host.actionRecords
        .slice(failStartIdx)
        .filter((r) => r.activityName === 'flaky_probe' && r.outcome === 'failed');
      assert.equal(failRecs.length, 3);
      assert.ok(typeof failRecs[0].errorSignature === 'string' && failRecs[0].errorSignature.length > 0);
      assert.equal(failRecs[0].errorSignature, failRecs[1].errorSignature);
      assert.equal(failRecs[1].errorSignature, failRecs[2].errorSignature);
      assert.equal(failRecs[0].errorSignature.includes('300'), false);

      const statusTripped = await scope._tools.invoke('mc_status', {}, exec);
      assert.ok(Array.isArray(statusTripped.failureStreaks) && statusTripped.failureStreaks.length >= 1);
      const streakEntry = statusTripped.failureStreaks.find((s) => s.activityName === 'flaky_probe');
      assert.ok(streakEntry !== undefined && streakEntry.count === 3);
      assert.ok(typeof statusTripped.circuitBreakerHint === 'string' && statusTripped.circuitBreakerHint.includes('flaky_probe'));

      // A2.4: task 观察生命周期元数据断言（actionSlot / monotonic runSeq / runStatus / activeRunId / expiresAtMs / supersedeIfActive）
      await waitFor(
        () =>
          scope._triggers
            .slice(trigStartIdx)
            .filter((t) => t.sourceKind === 'observation' && t.meta?.actionSlot === 'task').length >= 3,
      );
      const taskObs = scope._triggers
        .slice(trigStartIdx)
        .filter((t) => t.sourceKind === 'observation' && t.meta?.actionSlot === 'task');
      assert.equal(taskObs.length, 3);
      assert.ok(taskObs[0].meta.runSeq < taskObs[1].meta.runSeq && taskObs[1].meta.runSeq < taskObs[2].meta.runSeq);
      for (let i = 0; i < 3; i += 1) {
        const m = taskObs[i].meta;
        assert.equal(m.actionSlot, 'task');
        assert.equal(m.runId, runIds[i]);
        assert.equal(m.runStatus, 'failed');
        assert.equal(m.activeRunId, null);
        assert.equal(Number.isSafeInteger(m.runStartedAtMs) && m.runStartedAtMs >= 0, true);
        assert.equal(Number.isSafeInteger(m.expiresAtMs) && m.expiresAtMs > taskObs[i].createdAtMs, true);
        assert.equal(m.expiresAtMs >= taskObs[i].createdAtMs + 120_000, true, 'task observation TTL 必须 >= 120s');
        assert.equal(m.supersedeIfActive, true);
        assert.equal(Number.isSafeInteger(taskObs[i].createdAtMs) && taskObs[i].createdAtMs >= 0, true);
      }

      // 成功后 streak 清零
      const passRun = await scope._tools.invoke(
        'mc_run_behavior',
        { name: 'flaky_probe', params: { succeed: true } },
        exec,
      );
      assert.equal(passRun.ok, true);
      await waitFor(async () => {
        const st = await scope._tools.invoke('mc_status', {}, exec);
        return st.activeBehavior === null && st.recentOutcomes.some((o) => o.runId === passRun.runId);
      });
      const statusCleared = await scope._tools.invoke('mc_status', {}, exec);
      assert.equal(
        statusCleared.failureStreaks?.some((s) => s.activityName === 'flaky_probe') ?? false,
        false,
        '成功完成后必须清零对应 failureStreak',
      );

      // A2.5: 入站聊天与 mc-world-view 默认绝不自动推送视线；仅在主动调用 mc_observe({ scope: 'player_gaze' }) 时按需查询
      const chatTrigStart = scope._triggers.length;
      currentBot.emit('chat', 'Steve', '看那个箱子');
      await waitFor(() => scope._triggers.length > chatTrigStart);
      const chatTrig = scope._triggers[chatTrigStart];
      assert.equal(chatTrig.sourceKind, 'external');
      assert.equal(chatTrig.meta?.playerGaze, undefined, '入站聊天不得自动挂载 playerGaze');
      assert.equal(chatTrig.content.includes('视线看向'), false, '入站聊天不得自动拼接视线后缀');

      const steveGazeRes = await scope._tools.invoke(
        'mc_observe',
        { scope: 'player_gaze', playerName: 'Steve' },
        exec,
      );
      assert.equal(steveGazeRes.ok, true);
      assert.equal(steveGazeRes.kind, 'block');
      assert.equal(steveGazeRes.blockName, 'chest');
      assert.deepEqual(steveGazeRes.position, { x: 4, y: 65, z: 2 });
      assert.ok(steveGazeRes.text.includes('玩家此刻视线看向：箱子 @(4, 65, 2)'));

      // 无几何数据说话者发消息与按需查询 -> 安全 no-op / player_not_visible
      const ghostTrigStart = scope._triggers.length;
      currentBot.emit('chat', 'UnknownGhost', 'hello');
      await waitFor(() => scope._triggers.length > ghostTrigStart);
      const ghostTrig = scope._triggers[ghostTrigStart];
      assert.equal(ghostTrig.sourceKind, 'external');
      assert.equal(ghostTrig.meta?.playerGaze, undefined);
      assert.equal(ghostTrig.content.includes('视线看向'), false);

      const ghostGazeRes = await scope._tools.invoke(
        'mc_observe',
        { scope: 'player_gaze', playerName: 'UnknownGhost' },
        exec,
      );
      assert.equal(ghostGazeRes.ok, false);
      assert.equal(ghostGazeRes.reason, 'player_not_visible');

      // 硬约束：mc-world-view 绝不包含 playerGaze / 视线看向 / 持续注视
      const worldViewProvider = scope._prompts._contexts.get('mc-world-view');
      assert.ok(worldViewProvider !== undefined);
      const worldViewContent = await worldViewProvider.render(exec);
      const worldViewStr = typeof worldViewContent === 'string' ? worldViewContent : JSON.stringify(worldViewContent);
      assert.equal(worldViewStr.includes('playerGaze'), false, 'mc-world-view 禁止出现 playerGaze');
      assert.equal(worldViewStr.includes('视线看向'), false, 'mc-world-view 禁止注入持续视线上下文');
      assert.equal(worldViewStr.includes('持续注视'), false, 'mc-world-view 禁止注入持续注视热点');
    } finally {
      await adapter.leave('ent_mc29').catch(() => {});
      await scope.dispose().catch(() => {});
      await fiber.dispose().catch(() => {});
    }
  });

  // 5. 直接 CharacterRuntime 测试：watchdog mode_stuck、低优先级 coalesceKey、小数 occurredAtMs、mode 生命周期 & guard errorSignature & EntityLoopRunner stale 过滤
  await test('CharacterRuntime 细粒度契约：watchdog stuck / 低优 coalesceKey / 小数时间截断 / trailing latestRunId 与 EntityLoop 兼容', async () => {
    const rtDir = mkdtempSync(join(tempDir, 'rt-'));
    let fakeNowMs = 1_700_000_000_123.75; // 含小数测试非负整数规范化
    const obsEvents = [];
    const actionEvents = [];
    let bot = makeFakeBot({
      username: 'rt_arona',
      food: 2, // 触发 needs-food
      health: 20,
    });

    const conn = new McConnection(
      {
        entityId: 'ent_rt29',
        host: '127.0.0.1',
        port: 25565,
        username: 'rt_arona',
        offlineMode: true,
        viewDistance: 8,
      },
      makeMineflayerFactory(() => bot),
    );
    await conn.connect();

    const scriptRunner = new WorkerScriptRunner({
      defaultCallTimeoutMs: 10_000,
      maxInFlightActions: 1,
    });
    const scriptStore = new BehaviorScriptStore({
      dataDir: rtDir,
      builtins: loadBuiltinBehaviors(),
      validator: scriptRunner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const runtime = new CharacterRuntime({
      entityId: 'ent_rt29',
      username: 'rt_arona',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_rt29'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner,
      scriptStore,
      defaultViewDistance: 8,
      speechMinIntervalMs: 10,
      behaviorTimeoutMs: 10_000,
      defaultMode: null,
      stuckTimeoutMs: 5_000,
      noSafeFoodCooldownMs: 1_000,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      cerebellumBackend: null,
      now: () => fakeNowMs,
      onObservation: (ev) => obsEvents.push(ev),
      onActionRecord: (rec) => actionEvents.push(rec),
    });

    try {
      // 1) 低优周期观察 coalesceKey + 非负整数 occurredAtMs
      await runtime.pollPerceptionNow();
      const needsFoodObs = obsEvents.find((e) => e.meta?.category === 'needs-food');
      assert.ok(needsFoodObs !== undefined, '缺少安全食物应发出 needs-food 观察');
      assert.equal(needsFoodObs.meta.coalesceKey, 'mc:obs:needs-food');
      assert.equal(Number.isSafeInteger(needsFoodObs.occurredAtMs) && needsFoodObs.occurredAtMs >= 0, true);
      assert.equal(Number.isSafeInteger(needsFoodObs.meta.expiresAtMs), true);
      const noFoodAction = actionEvents.find((a) => a.collapseKey === 'mc:safety:no-food');
      assert.equal(noFoodAction?.errorSignature, 'no_safe_food');

      // 2) setIdle 启动成功 + 失败连续计数（set_idle:*）
      const holdIdleCode = `
export const meta = { name: 'stall_idle', description: 'hold stall_idle for idle slot test', params: {} };
export async function run(api) {
  while (!api.aborted) {
    const ok = await api.actions.wait({ ms: 40 });
    if (!ok) break;
  }
  return { ok: true };
}
`;
      assert.equal((await runtime.replaceBehavior('stall_idle', holdIdleCode)).ok, true);
      fakeNowMs = 1_700_000_010_000;
      const idleRes = await runtime.setIdle('stall_idle', {});
      assert.equal(idleRes.ok, true);
      assert.equal(runtime.getStatus().idleSlot.name, 'stall_idle');
      assert.equal((await runtime.setIdle(null)).ok, true);

      // 3) 校验工具失败 3 次（mc_say empty-text）与成功后清零 + renderWorldView 绝无 playerGaze
      for (let k = 0; k < 3; k += 1) {
        const sayFail = runtime.say('');
        assert.equal(sayFail.sent, false);
      }
      const stSayTrip = runtime.getStatus();
      assert.ok(stSayTrip.failureStreaks?.some((s) => s.activityName === 'mc_say' && s.errorSignature === 'say:empty-text' && s.count === 3));
      fakeNowMs += 50;
      assert.equal(runtime.say('恢复正常发言').sent, true);
      assert.equal(
        runtime.getStatus().failureStreaks?.some((s) => s.activityName === 'mc_say') ?? false,
        false,
      );
      const rawWorldView = await runtime.renderWorldView();
      const viewText = typeof rawWorldView === 'string' ? rawWorldView : JSON.stringify(rawWorldView);
      assert.equal(viewText.includes('playerGaze'), false);
      assert.equal(viewText.includes('视线看向'), false);

      // 3b) 校验原语护栏拒授权发出 errorSignature + 复合键不互相归零 + 30 分钟 TTL 过期清理
      bot._blocks.set(keyOf(2, 64, 1), makeBlock('chest', 2, 64, 1));
      const guardProbeCode = `
export const meta = { name: 'guard_probe', description: 'dig protected chest', params: {} };
export async function run(api) {
  return await api.actions.dig({ position: { x: 2, y: 64, z: 1 } });
}
`;
      assert.equal((await runtime.replaceBehavior('guard_probe', guardProbeCode)).ok, true);
      const actBeforeGuard = actionEvents.length;
      for (let g = 0; g < 3; g += 1) {
        const gRun = await runtime.runBehavior('guard_probe', {});
        assert.equal(gRun.ok, true);
        await waitFor(() => runtime.getStatus().activeBehavior === null);
      }
      const guardActs = actionEvents.slice(actBeforeGuard).filter((a) => a.activityName === 'guard_probe' && a.collapseKey?.startsWith('mc:guard:'));
      assert.equal(guardActs.length, 3, '原语护栏拦截应连续记入 3 次 ActionRecord');
      assert.equal(guardActs[0].errorSignature, guardActs[0].collapseKey.replace('mc:guard:', 'guard:').toLowerCase());
      assert.ok(
        runtime.getStatus().failureStreaks?.some(
          (s) => s.activityName === 'guard_probe' && s.errorSignature === guardActs[0].errorSignature && s.count === 3,
        ),
        '复合键下 guard 失败次数不可被行为尾包不同 signature 归零',
      );
      fakeNowMs += 31 * 60_000;
      assert.equal(
        runtime.getStatus().failureStreaks?.some((s) => s.activityName === 'guard_probe') ?? false,
        false,
        '超过 30 分钟 TTL 的 failureStreak 必须被淘汰',
      );

      // 3c) 校验 setIdle / runBehavior 启动失败 3 次达标后恢复仅清理各自签名（set_idle:* / run_behavior:*）
      const dualCode = `
export const meta = { name: 'dual_idle', description: 'dual check', params: {} };
export async function run(api) {
  while (!api.aborted) {
    if (!(await api.actions.wait({ ms: 40 }))) break;
  }
  return { ok: true };
}
`;
      assert.equal((await runtime.replaceBehavior('dual_idle', dualCode)).ok, true);
      await runtime.halt('temp-fail-test');
      for (let k = 0; k < 3; k += 1) {
        const failStart = await runtime.setIdle('dual_idle', {});
        assert.equal(failStart.ok, false);
        const failTask = await runtime.runBehavior('probe_task_missing', {});
        assert.equal(failTask.ok, false);
      }
      assert.ok(runtime.getStatus().failureStreaks?.some((s) => s.activityName === 'dual_idle' && s.errorSignature.startsWith('set_idle:') && s.count === 3));
      assert.ok(runtime.getStatus().failureStreaks?.some((s) => s.activityName === 'probe_task_missing' && s.errorSignature.startsWith('run_behavior:') && s.count === 3));
      runtime.unhalt({ force: true });
      assert.equal((await runtime.setIdle('dual_idle', {})).ok, true);
      assert.equal(
        runtime.getStatus().failureStreaks?.some((s) => s.activityName === 'dual_idle' && s.errorSignature.startsWith('set_idle:')) ?? false,
        false,
        'setIdle 恢复成功后必须清除 set_idle:* 连续失败计数',
      );
      await runtime.setIdle(null);

      const okTaskCode = `
export const meta = { name: 'recover_task', description: 'runBehavior recovery check', params: {} };
export async function run() { return { ok: true }; }
`;
      assert.equal((await runtime.replaceBehavior('recover_task', okTaskCode)).ok, true);
      await runtime.halt('temp-task-fail');
      for (let k = 0; k < 3; k += 1) {
        assert.equal((await runtime.runBehavior('recover_task', {})).ok, false);
      }
      assert.ok(runtime.getStatus().failureStreaks?.some((s) => s.activityName === 'recover_task' && s.errorSignature.startsWith('run_behavior:') && s.count === 3));
      runtime.unhalt({ force: true });
      assert.equal((await runtime.runBehavior('recover_task', {})).ok, true);
      await waitFor(() => runtime.getStatus().activeBehavior === null);
      assert.equal(
        runtime.getStatus().failureStreaks?.some((s) => s.activityName === 'recover_task' && s.errorSignature.startsWith('run_behavior:')) ?? false,
        false,
        'runBehavior 恢复成功后必须清除 run_behavior:* 连续失败计数',
      );

      // 3d) 校验空闲时触发 P1 reflex 不得附带陈旧 latestRunId/latestRunSeq 也不得误标 aborted，且 occurredAtMs 为非负整数
      fakeNowMs += 20_000.9;
      const origItemsFn = bot.inventory.items;
      const origHeldItem = bot.heldItem;
      bot.heldItem = null;
      bot.inventory.items = () => [];
      const obsBeforeIdleReflex = obsEvents.length;
      const actBeforeIdleReflex = actionEvents.length;
      bot.emit('entityHurt', bot.entity, {
        id: 401,
        name: 'zombie',
        type: 'mob',
        position: makeVec(1.5, 64, 0.5),
      });
      await runtime.pumpReflexNow();
      const idleReflexObs = obsEvents
        .slice(obsBeforeIdleReflex)
        .find((e) => e.kind === 'reflex' && e.meta?.reflexChannel === 'on-damaged');
      assert.ok(idleReflexObs !== undefined, '空闲受击应触发 on-damaged reflex 观察');
      assert.equal(idleReflexObs.meta.runStatus, 'idle');
      assert.equal(idleReflexObs.meta.activeRunId, null);
      assert.equal(idleReflexObs.meta.runId, undefined, '空闲反射不得绑定历史 latestRunId');
      assert.equal(idleReflexObs.meta.runSeq, undefined, '空闲反射不得绑定历史 latestRunSeq');
      const idleReflexAct = actionEvents.slice(actBeforeIdleReflex).find((a) => a.collapseKey === 'mc:reflex:on-damaged');
      assert.equal(Number.isSafeInteger(idleReflexAct?.occurredAtMs) && idleReflexAct.occurredAtMs >= 0, true);

      // 3e) 校验 suspendActiveForCombat 抢占活跃 task 时立即清空 activeRunId（在 stopBehavior/新任务之前由 trailing 观察直证，且不走 on-damaged 反射）
      const longTaskCode = `
export const meta = { name: 'combat_preempt_target', description: 'hold task for combat preemption', params: {} };
export async function run(api) {
  while (!api.aborted) {
    if (!(await api.sleep(40))) break;
  }
  return { ok: true };
}
`;
      assert.equal((await runtime.replaceBehavior('combat_preempt_target', longTaskCode)).ok, true);
      bot._state.food = 20;
      bot._state.health = 20;
      bot.heldItem = { name: 'iron_sword', count: 1, durabilityUsed: 5, maxDurability: 250 };
      bot.inventory.items = () => [{ name: 'iron_sword', count: 1, slot: 36, durabilityUsed: 5, maxDurability: 250 }];
      // 先清理 3d 遗留 10ms #damageTimer，再以 >= 8_000ms 步长跑 recover_task 跨过 DAMAGED_FALLBACK_COOLDOWN_MS，随后 +500ms 跑 seedTask 挂起 trailing 定时器
      await new Promise((r) => setTimeout(r, 20));
      fakeNowMs += 8_000;
      const obsBeforeWarmup = obsEvents.length;
      const warmupRun = await runtime.runBehavior('recover_task', {});
      assert.equal(warmupRun.ok, true);
      assert.equal(
        await waitFor(() => obsEvents.slice(obsBeforeWarmup).some((e) => e.meta?.runId === warmupRun.runId)),
        true,
      );
      fakeNowMs += 500;
      const obsBeforeSeed = obsEvents.length;
      const seedTask = await runtime.runBehavior('recover_task', {});
      assert.equal(seedTask.ok, true);
      assert.equal(await waitFor(() => runtime.getStatus().activeBehavior === null), true);

      bot._entities['402'] = {
        id: 402,
        name: 'zombie',
        type: 'mob',
        kind: 'Hostile mobs',
        position: makeVec(1.8, 64, 0.5),
      };
      const preRun = await runtime.runBehavior('combat_preempt_target', {});
      assert.equal(preRun.ok, true);
      const obsBeforeCombat = obsEvents.length;
      const actBeforeCombat = actionEvents.length;
      bot.emit('entityHurt', bot.entity, bot._entities['402']);
      assert.equal(
        await waitFor(() => runtime.getStatus().activeBehavior === null && runtime.getStatus().combatAssistActive),
        true,
        '必须通过 suspendActiveForCombat 真实激活战斗协防并终止 preRun',
      );
      await runtime.pumpReflexNow();
      assert.equal(runtime.getStatus().combatAssistActive, true);
      assert.equal(
        obsEvents.slice(obsBeforeCombat).some((e) => e.kind === 'reflex' && e.meta?.reflexChannel === 'on-damaged'),
        false,
        '持剑满状态触发 self_hit 协防不得回落到 on-damaged 反射',
      );
      assert.equal(
        actionEvents.slice(actBeforeCombat).some((a) => a.collapseKey === 'mc:reflex:on-damaged'),
        false,
        '持剑满状态触发 self_hit 协防不得写入 on-damaged 反射动作记录',
      );
      // 在调用 stopBehavior 或新 runBehavior 前，直接等待 seedTask trailing 观察落盘验证 activeRunId 已被抢占即刻清零
      assert.equal(
        await waitFor(
          () => obsEvents.slice(obsBeforeSeed).some((e) => e.meta?.runId === seedTask.runId),
          3500,
        ),
        true,
        'seedTask trailing 观察应在 combat 抢占期间如期刷出',
      );
      const seedObs = obsEvents.slice(obsBeforeSeed).find((e) => e.meta?.runId === seedTask.runId);
      assert.equal(seedObs?.meta?.actionSlot, 'task');
      assert.equal(seedObs?.meta?.latestRunId, preRun.runId);
      assert.equal(seedObs?.meta?.activeRunId, null, 'suspendActiveForCombat 抢占时必须立即清空 activeRunId');

      delete bot._entities['402'];
      await runtime.stopBehavior();
      assert.equal(
        await waitFor(() => runtime.getStatus().activeBehavior === null && !runtime.getStatus().combatAssistActive),
        true,
      );
      bot.heldItem = origHeldItem;
      bot.inventory.items = origItemsFn;

      // 3f) 验证 #failureStreaks 128 上限、LRU 刷新保活、冷键淘汰及满容量仍接受新键
      for (let k = 0; k < 5; k += 1) {
        assert.equal((await runtime.runBehavior('cold_evict_missing', {})).ok, false);
      }
      assert.ok(
        runtime.getStatus().failureStreaks?.some((s) => s.activityName === 'cold_evict_missing' && s.count === 5),
      );
      for (let k = 0; k < 3; k += 1) {
        assert.equal((await runtime.runBehavior('hot_keep_missing', {})).ok, false);
      }
      for (let idx = 0; idx < 130; idx += 1) {
        if (idx === 65) {
          fakeNowMs += 100;
          assert.equal((await runtime.runBehavior('hot_keep_missing', {})).ok, false);
        }
        assert.equal((await runtime.runBehavior(`cold_missing_${idx}`, {})).ok, false);
      }
      fakeNowMs += 1_000;
      for (let k = 0; k < 4; k += 1) {
        assert.equal((await runtime.runBehavior('cold_late_missing', {})).ok, false);
      }
      const lruStreaks = runtime.getStatus().failureStreaks ?? [];
      assert.ok(
        lruStreaks.some((s) => s.activityName === 'hot_keep_missing' && s.count === 4),
        '超过 128 上限时最近刷新过的热点失败记录不得被淘汰',
      );
      assert.ok(
        lruStreaks.some((s) => s.activityName === 'cold_late_missing' && s.count === 4),
        '达到 128 上限淘汰冷键后仍必须接受新键写入',
      );
      assert.equal(
        lruStreaks.some((s) => s.activityName === 'cold_evict_missing'),
        false,
        '最久未更新的冷键 cold_evict_missing 必须已被 LRU 淘汰',
      );

      // 4) 强制验证后置 probe_b 启动后，probe_a trailing wakeup 观察携带 latestRunId=t3.runId & activeRunId=t3.runId，且所有 actionEvents 均被 ActionLogStore 接受
      const b1Code = `
export const meta = { name: 'probe_a', description: 'fast', params: {} };
export async function run() { return { ok: true }; }
`;
      const b2Code = `
export const meta = { name: 'probe_b', description: 'hold', params: {} };
export async function run(api) { await api.sleep(4000); return { ok: true }; }
`;
      assert.equal((await runtime.replaceBehavior('probe_a', b1Code)).ok, true);
      assert.equal((await runtime.replaceBehavior('probe_b', b2Code)).ok, true);
      fakeNowMs += 3_000;
      const t1 = await runtime.runBehavior('probe_a', {});
      assert.equal(t1.ok, true);
      await waitFor(() => runtime.getStatus().activeBehavior === null);
      fakeNowMs += 100;
      const obsBeforeFast = obsEvents.length;
      const t2 = await runtime.runBehavior('probe_a', {});
      assert.equal(t2.ok, true);
      await waitFor(() => runtime.getStatus().activeBehavior === null);
      const t3 = await runtime.runBehavior('probe_b', {});
      assert.equal(t3.ok, true);
      await waitFor(() => obsEvents.slice(obsBeforeFast).some((e) => e.meta?.runId === t2.runId && e.meta?.latestRunId === t3.runId), 3500);
      const staleEv = obsEvents.slice(obsBeforeFast).find((e) => e.meta?.runId === t2.runId);
      assert.equal(staleEv?.meta?.actionSlot, 'task');
      assert.equal(staleEv?.meta?.latestRunId, t3.runId);
      assert.equal(staleEv?.meta?.activeRunId, t3.runId);
      assert.equal(staleEv?.meta?.supersedeIfActive, true);
      await runtime.stopBehavior();
      await waitFor(() => runtime.getStatus().activeBehavior === null);

      const actionLogStoreUrl =
        [
          new URL('../../../wisp/dist/play/action-log-store.js', import.meta.url),
          new URL('../../wisp/dist/play/action-log-store.js', import.meta.url),
        ].find((u) => existsSync(u)) ?? new URL('../../wisp/dist/play/action-log-store.js', import.meta.url);
      assert.equal(existsSync(actionLogStoreUrl), true);
      const { ActionLogStore } = await import(actionLogStoreUrl.href);
      const rtStore = new ActionLogStore();
      for (const act of actionEvents) {
        assert.doesNotThrow(() => {
          rtStore.record({ entityId: 'ent_rt29', pluginId: 'wisp-plugin-minecraft', ...act });
        }, `ActionLogStore 应无异常接受 actionRecord: ${JSON.stringify(act)}`);
      }
    } finally {
      await runtime.dispose().catch(() => {});
      await conn.disconnect('mc29-done').catch(() => {});
    }
  });
} finally {
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(`\nMC29 汇总：${passed}/${total} 通过，${failures.length} 失败`);
if (failures.length > 0) {
  process.exit(1);
}
