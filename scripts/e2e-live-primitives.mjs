#!/usr/bin/env node
/**
 * L2 实服联调（连接与原语层，单包 `@wisp/plugin-minecraft`）。
 *
 * 验证内容：
 *   1. `validateMcConfig` 与 `classifyMcEntity` 保守实体分类；
 *   2. 真实 `McConnection` + `makeMineflayerFactory(mineflayer.createBot)` 连入 127.0.0.1:25565；
 *   3. `adaptMineflayerBot` 强类型适配、实时 `observe()` 排除自身、保守 pathfinder `Movements`；
 *   4. 真实世界原语：`toVec3`、`canMoveTo`、`navigateTo`（Cerebellum v2 后端）、`canDigBlock` / `digBlock`；
 *   5. 双真实 bot `followEntity` 动态追随及断连清理；
 *   6. Cerebellum v2 实服安全与规划校验：实服支撑块 `footing_support`、跨两格 `±0.3` 护栏、脆弱冰 `ignoreSideWater`、保护区生命周期及深水全水草水渠/3 格沟壑合成覆盖层规划；
 *   7. 全部 bot 干净断开，零幽灵玩家残留。
 *
 * 纪律：服务端不可达时明确失败，不静默跳过。
 */

import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const mineflayer = require('mineflayer');

const distImport = (rel) => import(pathToFileURL(join(REPO_ROOT, 'dist', rel)).href);

const {
  McConnection,
  makeMineflayerFactory,
  classifyMcEntity,
  validateMcConfig,
} = await distImport('index.js');
const { adaptMineflayerBot } = await distImport('primitives/mineflayer-adapter.js');
const { toVec3, canMoveTo, canDigBlock, digBlock } = await distImport('primitives/world.js');
const { navigateTo, followEntity } = await distImport('primitives/movement.js');
const { escapePit, isTrappedInPit } = await distImport('primitives/pit-escape.js');
const { detectEnvironmentHazards } = await distImport('primitives/hazard-reflex.js');
const { BlockSemanticsAdapter } = await distImport('cerebellum/adapter/index.js');
const { DigSafetyEvaluator, ProtectedZoneRegistry } = await distImport('cerebellum/safety/index.js');
const { AStarPlanner } = await distImport('cerebellum/planner/index.js');
const {
  createCerebellumStack,
  createDefaultCerebellumMovementBackend,
} = await distImport('cerebellum/index.js');

const HOST = process.env['WISP_MC_HOST'] ?? '127.0.0.1';
const PORT = Number(process.env['WISP_MC_PORT'] ?? '25565');

let checks = 0;
let failures = 0;

function pass(name, detail = '') {
  checks += 1;
  console.log(`  PASS ${name}${detail === '' ? '' : ` — ${detail}`}`);
}

function fail(name, detail) {
  checks += 1;
  failures += 1;
  console.log(`  FAIL ${name} — ${detail}`);
  process.exitCode = 1;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getBotPos = (bot) => bot?.entity?.position ?? null;
const isBlockWaterlogged = (blk) => {
  try {
    return blk?.getProperties?.()?.waterlogged === true;
  } catch {
    return false;
  }
};

async function waitForChunk(bot, timeoutMs = 15_000) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    const pos = getBotPos(bot);
    if (pos !== null) {
      const below = bot.blockAt(pos.floored().offset(0, -1, 0));
      if (below !== null && below !== undefined) return true;
    }
    const stepMs = Math.min(200, Math.max(0, deadline - Date.now()));
    if (stepMs <= 0) break;
    await sleep(stepMs);
  }
  return false;
}

const NON_STANDABLE_HAZARDS = new Set([
  'lava',
  'flowing_lava',
  'fire',
  'soul_fire',
  'campfire',
  'soul_campfire',
  'magma_block',
  'cactus',
  'water',
  'flowing_water',
  'bubble_column',
  'seagrass',
  'tall_seagrass',
  'kelp',
  'kelp_plant',
  'sweet_berry_bush',
  'wither_rose',
  'powder_snow',
]);

const NON_DIGGABLE = new Set([
  'air',
  'cave_air',
  'void_air',
  'water',
  'flowing_water',
  'bubble_column',
  'lava',
  'flowing_lava',
  'bedrock',
  'barrier',
  'command_block',
  'repeating_command_block',
  'chain_command_block',
  'structure_block',
  'jigsaw',
  'end_portal_frame',
  'end_portal',
  'nether_portal',
  'end_gateway',
  'reinforced_deepslate',
  'light',
  'structure_void',
]);

/** 在 bot 附近找一批水平 1.8-6 格内可站立且无危险方块的候选格（兼容树顶出生点，优先同高空气格并覆盖多象限）。 */
function findNearbyReachablePositions(adaptedBot, limit = 8) {
  const self = adaptedBot.entity?.position;
  if (!self) return [];
  const cx = Math.floor(self.x);
  const cy = Math.floor(self.y);
  const cz = Math.floor(self.z);

  const isNonStandableFloorName = (name) =>
    name.endsWith('_fence') ||
    name.endsWith('_wall') ||
    name.endsWith('_gate') ||
    name.endsWith('_carpet') ||
    name === 'moss_carpet' ||
    name === 'pale_moss_carpet' ||
    name === 'ladder' ||
    name === 'scaffolding' ||
    name === 'snow' ||
    name === 'lily_pad' ||
    name === 'bamboo' ||
    name === 'pointed_dripstone' ||
    name === 'azalea' ||
    name === 'flowering_azalea' ||
    name === 'big_dripleaf' ||
    name === 'big_dripleaf_stem' ||
    name === 'small_dripleaf' ||
    name.endsWith('_door') ||
    name.endsWith('_trapdoor');

  const candidates = [];
  for (let dx = -6; dx <= 6; dx += 1) {
    for (let dz = -6; dz <= 6; dz += 1) {
      for (let dy = -5; dy <= 2; dy += 1) {
        const pos = { x: cx + dx, y: cy + dy, z: cz + dz };
        const actualHoriz = Math.hypot(pos.x + 0.5 - self.x, pos.z + 0.5 - self.z);
        if (actualHoriz <= 1.8 || actualHoriz > 6.5) continue;
        const feet = adaptedBot.blockAt(pos);
        const head = adaptedBot.blockAt({ x: pos.x, y: pos.y + 1, z: pos.z });
        const below = adaptedBot.blockAt({ x: pos.x, y: pos.y - 1, z: pos.z });
        if (!feet || !head || !below) continue;
        if (feet.boundingBox === 'block' || head.boundingBox === 'block') continue;
        if (below.boundingBox !== 'block') continue;
        if (isBlockWaterlogged(below) || isBlockWaterlogged(feet) || isBlockWaterlogged(head)) {
          continue;
        }
        if (
          feet.name === 'cobweb' ||
          head.name === 'cobweb' ||
          below.name === 'cobweb' ||
          NON_STANDABLE_HAZARDS.has(feet.name) ||
          NON_STANDABLE_HAZARDS.has(head.name) ||
          NON_STANDABLE_HAZARDS.has(below.name) ||
          isNonStandableFloorName(below.name)
        ) {
          continue;
        }
        const pureAir = feet.name === 'air' && head.name === 'air' ? 0 : 1;
        const quadrant = `${dx >= 0 ? '+' : '-'}${dz >= 0 ? '+' : '-'}`;
        candidates.push({ pos, horiz: actualHoriz, absDy: Math.abs(dy), pureAir, quadrant });
      }
    }
  }

  candidates.sort(
    (a, b) =>
      a.pureAir - b.pureAir ||
      a.absDy - b.absDy ||
      Math.abs(a.horiz - 3) - Math.abs(b.horiz - 3),
  );

  // 先每个象限挑最优的一个，避免全挤在被同一堵地形挡住的方向
  const picked = [];
  const seenQuad = new Set();
  for (const c of candidates) {
    if (!seenQuad.has(c.quadrant)) {
      seenQuad.add(c.quadrant);
      picked.push(c.pos);
      if (picked.length >= limit) return picked;
    }
  }
  for (const c of candidates) {
    if (!picked.includes(c.pos)) {
      picked.push(c.pos);
      if (picked.length >= limit) break;
    }
  }
  return picked;
}

