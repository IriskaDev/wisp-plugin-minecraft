/**
 * MC31 独立世界感知模块（WorldPerception v1 + 分世界模糊地貌记忆）专项离线测试。
 *
 * 覆盖 7 大验收点：
 *   1. 本体感知（干地/浅水/深水/潜水氧气/熔岩/光照/朝向/群系 + 无 /20 与 raw snake_case + 最小 mock 优雅降级）；
 *   2. 近场 3D 几何（头顶净空、水岸/深坑/陡壁边界、火把/人工路标、12 格带方位资源与诚实半径上限）；
 *   3. 宏观地貌露天模式（西侧橡木林与山岩、中间沙滩、东侧深海 + 严格反透视：埋藏矿脉绝不泄露）；
 *   4. 宏观地貌空腔模式（密闭地下矿洞：通道/暴露铁矿/天光出口 + 严格反透视：隔墙 1 格隐藏矿绝不泄露）；
 *   5. 实体优先级分桶与契约（10 条鱼不挤占玩家/僵尸/牛 + 方位 + 显式大 radius 不被 32 格卡死 + radius:1 不截断 #lastObserved）；
 *   6. 分世界模糊地貌记忆（WorldLedger `regions/<fp10>/...` + 短期足迹：`<=240` 码点、WorldNotesStore 跨重启恢复、fp10 隔离、非实时标注与 `t` vs `t+1500ms` 字节级一致）；
 *   7. 回归修复（`formatMcOutcomeReason` 剥离 `Behavior aborted:` 堆栈、`maybeEmitEmptyKit` 第 2 次不再说“刚落脚”、`scout` 回报 `biomesSeen` 与 `landmarksFound`）；
 *   8. 实测防误导与定向远征修复（水中不报水域岸边/水域地标、水中入场点显式标(水中)、深海过滤浅水、`biome.id` registry 回退解析、`scout` 定向单调远征找陆）；
 *   9. 实服伴随缺陷回归（`collect_drops` `no_path` 报 `unreachable` 与正确叙事、`gather` 别名 `target:"tree"` + `mine_visible_block` `targetKind:"log"` 找木、白天露天沙坑光照读取）。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileSchema, validateValue } from '@wisp/plugin-api';
import {
  BEHAVIOR_API_REFERENCE,
  BehaviorScriptStore,
  CharacterRuntime,
  MC_PLAYBOOK_PROVIDER,
  MC_TOOL_NAMES,
  McConnection,
  PerEntityHaltBarrier,
  WorkerScriptRunner,
  WorldLedger,
  computeWorldFingerprint,
  createMcTools,
  inspectVisibleBlocks,
  loadBuiltinBehaviors,
  makeMineflayerFactory,
} from '../dist/index.js';
import { ShortTermTrail, formatShortTermTrailViewLine } from '../dist/perception/short-term-trail.js';
import {
  classifySoundEvent,
  extractDamageTypesFromRegistryPacket,
  NonVerbalSignalTracker,
  parseSystemAlertMessage,
  RecentDynamicEventsBuffer,
  resolveMcDamageTypeName,
} from '../dist/perception/dynamic-events.js';
import { MilestoneTracker } from '../dist/runtime/milestone-tracker.js';
import {
  McNarrativeTracker,
  describeObservation,
  formatDamageCauseCn,
  formatMcInventoryFullText,
  formatMcOutcomeReason,
  formatMcVitalsSlotText,
} from '../dist/perception/narrative.js';
import {
  getCapturedDamageTypes,
  recordCapturedDamageTypePacket,
} from '../dist/connection/bot-session.js';
import {
  classifyEntityBucket,
  enrichObservedEntities,
  formatFarEntitiesViewLine,
  formatPrioritizedEntitiesViewText,
  isLikelyUndergroundHiddenEntity,
  summarizeFarEntities,
} from '../dist/perception/entity-awareness.js';
import {
  formatMacroPanoramaCompactLine,
  formatMacroTopographyViewLines,
  sampleMacroTopography,
} from '../dist/perception/macro-topography.js';
import { WorldPerception } from '../dist/perception/world-perception.js';
import {
  detectVisibleBuildings,
  formatVisibleBuildingsViewLine,
} from '../dist/perception/visible-buildings.js';
import { evaluateTickWatchEvents } from '../dist/runtime/action-queue.js';
import {
  buildDirectionalFineView,
  buildNearMinimap,
  createCachedBlockReader,
  formatLocalGeometryViewLine,
  formatLocalSurroundingsViewLine,
  hasBlockExposedFaceLos,
  hasEntityLineOfSight,
  resolveDirectionVector,
  sampleLocalGeometry,
} from '../dist/perception/local-geometry.js';
import { diagnoseIndoorStatus, isPositionEnclosedShelter } from '../dist/primitives/world.js';
import { McReflexChannels } from '../dist/reflex/channels.js';
import { SlotEmitter } from '../dist/perception/slot-emitter.js';
import {
  formatProprioceptionViewLine,
  sampleProprioception,
} from '../dist/perception/proprioception.js';
import {
  classifyBlockOrientation,
  classifyHalfCompareMode,
  isOpaqueVisualOccluder,
  readSignBlockText,
} from '../dist/primitives/block-meta.js';

function keyOf(x, y, z) {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
}

function makeBlock(name, x, y, z, extra = {}) {
  const isPassable =
    name === 'air' ||
    name === 'cave_air' ||
    name === 'water' ||
    name === 'flowing_water' ||
    name === 'lava' ||
    name === 'flowing_lava' ||
    name === 'torch' ||
    name === 'wall_torch' ||
    name === 'kelp' ||
    name === 'seagrass' ||
    name === 'wheat' ||
    name === 'carrots' ||
    name === 'potatoes' ||
    name === 'beetroots' ||
    name === 'sweet_berry_bush' ||
    name === 'nether_wart';
  return {
    name,
    type: name === 'air' ? 0 : 1,
    diggable: name !== 'air' && name !== 'water' && name !== 'lava' && name !== 'bedrock',
    boundingBox: extra.boundingBox ?? (isPassable ? 'empty' : 'block'),
    position: { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) },
    light: extra.light ?? 0,
    skyLight: extra.skyLight ?? 15,
    biome: extra.biome ? { name: extra.biome } : undefined,
    ...(extra.metadata !== undefined ? { metadata: extra.metadata } : {}),
    getProperties: () => extra.properties ?? {},
  };
}

function makePerceptionMockBot(options = {}) {
  const emitter = new EventEmitter();
  const state = {
    x: options.x ?? 0.5,
    y: options.y ?? 64,
    z: options.z ?? 0.5,
    yaw: options.yaw ?? 0,
    pitch: options.pitch ?? 0,
    health: options.health ?? 20,
    food: options.food ?? 20,
    oxygenLevel: options.oxygenLevel ?? 20,
    onGround: options.onGround ?? true,
    isInWater: options.isInWater ?? false,
    isInLava: options.isInLava ?? false,
    dimension: options.dimension ?? 'overworld',
    timeOfDay: options.timeOfDay ?? 1000,
  };
  const blocks = options.blocks ?? new Map();
  const setBlock = (x, y, z, name, extra = {}) => {
    blocks.set(keyOf(x, y, z), makeBlock(name, x, y, z, extra));
  };

  const bot = Object.assign(emitter, {
    username: options.username ?? 'PerceptionBot',
    entity: {
      id: 1,
      position: {
        get x() {
          return state.x;
        },
        set x(v) {
          state.x = v;
        },
        get y() {
          return state.y;
        },
        set y(v) {
          state.y = v;
        },
        get z() {
          return state.z;
        },
        set z(v) {
          state.z = v;
        },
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
      get onGround() {
        return state.onGround;
      },
      set onGround(v) {
        state.onGround = v;
      },
      get isInWater() {
        return state.isInWater;
      },
      get isInLava() {
        return state.isInLava;
      },
      velocity: { x: 0, y: 0, z: 0 },
      equipment: options.equipment ?? [],
    },
    get health() {
      return state.health;
    },
    get food() {
      return state.food;
    },
    get oxygenLevel() {
      return state.oxygenLevel;
    },
    physics: { gravity: true },
    time: {
      get timeOfDay() {
        return state.timeOfDay;
      },
      day: 1,
    },
    isRaining: options.isRaining ?? false,
    thunderState: options.thunderState ?? 0,
    isSleeping: false,
    spawnPoint: options.spawnPoint ?? { x: 0, y: 64, z: 0 },
    game: {
      get dimension() {
        return state.dimension;
      },
    },
    inventory: {
      items: () => [],
      slots: new Array(46).fill(null),
    },
    heldItem: null,
    entities: options.entities ?? {},
    players: options.players ?? {},
    lookAt: async () => {},
    setControlState: () => {},
    clearControlStates: () => {},
    waitForTicks: async () => {},
    once: (ev, cb) => {
      EventEmitter.prototype.once.call(bot, ev, cb);
      if (ev === 'spawn') queueMicrotask(() => cb());
    },
    quit: () => {},
    _state: state,
    _blocks: blocks,
    _setBlock: setBlock,
  });

  if (options.omitBlockAt !== true) {
    bot.blockAt = (vec) => {
      const x = Math.floor(vec.x);
      const y = Math.floor(vec.y);
      const z = Math.floor(vec.z);
      if (options.unloadedFilter && options.unloadedFilter(x, z)) return null;
      return blocks.get(keyOf(x, y, z)) ?? makeBlock('air', x, y, z, { skyLight: options.defaultSkyLight ?? 15 });
    };
  }
  return bot;
}

function makeCoastalWorldMap() {
  const blocks = new Map();
  const put = (x, y, z, name, extra = {}) => {
    blocks.set(keyOf(x, y, z), makeBlock(name, x, y, z, extra));
  };
  // 西侧(-X)：x in [-96, -16] 草原+橡木林+西北裸岩丘陵
  for (let x = -96; x <= -16; x += 1) {
    for (let z = -96; z <= 96; z += 1) {
      if (x <= -40 && z <= -32) {
        put(x, 70, z, 'stone', { biome: 'windswept_hills' });
        put(x, 69, z, 'stone', { biome: 'windswept_hills' });
      } else {
        put(x, 64, z, 'grass_block', { biome: x <= -24 ? 'forest' : 'plains' });
      }
      // 埋藏在地底 10 格的矿物（y=54），必须绝不泄露
      put(x, 54, z, 'diamond_ore', { biome: 'plains', skyLight: 0 });
    }
  }
  // 西侧(-X) x=-26..-34 放一片橡树林（含 3x3 树冠），模拟真实海岸内陆森林
  for (const tx of [-28, -32]) {
    for (const tz of [-18, -9, 0, 9, 18]) {
      put(tx, 65, tz, 'oak_log', { biome: 'forest' });
      put(tx, 66, tz, 'oak_log', { biome: 'forest' });
      for (let lx = -1; lx <= 1; lx += 1) {
        for (let lz = -1; lz <= 1; lz += 1) {
          put(tx + lx, 67, tz + lz, 'oak_leaves', { biome: 'forest' });
        }
      }
    }
  }

  // 中间沙滩：x in [-15, 2]
  for (let x = -15; x <= 2; x += 1) {
    for (let z = -96; z <= 96; z += 1) {
      put(x, 63, z, 'sand', { biome: 'beach' });
    }
  }

  // 东侧(+X)：x in [3, 96] 温水深海（y=58..63 为水）
  for (let x = 3; x <= 96; x += 1) {
    for (let z = -96; z <= 96; z += 1) {
      const depth = x >= 8 ? 5 : 2;
      for (let d = 0; d < depth; d += 1) {
        put(x, 63 - d, z, 'water', { biome: 'lukewarm_ocean' });
      }
      put(x, 63 - depth, z, 'sand', { biome: 'lukewarm_ocean' });
    }
  }
  return blocks;
}

async function resolveWorldNotesStoreCtor() {
  const candidates = [
    new URL('../../../wisp/dist/play/world-notes.js', import.meta.url),
    new URL('../../wisp/dist/play/world-notes.js', import.meta.url),
  ];
  for (const url of candidates) {
    if (existsSync(url)) {
      const mod = await import(url.href);
      return mod.WorldNotesStore;
    }
  }
  throw new Error('找不到 wisp/dist/play/world-notes.js，请先构建 wisp');
}

function makeWorldNotesBridgeForStore(store, entityId, saveKey, worldKey) {
  return {
    get: (key) => store.get(entityId, saveKey, worldKey, key),
    upsert: (input) =>
      store.upsert(entityId, saveKey, worldKey, input.key, input.value, {
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
      }),
    query: (filter) => store.query(entityId, saveKey, worldKey, filter),
    remove: (key) => store.remove(entityId, saveKey, worldKey, key),
  };
}

async function waitFor(predicate, timeoutMs = 6000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(await predicate());
}

async function runBehaviorAndWait(rt, name, params = {}, timeoutMs = 10_000) {
  const start = await rt.runBehavior(name, params);
  assert.equal(start.ok, true, `${name} 启动失败: ${JSON.stringify(start)}`);
  const settled = await waitFor(
    () =>
      rt.getStatus().activeBehavior === null &&
      rt.getStatus().recentOutcomes.some((o) => o.runId === start.runId),
    timeoutMs,
  );
  assert.equal(settled, true, `${name} 未在 ${timeoutMs}ms 内结束`);
  return rt.getStatus().recentOutcomes.find((o) => o.runId === start.runId);
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(err);
  }
}

async function main() {
  const tempRoot = await mkdtemp(join(tmpdir(), 'wisp-mc-world-perception-'));
  const runner = new WorkerScriptRunner();
  const makeStore = (tag) =>
    new BehaviorScriptStore({
      dataDir: join(tempRoot, `scripts-${tag}`),
      builtins: loadBuiltinBehaviors(),
      validator: runner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
  let simNow = 2_000_000;

  const createRt = async (bot, tag, extraOpts = {}) => {
    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: bot.username, offlineMode: true, viewDistance: 32 },
      makeMineflayerFactory(() => bot),
    );
    await conn.connect();
    const rt = new CharacterRuntime({
      entityId: `ent_${tag}`,
      username: bot.username,
      connection: conn,
      scriptRunner: runner,
      scriptStore: makeStore(tag),
      haltBarrier: new PerEntityHaltBarrier(`ent_${tag}`),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      defaultViewDistance: 32,
      blackboxOptions: { enabled: false },
      onObservation: extraOpts.onObservation ?? (() => {}),
      onActionRecord: () => {},
      onError: () => {},
      ...(extraOpts.worldNotes ? { worldNotes: extraOpts.worldNotes } : {}),
      now: extraOpts.now ?? (() => simNow),
      ...extraOpts.runtimeOpts,
    });
    return { rt, conn };
  };

  try {
    await test('1. 本体感知：介质/水深/氧气/朝向/群系/光照与最小 Mock 优雅降级', async () => {
      const coastal = makeCoastalWorldMap();
      // 1a. 沙滩干地面朝东(+X)，yaw = -PI/2
      const dryBot = makePerceptionMockBot({
        x: -2,
        y: 64,
        z: 0.5,
        yaw: -Math.PI / 2,
        blocks: coastal,
        biome: 'beach',
      });
      const dryConn = new McConnection(
        { host: '127.0.0.1', port: 25565, username: 'DryBot', offlineMode: true, viewDistance: 32 },
        makeMineflayerFactory(() => dryBot),
      );
      await dryConn.connect();
      const dryVitals = dryConn.vitals();
      assert.equal(dryVitals.airborne, false);

      // 1a-ext. 陆地 oxygenLevel=0（MC 1.21.1/Mineflayer 未下水读取异常）绝不误报“氧气危急快憋不住了”
      const dryZeroOxyBot = makePerceptionMockBot({
        x: -2,
        y: 64,
        z: 0.5,
        yaw: 0,
        isInWater: false,
        onGround: true,
        oxygenLevel: 0,
        blocks: coastal,
        biome: 'plains',
      });
      const { rt: dryZeroOxyRt } = await createRt(dryZeroOxyBot, 'dry-zero-oxy');
      try {
        const dryView = await dryZeroOxyRt.renderWorldView();
        assert.ok(dryView !== null);
        assert.equal(dryView.includes('氧气危急'), false, '陆地 oxygenLevel=0 严禁误报氧气危急');
        assert.equal(dryView.includes('氧气偏低'), false, '陆地 oxygenLevel=0 严禁误报氧气偏低');
      } finally {
        await dryZeroOxyRt.dispose();
      }

      // 1b. 深水中 (x=12, y=62, z=0.5)，onGround=false / isInWater=true
      const wetBot = makePerceptionMockBot({
        x: 12.5,
        y: 62,
        z: 0.5,
        yaw: 0,
        isInWater: true,
        onGround: false,
        oxygenLevel: 8,
        blocks: coastal,
      });
      const { rt: wetRt } = await createRt(wetBot, 'wet');
      try {
        const snap = await wetRt.observe({ scope: 'local' });
        assert.equal(snap.vitals.airborne, true);
        assert.equal(snap.proprioception.medium, 'underwater');
        assert.ok(snap.proprioception.waterDepth >= 4);
        assert.equal(snap.proprioception.biomeLabelCn, '温水海洋');
        assert.equal(snap.proprioception.facingBearingCn, '北(-Z)');

        const view = await wetRt.renderWorldView();
        assert.ok(view !== null);
        assert.ok(view.includes('水下潜游'));
        assert.ok(view.includes('群系：温水海洋'));
        assert.ok(view.includes('氧气偏低'));
        assert.equal(view.includes('/20'), false, 'view 中不得泄露 /20 分数');
        assert.equal(view.includes('lukewarm_ocean'), false, 'view 中不得泄露 raw biome snake_case');
      } finally {
        await wetRt.dispose();
      }

      // 1c. 最小 Mock 无 blockAt 不崩溃且降级省略额外地形行
      const bareBot = makePerceptionMockBot({ omitBlockAt: true, username: 'BareBot' });
      const { rt: bareRt } = await createRt(bareBot, 'bare');
      try {
        const bareObs = await bareRt.observe({ scope: 'full' });
        assert.equal(bareObs.proprioception.medium, 'unknown');
        assert.equal(bareObs.localGeometry.known, false);
        assert.equal(bareObs.macroTopography.known, false);
        assert.equal(bareObs.perceptionMeta.blockScanAvailable, false);
        const bareView = await bareRt.renderWorldView();
        assert.ok(bareView !== null && bareView.includes('位置 (0, 64, 0)'));
      } finally {
        await bareRt.dispose();
      }
    });

    await test('2. 近场 3D 几何：水岸、深坑、火把路标、12 格带方位资源与诚实半径上限', async () => {
      const blocks = new Map();
      for (let x = -10; x <= 10; x += 1) {
        for (let z = -10; z <= 10; z += 1) {
          blocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z, { biome: 'plains' }));
        }
      }
      // 东侧 3 格见水岸
      for (let x = 3; x <= 10; x += 1) {
        blocks.set(keyOf(x, 63, 0), makeBlock('water', x, 63, 0, { biome: 'river' }));
      }
      // 南侧 3 格见深坑落差
      blocks.set(keyOf(0, 63, 3), makeBlock('air', 0, 63, 3));
      blocks.set(keyOf(0, 62, 3), makeBlock('air', 0, 62, 3));
      blocks.set(keyOf(0, 61, 3), makeBlock('air', 0, 61, 3));
      blocks.set(keyOf(0, 60, 3), makeBlock('air', 0, 60, 3));
      // 东北放置火把，西侧放原木与头顶遮挡
      blocks.set(keyOf(2, 64, -2), makeBlock('torch', 2, 64, -2, { light: 14 }));
      blocks.set(keyOf(-4, 64, 0), makeBlock('oak_log', -4, 64, 0));
      blocks.set(keyOf(0, 67, 0), makeBlock('oak_planks', 0, 67, 0));

      const bot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks });
      const { rt } = await createRt(bot, 'local-geo');
      try {
        const obs = await rt.observe({ radius: 96, includeBlocks: true, includeFluids: true });
        assert.equal(obs.perceptionMeta.effectiveLocalBlockRadius, 12, '必须如实汇报近场方块扫描上限 12 格');
        assert.equal(obs.localGeometry.overhead.status, 'covered');
        assert.ok(obs.localGeometry.edges.some((e) => e.kind === 'water_edge' && e.directionCn === '东'));
        assert.ok(obs.localGeometry.edges.some((e) => e.kind === 'drop_off' && e.directionCn === '南'));
        assert.ok(obs.localGeometry.artificialMarkers.some((m) => m.kind === 'torch' && m.position.x === 2));
        assert.ok(obs.nearbyBlocks.some((b) => b.name === 'water'), 'includeFluids=true 应保留水域边缘方块');

        const view = await rt.renderWorldView();
        assert.ok(view !== null);
        assert.ok(view.includes('路标痕迹：火把'));
        assert.ok(view.includes('水域岸边'));
        assert.ok(view.includes('- 附近可采资源（12 格内）：原木（西约 4 格 (-4,64,0)）'));
      } finally {
        await rt.dispose();
      }
    });

    await test('2b. 缓坡沿地形步行追高不得误报 steep_rise/drop_off，仅真陡壁/深坑才告警', async () => {
      const blocks = new Map();
      for (let x = -10; x <= 10; x += 1) {
        for (let z = -10; z <= 10; z += 1) {
          blocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z, { biome: 'plains' }));
        }
      }
      // 北侧(-Z)：每步上抬 1 格的草坡 y = 63, 64, 65, 66, 67
      for (let step = 1; step <= 5; step += 1) {
        for (let y = 63; y < 63 + step; y += 1) {
          blocks.set(keyOf(0, y, -step), makeBlock('grass_block', 0, y, -step, { biome: 'plains' }));
        }
      }
      // 东侧(+X)：每步下降 1 格的缓坡 y = 63, 62, 61, 60，随后在 y = 59 平延
      for (let step = 1; step <= 8; step += 1) {
        blocks.delete(keyOf(step, 63, 0));
        const slopeY = step <= 4 ? 63 - step : 59;
        blocks.set(keyOf(step, slopeY, 0), makeBlock('grass_block', step, slopeY, 0, { biome: 'plains' }));
      }
      // 西侧(-X, x=-2)：真垂直 4 格高陡壁
      for (let y = 64; y <= 67; y += 1) {
        blocks.set(keyOf(-2, y, 0), makeBlock('stone', -2, y, 0));
      }

      const bot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks });
      const { rt } = await createRt(bot, 'gentle-slope');
      try {
        const obs = await rt.observe({ radius: 32, includeBlocks: true });
        assert.equal(
          obs.localGeometry.edges.some((e) => e.kind === 'steep_rise' && e.directionCn === '北'),
          false,
          `可一步一阶上行的缓坡不得误报陡壁: ${JSON.stringify(obs.localGeometry.edges)}`,
        );
        assert.equal(
          obs.localGeometry.edges.some((e) => e.kind === 'drop_off' && e.directionCn === '东'),
          false,
          `可一步一阶下行的缓坡不得误报深坑: ${JSON.stringify(obs.localGeometry.edges)}`,
        );
        assert.equal(
          obs.localGeometry.edges.some((e) => e.kind === 'steep_rise' && e.directionCn === '西'),
          true,
          `真垂直 4 格陡壁必须保留 steep_rise: ${JSON.stringify(obs.localGeometry.edges)}`,
        );
      } finally {
        await rt.dispose();
      }
    });

    await test('3. 宏观地貌露天模式：沙滩+深海+西侧橡树林+严防透视埋藏矿脉', async () => {
      const coastal = makeCoastalWorldMap();
      // 角色在海域 (16.5, 63, 0.5)
      const bot = makePerceptionMockBot({
        x: 16.5,
        y: 63,
        z: 0.5,
        isInWater: true,
        onGround: false,
        blocks: coastal,
      });
      const { rt } = await createRt(bot, 'macro-surface');
      try {
        const obs = await rt.observe({ scope: 'macro', macroRadius: 64 });
        assert.equal(obs.macroTopography.known, true);
        assert.equal(obs.macroTopography.mode, 'surface');
        const eastSector = obs.macroTopography.sectors.find((s) => s.directionCn === '东');
        const westSector = obs.macroTopography.sectors.find((s) => s.directionCn === '西');
        assert.equal(eastSector?.isAllOcean, true, '东侧应识别为全海洋');
        assert.ok(westSector?.nearestDryLand !== null && westSector.nearestDryLand.position.x <= 2, '西侧应找到干岸');
        assert.ok(westSector?.nearestTrees !== null && westSector.nearestTrees.position.x <= -26, '西侧应发现橡木林');

        const serialized = JSON.stringify(obs.macroTopography);
        assert.equal(serialized.includes('diamond_ore'), false, '露天扫描绝不得透视地下 10 格埋藏钻石矿');
      } finally {
        await rt.dispose();
      }
    });

    await test('4. 宏观地貌空腔模式：地下矿洞通道+暴露铁矿+严防隔墙钻石透视', async () => {
      const blocks = new Map();
      // 默认全实心石头包围，防止露天模式，同时设头顶 skyLight=0
      for (let x = -12; x <= 14; x += 1) {
        for (let y = 28; y <= 40; y += 1) {
          for (let z = -10; z <= 10; z += 1) {
            blocks.set(keyOf(x, y, z), makeBlock('stone', x, y, z, { skyLight: 0, biome: 'dripstone_caves' }));
          }
        }
      }
      // 挖一条东西向 2 格高矿洞：x in [0..8], y in [32..33], z=0
      for (let x = 0; x <= 8; x += 1) {
        blocks.set(keyOf(x, 32, 0), makeBlock('air', x, 32, 0, { skyLight: 0, biome: 'dripstone_caves' }));
        blocks.set(keyOf(x, 33, 0), makeBlock('air', x, 33, 0, { skyLight: 0, biome: 'dripstone_caves' }));
      }
      // 矿洞壁面暴露一块铁矿石 + 插 1 根火把
      blocks.set(keyOf(5, 32, 1), makeBlock('iron_ore', 5, 32, 1, { skyLight: 0 }));
      blocks.set(keyOf(3, 32, 0), makeBlock('torch', 3, 32, 0, { light: 14, skyLight: 0 }));
      // 隔墙后 1 格的隐藏钻石矿与天光出口之间完全隔石墙，绝不得透视
      blocks.set(keyOf(0, 32, 2), makeBlock('diamond_ore', 0, 32, 2, { skyLight: 0 }));
      // 东端 x=8 连通天光洞口
      blocks.set(keyOf(8, 34, 0), makeBlock('air', 8, 34, 0, { skyLight: 15 }));

      const caveBot = makePerceptionMockBot({
        x: 0.5,
        y: 32,
        z: 0.5,
        blocks,
        defaultSkyLight: 0,
      });
      const { rt } = await createRt(caveBot, 'macro-cavity');
      try {
        const obs = await rt.observe({ scope: 'macro', macroRadius: 32 });
        assert.equal(obs.macroTopography.mode, 'cavity');
        assert.equal(obs.macroTopography.known, true);
        const east = obs.macroTopography.sectors.find((s) => s.directionCn === '东');
        assert.ok(east && east.loadedCount > 0 && east.summaryCn.includes('火把'));
        const serialized = JSON.stringify(obs.macroTopography);
        assert.equal(serialized.includes('"x":0,"y":32,"z":2'), false, '空腔 BFS 绝不得穿墙透视隔墙钻石矿 (0,32,2)');
      } finally {
        await rt.dispose();
      }
    });

    await test('5. 实体优先级分桶+方位+显式大 radius 不被 32 格卡死+radius=1 不截断缓存', async () => {
      const entities = {};
      for (let i = 0; i < 10; i += 1) {
        entities[String(100 + i)] = {
          id: 100 + i,
          name: 'tropical_fish',
          displayName: 'tropical_fish',
          type: 'mob',
          kind: 'Ambient',
          position: { x: 2 + i, y: 63, z: 0 },
        };
      }
      entities['200'] = {
        id: 200,
        name: 'player',
        username: 'IriskaDev',
        type: 'player',
        position: { x: -20, y: 64, z: 0 },
      };
      entities['201'] = {
        id: 201,
        name: 'zombie',
        displayName: 'zombie',
        type: 'mob',
        position: { x: 0, y: 64, z: -15 },
      };
      entities['202'] = {
        id: 202,
        name: 'cow',
        displayName: 'cow',
        type: 'mob',
        position: { x: 0, y: 64, z: 45 }, // 超过默认 32 格！
      };

      const bot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, entities });
      const { rt } = await createRt(bot, 'entities');
      try {
        const obsLarge = await rt.observe({ radius: 64 });
        assert.ok(obsLarge.entities.some((e) => e.name === 'cow'), 'radius=64 应突破 32 格上限返回 45 格外的牛');
        const iriska = obsLarge.entities.find((e) => e.name === 'IriskaDev');
        assert.equal(iriska?.directionCn, '西');

        // 窄半径 radius=1 不得截断 #lastObserved
        const obsNarrow = await rt.observe({ radius: 1 });
        assert.equal(obsNarrow.entities.length, 0);

        const view = await rt.renderWorldView();
        assert.ok(view !== null);
        assert.ok(view.includes('IriskaDev（玩家·西·21 格）'), `实际 view: ${view}`);
        assert.ok(view.includes('僵尸（敌对生物·北·16 格）'), `实际 view: ${view}`);
        assert.ok(view.includes('另有水生生物×8'), `应折叠多余鱼群保留重要实体，实际: ${view}`);

        // describeObservation 单参签名向后兼容
        const legacyText = describeObservation([
          { handle: 'p1', displayName: 'Steve', category: 'player', distance: 8, position: { x: 8, y: 64, z: 0 } },
        ]);
        assert.equal(legacyText, '附近：Steve（玩家 8 格）');
      } finally {
        await rt.dispose();
      }
    });

    await test('6. 分世界模糊地貌记忆(WorldLedger regions) + 短期足迹 + 确定性断言', async () => {
      const WorldNotesStore = await resolveWorldNotesStoreCtor();
      const wnStore = new WorldNotesStore({ dataDir: join(tempRoot, 'wn-perception') });

      // 6a. fp10 隔离 & <=240 码点上限 & 跨重启恢复
      const fpA = computeWorldFingerprint({ host: '127.0.0.1', port: 25565, hashedSeed: 1001n, spawnPoint: { x: 0, y: 64, z: 0 } });
      const fpB = computeWorldFingerprint({ host: '127.0.0.1', port: 25565, hashedSeed: 2002n, spawnPoint: { x: 0, y: 64, z: 0 } });
      const bridgeA = makeWorldNotesBridgeForStore(wnStore, 'ent_mem', 'p-0123456789abcdef', 'mc_127_0_0_1_25565');
      const ledgerA1 = new WorldLedger({ bridge: bridgeA, fingerprint: fpA, dimension: 'overworld', now: () => simNow });
      await ledgerA1.recordRegionMemory({
        rx: -1,
        rz: 0,
        dominantTerrain: 'trees',
        biome: 'old_growth_birch_forest',
        features: ['trees', 'dry_land', 'stone', 'shore', 'hills', 'markers'],
        samplePoint: { x: -28, y: 66, z: 0 },
        summary: '这是一段非常长非常长的测试地貌描述用来故意触发两百四十码点裁剪阈值限制测试看会不会超标超出上限报错',
      });
      const rawStored = await bridgeA.get(`regions/${fpA.fp10}/o_-1_0`);
      assert.ok(rawStored !== null);
      assert.ok([...rawStored.value].length <= 240, `实际码点数=${[...rawStored.value].length}`);

      // 重建 WorldLedger preload 恢复；fpB 完全隔离看不到 fpA 区域
      const ledgerA2 = new WorldLedger({ bridge: bridgeA, fingerprint: fpA, dimension: 'overworld', now: () => simNow });
      await ledgerA2.preload();
      const restored = await ledgerA2.listRegionMemories();
      assert.equal(restored.length, 1);
      assert.equal(restored[0].rx, -1);

      const ledgerB = new WorldLedger({ bridge: bridgeA, fingerprint: fpB, dimension: 'overworld', now: () => simNow });
      await ledgerB.preload();
      assert.equal((await ledgerB.listRegionMemories()).length, 0, '不同 worldFingerprint 不得串读区域记忆');

      // 6b. 真 Runtime 移动：先在干地沙滩记录足迹与周边区域记忆，再走入深海，验证 view 提示干地与世界模糊记忆 + 时间确定性
      const coastal = makeCoastalWorldMap();
      const moveBot = makePerceptionMockBot({
        x: -4,
        y: 64,
        z: 0.5,
        blocks: coastal,
        spawnPoint: { x: 0, y: 64, z: 0 },
      });
      const bridgeLive = makeWorldNotesBridgeForStore(wnStore, 'ent_live_mem', 'p-0123456789abcdef', 'mc_127_0_0_1_25565');
      const { rt } = await createRt(moveBot, 'live_mem', { worldNotes: bridgeLive });
      try {
        // 先踩在干地并后台轮询沉淀周边区域
        await rt.pollPerceptionNow();
        const viewDry = await rt.renderWorldView();
        assert.ok(viewDry !== null);
        assert.equal(viewDry.includes('短期足迹'), false, '干地状态下 mc-world-view 不应冗余显示回岸短期足迹');

        // 掉进深海 (+X=20)
        simNow += 2_000;
        moveBot._state.x = 20.5;
        moveBot._state.y = 62;
        moveBot._state.isInWater = true;
        moveBot._state.onGround = false;
        await rt.pollPerceptionNow();
        await waitFor(
          () => {
            const regions = rt.getWorldLedger()?.listCachedRegionsSync() ?? [];
            return regions.some((r) => r.rx === -1 && r.rz === 0) && regions.some((r) => r.rx === 0 && r.rz === 0);
          },
          3000,
        );
        // 等待本轮触发的多区域异步落盘收尾，确保后续 viewT0/viewT1500 无并发写盘扰动
        await new Promise((r) => setTimeout(r, 80));

        simNow += 2_000;
        const viewT0 = await rt.renderWorldView();
        assert.ok(viewT0 !== null);
        assert.ok(viewT0.includes('短期足迹（记忆，非实时）：上次踏在干地 (-4, 64, 0)'));
        assert.ok(viewT0.includes('世界模糊记忆（历史印象，非实时'));

        // 验证 1500ms 推进下字节级时间确定性
        simNow += 1_500;
        const viewT1500 = await rt.renderWorldView();
        assert.equal(viewT0, viewT1500, 't 与 t+1500ms renderWorldView 必须字节级完全一致');

        const memObs = await rt.observe({ scope: 'memory' });
        assert.equal(memObs.memory.source, 'memory');
        assert.ok(memObs.memory.shortTermTrail.lastDryLand !== null);
        assert.ok(memObs.memory.fuzzyWorldRegions.length >= 1);
      } finally {
        await rt.dispose();
      }
    });

    await test('7. 回归修复：堆栈清洗、empty_kit 退避文案、scout 回报地形与地标', async () => {
      // 7a. formatMcOutcomeReason 剥离 Behavior aborted 堆栈与本地文件路径
      const rawLeak =
        'Error: Behavior aborted: preempted-by-task at Object.onReject (wisp-sandbox-harness.js:70:20) at cleanupTimersAndCalls (file:///Users/demo/.wisp/plugins/worker-bootstrap.js:691:25)';
      const cleanOutcome = formatMcOutcomeReason(rawLeak);
      assert.equal(cleanOutcome, '先去处理临时事务了');
      assert.equal(cleanOutcome.includes('file:///'), false);
      assert.equal(cleanOutcome.includes('worker-bootstrap'), false);

      // 7b. maybeEmitEmptyKit 客观报告当前随身物品状态（不含策略建议）
      const emitted = [];
      const tracker = new MilestoneTracker({
        entityId: 'ent_m',
        emptyKitSettleMs: 1_000,
        isOperational: () => true,
        emitObservation: (ev) => emitted.push(ev.content),
      });
      const emptyInv = { emptySlots: 36, totalSlots: 36, items: [], tools: [], keyMaterials: { logs: 0, planks: 0, sticks: 0, cobblestone: 0, coal: 0, ironOre: 0, rawIron: 0, ironIngot: 0 } };
      tracker.noteSpawnSettled(10_000);
      tracker.maybeEmitEmptyKit(emptyInv, 12_000);
      tracker.maybeEmitEmptyKit(emptyInv, 200_000);
      assert.equal(emitted.length, 2);
      assert.ok(emitted[0].includes('无镐类工具与近战武器'));
      assert.equal(emitted[0].includes('建议'), false);
      assert.equal(emitted[1].includes('建议'), false);

      // 7c. scout 返回真实 biomesSeen / landmarksFound / terrainSummary 且兼容 status=scout_complete
      const coastal = makeCoastalWorldMap();
      const scoutBot = makePerceptionMockBot({ x: -12.5, y: 64, z: 0.5, blocks: coastal });
      const { rt } = await createRt(scoutBot, 'scout_macro');
      try {
        const res = await runBehaviorAndWait(rt, 'scout', { radius: 14, waypointsPerCycle: 2, maxCycles: 1, pollIntervalMs: 50 }, 20_000);
        assert.equal(res.status, 'completed');
        assert.equal(res.output.status, 'scout_complete');
        assert.ok(Array.isArray(res.output.biomesSeen) && res.output.biomesSeen.length >= 1);
        assert.ok(Array.isArray(res.output.landmarksFound) && res.output.landmarksFound.some((l) => l.kind === 'trees'));
        assert.ok(typeof res.output.terrainSummary === 'string' && res.output.terrainSummary.length > 0);
      } finally {
        await rt.dispose();
      }
    });

    await test('8. 实测防误导与定向远征：水中不报水域岸边/地标、入场点标(水中)、深海过滤浅水、biome.id回退、scout定向找陆', async () => {
      // 8a. 水中角色不报 water_edge / water 地标；深海混合少许浅水不报 含浅水水域；入场点显式标 (水中)；biome.id via registry/world 解析
      const blocks = new Map();
      for (let x = -24; x <= 24; x += 1) {
        for (let z = -24; z <= 24; z += 1) {
          const depth = x >= -2 && x <= 0 && z === 4 ? 1 : 6; // 少量浅水不应让深海区域输出「含浅水水域」
          for (let d = 0; d < depth; d += 1) {
            blocks.set(
              keyOf(x, 63 - d, z),
              makeBlock('water', x, 63 - d, z, { biome: undefined }), // 故意不放 biome.name，模拟 prismarine-biome emptyBiome + registry/world 回退
            );
          }
          // 使部分方块带 { id: 45, name: '' }
          const blk = blocks.get(keyOf(x, 63, z));
          if (blk) blk.biome = { id: 45, name: '' };
        }
      }
      const oceanBot = makePerceptionMockBot({
        x: 0.5,
        y: 63,
        z: 0.5,
        isInWater: true,
        onGround: false,
        blocks,
      });
      oceanBot.registry = {
        biomes: {
          45: { id: 45, name: 'lukewarm_ocean' },
        },
      };
      oceanBot.world = {
        getBiome: () => 45,
      };
      // 把一个远处的 air/无名块设为无 biome，测 world.getBiome 回退
      blocks.set(keyOf(0, 62, 0), { ...makeBlock('water', 0, 62, 0), biome: undefined });

      const { rt } = await createRt(oceanBot, 'ocean_no_mislead');
      try {
        const obs = await rt.observe({ scope: 'full', macroRadius: 32 });
        assert.equal(obs.proprioception.biomeLabelCn, '温水海洋', '应通过 registry.biomes[id] 解析出温水海洋');
        assert.ok(obs.macroTopography.biomesSeen.includes('温水海洋'), 'biomesSeen 不应为空');
        assert.equal(
          obs.localGeometry.edges.some((e) => e.kind === 'water_edge'),
          false,
          '人在水中时近场地形不得再报 water_edge（水域岸边）',
        );
        assert.equal(
          obs.macroTopography.landmarks.some((l) => l.kind === 'water'),
          false,
          '人在水中时可达暴露地标不得报无意义的水域地标',
        );
        for (const imp of obs.macroTopography.regionImpressions) {
          if (imp.dominantTerrain === 'ocean') {
            assert.equal(imp.summary.includes('浅水水域'), false, `深海区域不得误报含浅水水域: ${imp.summary}`);
          }
        }

        const view = await rt.renderWorldView();
        assert.ok(view !== null);
        assert.equal(view.includes('见水域岸边'), false, `水中视野不得出现水域岸边: ${view}`);
        assert.equal(view.includes('可达暴露地标：水域'), false, `水中视野不得出现水域地标: ${view}`);
        assert.ok(view.includes('本次入场点(水中) (0, 63, 0)'), `水中入场点应显式标(水中)，实际: ${view}`);
      } finally {
        await rt.dispose();
      }

      // 8b. scout 定向远征模式：direction='west', seek='land' 单调向西推进，发现陆地即刻返回 scout_target_found
      const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b.code]));
      const scoutCode = builtins.get('scout');
      assert.ok(scoutCode, '应加载内置 scout 脚本');
      let shipX = 120;
      const visitedPositions = [];
      const res = await runner.start(
        scoutCode,
        { direction: 'west', seek: 'land', stepBlocks: 24, pollIntervalMs: 20 },
        {
          sense: {
            vitals: async () => ({ health: 20, food: 20, position: { x: shipX, y: 63, z: 0 } }),
            observe: async () => {
              if (shipX <= 75) {
                return {
                  macroTopography: {
                    known: true,
                    biomesSeen: ['沙滩'],
                    landmarks: [{ kind: 'dry_land', label: '最近干岸/陆地', position: { x: 2, y: 64, z: 0 }, distance: shipX - 2 }],
                    sectors: [{ directionCn: '西', dominantLabelCn: '沙滩河岸', loadedCount: 10 }],
                  },
                };
              }
              return {
                macroTopography: {
                  known: true,
                  biomesSeen: ['深海'],
                  landmarks: [],
                  sectors: [{ directionCn: '西', dominantLabelCn: '深海海域', loadedCount: 10 }],
                },
              };
            },
          },
          actions: {
            moveNear: async (args) => {
              visitedPositions.push(args.position);
              assert.ok(args.position.x < shipX, `定向向西每步必须严格减小 x: prev=${shipX}, next=${args.position.x}`);
              shipX = args.position.x;
              return { ok: true, outcome: 'success' };
            },
            stopMove: async () => ({ ok: true }),
          },
        },
        { timeoutMs: 6000 },
      ).done;
      assert.equal(res.output?.ok, true, `定向 scout 应成功: ${JSON.stringify(res.output)}`);
      assert.equal(res.output?.status, 'scout_target_found');
      assert.equal(res.output?.targetFound?.kind, 'dry_land');
      assert.ok(visitedPositions.length >= 2, `至少向西推进 2 步才发现陆地: ${JSON.stringify(visitedPositions)}`);
      assert.ok(visitedPositions.every((p, idx) => idx === 0 || p.x < visitedPositions[idx - 1].x), '必须单调向西推进不兜圈');
    });

    await test('9. 伴随缺陷：collect_drops unreachable、gather/mine 通用木材别名、白天露天沙坑光照', async () => {
      const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b.code]));

      // 9a. collect_drops: moveNear no_path -> unreachable + 正确叙事；走到未捡起 -> pickup-blocked
      const nar = new McNarrativeTracker();
      const unreachableRes = await runner.start(
        builtins.get('collect_drops'),
        { safeHostileRadius: 0 },
        {
          sense: {
            vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
            inventory: async () => ({ readable: true, emptySlots: 20, items: [], tools: [] }),
            findEntity: async () => ({ found: false }),
            observe: async () => ({
              entities: [{ handle: 'd1', category: 'item', name: 'acacia_log', itemName: 'acacia_log', itemCount: 3, position: { x: 10, y: 68, z: 10 }, distance: 12 }],
            }),
          },
          actions: {
            moveNear: async () => ({ ok: false, outcome: 'failure', reason: 'no_path' }),
            stopMove: async () => ({ ok: true }),
          },
        },
        { timeoutMs: 4000 },
      ).done;
      assert.equal(unreachableRes.output?.ok, false);
      assert.equal(unreachableRes.output?.status, 'unreachable');
      assert.equal(unreachableRes.output?.reason, 'no_path');
      const unreachableEv = nar.recordActivityOutcome({
        entityId: 'ent_unr',
        behaviorName: 'collect_drops',
        state: 'failed',
        output: unreachableRes.output,
        nowMs: 1000,
        occurredAt: new Date(1000).toISOString(),
      });
      assert.ok(unreachableEv && unreachableEv.text.includes('路被挡住没过去'), `实际叙事: ${unreachableEv?.text}`);
      assert.equal(unreachableEv.text.includes('走到掉落物旁边了'), false);

      let walkCalls = 0;
      const pickedBlockedRes = await runner.start(
        builtins.get('collect_drops'),
        { safeHostileRadius: 0 },
        {
          sense: {
            vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
            inventory: async () => ({ readable: true, emptySlots: 20, items: [], tools: [] }),
            findEntity: async () =>
              walkCalls === 0
                ? { found: true, handle: 'd2', name: 'acacia_log', itemName: 'acacia_log', itemCount: 1, position: { x: 2, y: 64, z: 0 }, distance: 2 }
                : { found: false },
            observe: async () => ({
              entities: [{ handle: 'd2', category: 'item', name: 'acacia_log', itemName: 'acacia_log', itemCount: 1, position: { x: 2, y: 64, z: 0 }, distance: 2 }],
            }),
          },
          actions: {
            moveNear: async () => {
              walkCalls += 1;
              return { ok: true, outcome: 'success' };
            },
            stopMove: async () => ({ ok: true }),
          },
        },
        { timeoutMs: 4000 },
      ).done;
      assert.equal(pickedBlockedRes.output?.status, 'pickup-blocked');
      assert.equal(pickedBlockedRes.output?.reason, 'pickup_blocked');

      // 9b. gather({ target: 'tree', radius: 24 }) 走 scanNaturalTree 而非挖沙；mine_visible_block({ targetKind: 'log' }) 传 blockNames
      let scanTreeCalled = false;
      const gatherFindArgs = [];
      const gTreeRes = await runner.start(
        builtins.get('gather'),
        { target: 'tree', radius: 24, count: 1, autoCollectDrops: false, autoUpgradeTools: false, pollIntervalMs: 20 },
        {
          sense: {
            vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
            inventory: async () => ({ readable: true, emptySlots: 20, items: [], tools: [] }),
            scanNaturalTree: async () => {
              scanTreeCalled = true;
              return { found: true, isNatural: true, logName: 'acacia_log', minY: 64, maxY: 64, logs: [{ x: 3, y: 64, z: 0 }] };
            },
            findBlock: async (opts) => {
              gatherFindArgs.push(opts);
              return { found: false };
            },
          },
          actions: {
            moveNear: async () => ({ ok: true, outcome: 'success' }),
            dig: async () => ({ ok: true, outcome: 'success' }),
            stopMove: async () => ({ ok: true }),
          },
        },
        { timeoutMs: 4000 },
      ).done;
      assert.equal(scanTreeCalled, true, 'gather({ target: "tree" }) 必须触发 scanNaturalTree 找树');
      assert.equal(gTreeRes.output?.ok, true);
      assert.ok(gatherFindArgs.every((a) => a.naturalResourceOnly !== true), '指定找树时不得退回 naturalResourceOnly 乱挖沙');

      const mineFindArgs = [];
      await runner.start(
        builtins.get('mine_visible_block'),
        { targetKind: 'log', count: 1, radius: 12 },
        {
          sense: {
            vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
            findBlock: async (opts) => {
              mineFindArgs.push(opts);
              return { found: true, name: 'acacia_log', position: { x: 2, y: 64, z: 0 } };
            },
          },
          actions: {
            moveNear: async () => ({ ok: true, outcome: 'success' }),
            dig: async () => ({ ok: true, outcome: 'success' }),
            stopMove: async () => ({ ok: true }),
          },
        },
        { timeoutMs: 4000 },
      ).done;
      assert.ok(mineFindArgs.length >= 1);
      assert.ok(Array.isArray(mineFindArgs[0].blockNames) && mineFindArgs[0].blockNames.includes('acacia_log'), `targetKind:"log" 应展开 blockNames: ${JSON.stringify(mineFindArgs[0])}`);

      // 9c. 白天露天刚挖沙坑（脚下 air skyLight=0，上方 y+1 air skyLight=15）报光线充足；泥土封顶山洞仍报极暗
      const lightBlocks = new Map();
      lightBlocks.set(keyOf(0, 62, 0), makeBlock('sand', 0, 62, 0, { skyLight: 0, biome: 'beach' }));
      lightBlocks.set(keyOf(0, 63, 0), makeBlock('air', 0, 63, 0, { skyLight: 0, biome: 'beach' }));
      lightBlocks.set(keyOf(0, 64, 0), makeBlock('air', 0, 64, 0, { skyLight: 15, biome: 'beach' }));
      lightBlocks.set(keyOf(0, 65, 0), makeBlock('air', 0, 65, 0, { skyLight: 15, biome: 'beach' }));
      const pitBot = makePerceptionMockBot({ x: 0.5, y: 63, z: 0.5, blocks: lightBlocks, defaultSkyLight: 0 });
      const { rt: pitRt } = await createRt(pitBot, 'sand_pit_light');
      try {
        const pitView = await pitRt.renderWorldView();
        assert.ok(pitView !== null && pitView.includes('光照：光线充足'), `露天刚挖沙坑白天应报光线充足，实际: ${pitView}`);
      } finally {
        await pitRt.dispose();
      }

      const caveBlocks = new Map();
      caveBlocks.set(keyOf(0, 63, 0), makeBlock('stone', 0, 63, 0, { skyLight: 0, biome: 'savanna' }));
      caveBlocks.set(keyOf(0, 64, 0), makeBlock('air', 0, 64, 0, { skyLight: 0, biome: 'savanna' }));
      caveBlocks.set(keyOf(0, 65, 0), makeBlock('air', 0, 65, 0, { skyLight: 0, biome: 'savanna' }));
      caveBlocks.set(keyOf(0, 66, 0), makeBlock('dirt', 0, 66, 0, { skyLight: 0, biome: 'savanna' }));
      const coveredBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: caveBlocks, defaultSkyLight: 0 });
      const { rt: coveredRt } = await createRt(coveredBot, 'covered_cave_light');
      try {
        const coveredView = await coveredRt.renderWorldView();
        assert.ok(coveredView !== null && coveredView.includes('光照：极暗'), `封顶山洞仍应报极暗，实际: ${coveredView}`);
      } finally {
        await coveredRt.dispose();
      }
    });

    await test('10. 陷坑八向感知/空腔防飞天/9x9三维网格/室内有门不误报受困', async () => {
      // 10a. 3×3 石坑（深 5 格，仅东侧台阶最矮 +3 格），全八方向均为墙，pitTopology 精准定位东侧最矮出口
      const pitMap = new Map();
      for (let x = -8; x <= 8; x += 1) {
        for (let z = -8; z <= 8; z += 1) {
          for (let y = 98; y <= 112; y += 1) {
            const inPit = Math.abs(x) <= 1 && Math.abs(z) <= 1;
            if (y <= 99) {
              pitMap.set(keyOf(x, y, z), makeBlock('stone', x, y, z, { skyLight: 0 }));
            } else if (inPit) {
              pitMap.set(keyOf(x, y, z), makeBlock('air', x, y, z, { skyLight: 15 }));
            } else {
              // 东侧 x>=2,z=0 最高只到 y=102 (站在 y=103 -> delta=+3)，其余方向高达 y=105 (+6)
              const isLowEastRim = x >= 2 && z >= -1 && z <= 1;
              const topSolid = isLowEastRim ? 102 : 105;
              if (y <= topSolid) {
                pitMap.set(keyOf(x, y, z), makeBlock(isLowEastRim ? 'dirt' : 'stone', x, y, z, { skyLight: 0 }));
              } else {
                pitMap.set(keyOf(x, y, z), makeBlock('air', x, y, z, { skyLight: 15 }));
              }
            }
          }
        }
      }
      // 在头部加 1 块岩檐且 skyLight=0 触发空腔模式（仍有一个东侧露天位，同时检验空腔 BFS 绝不飘到高空横扫）
      pitMap.set(keyOf(0, 103, 0), makeBlock('stone', 0, 103, 0, { skyLight: 0 }));
      pitMap.set(keyOf(0, 101, 0), makeBlock('air', 0, 101, 0, { skyLight: 0 }));
      // 在坑壁 1 格内埋一块钻石矿，验证 includeGrid 绝不透视
      pitMap.set(keyOf(-3, 100, 0), makeBlock('diamond_ore', -3, 100, 0, { skyLight: 0 }));
      pitMap.set(keyOf(1, 100, 1), makeBlock('crafting_table', 1, 100, 1, { skyLight: 15 }));

      const trappedBot = makePerceptionMockBot({ x: 0.5, y: 100, z: 0.5, blocks: pitMap, defaultSkyLight: 15 });
      const { rt: trappedRt } = await createRt(trappedBot, 'pit_surroundings');
      try {
        const obs = await trappedRt.observe({ scope: 'macro', macroRadius: 28, includeGrid: true });
        assert.equal(obs.localGeometry.surroundings.length, 8);
        assert.ok(
          obs.localGeometry.surroundings.every(
            (d) => d.status === 'wall' || (d.stopKind === 'wall' && d.clearanceAhead <= 2 && (d.aheadHeightDelta ?? 0) >= 3),
          ),
          `3x3坑中心八向应均探测到坑壁高度（平步<=2格后见壁），实际: ${JSON.stringify(obs.localGeometry.surroundings)}`,
        );
        assert.equal(obs.localGeometry.pitTopology?.trapped, true);
        assert.equal(obs.localGeometry.pitTopology?.lowestExitDelta, 3);
        assert.ok(
          obs.localGeometry.pitTopology?.lowestExitDirCn?.includes('东'),
          `最矮出口应在东侧，实际: ${obs.localGeometry.pitTopology?.lowestExitDirCn}`,
        );

        // 验证空腔 BFS 仅停留于坑底 3x3，不会飞天报告“通道可延伸 7 格”
        assert.equal(obs.macroTopography.mode, 'cavity');
        if (obs.macroTopography.known) {
          for (const sec of obs.macroTopography.sectors) {
            assert.equal(
              /通道可延伸约 [6789]/.test(sec.summaryCn),
              false,
              `坑底空腔雷达严禁飘到高空报长通道: ${sec.bearingCn} -> ${sec.summaryCn}`,
            );
          }
        }

        // 验证 9×9 三维空间网格与防透视
        const grid = obs.localGeometry.localGrid;
        assert.ok(grid, 'includeGrid=true 必须产出 localGrid');
        assert.equal(grid.elevationMap.length, 9);
        assert.equal(grid.feetLayer.length, 9);
        assert.equal(grid.headLayer.length, 9);
        assert.equal(grid.overheadLayer.length, 9);
        assert.equal(grid.feetLayer[4][4], '@', '脚层中心必须标记为 @');
        assert.equal(grid.feetLayer[5][5], 'T', '右前方工作台应标为 T');
        assert.equal(grid.feetLayer[4][1], '#', '隔墙钻石矿只得显示为 #，严禁透视');
        assert.equal(JSON.stringify(grid).includes('diamond'), false);

        // 验证常驻世界视野输出陷坑提醒与八向描述
        const view = await trappedRt.renderWorldView();
        assert.ok(view !== null && view.includes('脚边八向地形：【陷坑受困】'), `视野缺少陷坑提示: ${view}`);
        assert.ok(view.includes('最矮出口在东'), `视野应指明最矮出口在东: ${view}`);
      } finally {
        await trappedRt.dispose();
      }

      // 10b. 带木门的 3×3 封闭房间绝不能误判为陷坑
      const roomMap = new Map();
      for (let x = -4; x <= 4; x += 1) {
        for (let z = -4; z <= 4; z += 1) {
          roomMap.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
          const isWall = Math.abs(x) === 2 || Math.abs(z) === 2;
          const inside = Math.abs(x) <= 2 && Math.abs(z) <= 2;
          for (let y = 64; y <= 66; y += 1) {
            if (x === 2 && z === 0 && (y === 64 || y === 65)) {
              roomMap.set(keyOf(x, y, z), makeBlock('oak_door', x, y, z, { open: false, facing: 'east' }));
            } else if (inside && (isWall || y === 66)) {
              roomMap.set(keyOf(x, y, z), makeBlock('oak_planks', x, y, z));
            } else {
              roomMap.set(keyOf(x, y, z), makeBlock('air', x, y, z));
            }
          }
        }
      }
      const roomBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: roomMap });
      const { rt: roomRt } = await createRt(roomBot, 'room_with_door');
      try {
        const obs = await roomRt.observe({ scope: 'local' });
        assert.equal(obs.localGeometry.pitTopology?.trapped, false, '带木门的房间绝不得误判为陷坑受困');
      } finally {
        await roomRt.dispose();
      }
    });

    await test('11. 孤立树冠/高台感知与真陷坑分离：不再误报【陷坑受困】挖台阶', async () => {
      const canopyMap = new Map();
      for (let x = -8; x <= 8; x += 1) {
        for (let z = -8; z <= 8; z += 1) {
          canopyMap.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
          for (let y = 64; y <= 75; y += 1) {
            canopyMap.set(keyOf(x, y, z), makeBlock('air', x, y, z));
          }
          // 离地 6 格高的 3x3 悬空金合欢树叶冠 (y=69 叶子, 人站在 y=70)
          if (Math.abs(x) <= 1 && Math.abs(z) <= 1) {
            canopyMap.set(keyOf(x, 69, z), makeBlock('acacia_leaves', x, 69, z));
          }
        }
      }
      const canopyBot = makePerceptionMockBot({ x: 0.5, y: 70, z: 0.5, blocks: canopyMap });
      const { rt: canopyRt } = await createRt(canopyBot, 'canopy_perch');
      try {
        const obs = await canopyRt.observe({ scope: 'local' });
        assert.equal(obs.localGeometry.pitTopology?.trapped, false, '树冠高台绝不得误标 pit trapped=true');
        assert.equal(obs.localGeometry.pitTopology?.perchTrapped, true, '孤立树冠高台应识别为 perchTrapped=true');
        assert.equal(obs.localGeometry.pitTopology?.topologyKind, 'perch');
        assert.equal(obs.localGeometry.pitTopology?.onLeaves, true);
        assert.equal(obs.localGeometry.pitTopology?.safestDropDepth, 6);

        const view = await canopyRt.renderWorldView();
        assert.ok(view !== null && view.includes('【高台/树冠受困】'), `高台视野应提示【高台/树冠受困】: ${view}`);
        assert.ok(view.includes('move_direction') && view.includes('maxDropDown'), `高台提示应列出下撤多策略: ${view}`);
        assert.equal(view.includes('脚边八向地形：【陷坑受困】'), false, '高台不得再误报【陷坑受困】诱导往上挖台阶');
      } finally {
        await canopyRt.dispose();
      }
    });

    await test('12. 选项 A 双视场感知 + 伴随修复（17×17、前向延伸带、定向细看、闭室不误报陷坑、缺口坐标、洞穴过滤、昼夜倒计时与方块汇总）', async () => {
      // 12a & 12b: 户外朝东(-PI/2) 视野：17×17 近场图、树木基部(Y=64 非树冠顶部Y=68)、5×5平地、9×16前向延伸带与阻挡墙后?遮挡
      const openBlocks = new Map();
      for (let x = -12; x <= 32; x += 1) {
        for (let z = -12; z <= 12; z += 1) {
          openBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z, { skyLight: 15 }));
          for (let y = 64; y <= 71; y += 1) {
            openBlocks.set(keyOf(x, y, z), makeBlock('air', x, y, z, { skyLight: 15 }));
          }
        }
      }
      // 东边第 5 格 (x=5, z=-2) 放一棵完整橡树（树干 y=64..67，树冠 y=67..69）
      for (let y = 64; y <= 67; y += 1) {
        openBlocks.set(keyOf(5, y, -2), makeBlock('oak_log', 5, y, -2));
      }
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          if (dx === 0 && dz === 0) continue;
          openBlocks.set(keyOf(5 + dx, 68, -2 + dz), makeBlock('oak_leaves', 5 + dx, 68, -2 + dz));
        }
      }
      // 东边第 14..15 格 z=-1..1 建一堵 4 格高石墙（测试墙后反透视 ? 遮挡）
      for (let z = -1; z <= 1; z += 1) {
        for (let y = 64; y <= 67; y += 1) {
          openBlocks.set(keyOf(14, y, z), makeBlock('stone', 14, y, z));
        }
      }
      const openEntities = [
        {
          id: 901,
          type: 'mob',
          name: 'cow',
          displayName: 'cow',
          category: 'animal',
          position: { x: 4.5, y: 64, z: 3.5 },
        },
        {
          id: 902,
          type: 'mob',
          name: 'zombie',
          displayName: 'zombie',
          category: 'hostileMob',
          position: { x: 20.5, y: 64, z: 0.5 }, // 正处在石墙正后方，应被反透视遮挡
        },
      ];
      let lookCalls = [];
      const dualBot = makePerceptionMockBot({
        x: 0.5,
        y: 64,
        z: 0.5,
        yaw: -Math.PI / 2, // East (+X)
        timeOfDay: 6000, // 正午白天，自然天色 cues（无倒计时）
        blocks: openBlocks,
        entities: openEntities,
      });
      dualBot.look = async (yaw, pitch, force) => {
        lookCalls.push({ yaw, pitch, force });
        dualBot.entity.yaw = yaw;
      };

      const { rt: dualRt } = await createRt(dualBot, 'dual_field_outdoors');
      try {
        const viewA = await dualRt.renderWorldView();
        assert.ok(viewA !== null);
        assert.equal(viewA.includes('近场精细图（17×17'), false, 'renderWorldView 默认上下文不再注入 17×17 ASCII 地图');
        assert.equal(viewA.includes('前向/定向延伸视野'), false, 'renderWorldView 默认上下文不再注入前向 ASCII 延伸带');
        assert.equal(viewA.includes('宏观地貌（'), false, 'renderWorldView 默认上下文不再注入宏观地貌图');
        assert.ok(viewA.includes('mc_observe({ includeGrid: true })'), 'renderWorldView 应提示按需调 mc_observe 获取地形图');
        assert.ok(viewA.includes('正午，太阳当头，光线充足'), `正午应展示自然天色而非倒计时: ${viewA}`);
        assert.equal(viewA.includes('僵尸'), false, '石墙遮挡僵尸不得泄露到 renderWorldView');
        assert.equal(viewA.includes('距入夜'), false, `已移除精确入夜倒计时: ${viewA}`);

        // 按需 mc_observe({ includeGrid: true }) 必须完整保留并输出 nearMinimap 与 forwardStrip（且无透视泄露）
        const obsMap = await dualRt.observe({ includeGrid: true });
        assert.ok(obsMap.entities.some((e) => e.name === 'cow'), '无遮挡奶牛应保留在 mc_observe.entities');
        assert.equal(obsMap.entities.some((e) => e.name === 'zombie'), false, '石墙遮挡僵尸不得泄露到 mc_observe.entities');
        assert.ok(Array.isArray(obsMap.nearMinimap) && obsMap.nearMinimap.length > 0, 'mc_observe 必须包含 nearMinimap');
        assert.ok(Array.isArray(obsMap.forwardStrip) && obsMap.forwardStrip.length > 0, '户外 mc_observe 必须包含 forwardStrip');
        const obsMapText = [...obsMap.nearMinimap, ...obsMap.forwardStrip].join('\n');
        assert.ok(obsMapText.includes('近场精细图（17×17'), 'mc_observe.nearMinimap 应包含 17×17 近场精细图');
        assert.ok(obsMapText.includes('@'), 'mc_observe.nearMinimap 必须标注自身 @');
        assert.ok(obsMapText.includes('A'), 'mc_observe.nearMinimap 近场牛应渲染为 A');
        assert.ok(obsMapText.includes('W'), 'mc_observe.nearMinimap 近场树干应渲染为 W');
        assert.ok(obsMapText.includes('橡木原木(5,64,-2)'), `mc_observe 地图要点应报基部坐标(5,64,-2): ${obsMapText}`);
        assert.ok(obsMapText.includes('可建5×5平地中心'), `mc_observe.forwardStrip 应检测出可用5×5平地: ${obsMapText}`);
        assert.ok(obsMapText.includes('?'), 'mc_observe.forwardStrip 石墙后方格必须显示 ? 反透视遮挡');
        assert.equal(obsMapText.includes('僵尸(20,64,0)'), false, '墙后僵尸严禁在 mc_observe 地图透视泄露');

        // 12g: 验证 renderWorldView() 在 1500ms 时钟推进下保持字节级一致 (MC28 A1.3)
        const nowBefore = Date.now();
        await new Promise((r) => setTimeout(r, 15));
        const viewB = await dualRt.renderWorldView();
        assert.equal(viewB, viewA, `精简世界视野与昼夜倒计时必须保持确定性 (${nowBefore})`);

        // 12c: 按需定向细看 mc_observe({ direction, lookAt, lookDepth, lookWidth }) + 空闲温和转头
        lookCalls = [];
        const obsEast = await dualRt.observe({ direction: 'east', lookDepth: 28, lookWidth: 11 });
        assert.ok(obsEast.directionalView, '传 direction 时必须返回 directionalView');
        assert.equal(obsEast.directionalView.width, 11);
        assert.equal(obsEast.directionalView.endDist, 28);
        assert.ok(obsEast.directionalView.summaryCn.includes('橡木原木(5,64,-2)'), '定向细看应包含沿途树干基部');
        assert.equal(obsEast.directionalView.rows[5].includes('?'), true, '沿中心线墙后必须被 ? 遮挡');

        lookCalls = [];
        const obsSouth = await dualRt.observe({ lookAt: { x: 0, z: 20 }, lookDepth: 20, lookWidth: 9 });
        assert.equal(lookCalls.length, 1, '空闲状态调用定向细看应温和转头');
        assert.ok(obsSouth.directionalView?.directionLabelCn.includes('南'));
      } finally {
        await dualRt.dispose();
      }

      // 12d: 封闭无门掩体不得误报【陷坑受困】；半封闭缺口房直接给出准确缺口坐标
      const sealedBlocks = new Map();
      for (let x = -3; x <= 3; x += 1) {
        for (let z = -3; z <= 3; z += 1) {
          sealedBlocks.set(keyOf(x, 63, z), makeBlock('cobblestone', x, 63, z));
          const isWall = Math.abs(x) === 2 || Math.abs(z) === 2;
          const inside = Math.abs(x) <= 2 && Math.abs(z) <= 2;
          for (let y = 64; y <= 67; y += 1) {
            if (inside && (isWall || y === 66)) {
              sealedBlocks.set(keyOf(x, y, z), makeBlock('oak_planks', x, y, z, { skyLight: 0 }));
            } else {
              sealedBlocks.set(keyOf(x, y, z), makeBlock('air', x, y, z, { skyLight: inside ? 0 : 15 }));
            }
          }
        }
      }
      const sealedBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, yaw: 0, blocks: sealedBlocks });
      const { rt: sealedRt } = await createRt(sealedBot, 'sealed_shelter_no_pit');
      try {
        const sealedView = await sealedRt.renderWorldView();
        assert.ok(sealedView !== null);
        assert.equal(sealedView.includes('脚边八向地形：【陷坑受困】'), false, '封闭掩体绝不得误报【陷坑受困】');
        assert.equal(sealedView.includes('前向/定向延伸视野'), false, '封闭屋内不应输出前向延伸带');
        assert.ok(sealedView.includes('封闭室内空间'), `封闭掩体应友好提示封闭室内空间: ${sealedView}`);
        const sealedObs = await sealedRt.observe({ includeGrid: true });
        assert.ok(Array.isArray(sealedObs.nearMinimap) && sealedObs.nearMinimap.length > 0, '室内按需 mc_observe 仍返回 nearMinimap');
        assert.equal(sealedObs.forwardStrip, undefined, '封闭屋内 mc_observe 应省略户外 forwardStrip');
      } finally {
        await sealedRt.dispose();
      }

      // 半封闭掩体（东墙 x=2, z=0 留 2 格高缺口）应输出确切缺口坐标
      sealedBlocks.set(keyOf(2, 64, 0), makeBlock('air', 2, 64, 0, { skyLight: 12 }));
      sealedBlocks.set(keyOf(2, 65, 0), makeBlock('air', 2, 65, 0, { skyLight: 12 }));
      const gapDiag = diagnoseIndoorStatus(sealedBot, { x: 0.5, y: 64, z: 0.5 });
      assert.equal(gapDiag.status, 'not_enclosed');
      assert.ok(
        gapDiag.openGaps?.some((g) => g.x === 2 && g.z === 0 && g.height === 2),
        `应识别准确缺口 (2,64~65,0): ${JSON.stringify(gapDiag.openGaps)}`,
      );
      assert.ok(gapDiag.summaryCn.includes('(2,64~65,0)'), `室内外摘要应直接标出缺口坐标: ${gapDiag.summaryCn}`);

      // 12e: 高台摔落伤害估算（心数，严禁出现 /20）
      const highMap = new Map();
      for (let x = -4; x <= 4; x += 1) {
        for (let z = -4; z <= 4; z += 1) {
          highMap.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
          for (let y = 64; y <= 75; y += 1) highMap.set(keyOf(x, y, z), makeBlock('air', x, y, z));
          if (Math.abs(x) <= 1 && Math.abs(z) <= 1) {
            highMap.set(keyOf(x, 70, z), makeBlock('oak_planks', x, 70, z));
          }
        }
      }
      // 站 Y=71，跌至 Y=64 为 7 格落差，伤 = 4 点 = 2 颗心
      const perchBot = makePerceptionMockBot({ x: 0.5, y: 71, z: 0.5, health: 20, blocks: highMap });
      const { rt: perchRt } = await createRt(perchBot, 'perch_fall_risk');
      try {
        const perchView = await perchRt.renderWorldView();
        assert.ok(perchView !== null && perchView.includes('直跳约损2颗心'), `高台应提示摔落心数风险: ${perchView}`);
        assert.equal(perchView.includes('/20'), false, '严禁出现 X/20 数值');
      } finally {
        await perchRt.dispose();
      }

      // 12f: 远方视野过滤深层地下洞穴怪物，保留地表远方怪物
      const caveMap = new Map();
      // 地表玩家位置 (0, 70, 0)
      caveMap.set(keyOf(0, 69, 0), makeBlock('grass_block', 0, 69, 0));
      // 地下僵尸在 (50, 40, 0)，头顶 y=42..55 为实心石头且 skyLight=0
      caveMap.set(keyOf(50, 41, 0), makeBlock('cave_air', 50, 41, 0, { skyLight: 0 }));
      for (let y = 42; y <= 55; y += 1) {
        caveMap.set(keyOf(50, y, 0), makeBlock('stone', 50, y, 0, { skyLight: 0 }));
      }
      // 地表狼在 (0, 70, 45)，头顶露天空
      caveMap.set(keyOf(0, 71, 45), makeBlock('air', 0, 71, 45, { skyLight: 15 }));
      caveMap.set(keyOf(0, 72, 45), makeBlock('air', 0, 72, 45, { skyLight: 15 }));
      const caveBot = makePerceptionMockBot({ x: 0.5, y: 70, z: 0.5, blocks: caveMap });
      const farGroups = summarizeFarEntities(
        [
          { id: 1, type: 'mob', name: 'zombie', displayName: 'zombie', category: 'hostileMob', position: { x: 50.5, y: 40, z: 0.5 } },
          { id: 2, type: 'mob', name: 'cow', displayName: 'cow', category: 'animal', position: { x: 0.5, y: 70, z: 45.5 } },
        ],
        caveBot,
        { x: 0.5, y: 70, z: 0.5 },
      );
      assert.equal(farGroups.some((g) => g.bucket === 'hostile'), false, '深层地下洞穴怪物应从远方概览中过滤');
      assert.equal(farGroups.some((g) => g.bucket === 'passive_land'), true, '地表远方生物应正常保留');

      // 12h: 背包可建方块总量汇总
      const invLine = formatMcInventoryFullText({
        emptySlots: 28,
        totalSlots: 36,
        tools: [],
        items: [
          { name: 'oak_planks', count: 24 },
          { name: 'cobblestone', count: 16 },
          { name: 'oak_log', count: 5 },
        ],
        keyMaterials: {
          logs: 5,
          planks: 24,
          sticks: 0,
          cobblestone: 16,
          ironIngots: 0,
          coal: 0,
          diamonds: 0,
          safeFoodCount: 0,
        },
      });
      assert.ok(invLine.includes('可建方块约40(原木可合+20木板)'), `背包摘要应含可建方块汇总: ${invLine}`);
    });

    await test('13. 实体反透视与公平配额：3D DDA 视线遮挡、大挑高/同高度山洞过滤、玻璃透视、远方羊群配额与 hostile_nearby 防误触', async () => {
      // 13a. MC 1.21 高挑溶洞（岩顶距怪 > 14 格且 skyLight=0）+ 同高度山体山洞（ey=65 vs selfY=67, stone 盖顶 + skyLight=0）
      const cave2Map = new Map();
      cave2Map.set(keyOf(0, 66, 0), makeBlock('grass_block', 0, 66, 0, { skyLight: 15 }));
      // 高挑溶洞苦力怕在 (40, 30, 0)，洞顶石头在 y=52..54（dy=22..24 > 14）
      cave2Map.set(keyOf(40, 31, 0), makeBlock('cave_air', 40, 31, 0, { skyLight: 0 }));
      cave2Map.set(keyOf(40, 52, 0), makeBlock('stone', 40, 52, 0, { skyLight: 0 }));
      cave2Map.set(keyOf(40, 53, 0), makeBlock('deepslate', 40, 53, 0, { skyLight: 0 }));
      // 同高度山体封闭山洞蜘蛛在 (-30, 65, 0)，山体石头在 y=68..69 且 skyLight=0
      cave2Map.set(keyOf(-30, 66, 0), makeBlock('cave_air', -30, 66, 0, { skyLight: 0 }));
      cave2Map.set(keyOf(-30, 68, 0), makeBlock('stone', -30, 68, 0, { skyLight: 0 }));
      cave2Map.set(keyOf(-30, 69, 0), makeBlock('dirt', -30, 69, 0, { skyLight: 0 }));
      // 河对岸地表羊在 (0, 67, -55)，头顶露天
      cave2Map.set(keyOf(0, 68, -55), makeBlock('air', 0, 68, -55, { skyLight: 15 }));
      const cave2Bot = makePerceptionMockBot({ x: 0.5, y: 67, z: 0.5, blocks: cave2Map });
      const cave2Entities = [
        { id: 10, type: 'mob', name: 'creeper', displayName: 'creeper', category: 'hostileMob', position: { x: 40.5, y: 30, z: 0.5 }, distance: 54 },
        { id: 11, type: 'mob', name: 'spider', displayName: 'spider', category: 'hostileMob', position: { x: -29.5, y: 65, z: 0.5 }, distance: 30 },
        { id: 12, type: 'mob', name: 'sheep', displayName: 'sheep', category: 'animal', position: { x: 0.5, y: 67, z: -54.5 }, distance: 55 },
      ];
      const farCave2 = summarizeFarEntities(cave2Entities, cave2Bot, { x: 0.5, y: 67, z: 0.5 }, { dimension: 'overworld' });
      assert.equal(farCave2.some((g) => g.bucket === 'hostile'), false, '高挑溶洞苦力怕与同高度山体洞蜘蛛均须被过滤');
      assert.equal(farCave2.some((g) => g.bucket === 'passive_land'), true, '地表羊须保留在远方视野中');
      const nearCave2 = enrichObservedEntities(
        [cave2Entities[1]],
        cave2Bot,
        { x: 0.5, y: 67, z: 0.5 },
        { dimension: 'overworld' },
      );
      assert.equal(nearCave2.length, 0, '31 格同高度封闭山洞蜘蛛也不得泄露到近场实体');

      // 13b. 定向细看 + 近场图垂直反透视：地表 grass(5,63,0) 下方 Y=18 骷髅绝不得穿透显示为直视实体
      const vertMap = new Map();
      for (let x = -2; x <= 14; x += 1) {
        for (let z = -4; z <= 4; z += 1) {
          vertMap.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z, { skyLight: 15 }));
          for (let y = 64; y <= 68; y += 1) {
            vertMap.set(keyOf(x, y, z), makeBlock('air', x, y, z, { skyLight: 15 }));
          }
          for (let y = 18; y <= 62; y += 1) {
            vertMap.set(keyOf(x, y, z), makeBlock('stone', x, y, z, { skyLight: 0 }));
          }
        }
      }
      const deepSkel = {
        id: 20,
        type: 'mob',
        name: 'skeleton',
        displayName: 'skeleton',
        category: 'hostileMob',
        position: { x: 5.5, y: 18, z: 0.5 },
        distance: 46,
      };
      const vertBot = makePerceptionMockBot({
        x: 0.5,
        y: 64,
        z: 0.5,
        yaw: -Math.PI / 2,
        blocks: vertMap,
        entities: [deepSkel],
      });
      const { rt: vertRt } = await createRt(vertBot, 'vertical_xray_guard');
      try {
        const obsDir = await vertRt.observe({ direction: 'east', includeGrid: true, lookDepth: 12, lookWidth: 7 });
        assert.equal(obsDir.directionalView?.visibleEntities.length, 0, '地下 Y=18 骷髅不得穿过草坪进入 directionalView.visibleEntities');
        assert.equal(obsDir.directionalView?.summaryCn.includes('直视实体'), false, '地下 Y=18 骷髅不得写入直视实体要点');
        const mapGridRows = (obsDir.nearMinimap ?? []).filter((l) => l.trimStart().startsWith('z=')).join('\n');
        assert.equal(mapGridRows.includes('M'), false, '地下 Y=18 骷髅不得在 nearMinimap 网格上标 M');

        // hostile_nearby watch event 也不得被脚下地洞骷髅/苦力怕误触中断
        const watchTrigger = evaluateTickWatchEvents(
          [{ kind: 'hostile_nearby', distance: 12 }],
          { timeOfDay: null, isRaining: false, itemCounts: new Map(), registeredAtMs: 0 },
          {
            vitals: { health: 20, food: 20, oxygen: 20, position: { x: 0.5, y: 64, z: 0.5 }, inWater: false },
            extras: { dimension: 'overworld', timeOfDay: 6000, isRaining: false },
            observed: [
              { handle: '21', displayName: 'creeper', category: 'hostileMob', position: { x: 1.5, y: 55, z: 0.5 }, distance: 9 },
            ],
            inventory: null,
            bot: vertBot,
            nowMs: 5000,
          },
        );
        assert.equal(watchTrigger, null, '隔着完整地面岩层的地下苦力怕不得触发 hostile_nearby 队列中断');
      } finally {
        await vertRt.dispose();
      }

      // 13c. 封闭木板屋屏蔽户外怪 + 换玻璃窗后可透视看到 + 玩家/旁观者始终可感知
      const houseMap = new Map();
      for (let x = -4; x <= 12; x += 1) {
        for (let z = -4; z <= 4; z += 1) {
          houseMap.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z, { skyLight: 15 }));
          const inside = Math.abs(x) <= 2 && Math.abs(z) <= 2;
          const isWall = Math.abs(x) === 2 || Math.abs(z) === 2;
          for (let y = 64; y <= 67; y += 1) {
            if (inside && (isWall || y === 66)) {
              houseMap.set(keyOf(x, y, z), makeBlock('oak_planks', x, y, z, { skyLight: 0 }));
            } else {
              houseMap.set(keyOf(x, y, z), makeBlock('air', x, y, z, { skyLight: inside ? 0 : 15 }));
            }
          }
        }
      }
      const outsideEntities = [
        { handle: '30', displayName: 'creeper', category: 'hostileMob', position: { x: 8.5, y: 64, z: 0.5 }, distance: 8 },
        { handle: '31', displayName: 'sheep', category: 'animal', position: { x: 8.5, y: 64, z: 1.5 }, distance: 8.1 },
        { handle: '32', displayName: 'IriskaDev', category: 'player', position: { x: 8.5, y: 65, z: 0.5 }, distance: 8, gamemode: 'spectator', isSpectator: true },
      ];
      const houseBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: houseMap });
      const sealedView = enrichObservedEntities(outsideEntities, houseBot, { x: 0.5, y: 64, z: 0.5 });
      assert.deepEqual(
        sealedView.map((e) => e.name),
        ['IriskaDev'],
        '无窗封闭木屋应遮蔽屋外苦力怕和羊，但始终保留玩家/旁观者感知',
      );
      // 在东墙 x=2, z=0, y=65 开一格玻璃窗
      houseMap.set(keyOf(2, 65, 0), makeBlock('glass_pane', 2, 65, 0, { skyLight: 8 }));
      const windowView = enrichObservedEntities(outsideEntities, houseBot, { x: 0.5, y: 64, z: 0.5 });
      assert.equal(windowView.some((e) => e.name === 'creeper'), true, '隔玻璃窗直线可见的屋外苦力怕应可感知');
      assert.equal(windowView.some((e) => e.name === 'sheep'), true, '隔玻璃窗直线可见的屋外羊应可感知');

      // 13d. 同洞窟无遮挡清晰视线：即使 skyLight=0，同一洞腔内的僵尸仍正常可见
      const sameCaveMap = new Map();
      for (let x = 0; x <= 12; x += 1) {
        for (let z = -1; z <= 1; z += 1) {
          sameCaveMap.set(keyOf(x, 30, z), makeBlock('deepslate', x, 30, z, { skyLight: 0 }));
          for (let y = 31; y <= 34; y += 1) {
            sameCaveMap.set(keyOf(x, y, z), makeBlock('cave_air', x, y, z, { skyLight: 0 }));
          }
          sameCaveMap.set(keyOf(x, 35, z), makeBlock('deepslate', x, 35, z, { skyLight: 0 }));
        }
      }
      const sameCaveBot = makePerceptionMockBot({ x: 0.5, y: 31, z: 0.5, blocks: sameCaveMap });
      const sameCaveRes = enrichObservedEntities(
        [{ handle: '40', displayName: 'zombie', category: 'hostileMob', position: { x: 10.5, y: 31, z: 0.5 }, distance: 10 }],
        sameCaveBot,
        { x: 0.5, y: 31, z: 0.5 },
        { dimension: 'overworld' },
      );
      assert.equal(sameCaveRes.length, 1, '同一开放洞穴无遮挡视线内的僵尸必须正常可见');

      // 13e. 远方视野公平配额：6 组地表敌怪 + 2 组地表羊/鸡时，不得让敌怪占满 8 席挤掉羊/鸡
      const surfaceBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5 });
      const quotaInput = [
        { handle: 'h1', displayName: 'zombie', category: 'hostileMob', position: { x: 40, y: 64, z: 0 }, distance: 40 },
        { handle: 'h2', displayName: 'skeleton', category: 'hostileMob', position: { x: -40, y: 64, z: 0 }, distance: 40 },
        { handle: 'h3', displayName: 'creeper', category: 'hostileMob', position: { x: 0, y: 64, z: 40 }, distance: 40 },
        { handle: 'h4', displayName: 'spider', category: 'hostileMob', position: { x: 0, y: 64, z: -40 }, distance: 40 },
        { handle: 'h5', displayName: 'enderman', category: 'hostileMob', position: { x: 35, y: 64, z: 35 }, distance: 50 },
        { handle: 'h6', displayName: 'witch', category: 'hostileMob', position: { x: -35, y: 64, z: -35 }, distance: 50 },
        { handle: 'a1', displayName: 'sheep', category: 'animal', position: { x: 0, y: 64, z: -65 }, distance: 65 },
        { handle: 'a2', displayName: 'chicken', category: 'animal', position: { x: -50, y: 64, z: 50 }, distance: 70 },
      ];
      const quotaFar = summarizeFarEntities(quotaInput, surfaceBot, { x: 0.5, y: 64, z: 0.5 });
      assert.equal(quotaFar.length, 8);
      assert.equal(quotaFar.some((g) => g.label === '羊'), true, '远方视野不得因 6 组敌怪挤掉羊');
      assert.equal(quotaFar.some((g) => g.label === '鸡'), true, '远方视野不得因 6 组敌怪挤掉鸡');

      // 13f. 实心终点拒透视 + 地图(minimap/directional)与 player_nearby 屏蔽旁观者
      const opaqueMap = new Map();
      for (let x = -4; x <= 12; x += 1) {
        for (let z = -4; z <= 4; z += 1) {
          opaqueMap.set(keyOf(x, 63, z), makeBlock('stone', x, 63, z));
        }
      }
      // 将苦力怕整个包在 x=4, z=0 的 y=64,65,66 实心石头内
      opaqueMap.set(keyOf(4, 64, 0), makeBlock('stone', 4, 64, 0));
      opaqueMap.set(keyOf(4, 65, 0), makeBlock('stone', 4, 65, 0));
      opaqueMap.set(keyOf(4, 66, 0), makeBlock('stone', 4, 66, 0));
      const opaqueBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: opaqueMap });
      const opaqueReader = createCachedBlockReader(opaqueBot);
      assert.equal(
        hasEntityLineOfSight(opaqueReader, { x: 0.5, y: 64, z: 0.5 }, { x: 4.5, y: 64, z: 0.5 }),
        false,
        '实体完全嵌在不透明实心方块内时，hasEntityLineOfSight 必须返回 false',
      );

      const mapEntities = [
        { bucket: 'player', displayName: 'SpecPlayer', position: { x: 3.5, y: 64, z: 0.5 }, distance: 3, dy: 0, isSpectator: true },
        { bucket: 'player', displayName: 'CoopPlayer', position: { x: 5.5, y: 64, z: 1.5 }, distance: 5, dy: 0, isSpectator: false },
      ];
      const minimapSpec = buildNearMinimap(opaqueBot, { x: 0.5, y: 64, z: 0.5 }, mapEntities, { radius: 6 });
      const centerRow = minimapSpec.rows[6];
      assert.equal(centerRow.includes('P'), false, '近场小地图不得绘制旁观者玩家 P 标记');
      assert.equal(minimapSpec.rows.join('\n').includes('P'), true, '近场小地图应保留生存同玩玩家 P 标记');

      const dirEast = resolveDirectionVector({ direction: 'east', yaw: 0, origin: { x: 0.5, y: 64, z: 0.5 } });
      const dirViewSpec = buildDirectionalFineView(opaqueBot, { x: 0.5, y: 64, z: 0.5 }, {
        dir: dirEast,
        startDist: 1,
        endDist: 10,
        width: 7,
        entities: mapEntities,
      });
      assert.equal(
        dirViewSpec.visibleEntities.some((e) => e.displayName === 'SpecPlayer'),
        false,
        '方向窄视野条不得列出旁观者玩家',
      );
      assert.equal(
        dirViewSpec.visibleEntities.some((e) => e.displayName === 'CoopPlayer'),
        true,
        '方向窄视野条应保留普通生存玩家',
      );

      const watchSpecOnly = evaluateTickWatchEvents(
        [{ kind: 'player_nearby', distance: 16 }],
        { timeOfDay: null, isRaining: false, itemCounts: new Map(), registeredAtMs: 0 },
        {
          vitals: { health: 20, food: 20, oxygen: 20, position: { x: 0.5, y: 64, z: 0.5 }, inWater: false },
          extras: { dimension: 'overworld', timeOfDay: 6000, isRaining: false },
          observed: [
            { handle: '90', displayName: 'SpecPlayer', category: 'player', position: { x: 3.5, y: 64, z: 0.5 }, distance: 3, gamemode: 'spectator', isSpectator: true },
          ],
          inventory: null,
          bot: opaqueBot,
          nowMs: 6000,
        },
      );
      assert.equal(watchSpecOnly, null, '未指定 playerName 时 player_nearby 必须忽略旁观者玩家');

      const watchNamedSpec = evaluateTickWatchEvents(
        [{ kind: 'player_nearby', distance: 16, playerName: 'SpecPlayer' }],
        { timeOfDay: null, isRaining: false, itemCounts: new Map(), registeredAtMs: 0 },
        {
          vitals: { health: 20, food: 20, oxygen: 20, position: { x: 0.5, y: 64, z: 0.5 }, inWater: false },
          extras: { dimension: 'overworld', timeOfDay: 6000, isRaining: false },
          observed: [
            { handle: '90', displayName: 'SpecPlayer', category: 'player', position: { x: 3.5, y: 64, z: 0.5 }, distance: 3, gamemode: 'spectator', isSpectator: true },
          ],
          inventory: null,
          bot: opaqueBot,
          nowMs: 6000,
        },
      );
      assert.equal(watchNamedSpec?.kind, 'player_nearby', '显式按 playerName 点名监听时仍应允许命中');
    });

    await test('14. 定向视野水/岩浆表面 Y 坐标对齐真实流体方块顶层 + 最近风险选点 + 屏蔽地下埋藏岩浆', async () => {
      const makeGridWorld = () => {
        const blocks = new Map();
        for (let x = -4; x <= 14; x += 1) {
          for (let z = -6; z <= 6; z += 1) {
            for (let y = 60; y <= 78; y += 1) {
              blocks.set(keyOf(x, y, z), makeBlock('air', x, y, z, { skyLight: 15 }));
            }
          }
        }
        return blocks;
      };

      // 14a. 下沉 1 格湖面：bot 站 y=74 (踩 y=73)，岸边降到 y=72 湖水，正前方 x=4,z=0 更近，侧边 x=5..8,z=-3..3 也有水
      const sunkenBlocks = makeGridWorld();
      for (let x = -4; x <= 14; x += 1) {
        for (let z = -6; z <= 6; z += 1) {
          if (x <= 3) {
            sunkenBlocks.set(keyOf(x, 73, z), makeBlock('grass_block', x, 73, z));
          } else if (x >= 5 && x <= 8 && Math.abs(z) <= 3) {
            sunkenBlocks.set(keyOf(x, 71, z), makeBlock('dirt', x, 71, z));
            sunkenBlocks.set(keyOf(x, 72, z), makeBlock('water', x, 72, z));
          } else {
            sunkenBlocks.set(keyOf(x, 72, z), makeBlock('grass_block', x, 72, z));
          }
        }
      }
      // 在正前方 (4, 72, 0) 放一格更近的湖水
      sunkenBlocks.set(keyOf(4, 71, 0), makeBlock('dirt', 4, 71, 0));
      sunkenBlocks.set(keyOf(4, 72, 0), makeBlock('water', 4, 72, 0));

      const sunkenBot = makePerceptionMockBot({ x: 0.5, y: 74, z: 0.5, yaw: -Math.PI / 2, blocks: sunkenBlocks });
      const { rt: sunkenRt } = await createRt(sunkenBot, 'fluid_y_sunken');
      try {
        const obsSunken = await sunkenRt.observe({ direction: 'east', lookDepth: 12, lookWidth: 9 });
        const waterHaz = obsSunken.directionalView?.hazards?.find((h) => h.kind === 'water');
        assert.ok(waterHaz, '下沉湖面应报出水域 hazard');
        assert.equal(waterHaz.pos.y, 72, `水域 Y 应为真实水方块层 72，不得高报成空气层 73: ${JSON.stringify(waterHaz)}`);
        assert.equal(waterHaz.pos.x, 4, `水域选点应取最近水格 x=4，不得被上边界行抢先: ${JSON.stringify(waterHaz)}`);
        assert.equal(waterHaz.pos.z, 0, `水域选点应取最近水格 z=0: ${JSON.stringify(waterHaz)}`);
        assert.ok(
          obsSunken.directionalView?.summaryCn.includes('水域@(4,72,0)'),
          `定向视野摘要应输出 水域@(4,72,0): ${obsSunken.directionalView?.summaryCn}`,
        );
      } finally {
        await sunkenRt.dispose();
      }

      // 14b. 与岸同高水面：bot 站 y=64 (踩 y=63)，水在 y=63
      const flushBlocks = makeGridWorld();
      for (let x = -4; x <= 14; x += 1) {
        for (let z = -6; z <= 6; z += 1) {
          if (x >= 4 && x <= 6 && Math.abs(z) <= 1) {
            flushBlocks.set(keyOf(x, 62, z), makeBlock('sand', x, 62, z));
            flushBlocks.set(keyOf(x, 63, z), makeBlock('water', x, 63, z));
          } else {
            flushBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
          }
        }
      }
      const flushBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, yaw: -Math.PI / 2, blocks: flushBlocks });
      const { rt: flushRt } = await createRt(flushBot, 'fluid_y_flush');
      try {
        const obsFlush = await flushRt.observe({ direction: 'east', lookDepth: 10, lookWidth: 7 });
        const waterHaz = obsFlush.directionalView?.hazards?.find((h) => h.kind === 'water');
        assert.ok(waterHaz);
        assert.equal(waterHaz.pos.y, 63, `齐岸水面应报水方块本身 Y=63: ${JSON.stringify(waterHaz)}`);
      } finally {
        await flushRt.dispose();
      }

      // 14c. 暴露岩浆报真实 Y=62；被石墙/地面完全封顶掩埋的地下岩浆不得穿透泄露
      const lavaBlocks = makeGridWorld();
      for (let x = -4; x <= 14; x += 1) {
        for (let z = -6; z <= 6; z += 1) {
          lavaBlocks.set(keyOf(x, 63, z), makeBlock('stone', x, 63, z, { skyLight: 0 }));
        }
      }
      lavaBlocks.set(keyOf(3, 61, 0), makeBlock('stone', 3, 61, 0, { skyLight: 0 }));
      lavaBlocks.set(keyOf(3, 62, 0), makeBlock('lava', 3, 62, 0));
      lavaBlocks.set(keyOf(3, 63, 0), makeBlock('air', 3, 63, 0));
      const exposedLavaBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, yaw: -Math.PI / 2, blocks: lavaBlocks });
      const { rt: exposedLavaRt } = await createRt(exposedLavaBot, 'fluid_y_lava_exposed');
      try {
        const obsLava = await exposedLavaRt.observe({ direction: 'east', lookDepth: 10, lookWidth: 7 });
        const lavaHaz = obsLava.directionalView?.hazards?.find((h) => h.kind === 'lava');
        assert.ok(lavaHaz);
        assert.equal(lavaHaz.pos.y, 62, `暴露岩浆应报岩浆方块 Y=62: ${JSON.stringify(lavaHaz)}`);
      } finally {
        await exposedLavaRt.dispose();
      }

      const buriedBlocks = makeGridWorld();
      for (let x = -4; x <= 14; x += 1) {
        for (let z = -6; z <= 6; z += 1) {
          buriedBlocks.set(keyOf(x, 63, z), makeBlock('stone', x, 63, z, { skyLight: 0 }));
        }
      }
      // 距离 1 格的前方石柱下方 y=62 埋着岩浆，上方 y=64..66 全是实心石头
      buriedBlocks.set(keyOf(1, 62, 0), makeBlock('lava', 1, 62, 0));
      for (let y = 63; y <= 66; y += 1) {
        buriedBlocks.set(keyOf(1, y, 0), makeBlock('stone', 1, y, 0, { skyLight: 0 }));
      }
      // 矮坎 (1,64,-2) 后方 dy=0 (2,64,-2) 与 dy=1 (2,65,-2) 被石顶封死的岩浆，以及 y=62+单格空气y=63+石顶y=64 封闭夹层岩浆 (3,62,2)
      buriedBlocks.set(keyOf(1, 64, -2), makeBlock('stone', 1, 64, -2, { skyLight: 0 }));
      buriedBlocks.set(keyOf(2, 64, -2), makeBlock('lava', 2, 64, -2));
      buriedBlocks.set(keyOf(2, 65, -2), makeBlock('lava', 2, 65, -2));
      for (let y = 66; y <= 70; y += 1) {
        buriedBlocks.set(keyOf(2, y, -2), makeBlock('stone', 2, y, -2, { skyLight: 0 }));
      }
      buriedBlocks.set(keyOf(3, 62, 2), makeBlock('lava', 3, 62, 2));
      buriedBlocks.set(keyOf(3, 63, 2), makeBlock('air', 3, 63, 2, { skyLight: 0 }));
      for (let y = 64; y <= 68; y += 1) {
        buriedBlocks.set(keyOf(3, y, 2), makeBlock('stone', 3, y, 2, { skyLight: 0 }));
      }
      const buriedBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, yaw: -Math.PI / 2, blocks: buriedBlocks });
      const { rt: buriedRt } = await createRt(buriedBot, 'fluid_y_lava_buried');
      try {
        const obsBuried = await buriedRt.observe({ direction: 'east', lookDepth: 8, lookWidth: 7 });
        assert.equal(
          obsBuried.directionalView?.hazards?.some((h) => h.kind === 'lava'),
          false,
          `石壁封顶掩埋的地下岩浆（含 dy=0/1 及单格夹层）绝不得穿透泄露: ${JSON.stringify(obsBuried.directionalView?.hazards)}`,
        );
      } finally {
        await buriedRt.dispose();
      }

      // 14d. 多层水柱（含起步 y=63 延伸至 y=66，以及高瀑布起步 dy=+2 y=66 延伸至 y=75）：均应报出正确顶面/水体
      const tallWaterBlocks = makeGridWorld();
      for (let x = -4; x <= 14; x += 1) {
        for (let z = -6; z <= 6; z += 1) {
          tallWaterBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
        }
      }
      for (let y = 63; y <= 66; y += 1) {
        tallWaterBlocks.set(keyOf(4, y, 0), makeBlock('water', 4, y, 0));
      }
      const tallBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, yaw: -Math.PI / 2, blocks: tallWaterBlocks });
      const { rt: tallRt } = await createRt(tallBot, 'fluid_y_waterfall');
      try {
        const obsTall = await tallRt.observe({ direction: 'east', lookDepth: 10, lookWidth: 7 });
        const waterHaz = obsTall.directionalView?.hazards?.find((h) => h.kind === 'water');
        assert.ok(waterHaz);
        assert.equal(waterHaz.pos.y, 66, `多层水柱应上报顶面水方块 Y=66: ${JSON.stringify(waterHaz)}`);
      } finally {
        await tallRt.dispose();
      }

      const highWaterfallBlocks = makeGridWorld();
      for (let x = -4; x <= 14; x += 1) {
        for (let z = -6; z <= 6; z += 1) {
          highWaterfallBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
        }
      }
      highWaterfallBlocks.set(keyOf(4, 64, 0), makeBlock('stone', 4, 64, 0));
      highWaterfallBlocks.set(keyOf(4, 65, 0), makeBlock('stone', 4, 65, 0));
      for (let y = 66; y <= 75; y += 1) {
        highWaterfallBlocks.set(keyOf(4, y, 0), makeBlock('water', 4, y, 0));
      }
      const highFallBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, yaw: -Math.PI / 2, blocks: highWaterfallBlocks });
      const { rt: highFallRt } = await createRt(highFallBot, 'fluid_y_high_waterfall');
      try {
        const obsHigh = await highFallRt.observe({ direction: 'east', lookDepth: 10, lookWidth: 7 });
        const waterHaz = obsHigh.directionalView?.hazards?.find((h) => h.kind === 'water');
        assert.ok(waterHaz, `高位瀑布应被识别为水域，不得误报为陡崖: ${JSON.stringify(obsHigh.directionalView?.hazards)}`);
        assert.equal(waterHaz.pos.y, 75, `高位瀑布顶面水方块应为 Y=75: ${JSON.stringify(waterHaz)}`);
      } finally {
        await highFallRt.dispose();
      }
    });

    await test('15. 耕地干湿(moisture)与作物阶段(age/matureAge/光照)客观事实感知及反透视保护', async () => {
      // 15a. 湿润/干燥耕地 + 未熟低光小麦(age=1,skyLight=6) + 成熟小麦(age=7) + 甜浆果(age=3/3)
      const farmBlocks = new Map();
      for (let x = -4; x <= 8; x += 1) {
        for (let z = -4; z <= 4; z += 1) {
          farmBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z, { skyLight: 15 }));
          for (let y = 64; y <= 68; y += 1) {
            farmBlocks.set(keyOf(x, y, z), makeBlock('air', x, y, z, { skyLight: 15 }));
          }
        }
      }
      farmBlocks.set(keyOf(2, 63, 0), makeBlock('farmland', 2, 63, 0, { properties: { moisture: 0 } }));
      farmBlocks.set(keyOf(3, 63, 0), makeBlock('farmland', 3, 63, 0, { properties: { moisture: 7 } }));
      farmBlocks.set(keyOf(2, 64, 0), makeBlock('wheat', 2, 64, 0, { properties: { age: 1 }, skyLight: 6, light: 0 }));
      farmBlocks.set(keyOf(3, 64, 0), makeBlock('wheat', 3, 64, 0, { properties: { age: 7 }, skyLight: 15, light: 0 }));
      farmBlocks.set(keyOf(1, 64, 1), makeBlock('sweet_berry_bush', 1, 64, 1, { properties: { age: 3 }, skyLight: 15, light: 0 }));

      // 隔实心石墙后的隐藏耕地与小麦 + 地底埋藏耕地，均绝不得泄露进 farmSummary 或 renderWorldView
      for (let y = 64; y <= 66; y += 1) {
        for (let z = -3; z <= -1; z += 1) {
          farmBlocks.set(keyOf(4, y, z), makeBlock('stone', 4, y, z, { skyLight: 0 }));
        }
      }
      farmBlocks.set(keyOf(6, 63, -2), makeBlock('farmland', 6, 63, -2, { properties: { moisture: 0 } }));
      farmBlocks.set(keyOf(6, 64, -2), makeBlock('wheat', 6, 64, -2, { properties: { age: 4 }, skyLight: 0 }));
      farmBlocks.set(keyOf(1, 62, -1), makeBlock('farmland', 1, 62, -1, { properties: { moisture: 0 } }));
      farmBlocks.set(keyOf(1, 63, -1), makeBlock('stone', 1, 63, -1, { skyLight: 0 }));

      const farmBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, yaw: -Math.PI / 2, blocks: farmBlocks });
      const { rt: farmRt } = await createRt(farmBot, 'farm_fact_perception');
      try {
        const obs = await farmRt.observe({ includeBlocks: true });
        const dryHit = obs.nearbyBlocks.find((b) => b.name === 'farmland' && b.position.x === 2);
        const wetHit = obs.nearbyBlocks.find((b) => b.name === 'farmland' && b.position.x === 3);
        const youngWheat = obs.nearbyBlocks.find((b) => b.name === 'wheat' && b.position.x === 2);
        const matureWheat = obs.nearbyBlocks.find((b) => b.name === 'wheat' && b.position.x === 3);
        const berryHit = obs.nearbyBlocks.find((b) => b.name === 'sweet_berry_bush' && b.position.x === 1);

        assert.equal(dryHit?.moisture, 0);
        assert.equal(dryHit?.hydrated, false);
        assert.equal(wetHit?.moisture, 7);
        assert.equal(wetHit?.hydrated, true);
        assert.equal(youngWheat?.age, 1);
        assert.equal(youngWheat?.matureAge, 7);
        assert.equal(youngWheat?.maxAge, 7);
        assert.equal(youngWheat?.mature, false);
        assert.equal(youngWheat?.skyLight, 6);
        assert.equal(youngWheat?.blockLight, 0);
        assert.equal(matureWheat?.age, 7);
        assert.equal(matureWheat?.mature, true);
        assert.equal(berryHit?.age, 3);
        assert.equal(berryHit?.matureAge, 2);
        assert.equal(berryHit?.maxAge, 3);
        assert.equal(berryHit?.mature, true);

        const summary = obs.localGeometry.farmSummary;
        assert.ok(summary, '有可见耕地/作物时应返回 farmSummary');
        assert.equal(summary.farmlandTotal, 2, '墙后/地下埋藏耕地绝不得计入 farmlandTotal');
        assert.equal(summary.farmlandHydrated, 1);
        assert.equal(summary.farmlandDry, 1);
        const wheatSum = summary.crops.find((c) => c.name === 'wheat');
        assert.ok(wheatSum);
        assert.equal(wheatSum.total, 2, '墙后隐藏小麦绝不得计入 total');
        assert.equal(wheatSum.mature, 1);
        assert.equal(wheatSum.immature, 1);
        assert.equal(wheatSum.minAge, 1);
        assert.equal(wheatSum.maxAgeObserved, 7);
        assert.equal(wheatSum.lowLightCount, 1);

        const viewA = await farmRt.renderWorldView();
        const viewB = await farmRt.renderWorldView();
        assert.equal(viewA, viewB, 'renderWorldView 含农田摘要时仍须字节级确定性一致');
        assert.ok(viewA.includes('近处农田：耕地2格(湿润1/干燥1)'), `应输出耕地干湿计数: ${viewA}`);
        assert.ok(viewA.includes('小麦2株(成熟1/生长中1,阶段1~7/7,低光(<9)1株)'), `应输出小麦阶段与低光计数: ${viewA}`);
        assert.ok(viewA.includes('甜浆果丛1株(成熟1/生长中0,阶段3/3)'), `应输出浆果阶段计数: ${viewA}`);
      } finally {
        await farmRt.dispose();
      }

      // 15b. 缺失/无效 moisture / age 属性不得伪造 0；metadata 回退；混合已知/未知聚合
      const sparseBlocks = new Map();
      for (let x = -2; x <= 5; x += 1) {
        for (let z = -2; z <= 3; z += 1) {
          sparseBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
          sparseBlocks.set(keyOf(x, 64, z), makeBlock('air', x, 64, z));
        }
      }
      sparseBlocks.set(keyOf(2, 63, 0), makeBlock('farmland', 2, 63, 0, { properties: { moisture: null } }));
      sparseBlocks.set(keyOf(3, 63, 0), makeBlock('farmland', 3, 63, 0, { metadata: 4 }));
      sparseBlocks.set(keyOf(2, 64, 0), makeBlock('wheat', 2, 64, 0, { properties: { age: '' } }));
      sparseBlocks.set(keyOf(3, 64, 0), makeBlock('wheat', 3, 64, 0, { metadata: 5, skyLight: 15, light: 0 }));
      sparseBlocks.set(keyOf(2, 64, 1), makeBlock('nether_wart', 2, 64, 1, { properties: { age: 3 }, skyLight: 0, light: 0 }));
      const sparseBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: sparseBlocks });
      const { rt: sparseRt } = await createRt(sparseBot, 'farm_missing_props');
      try {
        const obsSparse = await sparseRt.observe({ includeBlocks: true });
        const sparseFarm = obsSparse.nearbyBlocks.find((b) => b.name === 'farmland' && b.position.x === 2);
        const metaFarm = obsSparse.nearbyBlocks.find((b) => b.name === 'farmland' && b.position.x === 3);
        const sparseWheat = obsSparse.nearbyBlocks.find((b) => b.name === 'wheat' && b.position.x === 2);
        const metaWheat = obsSparse.nearbyBlocks.find((b) => b.name === 'wheat' && b.position.x === 3);
        const wartHit = obsSparse.nearbyBlocks.find((b) => b.name === 'nether_wart');

        assert.equal(sparseFarm?.moisture, undefined, 'moisture=null 时不得伪造 0');
        assert.equal(sparseFarm?.hydrated, undefined);
        assert.equal(metaFarm?.moisture, 4, '应支持纯 metadata 回退解析 moisture=4');
        assert.equal(metaFarm?.hydrated, true);
        assert.equal(sparseWheat?.age, undefined, 'age="" 时不得伪造 0');
        assert.equal(sparseWheat?.mature, undefined);
        assert.equal(metaWheat?.age, 5, '应支持纯 metadata 回退解析 age=5');
        assert.equal(metaWheat?.mature, false);
        assert.equal(wartHit?.age, 3, 'nether_wart age=3 应透出');
        assert.equal(wartHit?.mature, true, 'nether_wart age=3 应判定为成熟');
        const wartVisibleHit = obsSparse.localGeometry.visibleBlocks.find((b) => b.name === 'nether_wart');
        const wartSummaryHit = obsSparse.localGeometry.farmSummary?.crops.find((c) => c.name === 'nether_wart');
        assert.equal(wartVisibleHit?.label, '下界疣', 'visibleBlocks 中 nether_wart 必须输出中文名');
        assert.equal(wartSummaryHit?.label, '下界疣', 'farmSummary.crops 中 nether_wart 必须输出中文名');
        const sparseView = await sparseRt.renderWorldView();
        assert.ok(sparseView.includes('耕地2格(湿润1/干燥0/未知1)'), `应输出混合未知耕地计数: ${sparseView}`);
        assert.ok(sparseView.includes('小麦2株(成熟0/生长中1/未知1,阶段5/7)'), `应输出混合未知作物计数: ${sparseView}`);
        assert.ok(sparseView.includes('下界疣1株(成熟1/生长中0,阶段3/3)'), `下界疣光=0 不得误报低光: ${sparseView}`);
        assert.equal(sparseView.includes('nether wart'), false);
      } finally {
        await sparseRt.dispose();
      }

      // 15c. 真实 Mineflayer 单中心射线 canSeeBlock 返回 false 时，allowExposedFace 仍须看见 2+ 格远暴露耕地，同时屏蔽屋顶/矮墙后/对角闭室耕地
      const mfBlocks = new Map();
      for (let x = -3; x <= 6; x += 1) {
        for (let z = -4; z <= 4; z += 1) {
          mfBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
          mfBlocks.set(keyOf(x, 64, z), makeBlock('air', x, 64, z));
          mfBlocks.set(keyOf(x, 65, z), makeBlock('air', x, 65, z));
          mfBlocks.set(keyOf(x, 66, z), makeBlock('air', x, 66, z));
        }
      }
      // 平坦开放耕地 (2,63,0) 与 (3,63,0)：模拟 mineflayer canSeeBlock 仅测 (x+0.5,y+0.5,z+0.5) 被前格挡住返回 false
      mfBlocks.set(keyOf(2, 63, 0), makeBlock('farmland', 2, 63, 0, { properties: { moisture: 7 } }));
      mfBlocks.set(keyOf(3, 63, 0), makeBlock('farmland', 3, 63, 0, { properties: { moisture: 7 } }));
      // 屋顶石板上方隐藏耕地/小麦 (1,67,0)，下方 (0..2,66,-1..1) 为全实心石顶
      for (let x = 0; x <= 2; x += 1) {
        for (let z = -1; z <= 1; z += 1) {
          mfBlocks.set(keyOf(x, 66, z), makeBlock('stone', x, 66, z, { skyLight: 0 }));
        }
      }
      mfBlocks.set(keyOf(1, 67, 0), makeBlock('farmland', 1, 67, 0, { properties: { moisture: 0 } }));
      mfBlocks.set(keyOf(1, 68, 0), makeBlock('wheat', 1, 68, 0, { properties: { age: 2 } }));
      // 1 格实心矮墙 (-1 侧 z=-2..0? 放 x=-2 方向: 矮墙 (-1,64,-1) 后方的 (-2,63,-1))
      mfBlocks.set(keyOf(-1, 64, -1), makeBlock('stone', -1, 64, -1, { skyLight: 0 }));
      mfBlocks.set(keyOf(-2, 63, -1), makeBlock('farmland', -2, 63, -1, { properties: { moisture: 0 } }));
      // 对角石墙全包闭室 (1,64..65,1) 后方的 (2,63,2)
      mfBlocks.set(keyOf(1, 64, 1), makeBlock('stone', 1, 64, 1, { skyLight: 0 }));
      mfBlocks.set(keyOf(1, 65, 1), makeBlock('stone', 1, 65, 1, { skyLight: 0 }));
      mfBlocks.set(keyOf(2, 64, 1), makeBlock('stone', 2, 64, 1, { skyLight: 0 }));
      mfBlocks.set(keyOf(1, 64, 2), makeBlock('stone', 1, 64, 2, { skyLight: 0 }));
      mfBlocks.set(keyOf(2, 65, 1), makeBlock('stone', 2, 65, 1, { skyLight: 0 }));
      mfBlocks.set(keyOf(1, 65, 2), makeBlock('stone', 1, 65, 2, { skyLight: 0 }));
      mfBlocks.set(keyOf(2, 63, 2), makeBlock('farmland', 2, 63, 2, { properties: { moisture: 0 } }));

      const mfBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, yaw: -Math.PI / 2, blocks: mfBlocks });
      mfBot.canSeeBlock = (blk) => !(blk.name === 'farmland' && blk.position.x === 3 && blk.position.z === 0)
        && blk.position.y < 66
        && !(blk.position.x === -2 && blk.position.z === -1)
        && !(blk.position.x === 2 && blk.position.z === 2);
      const { rt: mfRt } = await createRt(mfBot, 'farm_mineflayer_can_see');
      try {
        const obsMf = await mfRt.observe({ includeBlocks: true });
        assert.ok(
          obsMf.nearbyBlocks.some((b) => b.name === 'farmland' && b.position.x === 3 && b.position.z === 0),
          'canSeeBlock 单中心射线返回 false 时，observe(allowExposedFace=true) 仍须透出暴露顶面的 (3,63,0)',
        );
        assert.equal(obsMf.localGeometry.farmSummary?.farmlandTotal, 2, `不得泄露屋顶/矮墙后/对角闭室耕地: ${JSON.stringify(obsMf.localGeometry.farmSummary)}`);
        assert.equal(obsMf.localGeometry.farmSummary?.crops.length, 0, '屋顶小麦绝不得泄露');
        const mfView = await mfRt.renderWorldView();
        assert.ok(mfView.includes('近处农田：耕地2格(湿润2/干燥0)'), `renderWorldView 与 observe 口径必须一致: ${mfView}`);

        // 未传入 isBlockVisible 时，sampleLocalGeometry 内置 fail-closed 射线裁剪仍应保持一致
        const directSnap = sampleLocalGeometry(mfBot, { x: 0.5, y: 64, z: 0.5 });
        assert.equal(directSnap.farmSummary?.farmlandTotal, 2, 'sampleLocalGeometry 回退可见性裁剪不得泄露遮挡耕地');
        assert.equal(directSnap.farmSummary?.crops.length, 0, 'sampleLocalGeometry 回退可见性裁剪不得泄露屋顶作物');

        // 未加载区块（blockAt 返回 null）必须按 fail-closed 阻断射线，不得穿透未加载空间透出远处耕地
        const unloadedMap = new Map();
        unloadedMap.set(keyOf(0, 63, 0), makeBlock('grass_block', 0, 63, 0));
        unloadedMap.set(keyOf(1, 63, 0), makeBlock('grass_block', 1, 63, 0));
        unloadedMap.set(keyOf(1, 64, 0), makeBlock('air', 1, 64, 0));
        unloadedMap.set(keyOf(4, 63, 0), makeBlock('farmland', 4, 63, 0, { properties: { moisture: 7 } }));
        unloadedMap.set(keyOf(4, 64, 0), makeBlock('air', 4, 64, 0));
        const unloadedBot = {
          blockAt: (v) => unloadedMap.get(keyOf(Math.floor(v.x), Math.floor(v.y), Math.floor(v.z))) ?? null,
        };
        const unloadedSnap = sampleLocalGeometry(unloadedBot, { x: 0.5, y: 64, z: 0.5 });
        assert.equal(unloadedSnap.farmSummary?.farmlandTotal ?? 0, 0, '未加载区块阻断时不得透出远处耕地');
      } finally {
        await mfRt.dispose();
      }

      // 15d. 无可见耕地/作物时不输出农田噪声
      const plainBlocks = new Map();
      for (let x = -2; x <= 4; x += 1) {
        for (let z = -2; z <= 2; z += 1) {
          plainBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
          plainBlocks.set(keyOf(x, 64, z), makeBlock('air', x, 64, z));
        }
      }
      const plainBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: plainBlocks });
      const { rt: plainRt } = await createRt(plainBot, 'farm_absent');
      try {
        const obsPlain = await plainRt.observe();
        assert.equal(obsPlain.localGeometry.farmSummary, undefined);
        const plainView = await plainRt.renderWorldView();
        assert.equal(plainView.includes('近处农田'), false);
      } finally {
        await plainRt.dispose();
      }
    });

    await test('16. 近场水体区分完整水源(level=0)与流动水/下落流水，反透视且绝不伪造 0', async () => {
      // 16a. 纯流动水 + 下落流水（无完整水源）
      const flowBlocks = new Map();
      for (let x = -2; x <= 6; x += 1) {
        for (let z = -2; z <= 3; z += 1) {
          flowBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
          flowBlocks.set(keyOf(x, 64, z), makeBlock('air', x, 64, z));
          flowBlocks.set(keyOf(x, 65, z), makeBlock('air', x, 65, z));
        }
      }
      flowBlocks.set(keyOf(2, 63, 0), makeBlock('water', 2, 63, 0, { properties: { level: 2 } }));
      flowBlocks.set(keyOf(3, 63, 0), makeBlock('water', 3, 63, 0, { properties: { level: 3 } }));
      flowBlocks.set(keyOf(2, 63, 1), makeBlock('water', 2, 63, 1, { properties: { level: 8 } }));
      const flowBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: flowBlocks });
      const { rt: flowRt } = await createRt(flowBot, 'water_flowing_only');
      try {
        const obsFlow = await flowRt.observe({ includeBlocks: true, includeFluids: true });
        const edgeEast = obsFlow.localGeometry.edges.find((e) => e.kind === 'water_edge');
        assert.equal(edgeEast?.label, '水域岸边(流动水)');
        assert.equal(edgeEast?.fluidKind, 'flowing');
        assert.equal(edgeEast?.isFluidSource, false);
        assert.equal(edgeEast?.fluidLevel, 2);

        const ws = obsFlow.localGeometry.waterSummary;
        assert.ok(ws !== undefined);
        assert.equal(ws.sourceCount, 0);
        assert.equal(ws.flowingCount, 2);
        assert.equal(ws.fallingCount, 1);
        assert.equal(ws.nearestSourcePos, null);
        assert.deepEqual(ws.nearestFlowingPos, { x: 2, y: 63, z: 0 });

        const flowHit = obsFlow.nearbyBlocks.find((b) => b.name === 'water' && b.position.x === 2 && b.position.z === 0);
        const fallHit = obsFlow.nearbyBlocks.find((b) => b.name === 'water' && b.position.x === 2 && b.position.z === 1);
        assert.equal(flowHit?.waterLevel, 2);
        assert.equal(flowHit?.isWaterSource, false);
        assert.equal(flowHit?.waterKind, 'flowing');
        assert.equal(fallHit?.waterLevel, 8);
        assert.equal(fallHit?.isWaterSource, false);
        assert.equal(fallHit?.waterKind, 'falling');

        const flowView = await flowRt.renderWorldView();
        assert.ok(flowView.includes('水域岸边(流动水)'), `view=${flowView}`);
        assert.ok(flowView.includes('近处水体：流动水2格/下落流水1格(无完整水源)'), `view=${flowView}`);
        for (const preachy of ['建议', '应该', '必须', '补救', '太差', '放桶']) {
          assert.equal(flowView.includes(preachy), false, `近场水体文案内绝不得包含说教词「${preachy}」`);
        }
      } finally {
        await flowRt.dispose();
      }

      // 16b. 混合完整水源 + 流动水 + 墙后防透视 + 缺 level 不伪造
      const mixBlocks = new Map();
      for (let x = -2; x <= 7; x += 1) {
        for (let z = -2; z <= 3; z += 1) {
          mixBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
          mixBlocks.set(keyOf(x, 64, z), makeBlock('air', x, 64, z));
          mixBlocks.set(keyOf(x, 65, z), makeBlock('air', x, 65, z));
        }
      }
      mixBlocks.set(keyOf(2, 63, 0), makeBlock('water', 2, 63, 0, { properties: { level: 0 } }));
      mixBlocks.set(keyOf(3, 63, 0), makeBlock('water', 3, 63, 0, { properties: { level: 2 } }));
      // 缺失 level 的极简水块：不得伪造 waterLevel=0 / isWaterSource=true
      mixBlocks.set(keyOf(2, 63, 1), makeBlock('water', 2, 63, 1));
      // 隔实心石墙 (x=4) 隐藏的水源 (x=5, 63, 0)：严禁透视计入 waterSummary
      for (let z = -2; z <= 3; z += 1) {
        for (let y = 64; y <= 66; y += 1) {
          mixBlocks.set(keyOf(4, y, z), makeBlock('stone', 4, y, z));
        }
      }
      mixBlocks.set(keyOf(5, 63, 0), makeBlock('water', 5, 63, 0, { properties: { level: 0 } }));

      const mixBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: mixBlocks });
      const { rt: mixRt } = await createRt(mixBot, 'water_mixed_source');
      try {
        const obsMix = await mixRt.observe({ includeBlocks: true, includeFluids: true });
        const ws = obsMix.localGeometry.waterSummary;
        assert.ok(ws !== undefined);
        assert.equal(ws.sourceCount, 1, `隔墙隐藏水源不得被统计: ${JSON.stringify(ws)}`);
        assert.equal(ws.flowingCount, 1);
        assert.equal(ws.unknownCount, 1);
        assert.deepEqual(ws.nearestSourcePos, { x: 2, y: 63, z: 0 });

        const unknownWater = obsMix.nearbyBlocks.find((b) => b.name === 'water' && b.position.x === 2 && b.position.z === 1);
        assert.ok(unknownWater !== undefined);
        assert.equal(unknownWater.waterLevel, undefined, '缺 level 时不得伪造 0');
        assert.equal(unknownWater.isWaterSource, undefined);

        const mixView = await mixRt.renderWorldView();
        assert.ok(mixView.includes('水域岸边(完整水源)'), `view=${mixView}`);
        assert.ok(mixView.includes('近处水体：完整水源1格(最近@2,63,0)/流动水1格/未知1格'), `view=${mixView}`);
      } finally {
        await mixRt.dispose();
      }
    });

    await test('17. enrichObservedEntities 掉落物价值优先级（<=4 格优先关键材料，>4 格保持近距优先）', async () => {
      const selfPos = { x: 0.5, y: 64, z: 0.5 };
      const mkItem = (handle, itemName, distance) => ({
        handle,
        displayName: 'item',
        category: 'item',
        itemName,
        itemCount: 1,
        position: { x: 0.5 + distance, y: 64, z: 0.5 },
        distance,
      });

      const within4 = enrichObservedEntities(
        [
          mkItem('i_sapling', 'oak_sapling', 1.2),
          mkItem('i_stick', 'stick', 1.5),
          mkItem('i_dirt', 'dirt', 1.8),
          mkItem('i_log', 'oak_log', 4.5),
          mkItem('i_iron', 'iron_ingot', 4.8),
          mkItem('i_pick', 'stone_pickaxe', 5.0),
        ],
        null,
        selfPos,
        { filterHidden: false },
      );
      assert.deepEqual(
        within4.slice(0, 3).map((e) => e.itemName),
        ['oak_log', 'iron_ingot', 'stone_pickaxe'],
        `距离差 <=4 格时高价值材料/工具应排在树苗/木棍/泥土之前: ${JSON.stringify(within4.map((e) => [e.itemName, e.distance]))}`,
      );

      const over4 = enrichObservedEntities(
        [
          mkItem('j_sapling', 'oak_sapling', 1.0),
          mkItem('j_log', 'oak_log', 6.5),
        ],
        null,
        selfPos,
        { filterHidden: false },
      );
      assert.deepEqual(
        over4.map((e) => e.itemName),
        ['oak_sapling', 'oak_log'],
        `距离差 >4 格时仍应保留更近距离的掉落物在前: ${JSON.stringify(over4.map((e) => [e.itemName, e.distance]))}`,
      );
    });

    await test('18. localGrid 输出 labeledHeadLayer/labeledOverheadLayer 且 isSelfPlacedBlock 跳过自建原木柱', async () => {
      const blocks18 = new Map();
      for (let x = -5; x <= 6; x += 1) {
        for (let z = -5; z <= 5; z += 1) {
          blocks18.set(`${x},63,${z}`, makeBlock('grass_block', x, 63, z));
          for (let y = 64; y <= 67; y += 1) {
            blocks18.set(`${x},${y},${z}`, makeBlock('air', x, y, z));
          }
        }
      }
      for (let y = 64; y <= 66; y += 1) {
        blocks18.set(`3,${y},0`, makeBlock('oak_log', 3, y, 0));
        blocks18.set(`-3,${y},0`, makeBlock('oak_log', -3, y, 0));
      }
      blocks18.set('0,65,-1', makeBlock('oak_planks', 0, 65, -1));
      blocks18.set('0,66,-2', makeBlock('cobblestone', 0, 66, -2));

      const bot18 = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: blocks18 });
      const isSelfPlacedBlock = (pos) => pos.x === 3 && pos.z === 0 && pos.y >= 64 && pos.y <= 66;

      const minimap = buildNearMinimap(bot18, { x: 0.5, y: 64, z: 0.5 }, [], { radius: 6, isSelfPlacedBlock });
      assert.equal(minimap.treeTrunks.some((t) => t.pos.x === -3 && t.pos.z === 0), true, '野生橡树干应继续上报');
      assert.equal(minimap.treeTrunks.some((t) => t.pos.x === 3 && t.pos.z === 0), false, '自建原木柱不得误报为野生树干');

      const dirEast = resolveDirectionVector({ direction: 'east', origin: { x: 0.5, y: 64, z: 0.5 } });
      const dirView = buildDirectionalFineView(bot18, { x: 0.5, y: 64, z: 0.5 }, {
        dir: dirEast,
        startDist: 1,
        endDist: 5,
        width: 5,
        isSelfPlacedBlock,
      });
      assert.equal(dirView.treeTrunks.some((t) => t.pos.x === 3 && t.pos.z === 0), false, '定向视图中自建原木柱亦不得列入 treeTrunks');
      assert.equal(dirView.rows[2]?.includes('W') ?? false, false, '定向视图中自建原木柱亦不得标为树干 W');

      const { rt: rt18 } = await createRt(bot18, 'local_grid_labels');
      try {
        const obs18 = await rt18.observe({ includeGrid: true, gridRadius: 3 });
        const g18 = obs18.localGeometry.localGrid;
        assert.ok(g18 !== undefined);
        assert.equal(Array.isArray(g18.labeledHeadLayer), true);
        assert.equal(Array.isArray(g18.labeledOverheadLayer), true);
        assert.equal(g18.labeledHeadLayer.length, g18.zCoords.length);
        assert.equal(g18.labeledOverheadLayer.length, g18.zCoords.length);
        const headRowZNeg1 = g18.labeledHeadLayer.find((row) => row.startsWith('z=-1: '));
        const overRowZNeg2 = g18.labeledOverheadLayer.find((row) => row.startsWith('z=-2: '));
        assert.ok(headRowZNeg1 && headRowZNeg1.includes('#'), `head row z=-1 should show blocker: ${headRowZNeg1}`);
        assert.ok(overRowZNeg2 && overRowZNeg2.includes('#'), `overhead row z=-2 should show blocker: ${overRowZNeg2}`);
      } finally {
        await rt18.dispose();
      }
    });

    await test('19. Wave 1 回归：SlotEmitter/renderWorldView/态势可见性一致性/proprioception真实payload/block-meta', async () => {
      // 19a. SlotEmitter：force、节流挂起 flushPending 与 TTL 过期校验
      const emitter = new SlotEmitter();
      assert.equal(
        emitter.propose('s1', { key: 'self.vitals', title: '自身状态', text: '旧体征', ttlMs: 1_000, minIntervalMs: 1_500, nowMs: 1_000 }).emit,
        true,
      );
      const thr = emitter.propose('s1', { key: 'self.vitals', title: '自身状态', text: '新掉血', ttlMs: 1_000, minIntervalMs: 1_500, nowMs: 1_400 });
      assert.equal(thr.emit, false);
      assert.equal(thr.reason, 'throttled');
      assert.equal(emitter.lastText('s1', 'self.vitals', 1_400), '新掉血');
      assert.equal(emitter.lastText('s1', 'self.vitals', 5_000), null, '超过 TTL 后 lastText 应返回 null');
      const forced = emitter.propose('s1', { key: 'self.vitals', title: '自身状态', text: '危急状态', ttlMs: 5_000, minIntervalMs: 1_500, nowMs: 1_500, force: true });
      assert.equal(forced.emit, true, 'force=true 应跳过 minIntervalMs');

      // 19b. renderWorldView 不消费 evaluateTick（vitals.critical 不被吞）且实时更新 + 态势评估消除洞穴怪矛盾
      const blocks19 = new Map();
      for (let x = -4; x <= 4; x += 1) {
        for (let z = -4; z <= 4; z += 1) {
          blocks19.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
          blocks19.set(keyOf(x, 64, z), makeBlock('air', x, 64, z));
          blocks19.set(keyOf(x, 65, z), makeBlock('air', x, 65, z));
        }
      }
      // 地下 5 格封闭岩顶洞穴里藏一只僵尸 (0, 56, 2)
      for (let x = -1; x <= 1; x += 1) {
        for (let z = 1; z <= 3; z += 1) {
          blocks19.set(keyOf(x, 60, z), makeBlock('stone', x, 60, z));
          blocks19.set(keyOf(x, 59, z), makeBlock('stone', x, 59, z));
          blocks19.set(keyOf(x, 57, z), makeBlock('air', x, 57, z, { skyLight: 0 }));
          blocks19.set(keyOf(x, 56, z), makeBlock('air', x, 56, z, { skyLight: 0 }));
          blocks19.set(keyOf(x, 55, z), makeBlock('stone', x, 55, z));
        }
      }
      const hiddenZombie = {
        id: 901,
        name: 'zombie',
        displayName: 'Zombie',
        type: 'mob',
        kind: 'hostile',
        position: { x: 0.5, y: 56, z: 2.5 },
        metadata: [],
        equipment: [],
      };
      const bot19 = makePerceptionMockBot({
        x: 0.5,
        y: 64,
        z: 0.5,
        health: 20,
        food: 20,
        blocks: blocks19,
        entities: { '901': hiddenZombie },
      });
      const obsLog19 = [];
      const { rt: rt19 } = await createRt(bot19, 'wave1_render_sync', {
        onObservation: (obs) => obsLog19.push(obs),
      });
      try {
        // 先跑一轮 poll 建立 baseline（满血 20），随后迅速掉血至 4 并马上调用 renderWorldView()
        await rt19.pollPerceptionNow();
        bot19.health = 4;
        bot19.entity.position = { x: 2.5, y: 64, z: 0.5 };
        const viewNow = await rt19.renderWorldView();
        assert.ok(viewNow.includes('快没血了') && viewNow.includes('(2, 64, 0)'), `renderWorldView 必须立刻反映最新体征与坐标而非缓存: ${viewNow}`);
        assert.ok(viewNow.includes('附近没有可见实体'), `地下封闭僵尸不应进入周围视野: ${viewNow}`);
        assert.equal(viewNow.includes('近处有 1 只敌对生物'), false, `renderWorldView 不得一边报无可见实体一边报近处有 1 只敌对生物: ${viewNow}`);

        // 验证状态跃迁并未被 renderWorldView() 吞掉：下一次 poll 仍能发出 vitals.critical
        const beforeCount = obsLog19.length;
        simNow += 2_000;
        await rt19.pollPerceptionNow();
        const emitted = obsLog19.slice(beforeCount);
        assert.ok(
          emitted.some((o) => String(o?.meta?.category ?? o?.meta?.eventKey ?? o?.content ?? '').includes('vitals.critical') || String(o?.content ?? '').includes('快没血')),
          `renderWorldView() 不得静默吞掉 vitals.critical 状态跃迁，实际后续触发: ${JSON.stringify(emitted)}`,
        );
      } finally {
        await rt19.dispose();
      }

      // 19c. proprioception 真实 Mineflayer effects + registry + 减益优先 + 危害/半高块/边缘/氧气/4槽全甲
      const blocksProp = new Map();
      blocksProp.set(keyOf(0, 64, 0), makeBlock('sweet_berry_bush', 0, 64, 0));
      blocksProp.set(keyOf(0, 63, 0), makeBlock('grass_block', 0, 63, 0));
      blocksProp.set(keyOf(0, 65, 0), makeBlock('air', 0, 65, 0, { light: 0, skyLight: 0 }));
      blocksProp.set(keyOf(0, 66, 0), makeBlock('sand', 0, 66, 0));
      const propBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: blocksProp });
      // 清空 bot.effects 仅在 bot.entity.effects 上挂载真实 Mineflayer 数字 id 载荷
      propBot.effects = {};
      propBot.registry = {
        effects: {
          0: { id: 0, name: 'speed' },
          18: { id: 18, name: 'poison' },
          19: { id: 19, name: 'wither' },
          15: { id: 15, name: 'night_vision' },
          11: { id: 11, name: 'fire_resistance' },
          16: { id: 16, name: 'hunger' },
        },
      };
      propBot.experience = { level: 7 };
      propBot.foodSaturation = 0;
      propBot.oxygenLevel = 20; // 模拟跨实体污染，metadata[1]=75 -> 应算 5
      propBot.entity.metadata = [0x01, 75, undefined, undefined, undefined, undefined, undefined, 40];
      propBot.entity.effects = {
        '0': { id: 0, amplifier: 0, duration: 200 },
        '15': { id: 15, amplifier: 0, duration: 400 },
        '18': { id: 18, amplifier: 1, duration: 160 },
        '19': { id: 19, amplifier: 0, duration: 100 },
        '16': { id: 16, amplifier: 0, duration: 200 },
      };
      propBot.entity.equipment = [
        null,
        { name: 'shield', count: 1, maxDurability: 336, durabilityUsed: 330 },
        { name: 'iron_boots', count: 1 },
        { name: 'iron_leggings', count: 1 },
        { name: 'elytra', count: 1 },
        { name: 'golden_helmet', count: 1 },
      ];
      propBot.vehicle = { name: 'boat', displayName: 'Boat' };

      const propSnap = sampleProprioception(
        propBot,
        { health: 14, food: 18, airborne: false, position: { x: 0.5, y: 64, z: 0.5 } },
        { dimension: 'minecraft:the_nether', timeOfDay: 6000, isSleeping: false, heldItem: null },
      );
      assert.equal(propSnap.oxygenLevel, 5, '应优先读 bot.entity.metadata[1] 而非受污染 bot.oxygenLevel');
      assert.ok(propSnap.mediumLabelCn.includes('甜浆果丛'), `半高/危害 footBlock 不得被草方块掩盖: ${propSnap.mediumLabelCn}`);
      assert.ok(propSnap.activeEffects.some((s) => s.startsWith('凋零')), `应解析 bot.entity.effects 并优先保留凋零: ${propSnap.activeEffects}`);
      assert.ok(propSnap.activeEffects.some((s) => s.includes('中毒 II')), `应含等级 II: ${propSnap.activeEffects}`);
      assert.equal(propSnap.wearingGoldArmor, true, '金头盔不得被 slice(0,2) 截掉');
      const propLine = formatProprioceptionViewLine(propSnap);
      assert.ok(propLine !== null);
      assert.ok(propLine.includes('金头盔') && propLine.includes('鞘翅'), `4 件护甲必须全展示含头盔和鞘翅: ${propLine}`);
      assert.ok(propLine.includes('副手：盾牌(快坏)'), `应显示副手与低耐久: ${propLine}`);
      assert.ok(propLine.includes('经验Lv.7'), `应渲染经验等级: ${propLine}`);
      assert.ok(propLine.includes('乘坐小船'), `应显示载具: ${propLine}`);
      assert.ok(propLine.includes('着火') && propLine.includes('冻伤'), `应报着火与冻伤: ${propLine}`);

      // 19d. block-meta 真相源校验
      assert.equal(classifyBlockOrientation('dark_oak_log'), 'axis');
      assert.equal(classifyBlockOrientation('hopper'), 'hopper_into_ref');
      assert.equal(classifyBlockOrientation('repeater'), 'front_toward_player');
      assert.equal(classifyBlockOrientation('anvil'), 'rotated_90');
      assert.equal(classifyBlockOrientation('stone_button'), 'face_attached');
      assert.equal(classifyHalfCompareMode('oak_door'), 'door_ignore_half');
      assert.equal(classifyHalfCompareMode('dark_oak_stairs'), 'stairs_trapdoor_half');
      assert.equal(classifyHalfCompareMode('oak_slab'), 'slab_type');
      assert.equal(isOpaqueVisualOccluder(makeBlock('oak_trapdoor', 0, 64, 0, { properties: { open: false } })), false);
      assert.equal(isOpaqueVisualOccluder(makeBlock('spruce_door', 0, 64, 0, { properties: { open: false } })), true);
      assert.equal(isOpaqueVisualOccluder(makeBlock('spruce_door', 0, 64, 0, { properties: { open: true } })), false);
      assert.equal(isOpaqueVisualOccluder(makeBlock('oak_slab', 0, 64, 0, { properties: { type: 'double' } })), true);
      assert.equal(isOpaqueVisualOccluder(makeBlock('oak_slab', 0, 64, 0, { properties: { type: 'bottom' } })), false);
      const signBlk = makeBlock('oak_sign', 0, 64, 0);
      signBlk.getSignText = () => ['铁矿仓', '严禁乱拿'];
      assert.equal(readSignBlockText(signBlk), '铁矿仓 / 严禁乱拿');
    });

    await test('20. Wave 2 回归：坑洞梯级死角/暗顶洞穴/挑高房/LOS与3D-DDA/宏观void+8向+冰下水深/实体分桶与洞内互见', async () => {
      // 20a. 14 格带内台阶陷坑（含 +3 高内台但周围高墙封死）仍判 trapped:true；1.5 高栅栏禁步上；浆果/火禁平通
      const pitBlocks = new Map();
      // 铺设四周 7 格高岩壁包裹的 4x4 坑底 (0..3, y=64, -3..0)，中心在 (1,64,-1)
      for (let x = -2; x <= 5; x += 1) {
        for (let z = -5; z <= 2; z += 1) {
          pitBlocks.set(keyOf(x, 63, z), makeBlock('stone', x, 63, z));
          const inBasin = x >= 0 && x <= 3 && z >= -3 && z <= 0;
          if (!inBasin) {
            for (let y = 64; y <= 70; y += 1) {
              pitBlocks.set(keyOf(x, y, z), makeBlock('stone', x, y, z));
            }
          } else {
            for (let y = 64; y <= 72; y += 1) {
              pitBlocks.set(keyOf(x, y, z), makeBlock('air', x, y, z));
            }
          }
        }
      }
      // 坑内设一条沿边攀升到 +3 的死角台阶（(2,64,0)->+1, (3,65,0)->+2, (3,66,-1)->+3 站于 y=67）但仍被 y=70 高墙封死
      pitBlocks.set(keyOf(2, 64, 0), makeBlock('stone', 2, 64, 0));
      pitBlocks.set(keyOf(3, 64, 0), makeBlock('stone', 3, 64, 0));
      pitBlocks.set(keyOf(3, 65, 0), makeBlock('stone', 3, 65, 0));
      pitBlocks.set(keyOf(3, 64, -1), makeBlock('stone', 3, 64, -1));
      pitBlocks.set(keyOf(3, 65, -1), makeBlock('stone', 3, 65, -1));
      pitBlocks.set(keyOf(3, 66, -1), makeBlock('stone', 3, 66, -1));
      pitBlocks.set(keyOf(0, 64, -2), makeBlock('oak_fence', 0, 64, -2)); // 西向 1.5 高栅栏 (cx=1,cz=-2 的西侧)
      pitBlocks.set(keyOf(1, 64, -1), makeBlock('sweet_berry_bush', 1, 64, -1)); // 南向危害块 (cx=1,cz=-2 的南侧)
      const pitBot20 = makePerceptionMockBot({ x: 1.5, y: 64, z: -1.5, blocks: pitBlocks });
      const pitGeo = sampleLocalGeometry(pitBot20, { x: 1.5, y: 64, z: -1.5 }, { radius: 10 });
      assert.equal(pitGeo.pitTopology?.trapped, true, `内含 +3 死角台阶的封闭坑必须判 trapped:true，实际: ${JSON.stringify(pitGeo.pitTopology)}`);
      const westDir = pitGeo.surroundings.find((s) => s.dx === -1 && s.dz === 0);
      assert.notEqual(westDir?.status, 'step_up', '1.5 高栅栏不得误判 step_up');
      const southDir = pitGeo.surroundings.find((s) => s.dx === 0 && s.dz === 1);
      assert.notEqual(southDir?.status, 'open_flat', '甜浆果丛不得误判 open_flat');

      // 20b. 暗洞高顶(skyLight===0, dy=2..10 全空) 不报 open_sky；dy=5 挑高房 isPositionEnclosedShelter===true
      const caveBlocks = new Map();
      for (let x = -3; x <= 3; x += 1) {
        for (let z = -3; z <= 3; z += 1) {
          caveBlocks.set(keyOf(x, 63, z), makeBlock('stone', x, 63, z));
          for (let y = 64; y <= 75; y += 1) {
            caveBlocks.set(keyOf(x, y, z), makeBlock('air', x, y, z, { skyLight: 0 }));
          }
        }
      }
      const caveBot20 = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: caveBlocks });
      const caveGeo = sampleLocalGeometry(caveBot20, { x: 0.5, y: 64, z: 0.5 });
      assert.equal(caveGeo.overhead.status, 'covered', `skyLight===0 暗洞不得误报 open_sky: ${JSON.stringify(caveGeo.overhead)}`);
      assert.notEqual(diagnoseIndoorStatus(caveBot20, { x: 0.5, y: 64, z: 0.5 }).status, 'outdoors');

      const cabinBlocks = new Map();
      for (let x = -3; x <= 3; x += 1) {
        for (let z = -3; z <= 3; z += 1) {
          cabinBlocks.set(keyOf(x, 63, z), makeBlock('oak_planks', x, 63, z));
          cabinBlocks.set(keyOf(x, 69, z), makeBlock('dark_oak_planks', x, 69, z)); // dy=5 高斜顶
          const isEdge = Math.abs(x) === 3 || Math.abs(z) === 3;
          for (let y = 64; y <= 68; y += 1) {
            cabinBlocks.set(keyOf(x, y, z), makeBlock(isEdge ? 'oak_planks' : 'air', x, y, z));
          }
        }
      }
      const cabinBot20 = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: cabinBlocks });
      assert.equal(isPositionEnclosedShelter(cabinBot20, { x: 0.5, y: 64, z: 0.5 }), true, 'dy=5 挑高木屋应判为封闭庇护所');

      // 20c. 墙后箱不进 markers/localGrid(墙#自身可见)、地下 1 格埋水不透视、熄灭营火非 L、告示牌字与封顶箱、夜间低光与火把兜底、室内暗角
      const roomBlocks = new Map();
      for (let x = -4; x <= 4; x += 1) {
        for (let z = -4; z <= 4; z += 1) {
          roomBlocks.set(keyOf(x, 63, z), makeBlock('cobblestone', x, 63, z, { light: 0, skyLight: 0 }));
          for (let y = 64; y <= 67; y += 1) {
            roomBlocks.set(keyOf(x, y, z), makeBlock(y === 67 ? 'oak_planks' : 'air', x, y, z, { light: 0, skyLight: 0 }));
          }
        }
      }
      // 实心隔墙 x=2, y=64..66, z=-2..2；墙后 x=3,y=64,z=0 藏箱子；脚旁 (1,62,0) 脚下 1 格深藏水不被透视
      for (let y = 64; y <= 66; y += 1) {
        for (let z = -2; z <= 2; z += 1) {
          roomBlocks.set(keyOf(2, y, z), makeBlock('stone', 2, y, z, { skyLight: 0 }));
        }
      }
      roomBlocks.set(keyOf(3, 64, 0), makeBlock('chest', 3, 64, 0));
      roomBlocks.set(keyOf(1, 62, 0), makeBlock('water', 1, 62, 0));
      roomBlocks.set(keyOf(-1, 64, 0), makeBlock('campfire', -1, 64, 0, { properties: { lit: false } }));
      const sign20 = makeBlock('oak_sign', 0, 64, -1);
      sign20.getSignText = () => ['储藏室', '北区'];
      roomBlocks.set(keyOf(0, 64, -1), sign20);
      roomBlocks.set(keyOf(-2, 64, -2), makeBlock('chest', -2, 64, -2));
      roomBlocks.set(keyOf(-2, 65, -2), makeBlock('stone', -2, 65, -2)); // 箱子上方封堵

      const roomBot20 = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: roomBlocks });
      const roomGeo = sampleLocalGeometry(roomBot20, { x: 0.5, y: 64, z: 0.5 }, { includeGrid: true, gridRadius: 4, includeBlocks: true });
      assert.equal(roomGeo.artificialMarkers.some((m) => m.position.x === 3), false, '墙后 x=3 箱子不得进 artificialMarkers');
      assert.equal(roomGeo.artificialMarkers.some((m) => m.kind === 'campfire'), false, '熄灭营火不得当作光源路标');
      const signHit20 = roomGeo.artificialMarkers.find((m) => m.kind === 'sign');
      assert.equal(signHit20?.signText, '储藏室 / 北区', '应提取告示牌文字');
      const blockedChest = roomGeo.artificialMarkers.find((m) => m.kind === 'chest' && m.position.x === -2);
      assert.equal(blockedChest?.chestBlockedTop, true, '箱顶 y+1 为实心块时应标记 chestBlockedTop');
      const gridFootRow = roomGeo.localGrid?.labeledFeetLayer.find((r) => r.startsWith('z=0: '));
      assert.ok(gridFootRow, 'localGrid 应含 z=0 行');
      // x = [-4,-3,-2,-1,0,1,2,3,4], index 6 is x=2 ('#'), index 7 is x=3 ('?')
      const cellsZ0 = gridFootRow.split(': ')[1] ?? '';
      assert.equal(cellsZ0[6], '#', `墙体自身 (2,64,0) 应保持 #: ${cellsZ0}`);
      assert.equal(cellsZ0[7], '?', `墙后 (3,64,0) 箱子必须被遮挡为 ?: ${cellsZ0}`);
      assert.ok((roomGeo.darkSpots?.count ?? 0) > 0, '室内暗地应统计 darkSpots');

      const mapBuried = buildNearMinimap(roomBot20, { x: 0.5, y: 64, z: 0.5 }, [], { radius: 3 });
      assert.equal(mapBuried.rows.some((r) => r.includes('~')), false, '地底实心石板下埋水绝不得在地图泄漏 ~');

      // 夜间麦田(timeOfDay=18000, skyLight=15, light=0) 应判低光，新插火把旁边麦田应兜底免误报
      const nightBlocks = new Map();
      for (let x = -4; x <= 4; x += 1) {
        for (let z = -4; z <= 4; z += 1) {
          nightBlocks.set(keyOf(x, 63, z), makeBlock('farmland', x, 63, z, { properties: { moisture: 7 } }));
          nightBlocks.set(keyOf(x, 64, z), makeBlock('air', x, 64, z, { skyLight: 15, light: 0 }));
        }
      }
      nightBlocks.set(keyOf(2, 64, 0), makeBlock('wheat', 2, 64, 0, { properties: { age: 3 }, skyLight: 15, light: 0 }));
      nightBlocks.set(keyOf(-3, 64, 0), makeBlock('wheat', -3, 64, 0, { properties: { age: 3 }, skyLight: 15, light: 0 }));
      nightBlocks.set(keyOf(-3, 64, 1), makeBlock('torch', -3, 64, 1, { skyLight: 15, light: 14 }));
      const nightBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: nightBlocks, timeOfDay: 18000 });
      const nightGeo = sampleLocalGeometry(nightBot, { x: 0.5, y: 64, z: 0.5 }, { radius: 8 });
      const nightWheat = nightGeo.farmSummary?.crops.find((c) => c.name === 'wheat');
      assert.equal(nightWheat?.total, 2);
      assert.equal(nightWheat?.lowLightCount, 1, '夜间仅无火把那株小麦应报 lowLightCount，近火把株兜底免误报');

      // 20d. macro-topography：悬崖/末地全空报 void、8向完整(含西/西北)、冰下水深、cache失效
      const endBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: new Map() });
      // 只在近身脚下放一个小末地石岛，四周 r>=4 全空气
      for (let x = -2; x <= 2; x += 1) {
        for (let z = -2; z <= 2; z += 1) {
          endBot._blocks.set(keyOf(x, 63, z), makeBlock('end_stone', x, 63, z, { biome: 'the_end' }));
        }
      }
      // 在正东放冻洋冰下深水验证 isIceWater
      for (let x = 4; x <= 20; x += 1) {
        for (let z = -2; z <= 2; z += 1) {
          endBot._blocks.set(keyOf(x, 63, z), makeBlock('ice', x, 63, z, { biome: 'frozen_ocean' }));
          endBot._blocks.set(keyOf(x, 62, z), makeBlock('water', x, 62, z));
          endBot._blocks.set(keyOf(x, 61, z), makeBlock('water', x, 61, z));
          endBot._blocks.set(keyOf(x, 60, z), makeBlock('water', x, 60, z));
        }
      }
      const macroVoid = sampleMacroTopography(endBot, { x: 0.5, y: 64, z: 0.5 }, { radius: 24, dimension: 'the_end' });
      const westSec = macroVoid.sectors.find((s) => s.directionCn === '西');
      assert.equal(westSec?.dominantTerrain, 'void', '全空气深谷/虚空不得伪造 grassland');
      const eastSec = macroVoid.sectors.find((s) => s.directionCn === '东');
      assert.equal(eastSec?.dominantTerrain, 'ocean', '冰层下方深水 >=2 格应归类为 ocean');
      const macroLines = formatMacroTopographyViewLines(macroVoid).join('\n');
      assert.ok(macroLines.includes('西(-X)') && macroLines.includes('西北(-X,-Z)'), `宏观地貌必须完整渲染包括西与西北在内的 8 方位: ${macroLines}`);

      const wpCacheTest = new WorldPerception();
      const cacheObs1 = await wpCacheTest.buildObserveResult({
        bot: endBot,
        vitals: { health: 20, food: 20, airborne: false, position: { x: 0.5, y: 64, z: 0.5 } },
        extras: { dimension: 'overworld', timeOfDay: 6000, isSleeping: false, heldItem: null },
        observedEntities: [],
        maxRadius: 16,
        scope: 'macro',
        macroRadius: 24,
        nowMs: 1_000,
      });
      assert.equal(cacheObs1.macroTopography?.mode, 'surface');
      // 垂直下降 >= 3 格到地下暗处并 invalidate 后应重新采样为 cavity
      for (let y = 50; y <= 60; y += 1) {
        endBot._blocks.set(keyOf(0, y, 0), makeBlock('air', 0, y, 0, { skyLight: 0 }));
      }
      endBot._blocks.set(keyOf(0, 56, 0), makeBlock('stone', 0, 56, 0, { skyLight: 0 }));
      const cacheObs2 = await wpCacheTest.buildObserveResult({
        bot: endBot,
        vitals: { health: 20, food: 20, airborne: false, position: { x: 0.5, y: 50, z: 0.5 } },
        extras: { dimension: 'overworld', timeOfDay: 6000, isSleeping: false, heldItem: null },
        observedEntities: [],
        maxRadius: 16,
        scope: 'macro',
        macroRadius: 24,
        nowMs: 1_500,
      });
      assert.equal(cacheObs2.macroTopography?.mode, 'cavity', '|dy| >= 3 且模式切换时宏缓存必须失效');

      // 20e. entity-awareness：含空格名、高危优先于经验球、村民独立标签、洞内互见、小物品射线高度、掉落物聚合、aquaticHidden精准与无 /20
      assert.equal(classifyEntityBucket({ category: 'passive', displayName: 'Tropical Fish' }), 'aquatic');
      assert.equal(classifyEntityBucket({ category: 'passive', displayName: 'Iron Golem' }), 'passive_land');

      const caveEntBlocks = new Map();
      for (let x = -5; x <= 26; x += 1) {
        for (let z = -3; z <= 3; z += 1) {
          caveEntBlocks.set(keyOf(x, 40, z), makeBlock('stone', x, 40, z, { skyLight: 0 }));
          caveEntBlocks.set(keyOf(x, 41, z), makeBlock('cave_air', x, 41, z, { skyLight: 0 }));
          caveEntBlocks.set(keyOf(x, 42, z), makeBlock('cave_air', x, 42, z, { skyLight: 0 }));
          caveEntBlocks.set(keyOf(x, 43, z), makeBlock('stone', x, 43, z, { skyLight: 0 }));
        }
      }
      // 在 y=42（半遮挡高度上方实心）之外保留 23 格直视大溶洞通道内一只僵尸，以及 (2,41,0) 低矮桌面下 y=41.2 处一颗钻石
      const caveMobBot = makePerceptionMockBot({ x: 0.5, y: 41, z: 0.5, blocks: caveEntBlocks });
      assert.equal(
        isLikelyUndergroundHiddenEntity(
          caveMobBot,
          { x: 0.5, y: 41, z: 0.5 },
          { x: 23.5, y: 41, z: 0.5 },
          { dimension: 'overworld' },
        ),
        false,
        '自身与目标同处地下空腔且直视无阻时，不得仅因距 >20m 且头顶岩层误删',
      );
      // 玩家同格 24 格内测试小物品、高危 TNT、经验球、村民、多堆相同掉落物与 11+ 水生生物溢出
      const entBot20 = makePerceptionMockBot({
        x: 0.5,
        y: 64,
        z: 0.5,
        blocks: new Map(),
        entities: {
          p_owner: { id: 10, type: 'player', username: 'MasterY', health: 4, metadata: [0, 300, 0, 0, 0, 0, 0, 0, 0, 4] },
          tnt_1: { id: 11, name: 'tnt', type: 'object', position: { x: 4.5, y: 64, z: 0.5 }, metadata: [0, 0, 0, 0, 0, 0, 0, 0, 30] },
          vil_1: { id: 12, name: 'villager', type: 'mob', position: { x: 3.5, y: 64, z: 1.5 }, metadata: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, { profession: 5 }] },
          xp_1: { id: 13, name: 'experience_orb', type: 'orb', position: { x: 2, y: 64, z: 0 } },
          xp_2: { id: 14, name: 'experience_orb', type: 'orb', position: { x: 2.5, y: 64, z: 0 } },
          boat_1: { id: 15, name: 'oak_boat', type: 'object', position: { x: 5.5, y: 64, z: 0 } },
        },
      });
      const richObserved = [
        { handle: 'p_owner', displayName: 'MasterY', category: 'player', position: { x: 3.5, y: 64, z: 0.5 }, distance: 3 },
        { handle: 'xp_1', displayName: 'experience_orb', category: 'other', position: { x: 2, y: 64, z: 0 }, distance: 1.5 },
        { handle: 'xp_2', displayName: 'experience_orb', category: 'other', position: { x: 2.5, y: 64, z: 0 }, distance: 2 },
        { handle: 'tnt_1', displayName: 'tnt', category: 'other', position: { x: 4.5, y: 64, z: 0.5 }, distance: 4 },
        { handle: 'vil_1', displayName: 'villager', category: 'passive', position: { x: 3.5, y: 64, z: 1.5 }, distance: 3.2 },
        { handle: 'boat_1', displayName: 'oak_boat', category: 'other', position: { x: 5.5, y: 64, z: 0 }, distance: 5 },
        { handle: 'log_a', displayName: 'item', category: 'item', itemName: 'oak_log', itemCount: 2, position: { x: 2, y: 64, z: 2 }, distance: 2.5 },
        { handle: 'log_b', displayName: 'item', category: 'item', itemName: 'oak_log', itemCount: 3, position: { x: 2.2, y: 64, z: 2.2 }, distance: 2.8 },
        { handle: 'h1', displayName: 'zombie', category: 'hostileMob', position: { x: 6, y: 64, z: 0 }, distance: 5.5 },
        { handle: 'h2', displayName: 'skeleton', category: 'hostileMob', position: { x: 7, y: 64, z: 0 }, distance: 6.5 },
        { handle: 'h3', displayName: 'spider', category: 'hostileMob', position: { x: 8, y: 64, z: 0 }, distance: 7.5 },
        { handle: 'fish1', displayName: 'Tropical Fish', category: 'passive', position: { x: 9, y: 64, z: 0 }, distance: 8.5 },
        { handle: 'fish2', displayName: 'Tropical Fish', category: 'passive', position: { x: 9.5, y: 64, z: 0 }, distance: 9 },
        { handle: 'fish3', displayName: 'Tropical Fish', category: 'passive', position: { x: 10, y: 64, z: 0 }, distance: 9.5 },
      ];
      const enriched20 = enrichObservedEntities(richObserved, entBot20, { x: 0.5, y: 64, z: 0.5 }, {
        filterHidden: false,
        ownerName: 'MasterY',
      });
      const entView20 = formatPrioritizedEntitiesViewText(enriched20);
      assert.equal(entView20.includes('/20'), false, `玩家血量文本绝不得包含 /20: ${entView20}`);
      assert.ok(entView20.includes('引信约1.5秒'), `TNT 必须透出引信倒计时: ${entView20}`);
      assert.ok(entView20.includes('村民·农民'), `村民不得错标为动物且应含职业: ${entView20}`);
      assert.ok(entView20.includes('橡木原木×5'), `同名掉落物应聚合同类数量: ${entView20}`);
      assert.ok(entView20.includes('另有水生生物×'), `shown>=10 截断时仍须准确统计水生生物隐藏数量: ${entView20}`);

      const farBoats = formatFarEntitiesViewLine(
        [
          { label: '小船', bucket: 'vehicle', directionCn: '东', approxDistance: 40, count: 2 },
          { label: '矿车', bucket: 'vehicle', directionCn: '南', approxDistance: 45, count: 1 },
          { label: '点燃的TNT', bucket: 'hazard_entity', directionCn: '西', approxDistance: 35, count: 1 },
        ],
        32,
        96,
      );
      assert.ok(farBoats?.includes('2 艘小船') && farBoats?.includes('1 辆矿车') && farBoats?.includes('1 个点燃的TNT'), `远方量词应区分 艘/辆/个: ${farBoats}`);
    });

    await test('21. Wave 4 回归：inspectVisibleBlocks/立面剖面/Anti-Xray、mc_inspect_blocks/mc_inventory Schema、combatSnapshot 与 3D 轨迹', async () => {
      // 21a. inspectVisibleBlocks 单点、防透视遮挡、搜索上限与 facade 立面剖面
      const facadeBlocks = new Map();
      for (let x = -4; x <= 10; x += 1) {
        for (let z = -4; z <= 6; z += 1) {
          facadeBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
        }
      }
      // X=4 平面朝西立面小屋墙：Z=0..2 门框、横梁、梯级屋檐、玻璃窗、告示牌与被顶挡箱子
      facadeBlocks.set(keyOf(4, 64, 0), makeBlock('oak_log', 4, 64, 0, { properties: { axis: 'y' } }));
      facadeBlocks.set(keyOf(4, 65, 0), makeBlock('oak_log', 4, 65, 0, { properties: { axis: 'y' } }));
      facadeBlocks.set(keyOf(4, 66, 0), makeBlock('oak_log', 4, 66, 0, { properties: { axis: 'x' } }));
      facadeBlocks.set(keyOf(4, 65, 1), makeBlock('glass_pane', 4, 65, 1));
      facadeBlocks.set(keyOf(4, 64, 1), {
        ...makeBlock('oak_sign', 4, 64, 1),
        signText: '橡木仓库',
      });
      facadeBlocks.set(keyOf(4, 67, 0), makeBlock('oak_stairs', 4, 67, 0, { properties: { facing: 'east', half: 'bottom' } }));
      facadeBlocks.set(keyOf(4, 67, 1), makeBlock('oak_slab', 4, 67, 1, { properties: { type: 'top' } }));
      facadeBlocks.set(keyOf(3, 64, 2), makeBlock('chest', 3, 64, 2, { properties: { facing: 'west', type: 'single' } }));
      facadeBlocks.set(keyOf(3, 65, 2), makeBlock('oak_planks', 3, 65, 2));
      // 墙后隐藏钻石矿（位于 X=5, Y=64, Z=0，完全被 X=4..6 包裹且无空气暴露面）
      facadeBlocks.set(keyOf(5, 64, 0), makeBlock('diamond_ore', 5, 64, 0));
      facadeBlocks.set(keyOf(6, 64, 0), makeBlock('stone', 6, 64, 0));
      facadeBlocks.set(keyOf(5, 65, 0), makeBlock('stone', 5, 65, 0));
      facadeBlocks.set(keyOf(5, 64, -1), makeBlock('stone', 5, 64, -1));
      facadeBlocks.set(keyOf(5, 64, 1), makeBlock('stone', 5, 64, 1));

      const inspectBot = makePerceptionMockBot({
        x: 0.5,
        y: 64,
        z: 0.5,
        blocks: facadeBlocks,
        entities: {
          frame1: {
            id: 901,
            name: 'item_frame',
            position: { x: 3.9, y: 65.5, z: 0.5 },
            metadata: [0, 0, 0, 0, 0, 0, 0, 0, { name: 'diamond', count: 1 }],
          },
        },
      });

      const signPt = inspectVisibleBlocks(inspectBot, { x: 0.5, y: 64, z: 0.5 }, {
        targetPos: { x: 4, y: 64, z: 1 },
      });
      assert.equal(signPt.mode, 'point');
      assert.equal(signPt.block.visible, true);
      assert.equal(signPt.block.name, 'oak_sign');
      assert.equal(signPt.block.signText, '橡木仓库');

      const chestPt = inspectVisibleBlocks(inspectBot, { x: 0.5, y: 64, z: 0.5 }, {
        targetPos: { x: 3, y: 64, z: 2 },
      });
      assert.equal(chestPt.mode, 'point');
      assert.equal(chestPt.block.visible, true);
      assert.equal(chestPt.block.chestBlockedTop, true);

      const framePt = inspectVisibleBlocks(inspectBot, { x: 0.5, y: 64, z: 0.5 }, {
        targetPos: { x: 4, y: 65, z: 0 },
      });
      assert.equal(framePt.mode, 'point');
      assert.equal(framePt.block.visible, true);
      assert.equal(framePt.block.properties.axis, 'y');
      assert.ok(framePt.block.nearbyDisplayEntities?.some((d) => d.name === 'item_frame' && d.itemLabel === '钻石'));

      const hiddenPt = inspectVisibleBlocks(inspectBot, { x: 0.5, y: 64, z: 0.5 }, {
        targetPos: { x: 5, y: 64, z: 0 },
      });
      assert.equal(hiddenPt.mode, 'point');
      assert.equal(hiddenPt.block.visible, false);
      assert.equal(hiddenPt.block.occluded, true);
      assert.equal(hiddenPt.block.reason, 'line_of_sight_blocked');
      assert.equal('name' in hiddenPt.block, false, '遮挡方块绝不能泄漏方块名');

      const oversized = inspectVisibleBlocks(inspectBot, { x: 0.5, y: 64, z: 0.5 }, {
        from: { x: -10, y: 50, z: -10 },
        to: { x: 10, y: 70, z: 10 },
      });
      assert.equal(oversized.mode, 'search');
      assert.equal(oversized.ok, false);
      assert.equal(oversized.reason, 'volume_too_large');

      const searchHidden = inspectVisibleBlocks(inspectBot, { x: 0.5, y: 64, z: 0.5 }, {
        blockName: 'diamond_ore',
        from: { x: 0, y: 63, z: -2 },
        to: { x: 6, y: 66, z: 2 },
      });
      assert.equal(searchHidden.mode, 'search');
      assert.equal(searchHidden.totalMatches, 0, '墙后隐藏钻石矿不得在检索中被透视发现');

      const facade = inspectVisibleBlocks(inspectBot, { x: 0.5, y: 64, z: 0.5 }, {
        crossSection: 'facade',
        targetPos: { x: 4, y: 64, z: 1 },
        yMin: 63,
        yMax: 68,
      });
      assert.equal(facade.mode, 'cross_section');
      assert.equal(facade.plane, 'zy');
      const facadeBody = facade.lines.join('\n');
      assert.ok(facadeBody.includes('|') && facadeBody.includes('-'), `原木轴向应渲染 | 与 -: ${facadeBody}`);
      assert.ok(facadeBody.includes('G'), `玻璃窗应渲染 G: ${facadeBody}`);
      assert.ok(facadeBody.includes('='), `台阶屋檐应渲染 =: ${facadeBody}`);
      assert.ok(facade.eaveClimbHint && facade.eaveClimbHint.includes('Y='), `应给出屋檐攀登高度提示: ${facade.eaveClimbHint}`);

      // 21b. 工具清单 16 个与 mc_inspect_blocks / mc_inventory Schema compileSchema + validateValue
      assert.equal(MC_TOOL_NAMES.length, 16);
      assert.ok(MC_TOOL_NAMES.includes('mc_inspect_blocks'));
      assert.ok(MC_TOOL_NAMES.includes('mc_inventory'));
      assert.ok(MC_TOOL_NAMES.includes('mc_protected_zone'));
      const fakeRt = {
        observe: async () => ({}),
        say: async () => ({}),
        setMode: async () => ({}),
        runBehavior: async () => ({}),
        stopBehavior: async () => ({}),
        getStatus: () => ({}),
        listBehaviors: async () => [],
        replaceBehavior: async () => ({}),
        resetBehavior: async () => ({}),
        selectBehavior: () => ({}),
        setReflexPolicy: () => ({}),
        handleBlueprintTool: async () => ({}),
        handleTacticTool: async () => ({}),
        handleInspectBlocksTool: async () => ({ ok: true }),
        handleInventoryTool: async () => ({ ok: true }),
      };
      const builtTools = createMcTools(fakeRt);
      const tInspect = builtTools.find((t) => t.name === 'mc_inspect_blocks');
      const tInv = builtTools.find((t) => t.name === 'mc_inventory');
      assert.ok(tInspect && tInv);
      const cInspect = compileSchema(tInspect.parameters);
      const cInv = compileSchema(tInv.parameters);
      assert.equal(cInspect.ok, true, `mc_inspect_blocks schema error: ${cInspect.ok ? '' : cInspect.message}`);
      assert.equal(cInv.ok, true, `mc_inventory schema error: ${cInv.ok ? '' : cInv.message}`);
      assert.deepEqual(
        validateValue(cInspect.compiled, { targetPos: { x: 4, y: 64, z: 1 }, crossSection: 'facade', radius: 12 }),
        [],
      );
      assert.ok(validateValue(cInspect.compiled, { radius: 99 }).length > 0);
      assert.deepEqual(validateValue(cInv.compiled, { includeLedger: true, itemFilter: 'diamond' }), []);

      // 21c. CharacterRuntime.observe() 威胁存在时附带 combatSnapshot，安全时省略
      const rtDir = await mkdtemp(join(tmpdir(), 'wisp-w4-combat-obs-'));
      try {
        const creeperBot = makePerceptionMockBot({
          x: 0.5,
          y: 64,
          z: 0.5,
          blocks: facadeBlocks,
          entities: {
            '77': {
              id: 77,
              type: 'mob',
              name: 'creeper',
              displayName: 'Creeper',
              position: { x: 3.5, y: 64, z: 0.5 },
              velocity: { x: 0, y: 0, z: 0 },
              metadata: { 16: 1 },
            },
          },
        });
        creeperBot.inventory = { items: () => [], emptySlotCount: () => 36 };
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: 'PerceptionBot', offlineMode: true, viewDistance: 16 },
          async () => creeperBot,
        );
        await conn.connect();
        const runner = new WorkerScriptRunner();
        const store = new BehaviorScriptStore({
          dataDir: rtDir,
          builtins: loadBuiltinBehaviors(),
          validator: runner,
          apiReference: BEHAVIOR_API_REFERENCE,
        });
        const rt = new CharacterRuntime({
          entityId: 'ent_w4_obs',
          username: 'PerceptionBot',
          connection: conn,
          haltBarrier: new PerEntityHaltBarrier('ent_w4_obs'),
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
          now: () => 1_796_700_000_000,
        });
        const snapThreat = await rt.observe({ radius: 12 });
        assert.ok(snapThreat.combatSnapshot, '存在苦力怕威胁时 observe 必须附带 combatSnapshot');
        assert.equal(snapThreat.combatSnapshot.hostilesCount, 1);
        assert.equal(snapThreat.combatSnapshot.hasExplosive, true);
        assert.equal(snapThreat.combatSnapshot.nearestThreat?.isIgnited, true);

        const inspectViaRt = await rt.handleInspectBlocksTool({ targetPos: { x: 4, y: 64, z: 1 } });
        assert.equal(inspectViaRt.ok, true);
        assert.equal(inspectViaRt.block?.signText, '橡木仓库');

        const invViaRt = await rt.handleInventoryTool({ includeLedger: false });
        assert.equal(invViaRt.ok, true);
        assert.equal(invViaRt.emptySlots, 36);

        delete creeperBot.entities['77'];
        const snapCalm = await rt.observe({ radius: 12 });
        assert.equal(snapCalm.combatSnapshot, undefined, '无敌对与来袭飞弹时不应附带 combatSnapshot');
        await rt.dispose();
        await conn.disconnect();
      } finally {
        await rm(rtDir, { recursive: true, force: true });
      }

      // 21d. ShortTermTrail 3D 升级：dy>=4、坑洞保留安全点、48 格传送重置、卡死与兜圈识别
      const trail = new ShortTermTrail();
      trail.recordSample({ x: 0.5, y: 64, z: 0.5 }, 'dry_land', '平原', 'overworld');
      trail.recordSample({ x: 0.5, y: 58, z: 0.5 }, 'dry_land', '平原', 'overworld', { inPitOrPerch: true });
      let ts = trail.snapshot({ x: 0.5, y: 58, z: 0.5 });
      assert.deepEqual(ts.lastDryLand?.position, { x: 0, y: 64, z: 0 }, '陷坑内不得覆盖先前安全干地坐标');
      assert.equal(ts.netDeltaYFromStart, -6);
      assert.ok(ts.waypointsCount >= 2, '|dy|>=4 应记录垂直路径点');

      // 绕障折返兜圈检测
      for (const p of [
        { x: 6, y: 64, z: 0 },
        { x: 0, y: 64, z: 0 },
        { x: 6, y: 64, z: 0 },
        { x: 0, y: 64, z: 0 },
        { x: 6, y: 64, z: 0 },
        { x: 0, y: 64, z: 0 },
      ]) {
        trail.recordSample(p, 'dry_land', '平原', 'overworld');
      }
      ts = trail.snapshot({ x: 0, y: 64, z: 0 });
      assert.equal(ts.loopDetected, true, '反复折返应触发兜圈检测');
      const trailLine = formatShortTermTrailViewLine(ts, 'dry_land');
      assert.ok(trailLine?.includes('兜圈'), `兜圈时应输出提示行: ${trailLine}`);

      // >= 48 格远传自动清零旧迹
      trail.recordSample({ x: 200, y: 70, z: 200 }, 'dry_land', '沙漠', 'overworld');
      const resetSnap = trail.snapshot({ x: 200, y: 70, z: 200 });
      assert.deepEqual(resetSnap.startPoint, { x: 200, y: 70, z: 200 }, '>=48 格传送后应重置轨迹起点');
      assert.equal(resetSnap.loopDetected, false);
    });

    await test('22. Wave 5 回归：动态事件总线、听觉通道、damage_event 全伤源、系统提示、非语言信号与玩家死亡通知', async () => {
      // 22a. 纯函数解析与轨迹追踪器
      assert.equal(resolveMcDamageTypeName(4), 'lava');
      assert.equal(resolveMcDamageTypeName(11), 'fall');
      assert.equal(resolveMcDamageTypeName('minecraft:sweet_berry_bush'), 'sweet_berry_bush');
      const dynMap = extractDamageTypesFromRegistryPacket({
        id: 'minecraft:damage_type',
        entries: Array.from({ length: 22 }, (_, i) => ({
          key: i === 21 ? 'minecraft:in_wall' : `minecraft:dummy_${i}`,
        })),
      });
      assert.equal(
        resolveMcDamageTypeName(21, { damageTypes: {} }, dynMap),
        'in_wall',
        'MC 1.21.1 registry_data 动态映射必须覆盖兜底 ID 21 -> freeze，避免窒息误报细雪冻伤',
      );

      const sndDanger = classifySoundEvent('entity.creeper.primed', { x: 5, y: 64, z: 0 }, { x: 0, y: 64, z: 0 });
      assert.ok(sndDanger?.isDanger && sndDanger.directionCn === '东' && sndDanger.summary.includes('苦力怕'));
      const sndTooFar = classifySoundEvent('entity.zombie.ambient', { x: 40, y: 64, z: 0 }, { x: 0, y: 64, z: 0 });
      assert.equal(sndTooFar, null, '24 格外非雷声应忽略');

      const sysBed = parseSystemAlertMessage('You may not rest now, the bed is obstructed');
      assert.equal(sysBed?.kind, 'bed_obstructed');
      const sysDeath = parseSystemAlertMessage('Steve tried to swim in lava');
      assert.equal(sysDeath?.kind, 'player_death');
      assert.equal(sysDeath?.actorName, 'Steve');

      const petEnSlain = parseSystemAlertMessage('紫苏 was slain by Pillager');
      assert.equal(petEnSlain?.kind, 'player_death');
      assert.equal(petEnSlain?.actorName, '紫苏');
      const petEnDrown = parseSystemAlertMessage('紫苏 drowned');
      assert.equal(petEnDrown?.kind, 'player_death');
      assert.equal(petEnDrown?.actorName, '紫苏');
      const petEnFall = parseSystemAlertMessage('白芷 fell from a high place');
      assert.equal(petEnFall?.kind, 'player_death');
      assert.equal(petEnFall?.actorName, '白芷');
      const petCnShot = parseSystemAlertMessage('紫苏被掠夺者射死了');
      assert.equal(petCnShot?.kind, 'player_death');
      assert.equal(petCnShot?.actorName, '紫苏');
      const petCnDrown = parseSystemAlertMessage('紫苏淹死了');
      assert.equal(petCnDrown?.kind, 'player_death');
      assert.equal(petCnDrown?.actorName, '紫苏');
      const petCnFall = parseSystemAlertMessage('白芷从高处摔了下来');
      assert.equal(petCnFall?.kind, 'player_death');
      assert.equal(petCnFall?.actorName, '白芷');
      assert.equal(parseSystemAlertMessage('<Jiminai> 紫苏 died'), null, '普通聊天不应误判死亡播报');
      assert.equal(parseSystemAlertMessage('[Server] 紫苏 drowned'), null, '方括号播报不应误判');

      const buf = new RecentDynamicEventsBuffer();
      assert.equal(buf.push({ key: 'k1', category: 'weather', summary: '开始下雨了', nowMs: 1000, throttleMs: 5000 }), true);
      assert.equal(buf.push({ key: 'k1', category: 'weather', summary: '又下雨', nowMs: 2000, throttleMs: 5000 }), false, '节流期内应合并');
      assert.ok(buf.formatLine(2000)?.includes('开始下雨了'));
      assert.equal(buf.formatLine(50_000), null, '过期后应清空动态缓冲');

      const nv = new NonVerbalSignalTracker();
      assert.equal(nv.recordSneakSample('Alex', false, 1000), null);
      assert.equal(nv.recordSneakSample('Alex', true, 1200), null);
      assert.equal(nv.recordSneakSample('Alex', false, 1500), null);
      const crouchHit = nv.recordSneakSample('Alex', true, 1800);
      assert.equal(crouchHit?.kind, 'crouch_greeting');

      assert.equal(nv.recordGazeSample('Alex', { key: 'b:chest:3,64,0', label: '箱子', position: { x: 3, y: 64, z: 0 } }, 1000), null);
      assert.equal(nv.recordGazeSample('Alex', { key: 'b:chest:3,64,0', label: '箱子', position: { x: 3, y: 64, z: 0 } }, 2000), null);
      const gazeHit = nv.recordGazeSample('Alex', { key: 'b:chest:3,64,0', label: '箱子', position: { x: 3, y: 64, z: 0 } }, 3000);
      assert.equal(gazeHit?.kind, 'gaze_hotspot');

      // 22b. CharacterRuntime 端到端动态事件总线 + _client damage_event 归因 + gift + sound + death
      const rtDir = await mkdtemp(join(tmpdir(), 'wisp-w5-dyn-'));
      try {
        const blocks = new Map();
        for (let x = -4; x <= 8; x += 1) {
          for (let z = -4; z <= 4; z += 1) {
            blocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
          }
        }
        const dynBot = makePerceptionMockBot({
          x: 0.5,
          y: 64,
          z: 0.5,
          blocks,
          entities: {
            '50': {
              id: 50,
              type: 'player',
              username: 'MasterSteve',
              name: 'MasterSteve',
              position: { x: 3.5, y: 64, z: 0.5 },
              health: 20,
              sneaking: false,
            },
          },
        });
        dynBot.inventory = { items: () => [], emptySlotCount: () => 36 };
        dynBot._client = new EventEmitter();
        dynBot.clearControlStates = () => {};
        dynBot.setControlState = () => {};
        dynBot.look = async () => {};
        dynBot.pathfinder = { setGoal() {}, stop() {} };

        let simNow = 1_796_800_000_000;
        const obsEvents = [];
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: 'PerceptionBot', offlineMode: true, viewDistance: 16 },
          async () => dynBot,
        );
        await conn.connect();
        const runner = new WorkerScriptRunner();
        const store = new BehaviorScriptStore({
          dataDir: rtDir,
          builtins: loadBuiltinBehaviors(),
          validator: runner,
          apiReference: BEHAVIOR_API_REFERENCE,
        });
        const rt = new CharacterRuntime({
          entityId: 'ent_w5_dyn',
          username: 'PerceptionBot',
          connection: conn,
          haltBarrier: new PerEntityHaltBarrier('ent_w5_dyn'),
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
          damageCoalesceMs: 15,
          onObservation: (o) => obsEvents.push(o),
          now: () => simNow,
        });

        await rt.pollPerceptionNow();

        // 批次一：playerJoined + rain + entityEffect + bossBarCreated + actionBar（在 MAX=8 环形队列滚动前校验）
        dynBot.emit('playerJoined', { username: 'BuilderBob' });
        dynBot.isRaining = true;
        dynBot.emit('rain');
        dynBot.emit('entityEffect', { id: 1 }, { name: 'poison', id: 19 });
        dynBot.emit('bossBarCreated', { uuid: 'b1', title: '末影龙', health: 0.85 });
        dynBot.emit('actionBar', { text: 'You may not rest now, the bed is obstructed' });

        const batch1 = rt.getRecentDynamicEvents(simNow).map((e) => e.summary);
        assert.ok(batch1.some((s) => s.includes('BuilderBob')), `应记录玩家加入: ${batch1}`);
        assert.ok(batch1.some((s) => s.includes('下雨')), `应记录下雨天气变化: ${batch1}`);
        assert.ok(batch1.some((s) => s.includes('中毒')), `应记录药水效果: ${batch1}`);
        assert.ok(batch1.some((s) => s.includes('末影龙(85%)')), `应记录 BossBar: ${batch1}`);
        assert.ok(batch1.some((s) => s.includes('床位被方块')), `应记录 actionBar 睡床受阻: ${batch1}`);

        // 批次二：chestLid + blockUpdate + playerCollect + soundEffectHeard + entityDead + messagestr + damage_event
        dynBot.emit('chestLidMove', { position: { x: 3, y: 64, z: 0 } }, true);
        dynBot.emit(
          'blockUpdate',
          makeBlock('air', 4, 64, 0),
          makeBlock('crafting_table', 4, 64, 0),
        );
        // playerCollect gift attribution
        dynBot.emit('entitySpawn', {
          id: 99,
          type: 'object',
          name: 'item',
          position: { x: 3.4, y: 64, z: 0.5 },
          metadata: [0, 0, 0, 0, 0, 0, 0, 0, { name: 'cooked_beef', count: 3 }],
        });
        dynBot.emit(
          'playerCollect',
          { id: 1, username: 'PerceptionBot' },
          { id: 99, position: { x: 3.4, y: 64, z: 0.5 }, metadata: [0, 0, 0, 0, 0, 0, 0, 0, { name: 'cooked_beef', count: 3 }] },
        );
        // soundEffectHeard high-danger creeper fuse
        dynBot.emit('soundEffectHeard', 'entity.creeper.primed', { x: 4, y: 64, z: 0 }, 1.0, 1.0);
        // entityDead player death + duplicate messagestr -> deduped to 1 observation
        dynBot.emit('entityDead', dynBot.entities['50']);
        dynBot.emit('messagestr', 'MasterSteve tried to swim in lava', 'system');
        // _client damage_event with lava damageType
        dynBot._client.emit('damage_event', {
          entityId: 1,
          sourceType: 'lava',
          sourcePosition: { x: 1, y: 64, z: 0 },
        });

        const dynSummaries = rt.getRecentDynamicEvents(simNow).map((e) => e.summary);
        assert.ok(dynSummaries.some((s) => s.includes('工作台')), `应记录可见 blockUpdate: ${dynSummaries}`);
        assert.ok(dynSummaries.some((s) => s.includes('MasterSteve') && s.includes('熟牛肉')), `应归因收礼来源: ${dynSummaries}`);
        assert.ok(dynSummaries.some((s) => s.includes('岩浆烫伤')), `应记录 damage_event 伤害来源: ${dynSummaries}`);
        assert.ok(obsEvents.some((o) => o.meta?.kind === 'sound_danger'), '高危苦力怕引信声应唤醒提醒');
        assert.ok(obsEvents.some((o) => o.meta?.kind === 'gift_received'), '收到玩家赠礼应发送轻提醒');
        assert.equal(
          obsEvents.filter((o) => o.meta?.kind === 'player_death').length,
          1,
          'entityDead 与 death messagestr 同玩家死亡应节流去重为 1 次提醒',
        );

        await rt.dispose();
        await conn.disconnect();
      } finally {
        await rm(rtDir, { recursive: true, force: true });
      }
    });

    await test('23. Wave 6: queryMemory 拓展字段、mc-world-view 参数速查瘦身(<=500)、动态事件渲染确定性与 #sightedFacilities TTL/拆毁失效', async () => {
      const w6Dir = await mkdtemp(join(tmpdir(), 'wisp-w6-perc-'));
      try {
        const blocks = new Map();
        for (let x = -8; x <= 8; x += 1) {
          for (let z = -8; z <= 8; z += 1) {
            blocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
          }
        }
        // 在 15 格远处放置一个可见工作台，测试 #sightedFacilities TTL 与实景拆毁失效
        blocks.set(keyOf(15, 64, 0), makeBlock('crafting_table', 15, 64, 0));
        // 在 (3,64,3) 放置一个可见箱子（不遮挡正东 X 轴视线）
        blocks.set(keyOf(3, 64, 3), makeBlock('chest', 3, 64, 3));

        const w6Bot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, yaw: -Math.PI / 2, blocks });
        w6Bot.inventory = { items: () => [], emptySlotCount: () => 36 };
        w6Bot._client = new EventEmitter();
        w6Bot.clearControlStates = () => {};
        w6Bot.setControlState = () => {};
        w6Bot.look = async () => {};
        w6Bot.pathfinder = { setGoal() {}, stop() {} };
        w6Bot.findBlocks = ({ matching, maxDistance = 24 }) => {
          const hits = [];
          for (const b of blocks.values()) {
            const d = Math.hypot(b.position.x - w6Bot.entity.position.x, b.position.z - w6Bot.entity.position.z);
            if (d <= maxDistance && matching(b)) {
              hits.push({ x: b.position.x, y: b.position.y, z: b.position.z });
            }
          }
          return hits;
        };

        let simNow = 1_796_920_000_000;
        const conn = new McConnection(
          { host: '127.0.0.1', port: 25565, username: 'PerceptionBot', offlineMode: true, viewDistance: 24 },
          async () => w6Bot,
        );
        await conn.connect();
        const runner = new WorkerScriptRunner();
        const store = new BehaviorScriptStore({
          dataDir: w6Dir,
          builtins: loadBuiltinBehaviors(),
          validator: runner,
          apiReference: BEHAVIOR_API_REFERENCE,
        });
        const rt = new CharacterRuntime({
          entityId: 'ent_w6_perc',
          username: 'PerceptionBot',
          connection: conn,
          haltBarrier: new PerEntityHaltBarrier('ent_w6_perc'),
          reflexChannels: new McReflexChannels(),
          narrative: new McNarrativeTracker(),
          scriptRunner: runner,
          scriptStore: store,
          defaultViewDistance: 24,
          speechMinIntervalMs: 0,
          behaviorTimeoutMs: 5000,
          defaultMode: null,
          perceptionIntervalMs: 0,
          reflexIntervalMs: 0,
          damageCoalesceMs: 15,
          now: () => simNow,
        });

        // 23a. queryMemory 返回 shelters + furnaceSnapshots + baseWorkshops.utilities + containerSnapshots 丰富字段
        const ledger = rt.getWorldLedger();
        assert.ok(ledger !== null);
        await ledger.recordBaseWorkshop({
          baseName: 'main_base',
          center: { x: 0, y: 64, z: 0 },
          utilities: [{ kind: 'crafting_table', position: { x: 15, y: 64, z: 0 } }],
        });
        await ledger.recordShelter({ pos: { x: 0, y: 64, z: 0 }, kind: 'home', hasDoor: true, hasBed: true });
        await ledger.recordContainerSnapshot({
          position: { x: 3, y: 64, z: 3 },
          containerType: 'chest',
          items: [{ itemName: 'diamond', count: 2 }],
          observedAtMs: simNow,
          stale: true,
        });
        await ledger.recordFurnaceSnapshot({
          position: { x: 2, y: 64, z: 0 },
          containerType: 'furnace',
          input: { itemName: 'raw_iron', count: 4 },
          fuel: { itemName: 'coal', count: 2 },
          output: { itemName: 'iron_ingot', count: 1 },
          burning: true,
          observedAtMs: simNow,
        });

        const memObs = await rt.observe({ scope: 'memory' });
        assert.ok(memObs.memory?.shelters?.length >= 1, 'queryMemory 应包含 shelters');
        assert.ok(memObs.memory?.furnaceSnapshots?.length >= 1, 'queryMemory 应包含 furnaceSnapshots');
        assert.ok((memObs.memory?.baseWorkshops?.[0]?.utilities?.length ?? 0) >= 1, 'baseWorkshops 应含 utilities 明细');
        assert.equal(memObs.memory?.containerSnapshots?.[0]?.stale, true);
        assert.ok(memObs.memory?.containerSnapshots?.[0]?.freshnessCn?.includes('待复查'));

        // 23b. renderWorldView 常用行动参数速查含 14 个核心高频签名且保持紧凑（<= 1300 码点），无动态事件时 t vs t+1500ms 字节级一致
        const v1 = await rt.renderWorldView();
        assert.ok(v1 !== null);
        const quickLine = v1.split('\n').find((l) => l.includes('常用行动参数速查'));
        assert.ok(quickLine !== undefined && [...quickLine].length <= 1300, `速查行应 <=1300 码点，实际 ${quickLine ? [...quickLine].length : 0}`);
        for (const token of [
          'dig_blocks',
          'stairs_up',
          'stairs_down',
          'direction',
          'place_blocks',
          'goto_position',
          'move_direction',
          'smelt_item',
          'craft_item',
          'store_or_fetch_chest',
          'sleep_in_bed',
          'eat_food',
          'collect_drops',
          'place_utility',
          'place_torches',
          'interact_block',
          'build_blueprint',
        ]) {
          assert.ok(quickLine.includes(token), `常用行动参数速查必须包含 ${token}: ${quickLine}`);
        }
        assert.equal(v1.includes('最近周边动态：'), false, '无动态事件时不渲染最近周边动态行');
        simNow += 1500;
        const v2 = await rt.renderWorldView();
        assert.equal(v2, v1, '无新动态事件时 t 与 t+1500ms 渲染必须字节级一致');

        // 23c. (15,64,0) 工作台拆毁后从 #sightedFacilities 实景核验中剔除，5 分钟 TTL 后过时目击记录同样淘汰
        assert.ok(v1.includes('(15, 64, 0)'), '首次渲染应收录 15 格处可见工作台');
        blocks.set(keyOf(15, 64, 0), makeBlock('air', 15, 64, 0));
        w6Bot.emit('blockUpdate', makeBlock('crafting_table', 15, 64, 0), makeBlock('air', 15, 64, 0));
        // 若此前同时有基地锚点也拆掉了 crafting_table，10s 节流到期触发 verifyNearbyBaseWorkshops
        simNow += 11_000;
        const vAfterDemo = await rt.renderWorldView();
        assert.equal(vAfterDemo?.includes('(15, 64, 0)') ?? false, false, '拆成空气后不应继续在地图已知设施残留工作台');

        // 产生真实动态事件 -> renderWorldView 包含「近期周边变化：」
        w6Bot.emit('playerJoined', { username: 'HelperAlex' });
        const vDyn = await rt.renderWorldView();
        assert.ok(vDyn !== null && vDyn.includes('近期周边变化：') && vDyn.includes('HelperAlex'), `应把动态事件写入视野: ${vDyn}`);

        // 超过 5 分钟 TTL，未加载远处曾见过的设施记录不再出现在地图已知设施
        blocks.set(keyOf(20, 64, 0), makeBlock('barrel', 20, 64, 0));
        const vSeenBarrel = await rt.renderWorldView();
        assert.ok(vSeenBarrel !== null && vSeenBarrel.includes('(20, 64, 0)'));
        // 移出视野加载区 + 推进 > 300_000ms TTL
        blocks.delete(keyOf(20, 64, 0));
        simNow += 310_000;
        const vAfterTtl = await rt.renderWorldView();
        assert.equal(vAfterTtl?.includes('(20, 64, 0)') ?? false, false, '超过 5 分钟 TTL 的 #sightedFacilities 应自动过期淘汰');

        await rt.dispose();
        await conn.disconnect();
      } finally {
        await rm(w6Dir, { recursive: true, force: true });
      }
    });

    await test('24. 盲审 P0/P1 修复回归：combatSnapshot/非语言/展示实体/对角小地图 Anti-Xray、实体详表隔离与 minecraft: 维度匹配', async () => {
      // 24a. Playbook modes_overview 同步最新 mc_inspect_blocks / mc_inventory 字段 (C1)
      const pbContent = MC_PLAYBOOK_PROVIDER.getSection('ent_r24', 'modes_overview')?.content ?? '';
      assert.ok(pbContent.includes('targetPos?') && pbContent.includes('crossSection?'), 'Playbook 须列明 mc_inspect_blocks 参数');
      assert.ok(pbContent.includes('itemFilter?'), 'Playbook 须列明 mc_inventory itemFilter 参数');
      assert.equal(pbContent.includes('filterNames?'), false, 'Playbook 不得保留废弃参数名 filterNames?');

      // 24b. readInspectDisplayEntitiesAround 反透视 + customName 清洗 + selfPlaced 不穿墙 + 对角墙不穿角 (B5/B6)
      const secBlocks = new Map();
      for (let x = -4; x <= 6; x += 1) {
        for (let z = -4; z <= 4; z += 1) {
          secBlocks.set(keyOf(x, 63, z), makeBlock('stone', x, 63, z));
        }
      }
      // x=2 石墙完全封闭隔开 x=3..4（仅保留 y=64..65）
      for (let z = -3; z <= 3; z += 1) {
        for (let y = 64; y <= 67; y += 1) {
          secBlocks.set(keyOf(2, y, z), makeBlock('stone', 2, y, z));
        }
      }
      // 前方可见墙块 (1,64,0) 与两面 4 格高斜角肩墙 (1,64..67,0) / (0,64..67,1) 封住斜角柱 (1,64..65,1)
      secBlocks.set(keyOf(1, 64, 0), makeBlock('oak_planks', 1, 64, 0));
      secBlocks.set(keyOf(1, 65, 0), makeBlock('oak_planks', 1, 65, 0));
      secBlocks.set(keyOf(1, 66, 0), makeBlock('oak_planks', 1, 66, 0));
      secBlocks.set(keyOf(1, 67, 0), makeBlock('oak_planks', 1, 67, 0));
      secBlocks.set(keyOf(0, 64, 1), makeBlock('oak_planks', 0, 64, 1));
      secBlocks.set(keyOf(0, 65, 1), makeBlock('oak_planks', 0, 65, 1));
      secBlocks.set(keyOf(0, 66, 1), makeBlock('oak_planks', 0, 66, 1));
      secBlocks.set(keyOf(0, 67, 1), makeBlock('oak_planks', 0, 67, 1));
      secBlocks.set(keyOf(1, 64, 1), makeBlock('gold_block', 1, 64, 1));
      secBlocks.set(keyOf(1, 65, 1), makeBlock('gold_block', 1, 65, 1));
      secBlocks.set(keyOf(4, 64, 0), makeBlock('chest', 4, 64, 0));

      const secBot = makePerceptionMockBot({
        x: 0.5,
        y: 64,
        z: 0.5,
        blocks: secBlocks,
        entities: {
          '301': {
            id: 301,
            name: 'item_frame',
            position: { x: 0.94, y: 64.5, z: 0.5 },
            metadata: [0, 0, 0, 0, 0, 0, 0, 0, { name: 'apple', count: 1 }],
            customName: '§a你好\u202e注入\x07展示牌',
          },
          '302': {
            id: 302,
            name: 'item_frame',
            position: { x: 2.8, y: 64.5, z: -0.5 }, // 在 x=2 实墙背面！距 x=1 仅 1.8m
            metadata: [0, 0, 0, 0, 0, 0, 0, 0, { name: 'netherite_ingot', count: 1 }],
          },
        },
      });
      const frontInspect = inspectVisibleBlocks(secBot, { x: 0.5, y: 64, z: 0.5 }, {
        targetPos: { x: 1, y: 64, z: 0 },
      });
      assert.equal(frontInspect.block.visible, true);
      const visFrames = frontInspect.block.nearbyDisplayEntities ?? [];
      assert.equal(visFrames.some((f) => f.itemLabel === '苹果'), true, '无遮挡前侧展示框应可见');
      assert.equal(visFrames.some((f) => f.itemLabel === '下界合金锭'), false, '墙背展示框绝不能穿透石墙泄露');
      const cleanedName = visFrames.find((f) => f.itemLabel === '苹果')?.customName ?? '';
      assert.equal(cleanedName.includes('§') || cleanedName.includes('\u202e') || cleanedName.includes('\x07'), false, `customName 必须去控制字符: ${cleanedName}`);

      // 即使传了 isSelfPlacedBlock=()=>true，墙后被封死的方块也不得在 mc_inspect_blocks 穿墙泄漏
      const selfBehindWall = inspectVisibleBlocks(secBot, { x: 0.5, y: 64, z: 0.5 }, {
        targetPos: { x: 4, y: 64, z: 0 },
        isSelfPlacedBlock: () => true,
      });
      assert.equal(selfBehindWall.block.visible, false, '隔实墙被封死的自建方块也不得穿墙透出');

      // B6: 对角方格 (1,64,1) 被两堵紧邻肩墙 (1,*,0) 与 (0,*,1) 封死时，hasColumnLineOfSight 不得近身斜角穿墙
      const minimap = buildNearMinimap(secBot, { x: 0.5, y: 64, z: 0.5 }, [], { radius: 4 });
      const diagRowIdx = minimap.zCoords.indexOf(1);
      const diagColIdx = 1 - minimap.xMin;
      assert.equal(minimap.rows[diagRowIdx]?.[diagColIdx], '?', '对角密闭角柱 (1,1) 不得绕过肩墙近身透视');
      assert.ok(minimap.visibleCells < minimap.loadedCells, '墙后区域应被遮挡过滤');

      // R2-B3: 2 格高封闭隧道顶板 (cy+2=stone) 时，邻格屋顶表面 (cy+2) 不得被近身豁免泄漏
      const ceilBlocks = new Map();
      for (let x = -2; x <= 2; x += 1) {
        for (let z = -2; z <= 2; z += 1) {
          ceilBlocks.set(keyOf(x, 63, z), makeBlock('stone', x, 63, z));
        }
      }
      // 玩家在 (0,64,0)，头顶 (0,66,0) 是实心顶板；邻列 (1,64..65,0) 为石柱、(1,66..67,0) 为空气，因此可站立顶部表面在 surfaceY=66=cy+2（token='2'）
      ceilBlocks.set(keyOf(0, 66, 0), makeBlock('stone', 0, 66, 0));
      ceilBlocks.set(keyOf(1, 64, 0), makeBlock('stone', 1, 64, 0));
      ceilBlocks.set(keyOf(1, 65, 0), makeBlock('stone', 1, 65, 0));
      const ceilBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: ceilBlocks });
      const ceilMap = buildNearMinimap(ceilBot, { x: 0.5, y: 64, z: 0.5 }, [], { radius: 2 });
      const cRow = ceilMap.zCoords.indexOf(0);
      const cCol = 1 - ceilMap.xMin;
      assert.equal(
        ceilMap.rows[cRow]?.[cCol],
        '?',
        '头顶 cy+2 实心顶板遮挡下不得穿顶泄漏邻列屋顶 surfaceY=cy+2（否则会透出 2）',
      );

      // 24c. CharacterRuntime E2E: B1 实体隔离详表 + B2/C2 combatSnapshot 反透视 + B4 非语言信号反透视 + C4 minecraft:overworld + C6 itemFilter
      const r24Dir = await mkdtemp(join(tmpdir(), 'wisp-w6-r24-'));
      try {
        const blocks24 = new Map();
        for (let x = -6; x <= 16; x += 1) {
          for (let z = -6; z <= 6; z += 1) {
            blocks24.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
          }
        }
        blocks24.set(keyOf(14, 64, 2), makeBlock('chest', 14, 64, 2));
        // 在 x=4 建高实墙，x=6 隐藏僵尸 + 隐藏箭 + 隐藏下蹲玩家（都不应透出！）
        for (let z = -4; z <= 4; z += 1) {
          for (let y = 64; y <= 67; y += 1) {
            blocks24.set(keyOf(4, y, z), makeBlock('stone', 4, y, z));
          }
        }
        // 前方可见苦力怕 (2, 64, 0)
        const bot24 = makePerceptionMockBot({
          x: 0.5,
          y: 64,
          z: 0.5,
          yaw: -Math.PI / 2,
          dimension: 'minecraft:overworld',
          blocks: blocks24,
          entities: {
            '11': { id: 11, type: 'mob', name: 'creeper', position: { x: 2.5, y: 64, z: 0.5 } },
            '12': { id: 12, type: 'mob', name: 'zombie', position: { x: 6.5, y: 64, z: 0.5 } },
            '13': { id: 13, type: 'object', name: 'arrow', position: { x: 6.5, y: 65, z: 0.5 }, velocity: { x: -1, y: 0, z: 0 } },
            '14': {
              id: 14,
              type: 'player',
              username: 'HiddenMiner',
              name: 'HiddenMiner',
              position: { x: 6.5, y: 64, z: 0.5 },
              sneaking: false,
            },
          },
        });
        bot24.inventory = {
          items: () => [{ name: 'diamond_pickaxe', count: 1, slot: 36, maxDurability: 1561, durabilityUsed: 10 }],
          emptySlotCount: () => 35,
        };
        bot24.slots = new Array(46).fill(null);
        bot24._client = new EventEmitter();
        bot24.clearControlStates = () => {};
        bot24.setControlState = () => {};
        bot24.look = async () => {};
        bot24.pathfinder = { setGoal() {}, stop() {} };

        let simNow24 = 1_796_950_000_000;
        const conn24 = new McConnection(
          { host: '127.0.0.1', port: 25565, username: 'PerceptionBot', offlineMode: true, viewDistance: 24 },
          async () => bot24,
        );
        await conn24.connect();
        const runner24 = new WorkerScriptRunner();
        const store24 = new BehaviorScriptStore({
          dataDir: r24Dir,
          builtins: loadBuiltinBehaviors(),
          validator: runner24,
          apiReference: BEHAVIOR_API_REFERENCE,
        });
        const rt24 = new CharacterRuntime({
          entityId: 'ent_w6_r24',
          username: 'PerceptionBot',
          connection: conn24,
          haltBarrier: new PerEntityHaltBarrier('ent_w6_r24'),
          reflexChannels: new McReflexChannels(),
          narrative: new McNarrativeTracker(),
          scriptRunner: runner24,
          scriptStore: store24,
          defaultViewDistance: 24,
          speechMinIntervalMs: 0,
          behaviorTimeoutMs: 5000,
          defaultMode: null,
          perceptionIntervalMs: 0,
          reflexIntervalMs: 0,
          damageCoalesceMs: 15,
          now: () => simNow24,
        });

        try {
          // B1: 详表落盘路径必须在 entities/ent_w6_r24/mc-world-ledger-detail.json
          const l24 = rt24.getWorldLedger();
          assert.ok(l24 !== null);
          await l24.recordContainerSnapshot({
            position: { x: 14, y: 64, z: 2 },
            containerType: 'chest',
            items: [{ itemName: 'emerald', count: 4 }, { itemName: 'cobblestone', count: 10 }],
            observedAtMs: simNow24,
            dimension: 'overworld',
          });
          assert.equal(
            existsSync(join(r24Dir, 'entities', 'ent_w6_r24', 'mc-world-ledger-detail.json')),
            true,
            '详表必须按 entities/<entityId>/mc-world-ledger-detail.json 隔离落盘',
          );
          assert.equal(existsSync(join(r24Dir, 'mc-world-ledger-detail.json')), false, '不得写进共享根目录');

          // B2+C2: combatSnapshot 仅含可见苦力怕，隐藏僵尸与墙后箭矢绝不透出
          const obs24 = await rt24.observe({ scope: 'local' });
          assert.equal(obs24.combatSnapshot?.hostilesCount, 1, '墙后僵尸绝不得计入 combatSnapshot');
          assert.equal(obs24.combatSnapshot?.nearestThreat?.name, 'creeper');
          assert.equal(obs24.combatSnapshot?.incomingProjectiles?.length ?? 0, 0, '墙后箭矢绝不得透出到 combatSnapshot');

          // B4: 墙后玩家连续下蹲绝不触发非语言交互通知
          for (const sneakVal of [false, true, false, true]) {
            bot24.entities['14'].sneaking = sneakVal;
            simNow24 += 250;
            await rt24.pollPerceptionNow();
          }
          assert.equal(
            rt24.getRecentDynamicEvents(simNow24).some((e) => e.category === 'nonverbal_crouch'),
            false,
            '墙后不可见玩家连续下蹲绝不得触发非语言招呼',
          );

          // C4: extras.dimension='minecraft:overworld' 在 renderWorldView() 仍正确匹配 WorldLedger 里的 'overworld' 箱存
          const viewOw = await rt24.renderWorldView();
          assert.ok(viewOw !== null && viewOw.includes('(14, 64, 2)'), `minecraft:overworld 应正常匹配过往箱存: ${viewOw}`);

          // C6: handleInventoryTool itemFilter 中英文过滤准确
          const filteredInv = await rt24.handleInventoryTool({ itemFilter: '绿宝石' });
          assert.equal(filteredInv.items.length, 0);
          assert.equal(filteredInv.ledgerContainers[0]?.items.length, 1);
          assert.equal(filteredInv.ledgerContainers[0]?.items[0]?.name, 'emerald');

          // R2-C3: 墙后隐藏骷髅不得计入 hasRanged；移除可见苦力怕后仅余隐藏敌人时 combatSnapshot 应省略
          bot24.entities['15'] = { id: 15, type: 'mob', name: 'skeleton', position: { x: 6.5, y: 64, z: 0.5 } };
          const obs24WithHiddenSkel = await rt24.observe({ scope: 'local' });
          assert.equal(obs24WithHiddenSkel.combatSnapshot?.hostilesCount, 1);
          assert.equal(obs24WithHiddenSkel.combatSnapshot?.hasRanged, false, '墙后骷髅绝不得令 hasRanged=true');
          delete bot24.entities['11'];
          const obs24NoVisibleHostile = await rt24.observe({ scope: 'local' });
          assert.equal(obs24NoVisibleHostile.combatSnapshot, undefined, '所有敌对与飞弹均被墙遮挡时应省略 combatSnapshot');
        } finally {
          await rt24.dispose();
          await conn24.disconnect();
        }
      } finally {
        await rm(r24Dir, { recursive: true, force: true });
      }
    });

    await test('25. 悬边+上坡周边感知回归：elevationMap 不因固定低射线变??、nearMinimap +坡可见、八向呈上坡趋势且无壁+8、非实心透视与楼梯穿透', async () => {
      const slopeBlocks = new Map();
      for (let x = 58; x <= 74; x += 1) {
        for (let z = -82; z <= -71; z += 1) {
          slopeBlocks.set(keyOf(x, 66, z), makeBlock('dirt', x, 66, z));
          for (let y = 67; y <= 76; y += 1) {
            slopeBlocks.set(keyOf(x, y, z), makeBlock('air', x, y, z));
          }
        }
      }
      // 悬边：中心 (63,67,-77) 为空气，支撑在 (63,67,-76)；往东沿 z=-77..z=-75 建缓坡 +0 -> +1 -> +2 -> +3 -> +4
      slopeBlocks.set(keyOf(63, 67, -76), makeBlock('dirt', 63, 67, -76));
      for (const z of [-77, -76, -75]) {
        slopeBlocks.set(keyOf(64, 67, z), makeBlock('dirt', 64, 67, z));
        for (let y = 67; y <= 68; y += 1) slopeBlocks.set(keyOf(65, y, z), makeBlock('dirt', 65, y, z));
        for (let y = 67; y <= 69; y += 1) slopeBlocks.set(keyOf(66, y, z), makeBlock('dirt', 66, y, z));
        for (let y = 67; y <= 70; y += 1) slopeBlocks.set(keyOf(67, y, z), makeBlock('dirt', 67, y, z));
        for (let y = 67; y <= 71; y += 1) slopeBlocks.set(keyOf(68, y, z), makeBlock('dirt', 68, y, z));
      }
      // 坡外实心墙 x=70 挡住墙后隐藏箱子 (71,68,-76)（验证 Anti-Xray 不破防）
      for (let y = 67; y <= 75; y += 1) {
        for (let z = -78; z <= -74; z += 1) {
          slopeBlocks.set(keyOf(70, y, z), makeBlock('stone', 70, y, z));
        }
      }
      slopeBlocks.set(keyOf(71, 68, -76), makeBlock('chest', 71, 68, -76));
      // 头顶斜上方全密封高空密室 (60, 71, -76)：四周及底部全由 stone 封死，绝不可被 upward DDA 射线斜穿偷看
      for (let x = 59; x <= 61; x += 1) {
        for (let z = -77; z <= -75; z += 1) {
          for (let y = 70; y <= 73; y += 1) {
            slopeBlocks.set(keyOf(x, y, z), makeBlock(x === 60 && z === -76 && y === 71 ? 'chest' : 'stone', x, y, z));
          }
        }
      }
      // 西北 1.5 高栅栏 & 南侧 +1 阶双层树叶低顶，验证均报 围栏/上阶挡头 且绝不膨胀成 壁+8
      slopeBlocks.set(keyOf(62, 68, -77), makeBlock('oak_fence', 62, 68, -77));
      slopeBlocks.set(keyOf(63, 68, -75), makeBlock('dirt', 63, 68, -75));
      slopeBlocks.set(keyOf(63, 70, -75), makeBlock('oak_leaves', 63, 70, -75));
      slopeBlocks.set(keyOf(63, 71, -75), makeBlock('oak_leaves', 63, 71, -75));
      // 楼梯后方块（检验 #isBlockVisibleFromEye 穿透 dark_oak_stairs）
      slopeBlocks.set(keyOf(63, 69, -74), makeBlock('dark_oak_stairs', 63, 69, -74));
      slopeBlocks.set(keyOf(63, 69, -73), makeBlock('crafting_table', 63, 69, -73));

      const slopeBot = makePerceptionMockBot({
        x: 63.44,
        y: 68.0,
        z: -76.06,
        blocks: slopeBlocks,
      });
      const snap = sampleLocalGeometry(slopeBot, { x: 63.44, y: 68.0, z: -76.06 }, {
        includeGrid: true,
        gridRadius: 4,
        includeBlocks: true,
        radius: 12,
      });
      assert.equal(snap.localGrid?.origin.x, 63);
      assert.equal(snap.localGrid?.origin.z, -76, '悬边应吸附到真实支撑格 (63,68,-76)');
      assert.equal(snap.localGrid?.labeledElevationMap?.length, 9);
      const z77Row = snap.localGrid?.labeledElevationMap?.find((r) => r.startsWith('z=-77:')) ?? '';
      assert.ok(z77Row.includes('+3'), `elevationMap z=-77 右侧 +3 上坡不应被低射线遮成 ??: ${z77Row}`);
      const z76Row = snap.localGrid?.labeledElevationMap?.find((r) => r.startsWith('z=-76:')) ?? '';
      assert.ok(z76Row.includes('+0'), `自身支撑格 (63,-76) 高差必须为 +0: ${z76Row}`);

      const line = formatLocalSurroundingsViewLine(snap) ?? '';
      assert.ok(line.includes('东(') && line.includes('上坡+'), `东向应标出上坡趋势: ${line}`);
      assert.ok(line.includes('上阶挡头'), `双层树叶压顶的南向 +1 阶应识别为上阶挡头: ${line}`);
      assert.equal(line.includes('壁+8'), false, `围栏或 +1 低顶均不得膨胀成 壁+8: ${line}`);

      // 高空全密封密室 (60, 71, -76) 在 ceilingLayer (cy+3 = 71) 内必须为 ?（反透视）
      const ceilZ76 = snap.localGrid?.labeledCeilingLayer?.find((r) => r.startsWith('z=-76:')) ?? '';
      const x60ColIdx = snap.localGrid?.xCoords?.indexOf(60) ?? -1;
      const ceilChars = ceilZ76.replace(/^z=-?\d+:\s*/, '');
      assert.equal(ceilChars[x60ColIdx], '?', `斜上方全密封箱子 (60,71,-76) 在 ceilingLayer 必须为 ? 而非 C: ${ceilZ76}`);

      const mm = buildNearMinimap(slopeBot, { x: 63.44, y: 68.0, z: -76.06 }, [], { radius: 8 });
      const mmRow = mm.rows[mm.zCoords.indexOf(-77)] ?? '';
      assert.ok(mmRow.includes('123+'), `17×17 nearMinimap 上可步行 +4 坡顶不应被压成 ?: ${mmRow}`);

      const rtDir = await mkdtemp(join(tempRoot, 'mc31-t25-'));
      try {
        const { rt: rt25, conn: conn25 } = await createRt(slopeBot, 'mc31-t25', { stateDir: rtDir });
        try {
          const obs25 = await rt25.observe({ scope: 'local', includeBlocks: true, radius: 12 });
          const visNames = (obs25.localGeometry?.visibleBlocks ?? []).map((b) => `${b.name}@${b.position.x},${b.position.y},${b.position.z}`);
          assert.equal(visNames.some((s) => s.includes('chest@71,68,-76')), false, '实心石墙后的隐藏箱子绝不得透视泄露');
          assert.equal(visNames.some((s) => s.includes('chest@60,71,-76')), false, '高空全密封石室内的箱子绝不得被 upward DDA 泄露');
          assert.equal(visNames.some((s) => s.includes('crafting_table@63,69,-73')), true, 'dark_oak_stairs 后的工作台应正常可见');
        } finally {
          await rt25.dispose();
          await conn25.disconnect();
        }
      } finally {
        await rm(rtDir, { recursive: true, force: true });
      }
    });

    await test('26. 实服回归：4格实心小台地满血不误报受困，仅露侧面铁矿可感知并汇总可见矿脉块数', async () => {
    const caveBlocks = new Map();
    for (let x = -6; x <= 6; x += 1) {
      for (let z = -6; z <= 6; z += 1) {
        caveBlocks.set(keyOf(x, 60, z), makeBlock('stone', x, 60, z));
        for (let y = 61; y <= 67; y += 1) {
          caveBlocks.set(keyOf(x, y, z), makeBlock('air', x, y, z));
        }
      }
    }
    // 玩家站在 (0,65,0) 4 格高实心台地上 (y=60->64 落差 4 格)
    caveBlocks.set(keyOf(0, 64, 0), makeBlock('stone', 0, 64, 0));
    caveBlocks.set(keyOf(0, 63, 0), makeBlock('stone', 0, 63, 0));
    caveBlocks.set(keyOf(0, 62, 0), makeBlock('stone', 0, 62, 0));
    caveBlocks.set(keyOf(0, 61, 0), makeBlock('stone', 0, 61, 0));

    const ledgeBot = makePerceptionMockBot({ x: 0.5, y: 65, z: 0.5, health: 20, blocks: caveBlocks });
    const ledgeSnap = sampleLocalGeometry(ledgeBot, { x: 0.5, y: 65, z: 0.5 }, { radius: 8 });
    assert.equal(ledgeSnap.pitTopology?.perchTrapped, true);
    const healthyLine = formatLocalSurroundingsViewLine(ledgeSnap, { health: 20 }) ?? '';
    assert.equal(healthyLine.includes('【高台/树冠受困】'), false, `满血 4 格实心台地不应吓人报受困: ${healthyLine}`);
    assert.ok(healthyLine.includes('血量充足可直接跳下'), `满血 4 格实心台地应提示可直接跳下: ${healthyLine}`);
    const injuredLine = formatLocalSurroundingsViewLine(ledgeSnap, { health: 8 }) ?? '';
    assert.ok(injuredLine.includes('【高台/树冠受困】'), `低血 4 格台地仍应警示受困: ${injuredLine}`);
    const unknownHpLine = formatLocalSurroundingsViewLine(ledgeSnap) ?? '';
    assert.ok(unknownHpLine.includes('【高台/树冠受困】'), `血量未知时 4 格高台不得误说血量充足可直接跳下: ${unknownHpLine}`);

    // 矿脉聚簇与仅暴露侧面时严格 Anti-Xray 可见性
    const veinBlocks = new Map();
    for (let x = -6; x <= 6; x += 1) {
      for (let z = -6; z <= 6; z += 1) {
        veinBlocks.set(keyOf(x, 63, z), makeBlock('stone', x, 63, z));
        for (let y = 64; y <= 67; y += 1) veinBlocks.set(keyOf(x, y, z), makeBlock('air', x, y, z));
      }
    }
    // 2 格露出地面的可见铁矿 + 1 格完全埋在石壳后面的不可见铁矿（紧邻可见矿但被石墙遮蔽）
    veinBlocks.set(keyOf(2, 64, 0), makeBlock('iron_ore', 2, 64, 0));
    veinBlocks.set(keyOf(2, 65, 0), makeBlock('iron_ore', 2, 65, 0));
    veinBlocks.set(keyOf(3, 64, 0), makeBlock('stone', 3, 64, 0));
    veinBlocks.set(keyOf(3, 65, 0), makeBlock('stone', 3, 65, 0));
    veinBlocks.set(keyOf(4, 64, 0), makeBlock('iron_ore', 4, 64, 0));
    const oreBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: veinBlocks });
    const standaloneSnap = sampleLocalGeometry(oreBot, { x: 0.5, y: 64, z: 0.5 }, { radius: 12 });
    const standaloneIron = standaloneSnap.nearbyResources.find((r) => r.kind === 'iron_ore');
    assert.equal(standaloneIron?.visibleCount, 2, '独立调用 sampleLocalGeometry 也必须默认防透视，不得泄露石墙后第 3 格');
    const oreDir = await mkdtemp(join(tmpdir(), 'mc-ore-vis-'));
    try {
      const { rt: oreRt, conn: oreConn } = await createRt(oreBot, 'mc-ore-vis', { stateDir: oreDir });
      try {
        const oreView = await oreRt.renderWorldView();
        assert.ok(oreView && oreView.includes('铁矿石') && oreView.includes('可见约 2 格'), `只应统计 2 格可见矿脉，不得透视石墙后第3格: ${oreView}`);
      } finally {
        await oreRt.dispose();
        await oreConn.disconnect();
      }
    } finally {
      await rm(oreDir, { recursive: true, force: true });
    }
  });

  await test('27. 眼部 ±0.24 贴边窒息感知、mc_set_reflex_policy 视野回显/重生保留 与 空闲深水自动踩水', async () => {
    // 27a. 眼部 ±0.24 贴边窒息：位置 (102.14, 11, -60.5)，中心 (102,12,-61) 空气，西侧 (101,12,-61) 沙砾 -> suffocating=true
    const sufBlocks = new Map();
    sufBlocks.set(keyOf(102, 10, -61), makeBlock('stone', 102, 10, -61));
    sufBlocks.set(keyOf(102, 11, -61), makeBlock('air', 102, 11, -61));
    sufBlocks.set(keyOf(102, 12, -61), makeBlock('air', 102, 12, -61));
    sufBlocks.set(keyOf(101, 12, -61), makeBlock('gravel', 101, 12, -61));
    const propBot = makePerceptionMockBot({ x: 102.14, y: 11, z: -60.5, blocks: sufBlocks });
    const propSnap = sampleProprioception(
      propBot,
      { health: 20, food: 20, airborne: false, position: { x: 102.14, y: 11, z: -60.5 } },
      { dimension: 'overworld', timeOfDay: 1000, isSleeping: false, heldItem: null },
    );
    assert.equal(propSnap.suffocating, true, '贴边蹭进沙砾必须在本体感知报 suffocating: true');
    assert.ok(propSnap.hazards?.includes('头部卡在实心方块中(窒息)'));

    // 27a-2. formatDamageCauseCn 防原型污染 + 空 damage_type 注册表清空旧缓存
    const protoCause = formatDamageCauseCn('minecraft:constructor');
    assert.equal(protoCause.includes('function'), false, `constructor 不得泄漏 Object.prototype: ${protoCause}`);
    const regBot = {};
    assert.equal(recordCapturedDamageTypePacket(regBot, { id: 'minecraft:damage_type', entries: [{ key: 'minecraft:in_wall' }] }), true);
    assert.equal(getCapturedDamageTypes(regBot)?.get(0), 'in_wall');
    assert.equal(recordCapturedDamageTypePacket(regBot, { id: 'minecraft:damage_type', entries: [] }), true);
    assert.equal(getCapturedDamageTypes(regBot)?.size, 0, '合法空 damage_type 注册表应清理旧映射缓存');

    // 27b. 空闲深水踩水 + mc_set_reflex_policy 开关查询/视野回显/关闭 on-drowning 停踩水/重生保留
    const waterBlocks = new Map();
    for (let x = -3; x <= 3; x += 1) {
      for (let z = -3; z <= 3; z += 1) {
        waterBlocks.set(keyOf(x, 60, z), makeBlock('stone', x, 60, z));
        waterBlocks.set(keyOf(x, 61, z), makeBlock('water', x, 61, z));
        waterBlocks.set(keyOf(x, 62, z), makeBlock('water', x, 62, z));
        waterBlocks.set(keyOf(x, 63, z), makeBlock('air', x, 63, z));
      }
    }
    const ctrlLog = [];
    const swimBot = makePerceptionMockBot({
      x: 0.5,
      y: 62.1,
      z: 0.5,
      isInWater: true,
      onGround: false,
      oxygenLevel: 20,
      blocks: waterBlocks,
    });
    swimBot.setControlState = (ctrl, val) => {
      ctrlLog.push([ctrl, val]);
    };
    const { rt: swRt, conn: swConn } = await createRt(swimBot, 'mc-water-reflex-ux');
    try {
      const swTools = createMcTools(swRt);
      const polTool = swTools.find((t) => t.name === 'mc_set_reflex_policy');
      assert.ok(polTool);

      // 全开时视野不包含「已关闭反射」
      const initialView = (await swRt.renderWorldView()) ?? '';
      assert.equal(initialView.includes('已关闭反射'), false);
      const qAll = await polTool.execute({ channel: 'all' }, {});
      assert.equal(qAll.ok, true);
      assert.deepEqual(qAll.disabledChannels, []);

      // 浅滩踩底（onGround: true）或头顶封死时不踩水
      swimBot.entity.onGround = true;
      await swRt.pumpReflexNow();
      assert.equal(ctrlLog.some(([c, v]) => c === 'jump' && v === true), false, '浅滩踩底时不触发踩水 jump');
      swimBot.entity.onGround = false;
      waterBlocks.set(keyOf(0, 63, 0), makeBlock('stone', 0, 63, 0));
      await swRt.pumpReflexNow();
      assert.equal(ctrlLog.some(([c, v]) => c === 'jump' && v === true), false, '头顶封死时不踩水顶墙');
      waterBlocks.set(keyOf(0, 63, 0), makeBlock('air', 0, 63, 0));

      // 空闲且处于深水浮游时，pumpReflexNow 应开启 jump 踩水
      ctrlLog.length = 0;
      await swRt.pumpReflexNow();
      assert.ok(
        ctrlLog.some(([c, v]) => c === 'jump' && v === true),
        `空闲期在水中未沉底前应开启 jump 踩水，实际: ${JSON.stringify(ctrlLog)}`,
      );

      // 关闭 on-drowning：立即停踩水 + 视野出现已关闭反射
      ctrlLog.length = 0;
      const offRes = await polTool.execute({ channel: 'on-drowning', policy: { enabled: false } }, {});
      assert.equal(offRes.ok, true);
      assert.deepEqual(offRes.disabledChannels, ['on-drowning']);
      assert.ok(ctrlLog.some(([c, v]) => c === 'jump' && v === false), '关闭 on-drowning 时应立刻松开踩水 jump');
      const disabledView = (await swRt.renderWorldView()) ?? '';
      assert.ok(disabledView.includes('已关闭反射（mc_set_reflex_policy）：on-drowning'), `视野应回显已关闭反射: ${disabledView}`);

      // 模拟死亡与复活：实体自主关闭的反射设置应保留，且 pumpReflexNow 仍不触发踩水
      swimBot.emit('death');
      swimBot.emit('spawn');
      ctrlLog.length = 0;
      await swRt.pumpReflexNow();
      assert.equal(ctrlLog.some(([c, v]) => c === 'jump' && v === true), false, '死亡重生后禁用期间仍不得踩水');
      const postDeathRes = await polTool.execute({ channel: 'on-drowning' }, {});
      assert.equal(postDeathRes.channels['on-drowning'], false, '死亡重生后应保留实体的反射开关设置');
    } finally {
      await swRt.dispose();
      await swConn.disconnect();
    }
  });

  await test('28. 高台落差去误导与俯瞰视线 + 村落建筑群独立识别 + 远方村民保底 + scout seek=village/structure', async () => {
    // 28a. 孤立高台：周围落差标为「落差-N / 高落差/陡降」（不误标深坑）、elevationMap 往下显 -8 / vv、且绝不透视密封地下洞穴、未加载边界与矮墙后深坑
    const pillarBlocks = new Map();
    for (let x = -12; x <= 12; x += 1) {
      for (let z = -12; z <= 12; z += 1) {
        // 西侧(x <= -3) 压更低到 y=105 (-11 格，应显示 vv)，其余地面 y=108 (-8 格，应显示 -8)
        const floorY = x <= -3 ? 105 : 108;
        pillarBlocks.set(keyOf(x, floorY, z), makeBlock('grass_block', x, floorY, z, { biome: 'forest' }));
        pillarBlocks.set(keyOf(x, floorY - 1, z), makeBlock('stone', x, floorY - 1, z));
        // 地下洞穴空腔（被 y=108 草+石密封盖死，绝不允许被高台俯瞰透视出来）
        if (x >= 2 && x <= 4 && z >= 2 && z <= 4) {
          pillarBlocks.set(keyOf(x, 102, z), makeBlock('stone', x, 102, z));
          pillarBlocks.set(keyOf(x, 103, z), makeBlock('air', x, 103, z));
          pillarBlocks.set(keyOf(x, 104, z), makeBlock('air', x, 104, z));
        }
      }
    }
    // 中央 (0, 109..116, 0) 泥土/圆石孤立柱（站立面 y=117）；后续在东侧(x=2, z=0)测试实墙遮挡
    for (let y = 109; y <= 116; y += 1) {
      pillarBlocks.set(keyOf(0, y, 0), makeBlock('cobblestone', 0, y, 0));
    }
    const pillarBot = makePerceptionMockBot({ x: 0.5, y: 117, z: 0.5, blocks: pillarBlocks });
    const pillarGeo = sampleLocalGeometry(pillarBot, { x: 0.5, y: 117, z: 0.5 }, { radius: 12, includeGrid: true });
    assert.ok(pillarGeo.pitTopology?.perchTrapped === true, '孤立柱顶应识别为 perchTrapped');
    assert.ok(
      pillarGeo.surroundings.every((s) => s.status === 'drop_off' && s.labelCn.startsWith('落差-') && !s.labelCn.includes('深坑')),
      `高台八向不得再写深坑: ${JSON.stringify(pillarGeo.surroundings)}`,
    );
    assert.ok(
      pillarGeo.edges.some((e) => e.kind === 'drop_off' && e.label === '高落差/陡降'),
      `drop_off 边缘应改为高落差/陡降: ${JSON.stringify(pillarGeo.edges)}`,
    );
    const surLine = formatLocalSurroundingsViewLine(pillarGeo, { health: 20 }) ?? '';
    assert.equal(surLine.includes('深坑'), false, `高台摘要不得含「深坑」误导词: ${surLine}`);
    assert.ok(surLine.includes('落差-8'), `高台摘要应保留落差深度: ${surLine}`);

    const elevRows = pillarGeo.localGrid?.labeledElevationMap ?? [];
    assert.equal(elevRows.length, 9);
    const centerElevRow = elevRows.find((r) => r.startsWith('z=0:')) ?? '';
    assert.ok(centerElevRow.includes('+0'), `中心格应为 +0: ${centerElevRow}`);
    assert.ok(centerElevRow.includes('-8'), `高台外 8 格落差地面(站在y=109)应显示 -8 而非 ##: ${centerElevRow}`);
    assert.ok(centerElevRow.includes('vv'), `落差超 9 格区域应显示 vv 而非 ##: ${centerElevRow}`);
    assert.equal(centerElevRow.includes('##'), false, `四面开阔柱周不应误报实墙 ##: ${centerElevRow}`);

    // 密封地下洞穴所在象限 (x=2..4, z=2..4) 只能看到密封地表 y=108 (-8)，绝不透视下方洞穴(-14/vv)
    for (const zCave of [2, 3, 4]) {
      const caveRowTokens = (elevRows.find((r) => r.startsWith(`z=${zCave}:`)) ?? '').split(':')[1]?.trim().split(' ') ?? [];
      for (const colIdx of [6, 7, 8]) {
        assert.equal(caveRowTokens[colIdx], '-8', `密封地表 y=108 下方洞穴不得泄露为更深格: z=${zCave} col=${colIdx} tok=${caveRowTokens[colIdx]}`);
      }
    }

    // 半空掉落列若低于 cy 遇未加载区块(null) 必须标 ?? 而非 ## / vv；且 1 格齐腰高实墙不得泄露墙后 >=15 格深坑 vv
    const edgeCaseBot = {
      ...pillarBot,
      blockAt: (pos) => {
        const bx = Math.floor(pos.x);
        const by = Math.floor(pos.y);
        const bz = Math.floor(pos.z);
        if (bx === -2 && bz === 0 && by <= 116) return null;
        if (bx === 1 && bz === 0 && by === 117) return makeBlock('stone', 1, 117, 0);
        if (bx === 2 && bz === 0 && by <= 116) return makeBlock('air', 2, by, 0);
        return pillarBot.blockAt(pos);
      },
    };
    const edgeCaseGeo = sampleLocalGeometry(edgeCaseBot, { x: 0.5, y: 117, z: 0.5 }, { radius: 12, includeGrid: true });
    const edgeCaseRow = (edgeCaseGeo.localGrid?.elevationMap?.[4] ?? '').split(' ');
    assert.equal(edgeCaseRow[2], '??', `x=-2 脚下未加载(null)不得误报 ## 或 vv: ${edgeCaseGeo.localGrid?.elevationMap?.[4]}`);
    assert.equal(edgeCaseRow[6], '??', `x=1 齐腰实墙挡住后方 x=2 (>=15格深坑) 不得通过 cy+0.5 射线泄露 vv: ${edgeCaseGeo.localGrid?.elevationMap?.[4]}`);

    // 验证被实墙遮挡的半空掉落列不会透视：东侧 x=2 从地面 y=109 向上筑到 y=124 的实墙，则 x=2 报 ##，x=3,4 在柱顶视线被挡应标 ??
    for (let y = 109; y <= 124; y += 1) {
      pillarBlocks.set(keyOf(2, y, 0), makeBlock('stone', 2, y, 0));
    }
    const blockedGeo = sampleLocalGeometry(pillarBot, { x: 0.5, y: 117, z: 0.5 }, { radius: 12, includeGrid: true });
    const blockedCenterTokens = (blockedGeo.localGrid?.elevationMap?.[4] ?? '').split(' ');
    assert.equal(blockedCenterTokens[6], '##', '实墙自身 x=2 上方无落脚点应为 ##');
    assert.equal(blockedCenterTokens[7], '??', '实墙后被遮挡的低地面 x=3 不得通过柱缘俯瞰透视');
    assert.equal(blockedCenterTokens[8], '??', '实墙后被遮挡的低地面 x=4 不得通过柱缘俯瞰透视');

    // 定向俯瞰：柱顶朝南看也应能看见地面而不是满屏 ?????
    const dirViewSouth = buildDirectionalFineView(pillarBot, { x: 0.5, y: 117, z: 0.5 }, {
      dir: resolveDirectionVector({ direction: 'south', yaw: 0 }),
      startDist: 1,
      endDist: 10,
      width: 5,
    });
    assert.ok(dirViewSouth.visibleRatio >= 0.5, `柱顶朝南俯瞰不应被自身脚下方块全遮成 ?????: ratio=${dirViewSouth.visibleRatio}`);

    // 28b. 宏观地貌独立建筑群/村落识别、自建排除、远方建筑线索（地表开 / 地下关）与模糊记忆保留
    const worldBlocks = new Map();
    for (let x = -72; x <= 72; x += 1) {
      for (let z = -72; z <= 72; z += 1) {
        worldBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z, { biome: 'meadow' }));
      }
    }
    // 东侧 10 格插火把（markers）
    worldBlocks.set(keyOf(12, 64, 0), makeBlock('torch', 12, 64, 0, { light: 14, biome: 'meadow' }));
    // 自身旁边 x=-8 自建木屋（应被 isSelfPlacedBlock 排除，不抢占外部村落坐标）
    for (const dx of [-8, -10]) {
      worldBlocks.set(keyOf(dx, 64, 0), makeBlock('oak_planks', dx, 64, 0, { biome: 'meadow' }));
    }
    // 西南方向模拟真实村庄暴露屋顶、村道、农田与工作站成片区块（供 64 格极坐标射线采样命中）
    for (let x = -46; x <= -28; x += 1) {
      for (let z = 12; z <= 24; z += 1) {
        if (x >= -34 && z <= 18) {
          worldBlocks.set(keyOf(x, 64, z), makeBlock('dirt_path', x, 64, z, { biome: 'meadow' }));
        } else if (x >= -41 && x <= -35 && z <= 18) {
          worldBlocks.set(keyOf(x, 64, z), makeBlock('farmland', x, 64, z, { biome: 'meadow' }));
          worldBlocks.set(keyOf(x, 65, z), makeBlock('wheat', x, 65, z, { biome: 'meadow' }));
        } else if (x >= -46 && x <= -38 && z >= 19) {
          worldBlocks.set(keyOf(x, 64, z), makeBlock('oak_stairs', x, 64, z, { biome: 'meadow' }));
        } else if (x >= -37 && x <= -30 && z >= 19) {
          worldBlocks.set(keyOf(x, 64, z), makeBlock('stripped_oak_log', x, 64, z, { biome: 'meadow' }));
        }
      }
    }
    worldBlocks.set(keyOf(-33, 64, 15), makeBlock('composter', -33, 64, 15, { biome: 'meadow' }));
    worldBlocks.set(keyOf(-44, 65, 22), makeBlock('hay_block', -44, 65, 22, { biome: 'meadow' }));
    // 东南方向补一些树木与岩石以测试 regionImpressions 不会被自然地貌把 structure 挤掉
    for (let x = -56; x <= -20; x += 4) {
      worldBlocks.set(keyOf(x, 64, 28), makeBlock('oak_log', x, 64, 28, { biome: 'meadow' }));
      worldBlocks.set(keyOf(x, 64, 32), makeBlock('andesite', x, 64, 32, { biome: 'meadow' }));
    }
    // 额外布置自建耕地+作物(y+1)以及天然苔藓地毯，验证均不误判为外部人工建筑
    worldBlocks.set(keyOf(-8, 63, 4), makeBlock('farmland', -8, 63, 4, { biome: 'meadow' }));
    worldBlocks.set(keyOf(-8, 64, 4), makeBlock('wheat', -8, 64, 4, { biome: 'meadow' }));
    worldBlocks.set(keyOf(8, 64, 4), makeBlock('moss_carpet', 8, 64, 4, { biome: 'meadow' }));
    worldBlocks.set(keyOf(8, 64, 8), makeBlock('pale_moss_carpet', 8, 64, 8, { biome: 'pale_garden' }));
    const isSelfMock = (pos, blockName) =>
      (Math.abs(pos.x + 8) <= 2 && pos.z === 0) ||
      (pos.x === -8 && pos.z === 4 && pos.y === 63 && blockName === 'farmland');
    const worldBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: worldBlocks });
    const macroSnap = sampleMacroTopography(worldBot, { x: 0.5, y: 64, z: 0.5 }, {
      radius: 64,
      targetKind: 'all',
      isSelfPlacedBlock: isSelfMock,
    });
    const markerLm = macroSnap.landmarks.find((l) => l.kind === 'markers');
    const structLm = macroSnap.landmarks.find((l) => l.kind === 'structure');
    assert.ok(markerLm && markerLm.label === '人工火把/路标', `火把仍应归为 markers: ${JSON.stringify(macroSnap.landmarks)}`);
    assert.ok(structLm !== undefined, `外部村落建筑必须拆分为独立 structure 地标: ${JSON.stringify(macroSnap.landmarks)}`);
    assert.equal(structLm.isSelfBuilt, false);
    assert.equal(structLm.label, '人工建筑群/疑似村落', `多点村落样本应报人工建筑群/疑似村落: ${JSON.stringify(structLm)}`);
    assert.ok((structLm.structureClusterCount ?? 0) >= 3, `structureClusterCount 应 >= 3: ${JSON.stringify(structLm)}`);
    assert.ok(structLm.position.x <= -28, `应跳过 x=-8/-10 自建木屋与自耕农田指向外部村落: ${JSON.stringify(structLm)}`);

    // targetKind='structure' 当仅存在自建木屋时回退到自建建筑；只含自建的区块不得将 structure 写入 regionImpressions
    const onlySelfBlocks = new Map();
    for (let x = -40; x <= 40; x += 1) {
      for (let z = -40; z <= 40; z += 1) {
        onlySelfBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z, { biome: 'meadow' }));
      }
    }
    for (let x = 8; x <= 16; x += 4) {
      onlySelfBlocks.set(keyOf(x, 64, 0), makeBlock('oak_planks', x, 64, 0, { biome: 'meadow' }));
    }
    const onlySelfBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: onlySelfBlocks });
    const onlySelfMacro = sampleMacroTopography(onlySelfBot, { x: 0.5, y: 64, z: 0.5 }, {
      radius: 32,
      targetKind: 'structure',
      isSelfPlacedBlock: () => true,
    });
    assert.equal(onlySelfMacro.landmarks[0]?.isSelfBuilt, true, '仅有自建建筑且显式查 targetKind=structure 时应回退标注 isSelfBuilt: true');
    assert.equal(
      onlySelfMacro.regionImpressions.some((imp) => imp.features.includes('structure')),
      false,
      `仅含自建建筑的区块不得向 WorldLedger 写入 structure: ${JSON.stringify(onlySelfMacro.regionImpressions)}`,
    );

    const villageImpression = macroSnap.regionImpressions.find((imp) => imp.features.includes('structure'));
    assert.ok(villageImpression !== undefined, `regionImpressions 应保留 structure 特征: ${JSON.stringify(macroSnap.regionImpressions)}`);
    assert.ok(
      villageImpression.summary.includes('建筑'),
      `regionImpressions 摘要应保留建筑线索: ${JSON.stringify(villageImpression)}`,
    );

    const wp = new WorldPerception();
    const surfaceView = wp.renderWorldViewSupplement({
      bot: worldBot,
      vitals: { health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 }, onGround: true, isInWater: false, isInLava: false },
      extras: { dimension: 'overworld', timeOfDay: 1000, isRaining: false, thunderState: 0, skyLight: 15, blockLight: 0 },
      observedEntities: [],
      farObservedEntities: [],
      detailedRadius: 32,
      farHorizon: 96,
      nowMs: 10_000,
      includeMaps: false,
      isSelfPlacedBlock: isSelfMock,
    });
    assert.ok(
      surfaceView.macroStructuresLine?.includes('- 远方建筑线索：人工建筑群/疑似村落'),
      `地表常态 world-view(includeMaps=false) 应提示远方建筑线索: ${surfaceView.macroStructuresLine}`,
    );

    // 封闭室内（enclosedSheltered: true）即使窗边天光高也不能透视墙外村落
    const indoorView = wp.renderWorldViewSupplement({
      bot: worldBot,
      vitals: { health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 }, onGround: true, isInWater: false, isInLava: false },
      extras: { dimension: 'overworld', timeOfDay: 1000, isRaining: false, thunderState: 0, skyLight: 15, blockLight: 14 },
      observedEntities: [],
      farObservedEntities: [],
      detailedRadius: 32,
      farHorizon: 96,
      nowMs: 10_500,
      includeMaps: false,
      enclosedSheltered: true,
      isSelfPlacedBlock: isSelfMock,
    });
    assert.equal(indoorView.macroStructuresLine, null, '封闭室内不得泄露窗外地表远方建筑线索');

    // 地下封顶（含 20 格挑高溶洞顶：ceiling y=70, dy=+20）绝不透视头顶地表的村落建筑线索
    worldBlocks.set(keyOf(0, 70, 0), makeBlock('stone', 0, 70, 0, { skyLight: 0 }));
    for (let x = -2; x <= 2; x += 1) {
      for (let z = -2; z <= 2; z += 1) {
        worldBlocks.set(keyOf(x, 49, z), makeBlock('stone', x, 49, z));
        worldBlocks.set(keyOf(x, 50, z), makeBlock('air', x, 50, z, { skyLight: 0 }));
        worldBlocks.set(keyOf(x, 51, z), makeBlock('air', x, 51, z, { skyLight: 0 }));
      }
    }
    const caveBot = makePerceptionMockBot({ x: 0.5, y: 50, z: 0.5, blocks: worldBlocks });
    const caveView = wp.renderWorldViewSupplement({
      bot: caveBot,
      vitals: { health: 20, food: 20, position: { x: 0.5, y: 50, z: 0.5 }, onGround: true, isInWater: false, isInLava: false },
      extras: { dimension: 'overworld', timeOfDay: 1000, isRaining: false, thunderState: 0, skyLight: 0, blockLight: 0 },
      observedEntities: [],
      farObservedEntities: [],
      detailedRadius: 32,
      farHorizon: 96,
      nowMs: 12_000,
      includeMaps: false,
      isSelfPlacedBlock: isSelfMock,
    });
    assert.equal(caveView.macroStructuresLine, null, '挑高地下腔体模式(dy<=32)不得泄露地表远方建筑线索');

    // 28c. 远方实体：10 组动物/玩家拥挤(> maxTotal=8)下，真实 villager/iron_golem 仍获保底名额，且同名玩家 'Villager' 仍排第 0 玩家梯队
    const crowdedFar = [];
    let eid = 100;
    const pushCluster = (displayName, category, count, x, z) => {
      for (let i = 0; i < count; i += 1) {
        const idNum = eid++;
        crowdedFar.push({
          handle: `e-${idNum}`,
          displayName,
          category,
          position: { x: x + (i % 2), y: 64, z: z + Math.floor(i / 2) },
          distance: Math.hypot(x, z),
        });
      }
    };
    pushCluster('Sheep', 'passiveMob', 6, 45, 0);
    pushCluster('Rabbit', 'passiveMob', 6, -45, 0);
    pushCluster('Cow', 'passiveMob', 5, 0, 45);
    pushCluster('Pig', 'passiveMob', 5, 0, -45);
    pushCluster('Chicken', 'passiveMob', 5, 35, 35);
    pushCluster('Donkey', 'passiveMob', 4, -35, -35);
    pushCluster('Horse', 'passiveMob', 4, 55, -20);
    pushCluster('Fox', 'passiveMob', 4, -55, 20);
    pushCluster('Villager', 'player', 1, 50, 50);
    pushCluster('Villager', 'passiveMob', 1, -48, 48);
    pushCluster('Iron Golem', 'passiveMob', 1, -50, 50);

    const farGroups = summarizeFarEntities(crowdedFar, null, { x: 0.5, y: 64, z: 0.5 });
    assert.equal(farGroups.length, 8, `远方实体上限为 8 组: ${JSON.stringify(farGroups)}`);
    assert.equal(farGroups[0]?.bucket, 'player', `同名玩家 Villager 必须维持 rank 0 玩家优先级: ${JSON.stringify(farGroups)}`);
    const farLine = formatFarEntitiesViewLine(farGroups, 32, 96) ?? '';
    assert.ok(farLine.includes('村民'), `>8 组动物拥挤时 1 只村民仍不得被挤出远方视野: ${farLine}`);
    assert.ok(farLine.includes('铁傀儡'), `>8 组动物拥挤时 1 只铁傀儡仍不得被挤出远方视野: ${farLine}`);

    // 28d. scout seek='village' 与 seek='structure'（含 zombie_villager 防误判、近距离实体命中、moveNear 后使用最新坐标估算）
    const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b.code]));
    const scoutCode = builtins.get('scout');
    assert.ok(scoutCode);
    const scoutVillageRes = await runner.start(
      scoutCode,
      { direction: 'southwest', seek: 'village', stepBlocks: 24, pollIntervalMs: 20 },
      {
        sense: {
          vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
          observe: async () => ({
            entities: [],
            farEntities: [{ label: '僵尸村民', bucket: 'hostile', directionCn: '东', approxDistance: 40, count: 2 }],
            macroTopography: {
              known: true,
              biomesSeen: ['草甸'],
              landmarks: [
                { kind: 'structure', label: '自建建筑', isSelfBuilt: true, structureClusterCount: 4, position: { x: -4, y: 64, z: 4 }, distance: 6 },
                { kind: 'structure', label: '人工建筑群/疑似村落', isSelfBuilt: false, structureClusterCount: 5, position: { x: -40, y: 64, z: 20 }, distance: 45 },
              ],
              sectors: [{ directionCn: '西南', dominantLabelCn: '草原平地', loadedCount: 10 }],
            },
          }),
        },
        actions: {
          moveNear: async () => ({ ok: true, outcome: 'success' }),
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 6000 },
    ).done;
    assert.equal(scoutVillageRes.output?.ok, true);
    assert.equal(scoutVillageRes.output?.status, 'scout_target_found');
    assert.equal(scoutVillageRes.output?.targetFound?.kind, 'village');
    assert.equal(scoutVillageRes.output?.targetFound?.source, 'structure_cluster');
    assert.equal(scoutVillageRes.output?.targetFound?.position?.x, -40);

    const scoutStructRes = await runner.start(
      scoutCode,
      { direction: 'east', seek: 'structure', stepBlocks: 24, pollIntervalMs: 20 },
      {
        sense: {
          vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
          observe: async () => ({
            entities: [],
            farEntities: [],
            macroTopography: {
              known: true,
              biomesSeen: ['草原'],
              landmarks: [
                { kind: 'structure', label: '人工建筑/设施', isSelfBuilt: false, structureClusterCount: 1, position: { x: 30, y: 64, z: 0 }, distance: 30 },
              ],
              sectors: [],
            },
          }),
        },
        actions: {
          moveNear: async () => ({ ok: true, outcome: 'success' }),
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 6000 },
    ).done;
    assert.equal(scoutStructRes.output?.status, 'scout_target_found');
    assert.equal(scoutStructRes.output?.targetFound?.kind, 'structure');
    assert.equal(scoutStructRes.output?.targetFound?.position?.x, 30);

    // 近距离实体 Iron Golem（带空格与 minecraft: 前缀兜底）命中 source: 'entity'
    const scoutEntityRes = await runner.start(
      scoutCode,
      { direction: 'south', seek: 'village', stepBlocks: 24, pollIntervalMs: 20 },
      {
        sense: {
          vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
          observe: async () => ({
            entities: [
              { name: 'minecraft:iron_golem', displayName: 'Iron Golem', position: { x: 12, y: 64, z: 18 }, distance: 21.4, directionCn: '南' },
            ],
            farEntities: [],
            macroTopography: { known: true, biomesSeen: ['草原'], landmarks: [], sectors: [] },
          }),
        },
        actions: {
          moveNear: async () => ({ ok: true, outcome: 'success' }),
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 6000 },
    ).done;
    assert.equal(scoutEntityRes.output?.status, 'scout_target_found');
    assert.equal(scoutEntityRes.output?.targetFound?.source, 'entity');
    assert.equal(scoutEntityRes.output?.targetFound?.position?.x, 12);

    // 远方实体仅在 moveNear 之后出现时，估算坐标必须使用移动后的新 vitals().position（并且跳过僵尸村民）
    let movedPos = { x: 100, y: 120, z: -400 };
    let obsCalls = 0;
    const scoutFarVillagerRes = await runner.start(
      scoutCode,
      { direction: 'west', seek: 'village', stepBlocks: 40, pollIntervalMs: 20 },
      {
        sense: {
          vitals: async () => ({ health: 20, food: 20, position: movedPos }),
          observe: async () => {
            obsCalls += 1;
            if (obsCalls === 1) {
              return {
                entities: [],
                farEntities: [{ label: '僵尸村民', bucket: 'hostile', directionCn: '东', approxDistance: 35, count: 1 }],
                macroTopography: { known: true, biomesSeen: ['草甸'], landmarks: [], sectors: [] },
              };
            }
            return {
              entities: [],
              farEntities: [{ label: '村民·农民', bucket: 'passive_land', directionCn: '西', approxDistance: 60, count: 2 }],
              macroTopography: { known: true, biomesSeen: ['草甸'], landmarks: [], sectors: [] },
            };
          },
        },
        actions: {
          moveNear: async (args) => {
            movedPos = { x: args.position.x, y: args.position.y, z: args.position.z };
            return { ok: true, outcome: 'success' };
          },
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 6000 },
    ).done;
    assert.equal(scoutFarVillagerRes.output?.status, 'scout_target_found');
    assert.equal(scoutFarVillagerRes.output?.targetFound?.source, 'far_entity');
    assert.equal(scoutFarVillagerRes.output?.targetFound?.approximate, true);
    assert.equal(scoutFarVillagerRes.output?.targetFound?.position?.x, 0, `移动后到 x=60 再向西 60 格应估算为 x=0，而非使用旧原点 x=100 算出 40: ${JSON.stringify(scoutFarVillagerRes.output)}`);
  });

  await test('29. 全视距可见房屋聚栋与村落识别：近场聚栋/房屋墙体/正门反透视/屋顶站位 + 72格区块调色板快筛抗饿与山体/地下隔离 + scout 寻村接入', async () => {
    // 29a. 近中场 2 栋独立木石房屋（中间由 dirt_path 村道隔开），1 栋带正面可见门与背面遮挡门
    const nearBlocks = new Map();
    for (let x = -28; x <= 28; x += 1) {
      for (let z = -28; z <= 28; z += 1) {
        nearBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z, { biome: 'plains' }));
      }
    }
    const placeSimpleHouse = (x0, z0, options = {}) => {
      for (let dx = 0; dx < 5; dx += 1) {
        for (let dz = 0; dz < 5; dz += 1) {
          const isEdge = dx === 0 || dx === 4 || dz === 0 || dz === 4;
          if (isEdge) {
            nearBlocks.set(keyOf(x0 + dx, 64, z0 + dz), makeBlock('cobblestone', x0 + dx, 64, z0 + dz));
            nearBlocks.set(keyOf(x0 + dx, 65, z0 + dz), makeBlock('oak_planks', x0 + dx, 65, z0 + dz));
            nearBlocks.set(keyOf(x0 + dx, 66, z0 + dz), makeBlock('oak_planks', x0 + dx, 66, z0 + dz));
          }
          nearBlocks.set(keyOf(x0 + dx, 67, z0 + dz), makeBlock('oak_stairs', x0 + dx, 67, z0 + dz));
        }
      }
      // 朝向观测者的正面窗户与正门
      nearBlocks.set(keyOf(x0 + 2, 65, z0), makeBlock('glass_pane', x0 + 2, 65, z0));
      nearBlocks.set(keyOf(x0, 64, z0 + 2), makeBlock('oak_door', x0, 64, z0 + 2));
      nearBlocks.set(keyOf(x0, 65, z0 + 2), makeBlock('oak_door', x0, 65, z0 + 2));
      if (options.rearDoor) {
        // 背面（远离观测者）的遮挡门，绝不能穿透正面实墙暴露给玩家
        nearBlocks.set(keyOf(x0 + 4, 64, z0 + 2), makeBlock('oak_door', x0 + 4, 64, z0 + 2));
        nearBlocks.set(keyOf(x0 + 4, 65, z0 + 2), makeBlock('oak_door', x0 + 4, 65, z0 + 2));
      }
    };
    // House 1: x=5..9, z=-2..2 (距离 (0.5,64,0.5) 约 5 格，正门在 x=5,z=0；后门在 x=9,z=0)
    placeSimpleHouse(5, -2, { rearDoor: true });
    // House 2: x=6..10, z=7..11 (与 House 1 隔着 z=3..6 的 4 格 dirt_path 村道，视线斜向无遮挡且绝不合并)
    placeSimpleHouse(6, 7, { rearDoor: false });
    for (let x = 4; x <= 11; x += 1) {
      for (let z = 3; z <= 6; z += 1) {
        nearBlocks.set(keyOf(x, 63, z), makeBlock('dirt_path', x, 63, z, { biome: 'plains' }));
      }
    }

    const nearBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: nearBlocks });
    const nearSnap = detectVisibleBuildings(nearBot, { x: 0.5, y: 64, z: 0.5 }, { radius: 32 });
    const extNear = nearSnap.buildings.filter((b) => !b.isSelfBuilt);
    assert.equal(extNear.length, 2, `被 5 格村道隔开的 2 栋房屋必须独立成栋，实际=${JSON.stringify(extNear)}`);
    assert.equal(extNear[0]?.styleLabelCn, '木石房屋');
    assert.equal(extNear[0]?.hasWindow, true);
    assert.equal(extNear[0]?.hasRoofStairsOrSlab, true);
    assert.equal(extNear[0]?.visibleDoorPos?.x, 5, `正面门(x=5)应可见，背面遮挡门(x=9)不得泄露: ${JSON.stringify(extNear[0])}`);
    assert.equal(nearSnap.hasVillagePathOrFarmNearby, true, '应检测到旁边 dirt_path 村道线索');

    const nearLine = formatVisibleBuildingsViewLine(nearSnap) ?? '';
    assert.ok(nearLine.includes('- 附近可见房屋（2 栋，疑似村落'), `多栋近场应识别为疑似村落: ${nearLine}`);

    // 近场面对 House 1 东侧正墙（避开正门 z=0，测 z=1），probeLocalEdges 应报「房屋/建筑墙体」而非「陡壁阻挡」
    const wallEdgeGeo = sampleLocalGeometry(nearBot, { x: 2.5, y: 64, z: 1.5 }, { radius: 12 });
    assert.ok(
      wallEdgeGeo.edges.some((e) => e.kind === 'steep_rise' && e.directionCn === '东' && e.label === '房屋/建筑墙体'),
      `面对房屋墙体应报「房屋/建筑墙体」而非陡壁: ${JSON.stringify(wallEdgeGeo.edges)}`,
    );

    // 站在 House 1 屋顶 (7.5, 68, 0.5) 上应触发 standingOnBuildingId 与屋顶前缀
    const roofBot = makePerceptionMockBot({ x: 7.5, y: 68, z: 0.5, blocks: nearBlocks });
    const roofSnap = detectVisibleBuildings(roofBot, { x: 7.5, y: 68, z: 0.5 }, { radius: 32 });
    assert.ok(roofSnap.standingOnBuildingId !== null, `站在房屋屋顶应识别 standingOnBuildingId: ${JSON.stringify(roofSnap)}`);
    const roofLine = formatVisibleBuildingsViewLine(roofSnap) ?? '';
    assert.ok(roofLine.includes('脚下为外部房屋屋顶'), `屋顶视野应带脚下屋顶前缀: ${roofLine}`);

    // 29b. 72 格远方村落：区块段调色板 O(1) 快筛 + 自建屋不饿死远方 + 山体/地下/室内反透视
    const STATE_BY_NAME = {
      air: 0,
      grass_block: 1,
      stone: 2,
      cobblestone: 3,
      oak_planks: 4,
      oak_stairs: 5,
      glass_pane: 6,
      oak_door: 7,
      oak_fence: 8,
      chest: 9,
      dirt_path: 10,
      farmland: 11,
      wheat: 12,
    };
    const blocksByStateId = {};
    for (const [bName, sid] of Object.entries(STATE_BY_NAME)) {
      blocksByStateId[sid] = { id: sid, stateId: sid, name: bName };
    }

    const chunkBlocks = new Map();
    for (let x = -88; x <= 80; x += 1) {
      for (let z = -32; z <= 88; z += 1) {
        chunkBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z, { skyLight: 15, biome: 'meadow' }));
      }
    }
    const buildFarHouse = (x0, z0, baseY) => {
      for (let dx = 0; dx < 6; dx += 1) {
        for (let dz = 0; dz < 6; dz += 1) {
          const isEdge = dx === 0 || dx === 5 || dz === 0 || dz === 5;
          if (isEdge) {
            chunkBlocks.set(keyOf(x0 + dx, baseY, z0 + dz), makeBlock('cobblestone', x0 + dx, baseY, z0 + dz, { skyLight: 15 }));
            chunkBlocks.set(keyOf(x0 + dx, baseY + 1, z0 + dz), makeBlock('oak_planks', x0 + dx, baseY + 1, z0 + dz, { skyLight: 15 }));
          }
          chunkBlocks.set(keyOf(x0 + dx, baseY + 2, z0 + dz), makeBlock('oak_stairs', x0 + dx, baseY + 2, z0 + dz, { skyLight: 15 }));
        }
      }
    };
    // 1) 身旁巨型自建木屋 (x=-6..6, z=3..12)，用于验证分块限额不会被自建木屋耗尽
    for (let dx = -6; dx <= 6; dx += 1) {
      for (let dz = 3; dz <= 12; dz += 1) {
        for (let y = 64; y <= 67; y += 1) {
          chunkBlocks.set(keyOf(dx, y, dz), makeBlock('oak_planks', dx, y, dz, { skyLight: 15 }));
        }
      }
    }
    // 2) 西南约 72 格高坡上露顶两栋村屋 (x=-56..-51, z=48..53) & (x=-44..-39, z=56..61) + 村道
    buildFarHouse(-56, 48, 66);
    buildFarHouse(-44, 56, 66);
    chunkBlocks.set(keyOf(-48, 65, 52), makeBlock('dirt_path', -48, 65, 52, { skyLight: 15 }));
    // 3) 东侧 55 格房屋 (x=52..57, z=-2..3)，但被 x=24..27 实心高山脊 (y=64..82) 严密挡住视线
    buildFarHouse(52, -2, 64);
    for (let sx = 24; sx <= 27; sx += 1) {
      for (let sz = -10; sz <= 10; sz += 1) {
        for (let sy = 64; sy <= 82; sy += 1) {
          chunkBlocks.set(keyOf(sx, sy, sz), makeBlock('stone', sx, sy, sz, { skyLight: 15 }));
        }
      }
    }
    // 4) 西南 40 格地下 y=20 废弃矿井 (skyLight=0)，绝不可透过草地被发现
    for (let mx = -36; mx <= -31; mx += 1) {
      chunkBlocks.set(keyOf(mx, 20, 20), makeBlock('oak_planks', mx, 20, 20, { skyLight: 0 }));
      chunkBlocks.set(keyOf(mx, 21, 20), makeBlock('oak_fence', mx, 21, 20, { skyLight: 0 }));
      chunkBlocks.set(keyOf(mx, 22, 20), makeBlock('stone', mx, 22, 20, { skyLight: 0 }));
    }
    chunkBlocks.set(keyOf(-32, 20, 21), makeBlock('chest', -32, 20, 21, { skyLight: 0 }));

    // 构造带 palette 与 traps 的模拟 ChunkColumn Map
    const MIN_Y = -64;
    const NUM_SECTIONS = 12; // -64 .. +127
    const columns = new Map();
    const getOrBuildColumn = (cx, cz) => {
      const ck = `${cx},${cz}`;
      if (columns.has(ck)) return columns.get(ck);
      const bxBase = cx * 16;
      const bzBase = cz * 16;
      const sections = new Array(NUM_SECTIONS).fill(null);
      for (let secIdx = 0; secIdx < NUM_SECTIONS; secIdx += 1) {
        const yBase = MIN_Y + secIdx * 16;
        const paletteSet = new Set([0]);
        for (let ly = 0; ly < 16; ly += 1) {
          const wy = yBase + ly;
          for (let lx = 0; lx < 16; lx += 1) {
            for (let lz = 0; lz < 16; lz += 1) {
              const blk = chunkBlocks.get(keyOf(bxBase + lx, wy, bzBase + lz));
              if (blk && STATE_BY_NAME[blk.name] !== undefined) {
                paletteSet.add(STATE_BY_NAME[blk.name]);
              }
            }
          }
        }
        const paletteArr = Array.from(paletteSet);
        const hasAnyBuildingOrClue = paletteArr.some((id) => id >= 4);
        if (!hasAnyBuildingOrClue) {
          // 荒野无建筑段：读取 data.get 直接抛错，反向证明 O(1) 调色板跳过真正生效
          sections[secIdx] = {
            solidBlockCount: paletteArr.length > 1 ? 16 : 0,
            palette: paletteArr,
            data: {
              palette: paletteArr,
              get() {
                throw new Error(`wilderness section (${cx},${secIdx},${cz}) should be skipped by palette!`);
              },
            },
          };
        } else {
          sections[secIdx] = {
            solidBlockCount: 16,
            palette: paletteArr,
            data: {
              palette: paletteArr,
              get(idx) {
                const ly = (idx >> 8) & 15;
                const lz = (idx >> 4) & 15;
                const lx = idx & 15;
                const blk = chunkBlocks.get(keyOf(bxBase + lx, yBase + ly, bzBase + lz));
                return blk && STATE_BY_NAME[blk.name] !== undefined ? STATE_BY_NAME[blk.name] : 0;
              },
            },
          };
        }
      }
      const colObj = {
        minY: MIN_Y,
        numSections: NUM_SECTIONS,
        sections,
        getSkyLight: ({ x, y, z }) => {
          const blk = chunkBlocks.get(keyOf(bxBase + (x & 15), y, bzBase + (z & 15)));
          return blk ? blk.skyLight : y >= 64 ? 15 : 0;
        },
      };
      columns.set(ck, colObj);
      return colObj;
    };

    const chunkBot = makePerceptionMockBot({ x: 0.5, y: 74, z: 0.5, blocks: chunkBlocks });
    chunkBot.world = { getColumn: (cx, cz) => getOrBuildColumn(cx, cz) };
    chunkBot.registry = { blocksByStateId };

    // 注：观测者位于较高山坡 y=74，跳过南面门口贴近地面也能平视西南山坡两栋远房屋顶，东侧被高达 y=82 的山脊挡住
    const isSelfCabin = (pos) => pos.x >= -6 && pos.x <= 6 && pos.z >= 3 && pos.z <= 12;
    const farSnap = detectVisibleBuildings(chunkBot, { x: 0.5, y: 74, z: 0.5 }, {
      radius: 96,
      isSelfPlacedBlock: isSelfCabin,
    });
    const extFar = farSnap.buildings.filter((b) => !b.isSelfBuilt);
    assert.equal(extFar.length, 2, `应精准发现西南 72 格露顶 2 栋外部村屋，且山脊东屋(x=52)与地下矿井(y=20)必须被全部拦下: ${JSON.stringify(extFar)}`);
    assert.ok(extFar.every((b) => b.anchorPos.x <= -35 && b.anchorPos.z >= 45), `发现房屋坐标应落在西南村落: ${JSON.stringify(extFar)}`);
    assert.equal(extFar.some((b) => b.anchorPos.x >= 45), false, '山脊背后东侧房屋(x=52)不得通过 3D DDA');
    assert.equal(extFar.some((b) => b.bounds.maxY <= 25), false, '地下 y=20 废弃矿井(skyLight=0)不得泄露');
    assert.equal(farSnap.externalFarCount, 2);
    const farBldgLine = formatVisibleBuildingsViewLine(farSnap) ?? '';
    assert.ok(farBldgLine.includes('- 远方可见房屋群/疑似村落（约 2 栋露顶'), `远方多栋村屋应报房屋群线索: ${farBldgLine}`);

    // WorldPerception.renderWorldViewSupplement 集成：有 visibleBuildingsLine 时不重复打 macroStructuresLine；室内关停
    const wpBldg = new WorldPerception();
    const wpSurface = wpBldg.renderWorldViewSupplement({
      bot: chunkBot,
      vitals: { health: 20, food: 20, position: { x: 0.5, y: 74, z: 0.5 }, onGround: true, isInWater: false, isInLava: false },
      extras: { dimension: 'overworld', timeOfDay: 1000, isRaining: false, thunderState: 0, skyLight: 15, blockLight: 0 },
      observedEntities: [],
      farObservedEntities: [],
      detailedRadius: 32,
      farHorizon: 96,
      nowMs: 20_000,
      includeMaps: false,
      isSelfPlacedBlock: isSelfCabin,
    });
    assert.ok(wpSurface.visibleBuildingsLine?.includes('- 远方可见房屋群/疑似村落'), `world-view 应展示可见房屋线: ${wpSurface.visibleBuildingsLine}`);
    const makeInMemorySelfPlacedStore = (entries) => ({
      load: async () => new Map(entries),
      save: async () => {},
    });
    const selfCabinEntries = [];
    for (let dx = -6; dx <= 6; dx += 1) {
      for (let dz = 3; dz <= 12; dz += 1) {
        for (let y = 64; y <= 67; y += 1) {
          selfCabinEntries.push([`${dx},${y},${dz}`, 'oak_planks']);
        }
      }
    }
    const { rt: dedupRt } = await createRt(chunkBot, 'bldg-dedup', {
      runtimeOpts: { selfPlacedStore: makeInMemorySelfPlacedStore(selfCabinEntries) },
    });
    try {
      dedupRt.startLoops();
      await new Promise((r) => setTimeout(r, 30));
      const renderedView = (await dedupRt.renderWorldView()) ?? '';
      assert.ok(renderedView.includes('- 远方可见房屋群/疑似村落'), `renderWorldView 应输出 visibleBuildingsLine: ${renderedView}`);
      assert.equal(renderedView.includes('- 远方建筑线索：'), false, `renderWorldView 有 visibleBuildingsLine 时不得重复输出冗余 macroStructuresLine: ${renderedView}`);
      const macroObs = await dedupRt.observe({ scope: 'macro', macroRadius: 96 });
      assert.equal(macroObs.visibleBuildings?.radius, 96);
      assert.equal(macroObs.visibleBuildings?.externalFarCount, 2, 'CharacterRuntime.observe(macro) 应透传 visibleBuildings');
      const localObs = await dedupRt.observe({ scope: 'local' });
      assert.equal(localObs.visibleBuildings?.radius, 32, 'scope=local 不得复用 macro 96 格缓存导致半径污染');
      assert.equal(localObs.visibleBuildings?.externalFarCount, 0);
    } finally {
      await dedupRt.dispose();
    }

    const wpIndoor = wpBldg.renderWorldViewSupplement({
      bot: chunkBot,
      vitals: { health: 20, food: 20, position: { x: 0.5, y: 74, z: 0.5 }, onGround: true, isInWater: false, isInLava: false },
      extras: { dimension: 'overworld', timeOfDay: 1000, isRaining: false, thunderState: 0, skyLight: 15, blockLight: 0 },
      observedEntities: [],
      farObservedEntities: [],
      detailedRadius: 32,
      farHorizon: 96,
      nowMs: 21_000,
      includeMaps: false,
      enclosedSheltered: true,
      isSelfPlacedBlock: isSelfCabin,
    });
    assert.equal(wpIndoor.visibleBuildingsLine, null, '封闭室内不得泄露窗外建筑线索');

    // 29d. 反透视与缓存切换回归 + 1.13–1.17 CommonChunk / SingleValue / DirectPalette / 负 Y 区块
    // 1) d<=15 地表下埋藏室（roof y=62，顶部 y=63 全部被 grass_block 封盖）绝不因 roofTopSeed.y+1.15 泄露
    const buriedBlocks = new Map();
    for (let x = -12; x <= 20; x += 1) {
      for (let z = -12; z <= 12; z += 1) {
        buriedBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z, { skyLight: 15 }));
      }
    }
    for (let bx = 6; bx <= 10; bx += 1) {
      for (let bz = -2; bz <= 2; bz += 1) {
        buriedBlocks.set(keyOf(bx, 60, bz), makeBlock('oak_planks', bx, 60, bz, { skyLight: 0 }));
        buriedBlocks.set(keyOf(bx, 61, bz), makeBlock('oak_planks', bx, 61, bz, { skyLight: 0 }));
        buriedBlocks.set(keyOf(bx, 62, bz), makeBlock('oak_stairs', bx, 62, bz, { skyLight: 0 }));
      }
    }
    const buriedBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: buriedBlocks });
    const buriedSnap = detectVisibleBuildings(buriedBot, { x: 0.5, y: 64, z: 0.5 }, { radius: 32 });
    assert.equal(buriedSnap.buildings.length, 0, `地表以下埋藏地下室不得通过近场探测泄露: ${JSON.stringify(buriedSnap.buildings)}`);

    // 2) 孤立干草垛 + 栅栏畜栏不得误报成房屋；未加载 null 区块必须阻断 LOS
    const penBlocks = new Map(nearBlocks);
    for (let px = -10; px <= -7; px += 1) {
      for (let pz = -2; pz <= 1; pz += 1) {
        penBlocks.set(keyOf(px, 64, pz), makeBlock('oak_fence', px, 64, pz, { skyLight: 15 }));
        penBlocks.set(keyOf(px, 65, pz), makeBlock('hay_block', px, 65, pz, { skyLight: 15 }));
      }
    }
    const penBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: penBlocks });
    const penSnap = detectVisibleBuildings(penBot, { x: 0.5, y: 64, z: 0.5 }, { radius: 20 });
    assert.equal(
      penSnap.buildings.some((b) => b.anchorPos.x <= -5),
      false,
      `干草垛与栅栏不得误判为房屋: ${JSON.stringify(penSnap.buildings)}`,
    );
    const unloadedOrigBlockAt = nearBot.blockAt;
    const unloadedMidBot = {
      ...nearBot,
      blockAt: (pos) => {
        if (Math.floor(pos.x) === 3) return null;
        return unloadedOrigBlockAt(pos);
      },
    };
    const unloadedSnap = detectVisibleBuildings(unloadedMidBot, { x: 0.5, y: 64, z: 0.5 }, { radius: 32 });
    assert.equal(unloadedSnap.buildings.length, 0, '观测者与房屋之间存在未加载 null 区块体素时必须阻断 LOS');

    // 3) CommonChunkSection(section.palette + 局部索引) + SingleValueContainer(data.value) + DirectPalette + 负 Y(y=-12)
    const legacyStateMap = { air: 0, stone: 1, oak_planks: 2, oak_stairs: 3, glass_pane: 4 };
    const negYBot = makePerceptionMockBot({
      x: 0.5,
      y: -12,
      z: 0.5,
      blocks: (() => {
        const m = new Map();
        for (let x = -12; x <= 60; x += 1) {
          for (let z = -10; z <= 18; z += 1) {
            m.set(keyOf(x, -13, z), makeBlock('stone', x, -13, z, { skyLight: 15 }));
          }
        }
        // 近处西侧 1.13 CommonChunkSection 房屋 (x=-9..-5, y=-12..-10, z=1..5)
        for (let dx = 0; dx < 5; dx += 1) {
          for (let dz = 0; dz < 5; dz += 1) {
            if (dx === 0 || dx === 4 || dz === 0 || dz === 4) {
              m.set(keyOf(-9 + dx, -12, 1 + dz), makeBlock('oak_planks', -9 + dx, -12, 1 + dz, { skyLight: 15 }));
              m.set(keyOf(-9 + dx, -11, 1 + dz), makeBlock('oak_planks', -9 + dx, -11, 1 + dz, { skyLight: 15 }));
            }
            m.set(keyOf(-9 + dx, -10, 1 + dz), makeBlock('oak_stairs', -9 + dx, -10, 1 + dz, { skyLight: 15 }));
          }
        }
        m.set(keyOf(-5, -11, 3), makeBlock('glass_pane', -5, -11, 3, { skyLight: 15 }));
        // 远处 36 格 DirectPalette 房屋 (x=34..39, y=-12..-10, z=10..15，位于 cx=2,cz=0 且避开近屋视遮挡)
        for (let dx = 0; dx < 6; dx += 1) {
          for (let dz = 0; dz < 6; dz += 1) {
            if (dx === 0 || dx === 5 || dz === 0 || dz === 5) {
              m.set(keyOf(34 + dx, -12, 10 + dz), makeBlock('oak_planks', 34 + dx, -12, 10 + dz, { skyLight: 15 }));
              m.set(keyOf(34 + dx, -11, 10 + dz), makeBlock('oak_planks', 34 + dx, -11, 10 + dz, { skyLight: 15 }));
            }
            m.set(keyOf(34 + dx, -10, 10 + dz), makeBlock('oak_stairs', 34 + dx, -10, 10 + dz, { skyLight: 15 }));
          }
        }
        return m;
      })(),
    });
    const negRegistryByName = Object.fromEntries(
      Object.entries(legacyStateMap).map(([name, id]) => [name, { name, minStateId: id, maxStateId: id, defaultState: id }]),
    );
    negYBot.registry = { blocksByName: negRegistryByName };
    negYBot.world = {
      getColumn: (cx, cz) => {
        const bx = cx * 16;
        const bz = cz * 16;
        const sections = new Array(8).fill(null); // -64 .. +63, y=-16..-1 in secIdx=3
        // SingleValueContainer 空段
        sections[0] = { solidBlockCount: 0, data: { value: 0 } };
        sections[3] =
          cx === 2 && cz === 0
            ? {
                // DirectPaletteContainer (无 palette、无 value) 在 40+ 格远区也必须扫到
                solidBlockCount: 16,
                data: {
                  get(idx) {
                    const ly = (idx >> 8) & 15;
                    const lz = (idx >> 4) & 15;
                    const lx = idx & 15;
                    const s = negYBot.blockAt({ x: bx + lx, y: -16 + ly, z: bz + lz });
                    return legacyStateMap[s?.name] ?? 0;
                  },
                },
              }
            : {
                // 1.13–1.17 CommonChunkSection: data.get 返回局部调色板下标 0..3，而非全局 stateId
                solidBlockCount: 16,
                palette: [0, 2, 3, 4], // local 1 -> oak_planks(2), 2 -> oak_stairs(3), 3 -> glass_pane(4)
                data: {
                  get(idx) {
                    const ly = (idx >> 8) & 15;
                    const lz = (idx >> 4) & 15;
                    const lx = idx & 15;
                    const s = negYBot.blockAt({ x: bx + lx, y: -16 + ly, z: bz + lz });
                    if (s?.name === 'oak_planks') return 1;
                    if (s?.name === 'oak_stairs') return 2;
                    if (s?.name === 'glass_pane') return 3;
                    return 0;
                  },
                },
              };
        return {
          minY: -64,
          numSections: 8,
          sections,
          getSkyLight: () => 15,
        };
      },
    };
    const negSnap = detectVisibleBuildings(negYBot, { x: 0.5, y: -12, z: 0.5 }, { radius: 64 });
    assert.equal(
      negSnap.buildings.length,
      2,
      `应同时通过 CommonChunkSection(blocksByName) 与远区 DirectPalette 检出负 Y 层近/远 2 栋房屋: ${JSON.stringify(negSnap.buildings)}`,
    );

    // 4) cavity -> surface 模式切换不得命中陈旧空 buildings 缓存；仅踩自家屋顶时保留 macroStructuresLine
    const wpTransition = new WorldPerception();
    chunkBlocks.set(keyOf(0, 75, 0), makeBlock('air', 0, 75, 0, { skyLight: 0 }));
    chunkBlocks.set(keyOf(0, 76, 0), makeBlock('stone', 0, 76, 0, { skyLight: 0 }));
    chunkBlocks.set(keyOf(0, 77, 0), makeBlock('stone', 0, 77, 0, { skyLight: 0 }));
    const wpCav = await wpTransition.buildObserveResult({
      bot: chunkBot,
      vitals: { health: 20, food: 20, position: { x: 0.5, y: 74, z: 0.5 }, onGround: true, isInWater: false, isInLava: false },
      extras: { dimension: 'overworld', timeOfDay: 1000, isRaining: false, thunderState: 0, skyLight: 0, blockLight: 0 },
      observedEntities: [],
      maxRadius: 32,
      nowMs: 30_000,
      scope: 'macro',
      macroRadius: 96,
      isSelfPlacedBlock: isSelfCabin,
    });
    assert.equal(wpCav.macroTopography?.mode, 'cavity');
    assert.equal(wpCav.visibleBuildings?.buildings.length, 0);
    chunkBlocks.delete(keyOf(0, 75, 0));
    chunkBlocks.delete(keyOf(0, 76, 0));
    chunkBlocks.delete(keyOf(0, 77, 0));
    const wpSurfAfterCav = wpTransition.renderWorldViewSupplement({
      bot: chunkBot,
      vitals: { health: 20, food: 20, position: { x: 0.5, y: 74, z: 0.5 }, onGround: true, isInWater: false, isInLava: false },
      extras: { dimension: 'overworld', timeOfDay: 1000, isRaining: false, thunderState: 0, skyLight: 15, blockLight: 0 },
      observedEntities: [],
      farObservedEntities: [],
      nowMs: 31_000,
      includeMaps: false,
      isSelfPlacedBlock: isSelfCabin,
    });
    assert.equal(wpSurfAfterCav.hasExternalVisibleBuildings, true);
    assert.ok(wpSurfAfterCav.visibleBuildingsLine?.includes('- 远方可见房屋群/疑似村落'), 'cavity 切回 surface 不得复用空 buildings 缓存');

    const roofOnlyBlocks = new Map();
    const selfRoofEntries = [];
    for (let x = -4; x <= 44; x += 1) {
      for (let z = -12; z <= 12; z += 1) {
        roofOnlyBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z, { skyLight: 15 }));
      }
    }
    for (let dx = -2; dx <= 2; dx += 1) {
      for (let dz = -2; dz <= 2; dz += 1) {
        roofOnlyBlocks.set(keyOf(dx, 64, dz), makeBlock('oak_planks', dx, 64, dz, { skyLight: 15 }));
        roofOnlyBlocks.set(keyOf(dx, 65, dz), makeBlock('oak_planks', dx, 65, dz, { skyLight: 15 }));
        selfRoofEntries.push([`${dx},64,${dz}`, 'oak_planks']);
        selfRoofEntries.push([`${dx},65,${dz}`, 'oak_planks']);
      }
    }
    for (let fx = 36; fx <= 42; fx += 1) {
      for (let fz = -4; fz <= 4; fz += 1) {
        for (let fy = 64; fy <= 66; fy += 1) {
          roofOnlyBlocks.set(keyOf(fx, fy, fz), makeBlock('polished_andesite', fx, fy, fz, { skyLight: 15 }));
        }
      }
    }
    const roofOnlyBot = makePerceptionMockBot({ x: 0.5, y: 66, z: 0.5, blocks: roofOnlyBlocks });
    const { rt: roofSelfRt } = await createRt(roofOnlyBot, 'self-roof-keep-macro', {
      runtimeOpts: { selfPlacedStore: makeInMemorySelfPlacedStore(selfRoofEntries) },
    });
    try {
      roofSelfRt.startLoops();
      await new Promise((r) => setTimeout(r, 30));
      const selfRoofView = (await roofSelfRt.renderWorldView()) ?? '';
      assert.ok(selfRoofView.includes('脚下为自家房屋屋顶'), `自建屋顶提示应在: ${selfRoofView}`);
      assert.ok(selfRoofView.includes('- 远方建筑线索：'), `仅踩自建屋顶无外部 visibleBuildings 时应保留 macroStructuresLine: ${selfRoofView}`);
    } finally {
      await roofSelfRt.dispose();
    }

    // 29c. scout 集成：直接命中 visibleBuildings（即便 macroTopography.landmarks 为空），同时跳过 isSelfBuilt: true
    const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b.code]));
    const scoutCode = builtins.get('scout');
    assert.ok(scoutCode);
    const scoutBldgVillage = await runner.start(
      scoutCode,
      { direction: 'southwest', seek: 'village', stepBlocks: 24, pollIntervalMs: 20 },
      {
        sense: {
          vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 74, z: 0.5 } }),
          observe: async () => ({
            entities: [],
            farEntities: [],
            macroTopography: { known: true, biomesSeen: ['草甸'], landmarks: [], sectors: [] },
            visibleBuildings: farSnap,
          }),
        },
        actions: {
          moveNear: async () => ({ ok: true, outcome: 'success' }),
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 6000 },
    ).done;
    assert.equal(scoutBldgVillage.output?.status, 'scout_target_found');
    assert.equal(scoutBldgVillage.output?.targetFound?.kind, 'village');
    assert.equal(scoutBldgVillage.output?.targetFound?.source, 'visible_village_houses');
    assert.equal(scoutBldgVillage.output?.targetFound?.buildingCount, 2);
    assert.ok(scoutBldgVillage.output?.targetFound?.position?.x <= -35);

    const scoutBldgSingle = await runner.start(
      scoutCode,
      { direction: 'east', seek: 'structure', stepBlocks: 24, pollIntervalMs: 20 },
      {
        sense: {
          vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
          observe: async () => ({
            entities: [],
            farEntities: [],
            macroTopography: { known: true, biomesSeen: ['草原'], landmarks: [], sectors: [] },
            visibleBuildings: {
              known: true,
              radius: 96,
              standingOnBuildingId: null,
              externalNearCount: 1,
              externalFarCount: 0,
              hasVillagePathOrFarmNearby: false,
              buildings: [
                {
                  id: 'self-bldg-1',
                  isSelfBuilt: true,
                  styleLabelCn: '木屋',
                  directionCn: '西',
                  bearingCn: '西(-X)',
                  distance: 5,
                  elevationDelta: 0,
                  anchorPos: { x: -5, y: 64, z: 0 },
                  roofTopPos: { x: -5, y: 67, z: 0 },
                  visibleDoorPos: null,
                  bounds: { minX: -7, minY: 64, minZ: -2, maxX: -3, maxY: 67, maxZ: 2 },
                  footprint: { width: 5, depth: 5, height: 4 },
                  hasDoor: false,
                  hasWindow: false,
                  hasBed: false,
                  hasRoofStairsOrSlab: false,
                  seedBlockCount: 12,
                },
                extNear[0],
              ],
            },
          }),
        },
        actions: {
          moveNear: async () => ({ ok: true, outcome: 'success' }),
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 6000 },
    ).done;
    assert.equal(scoutBldgSingle.output?.status, 'scout_target_found');
    assert.equal(scoutBldgSingle.output?.targetFound?.kind, 'structure');
    assert.equal(scoutBldgSingle.output?.targetFound?.source, 'visible_building');
    assert.equal(scoutBldgSingle.output?.targetFound?.position?.x, 5);

    // 多锚点寻村：近处东侧 1 栋孤立房屋不应遮蔽远处西侧 2 栋村落群；仅 1 栋外屋+农田不触发 visible_village_houses
    const makeBldgStub = (id, x, z, distance, bearingCn) => ({
      id,
      isSelfBuilt: false,
      styleLabelCn: '木石房屋',
      directionCn: bearingCn.slice(0, 2),
      bearingCn,
      distance,
      elevationDelta: 0,
      anchorPos: { x, y: 64, z },
      roofTopPos: { x, y: 68, z },
      visibleDoorPos: null,
      bounds: { minX: x - 2, minY: 64, minZ: z - 2, maxX: x + 2, maxY: 68, maxZ: z + 2 },
      footprint: { width: 5, depth: 5, height: 5 },
      hasDoor: true,
      hasWindow: true,
      hasBed: false,
      hasRoofStairsOrSlab: true,
      seedBlockCount: 15,
    });
    const lonePlusFarVillageSnap = {
      known: true,
      radius: 96,
      standingOnBuildingId: null,
      externalNearCount: 1,
      externalFarCount: 2,
      hasVillagePathOrFarmNearby: true,
      buildings: [
        makeBldgStub('ext-bldg-1', 20, 0, 20, '东(+X)'),
        makeBldgStub('ext-bldg-2', -70, 10, 71, '西(-X)'),
        makeBldgStub('ext-bldg-3', -76, 18, 78, '西偏北(-X,+Z)'),
      ],
    };
    const scoutMultiAnchor = await runner.start(
      scoutCode,
      { direction: 'west', seek: 'village', stepBlocks: 24, pollIntervalMs: 20 },
      {
        sense: {
          vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
          observe: async () => ({
            entities: [],
            farEntities: [],
            macroTopography: { known: true, biomesSeen: ['草原'], landmarks: [], sectors: [] },
            visibleBuildings: lonePlusFarVillageSnap,
          }),
        },
        actions: {
          moveNear: async () => ({ ok: true, outcome: 'success' }),
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 6000 },
    ).done;
    assert.equal(scoutMultiAnchor.output?.targetFound?.source, 'visible_village_houses');
    assert.equal(scoutMultiAnchor.output?.targetFound?.buildingCount, 2);
    assert.equal(scoutMultiAnchor.output?.targetFound?.position?.x, -70);

    const singleHouseOnlySnap = {
      known: true,
      radius: 96,
      standingOnBuildingId: null,
      externalNearCount: 1,
      externalFarCount: 0,
      hasVillagePathOrFarmNearby: true,
      buildings: [makeBldgStub('ext-bldg-1', 20, 0, 20, '东(+X)')],
    };
    const scoutSingleNotVillage = await runner.start(
      scoutCode,
      { direction: 'east', seek: 'village', stepBlocks: 24, maxDurationMs: 120, pollIntervalMs: 20 },
      {
        sense: {
          vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
          observe: async () => ({
            entities: [],
            farEntities: [],
            macroTopography: { known: true, biomesSeen: ['草原'], landmarks: [], sectors: [] },
            visibleBuildings: singleHouseOnlySnap,
          }),
        },
        actions: {
          moveNear: async () => ({ ok: true, outcome: 'success' }),
          stopMove: async () => ({ ok: true }),
        },
      },
      { timeoutMs: 6000 },
    ).done;
    assert.notEqual(scoutSingleNotVillage.output?.targetFound?.source, 'visible_village_houses', '单栋房屋即使旁有村道也不得误触发 visible_village_houses');
  });

    await test('30. 实服回归：悬挑土檐下 1 格凹槽内暴露铁矿石的同格潜行探视与多高度暴露面视线感知（严防隔墙透视）', async () => {
    const lipBlocks = new Map();
    for (let x = 783; x <= 792; x += 1) {
      for (let z = -463; z <= -455; z += 1) {
        lipBlocks.set(keyOf(x, 112, z), makeBlock('grass_block', x, 112, z));
        for (let y = 113; y <= 116; y += 1) {
          lipBlocks.set(keyOf(x, y, z), makeBlock('air', x, y, z));
        }
      }
    }
    // z=-457: 实心山壁，(787,113,-457) 贴槽面直接暴露，(787..788,114,-457) 完全被 z=-458 泥土与 y=115 草块封死
    for (let x = 784; x <= 792; x += 1) {
      for (let y = 113; y <= 115; y += 1) {
        lipBlocks.set(keyOf(x, y, -457), makeBlock('stone', x, y, -457));
        lipBlocks.set(keyOf(x, y, -456), makeBlock('stone', x, y, -456));
      }
    }
    lipBlocks.set(keyOf(787, 113, -457), makeBlock('iron_ore', 787, 113, -457));
    lipBlocks.set(keyOf(787, 114, -457), makeBlock('iron_ore', 787, 114, -457));
    lipBlocks.set(keyOf(788, 114, -457), makeBlock('iron_ore', 788, 114, -457));
    // z=-458: y=114 悬挑泥土 + y=115 草皮，y=113 为空气凹槽
    for (let x = 784; x <= 792; x += 1) {
      lipBlocks.set(keyOf(x, 114, -458), makeBlock('dirt', x, 114, -458));
      lipBlocks.set(keyOf(x, 115, -458), makeBlock('grass_block', x, 115, -458));
    }

    const simulateCenterRayCanSee = (blocks, botPos, blk) => {
      if (!blk?.position) return false;
      const ex = botPos.x;
      const ey = botPos.y + 1.62;
      const ez = botPos.z;
      const tx = blk.position.x + 0.5;
      const ty = blk.position.y + 0.5;
      const tz = blk.position.z + 0.5;
      const dist = Math.hypot(tx - ex, ty - ey, tz - ez);
      const steps = Math.max(4, Math.ceil(dist * 24));
      const eVx = Math.floor(ex);
      const eVy = Math.floor(ey);
      const eVz = Math.floor(ez);
      const tVx = Math.floor(blk.position.x);
      const tVy = Math.floor(blk.position.y);
      const tVz = Math.floor(blk.position.z);
      for (let i = 1; i < steps; i += 1) {
        const t = i / steps;
        const vx = Math.floor(ex + (tx - ex) * t);
        const vy = Math.floor(ey + (ty - ey) * t);
        const vz = Math.floor(ez + (tz - ez) * t);
        if (vx === eVx && vy === eVy && vz === eVz) continue;
        if (vx === tVx && vy === tVy && vz === tVz) return true;
        const mid = blocks.get(keyOf(vx, vy, vz));
        if (!mid || mid.name !== 'air') return false;
      }
      return true;
    };

    // 紧贴悬挑檐下 (788.507, 113, -458.500) 与退后一格 (788.5, 113, -459.5) 且用真实单中心射线 simulateCenterRayCanSee
    for (const botPos of [
      { x: 788.507, y: 113, z: -458.5 },
      { x: 788.5, y: 113, z: -459.5 },
    ]) {
      const lipBot = makePerceptionMockBot({ ...botPos, blocks: lipBlocks });
      lipBot.canSeeBlock = (blk) => simulateCenterRayCanSee(lipBlocks, botPos, blk);
      assert.equal(
        lipBot.canSeeBlock(lipBlocks.get(keyOf(787, 113, -457))),
        false,
        `前置条件：真实单中心射线必须被土檐挡住 (pos=${JSON.stringify(botPos)})`,
      );

      const insp = inspectVisibleBlocks(lipBot, botPos, { blockName: 'iron_ore', radius: 16 });
      assert.equal(insp.totalMatches, 1, `pos=${JSON.stringify(botPos)} 应仅匹配唯一真正暴露的 (787,113,-457): ${JSON.stringify(insp.matches)}`);
      assert.deepEqual(insp.matches[0]?.position, { x: 787, y: 113, z: -457 });

      const geo = sampleLocalGeometry(lipBot, botPos, { radius: 12 });
      const ironRes = geo.nearbyResources.find((r) => r.kind === 'iron_ore');
      assert.ok(ironRes, `nearbyResources 必须报告可见铁矿石 pos=${JSON.stringify(botPos)}: ${JSON.stringify(geo.nearbyResources)}`);
      assert.equal(ironRes.visibleCount, 1, '被泥土与草皮封住的 y=114 铁矿石绝不可通过 visibleCount 透视计数');
      assert.deepEqual(ironRes.position, { x: 787, y: 113, z: -457 });

      const { rt: lipRt, conn: lipConn } = await createRt(lipBot, 'overhang-iron-vis');
      try {
        const obs = await lipRt.observe({ includeBlocks: true });
        const obsIron = obs.localGeometry?.nearbyResources?.find((r) => r.kind === 'iron_ore');
        assert.ok(obsIron, 'observe({ includeBlocks: true }) 也应透出可见铁矿石');
        assert.equal(obsIron.visibleCount, 1, 'observe 不得泄露被封住的 (787,114,-457)');
        assert.deepEqual(obsIron.position, { x: 787, y: 113, z: -457 });

        const view = await lipRt.renderWorldView();
        assert.ok(
          view && view.includes('铁矿石') && view.includes('787,113,-457'),
          `世界视野必须提示铁矿坐标 (787,113,-457): ${view}`,
        );
      } finally {
        await lipRt.dispose();
        await lipConn.disconnect();
      }
    }

    // 封闭对比：把 z=-458, y=113 用实心石头堵死，绝不允许探头透视到墙后铁矿
    const sealedLipBlocks = new Map(lipBlocks);
    for (let x = 784; x <= 792; x += 1) {
      sealedLipBlocks.set(keyOf(x, 113, -458), makeBlock('stone', x, 113, -458));
    }
    const sealedLipBot = makePerceptionMockBot({ x: 788.507, y: 113, z: -458.5, blocks: sealedLipBlocks });
    sealedLipBot.canSeeBlock = (blk) => simulateCenterRayCanSee(sealedLipBlocks, { x: 788.507, y: 113, z: -458.5 }, blk);
    const sealedInsp = inspectVisibleBlocks(sealedLipBot, { x: 788.507, y: 113, z: -458.5 }, { blockName: 'iron_ore', radius: 16 });
    assert.equal(sealedInsp.totalMatches, 0, 'z=-458 全封死时绝不可透过实墙发现墙后铁矿');
    const sealedGeo = sampleLocalGeometry(sealedLipBot, { x: 788.507, y: 113, z: -458.5 }, { radius: 12 });
    assert.equal(sealedGeo.nearbyResources.some((r) => r.kind === 'iron_ore'), false, '实墙后铁矿不得出现在 nearbyResources');
    const { rt: sealedRt, conn: sealedConn } = await createRt(sealedLipBot, 'overhang-iron-sealed');
    try {
      const sealedObs = await sealedRt.observe({ includeBlocks: true });
      assert.equal(
        sealedObs.localGeometry?.nearbyResources?.some((r) => r.kind === 'iron_ore'),
        false,
        'observe() 不得透过实墙报告铁矿',
      );
      const sealedView = await sealedRt.renderWorldView();
      assert.equal(Boolean(sealedView && sealedView.includes('铁矿石')), false, `renderWorldView() 不得透过实墙提示铁矿: ${sealedView}`);
    } finally {
      await sealedRt.dispose();
      await sealedConn.disconnect();
    }

    // 贴脸拐角/近距封堵反透视：紧邻石墙挡住拐角后方铁矿时（距离虽近但三轴/单射线全被实墙挡住），绝不可靠 dist<=0.35 或 <=1 豁免漏过
    const cornerBlocks = new Map();
    for (let x = -2; x <= 3; x += 1) {
      for (let z = -2; z <= 3; z += 1) {
        cornerBlocks.set(keyOf(x, 63, z), makeBlock('stone', x, 63, z));
        for (let y = 64; y <= 67; y += 1) {
          cornerBlocks.set(keyOf(x, y, z), makeBlock('air', x, y, z));
        }
      }
    }
    cornerBlocks.set(keyOf(1, 64, 0), makeBlock('stone', 1, 64, 0));
    cornerBlocks.set(keyOf(1, 65, 0), makeBlock('stone', 1, 65, 0));
    cornerBlocks.set(keyOf(0, 64, 1), makeBlock('stone', 0, 64, 1));
    cornerBlocks.set(keyOf(0, 65, 1), makeBlock('stone', 0, 65, 1));
    cornerBlocks.set(keyOf(1, 65, 1), makeBlock('iron_ore', 1, 65, 1));
    const cornerBot = makePerceptionMockBot({ x: 0.7, y: 64, z: 0.7, blocks: cornerBlocks });
    cornerBot.canSeeBlock = () => false;
    const cornerInsp = inspectVisibleBlocks(cornerBot, { x: 0.7, y: 64, z: 0.7 }, { blockName: 'iron_ore', radius: 6 });
    assert.equal(cornerInsp.totalMatches, 0, '拐角实墙后暴露在其他方向的近距铁矿绝不可穿透墙角可见');
  });

  await test('26. diagnoseIndoorStatus 物理五态分级：大房间(12格)/超长坑道不误报假缺口，屋檐悬崖不给误导堵墙坐标，小墙洞精准报坐标', async () => {
    // 26a. 12×6 大封闭木屋（超过旧半径 8 但 <= 新半径 14）：必须判 enclosed_indoors
    const bigRoom = new Map();
    for (let x = -11; x <= 1; x += 1) {
      for (let z = -3; z <= 3; z += 1) {
        bigRoom.set(keyOf(x, 63, z), makeBlock('oak_planks', x, 63, z));
        bigRoom.set(keyOf(x, 67, z), makeBlock('oak_planks', x, 67, z));
        const edge = x === -11 || x === 1 || Math.abs(z) === 3;
        for (let y = 64; y <= 66; y += 1) {
          bigRoom.set(keyOf(x, y, z), makeBlock(edge ? 'oak_planks' : 'air', x, y, z, { skyLight: 0 }));
        }
      }
    }
    const bigRoomBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: bigRoom });
    const bigDiag = diagnoseIndoorStatus(bigRoomBot, { x: 0.5, y: 64, z: 0.5 });
    assert.equal(
      bigDiag.status,
      'enclosed_indoors',
      `12 格长封闭大房间必须判 enclosed_indoors: ${JSON.stringify(bigDiag)}`,
    );
    assert.equal(bigDiag.inEnclosedRoom, true);
    assert.equal(bigDiag.openGaps.length, 0);

    // 26b. 24 格超长全顶封闭矿道（超出 14 格扫描边界但零漏天）：openGaps 与 breachDirections 必须为空，且 summaryCn 明确提示不要在室内堆墙
    const longTunnel = new Map();
    for (let x = -2; x <= 22; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        longTunnel.set(keyOf(x, 63, z), makeBlock('stone', x, 63, z));
        longTunnel.set(keyOf(x, 66, z), makeBlock('stone', x, 66, z));
        const isWall = x === -2 || x === 22 || Math.abs(z) === 1;
        for (let y = 64; y <= 65; y += 1) {
          longTunnel.set(keyOf(x, y, z), makeBlock(isWall ? 'stone' : 'air', x, y, z, { skyLight: 0 }));
        }
      }
    }
    const tunnelBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: longTunnel });
    const tunnelDiag = diagnoseIndoorStatus(tunnelBot, { x: 0.5, y: 64, z: 0.5 });
    assert.equal(tunnelDiag.status, 'not_enclosed');
    assert.equal(
      tunnelDiag.openGaps.length,
      0,
      `超出探测半径的全顶长坑道绝不可把探测边界报成假 openGaps: ${JSON.stringify(tunnelDiag)}`,
    );
    assert.equal(tunnelDiag.breachDirections.length, 0);
    assert.ok(
      tunnelDiag.summaryCn.includes('未发现露天缺口') && tunnelDiag.summaryCn.includes('无需在室内砌墙封堵'),
      `长坑道摘要应诚实说明无漏天缺口且不诱发乱放方块: ${tunnelDiag.summaryCn}`,
    );

    // 26c. 室外悬崖/屋檐下（头顶 3×3 石板，但四周三面完全敞开向露天）：not_enclosed 且 openGaps 为空，不报户外坐标诱导乱堆石头
    const eaveBlocks = new Map();
    for (let x = -5; x <= 5; x += 1) {
      for (let z = -5; z <= 5; z += 1) {
        eaveBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
        for (let y = 64; y <= 67; y += 1) {
          eaveBlocks.set(keyOf(x, y, z), makeBlock('air', x, y, z, { skyLight: 15 }));
        }
      }
    }
    for (let x = -1; x <= 1; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        eaveBlocks.set(keyOf(x, 66, z), makeBlock('stone', x, 66, z));
      }
    }
    // 仅背后一面墙
    for (let x = -1; x <= 1; x += 1) {
      eaveBlocks.set(keyOf(x, 64, -2), makeBlock('stone', x, 64, -2));
      eaveBlocks.set(keyOf(x, 65, -2), makeBlock('stone', x, 65, -2));
    }
    const eaveBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: eaveBlocks });
    const eaveDiag = diagnoseIndoorStatus(eaveBot, { x: 0.5, y: 64, z: 0.5 });
    assert.equal(eaveDiag.status, 'not_enclosed');
    assert.equal(
      eaveDiag.openGaps.length,
      0,
      `室外屋檐/悬崖下四面大敞时绝不可把户外边界报成缺口坐标: ${JSON.stringify(eaveDiag)}`,
    );
    assert.ok(
      eaveDiag.summaryCn.includes('半遮蔽屋檐/露天敞口') && eaveDiag.summaryCn.includes('非封闭房间'),
      `悬檐摘要应简洁准确提示非封闭房间: ${eaveDiag.summaryCn}`,
    );
  });

  await test('35. 实服感知 6 项回归：山顶陷坑误报、纯圆石刷怪屋隐身采石、高处虚空误报、挖矿掉落误谢礼、悬空与干地冲突及矿道/竖井室内语义', async () => {
    // 35a. 山顶边缘紧邻圆石墙 / 树叶包围 / 室内存在敞口均不得报【陷坑受困】
    const ledgeBlocks = new Map();
    for (let x = -8; x <= 8; x += 1) {
      for (let z = -8; z <= 8; z += 1) {
        ledgeBlocks.set(keyOf(x, 108, z), makeBlock('grass_block', x, 108, z, { skyLight: 15 }));
        for (let y = 109; y <= 116; y += 1) {
          ledgeBlocks.set(keyOf(x, y, z), makeBlock('air', x, y, z, { skyLight: 15 }));
        }
      }
    }
    // 站在 y=112 高台（y=111 为石地板，南/西落差 -3 到 y=108 草地；东侧紧贴 +3 圆石墙）
    for (let x = 0; x <= 2; x += 1) {
      for (let z = 0; z <= 1; z += 1) {
        ledgeBlocks.set(keyOf(x, 111, z), makeBlock('cobblestone', x, 111, z));
      }
    }
    for (let y = 112; y <= 114; y += 1) {
      for (let z = -1; z <= 2; z += 1) {
        ledgeBlocks.set(keyOf(3, y, z), makeBlock('cobblestone', 3, y, z));
      }
    }
    const ledgeBot = makePerceptionMockBot({ x: 0.5, y: 112, z: 0.5, health: 20, blocks: ledgeBlocks });
    const ledgeGeo = sampleLocalGeometry(ledgeBot, { x: 0.5, y: 112, z: 0.5 }, { radius: 8 });
    assert.equal(
      ledgeGeo.pitTopology?.trapped,
      false,
      `山顶高台紧邻圆石墙绝不得误报陷坑受困: ${JSON.stringify(ledgeGeo.pitTopology)}`,
    );
    const ledgeLine = formatLocalSurroundingsViewLine(ledgeGeo, { health: 20 }) ?? '';
    assert.equal(ledgeLine.includes('【陷坑受困】'), false, `高台摘要不得出现陷坑受困: ${ledgeLine}`);

    // 树叶包围不得算坑壁
    const forestBlocks = new Map();
    for (let x = -8; x <= 8; x += 1) {
      for (let z = -8; z <= 8; z += 1) {
        forestBlocks.set(keyOf(x, 75, z), makeBlock('grass_block', x, 75, z, { skyLight: 15 }));
        for (let y = 76; y <= 82; y += 1) {
          forestBlocks.set(keyOf(x, y, z), makeBlock('air', x, y, z, { skyLight: 15 }));
        }
      }
    }
    for (let y = 76; y <= 80; y += 1) {
      forestBlocks.set(keyOf(1, y, 0), makeBlock('oak_leaves', 1, y, 0));
      forestBlocks.set(keyOf(-1, y, 0), makeBlock('oak_leaves', -1, y, 0));
      forestBlocks.set(keyOf(0, y, 1), makeBlock('oak_leaves', 0, y, 1));
      forestBlocks.set(keyOf(0, y, -1), makeBlock('oak_leaves', 0, y, -1));
    }
    const forestBot = makePerceptionMockBot({ x: 0.5, y: 76, z: 0.5, health: 20, blocks: forestBlocks });
    const forestGeo = sampleLocalGeometry(forestBot, { x: 0.5, y: 76, z: 0.5 }, { radius: 8 });
    assert.equal(
      forestGeo.pitTopology?.trapped,
      false,
      `树叶四周遮挡绝不得报陷坑受困: ${JSON.stringify(forestGeo.pitTopology)}`,
    );

    // 室内有未关门/敞口缺口时，formatLocalSurroundingsViewLine 不得报【陷坑受困】
    const pitTrapGeo = {
      ...ledgeGeo,
      pitTopology: {
        trapped: true,
        perchTrapped: false,
        topologyKind: 'pit',
        basinTiles: 12,
        minWallHeight: 3,
        maxWallHeight: 3,
        lowestExitDirCn: '南(+Z)',
        lowestExitDelta: 3,
        lowestExitBlock: '圆石',
        hasOpenSkyColumn: true,
        nearestOpenSkyOffset: { dx: 0, dz: 0 },
      },
    };
    const openExitLine = formatLocalSurroundingsViewLine(pitTrapGeo, {
      enclosedSheltered: false,
      hasIndoorOpenExit: true,
      health: 20,
    }) ?? '';
    assert.equal(openExitLine.includes('【陷坑受困】'), false, `存在敞口时不得报陷坑受困: ${openExitLine}`);
    assert.ok(openExitLine.includes('存在通向外部的敞口/门洞'), openExitLine);

    // 35b. 纯圆石刷怪屋 + 高处俯瞰地面：不标为可采圆石、识别为圆石建筑、不报虚空/深谷且标明海拔差
    const grinderBlocks = new Map();
    for (let x = -72; x <= 72; x += 1) {
      for (let z = -72; z <= 72; z += 1) {
        grinderBlocks.set(keyOf(x, 70, z), makeBlock('grass_block', x, 70, z, { skyLight: 15, biome: 'plains' }));
      }
    }
    // 在西侧 20 格、y=71 建一栋木屋（高差 45 格，西向无平台遮挡，验证从 y=116 高台能扫到）
    for (let dx = -22; dx <= -18; dx += 1) {
      for (let dz = -2; dz <= 2; dz += 1) {
        const isWall = dx === -22 || dx === -18 || dz === -2 || dz === 2;
        if (isWall) {
          grinderBlocks.set(keyOf(dx, 71, dz), makeBlock('oak_planks', dx, 71, dz, { skyLight: 15 }));
          grinderBlocks.set(keyOf(dx, 72, dz), makeBlock('oak_planks', dx, 72, dz, { skyLight: 15 }));
        }
        grinderBlocks.set(keyOf(dx, 73, dz), makeBlock('oak_stairs', dx, 73, dz, { skyLight: 15 }));
      }
    }
    // 站在 y=116 高台西沿，旁边有一栋纯 5x5x4 圆石刷怪屋 (x=3..7, y=115..118, z=-2..2)，脚旁还有 1 块天然 stone
    for (let x = 0; x <= 8; x += 1) {
      for (let z = -3; z <= 3; z += 1) {
        grinderBlocks.set(keyOf(x, 115, z), makeBlock('dirt', x, 115, z, { skyLight: 15 }));
      }
    }
    grinderBlocks.set(keyOf(0, 116, 2), makeBlock('stone', 0, 116, 2, { skyLight: 15 }));
    for (let dx = 3; dx <= 7; dx += 1) {
      for (let dz = -2; dz <= 2; dz += 1) {
        const edge = dx === 3 || dx === 7 || dz === -2 || dz === 2;
        for (let y = 115; y <= 118; y += 1) {
          if (edge || y === 118) {
            grinderBlocks.set(keyOf(dx, y, dz), makeBlock('cobblestone', dx, y, dz, { skyLight: 15 }));
          } else {
            grinderBlocks.set(keyOf(dx, y, dz), makeBlock('air', dx, y, dz, { skyLight: 0 }));
          }
        }
      }
    }

    const hillBot = makePerceptionMockBot({ x: 0.5, y: 116, z: 0.5, blocks: grinderBlocks, dimension: 'overworld' });
    const hillGeo = sampleLocalGeometry(hillBot, { x: 0.5, y: 116, z: 0.5 }, { radius: 8 });
    assert.equal(
      hillGeo.nearbyResources.some((r) => r.kind === 'stone' && r.position && r.position.x >= 3),
      false,
      `纯圆石建筑方块绝不得列入附近可采石头: ${JSON.stringify(hillGeo.nearbyResources)}`,
    );
    assert.equal(
      hillGeo.nearbyResources.some((r) => r.kind === 'stone' && r.position?.x === 0 && r.position?.z === 2),
      true,
      `天然 stone 仍应正常列入附近可采资源: ${JSON.stringify(hillGeo.nearbyResources)}`,
    );

    const vbGrinder = detectVisibleBuildings(hillBot, { x: 0.5, y: 116, z: 0.5 }, { radius: 48, dimension: 'overworld' });
    assert.ok(
      vbGrinder.buildings.some((b) => b.styleLabelCn === '圆石建筑'),
      `应识别纯圆石刷怪屋为圆石建筑: ${JSON.stringify(vbGrinder.buildings)}`,
    );
    assert.ok(
      vbGrinder.buildings.some((b) => b.styleLabelCn === '木屋' && b.anchorPos.y <= 75),
      `从 y=116 高台仍应看见 y=71..73 山下木屋: ${JSON.stringify(vbGrinder.buildings)}`,
    );

    const hillMacro = sampleMacroTopography(hillBot, { x: 0.5, y: 116, z: 0.5 }, { radius: 64, dimension: 'overworld' });
    const hillPanorama = formatMacroPanoramaCompactLine(hillMacro) ?? '';
    assert.equal(hillPanorama.includes('虚空/深谷'), false, `主世界高台俯瞰平原绝不得报虚空/深谷: ${hillPanorama}`);
    assert.ok(hillPanorama.includes('当前高于周边地面约 +46 格'), `高台轮廓应带真实海拔高差: ${hillPanorama}`);

    // 35c. 挖矿破坏方块产出的原地掉落物不得误判为玩家丢来的礼物；真实抛投仍正常归因
    const mineDir = await mkdtemp(join(tmpdir(), 'wisp-mine-gift-'));
    try {
      const mBlocks = new Map();
      for (let x = -4; x <= 4; x += 1) {
        for (let z = -4; z <= 4; z += 1) {
          mBlocks.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
        }
      }
      const mBot = makePerceptionMockBot({
        x: 0.5,
        y: 64,
        z: 0.5,
        blocks: mBlocks,
        entities: {
          '50': {
            id: 50,
            type: 'player',
            username: 'IriskaDev',
            name: 'IriskaDev',
            position: { x: 2.0, y: 64, z: 0.5 },
            health: 20,
          },
        },
      });
      mBot._client = new EventEmitter();
      mBot.inventory = { items: () => [], emptySlotCount: () => 36 };
      mBot.clearControlStates = () => {};
      mBot.setControlState = () => {};
      mBot.look = async () => {};
      mBot.pathfinder = { setGoal() {}, stop() {} };
      let simT = 1_797_000_000_000;
      const obsList = [];
      const mConn = new McConnection(
        { host: '127.0.0.1', port: 25565, username: 'MinerBot', offlineMode: true, viewDistance: 16 },
        async () => mBot,
      );
      await mConn.connect();
      const mRunner = new WorkerScriptRunner();
      const mStore = new BehaviorScriptStore({
        dataDir: mineDir,
        builtins: loadBuiltinBehaviors(),
        validator: mRunner,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const mRt = new CharacterRuntime({
        entityId: 'ent_mine_gift',
        username: 'MinerBot',
        connection: mConn,
        haltBarrier: new PerEntityHaltBarrier('ent_mine_gift'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: mRunner,
        scriptStore: mStore,
        defaultViewDistance: 16,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 5000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        onObservation: (o) => obsList.push(o),
        now: () => simT,
      });
      try {
        await mRt.pollPerceptionNow();
        // 先触发方块破坏 (2,64,1) stone -> air，再原地掉落 cobblestone
        mBot.emit('blockUpdate', makeBlock('stone', 2, 64, 1), makeBlock('air', 2, 64, 1));
        mBot.emit('entitySpawn', {
          id: 201,
          type: 'object',
          name: 'item',
          position: { x: 2.5, y: 64.5, z: 1.5 },
          metadata: [0, 0, 0, 0, 0, 0, 0, 0, { name: 'cobblestone', count: 1 }],
        });
        mBot.emit(
          'playerCollect',
          { id: 1, username: 'MinerBot' },
          { id: 201, position: { x: 2.5, y: 64.5, z: 1.5 }, metadata: [0, 0, 0, 0, 0, 0, 0, 0, { name: 'cobblestone', count: 1 }] },
        );
        const evAfterMine = mRt.getRecentDynamicEvents(simT).map((e) => e.summary);
        assert.equal(
          evAfterMine.some((s) => s.includes('丢来的')),
          false,
          `刚破坏方块处的掉落物不得误归因丢来礼物: ${evAfterMine}`,
        );
        assert.ok(evAfterMine.some((s) => s.includes('刚捡起地上的圆石')), evAfterMine);
        assert.equal(obsList.some((o) => o.meta?.kind === 'gift_received'), false);

        // 对照：未破坏方块处由玩家近身丢出的熟牛肉应正常归因
        simT += 3_000;
        mBot.emit('entitySpawn', {
          id: 202,
          type: 'object',
          name: 'item',
          position: { x: 1.6, y: 65.2, z: 0.5 },
          metadata: [0, 0, 0, 0, 0, 0, 0, 0, { name: 'cooked_beef', count: 2 }],
        });
        mBot.emit(
          'playerCollect',
          { id: 1, username: 'MinerBot' },
          { id: 202, position: { x: 1.6, y: 65.2, z: 0.5 }, metadata: [0, 0, 0, 0, 0, 0, 0, 0, { name: 'cooked_beef', count: 2 }] },
        );
        const evAfterGift = mRt.getRecentDynamicEvents(simT).map((e) => e.summary);
        assert.ok(evAfterGift.some((s) => s.includes('IriskaDev') && s.includes('熟牛肉')), evAfterGift);
        assert.ok(obsList.some((o) => o.meta?.kind === 'gift_received'));
      } finally {
        await mRt.dispose();
        await mConn.disconnect();
      }
    } finally {
      await rm(mineDir, { recursive: true, force: true });
    }

    // 35d. 干地迈步短暂 onGround=false 不得输出「悬空/水中」；矿道/竖井 vs 正常房间室内外状态
    const stepMap = new Map();
    for (let x = -2; x <= 2; x += 1) {
      for (let z = -2; z <= 2; z += 1) {
        stepMap.set(keyOf(x, 111, z), makeBlock('dirt', x, 111, z));
      }
    }
    const stepBot = makePerceptionMockBot({
      x: 0.5,
      y: 112.05,
      z: 0.5,
      onGround: false,
      isInWater: false,
      blocks: stepMap,
    });
    stepBot.entity.velocity = { x: 0.1, y: 0.0, z: 0.0 };
    const stepConn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'StepBot', offlineMode: true, viewDistance: 16 },
      makeMineflayerFactory(() => stepBot),
    );
    await stepConn.connect();
    const stepVitals = stepConn.vitals();
    assert.equal(stepVitals.airborne, false, '脚踩泥土微抬 y=112.05 时不应判定 airborne');
    const dryVitalsSlot = formatMcVitalsSlotText(
      { ...stepVitals, airborne: true },
      stepConn.readEnvironmentExtras(),
      { medium: 'dry_land' },
    ) ?? '';
    assert.equal(dryVitalsSlot.includes('悬空/水中'), false, `dry_land 时 vitals 不得输出悬空/水中: ${dryVitalsSlot}`);

    // 1x2 天然石矿道 vs 1x1 封闭圆石竖井
    const caveTunnel = new Map();
    for (let x = -2; x <= 2; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        for (let y = 63; y <= 67; y += 1) {
          const hollow = z === 0 && x >= -1 && x <= 1 && (y === 64 || y === 65);
          caveTunnel.set(keyOf(x, y, z), makeBlock(hollow ? 'air' : 'stone', x, y, z, { skyLight: 0 }));
        }
      }
    }
    const tunnelBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: caveTunnel });
    const tunnelDiag = diagnoseIndoorStatus(tunnelBot, { x: 0.5, y: 64, z: 0.5 });
    assert.ok(tunnelDiag.summaryCn.includes('封闭岩洞/矿道'), `天然石矿道应报封闭岩洞/矿道: ${tunnelDiag.summaryCn}`);

    const shaftBlocks = new Map();
    for (let x = -1; x <= 1; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        for (let y = 63; y <= 66; y += 1) {
          const hollow = x === 0 && z === 0 && (y === 64 || y === 65);
          shaftBlocks.set(keyOf(x, y, z), makeBlock(hollow ? 'air' : 'cobblestone', x, y, z, { skyLight: 0 }));
        }
      }
    }
    const shaftBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: shaftBlocks });
    const shaftDiag = diagnoseIndoorStatus(shaftBot, { x: 0.5, y: 64, z: 0.5 });
    assert.ok(shaftDiag.summaryCn.includes('封闭狭小空间/竖井'), `无门小竖井应报封闭狭小空间/竖井: ${shaftDiag.summaryCn}`);
  });

  await test('36. 矿洞视力增强(mc_inspect_blocks 扩搜/斜角暴露面 LOS/13-22 格多矿脉) + WorldLedger 矿道记忆与跨伙伴共享', async () => {
    // 36a. inspectVisibleBlocks 按方块名找矿解除 7格/dy-2 暗限并保持无过滤体积保护
    const caveBlocks = new Map();
    for (let x = -2; x <= 21; x += 1) {
      for (let z = -5; z <= 5; z += 1) {
        caveBlocks.set(keyOf(x, 56, z), makeBlock('stone', x, 56, z));
        for (let y = 57; y <= 69; y += 1) {
          caveBlocks.set(keyOf(x, y, z), makeBlock('air', x, y, z, { skyLight: 0 }));
        }
      }
    }
    // 距观测者水平 15 格、脚下 dy=-6 的可见铁矿石
    caveBlocks.set(keyOf(15, 58, 0), makeBlock('iron_ore', 15, 58, 0));
    // 用实心石完全封死的对比铁矿石
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const bx = 15 + dx;
          const by = 58 + dy;
          const bz = 3 + dz;
          caveBlocks.set(
            keyOf(bx, by, bz),
            makeBlock(dx === 0 && dy === 0 && dz === 0 ? 'iron_ore' : 'stone', bx, by, bz),
          );
        }
      }
    }
    const caveSearchBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: caveBlocks });
    const deepOreRes = inspectVisibleBlocks(caveSearchBot, { x: 0.5, y: 64, z: 0.5 }, {
      blockName: 'iron_ore',
      radius: 18,
    });
    assert.equal(deepOreRes.ok, true);
    assert.equal(deepOreRes.totalMatches, 1, `18 格半径按 blockName 应命中脚下 dy=-6 铁矿: ${JSON.stringify(deepOreRes)}`);
    assert.deepEqual(deepOreRes.matches[0]?.position, { x: 15, y: 58, z: 0 });

    const largeFilteredBox = inspectVisibleBlocks(caveSearchBot, { x: 0.5, y: 64, z: 0.5 }, {
      blockName: 'iron_ore',
      from: { x: -1, y: 56, z: -4 },
      to: { x: 18, y: 69, z: 4 }, // 20*14*9 = 2520 > 2048
      radius: 20,
    });
    assert.equal(largeFilteredBox.ok, true, '指定 blockName 时 from/to > 2048 格应放行');
    assert.equal(largeFilteredBox.totalMatches, 1, '放行后仍严守 Anti-Xray 不泄露封死矿石');

    const largeUnfilteredBox = inspectVisibleBlocks(caveSearchBot, { x: 0.5, y: 64, z: 0.5 }, {
      from: { x: -1, y: 56, z: -4 },
      to: { x: 18, y: 69, z: 4 },
    });
    assert.equal(largeUnfilteredBox.ok, false);
    assert.equal(largeUnfilteredBox.reason, 'volume_too_large', '无 blockName 时仍保持 2048 格体积上限');

    // 36b. hasBlockExposedFaceLos 斜角暴露面边缘可见性 + 封闭拐角 Anti-Xray 负向
    const peekMap = new Map();
    for (let x = 0; x <= 3; x += 1) {
      for (let z = 0; z <= 3; z += 1) {
        peekMap.set(keyOf(x, 63, z), makeBlock('stone', x, 63, z));
        for (let y = 64; y <= 66; y += 1) {
          peekMap.set(keyOf(x, y, z), makeBlock('air', x, y, z));
        }
      }
    }
    peekMap.set(keyOf(1, 65, 1), makeBlock('stone', 1, 65, 1));
    peekMap.set(keyOf(2, 65, 2), makeBlock('iron_ore', 2, 65, 2));
    const peekReader = createCachedBlockReader(makePerceptionMockBot({ x: 0.2, y: 64, z: 1.5, blocks: peekMap }));
    assert.equal(
      hasBlockExposedFaceLos(peekReader, 0.2, 65.62, 1.5, 0, 64, 1, 2, 65, 2, { allowExposedFace: true }),
      true,
      '暴露面切向边缘清晰可见时应允许从拐角发现矿石',
    );
    // 堵死另外两侧相邻暴露格形成封闭拐角，绝不可透视
    peekMap.set(keyOf(1, 65, 2), makeBlock('stone', 1, 65, 2));
    peekMap.set(keyOf(2, 65, 1), makeBlock('stone', 2, 65, 1));
    peekMap.set(keyOf(2, 66, 2), makeBlock('stone', 2, 66, 2));
    peekMap.set(keyOf(2, 64, 2), makeBlock('stone', 2, 64, 2));
    const sealedCornerReader = createCachedBlockReader(makePerceptionMockBot({ x: 0.2, y: 64, z: 1.5, blocks: peekMap }));
    assert.equal(
      hasBlockExposedFaceLos(sealedCornerReader, 0.2, 65.62, 1.5, 0, 64, 1, 2, 65, 2, { allowExposedFace: true }),
      false,
      '拐角四周封死后绝不可穿透可见',
    );

    // 36c. 13-22 格可见矿脉 (distantOres) + 12 格内多矿脉簇 (otherVeins) + Anti-Xray
    const multiVeinMap = new Map();
    for (let x = -2; x <= 22; x += 1) {
      for (let z = -5; z <= 5; z += 1) {
        multiVeinMap.set(keyOf(x, 56, z), makeBlock('stone', x, 56, z));
        for (let y = 57; y <= 68; y += 1) {
          multiVeinMap.set(keyOf(x, y, z), makeBlock('air', x, y, z, { skyLight: 0 }));
        }
      }
    }
    // 簇1（7 格内，2 格连通）
    multiVeinMap.set(keyOf(7, 64, 0), makeBlock('iron_ore', 7, 64, 0));
    multiVeinMap.set(keyOf(7, 65, 0), makeBlock('iron_ore', 7, 65, 0));
    // 簇2（10 格内，独立 1 格）
    multiVeinMap.set(keyOf(10, 64, 2), makeBlock('iron_ore', 10, 64, 2));
    // 簇3（17 格外远距可见矿脉，3 格连通且均直面可见）
    multiVeinMap.set(keyOf(17, 58, 0), makeBlock('iron_ore', 17, 58, 0));
    multiVeinMap.set(keyOf(17, 59, 0), makeBlock('iron_ore', 17, 59, 0));
    multiVeinMap.set(keyOf(17, 58, 1), makeBlock('iron_ore', 17, 58, 1));
    // 墙后封死钻石矿（不可见）
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const bx = 16 + dx;
          const by = 64 + dy;
          const bz = 3 + dz;
          multiVeinMap.set(
            keyOf(bx, by, bz),
            makeBlock(dx === 0 && dy === 0 && dz === 0 ? 'diamond_ore' : 'stone', bx, by, bz),
          );
        }
      }
    }
    const mvBot = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: multiVeinMap });
    const mvGeo = sampleLocalGeometry(mvBot, { x: 0.5, y: 64, z: 0.5 }, { radius: 12 });
    const nearIron = mvGeo.nearbyResources.find((r) => r.kind === 'iron_ore');
    assert.ok(nearIron, `12 格内应有主铁矿脉: ${JSON.stringify(mvGeo.nearbyResources)}`);
    assert.equal(nearIron.visibleCount, 2);
    assert.ok(
      nearIron.otherVeins?.some((v) => v.position.x === 10 && v.position.y === 64 && v.position.z === 2),
      `12 格内应同时报出第二处独立铁矿簇: ${JSON.stringify(nearIron)}`,
    );
    assert.ok(
      mvGeo.distantOres?.some((r) => r.kind === 'iron_ore' && r.visibleCount === 3 && r.position?.x === 17),
      `13–22 格 distantOres 应命中远端 3 格铁矿脉: ${JSON.stringify(mvGeo.distantOres)}`,
    );
    assert.equal(
      mvGeo.nearbyResources.some((r) => r.kind === 'diamond_ore') ||
        Boolean(mvGeo.distantOres?.some((r) => r.kind === 'diamond_ore')),
      false,
      '严禁透视墙后封死钻石矿',
    );

    // 36d. WorldLedger MinePassageRecord：240 码点限制、续挖合并、上下行路线规划与跨伙伴共享文件
    const passageDir = join(tempRoot, 'passages_test');
    const sharedFile = join(passageDir, 'mc-world-passages.json');
    const wnStore = new (await resolveWorldNotesStoreCtor())({
      dataDir: passageDir,
      onNoteChanged: () => {},
    });
    const fpPassage = {
      fp10: 'aa11bb22cc',
      source: 'hashedSeed+spawn',
      hashedSeed: '123',
      spawnKey: '0,64,0',
      landmarkHash: null,
    };
    let pNow = 10_000;
    const bridgeJiminai = makeWorldNotesBridgeForStore(wnStore, 'jiminai', 'p-0123456789abcdef', 'mc_127_0_0_1_25565');
    const ledgerJ = new WorldLedger({
      bridge: bridgeJiminai,
      fingerprint: fpPassage,
      dimension: 'overworld',
      sharedPassagesFilePath: sharedFile,
      now: () => pNow,
    });
    await ledgerJ.preload();

    // 短于 4 格高度差不记录
    assert.equal(
      await ledgerJ.recordMinePassage({
        label: '太浅',
        entryPos: { x: 0, y: 64, z: 0 },
        exitPos: { x: 3, y: 61, z: 0 },
      }),
      null,
    );

    // 第一段阶梯矿道：故意倒序传入，校验自动规范化为上端 entryPos / 下端 exitPos
    const seg1 = await ledgerJ.recordMinePassage({
      label: '火把阶梯矿道',
      entryPos: { x: 12, y: 52, z: 0 },
      exitPos: { x: 0, y: 64, z: 0 },
      isStairs: true,
      hasTorches: true,
    });
    assert.ok(seg1);
    assert.deepEqual(seg1.entryPos, { x: 0, y: 64, z: 0 });
    assert.deepEqual(seg1.exitPos, { x: 12, y: 52, z: 0 });
    const rawNote = await bridgeJiminai.get(seg1.key);
    assert.ok(rawNote && [...rawNote.value].length <= 240, `矿道笔记必须 <= 240 码点: ${rawNote?.value}`);

    // 向下续挖第二段 (12,52,0) -> (26,38,0)：自动接续合并为一条 (0,64,0) <-> (26,38,0)
    pNow = 20_000;
    const segMerged = await ledgerJ.recordMinePassage({
      label: '阶梯矿道',
      entryPos: { x: 13, y: 52, z: 0 },
      exitPos: { x: 26, y: 38, z: 0 },
      isStairs: true,
      hasTorches: false,
    });
    assert.ok(segMerged);
    assert.deepEqual(segMerged.entryPos, { x: 0, y: 64, z: 0 });
    assert.deepEqual(segMerged.exitPos, { x: 26, y: 38, z: 0 });
    assert.equal(segMerged.hasTorches, true);
    assert.ok(segMerged.waypoints.length >= 1, '合并续挖后应保留中继路点');
    const allJ = await ledgerJ.listMinePassages();
    assert.equal(allJ.length, 1, '合并后只保留一条连续矿道');

    // 下行与上行路线规划（含中段切入）
    const downPlan = ledgerJ.findPassageRoute({ x: 1, y: 64, z: 1 }, { x: 28, y: 38, z: 2 });
    assert.equal(downPlan.found, true);
    assert.equal(downPlan.direction, 'down');
    assert.deepEqual(downPlan.waypoints[downPlan.waypoints.length - 1], { x: 26, y: 38, z: 0 });

    const upPlan = ledgerJ.findPassageRoute({ x: 25, y: 38, z: 0 }, { x: 2, y: 64, z: 0 });
    assert.equal(upPlan.found, true);
    assert.equal(upPlan.direction, 'up');
    assert.deepEqual(upPlan.waypoints[upPlan.waypoints.length - 1], { x: 0, y: 64, z: 0 });

    // 第二位伙伴 DeepSeek 独立实例通过 sharedPassagesFilePath 共享发现 Jiminai 挖好的矿道
    const ledgerD = new WorldLedger({
      bridge: makeWorldNotesBridgeForStore(wnStore, 'deepseek', 'p-0123456789abcdef', 'mc_127_0_0_1_25565'),
      fingerprint: fpPassage,
      dimension: 'overworld',
      sharedPassagesFilePath: sharedFile,
      now: () => pNow,
    });
    await ledgerD.preload();
    const sharedDown = ledgerD.findPassageRoute({ x: 2, y: 64, z: 0 }, { x: 26, y: 38, z: 0 });
    assert.equal(sharedDown.found, true, 'DeepSeek 应能读取 mc-world-passages.json 中的共享矿道');
    assert.equal(sharedDown.passage.isStairs, true);
  });

  await test('37. 竹子/甘蔗近远距可见资源感知 + Anti-Xray 隔离 + 宏观地貌竹林雷达', async () => {
    const bambooMap = new Map();
    for (let x = -32; x <= 32; x += 1) {
      for (let z = -32; z <= 32; z += 1) {
        bambooMap.set(keyOf(x, 63, z), makeBlock('grass_block', x, 63, z));
        for (let y = 64; y <= 78; y += 1) {
          bambooMap.set(keyOf(x, y, z), makeBlock('air', x, y, z, { skyLight: 15 }));
        }
      }
    }
    // 近处竹子 (5 格内) + 甘蔗 (7 格内)
    bambooMap.set(keyOf(5, 64, 0), makeBlock('bamboo', 5, 64, 0, { boundingBox: 'empty', skyLight: 15 }));
    bambooMap.set(keyOf(5, 65, 0), makeBlock('bamboo', 5, 65, 0, { boundingBox: 'empty', skyLight: 15 }));
    bambooMap.set(keyOf(0, 64, 7), makeBlock('sugar_cane', 0, 64, 7, { boundingBox: 'empty', skyLight: 15 }));
    // 18 格露天竹林（直视可见）
    for (let bx = 17; bx <= 19; bx += 1) {
      for (let by = 64; by <= 70; by += 1) {
        bambooMap.set(keyOf(bx, by, 0), makeBlock('bamboo', bx, by, 0, { boundingBox: 'empty', skyLight: 15 }));
      }
    }
    // (0, 65, -15) 不透明石室密封竹子（z < 0 仅有此竹子，必须拦截 Anti-Xray，绝不透视）
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = 0; dy <= 2; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const sx = dx;
          const sy = 64 + dy;
          const sz = -15 + dz;
          bambooMap.set(
            keyOf(sx, sy, sz),
            dx === 0 && dz === 0 && dy === 1
              ? makeBlock('bamboo', sx, sy, sz, { boundingBox: 'empty' })
              : makeBlock('stone', sx, sy, sz),
          );
        }
      }
    }
    // 宏观采样环点 (-28, 0) 上放成片露天竹林
    for (const [gx, gz] of [[-28, 0], [-24, 0], [-20, 0]]) {
      for (let by = 64; by <= 70; by += 1) {
        bambooMap.set(keyOf(gx, by, gz), makeBlock('bamboo', gx, by, gz, { boundingBox: 'empty', skyLight: 15 }));
      }
    }

    const botB = makePerceptionMockBot({ x: 0.5, y: 64, z: 0.5, blocks: bambooMap });
    const geoB = sampleLocalGeometry(botB, { x: 0.5, y: 64, z: 0.5 }, { radius: 12 });
    const nearBamboo = geoB.nearbyResources.find((r) => r.kind === 'bamboo');
    const nearCane = geoB.nearbyResources.find((r) => r.kind === 'sugar_cane');
    assert.ok(nearBamboo && nearBamboo.position?.x === 5, `12 格内应报出竹子: ${JSON.stringify(geoB.nearbyResources)}`);
    assert.ok(nearCane && nearCane.position?.z === 7, `12 格内应报出甘蔗: ${JSON.stringify(geoB.nearbyResources)}`);
    const distantBamboo = geoB.distantOres?.find((r) => r.kind === 'bamboo');
    assert.ok(distantBamboo && distantBamboo.position?.x >= 17, `13–22 格 distantOres 应报出露天竹林: ${JSON.stringify(geoB.distantOres)}`);
    assert.equal(
      geoB.nearbyResources.some((r) => r.kind === 'bamboo' && (r.position?.z ?? 0) < 0) ||
        Boolean(geoB.distantOres?.some((r) => r.kind === 'bamboo' && (r.position?.z ?? 0) < 0)),
      false,
      '石墙密封背后的竹子绝不可透视报出',
    );

    const macroB = sampleMacroTopography(botB, { x: 0.5, y: 64, z: 0.5 }, { radius: 32, targetKind: 'bamboo' });
    assert.equal(macroB.known, true);
    const bambooLm = macroB.landmarks.find((l) => l.kind === 'bamboo');
    assert.ok(bambooLm, `宏观地貌应识别到竹林地标: ${JSON.stringify(macroB.landmarks)}`);
    const radarLines = formatMacroTopographyViewLines(macroB);
    const compactLine = formatMacroPanoramaCompactLine(macroB);
    assert.ok(radarLines.some((ln) => ln.includes('竹林')), `雷达输出应含竹林提示: ${JSON.stringify(radarLines)}`);
    assert.ok(compactLine.includes('竹林'), `全景压缩行应含竹林提示: ${compactLine}`);
  });

  await test('38. 露天高架坠落/下山步迹不误记为「已探索矿道」，真封闭矿洞仍正常记录', async () => {
    const wnStore38 = new (await resolveWorldNotesStoreCtor())({
      dataDir: join(tempRoot, 'passages_sky_filter'),
      onNoteChanged: () => {},
    });
    const fp38 = {
      fp10: 'cc33dd44ee',
      source: 'hashedSeed+spawn',
      hashedSeed: '456',
      spawnKey: '0,64,0',
      landmarkHash: null,
    };
    const makeEnvExtras = () => ({
      dimension: 'overworld',
      weather: 'clear',
      timeOfDay: 6000,
      isDay: true,
      biome: 'plains',
    });
    const makeVitals = (x, y, z) => ({
      health: 20,
      food: 20,
      saturation: 5,
      oxygenLevel: 20,
      onGround: true,
      inWater: false,
      inLava: false,
      position: { x, y, z },
      yaw: 0,
      pitch: 0,
    });

    // 38a. 露天从 y=76 垫柱落回地面 y=63（头顶全为 air，无实心顶盖）-> 绝不能误记成已探索矿道
    const skyMap = new Map();
    for (let x = -2; x <= 2; x += 1) {
      for (let z = -2; z <= 2; z += 1) {
        skyMap.set(keyOf(x, 62, z), makeBlock('grass_block', x, 62, z));
        for (let y = 63; y <= 90; y += 1) {
          skyMap.set(keyOf(x, y, z), makeBlock('air', x, y, z, { skyLight: 15 }));
        }
      }
    }
    const skyBot = makePerceptionMockBot({ x: 0.5, y: 76, z: 0.5, blocks: skyMap });
    const skyLedger = new WorldLedger({
      bridge: makeWorldNotesBridgeForStore(wnStore38, 'jiminai', 'p-0123456789abcdef', 'mc_127_0_0_1_25566'),
      fingerprint: fp38,
      dimension: 'overworld',
      now: () => 20_000,
    });
    await skyLedger.preload();
    const skyPerception = new WorldPerception();
    for (const [stepIdx, yPos] of [76, 72, 68, 63].entries()) {
      skyPerception.recordTickPerception({
        bot: skyBot,
        vitals: makeVitals(0.5, yPos, 0.5),
        extras: makeEnvExtras(),
        nowMs: 20_000 + stepIdx * 1000,
        worldLedger: skyLedger,
      });
    }
    await new Promise((r) => setTimeout(r, 30));
    const skyPassages = await skyLedger.listMinePassages();
    assert.equal(skyPassages.length, 0, '露天高台下降 y=76->y=63 不得误记成「已探索矿道」');

    // 38b. 头顶有实心岩石顶盖的地下矿道 y=76 -> y=63（例如 y=79 岩石顶盖）-> 应正常自动记录
    const mineMap = new Map(skyMap);
    mineMap.set(keyOf(0, 66, 0), makeBlock('stone', 0, 66, 0));
    const mineBot = makePerceptionMockBot({ x: 0.5, y: 76, z: 0.5, blocks: mineMap });
    const mineLedger = new WorldLedger({
      bridge: makeWorldNotesBridgeForStore(wnStore38, 'deepseek', 'p-fedcba9876543210', 'mc_127_0_0_1_25567'),
      fingerprint: fp38,
      dimension: 'overworld',
      now: () => 20_000,
    });
    await mineLedger.preload();
    const minePerception = new WorldPerception();
    for (const [stepIdx, yPos] of [76, 72, 68, 63].entries()) {
      minePerception.recordTickPerception({
        bot: mineBot,
        vitals: makeVitals(0.5, yPos, 0.5),
        extras: makeEnvExtras(),
        nowMs: 20_000 + stepIdx * 1000,
        worldLedger: mineLedger,
      });
    }
    await new Promise((r) => setTimeout(r, 30));
    const minePassages = await mineLedger.listMinePassages();
    assert.equal(minePassages.length, 1, '带岩石顶盖的跨层矿道下降应正常记录为「已探索矿道」');
  });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }

  console.log(`\nMC31 汇总：${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

await main();
