import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileSchema, validateValue } from '@wisp/plugin-api';
import {
  BEHAVIOR_API_REFERENCE,
  BehaviorScriptStore,
  BlueprintCoBuildCoordinator,
  BlueprintStore,
  CharacterRuntime,
  MC_BLUEPRINT_LOOP_KIND,
  MC_BLUEPRINT_TOOL_NAMES,
  MC_PLUGIN_CONFIG_SCHEMA,
  DEFAULT_BLUEPRINT_REASONING_EFFORT,
  MAX_BLUEPRINT_BLOCKS,
  MAX_BLUEPRINT_RESERVED_AIR,
  MAX_CONCURRENT_BLUEPRINT_DESIGNS_PER_ENTITY,
  McConnection,
  McSupervisor,
  PerEntityHaltBarrier,
  SelfPlacedStore,
  WorkerScriptRunner,
  createMcPlaybookProvider,
  createMcTools,
  inspectBlueprintInterior,
  isWaterSourceBlock,
  loadBuiltinBehaviors,
  matchesBlueprintBlock,
  normalizeBlueprintLegacyAxes,
  normalizeMcBlockName,
  registerMcBlueprintArchitect,
  resolveEffectiveAxis,
  resolveMcPluginConfig,
  runBlueprintDraftJs,
  sampleBlueprintTerrain,
  validateBlueprintDraft,
  verifyBlueprintIntegrity,
} from '../dist/index.js';
import { EventEmitter } from 'node:events';
import { McNarrativeTracker } from '../dist/perception/narrative.js';
import { McReflexChannels } from '../dist/reflex/channels.js';
import {
  adoptLiveWorldIntoBlueprint,
  buildBlueprintSupersedingIndex,
  resolveEffectiveAcceptGroup,
} from '../dist/runtime/blueprint-store.js';
import { renderBlueprintQuadPreview } from '../dist/runtime/blueprint-preview-renderer.js';
import { sampleLocalGeometry, formatLocalGeometryViewLine } from '../dist/perception/local-geometry.js';
import { AStarPlanner } from '../dist/cerebellum/index.js';
import { digBlock, placeBlock } from '../dist/primitives/world.js';
import { run as runDigBlocksBehavior } from '../dist/builtin-behaviors/dig_blocks.js';
import { run as runBuildBlueprintBehavior } from '../dist/builtin-behaviors/build_blueprint.js';
import { run as runPlaceUtilityBehavior } from '../dist/builtin-behaviors/place_utility.js';
import { run as runPlaceBlocksBehavior } from '../dist/builtin-behaviors/place_blocks.js';
import { run as runSequenceBehavior } from '../dist/builtin-behaviors/run_sequence.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}  (${Date.now() - t0}ms)`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}  (${Date.now() - t0}ms)`);
    console.error(err);
  }
}

function makeBlock(name, x, y, z, extras = {}) {
  return {
    name,
    position: { x, y, z },
    boundingBox: extras.boundingBox ?? (name === 'air' ? 'empty' : 'block'),
    metadata: extras.metadata ?? 0,
    getProperties: () => ({ ...(extras.props ?? {}) }),
  };
}

