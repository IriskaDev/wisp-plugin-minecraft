/**
 * Tests for optional ACP delegation inside MC blueprint architect (`mc-blueprint`).
 *
 * Verifies:
 *   1. Default/unconfigured (`blueprintAcpProfile: ''`) uses the companion's own loop.
 *   2. Configured ACP profile delegates via `ctx.acp.runTask` with all 7 `mc_blueprint_*` tools,
 *      executes `mc_blueprint_draft`, `mc_blueprint_camera` (PNG image attachment), and
 *      `mc_blueprint_commit`, and delivers neutral `BlueprintDesignResult`.
 *   3. ACP error falls back to builtin loop when `blueprintAcpFallbackToBuiltin: true`,
 *      and fails cleanly with `acp_design_failed` when `false`.
 */
import assert from 'node:assert/strict';

import {
  MC_BLUEPRINT_TOOL_NAMES,
  registerMcBlueprintArchitect,
} from '../dist/runtime/blueprint-architect.js';
import { MC_PLUGIN_CONFIG_SCHEMA, resolveMcPluginConfig } from '../dist/config-schema.js';

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

function createFakeBot() {
  const blocks = new Map();
  const key = (x, y, z) => `${x},${y},${z}`;
  // Flat grass floor at y=63 around (0,64,0)
  for (let x = -12; x <= 12; x += 1) {
    for (let z = -12; z <= 12; z += 1) {
      blocks.set(key(x, 63, z), {
        name: 'grass_block',
        type: 1,
        position: { x, y: 63, z },
        getProperties: () => ({}),
      });
    }
  }
  return {
    entity: { position: { x: 0, y: 64, z: 0 } },
    blockAt(pos) {
      const k = key(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
      if (blocks.has(k)) return blocks.get(k);
      return { name: 'air', type: 0, position: { x: pos.x, y: pos.y, z: pos.z }, getProperties: () => ({}) };
    },
  };
}

function createHarness({ acpProfile = '', fallbackToBuiltin = true, acpImpl = null, builtinCommit = true } = {}) {
  const events = {
    builtinCalls: 0,
    acpCalls: [],
    committedSpecs: [],
    finishedResults: [],
  };
  const bot = createFakeBot();
  const entityId = 'entity-test-1';

  let pendingResolveFinished = null;
  const finishedPromise = new Promise((resolve) => {
    pendingResolveFinished = resolve;
  });

  const scope = {
    entityId,
    ctx: { on: () => () => {} },
    loops: {
      async runOnce(loopSpec, trigger) {
        events.builtinCalls += 1;
        if (builtinCommit) {
          events.committedSpecs.push({ via: 'builtin', loopKind: loopSpec.loopKind });
          return { status: 'responded', text: 'ok' };
        }
        return { status: 'failed', errorCode: 'mock_fail', errorMessage: 'builtin mock failed' };
      },
    },
  };

  const ctx = {
    kernel: { gate: { running: true } },
    tools: {
      register: () => () => {},
      restrict: () => () => {},
    },
    prompts: {
      section: () => () => {},
    },
    entities: {
      get: (id) => (id === entityId ? scope : undefined),
      onAttach: (fn) => {
        const cleanup = fn(scope);
        return () => cleanup?.();
      },
    },
    ...(acpImpl ? { acp: acpImpl } : {}),
  };

  const host = {
    getEntityBlueprintRuntimeContext: (id) =>
      id === entityId
        ? {
            bot,
            worldKey: 'test-world',
            selfPos: { x: 0, y: 64, z: 0 },
            inventoryCounts: new Map([['oak_planks', 64]]),
            ownBlueprints: [],
            isSelfPlaced: () => false,
            isProtectedPlayerBlock: () => false,
          }
        : null,
    commitDesignedBlueprint: async (_id, spec) => {
      events.committedSpecs.push(spec);
      return { ok: true, spec };
    },
    notifyBlueprintDesignFinished: (_id, result) => {
      events.finishedResults.push(result);
      pendingResolveFinished?.(result);
    },
    getBlueprintAcpProfile: () => acpProfile,
    getBlueprintAcpFallbackToBuiltin: () => fallbackToBuiltin,
  };

  const reg = registerMcBlueprintArchitect(ctx, host);
  return { reg, events, finishedPromise, entityId };
}

await check('config schema declares blueprintAcpProfile with format acp-profile and defaults', async () => {
  assert.strictEqual(MC_PLUGIN_CONFIG_SCHEMA.properties.blueprintAcpProfile.format, 'acp-profile');
  const cfg = resolveMcPluginConfig({});
  assert.strictEqual(cfg.blueprintAcpProfile, '');
  assert.strictEqual(cfg.blueprintAcpFallbackToBuiltin, true);
});

await check('unconfigured blueprintAcpProfile uses companion builtin loop only', async () => {
  let acpTouched = false;
  const { reg, events, finishedPromise, entityId } = createHarness({
    acpProfile: '',
    acpImpl: {
      listProfiles: () => [],
      getProfile: () => undefined,
      isProfileReady: () => {
        acpTouched = true;
        return true;
      },
      runTask: async () => {
        acpTouched = true;
        throw new Error('should not be called');
      },
    },
  });
  try {
    const ack = reg.controller.dispatchDesign({
      entityId,
      id: 'bp-default-1',
      mode: 'design',
      label: '测试小屋',
      anchor: { x: 0, y: 64, z: 0 },
      terrainSummary: '平地',
      prompt: '造一个小木台',
    });
    assert.strictEqual(ack.ok, true);
    await finishedPromise;
    assert.strictEqual(acpTouched, false);
    assert.strictEqual(events.builtinCalls, 1);
  } finally {
    reg.dispose();
  }
});

await check('configured ACP profile receives all 7 studio tools, PNG camera render, and commits neutrally', async () => {
  let capturedToolNames = [];
  let draftResult = null;
  let cameraResult = null;
  let commitResult = null;
  let receivedSysPrompt = '';

  const { reg, events, finishedPromise, entityId } = createHarness({
    acpProfile: 'agy',
    fallbackToBuiltin: false,
    acpImpl: {
      listProfiles: () => [
        { id: 'agy', presetId: 'agy', displayName: 'AGY', enabled: true, detected: true, model: 'gemini-4-neon', thoughtLevel: 'high', timeoutMs: 300000 },
      ],
      getProfile: () => undefined,
      isProfileReady: (id) => id === 'agy',
      runTask: async (req) => {
        events.acpCalls.push(req);
        receivedSysPrompt = req.systemPromptAppend || '';
        capturedToolNames = (req.tools || []).map((t) => t.name);
        const byName = new Map((req.tools || []).map((t) => [t.name, t]));

        const draftTool = byName.get('mc_blueprint_draft');
        draftResult = await draftTool.execute(
          {
            label: 'ACP测试平台',
            code: `
              return {
                label: 'ACP测试平台',
                blocks: [
                  { x: 0, y: 64, z: 0, itemName: 'oak_planks', role: 'floor' },
                  { x: 1, y: 64, z: 0, itemName: 'oak_planks', role: 'floor' }
                ],
                reservedAir: []
              };
            `,
          },
          req.signal,
        );

        const cameraTool = byName.get('mc_blueprint_camera');
        cameraResult = await cameraTool.execute({ view: 'quad' }, req.signal);

        const commitTool = byName.get('mc_blueprint_commit');
        commitResult = await commitTool.execute(
          {
            label: 'ACP测试平台',
            architectNotes: '两格橡木测试平台，贴地放置完成',
          },
          req.signal,
        );

        return {
          ok: true,
          profileId: 'agy',
          stopReason: 'end_turn',
          text: 'done',
          toolCallsCount: 3,
          durationMs: 12,
        };
      },
    },
  });

  try {
    const ack = reg.controller.dispatchDesign({
      entityId,
      id: 'bp-acp-1',
      mode: 'design',
      label: 'ACP测试平台',
      anchor: { x: 0, y: 64, z: 0 },
      terrainSummary: '平地',
      prompt: '造两格橡木平台',
    });
    assert.strictEqual(ack.ok, true);
    const result = await finishedPromise;
    assert.strictEqual(events.builtinCalls, 0);
    assert.deepStrictEqual([...capturedToolNames].sort(), [...MC_BLUEPRINT_TOOL_NAMES].sort());
    assert.ok(receivedSysPrompt.includes('Minecraft 蓝图规划设计准则'));
    assert.strictEqual(draftResult.content.ok, true);
    assert.strictEqual(cameraResult.content.ok, true);
    assert.ok(Array.isArray(cameraResult.images) && cameraResult.images.length > 0);
    assert.strictEqual(cameraResult.images[0].mimeType, 'image/png');
    assert.strictEqual(commitResult.content.ok, true);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.id, 'bp-acp-1');
    assert.strictEqual(result.totalBlocks, 2);
    assert.ok(!result.architectNotes.includes('外包') && !result.architectNotes.includes('AGY'));
  } finally {
    reg.dispose();
  }
});

