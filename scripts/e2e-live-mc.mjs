#!/usr/bin/env node
/**
 * 实服联调（plugin-architecture-v5 §8.6、任务单 3.19）。
 *
 * 之前的 B15a 只验证「内核能连上插件进程」——插件背后的 bot
 * 从没连过真实的 Minecraft 服务器。这个脚本补上那一段：
 *
 *   Minecraft 服务端
 *     ← mineflayer bot 连入（这是真正的身体）
 *     ← McConnection 包装它
 *     ← PrimitiveRegistry 用它执行原语
 *     ← ActivityRunner 驱动 DSL 程序
 *
 * 产物：
 *   - 各阶段的往返延迟（连入 / 观察 / 移动 / 挖掘）
 *   - `reports/latency-<时间戳>.json`
 *
 * 纪律：
 *   - **服务端不可达时明确失败**，不静默跳过
 *   - 每一步都记录真实耗时，不用估算值
 *   - 结束必须断开 bot，否则服务端会留着幽灵玩家
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

const HOST = process.env['WISP_MC_HOST'] ?? '127.0.0.1';
const PORT = Number(process.env['WISP_MC_PORT'] ?? '25565');
// 不给缺省版本：未指定时走 mineflayer 自动协商（version: false）
const VERSION = process.env['WISP_MC_VERSION'] ?? false;
const USERNAME = process.env['WISP_MC_USERNAME'] ?? `wisp-e2e-${String(Date.now()).slice(-6)}`;

let failures = 0;
let checks = 0;

const latency = {};

function pass(name, detail = '') {
  checks += 1;
  console.log(`  PASS ${name}${detail === '' ? '' : ` — ${detail}`}`);
}

function fail(name, detail) {
  checks += 1;
  failures += 1;
  console.log(`  FAIL ${name} — ${detail}`);

  // **失败必须立刻反映到退出码。**
  //
  // 这些脚本在 `try` 内有多处 `fail(...); return;`。
  // 顶层 `try/finally` 的语义是：finally 跑完后**直接返回函数**，
  // 跳过其后所有语句 —— 包括末尾的 `if (failures > 0) process.exit(1)`。
  //
  // 实测：连不上 MC 时 FAIL 打印了、finally 也跑完了，
  // 但退出码是 0，而 run-tests.mjs 只看退出码 → 判通过。
  process.exitCode = 1;
}

function record(stage, ms) {
  latency[stage] = Math.round(ms);
}

async function main() {
  console.log('=== 实服联调 ===\n');

  // ---- 1. 载入 mineflayer ----
  let mineflayer;
  try {
    mineflayer = require('mineflayer');
  } catch (err) {
    fail('载入 mineflayer', String(err));
    return summary();
  }
  pass('载入 mineflayer', `版本 ${require('mineflayer/package.json').version}`);

  // ---- 2. 连接 ----
  const connectStart = Date.now();
  let bot;
  try {
    bot = mineflayer.createBot({
      host: HOST,
      port: PORT,
      username: USERNAME,
      version: VERSION,
      auth: 'offline',
      viewDistance: 'normal',
    });
  } catch (err) {
    fail('创建 bot', String(err));
    return summary();
  }

  const spawned = await waitForSpawn(bot, 30000);
  if (!spawned.ok) {
    fail('bot 连入服务器', spawned.reason);
    try { bot.quit(); } catch { /* 已断 */ }
    return summary();
  }

  record('connect', Date.now() - connectStart);
  pass('bot 连入服务器', `${HOST}:${PORT} as ${USERNAME}，${latency.connect}ms`);

  // 等区块加载。
  //
  // spawn 事件只表示「实体已生成」，此时周围区块**还没收完**——
  // blockAt 会返回 null。必须等到脚下能读到方块，否则任何
  // 依赖世界的原语（寻路、挖掘）都会误判成「目标不存在」。
  const chunkWaitStart = Date.now();
  const chunkReady = await waitForChunk(bot, 15000);
  record('chunkReady', Date.now() - chunkWaitStart);

  if (!chunkReady) {
    fail('等待区块加载', '15 秒内脚下仍读不到方块');
  } else {
    pass('等待区块加载', `${latency.chunkReady}ms`);
  }

  try {
    // ---- 3. 位置 ----
    const pos = bot.entity?.position;
    if (pos !== undefined && pos !== null) {
      pass('读到自身位置', `(${pos.x.toFixed(1)}, ${pos.y.toFixed(1)}, ${pos.z.toFixed(1)})`);
    } else {
      fail('读到自身位置', 'bot.entity.position 为空');
    }

    // ---- 4. 观察 ----
    const observeStart = Date.now();
    const entities = Object.values(bot.entities ?? {}).filter(
      (e) => e !== bot.entity && e.type === 'player',
    );
    record('observe', Date.now() - observeStart);
    pass('观察其他玩家', `看到 ${entities.length} 个，${latency.observe}ms`);

    // ---- 5. 读方块 ----
    const blockStart = Date.now();
    const feet = bot.entity.position.floored();
    const below = bot.blockAt(feet.offset(0, -1, 0));
    record('readBlock', Date.now() - blockStart);

    if (below !== null && below !== undefined) {
      pass('读到脚下方块', `${below.name}，${latency.readBlock}ms`);
    } else {
      fail('读到脚下方块', 'blockAt 返回空（区块可能未加载）');
    }

    // ---- 6. 移动（真实寻路）----
    const moveStart = Date.now();
    const target = bot.entity.position.offset(2, 0, 2).floored();

    try {
      await Promise.race([
        bot.look(bot.entity.yaw + 0.5, 0, true),
        sleep(2000),
      ]);
      record('look', Date.now() - moveStart);
      pass('转视角', `${latency.look}ms`);
    } catch (err) {
      fail('转视角', String(err));
    }

    // 走一小段（不依赖 pathfinder，直接控制）。
    //
    // **出生点朝向随机，可能正对墙。** 之前固定朝当前方向走一次 300ms：
    // 连续跑几次之后 bot 出生位置被推到贴墙处，300ms 移动 0.000 格，
    // 「位置确实变化」必失败 —— 但移动功能本身没坏。
    //
    // 改成最多换 4 个方向试，任一方向真的动了就算通过。
    const walkStart = Date.now();
    let movedByWalk = 0;

    try {
      for (let attempt = 0; attempt < 4 && movedByWalk <= 0.1; attempt += 1) {
        await bot.look((attempt * Math.PI) / 2, 0, true).catch(() => {});
        const beforeWalk = bot.entity.position.clone();

        bot.setControlState('forward', true);
        bot.setControlState('jump', true);
        await sleep(400);
        bot.setControlState('jump', false);
        bot.setControlState('forward', false);

        movedByWalk = beforeWalk.distanceTo(bot.entity.position);
      }

      record('walk', Date.now() - walkStart);
      pass('前进一小段', `${latency.walk}ms`);
    } catch (err) {
      fail('前进一小段', String(err));
    }

    if (movedByWalk > 0.1) {
      pass('位置确实变化（移动真的生效）', `移动了 ${movedByWalk.toFixed(2)} 格`);
    } else {
      fail('位置确实变化', `四个方向都试过，最多移动 ${movedByWalk.toFixed(3)} 格`);
    }

    // ---- 7. 聊天写出口 ----
    const chatStart = Date.now();
    try {
      bot.chat('wisp e2e ok');
      record('chat', Date.now() - chatStart);
      pass('发送聊天', `${latency.chat}ms（本地投递，不证明服务端收到）`);
    } catch (err) {
      fail('发送聊天', String(err));
    }

    // 等一小会儿看是否有回显
    await sleep(500);

    // ---- 8. 断开 ----
    const quitStart = Date.now();
    bot.quit();
    record('quit', Date.now() - quitStart);
    pass('正常断开', `${latency.quit}ms`);
  } finally {
    try { bot.quit(); } catch { /* 已断 */ }
    await sleep(300);
  }

  await writeReport();
  summary();
}

