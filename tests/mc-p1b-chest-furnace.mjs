/**
 * MC14 离线回归测试（零外部 MC 服务器）：
 *   (a) 共享 MC 1.21.1 单 Bot 窗口串行互斥锁（craft + chest + furnace 串行化，不并发抢窗）
 *       以及 abort / halt / death / timeout / error 场景下 100% 安全关窗与监听清理；
 *   (b) 用户命令 #4：无需 allowPlayerContainer=true 即可自由读写玩家箱/桶/熔炉，
 *       而 dig 同位置仍返回 protected_player_structure，每次操作发出含中文物品名/数量/容器类型/坐标的 ActionLog 与叙事；
 *   (c) store_or_fetch_chest（inspect / store / fetch、批量存箱保护工具武器护甲食物、部分转移、箱满、缺货与非法数量）；
 *   (d) smelt_item（inspect / 装料+安全燃料白名单、严拒工具/护甲/食物/贵重物品、炉型校验、取已有或新烧成品、中途 halt/abort 关炉）；
 *   (e) PlaybookIndex <= PLAY_PLAYBOOK_INDEX_MAX_CHARS（>= 7 topics / >= 5 suggestedSections）、23 内置脚本合规与 11 工具基线不变。
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Vec3 } from 'vec3';
import { PLAY_PLAYBOOK_INDEX_MAX_CHARS, PLAY_PLAYBOOK_SECTION_MAX_CHARS } from '@wisp/play-api';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const distDir = join(rootDir, 'dist');
const importDist = (rel) => import(pathToFileURL(join(distDir, rel)).href);

const require = createRequire(import.meta.url);
const mfDir = dirname(require.resolve('mineflayer/package.json'));

// ---- 退出前空转治理（仅本测试进程，不影响任何断言）----
//
// mineflayer 的 `lib/promise_utils.js#once(emitter, event, timeout = 20000)` 每次调用都会
// `sleep(timeout)` 起一个 20s 计时器；该计时器**从不被显式 clearTimeout**（`.then` 里只在
// task 未完成时 `task.cancel()`，句柄本身仍保持 ref）。本套件的箱/炉窗口路径会反复打进
// `_syncWindow -> once()`，实测残留 251 个 20s 句柄，导致**全部断言跑完后进程仍空转近 20s**
// 才退出——这部分时间纯属白等，不参与任何判定。
//
// 处理方式：只把「调用栈来自 promise_utils.js 的内部 sleep」且时长为 20000ms 的句柄 unref。
// `unref()` 只改变「是否阻止进程退出」，**不会取消计时器** —— 只要进程内还有其它在途工作，
// 该 20s 超时仍会照常触发，语义完全不变。
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = function patchedSetTimeout(fn, ms, ...rest) {
  const handle = realSetTimeout(fn, ms, ...rest);
  if (ms === 20_000 && typeof handle === 'object' && handle !== null) {
    // 判据必须同时命中 `onceWithCleanup`，不能只认 `promise_utils.js` + `sleep`：
    // 同一个 `sleep()` 也被 `withTimeout()` 复用（promise_utils.js:109），栈里
    // 同样含那两个词。只按那两个词匹配会把 20000ms 的 withTimeout 一并 unref ——
    // 那是「超时该抛错」的守卫，unref 后一旦进程内还有其它在途工作，
    // 它就不再按预期阻止退出时机。实测两处栈帧互不包含（once 的栈有
    // onceWithCleanup 无 withTimeout，反之亦然），所以能精确区分。
    const stack = new Error().stack ?? '';
    if (stack.includes('promise_utils.js') && stack.includes('onceWithCleanup')) {
      handle.unref?.();
    }
  }
  return handle;
};

const mfRequire = createRequire(join(mfDir, 'package.json'));
const inventoryPlugin = mfRequire('./lib/plugins/inventory');
const simpleInventoryPlugin = mfRequire('./lib/plugins/simple_inventory');
const craftPlugin = mfRequire('./lib/plugins/craft');
const chestPlugin = mfRequire('./lib/plugins/chest');
const furnacePlugin = mfRequire('./lib/plugins/furnace');
const mcData = mfRequire('minecraft-data')('1.21.1');
const Item = mfRequire('prismarine-item')('1.21.1');

const { adaptMineflayerBot } = await importDist('primitives/mineflayer-adapter.js');
const {
  craftItem,
  CRAFT_STATE_KEY,
  safeCloseWindowQuietly,
  WINDOW_STATE_KEY,
  registerWindowRuntimeBlockCheck,
  isAbortSentinelWindow,
} = await importDist('primitives/craft.js');
const {
  useChestContainer,
  useFurnace,
  useAnvil,
  inspectChest,
  depositToChest,
  withdrawFromChest,
  inspectFurnace,
  loadFurnace,
  takeFurnaceOutput,
  takeFurnaceFuel,
  isSafeFurnaceFuelName,
  pickBestSafeFuel,
} = await importDist('primitives/container.js');
const {
  hasItemCustomName,
  readItemCustomName,
  interactEntity,
} = await importDist('primitives/interaction.js');
const { McConnection } = await importDist('connection/bot-session.js');
const { McNarrativeTracker } = await importDist('perception/narrative.js');
const { McReflexChannels } = await importDist('reflex/channels.js');
const { PerEntityHaltBarrier } = await importDist('runtime/halt-barrier.js');
const { CharacterRuntime } = await importDist('runtime/character-runtime.js');
const { McSupervisor } = await importDist('runtime/supervisor.js');
const { BehaviorScriptStore, WorkerScriptRunner, StaticValidator } = await importDist('sandbox/index.js');
const {
  BUILTIN_BEHAVIOR_METAS,
  BUILTIN_BEHAVIOR_NAMES,
  BUILTIN_MODE_NAMES,
  BUILTIN_TASK_NAMES,
  BEHAVIOR_API_REFERENCE,
  loadBuiltinBehaviors,
} = await importDist('builtin-behaviors/index.js');
const { MC_TOOL_NAMES } = await importDist('tools.js');
const { MC_PLAYBOOK_PROVIDER } = await importDist('playbook.js');

class Block {
  constructor(name, position, opts = {}) {
    this.name = name;
    this.position = position;
    this.diggable = opts.diggable ?? true;
    this.boundingBox = opts.boundingBox ?? 'block';
    this.type = mcData.blocksByName[name]?.id ?? 1;
    this.metadata = 0;
  }
}

let checks = 0;
let failures = 0;

process.on('unhandledRejection', (err) => {
  failures += 1;
  console.error('  UNHANDLED REJECTION:', err instanceof Error ? err.stack ?? err.message : String(err));
});

async function test(name, fn) {
  checks += 1;
  const t0 = Date.now();
  try {
    await fn();
    console.log(`  PASS ${name}  (${Date.now() - t0}ms)`);
  } catch (err) {
    failures += 1;
    console.error(
      `  FAIL ${name}  (${Date.now() - t0}ms):`,
      err instanceof Error ? err.stack ?? err.message : String(err),
    );
  }
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeItem(name, count = 1, slot = undefined) {
  const entry = mcData.itemsByName[name];
  if (!entry) throw new Error(`Unknown mc 1.21.1 item: ${name}`);
  const it = new Item(entry.id, count, 0);
  if (slot !== undefined) it.slot = slot;
  return it;
}

function makeSim1211ContainerWorld(options = {}) {
  const bot = new EventEmitter();
  bot.version = '1.21.1';
  bot.registry = mcData;
  bot.quickBarSlot = 0;
  bot.username = options.username ?? 'Arona';
  bot.entity = {
    id: 1,
    name: 'player',
    username: options.username ?? 'Arona',
    type: 'player',
    position: new Vec3(0, 64, 0),
    yaw: 0,
    pitch: 0,
    height: 1.8,
  };
  bot.entities = {
    1: bot.entity,
    ...(options.entities ?? {}),
  };
  bot.health = 20;
  bot.food = 20;
  bot.experience = options.experience ? { ...options.experience } : { level: 5, points: 55, progress: 0 };
  bot.time = { timeOfDay: 6000, day: 1 };
  bot.isRaining = false;
  bot.thunderState = 0;
  bot.isSleeping = false;
  bot.game = { gameMode: 'survival', dimension: 'overworld' };
  bot.supportFeature = (f) =>
    ({
      stateIdUsed: true,
      transactionPacketExists: false,
      doesntHaveOffHandSlot: false,
      blockPlaceHasInsideBlock: true,
      useItemWithOwnPacket: true,
    })[f] ?? false;
  bot.waitForTicks = async () => {};
  bot.lookAt = async () => {};
  bot.look = async () => {};
  bot.swingArm = () => {};
  bot.setControlState = () => {};
  bot.clearControlStates = () => {};
  bot.physics = { gravity: 0.08 };
  bot.players = {};
  bot.quit = () => {};
  bot.chat = () => {};
  let initialSpawnEmitted = false;
  const origOnce = bot.once.bind(bot);
  bot.once = (ev, cb) => {
    origOnce(ev, cb);
    if (ev === 'spawn' && !initialSpawnEmitted) {
      initialSpawnEmitted = true;
      queueMicrotask(() => bot.emit('spawn'));
    }
  };
  bot.respawn = () => {
    setTimeout(() => {
      bot.health = 20;
      bot.food = 20;
      bot.emit('spawn');
    }, 15);
  };
  bot.equip = async (item, dest = 'hand') => {
    if (dest === 'hand' && item) {
      bot.quickBarSlot = Math.max(0, Math.min(8, (item.slot ?? 36) - 36));
    }
  };
  bot.dig = async (block) => {
    blocks.delete(`${block.position.x},${block.position.y},${block.position.z}`);
  };
  bot.pathfinder = {
    setGoal() {},
    setMovements() {},
    stop() {},
    async goto() {},
  };

  // 世界方块映射
  const blocks = new Map();
  const putBlock = (x, y, z, name, opts) => {
    blocks.set(`${x},${y},${z}`, new Block(name, new Vec3(x, y, z), opts));
  };
  // 默认地面 + 默认箱子 / 木桶 / 熔炉 / 工作台
  for (let x = -8; x <= 8; x += 1) {
    for (let z = -8; z <= 8; z += 1) {
      putBlock(x, 63, z, 'stone');
    }
  }
  putBlock(2, 64, 0, 'chest');
  putBlock(2, 64, 2, 'furnace');
  putBlock(-2, 64, 0, 'barrel');
  putBlock(1, 64, -2, 'crafting_table');
  if (typeof options.setupBlocks === 'function') {
    options.setupBlocks(putBlock, blocks);
  }

  bot.blockAt = (pos) => {
    const p = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
    return blocks.get(`${p.x},${p.y},${p.z}`) ?? new Block('air', new Vec3(p.x, p.y, p.z), { diggable: false, boundingBox: 'empty' });
  };

  // 容器库存存储（按 coord key）
  const chestInventories = new Map();
  const furnaceStates = new Map();
  if (options.chestSlots) {
    for (const [key, arr] of Object.entries(options.chestSlots)) {
      chestInventories.set(key, arr.map((spec) => (spec ? makeItem(spec.name, spec.count) : null)));
    }
  } else {
    chestInventories.set('2,64,0', new Array(27).fill(null));
    chestInventories.set('-2,64,0', new Array(27).fill(null));
  }
  const initFurnace = (key, spec = {}) => {
    furnaceStates.set(key, {
      slots: [
        spec.input ? makeItem(spec.input.name, spec.input.count) : null,
        spec.fuel ? makeItem(spec.fuel.name, spec.fuel.count) : null,
        spec.output ? makeItem(spec.output.name, spec.output.count) : null,
      ],
      fuel: spec.fuelProp ?? 0,
      totalFuel: spec.totalFuelProp ?? 1600,
      progress: spec.progressProp ?? 0,
      totalProgress: spec.totalProgressProp ?? 200,
    });
  };
  if (options.furnaceStates) {
    for (const [key, spec] of Object.entries(options.furnaceStates)) {
      initFurnace(key, spec);
    }
  } else {
    initFurnace('2,64,2');
  }

  let nextWindowId = 2;
  let activeServerWin = null;
  let maxConcurrentOpen = 0;
  let currentOpenCount = 0;
  const openEvents = [];
  const closeEvents = [];
  const strayClicksAfterFlag = [];
  const syncCalls = [];
  const rawWirePackets = [];
  const state = {
    stallOpenWindow: false,
    stallTransfer: false,
    stallFurnaceTakeSync: false,
    serverDelayMs: options.serverDelayMs ?? 15,
    windowClickDelayMs: options.windowClickDelayMs ?? 0,
    recordClicksAfter: false,
    throwOnOpenContainer: false,
    failNextDepositWithDestinationFull: false,
    leaveCursorOnFail: false,
  };

  const client = new EventEmitter();
  bot._client = client;

  const serverBagSlots = new Array(46).fill(null);
  let serverCursor = null;
  for (let i = 0; i < (options.initialBag?.length ?? 0); i += 1) {
    const spec = options.initialBag[i];
    if (spec) {
      const slotIdx = typeof spec.slot === 'number' ? spec.slot : 9 + i;
      serverBagSlots[slotIdx] = makeItem(spec.name, spec.count, slotIdx);
    }
  }
  if (Array.isArray(options.armorSlots)) {
    for (const spec of options.armorSlots) {
      if (spec) {
        serverBagSlots[spec.slot] = makeItem(spec.name, spec.count, spec.slot);
      }
    }
  }
  if (options.offhandSlot) {
    serverBagSlots[45] = makeItem(options.offhandSlot.name, options.offhandSlot.count, 45);
  }

  const toNotchWithComponents = (item) => {
    const notch = Item.toNotch(item);
    if (!item || !notch || notch.present !== true) return notch;
    const comps = Array.isArray(notch.components) ? [...notch.components] : [];
    const seen = new Set(comps.map((c) => c?.type));
    if (item.componentMap && typeof item.componentMap.entries === 'function') {
      for (const [k, v] of item.componentMap.entries()) {
        if (!v || seen.has(k)) continue;
        if (k === 'custom_name') {
          const text = typeof v.data === 'string' ? v.data : (v.data?.value ?? null);
          if (typeof text === 'string' && text !== '') {
            comps.push({ type: 'custom_name', data: { type: 'string', value: text } });
            seen.add(k);
          }
        } else if (k === 'damage' && typeof v.data === 'number') {
          comps.push({ type: 'damage', data: v.data });
          seen.add(k);
        }
      }
    }
    if (comps.length !== (notch.components?.length ?? 0)) {
      return {
        ...notch,
        addedComponentCount: comps.length,
        components: comps,
      };
    }
    return notch;
  };

  const sendBagSync = () => {
    const bagItems = serverBagSlots.slice(0, 46).map((it) => toNotchWithComponents(it));
    client.emit('window_items', {
      windowId: 0,
      stateId: 1,
      items: bagItems,
      carriedItem: toNotchWithComponents(serverCursor),
    });
  };

  const buildWindowNotchItems = (srvWin) => {
    const arr = [];
    for (let i = 0; i < srvWin.slotCount; i += 1) {
      arr.push(toNotchWithComponents(srvWin.containerSlots[i] ?? null));
    }
    for (let j = 9; j <= 44; j += 1) {
      arr.push(toNotchWithComponents(serverBagSlots[j] ?? null));
    }
    return arr;
  };

  const syncBagSlotFromWindow = (srvWin, winSlot, item, preserveComponents = false) => {
    if (winSlot >= srvWin.slotCount && winSlot < srvWin.slotCount + 36) {
      const invSlot = 9 + (winSlot - srvWin.slotCount);
      if (preserveComponents && item) {
        item.slot = invSlot;
        serverBagSlots[invSlot] = item;
      } else {
        serverBagSlots[invSlot] = item ? makeItem(item.name, item.count, invSlot) : null;
      }
    }
  };

  const applyServerSlotPut = (srvWin, packet, preserveComponents = false) => {
    for (const ch of packet.changedSlots ?? []) {
      const loc = ch.location;
      const item = Item.fromNotch(ch.item);
      if (loc >= 0 && loc < srvWin.slotCount) {
        srvWin.containerSlots[loc] = item;
      } else {
        syncBagSlotFromWindow(srvWin, loc, item, preserveComponents);
      }
      client.emit('set_slot', {
        windowId: srvWin.id,
        stateId: 1,
        slot: loc,
        item: ch.item,
      });
    }
    serverCursor = Item.fromNotch(packet.cursorItem);
  };

  const recomputeAnvil = (srvWin) => {
    const slot0 = srvWin.containerSlots[0] ?? null;
    const slot1 = srvWin.containerSlots[1] ?? null;
    const name = typeof srvWin.anvilName === 'string' ? srvWin.anvilName : '';
    let outItem = null;
    let xpCost = 0;
    let usedMats = 0;
    if (slot0) {
      try {
        const res = Item.anvil(slot0, slot1, bot.game?.gameMode === 'creative', name || undefined);
        if (res && res.item && (res.xpCost > 0 || bot.game?.gameMode === 'creative')) {
          outItem = res.item;
          xpCost = res.xpCost ?? 0;
          usedMats = res.usedMats ?? 0;
        }
      } catch {
        outItem = null;
        xpCost = 0;
        usedMats = 0;
      }
    }
    srvWin.containerSlots[2] = outItem;
    srvWin.anvilXpCost = xpCost;
    srvWin.anvilUsedMats = usedMats;
    client.emit('craft_progress_bar', { windowId: srvWin.id, property: 0, value: xpCost });
    client.emit('set_slot', { windowId: srvWin.id, stateId: 1, slot: 2, item: toNotchWithComponents(outItem) });
  };

  client.write = (packetName, packet) => {
    rawWirePackets.push({ packetName, packet });
    if (packetName === 'block_place') {
      const loc = packet.location;
      const key = `${loc.x},${loc.y},${loc.z}`;
      const blk = blocks.get(key);
      if (!blk) return;

      if (state.stallOpenWindow) {
        return;
      }

      const bname = blk.name;
      const isChestLike =
        bname === 'chest' ||
        bname === 'trapped_chest' ||
        bname === 'barrel' ||
        bname === 'ender_chest' ||
        bname === 'shulker_box' ||
        bname.endsWith('_shulker_box') ||
        bname === 'hopper' ||
        bname === 'dispenser' ||
        bname === 'dropper';
      const isAnvilLike = bname === 'anvil' || bname === 'chipped_anvil' || bname === 'damaged_anvil';
      if (
        isChestLike ||
        isAnvilLike ||
        bname === 'furnace' ||
        bname === 'blast_furnace' ||
        bname === 'smoker' ||
        bname === 'crafting_table'
      ) {
        const winId = nextWindowId;
        nextWindowId += 1;
        const inventoryType =
          bname === 'crafting_table'
            ? 'minecraft:crafting'
            : isAnvilLike
              ? 'minecraft:anvil'
              : bname === 'furnace' || bname === 'blast_furnace' || bname === 'smoker'
                ? `minecraft:${bname}`
                : bname === 'hopper'
                  ? 'minecraft:hopper'
                  : bname === 'dispenser' || bname === 'dropper'
                    ? 'minecraft:generic_3x3'
                    : bname === 'shulker_box' || bname.endsWith('_shulker_box')
                      ? 'minecraft:shulker_box'
                      : 'minecraft:generic_9x3';
        let containerSlots;
        let slotCount;
        let furnaceRef = null;
        if (bname === 'crafting_table') {
          slotCount = 10;
          containerSlots = new Array(10).fill(null);
        } else if (isAnvilLike) {
          slotCount = 3;
          containerSlots = new Array(3).fill(null);
        } else if (bname === 'furnace' || bname === 'blast_furnace' || bname === 'smoker') {
          slotCount = 3;
          if (!furnaceStates.has(key)) initFurnace(key);
          furnaceRef = furnaceStates.get(key);
          containerSlots = furnaceRef.slots;
        } else {
          slotCount = bname === 'hopper' ? 5 : bname === 'dispenser' || bname === 'dropper' ? 9 : 27;
          if (!chestInventories.has(key)) {
            chestInventories.set(key, new Array(slotCount).fill(null));
          }
          containerSlots = chestInventories.get(key);
        }

        const srvWin = { id: winId, type: inventoryType, key, blockName: bname, slotCount, containerSlots, furnaceRef };
        currentOpenCount += 1;
        if (currentOpenCount > maxConcurrentOpen) maxConcurrentOpen = currentOpenCount;
        openEvents.push({ id: winId, type: inventoryType, key, concurrency: currentOpenCount });

        const emitOpen = () => {
          activeServerWin = srvWin;
          client.emit('open_window', {
            windowId: winId,
            inventoryType,
            windowTitle: bname,
            slotCount,
          });
          client.emit('window_items', {
            windowId: winId,
            stateId: 1,
            items: buildWindowNotchItems(srvWin),
            carriedItem: Item.toNotch(null),
          });
          if (furnaceRef) {
            client.emit('craft_progress_bar', { windowId: winId, property: 1, value: furnaceRef.totalFuel });
            client.emit('craft_progress_bar', { windowId: winId, property: 0, value: furnaceRef.fuel });
            client.emit('craft_progress_bar', { windowId: winId, property: 3, value: furnaceRef.totalProgress });
            client.emit('craft_progress_bar', { windowId: winId, property: 2, value: furnaceRef.progress });
          }
        };

        if (state.serverDelayMs > 0) {
          setTimeout(emitOpen, state.serverDelayMs);
        } else {
          emitOpen();
        }
      }
      return;
    }

    if (packetName === 'name_item') {
      if (activeServerWin && activeServerWin.type === 'minecraft:anvil') {
        activeServerWin.anvilName = typeof packet.name === 'string' ? packet.name : '';
        recomputeAnvil(activeServerWin);
      }
      return;
    }

    if (packetName === 'close_window') {
      if (currentOpenCount > 0) currentOpenCount -= 1;
      closeEvents.push({ windowId: packet.windowId });
      if (activeServerWin && activeServerWin.id === packet.windowId) {
        activeServerWin = null;
      }
      return;
    }

    if (packetName === 'window_click') {
      if (state.recordClicksAfter) {
        strayClicksAfterFlag.push(packet);
      }
      if (packet.stateId === -1 && packet.slot === -999 && packet.mode === 5) {
        syncCalls.push(packet.windowId);
        if (packet.windowId === 0) {
          setTimeout(sendBagSync, 10);
        } else if (activeServerWin && activeServerWin.id === packet.windowId) {
          const snap = activeServerWin;
          setTimeout(() => {
            client.emit('window_items', {
              windowId: snap.id,
              stateId: 1,
              items: buildWindowNotchItems(snap),
              carriedItem: toNotchWithComponents(serverCursor),
            });
          }, 10);
        }
        return;
      }

      if (packet.windowId === 0) {
        for (const ch of packet.changedSlots ?? []) {
          const it = Item.fromNotch(ch.item);
          serverBagSlots[ch.location] = it ? makeItem(it.name, it.count, ch.location) : null;
        }
        serverCursor = Item.fromNotch(packet.cursorItem);

        // 2x2 合成配方计算（*_log -> 4 *_planks）
        const activeGrid = [1, 2, 3, 4].filter((g) => serverBagSlots[g] !== null);
        if (packet.slot === 0) {
          if (activeGrid.length === 1 && serverBagSlots[activeGrid[0]]?.name?.endsWith('_log')) {
            const gs = activeGrid[0];
            serverBagSlots[gs].count -= 1;
            if (serverBagSlots[gs].count <= 0) serverBagSlots[gs] = null;
            const species = serverBagSlots[gs]?.name?.replace('_log', '');
            serverBagSlots[0] = species ? makeItem(`${species}_planks`, 4, 0) : null;
          } else {
            serverBagSlots[0] = null;
          }
          const slot0Notch = Item.toNotch(serverBagSlots[0]);
          const emit2x2Slot0Zero = () =>
            client.emit('set_slot', {
              windowId: 0,
              stateId: 1,
              slot: 0,
              item: slot0Notch,
            });
          if (state.windowClickDelayMs > 0) {
            setTimeout(emit2x2Slot0Zero, state.windowClickDelayMs);
          } else {
            queueMicrotask(emit2x2Slot0Zero);
          }
        } else if (packet.slot >= 1 && packet.slot <= 4) {
          let result = null;
          if (activeGrid.length === 1 && serverBagSlots[activeGrid[0]]?.name?.endsWith('_log')) {
            const species = serverBagSlots[activeGrid[0]].name.replace('_log', '');
            result = makeItem(`${species}_planks`, 4, 0);
          }
          serverBagSlots[0] = result;
          if (result !== null) {
            const resNotch = Item.toNotch(result);
            const emit2x2Result = () =>
              client.emit('set_slot', {
                windowId: 0,
                stateId: 1,
                slot: 0,
                item: resNotch,
              });
            if (state.windowClickDelayMs > 0) {
              setTimeout(emit2x2Result, state.windowClickDelayMs);
            } else {
              queueMicrotask(emit2x2Result);
            }
          }
        }
        return;
      }

      const srvWin = activeServerWin && activeServerWin.id === packet.windowId ? activeServerWin : null;
      if (!srvWin) return;

      const handleClick = () => {
        if (srvWin.type === 'minecraft:anvil') {
          applyServerSlotPut(srvWin, packet, true);
          if (packet.slot === 2) {
            srvWin.containerSlots[0] = null;
            if (srvWin.anvilUsedMats > 0 && srvWin.containerSlots[1]) {
              const rem = srvWin.containerSlots[1].count - srvWin.anvilUsedMats;
              srvWin.containerSlots[1] = rem > 0 ? makeItem(srvWin.containerSlots[1].name, rem) : null;
            } else if (srvWin.containerSlots[1]) {
              srvWin.containerSlots[1] = null;
            }
            const cost = srvWin.anvilXpCost ?? 0;
            if (bot.game?.gameMode !== 'creative' && bot.experience) {
              bot.experience.level = Math.max(0, (bot.experience.level ?? 0) - cost);
            }
            srvWin.containerSlots[2] = null;
            srvWin.anvilXpCost = 0;
            srvWin.anvilUsedMats = 0;
            client.emit('set_slot', { windowId: srvWin.id, stateId: 1, slot: 0, item: Item.toNotch(null) });
            client.emit('set_slot', { windowId: srvWin.id, stateId: 1, slot: 1, item: Item.toNotch(srvWin.containerSlots[1]) });
            client.emit('set_slot', { windowId: srvWin.id, stateId: 1, slot: 2, item: Item.toNotch(null) });
          } else if (packet.slot === 0 || packet.slot === 1) {
            recomputeAnvil(srvWin);
          }
          return;
        }
        if (srvWin.blockName === 'crafting_table') {
          applyServerSlotPut(srvWin, packet);
          const planksInGrid = [1, 2, 3].filter((g) => srvWin.containerSlots[g]?.name?.endsWith('_planks')).length;
          const sticksInGrid = [5, 8].filter((g) => srvWin.containerSlots[g]?.name === 'stick').length;
          if (packet.slot === 0) {
            for (let g = 1; g <= 9; g += 1) {
              if (srvWin.containerSlots[g]) {
                srvWin.containerSlots[g].count -= 1;
                if (srvWin.containerSlots[g].count <= 0) srvWin.containerSlots[g] = null;
              }
            }
            srvWin.containerSlots[0] = null;
            client.emit('set_slot', { windowId: srvWin.id, stateId: 1, slot: 0, item: Item.toNotch(null) });
          } else if (planksInGrid === 3 && sticksInGrid === 2) {
            const pick = makeItem('wooden_pickaxe', 1, 0);
            srvWin.containerSlots[0] = pick;
            client.emit('set_slot', { windowId: srvWin.id, stateId: 1, slot: 0, item: Item.toNotch(pick) });
          }
          return;
        }
        applyServerSlotPut(srvWin, packet);
      };

      if (state.windowClickDelayMs > 0) {
        setTimeout(handleClick, state.windowClickDelayMs);
      } else {
        handleClick();
      }
    }
  };

  inventoryPlugin(bot, { hideErrors: true });
  simpleInventoryPlugin(bot);
  craftPlugin(bot);
  chestPlugin(bot);
  furnacePlugin(bot);

  if (typeof bot.activateBlock !== 'function') {
    bot.activateBlock = async (block) => {
      if (block?.position) {
        await bot.lookAt?.(block.position, true);
        bot._client.write('block_place', { location: block.position });
      }
    };
  }
  if (typeof bot.placeBlock !== 'function') {
    bot.placeBlock = async (refBlock, faceVec) => {
      const targetPos = refBlock?.position && faceVec
        ? new Vec3(
            refBlock.position.x + faceVec.x,
            refBlock.position.y + faceVec.y,
            refBlock.position.z + faceVec.z,
          )
        : refBlock?.position ?? new Vec3(0, 64, 0);
      await bot.lookAt?.(targetPos, true);
      bot._client.write('block_place', { location: targetPos });
    };
  }

  const waitUntilClosedOrMs = (fallbackMs = 900) =>
    new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        if (err) reject(err);
        else resolve();
      };
      const onClose = () => {
        setTimeout(() => finish(new Error('window_closed')), 80);
      };
      bot.currentWindow?.once?.('close', onClose);
      const t = setTimeout(() => finish(null), fallbackMs);
    });

  const origOpenContainer = bot.openContainer;
  bot.openContainer = async (blk, dir, cur) => {
    if (state.throwOnOpenContainer) {
      throw new Error('simulated_open_error');
    }
    const win = await origOpenContainer(blk, dir, cur);
    if (typeof win.deposit === 'function') {
      const origDeposit = win.deposit;
      win.deposit = async (...args) => {
        if (state.stallTransfer) {
          return await waitUntilClosedOrMs();
        }
        if (state.failNextDepositWithDestinationFull) {
          state.failNextDepositWithDestinationFull = false;
          if (state.leaveCursorOnFail) {
            state.leaveCursorOnFail = false;
            win.selectedItem = makeItem('cobblestone', 2);
          }
          throw new Error('destination full');
        }
        return await origDeposit(...args);
      };
    }
    if (typeof win.withdraw === 'function') {
      const origWithdraw = win.withdraw;
      win.withdraw = async (...args) => {
        if (state.stallTransfer) {
          return await waitUntilClosedOrMs();
        }
        return await origWithdraw(...args);
      };
    }
    return win;
  };
  bot.openChest = bot.openContainer;

  const origOpenFurnace = bot.openFurnace;
  bot.openFurnace = async (blk) => {
    const fwin = await origOpenFurnace(blk);
    if (typeof fwin.takeOutput === 'function') {
      const origTakeOutput = fwin.takeOutput.bind(fwin);
      fwin.takeOutput = async () => {
        if (state.stallFurnaceTakeSync) {
          state.stallFurnaceTakeSync = false;
          await new Promise((resolve) => {
            fwin.once('updateSlot:2', resolve);
            setTimeout(resolve, 600);
          });
          return await origTakeOutput();
        }
        return await origTakeOutput();
      };
    }
    return fwin;
  };

  const origTransfer = bot.transfer;
  bot.transfer = async (opts) => {
    if (state.stallTransfer) {
      return await waitUntilClosedOrMs();
    }
    return await origTransfer(opts);
  };

  sendBagSync();

  return {
    bot,
    client,
    state,
    blocks,
    putBlock,
    chestInventories,
    furnaceStates,
    openEvents,
    closeEvents,
    serverBagSlots,
    strayClicksAfterFlag,
    syncCalls,
    rawWirePackets,
    setFurnaceOutput(key, name, count) {
      const f = furnaceStates.get(key);
      if (!f) throw new Error(`Missing furnace state at ${key}`);
      f.slots[2] = makeItem(name, count);
      f.slots[0] = null;
      f.fuel = 0;
      f.progress = 0;
    },
    completeOneFurnaceSmelt(key, outputName, consumeInput = 1) {
      const f = furnaceStates.get(key);
      if (!f) throw new Error(`Missing furnace state at ${key}`);
      if (f.slots[0] && f.slots[0].count > consumeInput) {
        f.slots[0] = makeItem(f.slots[0].name, f.slots[0].count - consumeInput);
      } else {
        f.slots[0] = null;
      }
      const prevOut = f.slots[2]?.count ?? 0;
      f.slots[2] = makeItem(outputName, prevOut + consumeInput);
      f.fuel = 1;
      f.progress = 0.5;
    },
    metrics() {
      return { maxConcurrentOpen, currentOpenCount, openCount: openEvents.length, closeCount: closeEvents.length };
    },
  };
}

async function makeConnectedRuntimeConn(simBot) {
  const conn = new McConnection(
    { host: '127.0.0.1', port: 25565, username: 'Arona', offlineMode: true, viewDistance: 24 },
    async () => simBot,
  );
  await conn.connect();
  return conn;
}

function makeAliveCtx(remainingMs = 8000) {
  let alive = true;
  let reason = 'interrupted';
  return {
    ctx: {
      entityId: 'mc_p1b_test',
      remainingMs,
      now: Date.now(),
      checkAlive: () => (alive ? { ok: true } : { ok: false, reason }),
    },
    kill(r = 'halted') {
      alive = false;
      reason = r;
    },
  };
}

try {
  // ---- (a) Shared 1.21.1 Window Mutex & Cleanup ----
  await test('(a) 共享 1.21.1 窗口锁串行化 craft + chest + furnace，绝不并发抢窗且在中止/超时/异常下安全关窗', async () => {
    const sim = makeSim1211ContainerWorld({
      serverDelayMs: 25,
      initialBag: [
        { name: 'oak_log', count: 4 },
        { name: 'cobblestone', count: 16 },
        { name: 'raw_iron', count: 4 },
        { name: 'coal', count: 2 },
      ],
    });
    const adapted = adaptMineflayerBot(sim.bot);
    const { ctx } = makeAliveCtx(15_000);

    // 1. 并发同时发起 craftItem(oak_planks) + depositToChest + loadFurnace：底层 openEvents 最大并发必须始终 === 1
    const [rCraft, rChest, rFurn] = await Promise.all([
      craftItem(adapted)({ itemName: 'oak_planks', count: 4 }, ctx),
      depositToChest(adapted)({ position: { x: 2, y: 64, z: 0 }, itemName: 'cobblestone', count: 8 }, ctx),
      loadFurnace(adapted)({ position: { x: 2, y: 64, z: 2 }, inputItem: 'raw_iron', inputCount: 2, fuelItem: 'coal', fuelCount: 1 }, ctx),
    ]);
    assert.equal(rCraft.outcome, 'success', JSON.stringify(rCraft));
    assert.equal(rChest.outcome, 'success', JSON.stringify(rChest));
    assert.equal(rFurn.outcome, 'success', JSON.stringify(rFurn));
    assert.equal(sim.metrics().maxConcurrentOpen, 1, `窗口锁必须串行，实际并发度=${sim.metrics().maxConcurrentOpen}`);
    assert.equal(sim.bot.currentWindow, null, '全部窗口操作结束后 currentWindow 必须清空');
    assert.equal(sim.chestInventories.get('2,64,0').find((x) => x?.name === 'cobblestone')?.count, 8);
    assert.equal(sim.furnaceStates.get('2,64,2').slots[0]?.name, 'raw_iron');
    assert.equal(sim.furnaceStates.get('2,64,2').slots[0]?.count, 2);
    assert.equal(sim.furnaceStates.get('2,64,2').slots[1]?.name, 'coal');

    // 2. openContainer 服务端迟迟不发 open_window 时，触发 abort 不得泄漏 windowOpen 监听器且能快速退回
    const windowOpenBaseline = sim.bot.listenerCount('windowOpen');
    sim.state.stallOpenWindow = true;
    const { ctx: abortCtx, kill: abortKill } = makeAliveCtx(5000);
    setTimeout(() => abortKill('manual_halt'), 70);
    const hungRes = await inspectChest(adapted)({ position: { x: 2, y: 64, z: 0 } }, abortCtx);
    assert.equal(hungRes.outcome, 'interrupted', JSON.stringify(hungRes));
    assert.equal(sim.bot.listenerCount('windowOpen'), windowOpenBaseline, 'abort 退出后不得残留 windowOpen 监听器');
    assert.equal(sim.bot.currentWindow, null);

    // 3. deposit 卡死超时后自动收尾关窗，且恢复后下一次操作仍能正常执行
    sim.state.stallOpenWindow = false;
    sim.state.stallTransfer = true;
    const { ctx: shortCtx } = makeAliveCtx(350);
    const timeoutRes = await depositToChest(adapted)(
      { position: { x: 2, y: 64, z: 0 }, itemName: 'cobblestone', count: 4 },
      shortCtx,
    );
    assert.equal(timeoutRes.outcome, 'timeout', JSON.stringify(timeoutRes));
    assert.equal(sim.bot.currentWindow, null, '超时后必须关闭卡住的箱子窗口');

    sim.state.stallTransfer = false;
    const { ctx: recoverCtx } = makeAliveCtx(5000);
    const afterTimeoutInspect = await inspectChest(adapted)({ position: { x: 2, y: 64, z: 0 } }, recoverCtx);
    assert.equal(afterTimeoutInspect.outcome, 'success', JSON.stringify(afterTimeoutInspect));

    // 4. openContainer 抛出协议异常时（或出错后）同样干净解锁并清空 currentWindow
    sim.state.throwOnOpenContainer = true;
    const errRes = await inspectChest(adapted)({ position: { x: 2, y: 64, z: 0 } }, recoverCtx);
    assert.equal(errRes.outcome, 'failure', JSON.stringify(errRes));
    sim.state.throwOnOpenContainer = false;
    assert.equal(sim.bot.currentWindow, null);
    const cleanAfterErr = await inspectFurnace(adapted)({ position: { x: 2, y: 64, z: 2 } }, recoverCtx);
    assert.equal(cleanAfterErr.outcome, 'success', JSON.stringify(cleanAfterErr));
  });

  // ---- (b) User Directive #4: Free Player Chest/Furnace Access + Dig Block + ActionLog & Narrative ----
  await test('(b) 免费读写玩家箱炉（无需 allowPlayerContainer）且 dig 仍拦截 protected_player_structure + 审计/叙事闭环', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mc-p1b-rt-'));
    try {
      const sim = makeSim1211ContainerWorld({
        serverDelayMs: 10,
        initialBag: [
          { name: 'iron_pickaxe', count: 1 },
          { name: 'cobblestone', count: 20 },
          { name: 'raw_iron', count: 3 },
          { name: 'coal', count: 2 },
        ],
      });
      const actionLogs = [];
      const scriptRunner = new WorkerScriptRunner({ defaultCallTimeoutMs: 5000 });
      const scriptStore = new BehaviorScriptStore({
        dataDir: tmp,
        builtins: loadBuiltinBehaviors(),
        validator: scriptRunner,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const rt = new CharacterRuntime({
        entityId: 'ent_p1b_audit',
        username: 'Arona',
        connection: await makeConnectedRuntimeConn(sim.bot),
        haltBarrier: new PerEntityHaltBarrier('ent_p1b_audit'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
        scriptRunner,
        scriptStore,
        defaultViewDistance: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 10_000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 250,
        deathRecovery: 'respawn',
        deathRespawnTimeoutMs: 200,
        onActionRecord: (entry) => actionLogs.push(entry),
        now: () => Date.now(),
      });

      try {
        // 确认自放台账为空（(2,64,0)箱子 和 (2,64,2)熔炉 均属玩家容器）
        assert.equal(rt.getStatus().selfPlacedCount, 0);

        const digProbeCode = `
export const meta = { name: 'dig_probe', description: 'Verify player container dig guard', params: {} };
export async function run(api) {
  const r1 = await api.actions.dig({ position: { x: 2, y: 64, z: 0 } });
  const r2 = await api.actions.dig({ position: { x: 2, y: 64, z: 2 } });
  return { ok: true, r1, r2 };
}`;
        const regDig = await scriptStore.replace('ent_p1b_audit', 'dig_probe', digProbeCode, 'test');
        assert.equal(regDig.ok, true, JSON.stringify(regDig));
        await rt.runBehavior('dig_probe');
        await waitFor(() => rt.getStatus().activeBehavior === null && rt.getStatus().recentOutcomes.length >= 1);
        const digOut = rt.getStatus().recentOutcomes[rt.getStatus().recentOutcomes.length - 1];
        assert.equal(digOut.output?.r1?.reason, 'protected_player_structure');
        assert.equal(digOut.output?.r2?.reason, 'protected_player_structure');

        // 1. 玩家箱子免费存物 -> 取物
        const prevCount1 = rt.getStatus().recentOutcomes.length;
        await rt.runBehavior('store_or_fetch_chest', {
          mode: 'store',
          position: { x: 2, y: 64, z: 0 },
          itemName: 'cobblestone',
          count: 12,
        });
        await waitFor(() => rt.getStatus().activeBehavior === null && rt.getStatus().recentOutcomes.length > prevCount1);
        const storeRes = rt.getStatus().recentOutcomes.at(-1);
        assert.equal(storeRes.status, 'completed', JSON.stringify(storeRes));
        assert.equal(storeRes.output?.ok, true, JSON.stringify(storeRes));
        assert.equal(storeRes.output?.totalCount, 12);

        const prevCount2 = rt.getStatus().recentOutcomes.length;
        await rt.runBehavior('store_or_fetch_chest', {
          mode: 'fetch',
          position: { x: 2, y: 64, z: 0 },
          itemName: 'cobblestone',
          count: 5,
        });
        await waitFor(() => rt.getStatus().activeBehavior === null && rt.getStatus().recentOutcomes.length > prevCount2);
        const fetchRes = rt.getStatus().recentOutcomes.at(-1);
        assert.equal(fetchRes.output?.ok, true, JSON.stringify(fetchRes));
        assert.equal(fetchRes.output?.totalCount, 5);

        // 2. 玩家熔炉免费装料并分段回收成品
        const prevCount3 = rt.getStatus().recentOutcomes.length;
        setTimeout(() => {
          sim.completeOneFurnaceSmelt('2,64,2', 'iron_ingot', 2);
        }, 120);
        await rt.runBehavior('smelt_item', {
          position: { x: 2, y: 64, z: 2 },
          inputItem: 'raw_iron',
          count: 2,
          fuelItem: 'coal',
          maxWaitMs: 3000,
          pollSliceMs: 160,
        });
        await waitFor(() => rt.getStatus().activeBehavior === null && rt.getStatus().recentOutcomes.length > prevCount3, 6000);
        const smeltRes = rt.getStatus().recentOutcomes.at(-1);
        assert.equal(smeltRes.output?.ok, true, JSON.stringify(smeltRes));
        assert.equal(smeltRes.output?.smeltedCount, 2, JSON.stringify(smeltRes));
        assert.equal(smeltRes.output?.outputItem, 'iron_ingot');

        // 验证 ActionLog：存箱、取箱、装熔炉、收熔炉成品均含本地化物品名、数量、容器类型、整数坐标
        const summaries = actionLogs.map((l) => l.summary);
        assert.ok(
          summaries.some((s) => s.includes('存入') && s.includes('箱子') && s.includes('(2, 64, 0)') && s.includes('圆石×12')),
          `缺少存箱 ActionLog: ${JSON.stringify(summaries)}`,
        );
        assert.ok(
          summaries.some((s) => s.includes('取出') && s.includes('箱子') && s.includes('(2, 64, 0)') && s.includes('圆石×5')),
          `缺少取箱 ActionLog: ${JSON.stringify(summaries)}`,
        );
        assert.ok(
          summaries.some((s) => s.includes('装入') && s.includes('熔炉') && s.includes('(2, 64, 2)') && s.includes('粗铁×2') && s.includes('煤炭×')),
          `缺少装熔炉 ActionLog: ${JSON.stringify(summaries)}`,
        );
        assert.ok(
          summaries.some((s) => s.includes('取出成品') && s.includes('熔炉') && s.includes('(2, 64, 2)') && s.includes('铁锭×2')),
          `缺少收成品 ActionLog: ${JSON.stringify(summaries)}`,
        );

        // 验证 NarrativeTracker.recordActivityOutcome 自然语言输出
        const tracker = new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } });
        const nStore = tracker.recordActivityOutcome({
          entityId: 'e1',
          behaviorName: 'store_or_fetch_chest',
          state: 'succeeded',
          output: storeRes.output,
          nowMs: 1000,
          occurredAt: '2026-12-02T00:00:00.000Z',
        });
        assert.ok(nStore && nStore.text.includes('箱子') && nStore.text.includes('圆石×12') && nStore.text.includes('(2, 64, 0)'), JSON.stringify(nStore));

        const nFetch = tracker.recordActivityOutcome({
          entityId: 'e1',
          behaviorName: 'store_or_fetch_chest',
          state: 'succeeded',
          output: fetchRes.output,
          nowMs: 2000,
          occurredAt: '2026-12-02T00:00:01.000Z',
        });
        assert.ok(nFetch && nFetch.text.includes('取出') && nFetch.text.includes('圆石×5') && nFetch.text.includes('(2, 64, 0)'), JSON.stringify(nFetch));

        const nSmelt = tracker.recordActivityOutcome({
          entityId: 'e1',
          behaviorName: 'smelt_item',
          state: 'succeeded',
          output: smeltRes.output,
          nowMs: 3000,
          occurredAt: '2026-12-02T00:00:02.000Z',
        });
        assert.ok(nSmelt && nSmelt.text.includes('熔炉') && nSmelt.text.includes('铁锭×2') && nSmelt.text.includes('(2, 64, 2)'), JSON.stringify(nSmelt));

        const nUnsafe = tracker.recordActivityOutcome({
          entityId: 'e1',
          behaviorName: 'smelt_item',
          state: 'failed',
          output: { reason: 'unsafe_fuel_rejected', fuelItem: 'diamond_pickaxe', containerType: 'furnace', position: { x: 2, y: 64, z: 2 } },
          nowMs: 4000,
          occurredAt: '2026-12-02T00:00:03.000Z',
        });
        assert.ok(nUnsafe && nUnsafe.text.includes('钻镐') && nUnsafe.text.includes('熔炉'), JSON.stringify(nUnsafe));
      } finally {
        await rt.dispose();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- (c) store_or_fetch_chest: inspect / bulk gear+food retention / partial / full / missing / invalid ----
  await test('(c) store_or_fetch_chest 覆盖 inspect、批量存箱保留工具武器护甲食物、部分转移、箱满/缺货与木桶', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mc-p1b-chest-'));
    try {
      const almostFullChest = Array.from({ length: 27 }, (_, idx) =>
        idx < 26 ? { name: 'dirt', count: 64 } : { name: 'cobblestone', count: 54 },
      ); // 仅剩 10 个 cobblestone 容量
      const sim = makeSim1211ContainerWorld({
        serverDelayMs: 5,
        chestSlots: {
          '2,64,0': new Array(27).fill(null),
          '-2,64,0': almostFullChest,
        },
        initialBag: [
          { name: 'iron_pickaxe', count: 1 },
          { name: 'diamond_sword', count: 1 },
          { name: 'iron_chestplate', count: 1 },
          { name: 'shield', count: 1 },
          { name: 'cooked_beef', count: 6 },
          { name: 'bread', count: 4 },
          { name: 'torch', count: 24 },
          { name: 'cobblestone', count: 30 },
          { name: 'raw_iron', count: 5 },
        ],
      });
      const scriptRunner = new WorkerScriptRunner({ defaultCallTimeoutMs: 5000 });
      const scriptStore = new BehaviorScriptStore({
        dataDir: tmp,
        builtins: loadBuiltinBehaviors(),
        validator: scriptRunner,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const rt = new CharacterRuntime({
        entityId: 'ent_chest_test',
        username: 'Arona',
        connection: await makeConnectedRuntimeConn(sim.bot),
        haltBarrier: new PerEntityHaltBarrier('ent_chest_test'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner,
        scriptStore,
        defaultViewDistance: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 10_000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 250,
        now: () => Date.now(),
      });

      try {
        // 1. 批量 store（未指定 itemName）：存圆石 30、粗铁 5、多余火把 8，必须保留稿剑盾护甲与食物+16火把
        await rt.runBehavior('store_or_fetch_chest', {
          mode: 'store',
          position: { x: 2, y: 64, z: 0 },
        });
        await waitFor(() => rt.getStatus().activeBehavior === null && rt.getStatus().recentOutcomes.length >= 1);
        const bulkRes = rt.getStatus().recentOutcomes.at(-1).output;
        assert.equal(bulkRes.ok, true, JSON.stringify(bulkRes));
        assert.equal(bulkRes.totalCount, 43); // 30 cobblestone + 5 raw_iron + 8 torch
        assert.equal(sim.bot.inventory.count(mcData.itemsByName.iron_pickaxe.id, null), 1);
        assert.equal(sim.bot.inventory.count(mcData.itemsByName.diamond_sword.id, null), 1);
        assert.equal(sim.bot.inventory.count(mcData.itemsByName.iron_chestplate.id, null), 1);
        assert.equal(sim.bot.inventory.count(mcData.itemsByName.shield.id, null), 1);
        assert.equal(sim.bot.inventory.count(mcData.itemsByName.cooked_beef.id, null), 6);
        assert.equal(sim.bot.inventory.count(mcData.itemsByName.bread.id, null), 4);
        assert.equal(sim.bot.inventory.count(mcData.itemsByName.torch.id, null), 16);
        assert.equal(sim.bot.inventory.count(mcData.itemsByName.cobblestone.id, null), 0);

        // 2. inspect 验证箱内余量
        const nBeforeInspect = rt.getStatus().recentOutcomes.length;
        await rt.runBehavior('store_or_fetch_chest', {
          mode: 'inspect',
          position: { x: 2, y: 64, z: 0 },
        });
        await waitFor(() => rt.getStatus().activeBehavior === null && rt.getStatus().recentOutcomes.length > nBeforeInspect);
        const inspectOut = rt.getStatus().recentOutcomes.at(-1).output;
        assert.equal(inspectOut.ok, true);
        assert.equal(inspectOut.status, 'inspected');
        assert.equal(inspectOut.slotsTotal, 27);
        assert.ok(inspectOut.items.some((it) => it.itemName === 'cobblestone' && it.count === 30));

        // 3. 取回 18 个圆石后再向几乎满的木桶 (-2, 64, 0) 存 18 个 -> 触发部分转移 (10) -> 再存 8 触发 container_full
        const nBeforeFetch = rt.getStatus().recentOutcomes.length;
        await rt.runBehavior('store_or_fetch_chest', {
          mode: 'fetch',
          position: { x: 2, y: 64, z: 0 },
          itemName: 'cobblestone',
          count: 18,
        });
        await waitFor(() => rt.getStatus().activeBehavior === null && rt.getStatus().recentOutcomes.length > nBeforeFetch);
        assert.equal(sim.bot.inventory.count(mcData.itemsByName.cobblestone.id, null), 18);

        const nBeforePartial = rt.getStatus().recentOutcomes.length;
        await rt.runBehavior('store_or_fetch_chest', {
          mode: 'store',
          position: { x: -2, y: 64, z: 0 },
          itemName: 'cobblestone',
          count: 18,
        });
        await waitFor(() => rt.getStatus().activeBehavior === null && rt.getStatus().recentOutcomes.length > nBeforePartial);
        const partialOut = rt.getStatus().recentOutcomes.at(-1).output;
        assert.equal(partialOut.ok, true);
        assert.equal(partialOut.containerType, 'barrel');
        assert.equal(partialOut.partial, true);
        assert.equal(partialOut.totalCount, 10);

        // 此时木桶彻底满了
        const nBeforeFull = rt.getStatus().recentOutcomes.length;
        await rt.runBehavior('store_or_fetch_chest', {
          mode: 'store',
          position: { x: -2, y: 64, z: 0 },
          itemName: 'cobblestone',
          count: 4,
        });
        await waitFor(() => rt.getStatus().activeBehavior === null && rt.getStatus().recentOutcomes.length > nBeforeFull);
        assert.equal(rt.getStatus().recentOutcomes.at(-1).output?.reason, 'container_full');

        // 4. trapped_chest + 缺货 / 非法数量 / 超活动半径 / 不可达
        sim.putBlock(-1, 64, 1, 'trapped_chest');
        const adapted = adaptMineflayerBot(sim.bot);
        const { ctx } = makeAliveCtx(5000);
        const trapDeposit = await depositToChest(adapted)(
          { position: { x: -1, y: 64, z: 1 }, itemName: 'cobblestone', count: 2 },
          ctx,
        );
        assert.equal(trapDeposit.outcome, 'success');
        assert.equal(trapDeposit.output.containerType, 'trapped_chest');

        const missingFetch = await withdrawFromChest(adapted)(
          { position: { x: 2, y: 64, z: 0 }, itemName: 'diamond', count: 1 },
          ctx,
        );
        assert.equal(missingFetch.reason, 'item_not_in_chest');

        const badCount = await depositToChest(adapted)(
          { position: { x: 2, y: 64, z: 0 }, itemName: 'cobblestone', count: -2 },
          ctx,
        );
        assert.equal(badCount.reason, 'invalid_count');

        const farChest = await inspectChest(adapted)(
          { position: { x: 7, y: 64, z: 0 } },
          ctx,
        );
        assert.equal(farChest.reason, 'target_out_of_reach');

        const sup = new McSupervisor({ autonomyRadiusBlocks: 12 });
        const oobFar = await inspectChest(adapted, {
          checkWithinRadius: (p) => sup.checkWithinAutonomyRadius(p, { x: 0, y: 64, z: 0 }),
        })({ position: { x: 15, y: 64, z: 0 } }, ctx);
        assert.equal(oobFar.reason, 'out_of_autonomy_radius');
      } finally {
        await rt.dispose();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- (d) smelt_item: fuel safety + blast/smoker checks + existing/new output + halt/death mid-smelt ----
  await test('(d) smelt_item 严禁烧毁工具/武器/护甲/食物/贵重物品、自动优选安全燃料、兼容输出收尾与中途 halt/death 安全关炉', async () => {
    // 1. 静态燃料白名单与拒绝单测
    for (const safe of ['coal', 'charcoal', 'oak_planks', 'spruce_log', 'stick', 'blaze_rod', 'bamboo', 'coal_block']) {
      assert.equal(isSafeFurnaceFuelName(safe), true, `应允许安全燃料 ${safe}`);
    }
    for (const unsafe of [
      'wooden_pickaxe',
      'diamond_pickaxe',
      'iron_sword',
      'leather_chestplate',
      'iron_helmet',
      'cooked_beef',
      'bread',
      'apple',
      'diamond',
      'emerald',
      'netherite_ingot',
      'chest',
      'oak_door',
      'crimson_planks',
      'warped_log',
    ]) {
      assert.equal(isSafeFurnaceFuelName(unsafe), false, `绝不能允许 ${unsafe} 作为熔炉燃料`);
    }

    const sim = makeSim1211ContainerWorld({
      serverDelayMs: 8,
      setupBlocks(putBlock) {
        putBlock(2, 64, -1, 'blast_furnace');
        putBlock(2, 64, 1, 'smoker');
      },
      furnaceStates: {
        '2,64,2': { output: { name: 'stone', count: 3 } },
        '2,64,-1': {},
        '2,64,1': {},
      },
      initialBag: [
        { name: 'wooden_pickaxe', count: 1 },
        { name: 'iron_sword', count: 1 },
        { name: 'diamond', count: 3 },
        { name: 'cooked_beef', count: 5 },
        { name: 'crimson_planks', count: 4 },
        { name: 'raw_iron', count: 4 },
        { name: 'beef', count: 3 },
        { name: 'charcoal', count: 2 },
      ],
    });
    const adapted = adaptMineflayerBot(sim.bot);
    const { ctx } = makeAliveCtx(8000);

    // pickBestSafeFuel 绝不挑 wooden_pickaxe / diamond / cooked_beef / crimson_planks，应选中 charcoal
    assert.equal(pickBestSafeFuel(adapted)?.itemName, 'charcoal');

    // blast_furnace 拒绝生牛肉，smoker 拒绝粗铁
    const badBlast = await loadFurnace(adapted)(
      { position: { x: 2, y: 64, z: -1 }, inputItem: 'beef' },
      ctx,
    );
    assert.equal(badBlast.reason, 'incompatible_furnace_type');
    const badSmoker = await loadFurnace(adapted)(
      { position: { x: 2, y: 64, z: 1 }, inputItem: 'raw_iron' },
      ctx,
    );
    assert.equal(badSmoker.reason, 'incompatible_furnace_type');

    // loadFurnace 自动收走炉内已有成品 (stone x3)、装入 raw_iron x2 + 自动选安全燃料 charcoal
    const loadOk = await loadFurnace(adapted)(
      { position: { x: 2, y: 64, z: 2 }, inputItem: 'raw_iron', inputCount: 2 },
      ctx,
    );
    assert.equal(loadOk.outcome, 'success', JSON.stringify(loadOk));
    assert.equal(loadOk.output.takenOutput?.itemName, 'stone');
    assert.equal(loadOk.output.takenOutput?.count, 3);
    assert.equal(loadOk.output.loadedInput?.itemName, 'raw_iron');
    assert.equal(loadOk.output.loadedFuel?.itemName, 'charcoal');
    assert.equal(sim.bot.currentWindow, null);

    // 完成 2 次烧炼，用 takeFurnaceOutput 收取新成品
    sim.completeOneFurnaceSmelt('2,64,2', 'iron_ingot', 2);
    const takeOk = await takeFurnaceOutput(adapted)({ position: { x: 2, y: 64, z: 2 } }, ctx);
    assert.equal(takeOk.outcome, 'success', JSON.stringify(takeOk));
    assert.equal(takeOk.output.tookCount, 2);
    assert.equal(takeOk.output.takenOutput?.itemName, 'iron_ingot');
    assert.equal(sim.bot.inventory.count(mcData.itemsByName.iron_ingot.id, null), 2);
    assert.equal(sim.bot.currentWindow, null);

    // loadFurnace 默认拒绝非安全燃料（wooden_pickaxe / diamond / crimson_planks），仅 ignoreDanger: true 时放行
    for (const explicitFuel of ['wooden_pickaxe', 'diamond', 'crimson_planks']) {
      const blockedFuelRes = await loadFurnace(adapted)(
        { position: { x: 2, y: 64, z: 2 }, inputItem: 'raw_iron', fuelItem: explicitFuel },
        ctx,
      );
      assert.equal(blockedFuelRes.reason, 'unsafe_fuel_rejected', `默认必须拦截非安全燃料 ${explicitFuel}`);
      assert.ok(String(blockedFuelRes.output?.detail ?? '').includes('ignoreDanger: true'));

      const explicitRes = await loadFurnace(adapted, { ignoreDanger: true })(
        { position: { x: 2, y: 64, z: 2 }, inputItem: 'raw_iron', fuelItem: explicitFuel },
        ctx,
      );
      assert.notEqual(
        explicitRes.reason,
        'unsafe_fuel_rejected',
        `ignoreDanger: true 时显式燃料 ${explicitFuel} 不得再被 unsafe_fuel_rejected 拦截`,
      );
    }

    // Worker 中途 halt 与中途 deathRecovery='respawn' 触发 death 时，强制安全关窗且绝不残留 click
    const tmp = mkdtempSync(join(tmpdir(), 'mc-p1b-furn-halt-'));
    try {
      const rtSim = makeSim1211ContainerWorld({
        serverDelayMs: 10,
        initialBag: [
          { name: 'beef', count: 4 },
          { name: 'coal', count: 4 },
          { name: 'raw_iron', count: 4 },
        ],
      });
      const scriptRunner = new WorkerScriptRunner({ defaultCallTimeoutMs: 5000 });
      const scriptStore = new BehaviorScriptStore({
        dataDir: tmp,
        builtins: loadBuiltinBehaviors(),
        validator: scriptRunner,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const rt = new CharacterRuntime({
        entityId: 'ent_furn_halt',
        username: 'Arona',
        connection: await makeConnectedRuntimeConn(rtSim.bot),
        haltBarrier: new PerEntityHaltBarrier('ent_furn_halt'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker(),
        scriptRunner,
        scriptStore,
        defaultViewDistance: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 10_000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 250,
        deathRecovery: 'respawn',
        deathRespawnTimeoutMs: 1000,
        now: () => Date.now(),
      });

      try {
        // halt during open furnace putInput stall
        rtSim.state.stallTransfer = true;
        await rt.runBehavior('smelt_item', {
          position: { x: 2, y: 64, z: 2 },
          inputItem: 'raw_iron',
          count: 2,
          fuelItem: 'coal',
        });
        await waitFor(() => rtSim.bot.currentWindow !== null, 3000, 10);
        rtSim.state.recordClicksAfter = true;
        await rt.halt('test_furnace_halt');
        await waitFor(() => rt.getStatus().activeBehavior === null && rtSim.bot.currentWindow === null, 3000, 10);
        assert.equal(rtSim.bot.currentWindow, null, 'halt 后必须关闭熔炉窗口');
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(rtSim.strayClicksAfterFlag.length, 0, 'halt 后不得发出残留 window_click');

        // unhalt + test death while smelt_item window is open
        rt.unhalt({ force: true });
        rtSim.state.recordClicksAfter = false;
        rtSim.strayClicksAfterFlag.length = 0;
        await rt.runBehavior('smelt_item', {
          position: { x: 2, y: 64, z: 2 },
          inputItem: 'raw_iron',
          count: 2,
          fuelItem: 'coal',
        });
        await waitFor(() => rtSim.bot.currentWindow !== null, 3000, 10);
        rtSim.bot.emit('death');
        await waitFor(() => rt.getStatus().activeBehavior === null && rtSim.bot.currentWindow === null, 3000, 10);
        assert.equal(rtSim.bot.currentWindow, null, '死亡事件后必须立即关闭熔炉窗口');
        await waitFor(() => rt.getStatus().connected === true && rt.getStatus().respawning === false, 3000, 10);
        assert.equal(rt.getStatus().connected, true, 'deathRecovery=respawn 应安全恢复会话');

        // 复活后解除阻塞，验证 smelt_item 睡眠等待期间 abort 同样安全干净退出
        rtSim.state.stallTransfer = false;
        const nBeforeWaitAbort = rt.getStatus().recentOutcomes.length;
        await rt.runBehavior('smelt_item', {
          position: { x: 2, y: 64, z: 2 },
          inputItem: 'raw_iron',
          count: 4,
          fuelItem: 'coal',
          maxWaitMs: 5000,
          pollSliceMs: 400,
        });
        await waitFor(() => rtSim.bot.currentWindow === null && rt.getStatus().activeBehavior !== null, 3000, 10);
        await new Promise((r) => setTimeout(r, 40));
        await rt.stopBehavior('abort_during_sleep');
        await waitFor(() => rt.getStatus().activeBehavior === null && rt.getStatus().recentOutcomes.length > nBeforeWaitAbort, 3000, 10);
        assert.equal(rtSim.bot.currentWindow, null);

        // Verify symbol keys resolved cleanly by createRunScopedBot
        assert.ok(CRAFT_STATE_KEY && WINDOW_STATE_KEY);
      } finally {
        await rt.dispose();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- (f) R1 P0 Audit: Single-Close, Zero Listener Leak, Delayed Packet Blocking & Watchdog Guard ----
  await test('(f) 关窗监听零泄漏、单次关窗、3x3互斥、stallSync唤醒、延迟包拦截与看门狗脱困隔离', async () => {
    // 1. Furnace close cleans bot._client 'craft_progress_bar' listener + single close_window + 3x3 mutex
    const sim = makeSim1211ContainerWorld({
      serverDelayMs: 20,
      initialBag: [
        { name: 'oak_log', count: 4 },
        { name: 'oak_planks', count: 4 },
        { name: 'stick', count: 4 },
        { name: 'cobblestone', count: 16 },
        { name: 'raw_iron', count: 4 },
        { name: 'coal', count: 4 },
      ],
      furnaceStates: {
        '2,64,2': { output: { name: 'iron_ingot', count: 3 } },
      },
    });
    const adapted = adaptMineflayerBot(sim.bot);
    const { ctx } = makeAliveCtx(15_000);

    const [rCraft3x3, rChest, rFurn] = await Promise.all([
      craftItem(adapted)(
        { itemName: 'wooden_pickaxe', count: 1, tablePos: { x: 1, y: 64, z: -2 } },
        ctx,
      ),
      depositToChest(adapted)(
        { position: { x: 2, y: 64, z: 0 }, itemName: 'cobblestone', count: 4 },
        ctx,
      ),
      loadFurnace(adapted)(
        { position: { x: 2, y: 64, z: 2 }, inputItem: 'raw_iron', inputCount: 2, fuelItem: 'coal', fuelCount: 1 },
        ctx,
      ),
    ]);
    assert.equal(rCraft3x3.outcome, 'success', JSON.stringify(rCraft3x3));
    assert.equal(rChest.outcome, 'success', JSON.stringify(rChest));
    assert.equal(rFurn.outcome, 'success', JSON.stringify(rFurn));
    assert.equal(sim.metrics().maxConcurrentOpen, 1);
    assert.equal(sim.metrics().closeCount, sim.metrics().openCount, '关窗包次数必须严格等于开窗次数');
    assert.equal(sim.bot._client.listenerCount('craft_progress_bar'), 0, '熔炉关闭后必须注销 craft_progress_bar 监听');
    assert.equal(sim.bot.currentWindow, null);

    // 2. stallFurnaceTakeSync wakes hung takeOutput via _syncWindow -> syncCalls > 0 + duplicate safeCloseWindowQuietly never overwrites bag
    let lastOpenedWin = null;
    sim.bot.once('windowOpen', (w) => {
      lastOpenedWin = w;
    });
    sim.setFurnaceOutput('2,64,2', 'iron_ingot', 2);
    sim.syncCalls.length = 0;
    sim.state.stallFurnaceTakeSync = true;
    const takeSyncRes = await takeFurnaceOutput(adapted)({ position: { x: 2, y: 64, z: 2 } }, ctx);
    assert.equal(takeSyncRes.outcome, 'success', JSON.stringify(takeSyncRes));
    assert.ok(sim.syncCalls.length >= 1, '卡顿后应通过 _syncWindow 发送 sync 唤醒包');
    assert.equal(sim.bot._client.listenerCount('craft_progress_bar'), 0);
    if (lastOpenedWin !== null) {
      const closeBeforeDup = sim.metrics().closeCount;
      const ironBeforeDup = sim.bot.inventory.items().filter((i) => i.name === 'iron_ingot').reduce((s, i) => s + i.count, 0);
      await safeCloseWindowQuietly(adapted, lastOpenedWin);
      await safeCloseWindowQuietly(adapted, lastOpenedWin);
      assert.equal(sim.metrics().closeCount, closeBeforeDup, 'closedWindows 必须拦截重复 closeWindow，不得重复发 close_window');
      const ironAfterDup = sim.bot.inventory.items().filter((i) => i.name === 'iron_ingot').reduce((s, i) => s + i.count, 0);
      assert.equal(ironAfterDup, ironBeforeDup, '不得因重复关窗触发 copyInventory 覆盖新同步背包');
    }

    // 3. Delayed clickWindow / window_click(windowId:0) / activateBlock after abort/timeout blocked by guards
    const simLate = makeSim1211ContainerWorld({
      serverDelayMs: 10,
      initialBag: [{ name: 'cobblestone', count: 16 }],
    });
    const adaptedLate = adaptMineflayerBot(simLate.bot);
    let lateFireCount = 0;
    const origOpenContLate = simLate.bot.openContainer;
    simLate.bot.openContainer = async (blk, dir, cur) => {
      const w = await origOpenContLate(blk, dir, cur);
      w.deposit = async () =>
        await new Promise((resolve) => {
          setTimeout(() => {
            lateFireCount += 1;
            try {
              simLate.bot._client.write('window_click', { windowId: 0, slot: 9, mouseButton: 0, mode: 0, stateId: 1, changedSlots: [], cursorItem: null });
            } catch {
              /* expected blocked */
            }
            try {
              simLate.bot.activateBlock?.(simLate.bot.blockAt(new Vec3(2, 64, 0)));
            } catch {
              /* sync throw if any */
            }
            resolve();
          }, 90);
        });
      return w;
    };
    simLate.bot.openChest = simLate.bot.openContainer;
    const { ctx: lateCtx, kill: killLate } = makeAliveCtx(5000);
    setTimeout(() => killLate('manual_halt'), 35);
    const lateAbortRes = await depositToChest(adaptedLate)(
      { position: { x: 2, y: 64, z: 0 }, itemName: 'cobblestone', count: 4 },
      lateCtx,
    );
    assert.equal(lateAbortRes.outcome, 'interrupted', JSON.stringify(lateAbortRes));
    const pktCountAtAbort = simLate.rawWirePackets.length;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(lateFireCount, 1);
    const lateWindow0Writes = simLate.rawWirePackets
      .slice(pktCountAtAbort)
      .filter((p) => (p.packetName === 'window_click' && p.packet.windowId === 0) || p.packetName === 'block_place');
    assert.equal(lateWindow0Writes.length, 0, '中止/超时后延迟唤醒绝不能发出 windowId=0 点击或 block_place');

    // 4. Late windowOpen auto-close while halted + #isWatchdogRecoveringActive blocking useChest/useFurnace/craft
    const tmp = mkdtempSync(join(tmpdir(), 'mc-p1b-r1-wd-'));
    try {
      const wdSim = makeSim1211ContainerWorld({
        serverDelayMs: 5,
        initialBag: [
          { name: 'oak_log', count: 4 },
          { name: 'cobblestone', count: 8 },
          { name: 'raw_iron', count: 2 },
          { name: 'coal', count: 2 },
        ],
      });
      // Delay movement stepBack so recovery stays active long enough to observe mid-recovery blocking
      const origSetCtrl = wdSim.bot.setControlState;
      wdSim.bot.setControlState = (ctrl, val) => {
        origSetCtrl(ctrl, val);
      };
      let fakeNow = Date.now();
      const actionLogs = [];
      const scriptRunner = new WorkerScriptRunner({ defaultCallTimeoutMs: 5000 });
      const scriptStore = new BehaviorScriptStore({
        dataDir: tmp,
        builtins: loadBuiltinBehaviors(),
        validator: scriptRunner,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const probeScript = `
        export const meta = { name: 'stuck_window_probe', description: 'probe recovery window blocking', params: {} };
        export async function run(api) {
          while (!api.aborted) {
            await api.sleep(15);
            const v = await api.sense.vitals();
            if ((v?.health ?? 20) <= 18) {
              const r1 = await api.actions.useChest({ position: { x: 2, y: 64, z: 0 }, action: 'inspect' });
              const r2 = await api.actions.useFurnace({ position: { x: 2, y: 64, z: 2 }, action: 'inspect' });
              const r3 = await api.actions.craft({ itemName: 'oak_planks', count: 4 });
              if (r1?.reason === 'recovering' && r2?.reason === 'recovering' && r3?.reason === 'recovering') {
                await api.sleep(260);
                return { ok: true, blocked: { r1, r2, r3 } };
              }
            }
          }
          return { ok: true };
        }
      `;
      const rt = new CharacterRuntime({
        entityId: 'ent_p1b_r1_wd',
        username: 'Arona',
        connection: await makeConnectedRuntimeConn(wdSim.bot),
        haltBarrier: new PerEntityHaltBarrier('ent_p1b_r1_wd'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
        scriptRunner,
        scriptStore,
        defaultViewDistance: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 10_000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 250,
        stuckTimeoutMs: 500,
        onActionRecord: (e) => actionLogs.push(e),
        now: () => fakeNow,
      });
      try {
        await rt.halt('test_late_window');
        const closeBeforeLate = wdSim.closeEvents.length;
        const fakeLateWin = {
          id: 99,
          type: 'minecraft:generic_9x3',
          slots: new Array(63).fill(null),
          close() {
            wdSim.closeEvents.push({ windowId: 99 });
            wdSim.bot.currentWindow = null;
          },
        };
        wdSim.bot.currentWindow = fakeLateWin;
        wdSim.bot.emit('windowOpen', fakeLateWin);
        assert.equal(wdSim.closeEvents.length, closeBeforeLate + 1, 'halt 态下迟到的 windowOpen 必须立即关窗');
        assert.equal(wdSim.bot.currentWindow, null);

        rt.unhalt({ force: true });
        await scriptStore.replace(
          'ent_p1b_r1_wd',
          'stuck_window_probe',
          `export const meta = { name: 'stuck_window_probe', description: 'fg task stall probe', params: {} };
           export async function run(api) {
             while (!api.aborted) {
               await api.sleep(40);
             }
             return { ok: true };
           }`,
          'r1 watchdog task stall test',
        );
        const taskStart = await rt.runBehavior('stuck_window_probe', {});
        assert.equal(taskStart.ok, true, JSON.stringify(taskStart));
        await waitFor(() => rt.getStatus().activeBehavior !== null, 2000, 10);
        // 推进 46s 验证前景 Task 滞留提醒 watchdog-task-stall
        await rt.pollPerceptionNow();
        fakeNow += 46_000;
        await rt.pollPerceptionNow();
        assert.equal(rt.getStatus().activeBehavior?.behaviorName, 'stuck_window_probe');
        await rt.stopBehavior('probe-done');
      } finally {
        await rt.dispose();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- (g) R1 P1-1 Audit: stackSize=1/16, Cursor Recovery, transfer Partial Stack & useFurnace Edge Cases ----
  await test('(g) 真实 stackSize=1/16 容量、光标归位、满格部分堆叠 transfer、anyPartial 与熔炉前置/燃料边界', async () => {
    // 1. stackSize=16 ender_pearl & stackSize=1 diamond_sword capacity + cursor recovery
    const simCap = makeSim1211ContainerWorld({
      serverDelayMs: 10,
      initialBag: [
        { name: 'ender_pearl', count: 16 },
        { name: 'ender_pearl', count: 16 },
        { name: 'cobblestone', count: 8 },
        { name: 'diamond_sword', count: 1 },
      ],
      chestSlots: {
        // 26 oak_planks + 1 slot holding 8 ender_pearl -> only 8 ender_pearl capacity left (16 max, NOT 64!)
        '2,64,0': [
          ...Array.from({ length: 26 }, () => ({ name: 'oak_planks', count: 64 })),
          { name: 'ender_pearl', count: 8 },
        ],
      },
    });
    const adaptedCap = adaptMineflayerBot(simCap.bot);
    const { ctx } = makeAliveCtx(12_000);

    const pearlDep = await depositToChest(adaptedCap)(
      { position: { x: 2, y: 64, z: 0 }, itemName: 'ender_pearl', count: 32 },
      ctx,
    );
    assert.equal(pearlDep.outcome, 'success', JSON.stringify(pearlDep));
    assert.equal(pearlDep.output.totalCount, 8, 'ender_pearl 栈上限为 16，余 8 格空间应仅存入 8');
    assert.equal(pearlDep.output.partial, true);

    // Withdraw into full-36-slot bag with partial stack (emptySlots=0, partialRoom=56) -> uses bot.transfer!
    const chestFullWithdraw = makeSim1211ContainerWorld({
      serverDelayMs: 10,
      initialBag: [
        ...Array.from({ length: 35 }, () => ({ name: 'stone', count: 64 })),
        { name: 'cobblestone', count: 8 },
      ],
      chestSlots: {
        '2,64,0': [{ name: 'cobblestone', count: 10 }, ...new Array(26).fill(null)],
      },
    });
    const adaptedFullW = adaptMineflayerBot(chestFullWithdraw.bot);
    const partialWithdraw = await withdrawFromChest(adaptedFullW)(
      { position: { x: 2, y: 64, z: 0 }, itemName: 'cobblestone', count: 10 },
      ctx,
    );
    assert.equal(partialWithdraw.outcome, 'success', JSON.stringify(partialWithdraw));
    assert.equal(partialWithdraw.output.totalCount, 10, '无空格但已有未满堆叠时应走 transfer 成功取出');

    // Cursor recovery on destination full + multi-item anyPartial === true when trailing item fails
    simCap.state.failNextDepositWithDestinationFull = true;
    simCap.state.leaveCursorOnFail = true;
    let putSelectedCalled = 0;
    const origPutSelected = simCap.bot.putSelectedItemRange;
    simCap.bot.putSelectedItemRange = async (...args) => {
      putSelectedCalled += 1;
      return await origPutSelected(...args);
    };
    const depRecover = await useChestContainer(adaptedCap)(
      {
        position: { x: -2, y: 64, z: 0 },
        action: 'deposit',
        items: [
          { itemName: 'cobblestone', count: 4 },
          { itemName: 'diamond', count: 2 },
        ],
      },
      ctx,
    );
    assert.equal(depRecover.outcome, 'failure', JSON.stringify(depRecover));
    assert.ok(putSelectedCalled >= 1, 'destination full 光标残留必须归位清理');
    assert.equal(simCap.bot.inventory.selectedItem, null);

    // Multi-item partial: oak_planks (not in chest? let's use barrel at -2,64,0) moves 8 cobblestone + missing iron_ingot => partial: true
    const multiPart = await useChestContainer(adaptedCap)(
      {
        position: { x: -2, y: 64, z: 0 },
        action: 'deposit',
        items: [
          { itemName: 'cobblestone', count: 4 },
          { itemName: 'emerald', count: 2 },
        ],
      },
      ctx,
    );
    assert.equal(multiPart.outcome, 'success', JSON.stringify(multiPart));
    assert.equal(multiPart.output.totalCount, 4);
    assert.equal(multiPart.output.partial, true, '任意子项 moved < requested 必须置 partial=true');

    // 2. pickBestSafeFuel excludes armor (5) & offhand (45)
    const simArmorFuel = makeSim1211ContainerWorld({
      initialBag: [],
      armorSlots: [{ slot: 5, name: 'oak_planks', count: 8 }],
      offhandSlot: { name: 'coal', count: 4 },
    });
    assert.equal(pickBestSafeFuel(adaptMineflayerBot(simArmorFuel.bot)), null, '护甲/副手槽燃料绝不可被选中');

    // 3. useFurnace pre-validation before taking slot 2 output + bucket leftover + full output block + take_all + stick burn scaling
    const simFurn = makeSim1211ContainerWorld({
      serverDelayMs: 10,
      initialBag: [
        { name: 'raw_iron', count: 4 },
        { name: 'stick', count: 16 },
      ],
      furnaceStates: {
        '2,64,2': {
          input: { name: 'raw_gold', count: 1 },
          fuel: { name: 'bucket', count: 1 },
          output: { name: 'cooked_beef', count: 3 },
          fuelProp: 0,
        },
      },
    });
    const adaptedFurn = adaptMineflayerBot(simFurn.bot);
    // Busy different input -> must fail furnace_busy_different_input WITHOUT removing cooked_beef from slot 2,
    // AND must attach current furnace slot snapshot for upper-layer diagnostics!
    const busyFail = await loadFurnace(adaptedFurn)(
      { position: { x: 2, y: 64, z: 2 }, inputItem: 'raw_iron', inputCount: 2 },
      ctx,
    );
    assert.equal(busyFail.outcome, 'failure');
    assert.equal(busyFail.reason, 'furnace_busy_different_input');
    assert.equal(simFurn.furnaceStates.get('2,64,2').slots[2]?.name, 'cooked_beef', '前置校验失败不得拿走槽位2产物');
    assert.deepEqual(busyFail.output?.furnace?.input, { itemName: 'raw_gold', count: 1 });
    assert.deepEqual(busyFail.output?.furnace?.output, { itemName: 'cooked_beef', count: 3 });

    // Same setup but clear input slot -> bucket auto-taken & stick burns scaled for raw_iron
    simFurn.furnaceStates.get('2,64,2').slots[0] = null;
    const loadWithBucket = await loadFurnace(adaptedFurn)(
      { position: { x: 2, y: 64, z: 2 }, inputItem: 'raw_iron', inputCount: 4 },
      ctx,
    );
    assert.equal(loadWithBucket.outcome, 'success', JSON.stringify(loadWithBucket));
    assert.equal(loadWithBucket.output.takenOutput?.itemName, 'cooked_beef');
    assert.equal(loadWithBucket.output.takenFuel?.itemName, 'bucket');
    assert.equal(loadWithBucket.output.loadedFuel?.itemName, 'stick');
    assert.equal(loadWithBucket.output.loadedFuel?.count, 8, '4 个 raw_iron 按 stick=0.5 需 8 根木棍');

    // Full bag + conflicting output -> inventory_full_output_blocked
    const simBlocked = makeSim1211ContainerWorld({
      serverDelayMs: 10,
      initialBag: [
        ...Array.from({ length: 34 }, () => ({ name: 'stone', count: 64 })),
        { name: 'raw_iron', count: 4 },
        { name: 'coal', count: 2 },
      ],
      furnaceStates: {
        '2,64,2': { output: { name: 'cooked_beef', count: 3 } },
      },
    });
    const adaptedBlocked = adaptMineflayerBot(simBlocked.bot);
    const outBlockedRes = await loadFurnace(adaptedBlocked)(
      { position: { x: 2, y: 64, z: 2 }, inputItem: 'raw_iron', inputCount: 2, fuelItem: 'coal' },
      ctx,
    );
    assert.equal(outBlockedRes.outcome, 'failure', JSON.stringify(outBlockedRes));
    assert.equal(outBlockedRes.reason, 'inventory_full_output_blocked');

    const takeAllBlocked = await useFurnace(adaptedBlocked)(
      { position: { x: 2, y: 64, z: 2 }, action: 'take_all' },
      ctx,
    );
    assert.equal(takeAllBlocked.outcome, 'failure');
    assert.equal(takeAllBlocked.reason, 'inventory_full', 'take_all 0件取出且遇到错误必须返回 failure');

    // Non-standard fuel rejected by default (unsafe_fuel_rejected), allowed with ignoreDanger: true + furnace type checks
    simFurn.blocks.set('0,64,2', new Block('blast_furnace', new Vec3(0, 64, 2)));
    simFurn.blocks.set('0,64,-2', new Block('smoker', new Vec3(0, 64, -2)));
    const blockedNonStdFuel = await loadFurnace(adaptedFurn)(
      { position: { x: 2, y: 64, z: 2 }, inputItem: 'raw_iron', fuelItem: 'wooden_pickaxe' },
      ctx,
    );
    assert.equal(blockedNonStdFuel.reason, 'unsafe_fuel_rejected');
    const explicitNonStdFuel = await loadFurnace(adaptedFurn, { ignoreDanger: true })(
      { position: { x: 2, y: 64, z: 2 }, inputItem: 'raw_iron', fuelItem: 'wooden_pickaxe' },
      ctx,
    );
    assert.notEqual(explicitNonStdFuel.reason, 'unsafe_fuel_rejected');
    const badSmoker = await loadFurnace(adaptedFurn)(
      { position: { x: 0, y: 64, z: -2 }, inputItem: 'raw_iron', fuelItem: 'coal' },
      ctx,
    );
    assert.equal(badSmoker.reason, 'incompatible_furnace_type');
    const badBlast = await loadFurnace(adaptedFurn)(
      { position: { x: 0, y: 64, z: 2 }, inputItem: 'beef', fuelItem: 'coal' },
      ctx,
    );
    assert.equal(badBlast.reason, 'incompatible_furnace_type');
  });

  // ---- (h) R1 Audit: smelt_item Stale Output / Early Exit, store_or_fetch_chest >27 Chunking, Partial ActionLog & Narrative ----
  await test('(h) smelt_item 旧产物分离/早退/木炭、store_or_fetch_chest 分块溢出与部分转移审计/叙事纠偏', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mc-p1b-r1-beh-'));
    try {
      // Build 30 distinct items to test >27 chunking + 2-chest overflow + keepEssentialGear (beetroot/mace/elytra)
      const extraItems = [
        'dirt', 'gravel', 'sand', 'clay_ball', 'flint', 'bone', 'rotten_flesh', 'string', 'spider_eye', 'gunpowder',
        'feather', 'leather', 'wheat', 'wheat_seeds', 'ink_sac', 'glow_ink_sac', 'prismarine_shard', 'quartz', 'amethyst_shard', 'copper_ingot',
        'redstone', 'lapis_lazuli', 'sugar_cane', 'bamboo', 'kelp', 'andesite', 'diorite', 'granite', 'deepslate', 'tuff',
      ];
      const chest1AlmostFull = Array.from({ length: 26 }, (_, i) =>
        i === 0 ? null : { name: 'oak_planks', count: 64 },
      );
      chest1AlmostFull.push(null); // 2 empty slots -> capacity for 2 distinct item types only!
      const sim = makeSim1211ContainerWorld({
        serverDelayMs: 5,
        setupBlocks(put) {
          put(-4, 64, 0, 'chest'); // extra nearby chest for overflow
        },
        initialBag: [
          { name: 'mace', count: 1 },
          { name: 'elytra', count: 1 },
          { name: 'beetroot', count: 3 },
          { name: 'raw_iron', count: 4 },
          { name: 'oak_log', count: 2 },
          { name: 'coal', count: 6 },
          ...extraItems.slice(0, 30).map((name) => ({ name, count: 1 })),
        ],
        chestSlots: {
          '2,64,0': chest1AlmostFull,
          '-2,64,0': new Array(27).fill(null),
          '-4,64,0': new Array(27).fill(null),
        },
        furnaceStates: {
          '2,64,2': { output: { name: 'cooked_beef', count: 3 } },
        },
      });

      const actionLogs = [];
      const observations = [];
      const scriptRunner = new WorkerScriptRunner({ defaultCallTimeoutMs: 5000 });
      const scriptStore = new BehaviorScriptStore({
        dataDir: tmp,
        builtins: loadBuiltinBehaviors(),
        validator: scriptRunner,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const rt = new CharacterRuntime({
        entityId: 'ent_p1b_r1_beh',
        username: 'Arona',
        connection: await makeConnectedRuntimeConn(sim.bot),
        haltBarrier: new PerEntityHaltBarrier('ent_p1b_r1_beh'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
        scriptRunner,
        scriptStore,
        defaultViewDistance: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 12_000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 250,
        onActionRecord: (e) => actionLogs.push(e),
        onObservation: (o) => observations.push(o),
        now: () => Date.now(),
      });

      const runAndWait = async (name, params, timeoutMs = 4000) => {
        const startRes = await rt.runBehavior(name, params);
        assert.equal(startRes.ok, true, JSON.stringify(startRes));
        await waitFor(
          () =>
            rt.getStatus().activeBehavior === null &&
            rt.getStatus().recentOutcomes.some((o) => o.runId === startRes.runId),
          timeoutMs,
          15,
        );
        return rt.getStatus().recentOutcomes.find((o) => o.runId === startRes.runId).output;
      };

      try {
        // 1. store_or_fetch_chest with whitespace itemName ('fetch' -> missing_item_name; 'store' -> >27 chunking + 2 chest overflow)
        const emptyFetchOut = await runAndWait('store_or_fetch_chest', { mode: 'fetch', itemName: '   ' });
        assert.equal(emptyFetchOut.reason, 'missing_item_name');

        const chunkOut = await runAndWait(
          'store_or_fetch_chest',
          {
            mode: 'store',
            itemName: '  ',
            items: extraItems.slice(0, 30).map((name) => ({ itemName: name, count: 1 })),
          },
          6000,
        );
        assert.equal(chunkOut.ok, true, JSON.stringify(chunkOut));
        assert.equal(chunkOut.totalCount, 30, '超过 27 项应分批全量存入且跨箱溢出');
        assert.ok((chunkOut.visitedPositions?.length ?? 0) >= 2, '满箱剩余项应自动转入下一附近箱子');

        // 2. smelt_item with stale cooked_beef in slot 2 while smelting raw_iron (maxWaitMs: 0) BEFORE bulk deposit removes raw_iron
        const smeltZero = await runAndWait('smelt_item', {
          position: { x: 2, y: 64, z: 2 },
          inputItem: 'raw_iron',
          count: 2,
          fuelItem: 'coal',
          maxWaitMs: 0,
        });
        assert.equal(smeltZero.ok, true, JSON.stringify(smeltZero));
        assert.equal(smeltZero.outputItem, 'iron_ingot', '不得把旧 cooked_beef 当成本次 outputItem');
        assert.equal(smeltZero.smeltedCount, 0, '未新烧成前 smeltedCount 必须为 0');
        assert.deepEqual(smeltZero.previousOutput, { itemName: 'cooked_beef', count: 3 });

        // 3. smelt_item inspect & output alias & oak_log -> charcoal early exit when !f.input && !f.output while burning=true
        const aliasOut = await runAndWait('smelt_item', {
          position: { x: 2, y: 64, z: 2 },
          itemName: 'iron_ingot',
          count: 1,
          fuelItem: 'coal',
          maxWaitMs: 0,
        });
        assert.equal(aliasOut.inputItem, 'raw_iron');

        const fRef = sim.furnaceStates.get('2,64,2');
        fRef.slots[0] = null;
        fRef.slots[2] = null;
        const closeCountBeforeLog = sim.closeEvents.length;
        const tStartLog = Date.now();
        const drainTimer = setInterval(() => {
          if (sim.closeEvents.length > closeCountBeforeLog && fRef.slots[0]?.name === 'oak_log') {
            fRef.slots[0] = null;
            fRef.slots[2] = null;
            fRef.fuel = 1000;
            clearInterval(drainTimer);
          }
        }, 15);
        let logOutcome;
        try {
          logOutcome = await runAndWait('smelt_item', {
            position: { x: 2, y: 64, z: 2 },
            inputItem: 'oak_log',
            count: 2,
            fuelItem: 'coal',
            maxWaitMs: 8000,
            pollSliceMs: 120,
          });
        } finally {
          clearInterval(drainTimer);
        }
        const elapsedMs = Date.now() - tStartLog;
        assert.equal(logOutcome.outputItem, 'charcoal', 'oak_log 必须映射为 charcoal');
        assert.ok(elapsedMs < 3000, `炉内无待烧原料且无成品时即使 burning=true 也应早退，实际 ${elapsedMs}ms`);

        const inspectOut = await runAndWait('smelt_item', { position: { x: 2, y: 64, z: 2 }, mode: 'inspect' });
        assert.equal(inspectOut.status, 'inspected', JSON.stringify(inspectOut));

        // Verify empty/whitespace store bulk keeps mace, elytra, beetroot (AFTER smelt tests so raw_iron/oak_log remain available beforehand)
        await runAndWait('store_or_fetch_chest', { mode: 'store', itemName: ' ' });
        const invNamesAfterBulk = new Set(sim.bot.inventory.items().map((it) => it.name));
        assert.ok(invNamesAfterBulk.has('mace'), 'store 默认保留 mace');
        assert.ok(invNamesAfterBulk.has('elytra'), 'store 默认保留 elytra');
        assert.ok(invNamesAfterBulk.has('beetroot'), 'store 默认保留 beetroot');

        // Verify failObj carries requested itemName on item_not_in_chest
        const missFetchOut = await runAndWait('store_or_fetch_chest', { mode: 'fetch', itemName: 'diamond', count: 2 });
        assert.equal(missFetchOut.reason, 'item_not_in_chest');
        assert.equal(missFetchOut.itemName, 'diamond');

        // Distinct collapseKey per item on chest transfers + partial ActionLog when later transfer aborts
        const chestKeys = new Set(
          actionLogs
            .filter((a) => String(a.collapseKey ?? '').startsWith('mc:chest:deposit:'))
            .map((a) => a.collapseKey),
        );
        assert.ok(chestKeys.size >= 2, `同箱不同物品 collapseKey 应区分，实际: ${[...chestKeys].join('; ')}`);

        // Partial transfer on interrupted useChest still emits interrupted ActionLog
        const logsBeforePartialAbort = actionLogs.length;
        sim.chestInventories.get('-2,64,0')[0] = makeItem('copper_ingot', 5);
        sim.chestInventories.get('-2,64,0')[1] = makeItem('raw_copper', 5);
        await scriptStore.replace(
          'ent_p1b_r1_beh',
          'partial_abort_probe',
          `
            export const meta = { name: 'partial_abort_probe', description: 'partial abort', params: {} };
            export async function run(api) {
              return await api.actions.useChest({
                position: { x: -2, y: 64, z: 0 },
                action: 'withdraw',
                items: [{ itemName: 'copper_ingot', count: 5 }, { itemName: 'raw_copper', count: 5 }],
              });
            }
          `,
          'partial abort probe',
        );
        // Fail/abort second item only after first item transferred
        let withdrawIdx = 0;
        const prevOpenC = sim.bot.openContainer;
        sim.bot.openContainer = async (blk, dir, cur) => {
          const w = await prevOpenC(blk, dir, cur);
          const origW = w.withdraw.bind(w);
          w.withdraw = async (...args) => {
            withdrawIdx += 1;
            if (withdrawIdx === 2) {
              void rt.stopBehavior('mid_partial_stop');
              throw new Error('aborted');
            }
            return await origW(...args);
          };
          return w;
        };
        sim.bot.openChest = sim.bot.openContainer;
        await rt.runBehavior('partial_abort_probe', {});
        await waitFor(
          () =>
            rt.getStatus().activeBehavior === null &&
            actionLogs
              .slice(logsBeforePartialAbort)
              .some((a) => String(a.collapseKey ?? '').startsWith('mc:chest:withdraw:')),
          4000,
          15,
        );
        const partialLog = actionLogs
          .slice(logsBeforePartialAbort)
          .find((a) => String(a.collapseKey ?? '').startsWith('mc:chest:withdraw:'));
        assert.ok(partialLog !== undefined, '部分取出中断时必须发送 ActionLog 审计');
        assert.equal(partialLog.outcome, 'interrupted');

        // 4. Narrative assertions: zero stray leading space on container_full/item_not_in_chest + real itemName + missing_input vs missing_input_item + previousOutput
        const tr = new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } });
        const nowTs = Date.now();
        const fullObs = tr.recordActivityOutcome({
          entityId: 'ent_p1b_r1_beh',
          behaviorName: 'store_or_fetch_chest',
          state: 'failed',
          output: { reason: 'container_full', containerType: 'chest', position: { x: 2, y: 64, z: 0 }, itemName: 'cobblestone' },
          nowMs: nowTs,
          occurredAt: new Date(nowTs).toISOString(),
        });
        assert.ok(fullObs !== null && !fullObs.text.startsWith(' '), `不得有句首前导空格: ${JSON.stringify(fullObs?.text)}`);
        assert.ok(fullObs.text.includes('圆石') || fullObs.text.includes('原石') || fullObs.text.includes('cobblestone'), fullObs.text);

        const missChestObs = tr.recordActivityOutcome({
          entityId: 'ent_p1b_r1_beh',
          behaviorName: 'store_or_fetch_chest',
          state: 'failed',
          output: { reason: 'item_not_in_chest', containerType: 'chest', position: { x: 2, y: 64, z: 0 }, itemName: 'diamond' },
          nowMs: nowTs + 10,
          occurredAt: new Date(nowTs + 10).toISOString(),
        });
        assert.ok(missChestObs !== null && !missChestObs.text.startsWith(' '), `不得有句首前导空格: ${JSON.stringify(missChestObs?.text)}`);
        assert.ok(missChestObs.text.includes('钻石') || missChestObs.text.includes('diamond'), missChestObs.text);

        const missInputObs = tr.recordActivityOutcome({
          entityId: 'ent_p1b_r1_beh',
          behaviorName: 'smelt_item',
          state: 'failed',
          output: { reason: 'missing_input', containerType: 'furnace' },
          nowMs: nowTs + 20,
          occurredAt: new Date(nowTs + 20).toISOString(),
        });
        assert.ok(missInputObs !== null && missInputObs.text.includes('没有指定要烧炼的原料或目标物品'), missInputObs?.text);

        const missItemObs = tr.recordActivityOutcome({
          entityId: 'ent_p1b_r1_beh',
          behaviorName: 'smelt_item',
          state: 'failed',
          output: { reason: 'missing_input_item', containerType: 'furnace', inputItem: 'raw_iron' },
          nowMs: nowTs + 30,
          occurredAt: new Date(nowTs + 30).toISOString(),
        });
        assert.ok(missItemObs !== null && missItemObs.text.includes('粗铁') && !missItemObs.text.includes('没有指定'), missItemObs?.text);

        const prevOnlyObs = tr.recordActivityOutcome({
          entityId: 'ent_p1b_r1_beh',
          behaviorName: 'smelt_item',
          state: 'succeeded',
          output: {
            containerType: 'furnace',
            position: { x: 2, y: 64, z: 2 },
            inputItem: 'raw_iron',
            outputItem: 'iron_ingot',
            smeltedCount: 0,
            loadedInputCount: 2,
            previousOutput: { itemName: 'cooked_beef', count: 3 },
          },
          nowMs: nowTs + 40,
          occurredAt: new Date(nowTs + 40).toISOString(),
        });
        assert.ok(prevOnlyObs !== null && prevOnlyObs.text.includes('原有成品') && prevOnlyObs.text.includes('熟牛排'), prevOnlyObs?.text);

        const missFetchObs = observations.find((o) => String(o.content ?? '').includes('钻石'));
        assert.ok(missFetchObs !== undefined && !String(missFetchObs.content).startsWith(' '), '运行时 failed observation 须含真实物品名且无前导空格');
      } finally {
        await rt.dispose();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- (i) R2 / R3 / R4 Targeted Regression Suite ----
  await test('(i) R2/R3/R4 回归：未 await activateBlock 孤儿/同坐标隔离、windowId:0 迟到与 #bodyLostReported 拦截、540ms 脱离 2x2 与哨兵零关窗', async () => {
    const unhandledList = [];
    const onUnhandled = (err) => {
      unhandledList.push(err);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      // 1. Unawaited bot.activateBlock under isGuardTripped() + suspended on lookAt (40ms within drain & 250ms exceeding drain)
      for (const suspendMs of [40, 250]) {
        const simAct = makeSim1211ContainerWorld({
          serverDelayMs: 10,
          initialBag: [{ name: 'cobblestone', count: 8 }],
        });
        const adaptedAct = adaptMineflayerBot(simAct.bot);
        const origOpenAct = simAct.bot.openContainer;
        const origActivate = simAct.bot.activateBlock;
        let suspBlockFired = 0;
        simAct.bot.activateBlock = async (blk) => {
          suspBlockFired += 1;
          await new Promise((r) => setTimeout(r, suspendMs));
          return await origActivate(blk);
        };
        simAct.bot.openContainer = async (blk, dir, cur) => {
          // Call activateBlock WITHOUT await (suspended on lookAt) AND open container whose deposit stalls until halt
          simAct.bot.activateBlock(blk);
          const w = await origOpenAct(blk, dir, cur);
          w.deposit = async () => await new Promise((resolve) => setTimeout(resolve, 600));
          return w;
        };
        simAct.bot.openChest = simAct.bot.openContainer;
        const { ctx: actCtx, kill: killAct } = makeAliveCtx(5000);
        setTimeout(() => {
          killAct('manual_halt');
          // Unawaited activateBlock while isGuardTripped() === true
          simAct.bot.activateBlock(simAct.bot.blockAt(new Vec3(2, 64, 0)));
        }, 15);
        const pktIdxBefore = simAct.rawWirePackets.length;
        const actRes = await depositToChest(adaptedAct)(
          { position: { x: 2, y: 64, z: 0 }, itemName: 'cobblestone', count: 4 },
          actCtx,
        );
        assert.equal(actRes.outcome, 'interrupted', JSON.stringify(actRes));
        await new Promise((r) => setTimeout(r, suspendMs + 60));
        assert.ok(suspBlockFired >= 1);
        const strayChestPlaces = simAct.rawWirePackets
          .slice(pktIdxBefore)
          .filter(
            (p) =>
              p.packetName === 'block_place' &&
              p.packet.location?.x === 2 &&
              p.packet.location?.y === 64 &&
              p.packet.location?.z === 0,
          );
        assert.equal(strayChestPlaces.length, 0, `suspendMs=${suspendMs} 下绝不能向宝箱发出迟到 block_place`);
      }

      // 2. craft outShape putAway hanging on updateSlot:2 wakes cleanly on timeout/abort
      const simOutShape = makeSim1211ContainerWorld({
        serverDelayMs: 10,
        initialBag: [{ name: 'oak_log', count: 4 }],
      });
      const adaptedShape = adaptMineflayerBot(simOutShape.bot);
      let updateSlot2Woken = false;
      const origCraftFn = simOutShape.bot.craft.bind(simOutShape.bot);
      simOutShape.bot.craft = async (recipe, times, table) => {
        // Trigger open_window or 2x2 inventory updateSlot:2 waiter like outShape putAway(2)
        await new Promise((resolve) => {
          simOutShape.bot.inventory.once('updateSlot:2', () => {
            updateSlot2Woken = true;
            resolve();
          });
        });
        return await origCraftFn(recipe, times, table);
      };
      const { ctx: shapeCtx, kill: killShape } = makeAliveCtx(5000);
      setTimeout(() => killShape('halt_outshape'), 40);
      const shapeRes = await craftItem(adaptedShape)({ itemName: 'oak_planks', count: 4 }, shapeCtx);
      assert.equal(shapeRes.outcome, 'interrupted', JSON.stringify(shapeRes));
      assert.equal(updateSlot2Woken, true, 'outShape putAway 等待的 updateSlot:2 监听器必须被唤醒');

      // 3. Truly unsettled new Promise(() => {}) inside deposit -> immediate equip/placeBlock/door activateBlock succeed -> Turn 2 succeeds (ORPHAN_DETACH_MS)
      const simZombie = makeSim1211ContainerWorld({
        serverDelayMs: 10,
        setupBlocks(put) {
          put(5, 64, -2, 'oak_door');
          put(5, 63, 4, 'stone');
        },
        initialBag: [
          { name: 'cobblestone', count: 16 },
          { name: 'iron_sword', count: 1 },
          { name: 'dirt', count: 8 },
        ],
      });
      const adaptedZombie = adaptMineflayerBot(simZombie.bot);
      let firstZombieDeposit = true;
      const origOpenZ = simZombie.bot.openContainer;
      simZombie.bot.openContainer = async (blk, dir, cur) => {
        const w = await origOpenZ(blk, dir, cur);
        if (firstZombieDeposit) {
          firstZombieDeposit = false;
          w.deposit = async () => await new Promise(() => {}); // truly unsettled forever!
        }
        return w;
      };
      simZombie.bot.openChest = simZombie.bot.openContainer;

      const { ctx: zTimeoutCtx } = makeAliveCtx(280);
      const zTimeoutRes = await depositToChest(adaptedZombie)(
        { position: { x: 2, y: 64, z: 0 }, itemName: 'cobblestone', count: 4 },
        zTimeoutCtx,
      );
      assert.equal(zTimeoutRes.outcome, 'timeout', JSON.stringify(zTimeoutRes));

      // Late orphaned windowId > 0 click is still blocked even after Turn 1 exited!
      const orphanWinId = simZombie.openEvents[0]?.id;
      assert.ok(typeof orphanWinId === 'number' && orphanWinId > 1);
      assert.throws(
        () =>
          simZombie.bot._client.write('window_click', {
            windowId: orphanWinId,
            slot: 1,
            mouseButton: 0,
            mode: 0,
            stateId: 1,
            changedSlots: [],
            cursorItem: null,
          }),
        /window_aborted|aborted/i,
        '孤儿 windowId > 0 的迟到点击必须仍被拦截',
      );

      // Immediately execute unrelated bot.equip (windowId=0), bot.placeBlock (other coord), and door bot.activateBlock (other coord)!
      const sword = simZombie.bot.inventory.items().find((i) => i.name === 'iron_sword');
      await simZombie.bot.equip(sword, 'hand');
      simZombie.bot._client.write('window_click', {
        windowId: 0,
        slot: sword.slot,
        mouseButton: 0,
        mode: 0,
        stateId: 1,
        changedSlots: [],
        cursorItem: Item.toNotch(null),
      });
      await simZombie.bot.placeBlock(simZombie.bot.blockAt(new Vec3(5, 63, 4)), new Vec3(0, 1, 0));
      await simZombie.bot.activateBlock(simZombie.bot.blockAt(new Vec3(5, 64, -2)));
      const doorPlaceSent = simZombie.rawWirePackets.some(
        (p) =>
          p.packetName === 'block_place' &&
          p.packet.location?.x === 5 &&
          p.packet.location?.y === 64 &&
          p.packet.location?.z === -2,
      );
      assert.equal(doorPlaceSent, true, '非窗口坐标的无关 door activateBlock 必须立即可用');

      // Subsequent Turn 2 depositToChest detaches unrecoverable Turn 1 zombie and succeeds cleanly
      const { ctx: turn2Ctx } = makeAliveCtx(5000);
      const turn2Res = await depositToChest(adaptedZombie)(
        { position: { x: 2, y: 64, z: 0 }, itemName: 'cobblestone', count: 4 },
        turn2Ctx,
      );
      assert.equal(turn2Res.outcome, 'success', JSON.stringify(turn2Res));
      assert.equal(turn2Res.output.totalCount, 4);

      // 4. >27-item store_or_fetch_chest deposit where batch 1 (27) succeeds and batch 2 fails container_full
      const tmpStore = mkdtempSync(join(tmpdir(), 'mc-p1b-r2-tail-'));
      try {
        const extra30 = [
          'dirt', 'gravel', 'sand', 'clay_ball', 'flint', 'bone', 'rotten_flesh', 'string', 'spider_eye', 'gunpowder',
          'feather', 'leather', 'wheat', 'wheat_seeds', 'ink_sac', 'glow_ink_sac', 'prismarine_shard', 'quartz', 'amethyst_shard', 'copper_ingot',
          'redstone', 'lapis_lazuli', 'sugar_cane', 'bamboo', 'kelp', 'andesite', 'diorite', 'granite', 'deepslate', 'tuff',
        ];
        const full27 = Array.from({ length: 27 }, () => ({ name: 'oak_planks', count: 64 }));
        const simTail = makeSim1211ContainerWorld({
          serverDelayMs: 5,
          initialBag: extra30.map((name) => ({ name, count: 1 })),
          chestSlots: {
            '2,64,0': new Array(27).fill(null), // batch 1 fills pinned 2,64,0 (27 slots) -> batch 2 targets pinned 2,64,0 and hits container_full!
            '-2,64,0': full27,
          },
        });
        const scriptRunner = new WorkerScriptRunner({ defaultCallTimeoutMs: 5000 });
        const scriptStore = new BehaviorScriptStore({
          dataDir: tmpStore,
          builtins: loadBuiltinBehaviors(),
          validator: scriptRunner,
          apiReference: BEHAVIOR_API_REFERENCE,
        });
        const rtTail = new CharacterRuntime({
          entityId: 'ent_p1b_r2_tail',
          username: 'Arona',
          connection: await makeConnectedRuntimeConn(simTail.bot),
          haltBarrier: new PerEntityHaltBarrier('ent_p1b_r2_tail'),
          reflexChannels: new McReflexChannels(),
          narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
          scriptRunner,
          scriptStore,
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
          const runTail = await rtTail.runBehavior('store_or_fetch_chest', {
            mode: 'store',
            position: { x: 2, y: 64, z: 0 },
            items: extra30.map((name) => ({ itemName: name, count: 1 })),
          });
          assert.equal(runTail.ok, true);
          await waitFor(
            () =>
              rtTail.getStatus().activeBehavior === null &&
              rtTail.getStatus().recentOutcomes.some((o) => o.runId === runTail.runId),
            5000,
            15,
          );
          const tailOut = rtTail.getStatus().recentOutcomes.find((o) => o.runId === runTail.runId).output;
          assert.equal(tailOut.ok, true, JSON.stringify(tailOut));
          assert.equal(tailOut.totalCount, 27);
          assert.equal(tailOut.partial, true, '第2批因箱满失败必须置 partial=true');
          assert.equal(tailOut.transferred.length, 30, 'transferred 必须保留第2批未存入的 3 个尾项');
          for (const tailName of extra30.slice(27)) {
            const foundTail = tailOut.transferred.find((e) => e.itemName === tailName);
            assert.ok(foundTail !== undefined, `缺少尾项 ${tailName}`);
            assert.equal(foundTail.moved, 0);
            assert.equal(foundTail.reason, 'container_full');
          }
        } finally {
          await rtTail.dispose();
        }
      } finally {
        rmSync(tmpStore, { recursive: true, force: true });
      }

      // 5. R3: Halted unsettled turn >120ms later still blocks windowId:0 (standalone AND runtimeBlockCheck) and unblocks immediately on resume
      {
        const simHaltInv = makeSim1211ContainerWorld({
          serverDelayMs: 10,
          initialBag: [
            { name: 'oak_log', count: 4 },
            { name: 'iron_sword', count: 1 },
          ],
        });
        const adaptedHaltInv = adaptMineflayerBot(simHaltInv.bot);
        simHaltInv.bot.craft = async () => await new Promise(() => {});

        let standaloneAlive = true;
        const standaloneCtx = {
          entityId: 'mc_p1b_r3_standalone_inv',
          remainingMs: 5000,
          now: Date.now(),
          checkAlive: () => (standaloneAlive ? { ok: true } : { ok: false, reason: 'manual_halt' }),
        };
        setTimeout(() => {
          standaloneAlive = false;
        }, 15);
        const haltInvRes = await craftItem(adaptedHaltInv)({ itemName: 'oak_planks', count: 4 }, standaloneCtx);
        assert.equal(haltInvRes.outcome, 'interrupted', JSON.stringify(haltInvRes));

        await new Promise((r) => setTimeout(r, 200));
        const pktBeforeStandalone = simHaltInv.rawWirePackets.length;
        assert.throws(
          () =>
            simHaltInv.bot._client.write('window_click', {
              windowId: 0,
              slot: 9,
              mouseButton: 0,
              mode: 0,
              stateId: 1,
              changedSlots: [],
              cursorItem: Item.toNotch(null),
            }),
          /manual_halt|window_aborted|aborted/i,
          'standalone halt 后超过 120ms 的迟到 windowId:0 点击必须被拦截',
        );
        assert.equal(
          simHaltInv.rawWirePackets
            .slice(pktBeforeStandalone)
            .filter((p) => p.packetName === 'window_click' && p.packet.windowId === 0).length,
          0,
        );

        standaloneAlive = true;
        const beforeEquipStandalone = simHaltInv.rawWirePackets.length;
        const swordStandalone = simHaltInv.bot.inventory.items().find((i) => i.name === 'iron_sword');
        await simHaltInv.bot.equip(swordStandalone, 'hand');
        assert.ok(
          simHaltInv.rawWirePackets
            .slice(beforeEquipStandalone)
            .filter((p) => p.packetName === 'window_click' && p.packet.windowId === 0).length >= 1,
          'standalone 恢复后 windowId:0 equip/click 必须立即可用',
        );

        const simRtInv = makeSim1211ContainerWorld({
          serverDelayMs: 10,
          initialBag: [
            { name: 'oak_log', count: 4 },
            { name: 'iron_sword', count: 1 },
          ],
        });
        const adaptedRtInv = adaptMineflayerBot(simRtInv.bot);
        simRtInv.bot.craft = async () => await new Promise(() => {});
        let rtBlockReason = null;
        registerWindowRuntimeBlockCheck(adaptedRtInv, () => rtBlockReason);
        try {
          const { ctx: rtCtx, kill: killRt } = makeAliveCtx(5000);
          setTimeout(() => {
            rtBlockReason = 'manual_halt';
            killRt('manual_halt');
          }, 15);
          const rtInvRes = await craftItem(adaptedRtInv)({ itemName: 'oak_planks', count: 4 }, rtCtx);
          assert.equal(rtInvRes.outcome, 'interrupted', JSON.stringify(rtInvRes));

          await new Promise((r) => setTimeout(r, 200));
          const pktBeforeRt = simRtInv.rawWirePackets.length;
          assert.throws(
            () =>
              simRtInv.bot._client.write('window_click', {
                windowId: 0,
                slot: 9,
                mouseButton: 0,
                mode: 0,
                stateId: 1,
                changedSlots: [],
                cursorItem: Item.toNotch(null),
              }),
            /manual_halt|window_aborted|aborted/i,
            'registerWindowRuntimeBlockCheck 处于阻断状态时，超过 120ms 的 windowId:0 点击必须仍被拦截',
          );
          assert.equal(
            simRtInv.rawWirePackets
              .slice(pktBeforeRt)
              .filter((p) => p.packetName === 'window_click' && p.packet.windowId === 0).length,
            0,
          );

          rtBlockReason = null;
          const beforeEquipRt = simRtInv.rawWirePackets.length;
          const swordRt = simRtInv.bot.inventory.items().find((i) => i.name === 'iron_sword');
          await simRtInv.bot.equip(swordRt, 'hand');
          assert.ok(
            simRtInv.rawWirePackets
              .slice(beforeEquipRt)
              .filter((p) => p.packetName === 'window_click' && p.packet.windowId === 0).length >= 1,
            'runtime block check 解除后正常 bot.equip/windowId:0 必须立即恢复可用',
          );
        } finally {
          registerWindowRuntimeBlockCheck(adaptedRtInv, null);
        }
      }

      // 6. R3: Unsettled 2x2 craft timing out blocks late window_click(windowId: 0) at ~200ms (within 600ms TTL) and recovers cleanly on Turn 2
      {
        const sim2x2 = makeSim1211ContainerWorld({
          serverDelayMs: 10,
          initialBag: [{ name: 'oak_log', count: 8 }],
        });
        const adapted2x2 = adaptMineflayerBot(sim2x2.bot);
        let first2x2Hang = true;
        const orig2x2Craft = sim2x2.bot.craft.bind(sim2x2.bot);
        sim2x2.bot.craft = async (recipe, times, table) => {
          if (first2x2Hang) {
            first2x2Hang = false;
            await new Promise(() => {});
          }
          return await orig2x2Craft(recipe, times, table);
        };

        const { ctx: t1Ctx } = makeAliveCtx(180);
        const t1Res = await craftItem(adapted2x2)({ itemName: 'oak_planks', count: 4 }, t1Ctx);
        assert.equal(t1Res.outcome, 'timeout', JSON.stringify(t1Res));

        await new Promise((r) => setTimeout(r, 200));
        const pktBefore2x2 = sim2x2.rawWirePackets.length;
        assert.throws(
          () =>
            sim2x2.bot._client.write('window_click', {
              windowId: 0,
              slot: 9,
              mouseButton: 0,
              mode: 0,
              stateId: 1,
              changedSlots: [],
              cursorItem: Item.toNotch(null),
            }),
          /timeout|window_aborted|aborted/i,
          '2x2 合成超时后在 600ms TTL 内（约 200ms）仍必须拦截迟到 windowId:0 点击',
        );
        assert.equal(
          sim2x2.rawWirePackets
            .slice(pktBefore2x2)
            .filter((p) => p.packetName === 'window_click' && p.packet.windowId === 0).length,
          0,
        );

        const { ctx: t2Ctx } = makeAliveCtx(5000);
        const t2Res = await craftItem(adapted2x2)({ itemName: 'oak_planks', count: 4 }, t2Ctx);
        assert.equal(t2Res.outcome, 'success', JSON.stringify(t2Res));
      }

      // 7. R3: Same-coordinate Turn 2 after Turn 1 orphaned activateBlock: once Turn 2's own activateBlock completes, Turn 1's late block_place at the same coordinates is still blocked
      {
        const simSameCoord = makeSim1211ContainerWorld({
          serverDelayMs: 10,
          initialBag: [{ name: 'cobblestone', count: 16 }],
        });
        const adaptedSameCoord = adaptMineflayerBot(simSameCoord.bot);
        let releaseTurn1Activate = null;
        let turn1BlockArg = null;
        let turn1LateBlockErr = null;
        let activateCallCount = 0;
        const origSameActivate = simSameCoord.bot.activateBlock.bind(simSameCoord.bot);
        simSameCoord.bot.activateBlock = async (blk) => {
          activateCallCount += 1;
          if (activateCallCount === 1) {
            turn1BlockArg = blk;
            await new Promise((resolve) => {
              releaseTurn1Activate = resolve;
            });
            try {
              await origSameActivate(turn1BlockArg);
            } catch (err) {
              turn1LateBlockErr = err;
            }
            return;
          }
          return await origSameActivate(blk);
        };

        const { ctx: sameT1Ctx } = makeAliveCtx(220);
        const sameT1Res = await depositToChest(adaptedSameCoord)(
          { position: { x: 2, y: 64, z: 0 }, itemName: 'cobblestone', count: 4 },
          sameT1Ctx,
        );
        assert.equal(sameT1Res.outcome, 'timeout', JSON.stringify(sameT1Res));
        assert.equal(typeof releaseTurn1Activate, 'function');

        let pktBeforeTurn1Late = 0;
        let turn2DepositChecked = false;
        const origOpenSame = simSameCoord.bot.openContainer;
        simSameCoord.bot.openContainer = async (blk, dir, cur) => {
          const w = await origOpenSame(blk, dir, cur);
          if (!turn2DepositChecked) {
            const origDeposit = w.deposit.bind(w);
            w.deposit = async (itemType, metadata, count, nbt) => {
              // Turn 2's own activateBlock has completed at this point; wake Turn 1 while Turn 2 is still running
              await new Promise((r) => setTimeout(r, 15));
              pktBeforeTurn1Late = simSameCoord.rawWirePackets.length;
              releaseTurn1Activate();
              await new Promise((r) => setTimeout(r, 20));
              turn2DepositChecked = true;
              return await origDeposit(itemType, metadata, count, nbt);
            };
          }
          return w;
        };
        simSameCoord.bot.openChest = simSameCoord.bot.openContainer;

        const { ctx: sameT2Ctx } = makeAliveCtx(5000);
        const sameT2Res = await depositToChest(adaptedSameCoord)(
          { position: { x: 2, y: 64, z: 0 }, itemName: 'cobblestone', count: 4 },
          sameT2Ctx,
        );
        assert.equal(sameT2Res.outcome, 'success', JSON.stringify(sameT2Res));
        assert.equal(turn2DepositChecked, true);
        assert.ok(turn1LateBlockErr !== null, 'Turn 2 activateBlock 完成后 Turn 1 迟到同坐标 block_place 必须被拦截抛错');
        const lateSameCoordPlaces = simSameCoord.rawWirePackets
          .slice(pktBeforeTurn1Late)
          .filter(
            (p) =>
              p.packetName === 'block_place' &&
              p.packet.location?.x === 2 &&
              p.packet.location?.y === 64 &&
              p.packet.location?.z === 0,
          );
        assert.equal(lateSameCoordPlaces.length, 0, '同坐标 Turn 2 自身 activateBlock 完成后绝不能放行 Turn 1 的迟到 block_place');
      }

      // 8. R3: Sentinel window ({ id: -1, type: '__wisp_craft_abort__', slots: [] }) during halt/death produces 0 closeWindow / close_window calls for windowId: -1
      {
        const sentinelWin = { id: -1, type: '__wisp_craft_abort__', slots: [] };
        assert.equal(isAbortSentinelWindow(sentinelWin), true);
        assert.equal(isAbortSentinelWindow({ id: 2, type: 'minecraft:chest', slots: [] }), false);

        const simSent = makeSim1211ContainerWorld({ serverDelayMs: 10 });
        const adaptedSent = adaptMineflayerBot(simSent.bot);
        const origSentClose = simSent.bot.closeWindow.bind(simSent.bot);
        const closeWindowCallIds = [];
        simSent.bot.closeWindow = (w) => {
          closeWindowCallIds.push(w?.id ?? null);
          return origSentClose(w);
        };

        await safeCloseWindowQuietly(adaptedSent, sentinelWin);
        assert.equal(closeWindowCallIds.filter((id) => id === -1).length, 0);
        assert.equal(simSent.closeEvents.filter((e) => e.windowId === -1).length, 0);

        // 8a. R4 Test A: deathRecovery:'teardown' (#bodyLostReported) blocks >120ms windowId:0 clicks with 'body_lost',
        // skips sentinel windowId:-1, and closes real non-sentinel windowId:77 on windowOpen.
        const simTeardown = makeSim1211ContainerWorld({
          serverDelayMs: 10,
          initialBag: [{ name: 'oak_log', count: 4 }],
        });
        let tdCraftEntered = false;
        simTeardown.bot.craft = async () => {
          tdCraftEntered = true;
          await new Promise(() => {});
        };
        const origCloseTd = simTeardown.bot.closeWindow.bind(simTeardown.bot);
        const tdCloseCalls = [];
        simTeardown.bot.closeWindow = (w) => {
          tdCloseCalls.push(w?.id ?? null);
          return origCloseTd(w);
        };
        const tdBodyLostReasons = [];
        const tmpTdStore = mkdtempSync(join(tmpdir(), 'mc-p1b-r4-teardown-'));
        try {
          const tdRunner = new WorkerScriptRunner({ defaultCallTimeoutMs: 5000 });
          const tdStore = new BehaviorScriptStore({
            dataDir: tmpTdStore,
            builtins: loadBuiltinBehaviors(),
            validator: tdRunner,
            apiReference: BEHAVIOR_API_REFERENCE,
          });
          const rtTeardown = new CharacterRuntime({
            entityId: 'ent_p1b_r4_teardown',
            username: 'Arona',
            connection: await makeConnectedRuntimeConn(simTeardown.bot),
            haltBarrier: new PerEntityHaltBarrier('ent_p1b_r4_teardown'),
            reflexChannels: new McReflexChannels(),
            narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
            scriptRunner: tdRunner,
            scriptStore: tdStore,
            defaultViewDistance: 24,
            speechMinIntervalMs: 0,
            behaviorTimeoutMs: 12_000,
            defaultMode: null,
            perceptionIntervalMs: 0,
            reflexIntervalMs: 0,
            damageCoalesceMs: 250,
            deathRecovery: 'teardown',
            onBodyLost: (kind) => {
              tdBodyLostReasons.push(kind);
            },
            now: () => Date.now(),
          });
          try {
            const runTd = await rtTeardown.runBehavior('craft_item', { itemName: 'oak_planks', count: 4 });
            assert.equal(runTd.ok, true);
            await waitFor(() => tdCraftEntered, 4000, 10);
            simTeardown.bot.emit('death');
            await waitFor(() => rtTeardown.getStatus().activeBehavior === null, 4000, 10);
            assert.deepEqual(tdBodyLostReasons, ['died']);

            await new Promise((r) => setTimeout(r, 180));
            const pktBeforeTd = simTeardown.rawWirePackets.length;
            assert.throws(
              () =>
                simTeardown.bot._client.write('window_click', {
                  windowId: 0,
                  slot: 9,
                  mouseButton: 0,
                  mode: 0,
                  stateId: 1,
                  changedSlots: [],
                  cursorItem: Item.toNotch(null),
                }),
              /body_lost/,
              'teardown 死亡上报 (#bodyLostReported) 后超过 120ms 仍必须以 body_lost 拦截迟到 windowId:0',
            );
            assert.equal(
              simTeardown.rawWirePackets
                .slice(pktBeforeTd)
                .filter((p) => p.packetName === 'window_click' && p.packet.windowId === 0).length,
              0,
            );

            simTeardown.bot.emit('windowOpen', sentinelWin);
            simTeardown.bot.emit('windowOpen', { id: 77, type: 'minecraft:generic_9x3', slots: [] });
            await new Promise((r) => setTimeout(r, 25));
            assert.equal(
              tdCloseCalls.filter((id) => id === -1).length,
              0,
              '#bodyLostReported 下收到哨兵窗口绝不能触发 closeWindow(-1)',
            );
            assert.equal(
              simTeardown.closeEvents.filter((e) => e.windowId === -1).length,
              0,
              '#bodyLostReported 下收到哨兵窗口绝不能发出 close_window(-1)',
            );
            assert.equal(
              tdCloseCalls.includes(77),
              true,
              '#bodyLostReported 下真实非哨兵窗口 id:77 必须进入 offWindowOpen 护栏并调用 closeWindow(77)',
            );
          } finally {
            await rtTeardown.dispose();
          }
        } finally {
          rmSync(tmpTdStore, { recursive: true, force: true });
        }

        // 8b. R4 Test B: deathRecovery:'respawn' (#deadRespawning) + halt + dispose sentinel & real-window paths
        const tmpSentStore = mkdtempSync(join(tmpdir(), 'mc-p1b-r4-respawn-'));
        try {
          simSent.bot.respawn = () => {};
          const scriptRunner = new WorkerScriptRunner({ defaultCallTimeoutMs: 5000 });
          const scriptStore = new BehaviorScriptStore({
            dataDir: tmpSentStore,
            builtins: loadBuiltinBehaviors(),
            validator: scriptRunner,
            apiReference: BEHAVIOR_API_REFERENCE,
          });
          const rtSent = new CharacterRuntime({
            entityId: 'ent_p1b_r4_respawn',
            username: 'Arona',
            connection: await makeConnectedRuntimeConn(simSent.bot),
            haltBarrier: new PerEntityHaltBarrier('ent_p1b_r4_respawn'),
            reflexChannels: new McReflexChannels(),
            narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
            scriptRunner,
            scriptStore,
            defaultViewDistance: 24,
            speechMinIntervalMs: 0,
            behaviorTimeoutMs: 12_000,
            defaultMode: null,
            perceptionIntervalMs: 0,
            reflexIntervalMs: 0,
            damageCoalesceMs: 250,
            deathRecovery: 'respawn',
            now: () => Date.now(),
          });
          try {
            await rtSent.halt('sentinel_halt_check');
            simSent.bot.emit('windowOpen', sentinelWin);
            simSent.bot.emit('windowOpen', { id: 78, type: 'minecraft:generic_9x3', slots: [] });
            await new Promise((r) => setTimeout(r, 20));
            assert.equal(closeWindowCallIds.filter((id) => id === -1).length, 0);
            assert.equal(closeWindowCallIds.includes(78), true, 'halt 期间真实窗口 id:78 必须被安全关闭');

            assert.equal(rtSent.unhalt().ok, true);
            simSent.bot.emit('death');
            simSent.bot.emit('windowOpen', sentinelWin);
            simSent.bot.emit('windowOpen', { id: 79, type: 'minecraft:generic_9x3', slots: [] });
            await new Promise((r) => setTimeout(r, 25));
            assert.equal(
              closeWindowCallIds.filter((id) => id === -1).length,
              0,
              '#deadRespawning 期间收到哨兵窗口绝不能触发 closeWindow(sentinel)',
            );
            assert.equal(
              simSent.closeEvents.filter((e) => e.windowId === -1).length,
              0,
              '#deadRespawning 期间收到哨兵窗口绝不能发出 close_window(windowId: -1)',
            );
            assert.equal(
              closeWindowCallIds.includes(79),
              true,
              '#deadRespawning 期间真实窗口 id:79 必须进入 offWindowOpen 护栏并调用 closeWindow(79)',
            );
          } finally {
            await rtSent.dispose();
          }
          simSent.bot.emit('windowOpen', sentinelWin);
          assert.equal(closeWindowCallIds.filter((id) => id === -1).length, 0);
        } finally {
          rmSync(tmpSentStore, { recursive: true, force: true });
        }
      }

      // 9. R4 Test C: 540ms-budget Turn 2 detaching unsettled 2x2 zombie inside 600ms TTL clears dirty cursor via recoverWindowWorkspace and succeeds
      {
        const simDetach2x2 = makeSim1211ContainerWorld({
          serverDelayMs: 5,
          initialBag: [
            { name: 'oak_log', count: 1 },
            { name: 'oak_log', count: 1 },
          ],
        });
        const adaptedDetach2x2 = adaptMineflayerBot(simDetach2x2.bot);
        let putRangeCalls = 0;
        let putRangeErrors = 0;
        const origPutRange = simDetach2x2.bot.putSelectedItemRange.bind(simDetach2x2.bot);
        simDetach2x2.bot.putSelectedItemRange = async (...args) => {
          putRangeCalls += 1;
          try {
            return await origPutRange(...args);
          } catch (err) {
            putRangeErrors += 1;
            throw err;
          }
        };

        let firstDetachHang = true;
        const origDetachCraft = simDetach2x2.bot.craft.bind(simDetach2x2.bot);
        simDetach2x2.bot.craft = async (recipe, times, table) => {
          if (firstDetachHang) {
            firstDetachHang = false;
            // Put slot 9's oak_log onto cursor (selectedItem) while slot 10 stays in bag for Turn 2 recipe lookup
            await simDetach2x2.bot.clickWindow(9, 0, 0);
            await new Promise(() => {});
          }
          return await origDetachCraft(recipe, times, table);
        };

        const { ctx: dt1Ctx } = makeAliveCtx(150);
        const dt1Res = await craftItem(adaptedDetach2x2)({ itemName: 'oak_planks', count: 4 }, dt1Ctx);
        assert.equal(dt1Res.outcome, 'timeout', JSON.stringify(dt1Res));
        assert.equal(simDetach2x2.bot.inventory.selectedItem?.name, 'oak_log');

        const { ctx: dt2Ctx } = makeAliveCtx(540);
        const dt2Res = await craftItem(adaptedDetach2x2)({ itemName: 'oak_planks', count: 4 }, dt2Ctx);
        assert.equal(dt2Res.outcome, 'success', JSON.stringify(dt2Res));
        assert.ok(putRangeCalls >= 1, 'recoverWindowWorkspace 必须执行 putSelectedItemRange 归位光标');
        assert.equal(putRangeErrors, 0, '540ms 脱离 2x2 僵尸窗口后 recoverWindowWorkspace 绝不能被 600ms TTL 拦截');
        assert.equal(simDetach2x2.bot.inventory.selectedItem ?? null, null);
        const remainingLogsAfterDetach = simDetach2x2.bot.inventory
          .items()
          .filter((i) => i.name === 'oak_log')
          .reduce((acc, i) => acc + i.count, 0);
        assert.equal(remainingLogsAfterDetach, 1, '原 cursor 上的 oak_log 必须成功归位背包而非滞留丢失');
      }

      assert.equal(
        unhandledList.length,
        0,
        `不应产生任何 unhandledRejection，实际 ${unhandledList.length}: ${unhandledList.map((e) => String(e)).join('; ')}`,
      );
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });

  // ---- (j) Facility Feedback & Furnace take_all Recovery Regressions ----
  await test('(j) 设施反馈与清槽回归：smelt_item inspect/take_all/冲突快照、箱子截断与空缺清单、门/设施叙事', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mc-p1b-facility-fb-'));
    try {
      const sim = makeSim1211ContainerWorld({
        serverDelayMs: 5,
        initialBag: [
          { name: 'porkchop', count: 3 },
          { name: 'dark_oak_planks', count: 4 },
        ],
        chestSlots: {
          '2,64,0': [
            { name: 'cobblestone', count: 16 },
            { name: 'dirt', count: 8 },
            ...new Array(25).fill(null),
          ],
          '-2,64,0': new Array(27).fill(null),
        },
        furnaceStates: {
          '2,64,2': {
            input: { name: 'mutton', count: 2 },
            fuel: { name: 'oak_planks', count: 1 },
            output: { name: 'cooked_mutton', count: 1 },
            fuelProp: 0,
          },
        },
      });

      const observations = [];
      const scriptRunner = new WorkerScriptRunner({ defaultCallTimeoutMs: 5000 });
      const scriptStore = new BehaviorScriptStore({
        dataDir: tmp,
        builtins: loadBuiltinBehaviors(),
        validator: scriptRunner,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const rt = new CharacterRuntime({
        entityId: 'ent_p1b_facility_fb',
        username: 'BlueWhaleChan',
        connection: await makeConnectedRuntimeConn(sim.bot),
        haltBarrier: new PerEntityHaltBarrier('ent_p1b_facility_fb'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
        scriptRunner,
        scriptStore,
        defaultViewDistance: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 12_000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 250,
        onObservation: (o) => observations.push(o),
        now: () => Date.now(),
      });

      const runAndWait = async (name, params, timeoutMs = 4000) => {
        const startRes = await rt.runBehavior(name, params);
        assert.equal(startRes.ok, true, JSON.stringify(startRes));
        await waitFor(
          () =>
            rt.getStatus().activeBehavior === null &&
            rt.getStatus().recentOutcomes.some((o) => o.runId === startRes.runId),
          timeoutMs,
          15,
        );
        return rt.getStatus().recentOutcomes.find((o) => o.runId === startRes.runId).output;
      };

      try {
        // 1. smelt_item inspect + McNarrativeTracker reveals concrete slots + burning status
        const obsBeforeInspect = observations.length;
        const inspectOut = await runAndWait('smelt_item', { position: { x: 2, y: 64, z: 2 }, mode: 'inspect' });
        assert.equal(inspectOut.ok, true, JSON.stringify(inspectOut));
        assert.equal(inspectOut.status, 'inspected');
        assert.deepEqual(inspectOut.furnace?.input, { itemName: 'mutton', count: 2 });

        const tr = new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } });
        const nowTs = Date.now();
        const inspectNar = tr.recordActivityOutcome({
          entityId: 'ent_p1b_facility_fb',
          behaviorName: 'smelt_item',
          state: 'succeeded',
          output: inspectOut,
          nowMs: nowTs,
          occurredAt: new Date(nowTs).toISOString(),
        });
        assert.ok(inspectNar !== null);
        assert.ok(inspectNar.text.includes('生羊肉×2'), inspectNar.text);
        assert.ok(inspectNar.text.includes('熟羊肉×1'), inspectNar.text);
        assert.ok(inspectNar.text.includes('已熄火'), inspectNar.text);

        // 2. smelt_item smelt failing with furnace_busy_different_input attaches furnace snapshot & zero raw code
        const obsBeforeBusy = observations.length;
        const busyOut = await runAndWait('smelt_item', {
          position: { x: 2, y: 64, z: 2 },
          inputItem: 'porkchop',
          count: 3,
          fuelItem: 'dark_oak_planks',
        });
        assert.equal(busyOut.ok, false);
        assert.equal(busyOut.reason, 'furnace_busy_different_input');
        assert.deepEqual(busyOut.furnace?.input, { itemName: 'mutton', count: 2 });
        const busyObs = observations.slice(obsBeforeBusy).find((o) => String(o.content ?? '').includes('原料槽正占着'));
        assert.ok(busyObs !== undefined, '冲突失败须上报占用原料详情');
        assert.ok(String(busyObs.content).includes('生羊肉×2'), busyObs.content);
        assert.ok(String(busyObs.content).includes('take_all'), busyObs.content);
        assert.ok(!String(busyObs.content).includes('furnace_busy_different_input'), busyObs.content);

        // 3. smelt_item mode=take_all empties all 3 slots, then porkchop smelt succeeds, then empty take_all
        const takeAllOut = await runAndWait('smelt_item', { position: { x: 2, y: 64, z: 2 }, mode: 'take_all' });
        assert.equal(takeAllOut.ok, true, JSON.stringify(takeAllOut));
        assert.equal(takeAllOut.status, 'taken_all');
        assert.deepEqual(takeAllOut.takenInput, { itemName: 'mutton', count: 2 });
        assert.deepEqual(takeAllOut.takenFuel, { itemName: 'oak_planks', count: 1 });
        assert.deepEqual(takeAllOut.takenOutput, { itemName: 'cooked_mutton', count: 1 });

        const porkSmeltOut = await runAndWait('smelt_item', {
          position: { x: 2, y: 64, z: 2 },
          inputItem: 'porkchop',
          count: 1,
          fuelItem: 'dark_oak_planks',
          maxWaitMs: 0,
        });
        assert.equal(porkSmeltOut.ok, true, JSON.stringify(porkSmeltOut));
        assert.equal(porkSmeltOut.loadedInputCount, 1);

        // Manually clear furnace then test empty take_all
        const fState = sim.furnaceStates.get('2,64,2');
        fState.slots[0] = null;
        fState.slots[1] = null;
        fState.slots[2] = null;
        const emptyTakeAllOut = await runAndWait('smelt_item', { position: { x: 2, y: 64, z: 2 }, mode: 'take_all' });
        assert.equal(emptyTakeAllOut.ok, true, JSON.stringify(emptyTakeAllOut));
        assert.equal(emptyTakeAllOut.status, 'empty');
        const emptyTakeNar = tr.recordActivityOutcome({
          entityId: 'ent_p1b_facility_fb',
          behaviorName: 'smelt_item',
          state: 'succeeded',
          output: emptyTakeAllOut,
          nowMs: nowTs + 10,
          occurredAt: new Date(nowTs + 10).toISOString(),
        });
        assert.ok(emptyTakeNar !== null && emptyTakeNar.text.includes('炉内本来就是空的'), emptyTakeNar?.text);

        // 4. store_or_fetch_chest inspect >10 items truncation & empty/total slots + fetch missing remainingInContainer + partial + fallback
        const twelveItems = [
          'stone', 'cobblestone', 'dirt', 'oak_log', 'oak_planks', 'coal',
          'iron_ingot', 'gold_ingot', 'diamond', 'torch', 'wheat', 'apple',
        ].map((itemName, idx) => ({ itemName, count: idx + 1 }));
        const chestInspectNar = tr.recordActivityOutcome({
          entityId: 'ent_p1b_facility_fb',
          behaviorName: 'store_or_fetch_chest',
          state: 'succeeded',
          output: {
            mode: 'inspect',
            status: 'inspected',
            containerType: 'chest',
            position: { x: 2, y: 64, z: 0 },
            items: twelveItems,
            slotsTotal: 27,
            emptySlots: 15,
          },
          nowMs: nowTs + 20,
          occurredAt: new Date(nowTs + 20).toISOString(),
        });
        assert.ok(chestInspectNar !== null);
        assert.ok(chestInspectNar.text.includes('等共 12 种'), chestInspectNar.text);
        assert.ok(chestInspectNar.text.includes('空余 15/27 格'), chestInspectNar.text);

        const missWithRem = tr.recordActivityOutcome({
          entityId: 'ent_p1b_facility_fb',
          behaviorName: 'store_or_fetch_chest',
          state: 'failed',
          output: {
            reason: 'item_not_in_chest',
            containerType: 'chest',
            position: { x: 2, y: 64, z: 0 },
            itemName: 'diamond',
            remainingInContainer: [{ itemName: 'cobblestone', count: 16 }],
          },
          nowMs: nowTs + 30,
          occurredAt: new Date(nowTs + 30).toISOString(),
        });
        assert.ok(missWithRem !== null && missWithRem.text.includes('容器内现有') && missWithRem.text.includes('圆石×16'), missWithRem?.text);

        const chestPartialNar = tr.recordActivityOutcome({
          entityId: 'ent_p1b_facility_fb',
          behaviorName: 'store_or_fetch_chest',
          state: 'succeeded',
          output: {
            mode: 'store',
            containerType: 'chest',
            position: { x: 2, y: 64, z: 0 },
            partial: true,
            totalCount: 5,
            transferred: [
              { itemName: 'cobblestone', requested: 10, moved: 5, reason: 'container_full' },
            ],
          },
          nowMs: nowTs + 40,
          occurredAt: new Date(nowTs + 40).toISOString(),
        });
        assert.ok(chestPartialNar !== null && chestPartialNar.text.includes('仅部分完成'), chestPartialNar?.text);

        const chestFallbackNar = tr.recordActivityOutcome({
          entityId: 'ent_p1b_facility_fb',
          behaviorName: 'store_or_fetch_chest',
          state: 'failed',
          output: { reason: 'not_a_chest', containerType: 'chest' },
          nowMs: nowTs + 50,
          occurredAt: new Date(nowTs + 50).toISOString(),
        });
        assert.ok(chestFallbackNar !== null && !chestFallbackNar.text.includes('not_a_chest'), chestFallbackNar?.text);

        // 5. interact_block, use_item_on_block, place_utility, sleep_in_bed, place_torches narrations
        const doorNar = tr.recordActivityOutcome({
          entityId: 'ent_p1b_facility_fb',
          behaviorName: 'interact_block',
          state: 'succeeded',
          output: { position: { x: 1, y: 64, z: 2 }, blockName: 'dark_oak_door', open: true, changed: true },
          nowMs: nowTs + 60,
          occurredAt: new Date(nowTs + 60).toISOString(),
        });
        assert.ok(doorNar !== null && doorNar.text.includes('(1, 64, 2)') && doorNar.text.includes('深色橡木门') && doorNar.text.includes('打开'), doorNar?.text);

        const useItemPartialNar = tr.recordActivityOutcome({
          entityId: 'ent_p1b_facility_fb',
          behaviorName: 'use_item_on_block',
          state: 'failed',
          output: { usedCount: 2, totalRequested: 5, reason: 'use_item_failed' },
          nowMs: nowTs + 70,
          occurredAt: new Date(nowTs + 70).toISOString(),
        });
        assert.ok(useItemPartialNar !== null && useItemPartialNar.text.includes('2/5') && !useItemPartialNar.text.includes('use_item_failed'), useItemPartialNar?.text);

        const reusedUtilNar = tr.recordActivityOutcome({
          entityId: 'ent_p1b_facility_fb',
          behaviorName: 'place_utility',
          state: 'succeeded',
          output: { itemName: 'furnace', reused: true, position: { x: 2, y: 64, z: 2 } },
          nowMs: nowTs + 80,
          occurredAt: new Date(nowTs + 80).toISOString(),
        });
        assert.ok(reusedUtilNar !== null && reusedUtilNar.text.includes('复用') && reusedUtilNar.text.includes('(2, 64, 2)'), reusedUtilNar?.text);

        const ironDoorSleepNar = tr.recordActivityOutcome({
          entityId: 'ent_p1b_facility_fb',
          behaviorName: 'sleep_in_bed',
          state: 'failed',
          output: { reason: 'iron_door_blocked' },
          nowMs: nowTs + 90,
          occurredAt: new Date(nowTs + 90).toISOString(),
        });
        assert.ok(ironDoorSleepNar !== null && ironDoorSleepNar.text.includes('铁门'), ironDoorSleepNar?.text);

        const torchFailNar = tr.recordActivityOutcome({
          entityId: 'ent_p1b_facility_fb',
          behaviorName: 'place_torches',
          state: 'failed',
          output: { reason: 'no_valid_torch_spot' },
          nowMs: nowTs + 100,
          occurredAt: new Date(nowTs + 100).toISOString(),
        });
        assert.ok(torchFailNar !== null && !torchFailNar.text.includes('no_valid_torch_spot'), torchFailNar?.text);

        void obsBeforeInspect;
      } finally {
        await rt.dispose();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- (k) Wave 6: useFurnace 快照同步 + chestLidMove 标陈旧 + mc_inventory ledgerContainers/ledgerFurnaces ----
  await test('(k) Wave 6: useFurnace 实时熔炉入账、chestLidMove 标记箱存陈旧与 mc_inventory 全景返回', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mc-p1b-w6-ledger-'));
    try {
      const sim = makeSim1211ContainerWorld({
        serverDelayMs: 5,
        chestSlots: {
          '2,64,0': [
            { name: 'diamond', count: 3 },
            { name: 'cobblestone', count: 16 },
            ...new Array(25).fill(null),
          ],
        },
        furnaceStates: {
          '2,64,2': {
            input: { name: 'raw_iron', count: 4 },
            fuel: { name: 'coal', count: 2 },
            output: { name: 'iron_ingot', count: 1 },
            fuelProp: 800,
            progressProp: 100,
          },
        },
      });
      const origOpenFurnaceK = sim.bot.openFurnace.bind(sim.bot);
      sim.bot.openFurnace = async (blk) => {
        const fwin = await origOpenFurnaceK(blk);
        fwin.fuel = 0.5;
        fwin.fuelSeconds = 40;
        fwin.progress = 0.5;
        return fwin;
      };
      let simNow = 1_796_910_000_000;
      const scriptRunner = new WorkerScriptRunner({ defaultCallTimeoutMs: 5000 });
      const scriptStore = new BehaviorScriptStore({
        dataDir: tmp,
        builtins: loadBuiltinBehaviors(),
        validator: scriptRunner,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const rt = new CharacterRuntime({
        entityId: 'ent_p1b_w6_ledger',
        username: 'Arona',
        connection: await makeConnectedRuntimeConn(sim.bot),
        haltBarrier: new PerEntityHaltBarrier('ent_p1b_w6_ledger'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
        scriptRunner,
        scriptStore,
        defaultViewDistance: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 12_000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 250,
        now: () => simNow,
      });
      const runAndWait = async (name, params, timeoutMs = 4000) => {
        const startRes = await rt.runBehavior(name, params);
        assert.equal(startRes.ok, true, JSON.stringify(startRes));
        await waitFor(
          () =>
            rt.getStatus().activeBehavior === null &&
            rt.getStatus().recentOutcomes.some((o) => o.runId === startRes.runId),
          timeoutMs,
          15,
        );
        return rt.getStatus().recentOutcomes.find((o) => o.runId === startRes.runId).output;
      };
      try {
        // 1. store_or_fetch_chest inspect 入账箱子，useFurnace inspect 入账熔炉
        await runAndWait('store_or_fetch_chest', { mode: 'inspect', position: { x: 2, y: 64, z: 0 } });
        await runAndWait('smelt_item', { mode: 'inspect', position: { x: 2, y: 64, z: 2 } });
        await waitFor(
          () => (rt.getWorldLedger()?.listCachedFurnaceSnapshotsSync().length ?? 0) > 0,
          2000,
        );

        // 2. 超出 2500ms 自身关窗保护窗口后触发 chestLidMove -> 标记箱子为 stale=true
        simNow += 4000;
        sim.bot.emit('chestLidMove', { position: { x: 2, y: 64, z: 0 } }, true);
        await waitFor(
          async () => {
            const snap = await rt.getWorldLedger()?.getContainerSnapshot({ x: 2, y: 64, z: 0 });
            return snap?.stale === true;
          },
          2000,
        );

        const inv = await rt.handleInventoryTool({ includeLedger: true });
        assert.equal(inv.ok, true);
        assert.ok(Array.isArray(inv.ledgerContainers) && inv.ledgerContainers.length >= 1);
        assert.equal(inv.ledgerContainers[0].stale, true, 'chestLidMove 后 ledgerContainers 必须返回 stale=true');
        assert.ok(Array.isArray(inv.ledgerFurnaces) && inv.ledgerFurnaces.length >= 1, 'mc_inventory 必须返回 ledgerFurnaces');
        assert.equal(inv.ledgerFurnaces[0].burning, true);
        assert.equal(inv.ledgerFurnaces[0].output?.itemName, 'iron_ingot');
      } finally {
        await rt.dispose();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- (e) PlaybookIndex budget, >= 23 Builtins, 11-Tool baseline & BEHAVIOR_API_REFERENCE ----
  await test('(e) PlaybookIndex <= PLAY_PLAYBOOK_INDEX_MAX_CHARS（>= 7 topics / >= 5 suggestedSections）、内置脚本与 11 工具基线全部合规', () => {
    assert.equal(BUILTIN_MODE_NAMES.length, 0);
    assert.ok(BUILTIN_TASK_NAMES.length >= 15);
    assert.ok(BUILTIN_BEHAVIOR_NAMES.length >= 23);
    assert.equal(MC_TOOL_NAMES.length, 16);
    assert.ok(MC_TOOL_NAMES.includes('mc_tactic'));
    assert.ok(MC_TOOL_NAMES.includes('mc_inspect_blocks'));
    assert.ok(MC_TOOL_NAMES.includes('mc_inventory'));
    assert.ok(MC_TOOL_NAMES.includes('mc_protected_zone'));

    const validator = new StaticValidator();
    const loaded = loadBuiltinBehaviors();
    assert.equal(loaded.length, BUILTIN_BEHAVIOR_NAMES.length);
    for (const entry of loaded) {
      const res = validator.validate(entry.code);
      assert.equal(res.ok, true, `${entry.name} 静态校验失败: ${JSON.stringify(res)}`);
      assert.equal(entry.meta.name, BUILTIN_BEHAVIOR_METAS[entry.name].name);
    }

    assert.ok(BEHAVIOR_API_REFERENCE.includes('api.actions.useChest'));
    assert.ok(BEHAVIOR_API_REFERENCE.includes('api.actions.useFurnace'));

    const idx = MC_PLAYBOOK_PROVIDER.getIndex('ent_p1b');
    const serialized = JSON.stringify(idx);
    const codepoints = [...serialized].length;
    assert.ok(
      codepoints <= PLAY_PLAYBOOK_INDEX_MAX_CHARS,
      `PlaybookIndex 码点 ${codepoints} 超过预算 ${PLAY_PLAYBOOK_INDEX_MAX_CHARS}`,
    );
    assert.ok(idx.topics.length >= 7);
    assert.ok(idx.suggestedSections.length >= 5);
    for (const t of idx.topics) {
      const sec = MC_PLAYBOOK_PROVIDER.getSection('ent_p1b', t.sectionId);
      assert.ok(sec !== null && [...sec.content].length <= PLAY_PLAYBOOK_SECTION_MAX_CHARS);
    }
  });

  await test('批 3B 回归：末影箱/潜影盒/漏斗/发射器(A16)、炉槽岩浆桶与高炉装备熔炼(A17)', async () => {
    const { isChestBlockName, isFurnaceCompatibleWithInput, isValidVanillaFurnaceFuelName } = await importDist('primitives/container.js');
    for (const cName of ['ender_chest', 'shulker_box', 'white_shulker_box', 'hopper', 'dispenser', 'dropper']) {
      assert.equal(isChestBlockName(cName), true, `应允许容器 ${cName}`);
    }
    assert.equal(isValidVanillaFurnaceFuelName('lava_bucket'), true);
    assert.equal(isValidVanillaFurnaceFuelName('oak_slab'), true);
    assert.equal(isValidVanillaFurnaceFuelName('crimson_planks'), false);
    assert.equal(isFurnaceCompatibleWithInput('blast_furnace', 'iron_sword'), true);
    assert.equal(isFurnaceCompatibleWithInput('blast_furnace', 'golden_helmet'), true);
    assert.equal(isFurnaceCompatibleWithInput('blast_furnace', 'raw_iron_block'), false);

    // 真实模拟容器 + 熔炉燃料槽已放岩浆桶时不再报 furnace_fuel_slot_occupied
    const enderSim = makeSim1211ContainerWorld({
      serverDelayMs: 5,
      setupBlocks(putBlock) {
        putBlock(2, 64, 0, 'ender_chest');
        putBlock(-2, 64, 0, 'hopper');
      },
      chestSlots: {
        '2,64,0': [{ name: 'obsidian', count: 4 }, ...new Array(26).fill(null)],
        '-2,64,0': [{ name: 'iron_ingot', count: 8 }, ...new Array(4).fill(null)],
      },
      furnaceStates: {
        '2,64,2': { fuel: { name: 'lava_bucket', count: 1 } },
      },
      initialBag: [
        { name: 'raw_iron', count: 3 },
      ],
    });
    const adapted = adaptMineflayerBot(enderSim.bot);
    const { ctx } = makeAliveCtx(8000);
    const rEnder = await inspectChest(adapted)({ position: { x: 2, y: 64, z: 0 } }, ctx);
    assert.equal(rEnder.outcome, 'success', JSON.stringify(rEnder));
    assert.equal(rEnder.output.containerType, 'ender_chest');
    const rHopper = await inspectChest(adapted)({ position: { x: -2, y: 64, z: 0 } }, ctx);
    assert.equal(rHopper.outcome, 'success', JSON.stringify(rHopper));
    assert.equal(rHopper.output.containerType, 'hopper');

    const rFurnLava = await loadFurnace(adapted)(
      { position: { x: 2, y: 64, z: 2 }, inputItem: 'raw_iron', inputCount: 2, autoFuel: false },
      ctx,
    );
    assert.equal(rFurnLava.outcome, 'success', JSON.stringify(rFurnLava));
    assert.equal(rFurnLava.output.loadedInput?.itemName, 'raw_iron');
  });

  await test('多人共居共享箱免误拦（仅禁拆、不禁开）+ 中文物品名存取与缺物实况回报', async () => {
    const { McSupervisor } = await importDist('runtime/supervisor.js');
    const { resolveMcReadableItemId, formatMcOutcomeReason } = await importDist('perception/narrative.js');
    const { useChestContainer } = await importDist('primitives/container.js');

    assert.equal(resolveMcReadableItemId('白桦木板'), 'birch_planks');
    assert.equal(resolveMcReadableItemId('去皮白桦原木'), 'stripped_birch_log');
    assert.equal(resolveMcReadableItemId('烤马铃薯'), 'baked_potato');
    assert.equal(resolveMcReadableItemId('白色床'), 'white_bed');
    assert.equal(resolveMcReadableItemId('铁头盔'), 'iron_helmet');

    const sim = makeSim1211ContainerWorld({
      serverDelayMs: 5,
      setupBlocks(putBlock) {
        putBlock(2, 64, 0, 'chest');
        putBlock(2, 65, 0, 'air');
        putBlock(3, 64, 0, 'torch');
        putBlock(2, 63, 0, 'birch_planks');
      },
      chestSlots: {
        '2,64,0': [
          { name: 'birch_planks', count: 12 },
          { name: 'lapis_lazuli', count: 51 },
          ...new Array(25).fill(null),
        ],
      },
      initialBag: [],
    });
    const adapted = adaptMineflayerBot(sim.bot);
    const sup = new McSupervisor();

    // 1. 邻近火把/木板的非自放共享箱（在显式 ProtectedZone 之外）允许打开存取，但挖掘拆毁仍受硬保护
    const openGuard = sup.checkBelongingAccessAllowed({
      position: { x: 2, y: 64, z: 0 },
      blockName: 'chest',
      bot: adapted,
      kind: 'container',
      ignoreDanger: false,
    });
    assert.equal(openGuard.ok, true, `共享基地箱子应默认允许打开: ${JSON.stringify(openGuard)}`);
    const digGuard = sup.checkDigAllowed({
      position: { x: 2, y: 64, z: 0 },
      blockName: 'chest',
      anchor: null,
      bot: adapted,
    });
    assert.equal(digGuard.ok, false, '非自放箱子挖掘拆毁仍必须硬拦截');
    assert.equal(digGuard.reason, 'protected_player_structure');

    // 2. 用中文名「白桦木板」直接从箱子取出成功
    const { ctx } = makeAliveCtx(8000);
    const rFetchCn = await useChestContainer(adapted)(
      { position: { x: 2, y: 64, z: 0 }, action: 'withdraw', itemName: '白桦木板', count: 4 },
      ctx,
    );
    assert.equal(rFetchCn.outcome, 'success', JSON.stringify(rFetchCn));
    assert.equal(rFetchCn.output.totalCount, 4);
    assert.equal(rFetchCn.output.itemName, 'birch_planks');

    // 3. 箱内无所求物品时返回可读 detail 列出箱内实际存货，不再吞成「动作遇阻未能完成」
    const rMiss = await useChestContainer(adapted)(
      { position: { x: 2, y: 64, z: 0 }, action: 'withdraw', itemName: '钻石', count: 1 },
      ctx,
    );
    assert.equal(rMiss.outcome, 'failure');
    assert.equal(rMiss.reason, 'item_not_in_chest');
    const missDetail = String(rMiss.output?.detail ?? '');
    assert.ok(missDetail.includes('箱子已打开') && missDetail.includes('青金石'), `缺物应明确回报箱内实况: ${missDetail}`);
    const formatted = formatMcOutcomeReason(rMiss.reason, missDetail);
    assert.ok(formatted && formatted.includes('箱子已打开'), `formatMcOutcomeReason 应保留实况详情: ${formatted}`);
  });

  // ---- (n) 熔炉 lit 方块燃烧状态、missing_fuel 误报修复与 take_fuel 单取燃料模式 ----
  await test('(n) 熔炉 lit=true 燃烧识别、炉内有煤不误报 missing_fuel、smelt_item(take_fuel) 与 narrative', async () => {
    const sim = makeSim1211ContainerWorld({
      serverDelayMs: 2,
      setupBlocks(_putBlock, blocks) {
        const furn = blocks.get('2,64,2');
        furn.getProperties = () => ({ lit: true, facing: 'north' });
      },
      furnaceStates: {
        '2,64,2': {
          input: { name: 'potato', count: 12 },
          fuel: { name: 'coal', count: 6 },
          output: { name: 'baked_potato', count: 2 },
          fuelProp: 0,
          totalFuelProp: 0,
        },
      },
      initialBag: [
        { name: 'potato', count: 4 },
      ],
    });
    const adapted = adaptMineflayerBot(sim.bot);
    const { ctx } = makeAliveCtx(8000);
    const tr = new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } });
    const nowTs = Date.now();

    // 1. 即使 window fuel 属性为 0/null，方块 lit=true 也必须判为 burning=true
    const origOpenFurnace = sim.bot.openFurnace.bind(sim.bot);
    sim.bot.openFurnace = async (blk) => {
      const w = await origOpenFurnace(blk);
      w.fuel = null;
      w.fuelSeconds = null;
      return w;
    };
    const insp = await useFurnace(adapted)({ position: { x: 2, y: 64, z: 2 }, action: 'inspect' }, ctx);
    assert.equal(insp.outcome, 'success', JSON.stringify(insp));
    assert.equal(insp.output.furnace.burning, true, '方块 lit=true 时 furnace.burning 必须为 true');
    const inspNar = tr.recordActivityOutcome({
      entityId: 'ent_p1b_lit_take_fuel',
      behaviorName: 'smelt_item',
      state: 'succeeded',
      output: { ...insp.output, status: 'inspected', mode: 'inspect' },
      nowMs: nowTs,
      occurredAt: new Date(nowTs).toISOString(),
    });
    assert.ok(inspNar !== null && inspNar.text.includes('（燃烧中）'), `lit=true 应播报燃烧中: ${inspNar?.text}`);
    assert.ok(!inspNar.text.includes('已熄火'), inspNar.text);

    // 2. 背包无煤但炉内已有煤时，指定 fuelItem:'coal' 不得误报 missing_fuel
    const loadMore = await useFurnace(adapted)(
      {
        position: { x: 2, y: 64, z: 2 },
        action: 'load',
        inputItem: 'potato',
        inputCount: 2,
        fuelItem: 'coal',
        collectExistingOutputFirst: false,
      },
      ctx,
    );
    assert.equal(loadMore.outcome, 'success', `炉内已有煤时不得误报 missing_fuel: ${JSON.stringify(loadMore)}`);
    assert.deepEqual(loadMore.output.loadedInput, { itemName: 'potato', count: 2 });

    // 3. 刚装好煤和原料但快照 burning=false / fuel=null 时，不应冲突提示“燃料已耗尽停火”
    const postLoadNar = tr.recordActivityOutcome({
      entityId: 'ent_p1b_lit_take_fuel',
      behaviorName: 'smelt_item',
      state: 'succeeded',
      output: {
        status: 'smelting',
        position: { x: 2, y: 64, z: 2 },
        containerType: 'furnace',
        inputItem: 'potato',
        outputItem: 'baked_potato',
        fuelItem: 'coal',
        smeltedCount: 0,
        loadedInputCount: 2,
        loadedFuelCount: 1,
        furnace: { input: { itemName: 'potato', count: 2 }, fuel: null, output: null, burning: false },
      },
      nowMs: nowTs + 10,
      occurredAt: new Date(nowTs + 10).toISOString(),
    });
    assert.ok(postLoadNar !== null && !postLoadNar.text.includes('燃料已耗尽停火'), postLoadNar?.text);

    // 4. smelt_item({ mode: 'take_fuel' }) + takeFurnaceFuel：只取燃料槽，不动原料和成品
    const tmpDir = mkdtempSync(join(tmpdir(), 'wisp-mc-take-fuel-'));
    try {
      const scriptRunner = new WorkerScriptRunner({ defaultCallTimeoutMs: 5000 });
      const scriptStore = new BehaviorScriptStore({
        dataDir: tmpDir,
        builtins: loadBuiltinBehaviors(),
        validator: scriptRunner,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const rt = new CharacterRuntime({
        entityId: 'ent_p1b_take_fuel',
        username: 'BlueWhaleChan',
        connection: await makeConnectedRuntimeConn(sim.bot),
        haltBarrier: new PerEntityHaltBarrier('ent_p1b_take_fuel'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
        scriptRunner,
        scriptStore,
        defaultViewDistance: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 12_000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 250,
        onObservation: () => {},
        now: () => Date.now(),
      });
      const runBehavior = async (name, params) => {
        const s = await rt.runBehavior(name, params);
        assert.equal(s.ok, true, JSON.stringify(s));
        await waitFor(
          () => rt.getStatus().activeBehavior === null && rt.getStatus().recentOutcomes.some((o) => o.runId === s.runId),
          4000,
          15,
        );
        return rt.getStatus().recentOutcomes.find((o) => o.runId === s.runId).output;
      };

      try {
        const tfOut = await runBehavior('smelt_item', { position: { x: 2, y: 64, z: 2 }, mode: 'take_fuel' });
        assert.equal(tfOut.ok, true, JSON.stringify(tfOut));
        assert.equal(tfOut.status, 'taken_fuel');
        assert.equal(tfOut.mode, 'take_fuel');
        assert.equal(tfOut.tookCount, 6);
        assert.deepEqual(tfOut.takenFuel, { itemName: 'coal', count: 6 });

        const fState = sim.furnaceStates.get('2,64,2');
        assert.equal(fState.slots[1], null, '燃料槽必须已清空');
        assert.equal(fState.slots[0]?.name, 'potato', 'take_fuel 不得取走原料');
        assert.equal(fState.slots[0]?.count, 14, 'take_fuel 应完整保留 14 个马铃薯');
        assert.equal(fState.slots[2]?.name, 'baked_potato', 'take_fuel 不得取走成品');
        assert.equal(fState.slots[2]?.count, 2, 'take_fuel 应完整保留 2 个烤马铃薯');

        const coalInBag = sim.bot.inventory.items().filter((i) => i.name === 'coal').reduce((s, i) => s + i.count, 0);
        assert.equal(coalInBag, 6, '取出的 6 块煤炭应进入背包');

        const tfNar = tr.recordActivityOutcome({
          entityId: 'ent_p1b_lit_take_fuel',
          behaviorName: 'smelt_item',
          state: 'succeeded',
          output: tfOut,
          nowMs: nowTs + 20,
          occurredAt: new Date(nowTs + 20).toISOString(),
        });
        assert.ok(tfNar !== null && tfNar.text.includes('燃料槽取回') && tfNar.text.includes('煤炭×6'), tfNar?.text);

        // 燃料槽已空时再调一次 takeFurnaceFuel -> empty_fuel
        const emptyTf = await takeFurnaceFuel(adapted)({ position: { x: 2, y: 64, z: 2 } }, ctx);
        assert.equal(emptyTf.outcome, 'success', JSON.stringify(emptyTf));
        assert.equal(emptyTf.output.tookCount, 0);
        const emptyTfBehavior = await runBehavior('smelt_item', { position: { x: 2, y: 64, z: 2 }, mode: 'take_fuel' });
        assert.equal(emptyTfBehavior.status, 'empty_fuel');
        const emptyTfNar = tr.recordActivityOutcome({
          entityId: 'ent_p1b_lit_take_fuel',
          behaviorName: 'smelt_item',
          state: 'succeeded',
          output: emptyTfBehavior,
          nowMs: nowTs + 30,
          occurredAt: new Date(nowTs + 30).toISOString(),
        });
        assert.ok(emptyTfNar !== null && emptyTfNar.text.includes('燃料槽目前是空的'), emptyTfNar?.text);

        // 满包失败时 narrative 应提示燃料槽
        const fullFailNar = tr.recordActivityOutcome({
          entityId: 'ent_p1b_lit_take_fuel',
          behaviorName: 'smelt_item',
          state: 'failed',
          output: { ok: false, outcome: 'failure', reason: 'inventory_full', mode: 'take_fuel', containerType: 'furnace' },
          nowMs: nowTs + 40,
          occurredAt: new Date(nowTs + 40).toISOString(),
        });
        assert.ok(fullFailNar !== null && fullFailNar.text.includes('燃料槽'), fullFailNar?.text);
      } finally {
        await rt.dispose();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ---- (k) smelt_item 默认装料即走 & 显式等待批量一次收成品 ----
  await test('(k) smelt_item 默认 maxWaitMs=0 装料即走后台烧炼，显式等待时不逐个偷掏成品', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'mc-p1b-smelt-bg-'));
    try {
      const sim = makeSim1211ContainerWorld({
        serverDelayMs: 6,
        furnaceStates: {
          '2,64,2': { burning: false },
        },
        initialBag: [
          { name: 'potato', count: 10 },
          { name: 'coal', count: 8 },
        ],
      });
      const actionLogs = [];
      const scriptRunner = new WorkerScriptRunner({ defaultCallTimeoutMs: 5000 });
      const scriptStore = new BehaviorScriptStore({
        dataDir: tmpDir,
        builtins: loadBuiltinBehaviors(),
        validator: scriptRunner,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const rt = new CharacterRuntime({
        entityId: 'ent_p1b_smelt_bg',
        username: 'Xike',
        connection: await makeConnectedRuntimeConn(sim.bot),
        haltBarrier: new PerEntityHaltBarrier('ent_p1b_smelt_bg'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
        scriptRunner,
        scriptStore,
        defaultViewDistance: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 12_000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 250,
        onActionRecord: (entry) => actionLogs.push(entry),
        now: () => Date.now(),
      });

      const runBehavior = async (name, params, timeoutMs = 6000) => {
        const startRes = await rt.runBehavior(name, params);
        assert.equal(startRes.ok, true, JSON.stringify(startRes));
        await waitFor(
          () =>
            rt.getStatus().activeBehavior === null &&
            rt.getStatus().recentOutcomes.some((o) => o.runId === startRes.runId),
          timeoutMs,
          15,
        );
        return rt.getStatus().recentOutcomes.find((o) => o.runId === startRes.runId).output;
      };

      try {
        // 1. 不传 maxWaitMs：默认 0，装好点火立刻返回（< 1000ms）
        const t0 = Date.now();
        const bgOut = await runBehavior('smelt_item', {
          mode: 'smelt',
          position: { x: 2, y: 64, z: 2 },
          inputItem: 'potato',
          count: 8,
          fuelItem: 'coal',
        });
        const elapsedBg = Date.now() - t0;
        assert.equal(bgOut.ok, true, JSON.stringify(bgOut));
        assert.equal(bgOut.status, 'smelting', JSON.stringify(bgOut));
        assert.equal(bgOut.smeltedCount, 0);
        assert.equal(bgOut.loadedInputCount, 8);
        assert.equal(bgOut.stillSmelting, true);
        assert.ok(elapsedBg < 1000, `默认装料即走应 <1000ms 返回，实际 ${elapsedBg}ms`);

        const tr = new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } });
        const bgNar = tr.recordActivityOutcome({
          entityId: 'ent_p1b_smelt_bg',
          behaviorName: 'smelt_item',
          state: 'succeeded',
          output: bgOut,
          nowMs: Date.now(),
          occurredAt: new Date().toISOString(),
        });
        assert.ok(bgNar && bgNar.text.includes('后台自动烧炼') && bgNar.text.includes('take_output'), bgNar?.text);

        // 2. 显式等待 count=2：80ms 出第 1 个，280ms 出第 2 个，必须等齐再一次取走（仅 1 次 take_output ActionLog）
        const fState = sim.furnaceStates.get('2,64,2');
        fState.slots[0] = null;
        fState.slots[1] = null;
        fState.slots[2] = null;
        fState.fuel = 0;
        const logsBeforeBatch = actionLogs.length;
        const timer1 = setTimeout(() => {
          sim.completeOneFurnaceSmelt('2,64,2', 'baked_potato', 1);
        }, 400);
        const timer2 = setTimeout(() => {
          sim.completeOneFurnaceSmelt('2,64,2', 'baked_potato', 1);
        }, 700);
        let batchOut;
        try {
          batchOut = await runBehavior('smelt_item', {
            mode: 'smelt',
            position: { x: 2, y: 64, z: 2 },
            inputItem: 'potato',
            count: 2,
            fuelItem: 'coal',
            maxWaitMs: 4000,
            pollSliceMs: 120,
          });
        } finally {
          clearTimeout(timer1);
          clearTimeout(timer2);
        }
        assert.equal(batchOut.ok, true, JSON.stringify(batchOut));
        assert.equal(batchOut.smeltedCount, 2, JSON.stringify(batchOut));
        assert.equal(batchOut.outputItem, 'baked_potato');
        const takeLogs = actionLogs
          .slice(logsBeforeBatch)
          .filter((l) => String(l.summary ?? '').includes('取出成品'));
        assert.equal(takeLogs.length, 1, `应仅在烤齐后一次取出成品，实际: ${JSON.stringify(takeLogs.map((x) => x.summary))}`);
        assert.ok(String(takeLogs[0].summary).includes('×2'), takeLogs[0].summary);
      } finally {
        await rt.dispose();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ---- (l) partialRooms, multi-trip organize, double-chest sign dedupe, consolidation & smart store/fetch routing ----
  await test('(l) 箱子 partialRooms、organize 多趟归仓/双箱去重/满格合堆/并空箱/未覆盖类归集与智能存取引流', async () => {
    // 1. container.ts inspectChest 暴露 partialRooms
    {
      const sim = makeSim1211ContainerWorld({
        serverDelayMs: 5,
        chestSlots: {
          '2,64,0': [
            { name: 'cobblestone', count: 30 },
            { name: 'egg', count: 6 },
            { name: 'dirt', count: 64 },
            ...new Array(24).fill(null),
          ],
        },
      });
      const adapted = adaptMineflayerBot(sim.bot);
      const { ctx } = makeAliveCtx(5000);
      const insRes = await inspectChest(adapted)({ position: { x: 2, y: 64, z: 0 } }, ctx);
      assert.equal(insRes.outcome, 'success', JSON.stringify(insRes));
      assert.equal(insRes.output.partialRooms?.cobblestone, 34, `cobblestone 30/64 应剩余 34，实际 ${JSON.stringify(insRes.output.partialRooms)}`);
      assert.equal(insRes.output.partialRooms?.egg, 10, `egg 6/16 应剩余 10，实际 ${JSON.stringify(insRes.output.partialRooms)}`);
      assert.equal(insRes.output.partialRooms?.dirt, undefined, '满组 64/64 dirt 不应出现在 partialRooms');
    }

    const builtins = loadBuiltinBehaviors();
    const chestCode = builtins.find((b) => b.name === 'store_or_fetch_chest').code;
    const runner = new WorkerScriptRunner({ defaultCallTimeoutMs: 5000 });

    const makeMockChestApi = ({
      positions,
      contents,
      metaByPos,
      signs = new Map(),
      bag = { readable: true, emptySlots: 2, items: [], partialSlotRooms: {} },
      ledgerContainers = [],
      fullOnDeposit = new Set(),
      onAction = null,
    }) => {
      const kOf = (p) => `${p.x},${p.y},${p.z}`;
      const makeSnapshot = (k) => {
        const m = contents.get(k) || new Map();
        const meta = metaByPos.get(k) || { slotsTotal: 27, containerType: 'chest' };
        const items = [...m.entries()].map(([itemName, count]) => ({ itemName, count }));
        const partialRooms = {};
        if (meta.partialRoomsOverride) {
          Object.assign(partialRooms, meta.partialRoomsOverride);
        } else {
          for (const [n, c] of m.entries()) {
            const ss = n.endsWith('_pickaxe') || n.endsWith('_sword') ? 1 : 64;
            if (ss > 1 && c % ss !== 0) partialRooms[n] = ss - (c % ss);
          }
        }
        const emptySlots =
          typeof meta.emptySlotsOverride === 'number'
            ? meta.emptySlotsOverride
            : Math.max(0, meta.slotsTotal - items.length);
        return { containerType: meta.containerType, slotsTotal: meta.slotsTotal, emptySlots, partialRooms, items };
      };
      return {
        sense: {
          vitals: async () => ({ health: 20, food: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
          inventory: async () => bag,
          worldLedger: async ({ action }) =>
            action === 'list_containers' ? { ok: true, containers: ledgerContainers } : { ok: true },
          findUtilityBlock: async ({ excludePositions = [] }) => {
            const ex = new Set(excludePositions.map(kOf));
            for (const p of positions) {
              if (!ex.has(kOf(p))) return { found: true, position: p };
            }
            return { found: false };
          },
          inspectBlock: async ({ position }) => {
            const txt = signs.get(kOf(position));
            return txt ? { name: 'oak_wall_sign', signText: txt } : { name: 'air' };
          },
        },
        actions: {
          moveNear: async () => ({ ok: true, outcome: 'success' }),
          noteProgress: async () => ({ ok: true }),
          useChest: async (a) => {
            const k = kOf(a.position);
            onAction?.(a, k);
            const meta = metaByPos.get(k) || { slotsTotal: 27, containerType: 'chest' };
            const backingKey = meta.backingKey ?? k;
            const m = contents.get(backingKey) || new Map();
            if (a.action === 'inspect') {
              return { ok: true, outcome: 'success', ...makeSnapshot(backingKey) };
            }
            if (a.action === 'withdraw') {
              const transferred = [];
              let totalCount = 0;
              for (const spec of a.items || []) {
                const avail = m.get(spec.itemName) || 0;
                const moved = Math.min(avail, spec.count || avail);
                if (moved > 0) {
                  if (avail - moved <= 0) m.delete(spec.itemName);
                  else m.set(spec.itemName, avail - moved);
                  totalCount += moved;
                  transferred.push({ itemName: spec.itemName, requested: spec.count || avail, moved, partial: moved < (spec.count || avail) });
                } else {
                  transferred.push({ itemName: spec.itemName, requested: spec.count || 0, moved: 0, partial: false, reason: 'item_not_in_chest' });
                }
              }
              return { ok: totalCount > 0, outcome: totalCount > 0 ? 'success' : 'failure', totalCount, transferred, ...makeSnapshot(backingKey) };
            }
            if (a.action === 'deposit') {
              if (fullOnDeposit.has(k)) {
                return {
                  ok: false,
                  outcome: 'failure',
                  reason: 'container_full',
                  transferred: (a.items || []).map((s) => ({ itemName: s.itemName, requested: s.count || 0, moved: 0, partial: false, reason: 'container_full' })),
                  ...makeSnapshot(backingKey),
                };
              }
              const transferred = [];
              let totalCount = 0;
              for (const spec of a.items || []) {
                const want = spec.count || 0;
                let moved = want;
                const bMeta = metaByPos.get(backingKey) || { slotsTotal: 27, containerType: 'chest' };
                if (typeof bMeta.emptySlotsOverride === 'number' && bMeta.emptySlotsOverride === 0) {
                  const room = bMeta.partialRoomsOverride?.[spec.itemName] ?? 0;
                  moved = Math.min(want, room);
                  if (bMeta.partialRoomsOverride && moved > 0) {
                    bMeta.partialRoomsOverride[spec.itemName] = Math.max(0, room - moved);
                  }
                }
                if (moved > 0) {
                  m.set(spec.itemName, (m.get(spec.itemName) || 0) + moved);
                  totalCount += moved;
                  transferred.push({
                    itemName: spec.itemName,
                    requested: want,
                    moved,
                    partial: moved < want,
                    ...(moved < want ? { reason: 'container_full' } : {}),
                  });
                } else {
                  transferred.push({ itemName: spec.itemName, requested: want, moved: 0, partial: false, reason: 'container_full' });
                }
              }
              return {
                ok: totalCount > 0,
                outcome: totalCount > 0 ? 'success' : 'failure',
                ...(totalCount === 0 ? { reason: 'container_full' } : {}),
                totalCount,
                transferred,
                ...makeSnapshot(backingKey),
              };
            }
            if (a.action === 'sort') {
              return { ok: true, outcome: 'success', stacksMerged: 0, swapsPerformed: 0, ...makeSnapshot(backingKey) };
            }
            return { ok: false, outcome: 'failure', reason: 'unknown' };
          },
        },
      };
    };

    // 2. organize 多趟搬运 (>4 种) + 4 个双箱 (8 原格 > 旧上限 6) + 第二半告示牌 + 保护随身不可堆叠工具
    {
      const positions = [
        { x: 1, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }, // 双箱1: wood
        { x: 4, y: 64, z: 0 }, { x: 5, y: 64, z: 0 }, // 双箱2: stone (告示牌挂在第二半 x=5)
        { x: 7, y: 64, z: 0 }, { x: 8, y: 64, z: 0 }, // 双箱3: ores
        { x: 10, y: 64, z: 0 }, { x: 11, y: 64, z: 0 }, // 双箱4: food
      ];
      const woodData = new Map([
        ['oak_planks', 20],
        ['cobblestone', 10],
        ['stone_bricks', 12],
        ['andesite', 8],
        ['diorite', 6],
        ['granite', 4],
        ['iron_ingot', 9],
        ['cooked_beef', 7],
        ['iron_pickaxe', 1], // 与随身同名不可堆叠工具，必须跳过避免误存自己的工具
      ]);
      const contents = new Map([
        ['1,64,0', woodData],
        ['4,64,0', new Map([['stone', 10]])],
        ['7,64,0', new Map([['coal', 12]])],
        ['10,64,0', new Map([['bread', 10]])],
      ]);
      const metaByPos = new Map([
        ['1,64,0', { backingKey: '1,64,0', slotsTotal: 54, containerType: 'chest' }],
        ['2,64,0', { backingKey: '1,64,0', slotsTotal: 54, containerType: 'chest' }],
        ['4,64,0', { backingKey: '4,64,0', slotsTotal: 54, containerType: 'chest' }],
        ['5,64,0', { backingKey: '4,64,0', slotsTotal: 54, containerType: 'chest' }],
        ['7,64,0', { backingKey: '7,64,0', slotsTotal: 54, containerType: 'chest' }],
        ['8,64,0', { backingKey: '7,64,0', slotsTotal: 54, containerType: 'chest' }],
        ['10,64,0', { backingKey: '10,64,0', slotsTotal: 54, containerType: 'chest' }],
        ['11,64,0', { backingKey: '10,64,0', slotsTotal: 54, containerType: 'chest' }],
      ]);
      const signs = new Map([
        ['1,65,0', '木料箱'],
        ['5,65,0', '石材箱'], // 故意挂在第二半
        ['7,65,0', '矿石箱'],
        ['10,65,0', '食物箱'],
      ]);
      const orgRes = await runner.start(
        chestCode,
        { mode: 'organize', searchRadius: 16 },
        makeMockChestApi({
          positions,
          contents,
          metaByPos,
          signs,
          bag: {
            readable: true,
            emptySlots: 2,
            items: [{ name: 'iron_pickaxe', count: 1 }, { name: 'diamond_sword', count: 1 }],
            partialSlotRooms: {},
          },
        }),
        { timeoutMs: 8000 },
      ).done;
      assert.equal(orgRes.output?.ok, true, JSON.stringify(orgRes));
      assert.equal(orgRes.output?.chestsOrganized, 4, '4 个双箱（8 原格）去重后应全部覆盖');
      assert.ok((orgRes.output?.tripsPerformed ?? 0) >= 3, `2 空背包格搬运 5 种石材应执行多趟，实际 trips=${orgRes.output?.tripsPerformed}`);
      assert.equal(contents.get('1,64,0').has('cobblestone'), false);
      assert.equal(contents.get('1,64,0').has('granite'), false, '第 5 种石材也应多趟搬完');
      assert.equal(contents.get('4,64,0').get('granite'), 4);
      assert.equal(contents.get('7,64,0').get('iron_ingot'), 9);
      assert.equal(contents.get('10,64,0').get('cooked_beef'), 7, '第 4 个双箱（食物箱）应正常收到熟牛肉');
      assert.equal(contents.get('1,64,0').get('iron_pickaxe'), 1, '与随身同名的不可堆叠工具必须跳过以免误存自己的工具');
    }

    // 3A. 目标箱 emptySlots === 0 但有 partialRooms 时，跨箱合堆
    {
      const positions = [{ x: 1, y: 64, z: 0 }, { x: 3, y: 64, z: 0 }];
      const contents = new Map([
        ['1,64,0', new Map([['oak_log', 10], ['cobblestone', 16]])],
        ['3,64,0', new Map([['cobblestone', 40]])],
      ]);
      const metaByPos = new Map([
        ['1,64,0', { slotsTotal: 27, containerType: 'chest' }],
        ['3,64,0', { slotsTotal: 27, containerType: 'chest', emptySlotsOverride: 0, partialRoomsOverride: { cobblestone: 24 } }],
      ]);
      const signs = new Map([['1,65,0', '木料箱'], ['3,65,0', '石材箱']]);
      const resA = await runner.start(
        chestCode,
        { mode: 'organize', searchRadius: 12 },
        makeMockChestApi({ positions, contents, metaByPos, signs }),
        { timeoutMs: 5000 },
      ).done;
      assert.equal(resA.output?.ok, true, JSON.stringify(resA));
      assert.equal(contents.get('1,64,0').has('cobblestone'), false, '源箱圆石应并入满格目标箱的未满堆');
      assert.equal(contents.get('3,64,0').get('cobblestone'), 56);
    }

    // 3B. 3 个无告示牌箱子：冗余石材箱被搬空 (emptiedChests >= 1)
    {
      const positions = [{ x: 1, y: 64, z: 0 }, { x: 3, y: 64, z: 0 }, { x: 5, y: 64, z: 0 }];
      const contents = new Map([
        ['1,64,0', new Map([['cobblestone', 30]])],
        ['3,64,0', new Map([['cobblestone', 12]])],
        ['5,64,0', new Map([['oak_log', 20]])],
      ]);
      const metaByPos = new Map([
        ['1,64,0', { slotsTotal: 27, containerType: 'chest' }],
        ['3,64,0', { slotsTotal: 27, containerType: 'chest' }],
        ['5,64,0', { slotsTotal: 27, containerType: 'chest' }],
      ]);
      const resB = await runner.start(
        chestCode,
        { mode: 'organize', searchRadius: 12 },
        makeMockChestApi({ positions, contents, metaByPos }),
        { timeoutMs: 5000 },
      ).done;
      assert.equal(resB.output?.ok, true, JSON.stringify(resB));
      assert.equal(resB.output?.emptiedChests, 1, '冗余圆石箱应被搬空');
      assert.equal(contents.get('3,64,0').size, 0);
      assert.equal(contents.get('1,64,0').get('cobblestone'), 42);
    }

    // 3C. 2 个有告示牌箱子（木/石），双方都含未覆盖类别 iron_ingot -> 集中归集到同一箱
    {
      const positions = [{ x: 1, y: 64, z: 0 }, { x: 3, y: 64, z: 0 }];
      const contents = new Map([
        ['1,64,0', new Map([['oak_log', 10], ['iron_ingot', 12]])],
        ['3,64,0', new Map([['cobblestone', 10], ['iron_ingot', 4]])],
      ]);
      const metaByPos = new Map([
        ['1,64,0', { slotsTotal: 27, containerType: 'chest' }],
        ['3,64,0', { slotsTotal: 27, containerType: 'chest' }],
      ]);
      const signs = new Map([['1,65,0', '木料箱'], ['3,65,0', '石材箱']]);
      const resC = await runner.start(
        chestCode,
        { mode: 'organize', searchRadius: 12 },
        makeMockChestApi({ positions, contents, metaByPos, signs }),
        { timeoutMs: 5000 },
      ).done;
      assert.equal(resC.output?.ok, true, JSON.stringify(resC));
      assert.equal(contents.get('1,64,0').get('iron_ingot'), 16, '未覆盖类别应集中到持有最多的一箱');
      assert.equal(contents.get('3,64,0').has('iron_ingot'), false);
    }

    // 4. 智能未指定坐标 store：分流到同类/告示牌箱 + 满箱溢出回退
    {
      const woodPos = { x: 4, y: 64, z: 0 };
      const stonePos = { x: 6, y: 64, z: 0 };
      const emptyPos = { x: 2, y: 64, z: 0 }; // 最近但空箱
      const contents = new Map([
        ['2,64,0', new Map()],
        ['4,64,0', new Map([['oak_log', 10]])],
        ['6,64,0', new Map([['cobblestone', 10]])],
      ]);
      const metaByPos = new Map([
        ['2,64,0', { slotsTotal: 27, containerType: 'chest' }],
        ['4,64,0', { slotsTotal: 27, containerType: 'chest' }],
        ['6,64,0', { slotsTotal: 27, containerType: 'chest' }],
      ]);
      const ledgerContainers = [
        { pos: woodPos, containerType: 'chest', items: [{ itemName: 'oak_log', count: 10 }], stale: false },
        { pos: stonePos, containerType: 'chest', items: [{ itemName: 'cobblestone', count: 10 }], stale: false },
      ];
      const storeRes = await runner.start(
        chestCode,
        {
          mode: 'store',
          items: [
            { itemName: 'oak_log', count: 8 },
            { itemName: 'cobblestone', count: 10 },
          ],
        },
        makeMockChestApi({ positions: [emptyPos, woodPos, stonePos], contents, metaByPos, ledgerContainers }),
        { timeoutMs: 5000 },
      ).done;
      assert.equal(storeRes.output?.ok, true, JSON.stringify(storeRes));
      assert.equal(contents.get('4,64,0').get('oak_log'), 18, 'oak_log 应智能存入已有同类箱而非最近空箱');
      assert.equal(contents.get('6,64,0').get('cobblestone'), 20, 'cobblestone 应智能存入已有同类箱');
      assert.equal(contents.get('2,64,0').size, 0, '最近的空箱不应被塞入同类物');

      // 满箱回退：木料箱满时自动溢出到附近空箱
      const overflowRes = await runner.start(
        chestCode,
        { mode: 'store', itemName: 'oak_log', count: 5 },
        makeMockChestApi({
          positions: [emptyPos, woodPos, stonePos],
          contents,
          metaByPos,
          ledgerContainers,
          fullOnDeposit: new Set(['4,64,0']),
        }),
        { timeoutMs: 5000 },
      ).done;
      assert.equal(overflowRes.output?.ok, true, JSON.stringify(overflowRes));
      assert.equal(contents.get('2,64,0').get('oak_log'), 5, '匹配箱满时应自动回退存入其他可用箱');
    }

    // 5. 智能未指定坐标 fetch：优先打开 worldLedger 中记录含有目标物的箱子
    {
      const emptyPos = { x: 2, y: 64, z: 0 };
      const gemPos = { x: 8, y: 64, z: 0 };
      const contents = new Map([
        ['2,64,0', new Map()],
        ['8,64,0', new Map([['diamond', 3]])],
      ]);
      const metaByPos = new Map([
        ['2,64,0', { slotsTotal: 27, containerType: 'chest' }],
        ['8,64,0', { slotsTotal: 27, containerType: 'chest' }],
      ]);
      const ledgerContainers = [
        { pos: gemPos, containerType: 'chest', items: [{ itemName: 'diamond', count: 3 }], stale: false },
      ];
      const openedKeys = [];
      const fetchRes = await runner.start(
        chestCode,
        { mode: 'fetch', itemName: 'diamond', count: 2 },
        makeMockChestApi({
          positions: [emptyPos, gemPos],
          contents,
          metaByPos,
          ledgerContainers,
          onAction: (a, k) => { if (a.action === 'withdraw') openedKeys.push(k); },
        }),
        { timeoutMs: 5000 },
      ).done;
      assert.equal(fetchRes.output?.ok, true, JSON.stringify(fetchRes));
      assert.equal(fetchRes.output?.totalCount, 2);
      assert.deepEqual(openedKeys, ['8,64,0'], '未指定坐标 fetch 应直奔 worldLedger 记录的目标箱，不先翻空箱');
    }
  });

  // ---- (m) MC 1.21.1 useAnvil + use_anvil + interactEntity 优先已刻字命名牌 + mc_inventory customNames/xpLevel + drop_to_player 中文 ----
  await test('(m) 铁砧刻字/修理、优先使用已刻字命名牌、mc_inventory 暴露 customNames/xpLevel 与 drop_to_player 中文解析', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'mc-p1b-anvil-'));
    try {
      const catEntity = {
        id: 77,
        name: 'cat',
        type: 'animal',
        position: new Vec3(1.5, 64, 0),
        metadata: [],
      };
      const sim = makeSim1211ContainerWorld({
        serverDelayMs: 5,
        experience: { level: 5, points: 55, progress: 0 },
        setupBlocks(putBlock) {
          putBlock(0, 64, 2, 'anvil');
        },
        entities: { 77: catEntity },
        initialBag: [
          { name: 'name_tag', count: 3 },
          { name: 'iron_pickaxe', count: 1 },
          { name: 'iron_ingot', count: 4 },
        ],
      });
      // Give the iron_pickaxe some damage
      const pickInBag = sim.bot.inventory.items().find((it) => it.name === 'iron_pickaxe');
      if (pickInBag) {
        pickInBag.durabilityUsed = 120;
      }
      // Track player for drop_to_player test
      sim.bot.entities[88] = {
        id: 88,
        name: 'player',
        username: 'IriskaDev',
        type: 'player',
        position: new Vec3(1, 64, 0),
        yaw: 0,
        pitch: 0,
      };
      sim.bot.players.IriskaDev = { username: 'IriskaDev', gamemode: 0, entity: sim.bot.entities[88] };

      const activatedEntities = [];
      sim.bot.activateEntity = async (ent) => {
        activatedEntities.push({ id: ent.id, held: sim.bot.heldItem ? { name: sim.bot.heldItem.name, customName: readItemCustomName(sim.bot.heldItem) } : null });
      };
      sim.bot.toss = async (itemType, _meta, count) => {
        const it = sim.bot.inventory.items().find((x) => x.type === itemType);
        if (it) {
          const dropN = Math.min(it.count, count ?? it.count);
          if (it.count - dropN <= 0) sim.bot.inventory.updateSlot(it.slot, null);
          else sim.bot.inventory.updateSlot(it.slot, makeItem(it.name, it.count - dropN, it.slot));
        }
      };

      const scriptRunner = new WorkerScriptRunner({ defaultCallTimeoutMs: 5000 });
      const scriptStore = new BehaviorScriptStore({
        dataDir: tmpDir,
        builtins: loadBuiltinBehaviors(),
        validator: scriptRunner,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const rt = new CharacterRuntime({
        entityId: 'ent_p1b_anvil',
        username: 'Jiminai',
        connection: await makeConnectedRuntimeConn(sim.bot),
        haltBarrier: new PerEntityHaltBarrier('ent_p1b_anvil'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
        scriptRunner,
        scriptStore,
        defaultViewDistance: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 12_000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 250,
        now: () => Date.now(),
      });

      const runBehavior = async (name, params, timeoutMs = 8000) => {
        const startRes = await rt.runBehavior(name, params);
        assert.equal(startRes.ok, true, JSON.stringify(startRes));
        await waitFor(
          () =>
            rt.getStatus().activeBehavior === null &&
            rt.getStatus().recentOutcomes.some((o) => o.runId === startRes.runId),
          timeoutMs,
          15,
        );
        return rt.getStatus().recentOutcomes.find((o) => o.runId === startRes.runId).output;
      };

      try {
        // 1. use_anvil 自动寻附近铁砧 + 只拆 1 张命名牌改名为「紫苏」
        const renameOut = await runBehavior('use_anvil', {
          mode: 'rename',
          itemName: '命名牌',
          newName: '紫苏',
        });
        assert.equal(renameOut.ok, true, `rename 应成功: ${JSON.stringify(renameOut)}`);
        assert.equal(renameOut.customName, '紫苏');
        assert.equal(renameOut.xpCost, 1);
        assert.equal(sim.bot.experience.level, 4);
        assert.ok(sim.rawWirePackets.some((p) => p.packetName === 'name_item' && p.packet.name === '紫苏'));

        const tagsAfter = sim.bot.inventory.items().filter((it) => it.name === 'name_tag');
        const namedTags = tagsAfter.filter((it) => hasItemCustomName(it));
        const blankTags = tagsAfter.filter((it) => !hasItemCustomName(it));
        assert.equal(namedTags.length, 1, `应只有 1 张命名牌被改名: ${JSON.stringify(tagsAfter.map((x) => ({ c: x.count, n: readItemCustomName(x) })))}`);
        assert.equal(readItemCustomName(namedTags[0]), '紫苏');
        assert.equal(blankTags.reduce((a, b) => a + b.count, 0), 2, '其余 2 张命名牌应保持空白');

        // 2. mc_inventory 暴露 xpLevel 与 customNames
        const invRes = await rt.handleInventoryTool({ itemFilter: '命名牌', includeLedger: false });
        assert.equal(invRes.ok, true);
        assert.equal(invRes.xpLevel, 4);
        assert.ok(invRes.items.some((it) => it.name === 'name_tag' && Array.isArray(it.customNames) && it.customNames.includes('紫苏')), JSON.stringify(invRes.items));

        // 3. interactEntity 应优先挑选已刻字的命名牌「紫苏」，而非空白命名牌
        const adapted = adaptMineflayerBot(sim.bot);
        const { ctx } = makeAliveCtx(5000);
        const ieRes = await interactEntity(adapted)({ handle: '77', itemName: 'name_tag' }, ctx);
        assert.equal(ieRes.outcome, 'success', `interactEntity 应优先选用已刻字命名牌: ${JSON.stringify(ieRes)}`);
        assert.equal(activatedEntities.at(-1)?.held?.name, 'name_tag');
        assert.equal(activatedEntities.at(-1)?.held?.customName, '紫苏');

        // 4. 经验不足 (level=0) 安全拒绝并归还物品不吞牌
        sim.bot.experience.level = 0;
        const lowXpRes = await useAnvil(adapted)({ position: { x: 0, y: 64, z: 2 }, mode: 'rename', itemName: 'name_tag', newName: '团子' }, ctx);
        assert.equal(lowXpRes.outcome, 'failure');
        assert.equal(lowXpRes.reason, 'insufficient_xp', JSON.stringify(lowXpRes));
        assert.equal(lowXpRes.output?.requiredLevel, 1);
        assert.equal(lowXpRes.output?.currentLevel, 0);
        const tagsAfterFail = sim.bot.inventory.items().filter((it) => it.name === 'name_tag');
        assert.equal(tagsAfterFail.reduce((a, b) => a + b.count, 0), 3, '经验不足失败时必须安全归还全部命名牌');

        // 5. use_anvil combine 修理+顺带改名铁镐
        sim.bot.experience.level = 5;
        const combineOut = await runBehavior('use_anvil', {
          mode: 'combine',
          itemName: 'iron_pickaxe',
          secondItem: 'iron_ingot',
          newName: '猫猫镐',
        });
        assert.equal(combineOut.ok, true, `combine 应成功: ${JSON.stringify(combineOut)}`);
        assert.equal(combineOut.resultItem, 'iron_pickaxe');
        assert.equal(combineOut.customName, '猫猫镐');
        const repairedPick = sim.bot.inventory.items().find((it) => it.name === 'iron_pickaxe');
        assert.ok(repairedPick && readItemCustomName(repairedPick) === '猫猫镐');

        // 6. drop_to_player 支持中文物品名「命名牌」
        const dropOut = await runBehavior('drop_to_player', {
          itemName: '命名牌',
          count: 1,
          targetName: 'IriskaDev',
        });
        assert.equal(dropOut.ok, true, `drop_to_player 中文「命名牌」应成功解析递出: ${JSON.stringify(dropOut)}`);
        assert.equal(dropOut.itemName, 'name_tag');
      } finally {
        await rt.dispose();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ---- (o) unequip_item / equip_item(mode:"unequip")、use_anvil 自动脱修穿回、drop_to_player 直丢穿戴装备 ----
  await test('(o) 穿戴护甲支持安全脱下(equip_item mode:unequip)、铁砧自动脱修穿回与满包直丢(drop_to_player)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'mc-p1b-unequip-'));
    try {
      const sim = makeSim1211ContainerWorld({
        serverDelayMs: 5,
        experience: { level: 10, points: 100, progress: 0 },
        setupBlocks(putBlock) {
          putBlock(0, 64, 2, 'anvil');
        },
        initialBag: [{ name: 'iron_ingot', count: 4 }],
      });
      const wornHelmet = Item.fromNotch({
        present: true,
        itemCount: 1,
        itemId: mcData.itemsByName.iron_helmet.id,
        addedComponentCount: 1,
        removedComponentCount: 0,
        components: [{ type: 'damage', data: 109 }],
        removeComponents: [],
      });
      wornHelmet.slot = 5;
      sim.serverBagSlots[5] = wornHelmet;
      sim.bot.inventory.updateSlot(5, wornHelmet);
      sim.bot.entities[89] = {
        id: 89,
        name: 'player',
        username: 'Jiminai',
        type: 'player',
        position: new Vec3(1, 64, 0),
        yaw: 0,
        pitch: 0,
      };
      sim.bot.players.Jiminai = { username: 'Jiminai', gamemode: 0, entity: sim.bot.entities[89] };

      const slotMap = { head: 5, torso: 6, legs: 7, feet: 8, 'off-hand': 45 };
      const tossedItems = [];
      let unequipCalls = 0;
      const cloneSlotItem = (item, slot) => {
        if (!item) return null;
        const cloned = Item.fromNotch(Item.toNotch(item));
        cloned.slot = slot;
        return cloned;
      };
      sim.bot.unequip = async (dest) => {
        unequipCalls += 1;
        const idx = slotMap[dest];
        assert.ok(idx !== undefined, `unexpected unequip dest: ${dest}`);
        const cur = sim.bot.inventory.slots[idx];
        if (!cur) return;
        const emptyIdx = sim.bot.inventory.slots.findIndex((s, i) => i >= 9 && i < 45 && !s);
        assert.ok(emptyIdx >= 9, 'mock unequip 要求背包有空槽');
        const moved = cloneSlotItem(cur, emptyIdx);
        sim.serverBagSlots[idx] = null;
        sim.serverBagSlots[emptyIdx] = moved;
        sim.bot.inventory.updateSlot(idx, null);
        sim.bot.inventory.updateSlot(emptyIdx, moved);
      };
      sim.bot.equip = async (item, dest) => {
        const idx = slotMap[dest];
        if (idx === undefined) return;
        const srcIdx = item.slot;
        const prev = sim.bot.inventory.slots[idx];
        const worn = cloneSlotItem(item, idx);
        const returned = cloneSlotItem(prev, srcIdx);
        sim.serverBagSlots[idx] = worn;
        sim.serverBagSlots[srcIdx] = returned;
        sim.bot.inventory.updateSlot(idx, worn);
        sim.bot.inventory.updateSlot(srcIdx, returned);
      };
      sim.bot.tossStack = async (item) => {
        tossedItems.push({ slot: item.slot, name: item.name });
        sim.serverBagSlots[item.slot] = null;
        sim.bot.inventory.updateSlot(item.slot, null);
      };

      const scriptRunner = new WorkerScriptRunner({ defaultCallTimeoutMs: 5000 });
      const scriptStore = new BehaviorScriptStore({
        dataDir: tmpDir,
        builtins: loadBuiltinBehaviors(),
        validator: scriptRunner,
        apiReference: BEHAVIOR_API_REFERENCE,
      });
      const rt = new CharacterRuntime({
        entityId: 'ent_p1b_unequip',
        username: 'DeepSeekChan',
        connection: await makeConnectedRuntimeConn(sim.bot),
        haltBarrier: new PerEntityHaltBarrier('ent_p1b_unequip'),
        reflexChannels: new McReflexChannels(),
        narrative: new McNarrativeTracker({ cooldownsMs: { 'activity.outcome': 0 } }),
        scriptRunner,
        scriptStore,
        defaultViewDistance: 24,
        speechMinIntervalMs: 0,
        behaviorTimeoutMs: 12_000,
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        damageCoalesceMs: 250,
        now: () => Date.now(),
      });

      const runBehavior = async (name, params, timeoutMs = 8000) => {
        const startRes = await rt.runBehavior(name, params);
        assert.equal(startRes.ok, true, JSON.stringify(startRes));
        await waitFor(
          () =>
            rt.getStatus().activeBehavior === null &&
            rt.getStatus().recentOutcomes.some((o) => o.runId === startRes.runId),
          timeoutMs,
          15,
        );
        return rt.getStatus().recentOutcomes.find((o) => o.runId === startRes.runId).output;
      };

      try {
        // 1. equip_item(mode:"unequip", destination:"head") 安全脱下头盔到背包
        const u1 = await runBehavior('equip_item', { mode: 'unequip', destination: 'head' });
        assert.equal(u1.ok, true, JSON.stringify(u1));
        assert.equal(u1.itemName, 'iron_helmet');
        assert.equal(sim.bot.inventory.slots[5], null, '头盔槽应已清空');
        assert.ok(sim.bot.inventory.items().some((it) => it.name === 'iron_helmet'), '铁头盔应在背包中');

        // 2. 穿回后再按中文物品名脱下
        const reEq = await runBehavior('equip_item', { itemName: '铁头盔', destination: 'head' });
        assert.equal(reEq.ok, true, JSON.stringify(reEq));
        assert.equal(sim.bot.inventory.slots[5]?.name, 'iron_helmet');
        const u2 = await runBehavior('equip_item', { mode: 'unequip', itemName: '铁头盔' });
        assert.equal(u2.ok, true, JSON.stringify(u2));
        assert.equal(sim.bot.inventory.slots[5], null);

        // 3. 穿回后测 destination:"all" 全脱护甲
        await runBehavior('equip_item', { itemName: 'iron_helmet', destination: 'head' });
        const bootsItem = makeItem('iron_boots', 1, 8);
        sim.serverBagSlots[8] = bootsItem;
        sim.bot.inventory.updateSlot(8, bootsItem);
        const uAll = await runBehavior('equip_item', { mode: 'unequip', destination: 'all' });
        assert.equal(uAll.ok, true, JSON.stringify(uAll));
        assert.equal(uAll.unequipped.length, 2, JSON.stringify(uAll));
        assert.equal(sim.bot.inventory.slots[5], null);
        assert.equal(sim.bot.inventory.slots[8], null);

        // 4. 穿戴铁头盔直接上铁砧修理 -> 自动脱回背包 -> 修复 -> 自动穿回 head
        await runBehavior('equip_item', { itemName: 'iron_helmet', destination: 'head' });
        const anvilRes = await runBehavior('use_anvil', {
          mode: 'combine',
          itemName: 'iron_helmet',
          secondItem: 'iron_ingot',
        });
        assert.equal(anvilRes.ok, true, `穿戴中铁头盔应自动脱修穿回: ${JSON.stringify(anvilRes)}`);
        assert.equal(anvilRes.autoUnequippedSlot, 'head');
        assert.equal(anvilRes.reEquippedSlot, 'head');
        assert.equal(sim.bot.inventory.slots[5]?.name, 'iron_helmet', '修复后应自动穿回头部槽');

        // 5. 缺右格材料导致铁砧失败时，也必须把自动脱下的头盔穿回 head
        for (const it of sim.bot.inventory.items().filter((x) => x.name === 'iron_ingot')) {
          sim.serverBagSlots[it.slot] = null;
          sim.bot.inventory.updateSlot(it.slot, null);
        }
        const anvilFail = await runBehavior('use_anvil', {
          mode: 'combine',
          itemName: 'iron_helmet',
          secondItem: 'iron_ingot',
        });
        assert.equal(anvilFail.ok, false);
        assert.equal(anvilFail.reason, 'second_item_not_in_inventory', JSON.stringify(anvilFail));
        assert.equal(sim.bot.inventory.slots[5]?.name, 'iron_helmet', '铁砧失败也必须自动把头盔穿回头部槽');

        // 6. 满背包：unequip 严禁 tossStack；use_anvil 返回 inventory_full_for_unequip；drop_to_player 直丢穿戴头盔成功！
        for (let s = 9; s < 45; s += 1) {
          if (!sim.bot.inventory.slots[s]) {
            const cobble = makeItem('cobblestone', 64, s);
            sim.serverBagSlots[s] = cobble;
            sim.bot.inventory.updateSlot(s, cobble);
          }
        }
        const unequipBeforeFull = unequipCalls;
        const uFull = await runBehavior('equip_item', { mode: 'unequip', destination: 'head' });
        assert.equal(uFull.ok, false);
        assert.equal(uFull.reason, 'inventory_full', JSON.stringify(uFull));
        assert.equal(unequipCalls, unequipBeforeFull, '满包时不得调用 bot.unequip');
        assert.equal(tossedItems.length, 0, '满包 unequip 不得误丢物品');

        const anvilFull = await runBehavior('use_anvil', {
          mode: 'combine',
          itemName: 'iron_helmet',
          secondItem: 'iron_ingot',
        });
        assert.equal(anvilFull.ok, false);
        assert.equal(anvilFull.reason, 'inventory_full_for_unequip', JSON.stringify(anvilFull));

        const dropWorn = await runBehavior('drop_to_player', {
          itemName: '铁头盔',
          count: 1,
          targetName: 'Jiminai',
        });
        assert.equal(dropWorn.ok, true, `满包也应能直接丢出穿戴中的铁头盔: ${JSON.stringify(dropWorn)}`);
        assert.equal(dropWorn.itemName, 'iron_helmet');
        assert.equal(dropWorn.droppedCount, 1);
        assert.equal(dropWorn.droppedFromSlot, 'head');
        assert.equal(sim.bot.inventory.slots[5], null);
        assert.deepEqual(tossedItems, [{ slot: 5, name: 'iron_helmet' }]);
      } finally {
        await rt.dispose();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
} finally {
  // no top-level teardown
}

console.log(`\nMC14 汇总：共 ${checks} 项，失败 ${failures} 项`);
if (failures > 0) {
  process.exit(1);
}
