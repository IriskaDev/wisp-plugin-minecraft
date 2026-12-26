/**
 * P0-1 离线全链路回归测试套件（不依赖外部 MC 服务器）：
 *   1. MC 1.21.1 掉落物感知（classifyMcEntity / observe metadata[8] 安全守卫与异常隔离 / 叙事摘要）；
 *   2. 完整背包感知（summarizeInventory / 1.21.1 { enchantments } 识别 / 200 字以内 self.inventory 状态槽）；
 *   3. 熟练玩家工具策略与选择（木镐起步 -> 石三件 -> 铁镐优先 / 节俭用石镐 / 铁钻附魔 <=3 耐久保护 / 禁耗钻金合金与锄 / 缺阶门控）；
 *   4. craft 原语（2x2 / 3x3 工作台 / 1.21.1 竹子vs木板优选 / craftTimes 计算 / 2 轮木料展开 / 距台超限与关窗清理）；
 *   5. eatFood（吃后恢复原有手持工具 / 拒吃腐肉 / 饱食满拒吃普通食物）与 McSupervisor.evaluateHungerAlert；
 *   6. pumpReflex hostileNearbyRadius（默认 8 格过滤远怪，保留远距攻击者 damaged 方向解析）；
 *   7. Real Worker 沙箱端到端执行 5 个新内置任务（place_utility / equip_item / craft_item / ensure_tools / collect_drops）+ 升级版 gather；
 *   8. CharacterRuntime 集成验证（self.inventory 状态槽 / renderWorldView / actions.dig 自动选镐与门控 / findUtilityBlock / Playbook 预算）。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Vec3 } from 'vec3';
import { PLAY_PLAYBOOK_INDEX_MAX_CHARS } from '@wisp/play-api';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const distDir = join(rootDir, 'dist');
const importDist = (rel) => import(pathToFileURL(join(distDir, rel)).href);

const { McConnection, classifyMcEntity } = await importDist('connection/bot-session.js');
const { describeObservation, formatEnchantmentCn, formatMcInventorySlotText, McNarrativeTracker } = await importDist('perception/narrative.js');
const {
  summarizeInventory,
  extractItemEnchantments,
  hasItemEnchantments,
  isProtectedLowDurabilityTool,
  classifyNaturalResourceBlock,
  selectBestToolForBlock,
  planToolUpgrade,
} = await importDist('primitives/tool-strategy.js');
const { craftItem } = await importDist('primitives/craft.js');
const { eatFood, placeBlock } = await importDist('primitives/world.js');
const { DEFAULT_HOSTILE_NEARBY_RADIUS } = await importDist('index.js');
const { McSupervisor } = await importDist('runtime/supervisor.js');
const { McReflexChannels } = await importDist('reflex/channels.js');
const { ReflexEngine } = await importDist('reflex/engine.js');
const { pumpReflex } = await importDist('reflex/pump.js');
const { PerEntityHaltBarrier } = await importDist('runtime/halt-barrier.js');
const { CharacterRuntime } = await importDist('runtime/character-runtime.js');
const { BehaviorScriptStore, WorkerScriptRunner } = await importDist('sandbox/index.js');
const { loadBuiltinBehaviors, BUILTIN_BEHAVIOR_NAMES, BEHAVIOR_API_REFERENCE } = await importDist('builtin-behaviors/index.js');
const { MC_PLAYBOOK_PROVIDER } = await importDist('playbook.js');

let checks = 0;
let failures = 0;

process.on('unhandledRejection', (err) => {
  failures += 1;
  console.error('  UNHANDLED REJECTION:', err instanceof Error ? err.stack ?? err.message : String(err));
});

async function test(name, fn) {
  checks += 1;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`  FAIL ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

console.log('=== P0-1 工具进化、合成进食、背包掉落物感知与采集升级测试 ===');

// ---- 1. 掉落物感知与 1.21.1 metadata[8] 安全防护 ----
await test('1. classifyMcEntity 与 McConnection.observe：1.21.1 掉落物解析、metadata[8] 空安全与叙事渲染', async () => {
  assert.equal(classifyMcEntity({ type: 'other', name: 'item' }), 'item');
  assert.equal(classifyMcEntity({ type: 'object', name: 'item_stack' }), 'item');

  let throwDecoderCalled = false;
  const bot = new EventEmitter();
  bot.entity = { id: 1, position: new Vec3(0, 64, 0), yaw: 0, pitch: 0 };
  bot.health = 20;
  bot.food = 20;
  bot.physics = { gravity: 0.08 };
  bot.players = {};
  bot.entities = {
    '1': { id: 1, type: 'player', name: 'arona', position: new Vec3(0, 64, 0) },
    // metadata[8] 为 null 且解码器若被误调会抛 TypeError -> observe 不得崩溃
    '101': {
      id: 101,
      type: 'other',
      name: 'item',
      position: new Vec3(2, 64, 0),
      metadata: [0, 0, null, false, false, false, 0, 0, null],
      getDroppedItem() {
        throwDecoderCalled = true;
        throw new TypeError('missing metadata[8]');
      },
    },
    // metadata[8] 非空，正常解码出 raw_iron x 3
    '102': {
      id: 102,
      type: 'other',
      name: 'item',
      position: new Vec3(3, 64, 0),
      metadata: [0, 0, null, false, false, false, 0, 0, { itemCount: 3 }],
      getDroppedItem() {
        return { name: 'raw_iron', count: 3 };
      },
    },
    // 测试替身直接挂 itemName/itemCount
    '103': {
      id: 103,
      type: 'other',
      name: 'item',
      position: new Vec3(4, 64, 1),
      itemName: 'oak_log',
      itemCount: 2,
    },
  };
  bot.quit = () => {};
  bot.once = (ev, cb) => {
    EventEmitter.prototype.once.call(bot, ev, cb);
    if (ev === 'spawn') queueMicrotask(() => cb());
  };

  const conn = new McConnection(
    { host: '127.0.0.1', port: 25565, username: 'arona', offlineMode: true, viewDistance: 24 },
    async () => bot,
  );
  await conn.connect();
  const obs = await conn.observe();
  assert.equal(throwDecoderCalled, false, 'metadata[8] 为空时绝不应调用 getDroppedItem()');

  const d102 = obs.find((e) => e.handle === '102');
  const d103 = obs.find((e) => e.handle === '103');
  assert.ok(d102 && d102.category === 'item');
  assert.equal(d102.itemName, 'raw_iron');
  assert.equal(d102.itemCount, 3);
  assert.ok(d103 && d103.category === 'item');
  assert.equal(d103.itemName, 'oak_log');
  assert.equal(d103.itemCount, 2);

  const summary = describeObservation(obs);
  assert.ok(summary.includes('粗铁') && !summary.includes('raw_iron'), `观察文本应包含本地化掉落物 粗铁 且不含 raw_iron，实际：${summary}`);
  assert.ok(summary.includes('橡木原木') && !summary.includes('oak_log'), `观察文本应包含本地化掉落物 橡木原木 且不含 oak_log，实际：${summary}`);
  await conn.disconnect();
});

// ---- 2. 完整背包感知、1.21.1 附魔与 self.inventory 预算 ----
await test('2. summarizeInventory & formatMcInventorySlotText：1.21.1 { enchantments } 与 200 字符槽裁剪', () => {
  const ench121 = { enchantments: [{ id: 'efficiency', lvl: 2 }] };
  assert.equal(hasItemEnchantments({ enchants: ench121 }), true);
  assert.equal(hasItemEnchantments({ enchants: { enchantments: [] } }), false);
  assert.equal(hasItemEnchantments({ enchants: [{ name: 'unbreaking', lvl: 1 }] }), true);

  const manyItems = [
    { name: 'iron_pickaxe', count: 1, durabilityUsed: 247, maxDurability: 250, enchants: ench121 },
    { name: 'stone_pickaxe', count: 1, durabilityUsed: 10, maxDurability: 131 },
    { name: 'oak_log', count: 12 },
    { name: 'spruce_log', count: 5 },
    { name: 'cobblestone', count: 34 },
    { name: 'iron_ingot', count: 7 },
    { name: 'diamond', count: 3 },
    { name: 'cooked_beef', count: 6 },
    { name: 'rotten_flesh', count: 16 },
    ...Array.from({ length: 20 }, (_, i) => ({ name: `decorative_block_${i}_extra_long_name`, count: i + 1 })),
  ];
  const fakeBot = {
    heldItem: { name: 'iron_pickaxe', count: 1 },
    inventory: {
      items: () => manyItems,
      emptySlotCount: () => 7,
    },
  };

  const sum = summarizeInventory(fakeBot);
  assert.equal(sum.emptySlots, 7);
  assert.equal(sum.keyMaterials.logs, 17);
  assert.equal(sum.keyMaterials.cobblestone, 34);
  assert.equal(sum.keyMaterials.ironIngots, 7);
  assert.equal(sum.keyMaterials.diamonds, 3);
  assert.equal(sum.keyMaterials.safeFoodCount, 6);
  assert.equal(sum.tools.length, 2);
  assert.equal(sum.tools[0].enchanted, true);
  assert.equal(sum.tools[0].remainingDurability, 3);
  assert.equal(isProtectedLowDurabilityTool(sum.tools[0]), true);

  const slotText = formatMcInventorySlotText(sum);
  assert.ok([...slotText].length <= 200, `self.inventory 超过 200 码点：${[...slotText].length}`);
  assert.ok(Buffer.byteLength(slotText, 'utf8') <= 280, `self.inventory 超过 280 字节`);
  assert.ok(slotText.includes('空槽7/36'));
});

// ---- 3. 熟练玩家工具升级阶梯、节俭共用与 1.21.1 工具选择 ----
await test('3. planToolUpgrade & selectBestToolForBlock：木镐起步->石三件->铁镐优先 / 节俭与耐久保护', () => {
  // 3a. 空手有原木 -> 只推荐 wooden_pickaxe，绝不推荐木斧/木铲/木剑/锄
  const sBare = summarizeInventory({
    inventory: { items: () => [{ name: 'oak_log', count: 4 }], emptySlotCount: () => 30 },
  });
  const pBare = planToolUpgrade(sBare);
  assert.equal(pBare.action, 'craft_tool');
  assert.equal(pBare.targetItem, 'wooden_pickaxe');

  // 3b. 已有木镐 + 圆石 + 木棍 + 工作台 -> 升级 stone_pickaxe
  const sWood = summarizeInventory({
    inventory: {
      items: () => [
        { name: 'wooden_pickaxe', count: 1 },
        { name: 'cobblestone', count: 6 },
        { name: 'stick', count: 4 },
        { name: 'crafting_table', count: 1 },
      ],
      emptySlotCount: () => 28,
    },
  });
  assert.equal(planToolUpgrade(sWood).targetItem, 'stone_pickaxe');

  // 3c. 石镐在手，尚未补齐石斧，但铁锭 >=3 -> 优先 iron_pickaxe！
  const sStonePlusIron = summarizeInventory({
    inventory: {
      items: () => [
        { name: 'stone_pickaxe', count: 1 },
        { name: 'cobblestone', count: 8 },
        { name: 'iron_ingot', count: 3 },
        { name: 'stick', count: 4 },
      ],
      emptySlotCount: () => 28,
    },
  });
  const pIronFirst = planToolUpgrade(sStonePlusIron, { hasCraftingTableInWorld: true });
  assert.equal(pIronFirst.action, 'craft_tool');
  assert.equal(pIronFirst.targetItem, 'iron_pickaxe');

  // 3d. 无铁时补齐石剑 -> 石斧 -> 石铲
  const sNeedStoneSword = summarizeInventory({
    inventory: {
      items: () => [
        { name: 'stone_pickaxe', count: 1 },
        { name: 'cobblestone', count: 6 },
        { name: 'stick', count: 4 },
      ],
      emptySlotCount: () => 30,
    },
  });
  assert.equal(planToolUpgrade(sNeedStoneSword, { hasCraftingTableInWorld: true }).targetItem, 'stone_sword');

  const sNeedStoneAxe = summarizeInventory({
    inventory: {
      items: () => [
        { name: 'stone_pickaxe', count: 1 },
        { name: 'stone_sword', count: 1 },
        { name: 'cobblestone', count: 6 },
        { name: 'stick', count: 4 },
      ],
      emptySlotCount: () => 30,
    },
  });
  assert.equal(planToolUpgrade(sNeedStoneAxe, { hasCraftingTableInWorld: true }).targetItem, 'stone_axe');

  const sNeedStoneShovel = summarizeInventory({
    inventory: {
      items: () => [
        { name: 'stone_pickaxe', count: 1 },
        { name: 'stone_sword', count: 1 },
        { name: 'stone_axe', count: 1 },
        { name: 'cobblestone', count: 4 },
        { name: 'stick', count: 4 },
      ],
      emptySlotCount: () => 30,
    },
  });
  assert.equal(planToolUpgrade(sNeedStoneShovel, { hasCraftingTableInWorld: true }).targetItem, 'stone_shovel');

  // 3e. 已有健康铁镐 + 石斧 + 石铲 + 铁锭 5（不足 6 但 >=4）-> 先升 iron_shovel，暂不升 iron_axe；铁锭=6 则升 iron_axe
  const sIron5 = summarizeInventory({
    inventory: {
      items: () => [
        { name: 'iron_pickaxe', count: 1 },
        { name: 'stone_axe', count: 1 },
        { name: 'stone_shovel', count: 1 },
        { name: 'iron_ingot', count: 5 },
        { name: 'stick', count: 4 },
      ],
      emptySlotCount: () => 28,
    },
  });
  assert.equal(planToolUpgrade(sIron5, { hasCraftingTableInWorld: true }).targetItem, 'iron_shovel');

  // 3f. 铁三件套齐全，即使手握大量钻石/金锭/下界合金 -> up_to_date，绝不自动消耗钻石/金/下界合金/做锄
  const sEnd = summarizeInventory({
    inventory: {
      items: () => [
        { name: 'iron_pickaxe', count: 1 },
        { name: 'iron_axe', count: 1 },
        { name: 'iron_shovel', count: 1 },
        { name: 'diamond', count: 12 },
        { name: 'gold_ingot', count: 12 },
        { name: 'netherite_ingot', count: 4 },
        { name: 'stick', count: 16 },
      ],
      emptySlotCount: () => 26,
    },
  });
  assert.equal(planToolUpgrade(sEnd, { hasCraftingTableInWorld: true }).action, 'up_to_date');

  // 3g. selectBestToolForBlock 节俭、门控与 <=3 耐久保护
  const botMixed = {
    heldItem: { name: 'iron_pickaxe', count: 1 },
    inventory: {
      items: () => [
        { name: 'iron_pickaxe', count: 1, type: 10, durabilityUsed: 50, maxDurability: 250 },
        { name: 'stone_pickaxe', count: 1, type: 11, durabilityUsed: 10, maxDurability: 131 },
        { name: 'stone_axe', count: 1, type: 12, durabilityUsed: 10, maxDurability: 131 },
        { name: 'stone_shovel', count: 1, type: 13, durabilityUsed: 10, maxDurability: 131 },
      ],
    },
  };
  assert.equal(selectBestToolForBlock(botMixed, { name: 'stone', diggable: true, boundingBox: 'block' }).tool.name, 'stone_pickaxe');
  assert.equal(selectBestToolForBlock(botMixed, { name: 'coal_ore', diggable: true, boundingBox: 'block' }).tool.name, 'stone_pickaxe');
  assert.equal(selectBestToolForBlock(botMixed, { name: 'diamond_ore', diggable: true, boundingBox: 'block' }).tool.name, 'iron_pickaxe');
  assert.equal(selectBestToolForBlock(botMixed, { name: 'oak_log', diggable: true, boundingBox: 'block' }).tool.name, 'stone_axe');
  assert.equal(selectBestToolForBlock(botMixed, { name: 'dirt', diggable: true, boundingBox: 'block' }).tool.name, 'stone_shovel');
  assert.equal(selectBestToolForBlock(botMixed, { name: 'short_grass', diggable: true, boundingBox: 'empty' }).action, 'bare_hand');

  // 仅木镐 + 铁斧面对 iron_ore -> insufficient_tool_tier（绝不误用木镐或斧）
  const botOnlyWood = {
    inventory: {
      items: () => [
        { name: 'wooden_pickaxe', count: 1, type: 1 },
        { name: 'iron_axe', count: 1, type: 2 },
      ],
    },
  };
  const gateIron = selectBestToolForBlock(botOnlyWood, { name: 'iron_ore', diggable: true, boundingBox: 'block' });
  assert.equal(gateIron.action, 'insufficient_tool_tier');
  assert.equal(gateIron.requiredTier, 'stone');

  // 濒坏保护：附魔铁镐剩余耐久=3 -> 拒挖 diamond_ore 并标注 protectedLowDurabilityTool；非附魔石镐剩2可用，附魔石斧剩2受保护
  const botLowDur = {
    inventory: {
      items: () => [
        { name: 'iron_pickaxe', count: 1, durabilityUsed: 247, maxDurability: 250, enchants: { enchantments: [{ id: 'unbreaking', lvl: 1 }] } },
        { name: 'stone_pickaxe', count: 1, durabilityUsed: 129, maxDurability: 131 },
        { name: 'stone_axe', count: 1, durabilityUsed: 129, maxDurability: 131, enchants: { enchantments: [{ id: 'efficiency', lvl: 1 }] } },
      ],
    },
  };
  const lowDia = selectBestToolForBlock(botLowDur, { name: 'diamond_ore', diggable: true, boundingBox: 'block' });
  assert.equal(lowDia.action, 'insufficient_tool_tier');
  assert.equal(lowDia.protectedLowDurabilityTool.name, 'iron_pickaxe');
  assert.equal(selectBestToolForBlock(botLowDur, { name: 'cobblestone', diggable: true, boundingBox: 'block' }).tool.name, 'stone_pickaxe');
  assert.equal(selectBestToolForBlock(botLowDur, { name: 'oak_log', diggable: true, boundingBox: 'block' }).action, 'bare_hand');

  const natLog = classifyNaturalResourceBlock('oak_log');
  const natDirt = classifyNaturalResourceBlock('dirt');
  assert.equal(natLog.isNatural, true);
  assert.equal(natLog.priority, 1);
  assert.equal(natDirt.isNatural, false);
});

// ---- 4. craftItem 原语 ----
await test('4. craftItem：craftTimes、1.21.1 优选木板配方、2 轮展开与距台/超时关窗保护', async () => {
  const ITEMS = {
    oak_log: { id: 1, name: 'oak_log' },
    oak_planks: { id: 2, name: 'oak_planks' },
    stick: { id: 3, name: 'stick' },
    bamboo: { id: 4, name: 'bamboo' },
    cobblestone: { id: 5, name: 'cobblestone' },
    stone_pickaxe: { id: 6, name: 'stone_pickaxe' },
    crafting_table: { id: 7, name: 'crafting_table' },
  };
  const itemsById = Object.fromEntries(Object.values(ITEMS).map((v) => [v.id, v]));

  function makeCraftBot(initialBag, opts = {}) {
    const bag = new Map(Object.entries(initialBag));
    const craftCalls = [];
    const sneakHistory = [];
    const closedWindows = [];
    const recipePlanksFromLog = {
      result: { id: ITEMS.oak_planks.id, metadata: null, count: 4 },
      delta: [{ id: ITEMS.oak_log.id, metadata: null, count: -1 }],
      requiresTable: false,
    };
    const recipeStickBamboo = {
      result: { id: ITEMS.stick.id, metadata: null, count: 1 },
      delta: [{ id: ITEMS.bamboo.id, metadata: null, count: -2 }],
      requiresTable: false,
    };
    const recipeStickPlanks = {
      result: { id: ITEMS.stick.id, metadata: null, count: 4 },
      delta: [{ id: ITEMS.oak_planks.id, metadata: null, count: -2 }],
      requiresTable: false,
    };
    const recipeStonePick = {
      result: { id: ITEMS.stone_pickaxe.id, metadata: null, count: 1 },
      delta: [
        { id: ITEMS.cobblestone.id, metadata: null, count: -3 },
        { id: ITEMS.stick.id, metadata: null, count: -2 },
      ],
      requiresTable: true,
    };

    const allByResult = {
      [ITEMS.oak_planks.id]: [recipePlanksFromLog],
      [ITEMS.stick.id]: [recipeStickBamboo, recipeStickPlanks], // bamboo 刻意放第一条
      [ITEMS.stone_pickaxe.id]: [recipeStonePick],
    };

    const bot = {
      entity: { position: new Vec3(0, 64, 0) },
      currentWindow: null,
      registry: { items: itemsById, itemsByName: ITEMS },
      inventory: {
        items: () => [...bag.entries()].filter(([, c]) => c > 0).map(([name, count]) => ({ name, count, type: ITEMS[name].id })),
        count: (id) => {
          const name = itemsById[id]?.name;
          return name ? (bag.get(name) ?? 0) : 0;
        },
      },
      blockAt: (pos) => {
        if (Math.floor(pos.x) === 2 && Math.floor(pos.y) === 64 && Math.floor(pos.z) === 0) {
          return { name: 'crafting_table', diggable: true, boundingBox: 'block', position: new Vec3(2, 64, 0) };
        }
        if (Math.floor(pos.x) === 10) {
          return { name: 'crafting_table', diggable: true, boundingBox: 'block', position: new Vec3(10, 64, 0) };
        }
        return { name: 'air', diggable: false, boundingBox: 'empty' };
      },
      setControlState: (s, v) => {
        if (s === 'sneak') sneakHistory.push(v);
      },
      closeWindow: (win) => {
        closedWindows.push(win);
        bot.currentWindow = null;
      },
      recipesAll: (id, _meta, craftingTable) => {
        const allowTable = craftingTable !== false && craftingTable !== null;
        return (allByResult[id] ?? []).filter((r) => allowTable || !r.requiresTable);
      },
      recipesFor: (id, _meta, _minResult, craftingTable) => {
        const allowTable = craftingTable !== null && craftingTable !== undefined;
        return (allByResult[id] ?? []).filter((r) => {
          if (!allowTable && r.requiresTable) return false;
          return r.delta.every((d) => {
            if (d.count >= 0) return true;
            const n = itemsById[d.id].name;
            return (bag.get(n) ?? 0) >= Math.abs(d.count);
          });
        });
      },
      craft: async (recipe, times, table) => {
        craftCalls.push({ result: itemsById[recipe.result.id].name, times, hasTable: table !== null });
        if (opts.hangWindow) {
          bot.currentWindow = { id: 99 };
          await new Promise((r) => setTimeout(r, opts.hangMs ?? 500));
          return;
        }
        for (let k = 0; k < times; k += 1) {
          for (const d of recipe.delta) {
            const n = itemsById[d.id].name;
            bag.set(n, (bag.get(n) ?? 0) + d.count);
          }
          const outName = itemsById[recipe.result.id].name;
          bag.set(outName, (bag.get(outName) ?? 0) + recipe.result.count);
        }
      },
      vec3: (x, y, z) => new Vec3(x, y, z),
    };
    return { bot, bag, craftCalls, sneakHistory, closedWindows };
  }

  const ctxOk = () => ({ remainingMs: 5000, now: Date.now(), checkAlive: () => ({ ok: true }) });

  // 4a. 8 块木板 -> yield=4 -> craftTimes=2
  const bPlanks = makeCraftBot({ oak_log: 3 });
  const rPlanks = await craftItem(bPlanks.bot)({ itemName: 'oak_planks', count: 8 }, ctxOk());
  assert.equal(rPlanks.outcome, 'success');
  assert.equal(bPlanks.craftCalls[0].times, 2);
  assert.equal(bPlanks.bag.get('oak_planks'), 8);

  // 4b. 竹子与木板同在时，stick 优先木板配方而非竹子
  const bStick = makeCraftBot({ bamboo: 4, oak_planks: 2 });
  const rStick = await craftItem(bStick.bot)({ itemName: 'stick', count: 4 }, ctxOk());
  assert.equal(rStick.outcome, 'success');
  assert.equal(bStick.bag.get('bamboo'), 4, '竹子不应被优先消耗');
  assert.equal(bStick.bag.get('stick'), 4);

  // 4c. 无工作台合成石镐 -> needs_crafting_table；有台距离超 4.5 -> crafting_table_too_far
  const bNoTable = makeCraftBot({ cobblestone: 3, oak_log: 2 });
  const rNoTable = await craftItem(bNoTable.bot)({ itemName: 'stone_pickaxe', count: 1 }, ctxOk());
  assert.equal(rNoTable.outcome, 'failure');
  assert.equal(rNoTable.reason, 'needs_crafting_table');
  assert.equal(bNoTable.bag.get('oak_log'), 2, '无工作台时不该提前拆原木');

  const rFar = await craftItem(bNoTable.bot)({ itemName: 'stone_pickaxe', count: 1, tablePos: { x: 10, y: 64, z: 0 } }, ctxOk());
  assert.equal(rFar.outcome, 'failure');
  assert.equal(rFar.reason, 'crafting_table_too_far');

  // 4d. 靠近台（2,64,0）+ 2 轮展开（oak_log -> oak_planks -> stick -> stone_pickaxe），且重置 sneak=false
  const rWithTable = await craftItem(bNoTable.bot)({ itemName: 'stone_pickaxe', count: 1, tablePos: { x: 2, y: 64, z: 0 } }, ctxOk());
  assert.equal(rWithTable.outcome, 'success');
  assert.equal(bNoTable.bag.get('stone_pickaxe'), 1);
  assert.ok(bNoTable.sneakHistory.includes(false));

  // 4e. bot.craft 卡死超时清理 currentWindow
  const bHang = makeCraftBot({ oak_log: 2 }, { hangWindow: true, hangMs: 500 });
  const rTimeout = await craftItem(bHang.bot)({ itemName: 'oak_planks', count: 4 }, { remainingMs: 80, now: Date.now(), checkAlive: () => ({ ok: true }) });
  assert.equal(rTimeout.outcome, 'timeout');
  assert.equal(bHang.closedWindows.length, 1);
  assert.equal(bHang.bot.currentWindow, null);
});

// ---- 5. eatFood 恢复工具与 McSupervisor 饥饿感知提醒（无后台自动进食） ----
await test('5. eatFood 安全进食并恢复原手持工具；McSupervisor 仅提醒不自动吃', async () => {
  const actions = [];
  const bag = [
    { name: 'iron_pickaxe', count: 1 },
    { name: 'rotten_flesh', count: 5 },
    { name: 'cooked_beef', count: 2 },
  ];
  const bot = {
    food: 10,
    heldItem: { name: 'iron_pickaxe', count: 1 },
    inventory: { items: () => bag },
    itemByName: (n) => bag.find((x) => x.name === n && x.count > 0) ?? null,
    equip: async (it, dest) => {
      actions.push(`equip:${it.name}:${dest}`);
      bot.heldItem = { name: it.name, count: it.count };
    },
    consume: async () => {
      actions.push(`consume:${bot.heldItem.name}`);
      bot.food = 18;
    },
  };
  const ctx = () => ({ remainingMs: 5000, now: Date.now(), checkAlive: () => ({ ok: true }) });

  // 非食物拒吃；显式点名腐肉允许应急直吃；未指定则优先选 cooked_beef
  const nonFood = await eatFood(bot)({ itemName: 'iron_pickaxe' }, ctx());
  assert.equal(nonFood.outcome, 'failure');
  assert.equal(nonFood.reason, 'not_edible');

  const rottenEat = await eatFood(bot)({ itemName: 'rotten_flesh' }, ctx());
  assert.equal(rottenEat.outcome, 'success');
  actions.length = 0;
  bot.food = 10;

  // 正常吃熟牛排 + 恢复手持铁镐
  const goodEat = await eatFood(bot)({}, ctx());
  assert.equal(goodEat.outcome, 'success');
  assert.deepEqual(actions, [
    'equip:cooked_beef:hand',
    'consume:cooked_beef',
    'equip:iron_pickaxe:hand',
  ]);
  assert.equal(bot.heldItem.name, 'iron_pickaxe');

  // McSupervisor.evaluateHungerAlert 不自动吃，仅在 <=6 / <=2 发出提醒
  actions.length = 0;
  bot.food = 8;
  const sup = new McSupervisor({ autonomyRadiusBlocks: 40 });
  assert.equal(sup.evaluateHungerAlert(bot).action, 'none');
  bot.food = 6;
  const supAlert = sup.evaluateHungerAlert(bot);
  assert.equal(supAlert.action, 'hungry_with_food');
  assert.equal(supAlert.tier, 'cannot_sprint');
  assert.equal(supAlert.itemName, 'cooked_beef');
  assert.deepEqual(actions, []);
  assert.equal(bot.heldItem.name, 'iron_pickaxe');
});

// ---- 6. pumpReflex hostileNearbyRadius 距离阈值过滤 ----
await test('6. pumpReflex hostileNearbyRadius：默认 8 格过滤远处闲逛敌怪，保留远距攻击者受击方向', async () => {
  const channels = new McReflexChannels();
  const engine = new ReflexEngine({
    channels: channels.channels(),
    candidates: channels.candidateMap(),
  });
  const haltBarrier = new PerEntityHaltBarrier('e_rad');
  const lastHealth = new Map();
  const lastThreats = new Map();
  const damageMarkers = new Map();
  let currentNow = 1000;
  let currentHealth = 20;
  let observed = [
    { handle: 'z10', displayName: 'Zombie', category: 'hostileMob', position: { x: 10, y: 64, z: 0 }, distance: 10 },
  ];

  const deps = {
    connectionOf: () => ({
      vitals: () => ({ health: currentHealth, food: 20, airborne: false, position: { x: 0, y: 64, z: 0 } }),
      observe: async () => observed,
    }),
    reflex: channels,
    engineFor: () => engine,
    haltBarrierFor: () => haltBarrier,
    resolveEntityPosition: (_eid, h) => (h === 'skel14' ? { x: 0, y: 64, z: 14 } : null),
    now: () => currentNow,
    lastHealth,
    lastThreats,
    damageMarkers,
  };

  const fFar = await pumpReflex('e_rad', deps);
  assert.equal(fFar.length, 0, '10 格外的僵尸不应触发默认 8 格近身反射');

  observed = [{ handle: 'z6', displayName: 'Zombie', category: 'hostileMob', position: { x: 6, y: 64, z: 0 }, distance: 6 }];
  currentNow = 4000;
  const fNear = await pumpReflex('e_rad', deps);
  assert.ok(fNear.some((d) => d.channel.id === 'on-threat-nearby' && d.signal.oneShot === false));

  // 自定义 hostileNearbyRadius = 12 时，10 格僵尸可触发近身威胁反射（使用独立引擎隔离冷却）
  const customEngine = new ReflexEngine({
    channels: channels.channels(),
    candidates: channels.candidateMap(),
  });
  const customBarrier = new PerEntityHaltBarrier('e_rad_custom');
  const fCustom = await pumpReflex('e_rad_custom', {
    ...deps,
    hostileNearbyRadius: 12,
    engineFor: () => customEngine,
    haltBarrierFor: () => customBarrier,
    lastHealth: new Map(),
    lastThreats: new Map(),
    damageMarkers: new Map(),
    connectionOf: () => ({
      vitals: () => ({ health: 20, food: 20, airborne: false, position: { x: 0, y: 64, z: 0 } }),
      observe: async () => [
        { handle: 'z10', displayName: 'Zombie', category: 'hostileMob', position: { x: 10, y: 64, z: 0 }, distance: 10 },
      ],
    }),
  });
  assert.ok(fCustom.some((d) => d.channel.id === 'on-threat-nearby' && d.signal.oneShot === false));

  // 远距 14 格骷髅造成真实伤害 -> damaged 仍应保留敌对方位
  observed = [
    { handle: 'skel14', displayName: 'Skeleton', category: 'hostileMob', position: { x: 0, y: 64, z: 14 }, distance: 14 },
  ];
  currentHealth = 16;
  damageMarkers.set('e_rad', { sourceHandle: 'skel14', sourceName: 'Skeleton', rawEntity: { type: 'mob', name: 'skeleton' } });
  currentNow = 9000;
  const fDmg = await pumpReflex('e_rad', deps);
  const dmgEvt = fDmg.find((d) => d.channel.id === 'on-damaged' && d.signal.oneShot === true);
  assert.ok(dmgEvt !== undefined, '14 格外骷髅攻击仍应触发 damaged 方向避险');
  assert.deepEqual(dmgEvt.signal.facts.threatDirection, { x: 0, z: 14 });
});

// ---- 7. Real Worker 沙箱运行 5 个新内置任务 + 升级版 gather ----
await test('7. Real Worker 沙箱运行 place_utility / equip_item / craft_item / ensure_tools / collect_drops 与新版 gather', async () => {
  assert.ok(BUILTIN_BEHAVIOR_NAMES.length >= 12);
  const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b.code]));
  const runner = new WorkerScriptRunner();

  // 7a. ensure_tools 端到端阶梯连升 + 放工作台 + 装备最高阶镐
  {
    const craftedLog = [];
    const equippedLog = [];
    let hasWooden = false;
    let hasStonePick = false;
    let hasIronPick = false;
    let placedTable = false;
    let stepCalls = 0;

    const bridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        findPlayer: async () => ({ found: false }),
        findEntity: async () => ({ found: false }),
        findBlock: async () => ({ found: false }),
        vitals: async () => ({ health: 20, food: 20, position: { x: 0, y: 64, z: 0 } }),
        findSafeSpot: async () => ({ found: true, position: { x: 2, y: 64, z: 0 } }),
        findUtilityBlock: async () => (placedTable ? { found: true, kind: 'crafting_table', position: { x: 2, y: 64, z: 0 }, distance: 2 } : { found: false }),
        inventory: async () => {
          stepCalls += 1;
          const tools = [];
          if (hasWooden) tools.push({ name: 'wooden_pickaxe', category: 'pickaxe', tier: 'wood', miningLevel: 0, remainingDurability: 59, maxDurability: 59, enchanted: false });
          if (hasStonePick) tools.push({ name: 'stone_pickaxe', category: 'pickaxe', tier: 'stone', miningLevel: 1, remainingDurability: 131, maxDurability: 131, enchanted: false });
          if (hasIronPick) tools.push({ name: 'iron_pickaxe', category: 'pickaxe', tier: 'iron', miningLevel: 2, remainingDurability: 250, maxDurability: 250, enchanted: false });
          const recommendedToolUpgrade = !hasWooden
            ? { action: 'craft_tool', targetItem: 'wooden_pickaxe', tier: 'wood', category: 'pickaxe', needsCraftingTable: true, needsCraftingTableBuild: !placedTable, hasCraftingTableInInventory: false, canCraftNowWithTable: true, reason: 'make wood pick' }
            : !hasStonePick
              ? { action: 'craft_tool', targetItem: 'stone_pickaxe', tier: 'stone', category: 'pickaxe', needsCraftingTable: true, needsCraftingTableBuild: !placedTable, hasCraftingTableInInventory: false, canCraftNowWithTable: true, reason: 'make stone pick' }
              : !hasIronPick
                ? { action: 'craft_tool', targetItem: 'iron_pickaxe', tier: 'iron', category: 'pickaxe', needsCraftingTable: true, needsCraftingTableBuild: !placedTable, hasCraftingTableInInventory: false, canCraftNowWithTable: true, reason: 'make iron pick' }
                : { action: 'up_to_date', reason: 'done' };
          return {
            readable: true,
            emptySlots: 25,
            totalSlots: 36,
            usedSlots: 11,
            items: [{ name: 'oak_log', count: 4 }, { name: 'cobblestone', count: 8 }, { name: 'iron_ingot', count: 3 }],
            tools,
            keyMaterials: { logs: 4, planks: 0, sticks: 0, cobblestone: 8, ironIngots: 3, diamonds: 0, coal: 0, safeFoodCount: 0, craftingTables: 0 },
            heldItemName: null,
            recommendedToolUpgrade,
          };
        },
      },
      actions: {
        moveNear: async () => ({ ok: true, outcome: 'success' }),
        follow: async () => ({ ok: true, outcome: 'success' }),
        lookAt: async () => ({ ok: true, outcome: 'success' }),
        stepBack: async () => ({ ok: true, outcome: 'success' }),
        dig: async () => ({ ok: true, outcome: 'success' }),
        place: async (args) => {
          if (args.itemName === 'crafting_table') placedTable = true;
          return { ok: true, outcome: 'success', position: args.position };
        },
        equip: async (args) => {
          equippedLog.push(args);
          return { ok: true, outcome: 'success' };
        },
        stopMove: async () => ({ ok: true, outcome: 'success' }),
        craft: async (args) => {
          craftedLog.push(args.itemName);
          if (args.itemName === 'wooden_pickaxe') hasWooden = true;
          if (args.itemName === 'stone_pickaxe') hasStonePick = true;
          if (args.itemName === 'iron_pickaxe') hasIronPick = true;
          return { ok: true, outcome: 'success', craftedCount: 1 };
        },
      },
    };
    const res = await runner.start(builtins.get('ensure_tools'), { maxUpgrades: 3 }, bridge, { timeoutMs: 5000 }).done;
    assert.equal(res.status, 'completed', res.error ?? '');
    assert.equal(res.output.ok, true);
    assert.deepEqual(craftedLog, ['crafting_table', 'wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe']);
    assert.equal(res.output.equippedPickaxe, 'iron_pickaxe');
    assert.ok(stepCalls >= 4);
  }

  // 7b. equip_item autoArmor 选最优护甲
  {
    const eqCalls = [];
    const bridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        findPlayer: async () => ({ found: false }),
        findEntity: async () => ({ found: false }),
        findBlock: async () => ({ found: false }),
        vitals: async () => ({ health: 20, food: 20, position: { x: 0, y: 64, z: 0 } }),
        inventory: async () => ({
          readable: true,
          emptySlots: 20,
          items: [
            { name: 'iron_chestplate', count: 1 },
            { name: 'diamond_chestplate', count: 1 },
            { name: 'leather_boots', count: 1 },
          ],
          tools: [],
        }),
      },
      actions: {
        moveNear: async () => ({ ok: true }),
        follow: async () => ({ ok: true }),
        lookAt: async () => ({ ok: true }),
        stepBack: async () => ({ ok: true }),
        dig: async () => ({ ok: true }),
        place: async () => ({ ok: true }),
        equip: async (args) => {
          eqCalls.push(args);
          return { ok: true, outcome: 'success' };
        },
        stopMove: async () => ({ ok: true }),
      },
    };
    const res = await runner.start(builtins.get('equip_item'), { autoArmor: true }, bridge, { timeoutMs: 3000 }).done;
    assert.equal(res.status, 'completed');
    assert.equal(res.output.ok, true);
    assert.ok(eqCalls.some((c) => c.itemName === 'diamond_chestplate' && c.destination === 'torso'));
    assert.ok(eqCalls.some((c) => c.itemName === 'leather_boots' && c.destination === 'feet'));
  }

  // 7c. collect_drops：避开 failedHandle 防死循环 + 遇近身敌怪中止
  {
    let tick = 0;
    const drops = [
      { handle: 'd1', name: 'item', category: 'item', itemName: 'coal', itemCount: 2, position: { x: 2, y: 64, z: 0 }, distance: 2 },
      { handle: 'd_stuck', name: 'item', category: 'item', itemName: 'dirt', itemCount: 1, position: { x: 5, y: 64, z: 0 }, distance: 5 },
      { handle: 'd3', name: 'item', category: 'item', itemName: 'iron_ore', itemCount: 1, position: { x: 7, y: 64, z: 0 }, distance: 7 },
    ];
    let pickedD1 = false;
    const bridge = {
      sense: {
        observe: async () => ({
          entities: drops.filter((d) => !(pickedD1 && d.handle === 'd1')),
          nearbyBlocks: [],
        }),
        findPlayer: async () => ({ found: false }),
        findEntity: async (args) => {
          if (args.category === 'hostileMob') {
            tick += 1;
            return tick >= 3 ? { found: true, handle: 'z1', name: 'zombie', position: { x: 1, y: 64, z: 0 }, distance: 1 } : { found: false };
          }
          const rem = drops.find((d) => !(pickedD1 && d.handle === 'd1'));
          return rem ? { found: true, ...rem } : { found: false };
        },
        findBlock: async () => ({ found: false }),
        vitals: async () => ({ health: 20, food: 20, position: { x: 0, y: 64, z: 0 } }),
        inventory: async () => ({ readable: true, emptySlots: 10, items: [], tools: [] }),
      },
      actions: {
        moveNear: async (args) => {
          if (args.position.x === 2) pickedD1 = true;
          return { ok: true, outcome: 'success' };
        },
        follow: async () => ({ ok: true }),
        lookAt: async () => ({ ok: true }),
        stepBack: async () => ({ ok: true }),
        dig: async () => ({ ok: true }),
        place: async () => ({ ok: true }),
        equip: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
      },
    };
    const res = await runner.start(builtins.get('collect_drops'), { maxItems: 5, safeHostileRadius: 6 }, bridge, { timeoutMs: 5000 }).done;
    assert.equal(res.status, 'completed');
    assert.equal(res.output.collected, 1);
    assert.equal(res.output.reason, 'hostile_nearby');

    // 无敌怪时跳过 d_stuck 拾取 d3，且对 d_stuck 只尝试 1 次绝不死循环
    let stuckMoveCount = 0;
    let pickedD3 = false;
    const bridgeAntiLoop = {
      sense: {
        observe: async () => ({
          entities: drops.filter((d) => d.handle !== 'd1' && !(pickedD3 && d.handle === 'd3')),
          nearbyBlocks: [],
        }),
        findPlayer: async () => ({ found: false }),
        findEntity: async (args) => {
          if (args.category === 'hostileMob') return { found: false };
          const rem = drops.find((d) => d.handle !== 'd1' && !(pickedD3 && d.handle === 'd3'));
          return rem ? { found: true, ...rem } : { found: false };
        },
        findBlock: async () => ({ found: false }),
        vitals: async () => ({ health: 20, food: 20, position: { x: 0, y: 64, z: 0 } }),
        inventory: async () => ({ readable: true, emptySlots: 10, items: [], tools: [] }),
      },
      actions: {
        moveNear: async (args) => {
          if (args.position.x === 5) stuckMoveCount += 1;
          if (args.position.x === 7) pickedD3 = true;
          return { ok: true, outcome: 'success' };
        },
        follow: async () => ({ ok: true }),
        lookAt: async () => ({ ok: true }),
        stepBack: async () => ({ ok: true }),
        dig: async () => ({ ok: true }),
        place: async () => ({ ok: true }),
        equip: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
      },
    };
    const antiLoopRes = await runner.start(builtins.get('collect_drops'), { maxItems: 5 }, bridgeAntiLoop, { timeoutMs: 5000 }).done;
    assert.equal(antiLoopRes.status, 'completed');
    assert.equal(antiLoopRes.output.collected, 1);
    assert.equal(antiLoopRes.output.pickedItems[0].itemName, 'iron_ore');
    assert.equal(stuckMoveCount, 1);
  }

  // 7d. gather 有限采集目标 + insufficient_tool_tier 自动升级重试 + 拾取掉落物
  {
    let dugIron = false;
    let hasStonePick = false;
    const findCalls = [];
    const bridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        findPlayer: async () => ({ found: false }),
        findEntity: async (args) => (args.kind === 'item' ? { found: true, handle: 'drop1', position: { x: 2, y: 64, z: 0 }, distance: 2 } : { found: false }),
        findBlock: async (args) => {
          findCalls.push(args);
          return dugIron
            ? { found: false }
            : { found: true, name: 'iron_ore', position: { x: 3, y: 64, z: 0 }, distance: 3 };
        },
        vitals: async () => ({ health: 20, food: 20, position: { x: 0, y: 64, z: 0 } }),
        findUtilityBlock: async () => ({ found: true, kind: 'crafting_table', position: { x: 1, y: 64, z: 0 }, distance: 1 }),
        inventory: async () => ({
          readable: true,
          emptySlots: 18,
          items: [{ name: 'cobblestone', count: 4 }, { name: 'stick', count: 4 }],
          tools: [],
          recommendedToolUpgrade: hasStonePick
            ? { action: 'up_to_date', reason: 'ok' }
            : { action: 'craft_tool', targetItem: 'stone_pickaxe', tier: 'stone', category: 'pickaxe', needsCraftingTable: true, needsCraftingTableBuild: false, hasCraftingTableInInventory: false, canCraftNowWithTable: true, reason: 'upgrade' },
        }),
      },
      actions: {
        moveNear: async () => ({ ok: true, outcome: 'success' }),
        follow: async () => ({ ok: true }),
        lookAt: async () => ({ ok: true }),
        stepBack: async () => ({ ok: true }),
        dig: async () => {
          if (!hasStonePick) {
            return { ok: false, outcome: 'failure', reason: 'insufficient_tool_tier' };
          }
          dugIron = true;
          return { ok: true, outcome: 'success' };
        },
        place: async () => ({ ok: true }),
        equip: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
        craft: async (args) => {
          if (args.itemName === 'stone_pickaxe') hasStonePick = true;
          return { ok: true, outcome: 'success' };
        },
      },
    };
    const res = await runner.start(builtins.get('gather'), { targetCount: 1, pollIntervalMs: 20 }, bridge, { timeoutMs: 5000 }).done;
    assert.equal(res.status, 'completed', res.error ?? '');
    assert.equal(res.output.ok, true);
    assert.equal(res.output.gathered, 1);
    assert.equal(res.output.pickedDrops, 1);
    assert.ok(findCalls.length >= 1 && findCalls[0].naturalResourceOnly === true);
  }

  // 7e. place_utility 在默认位置调用 findSafeSpot 并放置指定工作台
  {
    const placedLog = [];
    const bridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        findPlayer: async () => ({ found: false }),
        findEntity: async () => ({ found: false }),
        findBlock: async () => ({ found: false }),
        vitals: async () => ({ health: 20, food: 20, position: { x: 0, y: 64, z: 0 } }),
        findSafeSpot: async () => ({ found: true, position: { x: 2, y: 64, z: 1 } }),
        inventory: async () => ({ readable: true, emptySlots: 20, items: [{ name: 'crafting_table', count: 1 }], tools: [] }),
      },
      actions: {
        moveNear: async () => ({ ok: true, outcome: 'success' }),
        follow: async () => ({ ok: true }),
        lookAt: async () => ({ ok: true }),
        stepBack: async () => ({ ok: true }),
        dig: async () => ({ ok: true }),
        place: async (args) => {
          placedLog.push(args);
          return { ok: true, outcome: 'success', position: args.position };
        },
        equip: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
      },
    };
    const res = await runner.start(builtins.get('place_utility'), { itemName: 'crafting_table' }, bridge, { timeoutMs: 3000 }).done;
    assert.equal(res.status, 'completed', res.error ?? '');
    assert.equal(res.output.ok, true);
    assert.equal(placedLog.length, 1);
    assert.equal(placedLog[0].itemName, 'crafting_table');
  }

  // 7f. craft_item 自动建工作台并靠近后完成 3x3 合成
  {
    const craftLog = [];
    let tablePos = null;
    const bridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        findPlayer: async () => ({ found: false }),
        findEntity: async () => ({ found: false }),
        findBlock: async () => ({ found: false }),
        vitals: async () => ({ health: 20, food: 20, position: { x: 0, y: 64, z: 0 } }),
        findSafeSpot: async () => ({ found: true, position: { x: 2, y: 64, z: 0 } }),
        findUtilityBlock: async () => (tablePos ? { found: true, kind: 'crafting_table', position: tablePos, distance: 2 } : { found: false }),
        inventory: async () => ({ readable: true, emptySlots: 20, items: [{ name: 'oak_log', count: 4 }, { name: 'cobblestone', count: 8 }], tools: [] }),
      },
      actions: {
        moveNear: async () => ({ ok: true, outcome: 'success' }),
        follow: async () => ({ ok: true }),
        lookAt: async () => ({ ok: true }),
        stepBack: async () => ({ ok: true }),
        dig: async () => ({ ok: true }),
        place: async (args) => {
          if (args.itemName === 'crafting_table') tablePos = args.position;
          return { ok: true, outcome: 'success', position: args.position };
        },
        equip: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
        craft: async (args) => {
          craftLog.push(args);
          if (args.itemName === 'crafting_table') {
            return { ok: true, outcome: 'success', craftedCount: 1 };
          }
          if (!args.tablePos) {
            return { ok: false, outcome: 'failure', reason: 'needs_crafting_table', needsTable: true };
          }
          return { ok: true, outcome: 'success', craftedCount: args.count ?? 1, usedTable: true };
        },
      },
    };
    const res = await runner.start(builtins.get('craft_item'), { itemName: 'furnace', count: 1 }, bridge, { timeoutMs: 3000 }).done;
    assert.equal(res.status, 'completed', res.error ?? '');
    assert.equal(res.output.ok, true);
    assert.equal(res.output.usedTable, true);
    assert.deepEqual(craftLog.map((c) => c.itemName), ['furnace', 'crafting_table', 'furnace']);
  }
});

// ---- 8. Playbook 新增章节与索引预算检查 ----
await test('8. Playbook 含 survival_tools_and_crafting 且总索引预算严格 <= PLAY_PLAYBOOK_INDEX_MAX_CHARS', () => {
  const idx = MC_PLAYBOOK_PROVIDER.getIndex('ent_p01');
  const len = [...JSON.stringify(idx)].length;
  assert.ok(len <= PLAY_PLAYBOOK_INDEX_MAX_CHARS, `Playbook 索引超限: ${len} > ${PLAY_PLAYBOOK_INDEX_MAX_CHARS}`);
  assert.ok(idx.topics.some((t) => t.sectionId === 'survival_tools_and_crafting'));
  const sec = MC_PLAYBOOK_PROVIDER.getSection('ent_p01', 'survival_tools_and_crafting');
  assert.ok(sec !== null && sec.content.includes('ensure_tools') && sec.content.includes('insufficient_tool_tier'));
});

// ---- 9. CharacterRuntime 背包槽位、renderWorldView 与 dig 自动选镐集成 ----
await test('9. CharacterRuntime 集成：self.inventory 状态槽、renderWorldView 与 dig 自动选镐节俭/门控', async () => {
  const bot = new EventEmitter();
  const equipped = [];
  const dug = [];
  const bag = [
    { name: 'iron_pickaxe', count: 1, type: 20, durabilityUsed: 10, maxDurability: 250 },
    { name: 'stone_pickaxe', count: 1, type: 21, durabilityUsed: 5, maxDurability: 131 },
    { name: 'oak_log', count: 6, type: 22 },
  ];
  bot.entity = { id: 1, position: new Vec3(0, 64, 0), yaw: 0, pitch: 0 };
  bot.health = 20;
  bot.food = 18;
  bot.physics = { gravity: 0.08 };
  bot.players = {};
  bot.heldItem = { name: 'iron_pickaxe', count: 1 };
  bot.inventory = {
    items: () => bag,
    emptySlotCount: () => 22,
  };
  bot.itemByName = (n) => bag.find((x) => x.name === n) ?? null;
  bot.equip = async (it, dest) => {
    equipped.push({ name: it.name, dest });
    bot.heldItem = { name: it.name, count: it.count };
  };
  bot.unequip = async (dest) => {
    equipped.push({ name: null, dest });
    bot.heldItem = null;
  };
  const blocks = new Map([
    ['1,64,0', { name: 'stone', diggable: true, boundingBox: 'block', position: new Vec3(1, 64, 0) }],
    ['0,64,1', { name: 'obsidian', diggable: true, boundingBox: 'block', position: new Vec3(0, 64, 1) }],
  ]);
  bot.blockAt = (pos) => {
    const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    return blocks.get(key) ?? { name: 'air', diggable: false, boundingBox: 'empty', position: new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)) };
  };
  bot.lookAt = async () => {};
  bot.dig = async (blk) => {
    dug.push(blk.name);
    blocks.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, { name: 'air', diggable: false, boundingBox: 'empty' });
  };
  bot.entities = {
    '1': { id: 1, type: 'player', name: 'arona', position: new Vec3(0, 64, 0) },
  };
  bot.quit = () => {};
  bot.once = (ev, cb) => {
    EventEmitter.prototype.once.call(bot, ev, cb);
    if (ev === 'spawn') queueMicrotask(() => cb());
  };

  const conn = new McConnection(
    { host: '127.0.0.1', port: 25565, username: 'arona', offlineMode: true, viewDistance: 24 },
    async () => bot,
  );
  await conn.connect();

  const tmpRoot = join(rootDir, 'tmp', 'p01-runtime-test');
  rmSync(tmpRoot, { recursive: true, force: true });
  const scriptRunner = new WorkerScriptRunner();
  const scriptStore = new BehaviorScriptStore({
    dataDir: tmpRoot,
    builtins: loadBuiltinBehaviors(),
    validator: scriptRunner,
    apiReference: BEHAVIOR_API_REFERENCE,
  });
  const rt = new CharacterRuntime({
    entityId: 'ent_p01',
    username: 'arona',
    connection: conn,
    haltBarrier: new PerEntityHaltBarrier('ent_p01'),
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
    now: () => Date.now(),
  });

  try {
    const live = rt.buildLiveStateSnapshot();
    const invSlot = live.slots.find((s) => s.slotId === 'self.inventory');
    assert.ok(invSlot !== undefined, 'buildLiveStateSnapshot 必须包含 self.inventory 状态槽');
    assert.ok([...invSlot.text].length <= 200);
    const worldText = await rt.renderWorldView();
    assert.ok(worldText !== null && worldText.includes('背包（完整）'), 'renderWorldView 必须包含完整背包清单');

    // 在真实 CharacterRuntime 沙箱内热替换 mine_visible_block 验证 actions.dig 自动选镐与 insufficient_tool_tier 门控
    const testBehavior = `
      export const meta = { name: 'mine_visible_block', description: 'test dig gate', params: {} };
      export async function run(api) {
        const d1 = await api.actions.dig({ position: { x: 1, y: 64, z: 0 } });
        const d2 = await api.actions.dig({ position: { x: 0, y: 64, z: 1 } });
        return { d1, d2 };
      }
    `;
    const rep = await rt.replaceBehavior('mine_visible_block', testBehavior, 'p0-1 test probe');
    assert.equal(rep.ok, true, `replaceBehavior 应成功：${JSON.stringify(rep)}`);
    const startRes = await rt.runBehavior('mine_visible_block', {});
    assert.equal(startRes.ok, true);
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && rt.getStatus().activeBehavior !== null) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const last = rt.getStatus().recentOutcomes[0];
    assert.ok(last !== undefined && last.status === 'completed', `probe 结果异常：${JSON.stringify(last)}`);
    assert.equal(last.output.d1.outcome, 'success');
    assert.equal(equipped[0].name, 'stone_pickaxe', '挖 stone 应自动从铁镐切换为石镐节俭耐久');
    assert.equal(last.output.d2.outcome, 'failure');
    assert.equal(last.output.d2.reason, 'insufficient_tool_tier', '缺钻石镐挖 obsidian 必须被硬门控拒绝');
    assert.equal(dug.includes('obsidian'), false);
  } finally {
    await rt.dispose();
    await conn.disconnect();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ---- 10. R1 盲审全项回归测试 ----
await test('10. R1 回归：工作台语义、1.21.1 cherry_planks 排序、满袋护具、近战反射清除与原语/脚本契约', async () => {
  assert.equal(DEFAULT_HOSTILE_NEARBY_RADIUS, 8);

  // 10a. planToolUpgrade：工作台在场/在袋均保留 needsCraftingTable=true；混木板按同木种拦截；全木台阶认斧
  {
    const sumWorldTable = summarizeInventory({
      entity: { position: { x: 0, y: 64, z: 0 } },
      heldItem: null,
      inventory: { items: () => [{ name: 'oak_log', count: 2 }] },
    });
    const planWorldTable = planToolUpgrade(sumWorldTable, { hasCraftingTableInWorld: true });
    assert.equal(planWorldTable.action, 'craft_tool');
    assert.equal(planWorldTable.targetItem, 'wooden_pickaxe');
    assert.equal(planWorldTable.needsCraftingTable, true);
    assert.equal(planWorldTable.needsCraftingTableBuild, false);

    const sumBagTable = summarizeInventory({
      entity: { position: { x: 0, y: 64, z: 0 } },
      heldItem: null,
      inventory: {
        items: () => [
          { name: 'crafting_table', count: 1 },
          { name: 'oak_planks', count: 5 },
        ],
      },
    });
    const planBagTable = planToolUpgrade(sumBagTable, { hasCraftingTableInWorld: false });
    assert.equal(planBagTable.action, 'craft_tool');
    assert.equal(planBagTable.needsCraftingTable, true);
    assert.equal(planBagTable.needsCraftingTableBuild, false);
    assert.equal(planBagTable.hasCraftingTableInInventory, true);

    const sumMixedPlanks = summarizeInventory({
      entity: { position: { x: 0, y: 64, z: 0 } },
      heldItem: null,
      inventory: {
        items: () => [
          { name: 'oak_planks', count: 2 },
          { name: 'birch_planks', count: 2 },
          { name: 'cobblestone', count: 3 },
        ],
      },
    });
    const planMixed = planToolUpgrade(sumMixedPlanks, { hasCraftingTableInWorld: false });
    assert.equal(planMixed.action, 'need_materials', '2+2 混木种木板无法合成工作台必须报缺料');

    const slabSel = selectBestToolForBlock(
      {
        entity: { position: { x: 0, y: 64, z: 0 } },
        heldItem: null,
        inventory: { items: () => [{ name: 'stone_axe', count: 1, durabilityUsed: 5, maxDurability: 131 }] },
      },
      { name: 'acacia_slab', diggable: true, boundingBox: 'block' },
    );
    assert.equal(slabSel.action, 'equip_tool');
    assert.equal(slabSel.tool.name, 'stone_axe');

    const petrifiedSel = selectBestToolForBlock(
      {
        entity: { position: { x: 0, y: 64, z: 0 } },
        heldItem: null,
        inventory: {
          items: () => [
            { name: 'stone_axe', count: 1, durabilityUsed: 5, maxDurability: 131 },
            { name: 'stone_pickaxe', count: 1, durabilityUsed: 5, maxDurability: 131 },
          ],
        },
      },
      { name: 'petrified_oak_slab', diggable: true, boundingBox: 'block' },
    );
    assert.equal(petrifiedSel.action, 'equip_tool');
    assert.equal(petrifiedSel.tool.name, 'stone_pickaxe', 'petrified_oak_slab 在 MC 1.21.1 为石质台阶须用镐');
  }

  // 10b. craftItem：1.21.1 cherry_planks 排首 + 加法木板展开 + 完整主需求护卫 + async closeWindow 防崩溃
  {
    const items = [
      { id: 1, name: 'oak_log' },
      { id: 2, name: 'oak_planks' },
      { id: 3, name: 'cherry_planks' },
      { id: 4, name: 'spruce_log' },
      { id: 5, name: 'spruce_planks' },
      { id: 6, name: 'stick' },
      { id: 7, name: 'wooden_pickaxe' },
      { id: 8, name: 'birch_log' },
      { id: 9, name: 'birch_planks' },
      { id: 10, name: 'bamboo_block' },
      { id: 11, name: 'bamboo_planks' },
    ];
    const itemsByName = Object.fromEntries(items.map((x) => [x.name, x]));
    const recipes = [
      // cherry / bamboo / birch 刻意排在 oak 之前（模拟 real 1.21.1 prismarine-recipe）
      {
        result: { id: 7, metadata: null, count: 1 },
        delta: [{ id: 3, metadata: null, count: -3 }, { id: 6, metadata: null, count: -2 }],
        requiresTable: true,
      },
      {
        result: { id: 7, metadata: null, count: 1 },
        delta: [{ id: 11, metadata: null, count: -3 }, { id: 6, metadata: null, count: -2 }],
        requiresTable: true,
      },
      {
        result: { id: 7, metadata: null, count: 1 },
        delta: [{ id: 9, metadata: null, count: -3 }, { id: 6, metadata: null, count: -2 }],
        requiresTable: true,
      },
      {
        result: { id: 7, metadata: null, count: 1 },
        delta: [{ id: 2, metadata: null, count: -3 }, { id: 6, metadata: null, count: -2 }],
        requiresTable: true,
      },
      {
        result: { id: 2, metadata: null, count: 4 },
        delta: [{ id: 1, metadata: null, count: -1 }],
        requiresTable: false,
      },
      {
        result: { id: 5, metadata: null, count: 4 },
        delta: [{ id: 4, metadata: null, count: -1 }],
        requiresTable: false,
      },
      {
        result: { id: 9, metadata: null, count: 4 },
        delta: [{ id: 8, metadata: null, count: -1 }],
        requiresTable: false,
      },
      {
        result: { id: 11, metadata: null, count: 2 },
        delta: [{ id: 10, metadata: null, count: -1 }],
        requiresTable: false,
      },
      {
        result: { id: 6, metadata: null, count: 4 },
        delta: [{ id: 3, metadata: null, count: -2 }],
        requiresTable: false,
      },
      {
        result: { id: 6, metadata: null, count: 4 },
        delta: [{ id: 11, metadata: null, count: -2 }],
        requiresTable: false,
      },
      {
        result: { id: 6, metadata: null, count: 4 },
        delta: [{ id: 9, metadata: null, count: -2 }],
        requiresTable: false,
      },
      {
        result: { id: 6, metadata: null, count: 4 },
        delta: [{ id: 2, metadata: null, count: -2 }],
        requiresTable: false,
      },
      {
        result: { id: 6, metadata: null, count: 4 },
        delta: [{ id: 5, metadata: null, count: -2 }],
        requiresTable: false,
      },
    ];
    const bag = [{ name: 'oak_log', count: 2, type: 1 }];
    const countOf = (id) =>
      bag.filter((x) => x.type === id).reduce((s, x) => s + x.count, 0);
    const botCraft = {
      entity: { position: { x: 0, y: 64, z: 0 } },
      heldItem: null,
      registry: { items: Object.fromEntries(items.map((x) => [x.id, x])), itemsByName },
      inventory: {
        items: () => bag,
        count: (id) => countOf(id),
        emptySlotCount: () => 30,
      },
      blockAt: (pos) =>
        Math.floor(pos.x) === 1 && Math.floor(pos.y) === 64 && Math.floor(pos.z) === 0
          ? { name: 'crafting_table', diggable: true, boundingBox: 'block' }
          : { name: 'air', diggable: false, boundingBox: 'empty' },
      recipesAll: (itemId, _m, table) =>
        recipes.filter((r) => r.result.id === itemId && (!r.requiresTable || Boolean(table))),
      recipesFor: (itemId, _m, minCount, table) =>
        recipes.filter((r) => {
          if (r.result.id !== itemId || (r.requiresTable && !table)) return false;
          const times = Math.ceil((minCount ?? 1) / r.result.count);
          return r.delta.every((d) => countOf(d.id) + d.count * times >= 0);
        }),
      craft: async (r, times = 1) => {
        for (const d of r.delta) {
          if (d.count >= 0) continue;
          let need = -d.count * times;
          for (let i = bag.length - 1; i >= 0 && need > 0; i -= 1) {
            if (bag[i].type !== d.id) continue;
            const take = Math.min(bag[i].count, need);
            bag[i].count -= take;
            need -= take;
            if (bag[i].count <= 0) bag.splice(i, 1);
          }
          if (need > 0) throw new Error('missing');
        }
        const outItem = items.find((x) => x.id === r.result.id);
        const existing = bag.find((x) => x.type === r.result.id);
        const add = r.result.count * times;
        if (existing) existing.count += add;
        else bag.push({ name: outItem.name, count: add, type: outItem.id });
      },
    };
    const rOak = await craftItem(botCraft)(
      { itemName: 'wooden_pickaxe', count: 1, autoExpandBase: true, tablePos: { x: 1, y: 64, z: 0 } },
      { remainingMs: 4000, now: Date.now(), resolveEntityPosition: () => null, checkAlive: () => ({ ok: true }) },
    );
    assert.equal(rOak.outcome, 'success', `oak_log:2 + cherry_planks 排首必须成功: ${JSON.stringify(rOak)}`);
    assert.equal(countOf(7), 1);

    // 保留木板护卫测试：oak_planks: 3 + spruce_log: 1 不得消耗 oak_planks 导致木镐材料不足
    bag.length = 0;
    bag.push({ name: 'oak_planks', count: 3, type: 2 }, { name: 'spruce_log', count: 1, type: 4 });
    const rReserve = await craftItem(botCraft)(
      { itemName: 'wooden_pickaxe', count: 1, autoExpandBase: true, tablePos: { x: 1, y: 64, z: 0 } },
      { remainingMs: 4000, now: Date.now(), resolveEntityPosition: () => null, checkAlive: () => ({ ok: true }) },
    );
    assert.equal(rReserve.outcome, 'success', `oak_planks:3 + spruce_log:1 应改拆云杉做木棍: ${JSON.stringify(rReserve)}`);

    // R2 回归（盲审席A P1）：初始无 birch_planks（birch_log:1 + oak_planks:2）或部分有 bamboo_planks（bamboo_planks:2 + bamboo_block:1 + oak_planks:2）
    bag.length = 0;
    bag.push({ name: 'birch_log', count: 1, type: 8 }, { name: 'oak_planks', count: 2, type: 2 });
    const rBirchReserve = await craftItem(botCraft)(
      { itemName: 'wooden_pickaxe', count: 1, autoExpandBase: true, tablePos: { x: 1, y: 64, z: 0 } },
      { remainingMs: 4000, now: Date.now(), resolveEntityPosition: () => null, checkAlive: () => ({ ok: true }) },
    );
    assert.equal(rBirchReserve.outcome, 'success', `birch_log:1+oak_planks:2 Step3 不得误烧白桦木板: ${JSON.stringify(rBirchReserve)}`);

    bag.length = 0;
    bag.push(
      { name: 'bamboo_planks', count: 2, type: 11 },
      { name: 'bamboo_block', count: 1, type: 10 },
      { name: 'oak_planks', count: 2, type: 2 },
    );
    const rBambooReserve = await craftItem(botCraft)(
      { itemName: 'wooden_pickaxe', count: 1, autoExpandBase: true, tablePos: { x: 1, y: 64, z: 0 } },
      { remainingMs: 4000, now: Date.now(), resolveEntityPosition: () => null, checkAlive: () => ({ ok: true }) },
    );
    assert.equal(rBambooReserve.outcome, 'success', `bamboo_planks:2+bamboo_block:1+oak_planks:2 不得误烧竹木板: ${JSON.stringify(rBambooReserve)}`);

    // closeWindow 异步拒绝在超时/中断时不抛出 UnhandledPromiseRejection
    let closedWin = false;
    const botRejectClose = {
      ...botCraft,
      currentWindow: { id: 99 },
      craft: () => new Promise(() => {}),
      closeWindow: () => {
        closedWin = true;
        return Promise.reject(new Error('interrupted'));
      },
    };
    bag.length = 0;
    bag.push({ name: 'oak_planks', count: 3, type: 2 }, { name: 'stick', count: 2, type: 6 });
    const rClose = await craftItem(botRejectClose)(
      { itemName: 'wooden_pickaxe', count: 1, tablePos: { x: 1, y: 64, z: 0 } },
      { remainingMs: 80, now: Date.now(), resolveEntityPosition: () => null, checkAlive: () => ({ ok: true }) },
    );
    assert.equal(rClose.outcome, 'timeout');
    assert.equal(closedWin, true);

    // placeBlock 返回 position 字段
    const pbRes = await placeBlock({
      entity: { position: { x: 0, y: 64, z: 0 } },
      heldItem: { name: 'crafting_table', count: 1 },
      placed: false,
      blockAt(p) {
        if (Math.floor(p.y) === 63) return { name: 'stone', diggable: true, boundingBox: 'block' };
        if (Math.floor(p.x) === 2 && Math.floor(p.y) === 64 && Math.floor(p.z) === 0) {
          return this.placed
            ? { name: 'crafting_table', diggable: true, boundingBox: 'block' }
            : { name: 'air', diggable: false, boundingBox: 'empty' };
        }
        return { name: 'air', diggable: false, boundingBox: 'empty' };
      },
      async placeBlock() { this.placed = true; },
      async waitForTicks() {},
      chat() {},
      entityById: () => null,
      itemByName: () => null,
      async dig() {},
      async attack() {},
      async equip() {},
    })({ placePos: { x: 2, y: 64, z: 0 } }, { remainingMs: 3000, now: Date.now(), resolveEntityPosition: () => null, checkAlive: () => ({ ok: true }) });
    assert.equal(pbRes.outcome, 'success');
    assert.deepEqual(pbRes.output.position, { x: 2, y: 64, z: 0 });
  }

  // 10c. eatFood 超时/中断必须调用 deactivateItem
  {
    let eatDeactivated = 0;
    const eatRes = await eatFood({
      entity: { position: { x: 0, y: 64, z: 0 } },
      heldItem: { name: 'iron_pickaxe', count: 1 },
      food: 8,
      inventory: { items: () => [{ name: 'bread', count: 1 }, { name: 'iron_pickaxe', count: 1 }] },
      itemByName: (n) => ({ name: n, count: 1 }),
      async equip() {},
      consume: () => new Promise(() => {}),
      deactivateItem() { eatDeactivated += 1; },
      blockAt: () => null,
      entityById: () => null,
      async dig() {},
      async placeBlock() {},
      async attack() {},
      async waitForTicks() {},
      chat() {},
    })({}, { remainingMs: 500, now: Date.now(), resolveEntityPosition: () => null, checkAlive: () => ({ ok: true }) });
    assert.equal(eatRes.outcome, 'timeout');
    assert.equal(eatDeactivated, 1, 'eatFood 超时必须调用 deactivateItem');
  }

  // 10d. pumpReflex 敌对退出近距圈时即使 player 在场也必须清除 on-threat-nearby
  {
    let fakeNow = 10_000;
    let zombieDist = 6;
    let includeSecondZombie = false;
    const channels = new McReflexChannels();
    const engine = new ReflexEngine({
      channels: channels.channels(),
      candidates: channels.candidateMap(),
    });
    const lastHealth = new Map();
    const lastThreats = new Map();
    const damageMarkers = new Map();
    const callPump = () =>
      pumpReflex('ent_pump', {
        connectionOf: () => ({
          observe: async () => {
            const list = [
              { handle: 'p1', displayName: 'Steve', category: 'player', position: { x: 5, y: 64, z: 0 }, distance: 5 },
              { handle: 'z1', displayName: 'Zombie', category: 'hostileMob', position: { x: zombieDist, y: 64, z: 0 }, distance: zombieDist },
            ];
            if (includeSecondZombie) {
              list.push({ handle: 'z2', displayName: 'Zombie', category: 'hostileMob', position: { x: 4, y: 64, z: 0 }, distance: 4 });
            }
            return list;
          },
          vitals: () => ({ health: 20, food: 20, airborne: false, position: { x: 0, y: 64, z: 0 } }),
        }),
        haltBarrierFor: () => ({ isHalted: false }),
        reflex: channels,
        engineFor: () => engine,
        resolveEntityPosition: () => null,
        now: () => fakeNow,
        lastHealth,
        lastThreats,
        damageMarkers,
        hostileNearbyRadius: 8,
      });

    const f1 = await callPump();
    assert.ok(f1.some((f) => f.channel.id === 'on-threat-nearby'));
    // 两怪一走一留时不得提前清空
    includeSecondZombie = true;
    await callPump();
    includeSecondZombie = false;
    await callPump();
    fakeNow += 5000;
    const fStillLatched = await callPump();
    assert.equal(fStillLatched.some((f) => f.channel.id === 'on-threat-nearby'), false);

    // 全部怪退到 10 格外（超过 8 格阈值），但 player 仍在场
    zombieDist = 10;
    fakeNow += 1000;
    await callPump();
    // 过 exitHold + cooldown 后怪物重新靠近应再次触发
    fakeNow += 20_000;
    zombieDist = 5;
    const f2 = await callPump();
    assert.ok(f2.some((f) => f.channel.id === 'on-threat-nearby'), '怪物退场再返场必须可重触发');
  }

  // 10e. 行为脚本契约与 McNarrativeTracker 分支
  {
    const builtins = new Map(loadBuiltinBehaviors().map((b) => [b.name, b.code]));
    const runner = new WorkerScriptRunner();

    // craft_item missing_ingredients 不误建工作台
    let placedTableCount = 0;
    const missingBridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        findPlayer: async () => ({ found: false }),
        findEntity: async () => ({ found: false }),
        findBlock: async () => ({ found: false }),
        vitals: async () => ({ health: 20, food: 20, position: { x: 0, y: 64, z: 0 } }),
        findSafeSpot: async () => ({ found: true, position: { x: 2, y: 64, z: 0 } }),
        findUtilityBlock: async () => ({ found: false }),
        inventory: async () => ({ readable: true, emptySlots: 20, items: [{ name: 'oak_log', count: 2 }], tools: [] }),
      },
      actions: {
        moveNear: async () => ({ ok: true }),
        follow: async () => ({ ok: true }),
        lookAt: async () => ({ ok: true }),
        stepBack: async () => ({ ok: true }),
        dig: async () => ({ ok: true }),
        place: async () => { placedTableCount += 1; return { ok: true }; },
        equip: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
        craft: async () => ({
          ok: false,
          outcome: 'failure',
          reason: 'missing_ingredients',
          needsTable: true,
          missing: [{ item: 'iron_ingot', needed: 3, have: 0, missing: 3 }],
        }),
      },
    };
    const rCraftMissing = await runner.start(builtins.get('craft_item'), { itemName: 'iron_pickaxe' }, missingBridge, { timeoutMs: 2000 }).done;
    assert.equal(rCraftMissing.output.ok, false);
    assert.equal(rCraftMissing.output.reason, 'missing_ingredients');
    assert.equal(placedTableCount, 0, '缺铁锭时不得误用原木制作工作台');

    // gather targetCount: 0 满袋即停（inventory_low）
    const gatherLowBridge = {
      sense: {
        observe: async () => ({ entities: [], nearbyBlocks: [] }),
        findPlayer: async () => ({ found: false }),
        findEntity: async () => ({ found: false }),
        findBlock: async () => ({ found: false }),
        vitals: async () => ({ health: 20, food: 20, position: { x: 0, y: 64, z: 0 } }),
        findSafeSpot: async () => ({ found: false }),
        findUtilityBlock: async () => ({ found: false }),
        inventory: async () => ({ readable: true, emptySlots: 1, items: [], tools: [] }),
      },
      actions: {
        moveNear: async () => ({ ok: true }),
        follow: async () => ({ ok: true }),
        lookAt: async () => ({ ok: true }),
        stepBack: async () => ({ ok: true }),
        dig: async () => ({ ok: true }),
        place: async () => ({ ok: true }),
        equip: async () => ({ ok: true }),
        stopMove: async () => ({ ok: true }),
      },
    };
    const rGatherLow = await runner.start(builtins.get('gather'), { targetCount: 0, minEmptySlots: 2 }, gatherLowBridge, { timeoutMs: 2000 }).done;
    assert.equal(rGatherLow.status, 'completed');
    assert.equal(rGatherLow.output.reason, 'inventory_low');

    // equip_item invalid_destination
    const rEqBad = await runner.start(
      builtins.get('equip_item'),
      { itemName: 'stone_pickaxe', destination: 'backpack' },
      gatherLowBridge,
      { timeoutMs: 2000 },
    ).done;
    assert.equal(rEqBad.output.ok, false);
    assert.equal(rEqBad.output.reason, 'invalid_destination');

    // collect_drops 默认与非法 safeHostileRadius(NaN/''/false) 回落 0 不被附近怪拦截；显式 safeHostileRadius: 6 仍按 hostile_nearby 避让
    const collectDropsMod = await importDist('builtin-behaviors/collect_drops.js');
    const rDropNaN = await collectDropsMod.run(
      {
        aborted: false,
        sense: {
          ...gatherLowBridge.sense,
          inventory: async () => ({ readable: true, emptySlots: 10, items: [], tools: [] }),
          findEntity: async (args) =>
            args?.category === 'hostileMob'
              ? { found: true, handle: 'z1', name: 'Zombie', distance: 4 }
              : { found: false },
        },
        actions: gatherLowBridge.actions,
        sleep: async () => true,
      },
      { safeHostileRadius: Number.NaN },
    );
    assert.equal(rDropNaN.reason, 'no_drops_nearby');

    for (const badRadius of ['', false]) {
      const rDropBadType = await collectDropsMod.run(
        {
          aborted: false,
          sense: {
            ...gatherLowBridge.sense,
            inventory: async () => ({ readable: true, emptySlots: 10, items: [], tools: [] }),
            findEntity: async (args) =>
              args?.category === 'hostileMob'
                ? { found: true, handle: 'z1', name: 'Zombie', distance: 4 }
                : { found: false },
          },
          actions: gatherLowBridge.actions,
          sleep: async () => true,
        },
        { safeHostileRadius: badRadius },
      );
      assert.equal(rDropBadType.reason, 'no_drops_nearby', `safeHostileRadius=${String(badRadius)} 应安全回落 0`);
    }

    const rDropExplicitHostile = await collectDropsMod.run(
      {
        aborted: false,
        sense: {
          ...gatherLowBridge.sense,
          inventory: async () => ({ readable: true, emptySlots: 10, items: [], tools: [] }),
          findEntity: async (args) =>
            args?.category === 'hostileMob'
              ? { found: true, handle: 'z1', name: 'Zombie', distance: 4 }
              : { found: false },
        },
        actions: gatherLowBridge.actions,
        sleep: async () => true,
      },
      { safeHostileRadius: 6 },
    );
    assert.equal(rDropExplicitHostile.reason, 'hostile_nearby');
    assert.equal(rDropExplicitHostile.status, 'hostile-nearby');

    let dropMoveCalls = 0;
    const rDropFailMove = await runner.start(
      builtins.get('collect_drops'),
      { safeHostileRadius: 0 },
      {
        ...gatherLowBridge,
        sense: {
          ...gatherLowBridge.sense,
          inventory: async () => ({ readable: true, emptySlots: 10, items: [], tools: [] }),
          findEntity: async () =>
            dropMoveCalls === 0
              ? { found: true, handle: 'd1', name: 'item', itemName: 'oak_log', itemCount: 1, position: { x: 4, y: 64, z: 0 } }
              : { found: false },
          observe: async () => ({ entities: [], nearbyBlocks: [] }),
        },
        actions: {
          ...gatherLowBridge.actions,
          moveNear: async () => {
            dropMoveCalls += 1;
            return { ok: false, outcome: 'failure', reason: 'no_path' };
          },
        },
      },
      { timeoutMs: 2000 },
    ).done;
    assert.equal(rDropFailMove.output.collected, 0, 'moveNear 失败时即便实体随后消失也不得计入 collected');
    assert.equal(rDropFailMove.output.status, 'unreachable');
    assert.equal(rDropFailMove.output.reason, 'no_path');

    // McNarrativeTracker collect-drops 各终态语义
    const nar = new McNarrativeTracker();
    const cases = [
      [{ status: 'collected', collected: 2 }, 'succeeded', '捡完了'],
      [{ status: 'partial', collected: 1 }, 'succeeded', '先捡了 1 处'],
      [{ status: 'no-drops', collected: 0 }, 'failed', '没有发现掉落物'],
      [{ status: 'pickup-blocked', collected: 0 }, 'failed', '背包满了'],
      [{ status: 'unreachable', collected: 0 }, 'failed', '路被挡住没过去'],
      [{ status: 'hostile-nearby', collected: 0 }, 'aborted', '危险生物'],
    ];
    for (const [idx, [output, state, expectSub]] of cases.entries()) {
      const nowMs = 1000 + idx * 60_000;
      const ev = nar.recordActivityOutcome({
        entityId: `ent_drop_${idx}`,
        behaviorName: 'collect_drops',
        state,
        output,
        nowMs,
        occurredAt: new Date(nowMs).toISOString(),
      });
      assert.ok(ev !== null && ev.text.includes(expectSub), `${JSON.stringify(output)} -> ${ev?.text}`);
    }
  }
});

// ---- 11. 真实 CharacterRuntime 完整端到端（含满包挖草禁扔工具、同名损坏/健康工具区分、place 装备失败拦截、六大行动真实穿沙箱与 24 格 gather）----
await test('11. 真实 CharacterRuntime E2E：满包禁 unequip、同名护具、auto-eat 互斥、ensure_tools/craft_item/place_utility/equip_item/collect_drops/gather', async () => {
  const mcItems = [
    { id: 1, name: 'oak_log', maxDurability: undefined },
    { id: 2, name: 'oak_planks', maxDurability: undefined },
    { id: 3, name: 'stick', maxDurability: undefined },
    { id: 4, name: 'crafting_table', maxDurability: undefined },
    { id: 5, name: 'wooden_pickaxe', maxDurability: 59 },
    { id: 6, name: 'cobblestone', maxDurability: undefined },
    { id: 7, name: 'stone_pickaxe', maxDurability: 131 },
    { id: 8, name: 'iron_pickaxe', maxDurability: 250 },
    { id: 9, name: 'furnace', maxDurability: undefined },
    { id: 10, name: 'chest', maxDurability: undefined },
    { id: 11, name: 'bread', maxDurability: undefined },
  ];
  const byId = Object.fromEntries(mcItems.map((x) => [x.id, x]));
  const byName = Object.fromEntries(mcItems.map((x) => [x.name, x]));
  const recipes = [
    // cherry 缺失不参与此合成，但保留多配方排序
    { result: { id: 2, metadata: null, count: 4 }, delta: [{ id: 1, metadata: null, count: -1 }], requiresTable: false },
    { result: { id: 3, metadata: null, count: 4 }, delta: [{ id: 2, metadata: null, count: -2 }], requiresTable: false },
    { result: { id: 4, metadata: null, count: 1 }, delta: [{ id: 2, metadata: null, count: -4 }], requiresTable: false },
    { result: { id: 5, metadata: null, count: 1 }, delta: [{ id: 2, metadata: null, count: -3 }, { id: 3, metadata: null, count: -2 }], requiresTable: true },
    { result: { id: 7, metadata: null, count: 1 }, delta: [{ id: 6, metadata: null, count: -3 }, { id: 3, metadata: null, count: -2 }], requiresTable: true },
    { result: { id: 9, metadata: null, count: 1 }, delta: [{ id: 6, metadata: null, count: -8 }], requiresTable: true },
    { result: { id: 10, metadata: null, count: 1 }, delta: [{ id: 2, metadata: null, count: -8 }], requiresTable: true },
  ];

  // Phase A: CharacterRuntime 满包 dig + 同名工具 + place 装备失败 + auto-eat 手部互斥
  {
    const bot = new EventEmitter();
    let unequipCalls = 0;
    let tossCalls = 0;
    let placeBlockCalls = 0;
    let consumeCalls = 0;
    let closeWindowCalls = 0;
    const equippedLog = [];
    const lowPick = { name: 'iron_pickaxe', count: 1, slot: 3, type: 8, durabilityUsed: 248, maxDurability: 250, enchants: { enchantments: [{ id: 'efficiency', lvl: 2 }] } };
    const healthyPick = { name: 'iron_pickaxe', count: 1, slot: 5, type: 8, durabilityUsed: 10, maxDurability: 250 };
    const bag = [
      lowPick,
      healthyPick,
      { name: 'bread', count: 2, slot: 6, type: 11 },
      ...Array.from({ length: 33 }, (_, i) => ({ name: 'cobblestone', count: 64, slot: 10 + i, type: 6 })),
    ];
    bot.entity = { id: 1, position: new Vec3(0, 64, 0), yaw: 0, pitch: 0 };
    bot.health = 20;
    bot.food = 8; // 低饱食
    bot.physics = { gravity: 0.08 };
    bot.players = {};
    bot.heldItem = lowPick;
    bot.registry = { items: byId, itemsByName: byName };
    bot.inventory = {
      items: () => bag,
      emptySlotCount: () => 0,
      count: (id) => bag.filter((x) => x.type === id).reduce((s, x) => s + x.count, 0),
    };
    bot.itemByName = (n) => bag.find((x) => x.name === n) ?? null;
    bot.equip = async (it, dest) => {
      equippedLog.push({ name: it.name, slot: it.slot, dest });
      bot.heldItem = it;
    };
    bot.unequip = async () => { unequipCalls += 1; };
    bot.tossStack = async () => { tossCalls += 1; };
    bot.consume = async () => { consumeCalls += 1; bot.food = 20; };
    bot.lookAt = async () => {};
    bot.dig = async (blk) => {
      // 模拟挖掘耗时期间触发一次 perception poll，校验不会并发触发 auto-eat 抢手
      await new Promise((r) => setTimeout(r, 80));
      blocks.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, { name: 'air', diggable: false, boundingBox: 'empty' });
    };
    bot.placeBlock = async () => { placeBlockCalls += 1; };
    bot.currentWindow = null;
    bot.closeWindow = () => {
      closeWindowCalls += 1;
      bot.currentWindow = null;
      return Promise.reject(new Error('interrupted'));
    };
    bot.recipesAll = (itemId, _m, table) =>
      recipes.filter((r) => r.result.id === itemId && (!r.requiresTable || Boolean(table)));
    bot.recipesFor = (itemId, _m, minCount, table) =>
      recipes.filter((r) => {
        if (r.result.id !== itemId || (r.requiresTable && !table)) return false;
        const times = Math.ceil((minCount ?? 1) / r.result.count);
        return r.delta.every((d) => bag.filter((x) => x.type === d.id).reduce((s, x) => s + x.count, 0) + d.count * times >= 0);
      });
    bot.craft = async () => {
      bot.currentWindow = { id: 77 };
      await new Promise(() => {});
    };
    const blocks = new Map([
      ['1,64,0', { name: 'short_grass', diggable: true, boundingBox: 'empty', position: new Vec3(1, 64, 0) }],
      ['0,64,1', { name: 'diamond_ore', diggable: true, boundingBox: 'block', position: new Vec3(0, 64, 1) }],
      ['-1,64,0', { name: 'dirt', diggable: true, boundingBox: 'block', position: new Vec3(-1, 64, 0) }],
      ['0,63,2', { name: 'stone', diggable: true, boundingBox: 'block', position: new Vec3(0, 63, 2) }],
      ['0,64,2', { name: 'air', diggable: false, boundingBox: 'empty', position: new Vec3(0, 64, 2) }],
    ]);
    bot.blockAt = (pos) => {
      const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
      return blocks.get(key) ?? { name: 'air', diggable: false, boundingBox: 'empty', position: new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)) };
    };
    bot.entities = { '1': { id: 1, type: 'player', name: 'arona', position: new Vec3(0, 64, 0) } };
    bot.quit = () => {};
    bot.once = (ev, cb) => {
      EventEmitter.prototype.once.call(bot, ev, cb);
      if (ev === 'spawn') queueMicrotask(() => cb());
    };

    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'arona', offlineMode: true, viewDistance: 32 },
      async () => bot,
    );
    await conn.connect();
    const tmpRoot = join(rootDir, 'tmp', 'p01-runtime-e2e-a');
    rmSync(tmpRoot, { recursive: true, force: true });
    const scriptRunner = new WorkerScriptRunner();
    const scriptStore = new BehaviorScriptStore({
      dataDir: tmpRoot,
      builtins: loadBuiltinBehaviors(),
      validator: scriptRunner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const rt = new CharacterRuntime({
      entityId: 'ent_e2e_a',
      username: 'arona',
      connection: conn,
      haltBarrier: new PerEntityHaltBarrier('ent_e2e_a'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner,
      scriptStore,
      defaultViewDistance: 32,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 8000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 250,
      now: () => Date.now(),
    });
    try {
      await rt.replaceBehavior(
        'mine_visible_block',
        `export const meta = { name: 'mine_visible_block', description: 'dig/place safety probe', params: {} };
         export async function run(api) {
           const dDiamond = await api.actions.dig({ position: { x: 0, y: 64, z: 1 } });
           const dGrass = await api.actions.dig({ position: { x: 1, y: 64, z: 0 } });
           const pFail = await api.actions.place({ position: { x: 0, y: 64, z: 2 }, itemName: 'furnace' });
           return { dDiamond, dGrass, pFail };
         }`,
        'e2e a',
      );
      await rt.runBehavior('mine_visible_block', {});
      await new Promise((r) => setTimeout(r, 40));
      await rt.pollPerceptionNow(); // 感知周期绝不静默抢手自动进食
      assert.equal(consumeCalls, 0, '感知周期不得在后台抢手自动进食');
      const dl = Date.now() + 5000;
      while (Date.now() < dl && rt.getStatus().activeBehavior !== null) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const res = rt.getStatus().recentOutcomes[0];
      assert.equal(res.status, 'completed');
      assert.equal(res.output.dDiamond.outcome, 'success');
      assert.equal(equippedLog[0].slot, 5, '同名残血/健康铁镐并存时必须装备健康的 slot 5 实例');
      assert.equal(res.output.dGrass.outcome, 'success');
      assert.equal(unequipCalls, 0, '满背包挖 short_grass 严禁调用 unequip("hand")');
      assert.equal(tossCalls, 0);
      assert.equal(res.output.pFail.outcome, 'failure', 'place 缺少指定方块时必须中止');
      assert.equal(placeBlockCalls, 0);

      // 全袋 36 格均为工具且手持受保护低耐久珍贵镐：挖 dirt 需切空手却满袋且手上是护具，必须拒绝，绝不 unequip/toss
      bag.length = 0;
      bag.push(
        lowPick,
        ...Array.from({ length: 35 }, (_, i) => ({
          name: 'diamond_sword',
          count: 1,
          slot: 10 + i,
          type: 99,
          durabilityUsed: 1559,
          maxDurability: 1561,
        })),
      );
      bot.heldItem = lowPick;
      const repAll = await rt.replaceBehavior(
        'mine_visible_block',
        `export const meta = { name: 'mine_visible_block', description: 'all-tools full bag', params: {} };
         export async function run(api) {
           return await api.actions.dig({ position: { x: -1, y: 64, z: 0 } });
         }`,
        'e2e all tools',
      );
      assert.equal(repAll.ok, true, JSON.stringify(repAll));
      const startAll = await rt.runBehavior('mine_visible_block', {});
      assert.equal(startAll.ok, true, JSON.stringify(startAll));
      const dlAllTools = Date.now() + 5000;
      while (Date.now() < dlAllTools && rt.getStatus().activeBehavior !== null) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const outsAll = rt.getStatus().recentOutcomes;
      const resAllTools = outsAll[outsAll.length - 1];
      assert.equal(resAllTools.status, 'completed');
      assert.equal(resAllTools.output.outcome, 'failure');
      assert.equal(resAllTools.output.reason, 'protected_tool_in_hand_full_inventory');
      assert.equal(unequipCalls, 0);
      assert.equal(tossCalls, 0);

      // CharacterRuntime stopBehavior 中断在途 actions.craft 时必须通过真实 createRunScopedBot 关窗且零 unhandledRejection
      bag.length = 0;
      bag.push(
        { name: 'oak_planks', count: 4, slot: 10, type: 2 },
      );
      await rt.replaceBehavior(
        'craft_item',
        `export const meta = { name: 'craft_item', description: 'craft abort window cleanup', params: {} };
         export async function run(api) {
           return await api.actions.craft({ itemName: 'crafting_table', count: 1 });
         }`,
        'e2e craft abort',
      );
      await rt.runBehavior('craft_item', {});
      const waitWin = Date.now() + 2000;
      while (Date.now() < waitWin && bot.currentWindow === null) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(bot.currentWindow !== null, 'crafting window 应已打开');
      await rt.stopBehavior('test-interrupt');
      assert.ok(closeWindowCalls >= 1, 'stopBehavior 必须安全关闭打开中的 currentWindow');
      // 等待被硬停的 craft 原语在 100ms 检查周期内完成收尾退出 #withHandAction
      await new Promise((r) => setTimeout(r, 150));

      // 显式 eat_food 仍可正常进食并恢复手持工具
      let explicitEatCalls = 0;
      bag.length = 0;
      bag.push(
        healthyPick,
        { name: 'bread', count: 2, slot: 6, type: 11 },
        { name: 'cobblestone', count: 16, slot: 10, type: 6 },
      );
      bot.heldItem = healthyPick;
      bot.food = 6;
      bot.consume = async () => {
        explicitEatCalls += 1;
        bot.food = 11;
      };
      await rt.pollPerceptionNow();
      assert.equal(explicitEatCalls, 0, 'pollPerceptionNow 不得静默进食');
      const eatRun = await rt.runBehavior('eat_food', {});
      assert.equal(eatRun.ok, true);
      const dlEat = Date.now() + 4000;
      while (Date.now() < dlEat && rt.getStatus().activeBehavior !== null) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(explicitEatCalls, 1, '显式 eat_food 必须正常进食');
      assert.equal(bot.heldItem?.name, 'iron_pickaxe', '显式 eat_food 吃完必须恢复原手持铁镐');
    } finally {
      await rt.dispose();
      await conn.disconnect();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  // Phase B: 在完整 CharacterRuntime 中真实驱动 6 个内置行动脚本端到端
  {
    const bot = new EventEmitter();
    const statePos = new Vec3(0, 64, 0);
    const bag = [
      { name: 'oak_log', count: 6, slot: 10, type: 1 },
    ];
    const blocks = new Map();
    for (let x = -4; x <= 26; x += 1) {
      for (let z = -4; z <= 4; z += 1) {
        blocks.set(`${x},63,${z}`, { name: 'stone', diggable: true, boundingBox: 'block', position: new Vec3(x, 63, z) });
        blocks.set(`${x},64,${z}`, { name: 'air', diggable: false, boundingBox: 'empty', position: new Vec3(x, 64, z) });
        blocks.set(`${x},65,${z}`, { name: 'air', diggable: false, boundingBox: 'empty', position: new Vec3(x, 65, z) });
      }
    }
    // 放一棵 20 格外的可视橡树原木（验证 findBlock / gather 支持 >16 至 24/32 格）
    blocks.set('20,64,0', { name: 'oak_log', diggable: true, boundingBox: 'block', position: new Vec3(20, 64, 0) });

    const countOf = (id) => bag.filter((x) => x.type === id).reduce((s, x) => s + x.count, 0);
    const consumeItem = (id, count) => {
      let need = count;
      for (let i = bag.length - 1; i >= 0 && need > 0; i -= 1) {
        if (bag[i].type !== id) continue;
        const take = Math.min(bag[i].count, need);
        bag[i].count -= take;
        need -= take;
        if (bag[i].count <= 0) bag.splice(i, 1);
      }
      if (need > 0) throw new Error('missing ingredient');
    };

    bot.entity = { id: 1, position: statePos, yaw: 0, pitch: 0 };
    bot.health = 20;
    bot.food = 20;
    bot.physics = { gravity: 0.08 };
    bot.players = {};
    bot.heldItem = null;
    bot.registry = { items: byId, itemsByName: byName };
    bot.inventory = {
      items: () => bag,
      emptySlotCount: () => Math.max(0, 36 - bag.length),
      count: (id) => countOf(id),
    };
    bot.itemByName = (n) => bag.find((x) => x.name === n) ?? null;
    bot.equip = async (it) => { bot.heldItem = it; };
    bot.lookAt = async () => {};
    bot.look = async () => {};
    bot.clearControlStates = () => {};
    bot.setControlState = () => {};
    bot.waitForTicks = async () => {};
    bot.blockAt = (pos) => {
      const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
      return blocks.get(key) ?? { name: 'air', diggable: false, boundingBox: 'empty', position: new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)) };
    };
    bot.placeBlock = async (refBlock, faceVec) => {
      const px = refBlock.position.x + faceVec.x;
      const py = refBlock.position.y + faceVec.y;
      const pz = refBlock.position.z + faceVec.z;
      const heldName = bot.heldItem?.name;
      if (!heldName) throw new Error('no held item');
      const itemMeta = byName[heldName];
      consumeItem(itemMeta.id, 1);
      blocks.set(`${px},${py},${pz}`, { name: heldName, diggable: true, boundingBox: 'block', position: new Vec3(px, py, pz) });
    };
    bot.dig = async (blk) => {
      const k = `${blk.position.x},${blk.position.y},${blk.position.z}`;
      const name = blk.name;
      blocks.set(k, { name: 'air', diggable: false, boundingBox: 'empty', position: new Vec3(blk.position.x, blk.position.y, blk.position.z) });
      const meta = byName[name];
      if (meta) {
        const existing = bag.find((x) => x.type === meta.id);
        if (existing) existing.count += 1;
        else bag.push({ name, count: 1, slot: 20 + bag.length, type: meta.id });
      }
    };
    bot.recipesAll = (itemId, _m, table) =>
      recipes.filter((r) => r.result.id === itemId && (!r.requiresTable || Boolean(table)));
    bot.recipesFor = (itemId, _m, minCount, table) =>
      recipes.filter((r) => {
        if (r.result.id !== itemId || (r.requiresTable && !table)) return false;
        const times = Math.ceil((minCount ?? 1) / r.result.count);
        return r.delta.every((d) => countOf(d.id) + d.count * times >= 0);
      });
    bot.craft = async (r, times = 1) => {
      for (const d of r.delta) {
        if (d.count < 0) consumeItem(d.id, -d.count * times);
      }
      const meta = byId[r.result.id];
      const add = r.result.count * times;
      const existing = bag.find((x) => x.type === meta.id);
      if (existing) existing.count += add;
      else bag.push({ name: meta.name, count: add, slot: 20 + bag.length, type: meta.id });
    };
    bot.entities = {
      '1': { id: 1, type: 'player', name: 'arona', position: statePos },
      '501': { id: 501, type: 'other', name: 'item', position: new Vec3(4, 64, 0), itemName: 'cobblestone', itemCount: 2 },
    };
    bot.pathfinder = {
      setGoal: () => {},
      stop: () => {},
      goto: async (goal) => {
        const gx = goal?.x ?? statePos.x;
        const gy = goal?.y ?? statePos.y;
        const gz = goal?.z ?? statePos.z;
        statePos.x = gx;
        statePos.y = gy;
        statePos.z = gz;
        if (bot.entities['501'] && Math.hypot(statePos.x - 4, statePos.z - 0) <= 1.6) {
          delete bot.entities['501'];
          const cob = bag.find((x) => x.name === 'cobblestone');
          if (cob) cob.count += 2;
        }
      },
    };
    bot.quit = () => {};
    bot.once = (ev, cb) => {
      EventEmitter.prototype.once.call(bot, ev, cb);
      if (ev === 'spawn') queueMicrotask(() => cb());
    };

    const conn = new McConnection(
      { host: '127.0.0.1', port: 25565, username: 'arona', offlineMode: true, viewDistance: 32 },
      async () => bot,
    );
    await conn.connect();
    const tmpRoot = join(rootDir, 'tmp', 'p01-runtime-e2e-b');
    rmSync(tmpRoot, { recursive: true, force: true });
    const scriptRunner = new WorkerScriptRunner();
    const scriptStore = new BehaviorScriptStore({
      dataDir: tmpRoot,
      builtins: loadBuiltinBehaviors(),
      validator: scriptRunner,
      apiReference: BEHAVIOR_API_REFERENCE,
    });
    const rt = new CharacterRuntime({
      entityId: 'ent_e2e_b',
      username: 'arona',
      connection: conn,
      cerebellumBackend: null, // pathfinder.goto mock 替身契约测试
      haltBarrier: new PerEntityHaltBarrier('ent_e2e_b'),
      reflexChannels: new McReflexChannels(),
      narrative: new McNarrativeTracker(),
      scriptRunner,
      scriptStore,
      defaultViewDistance: 32,
      speechMinIntervalMs: 0,
      behaviorTimeoutMs: 12_000,
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      damageCoalesceMs: 250,
      now: () => Date.now(),
    });
    const runAndWait = async (name, params) => {
      const start = await rt.runBehavior(name, params);
      assert.equal(start.ok, true, `${name} start failed: ${JSON.stringify(start)}`);
      const dl = Date.now() + 8000;
      while (Date.now() < dl && rt.getStatus().activeBehavior !== null) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const outcomes = rt.getStatus().recentOutcomes;
      return outcomes[outcomes.length - 1];
    };
    try {
      // 1. ensure_tools：第 1 步仅持原木 -> 自动造工作台并放置 -> 做木镐；第 2 步获圆石 -> 复用场上工作台直接升石镐
      const oEnsure1 = await runAndWait('ensure_tools', { maxUpgrades: 1 });
      assert.equal(oEnsure1.status, 'completed', JSON.stringify(oEnsure1));
      assert.equal(oEnsure1.output.ok, true, JSON.stringify(oEnsure1.output));
      assert.ok(oEnsure1.output.crafted.some((c) => c.itemName === 'wooden_pickaxe'));

      bag.push({ name: 'cobblestone', count: 16, slot: 11, type: 6 });
      const oEnsure2 = await runAndWait('ensure_tools', { maxUpgrades: 1 });
      assert.equal(oEnsure2.status, 'completed', JSON.stringify(oEnsure2));
      assert.equal(oEnsure2.output.ok, true, JSON.stringify(oEnsure2.output));
      assert.ok(oEnsure2.output.crafted.some((c) => c.itemName === 'stone_pickaxe'), '已有场上工作台时必须直接复用并升石镐');

      // 2. craft_item：复用已放置的工作台合成 furnace
      const oCraft = await runAndWait('craft_item', { itemName: 'furnace', count: 1 });
      assert.equal(oCraft.status, 'completed');
      assert.equal(oCraft.output.ok, true, JSON.stringify(oCraft.output));
      assert.equal(oCraft.output.usedTable, true);

      // 3. place_utility：安全放置刚做好的 furnace
      const oPlace = await runAndWait('place_utility', { itemName: 'furnace' });
      assert.equal(oPlace.status, 'completed');
      assert.equal(oPlace.output.ok, true, JSON.stringify(oPlace.output));

      // 4. equip_item：切换手持 wooden_pickaxe，再切换 stone_pickaxe
      const oEq = await runAndWait('equip_item', { itemName: 'stone_pickaxe', destination: 'hand' });
      assert.equal(oEq.status, 'completed');
      assert.equal(oEq.output.ok, true, JSON.stringify(oEq.output));

      // 5. collect_drops：走向 (4,64,0) 拾取掉落物并返回 status='collected'
      const oDrops = await runAndWait('collect_drops', { maxItems: 4, maxDistance: 16, safeHostileRadius: 0 });
      assert.equal(oDrops.status, 'completed');
      assert.equal(oDrops.output.ok, true, JSON.stringify(oDrops.output));
      assert.equal(oDrops.output.status, 'collected');
      assert.equal(oDrops.output.collected, 1);

      // 6. gather：在 24 格内找到 20 格外的 oak_log 并采集 1 块
      const oGather = await runAndWait('gather', {
        blockName: 'oak_log',
        targetCount: 1,
        maxDistance: 24,
        autoUpgradeTools: false,
        autoCollectDrops: false,
      });
      assert.equal(oGather.status, 'completed');
      assert.equal(oGather.output.ok, true, JSON.stringify(oGather.output));
      assert.equal(oGather.output.gathered, 1);
    } finally {
      await rt.dispose();
      await conn.disconnect();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
});

await test('9. Wave 4 背包扩展：附魔明细/重复工具独立实例/护甲/特殊装备/副手/快捷栏与满包标志', () => {
  const ench121 = extractItemEnchantments({
    name: 'diamond_pickaxe',
    count: 1,
    componentMap: new Map([
      ['enchantments', { data: { levels: { 'minecraft:silk_touch': 1, 'minecraft:efficiency': 4, unbreaking: 3 } } }],
    ]),
  });
  assert.equal(ench121.length, 3);
  assert.equal(formatEnchantmentCn('silk_touch', 1), '精准采集');
  assert.equal(formatEnchantmentCn('efficiency', 4), '效率IV');
  assert.equal(formatEnchantmentCn('unbreaking', 3), '耐久III');

  const slots = new Array(46).fill(null);
  slots[5] = { name: 'iron_helmet', count: 1, slot: 5, durabilityUsed: 50, maxDurability: 165 };
  slots[6] = { name: 'elytra', count: 1, slot: 6, durabilityUsed: 400, maxDurability: 432 };
  slots[36] = {
    name: 'iron_pickaxe',
    count: 1,
    slot: 36,
    durabilityUsed: 10,
    maxDurability: 250,
    enchants: { enchantments: [{ id: 'fortune', lvl: 2 }] },
  };
  slots[37] = {
    name: 'iron_pickaxe',
    count: 1,
    slot: 37,
    durabilityUsed: 245,
    maxDurability: 250,
  };
  slots[38] = { name: 'bow', count: 1, slot: 38, durabilityUsed: 20, maxDurability: 384 };
  slots[39] = { name: 'flint_and_steel', count: 1, slot: 39, durabilityUsed: 5, maxDurability: 64 };
  slots[45] = { name: 'totem_of_undying', count: 1, slot: 45 };
  // 塞满主背包 9..44 触发 isFull
  const items = [slots[36], slots[37], slots[38], slots[39]];
  for (let s = 9; s <= 44; s += 1) {
    if (!slots[s]) {
      slots[s] = { name: 'cobblestone', count: 64, slot: s };
      items.push(slots[s]);
    }
  }
  const fakeBot = {
    quickBarSlot: 0,
    heldItem: slots[36],
    inventory: {
      slots,
      items: () => items,
      emptySlotCount: () => 0,
    },
  };
  const inv = summarizeInventory(fakeBot);
  assert.equal(inv.isFull, true);
  assert.equal(inv.emptySlots, 0);
  const picks = inv.tools.filter((t) => t.name === 'iron_pickaxe');
  assert.equal(picks.length, 2, '两把同名铁镐不得合并隐藏残血实例');
  assert.equal(picks[0].enchantments[0].name, 'fortune');
  assert.equal(picks[1].remainingDurability, 5);
  assert.equal(inv.armor.length, 2);
  assert.ok(inv.specialGear.some((g) => g.name === 'bow'));
  assert.ok(inv.specialGear.some((g) => g.name === 'flint_and_steel'));
  assert.equal(inv.offHandItem?.name, 'totem_of_undying');
  assert.equal(inv.hotbar.length, 9);
  assert.equal(inv.hotbar[0].selected, true);
  assert.equal(inv.hotbar[0].name, 'iron_pickaxe');
});

await test('批 3B 回归：eatFood 药水/生肉放宽(A15)、剪刀/锄/剑/铁镐优先(A18/B6/B7/B8) 与工作台眼高(A18)', async () => {
  const ctx = () => ({ remainingMs: 5000, now: Date.now(), checkAlive: () => ({ ok: true }) });
  const bag = [
    { name: 'potion', count: 1 },
    { name: 'suspicious_stew', count: 1 },
    { name: 'beef', count: 2 },
    { name: 'obsidian_apple_custom', count: 1 },
  ];
  const eBot = {
    health: 10,
    food: 20,
    heldItem: { name: 'stone_pickaxe', count: 1 },
    registry: { foodsByName: { obsidian_apple_custom: { id: 999, name: 'obsidian_apple_custom' } } },
    inventory: { items: () => bag },
    itemByName: (n) => bag.find((x) => x.name === n && x.count > 0) ?? null,
    equip: async (it) => { eBot.heldItem = { name: it.name, count: it.count }; },
    consume: async () => {},
  };
  assert.equal((await eatFood(eBot)({ itemName: 'potion' }, ctx())).outcome, 'success', '满饱食应允许喝药水');
  assert.equal((await eatFood(eBot)({ itemName: 'suspicious_stew' }, ctx())).outcome, 'success', '满饱食应允许吃谜之炖菜');
  eBot.food = 18;
  assert.equal((await eatFood(eBot)({ itemName: 'obsidian_apple_custom' }, ctx())).outcome, 'success', 'registry.foodsByName 注册食物应可吃');

  eBot.food = 12;
  const rawAuto = await eatFood(eBot)({}, ctx());
  assert.equal(rawAuto.outcome, 'success', '血量偏低且 food=12 时应允许自动吃无害生牛肉');
  assert.equal(rawAuto.output.itemName, 'beef');

  // 工具选择：剪刀/锄/剑 + 不再强迫用木镐代替铁镐 + ignoreLowDurability / allowNonHarvestDig
  const tBot = {
    heldItem: null,
    inventory: {
      items: () => [
        { name: 'wooden_pickaxe', count: 1, durabilityUsed: 5, maxDurability: 59 },
        { name: 'iron_pickaxe', count: 1, durabilityUsed: 248, maxDurability: 250 }, // 剩 2 耐久
        { name: 'diamond_pickaxe', count: 1, durabilityUsed: 50, maxDurability: 1561 },
        { name: 'shears', count: 1, durabilityUsed: 10, maxDurability: 238 },
        { name: 'stone_hoe', count: 1, durabilityUsed: 10, maxDurability: 131 },
        { name: 'iron_sword', count: 1, durabilityUsed: 10, maxDurability: 250 },
      ],
    },
  };
  assert.equal(selectBestToolForBlock(tBot, { name: 'cobweb', diggable: true, boundingBox: 'empty' }).tool.name, 'shears');
  assert.equal(selectBestToolForBlock(tBot, { name: 'hay_block', diggable: true, boundingBox: 'block' }).tool.name, 'stone_hoe');
  assert.equal(selectBestToolForBlock(tBot, { name: 'bamboo', diggable: true, boundingBox: 'block' }).tool.name, 'iron_sword');
  assert.equal(
    selectBestToolForBlock(tBot, { name: 'stone', diggable: true, boundingBox: 'block' }).tool.name,
    'diamond_pickaxe',
    '无石镐时有铁/钻镐不再强迫切回木镐',
  );
  assert.equal(
    selectBestToolForBlock(
      { inventory: { items: () => [{ name: 'iron_pickaxe', count: 1, durabilityUsed: 248, maxDurability: 250 }] } },
      { name: 'diamond_ore', diggable: true, boundingBox: 'block' },
      { ignoreLowDurability: true },
    ).tool.name,
    'iron_pickaxe',
  );
  assert.equal(
    selectBestToolForBlock(
      { inventory: { items: () => [] } },
      { name: 'ice', diggable: true, boundingBox: 'block' },
      { allowNonHarvestDig: true },
    ).action,
    'bare_hand',
  );

  // planToolUpgrade 宽松开关 allowIronSword / allowDiamondTools / allowHoe（默认依然关闭）
  const sumAdv = summarizeInventory({
    inventory: {
      items: () => [
        { name: 'iron_pickaxe', count: 1 },
        { name: 'stone_sword', count: 1 },
        { name: 'iron_axe', count: 1 },
        { name: 'iron_shovel', count: 1 },
        { name: 'shield', count: 1 },
        { name: 'iron_ingot', count: 4 },
        { name: 'diamond', count: 6 },
        { name: 'cobblestone', count: 6 },
        { name: 'stick', count: 8 },
      ],
    },
  });
  assert.equal(planToolUpgrade(sumAdv, { hasCraftingTableInWorld: true }).action, 'up_to_date');
  assert.equal(planToolUpgrade(sumAdv, { hasCraftingTableInWorld: true, allowIronSword: true }).targetItem, 'iron_sword');
  assert.equal(planToolUpgrade(sumAdv, { hasCraftingTableInWorld: true, allowDiamondTools: true }).targetItem, 'diamond_pickaxe');
  assert.equal(planToolUpgrade(sumAdv, { hasCraftingTableInWorld: true, allowHoe: true }).targetItem, 'stone_hoe');

  // craftItem 头顶工作台按眼高算距（bot y=64，台在 x=3,y=68 -> 脚距5.41，眼距4.16）
  const craftItems = { oak_log: { id: 1, name: 'oak_log' }, oak_planks: { id: 2, name: 'oak_planks' } };
  const overheadCraftBot = {
    entity: { position: new Vec3(0.5, 64, 0.5) },
    registry: { itemsByName: craftItems, items: { 1: craftItems.oak_log, 2: craftItems.oak_planks } },
    blockAt: (v) => (v.x === 3 && v.y === 68 && v.z === 0 ? { name: 'crafting_table' } : { name: 'air' }),
    inventory: { items: () => [{ id: 1, name: 'oak_log', count: 2 }], slots: [] },
    recipesFor: (id) => (id === 2 ? [{ result: { id: 2, metadata: null, count: 4 }, delta: [{ id: 1, metadata: null, count: -1 }], requiresTable: false }] : []),
    craft: async () => {},
  };
  const overheadCraftRes = await craftItem(overheadCraftBot)(
    { itemName: 'oak_planks', count: 4, tablePos: { x: 3, y: 68, z: 0 } },
    ctx(),
  );
  assert.notEqual(overheadCraftRes.reason, 'crafting_table_too_far');
});

console.log('');
if (failures > 0) {
  console.error(`FAIL ${failures} / ${checks}`);
  process.exit(1);
}
console.log(`PASS ${checks}`);
