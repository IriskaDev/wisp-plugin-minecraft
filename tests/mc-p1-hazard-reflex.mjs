/**
 * MC8 · Minecraft P1 环境致命危险与苦力怕近身反射离线测试套件（AC-1 ~ AC-10）。
 *
 * 覆盖：
 *   - AC-1：岩浆 / 着火 / 岩浆块探测、安全岸边与浅水灭火逃生、控制态清理、`oneShot: true` 冷却重触发
 *   - AC-2：水下缺氧（`oxygenLevel <= 8`）切片上浮与顶盖侧游绕行、陆地/缺失 `oxygenLevel` 零误报
 *   - AC-3：窒息零破坏优先（`step-out-suffocation` 不调 `dig`）
 *   - AC-4：四面堵死时落砂白名单经窄 `allowWorldMutation` + `McSupervisor.checkDigAllowed` 自挖，非落砂/越界/受保护绝不挖
 *   - AC-5：安全不变量零回归（未注入 `allowWorldMutation` 100% 拒 `world-mutation`；4 新通道禁 `allowAttack: true`）
 *   - AC-6：苦力怕近身（<= 6.5 格）与蓄爆（<= 8 格）触发及 0°/±45°/±90° 扇形避险快撤（受 `autonomyRadius` 约束）
 *   - AC-7：多威胁并发时严格按通道优先级降序裁决（`on-lava-fire` 115 > 112 > 110 > 105 > 100 > 90）
 *   - AC-8：P0 急停毫秒级中断与 `jump`/`sprint`/`forward` 全清理，且不自动恢复 Mode
 *   - AC-9：`CharacterRuntime` 端到端抢占持续 Mode、高显著 `ActionLog`、纯自然语言 `[Minecraft 紧急]` 防刷屏与脱险恢复
 *   - AC-10：无环境标记普通未知伤害仍走 `on-unknown-damage`，清除隔离且 `triggerEvent` 错配拦截
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  clearSuffocatingBlock,
  createTacticalStepBack,
  detectEnvironmentHazards,
  escapeLavaFire,
  fleeCreeper,
  formatHazardReflexObservation,
  isCreeperRetreatStepSafe,
  isCrushableFallingBlock,
  isSuffocatingBlock,
  stepOutSuffocation,
  surfaceWater,
} from '../dist/primitives/hazard-reflex.js';
import { holdGuard, stepBack } from '../dist/primitives/movement.js';
import { PrimitiveRegistry } from '../dist/primitives/types.js';
import { canMoveTo, digBlock } from '../dist/primitives/world.js';
import {
  McReflexChannels,
  mcDefaultReflexPolicy,
  mcReflexCandidates,
  mcReflexChannels,
  validateMcPolicy,
} from '../dist/reflex/channels.js';
import { ReflexEngine } from '../dist/reflex/engine.js';
import { executeReflexCandidate } from '../dist/reflex/executor.js';
import { pumpReflex } from '../dist/reflex/pump.js';
import { McConnection } from '../dist/connection/bot-session.js';
import { McNarrativeTracker } from '../dist/perception/narrative.js';
import { CharacterRuntime } from '../dist/runtime/character-runtime.js';
import { PerEntityHaltBarrier } from '../dist/runtime/halt-barrier.js';
import { McSupervisor } from '../dist/runtime/supervisor.js';
import { BehaviorScriptStore } from '../dist/sandbox/script-store.js';
import { WorkerScriptRunner } from '../dist/sandbox/script-runner.js';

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

async function waitFor(predicate, timeoutMs = 4000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return Boolean(await predicate());
}

function blockEntry(name, pos, opts = {}) {
  const emptyNames = new Set([
    'air',
    'cave_air',
    'void_air',
    'water',
    'flowing_water',
    'bubble_column',
    'seagrass',
    'tall_seagrass',
    'kelp',
    'kelp_plant',
    'lava',
    'flowing_lava',
    'fire',
    'soul_fire',
  ]);
  const boundingBox = opts.boundingBox ?? (emptyNames.has(name) ? 'empty' : 'block');
  const diggable = opts.diggable ?? (boundingBox === 'block' && name !== 'bedrock');
  return {
    name,
    boundingBox,
    diggable,
    ...(opts.transparent !== undefined ? { transparent: opts.transparent } : {}),
    position: { x: pos.x, y: pos.y, z: pos.z },
  };
}

function makeWorldBot(options = {}) {
  const emitter = new EventEmitter();
  const state = {
    x: options.x ?? 0.5,
    y: options.y ?? 64,
    z: options.z ?? 0.5,
    yaw: options.yaw ?? 0,
    pitch: 0,
  };
  let health = options.health ?? 20;
  let food = options.food ?? 20;
  let oxygenLevel = options.oxygenLevel;
  let isInWater = options.isInWater ?? false;
  let isInLava = options.isInLava ?? false;
  let onFire = options.onFire ?? false;
  let metadata = options.metadata;

  const blocks = new Map();
  if (options.flatFloor !== undefined) {
    const r = options.flatRadius ?? 12;
    const floorY = options.flatFloorY ?? 63;
    for (let x = -r; x <= r; x += 1) {
      for (let z = -r; z <= r; z += 1) {
        blocks.set(`${x},${floorY},${z}`, options.flatFloor);
        blocks.set(`${x},${floorY + 1},${z}`, 'air');
        blocks.set(`${x},${floorY + 2},${z}`, 'air');
        blocks.set(`${x},${floorY + 3},${z}`, 'air');
      }
    }
  }
  if (options.blocks) {
    for (const [k, v] of options.blocks) {
      blocks.set(k, v);
    }
  }

  const controlStates = {
    forward: false,
    back: false,
    sprint: false,
    jump: false,
    sneak: false,
  };
  const controlHistory = [];
  const digCalls = [];
  let moveTimer = null;
  const speedPerTick = options.speedPerTick ?? 0.38;

  const ensureLoop = () => {
    if (options.manualPhysics) return;
    const active = controlStates.forward || controlStates.jump;
    if (active && moveTimer === null) {
      moveTimer = setInterval(() => {
        if (controlStates.forward) {
          const factor = controlStates.sprint ? 1.45 : 1.0;
          const vx = -Math.sin(state.yaw) * speedPerTick * factor;
          const vz = -Math.cos(state.yaw) * speedPerTick * factor;
          const nx = state.x + vx;
          const nz = state.z + vz;
          const curX = Math.floor(state.x);
          const curY = Math.floor(state.y);
          const curZ = Math.floor(state.z);
          const nextX = Math.floor(nx);
          const nextZ = Math.floor(nz);
          const sameCell = nextX === curX && nextZ === curZ;
          const targetCell = blocks.get(`${nextX},${curY},${nextZ}`);
          const headCell = blocks.get(`${nextX},${curY + 1},${nextZ}`);
          const NON_SOLID_PHYSICS = new Set([
            undefined,
            'air',
            'water',
            'flowing_water',
            'seagrass',
            'tall_seagrass',
            'kelp',
            'kelp_plant',
            'lava',
            'flowing_lava',
            'fire',
          ]);
          const solidFeet = !NON_SOLID_PHYSICS.has(targetCell);
          const solidHead = !sameCell && !NON_SOLID_PHYSICS.has(headCell);
          if (solidFeet && !solidHead && controlStates.jump) {
            state.x = nx;
            state.y = Math.floor(state.y) + 1;
            state.z = nz;
          } else if (!solidFeet && !solidHead) {
            state.x = nx;
            state.z = nz;
          }
        }
        if (controlStates.jump) {
          const headKey = `${Math.floor(state.x)},${Math.floor(state.y) + 1},${Math.floor(state.z)}`;
          const aboveKey = `${Math.floor(state.x)},${Math.floor(state.y) + 2},${Math.floor(state.z)}`;
          const headBlk = blocks.get(headKey);
          const aboveBlk = blocks.get(aboveKey);
          if (headBlk === 'water' || headBlk === 'flowing_water' || aboveBlk === 'water' || aboveBlk === 'air') {
            if (aboveBlk === undefined || aboveBlk === 'air' || aboveBlk === 'water' || aboveBlk === 'flowing_water') {
              state.y += 0.35;
              const newHead = blocks.get(`${Math.floor(state.x)},${Math.floor(state.y) + 1},${Math.floor(state.z)}`);
              if (newHead === 'air' || newHead === undefined) {
                isInWater = false;
                if (typeof oxygenLevel === 'number') oxygenLevel = 20;
              }
            }
          } else if (headBlk === 'lava' || headBlk === 'flowing_lava') {
            state.y += 0.25;
          }
        }
      }, 20);
    } else if (!active && moveTimer !== null) {
      clearInterval(moveTimer);
      moveTimer = null;
    }
  };

  const entities = {
    '100': {
      id: 100,
      name: options.username ?? 'plana',
      username: options.username ?? 'plana',
      displayName: options.username ?? 'plana',
      type: 'player',
      kind: 'player',
      position: {
        get x() { return state.x; },
        get y() { return state.y; },
        get z() { return state.z; },
      },
      get yaw() { return state.yaw; },
      get isInLava() { return isInLava; },
      get isInWater() { return isInWater; },
      get onFire() { return onFire; },
      get metadata() { return metadata; },
    },
    ...(options.entities ?? {}),
  };

  const bot = Object.assign(emitter, {
    username: options.username ?? 'plana',
    entity: {
      id: 100,
      position: {
        get x() { return state.x; },
        get y() { return state.y; },
        get z() { return state.z; },
      },
      get yaw() { return state.yaw; },
      get pitch() { return state.pitch; },
      get isInLava() { return isInLava; },
      get isInWater() { return isInWater; },
      get onFire() { return onFire; },
      get metadata() { return metadata; },
    },
    get health() { return health; },
    set health(v) { health = v; },
    get food() { return food; },
    set food(v) { food = v; },
    get oxygenLevel() { return oxygenLevel; },
    set oxygenLevel(v) { oxygenLevel = v; },
    get isInWater() { return isInWater; },
    set isInWater(v) { isInWater = v; },
    get isInLava() { return isInLava; },
    set isInLava(v) { isInLava = v; },
    get onFire() { return onFire; },
    set onFire(v) { onFire = v; },
    physics: { gravity: true },
    heldItem: null,
    entities,
    players: options.players ?? {},
    inventory: { items: () => [] },
    blockAt(pos) {
      const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
      const name = blocks.get(key);
      if (name === undefined) return options.defaultBlock !== undefined ? blockEntry(options.defaultBlock, pos) : null;
      return blockEntry(name, pos);
    },
    async look(yaw, pitch) {
      state.yaw = yaw;
      state.pitch = pitch;
    },
    async lookAt() {},
    setControlState(ctrl, on) {
      controlStates[ctrl] = Boolean(on);
      controlHistory.push([ctrl, Boolean(on)]);
      ensureLoop();
    },
    clearControlStates() {
      for (const k of Object.keys(controlStates)) {
        controlStates[k] = false;
      }
      controlHistory.push(['clear', true]);
      ensureLoop();
    },
    async dig(blk) {
      digCalls.push({ name: blk.name, pos: blk.position });
      if (options.digDelayMs) {
        await new Promise((r) => setTimeout(r, options.digDelayMs));
      }
      if (!options.digKeepsBlock && blk?.position) {
        blocks.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, 'air');
      }
    },
    stopDigging() {
      controlHistory.push(['stopDigging', true]);
    },
    async placeBlock() {},
    async attack() {},
    async equip() {},
    entityById: (id) => entities[String(id)] ?? null,
    itemByName: () => null,
    async waitForTicks() {},
    chat() {},
    quit(reason) {
      if (moveTimer !== null) {
        clearInterval(moveTimer);
        moveTimer = null;
      }
      emitter.emit('end', reason ?? 'quit');
    },
    _state: state,
    _blocks: blocks,
    _controls: controlStates,
    _controlHistory: controlHistory,
    _digCalls: digCalls,
    _dispose() {
      if (moveTimer !== null) {
        clearInterval(moveTimer);
        moveTimer = null;
      }
    },
  });

  return bot;
}

const tempRoot = await mkdtemp(join(tmpdir(), 'wisp-mc8-hazard-'));

try {
  // ============================================================
  // AC-1: 岩浆 / 着火探测、安全逃生、浅水灭火与 oneShot 冷却重触发
  // ============================================================
  await test('AC-1：岩浆/火/岩浆块与着火标记准确识别，escape-lava-fire 安全脱身、浅水灭火及 oneShot 重触发', async () => {
    // 1a. 各种方块与实体标记探测
    for (const blockName of ['lava', 'flowing_lava', 'fire', 'soul_fire', 'campfire', 'soul_campfire']) {
      const b = makeWorldBot({
        flatFloor: 'stone',
        blocks: [['0,64,0', blockName]],
      });
      const snap = detectEnvironmentHazards(b);
      assert.ok(snap.lavaFire !== null, `${blockName} 必须被识别为 lavaFire`);
      b._dispose();
    }

    const magmaBot = makeWorldBot({
      flatFloor: 'stone',
      blocks: [['0,63,0', 'magma_block']],
    });
    assert.equal(detectEnvironmentHazards(magmaBot).lavaFire?.kind, 'magma');
    magmaBot._dispose();

    const metaFireBot = makeWorldBot({ flatFloor: 'stone', metadata: [0x01] });
    assert.equal(detectEnvironmentHazards(metaFireBot).lavaFire?.onFire, true);
    metaFireBot._dispose();

    // 1b. 岩浆池中爬上 +1 格安全岸边，避开 -X 次生岩浆、+Z 悬崖与 -Z 墙体
    const lavaPoolBlocks = [
      ['0,64,0', 'lava'],
      ['0,63,0', 'stone'],
      // -X 方向是次生岩浆
      ['-1,64,0', 'lava'],
      ['-2,64,0', 'lava'],
      ['-3,64,0', 'lava'],
      // -Z 方向是两格石墙
      ['0,64,-1', 'stone'],
      ['0,65,-1', 'stone'],
      // +Z 方向是 3 格深悬崖
      ['0,63,1', 'air'],
      ['0,62,1', 'air'],
      ['0,61,1', 'air'],
      // +X 方向台阶 (1,64,0)=stone 脚面、(1,65,0)=air 可爬上
      ['1,64,0', 'stone'],
      ['1,65,0', 'air'],
      ['1,66,0', 'air'],
    ];
    const lavaBot = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: lavaPoolBlocks,
    });
    try {
      const res = await escapeLavaFire(lavaBot)(
        {},
        { checkAlive: () => ({ ok: true }), remainingMs: 2500, now: 1000 },
      );
      assert.equal(res.outcome, 'success', `应成功爬上岸边，实际：${JSON.stringify(res)}`);
      assert.equal(res.output.target.x, 1);
      assert.equal(res.output.target.y, 65);
      assert.equal(lavaBot._controls.forward, false);
      assert.equal(lavaBot._controls.sprint, false);
      assert.equal(lavaBot._controls.jump, false);
    } finally {
      lavaBot._dispose();
    }

    // 1c. 非岩浆着火优先选附近浅水灭火
    const waterFireBot = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      onFire: true,
      blocks: [
        ['2,64,0', 'water'],
        ['2,65,0', 'air'],
      ],
    });
    try {
      const res = await escapeLavaFire(waterFireBot)(
        {},
        { checkAlive: () => ({ ok: true }), remainingMs: 2500, now: 1000 },
      );
      assert.equal(res.outcome, 'success');
      assert.equal(res.output.targetKind, 'shallow_water');
      assert.equal(res.output.target.x, 2);
    } finally {
      waterFireBot._dispose();
    }

    // 1c-2. 着火在陆地朝浅水逃跑途中停滞（moved === 0，仍在 onFire）-> 绝不将起点陆地误判为 success
    const stalledWaterFireBot = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      onFire: true,
      speedPerTick: 0,
      blocks: [
        ['2,64,0', 'water'],
        ['2,65,0', 'air'],
      ],
    });
    try {
      const stalledRes = await escapeLavaFire(stalledWaterFireBot)(
        {},
        { checkAlive: () => ({ ok: true }), remainingMs: 400, now: 1000 },
      );
      assert.equal(stalledRes.outcome, 'failure', '着火寻水停滞时绝不得假成功');
      assert.equal(stalledRes.reason, 'escape_lava_fire_stalled');
    } finally {
      stalledWaterFireBot._dispose();
    }

    // 1d. 四面全岩浆无可达安全点 -> 诚实失败
    const trappedLavaBlocks = [];
    for (let x = -7; x <= 7; x += 1) {
      for (let z = -7; z <= 7; z += 1) {
        trappedLavaBlocks.push([`${x},64,${z}`, 'lava']);
        trappedLavaBlocks.push([`${x},63,${z}`, 'stone']);
      }
    }
    const noSafeBot = makeWorldBot({ blocks: trappedLavaBlocks });
    try {
      const failRes = await escapeLavaFire(noSafeBot)(
        {},
        { checkAlive: () => ({ ok: true }), remainingMs: 1000, now: 1000 },
      );
      assert.equal(failRes.outcome, 'failure');
      assert.equal(failRes.reason, 'no_safe_escape_spot');
    } finally {
      noSafeBot._dispose();
    }

    // 1e. oneShot: true 在冷却期压制，冷却到期后持续泡岩浆仍可重触发（不被 episode-already-fired 锁死）
    const channels = new McReflexChannels();
    const engine = new ReflexEngine({
      channels: channels.channels(),
      candidates: channels.candidateMap(),
    });
    const halt = new PerEntityHaltBarrier('e-lava');
    let nowMs = 10_000;
    const deps = {
      owner: {},
      connectionOf: () => ({
        vitals: () => ({ health: 20, food: 20, airborne: false, position: { x: 0.5, y: 64, z: 0.5 } }),
        observe: async () => [],
      }),
      reflex: channels,
      engineFor: () => engine,
      haltBarrierFor: () => halt,
      resolveEntityPosition: () => null,
      now: () => nowMs,
      readHazardSnapshot: () => ({
        lavaFire: { kind: 'lava', inLava: true, onFire: true, blockName: 'lava', selfPos: { x: 0.5, y: 64, z: 0.5 } },
      }),
      lastHealth: new Map(),
      lastThreats: new Map(),
      damageMarkers: new Map(),
    };

    const f1 = await pumpReflex('e-lava', deps);
    assert.equal(f1.length, 1);
    assert.equal(f1[0].channel.id, 'on-lava-fire');
    assert.equal(f1[0].channel.priority, 115);
    assert.equal(f1[0].signal.oneShot, true);

    nowMs = 10_300; // < 600ms 冷却
    const fSuppressed = await pumpReflex('e-lava', deps);
    assert.equal(fSuppressed.length, 0, '冷却期内应防抖抑制');

    nowMs = 10_650; // >= 600ms 冷却且仍在岩浆中
    const f2 = await pumpReflex('e-lava', deps);
    assert.equal(f2.length, 1, '冷却到期且仍在岩浆中必须重新触发，绝不永久锁死');
    assert.equal(f2[0].channel.id, 'on-lava-fire');
  });

  // ============================================================
  // AC-2: 水下缺氧触发与陆地不误报、垂直上浮及顶盖侧游绕行
  // ============================================================
  await test('AC-2：陆地/缺氧字段缺失零误报；水下 oxygenLevel <= 8 切片上浮及顶盖侧游绕行', async () => {
    // 陆地缺失 oxygenLevel -> 0 误报
    const dryBot = makeWorldBot({ flatFloor: 'stone' });
    assert.equal(detectEnvironmentHazards(dryBot).drowning, null);
    dryBot._dispose();

    // 陆地有 oxygenLevel=2 但不在水中 -> 0 误报
    const dryLowOxyBot = makeWorldBot({ flatFloor: 'stone', oxygenLevel: 2 });
    assert.equal(detectEnvironmentHazards(dryLowOxyBot).drowning, null);
    dryLowOxyBot._dispose();

    // 水下但氧气 > 8（边界值 9 不触发；8 触发）
    const boundary9Bot = makeWorldBot({
      flatFloor: 'stone',
      oxygenLevel: 9,
      isInWater: true,
      blocks: [
        ['0,64,0', 'water'],
        ['0,65,0', 'water'],
      ],
    });
    assert.equal(detectEnvironmentHazards(boundary9Bot).drowning, null);
    boundary9Bot._dispose();

    const boundary8Bot = makeWorldBot({
      flatFloor: 'stone',
      oxygenLevel: 8,
      isInWater: true,
      blocks: [
        ['0,64,0', 'water'],
        ['0,65,0', 'water'],
      ],
    });
    assert.ok(detectEnvironmentHazards(boundary8Bot).drowning !== null, 'oxygenLevel === 8 且头部在水中必须触发');
    boundary8Bot._dispose();

    // 浅水仅脚踩水、头部在空气中即使 oxygenLevel=6 也不误触发（避免浮出瞬间震荡）
    const shallowFootWaterBot = makeWorldBot({
      flatFloor: 'stone',
      oxygenLevel: 6,
      isInWater: true,
      blocks: [
        ['0,64,0', 'water'],
        ['0,65,0', 'air'],
      ],
    });
    assert.equal(detectEnvironmentHazards(shallowFootWaterBot).drowning, null);
    shallowFootWaterBot._dispose();

    // 水面上覆流动岩浆：必须识别为顶盖受阻，绝不直接顶头跳进岩浆
    const lavaCoverBot = makeWorldBot({
      flatFloor: 'stone',
      oxygenLevel: 6,
      isInWater: true,
      blocks: [
        ['0,63,0', 'water'],
        ['0,64,0', 'water'],
        ['0,65,0', 'lava'],
      ],
      y: 63,
    });
    assert.equal(detectEnvironmentHazards(lavaCoverBot).drowning?.ceilingBlocked, true);
    lavaCoverBot._dispose();

    // 垂直通畅上浮
    const swimUpBot = makeWorldBot({
      flatFloor: 'stone',
      y: 63,
      oxygenLevel: 7,
      isInWater: true,
      blocks: [
        ['0,62,0', 'stone'],
        ['0,63,0', 'water'],
        ['0,64,0', 'water'],
        ['0,65,0', 'water'],
        ['0,66,0', 'air'],
      ],
    });
    try {
      const snap = detectEnvironmentHazards(swimUpBot);
      assert.ok(snap.drowning !== null);
      assert.equal(snap.drowning.ceilingBlocked, false);
      const res = await surfaceWater(swimUpBot)(
        {},
        { checkAlive: () => ({ ok: true }), remainingMs: 3000, now: 1000 },
      );
      assert.equal(res.outcome, 'success');
      assert.equal(res.output.surfaced, true);
      assert.equal(swimUpBot._controls.jump, false);
      assert.equal(swimUpBot._controls.forward, false);
      assert.equal(
        swimUpBot._controlHistory.some(([ctrl, on]) => ctrl === 'sneak' && on === true),
        false,
        '上浮脱困全过程绝不得按 sneak 沉底',
      );
    } finally {
      swimUpBot._dispose();
    }

    // 4 种含水植物识别（seagrass / tall_seagrass / kelp / kelp_plant）不误当空气或实心顶盖
    for (const plantName of ['seagrass', 'tall_seagrass', 'kelp', 'kelp_plant']) {
      const plantBot = makeWorldBot({
        flatFloor: 'stone',
        y: 63,
        oxygenLevel: 6,
        isInWater: true,
        blocks: [
          ['0,62,0', 'stone'],
          ['0,63,0', plantName],
          ['0,64,0', plantName],
          ['0,65,0', 'water'],
          ['0,66,0', 'air'],
        ],
      });
      try {
        const plantSnap = detectEnvironmentHazards(plantBot);
        assert.ok(plantSnap.drowning !== null, `${plantName} 环境必须识别为溺水风险`);
        assert.equal(plantSnap.drowning.ceilingBlocked, false, `${plantName} 不得误判为顶盖阻挡`);
      } finally {
        plantBot._dispose();
      }
    }

    // 露头低氧（y=62.05 且 oxygen < 18）不得早退，且绝不按 sneak 沉底
    const lowOxySurfaceBlocks = [];
    for (let x = -2; x <= 2; x += 1) {
      for (let z = -2; z <= 2; z += 1) {
        lowOxySurfaceBlocks.push([`${x},60,${z}`, 'stone']);
        lowOxySurfaceBlocks.push([`${x},61,${z}`, 'water']);
        lowOxySurfaceBlocks.push([`${x},62,${z}`, 'water']);
        lowOxySurfaceBlocks.push([`${x},63,${z}`, 'air']);
      }
    }
    const lowOxySurfaceBot = makeWorldBot({
      x: 0.5,
      y: 62.05,
      z: 0.5,
      oxygenLevel: 6,
      isInWater: true,
      manualPhysics: true,
      blocks: lowOxySurfaceBlocks,
    });
    try {
      const earlySlice = await surfaceWater(lowOxySurfaceBot)(
        {},
        { checkAlive: () => ({ ok: true }), remainingMs: 180, now: 1000 },
      );
      assert.notEqual(
        earlySlice.outcome,
        'success',
        '露头低氧 (y=62.05, oxygen=6 < 18) 在水柱中绝不得提前报 success 早退',
      );
      assert.equal(
        lowOxySurfaceBot._controlHistory.some(([ctrl, on]) => ctrl === 'sneak' && on === true),
        false,
        '露头低氧续浮期间绝不得按 sneak',
      );
    } finally {
      lowOxySurfaceBot._dispose();
    }

    // 顶盖遮挡：头顶 (0,65,0) 为石头，需先侧游到 (2,63,0) 通顶位置再上浮
    const roofWaterBlocks = [];
    for (let x = -2; x <= 4; x += 1) {
      for (let z = -2; z <= 2; z += 1) {
        roofWaterBlocks.push([`${x},62,${z}`, 'stone']);
        roofWaterBlocks.push([`${x},63,${z}`, 'water']);
        roofWaterBlocks.push([`${x},64,${z}`, 'water']);
        roofWaterBlocks.push([`${x},65,${z}`, x < 2 ? 'stone' : 'air']);
        roofWaterBlocks.push([`${x},66,${z}`, 'air']);
      }
    }
    const roofBot = makeWorldBot({
      x: 0.5,
      y: 63,
      z: 0.5,
      oxygenLevel: 6,
      isInWater: true,
      blocks: roofWaterBlocks,
    });
    try {
      const snap = detectEnvironmentHazards(roofBot);
      assert.ok(snap.drowning !== null);
      assert.equal(snap.drowning.ceilingBlocked, true, '有实心顶盖时必须标出 ceilingBlocked');
      const res = await surfaceWater(roofBot)(
        {},
        { checkAlive: () => ({ ok: true }), remainingMs: 3000, now: 1000 },
      );
      assert.equal(res.outcome, 'success');
      assert.equal(res.output.surfaced, true);
      assert.equal(res.output.sidestepped, true);
      assert.ok(roofBot._state.x >= 2.0, '应已侧游离开顶盖区并浮出水面');
      assert.equal(roofBot._controls.jump, false);
      assert.equal(roofBot._controls.forward, false);
      assert.equal(
        roofBot._controlHistory.some(([ctrl, on]) => ctrl === 'sneak' && on === true),
        false,
        '顶盖侧游上浮过程绝不得按 sneak',
      );
    } finally {
      roofBot._dispose();
    }
  });

  // ============================================================
  // AC-3: 窒息零破坏优先脱困
  // ============================================================
  await test('AC-3：头部埋入落砂且旁有开放出口时，走零破坏 step-out-suffocation，绝不调用 dig', async () => {
    const bot = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [
        ['0,65,0', 'sand'],
        ['-1,65,0', 'stone'],
        ['0,65,1', 'stone'],
        ['0,65,-1', 'stone'],
        // +X (1,64,0) & (1,65,0) 保持 air
      ],
    });
    try {
      const snap = detectEnvironmentHazards(bot);
      assert.ok(snap.suffocating !== null);
      assert.equal(snap.suffocating.blockName, 'sand');
      assert.equal(snap.suffocating.crushable, true);

      const res = await stepOutSuffocation(bot)(
        {},
        { checkAlive: () => ({ ok: true }), remainingMs: 1500, now: 1000 },
      );
      assert.equal(res.outcome, 'success');
      assert.equal(res.output.escaped, true);
      assert.equal(bot._digCalls.length, 0, '零破坏主路径绝不得调用 bot.dig');
      assert.equal(bot._controls.forward, false);
      assert.equal(bot._controls.sprint, false);
    } finally {
      bot._dispose();
    }
  });

  // ============================================================
  // AC-4: 窒息四面被堵窄授权自挖与非落砂/护栏拒挖
  // ============================================================
  await test('AC-4：四面堵死时落砂白名单可窄授权自挖；石头/越界/受保护绝不破坏', async () => {
    assert.equal(isCrushableFallingBlock('sand'), true);
    assert.equal(isCrushableFallingBlock('red_sand'), true);
    assert.equal(isCrushableFallingBlock('gravel'), true);
    assert.equal(isCrushableFallingBlock('suspicious_sand'), true);
    assert.equal(isCrushableFallingBlock('suspicious_gravel'), true);
    assert.equal(isCrushableFallingBlock('blue_concrete_powder'), true);
    assert.equal(isCrushableFallingBlock('stone'), false);

    // 四面堵死 + 头部 gravel -> step-out 失败，clear-suffocating-block 经 supervisor 核验成功挖出
    const supervisor = new McSupervisor({ autonomyRadiusBlocks: 20 });
    const anchor = { x: 0.5, y: 64, z: 0.5 };
    const sandBoxBot = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [
        ['0,65,0', 'gravel'],
        ['1,64,0', 'stone'],
        ['-1,64,0', 'stone'],
        ['0,64,1', 'stone'],
        ['0,64,-1', 'stone'],
      ],
    });
    try {
      const stepRes = await stepOutSuffocation(sandBoxBot)(
        {},
        { checkAlive: () => ({ ok: true }), remainingMs: 1000, now: 1000 },
      );
      assert.equal(stepRes.outcome, 'failure');
      assert.equal(stepRes.reason, 'suffocating_no_open_exit');
      assert.equal(sandBoxBot._digCalls.length, 0);

      const clearRes = await clearSuffocatingBlock(sandBoxBot, {
        checkDigAllowed: (pos, blockName) =>
          supervisor.checkDigAllowed({ position: pos, blockName, anchor }),
      })(
        {},
        { checkAlive: () => ({ ok: true }), remainingMs: 2500, now: 1000 },
      );
      assert.equal(clearRes.outcome, 'success');
      assert.equal(sandBoxBot._digCalls.length, 1);
      assert.equal(sandBoxBot._digCalls[0].name, 'gravel');
    } finally {
      sandBoxBot._dispose();
    }

    // 头部为非落砂 stone -> suffocating_non_crushable_block，0 次 dig
    const stoneBoxBot = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [['0,65,0', 'stone']],
    });
    try {
      const stoneRes = await clearSuffocatingBlock(stoneBoxBot, {
        checkDigAllowed: (pos, blockName) =>
          supervisor.checkDigAllowed({ position: pos, blockName, anchor }),
      })(
        {},
        { checkAlive: () => ({ ok: true }), remainingMs: 2500, now: 1000 },
      );
      assert.equal(stoneRes.outcome, 'failure');
      assert.equal(stoneRes.reason, 'suffocating_non_crushable_block');
      assert.equal(stoneBoxBot._digCalls.length, 0);
    } finally {
      stoneBoxBot._dispose();
    }

    // 受保护建筑容器拒绝拆毁（0 次 dig）
    const protectedBot = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [['0,65,0', 'sand']],
    });
    try {
      const protRes = await clearSuffocatingBlock(protectedBot, {
        checkDigAllowed: () => ({
          ok: false,
          reason: 'protected_player_structure',
          detail: '受保护设施附近禁止自动破坏',
        }),
      })(
        {},
        { checkAlive: () => ({ ok: true }), remainingMs: 2500, now: 1000 },
      );
      assert.equal(protRes.outcome, 'failure');
      assert.equal(protRes.reason, 'protected_player_structure');
      assert.equal(protectedBot._digCalls.length, 0);
    } finally {
      protectedBot._dispose();
    }

    // 超出 autonomyRadius -> 护栏拒绝，0 次 dig
    const outRadiusBot = makeWorldBot({
      flatFloor: 'stone',
      x: 35.5,
      y: 64,
      z: 0.5,
      blocks: [['35,65,0', 'sand']],
    });
    try {
      const outRes = await clearSuffocatingBlock(outRadiusBot, {
        checkDigAllowed: (pos, blockName) =>
          supervisor.checkDigAllowed({ position: pos, blockName, anchor }),
      })(
        {},
        { checkAlive: () => ({ ok: true }), remainingMs: 2500, now: 1000 },
      );
      assert.equal(outRes.outcome, 'failure');
      assert.equal(outRes.reason, 'out_of_autonomy_radius');
      assert.equal(outRadiusBot._digCalls.length, 0);
    } finally {
      outRadiusBot._dispose();
    }

    // dig 永不返回时受 remainingMs 预算约束超时并触发 stopDigging，绝不永久阻塞反射泵
    const hangingDigBot = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [['0,65,0', 'sand']],
      digDelayMs: 2000,
    });
    try {
      const t0 = Date.now();
      const timeoutRes = await clearSuffocatingBlock(hangingDigBot)(
        {},
        { checkAlive: () => ({ ok: true }), remainingMs: 120, now: 1000 },
      );
      const elapsed = Date.now() - t0;
      assert.equal(timeoutRes.outcome, 'timeout');
      assert.equal(timeoutRes.reason, 'clear_suffocating_timeout');
      assert.ok(elapsed < 600, `应在预算内超时退出，实际耗时 ${elapsed}ms`);
      assert.ok(
        hangingDigBot._controlHistory.some((e) => e[0] === 'stopDigging'),
        '超时时必须通知 stopDigging',
      );
    } finally {
      hangingDigBot._dispose();
    }
  });

  // ============================================================
  // AC-5: 安全不变量 Zero Regression
  // ============================================================
  await test('AC-5：未注入 allowWorldMutation 100% 拒绝 world-mutation；4 新通道禁开 allowAttack；l1/fallback 不含 world-mutation', async () => {
    const channels = new McReflexChannels();
    const candidates = channels.candidateMap();
    const halt = new PerEntityHaltBarrier('e-sec');
    const clearCand = channels.candidate('clear-suffocating-block');
    assert.ok(clearCand !== null);
    assert.equal(clearCand.effect, 'world-mutation');

    for (const ch of mcReflexChannels()) {
      if (ch.l1Candidate !== null) {
        assert.notEqual(candidates[ch.l1Candidate]?.effect, 'world-mutation', `${ch.id} l1Candidate 不得为 world-mutation`);
      }
      assert.notEqual(candidates[ch.fallback]?.effect, 'world-mutation', `${ch.id} fallback 不得为 world-mutation`);
    }

    const primitives = new PrimitiveRegistry();
    const bot = makeWorldBot({
      flatFloor: 'stone',
      blocks: [['0,65,0', 'sand']],
    });
    primitives.register(
      {
        id: 'clear-suffocating-block',
        effect: 'world-mutation',
        resources: ['hands', 'view'],
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        defaultTimeoutMs: 2500,
        guard: null,
      },
      clearSuffocatingBlock(bot),
    );

    const suffSignal = {
      eventId: 'ev-suff',
      observedAt: new Date(1000).toISOString(),
      sourceClass: 'unknown',
      sourceHandle: null,
      channelId: 'on-suffocating',
      triggerEvent: 'hazard-suffocating',
      threatActive: true,
      oneShot: true,
      facts: { blockName: 'sand' },
    };

    // 未传 allowWorldMutation -> 100% 拒绝
    const deniedNoHook = await executeReflexCandidate(
      { primitives, haltOf: () => halt, allowAction: () => null, now: () => 1000 },
      clearCand,
      suffSignal,
      'e-sec',
    );
    assert.equal(deniedNoHook.executed, false);
    assert.equal(bot._digCalls.length, 0);

    // 窄白名单仅放行 on-suffocating + clear-suffocating-block，拒绝其他通道
    const wrongChannelSig = { ...suffSignal, channelId: 'on-lava-fire' };
    const deniedWrongChannel = await executeReflexCandidate(
      {
        primitives,
        haltOf: () => halt,
        allowAction: () => null,
        allowWorldMutation: (c, s) =>
          s.channelId === 'on-suffocating' && c.id === 'clear-suffocating-block' ? null : 'rejected',
        now: () => 1000,
      },
      clearCand,
      wrongChannelSig,
      'e-sec',
    );
    assert.equal(deniedWrongChannel.executed, false);
    assert.equal(bot._digCalls.length, 0);

    // 纵深防御：即使候选错误伪标为 continuous-control，实际目标原语为 world-mutation 时未授权仍拒
    const forgedCand = { ...clearCand, effect: 'continuous-control' };
    const deniedForged = await executeReflexCandidate(
      { primitives, haltOf: () => halt, allowAction: () => null, now: () => 1000 },
      forgedCand,
      suffSignal,
      'e-sec',
    );
    assert.equal(deniedForged.executed, false);
    assert.equal(bot._digCalls.length, 0);
    bot._dispose();

    // 4 新通道全拒绝 allowAttack: true
    for (const chId of ['on-lava-fire', 'on-suffocating', 'on-drowning', 'on-creeper-fuse']) {
      const upd = channels.setChannelPolicy('e-sec', chId, {
        enabled: true,
        prefer: mcDefaultReflexPolicy().channels[chId].prefer,
        allowAttack: true,
      });
      assert.equal(upd.ok, false, `${chId} 必须拒绝 allowAttack: true`);
      assert.equal(upd.reason, 'invalid-policy');
    }

    const badPolicyVerdict = validateMcPolicy(
      {
        ...mcDefaultReflexPolicy(),
        channels: {
          ...mcDefaultReflexPolicy().channels,
          'on-creeper-fuse': { enabled: true, prefer: ['flee-creeper'], allowAttack: true },
        },
      },
      mcReflexChannels(),
    );
    assert.equal(badPolicyVerdict, 'attack-on-avoidance-channel');
  });

  // ============================================================
  // AC-6: 苦力怕近身/蓄爆探测与扇形快撤
  // ============================================================
  await test('AC-6：苦力怕近身(<=6.5)与蓄爆(<=8)触发 on-creeper-fuse，0°被岩浆阻挡时走 ±45° 扇形冲刺撤离至 >=7 格并守住活动半径', async () => {
    const channels = new McReflexChannels();
    const engine = new ReflexEngine({
      channels: channels.channels(),
      candidates: channels.candidateMap(),
    });
    const halt = new PerEntityHaltBarrier('e-creeper');

    let creeperDist = 7.4;
    let creeperMeta = [0];
    let nowMs = 20_000;
    const rawEntities = {
      '301': {
        id: 301,
        name: 'creeper',
        displayName: 'Creeper',
        type: 'mob',
        position: { x: -7.4, y: 64, z: 0 },
        get metadata() { return creeperMeta; },
      },
    };

    const deps = {
      owner: {},
      connectionOf: () => ({
        vitals: () => ({ health: 20, food: 20, airborne: false, position: { x: 0.5, y: 64, z: 0.5 } }),
        observe: async () => [
          {
            handle: '301',
            displayName: 'Creeper',
            category: 'hostileMob',
            position: { x: -creeperDist + 0.5, y: 64, z: 0.5 },
            distance: creeperDist,
          },
        ],
      }),
      reflex: channels,
      engineFor: () => engine,
      haltBarrierFor: () => halt,
      resolveEntityPosition: (_id, h) => (h === '301' ? { x: -creeperDist + 0.5, y: 64, z: 0.5 } : null),
      resolveRawEntity: (_id, h) => rawEntities[h] ?? null,
      now: () => nowMs,
      lastHealth: new Map(),
      lastThreats: new Map(),
      damageMarkers: new Map(),
    };

    // 7.4 格未点火 -> 不触发 on-creeper-fuse
    const farUnignited = await pumpReflex('e-creeper', deps);
    assert.equal(farUnignited.some((d) => d.channel.id === 'on-creeper-fuse'), false);

    // 7.4 格点火 (metadata[16] === 1) -> 触发 on-creeper-fuse (105 > 90)
    creeperMeta = new Array(18).fill(0);
    creeperMeta[16] = 1;
    nowMs = 21_500;
    const farIgnited = await pumpReflex('e-creeper', deps);
    assert.equal(farIgnited[0].channel.id, 'on-creeper-fuse');
    assert.equal(farIgnited[0].channel.priority, 105);
    assert.equal(farIgnited[0].signal.facts.ignited, true);

    // 扇形逃生：苦力怕在 (-2.5, 64, 0.5)，0° 正后方 (+X) 在 (2,64,0) 有岩浆阻挡 -> 选 +45° 或 -45° 绕开并撤离 >= 7 格
    const fleeBot = makeWorldBot({
      flatFloor: 'stone',
      flatRadius: 14,
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [
        ['2,64,0', 'lava'],
        ['3,64,0', 'lava'],
      ],
    });
    const supervisor = new McSupervisor({ autonomyRadiusBlocks: 12 });
    const anchor = { x: 0.5, y: 64, z: 0.5 };
    try {
      const res = await fleeCreeper(fleeBot, {
        checkWithinAutonomyRadius: (pos) => supervisor.checkWithinAutonomyRadius(pos, anchor),
      })(
        { creeperPos: { x: -2.5, y: 64, z: 0.5 } },
        { checkAlive: () => ({ ok: true }), remainingMs: 3000, now: 1000 },
      );
      assert.equal(res.outcome, 'success', `应通过 ±45° 扇形绕开岩浆撤离，实际：${JSON.stringify(res)}`);
      assert.ok(Math.abs(res.output.sectorDeg) === 45 || Math.abs(res.output.sectorDeg) === 90);
      assert.ok(res.output.distance >= 7.0, `撤离距离应 >= 7 格，实际：${res.output.distance}`);
      assert.ok(Math.hypot(fleeBot._state.x - anchor.x, fleeBot._state.z - anchor.z) <= 12.1);
      assert.equal(fleeBot._controls.forward, false);
      assert.equal(fleeBot._controls.sprint, false);
      assert.equal(fleeBot._controls.jump, false);
    } finally {
      fleeBot._dispose();
    }

    // 0° 正后方被实心石墙堵死时同样走 ±45° 扇形绕避
    const wallBot = makeWorldBot({
      flatFloor: 'stone',
      flatRadius: 14,
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [
        ['2,64,0', 'stone'],
        ['2,65,0', 'stone'],
      ],
    });
    try {
      const wallRes = await fleeCreeper(wallBot, {
        checkWithinAutonomyRadius: (pos) => supervisor.checkWithinAutonomyRadius(pos, anchor),
      })(
        { creeperPos: { x: -2.5, y: 64, z: 0.5 } },
        { checkAlive: () => ({ ok: true }), remainingMs: 3000, now: 1000 },
      );
      assert.equal(wallRes.outcome, 'success');
      assert.ok(Math.abs(wallRes.output.sectorDeg) === 45 || Math.abs(wallRes.output.sectorDeg) === 90);
      assert.ok(wallRes.output.distance >= 7.0);
    } finally {
      wallBot._dispose();
    }

    // 紧缩活动半径 (autonomyRadiusBlocks=12)：edgeAnchor=(-8.5,64,0.5)，0°(+X) 在 +3.5 达半径边界（距苦力怕仅 6 格），
    // 必须改走 ±90° 侧面并在半径内拉开至 >= 7 格
    const edgeAnchor = { x: -8.5, y: 64, z: 0.5 };
    const strictSup = new McSupervisor({ autonomyRadiusBlocks: 12 });
    const edgeBot = makeWorldBot({
      flatFloor: 'stone',
      flatRadius: 15,
      x: 0.5,
      y: 64,
      z: 0.5,
    });
    try {
      const edgeRes = await fleeCreeper(edgeBot, {
        checkWithinAutonomyRadius: (pos) => strictSup.checkWithinAutonomyRadius(pos, edgeAnchor),
      })(
        { creeperPos: { x: -2.5, y: 64, z: 0.5 } },
        { checkAlive: () => ({ ok: true }), remainingMs: 3000, now: 1000 },
      );
      const distFromAnchor = Math.hypot(edgeBot._state.x - edgeAnchor.x, edgeBot._state.z - edgeAnchor.z);
      assert.equal(edgeRes.outcome, 'success', `侧面扇区应在活动半径内拉开，实际：${JSON.stringify(edgeRes)}`);
      assert.equal(Math.abs(edgeRes.output.sectorDeg), 90);
      assert.ok(edgeRes.output.distance >= 7.0, `实际距苦力怕 ${edgeRes.output.distance}`);
      assert.ok(distFromAnchor <= 12.1, `不得越出 autonomyRadius，当前距锚点 ${distFromAnchor}`);
    } finally {
      edgeBot._dispose();
    }

    // 苦力怕贴近且所有方向受阻未能拉开 >= 7 格时诚实返回失败，且退避回退绝不跳崖
    const cliffBot = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [
        ['1,63,0', 'air'],
        ['1,62,0', 'air'],
        ['2,63,0', 'air'],
        ['2,62,0', 'air'],
      ],
    });
    assert.equal(
      isCreeperRetreatStepSafe(cliffBot, { retreatTarget: { x: 2, y: 64, z: 0 } }),
      false,
      '后退落点为悬崖时必须拦截 retreat-step 回退',
    );
    cliffBot._dispose();

    // 后退方向是上 1 格台阶（如矿道台阶）时应放行 retreat-step，避免误阻后困死原地
    const uphillBot = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [
        ['1,64,0', 'stone'],
        ['2,64,0', 'stone'],
      ],
    });
    assert.equal(
      isCreeperRetreatStepSafe(uphillBot, { retreatTarget: { x: 2, y: 65, z: 0 } }),
      true,
      '后退路径为安全的上 1 格台阶时必须允许 retreat-step 回退',
    );
    uphillBot._dispose();

    // 栅栏/石墙（1.5 格高）不可当成 1 格可上台阶，斜角双角阻塞也必须拦截
    const fenceBot = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [['1,64,0', 'oak_fence']],
    });
    assert.equal(
      isCreeperRetreatStepSafe(fenceBot, { retreatTarget: { x: 2, y: 64, z: 0 } }),
      false,
      'oak_fence 不可误判为可上 1 格台阶',
    );
    fenceBot._dispose();

    const diagBlockedBot = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [
        ['1,64,1', 'stone'],
        ['1,65,0', 'stone'],
        ['0,65,1', 'stone'],
      ],
    });
    assert.equal(
      isCreeperRetreatStepSafe(diagBlockedBot, { retreatTarget: { x: 1, y: 65, z: 1 } }),
      false,
      '斜向上台阶两侧角柱均被封堵时必须拦截 retreat-step',
    );
    diagBlockedBot._dispose();

    const diagOpenCornerBot = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [
        ['1,64,1', 'stone'],
        ['0,65,1', 'stone'],
      ],
    });
    assert.equal(
      isCreeperRetreatStepSafe(diagOpenCornerBot, { retreatTarget: { x: 1, y: 65, z: 1 } }),
      true,
      '斜向上台阶只要有一侧角柱净空应放行 retreat-step',
    );
    diagOpenCornerBot._dispose();

    // 长 >2 格撤离向量中间存在 2 格深沟时不得跳过中段校验
    const midPitBot = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [
        ['1,63,0', 'air'],
        ['1,62,0', 'air'],
      ],
    });
    assert.equal(
      isCreeperRetreatStepSafe(midPitBot, { retreatTarget: { x: 3, y: 64, z: 0 } }),
      false,
      '长距离撤离路径中段存在 2 格深沟时必须拦截',
    );
    midPitBot._dispose();

    const boxedBot = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [
        ['3,64,0', 'stone'], ['3,65,0', 'stone'],
        ['3,64,1', 'stone'], ['3,65,1', 'stone'],
        ['3,64,-1', 'stone'], ['3,65,-1', 'stone'],
        ['2,64,2', 'stone'], ['2,65,2', 'stone'],
        ['2,64,-2', 'stone'], ['2,65,-2', 'stone'],
        ['0,64,3', 'stone'], ['0,65,3', 'stone'],
        ['0,64,-3', 'stone'], ['0,65,-3', 'stone'],
      ],
    });
    try {
      const insufRes = await fleeCreeper(boxedBot)(
        { creeperPos: { x: -1.5, y: 64, z: 0.5 } },
        { checkAlive: () => ({ ok: true }), remainingMs: 1200, now: 1000 },
      );
      assert.equal(insufRes.outcome, 'failure');
      assert.equal(insufRes.reason, 'flee_creeper_insufficient_separation');
    } finally {
      boxedBot._dispose();
    }

    // 目标落点距离恰好处于 [7.0, 7.5] 边界（7.1 格处靠墙）时，不得在 remTarget <= 0.6 处提前刹停误报失败
    const tightDistBot = makeWorldBot({
      flatFloor: 'stone',
      flatRadius: 12,
      x: 2.5,
      y: 64,
      z: 0.5,
      speedPerTick: 0.25,
      blocks: [
        ['9,64,0', 'stone'],
        ['9,65,0', 'stone'],
      ],
    });
    try {
      const tightRes = await fleeCreeper(tightDistBot)(
        { creeperPos: { x: 1.4, y: 64, z: 0.5 } },
        { checkAlive: () => ({ ok: true }), remainingMs: 2500, now: 1000 },
      );
      assert.equal(tightRes.outcome, 'success', `紧贴 7.1 格目标不得提前刹停误判失败，实际：${JSON.stringify(tightRes)}`);
      assert.equal(tightRes.output.sectorDeg, 0);
      assert.ok(tightRes.output.distance >= 7.0, `紧贴目标逃离后距苦力怕应 >= 7.0，实际 ${tightRes.output.distance}`);
    } finally {
      tightDistBot._dispose();
    }

    // 开阔地苦力怕逃生应继续冲刺拉开 >= 11.0 格以真正甩开苦力怕追踪仇恨
    const openBot = makeWorldBot({
      flatFloor: 'stone',
      flatRadius: 18,
      x: 0.5,
      y: 64,
      z: 0.5,
      speedPerTick: 0.35,
    });
    try {
      const openRes = await fleeCreeper(openBot)(
        { creeperPos: { x: -2.5, y: 64, z: 0.5 } },
        { checkAlive: () => ({ ok: true }), remainingMs: 4500, now: 1000 },
      );
      assert.equal(openRes.outcome, 'success', `开阔地逃生应成功: ${JSON.stringify(openRes)}`);
      assert.ok(openRes.output.distance >= 11.0, `开阔地应拉开至 >= 11.0 格甩掉仇恨，实际 ${openRes.output.distance}`);
    } finally {
      openBot._dispose();
    }

    // 7.6 格已蓄爆苦力怕：不得在 7.5 格门槛处零移动提前返回，须继续跑出 >= 11.0 格
    const ignitedZoneBot = makeWorldBot({
      flatFloor: 'stone',
      flatRadius: 18,
      x: 0.5,
      y: 64,
      z: 0.5,
      speedPerTick: 0.35,
    });
    try {
      const izRes = await fleeCreeper(ignitedZoneBot)(
        { creeperPos: { x: -7.1, y: 64, z: 0.5 } },
        { checkAlive: () => ({ ok: true }), remainingMs: 4500, now: 1000 },
      );
      assert.equal(izRes.outcome, 'success', `7.6 格蓄爆区应成功继续跑开: ${JSON.stringify(izRes)}`);
      assert.ok((izRes.output.moved ?? 0) >= 2.5, `7.6 格蓄爆区不得零移动直接返回，实际 moved=${izRes.output.moved}`);
      assert.ok(izRes.output.distance >= 11.0, `7.6 格起跑应继续拉开至 >= 11.0 格，实际 ${izRes.output.distance}`);
    } finally {
      ignitedZoneBot._dispose();
    }

    // 河岸夹击：干地旁向与斜向被石墙堵死、仅 0° 前方为河流时，允许下水脱险至 >= 7.0 格
    const riverBlocks = [];
    for (const [wx, wz] of [
      [1, 1], [1, -1], [0, 2], [0, -2], [-1, 2], [-1, -2], [2, 2], [2, -2],
    ]) {
      riverBlocks.push([`${wx},64,${wz}`, 'stone']);
      riverBlocks.push([`${wx},65,${wz}`, 'stone']);
    }
    for (let x = 2; x <= 14; x += 1) {
      for (let z = -2; z <= 2; z += 1) {
        riverBlocks.push([`${x},62,${z}`, 'dirt']);
        riverBlocks.push([`${x},63,${z}`, 'water']);
        riverBlocks.push([`${x},64,${z}`, 'water']);
        riverBlocks.push([`${x},65,${z}`, 'air']);
      }
    }
    const riverBot = makeWorldBot({
      flatFloor: 'stone',
      flatRadius: 15,
      x: 0.5,
      y: 64,
      z: 0.5,
      speedPerTick: 0.3,
      blocks: riverBlocks,
    });
    try {
      const riverRes = await fleeCreeper(riverBot)(
        { creeperPos: { x: -2.5, y: 64, z: 0.5 } },
        { checkAlive: () => ({ ok: true }), remainingMs: 4500, now: 1000 },
      );
      assert.equal(riverRes.outcome, 'success', `河岸被堵时应允许下水脱险，实际：${JSON.stringify(riverRes)}`);
      assert.equal(riverRes.output.usedWater, true, `应标记使用了水域兜底撤离，实际：${JSON.stringify(riverRes.output)}`);
      assert.ok(riverRes.output.distance >= 7.0, `下水脱险后距苦力怕应 >= 7.0，实际 ${riverRes.output.distance}`);
    } finally {
      riverBot._dispose();
    }
  });

  // ============================================================
  // AC-7: 优先级压制正确性
  // ============================================================
  await test('AC-7：并发触发多种危险时，pumpReflex 严格按 115 > 112 > 110 > 105 > 100 > 90 降序返回', async () => {
    const channels = new McReflexChannels();
    const engine = new ReflexEngine({
      channels: channels.channels(),
      candidates: channels.candidateMap(),
    });
    const halt = new PerEntityHaltBarrier('e-prio');
    const damageMarkers = new Map();
    damageMarkers.set('e-prio', {
      sourceHandle: '401',
      sourceName: 'Zombie',
      rawEntity: { id: 401, name: 'zombie', type: 'mob' },
    });

    const fired = await pumpReflex('e-prio', {
      owner: {},
      connectionOf: () => ({
        vitals: () => ({ health: 14, food: 20, airborne: false, position: { x: 0.5, y: 64, z: 0.5 } }),
        observe: async () => [
          { handle: '401', displayName: 'Zombie', category: 'hostileMob', position: { x: 3, y: 64, z: 0 }, distance: 3 },
          { handle: '402', displayName: 'Creeper', category: 'hostileMob', position: { x: 0, y: 64, z: 4 }, distance: 4 },
        ],
      }),
      reflex: channels,
      engineFor: () => engine,
      haltBarrierFor: () => halt,
      resolveEntityPosition: () => null,
      now: () => 30_000,
      readHazardSnapshot: () => ({
        lavaFire: { kind: 'lava', inLava: true, onFire: true, blockName: 'lava', selfPos: { x: 0.5, y: 64, z: 0.5 } },
        suffocating: { headPos: { x: 0, y: 65, z: 0 }, blockName: 'sand', crushable: true, selfPos: { x: 0.5, y: 64, z: 0.5 } },
        drowning: { oxygenLevel: 5, ceilingBlocked: false, selfPos: { x: 0.5, y: 64, z: 0.5 } },
      }),
      lastHealth: new Map([['e-prio', 18]]),
      lastThreats: new Map(),
      damageMarkers,
    });

    const ids = fired.map((d) => d.channel.id);
    assert.deepEqual(ids, [
      'on-lava-fire',
      'on-suffocating',
      'on-drowning',
      'on-creeper-fuse',
      'on-damaged',
      'on-threat-nearby',
    ]);
  });

  // ============================================================
  // AC-8: P0 急停毫秒级清理（各原语 + CharacterRuntime 禁自恢复）
  // ============================================================
  await test('AC-8：急停立即中止全部 5 个原语并清空 jump/sprint/forward；CharacterRuntime 急停后绝不自恢复 Mode', async () => {
    const scenarios = [
      {
        name: 'escapeLavaFire',
        bot: () => makeWorldBot({ flatFloor: 'stone', blocks: [['0,64,0', 'lava']], speedPerTick: 0.05 }),
        run: (b, ctx) => escapeLavaFire(b)({}, ctx),
      },
      {
        name: 'surfaceWater',
        bot: () =>
          makeWorldBot({
            oxygenLevel: 5,
            isInWater: true,
            blocks: [
              ['0,62,0', 'stone'],
              ['0,63,0', 'water'],
              ['0,64,0', 'water'],
              ['0,65,0', 'water'],
              ['0,66,0', 'water'],
              ['0,67,0', 'water'],
              ['0,68,0', 'air'],
            ],
            y: 63,
            speedPerTick: 0.05,
          }),
        run: (b, ctx) => surfaceWater(b)({}, ctx),
      },
      {
        name: 'stepOutSuffocation',
        bot: () => makeWorldBot({ flatFloor: 'stone', blocks: [['0,65,0', 'sand']], speedPerTick: 0.05 }),
        run: (b, ctx) => stepOutSuffocation(b)({}, ctx),
      },
      {
        name: 'clearSuffocatingBlock',
        bot: () => makeWorldBot({ flatFloor: 'stone', blocks: [['0,65,0', 'sand']], digDelayMs: 500 }),
        run: (b, ctx) => clearSuffocatingBlock(b)({}, ctx),
      },
      {
        name: 'fleeCreeper',
        bot: () => makeWorldBot({ flatFloor: 'stone', flatRadius: 12, speedPerTick: 0.05 }),
        run: (b, ctx) => fleeCreeper(b)({ creeperPos: { x: -2.5, y: 64, z: 0.5 } }, ctx),
      },
    ];

    for (const sc of scenarios) {
      const bot = sc.bot();
      const halt = new PerEntityHaltBarrier(`halt-${sc.name}`);
      setTimeout(() => halt.halt('user-halt'), 35);
      try {
        const res = await sc.run(bot, {
          checkAlive: () => (halt.isHalted ? { ok: false, reason: 'P0急停' } : { ok: true }),
          remainingMs: 3000,
          now: 1000,
        });
        assert.equal(res.outcome, 'interrupted', `${sc.name} 急停必须返回 interrupted，实际 ${JSON.stringify(res)}`);
        assert.equal(bot._controls.forward, false, `${sc.name} 急停必须释放 forward`);
        assert.equal(bot._controls.sprint, false, `${sc.name} 急停必须释放 sprint`);
        assert.equal(bot._controls.jump, false, `${sc.name} 急停必须释放 jump`);
      } finally {
        bot._dispose();
      }
    }

    // CharacterRuntime：在反射期间触发 P0 急停，解除急停后绝不自恢复 accompany Mode
    const haltTempDir = await mkdtemp(join(tempRoot, 'rt-halt-'));
    const bot = makeWorldBot({
      flatFloor: 'stone',
      blocks: [['0,64,0', 'lava']],
      speedPerTick: 0.05,
    });
    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'plana', offlineMode: true, viewDistance: 32 },
      async () => bot,
    );
    await conn.connect();
    const haltBarrier = new PerEntityHaltBarrier('ent-halt');
    const runner = new WorkerScriptRunner();
    const store = new BehaviorScriptStore({ dataDir: haltTempDir, validator: runner });
    const rt = new CharacterRuntime({
      entityId: 'ent-halt',
      username: 'plana',
      connection: conn,
      haltBarrier,
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: store,
      defaultViewDistance: 32,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => Date.now(),
    });
    try {
      await rt.replaceBehavior(
        'idle_halt_probe',
        `export const meta = { name: 'idle_halt_probe', description: 'idle halt probe', params: {} };
         export async function run(api) {
           while (!api.aborted) { await api.actions.wait({ ms: 40 }); }
           return { ok: true };
         }`,
      );
      await rt.setIdle('idle_halt_probe');
      assert.equal(rt.getStatus().idleSlot.name, 'idle_halt_probe');

      const pumpPromise = rt.pumpReflexNow();
      setTimeout(() => haltBarrier.halt('emergency-stop'), 40);
      await pumpPromise;

      assert.equal(rt.state, 'halted');
      assert.equal(rt.getStatus().idleSlot.name, null, '急停必须清空挂载的 Idle Slot');
      assert.equal(bot._controls.forward, false);
      assert.equal(bot._controls.sprint, false);
      assert.equal(bot._controls.jump, false);

      haltBarrier.unhalt();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(rt.getStatus().idleSlot.name, null, '解除急停后绝不自恢复 Idle 或旧 Mode');
      assert.equal(rt.getStatus().activeBehavior, null);
    } finally {
      await rt.dispose();
      await conn.disconnect();
      bot._dispose();
      await rm(haltTempDir, { recursive: true, force: true });
    }
  });

  // ============================================================
  // AC-9: CharacterRuntime 端到端抢占恢复、ActionLog、防刷屏与自然语言隔离
  // ============================================================
  await test('AC-9：CharacterRuntime 抢占持续 Mode、高显著 ActionLog、纯自然语言观察 8s 节流与窄授权回退', async () => {
    const rtDir = await mkdtemp(join(tempRoot, 'rt-e2e-'));
    const bot = makeWorldBot({
      flatFloor: 'stone',
      flatRadius: 12,
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [['0,64,0', 'lava']],
    });
    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'plana', offlineMode: true, viewDistance: 32 },
      async () => bot,
    );
    await conn.connect();

    let logicClock = 100_000;
    const observations = [];
    const actionRecords = [];
    const stateReports = [];
    const haltBarrier = new PerEntityHaltBarrier('ent-e2e');
    const runner = new WorkerScriptRunner();
    const store = new BehaviorScriptStore({ dataDir: rtDir, validator: runner });
    const rt = new CharacterRuntime({
      entityId: 'ent-e2e',
      username: 'plana',
      connection: conn,
      haltBarrier,
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: store,
      defaultViewDistance: 32,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      now: () => logicClock,
      onObservation: (ev) => observations.push(ev),
      onActionRecord: (rec) => actionRecords.push(rec),
      onStateReport: (snap) => {
        stateReports.push(snap);
        return true;
      },
    });

    const INTERNAL_IDS = [
      'on-lava-fire',
      'on-suffocating',
      'on-drowning',
      'on-creeper-fuse',
      'escape-lava-fire',
      'surface-water',
      'step-out-suffocation',
      'clear-suffocating-block',
      'flee-creeper',
      'guard-hold',
      'retreat-step',
      'hostileMob',
      'suffocating_non_crushable_block',
    ];

    try {
      // 1. 挂载 Idle 小动作并触发岩浆 0ms 抢占反射
      await rt.replaceBehavior(
        'idle_lava_probe',
        `export const meta = { name: 'idle_lava_probe', description: 'idle lava probe', params: {} };
         export async function run(api) {
           while (!api.aborted) { await api.actions.wait({ ms: 40 }); }
           return { ok: true };
         }`,
      );
      const idleRes = await rt.setIdle('idle_lava_probe');
      assert.equal(idleRes.ok, true);
      assert.equal(rt.getStatus().activeBehavior?.behaviorName, 'idle_lava_probe');

      await rt.pumpReflexNow();

      assert.ok(
        stateReports.some((r) => r.activity?.name === '避火脱险' && r.activity?.state === '执行中'),
        '状态上报应显示中文反射标签「避火脱险」',
      );
      const lavaLogs = actionRecords.filter((r) => r.activityName === 'on-lava-fire');
      assert.equal(lavaLogs.length, 1);
      assert.equal(lavaLogs[0].kind, 'safety');
      assert.equal(lavaLogs[0].salience, 'high');
      assert.equal(lavaLogs[0].outcome, 'completed');

      assert.equal(observations.length, 1, '首次危险反射应发出高显著 [Minecraft 紧急] 观察');
      assert.match(observations[0].content, /^\[Minecraft 紧急\] /);
      assert.equal(observations[0].meta.salience, 'high');
      assert.equal(observations[0].meta.memoryHint, 'highlight');
      assert.equal(observations[0].meta.reflexChannel, 'on-lava-fire');
      for (const id of INTERNAL_IDS) {
        assert.equal(observations[0].content.includes(id), false, `自然语言观察不得泄露内部标识 ${id}`);
      }

      // 等 Idle 小动作自动重新挂起
      const resumed = await waitFor(() => rt.getStatus().activeBehavior?.behaviorName === 'idle_lava_probe', 3000);
      assert.equal(resumed, true, '岩浆脱险回完全空闲后应重新挂起已挂载的 Idle 小动作');

      // 2. 8s 冷却期内（+2s）再次触发四面堵死 + sand 窒息：应走窄授权挖开沙块、记 ActionLog 但不重复发 observation
      logicClock += 2_000;
      const sx = Math.floor(bot._state.x);
      const sy = Math.floor(bot._state.y);
      const sz = Math.floor(bot._state.z);
      bot._blocks.set(`${sx},${sy + 1},${sz}`, 'sand');
      bot._blocks.set(`${sx + 1},${sy},${sz}`, 'stone');
      bot._blocks.set(`${sx - 1},${sy},${sz}`, 'stone');
      bot._blocks.set(`${sx},${sy},${sz + 1}`, 'stone');
      bot._blocks.set(`${sx},${sy},${sz - 1}`, 'stone');

      await rt.pumpReflexNow();
      assert.equal(bot._digCalls.length, 1, '四面堵死+沙块时 CharacterRuntime 应经窄授权自动回退 clear-suffocating-block');
      assert.equal(bot._digCalls[0].name, 'sand');
      const suffSandLogs = actionRecords.filter((r) => r.activityName === 'on-suffocating');
      assert.equal(suffSandLogs.length, 1);
      assert.equal(suffSandLogs[0].outcome, 'completed');
      assert.equal(observations.length, 1, '8s 冷却窗口内二次环境反射不得刷屏发观察');

      // 3. 超过 8s 冷却后（+9s），四面堵死 + stone 窒息：绝不挖石头，落入 guard-hold 但上报 failed + 求救自然语言观察
      logicClock += 9_000;
      bot._blocks.set(`${sx},${sy + 1},${sz}`, 'stone');
      const digCountBeforeStone = bot._digCalls.length;
      await rt.pumpReflexNow();
      assert.equal(bot._digCalls.length, digCountBeforeStone, '非落砂石头窒息绝不允许破坏墙体');

      const suffLogs = actionRecords.filter((r) => r.activityName === 'on-suffocating');
      assert.equal(suffLogs.length, 2);
      assert.equal(suffLogs[1].outcome, 'failed', '非落砂不可自挖时 ActionLog 应诚实标为 failed');
      assert.equal(suffLogs[1].salience, 'high');

      assert.equal(observations.length, 2, '冷却到期后应通知慢脑/玩家救援');
      assert.equal(observations[1].meta.reflexChannel, 'on-suffocating');
      assert.equal(observations[1].meta.outcome, 'failure');
      for (const id of INTERNAL_IDS) {
        assert.equal(observations[1].content.includes(id), false, `失败求助观察不得泄露内部标识 ${id}`);
      }

      // 4. 全通道观察文本零内部标识泄露校验（on-lava-fire / on-suffocating / on-drowning / on-creeper-fuse）
      for (const chId of ['on-lava-fire', 'on-suffocating', 'on-drowning', 'on-creeper-fuse']) {
        for (const cand of ['escape-lava-fire', 'step-out-suffocation', 'clear-suffocating-block', 'surface-water', 'flee-creeper', 'retreat-step']) {
          for (const outcome of ['success', 'failure']) {
            const txt = formatHazardReflexObservation({
              channelId: chId,
              candidateId: cand,
              outcome,
              executed: outcome === 'success',
              preemptedBehavior: 'accompany',
            });
            for (const id of INTERNAL_IDS) {
              assert.equal(txt.includes(id), false, `${chId}/${cand}/${outcome} 不得泄露 ${id}`);
            }
          }
        }
      }

      // 5. 政策重排 prefer: ['clear-suffocating-block'] 且有开放出口时，CharacterRuntime 仍强制先走零破坏 step-out-suffocation
      const polRes = rt.setReflexPolicy('on-suffocating', {
        enabled: true,
        prefer: ['clear-suffocating-block', 'step-out-suffocation'],
        allowAttack: false,
      });
      assert.equal(polRes.ok, true);
      logicClock += 9_000;
      const sx2 = Math.floor(bot._state.x);
      const sy2 = Math.floor(bot._state.y);
      const sz2 = Math.floor(bot._state.z);
      bot._blocks.set(`${sx2},${sy2 + 1},${sz2}`, 'sand');
      bot._blocks.set(`${sx2 + 1},${sy2},${sz2}`, 'air');
      bot._blocks.set(`${sx2 + 1},${sy2 + 1},${sz2}`, 'air');
      bot._blocks.set(`${sx2 + 1},${sy2 - 1},${sz2}`, 'stone');
      const digCountBeforeOpen = bot._digCalls.length;
      await rt.pumpReflexNow();
      assert.equal(bot._digCalls.length, digCountBeforeOpen, '即使政策重排，存在开放出口时也必须零破坏走出');

      // 6. on-drowning 契约校验（cooldownMs=2000, fallback=surface-water）与含水草水域脱困不按 sneak 且恢复 accompany
      const chCfg = rt.getStatus().reflexState.channels.find((c) => c.channelId === 'on-drowning');
      assert.ok(chCfg !== undefined, 'reflexState 必须注册 on-drowning 通道');
      const drownDef = mcReflexChannels().find((c) => c.id === 'on-drowning');
      assert.equal(drownDef?.cooldownMs, 2000, 'on-drowning cooldownMs 必须为 2000');
      assert.equal(drownDef?.fallback, 'surface-water', 'on-drowning fallback 必须为 surface-water');

      const drownBlocks = [];
      for (let dx = -2; dx <= 2; dx += 1) {
        for (let dz = -2; dz <= 2; dz += 1) {
          drownBlocks.push([`${dx},62,${dz}`, 'stone']);
          drownBlocks.push([`${dx},63,${dz}`, 'water']);
          drownBlocks.push([`${dx},64,${dz}`, 'water']);
          drownBlocks.push([`${dx},65,${dz}`, 'water']);
          drownBlocks.push([`${dx},66,${dz}`, 'air']);
        }
      }
      drownBlocks.push(['0,63,0', 'kelp']);
      drownBlocks.push(['0,64,0', 'seagrass']);
      const drownBot = makeWorldBot({
        x: 0.5,
        y: 63,
        z: 0.5,
        oxygenLevel: 6,
        isInWater: true,
        blocks: drownBlocks,
      });
      const drownConn = new McConnection(
        { host: '127.0.0.1', port: 25565, username: 'plana_water', offlineMode: true, viewDistance: 32 },
        async () => drownBot,
      );
      await drownConn.connect();
      const drownDir = await mkdtemp(join(tempRoot, 'rt-drown-'));
      const drownLogs = [];
      const rtDrown = new CharacterRuntime({
        entityId: 'ent-e2e-drown',
        username: 'plana_water',
        connection: drownConn,
        haltBarrier: new PerEntityHaltBarrier('ent-e2e-drown'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: new WorkerScriptRunner(),
        scriptStore: new BehaviorScriptStore({ dataDir: drownDir, validator: runner }),
        defaultViewDistance: 32,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 5000,
        defaultMode: 'accompany',
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 10,
        now: () => logicClock + 100_000,
        onActionRecord: (rec) => drownLogs.push(rec),
      });
      try {
        await rtDrown.replaceBehavior(
          'idle_water_probe',
          `export const meta = { name: 'idle_water_probe', description: 'idle water probe', params: {} };
           export async function run(api) {
             while (!api.aborted) { await api.actions.wait({ ms: 40 }); }
             return { ok: true };
           }`,
        );
        const mWater = await rtDrown.setIdle('idle_water_probe');
        assert.equal(mWater.ok, true);
        await rtDrown.pumpReflexNow();
        const firedDrown = drownLogs.filter((r) => r.activityName === 'on-drowning');
        assert.ok(firedDrown.length >= 1, '水下缺氧必须触发 on-drowning 反射');
        assert.equal(firedDrown[0].outcome, 'completed', '含水草深水上浮应完成脱困');
        assert.equal(
          drownBot._controlHistory.some(([ctrl, on]) => ctrl === 'sneak' && on === true),
          false,
          'CharacterRuntime 执行 on-drowning 时绝不得按 sneak',
        );
        const resumedAfterWater = await waitFor(
          () => rtDrown.getStatus().activeBehavior?.behaviorName === 'idle_water_probe',
          3000,
        );
        assert.equal(resumedAfterWater, true, '水下脱险回完全空闲后应重新挂起 Idle 小动作');
      } finally {
        await rtDrown.dispose();
        await drownConn.disconnect();
        drownBot._dispose();
        await rm(drownDir, { recursive: true, force: true });
      }
    } finally {
      await rt.dispose();
      await conn.disconnect();
      bot._dispose();
      await rm(rtDir, { recursive: true, force: true });
    }
  });

  // ============================================================
  // AC-10: 普通未知伤害不回归 & 通道清除隔离
  // ============================================================
  await test('AC-10：无环境危险特征降血仍走 on-unknown-damage；环境通道清除不干扰 on-unknown-damage；triggerEvent 错配拦截', async () => {
    const channels = new McReflexChannels();
    const engine = new ReflexEngine({
      channels: channels.channels(),
      candidates: channels.candidateMap(),
    });
    const halt = new PerEntityHaltBarrier('e-unk');

    let nowMs = 50_000;
    let health = 20;
    let hazardSnap = { lavaFire: null, suffocating: null, drowning: null, creeper: null };
    const lastHealth = new Map();
    const lastThreats = new Map();
    const damageMarkers = new Map();

    const deps = {
      owner: {},
      connectionOf: () => ({
        vitals: () => ({ health, food: 20, airborne: false, position: { x: 0.5, y: 64, z: 0.5 } }),
        observe: async () => [],
      }),
      reflex: channels,
      engineFor: () => engine,
      haltBarrierFor: () => halt,
      resolveEntityPosition: () => null,
      now: () => nowMs,
      readHazardSnapshot: () => hazardSnap,
      lastHealth,
      lastThreats,
      damageMarkers,
    };

    // 1. 先触发一次岩浆，随后离开岩浆触发清除
    hazardSnap = {
      lavaFire: { kind: 'lava', inLava: true, onFire: true, blockName: 'lava', selfPos: { x: 0.5, y: 64, z: 0.5 } },
      suffocating: null,
      drowning: null,
      creeper: null,
    };
    const fLava = await pumpReflex('e-unk', deps);
    assert.equal(fLava[0].channel.id, 'on-lava-fire');

    nowMs = 51_000;
    hazardSnap = { lavaFire: null, suffocating: null, drowning: null, creeper: null };
    const fClear = await pumpReflex('e-unk', deps);
    assert.equal(fClear.length, 0);

    // 2. 紧接着发生普通未知伤害（如高空摔伤）-> 必须走 on-unknown-damage
    nowMs = 51_200;
    health = 15;
    damageMarkers.set('e-unk', null);
    const fUnknown = await pumpReflex('e-unk', deps);
    assert.equal(fUnknown.length, 1);
    assert.equal(fUnknown[0].channel.id, 'on-unknown-damage');
    assert.equal(fUnknown[0].signal.sourceClass, 'unknown');
    assert.equal(fUnknown[0].candidate.id, 'retreat-step');

    // 3. 错配 triggerEvent 不得误命中环境通道
    const mismatchDecision = engine.observe(
      {
        eventId: 'bad-trigger',
        observedAt: new Date(60_000).toISOString(),
        sourceClass: 'unknown',
        sourceHandle: null,
        channelId: 'on-lava-fire',
        triggerEvent: 'damaged',
        threatActive: true,
        oneShot: true,
        facts: {},
      },
      0,
    );
    assert.equal(mismatchDecision.kind, 'none');

    // 4. fleeCreeper 躲避苦力怕时避开正前方附近另一只敌对生物（< 4.5m）并优先安全高地扇区
    const botMulti = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      entities: {
        creeperA: { id: 201, name: 'creeper', type: 'hostile', position: { x: -2.0, y: 64, z: 0.5 } },
        zombieFront: { id: 202, name: 'zombie', type: 'hostile', position: { x: 6.0, y: 64, z: 0.5 } },
      },
    });
    const haltMulti = new PerEntityHaltBarrier('e-multi');
    try {
      const fleeFn = fleeCreeper(botMulti);
      const fleeRes = await fleeFn(
        { handle: 'creeperA', creeperPos: { x: -2.0, y: 64, z: 0.5 } },
        {
          checkAlive: () => (haltMulti.isHalted ? { ok: false, reason: 'halted' } : { ok: true }),
          remainingMs: 3000,
          now: 2000,
          resolveEntityPosition: (h) => botMulti.entities[h]?.position ?? null,
        },
      );
      assert.notEqual(fleeRes.output?.sectorDeg, undefined, 'fleeCreeper 应选中可逃生扇区');
      assert.notEqual(
        fleeRes.output?.sectorDeg,
        0,
        `0° 方向有僵尸(<4.5m)时必须转选 ±45°/±90° 安全扇区，实测 sectorDeg=${fleeRes.output?.sectorDeg}`,
      );
    } finally {
      botMulti._dispose();
    }
  });

  // ============================================================
  // AC-11：createTacticalStepBack 扇形疾跑避崖跳台阶 + holdGuard 无盾不罚站
  // ============================================================
  await test('AC-11：createTacticalStepBack 扇形避崖疾跑拉开 5+ 格，全封死快速交还控制；holdGuard 无盾零耗时让权，有盾短举盾 400ms', async () => {
    // 1. 身后 0°(+X) 有 4 格悬崖（x>=2 掏空至空气），侧面 ±45°/±90° 安全且带 1 格台阶 -> 必须改选非 0° 并疾跑拉开 >=4 格
    const cliffBlocks = new Map();
    for (let x = -4; x <= 8; x += 1) {
      for (let z = -8; z <= 8; z += 1) {
        if (x >= 2 && Math.abs(z) <= 1) {
          cliffBlocks.set(`${x},63,${z}`, 'air');
          cliffBlocks.set(`${x},62,${z}`, 'air');
          cliffBlocks.set(`${x},61,${z}`, 'air');
          cliffBlocks.set(`${x},60,${z}`, 'air');
          cliffBlocks.set(`${x},59,${z}`, 'stone');
        } else {
          cliffBlocks.set(`${x},63,${z}`, 'stone');
          cliffBlocks.set(`${x},64,${z}`, 'air');
          cliffBlocks.set(`${x},65,${z}`, 'air');
        }
      }
    }
    const cliffBot = makeWorldBot({
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [...cliffBlocks.entries()],
    });
    const cliffHalt = new PerEntityHaltBarrier('e-cliff');
    try {
      const tacFn = createTacticalStepBack(cliffBot, stepBack(cliffBot));
      const res = await tacFn(
        { distance: 2, tacticalDistance: 5.5, direction: { x: -2.0, y: 64, z: 0.5 } },
        { checkAlive: () => (cliffHalt.isHalted ? { ok: false, reason: 'halted' } : { ok: true }), remainingMs: 2500, now: 1000 },
      );
      assert.equal(res.outcome, 'success', `存在安全侧向路线应成功战术撤离，实得=${JSON.stringify(res)}`);
      assert.notEqual(res.output?.sectorDeg, 0, '0° 后方为深崖时绝不直退跳崖');
      const finalSep = Math.hypot(cliffBot._state.x - (-2.0), cliffBot._state.z - 0.5);
      assert.ok(res.output?.retreatedDistance >= 3.0, `战术疾跑应明显拉开距离(>=3格)，实测 ${res.output?.retreatedDistance}`);
      assert.ok(finalSep >= 5.2, `撤离后距威胁应 >=5.2 格，实测 ${finalSep.toFixed(2)}`);
      assert.ok(cliffBot._state.y >= 64, '撤离过程不得坠崖');
    } finally {
      cliffBot._dispose();
    }

    // 2. 四面堵死高墙 -> createTacticalStepBack 立即失败返回 no_safe_escape_sector（不撞墙也不倒退）
    const boxBot = makeWorldBot({
      flatFloor: 'stone',
      x: 0.5,
      y: 64,
      z: 0.5,
      blocks: [
        ['1,64,0', 'stone'], ['1,65,0', 'stone'],
        ['-1,64,0', 'stone'], ['-1,65,0', 'stone'],
        ['0,64,1', 'stone'], ['0,65,1', 'stone'],
        ['0,64,-1', 'stone'], ['0,65,-1', 'stone'],
      ],
    });
    try {
      const boxRes = await createTacticalStepBack(boxBot, stepBack(boxBot))(
        { distance: 2, tacticalDistance: 5.5, direction: { x: -1.5, y: 64, z: 0.5 } },
        { checkAlive: () => ({ ok: true }), remainingMs: 2000, now: 1000 },
      );
      assert.equal(boxRes.outcome, 'failure');
      assert.equal(boxRes.reason, 'no_safe_escape_sector');
    } finally {
      boxBot._dispose();
    }

    // 3. holdGuard 无盾且未显式指定 durationMs -> 零等待立即返回 failure 让权给慢脑（禁止原地干蹲 1.5s）
    const noShieldBot = {
      heldItem: null,
      inventory: { slots: [] },
      clearControlStates() {},
      setControlState() {},
    };
    const t0 = Date.now();
    const noShieldRes = await holdGuard(noShieldBot)(
      {},
      { checkAlive: () => ({ ok: true }), remainingMs: 3000, now: 1000 },
    );
    const elapsedNoShield = Date.now() - t0;
    assert.equal(noShieldRes.outcome, 'failure');
    assert.equal(noShieldRes.reason, 'no_escape_and_no_shield');
    assert.equal(noShieldRes.output?.heldMs, 0);
    assert.ok(elapsedNoShield < 150, `无盾回退必须毫秒级交还控制权，实际耗时 ${elapsedNoShield}ms`);

    // 4. holdGuard 副手持有 shield 时举盾短防 400ms 并在退出时释放 activate/deactivateItem
    let activatedOffHand = null;
    let deactivated = false;
    const offHandSlots = [];
    offHandSlots[45] = { name: 'shield', count: 1 };
    const shieldBot = {
      heldItem: null,
      inventory: { slots: offHandSlots },
      clearControlStates() {},
      setControlState() {},
      activateItem(off) { activatedOffHand = off; },
      deactivateItem() { deactivated = true; },
    };
    const shieldRes = await holdGuard(shieldBot)(
      {},
      { checkAlive: () => ({ ok: true }), remainingMs: 3000, now: 1000 },
    );
    assert.equal(shieldRes.outcome, 'success');
    assert.equal(shieldRes.output?.shielded, true);
    assert.equal(shieldRes.output?.heldMs, 400);
    assert.equal(activatedOffHand, true, '副手盾牌应传 activateItem(true)');
    assert.equal(deactivated, true, '持盾短防结束必须调用 deactivateItem 释放');
  });

  await test('AC-12 (批 3A): 熄灭营火非热害、开门通畅、绝境越半径逃岩浆、自放窒息自挖、远距玩家/隔墙怪/饥饿不误触 P1', async () => {
    const okCtx = { checkAlive: () => ({ ok: true }), remainingMs: 2500, now: 1000 };
    const flatAt = (overrides) => (pos) => {
      const fx = Math.floor(pos.x);
      const fy = Math.floor(pos.y);
      const fz = Math.floor(pos.z);
      const k = `${fx},${fy},${fz}`;
      if (Object.hasOwn(overrides, k)) return overrides[k];
      if (fy <= 63) return blockEntry('stone', { x: fx, y: fy, z: fz });
      return blockEntry('air', { x: fx, y: fy, z: fz });
    };

    // 1. campfire[lit=false] 不触发 on-lava-fire
    const unlitBot = {
      entity: { position: { x: 0.5, y: 64, z: 0.5 }, onFire: false, isInLava: false },
      blockAt: flatAt({
        '0,64,0': { ...blockEntry('campfire', { x: 0, y: 64, z: 0 }), getProperties: () => ({ lit: false }) },
      }),
    };
    assert.equal(detectEnvironmentHazards(unlitBot).lavaFire, null, '熄灭营火不应触发 on-lava-fire');

    // 2. 已开启木门在 isCreeperRetreatStepSafe 中视为可通过
    const doorBot = {
      entity: { position: { x: 0.5, y: 64, z: 0.5 } },
      blockAt: flatAt({
        '1,64,0': { ...blockEntry('oak_door', { x: 1, y: 64, z: 0 }), open: true },
        '1,65,0': { ...blockEntry('oak_door', { x: 1, y: 65, z: 0 }), open: true },
      }),
    };
    assert.equal(
      isCreeperRetreatStepSafe(doorBot, { retreatTarget: { x: 2, y: 64, z: 0 } }),
      true,
      '已开木门应允许苦力怕紧急后撤通过',
    );

    // 3. escapeLavaFire 半径内无安全点时自动越界逃出岩浆
    let lavaMovedTo = null;
    const lavaBot = {
      entity: { position: { x: 0.5, y: 64, z: 0.5 }, isInLava: true, yaw: 0, pitch: 0 },
      blockAt: flatAt({
        '0,64,0': blockEntry('lava', { x: 0, y: 64, z: 0 }, { boundingBox: 'empty' }),
        '1,64,0': blockEntry('stone', { x: 1, y: 64, z: 0 }),
        '1,65,0': blockEntry('stone', { x: 1, y: 65, z: 0 }),
        '0,64,1': blockEntry('stone', { x: 0, y: 64, z: 1 }),
        '0,65,1': blockEntry('stone', { x: 0, y: 65, z: 1 }),
        '0,64,-1': blockEntry('stone', { x: 0, y: 64, z: -1 }),
        '0,65,-1': blockEntry('stone', { x: 0, y: 65, z: -1 }),
      }),
      look: async () => {},
      lookAt: async () => {},
      clearControlStates() {},
      setControlState(ctrl, val) {
        if (ctrl === 'forward' && val) {
          lavaBot.entity.position.x = -0.5;
          lavaBot.entity.isInLava = false;
          lavaMovedTo = -0.5;
        }
      },
    };
    const lavaRes = await escapeLavaFire(lavaBot, {
      checkWithinAutonomyRadius: (p) => (p.x >= 0 ? { ok: true } : { ok: false, detail: 'radius' }),
    })({}, okCtx);
    assert.equal(lavaRes.outcome, 'success', `岩浆半径内无生路时应豁免越界保命: ${JSON.stringify(lavaRes)}`);
    assert.equal(lavaMovedTo, -0.5);

    // 4. clearSuffocatingBlock 允许自放非落砂块（isSelfPlaced: true）但默认仍拦非自放石头
    const sufOverrides = {
      '0,65,0': blockEntry('stone', { x: 0, y: 65, z: 0 }, { boundingBox: 'block', diggable: true }),
    };
    let sufDug = 0;
    const sufBot = {
      entity: { position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, pitch: 0 },
      blockAt: flatAt(sufOverrides),
      dig: async (blk) => {
        sufDug += 1;
        sufOverrides[`${blk.position.x},${blk.position.y},${blk.position.z}`] = blockEntry('air', blk.position);
      },
      lookAt: async () => {},
      stopDigging() {},
    };
    assert.equal((await clearSuffocatingBlock(sufBot)({}, okCtx)).reason, 'suffocating_non_crushable_block');
    assert.equal((await clearSuffocatingBlock(sufBot, { isSelfPlaced: () => true })({}, okCtx)).outcome, 'success');
    assert.equal(sufDug, 1);

    // 5. pumpReflex: 20m 玩家不触 on-player-approach；隔墙怪不触 on-threat-nearby；starve 不触 on-unknown-damage
    const channels = new McReflexChannels();
    const engine = new ReflexEngine({ channels: mcReflexChannels(), now: () => 5000 });
    const halt = new PerEntityHaltBarrier('e-3a');
    const lastHealth = new Map([['e-3a', 20]]);
    const lastThreats = new Map();
    const damageMarkers = new Map();
    damageMarkers.set('e-3a', { sourceHandle: null, sourceName: null, rawEntity: null, damageType: 'starve' });
    const fired = await pumpReflex('e-3a', {
      connectionOf: () => ({
        vitals: () => ({ health: 19, position: { x: 0.5, y: 64, z: 0.5 } }),
        observe: async () => [
          { handle: 'p-far', category: 'player', displayName: 'Steve', distance: 20, position: { x: 20.5, y: 64, z: 0.5 } },
          { handle: 'z-wall', category: 'hostileMob', displayName: 'zombie', distance: 4, position: { x: 4.5, y: 64, z: 0.5 } },
        ],
      }),
      reflex: channels,
      engineFor: () => engine,
      haltBarrierFor: () => halt,
      resolveEntityPosition: (_id, h) =>
        h === 'p-far' ? { x: 20.5, y: 64, z: 0.5 } : { x: 4.5, y: 64, z: 0.5 },
      hasLineOfSight: () => false,
      now: () => 5000,
      lastHealth,
      lastThreats,
      damageMarkers,
    });
    assert.equal(fired.length, 0, '远距玩家、隔墙怪与饥饿扣血不应误触 P1 反射抢占');
  });

  await test('AC-13. 眼部 ±0.24 AABB 贴边窒息探测/走出/清砂 + in_wall 伤害兜底 + 禁用清理旧 episode', async () => {
    // 15a. 贴边蹭墙（中心格 102,12,-61 是空气，但 x=102.14 眼部 ±0.24 切入 101,12,-61 沙砾）
    const edgeOverrides = {
      '101,10,-61': blockEntry('stone', { x: 101, y: 10, z: -61 }, { boundingBox: 'block', diggable: true }),
      '101,11,-61': blockEntry('gravel', { x: 101, y: 11, z: -61 }, { boundingBox: 'block', diggable: true }),
      '101,12,-61': blockEntry('gravel', { x: 101, y: 12, z: -61 }, { boundingBox: 'block', diggable: true }),
      '102,10,-61': blockEntry('stone', { x: 102, y: 10, z: -61 }, { boundingBox: 'block', diggable: true }),
      '102,11,-61': blockEntry('air', { x: 102, y: 11, z: -61 }),
      '102,12,-61': blockEntry('air', { x: 102, y: 12, z: -61 }),
      '103,10,-61': blockEntry('stone', { x: 103, y: 10, z: -61 }, { boundingBox: 'block', diggable: true }),
      '103,11,-61': blockEntry('air', { x: 103, y: 11, z: -61 }),
      '103,12,-61': blockEntry('air', { x: 103, y: 12, z: -61 }),
      '102,10,-60': blockEntry('andesite', { x: 102, y: 10, z: -60 }, { boundingBox: 'block', diggable: true }),
      '102,11,-60': blockEntry('andesite', { x: 102, y: 11, z: -60 }, { boundingBox: 'block', diggable: true }),
      '102,12,-60': blockEntry('andesite', { x: 102, y: 12, z: -60 }, { boundingBox: 'block', diggable: true }),
      '102,10,-62': blockEntry('andesite', { x: 102, y: 10, z: -62 }, { boundingBox: 'block', diggable: true }),
      '102,11,-62': blockEntry('andesite', { x: 102, y: 11, z: -62 }, { boundingBox: 'block', diggable: true }),
      '102,12,-62': blockEntry('andesite', { x: 102, y: 12, z: -62 }, { boundingBox: 'block', diggable: true }),
    };
    const edgePos = { x: 102.14, y: 11, z: -60.5 };
    const edgeBot = {
      entity: { position: edgePos, yaw: 0, pitch: 0, oxygenLevel: 20 },
      blockAt: (v) => {
        const k = `${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`;
        return edgeOverrides[k] ?? blockEntry('air', { x: Math.floor(v.x), y: Math.floor(v.y), z: Math.floor(v.z) });
      },
      look: async (yaw) => {
        edgeBot.entity.yaw = yaw;
      },
      lookAt: async () => {},
      clearControlStates() {},
      setControlState(ctrl, val) {
        if (ctrl === 'forward' && val) {
          const nextX = edgePos.x - Math.sin(edgeBot.entity.yaw) * 0.45;
          const nextZ = edgePos.z - Math.cos(edgeBot.entity.yaw) * 0.45;
          const eyeY = Math.floor(edgePos.y + 1.62);
          const eyeBlk = edgeBot.blockAt({ x: Math.floor(nextX), y: eyeY, z: Math.floor(nextZ) });
          if (eyeBlk?.boundingBox !== 'block') {
            edgePos.x = nextX;
            edgePos.z = nextZ;
          }
        }
      },
      stopDigging() {},
      dig: async (blk) => {
        const k = `${blk.position.x},${blk.position.y},${blk.position.z}`;
        edgeOverrides[k] = blockEntry('air', blk.position);
      },
    };
    assert.equal(
      detectEnvironmentHazards({
        ...edgeBot,
        entity: { position: { x: 102.24, y: 11, z: -60.5 }, yaw: 0, pitch: 0, oxygenLevel: 20 },
      }).suffocating,
      null,
      '仅相切 x=102.24 扣 1e-6 容差不得误报窒息',
    );
    assert.equal(
      isSuffocatingBlock({ ...blockEntry('oak_slab', { x: 0, y: 0, z: 0 }), getProperties: () => ({ type: 'bottom' }) }),
      false,
    );
    assert.equal(
      isSuffocatingBlock({ ...blockEntry('oak_slab', { x: 0, y: 0, z: 0 }), getProperties: () => ({ type: 'double' }) }),
      true,
      '双层合体半砖必须判为窒息实心方块',
    );

    const snapEdge = detectEnvironmentHazards(edgeBot);
    assert.ok(snapEdge.suffocating !== null, '眼部 ±0.24 AABB 贴边蹭进沙砾必须报 suffocating');
    assert.deepEqual(snapEdge.suffocating.headPos, { x: 101, y: 12, z: -61 });
    assert.equal(snapEdge.suffocating.crushable, true);

    const okCtx = { checkAlive: () => ({ ok: true }), remainingMs: 2500, now: 1000 };
    const stepOutEdge = await stepOutSuffocation(edgeBot)({}, okCtx);
    assert.equal(stepOutEdge.outcome, 'success', `贴边窒息应成功向东脱困: ${JSON.stringify(stepOutEdge)}`);
    assert.ok(edgePos.x > 102.3, `脱困后 x=${edgePos.x} 应离开贴边卡头区`);

    // 15b. 四周墙封死但仅贴边卡进西侧 101,12,-61 沙砾 -> clearSuffocatingBlock 必须准确挖掉 101,12,-61
    edgePos.x = 102.14;
    edgeOverrides['103,11,-61'] = blockEntry('andesite', { x: 103, y: 11, z: -61 }, { boundingBox: 'block', diggable: true });
    edgeOverrides['103,12,-61'] = blockEntry('andesite', { x: 103, y: 12, z: -61 }, { boundingBox: 'block', diggable: true });
    const dugEdgeBlocks = [];
    edgeBot.dig = async (blk) => {
      const k = `${blk.position.x},${blk.position.y},${blk.position.z}`;
      dugEdgeBlocks.push(k);
      edgeOverrides[k] = blockEntry('air', blk.position);
    };
    const clearEdge = await clearSuffocatingBlock(edgeBot)({}, okCtx);
    assert.equal(clearEdge.outcome, 'success', `贴边无法侧退时应挖掉偏心压头沙砾: ${JSON.stringify(clearEdge)}`);
    assert.deepEqual(dugEdgeBlocks, ['101,12,-61']);

    // 15b-2. damageFallback: true 时即使 findSuffocatingHeadBlock === null 也不得空转 alreadyClear
    edgePos.x = 102.28;
    const fbStep = await stepOutSuffocation(edgeBot)({ damageFallback: true, headPos: { x: 101, y: 12, z: -61 } }, okCtx);
    assert.equal(fbStep.outcome, 'success');
    assert.equal(fbStep.output?.escaped, true, 'in_wall damageFallback 时必须真实迈步而不得空转 alreadyClear');
    assert.ok(edgePos.x > 102.45, `damageFallback 迈步后应真实离开边缘: ${edgePos.x}`);
    const fbClear = await clearSuffocatingBlock(edgeBot)({ damageFallback: true }, okCtx);
    assert.equal(fbClear.outcome, 'failure');
    assert.equal(fbClear.reason, 'suffocating_block_not_found');

    // 15c. pumpReflex: rawHazard.suffocating === null 时若收到 in_wall 伤害，触发 on-suffocating 兜底
    const chFall = new McReflexChannels();
    const engFall = new ReflexEngine({
      channels: mcReflexChannels(),
      candidates: Object.fromEntries(mcReflexCandidates().map((c) => [c.id, c])),
    });
    const haltFall = new PerEntityHaltBarrier('e-inwall');
    const dmInWall = new Map([
      ['e-inwall', { sourceHandle: null, sourceName: null, rawEntity: null, damageType: 'in_wall' }],
    ]);
    const firedInWall = await pumpReflex('e-inwall', {
      connectionOf: () => ({
        vitals: () => ({ health: 18, position: { x: 102.5, y: 11, z: -60.5 } }),
        observe: async () => [],
      }),
      reflex: chFall,
      engineFor: () => engFall,
      haltBarrierFor: () => haltFall,
      readHazardSnapshot: () => ({ lavaFire: null, suffocating: null, drowning: null, creeper: null }),
      now: () => 9000,
      lastHealth: new Map([['e-inwall', 20]]),
      lastThreats: new Map(),
      damageMarkers: dmInWall,
    });
    assert.ok(firedInWall.some((d) => d.channel.id === 'on-suffocating'), 'in_wall 伤害应作为窒息反射兜底唤醒');

    // 15d. 禁用通道后立即清理旧 episode，重新启用可直接触发不再卡 episode-already-fired
    chFall.setChannelPolicy('e-inwall', 'on-drowning', {
      enabled: false,
      prefer: ['surface-water'],
      allowAttack: false,
    });
    engFall.setPolicy(chFall.policyOf('e-inwall').policy);
    const drownSig = {
      eventId: 'ev-drown-1',
      observedAt: new Date(10_000).toISOString(),
      sourceClass: 'unknown',
      sourceHandle: null,
      channelId: 'on-drowning',
      triggerEvent: 'hazard-drowning',
      threatActive: true,
      oneShot: true,
      facts: { oxygenLevel: 6, ceilingBlocked: false },
    };
    // 先正常触发一次 -> 直接 setPolicy 禁用（不走 observe）-> 冷却外重新启用，旧 episode 必须已被清理
    chFall.setChannelPolicy('e-inwall', 'on-drowning', { enabled: true, prefer: ['surface-water'], allowAttack: false });
    engFall.setPolicy(chFall.policyOf('e-inwall').policy);
    assert.equal(engFall.observe(drownSig, 10_000).kind, 'fire');
    chFall.setChannelPolicy('e-inwall', 'on-drowning', { enabled: false, prefer: ['surface-water'], allowAttack: false });
    engFall.setPolicy(chFall.policyOf('e-inwall').policy);
    chFall.setChannelPolicy('e-inwall', 'on-drowning', { enabled: true, prefer: ['surface-water'], allowAttack: false });
    engFall.setPolicy(chFall.policyOf('e-inwall').policy);
    const reObs = engFall.observe({ ...drownSig, eventId: 'ev-drown-2' }, 13_500);
    assert.equal(reObs.kind, 'fire', `重新启用后冷却期外应立刻可触发，实际: ${JSON.stringify(reObs)}`);
  });

  // =========================================================================
  // 16. 2 格净高室内床上睡觉（pos.y = y+0.6875）不得误报头顶天花板窒息
  // =========================================================================
  await test('16. 2 格净高室内床上睡觉（pos.y=72.6875, 天花板 y=74）不误报窒息，床位实心压头仍真实告警', async () => {
    const sleepOverrides = {
      '0,71,0': blockEntry('oak_planks', { x: 0, y: 71, z: 0 }, { boundingBox: 'block' }),
      '0,72,0': blockEntry('white_bed', { x: 0, y: 72, z: 0 }, { boundingBox: 'block' }),
      '0,73,0': blockEntry('air', { x: 0, y: 73, z: 0 }),
      '0,74,0': blockEntry('stone', { x: 0, y: 74, z: 0 }, { boundingBox: 'block' }),
    };
    const makeSleepBot = (opts) => ({
      isSleeping: opts.isSleeping,
      entity: {
        position: opts.position ?? { x: 0.5, y: 72.6875, z: 0.5 },
        yaw: 0,
        pitch: 0,
        oxygenLevel: 20,
        ...(opts.pose !== undefined ? { pose: opts.pose } : {}),
      },
      blockAt: (v) => {
        const k = `${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`;
        return sleepOverrides[k] ?? blockEntry('air', { x: Math.floor(v.x), y: Math.floor(v.y), z: Math.floor(v.z) });
      },
    });

    // 16a. 正常 isSleeping=true，2 格净高屋顶在 y=74 -> 睡眠眼高 72.8875 在 y=72(white_bed)，不得误判 y=74 窒息
    const sleepingSnap = detectEnvironmentHazards(makeSleepBot({ isSleeping: true }));
    assert.equal(
      sleepingSnap.suffocating,
      null,
      `2 格高房间床上睡觉不得把 y=74 天花板误报为窒息: ${JSON.stringify(sleepingSnap.suffocating)}`,
    );

    // 16b. 仅 entity.pose === 2 (SLEEPING) 亦应按睡眠姿态检测
    const poseSnap = detectEnvironmentHazards(makeSleepBot({ isSleeping: false, pose: 2 }));
    assert.equal(
      poseSnap.suffocating,
      null,
      `entity.pose=2 睡眠姿态下不得误报天花板窒息: ${JSON.stringify(poseSnap.suffocating)}`,
    );

    // 16c. 发包竞态保护：isSleeping 尚未翻转为 true 但脚下是 white_bed 且 fracY=0.6875
    const raceSnap = detectEnvironmentHazards(makeSleepBot({ isSleeping: false }));
    assert.equal(
      raceSnap.suffocating,
      null,
      `上床竞态瞬间（脚下 *_bed 且 fracY=0.6875）不得误报天花板窒息: ${JSON.stringify(raceSnap.suffocating)}`,
    );

    // 16d. 对照：若睡眠眼位 (0, 72, 0) 自身塌落成实心沙砾（非床方块），仍必须真实报 suffocating
    sleepOverrides['0,72,0'] = blockEntry('gravel', { x: 0, y: 72, z: 0 }, { boundingBox: 'block', diggable: true });
    const buriedSnap = detectEnvironmentHazards(makeSleepBot({ isSleeping: true }));
    assert.ok(
      buriedSnap.suffocating !== null && buriedSnap.suffocating.headPos.y === 72,
      `睡眠眼位真实被沙砾埋住时仍须报 suffocating: ${JSON.stringify(buriedSnap.suffocating)}`,
    );
  });
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}

console.log(`\nMC8 汇总：${passed}/${total} 通过，失败 ${failures.length}`);
if (failures.length > 0) {
  process.exit(1);
}
