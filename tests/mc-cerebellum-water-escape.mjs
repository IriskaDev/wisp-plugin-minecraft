/**
 * Cerebellum v2 Layer 5 · 长水体脱困状态机、ProgressWatchdog、ProgressiveUnstuck、
 * `pit-escape` 水体屏蔽与 `movement.ts` 规划/执行注入后端离线验收测试套件。
 *
 * 覆盖：
 *   - Case 1: 4 种含水植物（seagrass/tall_seagrass/kelp/kelp_plant）与 waterlogged 探测、isHeadOutOfWater、isWaterColumnClearToAir
 *   - Case 2: 冰盖下 8 格横向 BFS 搜索最近冰洞/气穴零破坏游出（超出历史 4 格上限）
 *   - Case 3: 全封顶自然冰（ice / frosted_ice）敲开 1×1 洞并稳定爬上冰面（>= 2 切片）
 *   - Case 4: 低氧露头 y=62.05（oxygen < 18）绝不松 jump 早退，也不按 sneak 沉底；推进干岸或等待氧恢复 >= 18
 *   - Case 5: oxygenLevel === null 防误判（水中水草/水不误判出水，y=62.05 水面不早退）
 *   - Case 6: ProtectedZones 保护区、功能锚点（chest/lantern）及 dense_ice 下严禁破冰（surface_ceiling_blocked）
 *   - Case 7: ProgressWatchdog（吃食/高优脱困暂停、挖矿进展监控与目标切换复位、双锚点防乒乓升级 stuck）
 *   - Case 8: pit-escape 4 种含水植物识水、isTrappedInPit=false、escapePit 返回 reason='in_water_not_pit'
 *   - Case 9: ProgressiveUnstuck 4 级渐进升级（门开启/黑名单/ProtectedZones 下禁清树叶/水中脱困/checkAlive 即时急停）
 *   - Case 10: movement.ts registerDefaultCerebellumBackend 注入、无 blockAt 极简 mock 无缝兼容与 requireDryLand 校验
 */

import assert from 'node:assert/strict';

import {
  ProgressWatchdog,
  ProgressiveUnstuck,
  SpatialTargetBlacklist,
  WaterEscapeMachine,
} from '../dist/cerebellum/recovery/index.js';
import { MovementExecutor } from '../dist/cerebellum/executor/index.js';
import { DigSafetyEvaluator, ProtectedZoneRegistry } from '../dist/cerebellum/safety/index.js';
import {
  WATER_BLOCKS,
  detectEnvironmentHazards,
  findWaterSurfaceExit,
  isHeadOutOfWater,
  isWaterColumnClearToAir,
  surfaceWater,
} from '../dist/primitives/hazard-reflex.js';
import {
  getDefaultCerebellumBackend,
  isPositionDryLand,
  navigateTo,
  followEntity,
  registerDefaultCerebellumBackend,
} from '../dist/primitives/movement.js';
import { escapePit, isTrappedInPit } from '../dist/primitives/pit-escape.js';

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

const EMPTY_BBOX_NAMES = new Set([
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
  'short_grass',
  'tall_grass',
  'vine',
  'cobweb',
]);

function makeBlock(name, pos, props = {}) {
  const boundingBox = props.boundingBox ?? (EMPTY_BBOX_NAMES.has(name) ? 'empty' : 'block');
  const diggable = props.diggable ?? (boundingBox === 'block' || name === 'vine' || name === 'cobweb' || name === 'short_grass');
  const blk = {
    name,
    boundingBox,
    diggable,
    position: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
  };
  if (props.properties !== undefined) {
    blk.getProperties = () => props.properties;
  }
  return blk;
}

/**
 * 物理仿真水体/冰盖测试 Bot（带真实动态 getter，支持 climb / jump / forward / sneak 观测）。
 */
