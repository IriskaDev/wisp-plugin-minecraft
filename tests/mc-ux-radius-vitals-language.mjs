#!/usr/bin/env node
/**
 * 离线回归测试 MC16：实玩 UX 4 项修复专项验证
 *
 * 覆盖：
 *   1. 默认取消 40 格自主活动半径限制（null 不限；显式正整数如 40 仍作围栏；建筑防拆保护常驻）
 *      + 玩家最后已知位置记忆（超距脱视后保留坐标方向提示）+ goto_position 长距离分段路点导航；
 *   2. 玩家口语化体征与结果汇报（无 15.2/20、7/20、(59/59)、pickup_blocked、mode_stuck、out_of_autonomy_radius、accompany 泄漏；坐标保持精确）；
 *   3. 当前对话自然语言命名（spruce_log -> 云杉原木、cooked_beef -> 熟牛肉等，工具入参保持英文 ID）；
 *   4. 低饱食自动进食阈值（<= 12）与缺粮提醒（<= 8 / <= 6 / <= 2 分级边沿触发 + 240s 同级冷却）解耦，防每 15s 重复乞食。
 *
 * 仅导入 ../dist/*。运行：node tests/mc-ux-radius-vitals-language.mjs
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vec3 } from 'vec3';

import { compileSchema, validateValue } from '@wisp/plugin-api';
import {
  PLAY_PLAYBOOK_INDEX_MAX_CHARS,
  PLAY_PLAYBOOK_SECTION_MAX_CHARS,
} from '@wisp/play-api';

import { run as runGotoPositionDirect } from '../dist/builtin-behaviors/goto_position.js';
import { navigateTo } from '../dist/primitives/movement.js';
import {
  BEHAVIOR_API_REFERENCE,
  BehaviorScriptStore,
  CharacterRuntime,
  DEFAULT_AUTONOMY_RADIUS_BLOCKS,
  DEFAULT_NO_SAFE_FOOD_COOLDOWN_MS,
  DEFAULT_SUPERVISOR_NO_SAFE_FOOD_COOLDOWN_MS,
  MC_PLAYBOOK_PROVIDER,
  MC_PLUGIN_CONFIG_SCHEMA,
  McConnection,
  McSupervisor,
  PerEntityHaltBarrier,
  WorkerScriptRunner,
  createMcTools,
  formatMcBehaviorLabel,
  formatMcOutcomeReason,
  formatMcReadableName,
  loadBuiltinBehaviorCode,
  loadBuiltinBehaviors,
} from '../dist/index.js';
import { McReflexChannels } from '../dist/reflex/channels.js';
import {
  McNarrativeTracker,
  describeObservation,
  formatHeldItemBrief,
  formatMcInventorySlotText,
  formatMcVitalsSlotText,
  sanitizeMcHumanText,
  sanitizeMcSingleLineText,
} from '../dist/perception/narrative.js';
import { sampleProprioception, formatProprioceptionViewLine } from '../dist/perception/proprioception.js';
import { resolveMcPluginConfig } from '../dist/config-schema.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS ${name}`);
    passed += 1;
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name}:`, err);
  }
}

async function waitFor(pred, timeoutMs = 4000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timeout (${timeoutMs}ms)`);
}

function createFakeBot(username = 'arona', initPos = new Vec3(0, 64, 0)) {
  const bot = new EventEmitter();
  bot.username = username;
  bot.entity = { id: 1, position: initPos.clone(), yaw: 0, pitch: 0 };
  bot.health = 20;
  bot.food = 20;
  bot.foodSaturation = 5;
  bot.oxygenLevel = 20;
  bot.physics = { gravity: 0.08 };
  bot.players = {};
  bot.heldItem = null;
  bot._items = [];
  bot.inventory = {
    items: () => bot._items,
    emptySlotCount: () => Math.max(0, 36 - bot._items.length),
  };
  bot.itemByName = (name) => bot._items.find((it) => it.name === name) ?? null;
  bot.blockAt = () => ({ name: 'air', diggable: false, boundingBox: 'empty' });
  bot.entities = {
    '1': { id: 1, type: 'player', username, name: username, position: bot.entity.position },
  };
  bot.time = { timeOfDay: 1000, day: 1 };
  bot.isRaining = false;
  bot.thunderState = 0;
  bot.isSleeping = false;
  bot.game = { dimension: 'overworld' };
  bot.quit = () => {};
  bot.once = (ev, cb) => {
    EventEmitter.prototype.once.call(bot, ev, cb);
    if (ev === 'spawn') queueMicrotask(() => cb());
  };
  return bot;
}

async function main() {
  console.log('=== MC16 UX 专项回归（半径/位置记忆/体征口语化/自然命名/缺粮分级提醒） ===');

  await test('1. 默认不限活动半径（null）与显式围栏兼容，玩家建筑防拆保护常驻，Playbook 预算合规', async () => {
    assert.equal(DEFAULT_AUTONOMY_RADIUS_BLOCKS, null);
    assert.equal(MC_PLUGIN_CONFIG_SCHEMA.properties.autonomyRadiusBlocks.default, null);
    const compiled = compileSchema(MC_PLUGIN_CONFIG_SCHEMA);
    assert.equal(compiled.ok, true, `config schema 应通过 compileSchema: ${JSON.stringify(compiled)}`);
    for (const validVal of [null, 0, 40, 512]) {
      assert.deepEqual(
        validateValue(compiled.compiled, { autonomyRadiusBlocks: validVal }),
        [],
        `schema validateValue 应接受 autonomyRadiusBlocks=${String(validVal)}`,
      );
    }
    for (const invalidVal of [-1, 513]) {
      assert.ok(
        validateValue(compiled.compiled, { autonomyRadiusBlocks: invalidVal }).length > 0,
        `schema validateValue 应拒绝超界 autonomyRadiusBlocks=${String(invalidVal)}`,
      );
    }

    const cfgDefault = resolveMcPluginConfig({});
    assert.equal(cfgDefault.autonomyRadiusBlocks, null);
    assert.equal(cfgDefault.noSafeFoodCooldownMs, DEFAULT_NO_SAFE_FOOD_COOLDOWN_MS);
    assert.equal(DEFAULT_NO_SAFE_FOOD_COOLDOWN_MS, 240_000);

    // 遗留保存配置包含 autoEatFoodThreshold / autoEatCooldownMs 时必须平滑忽略不报错
    const cfgLegacy = resolveMcPluginConfig({
      autoEatFoodThreshold: 10,
      autoEatCooldownMs: 3_000,
    });
    assert.equal('autoEatFoodThreshold' in cfgLegacy, false);
    assert.equal('autoEatCooldownMs' in cfgLegacy, false);

    assert.equal(resolveMcPluginConfig({ autonomyRadiusBlocks: null }).autonomyRadiusBlocks, null);
    assert.equal(resolveMcPluginConfig({ autonomyRadiusBlocks: 0 }).autonomyRadiusBlocks, null);
    assert.equal(resolveMcPluginConfig({ autonomyRadiusBlocks: 40 }).autonomyRadiusBlocks, 40);
    assert.equal(resolveMcPluginConfig({ autonomyRadiusBlocks: 512 }).autonomyRadiusBlocks, 512);

    const supUnlimited = new McSupervisor();
    assert.equal(supUnlimited.autonomyRadiusBlocks, null);
    assert.deepEqual(
      supUnlimited.checkWithinAutonomyRadius({ x: 500, y: 64, z: -500 }, { x: 0, y: 64, z: 0 }),
      { ok: true },
    );

    const supZero = new McSupervisor({ autonomyRadiusBlocks: 0 });
    assert.equal(supZero.autonomyRadiusBlocks, null);
    assert.deepEqual(
      supZero.checkWithinAutonomyRadius({ x: 250, y: 64, z: 0 }, { x: 0, y: 64, z: 0 }),
      { ok: true },
    );

    // 默认不限半径下，玩家建筑/容器防拆保护仍 100% 生效
    const chestGuard = supUnlimited.checkDigAllowed({
      position: { x: 420, y: 64, z: -120 },
      blockName: 'chest',
      anchor: { x: 0, y: 64, z: 0 },
    });
    assert.equal(chestGuard.ok, false);
    assert.equal(chestGuard.reason, 'protected_player_structure');

    const wallDoorGuard = supUnlimited.checkDigAllowed({
      position: { x: 180, y: 64, z: 10 },
      blockName: 'oak_door',
      anchor: { x: 0, y: 64, z: 0 },
    });
    assert.equal(wallDoorGuard.ok, false);
    assert.equal(wallDoorGuard.reason, 'protected_player_structure');

    // 显式传入正整数 40 仍作为硬围栏生效
    const sup40 = new McSupervisor({ autonomyRadiusBlocks: 40 });
    assert.equal(sup40.autonomyRadiusBlocks, 40);
    assert.deepEqual(
      sup40.checkWithinAutonomyRadius({ x: 30, y: 64, z: 0 }, { x: 0, y: 64, z: 0 }),
      { ok: true },
    );
    const out40 = sup40.checkWithinAutonomyRadius({ x: 45, y: 64, z: 0 }, { x: 0, y: 64, z: 0 });
    assert.equal(out40.ok, false);
    assert.equal(out40.reason, 'out_of_autonomy_radius');

    // Playbook 索引体积、主题数、推荐章节数与去 40 格限制校验
    const idx = MC_PLAYBOOK_PROVIDER.getIndex('en');
    const idxLen = [...JSON.stringify(idx)].length;
    assert.ok(
      idxLen <= PLAY_PLAYBOOK_INDEX_MAX_CHARS,
      `PlaybookIndex 长度不得超 ${PLAY_PLAYBOOK_INDEX_MAX_CHARS}，实际=${idxLen}`,
    );
    assert.ok(idx.topics.length >= 7);
    assert.ok(idx.suggestedSections.length >= 5);

    const guardrailsText = idx.guardrails.join('\n');
    assert.ok(!guardrailsText.includes('40 格') && !guardrailsText.includes('40格'));

    const secSafety = MC_PLAYBOOK_PROVIDER.getSection('en', 'safety_guardrails');
    const secNav = MC_PLAYBOOK_PROVIDER.getSection('en', 'collaboration_navigation_and_sleep');
    const secHelp = MC_PLAYBOOK_PROVIDER.getSection('en', 'help_etiquette');
    assert.ok(secSafety && [...secSafety.content].length <= PLAY_PLAYBOOK_SECTION_MAX_CHARS);
    assert.ok(secNav && [...secNav.content].length <= PLAY_PLAYBOOK_SECTION_MAX_CHARS);
    assert.ok(secHelp && [...secHelp.content].length <= PLAY_PLAYBOOK_SECTION_MAX_CHARS);
    assert.ok(!secSafety.content.includes('默认限制为 40 格'));
    assert.ok(secNav.content.includes('玩家最后已知位置') || secNav.content.includes('分段路点'));
  });

  await test('2. CharacterRuntime 记忆玩家最后已知位置：超视距后 mc-world-view 提示坐标与方向且不印 40 格上限', async () => {
    const bot = createFakeBot('arona', new Vec3(0, 64, 0));
    bot.entities['2'] = {
      id: 2,
      type: 'player',
      username: 'Steve',
      name: 'Steve',
      position: new Vec3(12, 64, -18),
    };
    bot.players = {
      Steve: { username: 'Steve', entity: bot.entities['2'] },
    };

    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'arona', offlineMode: true, viewDistance: 24 },
      async () => bot,
    );
    await conn.connect();
    const tmpRoot = mkdtempSync(join(tmpdir(), 'mc16-player-mem-'));
    let nowMs = 100_000;
    const scriptRunner = new WorkerScriptRunner();
    const scriptStore = new BehaviorScriptStore({
      dataDir: tmpRoot,
      builtins: loadBuiltinBehaviors(),
      validator: scriptRunner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const rt = new CharacterRuntime({
      entityId: 'ent_ux1',
      username: 'arona',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_ux1'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
      scriptRunner,
      scriptStore,
      defaultViewDistance: 24,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 250,
      now: () => nowMs,
    });

    try {
      const viewVisible = await rt.renderWorldView();
      assert.ok(viewVisible !== null);
      assert.ok(
        !viewVisible.includes('安全活动半径上限'),
        `未配置半径上限时 mc-world-view 不应出现活动半径上限行:\n${viewVisible}`,
      );
      assert.ok(
        !viewVisible.includes('玩家最后已知位置'),
        `玩家还在可见视野内时不该输出最后已知位置提示:\n${viewVisible}`,
      );
      const mem1 = rt.getLastKnownPlayer();
      assert.ok(mem1 !== null && mem1.name === 'Steve');
      assert.deepEqual(mem1.position, { x: 12, y: 64, z: -18 });
      assert.equal(mem1.dimension, 'overworld');

      // 玩家离开可见视野，且自身位置更新（> 6 格应报方向与坐标）
      delete bot.entities['2'];
      bot.players = {};
      bot.entity.position = new Vec3(-10, 64, 12);
      nowMs += 15_000;

      const viewOutOfSight = await rt.renderWorldView();
      const lastKnownLine1 =
        viewOutOfSight?.split('\n').find((l) => l.startsWith('- 玩家最后已知位置')) ?? '';
      assert.ok(
        viewOutOfSight !== null &&
          lastKnownLine1.includes('玩家最后已知位置：「Steve」') &&
          lastKnownLine1.includes('(12, 64, -18)') &&
          lastKnownLine1.includes('方向') &&
          lastKnownLine1.includes('当前超出视野') &&
          !lastKnownLine1.includes('goto_position'),
        `玩家脱离视野后 mc-world-view 必须客观展示最后已知坐标与方向且不含行动指令建议:\n${lastKnownLine1}`,
      );

      // 走近最后已知位置（<= 6 格）但仍不在视线内：客观告知已在该位置附近、对方不在视线内，绝不出「大致朝原地附近方向」也不推荐 goto_position
      bot.entity.position = new Vec3(9, 64, -15);
      nowMs += 5_000;
      const viewArrivedNear = await rt.renderWorldView();
      const lastKnownLine2 =
        viewArrivedNear?.split('\n').find((l) => l.startsWith('- 玩家最后已知位置')) ?? '';
      assert.ok(
        viewArrivedNear !== null &&
          lastKnownLine2.includes('当前位于该位置附近，对方不在视线内') &&
          !lastKnownLine2.includes('大致朝原地附近方向') &&
          !lastKnownLine2.includes('goto_position'),
        `接近最后已知位置（<= 6 格）时不应继续报方向/goto_position:\n${lastKnownLine2}`,
      );

      // 超过 15 分钟 TTL 后过期不再推荐 goto_position
      bot.entity.position = new Vec3(-30, 64, 30);
      nowMs += 16 * 60_000;
      const viewExpired = await rt.renderWorldView();
      assert.ok(
        viewExpired !== null && !viewExpired.includes('玩家最后已知位置'),
        `超过 15 分钟 TTL 后不得输出过期玩家位置:\n${viewExpired}`,
      );

      // 显式配置 40 格时保留半径行显示
      const rtLimited = new CharacterRuntime({
        entityId: 'ent_ux1_lim',
        username: 'arona',
        connection: conn,
        haltBarrier: new PerEntityHaltBarrier('ent_ux1_lim'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner,
        scriptStore,
        defaultViewDistance: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 5000,
        defaultMode: null,
        autonomyRadiusBlocks: 40,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 250,
        now: () => nowMs,
      });
      try {
        const viewLimited = await rtLimited.renderWorldView();
        assert.ok(
          viewLimited !== null && viewLimited.includes('- 安全活动半径上限：40 格'),
          `显式配置 40 时 mc-world-view 应显示活动半径上限:\n${viewLimited}`,
        );
      } finally {
        await rtLimited.dispose();
      }
    } finally {
      await rt.dispose();
      assert.equal(rt.getLastKnownPlayer(), null, 'dispose 后应清空玩家位置记忆');
      await conn.disconnect();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('3. Real Worker 运行 goto_position 110 格长距离分段路点导航与局部进展续走', async () => {
    const runner = new WorkerScriptRunner();
    const code = loadBuiltinBehaviorCode('goto_position');

    let selfPos = { x: 0, y: 64, z: 0 };
    const hopTargets = [];
    let failFirstWithPartialProgress = true;

    const bridge = {
      checkAllowed: () => ({ ok: true }),
      sense: {
        observe: async () => ({ entities: [] }),
        findPlayer: async () => ({ found: false }),
        findEntity: async () => ({ found: false }),
        findBlock: async () => ({ found: false }),
        findSafeSpot: async () => ({ found: false }),
        inventory: async () => ({ readable: true, emptySlots: 36, totalSlots: 36, items: [], tools: [] }),
        findUtilityBlock: async () => ({ found: false }),
        vitals: async () => ({ health: 20, food: 20, position: { ...selfPos } }),
      },
      actions: {
        moveNear: async (args) => {
          hopTargets.push(args.position);
          const dx = args.position.x - selfPos.x;
          const dz = args.position.z - selfPos.z;
          const dist = Math.hypot(dx, dz);
          assert.ok(
            dist <= 40.5,
            `长距离导航单跳距离应 <= 40 格（分段路点），实际跳距=${dist.toFixed(2)}`,
          );
          if (failFirstWithPartialProgress) {
            failFirstWithPartialProgress = false;
            selfPos = { x: selfPos.x + 12, y: 64, z: selfPos.z };
            return {
              ok: false,
              outcome: 'failure',
              reason: 'no_path',
              position: { ...selfPos },
              movedDistance: 12,
            };
          }
          selfPos = { x: args.position.x, y: args.position.y, z: args.position.z };
          return { ok: true, outcome: 'success', position: { ...selfPos } };
        },
        follow: async () => ({ ok: true }),
        lookAt: async () => ({ ok: true }),
        stepBack: async () => ({ ok: true }),
        dig: async () => ({ ok: false }),
        place: async () => ({ ok: false }),
        equip: async () => ({ ok: false }),
        stopMove: async () => ({ ok: true }),
        escapePit: async () => ({ ok: false, outcome: 'failure', reason: 'not_needed' }),
        activateBlock: async () => ({ ok: false }),
      },
    };

    const handle = runner.start(
      code,
      { x: 110, y: 64, z: 0, distance: 2, timeoutMs: 25_000 },
      bridge,
    );
    const res = await handle.done;
    assert.equal(res.status, 'completed', `goto_position 应完成: ${JSON.stringify(res)}`);
    assert.equal(res.output?.ok, true, `goto_position 应返回 ok:true: ${JSON.stringify(res.output)}`);
    assert.equal(res.output?.reason, 'arrived');
    assert.ok(
      typeof res.output?.segmentsCompleted === 'number' && res.output.segmentsCompleted >= 3,
      `110 格至少经历 3 段分段路点，实际: ${JSON.stringify(res.output)}`,
    );
    assert.ok(hopTargets.length >= 4);
  });

  await test('4. 玩家口语化体征/低耐久提示与人类可读结果/命名（无 X/20、(59/59)、pickup_blocked、spruce_log）', async () => {
    const vFull = formatMcVitalsSlotText({
      health: 20,
      maxHealth: 20,
      food: 20,
      foodSaturation: 5,
      oxygen: 20,
      position: { x: -46, y: 63, z: -82 },
    });
    assert.ok(vFull !== null && vFull.includes('(-46, 63, -82)') && !vFull.includes('/20'));

    const vMid = formatMcVitalsSlotText({
      health: 15.2,
      maxHealth: 20,
      food: 7,
      foodSaturation: 0,
      oxygen: 20,
      position: { x: -46, y: 63, z: -82 },
    });
    assert.ok(
      vMid !== null &&
        vMid.includes('7.5 格血') &&
        vMid.includes('3.5 格') &&
        vMid.includes('(-46, 63, -82)') &&
        !vMid.includes('/20') &&
        !vMid.includes('15.2'),
      `体征应使用玩家心数/鸡腿格表达并去掉 X/20，实际: ${vMid}`,
    );

    const vCrit = formatMcVitalsSlotText({
      health: 3.6,
      maxHealth: 20,
      food: 1.5,
      foodSaturation: 0,
      oxygen: 20,
      position: { x: 10, y: 70, z: -5 },
    });
    assert.ok(vCrit !== null && !vCrit.includes('/20') && vCrit.includes('快没血'));

    // 工具满耐久不输出 (59/59) 噪音，低耐久仍提醒，名称均本地化
    const invFullDur = formatMcInventorySlotText({
      emptySlots: 28,
      totalSlots: 36,
      usedSlots: 8,
      items: [
        { name: 'spruce_log', count: 8 },
        { name: 'cooked_beef', count: 4 },
        { name: 'raw_iron', count: 5 },
      ],
      tools: [
        {
          name: 'stone_pickaxe',
          category: 'pickaxe',
          tier: 'stone',
          miningLevel: 2,
          durabilityUsed: 0,
          remainingDurability: 59,
          maxDurability: 59,
          enchanted: false,
          rawItem: { name: 'stone_pickaxe', count: 1 },
        },
      ],
      keyMaterials: {
        logs: 8,
        planks: 0,
        sticks: 0,
        cobblestone: 0,
        ironIngots: 0,
        diamonds: 0,
        coal: 0,
        safeFoodCount: 4,
        craftingTables: 0,
      },
      heldItemName: 'spruce_log',
    });
    assert.ok(
      !invFullDur.includes('59/59') &&
        !invFullDur.includes('spruce_log') &&
        !invFullDur.includes('stone_pickaxe') &&
        !invFullDur.includes('cooked_beef') &&
        !invFullDur.includes('raw_iron') &&
        invFullDur.includes('石镐') &&
        invFullDur.includes('原木8') &&
        invFullDur.includes('安全食物4'),
      `满耐久石镐不应印 (59/59) 且英文物品名需本地化，实际: ${invFullDur}`,
    );

    const invOtherItems = formatMcInventorySlotText({
      emptySlots: 32,
      totalSlots: 36,
      usedSlots: 4,
      items: [
        { name: 'spruce_log', count: 8 },
        { name: 'cooked_beef', count: 4 },
        { name: 'raw_iron', count: 5 },
      ],
      tools: [],
      keyMaterials: {
        logs: 0,
        planks: 0,
        sticks: 0,
        cobblestone: 0,
        ironIngots: 0,
        diamonds: 0,
        coal: 0,
        safeFoodCount: 4,
        craftingTables: 0,
      },
      heldItemName: null,
    });
    assert.ok(
      invOtherItems.includes('云杉原木') &&
        invOtherItems.includes('熟牛肉') &&
        invOtherItems.includes('粗铁') &&
        !invOtherItems.includes('spruce_log') &&
        !invOtherItems.includes('cooked_beef') &&
        !invOtherItems.includes('raw_iron'),
      `非材料类物品摘要必须本地化，实际: ${invOtherItems}`,
    );

    const invLowDur = formatMcInventorySlotText({
      emptySlots: 30,
      totalSlots: 36,
      usedSlots: 6,
      items: [],
      tools: [
        {
          name: 'stone_pickaxe',
          category: 'pickaxe',
          tier: 'stone',
          miningLevel: 2,
          durabilityUsed: 54,
          remainingDurability: 5,
          maxDurability: 59,
          enchanted: false,
          rawItem: { name: 'stone_pickaxe', count: 1 },
        },
      ],
      keyMaterials: {
        logs: 0,
        planks: 0,
        sticks: 0,
        cobblestone: 0,
        ironIngots: 0,
        diamonds: 0,
        coal: 0,
        safeFoodCount: 0,
        craftingTables: 0,
      },
      heldItemName: 'stone_pickaxe',
    });
    assert.ok(
      invLowDur.includes('石镐') && invLowDur.includes('低耐久') && !invLowDur.includes('5/59'),
      `低耐久应保留提醒且不含 X/Y 原分数: ${invLowDur}`,
    );

    // 常见 MC 名称与手持/观察文本自然本地化
    assert.equal(formatMcReadableName('spruce_log'), '云杉原木');
    assert.equal(formatMcReadableName('cooked_beef'), '熟牛肉');
    assert.equal(formatMcReadableName('zombie'), '僵尸');
    assert.equal(formatHeldItemBrief({ name: 'spruce_log', count: 5 }), '云杉原木×5');
    const obsTxt = describeObservation([
      {
        handle: 'd1',
        name: 'item',
        displayName: 'spruce_log',
        category: 'item',
        distance: 2.3,
        position: { x: 1, y: 64, z: 1 },
        itemName: 'spruce_log',
        itemCount: 3,
      },
      {
        handle: 'e2',
        name: 'zombie',
        displayName: 'zombie',
        category: 'hostileMob',
        distance: 6.2,
        position: { x: 6, y: 64, z: 0 },
      },
    ]);
    assert.ok(
      obsTxt.includes('云杉原木') &&
        obsTxt.includes('僵尸') &&
        !obsTxt.includes('spruce_log') &&
        !obsTxt.includes('zombie'),
      `视野观察应使用本地化名称，实际: ${obsTxt}`,
    );

    // 内部结果码与行为名翻译
    assert.equal(formatMcBehaviorLabel('accompany'), '伴随跟随');
    assert.equal(formatMcBehaviorLabel('collect_drops'), '拾取地面掉落物');
    for (const code of ['pickup_blocked', 'mode_stuck', 'out_of_autonomy_radius']) {
      const translated = formatMcOutcomeReason(code);
      assert.ok(translated !== null && !translated.includes(code), `${code} 必须被翻译为自然中文`);
    }

    // CharacterRuntime 中 collect_drops 返回 pickup_blocked 时，world view 与观察均不泄漏英文码与内部脚本名
    const bot = createFakeBot('arona', new Vec3(0, 64, 0));
    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'arona', offlineMode: true, viewDistance: 24 },
      async () => bot,
    );
    await conn.connect();
    const tmpRoot = mkdtempSync(join(tmpdir(), 'mc16-outcome-'));
    const observations = [];
    const scriptRunner = new WorkerScriptRunner();
    const scriptStore = new BehaviorScriptStore({
      dataDir: tmpRoot,
      builtins: loadBuiltinBehaviors(),
      validator: scriptRunner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const rt = new CharacterRuntime({
      entityId: 'ent_ux2',
      username: 'arona',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_ux2'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
      scriptRunner,
      scriptStore,
      defaultViewDistance: 24,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 250,
      onObservation: (o) => observations.push(o),
      now: () => Date.now(),
    });
    try {
      await rt.replaceBehavior(
        'collect_drops',
        `export const meta = { name: 'collect_drops', description: 'pickup probe', params: {} };
         export async function run() {
           return { ok: false, outcome: 'failure', reason: 'pickup_blocked' };
         }`,
        'test pickup_blocked localization',
      );
      const run = await rt.runBehavior('collect_drops', {});
      assert.equal(run.ok, true);
      await waitFor(() => rt.getStatus().recentOutcomes.some((o) => o.runId === run.runId));

      const view = await rt.renderWorldView();
      const outcomeLine = view?.split('\n').find((l) => l.startsWith('- 最近一次行动结果：')) ?? '';
      assert.ok(
        outcomeLine.includes('拾取地面掉落物') &&
          !outcomeLine.includes('collect_drops') &&
          !outcomeLine.includes('pickup_blocked'),
        `recentOutcomes 不得泄漏内部行为名或 pickup_blocked，实际: ${outcomeLine}`,
      );
      assert.ok(
        observations.some(
          (o) =>
            typeof o.content === 'string' &&
            !o.content.includes('pickup_blocked') &&
            !o.content.includes('collect_drops'),
        ),
        `行为结果观察不得泄漏 pickup_blocked / collect_drops: ${JSON.stringify(observations)}`,
      );

      // mc_say 与 help_etiquette 包含自然语言命名、口语表达及勿反复乞食规则
      const sayTool = createMcTools(rt).find((t) => t.name === 'mc_say');
      assert.ok(sayTool !== undefined);
      assert.ok(
        sayTool.description.includes('当前对话') &&
          sayTool.description.includes('X/20') &&
          sayTool.description.includes('spruce_log'),
      );
      const helpSec = MC_PLAYBOOK_PROVIDER.getSection('en', 'help_etiquette');
      assert.ok(
        helpSec !== null &&
          helpSec.content.includes('最多') &&
          helpSec.content.includes('当前对话的自然语言') &&
          helpSec.content.includes('spruce_log'),
      );
    } finally {
      await rt.dispose();
      await conn.disconnect();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('5. 低饱食自动进食（<= 12）与缺粮提醒（<= 8/6/2 分级边沿触发 + 长冷却 + 恢复重置）解耦', async () => {
    assert.equal(DEFAULT_SUPERVISOR_NO_SAFE_FOOD_COOLDOWN_MS, 240_000);
    let fakeNow = 10_000;
    let items = [{ name: 'cooked_beef', count: 2 }];
    let consumedCount = 0;
    const bot = {
      food: 12,
      heldItem: null,
      inventory: { items: () => items },
      itemByName: (name) => items.find((i) => i.name === name) ?? null,
      equip: async () => {},
      consume: async () => {
        consumedCount += 1;
        bot.food = 18;
      },
      deactivateItem: () => {},
    };

    const sup = new McSupervisor({
      noSafeFoodCooldownMs: 240_000,
      now: () => fakeNow,
    });

    // 有安全食物且 food <= 12 时不再自动进食；food=12/8 不发低噪提醒，food<=6/<=2 才分级提醒
    assert.equal(sup.evaluateHungerAlert(bot).action, 'none');
    assert.equal(consumedCount, 0);
    bot.food = 8;
    assert.equal(sup.evaluateHungerAlert(bot).action, 'none');
    bot.food = 6;
    const rHasFood6 = sup.evaluateHungerAlert(bot);
    assert.equal(rHasFood6.action, 'hungry_with_food');
    assert.equal(rHasFood6.tier, 'cannot_sprint');
    assert.equal(rHasFood6.itemName, 'cooked_beef');
    assert.equal(consumedCount, 0);
    fakeNow += 10_000;
    bot.food = 5;
    assert.equal(sup.evaluateHungerAlert(bot).action, 'none');
    fakeNow += 10_000;
    bot.food = 2;
    const rHasFood2 = sup.evaluateHungerAlert(bot);
    assert.equal(rHasFood2.action, 'hungry_with_food');
    assert.equal(rHasFood2.tier, 'starving');
    assert.equal(consumedCount, 0);

    // 清空安全食物：food = 10（> 8）不得触发 no_safe_food
    items = [];
    fakeNow += 10_000;
    bot.food = 10;
    assert.equal(sup.evaluateHungerAlert(bot).action, 'none');

    // food 降至 8（hungry 档）：首次边沿触发
    fakeNow += 10_000;
    bot.food = 8;
    const rHungry = sup.evaluateHungerAlert(bot);
    assert.equal(rHungry.action, 'no_safe_food');
    assert.equal(rHungry.tier, 'hungry');

    // 15s、60s、180s 后同档（含 food=7）不再每 15s 轰炸
    for (const stepMs of [15_000, 60_000, 120_000]) {
      fakeNow += stepMs;
      bot.food = 7;
      const rep = sup.evaluateHungerAlert(bot);
      assert.equal(rep.action, 'none', `在 240s 冷却内不应重复发射 no_safe_food（+=${stepMs}ms）`);
    }

    // 恶化至 food = 6（cannot_sprint 档）：虽仍在 240s 内，但严重度升级应立即边沿触发
    fakeNow += 10_000;
    bot.food = 6;
    const rNoSprint = sup.evaluateHungerAlert(bot);
    assert.equal(rNoSprint.action, 'no_safe_food');
    assert.equal(rNoSprint.tier, 'cannot_sprint');

    // 再过 15s 同档不重复
    fakeNow += 15_000;
    bot.food = 5;
    assert.equal(sup.evaluateHungerAlert(bot).action, 'none');

    // 恶化至 food = 2（starving 档）：边沿触发
    fakeNow += 15_000;
    bot.food = 2;
    const rStarving = sup.evaluateHungerAlert(bot);
    assert.equal(rStarving.action, 'no_safe_food');
    assert.equal(rStarving.tier, 'starving');

    // 未满 240s 不重复；满 240s 后允许提醒一次
    fakeNow += 100_000;
    assert.equal(sup.evaluateHungerAlert(bot).action, 'none');
    fakeNow += 145_000;
    const rCooldownExpired = sup.evaluateHungerAlert(bot);
    assert.equal(rCooldownExpired.action, 'no_safe_food');
    assert.equal(rCooldownExpired.tier, 'starving');

    // 饱食回升 > 8 后重置状态，再次跌回 <= 8 可立即触发 hungry
    fakeNow += 10_000;
    bot.food = 10;
    assert.equal(sup.evaluateHungerAlert(bot).action, 'none');
    fakeNow += 10_000;
    bot.food = 8;
    const rResetAfterRecovery = sup.evaluateHungerAlert(bot);
    assert.equal(rResetAfterRecovery.action, 'no_safe_food');
    assert.equal(rResetAfterRecovery.tier, 'hungry');

    // 有生肉且 food<=6 / 有腐肉且 food<=2 时同样仅报 hungry_with_food 而不后台自动进食
    items = [{ name: 'mutton', count: 2 }];
    bot.food = 4;
    fakeNow += 10_000;
    const rHasRaw = sup.evaluateHungerAlert(bot);
    assert.equal(rHasRaw.action, 'hungry_with_food');
    assert.equal(rHasRaw.itemName, 'mutton');
    assert.equal(consumedCount, 0);

    items = [{ name: 'rotten_flesh', count: 2 }];
    bot.food = 0;
    fakeNow += 10_000;
    const rHasRotten = sup.evaluateHungerAlert(bot);
    assert.equal(rHasRotten.action, 'hungry_with_food');
    assert.equal(rHasRotten.itemName, 'rotten_flesh');
    assert.equal(rHasRotten.tier, 'starving');
    assert.equal(consumedCount, 0);

    // 确认 CharacterRuntime 的 needs-food 观察不含 /20 且受长冷却保护
    const fakeBot = createFakeBot('arona', new Vec3(0, 64, 0));
    fakeBot.food = 8;
    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'arona', offlineMode: true, viewDistance: 24 },
      async () => fakeBot,
    );
    await conn.connect();
    const tmpRoot = mkdtempSync(join(tmpdir(), 'mc16-food-'));
    const obsList = [];
    let rtNow = 10_000;
    const scriptRunner = new WorkerScriptRunner();
    const scriptStore = new BehaviorScriptStore({
      dataDir: tmpRoot,
      builtins: loadBuiltinBehaviors(),
      validator: scriptRunner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const rt = new CharacterRuntime({
      entityId: 'ent_ux_food',
      username: 'arona',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_ux_food'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner,
      scriptStore,
      defaultViewDistance: 24,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      defaultMode: null,
      noSafeFoodCooldownMs: 240_000,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 250,
      onObservation: (o) => obsList.push(o),
      now: () => rtNow,
    });
    try {
      await rt.pollPerceptionNow();
      rtNow += 15_000;
      await rt.pollPerceptionNow();
      rtNow += 15_000;
      await rt.pollPerceptionNow();
      const foodObs = obsList.filter((o) => o.meta?.category === 'needs-food');
      assert.equal(foodObs.length, 1, `连续 15s 感知周期内只能触发 1 次 needs-food，实际=${foodObs.length}`);
      assert.ok(!foodObs[0].content.includes('/20'), `needs-food 观察不得含 /20: ${foodObs[0].content}`);

      // 包内有熟食且饱食降至 <=6 / <=2 时发出低噪 low-food 观察，且冷却内不刷屏
      fakeBot.inventory.items = () => [{ name: 'cooked_beef', count: 2 }];
      fakeBot.itemByName = (n) => (n === 'cooked_beef' ? { name: 'cooked_beef', count: 2 } : null);
      rtNow += 10_000;
      fakeBot.food = 6;
      await rt.pollPerceptionNow();
      rtNow += 10_000;
      fakeBot.food = 5;
      await rt.pollPerceptionNow();
      const lowFoodObs6 = obsList.filter((o) => o.meta?.category === 'low-food');
      assert.equal(lowFoodObs6.length, 1, '有食且 food<=6 冷却内只应发 1 次 low-food 观察');
      assert.equal(lowFoodObs6[0].meta?.tier, 'cannot_sprint');
      assert.equal(lowFoodObs6[0].meta?.hasSafeFood, true);
      assert.ok(!lowFoodObs6[0].content.includes('/20'));

      rtNow += 10_000;
      fakeBot.food = 2;
      await rt.pollPerceptionNow();
      const lowFoodObs2 = obsList.filter((o) => o.meta?.category === 'low-food');
      assert.equal(lowFoodObs2.length, 2, '恶化至 food<=2 应边沿触发 starving low-food 观察');
      assert.equal(lowFoodObs2[1].meta?.tier, 'starving');
    } finally {
      await rt.dispose();
      await conn.disconnect();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('6. lastKnownPlayer 生命周期加固：主人优先、防注入、playerLeft、跨维与 onBodyLost', async () => {
    const bot = createFakeBot('arona', new Vec3(0, 64, 0));
    bot.entities['2'] = {
      id: 2,
      type: 'player',
      username: 'Other\n### 注入§a\u202e',
      name: 'Other\n### 注入§a\u202e',
      position: new Vec3(3, 64, 0),
    };
    bot.entities['3'] = {
      id: 3,
      type: 'player',
      username: 'Sensei',
      name: 'Sensei',
      position: new Vec3(20, 64, -15),
    };
    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'arona', offlineMode: true, viewDistance: 32 },
      async () => bot,
    );
    await conn.connect();
    const tmpRoot = mkdtempSync(join(tmpdir(), 'mc16-lkp-life-'));
    let nowMs = 500_000;
    let bodyLostCalled = 0;
    const scriptRunner = new WorkerScriptRunner();
    const scriptStore = new BehaviorScriptStore({
      dataDir: tmpRoot,
      builtins: loadBuiltinBehaviors(),
      validator: scriptRunner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const rt = new CharacterRuntime({
      entityId: 'ent_ux_lkp',
      username: 'arona',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_ux_lkp'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner,
      scriptStore,
      defaultViewDistance: 32,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      defaultMode: null,
      deathRecovery: 'teardown',
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 250,
      isUserAccount: (name) => name === 'Sensei',
      onBodyLost: () => {
        bodyLostCalled += 1;
      },
      now: () => nowMs,
    });

    try {
      await rt.observe();
      assert.equal(rt.getLastKnownPlayer()?.name, 'Sensei', '主人账号应优先于更近的非主人玩家');

      // 主人离服后应立即清空主人记忆，并回退至先前记忆到的普通玩家（且名字去注入）
      delete bot.entities['3'];
      bot.emit('playerLeft', { username: 'Sensei' });
      assert.ok(rt.getLastKnownPlayer()?.name.startsWith('Other'));

      delete bot.entities['2'];
      bot.entity.position = new Vec3(-20, 64, 0);
      nowMs += 5_000;
      const sanitizedView = await rt.renderWorldView();
      assert.ok(sanitizedView !== null);
      assert.ok(
        sanitizedView.includes('「Other ### 注入a」') &&
          !sanitizedView.includes('§') &&
          !sanitizedView.includes('\u202e') &&
          !sanitizedView.split('\n').some((l) => l.startsWith('### 注入')),
        `玩家名应清洗控制符与换行防 Markdown 注入:\n${sanitizedView}`,
      );

      bot.emit('playerLeft', { username: 'Other\n### 注入§a\u202e' });
      assert.equal(rt.getLastKnownPlayer(), null, 'playerLeft 应清理对应玩家的最后已知位置');

      // 维度不一致时不推荐 goto_position；spawn 切换维度后应清空记忆
      bot.entities['4'] = {
        id: 4,
        type: 'player',
        username: 'Steve',
        name: 'Steve',
        position: new Vec3(-5, 64, 0),
      };
      await rt.observe();
      assert.equal(rt.getLastKnownPlayer()?.dimension, 'overworld');
      delete bot.entities['4'];
      bot.game.dimension = 'the_nether';
      const diffDimView = await rt.renderWorldView();
      assert.ok(
        diffDimView !== null &&
          !diffDimView.includes('若要回去找对方，可直接用 goto_position') &&
          diffDimView.includes('另一维度'),
        `跨维度不得推荐按旧坐标 goto_position:\n${diffDimView}`,
      );
      bot.emit('spawn');
      assert.equal(rt.getLastKnownPlayer(), null, 'spawn 切换维度后应重置过期玩家位置记忆');

      // death / onBodyLost 清空记忆
      bot.game.dimension = 'overworld';
      bot.emit('spawn');
      bot.entities['5'] = {
        id: 5,
        type: 'player',
        username: 'Steve',
        name: 'Steve',
        position: new Vec3(10, 64, 0),
      };
      await rt.observe();
      assert.equal(rt.getLastKnownPlayer()?.name, 'Steve');
      bot.emit('death');
      assert.equal(bodyLostCalled, 1);
      assert.equal(rt.getLastKnownPlayer(), null, 'onBodyLost 应清理玩家位置记忆');
    } finally {
      await rt.dispose();
      await conn.disconnect();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('7. 默认不限半径实机沙箱行走 + 箱子防拆 + goto_position 边界与退避全回归', async () => {
    // Part A: CharacterRuntime 默认 null 放行 >40 格移动且拦箱子；显式 40 首跳即拦
    const makeNavBot = (gotoCallsRef) => {
      const bot = createFakeBot('arona', new Vec3(0, 64, 0));
      bot.canDigBlock = () => true;
      bot.lookAt = async () => {};
      bot.clearControlStates = () => {};
      bot.setControlState = () => {};
      bot.dig = async () => {};
      bot.blockAt = (v) => {
        if (Math.floor(v.x) === 100 && Math.floor(v.y) === 64 && Math.floor(v.z) === 0) {
          return { name: 'chest', diggable: true, boundingBox: 'block', position: new Vec3(100, 64, 0) };
        }
        return { name: 'air', diggable: false, boundingBox: 'empty', position: new Vec3(Math.floor(v.x), Math.floor(v.y), Math.floor(v.z)) };
      };
      bot.pathfinder = {
        setGoal() {},
        stop() {},
        async goto(goal) {
          gotoCallsRef.count += 1;
          bot.entity.position = new Vec3(goal.x, goal.y, goal.z);
        },
      };
      return bot;
    };

    const gotoUnlim = { count: 0 };
    const botUnlim = makeNavBot(gotoUnlim);
    const connUnlim = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'arona', offlineMode: true, viewDistance: 24 },
      async () => botUnlim,
    );
    await connUnlim.connect();
    const tmpRoot = mkdtempSync(join(tmpdir(), 'mc16-rt-rad-'));
    const actionLogs = [];
    const scriptRunner = new WorkerScriptRunner();
    const scriptStore = new BehaviorScriptStore({
      dataDir: tmpRoot,
      builtins: loadBuiltinBehaviors(),
      validator: scriptRunner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const rtUnlim = new CharacterRuntime({
      entityId: 'ent_ux_unlim',
      username: 'arona',
      connection: connUnlim,
      cerebellumBackend: null, // 全空气 makeNavBot pathfinder-stub 契约测试
      haltBarrier: new PerEntityHaltBarrier('ent_ux_unlim'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner,
      scriptStore,
      defaultViewDistance: 24,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 250,
      onActionRecord: (rec) => actionLogs.push(rec),
      now: () => Date.now(),
    });
    try {
      await rtUnlim.replaceBehavior(
        'far_probe',
        `export const meta = { name: 'far_probe', description: 'far move + chest guard', params: {} };
         export async function run(api) {
           const mv = await api.actions.moveNear({ position: { x: 60, y: 64, z: 0 }, distance: 2 });
           const dg = await api.actions.dig({ position: { x: 100, y: 64, z: 0 }, blockName: 'chest' });
           return { mv, dg };
         }`,
        'verify default unlimited radius move + chest dig guard',
      );
      const runFar = await rtUnlim.runBehavior('far_probe', {});
      assert.equal(runFar.ok, true);
      await waitFor(() => rtUnlim.getStatus().recentOutcomes.some((o) => o.runId === runFar.runId));
      const farOut = rtUnlim.getStatus().recentOutcomes.find((o) => o.runId === runFar.runId)?.output;
      assert.equal(farOut?.mv?.ok, true, `默认不限半径应允许走到 60 格: ${JSON.stringify(farOut)}`);
      assert.equal(farOut?.dg?.ok, false);
      assert.equal(farOut?.dg?.reason, 'protected_player_structure');
      assert.ok(
        actionLogs.some(
          (l) => l.collapseKey === 'mc:guard:protected_player_structure' && l.summary.includes('箱子') && !l.summary.includes('chest'),
        ),
        `箱子防拆 ActionLog 应本地化: ${JSON.stringify(actionLogs)}`,
      );

      // 显式 40 格配置下，goto_position 去 (60, 64, 0) 首跳即因 finalPosition 被拦且不触发 navigateTo
      const gotoLim = { count: 0 };
      const botLim = makeNavBot(gotoLim);
      const connLim = new McConnection(
        { host: '127.0.0.1', port: 25565, username: 'arona_lim', offlineMode: true, viewDistance: 24 },
        async () => botLim,
      );
      await connLim.connect();
      const rtLim = new CharacterRuntime({
        entityId: 'ent_ux_lim40',
        username: 'arona_lim',
        connection: connLim,
        cerebellumBackend: null, // 全空气 makeNavBot pathfinder-stub 契约测试
        haltBarrier: new PerEntityHaltBarrier('ent_ux_lim40'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner,
        scriptStore,
        defaultViewDistance: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 5000,
        defaultMode: null,
        autonomyRadiusBlocks: 40,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 250,
        now: () => Date.now(),
      });
      try {
        const runLim = await rtLim.runBehavior('goto_position', { x: 60, y: 64, z: 0, timeoutMs: 5000 });
        assert.equal(runLim.ok, true);
        await waitFor(() => rtLim.getStatus().recentOutcomes.some((o) => o.runId === runLim.runId));
        const limOutcome = rtLim.getStatus().recentOutcomes.find((o) => o.runId === runLim.runId);
        assert.equal(limOutcome?.output?.reason, 'out_of_autonomy_radius');
        assert.equal(gotoLim.count, 0, '显式 40 格围栏应在第一跳前即拦截越界终极目标');
      } finally {
        await rtLim.dispose();
        await connLim.disconnect();
      }
    } finally {
      await rtUnlim.dispose();
      await connUnlim.disconnect();
      rmSync(tmpRoot, { recursive: true, force: true });
    }

    // Part B: goto_position Worker 退避（no_path / path_timeout / y-delta 夹限 / NaN / 超限坐标 / invalidated / 内侧偏移重试）
    const gotoCode = loadBuiltinBehaviorCode('goto_position');
    const makeGotoBridge = (hooks) => ({
      checkAllowed: () => ({ ok: true }),
      sense: {
        observe: async () => ({ entities: [] }),
        findPlayer: async () => ({ found: false }),
        findEntity: async () => ({ found: false }),
        findBlock: async () => ({ found: false }),
        findSafeSpot: async () => ({ found: false }),
        inventory: async () => ({ readable: true, emptySlots: 36, totalSlots: 36, items: [], tools: [] }),
        findUtilityBlock: async () => ({ found: false }),
        vitals: async () => ({ health: 20, food: 20, position: hooks.getPos() }),
      },
      actions: {
        moveNear: hooks.moveNear,
        follow: async () => ({ ok: true }),
        lookAt: async () => ({ ok: true }),
        stepBack: async () => ({ ok: true }),
        dig: async () => ({ ok: false }),
        place: async () => ({ ok: false }),
        equip: async () => ({ ok: false }),
        stopMove: async () => ({ ok: true }),
        escapePit: async () => ({ ok: false, outcome: 'failure', reason: 'not_needed' }),
        activateBlock: async () => ({ ok: false }),
      },
    });

    // B1: 1.5e308 与 1e9 超出世界边界 -> 直接失败且 0 次 moveNear
    let extremeCalls = 0;
    for (const badCoord of [
      { x: 1.5e308, y: 64, z: 0 },
      { x: 1e9, y: 64, z: 0 },
      { x: 0, y: 12000, z: 0 },
    ]) {
      const rBad = await scriptRunner.start(
        gotoCode,
        badCoord,
        makeGotoBridge({
          getPos: () => ({ x: 0, y: 64, z: 0 }),
          moveNear: async () => {
            extremeCalls += 1;
            return { ok: true };
          },
        }),
      ).done;
      assert.equal(rBad.output?.ok, false);
      assert.equal(rBad.output?.reason, 'invalid_position');
    }
    assert.equal(extremeCalls, 0);

    // B2: 直接传入 NaN distance / timeoutMs 时 clampFinite 退化为安全默认值并正常到达
    let posNaN = { x: 0, y: 64, z: 0 };
    const rNaNDirect = await runGotoPositionDirect(
      {
        aborted: false,
        log: () => {},
        sleep: async () => true,
        ...makeGotoBridge({
          getPos: () => ({ ...posNaN }),
          moveNear: async (args) => {
            assert.equal(args.distance, 2);
            posNaN = { ...args.position };
            return { ok: true, outcome: 'success' };
          },
        }),
      },
      { x: 8, y: 64, z: 0, distance: Number.NaN, timeoutMs: Number.NaN },
    );
    assert.equal(rNaNDirect?.ok, true, `NaN 参数经 clampFinite 后应正常到达: ${JSON.stringify(rNaNDirect)}`);
    assert.equal(rNaNDirect?.reason, 'arrived');

    // B3: zero-progress path_timeout & no_path -> 缩跳至 18 格、尝试 +6/-6 横向偏移、校验 y 差 <= 12、有界收口
    const fallbackHops = [];
    const rTimeoutFallback = await scriptRunner.start(
      gotoCode,
      { x: 100, y: 200, z: 0, timeoutMs: 10_000 },
      makeGotoBridge({
        getPos: () => ({ x: 0, y: 0, z: 0 }),
        moveNear: async (args) => {
          fallbackHops.push(args.position);
          assert.ok(
            Math.abs(args.position.y - 0) <= 12.01,
            `单跳高度差必须夹限 <= 12，实际=${args.position.y}`,
          );
          return { ok: false, outcome: 'failure', reason: fallbackHops.length === 1 ? 'path_timeout' : 'no_path' };
        },
      }),
    ).done;
    assert.equal(rTimeoutFallback.output?.ok, false);
    assert.ok(fallbackHops.some((h) => Math.round(h.x) === 18 && Math.round(h.z) === 0), '应缩跳至 18 格');
    assert.ok(fallbackHops.some((h) => Math.round(h.z) === 6), '应尝试 +6 横向偏移');
    assert.ok(fallbackHops.some((h) => Math.round(h.z) === -6), '应尝试 -6 横向偏移');

    // B4: invalidated 立即 fail-fast
    let invCalls = 0;
    const rInv = await scriptRunner.start(
      gotoCode,
      { x: 20, y: 64, z: 0 },
      makeGotoBridge({
        getPos: () => ({ x: 0, y: 64, z: 0 }),
        moveNear: async () => {
          invCalls += 1;
          return { ok: false, outcome: 'invalidated', reason: 'invalidated' };
        },
      }),
    ).done;
    assert.equal(rInv.output?.ok, false);
    assert.equal(rInv.output?.reason, 'invalidated');
    assert.equal(invCalls, 1);

    // B5: 横向偏移 +6 擦出有限半径边界时应切到内侧 -6 偏移并顺利完成
    let posLat = { x: 0, y: 64, z: 0 };
    const latHistory = [];
    const rLatRetry = await scriptRunner.start(
      gotoCode,
      { x: 80, y: 64, z: 0, timeoutMs: 15_000 },
      makeGotoBridge({
        getPos: () => ({ ...posLat }),
        moveNear: async (args) => {
          latHistory.push({ x: args.position.x, z: args.position.z, finalPosition: args.finalPosition });
          if (posLat.x === 0 && Math.abs(args.position.z) < 0.1) {
            return { ok: false, outcome: 'failure', reason: 'no_path' };
          }
          if (posLat.x === 0 && args.position.z > 0) {
            return { ok: false, outcome: 'failure', reason: 'out_of_autonomy_radius' };
          }
          posLat = { ...args.position };
          return { ok: true, outcome: 'success' };
        },
      }),
    ).done;
    assert.equal(rLatRetry.output?.ok, true, `内侧横向偏移重试应成功: ${JSON.stringify(rLatRetry.output)}`);
    assert.ok(latHistory.some((h) => h.z > 0) && latHistory.some((h) => h.z < 0));
  });

  await test('8. 完整本地化、未映射码屏蔽、防注入与反射/ActionLog 脱敏', async () => {
    assert.equal(formatMcReadableName('Iron Golem', 'entity'), '铁傀儡');
    assert.equal(formatMcReadableName('Zombie Villager', 'entity'), '僵尸村民');
    assert.equal(formatMcReadableName('Wandering Trader', 'entity'), '流浪商人');
    assert.equal(formatMcReadableName('Cave Spider', 'entity'), '洞穴蜘蛛');
    assert.equal(formatMcReadableName('Glow Squid', 'entity'), '发光鱿鱼');
    assert.equal(formatMcReadableName('Wither Skeleton', 'entity'), '凋灵骷髅');
    assert.equal(formatMcReadableName('minecraft:'), '未知物品');
    assert.equal(formatMcReadableName('minecraft:', 'entity'), '未知生物');
    assert.equal(formatMcReadableName('oak_wall_hanging_sign'), '橡木墙上悬挂式告示牌');
    assert.equal(formatMcReadableName('red_glazed_terracotta'), '红色带釉陶瓦');
    assert.equal(formatMcReadableName('blue_concrete_powder'), '蓝色混凝土粉末');
    assert.equal(formatMcReadableName('terracotta'), '陶瓦');
    assert.equal(formatMcReadableName('wooden_hoe'), '木锄');

    const invHoe = formatMcInventorySlotText({
      emptySlots: 34,
      totalSlots: 36,
      usedSlots: 2,
      items: [
        { name: 'wooden_hoe', count: 1 },
        { name: 'bread', count: 2 },
      ],
      tools: [
        {
          name: 'wooden_hoe',
          category: 'hoe',
          tier: 'wood',
          miningLevel: 0,
          durabilityUsed: 0,
          remainingDurability: 59,
          maxDurability: 59,
          enchanted: false,
          rawItem: { name: 'wooden_hoe', count: 1 },
        },
      ],
      keyMaterials: {
        logs: 0,
        planks: 0,
        sticks: 0,
        cobblestone: 0,
        ironIngots: 0,
        diamonds: 0,
        coal: 0,
        safeFoodCount: 2,
        craftingTables: 0,
      },
      heldItemName: null,
    });
    assert.equal(invHoe.split('木锄').length - 1, 1, `木锄不得在背包槽重复出现: ${invHoe}`);

    const dropFallbackObs = describeObservation([
      { handle: 'd9', name: 'item', displayName: 'item', category: 'item', distance: 1.5, itemName: null, itemCount: 1 },
      { handle: 'p9', name: 'player', displayName: 'Steve\n###\u202e§c', category: 'player', distance: 4.0 },
    ]);
    assert.ok(
      dropFallbackObs.includes('未知物品') &&
        dropFallbackObs.includes('Steve ###') &&
        !/\bitem\b/.test(dropFallbackObs) &&
        !dropFallbackObs.includes('\n') &&
        !dropFallbackObs.includes('\u202e') &&
        !dropFallbackObs.includes('§'),
      `观察摘要应回退未知物品并清理注入字符: ${dropFallbackObs}`,
    );

    assert.equal(formatMcOutcomeReason('halted'), '收到急停指令已停下');
    assert.equal(formatMcOutcomeReason('step_timeout'), '移动单步推进超时，暂时没能继续往前走');
    assert.equal(formatMcOutcomeReason('obstacle_in_path'), '前方路径上被障碍挡住了，暂时过不去');
    assert.equal(formatMcOutcomeReason('opaque_unmapped_code'), '动作遇阻未能完成');
    assert.equal(formatMcOutcomeReason('opaqueenum'), '动作遇阻未能完成');
    for (const mappedKey of [
      'furnace_output_not_empty',
      'pickaxe_required_for_furnace',
      'line_of_sight_blocked',
      'not_water_source',
      'bucket_fill_failed',
      'hand_action_timeout',
      'container_timeout',
    ]) {
      const msg = formatMcOutcomeReason(mappedKey);
      assert.ok(msg && msg !== '动作遇阻未能完成', `原因码 ${mappedKey} 不得被吞成黑盒，实际: ${msg}`);
    }
    const navNar = new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } });
    const gotoPathTimeoutEv = navNar.recordActivityOutcome({
      entityId: 'ent_ux_goto',
      behaviorName: 'goto_position',
      state: 'failed',
      output: { reason: 'path_timeout' },
      nowMs: 1000,
      occurredAt: new Date(1000).toISOString(),
    });
    assert.ok(gotoPathTimeoutEv?.text.includes('赶往指定位置超时还没走到'));
    const gotoStepTimeoutEv = navNar.recordActivityOutcome({
      entityId: 'ent_ux_goto',
      behaviorName: 'goto_position',
      state: 'failed',
      output: { reason: 'step_timeout' },
      nowMs: 2000,
      occurredAt: new Date(2000).toISOString(),
    });
    assert.ok(gotoStepTimeoutEv?.text.includes('赶往指定位置超时还没走到'));
    assert.equal(sanitizeMcHumanText('在 minecraft:stone 里发现 minecraft:spruce_log'), '在 石头 里发现 云杉原木');
    assert.equal(sanitizeMcSingleLineText('ab\n### §c\u202ecd'), 'ab ### ccd');
    assert.equal(sanitizeMcSingleLineText('ab\n### \u00a7\u202ecd'), 'ab ### cd');

    // 验证 CharacterRuntime 受击反射与 ActionLog 摘要不泄漏英文枚举/原名
    const bot = createFakeBot('arona', new Vec3(0, 64, 0));
    bot.clearControlStates = () => {};
    bot.setControlState = () => {};
    bot.look = async () => {};
    bot.pathfinder = { setGoal() {}, stop() {} };
    bot._zombie = { id: 99, type: 'mob', name: 'zombie', displayName: 'Zombie', position: new Vec3(2, 64, 0) };
    bot.entities['99'] = bot._zombie;
    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'arona', offlineMode: true, viewDistance: 24 },
      async () => bot,
    );
    await conn.connect();
    const tmpRoot = mkdtempSync(join(tmpdir(), 'mc16-reflex-log-'));
    const obsLogs = [];
    const actLogs = [];
    const scriptRunner = new WorkerScriptRunner();
    const scriptStore = new BehaviorScriptStore({
      dataDir: tmpRoot,
      builtins: loadBuiltinBehaviors(),
      validator: scriptRunner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const rt = new CharacterRuntime({
      entityId: 'ent_ux_rlog',
      username: 'arona',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_ux_rlog'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner,
      scriptStore,
      defaultViewDistance: 24,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      onObservation: (o) => obsLogs.push(o),
      onActionRecord: (a) => actLogs.push(a),
      now: () => Date.now(),
    });
    try {
      bot.health = 18;
      bot.emit('entityHurt', { id: 1 }, bot._zombie);
      await waitFor(() => actLogs.some((a) => a.kind === 'safety'));
      for (const a of actLogs) {
        assert.ok(
          !a.summary.includes('retreat-step') &&
            !a.summary.includes('hostileMob') &&
            !a.summary.includes('guard-hold'),
          `ActionLog 摘要不应泄漏内部英文枚举: ${a.summary}`,
        );
      }
      const reflexObs = obsLogs.find((o) => o.kind === 'reflex');
      assert.ok(reflexObs && !reflexObs.content.includes('hostileMob'));
    } finally {
      await rt.dispose();
      await conn.disconnect();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('9. 饥饿档位恢复重报、得食即重置与玩家拒食抑制', async () => {
    let fakeNow = 100_000;
    let items = [];
    const bot = {
      food: 8,
      heldItem: null,
      inventory: { items: () => items },
      itemByName: (name) => items.find((i) => i.name === name) ?? null,
    };
    const sup = new McSupervisor({
      noSafeFoodCooldownMs: 240_000,
      now: () => fakeNow,
    });

    // food=8 边沿触发 hungry
    const rH = sup.evaluateHungerAlert(bot);
    assert.equal(rH.action, 'no_safe_food');
    assert.equal(rH.tier, 'hungry');

    // 升至 starving(2) -> 回落到 hungry(7)（冷却内静默但档位回降）-> 再跌回 cannot_sprint(5) 应立即触发
    fakeNow += 10_000;
    bot.food = 2;
    assert.equal(sup.evaluateHungerAlert(bot).tier, 'starving');
    fakeNow += 10_000;
    bot.food = 7;
    assert.equal(sup.evaluateHungerAlert(bot).action, 'none');
    fakeNow += 10_000;
    bot.food = 5;
    const rRewarn = sup.evaluateHungerAlert(bot);
    assert.equal(rRewarn.action, 'no_safe_food');
    assert.equal(rRewarn.tier, 'cannot_sprint');

    // 冷却期获得安全食物应立即清理缺粮报警与拒食状态；随后食物再次清空、food=8 立即重触发
    sup.markPlayerHasNoFood('Steve', fakeNow);
    assert.equal(sup.isPlayerFoodRefusalActive(fakeNow), true);
    items = [{ name: 'bread', count: 1 }];
    bot.food = 9;
    fakeNow += 1_000;
    assert.equal(sup.evaluateHungerAlert(bot).action, 'none');
    assert.equal(sup.isPlayerFoodRefusalActive(fakeNow), false);
    items = [];
    bot.food = 8;
    fakeNow += 1_000;
    assert.equal(sup.evaluateHungerAlert(bot).tier, 'hungry');

    // CharacterRuntime: 玩家聊天「我也没有食物」后抑制 hungry/cannot_sprint 唤醒但保留 ActionLog，starving 仍急报并禁止再问队友
    const fakeBot = createFakeBot('arona', new Vec3(0, 64, 0));
    fakeBot.food = 8;
    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'arona', offlineMode: true, viewDistance: 24 },
      async () => fakeBot,
    );
    await conn.connect();
    const tmpRoot = mkdtempSync(join(tmpdir(), 'mc16-refusal-'));
    const obsList = [];
    const actLogs = [];
    let rtNow = 10_000;
    const scriptRunner = new WorkerScriptRunner();
    const scriptStore = new BehaviorScriptStore({
      dataDir: tmpRoot,
      builtins: loadBuiltinBehaviors(),
      validator: scriptRunner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const rt = new CharacterRuntime({
      entityId: 'ent_ux_refusal',
      username: 'arona',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_ux_refusal'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner,
      scriptStore,
      defaultViewDistance: 24,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      defaultMode: null,
      noSafeFoodCooldownMs: 240_000,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 250,
      onObservation: (o) => obsList.push(o),
      onActionRecord: (a) => actLogs.push(a),
      now: () => rtNow,
    });
    try {
      fakeBot.emit('chat', 'Steve', '我也没有食物');
      await rt.pollPerceptionNow();
      assert.equal(
        obsList.filter((o) => o.meta?.category === 'needs-food').length,
        0,
        '玩家明确表示没有食物后，hungry 档不应再唤醒模型乞食',
      );
      assert.ok(
        actLogs.some((a) => a.collapseKey === 'mc:safety:no-food'),
        '抑制唤醒期间仍应写入静默 ActionLog',
      );

      rtNow += 10_000;
      fakeBot.food = 6;
      await rt.pollPerceptionNow();
      assert.equal(
        obsList.filter((o) => o.meta?.category === 'needs-food').length,
        0,
        '玩家表示没有食物后，cannot_sprint 档同样不得反复唤醒开口要吃的',
      );

      rtNow += 10_000;
      fakeBot.food = 2;
      await rt.pollPerceptionNow();
      const starvingObs = obsList.filter((o) => o.meta?.category === 'needs-food');
      assert.equal(starvingObs.length, 1, 'starving(<=2) 生存危急档应发出紧急提醒');
      assert.ok(
        starvingObs[0].content.includes('饱食度极低') &&
          starvingObs[0].content.includes('队友此前表示暂无食物') &&
          !starvingObs[0].content.includes('绝对不要'),
        `starving 提醒应只客观呈现事实与队友无余粮状态，不含指令说教: ${starvingObs[0].content}`,
      );
    } finally {
      await rt.dispose();
      await conn.disconnect();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('10. R2 专项回归：真实 navigateTo 超时/空白串/越界中心兜底、危险反射与模式恢复日志、负例聊天防误伤', async () => {
    // (a1) 真实 navigateTo（pathfinder winner='timeout' 与直线回退超时）均返回 pathTimeout: true
    const botPfTimeout = createFakeBot('arona', new Vec3(0, 64, 0));
    botPfTimeout.setControlState = () => {};
    botPfTimeout.clearControlStates = () => {};
    botPfTimeout.pathfinder = {
      setGoal() {},
      stop() {},
      goto() {
        return new Promise(() => {});
      },
    };
    const pfRes = await navigateTo(botPfTimeout)(
      { position: { x: 80, y: 64, z: 0 }, tolerance: 1.5, timeoutMs: 80 },
      { checkAlive: () => ({ ok: true }), remainingMs: 80 },
    );
    assert.equal(pfRes.outcome, 'failure');
    assert.ok(String(pfRes.reason).startsWith('超时未到达：'));
    assert.equal(pfRes.output?.pathTimeout, true, `pathfinder 超时须设 output.pathTimeout=true: ${JSON.stringify(pfRes)}`);

    const botLinearTimeout = createFakeBot('arona', new Vec3(0, 64, 0));
    botLinearTimeout.setControlState = () => {};
    botLinearTimeout.clearControlStates = () => {};
    const linRes = await navigateTo(botLinearTimeout)(
      { position: { x: 80, y: 64, z: 0 }, tolerance: 1.5, timeoutMs: 80 },
      { checkAlive: () => ({ ok: true }), remainingMs: 80 },
    );
    assert.equal(linRes.outcome, 'failure');
    assert.ok(String(linRes.reason).startsWith('超时未到达：'));
    assert.equal(linRes.output?.pathTimeout, true, `直线回退超时须设 output.pathTimeout=true: ${JSON.stringify(linRes)}`);

    // (a2) 真实 navigateTo「超时未到达：...」+ output.pathTimeout=true 送入 Real Worker goto_position 触发 18 格缩跳 + 横向偏移
    const runner = new WorkerScriptRunner();
    const gotoCode = loadBuiltinBehaviorCode('goto_position');
    let workerPos = { x: 0, y: 64, z: 0 };
    const timeoutHops = [];
    const rRealTimerHop = await runner.start(
      gotoCode,
      { x: 100, y: 64, z: 0, distance: 2, timeoutMs: 12_000 },
      {
        checkAllowed: () => ({ ok: true }),
        sense: {
          observe: async () => ({ entities: [] }),
          findPlayer: async () => ({ found: false }),
          findEntity: async () => ({ found: false }),
          findBlock: async () => ({ found: false }),
          findSafeSpot: async () => ({ found: false }),
          inventory: async () => ({ readable: true, emptySlots: 36, totalSlots: 36, items: [], tools: [] }),
          findUtilityBlock: async () => ({ found: false }),
          vitals: async () => ({ health: 20, food: 20, position: { ...workerPos } }),
        },
        actions: {
          moveNear: async (args) => {
            timeoutHops.push(args.position);
            if (timeoutHops.length <= 2) {
              const tRes = await navigateTo(botLinearTimeout)(
                { position: args.position, tolerance: args.distance ?? 2, timeoutMs: 70 },
                { checkAlive: () => ({ ok: true }), remainingMs: 70 },
              );
              return {
                ok: false,
                outcome: tRes.outcome,
                reason: tRes.reason,
                output: tRes.output,
              };
            }
            workerPos = { ...args.position };
            return { ok: true, outcome: 'success', position: { ...workerPos } };
          },
          follow: async () => ({ ok: true }),
          lookAt: async () => ({ ok: true }),
          stepBack: async () => ({ ok: true }),
          dig: async () => ({ ok: false }),
          place: async () => ({ ok: false }),
          equip: async () => ({ ok: false }),
          stopMove: async () => ({ ok: true }),
          escapePit: async () => ({ ok: false, outcome: 'failure', reason: 'not_needed' }),
          activateBlock: async () => ({ ok: false }),
        },
      },
    ).done;
    assert.equal(rRealTimerHop.output?.ok, true, `真实 navigateTo 超时回退后应能继续到达: ${JSON.stringify(rRealTimerHop.output)}`);
    assert.ok(timeoutHops.some((h) => Math.round(h.x) === 18 && Math.round(h.z) === 0), '超时后第 2 跳应缩跳至 18 格');
    assert.ok(timeoutHops.some((h) => Math.round(h.z) === 6), '再超时第 3 跳应尝试 +6 横向偏移');

    // (a3) clampFinite 对空白字符串退回默认值，不强转为 0
    let blankPos = { x: 0, y: 64, z: 0 };
    const rBlank = await runGotoPositionDirect(
      {
        aborted: false,
        log: () => {},
        sleep: async () => true,
        sense: { vitals: async () => ({ health: 20, food: 20, position: { ...blankPos } }) },
        actions: {
          moveNear: async (args) => {
            assert.equal(args.distance, 2, '空白 distance 字符串必须退回默认 2 而非 0');
            assert.ok(args.timeoutMs >= 400, '空白 timeoutMs 字符串不得退回 0 导致立刻失败');
            blankPos = { ...args.position };
            return { ok: true, outcome: 'success' };
          },
          stopMove: async () => ({ ok: true }),
        },
      },
      { x: 6, y: 64, z: 0, distance: '   ', timeoutMs: '' },
    );
    assert.equal(rBlank?.ok, true);

    // (a4) 最末横向偏移命中 out_of_autonomy_radius 时回退中心路点并允许门/脱坑恢复一次成功过门
    let centerDoorPos = { x: 0, y: 64, z: 0 };
    let centerDoorOpen = false;
    const centerFallbackHops = [];
    const rCenterDoor = await runner.start(
      gotoCode,
      { x: 60, y: 64, z: 0, timeoutMs: 12_000 },
      {
        checkAllowed: () => ({ ok: true }),
        sense: {
          observe: async () => ({ entities: [] }),
          findPlayer: async () => ({ found: false }),
          findEntity: async () => ({ found: false }),
          findBlock: async () => ({ found: false }),
          findSafeSpot: async () => ({ found: false }),
          inventory: async () => ({ readable: true, emptySlots: 36, totalSlots: 36, items: [], tools: [] }),
          findUtilityBlock: async (args) => {
            if (args.kind === 'door' && args.onlyInteractable === true && !centerDoorOpen) {
              return {
                found: true,
                kind: 'door',
                name: 'oak_door',
                position: { x: 3, y: 64, z: 0 },
                distance: 2.0,
                open: false,
                interactable: true,
              };
            }
            return { found: false };
          },
          vitals: async () => ({ health: 20, food: 20, position: { ...centerDoorPos } }),
        },
        actions: {
          moveNear: async (args) => {
            centerFallbackHops.push({ x: args.position.x, z: args.position.z });
            if (centerDoorPos.x === 0 && Math.abs(args.position.z) < 0.1 && !centerDoorOpen) {
              return { ok: false, outcome: 'failure', reason: 'no_path' };
            }
            if (centerDoorPos.x === 0 && Math.abs(args.position.z) > 0.5) {
              return { ok: false, outcome: 'failure', reason: 'out_of_autonomy_radius' };
            }
            centerDoorPos = { ...args.position };
            return { ok: true, outcome: 'success' };
          },
          activateBlock: async () => {
            centerDoorOpen = true;
            return { ok: true, outcome: 'success', open: true, changed: true };
          },
          escapePit: async () => ({ ok: false, outcome: 'failure', reason: 'not_needed' }),
          stopMove: async () => ({ ok: true }),
        },
      },
    ).done;
    assert.equal(rCenterDoor.output?.ok, true, `侧偏全部出界后回退中心开门应通过: ${JSON.stringify(rCenterDoor.output)}`);
    assert.equal(rCenterDoor.output?.doorsOpened, 1);

    // (a5) CharacterRuntime + real navigateByPathfinder(Timeout) 触发 18 格缩跳 + +6 横向偏移
    const pfTimeoutBot = createFakeBot('arona', new Vec3(0, 64, 0));
    pfTimeoutBot.canDigBlock = () => true;
    pfTimeoutBot.lookAt = async () => {};
    pfTimeoutBot.clearControlStates = () => {};
    pfTimeoutBot.setControlState = () => {};
    const rtPfGoals = [];
    pfTimeoutBot.pathfinder = {
      setGoal() {},
      stop() {},
      async goto(goal) {
        rtPfGoals.push({ x: goal.x, y: goal.y, z: goal.z });
        if (rtPfGoals.length <= 2) {
          throw Object.assign(new Error('Took too long'), { name: 'Timeout' });
        }
        pfTimeoutBot.entity.position = new Vec3(goal.x, goal.y, goal.z);
      },
    };
    const connPf = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'arona', offlineMode: true, viewDistance: 24 },
      async () => pfTimeoutBot,
    );
    await connPf.connect();
    const tmpPf = mkdtempSync(join(tmpdir(), 'mc16-r2-pf-'));
    const rtPf = new CharacterRuntime({
      entityId: 'ent_ux_r2pf',
      username: 'arona',
      connection: connPf,
      cerebellumBackend: null, // pfTimeoutBot pathfinder Timeout 回退链路测试
      haltBarrier: new PerEntityHaltBarrier('ent_ux_r2pf'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: new BehaviorScriptStore({
        dataDir: tmpPf,
        builtins: loadBuiltinBehaviors(),
        validator: runner,
        apiReference: BEHAVIOR_API_REFERENCE,
      }),
      defaultViewDistance: 24,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 12_000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 250,
      now: () => Date.now(),
    });
    try {
      const rRtPf = await rtPf.runBehavior('goto_position', { x: 80, y: 64, z: 0, timeoutMs: 12_000 });
      assert.equal(rRtPf.ok, true);
      await waitFor(() => rtPf.getStatus().recentOutcomes.some((o) => o.runId === rRtPf.runId));
      const pfOutcome = rtPf.getStatus().recentOutcomes.find((o) => o.runId === rRtPf.runId);
      assert.equal(pfOutcome?.output?.ok, true, `CharacterRuntime pathfinder Timeout 回退应到达: ${JSON.stringify(pfOutcome)}`);
      assert.ok(rtPfGoals.some((g) => Math.round(g.x) === 18 && Math.round(g.z) === 0));
      assert.ok(rtPfGoals.some((g) => Math.round(g.z) === 6));
    } finally {
      await rtPf.dispose();
      await connPf.disconnect();
      rmSync(tmpPf, { recursive: true, force: true });
    }

    // (b) 危险反射 on-lava-fire (escape-lava-fire) ActionLog 本地化且不含「动作遇阻未能完成」
    const lavaBot = createFakeBot('arona_lava', new Vec3(0, 64, 0));
    lavaBot.clearControlStates = () => {};
    lavaBot.setControlState = (ctrl, on) => {
      if (ctrl === 'forward' && on) {
        lavaBot.entity.position = new Vec3(2, 64, 0);
      }
    };
    lavaBot.look = async () => {};
    lavaBot.pathfinder = { setGoal() {}, stop() {} };
    lavaBot.blockAt = (v) => {
      const x = Math.floor(v.x);
      const y = Math.floor(v.y);
      const z = Math.floor(v.z);
      if (x === 0 && y === 64 && z === 0) {
        return { name: 'lava', diggable: false, boundingBox: 'empty', position: new Vec3(x, y, z) };
      }
      if (y === 63) {
        return { name: 'stone', diggable: true, boundingBox: 'block', position: new Vec3(x, y, z) };
      }
      return { name: 'air', diggable: false, boundingBox: 'empty', position: new Vec3(x, y, z) };
    };
    const connLava = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'arona_lava', offlineMode: true, viewDistance: 24 },
      async () => lavaBot,
    );
    await connLava.connect();
    const tmpLava = mkdtempSync(join(tmpdir(), 'mc16-r2-lava-'));
    const lavaLogs = [];
    const rtLava = new CharacterRuntime({
      entityId: 'ent_ux_r2lava',
      username: 'arona_lava',
      connection: connLava,
      haltBarrier: new PerEntityHaltBarrier('ent_ux_r2lava'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: new BehaviorScriptStore({
        dataDir: tmpLava,
        builtins: loadBuiltinBehaviors(),
        validator: runner,
        apiReference: BEHAVIOR_API_REFERENCE,
      }),
      defaultViewDistance: 24,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      onActionRecord: (a) => lavaLogs.push(a),
      now: () => Date.now(),
    });
    try {
      await rtLava.pumpReflexNow();
      await waitFor(() => lavaLogs.some((l) => l.activityName === 'on-lava-fire'));
      const lavaEntry = lavaLogs.find((l) => l.activityName === 'on-lava-fire');
      assert.ok(
        lavaEntry &&
          lavaEntry.summary.includes('避火脱险') &&
          !lavaEntry.summary.includes('动作遇阻未能完成') &&
          !lavaEntry.summary.includes('escape-lava-fire'),
        `危险反射 ActionLog 必须准确本地化: ${JSON.stringify(lavaEntry)}`,
      );
    } finally {
      await rtLava.dispose();
      await connLava.disconnect();
      rmSync(tmpLava, { recursive: true, force: true });
    }

    // (c) accompany 模式受击反射后恢复，ActionLog 应记录「恢复伴随跟随（避险反射结束）」而不含「动作遇阻未能完成」
    // (d) 聊天负例「我有没有面包」「找到钻石再说」（无近期饥饿警报时）不得误抑制 needs-food
    const resBot = createFakeBot('arona_res', new Vec3(0, 64, 0));
    resBot.food = 8;
    resBot.clearControlStates = () => {};
    resBot.setControlState = () => {};
    resBot.look = async () => {};
    resBot.lookAt = async () => {};
    resBot.pathfinder = { setGoal() {}, stop() {} };
    resBot._zombie = { id: 98, type: 'mob', name: 'zombie', displayName: 'Zombie', position: new Vec3(2, 64, 0) };
    resBot.entities['98'] = resBot._zombie;
    const connRes = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'arona_res', offlineMode: true, viewDistance: 24 },
      async () => resBot,
    );
    await connRes.connect();
    const tmpRes = mkdtempSync(join(tmpdir(), 'mc16-r2-res-'));
    const resLogs = [];
    const resObs = [];
    let resNow = 50_000;
    const rtRes = new CharacterRuntime({
      entityId: 'ent_ux_r2res',
      username: 'arona_res',
      connection: connRes,
      haltBarrier: new PerEntityHaltBarrier('ent_ux_r2res'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner: runner,
      scriptStore: new BehaviorScriptStore({
        dataDir: tmpRes,
        builtins: loadBuiltinBehaviors(),
        validator: runner,
        apiReference: BEHAVIOR_API_REFERENCE,
      }),
      defaultViewDistance: 24,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      noSafeFoodCooldownMs: 1_000,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 10,
      onObservation: (o) => resObs.push(o),
      onActionRecord: (a) => resLogs.push(a),
      now: () => resNow,
    });
    try {
      await rtRes.replaceBehavior(
        'idle_res_probe',
        `export const meta = { name: 'idle_res_probe', description: 'idle res probe', params: {} };
         export async function run(api) {
           while (!api.aborted) { await api.actions.wait({ ms: 40 }); }
           return { ok: true };
         }`,
      );
      await rtRes.setIdle('idle_res_probe');
      rtRes.startLoops();
      await waitFor(() => rtRes.getStatus().activeBehavior?.behaviorName === 'idle_res_probe');

      // 先测试负例聊天防误伤：肯定疑问与无关延后承诺（此时未曾触发过 needs-food）
      resBot.emit('chat', 'Steve', '我有没有面包');
      resBot.emit('chat', 'Steve', '找到钻石再说');
      await rtRes.pollPerceptionNow();
      assert.equal(
        resObs.filter((o) => o.meta?.category === 'needs-food').length,
        1,
        `「我有没有面包」「找到钻石再说」不应误抑制 needs-food: ${JSON.stringify(resObs)}`,
      );

      // 有近期 needs-food 后，明确延后给食「找到面包再给你」才触发抑制
      resBot.emit('chat', 'Steve', '找到面包再给你');
      resNow += 5_000;
      resBot.food = 6;
      await rtRes.pollPerceptionNow();
      assert.equal(
        resObs.filter((o) => o.meta?.category === 'needs-food').length,
        1,
        '有近期饥饿提醒后「找到面包再给你」应抑制 cannot_sprint 重复提醒',
      );

      // 受击触发反射抢占 idleSlot 并回空闲重挂，检查不产生「动作遇阻未能完成」误报
      const logsBeforeHurt = resLogs.length;
      resBot.health = 18;
      resBot.emit('entityHurt', { id: 1 }, resBot._zombie);
      await waitFor(() => resLogs.slice(logsBeforeHurt).some((l) => l.activityName === 'on-damaged'));
      await waitFor(() => rtRes.getStatus().activeBehavior?.behaviorName === 'idle_res_probe', 3000);
      assert.equal(
        resLogs.slice(logsBeforeHurt).some((l) => l.summary?.includes('动作遇阻未能完成')),
        false,
        `反射抢占后 ActionLog 不得包含误报「动作遇阻未能完成」: ${JSON.stringify(resLogs.slice(logsBeforeHurt))}`,
      );
    } finally {
      await rtRes.dispose();
      await connRes.disconnect();
      rmSync(tmpRes, { recursive: true, force: true });
    }
  });

  await test('Wave 4 UX：背包状态槽杂项不吞尾、空槽尾标注保底截断、proprioception 满包提示与 handleInventoryTool 过滤', async () => {
    const richSlot = formatMcInventorySlotText({
      totalSlots: 36,
      emptySlots: 2,
      usedSlots: 34,
      items: [
        { name: 'iron_ingot', count: 12 },
        { name: 'bread', count: 6 },
        { name: 'arrow', count: 48 },
        { name: 'golden_apple', count: 3 },
        { name: 'saddle', count: 1 },
        { name: 'emerald', count: 19 },
        { name: 'lapis_lazuli', count: 22 },
        { name: 'ender_pearl', count: 4 },
        { name: 'gunpowder', count: 11 },
        { name: 'string', count: 16 },
        { name: 'feather', count: 9 },
        { name: 'redstone', count: 30 },
        { name: 'glowstone_dust', count: 14 },
        { name: 'obsidian', count: 8 },
      ],
      tools: [],
      keyMaterials: {
        logs: 0,
        planks: 0,
        sticks: 0,
        cobblestone: 0,
        ironIngots: 12,
        diamonds: 0,
        coal: 0,
        safeFoodCount: 6,
        craftingTables: 0,
      },
      heldItemName: null,
    });
    assert.ok([...richSlot].length <= 200, `字符超限: ${[...richSlot].length}`);
    assert.ok(Buffer.byteLength(richSlot, 'utf8') <= 280, `字节超限: ${Buffer.byteLength(richSlot, 'utf8')}`);
    assert.ok(richSlot.endsWith('空槽2/36'), `截断必须保留末尾 空槽2/36: ${richSlot}`);
    assert.ok(richSlot.includes('箭×48'), `有主要材料时杂项物品不得被 else if 吞掉: ${richSlot}`);

    const fullBot = createFakeBot('arona', new Vec3(0, 64, 0));
    fullBot._items = Array.from({ length: 36 }, (_, idx) => ({
      name: idx === 0 ? 'diamond_sword' : 'cobblestone',
      count: idx === 0 ? 1 : 64,
      slot: 9 + idx,
      enchants: idx === 0 ? { enchantments: [{ id: 'sharpness', lvl: 5 }] } : undefined,
    }));
    const fullProp = sampleProprioception(fullBot, {
      health: 20,
      food: 20,
      oxygen: 20,
      airborne: false,
      position: { x: 0, y: 64, z: 0 },
    }, { timeOfDay: 1000 });
    assert.equal(fullProp.inventoryFull, true);
    const fullLine = formatProprioceptionViewLine(fullProp);
    assert.ok(fullLine.includes('背包已满'), `满包时本体感知应包含背包已满信号: ${fullLine}`);
  });

  await test('12. 多人公屏对话对象判断提示词、同世界伙伴清单与同伴发言/视线标注', async () => {
    const idx = MC_PLAYBOOK_PROVIDER.getIndex('ent_multi');
    assert.ok(
      idx.guardrails.some((g) => g.includes('判断是否对你说') && g.includes('stay_silent')),
      'MC_PLAYBOOK_GUARDRAILS 应提示公屏先判断是否对己说话并允许 stay_silent',
    );
    const helpSec = MC_PLAYBOOK_PROVIDER.getSection('ent_multi', 'help_etiquette');
    assert.ok(
      helpSec !== null &&
        helpSec.content.includes('是不是对你说的') &&
        helpSec.content.includes('插嘴') &&
        helpSec.content.includes('不做任何回应'),
      'help_etiquette 应包含先判断对象、再判断插嘴、允许不做回应规则',
    );

    const bot = createFakeBot('DeepSeekChan', new Vec3(0, 64, 0));
    const userEnt = {
      id: 101,
      type: 'player',
      username: 'Iriska',
      position: new Vec3(0, 64, 4),
      yaw: 0, // looking -Z toward (0,64,0) where DeepSeekChan stands
      headYaw: 0,
      pitch: 0,
    };
    const peerEnt = {
      id: 102,
      type: 'player',
      username: 'Jiminai',
      position: new Vec3(3, 64, 4),
      yaw: 0,
      headYaw: 0,
      pitch: 0,
    };
    bot.entity.id = 100;
    bot.entity.username = 'DeepSeekChan';
    bot.entity.type = 'player';
    bot.entities = { 100: bot.entity, 101: userEnt, 102: peerEnt };
    bot.players = {
      DeepSeekChan: { username: 'DeepSeekChan', entity: bot.entity },
      Iriska: { username: 'Iriska', entity: userEnt },
      Jiminai: { username: 'Jiminai', entity: peerEnt },
    };

    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'DeepSeekChan', offlineMode: true, viewDistance: 24 },
      async () => bot,
    );
    await conn.connect();
    const tmpRoot = mkdtempSync(join(tmpdir(), 'mc16-multi-chat-'));
    const observations = [];
    const scriptRunner = new WorkerScriptRunner();
    const scriptStore = new BehaviorScriptStore({
      dataDir: tmpRoot,
      builtins: loadBuiltinBehaviors(),
      validator: scriptRunner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const rt = new CharacterRuntime({
      entityId: 'ent_ds',
      username: 'DeepSeekChan',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_ds'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner,
      scriptStore,
      defaultViewDistance: 24,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 5000,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 250,
      isUserAccount: (speaker) => speaker === 'Iriska',
      getWorldCompanions: () => [
        { entityId: 'ent_jm', username: 'Jiminai', displayName: '吉米奈' },
      ],
      onObservation: (o) => observations.push(o),
      now: () => Date.now(),
    });
    try {
      const sayTool = createMcTools(rt).find((t) => t.name === 'mc_say');
      assert.ok(sayTool !== undefined && sayTool.description.includes('stay_silent'));

      const view = await rt.renderWorldView();
      assert.ok(
        view !== null && view.includes('- 同世界在线伙伴：吉米奈（游戏名 Jiminai）'),
        `mc-world-view 应列出同世界在线伙伴: ${view}`,
      );

      // 1) 同伴 Jiminai 在公屏说话应标明「同伴·吉米奈」与 meta.isCompanion
      bot.emit('chat', 'Jiminai', '好的主人，我马上去砍树');
      const peerObs = observations.find((o) => o.kind === 'chat' && o.sourceActorId === 'Jiminai');
      assert.ok(peerObs !== undefined, '应收到同伴公屏聊天观察');
      assert.ok(
        peerObs.content.includes('Jiminai（同伴·吉米奈） 说：好的主人，我马上去砍树'),
        `同伴发言应标注同伴身份，实际: ${peerObs.content}`,
      );
      assert.equal(peerObs.meta.isCompanion, true);
      assert.equal(peerObs.meta.companionDisplayName, '吉米奈');

      // 2) 用户普通聊天不再自动附带视线噪音
      bot.emit('chat', 'Iriska', '过来帮我拿一下稿子');
      const selfChatObs = observations.filter((o) => o.kind === 'chat' && o.sourceActorId === 'Iriska').at(-1);
      assert.ok(selfChatObs !== undefined);
      assert.equal(
        selfChatObs.content.includes('视线看向') || selfChatObs.content.includes('正看向'),
        false,
        `普通聊天不应自动附带视线提示，实际: ${selfChatObs.content}`,
      );
      assert.equal(selfChatObs.meta.playerGaze, undefined);

      // 3) 同伴连续下蹲及周期采样注视均不触发 nonverbal_crouch / nonverbal_gaze 唤醒
      const obsBeforePeerPoll = observations.length;
      for (const sneakVal of [true, false, true, false, true]) {
        peerEnt.sneaking = sneakVal;
        bot.emit(sneakVal ? 'entityCrouch' : 'entityUncrouch', peerEnt);
        await rt.pollPerceptionNow();
      }
      peerEnt.sneaking = false;
      const peerNonVerbal = observations
        .slice(obsBeforePeerPoll)
        .filter((o) => o.meta?.kind === 'nonverbal_gaze' || o.meta?.kind === 'nonverbal_crouch');
      assert.equal(peerNonVerbal.length, 0, '同世界同伴施工下蹲或注视不得触发非语言互动唤醒');

      // 4) 按需调用 mc_observe({ scope: 'player_gaze' })（省略 playerName 自动查绑定主人 Iriska）：
      //    4a) 主人正看向自己 -> targetRelation: 'self', text 含「正看向你」
      const observeTool = createMcTools(rt).find((t) => t.name === 'mc_observe');
      assert.ok(observeTool !== undefined);
      const selfGaze = await observeTool.execute({ scope: 'player_gaze' }, {});
      assert.equal(selfGaze.ok, true);
      assert.equal(selfGaze.playerName, 'Iriska');
      assert.equal(selfGaze.kind, 'entity');
      assert.equal(selfGaze.targetRelation, 'self');
      assert.ok(
        String(selfGaze.text).includes('正看向你'),
        `按需查询主人看向自己时应标注正看向你，实际: ${selfGaze.text}`,
      );

      //    4b) 主人转向正看向同伴 Jiminai -> targetRelation: 'companion', text 含「正看向同伴「吉米奈（游戏名 Jiminai）」」
      userEnt.yaw = -Math.PI / 2; // +X direction toward Jiminai at (3,64,4)
      userEnt.headYaw = -Math.PI / 2;
      const peerGaze = await observeTool.execute({ scope: 'player_gaze' }, {});
      assert.equal(peerGaze.ok, true);
      assert.equal(peerGaze.playerName, 'Iriska');
      assert.equal(peerGaze.kind, 'entity');
      assert.equal(peerGaze.targetRelation, 'companion');
      assert.ok(
        String(peerGaze.text).includes('正看向同伴「吉米奈（游戏名 Jiminai）」'),
        `按需查询主人看向同伴时应标注正看向同伴，实际: ${peerGaze.text}`,
      );
    } finally {
      await rt.dispose();
      await conn.disconnect();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  console.log(`\nMC16 总结：通过 ${passed} / ${passed + failed}`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

await main();
