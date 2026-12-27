/**
 * MC17 回归测试：确定性战斗就绪度评估、起手剑盾梯队、主人交战感知、
 * 每日 Mode 有界 P2 自卫/协同护主插队、`mc-world-view` 生存态势评估与静默里程碑唤醒。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { Vec3 } from 'vec3';

const DIST_DIR = new URL('../dist/', import.meta.url);

async function importDist(relPath) {
  return import(new URL(relPath, DIST_DIR).href);
}

const mcPluginModule = await importDist('index.js');
const mcPlugin = mcPluginModule.default;
const {
  BEHAVIOR_API_REFERENCE,
  loadBuiltinBehaviors,
  McConnection,
  PerEntityHaltBarrier,
  WorkerScriptRunner,
  BehaviorScriptStore,
  CharacterRuntime,
  evaluateCombatReadiness,
  assessBotCombatReadiness,
  isBossThreatName,
  selectBestMeleeWeapon,
  selectBestWeapon,
  scoreEquippedArmor,
} = mcPluginModule;

const { McNarrativeTracker } = await importDist('perception/narrative.js');
const { McReflexChannels, mcReflexCandidates } = await importDist('reflex/channels.js');
const { SENSE_METHODS, ACTION_METHODS } = await importDist('sandbox/types.js');
const { summarizeInventory, planToolUpgrade } = await importDist('primitives/tool-strategy.js');
const { craftItem } = await importDist('primitives/craft.js');
const { followEntity } = await importDist('primitives/movement.js');
const { CombatCoordinator } = await importDist('runtime/combat-coordinator.js');
const { McSupervisor } = await importDist('runtime/supervisor.js');
const { adaptMineflayerBot } = await importDist('primitives/mineflayer-adapter.js');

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
  return {
    name,
    type: opts.type ?? 1,
    position: makeVec3(pos.x, pos.y, pos.z),
    diggable: opts.diggable ?? name !== 'air',
    boundingBox: opts.boundingBox ?? (name === 'air' ? 'empty' : 'block'),
    light: opts.light ?? 15,
    skyLight: opts.skyLight ?? 15,
    _properties: opts.props ?? {},
    getProperties() {
      return { ...(this._properties ?? {}) };
    },
  };
}

function buildFlatWorld(xMin = -18, xMax = 18, zMin = -18, zMax = 18, floorY = 63) {
  const blocks = new Map();
  for (let x = xMin; x <= xMax; x += 1) {
    for (let z = zMin; z <= zMax; z += 1) {
      blocks.set(`${x},${floorY},${z}`, makeBlock('grass_block', { x, y: floorY, z }));
      for (let y = floorY + 1; y <= floorY + 4; y += 1) {
        blocks.set(`${x},${y},${z}`, makeBlock('air', { x, y, z }, { diggable: false, boundingBox: 'empty' }));
      }
    }
  }
  return blocks;
}

function makeCombatMockBot(options = {}) {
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
  const invSlots = new Array(46).fill(null);
  const items = [];
  for (const it of options.items ?? []) {
    const slot = it.slot ?? (items.length < 36 ? 9 + items.length : 36);
    const entry = { name: it.name, count: it.count ?? 1, type: it.type ?? 1, slot };
    items.push(entry);
    invSlots[slot] = entry;
  }
  if (options.offHandItem) {
    invSlots[45] = { ...options.offHandItem, slot: 45 };
  }
  let heldItem = options.heldItem ?? null;
  const blocks = options.blocks ?? buildFlatWorld();
  const entities = { ...(options.entities ?? {}) };
  const calls = {
    attack: [],
    equip: [],
    activateItem: [],
    deactivateItem: 0,
    controlStates: [],
    clearControlStates: 0,
    dig: [],
    chat: [],
  };

  let curGoal = null;
  let moveTimer = null;
  let backWalkTimer = null;
  const stopMoveTimer = () => {
    if (moveTimer !== null) {
      clearInterval(moveTimer);
      moveTimer = null;
    }
  };
  const stopBackWalkTimer = () => {
    if (backWalkTimer !== null) {
      clearInterval(backWalkTimer);
      backWalkTimer = null;
    }
  };
  const clientEmitter = options.withClient === true ? new EventEmitter() : null;

  const bot = Object.assign(emitter, {
    username: options.username ?? 'CombatBot',
    entity: {
      id: 100,
      name: 'player',
      username: options.username ?? 'CombatBot',
      type: 'player',
      position: {
        get x() { return state.x; },
        get y() { return state.y; },
        get z() { return state.z; },
      },
      get yaw() { return state.yaw; },
      get pitch() { return state.pitch; },
      get isAlive() { return state.isAlive; },
      get onGround() { return state.onGround; },
    },
    get health() { return state.health; },
    set health(v) { state.health = v; },
    get food() { return state.food; },
    set food(v) { state.food = v; },
    get heldItem() { return heldItem; },
    set heldItem(v) { heldItem = v; },
    time: { timeOfDay: options.timeOfDay ?? 6000, day: options.day ?? 1 },
    game: { dimension: options.dimension ?? 'overworld' },
    entities,
    players: options.players ?? { Steve: { username: 'Steve' } },
    physics: { gravity: true },
    inventory: {
      slots: invSlots,
      items: () => items,
      emptySlotCount: () => Math.max(0, 36 - items.length),
    },
    blockAt(vec) {
      const k = `${Math.floor(vec.x)},${Math.floor(vec.y)},${Math.floor(vec.z)}`;
      return (
        blocks.get(k) ??
        makeBlock('air', { x: Math.floor(vec.x), y: Math.floor(vec.y), z: Math.floor(vec.z) }, { diggable: false, boundingBox: 'empty' })
      );
    },
    async equip(item, destination = 'hand') {
      const name = typeof item === 'string' ? item : item?.name;
      const found =
        typeof item === 'object' && item !== null
          ? item
          : items.find((i) => i.name === name) ?? null;
      if (!found) throw new Error(`missing_item:${name}`);
      calls.equip.push({ name: found.name, destination });
      if (destination === 'off-hand') {
        invSlots[45] = { ...found, slot: 45 };
      } else {
        heldItem = found;
      }
    },
    async unequip(destination = 'hand') {
      if (destination === 'off-hand') invSlots[45] = null;
      else heldItem = null;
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
        name: target?.name ?? target?.username ?? null,
        held: heldItem?.name ?? null,
        offHand: invSlots[45]?.name ?? null,
      });
      if (options.onAttack) {
        await options.onAttack(target, entities);
      }
    },
    async look(yaw, pitch) {
      state.yaw = yaw;
      state.pitch = pitch;
    },
    async lookAt(vec) {
      state.yaw = Math.atan2(state.x - vec.x, state.z - vec.z);
      state.pitch = 0;
    },
    setControlState(control, on) {
      calls.controlStates.push({ control, state: on });
      if (control === 'back') {
        stopBackWalkTimer();
        if (on) {
          backWalkTimer = setInterval(() => {
            state.x += Math.sin(state.yaw) * 0.16;
            state.z += Math.cos(state.yaw) * 0.16;
          }, 40);
          backWalkTimer.unref?.();
        }
      }
    },
    clearControlStates() {
      calls.clearControlStates += 1;
      stopMoveTimer();
      stopBackWalkTimer();
    },
    async dig(block) {
      calls.dig.push({ name: block?.name });
    },
    stopDigging() {},
    chat(msg) {
      calls.chat.push(msg);
    },
    async waitForTicks(ticks = 1) {
      await new Promise((r) => setTimeout(r, Math.max(10, ticks * 25)));
    },
    pathfinder: {
      setGoal(goal) {
        stopMoveTimer();
        curGoal = goal;
        if (!goal) return;
        moveTimer = setInterval(() => {
          if (!curGoal) return stopMoveTimer();
          const gx = curGoal.entity ? curGoal.entity.position.x : curGoal.x;
          const gz = curGoal.entity ? curGoal.entity.position.z : curGoal.z;
          const dx = gx - state.x;
          const dz = gz - state.z;
          const d = Math.hypot(dx, dz);
          const range = typeof curGoal.range === 'number' ? curGoal.range : 1.5;
          if (d <= range + 0.1) {
            stopMoveTimer();
            emitter.emit('goal_reached');
            return;
          }
          const step = Math.min(d, 0.7);
          state.x += (dx / d) * step;
          state.z += (dz / d) * step;
        }, 25);
      },
      stop() {
        curGoal = null;
        stopMoveTimer();
      },
      setMovements() {},
    },
    ...(clientEmitter !== null ? { _client: clientEmitter } : {}),
    _state: state,
    _entities: entities,
    _items: items,
    _invSlots: invSlots,
    _calls: calls,
    _disposeTimers() {
      stopMoveTimer();
      stopBackWalkTimer();
    },
  });
  return bot;
}

function createCordisMockHost(tempRoot) {
  const ctx = new Context();
  const adapters = new Map();
  const actionLogs = [];
  const scopes = new Map();

  const makeScopedTools = () => ({
    register() {
      return () => {};
    },
  });
  const makeScopedPrompts = () => {
    const contexts = new Map();
    return {
      _contexts: contexts,
      section() { return () => {}; },
      context(spec) {
        contexts.set(spec.name, spec);
        return () => contexts.delete(spec.name);
      },
    };
  };

  ctx.provide('kernel', {
    bootId: 'boot-mc17',
    dataDir: tempRoot,
    clock: { wallNow: () => Date.now(), monotonicNow: () => performance.now() },
    gate: {
      phase: 'running',
      running: true,
      faultReason: null,
      onPhaseChange() { return () => {}; },
      assertAdmitting() {},
    },
  });

  ctx.provide('play', {
    registerGame(adapter) {
      adapters.set(adapter.gameId ?? adapter.pluginId, adapter);
      return () => adapters.delete(adapter.gameId ?? adapter.pluginId);
    },
    isUserAccount(_pluginId, speakerName) {
      return speakerName === 'Steve';
    },
    async recordSighting() {},
    recordAction(entry) {
      actionLogs.push(entry);
    },
    readActionLog() {
      return [...actionLogs];
    },
    reportState() {
      return true;
    },
    clearState() {},
  });

  ctx.provide('tools', makeScopedTools());
  ctx.provide('prompts', makeScopedPrompts());
  ctx.provide('entities', {
    list() { return [...scopes.values()]; },
    get(id) { return scopes.get(id); },
    onAttach() { return () => {}; },
    async enqueueTrigger(entityId, input) {
      const s = scopes.get(entityId);
      if (s) await s.enqueueTrigger(input);
    },
  });

  let mountedFiber = null;
  const mount = async (plugin, config) => {
    mountedFiber = ctx.plugin(plugin, config);
    await mountedFiber;
    return mountedFiber;
  };

  const makeScope = async (entityId) => {
    const triggers = [];
    const childFiber = ctx.isolate('tools').isolate('prompts').plugin((sc) => {
      sc.provide('tools', makeScopedTools());
      sc.provide('prompts', makeScopedPrompts());
    });
    await childFiber;
    const scope = {
      entityId,
      ctx: childFiber.ctx,
      _triggers: triggers,
      async enqueueTrigger(input) {
        triggers.push(input);
        return {
          turnId: `t-${triggers.length}`,
          eventId: `e-${triggers.length}`,
          loopId: `${entityId}:main`,
          loopKind: 'main',
          status: 'silent',
          text: null,
          externalSpeeches: [],
          stepsUsed: 0,
        };
      },
      tools: childFiber.ctx.tools,
      prompts: childFiber.ctx.prompts,
      async dispose() {
        await childFiber.dispose();
        scopes.delete(entityId);
      },
    };
    scopes.set(entityId, scope);
    return scope;
  };

  return {
    ctx,
    adapters,
    actionLogs,
    mount,
    makeScope,
    async dispose() {
      for (const s of [...scopes.values()]) {
        await s.dispose().catch(() => {});
      }
      if (mountedFiber) {
        await mountedFiber.dispose().catch(() => {});
      }
      rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

const tempRoot = mkdtempSync(join(tmpdir(), 'wisp-mc17-'));

try {
  // ---- 1. evaluateCombatReadiness 纯确定性评估、硬红线与协同折算 ----
  await test('1. evaluateCombatReadiness 覆盖武器阶梯、盾牌/护甲加成、6 条硬撤退红线及协同护主抬高底线', async () => {
    // (a) 武器阶梯与装备评分
    const w4 = selectBestWeapon('wooden_pickaxe', [{ name: 'iron_sword', count: 1 }]);
    assert.equal(w4.bestWeapon, 'iron_sword');
    assert.equal(w4.weaponTier, 4);
    assert.equal(selectBestWeapon(null, [{ name: 'stone_sword', count: 1 }]).weaponTier, 3);
    assert.equal(selectBestWeapon(null, [{ name: 'iron_axe', count: 1 }]).weaponTier, 3);
    assert.equal(selectBestWeapon(null, [{ name: 'wooden_sword', count: 1 }]).weaponTier, 2);
    assert.equal(selectBestWeapon(null, [{ name: 'stone_axe', count: 1 }]).weaponTier, 2);
    assert.equal(selectBestWeapon(null, [{ name: 'iron_pickaxe', count: 1 }]).weaponTier, 1);
    assert.equal(selectBestWeapon(null, [{ name: 'bread', count: 4 }]).weaponTier, 0);
    assert.ok(scoreEquippedArmor(['iron_chestplate', 'iron_boots']) > 0);
    assert.equal(
      scoreEquippedArmor(['diamond_helmet', 'diamond_chestplate', 'diamond_leggings', 'diamond_boots']),
      2,
    );

    // (b) 盾牌加成 (+1.5 基础, +1.0 抗远程 = +2.5)
    const vsSkeleton = evaluateCombatReadiness({
      hp: 20,
      food: 20,
      heldItemName: 'stone_sword',
      offHandItemName: 'shield',
      hostiles: [{ handle: 's1', name: 'skeleton', distance: 6, isRanged: true }],
    });
    assert.equal(vsSkeleton.action, 'engage');
    assert.equal(vsSkeleton.shieldBonus, 2.5);
    assert.equal(vsSkeleton.powerScore, 3 + 2.5 + 2);

    // (c) 红线 1: 目标或 6.5 格内苦力怕 -> retreat (creeper_proximity)
    const vsCreeperClose = evaluateCombatReadiness({
      hp: 20,
      food: 20,
      heldItemName: 'netherite_sword',
      offHandItemName: 'shield',
      hostiles: [
        { handle: 'z1', name: 'zombie', distance: 3 },
        { handle: 'c1', name: 'creeper', distance: 6.5, isCreeper: true },
      ],
    });
    assert.equal(vsCreeperClose.action, 'retreat');
    assert.equal(vsCreeperClose.hardRedline, 'creeper_proximity');

    const vsCreeperTarget = evaluateCombatReadiness({
      hp: 20,
      food: 20,
      heldItemName: 'diamond_sword',
      targetName: 'creeper',
      targetIsCreeper: true,
      hostiles: [],
    });
    assert.equal(vsCreeperTarget.action, 'retreat');
    assert.equal(vsCreeperTarget.hardRedline, 'creeper_proximity');

    // (d) 红线 2–6: 低血(<=6) / 低食(<=2) / 空手 / >=3 围攻(8m无主人) / >=2 远程或女巫无盾
    assert.equal(
      evaluateCombatReadiness({
        hp: 6,
        food: 20,
        heldItemName: 'diamond_sword',
        hostiles: [{ handle: 'z1', name: 'zombie', distance: 3 }],
      }).hardRedline,
      'low_hp',
    );
    assert.equal(
      evaluateCombatReadiness({
        hp: 20,
        food: 2,
        heldItemName: 'diamond_sword',
        hostiles: [{ handle: 'z1', name: 'zombie', distance: 3 }],
      }).hardRedline,
      'starving',
    );
    assert.equal(
      evaluateCombatReadiness({
        hp: 20,
        food: 20,
        heldItemName: null,
        inventoryItems: [{ name: 'bread', count: 2 }],
        hostiles: [{ handle: 'z1', name: 'zombie', distance: 3 }],
      }).hardRedline,
      'unarmed',
    );
    assert.equal(
      evaluateCombatReadiness({
        hp: 20,
        food: 20,
        heldItemName: 'iron_sword',
        offHandItemName: 'shield',
        equippedArmorNames: ['iron_chestplate', 'iron_leggings'],
        hostiles: [
          { handle: 'z1', name: 'zombie', distance: 3 },
          { handle: 'z2', name: 'zombie', distance: 5 },
          { handle: 'z3', name: 'spider', distance: 7.5 },
        ],
        ownerFightingNearby: false,
      }).hardRedline,
      'outnumbered',
    );
    assert.equal(
      evaluateCombatReadiness({
        hp: 20,
        food: 20,
        heldItemName: 'iron_sword',
        hostiles: [
          { handle: 's1', name: 'skeleton', distance: 6, isRanged: true },
          { handle: 'w1', name: 'witch', distance: 8 },
        ],
      }).hardRedline,
      'ranged_without_shield',
    );

    // 补上盾牌且仅有 2 名远程（powerScore 足够）不再触发 ranged_without_shield
    const shieldedVs2Ranged = evaluateCombatReadiness({
      hp: 20,
      food: 20,
      heldItemName: 'iron_sword',
      offHandItemName: 'shield',
      equippedArmorNames: ['iron_chestplate', 'iron_helmet', 'iron_boots'],
      hostiles: [
        { handle: 's1', name: 'skeleton', distance: 6, isRanged: true },
        { handle: 's2', name: 'skeleton', distance: 9, isRanged: true },
      ],
    });
    assert.notEqual(shieldedVs2Ranged.hardRedline, 'ranged_without_shield');
    assert.equal(shieldedVs2Ranged.action, 'engage');

    // (e) 主人协同折算 (*0.65) -> skirmish_assist 与抬高撤退底线 hp <= 8
    const twoZombies = [
      { handle: 'z1', name: 'zombie', distance: 3.5, position: { x: 4, y: 64, z: 0 } },
      { handle: 'z2', name: 'zombie', distance: 4.0, position: { x: 4.5, y: 64, z: 1 } },
    ];
    const soloWeak = evaluateCombatReadiness({
      hp: 9,
      food: 20,
      heldItemName: 'stone_sword',
      hostiles: twoZombies,
      ownerFightingNearby: false,
    });
    assert.equal(soloWeak.action, 'retreat');

    const assistAtHp9 = evaluateCombatReadiness({
      hp: 9,
      food: 20,
      heldItemName: 'stone_sword',
      hostiles: twoZombies,
      ownerFightingNearby: true,
      ownerPosition: { x: 4, y: 64, z: 0.5 },
    });
    assert.equal(assistAtHp9.action, 'skirmish_assist');
    assert.equal(
      assistAtHp9.effectiveThreatScore,
      Math.round(assistAtHp9.rawThreatScore * 0.65 * 100) / 100,
    );

    const floorAtHp8 = evaluateCombatReadiness({
      hp: 8,
      food: 20,
      heldItemName: 'stone_sword',
      hostiles: twoZombies,
      ownerFightingNearby: true,
    });
    assert.equal(floorAtHp8.action, 'retreat');
    assert.equal(floorAtHp8.hardRedline, 'skirmish_low_hp');

    // (f) R1 补充验证：outnumbered 仅当 ownerFightingNearby 且 ownerDistance <= 6 才可免除；多红线按严重度排序 + 最近苦力怕/威胁坐标；不可读 vitals 保守按 0 退避
    const threeMobs = [
      { handle: 'z1', name: 'zombie', distance: 3, position: { x: 3, y: 64, z: 0 } },
      { handle: 'z2', name: 'zombie', distance: 5, position: { x: 5, y: 64, z: 0 } },
      { handle: 'z3', name: 'zombie', distance: 6, position: { x: 6, y: 64, z: 0 } },
    ];
    assert.equal(
      evaluateCombatReadiness({
        hp: 20,
        food: 20,
        heldItemName: 'diamond_sword',
        offHandItemName: 'shield',
        equippedArmorNames: ['iron_chestplate', 'iron_leggings'],
        hostiles: threeMobs,
        ownerFightingNearby: true,
        ownerDistance: 8,
      }).hardRedline,
      'outnumbered',
      '主人距离 > 6 格时，>=3 敌怪仍触发 outnumbered 红线',
    );
    assert.equal(
      evaluateCombatReadiness({
        hp: 20,
        food: 20,
        heldItemName: 'diamond_sword',
        offHandItemName: 'shield',
        equippedArmorNames: ['iron_chestplate', 'iron_leggings'],
        hostiles: threeMobs,
        ownerFightingNearby: true,
      }).hardRedline,
      'outnumbered',
      '未提供 ownerDistance 时不得跳过 outnumbered 红线',
    );
    const ownerCloseThree = evaluateCombatReadiness({
      hp: 20,
      food: 20,
      heldItemName: 'diamond_sword',
      offHandItemName: 'shield',
      equippedArmorNames: ['iron_chestplate', 'iron_leggings'],
      hostiles: threeMobs,
      ownerFightingNearby: true,
      ownerDistance: 5,
    });
    assert.equal(ownerCloseThree.hardRedlines.includes('outnumbered'), false, '主人贴身 <= 6 格协同可免除 outnumbered');

    const multiRedlineCreeper = evaluateCombatReadiness({
      hp: 20,
      food: 20,
      heldItemName: null,
      hostiles: [
        { handle: 'z1', name: 'zombie', distance: 2.5, position: { x: 2.5, y: 64, z: 0 } },
        { handle: 'c9', name: 'creeper', distance: 4.5, position: { x: 0, y: 64, z: -4.5 }, isCreeper: true },
      ],
    });
    assert.equal(multiRedlineCreeper.hardRedline, 'creeper_proximity', 'creeper_proximity 必须优先于 unarmed');
    assert.ok(multiRedlineCreeper.hardRedlines.includes('creeper_proximity'));
    assert.ok(multiRedlineCreeper.hardRedlines.includes('unarmed'));
    assert.deepEqual(multiRedlineCreeper.nearestCreeperPosition, { x: 0, y: 64, z: -4.5 });
    assert.deepEqual(multiRedlineCreeper.nearestThreatPosition, { x: 2.5, y: 64, z: 0 });

    const unreadableBot = assessBotCombatReadiness({
      entities: { 901: { id: 901, name: 'zombie', type: 'mob', position: { x: 3, y: 64, z: 0 } } },
    });
    assert.equal(unreadableBot.action, 'retreat');
    assert.equal(unreadableBot.hardRedline, 'low_hp');

    // (g) R2 16m Boss 检测与普通怪 12m 过滤：14m warden 在 maxDistance=12 默认调用下仍触发 retreat，14m zombie 忽略
    assert.equal(isBossThreatName('warden'), true);
    assert.equal(isBossThreatName('zombie'), false);
    const warden14Bot = makeCombatMockBot({
      items: [{ name: 'iron_sword', count: 1 }],
      entities: { 910: { id: 910, name: 'warden', type: 'mob', position: { x: 14.5, y: 64, z: 0.5 } } },
    });
    const warden14Res = assessBotCombatReadiness(warden14Bot, { maxDistance: 12 });
    assert.equal(warden14Res.action, 'retreat', '14m 处的 warden 必须被默认 12m 评估捕获并触发 retreat');
    assert.equal(warden14Res.recommendedTarget?.name, 'warden');

    const zombie14Bot = makeCombatMockBot({
      items: [{ name: 'iron_sword', count: 1 }],
      entities: { 911: { id: 911, name: 'zombie', type: 'mob', position: { x: 14.5, y: 64, z: 0.5 } } },
    });
    const zombie14Res = assessBotCombatReadiness(zombie14Bot, { maxDistance: 12 });
    assert.equal(zombie14Res.action, 'engage', '14m 处的普通 zombie 在 maxDistance=12 时不误纳入近距威胁');

    // (h) 弓箭平滑血量计分与密闭空间反突击覆写：持剑挨一箭(hp=12.5)及狭小空间迎战骷髅不再误撤退
    const oneArrowArmed = evaluateCombatReadiness({
      hp: 12.5,
      food: 20,
      heldItemName: 'stone_sword',
      hostiles: [
        { handle: 's1', name: 'skeleton', distance: 8, isRanged: true },
        { handle: 'z1', name: 'zombie', distance: 10 },
      ],
    });
    assert.equal(
      oneArrowArmed.action,
      'engage',
      '持 stone_sword 在 hp=12.5 面对 8m 骷髅+10m 僵尸应主动迎战而非被单箭打成 retreat',
    );

    const confinedVsRanged = evaluateCombatReadiness({
      hp: 10,
      food: 20,
      heldItemName: 'stone_sword',
      confinedSpace: true,
      hostiles: [
        { handle: 's1', name: 'skeleton', distance: 7, isRanged: true },
        { handle: 'z1', name: 'zombie', distance: 9 },
      ],
    });
    assert.equal(
      confinedVsRanged.action,
      'engage',
      '密闭退路受限且唯一远程 threat 在近战可突进范围时应反突击而非卡墙撤退',
    );

    const confinedWithCreeper = evaluateCombatReadiness({
      hp: 10,
      food: 20,
      heldItemName: 'stone_sword',
      confinedSpace: true,
      hostiles: [
        { handle: 's1', name: 'skeleton', distance: 7, isRanged: true },
        { handle: 'c1', name: 'creeper', distance: 5.5, isCreeper: true },
      ],
    });
    assert.equal(confinedWithCreeper.action, 'retreat');
    assert.equal(confinedWithCreeper.hardRedline, 'creeper_proximity');
  });

  // ---- 2. tool-strategy + ensure_tools：stone_sword + shield 全套梯队与副手装盾 ----
  await test('2. ensure_tools 单次调用完成木石起手套件与铁镐+盾牌+副手装盾', async () => {
    const runner = new WorkerScriptRunner();
    const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b.code]));

    // 验证纯规划器顺序：有石镐+木石时先补 stone_sword；有铁镐+铁+木板时补 shield
    const sumSword = summarizeInventory({
      inventory: {
        items: () => [
          { name: 'stone_pickaxe', count: 1 },
          { name: 'cobblestone', count: 8 },
          { name: 'stick', count: 2 },
        ],
        emptySlotCount: () => 28,
      },
    });
    assert.equal(planToolUpgrade(sumSword, { hasCraftingTableInWorld: true }).targetItem, 'stone_sword');

    const sumShield = summarizeInventory({
      inventory: {
        items: () => [
          { name: 'iron_pickaxe', count: 1 },
          { name: 'stone_sword', count: 1 },
          { name: 'stone_axe', count: 1 },
          { name: 'stone_shovel', count: 1 },
          { name: 'iron_ingot', count: 1 },
          { name: 'oak_planks', count: 6 },
        ],
        emptySlotCount: () => 25,
      },
    });
    assert.equal(planToolUpgrade(sumShield, { hasCraftingTableInWorld: true }).targetItem, 'shield');

    // 有铁矿但缺木板做盾、且已持三件铁器时，planToolUpgrade 应报 need_materials(shield) 而非 up_to_date
    const sumShieldNeedPlanks = summarizeInventory({
      inventory: {
        items: () => [
          { name: 'iron_pickaxe', count: 1 },
          { name: 'iron_sword', count: 1 },
          { name: 'iron_axe', count: 1 },
          { name: 'iron_shovel', count: 1 },
          { name: 'iron_ingot', count: 2 },
        ],
        emptySlotCount: () => 25,
      },
    });
    const missingShieldPlan = planToolUpgrade(sumShieldNeedPlanks, { hasCraftingTableInWorld: true });
    assert.equal(missingShieldPlan.action, 'need_materials');
    assert.equal(missingShieldPlan.targetItem, 'shield');

    // 已有石器套与 >=3 铁锭但缺木棍/木板做铁镐时，planToolUpgrade 应报 need_materials(iron_pickaxe)
    const sumIronPickNeedSticks = summarizeInventory({
      inventory: {
        items: () => [
          { name: 'stone_pickaxe', count: 1 },
          { name: 'stone_sword', count: 1 },
          { name: 'stone_axe', count: 1 },
          { name: 'stone_shovel', count: 1 },
          { name: 'iron_ingot', count: 3 },
        ],
        emptySlotCount: () => 25,
      },
    });
    const missingIronPickPlan = planToolUpgrade(sumIronPickNeedSticks, { hasCraftingTableInWorld: true });
    assert.equal(missingIronPickPlan.action, 'need_materials');
    assert.equal(missingIronPickPlan.targetItem, 'iron_pickaxe');

    const runEnsureToolsWith = async (initialItems, options = {}) => {
      const invItems = initialItems.map((i) => ({ ...i }));
      const equipCalls = [];
      const craftedSeq = [];
      let offHandItemName = null;
      let tablePlaced = false;

      const addOrConsume = (itemName, delta) => {
        const idx = invItems.findIndex((i) => i.name === itemName);
        if (delta > 0) {
          if (idx >= 0) invItems[idx].count += delta;
          else invItems.push({ name: itemName, count: delta });
        } else if (idx >= 0) {
          invItems[idx].count += delta;
          if (invItems[idx].count <= 0) invItems.splice(idx, 1);
        }
      };

      const bridge = {
        sense: {
          observe: async () => ({ entities: [], nearbyBlocks: [] }),
          findPlayer: async () => ({ found: false }),
          findEntity: async () => ({ found: false }),
          findBlock: async () => ({ found: false }),
          vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
          findSafeSpot: async () => ({ found: true, position: { x: 2, y: 64, z: 0 } }),
          findUtilityBlock: async () =>
            tablePlaced
              ? { found: true, kind: 'crafting_table', position: { x: 2, y: 64, z: 0 }, distance: 1.5 }
              : { found: false },
          inventory: async () => {
            const fakeBot = {
              inventory: {
                slots: Object.assign(new Array(46).fill(null), offHandItemName ? { 45: { name: offHandItemName } } : {}),
                items: () => invItems,
                emptySlotCount: () => 25,
              },
            };
            const sum = summarizeInventory(fakeBot);
            const plan = planToolUpgrade(sum, { hasCraftingTableInWorld: tablePlaced });
            return {
              readable: true,
              emptySlots: sum.emptySlots,
              totalSlots: sum.totalSlots,
              usedSlots: sum.usedSlots,
              items: sum.items,
              tools: sum.tools,
              keyMaterials: sum.keyMaterials,
              heldItemName: null,
              offHandItemName: sum.offHandItemName,
              recommendedToolUpgrade: plan,
            };
          },
        },
        actions: {
          moveNear: async () => ({ ok: true, outcome: 'success' }),
          follow: async () => ({ ok: true, outcome: 'success' }),
          lookAt: async () => ({ ok: true, outcome: 'success' }),
          stepBack: async () => ({ ok: true, outcome: 'success' }),
          dig: async () => ({ ok: true, outcome: 'success' }),
          place: async (args) => {
            if (args.itemName === 'crafting_table') {
              addOrConsume('crafting_table', -1);
              tablePlaced = true;
            }
            return { ok: true, outcome: 'success', position: args.position };
          },
          equip: async (args) => {
            equipCalls.push(args);
            if (args.destination === 'off-hand' && args.itemName === 'shield') {
              offHandItemName = 'shield';
            }
            return { ok: true, outcome: 'success' };
          },
          stopMove: async () => ({ ok: true, outcome: 'success' }),
          craft: async (args) => {
            craftedSeq.push(args.itemName);
            if (args.itemName === 'crafting_table') {
              addOrConsume('oak_log', -1);
              addOrConsume('crafting_table', 1);
            } else if (args.itemName === 'wooden_pickaxe') {
              addOrConsume('oak_log', -2);
              addOrConsume('wooden_pickaxe', 1);
              if (options.grantCobbleAfterWoodPick) {
                addOrConsume('cobblestone', options.grantCobbleAfterWoodPick);
              }
            } else if (args.itemName === 'stone_pickaxe') {
              addOrConsume('cobblestone', -3);
              addOrConsume('stone_pickaxe', 1);
            } else if (args.itemName === 'iron_pickaxe') {
              addOrConsume('iron_ingot', -3);
              addOrConsume('iron_pickaxe', 1);
            } else if (args.itemName === 'stone_sword') {
              addOrConsume('cobblestone', -2);
              addOrConsume('stone_sword', 1);
            } else if (args.itemName === 'stone_axe') {
              addOrConsume('cobblestone', -3);
              addOrConsume('stone_axe', 1);
            } else if (args.itemName === 'stone_shovel') {
              addOrConsume('cobblestone', -1);
              addOrConsume('stone_shovel', 1);
            } else if (args.itemName === 'shield') {
              addOrConsume('iron_ingot', -1);
              addOrConsume('oak_log', -2);
              addOrConsume('shield', 1);
            }
            return { ok: true, outcome: 'success', craftedCount: 1 };
          },
        },
      };
      const runRes = await runner.start(builtins.get('ensure_tools'), {}, bridge, { timeoutMs: 8000 }).done;
      return { runRes, craftedSeq, equipCalls };
    };

    // 2a. 无铁纯开荒套：木镐起手后采到圆石 -> 单次完成 wooden_pickaxe -> stone_pickaxe -> stone_sword -> stone_axe -> stone_shovel
    const starter = await runEnsureToolsWith(
      [{ name: 'oak_log', count: 8 }],
      { grantCobbleAfterWoodPick: 12 },
    );
    assert.equal(starter.runRes.status, 'completed', starter.runRes.error ?? '');
    assert.equal(starter.runRes.output.ok, true);
    assert.deepEqual(
      starter.craftedSeq,
      ['crafting_table', 'wooden_pickaxe', 'stone_pickaxe', 'stone_sword', 'stone_axe', 'stone_shovel'],
      '无铁时单次 ensure_tools 必须顺畅完成木镐->石镐->石剑->石斧->石铲',
    );
    assert.equal(starter.runRes.output.equippedPickaxe, 'stone_pickaxe');
    assert.equal(starter.runRes.output.equippedShield, false);

    // 2b. 持铁矿与充足木石时：单次完成 iron_pickaxe + stone_sword + stone_axe + stone_shovel + shield 并副手装盾
    const ironKit = await runEnsureToolsWith([
      { name: 'oak_log', count: 8 },
      { name: 'cobblestone', count: 10 },
      { name: 'iron_ingot', count: 4 },
    ]);
    assert.equal(ironKit.runRes.status, 'completed', ironKit.runRes.error ?? '');
    assert.equal(ironKit.runRes.output.ok, true);
    for (const expectedItem of ['iron_pickaxe', 'stone_sword', 'stone_axe', 'stone_shovel', 'shield']) {
      assert.ok(
        ironKit.craftedSeq.includes(expectedItem),
        `有铁+木板时应完成 ${expectedItem}，实际=${JSON.stringify(ironKit.craftedSeq)}`,
      );
    }
    assert.equal(ironKit.runRes.output.equippedPickaxe, 'iron_pickaxe');
    assert.equal(ironKit.runRes.output.equippedShield, true);
    assert.ok(ironKit.equipCalls.some((c) => c.itemName === 'shield' && c.destination === 'off-hand'));

    // 2c. 真实 craftItem 原语端到端串联（仅原始 oak_log + cobblestone + iron_ingot，零预置木板/木棍）：验证自动展开、14m 工作台搜索及石剑+盾牌完整合成
    {
      const ITEMS = {
        oak_log: { id: 1, name: 'oak_log' },
        oak_planks: { id: 2, name: 'oak_planks' },
        stick: { id: 3, name: 'stick' },
        cobblestone: { id: 4, name: 'cobblestone' },
        iron_ingot: { id: 5, name: 'iron_ingot' },
        crafting_table: { id: 6, name: 'crafting_table' },
        wooden_pickaxe: { id: 7, name: 'wooden_pickaxe' },
        stone_pickaxe: { id: 8, name: 'stone_pickaxe' },
        stone_sword: { id: 9, name: 'stone_sword' },
        stone_axe: { id: 10, name: 'stone_axe' },
        stone_shovel: { id: 11, name: 'stone_shovel' },
        iron_pickaxe: { id: 12, name: 'iron_pickaxe' },
        shield: { id: 13, name: 'shield' },
      };
      const itemsById = Object.fromEntries(Object.values(ITEMS).map((v) => [v.id, v]));
      const bag = new Map([
        ['oak_log', 8],
        ['cobblestone', 10],
        ['iron_ingot', 4],
      ]);
      const tableCoords = { x: 12, y: 64, z: 0 };
      const allByResult = {
        [ITEMS.oak_planks.id]: [{
          result: { id: ITEMS.oak_planks.id, metadata: null, count: 4 },
          delta: [{ id: ITEMS.oak_log.id, metadata: null, count: -1 }],
          requiresTable: false,
        }],
        [ITEMS.stick.id]: [{
          result: { id: ITEMS.stick.id, metadata: null, count: 4 },
          delta: [{ id: ITEMS.oak_planks.id, metadata: null, count: -2 }],
          requiresTable: false,
        }],
        [ITEMS.wooden_pickaxe.id]: [{
          result: { id: ITEMS.wooden_pickaxe.id, metadata: null, count: 1 },
          delta: [
            { id: ITEMS.oak_planks.id, metadata: null, count: -3 },
            { id: ITEMS.stick.id, metadata: null, count: -2 },
          ],
          requiresTable: true,
        }],
        [ITEMS.stone_pickaxe.id]: [{
          result: { id: ITEMS.stone_pickaxe.id, metadata: null, count: 1 },
          delta: [
            { id: ITEMS.cobblestone.id, metadata: null, count: -3 },
            { id: ITEMS.stick.id, metadata: null, count: -2 },
          ],
          requiresTable: true,
        }],
        [ITEMS.stone_sword.id]: [{
          result: { id: ITEMS.stone_sword.id, metadata: null, count: 1 },
          delta: [
            { id: ITEMS.cobblestone.id, metadata: null, count: -2 },
            { id: ITEMS.stick.id, metadata: null, count: -1 },
          ],
          requiresTable: true,
        }],
        [ITEMS.stone_axe.id]: [{
          result: { id: ITEMS.stone_axe.id, metadata: null, count: 1 },
          delta: [
            { id: ITEMS.cobblestone.id, metadata: null, count: -3 },
            { id: ITEMS.stick.id, metadata: null, count: -2 },
          ],
          requiresTable: true,
        }],
        [ITEMS.stone_shovel.id]: [{
          result: { id: ITEMS.stone_shovel.id, metadata: null, count: 1 },
          delta: [
            { id: ITEMS.cobblestone.id, metadata: null, count: -1 },
            { id: ITEMS.stick.id, metadata: null, count: -2 },
          ],
          requiresTable: true,
        }],
        [ITEMS.iron_pickaxe.id]: [{
          result: { id: ITEMS.iron_pickaxe.id, metadata: null, count: 1 },
          delta: [
            { id: ITEMS.iron_ingot.id, metadata: null, count: -3 },
            { id: ITEMS.stick.id, metadata: null, count: -2 },
          ],
          requiresTable: true,
        }],
        [ITEMS.shield.id]: [{
          result: { id: ITEMS.shield.id, metadata: null, count: 1 },
          delta: [
            { id: ITEMS.iron_ingot.id, metadata: null, count: -1 },
            { id: ITEMS.oak_planks.id, metadata: null, count: -6 },
          ],
          requiresTable: true,
        }],
      };

      const botPos = new Vec3(0.5, 64, 0.5);
      let realOffHand = null;
      const realBot = {
        entity: { position: botPos },
        currentWindow: null,
        registry: { items: itemsById, itemsByName: ITEMS },
        inventory: {
          slots: Object.assign(new Array(46).fill(null)),
          items: () =>
            [...bag.entries()]
              .filter(([, c]) => c > 0)
              .map(([name, count]) => ({ name, count, type: ITEMS[name].id })),
          count: (id) => {
            const name = itemsById[id]?.name;
            return name ? (bag.get(name) ?? 0) : 0;
          },
          emptySlotCount: () => 25,
        },
        blockAt: (pos) => {
          if (
            Math.floor(pos.x) === tableCoords.x &&
            Math.floor(pos.y) === tableCoords.y &&
            Math.floor(pos.z) === tableCoords.z
          ) {
            return { name: 'crafting_table', diggable: true, boundingBox: 'block', position: new Vec3(tableCoords.x, tableCoords.y, tableCoords.z) };
          }
          return { name: 'air', diggable: false, boundingBox: 'empty' };
        },
        setControlState() {},
        closeWindow() {
          realBot.currentWindow = null;
        },
        recipesAll: (id, _meta, table) => {
          const allowTable = table !== false && table !== null;
          return (allByResult[id] ?? []).filter((r) => allowTable || !r.requiresTable);
        },
        recipesFor: (id, _meta, _min, table) => {
          const allowTable = table !== null && table !== undefined;
          return (allByResult[id] ?? []).filter((r) => {
            if (!allowTable && r.requiresTable) return false;
            return r.delta.every((d) => {
              if (d.count >= 0) return true;
              const n = itemsById[d.id].name;
              return (bag.get(n) ?? 0) >= Math.abs(d.count);
            });
          });
        },
        craft: async (recipe, times) => {
          for (let k = 0; k < times; k += 1) {
            for (const d of recipe.delta) {
              const n = itemsById[d.id].name;
              bag.set(n, (bag.get(n) ?? 0) + d.count);
            }
            const outName = itemsById[recipe.result.id].name;
            bag.set(outName, (bag.get(outName) ?? 0) + recipe.result.count);
          }
        },
        vec3: (x, y, z) => new Vec3(x, y, z),
      };

      const observedRadii = [];
      const realBridge = {
        sense: {
          observe: async () => ({ entities: [], nearbyBlocks: [] }),
          findPlayer: async () => ({ found: false }),
          findEntity: async () => ({ found: false }),
          findBlock: async () => ({ found: false }),
          vitals: async () => ({ health: 20, food: 20, position: { x: botPos.x, y: botPos.y, z: botPos.z } }),
          findSafeSpot: async () => ({ found: true, position: { x: 2, y: 64, z: 0 } }),
          findUtilityBlock: async (a) => {
            const maxD = Number(a?.maxDistance ?? 12);
            const dist = Math.hypot(tableCoords.x + 0.5 - botPos.x, tableCoords.z + 0.5 - botPos.z);
            return dist <= maxD
              ? { found: true, kind: 'crafting_table', position: { ...tableCoords }, distance: dist }
              : { found: false };
          },
          inventory: async (a) => {
            const r = Number(a?.tableSearchRadius ?? 8);
            observedRadii.push(r);
            realBot.inventory.slots[45] = realOffHand ? { name: realOffHand } : null;
            const sum = summarizeInventory(realBot);
            const dist = Math.hypot(tableCoords.x + 0.5 - botPos.x, tableCoords.z + 0.5 - botPos.z);
            const plan = planToolUpgrade(sum, { hasCraftingTableInWorld: dist <= r });
            return {
              readable: true,
              emptySlots: sum.emptySlots,
              totalSlots: sum.totalSlots,
              usedSlots: sum.usedSlots,
              items: sum.items,
              tools: sum.tools,
              keyMaterials: sum.keyMaterials,
              heldItemName: null,
              offHandItemName: sum.offHandItemName,
              recommendedToolUpgrade: plan,
            };
          },
        },
        actions: {
          moveNear: async (a) => {
            const tp = a?.position;
            if (tp) {
              botPos.x = tp.x;
              botPos.y = tp.y;
              botPos.z = tp.z;
            }
            return { ok: true, outcome: 'success' };
          },
          follow: async () => ({ ok: true, outcome: 'success' }),
          lookAt: async () => ({ ok: true, outcome: 'success' }),
          stepBack: async () => ({ ok: true, outcome: 'success' }),
          dig: async () => ({ ok: true, outcome: 'success' }),
          place: async () => ({ ok: true, outcome: 'success' }),
          equip: async (a) => {
            if (a.destination === 'off-hand' && a.itemName === 'shield') {
              realOffHand = 'shield';
            }
            return { ok: true, outcome: 'success' };
          },
          stopMove: async () => ({ ok: true, outcome: 'success' }),
          craft: async (a) => {
            const res = await craftItem(realBot)(
              { ...a, autoExpandBase: true },
              { remainingMs: 5000, now: Date.now(), checkAlive: () => ({ ok: true }) },
            );
            return {
              ok: res.outcome === 'success',
              outcome: res.outcome,
              ...(res.reason ? { reason: res.reason } : {}),
              ...(res.output ?? {}),
            };
          },
        },
      };

      const realRes = await runner.start(builtins.get('ensure_tools'), {}, realBridge, { timeoutMs: 8000 }).done;
      assert.equal(realRes.status, 'completed', realRes.error ?? '');
      assert.equal(realRes.output.ok, true, JSON.stringify(realRes.output));
      assert.ok(observedRadii.some((r) => r >= 14), `ensure_tools 应以 >=14m 半径查询工作台，实际=${JSON.stringify(observedRadii)}`);
      assert.equal(bag.get('iron_pickaxe'), 1);
      assert.equal(bag.get('stone_sword'), 1);
      assert.equal(bag.get('shield'), 1);
      assert.equal(realOffHand, 'shield');
    }
  });

  // ---- 3. 沙箱暴露 api.sense.combatReadiness / P1 反射零攻击底线 ----
  await test('3. 沙箱暴露只读 api.sense.combatReadiness；P1 毫秒反射保持非攻击（allowAttack: false）', async () => {
    assert.ok(SENSE_METHODS.includes('combatReadiness'));
    assert.ok(ACTION_METHODS.includes('combatAssist'));
    assert.ok(BEHAVIOR_API_REFERENCE.includes('api.sense.combatReadiness'));
    assert.ok(BEHAVIOR_API_REFERENCE.includes('api.actions.combatAssist'));

    for (const cand of mcReflexCandidates()) {
      assert.equal(cand.id === 'attack-hostile', false, 'P1 反射候选不得包含攻击原语');
    }
    const defaultPolicy = new McReflexChannels().policyOf('ent_sense').policy;
    for (const ch of Object.values(defaultPolicy.channels)) {
      assert.equal(ch.allowAttack, false, 'P1 反射通道默认 allowAttack 必须为 false');
    }

    const bot = makeCombatMockBot({
      items: [
        { name: 'stone_sword', count: 1 },
        { name: 'shield', count: 1 },
      ],
      entities: {
        201: { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 2, y: 64, z: 0 } },
        301: { id: 301, name: 'zombie', type: 'mob', position: { x: 3.5, y: 64, z: 0 } },
      },
    });
    const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'CombatBot' } }, async () => bot);
    await conn.connect();
    const runner = new WorkerScriptRunner();
    const storeDir = join(tempRoot, 'rt-combat-sense');
    const store = new BehaviorScriptStore({
      dataDir: storeDir,
      builtins: loadBuiltinBehaviors(),
      validator: runner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const rt = new CharacterRuntime({
      entityId: 'ent_sense',
      username: 'CombatBot',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_sense'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: store,
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => Date.now(),
    });
    try {
      const worldBlocks = buildFlatWorld();
      worldBlocks.set('12,64,0', makeBlock('crafting_table', { x: 12, y: 64, z: 0 }));
      bot.blockAt = (vec) => {
        const k = `${Math.floor(vec.x)},${Math.floor(vec.y)},${Math.floor(vec.z)}`;
        return (
          worldBlocks.get(k) ??
          makeBlock('air', { x: Math.floor(vec.x), y: Math.floor(vec.y), z: Math.floor(vec.z) }, { diggable: false, boundingBox: 'empty' })
        );
      };
      bot._items.push(
        { name: 'wooden_pickaxe', count: 1, slot: 10 },
        { name: 'oak_planks', count: 4, slot: 11 },
        { name: 'cobblestone', count: 6, slot: 12 },
        { name: 'stick', count: 2, slot: 13 },
      );

      const probeCode = `
export const meta = { name: 'probe_cr', description: 'Check readonly combatReadiness & inventory radius', params: {} };
export async function run(api) {
  const cr = await api.sense.combatReadiness({ maxDistance: 12 });
  const cr2 = await api.sense.combatReadiness({ maxDistance: 12 });
  const crCreeper = await api.sense.combatReadiness({ targetName: 'creeper', maxDistance: 12 });
  const inv8 = await api.sense.inventory({});
  const inv14 = await api.sense.inventory({ tableSearchRadius: 14 });
  return {
    ok: true,
    action: cr.action,
    weapon: cr.bestWeapon,
    hasShield: cr.hasShield,
    ownerInCombat: cr.ownerInCombat,
    sameAction: cr.action === cr2.action,
    creeperTargetAction: crCreeper.action,
    creeperRedline: crCreeper.hardRedline,
    needTable8: inv8.recommendedToolUpgrade?.needsCraftingTableBuild ?? null,
    needTable14: inv14.recommendedToolUpgrade?.needsCraftingTableBuild ?? null,
    upgrade14: inv14.recommendedToolUpgrade?.targetItem ?? null,
  };
}
`;
      const rep = await store.replace('ent_sense', 'probe_cr', probeCode);
      assert.equal(rep.ok, true, rep.error ?? '');
      const run = await rt.runBehavior('probe_cr', {});
      assert.equal(run.ok, true);
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === run.runId));
      const out = rt.getStatus().recentOutcomes.find((o) => o.runId === run.runId)?.output;
      assert.equal(out.action, 'engage');
      assert.equal(out.weapon, 'stone_sword');
      assert.equal(out.hasShield, true);
      assert.equal(out.ownerInCombat, false);
      assert.equal(out.sameAction, true);
      assert.equal(out.creeperTargetAction, 'retreat');
      assert.equal(out.creeperRedline, 'creeper_proximity');
      assert.equal(out.needTable8, true, '8m 默认半径不应越界看到 12m 工作台');
      assert.equal(out.needTable14, false, '传入 tableSearchRadius=14 应检测到 12m 工作台');
      assert.equal(out.upgrade14, 'stone_pickaxe');
      assert.deepEqual(rt.getStatus().idleSlot, { name: null, running: false, params: null });
    } finally {
      bot._disposeTimers();
      await rt.dispose();
      await conn.disconnect();
    }
  });

  // ---- 4. 主人交战感知 + 喊停抑制 + mc-world-view 生存态势评估 + 4 类静默里程碑 ----
  await test('4. #ownerCombatState（hurt/swing/围攻）、喊停抑制、mc-world-view「生存态势评估」与 4 类静默里程碑', async () => {
    const hostDir = join(tempRoot, 'cordis-mc17');
    const host = createCordisMockHost(hostDir);
    let nowMs = 10_000;
    const bots = new Map();

    const fiber = await host.mount(mcPlugin, {
      dataDir: hostDir,
      defaultMode: 'idle',
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      botFactory: async (cfg) => {
        const b = makeCombatMockBot({
          username: cfg.username,
          items: [
            { name: 'beef', count: 3 },
          ],
          entities: {
            201: { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 2, y: 64, z: 0 } },
          },
        });
        bots.set(cfg.username, b);
        return b;
      },
    });

    const adapter = host.adapters.get('minecraft');
    const scope = await host.makeScope('ent_m');
    try {
      await adapter.join(scope, {
        address: { host: '127.0.0.1', port: 25565 },
        identity: { username: 'arona_m' },
      });
      const rt = adapter.getRuntime('ent_m');
      const bot = bots.get('arona_m');

      // 4a. mc-world-view 含本地化「生存态势评估」（含生肉/无熟食、无武器/无镐、天色、战备），零蛇形英文 ID
      const view1 = await rt.renderWorldView();
      assert.ok(view1 !== null);
      const assessLine1 = view1.split('\n').find((l) => l.startsWith('- 生存态势评估：')) ?? '';
      assert.ok(assessLine1.length > 0, 'mc-world-view 必须包含 - 生存态势评估：');
      assert.ok(assessLine1.includes('生肉'), `应提示生肉待烧：${assessLine1}`);
      assert.ok(assessLine1.includes('无镐') || assessLine1.includes('无武器'), `应反映空手无镐态势：${assessLine1}`);
      assert.equal(/[a-z]+_[a-z]+/i.test(assessLine1), false, `生存态势评估禁止泄漏英文蛇形 ID：${assessLine1}`);
      assert.equal(/\d+\s*\/\s*20/.test(assessLine1), false, `生存态势评估禁止 X/20 分数：${assessLine1}`);

      // 4b. 入夜里程碑 (world.dusk) + allowSilence=true 契约 + 急停防刷屏
      await rt.pollPerceptionNow();
      const preDuskLen = scope._triggers.length;
      bot.time = { timeOfDay: 12_500, day: 1 };
      await rt.pollPerceptionNow();
      const duskTrigs = scope._triggers.slice(preDuskLen).filter((t) => t.meta?.category === 'world.dusk');
      assert.equal(duskTrigs.length, 1, '白天切黄昏应触发 1 条 world.dusk 里程碑');
      assert.equal(duskTrigs[0].allowSilence, true);
      assert.equal(duskTrigs[0].meta?.milestone, true);
      assert.equal(duskTrigs[0].meta?.salience, 'high');

      // 4c. 主人受击 (entityHurt) -> player.in_combat 静默里程碑 + 态势感知反映主人交战中
      bot._items.push({ name: 'stone_sword', count: 1, slot: 9 });
      bot._entities['301'] = { id: 301, name: 'zombie', type: 'mob', position: { x: 2.5, y: 64, z: 0 } };
      const preCombatObs = scope._triggers.length;
      bot.emit('entityHurt', bot._entities['201'], bot._entities['301']);
      const combatTrigs = scope._triggers.slice(preCombatObs).filter((t) => t.meta?.category === 'player.in_combat');
      assert.equal(combatTrigs.length, 1, '主人受击应触发 1 条 player.in_combat 静默里程碑');
      assert.equal(combatTrigs[0].allowSilence, true);
      assert.equal(combatTrigs[0].meta?.milestone, true);

      const viewCombat = await rt.renderWorldView();
      const assessCombat = viewCombat.split('\n').find((l) => l.startsWith('- 生存态势评估：')) ?? '';
      assert.ok(assessCombat.includes('正在交战中'), `生存态势评估应指示主人正在交战：${assessCombat}`);

      // 4d. 玩家聊天喊停与否定前置词 ("不要帮我打" / "别帮打" / "don't help me fight") + 语义放行 ("别管我，帮我打！")
      bot.emit('chat', 'Steve', '不要帮我打');
      const viewStopped = await rt.renderWorldView();
      const assessStopped = viewStopped.split('\n').find((l) => l.startsWith('- 生存态势评估：')) ?? '';
      assert.equal(assessStopped.includes('正在交战中'), false, '否定句「不要帮我打」必须激活喊停抑制');

      bot.emit('chat', 'Steve', '别管我，帮我打！');
      bot.emit('entityHurt', bot._entities['201'], bot._entities['301']);
      assert.ok((await rt.renderWorldView()).includes('正在交战中'), '「别管我，帮我打」非禁打指令应正常恢复战斗感知');

      // 礼貌闲聊「别打扰」/「别打招呼」不得误抑制战斗
      bot.emit('chat', 'Steve', '别打扰你了，继续');
      assert.ok((await rt.renderWorldView()).includes('正在交战中'), '「别打扰」不得误触停止战斗正则');
      bot.emit('chat', 'Steve', '先别打招呼了');
      assert.ok((await rt.renderWorldView()).includes('正在交战中'), '「别打招呼」不得误触停止战斗正则');

      bot.emit('chat', 'Steve', "don't help me fight");
      assert.equal((await rt.renderWorldView()).includes('正在交战中'), false, '英文否定 "don\'t help me fight" 必须激活喊停抑制');
      bot.emit('chat', 'Steve', '别帮打');
      assert.equal((await rt.renderWorldView()).includes('正在交战中'), false);

      // 4e. Mineflayer 4.39 无攻击者 entityHurt 噪音过滤：distance > 6m 或 |dy| > 4m 或同帧非敌对 damage_event 均不误触发
      bot.emit('chat', 'Steve', '帮我打！');
      bot._entities['301'].position = { x: 11, y: 64, z: 0 }; // 距主人 (2,64,0) 9 格 (> 6m)
      bot.emit('entityHurt', bot._entities['201']);
      assert.equal((await rt.renderWorldView()).includes('正在交战中'), false, '无攻击者 entityHurt 且最近怪 > 6m（摔落/火焰）不得误触发交战');

      bot._entities['301'].position = { x: 2.5, y: 70, z: 0 }; // 水平 0.5m 但 |dy|=6m (> 4m)
      bot.emit('entityHurt', bot._entities['201']);
      assert.equal((await rt.renderWorldView()).includes('正在交战中'), false, '无攻击者 entityHurt 且纵向差 |dy|>4m 不得误触发交战');

      // 同窗口 playerLeft / 跨维 spawn 重置主人交战态
      bot._entities['301'].position = { x: 3.5, y: 64, z: 0 };
      bot.emit('entityHurt', bot._entities['201'], bot._entities['301']);
      assert.ok((await rt.renderWorldView()).includes('正在交战中'));
      bot.emit('playerLeft', { username: 'Steve' });
      assert.equal((await rt.renderWorldView()).includes('正在交战中'), false, 'playerLeft 离服后应清理主人交战状态');

      bot.emit('entityHurt', bot._entities['201'], bot._entities['301']);
      assert.ok((await rt.renderWorldView()).includes('正在交战中'));
      bot.game = { dimension: 'the_nether' };
      bot.emit('spawn');
      assert.equal((await rt.renderWorldView()).includes('正在交战中'), false, '跨维度 spawn 后应重置主人交战状态');
      bot.game = { dimension: 'overworld' };
      bot.emit('spawn');

      // 4e-2. 陌生玩家打怪不应误判主人交战；主人 Steve 挥手面对 <=5 格敌怪触发交战感知，>5 格不误触发
      bot.emit('chat', 'Steve', '帮我打！');
      bot._entities['202'] = { id: 202, name: 'player', username: 'Stranger', displayName: 'Stranger', type: 'player', position: { x: 2.5, y: 64, z: 0 } };
      bot.emit('entitySwingArm', bot._entities['202']);
      assert.equal((await rt.renderWorldView()).includes('正在交战中'), false, '非主人玩家挥手不得误触发主人交战');
      delete bot._entities['202'];

      bot._entities['301'].position = { x: 10, y: 64, z: 0 };
      bot.emit('entitySwingArm', bot._entities['201']);
      assert.equal((await rt.renderWorldView()).includes('正在交战中'), false, '敌怪距离主人 > 5 格时 entitySwingArm 不得误触发');

      bot._entities['301'].position = { x: 3.5, y: 64, z: 0 };
      bot.emit('entitySwingArm', bot._entities['201']);
      assert.ok((await rt.renderWorldView()).includes('正在交战中'), 'entitySwingArm 面对 <= 5 格敌怪应触发交战感知');

      // 急停时 world.dusk 等状态绝不发里程碑观察
      await rt.halt('test-halt');
      const preHaltedLen = scope._triggers.length;
      bot.time = { timeOfDay: 1_000, day: 2 };
      await rt.pollPerceptionNow();
      bot.time = { timeOfDay: 12_400, day: 2 };
      await rt.pollPerceptionNow();
      assert.equal(
        scope._triggers.slice(preHaltedLen).filter((t) => t.sourceKind === 'observation').length,
        0,
        'halted 状态下不得发送任何里程碑 observation',
      );
      await adapter.leave(scope, 'done');
    } finally {
      for (const b of bots.values()) b._disposeTimers();
      await host.dispose();
    }

    // 4f. survival.empty_kit（spawn 稳定后空手无镐触发 + 防抖 + goal.step_finished）
    const emptyBot = makeCombatMockBot({ items: [] });
    const emptyConn = new McConnection(
      { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'EmptyBot' } },
      async () => emptyBot,
    );
    await emptyConn.connect();
    const emptyRunner = new WorkerScriptRunner();
    const emptyStore = new BehaviorScriptStore({
      dataDir: join(tempRoot, 'empty-kit-store'),
      builtins: loadBuiltinBehaviors(),
      validator: emptyRunner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const emptyObs = [];
    const emptyRt = new CharacterRuntime({
      entityId: 'ent_empty',
      username: 'EmptyBot',
      connection: emptyConn,
      haltBarrier: new PerEntityHaltBarrier('ent_empty'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: emptyRunner,
      scriptStore: emptyStore,
      defaultViewDistance: 16,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      emptyKitSettleMs: 50,
      now: () => nowMs,
      onObservation: (ev) => emptyObs.push(ev),
    });
    try {
      await emptyRt.pollPerceptionNow();
      assert.equal(emptyObs.some((o) => o.meta?.category === 'survival.empty_kit'), false, 'spawn 刚落脚未满 settleMs 不得触发 empty_kit');
      nowMs += 100;
      await emptyRt.pollPerceptionNow();
      const emptyTrigs = emptyObs.filter((o) => o.meta?.category === 'survival.empty_kit');
      assert.equal(emptyTrigs.length, 1, 'spawn settle 后空手无镐应触发 1 次 survival.empty_kit');
      assert.equal(emptyTrigs[0].meta?.milestone, true);
      // 二次采样防抖不刷屏
      nowMs += 500;
      await emptyRt.pollPerceptionNow();
      assert.equal(emptyObs.filter((o) => o.meta?.category === 'survival.empty_kit').length, 1);

      // goal.step_finished：key task (craft_item / ensure_tools) 完成后发出自然中文静默里程碑
      await emptyStore.replace(
        'ent_empty',
        'ensure_tools',
        `export const meta = { name: 'ensure_tools', description: 'probe', params: {} };
export async function run() {
  return { ok: true, outcome: 'success', crafted: [{ itemName: 'stone_sword' }], equippedShield: true };
}`,
      );
      const goalRun = await emptyRt.runBehavior('ensure_tools', {});
      assert.equal(goalRun.ok, true);
      const gotGoalObs = await waitFor(() => emptyObs.some((o) => o.meta?.category === 'goal.step_finished'));
      assert.equal(gotGoalObs, true, 'ensure_tools 完成后必须发出 goal.step_finished 里程碑');
      const goalEv = emptyObs.find((o) => o.meta?.category === 'goal.step_finished');
      assert.equal(goalEv.meta?.milestone, true);
      assert.equal(goalEv.meta?.behaviorName, 'ensure_tools');
      assert.equal(goalEv.content.includes('ensure_tools'), false, 'goal.step_finished 不得泄露内部脚本名');
      assert.equal(goalEv.content.includes('stone_sword'), false, 'goal.step_finished 不得泄露英文蛇形物品名');

      // sleep_in_bed 处于 sleeping_waiting_other_players 时不得发 goal.step_finished 里程碑
      await emptyStore.replace(
        'ent_empty',
        'sleep_in_bed',
        `export const meta = { name: 'sleep_in_bed', description: 'wait players', params: {} };
export async function run() {
  return { ok: true, outcome: 'success', status: 'sleeping_waiting_other_players' };
}`,
      );
      const preSleepGoalLen = emptyObs.filter((o) => o.meta?.category === 'goal.step_finished').length;
      const sleepRun = await emptyRt.runBehavior('sleep_in_bed', {});
      assert.equal(sleepRun.ok, true);
      await waitFor(() => emptyRt.getStatus().recentOutcomes.some((o) => o.runId === sleepRun.runId));
      assert.equal(
        emptyObs.filter((o) => o.meta?.category === 'goal.step_finished').length,
        preSleepGoalLen,
        'sleep_in_bed 等待其他玩家入睡时不得发送 goal.step_finished',
      );
    } finally {
      emptyBot._disposeTimers();
      await emptyRt.dispose();
      await emptyConn.disconnect();
    }

    // 4g. Mineflayer 4.39 damage_event 去重 + halt/unhalt 保留 60s 喊停抑制 + 喊停不破坏 P1 反射脱险
    {
      let clockMs = 80_000;
      const clientEntities = {
        201: { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 2, y: 64, z: 0 } },
        301: { id: 301, name: 'zombie', type: 'mob', position: { x: 3.0, y: 64, z: 0 } },
        302: { id: 302, name: 'skeleton', type: 'mob', position: { x: 10.0, y: 64, z: 0 } },
      };
      const cBot = makeCombatMockBot({
        withClient: true,
        items: [
          { name: 'stone_sword', count: 1 },
          { name: 'shield', count: 1 },
        ],
        entities: clientEntities,
      });
      const cConn = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'ClientNoiseBot' } },
        async () => cBot,
      );
      await cConn.connect();
      const cBarrier = new PerEntityHaltBarrier('ent_client_noise');
      const cRunner = new WorkerScriptRunner();
      const cStore = new BehaviorScriptStore({
        dataDir: join(tempRoot, 'client-noise-store'),
        builtins: loadBuiltinBehaviors(),
        validator: cRunner,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const cRt = new CharacterRuntime({
        entityId: 'ent_client_noise',
        username: 'ClientNoiseBot',
        connection: cConn,
        haltBarrier: cBarrier,
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: cRunner,
        scriptStore: cStore,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 5000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 10,
        now: () => clockMs,
      });
      try {
        // 非敌对 damage_event (sourceCauseId: 0) 即使 3m 内有僵尸，随后配对的空 entityHurt(owner) 也必须被去重忽略
        cBot._client.emit('damage_event', { entityId: 201, sourceCauseId: 0 });
        cBot.emit('entityHurt', clientEntities[201]);
        assert.equal((await cRt.renderWorldView()).includes('正在交战中'), false, 'damage_event sourceCauseId=0 配对 entityHurt 不得误判交战');

        // 敌对 damage_event (skeleton id=302 -> sourceCauseId=303) 即使 10m 外仍准确触发主人交战
        clockMs += 1_000;
        cBot._client.emit('damage_event', { entityId: 201, sourceCauseId: 303 });
        assert.ok((await cRt.renderWorldView()).includes('正在交战中'), '敌对 damage_event sourceCauseId 应准确触发主人交战');

        // 喊停后经历 halt + unhalt，60s 抑制仍然生效；需等主动恢复或超时才解除
        cBot.emit('chat', 'Steve', '不要帮我打');
        assert.equal((await cRt.renderWorldView()).includes('正在交战中'), false);
        await cRt.halt('check-suppress-persist');
        cBarrier.unhalt();
        clockMs += 5_000;
        cBot.emit('entityHurt', clientEntities[201], clientEntities[301]);
        assert.equal((await cRt.renderWorldView()).includes('正在交战中'), false, 'halt + unhalt 不得清除仍在期内的玩家喊停抑制');

        // P1 毫秒反射执行期间玩家喊停不得清空或打断 P1 避险退步
        cBot.emit('chat', 'Steve', '帮我打！');
        clientEntities[398] = { id: 398, name: 'creeper', type: 'mob', position: { x: 2.0, y: 64, z: 0 } };
        const reflexPromise = cRt.pumpReflexNow();
        cBot.emit('chat', 'Steve', '不要帮我打');
        await reflexPromise;
        assert.equal(cBot._calls.attack.some((a) => a.id === 398), false);
        assert.ok(
          cBot._calls.controlStates.some((c) => c.control === 'back' && c.state === true),
          'P1 苦力怕躲避反射期间收到喊停，不得打断 P1 撤步退避',
        );

        // 小写 playerLeft 也必须清理 #recentOwnerNonHostileDamageAt 去重表，避免同帧重连/后续受击被误杀
        delete clientEntities[398];
        cBot.emit('chat', 'Steve', '帮我打！');
        clockMs += 2_000;
        cBot._client.emit('damage_event', { entityId: 201, sourceCauseId: 0 });
        cBot.emit('playerLeft', { username: 'steve' });
        cBot.emit('entityHurt', clientEntities[201]);
        assert.ok(
          (await cRt.renderWorldView()).includes('正在交战中'),
          '小写 playerLeft 离服清理后，同毫秒内新 entityHurt 不应被旧非敌对 damage_event 去重吞掉',
        );
      } finally {
        cBot._disposeTimers();
        await cRt.dispose();
        await cConn.disconnect();
      }
    }
  });

  // ---- 5. 每日 Mode (accompany / standby / gather / forage) P2 自动自卫与协同护主插队 ----
  await test('5. accompany / standby / gather 与未改源码的 forage 自动P2自卫/协同护主、遇苦力怕/低血/喊停即撤，并无缝恢复原 Mode', async () => {
    const runner = new WorkerScriptRunner();
    const store = new BehaviorScriptStore({
      dataDir: join(tempRoot, 'p2-modes-store'),
      builtins: loadBuiltinBehaviors(),
      validator: runner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });

    // 5a. accompany 被僵尸近身受击（非苦力怕仍在 6 格内）-> 自动装盾切剑反击并保持 accompany 恢复
    {
      let zombieHp = 12;
      const entities = {
        201: { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 1, y: 64, z: 0 } },
        301: { id: 301, name: 'zombie', type: 'mob', position: { x: 3.0, y: 64, z: 0 } },
      };
      const bot = makeCombatMockBot({
        items: [
          { name: 'stone_sword', count: 1 },
          { name: 'shield', count: 1 },
        ],
        entities,
        onAttack: (target, ents) => {
          if (target?.id === 301) {
            zombieHp -= 6;
            if (zombieHp <= 0) delete ents[301];
          }
        },
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'AccompanyBot' } }, async () => bot);
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_acc',
        username: 'AccompanyBot',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_acc'),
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
        cerebellumBackend: null, // makeCombatMockBot pathfinder.setGoal 替身移动测试
      });
      try {
        await rt.replaceBehavior(
          'idle_5a_probe',
          `export const meta = { name: 'idle_5a_probe', description: 'idle 5a', params: {} };
           export async function run(api) { while (!api.aborted) { await api.actions.wait({ ms: 40 }); } return { ok: true }; }`,
        );
        rt.startLoops();
        await rt.setIdle('idle_5a_probe');
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_5a_probe');
        bot.emit('entityHurt', bot.entity, entities[301]);
        const countered = await waitFor(
          () =>
            bot._calls.attack.some((a) => a.id === 301) &&
            bot._calls.equip.some((e) => e.name === 'shield' && e.destination === 'off-hand') &&
            bot._calls.equip.some((e) => e.name === 'stone_sword' && e.destination === 'hand'),
          4000,
        );
        assert.equal(countered, true, 'Idle Slot 受非苦力怕近身袭击后应自动装盾切剑反击');
        assert.equal(bot._calls.attack.some((a) => a.id === 201), false, '绝不误击玩家');
        assert.equal(rt.getStatus().idleSlot?.name, 'idle_5a_probe', '战斗结束后必须保留 Idle Slot 挂载');
        const restoredAfter5a = await waitFor(
          () => !rt.getStatus().combatAssistActive && rt.getStatus().activeBehavior?.behaviorName === 'idle_5a_probe',
          4000,
        );
        assert.equal(restoredAfter5a, true, '自卫抢占结束后回空闲必须重新挂起 idle_5a_probe');
        await new Promise((r) => setTimeout(r, 220));
        assert.equal(rt.getStatus().activeBehavior?.behaviorName, 'idle_5a_probe');
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 5b. standby 下主人群怪围攻协同护主 + 跨冷却期后活体战斗遇苦力怕近身：立即向反方向退步且禁止对苦力怕举盾停顿 + 喊停即中止
    {
      let nowMs5b = 90_000;
      let zombieHp = 18;
      const entities = {
        201: { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 3.0, y: 64, z: 0 } },
        302: { id: 302, name: 'zombie', type: 'mob', position: { x: 4.0, y: 64, z: 0.5 } },
        303: { id: 303, name: 'zombie', type: 'mob', position: { x: 4.2, y: 64, z: -0.5 } },
      };
      const bot = makeCombatMockBot({
        items: [
          { name: 'iron_sword', count: 1 },
          { name: 'shield', count: 1 },
        ],
        entities,
        onAttack: (target) => {
          if (target?.id === 302 || target?.id === 303) {
            zombieHp -= 5;
          }
        },
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'StandbyBot' } }, async () => bot);
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_sb',
        username: 'StandbyBot',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_sb'),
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
        now: () => nowMs5b,
        cerebellumBackend: null, // makeCombatMockBot pathfinder.setGoal 替身移动测试
      });
      try {
        await rt.replaceBehavior(
          'idle_5b_probe',
          `export const meta = { name: 'idle_5b_probe', description: 'idle 5b', params: {} };
           export async function run(api) { while (!api.aborted) { await api.actions.wait({ ms: 40 }); } return { ok: true }; }`,
        );
        await rt.setIdle('idle_5b_probe');
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_5b_probe');
        // 触发 2 怪近距离围攻主人感知
        assert.equal(rt.getStatus().combatAssistActive, false, '进入协同作战前 combatAssistActive 应为 false');
        await rt.pollPerceptionNow();
        let sawCombatAssistActive = false;
        const assisted = await waitFor(() => {
          if (rt.getStatus().combatAssistActive) sawCombatAssistActive = true;
          return bot._calls.attack.some((a) => a.name === 'zombie');
        }, 4000);
        assert.equal(assisted, true, 'Idle Slot 感知 >=2 近身怪围攻主人后应自动协同护主迎击');
        assert.equal(sawCombatAssistActive, true, '协同护主进行中 getStatus().combatAssistActive 必须为 true');
        assert.ok(zombieHp < 18);

        // 主人喊停必须立即中止协同作战且不继续出刀
        const atkBeforeStop = bot._calls.attack.length;
        bot.emit('chat', 'Steve', '不要帮我打');
        const combatStopped = await waitFor(() => rt.getStatus().combatAssistActive === false, 1500);
        assert.equal(combatStopped, true, '玩家喊停后 combatAssistActive 必须立即归零');
        await new Promise((r) => setTimeout(r, 250));
        assert.equal(bot._calls.attack.length, atkBeforeStop, '玩家喊停后不得再出刀攻击');
        assert.equal(rt.getStatus().idleSlot?.name, 'idle_5b_probe');

        // 解除喊停并推过 2.5s 冷却窗口，放入 2m 东侧苦力怕：必须真实触发退避动作，向西撤离且近距苦力怕前不举盾停顿
        bot.emit('chat', 'Steve', '帮我打！');
        nowMs5b += 3_000;
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        bot._entities[399] = { id: 399, name: 'creeper', type: 'mob', position: { x: 2.0, y: 64, z: 0.5 } };
        const atkBeforeCreeper = bot._calls.attack.length;
        const activateBeforeCreeper = bot._calls.activateItem.length;
        const controlBeforeCreeper = bot._calls.controlStates.length;
        await rt.pollPerceptionNow();
        const backedAway = await waitFor(
          () =>
            bot._calls.controlStates.slice(controlBeforeCreeper).some((c) => c.control === 'back' && c.state === true) &&
            bot.entity.position.x < 0.2,
          2500,
        );
        assert.equal(backedAway, true, `跨过冷却遇苦力怕必须真实后撤离开 (x=${bot.entity.position.x})`);
        assert.equal(bot._calls.attack.some((a) => a.name === 'creeper'), false, '绝不攻击苦力怕');
        assert.equal(bot._calls.attack.length, atkBeforeCreeper, '苦力怕 6.5 格内必须撤步而不得继续挥刀');
        assert.equal(
          bot._calls.activateItem.length,
          activateBeforeCreeper,
          '近距苦力怕撤退禁止举盾停顿（须立刻撤步拉开距离）',
        );
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 5c & 5f. forage（未改 forage.js）受击抢占自卫 + 竞态测试 (stopBehavior / setMode / runBehavior / on-player-approach) + 连续协同预算封顶
    {
      let nowMs5c = 120_000;
      let zHp = 10;
      const entities = {
        305: { id: 305, name: 'zombie', type: 'mob', position: { x: 2.5, y: 64, z: 0 } },
      };
      const bot = makeCombatMockBot({
        items: [
          { name: 'stone_sword', count: 1 },
          { name: 'shield', count: 1 },
        ],
        entities,
        onAttack: (target, ents) => {
          if (target?.id === 305) {
            zHp -= 10;
            if (zHp <= 0) delete ents[305];
          }
        },
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'ForageBot' } }, async () => bot);
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_forage_p2',
        username: 'ForageBot',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_forage_p2'),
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
        now: () => nowMs5c,
        cerebellumBackend: null, // makeCombatMockBot pathfinder.setGoal 替身移动测试
      });
      try {
        await rt.replaceBehavior(
          'idle_5c_probe',
          `export const meta = { name: 'idle_5c_probe', description: 'idle 5c', params: {} };
           export async function run(api) { while (!api.aborted) { await api.actions.wait({ ms: 40 }); } return { ok: true }; }`,
        );
        await rt.setIdle('idle_5c_probe');
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_5c_probe');
        bot.emit('entityHurt', bot.entity, entities[305]);
        await rt.pollPerceptionNow();
        const forageCountered = await waitFor(
          () => bot._calls.attack.some((a) => a.id === 305),
          4000,
        );
        assert.equal(forageCountered, true, 'Idle Slot 应触发运行时有界自卫反击');
        const idleResumed = await waitFor(
          () => rt.getStatus().activeBehavior?.behaviorName === 'idle_5c_probe' && rt.getStatus().idleSlot?.name === 'idle_5c_probe',
          4000,
        );
        assert.equal(idleResumed, true, '自卫反击结束后回空闲必须重新挂起 idle_5c_probe');

        // 5f-1: Idle 被高血量敌怪抢占期间，stopBehavior 必须干净止战并回返 stopped=true
        nowMs5c += 3_000;
        bot._entities[201] = { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 2, y: 64, z: 0 } };
        bot._entities[306] = { id: 306, name: 'zombie', type: 'mob', position: { x: 3.0, y: 64, z: 0 } };
        bot._entities[307] = { id: 307, name: 'zombie', type: 'mob', position: { x: 3.2, y: 64, z: 0.4 } };
        await rt.pollPerceptionNow();
        await waitFor(() => bot._calls.attack.some((a) => a.id === 306 || a.id === 307), 3000);
        await rt.pumpReflexNow();
        const stopCombatRes = await rt.stopBehavior('manual-stop-combat');
        assert.equal(stopCombatRes.stopped, true, `抢占战斗中调用 stopBehavior 必须回报 stopped=true，实际=${JSON.stringify(stopCombatRes)}`);
        const atkSnapshotAfterStop = bot._calls.attack.length;
        await new Promise((r) => setTimeout(r, 200));
        assert.equal(bot._calls.attack.length, atkSnapshotAfterStop, 'stopBehavior 返回后战斗循环必须已彻底清理并停刀');

        // 5f-2: 抢占战斗中调用 runBehavior('look_around') 必须先完整收尾战斗再切入，绝无并发双执行
        nowMs5c += 3_000;
        await rt.setIdle('idle_5c_probe');
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_5c_probe');
        bot.emit('entityHurt', bot._entities[201], bot._entities[306]);
        await rt.pollPerceptionNow();
        await waitFor(
          () => rt.getStatus().combatAssistActive && bot._calls.attack.length > atkSnapshotAfterStop,
          3000,
        );
        const runLook = await rt.runBehavior('look_around', { pauseMs: 10, includeBlocks: false });
        assert.equal(runLook.ok, true, `runBehavior('look_around') 应成功收尾抢占战斗并切换，实际=${JSON.stringify(runLook)}`);
        const atkAfterSwitch = bot._calls.attack.length;
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(bot._calls.attack.length, atkAfterSwitch, '切为 look_around 前原有战斗抢占必须已被同步取消并等待收尾');
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === runLook.runId));

        // 5g. 主人持续被围攻但每次只达时间上限（不死不消退）的连续协同突发上限：连战 2 轮后须进入长退避而非无限 2.5s 循环
        nowMs5c += 20_000;
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        await rt.setIdle('idle_5c_probe');
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_5c_probe');
        bot._entities[201].position = { x: 2.5, y: 64, z: 0 };
        bot._entities[306].position = { x: 3.2, y: 64, z: 0 };
        bot._entities[307].position = { x: 3.4, y: 64, z: 0.4 };
        const roundTriggered = [];
        for (let round = 0; round < 3; round += 1) {
          const prevAtk = bot._calls.attack.length;
          await rt.pollPerceptionNow();
          const triggered = await waitFor(
            () =>
              round < 2
                ? bot._calls.attack.length > prevAtk
                : rt.getStatus().combatAssistActive ||
                  bot._calls.attack.length > prevAtk ||
                  rt.getStatus().activeBehavior?.behaviorName !== 'idle_5c_probe',
            round < 2 ? 3000 : 250,
          );
          roundTriggered.push(triggered);
          nowMs5c += 10_000;
          await waitFor(
            () => !rt.getStatus().combatAssistActive && rt.getStatus().activeBehavior?.behaviorName === 'idle_5c_probe',
            2500,
          );
          nowMs5c += 3_000; // 仅越过普通 2.5s 冷却，不足 15s 长退避
        }
        assert.deepEqual(
          roundTriggered,
          [true, true, false],
          `连续未清场协同前两轮应触发、第3轮在15s长退避期内应被阻断，实际=${JSON.stringify(roundTriggered)}`,
        );
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 5d & 5e. guard（双远程无盾、空手、单高威胁 warden）全部走 readiness 退避，且 gather 低血撤退+有血有武器反击后恢复
    {
      let nowMs5d = 180_000;
      const entities = {
        401: { id: 401, name: 'skeleton', type: 'mob', position: { x: 5.5, y: 64, z: 0 } },
        402: { id: 402, name: 'witch', type: 'mob', position: { x: 6.0, y: 64, z: 1 } },
      };
      const bot = makeCombatMockBot({
        items: [{ name: 'iron_sword', count: 1 }],
        entities,
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'GuardRetreatBot' } }, async () => bot);
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_guard_ret',
        username: 'GuardRetreatBot',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_guard_ret'),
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
        now: () => nowMs5d,
        cerebellumBackend: null, // makeCombatMockBot pathfinder.setGoal 替身移动测试
      });
      try {
        await rt.runBehavior('guard', { pollIntervalMs: 90, guardRadius: 12 });
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'guard');
        await new Promise((r) => setTimeout(r, 320));
        assert.equal(bot._calls.attack.length, 0, '双远程无盾触发 ranged_without_shield 红线时 guard 不得盲目强冲攻击');

        // 5e-1: 单高威胁 warden 时护卫亦须依战备结果后撤（不再只限 >=2 才撤退）
        delete bot._entities[401];
        delete bot._entities[402];
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        bot._entities[405] = { id: 405, name: 'warden', type: 'mob', position: { x: 4.0, y: 64, z: 0 } };
        const ctrlBeforeWarden = bot._calls.controlStates.length;
        const wardenRetreated = await waitFor(
          () =>
            bot._calls.controlStates.slice(ctrlBeforeWarden).some((c) => c.control === 'back' && c.state === true) &&
            bot.entity.position.x < 0.2,
          1500,
        );
        assert.equal(wardenRetreated, true, `guard 面对单高威胁 warden 必须真实撤步后退 (x=${bot.entity.position.x})`);
        assert.equal(bot._calls.attack.length, 0, 'guard 面对单高威胁 warden 必须撤步而非盲冲');

        // 5e-2: 空手 guard 面对普通僵尸必须撤步而非肉搏
        await rt.stopBehavior('reset-guard-5e2', { includeIdle: true });
        delete bot._entities[405];
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        bot._items.length = 0;
        for (let idx = 0; idx < bot._invSlots.length; idx += 1) bot._invSlots[idx] = null;
        bot.heldItem = null;
        const ctrlBeforeUnarmed = bot._calls.controlStates.length;
        bot._entities[406] = { id: 406, name: 'zombie', type: 'mob', position: { x: 3.0, y: 64, z: 0 } };
        await rt.runBehavior('guard', { pollIntervalMs: 90, guardRadius: 12 });
        const unarmedRetreated = await waitFor(
          () =>
            bot._calls.controlStates.slice(ctrlBeforeUnarmed).some((c) => c.control === 'back' && c.state === true) &&
            bot.entity.position.x < 0.2,
          2000,
        );
        assert.equal(unarmedRetreated, true, `空手 guard 触发 unarmed 红线必须真实撤步后退 (x=${bot.entity.position.x})`);
        assert.equal(bot._calls.attack.length, 0, '空手 guard 触发 unarmed 红线时不得近战强攻');

        // 挂载 Idle + 低血 (hp=5) 受击 -> 只退避不反击；切回高血装备武器 -> 反击并重挂 Idle；且 halt() < 100ms 急停无残留
        await rt.stopBehavior('reset-guard-before-idle-5d', { includeIdle: true });
        delete bot._entities[406];
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        bot._items.push({ name: 'stone_sword', count: 1, slot: 9 });
        bot._invSlots[9] = bot._items[0];
        bot.health = 5;
        await rt.replaceBehavior(
          'idle_5d_probe',
          `export const meta = { name: 'idle_5d_probe', description: 'idle 5d', params: {} };
           export async function run(api) { while (!api.aborted) { await api.actions.wait({ ms: 40 }); } return { ok: true }; }`,
        );
        await rt.setIdle('idle_5d_probe');
        assert.equal(
          await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_5d_probe', 2000),
          true,
        );
        bot._entities[403] = { id: 403, name: 'zombie', type: 'mob', position: { x: 2.5, y: 64, z: 0 } };
        bot.emit('entityHurt', bot.entity, bot._entities[403]);
        await new Promise((r) => setTimeout(r, 250));
        assert.equal(bot._calls.attack.length, 0, '低血量 (<=6) Idle 下遇敌受击应撤步而不应强打');
        await waitFor(
          () => rt.getStatus().state !== 'reflex-active' && rt.getStatus().activeBehavior?.behaviorName === 'idle_5d_probe',
          2000,
        );

        nowMs5d += 3_500;
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        bot.health = 20;
        bot.emit('entityHurt', bot.entity, bot._entities[403]);
        const idleCountered = await waitFor(() => bot._calls.attack.some((a) => a.id === 403), 3000);
        assert.equal(idleCountered, true, 'Idle 高血量有武器受击后应自动反击');
        assert.equal(rt.getStatus().idleSlot?.name, 'idle_5d_probe', '反击后必须保留 idle_5d_probe 挂载');

        const tHalt0 = Date.now();
        await rt.halt('mc17-stop');
        assert.ok(Date.now() - tHalt0 < 100);
        assert.equal(rt.getStatus().halted, true);
        assert.equal(rt.getStatus().idleSlot.name, null);
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }
  });

  // ---- 5h. R2 P0/P1 并发抢占、信号即时中断、RPC 并发锁、14m Boss、12-20m 无近敌退避与 bystander 止战回归 ----
  await test('5h. R2 并发竞态、P1 抢占信号中断、RPC 并发锁、14m Boss 与 0 命中长退避回归', async () => {
    const runner = new WorkerScriptRunner();
    const store = new BehaviorScriptStore({
      dataDir: join(tempRoot, 'r2-concurrency-store'),
      builtins: loadBuiltinBehaviors(),
      validator: runner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });

    // 5h-1 & 5h-3: accompany combatAssist 被 P1 flee-creeper 即时打断后不破坏后续 flee 状态；另验喊停触发 deactivateItem 与 clearControlStates
    {
      let nowMs5h1 = 220_000;
      const entities = {
        201: { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 1, y: 64, z: 0 } },
        501: { id: 501, name: 'zombie', type: 'mob', position: { x: 2.8, y: 64, z: 0 } },
      };
      const bot = makeCombatMockBot({
        items: [
          { name: 'stone_sword', count: 1 },
          { name: 'shield', count: 1 },
        ],
        entities,
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'PreemptBot' } }, async () => bot);
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_r2_preempt',
        username: 'PreemptBot',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_r2_preempt'),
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
        now: () => nowMs5h1,
      });
      try {
        await rt.replaceBehavior(
          'idle_5h1_probe',
          `export const meta = { name: 'idle_5h1_probe', description: 'idle 5h1', params: {} };
           export async function run(api) { while (!api.aborted) { await api.actions.wait({ ms: 40 }); } return { ok: true }; }`,
        );
        rt.startLoops();
        await rt.setIdle('idle_5h1_probe');
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_5h1_probe');

        // 触发 Idle Slot P2 自卫进入 combatAssist
        bot.emit('entityHurt', bot.entity, bot._entities[501]);
        await rt.pollPerceptionNow();
        const enteredAssist = await waitFor(
          () => rt.getStatus().combatAssistActive === true && bot._calls.attack.some((a) => a.id === 501),
          4000,
        );
        assert.equal(enteredAssist, true, 'Idle Slot 受击后应进入 combatAssistActive 并反击 501');

        // 5h-1: 战斗正进行中刷新近距苦力怕 -> P1 flee-creeper 必须立刻中断 combatAssist 並退步，事后无迟到 clearControlStates / 挥刀
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        bot._entities[599] = { id: 599, name: 'creeper', type: 'mob', position: { x: 1.8, y: 64, z: 0.5 } };
        const ctrlBeforeP1 = bot._calls.controlStates.length;
        await rt.pumpReflexNow();
        const backedOnCreeper = await waitFor(
          () =>
            bot._calls.controlStates.slice(ctrlBeforeP1).some((c) => c.control === 'back' && c.state === true) &&
            bot.entity.position.x < 0.2,
          1500,
        );
        assert.equal(backedOnCreeper, true, `P1 flee-creeper 抢占 combatAssist 后必须真实撤步 (x=${bot.entity.position.x})`);
        assert.equal(rt.getStatus().combatAssistActive, false, 'P1 抢占后 combatAssistActive 必须已收尾归 false');
        const atkAfterP1 = bot._calls.attack.length;
        const clearsAfterP1 = bot._calls.clearControlStates;
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(bot._calls.attack.length, atkAfterP1, 'P1 抢占收尾后不得有迟到的 combatAssist 出刀');
        assert.equal(bot._calls.clearControlStates, clearsAfterP1, 'P1 抢占收尾后不得有延迟 finally 清空 controlStates');

        // 5h-3: 清掉苦力怕并刷出远程 skeleton 触发举盾防御，举盾/交战期间玩家喊停必须立即触发 clearControlStates 与硬收盾 deactivateItem
        delete bot._entities[599];
        delete bot._entities[501];
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        bot._entities[502] = { id: 502, name: 'skeleton', type: 'mob', position: { x: 3.6, y: 64, z: 0 } };
        nowMs5h1 += 4_000;
        await rt.setIdle('idle_5h1_probe');
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_5h1_probe');
        const activatedBefore5h3 = bot._calls.activateItem.length;
        bot.emit('entityHurt', bot.entity, bot._entities[502]);
        await rt.pollPerceptionNow();
        const enteredShieldAssist = await waitFor(
          () => rt.getStatus().combatAssistActive === true && bot._calls.activateItem.length > activatedBefore5h3,
          4000,
        );
        assert.equal(enteredShieldAssist, true, '面对远程 skeleton 必须触发 combatAssist 与副手举盾 activateItem');
        const activatedSoFar = bot._calls.activateItem.length - activatedBefore5h3;
        assert.ok(activatedSoFar > 0, `必须已真实调用举盾 activateItem，实际=${activatedSoFar}`);
        const clearsBeforeTellOff = bot._calls.clearControlStates;
        const deactBeforeTellOff = bot._calls.deactivateItem;
        bot.emit('chat', 'Steve', '不要帮我打');
        const stoppedOnTellOff = await waitFor(() => rt.getStatus().combatAssistActive === false, 1000);
        assert.equal(stoppedOnTellOff, true, '玩家喊停后 combatAssist 应通过 AbortSignal 即时停止');
        assert.ok(
          bot._calls.clearControlStates > clearsBeforeTellOff,
          `喊停后应立即清空移动按键 (clears: ${clearsBeforeTellOff} -> ${bot._calls.clearControlStates})`,
        );
        assert.ok(
          bot._calls.deactivateItem > deactBeforeTellOff,
          `举盾期间喊停必须无条件释放副手举盾 (deactivateItem: ${deactBeforeTellOff} -> ${bot._calls.deactivateItem})`,
        );
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 5h-2, 5h-4, 5h-5 & 5h-6: forage 挂起窗口喊停竞态、14m Boss、12-20m 无近敌 noop+15s 退避、1 击杀后 8m bystander 止战
    {
      let nowMs5h2 = 260_000;
      let attackerHp = 10;
      const entities = {
        201: { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 2, y: 64, z: 0 } },
        511: { id: 511, name: 'zombie', type: 'mob', position: { x: 3.0, y: 64, z: 0 } },
        512: { id: 512, name: 'zombie', type: 'mob', position: { x: 3.2, y: 64, z: 0.4 } },
      };
      const bot = makeCombatMockBot({
        items: [
          { name: 'iron_sword', count: 1 },
          { name: 'shield', count: 1 },
        ],
        entities,
        onAttack: (target, ents) => {
          if (target?.id === 541) {
            attackerHp -= 10;
            if (attackerHp <= 0) delete ents[541];
          }
        },
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'ForageRaceBot' } }, async () => bot);
      await conn.connect();
      let holdForagePreemptStop = false;
      let notifyStopEntered = null;
      let releaseStopGate = null;
      const delayStopRunner = {
        start: (code, params, bridge, startOpts) => {
          const handle = runner.start(code, params, bridge, startOpts);
          const origStop = handle.stop.bind(handle);
          return {
            ...handle,
            stop: async (stopOpts) => {
              if (holdForagePreemptStop && stopOpts?.reason === 'preempted-by-combat-assist') {
                holdForagePreemptStop = false;
                notifyStopEntered?.();
                await new Promise((resolve) => {
                  releaseStopGate = resolve;
                });
              }
              return await origStop(stopOpts);
            },
          };
        },
      };
      const rt = new CharacterRuntime({
        entityId: 'ent_r2_race',
        username: 'ForageRaceBot',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_r2_race'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: delayStopRunner,
        scriptStore: store,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 10,
        now: () => nowMs5h2,
      });
      try {
        const repNoop = await store.replace(
          'ent_r2_race',
          'test_noop_assist',
          `export const meta = { name: 'test_noop_assist', description: 'invoke combatAssist', params: {} };
export async function run(api) {
  return await api.actions.combatAssist({ mode: 'forage' });
}`,
        );
        assert.equal(repNoop.ok, true);
        const repWarden = await store.replace(
          'ent_r2_race',
          'test_warden_assist',
          `export const meta = { name: 'test_warden_assist', description: 'invoke combatAssist accompany', params: {} };
export async function run(api) {
  return await api.actions.combatAssist({ mode: 'accompany' });
}`,
        );
        assert.equal(repWarden.ok, true);

        // 5h-2: Idle Slot 挂起异步窗口 (await prev.handle.stop()) 内收到玩家喊停 -> 必须重挂 Idle，绝不被搁浅
        await rt.replaceBehavior(
          'idle_5h2_probe',
          `export const meta = { name: 'idle_5h2_probe', description: 'idle 5h2', params: {} };
           export async function run(api) { while (!api.aborted) { await api.actions.wait({ ms: 40 }); } return { ok: true }; }`,
        );
        await rt.setIdle('idle_5h2_probe');
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_5h2_probe');
        assert.equal(rt.getStatus().combatAssistActive, false);
        let stopEnteredResolve = null;
        const stopEntered = new Promise((r) => {
          stopEnteredResolve = r;
        });
        notifyStopEntered = stopEnteredResolve;
        holdForagePreemptStop = true;
        const pollPromise = rt.pollPerceptionNow();
        await stopEntered;
        assert.equal(rt.getStatus().activeBehavior, null, '确已进入 suspendActiveForCombat 异步挂起窗口');
        bot.emit('chat', 'Steve', '不要帮我打');
        releaseStopGate?.();
        await pollPromise;
        const recoveredAfterWindowRace = await waitFor(
          () =>
            rt.getStatus().activeBehavior?.behaviorName === 'idle_5h2_probe' &&
            rt.getStatus().idleSlot?.name === 'idle_5h2_probe' &&
            rt.getStatus().combatAssistActive === false,
          2500,
        );
        assert.equal(recoveredAfterWindowRace, true, 'Idle 挂起窗口内玩家喊停后回空闲必须立即重挂 Idle，不得永久挂起');
        assert.equal(bot._calls.attack.length, 0, '窗口内喊停后不得继续出刀');

        // 恢复喊停抑制并确认 combatAssistActive 正常在 true <-> false 切换
        bot.emit('chat', 'Steve', '帮我打！');
        nowMs5h2 += 4_000;
        const pollPromise2 = rt.pollPerceptionNow();
        let sawActiveToggle = false;
        await waitFor(() => {
          if (rt.getStatus().combatAssistActive) sawActiveToggle = true;
          return sawActiveToggle;
        }, 3000);
        await pollPromise2;
        assert.equal(sawActiveToggle, true, '恢复后进入协同作战时 combatAssistActive 应为 true');
        await rt.stopBehavior('reset-after-toggle', { includeIdle: true });
        assert.equal(rt.getStatus().combatAssistActive, false);

        // 5h-4: 14m 外存在 warden 时，mc-world-view 呈现退避，combatAssist 正向返回 retreat，且 Idle 绝不迎击
        delete bot._entities[511];
        delete bot._entities[512];
        bot._state.x = 0;
        bot._state.z = 0;
        bot._entities[520] = { id: 520, name: 'warden', type: 'mob', position: { x: 14.0, y: 64, z: 0 } };
        bot._entities[521] = { id: 521, name: 'zombie', type: 'mob', position: { x: 2.5, y: 64, z: 0 } };
        const viewWarden = await rt.renderWorldView();
        const assessWarden = viewWarden.split('\n').find((l) => l.startsWith('- 生存态势评估：')) ?? '';
        assert.ok(
          assessWarden.includes('附近有高威胁敌对生物'),
          `14m warden 必须反映在 mc-world-view 态势感知中：${assessWarden}`,
        );
        assert.equal(assessWarden.includes('宜'), false, `态势评估不应包含策略说教：${assessWarden}`);
        nowMs5h2 += 20_000;
        bot.emit('entityHurt', bot._entities[201], bot._entities[521]);
        const wardenRun = await rt.runBehavior('test_warden_assist', {});
        assert.equal(wardenRun.ok, true, `runBehavior(test_warden_assist) 应成功，实际=${JSON.stringify(wardenRun)}`);
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === wardenRun.runId));
        const wardenOut = rt.getStatus().recentOutcomes.find((o) => o.runId === wardenRun.runId)?.output;
        assert.equal(wardenOut?.ok, true);
        assert.equal(wardenOut?.outcome, 'retreat', `14m warden 下 combatAssist 必须明确回报 outcome=retreat，实际=${JSON.stringify(wardenOut)}`);
        assert.equal(wardenOut?.attacksIssued, 0);
        assert.equal(wardenOut?.retreats, 1);

        nowMs5h2 += 4_000;
        await waitFor(() => rt.getStatus().state !== 'reflex-active', 1500);
        bot._state.x = 0;
        bot._state.z = 0;
        const atkBeforeWarden = bot._calls.attack.length;
        await rt.setIdle('idle_5h2_probe');
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_5h2_probe');
        bot.emit('entityHurt', bot.entity, bot._entities[521]);
        await rt.pollPerceptionNow();
        await new Promise((r) => setTimeout(r, 250));
        assert.equal(bot._calls.attack.length, atkBeforeWarden, '14m 外存在 warden 时不得盲目接战');

        // 5h-5: 12-20m owner_crowded（12m 内 0 敌怪）：api.actions.combatAssist 返回 noop；Idle 首轮后立刻进入 15s 长退避
        delete bot._entities[520];
        delete bot._entities[521];
        await waitFor(() => rt.getStatus().state !== 'reflex-active' && !rt.getStatus().combatAssistActive, 2500);
        bot._state.x = 0;
        bot._state.z = 0;
        bot._entities[201].position = { x: 15.0, y: 64, z: 0 };
        bot._entities[531] = { id: 531, name: 'zombie', type: 'mob', position: { x: 16.0, y: 64, z: 0 } };
        bot._entities[532] = { id: 532, name: 'zombie', type: 'mob', position: { x: 16.4, y: 64, z: 0.3 } };
        nowMs5h2 += 20_000;
        const noopRun = await rt.runBehavior('test_noop_assist', {});
        assert.equal(noopRun.ok, true, `runBehavior(test_noop_assist) 应成功，实际=${JSON.stringify(noopRun)}`);
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === noopRun.runId));
        const noopOutcome = rt.getStatus().recentOutcomes.find((o) => o.runId === noopRun.runId)?.output;
        assert.equal(noopOutcome?.ok, true);
        assert.equal(noopOutcome?.outcome, 'noop', `12m 外无近敌直接调用 combatAssist 应返回 noop，实际=${JSON.stringify(noopOutcome)}`);
        assert.equal(noopOutcome?.reason, 'no_threat_in_range');

        // 在 Idle Slot 下 3 轮仅隔 3s（>2.5s 冷却、<15s 长退避）探测：首轮 0 命中触发即挂起并置 15s 长退避，后两轮均不得再抢占 Idle
        nowMs5h2 += 20_000;
        await rt.setIdle('idle_5h2_probe');
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_5h2_probe');
        const preemptResults = [];
        for (let round = 0; round < 3; round += 1) {
          const prevRunId = rt.getStatus().activeBehavior?.runId ?? '';
          const prevOutcomeLen = rt.getStatus().recentOutcomes.length;
          await rt.pollPerceptionNow();
          await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_5h2_probe' && !rt.getStatus().combatAssistActive, 2000);
          await new Promise((r) => setTimeout(r, 40));
          const curRunId = rt.getStatus().activeBehavior?.runId ?? '';
          const curOutcomeLen = rt.getStatus().recentOutcomes.length;
          preemptResults.push(curRunId !== prevRunId || curOutcomeLen > prevOutcomeLen);
          nowMs5h2 += 3_000;
        }
        assert.deepEqual(
          preemptResults,
          [true, false, false],
          `12-20m 无近敌 0 命中收尾应立即进 15s 长退避，3 轮(+3s) 抢占应为 [true, false, false]，实际=${JSON.stringify(preemptResults)}`,
        );

        // 5h-6: 1 击杀原攻击者 zombie(541) 后，8m 外无主人交战的旁观 zombie(542) 绝不被连带攻击
        delete bot._entities[531];
        delete bot._entities[532];
        delete bot._entities[201];
        bot._state.x = 0;
        bot._state.z = 0;
        nowMs5h2 += 25_000;
        bot._entities[541] = { id: 541, name: 'zombie', type: 'mob', position: { x: 2.5, y: 64, z: 0 } };
        bot._entities[542] = { id: 542, name: 'zombie', type: 'mob', position: { x: 8.0, y: 64, z: 0 } };
        bot.emit('entityHurt', bot.entity, bot._entities[541]);
        await rt.pollPerceptionNow();
        const killed541 = await waitFor(() => bot._calls.attack.some((a) => a.id === 541), 3000);
        assert.equal(killed541, true, '1 击杀场景应先击毙原始攻击者 541');
        const idleResumed541 = await waitFor(
          () => rt.getStatus().activeBehavior?.behaviorName === 'idle_5h2_probe' && !rt.getStatus().combatAssistActive,
          3000,
        );
        assert.equal(idleResumed541, true, '击毙原攻击者后应 threat_cleared 并重挂 Idle');
        assert.equal(bot._calls.attack.some((a) => a.id === 542), false, '8m 外未参战旁观僵尸 542 绝不可被误击');
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 5h-7: WorkerScriptRunner RPC 超时后仍锁定 inFlightActions 至 Promise 落定（同 run(api) 闭包内验证释放）+ runTimeoutMs 立即中止 callSignal
    {
      const lockRunner = new WorkerScriptRunner({ defaultCallTimeoutMs: 60, maxInFlightActions: 1 });
      let firstCallSignalAborted = false;
      let secondCallReachedBridge = false;
      const makeTestBridge = (onMoveNear) => ({
        checkAllowed: () => ({ ok: true }),
        sense: {
          observe: async () => ({ entities: [] }),
          findPlayer: async () => ({ found: false }),
          findEntity: async () => ({ found: false }),
          findBlock: async () => ({ found: false }),
          vitals: async () => ({ health: 20, food: 20, position: { x: 0, y: 64, z: 0 } }),
        },
        actions: {
          moveNear: onMoveNear,
          follow: async () => ({ ok: true }),
          lookAt: async () => ({ ok: true }),
          stepBack: async () => ({ ok: true }),
          dig: async () => ({ ok: false }),
          place: async () => ({ ok: false }),
          equip: async () => ({ ok: false }),
          stopMove: async () => ({ ok: true }),
        },
      });

      let callIndex = 0;
      const slowOutcome = await lockRunner.start(
        `export const meta = { name: 'rpc_lock_test', description: 'rpc lock', params: {} };
export async function run(api) {
  let firstErr = '';
  let secondErr = '';
  try { await api.actions.moveNear({ position: { x: 1, y: 64, z: 0 } }); } catch (e) { firstErr = String(e?.message ?? e); }
  try { await api.actions.moveNear({ position: { x: 2, y: 64, z: 0 } }); } catch (e) { secondErr = String(e?.message ?? e); }
  await api.sleep(160);
  const thirdRes = await api.actions.moveNear({ position: { x: 3, y: 64, z: 0 } });
  return { ok: true, firstErr, secondErr, thirdRes };
}`,
        {},
        makeTestBridge((_args, signal) => {
          callIndex += 1;
          if (callIndex === 1) {
            signal?.addEventListener('abort', () => {
              firstCallSignalAborted = true;
            });
            return new Promise((resolve) => {
              setTimeout(() => resolve({ ok: true }), 140);
            });
          }
          if (callIndex === 2) {
            return { ok: true, outcome: 'success' };
          }
          secondCallReachedBridge = true;
          return { ok: true };
        }),
        { timeoutMs: 3000, callTimeoutMs: 60 },
      ).done;
      assert.equal(slowOutcome.status, 'completed');
      assert.match(slowOutcome.output?.firstErr ?? '', /timed out|60ms/i, '首次 RPC 应按 60ms 超时');
      assert.match(slowOutcome.output?.secondErr ?? '', /concurrency limit/i, '首次 Promise 未落定前重试必须被并发锁拒绝');
      assert.equal(secondCallReachedBridge, false, '并发锁命中时第二次调用不得进入桥接函数');
      assert.equal(firstCallSignalAborted, true, 'RPC 超时应立即触发首个调用的 AbortSignal');
      assert.equal(slowOutcome.output?.thirdRes?.ok, true, '同一 run(api) 闭包内在首个 Promise 落定后应释放并发锁放行第 3 次调用');
      assert.equal(slowOutcome.output?.thirdRes?.outcome, 'success');
      assert.equal(callIndex, 2, '第 2 次被锁拒未进入桥接，第 3 次在释放后进入桥接使总桥接调用恰好为 2');

      // runTimeoutMs 到期关闭端口前必须先中止仍在途的 callSignal
      let runTimerAbortObserved = false;
      let releaseHungCall = null;
      const tRun0 = Date.now();
      const timedOutRun = await lockRunner.start(
        `export const meta = { name: 'run_timeout_abort_test', description: 'run timeout', params: {} };
export async function run(api) { return await api.actions.moveNear({ position: { x: 4, y: 64, z: 0 } }); }`,
        {},
        makeTestBridge((_args, signal) => new Promise((resolve) => {
          releaseHungCall = resolve;
          signal?.addEventListener('abort', () => {
            runTimerAbortObserved = true;
          });
        })),
        { timeoutMs: 80, callTimeoutMs: 5000 },
      ).done;
      assert.equal(timedOutRun.status, 'timeout');
      assert.ok(Date.now() - tRun0 < 1000, 'runTimeoutMs 应在规定时间内超时收敛');
      assert.equal(runTimerAbortObserved, true, '脚本总超时关闭端口前必须立即中止所有在途桥接 callSignal');
      releaseHungCall?.({ ok: false });
      await new Promise((r) => setTimeout(r, 20));
    }

    // 5h-8: reflexIntervalMs > 0 周期反射下：日常 RPC combatAssist 不被 on-threat-nearby 误打断且不提前锁存 episode，战后即刻响应 P1
    {
      let z1Hp = 12;
      const entities = {
        201: { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 1, y: 64, z: 0 } },
      };
      const bot = makeCombatMockBot({
        items: [
          { name: 'stone_sword', count: 1 },
          { name: 'shield', count: 1 },
        ],
        entities,
        onAttack: async (target, ents) => {
          if (target?.id === 601) {
            await new Promise((r) => setTimeout(r, 60));
            z1Hp -= 6;
            if (z1Hp <= 0) delete ents[601];
          }
        },
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'ReflexTickBot' } }, async () => bot);
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_reflex_tick',
        username: 'ReflexTickBot',
        connection: conn,
        cerebellumBackend: null, // makeCombatMockBot pathfinder.setGoal 替身移动测试
        haltBarrier: new PerEntityHaltBarrier('ent_reflex_tick'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 16,
        hostileNearbyRadius: 8,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 35,
        damageCoalesceMs: 10,
        now: () => Date.now(),
      });
      try {
        await rt.replaceBehavior(
          'idle_5h8_probe',
          `export const meta = { name: 'idle_5h8_probe', description: 'idle 5h8', params: {} };
           export async function run(api) { while (!api.aborted) { await api.actions.wait({ ms: 40 }); } return { ok: true }; }`,
        );
        rt.startLoops();
        await rt.setIdle('idle_5h8_probe');
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_5h8_probe');

        // 主人受击激活 RPC combatAssist，期间经过多轮 35ms 周期反射不得误停 combatAssist
        bot._entities[601] = { id: 601, name: 'zombie', type: 'mob', position: { x: 2.6, y: 64, z: 0 } };
        bot.emit('entityHurt', bot._entities[201], bot._entities[601]);
        const killedZ1 = await waitFor(
          () => !bot._entities[601] && bot._calls.attack.filter((a) => a.id === 601).length >= 2,
          4000,
        );
        assert.equal(killedZ1, true, 'reflexIntervalMs=35ms 下 Idle Slot RPC combatAssist 必须打完两击击毙 601，不被 on-threat-nearby 打断');

        // 先确认上一轮 combatAssist 已收尾并重挂 Idle，再真实等待 2600ms 跨过 2500ms 冷却并推进 35ms 反射时钟
        const idleRestoredBefore603 = await waitFor(
          () => !rt.getStatus().combatAssistActive && rt.getStatus().activeBehavior?.behaviorName === 'idle_5h8_probe',
          2000,
        );
        assert.equal(idleRestoredBefore603, true, '击毙 601 后应退出 combatAssist 并重挂 idle_5h8_probe');
        await new Promise((r) => setTimeout(r, 2600));
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        bot._entities[201].position = { x: 9.5, y: 64, z: 0 };
        bot._entities[603] = { id: 603, name: 'zombie', type: 'mob', position: { x: 10.5, y: 64, z: 0 } };
        bot.emit('entityHurt', bot._entities[201], bot._entities[603]);
        const activeOn603 = await waitFor(
          () => rt.getStatus().combatAssistActive && bot._calls.attack.some((a) => a.id === 603),
          3500,
        );
        assert.equal(activeOn603, true, '第二波追击 603 进入 8m 内并执行攻击');
        await new Promise((r) => setTimeout(r, 110));
        assert.equal(
          rt.getStatus().reflexState.channels.find((c) => c.channelId === 'on-threat-nearby')?.episodeFired,
          false,
          'combatAssist 期间不得提前锁存 on-threat-nearby 的 episodeFired',
        );
        const ctrlBeforeStop603 = bot._calls.controlStates.length;
        await rt.stopBehavior('end-combat-check-p1', { includeIdle: true });
        const firedPostCombat = await waitFor(
          () =>
            rt.getStatus().reflexState.channels.find((c) => c.channelId === 'on-threat-nearby')?.episodeFired === true &&
            bot._calls.controlStates.slice(ctrlBeforeStop603).some((c) => c.control === 'back' && c.state === true),
          1500,
        );
        const chThreat = rt.getStatus().reflexState.channels.find((c) => c.channelId === 'on-threat-nearby');
        assert.equal(
          firedPostCombat,
          true,
          `combatAssist 期间未提前锁存 on-threat-nearby，停战后下轮周期泵必须立刻触发避险退步; ch=${JSON.stringify(chThreat)} pos=${JSON.stringify(bot.entity.position)} ctrls=${JSON.stringify(bot._calls.controlStates.slice(ctrlBeforeStop603))} state=${rt.getStatus().state}`,
        );
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 5h-9 & 5h-10: stopBehavior({ includeMode: false }) inspect 窗口不搁浅恢复 + interrupted 契约 + P1 抢占 0 命中不进 15s 退避 + followEntity/watchdog signal 中断
    {
      let nowMs5h9 = 340_000;
      let holdInspectResume = false;
      let notifyInspectEntered = null;
      let releaseInspectGate = null;
      const inspectRaceStore = {
        ...store,
        list: store.list.bind(store),
        inspect: async (eid, bname) => {
          const res = await store.inspect(eid, bname);
          if (holdInspectResume && bname === 'idle_5h9_probe') {
            holdInspectResume = false;
            notifyInspectEntered?.();
            await new Promise((resolve) => {
              releaseInspectGate = resolve;
            });
          }
          return res;
        },
      };
      const entities = {
        201: { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 8.2, y: 64, z: 0 } },
      };
      const bot = makeCombatMockBot({
        items: [
          { name: 'iron_sword', count: 1 },
          { name: 'shield', count: 1 },
        ],
        entities,
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'SeqLockBot' } }, async () => bot);
      await conn.connect();
      const actionRecords5h9 = [];
      const rt = new CharacterRuntime({
        entityId: 'ent_seq_lock',
        username: 'SeqLockBot',
        connection: conn,
        cerebellumBackend: null, // makeCombatMockBot pathfinder.setGoal 替身移动测试
        haltBarrier: new PerEntityHaltBarrier('ent_seq_lock'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: inspectRaceStore,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        stuckTimeoutMs: 200,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 10,
        now: () => nowMs5h9,
        onActionRecord: (rec) => actionRecords5h9.push(rec),
      });
      try {
        const repInt = await store.replace(
          'ent_seq_lock',
          'test_interrupted_assist',
          `export const meta = { name: 'test_interrupted_assist', description: 'interrupted contract', params: {} };
export async function run(api) {
  return await api.actions.combatAssist({ mode: 'accompany' });
}`,
        );
        assert.equal(repInt.ok, true);

        // 5h-9: task 结束触发 #rearmIdleSlotIfReady 处于 inspect 挂起窗口时，调用 stopBehavior({ includeIdle: false }) 不得搁浅 idle_5h9_probe
        await store.replace(
          'ent_seq_lock',
          'idle_5h9_probe',
          `export const meta = { name: 'idle_5h9_probe', description: 'idle 5h9', params: {} };
           export async function run(api) { while (!api.aborted) { await api.actions.wait({ ms: 40 }); } return { ok: true }; }`,
        );
        await rt.setIdle('idle_5h9_probe');
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_5h9_probe');
        let inspectEnteredResolve = null;
        const inspectEntered = new Promise((r) => {
          inspectEnteredResolve = r;
        });
        notifyInspectEntered = inspectEnteredResolve;
        holdInspectResume = true;
        const lookRun = await rt.runBehavior('look_around', { pauseMs: 10, includeBlocks: false });
        assert.equal(lookRun.ok, true);
        await inspectEntered;
        const nonIncludeStopPromise = rt.stopBehavior('unrelated-stop', { includeIdle: false });
        await new Promise((r) => setTimeout(r, 20));
        releaseInspectGate?.();
        const nonIncludeStop = await nonIncludeStopPromise;
        assert.equal(nonIncludeStop.stopped, false);
        const resumedIdle5h9 = await waitFor(
          () => rt.getStatus().activeBehavior?.behaviorName === 'idle_5h9_probe' && rt.getStatus().idleSlot?.name === 'idle_5h9_probe',
          2500,
        );
        assert.equal(resumedIdle5h9, true, 'includeIdle=false 停行为不得取消正在 inspect 重挂的 idle_5h9_probe');

        // 5h-10a: combatAssist 玩家喊停须对齐返回 ok: false, outcome: 'interrupted', reason: 'player_stop_combat'
        await rt.stopBehavior('clear-for-interrupted-test', { includeIdle: true });
        bot._entities[621] = { id: 621, name: 'zombie', type: 'mob', position: { x: 8.5, y: 64, z: 0 } };
        bot._entities[622] = { id: 622, name: 'zombie', type: 'mob', position: { x: 8.7, y: 64, z: 0.4 } };
        bot.emit('entityHurt', bot._entities[201], bot._entities[621]);
        const intRun = await rt.runBehavior('test_interrupted_assist', {});
        assert.equal(intRun.ok, true);
        await waitFor(() => rt.getStatus().combatAssistActive === true, 2000);
        bot.emit('chat', 'Steve', '不要帮我打');
        await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === intRun.runId), 2000);
        const intOut = rt.getStatus().recentOutcomes.find((o) => o.runId === intRun.runId)?.output;
        assert.equal(intOut?.ok, false, `玩家喊停中断 combatAssist 必须返回 ok=false，实际=${JSON.stringify(intOut)}`);
        assert.equal(intOut?.outcome, 'interrupted');
        assert.equal(intOut?.reason, 'player_stop_combat');

        // 5h-10b: 0 命中时被 P1 flee-creeper 外部中断不得锁进 15s 长退避，3.5s 后即可再次响应协同
        bot.emit('chat', 'Steve', '帮我打！');
        nowMs5h9 += 20_000;
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        await rt.setIdle('idle_5h9_probe');
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_5h9_probe');
        const atkBeforeZeroHit = bot._calls.attack.length;
        await rt.pollPerceptionNow();
        await waitFor(() => rt.getStatus().combatAssistActive === true, 2000);
        assert.equal(bot._calls.attack.length, atkBeforeZeroHit, 'P1 抢占前尚处于 0 命中追击阶段');
        bot._entities[699] = { id: 699, name: 'creeper', type: 'mob', position: { x: 1.8, y: 64, z: 0.5 } };
        await rt.pumpReflexNow();
        delete bot._entities[699];
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_5h9_probe' && !rt.getStatus().combatAssistActive, 2500);
        nowMs5h9 += 3_500;
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        const atkBeforeRetry = bot._calls.attack.length;
        await rt.pollPerceptionNow();
        const reEngagedAfterP1 = await waitFor(
          () => rt.getStatus().combatAssistActive || bot._calls.attack.length > atkBeforeRetry,
          2500,
        );
        assert.equal(reEngagedAfterP1, true, 'P1 外部中断导致的 0 命中退出不得锁进 15s 退避，3.5s 后应可恢复协同');
        await rt.stopBehavior('cleanup-5h10b', { includeIdle: true });

        // 5h-10c: followEntity ctx.signal 立即中止 pathfinder 与 fallback (inRange 200ms / stuck jump 150ms) 等待，且 watchdog recovery 可被 P1 即时中断不残留控制清零
        const followAc = new AbortController();
        const tFollow0 = Date.now();
        setTimeout(() => followAc.abort(), 30);
        const followRes = await followEntity(bot, (ref) => (ref === '201' ? bot._entities[201] : null))(
          { target: '201', distance: 2, continuous: true, timeoutMs: 5000 },
          {
            checkAlive: () => (followAc.signal.aborted ? { ok: false, reason: 'interrupted' } : { ok: true }),
            remainingMs: 5000,
            now: Date.now(),
            signal: followAc.signal,
          },
        );
        assert.ok(Date.now() - tFollow0 < 120, 'followEntity(pathfinder) 收到 ctx.signal 中止后应在 <120ms 内提前退出');
        assert.equal(followRes.outcome, 'interrupted');

        const noPfBot = makeCombatMockBot({
          entities: {
            201: { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 1.0, y: 64, z: 0 } },
          },
        });
        delete noPfBot.pathfinder;
        try {
          const inRangeAc = new AbortController();
          const tInRange0 = Date.now();
          setTimeout(() => inRangeAc.abort(), 30);
          const inRangeRes = await followEntity(noPfBot, (ref) => (ref === '201' ? noPfBot._entities[201] : null))(
            { target: '201', distance: 2, continuous: true, timeoutMs: 5000 },
            {
              checkAlive: () => (inRangeAc.signal.aborted ? { ok: false, reason: 'interrupted' } : { ok: true }),
              remainingMs: 5000,
              now: Date.now(),
              signal: inRangeAc.signal,
            },
          );
          assert.ok(Date.now() - tInRange0 < 120, 'followEntity fallback inRange(200ms) 收到 signal 后应在 <120ms 内退出');
          assert.equal(inRangeRes.outcome, 'interrupted');

          noPfBot._entities[201].position = { x: 8.0, y: 64, z: 0 };
          const stuckAc = new AbortController();
          let jumpObservedAt = null;
          let ctrlCountAtJump = 0;
          const safetyStuckTimer = setTimeout(() => stuckAc.abort(), 3000);
          noPfBot.setControlState = (control, st) => {
            noPfBot._calls.controlStates.push({ control, state: st });
            if (control === 'jump' && st === true && jumpObservedAt === null) {
              jumpObservedAt = Date.now();
              ctrlCountAtJump = noPfBot._calls.controlStates.length;
              setTimeout(() => stuckAc.abort(), 15);
            }
          };
          const stuckRes = await followEntity(noPfBot, (ref) => (ref === '201' ? noPfBot._entities[201] : null))(
            { target: '201', distance: 2, continuous: true, timeoutMs: 5000 },
            {
              checkAlive: () => (stuckAc.signal.aborted ? { ok: false, reason: 'interrupted' } : { ok: true }),
              remainingMs: 5000,
              now: Date.now(),
              signal: stuckAc.signal,
            },
          );
          clearTimeout(safetyStuckTimer);
          assert.notEqual(jumpObservedAt, null, 'followEntity fallback stuck 分支应实际进入 jump(150ms)');
          assert.ok(Date.now() - jumpObservedAt < 100, 'followEntity fallback stuck jump(150ms) 收到 signal 后应立即退出，不得继续 250ms 侧移');
          assert.equal(stuckRes.outcome, 'interrupted');
          assert.equal(
            noPfBot._calls.controlStates.slice(ctrlCountAtJump).some((c) => c.control === 'left' && c.state === true),
            false,
            'jump 中止后不得继续执行 left 侧移',
          );
        } finally {
          noPfBot._disposeTimers();
        }
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 5h-11, 5h-12 & 5h-13: 循环内/末轮外部中断返回 interrupted、Task 超时仍在途 RPC combatAssist 仍恢复 forage、非法 setMode/runBehavior 不破坏现役 combatAssist 且有效切换正确收盾
    {
      let nowMsR4 = 420_000;
      let attackHookMode = 'none';
      let attackEntered = false;
      let releaseAttackGate = null;
      let holdR4Inspect = false;
      let notifyR4Inspect = null;
      let releaseR4Inspect = null;
      const r4InspectStore = {
        ...store,
        list: store.list.bind(store),
        replace: store.replace.bind(store),
        reset: store.reset.bind(store),
        recordSuccess: store.recordSuccess.bind(store),
        recordFailure: store.recordFailure.bind(store),
        inspect: async (eid, bname) => {
          const res = await store.inspect(eid, bname);
          if (holdR4Inspect && bname === 'idle_5h13_probe') {
            holdR4Inspect = false;
            notifyR4Inspect?.();
            await new Promise((resolve) => {
              releaseR4Inspect = resolve;
            });
          }
          return res;
        },
      };
      const entities = {
        201: { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 2, y: 64, z: 0 } },
      };
      let rtR4 = null;
      const bot = makeCombatMockBot({
        items: [
          { name: 'iron_sword', count: 1 },
          { name: 'shield', count: 1 },
        ],
        entities,
        onAttack: async (target, ents) => {
          attackEntered = true;
          if (attackHookMode === 'gate' || attackHookMode === 'gate-keep-alive') {
            await new Promise((resolve) => {
              releaseAttackGate = resolve;
            });
            if (attackHookMode === 'gate' && target?.id !== undefined) {
              delete ents[target.id];
            }
          }
        },
      });
      const conn = new McConnection({ address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'R4RegBot' } }, async () => bot);
      await conn.connect();
      rtR4 = new CharacterRuntime({
        entityId: 'ent_r4_reg',
        username: 'R4RegBot',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_r4_reg'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: r4InspectStore,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 10,
        now: () => nowMsR4,
        cerebellumBackend: null, // makeCombatMockBot pathfinder.setGoal 替身移动测试
      });
      try {
        const repR4 = await store.replace(
          'ent_r4_reg',
          'test_r4_rpc_assist',
          `export const meta = { name: 'test_r4_rpc_assist', description: 'r4 rpc assist', params: {} };
export async function run(api) {
  return await api.actions.combatAssist({ mode: 'forage' });
}`,
        );
        assert.equal(repR4.ok, true);
        const repNoopR4 = await store.replace(
          'ent_r4_reg',
          'test_r4_noop',
          `export const meta = { name: 'test_r4_noop', description: 'r4 noop', params: {} };
export async function run() { return { ok: true }; }`,
        );
        assert.equal(repNoopR4.ok, true);

        // 5h-11a: attackHostile / postBlk / 末轮收尾期间被外部取消，必须返回 { ok: false, outcome: 'interrupted' }，不得跳过中断检查伪报 engaged/bounded_timeout
        attackHookMode = 'gate';
        attackEntered = false;
        releaseAttackGate = null;
        bot._entities[701] = { id: 701, name: 'zombie', type: 'mob', position: { x: 2.3, y: 64, z: 0 } };
        bot.emit('entityHurt', bot._entities[201], bot._entities[701]);
        const midAtkRun = await rtR4.runBehavior('test_r4_rpc_assist', {});
        assert.equal(midAtkRun.ok, true);
        assert.equal(await waitFor(() => attackEntered, 1500), true, '应进入出刀阶段');
        bot.emit('chat', 'Steve', '不要帮我打');
        releaseAttackGate?.();
        const midAtkRecorded = await waitFor(
          () => rtR4.getStatus().recentOutcomes.some((o) => o.runId === midAtkRun.runId),
          2000,
        );
        assert.equal(midAtkRecorded, true);
        const midAtkOut = rtR4.getStatus().recentOutcomes.find((o) => o.runId === midAtkRun.runId)?.output;
        assert.equal(midAtkOut?.ok, false, `出刀期间外部中断必须回报 ok=false，实际=${JSON.stringify(midAtkOut)}`);
        assert.equal(midAtkOut?.outcome, 'interrupted', `出刀期间外部中断必须回报 outcome=interrupted，实际=${JSON.stringify(midAtkOut)}`);
        assert.equal(midAtkOut?.reason, 'player_stop_combat');

        // 5h-11b: 对远程 skeleton 仅出刀未击杀后于 postBlk 窗口前中断 -> 跳过 postBlk 举盾并返回 interrupted；P2 forage 出刀期间遇 P1 抢占不锁进 15s 退避
        bot.emit('chat', 'Steve', '帮我打！');
        nowMsR4 += 4_000;
        attackHookMode = 'gate-keep-alive';
        attackEntered = false;
        releaseAttackGate = null;
        bot._entities[702] = { id: 702, name: 'skeleton', type: 'mob', position: { x: 2.6, y: 64, z: 0 } };
        bot.emit('entityHurt', bot._entities[201], bot._entities[702]);
        const postBlkRun = await rtR4.runBehavior('test_r4_rpc_assist', {});
        assert.equal(postBlkRun.ok, true);
        assert.equal(await waitFor(() => attackEntered, 1500), true);
        const actBeforePostBlkStop = bot._calls.activateItem.length;
        bot.emit('chat', 'Steve', '不要帮我打');
        releaseAttackGate?.();
        await waitFor(() => rtR4.getStatus().recentOutcomes.some((o) => o.runId === postBlkRun.runId), 2000);
        const postBlkOut = rtR4.getStatus().recentOutcomes.find((o) => o.runId === postBlkRun.runId)?.output;
        assert.equal(postBlkOut?.ok, false);
        assert.equal(postBlkOut?.outcome, 'interrupted');
        assert.equal(postBlkOut?.reason, 'player_stop_combat');
        assert.equal(bot._calls.activateItem.length, actBeforePostBlkStop, '出刀期间已中断时不得再执行 postBlk 举盾');
        delete bot._entities[702];

        bot.emit('chat', 'Steve', '帮我打！');
        nowMsR4 += 4_000;
        await store.replace(
          'ent_r4_reg',
          'idle_5h13_probe',
          `export const meta = { name: 'idle_5h13_probe', description: 'idle 5h13', params: {} };
           export async function run(api) { while (!api.aborted) { await api.actions.wait({ ms: 40 }); } return { ok: true }; }`,
        );
        await rtR4.setIdle('idle_5h13_probe');
        await waitFor(() => rtR4.getStatus().activeBehavior?.behaviorName === 'idle_5h13_probe');
        attackHookMode = 'gate-keep-alive';
        attackEntered = false;
        releaseAttackGate = null;
        bot._entities[703] = { id: 703, name: 'zombie', type: 'mob', position: { x: 2.3, y: 64, z: 0 } };
        bot.emit('entityHurt', bot._entities[201], bot._entities[703]);
        const pollP703 = rtR4.pollPerceptionNow();
        assert.equal(await waitFor(() => attackEntered, 1500), true);
        bot._entities[799] = { id: 799, name: 'creeper', type: 'mob', position: { x: 1.4, y: 64, z: 0 } };
        const reflexP799 = rtR4.pumpReflexNow();
        setTimeout(() => releaseAttackGate?.(), 15);
        await Promise.all([reflexP799, pollP703]);
        delete bot._entities[799];
        await waitFor(
          () =>
            rtR4.getStatus().state !== 'reflex-active' &&
            rtR4.getStatus().activeBehavior?.behaviorName === 'idle_5h13_probe' &&
            !rtR4.getStatus().combatAssistActive,
          2000,
        );
        attackHookMode = 'none';
        nowMsR4 += 3_500;
        bot._state.x = 0;
        bot._state.z = 0;
        const atkBeforeRetry703 = bot._calls.attack.length;
        await rtR4.pollPerceptionNow();
        assert.equal(
          await waitFor(() => bot._calls.attack.length > atkBeforeRetry703, 2000),
          true,
          '出刀后遇 P1 抢占不得锁进 15s 退避，3.5s 后应可继续协战',
        );
        delete bot._entities[703];
        await rtR4.stopBehavior('cleanup-5h11', { includeIdle: true });
        nowMsR4 += 4_000;
        bot._state.x = 0;
        bot._state.z = 0;

        // 5h-12: 专用短超时实例（behaviorTimeoutMs: 140）验证 Task 携带在途 RPC combatAssist 超时结束时，#onBehaviorFinished 与 stopBehavior({ includeMode: false }) 均不得误杀刚恢复的 forage
        {
          let nowMsTimeout = 430_000;
          let timeoutAttackEntered = false;
          let releaseTimeoutAttackGate = null;
          const timeoutEntities = {
            201: { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 2, y: 64, z: 0 } },
          };
          const timeoutBot = makeCombatMockBot({
            items: [
              { name: 'iron_sword', count: 1 },
              { name: 'shield', count: 1 },
            ],
            entities: timeoutEntities,
            onAttack: async (target, ents) => {
              timeoutAttackEntered = true;
              await new Promise((resolve) => {
                releaseTimeoutAttackGate = resolve;
              });
              if (target?.id !== undefined) {
                delete ents[target.id];
              }
            },
          });
          const timeoutConn = new McConnection(
            { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'RpcTimeoutBot' } },
            async () => timeoutBot,
          );
          await timeoutConn.connect();
          const actionRecordsTimeout = [];
          const rtTimeout = new CharacterRuntime({
            entityId: 'ent_r6_timeout',
            username: 'RpcTimeoutBot',
            connection: timeoutConn,
            haltBarrier: new PerEntityHaltBarrier('ent_r6_timeout'),
            reflexChannels: new McReflexChannels(),
            narrative: new McNarrativeTracker(),
            scriptRunner: runner,
            scriptStore: store,
            defaultViewDistance: 16,
            speechMinIntervalMs: 0,
            behaviorTimeoutMs: 140,
            defaultMode: null,
            perceptionIntervalMs: 0,
            reflexIntervalMs: 0,
            damageCoalesceMs: 10,
            now: () => nowMsTimeout,
            onActionRecord: (rec) => actionRecordsTimeout.push(rec),
            cerebellumBackend: null, // makeCombatMockBot pathfinder.setGoal 替身移动测试
          });
          try {
            const repTimeout = await store.replace(
              'ent_r6_timeout',
              'test_r6_timeout_rpc_assist',
              `export const meta = { name: 'test_r6_timeout_rpc_assist', description: 'r6 timeout rpc assist', params: {} };
export async function run(api) {
  return await api.actions.combatAssist({ mode: 'forage' });
}`,
            );
            assert.equal(repTimeout.ok, true);

            // 5h-12a: Task 超时时 T1.2 signal 守卫立即中止阻塞在途的 attackHostileEntity 并释放 combatAssist，#onBehaviorFinished 自动重挂 Idle
            await store.replace(
              'ent_r6_timeout',
              'idle_5h12_probe',
              `export const meta = { name: 'idle_5h12_probe', description: 'idle 5h12', params: {} };
               export async function run(api) { while (!api.aborted) { await api.actions.wait({ ms: 40 }); } return { ok: true }; }`,
            );
            timeoutBot._entities[801] = { id: 801, name: 'zombie', type: 'mob', position: { x: 2.3, y: 64, z: 0 } };
            timeoutBot.emit('entityHurt', timeoutBot._entities[201], timeoutBot._entities[801]);
            await rtTimeout.setIdle('idle_5h12_probe');
            await waitFor(() => rtTimeout.getStatus().activeBehavior?.behaviorName === 'idle_5h12_probe');
            const timeoutRun = await rtTimeout.runBehavior('test_r6_timeout_rpc_assist', {});
            assert.equal(timeoutRun.ok, true);
            assert.equal(await waitFor(() => timeoutAttackEntered, 1500), true);
            const timedOutObserved = await waitFor(
              () => rtTimeout.getStatus().recentOutcomes.some((o) => o.runId === timeoutRun.runId && o.status === 'timeout'),
              2000,
            );
            assert.equal(timedOutObserved, true, '140ms 到期后 Task 应以 timeout 结束');
            const idleResumedAfterRpcTimeout = await waitFor(
              () =>
                rtTimeout.getStatus().combatAssistActive === false &&
                rtTimeout.getStatus().activeBehavior?.behaviorName === 'idle_5h12_probe' &&
                rtTimeout.getStatus().idleSlot?.name === 'idle_5h12_probe',
              2500,
            );
            assert.equal(idleResumedAfterRpcTimeout, true, 'Task 超时经信号中止在途攻击后必须自动释放 combatAssist 并重挂 Idle');
            releaseTimeoutAttackGate?.();

            // 5h-12b (R6 #3): Task 超时记账 failed 且在 activeBehavior 为 null、Idle 挂起进入 combatAssist 窗口内调用 stopBehavior({ includeIdle: false }) 不得误杀刚重挂的 idle_5h12_probe
            nowMsTimeout += 4_000;
            timeoutAttackEntered = false;
            releaseTimeoutAttackGate = null;
            await rtTimeout.setIdle(null);
            timeoutBot._entities[802] = { id: 802, name: 'zombie', type: 'mob', position: { x: 2.3, y: 64, z: 0 } };
            timeoutBot.emit('entityHurt', timeoutBot._entities[201], timeoutBot._entities[802]);
            await rtTimeout.setIdle('idle_5h12_probe');
            await waitFor(() => rtTimeout.getStatus().activeBehavior?.behaviorName === 'idle_5h12_probe');
            const actionCountBeforeRun2 = actionRecordsTimeout.length;
            const timeoutRun2 = await rtTimeout.runBehavior('test_r6_timeout_rpc_assist', {});
            assert.equal(timeoutRun2.ok, true);
            assert.equal(await waitFor(() => timeoutAttackEntered, 1500), true);
            const timedOutObserved2 = await waitFor(
              () =>
                rtTimeout.getStatus().recentOutcomes.some((o) => o.runId === timeoutRun2.runId && o.status === 'timeout') &&
                actionRecordsTimeout.slice(actionCountBeforeRun2).some((r) => r.activityName === 'test_r6_timeout_rpc_assist' && r.outcome === 'failed') &&
                rtTimeout.getStatus().combatAssistActive === false &&
                rtTimeout.getStatus().activeBehavior?.behaviorName === 'idle_5h12_probe',
              2000,
            );
            assert.equal(timedOutObserved2, true);
            releaseTimeoutAttackGate?.();

            nowMsTimeout += 4_000;
            timeoutAttackEntered = false;
            releaseTimeoutAttackGate = null;
            timeoutBot._entities[803] = { id: 803, name: 'zombie', type: 'mob', position: { x: 2.3, y: 64, z: 0 } };
            timeoutBot.emit('entityHurt', timeoutBot._entities[201], timeoutBot._entities[803]);
            const pollCombatWindow = rtTimeout.pollPerceptionNow();
            assert.equal(
              await waitFor(
                () => timeoutAttackEntered && rtTimeout.getStatus().activeBehavior === null && rtTimeout.getStatus().combatAssistActive === true,
                2000,
              ),
              true,
              'Idle 挂起进入 combatAssist 期间 activeBehavior 应为 null 且 combatAssistActive 为 true',
            );
            const stopInWindowPromise = rtTimeout.stopBehavior('stop-during-rpc-resume-window', { includeIdle: false });
            await new Promise((r) => setTimeout(r, 20));
            releaseTimeoutAttackGate?.();
            const [stopInWindowRes] = await Promise.all([stopInWindowPromise, pollCombatWindow]);
            assert.equal(stopInWindowRes.stopped, true, '窗口内 stopBehavior 应停止在途 combatAssist');
            assert.equal(stopInWindowRes.behaviorName, 'combatAssist');
            assert.equal(stopInWindowRes.rearmedIdle, 'idle_5h12_probe', '窗口内 stopBehavior 不得误杀刚重挂的 idle_5h12_probe');
            assert.equal(rtTimeout.getStatus().combatAssistActive, false);
            assert.equal(rtTimeout.getStatus().activeBehavior?.behaviorName, 'idle_5h12_probe', 'idle_5h12_probe 必须保持运行');
            assert.equal(rtTimeout.getStatus().idleSlot?.name, 'idle_5h12_probe');
          } finally {
            releaseTimeoutAttackGate?.();
            timeoutBot._disposeTimers();
            await Promise.race([
              rtTimeout.dispose(),
              new Promise((_, rej) => setTimeout(() => rej(new Error('rtTimeout.dispose() timed out')), 2000)),
            ]);
            await timeoutConn.disconnect();
          }
        }

        // 5h-13a: Idle 抢占 active combatAssist 期间，非法/不存在 setIdle / runBehavior 不得取消 combatAssist，且有效 runBehavior('look_around') 即使 #activeBehavior===null 也必须收盾并清除 combatAssist
        nowMsR4 += 4_000;
        attackHookMode = 'gate';
        attackEntered = false;
        releaseAttackGate = null;
        await rtR4.setIdle('idle_5h13_probe');
        await waitFor(() => rtR4.getStatus().activeBehavior?.behaviorName === 'idle_5h13_probe');
        bot._entities[901] = { id: 901, name: 'skeleton', type: 'mob', position: { x: 2.8, y: 64, z: 0 } };
        bot.emit('entityHurt', bot._entities[201], bot._entities[901]);
        const pollP901 = rtR4.pollPerceptionNow();
        assert.equal(
          await waitFor(
            () => attackEntered && rtR4.getStatus().combatAssistActive === true && rtR4.getStatus().activeBehavior === null,
            2500,
          ),
          true,
          'Idle 抢占进战期间应让位且 combatAssistActive=true',
        );

        const badIdle1 = await rtR4.setIdle('nonexistent_idle');
        assert.equal(badIdle1.ok, false);
        assert.equal(badIdle1.reason, 'behavior-not-found');
        const badIdle2 = await rtR4.setIdle('bad name!');
        assert.equal(badIdle2.ok, false);
        assert.equal(badIdle2.reason, 'invalid-behavior-name');
        const badTask1 = await rtR4.runBehavior('nonexistent_task');
        assert.equal(badTask1.ok, false);
        assert.equal(badTask1.reason, 'behavior-not-found');
        const badTask2 = await rtR4.runBehavior('bad name!');
        assert.equal(badTask2.ok, false);
        assert.equal(badTask2.reason, 'invalid-behavior-name');
        assert.equal(rtR4.getStatus().combatAssistActive, true, '失败的 setIdle/runBehavior 不得提前取消现役 combatAssist');

        const deactBeforeRun = bot._calls.deactivateItem;
        const switchTaskPromise = rtR4.runBehavior('look_around', { pauseMs: 10, includeBlocks: false });
        assert.equal(
          await waitFor(() => bot._calls.deactivateItem > deactBeforeRun, 2000),
          true,
          `activeBehavior 为 null 时 runBehavior 取消 combatAssist 也必须立即调用 deactivateItem 收盾`,
        );
        releaseAttackGate?.();
        const [switchTaskRes] = await Promise.race([
          Promise.all([switchTaskPromise, pollP901]),
          new Promise((_, rej) =>
            setTimeout(() => rej(new Error(`5h-13a switchTaskPromise timeout: combatAssist=${rtR4.getStatus().combatAssistActive} active=${rtR4.getStatus().activeBehavior?.behaviorName}`)), 2500),
          ),
        ]);
        assert.equal(switchTaskRes.ok, true);
        assert.equal(rtR4.getStatus().combatAssistActive, false);

        // 5h-13b: runBehavior 外部取消 combatAssist 不得锁死 #combatAssistStopRequested，后续重挂 Idle 遇到主人交战仍可自动协战；且 stopBehavior({ includeIdle: true }) 同样收盾；无战事 stopBehavior({ includeIdle: false }) 不误清最近受伤/交战记忆
        nowMsR4 += 4_000;
        attackHookMode = 'gate';
        attackEntered = false;
        releaseAttackGate = null;
        await rtR4.setIdle('idle_5h13_probe');
        await waitFor(() => rtR4.getStatus().activeBehavior?.behaviorName === 'idle_5h13_probe');
        bot._entities[902] = { id: 902, name: 'skeleton', type: 'mob', position: { x: 2.8, y: 64, z: 0 } };
        bot.emit('entityHurt', bot._entities[201], bot._entities[902]);
        const pollP902 = rtR4.pollPerceptionNow();
        assert.equal(
          await waitFor(() => attackEntered && rtR4.getStatus().combatAssistActive === true, 2500),
          true,
          'runBehavior 外部中断后，不得锁死主动协同作战开关',
        );
        const deactBeforeIdle = bot._calls.deactivateItem;
        const stopCombatPromise = rtR4.stopBehavior('clear-combat', { includeIdle: true });
        assert.equal(
          await waitFor(() => bot._calls.deactivateItem > deactBeforeIdle, 2000),
          true,
          'stopBehavior 取消 combatAssist 必须收盾',
        );
        releaseAttackGate?.();
        const [stopCombatRes2] = await Promise.race([
          Promise.all([stopCombatPromise, pollP902]),
          new Promise((_, rej) =>
            setTimeout(() => rej(new Error(`5h-13b stopCombatPromise timeout: combatAssist=${rtR4.getStatus().combatAssistActive} active=${rtR4.getStatus().activeBehavior?.behaviorName}`)), 2500),
          ),
        ]);
        assert.equal(stopCombatRes2.stopped, true);

        // 5h-13c: stopBehavior({ includeIdle: false }) 在无 combatAssist 且仅待重挂 Idle 时，不得误清新鲜触发的 ownerCombatState
        nowMsR4 += 4_000;
        attackHookMode = 'none';
        bot._state.x = 0;
        bot._state.z = 0;
        bot._entities[201].position = { x: 4.0, y: 64, z: 0 };
        bot._entities[903] = { id: 903, name: 'zombie', type: 'mob', position: { x: 4.5, y: 64, z: 0 } };
        await rtR4.setIdle('idle_5h13_probe');
        await waitFor(() => rtR4.getStatus().activeBehavior?.behaviorName === 'idle_5h13_probe');
        let r4InspectEnteredFlag = false;
        notifyR4Inspect = () => {
          r4InspectEnteredFlag = true;
        };
        holdR4Inspect = true;
        const noopRun = await rtR4.runBehavior('test_r4_noop', {});
        assert.equal(noopRun.ok, true, `runBehavior(test_r4_noop) 应成功，实际=${JSON.stringify(noopRun)}`);
        const enteredR4Inspect = await waitFor(() => r4InspectEnteredFlag, 2500);
        assert.equal(
          enteredR4Inspect,
          true,
          `确已进入 idle_5h13_probe 重挂的 inspect 窗口: active=${rtR4.getStatus().activeBehavior?.behaviorName} idle=${rtR4.getStatus().idleSlot?.name} combat=${rtR4.getStatus().combatAssistActive}`,
        );
        assert.equal(rtR4.getStatus().activeBehavior, null, '进入 inspect 挂起窗口时 activeBehavior 应为 null');
        assert.equal(rtR4.getStatus().combatAssistActive, false);
        const atkBeforeBenignStop903 = bot._calls.attack.length;
        bot.emit('entityHurt', bot._entities[201], bot._entities[903]);
        const benignStopPromise = rtR4.stopBehavior('manual-noop-stop', { includeIdle: false });
        await new Promise((r) => setTimeout(r, 15));
        releaseR4Inspect?.();
        const benignStopRes = await benignStopPromise;
        assert.equal(benignStopRes.stopped, false);
        await waitFor(() => rtR4.getStatus().activeBehavior?.behaviorName === 'idle_5h13_probe', 1500);
        await rtR4.pollPerceptionNow();
        const engagedAfterBenignStop = await waitFor(() => bot._calls.attack.length > atkBeforeBenignStop903, 2500);
        assert.equal(engagedAfterBenignStop, true, '无 combatAssist 时的 stopBehavior 不得误清新鲜 ownerCombatState');
      } finally {
        attackHookMode = 'none';
        releaseAttackGate?.();
        releaseR4Inspect?.();
        bot._disposeTimers();
        await Promise.race([
          rtR4.dispose(),
          new Promise((_, rej) => setTimeout(() => rej(new Error('rtR4.dispose() timed out')), 2000)),
        ]);
        await conn.disconnect();
      }
    }

    // 5h-14 (R6 #1 & #2): invalidated 目标消失重选/无其余敌怪退出不触发 15s 退避 + 第 12 轮 waitAbortable 外部中断返回 interrupted
    {
      let nowMsCc = 500_000;
      let vanishHandleOnEquip = null;
      let iter12KeepAlive = false;
      let atkCountCc = 0;
      let onAttack12Callback = null;
      const entitiesCc = {
        201: { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 2, y: 64, z: 0 } },
        1001: { id: 1001, name: 'zombie', type: 'mob', position: { x: 2.3, y: 64, z: 0 } },
        1002: { id: 1002, name: 'zombie', type: 'mob', position: { x: 2.6, y: 64, z: 0 } },
      };
      const botCc = makeCombatMockBot({
        items: [
          { name: 'iron_sword', count: 1 },
          { name: 'shield', count: 1 },
        ],
        entities: entitiesCc,
        onAttack: async (target, ents) => {
          atkCountCc += 1;
          onAttack12Callback?.(atkCountCc, target, ents);
          if (!iter12KeepAlive && target?.id !== undefined) {
            delete ents[target.id];
          }
        },
      });
      const origEquipCc = botCc.equip.bind(botCc);
      botCc.equip = async (item, dest = 'hand') => {
        await origEquipCc(item, dest);
        if (vanishHandleOnEquip !== null && dest === 'hand') {
          delete botCc._entities[vanishHandleOnEquip];
          vanishHandleOnEquip = null;
        }
      };
      const adaptedCc = adaptMineflayerBot(botCc);
      const supervisorCc = new McSupervisor({ now: () => nowMsCc });
      const cc = new CombatCoordinator({
        entityId: 'ent_cc_r6',
        now: () => nowMsCc,
        supervisor: supervisorCc,
        getAutonomyAnchor: () => null,
        guardRadiusOrBlock: () => null,
        getBotRaw: () => botCc,
        getAdaptedBot: () => adaptedCc,
        getScopedBot: () => adaptedCc,
        isOperational: () => true,
        isReflexActive: () => false,
        isWatchdogRecovering: () => false,
        getWatchdogRecoveryEpoch: () => 0,
        isUserAccount: (n) => n === 'Steve',
        isSelfSpeaker: (n) => n === botCc.username,
        locateOwnerPlayer: () => {
          const p = botCc._entities[201];
          if (!p) return null;
          const d = Math.hypot(p.position.x - botCc.entity.position.x, p.position.y - botCc.entity.position.y, p.position.z - botCc.entity.position.z);
          return { handle: '201', name: 'Steve', position: { ...p.position }, distance: d };
        },
        selfPosition: () => ({ ...botCc.entity.position }),
        resolveEntityPosition: (h) => {
          const e = botCc._entities[h];
          return e ? { ...e.position } : null;
        },
        resolveEntityByHandleOrName: (ref) => botCc._entities[ref] ?? null,
        withHandAction: (fn) => fn(),
        trackMoveOp: (fn) => fn(),
        executeGuardedStepBack: async () => ({ outcome: 'success' }),
        stopBotMovement: () => botCc.clearControlStates(),
        safeDeactivateItem: () => botCc.deactivateItem(),
        getActiveActivityName: () => 'gather',
        isForageActiveMode: () => false,
        getModeGeneration: () => 1,
        enqueueBehaviorOp: async (fn) => {
          await fn();
        },
        suspendForageForCombat: async () => -1,
        resumeSuspendedForageAfterCombat: () => {},
        publishStateNow: () => {},
        emitActionRecord: () => {},
        emitMilestone: () => {},
        reportIsolatedError: (err) => {
          throw err;
        },
      });
      const makePrimCtxCc = (budgetMs, callSignal) => ({
        entityId: 'ent_cc_r6',
        remainingMs: budgetMs,
        now: nowMsCc,
        resolveEntityPosition: (h) => {
          const e = botCc._entities[h];
          return e ? { ...e.position } : null;
        },
        checkAlive: () => (callSignal?.aborted ? { ok: false, reason: 'stop-behavior' } : { ok: true }),
        ...(callSignal !== undefined ? { signal: callSignal } : {}),
      });

      try {
        // 5h-14a: 首目标 1001 在 equip 后离开视野返回 invalidated，场内仍有 1002 -> 不中止，切目标击杀 1002
        vanishHandleOnEquip = '1001';
        cc.handleOwnerEntityHurt(botCc._entities[201], botCc._entities[1001], nowMsCc);
        const res14a = await cc.runCombatAssistLoop({
          getBot: () => adaptedCc,
          checkAllowed: () => ({ ok: true }),
          makePrimCtx: makePrimCtxCc,
          maxDurationMs: 5000,
        });
        assert.equal(res14a.ok, true, `invalidated 后有其余敌怪应继续接战，实际=${JSON.stringify(res14a)}`);
        assert.equal(res14a.outcome, 'engaged');
        assert.equal(botCc._calls.attack.some((a) => a.id === 1002), true, '应重选并命中剩余敌怪 1002');

        // 5h-14b: 目标 1003 离开视野返回 invalidated 且无其余敌怪 -> 自然走 threat_cleared / noop，且不触发 15s 退避
        nowMsCc += 4_000;
        await botCc.unequip('hand');
        await botCc.unequip('off-hand');
        botCc._entities[1003] = { id: 1003, name: 'zombie', type: 'mob', position: { x: 2.3, y: 64, z: 0 } };
        vanishHandleOnEquip = '1003';
        cc.handleOwnerEntityHurt(botCc._entities[201], botCc._entities[1003], nowMsCc);
        const res14b = await cc.runCombatAssistLoop({
          getBot: () => adaptedCc,
          checkAllowed: () => ({ ok: true }),
          makePrimCtx: makePrimCtxCc,
          maxDurationMs: 5000,
        });
        assert.equal(res14b.ok, true);
        assert.equal(res14b.outcome, 'noop', `invalidated 无其余敌怪应走 threat_cleared -> noop，实际=${JSON.stringify(res14b)}`);
        assert.equal(res14b.reason, 'no_threat_in_range');

        nowMsCc += 3_000; // 越过 2.5s 普通冷却但远小于 15s 退避；使用不重置 #coCombatBackoffUntilMs 的 handleOwnerSwingArm 验证确未锁入 15s 退避
        botCc._entities[1004] = { id: 1004, name: 'zombie', type: 'mob', position: { x: 2.3, y: 64, z: 0 } };
        cc.handleOwnerSwingArm(botCc._entities[201], nowMsCc);
        assert.equal(cc.shouldTriggerCombatInterjection(), true, 'invalidated 离视不得锁入 15s 长退避');
        const res14bRetry = await cc.runCombatAssistLoop({
          getBot: () => adaptedCc,
          checkAllowed: () => ({ ok: true }),
          makePrimCtx: makePrimCtxCc,
          maxDurationMs: 5000,
        });
        assert.equal(res14bRetry.outcome, 'engaged');
        assert.equal(botCc._calls.attack.some((a) => a.id === 1004), true);

        // 5h-14c: 第 12 轮 (iter===11) waitAbortable 等待期内收到外部中断 -> 返回 { ok: false, outcome: 'interrupted' }
        nowMsCc += 4_000;
        iter12KeepAlive = true;
        atkCountCc = 0;
        const abort12 = new AbortController();
        const start12Ms = nowMsCc;
        onAttack12Callback = (count) => {
          if (count === 1) {
            nowMsCc = start12Ms + 480; // deadline = start12Ms + 500 => iters 0..10 sleepMs=20ms
          } else if (count === 12) {
            nowMsCc = start12Ms + 100; // 第 12 轮进入 240ms waitAbortable 窗口
            setTimeout(() => abort12.abort(new Error('stop-behavior')), 15);
          }
        };
        botCc._entities[1005] = { id: 1005, name: 'zombie', type: 'mob', position: { x: 2.3, y: 64, z: 0 } };
        cc.handleOwnerEntityHurt(botCc._entities[201], botCc._entities[1005], nowMsCc);
        const res14c = await cc.runCombatAssistLoop({
          getBot: () => adaptedCc,
          checkAllowed: () => (abort12.signal.aborted ? { ok: false, reason: 'stop-behavior' } : { ok: true }),
          makePrimCtx: makePrimCtxCc,
          callSignal: abort12.signal,
          maxDurationMs: 500,
        });
        assert.equal(res14c.ok, false, `第 12 轮 waitAbortable 中断不得伪报 ok=true，实际=${JSON.stringify(res14c)}`);
        assert.equal(res14c.outcome, 'interrupted', `第 12 轮 waitAbortable 中断必须回报 interrupted，实际=${JSON.stringify(res14c)}`);
        assert.equal(res14c.attacksIssued, 12);
      } finally {
        botCc._disposeTimers();
      }
    }

    // 5h-15 (R6 #4): 短 stuckTimeoutMs 下持续 Mode RPC 跑 combatAssist 期间看门狗暂停，不得误杀 mode-stuck
    {
      let nowMsWd = 540_000;
      let wdAttackEntered = false;
      let releaseWdAttackGate = null;
      let wdVanishHandle = null;
      let wdEquipEntered = false;
      let releaseWdEquipGate = null;
      let holdWdLook = false;
      let wdLookEntered = false;
      let releaseWdLookGate = null;
      let watchWdBackSlice = false;
      let wdBackSliceEntered = false;
      const wdRecords = [];
      const wdEntities = {
        201: { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 2, y: 64, z: 0 } },
      };
      const wdBot = makeCombatMockBot({
        items: [
          { name: 'iron_sword', count: 1 },
          { name: 'shield', count: 1 },
        ],
        entities: wdEntities,
        onAttack: async (target, ents) => {
          wdAttackEntered = true;
          await new Promise((resolve) => {
            releaseWdAttackGate = resolve;
          });
          if (target?.id !== undefined) {
            delete ents[target.id];
          }
        },
      });
      const origEquipWd = wdBot.equip.bind(wdBot);
      wdBot.equip = async (item, dest = 'hand') => {
        await origEquipWd(item, dest);
        if (wdVanishHandle !== null && dest === 'hand') {
          wdEquipEntered = true;
          await new Promise((resolve) => {
            releaseWdEquipGate = resolve;
          });
          delete wdBot._entities[wdVanishHandle];
          wdVanishHandle = null;
        }
      };
      const origLookWd = wdBot.look.bind(wdBot);
      wdBot.look = async (yaw, pitch, force) => {
        if (holdWdLook) {
          holdWdLook = false;
          wdLookEntered = true;
          await new Promise((resolve) => {
            releaseWdLookGate = resolve;
          });
        }
        return await origLookWd(yaw, pitch, force);
      };
      const origSetCtrlWd = wdBot.setControlState.bind(wdBot);
      wdBot.setControlState = (ctrl, st) => {
        origSetCtrlWd(ctrl, st);
        if (watchWdBackSlice && ctrl === 'back' && st === true && rtWd.getStatus().state === 'running-script') {
          watchWdBackSlice = false;
          wdBackSliceEntered = true;
        }
      };
      const wdConn = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'ShortWdBot' } },
        async () => wdBot,
      );
      await wdConn.connect();
      const rtWd = new CharacterRuntime({
        entityId: 'ent_r6_short_wd',
        username: 'ShortWdBot',
        connection: wdConn,
        haltBarrier: new PerEntityHaltBarrier('ent_r6_short_wd'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        stuckTimeoutMs: 200,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 10,
        now: () => nowMsWd,
        onActionRecord: (rec) => wdRecords.push(rec),
      });
      try {
        await store.replace(
          'ent_r6_short_wd',
          'idle_wd_probe',
          `export const meta = { name: 'idle_wd_probe', description: 'idle wd', params: {} };
           export async function run(api) { while (!api.aborted) { await api.actions.wait({ ms: 40 }); } return { ok: true }; }`,
        );
        await rtWd.setIdle('idle_wd_probe');
        await waitFor(() => rtWd.getStatus().activeBehavior?.behaviorName === 'idle_wd_probe');
        await rtWd.pollPerceptionNow();
        wdBot._entities[1101] = { id: 1101, name: 'zombie', type: 'mob', position: { x: 2.3, y: 64, z: 0 } };
        wdBot.emit('entityHurt', wdBot._entities[201], wdBot._entities[1101]);
        assert.equal(
          await waitFor(
            () => wdAttackEntered && rtWd.getStatus().combatAssistActive === true && rtWd.getStatus().activeBehavior === null,
            2500,
          ),
          true,
          'Idle Slot 进入 combatAssist 期间应已 0ms 让位且 combatAssistActive=true',
        );
        nowMsWd += 260;
        await rtWd.pollPerceptionNow();
        nowMsWd += 2100;
        await rtWd.pollPerceptionNow();
        assert.equal(rtWd.getStatus().idleSlot?.name, 'idle_wd_probe');
        releaseWdAttackGate?.();
        assert.equal(
          await waitFor(() => !rtWd.getStatus().combatAssistActive && rtWd.getStatus().activeBehavior?.behaviorName === 'idle_wd_probe', 2000),
          true,
        );

        // combatAssist 无命中退场后紧接单步 < stuckTimeoutMs poll 不误触发 recover/stuck
        nowMsWd += 4_000;
        await wdBot.unequip('hand');
        wdEquipEntered = false;
        releaseWdEquipGate = null;
        wdVanishHandle = 1102;
        wdBot._entities[1102] = { id: 1102, name: 'zombie', type: 'mob', position: { x: 2.3, y: 64, z: 0 } };
        wdBot.emit('entityHurt', wdBot._entities[201], wdBot._entities[1102]);
        assert.equal(
          await waitFor(() => wdEquipEntered && rtWd.getStatus().combatAssistActive, 2000),
          true,
          'Idle Slot 应进入无命中测试目标的 combatAssist equip 阶段',
        );
        await rtWd.pollPerceptionNow(); // 在 combatAssistActive=true 下同步看门狗时钟锚点
        releaseWdEquipGate?.(); // 使 1102 离开视野导致 0 命中 invalidated -> threat_cleared 退场
        assert.equal(
          await waitFor(() => wdVanishHandle === null && !rtWd.getStatus().combatAssistActive && rtWd.getStatus().activeBehavior?.behaviorName === 'idle_wd_probe', 2000),
          true,
        );
        // 本段刻意不穿插额外感知轮询，保留 0 命中短时 combatAssist 在无新感知 tick 时并入停滞窗口的既定设计边界
        nowMsWd += 100; // < stuckTimeoutMs(200ms)
        await rtWd.pollPerceptionNow();
        assert.equal(rtWd.getStatus().activeBehavior?.behaviorName, 'idle_wd_probe');
        assert.equal(
          wdRecords.some((r) => String(r.collapseKey ?? '').startsWith('mc:watchdog:recover:') || String(r.collapseKey ?? '').startsWith('mc:watchdog:stuck:')),
          false,
          'combatAssist 无命中退场后 < stuckTimeoutMs poll 不得误触发 recover/stuck',
        );

        // 5h-15b: 跨过 stuckTimeoutMs 后，0 命中与近战 combatAssist 抢占 Idle Slot 退场后 150ms 无延迟控制泄漏，且绝不触发已退场的 mode-stuck
        nowMsWd += 300; // > stuckTimeoutMs(200ms)
        await rtWd.pollPerceptionNow();
        assert.equal(rtWd.getStatus().activeBehavior?.behaviorName, 'idle_wd_probe', '空闲插槽驻留超过 stuckTimeoutMs 不得触发 mode-stuck');
        assert.equal(rtWd.getStatus().recentOutcomes.some((o) => o.reason === 'mode-stuck'), false);

        nowMsWd += 4_000;
        await wdBot.unequip('hand');
        wdEquipEntered = false;
        releaseWdEquipGate = null;
        wdVanishHandle = 1104;
        wdBot._entities[1104] = { id: 1104, name: 'zombie', type: 'mob', position: { x: 2.3, y: 64, z: 0 } };
        wdBot.emit('entityHurt', wdBot._entities[201], wdBot._entities[1104]);
        assert.equal(
          await waitFor(() => wdEquipEntered && rtWd.getStatus().combatAssistActive, 2000),
          true,
          '0 命中 actions.combatAssist 应能抢占 idle_wd_probe',
        );
        releaseWdEquipGate?.();
        assert.equal(
          await waitFor(() => wdVanishHandle === null && !rtWd.getStatus().combatAssistActive && rtWd.getStatus().activeBehavior?.behaviorName === 'idle_wd_probe', 2000),
          true,
        );
        const clearsAfter0HitSettle = wdBot._calls.clearControlStates;
        const backFalseAfter0HitSettle = wdBot._calls.controlStates.filter((c) => c.control === 'back' && c.state === false).length;
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(wdBot._calls.clearControlStates, clearsAfter0HitSettle, '0 命中打断收尾 150ms 后不得再泄漏 clearControlStates');
        assert.equal(
          wdBot._calls.controlStates.filter((c) => c.control === 'back' && c.state === false).length,
          backFalseAfter0HitSettle,
          '0 命中打断收尾 150ms 后不得再泄漏 back:false',
        );

        nowMsWd += 4_000;
        wdAttackEntered = false;
        releaseWdAttackGate = null;
        wdBot._entities[1105] = { id: 1105, name: 'zombie', type: 'mob', position: { x: 2.3, y: 64, z: 0 } };
        wdBot.emit('entityHurt', wdBot._entities[201], wdBot._entities[1105]);
        assert.equal(await waitFor(() => wdAttackEntered, 2000), true, '近战 combatAssist 应抢占 idle_wd_probe 并出刀');
        releaseWdAttackGate?.();
        assert.equal(await waitFor(() => wdBot._calls.attack.some((a) => a.id === 1105), 2000), true);
        assert.equal(
          await waitFor(() => !rtWd.getStatus().combatAssistActive && rtWd.getStatus().activeBehavior?.behaviorName === 'idle_wd_probe', 2000),
          true,
        );
        const clearsAfterMeleeSettle = wdBot._calls.clearControlStates;
        const backFalseAfterMeleeSettle = wdBot._calls.controlStates.filter((c) => c.control === 'back' && c.state === false).length;
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(wdBot._calls.clearControlStates, clearsAfterMeleeSettle, '近战收尾 150ms 后不得再泄漏 clearControlStates');
        assert.equal(
          wdBot._calls.controlStates.filter((c) => c.control === 'back' && c.state === false).length,
          backFalseAfterMeleeSettle,
          '近战收尾 150ms 后不得再泄漏 back:false',
        );
        assert.equal(rtWd.getStatus().recentOutcomes.some((o) => o.reason === 'mode-stuck'), false);
      } finally {
        releaseWdLookGate?.();
        releaseWdEquipGate?.();
        releaseWdAttackGate?.();
        wdBot._disposeTimers();
        await Promise.race([
          rtWd.dispose(),
          new Promise((_, rej) => setTimeout(() => rej(new Error('rtWd.dispose() timed out')), 2000)),
        ]);
        await wdConn.disconnect();
      }
    }
  });

  await test('6. R1 实机战局回归：idle/shelter/task 即时自卫反击、guard 免于 4 击防抖中止、9m 追击与低阶武器/红线负例', async () => {
    const runner = new WorkerScriptRunner();
    const store = new BehaviorScriptStore({
      dataDir: join(tempRoot, 'r1-self-defense-store'),
      builtins: loadBuiltinBehaviors(),
      validator: runner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });

    // 6a. shelter + stone_sword 受僵尸攻击：不走 poll 等待直接事件驱动进入 P2 自卫反击，P1 不后撤抢占，杀敌后无缝恢复 shelter
    {
      let zHp = 12;
      const entities = {
        2001: { id: 2001, name: 'zombie', type: 'mob', position: { x: 2.4, y: 64, z: 0.5 } },
      };
      const obs = [];
      const bot = makeCombatMockBot({
        items: [{ name: 'stone_sword', count: 1 }],
        entities,
        onAttack: (target, ents) => {
          if (target?.id === 2001) {
            zHp -= 6;
            if (zHp <= 0) delete ents[2001];
          }
        },
      });
      const conn = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'ShelterDefBot' } },
        async () => bot,
      );
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_r1_shelter',
        username: 'ShelterDefBot',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_r1_shelter'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 35,
        damageCoalesceMs: 10,
        onObservation: (o) => obs.push(o),
        now: () => Date.now(),
      });
      try {
        await rt.replaceBehavior(
          'idle_6a_probe',
          `export const meta = { name: 'idle_6a_probe', description: 'idle 6a', params: {} };
           export async function run(api) { while (!api.aborted) { await api.actions.wait({ ms: 40 }); } return { ok: true }; }`,
        );
        rt.startLoops();
        await rt.setIdle('idle_6a_probe');
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_6a_probe');
        bot.emit('entityHurt', bot.entity, entities[2001]);
        const foughtBack = await waitFor(() => bot._calls.attack.some((a) => a.id === 2001), 3000);
        assert.equal(foughtBack, true, 'Idle 持石剑遭攻击后必须即时切入 P2 自卫反击');
        const idleResumed6a = await waitFor(
          () => !rt.getStatus().combatAssistActive && rt.getStatus().activeBehavior?.behaviorName === 'idle_6a_probe',
          3500,
        );
        assert.equal(idleResumed6a, true, '击杀袭击者后必须自动重挂 idle_6a_probe');
        assert.equal(
          obs.some((o) => o.kind === 'reflex' && o.meta?.reflexChannel === 'on-damaged'),
          false,
          '持石剑有效战备自卫时，on-damaged 不应触发 P1 退避反射抢占',
        );
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 6b. guard + stone_sword + 连续 4 次跨越冷却期的受击：不触发 20s reflex-loop-paused 中止 guard，并完成反杀
    {
      let nowMs6b = 400_000;
      let zHp = 24;
      const entities = {
        2002: { id: 2002, name: 'zombie', type: 'mob', position: { x: 2.3, y: 64, z: 0.5 } },
      };
      const obs = [];
      const bot = makeCombatMockBot({
        items: [{ name: 'stone_sword', count: 1 }],
        entities,
        onAttack: (target, ents) => {
          if (target?.id === 2002) {
            zHp -= 6;
            if (zHp <= 0) delete ents[2002];
          }
        },
      });
      const conn = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'GuardLoopBot' } },
        async () => bot,
      );
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_r1_guard',
        username: 'GuardLoopBot',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_r1_guard'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 35,
        damageCoalesceMs: 10,
        onObservation: (o) => obs.push(o),
        now: () => nowMs6b,
      });
      try {
        rt.startLoops();
        await rt.runBehavior('guard', { pollIntervalMs: 150, guardRadius: 12 });
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'guard');
        for (let hit = 0; hit < 4; hit += 1) {
          if (!bot._entities[2002]) break;
          nowMs6b += 1_000; // 跨越 800ms on-damaged 冷却、同处于 20s 窗口内，若未让渡 P2 必然 4 击熔断 guard
          bot.emit('entityHurt', bot.entity, bot._entities[2002]);
          await rt.pumpReflexNow();
          await new Promise((r) => setTimeout(r, 60));
        }
        const killed = await waitFor(
          () => !bot._entities[2002] && bot._calls.attack.some((a) => a.id === 2002),
          3500,
        );
        assert.equal(killed, true, '武装 guard 连续受击时必须持续反击击毙敌怪');
        assert.equal(rt.getStatus().activeBehavior?.behaviorName, 'guard', 'guard 绝不可被 20s 反射循环熔断意外暂停');
        assert.equal(
          obs.some((o) => o.meta?.wakeReason === 'reflex-loop-paused'),
          false,
          '武装 guard 反击期绝不得发出 reflex-loop-paused',
        );
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 6c. idle + wooden_sword + 9m 远处袭击者：突破旧 6m 截断主动追近还击；另测非战斗 task（含挂起 mode）受击自卫及低阶/红线/玩家伤害负例
    {
      let nowMs6c = 500_000;
      let z9Hp = 8;
      let zTaskHp = 8;
      const entities = {
        2003: { id: 2003, name: 'zombie', type: 'mob', position: { x: 9.5, y: 64, z: 0.5 } },
      };
      const obs = [];
      const bot = makeCombatMockBot({
        items: [{ name: 'wooden_sword', count: 1 }],
        entities,
        onAttack: (target, ents) => {
          if (target?.id === 2003) {
            z9Hp -= 4;
            if (z9Hp <= 0) delete ents[2003];
          }
          if (target?.id === 2004) {
            zTaskHp -= 6;
            if (zTaskHp <= 0) delete ents[2004];
          }
        },
      });
      const conn = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'IdleRemoteBot' } },
        async () => bot,
      );
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_r1_idle',
        username: 'IdleRemoteBot',
        connection: conn,
        cerebellumBackend: null, // makeCombatMockBot pathfinder.setGoal 替身移动测试
        haltBarrier: new PerEntityHaltBarrier('ent_r1_idle'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 35,
        damageCoalesceMs: 10,
        onObservation: (o) => obs.push(o),
        now: () => nowMs6c,
      });
      try {
        rt.startLoops();
        // idle + wooden_sword 受 9m 敌怪袭击 -> 不靠主人先动手、不因 >6m 丢弃攻击者
        bot.emit('entityHurt', bot.entity, bot._entities[2003]);
        const killedRemote = await waitFor(
          () => !bot._entities[2003] && bot._calls.attack.some((a) => a.id === 2003),
          4500,
        );
        assert.equal(killedRemote, true, 'idle 持木剑受 9m 敌怪袭击必须立即接近并反击，不得因 6m 上限丢失攻击者');
        await waitFor(() => !rt.getStatus().combatAssistActive, 2500);
        assert.equal(rt.getStatus().idleSlot.name, null);

        // 带挂载 Idle Slot 的非战斗 task (look_around) + stone_sword 受击 -> 抢占 task 自卫并在回空闲后重挂 Idle
        nowMs6c += 10_000;
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        bot._items.push({ name: 'stone_sword', count: 1, slot: 10 });
        bot._invSlots[10] = bot._items[bot._items.length - 1];
        await rt.replaceBehavior(
          'idle_6c_probe',
          `export const meta = { name: 'idle_6c_probe', description: 'idle 6c', params: {} };
           export async function run(api) { while (!api.aborted) { await api.actions.wait({ ms: 40 }); } return { ok: true }; }`,
        );
        await rt.setIdle('idle_6c_probe');
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_6c_probe');
        const taskRun = await rt.runBehavior('look_around', { radius: 8, pauseMs: 120, includeBlocks: true });
        assert.equal(taskRun.ok, true);
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'look_around');
        bot._entities[2004] = { id: 2004, name: 'zombie', type: 'mob', position: { x: 2.3, y: 64, z: 0.5 } };
        bot.emit('entityHurt', bot.entity, bot._entities[2004]);
        const taskCountered = await waitFor(
          () => !bot._entities[2004] && bot._calls.attack.some((a) => a.id === 2004),
          3500,
        );
        assert.equal(taskCountered, true, '带挂载 Idle 的非战斗 task 期间受击必须抢占反击');
        const restoredIdleAfterTask = await waitFor(
          () => !rt.getStatus().combatAssistActive && rt.getStatus().activeBehavior?.behaviorName === 'idle_6c_probe',
          3500,
        );
        assert.equal(restoredIdleAfterTask, true, 'task 被自卫打断并击毙袭击者后，回完全空闲仍必须自动重挂 idle_6c_probe');
        await rt.stopBehavior('clear-mode', { includeIdle: true });

        // 负例对照 1：仅持铁镐 (weaponTier=1) 或空手 -> 仍走 P1 on-damaged 后退且不主动挥武器
        nowMs6c += 10_000;
        bot._items.length = 0;
        bot._invSlots.fill(null);
        const pick = { name: 'iron_pickaxe', count: 1, type: 1, slot: 9 };
        bot._items.push(pick);
        bot._invSlots[9] = pick;
        bot.heldItem = pick;
        const atkBeforeNeg = bot._calls.attack.length;
        const obsBeforePick = obs.length;
        bot._entities[2005] = { id: 2005, name: 'zombie', type: 'mob', position: { x: 2.2, y: 64, z: 0.5 } };
        bot.emit('entityHurt', bot.entity, bot._entities[2005]);
        await rt.pumpReflexNow();
        const pickRetreated = await waitFor(
          () => obs.slice(obsBeforePick).some((o) => o.kind === 'reflex' && o.meta?.reflexChannel === 'on-damaged'),
          2000,
        );
        assert.equal(pickRetreated, true, '仅持工具 (weaponTier=1) 受击必须保留 P1 退避反射');
        assert.equal(bot._calls.attack.length, atkBeforeNeg, '仅持铁镐绝不主动抢占反击');

        // 负例对照 2：持剑但低血 (hp <= 6) / 6.5m 苦力怕红线 / 多怪压制 (wooden_sword 对 2 僵尸) / 玩家伤害 -> 必须退避不抢攻
        delete bot._entities[2005];
        nowMs6c += 10_000;
        const swordItem = { name: 'wooden_sword', count: 1, type: 1, slot: 9 };
        bot._items.length = 0;
        bot._invSlots.fill(null);
        bot._items.push(swordItem);
        bot._invSlots[9] = swordItem;
        bot.heldItem = swordItem;

        // 2a. hp <= 6
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        bot.health = 5;
        bot._entities[2006] = { id: 2006, name: 'zombie', type: 'mob', position: { x: 2.2, y: 64, z: 0.5 } };
        const obsBeforeLowHp = obs.length;
        bot.emit('entityHurt', bot.entity, bot._entities[2006]);
        await rt.pumpReflexNow();
        assert.equal(
          await waitFor(() => obs.slice(obsBeforeLowHp).some((o) => o.kind === 'reflex' && o.meta?.reflexChannel === 'on-damaged'), 2000),
          true,
          '低血 <=6 即便持剑也必须退避',
        );
        assert.equal(bot._calls.attack.length, atkBeforeNeg);

        // 2b. creeper <= 6.5m
        delete bot._entities[2006];
        nowMs6c += 10_000;
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        bot.health = 20;
        bot._entities[2007] = { id: 2007, name: 'zombie', type: 'mob', position: { x: 2.5, y: 64, z: 0.5 } };
        bot._entities[2008] = { id: 2008, name: 'creeper', type: 'mob', position: { x: 4.5, y: 64, z: 0.5 } };
        const obsBeforeCreeper = obs.length;
        bot.emit('entityHurt', bot.entity, bot._entities[2007]);
        await rt.pumpReflexNow();
        assert.equal(
          await waitFor(() => obs.slice(obsBeforeCreeper).some((o) => o.kind === 'reflex'), 2000),
          true,
          '苦力怕 6.5m 红线内持剑受击也必须优先退避',
        );
        assert.equal(bot._calls.attack.length, atkBeforeNeg);

        // 2c. 2 怪压制 wooden_sword + 玩家误伤 -> 不攻击任何玩家或越线迎战
        delete bot._entities[2007];
        delete bot._entities[2008];
        nowMs6c += 10_000;
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        bot._entities[2009] = { id: 2009, name: 'zombie', type: 'mob', position: { x: 2.5, y: 64, z: 0.5 } };
        bot._entities[2010] = { id: 2010, name: 'zombie', type: 'mob', position: { x: 2.9, y: 64, z: 0.9 } };
        const obsBeforeCrowd = obs.length;
        bot.emit('entityHurt', bot.entity, bot._entities[2009]);
        await rt.pumpReflexNow();
        assert.equal(
          await waitFor(() => obs.slice(obsBeforeCrowd).some((o) => o.kind === 'reflex' && o.meta?.reflexChannel === 'on-damaged'), 2000),
          true,
          '木剑面对 2 只近身僵尸压制应走 P1 退避而非硬拼',
        );
        assert.equal(bot._calls.attack.length, atkBeforeNeg);

        delete bot._entities[2009];
        delete bot._entities[2010];
        nowMs6c += 10_000;
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        bot._entities[2011] = { id: 2011, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 2.0, y: 64, z: 0.5 } };
        const obsBeforePlayerHit = obs.length;
        bot.emit('entityHurt', bot.entity, bot._entities[2011]);
        await rt.pumpReflexNow();
        assert.equal(
          await waitFor(() => obs.slice(obsBeforePlayerHit).some((o) => o.kind === 'reflex' && o.meta?.reflexChannel === 'on-player-damage'), 2000),
          true,
          '遭玩家误伤仍须触发 P1 on-player-damage 躲避',
        );
        assert.equal(bot._calls.attack.some((a) => a.id === 2011), false, '绝不反击玩家');
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 6d. 15m 远程非 Boss 骷髅（12 < d <= 24）：idle 持石剑受击应扩大评估半径并追击击杀
    {
      let nowMs6d = 700_000;
      let skHp = 12;
      const entities = {
        2012: { id: 2012, name: 'skeleton', type: 'mob', position: { x: 15.5, y: 64, z: 0.5 } },
      };
      const bot = makeCombatMockBot({
        items: [{ name: 'stone_sword', count: 1 }],
        entities,
        onAttack: (target, ents) => {
          if (target?.id === 2012) {
            skHp -= 6;
            if (skHp <= 0) delete ents[2012];
          }
        },
      });
      const conn = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'Skeleton15mBot' } },
        async () => bot,
      );
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_r1_6d',
        username: 'Skeleton15mBot',
        connection: conn,
        cerebellumBackend: null, // makeCombatMockBot pathfinder.setGoal 替身追击测试
        haltBarrier: new PerEntityHaltBarrier('ent_r1_6d'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 35,
        damageCoalesceMs: 10,
        now: () => nowMs6d,
      });
      try {
        rt.startLoops();
        bot.emit('entityHurt', bot.entity, bot._entities[2012]);
        const killedSk = await waitFor(
          () => !bot._entities[2012] && bot._calls.attack.some((a) => a.id === 2012),
          4500,
        );
        assert.equal(killedSk, true, '15m 非 Boss 骷髅袭击武装角色必须突破 12m 评估截断追近并反杀');
        await waitFor(() => !rt.getStatus().combatAssistActive, 2500);
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 6e. 无底层 Mode 的独立 Task 受击抢占后，必须清晰结算回 state='idle'（不得滞留 running-script）
    {
      let nowMs6e = 800_000;
      let zTaskHp = 12;
      const entities = {
        2013: { id: 2013, name: 'zombie', type: 'mob', position: { x: 2.3, y: 64, z: 0.5 } },
      };
      const obs = [];
      const bot = makeCombatMockBot({
        items: [{ name: 'stone_sword', count: 1 }],
        entities,
        onAttack: (target, ents) => {
          if (target?.id === 2013) {
            zTaskHp -= 6;
            if (zTaskHp <= 0) delete ents[2013];
          }
        },
      });
      const conn = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'TaskPreemptBot' } },
        async () => bot,
      );
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_r1_6e',
        username: 'TaskPreemptBot',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_r1_6e'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 35,
        damageCoalesceMs: 10,
        onObservation: (o) => obs.push(o),
        now: () => nowMs6e,
      });
      try {
        rt.startLoops();
        const taskRun = await rt.runBehavior('look_around', { durationMs: 3000 });
        assert.equal(taskRun.ok, true);
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'look_around');
        bot.emit('entityHurt', bot.entity, bot._entities[2013]);
        const countered = await waitFor(
          () => !bot._entities[2013] && bot._calls.attack.some((a) => a.id === 2013),
          3500,
        );
        assert.equal(countered, true, '无 Mode 的独立 Task 受击应立即抢占反杀');
        const settledIdle = await waitFor(
          () => !rt.getStatus().combatAssistActive && rt.getStatus().state === 'idle',
          2500,
        );
        assert.equal(settledIdle, true, '独立 Task 被自卫抢占结束后 state 必须恢复 idle');
        assert.equal(rt.getStatus().idleSlot.name, null);
        assert.equal(rt.getStatus().activeBehavior, null);

        // 6f. 持有武器且近旁有无关僵尸，但此次受伤无敌对攻击者（摔伤/环境伤）：触发 P1 on-unknown-damage 退避且绝不误打旁观僵尸；
        // 且玩家喊停抑制战斗后遭僵尸袭击：仍须保留 P1 on-damaged 退避且绝不违令还手
        nowMs6e += 10_000;
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        bot._entities[2014] = { id: 2014, name: 'zombie', type: 'mob', position: { x: 6.5, y: 64, z: 0.5 } };
        const atkBeforeEnvHit = bot._calls.attack.length;
        const obsBeforeEnvHit = obs.length;
        bot.emit('entityHurt', bot.entity, null);
        await rt.pumpReflexNow();
        const firedUnknownDmg = await waitFor(
          () => obs.slice(obsBeforeEnvHit).some((o) => o.kind === 'reflex' && o.meta?.reflexChannel === 'on-unknown-damage'),
          2000,
        );
        assert.equal(firedUnknownDmg, true, '无敌对来源的环境伤害即使旁有僵尸也须触发 P1 on-unknown-damage 闪避');
        assert.equal(bot._calls.attack.length, atkBeforeEnvHit, '环境伤害不得误触发 P2 攻击旁观僵尸');

        nowMs6e += 10_000;
        bot._entities[2014].position = { x: 2.3, y: 64, z: 0.5 };
        bot.emit('chat', 'Steve', '先别打架');
        const obsBeforeSuppressedHit = obs.length;
        bot.emit('entityHurt', bot.entity, bot._entities[2014]);
        await rt.pumpReflexNow();
        const firedSuppressedDmg = await waitFor(
          () => obs.slice(obsBeforeSuppressedHit).some((o) => o.kind === 'reflex' && o.meta?.reflexChannel === 'on-damaged'),
          2000,
        );
        assert.equal(firedSuppressedDmg, true, '玩家喊停抑制 P2 后遭敌怪袭击须保留 P1 on-damaged 躲避');
        assert.equal(bot._calls.attack.length, atkBeforeEnvHit, '喊停抑制状态下绝不得主动还手');
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 6g. 真实 MC 1.21.1 _client damage_event（sourceCauseId = attackerId + 1）归因触发 P2 反击
    {
      let nowMs6g = 900_000;
      let zPktHp = 12;
      const entities = {
        2015: { id: 2015, name: 'zombie', type: 'mob', position: { x: 2.5, y: 64, z: 0.5 } },
      };
      const bot = makeCombatMockBot({
        withClient: true,
        items: [{ name: 'stone_sword', count: 1 }],
        entities,
        onAttack: (target, ents) => {
          if (target?.id === 2015) {
            zPktHp -= 6;
            if (zPktHp <= 0) delete ents[2015];
          }
        },
      });
      const conn = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'PacketEventBot' } },
        async () => bot,
      );
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_r1_6g',
        username: 'PacketEventBot',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_r1_6g'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 35,
        damageCoalesceMs: 10,
        now: () => nowMs6g,
      });
      try {
        rt.startLoops();
        bot._client.emit('damage_event', {
          entityId: bot.entity.id,
          sourceTypeId: 1,
          sourceCauseId: 2015 + 1,
        });
        const killedViaPacket = await waitFor(
          () => !bot._entities[2015] && bot._calls.attack.some((a) => a.id === 2015),
          4000,
        );
        assert.equal(killedViaPacket, true, 'MC 1.21.1 damage_event (sourceCauseId-1) 须准确识别攻击者并反杀');
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    const emitDamagePacket = (botObj, attackerId, nextHealth = 17) => {
      botObj.health = nextHealth;
      botObj._client.emit('damage_event', {
        entityId: botObj.entity.id,
        sourceTypeId: 1,
        sourceCauseId: attackerId + 1,
      });
      botObj._client.emit('update_health', { health: nextHealth });
    };

    // 6h. defaultViewDistance=16 上界截断：18m 外骷髅受击（_client 1.21.1 包）不得触发 P2 跨视野反击，保留 P1 on-damaged
    {
      let nowMs6h = 950_000;
      const obs = [];
      const bot = makeCombatMockBot({
        withClient: true,
        items: [{ name: 'stone_sword', count: 1 }],
        entities: {
          2016: { id: 2016, name: 'skeleton', type: 'mob', position: { x: 18.5, y: 64, z: 0.5 } },
        },
      });
      const conn = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'ViewCapBot' } },
        async () => bot,
      );
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_r2_6h',
        username: 'ViewCapBot',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_r2_6h'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 16,
        autonomyRadiusBlocks: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 35,
        damageCoalesceMs: 10,
        onObservation: (o) => obs.push(o),
        now: () => nowMs6h,
      });
      try {
        rt.startLoops();
        await rt.runBehavior('gather', { pollIntervalMs: 120 });
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'gather');
        emitDamagePacket(bot, 2016, 17);
        await rt.pumpReflexNow();
        const firedOnDamaged = await waitFor(
          () => obs.some((o) => o.kind === 'reflex' && o.meta?.reflexChannel === 'on-damaged'),
          2000,
        );
        assert.equal(firedOnDamaged, true, '18m 攻击者超出 viewDistance=16 上界时应触发 P1 on-damaged 规避');
        await new Promise((r) => setTimeout(r, 550));
        assert.equal(rt.getStatus().combatAssistActive, false, '超出 viewDistance=16 的攻击者绝不激活 P2 战斗循环');
        assert.ok(Math.abs(bot._state.x - 0.5) < 4, 'bot 绝不得向 18m 攻击者跨视距追进');
        assert.equal(bot._calls.attack.length, 0, '超出 viewDistance=16 的 18m 攻击者绝不可触发 P2 反击');
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 6i. 超远 26m 攻击者绝不波及近旁 5m 无关旁观僵尸（_client 1.21.1 包）
    {
      let nowMs6i = 1_000_000;
      const obs = [];
      const bot = makeCombatMockBot({
        withClient: true,
        items: [{ name: 'stone_sword', count: 1 }],
        entities: {
          2017: { id: 2017, name: 'skeleton', type: 'mob', position: { x: 26.5, y: 64, z: 0.5 } },
          2021: { id: 2021, name: 'zombie', type: 'mob', position: { x: 5.5, y: 64, z: 0.5 } },
        },
      });
      const conn = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'BystanderGuardBot' } },
        async () => bot,
      );
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_r2_6i',
        username: 'BystanderGuardBot',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_r2_6i'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 24,
        autonomyRadiusBlocks: 32,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 35,
        damageCoalesceMs: 10,
        onObservation: (o) => obs.push(o),
        now: () => nowMs6i,
      });
      try {
        rt.startLoops();
        await rt.runBehavior('gather', { pollIntervalMs: 120 });
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'gather');
        emitDamagePacket(bot, 2017, 17);
        await rt.pumpReflexNow();
        const firedOnDamaged = await waitFor(
          () => obs.some((o) => o.kind === 'reflex' && o.meta?.reflexChannel === 'on-damaged'),
          2000,
        );
        assert.equal(firedOnDamaged, true, '26m 超界攻击应走 P1 on-damaged');
        await new Promise((r) => setTimeout(r, 550));
        assert.equal(rt.getStatus().combatAssistActive, false, '26m 超界攻击者绝不激活 P2 战斗循环');
        assert.ok(Math.abs(bot._state.x - 0.5) < 4, 'bot 绝不得靠近 26m 攻击者或 5m 旁观僵尸');
        assert.equal(bot._calls.attack.length, 0, '26m 攻击者的 requestedHandle 绝不可波及 5m 旁观僵尸');
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 6j. guard(guardRadius=8) 面对 15m 外骷髅受击（_client 1.21.1 包）：不得无视半径追出去或屏蔽 P1 on-damaged
    {
      let nowMs6j = 1_050_000;
      const obs = [];
      const bot = makeCombatMockBot({
        withClient: true,
        items: [{ name: 'stone_sword', count: 1 }],
        entities: {
          2018: { id: 2018, name: 'skeleton', type: 'mob', position: { x: 15.5, y: 64, z: 0.5 } },
        },
      });
      const conn = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'GuardRadiusBot' } },
        async () => bot,
      );
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_r2_6j',
        username: 'GuardRadiusBot',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_r2_6j'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 24,
        autonomyRadiusBlocks: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 35,
        damageCoalesceMs: 10,
        onObservation: (o) => obs.push(o),
        now: () => nowMs6j,
      });
      try {
        rt.startLoops();
        await rt.runBehavior('guard', { guardRadius: 8, pollIntervalMs: 90 });
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'guard');
        emitDamagePacket(bot, 2018, 17);
        await rt.pumpReflexNow();
        const firedOnDamaged = await waitFor(
          () => obs.some((o) => o.kind === 'reflex' && o.meta?.reflexChannel === 'on-damaged'),
          2000,
        );
        assert.equal(firedOnDamaged, true, 'guard(guardRadius=8) 面对 15m 骷髅受击须触发 P1 on-damaged');
        await new Promise((r) => setTimeout(r, 550));
        assert.equal(rt.getStatus().combatAssistActive, false, 'guard(guardRadius=8) 不得激活 P2 战斗循环');
        assert.ok(Math.abs(bot._state.x - 0.5) < 4, 'guard(guardRadius=8) 不得跨出半径追向 15m 骷髅');
        assert.equal(bot._calls.attack.length, 0, 'guard(guardRadius=8) 不得跨出半径强攻 15m 骷髅');
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 6k. accompany + stone_sword 遭 15m 骷髅与 2.4m 僵尸连续受击（_client 1.21.1 包）：P2 自卫抢占击杀并恢复 accompany，绝不触发 reflex-loop-paused
    {
      let nowMs6k = 1_100_000;
      const obs = [];
      let skelHp = 10;
      let zomHp = 10;
      const steveEnt = { id: 101, name: 'player', username: 'Steve', type: 'player', position: { x: 1.5, y: 64, z: 0.5 } };
      const entities = {
        101: steveEnt,
        2019: { id: 2019, name: 'skeleton', type: 'mob', position: { x: 15.5, y: 64, z: 0.5 } },
      };
      const bot = makeCombatMockBot({
        withClient: true,
        items: [{ name: 'stone_sword', count: 1 }],
        players: { Steve: { username: 'Steve', entity: steveEnt } },
        entities,
        onAttack: (target, ents) => {
          if (target?.id === 2019) {
            skelHp -= 5;
            if (skelHp <= 0) delete ents[2019];
          } else if (target?.id === 2020) {
            zomHp -= 5;
            if (zomHp <= 0) delete ents[2020];
          }
        },
      });
      const conn = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'AccompanyDefBot' } },
        async () => bot,
      );
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_r2_6k',
        username: 'AccompanyDefBot',
        connection: conn,
        cerebellumBackend: null, // makeCombatMockBot pathfinder.setGoal 替身移动测试
        haltBarrier: new PerEntityHaltBarrier('ent_r2_6k'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 24,
        autonomyRadiusBlocks: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 35,
        damageCoalesceMs: 10,
        onObservation: (o) => obs.push(o),
        now: () => nowMs6k,
      });
      try {
        await rt.replaceBehavior(
          'idle_6k_probe',
          `export const meta = { name: 'idle_6k_probe', description: 'idle 6k', params: {} };
           export async function run(api) { while (!api.aborted) { await api.actions.wait({ ms: 40 }); } return { ok: true }; }`,
        );
        rt.startLoops();
        await rt.setIdle('idle_6k_probe');
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_6k_probe');

        emitDamagePacket(bot, 2019, 17);
        const killedSkel = await waitFor(
          () => !bot._entities[2019] && bot._calls.attack.some((a) => a.id === 2019),
          5000,
        );
        assert.equal(killedSkel, true, 'Idle 遭 15m 骷髅射击须启动 P2 自卫击杀');
        const restored1 = await waitFor(
          () => !rt.getStatus().combatAssistActive && rt.getStatus().activeBehavior?.behaviorName === 'idle_6k_probe',
          4000,
        );
        assert.equal(restored1, true, '击杀骷髅后必须自动重挂 idle_6k_probe');

        nowMs6k += 5_000;
        bot.health = 20;
        bot._client.emit('update_health', { health: 20 });
        const bx = bot._state.x;
        const bz = bot._state.z;
        bot._entities[2020] = { id: 2020, name: 'zombie', type: 'mob', position: { x: bx + 2.4, y: 64, z: bz } };
        emitDamagePacket(bot, 2020, 17);
        const killedZom = await waitFor(
          () => !bot._entities[2020] && bot._calls.attack.some((a) => a.id === 2020),
          4000,
        );
        assert.equal(killedZom, true, 'Idle 遭 2.4m 僵尸近身攻击须启动 P2 自卫击杀');
        const restored2 = await waitFor(
          () => !rt.getStatus().combatAssistActive && rt.getStatus().activeBehavior?.behaviorName === 'idle_6k_probe',
          4000,
        );
        assert.equal(restored2, true, '击杀僵尸后必须再次重挂 idle_6k_probe');
        assert.equal(
          obs.some((o) => o.meta?.reason === 'reflex-loop-paused' || String(o.text ?? '').includes('reflex-loop-paused')),
          false,
          'P2 自卫抢占绝不可触发 reflex-loop-paused 熔断',
        );
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 6l. A#3: 15m 外主人遇 16m 僵尸袭击时 evaluateReadinessContext 自动扩距锁定目标；目标消散且无近主敌怪时 shouldTriggerCombatInterjection 返回 false
    {
      let nowMs6l = 1_200_000;
      const entities6l = {
        201: { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 15.0, y: 64, z: 0 } },
        1005: { id: 1005, name: 'zombie', type: 'mob', position: { x: 16.0, y: 64, z: 0 } },
      };
      const bot6l = makeCombatMockBot({
        items: [{ name: 'stone_sword', count: 1 }],
        entities: entities6l,
      });
      const adapted6l = adaptMineflayerBot(bot6l);
      const cc6l = new CombatCoordinator({
        entityId: 'ent_r3_6l',
        now: () => nowMs6l,
        supervisor: new McSupervisor({ now: () => nowMs6l }),
        getAutonomyAnchor: () => null,
        guardRadiusOrBlock: () => null,
        maxViewDistance: () => 24,
        getBotRaw: () => bot6l,
        getAdaptedBot: () => adapted6l,
        getScopedBot: () => adapted6l,
        isOperational: () => true,
        isReflexActive: () => false,
        isWatchdogRecovering: () => false,
        getWatchdogRecoveryEpoch: () => 0,
        isUserAccount: (n) => n === 'Steve',
        isSelfSpeaker: (n) => n === bot6l.username,
        locateOwnerPlayer: () => {
          const p = bot6l._entities[201];
          if (!p) return null;
          const d = Math.hypot(p.position.x - bot6l.entity.position.x, p.position.y - bot6l.entity.position.y, p.position.z - bot6l.entity.position.z);
          return { handle: '201', name: 'Steve', position: { ...p.position }, distance: d };
        },
        selfPosition: () => ({ ...bot6l.entity.position }),
        resolveEntityPosition: (h) => (bot6l._entities[h] ? { ...bot6l._entities[h].position } : null),
        resolveEntityByHandleOrName: (ref) => bot6l._entities[ref] ?? null,
        withHandAction: (fn) => fn(),
        trackMoveOp: (fn) => fn(),
        executeGuardedStepBack: async () => ({ outcome: 'success' }),
        stopBotMovement: () => bot6l.clearControlStates(),
        safeDeactivateItem: () => bot6l.deactivateItem(),
        getActiveActivityName: () => 'forage',
        isForageActiveMode: () => true,
        getModeGeneration: () => 1,
        enqueueBehaviorOp: async (fn) => { await fn(); },
        suspendForageForCombat: async () => -1,
        resumeSuspendedForageAfterCombat: () => {},
        publishStateNow: () => {},
        emitActionRecord: () => {},
        emitMilestone: () => {},
        reportIsolatedError: (err) => { throw err; },
      });
      cc6l.handleOwnerEntityHurt(bot6l._entities[201], bot6l._entities[1005], nowMs6l);
      const ctx6l = cc6l.evaluateReadinessContext();
      assert.equal(ctx6l.ownerInCombat, true);
      assert.equal(ctx6l.readiness.recommendedTarget?.handle, '1005', '13-20m 主人交战目标必须自动放宽评估半径命中');
      assert.equal(cc6l.shouldTriggerCombatInterjection(), true);

      delete bot6l._entities[1005];
      assert.equal(
        cc6l.shouldTriggerCombatInterjection(),
        false,
        '13-20m 主人袭击者消失且无近主敌怪时不得空触发抢占退避',
      );
    }

    // 6m. A#4: ownerFightingNearby 降级分支受距主人 <=10m 约束，且缺少 ownerPosition+targetHandle 时不误打旁观怪
    {
      const rFar = evaluateCombatReadiness({
        hp: 20,
        food: 20,
        heldItemName: 'stone_sword',
        ownerFightingNearby: true,
        ownerPosition: { x: 15, y: 64, z: 0 },
        targetHandle: 'missing_mob',
        hostiles: [
          { handle: 'far_bystander', name: 'zombie', distance: 8.5, position: { x: -8, y: 64, z: 0 } },
        ],
      });
      assert.equal(rFar.recommendedTarget, null, '距主人 23m 的旁观僵尸绝不可被 ownerFightingNearby 降级选中');

      const rNoOwnerPos = evaluateCombatReadiness({
        hp: 20,
        food: 20,
        heldItemName: 'stone_sword',
        ownerFightingNearby: true,
        targetHandle: 'missing_mob',
        hostiles: [
          { handle: 'z1', name: 'zombie', distance: 5, position: { x: 5, y: 64, z: 0 } },
        ],
      });
      assert.equal(rNoOwnerPos.recommendedTarget, null, '缺失 ownerPosition 且指定目标不存在时绝不降级选中任意旁观怪');
    }

    // 6n. A#5 & C-P1-4: guard(minHp=14, hp=12) 拒战受击放行 P1 on-damaged；停火抑制 guard 遇新近敌放行 P1 on-threat-nearby（不发伤害包）
    {
      let nowMs6n = 1_250_000;
      const obs = [];
      const actions = [];
      const bot = makeCombatMockBot({
        withClient: true,
        health: 12,
        items: [{ name: 'stone_sword', count: 1 }],
        entities: {
          2022: { id: 2022, name: 'zombie', type: 'mob', position: { x: 4.0, y: 64, z: 0.5 } },
        },
      });
      const conn = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'GuardMinHpBot' } },
        async () => bot,
      );
      await conn.connect();
      const rt = new CharacterRuntime({
        entityId: 'ent_r3_6n',
        username: 'GuardMinHpBot',
        connection: conn,
        cerebellumBackend: null, // makeCombatMockBot pathfinder.setGoal 替身移动测试
        haltBarrier: new PerEntityHaltBarrier('ent_r3_6n'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 24,
        autonomyRadiusBlocks: 24,
        isUserAccount: (n) => n === 'Steve',
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 10,
        onObservation: (o) => obs.push(o),
        onActionRecord: (r) => actions.push(r),
        now: () => nowMs6n,
      });
      try {
        rt.startLoops();
        await rt.runBehavior('guard', { guardRadius: 12, minHp: 14, pollIntervalMs: 90 });
        await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'guard');
        emitDamagePacket(bot, 2022, 11);
        await rt.pumpReflexNow();
        const firedLowGuard = await waitFor(
          () => obs.some((o) => o.kind === 'reflex' && o.meta?.reflexChannel === 'on-damaged'),
          2000,
        );
        assert.equal(firedLowGuard, true, 'guard(minHp=14) 在 hp<=minHp 撤退期受击不得屏蔽 P1 on-damaged');

        nowMs6n += 10_000;
        bot.clearControlStates();
        bot._state.x = 0.5;
        bot._state.z = 0.5;
        bot.health = 20;
        bot._client.emit('update_health', { health: 20 });
        bot._entities[2022].position = { x: 20.0, y: 64, z: 0.5 };
        await rt.pumpReflexNow();
        await rt.runBehavior('guard', { guardRadius: 12, minHp: 14, pollIntervalMs: 90 });
        const resumedGuard = await waitFor(
          () => rt.getStatus().activeBehavior?.behaviorName === 'guard',
          3000,
        );
        assert.equal(resumedGuard, true, '重启动 guard 须就绪以验证后续 #isActiveMeleeCombatEngaged');

        nowMs6n += 5_000;
        const actBeforeSup = actions.length;
        const atkBeforeSup = bot._calls.attack.length;
        bot.emit('chat', 'Steve', '先别打架');
        bot._entities[2023] = { id: 2023, name: 'zombie', type: 'mob', position: { x: bot._state.x + 3.0, y: 64, z: bot._state.z } };
        assert.equal(rt.getStatus().activeBehavior?.behaviorName, 'guard', '注入 2023 时 guard 必须处于运行态以命中 #isActiveMeleeCombatEngaged');
        await rt.pumpReflexNow();
        const firedThreatSup = await waitFor(
          () => actions.slice(actBeforeSup).some((a) => a.activityName === 'on-threat-nearby'),
          2000,
        );
        assert.equal(firedThreatSup, true, '停火抑制下 guard 遇 3m 新近敌不得走 #isActiveMeleeCombatEngaged 屏蔽 P1 on-threat-nearby');
        await new Promise((r) => setTimeout(r, 300));
        assert.equal(bot._calls.attack.length, atkBeforeSup, '停火抑制与低血 guard 均不得反击');
      } finally {
        bot._disposeTimers();
        await rt.dispose();
        await conn.disconnect();
      }
    }

    // 6o. A#6: followEntity 返回 invalidated 且目标消失时必须先置 sawInvalidatedTarget=true 再 break，不得锁入 15s 长退避
    {
      let nowMs6o = 1_300_000;
      const entities6o = {
        201: { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 4.5, y: 64, z: 0 } },
        1006: { id: 1006, name: 'zombie', type: 'mob', position: { x: 5.5, y: 64, z: 0 } },
      };
      const bot6o = makeCombatMockBot({
        items: [{ name: 'stone_sword', count: 1 }],
        entities: entities6o,
      });
      const baseAdapted6o = adaptMineflayerBot(bot6o);
      const origFollowSetGoal = bot6o.pathfinder.setGoal.bind(bot6o.pathfinder);
      bot6o.pathfinder.setGoal = (goal) => {
        if (goal && bot6o._entities[1006]) {
          delete bot6o._entities[1006]; // 追击开始后目标消失，由 followEntity 下一轮询返回 invalidated
          return;
        }
        origFollowSetGoal(goal);
      };
      const cc6o = new CombatCoordinator({
        entityId: 'ent_r3_6o',
        now: () => nowMs6o,
        supervisor: new McSupervisor({ now: () => nowMs6o }),
        getAutonomyAnchor: () => null,
        guardRadiusOrBlock: () => null,
        maxViewDistance: () => 24,
        getBotRaw: () => bot6o,
        getAdaptedBot: () => baseAdapted6o,
        getScopedBot: () => baseAdapted6o,
        isOperational: () => true,
        isReflexActive: () => false,
        isWatchdogRecovering: () => false,
        getWatchdogRecoveryEpoch: () => 0,
        isUserAccount: (n) => n === 'Steve',
        isSelfSpeaker: (n) => n === bot6o.username,
        locateOwnerPlayer: () => {
          const p = bot6o._entities[201];
          if (!p) return null;
          const d = Math.hypot(p.position.x - bot6o.entity.position.x, p.position.y - bot6o.entity.position.y, p.position.z - bot6o.entity.position.z);
          return { handle: '201', name: 'Steve', position: { ...p.position }, distance: d };
        },
        selfPosition: () => ({ ...bot6o.entity.position }),
        resolveEntityPosition: (h) => (bot6o._entities[h] ? { ...bot6o._entities[h].position } : null),
        resolveEntityByHandleOrName: (ref) => bot6o._entities[ref] ?? null,
        withHandAction: (fn) => fn(),
        trackMoveOp: (fn) => fn(),
        executeGuardedStepBack: async () => ({ outcome: 'success' }),
        stopBotMovement: () => bot6o.clearControlStates(),
        safeDeactivateItem: () => bot6o.deactivateItem(),
        getActiveActivityName: () => 'gather',
        isForageActiveMode: () => false,
        getModeGeneration: () => 1,
        enqueueBehaviorOp: async (fn) => { await fn(); },
        suspendForageForCombat: async () => -1,
        resumeSuspendedForageAfterCombat: () => {},
        publishStateNow: () => {},
        emitActionRecord: () => {},
        emitMilestone: () => {},
        reportIsolatedError: (err) => { throw err; },
      });
      const makePrimCtx6o = (budgetMs, callSignal) => ({
        entityId: 'ent_r3_6o',
        remainingMs: budgetMs,
        now: nowMs6o,
        resolveEntityPosition: (h) => (bot6o._entities[h] ? { ...bot6o._entities[h].position } : null),
        checkAlive: () => (callSignal?.aborted ? { ok: false, reason: 'stop-behavior' } : { ok: true }),
        ...(callSignal !== undefined ? { signal: callSignal } : {}),
      });
      cc6o.handleOwnerEntityHurt(bot6o._entities[201], bot6o._entities[1006], nowMs6o);
      const res6o = await cc6o.runCombatAssistLoop({
        getBot: () => baseAdapted6o,
        checkAllowed: () => ({ ok: true }),
        makePrimCtx: makePrimCtx6o,
        maxDurationMs: 5000,
      });
      assert.equal(res6o.ok, true);
      assert.equal(res6o.outcome, 'noop', `followEntity 目标消失应收敛退出 noop: ${JSON.stringify(res6o)}`);

      nowMs6o += 3_000;
      bot6o._entities[1007] = { id: 1007, name: 'zombie', type: 'mob', position: { x: 3.5, y: 64, z: 0 } };
      cc6o.handleOwnerSwingArm(bot6o._entities[201], nowMs6o);
      assert.equal(
        cc6o.shouldTriggerCombatInterjection(),
        true,
        'followEntity invalidated 消失退出后不得遗留 #ownerCombatState 或施加 15s 长退避',
      );
    }

    // 6p. A-P1-1, R5-P1-3, R6-A-P1-1, R6-A-P2-4:
    // Part 1: 独立验证 ownerCombat.targetHandle 已死亡失效时不遮蔽 recentAttacker 1009（steve=15.0 且未注入 1010）
    // Part 2: 存活的自主半径外目标 1010 不遮蔽 1009、无人袭击时不得被 pickNearestToOwner/explicit targetHandle 选中、境界内突越界立即 noop(out_of_autonomy_radius) 退场
    {
      let nowMs6p = 1_350_000;
      let move1012OutOnEquip = false;
      let hideFromResolve6p = false;
      const steveEnt6p = { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 15.0, y: 64, z: 0.5 } };
      const deadTarget = { id: 1008, name: 'zombie', type: 'mob', position: { x: 16.0, y: 64, z: 0.5 } };
      const selfAttacker = { id: 1009, name: 'zombie', type: 'mob', position: { x: 2.5, y: 64, z: 0.5 } };
      const outOfRadiusTarget = { id: 1010, name: 'skeleton', type: 'mob', position: { x: 15.5, y: 64, z: 0.5 } };
      const bot6p = makeCombatMockBot({
        withClient: true,
        items: [{ name: 'stone_sword', count: 1 }],
        players: { Steve: { username: 'Steve', entity: steveEnt6p } },
        entities: {
          201: steveEnt6p,
          1008: deadTarget,
          1009: selfAttacker,
        },
      });
      const origEquip6p = bot6p.equip.bind(bot6p);
      bot6p.equip = async (item, dest = 'hand') => {
        await origEquip6p(item, dest);
        if (move1012OutOnEquip && dest === 'hand' && bot6p._entities[1012]) {
          move1012OutOnEquip = false;
          bot6p._entities[1012].position = { x: 13.5, y: 64, z: 0.5 };
        }
      };
      const adapted6p = adaptMineflayerBot(bot6p);
      const cc6p = new CombatCoordinator({
        entityId: 'ent_r4_6p',
        now: () => nowMs6p,
        supervisor: new McSupervisor({ autonomyRadiusBlocks: 12, now: () => nowMs6p }),
        getAutonomyAnchor: () => ({ x: 0.5, y: 64, z: 0.5 }),
        guardRadiusOrBlock: () => null,
        maxViewDistance: () => 24,
        getBotRaw: () => bot6p,
        getAdaptedBot: () => adapted6p,
        getScopedBot: () => adapted6p,
        isOperational: () => true,
        isReflexActive: () => false,
        isWatchdogRecovering: () => false,
        getWatchdogRecoveryEpoch: () => 0,
        isUserAccount: (n) => n === 'Steve',
        isSelfSpeaker: (n) => n === bot6p.username,
        locateOwnerPlayer: () => {
          const p = bot6p._entities[201];
          if (!p) return null;
          const d = Math.hypot(p.position.x - bot6p.entity.position.x, p.position.y - bot6p.entity.position.y, p.position.z - bot6p.entity.position.z);
          return { handle: '201', name: 'Steve', position: { ...p.position }, distance: d };
        },
        selfPosition: () => ({ ...bot6p.entity.position }),
        resolveEntityPosition: (h) => (bot6p._entities[h] ? { ...bot6p._entities[h].position } : null),
        resolveEntityByHandleOrName: (ref) => (hideFromResolve6p ? null : (bot6p._entities[ref] ?? null)),
        withHandAction: (fn) => fn(),
        trackMoveOp: (fn) => fn(),
        executeGuardedStepBack: async () => ({ outcome: 'success' }),
        stopBotMovement: () => bot6p.clearControlStates(),
        safeDeactivateItem: () => bot6p.deactivateItem(),
        getActiveActivityName: () => 'gather',
        isForageActiveMode: () => false,
        getModeGeneration: () => 1,
        enqueueBehaviorOp: async (fn) => { await fn(); },
        suspendForageForCombat: async () => -1,
        resumeSuspendedForageAfterCombat: () => {},
        publishStateNow: () => {},
        emitActionRecord: () => {},
        emitMilestone: () => {},
        reportIsolatedError: (err) => { throw err; },
      });

      // Part 1: 独立验证 deadTarget(1008) 消散后不遮蔽 1009（steve=15.0m 距 1009 12.5m > 10m，pickNearestToOwner 无法捡回 1009）
      cc6p.handleOwnerEntityHurt(bot6p._entities[201], deadTarget, nowMs6p);
      delete bot6p._entities[1008];
      cc6p.recordBotHostileHit('1009', 'zombie', nowMs6p + 100);
      const evalCtx6p = cc6p.evaluateReadinessContext();
      assert.equal(
        evalCtx6p.readiness.recommendedTarget?.handle,
        '1009',
        `过期 ownerCombat.targetHandle 不得遮蔽自身袭击者 1009: ${JSON.stringify(evalCtx6p.readiness)}`,
      );
      assert.equal(cc6p.isReadyForSelfDefensePreempt(evalCtx6p), true);

      // Part 2a (R8-C-P1-3): Steve 保持 15.0（距 1009 12.5m > 10m 防 pickNearestToOwner 掩盖），超半径 1010 在 13.5m (>12m) -> validOwnerTarget 过滤，仍选 1009
      nowMs6p += 500;
      outOfRadiusTarget.position = { x: 13.5, y: 64, z: 0.5 };
      bot6p._entities[1010] = outOfRadiusTarget;
      cc6p.handleOwnerEntityHurt(bot6p._entities[201], outOfRadiusTarget, nowMs6p);
      cc6p.recordBotHostileHit('1009', 'zombie', nowMs6p + 50);
      const evalCtx6pRadius = cc6p.evaluateReadinessContext();
      assert.equal(
        evalCtx6pRadius.readiness.recommendedTarget?.handle,
        '1009',
        `超出自主半径的 ownerCombat.targetHandle 1010 不得遮蔽半径内 1009: ${JSON.stringify(evalCtx6pRadius.readiness)}`,
      );
      assert.equal(cc6p.isReadyForSelfDefensePreempt(evalCtx6pRadius), true);

      // Part 2c-1 (R8-C-P1-2 & R8-A-P1-2):
      // (2c-1a) 移近边界使 bot=11.0 距超半径 1010(13.0) 仅 2.0m <= 12m，关闭 ownerInCombat 并保留袭击者 1009(10.5) -> 验证 validExplicitTarget 自身半径过滤（不遮蔽 1009）
      // (2c-1b) 传半径内苦力怕显式句柄 1016 -> 不得遮蔽自身袭击者 1009
      nowMs6p += 15_000;
      bot6p._state.x = 11.0;
      selfAttacker.position = { x: 10.5, y: 64, z: 0.5 };
      outOfRadiusTarget.position = { x: 13.0, y: 64, z: 0.5 };
      cc6p.recordBotHostileHit('1009', 'zombie', nowMs6p);
      const ctxExplicitFallback6p = cc6p.evaluateReadinessContext({ targetHandle: '1010' });
      assert.equal(ctxExplicitFallback6p.ownerInCombat, false);
      assert.equal(
        ctxExplicitFallback6p.readiness.recommendedTarget?.handle,
        '1009',
        `近距越界 targetHandle='1010'(2m<=12m 但 12.5m>12m 自主半径) 须被 validExplicitTarget 过滤并回退 1009: ${JSON.stringify(ctxExplicitFallback6p.readiness)}`,
      );
      bot6p._entities[1016] = { id: 1016, name: 'creeper', type: 'mob', position: { x: 8.5, y: 64, z: 0.5 } };
      const ctxExplicitCreeper6p = cc6p.evaluateReadinessContext({ targetHandle: '1016' });
      assert.equal(
        ctxExplicitCreeper6p.readiness.recommendedTarget?.handle,
        '1009',
        `半径内苦力怕显式句柄 1016 不得遮蔽自身袭击者 1009: ${JSON.stringify(ctxExplicitCreeper6p.readiness)}`,
      );
      delete bot6p._entities[1016];

      // (2c-1c) 玩家/被动生物句柄或实体名字符串传入 targetHandle 时，resolveValidHostileTarget 须拒收并回退袭击者 1009
      steveEnt6p.position = { x: 8.5, y: 64, z: 0.5 };
      bot6p._entities[1018] = { id: 1018, name: 'pig', type: 'mob', position: { x: 8.5, y: 64, z: 0.5 } };
      for (const badExplicit of ['201', '1018', 'zombie']) {
        const ctxExplicitBad6p = cc6p.evaluateReadinessContext({ targetHandle: badExplicit });
        assert.equal(
          ctxExplicitBad6p.readiness.recommendedTarget?.handle,
          '1009',
          `非法显式 targetHandle='${badExplicit}' 不得遮蔽自身袭击者 1009: ${JSON.stringify(ctxExplicitBad6p.readiness)}`,
        );
      }
      delete bot6p._entities[1018];
      steveEnt6p.position = { x: 15.0, y: 64, z: 0.5 };

      bot6p._state.x = 0.5;
      selfAttacker.position = { x: 2.5, y: 64, z: 0.5 };
      outOfRadiusTarget.position = { x: 15.5, y: 64, z: 0.5 };

      // Part 2c-2 (R7-A-P1-1 & R8-A-P2-5 & R9-C 无旁观怪迁移 + nearestThreatPosition/nearestCreeperPosition + rawDistance 直测):
      // 空闲态（无袭击者且无主人交战）但旁观 1009 在场，传入超半径 targetHandle='1010' 或实体名 'zombie' 绝不可迁移至旁观 1009
      nowMs6p += 15_000;
      const ctxExplicitNoMigrate6p = cc6p.evaluateReadinessContext({ targetHandle: '1010' });
      assert.equal(
        ctxExplicitNoMigrate6p.readiness.recommendedTarget,
        null,
        `显式 targetHandle='1010' 越界且无袭击者/主人交战时绝不可误迁移到旁观敌怪 1009: ${JSON.stringify(ctxExplicitNoMigrate6p.readiness)}`,
      );
      const ctxExplicitNameNoMatch6p = cc6p.evaluateReadinessContext({ targetHandle: 'zombie' });
      assert.equal(
        ctxExplicitNameNoMatch6p.readiness.recommendedTarget,
        null,
        `空闲态传入实体名 targetHandle='zombie' 不得按名称误匹配旁观僵尸 1009: ${JSON.stringify(ctxExplicitNameNoMatch6p.readiness)}`,
      );
      const pureOutEvalRes = evaluateCombatReadiness({
        hp: 20,
        food: 20,
        heldItemName: 'stone_sword',
        hostiles: [{ handle: '999', name: 'zombie', distance: 20, position: { x: 20, y: 64, z: 0 } }],
        maxDistance: 12,
      });
      assert.equal(
        pureOutEvalRes.nearestThreatPosition,
        null,
        `超出 maxDistance=12 的远距 20m 怪不得写入 nearestThreatPosition: ${JSON.stringify(pureOutEvalRes)}`,
      );
      const pureOutCreeperRes = evaluateCombatReadiness({
        hp: 20,
        food: 20,
        heldItemName: 'stone_sword',
        hostiles: [{ handle: '998', name: 'creeper', distance: 20, position: { x: 20, y: 64, z: 0 } }],
        maxDistance: 12,
      });
      assert.equal(pureOutCreeperRes.nearestCreeperPosition, null, `超出 maxDistance=12 的 20m 苦力怕不得写入 nearestCreeperPosition: ${JSON.stringify(pureOutCreeperRes)}`);
      assert.equal(pureOutCreeperRes.nearestThreatPosition, null);
      const pureBoundaryRawRes = evaluateCombatReadiness({
        hp: 20,
        food: 20,
        heldItemName: 'stone_sword',
        hostiles: [{ handle: '997', name: 'zombie', distance: 12, rawDistance: 12.004, position: { x: 12, y: 64, z: 0 } }],
        maxDistance: 12,
      });
      assert.equal(pureBoundaryRawRes.hostilesWithin12, 0, `rawDistance=12.004 即使 distance=12 也不得计入 12m 内敌怪: ${JSON.stringify(pureBoundaryRawRes)}`);
      assert.equal(pureBoundaryRawRes.nearestThreatPosition, null);
      assert.equal(pureBoundaryRawRes.recommendedTarget, null);

      const pureBossCapRes = evaluateCombatReadiness({
        hp: 20,
        food: 20,
        heldItemName: 'stone_sword',
        hostiles: [{ handle: '996', name: 'warden', distance: 14, position: { x: 14, y: 64, z: 0 } }],
        maxDistance: 12,
        bossMaxDistance: 12,
      });
      assert.equal(pureBossCapRes.recommendedTarget, null, `bossMaxDistance=12 时 14m warden 不得命中: ${JSON.stringify(pureBossCapRes)}`);
      assert.equal(pureBossCapRes.nearestThreatPosition, null);
      assert.equal(pureBossCapRes.hostilesWithin12, 0);

      for (const withinAutonomy of [true, false]) {
        const pureSub12Res = evaluateCombatReadiness({
          hp: 20,
          food: 20,
          heldItemName: 'stone_sword',
          hostiles: [
            { handle: '995', name: 'zombie', distance: 10, position: { x: 10, y: 64, z: 0 } },
            { handle: '994', name: 'warden', distance: 10, position: { x: 10, y: 64, z: 0 } },
          ],
          maxDistance: 8,
          bossMaxDistance: 8,
          isTargetWithinRadius: () => withinAutonomy,
        });
        assert.equal(pureSub12Res.recommendedTarget, null, `maxDistance=8,bossMaxDistance=8 (within=${withinAutonomy}) 不得命中 10m 怪/Boss: ${JSON.stringify(pureSub12Res)}`);
        assert.equal(pureSub12Res.nearestThreatPosition, null);
        assert.equal(pureSub12Res.hostilesWithin12, 0);
        assert.equal(pureSub12Res.rawThreatScore, 0);
        assert.equal(pureSub12Res.reason.includes('8 格内'), true, `evalRadius 文案须反映 8 格上限: ${pureSub12Res.reason}`);
      }

      const pureSub8CreeperRes = evaluateCombatReadiness({
        hp: 20,
        food: 20,
        heldItemName: 'stone_sword',
        hostiles: [{ handle: '993', name: 'creeper', distance: 6, position: { x: 6, y: 64, z: 0 } }],
        maxDistance: 5,
        bossMaxDistance: 5,
      });
      assert.equal(pureSub8CreeperRes.creeperWithinRedline, false, `maxDistance=5 时 6m 苦力怕不得越窗触发红线: ${JSON.stringify(pureSub8CreeperRes)}`);
      assert.equal(pureSub8CreeperRes.nearestCreeperPosition, null);
      assert.equal(pureSub8CreeperRes.hostilesWithin8, 0);

      const pureScoreBracket45Res = evaluateCombatReadiness({
        hp: 20,
        food: 20,
        heldItemName: 'stone_sword',
        hostiles: [{ handle: '992', name: 'zombie', distance: 4.5, rawDistance: 4.504, position: { x: 4.504, y: 64, z: 0 } }],
        maxDistance: 12,
      });
      assert.equal(pureScoreBracket45Res.rawThreatScore, 1.8, `rawDistance=4.504 (>4.5) 必须走 1.0x 倍率 (1.8)，不得按舍入 4.5 走 1.15x (2.07): ${JSON.stringify(pureScoreBracket45Res)}`);

      const pureScoreBracket80Res = evaluateCombatReadiness({
        hp: 20,
        food: 20,
        heldItemName: 'stone_sword',
        hostiles: [{ handle: '991', name: 'zombie', distance: 8, rawDistance: 8.004, position: { x: 8.004, y: 64, z: 0 } }],
        maxDistance: 12,
      });
      assert.equal(pureScoreBracket80Res.rawThreatScore, 1.35, `rawDistance=8.004 (>8) 必须走 0.75x 倍率 (1.35): ${JSON.stringify(pureScoreBracket80Res)}`);
      assert.equal(pureScoreBracket80Res.hostilesWithin8, 0);

      const purePickedDistRes = evaluateCombatReadiness({
        hp: 20,
        food: 20,
        heldItemName: 'stone_sword',
        hostiles: [{ handle: '990', name: 'zombie', distance: 5, rawDistance: 5.374, position: { x: 5.374, y: 64, z: 0 } }],
        maxDistance: 12,
      });
      assert.equal(purePickedDistRes.recommendedTarget?.distance, 5.37, `recommendedTarget.distance 必须取 round2(evalDistance)=5.37 而非 5: ${JSON.stringify(purePickedDistRes.recommendedTarget)}`);

      // Part 2c-3 (R7-A-P2-3 & R8-A-P1-1 & R8-A-P2-4 & R9-C-P1-1 原值坐标/距离 + 低视距 ownEntityLookup 正负对照):
      // 1) 删除 1009，将 1010 置于 x=12.504（距锚点与自身均为 12.004 > 12），在空手且 resolveEntityByHandleOrName 返回 null 下严禁误入威胁
      // 2) 恢复持剑并将 bot 移至 x=5.0（距 1010 为 7.504m <= 12m），仍保持 hideFromResolve6p=true，实测 isTargetWithinRadius 与 resolveValidHostileTarget 走 ownEntityLookup 原值过滤与放行
      delete bot6p._entities[1009];
      outOfRadiusTarget.position = { x: 12.504, y: 64, z: 0.5 };
      hideFromResolve6p = true;
      const savedUnarmed6p = bot6p._items.splice(0);
      const ctxBoundaryRound6p = cc6p.evaluateReadinessContext();
      assert.equal(
        ctxBoundaryRound6p.readiness.recommendedTarget,
        null,
        `12.504 原值已越 12m 自主半径，不得因低视距回退舍入坐标而漏过: ${JSON.stringify(ctxBoundaryRound6p.readiness)}`,
      );
      assert.equal(
        ctxBoundaryRound6p.readiness.nearestThreatPosition,
        null,
        `12.504 原值已越 12m 真实距离且超自主半径，不得因 distance toFixed(2)=12.00 计入 nearestThreatPosition: ${JSON.stringify(ctxBoundaryRound6p.readiness)}`,
      );
      assert.equal(ctxBoundaryRound6p.shouldInterject, false);
      bot6p._items.push(...savedUnarmed6p);
      bot6p._state.x = 5.0;
      const ctxOwnLookupOut6p = cc6p.evaluateReadinessContext();
      assert.equal(
        ctxOwnLookupOut6p.readiness.recommendedTarget,
        null,
        `低视距 resolveEntityByHandleOrName=null 且自身距 1010 仅 7.504m 时，isTargetWithinRadius 必须经 ownEntityLookup 读取 12.504 原值拦截: ${JSON.stringify(ctxOwnLookupOut6p.readiness)}`,
      );
      bot6p._entities[1019] = { id: 1019, name: 'zombie', type: 'mob', position: { x: 8.0, y: 64, z: 0.5 } };
      const ctxOwnLookupIn6p = cc6p.evaluateReadinessContext({ targetHandle: '1019' });
      assert.equal(
        ctxOwnLookupIn6p.readiness.recommendedTarget?.handle,
        '1019',
        `低视距 resolveEntityByHandleOrName=null 下，自主半径内 targetHandle='1019' 必须经 ownEntityLookup 放行命中: ${JSON.stringify(ctxOwnLookupIn6p.readiness)}`,
      );
      delete bot6p._entities[1019];
      bot6p._state.x = 0.5;
      hideFromResolve6p = false;
      outOfRadiusTarget.position = { x: 15.5, y: 64, z: 0.5 };

      // Part 2b (R6-A-P1-1, R7-A-P1-2, R8-C-P2-1): Steve 移至 11.0 触发 owner_hurt(1010)
      // 1) 武装满血：不经 pickNearestToOwner 选回 1010，emptyOwnerDuel 抑制；
      // 2) 武装持剑 + hp=7（纯 skirmish_low_hp 非 unarmed）：超出 12m 且超自主半径的 1010 不得触发协同低血撤退；
      // 3) 空手 + hp=7：仍不得入威胁列表误撤退；
      // 4) refreshOwnerCrowding 遇双超半径怪(1010, 1015) 不得建立 owner_crowded
      steveEnt6p.position = { x: 11.0, y: 64, z: 0.5 };
      cc6p.handleOwnerEntityHurt(bot6p._entities[201], outOfRadiusTarget, nowMs6p);
      const ctxOnlyOut6p = cc6p.evaluateReadinessContext();
      assert.equal(
        ctxOnlyOut6p.readiness.recommendedTarget,
        null,
        `自主半径外唯一敌怪 1010 绝不可被 pickNearestToOwner 重新选为 recommendedTarget: ${JSON.stringify(ctxOnlyOut6p.readiness)}`,
      );
      assert.equal(ctxOnlyOut6p.shouldInterject, false, '场上仅余半径外主人目标 1010 时 emptyOwnerDuel 须抑制 shouldInterject');

      bot6p.health = 7;
      const ctxSkirmishLowHpOut6p = cc6p.evaluateReadinessContext();
      assert.equal(ctxSkirmishLowHpOut6p.readiness.action, 'engage', '无评估内敌怪时持剑 hp=7 绝不可触发 skirmish_low_hp');
      assert.equal(ctxSkirmishLowHpOut6p.readiness.nearestThreatPosition, null);
      assert.equal(ctxSkirmishLowHpOut6p.shouldInterject, false);

      const savedItems6p = bot6p._items.splice(0);
      const ctxOutLowHp6p = cc6p.evaluateReadinessContext();
      assert.equal(
        ctxOutLowHp6p.readiness.nearestThreatPosition,
        null,
        `超出自主半径且 >12m 的非 Boss 1010 不得计入 nearestThreatPosition: ${JSON.stringify(ctxOutLowHp6p.readiness)}`,
      );
      assert.equal(
        ctxOutLowHp6p.shouldInterject,
        false,
        `低血/空手下超出自主半径且 >12m 的 1010 不得触发误撤退介入: ${JSON.stringify(ctxOutLowHp6p.readiness)}`,
      );
      bot6p._items.push(...savedItems6p);
      bot6p.health = 20;

      bot6p._entities[1015] = { id: 1015, name: 'zombie', type: 'mob', position: { x: 15.2, y: 64, z: 0.8 } };
      nowMs6p += 15_000;
      cc6p.refreshOwnerCrowding(nowMs6p, { triggerForagePreempt: false });
      const ctxOutCrowding6p = cc6p.evaluateReadinessContext();
      assert.equal(
        ctxOutCrowding6p.ownerInCombat,
        false,
        `refreshOwnerCrowding 遇自主半径外双怪围主(1010, 1015) 不得误建 owner_crowded: ${JSON.stringify(ctxOutCrowding6p)}`,
      );
      delete bot6p._entities[1015];

      // Part 2d (R6-A-P1-1): 边界近距(<=3.2m) 目标在进入 attackHostileEntity 时突越自主半径 -> 必须立即 break 并返回 noop(out_of_autonomy_radius)，不得空转 12 轮误报 engaged
      nowMs6p += 20_000;
      delete bot6p._entities[1010];
      bot6p._state.x = 11.0;
      bot6p._state.z = 0.5;
      bot6p._entities[1012] = { id: 1012, name: 'zombie', type: 'mob', position: { x: 12.0, y: 64, z: 0.5 } };
      cc6p.recordBotHostileHit('1012', 'zombie', nowMs6p);
      move1012OutOnEquip = true;
      const boundaryRes6p = await cc6p.runCombatAssistLoop({
        getBot: () => adapted6p,
        checkAllowed: () => ({ ok: true }),
        makePrimCtx: (budgetMs, callSignal) => ({
          entityId: 'ent_r4_6p',
          remainingMs: budgetMs,
          now: nowMs6p,
          resolveEntityPosition: (h) => (bot6p._entities[h] ? { ...bot6p._entities[h].position } : null),
          checkAlive: () => (callSignal?.aborted ? { ok: false, reason: 'stop-behavior' } : { ok: true }),
          ...(callSignal ? { signal: callSignal } : {}),
        }),
        maxDurationMs: 2500,
      });
      assert.equal(boundaryRes6p.outcome, 'noop', `边界近距目标出界须立即以 noop 退场，不得空转误报 engaged: ${JSON.stringify(boundaryRes6p)}`);
      assert.equal(boundaryRes6p.reason, 'out_of_autonomy_radius');
      assert.equal(boundaryRes6p.attacksIssued, 0);
    }

    // 6q. A-P1-2: guard(guardRadius=12) 运行中主人在 15m 外交战（目标 2030 在 14.5m > guardRadius+1）且自身旁 3.0m 有僵尸 2031：
    // #isActiveMeleeCombatEngaged 须依靠近身 hostile 兜底返回 true，不触发 P1 on-threat-nearby 且正常击杀 2031
    {
      let nowMs6q = 1_400_000;
      const obs = [];
      const actions = [];
      let zomHp6q = 15;
      const steveEnt6q = { id: 101, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 15.0, y: 64, z: 0.5 } };
      const entities6q = {
        101: steveEnt6q,
        2030: { id: 2030, name: 'zombie', type: 'mob', position: { x: 14.5, y: 64, z: 0.5 } },
        2031: { id: 2031, name: 'zombie', type: 'mob', position: { x: 3.0, y: 64, z: 0.5 } },
      };
      const bot6q = makeCombatMockBot({
        withClient: true,
        items: [{ name: 'stone_sword', count: 1 }],
        players: { Steve: { username: 'Steve', entity: steveEnt6q } },
        entities: entities6q,
        onAttack: (target, ents) => {
          if (target?.id === 2031) {
            zomHp6q -= 5;
            if (zomHp6q <= 0) delete ents[2031];
          }
        },
      });
      const conn6q = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'GuardOwnerBiasBot' } },
        async () => bot6q,
      );
      await conn6q.connect();
      const rt6q = new CharacterRuntime({
        entityId: 'ent_r4_6q',
        username: 'GuardOwnerBiasBot',
        connection: conn6q,
        cerebellumBackend: null, // makeCombatMockBot pathfinder.setGoal 替身移动测试
        haltBarrier: new PerEntityHaltBarrier('ent_r4_6q'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runner,
        scriptStore: store,
        defaultViewDistance: 24,
        autonomyRadiusBlocks: 24,
        isUserAccount: (n) => n === 'Steve',
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 35,
        damageCoalesceMs: 10,
        onObservation: (o) => obs.push(o),
        onActionRecord: (r) => actions.push(r),
        now: () => nowMs6q,
      });
      try {
        await rt6q.runBehavior('guard', { guardRadius: 12, pollIntervalMs: 90 });
        const guardReady = await waitFor(
          () => rt6q.getStatus().activeBehavior?.behaviorName === 'guard',
          3000,
        );
        assert.equal(guardReady, true, '6q guard 必须就绪后再启动周期循环与主人受击事件');
        rt6q.startLoops();
        bot6q.emit('entityHurt', steveEnt6q, entities6q[2030]);
        await waitFor(() => bot6q._calls.attack.some((a) => a.id === 2031), 3000);
        await rt6q.pumpReflexNow();
        const killed2031 = await waitFor(() => !bot6q._entities[2031], 5000);
        assert.equal(killed2031, true, 'guard 须顺利击杀近身 3m 僵尸 2031');
        assert.equal(
          actions.some((a) => a.activityName === 'on-threat-nearby'),
          false,
          'guard 正在迎击近身 2031 时绝不可被 P1 on-threat-nearby 打断',
        );
        assert.equal(
          obs.some((o) => o.meta?.reason === 'reflex-loop-paused' || String(o.text ?? '').includes('reflex-loop-paused')),
          false,
          'guard 近身交战不得触发 reflex-loop-paused',
        );
      } finally {
        bot6q._disposeTimers();
        await rt6q.dispose();
        await conn6q.disconnect();
      }
    }

    // 6r. R5-P1-2 & R6 (A-P1-2, A-P1-3, C-P1-1):
    // Part 1: 显式 { maxDistance: 12 } 空对峙（含空手 0 威胁）emptyOwnerDuel 抑制；Part 2: owner_crowded 零威胁不退步、noop 不触发 onEngageStart；
    // Part 3: 正例真正接敌触发 onEngageStart === 1；Part 4: CharacterRuntime API 桥接下看门狗恢复期 noop combatAssist 不误杀看门狗
    {
      let nowMs6r = 1_450_000;
      let stepBackCalls6r = 0;
      let viewDist6r = 24;
      let customFollowGuard6r = null;
      const steveEnt6r = { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 15.0, y: 64, z: 0.5 } };
      const distantZom6r = { id: 1011, name: 'zombie', type: 'mob', position: { x: 16.0, y: 64, z: 0.5 } };
      const bot6r = makeCombatMockBot({
        withClient: true,
        items: [], // 空手：0 威胁下 action === 'retreat' 但 nearestThreatPosition === null
        players: { Steve: { username: 'Steve', entity: steveEnt6r } },
        entities: {
          201: steveEnt6r,
          1011: distantZom6r,
        },
        onAttack: (target, ents) => {
          if (target?.id === 1011) {
            delete ents[1011];
          }
        },
      });
      const adapted6r = adaptMineflayerBot(bot6r);
      const cc6rDeps = {
        entityId: 'ent_r5_6r',
        now: () => nowMs6r,
        supervisor: new McSupervisor({ autonomyRadiusBlocks: 32, now: () => nowMs6r }),
        getAutonomyAnchor: () => ({ x: 0.5, y: 64, z: 0.5 }),
        guardRadiusOrBlock: (act, pos) => (customFollowGuard6r ? customFollowGuard6r(act, pos) : null),
        maxViewDistance: () => viewDist6r,
        getBotRaw: () => bot6r,
        getAdaptedBot: () => adapted6r,
        getScopedBot: () => adapted6r,
        isOperational: () => true,
        isReflexActive: () => false,
        isWatchdogRecovering: () => false,
        getWatchdogRecoveryEpoch: () => 0,
        isUserAccount: (n) => n === 'Steve',
        isSelfSpeaker: (n) => n === bot6r.username,
        locateOwnerPlayer: () => {
          const p = bot6r._entities[201];
          if (!p) return null;
          const d = Math.hypot(p.position.x - bot6r.entity.position.x, p.position.y - bot6r.entity.position.y, p.position.z - bot6r.entity.position.z);
          return { handle: '201', name: 'Steve', position: { ...p.position }, distance: d };
        },
        selfPosition: () => ({ ...bot6r.entity.position }),
        resolveEntityPosition: (h) => (bot6r._entities[h] ? { ...bot6r._entities[h].position } : null),
        resolveEntityByHandleOrName: (ref) => bot6r._entities[ref] ?? null,
        withHandAction: (fn) => fn(),
        trackMoveOp: (fn) => fn(),
        executeGuardedStepBack: async () => {
          stepBackCalls6r += 1;
          return { outcome: 'success' };
        },
        stopBotMovement: () => bot6r.clearControlStates(),
        safeDeactivateItem: () => bot6r.deactivateItem(),
        getActiveActivityName: () => 'gather',
        isForageActiveMode: () => false,
        getModeGeneration: () => 1,
        enqueueBehaviorOp: async (fn) => { await fn(); },
        suspendForageForCombat: async () => -1,
        resumeSuspendedForageAfterCombat: () => {},
        publishStateNow: () => {},
        emitActionRecord: () => {},
        emitMilestone: () => {},
        reportIsolatedError: (err) => { throw err; },
      };
      const cc6r = new CombatCoordinator(cc6rDeps);

      // Part 1: emptyOwnerDuel 抑制空对峙（含空手 0 威胁）
      cc6r.handleOwnerEntityHurt(steveEnt6r, distantZom6r, nowMs6r);
      delete bot6r._entities[1011];
      const emptyNarrow = cc6r.evaluateReadinessContext({ maxDistance: 12 });
      assert.equal(emptyNarrow.readiness.action, 'retreat');
      assert.equal(emptyNarrow.readiness.nearestThreatPosition, null);
      assert.equal(emptyNarrow.shouldInterject, false, '0 威胁下即便传入 maxDistance=12 且空手，emptyOwnerDuel 仍须抑制 shouldInterject 避免空转退避');

      let engageStarted6r = 0;
      const makeCtx6r = (budgetMs, callSignal) => ({
        entityId: 'ent_r5_6r',
        remainingMs: budgetMs,
        now: nowMs6r,
        resolveEntityPosition: (h) => (bot6r._entities[h] ? { ...bot6r._entities[h].position } : null),
        checkAlive: () => (callSignal?.aborted ? { ok: false, reason: 'stop-behavior' } : { ok: true }),
        ...(callSignal ? { signal: callSignal } : {}),
      });
      const noopRes6r = await cc6r.runCombatAssistLoop({
        getBot: () => adapted6r,
        checkAllowed: () => ({ ok: true }),
        makePrimCtx: makeCtx6r,
        maxDurationMs: 2000,
        onEngageStart: () => {
          engageStarted6r += 1;
        },
      });
      assert.equal(noopRes6r.outcome, 'noop');
      assert.equal(engageStarted6r, 0, 'runCombatAssistLoop 返回 noop(no_combat_trigger) 时绝不可触发 onEngageStart');

      // Part 2 (R6-A-P1-2 & A-P1-3): 12-20m owner_crowded 且自身 12m 内 0 威胁、空手：
      // 绝不向 15m 被围攻主人倒退 3 格，也不得触发 onEngageStart，返回 noop(no_threat_in_range)
      nowMs6r += 15_000;
      bot6r._entities[1013] = { id: 1013, name: 'zombie', type: 'mob', position: { x: 16.0, y: 64, z: 0.5 } };
      bot6r._entities[1014] = { id: 1014, name: 'zombie', type: 'mob', position: { x: 16.4, y: 64, z: 0.8 } };
      cc6r.refreshOwnerCrowding(nowMs6r, { triggerForagePreempt: false });
      const crowdNoThreatRes = await cc6r.runCombatAssistLoop({
        getBot: () => adapted6r,
        checkAllowed: () => ({ ok: true }),
        makePrimCtx: makeCtx6r,
        maxDurationMs: 2000,
        onEngageStart: () => {
          engageStarted6r += 1;
        },
      });
      assert.equal(crowdNoThreatRes.outcome, 'noop', `owner_crowded 零近距威胁时不得空转撤步: ${JSON.stringify(crowdNoThreatRes)}`);
      assert.equal(crowdNoThreatRes.reason, 'no_threat_in_range');
      assert.equal(crowdNoThreatRes.retreats, 0);
      assert.equal(stepBackCalls6r, 0, 'owner_crowded 0 威胁绝不可向主人怪群方向 stepBack');
      assert.equal(engageStarted6r, 0, 'noop(no_threat_in_range) 绝不可触发 onEngageStart');

      // Part 3 (R6-C-P1-1 正例): 恢复真实目标 1011 与武器后，maxDistance=12 放行协战，且实际接战时触发 onEngageStart === 1
      delete bot6r._entities[1013];
      delete bot6r._entities[1014];
      nowMs6r += 20_000;
      bot6r._entities[1011] = distantZom6r;
      bot6r._items.push({ name: 'stone_sword', count: 1, slot: 36 });
      cc6r.handleOwnerEntityHurt(steveEnt6r, distantZom6r, nowMs6r);
      const liveNarrow = cc6r.evaluateReadinessContext({ maxDistance: 12 });
      assert.equal(liveNarrow.shouldInterject, true, '扩展协战半径内存在真实目标 1011 时，显式 maxDistance=12 仍须放行协战');
      distantZom6r.position = { x: 2.3, y: 64, z: 0.5 };
      const engageRes6r = await cc6r.runCombatAssistLoop({
        getBot: () => adapted6r,
        checkAllowed: () => ({ ok: true }),
        makePrimCtx: makeCtx6r,
        maxDurationMs: 3000,
        onEngageStart: () => {
          engageStarted6r += 1;
        },
      });
      assert.equal(engageRes6r.outcome, 'engaged');
      assert.equal(engageRes6r.attacksIssued, 1);
      assert.equal(engageStarted6r, 1, '真实接战启动时必须准确触发 1 次 onEngageStart');

      // Part 3b (R8-A-P1-3 & R9-A-P1-2 & R9-A-P1-1):
      // 1) viewDist=24 下 14m(<=16m) 自主半径内 warden 显式 targetHandle 保留命中；
      // 2) viewDist=8 时 Boss 豁免受视距上限截断，12m warden 不得命中或写入威胁；
      // 3) recentAttacker 处于 +12.004m（distance 舍入为 12）时须凭 rawDistance 扩窗自卫且不泄露 rawDistance 字段
      bot6r._entities[1017] = { id: 1017, name: 'warden', type: 'mob', position: { x: 14.5, y: 64, z: 0.5 } };
      nowMs6r += 20_000;
      const ctxBossExplicit6r = cc6r.evaluateReadinessContext({ targetHandle: '1017' });
      assert.equal(
        ctxBossExplicit6r.readiness.recommendedTarget?.handle,
        '1017',
        `12m<dist<=16m 自主半径内 Boss 显式 targetHandle 必须豁免 12m 上限保留命中: ${JSON.stringify(ctxBossExplicit6r.readiness)}`,
      );
      viewDist6r = 8;
      bot6r._entities[1017].position = { x: 12.5, y: 64, z: 0.5 };
      const ctxBossViewCapped6r = cc6r.evaluateReadinessContext({ targetHandle: '1017' });
      assert.equal(
        ctxBossViewCapped6r.readiness.recommendedTarget,
        null,
        `viewDist=8 时 12m warden 超出视距上限，Boss 豁免不得越权放行: ${JSON.stringify(ctxBossViewCapped6r.readiness)}`,
      );
      assert.equal(ctxBossViewCapped6r.readiness.nearestThreatPosition, null);

      // P1-3(a): 视距内存在 3m 袭击者 1020 时，超视距显式 Boss 句柄 1017 必须被 withinTargetCap 裁切而回退命中 1020
      bot6r._entities[1020] = { id: 1020, name: 'zombie', type: 'mob', position: { x: 3.5, y: 64, z: 0.5 } };
      cc6r.recordBotHostileHit('1020', 'zombie', nowMs6r);
      const ctxBossFallbackView6r = cc6r.evaluateReadinessContext({ targetHandle: '1017' });
      assert.equal(
        ctxBossFallbackView6r.readiness.recommendedTarget?.handle,
        '1020',
        `viewDist=8 下 12m Boss 句柄 1017 必须被 withinTargetCap 截断，绝不可遮蔽视距内袭击者 1020: ${JSON.stringify(ctxBossFallbackView6r.readiness)}`,
      );
      delete bot6r._entities[1020];
      nowMs6r += 30_000;

      // P1-3(b): expandedReadiness 必须透传 bossMaxDistance，viewDist=10 时 12m warden 作为主人目标在窄窗 maxDistance=6 下不可漏过扩窗空对峙抑制
      viewDist6r = 10;
      steveEnt6r.position = { x: 9.0, y: 64, z: 0.5 };
      cc6r.handleOwnerEntityHurt(steveEnt6r, bot6r._entities[1017], nowMs6r);
      const ctxExpandedBossCap6r = cc6r.evaluateReadinessContext({ maxDistance: 6 });
      assert.equal(ctxExpandedBossCap6r.readiness.recommendedTarget, null, `expandedReadiness 透传 bossMaxDistance=10 后，12m warden 不得在 viewDist=10 下漏判命中: ${JSON.stringify(ctxExpandedBossCap6r.readiness)}`);
      assert.equal(ctxExpandedBossCap6r.shouldInterject, false, 'viewDist=10 时仅余 12m warden 触发 owner_hurt 仍须被 emptyOwnerDuel 抑制');
      steveEnt6r.position = { x: 15.0, y: 64, z: 0.5 };
      viewDist6r = 24;
      delete bot6r._entities[1017];
      nowMs6r += 30_000;

      const selfX6r = bot6r.entity.position.x;
      bot6r._entities[1018] = {
        id: 1018,
        name: 'skeleton',
        type: 'mob',
        position: { x: selfX6r + 12.004, y: 64, z: 0.5 },
      };
      cc6r.recordBotHostileHit('1018', 'skeleton', nowMs6r);
      const ctxRecentRaw6r = cc6r.evaluateReadinessContext();
      assert.equal(ctxRecentRaw6r.recentAttacker?.handle, '1018');
      assert.equal(ctxRecentRaw6r.recentAttacker?.distance, 12);
      assert.equal(
        Object.hasOwn(ctxRecentRaw6r.recentAttacker ?? {}, 'rawDistance'),
        false,
        `RecentAttackerSummary 公开字段不得泄露内部 rawDistance: ${JSON.stringify(ctxRecentRaw6r.recentAttacker)}`,
      );
      assert.equal(
        Object.hasOwn(ctxRecentRaw6r.recentAttacker ?? {}, 'isBoss'),
        false,
        `RecentAttackerSummary 公开字段不得泄露内部 isBoss: ${JSON.stringify(ctxRecentRaw6r.recentAttacker)}`,
      );
      assert.equal(
        ctxRecentRaw6r.readiness.recommendedTarget?.handle,
        '1018',
        `12.004m 近期袭击者虽然舍入 distance=12，仍须凭 rawDistance 扩窗并保持 recommendedTarget 命中: ${JSON.stringify(ctxRecentRaw6r.readiness)}`,
      );
      assert.equal(ctxRecentRaw6r.shouldInterject, true);
      assert.equal(cc6r.isReadyForSelfDefensePreempt(ctxRecentRaw6r), true);
      delete bot6r._entities[1018];

      // R10 P1-2: 窄窗 maxDistance=12 下，15m 非 Boss recentAttacker 不可作为 preferredHandle 压制窗口内 3m 敌怪；但 14m Boss recentAttacker 保留 16m 豁免
      nowMs6r += 30_000;
      bot6r._entities[1021] = { id: 1021, name: 'skeleton', type: 'mob', position: { x: 15.5, y: 64, z: 0.5 } };
      bot6r._entities[1022] = { id: 1022, name: 'zombie', type: 'mob', position: { x: 3.5, y: 64, z: 0.5 } };
      cc6r.recordBotHostileHit('1021', 'skeleton', nowMs6r);
      const ctxNarrowRecentCap6r = cc6r.evaluateReadinessContext({ maxDistance: 12 });
      assert.equal(ctxNarrowRecentCap6r.recentAttacker?.handle, '1021');
      assert.equal(ctxNarrowRecentCap6r.shouldInterject, true);
      assert.equal(
        ctxNarrowRecentCap6r.readiness.recommendedTarget?.handle,
        '1022',
        `maxDistance=12 时 15m 非 Boss 袭击者 1021 不得压制 3m 僵尸 1022: ${JSON.stringify(ctxNarrowRecentCap6r.readiness)}`,
      );
      bot6r._entities[1021] = { id: 1021, name: 'warden', type: 'mob', position: { x: 14.5, y: 64, z: 0.5 } };
      cc6r.recordBotHostileHit('1021', 'warden', nowMs6r);
      const ctxNarrowRecentBoss6r = cc6r.evaluateReadinessContext({ maxDistance: 12 });
      assert.equal(
        ctxNarrowRecentBoss6r.readiness.recommendedTarget?.handle,
        '1021',
        `maxDistance=12 时 14m Boss 袭击者 1021 必须保留 16m 豁免命中: ${JSON.stringify(ctxNarrowRecentBoss6r.readiness)}`,
      );
      delete bot6r._entities[1021];
      delete bot6r._entities[1022];

      // R10 P2-2 & R11-C-P1-1: #peekRecentHostileAttacker 非有限坐标守卫可独立证伪对照
      // 1) y=NaN 穿透 horizontalDistance（3.0m<=32m 必过 checkWithinAutonomyRadius），依赖 ep/dist 有限性守卫返回 null
      // 2) autonomyRadiusBlocks=null（生产默认）下 x=NaN 跳过自主半径检查，仍被守卫返回 null
      // 3) 合法坐标先正例命中 1023，再置 selfPos.x=NaN 验证自身非有限坐标安全返回 null 且 finally 复位
      nowMs6r += 30_000;
      bot6r._entities[1023] = { id: 1023, name: 'zombie', type: 'mob', position: { x: 3.5, y: Number.NaN, z: 0.5 } };
      cc6r.recordBotHostileHit('1023', 'zombie', nowMs6r);
      const ctxNanYRecent6r = cc6r.evaluateReadinessContext();
      assert.equal(ctxNanYRecent6r.recentAttacker, null, 'y=NaN 穿透 2D 自主半径后仍须被 #peekRecentHostileAttacker 有限数守卫拦截');

      const cc6rNoRad = new CombatCoordinator({
        ...cc6rDeps,
        supervisor: new McSupervisor({ autonomyRadiusBlocks: null, now: () => nowMs6r }),
        getAutonomyAnchor: () => null,
      });
      bot6r._entities[1023].position = { x: Number.NaN, y: 64, z: 0.5 };
      cc6rNoRad.recordBotHostileHit('1023', 'zombie', nowMs6r);
      const ctxNanNoRadRecent6r = cc6rNoRad.evaluateReadinessContext();
      assert.equal(ctxNanNoRadRecent6r.recentAttacker, null, 'autonomyRadiusBlocks=null 下 x=NaN 袭击者必须被有限数守卫拦截返回 null');

      bot6r._entities[1023].position = { x: 3.5, y: 64, z: 0.5 };
      cc6r.recordBotHostileHit('1023', 'zombie', nowMs6r);
      assert.equal(
        cc6r.evaluateReadinessContext().recentAttacker?.handle,
        '1023',
        '有限坐标恢复后 1023 必须正常命中作为 selfPos 守卫前置正例对照',
      );
      try {
        bot6r._state.x = Number.NaN;
        assert.equal(
          cc6r.evaluateReadinessContext().recentAttacker,
          null,
          'selfPos.x=NaN 时 #peekRecentHostileAttacker 必须安全返回 null',
        );
      } finally {
        bot6r._state.x = selfX6r;
      }
      delete bot6r._entities[1023];

      // R10 P2-1: runCombatAssistLoop 在 follow 前的 guardRadiusOrBlock('follow', ...) 必须传入未舍入原始实体坐标
      nowMs6r += 30_000;
      bot6r._entities[1024] = { id: 1024, name: 'zombie', type: 'mob', position: { x: 8.985, y: 64, z: 8.985 } };
      cc6r.recordBotHostileHit('1024', 'zombie', nowMs6r);
      let capturedFollowGuardPos6r = null;
      customFollowGuard6r = (_act, pos) => {
        capturedFollowGuardPos6r = pos;
        return { ok: false, reason: 'out_of_autonomy_radius' };
      };
      const followRawGuardRes6r = await cc6r.runCombatAssistLoop({
        getBot: () => adapted6r,
        checkAllowed: () => ({ ok: true }),
        makePrimCtx: makeCtx6r,
        maxDurationMs: 2000,
      });
      assert.equal(followRawGuardRes6r.outcome, 'noop');
      assert.equal(followRawGuardRes6r.reason, 'out_of_autonomy_radius');
      assert.ok(capturedFollowGuardPos6r !== null, 'follow 前必须触发 guardRadiusOrBlock 预检');
      assert.equal(
        capturedFollowGuardPos6r.x === 8.985 && capturedFollowGuardPos6r.z === 8.985,
        true,
        `guardRadiusOrBlock('follow', ...) 必须接收未舍入原始坐标 (8.985, 8.985) 而非舍入坐标: ${JSON.stringify(capturedFollowGuardPos6r)}`,
      );
      customFollowGuard6r = null;
      delete bot6r._entities[1024];
      nowMs6r += 30_000;

      // Part 4 (R6-C-P1-1 生产桥接端到端): CharacterRuntime api.actions.combatAssist() 在看门狗恢复期命中 noop(no_threat_in_range) 不得中止看门狗或清移动状态
      let nowMs6rWd = 1_500_000;
      let holdLook6r = false;
      let lookEntered6r = false;
      let releaseLook6rGate = null;
      const probeLogs6r = [];
      const steve6rWd = { id: 201, name: 'player', username: 'Steve', displayName: 'Steve', type: 'player', position: { x: 15.0, y: 64, z: 0.5 } };
      const bot6rWd = makeCombatMockBot({
        items: [{ name: 'stone_sword', count: 1 }],
        players: { Steve: { username: 'Steve', entity: steve6rWd } },
        entities: {
          201: steve6rWd,
          1021: { id: 1021, name: 'zombie', type: 'mob', position: { x: 16.0, y: 64, z: 0.5 } },
          1022: { id: 1022, name: 'zombie', type: 'mob', position: { x: 16.4, y: 64, z: 0.8 } },
        },
      });
      const origLook6r = bot6rWd.look.bind(bot6rWd);
      bot6rWd.look = async (yaw, pitch, force) => {
        if (holdLook6r) {
          holdLook6r = false;
          lookEntered6r = true;
          await new Promise((resolve) => {
            releaseLook6rGate = resolve;
          });
        }
        return await origLook6r(yaw, pitch, force);
      };
      const conn6rWd = new McConnection(
        { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'WdNoopBot' } },
        async () => bot6rWd,
      );
      await conn6rWd.connect();
      const wrapRunner6r = {
        start: (code, params, bridge, startOpts) => {
          const origOnLog = bridge.onLog;
          return runner.start(
            code,
            params,
            {
              ...bridge,
              onLog: (msg) => {
                probeLogs6r.push(String(msg));
                origOnLog?.(msg);
              },
            },
            startOpts,
          );
        },
      };
      const repGatherNoop = await store.replace('ent_r6_wd_noop', 'gather', `
        export const meta = { name: 'gather', description: 'wd noop combatAssist probe', params: {} };
        export async function run(api) {
          let probed = false;
          while (!api.aborted) {
            const v = await api.sense.vitals();
            if (!probed && (v?.food ?? 20) < 19) {
              probed = true;
              const res = await api.actions.combatAssist({ maxDurationMs: 2000 });
              api.log('COMBAT_NOOP:' + String(res?.outcome) + ':' + String(res?.reason));
            }
            await api.sleep(30);
          }
          return { ok: true };
        }
      `, 'r6 watchdog noop combatAssist probe');
      assert.equal(repGatherNoop.ok, true);
      const rt6rWd = new CharacterRuntime({
        entityId: 'ent_r6_wd_noop',
        username: 'WdNoopBot',
        connection: conn6rWd,
        cerebellumBackend: null, // makeCombatMockBot pathfinder.setGoal 替身移动测试
        haltBarrier: new PerEntityHaltBarrier('ent_r6_wd_noop'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: wrapRunner6r,
        scriptStore: store,
        defaultViewDistance: 24,
        autonomyRadiusBlocks: 24,
        isUserAccount: (n) => n === 'Steve',
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 6000,
        stuckTimeoutMs: 200,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 10,
        now: () => nowMs6rWd,
      });
      try {
        await rt6rWd.runBehavior('gather', {});
        await waitFor(() => rt6rWd.getStatus().activeBehavior?.behaviorName === 'gather');

        const clearsBeforeNoop = bot6rWd._calls.clearControlStates;
        bot6rWd.food = 18;
        assert.equal(
          await waitFor(() => probeLogs6r.some((m) => m.includes('COMBAT_NOOP:noop:no_threat_in_range')), 3000),
          true,
          `gather 内调用 api.actions.combatAssist 必须返回 noop:no_threat_in_range，logs=${JSON.stringify(probeLogs6r)}`,
        );
        assert.equal(
          bot6rWd._calls.clearControlStates,
          clearsBeforeNoop,
          'api.actions.combatAssist 返回 noop(no_threat_in_range) 时绝不可触发 stopBotMovement',
        );
      } finally {
        releaseLook6rGate?.();
        bot6rWd._disposeTimers();
        await rt6rWd.dispose();
        await conn6rWd.disconnect();
      }
    }

    // 6s. R7-B-P2-1 & R7-C-P2-2: 真实内置 gather.js 沙箱单测（combatAssist 返回 retreat 跳过 inventory 直接 continue；engaged 后 sleep(150) 期间 abort 须按 6 字段 aborted 返回）
    {
      const gatherDef = loadBuiltinBehaviors().find((b) => b.name === 'gather');
      assert.ok(gatherDef, 'builtin behaviors 必须包含 gather');
      let invCalls = 0;
      let assistCalls = 0;
      let gatherHandle = null;
      gatherHandle = runner.start(
        gatherDef.code,
        { blockName: 'oak_log', targetCount: 1, pollIntervalMs: 40 },
        {
          sense: {
            vitals: async () => ({
              readable: true,
              hp: 20,
              food: 20,
              isSleeping: false,
              position: { x: 0.5, y: 64, z: 0.5 },
            }),
            combatReadiness: async () => ({ shouldInterject: true }),
            inventory: async () => {
              invCalls += 1;
              return { readable: true, emptySlots: 20, items: [] };
            },
            findBlock: async () => ({ found: false }),
          },
          actions: {
            combatAssist: async () => {
              assistCalls += 1;
              if (assistCalls === 1) {
                return { ok: true, outcome: 'retreat', retreats: 1 };
              }
              setTimeout(() => {
                void gatherHandle?.stop({ hard: false, reason: 'test-abort', graceMs: 250 });
              }, 40);
              return { ok: true, outcome: 'engaged', attacksIssued: 1 };
            },
            stopMove: async () => ({ ok: true }),
          },
        },
        { timeoutMs: 5000, stopGraceMs: 250 },
      );
      const gatherRes = await gatherHandle.done;
      assert.equal(gatherRes.status, 'stopped', `gather.js abort 退出应按 stopped 结算并返回 6 字段 output: ${JSON.stringify(gatherRes)}`);
      assert.equal(gatherRes.stopReason, 'test-abort');
      assert.equal(assistCalls, 2, 'gather.js 在 retreat 后须 sleep(150) 并 continue 到第 2 轮再次调用 combatAssist');
      assert.equal(invCalls, 0, 'retreat 后 continue 与 engaged sleep(150) 期间中止均不得再落入 inventory() 采集阶段');
      assert.deepEqual(gatherRes.output, {
        ok: false,
        outcome: 'aborted',
        reason: 'aborted',
        gathered: 0,
        pickedDrops: 0,
        craftedTools: [],
      });
    }
  });

  await test('批 3A 回归：Boss(末影龙/凋灵/末地水晶)放行、弓弩梯队/空手溺尸修复、战力覆盖开关、allowNeutral 与护图腾', async () => {
    const { HOSTILE_MOB_NAMES, classifyMcEntity } = await importDist('connection/bot-session.js');
    const { attackHostileEntity, defendWithShield } = await importDist('primitives/world.js');
    const { classifyWeaponTier } = await importDist('primitives/combat-readiness.js');

    for (const bossName of ['ender_dragon', 'wither', 'end_crystal']) {
      assert.equal(HOSTILE_MOB_NAMES.has(bossName), true);
    }
    assert.equal(classifyMcEntity({ name: 'end_crystal', type: 'object' }), 'hostileMob');
    assert.equal(classifyMcEntity({ name: 'ender_dragon', type: 'mob' }), 'hostileMob');

    // 纯弓箭手不应算作 unarmed；空手溺尸不应算远程；满装打劫掠兽应 engage
    assert.equal(classifyWeaponTier('bow').tier, 3);
    assert.equal(classifyWeaponTier('crossbow').tier, 3);
    const bowOnlyRes = evaluateCombatReadiness({
      hp: 20,
      food: 20,
      heldItemName: 'bow',
      hostiles: [{ handle: 'z1', name: 'zombie', distance: 5 }],
    });
    assert.equal(bowOnlyRes.action, 'engage');
    const twoDrownedRes = evaluateCombatReadiness({
      hp: 20,
      food: 20,
      heldItemName: 'iron_sword',
      hostiles: [
        { handle: 'd1', name: 'drowned', distance: 5 },
        { handle: 'd2', name: 'drowned', distance: 6 },
      ],
    });
    assert.notEqual(twoDrownedRes.hardRedline, 'ranged_without_shield');
    const ravagerGeared = evaluateCombatReadiness({
      hp: 20,
      food: 20,
      heldItemName: 'diamond_sword',
      offHandItemName: 'shield',
      equippedArmorNames: ['diamond_helmet', 'diamond_chestplate', 'diamond_leggings', 'diamond_boots'],
      hostiles: [{ handle: 'r1', name: 'ravager', distance: 4 }],
    });
    assert.equal(ravagerGeared.action, 'engage');

    // ignoreDanger: true 统一覆盖红线 / 苦力怕 / Boss 接敌限制
    const overrideRes = evaluateCombatReadiness({
      hp: 5,
      food: 20,
      heldItemName: 'diamond_sword',
      ignoreDanger: true,
      hostiles: [
        { handle: 'c1', name: 'creeper', distance: 4, isCreeper: true },
        { handle: 'w1', name: 'wither', distance: 10 },
      ],
    });
    assert.equal(overrideRes.action, 'engage');
    assert.ok(overrideRes.hardRedlines.includes('low_hp'));

    // attackHostileEntity 仅宿主 ignoreDanger: true 放行末影人，沙箱传参不得伪造提权，仍永禁玩家
    const attacked = [];
    const atkEntities = {
      1: { id: 1, name: 'enderman', type: 'hostile', position: new Vec3(2.0, 64, 0.5) },
      2: { id: 2, name: 'player', username: 'Steve', type: 'player', position: new Vec3(2.0, 64, 0.5) },
    };
    const atkBot = {
      entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0 },
      entities: atkEntities,
      entityById: (id) => atkEntities[id] ?? null,
      inventory: { items: () => [], slots: [] },
      lookAt: async () => {},
      attack: async (ent) => attacked.push(ent.name),
      setControlState: () => {},
    };
    const okCtx = { checkAlive: () => ({ ok: true }), remainingMs: 3000, now: Date.now() };
    assert.equal((await attackHostileEntity(atkBot)({ handle: '1' }, okCtx)).reason, 'forbidden_target_category');
    assert.equal((await attackHostileEntity(atkBot)({ handle: '1', allowNeutral: true, allowAnyNonPlayerMob: true }, okCtx)).reason, 'forbidden_target_category');
    assert.equal((await attackHostileEntity(atkBot, { ignoreDanger: true })({ handle: '1' }, okCtx)).outcome, 'success');
    assert.equal((await attackHostileEntity(atkBot, { ignoreDanger: true })({ handle: '2' }, okCtx)).reason, 'forbidden_target_category');
    assert.deepEqual(attacked, ['enderman']);

    // defendWithShield 默认不顶掉副手不死图腾
    const totemSlots = [];
    totemSlots[45] = { name: 'totem_of_undying', count: 1, slot: 45 };
    const totemBot = {
      inventory: { slots: totemSlots, items: () => [{ name: 'shield', count: 1 }] },
      itemByName: (n) => (n === 'shield' ? { name: 'shield', count: 1 } : null),
      equip: async () => {},
      activateItem: () => {},
    };
    const shieldTotemRes = await defendWithShield(totemBot)({}, okCtx);
    assert.equal(shieldTotemRes.outcome, 'failure');
    assert.equal(shieldTotemRes.reason, 'offhand_totem_preserved');

    // 批 4 松绑：显式 targetHandle 支持苦力怕目标；retreat 红线下仍先询问已挂载 combat_assist 战术
    let customAssistCalled = false;
    const ccLooseEntities = {
      10: { id: 10, name: 'creeper', type: 'mob', position: new Vec3(4.0, 64, 0.5), health: 20 },
    };
    const ccLooseBot = makeCombatMockBot({
      position: { x: 0.5, y: 64, z: 0.5 },
      health: 6,
      food: 20,
      items: [{ name: 'iron_sword', count: 1 }],
      entities: ccLooseEntities,
    });
    const ccLooseAdapted = adaptMineflayerBot(ccLooseBot);
    const ccLoose = new CombatCoordinator({
      entityId: 'ent_batch4_loose',
      now: () => 2_000_000,
      supervisor: new McSupervisor({ now: () => 2_000_000 }),
      getAutonomyAnchor: () => null,
      guardRadiusOrBlock: () => null,
      maxViewDistance: () => 24,
      getBotRaw: () => ccLooseBot,
      getAdaptedBot: () => ccLooseAdapted,
      getScopedBot: () => ccLooseAdapted,
      isOperational: () => true,
      isReflexActive: () => false,
      isWatchdogRecovering: () => false,
      getWatchdogRecoveryEpoch: () => 0,
      isUserAccount: () => false,
      isSelfSpeaker: (n) => n === ccLooseBot.username,
      locateOwnerPlayer: () => null,
      selfPosition: () => ({ ...ccLooseBot.entity.position }),
      resolveEntityPosition: (h) => (ccLooseEntities[h] ? { ...ccLooseEntities[h].position } : null),
      resolveEntityByHandleOrName: (ref) => ccLooseEntities[ref] ?? null,
      getEntities: () => ccLooseEntities,
      getSelfHealth: () => ccLooseBot.health,
      runCombatAssistTactic: async ({ initialTargetHandle }) => {
        customAssistCalled = true;
        return {
          handled: true,
          result: {
            ok: true,
            outcome: 'success',
            reason: `custom_handled:${String(initialTargetHandle ?? '')}`,
            attacksIssued: 1,
            shieldBlocks: 0,
            retreats: 0,
          },
        };
      },
      withHandAction: (fn) => fn(),
      trackMoveOp: (fn) => fn(),
      executeGuardedStepBack: async () => ({ outcome: 'success' }),
      stopBotMovement: () => ccLooseBot.clearControlStates(),
      safeDeactivateItem: () => ccLooseBot.deactivateItem(),
      getActiveActivityName: () => null,
      isForageActiveMode: () => false,
      getModeGeneration: () => 1,
      enqueueBehaviorOp: async (fn) => { await fn(); },
      suspendForageForCombat: async () => -1,
      resumeSuspendedForageAfterCombat: () => {},
      publishStateNow: () => {},
      emitActionRecord: () => {},
      emitMilestone: () => {},
      reportIsolatedError: (err) => { throw err; },
    });
    const explicitCreeperCtx = ccLoose.evaluateReadinessContext({
      targetHandle: '10',
      ignoreDanger: true,
    });
    assert.equal(explicitCreeperCtx.readiness.recommendedTarget?.handle, '10', 'ignoreDanger 时显式 targetHandle 应允许选中苦力怕');
    const retreatCreeperCtx = ccLoose.evaluateReadinessContext({ targetHandle: '10' });
    assert.equal(retreatCreeperCtx.readiness.action, 'retreat');
    ccLoose.recordBotHostileHit('10', 'creeper', 2_000_000);
    const customAssistOut = await ccLoose.runCombatAssistLoop({
      getBot: () => ccLooseAdapted,
      checkAllowed: () => ({ ok: true }),
      makePrimCtx: (budgetMs) => ({
        entityId: 'ent_batch4_loose',
        remainingMs: budgetMs,
        now: 2_000_000,
        resolveEntityPosition: (h) => (ccLooseEntities[h] ? { ...ccLooseEntities[h].position } : null),
        checkAlive: () => ({ ok: true }),
      }),
      maxDurationMs: 3000,
    });
    assert.equal(customAssistCalled, true, 'retreat 红线下仍须先询问已挂载的自定义 combat_assist 战术');
    assert.equal(customAssistOut.outcome, 'success');
    assert.equal(customAssistOut.attacksIssued, 1);

    // 统一 ignoreDanger 回归：默认拦村民/宠物并附带 ignoreDanger 提示，宿主 ignoreDanger: true 时放行村民但仍永禁玩家
    assert.equal(selectBestMeleeWeapon('bow', [{ name: 'wooden_sword', count: 1 }]).bestWeapon, 'wooden_sword');
    atkEntities[3] = { id: 3, name: 'villager', type: 'mob', position: new Vec3(2.0, 64, 0.5) };
    const villagerBlocked = await attackHostileEntity(atkBot)({ handle: '3', allowAnyNonPlayerMob: true }, okCtx);
    assert.equal(villagerBlocked.reason, 'forbidden_target_category');
    assert.ok(String(villagerBlocked.output?.detail ?? '').includes('ignoreDanger: true'));
    const villagerAllowed = await attackHostileEntity(atkBot, { ignoreDanger: true })({ handle: '3' }, okCtx);
    assert.equal(villagerAllowed.outcome, 'success');
    const crystalAutoRes = evaluateCombatReadiness({
      hp: 20,
      food: 20,
      heldItemName: 'iron_sword',
      hostiles: [{ handle: 'ec1', name: 'end_crystal', distance: 4 }],
    });
    assert.equal(crystalAutoRes.recommendedTarget, null, 'end_crystal 未显式指定句柄时不得自动作为近战目标');
  });

  // 7b. combat_assist 进行中掉血至撤退血线时，on-damaged 不得强行中断进 idle；跑路挨射时警告副手盾未举起
  await test('7b. combat_assist 掉血不遭 on-damaged 拦杀且举盾面朝射手撤步 + 跑路挨射提示副手盾', async () => {
    const runner7b = new WorkerScriptRunner();
    const store7b = new BehaviorScriptStore({
      dataDir: join(tempRoot, 'r3-7b-store'),
      builtins: loadBuiltinBehaviors(),
      validator: runner7b,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const emitDamagePacket7b = (botObj, attackerId, nextHealth) => {
      botObj.health = nextHealth;
      botObj._client.emit('damage_event', {
        entityId: botObj.entity.id,
        sourceTypeId: 1,
        sourceCauseId: attackerId + 1,
      });
      botObj._client.emit('update_health', { health: nextHealth });
    };
    let nowMs7b = 2_200_000;
    const obs7b = [];
    const bot = makeCombatMockBot({
      withClient: true,
      health: 16,
      items: [
        { name: 'iron_sword', count: 1 },
        { name: 'shield', count: 1 },
      ],
      entities: {
        701: { id: 701, name: 'pillager', type: 'mob', position: { x: 4.5, y: 64, z: 0.5 }, heldItem: { name: 'crossbow' } },
      },
    });
    const shieldObj = bot._items.find((i) => i.name === 'shield');
    bot._invSlots[45] = shieldObj;
    const lookTargets = [];
    const origLookAt = bot.lookAt.bind(bot);
    bot.lookAt = async (pos, ...rest) => {
      lookTargets.push({ x: pos.x, y: pos.y, z: pos.z });
      return origLookAt(pos, ...rest);
    };
    let hitCount = 0;
    let assistStillAliveAfterLowHpPump = false;
    const origAttack = bot.attack.bind(bot);
    bot.attack = async (target, ...rest) => {
      hitCount += 1;
      const out = await origAttack(target, ...rest);
      if (hitCount === 1) {
        // 第一刀后血量骤降至 5，模拟被掠夺者十字弩命中进入低血撤退期，立即注入 P1 on-damaged
        emitDamagePacket7b(bot, 701, 5);
        await new Promise((r) => setTimeout(r, 25));
        nowMs7b += 1_000;
        await rt.pumpReflexNow();
        assistStillAliveAfterLowHpPump = rt.getStatus().combatAssistActive === true;
      }
      return out;
    };
    const conn = new McConnection(
      { address: { host: '127.0.0.1', port: 25565 }, identity: { username: 'PillagerGuardBot' } },
      async () => bot,
    );
    await conn.connect();
    const rt = new CharacterRuntime({
      entityId: 'ent_r3_7b',
      username: 'PillagerGuardBot',
      connection: conn,
      cerebellumBackend: null,
      haltBarrier: new PerEntityHaltBarrier('ent_r3_7b'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner7b,
      scriptStore: store7b,
      defaultViewDistance: 24,
      autonomyRadiusBlocks: 24,
      isUserAccount: (n) => n === 'Steve',
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 6000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      onObservation: (o) => obs7b.push(o),
      now: () => nowMs7b,
    });
    try {
      rt.startLoops();
      emitDamagePacket7b(bot, 701, 13);
      await new Promise((r) => setTimeout(r, 25));
      await rt.pumpReflexNow();
      const entered = await waitFor(() => rt.getStatus().combatAssistActive, 2500);
      assert.equal(entered, true, '持铁剑挨掠夺者打应进入 combat_assist');
      const exited = await waitFor(() => !rt.getStatus().combatAssistActive, 6000);
      assert.equal(exited, true, 'combat_assist 应在自身低血举盾撤步后自然结束');
      assert.equal(assistStillAliveAfterLowHpPump, true, 'combat_assist 中掉血并泵入 P1 on-damaged 后仍须保持 active 自行撤退');
      assert.equal(
        obs7b.some((o) => o.kind === 'reflex' && o.meta?.reflexChannel === 'on-damaged'),
        false,
        'combat_assist 运行期间低血受击不得由 P1 on-damaged 抢占中断并丢进 idle',
      );
      assert.equal(
        bot._calls.activateItem.some((c) => c.offHand === true),
        true,
        '低血撤退期间必须举起副手盾格挡',
      );
      assert.equal(
        lookTargets.some((p) => Math.abs(p.x - 4.5) < 0.2),
        true,
        '撤步举盾时必须面朝掠夺者坐标',
      );

      // 7b-2: 即使在 combat_assist 中，4m 内贴脸苦力怕红线仍须允许 P1 抢占逃生
      nowMs7b += 10_000;
      bot.health = 18;
      bot._state.x = 0.5;
      bot._state.z = 0.5;
      bot._client.emit('update_health', { health: 18 });
      obs7b.length = 0;
      bot._entities[702] = { id: 702, name: 'creeper', type: 'mob', position: { x: 3.0, y: 64, z: 0.5 } };
      emitDamagePacket7b(bot, 701, 16);
      await new Promise((r) => setTimeout(r, 25));
      await rt.pumpReflexNow();
      const firedCreeperReflex = await waitFor(
        () => obs7b.some((o) => o.kind === 'reflex'),
        2000,
      );
      assert.equal(firedCreeperReflex, true, '4m 内存在苦力怕红线时仍必须触发 P1 避险反射');
      delete bot._entities[702];

      // 7b-3: goto_position（overrideReflex）持镐赶路背身被掠夺者射中且副手有盾 -> damaged-alert 显式警告副手盾不挡箭
      nowMs7b += 10_000;
      bot.health = 12;
      bot._state.x = -12.5;
      bot._state.z = 0.5;
      const pick7b = { name: 'iron_pickaxe', count: 1, type: 2, slot: 9 };
      bot._items.length = 0;
      bot._items.push(pick7b, shieldObj);
      bot._invSlots.fill(null);
      bot._invSlots[9] = pick7b;
      bot._invSlots[45] = shieldObj;
      bot.heldItem = pick7b;
      obs7b.length = 0;
      const gotoRes = await rt.runBehavior(
        'goto_position',
        { position: { x: 16, y: 64, z: 0.5 }, timeoutMs: 3500 },
        { overrideReflex: true },
      );
      assert.equal(gotoRes.ok, true, JSON.stringify(gotoRes));
      const gotoRunning = await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'goto_position', 1500);
      assert.equal(gotoRunning, true, 'goto_position 应处于运行中');
      bot._entities[701].position = { x: -4.5, y: 64, z: 0.5 };
      emitDamagePacket7b(bot, 701, 10);
      await new Promise((r) => setTimeout(r, 25));
      await rt.pumpReflexNow();
      assert.equal(
        rt.getStatus().activeBehavior?.behaviorName,
        'goto_position',
        `受击后 goto_position 仍应持续运行; status=${JSON.stringify(rt.getStatus())}`,
      );
      const gotAlert = await waitFor(
        () => obs7b.some((o) => o.meta?.kind === 'damaged-alert'),
        2000,
      );
      assert.equal(gotAlert, true, 'goto_position 下受击应发出 damaged-alert');
      const alert = obs7b.find((o) => o.meta?.kind === 'damaged-alert');
      assert.ok(alert, 'goto_position 下受击应存在 damaged-alert 观察记录');
      assert.equal(
        alert.content.includes('未触发自动闪避'),
        true,
        `expected 未触发自动闪避 in alert, got: ${JSON.stringify(alert)} | active=${JSON.stringify(rt.getStatus().activeBehavior)}`,
      );
      assert.equal(alert.content.includes('pillager'), true, `expected pillager in: ${alert.content}`);
      assert.equal(alert.content.includes('副手盾'), true, `应提示副手盾未举起不挡箭，实际: ${alert.content}`);
    } finally {
      await rt.dispose();
      await conn.disconnect();
    }
  });

  // ---- 8. 主人受击敏感度收紧：远距/跨层静默、挥臂需视线且不唤醒、健康轻伤去噪、非敌对轻蹭静默 ----
  await test('8. 主人交战与受伤敏感度收紧：远距(>20m)/跨层(|dy|>6)全静默、挥臂隔墙不误报且不唤醒、轻伤去噪与冷却', async () => {
    const steveEnt = {
      id: 201,
      name: 'player',
      username: 'Steve',
      displayName: 'Steve',
      type: 'player',
      position: { x: 67, y: 64, z: 0 },
      health: 18,
    };
    const zombie = { id: 301, name: 'zombie', type: 'mob', position: { x: 69, y: 64, z: 0 } };
    const zombie2 = { id: 302, name: 'zombie', type: 'mob', position: { x: 68.5, y: 64, z: 0.5 } };
    let wallBlocked = false;
    const bot = makeCombatMockBot({
      withClient: true,
      items: [{ name: 'stone_sword', count: 1 }],
      players: { Steve: { username: 'Steve', entity: steveEnt } },
      entities: { 201: steveEnt, 301: zombie, 302: zombie2 },
    });
    const origBlockAt = bot.blockAt.bind(bot);
    bot.blockAt = (pos) => {
      if (wallBlocked && Math.floor(pos.x) === 5 && Math.floor(pos.y) === 65 && Math.floor(pos.z) === 0) {
        return { name: 'stone', boundingBox: 'block', position: { x: 5, y: 65, z: 0 } };
      }
      return origBlockAt(pos);
    };

    const milestones = [];
    const obsEvents = [];
    let nowMs = 50_000;
    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'Arona', offlineMode: true },
      async () => bot,
    );
    await conn.connect();
    const rt = new CharacterRuntime({
      entityId: 'ent_owner_sens',
      username: 'Arona',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_owner_sens'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
      scriptRunner: new WorkerScriptRunner({ defaultCallTimeoutMs: 5000 }),
      scriptStore: new BehaviorScriptStore({
        dataDir: join(tempRoot, 'owner-sens-scripts'),
        builtins: loadBuiltinBehaviors(),
        apiReference: 'test',
      }),
      defaultViewDistance: 24,
      speechMinIntervalMs: 0,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      onObservation: (ev) => {
        obsEvents.push(ev);
        if (ev.meta?.category === 'player.in_combat') milestones.push(ev);
      },
      now: () => nowMs,
    });

    try {
      const cc = rt.combatCoordinator;

      // 8a. 远距主人 (x=67, dist=66.5 > 20)：敌对受击、挥臂、双怪围攻均全静默且不进交战态
      bot.emit('entityHurt', steveEnt, zombie);
      bot.emit('entitySwingArm', steveEnt);
      cc.refreshOwnerCrowding(nowMs, { triggerForagePreempt: false });
      assert.equal(milestones.length, 0, '远距主人受击/挥臂/围攻不得发出 player.in_combat');
      assert.equal(cc.evaluateReadinessContext().ownerInCombat, false);
      assert.equal(cc.evaluateReadinessContext().shouldInterject, false);

      // 8b. 远距非敌对摔落伤害不污染世界视野或发观察
      bot._client.emit('damage_event', {
        entityId: 201,
        sourceTypeId: 5, // fall
        sourceCauseId: 0,
        sourceDirectId: 0,
      });
      assert.equal(obsEvents.some((e) => e.meta?.kind === 'player_hurt'), false);
      assert.equal((await rt.renderWorldView()).includes('刚因'), false);

      // 8c. 垂直跨层 (x=3, y=40, |dy|=24 > 6) 敌对受击亦全静默
      steveEnt.position = { x: 3, y: 40, z: 0 };
      zombie.position = { x: 4, y: 40, z: 0 };
      bot.emit('entityHurt', steveEnt, zombie);
      assert.equal(milestones.length, 0, '垂直跨层 |dy|>6 不得发出 player.in_combat');
      assert.equal(cc.evaluateReadinessContext().ownerInCombat, false);

      // 8d. 近距同层挥臂：隔墙不误报；不同层(|dy|>2.5)不误报；直视可见才进 ownerInCombat 但绝不发 player.in_combat 唤醒
      steveEnt.position = { x: 4, y: 64, z: 0 };
      zombie.position = { x: 6, y: 64, z: 0 };
      delete bot._entities[302];
      wallBlocked = true;
      cc.handleOwnerSwingArm(steveEnt, nowMs);
      assert.equal(cc.evaluateReadinessContext().ownerInCombat, false, '隔墙挥臂不得误报 ownerInCombat');
      wallBlocked = false;
      zombie.position = { x: 5, y: 60, z: 0 };
      cc.handleOwnerSwingArm(steveEnt, nowMs);
      assert.equal(cc.evaluateReadinessContext().ownerInCombat, false, '不同层(|dy|=4>2.5)挥臂不得误报 ownerInCombat');
      zombie.position = { x: 6, y: 64, z: 0 };
      cc.handleOwnerSwingArm(steveEnt, nowMs);
      assert.equal(cc.evaluateReadinessContext().ownerInCombat, true, '近距直视同层挥臂应保留本地 ownerInCombat 态势');
      assert.equal(milestones.length, 0, '纯挥臂绝不唤醒大脑发 player.in_combat');

      // 8e. 近距健康主人单次挨打：本地态势就绪但不唤醒大脑；10s 内连挨第 2 下或低血(hp=10)才发 1 条且 45s 冷却生效
      cc.reset(true);
      steveEnt.health = 18;
      nowMs += 2_000;
      bot.emit('entityHurt', steveEnt, zombie);
      assert.equal(cc.evaluateReadinessContext().ownerInCombat, true, '健康单次挨打仍保留近距态势');
      assert.equal(milestones.length, 0, '健康主人单次挨打(1怪)不得唤醒大脑');

      nowMs += 3_000;
      bot.emit('entityHurt', steveEnt, zombie);
      assert.equal(milestones.length, 1, '10s 内连挨第 2 下应发出 1 条 player.in_combat');
      assert.ok(milestones[0].content.includes('约 9 颗心'), `应含中性心数说明: ${milestones[0].content}`);

      nowMs += 20_000; // < 45s 冷却
      steveEnt.health = 8;
      bot.emit('entityHurt', steveEnt, zombie);
      assert.equal(milestones.length, 1, '45s 冷却期内不得重复唤醒');

      nowMs += 30_000; // > 45s 冷却
      bot.emit('entityHurt', steveEnt, zombie);
      assert.equal(milestones.length, 2, '冷却结束后低血受击应再次唤醒');

      // 8f. 近距甜浆果丛轻蹭（健康血量）不进动态事件也不发观察
      bot._client.emit('registry_data', {
        id: 'minecraft:damage_type',
        entries: [{ key: 'minecraft:sweet_berry_bush', value: null }],
      });
      steveEnt.health = 18;
      bot._client.emit('damage_event', {
        entityId: 201,
        sourceTypeId: 0,
        sourceCauseId: 0,
        sourceDirectId: 0,
      });
      assert.equal((await rt.renderWorldView()).includes('刚因'), false, '健康轻蹭浆果丛不得刷动态事件');
      assert.equal(obsEvents.some((e) => e.meta?.kind === 'player_hurt'), false);
    } finally {
      bot._disposeTimers();
      await rt.dispose();
      await conn.disconnect();
    }
  });
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

const passed = results.filter((r) => r.ok).length;
const failed = results.filter((r) => !r.ok).length;
console.log(`\nMC17 总结：通过 ${passed} / ${results.length}，失败 ${failed}`);
if (failed > 0) process.exit(1);