function makeSimBot(options = {}) {
  const state = {
    x: options.x ?? 0.5,
    y: options.y ?? 63,
    z: options.z ?? 0.5,
    yaw: options.yaw ?? 0,
    pitch: 0,
  };
  let oxygenLevel = options.oxygenLevel !== undefined ? options.oxygenLevel : 20;
  let isInWater = options.isInWater ?? false;
  const blocks = new Map();
  const blockProps = new Map();

  const setCell = (x, y, z, name, props) => {
    const k = `${x},${y},${z}`;
    blocks.set(k, name);
    if (props !== undefined) {
      blockProps.set(k, props);
    }
  };

  if (options.blocks) {
    for (const entry of options.blocks) {
      const [k, name, props] = entry;
      blocks.set(k, name);
      if (props !== undefined) blockProps.set(k, props);
    }
  }

  const controls = {
    forward: false,
    back: false,
    left: false,
    right: false,
    jump: false,
    sprint: false,
    sneak: false,
  };
  const controlHistory = [];
  const digCalls = [];
  const placeCalls = [];
  const activateCalls = [];
  let timer = null;

  const isLiquidAt = (name, k) => {
    if (name === 'water' || name === 'flowing_water' || name === 'bubble_column') return true;
    if (name === 'seagrass' || name === 'tall_seagrass' || name === 'kelp' || name === 'kelp_plant') return true;
    return blockProps.get(k)?.waterlogged === true;
  };

  const isSolidAt = (x, y, z) => {
    const k = `${x},${y},${z}`;
    const n = blocks.get(k);
    if (n === undefined) return false;
    return !EMPTY_BBOX_NAMES.has(n);
  };

  const stepPhysics = () => {
    if (options.manualPhysics) return;
    if (controls.forward) {
      const factor = controls.sprint ? 1.35 : 1.0;
      const vx = -Math.sin(state.yaw) * 0.34 * factor;
      const vz = -Math.cos(state.yaw) * 0.34 * factor;
      const nx = state.x + vx;
      const nz = state.z + vz;
      const ix = Math.floor(nx);
      const iz = Math.floor(nz);
      const iy = Math.floor(state.y);
      const feetBlocked = isSolidAt(ix, iy, iz);
      const headBlocked = isSolidAt(ix, iy + 1, iz);
      const aboveHeadBlocked = isSolidAt(ix, iy + 2, iz);
      if (feetBlocked && !headBlocked && !aboveHeadBlocked && controls.jump) {
        state.x = nx;
        state.y = iy + 1;
        state.z = nz;
      } else if (!feetBlocked && !headBlocked) {
        state.x = nx;
        state.z = nz;
      }
    } else if (controls.left || controls.right) {
      const side = controls.left ? 1 : -1;
      const yawRight = state.yaw + (side * Math.PI) / 2;
      const nx = state.x - Math.sin(yawRight) * 0.28;
      const nz = state.z - Math.cos(yawRight) * 0.28;
      const ix = Math.floor(nx);
      const iz = Math.floor(nz);
      const iy = Math.floor(state.y);
      if (!isSolidAt(ix, iy, iz) && !isSolidAt(ix, iy + 1, iz)) {
        state.x = nx;
        state.z = nz;
      }
    }

    const cx = Math.floor(state.x);
    const cy = Math.floor(state.y);
    const cz = Math.floor(state.z);
    if (controls.jump) {
      const feetK = `${cx},${cy},${cz}`;
      const headK = `${cx},${cy + 1},${cz}`;
      const aboveK = `${cx},${cy + 2},${cz}`;
      const feetN = blocks.get(feetK);
      const headN = blocks.get(headK);
      const aboveBlocked = isSolidAt(cx, cy + 2, cz);
      const headBlocked = isSolidAt(cx, cy + 1, cz);
      const inWaterBody = isLiquidAt(feetN, feetK) || isLiquidAt(headN, headK);
      if (inWaterBody && !headBlocked && !aboveBlocked) {
        const capY = options.maxFloatY;
        const nextY = state.y + 0.35;
        state.y = capY !== undefined ? Math.min(capY, nextY) : nextY;
      }
    }

    const curX = Math.floor(state.x);
    const curY = Math.floor(state.y);
    const curZ = Math.floor(state.z);
    const feetK = `${curX},${curY},${curZ}`;
    const headK = `${curX},${curY + 1},${curZ}`;
    const inWaterAfter =
      isLiquidAt(blocks.get(feetK), feetK) || isLiquidAt(blocks.get(headK), headK);
    if (options.updateInWaterFromBlocks !== false) {
      isInWater = inWaterAfter;
    }
    if (options.autoRecoverOxygenOnAirHead && !isLiquidAt(blocks.get(headK), headK) && typeof oxygenLevel === 'number') {
      oxygenLevel = Math.min(20, oxygenLevel + 4);
    }
  };

  const ensureLoop = () => {
    if (options.manualPhysics) return;
    const active = controls.forward || controls.jump || controls.left || controls.right;
    if (active && timer === null) {
      timer = setInterval(stepPhysics, 20);
    } else if (!active && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const bot = {
    entity: {
      position: {
        get x() { return state.x; },
        set x(v) { state.x = v; },
        get y() { return state.y; },
        set y(v) { state.y = v; },
        get z() { return state.z; },
        set z(v) { state.z = v; },
      },
      get yaw() { return state.yaw; },
      get isInWater() { return isInWater; },
    },
    get oxygenLevel() { return oxygenLevel; },
    set oxygenLevel(v) { oxygenLevel = v; },
    get isInWater() { return isInWater; },
    set isInWater(v) { isInWater = v; },
    heldItem: null,
    inventory: {
      items: () => options.items ?? [],
    },
    blockAt(pos) {
      const ix = Math.floor(pos.x);
      const iy = Math.floor(pos.y);
      const iz = Math.floor(pos.z);
      const k = `${ix},${iy},${iz}`;
      const n = blocks.get(k);
      if (n === undefined) return options.defaultBlock ? makeBlock(options.defaultBlock, pos) : null;
      const p = blockProps.get(k);
      return makeBlock(n, pos, p !== undefined ? { properties: p } : {});
    },
    async look(yaw, pitch) {
      state.yaw = yaw;
      state.pitch = pitch;
    },
    async lookAt() {},
    setControlState(ctrl, val) {
      const b = Boolean(val);
      controls[ctrl] = b;
      controlHistory.push([ctrl, b]);
      ensureLoop();
    },
    clearControlStates() {
      for (const k of Object.keys(controls)) {
        controls[k] = false;
      }
      controlHistory.push(['clear', true]);
      ensureLoop();
    },
    async dig(blk) {
      const p = blk?.position;
      digCalls.push({ name: blk?.name, pos: p ? { x: p.x, y: p.y, z: p.z } : null });
      if (p) {
        const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
        if (options.digReplacesWithWater) {
          blocks.set(k, 'water');
        } else {
          blocks.set(k, 'air');
        }
        blockProps.delete(k);
      }
    },
    async activateBlock(blk) {
      const p = blk?.position;
      const k = p ? `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}` : '';
      activateCalls.push({ name: blk?.name, pos: p });
      const prev = blockProps.get(k) ?? {};
      blockProps.set(k, { ...prev, open: !Boolean(prev.open) });
    },
    async placeBlock(refBlk, faceVec) {
      if (refBlk?.position && faceVec) {
        const tx = Math.floor(refBlk.position.x + faceVec.x);
        const ty = Math.floor(refBlk.position.y + faceVec.y);
        const tz = Math.floor(refBlk.position.z + faceVec.z);
        placeCalls.push({ x: tx, y: ty, z: tz });
        blocks.set(`${tx},${ty},${tz}`, 'cobblestone');
      }
    },
    async equip() {},
    itemByName(name) {
      return (options.items ?? []).find((it) => it.name === name) ?? null;
    },
    stopDigging() {
      controlHistory.push(['stopDigging', true]);
    },
    async waitForTicks() {},
    _state: state,
    _blocks: blocks,
    _controls: controls,
    _controlHistory: controlHistory,
    _digCalls: digCalls,
    _placeCalls: placeCalls,
    _activateCalls: activateCalls,
    _setCell: setCell,
    _dispose() {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
  return bot;
}

const makeOkCtx = (remainingMs = 4000) => ({
  checkAlive: () => ({ ok: true }),
  remainingMs,
  now: Date.now(),
});

// ============================================================
// Case 1: 4 种含水植物探测、isHeadOutOfWater 与 isWaterColumnClearToAir
// ============================================================
await test('Case 1：4 种含水植物与 waterlogged 探测、isHeadOutOfWater 及 isWaterColumnClearToAir', async () => {
  for (const plant of ['seagrass', 'tall_seagrass', 'kelp', 'kelp_plant']) {
    assert.equal(WATER_BLOCKS.has(plant), true, `${plant} 必须在 WATER_BLOCKS 中`);

    const bot = makeSimBot({
      y: 63,
      oxygenLevel: 6,
      isInWater: true,
      blocks: [
        ['0,62,0', 'sand'],
        ['0,63,0', 'water'],
        ['0,64,0', plant],
        ['0,65,0', 'air'],
      ],
    });
    const snap = detectEnvironmentHazards(bot);
    assert.ok(snap.drowning !== null, `${plant} 淹没头部时应触发 drowning`);
    assert.equal(snap.drowning.oxygenLevel, 6);
    assert.equal(snap.drowning.ceilingBlocked, false);
    assert.equal(isHeadOutOfWater(bot, bot.entity.position), false, `${plant} 在头格时绝不误判出水`);
    assert.equal(
      isWaterColumnClearToAir(bot, 0, 64, 0),
      true,
      `${plant} 通向空气应允许上浮`,
    );
    bot._dispose();
  }

  // ice / frosted_ice / waterlogged_chest 严禁当成开阔空气
  for (const cap of ['ice', 'frosted_ice', 'packed_ice', 'blue_ice', 'stone']) {
    const iceBot = makeSimBot({
      y: 63,
      oxygenLevel: 5,
      isInWater: true,
      blocks: [
        ['0,63,0', 'water'],
        ['0,64,0', 'kelp_plant'],
        ['0,65,0', cap],
        ['0,66,0', 'air'],
      ],
    });
    assert.equal(isWaterColumnClearToAir(iceBot, 0, 64, 0), false, `${cap} 不可当成开阔空气`);
    assert.equal(
      detectEnvironmentHazards(iceBot).drowning?.ceilingBlocked,
      true,
      `${cap} 封顶必须标记 ceilingBlocked=true`,
    );
    iceBot._dispose();
  }

  const waterloggedBot = makeSimBot({
    y: 63,
    oxygenLevel: null,
    isInWater: true,
    blocks: [
      ['0,63,0', 'water'],
      ['0,64,0', 'oak_slab', { waterlogged: true }],
      ['0,65,0', 'air'],
    ],
  });
  assert.equal(isHeadOutOfWater(waterloggedBot, waterloggedBot.entity.position), false);
  assert.equal(isWaterColumnClearToAir(waterloggedBot, 0, 64, 0), false);
  waterloggedBot._dispose();
});

// ============================================================
// Case 2: 冰盖下 8 格横向 BFS 搜索冰洞零破坏游出
// ============================================================
await test('Case 2：冰盖下 8 格横向 BFS 找到 7 格远开放冰洞并零破坏上浮（绝不按 sneak）', async () => {
  const blocks = [];
  for (let x = -3; x <= 9; x += 1) {
    for (let z = -3; z <= 3; z += 1) {
      blocks.push([`${x},62,${z}`, 'stone']);
      blocks.push([`${x},63,${z}`, 'water']);
      blocks.push([`${x},64,${z}`, 'water']);
      // 仅 (7, 65, 0) 为开放水洞（距起点 7 格），周围 8 格内其余全部 ice 封顶
      blocks.push([`${x},65,${z}`, x === 7 && z === 0 ? 'air' : 'ice']);
      blocks.push([`${x},66,${z}`, 'air']);
    }
  }
  const bot = makeSimBot({
    x: 0.5,
    y: 63,
    z: 0.5,
    oxygenLevel: 7,
    isInWater: true,
    autoRecoverOxygenOnAirHead: true,
    blocks,
  });
  try {
    const foundHole = findWaterSurfaceExit(bot, bot.entity.position);
    assert.deepEqual(foundHole, { x: 7, y: 63, z: 0 }, '应能搜到 7 格外的开放冰洞');

    const res = await surfaceWater(bot)({}, makeOkCtx(5000));
    assert.equal(res.outcome, 'success');
    assert.equal(res.output.surfaced, true);
    assert.equal(res.output.sidestepped, true);
    assert.equal(res.output.iceBrokenCount, 0);
    assert.equal(bot._digCalls.length, 0, '有冰洞可绕出时严禁敲冰');
    assert.equal(
      bot._controlHistory.some(([ctrl, val]) => ctrl === 'sneak' && val === true),
      false,
      '严禁回退按 sneak 沉底',
    );
  } finally {
    bot._dispose();
  }
});

// ============================================================
// Case 3: 全封顶自然冰（ice / frosted_ice）敲 1×1 洞并稳定爬上冰面
// ============================================================
for (const naturalIce of ['ice', 'frosted_ice']) {
  await test(`Case 3：8 格全封顶自然 ${naturalIce} 时稳浮敲 1×1 洞并稳定站上冰面（>= 2 切片）`, async () => {
    const blocks = [];
    for (let x = -10; x <= 10; x += 1) {
      for (let z = -10; z <= 10; z += 1) {
        blocks.push([`${x},62,${z}`, 'stone']);
        blocks.push([`${x},63,${z}`, 'water']);
        blocks.push([`${x},64,${z}`, 'water']);
        blocks.push([`${x},65,${z}`, naturalIce]);
        blocks.push([`${x},66,${z}`, 'air']);
        blocks.push([`${x},67,${z}`, 'air']);
      }
    }
    const bot = makeSimBot({
      x: 0.5,
      y: 63,
      z: 0.5,
      oxygenLevel: 6,
      isInWater: true,
      digReplacesWithWater: false,
      autoRecoverOxygenOnAirHead: true,
      blocks,
    });
    try {
      assert.equal(findWaterSurfaceExit(bot, bot.entity.position), null);

      const machine = new WaterEscapeMachine({ allowIceBreak: true });
      const report = await machine.escape(bot, makeOkCtx(6000));

      assert.equal(report.outcome, 'success');
      assert.equal(report.phase, 'completed');
      assert.equal(report.exitGate, 'dry_land');
      assert.equal(report.landedOnSolidDry, true, '必须稳定站上冰面（dry_land）');
      assert.equal(report.iceBrokenCount, 1, '只能破开 1×1 单个自然冰洞');
      assert.equal(bot._digCalls.length, 1);
      assert.equal(bot._digCalls[0].name, naturalIce);
      assert.equal(
        bot._controlHistory.some(([ctrl, val]) => ctrl === 'sneak' && val === true),
        false,
        '严禁按下 sneak',
      );
      assert.equal(machine.isStandingOnSolidDry(bot, bot.entity.position), true);
    } finally {
      bot._dispose();
    }
  });
}

// 额外验证 surfaceWater 通过 breakNaturalIce 回调接入自然冰自救
await test('Case 3b：surfaceWater 传入 breakNaturalIce 回调可打破自然冰并攀上冰面', async () => {
  const blocks = [];
  for (let x = -9; x <= 9; x += 1) {
    for (let z = -9; z <= 9; z += 1) {
      blocks.push([`${x},62,${z}`, 'stone']);
      blocks.push([`${x},63,${z}`, 'water']);
      blocks.push([`${x},64,${z}`, 'water']);
      blocks.push([`${x},65,${z}`, 'ice']);
      blocks.push([`${x},66,${z}`, 'air']);
      blocks.push([`${x},67,${z}`, 'air']);
    }
  }
  const customBreakCalls = [];
  const bot = makeSimBot({
    x: 0.5,
    y: 63,
    z: 0.5,
    oxygenLevel: 5,
    isInWater: true,
    blocks,
  });
  try {
    const res = await surfaceWater(bot, {
      breakNaturalIce: async (pos, blk) => {
        customBreakCalls.push({ pos, name: blk.name });
        bot._setCell(pos.x, pos.y, pos.z, 'air');
        return { ok: true };
      },
    })({}, makeOkCtx(5000));
    assert.equal(res.outcome, 'success');
    assert.equal(res.output.surfaced, true);
    assert.equal(res.output.iceBrokenCount, 1);
    assert.equal(res.output.landedOnSolidDry, true);
    assert.equal(customBreakCalls.length, 1);
  } finally {
    bot._dispose();
  }
});

// ============================================================
// Case 4: 低氧露头 y=62.05（oxygen < 18）绝不松 jump 早退
// ============================================================
await test('Case 4：低氧露头 y=62.05（oxygen=5 < 18）绝不早退、绝不松 jump 也不按 sneak，应推上干岸或等氧>=18', async () => {
  const machine = new WaterEscapeMachine();

  // 4a. 静态评估不变式：feet=water(62), head=air(63), y=62.05, oxygen=5 -> 禁止退出
  const lowOxySurfaceBot = makeSimBot({
    x: 0.5,
    y: 62.05,
    z: 0.5,
    oxygenLevel: 5,
    isInWater: true,
    manualPhysics: true,
    blocks: [
      ['0,61,0', 'stone'],
      ['0,62,0', 'water'],
      ['0,63,0', 'air'],
      ['0,64,0', 'air'],
    ],
  });
  const snap = machine.evaluateExitInvariant(lowOxySurfaceBot, lowOxySurfaceBot.entity.position, 0, true, false);
  assert.equal(snap.headOutOfWater, true);
  assert.equal(snap.openSkyAbove, true);
  assert.equal(snap.canExit, false, 'y=62.05 且 oxygen=5 < 18 时绝不能早退');

  // 无干岸且氧气始终停在 5 时：必须持续保持 jump 直到预算耗尽报 failure，绝不假成功退出
  const stalledRes = await machine.escape(lowOxySurfaceBot, makeOkCtx(220));
  assert.equal(stalledRes.outcome, 'failure');
  assert.equal(
    lowOxySurfaceBot._controlHistory.some(([ctrl, val]) => ctrl === 'jump' && val === true),
    true,
  );
  assert.equal(
    lowOxySurfaceBot._controlHistory.some(([ctrl, val]) => ctrl === 'sneak' && val === true),
    false,
  );
  lowOxySurfaceBot._dispose();

  // 4b. y=62.05 且 oxygen=5 但旁边 2 格有干岸 -> 推上干岸并稳定 2 切片成功退出
  const shoreBlocks = [
    ['0,61,0', 'stone'],
    ['0,62,0', 'water'],
    ['0,63,0', 'air'],
    ['0,64,0', 'air'],
    ['1,61,0', 'stone'],
    ['1,62,0', 'water'],
    ['1,63,0', 'air'],
    ['1,64,0', 'air'],
    ['2,62,0', 'stone'],
    ['2,63,0', 'air'],
    ['2,64,0', 'air'],
  ];
  const climbShoreBot = makeSimBot({
    x: 0.5,
    y: 62.05,
    z: 0.5,
    oxygenLevel: 5,
    isInWater: true,
    blocks: shoreBlocks,
  });
  try {
    const res = await machine.escape(climbShoreBot, makeOkCtx(3000));
    assert.equal(res.outcome, 'success');
    assert.equal(res.exitGate, 'dry_land');
    assert.equal(res.landedOnSolidDry, true);
    assert.equal(
      climbShoreBot._controlHistory.some(([ctrl, val]) => ctrl === 'sneak' && val === true),
      false,
    );
  } finally {
    climbShoreBot._dispose();
  }

  // 4c. 无干岸但浮在水面氧气逐渐恢复 >= 18 后才允许 open_surface 退出
  let oxyCounter = 5;
  const recoverOxyBot = makeSimBot({
    x: 0.5,
    y: 62.05,
    z: 0.5,
    isInWater: true,
    maxFloatY: 62.95,
    blocks: [
      ['0,61,0', 'stone'],
      ['0,62,0', 'water'],
      ['0,63,0', 'air'],
      ['0,64,0', 'air'],
    ],
  });
  Object.defineProperty(recoverOxyBot, 'oxygenLevel', {
    get() {
      return oxyCounter;
    },
  });
  const oxyTick = setInterval(() => {
    if (recoverOxyBot._controls.jump && oxyCounter < 20) {
      oxyCounter += 4;
    }
  }, 50);
  try {
    const res = await machine.escape(recoverOxyBot, makeOkCtx(2000));
    assert.equal(res.outcome, 'success');
    assert.equal(res.exitGate, 'open_surface');
    assert.ok((res.oxygenAfter ?? 0) >= 18, `恢复退出时氧必须 >= 18，实际 ${res.oxygenAfter}`);
  } finally {
    clearInterval(oxyTick);
    recoverOxyBot._dispose();
  }
});

// ============================================================
// Case 5: oxygenLevel === null 防误判
// ============================================================
await test('Case 5：oxygenLevel === null 时水下不误判出水，y=62.05 水中不早退', async () => {
  const machine = new WaterEscapeMachine();

  // 5a. 头部水草/水，oxygenLevel === null -> isHeadOutOfWater=false，不能触发溺水误报为已出水
  const submergedNullBot = makeSimBot({
    x: 0.5,
    y: 63,
    z: 0.5,
    oxygenLevel: null,
    isInWater: true,
    manualPhysics: true,
    blocks: [
      ['0,62,0', 'sand'],
      ['0,63,0', 'water'],
      ['0,64,0', 'seagrass'],
      ['0,65,0', 'air'],
    ],
  });
  assert.equal(isHeadOutOfWater(submergedNullBot, submergedNullBot.entity.position), false);
  assert.equal(
    machine.evaluateExitInvariant(submergedNullBot, submergedNullBot.entity.position, 0, true, false).canExit,
    false,
  );
  submergedNullBot._dispose();

  // 5b. 头部为未加载 null 方块但脚在水中 & oxygenLevel === null -> 也不得误判出水
  const unloadedHeadNullBot = makeSimBot({
    x: 0.5,
    y: 63,
    z: 0.5,
    oxygenLevel: null,
    isInWater: true,
    manualPhysics: true,
    blocks: [['0,63,0', 'water']],
  });
  assert.equal(isHeadOutOfWater(unloadedHeadNullBot, unloadedHeadNullBot.entity.position), false);
  unloadedHeadNullBot._dispose();

  // 5c. 刚过 y=62.05（feet=water, head=air）且 oxygenLevel === null -> inWaterNow=true -> 不得早退
  const surfaceNullBot = makeSimBot({
    x: 0.5,
    y: 62.05,
    z: 0.5,
    oxygenLevel: null,
    isInWater: true,
    manualPhysics: true,
    blocks: [
      ['0,61,0', 'stone'],
      ['0,62,0', 'water'],
      ['0,63,0', 'air'],
      ['0,64,0', 'air'],
    ],
  });
  const inv = machine.evaluateExitInvariant(surfaceNullBot, surfaceNullBot.entity.position, 0, true, false);
  assert.equal(inv.headOutOfWater, true);
  assert.equal(inv.oxygen, null);
  assert.equal(inv.canExit, false, '水中 oxygenLevel === null 时绝不可早退');

  const failRes = await machine.escape(surfaceNullBot, makeOkCtx(220));
  assert.equal(failRes.outcome, 'failure');
  surfaceNullBot._dispose();
});

// ============================================================
// Case 6: ProtectedZones、功能锚点与 dense_ice 下严禁破顶
// ============================================================
await test('Case 6：ProtectedZones 保护区、功能锚点邻格与 dense_ice 严禁破自然冰，返回 surface_ceiling_blocked', async () => {
  const makeIcePoolBlocks = (extraBlocks = []) => {
    const blocks = [];
    for (let x = -9; x <= 9; x += 1) {
      for (let z = -9; z <= 9; z += 1) {
        blocks.push([`${x},62,${z}`, 'stone']);
        blocks.push([`${x},63,${z}`, 'water']);
        blocks.push([`${x},64,${z}`, 'water']);
        blocks.push([`${x},65,${z}`, 'ice']);
        blocks.push([`${x},66,${z}`, 'air']);
      }
    }
    return [...blocks, ...extraBlocks];
  };

  // 6a. ProtectedZones 保护区覆盖 (0, 65, 0) 自然冰
  const zones = new ProtectedZoneRegistry();
  zones.registerZone({
    id: 'home-pond',
    kind: 'home',
    label: '庇护所冰池',
    min: { x: -2, y: 60, z: -2 },
    max: { x: 2, y: 70, z: 2 },
  });
  const safety = new DigSafetyEvaluator({ zones });

  const protectedBot = makeSimBot({
    x: 0.5,
    y: 63,
    z: 0.5,
    oxygenLevel: 5,
    isInWater: true,
    blocks: makeIcePoolBlocks(),
  });
  try {
    const machine = new WaterEscapeMachine({ zones, safetyEvaluator: safety, allowIceBreak: true });
    const res1 = await machine.escape(protectedBot, makeOkCtx(1000));
    assert.equal(res1.outcome, 'failure');
    assert.equal(res1.reason, 'surface_ceiling_blocked');
    assert.equal(protectedBot._digCalls.length, 0);

    const res2 = await surfaceWater(protectedBot, {
      zones,
      safetyEvaluator: safety,
      allowIceBreak: true,
    })({}, makeOkCtx(1000));
    assert.equal(res2.outcome, 'failure');
    assert.equal(res2.reason, 'surface_ceiling_blocked');
    assert.equal(protectedBot._digCalls.length, 0);
  } finally {
    protectedBot._dispose();
  }

  // 6b. 自然冰邻接功能锚点（chest / lantern）即使未注册 ProtectedZone 也严禁破坏
  const anchorBot = makeSimBot({
    x: 0.5,
    y: 63,
    z: 0.5,
    oxygenLevel: 5,
    isInWater: true,
    blocks: makeIcePoolBlocks([['0,66,0', 'lantern']]),
  });
  try {
    const machine = new WaterEscapeMachine({ allowIceBreak: true });
    const res = await machine.escape(anchorBot, makeOkCtx(1000));
    assert.equal(res.outcome, 'failure');
    assert.equal(res.reason, 'surface_ceiling_blocked');
    assert.equal(anchorBot._digCalls.length, 0);
  } finally {
    anchorBot._dispose();
  }

  // 6c. packed_ice / blue_ice（dense_ice）严禁破坏
  const denseBot = makeSimBot({
    x: 0.5,
    y: 63,
    z: 0.5,
    oxygenLevel: 5,
    isInWater: true,
    blocks: makeIcePoolBlocks().map(([k, v]) => [k, v === 'ice' ? 'packed_ice' : v]),
  });
  try {
    const machine = new WaterEscapeMachine({ allowIceBreak: true });
    const res = await machine.escape(denseBot, makeOkCtx(1000));
    assert.equal(res.outcome, 'failure');
    assert.equal(res.reason, 'surface_ceiling_blocked');
    assert.equal(denseBot._digCalls.length, 0);
  } finally {
    denseBot._dispose();
  }
});

// ============================================================
// Case 7: ProgressWatchdog（进食/脱困暂停、挖矿与切换锚点复位、双锚点校验）
// ============================================================
await test('Case 7：ProgressWatchdog 吃食/高优脱困暂停计时、挖矿进度监控与目标切换复位、双锚点防乒乓', async () => {
  let fakeNow = 1_000;
  const wd = new ProgressWatchdog({
    stuckTimeoutMs: 1_000,
    breakStallTimeoutMs: 900,
    minDisplacementBlocks: 0.35,
    recoveryEscapeMinDisplacement: 1.0,
    recoveryGraceMs: 600,
    maxConsecutiveDispResets: 2,
    now: () => fakeNow,
  });

  const baseAct = {
    activeModeRunning: true,
    suspended: false,
    isEating: false,
    isBreakingBlock: false,
    inHighPriorityEscape: false,
  };

  // 7a. 初始采样 + 进食暂停 + 高优脱困暂停：流逝 4000ms 仍不累积停滞
  const p0 = { x: 0.5, y: 64, z: 0.5 };
  assert.equal(wd.evaluate({ ...baseAct, position: p0 }).state, 'ok');
  fakeNow += 2_000;
  assert.equal(wd.evaluate({ ...baseAct, position: p0, isEating: true }).state, 'ok');
  assert.equal(wd.getSnapshot().stalledMs, 0);

  fakeNow += 2_000;
  assert.equal(wd.evaluate({ ...baseAct, position: p0, inHighPriorityEscape: true }).state, 'ok');
  assert.equal(wd.getSnapshot().stalledMs, 0);

  // 7b. 挖矿不累加位移停滞；breakProgressDelta > 0 清零挖矿计时；target 切换复位锚点
  fakeNow += 600;
  assert.equal(
    wd.evaluate({ ...baseAct, position: p0, isBreakingBlock: true, breakProgressDelta: 0.25 }).state,
    'ok',
  );
  assert.equal(wd.getSnapshot().stalledMs, 0);
  assert.equal(wd.getSnapshot().breakStalledMs, 0);

  fakeNow += 600;
  assert.equal(
    wd.evaluate({ ...baseAct, position: p0, isBreakingBlock: true, breakProgressDelta: 0 }).state,
    'ok',
  );
  assert.equal(wd.getSnapshot().breakStalledMs, 600);

  // 切换挖矿目标：立即清零 breakStalledMs 与 anchor
  fakeNow += 400;
  assert.equal(
    wd.evaluate({
      ...baseAct,
      position: p0,
      isBreakingBlock: true,
      breakProgressDelta: 0,
      breakingTargetChanged: true,
    }).state,
    'ok',
  );
  assert.equal(wd.getSnapshot().breakStalledMs, 0);

  // 连续 0 进度超过 900ms -> 进入 recover
  fakeNow += 950;
  const breakRecover = wd.evaluate({
    ...baseAct,
    position: p0,
    isBreakingBlock: true,
    breakProgressDelta: 0,
  });
  assert.equal(breakRecover.state, 'recover');
  wd.cancelRecovery();
  wd.reset(p0);

  // 7c. 常规位移卡死 -> recover(preRecoveryAnchor=B) -> markRecoveryCompleted(postRecoveryAnchor=A)
  fakeNow += 1_050;
  const d1 = wd.evaluate({ ...baseAct, position: p0 });
  assert.equal(d1.state, 'recover');
  assert.equal(wd.getSnapshot().isRecovering, true);
  assert.deepEqual(wd.getSnapshot().preRecoveryAnchor, p0);

  // 恢复未走远，在原地附近完成（A = pAfter）
  const pAfter = { x: 0.7, y: 64, z: 0.5 };
  wd.markRecoveryCompleted(pAfter);

  // 宽限期内原地来回乒乓 -> 超过 graceMs 未同时远离 A 和 B -> 升级为 'stuck'
  fakeNow += 350;
  assert.equal(wd.evaluate({ ...baseAct, position: { x: 0.8, y: 64, z: 0.5 } }).state, 'ok');
  fakeNow += 350;
  const pingPongStuck = wd.evaluate({ ...baseAct, position: { x: 0.75, y: 64, z: 0.5 } });
  assert.equal(pingPongStuck.state, 'stuck', '仅在 A/B 之间乒乓不得算真脱困，必须升级 stuck');

  // 7d. 重新 reset 后进入 recover -> 真脱离 A 与 B (>=1.0 格) -> 清双锚点并恢复正常
  wd.reset(p0);
  fakeNow += 1_050;
  assert.equal(wd.evaluate({ ...baseAct, position: p0 }).state, 'recover');
  wd.markRecoveryCompleted({ x: 0.9, y: 64, z: 0.5 });
  fakeNow += 200;
  const escaped = wd.evaluate({ ...baseAct, position: { x: 3.0, y: 64, z: 0.5 } });
  assert.equal(escaped.state, 'ok');
  assert.equal(wd.getSnapshot().preRecoveryAnchor, null);
  assert.equal(wd.getSnapshot().postRecoveryAnchor, null);
});

// ============================================================
// Case 8: pit-escape 识水并屏蔽误脱坑
// ============================================================
await test('Case 8：pit-escape 识别 4 种含水植物与水体：isTrappedInPit=false 且 escapePit 报 in_water_not_pit', async () => {
  for (const waterName of [
    'water',
    'flowing_water',
    'bubble_column',
    'seagrass',
    'tall_seagrass',
    'kelp',
    'kelp_plant',
  ]) {
    const blocks = [
      ['0,62,0', 'stone'],
      ['0,63,0', waterName],
      ['0,64,0', waterName],
      ['1,63,0', 'stone'],
      ['-1,63,0', 'stone'],
      ['0,63,1', 'stone'],
      ['0,63,-1', 'stone'],
      ['1,64,0', 'stone'],
      ['-1,64,0', 'stone'],
      ['0,64,1', 'stone'],
      ['0,64,-1', 'stone'],
    ];
    const bot = makeSimBot({
      x: 0.5,
      y: 63,
      z: 0.5,
      isInWater: true,
      blocks,
      items: [{ name: 'cobblestone', count: 16 }],
    });
    assert.equal(isTrappedInPit(bot), false, `${waterName} 中绝不可误判为受困坑洞`);
    assert.equal(isTrappedInPit(bot, bot.entity.position), false, `${waterName}（显式坐标）中绝不可误判为受困坑洞`);
    const res = await escapePit(bot)({}, makeOkCtx(1000));
    assert.equal(res.outcome, 'failure');
    assert.equal(res.reason, 'in_water_not_pit');
    assert.equal(bot._digCalls.length, 0);
    assert.equal(bot._placeCalls.length, 0);
    bot._dispose();
  }
});

// ============================================================
// Case 9: ProgressiveUnstuck 四级渐进升级 + checkAlive 边界
// ============================================================
await test('Case 9：ProgressiveUnstuck 4 级升级（micro_turn -> 门/黑名单 -> 受保护树叶拒清 -> 水体委托 & 急停）', async () => {
  const zones = new ProtectedZoneRegistry();
  zones.registerZone({
    id: 'garden',
    kind: 'farm',
    min: { x: 0, y: 60, z: -2 },
    max: { x: 2, y: 66, z: 2 },
  });
  const blacklist = new SpatialTargetBlacklist({ defaultAllowedFailures: 1 });
  const safety = new DigSafetyEvaluator({ zones });

  // 墙角闭门卡死场景：mock physics=manual 模拟实体被门卡住无法靠微转脱困，验证 runNextTier 从 Tier 1 自动升级至 Tier 2 开门
  const jammedBot = makeSimBot({
    x: 0.5,
    y: 64,
    z: 0.5,
    manualPhysics: true,
    blocks: [
      ['0,63,0', 'stone'],
      ['0,64,0', 'air'],
      ['0,65,0', 'air'],
      ['-1,64,0', 'stone'],
      ['-1,65,0', 'stone'],
      ['1,64,0', 'stone'],
      ['1,65,0', 'stone'],
      ['0,64,1', 'stone'],
      ['0,65,1', 'stone'],
      ['0,64,-1', 'oak_door', { open: false, half: 'lower' }],
      ['0,65,-1', 'oak_door', { open: false, half: 'upper' }],
      ['0,63,-1', 'stone'],
      ['0,64,-2', 'air'],
      ['0,65,-2', 'air'],
      ['0,63,-2', 'stone'],
    ],
  });

  const unstuck = new ProgressiveUnstuck({ safetyEvaluator: safety, zones, blacklist });

  // Tier 1: micro_turn 卡住未推进 -> 自动升级 nextTierIndex = 1 (door_or_blacklist_retry)
  const r1 = await unstuck.runNextTier(jammedBot, makeOkCtx(1000), {
    targetPosition: { x: 0, y: 64, z: -2 },
  });
  assert.equal(r1.tier, 'micro_turn');
  assert.equal(r1.progressed, false);
  assert.equal(r1.nextTierIndex, 1);

  // Tier 2: door_or_blacklist_retry 推开面前木门
  const r2 = await unstuck.runNextTier(jammedBot, makeOkCtx(1000), {
    targetPosition: { x: 0, y: 64, z: -2 },
  });
  assert.equal(r2.tier, 'door_or_blacklist_retry');
  assert.equal(r2.action, 'opened_blocking_door');
  assert.equal(r2.outcome, 'success');
  assert.equal(jammedBot._activateCalls.length, 1);

  // 若无门且目标屡次阻塞 -> 加入空间黑名单
  unstuck.reset();
  jammedBot._setCell(0, 64, -1, 'stone');
  jammedBot._setCell(0, 65, -1, 'stone');
  const rBlacklist1 = await unstuck.runTier('door_or_blacklist_retry', jammedBot, makeOkCtx(1000), {
    failedTarget: { pos: { x: 5, y: 64, z: 5 }, dimension: 'overworld', reason: 'blocked' },
  });
  assert.equal(rBlacklist1.action, 'target_failure_recorded');
  assert.equal(rBlacklist1.blacklisted, false);
  const rBlacklist2 = await unstuck.runTier('door_or_blacklist_retry', jammedBot, makeOkCtx(1000), {
    failedTarget: { pos: { x: 5, y: 64, z: 5 }, dimension: 'overworld', reason: 'blocked' },
  });
  assert.equal(rBlacklist2.action, 'target_blacklisted_replan');
  assert.equal(rBlacklist2.blacklisted, true);
  assert.equal(blacklist.isBlacklisted('overworld', { x: 5, y: 64, z: 5 }), true);

  // 可正常物理移动的 bot 验证 Tier 3（受保护藤蔓拒清 vs 外部蜘蛛网可清）
  const bot = makeSimBot({
    x: 0.5,
    y: 64,
    z: 0.5,
    blocks: [
      ['0,63,0', 'stone'],
      ['0,64,0', 'air'],
      ['0,65,0', 'air'],
      ['1,63,0', 'stone'],
      ['1,64,0', 'vine'],
      ['1,65,0', 'air'],
      ['-1,63,0', 'stone'],
      ['-1,64,0', 'stone'],
      ['-1,65,0', 'stone'],
      ['0,64,1', 'stone'],
      ['0,64,-1', 'stone'],
    ],
  });

  // Tier 3: 受保护区 (1,64,0) 内的 vine 严禁清理
  const rProtectedFoliage = await unstuck.runTier('shimmy_foliage', bot, makeOkCtx(1000), {
    allowWorldMutation: true,
    targetPosition: { x: 2, y: 64, z: 0 },
  });
  assert.equal(bot._digCalls.length, 0, 'ProtectedZones 内藤蔓不可清理');
  assert.notEqual(rProtectedFoliage.action, 'cleared_foliage_and_shimmied');

  // 保护区外 (-1,64,0) 允许清理 cobweb（放回初始格并置 cobweb）
  bot._state.x = 0.5;
  bot._state.z = 0.5;
  bot._setCell(1, 64, 0, 'stone');
  bot._setCell(-1, 64, 0, 'cobweb');
  bot._setCell(-1, 65, 0, 'air');
  const rClear = await unstuck.runTier('shimmy_foliage', bot, makeOkCtx(1000), {
    allowWorldMutation: true,
  });
  assert.equal(rClear.action, 'cleared_foliage_and_shimmied');
  assert.equal(rClear.outcome, 'success');
  assert.equal(bot._digCalls.length, 1);
  assert.equal(bot._digCalls[0].name, 'cobweb');

  // Tier 4: 水体环境下委托 WaterEscapeMachine 脱困，且 checkAlive 急停即时中断
  const waterPoolBot = makeSimBot({
    x: 0.5,
    y: 62.05,
    z: 0.5,
    oxygenLevel: 5,
    isInWater: true,
    blocks: [
      ['0,61,0', 'stone'],
      ['0,62,0', 'water'],
      ['0,63,0', 'air'],
      ['0,64,0', 'air'],
      ['1,62,0', 'stone'],
      ['1,63,0', 'air'],
      ['1,64,0', 'air'],
    ],
  });
  const rWaterDelegate = await unstuck.runTier('escape_pit_or_wander', waterPoolBot, makeOkCtx(2500), {
    allowWorldMutation: false,
  });
  assert.equal(rWaterDelegate.action, 'water_escape');
  assert.equal(rWaterDelegate.outcome, 'success');
  waterPoolBot._dispose();

  // Case 9b: 独立 ProtectZone 隔离验证：无保护且允许改世界时可破顶冰基线，而 allowWorldMutation=false 与 ProtectedZone 均严禁破冰
  const iceCapBlocks = [];
  for (let x = -10; x <= 10; x += 1) {
    for (let z = -10; z <= 10; z += 1) {
      iceCapBlocks.push([`${x},62,${z}`, 'stone']);
      iceCapBlocks.push([`${x},63,${z}`, 'water']);
      iceCapBlocks.push([`${x},64,${z}`, 'water']);
      iceCapBlocks.push([`${x},65,${z}`, 'ice']);
      iceCapBlocks.push([`${x},66,${z}`, 'air']);
      iceCapBlocks.push([`${x},67,${z}`, 'air']);
    }
  }
  const makeIceCapBot = () =>
    makeSimBot({
      x: 0.5,
      y: 63,
      z: 0.5,
      oxygenLevel: 6,
      isInWater: true,
      digReplacesWithWater: false,
      autoRecoverOxygenOnAirHead: true,
      blocks: iceCapBlocks,
    });
  const iceZones = new ProtectedZoneRegistry();
  const iceSafety = new DigSafetyEvaluator({ zones: iceZones });
  const unstuckIce = new ProgressiveUnstuck({
    safetyEvaluator: iceSafety,
    zones: iceZones,
    blacklist,
    waterEscape: new WaterEscapeMachine({
      allowIceBreak: true,
      sliceMs: 10,
      zones: iceZones,
      safetyEvaluator: iceSafety,
    }),
  });

  // (1) 对照基线：无保护区且 allowWorldMutation=true 时确实触达并敲破头顶自然冰
  const baselineBot = makeIceCapBot();
  try {
    const resBaseline = await unstuckIce.runTier('escape_pit_or_wander', baselineBot, makeOkCtx(3000), {
      allowWorldMutation: true,
    });
    assert.equal(baselineBot._digCalls.length >= 1, true, '对照组基线（无保护且允许改世界）必须触及破顶冰');
    assert.equal(resBaseline.action, 'water_escape');
    assert.equal(resBaseline.outcome, 'success');
  } finally {
    baselineBot._dispose();
  }

  // (2) allowWorldMutation=false（仍无保护区）：经兜底 effectiveWaterHooks 拦截破冰
  const noMutBot = makeIceCapBot();
  try {
    const resNoMut = await unstuckIce.runTier('escape_pit_or_wander', noMutBot, makeOkCtx(1000), {
      allowWorldMutation: false,
    });
    assert.equal(noMutBot._digCalls.length, 0, 'allowWorldMutation=false 水中脱困绝不得破冰');
    assert.equal(resNoMut.outcome, 'failure');
    assert.equal(resNoMut.progressed, false);
    assert.equal(resNoMut.action, 'water_escape');
    assert.equal(resNoMut.reason, 'surface_ceiling_blocked');
  } finally {
    noMutBot._dispose();
  }

  // (3) ProtectedZone 注册后（allowWorldMutation=true）：同样严禁敲破受保护冰顶
  const zoneBot = makeIceCapBot();
  iceZones.registerZone({
    id: 'ice-cap-zone',
    kind: 'shelter',
    min: { x: -4, y: 65, z: -4 },
    max: { x: 4, y: 65, z: 4 },
  });
  try {
    const resZone = await unstuckIce.runTier('escape_pit_or_wander', zoneBot, makeOkCtx(1000), {
      allowWorldMutation: true,
    });
    assert.equal(zoneBot._digCalls.length, 0, 'ProtectedZone 水中脱困绝不得破冰');
    assert.equal(resZone.outcome, 'failure');
    assert.equal(resZone.progressed, false);
    assert.equal(resZone.action, 'water_escape');
    assert.equal(resZone.reason, 'surface_ceiling_blocked');
  } finally {
    iceZones.removeZone('ice-cap-zone');
    zoneBot._dispose();
  }

  const haltedRes = await unstuck.runTier('escape_pit_or_wander', bot, {
    checkAlive: () => ({ ok: false, reason: '紧急停机' }),
    remainingMs: 1000,
  });
  assert.equal(haltedRes.outcome, 'invalidated');
  assert.equal(bot._controls.forward, false);
  assert.equal(bot._controls.jump, false);
  assert.equal(bot._controls.sneak, false);

  jammedBot._dispose();
  bot._dispose();
});

// ============================================================
// Case 10: movement.ts Cerebellum 后端接入与极简 mock 无缝兼容 + requireDryLand
// ============================================================
await test('Case 10：movement.ts registerDefaultCerebellumBackend 注入、无 blockAt 极简 mock 保留原路径及 requireDryLand 校验', async () => {
  let plannerCalls = 0;
  let executorCalls = 0;

  try {
    registerDefaultCerebellumBackend({
      createPlanner: () => ({
        plan(_bot, start, goal) {
          plannerCalls += 1;
          return {
            status: 'success',
            moves: [
              {
                kind: 'walk',
                from: start,
                to: { x: goal.x, y: goal.y, z: goal.z },
                cost: 1,
                requiresDig: false,
                requiresPlace: false,
                requiresDoor: false,
              },
            ],
            totalCost: 1,
            nodesExpanded: 1,
          };
        },
      }),
      createExecutor: () => ({
        async execute(mcBot, plan) {
          executorCalls += 1;
          const target = plan.moves[plan.moves.length - 1]?.to;
          if (target && mcBot.entity?.position) {
            mcBot.entity.position.x = target.x;
            mcBot.entity.position.y = target.y;
            mcBot.entity.position.z = target.z;
          }
          return {
            outcome: 'success',
            finalPosition: target ?? mcBot.entity?.position ?? null,
            movesExecuted: plan.moves.length,
            replans: 0,
            elapsedMs: 10,
          };
        },
      }),
    });

    assert.ok(getDefaultCerebellumBackend() !== null);

    // 10a. 带 blockAt 的完整 bot -> navigateTo & followEntity 优先走 Cerebellum 注入后端
    const fullBot = makeSimBot({
      x: 0.5,
      y: 64,
      z: 0.5,
      defaultBlock: 'air',
      blocks: [
        ['0,63,0', 'stone'],
        ['4,63,0', 'stone'],
        ['4,64,0', 'air'],
        ['4,65,0', 'air'],
        ['5,63,0', 'water'],
        ['5,64,0', 'water'],
      ],
    });
    try {
      assert.equal(isPositionDryLand(fullBot, { x: 4.5, y: 64, z: 0.5 }), true);
      assert.equal(isPositionDryLand(fullBot, { x: 5.5, y: 63, z: 0.5 }), false);

      const navOk = await navigateTo(fullBot)(
        { position: { x: 4.5, y: 64, z: 0.5 }, tolerance: 1.5, requireDryLand: true },
        makeOkCtx(2000),
      );
      assert.equal(navOk.outcome, 'success');
      assert.equal(navOk.output.cerebellum, true);
      assert.ok(plannerCalls >= 1 && executorCalls >= 1);

      // 纯水中坐标启用 requireDryLand 必须严厉拒绝 target_not_dry_land
      const navWaterFail = await navigateTo(fullBot)(
        { position: { x: 5.5, y: 63, z: 0.5 }, tolerance: 0.3, requireDryLand: true },
        makeOkCtx(2000),
      );
      assert.equal(navWaterFail.outcome, 'failure');
      assert.equal(navWaterFail.reason, 'target_not_dry_land');

      const entityPos = { x: 4.5, y: 64, z: 0.5 };
      const followOk = await followEntity(
        fullBot,
        () => ({ position: entityPos }),
      )({ target: 'steve', distance: 1.5, requireDryLand: true }, makeOkCtx(2000));
      assert.equal(followOk.outcome, 'success');
      assert.equal(followOk.output.cerebellum, true);
    } finally {
      fullBot._dispose();
    }

    // 10b. 极简 mock bot（无 blockAt）在已注册默认后端下仍无缝走经典直线/pathfinder 路径
    const prevPlannerCalls = plannerCalls;
    const prevExecutorCalls = executorCalls;
    const minimalPos = { x: 0.5, y: 64, z: 0.5 };
    const minimalBot = {
      entity: { position: minimalPos, yaw: 0, pitch: 0 },
      setControlState(ctrl, val) {
        if (ctrl === 'forward' && val) {
          minimalPos.x += 0.5;
        }
      },
      clearControlStates() {},
      async look() {},
    };
    const minRes = await navigateTo(minimalBot)(
      { position: { x: 2.0, y: 64, z: 0.5 }, tolerance: 1.0 },
      makeOkCtx(2000),
    );
    assert.equal(minRes.outcome, 'success');
    assert.equal(minRes.output.cerebellum, undefined);
    assert.equal(plannerCalls, prevPlannerCalls, '无 blockAt 极简 mock 绝不应强走 Cerebellum');
    assert.equal(executorCalls, prevExecutorCalls);

    // 10c. 执行器返回 step_timeout 时 navigateTo 与 followEntity 均须透传 reason='step_timeout' 与 pathTimeout=true
    registerDefaultCerebellumBackend({
      createPlanner: () => ({
        plan(_bot, start, goal) {
          return {
            status: 'success',
            moves: [
              {
                kind: 'traverse',
                from: start,
                to: { x: goal.x, y: goal.y, z: goal.z },
                cost: 1,
                requiresDig: false,
                requiresPlace: false,
                requiresDoor: false,
              },
            ],
            totalCost: 1,
            nodesExpanded: 1,
          };
        },
      }),
      createExecutor: () => ({
        async execute(mcBot) {
          return {
            outcome: 'failure',
            reason: 'step_timeout',
            finalPlanStatus: 'success',
            finalPosition: mcBot.entity?.position ?? null,
            completedMoves: 0,
            totalMoves: 1,
            blocksDug: 0,
            blocksPlaced: 0,
            doorsOpened: 0,
            elapsedMs: 50,
          };
        },
      }),
    });
    const stepTimeoutBot = makeSimBot({
      x: 0.5,
      y: 64,
      z: 0.5,
      defaultBlock: 'air',
      blocks: [
        ['0,63,0', 'stone'],
        ['4,63,0', 'stone'],
      ],
    });
    try {
      const navStepTimeout = await navigateTo(stepTimeoutBot)(
        { position: { x: 4.5, y: 64, z: 0.5 }, tolerance: 1.5 },
        makeOkCtx(2000),
      );
      assert.equal(navStepTimeout.outcome, 'failure');
      assert.equal(navStepTimeout.reason, 'step_timeout');
      assert.equal(navStepTimeout.output.pathTimeout, true);
      assert.equal(navStepTimeout.output.noPath, undefined);

      const followStepTimeout = await followEntity(
        stepTimeoutBot,
        () => ({ position: { x: 4.5, y: 64, z: 0.5 } }),
      )({ target: 'steve', distance: 1.5 }, makeOkCtx(2000));
      assert.equal(followStepTimeout.outcome, 'failure');
      assert.equal(followStepTimeout.reason, 'step_timeout');
      assert.equal(followStepTimeout.output.pathTimeout, true);
      assert.equal(followStepTimeout.output.noPath, undefined);
    } finally {
      stepTimeoutBot._dispose();
    }
  } finally {
    registerDefaultCerebellumBackend(null);
    assert.equal(getDefaultCerebellumBackend(), null);
  }
});

await test('Batch3 回归：1x1 冰洞停滞登冰严禁 open_surface 假成功，有岸仅失败 1 次也不提前 open_surface', async () => {
  // 1) 全冰盖湖底敲开 1x1 冰洞但 bot 在冰洞内持续卡住无法登冰 -> 绝不得报 open_surface 成功
  const blocks = [];
  for (let x = -5; x <= 5; x += 1) {
    for (let z = -5; z <= 5; z += 1) {
      blocks.push([`${x},62,${z}`, 'stone']);
      blocks.push([`${x},63,${z}`, 'water']);
      blocks.push([`${x},64,${z}`, 'water']);
      blocks.push([`${x},65,${z}`, 'ice']);
      blocks.push([`${x},66,${z}`, 'air']);
      blocks.push([`${x},67,${z}`, 'air']);
    }
  }
  const holeStuckBot = makeSimBot({
    x: 0.5,
    y: 63,
    z: 0.5,
    oxygenLevel: 8,
    isInWater: true,
    manualPhysics: true,
    blocks,
  });
  // 手动模拟：破冰被挖掉，y 上浮到洞中但横向不动无法登上冰面
  holeStuckBot.dig = async (blk) => {
    holeStuckBot._setCell(blk.position.x, blk.position.y, blk.position.z, 'air');
    holeStuckBot.entity.position.y = 64.6;
    holeStuckBot.oxygenLevel = 20;
    holeStuckBot.isInWater = true;
  };
  try {
    const machine = new WaterEscapeMachine({ allowIceBreak: true, sliceMs: 10 });
    const report = await machine.escape(holeStuckBot, makeOkCtx(220));
    assert.notEqual(
      report.outcome,
      'success',
      `1x1 冰洞未登干冰面绝不能报 success: ${JSON.stringify(report)}`,
    );
    assert.notEqual(report.exitGate, 'open_surface');

    // 2) 直接检查 evaluateExitInvariant：forbidOpenSurface=true 时即便氧满开阔头出水仍返回 false
    const openSnap = machine.evaluateExitInvariant(
      holeStuckBot,
      { x: 0.5, y: 64.8, z: 0.5 },
      0,
      true,
      true,
      false,
      true,
    );
    assert.equal(openSnap.canExit, false);
    assert.equal(openSnap.gate, 'none');

    // 3) hasReachableShore=true 且仅 1 次失败尚未满足 shoreFailCount>=2 (hasAttemptedShore=false) 时不得 open_surface
    const singleFailSnap = machine.evaluateExitInvariant(
      holeStuckBot,
      { x: 0.5, y: 64.8, z: 0.5 },
      0,
      false,
      true,
      false,
      false,
    );
    assert.equal(singleFailSnap.canExit, false);
    assert.equal(singleFailSnap.gate, 'none');
  } finally {
    holeStuckBot._dispose();
  }
});

await test('Case 10 (批 2A): Tier 2 记录目标黑名单后返回 progressed: false 以便继续升级到 Tier 3', async () => {
  const blacklist = new SpatialTargetBlacklist();
  const unstuck = new ProgressiveUnstuck({ blacklist });
  const jammedBot = makeSimBot({
    x: 0.5,
    y: 64,
    z: 0.5,
    manualPhysics: true,
    blocks: [
      ['0,63,0', 'stone'],
      ['0,64,0', 'air'],
      ['0,65,0', 'air'],
      ['1,64,0', 'stone'],
      ['1,65,0', 'stone'],
      ['-1,64,0', 'stone'],
      ['-1,65,0', 'stone'],
      ['0,64,1', 'stone'],
      ['0,65,1', 'stone'],
      ['0,64,-1', 'stone'],
      ['0,65,-1', 'stone'],
    ],
  });
  try {
    const r2 = await unstuck.runTier('door_or_blacklist_retry', jammedBot, makeOkCtx(1000), {
      failedTarget: { pos: { x: 5, y: 64, z: 5 }, dimension: 'overworld', reason: 'blocked' },
    });
    assert.equal(r2.action, 'target_failure_recorded');
    assert.equal(r2.progressed, false);

    // 确认 via runNextTier 从 Tier 1 推进：Tier 1 -> Tier 2 失败重规划但不复位到 Tier 1 -> 可推进 Tier 3
    unstuck.reset();
    await unstuck.runNextTier(jammedBot, makeOkCtx(1000), { targetPosition: { x: 0, y: 64, z: -2 } });
    const step2 = await unstuck.runNextTier(jammedBot, makeOkCtx(1000), {
      failedTarget: { pos: { x: 5, y: 64, z: 5 }, dimension: 'overworld', reason: 'blocked' },
    });
    assert.equal(step2.tier, 'door_or_blacklist_retry');
    assert.equal(step2.progressed, false);
    assert.equal(step2.nextTierIndex, 2);
  } finally {
    jammedBot._dispose();
  }
});

await test('Case 11 (批 2B): 保护区外侧邻接自然冰不再连坐禁破，濒溺可破 1 格薄天然顶盖，packed_ice 仍禁破', async () => {
  const zones = new ProtectedZoneRegistry();
  zones.registerZone({
    id: 'shore-house',
    kind: 'shelter',
    min: { x: -1, y: 60, z: -1 },
    max: { x: -1, y: 68, z: -1 },
  });
  const safety = new DigSafetyEvaluator({ zones });
  const machine = new WaterEscapeMachine({ zones, safetyEvaluator: safety, allowIceBreak: true });

  const bot = makeSimBot({
    x: 0.5,
    y: 63,
    z: 0.5,
    oxygenLevel: 6,
    isInWater: true,
    manualPhysics: true,
    blocks: [
      ['0,62,0', 'stone'],
      ['0,63,0', 'water'],
      ['0,64,0', 'water'],
      ['0,65,0', 'ice'],
      ['0,66,0', 'air'],
      ['-1,65,0', 'ice'],
      ['-1,65,-1', 'ice'],
    ],
  });
  try {
    const insideZone = machine.canBreakNaturalIceCap(bot, { x: -1, y: 65, z: -1 }, bot.entity.position);
    assert.equal(insideZone.allowed, false);
    const outsideAdj = machine.canBreakNaturalIceCap(bot, { x: 0, y: 65, z: 0 }, bot.entity.position);
    assert.equal(outsideAdj.allowed, true, 'ProtectedZone 外的自然冰不应被 6 邻接连坐禁破');

    bot._setCell(0, 65, 0, 'oak_leaves');
    const thinLeaves = machine.canBreakNaturalIceCap(bot, { x: 0, y: 65, z: 0 }, bot.entity.position);
    assert.equal(thinLeaves.allowed, true, '濒溺下 1 格薄天然树叶顶盖应允许敲破换气');

    bot._setCell(0, 65, 0, 'dirt');
    const thinDirt = machine.canBreakNaturalIceCap(bot, { x: 0, y: 65, z: 0 }, bot.entity.position);
    assert.equal(thinDirt.allowed, true, '濒溺下 1 格薄泥土顶盖应允许敲破换气');

    bot._setCell(0, 65, 0, 'packed_ice');
    const denseIce = machine.canBreakNaturalIceCap(bot, { x: 0, y: 65, z: 0 }, bot.entity.position);
    assert.equal(denseIce.allowed, false);
    assert.equal(denseIce.reason, 'surface_ceiling_blocked');
  } finally {
    bot._dispose();
  }
});

await test('Case 12：露天河海与有气隙地下河 preferOpenSurface=true 直接浮面交权，不拉回旧岸；preferDirection 偏向目标岸；descend 落水衔接', async () => {
  // 12a. 露天河岸边 2 格：旧行为会拉回西岸 dry_land，开启 preferOpenSurface 后直接浮在 x=2.5 水面以 open_surface 退出
  let oxyOpen = 6;
  const openRiverBlocks = [
    ['0,62,0', 'stone'],
    ['0,63,0', 'air'],
    ['0,64,0', 'air'],
    ['1,61,0', 'stone'],
    ['1,62,0', 'water'],
    ['1,63,0', 'air'],
    ['1,64,0', 'air'],
    ['2,60,0', 'stone'],
    ['2,61,0', 'water'],
    ['2,62,0', 'water'],
    ['2,63,0', 'air'],
    ['2,64,0', 'air'],
  ];
  const openBot = makeSimBot({
    x: 2.5,
    y: 62.05,
    z: 0.5,
    isInWater: true,
    maxFloatY: 62.85,
    blocks: openRiverBlocks,
  });
  Object.defineProperty(openBot, 'oxygenLevel', { get: () => oxyOpen });
  const oxyOpenTimer = setInterval(() => {
    if (openBot._controls.jump && oxyOpen < 20) oxyOpen += 4;
  }, 40);
  try {
    const surfaceRes = await surfaceWater(openBot)({}, makeOkCtx(2500));
    assert.equal(surfaceRes.outcome, 'success', `surfaceWater 露天河应浮面成功: ${JSON.stringify(surfaceRes)}`);
    assert.ok(openBot.entity.position.x > 1.5, `不得把刚下河的角色拉回旧岸 x<=1，实际 x=${openBot.entity.position.x}`);
    assert.equal(openBot._controls.sneak, false);
  } finally {
    clearInterval(oxyOpenTimer);
    openBot._dispose();
  }

  // 12b. 有气隙地下河（水面 y=62，head y=63 为空气，y=64 为溶洞实心岩顶）+ 旁侧有岸：同样优先上浮交权不回头上岸
  let oxyCave = 6;
  const caveBlocks = [];
  for (let x = 0; x <= 4; x += 1) {
    caveBlocks.push([`${x},60,0`, 'stone']);
    caveBlocks.push([`${x},61,0`, 'water']);
    caveBlocks.push([`${x},62,0`, x === 0 ? 'stone' : 'water']);
    caveBlocks.push([`${x},63,0`, 'air']);
    caveBlocks.push([`${x},64,0`, 'stone']);
  }
  const caveBot = makeSimBot({
    x: 2.5,
    y: 62.05,
    z: 0.5,
    isInWater: true,
    maxFloatY: 62.85,
    blocks: caveBlocks,
  });
  Object.defineProperty(caveBot, 'oxygenLevel', { get: () => oxyCave });
  const oxyCaveTimer = setInterval(() => {
    if (caveBot._controls.jump && oxyCave < 20) oxyCave += 4;
  }, 40);
  try {
    const caveMachine = new WaterEscapeMachine({ preferOpenSurface: true, sliceMs: 15 });
    const caveRes = await caveMachine.escape(caveBot, makeOkCtx(2500));
    assert.equal(caveRes.outcome, 'success');
    assert.equal(caveRes.exitGate, 'open_surface', `有气隙地下河应通过 open_surface 浮面交权，实际: ${JSON.stringify(caveRes)}`);
    assert.ok(caveBot.entity.position.x > 1.5, `有气隙地下河不得强拉回旧岸 x<=1，实际 x=${caveBot.entity.position.x}`);

    // 12b-2. 地下河当前顶盖遮挡、旁格仅 1 格气隙时，findSurfaceExit 须按 ny+1 气隙找到旁边气隙出口
    const blockedPocketBlocks = [
      ['2,61,0', 'stone'], ['2,62,0', 'water'], ['2,63,0', 'stone'], ['2,64,0', 'stone'],
      ['3,61,0', 'stone'], ['3,62,0', 'water'], ['3,63,0', 'air'], ['3,64,0', 'stone'],
    ];
    const pocketBot = makeSimBot({
      x: 2.5,
      y: 62.05,
      z: 0.5,
      isInWater: true,
      manualPhysics: true,
      blocks: blockedPocketBlocks,
    });
    try {
      const pocketExit = caveMachine.findSurfaceExit(pocketBot, pocketBot.entity.position, {});
      assert.deepEqual(pocketExit, { x: 3, y: 62, z: 0 }, '地下河头顶局部遮挡时应找到旁侧 1 格气隙出口');
    } finally {
      pocketBot._dispose();
    }
  } finally {
    clearInterval(oxyCaveTimer);
    caveBot._dispose();
  }

  // 12c. findDryShoreTarget 带 preferDirection={dx:1,dz:0} 时同距离优先向东岸而非身后西岸
  const machinePref = new WaterEscapeMachine();
  const symBot = makeSimBot({
    x: 0.5,
    y: 62,
    z: 0.5,
    isInWater: true,
    manualPhysics: true,
    blocks: [
      ['0,61,0', 'stone'], ['0,62,0', 'water'], ['0,63,0', 'air'],
      ['-1,61,0', 'stone'], ['-1,62,0', 'air'], ['-1,63,0', 'air'],
      ['1,61,0', 'stone'], ['1,62,0', 'air'], ['1,63,0', 'air'],
    ],
  });
  try {
    const eastShore = machinePref.findDryShoreTarget(symBot, symBot.entity.position, {
      preferDirection: { dx: 1, dz: 0 },
    });
    assert.deepEqual(eastShore?.target, { x: 1, y: 62, z: 0 }, 'preferDirection 向东时同距应选东岸而非西岸');
  } finally {
    symBot._dispose();
  }

  // 12d. MovementExecutor: descend/fall 入水后惯性沉到 to.y - 1 时仍判定落水步完成，不卡 step_timeout
  const executor = new MovementExecutor({ sliceMs: 15, graceTicks: 4 });
  const plungeBot = makeSimBot({
    x: 1.5,
    y: 61.0,
    z: 0.5,
    isInWater: true,
    manualPhysics: true,
    blocks: [
      ['0,62,0', 'stone'], ['0,63,0', 'air'],
      ['1,60,0', 'stone'], ['1,61,0', 'water'], ['1,62,0', 'water'], ['1,63,0', 'air'],
    ],
  });
  try {
    const plungePlan = {
      status: 'success',
      moves: [
        {
          kind: 'descend',
          from: { x: 0, y: 63, z: 0 },
          to: { x: 1, y: 62, z: 0 },
          waypoint: { x: 1.5, y: 62, z: 0.5 },
          cost: 6,
          inWater: false,
          blockOps: [],
          allowOvershoot: false,
        },
      ],
      totalCost: 6,
      expandedNodes: 1,
    };
    const execRes = await executor.execute(
      plungeBot,
      plungePlan,
      { kind: 'near', x: 1, y: 62, z: 0, tolerance: 1.0, verticalTolerance: 1.5 },
      { checkAlive: () => ({ ok: true }) },
      { timeoutMs: 800, maxReplans: 0 },
    );
    assert.equal(execRes.outcome, 'success', `落水深扎 1 格应判定 descend 完成而非超时: ${JSON.stringify(execRes)}`);

    const fallPlan = {
      status: 'success',
      moves: [{ ...plungePlan.moves[0], kind: 'fall' }],
      totalCost: 6,
      expandedNodes: 1,
    };
    const fallRes = await executor.execute(
      plungeBot,
      fallPlan,
      { kind: 'near', x: 1, y: 62, z: 0, tolerance: 1.0, verticalTolerance: 1.5 },
      { checkAlive: () => ({ ok: true }) },
      { timeoutMs: 500, maxReplans: 0 },
    );
    assert.equal(fallRes.outcome, 'success', `fall 入水深扎 1 格也应判定完成: ${JSON.stringify(fallRes)}`);

    // 超深沉降 feetY = to.y - 3 不得误判完成
    plungeBot.entity.position.y = 59.0;
    const tooDeepRes = await executor.execute(
      plungeBot,
      plungePlan,
      { kind: 'near', x: 1, y: 62, z: 0, tolerance: 1.0, verticalTolerance: 1.5 },
      { checkAlive: () => ({ ok: true }) },
      { timeoutMs: 120, maxReplans: 0 },
    );
    assert.ok(
      tooDeepRes.outcome === 'timeout' || tooDeepRes.outcome === 'failure',
      `超出 to.y - 2 深度严禁误判步进完成，实际: ${JSON.stringify(tooDeepRes)}`,
    );
  } finally {
    plungeBot._dispose();
  }
});

console.log(`\nCerebellum Layer 5 水体脱困与看门狗测试汇总：${passed}/${total} 通过，失败 ${failures.length}`);
if (failures.length > 0) {
  process.exit(1);
}