/** 找一个在手够得到范围内（<= 4 格）的可挖实体方块（排除正脚下与流体/坠落物隐患）。 */
function findDiggableBlock(adaptedBot) {
  const self = adaptedBot.entity?.position;
  if (!self) return null;
  const cx = Math.floor(self.x);
  const cy = Math.floor(self.y);
  const cz = Math.floor(self.z);

  const isFallingBlockName = (n) =>
    n === 'sand' ||
    n === 'red_sand' ||
    n === 'gravel' ||
    n === 'suspicious_sand' ||
    n === 'suspicious_gravel' ||
    n === 'anvil' ||
    n === 'chipped_anvil' ||
    n === 'damaged_anvil' ||
    n === 'pointed_dripstone' ||
    n.endsWith('_concrete_powder');
  const isFluidOrPlantName = (n) =>
    n === 'water' ||
    n === 'flowing_water' ||
    n === 'lava' ||
    n === 'flowing_lava' ||
    n === 'seagrass' ||
    n === 'tall_seagrass' ||
    n === 'kelp' ||
    n === 'kelp_plant' ||
    n === 'bubble_column';

  const preferredOrder = [];
  for (const dy of [0, -1, 1, -2]) {
    for (let dx = -2; dx <= 2; dx += 1) {
      for (let dz = -2; dz <= 2; dz += 1) {
        if (dx === 0 && dz === 0) continue;
        if (Math.abs(dx) <= 1 && Math.abs(dz) <= 1 && dy < 0) continue;
        const pos = { x: cx + dx, y: cy + dy, z: cz + dz };
        const blk = adaptedBot.blockAt(pos);
        if (
          !blk ||
          blk.boundingBox !== 'block' ||
          !blk.diggable ||
          NON_DIGGABLE.has(blk.name) ||
          NON_STANDABLE_HAZARDS.has(blk.name) ||
          blk.name === 'ice' ||
          blk.name === 'frosted_ice' ||
          blk.name === 'obsidian' ||
          blk.name === 'crying_obsidian' ||
          isBlockWaterlogged(blk) ||
          blk.name.endsWith('_chest') ||
          blk.name === 'chest' ||
          blk.name === 'barrel'
        ) {
          continue;
        }
        const above = adaptedBot.blockAt({ x: pos.x, y: pos.y + 1, z: pos.z });
        if (
          above &&
          (isFallingBlockName(above.name) ||
            isFluidOrPlantName(above.name) ||
            isBlockWaterlogged(above))
        ) {
          continue;
        }
        const sideBlocks = [
          adaptedBot.blockAt({ x: pos.x + 1, y: pos.y, z: pos.z }),
          adaptedBot.blockAt({ x: pos.x - 1, y: pos.y, z: pos.z }),
          adaptedBot.blockAt({ x: pos.x, y: pos.y, z: pos.z + 1 }),
          adaptedBot.blockAt({ x: pos.x, y: pos.y, z: pos.z - 1 }),
        ];
        const hasSideFluid = sideBlocks.some(
          (sb) =>
            sb !== null &&
            sb !== undefined &&
            (isFluidOrPlantName(sb.name) || isBlockWaterlogged(sb)),
        );
        if (hasSideFluid) continue;
        const isAirName = (n) => n === 'air' || n === 'cave_air';
        const hasExposedAirFace =
          (above !== null && above !== undefined && isAirName(above.name)) ||
          sideBlocks.some((sb) => sb !== null && sb !== undefined && isAirName(sb.name));
        if (!hasExposedAirFace) continue;
        const d = Math.hypot(pos.x + 0.5 - self.x, pos.y + 0.5 - (self.y + 1.62), pos.z + 0.5 - self.z);
        if (d > 4.2) continue;
        // 优先选土/草/木等快速挖掘方块
        const isFast = /dirt|grass|sand|gravel|leaf|leaves|log|planks|snow|clay|mud/.test(blk.name);
        preferredOrder.push({ pos, blk, score: (isFast ? 0 : 10) + d });
      }
    }
  }

  preferredOrder.sort((a, b) => a.score - b.score);
  return preferredOrder[0] ?? null;
}

/** 让目标 bot 走离指定基准点一定距离（布景辅助）。 */
async function walkAway(rawBot, refPos, minDist, maxMs) {
  const deadline = Date.now() + Math.max(0, maxMs);
  const yawOffsets = [
    0,
    Math.PI / 4,
    -Math.PI / 4,
    Math.PI / 2,
    -Math.PI / 2,
    (3 * Math.PI) / 4,
    -(3 * Math.PI) / 4,
  ];
  let offsetIdx = 0;
  let prevPos = null;
  try {
    while (Date.now() < deadline) {
      const cur = getBotPos(rawBot);
      if (cur === null) break;
      const dist = Math.hypot(cur.x - refPos.x, cur.z - refPos.z);
      if (dist >= minDist) return dist;

      if (prevPos !== null) {
        const stepMoved = Math.hypot(cur.x - prevPos.x, cur.z - prevPos.z);
        if (stepMoved < 0.25) {
          offsetIdx = (offsetIdx + 1) % yawOffsets.length;
        }
      }
      prevPos = { x: cur.x, y: cur.y, z: cur.z };

      const baseYaw =
        dist > 0.2
          ? Math.atan2(-(cur.x - refPos.x), -(cur.z - refPos.z)) + yawOffsets[offsetIdx]
          : (offsetIdx * Math.PI) / 2;
      await rawBot.look(baseYaw, 0, true).catch(() => {});
      rawBot.setControlState('forward', true);
      rawBot.setControlState('jump', true);
      const stepMs = Math.min(600, Math.max(0, deadline - Date.now()));
      if (stepMs <= 0) break;
      await sleep(stepMs);
    }
  } finally {
    try {
      rawBot?.setControlState?.('forward', false);
      rawBot?.setControlState?.('jump', false);
    } catch {
      // 断连或清理期间忽略控制复位异常
    }
  }
  const cur = getBotPos(rawBot);
  return cur !== null ? Math.hypot(cur.x - refPos.x, cur.z - refPos.z) : 0;
}

