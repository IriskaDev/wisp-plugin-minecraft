/**
 * MC 1.21.1 SlotComponent 线协议补丁 + Mineflayer 未填充窗口关窗防清包回归测试。
 *
 * 必须以独立进程运行，确保 `minecraft-protocol` 内部的 `protocols` 编译缓存
 * 在 `installSlotComponentProtocolPatch()` 之后首次构建。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PLAY_PLAYBOOK_INDEX_MAX_CHARS, PLAY_PLAYBOOK_SECTION_MAX_CHARS } from '@wisp/play-api';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const distDir = join(rootDir, 'dist');
const importDist = (rel) => import(pathToFileURL(join(distDir, rel)).href);

const require = createRequire(import.meta.url);
const mfDir = dirname(require.resolve('mineflayer/package.json'));
const mfRequire = createRequire(join(mfDir, 'package.json'));

const minecraftData = mfRequire('minecraft-data');
const { ProtoDefCompiler } = mfRequire('protodef').Compiler;
const nbt = mfRequire('prismarine-nbt');
const compilerMinecraft = mfRequire('minecraft-protocol/src/datatypes/compiler-minecraft');
const { createDeserializer, createSerializer } = mfRequire('minecraft-protocol/src/transforms/serializer');
const inventoryPlugin = mfRequire('./lib/plugins/inventory');
const Item = mfRequire('prismarine-item')('1.21.1');

const {
  patchProtocolSlotComponentsForVersion,
  installSlotComponentProtocolPatch,
  installWindowInventorySafetyPatch,
  makeMineflayerFactory,
} = await importDist('connection/bot-session.js');
const { safeCloseWindowQuietly } = await importDist('primitives/craft.js');
const { MC_PLAYBOOK_PROVIDER } = await importDist('playbook.js');

let checks = 0;
let failures = 0;

async function test(name, fn) {
  checks += 1;
  const t0 = Date.now();
  try {
    await fn();
    console.log(`  PASS ${name}  (${Date.now() - t0}ms)`);
  } catch (err) {
    failures += 1;
    console.error(`  FAIL ${name}  (${Date.now() - t0}ms):`, err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

function writeVarInt(val) {
  const bytes = [];
  let v = val >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    bytes.push(b);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function writeF32(val) {
  const b = Buffer.alloc(4);
  b.writeFloatBE(val, 0);
  return b;
}

function findPacketId(mappings, name) {
  for (const [hex, pktName] of Object.entries(mappings)) {
    if (pktName === name) return parseInt(hex, 16);
  }
  throw new Error(`Packet ${name} not found`);
}

function compileIsolatedPlayDeserializer(protocol) {
  const compiler = new ProtoDefCompiler();
  compiler.addTypes(compilerMinecraft);
  compiler.addProtocol(protocol, ['play', 'toClient']);
  nbt.addTypesToCompiler('big', compiler);
  return compiler.compileProtoDefSync();
}

const rawMcData1211 = minecraftData('1.21.1');
const potionItemId = rawMcData1211.itemsByName.potion.id;
const codItemId = rawMcData1211.itemsByName.cod.id;
const ominousId = rawMcData1211.itemsByName.ominous_bottle.id;
const enchBookId = rawMcData1211.itemsByName.enchanted_book.id;
const toClientMap = rawMcData1211.protocol.play.toClient.types.packet[1][0].type[1].mappings;
const setSlotId = findPacketId(toClientMap, 'set_slot');
const windowItemsId = findPacketId(toClientMap, 'window_items');

// 真实 MC 1.21.1 水瓶 wire bytes（potion_contents 只有 3 个字段：potionId, customColor, customEffects，没有 customName）
const waterBottleWire = Buffer.concat([
  writeVarInt(1),
  writeVarInt(potionItemId),
  writeVarInt(1),
  writeVarInt(0),
  writeVarInt(31), // potion_contents
  Buffer.from([1]), writeVarInt(0), // potionId = Some(0 = water)
  Buffer.from([0]), // customColor = None
  writeVarInt(0), // customEffects = []
]);

const cod9Wire = Buffer.concat([
  writeVarInt(9),
  writeVarInt(codItemId),
  writeVarInt(0),
  writeVarInt(0),
]);

const ominousWire = Buffer.concat([
  writeVarInt(1),
  writeVarInt(ominousId),
  writeVarInt(1),
  writeVarInt(0),
  writeVarInt(41), // ominous_bottle_amplifier
  writeVarInt(1),
]);

const enchBookWire = Buffer.concat([
  writeVarInt(1),
  writeVarInt(enchBookId),
  writeVarInt(1),
  writeVarInt(0),
  writeVarInt(23), // stored_enchantments
  writeVarInt(1), // 1 enchantment
  writeVarInt(16), // sharpness id placeholder
  writeVarInt(3), // lvl 3
  Buffer.from([1]), // showInTooltip = true
]);

// 真实 MC 1.21.1 food component: usingConvertsTo = None (0), effects = [{ effect: { id: 19 (poison), details: ... }, probability: 0.6 }]
const customFoodWire = Buffer.concat([
  writeVarInt(1),
  writeVarInt(codItemId),
  writeVarInt(1),
  writeVarInt(0),
  writeVarInt(20), // food
  writeVarInt(2), // nutrition
  writeF32(0.4), // saturationModifier
  Buffer.from([0]), // canAlwaysEat = false
  writeF32(1.6), // secondsToEat
  Buffer.from([0]), // usingConvertsTo = None (Optional<ItemStack>)
  writeVarInt(1), // effects length = 1
  writeVarInt(19), // MobEffectInstance id
  writeVarInt(0), // amplifier
  writeVarInt(100), // duration
  Buffer.from([0]), // ambient
  Buffer.from([1]), // showParticles
  Buffer.from([1]), // showIcon
  Buffer.from([0]), // hiddenEffect = None
  writeF32(0.6), // probability
]);

const setSlotWaterBottlePkt = Buffer.concat([
  writeVarInt(setSlotId),
  Buffer.from([0]), // windowId = 0
  writeVarInt(1), // stateId = 1
  Buffer.from([0, 21]), // slot = 21
  waterBottleWire,
]);

const windowItemsSlots = [];
for (let i = 0; i < 36; i += 1) {
  if (i === 16) windowItemsSlots.push(waterBottleWire);
  else if (i === 17) windowItemsSlots.push(cod9Wire);
  else if (i === 21) windowItemsSlots.push(ominousWire);
  else if (i === 29) windowItemsSlots.push(enchBookWire);
  else if (i === 30) windowItemsSlots.push(customFoodWire);
  else windowItemsSlots.push(writeVarInt(0));
}
const windowItemsPkt = Buffer.concat([
  writeVarInt(windowItemsId),
  Buffer.from([1]), // windowId = 1
  writeVarInt(2), // stateId = 2
  writeVarInt(36),
  ...windowItemsSlots,
  writeVarInt(0), // carriedItem = empty
]);

console.log('=== mc-1211-slot-and-window-safety ===');

await test('1. 克隆 1.21.1 协议：补丁前水瓶 set_slot / window_items 复现 PartialReadError，补丁后全通过且幂等', () => {
  const cloned = structuredClone(rawMcData1211.protocol);
  const unpatchedProto = compileIsolatedPlayDeserializer(cloned);

  assert.throws(
    () => unpatchedProto.parsePacketBuffer('packet', setSlotWaterBottlePkt),
    (err) => err?.partialReadError === true,
    '未打补丁前 1.21.1 水瓶 set_slot 必须触发 PartialReadError',
  );
  assert.throws(
    () => unpatchedProto.parsePacketBuffer('packet', windowItemsPkt),
    (err) => err?.partialReadError === true,
    '未打补丁前 1.21.1 含水瓶 window_items 必须触发 PartialReadError',
  );

  const first = patchProtocolSlotComponentsForVersion(cloned, '1.21.1');
  assert.equal(first.patchedPotionContents, true);
  assert.equal(first.patchedFood, true);

  const second = patchProtocolSlotComponentsForVersion(cloned, '1.21.1');
  assert.equal(second.patchedPotionContents, false);
  assert.equal(second.patchedFood, false);

  const patchedProto = compileIsolatedPlayDeserializer(cloned);
  const parsedSet = patchedProto.parsePacketBuffer('packet', setSlotWaterBottlePkt);
  assert.equal(parsedSet.metadata.size, setSlotWaterBottlePkt.length);
  assert.equal(parsedSet.data.name, 'set_slot');

  const parsedWin = patchedProto.parsePacketBuffer('packet', windowItemsPkt);
  assert.equal(parsedWin.metadata.size, windowItemsPkt.length);
  assert.equal(parsedWin.data.name, 'window_items');
  assert.equal(parsedWin.data.params.items[17].itemId, codItemId);
  assert.equal(parsedWin.data.params.items[17].itemCount, 9);
});

await test('2. installSlotComponentProtocolPatch 后真实 minecraft-protocol 1.21.1 收发往返零字节错位', () => {
  const patchedVers = installSlotComponentProtocolPatch(['1.20.5', '1.20.6', '1.21', '1.21.1']);
  assert.ok(
    patchedVers.includes('1.21') || patchedVers.includes('1.21.1'),
    `应包含 1.21 或 1.21.1（二者共享 pc/1.21.1 protocol 对象），实际 ${JSON.stringify(patchedVers)}`,
  );

  const deser = createDeserializer({ isServer: false, version: '1.21.1', state: 'play' });
  const parsedSet = deser.parsePacketBuffer(setSlotWaterBottlePkt);
  assert.equal(parsedSet.metadata.size, setSlotWaterBottlePkt.length);
  assert.equal(parsedSet.data.name, 'set_slot');
  assert.equal(parsedSet.data.params.slot, 21);
  assert.equal(parsedSet.data.params.item.itemId, potionItemId);
  const potionComp = parsedSet.data.params.item.components[0];
  assert.equal(potionComp.type, 'potion_contents');
  assert.equal(potionComp.data.potionId, 0);
  assert.equal(potionComp.data.customColor, undefined);
  assert.deepEqual(potionComp.data.customEffects, []);
  assert.equal('customName' in potionComp.data, false);

  const parsedWin = deser.parsePacketBuffer(windowItemsPkt);
  assert.equal(parsedWin.metadata.size, windowItemsPkt.length);
  assert.equal(parsedWin.data.name, 'window_items');
  assert.equal(parsedWin.data.params.items.length, 36);
  assert.equal(parsedWin.data.params.items[16].itemId, potionItemId);
  assert.equal(parsedWin.data.params.items[17].itemId, codItemId);
  assert.equal(parsedWin.data.params.items[17].itemCount, 9);
  assert.equal(parsedWin.data.params.items[21].itemId, ominousId);
  assert.equal(parsedWin.data.params.items[21].components[0].data, 1);
  assert.equal(parsedWin.data.params.items[29].itemId, enchBookId);
  assert.equal(parsedWin.data.params.items[30].components[0].type, 'food');
  assert.equal(parsedWin.data.params.items[30].components[0].data.usingConvertsTo, undefined);
  assert.equal(parsedWin.data.params.items[30].components[0].data.effects[0].effect.id, 19);

  // window_click 序列化携带水瓶不应写出多余 customName 字节
  const ser = createSerializer({ isServer: false, version: '1.21.1', state: 'play' });
  const serverDeser = createDeserializer({ isServer: true, version: '1.21.1', state: 'play' });
  const waterNotch = {
    itemCount: 1,
    itemId: potionItemId,
    addedComponentCount: 1,
    removedComponentCount: 0,
    components: [
      {
        type: 'potion_contents',
        data: { potionId: 0, customColor: undefined, customEffects: [] },
      },
    ],
    removeComponents: [],
  };
  const clickBuf = ser.createPacketBuffer({
    name: 'window_click',
    params: {
      windowId: 1,
      stateId: 2,
      slot: 16,
      mouseButton: 0,
      mode: 0,
      changedSlots: [{ location: 16, item: waterNotch }],
      cursorItem: waterNotch,
    },
  });
  const roundTrip = serverDeser.parsePacketBuffer(clickBuf);
  assert.equal(roundTrip.metadata.size, clickBuf.length);
  assert.equal(roundTrip.data.name, 'window_click');
  assert.equal(roundTrip.data.params.cursorItem.components[0].type, 'potion_contents');
  assert.equal(roundTrip.data.params.cursorItem.components[0].data.potionId, 0);
});

function makeRealInventoryBot() {
  const client = new EventEmitter();
  const written = [];
  client.write = (name, params) => {
    written.push({ name, params });
  };
  const bot = new EventEmitter();
  bot.version = '1.21.1';
  bot.registry = rawMcData1211;
  bot._client = client;
  bot.entity = { id: 1, position: { x: 0, y: 64, z: 0 } };
  bot.game = { gameMode: 'survival' };
  bot.supportFeature = (f) => ({
    stateIdUsed: true,
    transactionPacketExists: false,
    doesntHaveOffHandSlot: false,
    itemsWithComponents: true,
  }[f] ?? false);
  inventoryPlugin(bot, { hideErrors: false });

  // Populate inventory with iron_sword, cooked_cod, iron_helmet, offhand shield
  bot.inventory.updateSlot(36, new Item(rawMcData1211.itemsByName.iron_sword.id, 1));
  bot.inventory.updateSlot(9, new Item(rawMcData1211.itemsByName.cooked_cod.id, 12));
  bot.inventory.updateSlot(5, new Item(rawMcData1211.itemsByName.iron_helmet.id, 1));
  bot.inventory.updateSlot(45, new Item(rawMcData1211.itemsByName.shield.id, 1));
  return { bot, client, written };
}

await test('3. installWindowInventorySafetyPatch：未收到 window_items 时关窗不清空背包，幂等且不影响正常全存空包', async () => {
  // Scenario A: unhydrated open_window -> closeWindow
  const a = makeRealInventoryBot();
  installWindowInventorySafetyPatch(a.bot);
  installWindowInventorySafetyPatch(a.bot); // idempotent
  let closedEventsA = 0;
  let wipeEventsA = 0;
  a.bot.on('windowClose', () => { closedEventsA += 1; });
  a.bot.inventory.on('updateSlot', (slot, _oldItem, newItem) => {
    if ((slot === 36 || slot === 9) && newItem === null) wipeEventsA += 1;
  });

  a.client.emit('open_window', {
    windowId: 1,
    inventoryType: 'minecraft:generic_9x3',
    windowTitle: 'Chest',
    slotCount: 27,
  });
  assert.ok(a.bot.currentWindow !== null);
  a.bot.closeWindow(a.bot.currentWindow);
  assert.equal(a.bot.currentWindow, null);
  assert.equal(closedEventsA, 1);
  assert.equal(a.written.filter((w) => w.name === 'close_window').length, 1);
  assert.equal(wipeEventsA, 0);
  assert.equal(a.bot.inventory.slots[36]?.name, 'iron_sword');
  assert.equal(a.bot.inventory.slots[9]?.name, 'cooked_cod');
  assert.equal(a.bot.inventory.slots[9]?.count, 12);
  assert.equal(a.bot.inventory.slots[5]?.name, 'iron_helmet');
  assert.equal(a.bot.inventory.slots[45]?.name, 'shield');

  // Scenario A2: safeCloseWindowQuietly defense-in-depth WITHOUT bot-session patch
  const a2 = makeRealInventoryBot();
  a2.client.emit('open_window', {
    windowId: 2,
    inventoryType: 'minecraft:generic_9x3',
    windowTitle: 'Chest',
    slotCount: 27,
  });
  await safeCloseWindowQuietly(a2.bot);
  assert.equal(a2.bot.currentWindow, null);
  assert.equal(a2.written.filter((w) => w.name === 'close_window').length, 1);
  assert.equal(a2.bot.inventory.slots[36]?.name, 'iron_sword');
  assert.equal(a2.bot.inventory.slots[9]?.name, 'cooked_cod');
  assert.equal(a2.bot.inventory.slots[9]?.count, 12);

  // Scenario B: unhydrated window + 1 stray set_slot before timeout
  const b = makeRealInventoryBot();
  installWindowInventorySafetyPatch(b.bot);
  b.client.emit('open_window', {
    windowId: 3,
    inventoryType: 'minecraft:generic_9x3',
    windowTitle: 'Chest',
    slotCount: 27,
  });
  b.client.emit('set_slot', {
    windowId: 3,
    stateId: 5,
    slot: 27, // corresponds to bot.inventory.slots[9]
    item: {
      itemCount: 3,
      itemId: rawMcData1211.itemsByName.cooked_cod.id,
      addedComponentCount: 0,
      removedComponentCount: 0,
      components: [],
      removeComponents: [],
    },
  });
  b.bot.closeWindow(b.bot.currentWindow);
  assert.equal(b.bot.inventory.slots[9]?.count, 3, '收到的单个 set_slot 应保留');
  assert.equal(b.bot.inventory.slots[36]?.name, 'iron_sword', '其余未填充槽位不得被 null 覆盖清空');
  assert.equal(b.bot.inventory.slots[5]?.name, 'iron_helmet');
  assert.equal(b.bot.inventory.slots[45]?.name, 'shield');

  // Scenario C: legitimately hydrated window emptying entire bag -> copyInventory MUST still clear bot.inventory
  const c = makeRealInventoryBot();
  installWindowInventorySafetyPatch(c.bot);
  c.client.emit('open_window', {
    windowId: 4,
    inventoryType: 'minecraft:generic_9x3',
    windowTitle: 'Chest',
    slotCount: 27,
  });
  const fullItems = Array.from({ length: 63 }, () => ({ itemCount: 0, components: [], removeComponents: [] }));
  // Fill hotbar slot 0 (window slot 54 -> inv slot 36) and bag slot 0 (window slot 27 -> inv slot 9)
  fullItems[27] = { itemCount: 12, itemId: rawMcData1211.itemsByName.cooked_cod.id, addedComponentCount: 0, removedComponentCount: 0, components: [], removeComponents: [] };
  fullItems[54] = { itemCount: 1, itemId: rawMcData1211.itemsByName.iron_sword.id, addedComponentCount: 0, removedComponentCount: 0, components: [], removeComponents: [] };
  c.client.emit('window_items', { windowId: 4, stateId: 1, items: fullItems, carriedItem: { itemCount: 0, components: [], removeComponents: [] } });
  // Simulate genuine deposit-all inside hydrated window
  c.bot.currentWindow.updateSlot(27, null);
  c.bot.currentWindow.updateSlot(54, null);
  c.bot.closeWindow(c.bot.currentWindow);
  assert.equal(c.bot.inventory.slots[9], null, '已水合窗口真实存空后关窗必须正确清空对应槽位');
  assert.equal(c.bot.inventory.slots[36], null, '已水合窗口真实存空后关窗必须正确清空快捷栏');
});

await test('4. Playbook 包含背包/容器失步退游重进指引且严格符合预算', () => {
  const idx = MC_PLAYBOOK_PROVIDER.getIndex('ent_desync');
  const idxJson = JSON.stringify(idx);
  const idxLen = [...idxJson].length;
  assert.ok(idxLen <= PLAY_PLAYBOOK_INDEX_MAX_CHARS, `PlaybookIndex 超预算: ${idxLen} > ${PLAY_PLAYBOOK_INDEX_MAX_CHARS}`);
  assert.ok(
    idx.guardrails.some((g) => g.includes('play_leave_world') && g.includes('play_join_world')),
    '常驻 guardrails 必须提示失步时可用 play_leave_world -> play_join_world 自救',
  );
  const sec = MC_PLAYBOOK_PROVIDER.getSection('ent_desync', 'safety_guardrails');
  assert.ok(sec !== null);
  assert.ok([...sec.content].length <= PLAY_PLAYBOOK_SECTION_MAX_CHARS);
  assert.ok(sec.content.includes('play_leave_world') && sec.content.includes('play_join_world'));
});

await test('5. makeMineflayerFactory 透传 maxCatchupTicks: 1 消除同步规划卡顿后的 80 TPS 突发位移', async () => {
  let capturedOpts = null;
  const fakeBot = new EventEmitter();
  fakeBot.entity = { position: { x: 0, y: 64, z: 0 }, yaw: 0, pitch: 0 };
  fakeBot.health = 20;
  fakeBot.food = 20;
  fakeBot.physics = null;
  fakeBot.entities = {};
  fakeBot.players = {};
  fakeBot.quit = () => {};
  const factory = makeMineflayerFactory((opts) => {
    capturedOpts = opts;
    setTimeout(() => fakeBot.emit('spawn'), 5);
    return fakeBot;
  }, { spawnTimeoutMs: 2000 });
  const got = await factory({
    host: '127.0.0.1',
    port: 25565,
    username: 'CatchupBot',
    version: '1.21.1',
    offlineMode: true,
    viewDistance: 8,
  });
  assert.equal(got, fakeBot);
  assert.equal(capturedOpts?.maxCatchupTicks, 1, '必须显式设置 maxCatchupTicks: 1 防止 Mineflayer 连续补帧产生光速移动');
  assert.equal(capturedOpts?.respawn, false);
});

console.log(`\nDone: ${checks - failures}/${checks} passed`);
if (failures > 0) process.exit(1);
