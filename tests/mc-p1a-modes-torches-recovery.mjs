/**
 * MC13 回归测试：P1-A 五类持续 Mode、place_torches、引擎门控战斗/举盾/耕地护栏与可选死亡轻恢复。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { compileSchema } from '@wisp/plugin-api';
import { PLAY_PLAYBOOK_INDEX_MAX_CHARS } from '@wisp/play-api';

const DIST_DIR = new URL('../dist/', import.meta.url);
const REPO_ROOT = new URL('../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

async function importDist(relPath) {
  return import(new URL(relPath, DIST_DIR).href);
}

const mcPluginModule = await importDist('index.js');
const mcPlugin = mcPluginModule.default;
const {
  MC_PLUGIN_CONFIG_SCHEMA,
  MC_TOOL_NAMES,
  BUILTIN_BEHAVIOR_NAMES,
  BUILTIN_MODE_NAMES,
  BUILTIN_TASK_NAMES,
  BUILTIN_MODE_NAME_SET,
  BUILTIN_TASK_NAME_SET,
  BEHAVIOR_API_REFERENCE,
  loadBuiltinBehaviors,
  MC_PLAYBOOK_PROVIDER,
  McConnection,
  McSupervisor,
  PerEntityHaltBarrier,
  WorkerScriptRunner,
  BehaviorScriptStore,
  CharacterRuntime,
  StaticValidator,
} = mcPluginModule;
const { McNarrativeTracker } = await importDist('perception/narrative.js');
const { McReflexChannels } = await importDist('reflex/channels.js');
const { classifyMcEntity } = await importDist('connection/bot-session.js');
const { createDoorAwareMovements } = await importDist('connection/door-movements.js');
const { summarizeInventory } = await importDist('primitives/tool-strategy.js');
const {
  attackHostileEntity,
  defendWithShield,
  findSafeSpotAround,
  readLightLevelAt,
  scanNearbyHostiles,
  placeBlock,
} = await importDist('primitives/world.js');
const { harvestMatureCrop, scanNearbyCrops } = await importDist('primitives/interaction.js');

const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`FAIL  ${name}`);
    console.error(err);
  }
}

async function waitFor(pred, timeoutMs = 4000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

function makeVec3(x, y, z) {
  return {
    x,
    y,
    z,
    floored: () => makeVec3(Math.floor(x), Math.floor(y), Math.floor(z)),
    offset: (dx, dy, dz) => makeVec3(x + dx, y + dy, z + dz),
  };
}

function makeBlock(name, pos, opts = {}) {
  const props = { ...(opts.props ?? {}) };
  const emptyBB =
    name === 'air' ||
    name === 'cave_air' ||
    name === 'void_air' ||
    name === 'wheat' ||
    name === 'carrots' ||
    name === 'potatoes' ||
    name === 'beetroots' ||
    name === 'sweet_berry_bush' ||
    name === 'torch' ||
    name === 'wall_torch' ||
    name === 'soul_torch' ||
    name === 'soul_wall_torch' ||
    name === 'short_grass';
  return {
    name,
    diggable: name !== 'air' && name !== 'cave_air' && name !== 'bedrock',
    boundingBox: opts.boundingBox ?? (emptyBB ? 'empty' : 'block'),
    position: makeVec3(pos.x, pos.y, pos.z),
    getProperties: () => ({ ...props }),
    _setProp: (k, v) => {
      props[k] = v;
    },
    ...(opts.light !== undefined ? { light: opts.light } : {}),
    ...(opts.skyLight !== undefined ? { skyLight: opts.skyLight } : {}),
    ...(opts.metadata !== undefined ? { metadata: opts.metadata } : {}),
  };
}

function buildFlatWorldMap(xMin = -20, xMax = 20, zMin = -20, zMax = 20, floorY = 63, extra = {}) {
  const blocks = new Map();
  const key = (x, y, z) => `${x},${y},${z}`;
  for (let x = xMin; x <= xMax; x += 1) {
    for (let z = zMin; z <= zMax; z += 1) {
      blocks.set(
        key(x, floorY, z),
        makeBlock('stone', { x, y: floorY, z }, { light: extra.defaultLight, skyLight: extra.defaultSkyLight }),
      );
      for (let y = floorY + 1; y <= floorY + 4; y += 1) {
        blocks.set(
          key(x, y, z),
          makeBlock('air', { x, y, z }, { light: extra.defaultLight, skyLight: extra.defaultSkyLight }),
        );
      }
    }
  }
  return blocks;
}

function makeMockBot(options = {}) {
  const emitter = new EventEmitter();
  const state = {
    x: options.position?.x ?? 0.5,
    y: options.position?.y ?? 64,
    z: options.position?.z ?? 0.5,
    yaw: 0,
    pitch: 0,
    health: options.health ?? 20,
    food: options.food ?? 20,
    isAlive: true,
    onGround: true,
    isSleeping: false,
  };

  const blocks = options.blocks ?? buildFlatWorldMap();
  const invSlots = new Array(46).fill(null);
  const items = [];
  for (const it of options.items ?? []) {
    const slot = it.slot ?? (items.length < 36 ? 9 + items.length : 36);
    const entry = {
      name: it.name,
      count: it.count ?? 1,
      type: it.type ?? 1,
      slot,
    };
    items.push(entry);
    invSlots[slot] = entry;
  }
  let heldItem = options.heldItem ?? null;
  const entities = { ...(options.entities ?? {}) };
  const calls = {
    attack: [],
    equip: [],
    activateItem: [],
    deactivateItem: 0,
    activateBlock: [],
    dig: [],
    placeBlock: [],
    respawn: 0,
    chat: [],
    stepBackCount: 0,
    controlStates: [],
    clearControlStates: 0,
  };

  let backWalkTimer = null;
  let forwardWalkTimer = null;
  const stopBackWalk = () => {
    if (backWalkTimer !== null) {
      clearInterval(backWalkTimer);
      backWalkTimer = null;
    }
    if (forwardWalkTimer !== null) {
      clearInterval(forwardWalkTimer);
      forwardWalkTimer = null;
    }
  };

  const key = (x, y, z) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;

  const bot = {
    username: options.username ?? 'p1a_bot',
    isAlive: true,
    physics: { gravity: true },
    players: {},
    entities,
    entity: {
      id: 999,
      position: {
        get x() { return state.x; },
        set x(v) { state.x = v; },
        get y() { return state.y; },
        set y(v) { state.y = v; },
        get z() { return state.z; },
        set z(v) { state.z = v; },
      },
      get yaw() { return state.yaw; },
      set yaw(v) { state.yaw = v; },
      get pitch() { return state.pitch; },
      set pitch(v) { state.pitch = v; },
      get onGround() { return state.onGround; },
    },
    get health() { return state.health; },
    set health(v) { state.health = v; },
    get food() { return state.food; },
    set food(v) { state.food = v; },
    get heldItem() { return heldItem; },
    get isSleeping() { return state.isSleeping; },
    time: { timeOfDay: options.timeOfDay ?? 6000, day: 1 },
    game: { dimension: 'overworld' },
    isRaining: options.isRaining ?? false,
    thunderState: 0,
    inventory: {
      slots: invSlots,
      emptySlotCount: () => Math.max(0, 36 - items.length),
      items: () => [...items],
    },
    blockAt(vec) {
      return blocks.get(key(vec.x, vec.y, vec.z)) ?? null;
    },
    entityById(id) {
      return entities[String(id)] ?? null;
    },
    itemByName(name) {
      return items.find((i) => i.name === name && i.count > 0) ?? null;
    },
    async lookAt(vec) {
      const dx = vec.x - state.x;
      const dz = vec.z - state.z;
      state.yaw = Math.atan2(-dx, -dz);
    },
    async look(yaw, pitch) {
      state.yaw = yaw;
      state.pitch = pitch;
    },
    async equip(item, dest) {
      calls.equip.push({ name: item?.name ?? null, dest });
      if (dest === 'off-hand') {
        invSlots[45] = item;
      } else if (dest === 'hand') {
        heldItem = item;
      }
    },
    activateItem(offHand = false) {
      calls.activateItem.push({ offHand });
    },
    deactivateItem() {
      calls.deactivateItem += 1;
    },
    async attack(target) {
      calls.attack.push({
        id: target?.id ?? null,
        name: target?.name ?? null,
      });
    },
    async dig(blk) {
      calls.dig.push({ name: blk.name, pos: { x: blk.position.x, y: blk.position.y, z: blk.position.z } });
      blocks.set(
        key(blk.position.x, blk.position.y, blk.position.z),
        makeBlock('air', blk.position, { light: blk.light, skyLight: blk.skyLight }),
      );
    },
    async placeBlock(refBlock, faceVector) {
      const dest = {
        x: Math.floor(refBlock.position.x + faceVector.x),
        y: Math.floor(refBlock.position.y + faceVector.y),
        z: Math.floor(refBlock.position.z + faceVector.z),
      };
      const itemName = heldItem?.name ?? 'cobblestone';
      const placedName =
        itemName === 'torch' && faceVector.y === 0
          ? 'wall_torch'
          : itemName === 'wheat_seeds'
            ? 'wheat'
            : itemName === 'carrot'
              ? 'carrots'
              : itemName === 'potato'
                ? 'potatoes'
                : itemName === 'beetroot_seeds'
                  ? 'beetroots'
                  : itemName;
      calls.placeBlock.push({ itemName, placedName, dest, faceVector });
      if (typeof options.onPlaceBlock === 'function') {
        await options.onPlaceBlock({ itemName, placedName, dest, refBlock, faceVector, blocks });
      }
      blocks.set(
        key(dest.x, dest.y, dest.z),
        makeBlock(placedName, dest, { props: placedName === 'wheat' ? { age: 0 } : {}, light: 14 }),
      );
    },
    async activateBlock(blk) {
      calls.activateBlock.push({ name: blk.name, pos: { x: blk.position.x, y: blk.position.y, z: blk.position.z } });
      const props = blk.getProperties?.() ?? {};
      if (blk.name === 'sweet_berry_bush') {
        blk._setProp?.('age', 1);
      } else if (props.open !== undefined) {
        blk._setProp?.('open', !props.open);
      }
    },
    setControlState(control, on) {
      calls.controlStates.push({ control, state: on });
      if (control === 'back') {
        if (backWalkTimer !== null) {
          clearInterval(backWalkTimer);
          backWalkTimer = null;
        }
        if (on) {
          calls.stepBackCount += 1;
          backWalkTimer = setInterval(() => {
            state.x += Math.sin(state.yaw) * 0.16;
            state.z += Math.cos(state.yaw) * 0.16;
          }, 40);
          backWalkTimer.unref?.();
        }
      } else if (control === 'forward') {
        if (forwardWalkTimer !== null) {
          clearInterval(forwardWalkTimer);
          forwardWalkTimer = null;
        }
        if (on) {
          forwardWalkTimer = setInterval(() => {
            const nx = state.x - Math.sin(state.yaw) * 0.22;
            const nz = state.z - Math.cos(state.yaw) * 0.22;
            const fy = Math.floor(state.y + 0.05);
            const blockedFeet = blocks.get(key(nx, fy, nz))?.boundingBox === 'block';
            const blockedHead = blocks.get(key(nx, fy + 1, nz))?.boundingBox === 'block';
            if (!blockedFeet && !blockedHead) {
              state.x = nx;
              state.z = nz;
            }
          }, 30);
          forwardWalkTimer.unref?.();
        }
      }
    },
    clearControlStates() {
      calls.clearControlStates += 1;
      stopBackWalk();
    },
    pathfinder: {
      setGoal() {},
      stop() {},
      async goto(goal) {
        if (typeof options.onGoto === 'function') {
          await options.onGoto(goal, state, blocks);
        }
        state.x = goal.x;
        state.y = goal.y;
        state.z = goal.z;
      },
    },
    async waitForTicks() {},
    chat(msg) {
      calls.chat.push(msg);
    },
    respawn() {
      calls.respawn += 1;
      if (options.autoSpawnOnRespawn === true) {
        state.health = 20;
        bot.isAlive = true;
        emitter.emit('respawn');
        emitter.emit('spawn');
      }
    },
    quit(reason) {
      emitter.emit('end', reason ?? 'quit');
    },
    end(reason) {
      emitter.emit('end', reason ?? 'end');
    },
    on: (...args) => emitter.on(...args),
    once: (...args) => emitter.once(...args),
    off: (...args) => emitter.off(...args),
    removeListener: (...args) => emitter.removeListener(...args),
    emit: (...args) => emitter.emit(...args),
    _state: state,
    _blocks: blocks,
    _calls: calls,
    _entities: entities,
    _items: items,
    _invSlots: invSlots,
  };
  return bot;
}

function makeFakeCordisHost() {
  const rootCtx = new Context();
  const registeredAdapters = new Map();
  const entityScopes = new Map();
  const toolRegistry = () => {
    const tools = new Map();
    return {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
      async listVisible() {
        return [...tools.values()];
      },
      async invoke(name, args, execCtx) {
        const def = tools.get(name);
        if (!def) throw new Error(`Tool not found: ${name}`);
        return await def.execute(args, execCtx);
      },
    };
  };
  const promptRegistry = () => {
    const providers = new Map();
    return {
      context(spec) {
        providers.set(spec.name, spec);
        return () => providers.delete(spec.name);
      },
      listContextProviders() {
        return [...providers.values()];
      },
      async renderAll() {
        const out = [];
        for (const p of providers.values()) {
          const text = await p.render();
          if (text !== null) out.push({ name: p.name, text });
        }
        return out;
      },
    };
  };

  rootCtx.provide('kernel', { get dataDir() { return ''; } });
  rootCtx.provide('tools', toolRegistry());
  rootCtx.provide('prompts', promptRegistry());
  rootCtx.provide('entities', {
    list: () => [...entityScopes.values()],
    get: (id) => entityScopes.get(id),
    onAttach: () => () => {},
  });
  rootCtx.provide('play', {
    registerGame(adapter) {
      registeredAdapters.set(adapter.gameId, adapter);
      return () => registeredAdapters.delete(adapter.gameId);
    },
    onBodyEvent() {},
    reportState() { return true; },
    clearState() {},
    recordAction() {},
    isUserAccount: () => false,
    async recordSighting() {},
  });

  function createEntityScope(entityId) {
    const tools = toolRegistry();
    const prompts = promptRegistry();
    const triggers = [];
    const child = rootCtx.isolate('tools').isolate('prompts');
    const fiber = child.plugin((sc) => {
      sc.provide('tools', tools);
      sc.provide('prompts', prompts);
    });
    const scope = {
      entityId,
      ctx: fiber.ctx,
      _fiber: fiber,
      _tools: tools,
      _prompts: prompts,
      _triggers: triggers,
      async enqueueTrigger(input) {
        triggers.push(input);
      },
      async dispose() {
        await fiber.dispose();
      },
    };
    entityScopes.set(entityId, scope);
    return scope;
  }

  return { rootCtx, registeredAdapters, createEntityScope };
}

const tempRoot = mkdtempSync(join(tmpdir(), 'mc13-p1a-'));

try {
  // ---- 1. Registry / Schema / Playbook / StaticValidator ----
  await test('1. Registry 内置行为（0 Mode + >=20 Task）、Config Schema 与 Playbook 预算全合规', async () => {
    assert.equal(BUILTIN_MODE_NAMES.length, 0);
    assert.ok(BUILTIN_TASK_NAMES.length >= 20);
    assert.equal(
      BUILTIN_BEHAVIOR_NAMES.length,
      BUILTIN_MODE_NAMES.length + BUILTIN_TASK_NAMES.length,
    );
    for (const m of BUILTIN_MODE_NAMES) {
      assert.equal(BUILTIN_TASK_NAME_SET.has(m), false, `Mode ${m} 不得重复出现在 Task 集`);
    }
    for (const t of BUILTIN_TASK_NAMES) {
      assert.equal(BUILTIN_MODE_NAME_SET.has(t), false, `Task ${t} 不得重复出现在 Mode 集`);
    }

    const validator = new StaticValidator();
    const loaded = loadBuiltinBehaviors();
    assert.equal(loaded.length, BUILTIN_BEHAVIOR_NAMES.length);
    for (const entry of loaded) {
      const res = validator.validate(entry.code);
      assert.equal(res.ok, true, `${entry.name} 静态安全校验失败: ${JSON.stringify(res)}`);
    }

    assert.ok(BEHAVIOR_API_REFERENCE.includes('api.sense.lightAt'));
    assert.ok(BEHAVIOR_API_REFERENCE.includes('api.sense.nearbyHostiles'));
    assert.ok(BEHAVIOR_API_REFERENCE.includes('api.sense.scanCrops'));
    assert.ok(BEHAVIOR_API_REFERENCE.includes('api.actions.attackHostile'));
    assert.ok(BEHAVIOR_API_REFERENCE.includes('api.actions.defendWithShield'));
    assert.ok(BEHAVIOR_API_REFERENCE.includes('api.actions.harvestMatureCrop'));

    const diskSchema = JSON.parse(readFileSync(join(REPO_ROOT, 'dist', 'config-schema.json'), 'utf8'));
    assert.deepEqual(diskSchema, MC_PLUGIN_CONFIG_SCHEMA);
    assert.equal(compileSchema(MC_PLUGIN_CONFIG_SCHEMA).ok, true);
    assert.equal(MC_PLUGIN_CONFIG_SCHEMA.properties.defaultMode, undefined);
    assert.deepEqual(MC_PLUGIN_CONFIG_SCHEMA.properties.deathRecovery.enum, ['teardown', 'respawn']);
    assert.equal(MC_PLUGIN_CONFIG_SCHEMA.properties.deathRecovery.default, 'respawn');

    const idx = MC_PLAYBOOK_PROVIDER.getIndex('ent_mc13');
    assert.ok(idx.topics.length >= 7);
    assert.ok(idx.suggestedSections.length >= 5);
    const jsonChars = [...JSON.stringify(idx)].length;
    assert.ok(jsonChars <= PLAY_PLAYBOOK_INDEX_MAX_CHARS, `Playbook JSON 超限: ${jsonChars}`);
  });

  // ---- 2. Engine-Gated Primitives & McSupervisor Guards ----
  await test('2. attackHostile 硬禁非敌对/苦力怕/低血量；defendWithShield 必释放；作物只收成熟且禁拆 farmland；lightAt/placeBlock', async () => {
    const blocks = buildFlatWorldMap(-10, 10, -10, 10, 63, { defaultLight: 3, defaultSkyLight: 0 });
    blocks.set('1,63,0', makeBlock('farmland', { x: 1, y: 63, z: 0 }, { light: 9, skyLight: 9 }));
    blocks.set('1,64,0', makeBlock('wheat', { x: 1, y: 64, z: 0 }, { props: { age: 7 }, light: 9, skyLight: 9 }));
    blocks.set('2,63,0', makeBlock('farmland', { x: 2, y: 63, z: 0 }, { light: 9, skyLight: 9 }));
    blocks.set('2,64,0', makeBlock('wheat', { x: 2, y: 64, z: 0 }, { props: { age: 3 }, light: 9, skyLight: 9 }));
    blocks.set('3,64,0', makeBlock('sweet_berry_bush', { x: 3, y: 64, z: 0 }, { props: { age: 2 }, light: 9, skyLight: 9 }));
    blocks.set('-2,64,0', makeBlock('cave_air', { x: -2, y: 64, z: 0 }, { light: 2, skyLight: 0 }));

    const entities = {
      10: { id: 10, name: 'player', username: 'steve', type: 'player', position: { x: 1.5, y: 64, z: 0.5 } },
      11: { id: 11, name: 'cow', type: 'mob', position: { x: 1.5, y: 64, z: 1.5 } },
      12: { id: 12, name: 'creeper', type: 'mob', position: { x: 2.0, y: 64, z: 0.5 } },
      13: { id: 13, name: 'mystery_unit', type: 'entity', position: { x: 2.0, y: 64, z: -1.0 } },
      14: { id: 14, name: 'skeleton', type: 'mob', position: { x: 2.0, y: 64, z: 0.5 } },
      15: { id: 15, name: 'zombie', type: 'mob', position: { x: 50, y: 64, z: 0.5 } },
    };

    const bot = makeMockBot({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks,
      entities,
      items: [
        { name: 'shield', count: 1 },
        { name: 'wheat_seeds', count: 3 },
        { name: 'torch', count: 4 },
      ],
    });
    const ctx = { checkAlive: () => ({ ok: true }), remainingMs: 5000, now: Date.now() };
    const sup = new McSupervisor({ autonomyRadiusBlocks: 20 });

    // attackHostile hard rejections
    const attackFn = attackHostileEntity(bot, {
      checkWithinRadius: (pos) => sup.checkWithinAutonomyRadius(pos, { x: 0, y: 64, z: 0 }),
    });
    for (const badId of ['10', '11', '13']) {
      const r = await attackFn({ handle: badId }, ctx);
      assert.equal(r.outcome, 'failure');
      assert.equal(r.reason, 'forbidden_target_category');
    }
    const ctrlLog = [];
    bot.setControlState = (ctrl, val) => {
      ctrlLog.push([ctrl, val]);
    };

    // 苦力怕默认即放行直接挥击并自动触发疾跑击退，并在退出时释放 sprint
    const creeperDirectRes = await attackFn({ handle: '12' }, ctx);
    assert.equal(creeperDirectRes.outcome, 'success');
    assert.equal(bot._calls.attack.length, 1);
    assert.equal(
      ctrlLog.some(([c, v]) => c === 'sprint' && v === true),
      true,
      '打击苦力怕前应默认开启 sprint 击退',
    );
    const lastSprint = [...ctrlLog].reverse().find(([c]) => c === 'sprint');
    assert.deepEqual(lastSprint, ['sprint', false], '攻击结束/退出 finally 必须释放 sprint');
    bot._calls.attack.length = 0;

    // 显式传入 minHp 时仍尊重撤退线；默认 / minHp=0 允许低血背水一战
    bot._state.health = 5;
    const lowHpExplicit = await attackFn({ handle: '14', minHp: 6 }, ctx);
    assert.equal(lowHpExplicit.outcome, 'failure');
    assert.equal(lowHpExplicit.reason, 'low_health_retreat');

    bot._state.health = 2;
    const lastStandRes = await attackFn({ handle: '14' }, ctx);
    assert.equal(lastStandRes.outcome, 'success', '去保姆化后默认 minHp=0 应允许低血背水一战');
    bot._calls.attack.length = 0;

    bot._state.health = 20;
    const skelRes = await attackFn({ handle: '14' }, ctx);
    assert.equal(skelRes.outcome, 'success');
    assert.equal(bot._calls.attack.length, 1);

    const outOfRangeRes = await attackFn({ handle: '15' }, ctx);
    assert.equal(outOfRangeRes.outcome, 'failure');

    // scanNearbyHostiles 含苦力怕蓄爆状态 ignited 标记
    entities['12'].metadata = [];
    entities['12'].metadata[16] = 1;
    const scannedHostiles = scanNearbyHostiles(bot, { maxDistance: 16 });
    assert.ok(scannedHostiles.some((h) => h.name === 'skeleton' && h.isRanged === true));
    const scannedCreeper = scannedHostiles.find((h) => h.name === 'creeper' && h.isCreeper === true);
    assert.ok(scannedCreeper);
    assert.equal(scannedCreeper.ignited, true, 'metadata[16]=1 的苦力怕应标记 ignited: true');
    entities['12'].metadata[16] = 0;
    const calmCreeper = scanNearbyHostiles(bot, { maxDistance: 16 }).find((h) => h.handle === '12');
    assert.equal(calmCreeper?.ignited, false);

    // defendWithShield interrupts cleanly & always releases deactivateItem() (post-equip & mid-hold)
    let aliveTicks = 0;
    const abortCtx = {
      checkAlive: () => {
        aliveTicks += 1;
        return aliveTicks >= 4 ? { ok: false, reason: 'halted' } : { ok: true };
      },
      remainingMs: 5000,
      now: Date.now(),
      resolveEntityPosition: () => ({ x: 2, y: 64, z: 0.5 }),
    };
    const shieldAbort = await defendWithShield(bot)({ holdMs: 800, handle: '14' }, abortCtx);
    assert.equal(shieldAbort.outcome, 'interrupted');
    assert.ok(bot._calls.activateItem.length >= 1, '进入格挡循环后应触发 activateItem(true)');
    assert.equal(bot._calls.deactivateItem, 1, '举盾中途被急停必须调用 deactivateItem');

    // farmland protection in McSupervisor + scanNearbyCrops + harvestMatureCrop
    const farmlandGuard = sup.checkDigAllowed({ position: { x: 1, y: 63, z: 0 }, blockName: 'farmland' });
    assert.equal(farmlandGuard.ok, false);
    assert.equal(farmlandGuard.reason, 'protected_player_structure');

    const crops = scanNearbyCrops(bot, { maxDistance: 6 });
    assert.equal(crops.length, 2, '只应扫出 mature wheat 与 sweet_berry_bush');
    assert.equal(crops[0].name, 'wheat');
    assert.equal(crops[1].name, 'sweet_berry_bush');

    const wheatRes = await harvestMatureCrop(bot)({ position: { x: 1, y: 64, z: 0 }, replant: true }, ctx);
    assert.equal(wheatRes.outcome, 'success');
    assert.equal(wheatRes.output.replanted, true);
    assert.equal(bot.blockAt(makeVec3(1, 64, 0)).name, 'wheat');
    assert.equal(bot.blockAt(makeVec3(1, 63, 0)).name, 'farmland');

    // sweet_berry_bush must refuse if standing in bush, succeed from adjacent tile
    bot._state.x = 3.5;
    bot._state.z = 0.5;
    const inBushRes = await harvestMatureCrop(bot)({ position: { x: 3, y: 64, z: 0 } }, ctx);
    assert.equal(inBushRes.outcome, 'failure');
    assert.equal(inBushRes.reason, 'must_not_step_in_berry_bush');

    bot._state.x = 4.2;
    const adjBushRes = await harvestMatureCrop(bot)({ position: { x: 3, y: 64, z: 0 } }, ctx);
    assert.equal(adjBushRes.outcome, 'success');
    assert.equal(adjBushRes.output.kind, 'berry_bush');
    assert.equal(bot.blockAt(makeVec3(3, 64, 0)).name, 'sweet_berry_bush');

    // readLightLevelAt + cave_air torch placement
    const lightDark = readLightLevelAt(bot, { x: -2, y: 64, z: 0 });
    assert.equal(lightDark.known, true);
    assert.equal(lightDark.combined, 2);
    bot._state.x = 0.5;
    bot._state.z = 0.5;
    await bot.equip(bot.itemByName('torch'), 'hand');
    const torchRes = await placeBlock(bot)({ placePos: { x: -2, y: 64, z: 0 } }, ctx);
    assert.equal(torchRes.outcome, 'success');
    assert.equal(bot.blockAt(makeVec3(-2, 64, 0)).name, 'torch');
  });

  // ---- 3. Real Worker + CharacterRuntime: 5 Modes + Stationary Watchdog + place_torches ----
  await test('3. Real Worker + CharacterRuntime 验证 renderWorldView 过滤、静止看门狗不误报、5 Mode 与 place_torches', async () => {
    const dir = join(tempRoot, 'rt-scripts');
    const runner = new WorkerScriptRunner();
    const store = new BehaviorScriptStore({
      dataDir: dir,
      builtins: loadBuiltinBehaviors(),
      validator: runner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });

    // 3a. standby + shelter + guard + scout + place_torches
    {
      const blocks = buildFlatWorldMap(-12, 12, -12, 12, 63, { defaultLight: 2, defaultSkyLight: 0 });
      // Build a small sheltered room around x:4..6, z:4..6, roof at y=66
      for (let x = 3; x <= 7; x += 1) {
        for (let z = 3; z <= 7; z += 1) {
          blocks.set(`${x},66,${z}`, makeBlock('stone', { x, y: 66, z }, { light: 2, skyLight: 0 }));
        }
      }
      for (let x = 3; x <= 7; x += 1) {
        blocks.set(`${x},65,3`, makeBlock('cobblestone', { x, y: 65, z: 3 }, { light: 2 }));
        blocks.set(`${x},65,7`, makeBlock('cobblestone', { x, y: 65, z: 7 }, { light: 2 }));
      }
      for (let z = 3; z <= 7; z += 1) {
        blocks.set(`3,65,${z}`, makeBlock('cobblestone', { x: 3, y: 65, z }, { light: 2 }));
        blocks.set(`7,65,${z}`, makeBlock('cobblestone', { x: 7, y: 65, z }, { light: 2 }));
      }
      // 2-high doorway facing bot so room is authentically surface-accessible
      blocks.set('5,65,3', makeBlock('air', { x: 5, y: 65, z: 3 }, { light: 2 }));
      // Mature wheat + sweet berries for forage
      blocks.set('-2,63,0', makeBlock('farmland', { x: -2, y: 63, z: 0 }, { light: 9 }));
      blocks.set('-2,64,0', makeBlock('wheat', { x: -2, y: 64, z: 0 }, { props: { age: 7 }, light: 9 }));

      const entities = {
        21: { id: 21, name: 'player', username: 'Master', type: 'player', position: { x: 1, y: 64, z: 1 } },
        22: { id: 22, name: 'zombie', type: 'mob', position: { x: 2.5, y: 64, z: 0.5 } },
      };

      const bot = makeMockBot({
        position: { x: 0.5, y: 64, z: 0.5 },
        blocks,
        entities,
        items: [
          { name: 'torch', count: 6 },
          { name: 'shield', count: 1 },
          { name: 'iron_sword', count: 1 },
          { name: 'wheat_seeds', count: 2 },
        ],
      });
      const conn = new McConnection(
        {
          address: { host: '127.0.0.1', port: 25565 },
          identity: { username: 'p1a_rt' },
        },
        async () => bot,
      );
      await conn.connect();
      const barrier = new PerEntityHaltBarrier('ent_p1a');
      const observations = [];
      const rt = new CharacterRuntime({
        entityId: 'ent_p1a',
        username: 'p1a_rt',
        connection: conn,
        cerebellumBackend: null, // pathfinder-stub 契约测试
        haltBarrier: barrier,
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 12_000,
        stuckTimeoutMs: 250,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 10,
        now: () => Date.now(),
        onObservation: (obs) => observations.push(obs),
      });

      try {
        // renderWorldView displays Idle Slot default null and exposes guard/forage/accompany/place_torches in Task list
        const view = await rt.renderWorldView();
        assert.ok(view !== null);
        assert.ok(view.includes('空闲小动作插槽（mc_set_idle）：当前 null'));
        const taskLine = view.split('\n').find((l) => l.includes('可用实时能力（mc_run_behavior')) ?? '';
        assert.ok(taskLine.includes('place_torches'));
        assert.ok(taskLine.includes('guard'));
        assert.ok(taskLine.includes('forage'));

        // guard engages zombie while never touching player
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        const gStart = await rt.runBehavior('guard', { guardRadius: 10, pollIntervalMs: 150 });
        assert.equal(gStart.ok, true);
        const attackedZombie = await waitFor(() => bot._calls.attack.some((a) => a.name === 'zombie'), 3000);
        assert.equal(attackedZombie, true, 'guard 应攻击附近僵尸');
        assert.equal(bot._calls.attack.some((a) => a.name === 'player'), false, '绝不攻击玩家');

        // Clear zombie -> quiet post guard shouldn't false-stall
        delete entities[22];
        await new Promise((r) => setTimeout(r, 300));
        await rt.pollPerceptionNow();
        assert.equal(rt.getStatus().activeBehavior?.behaviorName, 'guard');

        // forage harvests & replants wheat
        const fStart = await rt.runBehavior('forage', { targetCount: 1, maxDistance: 8, pollIntervalMs: 150 });
        assert.equal(fStart.ok, true);
        const harvested = await waitFor(
          () => bot._calls.dig.some((d) => d.name === 'wheat') && bot.blockAt(makeVec3(-2, 64, 0)).name === 'wheat',
          3500,
        );
        assert.equal(harvested, true, 'forage 应收割成熟小麦并补种');
        assert.equal(bot.blockAt(makeVec3(-2, 63, 0)).name, 'farmland');

        // scout finite cycle completion
        await rt.stopBehavior('switch-to-scout');
        const scoutRun = await rt.runBehavior('scout', { maxCycles: 1, waypointsPerCycle: 2, radius: 8, pollIntervalMs: 100 });
        assert.equal(scoutRun.ok, true);
        const scoutDone = await waitFor(
          () => rt.getStatus().recentOutcomes.some((o) => o.runId === scoutRun.runId),
          5000,
        );
        assert.equal(scoutDone, true);
        const scoutOut = rt.getStatus().recentOutcomes.find((o) => o.runId === scoutRun.runId);
        assert.equal(scoutOut.status, 'completed');
        assert.equal(scoutOut.output.status, 'scout_complete');
        assert.ok(scoutOut.output.waypointsVisited >= 1);

        // place_torches task places torches in dark spots and respects selfPlacedBlocks
        const prePlaceCount = bot._calls.placeBlock.length;
        const torchTask = await rt.runBehavior('place_torches', { count: 2, radius: 8, spacing: 4, lightThreshold: 7 });
        assert.equal(torchTask.ok, true);
        const torchDone = await waitFor(
          () => rt.getStatus().recentOutcomes.some((o) => o.runId === torchTask.runId),
          5000,
        );
        assert.equal(torchDone, true);
        const torchOut = rt.getStatus().recentOutcomes.find((o) => o.runId === torchTask.runId);
        assert.equal(torchOut.status, 'completed');
        assert.ok(torchOut.output.placedCount >= 1);
        assert.ok(bot._calls.placeBlock.length > prePlaceCount);
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 3b. Missing torch fails cleanly without crash
    {
      const bot = makeMockBot({ items: [] });
      const conn = new McConnection(
        {
          address: { host: '127.0.0.1', port: 25565 },
          identity: { username: 'p1a_notorch' },
        },
        async () => bot,
      );
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_no_torch',
        username: 'p1a_notorch',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_no_torch'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 10,
        now: () => Date.now(),
      });
      try {
        const res = await rt.runBehavior('place_torches', { count: 2 });
        assert.equal(res.ok, true);
        const done = await waitFor(() => rt.getStatus().recentOutcomes.length > 0, 3000);
        assert.equal(done, true);
        assert.equal(rt.getStatus().recentOutcomes[0].output.reason, 'missing_torch');
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 3c. Well-lit terrain skips placing torches and returns status=well_lit
    {
      const brightBlocks = buildFlatWorldMap(-8, 8, -8, 8, 63, { defaultLight: 15, defaultSkyLight: 15 });
      const bot = makeMockBot({
        blocks: brightBlocks,
        items: [{ name: 'torch', count: 4 }],
      });
      const conn = new McConnection(
        {
          address: { host: '127.0.0.1', port: 25565 },
          identity: { username: 'p1a_bright' },
        },
        async () => bot,
      );
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_bright',
        username: 'p1a_bright',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_bright'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 10,
        now: () => Date.now(),
      });
      try {
        const res = await rt.runBehavior('place_torches', { count: 2, radius: 6 });
        assert.equal(res.ok, true);
        const done = await waitFor(() => rt.getStatus().recentOutcomes.length > 0, 3000);
        assert.equal(done, true);
        assert.equal(rt.getStatus().recentOutcomes[0].output.status, 'well_lit');
        assert.equal(bot._calls.placeBlock.length, 0);
      } finally {
        await rt.dispose();
        await conn.disconnect();
      }
    }
  });

  // ---- 4. Death Light-Recovery ('respawn' default vs explicit 'teardown' + timeout + disconnect) ----
  await test('4. deathRecovery 默认 respawn 保持工具自动重生；显式 teardown 兼容既有退服契约', async () => {
    // 4a. Explicit teardown check
    {
      const host = makeFakeCordisHost();
      const bots = new Map();
      const fiber = host.rootCtx.plugin(mcPlugin, {
        dataDir: join(tempRoot, 'cordis-td'),
        defaultMode: null,
        deathRecovery: 'teardown',
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        botFactory: async (cfg) => {
          const b = makeMockBot({ username: cfg.username });
          bots.set(cfg.username, b);
          return b;
        },
      });
      await fiber;
      const adapter = host.registeredAdapters.get('minecraft');
      const lost = [];
      adapter.onBodyLost((eid, kind) => lost.push({ eid, kind }));
      const scope = host.createEntityScope('ent_td');
      await scope._fiber;
      await adapter.join(scope, { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'bot_td' } });
      assert.equal((await scope._tools.listVisible()).length, MC_TOOL_NAMES.length);
      bots.get('bot_td').emit('death');
      assert.deepEqual(lost, [{ eid: 'ent_td', kind: 'died' }]);
      await waitFor(async () => (await scope._tools.listVisible()).length === 0);
      await scope.dispose();
      await fiber.dispose();
    }

    // 4b. Default (omitted deathRecovery -> 'respawn'): keep tools alive, clear mode, emit observations, respawn & re-anchor
    {
      const host = makeFakeCordisHost();
      const bots = new Map();
      const fiber = host.rootCtx.plugin(mcPlugin, {
        dataDir: join(tempRoot, 'cordis-rsp'),
        deathRespawnTimeoutMs: 1200,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        botFactory: async (cfg) => {
          const b = makeMockBot({ username: cfg.username, blocks: buildFlatWorldMap(-10, 130, -50, 10, 69) });
          bots.set(cfg.username, b);
          return b;
        },
      });
      await fiber;
      const adapter = host.registeredAdapters.get('minecraft');
      const lost = [];
      adapter.onBodyLost((eid, kind, detail) => lost.push({ eid, kind, detail }));
      const scope = host.createEntityScope('ent_rsp');
      await scope._fiber;
      await adapter.join(scope, { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'bot_rsp' } });

      const rt = adapter.getRuntime('ent_rsp');
      await rt.replaceBehavior(
        'idle_rsp_probe',
        `export const meta = { name: 'idle_rsp_probe', description: 'idle rsp probe', params: {} };
         export async function run(api) {
           while (!api.aborted) { await api.actions.wait({ ms: 40 }); }
           return { ok: true };
         }`,
      );
      await scope._tools.invoke('mc_set_idle', { name: 'idle_rsp_probe' }, { entityId: 'ent_rsp' });
      await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_rsp_probe');

      const bot = bots.get('bot_rsp');
      bot.isAlive = false;
      bot.health = 0;
      bot.emit('death');

      assert.equal(lost.length, 0, 'respawn 模式下死亡不得触发 onBodyLost');
      assert.equal((await scope._tools.listVisible()).length, MC_TOOL_NAMES.length, '死亡期间工具必须保留');
      await waitFor(() => rt.getStatus().activeBehavior === null);
      assert.equal(rt.getStatus().idleSlot.name, null, '死亡必须清空 Idle Slot');

      const setWhileDead = await scope._tools.invoke('mc_set_idle', { name: 'idle_rsp_probe' }, { entityId: 'ent_rsp' });
      assert.equal(setWhileDead.ok, false);
      assert.equal(setWhileDead.reason, 'respawning');

      const contextsWhileDead = await scope._prompts.renderAll();
      assert.ok(contextsWhileDead.some((c) => c.name === 'mc-world-view' && c.text.includes('respawning')));

      // Trigger respawn -> spawn at new bed location
      bot._state.x = 120.5;
      bot._state.y = 70;
      bot._state.z = -40.5;
      bot.isAlive = true;
      bot.health = 20;
      bot.emit('respawn');
      bot.emit('spawn');

      assert.equal(lost.length, 0);
      assert.equal(rt.getStatus().state, 'idle');
      assert.ok(scope._triggers.some((t) => t.meta?.kind === 'body-died'));
      assert.ok(scope._triggers.some((t) => t.meta?.kind === 'body-respawned'));

      // Can remount idle slot and move around at new spawn anchor
      const setAfterRespawn = await scope._tools.invoke('mc_set_idle', { name: 'idle_rsp_probe' }, { entityId: 'ent_rsp' });
      assert.equal(setAfterRespawn.ok, true);
      await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_rsp_probe');

      // 4c. Respawn timeout fallback -> onBodyLost('lost')
      bot.isAlive = false;
      bot.health = 0;
      bot.emit('death');
      const fellBack = await waitFor(() => lost.length === 1, 2500);
      assert.equal(fellBack, true);
      assert.equal(lost[0].kind, 'lost');
      assert.ok(bot._calls.respawn >= 1, '超时前应尝试调用 bot.respawn()');
      await waitFor(async () => (await scope._tools.listVisible()).length === 0);

      await scope.dispose();
      await fiber.dispose();
    }

    // 4d. Real disconnect ('end') during deadRespawning immediately triggers onBodyLost('lost')
    {
      const host = makeFakeCordisHost();
      const bots = new Map();
      const fiber = host.rootCtx.plugin(mcPlugin, {
        dataDir: join(tempRoot, 'cordis-rsp-disc'),
        defaultMode: null,
        deathRecovery: 'respawn',
        deathRespawnTimeoutMs: 10_000,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        botFactory: async (cfg) => {
          const b = makeMockBot({ username: cfg.username });
          bots.set(cfg.username, b);
          return b;
        },
      });
      await fiber;
      const adapter = host.registeredAdapters.get('minecraft');
      const lost = [];
      adapter.onBodyLost((eid, kind) => lost.push({ eid, kind }));
      const scope = host.createEntityScope('ent_rsp_disc');
      await scope._fiber;
      await adapter.join(scope, { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'bot_disc' } });
      const bot = bots.get('bot_disc');
      bot.isAlive = false;
      bot.health = 0;
      bot.emit('death');
      assert.equal(lost.length, 0);
      bot.emit('end', 'socket_reset');
      assert.equal(lost.length, 1);
      assert.equal(lost[0].kind, 'lost');
      await waitFor(async () => (await scope._tools.listVisible()).length === 0);
      await scope.dispose();
      await fiber.dispose();
    }
  });

  // ---- 5. Narrative P1-A Outcome Coverage ----
  await test('5. McNarrativeTracker recordActivityOutcome 覆盖 place_torches / forage / scout / guard', () => {
    const nar = new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } });
    const torchOk = nar.recordActivityOutcome({
      entityId: 'e1',
      behaviorName: 'place_torches',
      state: 'succeeded',
      output: { status: 'torches_placed', placedCount: 3 },
      nowMs: 1000,
      occurredAt: '2026-12-02T15:00:00Z',
    });
    assert.ok(torchOk !== null && torchOk.text.includes('3'));

    const forageOk = nar.recordActivityOutcome({
      entityId: 'e1',
      behaviorName: 'forage',
      state: 'succeeded',
      output: { harvestedCount: 4, replantedCount: 4 },
      nowMs: 2000,
      occurredAt: '2026-12-02T15:00:02Z',
    });
    assert.ok(forageOk !== null && forageOk.text.includes('补种'));

    const scoutOk = nar.recordActivityOutcome({
      entityId: 'e1',
      behaviorName: 'scout',
      state: 'succeeded',
      output: { waypointsVisited: 4, hostileMaxSeen: 2 },
      nowMs: 3000,
      occurredAt: '2026-12-02T15:00:03Z',
    });
    assert.ok(scoutOk !== null && scoutOk.text.includes('4') && scoutOk.text.includes('2'));

    const guardFail = nar.recordActivityOutcome({
      entityId: 'e1',
      behaviorName: 'guard',
      state: 'failed',
      output: { reason: 'low_health_retreat' },
      nowMs: 5000,
      occurredAt: '2026-12-02T15:00:05Z',
    });
    assert.ok(guardFail !== null && guardFail.text.includes('警戒'));
  });

  // ---- 6. R1 Regression (a)(b)(c): 中立生物硬拦截、夜间 skyLight/cave_air/OOB 跳过、副手盾与冻结防卡死 ----
  await test('6. R1(a)(b)(c) 中立生物/未命名敌对拒绝；夜间 skyLight 与 cave_air、edge OOB 跳过；副手 slots[45] 与冻结举盾', async () => {
    // 6a. classifyMcEntity + scanNearbyHostiles + attackHostileEntity reject zombified_piglin/piglin/enderman/unnamed hostile
    assert.equal(classifyMcEntity({ id: 1, name: 'zombified_piglin', type: 'hostile', position: { x: 1, y: 64, z: 0 } }), null);
    assert.equal(classifyMcEntity({ id: 2, name: 'piglin', type: 'hostile', position: { x: 1, y: 64, z: 0 } }), null);
    assert.equal(classifyMcEntity({ id: 3, name: 'enderman', type: 'hostile', position: { x: 1, y: 64, z: 0 } }), null);
    assert.equal(classifyMcEntity({ id: 4, name: '', type: 'hostile', position: { x: 1, y: 64, z: 0 } }), null);
    assert.equal(classifyMcEntity({ id: 5, name: 'zombie', type: 'hostile', position: { x: 1, y: 64, z: 0 } }), 'hostileMob');

    const mobEntities = {
      101: { id: 101, name: 'zombified_piglin', type: 'hostile', position: { x: 2.0, y: 64, z: 0.5 } },
      102: { id: 102, name: 'piglin', type: 'hostile', position: { x: 2.2, y: 64, z: 0.5 } },
      103: { id: 103, name: 'enderman', type: 'hostile', position: { x: 2.4, y: 64, z: 0.5 } },
      104: { id: 104, name: '', type: 'hostile', position: { x: 2.6, y: 64, z: 0.5 } },
      105: { id: 105, name: 'skeleton', type: 'hostile', position: { x: 3.0, y: 64, z: 0.5 } },
    };
    const mobBot = makeMockBot({ entities: mobEntities });
    const mobCtx = { checkAlive: () => ({ ok: true }), remainingMs: 4000, now: Date.now() };
    const mobList = scanNearbyHostiles(mobBot, { maxDistance: 12, includeCreepers: true });
    assert.deepEqual(mobList.map((m) => m.name), ['skeleton']);

    const atk = attackHostileEntity(mobBot);
    for (const h of ['101', '102', '103', '104']) {
      const r = await atk({ handle: h }, mobCtx);
      assert.equal(r.outcome, 'failure');
      assert.equal(r.reason, 'forbidden_target_category');
    }
    assert.equal(mobBot._calls.attack.length, 0);

    // 6b. Night skyLight attenuation & cave_air in findSafeSpotAround
    const nightBlocks = buildFlatWorldMap(-10, 10, -10, 10, 63, { defaultLight: 0, defaultSkyLight: 15 });
    nightBlocks.set('2,64,0', makeBlock('cave_air', { x: 2, y: 64, z: 0 }, { light: 1, skyLight: 0 }));
    nightBlocks.set('2,65,0', makeBlock('cave_air', { x: 2, y: 65, z: 0 }, { light: 1, skyLight: 0 }));
    const nightBot = makeMockBot({ blocks: nightBlocks, timeOfDay: 18000 });
    const nightLight = readLightLevelAt(nightBot, { x: 0, y: 64, z: 0 });
    assert.equal(nightLight.known, true);
    assert.equal(nightLight.skyLight, 15);
    assert.ok(nightLight.combined <= 4, `午夜 skyLight=15 有效亮度应 <= 4，实际 ${nightLight.combined}`);

    nightBot.time.timeOfDay = 6000;
    const dayLight = readLightLevelAt(nightBot, { x: 0, y: 64, z: 0 });
    assert.equal(dayLight.combined, 15);

    const caveOnly = new Map();
    caveOnly.set('2,63,0', makeBlock('stone', { x: 2, y: 63, z: 0 }));
    caveOnly.set('2,64,0', makeBlock('cave_air', { x: 2, y: 64, z: 0 }, { light: 1, skyLight: 0 }));
    caveOnly.set('2,65,0', makeBlock('cave_air', { x: 2, y: 65, z: 0 }, { light: 1, skyLight: 0 }));
    const caveSpot = findSafeSpotAround(makeMockBot({ blocks: caveOnly }), {
      around: { x: 0.5, y: 64, z: 0.5 },
      minRadius: 1,
      maxRadius: 4,
      requireAirFeet: true,
    });
    assert.ok(
      caveSpot && caveSpot.found === true && caveSpot.position && caveSpot.position.x === 2.5 && caveSpot.position.z === 0.5,
      'cave_air 必须被识别为合法空气脚下站位',
    );

    // place_torches: edge OOB sample skips rather than aborting, plus true <=4m OOB failure & selfPlacedCount
    const runner = new WorkerScriptRunner();
    const store = new BehaviorScriptStore({
      dataDir: join(tempRoot, 'r1-torch-scripts'),
      builtins: loadBuiltinBehaviors(),
      validator: runner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const edgeBlocks = buildFlatWorldMap(-6, 18, -6, 6, 63, { defaultLight: 0, defaultSkyLight: 15 });
    const edgeEntities = {
      1: { id: 1, name: 'player', username: 'Master', type: 'player', position: { x: 0, y: 64, z: 0 } },
    };
    const edgeBot = makeMockBot({
      position: { x: 14.5, y: 64, z: 0.5 },
      blocks: edgeBlocks,
      entities: edgeEntities,
      timeOfDay: 18000,
      items: [{ name: 'torch', count: 4 }],
    });
    const edgeConn = new McConnection(
      { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'edge_torch_bot' } },
      async () => edgeBot,
    );
    await edgeConn.connect();
    const edgeRt = new CharacterRuntime({
      entityId: 'ent_edge_torch',
      username: 'edge_torch_bot',
      connection: edgeConn,
      cerebellumBackend: null, // pathfinder-stub 契约测试
      haltBarrier: new PerEntityHaltBarrier('ent_edge_torch'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: store,
      autonomyRadiusBlocks: 12,
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 6000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => Date.now(),
    });
    try {
      // First: attempt 0 hits 4 OOB cells near x=14.5 (>12m), subsequent spot inside radius <=12m succeeds -> selfPlacedCount increases
      const torchOkRun = await edgeRt.runBehavior('place_torches', { count: 1, radius: 8, spacing: 3 });
      assert.equal(torchOkRun.ok, true);
      await waitFor(() => edgeRt.getStatus().recentOutcomes.some((o) => o.runId === torchOkRun.runId), 4000);
      const outOk = edgeRt.getStatus().recentOutcomes.find((o) => o.runId === torchOkRun.runId);
      assert.equal(outOk.status, 'completed');
      assert.equal(outOk.output.status, 'torches_placed');
      assert.ok(outOk.output.placedCount >= 1);
      assert.ok((edgeRt.getStatus().selfPlacedCount ?? 0) >= 1, 'place_torches 后 selfPlacedCount 必须递增');

      // Second: true <=4m hand reach failing out_of_autonomy_radius when all targets around (16.5, 64, 0.5) within radius=3 are > 12m from player (0, 0)
      edgeBot._state.x = 16.5;
      edgeBot._state.z = 0.5;
      const torchOobRun = await edgeRt.runBehavior('place_torches', { count: 1, radius: 3, spacing: 3 });
      assert.equal(torchOobRun.ok, true);
      await waitFor(() => edgeRt.getStatus().recentOutcomes.some((o) => o.runId === torchOobRun.runId), 4000);
      const outOob = edgeRt.getStatus().recentOutcomes.find((o) => o.runId === torchOobRun.runId);
      assert.equal(outOob.output.ok, false);
      assert.equal(outOob.output.reason, 'out_of_autonomy_radius');
    } finally {
      await edgeRt.dispose();
      await edgeConn.disconnect();
    }

    // 6c. Off-hand slots[45] summarizeInventory + guard off-hand + frozen physics waitForTicks shield cap + missing_shield
    const offhandOnlyBot = makeMockBot({
      entities: {
        31: { id: 31, name: 'skeleton', type: 'hostile', position: { x: 4.5, y: 64, z: 0.5 } },
      },
      items: [{ name: 'iron_sword', count: 1 }],
    });
    offhandOnlyBot._invSlots[45] = { name: 'shield', count: 1, slot: 45 };
    const invSummary = summarizeInventory(offhandOnlyBot);
    assert.equal(invSummary.offHandItemName, 'shield');

    const noShieldBot = makeMockBot({ items: [] });
    const missShieldRes = await defendWithShield(noShieldBot)({ holdMs: 200 }, mobCtx);
    assert.equal(missShieldRes.outcome, 'failure');
    assert.equal(missShieldRes.reason, 'missing_shield');

    const okShieldRes = await defendWithShield(offhandOnlyBot)({ holdMs: 160 }, mobCtx);
    assert.equal(okShieldRes.outcome, 'success');
    assert.equal(offhandOnlyBot._calls.activateItem.length, 1);
    assert.equal(offhandOnlyBot._calls.deactivateItem, 1);

    // Frozen waitForTicks: must not stall indefinitely, and deactivateItem must always release
    const frozenBot = makeMockBot({ items: [{ name: 'shield', count: 1 }] });
    frozenBot.waitForTicks = () => new Promise(() => {});
    const t0 = Date.now();
    const frozenRes = await defendWithShield(frozenBot)({ holdMs: 180 }, mobCtx);
    const elapsedFrozenMs = Date.now() - t0;
    assert.equal(frozenRes.outcome, 'success');
    assert.ok(elapsedFrozenMs < 800, `冻结 physics 下 defendWithShield 应于切片上限内结束，实际 ${elapsedFrozenMs}ms`);
    assert.equal(frozenBot._calls.deactivateItem, 1);

    // Pre-activate abort must not call activateItem or leak deactivateItem
    let preAbortCheck = 0;
    const preAbortRes = await defendWithShield(offhandOnlyBot)(
      { holdMs: 200, aimPosition: { x: 3, y: 64, z: 0 } },
      {
        checkAlive: () => {
          preAbortCheck += 1;
          return preAbortCheck >= 2 ? { ok: false, reason: 'halted' } : { ok: true };
        },
        remainingMs: 3000,
        now: Date.now(),
      },
    );
    assert.equal(preAbortRes.outcome, 'interrupted');
    assert.equal(offhandOnlyBot._calls.activateItem.length, 1, 'pre-activate 中断不得再次 activateItem');

    // guard mode uses slots[45] shield directly & clears stale shield on missing_shield
    const guardConn = new McConnection(
      { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'offhand_guard_bot' } },
      async () => offhandOnlyBot,
    );
    await guardConn.connect();
    const guardRt = new CharacterRuntime({
      entityId: 'ent_offhand_guard',
      username: 'offhand_guard_bot',
      connection: guardConn,
      haltBarrier: new PerEntityHaltBarrier('ent_offhand_guard'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: store,
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 6000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => Date.now(),
    });
    try {
      const preActLen = offhandOnlyBot._calls.activateItem.length;
      await guardRt.runBehavior('guard', { pollIntervalMs: 120, guardRadius: 10 });
      const blocked = await waitFor(() => offhandOnlyBot._calls.activateItem.length > preActLen, 3000);
      assert.equal(blocked, true, 'guard 应识别 slots[45] 副手盾并举盾格挡骷髅');
      assert.equal(offhandOnlyBot._calls.equip.some((e) => e.name === 'shield'), false, '副手已有盾不得重复 equip');
    } finally {
      await guardRt.dispose();
      await guardConn.disconnect();
    }
  });

  // ---- 7. R1 Regression (d): 耕地负浮点坐标/未确认 dig & replant/DoorAwareMovements/forage 看门狗 ----
  await test('7. R1(d) harvestMatureCrop(-63.9与outcomeUnknown)、DoorAwareMovements禁踩耕地、forage空田不卡死与失效掉物跳过', async () => {
    const ctx = { checkAlive: () => ({ ok: true }), remainingMs: 5000, now: Date.now() };

    // 7d-1. Negative float y = -63.9 replant uses pure integer faceVector {x:0,y:1,z:0}
    const makeNegMatureBlocks = () => {
      const m = new Map();
      m.set('-10,-65,5', makeBlock('farmland', { x: -10, y: -65, z: 5 }));
      m.set('-10,-64,5', makeBlock('wheat', { x: -10, y: -64, z: 5 }, { props: { age: 7 } }));
      return m;
    };
    const negBot = makeMockBot({
      position: { x: -10.3, y: -63.9, z: 4.7 },
      blocks: makeNegMatureBlocks(),
      items: [{ name: 'wheat_seeds', count: 2 }],
    });
    const negRes = await harvestMatureCrop(negBot)({ position: { x: -10, y: -64, z: 5 }, replant: true }, ctx);
    assert.equal(negRes.outcome, 'success');
    assert.equal(negRes.output.replanted, true);
    assert.equal(negBot._calls.placeBlock.length, 1);
    const fv = negBot._calls.placeBlock[0].faceVector;
    assert.deepEqual({ x: fv.x, y: fv.y, z: fv.z }, { x: 0, y: 1, z: 0 });
    assert.equal(negBot.blockAt(makeVec3(-10, -64, 5)).name, 'wheat');

    // 7d-2. Unconfirmed dig (even replant: false) -> outcomeUnknown
    const noopDigBot = makeMockBot({
      position: { x: -10.3, y: -63.9, z: 4.7 },
      blocks: makeNegMatureBlocks(),
      items: [{ name: 'wheat_seeds', count: 2 }],
    });
    noopDigBot.dig = async () => {};
    const unconfirmedDig = await harvestMatureCrop(noopDigBot)(
      { position: { x: -10, y: -64, z: 5 }, replant: false },
      ctx,
    );
    assert.equal(unconfirmedDig.outcome, 'outcomeUnknown');

    // 7d-3. Unconfirmed replant (dig clears slot to air, placeBlock fails silently) -> outcomeUnknown
    const noopReplantBot = makeMockBot({
      position: { x: -10.3, y: -63.9, z: 4.7 },
      blocks: makeNegMatureBlocks(),
      items: [{ name: 'wheat_seeds', count: 2 }],
    });
    noopReplantBot.placeBlock = async () => {};
    const unconfirmedReplant = await harvestMatureCrop(noopReplantBot)(
      { position: { x: -10, y: -64, z: 5 }, replant: true },
      ctx,
    );
    assert.equal(unconfirmedReplant.outcome, 'outcomeUnknown');

    // 7d-4. Unconfirmed berry bush harvest -> outcomeUnknown
    const berryBlocks = new Map();
    berryBlocks.set('3,63,0', makeBlock('grass_block', { x: 3, y: 63, z: 0 }));
    berryBlocks.set('3,64,0', makeBlock('sweet_berry_bush', { x: 3, y: 64, z: 0 }, { props: { age: 2 } }));
    const noopBerryBot = makeMockBot({ position: { x: 4.2, y: 64, z: 0.5 }, blocks: berryBlocks });
    noopBerryBot.activateBlock = async () => {};
    const unconfirmedBerry = await harvestMatureCrop(noopBerryBot)({ position: { x: 3, y: 64, z: 0 } }, ctx);
    assert.equal(unconfirmedBerry.outcome, 'outcomeUnknown');

    // 7d-5. scanNearbyCrops prefers adjacent non-farmland standPosition
    const fieldBlocks = buildFlatWorldMap(-4, 4, -4, 4, 63);
    fieldBlocks.set('2,63,0', makeBlock('farmland', { x: 2, y: 63, z: 0 }));
    fieldBlocks.set('2,64,0', makeBlock('wheat', { x: 2, y: 64, z: 0 }, { props: { age: 7 } }));
    const scanned = scanNearbyCrops(makeMockBot({ position: { x: 0.5, y: 64, z: 0.5 }, blocks: fieldBlocks }), { maxDistance: 6 });
    assert.equal(scanned.length, 1);
    assert.equal(scanned[0].standPosition.x, 1.5);
    assert.equal(scanned[0].standPosition.z, 0.5);

    // 7d-6. DoorAwareMovements blocks getMoveJumpUp, getMoveDropDown, and getMoveDiagonal landing on farmland
    const mockPfBlocks = new Map();
    mockPfBlocks.set('1,63,0', makeBlock('farmland', { x: 1, y: 63, z: 0 }));
    mockPfBlocks.set('1,64,0', makeBlock('air', { x: 1, y: 64, z: 0 }));
    mockPfBlocks.set('1,65,0', makeBlock('air', { x: 1, y: 65, z: 0 }));
    mockPfBlocks.set('2,63,0', makeBlock('stone', { x: 2, y: 63, z: 0 }));
    mockPfBlocks.set('2,64,0', makeBlock('air', { x: 2, y: 64, z: 0 }));
    mockPfBlocks.set('2,65,0', makeBlock('air', { x: 2, y: 65, z: 0 }));
    mockPfBlocks.set('3,63,0', makeBlock('farmland', { x: 3, y: 63, z: 0 }));
    mockPfBlocks.set('3,64,0', { ...makeBlock('stone', { x: 3, y: 64, z: 0 }), physical: true });
    mockPfBlocks.set('3,65,0', makeBlock('air', { x: 3, y: 65, z: 0 }));
    mockPfBlocks.set('4,63,0', makeBlock('farmland', { x: 4, y: 63, z: 0 }));
    mockPfBlocks.set('4,64,0', makeBlock('stone', { x: 4, y: 64, z: 0 }));
    mockPfBlocks.set('4,65,0', makeBlock('air', { x: 4, y: 65, z: 0 }));
    class FakeMovements {
      getBlock(pos, dx, dy, dz) {
        const x = Math.floor(pos.x + dx);
        const y = Math.floor(pos.y + dy);
        const z = Math.floor(pos.z + dz);
        return mockPfBlocks.get(`${x},${y},${z}`) ?? { name: 'air', position: { x, y, z }, open: false };
      }
      getLandingBlock(node, dir) {
        return this.getBlock({ x: node.x + dir.x, y: 64, z: node.z + dir.z }, 0, 0, 0);
      }
      getMoveForward(_n, _d, neighbors) { neighbors.push('fwd'); }
      getMoveJumpUp(_n, _d, neighbors) { neighbors.push('jump'); }
      getMoveDropDown(_n, _d, neighbors) { neighbors.push('drop'); }
      getMoveDiagonal(_n, _d, neighbors) { neighbors.push('diag'); }
    }
    const movements = createDoorAwareMovements({}, { Movements: FakeMovements, pathfinder: {} });
    const nFarmJump = [];
    movements.getMoveJumpUp({ x: 0, y: 63, z: 0 }, { x: 1, z: 0 }, nFarmJump);
    assert.equal(nFarmJump.length, 1, 'getMoveJumpUp 不再硬禁跳上 farmland');
    const nStoneJump = [];
    movements.getMoveJumpUp({ x: 1, y: 63, z: 0 }, { x: 1, z: 0 }, nStoneJump);
    assert.equal(nStoneJump.length, 1);
    const nFarmDrop = [];
    movements.getMoveDropDown({ x: 0, y: 65, z: 0 }, { x: 1, z: 0 }, nFarmDrop);
    assert.equal(nFarmDrop.length, 1, 'getMoveDropDown 不再硬禁落到 farmland');
    const nStoneDrop = [];
    movements.getMoveDropDown({ x: 1, y: 65, z: 0 }, { x: 1, z: 0 }, nStoneDrop);
    assert.equal(nStoneDrop.length, 1);

    const nDiagFarmJump = [];
    movements.getMoveDiagonal({ x: 0, y: 63, z: 1 }, { x: 1, z: -1 }, nDiagFarmJump);
    assert.equal(nDiagFarmJump.length, 1, 'getMoveDiagonal 不再硬禁斜向跳上 farmland');
    const nDiagStoneJump = [];
    movements.getMoveDiagonal({ x: 1, y: 63, z: 1 }, { x: 1, z: -1 }, nDiagStoneJump);
    assert.equal(nDiagStoneJump.length, 1, 'getMoveDiagonal 允许斜向跳上 stone');
    const nDiagFarmDrop = [];
    movements.getMoveDiagonal({ x: 0, y: 65, z: 1 }, { x: 1, z: -1 }, nDiagFarmDrop);
    assert.equal(nDiagFarmDrop.length, 1, 'getMoveDiagonal 不再硬禁斜向落到 farmland');
    const nDiagStoneDrop = [];
    movements.getMoveDiagonal({ x: 1, y: 65, z: 1 }, { x: 1, z: -1 }, nDiagStoneDrop);
    assert.equal(nDiagStoneDrop.length, 1, 'getMoveDiagonal 允许斜向坠落到 stone');
    const nDiagFlatPhys = [];
    movements.getMoveDiagonal({ x: 2, y: 65, z: 1 }, { x: 1, z: -1 }, nDiagFlatPhys);
    assert.equal(nDiagFlatPhys.length, 1, 'dy=-1 为 physical stone 时允许平斜走过（即使 dy=-2 是 farmland）');
    const nDiagFlatBb = [];
    movements.getMoveDiagonal({ x: 3, y: 65, z: 1 }, { x: 1, z: -1 }, nDiagFlatBb);
    assert.equal(nDiagFlatBb.length, 1, 'dy=-1 为 boundingBox=block stone 时允许平斜走过');

    // 7d-7. forage/guard transient failure grace window vs genuine stuck (standby pollIntervalMs > graceMs)
    const runner = new WorkerScriptRunner();
    const store = new BehaviorScriptStore({
      dataDir: join(tempRoot, 'r1-forage-scripts'),
      builtins: loadBuiltinBehaviors(),
      validator: runner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    let gotoAttemptDrops = 0;
    const obsList = [];
    const actionRecords = [];
    const dropEntities = {
      88: { id: 88, name: 'item', itemName: 'wheat', itemCount: 1, position: { x: 5, y: 64, z: 0 } },
    };
    const fBot = makeMockBot({
      items: [{ name: 'stone_sword', count: 1 }],
      entities: dropEntities,
      onGoto: async (goal) => {
        if (Math.hypot(goal.x - 5, goal.z) <= 1.5) {
          gotoAttemptDrops += 1;
        }
        throw new Error('no_path');
      },
    });
    const fConn = new McConnection(
      { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'forage_wd_bot' } },
      async () => fBot,
    );
    await fConn.connect();
    const fRt = new CharacterRuntime({
      entityId: 'ent_forage_wd',
      username: 'forage_wd_bot',
      connection: fConn,
      cerebellumBackend: null, // pathfinder.goto onGoto 计数替身测试
      haltBarrier: new PerEntityHaltBarrier('ent_forage_wd'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: store,
      stuckTimeoutMs: 250,
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 6000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      onObservation: (ev) => obsList.push(ev),
      onActionRecord: (rec) => actionRecords.push(rec),
      now: () => Date.now(),
    });
    try {
      // Unreachable drop -> cooled down by skipUntil; 3 real pollPerceptionNow calls keep forage active with zero watchdog stall
      actionRecords.length = 0;
      await fRt.runBehavior('forage', { maxDistance: 8, pollIntervalMs: 100 });
      const triedDrop = await waitFor(() => gotoAttemptDrops >= 1, 2000);
      assert.equal(triedDrop, true);
      await new Promise((r) => setTimeout(r, 180));
      await fRt.pollPerceptionNow();
      await new Promise((r) => setTimeout(r, 280));
      await fRt.pollPerceptionNow();
      await new Promise((r) => setTimeout(r, 200));
      await fRt.pollPerceptionNow();
      assert.equal(gotoAttemptDrops, 1, '不可达掉落物应进入 skipUntil 冷却而非死循环重试');
      assert.equal(fRt.getStatus().activeBehavior?.behaviorName, 'forage', '冷却轮询期三轮真实 pollPerceptionNow 应保持 forage 运行');
      assert.equal(obsList.some((o) => o.meta?.wakeReason === 'watchdog-task-stall'), false);
      const stopForage = await fRt.stopBehavior('test', { includeIdle: true });
      assert.equal(stopForage.stopped, true);
      const lastForageOut = fRt.getStatus().recentOutcomes.at(-1)?.output;
      if (lastForageOut) {
        assert.equal(lastForageOut.dropsPicked ?? 0, 0);
      }

      // Guard: failed chase move followed by hostile disappearing while bot is at post -> keeps guard active
      delete fBot._entities[88];
      fBot._entities[501] = { id: 501, name: 'zombie', type: 'hostile', position: { x: 8, y: 64, z: 0 } };
      obsList.length = 0;
      actionRecords.length = 0;
      let guardNoPathEmitted = 0;
      const origSetGoal = fBot.pathfinder.setGoal.bind(fBot.pathfinder);
      fBot.pathfinder.setGoal = (goal, dynamic) => {
        origSetGoal(goal, dynamic);
        if (goal !== null && goal !== undefined) {
          setTimeout(() => {
            fBot.emit('path_update', { status: 'noPath', path: [] });
            guardNoPathEmitted += 1;
          }, 15);
        }
      };
      try {
        await fRt.runBehavior('guard', { postPosition: { x: 0.5, y: 64, z: 0.5 }, guardRadius: 10, pollIntervalMs: 100 });
        const chased = await waitFor(() => guardNoPathEmitted >= 1, 2000);
        assert.equal(chased, true);
        await new Promise((r) => setTimeout(r, 180));
        delete fBot._entities[501];
        await new Promise((r) => setTimeout(r, 160));
        await fRt.pollPerceptionNow();
        await new Promise((r) => setTimeout(r, 280));
        await fRt.pollPerceptionNow();
        await new Promise((r) => setTimeout(r, 200));
        await fRt.pollPerceptionNow();
        assert.equal(fRt.getStatus().activeBehavior?.behaviorName, 'guard', '追击失败但怪已消失且人在岗位时三轮采样 guard 应保持活跃');
        assert.equal(obsList.some((o) => o.meta?.wakeReason === 'watchdog-task-stall'), false);
      } finally {
        fBot.pathfinder.setGoal = origSetGoal;
      }

      // Truly empty field (no drops, no crops) -> keeps forage active
      obsList.length = 0;
      actionRecords.length = 0;
      await fRt.runBehavior('forage', { maxDistance: 8, pollIntervalMs: 100 });
      await fRt.pollPerceptionNow();
      await new Promise((r) => setTimeout(r, 280));
      await fRt.pollPerceptionNow();
      await new Promise((r) => setTimeout(r, 200));
      await fRt.pollPerceptionNow();
      assert.equal(fRt.getStatus().activeBehavior?.behaviorName, 'forage', '空田轮询期三轮采样应保持活跃');
      await fRt.stopBehavior('test-done');
    } finally {
      await fRt.dispose();
      await fConn.disconnect();
    }
  });

  // ---- 8. R1 Regression (e): deathRecovery halt 拦截/并发 runBehavior/forcedMove 重锚/复活后反射复燃 ----
  await test('8. R1(e) halt拦截respawn、并发runBehavior返回respawning、forcedMove重锚、on-threat-nearby复活后复燃', async () => {
    const runner = new WorkerScriptRunner();
    const store = new BehaviorScriptStore({
      dataDir: join(tempRoot, 'r1-death-scripts'),
      builtins: loadBuiltinBehaviors(),
      validator: runner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const host = makeFakeCordisHost();
    const bots = new Map();
    const fiber = host.rootCtx.plugin(mcPlugin, {
      dataDir: join(tempRoot, 'cordis-r1-e'),
      defaultMode: null,
      deathRecovery: 'respawn',
      deathRespawnTimeoutMs: 1500,
      hostileNearbyRadius: 6,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      botFactory: async (cfg) => {
        const b = makeMockBot({
          username: cfg.username,
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks: buildFlatWorldMap(-20, 140, -60, 20, 63),
          entities: {
            401: { id: 401, name: 'zombie', type: 'hostile', position: { x: 2.5, y: 64, z: 0.5 } },
          },
        });
        bots.set(cfg.username, b);
        return b;
      },
    });
    await fiber;
    const adapter = host.registeredAdapters.get('minecraft');
    const scope = host.createEntityScope('ent_r1_e');
    await scope._fiber;
    await adapter.join(scope, { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'bot_r1_e' } });
    const rt = adapter.getRuntime('ent_r1_e');
    const bot = bots.get('bot_r1_e');
    try {
      // Trigger on-threat-nearby before death
      await rt.pumpReflexNow();
      assert.equal(
        rt.getStatus().reflexState.channels.find((c) => c.channelId === 'on-threat-nearby')?.episodeFired,
        true,
        '死亡前 on-threat-nearby 应先激活一次',
      );

      // Halt before death: must NOT emit bot.respawn() packet while halted!
      await host.rootCtx.serial('kernel/halt', 'user_halt');
      bot.isAlive = false;
      bot.health = 0;
      bot.emit('death');
      assert.equal(rt.getStatus().respawning, true);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(bot._calls.respawn, 0, 'halted 状态下绝不得发 respawn() 包');

      // Unhalt: resumes respawn() packet sending
      await host.rootCtx.serial('kernel/resume');
      const retried = await waitFor(() => bot._calls.respawn >= 1, 1500);
      assert.equal(retried, true, 'unhalt 后应立即恢复尝试 respawn()');
      assert.equal(
        rt.getStatus().reflexState.channels.find((c) => c.channelId === 'on-threat-nearby')?.hasActiveEpisode,
        false,
        '死亡时必须清空反射 episode',
      );

      // Concurrent runBehavior while respawning returns reason='respawning'
      const runWhileDead = await rt.runBehavior('look_around', { cycles: 1 });
      assert.equal(runWhileDead.ok, false);
      assert.equal(runWhileDead.reason, 'respawning');

      // Spawn arrives BEFORE position updates (still at 0.5, 64, 0.5), followed by forcedMove at 120.5, 64, -40.5
      bot.isAlive = true;
      bot.health = 20;
      bot.emit('respawn');
      bot.emit('spawn');
      assert.equal(rt.getStatus().respawning, false);
      const respawnObsPreSync = scope._triggers.find((t) => t.meta?.kind === 'body-respawned');
      assert.ok(
        respawnObsPreSync && respawnObsPreSync.content.includes('位置同步中'),
        `position 尚未同步时不得误报死亡旧坐标: ${respawnObsPreSync?.content}`,
      );

      bot._state.x = 120.5;
      bot._state.y = 64;
      bot._state.z = -40.5;
      bot.emit('forcedMove');

      // goto_position near new spawn (120.5, -40.5) must succeed (anchor refreshed on forcedMove!)
      const gotoRes = await rt.runBehavior('goto_position', { x: 122, y: 64, z: -40 });
      assert.equal(gotoRes.ok, true);
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === gotoRes.runId), 4000);
      const gotoOut = rt.getStatus().recentOutcomes.find((o) => o.runId === gotoRes.runId);
      assert.equal(gotoOut.status, 'completed');

      // Place hostile near respawned bot -> on-threat-nearby must fire AGAIN after respawn (episodes cleared!)
      bot._entities[402] = { id: 402, name: 'zombie', type: 'hostile', position: { x: 123, y: 64, z: -40 } };
      await rt.pumpReflexNow();
      assert.equal(
        rt.getStatus().reflexState.channels.find((c) => c.channelId === 'on-threat-nearby')?.episodeFired,
        true,
        '复活后 on-threat-nearby 必须能重新触发而非被旧 episode 抑制',
      );
    } finally {
      await scope.dispose();
      await fiber.dispose();
    }

    // Concurrent mid-await death during runBehavior (post-await guard) returns reason='respawning'
    {
      const midBot = makeMockBot({ username: 'mid_death_bot' });
      const midConn = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'mid_death_bot' } },
        async () => midBot,
      );
      await midConn.connect();
      const origInspect = store.inspect.bind(store);
      const raceStore = {
        ...store,
        list: store.list.bind(store),
        inspect: async (eid, bname) => {
          const r = await origInspect(eid, bname);
          if (bname === 'look_around') {
            midBot.isAlive = false;
            midBot.health = 0;
            midBot.emit('death');
          }
          return r;
        },
      };
      const midRt = new CharacterRuntime({
        entityId: 'ent_mid_death',
        username: 'mid_death_bot',
        connection: midConn,
        haltBarrier: new PerEntityHaltBarrier('ent_mid_death'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: raceStore,
        deathRecovery: 'respawn',
        deathRespawnTimeoutMs: 1500,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 10,
        now: () => Date.now(),
      });
      try {
        const midRun = await midRt.runBehavior('look_around', { cycles: 1 });
        assert.equal(midRun.ok, false);
        assert.equal(midRun.reason, 'respawning', 'runBehavior 读盘 await 期间死亡必须拦截并返回 respawning');
        assert.equal(midRt.getStatus().activeBehavior, null);
      } finally {
        await midRt.dispose();
        await midConn.disconnect();
      }
    }
  });

  // ---- 9. R1 Regression (f): 死态重连补发 respawn、halt 冻结复活超时器与 forcedMove 前 setMode 不提前锁死旧锚 ----
  await test('9. R1(f) makeMineflayerFactory 死态建连重生、halt 暂停复活定时器、spawn->setMode->forcedMove 不误锁旧坐标', async () => {
    const { makeMineflayerFactory } = await importDist('connection/bot-session.js');

    // 9a. dead-on-login emits death -> bot.respawn() -> resolves on spawn with listeners cleaned
    let respawnCount = 0;
    let capturedOpts = null;
    const fakeLoginBot = new EventEmitter();
    fakeLoginBot.entity = { id: 1, position: { x: 0, y: 64, z: 0 }, yaw: 0, pitch: 0 };
    fakeLoginBot.health = 0;
    fakeLoginBot.food = 20;
    fakeLoginBot.physics = { gravity: true };
    fakeLoginBot.entities = {};
    fakeLoginBot.players = {};
    fakeLoginBot.respawn = () => {
      respawnCount += 1;
      queueMicrotask(() => fakeLoginBot.emit('spawn'));
    };
    fakeLoginBot.quit = () => {};

    const factory = makeMineflayerFactory(
      (opts) => {
        capturedOpts = opts;
        queueMicrotask(() => fakeLoginBot.emit('death'));
        return fakeLoginBot;
      },
      { spawnTimeoutMs: 1500 },
    );
    const connectedBot = await factory({
      host: '127.0.0.1',
      port: 25565,
      username: 'dead_login_bot',
      offlineMode: true,
      viewDistance: 8,
    });
    assert.equal(connectedBot, fakeLoginBot);
    assert.equal(capturedOpts?.respawn, false);
    assert.equal(respawnCount, 1, '建连阶段遇死态重连事件必须主动补发 respawn() 等待 spawn');
    assert.equal(fakeLoginBot.listenerCount('death'), 0, 'spawn 定案后必须清理临时 death 监听');

    // 9b. halt freezes #respawnTimeoutTimer; unhalt restarts timers; setMode before forcedMove keeps awaitingPostRespawnAnchor
    const host = makeFakeCordisHost();
    const bots = new Map();
    const fiber = host.rootCtx.plugin(mcPlugin, {
      dataDir: join(tempRoot, 'cordis-r1-f'),
      defaultMode: null,
      deathRecovery: 'respawn',
      deathRespawnTimeoutMs: 180,
      autonomyRadiusBlocks: 20,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      botFactory: async (cfg) => {
        const b = makeMockBot({
          username: cfg.username,
          position: { x: 0.5, y: 64, z: 0.5 },
          blocks: buildFlatWorldMap(-20, 140, -60, 20, 63),
        });
        bots.set(cfg.username, b);
        return b;
      },
    });
    await fiber;
    const adapter = host.registeredAdapters.get('minecraft');
    const scope = host.createEntityScope('ent_r1_f');
    await scope._fiber;
    await adapter.join(scope, { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'bot_r1_f' } });
    const rt = adapter.getRuntime('ent_r1_f');
    const bot = bots.get('bot_r1_f');
    try {
      await host.rootCtx.serial('kernel/halt', 'pause_check');
      bot.isAlive = false;
      bot.health = 0;
      bot.emit('death');
      assert.equal(rt.getStatus().respawning, true);
      await new Promise((r) => setTimeout(r, 280));
      assert.equal(rt.getStatus().respawning, true, 'halted 期间复活超时计时器必须冻结');
      assert.ok(adapter.getRuntime('ent_r1_f') !== null, 'halted 期间绝不得因复活超时销毁在线身体');

      await host.rootCtx.serial('kernel/resume');
      const retriedAfterResume = await waitFor(() => bot._calls.respawn >= 1, 1500);
      assert.equal(retriedAfterResume, true, 'unhalt 解除后应重新启动重试定时器补发 respawn');

      // spawn arrives while bot position is STILL at death coord (0.5, 64, 0.5); setMode runs BEFORE forcedMove!
      bot.isAlive = true;
      bot.health = 20;
      bot.emit('respawn');
      bot.emit('spawn');
      assert.equal(rt.getStatus().respawning, false);

      await rt.renderWorldView();
      await rt.setIdle(null);
      await rt.stopBehavior('noop', { includeIdle: true });

      await rt.replaceBehavior(
        'idle_9b_probe',
        `export const meta = { name: 'idle_9b_probe', description: 'idle 9b probe', params: {} };
         export async function run(api) {
           while (!api.aborted) { await api.actions.wait({ ms: 40 }); }
           return { ok: true };
         }`,
      );
      const idle9bRes = await rt.setIdle('idle_9b_probe');
      assert.equal(idle9bRes.ok, true);

      // Server teleports entity to new spawn (120.5, 64, -40.5) via forcedMove AFTER setMode
      bot._state.x = 120.5;
      bot._state.y = 64;
      bot._state.z = -40.5;
      bot.emit('forcedMove');

      const gotoRes = await rt.runBehavior('goto_position', { x: 122, y: 64, z: -40 });
      assert.equal(gotoRes.ok, true);
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === gotoRes.runId), 4000);
      const gotoOut = rt.getStatus().recentOutcomes.find((o) => o.runId === gotoRes.runId);
      assert.equal(gotoOut?.status, 'completed', `forcedMove 前先调用 setMode 绝不可锁定死亡旧坐标: ${JSON.stringify(gotoOut)}`);
      assert.equal(gotoOut?.output?.ok, true, `9b gotoOut 必须真实到达而非内部失败: ${JSON.stringify(gotoOut)}`);
      assert.equal(gotoOut?.output?.outcome, 'success');

      // C#3 负向越界探针：证明新出生点 (120.5, 64, -40.5) 已锁定为 #autonomyAnchor，超出 20 格须被半径围栏拦截
      const outOfBoundsRes = await rt.runBehavior('goto_position', { x: 150, y: 64, z: -40 });
      assert.equal(outOfBoundsRes.ok, true);
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === outOfBoundsRes.runId), 4000);
      const outOfBoundsOut = rt.getStatus().recentOutcomes.find((o) => o.runId === outOfBoundsRes.runId);
      assert.equal(outOfBoundsOut?.output?.reason, 'out_of_autonomy_radius', `新复活锚点生效后越界 goto 必须拦截: ${JSON.stringify(outOfBoundsOut)}`);
    } finally {
      await scope.dispose();
      await fiber.dispose();
    }

    // 9c. WorkerScriptRunner bridge.onLog 在日志条数超过 maxLogs 后仍须持续投递，同时 logs[] 与 options.onLog 保持封顶
    {
      const runner = new WorkerScriptRunner();
      const bridgeLogs = [];
      const optLogs = [];
      const handle = runner.start(
        `
          export const meta = { name: 'log_stream_probe', description: 'probe', params: {} };
          export async function run(api) {
            for (let i = 1; i <= 40; i += 1) {
              api.log('line-' + i);
            }
            return { ok: true, count: 40 };
          }
        `,
        {},
        {
          sense: {},
          actions: {},
          onLog: (msg) => bridgeLogs.push(msg),
        },
        {
          maxLogs: 20,
          timeoutMs: 5000,
          onLog: (entry) => optLogs.push(entry),
        },
      );
      const res = await handle.done;
      assert.equal(res.status, 'completed');
      assert.equal(res.logs.length, 20, 'res.logs 仍须按 maxLogs=20 截断');
      assert.equal(optLogs.length, 20, 'options.onLog 仍须受 maxLogs=20 限制');
      assert.equal(bridgeLogs.length, 40, 'bridge.onLog 在超过 maxLogs 后仍须收到全部 40 条日志');
      assert.equal(bridgeLogs[39], 'line-40');
    }

    // 9d. A#1 & A#2 回归：跨维度 spawn->forcedMove 不回写旧锚点；forcedMove 早于 spawn 不丢事件；近点死亡+Mode运行超时兜底落锚
    {
      let nowMs9d = 100_000;
      const blocks9d = buildFlatWorldMap(-20, 160, -60, 100, 63);
      const bot9d = makeMockBot({
        username: 'bot_9d',
        position: { x: 80.5, y: 64, z: 80.5 },
        blocks: blocks9d,
      });
      bot9d.game.dimension = 'the_nether';
      const conn9d = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'bot_9d' } }, async () => bot9d);
      await conn9d.connect();
      const runner9d = new WorkerScriptRunner();
      const store9d = new BehaviorScriptStore({
        dataDir: join(tempRoot, 'store-9d'),
        builtins: loadBuiltinBehaviors(),
        validator: runner9d,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const rt9d = new CharacterRuntime({
        entityId: 'ent_9d',
        username: 'bot_9d',
        connection: conn9d,
        cerebellumBackend: null, // pathfinder-stub 契约测试
        haltBarrier: new PerEntityHaltBarrier('ent_9d'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner9d,
        scriptStore: store9d,
        deathRecovery: 'respawn',
        autonomyRadiusBlocks: 20,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 10,
        now: () => nowMs9d,
      });
      try {
        // 先触发一次初始 spawn 记录 #lastKnownDimension = 'the_nether'
        bot9d.emit('spawn');

        // ① 跨维度 (the_nether -> overworld) 且 spawn 先于 forcedMove：offSpawnDimReset 不得回写旧坐标 (80.5, 80.5)
        bot9d.isAlive = false;
        bot9d.health = 0;
        bot9d.emit('death');
        bot9d.isAlive = true;
        bot9d.health = 20;
        bot9d.game.dimension = 'overworld';
        bot9d.emit('respawn');
        bot9d.emit('spawn'); // 位置仍在 (80.5, 80.5)，此时锚点须保持 null 等待 forcedMove

        // C-P1-1: spawn 与 forcedMove 之间先测超旧点 20m 移动（若 offSpawnDimReset 错写回 80.5,80.5 必在此被拦死）
        const midMove = await rt9d.runBehavior('goto_position', { x: 30, y: 64, z: 0 });
        await waitFor(() => rt9d.getStatus().recentOutcomes.some((o) => o.runId === midMove.runId), 4000);
        const midMoveOut = rt9d.getStatus().recentOutcomes.find((o) => o.runId === midMove.runId);
        assert.equal(midMoveOut?.status, 'completed', `跨维度 spawn 后等待 forcedMove 期间不得按旧坐标拦死: ${JSON.stringify(midMoveOut)}`);
        assert.equal(midMoveOut?.output?.ok, true, `midMove 必须真实成功而非因错锁旧锚点返回失败: ${JSON.stringify(midMoveOut)}`);
        assert.equal(midMoveOut?.output?.outcome, 'success');

        bot9d._state.x = 0.5;
        bot9d._state.y = 64;
        bot9d._state.z = 0.5;
        bot9d.emit('forcedMove');

        const farFromOrigin = await rt9d.runBehavior('goto_position', { x: 30, y: 64, z: 0 });
        await waitFor(() => rt9d.getStatus().recentOutcomes.some((o) => o.runId === farFromOrigin.runId), 4000);
        const farOut = rt9d.getStatus().recentOutcomes.find((o) => o.runId === farFromOrigin.runId);
        assert.equal(farOut?.output?.reason, 'out_of_autonomy_radius', `跨维度复活后新锚点 (0.5,0.5) 须拦住 30 格外移动: ${JSON.stringify(farOut)}`);

        const nearOrigin = await rt9d.runBehavior('goto_position', { x: 2, y: 64, z: 0 });
        await waitFor(() => rt9d.getStatus().recentOutcomes.some((o) => o.runId === nearOrigin.runId), 4000);
        const nearOut = rt9d.getStatus().recentOutcomes.find((o) => o.runId === nearOrigin.runId);
        assert.equal(nearOut?.status, 'completed', `新锚点附近移动须成功: ${JSON.stringify(nearOut)}`);
        assert.equal(nearOut?.output?.ok, true, `nearOrigin 必须真实成功: ${JSON.stringify(nearOut)}`);
        assert.equal(nearOut?.output?.outcome, 'success');

        // ② C-P1-2: forcedMove 在 #deadRespawning 期间先于 spawn 仅微移 0.2m (<= 0.5m) 到达，不推进 3s 时钟即刻检验 #sawForcedMoveSinceDeath
        bot9d.isAlive = false;
        bot9d.health = 0;
        bot9d.emit('death'); // 死于 (2, 64, 0)
        bot9d._state.x = 2.2;
        bot9d._state.y = 64;
        bot9d._state.z = 0;
        bot9d.emit('forcedMove'); // 早于 spawn 且 <= 0.5m！

        bot9d.isAlive = true;
        bot9d.health = 20;
        bot9d.emit('respawn');
        bot9d.emit('spawn');

        const farFromPreForced = await rt9d.runBehavior('goto_position', { x: 30, y: 64, z: 0 });
        await waitFor(() => rt9d.getStatus().recentOutcomes.some((o) => o.runId === farFromPreForced.runId), 4000);
        assert.equal(
          rt9d.getStatus().recentOutcomes.find((o) => o.runId === farFromPreForced.runId)?.output?.reason,
          'out_of_autonomy_radius',
          'forcedMove 早于 spawn 且位移<=0.5m 时 spawn 后仍须依靠 #sawForcedMoveSinceDeath 立刻落锚并拦截越界',
        );

        // ③ C-P1-3 & A-P2-1 & R5-P1-4: 近重生点 <=0.5m 死亡且无后续 forcedMove + Idle 运行期：
        // 绝不调用 stopBehavior/runBehavior，仅通过运行中探针 idle_anchor_probe 在 pollPerceptionNow() 超时落锚后自触发越界拦截与近点放行
        const repProbeIdle = await store9d.replace('ent_9d', 'idle_anchor_probe', `
          export const meta = { name: 'idle_anchor_probe', description: 'anchor probe', params: {} };
          export async function run(api) {
            while (!api.aborted) {
              const v = await api.sense.vitals();
              if ((v?.food ?? 20) < 19) {
                const nearRes = await api.actions.moveNear({ position: { x: 63, y: 64, z: 0 }, distance: 1.5, timeoutMs: 2500 });
                const farRes = await api.actions.moveNear({ position: { x: 150, y: 64, z: -40 }, distance: 1, timeoutMs: 2000 });
                return {
                  nearOk: nearRes?.ok === true,
                  nearReason: nearRes?.reason ?? null,
                  probeReason: farRes?.reason ?? null,
                };
              }
              await api.actions.wait({ ms: 40 });
            }
            return { aborted: true };
          }
        `, 'mc13 9d③ pollPerceptionNow anchor probe');
        assert.equal(repProbeIdle.ok, true);

        bot9d.isAlive = false;
        bot9d.health = 0;
        bot9d.emit('death');
        bot9d._state.x = 2.4;
        bot9d._state.z = 0;
        bot9d.isAlive = true;
        bot9d.health = 20;
        bot9d.food = 20;
        bot9d.emit('respawn');
        bot9d.emit('spawn');
        await rt9d.setIdle('idle_anchor_probe', {});
        let firstIdleRunId = null;
        const firstStarted = await waitFor(() => {
          const ab = rt9d.getStatus().activeBehavior;
          if (ab?.behaviorName === 'idle_anchor_probe') {
            firstIdleRunId = ab.runId;
            return true;
          }
          return false;
        }, 3000);
        assert.equal(firstStarted, true);

        // A-P2-1 & R5-P1-4: 未满 3000ms 时即便行为期内移动 >0.5m（含后续 setIdle 切换瞬间 #activeBehavior === null），亦不得提前按 movedPastThreshold 抢落锚于 5.0
        bot9d._state.x = 5.0;
        nowMs9d += 1_000;
        await rt9d.pollPerceptionNow();
        await rt9d.setIdle('idle_anchor_probe', { phase: 'switched' });
        let switchedRunId = null;
        const switchedStarted = await waitFor(() => {
          const ab = rt9d.getStatus().activeBehavior;
          if (ab?.behaviorName === 'idle_anchor_probe' && ab.runId !== firstIdleRunId) {
            switchedRunId = ab.runId;
            return true;
          }
          return false;
        }, 3000);
        assert.equal(switchedStarted, true);

        // 位移至 60.0 并满 3000ms 兜底窗口后再 pollPerceptionNow：锚点必须落在 60.0 而非被提前锁定在 5.0
        bot9d._state.x = 60.0;
        nowMs9d += 2_500;
        await rt9d.pollPerceptionNow();

        bot9d.food = 18;
        const probeSettled = await waitFor(
          () => rt9d.getStatus().recentOutcomes.some((o) => o.runId === switchedRunId),
          5000,
        );
        assert.equal(probeSettled, true, '运行中探针 idle_anchor_probe 须触发 moveNear 并退出');
        const standbyProbeOut = rt9d.getStatus().recentOutcomes.find((o) => o.runId === switchedRunId);
        assert.equal(
          standbyProbeOut?.output?.nearOk,
          true,
          `不得在 +1000ms 或 setMode 切换瞬间提前将锚点错锁于 x=5.0 导致 x=63 被拦: ${JSON.stringify(standbyProbeOut)}`,
        );
        assert.equal(
          standbyProbeOut?.output?.probeReason,
          'out_of_autonomy_radius',
          `pollPerceptionNow 必须能在 Mode 运行期内通过超时兜底落锚于 x=60.0 并激活半径围栏: ${JSON.stringify(standbyProbeOut)}`,
        );
      } finally {
        await rt9d.dispose();
        await conn9d.disconnect();
      }
    }
  });

  // ---- 10. placeBlock eye-height reach check ----
  await test('10. placeBlock 使用眼高 (y+1.62) 到方块中心 (+0.5) 判距且上限 5.2 格', async () => {
    const blocks = buildFlatWorldMap(-8, 8, -8, 8, 63);
    for (let y = 64; y <= 70; y += 1) {
      for (let x = -6; x <= 6; x += 1) {
        for (let z = -6; z <= 6; z += 1) {
          blocks.set(`${x},${y},${z}`, makeBlock('air', { x, y, z }));
        }
      }
    }
    // 支撑柱用于头顶高格与远格放置
    blocks.set('0,68,0', makeBlock('cobblestone', { x: 0, y: 68, z: 0 }));
    blocks.set('5,66,0', makeBlock('cobblestone', { x: 5, y: 66, z: 0 }));
    const bot = makeMockBot({
      position: { x: 0.5, y: 64, z: 0.5 },
      blocks,
      items: [{ name: 'cobblestone', count: 16 }],
    });
    await bot.equip(bot.itemByName('cobblestone'), 'hand');
    const ctx = { checkAlive: () => ({ ok: true }), remainingMs: 5000 };

    // 头顶 y=69（距眼高 69.5 - 65.62 = 3.88 <= 5.2）：旧脚底整格距为 5.0，眼高判距可稳定放置
    const highRes = await placeBlock(bot)({ placePos: { x: 0, y: 69, z: 0 } }, ctx);
    assert.equal(highRes.outcome, 'success', `头顶 y=69 应在眼高 5.2 格内成功放置: ${JSON.stringify(highRes)}`);

    // 远距 (5,67,0)（距眼高 hypot(5, 1.88, 0) = 5.34 > 5.2）必须被手距检查拦截
    const farRes = await placeBlock(bot)({ placePos: { x: 5, y: 67, z: 0 } }, ctx);
    assert.equal(farRes.outcome, 'failure');
    assert.ok(farRes.reason.includes('目标太远，手够不到'), `超眼高 5.2 格应失败: ${farRes.reason}`);
  });

  // ---- 11. keepInventory 适配：死亡时不误导掉落，复活后依背包实况区分保留/清空/空手 ----
  await test('11. 死亡与复活提示适配 keepInventory：死亡时不误导掉落，复活后依背包实况区分保留/清空/空手', async () => {
    const host = makeFakeCordisHost();
    let bot11 = null;
    const bagItems = [{ name: 'iron_pickaxe', count: 1, type: 1, slot: 36 }];
    const slots = new Array(46).fill(null);
    slots[36] = bagItems[0];
    const fiber = host.rootCtx.plugin(mcPlugin, {
      dataDir: join(tempRoot, 'cordis-keepinv'),
      defaultMode: null,
      deathRecovery: 'respawn',
      deathRespawnTimeoutMs: 1500,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      botFactory: async (cfg) => {
        const b = makeMockBot({
          username: cfg.username,
          position: { x: 100.5, y: 12, z: -50.5 },
          blocks: buildFlatWorldMap(-120, 120, -120, 120, 63),
        });
        b.inventory = {
          slots,
          emptySlotCount: () => Math.max(0, 36 - bagItems.length),
          items: () => [...bagItems],
        };
        bot11 = b;
        return b;
      },
    });
    await fiber;
    const adapter = host.registeredAdapters.get('minecraft');
    const scope = host.createEntityScope('ent_keepinv');
    await scope._fiber;
    await adapter.join(scope, { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'bot_keepinv' } });
    const rt = adapter.getRuntime('ent_keepinv');
    try {
      // Case A: keepInventory=true —— 死亡与复活前后背包仍在，提示保留且无需回去捡拾
      bot11.isAlive = false;
      bot11.health = 0;
      bot11.emit('death');
      const diedA = scope._triggers.filter((t) => t.meta?.kind === 'body-died').pop();
      assert.ok(diedA, 'Case A 应发出 body-died 通知');
      assert.equal(diedA.content.includes('掉落在死亡点'), false, `死亡瞬间不应误报掉落: ${diedA.content}`);
      assert.ok(diedA.content.includes('背包物品是否保留将在复活后确认'), diedA.content);

      bot11._state.x = 0.5;
      bot11._state.y = 64;
      bot11._state.z = 0.5;
      bot11.isAlive = true;
      bot11.health = 20;
      bot11.emit('respawn');
      bot11.emit('spawn');
      const respawnA = scope._triggers.filter((t) => t.meta?.kind === 'body-respawned').pop();
      assert.ok(respawnA, 'Case A 应发出 body-respawned 通知');
      assert.ok(respawnA.content.includes('背包物品与装备已保留在身上（无需返回死亡点捡拾）'), respawnA.content);
      assert.equal(respawnA.meta?.inventoryPreserved, true);

      // Case B: keepInventory=false —— 生前感知过有物品，death 瞬间已被清空 -> 提示已清空并附带原死亡坐标
      await rt.pollPerceptionNow();
      bagItems.length = 0;
      slots[36] = null;
      bot11._state.x = 42.2;
      bot11._state.y = -16;
      bot11._state.z = 88.2;
      bot11.isAlive = false;
      bot11.health = 0;
      bot11.emit('death');

      bot11._state.x = 0.5;
      bot11._state.y = 64;
      bot11._state.z = 0.5;
      bot11.isAlive = true;
      bot11.health = 20;
      bot11.emit('respawn');
      bot11.emit('spawn');
      const respawnB = scope._triggers.filter((t) => t.meta?.kind === 'body-respawned').pop();
      assert.ok(respawnB, 'Case B 应发出 body-respawned 通知');
      assert.ok(respawnB.content.includes('背包物品已清空'), respawnB.content);
      assert.ok(respawnB.content.includes('(42, -16, 88)'), respawnB.content);
      assert.equal(respawnB.meta?.inventoryPreserved, false);

      // Case C: 空手死亡 —— 既不报已保留也不报已清空
      await rt.pollPerceptionNow();
      bot11.isAlive = false;
      bot11.health = 0;
      bot11.emit('death');
      bot11.isAlive = true;
      bot11.health = 20;
      bot11.emit('respawn');
      bot11.emit('spawn');
      const respawnC = scope._triggers.filter((t) => t.meta?.kind === 'body-respawned').pop();
      assert.ok(respawnC, 'Case C 应发出 body-respawned 通知');
      assert.equal(respawnC.content.includes('已保留'), false, respawnC.content);
      assert.equal(respawnC.content.includes('已清空'), false, respawnC.content);
      assert.equal(respawnC.meta?.inventoryPreserved, undefined);
    } finally {
      await scope.dispose();
    }
  });
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\nMC13 总结：通过 ${results.length - failed.length} / ${results.length}`);
if (failed.length > 0) process.exit(1);