function makeTerrainBot(blocks, selfPos = { x: 0.5, y: 64, z: 0.5 }, held = null) {
  return {
    entity: { position: { ...selfPos } },
    heldItem: held,
    blockAt: (pos) => blocks.get(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`) ?? null,
    look: async () => {},
    lookAt: async () => {},
    placeBlock: async () => {},
    waitForTicks: async () => {},
    itemByName: () => null,
    entityById: () => null,
    dig: async () => {},
    attack: async () => {},
    equip: async () => {},
  };
}

// -------------------------------------------------------------------------
// 1. Isolated Blueprint JS Sandbox: execution, terrain helpers, security, timeout
// -------------------------------------------------------------------------
await test('1. runBlueprintDraftJs 隔离沙箱算图、terrain helpers 注入、禁用 eval/process 与超时终止', async () => {
  const resOk = await runBlueprintDraftJs({
    code: `
      function generate(input) {
        const y = input.terrain.surfaceAt(input.anchor.x, input.anchor.z);
        const blocks = [];
        for (let dx = -1; dx <= 1; dx++) {
          for (let dz = -1; dz <= 1; dz++) {
            blocks.push({ x: input.anchor.x + dx, y: y + 1, z: input.anchor.z + dz, role: 'floor', itemName: 'oak_planks' });
          }
        }
        return { label: '参数化地板', blocks, reservedAir: [] };
      }
    `,
    input: {
      anchor: { x: 10, y: 64, z: 10 },
      terrain: {
        surfaceYMap: { '10,10': 63 },
        voxelMap: { '10,63,10': 'grass_block' },
        protectedKeys: ['12,64,12'],
        waterSourceKeys: ['14,63,10'],
      },
    },
  });
  assert.equal(resOk.ok, true);
  assert.equal(resOk.label, '参数化地板');
  assert.equal(resOk.blocks.length, 9);
  assert.equal(resOk.blocks[0].y, 64);

  const resBadEval = await runBlueprintDraftJs({
    code: `function generate() { return eval("({ blocks: [] })"); }`,
  });
  assert.equal(resBadEval.ok, false);

  const resBadProc = await runBlueprintDraftJs({
    code: `function generate() { return { blocks: [{ x: process.pid, y: 64, z: 0 }] }; }`,
  });
  assert.equal(resBadProc.ok, false);

  const resTimeout = await runBlueprintDraftJs({
    code: `function generate() { while (true) {} }`,
    timeoutMs: 80,
  });
  assert.equal(resTimeout.ok, false);
  assert.ok(resTimeout.error?.includes('超时'));

  const bigDraftCode = `function generate(input) {\n  // ${'b'.repeat(34 * 1024)}\n  return { label: 'large-blueprint', blocks: [{ x: input.anchor.x, y: input.anchor.y, z: input.anchor.z, role: 'floor', itemName: 'oak_planks' }], reservedAir: [] };\n}`;
  assert.ok(bigDraftCode.length > 32_768);
  const resBigDraft = await runBlueprintDraftJs({
    code: bigDraftCode,
    input: { anchor: { x: 1, y: 64, z: 1 } },
  });
  assert.equal(resBigDraft.ok, true, `默认无字符上限时 >32_768 蓝图脚本应通过: ${resBigDraft.error ?? ''}`);
  assert.equal(resBigDraft.blocks.length, 1);

  const resLimitedDraft = await runBlueprintDraftJs({
    code: bigDraftCode,
    input: { anchor: { x: 1, y: 64, z: 1 } },
    maxCodeChars: 32_768,
  });
  assert.equal(resLimitedDraft.ok, false);
  assert.ok(resLimitedDraft.error?.includes('上限'));
});

// -------------------------------------------------------------------------
// 2. Deterministic Validator: torch-on-window, overhanging roof, flowing water & closed fence gates
// -------------------------------------------------------------------------
await test('2. validateBlueprintDraft 拦截窗洞旁悬空火把、流动水农田与不闭合围栏，支持挑檐斜屋顶与 terrain_clear', async () => {
  const blocks = new Map();
  for (let x = -8; x <= 14; x++) {
    for (let z = -8; z <= 14; z++) {
      blocks.set(`${x},63,${z}`, makeBlock('grass_block', x, 63, z));
      for (let y = 64; y <= 70; y++) {
        blocks.set(`${x},${y},${z}`, makeBlock('air', x, y, z));
      }
    }
  }
  // 坡顶小山丘（自然地形）用于验证 terrain_clear
  blocks.set('0,64,0', makeBlock('dirt', 0, 64, 0));
  // 东侧一条流动水（不能当耕地真水源！）
  blocks.set('10,63,2', makeBlock('water', 10, 63, 2, { boundingBox: 'empty', metadata: 4 }));
  // 玩家受保护箱子
  blocks.set('13,64,13', makeBlock('chest', 13, 64, 13));

  const bot = makeTerrainBot(blocks);
  const isProt = (pos, name) => pos.x === 13 && pos.y === 64 && pos.z === 13 && name === 'chest';

  // 2a. 灵堂同款 bug 拦截：东西 y=65 窗洞（不放墙方块）正内侧挂火把，四周全空气 -> 必须拒绝
  const floatingTorchDraft = validateBlueprintDraft({
    id: 'bad_shrine',
    worldKey: 'w1',
    bot,
    isProtectedBlock: isProt,
    blocks: [
      { x: -2, y: 63, z: -2, role: 'floor', itemName: 'oak_planks' },
      { x: -1, y: 63, z: -2, role: 'floor', itemName: 'oak_planks' },
      { x: -2, y: 64, z: -2, role: 'wall', itemName: 'oak_planks' },
      { x: -1, y: 64, z: -2, role: 'wall', itemName: 'oak_planks' },
      // y=65 (-2,65,-1) 是镂空窗洞，把火把挂在 (-1,65,-1) 正好悬空
      { x: -1, y: 65, z: -1, role: 'torch', itemName: 'torch' },
    ],
  });
  assert.equal(floatingTorchDraft.ok, false);
  assert.ok(floatingTorchDraft.errors.some((e) => e.includes('火把') && e.includes('实心')));

  // 2b. 撞到受保护玩家箱子 -> 必须拒绝
  const protHit = validateBlueprintDraft({
    id: 'bad_prot',
    worldKey: 'w1',
    bot,
    isProtectedBlock: isProt,
    blocks: [{ x: 13, y: 64, z: 13, role: 'floor', itemName: 'cobblestone' }],
  });
  assert.equal(protHit.ok, false);
  assert.ok(protHit.errors.some((e) => e.includes('受保护')));

  // 2c. 合法建筑：石基 + 原木转角 + 橡木墙 + 挑檐坡屋顶(含 half/facing) + terrain_clear + 实墙火把
  const niceHouseBlocks = [];
  for (let x = -2; x <= 2; x++) {
    for (let z = -2; z <= 2; z++) {
      niceHouseBlocks.push({ x, y: 63, z, role: 'foundation', itemName: 'cobblestone' });
      const isCorner = (x === -2 || x === 2) && (z === -2 || z === 2);
      const isPerim = x === -2 || x === 2 || z === -2 || z === 2;
      if (isPerim) {
        for (let y = 64; y <= 66; y++) {
          if (x === 0 && z === 2 && y <= 65) continue;
          if (!isCorner && y === 65 && (x === -2 || x === 2) && z === 0) {
            niceHouseBlocks.push({ x, y, z, role: 'window', itemName: 'glass' });
            continue;
          }
          niceHouseBlocks.push({
            x,
            y,
            z,
            role: 'wall',
            itemName: isCorner ? 'oak_log' : 'oak_planks',
          });
        }
      }
    }
  }
  // 坡顶（含挑檐 x=-3..3）与前后山墙三角形封顶 (y=67, x=-1..1, z=-2|2)
  for (let z = -2; z <= 2; z++) {
    if (z === -2 || z === 2) {
      for (const gx of [-1, 0, 1]) {
        niceHouseBlocks.push({ x: gx, y: 67, z, role: 'wall', itemName: 'oak_planks' });
      }
    }
    niceHouseBlocks.push({ x: -3, y: 67, z, role: 'roof', itemName: 'spruce_stairs', facing: 'east' });
    niceHouseBlocks.push({ x: -2, y: 67, z, role: 'roof', itemName: 'spruce_stairs', facing: 'east' });
    niceHouseBlocks.push({ x: -1, y: 68, z, role: 'roof', itemName: 'spruce_stairs', facing: 'east' });
    niceHouseBlocks.push({ x: 0, y: 68, z, role: 'roof', itemName: 'spruce_slab', half: 'bottom' });
    niceHouseBlocks.push({ x: 1, y: 68, z, role: 'roof', itemName: 'spruce_stairs', facing: 'west' });
    niceHouseBlocks.push({ x: 2, y: 67, z, role: 'roof', itemName: 'spruce_stairs', facing: 'west' });
    niceHouseBlocks.push({ x: 3, y: 67, z, role: 'roof', itemName: 'spruce_stairs', facing: 'west' });
  }
  niceHouseBlocks.push({ x: 0, y: 64, z: 2, role: 'door', itemName: 'oak_door', facing: 'south' });
  // 火把插在实心墙角落内侧 (-1,65,-1)，旁边(-1,65,-2)是实心墙而非窗洞
  niceHouseBlocks.push({ x: -1, y: 65, z: -1, role: 'torch', itemName: 'torch' });
  niceHouseBlocks.push({ x: 1, y: 64, z: -1, role: 'furnishing', itemName: 'furnace', facing: 'south' });

  const niceHouse = validateBlueprintDraft({
    id: 'nice_cottage',
    worldKey: 'w1',
    label: '石木斜坡挑檐小屋',
    bot,
    isProtectedBlock: isProt,
    blocks: niceHouseBlocks,
    reservedAir: [{ x: 0, y: 64, z: 0, reason: 'terrain_clear' }],
    architectNotes: '含挑檐云杉坡顶、四角原木柱与 terrain_clear 清坡',
  });
  assert.equal(niceHouse.ok, true, `合规坡顶挑檐小屋必须通过校验: ${JSON.stringify(niceHouse)}`);
  assert.ok(niceHouse.asciiPreview.includes('^') && niceHouse.asciiPreview.includes('G'));

  // 2d. 农田：靠流动水或半截围栏给警告建议（不再硬拦），完整闭合围栏+静态水零警告通过
  const badFlowFarm = validateBlueprintDraft({
    id: 'bad_flow_farm',
    worldKey: 'w1',
    bot,
    blocks: [{ x: 8, y: 63, z: 2, role: 'farmland', itemName: 'farmland' }],
  });
  assert.equal(badFlowFarm.ok, true);
  assert.ok(badFlowFarm.warnings.some((w) => w.includes('流动水')));

  const unclosedFenceFarm = validateBlueprintDraft({
    id: 'bad_fence_farm',
    worldKey: 'w1',
    bot,
    blocks: [
      { x: 0, y: 63, z: 0, role: 'water', itemName: 'water' },
      { x: 1, y: 63, z: 0, role: 'farmland', itemName: 'farmland' },
      { x: -1, y: 64, z: -1, role: 'fence', itemName: 'oak_fence' },
      { x: 0, y: 64, z: -1, role: 'fence_gate', itemName: 'oak_fence_gate' },
    ],
  });
  assert.equal(unclosedFenceFarm.ok, true);
  assert.ok(unclosedFenceFarm.warnings.some((w) => w.includes('未完全闭合')));

  const goodFarmBlocks = [];
  for (let x = 2; x <= 4; x++) {
    for (let z = 2; z <= 4; z++) {
      goodFarmBlocks.push(
        x === 3 && z === 3
          ? { x, y: 63, z, role: 'water', itemName: 'water' }
          : { x, y: 63, z, role: 'farmland', itemName: 'farmland' },
      );
    }
  }
  for (let x = 1; x <= 5; x++) {
    for (let z = 1; z <= 5; z++) {
      if (x !== 1 && x !== 5 && z !== 1 && z !== 5) continue;
      goodFarmBlocks.push(
        x === 3 && z === 5
          ? { x, y: 64, z, role: 'fence_gate', itemName: 'oak_fence_gate', facing: 'south' }
          : { x, y: 64, z, role: 'fence', itemName: 'oak_fence' },
      );
    }
  }
  const goodFarm = validateBlueprintDraft({ id: 'good_farm', worldKey: 'w1', bot, blocks: goodFarmBlocks });
  assert.equal(goodFarm.ok, true, `完整闭合农田必须通过: ${JSON.stringify(goodFarm)}`);
});

// -------------------------------------------------------------------------
// 3. Near-Field Terrain Snapshot: 3-category distinction & source vs flowing water
// -------------------------------------------------------------------------
await test('3. sampleBlueprintTerrain 清晰区分可修整自然地形、己方蓝图与玩家禁区，并区分静水与流水', async () => {
  const blocks = new Map();
  for (let x = -12; x <= 12; x++) {
    for (let z = -12; z <= 12; z++) {
      blocks.set(`${x},63,${z}`, makeBlock('grass_block', x, 63, z));
    }
  }
  blocks.set('2,63,0', makeBlock('water', 2, 63, 0, { metadata: 0 }));
  blocks.set('3,63,0', makeBlock('flowing_water', 3, 63, 0, { metadata: 2 }));
  blocks.set('-3,64,0', makeBlock('chest', -3, 64, 0));
  blocks.set('-4,64,0', makeBlock('oak_planks', -4, 64, 0));

  const bot = makeTerrainBot(blocks);
  const snap = sampleBlueprintTerrain({
    bot,
    anchor: { x: 0, y: 64, z: 0 },
    radius: 6,
    isSelfPlaced: (p, n) => p.x === -4 && p.z === 0 && n === 'oak_planks',
    isProtectedPlayerBlock: (p, n) => p.x === -3 && p.z === 0 && n === 'chest',
    inventoryCounts: new Map([['oak_planks', 48], ['cobblestone', 20]]),
  });

  assert.equal(snap.waterSources.length, 1);
  assert.equal(snap.flowingWaterSamples.length, 1);
  assert.equal(snap.totalProtectedCount, 1);
  assert.equal(snap.protectedPlayerBlocks[0].name, 'chest');
  assert.ok(snap.renderedPrompt.includes('自然地形') && snap.renderedPrompt.includes('绝不是禁拆禁挖区'));
  assert.ok(snap.renderedPrompt.includes('~') && snap.renderedPrompt.includes('≈'));
  assert.ok(snap.renderedPrompt.includes('protected_player_blocks'));
});

// -------------------------------------------------------------------------
// 4. Architect Cerebellum Loop E2E: reasoningEffort='max', tools, draft->fix->commit->wakeup + revise
// -------------------------------------------------------------------------
await test('4. registerMcBlueprintArchitect 全链路：max 推理强度、工具隔离、算图改错留档与主脑唤醒', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mc-bp-arch-'));
  const bpStore = new BlueprintStore({ dataDir: dir });
  const registeredTools = [];
  const restrictPreds = [];
  const preLlmListeners = [];
  const notifications = [];
  let savedSpec = null;

  const blocks = new Map();
  for (let x = -12; x <= 12; x++) {
    for (let z = -12; z <= 12; z++) {
      blocks.set(`${x},63,${z}`, makeBlock('grass_block', x, 63, z));
    }
  }
  blocks.set('6,64,6', makeBlock('chest', 6, 64, 6));
  blocks.set('5,64,5', makeBlock('oak_door', 5, 64, 5));
  blocks.set('5,65,5', makeBlock('oak_door', 5, 65, 5));
  const bot = makeTerrainBot(blocks);

  savedSpec = {
    schemaVersion: 2,
    id: 'existing_door_hut',
    worldKey: 'w-arch',
    label: '己方带门旧屋',
    origin: { x: 5, y: 64, z: 5 },
    bounds: { min: { x: 5, y: 64, z: 5 }, max: { x: 5, y: 64, z: 5 } },
    blocks: [{ x: 5, y: 64, z: 5, role: 'door', itemName: 'oak_door', facing: 'south' }],
    reservedAir: [],
    requiredMaterials: { oak_door: 1 },
    status: 'completed',
    completed: true,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
  };

  const mockScope = {
    entityId: 'ent-arch',
    config: { model: { params: { reasoningEffort: 'high' } } },
    ctx: {
      on: (event, fn) => {
        if (event === 'step/pre-llm') preLlmListeners.push(fn);
        return () => {};
      },
    },
    loops: {
      runOnce: async (spec, triggerInput) => {
        assert.equal(spec.loopKind, MC_BLUEPRINT_LOOP_KIND);
        assert.equal(spec.lane, 'background');
        assert.equal(spec.commitMode, 'side-effect-only');

        // 校验 step/pre-llm：design 拉满到 max，revise 收束到 medium
        const stepState = {
          scope: mockScope,
          loopKind: spec.loopKind,
          reasoningEffort: 'high',
        };
        for (const fn of preLlmListeners) fn(stepState);
        assert.equal(stepState.reasoningEffort, 'max', 'mc-blueprint design 循环思考强度必须强设为 max');

        const stepStateWithMeta = {
          scope: mockScope,
          loopKind: spec.loopKind,
          trigger: { meta: triggerInput.meta },
          reasoningEffort: 'max',
        };
        for (const fn of preLlmListeners) fn(stepStateWithMeta);
        const expectedEffort = triggerInput.meta?.mode === 'revise' ? 'medium' : 'max';
        assert.equal(
          stepStateWithMeta.reasoningEffort,
          expectedEffort,
          `mc-blueprint ${triggerInput.meta?.mode} 模式思考强度应设为 ${expectedEffort}`,
        );

        // 非目标实体/main 循环必须隐藏小脑专用工具；mc-blueprint 循环必须隔离主循环工具（如 remember_fact）
        for (const t of registeredTools) {
          const allowedMain = restrictPreds.every((p) => p(t, { loopKind: 'main', scope: mockScope }));
          assert.equal(allowedMain, false, `main 循环不得看见 ${t.name}`);
          const allowedArch = restrictPreds.every((p) => p(t, { loopKind: MC_BLUEPRINT_LOOP_KIND, scope: mockScope }));
          assert.equal(allowedArch, true, `mc-blueprint 循环应能使用 ${t.name}`);
          assert.equal(compileSchema(t.parameters).ok, true, `${t.name} Schema 须通过 compileSchema`);
        }
        for (const foreignName of ['remember_fact', 'mc_run_behavior']) {
          const foreignTool = { name: foreignName };
          assert.equal(
            restrictPreds.every((p) => p(foreignTool, { loopKind: 'main', scope: mockScope })),
            true,
            `main 循环应保留 ${foreignName}`,
          );
          assert.equal(
            restrictPreds.every((p) => p(foreignTool, { loopKind: MC_BLUEPRINT_LOOP_KIND, scope: mockScope })),
            false,
            `mc-blueprint 循环必须隔离 ${foreignName}`,
          );
        }

        const probeTool = registeredTools.find((t) => t.name === 'mc_blueprint_probe_terrain');
        const draftTool = registeredTools.find((t) => t.name === 'mc_blueprint_draft');
        const commitTool = registeredTools.find((t) => t.name === 'mc_blueprint_commit');

        // 1) 探查自然地形 vs 玩家箱子（同时核对紧凑分层切片与己方木门上半截不误判为玩家建筑）
        const probeRes = await probeTool.execute(
          { minX: 5, maxX: 7, minY: 63, maxY: 65, minZ: 5, maxZ: 7 },
          { entityId: 'ent-arch' },
        );
        assert.equal(probeRes.ok, true);
        assert.ok(Array.isArray(probeRes.layerSlices) && probeRes.layerSlices.length === 3);
        assert.ok(probeRes.layerSlices.some((s) => s.includes('Y=64') && s.includes('P')));
        assert.equal(probeRes.protected_player_blocks.length, 1);
        assert.equal(probeRes.protected_player_blocks[0].name, 'chest');
        assert.equal(
          probeRes.own_structures.some((b) => b.x === 5 && b.y === 65 && b.z === 5 && b.name === 'oak_door'),
          true,
          '己方蓝图门上半格 (x,y+1,z) 必须归类为 own_structure 而非受保护玩家方块',
        );

        // 2) 故意提交一版带悬浮方块的错误草稿 -> 被确定性打回
        const badDraft = await draftTool.execute(
          {
            code: `function generate() { return { blocks: [{ x: 0, y: 68, z: 0, role: 'wall', itemName: 'oak_planks' }] }; }`,
          },
          { entityId: 'ent-arch' },
        );
        assert.equal(badDraft.ok, false);

        // 3) 修复后重新算图提交（revise 模式额外验证 existingBlueprint.blocks / reservedAir 与 revisionDiff）
        const goodDraft = await draftTool.execute(
          {
            label: '橡木石基小屋',
            notes: '3x3 石基橡木屋',
            code: `function generate(input) {
              const ox = input.anchor.x, oy = input.anchor.y - 1, oz = input.anchor.z;
              const isRevise = Boolean(input.existingBlueprint && Array.isArray(input.existingBlueprint.blocks));
              if (isRevise && input.existingBlueprint.blocks.length > 0) {
                const cloned = input.existingBlueprint.blocks.map((b) => ({ ...b }));
                // 演示删除部分方块触发 revisionDiff（保留首块以防空蓝图）
                const trimmed = cloned.slice(0, 1);
                return {
                  label: input.existingBlueprint.label,
                  blocks: trimmed,
                  reservedAir: input.existingBlueprint.reservedAir || [],
                };
              }
              const bs = [];
              for (let dx = -1; dx <= 1; dx++) {
                for (let dz = -1; dz <= 1; dz++) {
                  bs.push({ x: ox + dx, y: oy, z: oz + dz, role: 'floor', itemName: 'cobblestone' });
                  const perim = dx === -1 || dx === 1 || dz === -1 || dz === 1;
                  if (perim) {
                    for (let dy = 1; dy <= 3; dy++) {
                      if (dx === 0 && dz === 1 && dy <= 2) continue;
                      bs.push({ x: ox + dx, y: oy + dy, z: oz + dz, role: 'wall', itemName: 'oak_planks' });
                    }
                  }
                  bs.push({ x: ox + dx, y: oy + 4, z: oz + dz, role: 'roof', itemName: 'spruce_slab', half: 'bottom' });
                }
              }
              bs.push({ x: ox, y: oy + 1, z: oz + 1, role: 'door', itemName: 'oak_door', facing: 'south' });
              bs.push({ x: ox, y: oy + 1, z: oz, role: 'torch', itemName: 'torch' });
              return { label: '橡木石基小屋', blocks: bs, reservedAir: [] };
            }`,
          },
          { entityId: 'ent-arch' },
        );
        assert.equal(goodDraft.ok, true, `合规草稿应过检: ${JSON.stringify(goodDraft)}`);
        assert.ok(typeof goodDraft.asciiPreview === 'string');
        if (triggerInput.meta?.mode === 'revise') {
          assert.ok(triggerInput.content.includes('existingBlueprint.blocks'));
          assert.ok(triggerInput.content.includes('terrain.surfaceAt'));
          assert.ok(goodDraft.revisionDiff, 'revise 模式 mc_blueprint_draft 必须返回 revisionDiff');
          assert.ok(goodDraft.revisionDiff.prevTotal > 1);
          assert.equal(goodDraft.revisionDiff.nextTotal, 1);
          assert.equal(goodDraft.revisionDiff.removedCount, goodDraft.revisionDiff.prevTotal - 1);
          assert.ok(typeof goodDraft.revisionDiff.warning === 'string' && goodDraft.revisionDiff.warning.includes('警告'));
        } else {
          assert.ok(goodDraft.asciiPreview.includes('D'));
        }

        const commitRes = await commitTool.execute(
          { architectNotes: '石地板+橡木墙+云杉半砖平顶+地插火把' },
          { entityId: 'ent-arch' },
        );
        assert.equal(commitRes.ok, true);
        assert.ok(triggerInput.content.includes('自然地形') || triggerInput.content.includes('editable_terrain'));

        return { status: 'completed', text: 'done', stepsUsed: 4 };
      },
    },
  };

  let detachCallback = null;
  const mockCtx = {
    kernel: { gate: { running: true } },
    tools: {
      register: (tool) => {
        registeredTools.push(tool);
        return () => {};
      },
      restrict: (fn) => {
        restrictPreds.push(fn);
        return () => {};
      },
    },
    prompts: { section: () => () => {} },
    entities: {
      get: (id) => (id === 'ent-arch' ? mockScope : undefined),
      onAttach: (fn) => {
        detachCallback = fn(mockScope);
        return () => {};
      },
    },
  };

  const { controller, dispose } = registerMcBlueprintArchitect(mockCtx, {
    getEntityBlueprintRuntimeContext: (eid) =>
      eid === 'ent-arch'
        ? {
            bot,
            worldKey: 'w-arch',
            selfPos: { x: 0, y: 64, z: 0 },
            inventoryCounts: new Map([['oak_planks', 64], ['cobblestone', 32], ['oak_door', 1], ['torch', 2]]),
            ownBlueprints: savedSpec ? [savedSpec] : [],
            isSelfPlaced: () => false,
            isProtectedPlayerBlock: (p, n) => p.x === 6 && p.z === 6 && n === 'chest',
          }
        : null,
    commitDesignedBlueprint: async (eid, spec) => {
      const res = await bpStore.save(eid, spec);
      if (res.ok) savedSpec = res.spec;
      return res;
    },
    notifyBlueprintDesignFinished: (eid, result) => {
      notifications.push({ eid, result });
    },
  });

  try {
    assert.equal(registeredTools.map((t) => t.name).sort().join(','), [...MC_BLUEPRINT_TOOL_NAMES].sort().join(','));
    const ack = controller.dispatchDesign({
      entityId: 'ent-arch',
      id: 'mountain_cabin',
      mode: 'design',
      label: '小山坡石木屋',
      anchor: { x: 0, y: 64, z: 0 },
      terrainSummary: '脚下平坦草地，西北侧无碍，东偏南6格有一玩家箱子需避让',
      prompt: '圆石地板+橡木板墙体+云杉半砖屋顶，南门带火把',
    });
    assert.equal(ack.ok, true);
    assert.equal(ack.status, 'designing');
    assert.equal(ack.detail.includes('小脑'), false, 'dispatchDesign ack 不得出现"小脑"');
    await controller.awaitIdle();

    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].result.ok, true);
    assert.ok(savedSpec !== null);
    assert.equal(savedSpec.architectNotes, '石地板+橡木墙+云杉半砖平顶+地插火把');
    assert.ok(savedSpec.generatorCode.includes('function generate'));
    assert.equal(savedSpec.designBrief.prompt, '圆石地板+橡木板墙体+云杉半砖屋顶，南门带火把');

    // 验证 revise 模式
    const ackRevise = controller.dispatchDesign({
      entityId: 'ent-arch',
      id: 'mountain_cabin',
      mode: 'revise',
      anchor: { x: 0, y: 64, z: 0 },
      terrainSummary: '原址微调',
      prompt: '保持主体重绘为新版',
      existingSpec: savedSpec,
    });
    assert.equal(ackRevise.ok, true);
    assert.equal(ackRevise.detail.includes('小脑'), false, 'revise ack 不得出现"小脑"');
    await controller.awaitIdle();
    assert.equal(notifications.length, 2);
    assert.equal(notifications[1].result.mode, 'revise');
  } finally {
    detachCallback?.();
    dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

// -------------------------------------------------------------------------
// 5. SelfPlacedStore persistence across restarts + ownBlueprintMatcher + home_* dismantle
// -------------------------------------------------------------------------
await test('5. SelfPlacedStore 重启后持久恢复自建方块账本与蓝图范围，保留未知玩家箱子保护', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mc-self-placed-'));
  try {
    const store1 = new SelfPlacedStore({ dataDir: dir });
    const sup1 = new McSupervisor();
    sup1.recordSelfPlacedBlock({ x: 10, y: 64, z: 10 }, 'white_bed');
    sup1.recordSelfPlacedBlock({ x: 11, y: 64, z: 10 }, 'furnace');
    sup1.recordSelfPlacedBlock({ x: 12, y: 63, z: 10 }, 'farmland');
    await store1.save('ent-persist', 'fp10abc:overworld', sup1.exportSelfPlacedBlocks());

    // 模拟重启：全新 SelfPlacedStore + 全新 McSupervisor
    const store2 = new SelfPlacedStore({ dataDir: dir });
    const reloaded = await store2.load('ent-persist', 'fp10abc:overworld');
    const sup2 = new McSupervisor();
    sup2.hydrateSelfPlacedBlocks(reloaded.entries(), true);
    sup2.setOwnBlueprintMatcher((p) => p.x === 20 && p.y === 64 && p.z === 20);

    assert.equal(sup2.isSelfPlacedBlock({ x: 10, y: 64, z: 10 }, 'white_bed'), true);
    assert.equal(sup2.isSelfPlacedBlock({ x: 11, y: 64, z: 10 }, 'furnace'), true);
    assert.equal(sup2.isSelfPlacedBlock({ x: 12, y: 63, z: 10 }, 'farmland'), true);
    assert.equal(sup2.isSelfPlacedBlock({ x: 20, y: 64, z: 20 }, 'oak_planks'), true);
    assert.equal(sup2.isSelfPlacedBlock({ x: 99, y: 64, z: 99 }, 'chest'), false);

    // 不在白名单的玩家箱子仍被 checkDigAllowed 严厉拦截
    const digPlayerChest = sup2.checkDigAllowed({
      position: { x: 99, y: 64, z: 99 },
      blockName: 'chest',
      anchor: null,
    });
    assert.equal(digPlayerChest.ok, false);
    assert.equal(digPlayerChest.reason, 'protected_player_structure');

    const digOwnBed = sup2.checkDigAllowed({
      position: { x: 10, y: 64, z: 10 },
      blockName: 'white_bed',
      anchor: null,
    });
    assert.equal(digOwnBed.ok, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// -------------------------------------------------------------------------
// 6. placeBlock with facing & half
// -------------------------------------------------------------------------
await test('6. placeBlock 支持 facing 与 half（楼梯朝向 + 熔炉反向面向 + forceLook=ignore + half=top 避让 below）', async () => {
  const blocks = new Map();
  blocks.set('0,63,0', makeBlock('cobblestone', 0, 63, 0));
  blocks.set('-1,64,0', makeBlock('cobblestone', -1, 64, 0));
  blocks.set('0,64,0', makeBlock('air', 0, 64, 0));
  blocks.set('2,63,0', makeBlock('cobblestone', 2, 63, 0));
  blocks.set('2,64,0', makeBlock('air', 2, 64, 0));
  blocks.set('4,63,0', makeBlock('cobblestone', 4, 63, 0));
  blocks.set('4,64,0', makeBlock('air', 4, 64, 0));

  const lookCalls = [];
  const optionPlaceCalls = [];
  const bot = {
    entity: { position: { x: 1.5, y: 64, z: 2.5 } },
    heldItem: { name: 'spruce_stairs', count: 1 },
    blockAt: (pos) => blocks.get(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`) ?? null,
    look: async (yaw, pitch, force) => {
      lookCalls.push({ yaw, pitch, force });
    },
    _placeBlockWithOptions: async (ref, face, opts) => {
      const target = { x: ref.position.x + face.x, y: ref.position.y + face.y, z: ref.position.z + face.z };
      optionPlaceCalls.push({ refPos: { ...ref.position }, target, opts });
      blocks.set(`${target.x},${target.y},${target.z}`, makeBlock(bot.heldItem.name, target.x, target.y, target.z));
    },
    placeBlock: async () => {
      throw new Error('should use _placeBlockWithOptions when facing/half provided');
    },
  };
  const ctx = {
    checkAlive: () => ({ ok: true }),
    remainingMs: 5000,
    signal: new AbortController().signal,
  };

  // 1) spruce_stairs facing='north' -> yaw = atan2(-0, -(-1)) = 0, half='top' 必须避开 below(0,63,0) 并选中侧面(-1,64,0)
  const stairRes = await placeBlock(bot)({ placePos: { x: 0, y: 64, z: 0 }, facing: 'north', half: 'top' }, ctx);
  assert.equal(stairRes.outcome, 'success');
  assert.ok(Math.abs(lookCalls[0].yaw - 0) < 1e-6);
  assert.equal(optionPlaceCalls[0].opts.forceLook, 'ignore');
  assert.equal(optionPlaceCalls[0].opts.half, 'top');
  assert.deepEqual(optionPlaceCalls[0].refPos, { x: -1, y: 64, z: 0 });

  // 1b) half='top' 若脚下仅有 below(4,63,0) 且无顶/侧面支撑 -> 拒绝歪放并返回 missing_half_support
  const onlyBelowTopFail = await placeBlock(bot)(
    { placePos: { x: 4, y: 64, z: 0 }, facing: 'north', half: 'top' },
    ctx,
  );
  assert.equal(onlyBelowTopFail.outcome, 'failure');
  assert.ok(String(onlyBelowTopFail.reason).includes('missing_half_support'));

  // 2) furnace facing='east' -> 正面朝向玩家，所以视线转向西 (-1, 0), yaw = atan2(-(-1), 0) = +PI/2
  bot.heldItem = { name: 'furnace', count: 1 };
  const furnaceRes = await placeBlock(bot)({ placePos: { x: 2, y: 64, z: 0 }, facing: 'east' }, ctx);
  assert.equal(furnaceRes.outcome, 'success');
  assert.ok(Math.abs(lookCalls[1].yaw - Math.PI / 2) < 1e-6);
  assert.equal(optionPlaceCalls[1].opts.forceLook, 'ignore');
});

// -------------------------------------------------------------------------
// 7. Immersion hygiene: no "小脑" in main-loop prompts/tools & jargon ban present
// -------------------------------------------------------------------------
await test('7. 主循环工具/指南/模板拦截提示保持角色沉浸，不含"小脑"术语且明确禁泄工程词', async () => {
  const tools = createMcTools({
    entityId: 'ent-immersion',
    state: 'idle',
    runBehavior: async () => ({ ok: true, id: 'r1' }),
    stopBehavior: async () => ({ ok: true }),
    setMode: async () => ({ ok: true }),
    say: async () => ({ ok: true }),
    observe: async () => ({ ok: true }),
    inspectBehavior: async () => ({ ok: false }),
    listBehaviors: async () => ({ behaviors: [] }),
    replaceBehavior: async () => ({ ok: true }),
    resetBehavior: async () => ({ ok: true }),
    selectBehavior: async () => ({ ok: true }),
    listRoutines: async () => ({ ok: true, routines: [], activeRoutineName: null }),
    manageRoutine: async () => ({ ok: true }),
    manageBlueprint: async () => ({ ok: true }),
    inspectPlayer: async () => ({ ok: false }),
  });
  const mcBlueprintTool = tools.find((t) => t.name === 'mc_blueprint');
  assert.ok(mcBlueprintTool);
  assert.equal(mcBlueprintTool.description.includes('小脑'), false, 'mc_blueprint 描述不得含"小脑"');

  const pb = createMcPlaybookProvider();
  const guardrails = pb.getIndex('ent-immersion').guardrails;
  assert.ok(guardrails.some((g) => g.includes('工程术语')));
  const modesOverview = pb.getSection('ent-immersion', 'modes_overview');
  assert.equal(modesOverview?.content.includes('小脑') ?? false, false, 'modes_overview 不得含"小脑"');
  const helpEtiquette = pb.getSection('ent-immersion', 'help_etiquette');
  assert.ok(helpEtiquette?.content.includes('工程词'));

  const placeBlocksSrc = await readFile(
    new URL('../dist/builtin-behaviors/place_blocks.js', import.meta.url),
    'utf8',
  );
  assert.equal(placeBlocksSrc.includes('小脑'), false, 'place_blocks.js 提示不得含"小脑"');
});

// -------------------------------------------------------------------------
// 8. Parallel Blueprint Planning: concurrent designs with session isolation
// -------------------------------------------------------------------------
await test('8. registerMcBlueprintArchitect 支持同实体多张不同 ID 蓝图真并行起草与会话隔离', async () => {
  assert.ok(MAX_CONCURRENT_BLUEPRINT_DESIGNS_PER_ENTITY >= 2);
  const dir = await mkdtemp(join(tmpdir(), 'mc-bp-parallel-'));
  const bpStore = new BlueprintStore({ dataDir: dir });
  const registeredTools = [];
  const notifications = [];
  const savedById = new Map();

  const blocks = new Map();
  for (let x = -12; x <= 12; x++) {
    for (let z = -12; z <= 12; z++) {
      blocks.set(`${x},63,${z}`, makeBlock('grass_block', x, 63, z));
    }
  }
  const bot = makeTerrainBot(blocks);

  let currentInFlight = 0;
  let maxInFlight = 0;
  let bothEnteredResolve = null;
  let enteredCount = 0;
  const bothEntered = new Promise((res) => {
    bothEnteredResolve = res;
  });

  const mockScope = {
    entityId: 'ent-parallel',
    config: { model: { params: { reasoningEffort: 'high' } } },
    ctx: { on: () => () => {} },
    loops: {
      runOnce: async (_spec, triggerInput) => {
        currentInFlight += 1;
        if (currentInFlight > maxInFlight) maxInFlight = currentInFlight;
        enteredCount += 1;
        if (enteredCount >= 2) bothEnteredResolve?.();
        await Promise.race([bothEntered, new Promise((r) => setTimeout(r, 1000))]);

        try {
          const bpId = triggerInput.meta.blueprintId;
          const draftTool = registeredTools.find((t) => t.name === 'mc_blueprint_draft');
          const commitTool = registeredTools.find((t) => t.name === 'mc_blueprint_commit');
          const execCtx = { entityId: 'ent-parallel', trigger: { meta: triggerInput.meta } };

          const offset = bpId === 'cabin_a' ? -4 : 4;
          const draftRes = await draftTool.execute(
            {
              code: `function generate() {
                return {
                  label: '${bpId}',
                  blocks: [{ x: ${offset}, y: 64, z: 0, role: 'floor', itemName: 'cobblestone' }],
                  reservedAir: [],
                };
              }`,
            },
            execCtx,
          );
          assert.equal(draftRes.ok, true, `${bpId} draft should pass: ${JSON.stringify(draftRes)}`);

          const commitRes = await commitTool.execute(
            { architectNotes: `并行说明 ${bpId}` },
            execCtx,
          );
          assert.equal(commitRes.ok, true, `${bpId} commit should succeed`);
          assert.equal(commitRes.id, bpId, 'session isolation must commit its own blueprintId');
          return { status: 'completed', text: 'done', stepsUsed: 2 };
        } finally {
          currentInFlight -= 1;
        }
      },
    },
  };

  let detachCallback = null;
  const mockCtx = {
    kernel: { gate: { running: true } },
    tools: {
      register: (tool) => {
        registeredTools.push(tool);
        return () => {};
      },
      restrict: () => () => {},
    },
    prompts: { section: () => () => {} },
    entities: {
      get: (id) => (id === 'ent-parallel' ? mockScope : undefined),
      onAttach: (fn) => {
        detachCallback = fn(mockScope);
        return () => {};
      },
    },
  };

  const { controller, dispose } = registerMcBlueprintArchitect(mockCtx, {
    getEntityBlueprintRuntimeContext: (eid) =>
      eid === 'ent-parallel'
        ? {
            bot,
            worldKey: 'w-parallel',
            selfPos: { x: 0, y: 64, z: 0 },
            inventoryCounts: new Map([['cobblestone', 32]]),
            ownBlueprints: [],
            isSelfPlaced: () => false,
            isProtectedPlayerBlock: () => false,
          }
        : null,
    commitDesignedBlueprint: async (eid, spec) => {
      const res = await bpStore.save(eid, spec);
      if (res.ok) savedById.set(spec.id, res.spec);
      return res;
    },
    notifyBlueprintDesignFinished: (eid, result) => {
      notifications.push({ eid, result });
    },
  });

  try {
    const a1 = controller.dispatchDesign({
      entityId: 'ent-parallel',
      id: 'cabin_a',
      mode: 'design',
      anchor: { x: -4, y: 64, z: 0 },
      terrainSummary: '平地',
      prompt: '建造石基小屋 A 测试并行会话隔离',
    });
    const a2 = controller.dispatchDesign({
      entityId: 'ent-parallel',
      id: 'farm_b',
      mode: 'design',
      anchor: { x: 4, y: 64, z: 0 },
      terrainSummary: '平地',
      prompt: '建造石基农田 B 测试并行会话隔离',
    });
    const dup = controller.dispatchDesign({
      entityId: 'ent-parallel',
      id: 'cabin_a',
      mode: 'design',
      anchor: { x: -4, y: 64, z: 0 },
      terrainSummary: '平地',
      prompt: '重复派发同 ID 必须拦下',
    });

    assert.equal(a1.ok, true);
    assert.equal(a2.ok, true);
    assert.equal(dup.ok, false);
    assert.equal(dup.status, 'busy');
    assert.equal(controller.getActiveDesignIds('ent-parallel').sort().join(','), 'cabin_a,farm_b');

    await controller.awaitIdle();
    assert.equal(maxInFlight, 2, '两张不同 ID 蓝图必须同时并发运行');
    assert.equal(notifications.length, 2);
    assert.equal(savedById.get('cabin_a')?.architectNotes, '并行说明 cabin_a');
    assert.equal(savedById.get('farm_b')?.architectNotes, '并行说明 farm_b');
    assert.equal(controller.getActiveDesignIds('ent-parallel').length, 0);
  } finally {
    detachCallback?.();
    dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

// -------------------------------------------------------------------------
// 9. AStarPlanner: Escape from top of fence/wall without climbing back onto fences
// -------------------------------------------------------------------------
await test('9. AStarPlanner 站在栅栏顶 (y+0.5) 时可安全寻路下地，且平地仍拒踩上栅栏', async () => {
  const blocks = new Map();
  for (let x = -4; x <= 6; x++) {
    for (let z = -4; z <= 4; z++) {
      blocks.set(`${x},63,${z}`, makeBlock('grass_block', x, 63, z));
      for (let y = 64; y <= 68; y++) {
        blocks.set(`${x},${y},${z}`, makeBlock('air', x, y, z));
      }
    }
  }
  // 在 (0, 64, 0) 放一根 1.5 格高橡木栅栏
  blocks.set('0,64,0', makeBlock('oak_fence', 0, 64, 0));
  const bot = makeTerrainBot(blocks);
  const planner = new AStarPlanner();

  // 从栅栏顶 (0.5, 65.5, 0.5) 走到地面 (3, 64, 0) 必须成功脱困
  const escapePlan = planner.plan(
    bot,
    { x: 0.5, y: 65.5, z: 0.5 },
    { kind: 'exact', x: 3, y: 64, z: 0 },
  );
  assert.equal(escapePlan.status, 'success', `站在栅栏顶必须能找到下地路径: ${JSON.stringify(escapePlan)}`);
  assert.ok(escapePlan.moves.length >= 2);
  assert.equal(escapePlan.moves[0].to.y, 64);

  // 反之，站在地面 (2, 64, 0) 试图把 (0, 65, 0) 栅栏顶作为目的地的路径仍必须拒绝踩上栅栏
  const climbFencePlan = planner.plan(
    bot,
    { x: 2.5, y: 64, z: 0.5 },
    { kind: 'exact', x: 0, y: 65, z: 0 },
  );
  assert.equal(climbFencePlan.status, 'no_path', '平地正常寻路绝不允许把 1.5 格高栅栏顶当可站落点');
});

// -------------------------------------------------------------------------
// 10. dig_blocks.js: pattern="stairs_down" + improved explicit positions
// -------------------------------------------------------------------------
await test('10. dig_blocks 支持 pattern="stairs_down"（每级3格净空+下行）且显式 positions 支持已挖落脚点与连续失败早停', async () => {
  const dugCoords = [];
  const moveTargets = [];
  let simPos = { x: 0.5, y: 64, z: 0.5 };
  const makeSandboxedApi = (failMove = false) => ({
    aborted: false,
    sense: {
      vitals: async () => ({ position: { ...simPos }, inWater: false, health: 20 }),
      findEntity: async () => ({ found: false }),
    },
    actions: {
      dig: async ({ position }) => {
        dugCoords.push({ ...position });
        return { ok: true, outcome: 'success' };
      },
      moveNear: async ({ position }) => {
        moveTargets.push({ ...position });
        if (failMove) {
          return { ok: false, outcome: 'failure', reason: 'no_path' };
        }
        simPos = { x: position.x, y: position.y, z: position.z };
        return { ok: true, outcome: 'success' };
      },
      place: async () => ({ ok: true, outcome: 'success' }),
    },
    sleep: async () => {},
  });

  // 10a. stairs_down 3 级东向：每级清 stepY+2, stepY+1, stepY 共 9 格并下降 3 格
  const downRes = await runDigBlocksBehavior(makeSandboxedApi(false), {
    pattern: 'stairs_down',
    direction: 'east',
    steps: 3,
    collectDrops: false,
  });
  assert.equal(downRes.ok, true);
  assert.equal(downRes.stepsDescended, 3);
  assert.equal(dugCoords.length, 9);
  assert.deepEqual(
    dugCoords.slice(0, 3),
    [
      { x: 1, y: 65, z: 0 },
      { x: 1, y: 64, z: 0 },
      { x: 1, y: 63, z: 0 },
    ],
  );
  assert.equal(simPos.y, 61);

  // 10b. explicit positions 不可达时连续 3 次失败早停，避免白等全部 20 格超时
  dugCoords.length = 0;
  moveTargets.length = 0;
  simPos = { x: 0.5, y: 64, z: 0.5 };
  const farPositions = Array.from({ length: 20 }, (_, i) => ({ x: 10 + i, y: 60, z: 0 }));
  const earlyRes = await runDigBlocksBehavior(makeSandboxedApi(true), {
    positions: farPositions,
    collectDrops: false,
  });
  assert.equal(earlyRes.ok, false);
  assert.equal(earlyRes.reason, 'no_path');
  assert.equal(earlyRes.failedPositions.length, 3, '连续 3 格不可达必须早停而非耗完 20 格');
  assert.ok(String(earlyRes.detail).includes('stairs_down'));
});

// -------------------------------------------------------------------------
// 11. Blueprint reservedAir(terrain_clear) allows clearing legacy torch while protecting chest
// -------------------------------------------------------------------------
await test('11. 已校验蓝图的 reservedAir(terrain_clear) 允许清理场地内非自建旧火把，同时严禁误拆箱子/耕地', async () => {
  const sup = new McSupervisor();
  const clearKeys = new Set(['15,64,15', '16,64,15']);
  sup.setOwnBlueprintMatcher((pos, blockName) => {
    const k = `${pos.x},${pos.y},${pos.z}`;
    if (!clearKeys.has(k)) return false;
    const norm = normalizeMcBlockName(blockName);
    if (norm === 'chest' || norm === 'farmland' || norm.endsWith('_bed')) return false;
    return true;
  });

  const digOldTorch = sup.checkDigAllowed({
    position: { x: 15, y: 64, z: 15 },
    blockName: 'torch',
    anchor: null,
  });
  assert.equal(digOldTorch.ok, true, '场地 terrain_clear 内旧火把应允许清理');

  const digChest = sup.checkDigAllowed({
    position: { x: 16, y: 64, z: 15 },
    blockName: 'chest',
    anchor: null,
  });
  assert.equal(digChest.ok, false, '同区域内的箱子仍必须受到保护');
  assert.equal(digChest.reason, 'protected_player_structure');
});

// -------------------------------------------------------------------------
// 12. Dark Forest Canopy Penetration in sampleBlueprintTerrain
// -------------------------------------------------------------------------
await test('12. 密林树冠高程穿透：surfaceYMap 取林下真实地面高度且渲染为 t，受保护玩家原木不穿透', async () => {
  const blocks = new Map();
  for (let x = -4; x <= 4; x++) {
    for (let z = -4; z <= 4; z++) {
      blocks.set(`${x},63,${z}`, makeBlock('grass_block', x, 63, z));
    }
  }
  // (0,64..67,0) 树干 + y=68..69 树叶（自然可编辑地形）
  for (let y = 64; y <= 67; y++) {
    blocks.set(`0,${y},0`, makeBlock('dark_oak_log', 0, y, 0));
  }
  blocks.set('0,68,0', makeBlock('dark_oak_leaves', 0, 68, 0));
  blocks.set('0,69,0', makeBlock('dark_oak_leaves', 0, 69, 0));
  blocks.set('1,68,0', makeBlock('dark_oak_leaves', 1, 68, 0));

  // (-2,64..66,0) 玩家保护原木建筑柱：不得穿透！
  blocks.set('-2,66,0', makeBlock('oak_log', -2, 66, 0));

  const bot = {
    blockAt: (v) => blocks.get(`${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`) ?? null,
  };

  const snap = sampleBlueprintTerrain({
    bot,
    anchor: { x: 0, y: 64, z: 0 },
    radius: 2,
    minYOffset: -2,
    maxYOffset: 8,
    ownBlueprints: [],
    isProtectedPlayerBlock: (pos) => pos.x === -2 && pos.y === 66 && pos.z === 0,
  });

  assert.equal(snap.workerTerrain.surfaceYMap['0,0'], 63, '林下真实地表高程应为 63 而非树冠 69');
  assert.equal(snap.workerTerrain.surfaceYMap['1,0'], 63, '树叶下地表高程应为 63');
  assert.equal(snap.workerTerrain.surfaceYMap['-2,0'], 66, '受保护玩家原木柱必须保留顶面高度 66');
  assert.equal(snap.workerTerrain.voxelMap['0,69,0'], 'dark_oak_leaves', 'voxelMap 仍完整保留树冠方块');
  assert.equal(snap.workerTerrain.voxelMap['0,65,0'], 'dark_oak_log', 'voxelMap 仍完整保留树干方块');
  const z0Mat = snap.renderedPrompt
    .split('\n')
    .find((line) => line.startsWith('z=   0 |') && line.includes('P'));
  assert.ok(z0Mat && z0Mat.includes('Pgtt'), `矩阵应同时保留 x=-2 的 P 与 x=0..1 的林冠 t 标识: ${z0Mat}`);
});

// -------------------------------------------------------------------------
// 13. Sub-Agent Async LoopSpec, unbounded priority-yield retry, status/cancel & late commit block
// -------------------------------------------------------------------------
await test('13. 蓝图子Agent LoopSpec、无墙钟退让重试、mc_blueprint status/cancel 与延迟 commit 拦截', async () => {
  const registeredTools = [];
  const notifications = [];
  let commitCalls = 0;
  let capturedSpec = null;
  let releaseDraftPhase = null;
  let attemptCount = 0;

  const blocks = new Map();
  for (let x = -10; x <= 10; x++) {
    for (let z = -10; z <= 10; z++) {
      blocks.set(`${x},63,${z}`, makeBlock('grass_block', x, 63, z));
    }
  }
  const terrainBot = {
    blockAt: (v) => blocks.get(`${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`) ?? null,
  };

  let onRunEnteredResolve = null;
  const runEntered = new Promise((r) => {
    onRunEnteredResolve = r;
  });
  let lateExecCtx = null;

  const mockScope = {
    entityId: 'ent-subagent',
    config: { model: { params: { reasoningEffort: 'high' } } },
    ctx: { on: () => () => {} },
    loops: {
      runOnce: async (spec, triggerInput) => {
        capturedSpec = spec;
        attemptCount += 1;
        if (attemptCount <= 2) {
          return {
            status: 'failed',
            errorCode: 'QUOTA_EXHAUSTED',
            errorMessage: 'priority-yield',
            stepsUsed: 0,
          };
        }
        lateExecCtx = { entityId: 'ent-subagent', trigger: { meta: triggerInput.meta } };
        const probeTool = registeredTools.find((t) => t.name === 'mc_blueprint_probe_terrain');
        await probeTool.execute(
          { minX: -1, maxX: 1, minY: 63, maxY: 64, minZ: -1, maxZ: 1 },
          lateExecCtx,
        );
        const draftTool = registeredTools.find((t) => t.name === 'mc_blueprint_draft');
        await draftTool.execute(
          {
            code: `function generate() { return { label: 'Cancelable', blocks: [{ x: 0, y: 64, z: 0, role: 'floor', itemName: 'cobblestone' }], reservedAir: [] }; }`,
          },
          lateExecCtx,
        );
        onRunEnteredResolve?.();
        await new Promise((r) => {
          if (spec.signal?.aborted) {
            r();
            return;
          }
          const done = () => r();
          releaseDraftPhase = done;
          spec.signal?.addEventListener('abort', done, { once: true });
        });
        return { status: 'halted', text: null, stepsUsed: 2 };
      },
    },
  };

  const mockCtx = {
    kernel: { gate: { running: true } },
    tools: {
      register: (tool) => {
        registeredTools.push(tool);
        return () => {};
      },
      restrict: () => () => {},
    },
    prompts: { section: () => () => {} },
    entities: {
      get: (id) => (id === 'ent-subagent' ? mockScope : undefined),
      onAttach: (fn) => {
        fn(mockScope);
        return () => {};
      },
    },
  };

  const { controller, dispose } = registerMcBlueprintArchitect(mockCtx, {
    getEntityBlueprintRuntimeContext: () => ({
      bot: terrainBot,
      worldKey: 'w-sub',
      selfPos: { x: 0, y: 64, z: 0 },
      inventoryCounts: new Map([['cobblestone', 64]]),
      ownBlueprints: [],
      isSelfPlaced: () => false,
      isProtectedPlayerBlock: () => false,
    }),
    commitDesignedBlueprint: async (_eid, spec) => {
      commitCalls += 1;
      return { ok: true, spec };
    },
    notifyBlueprintDesignFinished: (_eid, result) => {
      notifications.push(result);
    },
  });

  try {
    // Check mc_blueprint schema & no "小脑" in description
    const tools = createMcTools({
      entityId: 'ent-subagent',
      state: 'idle',
      runBehavior: async () => ({ ok: true }),
      stopBehavior: async () => ({ ok: true }),
      setMode: async () => ({ ok: true }),
      say: async () => ({ ok: true }),
      observe: async () => ({ ok: true }),
      inspectBehavior: async () => ({ ok: false }),
      listBehaviors: async () => ({ behaviors: [] }),
      replaceBehavior: async () => ({ ok: true }),
      resetBehavior: async () => ({ ok: true }),
      selectBehavior: async () => ({ ok: true }),
      listRoutines: async () => ({ ok: true, routines: [], activeRoutineName: null }),
      manageRoutine: async () => ({ ok: true }),
      manageBlueprint: async () => ({ ok: true }),
      inspectPlayer: async () => ({ ok: false }),
    });
    const bpTool = tools.find((t) => t.name === 'mc_blueprint');
    assert.ok(bpTool);
    assert.equal(bpTool.description.includes('小脑'), false);
    assert.ok(bpTool.parameters.properties.op.enum.includes('status'));
    assert.ok(bpTool.parameters.properties.op.enum.includes('cancel'));
    assert.ok(bpTool.parameters.properties.reason);
    compileSchema(bpTool.parameters);

    const ack = controller.dispatchDesign({
      entityId: 'ent-subagent',
      id: 'cancel_test',
      mode: 'design',
      label: '大工程测试',
      anchor: { x: 0, y: 64, z: 0 },
      terrainSummary: '森林空地',
      prompt: '建造一座林间木石两层小屋并配有工作台和床铺',
    });
    assert.equal(ack.ok, true);

    await runEntered;
    assert.ok(capturedSpec, 'runOnce must receive LoopSpec');
    assert.equal(capturedSpec.maxStepsPerTurn, 24);
    assert.equal(capturedSpec.timeoutMs, null);
    assert.equal(capturedSpec.streamIdleTimeoutMs, 180_000);
    assert.equal(capturedSpec.captureReasoning, true);
    assert.ok(capturedSpec.signal && typeof capturedSpec.signal.aborted === 'boolean');
    assert.ok(String(capturedSpec.loopId).startsWith('mc-blueprint:cancel_test:'));

    const statuses = controller.getDesignStatus('ent-subagent', 'cancel_test');
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0].id, 'cancel_test');
    assert.equal(statuses[0].retryCount, 2);
    assert.equal(statuses[0].probeCount, 1);
    assert.equal(statuses[0].draftCount, 1);
    assert.equal(statuses[0].hasValidDraft, true);

    const cancelRes = controller.cancelDesign('ent-subagent', 'cancel_test', '老师说先取消');
    assert.equal(cancelRes.ok, true);
    assert.deepEqual(cancelRes.cancelledIds, ['cancel_test']);
    assert.equal(capturedSpec.signal.aborted, true, 'cancelDesign 必须触发 AbortSignal');
    assert.equal(controller.getDesignStatus('ent-subagent', 'cancel_test').length, 0);

    // Cancel 后同一 ID 可立即重发起，不再被判 busy；已获取过 session 的延迟 commit 也绝不写库
    const commitTool = registeredTools.find((t) => t.name === 'mc_blueprint_commit');
    const lateCommit = await commitTool.execute({ architectNotes: '迟到的提交' }, lateExecCtx);
    assert.equal(lateCommit.ok, false);
    assert.ok(
      lateCommit.reason === 'design_cancelled' || lateCommit.reason === 'blueprint_session_unavailable',
      `unexpected lateCommit reason: ${lateCommit.reason}`,
    );
    assert.equal(commitCalls, 0, '已取消任务不得调用 commitDesignedBlueprint');

    releaseDraftPhase?.();
    await controller.awaitIdle();
    assert.equal(notifications.length, 0, '已取消任务不得再发完成/失败通知');

    // 重新发起同 id，并在 runOnce 信号下干净取消
    const ack2 = controller.dispatchDesign({
      entityId: 'ent-subagent',
      id: 'cancel_test',
      mode: 'design',
      label: '重新发起测试',
      anchor: { x: 0, y: 64, z: 0 },
      terrainSummary: '森林空地',
      prompt: '重新建造木石小屋并带小玄关与门廊',
    });
    assert.equal(ack2.ok, true, '取消后同一 ID 应立即解除 busy 锁并可重发起');
    controller.cancelDesign('ent-subagent', 'cancel_test', 'test-cleanup');
    releaseDraftPhase?.();
    await controller.awaitIdle();
  } finally {
    dispose();
  }
});

// -------------------------------------------------------------------------
// 14. Material acceptGroup refinement, legacy tightening & verifyBlueprintIntegrity split
// -------------------------------------------------------------------------
await test('14. 材料分组细分、功能方块 exact 优先、历史 any_solid 动态收紧与 verifyBlueprintIntegrity missingAir 拆分', async () => {
  const val = validateBlueprintDraft({
    id: 'mat_groups_test',
    worldKey: 'w-mat',
    blocks: [
      { x: 0, y: 64, z: 0, role: 'foundation', itemName: 'dirt' },
      { x: 1, y: 64, z: 0, role: 'floor', itemName: 'crafting_table' },
      { x: 2, y: 64, z: 0, role: 'wall', itemName: 'furnace' },
      { x: 3, y: 64, z: 0, role: 'wall', itemName: 'oak_log' },
      { x: 4, y: 64, z: 0, role: 'window', itemName: 'blue_stained_glass' },
      { x: 5, y: 64, z: 0, role: 'roof', itemName: 'spruce_stairs' },
      { x: 6, y: 64, z: 0, role: 'roof', itemName: 'stone_brick_stairs' },
      { x: 7, y: 64, z: 0, role: 'roof', itemName: 'cherry_slab' },
      { x: 8, y: 64, z: 0, role: 'roof', itemName: 'cobblestone_slab' },
      { x: 9, y: 64, z: 0, role: 'wall', itemName: 'oak_planks' },
    ],
  });
  assert.equal(val.ok, true);
  const byX = new Map(val.spec.blocks.map((b) => [b.x, b]));
  assert.equal(byX.get(0).acceptGroup, 'any_solid');
  assert.equal(byX.get(1).acceptGroup, 'exact', 'crafting_table 在 floor 中也必须为 exact');
  assert.equal(byX.get(2).acceptGroup, 'exact', 'furnace 在 wall 中也必须为 exact');
  assert.equal(byX.get(3).acceptGroup, 'log');
  assert.equal(byX.get(4).acceptGroup, 'glass');
  assert.equal(byX.get(5).acceptGroup, 'wood_stairs');
  assert.equal(byX.get(6).acceptGroup, 'stone_stairs');
  assert.equal(byX.get(7).acceptGroup, 'wood_slab');
  assert.equal(byX.get(8).acceptGroup, 'stone_slab');
  assert.equal(byX.get(9).acceptGroup, 'planks');

  const strictVal = validateBlueprintDraft({
    id: 'mat_strict_test',
    worldKey: 'w-mat',
    strictMaterials: true,
    blocks: [
      { x: 0, y: 63, z: 0, role: 'foundation', itemName: 'cobblestone' },
      { x: 0, y: 64, z: 0, role: 'window', itemName: 'glass' },
      { x: 1, y: 64, z: 0, role: 'roof', itemName: 'oak_stairs' },
    ],
  });
  assert.equal(strictVal.ok, true, `strictVal 必须通过: ${JSON.stringify(strictVal)}`);
  const strictGlass = strictVal.spec.blocks.find((b) => b.itemName === 'glass');
  const strictStairs = strictVal.spec.blocks.find((b) => b.itemName === 'oak_stairs');
  assert.equal(strictGlass?.acceptGroup, 'exact');
  assert.equal(strictStairs?.acceptGroup, 'exact');

  // 历史落盘 acceptGroup: 'any_solid' 动态收紧
  assert.equal(resolveEffectiveAcceptGroup({ x: 0, y: 64, z: 0, role: 'roof', itemName: 'spruce_stairs', acceptGroup: 'any_solid' }), 'wood_stairs');
  assert.equal(resolveEffectiveAcceptGroup({ x: 0, y: 64, z: 0, role: 'wall', itemName: 'oak_log', acceptGroup: 'any_solid' }), 'log');
  assert.equal(resolveEffectiveAcceptGroup({ x: 0, y: 64, z: 0, role: 'wall', itemName: 'glass_pane', acceptGroup: 'any_solid' }), 'glass');
  assert.equal(resolveEffectiveAcceptGroup({ x: 0, y: 64, z: 0, role: 'floor', itemName: 'bell', acceptGroup: 'any_solid' }), 'exact');
  assert.equal(resolveEffectiveAcceptGroup({ x: 0, y: 64, z: 0, role: 'wall', itemName: 'terracotta', acceptGroup: 'any_solid' }), 'exact');

  // 匹配检查：木料按明度色系收敛替代（dark_oak/spruce 同系放行，oak/birch 与 spruce 跨色系禁替代）
  assert.equal(matchesBlueprintBlock('dark_oak_stairs', byX.get(5)), true);
  assert.equal(matchesBlueprintBlock('oak_stairs', byX.get(5)), false);
  assert.equal(matchesBlueprintBlock('birch_stairs', byX.get(5)), false);
  assert.equal(matchesBlueprintBlock('cobblestone_stairs', byX.get(5)), false);
  assert.equal(matchesBlueprintBlock('dirt', byX.get(5)), false);
  assert.equal(matchesBlueprintBlock('dirt', byX.get(9)), false);
  assert.equal(matchesBlueprintBlock('dirt', { x: 0, y: 64, z: 0, role: 'floor', itemName: 'terracotta', acceptGroup: 'any_solid' }), false);
  assert.equal(matchesBlueprintBlock('dirt', byX.get(0)), true);

  // verifyBlueprintIntegrity 拆分 missingAir 与 wrongBlocks
  const worldBlocks = new Map();
  for (const b of val.spec.blocks) {
    if (b.x === 3 || b.x === 5) {
      worldBlocks.set(`${b.x},${b.y},${b.z}`, makeBlock('air', b.x, b.y, b.z));
    } else if (b.x === 1) {
      worldBlocks.set(`${b.x},${b.y},${b.z}`, makeBlock('dirt', b.x, b.y, b.z));
    } else {
      worldBlocks.set(`${b.x},${b.y},${b.z}`, makeBlock(b.itemName, b.x, b.y, b.z));
    }
  }
  const rep = verifyBlueprintIntegrity(makeTerrainBot(worldBlocks), val.spec);
  assert.equal(rep.summary.missingCount, 3);
  assert.equal(rep.summary.wrongCount, 1);
  assert.equal(rep.summary.missingAirCount, 2);
  assert.equal(rep.missing.length, 3);
  assert.equal(rep.missingAir.length, 2);
  assert.equal(rep.missingAirByRole.wall, 1);
  assert.equal(rep.missingAirByRole.roof, 1);
  assert.equal(rep.missingAirByRole.floor, undefined, '错放 dirt 的 floor 计入 wrongBlocks，不得计入 missingAirByRole');
  // 丰富不完整明细：missingAirDetails / wrongBlocks / unloadedCoords
  assert.equal(rep.missingAirDetails.length, 2);
  const missingWallDetail = rep.missingAirDetails.find((d) => d.role === 'wall');
  assert.equal(missingWallDetail?.itemName, 'oak_log');
  assert.equal(missingWallDetail?.acceptGroup, 'log');
  assert.equal(missingWallDetail?.actual, 'air');
  assert.equal(missingWallDetail?.actualCn, '空气');
  assert.equal(rep.wrongBlocks.length, 1);
  assert.equal(rep.wrongBlocks[0].expected, 'crafting_table');
  assert.equal(rep.wrongBlocks[0].acceptGroup, 'exact');
  assert.equal(rep.wrongBlocks[0].actual, 'dirt');
  assert.equal(rep.wrongBlocks[0].actualCn, '泥土');
  assert.ok(typeof rep.wrongBlocks[0].expectedCn === 'string' && rep.wrongBlocks[0].expectedCn.length > 0);
  // 未加载块定位
  worldBlocks.delete('9,64,0');
  const repUnloaded = verifyBlueprintIntegrity(makeTerrainBot(worldBlocks), val.spec);
  assert.equal(repUnloaded.unloadedCoords.length, 1);
  assert.deepEqual(repUnloaded.unloadedCoords[0], { x: 9, y: 64, z: 0 });
});

await test('15. inspectBlueprintInterior 闭合室内净空与多余物排查（与 verify 分离、识别安眠土块/额外家具/斜坡地基/无玻璃窗洞/非屋顶结构）', async () => {
  // 15a. 5x5 带床/工作台/火把平顶小屋：verify 完好 intact，inspect_interior 精准检出室内遗留土块、草丛与额外箱子
  const cabinBlocks = [];
  for (let x = -2; x <= 2; x++) {
    for (let z = -2; z <= 2; z++) {
      const isEdge = Math.abs(x) === 2 || Math.abs(z) === 2;
      // 斜坡地基围裙 y=62 仅围外圈，内部 y=62 填着天然泥土（位于 floor y=63 之下，不得误报）
      if (isEdge) {
        cabinBlocks.push({ x, y: 62, z, role: 'foundation', itemName: 'cobblestone' });
      }
      cabinBlocks.push({ x, y: 63, z, role: 'floor', itemName: 'birch_planks' });
      if (isEdge) {
        if (x === 0 && z === 2) {
          cabinBlocks.push({ x, y: 64, z, role: 'door', itemName: 'birch_door', facing: 'south' });
          cabinBlocks.push({ x, y: 66, z, role: 'wall', itemName: 'birch_planks' });
        } else {
          for (let y = 64; y <= 66; y++) {
            cabinBlocks.push({ x, y, z, role: 'wall', itemName: 'birch_planks' });
          }
        }
      }
      cabinBlocks.push({ x, y: 67, z, role: 'roof', itemName: 'birch_planks' });
    }
  }
  cabinBlocks.push({ x: -1, y: 64, z: -1, role: 'furnishing', itemName: 'white_bed' });
  cabinBlocks.push({ x: 1, y: 64, z: -1, role: 'furnishing', itemName: 'crafting_table' });
  cabinBlocks.push({ x: 1, y: 65, z: 1, role: 'torch', itemName: 'wall_torch' });

  const cabinVal = validateBlueprintDraft({
    id: 'birch_cabin_inspect',
    worldKey: 'w-inspect',
    label: '白桦小屋',
    origin: { x: 0, y: 63, z: 0 },
    blocks: cabinBlocks,
    reservedAir: [
      { x: 0, y: 64, z: 2, reason: 'doorway' },
      { x: 0, y: 64, z: 1, reason: 'interior' },
    ],
  });
  assert.equal(cabinVal.ok, true, `cabinVal 须合法: ${JSON.stringify(cabinVal)}`);

  const wMap = new Map();
  for (let x = -3; x <= 3; x++) {
    for (let y = 62; y <= 68; y++) {
      for (let z = -3; z <= 3; z++) {
        wMap.set(`${x},${y},${z}`, makeBlock('air', x, y, z));
      }
    }
  }
  // 先在地基 y=62 内部填满自然泥土（地板之下，不得误报）
  for (let x = -1; x <= 1; x++) {
    for (let z = -1; z <= 1; z++) {
      wMap.set(`${x},62,${z}`, makeBlock('dirt', x, 62, z));
    }
  }
  for (const b of cabinVal.spec.blocks) {
    wMap.set(`${b.x},${b.y},${b.z}`, makeBlock(b.itemName, b.x, b.y, b.z));
  }
  // 门上半格 + 床第二格（紧邻 white_bed (-1,64,-1)）
  wMap.set('0,65,2', makeBlock('birch_door', 0, 65, 2));
  wMap.set('0,64,-1', makeBlock('white_bed', 0, 64, -1));
  // 屋外墙边泥土（y=64 x=-3 z=0）不得误报为室内杂物
  wMap.set('-3,64,0', makeBlock('dirt', -3, 64, 0));

  // 在室内放置 3 块安眠土块（避开自动生成的 reservedAir）+ 1 丛杂草 + 1 个额外未登记箱子
  wMap.set('-1,64,1', makeBlock('dirt', -1, 64, 1));
  wMap.set('-1,65,0', makeBlock('dirt', -1, 65, 0));
  wMap.set('1,64,0', makeBlock('dirt', 1, 64, 0));
  wMap.set('0,64,0', makeBlock('short_grass', 0, 64, 0));
  wMap.set('1,64,1', makeBlock('chest', 1, 64, 1));

  // 原 verifyBlueprintIntegrity 仍判定为 intact（只查蓝图登记方块与 reservedAir）
  const vRep = verifyBlueprintIntegrity(makeTerrainBot(wMap), cabinVal.spec);
  assert.equal(vRep.summary.state, 'intact', '未污染 reservedAir 时 verify 仍应维持 intact');

  // 新 inspectBlueprintInterior 必须精准识别室内杂物与额外家具，不误报床第二格/工作台/火把/地板下泥土/屋外泥土
  const iRep = inspectBlueprintInterior(makeTerrainBot(wMap), cabinVal.spec);
  assert.equal(iRep.checkScope, 'enclosed_interior_clearance');
  assert.equal(iRep.hasInterior, true);
  assert.equal(iRep.summary.method, 'shell_flood_fill');
  assert.equal(iRep.summary.state, 'cluttered');
  assert.equal(iRep.summary.clutterCount, 3);
  assert.equal(iRep.summary.naturalCount, 1);
  assert.equal(iRep.summary.obstructionCount, 4);
  assert.equal(iRep.summary.extraFurnishingCount, 1);
  assert.equal(iRep.clutterByBlock.dirt?.count, 3);
  assert.equal(iRep.clutterByBlock.dirt?.labelCn, '泥土');
  assert.equal(iRep.extraFurnishings[0]?.blockName, 'chest');
  assert.equal(iRep.extraFurnishings[0]?.clearable, false);
  assert.equal(iRep.clutterBlocks.some((c) => c.x === -1 && c.y === 65 && c.z === 0 && c.heightLayer === 'head_level'), true);
  assert.equal(iRep.clutterBlocks.some((c) => c.x === -3), false, '屋外方块不得误入室内杂物');
  assert.equal(iRep.clutterBlocks.some((c) => c.y === 62), false, '地板之下地基内填土不得误入室内杂物');
  assert.equal(iRep.extraFurnishings.some((f) => f.x === 0 && f.y === 64 && f.z === -1), false, '蓝图床铺第二格不得重复算作额外家具');
  assert.equal(iRep.summaryCn.includes('泥土') && iRep.summaryCn.includes('(-1,64,1:泥土)'), true);

  // 清理多余杂物（保留额外箱子）-> state 变为 clear 但仍列出 extraFurnishings
  wMap.set('-1,64,1', makeBlock('air', -1, 64, 1));
  wMap.set('-1,65,0', makeBlock('air', -1, 65, 0));
  wMap.set('1,64,0', makeBlock('air', 1, 64, 0));
  wMap.set('0,64,0', makeBlock('air', 0, 64, 0));
  const clearRep = inspectBlueprintInterior(makeTerrainBot(wMap), cabinVal.spec);
  assert.equal(clearRep.summary.state, 'clear');
  assert.equal(clearRep.summary.obstructionCount, 0);
  assert.equal(clearRep.summary.extraFurnishingCount, 1);
  assert.equal(clearRep.summaryCn.includes('净空良好') && clearRep.summaryCn.includes('箱子'), true);

  // 未加载室内区块 -> 反透视返回 unloaded
  const partialMap = new Map(wMap);
  partialMap.delete('0,64,0');
  const unloadedInteriorRep = inspectBlueprintInterior(makeTerrainBot(partialMap), cabinVal.spec);
  assert.equal(unloadedInteriorRep.summary.state, 'unloaded');
  assert.equal(unloadedInteriorRep.unloadedCoords.length >= 1, true);

  // 15b. 未封玻璃窗洞 + 挑檐坡屋顶（触发 Pass 2 column_roof_projection）：室内泥土检出，挑檐下屋外泥土不误报
  const openWinBlocks = cabinBlocks.filter((b) => !(b.x === -2 && b.y === 65 && b.z === 0));
  // 加上北侧屋外 y=67 的屋檐挑出块（x=-3..3, z=-3）
  for (let ex = -3; ex <= 3; ex++) {
    openWinBlocks.push({ x: ex, y: 67, z: -3, role: 'roof', itemName: 'birch_stairs' });
  }
  const openWinVal = validateBlueprintDraft({
    id: 'birch_open_win',
    worldKey: 'w-inspect',
    blocks: openWinBlocks,
  });
  assert.equal(openWinVal.ok, true);
  wMap.set('0,64,0', makeBlock('cobblestone', 0, 64, 0));
  wMap.set('0,64,-3', makeBlock('dirt', 0, 64, -3)); // 屋檐下但墙外
  const pass2Rep = inspectBlueprintInterior(makeTerrainBot(wMap), openWinVal.spec);
  assert.equal(pass2Rep.hasInterior, true);
  assert.equal(pass2Rep.summary.method, 'column_roof_projection');
  assert.equal(pass2Rep.summary.state, 'cluttered');
  assert.equal(pass2Rep.clutterBlocks.some((c) => c.x === 0 && c.y === 64 && c.z === 0 && c.blockName === 'cobblestone'), true);
  assert.equal(pass2Rep.clutterBlocks.some((c) => c.z === -3), false, '挑檐下方墙外空地不得误报为室内');

  // 15c. 非屋顶闭合蓝图（如农田/露天平台）-> not_applicable
  const padVal = validateBlueprintDraft({
    id: 'open_pad_inspect',
    worldKey: 'w-inspect',
    blocks: [
      { x: 0, y: 64, z: 0, role: 'floor', itemName: 'cobblestone' },
      { x: 1, y: 64, z: 0, role: 'floor', itemName: 'cobblestone' },
    ],
  });
  assert.equal(padVal.ok, true);
  const naRep = inspectBlueprintInterior(makeTerrainBot(wMap), padVal.spec);
  assert.equal(naRep.hasInterior, false);
  assert.equal(naRep.reason, 'no_enclosed_interior');
  assert.equal(naRep.summary.state, 'not_applicable');
});

await test('16. 旱地农田降级 warning、水池防漏/塌坑 missingSupport、dedupAir 优先序、door_approach 防堵门与重叠提示', async () => {
  // 16a. 无附近水流与水源的旱地 -> ok: true + warning；附近有流动水假冒水源 -> 仍硬报错
  const dryFarmBlocks = [];
  for (let x = 0; x < 3; x++) {
    for (let z = 0; z < 3; z++) {
      dryFarmBlocks.push({ x, y: 64, z, role: 'farmland', itemName: 'farmland' });
    }
  }
  const dryWorld = new Map();
  for (let x = -2; x <= 4; x++) {
    for (let z = -2; z <= 4; z++) {
      dryWorld.set(`${x},63,${z}`, makeBlock('dirt', x, 63, z));
      dryWorld.set(`${x},64,${z}`, makeBlock('dirt', x, 64, z));
      dryWorld.set(`${x},65,${z}`, makeBlock('air', x, 65, z));
    }
  }
  const dryVal = validateBlueprintDraft({
    id: 'dry_farm_warn',
    worldKey: 'w-16',
    blocks: dryFarmBlocks,
    bot: makeTerrainBot(dryWorld),
  });
  assert.equal(dryVal.ok, true, `纯旱地农田应放行并给警告: ${JSON.stringify(dryVal)}`);
  assert.equal(dryVal.warnings.some((w) => w.includes('干耕地') || w.includes('暂无静态真水源')), true);

  dryWorld.set('4,64,1', makeBlock('flowing_water', 4, 64, 1, { boundingBox: 'empty', metadata: 2 }));
  const flowingNearDry = validateBlueprintDraft({
    id: 'dry_farm_flow_warn',
    worldKey: 'w-16',
    blocks: dryFarmBlocks,
    bot: makeTerrainBot(dryWorld),
  });
  assert.equal(flowingNearDry.ok, true);
  assert.equal(flowingNearDry.warnings.some((w) => w.includes('流动水')), true);

  // 16b. 水池缺底/缺壁拦停 + home_wheat_plot 2 格苦力怕弹坑 + 门前水漏失 verifyBlueprintIntegrity missingSupport
  const leakyWaterVal = validateBlueprintDraft({
    id: 'leaky_water',
    worldKey: 'w-16',
    blocks: [
      { x: 0, y: 64, z: 0, role: 'farmland', itemName: 'farmland' },
      { x: 1, y: 64, z: 0, role: 'water', itemName: 'water' },
    ],
    bot: makeTerrainBot(new Map([
      ['0,63,0', makeBlock('dirt', 0, 63, 0)],
      ['1,63,0', makeBlock('air', 1, 63, 0)],
      ['2,64,0', makeBlock('air', 2, 64, 0)],
      ['1,64,1', makeBlock('dirt', 1, 64, 1)],
      ['1,64,-1', makeBlock('dirt', 1, 64, -1)],
    ])),
  });
  assert.equal(leakyWaterVal.ok, false);
  assert.equal(leakyWaterVal.errors.some((e) => e.includes('盆底') || e.includes('四壁') || e.includes('围壁')), true);

  const craterBlocks = [];
  for (let x = -1; x <= 1; x++) {
    for (let z = -1; z <= 1; z++) {
      craterBlocks.push({ x, y: 72, z, role: 'farmland', itemName: 'farmland' });
    }
  }
  for (let x = -2; x <= 2; x++) {
    for (let z = -2; z <= 2; z++) {
      if (Math.abs(x) !== 2 && Math.abs(z) !== 2) continue;
      if (x === 0 && z === 2) {
        craterBlocks.push({ x, y: 73, z, role: 'fence_gate', itemName: 'oak_fence_gate', facing: 'south' });
      } else {
        craterBlocks.push({ x, y: 73, z, role: 'fence', itemName: 'oak_fence' });
      }
    }
  }
  craterBlocks.push({ x: 0, y: 72, z: 3, role: 'water', itemName: 'water' });

  const solidFarmWorld = new Map();
  for (let x = -3; x <= 3; x++) {
    for (let z = -3; z <= 4; z++) {
      solidFarmWorld.set(`${x},69,${z}`, makeBlock('dirt', x, 69, z));
      solidFarmWorld.set(`${x},70,${z}`, makeBlock('dirt', x, 70, z));
      solidFarmWorld.set(`${x},71,${z}`, makeBlock('dirt', x, 71, z));
      solidFarmWorld.set(`${x},72,${z}`, makeBlock('dirt', x, 72, z));
      solidFarmWorld.set(`${x},73,${z}`, makeBlock('air', x, 73, z));
      solidFarmWorld.set(`${x},74,${z}`, makeBlock('air', x, 74, z));
    }
  }
  const farmCraterVal = validateBlueprintDraft({
    id: 'home_wheat_crater',
    worldKey: 'w-16',
    blocks: craterBlocks,
    reservedAir: [
      { x: 0, y: 73, z: 0, reason: 'terrain_clear' }, // 16c: 故意排在前面测试 dedupAir 保留 farmland_above
    ],
    bot: makeTerrainBot(solidFarmWorld),
    inventoryCounts: new Map([['water_bucket', 1], ['wooden_hoe', 1], ['oak_fence', 20], ['oak_fence_gate', 1]]),
  });
  assert.equal(farmCraterVal.ok, true, `farmCraterVal 须合法: ${JSON.stringify(farmCraterVal)}`);
  // 16c: farmland_above 优先级高于 terrain_clear 与 fence_gate 的 door_approach
  const r00 = farmCraterVal.spec.reservedAir.find((a) => a.x === 0 && a.y === 73 && a.z === 0);
  const r01 = farmCraterVal.spec.reservedAir.find((a) => a.x === 0 && a.y === 73 && a.z === 1);
  assert.equal(r00?.reason, 'farmland_above');
  assert.equal(r01?.reason, 'farmland_above');
  assert.equal(farmCraterVal.spec.reservedAir.some((a) => a.x === 0 && a.y === 73 && a.z === 3 && a.reason === 'door_approach'), true);

  // 实景已经把所有蓝图方块摆完，但种上小麦 + 中心底部 2 格苦力怕弹坑 + 南门下缺失水池北壁 (0,72,2) 为空气
  for (const b of farmCraterVal.spec.blocks) {
    solidFarmWorld.set(`${b.x},${b.y},${b.z}`, makeBlock(b.itemName, b.x, b.y, b.z));
  }
  solidFarmWorld.set('0,73,0', makeBlock('wheat', 0, 73, 0));
  solidFarmWorld.set('0,73,1', makeBlock('wheat', 0, 73, 1));
  solidFarmWorld.set('0,71,0', makeBlock('air', 0, 71, 0));
  solidFarmWorld.set('0,70,0', makeBlock('air', 0, 70, 0));
  solidFarmWorld.set('0,72,2', makeBlock('air', 0, 72, 2));
  const craterRep = verifyBlueprintIntegrity(makeTerrainBot(solidFarmWorld), farmCraterVal.spec);
  assert.equal(craterRep.blockedAir.length, 0, '长出小麦的 farmland_above/gate 内侧不得误报 blockedAir');
  assert.notEqual(craterRep.summary.state, 'intact', '悬空弹坑或水池缺壁时绝不得判 intact');
  assert.equal(craterRep.missingSupport.some((m) => m.x === 0 && m.y === 71 && m.z === 0 && m.reason === 'ground_support'), true);
  assert.equal(craterRep.missingSupport.some((m) => m.x === 0 && m.y === 70 && m.z === 0 && m.reason === 'ground_support'), true);
  assert.equal(craterRep.missingSupport.some((m) => m.x === 0 && m.y === 72 && m.z === 2 && m.reason === 'water_basin_wall'), true);

  // 16d. 缺省 role 家具推断 + 1:1 复现 home_cottage 门前头部 (z=-3, y=75) 堵门检测与几何闭合室内巡检
  const cottageBlocks = [];
  for (let x = -2; x <= 2; x++) {
    for (let z = -2; z <= 2; z++) {
      cottageBlocks.push({ x, y: 73, z, itemName: 'oak_planks' }); // 故意省略 role
      const isEdge = Math.abs(x) === 2 || Math.abs(z) === 2;
      if (isEdge) {
        if (x === 0 && z === -2) {
          cottageBlocks.push({ x, y: 74, z, itemName: 'oak_door', facing: 'north' });
          cottageBlocks.push({ x, y: 76, z, itemName: 'oak_planks' });
        } else {
          for (let y = 74; y <= 76; y++) cottageBlocks.push({ x, y, z, itemName: 'oak_planks' });
        }
      }
      cottageBlocks.push({ x, y: 77, z, itemName: 'oak_planks' }); // 故意省略 roof role
    }
  }
  cottageBlocks.push({ x: 0, y: 74, z: 1, itemName: 'white_bed', facing: 'west' });
  cottageBlocks.push({ x: 1, y: 74, z: 1, itemName: 'crafting_table' });
  cottageBlocks.push({ x: 1, y: 74, z: 0, itemName: 'furnace' });
  cottageBlocks.push({ x: 1, y: 74, z: -1, itemName: 'chest' });

  const cwMap = new Map();
  for (let x = -3; x <= 3; x++) {
    for (let z = -3; z <= 3; z++) {
      cwMap.set(`${x},72,${z}`, makeBlock('dirt', x, 72, z));
      for (let y = 73; y <= 78; y++) cwMap.set(`${x},${y},${z}`, makeBlock('air', x, y, z));
    }
  }
  const cottageVal = validateBlueprintDraft({
    id: 'home_cottage_repro',
    worldKey: 'w-16',
    blocks: cottageBlocks,
    bot: makeTerrainBot(cwMap),
  });
  assert.equal(cottageVal.ok, true, `cottageVal 须合法: ${JSON.stringify(cottageVal)}`);
  for (const name of ['white_bed', 'crafting_table', 'furnace', 'chest']) {
    assert.equal(cottageVal.spec.blocks.find((b) => b.itemName === name)?.role, 'furnishing');
  }
  assert.ok(cottageVal.spec.interiorCenter, '省略 roof role 时仍应由几何顶盖推导出 interiorCenter');
  assert.equal(cottageVal.spec.reservedAir.some((a) => a.x === 0 && a.y === 75 && a.z === -3 && a.reason === 'door_approach'), true);

  // 模拟未含 door_approach、床/屋顶标成 wall 的旧版历史蓝图
  const legacyCottage = {
    ...cottageVal.spec,
    blocks: cottageVal.spec.blocks.map((b) => (b.role === 'furnishing' ? { ...b, role: 'wall' } : b)),
    reservedAir: cottageVal.spec.reservedAir.filter((a) => a.reason !== 'door_approach'),
  };
  for (const b of legacyCottage.blocks) cwMap.set(`${b.x},${b.y},${b.z}`, makeBlock(b.itemName, b.x, b.y, b.z));
  cwMap.set('0,75,-2', makeBlock('oak_door', 0, 75, -2));
  cwMap.set('-1,74,1', makeBlock('white_bed', -1, 74, 1)); // 床头第二格
  cwMap.set('0,75,-3', makeBlock('oak_planks', 0, 75, -3)); // 1:1 挑檐木板堵正门头格
  const blockedDoorRep = verifyBlueprintIntegrity(makeTerrainBot(cwMap), legacyCottage);
  assert.equal(blockedDoorRep.blockedAir.some((a) => a.x === 0 && a.y === 75 && a.z === -3), true, '旧蓝图也能查出正门头格堵门木板');
  assert.equal(blockedDoorRep.blockedAir.some((a) => a.x === -1 && a.y === 74 && a.z === 1), false, '旧蓝图床头格应豁免');
  const legacyInt = inspectBlueprintInterior(makeTerrainBot(cwMap), legacyCottage);
  assert.equal(legacyInt.hasInterior, true, '省略 roof role 的封闭小屋 inspect_interior 不得报 no_enclosed_interior');

  // 16e. BlueprintStore.save 重叠蓝图冲突提醒（且忽略 demolished 旧图）
  const dir16 = await mkdtemp(join(tmpdir(), 'wisp-bp-overlap-'));
  try {
    const store16 = new BlueprintStore({ storageDir: dir16 });
    const mkBox = (id, minX, maxX) =>
      validateBlueprintDraft({
        id,
        worldKey: 'w-16',
        blocks: [
          { x: minX, y: 64, z: 0, role: 'floor', itemName: 'oak_planks' },
          { x: maxX, y: 64, z: 0, role: 'floor', itemName: 'oak_planks' },
        ],
      }).spec;
    const sA = await store16.save('e1', mkBox('bp_a', 0, 4));
    assert.equal(sA.ok, true);
    assert.equal(sA.overlappingBlueprints, undefined);
    const sB = await store16.save('e1', mkBox('bp_b', 2, 6));
    assert.equal(sB.ok, true);
    assert.equal(sB.overlappingBlueprints?.some((o) => o.id === 'bp_a'), true);
    await store16.updateIntegrity(
      'e1',
      'bp_a',
      'w-16',
      {
        checkedAt: new Date().toISOString(),
        state: 'demolished',
        totalBlocks: 2,
        checkedBlocks: 2,
        unloadedBlocks: 0,
        intactCount: 0,
        missingCount: 2,
        missingAirCount: 2,
        wrongCount: 0,
        blockedAirCount: 0,
        integrityRatio: 0,
      },
      'demolished',
      false,
    );
    const sC = await store16.save('e1', mkBox('bp_c', 0, 1));
    assert.equal(sC.ok, true);
    assert.equal(sC.overlappingBlueprints, undefined, '已 demolished 蓝图不得继续触发重叠提醒');
  } finally {
    await rm(dir16, { recursive: true, force: true });
  }
});

await test('17. B1 支撑校验：双层门洞/二楼悬挑阳台/桥面不误报 missingSupport，真悬空地基与桥墩坑洞仍报错', async () => {
  // 17a. 两层小屋 + 外挑 2 格二楼阳台：一层大门上方门楣、二楼地板与悬挑阳台不得误报 missingSupport
  const blocks = [];
  for (let x = -2; x <= 2; x++) {
    for (let z = -2; z <= 2; z++) {
      blocks.push({ x, y: 73, z, role: 'floor', itemName: 'oak_planks' });
      const isEdge = Math.abs(x) === 2 || Math.abs(z) === 2;
      if (isEdge) {
        if (x === 0 && z === -2) {
          blocks.push({ x, y: 74, z, role: 'door', itemName: 'oak_door', facing: 'north' });
          blocks.push({ x, y: 76, z, role: 'wall', itemName: 'oak_planks' });
        } else {
          for (let y = 74; y <= 76; y++) {
            blocks.push({ x, y, z, role: 'wall', itemName: 'oak_planks' });
          }
        }
      }
      blocks.push({ x, y: 77, z, role: 'floor', itemName: 'oak_planks' }); // 二楼地板
      if (isEdge) {
        for (let y = 78; y <= 80; y++) {
          blocks.push({ x, y, z, role: 'wall', itemName: 'oak_planks' });
        }
      }
      blocks.push({ x, y: 81, z, role: 'roof', itemName: 'oak_planks' });
    }
  }
  // 二楼南侧向外悬挑 2 格阳台的 floor (z = 3, 4)，其下方 y=76,75,74 全为空中
  for (let x = -1; x <= 1; x++) {
    for (let z = 3; z <= 4; z++) {
      blocks.push({ x, y: 77, z, role: 'floor', itemName: 'oak_planks' });
    }
  }

  const world = new Map();
  for (let x = -4; x <= 4; x++) {
    for (let z = -4; z <= 6; z++) {
      world.set(`${x},72,${z}`, makeBlock('dirt', x, 72, z));
      for (let y = 73; y <= 82; y++) {
        world.set(`${x},${y},${z}`, makeBlock('air', x, y, z));
      }
    }
  }

  const val = validateBlueprintDraft({
    id: 'two_story_balcony',
    worldKey: 'w-17',
    blocks,
    bot: makeTerrainBot(world),
  });
  assert.equal(val.ok, true, `two_story_balcony validate failed: ${JSON.stringify(val)}`);

  // 只放基础方块，门尚未放置（门上半格 (0,75,-2) 还是空气）时校验
  for (const b of val.spec.blocks) {
    world.set(`${b.x},${b.y},${b.z}`, makeBlock(b.itemName, b.x, b.y, b.z));
  }
  const repIntact = verifyBlueprintIntegrity(makeTerrainBot(world), val.spec);
  assert.equal(
    repIntact.missingSupport.length,
    0,
    `正常双层门洞/二楼地板/二楼阳台不应误报 missingSupport: ${JSON.stringify(repIntact.missingSupport)}`,
  );
  assert.equal(repIntact.summary.state, 'intact');

  // 即使大门尚未安装，也不应把门上半格 (0,75,-2) 算作门楣的 missingSupport
  world.set('0,74,-2', makeBlock('air', 0, 74, -2));
  const repNoDoor = verifyBlueprintIntegrity(makeTerrainBot(world), val.spec);
  assert.equal(
    repNoDoor.missingSupport.some((m) => m.x === 0 && m.y === 75 && m.z === -2),
    false,
    `门上半格 reservedAir 不得误报为 missingSupport: ${JSON.stringify(repNoDoor.missingSupport)}`,
  );

  // 17b. 桥梁：两端桥墩 y=63..65 + 跨水桥面 y=66
  const bridgeBlocks = [];
  for (let y = 63; y <= 65; y++) {
    bridgeBlocks.push({ x: 0, y, z: 0, role: y === 63 ? 'foundation' : 'wall', itemName: 'cobblestone' });
    bridgeBlocks.push({ x: 6, y, z: 0, role: y === 63 ? 'foundation' : 'wall', itemName: 'cobblestone' });
  }
  for (let x = 0; x <= 6; x++) {
    bridgeBlocks.push({ x, y: 66, z: 0, role: 'floor', itemName: 'oak_planks' });
  }
  const bWorld = new Map();
  for (let x = -1; x <= 7; x++) {
    for (let z = -1; z <= 1; z++) {
      bWorld.set(`${x},62,${z}`, makeBlock('stone', x, 62, z));
      for (let y = 63; y <= 67; y++) {
        bWorld.set(`${x},${y},${z}`, makeBlock('air', x, y, z));
      }
    }
  }
  const bVal = validateBlueprintDraft({ id: 'bridge_17', worldKey: 'w-17', blocks: bridgeBlocks, bot: makeTerrainBot(bWorld) });
  assert.equal(bVal.ok, true, `bridge validate failed: ${JSON.stringify(bVal)}`);
  for (const b of bVal.spec.blocks) bWorld.set(`${b.x},${b.y},${b.z}`, makeBlock(b.itemName, b.x, b.y, b.z));
  const bRepOk = verifyBlueprintIntegrity(makeTerrainBot(bWorld), bVal.spec);
  assert.equal(bRepOk.missingSupport.length, 0, `完整桥面不应误报 missingSupport: ${JSON.stringify(bRepOk.missingSupport)}`);
  assert.equal(bRepOk.summary.state, 'intact');

  // 桥墩底部出现 1 格弹坑 -> 必须拦截
  bWorld.set('0,62,0', makeBlock('air', 0, 62, 0));
  const bRepCrater = verifyBlueprintIntegrity(makeTerrainBot(bWorld), bVal.spec);
  assert.equal(bRepCrater.missingSupport.some((m) => m.x === 0 && m.y === 62 && m.z === 0), true, '桥墩地基悬空仍须报错');
  assert.notEqual(bRepCrater.summary.state, 'intact');

  // 17c. 同列隔空悬置的孤立二层方块 / 悬空门 / 门前悬挑门廊不得因 colMinY 漏报，门上 door_approach 净空处不误报
  const floatWorld = new Map();
  for (let x = -2; x <= 4; x++) {
    for (let z = -4; z <= 2; z++) {
      floatWorld.set(`${x},72,${z}`, makeBlock('dirt', x, 72, z));
      for (let y = 73; y <= 78; y++) {
        floatWorld.set(`${x},${y},${z}`, makeBlock('air', x, y, z));
      }
    }
  }
  const floatBlocks = [
    // 一层底板（没有周边墙柱）
    { x: 0, y: 73, z: 0, role: 'floor', itemName: 'oak_planks' },
    { x: 1, y: 73, z: 0, role: 'floor', itemName: 'oak_planks' },
    // 与一层隔着 y=74,75 两格空气、且未横向连通任何柱/墙的孤立悬空二层地板与悬空地基
    { x: 0, y: 76, z: 0, role: 'floor', itemName: 'oak_planks' },
    { x: 1, y: 76, z: 0, role: 'foundation', itemName: 'cobblestone' },
  ];
  const fSpec = {
    ...val.spec,
    id: 'floating_17c',
    blocks: floatBlocks.map((b) => ({ ...b })),
    reservedAir: [],
  };
  for (const b of fSpec.blocks) {
    floatWorld.set(`${b.x},${b.y},${b.z}`, makeBlock(b.itemName, b.x, b.y, b.z));
  }
  const fRep = verifyBlueprintIntegrity(makeTerrainBot(floatWorld), fSpec);
  assert.equal(
    fRep.missingSupport.some((m) => m.x === 0 && m.y === 75 && m.z === 0),
    true,
    '同列隔空且无立柱连接的孤立悬空 floor 必须报 missingSupport',
  );
  assert.equal(
    fRep.missingSupport.some((m) => m.x === 1 && m.y === 75 && m.z === 0),
    true,
    '同列隔空的悬空 foundation 必须报 missingSupport',
  );
  assert.notEqual(fRep.summary.state, 'intact');

  // 17d. 门洞直接处于外露无底层地板处（门下方 y=73 仅靠自然地面，上方 (0,76,-3) 无下层蓝图块但下方是 doorUpperKeys (0,75,-2)）：验证 doorUpperKeys / reservedAir 断路路径
  const bareDoorSpec = {
    ...val.spec,
    id: 'bare_door_17d',
    blocks: [
      { x: -1, y: 74, z: -2, role: 'wall', itemName: 'oak_planks' },
      { x: 1, y: 74, z: -2, role: 'wall', itemName: 'oak_planks' },
      { x: -1, y: 75, z: -2, role: 'wall', itemName: 'oak_planks' },
      { x: 1, y: 75, z: -2, role: 'wall', itemName: 'oak_planks' },
      { x: -1, y: 76, z: -2, role: 'wall', itemName: 'oak_planks' },
      { x: 0, y: 76, z: -2, role: 'wall', itemName: 'oak_planks' },
      { x: 1, y: 76, z: -2, role: 'wall', itemName: 'oak_planks' },
      { x: 0, y: 74, z: -2, role: 'door', itemName: 'oak_door', facing: 'north' },
    ],
    reservedAir: [{ x: 0, y: 75, z: -2, reason: 'doorway' }],
  };
  const dWorld = new Map();
  for (let x = -2; x <= 2; x++) {
    for (let z = -3; z <= -1; z++) {
      dWorld.set(`${x},73,${z}`, makeBlock('dirt', x, 73, z));
      for (let y = 74; y <= 77; y++) dWorld.set(`${x},${y},${z}`, makeBlock('air', x, y, z));
    }
  }
  for (const b of bareDoorSpec.blocks) {
    if (b.role !== 'door') dWorld.set(`${b.x},${b.y},${b.z}`, makeBlock(b.itemName, b.x, b.y, b.z));
  }
  const bareDoorRep = verifyBlueprintIntegrity(makeTerrainBot(dWorld), bareDoorSpec);
  assert.equal(
    bareDoorRep.missingSupport.some((m) => m.x === 0 && m.y === 75 && m.z === -2),
    false,
    `无底层 floor 时的门洞上半格 (0,75,-2) 仍须由 doorUpperKeys/reservedAir 放行: ${JSON.stringify(bareDoorRep.missingSupport)}`,
  );
});

// -------------------------------------------------------------------------
// 18. Wave 3: MC 1.21.1 全向方块朝向控制、1-tick 同步、床第二格与 actualProperties
// -------------------------------------------------------------------------
await test('18. Wave 3: placeBlock 1-tick同步 + 全向分类(6向/漏斗/铁砧/拉杆/原木/灯笼/床占空) + actualProperties', async () => {
  const ctx = { checkAlive: () => ({ ok: true }), remainingMs: 5000, signal: new AbortController().signal };

  // 18a. 验证 look -> waitForTicks(1) -> _placeBlockWithOptions 严格时序与 actualProperties 回传
  {
    const blocks = new Map();
    blocks.set('0,63,0', makeBlock('cobblestone', 0, 63, 0));
    blocks.set('0,64,0', makeBlock('air', 0, 64, 0));
    const events = [];
    const bot = {
      entity: { position: { x: 2.5, y: 64, z: 2.5 } },
      heldItem: { name: 'furnace', count: 1 },
      blockAt: (p) => blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? null,
      look: async (yaw, pitch) => {
        events.push(`look:${yaw.toFixed(2)}:${pitch.toFixed(2)}`);
      },
      waitForTicks: async (n) => {
        events.push(`wait:${n}`);
      },
      _placeBlockWithOptions: async (ref, face, opts) => {
        events.push(`place:${opts.forceLook}`);
        const tx = ref.position.x + face.x;
        const ty = ref.position.y + face.y;
        const tz = ref.position.z + face.z;
        blocks.set(`${tx},${ty},${tz}`, makeBlock('furnace', tx, ty, tz, { props: { facing: 'south', lit: false } }));
      },
      placeBlock: async () => {
        throw new Error('should not call plain placeBlock');
      },
    };
    const r = await placeBlock(bot)({ placePos: { x: 0, y: 64, z: 0 }, facing: 'south' }, ctx);
    assert.equal(r.outcome, 'success');
    assert.equal(events.length, 3);
    assert.ok(events[0].startsWith('look:'));
    assert.equal(events[1], 'wait:1', `必须先 waitForTicks(1) 再发放置包: ${events.join(' -> ')}`);
    assert.equal(events[2], 'place:ignore');
    assert.deepEqual(r.output.actualProperties, { facing: 'south' });
  }

  // 18b. 全类目朝向矩阵测试
  {
    const blocks = new Map();
    for (let x = -4; x <= 10; x += 1) {
      for (let z = -4; z <= 4; z += 1) {
        blocks.set(`${x},63,${z}`, makeBlock('stone', x, 63, z));
        for (let y = 64; y <= 67; y += 1) {
          blocks.set(`${x},${y},${z}`, makeBlock('air', x, y, z));
        }
      }
    }
    const calls = [];
    const bot = {
      entity: { position: { x: 0.5, y: 64, z: 3.5 } },
      heldItem: { name: 'stone', count: 1 },
      blockAt: (p) => blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? null,
      look: async (yaw, pitch) => {
        calls.push({ kind: 'look', yaw, pitch });
      },
      waitForTicks: async () => {},
      _placeBlockWithOptions: async (ref, face, opts) => {
        calls.push({ kind: 'optPlace', refPos: { ...ref.position }, face: { ...face }, opts });
        const tx = ref.position.x + face.x;
        const ty = ref.position.y + face.y;
        const tz = ref.position.z + face.z;
        blocks.set(`${tx},${ty},${tz}`, makeBlock(bot.heldItem.name, tx, ty, tz));
      },
      placeBlock: async (ref, face) => {
        calls.push({ kind: 'plainPlace', refPos: { ...ref.position }, face: { ...face } });
        const tx = ref.position.x + face.x;
        const ty = ref.position.y + face.y;
        const tz = ref.position.z + face.z;
        blocks.set(`${tx},${ty},${tz}`, makeBlock(bot.heldItem.name, tx, ty, tz));
      },
    };
    const lastOf = (k) => [...calls].reverse().find((c) => c.kind === k);

    // 1) repeater front_toward_player ('east' -> look west = +PI/2)
    bot.heldItem = { name: 'repeater', count: 1 };
    assert.equal((await placeBlock(bot)({ placePos: { x: 0, y: 64, z: 0 }, facing: 'east' }, ctx)).outcome, 'success');
    assert.ok(Math.abs(lastOf('look').yaw - Math.PI / 2) < 1e-6);

    // 2) anvil rotated_90 (facing 'north' -> look west = +PI/2 so clockwise=north)
    bot.heldItem = { name: 'anvil', count: 1 };
    assert.equal((await placeBlock(bot)({ placePos: { x: 1, y: 64, z: 0 }, facing: 'north' }, ctx)).outcome, 'success');
    assert.ok(Math.abs(lastOf('look').yaw - Math.PI / 2) < 1e-6);

    // 3) six_way_look barrel ('up' -> pitch -PI/2; 'down' -> pitch +PI/2)
    bot.heldItem = { name: 'barrel', count: 1 };
    assert.equal((await placeBlock(bot)({ placePos: { x: 2, y: 64, z: 0 }, facing: 'up' }, ctx)).outcome, 'success');
    assert.ok(Math.abs(lastOf('look').pitch - (-Math.PI / 2)) < 1e-6);
    assert.equal((await placeBlock(bot)({ placePos: { x: 3, y: 64, z: 0 }, facing: 'down' }, ctx)).outcome, 'success');
    assert.ok(Math.abs(lastOf('look').pitch - Math.PI / 2) < 1e-6);

    // 4) attach_face wall_torch / shulker_box (ref = pos - facingVec)
    blocks.set('4,64,-1', makeBlock('stone', 4, 64, -1));
    bot.heldItem = { name: 'torch', count: 1 };
    assert.equal((await placeBlock(bot)({ placePos: { x: 4, y: 64, z: 0 }, facing: 'south' }, ctx)).outcome, 'success');
    assert.deepEqual(lastOf('plainPlace').refPos, { x: 4, y: 64, z: -1 });
    assert.deepEqual(lastOf('plainPlace').face, { x: 0, y: 0, z: 1 });

    // 5) hopper_into_ref: 'east' picks east chest(6,64,0); 'up' strictly rejected
    bot.entity.position = { x: 4.5, y: 64, z: 2.5 };
    blocks.set('6,64,0', makeBlock('chest', 6, 64, 0));
    bot.heldItem = { name: 'hopper', count: 1 };
    assert.equal((await placeBlock(bot)({ placePos: { x: 5, y: 64, z: 0 }, facing: 'east' }, ctx)).outcome, 'success');
    assert.deepEqual(lastOf('plainPlace').refPos, { x: 6, y: 64, z: 0 });
    assert.deepEqual(lastOf('plainPlace').face, { x: -1, y: 0, z: 0 });
    const hopperUp = await placeBlock(bot)({ placePos: { x: 5, y: 64, z: 1 }, facing: 'up' }, ctx);
    assert.equal(hopperUp.outcome, 'failure');
    assert.ok(String(hopperUp.reason).includes('missing_face_support'));
    bot.entity.position = { x: 0.5, y: 64, z: 3.5 };

    // 6) axis log: 'x' fails when only below exists -> succeeds when east block placed
    bot.heldItem = { name: 'dark_oak_log', count: 1 };
    const xFail = await placeBlock(bot)({ placePos: { x: 2, y: 65, z: 2 }, axis: 'x' }, ctx);
    assert.equal(xFail.outcome, 'failure');
    assert.ok(String(xFail.reason).includes('missing_axis_support'));
    blocks.set('3,65,2', makeBlock('stone', 3, 65, 2));
    assert.equal((await placeBlock(bot)({ placePos: { x: 2, y: 65, z: 2 }, axis: 'x' }, ctx)).outcome, 'success');
    assert.deepEqual(lastOf('plainPlace').refPos, { x: 3, y: 65, z: 2 });

    // 7) lantern half='top' requires ceiling above
    bot.heldItem = { name: 'lantern', count: 1 };
    const lanFail = await placeBlock(bot)({ placePos: { x: 0, y: 65, z: 2 }, half: 'top' }, ctx);
    assert.equal(lanFail.outcome, 'failure');
    assert.ok(String(lanFail.reason).includes('missing_half_support'));
    blocks.set('0,66,2', makeBlock('oak_planks', 0, 66, 2));
    assert.equal((await placeBlock(bot)({ placePos: { x: 0, y: 65, z: 2 }, half: 'top' }, ctx)).outcome, 'success');
    assert.deepEqual(lastOf('optPlace').refPos, { x: 0, y: 66, z: 2 });

    // 8) lever face='ceiling' requires above
    bot.heldItem = { name: 'lever', count: 1 };
    blocks.set('1,66,2', makeBlock('stone', 1, 66, 2));
    assert.equal((await placeBlock(bot)({ placePos: { x: 1, y: 65, z: 2 }, face: 'ceiling', facing: 'west' }, ctx)).outcome, 'success');
    assert.deepEqual(lastOf('optPlace').refPos, { x: 1, y: 66, z: 2 });

    // 9) white_bed 2nd cell (head) blocked by stone -> rejected before placement
    blocks.set('0,64,2', makeBlock('stone', 0, 64, 2));
    bot.heldItem = { name: 'white_bed', count: 1 };
    const bedBlocked = await placeBlock(bot)({ placePos: { x: -1, y: 64, z: 2 }, facing: 'east' }, ctx);
    assert.equal(bedBlocked.outcome, 'failure');
    assert.ok(String(bedBlocked.reason).includes('床头格不是空气'));
  }
});

// -------------------------------------------------------------------------
// 19. Wave 3: 旧蓝图 resolveEffectiveAxis + verify 朝向校验 + 门 lower 不误报 + mc_blueprint includeBlocks
// -------------------------------------------------------------------------
await test('19. Wave 3: resolveEffectiveAxis(birch_cabin模式) + 蓝图朝向校验/门lower豁免 + 静态 lint + schema', async () => {
  // 19a. mc_blueprint schema 接受 includeBlocks
  const tools = createMcTools({
    entityId: 'ent-w3',
    state: 'idle',
    runBehavior: async () => ({ ok: true, id: 'r1' }),
    stopBehavior: async () => ({ ok: true }),
    setMode: async () => ({ ok: true }),
    say: async () => ({ ok: true }),
    observe: async () => ({ ok: true }),
    inspectBlocks: async () => ({ ok: true }),
    inspectInventory: async () => ({ ok: true }),
    listBehaviors: async () => ({ behaviors: [] }),
    replaceBehavior: async () => ({ ok: true }),
    resetBehavior: async () => ({ ok: true }),
    selectBehavior: async () => ({ ok: true }),
    listRoutines: async () => ({ ok: true, routines: [], activeRoutineName: null }),
    manageRoutine: async () => ({ ok: true }),
    handleBlueprintTool: async () => ({ ok: true }),
    handleTacticTool: async () => ({ ok: true }),
    listAppearanceModels: async () => ({ ok: true, models: [] }),
    selectAppearanceModel: async () => ({ ok: true }),
    playYsmEmote: async () => ({ ok: true }),
    hasSelectableAppearanceModels: () => false,
    hasEmoteCatalogConfigured: () => false,
    setEmoteToolMounted: () => {},
  });
  const bpTool = tools.find((t) => t.name === 'mc_blueprint');
  assert.ok(bpTool);
  const compiledBpSchema = compileSchema(bpTool.parameters);
  assert.equal(compiledBpSchema.ok, true);
  assert.deepEqual(
    validateValue(compiledBpSchema, { op: 'get', id: 'birch_cabin', includeBlocks: true }),
    [],
  );

  // 19b. 旧蓝图 birch_cabin 风格缺 axis 的原木：立柱推 'y'，悬空 Z 屋脊推 'z'，多轴交汇留 undefined，显式 axis 绝对优先
  const legacyBlocks = [
    // 四角立柱（缺 axis）
    { x: 0, y: 74, z: 0, role: 'wall', itemName: 'dark_oak_log' },
    { x: 0, y: 75, z: 0, role: 'wall', itemName: 'dark_oak_log' },
    { x: 0, y: 76, z: 0, role: 'wall', itemName: 'dark_oak_log' },
    // 顶部角块接横向梁（多轴交汇 -> undefined）
    { x: 1, y: 76, z: 0, role: 'wall', itemName: 'dark_oak_log' },
    // 屋脊 Z 向横梁（缺 axis -> 全部推为 'z'）
    { x: 2, y: 77, z: -2, role: 'roof', itemName: 'dark_oak_log' },
    { x: 2, y: 77, z: -1, role: 'roof', itemName: 'dark_oak_log' },
    { x: 2, y: 77, z: 0, role: 'roof', itemName: 'dark_oak_log' },
    // 显式标注的保留原样
    { x: 5, y: 74, z: 0, role: 'wall', itemName: 'dark_oak_log', axis: 'x' },
    { x: 5, y: 75, z: 0, role: 'wall', itemName: 'dark_oak_log', axis: 'y' },
  ];
  const mapLegacy = new Map(legacyBlocks.map((b) => [`${b.x},${b.y},${b.z}`, b]));
  assert.equal(resolveEffectiveAxis(legacyBlocks[1], mapLegacy), 'y');
  assert.equal(resolveEffectiveAxis(legacyBlocks[2], mapLegacy), undefined, 'T形角柱交汇不得误判');
  assert.equal(resolveEffectiveAxis(legacyBlocks[4], mapLegacy), 'z');
  assert.equal(resolveEffectiveAxis(legacyBlocks[5], mapLegacy), 'z');
  assert.equal(resolveEffectiveAxis(legacyBlocks[7], mapLegacy), 'x', '显式 axis 绝对优先');

  // 19c. verifyBlueprintIntegrity 朝向校验 + 门 lower 豁免 + chest clearable=false vs log clearable=true + 无 getProperties 跳过
  const draftWorld = new Map();
  for (let x = -2; x <= 6; x += 1) {
    for (let z = -3; z <= 3; z += 1) {
      draftWorld.set(`${x},63,${z}`, makeBlock('stone', x, 63, z));
      for (let y = 64; y <= 68; y += 1) draftWorld.set(`${x},${y},${z}`, makeBlock('air', x, y, z));
    }
  }
  const vDraft = validateBlueprintDraft({
    id: 'orient_house',
    worldKey: 'w-w3',
    blocks: [
      { x: 0, y: 64, z: 0, role: 'wall', itemName: 'dark_oak_log' },
      { x: 0, y: 65, z: 0, role: 'wall', itemName: 'dark_oak_log' },
      { x: 1, y: 65, z: 0, role: 'roof', itemName: 'dark_oak_stairs', facing: 'west', half: 'top' },
      { x: 2, y: 64, z: 0, role: 'door', itemName: 'oak_door', facing: 'south', half: 'bottom' },
      { x: 3, y: 64, z: 0, role: 'furnishing', itemName: 'furnace', facing: 'north' },
      { x: 4, y: 64, z: 0, role: 'furnishing', itemName: 'chest', facing: 'south' },
      // chest 正面朝南被 (4,64,1) 实心方块堵住 -> 必须触发静态 lint warning
      { x: 4, y: 64, z: 1, role: 'wall', itemName: 'oak_planks' },
      { x: 1, y: 65, z: 1, role: 'roof', itemName: 'oak_planks' },
      { x: 1, y: 64, z: 1, role: 'torch', itemName: 'lantern', half: 'top' },
    ],
    bot: makeTerrainBot(draftWorld),
  });
  assert.equal(vDraft.ok, true, `validateBlueprintDraft failed: ${JSON.stringify(vDraft)}`);
  assert.ok(vDraft.warnings.some((w) => w.includes('被蓝图实心块')), `应产生贴墙箱子静态 lint 告警: ${JSON.stringify(vDraft.warnings)}`);

  const migrated = normalizeBlueprintLegacyAxes(vDraft.spec);
  assert.equal(migrated.inferredCount, 2, '应为 2 根立柱原木推断 axis=y');
  assert.equal(migrated.spec.blocks.find((b) => b.x === 0 && b.y === 65)?.axis, 'y');

  // 实景放置：门保持正确 facing='south' 但 props.half='lower' + shape/open 等派生属性；原木、楼梯、灯笼、箱子朝向错
  draftWorld.set('0,64,0', makeBlock('dark_oak_log', 0, 64, 0, { props: { axis: 'y' } }));
  draftWorld.set('0,65,0', makeBlock('dark_oak_log', 0, 65, 0, { props: { axis: 'x' } })); // axis 错!
  draftWorld.set('1,65,0', makeBlock('dark_oak_stairs', 1, 65, 0, { props: { facing: 'east', half: 'bottom', shape: 'outer_left' } })); // facing/half 错, shape 应忽略
  draftWorld.set('2,64,0', makeBlock('oak_door', 2, 64, 0, { props: { facing: 'south', half: 'lower', open: true, hinge: 'right', powered: false } })); // 合法门!
  draftWorld.set('3,64,0', makeBlock('furnace', 3, 64, 0, { props: { facing: 'north' } }));
  draftWorld.set('4,64,0', makeBlock('chest', 4, 64, 0, { props: { facing: 'east', type: 'left' } })); // facing 错但 chest clearable=false!
  draftWorld.set('4,64,1', makeBlock('oak_planks', 4, 64, 1));
  draftWorld.set('1,65,1', makeBlock('oak_planks', 1, 65, 1));
  draftWorld.set('1,64,1', makeBlock('lantern', 1, 64, 1, { props: { hanging: false } })); // hanging 错!

  const vRep = verifyBlueprintIntegrity(makeTerrainBot(draftWorld), vDraft.spec);
  assert.equal(vRep.wrongBlocks.some((w) => w.x === 2 && w.y === 64 && w.z === 0), false, 'door half=lower 绝对不能和 spec.half=bottom 误报');
  const logWrong = vRep.wrongBlocks.find((w) => w.x === 0 && w.y === 65);
  assert.ok(logWrong && logWrong.mismatchKind === 'orientation' && logWrong.clearable === true && logWrong.expectedOrientation === 'axis=y');
  const stairWrong = vRep.wrongBlocks.find((w) => w.x === 1 && w.y === 65);
  assert.ok(stairWrong && stairWrong.mismatchKind === 'orientation' && !stairWrong.expectedOrientation.includes('shape'));
  const chestWrong = vRep.wrongBlocks.find((w) => w.x === 4 && w.y === 64 && w.z === 0);
  assert.ok(chestWrong && chestWrong.mismatchKind === 'orientation' && chestWrong.clearable === false, '错向箱子必须保护不得强拆');
  const lanternWrong = vRep.wrongBlocks.find((w) => w.x === 1 && w.y === 64 && w.z === 1);
  assert.ok(lanternWrong && lanternWrong.mismatchKind === 'orientation');

  // 最小 Mock 无 getProperties 时平滑跳过朝向比对
  const bareMockBot = {
    entity: { position: { x: 0.5, y: 64, z: 2.5 } },
    blockAt: (p) => {
      const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      const blk = draftWorld.get(k);
      if (!blk) return null;
      return { name: blk.name, boundingBox: blk.boundingBox };
    },
  };
  const bareRep = verifyBlueprintIntegrity(bareMockBot, vDraft.spec);
  assert.equal(bareRep.summary.state, 'intact', '无 getProperties() 的极简 Mock 应平滑跳过朝向误报');
});

// -------------------------------------------------------------------------
// 20. Wave 3: build_blueprint 屋脊横梁 1 格临时端头垫块 + 防死循环护栏 + 非蓝图行为透传
// -------------------------------------------------------------------------
await test('20. Wave 3: build_blueprint 横梁临时垫块+防死循环 + place_utility/place_blocks/run_sequence 朝向透传', async () => {
  // 20a. build_blueprint: y=77 孤立 Z 轴屋脊横梁，需临时端头垫块 -> 放第1根 -> 立即挖掉垫块 -> 链式放第2根
  {
    const world = new Map();
    for (let x = 0; x <= 4; x += 1) {
      for (let z = -3; z <= 3; z += 1) {
        world.set(`${x},75,${z}`, makeBlock('stone', x, 75, z));
        world.set(`${x},76,${z}`, makeBlock('oak_planks', x, 76, z));
        world.set(`${x},77,${z}`, makeBlock('air', x, 77, z));
      }
    }
    const spec = {
      id: 'ridge_fix',
      worldKey: 'w-ridge',
      label: '屋脊横梁测试',
      pattern: 'architect',
      origin: { x: 2, y: 77, z: 0 },
      bounds: { min: { x: 2, y: 77, z: 0 }, max: { x: 2, y: 77, z: 1 } },
      blocks: [
        { x: 2, y: 77, z: 0, role: 'roof', itemName: 'dark_oak_log', axis: 'z' },
        { x: 2, y: 77, z: 1, role: 'roof', itemName: 'dark_oak_log', axis: 'z' },
      ],
      reservedAir: [],
      status: 'planned',
      everCompleted: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const inv = new Map([['dark_oak_log', 4], ['dirt', 4]]);
    const placeHistory = [];
    const digHistory = [];
    const api = {
      aborted: false,
      sleep: async () => {},
      sense: {
        vitals: async () => ({ position: { x: 0.5, y: 76, z: 0.5 } }),
        inventory: async () => ({
          readable: true,
          items: [...inv.entries()].map(([name, count]) => ({ name, count })),
        }),
        blueprintStore: async () => ({
          ok: true,
          blueprint: spec,
          report: verifyBlueprintIntegrity(makeTerrainBot(world, { x: 0.5, y: 76, z: 0.5 }), spec, inv),
        }),
      },
      actions: {
        moveNear: async () => ({ ok: true, outcome: 'success' }),
        noteProgress: async () => {},
        dig: async ({ position }) => {
          const k = `${position.x},${position.y},${position.z}`;
          const prev = world.get(k)?.name ?? 'air';
          digHistory.push({ ...position, prev });
          world.set(k, makeBlock('air', position.x, position.y, position.z));
          return { ok: true, outcome: 'success' };
        },
        place: async ({ position, itemName, axis }) => {
          placeHistory.push({ ...position, itemName, axis });
          const k = `${position.x},${position.y},${position.z}`;
          if (itemName === 'dark_oak_log' && axis === 'z') {
            const nBlk = world.get(`${position.x},${position.y},${position.z - 1}`);
            const sBlk = world.get(`${position.x},${position.y},${position.z + 1}`);
            const hasAxial = (nBlk && nBlk.name !== 'air') || (sBlk && sBlk.name !== 'air');
            if (!hasAxial) {
              return { ok: false, outcome: 'failure', reason: 'missing_axis_support: 缺少 axis=z 端头支撑' };
            }
          }
          inv.set(itemName, Math.max(0, (inv.get(itemName) ?? 1) - 1));
          world.set(k, makeBlock(itemName, position.x, position.y, position.z, { props: { axis: axis ?? 'y' } }));
          return { ok: true, outcome: 'success', position };
        },
        manageBlueprint: async () => ({
          report: verifyBlueprintIntegrity(makeTerrainBot(world, { x: 0.5, y: 76, z: 0.5 }), spec, inv),
        }),
      },
    };
    const buildRes = await runBuildBlueprintBehavior(api, { id: 'ridge_fix', maxPasses: 2 });
    assert.equal(buildRes.ok, true, `屋脊横梁应借助 1 格临时端头垫块自动完工: ${JSON.stringify(buildRes)}`);
    assert.equal(world.get('2,77,0').getProperties().axis, 'z');
    assert.equal(world.get('2,77,1').getProperties().axis, 'z');
    // 临时端头垫块必须已被立刻挖掉还原空气
    const capDug = digHistory.some((d) => d.prev === 'dirt' && d.x === 2 && d.y === 77 && (d.z === -1 || d.z === 2 || d.z === 1 || d.z === 0));
    assert.equal(capDug, true, `临时端头垫块放完横梁后必须立刻挖掉回收: ${JSON.stringify(digHistory)}`);
    assert.equal(world.get('2,77,-1').name, 'air');
  }

  // 20b. orientationRepairTried 防死循环：同一坐标错向重放后仍错向，最多只挖 1 次并暴露 failedDetails
  {
    const world = new Map();
    world.set('0,63,0', makeBlock('stone', 0, 63, 0));
    world.set('0,64,0', makeBlock('furnace', 0, 64, 0, { props: { facing: 'west' } }));
    const spec = {
      id: 'loop_guard',
      worldKey: 'w-loop',
      label: '防死循环',
      pattern: 'architect',
      origin: { x: 0, y: 64, z: 0 },
      bounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 0, y: 64, z: 0 } },
      blocks: [{ x: 0, y: 64, z: 0, role: 'furnishing', itemName: 'furnace', facing: 'north' }],
      reservedAir: [],
      status: 'damaged',
      everCompleted: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    let digCount = 0;
    const api = {
      aborted: false,
      sleep: async () => {},
      sense: {
        vitals: async () => ({ position: { x: 2.5, y: 64, z: 2.5 } }),
        inventory: async () => ({ readable: true, items: [{ name: 'furnace', count: 5 }] }),
        blueprintStore: async () => ({
          ok: true,
          blueprint: spec,
          report: verifyBlueprintIntegrity(makeTerrainBot(world, { x: 2.5, y: 64, z: 2.5 }), spec),
        }),
      },
      actions: {
        moveNear: async () => ({ ok: true, outcome: 'success' }),
        noteProgress: async () => {},
        dig: async () => {
          digCount += 1;
          world.set('0,64,0', makeBlock('air', 0, 64, 0));
          return { ok: true, outcome: 'success' };
        },
        place: async ({ position }) => {
          // 模拟服务端顽固放置成了错向 west
          world.set('0,64,0', makeBlock('furnace', 0, 64, 0, { props: { facing: 'west' } }));
          return { ok: true, outcome: 'success', position };
        },
        manageBlueprint: async () => ({
          report: verifyBlueprintIntegrity(makeTerrainBot(world, { x: 2.5, y: 64, z: 2.5 }), spec),
        }),
      },
    };
    await runBuildBlueprintBehavior(api, { id: 'loop_guard', maxPasses: 4 });
    assert.equal(digCount, 1, `同一坐标因方向错误最多只允许拆重放 1 次（实际 ${digCount} 次）`);
  }

  // 20c. 非蓝图行为朝向透传：place_utility / place_blocks / run_sequence
  {
    const placedCalls = [];
    const baseApi = {
      aborted: false,
      sleep: async () => {},
      sense: {
        vitals: async () => ({ position: { x: 2.5, y: 64, z: 4.5 } }),
        inventory: async () => ({
          readable: true,
          items: [{ name: 'furnace', count: 4 }, { name: 'oak_stairs', count: 4 }, { name: 'dark_oak_log', count: 4 }],
        }),
      },
      actions: {
        moveNear: async () => ({ ok: true, outcome: 'success' }),
        stopMove: async () => {},
        place: async (args) => {
          placedCalls.push(args);
          return { ok: true, outcome: 'success', position: args.position };
        },
      },
    };

    // place_utility 自动朝向站在南侧(z=4.5)的玩家 -> 'south'
    const puAuto = await runPlaceUtilityBehavior(baseApi, { itemName: 'furnace', position: { x: 2, y: 64, z: 1 }, forcePlace: true });
    assert.equal(puAuto.ok, true);
    assert.equal(placedCalls[0].facing, 'south');

    // place_blocks 透传 facing/half/axis/face
    const pbRes = await runPlaceBlocksBehavior(baseApi, {
      blocks: [
        { x: 1, y: 64, z: 1, itemName: 'oak_stairs', facing: 'west', half: 'top' },
        { x: 2, y: 64, z: 1, itemName: 'dark_oak_log', axis: 'x' },
      ],
    });
    assert.equal(pbRes.ok, true);
    assert.equal(placedCalls[1].facing, 'west');
    assert.equal(placedCalls[1].half, 'top');
    assert.equal(placedCalls[2].axis, 'x');

    // run_sequence place_blocks 透传 facing/half/axis/face
    const rsRes = await runSequenceBehavior(baseApi, {
      steps: [
        {
          action: 'place_blocks',
          blocks: [{ x: 3, y: 64, z: 1, itemName: 'oak_stairs', facing: 'north', half: 'top', face: 'wall' }],
        },
      ],
    });
    assert.equal(rsRes.ok, true);
    assert.equal(placedCalls[3].facing, 'north');
    assert.equal(placedCalls[3].half, 'top');
    assert.equal(placedCalls[3].face, 'wall');

    // A4: place_utility 放床时应背向玩家（bot 在 x=4.5，放置点在 x=2 -> 床头朝 west）
    const bedApi = {
      ...baseApi,
      sense: {
        ...baseApi.sense,
        vitals: async () => ({ health: 20, food: 20, position: { x: 4.5, y: 64, z: 1.5 } }),
        inventory: async () => ({ readable: true, emptySlots: 20, items: [{ name: 'red_bed', count: 1 }], tools: [] }),
        findBlock: async () => ({ found: false }),
      },
      actions: {
        ...baseApi.actions,
        place: async (args) => {
          placedCalls.push(args);
          return { ok: true, outcome: 'success', position: args.position };
        },
      },
    };
    const puBed = await runPlaceUtilityBehavior(bedApi, { itemName: 'red_bed', position: { x: 2, y: 64, z: 1 }, forcePlace: true });
    assert.equal(puBed.ok, true);
    assert.equal(placedCalls[4].facing, 'west', '床的 facing 须指向远离机器人的一侧 (away_from_player)');

    // place_blocks 数组坐标 [[x,y,z]] 应透传顶层 facing
    const pbArrRes = await runPlaceBlocksBehavior(baseApi, {
      blocks: [[3, 64, 1]],
      itemName: 'furnace',
      facing: 'east',
    });
    assert.equal(pbArrRes.ok, true);
    assert.equal(placedCalls[placedCalls.length - 1].facing, 'east', 'place_blocks 数组坐标分支必须透传顶层 facing');

    // A5: placeBlock 放床头格与自身碰撞箱重叠时前置拦截
    const bedBlockMap = new Map([
      ['2,63,1', makeBlock('stone', 2, 63, 1)],
      ['2,64,1', makeBlock('air', 2, 64, 1)],
      ['3,64,1', makeBlock('air', 3, 64, 1)],
    ]);
    const bedOverlapBot = {
      entity: { position: { x: 3.5, y: 64, z: 1.5 }, yaw: 0, pitch: 0 },
      heldItem: { name: 'red_bed', count: 1 },
      blockAt: (p) => bedBlockMap.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? makeBlock('air', Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
      look: async () => {},
      placeBlock: async () => { throw new Error('不应下发到服务端 placeBlock'); },
    };
    const aliveCtx = {
      checkAlive: () => ({ ok: true }),
      signal: new AbortController().signal,
      now: () => Date.now(),
    };
    const overlapRes = await placeBlock(bedOverlapBot)(
      { placePos: { x: 2, y: 64, z: 1 }, facing: 'east' },
      aliveCtx,
    );
    assert.equal(overlapRes.outcome, 'failure');
    assert.ok(overlapRes.reason?.includes('床头位置会将自己封住'), `应拦截床头与自身重叠: ${overlapRes.reason}`);

    // A5 / R2-C4: 显式水平 facing 时床头非空气阻断；face='wall'+facing='up' 拒放；活板门仅传 facing 无 half 找半高支持
    bedBlockMap.set('1,64,1', makeBlock('stone', 1, 64, 1));
    const headBlockedExplicit = await placeBlock(bedOverlapBot)(
      { placePos: { x: 2, y: 64, z: 1 }, facing: 'west' },
      aliveCtx,
    );
    assert.equal(headBlockedExplicit.outcome, 'failure');
    assert.ok(headBlockedExplicit.reason?.includes('床头格不是空气'), `显式 facing 时床头非空气必须拦截: ${headBlockedExplicit.reason}`);
    bedBlockMap.delete('1,64,1');

    bedBlockMap.set('2,64,2', makeBlock('stone', 2, 64, 2));
    bedOverlapBot.heldItem = { name: 'lever', count: 1 };
    const badWallRes = await placeBlock(bedOverlapBot)(
      { placePos: { x: 2, y: 64, z: 1 }, face: 'wall', facing: 'up' },
      aliveCtx,
    );
    assert.equal(badWallRes.outcome, 'failure');
    assert.ok(
      badWallRes.reason?.includes('不支持 facing="up"'),
      `face='wall'+facing='up' 应被显式拦截而非落入缺墙报错: ${badWallRes.reason}`,
    );

    // 脚下格放置无碰撞火把放行，而放置实心石块仍被“会将自己封住”拦截
    bedBlockMap.set('3,63,1', makeBlock('stone', 3, 63, 1));
    bedOverlapBot.heldItem = { name: 'torch', count: 2 };
    let placedFeetTorch = false;
    bedOverlapBot.placeBlock = async (_ref, _face) => {
      placedFeetTorch = true;
      bedBlockMap.set('3,64,1', makeBlock('torch', 3, 64, 1));
    };
    const feetTorchRes = await placeBlock(bedOverlapBot)(
      { placePos: { x: 3, y: 64, z: 1 } },
      aliveCtx,
    );
    assert.equal(feetTorchRes.outcome, 'success', `脚下同格插火把应放行: ${feetTorchRes.reason ?? ''}`);
    assert.equal(placedFeetTorch, true);
    bedBlockMap.set('3,64,1', makeBlock('air', 3, 64, 1));

    bedOverlapBot.heldItem = { name: 'stone', count: 2 };
    const feetStoneRes = await placeBlock(bedOverlapBot)(
      { placePos: { x: 3, y: 64, z: 1 } },
      aliveCtx,
    );
    assert.equal(feetStoneRes.outcome, 'failure');
    assert.ok(feetStoneRes.reason?.includes('目标位置会将自己封住'), `实心方块覆盖身体仍必须拦截: ${feetStoneRes.reason}`);

    // redstone_torch 同格放行；sweet_berries 与 scaffolding 拦截（防自身伤害源或顶面碰撞）
    bedOverlapBot.heldItem = { name: 'redstone_torch', count: 2 };
    bedOverlapBot.placeBlock = async () => {
      bedBlockMap.set('3,64,1', makeBlock('redstone_torch', 3, 64, 1));
    };
    const redstoneTorchRes = await placeBlock(bedOverlapBot)(
      { placePos: { x: 3, y: 64, z: 1 } },
      aliveCtx,
    );
    assert.equal(redstoneTorchRes.outcome, 'success', `脚下同格放 redstone_torch 应放行: ${redstoneTorchRes.reason ?? ''}`);
    bedBlockMap.set('3,64,1', makeBlock('air', 3, 64, 1));

    for (const blockedItem of ['sweet_berries', 'scaffolding']) {
      bedOverlapBot.heldItem = { name: blockedItem, count: 2 };
      const blockedSelfRes = await placeBlock(bedOverlapBot)(
        { placePos: { x: 3, y: 64, z: 1 } },
        aliveCtx,
      );
      assert.equal(blockedSelfRes.outcome, 'failure', `脚下同格放 ${blockedItem} 不得绕过自封/伤害源保护`);
      assert.ok(blockedSelfRes.reason?.includes('目标位置会将自己封住'), blockedSelfRes.reason);
    }

    const trapBotMap = new Map([
      ['2,64,2', makeBlock('stone', 2, 64, 2)],
      ['2,64,1', makeBlock('air', 2, 64, 1)],
    ]);
    let trapPlaced = false;
    const trapBot = {
      entity: { position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, pitch: 0 },
      heldItem: { name: 'oak_trapdoor', count: 1 },
      blockAt: (p) => trapBotMap.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? makeBlock('air', Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
      look: async () => {},
      placeBlock: async () => {
        trapPlaced = true;
        trapBotMap.set('2,64,1', makeBlock('oak_trapdoor', 2, 64, 1, { props: { facing: 'north' } }));
      },
    };
    const trapRes = await placeBlock(trapBot)({ placePos: { x: 2, y: 64, z: 1 }, facing: 'north' }, aliveCtx);
    assert.equal(trapRes.outcome, 'success');
    assert.equal(trapPlaced, true);

    // 对侧仅 (2,64,0) 有实心方块而 (2,64,2)/顶/底皆空气时，facing='north' 无可用依附支撑必须失败
    trapBotMap.delete('2,64,2');
    trapBotMap.set('2,64,1', makeBlock('air', 2, 64, 1));
    trapBotMap.set('2,64,0', makeBlock('stone', 2, 64, 0));
    const trapFailRes = await placeBlock(trapBot)({ placePos: { x: 2, y: 64, z: 1 }, facing: 'north' }, aliveCtx);
    assert.equal(trapFailRes.outcome, 'failure');

    // C6: handleBlueprintTool({ op: 'get' }) 在 >256 格时默认省略 blocks (blocksOmitted:true) 并支持 includeBlocks:true
    const bpToolDir = await mkdtemp(join(tmpdir(), 'wisp-mc33-bpget-'));
    try {
      const dummyBot = new EventEmitter();
      dummyBot.entity = { position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, pitch: 0, onGround: true };
      dummyBot.health = 20;
      dummyBot.food = 20;
      dummyBot.entities = {};
      dummyBot.inventory = { items: () => [], emptySlotCount: () => 36 };
      dummyBot.slots = new Array(46).fill(null);
      dummyBot.physics = { gravity: 0.08 };
      dummyBot._client = new EventEmitter();
      const connBp = new McConnection(
        { host: '127.0.0.1', port: 25565, username: 'BpBot', offlineMode: true },
        async () => dummyBot,
      );
      await connBp.connect();
      const runnerBp = new WorkerScriptRunner();
      const storeBp = new BehaviorScriptStore({
        dataDir: bpToolDir,
        builtins: loadBuiltinBehaviors(),
        validator: runnerBp,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const rtBp = new CharacterRuntime({
        entityId: 'ent_mc33_bpget',
        username: 'BpBot',
        connection: connBp,
        haltBarrier: new PerEntityHaltBarrier('ent_mc33_bpget'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner: runnerBp,
        scriptStore: storeBp,
        defaultViewDistance: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 5000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 15,
        now: () => Date.now(),
      });
      try {
        const bigBlocks = [];
        for (let i = 0; i < 270; i += 1) {
          bigBlocks.push({ x: i % 16, y: 64 + Math.floor(i / 256), z: Math.floor((i % 256) / 16), role: 'floor', itemName: 'oak_planks' });
        }
        const bpLedger = rtBp.getWorldLedger();
        const bpWorldKey = `${bpLedger.fp10}:${bpLedger.dimension}`;
        const bpStore = new BlueprintStore({ dataDir: bpToolDir });
        const valBig = validateBlueprintDraft({
          id: 'big_floor',
          label: '大平台',
          worldKey: bpWorldKey,
          blocks: bigBlocks,
        });
        assert.equal(valBig.ok, true);
        await bpStore.save('ent_mc33_bpget', valBig.spec);
        const omGet = await rtBp.handleBlueprintTool({ op: 'get', id: 'big_floor' });
        assert.equal(omGet.ok, true);
        assert.equal(omGet.blueprint?.blocksOmitted, true, '>256 格默认应省略 blocks 返回 blocksOmitted=true');
        assert.equal('blocks' in (omGet.blueprint ?? {}), false);
        const fullGet = await rtBp.handleBlueprintTool({ op: 'get', id: 'big_floor', includeBlocks: true });
        assert.equal(fullGet.ok, true);
        assert.equal(fullGet.blueprint?.blocks?.length, 270, 'includeBlocks=true 时必须完整返回全部 270 格');
      } finally {
        await rtBp.dispose();
        await connBp.disconnect();
      }
    } finally {
      await rm(bpToolDir, { recursive: true, force: true });
    }

    // 20d. 高空屋顶 wrongBlocks（y=77）自动绕出屋檐/搭脚手架清拆并近距聚类优先 + 防空转熔断与诚实计数汇报
    {
      const roofBlocks = [
        { x: 0, y: 77, z: 0, role: 'roof', itemName: 'dark_oak_stairs', facing: 'north' },
        { x: 1, y: 77, z: 0, role: 'roof', itemName: 'dark_oak_stairs', facing: 'north' },
        { x: 0, y: 77, z: 1, role: 'roof', itemName: 'dark_oak_stairs', facing: 'south' },
      ];
      const roofSpec = {
        id: 'roof_fix',
        worldKey: 'w-roof',
        label: '屋顶维修',
        pattern: 'architect',
        origin: { x: 0, y: 71, z: 0 },
        bounds: { min: { x: -1, y: 71, z: -1 }, max: { x: 2, y: 77, z: 2 } },
        blocks: roofBlocks,
        reservedAir: [],
        status: 'damaged',
        everCompleted: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const roofWorld = new Map([
        ['0,77,0', makeBlock('dirt', 0, 77, 0)],
        ['1,77,0', makeBlock('birch_log', 1, 77, 0)],
        ['0,77,1', makeBlock('cobblestone', 0, 77, 1)],
      ]);
      let botPos = { x: 0.5, y: 71, z: 0.5 };
      let ceilingClear = false;
      let scaffoldCalls = 0;
      let reclaimedCount = 0;
      let roofDigCalls = 0;
      const roofApi = {
        aborted: false,
        sleep: async () => {},
        sense: {
          vitals: async () => ({ position: { ...botPos } }),
          inventory: async () => ({
            readable: true,
            items: [{ name: 'dark_oak_stairs', count: 6 }, { name: 'dirt', count: 8 }],
          }),
          blueprintStore: async () => ({
            ok: true,
            blueprint: roofSpec,
            report: verifyBlueprintIntegrity(makeTerrainBot(roofWorld, botPos), roofSpec),
          }),
          findSafeSpot: async ({ around }) => ({ found: true, position: { x: around.x + 0.5, y: around.y, z: around.z + 0.5 } }),
        },
        actions: {
          moveNear: async ({ position }) => {
            botPos = { x: position.x, y: Math.min(71, position.y), z: position.z };
            ceilingClear = Math.abs(botPos.x) > 1.5 || Math.abs(botPos.z) > 1.5;
            return { ok: true, outcome: 'success' };
          },
          noteProgress: async () => {},
          pillarScaffold: async ({ count }) => {
            scaffoldCalls += 1;
            if (!ceilingClear) {
              return { ok: false, outcome: 'failure', reason: 'ceiling_blocked', placedPositions: [], heightGained: 0 };
            }
            const placedPositions = [];
            for (let dy = 0; dy < count; dy += 1) {
              const py = Math.floor(botPos.y) + dy;
              placedPositions.push({ x: Math.floor(botPos.x), y: py, z: Math.floor(botPos.z) });
            }
            botPos = { ...botPos, y: Math.floor(botPos.y) + count };
            return { ok: true, outcome: 'success', placedPositions, heightGained: count };
          },
          reclaimScaffolds: async ({ positions }) => {
            reclaimedCount += positions.length;
            return { ok: true, outcome: 'success' };
          },
          dig: async ({ position }) => {
            roofDigCalls += 1;
            const eyeD = Math.hypot(botPos.x - (position.x + 0.5), botPos.y + 1.62 - (position.y + 0.5), botPos.z - (position.z + 0.5));
            if (eyeD > 4.7) return { ok: false, outcome: 'failure', reason: 'out_of_reach' };
            roofWorld.set(`${position.x},${position.y},${position.z}`, makeBlock('air', position.x, position.y, position.z));
            return { ok: true, outcome: 'success' };
          },
          place: async ({ position, facing, itemName }) => {
            const eyeD = Math.hypot(botPos.x - (position.x + 0.5), botPos.y + 1.62 - (position.y + 0.5), botPos.z - (position.z + 0.5));
            if (eyeD > 4.7) return { ok: false, outcome: 'failure', reason: 'out_of_reach' };
            roofWorld.set(`${position.x},${position.y},${position.z}`, makeBlock(itemName, position.x, position.y, position.z, { props: { facing } }));
            return { ok: true, outcome: 'success', position };
          },
          manageBlueprint: async () => ({
            report: verifyBlueprintIntegrity(makeTerrainBot(roofWorld, botPos), roofSpec),
          }),
        },
      };
      const roofRes = await runBuildBlueprintBehavior(roofApi, { id: 'roof_fix', maxPasses: 2 });
      assert.equal(roofRes.ok, true, `高空屋顶错块应经脚手架拆换完工: ${JSON.stringify(roofRes)}`);
      assert.ok(scaffoldCalls >= 2, `初次在室内遇 ceiling_blocked 后须绕出再搭脚手架 (actual=${scaffoldCalls})`);
      assert.ok(reclaimedCount >= 1, '竣工后必须回收脚手架');
      assert.equal(roofDigCalls, 3);
      assert.equal(roofRes.remainingCount, 0);
      assert.equal(roofRes.wrongCount, 0);

      // 反空转熔断 + 诚实失败计数：底座 25 格完好 (state='damaged') + 20 格高空 y=77 错块且无垫脚方块时，应在 <=6 次失败内熔断且 narrative 不得报"尚余 0 块"
      const manyBlocks = [];
      const manyWorld = new Map();
      for (let i = 0; i < 25; i += 1) {
        manyBlocks.push({ x: i, y: 71, z: 2, role: 'floor', itemName: 'cobblestone' });
        manyWorld.set(`${i},71,2`, makeBlock('cobblestone', i, 71, 2));
      }
      for (let i = 0; i < 10; i += 1) {
        manyBlocks.push({ x: i, y: 72, z: 2, role: 'wall', itemName: 'oak_planks' });
        manyWorld.set(`${i},72,2`, makeBlock('oak_planks', i, 72, 2));
      }
      for (let i = 0; i < 20; i += 1) {
        manyBlocks.push({ x: i, y: 77, z: 0, role: 'roof', itemName: 'dark_oak_stairs', facing: 'north' });
        manyWorld.set(`${i},77,0`, makeBlock('dirt', i, 77, 0));
      }
      const manySpec = {
        ...roofSpec,
        id: 'many_roof_fail',
        label: '大山屋顶',
        bounds: { min: { x: 0, y: 71, z: 0 }, max: { x: 24, y: 77, z: 2 } },
        blocks: manyBlocks,
      };
      let spinMvCalls = 0;
      let spinScaffoldCalls = 0;
      let spinDigCalls = 0;
      const failApi = {
        aborted: false,
        sleep: async () => {},
        sense: {
          vitals: async () => ({ position: { x: 0.5, y: 71, z: 0.5 } }),
          inventory: async () => ({ readable: true, items: [{ name: 'dark_oak_stairs', count: 20 }] }),
          blueprintStore: async () => ({
            ok: true,
            blueprint: manySpec,
            report: verifyBlueprintIntegrity(
              makeTerrainBot(manyWorld, { x: 0.5, y: 71, z: 0.5 }),
              manySpec,
              new Map([['dark_oak_stairs', 20]]),
            ),
          }),
        },
        actions: {
          moveNear: async () => {
            spinMvCalls += 1;
            return { ok: true, outcome: 'success' };
          },
          pillarScaffold: async () => {
            spinScaffoldCalls += 1;
            return { ok: false, outcome: 'failure', reason: 'no_scaffold_blocks', placedPositions: [], heightGained: 0 };
          },
          dig: async () => {
            spinDigCalls += 1;
            return { ok: false, outcome: 'failure', reason: 'out_of_reach' };
          },
          place: async () => ({ ok: false, outcome: 'failure', reason: 'out_of_reach' }),
          manageBlueprint: async () => ({
            report: verifyBlueprintIntegrity(
              makeTerrainBot(manyWorld, { x: 0.5, y: 71, z: 0.5 }),
              manySpec,
              new Map([['dark_oak_stairs', 20]]),
            ),
          }),
        },
      };
      const spinRes = await runBuildBlueprintBehavior(failApi, { id: 'many_roof_fail', maxPasses: 3 });
      assert.equal(spinRes.ok, false);
      assert.equal(spinRes.reason, 'no_scaffold_blocks');
      assert.equal(spinRes.remainingCount, 20, '顶层必须诚实返回尚余 20 块而非缺省 0');
      assert.equal(spinRes.wrongCount, 20, '顶层必须诚实返回含 20 块错块');
      assert.equal(spinScaffoldCalls, 1, 'pillarScaffold 报 no_scaffold_blocks 后应立即停止继续尝试搭脚手架');
      assert.equal(spinDigCalls, 0, '超出 hardReachMax 的高空块不得无脑发起 dig');
      assert.ok(spinMvCalls <= 6, `连续不可达熔断必须在 <=6 次内刹停 (actual=${spinMvCalls})`);

      const tracker = new McNarrativeTracker();
      const ev = tracker.recordActivityOutcome({
        entityId: 'bot-1',
        behaviorName: 'build_blueprint',
        state: 'failed',
        output: spinRes,
        occurredAt: new Date().toISOString(),
      });
      assert.ok(ev && ev.text.includes('尚余 20 块'), `叙事必须汇报真实余数: ${ev?.text}`);
      assert.ok(ev.text.includes('含 20 块错块待拆换'), `叙事必须提示错块数: ${ev?.text}`);
      assert.equal(ev.text.includes('尚余 0 块') || ev.text.includes('no_scaffold_blocks'), false, `叙事绝不能泄码或误报 0: ${ev?.text}`);

      // 高空缺失空气块放置阶段的反空转熔断 + narrative 对 insufficient_materials / 部分完工渲染
      const airRoofWorld = new Map();
      for (let i = 0; i < 25; i += 1) airRoofWorld.set(`${i},71,2`, makeBlock('cobblestone', i, 71, 2));
      for (let i = 0; i < 10; i += 1) airRoofWorld.set(`${i},72,2`, makeBlock('oak_planks', i, 72, 2));
      for (let i = 0; i < 20; i += 1) airRoofWorld.set(`${i},77,0`, makeBlock('air', i, 77, 0));
      let airMvCalls = 0;
      let airPlaceCalls = 0;
      let airScaffoldCalls = 0;
      const airFailApi = {
        aborted: false,
        sleep: async () => {},
        sense: {
          vitals: async () => ({ position: { x: 0.5, y: 71, z: 0.5 } }),
          inventory: async () => ({ readable: true, items: [{ name: 'dark_oak_stairs', count: 20 }] }),
          blueprintStore: async () => ({
            ok: true,
            blueprint: manySpec,
            report: verifyBlueprintIntegrity(makeTerrainBot(airRoofWorld, { x: 0.5, y: 71, z: 0.5 }), manySpec, new Map([['dark_oak_stairs', 20]])),
          }),
        },
        actions: {
          moveNear: async () => { airMvCalls += 1; return { ok: true, outcome: 'success' }; },
          pillarScaffold: async () => { airScaffoldCalls += 1; return { ok: false, outcome: 'failure', reason: 'no_scaffold_blocks', placedPositions: [], heightGained: 0 }; },
          place: async () => { airPlaceCalls += 1; return { ok: false, outcome: 'failure', reason: 'out_of_reach' }; },
          manageBlueprint: async () => ({
            report: verifyBlueprintIntegrity(makeTerrainBot(airRoofWorld, { x: 0.5, y: 71, z: 0.5 }), manySpec, new Map([['dark_oak_stairs', 20]])),
          }),
        },
      };
      const airSpinRes = await runBuildBlueprintBehavior(airFailApi, { id: 'many_roof_fail', maxPasses: 3 });
      assert.equal(airSpinRes.ok, false);
      assert.equal(airSpinRes.reason, 'no_scaffold_blocks');
      assert.equal(airSpinRes.remainingCount, 20);
      assert.equal(airSpinRes.wrongCount, 0);
      assert.equal(airScaffoldCalls, 1);
      assert.equal(airPlaceCalls, 0);
      assert.ok(airMvCalls <= 6, `高空空气块放置熔断必须在 <=6 次 moveNear 内刹停 (actual=${airMvCalls})`);

      const matEv = tracker.recordActivityOutcome({
        entityId: 'bot-1',
        behaviorName: 'build_blueprint',
        state: 'failed',
        output: { ok: false, outcome: 'failure', reason: 'insufficient_materials', detail: '缺深色橡木楼梯', id: 'many_roof_fail', label: '大山屋顶', placedCount: 0, clearedCount: 0, remainingCount: 20, wrongCount: 0 },
        occurredAt: new Date().toISOString(),
      });
      assert.ok(matEv && matEv.text.includes('缺') && !matEv.text.includes('动作遇阻未能完成') && !matEv.text.includes('insufficient_materials'), `缺材料叙事应准确中文表述: ${matEv?.text}`);
      const partSuccEv = tracker.recordActivityOutcome({
        entityId: 'bot-1',
        behaviorName: 'build_blueprint',
        state: 'succeeded',
        output: { ok: true, id: 'many_roof_fail', label: '大山屋顶', placedCount: 3, clearedCount: 2, remainingCount: 5, wrongCount: 2 },
        occurredAt: new Date().toISOString(),
      });
      assert.ok(partSuccEv && partSuccEv.text.includes('含 2 块错块待拆换'), `部分成功叙事应包含错块数: ${partSuccEv?.text}`);

      const noCountsFailEv = tracker.recordActivityOutcome({
        entityId: 'bot-1',
        behaviorName: 'build_blueprint',
        state: 'failed',
        output: { ok: false, outcome: 'failure', reason: 'blueprint_not_found', id: 'missing_bp', label: '林间小屋' },
        occurredAt: new Date().toISOString(),
        bypassCooldown: true,
      });
      assert.ok(noCountsFailEv && noCountsFailEv.text.includes('建造未能全部完成'), `缺少计数时仍应输出失败叙事: ${noCountsFailEv?.text}`);
      assert.equal(noCountsFailEv.text.includes('已放 0 块') || noCountsFailEv.text.includes('尚余 0 块'), false, `缺少 placedCount/remainingCount 时绝不得伪造 0 块计数: ${noCountsFailEv?.text}`);

      const partialPlacedOnlyFailEv = tracker.recordActivityOutcome({
        entityId: 'bot-1',
        behaviorName: 'build_blueprint',
        state: 'failed',
        output: { ok: false, outcome: 'failure', reason: 'aborted', id: 'partial_bp', label: '林间小屋', placedCount: 4 },
        occurredAt: new Date().toISOString(),
        bypassCooldown: true,
      });
      assert.ok(partialPlacedOnlyFailEv && partialPlacedOnlyFailEv.text.includes('已放 4 块'), `仅知 placedCount 时应保留已放块数: ${partialPlacedOnlyFailEv?.text}`);
      assert.equal(partialPlacedOnlyFailEv.text.includes('尚余 0 块'), false, `缺少 remainingCount 时不得伪造尚余 0 块: ${partialPlacedOnlyFailEv?.text}`);
    }
  }
});

await test('21. 蓝图木料按明度色系匹配并禁止跨色系静默混拼（深色橡木不接受白桦，同系 spruce 输出色差提示）', async () => {
  const paletteSpec = {
    id: 'palette_check',
    worldKey: 'w-palette',
    label: '深色木屋',
    pattern: 'custom',
    origin: { x: 0, y: 64, z: 0 },
    bounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 2, y: 65, z: 0 } },
    status: 'planned',
    everCompleted: false,
    createdAt: '2026-12-08T00:00:00Z',
    updatedAt: '2026-12-08T00:00:00Z',
    blocks: [
      { x: 0, y: 64, z: 0, role: 'wall', itemName: 'dark_oak_planks', acceptGroup: 'planks' },
      { x: 1, y: 64, z: 0, role: 'wall', itemName: 'dark_oak_planks', acceptGroup: 'planks' },
      { x: 2, y: 65, z: 0, role: 'roof', itemName: 'dark_oak_stairs', acceptGroup: 'wood_stairs', facing: 'east' },
    ],
    reservedAir: [],
  };
  const blocks = new Map([
    ['0,64,0', makeBlock('birch_planks', 0, 64, 0)],
    ['1,64,0', makeBlock('spruce_planks', 1, 64, 0)],
    ['2,65,0', makeBlock('spruce_stairs', 2, 65, 0, { facing: 'east', half: 'bottom' })],
  ]);
  const rep = verifyBlueprintIntegrity(makeTerrainBot(blocks), paletteSpec, new Map([['birch_planks', 64]]));
  assert.equal(rep.wrongBlocks.length, 1, '高反差 birch_planks 填入 dark_oak_planks 必须判为 wrongBlock');
  assert.equal(rep.wrongBlocks[0].actual, 'birch_planks');
  assert.equal(rep.materialShortfall.dark_oak_planks, 1, '浅色 birch_planks 不得抵扣 dark_oak_planks 缺口');
  assert.ok(Array.isArray(rep.materialSubstitutions) && rep.materialSubstitutions.length === 2, '同色系 spruce 替代应记入 materialSubstitutions');

  // build_blueprint 背包只有 birch_planks 时，拒绝把 birch_planks 静默替代填入 dark_oak_planks 墙面
  const airWallBlocks = new Map([
    ['0,63,0', makeBlock('stone', 0, 63, 0)],
    ['1,63,0', makeBlock('stone', 1, 63, 0)],
    ['0,64,0', makeBlock('air', 0, 64, 0)],
    ['1,64,0', makeBlock('air', 1, 64, 0)],
  ]);
  const singleWallSpec = {
    ...paletteSpec,
    bounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 1, y: 64, z: 0 } },
    blocks: [
      { x: 0, y: 64, z: 0, role: 'wall', itemName: 'dark_oak_planks', acceptGroup: 'planks' },
    ],
  };
  let placeCalled = 0;
  const noMixApi = {
    aborted: false,
    sleep: async () => {},
    sense: {
      vitals: async () => ({ position: { x: 0.5, y: 64, z: 1.5 } }),
      inventory: async () => ({ readable: true, items: [{ name: 'birch_planks', count: 64 }] }),
      blueprintStore: async () => ({
        ok: true,
        blueprint: singleWallSpec,
        report: verifyBlueprintIntegrity(makeTerrainBot(airWallBlocks), singleWallSpec, new Map([['birch_planks', 64]])),
      }),
    },
    actions: {
      moveNear: async () => ({ ok: true, outcome: 'success' }),
      place: async () => { placeCalled += 1; return { ok: true, outcome: 'success' }; },
      manageBlueprint: async () => ({ ok: true }),
    },
  };
  const buildRes = await runBuildBlueprintBehavior(noMixApi, { id: 'palette_check', allowSubstituteMaterials: true });
  assert.equal(placeCalled, 0, 'allowSubstituteMaterials=true 也不得拿高反差 birch_planks 去补 dark_oak_planks 墙');
  assert.equal(buildRes.placedCount, 0);

  // 包里有跨色系 birch_stairs 且同时有同系 spruce_planks 时，仍应自动合成 spruce_stairs 完成 dark_oak_stairs 施工
  const stairsSpec = {
    ...paletteSpec,
    id: 'stairs_tone_craft',
    bounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 0, y: 64, z: 0 } },
    blocks: [
      { x: 0, y: 64, z: 0, role: 'roof', itemName: 'dark_oak_stairs', acceptGroup: 'wood_stairs', facing: 'east' },
    ],
  };
  const invStairs = new Map([
    ['birch_stairs', 4],
    ['spruce_planks', 12],
  ]);
  const stairsBlocks = new Map([
    ['0,63,0', makeBlock('stone', 0, 63, 0)],
    ['0,64,0', makeBlock('air', 0, 64, 0)],
  ]);
  const craftedItems = [];
  const stairsCraftApi = {
    aborted: false,
    sleep: async () => {},
    sense: {
      vitals: async () => ({ position: { x: 0.5, y: 64, z: 1.5 } }),
      inventory: async () => ({
        readable: true,
        items: [...invStairs.entries()].filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })),
      }),
      blueprintStore: async () => ({
        ok: true,
        blueprint: stairsSpec,
        report: verifyBlueprintIntegrity(makeTerrainBot(stairsBlocks), stairsSpec, invStairs),
      }),
    },
    actions: {
      moveNear: async () => ({ ok: true, outcome: 'success' }),
      craft: async ({ itemName, count }) => {
        craftedItems.push({ itemName, count });
        invStairs.set('spruce_planks', (invStairs.get('spruce_planks') || 0) - 6);
        invStairs.set(itemName, (invStairs.get(itemName) || 0) + 4);
        return { ok: true, outcome: 'success' };
      },
      place: async ({ itemName, position, facing, half }) => {
        invStairs.set(itemName, (invStairs.get(itemName) || 0) - 1);
        stairsBlocks.set(`${position.x},${position.y},${position.z}`, makeBlock(itemName, position.x, position.y, position.z, { facing: facing ?? 'east', half: half ?? 'bottom' }));
        return { ok: true, outcome: 'success' };
      },
      manageBlueprint: async () => ({
        ok: true,
        report: verifyBlueprintIntegrity(makeTerrainBot(stairsBlocks), stairsSpec, invStairs),
      }),
    },
  };
  const stairsRes = await runBuildBlueprintBehavior(stairsCraftApi, { id: 'stairs_tone_craft', allowSubstituteMaterials: true });
  assert.equal(stairsRes.ok, true, `同系 spruce_planks 应自动合成为 spruce_stairs 完成建造: ${JSON.stringify(stairsRes)}`);
  assert.equal(craftedItems[0]?.itemName, 'spruce_stairs');
  assert.equal(stairsRes.materialSubstitutions?.length === 1 && stairsRes.materialSubstitutions[0].actual === 'spruce_stairs', true);
});

await test('24. 批 4 松绑：允许 lava/fire/soul_fire 蓝图、furnishing 支承火把、allowOpenWater、allowAnyWoodTone 与 2000 块容量', async () => {
  assert.equal(MAX_BLUEPRINT_BLOCKS, 0);
  assert.equal(MAX_BLUEPRINT_RESERVED_AIR, 0);

  // 24a. lava / fire / soul_fire 不再被 UNPLACEABLE_OR_FORBIDDEN_ITEMS 禁止，且 furnishing 非玻璃非半砖实心块可支承火把
  const fireWorld = new Map([
    ['0,63,0', makeBlock('netherrack', 0, 63, 0)],
    ['1,63,0', makeBlock('soul_sand', 1, 63, 0)],
    ['2,63,0', makeBlock('stone', 2, 63, 0)],
    ['3,63,0', makeBlock('dirt', 3, 63, 0)],
  ]);
  const fireVal = validateBlueprintDraft({
    id: 'fireplace_and_decor',
    worldKey: 'w-24',
    blocks: [
      { x: 0, y: 64, z: 0, role: 'furnishing', itemName: 'fire' },
      { x: 1, y: 64, z: 0, role: 'furnishing', itemName: 'soul_fire' },
      { x: 2, y: 64, z: 0, role: 'furnishing', itemName: 'lava' },
      { x: 3, y: 64, z: 0, role: 'furnishing', itemName: 'oak_planks' },
      { x: 3, y: 65, z: 0, role: 'torch', itemName: 'torch' },
    ],
    bot: makeTerrainBot(fireWorld),
  });
  assert.equal(fireVal.ok, true, `fire/soul_fire/lava 与 furnishing 支承火把应通过校验: ${JSON.stringify(fireVal.errors)}`);

  // 24b. allowOpenWater: true 将缺底/缺壁水池从 error 降级为警告
  const openWaterBlocks = [
    { x: 0, y: 64, z: 0, role: 'farmland', itemName: 'farmland' },
    { x: 1, y: 64, z: 0, role: 'water', itemName: 'water' },
  ];
  const openWaterBot = makeTerrainBot(new Map([
    ['0,63,0', makeBlock('dirt', 0, 63, 0)],
    ['1,63,0', makeBlock('air', 1, 63, 0)],
    ['2,64,0', makeBlock('air', 2, 64, 0)],
    ['1,64,1', makeBlock('dirt', 1, 64, 1)],
    ['1,64,-1', makeBlock('dirt', 1, 64, -1)],
  ]));
  const relaxedWaterVal = validateBlueprintDraft({
    id: 'open_water_pool',
    worldKey: 'w-24',
    blocks: openWaterBlocks,
    bot: openWaterBot,
    allowOpenWater: true,
  });
  assert.equal(relaxedWaterVal.ok, true, `allowOpenWater=true 应允许开放水池: ${JSON.stringify(relaxedWaterVal.errors)}`);
  assert.ok(relaxedWaterVal.warnings.some((w) => w.includes('allowOpenWater=true')));

  // 24c. allowAnyWoodTone: true 允许跨木种替代；默认严格保持拒绝
  const woodWorld = new Map([
    ['0,63,0', makeBlock('stone', 0, 63, 0)],
    ['0,64,0', makeBlock('birch_planks', 0, 64, 0)],
  ]);
  const woodSpec = {
    id: 'wood_tone_spec',
    worldKey: 'w-24',
    label: '跨木种校验',
    pattern: 'architect',
    origin: { x: 0, y: 64, z: 0 },
    bounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 0, y: 64, z: 0 } },
    blocks: [{ x: 0, y: 64, z: 0, role: 'wall', itemName: 'dark_oak_planks' }],
    reservedAir: [],
    status: 'planned',
    everCompleted: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const strictWood = verifyBlueprintIntegrity(makeTerrainBot(woodWorld), woodSpec);
  assert.equal(strictWood.wrongBlocks.length, 1, '默认不得混用不同木色');
  const relaxedWood = verifyBlueprintIntegrity(makeTerrainBot(woodWorld), { ...woodSpec, allowAnyWoodTone: true });
  assert.equal(relaxedWood.summary.state, 'intact', `allowAnyWoodTone=true 应允许跨木种匹配: ${JSON.stringify(relaxedWood)}`);
});

// ---------------------------------------------------------------------------
// 25. build_blueprint 未完工时返回最多 8 格 missingSamples/wrongSamples，narrative 同步带出样本
// ---------------------------------------------------------------------------
await test('25. build_blueprint 未完工返回最多 8 格缺/错块坐标样本 + narrative 叙事同步透出', async () => {
  const missingAirDetails = Array.from({ length: 10 }, (_, i) => ({
    x: 10 + i,
    y: 65,
    z: 20,
    role: 'wall',
    itemName: 'oak_planks',
    labelCn: '橡木木板',
    acceptGroup: 'planks',
    actual: 'air',
    actualCn: '空气',
  }));
  const wrongBlocks = Array.from({ length: 10 }, (_, i) => ({
    x: 10 + i,
    y: 64,
    z: 21,
    role: 'floor',
    expected: 'cobblestone',
    expectedCn: '圆石',
    acceptGroup: 'stone_like',
    actual: 'dirt',
    actualCn: '泥土',
    clearable: false,
    mismatchKind: 'block',
  }));
  const bpBlocks = [
    ...missingAirDetails.map((d) => ({ x: d.x, y: d.y, z: d.z, role: d.role, itemName: d.itemName })),
    ...wrongBlocks.map((w) => ({ x: w.x, y: w.y, z: w.z, role: w.role, itemName: w.expected })),
  ];
  const makeReport = (complete = false) =>
    complete
      ? {
          summary: { state: 'intact', intactCount: bpBlocks.length, checkedBlocks: bpBlocks.length, totalBlocks: bpBlocks.length, missingCount: 0, missingAirCount: 0, wrongCount: 0, blockedAirCount: 0, unloadedBlocks: 0 },
          missing: [],
          missingByRole: {},
          missingAir: [],
          missingAirDetails: [],
          missingAirByRole: {},
          wrongBlocks: [],
          blockedAir: [],
          missingSupport: [],
          unloadedCoords: [],
          requiredMaterials: {},
          materialShortfall: {},
        }
      : {
          summary: { state: 'in_progress', intactCount: 0, checkedBlocks: bpBlocks.length, totalBlocks: bpBlocks.length, missingCount: 20, missingAirCount: 10, wrongCount: 10, blockedAirCount: 0, unloadedBlocks: 0 },
          missing: bpBlocks,
          missingByRole: { wall: 10, floor: 10 },
          missingAir: missingAirDetails,
          missingAirDetails,
          missingAirByRole: { wall: 10 },
          wrongBlocks,
          blockedAir: [],
          missingSupport: [],
          unloadedCoords: [],
          requiredMaterials: { oak_planks: 10 },
          materialShortfall: { oak_planks: 10 },
        };

  let completeFlag = false;
  const fakeApi = {
    aborted: false,
    sense: {
      vitals: async () => ({ position: { x: 10.5, y: 64, z: 18.5 } }),
      inventory: async () => ({ readable: true, items: [] }),
      blueprintStore: async () => ({
        ok: true,
        blueprint: { id: 'sample_cabin', label: '样本木屋', blocks: bpBlocks, bounds: { min: { x: 10, y: 64, z: 20 }, max: { x: 19, y: 65, z: 21 } } },
        report: makeReport(completeFlag),
      }),
    },
    actions: {
      place: async () => ({ ok: false, reason: 'insufficient_materials' }),
      manageBlueprint: async () => ({ ok: true, report: makeReport(completeFlag) }),
    },
  };

  // 25a. allowPartial=false 缺料早退同样带回最多 8 格 missingSamples / wrongSamples
  const earlyRes = await runBuildBlueprintBehavior(fakeApi, { id: 'sample_cabin', allowPartial: false });
  assert.equal(earlyRes.ok, false);
  assert.equal(earlyRes.reason, 'insufficient_materials');
  assert.equal(earlyRes.missingSamples.length, 8);
  assert.equal(earlyRes.wrongSamples.length, 8);
  assert.deepEqual(earlyRes.missingSamples[0], { x: 10, y: 65, z: 20, expected: 'oak_planks', actual: 'air' });
  assert.deepEqual(earlyRes.wrongSamples[0], { x: 10, y: 64, z: 21, expected: 'cobblestone', actual: 'dirt' });

  // 25b. allowPartial=true 未完工返回结果最多 8 格样本，且 narrative 同步带出中文样本并截断加“等”
  const partialRes = await runBuildBlueprintBehavior(fakeApi, { id: 'sample_cabin', allowPartial: true, clearObstacles: false, maxPasses: 1 });
  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.missingSamples.length, 8);
  assert.equal(partialRes.wrongSamples.length, 8);

  const nar = new McNarrativeTracker();
  const failNar = nar.recordActivityOutcome({
    entityId: 'ent-sample-bp',
    behaviorName: 'build-blueprint',
    state: 'failed',
    output: partialRes,
    nowMs: 1_000_000,
    occurredAt: new Date(1_000_000).toISOString(),
    bypassCooldown: true,
  });
  assert.ok(failNar !== null);
  assert.ok(failNar.text.includes('缺块样本：(10, 65, 20) 缺橡木木板'), `叙事应含缺块样本坐标: ${failNar.text}`);
  assert.ok(failNar.text.includes('(17, 65, 20)'), `叙事应含第 8 格缺块样本: ${failNar.text}`);
  assert.equal(failNar.text.includes('(18, 65, 20)'), false, `叙事缺块样本最多 8 格: ${failNar.text}`);
  assert.ok(failNar.text.includes('错块样本：(10, 64, 21) 应为圆石/实为泥土'), `叙事应含错块样本坐标: ${failNar.text}`);
  assert.ok(failNar.text.includes('(17, 64, 21)'), `叙事应含第 8 格错块样本: ${failNar.text}`);
  assert.equal(failNar.text.includes('(18, 64, 21)'), false, `叙事错块样本最多 8 格: ${failNar.text}`);
  assert.equal(failNar.text.includes('oak_planks') || failNar.text.includes('cobblestone'), false, '叙事不得透出英文方块 ID');

  // 25c. 蓝图完好时省略样本字段
  completeFlag = true;
  const okRes = await runBuildBlueprintBehavior(fakeApi, { id: 'sample_cabin' });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.missingSamples, undefined);
  assert.equal(okRes.wrongSamples, undefined);
});

await test('26. 离线 3D 四宫格预览 + 禁静默 oak_planks + 搓衣板/蛋糕顶拦截 + 共建保护/adopt_live + 无污染 renovate', async () => {
  // 26a. 离线 3D 四宫格渲染与正交立面 ASCII（真楼梯台阶区分正装与反装）
  const makeTestCabin = (invertRoof) => {
    const blocks = [];
    for (let x = 0; x <= 6; x += 1) {
      for (let z = 0; z <= 6; z += 1) {
        const edge = x === 0 || x === 6 || z === 0 || z === 6;
        blocks.push({ x, y: 64, z, role: edge ? 'foundation' : 'floor', itemName: edge ? 'cobblestone' : 'birch_planks' });
        if (edge) {
          const isCorner = (x === 0 || x === 6) && (z === 0 || z === 6);
          for (let y = 65; y <= 67; y += 1) {
            if (x === 3 && z === 6 && y <= 66) continue;
            if (!isCorner && y === 66 && (x === 0 || x === 6) && z === 3) {
              blocks.push({ x, y, z, role: 'window', itemName: 'glass_pane' });
            } else {
              blocks.push({ x, y, z, role: 'wall', itemName: isCorner ? 'oak_log' : 'birch_planks', ...(isCorner ? { axis: 'y' } : {}) });
            }
          }
        }
      }
    }
    blocks.push({ x: 3, y: 65, z: 6, role: 'door', itemName: 'oak_door', facing: 'south' });
    // 严格逐层内收人字坡顶（檐口 y=67 x=-1/7 贴外墙, y=68 x=0/6 坐墙顶, y=69 x=1/5, y=70 x=2/4 + x=3 半砖脊）+ 前后山墙三角封顶
    for (const gz of [0, 6]) {
      for (let gx = 1; gx <= 5; gx += 1) blocks.push({ x: gx, y: 68, z: gz, role: 'wall', itemName: 'birch_planks' });
      for (let gx = 2; gx <= 4; gx += 1) blocks.push({ x: gx, y: 69, z: gz, role: 'wall', itemName: 'birch_planks' });
      blocks.push({ x: 3, y: 70, z: gz, role: 'wall', itemName: 'birch_planks' });
    }
    for (let z = -1; z <= 7; z += 1) {
      const westDir = invertRoof ? 'west' : 'east';
      const eastDir = invertRoof ? 'east' : 'west';
      blocks.push({ x: -1, y: 67, z, role: 'roof', itemName: 'spruce_stairs', facing: westDir, half: 'bottom' });
      blocks.push({ x: 7, y: 67, z, role: 'roof', itemName: 'spruce_stairs', facing: eastDir, half: 'bottom' });
      blocks.push({ x: 0, y: 68, z, role: 'roof', itemName: 'spruce_stairs', facing: westDir, half: 'bottom' });
      blocks.push({ x: 6, y: 68, z, role: 'roof', itemName: 'spruce_stairs', facing: eastDir, half: 'bottom' });
      blocks.push({ x: 1, y: 69, z, role: 'roof', itemName: 'spruce_stairs', facing: westDir, half: 'bottom' });
      blocks.push({ x: 5, y: 69, z, role: 'roof', itemName: 'spruce_stairs', facing: eastDir, half: 'bottom' });
      blocks.push({ x: 2, y: 70, z, role: 'roof', itemName: 'spruce_stairs', facing: westDir, half: 'bottom' });
      blocks.push({ x: 4, y: 70, z, role: 'roof', itemName: 'spruce_stairs', facing: eastDir, half: 'bottom' });
      blocks.push({ x: 3, y: 71, z, role: 'roof', itemName: 'spruce_slab', half: 'bottom' });
    }
    return blocks;
  };

  const goodVal = validateBlueprintDraft({
    id: 'pretty_cabin',
    worldKey: 'w26',
    label: '精装木石小屋',
    blocks: makeTestCabin(false),
    reservedAir: [{ x: 3, y: 65, z: 3, reason: 'interior' }, { x: 2, y: 65, z: 2, reason: 'interior' }],
  });
  assert.equal(goodVal.ok, true, `标准真坡顶小屋应通过校验: ${JSON.stringify(goodVal)}`);
  const preview = renderBlueprintQuadPreview(goodVal.spec);
  const pngBytes = Buffer.from(preview.pngBase64, 'base64');
  assert.equal(preview.width, 768);
  assert.equal(preview.height, 576);
  assert.deepEqual([...pngBytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], '必须生成合法 PNG 头');
  assert.ok(pngBytes.length > 2_000, `3D 四宫格 PNG 应包含有效像素内容, got ${pngBytes.length}`);
  assert.ok(preview.elevationAscii.includes('/') && preview.elevationAscii.includes('\\'), `立面 ASCII 应呈现斜坡: ${preview.elevationAscii}`);

  // 26b. name 别名兼容 + 缺 itemName 拒回退 oak_planks + 搓衣板坡面拦截 + 实心蛋糕顶拦截
  const nameAliasVal = validateBlueprintDraft({
    id: 'name_alias_test',
    worldKey: 'w26',
    blocks: [
      { x: 0, y: 64, z: 0, role: 'foundation', name: 'cobblestone' },
      { x: 1, y: 64, z: 0, role: 'roof', name: 'spruce_stairs', facing: 'east', half: 'bottom' },
    ],
  });
  assert.equal(nameAliasVal.ok, true, `name 字段别名必须生效: ${JSON.stringify(nameAliasVal)}`);
  assert.equal(nameAliasVal.spec.blocks[0].itemName, 'cobblestone');
  assert.equal(nameAliasVal.spec.blocks[1].itemName, 'spruce_stairs');

  const missingMatVal = validateBlueprintDraft({
    id: 'missing_mat_test',
    worldKey: 'w26',
    blocks: [{ x: 0, y: 64, z: 0, role: 'wall' }],
  });
  assert.equal(missingMatVal.ok, false, '缺少 itemName 严禁静默兜底为 oak_planks');
  assert.ok(missingMatVal.errors.some((e) => e.includes('缺少有效方块材质名')));

  // 上层坡面同高度并排双列同向楼梯（搓衣板）必须硬拦截
  const corrugatedBlocks = [];
  for (let z = 0; z < 4; z += 1) {
    corrugatedBlocks.push({ x: 0, y: 68, z, role: 'roof', itemName: 'spruce_stairs', facing: 'east', half: 'bottom' });
    corrugatedBlocks.push({ x: 6, y: 68, z, role: 'roof', itemName: 'spruce_stairs', facing: 'west', half: 'bottom' });
    // Y=69（> minY=68）并排双列同向楼梯！
    corrugatedBlocks.push({ x: 1, y: 69, z, role: 'roof', itemName: 'spruce_stairs', facing: 'east', half: 'bottom' });
    corrugatedBlocks.push({ x: 2, y: 69, z, role: 'roof', itemName: 'spruce_stairs', facing: 'east', half: 'bottom' });
    corrugatedBlocks.push({ x: 4, y: 69, z, role: 'roof', itemName: 'spruce_stairs', facing: 'west', half: 'bottom' });
    corrugatedBlocks.push({ x: 5, y: 69, z, role: 'roof', itemName: 'spruce_stairs', facing: 'west', half: 'bottom' });
  }
  const corrugatedVal = validateBlueprintDraft({ id: 'corrugated_roof', worldKey: 'w26', blocks: corrugatedBlocks });
  assert.equal(corrugatedVal.ok, false, '上层同高度双列同向搓衣板楼梯必须硬拦截');
  assert.ok(corrugatedVal.errors.some((e) => e.includes('搓衣板')));

  // 跨多层全实心木板蛋糕屋顶必须硬拦截
  const cakeRoofBlocks = [];
  for (let x = 0; x < 5; x += 1) {
    for (let z = 0; z < 5; z += 1) {
      cakeRoofBlocks.push({ x, y: 74, z, role: 'roof', itemName: 'oak_planks' });
      if (x >= 1 && x <= 3 && z >= 1 && z <= 3) {
        cakeRoofBlocks.push({ x, y: 75, z, role: 'roof', itemName: 'oak_planks' });
      }
    }
  }
  const cakeVal = validateBlueprintDraft({ id: 'cake_roof', worldKey: 'w26', blocks: cakeRoofBlocks });
  assert.equal(cakeVal.ok, false, '跨多层实心方块蛋糕屋顶必须硬拦截');
  assert.ok(cakeVal.errors.some((e) => e.includes('蛋糕')));

  // 26c. 共建保护：主人替换建材、屋内加烟熏炉、近距敲洞（非爆炸）全部记入 playerModified 不被破坏；爆炸后恢复自动修补；adopt_live 一键吸收
  const worldMap = new Map();
  for (const b of goodVal.spec.blocks) {
    worldMap.set(`${b.x},${b.y},${b.z}`, {
      name: b.itemName,
      position: { x: b.x, y: b.y, z: b.z },
      _properties: {
        ...(b.facing ? { facing: b.facing } : {}),
        ...(b.half ? { half: b.half } : {}),
        ...(b.axis ? { axis: b.axis } : {}),
      },
      getProperties() {
        return this._properties;
      },
    });
  }
  // 地面支撑
  for (let x = -1; x <= 7; x += 1) {
    for (let z = -1; z <= 7; z += 1) {
      worldMap.set(`${x},63,${z}`, { name: 'grass_block', position: { x, y: 63, z }, getProperties: () => ({}) });
    }
  }
  // 主人改造 1：把 (1,65,0) 的白桦墙换成石砖 stone_bricks
  worldMap.set('1,65,0', { name: 'stone_bricks', position: { x: 1, y: 65, z: 0 }, getProperties: () => ({}) });
  // 主人改造 2：在室内 reservedAir (3,65,3) 放了一台烟熏炉 smoker
  worldMap.set('3,65,3', { name: 'smoker', position: { x: 3, y: 65, z: 3 }, getProperties: () => ({ facing: 'south' }) });
  // 机器人自己的残留脚手架：在 reservedAir (2,65,2) 留了一块自放圆石 cobblestone
  worldMap.set('2,65,2', { name: 'cobblestone', position: { x: 2, y: 65, z: 2 }, getProperties: () => ({}) });
  // 主人改造 3：亲手敲掉 (2,66,0) 开窗洞（变空气，且在 playerTouched 账本里）
  worldMap.delete('2,66,0');

  const coopBot = {
    entity: { position: { x: 3, y: 65, z: 3 } },
    blockAt(v) {
      const k = `${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`;
      return worldMap.get(k) ?? { name: 'air', position: { x: Math.floor(v.x), y: Math.floor(v.y), z: Math.floor(v.z) }, getProperties: () => ({}) };
    },
  };
  const touched = new Map([
    ['2,66,0', { action: 'removed', blockName: 'birch_planks', byPlayer: 'IriskaDev', atMs: 1000 }],
  ]);
  const coopVerifyOpts = {
    isSelfPlaced: (pos, actual) => {
      const k = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
      if (k === '2,65,2' && actual === 'cobblestone') return true;
      if (k === '1,65,0' || k === '3,65,3') return false;
      return true;
    },
    isPlayerTouched: (pos) => touched.get(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`) ?? null,
  };

  const coopRep = verifyBlueprintIntegrity(coopBot, goodVal.spec, new Map(), undefined, coopVerifyOpts);
  assert.equal(coopRep.wrongBlocks.length, 0, `主人换的石砖墙不应计入 wrongBlocks: ${JSON.stringify(coopRep.wrongBlocks)}`);
  assert.equal(coopRep.missing.length, 0, `主人手敲的窗洞不应计入 missing: ${JSON.stringify(coopRep.missing)}`);
  assert.equal(coopRep.blockedAir.length, 1, '只有机器人自己的圆石脚手架应进入 blockedAir');
  assert.equal(coopRep.blockedAir[0].actual, 'cobblestone');
  assert.equal(coopRep.playerModified?.length, 3, `应准确识别 3 处主人改动(换墙+加烟熏炉+手敲窗洞): ${JSON.stringify(coopRep.playerModified)}`);

  // 模拟苦力怕爆炸清除 touched 标记 -> 缺口立刻恢复为 missing 自动修补
  touched.delete('2,66,0');
  const afterBlastRep = verifyBlueprintIntegrity(coopBot, goodVal.spec, new Map(), undefined, coopVerifyOpts);
  assert.equal(afterBlastRep.missing.length, 1, '爆炸清除标记后缺口必须恢复为 missing 自动修补');

  // 重新恢复主人手敲标记并调用 adoptLiveWorldIntoBlueprint 吸收全部 3 处实景改动
  touched.set('2,66,0', { action: 'removed', blockName: 'birch_planks', byPlayer: 'IriskaDev', atMs: 2000 });
  const adopted = adoptLiveWorldIntoBlueprint(coopBot, goodVal.spec, coopVerifyOpts);
  assert.equal(adopted.ok, true, `adoptLiveWorldIntoBlueprint 应成功: ${JSON.stringify(adopted)}`);
  assert.equal(adopted.adoptedReplaced, 1, '应吸收 1 处主人换材(stone_bricks)');
  assert.equal(adopted.adoptedAdded, 1, '应吸收 1 处主人新增家具(smoker)');
  assert.equal(adopted.adoptedRemoved, 1, '应吸收 1 处主人手拆留空');
  assert.ok(adopted.spec.blocks.some((b) => b.x === 1 && b.y === 65 && b.z === 0 && b.itemName === 'stone_bricks'));
  assert.ok(adopted.spec.blocks.some((b) => b.x === 3 && b.y === 65 && b.z === 3 && b.itemName === 'smoker' && b.facing === 'south'));
  assert.equal(adopted.spec.blocks.some((b) => b.x === 2 && b.y === 66 && b.z === 0), false);

  // 26d. Architect 3D 渲染挂载 + scope="renovate" 无污染去旧代码 + reasoningEffort="max"
  const regTools = [];
  let preLlmHandler = null;
  let capturedPrompt = '';
  let attachedImagesCount = 0;
  let draftResultPayload = null;
  const fakeArchCtx = {
    kernel: { gate: { running: true } },
    tools: {
      register(t) { regTools.push(t); return () => {}; },
      restrict() { return () => {}; },
    },
    prompts: { section() { return () => {}; } },
    entities: {
      onAttach(fn) {
        fn({
          entityId: 'ent-renovate',
          ctx: {
            on(ev, h) {
              if (ev === 'step/pre-llm') preLlmHandler = h;
              return () => {};
            },
          },
        });
        return () => {};
      },
      get(eid) {
        if (eid !== 'ent-renovate') return null;
        return {
          entityId: eid,
          loops: {
            async runOnce(_spec, trigger) {
              capturedPrompt = trigger.content;
              const draftTool = regTools.find((t) => t.name === 'mc_blueprint_draft');
              const commitTool = regTools.find((t) => t.name === 'mc_blueprint_commit');
              const execCtx = {
                entityId: eid,
                trigger,
                attachImages(imgs) {
                  attachedImagesCount += Array.isArray(imgs) ? imgs.length : 0;
                },
              };
              const newCode = `function generate(input) {
                const blocks = [];
                const seen = new Set();
                const add = (b) => { const k = b.x+','+b.y+','+b.z; if (!seen.has(k)) { seen.add(k); blocks.push(b); } };
                for (const pb of (input.preserveBlocks || [])) add(pb);
                for (let x = 0; x <= 4; x++) for (let z = 0; z <= 4; z++) {
                  add({ x, y: 64, z, role: 'foundation', itemName: 'cobblestone' });
                  if (x === 0 || x === 4 || z === 0 || z === 4) {
                    add({ x, y: 65, z, role: 'wall', itemName: 'birch_planks' });
                  }
                }
                return { label: '全新翻修小屋', blocks, reservedAir: [] };
              }`;
              draftResultPayload = await draftTool.execute({ code: newCode }, execCtx);
              await commitTool.execute({ architectNotes: '已看 3D 预览图自审通过' }, execCtx);
              return { status: 'completed' };
            },
          },
        };
      },
    },
  };

  let finishedRes = null;
  const { controller: archCtrl, dispose: archDispose } = registerMcBlueprintArchitect(fakeArchCtx, {
    getEntityBlueprintRuntimeContext() {
      return {
        bot: null,
        worldKey: 'w26',
        selfPos: { x: 2, y: 65, z: 2 },
        inventoryCounts: new Map([['cobblestone', 64], ['birch_planks', 64]]),
        ownBlueprints: [],
        isSelfPlaced: () => false,
        isProtectedPlayerBlock: () => false,
      };
    },
    async commitDesignedBlueprint(_eid, spec) {
      return { ok: true, spec };
    },
    notifyBlueprintDesignFinished(_eid, res) {
      finishedRes = res;
    },
  });

  try {
    // 验证 revise 模式也保持 reasoningEffort = 'max'
    assert.ok(preLlmHandler !== null);
    const stepSt = {
      loopKind: MC_BLUEPRINT_LOOP_KIND,
      scope: { config: { model: { params: { reasoningEffort: 'high' } } } },
      trigger: { meta: { mode: 'revise' } },
      reasoningEffort: 'low',
    };
    preLlmHandler(stepSt);
    assert.equal(stepSt.reasoningEffort, 'max', 'revise 也必须拉满 reasoningEffort=max');

    const uglyLegacySpec = {
      ...goodVal.spec,
      generatorCode: '/* UGLY_LEGACY_CODE_SHOULD_NOT_LEAK */ function generate() {}',
      asciiPreview: 'UGLY_LEGACY_ASCII_SHOULD_NOT_LEAK',
    };
    const preserveSmoker = { x: 2, y: 65, z: 2, role: 'furnishing', itemName: 'smoker', facing: 'south' };
    const ack = archCtrl.dispatchDesign({
      entityId: 'ent-renovate',
      id: 'pretty_cabin',
      mode: 'revise',
      scope: 'renovate',
      anchor: { x: 0, y: 64, z: 0 },
      terrainSummary: '平地翻修扩建厨房',
      prompt: '保留室内烟熏炉，彻底翻修屋顶与外立面为对称木石斜顶',
      existingSpec: uglyLegacySpec,
      preserveBlocks: [preserveSmoker],
    });
    assert.equal(ack.ok, true);
    await archCtrl.awaitIdle();
    assert.ok(finishedRes?.ok === true, `renovate 流程应成功提交: ${JSON.stringify(finishedRes)}`);
    assert.equal(capturedPrompt.includes('UGLY_LEGACY_CODE_SHOULD_NOT_LEAK'), false, 'renovate 绝不可把旧丑 generatorCode 注入设计师上下文');
    assert.equal(capturedPrompt.includes('UGLY_LEGACY_ASCII_SHOULD_NOT_LEAK'), false, 'renovate 绝不可把旧丑 asciiPreview 注入设计师上下文');
    assert.ok(capturedPrompt.includes('smoker'), 'renovate 必须将 preserveBlocks 清单传给设计师');
    assert.equal(draftResultPayload?.preview3dAttached, true, 'mc_blueprint_draft 必须挂载 3D 四宫格预览图');
    assert.equal(attachedImagesCount, 1, 'exec.attachImages 必须被调用挂载 PNG');
    assert.equal(draftResultPayload?.revisionDiff?.warning, undefined, 'renovate 正常重构屋顶/外墙且保留 preserveBlocks 时不应弹 >10% 恐吓警告');
  } finally {
    archDispose();
  }
});

// ---------------------------------------------------------------------------
// 27. 床头朝向防朝外全链路回归：蓝图质检硬拦 + place_utility/place_blocks 贴墙自动靠枕 + 感知 part=head 去重与朝外提示
// ---------------------------------------------------------------------------
await test('27. 床头靠墙全链路：蓝图反装硬拦截、place_utility/place_blocks 贴墙自动靠枕与本地感知床头朝外标注', async () => {
  // 25a. 蓝图质检：复现 home9x9 (东墙 x=867，南墙 z=-88) 把床放 (866,71,-89) facing="west"（床尾贴东墙、枕头朝屋内）须硬拦截
  const makeRoomBlocks = (bedSpec) => {
    const arr = [];
    for (let x = 861; x <= 867; x += 1) {
      for (let z = -93; z <= -88; z += 1) {
        arr.push({ x, y: 70, z, role: 'floor', itemName: 'birch_planks' });
        const edge = x === 861 || x === 867 || z === -93 || z === -88;
        if (edge) {
          for (let y = 71; y <= 73; y += 1) {
            if (x === 861 && z === -90 && y <= 72) continue;
            arr.push({ x, y, z, role: 'wall', itemName: 'birch_planks' });
          }
        }
        arr.push({ x, y: 74, z, role: 'roof', itemName: 'birch_planks' });
      }
    }
    arr.push({ x: 861, y: 71, z: -90, role: 'door', itemName: 'birch_door', facing: 'west' });
    arr.push(bedSpec);
    return arr;
  };
  const badBedVal = validateBlueprintDraft({
    id: 'bed_outward_bad',
    worldKey: 'w-bed25',
    label: '反装床测试',
    origin: { x: 864, y: 70, z: -90 },
    blocks: makeRoomBlocks({ x: 866, y: 71, z: -89, role: 'furnishing', itemName: 'light_gray_bed', facing: 'west' }),
  });
  assert.equal(badBedVal.ok, false, `床尾贴东墙、枕头朝西悬空必须被 validateBlueprintDraft 拦截: ${JSON.stringify(badBedVal)}`);
  assert.ok(
    badBedVal.errors.some((e) => e.includes('床头装反了') && e.includes('(865,71,-89)') && e.includes('facing="east"')),
    `错误文案应给出精确修正坐标与 facing="east": ${JSON.stringify(badBedVal.errors)}`,
  );

  const goodBedVal = validateBlueprintDraft({
    id: 'bed_wall_good',
    worldKey: 'w-bed25',
    label: '正确床头靠墙测试',
    origin: { x: 864, y: 70, z: -90 },
    blocks: makeRoomBlocks({ x: 865, y: 71, z: -89, role: 'furnishing', itemName: 'light_gray_bed', facing: 'east' }),
  });
  assert.equal(goodBedVal.ok, true, `床尾 (865,71,-89) facing="east"（枕头在 866 贴东墙）应通过质检: ${JSON.stringify(goodBedVal)}`);

  // 房间中央自由摆床（含床尾贴 1 格高储物桶/床尾箱的经典布局）完全放行，绝不误拦
  const centerBlocks = makeRoomBlocks({ x: 864, y: 71, z: -90, role: 'furnishing', itemName: 'light_gray_bed', facing: 'west' });
  centerBlocks.push({ x: 865, y: 71, z: -90, role: 'furnishing', itemName: 'barrel', facing: 'up' });
  const centerBedVal = validateBlueprintDraft({
    id: 'bed_center_free',
    worldKey: 'w-bed25',
    label: '房间中央自由摆床测试',
    origin: { x: 864, y: 70, z: -90 },
    blocks: centerBlocks,
  });
  assert.equal(centerBedVal.ok, true, `房间中央摆床与床尾放 1 格木桶应完全放行: ${JSON.stringify(centerBedVal)}`);
  const preview = renderBlueprintQuadPreview(goodBedVal.spec);
  const pngBuf = Buffer.from(preview.pngBase64, 'base64');
  assert.ok(pngBuf.length > 200 && preview.width === 768 && preview.height === 576, '3D 四宫格预览渲染双格带枕头床应正常出图');

  // 25b. place_utility 贴墙放床自动靠枕（显式反装 / 显式怼墙 / 省缺朝向 / keepExactFacing 显式豁免）
  const roomWorld = new Map();
  for (let x = 861; x <= 868; x += 1) {
    for (let z = -93; z <= -87; z += 1) {
      roomWorld.set(`${x},70,${z}`, makeBlock('birch_planks', x, 70, z));
      for (let y = 71; y <= 73; y += 1) {
        const isWall = x === 867 || z === -88;
        roomWorld.set(`${x},${y},${z}`, makeBlock(isWall ? 'birch_planks' : 'air', x, y, z));
      }
    }
  }
  const makeBedRoomApi = (botPos, placeCalls) => ({
    aborted: false,
    sleep: async () => {},
    sense: {
      vitals: async () => ({ health: 20, food: 20, position: { ...botPos } }),
      inventory: async () => ({ readable: true, emptySlots: 20, items: [{ name: 'light_gray_bed', count: 2 }], tools: [] }),
      findBlock: async () => ({ found: false }),
      inspectBlock: async ({ position }) => {
        const b = roomWorld.get(`${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`);
        if (!b) return { found: false };
        return { found: true, name: b.name, position, boundingBox: b.name === 'air' ? 'empty' : 'block' };
      },
      findSafeSpot: async ({ around }) => ({ found: true, position: { x: around.x - 1.5, y: around.y, z: around.z - 1.5 } }),
    },
    actions: {
      moveNear: async ({ position }) => { botPos.x = position.x; botPos.y = position.y; botPos.z = position.z; return { ok: true, outcome: 'success' }; },
      stopMove: async () => ({ ok: true }),
      place: async (args) => {
        placeCalls.push(args);
        return { ok: true, outcome: 'success', position: args.position };
      },
    },
  });

  // Case 1: 传靠墙角 (866,71,-89) + facing="west"（原截图反装调用）-> 自动反转为 foot=(865,71,-89), facing="east"（枕头在 866 贴东墙）
  {
    const calls = [];
    const res = await runPlaceUtilityBehavior(makeBedRoomApi({ x: 863.5, y: 71, z: -90.5 }, calls), {
      itemName: 'light_gray_bed',
      position: { x: 866, y: 71, z: -89 },
      facing: 'west',
      forcePlace: true,
    });
    assert.equal(res.ok, true, `反装自动翻转应成功: ${JSON.stringify(res)}`);
    assert.deepEqual(calls[0].position, { x: 865, y: 71, z: -89 });
    assert.equal(calls[0].facing, 'east');
    assert.deepEqual(res.bedHeadPosition, { x: 866, y: 71, z: -89 });
    assert.equal(res.pillowAutoAlignedToWall, true);
  }

  // Case 2: 传靠墙角 (866,71,-89) + facing="east"（模型把靠墙格当床头、面向墙体）-> 自动后退一格作床尾 (865,71,-89), facing="east"
  {
    const calls = [];
    const res = await runPlaceUtilityBehavior(makeBedRoomApi({ x: 863.5, y: 71, z: -90.5 }, calls), {
      itemName: 'light_gray_bed',
      position: { x: 866, y: 71, z: -89 },
      facing: 'east',
      forcePlace: true,
    });
    assert.equal(res.ok, true);
    assert.deepEqual(calls[0].position, { x: 865, y: 71, z: -89 });
    assert.equal(calls[0].facing, 'east');
    assert.deepEqual(res.bedHeadPosition, { x: 866, y: 71, z: -89 });
    assert.equal(res.pillowAutoAlignedToWall, true);
  }

  // Case 3: 传靠墙角 (866,71,-89) 不传 facing -> 自动把枕头放在 (866,71,-89) 贴墙
  {
    const calls = [];
    const res = await runPlaceUtilityBehavior(makeBedRoomApi({ x: 863.5, y: 71, z: -89.5 }, calls), {
      itemName: 'light_gray_bed',
      position: { x: 866, y: 71, z: -89 },
      forcePlace: true,
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.bedHeadPosition, { x: 866, y: 71, z: -89 });
    assert.ok(calls[0].facing === 'east' || calls[0].facing === 'south', `贴东南墙角自动放床应枕头贴东墙或南墙 (got ${calls[0].facing})`);
  }

  // Case 4: 显式 keepExactFacing: true 时严格尊重调用方原样放床
  {
    const calls = [];
    const res = await runPlaceUtilityBehavior(makeBedRoomApi({ x: 863.5, y: 71, z: -90.5 }, calls), {
      itemName: 'light_gray_bed',
      position: { x: 866, y: 71, z: -89 },
      facing: 'west',
      keepExactFacing: true,
      forcePlace: true,
    });
    assert.equal(res.ok, true);
    assert.deepEqual(calls[0].position, { x: 866, y: 71, z: -89 });
    assert.equal(calls[0].facing, 'west');
  }

  // Case 5: 房间中央放床（即使床尾紧贴 1 格高木桶，背后无 >=2 格高实体墙）严格按原坐标与原朝向放，绝不擅自翻转
  {
    const centerMap = new Map(roomWorld);
    centerMap.set('865,71,-90', makeBlock('barrel', 865, 71, -90));
    const calls = [];
    const centerApi = makeBedRoomApi({ x: 862.5, y: 71, z: -90.5 }, calls);
    centerApi.sense.inspectBlock = async ({ position }) => {
      const b = centerMap.get(`${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`);
      if (!b) return { found: false };
      return { found: true, name: b.name, position, boundingBox: b.name === 'air' ? 'empty' : 'block' };
    };
    const res = await runPlaceUtilityBehavior(centerApi, {
      itemName: 'light_gray_bed',
      position: { x: 864, y: 71, z: -90 },
      facing: 'west',
      forcePlace: true,
    });
    assert.equal(res.ok, true);
    assert.deepEqual(calls[0].position, { x: 864, y: 71, z: -90 });
    assert.equal(calls[0].facing, 'west');
    assert.equal(res.pillowAutoAlignedToWall, undefined);
  }

  // 25c. place_blocks 放床同样支持贴墙自动靠枕
  {
    const calls = [];
    const res = await runPlaceBlocksBehavior(makeBedRoomApi({ x: 863.5, y: 71, z: -90.5 }, calls), {
      blocks: [{ x: 866, y: 71, z: -89, itemName: 'light_gray_bed', facing: 'west' }],
    });
    assert.equal(res.ok, true, `place_blocks 放床自动靠枕应成功: ${JSON.stringify(res)}`);
    assert.deepEqual(calls[0].position, { x: 865, y: 71, z: -89 });
    assert.equal(calls[0].facing, 'east');
  }

  // 25d. 本地感知 (local-geometry)：正确按 MC 1.21.1 part=head 去重为 1 个床标记，并识别床头朝外标注 [床头朝西·床头朝外]
  {
    const badGeoMap = new Map(roomWorld);
    badGeoMap.set('866,71,-89', makeBlock('light_gray_bed', 866, 71, -89, { props: { facing: 'west', part: 'foot' } }));
    badGeoMap.set('865,71,-89', makeBlock('light_gray_bed', 865, 71, -89, { props: { facing: 'west', part: 'head' } }));
    const obsPos = { x: 864.5, y: 71, z: -90.5 };
    const badBot = makeTerrainBot(badGeoMap, obsPos);
    const badSnap = sampleLocalGeometry(badBot, obsPos, { radius: 5 });
    const badBeds = badSnap.artificialMarkers.filter((m) => m.kind === 'bed');
    assert.equal(badBeds.length, 1, `MC 1.21.1 part=head 应正确去重为 1 个床标记: ${JSON.stringify(badBeds)}`);
    assert.equal(badBeds[0].bedHeadFacingOutward, true);
    const badText = formatLocalGeometryViewLine(badSnap) ?? '';
    assert.ok(badText.includes('[床头朝西·床头朝外]'), `床尾贴墙床头悬空时视野应清晰提示床头朝外: ${badText}`);

    const goodGeoMap = new Map(roomWorld);
    goodGeoMap.set('865,71,-89', makeBlock('light_gray_bed', 865, 71, -89, { props: { facing: 'east', part: 'foot' } }));
    goodGeoMap.set('866,71,-89', makeBlock('light_gray_bed', 866, 71, -89, { props: { facing: 'east', part: 'head' } }));
    const goodBot = makeTerrainBot(goodGeoMap, obsPos);
    const goodSnap = sampleLocalGeometry(goodBot, obsPos, { radius: 5 });
    const goodBeds = goodSnap.artificialMarkers.filter((m) => m.kind === 'bed');
    assert.equal(goodBeds.length, 1);
    assert.equal(goodBeds[0].bedHeadFacingOutward, undefined);
    const goodText = formatLocalGeometryViewLine(goodSnap) ?? '';
    assert.ok(goodText.includes('[床头朝东]') && !goodText.includes('床头朝外'), `正确床头贴墙时应显示 [床头朝东] 且不误报朝外: ${goodText}`);
  }
});

// -------------------------------------------------------------------------
// 26. blueprintReasoningEffort 配置项：Schema 暴露 + inherit/显式档位/none 总开关生效
// -------------------------------------------------------------------------
await test('26. blueprintReasoningEffort 支持在 MC 插件配置栏显式配置并准确作用于蓝图设计 step/pre-llm', async () => {
  assert.equal(DEFAULT_BLUEPRINT_REASONING_EFFORT, 'max');
  assert.equal(resolveMcPluginConfig().blueprintReasoningEffort, 'max');
  assert.equal(resolveMcPluginConfig({ blueprintReasoningEffort: 'inherit' }).blueprintReasoningEffort, 'inherit');
  assert.equal(resolveMcPluginConfig({ blueprintReasoningEffort: 'medium' }).blueprintReasoningEffort, 'medium');
  assert.equal(resolveMcPluginConfig({ blueprintReasoningEffort: 'invalid' }).blueprintReasoningEffort, 'max');
  assert.ok(
    MC_PLUGIN_CONFIG_SCHEMA.properties.blueprintReasoningEffort,
    'MC_PLUGIN_CONFIG_SCHEMA 应暴露 blueprintReasoningEffort 配置项',
  );
  assert.equal(
    JSON.stringify(MC_PLUGIN_CONFIG_SCHEMA).includes('副脑'),
    false,
    'MC 插件配置 Schema 不得出现「副脑」字样',
  );

  let configuredEffort = 'max';
  let preLlmHandler = null;
  const mockScope = {
    entityId: 'ent-bp-effort',
    config: { model: { params: { reasoningEffort: 'low' } } },
    ctx: {
      on: (ev, fn) => {
        if (ev === 'step/pre-llm') preLlmHandler = fn;
        return () => {};
      },
    },
    loops: { runOnce: async () => ({ status: 'completed', text: '', stepsUsed: 0 }) },
  };
  const mockCtx = {
    kernel: { gate: { running: true } },
    tools: { register: () => () => {}, restrict: () => () => {} },
    prompts: { section: () => () => {} },
    entities: {
      get: () => mockScope,
      onAttach: (fn) => {
        const detach = fn(mockScope);
        return () => detach?.();
      },
    },
  };
  const { dispose } = registerMcBlueprintArchitect(mockCtx, {
    getEntityBlueprintRuntimeContext: () => null,
    commitDesignedBlueprint: async (_eid, spec) => ({ ok: true, spec }),
    notifyBlueprintDesignFinished: () => {},
    getBlueprintReasoningEffort: () => configuredEffort,
  });
  try {
    assert.ok(typeof preLlmHandler === 'function');

    // 1) 默认 max：伙伴主设置 low 时覆写为 max
    const s1 = { loopKind: MC_BLUEPRINT_LOOP_KIND, scope: mockScope, reasoningEffort: 'low' };
    preLlmHandler(s1);
    assert.equal(s1.reasoningEffort, 'max');

    // 2) 配置 medium：覆写为 medium
    configuredEffort = 'medium';
    const s2 = { loopKind: MC_BLUEPRINT_LOOP_KIND, scope: mockScope, reasoningEffort: 'low' };
    preLlmHandler(s2);
    assert.equal(s2.reasoningEffort, 'medium');

    // 3) 配置 inherit：完全跟随伙伴主设置 low
    configuredEffort = 'inherit';
    const s3 = { loopKind: MC_BLUEPRINT_LOOP_KIND, scope: mockScope, reasoningEffort: 'max' };
    preLlmHandler(s3);
    assert.equal(s3.reasoningEffort, 'low');

    // 4) 伙伴主设置为 none 时尊重关闭总开关，不强开高思考
    configuredEffort = 'max';
    const noneScope = { ...mockScope, config: { model: { params: { reasoningEffort: 'none' } } } };
    const s4 = { loopKind: MC_BLUEPRINT_LOOP_KIND, scope: noneScope, reasoningEffort: 'none' };
    preLlmHandler(s4);
    assert.equal(s4.reasoningEffort, 'none');

    // 5) 非蓝图循环不受影响
    const s5 = { loopKind: 'main', scope: mockScope, reasoningEffort: 'low' };
    preLlmHandler(s5);
    assert.equal(s5.reasoningEffort, 'low');
  } finally {
    dispose();
  }
});

await test('28. 同世界共享蓝图库、历史实体蓝图无损迁入、双人空间分区认领、团队方块互认与防抽梯协同施工', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mc33-cobuild-'));
  try {
    // 28a. 历史单实体目录蓝图自动无损迁入同世界共享库 + 世界严格隔离 + 删除后不复活
    const legacyStore = new BlueprintStore({ dataDir: dir, sharedByWorld: false });
    const makeSampleSpec = (id, worldKey, label, x0 = 0) => {
      const val = validateBlueprintDraft({
        id,
        worldKey,
        label,
        origin: { x: x0, y: 64, z: 0 },
        blocks: [
          { x: x0, y: 64, z: 0, role: 'floor', itemName: 'oak_planks' },
          { x: x0 + 1, y: 64, z: 0, role: 'floor', itemName: 'oak_planks' },
          { x: x0 + 2, y: 64, z: 0, role: 'floor', itemName: 'oak_planks' },
          { x: x0 + 3, y: 64, z: 0, role: 'floor', itemName: 'oak_planks' },
        ],
      });
      assert.equal(val.ok, true);
      return val.spec;
    };

    const legacyAlpha = makeSampleSpec('home_shared', 'world_alpha', '旧实体小屋', 0);
    const legacyBeta = makeSampleSpec('other_server_hut', 'world_beta', '另一服小屋', 20);
    await legacyStore.save('ent_deepseek', legacyAlpha);
    await legacyStore.save('ent_deepseek', legacyBeta);

    const sharedStore = new BlueprintStore({ dataDir: dir, sharedByWorld: true });
    assert.equal(sharedStore.isSharedByWorld, true);

    // 另一位伙伴 ent_gemini 在同一 world_alpha 下立即可见 DeepSeek 的旧蓝图，且与 world_beta 严格隔离
    const geminiListAlpha = await sharedStore.list('ent_gemini', 'world_alpha');
    assert.equal(geminiListAlpha.blueprints.length, 1);
    assert.equal(geminiListAlpha.blueprints[0]?.id, 'home_shared');
    assert.equal(geminiListAlpha.blueprints[0]?.authorEntityId, 'ent_deepseek');
    assert.equal(geminiListAlpha.blueprints[0]?.revision, 1);

    const geminiListBeta = await sharedStore.list('ent_gemini', 'world_beta');
    assert.equal(geminiListBeta.blueprints.length, 1);
    assert.equal(geminiListBeta.blueprints[0]?.id, 'other_server_hut');

    // DeepSeek 修订保存 -> revision 自动递增至 2，Gemini 立即读到最新 revision 2
    const revisedSpec = {
      ...legacyAlpha,
      label: '旧实体小屋·双人扩建版',
      authorName: 'DeepSeek',
      updatedAt: new Date(Date.now() + 1000).toISOString(),
    };
    const saveRev = await sharedStore.save('ent_deepseek', revisedSpec);
    assert.equal(saveRev.ok, true);
    assert.equal(saveRev.spec.revision, 2);
    const geminiFetched = await sharedStore.get('ent_gemini', 'home_shared', 'world_alpha');
    assert.equal(geminiFetched?.label, '旧实体小屋·双人扩建版');
    assert.equal(geminiFetched?.authorName, 'DeepSeek');
    assert.equal(geminiFetched?.revision, 2);

    // 删除后重启重新实例化共享库，不得从旧实体文件把已删蓝图复活
    const delRes = await sharedStore.remove('ent_gemini', 'home_shared', 'world_alpha');
    assert.equal(delRes.removed, true);
    const sharedStoreReloaded = new BlueprintStore({ dataDir: dir, sharedByWorld: true });
    assert.equal(await sharedStoreReloaded.get('ent_deepseek', 'home_shared', 'world_alpha'), null);
    assert.ok(await sharedStoreReloaded.get('ent_deepseek', 'other_server_hut', 'world_beta'));

    // 28b. BlueprintCoBuildCoordinator：同点起步两端分区无重叠 + 租约过期自动释放 + 防抽梯判定
    let fakeNow = 10_000;
    const coord = new BlueprintCoBuildCoordinator({
      now: () => fakeNow,
      claimTtlMs: 15_000,
      builderTtlMs: 30_000,
    });
    const candidates12 = Array.from({ length: 12 }, (_, i) => ({
      key: `${i},64,0`,
      x: i,
      y: 64,
      z: 0,
      role: 'floor',
    }));
    coord.enterBuilder('world_alpha', 'coop_hall', 'ent_a', 'DeepSeek', { x: 5.5, y: 64, z: 2.5 });
    coord.enterBuilder('world_alpha', 'coop_hall', 'ent_b', 'GeminiCat', { x: 5.5, y: 64, z: 2.5 });

    const claimA = coord.claimBatch({
      worldKey: 'world_alpha',
      blueprintId: 'coop_hall',
      entityId: 'ent_a',
      username: 'DeepSeek',
      selfPos: { x: 5.5, y: 64, z: 2.5 },
      candidates: candidates12,
    });
    const claimB = coord.claimBatch({
      worldKey: 'world_alpha',
      blueprintId: 'coop_hall',
      entityId: 'ent_b',
      username: 'GeminiCat',
      selfPos: { x: 5.5, y: 64, z: 2.5 },
      candidates: candidates12,
    });
    assert.equal(claimA.coBuildActive, true);
    assert.equal(claimB.coBuildActive, true);
    assert.ok(claimA.claimedKeys.length >= 4 && claimB.claimedKeys.length >= 4);
    const setA = new Set(claimA.claimedKeys);
    const overlap = claimB.claimedKeys.filter((k) => setA.has(k));
    assert.equal(overlap.length, 0, '双人同层并发认领必须零重叠');
    const meanXA =
      claimA.claimedKeys.reduce((acc, k) => acc + Number(k.split(',')[0]), 0) / claimA.claimedKeys.length;
    const meanXB =
      claimB.claimedKeys.reduce((acc, k) => acc + Number(k.split(',')[0]), 0) / claimB.claimedKeys.length;
    assert.ok(Math.abs(meanXA - meanXB) >= 4, `双人作业区应稳定分居两端 (meanXA=${meanXA}, meanXB=${meanXB})`);

    // 防抽梯：B 仍在施工时 A 不可自动拆脚手架；B 离开后立即放行
    assert.equal(coord.canAutoCleanScaffolds('world_alpha', 'coop_hall', 'ent_a').allowed, false);
    // 超过 claimTtlMs 后 A 掉线认领自动释放
    fakeNow += 16_000;
    const claimBAfterExpiry = coord.claimBatch({
      worldKey: 'world_alpha',
      blueprintId: 'coop_hall',
      entityId: 'ent_b',
      username: 'GeminiCat',
      selfPos: { x: 0.5, y: 64, z: 1.5 },
      candidates: candidates12.slice(0, 4),
    });
    assert.ok(claimBAfterExpiry.claimedKeys.length > 0, '过期租约后同伴可接手剩余方块');
    coord.leaveBuilder('world_alpha', 'coop_hall', 'ent_b');
    assert.equal(coord.canAutoCleanScaffolds('world_alpha', 'coop_hall', 'ent_a').allowed, true);

    // 28c. build_blueprint.js 协同施工全链路：跳过同伴刚放好的格 + 同伴未完工时延迟拆脚手架（防抽梯）
    {
      let partnerStillActive = true;
      let reclaimCalls = 0;
      const worldPlaced = new Set(['1,64,0']); // 模拟同伴刚放好 (1,64,0)
      const bpBlocks = [
        { x: 0, y: 64, z: 0, role: 'floor', itemName: 'oak_planks' },
        { x: 1, y: 64, z: 0, role: 'floor', itemName: 'oak_planks' },
      ];
      const placedBySelf = [];
      const mockApi = {
        aborted: false,
        sense: {
          vitals: async () => ({ position: { x: 0.5, y: 64, z: 1.5 } }),
          inventory: async () => ({ readable: true, items: [{ name: 'oak_planks', count: 16 }] }),
          inspectBlock: async ({ position }) => {
            const k = `${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`;
            return worldPlaced.has(k)
              ? { found: true, name: 'oak_planks', boundingBox: 'block' }
              : { found: true, name: 'air', boundingBox: 'empty' };
          },
          blueprintStore: async (a) => {
            if (a.action === 'verify') {
              const missing = bpBlocks.filter((b) => !worldPlaced.has(`${b.x},${b.y},${b.z}`));
              return {
                ok: true,
                blueprint: {
                  id: 'coop_deck',
                  label: '协同木台',
                  bounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 1, y: 64, z: 0 } },
                  blocks: bpBlocks,
                },
                report: {
                  summary: {
                    state: missing.length === 0 ? 'intact' : 'in_progress',
                    intactCount: bpBlocks.length - missing.length,
                    checkedBlocks: bpBlocks.length,
                    totalBlocks: bpBlocks.length,
                    missingCount: missing.length,
                  },
                  missing,
                  wrongBlocks: [],
                  blockedAir: [],
                  materialShortfall: {},
                },
              };
            }
            if (a.action === 'cobuild_claim') {
              return {
                ok: true,
                coBuild: true,
                coBuildActive: true,
                claimedKeys: a.candidates.map((c) => c.key),
                partnerClaimedKeys: [],
                activeBuilders: [
                  { entityId: 'ent_a', username: 'DeepSeek' },
                  ...(partnerStillActive ? [{ entityId: 'ent_b', username: 'GeminiCat' }] : []),
                ],
                otherActiveBuilders: partnerStillActive ? [{ entityId: 'ent_b', username: 'GeminiCat' }] : [],
                deferredAllToPartners: false,
              };
            }
            if (a.action === 'cobuild_status') {
              return {
                ok: true,
                coBuild: true,
                activeBuilders: partnerStillActive ? [{ entityId: 'ent_b', username: 'GeminiCat' }] : [],
                otherActiveBuilders: partnerStillActive ? [{ entityId: 'ent_b', username: 'GeminiCat' }] : [],
                canAutoCleanScaffolds: !partnerStillActive,
                activeClaimsCount: 0,
              };
            }
            if (a.action === 'scaffolds') {
              return {
                ok: true,
                totalCount: 2,
                columnCount: 1,
                columns: [{ x: 2, z: 0, minY: 64, maxY: 65, height: 2, blockNames: ['cobblestone'], inReservedAir: false, distance: 2 }],
                positions: [{ x: 2, y: 64, z: 0 }, { x: 2, y: 65, z: 0 }],
                summaryCn: '当前共有 2 格自搭脚手架',
              };
            }
            return { ok: true };
          },
        },
        actions: {
          moveNear: async () => ({ ok: true, outcome: 'success' }),
          place: async ({ position }) => {
            const k = `${position.x},${position.y},${position.z}`;
            placedBySelf.push(k);
            worldPlaced.add(k);
            return { ok: true, outcome: 'success' };
          },
          reclaimScaffolds: async () => {
            reclaimCalls += 1;
            return { ok: true, outcome: 'success', reclaimedCount: 2, remainingPositions: [] };
          },
          manageBlueprint: async (a) => {
            if (a.action === 'cobuild_enter') {
              return {
                ok: true,
                outcome: 'success',
                coBuild: true,
                otherActiveBuilders: partnerStillActive ? [{ entityId: 'ent_b', username: 'GeminiCat' }] : [],
              };
            }
            if (a.action === 'cobuild_leave') {
              return { ok: true, outcome: 'success', coBuild: true };
            }
            return {
              ok: true,
              outcome: 'success',
              report: {
                summary: { state: 'intact', intactCount: 2, checkedBlocks: 2, totalBlocks: 2, missingCount: 0 },
                missing: [],
                wrongBlocks: [],
                blockedAir: [],
                materialShortfall: {},
              },
            };
          },
        },
      };

      const resWhilePartnerBusy = await runBuildBlueprintBehavior(mockApi, { id: 'coop_deck' });
      assert.equal(resWhilePartnerBusy.ok, true);
      assert.deepEqual(placedBySelf, ['0,64,0'], '同伴已实景放好的 (1,64,0) 应自动跳过不重复放置');
      assert.deepEqual(resWhilePartnerBusy.coBuilders, ['GeminiCat']);
      assert.deepEqual(resWhilePartnerBusy.scaffoldsDeferredForCoBuilders, ['GeminiCat']);
      assert.equal(reclaimCalls, 0, '同伴仍在施工时严禁自动拆除脚手架抽梯');
      assert.ok(String(resWhilePartnerBusy.scaffoldNote || '').includes('避免抽梯'));

      // 同伴离开后，最后完工者自动清理脚手架
      partnerStillActive = false;
      const resAfterPartnerLeft = await runBuildBlueprintBehavior(mockApi, { id: 'coop_deck' });
      assert.equal(resAfterPartnerLeft.ok, true);
      assert.ok(reclaimCalls >= 1, '最后一位完工后应正常自动清理脚手架');
    }

    // 28d. 双 CharacterRuntime 共享蓝图库 + 团队方块互认（不误报为主人改建）+ 同伴方块更新不污染 playerModified
    {
      const worldMap = new Map();
      for (let x = -4; x <= 6; x++) {
        for (let z = -4; z <= 4; z++) {
          worldMap.set(`${x},63,${z}`, makeBlock('stone', x, 63, z));
          for (let y = 64; y <= 68; y++) {
            worldMap.set(`${x},${y},${z}`, makeBlock('air', x, y, z));
          }
        }
      }
      const makeDualBot = (username, pos, otherPlayers) => {
        const em = new EventEmitter();
        return Object.assign(em, {
          username,
          version: '1.21.4',
          entity: {
            id: username === 'DeepSeek' ? 1 : 2,
            position: { ...pos },
            velocity: { x: 0, y: 0, z: 0 },
            yaw: 0,
            pitch: 0,
            onGround: true,
            isInWater: false,
          },
          physics: { gravity: 0.08 },
          health: 20,
          food: 20,
          game: { dimension: 'overworld', gameMode: 'survival' },
          time: { timeOfDay: 2000 },
          entities: {},
          players: otherPlayers,
          inventory: { items: () => [] },
          heldItem: null,
          blockAt: (p) => worldMap.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? null,
          quit: () => {},
          end: () => {},
        });
      };

      const sharedBotA = makeDualBot('DeepSeek', { x: 0.5, y: 64, z: 2.5 }, {
        DeepSeek: { username: 'DeepSeek', entity: { position: { x: 0.5, y: 64, z: 2.5 } } },
        GeminiCat: { username: 'GeminiCat', entity: { position: { x: 3.5, y: 64, z: 2.5 } } },
      });
      const sharedBotB = makeDualBot('GeminiCat', { x: 3.5, y: 64, z: 2.5 }, {
        DeepSeek: { username: 'DeepSeek', entity: { position: { x: 0.5, y: 64, z: 2.5 } } },
        GeminiCat: { username: 'GeminiCat', entity: { position: { x: 3.5, y: 64, z: 2.5 } } },
      });

      const connA = new McConnection(
        { host: '127.0.0.1', port: 25565, username: 'DeepSeek', offlineMode: true, viewDistance: 32 },
        async () => sharedBotA,
      );
      const connB = new McConnection(
        { host: '127.0.0.1', port: 25565, username: 'GeminiCat', offlineMode: true, viewDistance: 32 },
        async () => sharedBotB,
      );
      await connA.connect();
      await connB.connect();

      const runner = new WorkerScriptRunner();
      const scriptStore = new BehaviorScriptStore({ dataDir: dir, validator: runner });
      const dualStore = new BlueprintStore({ dataDir: dir, sharedByWorld: true });
      const dualCoord = new BlueprintCoBuildCoordinator();
      const reflex = new McReflexChannels();
      const narrative = new McNarrativeTracker();

      let rtBRef = null;
      const rtA = new CharacterRuntime({
        entityId: 'ent-dual-a',
        username: 'DeepSeek',
        host: '127.0.0.1',
        port: 25565,
        connection: connA,
        haltBarrier: new PerEntityHaltBarrier('ent-dual-a'),
        reflexChannels: reflex,
        narrative,
        scriptRunner: runner,
        scriptStore,
        blueprintStore: dualStore,
        blueprintCoBuild: dualCoord,
        onWorldBlueprintsChanged: (wk) => {
          void rtBRef?.refreshSharedBlueprints(wk);
        },
        defaultViewDistance: 32,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 5000,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 0,
        now: () => Date.now(),
      });
      const rtB = new CharacterRuntime({
        entityId: 'ent-dual-b',
        username: 'GeminiCat',
        host: '127.0.0.1',
        port: 25565,
        connection: connB,
        haltBarrier: new PerEntityHaltBarrier('ent-dual-b'),
        reflexChannels: reflex,
        narrative,
        scriptRunner: runner,
        scriptStore,
        blueprintStore: dualStore,
        blueprintCoBuild: dualCoord,
        onWorldBlueprintsChanged: (wk) => {
          void rtA.refreshSharedBlueprints(wk);
        },
        defaultViewDistance: 32,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 5000,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 0,
        now: () => Date.now(),
      });
      rtBRef = rtB;

      try {
        const wk = rtA.currentWorldKey();
        assert.equal(wk, rtB.currentWorldKey());
        const bpDraft = validateBlueprintDraft({
          id: 'twin_patio',
          worldKey: wk,
          label: '双人露台',
          origin: { x: 0, y: 64, z: 0 },
          blocks: [
            { x: 0, y: 64, z: 0, role: 'floor', itemName: 'oak_planks' },
            { x: 1, y: 64, z: 0, role: 'floor', itemName: 'oak_planks' },
            { x: 2, y: 64, z: 0, role: 'floor', itemName: 'oak_planks' },
          ],
        });
        assert.equal(bpDraft.ok, true);

        // DeepSeek 提交蓝图 -> Gemini 立刻能在 list 里看到并附带 authorName='DeepSeek' & sharedWorld=true
        const commitRes = await rtA.commitDesignedBlueprint(bpDraft.spec);
        assert.equal(commitRes.ok, true);
        const listB = await rtB.handleBlueprintTool({ op: 'list' });
        assert.equal(listB.ok, true);
        assert.equal(listB.sharedWorld, true);
        const twinEntry = listB.blueprints.find((b) => b.id === 'twin_patio');
        assert.ok(twinEntry, 'Gemini 必须立即可见 DeepSeek 刚提交的共享蓝图');
        assert.equal(twinEntry.authorName, 'DeepSeek');
        assert.equal(twinEntry.revision, 1);

        // 模拟 DeepSeek 放错一块石砖在 (0,64,0)（团队自放）：Gemini 体检时必须归为可修 wrongBlocks，而非误判为主人改建 playerModified！
        worldMap.set('0,64,0', makeBlock('stone_bricks', 0, 64, 0));
        worldMap.set('1,64,0', makeBlock('oak_planks', 1, 64, 0));
        dualCoord.recordTeamPlacedBlock(wk, { x: 0, y: 64, z: 0 }, 'stone_bricks', 'ent-dual-a');
        dualCoord.recordTeamPlacedBlock(wk, { x: 1, y: 64, z: 0 }, 'oak_planks', 'ent-dual-a');

        const verifyB = await rtB.handleBlueprintTool({ op: 'verify', id: 'twin_patio' });
        assert.equal(verifyB.ok, true);
        assert.equal(verifyB.playerModifiedCount ?? 0, 0, '同伴放的方块绝不能被误判为主人实景改建');
        assert.equal(verifyB.wrongBlocksCount, 1, '同伴放错的材质应正常进入 wrongBlocks 便于协作修正');

        // 对照：若主人把 (2,64,0) 改成石砖（非团队账本记录），Gemini 体检必须照常保护为主人改建！
        worldMap.set('2,64,0', makeBlock('stone_bricks', 2, 64, 0));
        const verifyWithHuman = await rtB.handleBlueprintTool({ op: 'verify', id: 'twin_patio' });
        assert.equal(verifyWithHuman.playerModifiedCount, 1, '真正的人类主人改建仍须保持 100% 保护');
      } finally {
        await rtA.dispose();
        await rtB.dispose();
        await connA.disconnect().catch(() => {});
        await connB.disconnect().catch(() => {});
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test('29. 精准半砖/上下半块放置：优先整块实心依附、防同材质半砖合并成 double、多候选依附面回退与 place_blocks schema 透传', async () => {
  const ctx = { checkAlive: () => ({ ok: true }), remainingMs: 5000, signal: new AbortController().signal };

  // 29a. 精准复现跨河石砖桥边角：(827,66,-88) 放下半砖时，北侧是同材质上半砖(827,66,-89)、南侧是楼梯、西侧是整块石砖(826,66,-88)
  {
    const blocks = new Map();
    blocks.set('827,66,-89', makeBlock('stone_brick_slab', 827, 66, -89, { props: { type: 'top' } }));
    blocks.set('827,66,-87', makeBlock('stone_brick_stairs', 827, 66, -87, { props: { facing: 'west', half: 'bottom' } }));
    blocks.set('826,66,-88', makeBlock('stone_bricks', 826, 66, -88));
    blocks.set('827,66,-88', makeBlock('air', 827, 66, -88));

    const calls = [];
    const bot = {
      entity: { position: { x: 828.5, y: 66, z: -87.5 } },
      heldItem: { name: 'stone_brick_slab', count: 8 },
      blockAt: (p) => blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? null,
      _placeBlockWithOptions: async (ref, face, opts) => {
        calls.push({ refPos: { ...ref.position }, face: { ...face }, opts });
        const tx = ref.position.x + face.x;
        const ty = ref.position.y + face.y;
        const tz = ref.position.z + face.z;
        blocks.set(`${tx},${ty},${tz}`, makeBlock('stone_brick_slab', tx, ty, tz, { props: { type: opts.half } }));
      },
      placeBlock: async () => {
        throw new Error('should use _placeBlockWithOptions for half');
      },
    };

    const res = await placeBlock(bot)({ placePos: { x: 827, y: 66, z: -88 }, half: 'bottom' }, ctx);
    assert.equal(res.outcome, 'success');
    assert.equal(calls.length, 1);
    assert.deepEqual(
      calls[0].refPos,
      { x: 826, y: 66, z: -88 },
      '必须跳过北侧同材质上半砖与南侧楼梯，优先依附西侧整块实心石砖',
    );
    assert.equal(calls[0].opts.half, 'bottom');
    assert.equal(res.output?.actualProperties?.type, 'bottom');
  }

  // 29b. 四周仅存在同材质上半砖时放下半砖：宁可明确拦截，绝不触发 MC 双层合并把邻居半砖改坏
  {
    const blocks = new Map();
    blocks.set('827,66,-89', makeBlock('stone_brick_slab', 827, 66, -89, { props: { type: 'top' } }));
    blocks.set('827,66,-88', makeBlock('air', 827, 66, -88));
    let called = false;
    const bot = {
      entity: { position: { x: 828.5, y: 66, z: -87.5 } },
      heldItem: { name: 'stone_brick_slab', count: 4 },
      blockAt: (p) => blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? null,
      _placeBlockWithOptions: async () => {
        called = true;
      },
      placeBlock: async () => {
        called = true;
      },
    };
    const res = await placeBlock(bot)({ placePos: { x: 827, y: 66, z: -88 }, half: 'bottom' }, ctx);
    assert.equal(res.outcome, 'failure');
    assert.equal(called, false, '不得点击会触发 type=double 合并的同材质半砖面');
    assert.ok(String(res.reason || '').includes('合并'), `应提示双层合并避让，实际: ${res.reason}`);
  }

  // 29c. 显式 supportSide + 多候选依附面自动回退
  {
    const blocks = new Map();
    blocks.set('0,64,-1', makeBlock('stone_bricks', 0, 64, -1)); // north（首次模拟服务端拒放）
    blocks.set('-1,64,0', makeBlock('stone_bricks', -1, 64, 0)); // west（二次自动回退成功）
    blocks.set('0,64,0', makeBlock('air', 0, 64, 0));
    const triedRefs = [];
    const bot = {
      entity: { position: { x: 1.5, y: 64, z: 1.5 } },
      heldItem: { name: 'stone_brick_slab', count: 4 },
      blockAt: (p) => blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? null,
      _placeBlockWithOptions: async (ref, face, opts) => {
        triedRefs.push({ x: ref.position.x, y: ref.position.y, z: ref.position.z });
        if (ref.position.z === -1) return; // 模拟首个依附面目标格仍为空气
        blocks.set('0,64,0', makeBlock('stone_brick_slab', 0, 64, 0, { props: { type: opts.half } }));
      },
      placeBlock: async () => {},
    };
    const fallbackRes = await placeBlock(bot)({ placePos: { x: 0, y: 64, z: 0 }, half: 'top' }, ctx);
    assert.equal(fallbackRes.outcome, 'success');
    assert.equal(triedRefs.length, 2, '首个依附面未落块时应自动切换下一个候选实心面重试');
    assert.deepEqual(triedRefs[1], { x: -1, y: 64, z: 0 });
    assert.equal(fallbackRes.output?.actualProperties?.type, 'top');

    // 显式指定 supportSide='below' 与 half='top' 冲突应明确报错
    blocks.set('0,64,0', makeBlock('air', 0, 64, 0));
    const badSide = await placeBlock(bot)(
      { placePos: { x: 0, y: 64, z: 0 }, half: 'top', supportSide: 'below' },
      ctx,
    );
    assert.equal(badSide.outcome, 'failure');
    assert.ok(String(badSide.reason || '').includes('不兼容'));
  }

  // 29d. place_blocks schema 明确暴露 half/facing/axis/face/supportSide 且支持中文半块别名透传
  {
    const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b]));
    const pbMeta = builtins.get('place_blocks')?.meta?.params;
    assert.ok(pbMeta?.half && pbMeta?.facing && pbMeta?.axis && pbMeta?.face && pbMeta?.supportSide);

    const captured = [];
    const mockApi = {
      aborted: false,
      sense: {
        vitals: async () => ({ position: { x: 1.5, y: 64, z: 1.5 } }),
        inventory: async () => ({ readable: true, items: [{ name: 'stone_brick_slab', count: 8 }] }),
        inspectBlock: async () => ({ found: true, name: 'air', boundingBox: 'empty' }),
      },
      actions: {
        place: async (args) => {
          captured.push(args);
          return { ok: true, outcome: 'success', actualProperties: { type: args.half } };
        },
      },
    };
    const pbRes = await runPlaceBlocksBehavior(mockApi, {
      blocks: [
        { x: 0, y: 64, z: 0, itemName: 'stone_brick_slab', half: '上半砖', supportSide: '西' },
        { x: 1, y: 64, z: 0, itemName: 'stone_brick_slab', half: 'bottom', supportSide: 'below' },
      ],
    });
    assert.equal(pbRes.ok, true);
    assert.equal(captured.length, 2);
    assert.equal(captured[0].half, 'top');
    assert.equal(captured[0].supportSide, 'west');
    assert.equal(captured[1].half, 'bottom');
    assert.equal(captured[1].supportSide, 'below');
  }
});

await test('30. 蓝图修补与显式坐标拆改允许手长内隔方块挖掘（allowOccluded），野外按名挖矿仍保持防透视视线校验', async () => {
  const ctx = { checkAlive: () => ({ ok: true }), remainingMs: 4000, signal: new AbortController().signal };
  const blocks = new Map();
  // 站 (822.5, 63, -89.5)，前方 (823,64,-88) 被整面石砖墙遮挡，背后 (823,63,-87) 为埋在桥墩里的泥土
  for (let y = 62; y <= 66; y++) {
    for (let x = 822; x <= 825; x++) {
      blocks.set(`${x},${y},-88`, makeBlock('stone_bricks', x, y, -88));
    }
  }
  blocks.set('823,63,-87', { ...makeBlock('dirt', 823, 63, -87), diggable: true });
  const bot = {
    entity: { position: { x: 823.5, y: 63, z: -89.5 } },
    heldItem: { name: 'iron_shovel', count: 1 },
    blockAt: (p) => blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? null,
    lookAt: async () => {},
    dig: async (blk) => {
      blocks.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, makeBlock('air', blk.position.x, blk.position.y, blk.position.z));
    },
  };

  // 默认严格视线：隔墙被拦截 line_of_sight_blocked
  const strictRes = await digBlock(bot)({ digPos: { x: 823, y: 63, z: -87 } }, ctx);
  assert.equal(strictRes.outcome, 'failure');
  assert.equal(strictRes.reason, 'line_of_sight_blocked');

  // 开启 allowOccluded（蓝图/自建/显式坐标拆改）：手长内隔墙可正常挖掉埋着的泥土
  const occRes = await digBlock(bot)({ digPos: { x: 823, y: 63, z: -87 }, allowOccluded: true }, ctx);
  assert.equal(occRes.outcome, 'success');
  assert.equal(blocks.get('823,63,-87')?.name, 'air');

  // 超出手长（> 5.2 格）即使 allowOccluded 也仍被距离硬拦截
  blocks.set('823,63,-80', { ...makeBlock('dirt', 823, 63, -80), diggable: true });
  const farRes = await digBlock(bot)({ digPos: { x: 823, y: 63, z: -80 }, allowOccluded: true }, ctx);
  assert.equal(farRes.outcome, 'failure');
  assert.ok(String(farRes.reason || '').includes('太远'));

  // dig_blocks 显式 positions 自动带 allowOccluded: true，而按 blockName 野外找矿不带
  const digArgs = [];
  const mockApi = {
    aborted: false,
    sense: {
      vitals: async () => ({ position: { x: 823.5, y: 63, z: -89.5 } }),
      inspectBlock: async () => ({ found: true, name: 'dirt', boundingBox: 'block' }),
      findBlock: async () => ({ found: true, name: 'iron_ore', position: { x: 823, y: 63, z: -89 } }),
    },
    actions: {
      moveNear: async () => ({ ok: true, outcome: 'success' }),
      dig: async (args) => {
        digArgs.push(args);
        return { ok: true, outcome: 'success', before: 'dirt', after: 'air' };
      },
    },
  };
  const expDig = await runDigBlocksBehavior(mockApi, {
    positions: [{ x: 823, y: 63, z: -87 }],
    collectDrops: false,
    followVein: false,
  });
  assert.equal(expDig.ok, true);
  assert.equal(digArgs[0]?.allowOccluded, true, '显式坐标拆改应带 allowOccluded: true');

  digArgs.length = 0;
  const wildDig = await runDigBlocksBehavior(mockApi, {
    blockName: 'iron_ore',
    count: 1,
    collectDrops: false,
  });
  assert.equal(wildDig.ok, true);
  assert.equal(digArgs[0]?.allowOccluded, undefined, '野外按方块名找矿不得带 allowOccluded');
});

await test('31. 蓝图自动叠层接管（newer-wins）、跨蓝图拆除硬锁、竣工 terrain_clear 退役与拱桥 foundation 支撑豁免', async () => {
  // 31a. Newer-wins voxel superseding + partial genuine damage + demolished fallback + adopt_live safety
  const makeWorld = (entries = []) => {
    const map = new Map();
    for (let x = -4; x <= 10; x++) {
      for (let z = -6; z <= 6; z++) {
        map.set(`${x},68,${z}`, makeBlock('grass_block', x, 68, z));
        for (let y = 69; y <= 78; y++) {
          map.set(`${x},${y},${z}`, makeBlock('air', x, y, z));
        }
      }
    }
    for (const [x, y, z, name] of entries) {
      map.set(`${x},${y},${z}`, makeBlock(name, x, y, z));
    }
    return map;
  };

  const oldBase = {
    id: 'old_house',
    worldKey: 'w-layer',
    label: '一层老主屋',
    pattern: 'architect',
    origin: { x: 1, y: 69, z: 1 },
    bounds: { min: { x: 0, y: 69, z: 0 }, max: { x: 2, y: 71, z: 2 } },
    blocks: [
      { x: 0, y: 69, z: 0, role: 'wall', itemName: 'oak_planks' },
      { x: 1, y: 69, z: 0, role: 'wall', itemName: 'oak_planks' },
      { x: 2, y: 69, z: 0, role: 'wall', itemName: 'oak_planks' },
      { x: 0, y: 70, z: 0, role: 'wall', itemName: 'oak_planks' },
      { x: 1, y: 70, z: 0, role: 'wall', itemName: 'oak_planks' },
      { x: 2, y: 70, z: 0, role: 'wall', itemName: 'oak_planks' },
      // 老屋顶 y=71
      { x: 0, y: 71, z: 0, role: 'roof', itemName: 'oak_stairs' },
      { x: 1, y: 71, z: 0, role: 'roof', itemName: 'oak_stairs' },
      { x: 2, y: 71, z: 0, role: 'roof', itemName: 'oak_stairs' },
    ],
    reservedAir: [
      { x: 1, y: 70, z: 1, reason: 'interior' },
    ],
    status: 'completed',
    everCompleted: true,
    createdAt: '2026-12-13T06:00:00.000Z',
    // 故意把旧图的 updatedAt 设成比新图更晚，确保绝不误用 updatedAt 排序！
    updatedAt: '2026-12-25T09:00:00.000Z',
  };

  const newSecondFloor = {
    id: 'new_second_floor',
    worldKey: 'w-layer',
    label: '二层加建',
    pattern: 'architect',
    origin: { x: 1, y: 71, z: 0 },
    bounds: { min: { x: 0, y: 71, z: 0 }, max: { x: 2, y: 73, z: 1 } },
    blocks: [
      { x: 0, y: 71, z: 0, role: 'floor', itemName: 'birch_planks' },
      { x: 1, y: 71, z: 0, role: 'floor', itemName: 'birch_planks' },
    ],
    reservedAir: [
      // 二层室内保留净空覆盖老屋顶 (2,71,0)
      { x: 2, y: 71, z: 0, reason: 'interior' },
    ],
    status: 'completed',
    everCompleted: true,
    createdAt: '2026-12-19T06:00:00.000Z',
    updatedAt: '2026-12-19T06:00:00.000Z',
  };

  const newKitchen = {
    id: 'new_kitchen',
    worldKey: 'w-layer',
    label: '北侧厨房',
    pattern: 'architect',
    origin: { x: 1, y: 69, z: -1 },
    bounds: { min: { x: 0, y: 69, z: -2 }, max: { x: 2, y: 71, z: 0 } },
    blocks: [
      { x: 1, y: 69, z: -1, role: 'floor', itemName: 'cobblestone' },
    ],
    reservedAir: [
      // 厨房连通门洞 terrain_clear 切开老北墙 (1,69,0) & (1,70,0)
      { x: 1, y: 69, z: 0, reason: 'terrain_clear' },
      { x: 1, y: 70, z: 0, reason: 'terrain_clear' },
    ],
    status: 'completed',
    everCompleted: true,
    createdAt: '2026-12-14T06:00:00.000Z',
    updatedAt: '2026-12-14T06:00:00.000Z',
  };

  const layerWorld = makeWorld([
    [0, 69, 0, 'oak_planks'],
    [2, 69, 0, 'oak_planks'],
    [0, 70, 0, 'oak_planks'],
    [2, 70, 0, 'oak_planks'],
    // (1,69,0) 和 (1,70,0) 是厨房打通的门洞（空气）
    // (0,71,0), (1,71,0) 已换成二层白桦地板，(2,71,0) 是二层保留净空（空气）
    [0, 71, 0, 'birch_planks'],
    [1, 71, 0, 'birch_planks'],
    [1, 69, -1, 'cobblestone'],
  ]);

  const supIdx = buildBlueprintSupersedingIndex(oldBase, [oldBase, newSecondFloor, newKitchen]);
  assert.deepEqual(supIdx.supersededByIds, ['new_kitchen', 'new_second_floor']);
  assert.equal(supIdx.supersededBlockOwners.get('0,71,0'), 'new_second_floor');
  assert.equal(supIdx.supersededBlockOwners.get('1,69,0'), 'new_kitchen');

  const oldRep = verifyBlueprintIntegrity(makeTerrainBot(layerWorld), oldBase, undefined, undefined, {
    worldBlueprints: [oldBase, newSecondFloor, newKitchen],
  });
  assert.equal(oldRep.summary.state, 'intact', `oldBase 应被新图接管后完好: ${JSON.stringify(oldRep.summary)}`);
  assert.equal(oldRep.recommendedStatus, 'completed');
  assert.equal(oldRep.wrongBlocks.length, 0);
  assert.equal(oldRep.blockedAir.length, 0);
  assert.equal(oldRep.missing.length, 0);
  assert.equal(oldRep.supersededCount, 5);
  assert.deepEqual(oldRep.supersededByIds, ['new_kitchen', 'new_second_floor']);

  // adopt_live 对 oldBase 不得吸收已被新图接管的二层方块
  const adoptedOld = adoptLiveWorldIntoBlueprint(makeTerrainBot(layerWorld), oldBase, {
    worldBlueprints: [oldBase, newSecondFloor, newKitchen],
  });
  assert.equal(adoptedOld.ok, true);
  assert.equal(adoptedOld.adoptedReplaced, 0, 'adopt_live 不得把新蓝图方块吸收进旧蓝图');

  // 敲掉 1 块未被接管的一层墙 (0,69,0)：仍能精准报 damaged，且不碰二层接管格
  layerWorld.set('0,69,0', makeBlock('air', 0, 69, 0));
  const oldDmg = verifyBlueprintIntegrity(makeTerrainBot(layerWorld), oldBase, undefined, undefined, {
    worldBlueprints: [oldBase, newSecondFloor, newKitchen],
  });
  assert.equal(oldDmg.summary.state, 'damaged');
  assert.equal(oldDmg.missing.length, 1);
  assert.equal(oldDmg.missing[0].x, 0);
  assert.equal(oldDmg.missing[0].y, 69);
  assert.equal(oldDmg.missing[0].z, 0);
  assert.equal(oldDmg.supersededCount, 5);

  // 新图被标记 demolished 后，所有权回退给旧图
  const demolishedSecond = { ...newSecondFloor, status: 'demolished' };
  const revertedRep = verifyBlueprintIntegrity(makeTerrainBot(layerWorld), oldBase, undefined, undefined, {
    worldBlueprints: [oldBase, demolishedSecond, newKitchen],
  });
  assert.ok(revertedRep.wrongBlocks.some((w) => w.x === 0 && w.y === 71 && w.z === 0), '新图 demolished 后旧图应重新检测冲突格');

  // 31b. 跨蓝图拆除硬锁（真实 CharacterRuntime worker actions.dig + build_blueprint.js 协作）
  const lockDir = await mkdtemp(join(tmpdir(), 'wisp-mc31-lock-'));
  try {
    const lockStore = new BlueprintStore({ dataDir: lockDir, sharedByWorld: true });
    const lockRunner = new WorkerScriptRunner({ maxBytes: 65536 });
    const probeCode = `
      export const meta = { name: 'probe_bp_dig', description: 'test dig bridge', params: {} };
      export async function run(api, params) {
        return await api.actions.dig({
          position: params.position,
          blueprintId: params.blueprintId,
          allowOccluded: true,
        });
      }
    `;
    const lockScriptStore = new BehaviorScriptStore({
      dataDir: lockDir,
      validator: lockRunner,
      builtins: [{ name: 'probe_bp_dig', description: 'test', code: probeCode, meta: { name: 'probe_bp_dig', description: 'test', params: {} } }],
    });
    const lockWorld = makeWorld([
      [0, 69, 0, 'oak_planks'],
      [2, 69, 0, 'oak_planks'],
      [0, 70, 0, 'oak_planks'],
      [2, 70, 0, 'oak_planks'],
      [0, 71, 0, 'birch_planks'],
      [1, 71, 0, 'birch_planks'],
      [1, 69, -1, 'cobblestone'],
    ]);
    let digCalled = 0;
    const lockBot = new EventEmitter();
    Object.assign(lockBot, {
      username: 'LockBot',
      version: '1.21.4',
      entity: {
        id: 1,
        position: { x: 1.5, y: 69, z: 1.5 },
        velocity: { x: 0, y: 0, z: 0 },
        yaw: 0,
        pitch: 0,
        onGround: true,
        isInWater: false,
      },
      physics: { gravity: 0.08 },
      entities: {},
      players: {},
      health: 20,
      food: 20,
      game: { dimension: 'overworld', gameMode: 'survival' },
      time: { timeOfDay: 2000 },
      inventory: { items: () => [] },
      heldItem: null,
      blockAt: (p) => lockWorld.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? null,
      lookAt: async () => {},
      dig: async (blk) => {
        digCalled += 1;
        lockWorld.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, makeBlock('air', blk.position.x, blk.position.y, blk.position.z));
      },
      waitForTicks: async () => {},
      stopDigging: () => {},
      setControlState: () => {},
      clearControlStates: () => {},
      quit: () => {},
      end: () => {},
    });
    const lockConn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'LockBot', offlineMode: true, viewDistance: 32 },
      async () => lockBot,
    );
    await lockConn.connect();
    const lockObs = [];
    const lockRt = new CharacterRuntime({
      entityId: 'ent-lock-31',
      username: 'LockBot',
      host: '127.0.0.1',
      port: 25565,
      connection: lockConn,
      haltBarrier: new PerEntityHaltBarrier('ent-lock-31'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: lockRunner,
      scriptStore: lockScriptStore,
      blueprintStore: lockStore,
      onObservation: (o) => lockObs.push(o),
      defaultViewDistance: 32,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 0,
      now: () => Date.now(),
    });
    const waitForIdle = async () => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (lockRt.state === 'idle' && lockObs.some((o) => o.meta?.behaviorName === 'probe_bp_dig')) break;
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    try {
      const wk = lockRt.currentWorldKey();
      const oldWithWk = { ...oldBase, worldKey: wk };
      const newWithWk = { ...newSecondFloor, worldKey: wk };
      await lockStore.save('ent-lock-31', oldWithWk);
      await lockStore.save('ent-lock-31', newWithWk);
      await lockRt.refreshSharedBlueprints(wk);

      await lockRt.runBehavior('probe_bp_dig', { position: { x: 0, y: 71, z: 0 }, blueprintId: 'old_house' });
      await waitForIdle();
      assert.equal(digCalled, 0, '旧蓝图清障不得调用真实挖掘破坏新蓝图完好块');
      assert.equal(lockWorld.get('0,71,0')?.name, 'birch_planks');
      const blockedObs = lockObs.at(-1);
      assert.equal(blockedObs?.meta?.runStatus, 'failed', `应拒绝拆除: ${JSON.stringify(blockedObs)}`);
      assert.ok(
        String(blockedObs?.content || '').includes('二层加建') &&
          String(blockedObs?.content || '').includes('默认禁止按旧蓝图'),
        `应返回跨蓝图硬锁提示: ${JSON.stringify(blockedObs)}`,
      );

      // 反过来：新蓝图清理旧图块（老屋顶 oak_stairs）允许放行
      lockObs.length = 0;
      lockWorld.set('2,71,0', { ...makeBlock('oak_stairs', 2, 71, 0), diggable: true });
      await lockRt.runBehavior('probe_bp_dig', { position: { x: 2, y: 71, z: 0 }, blueprintId: 'new_second_floor' });
      await waitForIdle();
      assert.equal(digCalled, 1, `新蓝图清理旧屋顶格应放行: ${JSON.stringify(lockObs.at(-1))}`);
      assert.equal(lockWorld.get('2,71,0')?.name, 'air');
    } finally {
      await lockRt.dispose();
      await lockConn.disconnect().catch(() => {});
      await lockRunner.close?.().catch?.(() => {});
    }
  } finally {
    await rm(lockDir, { recursive: true, force: true }).catch(() => {});
  }

  // build_blueprint.js 传 blueprintId 且遇到 protected_by_other_blueprint 不触发提前中止
  const digCalls31 = [];
  const bpApi31 = {
    aborted: false,
    sense: {
      vitals: async () => ({ position: { x: 1.5, y: 69, z: 1.5 } }),
      inventory: async () => ({ readable: true, items: [] }),
      blueprintStore: async () => ({
        ok: true,
        blueprint: oldBase,
        report: {
          summary: { state: 'damaged', intactCount: 4, checkedBlocks: 9, totalBlocks: 9, missingCount: 0, missingAirCount: 0, wrongCount: 1, blockedAirCount: 7, unloadedBlocks: 0 },
          missing: [],
          missingSupport: [],
          wrongBlocks: [],
          blockedAir: [
            ...[1, 2, 3, 4, 5, 6, 7].map((i) => ({ x: 0, y: 71, z: 0, reason: 'interior', actual: 'birch_planks', clearable: true })),
            { x: 1, y: 70, z: 1, reason: 'interior', actual: 'dirt', clearable: true },
          ],
          requiredMaterials: {},
          materialShortfall: {},
        },
      }),
    },
    actions: {
      moveNear: async () => ({ ok: true, outcome: 'success' }),
      place: async () => ({ ok: true, outcome: 'success' }),
      dig: async (args) => {
        digCalls31.push(args);
        if (args.position.x === 0 && args.position.y === 71) {
          return { ok: false, outcome: 'failure', reason: 'protected_by_other_blueprint', detail: 'protected' };
        }
        return { ok: true, outcome: 'success' };
      },
      manageBlueprint: async () => ({ ok: true }),
    },
  };
  await runBuildBlueprintBehavior(bpApi31, { id: 'old_house', maxPasses: 1 });
  assert.ok(digCalls31.length >= 2, '应至少执行两次 dig 清障调用');
  assert.equal(digCalls31.every((c) => c.blueprintId === 'old_house'), true, 'build_blueprint 清障 dig 必须透传 blueprintId');
  assert.equal(digCalls31.some((c) => c.position.x === 1 && c.position.y === 70), true, '连续遇到受保护格不应误中止后续可清理格');

  // 31c. 竣工后 terrain_clear 退役；未竣工施工期仍检查实心/旧火把并跳过自然草丛
  const clearWorld = makeWorld([
    [0, 69, 0, 'oak_planks'],
    [1, 69, 0, 'chest'],
    [2, 69, 0, 'torch'],
    [3, 69, 0, 'short_grass'],
  ]);
  const completedClearBp = {
    id: 'done_clear_bp',
    worldKey: 'w-clear',
    label: '已竣工清坡测试',
    pattern: 'architect',
    origin: { x: 0, y: 69, z: 0 },
    bounds: { min: { x: 0, y: 69, z: 0 }, max: { x: 3, y: 69, z: 0 } },
    blocks: [{ x: 0, y: 69, z: 0, role: 'wall', itemName: 'oak_planks' }],
    reservedAir: [
      { x: 1, y: 69, z: 0, reason: 'terrain_clear' },
      { x: 2, y: 69, z: 0, reason: 'terrain_clear' },
      { x: 3, y: 69, z: 0, reason: 'terrain_clear' },
    ],
    status: 'completed',
    everCompleted: true,
    createdAt: '2026-12-13T06:00:00.000Z',
    updatedAt: '2026-12-13T06:00:00.000Z',
  };
  const doneClearRep = verifyBlueprintIntegrity(makeTerrainBot(clearWorld), completedClearBp);
  assert.equal(doneClearRep.blockedAir.length, 0, '已竣工蓝图的 terrain_clear 不应再误报 blockedAir');
  assert.equal(doneClearRep.summary.state, 'intact');

  const buildingClearBp = { ...completedClearBp, id: 'wip_clear_bp', status: 'in_progress', everCompleted: false };
  const wipClearRep = verifyBlueprintIntegrity(makeTerrainBot(clearWorld), buildingClearBp);
  assert.equal(wipClearRep.blockedAir.some((a) => a.x === 2 && a.y === 69 && a.z === 0), true, '未竣工时 terrain_clear 仍需检出旧火把');
  assert.equal(wipClearRep.blockedAir.some((a) => a.x === 3 && a.y === 69 && a.z === 0), false, '未竣工时 terrain_clear 跳过自然草丛');

  // 31d. 跨河拱桥 foundation 桥拱水平连通桥墩时免报 missingSupport，桥墩根部挖空仍报错
  const archWorld = new Map();
  for (let x = -2; x <= 6; x++) {
    for (let z = -2; z <= 2; z++) {
      archWorld.set(`${x},59,${z}`, makeBlock('stone', x, 59, z));
      for (let y = 60; y <= 63; y++) archWorld.set(`${x},${y},${z}`, makeBlock('water', x, y, z, { boundingBox: 'empty', metadata: 0 }));
      for (let y = 64; y <= 68; y++) archWorld.set(`${x},${y},${z}`, makeBlock('air', x, y, z));
    }
  }
  const archBlocks = [
    // 左右桥墩（扎根 y=60 河床）
    ...[60, 61, 62, 63, 64].map((y) => ({ x: 0, y, z: 0, role: 'foundation', itemName: 'stone_bricks' })),
    ...[60, 61, 62, 63, 64].map((y) => ({ x: 4, y, z: 0, role: 'foundation', itemName: 'stone_bricks' })),
    // 跨河桥拱（标记为 foundation，水平连通两端桥墩）
    ...[1, 2, 3].map((x) => ({ x, y: 64, z: 0, role: 'foundation', itemName: 'stone_bricks' })),
  ];
  for (const b of archBlocks) archWorld.set(`${b.x},${b.y},${b.z}`, makeBlock(b.itemName, b.x, b.y, b.z));
  const archSpec = {
    id: 'arch_bridge_31',
    worldKey: 'w-arch',
    label: '拱桥支撑测试',
    pattern: 'architect',
    origin: { x: 2, y: 64, z: 0 },
    bounds: { min: { x: 0, y: 60, z: 0 }, max: { x: 4, y: 64, z: 0 } },
    blocks: archBlocks,
    reservedAir: [],
    status: 'completed',
    everCompleted: true,
    createdAt: '2026-12-15T06:00:00.000Z',
    updatedAt: '2026-12-15T06:00:00.000Z',
  };
  const archOk = verifyBlueprintIntegrity(makeTerrainBot(archWorld), archSpec);
  assert.equal(archOk.missingSupport.length, 0, `连通桥墩的 foundation 桥拱不应误报 missingSupport: ${JSON.stringify(archOk.missingSupport)}`);
  assert.equal(archOk.summary.state, 'intact');

  // 挖空左桥墩底部河床 (0,59,0) 仍须报警
  archWorld.set('0,59,0', makeBlock('water', 0, 59, 0, { boundingBox: 'empty', metadata: 0 }));
  const archBroken = verifyBlueprintIntegrity(makeTerrainBot(archWorld), archSpec);
  assert.equal(archBroken.missingSupport.some((m) => m.x === 0 && m.y === 59 && m.z === 0), true, '桥墩脚下挖空仍须报 missingSupport');
});

console.log(`\n[MC33 blueprint-architect] 总结: ${passed}/${passed + failed} 通过`);
if (failed > 0) process.exit(1);
