/**
 * MC15: YSM 动作轮盘协议同步、模型感知目录、情境选择与沙箱降级离线回归测试
 *
 * 覆盖核心不变量：
 *   1. 未加密文件夹 / `.zip` 包真实轮盘解析（含 `#` 子菜单过滤、`hold_on_last_frame`、CJK/空格 animId、`§` 清洗与 Zip 炸弹/越界防护）；
 *   2. 加密 `.ysm` `<animation-extra>` 检测、无 `--emote-meta` 诚实标记 `labeled: false`（绝不套用 default 标签误导）及 `--emote-meta` 覆盖；
 *   3. `parseYsmCatalogJson` 校验、双 trigger 数据包生成器与 `scripts/sync-ysm-datapack.mjs` CLI 联调；
 *   4. 插件工具动态挂载门控（未配置 11 / 仅切模 13 / 动作启用 14），`mc_list_models` / `mc-world-view` 按当前模型诚实展示；
 *   5. `mc_play_ysm_emote` 跨模型拦截、独立冷却（`stop` 免冷却）、并发串行与跨 `await` 急停拦截；
 *   6. 沙箱 `api.actions.emote` 仅对 `labeled !== false` 语义匹配或显式已校验动作走 YSM（Option B1 不同时蹲伏），未标注加密模型/缺失时无缝降级原版（含 `jump_cheer`）；
 *   7. Option S1 有界自动停止定时器及在 `halt` / `切模` / `death` / `respawn` / `leave` 时的即时取消与零泄漏。
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { deflateRawSync } from 'node:zlib';
import { Context } from '@deepseek-ai/cordis';
import { compileSchema, validateValue } from '@wisp/plugin-api';
import { emote as emotePrimitive } from '../dist/primitives/movement.js';
import {
  MC_APPEARANCE_TOOL_NAMES,
  MC_EMOTE_TOOL_NAMES,
  MC_TOOL_NAMES,
  MC_WORLD_VIEW_CONTEXT_NAME,
  McGameAdapter,
  YSM_CATALOG_FILE_NAME,
  YSM_DEFAULT_EMOTE_OBJECTIVE,
  YSM_DEFAULT_EMOTE_STOP_TRIGGER_ID,
  YSM_DEFAULT_OBJECTIVE,
  buildYsmDatapackFiles,
  loadYsmCatalog,
  loadYsmEmoteMetaFile,
  parseYsmCatalogJson,
  parseYsmHeaderText,
  scanUnencryptedYsmFolder,
  scanUnencryptedYsmZip,
  scanYsmCustomDirAndBuildCatalog,
} from '../dist/index.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SYNC_SCRIPT = join(REPO_ROOT, 'scripts', 'sync-ysm-datapack.mjs');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name}`);
    console.error(err);
  }
}

async function waitFor(pred, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timeout after ${timeoutMs}ms`);
}

function makeSampleYsmContent({
  name,
  tips = '',
  textures = ['default'],
  hasExtraAnimations = false,
  magic = 'YSGP',
}) {
  const texLines = textures.map((t) => `    <texture> ${t} ${'a'.repeat(64)}`);
  const extraLines = hasExtraAnimations ? [`    <animation-extra> ${'d'.repeat(64)}`] : [];
  return Buffer.from(
    [
      magic,
      '-------------------- [ Metadata ] --------------------',
      `<name> ${name}`,
      '<free> true',
      '-------------------- [ Tips ] --------------------',
      tips,
      '-------------------- [ Source SHA-256 ] --------------------',
      ...texLines,
      ...extraLines,
      '-------------------- [ Codec Version ] --------------------',
      '<format> 32',
      'BINARY_ENCRYPTED_PAYLOAD',
    ].join('\n'),
    'utf8',
  );
}

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** 构造真实标准 Zip 二进制，支持测试压缩/存储、符号链接位与恶意超大解压体积标记。 */
function buildTestZip(entries) {
  const localChunks = [];
  const cdChunks = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const method = entry.method ?? 8;
    const compData = method === 0 ? rawData : deflateRawSync(rawData);
    const sum = crc32(rawData);
    const declaredUncompSize = entry.fakeUncompressedSize ?? rawData.length;
    const declaredCompSize = entry.fakeCompressedSize ?? compData.length;
    const flags = entry.encrypted ? 0x01 : 0x00;
    const extAttr = entry.isSymlink ? (0o120777 << 16) >>> 0 : (0o100644 << 16) >>> 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(sum, 14);
    lfh.writeUInt32LE(compData.length, 18);
    lfh.writeUInt32LE(rawData.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    localChunks.push(lfh, nameBuf, compData);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x0314, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(sum, 16);
    cdh.writeUInt32LE(declaredCompSize, 20);
    cdh.writeUInt32LE(declaredUncompSize, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(extAttr, 38);
    cdh.writeUInt32LE(offset, 42);

    cdChunks.push(cdh, nameBuf);
    offset += 30 + nameBuf.length + compData.length;
  }

  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

function makeFakeBot(username) {
  const emitter = new EventEmitter();
  const state = { x: 0, y: 64, z: 0, yaw: 0, pitch: 0 };
  const chatHistory = [];
  const controlCalls = [];
  const lookCalls = [];
  let chatError = null;

  const bot = Object.assign(emitter, {
    username,
    entity: {
      id: 100,
      position: {
        get x() { return state.x; },
        get y() { return state.y; },
        get z() { return state.z; },
      },
      get yaw() { return state.yaw; },
      get pitch() { return state.pitch; },
    },
    health: 20,
    food: 18,
    physics: { gravity: true },
    heldItem: null,
    time: { timeOfDay: 6000, day: 1 },
    entities: {
      '201': {
        id: 201,
        type: 'player',
        username: 'Steve',
        position: { x: 2, y: 64, z: 0 },
        isValid: true,
      },
    },
    players: {
      Steve: {
        username: 'Steve',
        entity: { id: 201, position: { x: 2, y: 64, z: 0 } },
      },
    },
    inventory: {
      items() { return []; },
      emptySlotCount() { return 36; },
    },
    blockAt(vec) {
      return {
        name: 'air',
        diggable: false,
        boundingBox: 'empty',
        position: { x: Math.floor(vec.x), y: Math.floor(vec.y), z: Math.floor(vec.z) },
      };
    },
    clearControlStates() {},
    setControlState(ctrl, on) {
      controlCalls.push({ ctrl, on });
    },
    async look(yaw, pitch, force) {
      lookCalls.push({ yaw, pitch, force });
      state.yaw = yaw;
      state.pitch = pitch;
    },
    async lookAt(vec) {
      lookCalls.push({ lookAt: { x: vec.x, y: vec.y, z: vec.z } });
    },
    pathfinder: {
      setGoal() {},
      stop() {},
      async goto() {},
    },
    chat(msg) {
      if (chatError !== null) {
        throw chatError;
      }
      chatHistory.push(msg);
      if (!msg.startsWith('/')) {
        emitter.emit('chat', username, msg);
      }
    },
    quit(reason) {
      emitter.emit('end', reason ?? 'quit');
    },
    end(reason) {
      emitter.emit('end', reason ?? 'end');
    },
    _chatHistory: chatHistory,
    _controlCalls: controlCalls,
    _lookCalls: lookCalls,
    _setChatError(err) {
      chatError = err;
    },
  });

  return bot;
}

function createCordisTestHost(dataDir) {
  const rootCtx = new Context();
  const registeredAdapters = new Map();
  const entityScopes = new Map();
  const isolatedErrors = [];

  rootCtx.provide('kernel', {
    dataDir,
    gate: {
      phase: 'running',
      faultReason: null,
      onPhaseChange() { return () => {}; },
    },
  });
  rootCtx.provide('entities', {
    list() { return []; },
    get() { return null; },
  });
  rootCtx.provide('tools', {
    register() { return () => {}; },
  });
  rootCtx.provide('prompts', {
    context() { return () => {}; },
  });
  rootCtx.provide('play', {
    registerGame(adapter) {
      registeredAdapters.set(adapter.pluginId, adapter);
      return () => registeredAdapters.delete(adapter.pluginId);
    },
    observe() {},
    isUserAccount(pluginId, speaker) {
      void pluginId;
      return speaker === 'Steve';
    },
    recordSighting: async () => {},
    reportState: () => true,
    clearState: () => {},
    recordAction: () => {},
  });

  function createEntityScope(entityId) {
    const toolsMap = new Map();
    const contextsMap = new Map();
    const disposers = [];

    const scopeCtx = {
      tools: {
        register(tool) {
          const compiled = compileSchema(tool.parameters);
          if (!compiled.ok) {
            throw new Error(`Tool ${tool.name} schema failed compileSchema: ${compiled.message}`);
          }
          toolsMap.set(tool.name, { tool, compiledSchema: compiled.compiled });
          return () => toolsMap.delete(tool.name);
        },
      },
      prompts: {
        context(entry) {
          contextsMap.set(entry.name, entry);
          return () => contextsMap.delete(entry.name);
        },
      },
      effect(fn) {
        const d = fn();
        disposers.push(d);
        return async () => {
          await d?.();
        };
      },
    };

    const scope = {
      entityId,
      ctx: scopeCtx,
      _tools: toolsMap,
      _contexts: contextsMap,
      async disposeScope() {
        for (const d of disposers) {
          await d?.();
        }
      },
    };
    entityScopes.set(entityId, scope);
    return scope;
  }

  return {
    rootCtx,
    isolatedErrors,
    createEntityScope,
    async callTool(scope, name, args = {}) {
      const registered = scope._tools.get(name);
      assert.ok(registered, `tool ${name} must be mounted`);
      const diags = validateValue(registered.compiledSchema, args);
      if (diags.length > 0) {
        const msg = diags.map((d) => `${d.path}: ${d.message}`).join('; ');
        throw new Error(`Tool ${name} schema validation failed: ${msg}`);
      }
      return await registered.tool.execute(args, {
        entityId: scope.entityId,
        loop: 'main',
        recordExternalSpeech() {},
        concludeTurn() {},
      });
    },
    async renderWorldView(scope) {
      const entry = scope._contexts.get(MC_WORLD_VIEW_CONTEXT_NAME);
      assert.ok(entry, 'mc-world-view context must be registered');
      return await entry.render();
    },
  };
}

const tempRoot = await mkdtemp(join(tmpdir(), 'wisp-mc-ysm-emote-'));

try {
  console.log('=== MC15 YSM 动作轮盘同步、模型感知与沙箱降级离线回归测试 ===');

  await test('1. 解析未加密文件夹与多模型包轮盘动作（过滤 # 按钮、支持 hold_on_last_frame、CJK/空格 animId 与 § 清洗）', async () => {
    const packDir = join(tempRoot, 'pack-multi');
    await mkdir(join(packDir, '01_maid', 'animations'), { recursive: true });
    await mkdir(join(packDir, '01_maid', 'lang'), { recursive: true });
    await mkdir(join(packDir, '02_no_extra', 'animations'), { recursive: true });

    await writeFile(join(packDir, 'ysm-pack.json'), JSON.stringify({ name: 'Test Pack' }), 'utf8');
    await writeFile(
      join(packDir, '01_maid', 'ysm.json'),
      JSON.stringify({
        metadata: { name: 'metadata.name', tips: 'metadata.tips' },
        properties: {
          free: true,
          extra_animation: {
            '#wheel_submenu': 'submenu label',
            extra0: '#extra_config',
            extra1: '招手打招呼',
            'A Cup Of Liber-Tea': '致敬\u00a7e礼节',
            '招手': '',
          },
          extra_animation_classify: [
            {
              title: '#submenu',
              extra_animation: {
                extra2: '\u00a7b比心\u202e恶意',
              },
            },
          ],
        },
        files: { player: { animation: { extra: 'animations/extra.animation.json' } } },
      }),
      'utf8',
    );
    await writeFile(
      join(packDir, '01_maid', 'lang', 'zh_cn.json'),
      JSON.stringify({
        'metadata.name': '\u00a7d大正女仆',
        'metadata.tips': '测试\u00a7c多语言',
        'properties.extra_animation.extra1': '\u00a7a礼貌挥手',
        'properties.extra_animation.extra1.desc': '抬手向老师打招呼',
        'properties.extra_animation.extra2': '比心',
        'properties.extra_animation.招手': '欢呼跳跃',
      }),
      'utf8',
    );
    await writeFile(
      join(packDir, '01_maid', 'animations', 'extra.animation.json'),
      JSON.stringify({
        animations: {
          extra1: { loop: false, animation_length: 1.0 },
          extra2: { loop: 'hold_on_last_frame', animation_length: 2.0 },
          'A Cup Of Liber-Tea': { loop: true, animation_length: 12.0 },
          '招手': { loop: false, animation_length: 1.5 },
        },
      }),
      'utf8',
    );
    await writeFile(
      join(packDir, '02_no_extra', 'ysm.json'),
      JSON.stringify({
        metadata: { name: '无额外动作模型' },
        properties: { free: true, extra_animation: null },
      }),
      'utf8',
    );

    const parsed = await scanUnencryptedYsmFolder(packDir);
    assert.equal(parsed.length, 2);

    const maid = parsed.find((p) => p.modelIdSuffix === '01_maid');
    assert.ok(maid);
    assert.equal(maid.name, '大正女仆');
    assert.equal(maid.tips, '测试多语言');
    assert.equal(maid.hasExtraAnimations, true);
    // extra0 是 #extra_config 且不存在于 extra.animation.json，必须跳过；#wheel_submenu 也必须跳过
    assert.deepEqual(
      maid.emotes.map((e) => e.animId),
      ['extra1', 'A Cup Of Liber-Tea', '招手', 'extra2'],
    );
    const e1 = maid.emotes.find((e) => e.animId === 'extra1');
    assert.equal(e1.label, '礼貌挥手');
    assert.equal(e1.description, '抬手向老师打招呼');
    assert.equal(e1.loop, false);
    assert.equal(e1.defaultDurationMs, 1250);
    assert.equal(e1.semanticTag, 'wave');
    assert.equal(e1.labeled, true);

    const e2 = maid.emotes.find((e) => e.animId === 'extra2');
    assert.equal(e2.label, '比心');
    assert.equal(e2.loop, true);
    assert.equal(e2.defaultDurationMs, 10_000);

    const eTea = maid.emotes.find((e) => e.animId === 'A Cup Of Liber-Tea');
    assert.equal(eTea.label, '致敬礼节');
    assert.equal(eTea.loop, true);
    assert.equal(eTea.defaultDurationMs, 12_000);

    const noExtra = parsed.find((p) => p.modelIdSuffix === '02_no_extra');
    assert.ok(noExtra);
    assert.equal(noExtra.hasExtraAnimations, false);
    assert.deepEqual(noExtra.emotes, []);

    // 仅含 lang/en_us.json 且 ysm.json 使用 "metadata.name"/"metadata.tips" 占位键时，必须回退到 en_us 而非占位符原文
    const enOnlyDir = join(tempRoot, 'pack-en-only');
    await mkdir(join(enOnlyDir, 'lang'), { recursive: true });
    await mkdir(join(enOnlyDir, 'animations'), { recursive: true });
    await writeFile(
      join(enOnlyDir, 'ysm.json'),
      JSON.stringify({
        metadata: { name: 'metadata.name', tips: 'metadata.tips' },
        properties: {
          free: true,
          extra_animation: { extra1: 'properties.extra_animation.extra1' },
        },
      }),
      'utf8',
    );
    await writeFile(
      join(enOnlyDir, 'lang', 'en_us.json'),
      JSON.stringify({
        'metadata.name': 'English Maid',
        'metadata.tips': 'English Tips',
        'properties.extra_animation.extra1': 'Wave Hand',
      }),
      'utf8',
    );
    await writeFile(
      join(enOnlyDir, 'animations', 'extra.animation.json'),
      JSON.stringify({ animations: { extra1: { loop: false, animation_length: 1.0 } } }),
      'utf8',
    );
    const enParsed = await scanUnencryptedYsmFolder(enOnlyDir);
    assert.equal(enParsed.length, 1);
    assert.equal(enParsed[0].name, 'English Maid');
    assert.equal(enParsed[0].tips, 'English Tips');
    assert.equal(enParsed[0].emotes[0].label, 'Wave Hand');
    assert.equal(enParsed[0].emotes[0].semanticTag, 'wave');
  });

  await test('2. 解析未加密 .zip 模型包（含 ./ 相对路径归一化）并严格防御路径穿越、符号链接与真 deflate Zip 炸弹', async () => {
    const zipDir = join(tempRoot, 'zip-tests');
    await mkdir(zipDir, { recursive: true });

    const validZipPath = join(zipDir, 'astro_pack.zip');
    await writeFile(
      validZipPath,
      buildTestZip([
        {
          name: 'astro_top/ysm.json',
          data: JSON.stringify({
            metadata: { name: '宇航员' },
            files: { player: { animation: { extra: './animations/extra.animation.json' } } },
            properties: {
              free: true,
              extra_animation: { extra0: '打招呼', extra1: '鼓掌' },
            },
          }),
        },
        {
          name: 'astro_top/animations/extra.animation.json',
          data: JSON.stringify({
            animations: {
              extra0: { loop: false, animation_length: 1.2 },
              extra1: { loop: false, animation_length: 1.5 },
            },
          }),
        },
        { name: '../escape.json', data: '{"evil":true}' },
        { name: 'astro_top/link.json', data: '{}', isSymlink: true },
      ]),
    );
    const parsedZip = await scanUnencryptedYsmZip(validZipPath);
    assert.equal(parsedZip.length, 1);
    assert.equal(parsedZip[0].name, '宇航员');
    assert.deepEqual(
      parsedZip[0].emotes.map((e) => `${e.animId}:${e.label}:${e.semanticTag}`),
      ['extra0:打招呼:wave', 'extra1:鼓掌:clap'],
    );

    const bombZipPath = join(zipDir, 'bomb.zip');
    await writeFile(
      bombZipPath,
      buildTestZip([
        {
          name: 'ysm.json',
          data: JSON.stringify({ metadata: { name: 'Bomb' } }),
          fakeUncompressedSize: 2 * 1024 * 1024,
        },
      ]),
    );
    const parsedBomb = await scanUnencryptedYsmZip(bombZipPath);
    assert.deepEqual(parsedBomb, [], '超过 1 MiB 解压声明的 Zip 炸弹条目必须被拒绝');

    // 真 deflate 炸弹：中央目录伪报小体积，实际 deflate 负载解压超过 1 MiB 触发 inflateRawSync maxOutputLength
    const realDeflateBombPath = join(zipDir, 'real_deflate_bomb.zip');
    await writeFile(
      realDeflateBombPath,
      buildTestZip([
        {
          name: 'ysm.json',
          data: Buffer.from(`{"metadata":{"name":"${'A'.repeat(1_300_000)}"}}`, 'utf8'),
          fakeUncompressedSize: 256,
        },
      ]),
    );
    const parsedRealBomb = await scanUnencryptedYsmZip(realDeflateBombPath);
    assert.deepEqual(parsedRealBomb, [], '伪报小体积的真实 deflate Zip 炸弹必须被 inflateRawSync 上限拦截');
  });

  await test('3. 加密 .ysm 检测 <animation-extra>：无 --emote-meta 诚实标为 unlabeled（绝不套用 default 标签），有 sidecar 则合并覆盖', async () => {
    const encDir = join(tempRoot, 'encrypted-custom');
    await mkdir(encDir, { recursive: true });

    await writeFile(
      join(encDir, 'arona.ysm'),
      makeSampleYsmContent({ name: 'Arona', hasExtraAnimations: true }),
    );
    await writeFile(
      join(encDir, 'plain_prop.ysm'),
      makeSampleYsmContent({ name: 'PropOnly', hasExtraAnimations: false }),
    );

    const headerArona = parseYsmHeaderText(
      makeSampleYsmContent({ name: 'Arona', hasExtraAnimations: true }).toString('utf8'),
    );
    assert.equal(headerArona.hasExtraAnimations, true);
    const headerProp = parseYsmHeaderText(
      makeSampleYsmContent({ name: 'PropOnly', hasExtraAnimations: false }).toString('utf8'),
    );
    assert.equal(headerProp.hasExtraAnimations, false);

    // 无 sidecar：arona.ysm 必须诚实标记 labeled: false，严禁编造 "诹访大舞" 等 default 标签
    const resWithoutMeta = await scanYsmCustomDirAndBuildCatalog(encDir, { generatedAt: null });
    const aronaNoMeta = resWithoutMeta.catalog.models.find((m) => m.modelId === 'arona.ysm');
    const propNoMeta = resWithoutMeta.catalog.models.find((m) => m.modelId === 'plain_prop.ysm');
    assert.ok(aronaNoMeta && propNoMeta);
    assert.equal(aronaNoMeta.hasExtraAnimations, true);
    assert.equal(aronaNoMeta.emotes.length, 8);
    assert.ok(aronaNoMeta.emotes.every((e) => e.labeled === false && !e.label.includes('诹访')));
    assert.equal(propNoMeta.hasExtraAnimations, false);
    assert.deepEqual(propNoMeta.emotes, []);

    // 有 sidecar：按模型精确注入真实标签、别名与语义标签
    const metaPath = join(tempRoot, 'emote-meta.json');
    await writeFile(
      metaPath,
      JSON.stringify({
        default: [
          { animId: 'extra1', label: '挥手', aliases: ['wave'], semanticTag: 'wave', loop: false, defaultDurationMs: 1200 },
        ],
        models: {
          'arona.ysm': [
            { animId: 'extra0', label: '阿罗娜敬礼', aliases: ['salute'], semanticTag: 'wave', loop: false, defaultDurationMs: 2200 },
            { animId: 'extra2', label: '鼓掌鼓励', aliases: ['clap'], semanticTag: 'clap', loop: true, defaultDurationMs: 6000 },
            { animId: 'extra3', label: '举双手静立', semanticTag: null, loop: false, defaultDurationMs: 1800 },
          ],
        },
      }),
      'utf8',
    );
    const meta = await loadYsmEmoteMetaFile(metaPath);
    const resWithMeta = await scanYsmCustomDirAndBuildCatalog(encDir, {
      emoteMeta: meta,
      generatedAt: null,
    });
    const aronaMeta = resWithMeta.catalog.models.find((m) => m.modelId === 'arona.ysm');
    assert.equal(aronaMeta.emotes.length, 3);
    assert.equal(aronaMeta.emotes[0].label, '阿罗娜敬礼');
    assert.equal(aronaMeta.emotes[0].labeled, true);
    assert.equal(aronaMeta.emotes[1].loop, true);
    assert.equal(aronaMeta.emotes[1].defaultDurationMs, 6000);
    assert.equal(aronaMeta.emotes[2].semanticTag, null, '显式 semanticTag: null 不得被自动推断覆盖');
    assert.equal(resWithMeta.catalog.defaultEmotes.length, 1);
    assert.equal(resWithMeta.catalog.defaultEmotes[0].animId, 'extra1');

    const badMetaPath = join(tempRoot, 'bad-emote-meta.json');
    await writeFile(
      badMetaPath,
      JSON.stringify({
        models: {
          'arona.ysm': [{ animId: 'extra0', label: '坏标签', semanticTag: 'invalid_tag' }],
        },
      }),
      'utf8',
    );
    await assert.rejects(loadYsmEmoteMetaFile(badMetaPath), /semanticTag 不受支持/);
  });

  await test('4. parseYsmCatalogJson 注入校验、双 trigger 数据包生成与 sync-ysm-datapack CLI 稳定性', async () => {
    const conflictObj = parseYsmCatalogJson({
      schemaVersion: 1,
      objective: 'wisp_ysm_pick',
      resetTriggerId: 999,
      generatedAt: null,
      models: [],
      emoteObjective: 'wisp_ysm_pick',
      emoteStopTriggerId: 999,
      emotes: [
        { triggerId: 1, animId: 'extra0', label: 'wave', loop: false, defaultDurationMs: 2500, labeled: true },
      ],
    });
    assert.equal(conflictObj.ok, false);

    const badStopAlias = parseYsmCatalogJson({
      schemaVersion: 1,
      objective: 'wisp_ysm_pick',
      resetTriggerId: 999,
      generatedAt: null,
      models: [],
      emoteObjective: 'wisp_ysm_emote',
      emoteStopTriggerId: 999,
      emotes: [
        { triggerId: 1, animId: 'stop', label: 'stop', loop: false, defaultDurationMs: 2500, labeled: true },
      ],
    });
    assert.equal(badStopAlias.ok, false);

    const badQuoteAnim = parseYsmCatalogJson({
      schemaVersion: 1,
      objective: 'wisp_ysm_pick',
      resetTriggerId: 999,
      generatedAt: null,
      models: [],
      emoteObjective: 'wisp_ysm_emote',
      emoteStopTriggerId: 999,
      emotes: [
        { triggerId: 1, animId: 'x" run op', label: 'evil', loop: false, defaultDurationMs: 2500, labeled: true },
      ],
    });
    assert.equal(badQuoteAnim.ok, false);

    // CLI 联合验证：混合目录（文件夹 + 加密 .ysm + default-model-dir + --emote-meta + 已有 triggerId 保留）
    const cliCustom = join(tempRoot, 'cli-custom');
    const cliDp = join(tempRoot, 'cli-dp');
    const cliDefDir = join(tempRoot, 'cli-default');
    await mkdir(join(cliCustom, 'maid_folder', 'animations'), { recursive: true });
    await mkdir(join(cliDefDir, 'animations'), { recursive: true });

    await writeFile(
      join(cliDefDir, 'ysm.json'),
      JSON.stringify({
        metadata: { name: 'Default' },
        properties: { extra_animation: { extra1: '挥手' } },
      }),
    );
    await writeFile(
      join(cliDefDir, 'animations', 'extra.animation.json'),
      JSON.stringify({ animations: { extra1: { loop: false, animation_length: 1.0 } } }),
    );

    await writeFile(
      join(cliCustom, 'maid_folder', 'ysm.json'),
      JSON.stringify({
        metadata: { name: '小女仆' },
        properties: { extra_animation: { extra0: '转圈欢呼', 'A Cup Of Liber-Tea': '自由之茶' } },
      }),
    );
    await writeFile(
      join(cliCustom, 'maid_folder', 'animations', 'extra.animation.json'),
      JSON.stringify({
        animations: {
          extra0: { loop: true, animation_length: 2.0 },
          'A Cup Of Liber-Tea': { loop: false, animation_length: 3.0 },
        },
      }),
    );
    await writeFile(
      join(cliCustom, 'arona.ysm'),
      makeSampleYsmContent({ name: 'Arona', hasExtraAnimations: true }),
    );

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        SYNC_SCRIPT,
        `--custom-dir=${cliCustom}`,
        `--datapack-dir=${cliDp}`,
        `--default-model-dir=${cliDefDir}`,
        '--emote-objective=wisp_ysm_emote',
        '--emote-stop-id=999',
      ],
      { cwd: REPO_ROOT },
    );
    assert.ok(stdout.includes('动作轮盘目标: wisp_ysm_emote'));

    const catalogPath = join(cliCustom, YSM_CATALOG_FILE_NAME);
    const loadedCatalog = await loadYsmCatalog(catalogPath);
    assert.equal(loadedCatalog.ok, true);
    assert.equal(loadedCatalog.catalog.objective, YSM_DEFAULT_OBJECTIVE);
    assert.equal(loadedCatalog.catalog.emoteObjective, YSM_DEFAULT_EMOTE_OBJECTIVE);
    assert.equal(loadedCatalog.catalog.emoteStopTriggerId, YSM_DEFAULT_EMOTE_STOP_TRIGGER_ID);

    const dpFiles = buildYsmDatapackFiles(loadedCatalog.catalog);
    const loadMc = dpFiles['data/wisp_ysm/function/load.mcfunction'];
    const tickMc = dpFiles['data/wisp_ysm/function/tick.mcfunction'];
    assert.ok(loadMc.includes('scoreboard objectives add wisp_ysm_pick trigger'));
    assert.ok(loadMc.includes('scoreboard objectives add wisp_ysm_emote trigger'));
    assert.ok(tickMc.includes('ysm play @s "A Cup Of Liber-Tea"'));
    assert.ok(tickMc.includes('execute as @a[scores={wisp_ysm_emote=999}] run ysm play @s stop'));

    // 确认 --no-emotes 严格裁剪动作通道
    const { stdout: noEmoteOut } = await execFileAsync(
      process.execPath,
      [
        SYNC_SCRIPT,
        `--custom-dir=${cliCustom}`,
        `--datapack-dir=${cliDp}`,
        '--no-emotes',
        '--dry-run',
      ],
      { cwd: REPO_ROOT },
    );
    assert.ok(!noEmoteOut.includes('动作轮盘目标'));

    // 确认 --objective=wisp_ysm_emote 与默认 --emote-objective 冲突时显式失败
    await assert.rejects(
      execFileAsync(
        process.execPath,
        [
          SYNC_SCRIPT,
          `--custom-dir=${cliCustom}`,
          `--datapack-dir=${cliDp}`,
          '--objective=wisp_ysm_emote',
          '--dry-run',
        ],
        { cwd: REPO_ROOT },
      ),
      /默认 --emote-objective 冲突/,
    );
  });

  await test('5. 工具动态挂载（11 vs 13 vs 14）、mc_list_models 与 mc-world-view 模型感知诚实展示', async () => {
    const dataDir = join(tempRoot, 'host-5');
    await mkdir(dataDir, { recursive: true });

    // 准备一个同时含：有标签未加密模型 + 无标签加密模型 + 无动作模型 的目录（无 defaultEmotes）
    const customDir = join(tempRoot, 'mixed-catalog-dir');
    await mkdir(join(customDir, 'taisho_maid', 'animations'), { recursive: true });
    await writeFile(
      join(customDir, 'taisho_maid', 'ysm.json'),
      JSON.stringify({
        metadata: { name: '大正女仆' },
        properties: { extra_animation: { extra0: '变身欢呼', extra1: '招手' } },
      }),
    );
    await writeFile(
      join(customDir, 'taisho_maid', 'animations', 'extra.animation.json'),
      JSON.stringify({
        animations: {
          extra0: { loop: true, animation_length: 1.5 },
          extra1: { loop: false, animation_length: 1.0 },
        },
      }),
    );
    await writeFile(
      join(customDir, 'arona_unlabeled.ysm'),
      makeSampleYsmContent({ name: 'Arona', hasExtraAnimations: true }),
    );
    await writeFile(
      join(customDir, 'prop_none.ysm'),
      makeSampleYsmContent({ name: 'StaticProp', hasExtraAnimations: false }),
    );
    const { catalog } = await scanYsmCustomDirAndBuildCatalog(customDir, { generatedAt: null });
    const catalogPath = join(customDir, YSM_CATALOG_FILE_NAME);
    await writeFile(catalogPath, JSON.stringify(catalog, null, 2));

    // 5a. 未配置目录 -> 11 工具 & world-view 零额外文本
    const hVanilla = createCordisTestHost(join(dataDir, 'v'));
    const botVanilla = makeFakeBot('VanillaWisp');
    const adapterVanilla = new McGameAdapter(hVanilla.rootCtx, {
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      botFactory: () => botVanilla,
    });
    const sVanilla = hVanilla.createEntityScope('ent-v');
    const jv = await adapterVanilla.join(sVanilla, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'VanillaWisp' },
    });
    assert.equal(jv.ok, true);
    assert.deepEqual([...sVanilla._tools.keys()], [...MC_TOOL_NAMES]);
    const viewVanilla = await hVanilla.renderWorldView(sVanilla);
    assert.ok(!viewVanilla.includes('YSM'));
    await adapterVanilla.disposeAll();

    // 5b. 有动作目录 -> 14 工具，按当前装备模型精确刷新 mc-world-view 与 mc_list_models
    const hEmote = createCordisTestHost(join(dataDir, 'e'));
    const botEmote = makeFakeBot('AronaBot');
    const adapterEmote = new McGameAdapter(hEmote.rootCtx, {
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      appearanceMinIntervalMs: 0,
      emoteMinIntervalMs: 0,
      ysmCatalogPath: catalogPath,
      botFactory: () => botEmote,
    });
    const sEmote = hEmote.createEntityScope('ent-e');
    const je = await adapterEmote.join(sEmote, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'AronaBot' },
    });
    assert.equal(je.ok, true);
    assert.deepEqual([...sEmote._tools.keys()], [...MC_TOOL_NAMES, ...MC_APPEARANCE_TOOL_NAMES, ...MC_EMOTE_TOOL_NAMES]);

    // 未选模型前（且未配 defaultEmotes）：world-view 诚实提示尚未选模型
    const viewBefore = await hEmote.renderWorldView(sEmote);
    assert.ok(viewBefore.includes('尚未选择自定义模型'));

    const listRes = await hEmote.callTool(sEmote, 'mc_list_models');
    assert.equal(listRes.ok, true);
    assert.equal(listRes.supportsEmotes, true);
    assert.equal(JSON.stringify(listRes).includes('triggerId'), false, '绝不可泄漏内部 triggerId');
    assert.equal(JSON.stringify(listRes).includes('wisp_ysm_emote'), false, '绝不可泄漏内部 objective');

    // 切到未加密大正女仆：world-view 仅展示大正女仆自己的标注槽位
    await hEmote.callTool(sEmote, 'mc_select_model', { modelId: 'taisho_maid' });
    const viewMaid = await hEmote.renderWorldView(sEmote);
    assert.ok(viewMaid.includes('extra0="变身欢呼"(循环)'));
    assert.ok(viewMaid.includes('extra1="招手"'));

    // 切到未标注加密 Arona：world-view 诚实提示加密未标注槽位，绝不误报 "变身欢呼"
    await hEmote.callTool(sEmote, 'mc_select_model', { modelId: 'arona_unlabeled.ysm' });
    const viewArona = await hEmote.renderWorldView(sEmote);
    assert.ok(viewArona.includes('加密未标注槽位'));
    assert.ok(!viewArona.includes('变身欢呼'));

    // 切到无额外动作模型：world-view 诚实提示无额外动作
    await hEmote.callTool(sEmote, 'mc_select_model', { modelId: 'prop_none.ysm' });
    const viewProp = await hEmote.renderWorldView(sEmote);
    assert.ok(viewProp.includes('无额外轮盘动作'));

    // 参数 Schema 负面校验：非法入参必须在工具层被 validateValue 拦截
    await assert.rejects(hEmote.callTool(sEmote, 'mc_play_ysm_emote', { emote: '' }), /schema validation/);
    await assert.rejects(
      hEmote.callTool(sEmote, 'mc_play_ysm_emote', { emote: 'extra1', durationMs: 50 }),
      /schema validation/,
    );
    await assert.rejects(
      hEmote.callTool(sEmote, 'mc_play_ysm_emote', { emote: 'extra1', unexpected: true }),
      /schema validation/,
    );

    await adapterEmote.disposeAll();

    // 5c. 仅切模目录（--no-emotes 生成，无 emoteObjective）-> 精确挂载 13 工具，不挂载 mc_play_ysm_emote
    const modelOnlyCustomDir = join(tempRoot, 'model-only-13');
    await mkdir(join(modelOnlyCustomDir, 'maid_model', 'animations'), { recursive: true });
    await writeFile(
      join(modelOnlyCustomDir, 'maid_model', 'ysm.json'),
      JSON.stringify({
        metadata: { name: '女仆' },
        properties: { extra_animation: { extra0: '挥手' } },
      }),
    );
    await writeFile(
      join(modelOnlyCustomDir, 'maid_model', 'animations', 'extra.animation.json'),
      JSON.stringify({ animations: { extra0: { loop: false, animation_length: 1.0 } } }),
    );
    const { catalog: modelOnlyCatalog } = await scanYsmCustomDirAndBuildCatalog(modelOnlyCustomDir, {
      emotesMode: 'none',
      generatedAt: null,
    });
    const modelOnlyCatalogPath = join(modelOnlyCustomDir, YSM_CATALOG_FILE_NAME);
    await writeFile(modelOnlyCatalogPath, JSON.stringify(modelOnlyCatalog, null, 2));

    const h13 = createCordisTestHost(join(dataDir, 'm13'));
    const adapter13 = new McGameAdapter(h13.rootCtx, {
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      ysmCatalogPath: modelOnlyCatalogPath,
      botFactory: () => makeFakeBot('ModelOnly13'),
    });
    const s13 = h13.createEntityScope('ent-13');
    const j13 = await adapter13.join(s13, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'ModelOnly13' },
    });
    assert.equal(j13.ok, true);
    assert.deepEqual(
      [...s13._tools.keys()],
      [...MC_TOOL_NAMES, ...MC_APPEARANCE_TOOL_NAMES],
      '纯切模目录（13 工具）严禁挂载 mc_play_ysm_emote',
    );
    await adapter13.disposeAll();
  });

  await test('6. mc_play_ysm_emote 情境校验、跨模型拦截、独立冷却（stop 豁免）、跨 await 急停与 Option S1 自动停止及清理', async () => {
    let clockMs = 10_000;
    const customDir = join(tempRoot, 'play-custom');
    await mkdir(join(customDir, 'maid', 'animations'), { recursive: true });
    await writeFile(
      join(customDir, 'maid', 'ysm.json'),
      JSON.stringify({
        metadata: { name: '小女仆' },
        properties: { extra_animation: { wave_hand: '礼貌挥手', loop_dance: '旋转舞' } },
      }),
    );
    await writeFile(
      join(customDir, 'maid', 'animations', 'extra.animation.json'),
      JSON.stringify({
        animations: {
          wave_hand: { loop: false, animation_length: 1.0 },
          loop_dance: { loop: true, animation_length: 4.0 },
        },
      }),
    );
    await writeFile(
      join(customDir, 'other_plain.ysm'),
      makeSampleYsmContent({ name: 'Plain', hasExtraAnimations: false }),
    );
    const { catalog } = await scanYsmCustomDirAndBuildCatalog(customDir, { generatedAt: null });
    const catalogPath = join(customDir, YSM_CATALOG_FILE_NAME);
    await writeFile(catalogPath, JSON.stringify(catalog, null, 2));

    const host = createCordisTestHost(join(tempRoot, 'host-6'));
    const bot = makeFakeBot('MaidBot');
    const adapter = new McGameAdapter(host.rootCtx, {
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      appearanceMinIntervalMs: 2000,
      emoteMinIntervalMs: 1000,
      ysmCatalogPath: catalogPath,
      now: () => clockMs,
      botFactory: () => bot,
    });
    const scope = host.createEntityScope('ent-6');
    const j6 = await adapter.join(scope, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'MaidBot' },
    });
    assert.equal(j6.ok, true);
    const rt = adapter.getRuntime('ent-6');

    // 未选模型前（且无 defaultEmotes）拒绝臆测触发
    const noModelRes = await host.callTool(scope, 'mc_play_ysm_emote', { emote: 'wave_hand' });
    assert.equal(noModelRes.ok, false);
    assert.equal(noModelRes.reason, 'no-model-selected');

    // 切到 maid 后立刻可播放（切模冷却 2000ms 与 emote 冷却 1000ms 相互独立！）
    const selRes = await host.callTool(scope, 'mc_select_model', { modelId: 'maid' });
    assert.equal(selRes.ok, true);

    // 非法注入字符拦截
    const injRes = await host.callTool(scope, 'mc_play_ysm_emote', { emote: 'wave_hand\nsay hacked' });
    assert.equal(injRes.ok, false);
    assert.equal(injRes.reason, 'invalid-emote');

    // 通过中文标签播放成功
    const playRes = await host.callTool(scope, 'mc_play_ysm_emote', {
      emote: '礼貌挥手',
      durationMs: 320,
    });
    assert.equal(playRes.ok, true);
    assert.equal(playRes.animId, 'wave_hand');
    assert.equal(playRes.durationMs, 320);

    const waveTrigger = catalog.emotes.find((e) => e.animId === 'wave_hand').triggerId;
    assert.ok(bot._chatHistory.includes(`/trigger wisp_ysm_emote set ${waveTrigger}`));

    // 冷却期拒绝下一次播放，但 stop 豁免冷却并立即发送 999
    clockMs += 200;
    const rateRes = await host.callTool(scope, 'mc_play_ysm_emote', { emote: 'loop_dance' });
    assert.equal(rateRes.ok, false);
    assert.equal(rateRes.reason, 'rate-limited');

    const stopRes = await host.callTool(scope, 'mc_play_ysm_emote', { emote: 'stop' });
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.status, 'stopped');
    assert.equal(bot._chatHistory[bot._chatHistory.length - 1], '/trigger wisp_ysm_emote set 999');

    // Option S1: 超过 durationMs (320ms) 自动发送 /trigger wisp_ysm_emote set 999
    clockMs += 1500;
    const countBeforeAuto = bot._chatHistory.length;
    const autoPlay = await host.callTool(scope, 'mc_play_ysm_emote', {
      emote: 'loop_dance',
      durationMs: 300,
    });
    assert.equal(autoPlay.ok, true);
    assert.ok(rt.getActiveYsmEmote() !== null);
    await waitFor(() => bot._chatHistory.length >= countBeforeAuto + 2, 2000);
    assert.equal(bot._chatHistory[bot._chatHistory.length - 1], '/trigger wisp_ysm_emote set 999');

    // 切模/death/respawn/halt 立即取消在途 auto-stop 定时器（切到 other_plain 并触发 death/respawn 后不会多出滞留 999）
    clockMs += 2500;
    await host.callTool(scope, 'mc_select_model', { modelId: 'maid' });
    const countAtLong = bot._chatHistory.length;
    await host.callTool(scope, 'mc_play_ysm_emote', { emote: 'wave_hand', durationMs: 350 });
    bot.emit('respawn');
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(
      bot._chatHistory.filter((c) => c === '/trigger wisp_ysm_emote set 999').length,
      2,
      'respawn 必须取消先前的 auto-stop 定时器而不补发多余 stop',
    );
    assert.ok(bot._chatHistory.length === countAtLong + 1);

    // 切到无额外动作模型时拒绝播放
    clockMs += 3000;
    await host.callTool(scope, 'mc_select_model', { modelId: 'other_plain.ysm' });
    const noExtraPlay = await host.callTool(scope, 'mc_play_ysm_emote', { emote: 'wave_hand' });
    assert.equal(noExtraPlay.ok, false);
    assert.equal(noExtraPlay.reason, 'model-no-emotes');

    // 急停隔离：halt 状态拒绝触发动作，且在异步 load await 途中切入 halt 也绝不漏发指令
    await adapter.haltAll('test-halt');
    const haltedPlay = await host.callTool(scope, 'mc_play_ysm_emote', { emote: 'wave_hand' });
    assert.equal(haltedPlay.ok, false);
    assert.equal(haltedPlay.reason, 'halted');

    await adapter.disposeAll();

    // 独立验证：4 种活跃在途 auto-stop 定时器取消场景（mc_select_model / death / haltAll / leave）
    // 以及 P1-2：join() 预热 warmupAppearanceCatalog 期间收到 death 时必须安全中止入服
    const verifyCancelledBeforeExpiry = async (label, cancelFn) => {
      const h = createCordisTestHost(join(tempRoot, `host-cancel-${label}`));
      const b = makeFakeBot(`Cancel_${label}`);
      const a = new McGameAdapter(h.rootCtx, {
        defaultMode: null,
        perceptionIntervalMs: 0,
        reflexIntervalMs: 0,
        appearanceMinIntervalMs: 0,
        emoteMinIntervalMs: 0,
        ysmCatalogPath: catalogPath,
        now: () => clockMs,
        botFactory: () => b,
      });
      const sc = h.createEntityScope(`ent-${label}`);
      const joined = await a.join(sc, {
        address: { host: '127.0.0.1', port: 25565 },
        identity: { username: `Cancel_${label}` },
      });
      assert.equal(joined.ok, true);
      await h.callTool(sc, 'mc_select_model', { modelId: 'maid' });
      const activePlay = await h.callTool(sc, 'mc_play_ysm_emote', {
        emote: 'wave_hand',
        durationMs: 320,
      });
      assert.equal(activePlay.ok, true);
      const r = a.getRuntime(`ent-${label}`);
      assert.ok(r.getActiveYsmEmote() !== null, `${label}: 取消前定时器和 active 状态必须处于活跃态`);
      await cancelFn({ h, b, a, sc, r });
      await new Promise((res) => setTimeout(res, 420));
      assert.equal(
        b._chatHistory.filter((c) => c === '/trigger wisp_ysm_emote set 999').length,
        0,
        `${label}: 取消后超过原定 durationMs 仍绝不得发送滞留 stop`,
      );
      await a.disposeAll();
    };

    await verifyCancelledBeforeExpiry('switch', async ({ h, sc }) => {
      await h.callTool(sc, 'mc_select_model', { modelId: 'other_plain.ysm' });
    });
    await verifyCancelledBeforeExpiry('death', async ({ b }) => {
      b.emit('death');
    });
    await verifyCancelledBeforeExpiry('halt', async ({ a }) => {
      await a.haltAll('cancel-inflight-timer');
    });
    await verifyCancelledBeforeExpiry('leave', async ({ a, sc }) => {
      await a.leave(sc, 'bye');
    });

    // 无 stopTriggerId 配置时 note 必须诚实说明仅清本地状态，不假报服务端 stop
    const noStopCatalogPath = join(tempRoot, 'no-stop-catalog.json');
    await writeFile(
      noStopCatalogPath,
      JSON.stringify({ ...catalog, emoteStopTriggerId: null }, null, 2),
      'utf8',
    );
    const hNoStop = createCordisTestHost(join(tempRoot, 'host-no-stop'));
    const bNoStop = makeFakeBot('NoStopBot');
    const aNoStop = new McGameAdapter(hNoStop.rootCtx, {
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      appearanceMinIntervalMs: 0,
      emoteMinIntervalMs: 0,
      ysmCatalogPath: noStopCatalogPath,
      now: () => clockMs,
      botFactory: () => bNoStop,
    });
    const scNoStop = hNoStop.createEntityScope('ent-no-stop');
    await aNoStop.join(scNoStop, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'NoStopBot' },
    });
    await hNoStop.callTool(scNoStop, 'mc_select_model', { modelId: 'maid' });
    const noStopPlay = await hNoStop.callTool(scNoStop, 'mc_play_ysm_emote', {
      emote: 'wave_hand',
      durationMs: 320,
    });
    assert.equal(noStopPlay.ok, true);
    assert.ok(noStopPlay.note.includes('清除本地播放状态'));
    await aNoStop.disposeAll();

    // P1-2: warmupAppearanceCatalog() 异步 await 期间 bot 死亡，join() 必须失败并返回清理态
    const hInitDeath = createCordisTestHost(join(tempRoot, 'host-init-death'));
    const aInitDeath = new McGameAdapter(hInitDeath.rootCtx, {
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      ysmCatalogPath: catalogPath,
      botFactory: () => {
        const b = makeFakeBot('DeathInitBot');
        setImmediate(() => {
          b.emit('death');
        });
        return b;
      },
    });
    const scInitDeath = hInitDeath.createEntityScope('ent-init-death');
    const jInitDeath = await aInitDeath.join(scInitDeath, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'DeathInitBot' },
    });
    assert.equal(jInitDeath.ok, false);
    assert.equal(jInitDeath.reason, 'body-died-during-init');
    assert.equal(scInitDeath._tools.size, 0);
    assert.equal(aInitDeath.getRuntime('ent-init-death'), undefined);
    await aInitDeath.disposeAll();

    // 独立验证：并发 load await 期间触发 halt，跨 await 后必须取消发送且 unref 定时器随 leave 清理
    const hostRace = createCordisTestHost(join(tempRoot, 'host-6-race'));
    const botRace = makeFakeBot('RaceBot');
    const adapterRace = new McGameAdapter(hostRace.rootCtx, {
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      appearanceMinIntervalMs: 0,
      emoteMinIntervalMs: 0,
      ysmCatalogPath: catalogPath,
      now: () => clockMs,
      botFactory: () => botRace,
    });
    const scopeRace = hostRace.createEntityScope('ent-6-race');
    await adapterRace.join(scopeRace, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'RaceBot' },
    });
    await hostRace.callTool(scopeRace, 'mc_select_model', { modelId: 'maid' });
    const countBeforeRace = botRace._chatHistory.length;
    const rtRace = adapterRace.getRuntime('ent-6-race');
    const inflightPlay = rtRace.playYsmEmote('wave_hand', { durationMs: 320 });
    await adapterRace.haltAll('mid-await-halt');
    const raceRes = await inflightPlay;
    assert.equal(raceRes.ok, false);
    assert.equal(raceRes.reason, 'halted');
    assert.equal(botRace._chatHistory.length, countBeforeRace, '跨 await 急停绝不可漏发 /trigger');
    await adapterRace.disposeAll();
  });

  await test('7. 沙箱 api.actions.emote 情境安全路由：labeled 走 YSM（不并发 sneak），unlabeled 加密模型与缺失时无缝降级原版（含 jump_cheer）', async () => {
    let clockMs = 20_000;
    const customDir = join(tempRoot, 'sandbox-emote-custom');
    await mkdir(join(customDir, 'labeled_maid', 'animations'), { recursive: true });
    await writeFile(
      join(customDir, 'labeled_maid', 'ysm.json'),
      JSON.stringify({
        metadata: { name: '可识别女仆' },
        properties: {
          extra_animation: {
            extra1: '挥手打招呼',
            extra5: '耶！欢呼跳跃',
          },
        },
      }),
    );
    await writeFile(
      join(customDir, 'labeled_maid', 'animations', 'extra.animation.json'),
      JSON.stringify({
        animations: {
          extra1: { loop: false, animation_length: 1.0 },
          extra5: { loop: false, animation_length: 1.2 },
        },
      }),
    );
    await writeFile(
      join(customDir, 'encrypted_arona.ysm'),
      makeSampleYsmContent({ name: 'Arona', hasExtraAnimations: true }),
    );
    const { catalog } = await scanYsmCustomDirAndBuildCatalog(customDir, { generatedAt: null });
    const catalogPath = join(customDir, YSM_CATALOG_FILE_NAME);
    await writeFile(catalogPath, JSON.stringify(catalog, null, 2));

    const host = createCordisTestHost(join(tempRoot, 'host-7'));
    const bot = makeFakeBot('SandboxBot');
    const adapter = new McGameAdapter(host.rootCtx, {
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      appearanceMinIntervalMs: 0,
      emoteMinIntervalMs: 1000,
      ysmCatalogPath: catalogPath,
      now: () => clockMs,
      botFactory: () => bot,
    });
    const scope = host.createEntityScope('ent-7');
    const j7 = await adapter.join(scope, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'SandboxBot' },
    });
    assert.equal(j7.ok, true);

    const repRes = await host.callTool(scope, 'mc_replace_behavior', {
      name: 'emote_probe',
      code: `
        export const meta = {
          name: 'emote_probe',
          description: 'test emote',
          params: {
            kind: { type: 'string', default: 'crouch_nod' },
            ysmEmote: { type: 'string', default: '' },
          },
        };
        export async function run(api, params) {
          const args = { kind: params.kind || 'crouch_nod', position: { x: 2, y: 64, z: 0 } };
          if (params.ysmEmote) args.ysmEmote = params.ysmEmote;
          return await api.actions.emote(args);
        }
      `,
    });
    assert.equal(repRes.ok, true, `replace failed: ${JSON.stringify(repRes)}`);

    const runProbe = async (params) => {
      const run = await host.callTool(scope, 'mc_run_behavior', { name: 'emote_probe', params });
      assert.equal(run.ok, true, `run failed: ${JSON.stringify(run)}`);
      await waitFor(async () => {
        const st = await host.callTool(scope, 'mc_status');
        return st.recentOutcomes.some((o) => o.runId === run.runId);
      }, 4000);
      const st = await host.callTool(scope, 'mc_status');
      return st.recentOutcomes.find((o) => o.runId === run.runId);
    };

    // 7a. 装备 labeled_maid：crouch_nod 自动匹配 wave(extra1)，且只 lookAt + 发 /trigger，不触发 sneak（Option B1），且通过 wrapResult 暴露顶层字段
    await host.callTool(scope, 'mc_select_model', { modelId: 'labeled_maid' });
    const prevSneaks = bot._controlCalls.filter((c) => c.ctrl === 'sneak').length;
    const outMaidWave = await runProbe({ kind: 'crouch_nod' });
    assert.equal(outMaidWave.output.outcome, 'success');
    assert.equal(outMaidWave.output.via, 'ysm');
    assert.equal(outMaidWave.output.animId, 'extra1');
    assert.equal(outMaidWave.output.output.via, 'ysm');
    assert.equal(outMaidWave.output.output.animId, 'extra1');
    assert.equal(bot._controlCalls.filter((c) => c.ctrl === 'sneak').length, prevSneaks, 'Option B1: YSM 触发时不同时蹲伏');

    // 7b. 装备 labeled_maid：jump_cheer 自动匹配 cheer(extra5)
    clockMs += 2000;
    const outMaidCheer = await runProbe({ kind: 'jump_cheer' });
    assert.equal(outMaidCheer.output.outcome, 'success');
    assert.equal(outMaidCheer.output.output.via, 'ysm');
    assert.equal(outMaidCheer.output.output.animId, 'extra5');

    // 7c. 切到未标注加密 encrypted_arona.ysm：绝不可盲目按标签猜 extra1，自动降级原版 jump_cheer！
    clockMs += 2000;
    await host.callTool(scope, 'mc_select_model', { modelId: 'encrypted_arona.ysm' });
    const chatCountBeforeUnlabeled = bot._chatHistory.length;
    const outAronaFallback = await runProbe({ kind: 'jump_cheer' });
    assert.equal(outAronaFallback.output.outcome, 'success');
    assert.equal(outAronaFallback.output.output.via, 'vanilla');
    assert.equal(outAronaFallback.output.output.kind, 'jump_cheer');
    assert.equal(bot._chatHistory.length, chatCountBeforeUnlabeled, '未标注加密模型绝不盲发 YSM emote trigger');
    assert.ok(bot._controlCalls.some((c) => c.ctrl === 'jump' && c.on === true));
    assert.ok(bot._controlCalls.some((c) => c.ctrl === 'jump' && c.on === false));

    // 7d. 显式传入 ysmEmote: 'extra2' 对当前模型存在 -> 允许走 YSM；冷却期再调或缺失则无缝降级原版
    clockMs += 2000;
    const outAronaExplicit = await runProbe({ kind: 'crouch_nod', ysmEmote: 'extra2' });
    assert.equal(outAronaExplicit.output.outcome, 'success');
    assert.equal(outAronaExplicit.output.output.via, 'ysm');
    assert.equal(outAronaExplicit.output.output.animId, 'extra2');

    // 紧接着冷却期内再次呼叫 -> 自动降级原版 crouch_nod 而非报错失败
    const outCooldownFallback = await runProbe({ kind: 'crouch_nod', ysmEmote: 'extra2' });
    assert.equal(outCooldownFallback.output.outcome, 'success');
    assert.equal(outCooldownFallback.output.output.via, 'vanilla');
    assert.ok(bot._controlCalls.some((c) => c.ctrl === 'sneak' && c.on === true));

    // 7e. 跨模型不存在的动作 + bot.chat 抛错异常 -> 均无缝降级原版
    clockMs += 2000;
    const outMissingFallback = await runProbe({ kind: 'nod', ysmEmote: 'nonexistent_slot' });
    assert.equal(outMissingFallback.output.outcome, 'success');
    assert.equal(outMissingFallback.output.output.via, 'vanilla');

    clockMs += 2000;
    await host.callTool(scope, 'mc_select_model', { modelId: 'labeled_maid' });
    bot._setChatError(new Error('simulated chat send error'));
    const outChatErrFallback = await runProbe({ kind: 'crouch_nod' });
    assert.equal(outChatErrFallback.output.outcome, 'success');
    assert.equal(outChatErrFallback.output.output.via, 'vanilla');
    bot._setChatError(null);

    // 7f. P1-1: 沙箱在 lookAt(bot.look) await 期间被 mc_stop_behavior 抢占，绝不发射 YSM /trigger 也不降级偷跑原版
    clockMs += 2000;
    const chatCountPreempt = bot._chatHistory.length;
    const sneakCountPreempt = bot._controlCalls.filter((c) => c.ctrl === 'sneak').length;
    const origLook = bot.look;
    let preemptCalled = false;
    bot.look = async (yaw, pitch, force) => {
      if (!preemptCalled) {
        preemptCalled = true;
        await host.callTool(scope, 'mc_stop_behavior', { includeMode: false });
      }
      return await origLook.call(bot, yaw, pitch, force);
    };
    const preemptRun = await host.callTool(scope, 'mc_run_behavior', {
      name: 'emote_probe',
      params: { kind: 'crouch_nod' },
    });
    assert.equal(preemptRun.ok, true);
    await waitFor(async () => {
      const st = await host.callTool(scope, 'mc_status');
      return st.recentOutcomes.some((o) => o.runId === preemptRun.runId);
    }, 4000);
    bot.look = origLook;
    assert.equal(preemptCalled, true, '预期的 bot.look 抢占探针必须已触发');
    assert.equal(bot._chatHistory.length, chatCountPreempt, '被 stopBehavior 抢占后不得发送 /trigger');
    assert.equal(
      bot._controlCalls.filter((c) => c.ctrl === 'sneak').length,
      sneakCountPreempt,
      '被 stopBehavior 抢占后不得降级偷跑原版 crouch',
    );

    // 显式 shouldAbort 在 load() 之后触发时同样取消发包
    const rt7 = adapter.getRuntime('ent-7');
    const chatBeforeShouldAbort = bot._chatHistory.length;
    const abortAfterLoadRes = await rt7.playYsmEmote('extra1', {
      shouldAbort: () => ({ reason: 'reflex-active', detail: 'P1 反射抢占中' }),
    });
    assert.equal(abortAfterLoadRes.ok, false);
    assert.equal(abortAfterLoadRes.reason, 'reflex-active');
    assert.equal(bot._chatHistory.length, chatBeforeShouldAbort);

    await adapter.disposeAll();

    // 7g. P1-1: 显式 ysmEmote: 'stop' 但 catalog 未配 stopTriggerId 时必须直接失败，禁止假退化原版 crouch_nod
    const noStopSandPath = join(tempRoot, 'no-stop-sandbox.json');
    await writeFile(noStopSandPath, JSON.stringify({ ...catalog, emoteStopTriggerId: null }, null, 2));
    const hStopFail = createCordisTestHost(join(tempRoot, 'host-stop-fail'));
    const bStopFail = makeFakeBot('StopFailBot');
    const aStopFail = new McGameAdapter(hStopFail.rootCtx, {
      defaultMode: null,
      perceptionIntervalMs: 0,
      reflexIntervalMs: 0,
      appearanceMinIntervalMs: 0,
      ysmCatalogPath: noStopSandPath,
      botFactory: () => bStopFail,
    });
    const scStopFail = hStopFail.createEntityScope('ent-stop-fail');
    await aStopFail.join(scStopFail, {
      address: { host: '127.0.0.1', port: 25565 },
      identity: { username: 'StopFailBot' },
    });
    await hStopFail.callTool(scStopFail, 'mc_select_model', { modelId: 'labeled_maid' });
    await hStopFail.callTool(scStopFail, 'mc_replace_behavior', {
      name: 'stop_fail_probe',
      code: `
        export const meta = { name: 'stop_fail_probe', description: 'test explicit stop failure', params: {} };
        export async function run(api) {
          return await api.actions.emote({ ysmEmote: 'stop' });
        }
      `,
    });
    const stopFailRun = await hStopFail.callTool(scStopFail, 'mc_run_behavior', { name: 'stop_fail_probe' });
    await waitFor(async () => {
      const st = await hStopFail.callTool(scStopFail, 'mc_status');
      return st.recentOutcomes.some((o) => o.runId === stopFailRun.runId);
    }, 4000);
    const stopFailOut = (await hStopFail.callTool(scStopFail, 'mc_status')).recentOutcomes.find(
      (o) => o.runId === stopFailRun.runId,
    );
    assert.equal(stopFailOut.output.ok, false);
    assert.equal(stopFailOut.output.reason, 'stop-not-configured');
    await aStopFail.disposeAll();
  });

  await test('8. 原语 jump_cheer 中断时必须确保在 finally 中释放 jump 控制状态', async () => {
    const intBot = makeFakeBot('JumpIntBot');
    let checks = 0;
    const intRes = await emotePrimitive(intBot)(
      { kind: 'jump_cheer' },
      {
        entityId: 'ent-jump-int',
        remainingMs: 3000,
        now: Date.now(),
        checkAlive() {
          checks += 1;
          return checks >= 2 ? { ok: false, reason: 'interrupted' } : { ok: true };
        },
      },
    );
    assert.equal(intRes.outcome, 'interrupted');
    assert.ok(intBot._controlCalls.some((c) => c.ctrl === 'jump' && c.on === true));
    assert.ok(intBot._controlCalls.some((c) => c.ctrl === 'jump' && c.on === false));
  });
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}

console.log(`MC15 总结：通过 ${passed} / ${passed + failed}，失败 ${failed}`);
if (failed > 0) process.exit(1);