await check('ACP failure falls back to builtin loop when fallbackToBuiltin=true', async () => {
  const { reg, events, finishedPromise, entityId } = createHarness({
    acpProfile: 'agy',
    fallbackToBuiltin: true,
    acpImpl: {
      listProfiles: () => [],
      getProfile: () => undefined,
      isProfileReady: () => true,
      runTask: async () => ({
        ok: false,
        profileId: 'agy',
        stopReason: null,
        text: '',
        toolCallsCount: 0,
        durationMs: 5,
        errorCode: 'timeout',
        errorMessage: 'simulated timeout',
      }),
    },
  });
  try {
    reg.controller.dispatchDesign({
      entityId,
      id: 'bp-fb-1',
      mode: 'design',
      label: '回退测试',
      anchor: { x: 0, y: 64, z: 0 },
      terrainSummary: '平地',
      prompt: '造个小台子',
    });
    await finishedPromise;
    assert.strictEqual(events.builtinCalls, 1);
  } finally {
    reg.dispose();
  }
});

await check('ACP failure reports acp_design_failed when fallbackToBuiltin=false', async () => {
  const { reg, events, finishedPromise, entityId } = createHarness({
    acpProfile: 'agy',
    fallbackToBuiltin: false,
    acpImpl: {
      listProfiles: () => [],
      getProfile: () => undefined,
      isProfileReady: () => true,
      runTask: async () => ({
        ok: false,
        profileId: 'agy',
        stopReason: null,
        text: '',
        toolCallsCount: 0,
        durationMs: 5,
        errorCode: 'timeout',
        errorMessage: 'simulated timeout',
      }),
    },
  });
  try {
    reg.controller.dispatchDesign({
      entityId,
      id: 'bp-nofb-1',
      mode: 'design',
      label: '不回退测试',
      anchor: { x: 0, y: 64, z: 0 },
      terrainSummary: '平地',
      prompt: '造个小台子',
    });
    const res = await finishedPromise;
    assert.strictEqual(events.builtinCalls, 0);
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.reason, 'acp_design_failed');
  } finally {
    reg.dispose();
  }
});

console.log(`\nAll ${passed}/${passed} MC blueprint ACP checks passed!`);
