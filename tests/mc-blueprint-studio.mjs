/**
 * Architect Studio + Official MC Block Model Loader comprehensive verification suite:
 *   1. Official MC 1.21.1 JSON blockstates + models (stairs, slabs, walls, fences, doors, torches, lanterns, logs, grass_block overlay, chest, bed) + JAR-less procedural fallback
 *   2. BlueprintSiteSandbox: wide terrain + riverbed/water depth + auto-detected neighboring blueprints + auto-connected wall/fence/stair props + door/bed multi-block synthesis
 *   3. Lossless X/Y/Z plane-slicing cutaway (add / multi-slice / remove / clear -> 0% mutation)
 *   4. Deterministic geometry analyzers: symmetry (odd & even center + facing flip detection), terrain_fit (floating foundation / buried door), live_diff (orphaned old blocks / neighbor overlap)
 *   5. Incremental patcher (set / remove / replace / addReservedAir) & VM sandbox input.kit helpers (mirrorX, mirrorZ, columnToGround, fillBox, diffAgainstExisting)
 *   6. Full 7-tool architect studio integration (probe heightmap/section/inspect/box, draft, patch, camera quad/six_views/top/free, slice, analyze, commit)
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BlueprintSiteSandbox,
  MC_BLUEPRINT_TOOL_NAMES,
  analyzeBlueprintLiveDiff,
  analyzeBlueprintSymmetry,
  analyzeBlueprintTerrainFit,
  applyBlueprintDraftPatch,
  createMcTools,
  registerMcBlueprintArchitect,
  renderStudioCameraView,
  runBlueprintDraftJs,
  validateBlueprintDraft,
} from '../dist/index.js';
import {
  normalizeBlueprintNoTouchZones,
  normalizeBlueprintRenovateZones,
  isHardProtectedNeverRenovateBlock,
  isAdjacentToLava,
  matchesBlueprintBlock,
  verifyBlueprintIntegrity,
} from '../dist/runtime/blueprint-store.js';
import { SelfPlacedStore } from '../dist/runtime/self-placed-store.js';
import { BlueprintCoBuildCoordinator } from '../dist/runtime/blueprint-cobuild.js';
import { run as runBuildBlueprintBehavior } from '../dist/builtin-behaviors/build_blueprint.js';
import {
  McAssetCatalog,
  McBlockModelResolver,
} from '../dist/vision/index.js';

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
    console.error(`FAIL  ${name}:`, err);
  }
}

function createGridBot(blocksMap) {
  return {
    entity: { position: { x: 100.5, y: 64, z: 100.5 }, yaw: 0, pitch: 0 },
    entities: {},
    time: { timeOfDay: 6000 },
    isRaining: false,
    blockAt(pt) {
      const x = Math.floor(pt.x);
      const y = Math.floor(pt.y);
      const z = Math.floor(pt.z);
      const rec = blocksMap.get(`${x},${y},${z}`);
      if (!rec) return { name: 'air', metadata: 0, boundingBox: 'empty', getProperties: () => ({}) };
      return {
        name: rec.name,
        metadata: rec.metadata ?? 0,
        boundingBox: rec.name === 'water' ? 'empty' : 'block',
        skyLight: rec.skyLight ?? 15,
        light: rec.light ?? 0,
        getProperties: () => rec.properties ?? {},
      };
    },
  };
}

function buildRiverWorld() {
  const map = new Map();
  // Ground at y=63 with a river trench from x=97..103 (water y=62..63, riverbed y=60)
  for (let z = 80; z <= 120; z += 1) {
    for (let x = 80; x <= 120; x += 1) {
      if (x >= 97 && x <= 103) {
        map.set(`${x},60,${z}`, { name: 'sand' });
        map.set(`${x},61,${z}`, { name: 'water', metadata: 0 });
        map.set(`${x},62,${z}`, { name: 'water', metadata: 0 });
      } else {
        map.set(`${x},62,${z}`, { name: 'dirt' });
        map.set(`${x},63,${z}`, { name: 'grass_block' });
      }
    }
  }
  // A nearby neighbor cottage at x=112..116, y=64..67, z=98..102
  for (let x = 112; x <= 116; x += 1) {
    for (let z = 98; z <= 102; z += 1) {
      map.set(`${x},64,${z}`, { name: 'cobblestone' });
      if (x === 112 || x === 116 || z === 98 || z === 102) {
        map.set(`${x},65,${z}`, { name: 'oak_planks' });
      }
    }
  }
  return map;
}

function makeNeighborBlueprint() {
  const blocks = [];
  for (let x = 112; x <= 116; x += 1) {
    for (let z = 98; z <= 102; z += 1) {
      blocks.push({ x, y: 64, z, role: 'foundation', itemName: 'cobblestone' });
    }
  }
  const val = validateBlueprintDraft({
    id: 'neighbor_cottage',
    worldKey: 'w1',
    label: '河东小木屋',
    origin: { x: 114, y: 64, z: 100 },
    blocks,
    reservedAir: [],
  });
  assert.equal(val.ok, true);
  return val.spec;
}

// ---------------------------------------------------------------------------
// Test 1: McBlockModelResolver (both JAR-less procedural & real JAR if present)
// ---------------------------------------------------------------------------
await test('1. McBlockModelResolver resolves stairs, top/bottom slabs, walls, fences, doors, beds, chests & grass_block', async () => {
  // 1a. JAR-less procedural fallback
  const noJarCatalog = new McAssetCatalog({});
  const fallbackRes = new McBlockModelResolver(noJarCatalog);
  const fStair = await fallbackRes.resolve('stone_brick_stairs', { facing: 'east', half: 'top' });
  assert.equal(fStair.isOpaqueFullCube, false);
  assert.equal(fStair.quads.length, 12, 'procedural stair has 2 boxes = 12 quads');
  const fTopSlab = await fallbackRes.resolve('stone_brick_slab', { type: 'top' });
  assert.equal(fTopSlab.isOpaqueFullCube, false);
  const minYTopSlab = Math.min(...fTopSlab.quads.flatMap((q) => [q.v0[1], q.v1[1], q.v2[1], q.v3[1]]));
  assert.ok(minYTopSlab >= 0.49, `top slab minY should be 0.5, got ${minYTopSlab}`);
  const fDoubleSlab = await fallbackRes.resolve('stone_brick_slab', { type: 'double' });
  assert.equal(fDoubleSlab.isOpaqueFullCube, true);
  const fWall = await fallbackRes.resolve('stone_brick_wall', { up: 'true', north: 'low', east: 'low' });
  assert.ok(fWall.quads.length >= 18, 'wall post + 2 connected arms');

  // 1b. Real 1.21.1 JAR if installed on disk
  const jarPath = 'D:/games/Minecraft/.minecraft/versions/1.21.1-NeoForge/1.21.1-NeoForge.jar';
  if (existsSync(jarPath)) {
    const jarCat = new McAssetCatalog({ clientJarPath: jarPath });
    const jarRes = new McBlockModelResolver(jarCat);
    const stair = await jarRes.resolve('stone_brick_stairs', { facing: 'west', half: 'top', shape: 'inner_left' });
    assert.equal(stair.isOpaqueFullCube, false);
    assert.ok(stair.quads.length >= 11, 'official inner stair model quads');
    const grass = await jarRes.resolve('grass_block', {});
    assert.equal(grass.isOpaqueFullCube, true, 'grass_block must stay opaque full cube');
    assert.ok(grass.quads.some((q) => q.alphaCutoutOverride === true), 'grass_block side overlay has alphaCutoutOverride');
    const torch = await jarRes.resolve('wall_torch', { facing: 'east' });
    assert.equal(torch.emissive, true);
    assert.equal(torch.alphaCutout, true);
    const lantern = await jarRes.resolve('lantern', { hanging: 'true' });
    assert.equal(lantern.emissive, true);
    assert.ok(lantern.quads.length >= 12);
    const wall = await jarRes.resolve('stone_brick_wall', { up: 'true', north: 'low', south: 'low' });
    assert.ok(wall.quads.length >= 14);
  }
});

// ---------------------------------------------------------------------------
// Test 2: BlueprintSiteSandbox terrain + riverbed + neighbors + slices + auto-connect
// ---------------------------------------------------------------------------
await test('2. BlueprintSiteSandbox packs wide site, riverbed, neighboring buildings & lossless plane slicing', async () => {
  const bot = createGridBot(buildRiverWorld());
  const neighborBp = makeNeighborBlueprint();
  const sandbox = new BlueprintSiteSandbox({
    bot,
    anchor: { x: 100, y: 64, z: 100 },
    footprintHint: '14x5',
    ownBlueprints: [neighborBp],
    currentBlueprintId: 'test_bridge',
  });

  assert.equal(sandbox.riverbedMap.get('100,100'), 60, 'detects riverbed beneath water');
  assert.equal(sandbox.waterSurfaceMap.get('100,100'), 62, 'detects water surface');
  assert.equal(sandbox.surfaceYMap.get('95,100'), 63, 'detects dry bank surface');
  assert.equal(sandbox.neighborBlueprints.length, 1, 'auto-detects nearby neighbor blueprint');
  assert.equal(sandbox.neighborBlueprints[0].id, 'neighbor_cottage');
  assert.ok(sandbox.neighborBlueprints[0].liveBlockCountInSandbox >= 25, 'packs live blocks of neighbor');

  // Overlay a small draft with door, wall, and bed
  const draftVal = validateBlueprintDraft({
    id: 'test_bridge',
    worldKey: 'w1',
    label: '测试小屋',
    origin: { x: 92, y: 64, z: 100 },
    blocks: [
      { x: 92, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
      { x: 93, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
      { x: 94, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
      { x: 92, y: 65, z: 100, role: 'wall', itemName: 'stone_brick_wall' },
      { x: 93, y: 65, z: 100, role: 'wall', itemName: 'stone_brick_wall' },
      { x: 94, y: 65, z: 100, role: 'door', itemName: 'oak_door', facing: 'south' },
      { x: 92, y: 66, z: 100, role: 'roof', itemName: 'stone_bricks' },
    ],
    reservedAir: [{ x: 93, y: 66, z: 100, reason: 'interior' }],
  });
  assert.equal(draftVal.ok, true);
  sandbox.setDraft(draftVal.spec);

  const vbot = sandbox.createVirtualBotView({ includeTerrain: true });
  // Auto-connected wall between (92,65,100) and (93,65,100)
  const w92 = vbot.blockAt({ x: 92, y: 65, z: 100 });
  assert.equal(w92.name, 'stone_brick_wall');
  assert.equal(w92.getProperties().east, 'low');
  // Auto-synthesized door upper half at (94,66,100)
  const doorTop = vbot.blockAt({ x: 94, y: 66, z: 100 });
  assert.equal(doorTop.name, 'oak_door');
  assert.equal(doorTop.getProperties().half, 'upper');

  // Plane slicing: slice y > 65 hides roof & door top, leaving floor & walls intact
  const s1 = sandbox.addSlice({ axis: 'y', op: '>', value: 65, label: '掀顶' });
  assert.equal(vbot.blockAt({ x: 92, y: 66, z: 100 }), null, 'sliced roof is hidden');
  assert.equal(vbot.blockAt({ x: 94, y: 66, z: 100 }), null, 'sliced door top is hidden');
  assert.equal(vbot.blockAt({ x: 92, y: 65, z: 100 }).name, 'stone_brick_wall', 'below slice remains visible');

  // Stack a second slice: x > 92
  const s2 = sandbox.addSlice({ axis: 'x', op: '>', value: 92 });
  assert.equal(vbot.blockAt({ x: 93, y: 65, z: 100 }), null, 'second stacked slice hides x=93');
  assert.equal(sandbox.listSlices().length, 2);

  // Remove only s2 -> x=93 restored while y>65 still sliced
  assert.equal(sandbox.removeSlice(s2.id), true);
  assert.equal(vbot.blockAt({ x: 93, y: 65, z: 100 }).name, 'stone_brick_wall');
  assert.equal(vbot.blockAt({ x: 92, y: 66, z: 100 }), null);

  // Clear all slices -> 100% lossless restore, draft untouched
  assert.equal(sandbox.clearSlices(), 1);
  assert.equal(vbot.blockAt({ x: 92, y: 66, z: 100 }).name, 'stone_bricks');
  assert.equal(sandbox.draftSpec.blocks.length, 7);
});

// ---------------------------------------------------------------------------
// Test 3: VM Sandbox input.kit helpers (mirrorX, mirrorZ, columnToGround, diffAgainstExisting)
// ---------------------------------------------------------------------------
await test('3. Draft VM input.kit mirrors blocks with flipped facing, drops piers to riverbed & diffs existing', async () => {
  const bot = createGridBot(buildRiverWorld());
  const sandbox = new BlueprintSiteSandbox({
    bot,
    anchor: { x: 100, y: 64, z: 100 },
    footprintHint: '14x5',
  });
  const res = await runBlueprintDraftJs({
    code: `
      function generate(input) {
        const half = [
          ...input.kit.columnToGround(98, 63, 100, 'stone_bricks', { role: 'foundation' }),
          { x: 96, y: 64, z: 100, role: 'roof', itemName: 'stone_brick_stairs', facing: 'east', half: 'bottom' },
          { x: 100, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
        ];
        const blocks = input.kit.mirrorX(half, 100);
        const clear = input.kit.diffAgainstExisting(blocks);
        return { label: '镜像桥测试', blocks, reservedAir: clear };
      }
    `,
    input: {
      anchor: sandbox.anchor,
      terrain: sandbox.toWorkerTerrainInput(),
      existingBlueprint: {
        blocks: [
          { x: 100, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
          { x: 105, y: 64, z: 100, role: 'floor', itemName: 'cobblestone' },
        ],
      },
    },
    timeoutMs: 2500,
  });

  assert.equal(res.ok, true, res.error);
  // Pier at x=98 should drop to riverbed y=60 (y=63,62,61,60 = 4 blocks) and mirror to x=102 (4 blocks)
  const pier98 = res.blocks.filter((b) => b.x === 98 && b.z === 100).map((b) => b.y).sort((a, b) => a - b);
  const pier102 = res.blocks.filter((b) => b.x === 102 && b.z === 100).map((b) => b.y).sort((a, b) => a - b);
  assert.deepEqual(pier98, [60, 61, 62, 63]);
  assert.deepEqual(pier102, [60, 61, 62, 63]);
  // Stair at x=96 facing=east must mirror to x=104 facing=west!
  const mirroredStair = res.blocks.find((b) => b.x === 104 && b.y === 64 && b.z === 100);
  assert.ok(mirroredStair, 'mirrored stair exists at x=104');
  assert.equal(mirroredStair.facing, 'west', 'mirrorX auto-flips east -> west');
  // Center block (100,64,100) must not duplicate
  assert.equal(res.blocks.filter((b) => b.x === 100 && b.y === 64 && b.z === 100).length, 1);
  // diffAgainstExisting marks (105,64,100) for terrain_clear
  assert.equal(res.reservedAir.length, 1);
  assert.equal(res.reservedAir[0].x, 105);
  assert.equal(res.reservedAir[0].reason, 'terrain_clear');
});

// ---------------------------------------------------------------------------
// Test 4: Deterministic Analyzers (Symmetry, Terrain Fit, Live Diff) & Patcher
// ---------------------------------------------------------------------------
await test('4. Analyzers detect symmetry (odd/even + facing), floating piers, orphaned old blocks & patcher fixes them', async () => {
  const bot = createGridBot(buildRiverWorld());
  const oldVal = validateBlueprintDraft({
    id: 'bridge_v1',
    worldKey: 'w1',
    label: '旧桥',
    origin: { x: 100, y: 64, z: 100 },
    blocks: [
      { x: 96, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
      { x: 100, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
      { x: 104, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
      { x: 106, y: 64, z: 100, role: 'floor', itemName: 'cobblestone' }, // will be orphaned!
    ],
    reservedAir: [],
  });
  assert.equal(oldVal.ok, true);
  // Put the old block at (106,64,100) into live world too
  const worldMap = buildRiverWorld();
  worldMap.set('106,64,100', { name: 'cobblestone' });
  const liveBot = createGridBot(worldMap);

  const sandbox = new BlueprintSiteSandbox({
    bot: liveBot,
    anchor: { x: 100, y: 64, z: 100 },
    existingSpec: oldVal.spec,
    ownBlueprints: [oldVal.spec],
    currentBlueprintId: 'bridge_v1',
  });

  // Deliberately broken draft: asymmetric facing on x=104 (east instead of west), floating foundation at (100,62,100) above water, missing terrain_clear for (106,64,100)
  const badDraft = validateBlueprintDraft({
    id: 'bridge_v1',
    worldKey: 'w1',
    label: '新桥',
    origin: { x: 100, y: 64, z: 100 },
    blocks: [
      { x: 96, y: 64, z: 100, role: 'roof', itemName: 'stone_brick_stairs', facing: 'east', half: 'bottom' },
      { x: 97, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
      { x: 98, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
      { x: 99, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
      { x: 100, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
      { x: 101, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
      { x: 102, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
      { x: 103, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
      { x: 100, y: 63, z: 100, role: 'foundation', itemName: 'stone_bricks' },
      { x: 100, y: 62, z: 100, role: 'foundation', itemName: 'stone_bricks' }, // y=61 is water -> floating!
      { x: 104, y: 64, z: 100, role: 'roof', itemName: 'stone_brick_stairs', facing: 'east', half: 'bottom' }, // wrong facing!
    ],
    reservedAir: [],
  });
  assert.equal(badDraft.ok, true);

  const symBad = analyzeBlueprintSymmetry(badDraft.spec, { axis: 'x', center: 100 });
  assert.equal(symBad.isSymmetric, false);
  assert.ok(symBad.mismatches.some((m) => m.reason === 'facing_mismatch'), 'catches facing_mismatch');

  const fitBad = analyzeBlueprintTerrainFit(badDraft.spec, sandbox);
  assert.equal(fitBad.ok, false);
  assert.ok(fitBad.floatingSupports.some((f) => f.x === 100 && f.y === 62), 'catches floating pier above water');

  const diffBad = analyzeBlueprintLiveDiff(badDraft.spec, sandbox);
  assert.equal(diffBad.orphanedOldBlocksCount, 1, 'catches orphaned live block at (106,64,100)');
  assert.equal(diffBad.orphanedOldBlocksSample[0].x, 106);

  // Patch to fix all 3 issues cleanly!
  const patched = applyBlueprintDraftPatch(badDraft.spec, {
    set: [
      { x: 104, y: 64, z: 100, role: 'roof', itemName: 'stone_brick_stairs', facing: 'west', half: 'bottom' },
      { x: 100, y: 61, z: 100, role: 'foundation', itemName: 'stone_bricks' },
    ],
    addReservedAir: [{ x: 106, y: 64, z: 100, reason: 'terrain_clear' }],
  });
  const goodDraft = validateBlueprintDraft({
    id: 'bridge_v1',
    worldKey: 'w1',
    label: patched.label,
    origin: { x: 100, y: 64, z: 100 },
    blocks: patched.blocks,
    reservedAir: patched.reservedAir,
  });
  assert.equal(goodDraft.ok, true);

  const symGood = analyzeBlueprintSymmetry(goodDraft.spec, { axis: 'x', center: 100 });
  assert.equal(symGood.isSymmetric, true);
  assert.equal(symGood.symmetryPercent, 100);

  const fitGood = analyzeBlueprintTerrainFit(goodDraft.spec, sandbox);
  assert.equal(fitGood.ok, true, fitGood.summary);

  const diffGood = analyzeBlueprintLiveDiff(goodDraft.spec, sandbox);
  assert.equal(diffGood.orphanedOldBlocksCount, 0);

  // Even-width symmetry check (center = 100.5)
  const evenVal = validateBlueprintDraft({
    id: 'even_gate',
    worldKey: 'w1',
    label: '偶宽拱门',
    origin: { x: 100, y: 64, z: 100 },
    blocks: [
      { x: 100, y: 63, z: 100, role: 'foundation', itemName: 'oak_planks' },
      { x: 101, y: 63, z: 100, role: 'foundation', itemName: 'oak_planks' },
      { x: 100, y: 64, z: 100, role: 'roof', itemName: 'oak_stairs', facing: 'east', half: 'bottom' },
      { x: 101, y: 64, z: 100, role: 'roof', itemName: 'oak_stairs', facing: 'west', half: 'bottom' },
    ],
    reservedAir: [],
  });
  assert.equal(evenVal.ok, true);
  const symEven = analyzeBlueprintSymmetry(evenVal.spec, { axis: 'x' });
  assert.equal(symEven.center, 100.5);
  assert.equal(symEven.isSymmetric, true);
});

// ---------------------------------------------------------------------------
// Test 5: Studio Camera Rendering (quad, six_views, top, free, slice banner)
// ---------------------------------------------------------------------------
await test('5. renderStudioCameraView produces valid PNGs for quad, six_views, top ortho, free-cam & cutaway', async () => {
  const bot = createGridBot(buildRiverWorld());
  const sandbox = new BlueprintSiteSandbox({
    bot,
    anchor: { x: 100, y: 64, z: 100 },
    footprintHint: '10x6',
  });
  const val = validateBlueprintDraft({
    id: 'cam_house',
    worldKey: 'w1',
    label: '相机测试屋',
    origin: { x: 92, y: 64, z: 100 },
    blocks: [
      { x: 92, y: 64, z: 100, role: 'foundation', itemName: 'cobblestone' },
      { x: 93, y: 64, z: 100, role: 'foundation', itemName: 'cobblestone' },
      { x: 92, y: 65, z: 100, role: 'wall', itemName: 'oak_planks' },
      { x: 93, y: 65, z: 100, role: 'wall', itemName: 'oak_planks' },
      { x: 92, y: 66, z: 100, role: 'roof', itemName: 'spruce_stairs', facing: 'east', half: 'bottom' },
      { x: 93, y: 66, z: 100, role: 'roof', itemName: 'spruce_stairs', facing: 'west', half: 'bottom' },
    ],
    reservedAir: [],
  });
  assert.equal(val.ok, true);
  sandbox.setDraft(val.spec);

  sandbox.addSlice({ axis: 'y', op: '>', value: 65, label: 'roof_off' });

  for (const view of ['quad', 'six_views', 'top', 'free']) {
    const shot = await renderStudioCameraView(sandbox, null, {
      view,
      includeTerrain: true,
      showDiff: view === 'quad',
      ...(view === 'free'
        ? { cameraPos: { x: 92.5, y: 67, z: 105 }, lookAt: { x: 92.5, y: 65, z: 100 }, fov: 65 }
        : {}),
    });
    const buf = Buffer.from(shot.pngBase64, 'base64');
    assert.equal(buf[0], 0x89, `${view} valid PNG header`);
    assert.equal(buf[1], 0x50);
    assert.equal(buf[2], 0x4e);
    assert.equal(buf[3], 0x47);
    assert.ok(buf.length > 500, `${view} PNG non-empty`);
    assert.equal(shot.activeSlices.length, 1, `${view} reports active slice`);
  }
  assert.equal(sandbox.clearSlices(), 1);
});

// ---------------------------------------------------------------------------
// Test 6: Full 7-tool registerMcBlueprintArchitect session integration
// ---------------------------------------------------------------------------
await test('6. Full 7-tool architect studio works end-to-end (probe heightmap/section/inspect -> draft -> analyze -> slice -> camera -> patch -> commit)', async () => {
  const registeredTools = [];
  let finishedResult = null;
  const bot = createGridBot(buildRiverWorld());
  const neighborBp = makeNeighborBlueprint();
  const committedSpecs = [];

  const mockCtx = {
    kernel: { gate: { running: true } },
    tools: {
      register(t) {
        registeredTools.push(t);
        return () => {};
      },
      restrict() {
        return () => {};
      },
    },
    prompts: {
      section() {
        return () => {};
      },
    },
    entities: {
      onAttach() {
        return () => {};
      },
      get(eid) {
        return {
          entityId: eid,
          loops: {
            async runOnce(_spec, trigger) {
              const findTool = (n) => registeredTools.find((t) => t.name === n);
              const attached = [];
              const exec = {
                entityId: eid,
                trigger,
                attachImages(imgs) {
                  attached.push(...imgs);
                },
              };

              // 1. Probe heightmap, section & inspect
              const hm = await findTool('mc_blueprint_probe_terrain').execute(
                { mode: 'heightmap', minX: 94, maxX: 106, minZ: 98, maxZ: 102 },
                exec,
              );
              assert.equal(hm.ok, true);
              assert.ok(hm.waterColumns > 0);
              assert.ok(hm.maxWaterDepth >= 2);

              const sec = await findTool('mc_blueprint_probe_terrain').execute(
                { mode: 'section', sectionAxis: 'z', sectionValue: 100, minX: 95, maxX: 105, minY: 59, maxY: 66 },
                exec,
              );
              assert.equal(sec.ok, true);
              assert.ok(sec.rows.length === 8);

              const insp = await findTool('mc_blueprint_probe_terrain').execute(
                { mode: 'inspect', coords: [{ x: 112, y: 64, z: 100 }, { x: 100, y: 62, z: 100 }] },
                exec,
              );
              assert.equal(insp.ok, true);
              assert.equal(insp.blocks[0].live.name, 'cobblestone');
              assert.equal(insp.blocks[0].live.category, 'own_structure');

              // 2. Draft using input.kit.mirrorX + columnToGround
              const draft = await findTool('mc_blueprint_draft').execute(
                {
                  code: `
                    function generate(input) {
                      if (!Array.isArray(input.neighborBlueprints) || input.neighborBlueprints.length !== 1) {
                        throw new Error('missing neighborBlueprints');
                      }
                      const half = [
                        ...input.kit.columnToGround(98, 63, 100, 'stone_bricks', { role: 'foundation' }),
                        { x: 96, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
                        { x: 97, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
                        { x: 98, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
                        { x: 99, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
                        { x: 100, y: 64, z: 100, role: 'floor', itemName: 'stone_bricks' },
                        { x: 96, y: 65, z: 100, role: 'roof', itemName: 'stone_brick_stairs', facing: 'east', half: 'bottom' },
                      ];
                      return { label: '对称石拱桥', blocks: input.kit.mirrorX(half, 100), reservedAir: [] };
                    }
                  `,
                },
                exec,
              );
              assert.equal(draft.ok, true, JSON.stringify(draft));
              assert.equal(draft.preview3dAttached, true);

              // 3. Analyze symmetry & terrain fit
              const analysis = await findTool('mc_blueprint_analyze').execute(
                { symmetryAxis: 'x', symmetryCenter: 100 },
                exec,
              );
              assert.equal(analysis.ok, true);
              assert.equal(analysis.symmetry.isSymmetric, true);
              assert.equal(analysis.terrainFit.ok, true);

              // 4. Slice + Camera six_views + Restore slice
              const sliceAdd = await findTool('mc_blueprint_slice').execute(
                { action: 'add', axis: 'y', op: '>', value: 64, label: '看桥面' },
                exec,
              );
              assert.equal(sliceAdd.ok, true);
              assert.equal(sliceAdd.activeSlices.length, 1);

              const camShot = await findTool('mc_blueprint_camera').execute(
                { view: 'six_views', includeTerrain: true },
                exec,
              );
              assert.equal(camShot.ok, true);
              assert.equal(camShot.panels.length, 6);
              assert.equal(camShot.activeSlices.length, 1);

              const sliceClear = await findTool('mc_blueprint_slice').execute({ action: 'clear' }, exec);
              assert.equal(sliceClear.ok, true);
              assert.equal(sliceClear.clearedCount, 1);

              // 5. Incremental patch (add symmetric torches at x=98 & x=102)
              const patched = await findTool('mc_blueprint_patch').execute(
                {
                  set: [
                    { x: 98, y: 65, z: 100, role: 'torch', itemName: 'torch' },
                    { x: 102, y: 65, z: 100, role: 'torch', itemName: 'torch' },
                  ],
                  renderView: 'none',
                },
                exec,
              );
              assert.equal(patched.ok, true);
              assert.equal(patched.stats.setCount, 2);

              // 6. Commit
              const committed = await findTool('mc_blueprint_commit').execute(
                { architectNotes: '对称石拱桥，桥墩插河床，桥面加双对称火把。' },
                exec,
              );
              assert.equal(committed.ok, true);
              assert.ok(attached.length >= 2, 'draft + camera both attached PNG images');
              return { status: 'completed' };
            },
          },
        };
      },
    },
  };

  const host = {
    getEntityBlueprintRuntimeContext() {
      return {
        bot,
        worldKey: 'w1',
        selfPos: { x: 95, y: 64, z: 100 },
        inventoryCounts: new Map([['stone_bricks', 256], ['stone_brick_stairs', 64], ['torch', 16]]),
        ownBlueprints: [neighborBp],
        isSelfPlaced: () => false,
        isProtectedPlayerBlock: () => false,
      };
    },
    async commitDesignedBlueprint(_eid, spec) {
      committedSpecs.push(spec);
      return { ok: true, spec };
    },
    notifyBlueprintDesignFinished(_eid, res) {
      finishedResult = res;
    },
    getVisionService: () => null,
  };

  const { controller, dispose } = registerMcBlueprintArchitect(mockCtx, host);
  try {
    assert.equal(registeredTools.length, MC_BLUEPRINT_TOOL_NAMES.length);
    const ack = controller.dispatchDesign({
      entityId: 'ent_studio_test',
      id: 'bridge_studio_1',
      mode: 'design',
      label: '河上对称石桥',
      anchor: { x: 100, y: 64, z: 100 },
      footprintHint: '11x3',
      terrainSummary: '东西两岸 y=63，中间河宽 7 格',
      prompt: '造一座对称石桥跨河',
    });
    assert.equal(ack.ok, true);
    await controller.awaitIdle();
    assert.ok(finishedResult?.ok, 'finished with ok=true');
    assert.equal(committedSpecs.length, 1);
    assert.ok(committedSpecs[0].blocks.some((b) => b.x === 98 && b.y === 65 && b.itemName === 'torch'));
    assert.ok(committedSpecs[0].blocks.some((b) => b.x === 102 && b.y === 65 && b.itemName === 'torch'));
  } finally {
    dispose();
  }
});

// ---------------------------------------------------------------------------
// Test 7: Dense hillside byte-budget guard + cross-entity same-world ID collision guard
// ---------------------------------------------------------------------------
await test('7. Dense 60k-voxel hillside stays under worker JSON budget & cross-entity same-world ID collision is blocked', async () => {
  // Dense solid mountain bot: every block y <= 63 + max(0, x-100) is stone/grass -> ~60,000 non-air voxels in sandbox!
  const hillBot = {
    entity: { position: { x: 100.5, y: 64, z: 100.5 }, yaw: 0, pitch: 0 },
    entities: {},
    time: { timeOfDay: 6000 },
    isRaining: false,
    blockAt(pt) {
      const x = Math.floor(pt.x);
      const y = Math.floor(pt.y);
      const surf = 63 + Math.max(0, Math.min(18, x - 100));
      if (y > surf) return { name: 'air', metadata: 0, boundingBox: 'empty', getProperties: () => ({}) };
      return {
        name: y === surf ? 'grass_block' : 'stone',
        metadata: 0,
        boundingBox: 'block',
        getProperties: () => ({}),
      };
    },
  };
  const sb = new BlueprintSiteSandbox({
    bot: hillBot,
    anchor: { x: 100, y: 64, z: 100 },
    footprintHint: '24x16',
    maxRadius: 28,
  });
  assert.ok(sb.liveVoxels.size > 40_000, `expected >40k live voxels on dense hillside, got ${sb.liveVoxels.size}`);
  const workerTerrain = sb.toWorkerTerrainInput();
  // Deep buried rock is filtered for speed while full surface/hillside heightmap is preserved
  assert.ok(Object.keys(workerTerrain.voxelMap).length < sb.liveVoxels.size, 'deep underground stone skipped for speed');
  assert.equal(workerTerrain.surfaceYMap['115,100'], 78);

  // Even an explicit > 700 KB input payload succeeds cleanly with no artificial byte cap
  const bigPad = 'x'.repeat(700_000);
  const jsRes = await runBlueprintDraftJs({
    code: `function generate(input) { return { label: 'hill_ok', blocks: [{ x: 100, y: 64, z: 100, role: 'floor', itemName: 'oak_planks' }], reservedAir: [] }; }`,
    input: { anchor: sb.anchor, terrain: workerTerrain, bigPad },
    timeoutMs: 2500,
  });
  assert.equal(jsRes.ok, true, jsRes.error);

  // Cross-entity same-world ID collision guard
  let releaseEntityA;
  const entityABlock = new Promise((resolve) => { releaseEntityA = resolve; });
  const mockCtx = {
    kernel: { gate: { running: true } },
    tools: { register: () => () => {}, restrict: () => () => {} },
    prompts: { section: () => () => {} },
    entities: {
      onAttach: () => () => {},
      get: (eid) => ({
        entityId: eid,
        loops: {
          async runOnce() {
            await entityABlock;
            return { status: 'completed' };
          },
        },
      }),
    },
  };
  const host = {
    getEntityBlueprintRuntimeContext: () => ({
      bot: hillBot,
      worldKey: 'shared_overworld',
      selfPos: { x: 100, y: 64, z: 100 },
      inventoryCounts: new Map(),
      ownBlueprints: [],
      isSelfPlaced: () => false,
      isProtectedPlayerBlock: () => false,
    }),
    commitDesignedBlueprint: async (_e, spec) => ({ ok: true, spec }),
    notifyBlueprintDesignFinished: () => {},
  };
  const { controller, dispose } = registerMcBlueprintArchitect(mockCtx, host);
  try {
    const ackA = controller.dispatchDesign({
      entityId: 'entity_A',
      id: 'home9x9',
      mode: 'revise',
      anchor: { x: 100, y: 64, z: 100 },
      terrainSummary: '平地',
      prompt: '翻修主屋',
    });
    assert.equal(ackA.ok, true);
    const ackB = controller.dispatchDesign({
      entityId: 'entity_B',
      id: 'home9x9',
      mode: 'revise',
      anchor: { x: 100, y: 64, z: 100 },
      terrainSummary: '平地',
      prompt: '也来翻修同一座主屋',
    });
    assert.equal(ackB.ok, false, 'second entity must not duplicate-design same shared blueprint ID');
    assert.equal(ackB.status, 'busy');
    assert.ok(ackB.detail.includes('队友正在起草/修订共享蓝图'));
    releaseEntityA();
    await controller.awaitIdle();
  } finally {
    dispose();
  }
});

// ---------------------------------------------------------------------------
// Test: New input.kit primitives (frameBox, gableRoof, pyramidRoof, archSpan) & structureKind relaxation
// ---------------------------------------------------------------------------
await test('New input.kit roof/frame/arch primitives validate with zero floating errors and organic relaxes stair check', async () => {
  // 1) Cottage using frameBox + gableRoof
  const cottageRes = await runBlueprintDraftJs({
    code: `
      function generate(input) {
        const map = new Map();
        const put = (b) => map.set(b.x + ',' + b.y + ',' + b.z, b);
        for (const b of input.kit.fillBox(0, 63, 0, 6, 63, 6, 'stone_bricks', { role: 'foundation' })) put(b);
        for (const b of input.kit.fillBox(1, 64, 1, 5, 64, 5, 'oak_planks', { role: 'floor' })) put(b);
        for (const b of input.kit.fillBox(0, 64, 0, 6, 67, 6, 'birch_planks', { role: 'wall', hollow: true })) put(b);
        for (const b of input.kit.frameBox(0, 64, 0, 6, 67, 6, 'oak_log', { role: 'wall' })) put(b);
        for (const b of input.kit.gableRoof({
          x0: 0, x1: 6, z0: 0, z1: 6, yBase: 67,
          ridgeAxis: 'z', stairItem: 'spruce_stairs', slabItem: 'spruce_slab',
          gableItem: 'birch_planks', backingItem: 'spruce_planks', overhang: 1, cornice: true,
        })) put(b);
        return { label: 'Kit小屋', structureKind: 'building', blocks: [...map.values()], reservedAir: [] };
      }
    `,
    input: { anchor: { x: 3, y: 64, z: 3 }, terrain: { surfaceYMap: {}, voxelMap: {}, protectedKeys: [], waterSourceKeys: [] } },
    timeoutMs: 2500,
  });
  assert.equal(cottageRes.ok, true, cottageRes.error);
  const cottageVal = validateBlueprintDraft({
    id: 'kit_cottage',
    worldKey: 'w1',
    label: cottageRes.label,
    structureKind: cottageRes.structureKind,
    origin: { x: 3, y: 64, z: 3 },
    blocks: cottageRes.blocks,
    reservedAir: cottageRes.reservedAir,
  });
  assert.equal(cottageVal.ok, true, `cottage validation failed: ${cottageVal.errors?.join('; ')}`);

  // 2) Pavilion using frameBox + pyramidRoof
  const pavRes = await runBlueprintDraftJs({
    code: `
      function generate(input) {
        const map = new Map();
        const put = (b) => map.set(b.x + ',' + b.y + ',' + b.z, b);
        for (const b of input.kit.fillBox(10, 63, 10, 14, 63, 14, 'stone_bricks', { role: 'foundation' })) put(b);
        for (const b of input.kit.frameBox(10, 64, 10, 14, 67, 14, 'oak_log', { role: 'wall' })) put(b);
        for (const b of input.kit.pyramidRoof({
          x0: 10, x1: 14, z0: 10, z1: 14, yBase: 67,
          stairItem: 'birch_stairs', slabItem: 'birch_slab', backingItem: 'birch_planks', overhang: 1,
        })) put(b);
        return { label: 'Kit凉亭', structureKind: 'pavilion', blocks: [...map.values()], reservedAir: [] };
      }
    `,
    input: { anchor: { x: 12, y: 64, z: 12 }, terrain: { surfaceYMap: {}, voxelMap: {}, protectedKeys: [], waterSourceKeys: [] } },
    timeoutMs: 2500,
  });
  assert.equal(pavRes.ok, true, pavRes.error);
  const pavVal = validateBlueprintDraft({
    id: 'kit_pavilion',
    worldKey: 'w1',
    label: pavRes.label,
    structureKind: pavRes.structureKind,
    origin: { x: 12, y: 64, z: 12 },
    blocks: pavRes.blocks,
    reservedAir: pavRes.reservedAir,
  });
  assert.equal(pavVal.ok, true, `pavilion validation failed: ${pavVal.errors?.join('; ')}`);

  // 3) Arch span bridge
  const archRes = await runBlueprintDraftJs({
    code: `
      function generate(input) {
        const blocks = input.kit.archSpan({
          x0: 20, x1: 30, z0: 0, z1: 2, yBase: 63, rise: 2,
          spanAxis: 'x', deckItem: 'stone_bricks', archItem: 'cobblestone',
        });
        return { label: 'Kit拱桥', structureKind: 'bridge', blocks, reservedAir: [] };
      }
    `,
    input: { anchor: { x: 25, y: 65, z: 1 }, terrain: { surfaceYMap: {}, voxelMap: {}, protectedKeys: [], waterSourceKeys: [] } },
    timeoutMs: 2500,
  });
  assert.equal(archRes.ok, true, archRes.error);
  const archVal = validateBlueprintDraft({
    id: 'kit_arch',
    worldKey: 'w1',
    label: archRes.label,
    structureKind: archRes.structureKind,
    origin: { x: 25, y: 65, z: 1 },
    blocks: archRes.blocks,
    reservedAir: archRes.reservedAir,
  });
  assert.equal(archVal.ok, true, `arch validation failed: ${archVal.errors?.join('; ')}`);

  // 4) Outward-facing stairs labeled role=roof: building rejects, organic downgrades to warning
  const outwardHullBlocks = [
    { x: 0, y: 63, z: 0, role: 'foundation', itemName: 'spruce_planks' },
    { x: 4, y: 63, z: 0, role: 'foundation', itemName: 'spruce_planks' },
    { x: 0, y: 63, z: 1, role: 'foundation', itemName: 'spruce_planks' },
    { x: 4, y: 63, z: 1, role: 'foundation', itemName: 'spruce_planks' },
    { x: 0, y: 64, z: 0, role: 'roof', itemName: 'spruce_stairs', facing: 'west', half: 'bottom' },
    { x: 0, y: 64, z: 1, role: 'roof', itemName: 'spruce_stairs', facing: 'west', half: 'bottom' },
    { x: 4, y: 64, z: 0, role: 'roof', itemName: 'spruce_stairs', facing: 'east', half: 'bottom' },
    { x: 4, y: 64, z: 1, role: 'roof', itemName: 'spruce_stairs', facing: 'east', half: 'bottom' },
  ];
  const asBuilding = validateBlueprintDraft({
    id: 'hull_as_bldg',
    worldKey: 'w1',
    origin: { x: 2, y: 64, z: 0 },
    structureKind: 'building',
    blocks: outwardHullBlocks,
    reservedAir: [],
  });
  assert.equal(asBuilding.ok, false, 'building should still reject outward roof stairs');
  const asOrganic = validateBlueprintDraft({
    id: 'hull_as_organic',
    worldKey: 'w1',
    origin: { x: 2, y: 64, z: 0 },
    structureKind: 'organic',
    blocks: outwardHullBlocks,
    reservedAir: [],
  });
  assert.equal(asOrganic.ok, true, `organic should warn instead of reject: ${asOrganic.errors?.join('; ')}`);
  assert.ok(asOrganic.warnings.some((w) => w.includes('structureKind=organic')));
});

// ---------------------------------------------------------------------------
// Test 9: Non-blueprint player build clustering + tree exclusion + knownFacilities + wide default radius
// ---------------------------------------------------------------------------
await test('9. Non-blueprint player builds cluster cleanly (skipping natural trees), include knownFacilities & omit footprintHint cap', async () => {
  const map = new Map();
  for (let z = 70; z <= 130; z += 1) {
    for (let x = 70; x <= 130; x += 1) {
      map.set(`${x},62,${z}`, { name: 'dirt' });
      map.set(`${x},63,${z}`, { name: 'grass_block' });
    }
  }
  // Player's 4x4 lava cauldron shed (stone_bricks + oak_log pillars + glass + lava_cauldron), NOT in ownBlueprints
  for (let x = 108; x <= 112; x += 1) {
    for (let z = 108; z <= 112; z += 1) {
      map.set(`${x},64,${z}`, { name: 'stone_bricks' });
      map.set(`${x},68,${z}`, { name: 'stone_bricks' });
    }
  }
  for (const [px, pz] of [
    [108, 108],
    [112, 108],
    [108, 112],
    [112, 112],
  ]) {
    for (let y = 65; y <= 67; y += 1) {
      map.set(`${px},${y},${pz}`, { name: 'oak_log', properties: { axis: 'y' } });
    }
  }
  map.set('110,65,110', { name: 'lava_cauldron' });
  map.set('110,69,108', { name: 'glass' });

  // Natural oak tree near the shed (oak_log + oak_leaves canopy) must NOT be clustered as man-made
  for (let y = 64; y <= 67; y += 1) {
    map.set(`103,${y},108`, { name: 'oak_log', properties: { axis: 'y' } });
  }
  for (let dx = -1; dx <= 1; dx += 1) {
    for (let dz = -1; dz <= 1; dz += 1) {
      map.set(`${103 + dx},68,${108 + dz}`, { name: 'oak_leaves' });
    }
  }

  const bot = createGridBot(map);
  const neighborBp = makeNeighborBlueprint();
  const sandbox = new BlueprintSiteSandbox({
    bot,
    anchor: { x: 100, y: 64, z: 100 },
    // Deliberately omit footprintHint
    ownBlueprints: [neighborBp],
    currentBlueprintId: 'new_hall',
    isProtectedPlayerBlock: (_p, n) => n === 'lava_cauldron' || n === 'stone_bricks' || n === 'glass',
    knownFacilities: [
      {
        source: 'world_note',
        id: 'iron_farm_note',
        label: '地下刷铁机',
        kind: 'pinned_note',
        detail: '底座西南地下两格封死着刷铁机，严禁挖破',
        isProtected: true,
      },
    ],
  });

  assert.ok(sandbox.bounds.maxX - sandbox.anchor.x >= 22, 'default sandbox radius without footprintHint should be >= 22');
  assert.ok(sandbox.externalStructures.length >= 1, 'player cauldron shed should be detected in externalStructures');
  const shed = sandbox.externalStructures.find((e) => e.functionalBlocks.some((f) => f.includes('lava_cauldron')));
  assert.ok(shed, 'should cluster lava cauldron shed with functionalBlocks');
  assert.equal(shed.label, '炼药锅/设施棚');
  assert.equal(shed.isProtected, true);
  assert.ok(shed.bounds.min.x >= 108, `natural tree at x=103 must not be absorbed into shed (got minX=${shed.bounds.min.x})`);
  assert.ok(shed.dominantMaterials.some((m) => m.includes('stone_bricks')));
  assert.ok(shed.dominantMaterials.some((m) => m.includes('oak_log')));

  assert.equal(sandbox.neighborBlueprints.length, 1);
  assert.ok(
    Array.isArray(sandbox.neighborBlueprints[0].dominantMaterials) &&
      sandbox.neighborBlueprints[0].dominantMaterials.length > 0,
    'neighborBlueprints should include dominantMaterials',
  );

  const envText = sandbox.formatEnvironmentContext();
  assert.ok(envText.includes('炼药锅/设施棚'), 'environment context should list external player shed');
  assert.ok(envText.includes('地下刷铁机'), 'environment context should include world note facility');
  assert.ok(envText.includes('neighbor_cottage'), 'environment context should list neighbor blueprint');
});

// ---------------------------------------------------------------------------
// Test 10: noTouchZones hard validation + worker isNoTouch + architect prompt/input + schema hygiene
// ---------------------------------------------------------------------------
await test('10. noTouchZones hard-blocks drafts/reservedAir/door/bed, exposes input.terrain.isNoTouch, replaces footprintHint in mc_blueprint schema', async () => {
  const zones = normalizeBlueprintNoTouchZones([
    { label: '地下刷铁机', min: { x: 10, y: 60, z: 10 }, max: { x: 14, y: 66, z: 14 } },
    { label: '告示牌点', center: { x: 20, y: 64, z: 20 }, radius: 1, yMin: 63, yMax: 66 },
  ]);
  assert.equal(zones.length, 2);

  // Block collision (even with bot: null)
  const hitBlock = validateBlueprintDraft({
    id: 'nt_block',
    worldKey: 'w1',
    origin: { x: 10, y: 64, z: 10 },
    blocks: [{ x: 12, y: 64, z: 12, role: 'floor', itemName: 'oak_planks' }],
    reservedAir: [],
    noTouchZones: zones,
  });
  assert.equal(hitBlock.ok, false);
  assert.ok(hitBlock.errors.some((e) => e.includes('显式禁动区域') && e.includes('地下刷铁机')));

  // reservedAir collision
  const hitAir = validateBlueprintDraft({
    id: 'nt_air',
    worldKey: 'w1',
    origin: { x: 8, y: 64, z: 8 },
    blocks: [{ x: 8, y: 64, z: 8, role: 'floor', itemName: 'oak_planks' }],
    reservedAir: [{ x: 10, y: 64, z: 10, reason: 'terrain_clear' }],
    noTouchZones: zones,
  });
  assert.equal(hitAir.ok, false);
  assert.ok(hitAir.errors.some((e) => e.includes('显式禁动区域')));

  // Door upper half collision
  const hitDoorTop = validateBlueprintDraft({
    id: 'nt_door',
    worldKey: 'w1',
    origin: { x: 12, y: 66, z: 12 },
    blocks: [
      { x: 12, y: 66, z: 12, role: 'floor', itemName: 'oak_planks' },
      { x: 12, y: 67, z: 12, role: 'door', itemName: 'oak_door', facing: 'south' },
    ],
    reservedAir: [],
    noTouchZones: [{ label: '吊顶禁区', min: { x: 12, y: 68, z: 12 }, max: { x: 12, y: 68, z: 12 } }],
  });
  assert.equal(hitDoorTop.ok, false);
  assert.ok(hitDoorTop.errors.some((e) => e.includes('吊顶禁区')));

  // Bed head collision
  const hitBedHead = validateBlueprintDraft({
    id: 'nt_bed',
    worldKey: 'w1',
    origin: { x: 10, y: 64, z: 10 },
    blocks: [
      { x: 8, y: 64, z: 10, role: 'floor', itemName: 'oak_planks' },
      { x: 9, y: 64, z: 10, role: 'floor', itemName: 'oak_planks' },
      { x: 10, y: 64, z: 10, role: 'floor', itemName: 'oak_planks' },
      { x: 9, y: 65, z: 10, role: 'furnishing', itemName: 'red_bed', facing: 'east' },
    ],
    reservedAir: [],
    noTouchZones: [{ label: '床头禁区', min: { x: 10, y: 65, z: 10 }, max: { x: 10, y: 65, z: 10 } }],
  });
  assert.equal(hitBedHead.ok, false);
  assert.ok(hitBedHead.errors.some((e) => e.includes('床头禁区')));

  // Worker sandbox exposes input.terrain.isNoTouch and folds it into isProtected
  const vmRes = await runBlueprintDraftJs({
    code: `
      function generate(input) {
        if (!input.terrain.isNoTouch(12, 64, 12)) throw new Error('isNoTouch missed zone');
        if (!input.terrain.isProtected(12, 64, 12)) throw new Error('isProtected missed noTouchZone');
        if (input.terrain.isNoTouch(30, 64, 30)) throw new Error('isNoTouch false positive');
        return { blocks: [{ x: 30, y: 64, z: 30, role: 'floor', itemName: 'oak_planks' }], reservedAir: [] };
      }
    `,
    input: {
      terrain: {
        surfaceYMap: {},
        voxelMap: {},
        protectedKeys: [],
        waterSourceKeys: [],
        noTouchZones: zones,
      },
    },
    timeoutMs: 2500,
  });
  assert.equal(vmRes.ok, true, vmRes.error);

  // Architect session omits footprintHint cap from prompt and passes noTouchZones / externalStructures / knownFacilities
  const map = new Map();
  for (let z = -12; z <= 12; z += 1) {
    for (let x = -12; x <= 12; x += 1) {
      map.set(`${x},63,${z}`, { name: 'grass_block' });
    }
  }
  for (let x = 5; x <= 7; x += 1) {
    for (let z = 5; z <= 7; z += 1) {
      map.set(`${x},64,${z}`, { name: 'stone_bricks' });
    }
  }
  map.set('6,65,6', { name: 'lava_cauldron' });
  const bot = createGridBot(map);
  const toolsByName = new Map();
  let capturedPrompt = '';
  let finishedResolve;
  const finishedPromise = new Promise((r) => { finishedResolve = r; });

  const mockCtx = {
    kernel: { gate: { running: true } },
    prompts: {
      section() {
        return () => {};
      },
    },
    entities: {
      onAttach() {
        return () => {};
      },
      get: (eid) => ({
        entityId: eid,
        loops: {
          runOnce: async (_spec, trigger) => {
            capturedPrompt = String(trigger?.content ?? '');
            const draftTool = toolsByName.get('mc_blueprint_draft');
            const exec = { entityId: eid, trigger };
            const draftRes = await draftTool.execute(
              {
                code: `
                  function generate(input) {
                    if (!Array.isArray(input.noTouchZones) || input.noTouchZones.length !== 1) throw new Error('missing noTouchZones');
                    if (!Array.isArray(input.externalStructures) || input.externalStructures.length < 1) throw new Error('missing externalStructures');
                    if (!Array.isArray(input.knownFacilities) || input.knownFacilities.length !== 1) throw new Error('missing knownFacilities');
                    return { blocks: [{ x: 0, y: 64, z: 0, role: 'floor', itemName: 'oak_planks' }], reservedAir: [] };
                  }
                `,
                label: '测试建筑',
              },
              exec,
            );
            assert.equal(draftRes.ok, true, JSON.stringify(draftRes));
            const commitTool = toolsByName.get('mc_blueprint_commit');
            const commitRes = await commitTool.execute({ architectNotes: '已验证禁动区、外部人造物与已知设施上下文' }, exec);
            assert.equal(commitRes.ok, true, JSON.stringify(commitRes));
            return { status: 'completed' };
          },
        },
      }),
      list: () => [{ id: 'e1' }],
    },
    on: () => () => {},
    effect: () => () => {},
    tools: {
      register: (def) => {
        toolsByName.set(def.name, def);
        return () => toolsByName.delete(def.name);
      },
    },
    loops: {
      define: () => () => {},
    },
  };

  const { controller, dispose } = registerMcBlueprintArchitect(mockCtx, {
    getEntityBlueprintRuntimeContext: () => ({
      bot,
      worldKey: 'w1',
      selfPos: { x: 0, y: 64, z: 0 },
      inventoryCounts: new Map([['oak_planks', 64]]),
      ownBlueprints: [],
      isSelfPlaced: () => false,
      isProtectedPlayerBlock: (_p, n) => n === 'lava_cauldron' || n === 'stone_bricks',
    }),
    commitDesignedBlueprint: async (_eid, spec) => ({ ok: true, spec }),
    notifyBlueprintDesignFinished: (_eid, res) => finishedResolve(res),
  });

  try {
    const ack = controller.dispatchDesign({
      entityId: 'e1',
      id: 'ctx_test',
      mode: 'design',
      label: '上下文测试',
      anchor: { x: 0, y: 64, z: 0 },
      footprintHint: '6x6',
      noTouchZones: [{ label: '禁动测试区', min: { x: 5, y: 64, z: 5 }, max: { x: 7, y: 66, z: 7 } }],
      knownFacilities: [{ source: 'world_note', label: '主备忘', kind: 'pinned_note', detail: '不要拆东边棚子', isProtected: true }],
      terrainSummary: '平地测试',
      prompt: '在空地建一个简洁的测试地板',
    });
    assert.equal(ack.ok, true);
    const done = await finishedPromise;
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(capturedPrompt.includes('期望占地提示'), false, 'architect prompt must not include footprintHint');
    assert.ok(capturedPrompt.includes('不限制建造占地大小'));
    assert.ok(capturedPrompt.includes('禁动测试区'));
    assert.ok(capturedPrompt.includes('炼药锅/设施棚'));
    assert.ok(capturedPrompt.includes('不要拆东边棚子'));
  } finally {
    dispose();
  }

  // mc_blueprint schema exposes noTouchZones and removes footprintHint, keeps immersion hygiene
  const mcTools = createMcTools({});
  const bpTool = mcTools.find((t) => t.name === 'mc_blueprint');
  assert.ok(bpTool, 'mc_blueprint tool should exist');
  assert.ok(bpTool.parameters.properties.noTouchZones, 'mc_blueprint should expose noTouchZones');
  assert.equal(bpTool.parameters.properties.footprintHint, undefined, 'mc_blueprint should remove footprintHint');
  assert.equal(bpTool.description.includes('小脑'), false);
  assert.equal(bpTool.parameters.properties.prompt.description.includes('小脑'), false);
});

// ---------------------------------------------------------------------------
// Test 11: Exact blueprint materials by default + stone family / glass variant isolation
// ---------------------------------------------------------------------------
await test('11. Blueprint defaults to strict exact materials, isolates stone/glass families, and auto-crafts exact stairs', async () => {
  // 1) mc_blueprint_draft defaults to strictMaterials: true -> acceptGroup = exact (except water/farmland)
  const map = new Map();
  for (let z = -6; z <= 6; z += 1) {
    for (let x = -6; x <= 6; x += 1) {
      map.set(`${x},63,${z}`, { name: 'grass_block' });
    }
  }
  const bot = createGridBot(map);
  const toolsByName = new Map();
  let committedSpec = null;
  let finishedResolve;
  const finishedPromise = new Promise((r) => { finishedResolve = r; });

  const mockCtx = {
    kernel: { gate: { running: true } },
    prompts: { section: () => () => {} },
    entities: {
      onAttach: () => () => {},
      get: (eid) => ({
        entityId: eid,
        loops: {
          runOnce: async (_spec, trigger) => {
            const exec = { entityId: eid, trigger };
            const draftRes = await toolsByName.get('mc_blueprint_draft').execute(
              {
                code: `
                  function generate() {
                    return {
                      blocks: [
                        { x: 0, y: 64, z: 0, role: 'foundation', itemName: 'deepslate_bricks' },
                        { x: 1, y: 64, z: 0, role: 'wall', itemName: 'spruce_planks' },
                        { x: 2, y: 64, z: 0, role: 'window', itemName: 'blue_stained_glass' },
                        { x: 3, y: 64, z: 0, role: 'door', itemName: 'spruce_door', facing: 'south' },
                        { x: 4, y: 64, z: 0, role: 'roof', itemName: 'deepslate_tile_stairs', facing: 'east' },
                        { x: 5, y: 64, z: 0, role: 'torch', itemName: 'soul_torch' },
                        { x: 0, y: 65, z: 0, role: 'torch', itemName: 'torch' },
                        { x: 1, y: 65, z: 0, role: 'water', itemName: 'water' },
                        { x: 2, y: 65, z: 0, role: 'farmland', itemName: 'farmland' },
                      ],
                      reservedAir: [],
                    };
                  }
                `,
                label: '精准用料测试',
                structureKind: 'utility',
                allowOpenWater: true,
              },
              exec,
            );
            assert.equal(draftRes.ok, true, JSON.stringify(draftRes));
            const commitRes = await toolsByName.get('mc_blueprint_commit').execute(
              { architectNotes: '默认严格精准用料' },
              exec,
            );
            assert.equal(commitRes.ok, true, JSON.stringify(commitRes));
            return { status: 'completed' };
          },
        },
      }),
      list: () => [{ id: 'e1' }],
    },
    on: () => () => {},
    effect: () => () => {},
    tools: {
      register: (def) => {
        toolsByName.set(def.name, def);
        return () => toolsByName.delete(def.name);
      },
    },
    loops: { define: () => () => {} },
  };

  const { controller, dispose } = registerMcBlueprintArchitect(mockCtx, {
    getEntityBlueprintRuntimeContext: () => ({
      bot,
      worldKey: 'w1',
      selfPos: { x: 0, y: 64, z: 0 },
      inventoryCounts: new Map(),
      ownBlueprints: [],
      isSelfPlaced: () => false,
      isProtectedPlayerBlock: () => false,
    }),
    commitDesignedBlueprint: async (_eid, spec) => {
      committedSpec = spec;
      return { ok: true, spec };
    },
    notifyBlueprintDesignFinished: (_eid, res) => finishedResolve(res),
  });

  try {
    controller.dispatchDesign({
      entityId: 'e1',
      id: 'exact_mat_test',
      mode: 'design',
      label: '精准用料',
      anchor: { x: 0, y: 64, z: 0 },
      terrainSummary: '平地',
      prompt: '使用深板岩砖、云杉门、蓝染色玻璃和灵魂火把',
    });
    const done = await finishedPromise;
    assert.equal(done.ok, true, JSON.stringify(done));
  } finally {
    dispose();
  }

  assert.ok(committedSpec);
  const byItem = new Map(committedSpec.blocks.map((b) => [b.itemName, b]));
  for (const name of ['deepslate_bricks', 'spruce_planks', 'blue_stained_glass', 'spruce_door', 'deepslate_tile_stairs', 'soul_torch', 'torch']) {
    assert.equal(byItem.get(name)?.acceptGroup, 'exact', `${name} must default to acceptGroup='exact'`);
  }
  assert.equal(byItem.get('water')?.acceptGroup, 'water');
  assert.equal(byItem.get('farmland')?.acceptGroup, 'farmland');

  // Torch <-> wall_torch exact equivalence, but never torch <-> soul_torch
  assert.equal(matchesBlueprintBlock('wall_torch', byItem.get('torch')), true);
  assert.equal(matchesBlueprintBlock('soul_torch', byItem.get('torch')), false);
  assert.equal(matchesBlueprintBlock('soul_wall_torch', byItem.get('soul_torch')), true);
  assert.equal(matchesBlueprintBlock('torch', byItem.get('soul_torch')), false);

  // 2) Even in relaxed (strictMaterials: false) groups, stone families and glass variants do not downgrade
  const relaxed = validateBlueprintDraft({
    id: 'relaxed_fam',
    worldKey: 'w1',
    strictMaterials: false,
    origin: { x: 0, y: 64, z: 0 },
    blocks: [
      { x: 0, y: 64, z: 0, role: 'foundation', itemName: 'deepslate_bricks' },
      { x: 1, y: 64, z: 0, role: 'foundation', itemName: 'deepslate_tile_stairs', facing: 'east' },
      { x: 2, y: 64, z: 0, role: 'foundation', itemName: 'blackstone' },
      { x: 3, y: 64, z: 0, role: 'foundation', itemName: 'prismarine_stairs', facing: 'east' },
      { x: 4, y: 64, z: 0, role: 'window', itemName: 'blue_stained_glass' },
    ],
  });
  assert.equal(relaxed.ok, true);
  const rByX = new Map(relaxed.spec.blocks.map((b) => [b.x, b]));
  assert.equal(matchesBlueprintBlock('cobblestone', rByX.get(0)), false);
  assert.equal(matchesBlueprintBlock('cobbled_deepslate', rByX.get(0)), false);
  assert.equal(matchesBlueprintBlock('deepslate_bricks', rByX.get(0)), true);
  assert.equal(matchesBlueprintBlock('cobblestone_stairs', rByX.get(1)), false);
  assert.equal(matchesBlueprintBlock('deepslate_brick_stairs', rByX.get(1)), true);
  assert.equal(matchesBlueprintBlock('cobblestone', rByX.get(2)), false);
  assert.equal(matchesBlueprintBlock('cobblestone_stairs', rByX.get(3)), false);
  assert.equal(matchesBlueprintBlock('glass', rByX.get(4)), false);
  assert.equal(matchesBlueprintBlock('blue_stained_glass_pane', rByX.get(4)), true);

  const rep = verifyBlueprintIntegrity(
    bot,
    relaxed.spec,
    new Map([['cobblestone', 64], ['cobblestone_stairs', 64], ['glass', 64]]),
  );
  assert.equal(rep.materialShortfall.deepslate_bricks, 1);
  assert.equal(rep.materialShortfall.deepslate_tile_stairs, 1);
  assert.equal(rep.materialShortfall.blackstone, 1);
  assert.equal(rep.materialShortfall.prismarine_stairs, 1);
  assert.equal(rep.materialShortfall.blue_stained_glass, 1);

  // 3) build_blueprint defaults to allowSubstituteMaterials: false, yet auto-crafts exact stairs
  let placedCalls = 0;
  const noSubBp = {
    id: 'no_sub_default',
    label: '禁平替默认',
    bounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 1, y: 64, z: 0 } },
    blocks: [
      { x: 0, y: 64, z: 0, role: 'foundation', itemName: 'stone_bricks', acceptGroup: 'stone_like' },
      { x: 1, y: 64, z: 0, role: 'wall', itemName: 'spruce_planks', acceptGroup: 'planks' },
    ],
  };
  const noSubRes = await runBuildBlueprintBehavior(
    {
      aborted: false,
      sense: {
        vitals: async () => ({ position: { x: 0.5, y: 64, z: 2.0 } }),
        inventory: async () => ({ readable: true, items: [{ name: 'cobblestone', count: 32 }, { name: 'oak_planks', count: 32 }] }),
        blueprintStore: async () => ({
          ok: true,
          blueprint: noSubBp,
          report: {
            summary: { state: 'in_progress', intactCount: 0, checkedBlocks: 2 },
            missing: noSubBp.blocks,
            wrongBlocks: [],
            blockedAir: [],
            materialShortfall: { stone_bricks: 1, spruce_planks: 1 },
          },
        }),
      },
      actions: {
        place: async () => { placedCalls += 1; return { ok: true }; },
        manageBlueprint: async () => ({
          ok: true,
          report: { summary: { state: 'in_progress', intactCount: 0, checkedBlocks: 2 }, missing: noSubBp.blocks, wrongBlocks: [], blockedAir: [], materialShortfall: { stone_bricks: 1, spruce_planks: 1 } },
        }),
      },
    },
    { id: 'no_sub_default', maxPasses: 1 },
  );
  assert.equal(noSubRes.ok, false);
  assert.equal(placedCalls, 0, 'build_blueprint default allowSubstituteMaterials=false must refuse cobblestone/oak substitution');

  const invCraft = [{ name: 'spruce_planks', count: 12 }];
  const craftLog = [];
  let stairsDone = 0;
  const exactStairBp = {
    id: 'exact_stair_craft',
    label: '精确楼梯自动合成',
    bounds: { min: { x: 0, y: 65, z: 0 }, max: { x: 3, y: 65, z: 0 } },
    blocks: [0, 1, 2, 3].map((x) => ({ x, y: 65, z: 0, role: 'roof', itemName: 'spruce_stairs', acceptGroup: 'exact', facing: 'east' })),
  };
  const craftRes = await runBuildBlueprintBehavior(
    {
      aborted: false,
      sense: {
        vitals: async () => ({ position: { x: 1.5, y: 64, z: 2.0 } }),
        inventory: async () => ({ readable: true, items: invCraft.map((x) => ({ ...x })) }),
        blueprintStore: async () => ({
          ok: true,
          blueprint: exactStairBp,
          report: stairsDone >= 4
            ? { summary: { state: 'intact', intactCount: 4, checkedBlocks: 4 }, missing: [], wrongBlocks: [], blockedAir: [], materialShortfall: {} }
            : { summary: { state: 'in_progress', intactCount: 0, checkedBlocks: 4 }, missing: exactStairBp.blocks, wrongBlocks: [], blockedAir: [], materialShortfall: {} },
        }),
      },
      actions: {
        craft: async (args) => {
          craftLog.push(args);
          invCraft[0].count -= 6;
          invCraft.push({ name: args.itemName, count: args.count });
          return { ok: true, outcome: 'success', itemName: args.itemName, craftedCount: args.count };
        },
        moveNear: async () => ({ ok: true, outcome: 'success' }),
        place: async () => { stairsDone += 1; return { ok: true, outcome: 'success' }; },
        manageBlueprint: async () => ({
          ok: true,
          report: { summary: { state: stairsDone >= 4 ? 'intact' : 'in_progress', intactCount: stairsDone, checkedBlocks: 4 }, missing: [], wrongBlocks: [], blockedAir: [], materialShortfall: {} },
        }),
      },
    },
    { id: 'exact_stair_craft', maxPasses: 2 },
  );
  assert.equal(craftRes.ok, true, JSON.stringify(craftRes));
  assert.equal(craftLog.length, 1);
  assert.equal(craftLog[0].itemName, 'spruce_stairs');
});

// ---------------------------------------------------------------------------
// Test 12: Cross-restart team self-placed hydration + renovateZones + permanent lava/container locks
// ---------------------------------------------------------------------------
await test('12. Cross-restart team hydration recognizes partner builds, renovateZones unlocks old shells but permanently locks lava/dripstone/cauldron/adjacent walls/chests', async () => {
  // 1) Cross-restart companion self-placed hydration via disk SelfPlacedStore
  const dir = await mkdtemp(join(tmpdir(), 'mc-studio-renovate-'));
  try {
    const store1 = new SelfPlacedStore({ dataDir: dir });
    const entABlocks = new Map();
    for (let x = 843; x <= 847; x += 1) {
      entABlocks.set(`${x},64,-40`, 'birch_planks');
    }
    const entBBlocks = new Map();
    for (let z = -42; z <= -38; z += 1) {
      entBBlocks.set(`845,64,${z}`, 'oak_fence');
    }
    await store1.save('ent_alpha', 'w1', entABlocks);
    await store1.save('ent_beta', 'w1', entBBlocks);

    // Simulate process restart with brand-new store & coordinator
    const store2 = new SelfPlacedStore({ dataDir: dir });
    const coord = new BlueprintCoBuildCoordinator();
    const companionsForBeta = await store2.loadAllEntitiesForWorld('w1', 'ent_beta');
    assert.equal(companionsForBeta.length, 1);
    assert.equal(companionsForBeta[0].entityId, 'ent_alpha');
    const hydrated = coord.hydrateTeamPlacedBlocks('w1', companionsForBeta[0].entityId, companionsForBeta[0].entries.entries());
    assert.equal(hydrated, 5);
    assert.equal(coord.isTeamPlacedBlock('w1', { x: 843, y: 64, z: -40 }, 'birch_planks'), true);
    assert.equal(coord.isTeamPlacedBlock('w1', { x: 847, y: 64, z: -40 }, 'birch_planks'), true);
    // Player's unlogged lava farm block is NEVER marked team-placed
    assert.equal(coord.isTeamPlacedBlock('w1', { x: 860, y: 64, z: -40 }, 'stone_bricks'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // 2) renovateZones unlocks old pavilion shell, but permanently protects lava, adjacent retaining wall, dripstone, cauldron, and chest
  const map = new Map();
  for (let x = 835; x <= 865; x += 1) {
    for (let z = -50; z <= -30; z += 1) {
      map.set(`${x},63,${z}`, { name: 'grass_block' });
    }
  }
  // Old pavilion shell at (843..845, 64, -40)
  map.set('843,64,-40', { name: 'birch_planks' });
  map.set('844,64,-40', { name: 'oak_fence' });
  map.set('845,64,-40', { name: 'stone_bricks' });
  // Player's infinite lava farm right next door (even intentionally swallowed by an overly broad renovateZone!)
  map.set('850,64,-40', { name: 'lava', metadata: 0 });
  map.set('849,64,-40', { name: 'stone_bricks' }); // directly adjacent retaining wall!
  map.set('850,65,-40', { name: 'dripstone_block' });
  map.set('850,66,-40', { name: 'pointed_dripstone' });
  map.set('850,67,-40', { name: 'lava_cauldron' });
  map.set('852,64,-40', { name: 'chest' });
  // Block inside noTouchZones overlapping renovateZones
  map.set('846,64,-40', { name: 'birch_planks' });

  const bot = createGridBot(map);
  const renovateZones = normalizeBlueprintRenovateZones([
    { label: '过宽改造区', min: { x: 842, y: 64, z: -42 }, max: { x: 855, y: 68, z: -38 } },
  ]);
  const noTouchZones = normalizeBlueprintNoTouchZones([
    { label: '显式禁动柱', min: { x: 846, y: 64, z: -40 }, max: { x: 846, y: 64, z: -40 } },
  ]);
  const isProt = (_p, n) =>
    n === 'birch_planks' ||
    n === 'oak_fence' ||
    n === 'stone_bricks' ||
    n === 'lava' ||
    n === 'dripstone_block' ||
    n === 'pointed_dripstone' ||
    n === 'lava_cauldron' ||
    n === 'chest';

  const sandbox = new BlueprintSiteSandbox({
    bot,
    anchor: { x: 845, y: 64, z: -40 },
    renovateZones,
    noTouchZones,
    isProtectedPlayerBlock: isProt,
  });

  // Old pavilion ordinary shell -> unlocked as own_structure
  assert.equal(sandbox.liveVoxels.get('843,64,-40')?.category, 'own_structure');
  assert.equal(sandbox.liveVoxels.get('844,64,-40')?.category, 'own_structure');
  assert.equal(sandbox.liveVoxels.get('845,64,-40')?.category, 'own_structure');
  // Lava farm & chest & noTouchZones -> STILL strictly protected_player_block
  assert.equal(isHardProtectedNeverRenovateBlock('lava_cauldron'), true);
  assert.equal(isHardProtectedNeverRenovateBlock('pointed_dripstone'), true);
  assert.equal(isHardProtectedNeverRenovateBlock('dripstone_block'), true);
  assert.equal(isHardProtectedNeverRenovateBlock('chest'), true);
  assert.equal(isAdjacentToLava(bot, { x: 849, y: 64, z: -40 }), true);
  assert.equal(sandbox.liveVoxels.get('850,64,-40')?.category, 'protected_player_block');
  assert.equal(sandbox.liveVoxels.get('849,64,-40')?.category, 'protected_player_block', 'wall adjacent to lava must stay protected');
  assert.equal(sandbox.liveVoxels.get('850,65,-40')?.category, 'protected_player_block');
  assert.equal(sandbox.liveVoxels.get('850,66,-40')?.category, 'protected_player_block');
  assert.equal(sandbox.liveVoxels.get('850,67,-40')?.category, 'protected_player_block');
  assert.equal(sandbox.liveVoxels.get('852,64,-40')?.category, 'protected_player_block');
  assert.equal(sandbox.liveVoxels.get('846,64,-40')?.category, 'protected_player_block', 'noTouchZones must override renovateZones');

  const envCtx = sandbox.formatEnvironmentContext();
  assert.ok(envCtx.includes('显式允许原地改造区'));
  assert.ok(envCtx.includes('炼药锅/滴水石/岩浆'));

  // validateBlueprintDraft allows renovating ordinary old pavilion shell
  const okDraft = validateBlueprintDraft({
    id: 'renovate_ok',
    worldKey: 'w1',
    bot,
    origin: { x: 843, y: 64, z: -40 },
    blocks: [{ x: 843, y: 64, z: -40, role: 'floor', itemName: 'spruce_planks' }],
    reservedAir: [{ x: 844, y: 64, z: -40, reason: 'terrain_clear' }],
    renovateZones,
    noTouchZones,
    isProtectedBlock: isProt,
  });
  assert.equal(okDraft.ok, true, `should allow renovating old shell: ${JSON.stringify(okDraft)}`);

  // validateBlueprintDraft HARD-REJECTS touching lava retaining wall, dripstone, cauldron, chest, or noTouchZone
  for (const [label, tx, ty, tz] of [
    ['lava retaining wall', 849, 64, -40],
    ['lava source', 850, 64, -40],
    ['dripstone block', 850, 65, -40],
    ['pointed dripstone', 850, 66, -40],
    ['lava cauldron', 850, 67, -40],
    ['chest', 852, 64, -40],
    ['noTouch override', 846, 64, -40],
  ]) {
    const blocked = validateBlueprintDraft({
      id: 'renovate_bad',
      worldKey: 'w1',
      bot,
      origin: { x: tx, y: ty, z: tz },
      blocks: [{ x: tx, y: ty, z: tz, role: 'floor', itemName: 'spruce_planks' }],
      reservedAir: [],
      renovateZones,
      noTouchZones,
      isProtectedBlock: isProt,
    });
    assert.equal(blocked.ok, false, `must hard-reject renovating ${label}`);
  }

  // mc_blueprint schema exposes renovateZones without leaking forbidden terms
  const bpTool = createMcTools({}).find((t) => t.name === 'mc_blueprint');
  assert.ok(bpTool.parameters.properties.renovateZones);
  assert.equal(bpTool.description.includes('小脑'), false);
  assert.equal(bpTool.parameters.properties.renovateZones.description.includes('小脑'), false);
});

console.log(`\n[MC Blueprint Studio] 总结: ${passed}/${passed + failed} 通过`);
if (failed > 0) process.exit(1);