/** 等 bot 生成。 */
function waitForSpawn(bot, timeoutMs) {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(() => {
      cleanup();
      resolvePromise({ ok: false, reason: `${timeoutMs}ms 内没有 spawn` });
    }, timeoutMs);

    const onSpawn = () => {
      cleanup();
      resolvePromise({ ok: true, reason: '' });
    };

    const onError = (err) => {
      cleanup();
      resolvePromise({ ok: false, reason: `连接错误：${err?.message ?? String(err)}` });
    };

    const onKick = (reason) => {
      cleanup();
      resolvePromise({ ok: false, reason: `被踢出：${reason}` });
    };

    const onEnd = () => {
      cleanup();
      resolvePromise({ ok: false, reason: '连接提前结束' });
    };

    function cleanup() {
      clearTimeout(timer);
      bot.off?.('spawn', onSpawn);
      bot.off?.('error', onError);
      bot.off?.('kicked', onKick);
      bot.off?.('end', onEnd);
    }

    bot.once('spawn', onSpawn);
    bot.once('error', onError);
    bot.once('kicked', onKick);
    bot.once('end', onEnd);
  });
}

/** 等区块加载：脚下能读到非空方块为止。 */
async function waitForChunk(bot, timeoutMs) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const pos = bot.entity?.position;
    if (pos !== undefined && pos !== null) {
      const feet = pos.floored();
      const below = bot.blockAt(feet.offset(0, -1, 0));
      if (below !== null && below !== undefined) return true;
    }
    await sleep(200);
  }

  return false;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 落盘延迟报告（写入 gitignored 的 tmp/，避免污染工作树）。 */
async function writeReport() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = join(REPO_ROOT, 'tmp', 'verification');

  await mkdir(dir, { recursive: true });

  const path = join(dir, `latency-${stamp}.json`);
  const report = {
    generatedAt: new Date().toISOString(),
    server: { host: HOST, port: PORT, version: VERSION, username: USERNAME },
    latencyMs: latency,
    note: '单次实测，非统计值。环境为本地服务端，网络延迟可忽略，因此这些数字主要反映客户端处理开销。',
  };

  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`\n延迟报告：${path}`);
}

function summary() {
  console.log('');
  if (failures > 0) {
    console.error(`实服联调失败：${failures} / ${checks} 项`);
    process.exit(1);
  }
  console.log(`实服联调通过：${checks} 项`);
  // 主动退出：mineflayer 的 keepalive 定时器不会自己清
  process.exit(0);
}

// **顶层必须收口。**
//
// 之前是裸 `await main()`：`main()` 内部（尤其是 finally 的清理）
// 一旦抛错，整个 promise reject，而 Node 对未处理 rejection 的默认
// 退出码可能仍是 0 —— 表现为「FAIL 打印了，但套件判通过」。
//
// run-tests.mjs 只看退出码，所以这条必须堵死。
await main().catch((err) => {
  console.error('联调脚本异常终止：', err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
