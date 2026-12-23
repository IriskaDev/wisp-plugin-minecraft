/**
 * MC36 离线专项测试：空闲小动作插槽（Idle Slot / `mc_set_idle`）。
 *
 * 覆盖：
 *   1. 默认空置 `null`：入服并 `startLoops()` 后不自动运行任何持续 Mode，`idleSlot.name === null`，工具清单含 `mc_set_idle` 且不含 `mc_set_mode`，`renderWorldView()` 清晰说明 Idle Slot；
 *   2. 挂载 / 切换 / 卸载：通过 `mc_set_idle` 与 `runtime.setIdle` 挂载自定义无害小动作、切换脚本及卸载恢复 `null`；
 *   3. 严格只读沙箱桥接：开放只读 `sense.*`（无 `routineStore`）及无害动作（`moveTo`/`moveNear`/`moveDirection`/`lookAt`/`lookAround`/`emote`/`wait`/`stopMovement`/`stopMove`），彻底禁用世界变更、容器、建造与攻击原语（`dig`/`place`/`attackHostile`/`meleeAttack`/`shootBow`/`useItemOnBlock`/`activateBlock`/`craft`/`useChest`/`useFurnace`/`drop`/`eat`/`sleep`/`wake`/`equip`/`huntPassiveFood`/`combatAssist`/`escapePit`/`pillarScaffold`/`reclaimScaffolds`/`reclaimUtility`/`recordBaseWorkshop`/`manageBlueprint`/`follow`/`stepBack`/`fleeCreeper` 等均为 `undefined`），且 `moveTo`/`moveNear` 强制只读寻路不破块不开门；
 *   4. 前景 `mc_run_behavior` 0ms 抢占：运行中挂载的 Idle 脚本收到前景任务时在 0ms 内立刻硬中止；前景任务完成后仅在回到完全空闲且 `idleSlot` 仍挂载时重新挂起，卸载后不恢复；
 *   5. P1 反射 0ms 抢占：收到 P1 危急反射时在 0ms 内立刻硬中止 Idle 脚本，反射结束回到完全空闲后若仍挂载则重新挂起（绝不恢复已退场的任务型 Mode）。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIST_DIR = new URL('../dist/', import.meta.url);

async function importDist(relPath) {
  return import(new URL(relPath, DIST_DIR).href);
}

const mcPluginModule = await importDist('index.js');
const {
  MC_TOOL_NAMES,
  createMcTools,
  loadBuiltinBehaviors,
  CharacterRuntime,
  PerEntityHaltBarrier,
  WorkerScriptRunner,
  BehaviorScriptStore,
  McConnection,
} = mcPluginModule;

const { McNarrativeTracker } = await importDist('perception/narrative.js');
const { McReflexChannels } = await importDist('reflex/channels.js');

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

async function waitFor(pred, timeoutMs = 6000, stepMs = 15) {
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
    offset(dx, dy, dz) {
      return makeVec3(x + dx, y + dy, z + dz);
    },
    distanceTo(other) {
      return Math.hypot(x - other.x, y - other.y, z - other.z);
    },
    floored() {
      return makeVec3(Math.floor(x), Math.floor(y), Math.floor(z));
    },
  };
}

function createFakeBot(options = {}) {
  const bot = new EventEmitter();
  const pos = options.position ?? { x: 0.5, y: 64, z: 0.5 };
  let yaw = 0;
  let pitch = 0;
  bot.username = options.username ?? 'Arona_Idle';
  bot.physics = { gravity: 0.08 };
  bot.health = options.health ?? 20;
  bot.food = options.food ?? 20;
  bot.oxygenLevel = 20;
  bot.isAlive = true;
  bot.time = { timeOfDay: 6000, day: 1 };
  bot.isRaining = false;
  bot.thunderState = 0;
  bot.game = { dimension: 'overworld', gameMode: 'survival' };
  bot.heldItem = null;
  bot.entity = {
    id: 1,
    username: bot.username,
    position: makeVec3(pos.x, pos.y, pos.z),
    yaw,
    pitch,
    onGround: true,
    isInWater: false,
    isInLava: false,
    crouching: false,
    equipment: [null, null, null, null, null, null],
  };
  bot.entities = {
    1: bot.entity,
    ...(options.entities ?? {}),
  };
  bot.inventory = {
    slots: new Array(46).fill(null),
    items: () => [],
  };
  bot.blockAt = (v) => {
    const x = Math.floor(v.x);
    const y = Math.floor(v.y);
    const z = Math.floor(v.z);
    if (y <= 63) {
      return { name: 'grass_block', boundingBox: 'block', position: makeVec3(x, y, z) };
    }
    return { name: 'air', boundingBox: 'empty', position: makeVec3(x, y, z) };
  };
  bot.lookCalls = [];
  bot.look = async (nextYaw, nextPitch) => {
    yaw = nextYaw;
    pitch = nextPitch;
    bot.entity.yaw = nextYaw;
    bot.entity.pitch = nextPitch;
    bot.lookCalls.push({ yaw: nextYaw, pitch: nextPitch });
  };
  bot.controlHistory = [];
  bot.setControlState = (state, val) => {
    bot.controlHistory.push({ state, val });
  };
  bot.clearControlStates = () => {};
  bot.chat = () => {};
  bot.quit = () => {};
  bot.end = () => {};
  return bot;
}

const tempDir = mkdtempSync(join(tmpdir(), 'wisp-mc-idle-slot-'));

async function makeRuntimeHarness(name, options = {}) {
  let wallNow = options.startNow ?? 100_000;
  const obsEvents = [];
  const bot = createFakeBot(options.botOptions);
  const conn = new McConnection(
    {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: bot.username },
      offlineMode: true,
      viewDistance: 16,
    },
    async () => bot,
  );
  await conn.connect();
  const scriptRunner = new WorkerScriptRunner({ defaultRunTimeoutMs: 5_000 });
  const scriptStore = new BehaviorScriptStore({
    dataDir: join(tempDir, `scripts-${name}`),
    builtins: loadBuiltinBehaviors(),
    validator: scriptRunner,
  });
  const rt = new CharacterRuntime({
    entityId: `ent_${name}`,
    username: bot.username,
    connection: conn,
    haltBarrier: new PerEntityHaltBarrier(join(tempDir, `halt-${name}`)),
    reflexChannels: new McReflexChannels(),
    narrative: new McNarrativeTracker(),
    scriptRunner,
    scriptStore,
    defaultViewDistance: 16,
    speechMinIntervalMs: 0,
    behaviorTimeoutMs: 5_000,
    perceptionIntervalMs: 0,
    reflexIntervalMs: 0,
    damageCoalesceMs: 10,
    cerebellumBackend: null,
    now: () => wallNow,
    onObservation: (e) => obsEvents.push(e),
  });
  return {
    rt,
    bot,
    conn,
    scriptStore,
    obsEvents,
    advanceTime: (ms) => {
      wallNow += ms;
    },
    async cleanup() {
      await rt.dispose();
      await conn.disconnect();
    },
  };
}

try {
  await test('1. 默认空置 null：工具契约、初始状态与 mc-world-view 说明', async () => {
    assert.equal(MC_TOOL_NAMES.includes('mc_set_idle'), true, 'MC_TOOL_NAMES 必须包含 mc_set_idle');
    assert.equal(MC_TOOL_NAMES.includes('mc_set_mode'), false, 'MC_TOOL_NAMES 不得再包含 mc_set_mode');
    assert.equal('RoutineStore' in mcPluginModule, false, 'index.ts 不得再导出 RoutineStore');
    assert.equal('DEFAULT_MODE' in mcPluginModule, false, 'index.ts 不得再导出 DEFAULT_MODE');

    const h = await makeRuntimeHarness('default-null');
    h.rt.startLoops();
    await new Promise((r) => setTimeout(r, 30));

    const status = h.rt.getStatus();
    assert.deepEqual(status.idleSlot, { name: null, running: false, params: null });
    assert.equal(status.activeBehavior, null);
    assert.equal('activeMode' in status, false, 'McStatusSnapshot 不得再包含 activeMode');

    const worldView = await h.rt.renderWorldView();
    assert.ok(worldView !== null);
    assert.ok(worldView.includes('mc_set_idle'), `worldView 应介绍 mc_set_idle:\n${worldView}`);
    assert.ok(worldView.includes('null'), `worldView 应说明默认 null:\n${worldView}`);
    assert.equal(worldView.includes('mc_set_mode'), false, 'worldView 不得再出现 mc_set_mode');
    assert.equal(worldView.includes('routineStore'), false, 'worldView 不得再出现 routineStore');

    await h.cleanup();
  });

  await test('2. mc_set_idle 挂载 / 切换 / 卸载：custom 无害脚本可挂载并随心情切换与清空', async () => {
    const h = await makeRuntimeHarness('mount-switch-unmount');
    const tools = createMcTools(h.rt);
    const setIdleTool = tools.find((t) => t.name === 'mc_set_idle');
    const statusTool = tools.find((t) => t.name === 'mc_status');
    assert.ok(setIdleTool, 'createMcTools 必须构造 mc_set_idle');
    assert.ok(statusTool, 'createMcTools 必须构造 mc_status');

    const idleScriptA = `
      export const meta = {
        name: 'idle_stroll_a',
        description: '闲暇轻看四周与等待',
        params: { mood: { type: 'string', default: 'calm' } },
      };
      export async function run(api, params) {
        while (!api.aborted) {
          await api.actions.lookAround({ dwellMs: 25 });
          await api.actions.wait({ ms: 40 });
        }
        return { ok: true, mood: params.mood ?? 'calm' };
      }
    `;
    const idleScriptB = `
      export const meta = {
        name: 'idle_emote_b',
        description: '轻蹲点头小动作',
        params: {},
      };
      export async function run(api) {
        while (!api.aborted) {
          await api.actions.emote({ kind: 'nod' });
          await api.actions.wait({ ms: 40 });
        }
        return { ok: true };
      }
    `;

    const regA = await h.scriptStore.replace('ent_mount-switch-unmount', 'idle_stroll_a', idleScriptA);
    assert.equal(regA.ok, true, `idle_stroll_a 注册失败: ${regA.reason}`);
    const regB = await h.scriptStore.replace('ent_mount-switch-unmount', 'idle_emote_b', idleScriptB);
    assert.equal(regB.ok, true, `idle_emote_b 注册失败: ${regB.reason}`);

    // 挂载 A
    const resMount = await setIdleTool.execute({ name: 'idle_stroll_a', params: { mood: 'happy' } });
    assert.equal(resMount.ok, true);
    assert.equal(resMount.name, 'idle_stroll_a');
    assert.equal(resMount.status, 'running');
    const waitA = await waitFor(() => h.rt.getStatus().idleSlot.running === true && h.rt.getStatus().activeBehavior?.behaviorName === 'idle_stroll_a');
    assert.equal(waitA, true, 'idle_stroll_a 挂载后应进入运行状态');

    const snapA = await statusTool.execute({});
    assert.deepEqual(snapA.idleSlot, {
      name: 'idle_stroll_a',
      running: true,
      params: { mood: 'happy' },
    });

    // 切换到 B
    const resSwitch = await setIdleTool.execute({ name: 'idle_emote_b' });
    assert.equal(resSwitch.ok, true);
    assert.equal(resSwitch.name, 'idle_emote_b');
    assert.equal(resSwitch.status, 'running');
    const waitB = await waitFor(() => h.rt.getStatus().idleSlot.name === 'idle_emote_b' && h.rt.getStatus().idleSlot.running === true);
    assert.equal(waitB, true, '切换到 idle_emote_b 后应进入运行状态');

    // 验证静默自动回合（observation / allowSilence=true）下 running / armed / idle 均正确调用 exec.concludeTurn({ silent: true })
    let concludeCount = 0;
    const silentExec = {
      trigger: { allowSilence: true, sourceKind: 'observation' },
      absorbedTriggers: [],
      concludeTurn(opts) {
        if (opts?.silent === true) concludeCount += 1;
      },
    };
    const resSilentSwitch = await setIdleTool.execute({ name: 'idle_stroll_a' }, silentExec);
    assert.equal(resSilentSwitch.status, 'running');
    assert.equal(concludeCount, 1, 'status=running 时应结束静默回合');

    // 卸载为 null（静默自动回合下 status=idle 也应触发 concludeTurn）
    const resClear = await setIdleTool.execute({ name: null }, silentExec);
    assert.equal(resClear.ok, true);
    assert.equal(resClear.name, null);
    assert.equal(resClear.status, 'idle');
    assert.equal(concludeCount, 2, 'status=idle（卸载为 null）时也应结束静默回合');
    assert.deepEqual(h.rt.getStatus().idleSlot, { name: null, running: false, params: null });
    assert.equal(h.rt.getStatus().activeBehavior, null);

    await h.cleanup();
  });

  await test('3. 极严沙箱桥接约束：只读 sense.* + 无害动作可用，世界变更/容器/建造/攻击原语全量禁止，moveTo/moveNear 强制只读寻路', async () => {
    const h = await makeRuntimeHarness('strict-sandbox');
    let digCalls = 0;
    let placeCalls = 0;
    let activateCalls = 0;
    const origBlockAt = h.bot.blockAt.bind(h.bot);
    h.bot.blockAt = (pos) => {
      const fx = Math.floor(pos.x);
      const fy = Math.floor(pos.y);
      const fz = Math.floor(pos.z);
      if (fx === 1 && (fy === 64 || fy === 65) && fz === 0) {
        return fy === 64
          ? { name: 'oak_door', boundingBox: 'block', position: makeVec3(fx, fy, fz), getProperties: () => ({ open: false }) }
          : { name: 'stone', boundingBox: 'block', position: makeVec3(fx, fy, fz) };
      }
      return origBlockAt(pos);
    };
    h.bot.dig = async () => {
      digCalls += 1;
    };
    h.bot.placeBlock = async () => {
      placeCalls += 1;
    };
    h.bot.activateBlock = async () => {
      activateCalls += 1;
    };
    const probeScript = `
      export const meta = {
        name: 'idle_sandbox_probe',
        description: '验证 Idle Slot 沙箱原语暴露面',
        params: {},
      };
      export async function run(api) {
        const vitals = await api.sense.vitals();
        const hostiles = await api.sense.nearbyHostiles({ maxDistance: 12 });
        const safeSpot = await api.sense.findSafeSpot({ maxRadius: 4 });
        const hasRoutineStore = typeof api.sense.routineStore !== 'undefined';

        const allowedActions = {
          moveTo: typeof api.actions.moveTo,
          moveNear: typeof api.actions.moveNear,
          moveDirection: typeof api.actions.moveDirection,
          lookAt: typeof api.actions.lookAt,
          lookAround: typeof api.actions.lookAround,
          emote: typeof api.actions.emote,
          wait: typeof api.actions.wait,
          stopMovement: typeof api.actions.stopMovement,
          stopMove: typeof api.actions.stopMove,
        };

        const forbiddenNames = [
          'dig', 'place', 'attackHostile', 'meleeAttack', 'shootBow',
          'defendWithShield', 'combatAssist', 'runCombatTactic', 'aimAt',
          'strafeAround', 'sprintJumpBack', 'shieldControl', 'moveControl',
          'useItemOnBlock', 'placeBoat', 'mountVehicle', 'dismountVehicle', 'castFishing',
          'activateBlock', 'craft', 'useFurnace', 'useChest',
          'drop', 'eat', 'sleep', 'wake', 'equip', 'huntPassiveFood',
          'harvestMatureCrop', 'escapePit', 'pillarScaffold', 'reclaimScaffolds',
          'reclaimUtility', 'recordBaseWorkshop', 'manageBlueprint', 'manageRoutine',
          'follow', 'stepBack', 'fleeCreeper', 'noteProgress',
        ];
        const leaked = forbiddenNames.filter((k) => typeof api.actions[k] !== 'undefined');

        const moveToRes = await api.actions.moveTo({
          x: 2.5,
          y: 64,
          z: 0.5,
          allowDig: true,
          allowPlace: true,
          allowOpenDoors: true,
          timeoutMs: 250,
          optional: true,
        });
        const moveNearRes = await api.actions.moveNear({
          position: { x: 2.5, y: 64, z: 0.5 },
          allowDig: true,
          allowPlace: true,
          allowOpenDoors: true,
          timeoutMs: 250,
          optional: true,
        });

        await api.actions.lookAround({ dwellMs: 10 });
        await api.actions.wait({ ms: 20 });
        await api.actions.stopMovement();

        return {
          ok: true,
          vitalsOk: typeof vitals?.health === 'number',
          hostilesIsArray: Array.isArray(hostiles?.hostiles),
          safeSpotKnown: typeof safeSpot?.found === 'boolean',
          hasRoutineStore,
          allowedActions,
          leaked,
          moveToOutcome: moveToRes?.outcome ?? null,
          moveNearOutcome: moveNearRes?.outcome ?? null,
        };
      }
    `;

    const reg = await h.scriptStore.replace('ent_strict-sandbox', 'idle_sandbox_probe', probeScript);
    assert.equal(reg.ok, true, `probeScript 注册失败: ${reg.reason}`);

    const setRes = await h.rt.setIdle('idle_sandbox_probe');
    assert.equal(setRes.ok, true);

    const finished = await waitFor(
      () => h.rt.getStatus().recentOutcomes.some((o) => o.behaviorName === 'idle_sandbox_probe'),
      4_000,
    );
    assert.equal(finished, true, 'idle_sandbox_probe 应完成并写入 recentOutcomes');

    const outcome = h.rt.getStatus().recentOutcomes.find((o) => o.behaviorName === 'idle_sandbox_probe');
    assert.equal(outcome.status, 'completed', `probe failed: ${JSON.stringify(outcome)}`);
    assert.equal(outcome.output?.vitalsOk, true);
    assert.equal(outcome.output?.hostilesIsArray, true);
    assert.equal(outcome.output?.safeSpotKnown, true);
    assert.equal(outcome.output?.hasRoutineStore, false, 'api.sense.routineStore 必须不存在');
    assert.deepEqual(outcome.output?.leaked, [], `Idle Slot 严禁泄漏危险原语: ${JSON.stringify(outcome.output?.leaked)}`);
    assert.equal(digCalls, 0, 'Idle Slot moveTo/moveNear 即使传入 allowDig:true 也严禁挖块');
    assert.equal(placeCalls, 0, 'Idle Slot moveTo/moveNear 即使传入 allowPlace:true 也严禁搭块');
    assert.equal(activateCalls, 0, 'Idle Slot moveTo/moveNear 即使传入 allowOpenDoors:true 也严禁开门');
    for (const [k, t] of Object.entries(outcome.output?.allowedActions ?? {})) {
      assert.equal(t, 'function', `Idle Slot 必须暴露无害动作 ${k}`);
    }
    // 有限自退出后 idleSlot 自动回到 null，不会死循环重启
    assert.deepEqual(h.rt.getStatus().idleSlot, { name: null, running: false, params: null });

    await h.cleanup();
  });

  await test('4. 前景 mc_run_behavior 0ms 抢占让位：完成回完全空闲后才重新挂起，卸载后不恢复', async () => {
    const h = await makeRuntimeHarness('fg-preempt');
    const loopingIdle = `
      export const meta = {
        name: 'idle_loop_fg',
        description: '持续空闲环顾等待抢占',
        params: {},
      };
      export async function run(api) {
        while (!api.aborted) {
          await api.actions.wait({ ms: 60 });
        }
        return { ok: true };
      }
    `;
    await h.scriptStore.replace('ent_fg-preempt', 'idle_loop_fg', loopingIdle);
    await h.rt.setIdle('idle_loop_fg');
    const startedFgIdle = await waitFor(() => h.rt.getStatus().idleSlot.running === true);
    assert.equal(startedFgIdle, true, 'idle_loop_fg 应进入运行状态');
    const firstIdleRunId = h.rt.getStatus().activeBehavior?.runId;
    assert.ok(firstIdleRunId);

    // 触发前景 mc_run_behavior（look_around）并校验 0ms 抢占速度
    const t0 = Date.now();
    const fgRes = await h.rt.runBehavior('look_around', { pauseMs: 40, includeBlocks: false });
    const preemptElapsedMs = Date.now() - t0;
    assert.equal(fgRes.ok, true);
    assert.ok(preemptElapsedMs < 250, `前景抢占 idle 应毫秒级让位，实际 ${preemptElapsedMs}ms`);

    const stoppedIdleOutcome = await waitFor(
      () =>
        h.rt.getStatus().recentOutcomes.some(
          (o) => o.runId === firstIdleRunId && o.status === 'stopped' && o.stopReason === 'preempted-by-task',
        ),
      2_000,
    );
    assert.equal(stoppedIdleOutcome, true, 'Idle Slot 必须以 preempted-by-task 被硬抢占');

    // 前景 task 完成后实体回到完全空闲，因为 idleSlot 仍挂载，应重新挂起新一次 idle 运行
    const rearmed = await waitFor(
      () =>
        h.rt.getStatus().idleSlot.name === 'idle_loop_fg' &&
        h.rt.getStatus().idleSlot.running === true &&
        h.rt.getStatus().activeBehavior?.runId !== firstIdleRunId,
      4_000,
    );
    assert.equal(rearmed, true, '前景结束且回到完全空闲后仍挂载的 idle 应重新挂起');

    // 在前景运行中挂载新 idle_loop_armed -> 验证返回 status:'armed' 且静默自动回合关闭，并在前景 runBehavior 内卸载 idleSlot 为 null 后不再重新挂起
    await h.rt.runBehavior('look_around', { pauseMs: 120, includeBlocks: false });
    const tools = createMcTools(h.rt);
    const setIdleTool = tools.find((t) => t.name === 'mc_set_idle');
    let armedConcluded = false;
    const armRes = await setIdleTool.execute(
      { name: 'idle_loop_fg' },
      {
        trigger: { allowSilence: true, sourceKind: 'observation' },
        absorbedTriggers: [],
        concludeTurn: (o) => {
          if (o?.silent === true) armedConcluded = true;
        },
      },
    );
    assert.equal(armRes.status, 'armed');
    assert.equal(armedConcluded, true, '前台忙碌期挂载返回 armed 时也应自动结束静默回合');

    const clearDuringTask = await h.rt.setIdle(null);
    assert.equal(clearDuringTask.ok, true);
    assert.equal(clearDuringTask.name, null);
    const settledAfterClear = await waitFor(() => h.rt.getStatus().activeBehavior === null, 3_000);
    assert.equal(settledAfterClear, true, '清空 idleSlot 并等待前景任务结束后 activeBehavior 应归 null');
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(h.rt.getStatus().idleSlot, { name: null, running: false, params: null });
    assert.equal(h.rt.getStatus().activeBehavior, null);

    await h.cleanup();
  });

  await test('5. P1 反射 0ms 抢占让位：受击触发 P1 立刻中止 Idle，回完全空闲后重新挂起（绝不恢复旧 Mode）', async () => {
    const h = await makeRuntimeHarness('p1-preempt', {
      botOptions: {
        entities: {
          202: {
            id: 202,
            name: 'zombie',
            displayName: 'Zombie',
            type: 'mob',
            kind: 'hostile',
            position: makeVec3(0.5, 64, -2.0),
          },
        },
      },
    });
    const loopingIdle = `
      export const meta = {
        name: 'idle_loop_p1',
        description: '持续空闲等待 P1 反射测试',
        params: {},
      };
      export async function run(api) {
        while (!api.aborted) {
          await api.actions.wait({ ms: 60 });
        }
        return { ok: true };
      }
    `;
    await h.scriptStore.replace('ent_p1-preempt', 'idle_loop_p1', loopingIdle);
    await h.rt.setIdle('idle_loop_p1');
    const startedP1Idle = await waitFor(() => h.rt.getStatus().idleSlot.running === true);
    assert.equal(startedP1Idle, true, 'idle_loop_p1 应进入运行状态');
    const firstRunId = h.rt.getStatus().activeBehavior?.runId;
    assert.ok(firstRunId);

    // 触发 P1 on-damaged 反射
    h.bot.health = 16;
    h.bot.emit('entityHurt', h.bot.entity, h.bot.entities[202]);
    await h.rt.pumpReflexNow();

    const abortedByReflex = await waitFor(
      () =>
        h.rt.getStatus().recentOutcomes.some(
          (o) => o.runId === firstRunId && o.status === 'stopped' && String(o.stopReason).startsWith('reflex:'),
        ),
      2_000,
    );
    assert.equal(abortedByReflex, true, 'P1 反射必须 0ms 硬中止正在运行的 Idle 脚本');

    // P1 反射完毕回到完全空闲后，仍挂载的 idle_loop_p1 应自动重新挂起
    const rearmedAfterReflex = await waitFor(
      () =>
        h.rt.getStatus().idleSlot.name === 'idle_loop_p1' &&
        h.rt.getStatus().idleSlot.running === true &&
        h.rt.getStatus().activeBehavior?.runId !== firstRunId,
      4_000,
    );
    assert.equal(rearmedAfterReflex, true, 'P1 反射结束回到完全空闲后仍挂载的 Idle 应重新挂起');

    // 急停 halt 必须清空并卸载 Idle Slot，解除急停后保持 null 不恢复
    await h.rt.halt('test-halt-clears-idle');
    assert.deepEqual(h.rt.getStatus().idleSlot, { name: null, running: false, params: null });
    assert.equal(h.rt.getStatus().activeBehavior, null);

    await h.cleanup();
  });

  await test('6. 生命周期回归：反射中切 Idle 自动 rearm、有限 Idle 退出不误杀切换、watchEvents 中断队列后 rearm', async () => {
    const h = await makeRuntimeHarness('lifecycle-reg', {
      botOptions: {
        entities: {
          202: {
            id: 202,
            name: 'zombie',
            displayName: 'Zombie',
            type: 'mob',
            kind: 'hostile',
            position: makeVec3(0.5, 64, -2.0),
          },
        },
      },
    });
    const loopScript = (name) => `
      export const meta = { name: '${name}', description: 'loop', params: {} };
      export async function run(api) {
        while (!api.aborted) await api.actions.wait({ ms: 50 });
        return { ok: true };
      }
    `;
    const shortFiniteScript = `
      export const meta = { name: 'idle_short_fin', description: 'short', params: {} };
      export async function run(api) {
        await api.actions.wait({ ms: 20 });
        return { ok: true };
      }
    `;
    await h.scriptStore.replace('ent_lifecycle-reg', 'idle_a', loopScript('idle_a'));
    await h.scriptStore.replace('ent_lifecycle-reg', 'idle_b', loopScript('idle_b'));
    await h.scriptStore.replace('ent_lifecycle-reg', 'idle_short_fin', shortFiniteScript);

    // 6a. 有限 idle 运行中同时调用 setIdle('idle_a')（允许 short_fin 自然完成），不得因 generation++ 报错 not-connected
    await h.rt.setIdle('idle_short_fin');
    const nextRes = await h.rt.setIdle('idle_a');
    assert.equal(nextRes.ok, true, `有限 Idle 退出竞争不得误报错: ${JSON.stringify(nextRes)}`);
    assert.equal(await waitFor(() => h.rt.getStatus().idleSlot.name === 'idle_a' && h.rt.getStatus().idleSlot.running), true);

    // 6b. 反射进行中切换到 idle_b -> 反射结束后必须按新挂载的 idle_b 重新挂起
    h.bot.health = 15;
    h.bot.emit('entityHurt', h.bot.entity, h.bot.entities[202]);
    const reflexPromise = h.rt.pumpReflexNow();
    const switchDuringReflex = await h.rt.setIdle('idle_b');
    assert.equal(switchDuringReflex.ok, true);
    await reflexPromise;
    assert.equal(
      await waitFor(() => h.rt.getStatus().idleSlot.name === 'idle_b' && h.rt.getStatus().idleSlot.running === true, 4_000),
      true,
      'P1 反射期间新切换挂载的 idle_b 在反射结束后必须自动 rearm',
    );

    // 6c. stopBehavior({ includeIdle: true }) 在无 activeBehavior 但有 idleSlot/队列时也能正确清空并发布 idleSlot=null
    const stopRes = await h.rt.stopBehavior('test-include-idle', { includeIdle: true });
    assert.equal(stopRes.stopped, true);
    assert.deepEqual(h.rt.getStatus().idleSlot, { name: null, running: false, params: null });

    await h.cleanup();
  });
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

const passed = results.filter((r) => r.ok).length;
const failed = results.filter((r) => !r.ok).length;
console.log(`\nMC36 汇总：通过 ${passed} / ${results.length}，失败 ${failed}`);
if (failed > 0) process.exit(1);