async function main() {
  console.log('=== L2 实服联调 · 连接层与世界/移动原语 ===\n');

  // ---- 1. 配置校验与实体分类 ----
  const badCfg = validateMcConfig({
    host: '',
    port: 0,
    username: '',
    offlineMode: true,
    viewDistance: 32,
  });
  if (badCfg.ok === false) {
    pass('validateMcConfig 拒绝非法配置', badCfg.reason);
  } else {
    fail('validateMcConfig 拒绝非法配置', '空配置意外通过');
  }

  const classCases = [
    { input: { type: 'mob', name: 'cow' }, expect: 'passive' },
    { input: { type: 'mob', name: 'zombie' }, expect: 'hostileMob' },
    { input: { type: 'mob', name: 'allay' }, expect: 'passive' },
    { input: { type: 'mob', name: 'unknown_mod_creature' }, expect: null },
    { input: { type: 'mob', name: null }, expect: null },
    { input: { type: 'player', name: 'Steve' }, expect: 'player' },
    { input: { type: 'object', name: 'item' }, expect: 'item' },
    { input: { type: 'object', name: 'boat' }, expect: 'object' },
  ];
  const classMismatch = classCases.filter((c) => classifyMcEntity(c.input) !== c.expect);
  if (classMismatch.length === 0) {
    pass('classifyMcEntity 保守分类正确', `${classCases.length} 个用例`);
  } else {
    fail('classifyMcEntity 保守分类正确', JSON.stringify(classMismatch));
  }

  const SCRIPT_DEADLINE = Date.now() + 100_000;
  const remBudget = (capMs) => Math.max(0, Math.min(capMs, SCRIPT_DEADLINE - Date.now()));

  const suffix = String(Date.now()).slice(-5);
  const user1 = `wisp-p1-${suffix}`;
  const user2 = `wisp-p2-${suffix}`;
  const factory = makeMineflayerFactory(mineflayer.createBot);

  const conn1 = new McConnection(
    { host: HOST, port: PORT, username: user1, offlineMode: true, viewDistance: 32 },
    factory,
  );
  let conn2 = null;

  try {
    // ---- 2. 真实 McConnection 连入 ----
    const tConnect = Date.now();
    await conn1.connect();
    const connectMs = Date.now() - tConnect;
    if (conn1.state === 'connected' && conn1.bot !== null) {
      pass('McConnection 连入真实服务器', `${HOST}:${PORT} as ${user1} (${connectMs}ms)`);
    } else {
      fail('McConnection 连入真实服务器', `state=${conn1.state}`);
      return;
    }

    const rawBot1 = conn1.bot;
    const chunkOk = await waitForChunk(rawBot1, remBudget(15_000));
    if (!chunkOk) {
      fail('等待区块加载', '15 秒内或预算内脚下读不到方块');
      return;
    }
    pass('区块加载就绪');

    const vitals = conn1.vitals();
    if (vitals.position !== null && Number.isFinite(vitals.position.x)) {
      pass(
        'vitals() 返回真实坐标与体征',
        `(${vitals.position.x.toFixed(1)}, ${vitals.position.y.toFixed(1)}, ${vitals.position.z.toFixed(1)}) HP=${vitals.health} Food=${vitals.food}`,
      );
    } else {
      fail('vitals() 返回真实坐标与体征', JSON.stringify(vitals));
    }

    // 检查 pathfinder 保守 Movements 生效
    const pfMovements = rawBot1.pathfinder?.movements;
    const scafoldingCount = Array.isArray(pfMovements?.scafoldingBlocks) ? pfMovements.scafoldingBlocks.length : -1;
    if (
      pfMovements &&
      pfMovements.canDig === false &&
      pfMovements.allow1by1towers === false &&
      pfMovements.allowParkour === false &&
      scafoldingCount === 0 &&
      pfMovements.canOpenDoors === false &&
      pfMovements.maxDropDown === 2 &&
      pfMovements.infiniteLiquidDropdownDistance === false &&
      rawBot1.pathfinder?.LOSWhenPlacingBlocks === false
    ) {
      pass(
        'pathfinder 保守 Movements 已配置',
        'canDig=false, allow1by1towers=false, allowParkour=false, scafoldingBlocks=[], maxDropDown=2, LOSWhenPlacingBlocks=false',
      );
    } else {
      fail('pathfinder 保守 Movements 已配置', JSON.stringify({
        hasPf: Boolean(rawBot1.pathfinder),
        canDig: pfMovements?.canDig,
        allow1by1towers: pfMovements?.allow1by1towers,
        allowParkour: pfMovements?.allowParkour,
        scafoldingBlocks: pfMovements?.scafoldingBlocks,
        canOpenDoors: pfMovements?.canOpenDoors,
        maxDropDown: pfMovements?.maxDropDown,
        infiniteLiquidDropdownDistance: pfMovements?.infiniteLiquidDropdownDistance,
        LOSWhenPlacingBlocks: rawBot1.pathfinder?.LOSWhenPlacingBlocks,
      }));
    }

    // ---- 3. 实服感知：observe() 必须排除自身 ----
    const observed1 = await conn1.observe();
    const selfIdStr = String(rawBot1.entity?.id ?? '');
    const selfLeaked = observed1.some(
      (e) => e.handle === selfIdStr || e.displayName === user1,
    );
    if (!selfLeaked) {
      pass('McConnection.observe() 排除自身', `看到 ${observed1.length} 个其他实体`);
    } else {
      fail('McConnection.observe() 排除自身', `结果中出现自身 (${user1} / ${selfIdStr})`);
    }

    // ---- 4. adaptMineflayerBot + toVec3 ----
    const adaptedBot1 = adaptMineflayerBot(rawBot1);
    const rawPos1 = getBotPos(rawBot1);
    if (rawPos1 === null) {
      fail('读取 bot1 实体坐标', 'bot1.entity.position 为空');
      return;
    }
    const feet = rawPos1.floored();
    const belowPos = { x: feet.x, y: feet.y - 1, z: feet.z };

    const vec = toVec3(adaptedBot1, belowPos);
    if (
      vec.x === belowPos.x &&
      vec.y === belowPos.y &&
      vec.z === belowPos.z &&
      typeof vec.minus === 'function'
    ) {
      pass('toVec3() 产出真 Vec3 实例', `(${vec.x},${vec.y},${vec.z})`);
    } else {
      fail('toVec3() 产出真 Vec3 实例', `x=${vec.x},y=${vec.y},z=${vec.z}, hasMinus=${typeof vec.minus}`);
    }

    const adaptedBelow = adaptedBot1.blockAt(belowPos);
    if (adaptedBelow !== null && typeof adaptedBelow.position?.minus === 'function') {
      pass('adaptMineflayerBot.blockAt() 返回真实 Block', `${adaptedBelow.name}`);
    } else {
      fail('adaptMineflayerBot.blockAt() 返回真实 Block', `got=${String(adaptedBelow?.name)}`);
    }

    // ---- 5. canMoveTo & navigateTo (激活 Cerebellum v2 规划与执行后端) ----
    const liveCereStack = createCerebellumStack();
    const liveCereBackend = createDefaultCerebellumMovementBackend({ stack: liveCereStack });
    const primCtx = (remainingMs = 15_000) => ({
      checkAlive: () =>
        conn1.state === 'connected' && rawBot1.entity !== null && rawBot1.entity !== undefined
          ? { ok: true }
          : { ok: false, reason: 'disconnected' },
      remainingMs,
      now: Date.now(),
      cerebellumBackend: liveCereBackend,
    });

    const farMoveCheck = await canMoveTo(adaptedBot1, 16)(
      { x: feet.x + 80, y: feet.y, z: feet.z + 80 },
      primCtx(remBudget(3000)),
    );
    if (farMoveCheck.outcome === 'failure') {
      pass('canMoveTo() 拒绝超距目标', farMoveCheck.reason);
    } else {
      fail('canMoveTo() 拒绝超距目标', JSON.stringify(farMoveCheck));
    }

    const moveCandidates = findNearbyReachablePositions(adaptedBot1, 6);
    if (moveCandidates.length === 0) {
      fail('寻找附近可达格', '周围 2-6 格内未找到可站立空气格');
    } else {
      const canRes = await canMoveTo(adaptedBot1, 32)(
        moveCandidates[0],
        primCtx(remBudget(3000)),
      );
      if (canRes.outcome === 'success' && canRes.output?.reachable === true) {
        pass(
          'canMoveTo() 判定附近目标可达',
          `(${moveCandidates[0].x},${moveCandidates[0].y},${moveCandidates[0].z})`,
        );
      } else {
        fail('canMoveTo() 判定附近目标可达', JSON.stringify(canRes));
      }

      let navPassed = false;
      let lastNavDetail = '';
      const navDeadline = Date.now() + remBudget(20_000);
      for (const candidate of moveCandidates) {
        const rem = navDeadline - Date.now();
        const stepTimeout = Math.min(rem, remBudget(8_000));
        if (stepTimeout < 500) break;
        const posBeforeNav = getBotPos(rawBot1)?.clone() ?? null;
        if (posBeforeNav === null) {
          lastNavDetail = 'bot1 entity.position 为空';
          break;
        }
        const navRes = await navigateTo(adaptedBot1)(
          {
            position: { x: candidate.x + 0.5, y: candidate.y, z: candidate.z + 0.5 },
            tolerance: 1.5,
            timeoutMs: stepTimeout,
          },
          primCtx(remBudget(Math.min(10_000, stepTimeout + 500))),
        );
        const posAfterNav = getBotPos(rawBot1);
        const navMoved = posAfterNav !== null ? posBeforeNav.distanceTo(posAfterNav) : 0;
        if (
          navRes.outcome === 'success' &&
          navRes.output?.reached === true &&
          navRes.output?.cerebellum === true &&
          navMoved > 0.1
        ) {
          pass(
            'navigateTo() 真实寻路到达目标',
            `目标 (${candidate.x},${candidate.y},${candidate.z})，移动 ${navMoved.toFixed(2)} 格，剩余 ${navRes.output.finalDistance} 格`,
          );
          navPassed = true;
          break;
        }
        lastNavDetail = `(${candidate.x},${candidate.y},${candidate.z}) ${navRes.outcome}: ${navRes.reason ?? ''} (moved=${navMoved.toFixed(2)}, cere=${String(navRes.output?.cerebellum)})`;
      }
      if (!navPassed) {
        fail('navigateTo() 真实寻路到达目标', `尝试 ${moveCandidates.length} 个候选均未到达，最后一次：${lastNavDetail}`);
      }
    }

    // ---- 6. digBlock 真实挖掘 + 对空气如实失败 ----
    const digCandidate = findDiggableBlock(adaptedBot1);
    if (digCandidate === null) {
      fail('寻找可挖方块', '手够得到范围内未找到可挖方块');
    } else {
      const { pos: digPos, blk: digTargetBlk } = digCandidate;
      const beforeName = digTargetBlk.name;

      const canDigRes = await canDigBlock(adaptedBot1)({ digPos }, primCtx(remBudget(5000)));
      if (canDigRes.outcome === 'success') {
        pass('canDigBlock() 确认目标可挖', `${beforeName} @ ${digPos.x},${digPos.y},${digPos.z}`);
      } else {
        fail('canDigBlock() 确认目标可挖', JSON.stringify(canDigRes));
      }

      const digRaceMs = remBudget(25_000);
      if (digRaceMs < 500) {
        fail('digBlock() 真实挖掉方块', '脚本时间预算耗尽');
        return;
      }
      const tDig = Date.now();
      let digTimer;
      const digRes = await Promise.race([
        digBlock(adaptedBot1)({ digPos }, primCtx(remBudget(Math.min(20_000, digRaceMs)))),
        new Promise((r) => {
          digTimer = setTimeout(
            () => r({ outcome: 'HUNG', reason: `${digRaceMs}ms 未返回` }),
            digRaceMs,
          );
        }),
      ]).finally(() => {
        if (digTimer !== undefined) clearTimeout(digTimer);
      });
      if (digRes.outcome === 'HUNG') {
        await Promise.resolve(rawBot1.stopDigging?.()).catch(() => {});
        await sleep(150);
        fail('digBlock() 真实挖掉方块', `HUNG: ${digRes.reason ?? ''}`);
        return;
      }
      const digMs = Date.now() - tDig;

      if (digRes.outcome === 'success') {
        await sleep(Math.min(300, Math.max(50, remBudget(300))));
        const afterBlk = adaptedBot1.blockAt(digPos);
        if (afterBlk !== null && afterBlk.name !== beforeName) {
          pass('digBlock() 真实挖掉方块', `${beforeName} -> ${afterBlk.name} (${digMs}ms)`);
        } else {
          fail('digBlock() 真实挖掉方块', `挖完后仍是 ${afterBlk?.name ?? 'null'}`);
        }

        // 同一空气格再次挖掘必须诚实返回 failure
        const airBudget = remBudget(5000);
        if (airBudget < 200) {
          fail('digBlock() 对空气如实失败', '脚本时间预算耗尽');
        } else {
          const airRes = await digBlock(adaptedBot1)({ digPos }, primCtx(airBudget));
          if (airRes.outcome === 'failure' && /空气/.test(String(airRes.reason))) {
            pass('digBlock() 对空气如实失败', airRes.reason);
          } else {
            fail('digBlock() 对空气如实失败', JSON.stringify(airRes));
          }
        }
      } else {
        fail('digBlock() 真实挖掉方块', `${digRes.outcome}: ${digRes.reason ?? ''}`);
      }
    }

    // ---- 7. 双真实 bot：observe 看到彼此 + followEntity 追随 ----
    conn2 = new McConnection(
      { host: HOST, port: PORT, username: user2, offlineMode: true, viewDistance: 32 },
      factory,
    );
    await conn2.connect();
    const rawBot2 = conn2.bot;
    const chunk2Ok = await waitForChunk(rawBot2, remBudget(15_000));
    if (!chunk2Ok) {
      fail('目标 bot2 连入并加载区块', '15 秒内或预算内未加载区块');
      return;
    }
    pass('目标 bot2 连入并加载区块', user2);

    // 让 bot2 走开给 followEntity 留出明显位移空间（至少 > 3.0 格）
    const refPos1 = getBotPos(rawBot1)?.clone() ?? null;
    if (refPos1 === null) {
      fail('双 bot 布景分离', 'bot1 entity.position 为空');
      return;
    }
    const walkBudgetMs = remBudget(10_000);
    const sepDist =
      walkBudgetMs >= 300 ? await walkAway(rawBot2, refPos1, 5, walkBudgetMs) : 0;
    rawBot2.clearControlStates();
    await sleep(Math.min(350, remBudget(350)));
    const sepOk = sepDist > 3.0;
    if (sepOk) {
      pass('双 bot 布景分离', `相距 ${sepDist.toFixed(2)} 格`);
    } else {
      fail('双 bot 布景分离', `相距仅 ${sepDist.toFixed(2)} 格（<= 3.0 格）`);
    }

    // 确认 conn1.observe() 看到 bot2 为 player 且仍不含自身
    const obsWithBot2 = await conn1.observe();
    const sawBot2 = obsWithBot2.find((e) => e.displayName === user2 && e.category === 'player');
    const stillNoSelf = !obsWithBot2.some((e) => e.displayName === user1 || e.handle === selfIdStr);
    if (sawBot2 !== undefined && stillNoSelf) {
      pass('observe() 看到第二个真实玩家且排除自身', `${sawBot2.displayName} dist=${sawBot2.distance?.toFixed(2)}m`);
    } else {
      fail('observe() 看到第二个真实玩家且排除自身', `sawBot2=${Boolean(sawBot2)}, stillNoSelf=${stillNoSelf}`);
    }

    if (sepOk) {
      const posBeforeFollow = getBotPos(rawBot1)?.clone() ?? null;
      const bot2StartPos = getBotPos(rawBot2)?.clone() ?? null;
      const followTimeoutMs = remBudget(15_000);
      if (posBeforeFollow === null || bot2StartPos === null) {
        fail('followEntity() 真实追上目标玩家', 'bot1 或 bot2 entity.position 为空');
      } else if (followTimeoutMs < 500) {
        fail('followEntity() 真实追上目标玩家', '脚本时间预算耗尽');
      } else {
        const startDist = Math.hypot(
          posBeforeFollow.x - bot2StartPos.x,
          posBeforeFollow.z - bot2StartPos.z,
        );
        if (startDist <= 3.1) {
          fail(
            'followEntity() 真实追上目标玩家',
            `observe 后 2D 水平距仅 ${startDist.toFixed(2)} 格（<= 3.1 格）`,
          );
        } else {
          const tFollow = Date.now();
          const followRes = await followEntity(adaptedBot1, (ref) => {
            if (ref !== user2) return null;
            const p = getBotPos(rawBot2);
            return p ? { position: { x: p.x, y: p.y, z: p.z } } : null;
          })(
            { target: user2, distance: 3, timeoutMs: followTimeoutMs },
            primCtx(remBudget(Math.min(18_000, followTimeoutMs + 1000))),
          );
          const followMs = Date.now() - tFollow;
          const posAfterFollow = getBotPos(rawBot1);
          const bot2EndPos = getBotPos(rawBot2);
          if (posAfterFollow === null || bot2EndPos === null) {
            fail('followEntity() 真实追上目标玩家', 'followEntity 结束后实体坐标为空');
          } else {
            const followMoved = posBeforeFollow.distanceTo(posAfterFollow);
            const followHorizMoved = Math.hypot(
              posAfterFollow.x - posBeforeFollow.x,
              posAfterFollow.z - posBeforeFollow.z,
            );
            const finalDist = Math.hypot(
              posAfterFollow.x - bot2EndPos.x,
              posAfterFollow.z - bot2EndPos.z,
            );
            const distReduction = startDist - finalDist;

            if (
              followRes.outcome === 'success' &&
              followRes.output?.cerebellum === true &&
              followHorizMoved > 0.1
            ) {
              pass(
                'followEntity() 真实追上目标玩家',
                `移动 ${followMoved.toFixed(2)} 格，最终水平距离 ${finalDist.toFixed(2)} 格 (${followMs}ms)`,
              );
            } else if (
              followRes.outcome === 'failure' &&
              followRes.output?.cerebellum === true &&
              followRes.output?.pathTimeout === true &&
              followHorizMoved > 0.5 &&
              distReduction > 0.1
            ) {
              pass(
                'followEntity() 真实向目标移动（地形超时诚实回报）',
                `水平移动 ${followHorizMoved.toFixed(2)} 格，水平缩距 ${distReduction.toFixed(2)} 格，最终水平距离 ${finalDist.toFixed(2)} 格 (${followRes.reason})`,
              );
            } else {
              fail(
                'followEntity() 真实追上目标玩家',
                `outcome=${followRes.outcome}, cere=${String(followRes.output?.cerebellum)}, pathTimeout=${String(followRes.output?.pathTimeout)}, startHoriz=${startDist.toFixed(2)}, finalHoriz=${finalDist.toFixed(2)}, horizMoved=${followHorizMoved.toFixed(2)}, reason=${followRes.reason ?? ''}`,
              );
            }
          }
        }
      }
    }

    if (conn2 !== null) {
      await conn2.disconnect().catch(() => {});
      conn2 = null;
      for (let w = 0; w < 30 && rawBot1.players?.[user2] !== undefined; w += 1) {
        await sleep(50);
      }
      if (rawBot1.players?.[user2] === undefined) {
        pass('目标 bot2 干净断连', user2);
      } else {
        fail('目标 bot2 干净断连', `players[${user2}] 在 1500ms 后仍未移除`);
      }
    }

    // ---- 8. Cerebellum 实服安全与规划联调（冰面/脚下禁挖、保护区禁拆、深水含水草上浮登岸、3 格沟壑受控搭桥） ----
    try {
      const PASSABLE_OVERLAY_NAMES = new Set([
        'air',
        'cave_air',
        'void_air',
        'water',
        'flowing_water',
        'bubble_column',
        'lava',
        'flowing_lava',
        'seagrass',
        'tall_seagrass',
        'kelp',
        'kelp_plant',
        'short_grass',
        'tall_grass',
        'fern',
      ]);
      const makeOverlayBlock = (name, pos) => ({
        name,
        position: { x: pos.x, y: pos.y, z: pos.z },
        boundingBox: PASSABLE_OVERLAY_NAMES.has(name) ? 'empty' : 'block',
        diggable: !NON_DIGGABLE.has(name),
        ...(name === 'water'
          ? { getProperties: () => ({ level: 0 }) }
          : name === 'flowing_water'
            ? { getProperties: () => ({ level: 1 }) }
            : {}),
      });
      const makeLiveOverlayBot = (
        baseBot,
        {
          posOverride = null,
          inWater = false,
          oxygenLevel = 20,
          blocksMap = new Map(),
          items = [],
          fallbackBlock = 'air',
          entities = {},
          health = 20,
          food = 20,
        } = {},
      ) => {
        const curPos = posOverride ? { ...posOverride } : {
          x: baseBot.entity.position.x,
          y: baseBot.entity.position.y,
          z: baseBot.entity.position.z,
        };
        const invItems = items.map((it) => ({ ...it }));
        return {
          entity: {
            position: curPos,
            yaw: 0,
            pitch: 0,
            isInWater: inWater,
            onGround: !inWater,
          },
          entities,
          heldItem: null,
          registry: baseBot.registry,
          game: baseBot.game,
          isInWater: inWater,
          oxygenLevel,
          health,
          food,
          inventory: {
            items: () => invItems,
            emptySlotCount: () => Math.max(0, 36 - invItems.length),
          },
          itemByName: (n) => invItems.find((it) => it.name === n) ?? null,
          blockAt: (p) => {
            const bx0 = Math.floor(p.x);
            const by0 = Math.floor(p.y);
            const bz0 = Math.floor(p.z);
            const key = `${bx0},${by0},${bz0}`;
            if (blocksMap.has(key)) {
              return makeOverlayBlock(blocksMap.get(key), { x: bx0, y: by0, z: bz0 });
            }
            if (fallbackBlock !== null) {
              return makeOverlayBlock(fallbackBlock, { x: bx0, y: by0, z: bz0 });
            }
            return baseBot.blockAt(p);
          },
          clearControlStates: () => {},
          setControlState: () => {},
          look: async () => {},
        };
      };

      const adapter = new BlockSemanticsAdapter();
      const zones = new ProtectedZoneRegistry();
      const safety = new DigSafetyEvaluator({ adapter, zones });
      const planner = new AStarPlanner({
        semanticsAdapter: adapter,
        safetyEvaluator: safety,
        zones,
      });

      const NATURAL_FULL_ANCHORS = new Set([
        'stone',
        'cobblestone',
        'dirt',
        'grass_block',
        'podzol',
        'coarse_dirt',
        'rooted_dirt',
        'moss_block',
        'mud',
        'deepslate',
        'andesite',
        'diorite',
        'granite',
        'tuff',
        'sandstone',
        'red_sandstone',
        'terracotta',
        'clay',
        'sand',
        'red_sand',
        'gravel',
        'snow_block',
        'oak_log',
        'spruce_log',
        'birch_log',
        'dark_oak_log',
        'jungle_log',
        'acacia_log',
        'cherry_log',
        'mangrove_log',
        'oak_leaves',
        'spruce_leaves',
        'birch_leaves',
        'dark_oak_leaves',
        'jungle_leaves',
        'acacia_leaves',
        'cherry_leaves',
        'mangrove_leaves',
      ]);
      const isDryPassableHeadspace = (pos) => {
        const blk = adaptedBot1.blockAt(pos);
        return (
          blk !== null &&
          blk.boundingBox === 'empty' &&
          blk.name !== 'cobweb' &&
          !NON_STANDABLE_HAZARDS.has(blk.name) &&
          !isBlockWaterlogged(blk)
        );
      };
      const isEligibleLiveAnchor = (pos) => {
        const blk = adaptedBot1.blockAt(pos);
        if (
          blk === null ||
          !NATURAL_FULL_ANCHORS.has(blk.name) ||
          blk.boundingBox !== 'block' ||
          blk.diggable !== true ||
          isBlockWaterlogged(blk)
        ) {
          return null;
        }
        if (
          !isDryPassableHeadspace({ x: pos.x, y: pos.y + 1, z: pos.z }) ||
          !isDryPassableHeadspace({ x: pos.x, y: pos.y + 2, z: pos.z })
        ) {
          return null;
        }
        return blk;
      };
      const findLiveSolidAnchorBlock = () => {
        const cur = getBotPos(rawBot1);
        if (cur === null) {
          return { pos: { x: 0, y: 0, z: 0 }, block: null, directSingleCellGrounded: false };
        }
        const bx0 = Math.floor(cur.x);
        const feetY = Math.floor(cur.y);
        const fracY = cur.y - feetY;
        const fracX = cur.x - Math.floor(cur.x);
        const fracZ = cur.z - Math.floor(cur.z);
        const by0 = fracY > 0.15 ? feetY : Math.floor(cur.y + 1e-5) - 1;
        const bz0 = Math.floor(cur.z);
        const directPos = { x: bx0, y: by0, z: bz0 };
        const directBlk = isEligibleLiveAnchor(directPos);
        if (directBlk !== null) {
          const directSingleCellGrounded =
            rawBot1.entity?.onGround === true &&
            !rawBot1.entity?.isInWater &&
            fracY <= 0.15 &&
            fracX > 0.301 &&
            fracX < 0.699 &&
            fracZ > 0.301 &&
            fracZ < 0.699;
          return { pos: directPos, block: directBlk, directSingleCellGrounded };
        }
        const candidates = [];
        for (let dx = -6; dx <= 6; dx += 1) {
          for (let dz = -6; dz <= 6; dz += 1) {
            for (let dy = -4; dy <= 3; dy += 1) {
              const p = { x: bx0 + dx, y: by0 + dy, z: bz0 + dz };
              const blk = isEligibleLiveAnchor(p);
              if (blk !== null) {
                candidates.push({
                  pos: p,
                  block: blk,
                  directSingleCellGrounded: false,
                  dist: Math.hypot(dx, dy, dz),
                });
              }
            }
          }
        }
        candidates.sort((a, b) => a.dist - b.dist);
        return candidates[0] ?? { pos: directPos, block: null, directSingleCellGrounded: false };
      };

      const anchor = findLiveSolidAnchorBlock();
      const supportPos = anchor.pos;
      const realSupportBlk = anchor.block;
      const realSupportSolid = realSupportBlk !== null;
      const solePos = { x: supportPos.x + 0.5, y: supportPos.y + 1, z: supportPos.z + 0.5 };
      const directAdaptedDec = anchor.directSingleCellGrounded
        ? liveCereStack.safetyEvaluator.checkCanDig(adaptedBot1, supportPos, {
            mode: 'explicit_dig',
          })
        : null;

      // 8.1 真实服务器方块脚下禁挖 + 跨两格 ±0.3 护栏 + 脆弱冰 ignoreSideWater 对照校验
      const soleFootBot = makeLiveOverlayBot(adaptedBot1, {
        posOverride: solePos,
        blocksMap: new Map(),
        fallbackBlock: null,
      });
      const realSupportDec = safety.checkCanDig(soleFootBot, supportPos, {
        mode: 'explicit_dig',
      });
      const liveSupportGuard = liveCereStack.safetyEvaluator.checkCanDig(soleFootBot, supportPos, {
        mode: 'explicit_dig',
      });

      const straddlePos = {
        x: supportPos.x + 0.85,
        y: supportPos.y + 1,
        z: supportPos.z + 0.5,
      };
      const straddleSafeMap = new Map([
        [`${supportPos.x},${supportPos.y},${supportPos.z}`, 'stone'],
        [`${supportPos.x + 1},${supportPos.y},${supportPos.z}`, 'stone'],
        [`${supportPos.x},${supportPos.y - 1},${supportPos.z}`, 'stone'],
        [`${supportPos.x + 1},${supportPos.y - 1},${supportPos.z}`, 'stone'],
      ]);
      const straddleSafeBot = makeLiveOverlayBot(adaptedBot1, {
        posOverride: straddlePos,
        blocksMap: straddleSafeMap,
        fallbackBlock: 'air',
      });
      const straddleSafeDec = safety.checkCanDig(straddleSafeBot, supportPos, {
        mode: 'explicit_dig',
      });
      const liveStraddleSafeDec = liveCereStack.safetyEvaluator.checkCanDig(
        straddleSafeBot,
        supportPos,
        { mode: 'explicit_dig' },
      );
      const straddleWaterMap = new Map(straddleSafeMap);
      straddleWaterMap.set(`${supportPos.x},${supportPos.y - 1},${supportPos.z}`, 'water');
      const straddleWaterBot = makeLiveOverlayBot(adaptedBot1, {
        posOverride: straddlePos,
        blocksMap: straddleWaterMap,
        fallbackBlock: 'air',
      });
      const straddleWaterDec = safety.checkCanDig(straddleWaterBot, supportPos, {
        mode: 'explicit_dig',
      });
      const liveStraddleWaterDec = liveCereStack.safetyEvaluator.checkCanDig(
        straddleWaterBot,
        supportPos,
        { mode: 'explicit_dig' },
      );

      // iceBot/zoneBot 用 fallbackBlock='air' 隔离合成场景，真实服务器方块脚下禁挖已由 soleFootBot 直接读取 adaptedBot1 验证
      const offFootIcePos = { x: supportPos.x + 3, y: supportPos.y, z: supportPos.z };
      const iceMap = new Map([
        [`${supportPos.x},${supportPos.y},${supportPos.z}`, 'ice'],
        [`${supportPos.x},${supportPos.y - 1},${supportPos.z}`, 'water'],
        [`${offFootIcePos.x},${offFootIcePos.y},${offFootIcePos.z}`, 'ice'],
        [`${offFootIcePos.x},${offFootIcePos.y - 1},${offFootIcePos.z}`, 'water'],
        [`${offFootIcePos.x + 1},${offFootIcePos.y},${offFootIcePos.z}`, 'water'],
        [`${offFootIcePos.x - 1},${offFootIcePos.y},${offFootIcePos.z}`, 'air'],
        [`${offFootIcePos.x},${offFootIcePos.y},${offFootIcePos.z + 1}`, 'air'],
        [`${offFootIcePos.x},${offFootIcePos.y},${offFootIcePos.z - 1}`, 'air'],
        [`${offFootIcePos.x},${offFootIcePos.y + 1},${offFootIcePos.z}`, 'air'],
      ]);
      const iceBot = makeLiveOverlayBot(adaptedBot1, {
        posOverride: solePos,
        blocksMap: iceMap,
        fallbackBlock: 'air',
      });
      const iceFootDec = safety.checkCanDig(iceBot, supportPos, {
        mode: 'water_ice_escape',
        allowFragileIceBreak: true,
      });
      const liveIceFootDec = liveCereStack.safetyEvaluator.checkCanDig(iceBot, supportPos, {
        mode: 'water_ice_escape',
        allowFragileIceBreak: true,
      });
      const icePathDec = safety.checkCanDig(iceBot, offFootIcePos, {
        mode: 'pathing',
        allowFragileIceBreak: false,
      });
      const liveIcePathDec = liveCereStack.safetyEvaluator.checkCanDig(iceBot, offFootIcePos, {
        mode: 'pathing',
        allowFragileIceBreak: false,
      });
      const iceExplicitBlockedDec = safety.checkCanDig(iceBot, offFootIcePos, {
        mode: 'explicit_dig',
      });
      const liveIceExplicitBlockedDec = liveCereStack.safetyEvaluator.checkCanDig(
        iceBot,
        offFootIcePos,
        { mode: 'explicit_dig' },
      );
      const iceEscapeAllowedDec = safety.checkCanDig(iceBot, offFootIcePos, {
        mode: 'water_ice_escape',
        allowFragileIceBreak: true,
      });
      const liveIceEscapeAllowedDec = liveCereStack.safetyEvaluator.checkCanDig(
        iceBot,
        offFootIcePos,
        { mode: 'water_ice_escape', allowFragileIceBreak: true },
      );
      if (
        realSupportSolid &&
        !realSupportDec.allowed &&
        realSupportDec.reason === 'footing_support' &&
        !liveSupportGuard.allowed &&
        liveSupportGuard.reason === 'footing_support' &&
        (directAdaptedDec === null ||
          (!directAdaptedDec.allowed && directAdaptedDec.reason === 'footing_support')) &&
        straddleSafeDec.allowed &&
        liveStraddleSafeDec.allowed &&
        !straddleWaterDec.allowed &&
        straddleWaterDec.reason === 'footing_support' &&
        !liveStraddleWaterDec.allowed &&
        liveStraddleWaterDec.reason === 'footing_support' &&
        !iceFootDec.allowed &&
        iceFootDec.reason === 'footing_support' &&
        !liveIceFootDec.allowed &&
        liveIceFootDec.reason === 'footing_support' &&
        !icePathDec.allowed &&
        icePathDec.reason === 'fragile_ice_path' &&
        !liveIcePathDec.allowed &&
        liveIcePathDec.reason === 'fragile_ice_path' &&
        !iceExplicitBlockedDec.allowed &&
        iceExplicitBlockedDec.reason === 'adjacent_fluid' &&
        !liveIceExplicitBlockedDec.allowed &&
        liveIceExplicitBlockedDec.reason === 'adjacent_fluid' &&
        iceEscapeAllowedDec.allowed &&
        liveIceEscapeAllowedDec.allowed
      ) {
        pass(
          '实服脚下支撑与冰面禁挖校验',
          `realSolid=${realSupportSolid}(${realSupportBlk?.name}:${realSupportDec.reason}, direct=${directAdaptedDec?.reason ?? 'n/a'}, straddle=${straddleSafeDec.allowed}/${straddleWaterDec.reason}, iceSide=${iceExplicitBlockedDec.reason}->${iceEscapeAllowedDec.allowed})`,
        );
      } else {
        fail(
          '实服脚下支撑与冰面禁挖校验',
          JSON.stringify({
            realSupportSolid,
            realSupportName: realSupportBlk?.name ?? null,
            directAdaptedDec,
            realSupportDec,
            liveSupportGuard,
            straddleSafeDec,
            liveStraddleSafeDec,
            straddleWaterDec,
            liveStraddleWaterDec,
            iceFootDec,
            liveIceFootDec,
            icePathDec,
            liveIcePathDec,
            iceExplicitBlockedDec,
            liveIceExplicitBlockedDec,
            iceEscapeAllowedDec,
            liveIceEscapeAllowedDec,
          }),
        );
      }

      // 8.2 保护区内禁拆与 removeZone 解封校验（同时覆盖局部 Safety 与 liveCereStack.zones）
      const zoneTarget = { x: supportPos.x + 2, y: supportPos.y + 1, z: supportPos.z + 2 };
      const zoneMap = new Map([
        [`${zoneTarget.x},${zoneTarget.y},${zoneTarget.z}`, 'stone'],
        [`${zoneTarget.x},${zoneTarget.y - 1},${zoneTarget.z}`, 'stone'],
        [`${zoneTarget.x + 1},${zoneTarget.y},${zoneTarget.z}`, 'air'],
        [`${zoneTarget.x - 1},${zoneTarget.y},${zoneTarget.z}`, 'air'],
        [`${zoneTarget.x},${zoneTarget.y},${zoneTarget.z + 1}`, 'air'],
        [`${zoneTarget.x},${zoneTarget.y},${zoneTarget.z - 1}`, 'air'],
        [`${zoneTarget.x},${zoneTarget.y + 1},${zoneTarget.z}`, 'air'],
      ]);
      const zoneBot = makeLiveOverlayBot(adaptedBot1, {
        posOverride: solePos,
        blocksMap: zoneMap,
        fallbackBlock: 'air',
      });
      const regZone = zones.registerZone({
        id: 'live_e2e_shelter_zone',
        kind: 'shelter',
        label: 'temp_shelter_hut',
        min: { x: zoneTarget.x - 1, y: zoneTarget.y - 1, z: zoneTarget.z - 1 },
        max: { x: zoneTarget.x + 1, y: zoneTarget.y + 2, z: zoneTarget.z + 1 },
      });
      const stackZone = liveCereStack.zones.registerZone({
        id: 'live_e2e_stack_shelter_zone',
        kind: 'shelter',
        label: 'temp_stack_shelter_hut',
        min: { x: zoneTarget.x - 1, y: zoneTarget.y - 1, z: zoneTarget.z - 1 },
        max: { x: zoneTarget.x + 1, y: zoneTarget.y + 2, z: zoneTarget.z + 1 },
      });
      let zoneBlockedDec;
      let removed = false;
      let zoneFreedDec;
      let stackZoneBlockedDec;
      let stackRemoved = false;
      let stackZoneFreedDec;
      try {
        zoneBlockedDec = safety.checkCanDig(zoneBot, zoneTarget, {
          mode: 'explicit_dig',
          selfPosition: solePos,
        });
        removed = zones.removeZone(regZone.id);
        zoneFreedDec = safety.checkCanDig(zoneBot, zoneTarget, {
          mode: 'explicit_dig',
          selfPosition: solePos,
        });

        stackZoneBlockedDec = liveCereStack.safetyEvaluator.checkCanDig(zoneBot, zoneTarget, {
          mode: 'explicit_dig',
          selfPosition: solePos,
        });
        stackRemoved = liveCereStack.zones.removeZone(stackZone.id);
        stackZoneFreedDec = liveCereStack.safetyEvaluator.checkCanDig(zoneBot, zoneTarget, {
          mode: 'explicit_dig',
          selfPosition: solePos,
        });
      } finally {
        zones.removeZone(regZone.id);
        liveCereStack.zones.removeZone(stackZone.id);
      }
      if (
        !zoneBlockedDec.allowed &&
        zoneBlockedDec.reason === 'protected_zone' &&
        removed &&
        zoneFreedDec.allowed &&
        !stackZoneBlockedDec.allowed &&
        stackZoneBlockedDec.reason === 'protected_zone' &&
        stackRemoved &&
        stackZoneFreedDec.allowed
      ) {
        pass(
          '保护区内禁拆与 removeZone 解封校验',
          `blocked=${zoneBlockedDec.reason}, freed=${zoneFreedDec.allowed}, stackFreed=${stackZoneFreedDec.allowed}`,
        );
      } else {
        fail(
          '保护区内禁拆与 removeZone 解封校验',
          JSON.stringify({
            zoneBlockedDec,
            removed,
            zoneFreedDec,
            stackZoneBlockedDec,
            stackRemoved,
            stackZoneFreedDec,
          }),
        );
      }

      // 8.3 深水（含水草）防误判深坑 + 上浮登岸规划（合成覆盖层规划校验：1 格宽全水草水渠封锁旁路）
      const bx = Math.floor(solePos.x);
      const by = Math.floor(solePos.y);
      const bz = Math.floor(solePos.z);
      const waterMap = new Map();
      for (let dx = -1; dx <= 6; dx += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const wx = bx + dx;
          const wz = bz + dz;
          const isWall = dx < 0 || dx > 5 || dz !== 0;
          if (isWall) {
            for (let dy = -3; dy <= 4; dy += 1) {
              waterMap.set(`${wx},${by + dy},${wz}`, 'bedrock');
            }
            continue;
          }
          waterMap.set(`${wx},${by - 3},${wz}`, 'stone');
          waterMap.set(`${wx},${by + 4},${wz}`, 'bedrock');
          if (dx <= 2) {
            waterMap.set(`${wx},${by - 2},${wz}`, 'water');
            waterMap.set(`${wx},${by - 1},${wz}`, 'water');
            waterMap.set(`${wx},${by},${wz}`, 'water');
            waterMap.set(`${wx},${by + 1},${wz}`, 'air');
            waterMap.set(`${wx},${by + 2},${wz}`, 'air');
            waterMap.set(`${wx},${by + 3},${wz}`, 'air');
          } else {
            waterMap.set(`${wx},${by - 2},${wz}`, 'stone');
            waterMap.set(`${wx},${by - 1},${wz}`, 'stone');
            waterMap.set(`${wx},${by},${wz}`, 'stone');
            waterMap.set(`${wx},${by + 1},${wz}`, 'air');
            waterMap.set(`${wx},${by + 2},${wz}`, 'air');
            waterMap.set(`${wx},${by + 3},${wz}`, 'air');
          }
        }
      }
      waterMap.set(`${bx},${by - 1},${bz}`, 'seagrass');
      waterMap.set(`${bx + 1},${by - 1},${bz}`, 'kelp');
      waterMap.set(`${bx + 2},${by - 1},${bz}`, 'kelp_plant');
      waterMap.set(`${bx},${by},${bz}`, 'tall_seagrass');
      waterMap.set(`${bx + 1},${by},${bz}`, 'kelp_plant');
      waterMap.set(`${bx + 2},${by},${bz}`, 'kelp');

      const waterStart = { x: bx + 0.5, y: by - 1, z: bz + 0.5 };
      const waterBot = makeLiveOverlayBot(adaptedBot1, {
        posOverride: waterStart,
        inWater: true,
        oxygenLevel: 6,
        blocksMap: waterMap,
        fallbackBlock: 'bedrock',
      });
      const stubPitHooks = {
        checkDigAllowed: () => ({ ok: false, reason: 'denied', detail: 'live-e2e-stub' }),
        checkPlaceAllowed: () => ({ ok: false, reason: 'denied', detail: 'live-e2e-stub' }),
      };
      const hazards = detectEnvironmentHazards(waterBot);
      const trappedInWater = isTrappedInPit(waterBot, waterStart);
      const escWaterRes = await escapePit(waterBot, stubPitHooks)({}, primCtx(remBudget(2000)));
      const waterGoal = {
        kind: 'near',
        x: bx + 4.5,
        y: by + 1,
        z: bz + 0.5,
        tolerance: 1.5,
        verticalTolerance: 1.0,
        requireDryLand: true,
      };
      const waterPlanOpts = {
        allowDig: false,
        allowPlace: false,
        timeoutMs: Math.max(100, remBudget(2500)),
      };
      const waterPlan = planner.plan(waterBot, waterStart, waterGoal, waterPlanOpts);
      const stackWaterPlan = liveCereStack.planner.plan(
        waterBot,
        waterStart,
        waterGoal,
        waterPlanOpts,
      );
      const verifyWaterPlan = (plan) => {
        const hitTallSeagrass = plan.moves.some(
          (m) => m.kind === 'water_pillar_up' && m.to.x === bx && m.to.y === by && m.to.z === bz,
        );
        const hitKelpPlant = plan.moves.some(
          (m) => m.to.x === bx + 1 && m.to.y === by && m.to.z === bz,
        );
        const hitKelp = plan.moves.some(
          (m) => m.to.x === bx + 2 && m.to.y === by && m.to.z === bz,
        );
        const hitExitAscend = plan.moves.some(
          (m) =>
            m.kind === 'water_exit_ascend' &&
            m.from.x === bx + 2 &&
            m.from.y === by &&
            m.to.x === bx + 3 &&
            m.to.y === by + 1,
        );
        const noSubmergedBypass = !plan.moves.some((m) => m.to.y === by - 1);
        const lastStep = plan.moves[plan.moves.length - 1];
        return (
          plan.status === 'success' &&
          hitTallSeagrass &&
          hitKelpPlant &&
          hitKelp &&
          hitExitAscend &&
          noSubmergedBypass &&
          lastStep !== undefined &&
          lastStep.to.y >= by + 1 &&
          lastStep.to.x >= bx + 3
        );
      };
      const lastWaterStep = waterPlan.moves[waterPlan.moves.length - 1];
      if (
        hazards.drowning !== null &&
        trappedInWater === false &&
        escWaterRes.outcome === 'failure' &&
        escWaterRes.reason === 'in_water_not_pit' &&
        verifyWaterPlan(waterPlan) &&
        verifyWaterPlan(stackWaterPlan)
      ) {
        pass(
          '深水含水草识水不上勾 pit-escape 且规划登岸路径（合成覆盖层规划校验）',
          `moves=${waterPlan.moves.length}/${stackWaterPlan.moves.length}, landTo=(${lastWaterStep.to.x},${lastWaterStep.to.y},${lastWaterStep.to.z})`,
        );
      } else {
        fail(
          '深水含水草识水不上勾 pit-escape 且规划登岸路径（合成覆盖层规划校验）',
          JSON.stringify({
            hazards: Boolean(hazards.drowning),
            trappedInWater,
            escWaterRes,
            waterPlan,
            stackWaterPlan,
          }),
        );
      }

      // 8.4 3 格沟壑：无建材禁跳深谷，有廉价建材受控搭桥通过（合成覆盖层规划校验）
      const chasmMap = new Map();
      for (let dx = -2; dx <= 7; dx += 1) {
        for (let dz = -2; dz <= 2; dz += 1) {
          const cx = bx + dx;
          const cz = bz + dz;
          const isWall = dx === -2 || dx === 7 || dz === -2 || dz === 2;
          if (isWall) {
            for (let dy = -5; dy <= 4; dy += 1) {
              chasmMap.set(`${cx},${by + dy},${cz}`, 'bedrock');
            }
            continue;
          }
          for (let dy = -4; dy <= 2; dy += 1) {
            chasmMap.set(`${cx},${by + dy},${cz}`, 'air');
          }
          chasmMap.set(`${cx},${by + 3},${cz}`, 'bedrock');
          chasmMap.set(`${cx},${by + 4},${cz}`, 'bedrock');
          chasmMap.set(`${cx},${by - 5},${cz}`, 'stone');
          if (dx <= 1 || dx >= 5) {
            chasmMap.set(`${cx},${by - 1},${cz}`, 'stone');
          }
        }
      }
      const chasmStart = { x: bx + 0.5, y: by, z: bz + 0.5 };
      const chasmGoal = {
        kind: 'near',
        x: bx + 5.5,
        y: by,
        z: bz + 0.5,
        tolerance: 0.8,
        verticalTolerance: 1.0,
        requireDryLand: true,
      };
      const chasmNoMatBot = makeLiveOverlayBot(adaptedBot1, {
        posOverride: chasmStart,
        blocksMap: chasmMap,
        items: [],
        fallbackBlock: 'bedrock',
      });
      const chasmMatBot = makeLiveOverlayBot(adaptedBot1, {
        posOverride: chasmStart,
        blocksMap: chasmMap,
        items: [{ name: 'cobblestone', count: 16 }],
        fallbackBlock: 'bedrock',
      });
      const chasmOpts = {
        allowDig: false,
        allowPlace: true,
        maxDropDown: 2,
        timeoutMs: Math.max(100, remBudget(2500)),
      };
      const noMatPlan = planner.plan(chasmNoMatBot, chasmStart, chasmGoal, chasmOpts);
      const withMatPlan = planner.plan(chasmMatBot, chasmStart, chasmGoal, chasmOpts);
      const stackNoMatPlan = liveCereStack.planner.plan(chasmNoMatBot, chasmStart, chasmGoal, chasmOpts);
      const stackWithMatPlan = liveCereStack.planner.plan(chasmMatBot, chasmStart, chasmGoal, chasmOpts);
      const countBridges = (plan) =>
        plan.moves.filter(
          (m) => m.kind === 'bridge' && m.blockOps.some((op) => op.kind === 'place'),
        ).length;
      const bridgePlaces = countBridges(withMatPlan);
      const stackBridgePlaces = countBridges(stackWithMatPlan);
      if (
        noMatPlan.status === 'no_path' &&
        withMatPlan.status === 'success' &&
        bridgePlaces === 3 &&
        stackNoMatPlan.status === 'no_path' &&
        stackWithMatPlan.status === 'success' &&
        stackBridgePlaces === 3
      ) {
        pass(
          '3 格沟壑无建材拒跳、有建材受控搭桥规划',
          `noMat=${noMatPlan.status}/${stackNoMatPlan.status}, withMat=${withMatPlan.status}/${stackWithMatPlan.status}, bridgeOps=${bridgePlaces}/${stackBridgePlaces}`,
        );
      } else {
        fail(
          '3 格沟壑无建材禁跳、有建材受控搭桥规划',
          JSON.stringify({
            noMatStatus: noMatPlan.status,
            stackNoMatStatus: stackNoMatPlan.status,
            withMatStatus: withMatPlan.status,
            stackWithMatStatus: stackWithMatPlan.status,
            bridgePlaces,
            stackBridgePlaces,
          }),
        );
      }
    } catch (err) {
      fail('Section 8 Cerebellum 实服安全与规划验证', err instanceof Error ? err.message : String(err));
    }
  } finally {
    if (conn2 !== null) {
      await conn2.disconnect().catch(() => {});
    }
    await conn1.disconnect().catch(() => {});
    await sleep(400);
  }

  console.log('');
  if (failures > 0) {
    console.error(`L2 实服联调失败：${failures} / ${checks} 项`);
    process.exit(1);
  }
  console.log(`L2 实服联调通过：${checks} 项`);
  process.exit(0);
}

await main().catch((err) => {
  console.error('L2 联调脚本异常终止：', err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
