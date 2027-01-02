/**
 * MC38: Offline regression suite for Dual-Tier RGB-D Vision & Isolated OpenCV WASM System.
 *
 * Covers:
 *   1. Exact software RGB-D raycast depth accuracy & 3D pixel back-projection (`projectPixelToWorld`).
 *   2. Pure-TS PNG encoding + 3x3 depth grid overlay + side-by-side depth heatmap.
 *   3. Real `@techstark/opencv-js` WASM isolated worker execution:
 *      - All 4 built-in patterns (`corridor_depth`, `building_outline_check`,
 *        `color_depth_locator`, `scene_change_diff`)
 *      - Custom pattern persistence (`VisionPatternStore` save/get/list/delete)
 *      - Static security check & infinite-loop timeout recovery
 *      - `returnAnnotatedImage: false` vs `true`
 *   4. Pluggable Backend A2 `CompanionCameraFrameSource` HTTP adapter + fallback.
 *   5. `MC_VISION_TOOL_NAMES` dynamic mounting (`vision.enabled: false` vs `true`) +
 *      `exec.attachImages` wiring + `MC_TOOL_NAMES.length === 15` baseline preservation.
 *   6. `McAssetCatalog` block-spec resolver & JAR ZIP reader (when client JAR present).
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BUILTIN_VISION_PATTERNS,
  CompanionCameraFrameSource,
  MC_TOOL_NAMES,
  MC_VISION_TOOL_NAMES,
  McAssetCatalog,
  MinecraftVisionService,
  VisionPatternStore,
  createMcVisionTools,
  encodeRgbaToPng,
  projectPixelToWorld,
  renderBotSoftwareRgbd,
  renderDepthGridOverlay,
  renderSideBySideDepthView,
  resolveMcPluginConfig,
  validateVisionPatternCode,
} from '../dist/index.js';

let passCount = 0;
let failCount = 0;

async function test(label, fn) {
  try {
    await fn();
    passCount += 1;
    console.log(`PASS  ${label}`);
  } catch (err) {
    failCount += 1;
    console.error(`FAIL  ${label}\n`, err instanceof Error ? err.stack ?? err.message : err);
  }
}

/** Deterministic mock Mineflayer bot with configurable block map. */
function makeMockBot(blockLookup) {
  return {
    username: 'VisionUnitBot',
    version: '1.21.1',
    time: { timeOfDay: 6000 },
    isRaining: false,
    entity: {
      id: 1,
      type: 'player',
      username: 'VisionUnitBot',
      position: { x: 0.5, y: 64, z: 0.5 },
      yaw: 0, // facing North (-Z)
      pitch: 0,
      width: 0.6,
      height: 1.8,
    },
    entities: {
      1: {
        id: 1,
        type: 'player',
        username: 'VisionUnitBot',
        position: { x: 0.5, y: 64, z: 0.5 },
        yaw: 0,
        pitch: 0,
        width: 0.6,
        height: 1.8,
      },
    },
    blockAt(pt) {
      const x = Math.floor(pt.x);
      const y = Math.floor(pt.y);
      const z = Math.floor(pt.z);
      const name = blockLookup(x, y, z);
      if (!name || name === 'air') return { name: 'air', boundingBox: 'empty' };
      return { name, boundingBox: 'block' };
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Exact Depth & 3D Back-Projection + PNG Overlays
// ---------------------------------------------------------------------------
await test('1. Software RGB-D exact depth accuracy, 3D back-projection & PNG overlays', async () => {
  // Floor at y=63 (grass_block) + solid stone wall at z=-6 (surface at z=-5.0, distance from z=0.5 is 5.5 blocks!)
  const bot = makeMockBot((x, y, z) => {
    if (y === 63) return 'grass_block';
    if (z === -6 && x >= -3 && x <= 3 && y >= 64 && y <= 68) return 'stone';
    return 'air';
  });

  const frame = renderBotSoftwareRgbd(bot, { cameraMode: 'first_person', fov: 75 }, 320, 180, 24);
  assert.equal(frame.width, 320);
  assert.equal(frame.height, 180);
  assert.equal(frame.rgba.length, 320 * 180 * 4);
  assert.equal(frame.depth.length, 320 * 180);

  // Camera eye is at (0.5, 65.62, 0.5) facing -Z; wall block z=-6 occupies [-6, -5], so hit plane is z = -5.0 -> dist = 5.50 blocks!
  assert.ok(frame.meta.centerDepthBlocks !== null);
  assert.ok(
    Math.abs(frame.meta.centerDepthBlocks - 5.5) < 0.08,
    `expected ~5.50 blocks, got ${frame.meta.centerDepthBlocks}`,
  );

  const worldPt = projectPixelToWorld(frame, 160, 90);
  assert.equal(worldPt.hit, true);
  assert.ok(Math.abs(worldPt.z - -5.0) < 0.1, `expected z ~ -5.0, got ${worldPt.z}`);
  assert.ok(Math.abs(worldPt.x - 0.5) < 0.15, `expected x ~ 0.5, got ${worldPt.x}`);
  assert.ok(Math.abs(worldPt.y - 65.62) < 0.15, `expected y ~ 65.62, got ${worldPt.y}`);

  // PNG encoding + overlays
  const pngRaw = encodeRgbaToPng(frame.rgba, frame.width, frame.height);
  assert.equal(pngRaw[0], 137);
  assert.equal(pngRaw[1], 80); // 'P'
  assert.equal(pngRaw[2], 78); // 'N'
  assert.equal(pngRaw[3], 71); // 'G'

  const gridRgba = renderDepthGridOverlay(frame.rgba, frame.depth, frame.width, frame.height);
  assert.equal(gridRgba.length, frame.rgba.length);
  const sbs = renderSideBySideDepthView(frame.rgba, frame.depth, frame.width, frame.height, 24);
  assert.equal(sbs.width, 640);
  assert.equal(sbs.height, 180);
  const pngSbs = encodeRgbaToPng(sbs.rgba, sbs.width, sbs.height);
  assert.ok(pngSbs.length > 500);
});

// ---------------------------------------------------------------------------
// 2. Real OpenCV WASM Worker: All 4 Built-in Patterns + Custom Pattern + Security
// ---------------------------------------------------------------------------
await test('2. OpenCV WASM worker runs all 4 built-in patterns, custom patterns, security & timeout recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wisp-vision-test-'));
  let addExtraPillar = false;
  const bot = makeMockBot((x, y, z) => {
    if (y === 63) return 'grass_block';
    // Yellow wool target dead-ahead at z=-7 (surface z=-6.0 -> dist 6.5 blocks)
    if (z === -7 && x >= -1 && x <= 1 && y >= 64 && y <= 67) return 'yellow_wool';
    // Left obstacle wall close at x=-2, z=-3
    if (z === -3 && x <= -2 && x >= -4 && y >= 64 && y <= 67) return 'stone';
    // Optional second-frame pillar for scene_change_diff
    if (addExtraPillar && z === -4 && x === 1 && y >= 64 && y <= 67) return 'red_wool';
    return 'air';
  });

  const vision = new MinecraftVisionService({
    config: { enabled: true, defaultWidth: 320, defaultHeight: 180, maxViewDistance: 24 },
    dataDir: dir,
    forceSoftware: true,
  });

  try {
    // Pattern 1: corridor_depth (fast text-only)
    const cor = await vision.runCvPattern(bot, 'ent-1', {
      pattern: 'corridor_depth',
      returnAnnotatedImage: false,
    });
    assert.equal(cor.ok, true, cor.error);
    assert.equal(cor.annotatedPngBase64, undefined);
    assert.ok(typeof cor.result?.summary === 'string');
    assert.ok(Array.isArray(cor.result?.columns));

    // Pattern 2: building_outline_check (with annotated PNG)
    const bld = await vision.runCvPattern(bot, 'ent-1', {
      pattern: 'building_outline_check',
      returnAnnotatedImage: true,
    });
    assert.equal(bld.ok, true, bld.error);
    assert.ok(typeof bld.annotatedPngBase64 === 'string' && bld.annotatedPngBase64.length > 200);
    assert.ok(bld.result?.mainStructure !== null);

    // Pattern 3: color_depth_locator (finds bright yellow wool target at ~6.5 blocks!)
    const col = await vision.runCvPattern(bot, 'ent-1', {
      pattern: 'color_depth_locator',
      params: { color: 'yellow', minArea: 30 },
      returnAnnotatedImage: false,
    });
    assert.equal(col.ok, true, col.error);
    assert.ok(col.result?.matchCount >= 1, `expected yellow match, got ${JSON.stringify(col.result)}`);
    const topMatch = col.result.matches[0];
    assert.ok(
      Math.abs(topMatch.medianDistBlocks - 6.5) < 0.8,
      `expected yellow target ~6.5B, got ${topMatch.medianDistBlocks}`,
    );
    assert.ok(topMatch.worldPos !== null);

    // Pattern 4: scene_change_diff (now insert red pillar so frame differs from previous!)
    addExtraPillar = true;
    const diff = await vision.runCvPattern(bot, 'ent-1', {
      pattern: 'scene_change_diff',
      returnAnnotatedImage: false,
    });
    assert.equal(diff.ok, true, diff.error);
    assert.equal(diff.result?.hasPreviousFrame, true);
    assert.ok(
      diff.result?.changedRegionCount >= 1,
      `expected changed regions after adding red pillar, got ${JSON.stringify(diff.result)}`,
    );

    // Custom pattern persistence (save / reload in fresh store / run / delete)
    const store = vision.getPatternStore('ent-1');
    const badSave = await store.save({
      name: 'bad_escape',
      description: 'should fail static check',
      code: 'function run() { return process.env; }',
    });
    assert.equal(badSave.ok, false);
    assert.ok(validateVisionPatternCode('function run() { require("fs"); }') !== null);

    const saved = await store.save({
      name: 'center_probe',
      description: 'Read exact center depth & world point',
      code: `function run(frame, cv, draw, params) {
        const w = frame.projectPixelToWorld(frame.width / 2, frame.height / 2);
        draw.circle(frame.width / 2, frame.height / 2, 6, 'cyan', 2);
        return { hit: w.hit, dist: w.distance, z: w.z, tag: params.tag || 'ok' };
      }`,
      defaultParams: { tag: 'custom-ok' },
    });
    assert.equal(saved.ok, true, saved.error);

    // Verify persistence on disk via a brand-new VisionPatternStore instance
    const reloadedStore = new VisionPatternStore({ dataDir: dir, entityId: 'ent-1' });
    const reloaded = await reloadedStore.get('center_probe');
    assert.ok(reloaded !== null && reloaded.builtin === false);

    const customRes = await vision.runCvPattern(bot, 'ent-1', { pattern: 'center_probe' });
    assert.equal(customRes.ok, true, customRes.error);
    assert.equal(customRes.result?.tag, 'custom-ok');
    assert.equal(customRes.result?.hit, true);

    // Infinite-loop timeout protection & clean recovery on next run
    const hang = await vision.testInlinePattern(
      bot,
      'ent-1',
      'function run() { while (true) {} }',
      {},
      false,
    );
    assert.equal(hang.ok, false);
    const afterHang = await vision.runCvPattern(bot, 'ent-1', { pattern: 'center_probe' });
    assert.equal(afterHang.ok, true, 'worker must still work cleanly after a timed-out pattern');

    // Built-in patterns cannot be deleted; custom can
    const delBuiltin = await store.delete(BUILTIN_VISION_PATTERNS[0].name);
    assert.equal(delBuiltin.ok, false);
    const delCustom = await store.delete('center_probe');
    assert.equal(delCustom.ok, true);
  } finally {
    await vision.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Backend A2 Companion Camera HTTP Adapter + Graceful Fallback
// ---------------------------------------------------------------------------
await test('3. Pluggable CompanionCameraFrameSource receives HTTP RGB-D frames and falls back cleanly', async () => {
  const w = 160;
  const h = 120;
  const fakeRgba = Buffer.alloc(w * h * 4, 180);
  const fakeDepth = new Float32Array(w * h);
  fakeDepth.fill(9.25);

  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/capture') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          width: w,
          height: h,
          rgbaBase64: fakeRgba.toString('base64'),
          depthFloat32Base64: Buffer.from(fakeDepth.buffer).toString('base64'),
          meta: { renderMs: 7, entityCount: 2, ysmTaggedEntities: ['DeepSeek[YSM:大肥鱼]'] },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const bot = makeMockBot((_x, y) => (y === 63 ? 'grass_block' : 'air'));
    const companion = new CompanionCameraFrameSource({
      baseUrl: `http://127.0.0.1:${port}`,
    });
    const frame = await companion.capture(bot, { width: w, height: h });
    assert.equal(frame.source, 'companion');
    assert.equal(frame.width, w);
    assert.equal(frame.height, h);
    assert.equal(frame.meta.centerDepthBlocks, 9.25);
    assert.deepEqual(frame.meta.ysmTaggedEntities, ['DeepSeek[YSM:大肥鱼]']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---------------------------------------------------------------------------
// 4. MC_VISION_TOOL_NAMES Contract, Baseline Preservation & attachImages Wiring
// ---------------------------------------------------------------------------
await test('4. MC_TOOL_NAMES stays 16, MC_VISION_TOOL_NAMES wires attachImages on demand', async () => {
  assert.equal(MC_TOOL_NAMES.length, 16, 'Baseline 16 MC tools must stay untouched');
  assert.ok(MC_TOOL_NAMES.includes('mc_protected_zone'));
  assert.deepEqual([...MC_VISION_TOOL_NAMES], [
    'mc_vision_look',
    'mc_vision_cv',
    'mc_vision_pattern',
  ]);

  // Default config keeps vision disabled
  const defaultCfg = resolveMcPluginConfig();
  assert.equal(defaultCfg.vision.enabled, false);
  const enabledCfg = resolveMcPluginConfig({ vision: { enabled: true, maxViewDistance: 40 } });
  assert.equal(enabledCfg.vision.enabled, true);
  assert.equal(enabledCfg.vision.maxViewDistance, 40);

  const bot = makeMockBot((x, y, z) => {
    if (y === 63) return 'grass_block';
    if (z === -5 && x >= -2 && x <= 2 && y >= 64 && y <= 67) return 'oak_planks';
    return 'air';
  });
  const vision = new MinecraftVisionService({
    config: { enabled: true, defaultWidth: 240, defaultHeight: 160, maxViewDistance: 20 },
    forceSoftware: true,
  });

  try {
    const fakeRuntime = {
      getVisionService: () => vision,
      getVisionCaptureContext: () => ({ bot, entityId: 'tool-test', selfYsmModelId: '大肥鱼_大号V1.1.ysm' }),
    };
    const tools = createMcVisionTools(fakeRuntime);
    assert.equal(tools.length, 3);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    // mc_vision_look MUST call exec.attachImages with a PNG
    const lookImages = [];
    const lookRes = await byName.mc_vision_look.execute(
      { cameraMode: 'first_person', depthOverlay: 'grid', width: 240, height: 160 },
      { signal: new AbortController().signal, attachImages: (imgs) => lookImages.push(...imgs) },
    );
    assert.equal(lookRes.ok, true);
    assert.equal(lookImages.length, 1);
    assert.equal(lookImages[0].mimeType, 'image/png');
    assert.ok(lookImages[0].base64.length > 200);
    assert.ok(!JSON.stringify(lookRes).includes(lookImages[0].base64));

    // mc_vision_cv default (returnAnnotatedImage=false) MUST NOT attach images
    const cvFastImages = [];
    const cvFastRes = await byName.mc_vision_cv.execute(
      { pattern: 'corridor_depth' },
      { signal: new AbortController().signal, attachImages: (imgs) => cvFastImages.push(...imgs) },
    );
    assert.equal(cvFastRes.ok, true);
    assert.equal(cvFastRes.annotatedImageAttached, false);
    assert.equal(cvFastImages.length, 0);

    // mc_vision_cv with returnAnnotatedImage=true MUST attach annotated PNG
    const cvImgImages = [];
    const cvImgRes = await byName.mc_vision_cv.execute(
      { pattern: 'corridor_depth', returnAnnotatedImage: true },
      { signal: new AbortController().signal, attachImages: (imgs) => cvImgImages.push(...imgs) },
    );
    assert.equal(cvImgRes.ok, true);
    assert.equal(cvImgRes.annotatedImageAttached, true);
    assert.equal(cvImgImages.length, 1);

    // mc_vision_pattern list & get
    const listRes = await byName.mc_vision_pattern.execute(
      { action: 'list' },
      { signal: new AbortController().signal },
    );
    assert.equal(listRes.ok, true);
    assert.ok(listRes.count >= 4);
  } finally {
    await vision.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Optional MC 1.21.1 JAR Texture Extraction Check
// ---------------------------------------------------------------------------
await test('5. McAssetCatalog resolves vanilla 1.21.1 textures cleanly (JAR if present, graceful fallback otherwise)', async () => {
  const localJar = 'D:\\games\\Minecraft\\.minecraft\\versions\\1.21.1-NeoForge\\1.21.1-NeoForge.jar';
  if (existsSync(localJar)) {
    const cat = new McAssetCatalog({ clientJarPath: localJar });
    const grassTop = await cat.getBlockTextureBase64('grass_block_top');
    const birchLog = await cat.getBlockTextureBase64('birch_log');
    assert.ok(typeof grassTop === 'string' && grassTop.length > 50, 'grass_block_top PNG must load from JAR');
    assert.ok(typeof birchLog === 'string' && birchLog.length > 50, 'birch_log PNG must load from JAR');
  } else {
    const cat = new McAssetCatalog();
    assert.equal(await cat.getBlockTextureBase64('grass_block_top'), null);
  }
});

// ---------------------------------------------------------------------------
// 6. Long-range Vision (160-block horizon matching server view-distance=10)
// ---------------------------------------------------------------------------
await test('6. Long-range vision renders distant pillager outpost tower at 115 blocks (maxDistance=160)', async () => {
  const { buildWorldScene } = await import('../dist/vision/world-scene-builder.js');
  // Place a 5x5, 16-tall dark oak + cobblestone outpost tower 115 blocks north (z=-115) on a hilltop y=70..86
  const towerMap = new Map();
  for (let x = -2; x <= 2; x += 1) {
    for (let z = -117; z <= -113; z += 1) {
      for (let y = 70; y <= 85; y += 1) {
        const edge = Math.abs(x) === 2 || z === -117 || z === -113 || y === 85;
        if (!edge) continue;
        const name = y <= 74 ? 'cobblestone' : 'dark_oak_log';
        towerMap.set(`${x},${y},${z}`, { name, boundingBox: 'block', position: { x, y, z } });
      }
    }
  }
  const farBot = {
    entity: { id: 1, username: 'DeepSeeker', position: { x: 0.5, y: 66, z: 0.5 }, yaw: 0, pitch: 0.08, height: 1.8, width: 0.6 },
    entities: {},
    time: { timeOfDay: 6000 },
    isRaining: false,
    world: {
      getColumn(cx, cz) {
        // Only the tower chunk (cx=0/-1, cz=-8) and bot chunk (0,0) are loaded
        if ((cx === 0 || cx === -1) && (cz === -8 || cz === 0)) {
          return { minY: -64, sections: Array.from({ length: 12 }, (_, idx) => ({ solidBlockCount: idx <= 9 ? 100 : 0 })) };
        }
        return null;
      },
    },
    blockAt(v) {
      const k = `${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`;
      return towerMap.get(k) ?? { name: 'air', boundingBox: 'empty', position: { x: Math.floor(v.x), y: Math.floor(v.y), z: Math.floor(v.z) } };
    },
  };

  const t0 = performance.now();
  const scene = await buildWorldScene(
    farBot,
    { cameraMode: 'first_person', lookAtPos: { x: 0, y: 78, z: -115 }, maxDistance: 160, width: 640, height: 360 },
    new McAssetCatalog(),
    96,
  );
  const elapsedMs = performance.now() - t0;
  assert.equal(scene.maxDistance, 160, 'maxDistance 必须支持放开到 160 格（与默认服务器 10 区块视距对齐）');
  assert.ok(scene.blockCount >= 80, `115 格外的高塔方块必须进入远距场景网格，实际 blockCount=${scene.blockCount}`);
  assert.ok(scene.batches.length >= 2, '应包含原木与圆石网格批次');
  assert.ok(elapsedMs < 2000, `160 格远距网格构建应在 2 秒内完成，实际 ${elapsedMs.toFixed(1)}ms`);

  // Verify tool schema accepts maxDistance up to 160
  const fakeRuntime = {
    getVisionService: () => null,
    getVisionCaptureContext: () => null,
  };
  const vTools = createMcVisionTools(fakeRuntime);
  const lookTool = vTools.find((t) => t.name === 'mc_vision_look');
  assert.equal(lookTool.parameters.properties.maxDistance.maximum, 160);
});

console.log(`\nMC38 summary: PASS ${passCount} / FAIL ${failCount}`);
process.exitCode = failCount === 0 ? 0 : 1;
