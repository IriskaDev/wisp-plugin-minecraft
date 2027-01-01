#!/usr/bin/env node
/**
 * 测试编排（workflows/05-testing-process.md）。
 *
 * 按层（layer）跑测试套件；任一失败即整体失败。
 * 新增测试必须登记到下面的 SUITES 数组，否则永远不会被执行。
 *
 * 分层：
 *   - `offline`：不需要外部 MC 服务器，走并发池（默认 `min(12, max(6, floor(cpus * 0.4)))`）
 *   - `live`：直连 `127.0.0.1:25565`，共享同一个服务器，**必须串行**
 *
 * 调度：离线层按预估耗时降序派活（LPT），权重优先级为
 *   `tmp/.last-suite-durations.json`（上轮实测）> `KNOWN_DURATIONS_MS`（内置实测表）> 5000ms 保守默认。
 *   耗时文件**只用于排序**，不参与 PASS/FAIL 判定、不影响超时上限。
 *
 * 用法：
 *   node scripts/run-tests.mjs                        # 默认 --layer=offline
 *   node scripts/run-tests.mjs --layer=live           # 实服套件（串行）
 *   node scripts/run-tests.mjs --layer=all            # 全部套件（先离线并发，再实服串行）
 *   node scripts/run-tests.mjs --filter=MC1,MC4       # 只跑 id 命中的（逗号分隔，支持子串）
 *   node scripts/run-tests.mjs --concurrency=1        # 离线层退化为串行（定位竞态用）
 *   node scripts/run-tests.mjs --timeout=90000        # 覆盖单套件超时上限（毫秒）
 *   node scripts/run-tests.mjs --list                 # 只列出套件与分层，不执行
 */

import { spawn, spawnSync } from 'node:child_process';
import { cpus } from 'node:os';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// ---- CLI 参数 ----

const LAYERS = ['offline', 'live', 'all'];

/** 离线层单套件超时上限。 */
const DEFAULT_OFFLINE_TIMEOUT_MS = 120_000;

/** 实服层单套件超时上限。实服要连服务器、等区块、等移动，给两倍。 */
const DEFAULT_LIVE_TIMEOUT_MS = 120_000;

/**
 * 离线层默认并发度：`min(12, max(6, floor(cpus * 0.4)))`。
 *
 * **为什么是 0.4 而不是 0.6**：2026-12-04 在本机（20 逻辑核）空载实测
 * `--layer=offline` 的墙钟与失败数：
 *
 *   | 并发 | 墙钟 | 失败套件 |
 *   |---:|---:|---:|
 *   |  6 | 46.0s | 0 |
 *   |  8 | 42.3s | 0 |
 *   | 10 | 42.4s | 偶发 1 |
 *   | 12 | 42.4s | 0 |
 *
 * 8 之后墙钟已进入平台期（提升 <1%），但并发越高，套件内 Worker 的
 * `terminate()` 与 `run-complete` 竞态窗口被撞上的概率越大（见
 * `src/sandbox/script-runner.ts` 的 `worker.on('exit')` 分支）。
 * 既然再往上没有墙钟收益，就取 8 这一档：既拿到全部收益，又避开无谓的抖动暴露。
 *
 * 下限 6 保证小机器不退回到比旧默认（min(6, cpus)）更差的宽度；
 * 上限 12 防止超大核数机器过度并发把毫秒级时序断言压成 flaky。
 * `--concurrency=1` 退化为纯串行，用于定位并发竞态。
 */
function defaultConcurrency() {
  return Math.min(8, Math.max(4, Math.floor(cpus().length * 0.4)));
}

function parseArgs(argv) {
  const opts = {
    layer: 'offline',
    filter: null,
    concurrency: defaultConcurrency(),
    timeout: null,
    list: false,
  };

  for (const raw of argv) {
    if (raw === '--list') {
      opts.list = true;
      continue;
    }
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
      continue;
    }
    if (!raw.startsWith('--')) {
      throw new Error(`未知的位置参数：${raw}（本编排器只认 --key=value 形式）`);
    }

    const eq = raw.indexOf('=');
    if (eq === -1) throw new Error(`参数缺少取值：${raw}（应写成 --key=value）`);

    const key = raw.slice(2, eq);
    const value = raw.slice(eq + 1);

    switch (key) {
      case 'layer': {
        if (!LAYERS.includes(value)) {
          throw new Error(`--layer 只能是 ${LAYERS.join(' | ')}，收到：${value}`);
        }
        opts.layer = value;
        break;
      }
      case 'filter': {
        const ids = value
          .split(',')
          .map((x) => x.trim())
          .filter((x) => x !== '');
        if (ids.length === 0) throw new Error('--filter 至少要给一个 id');
        opts.filter = ids;
        break;
      }
      case 'concurrency': {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1) {
          throw new Error(`--concurrency 必须是 ≥1 的整数，收到：${value}`);
        }
        opts.concurrency = n;
        break;
      }
      case 'timeout': {
        const n = Number(value);
        if (!Number.isFinite(n) || n <= 0) {
          throw new Error(`--timeout 必须是正数（毫秒），收到：${value}`);
        }
        opts.timeout = n;
        break;
      }
      default:
        throw new Error(`未知参数：--${key}`);
    }
  }

  return opts;
}

const HELP = `测试编排（scripts/run-tests.mjs）

  --layer=offline|live|all   跑哪一层，默认 offline
  --filter=A,B               只跑 id 命中（子串匹配，逗号分隔）
  --concurrency=N            离线层并发度，默认 min(12, max(6, floor(cpus*0.4)))
                             本机 ${cpus().length} 核 → ${defaultConcurrency()}；--concurrency=1 退化为串行
  --timeout=MS               单套件超时上限，覆盖默认（离线 60s / 实服 120s）
  --list                     列出套件与分层后退出
  --help                     显示本帮助`;

let OPTS;
try {
  OPTS = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(`参数错误：${err.message}\n`);
  console.error(HELP);
  process.exit(2);
}

if (OPTS.help === true) {
  console.log(HELP);
  process.exit(0);
}

/** 测试套件清单。新增测试必须登记到这里。 */
const SUITES = [
  // ---- 离线层（零外部 MC 服务器）----
  { id: 'B0', layer: 'offline', script: 'scripts/check-boundaries.mjs', title: '边界检查、沙箱加固与插件清单契约' },
  { id: 'MC1', layer: 'offline', script: 'tests/mc-sandbox-isolation.mjs', title: 'Worker JS 沙箱隔离、<20ms 硬中断、纵深防御与 25 个内置行动脚本' },
  { id: 'MC2', layer: 'offline', script: 'tests/mc-sandbox-store.mjs', title: 'BehaviorScriptStore 多实体隔离、校验门禁、版本回滚与连续崩溃自动回滚' },
  { id: 'MC3', layer: 'offline', script: 'tests/mc-primitives-and-reflex.mjs', title: 'Mineflayer 适配、安全原语、毫秒级反射安全底线与叙事状态槽回归' },
  { id: 'MC4', layer: 'offline', script: 'tests/mc-cordis-integration.mjs', title: '同进程 Cordis 插件集成：12 个 mc_* 工具、动态视野、急停、反射抢占与脚本热替换' },
  { id: 'MC5', layer: 'offline', script: 'tests/mc-autonomy-m1b.mjs', title: 'M1-B 自主伴玩闭环：持续 Mode/Task 双槽、McSupervisor 硬护栏、Playbook 与 ActionLog' },
  { id: 'MC6', layer: 'offline', script: 'tests/mc-p0-1-tools-and-gather.mjs', title: 'P0-1 掉落物/背包感知、1.21.1 工具阶梯策略、合成与进食原语、5 个新内置任务与采集升级' },
  { id: 'MC7', layer: 'offline', script: 'tests/mc-username-contract.mjs', title: '用户名规则声明与连接配置合法性收敛：规则提示、标准校验器与协议层边界' },
  { id: 'MC8', layer: 'offline', script: 'tests/mc-p1-hazard-reflex.mjs', title: 'P1 环境致命危险（岩浆/着火、水下溺水、窒息零破坏+落砂窄授权）与苦力怕扇形快撤反射' },
  { id: 'MC9', layer: 'offline', script: 'tests/mc-p0-2-collab-navigation-sleep.mjs', title: 'P0-2 协作递物、坐标导航、受控开关门、Overworld 过夜休眠与 accompany / seek_attention 升级' },
  { id: 'MC10', layer: 'offline', script: 'tests/mc-ysm-self-select.mjs', title: 'YSM 模型目录元数据读取、MC 1.21.1 /trigger 数据包同步与伙伴自主切模（Option A）' },
  { id: 'MC11', layer: 'offline', script: 'tests/mc-doorway-following.mjs', title: '门洞通行、y+1 防爬顶、室内外 LOS/遮蔽跟随与防爬屋顶绕墙' },
  { id: 'MC12', layer: 'offline', script: 'tests/mc-craft-protocol-and-awareness.mjs', title: 'MC 1.21.1 合成协议同步、工作区清理、gained 校验与工具自知/失败汇报' },
  { id: 'MC13', layer: 'offline', script: 'tests/mc-p1a-modes-torches-recovery.mjs', title: 'P1-A 五类持续 Mode、place_torches、引擎战斗/举盾/耕地护栏与可选死亡轻恢复' },
  { id: 'MC14', layer: 'offline', script: 'tests/mc-p1b-chest-furnace.mjs', title: 'P1-B 共享 1.21.1 窗口互斥、箱/木桶存取、熔炉安全烧炼与全量审计叙事' },
  { id: 'MC15', layer: 'offline', script: 'tests/mc-ysm-emote-sync.mjs', title: 'YSM 动作轮盘协议同步、模型感知目录、情境选择与沙箱原版降级' },
  { id: 'MC16', layer: 'offline', script: 'tests/mc-ux-radius-vitals-language.mjs', title: 'UX 专项回归：默认不限活动半径、玩家位置记忆与分段寻路、体征与结果口语化、自然命名及缺粮分级去重提醒' },
  { id: 'MC17', layer: 'offline', script: 'tests/mc-p2-1-goals-combat-readiness.mjs', title: 'P2-1 确定性战斗就绪度、剑盾梯队、主人交战感知、有界自卫协同插队、生存态势评估与静默里程碑' },
  { id: 'MC18', layer: 'offline', script: 'tests/mc-p2-2-hunt-shelter-drops.mjs', title: 'P2-2 受控野生动物狩猎、forage 自给食物链、世界视野附近设施、雪层斜坡拾遗修复与黄昏临时庇护所' },
  { id: 'MC19', layer: 'offline', script: 'tests/mc-llm-player-wiki-and-body.mjs', title: 'LLM 玩家身体升级：只读 MC Wiki 检索、严格封闭庇护所判定、eat_food/残血自吃、多块连挖、task-finished 唤醒与 20s 3-反射断环' },
  { id: 'MC20', layer: 'offline', script: 'tests/mc-cerebellum-adapter.mjs', title: 'Cerebellum Layer 1 方块语义、可通行性与跨版本工具适配器回归' },
  { id: 'MC21', layer: 'offline', script: 'tests/mc-cerebellum-safety.mjs', title: 'Cerebellum Layer 2 安全挖掘评估、脚下 ±0.3 保护、五向防塌陷与可撤销 ProtectedZone' },
  { id: 'MC22', layer: 'offline', script: 'tests/mc-cerebellum-blacklist.mjs', title: 'Cerebellum Layer 5 空间/实体目标黑名单、维度隔离与工具/距离/邻域变更重解' },
  { id: 'MC23', layer: 'offline', script: 'tests/mc-cerebellum-arbiter.mjs', title: 'Cerebellum Layer 3 资源仲裁租约、紧急抢占与 SuspendableSlot 挂起恢复' },
  { id: 'MC24', layer: 'offline', script: 'tests/mc-cerebellum-planner.mjs', title: 'Cerebellum Layer 4 A* 分段寻路、水体登岸、门洞通行、受控搭桥与局部破障规划' },
  { id: 'MC25', layer: 'offline', script: 'tests/mc-cerebellum-executor.mjs', title: 'Cerebellum Layer 4 步进式路径执行器、移动看门狗、实时中断重规划与终态干地校验' },
  { id: 'MC26', layer: 'offline', script: 'tests/mc-cerebellum-water-escape.mjs', title: 'Cerebellum Layer 5 水体脱困状态机、双退出门、ProgressWatchdog 与 ProgressiveUnstuck' },
  { id: 'MC27', layer: 'offline', script: 'tests/mc-cerebellum-runtime-e2e.mjs', title: 'Cerebellum + CharacterRuntime 端到端闭环：冰湖脚下禁挖、庇护所保护区、水下登岸与抢占挂起恢复' },
  { id: 'MC28', layer: 'offline', script: 'tests/mc-wave1-handlock-pacing-blackbox.mjs', title: 'Wave 1 专项回归：#withHandAction 死锁自愈、原语超时/中止与参数容错、mc-world-view 稳定防轮询与 CerebellumBlackbox' },
  { id: 'MC29', layer: 'offline', script: 'tests/mc-wave2-context-raycast.mjs', title: 'Wave 2 Part B 专项回归：mc_say 内容摘要折叠、errorSignature 熔断、观察生命周期元数据与 <0.1ms 纯内存视线 Raycast' },
  { id: 'MC30', layer: 'offline', script: 'tests/mc-wave3-accompany-tree-utility-ledger.mjs', title: 'Wave 3 专项回归：accompany 舒适圈/失联追踪、五档树形+脚手架自顶向下拆收与木屋保护、野外自放回收与熔炉六重硬锁、扇区外扩与缺料退出、WorldLedger 指纹隔离/诚实快照、社交避让礼让与 L4 演武场钩子' },
  { id: 'MC31', layer: 'offline', script: 'tests/mc-world-perception.mjs', title: '独立世界感知模块（WorldPerception v1）：本体微环境、近场 3D 几何、露天/空腔防透视宏观地貌雷达、优先级分桶实体、短期足迹与 WorldLedger 分世界模糊地貌记忆' },
  { id: 'MC32', layer: 'offline', script: 'tests/mc-atomic-routines.mjs', title: '无损背包感知、craft_item 别名、useItemOnBlock 农耕、深水鱼过滤、原子动作/run_sequence 与自组声明式 routine 模式' },
  { id: 'MC33', layer: 'offline', script: 'tests/mc-blueprint-architect.mjs', title: '无模板建筑小脑(max推理)、隔离JS沙箱算图/结构水体围栏体检、近场三分类快照、完整留档、facing/half放置与自建归属持久化' },
  { id: 'MC34', layer: 'offline', script: 'tests/mc-tactical-reflection-v3.mjs', title: '战术反思演化 v3：敌我动作位置感知、7战斗微原语、L3→L0路由与战中重选、预热沙箱与3场景冒烟' },
  { id: 'MC35', layer: 'offline', script: 'tests/mc-vfs-mount.mjs', title: '内核 ctx.vfs 挂载 /minecraft：只读拦截、增量 patch 叠加、wrap/full 改写、reflection 候选版、main 禁改战术与 >32KiB 端到端加载' },
  { id: 'MC36', layer: 'offline', script: 'tests/mc-idle-slot.mjs', title: '空闲小动作插槽（Idle Slot）：默认 null、mc_set_idle 挂载/切换/卸载、严格只读+无害动作沙箱及 0ms 前景/P1 抢占' },
  { id: 'MC37', layer: 'offline', script: 'tests/mc-perception-upgrades.mjs', title: '感知升级与 MC 1.21.1 协议兼容：紧凑地貌轮廓、正前方所见、1.21.1 实体元数据/激怒/白名单、玻璃/开门视线、本体/动态事件与 WorldLedger 回归' },
  { id: 'MC38', layer: 'offline', script: 'tests/mc-vision-rgbd-cv.mjs', title: '双轨 RGB-D 图像视觉与隔离 OpenCV WASM 沙箱：精确景深与3D反投影、4内置模式+自编持久化+安全超时、伴生相机A2适配与按需挂载契约' },
  { id: 'MC39', layer: 'offline', script: 'tests/mc-survival-capabilities.mjs', title: 'MC 1.21.1 全量补全能力：use_item/鞘翅滑翔、decorate_wall/挂墙实体、村民与流浪商人交易、7种功能工作站、书籍/讲台读写、末影箱/潜影盒/陆地坐骑' },
  { id: 'MC_GOAL_EVAL', layer: 'offline', script: 'tests/mc-goal-eval-harness.mjs', title: 'L5 目标驱动实服评测脚手架：双轨场景、v2 插件装配、旁观者裁判、三重熔断与四源取证脱敏' },

  // ---- 实服层（串行直连 127.0.0.1:25565）----
  { id: 'L1', layer: 'live', script: 'scripts/e2e-live-mc.mjs', title: '实服联调（mineflayer 层）：真实 server 连入、区块加载、读方块、移动、聊天、断开' },
  { id: 'L2', layer: 'live', script: 'scripts/e2e-live-primitives.mjs', title: '实服联调（连接与原语层）：McConnection、adaptMineflayerBot、感知排己、寻路、挖掘与双 bot 跟随' },
  { id: 'L3', layer: 'live', script: 'scripts/e2e-live-cordis-plugin.mjs', title: '实服联调（Cordis 插件闭环）：12 个 mc_* 工具、聊天回流、Worker 行为脚本、热替换隔离与 <20ms 急停' },
];

const startedAt = new Date();
console.log(`测试开始 ${startedAt.toISOString()}`);
console.log(`Node ${process.version}`);
console.log(`仓库 ${REPO_ROOT}\n`);

/**
 * 找出「src 比 dist 新」或关键构建产物缺失的情况。
 *
 * 目标是拦住「改了 src/（含内置 .js 脚本）但忘了 npm run build」导致的假绿。
 */
function findStaleDist(repoRoot) {
  const stale = [];
  const srcDir = join(repoRoot, 'src');
  const distDir = join(repoRoot, 'dist');

  let newestSrcTs = 0;
  let newestSrcTsFile = '';

  const walkSrc = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        walkSrc(full);
      } else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) {
        const m = statSync(full).mtimeMs;
        if (m > newestSrcTs) {
          newestSrcTs = m;
          newestSrcTsFile = full;
        }
      }
    }
  };
  walkSrc(srcDir);

  let newestDistJs = 0;
  const walkDist = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        walkDist(full);
      } else if (e.name.endsWith('.js')) {
        const m = statSync(full).mtimeMs;
        if (m > newestDistJs) newestDistJs = m;
      }
    }
  };
  walkDist(distDir);

  // 1. TypeScript 源码与编译产物新鲜度
  if (newestSrcTs > 0 && (newestDistJs === 0 || newestSrcTs > newestDistJs + 1000)) {
    stale.push(
      `src/*.ts 更新于 ${new Date(newestSrcTs).toISOString()}，` +
        `dist/*.js 更新于 ${newestDistJs === 0 ? '(缺失)' : new Date(newestDistJs).toISOString()}` +
        `\n      最新源文件: ${newestSrcTsFile}`,
    );
  }

  // 2. 构建资产 dist/config-schema.json 必须存在且不落后于 src/config-schema.ts
  const schemaSrcPath = join(srcDir, 'config-schema.ts');
  const schemaDistPath = join(distDir, 'config-schema.json');
  try {
    const distSchemaMtime = statSync(schemaDistPath).mtimeMs;
    const srcSchemaMtime = statSync(schemaSrcPath).mtimeMs;
    if (srcSchemaMtime > distSchemaMtime + 1000) {
      stale.push(
        `src/config-schema.ts (${new Date(srcSchemaMtime).toISOString()}) 新于 dist/config-schema.json (${new Date(distSchemaMtime).toISOString()})`,
      );
    }
  } catch {
    stale.push('缺少构建产物 dist/config-schema.json');
  }

  // 3. 内置行为脚本 src/builtin-behaviors/*.js 与 dist/builtin-behaviors/*.js 同步检查
  const srcBehaviorsDir = join(srcDir, 'builtin-behaviors');
  const distBehaviorsDir = join(distDir, 'builtin-behaviors');
  try {
    for (const e of readdirSync(srcBehaviorsDir, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith('.js')) continue;
      const srcPath = join(srcBehaviorsDir, e.name);
      const dstPath = join(distBehaviorsDir, e.name);
      const srcMtime = statSync(srcPath).mtimeMs;
      let dstMtime = 0;
      try {
        dstMtime = statSync(dstPath).mtimeMs;
      } catch {
        stale.push(`缺少构建副本 dist/builtin-behaviors/${e.name}`);
        continue;
      }
      if (srcMtime > dstMtime + 1000) {
        stale.push(`src/builtin-behaviors/${e.name} 新于 dist/builtin-behaviors/${e.name}`);
      }
    }
  } catch {
    // src/builtin-behaviors 缺失交由 B0 检查报错
  }

  return stale;
}

function enforceFreshDist() {
  const stale = findStaleDist(REPO_ROOT);
  if (stale.length === 0) return;

  console.error('\n!! dist 与 src 不同步，拒绝给出测试结论 !!');
  for (const s of stale.slice(0, 10)) console.error(`   ${s}`);
  if (stale.length > 10) console.error(`   ...还有 ${stale.length - 10} 项`);
  console.error('\n先跑: npm run build\n');
  process.exit(1);
}

// ---- 选层 / 过滤 ----
const selected = SUITES.filter((s) => {
  if (OPTS.layer !== 'all' && s.layer !== OPTS.layer) return false;
  if (OPTS.filter !== null && !OPTS.filter.some((f) => s.id.includes(f))) return false;
  return true;
});

if (OPTS.list) {
  console.log(`套件清单（layer=${OPTS.layer}，共 ${selected.length} 个）\n`);
  for (const s of selected) {
    console.log(`  ${s.id.padEnd(8)} ${s.layer.padEnd(8)} ${s.script}`);
    console.log(`  ${''.padEnd(8)} ${s.title}`);
  }
  process.exit(0);
}

if (selected.length === 0) {
  console.error(`没有匹配的套件（--layer=${OPTS.layer}${OPTS.filter === null ? '' : ` --filter=${OPTS.filter.join(',')}`}）`);
  process.exit(2);
}

enforceFreshDist();

/** 单套件超时上限：显式 `--timeout` 优先，否则按层取默认。 */
function timeoutFor(suite) {
  if (OPTS.timeout !== null) return OPTS.timeout;
  return suite.layer === 'live' ? DEFAULT_LIVE_TIMEOUT_MS : DEFAULT_OFFLINE_TIMEOUT_MS;
}

/** 单个流最多留 2MB，避免一个刷屏的套件把内存吃掉。 */
const MAX_STREAM_CHARS = 2 * 1024 * 1024;

/** 强杀子进程及其整棵进程树。 */
function killTree(child) {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // 已经死了
      }
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // 已经死了
    }
  }
}

/** 异步运行单个套件，返回结构化结果（不抛异常）。 */
function runSuite(suite) {
  return new Promise((resolvePromise) => {
    const t0 = Date.now();
    const limitMs = timeoutFor(suite);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const child = spawn(process.execPath, [join(REPO_ROOT, suite.script)], {
      cwd: REPO_ROOT,
      env: { ...process.env, NODE_ENV: 'development' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      if (stdout.length < MAX_STREAM_CHARS) stdout += d;
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < MAX_STREAM_CHARS) stderr += d;
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, limitMs);

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const elapsedMs = Date.now() - t0;
      const exit = timedOut ? 124 : (code ?? 1);

      console.log(`\n--- ${suite.id}     [${suite.layer}]     ${suite.title}`);
      for (const line of `${stdout}${stderr}`.split('\n')) {
        if (line.trim() === '') continue;
        console.log(`    ${line}`);
      }

      if (exit !== 0) {
        try {
          mkdirSync(join(REPO_ROOT, 'tmp'), { recursive: true });
          const header =
            `suite: ${suite.id}\nscript: ${suite.script}\ntitle: ${suite.title}\n` +
            `layer: ${suite.layer}\nexit: ${exit}\nsignal: ${signal ?? 'none'}\n` +
            `elapsedMs: ${elapsedMs}\ntimeoutMs: ${timedOut ? limitMs : 'none'}\n` +
            (timedOut ? `timedOut: true（超过 ${limitMs}ms 被强杀）\n` : '');
          writeFileSync(
            join(REPO_ROOT, 'tmp', `fail-${suite.id}.log`),
            `${header}\n===== stdout =====\n${stdout}\n===== stderr =====\n${stderr}\n`,
            'utf8',
          );
          console.log(`    [失败输出已落盘] tmp/fail-${suite.id}.log`);
        } catch {
          // 落盘失败不影响判定
        }
      }

      const passMatch = /PASS (\d+)/.exec(stdout);
      const passCount = passMatch !== null ? Number(passMatch[1]) : 0;
      const order = SUITES.indexOf(suite);

      console.log(
        `    exit=${exit}  ${elapsedMs}ms${timedOut ? `  [TIMEOUT > ${limitMs}ms]` : ''}`,
      );

      resolvePromise({
        order,
        id: suite.id,
        layer: suite.layer,
        exit,
        pass: passCount,
        elapsedMs,
        timedOut,
        signal: signal ?? null,
        script: suite.script,
        title: suite.title ?? '',
        stdout,
        stderr,
      });
    };

    child.on('error', (err) => {
      stderr += `\n[spawn 失败] ${String(err)}\n`;
      finish(1, null);
    });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

/**
 * 预估耗时（毫秒），仅用于 LPT 调度排序，避免最重套件落到并发尾部。
 *
 * 数值来源：本机（Windows / 20 核）实测单套件耗时（Wave 3 收口含 `B0` + `MC1`–`MC30` 共 31 项，墙钟约 48s），
 *
 * **改动过耗时的套件必须同步刷新这里**：MC12 37.5s→17.6s、MC14 33.5s→13.6s
 * 是因为治理了 mineflayer 20s 计时器空转；MC5 42.3s→33.9s 是因为修了空等并注入可控时钟；
 * MC17 33.7s→48.8s、MC18 21.5s→35.9s 为合入 `!32` 新增 P2-1/P2-2 回归用例后的实测。
 * 权重留着旧值不会让判定出错（它只影响派发顺序），但会让「LPT 是否生效」的核对失真。
 *
 * 必须覆盖**全部**离线套件 —— 漏登记的套件会退到 DEFAULT_ESTIMATE_MS，
 * 从而被排到队尾，正是墙钟被拖长的根因。
 */
const KNOWN_DURATIONS_MS = {
  B0: 603,
  MC1: 11_803,
  MC2: 464,
  MC3: 6_489,
  MC4: 3_507,
  MC5: 33_855,
  MC6: 4_859,
  MC7: 251,
  MC8: 5_911,
  MC9: 21_983,
  MC10: 1_049,
  MC11: 7_136,
  MC12: 17_636,
  MC13: 9_351,
  MC14: 13_550,
  MC15: 5_674,
  MC16: 6_077,
  MC17: 59_000,
  MC18: 67_000,
  MC19: 15_886,
  MC20: 377,
  MC21: 110,
  MC22: 130,
  MC23: 170,
  MC24: 383,
  MC25: 9_575,
  MC26: 3_842,
  MC27: 51_000,
  MC28: 18_400,
  MC29: 7_500,
  MC30: 15_500,
  MC31: 66_000,
  MC32: 50_000,
  MC_GOAL_EVAL: 1_777,
};

/** 两张耗时表都没覆盖到的套件用的保守默认值（取中位数附近，避免被当成最轻的排到队尾）。 */
const DEFAULT_ESTIMATE_MS = 5_000;

/**
 * 上一轮实测耗时（`{ "<id>": <elapsedMs> }`）。
 *
 * 落在 `tmp/` 下，已被 `.gitignore` 的 `tmp/` 规则忽略；
 * **只用于调度排序**，不参与 PASS/FAIL 判定，也不影响超时上限。
 */
const DURATIONS_FILE = join(REPO_ROOT, 'tmp', '.last-suite-durations.json');

let durationTable = null;
let durationSource = '未加载';

function isValidDuration(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

/**
 * 读取上一轮实测耗时，与内置表合并成最终的排序权重。
 *
 * 优先级（逐个套件）：`.last-suite-durations.json` → `KNOWN_DURATIONS_MS` → `DEFAULT_ESTIMATE_MS`。
 *
 * 容错规则：
 *   - 文件缺失 / JSON 损坏 / 顶层不是对象 / 含 SUITES 里不存在的 id（说明套件清单已变更，
 *     旧数据不可信）→ **整份忽略**，全部回退内置表；
 *   - 文件缺少某个套件（如上一轮用了 `--filter` 只跑了一部分）→ 该套件单独回退内置表；
 *   - 任何异常都不抛出，只打印一行告警 —— 调度权重不准最多让墙钟变长，绝不能让本轮测试失败。
 */
function loadDurationTable(suites) {
  const knownIds = new Set(SUITES.map((s) => s.id));
  let fromFile = null;

  try {
    const raw = readFileSync(DURATIONS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const unknown = Object.keys(parsed).filter((k) => !knownIds.has(k));
      if (unknown.length > 0) {
        console.log(
          `[耗时记忆] 忽略 ${DURATIONS_FILE}：含未知套件 id（${unknown.slice(0, 5).join(', ')}${unknown.length > 5 ? '…' : ''}），回退内置表`,
        );
      } else {
        fromFile = parsed;
      }
    } else {
      console.log(`[耗时记忆] 忽略 ${DURATIONS_FILE}：顶层不是对象，回退内置表`);
    }
  } catch (err) {
    const reason = err.code === 'ENOENT' ? '文件不存在' : String(err.message ?? err);
    console.log(`[耗时记忆] 未读到 ${DURATIONS_FILE}（${reason}），回退内置表`);
  }

  const table = new Map();
  let hits = 0;
  for (const suite of suites) {
    const measured = fromFile === null ? undefined : fromFile[suite.id];
    if (isValidDuration(measured)) {
      table.set(suite.id, measured);
      hits += 1;
    } else if (isValidDuration(KNOWN_DURATIONS_MS[suite.id])) {
      table.set(suite.id, KNOWN_DURATIONS_MS[suite.id]);
    } else {
      table.set(suite.id, DEFAULT_ESTIMATE_MS);
    }
  }

  durationTable = table;
  durationSource = fromFile === null ? '内置实测表' : `上轮实测（命中 ${hits}/${suites.length}）`;
}

function estimateMs(suite) {
  if (durationTable === null) loadDurationTable(SUITES);
  return durationTable.get(suite.id) ?? DEFAULT_ESTIMATE_MS;
}

/** 派发顺序：预估耗时**降序**（LPT），同权重保持 SUITES 原顺序（Array#sort 稳定）。 */
function sortedForDispatch(suites) {
  return suites
    .map((suite, index) => ({ suite, index }))
    .sort((a, b) => estimateMs(b.suite) - estimateMs(a.suite));
}

/** 并发池（LPT 派发，按原顺序回填结果）。 */
async function runPool(suites, concurrency, runner) {
  const results = new Array(suites.length);
  const indexed = sortedForDispatch(suites);

  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const slot = cursor;
      cursor += 1;
      if (slot >= indexed.length) return;
      const { suite, index } = indexed[slot];
      results[index] = await runner(suite);
    }
  };

  const width = Math.max(1, Math.min(concurrency, suites.length));
  await Promise.all(Array.from({ length: width }, worker));
  return results;
}

/**
 * 把本轮各离线套件的实测耗时写回 `tmp/.last-suite-durations.json`，供下一轮排序使用。
 *
 * 只记录 offline 层（实服层恒为串行，耗时不影响调度）。
 * 写盘失败只告警 —— 不能因为记不下耗时就让整轮测试失败。
 */
function persistDurations(results) {
  const table = {};
  for (const r of results) {
    if (r.layer !== 'offline') continue;
    if (isValidDuration(r.elapsedMs)) table[r.id] = r.elapsedMs;
  }
  if (Object.keys(table).length === 0) return;

  try {
    mkdirSync(dirname(DURATIONS_FILE), { recursive: true });
    writeFileSync(DURATIONS_FILE, `${JSON.stringify(table, null, 2)}\n`, 'utf8');
    console.log(`[耗时记忆] 已写入 ${DURATIONS_FILE}（${Object.keys(table).length} 个套件实测耗时，供下一轮 LPT 排序）`);
  } catch (err) {
    console.warn(`[耗时记忆] 写入 ${DURATIONS_FILE} 失败，本轮调度权重不更新：${String(err.message ?? err)}`);
  }
}


// ---- 执行 ----
const wallStart = Date.now();

const offlineSuites = selected.filter((s) => s.layer === 'offline');
const liveSuites = selected.filter((s) => s.layer === 'live');

console.log(`层：${OPTS.layer}    套件：${selected.length} 个`);
if (offlineSuites.length > 0) {
  console.log(`离线 ${offlineSuites.length} 个，并发 ${Math.min(OPTS.concurrency, offlineSuites.length)}（--concurrency=${OPTS.concurrency}）`);
  // 先加载耗时表，把「权重来源」和「实际派发顺序」打出来，便于核对 LPT 是否真的按降序派活。
  loadDurationTable(offlineSuites);
  const dispatchOrder = sortedForDispatch(offlineSuites).map(
    (x) => `${x.suite.id}(${(estimateMs(x.suite) / 1000).toFixed(1)}s)`,
  );
  console.log(`调度：LPT 降序，权重来源 ${durationSource}`);
  console.log(`派发顺序：${dispatchOrder.join(' → ')}`);
}
if (liveSuites.length > 0) {
  console.log(`实服 ${liveSuites.length} 个，串行`);
}
console.log('');

const results = [];
if (offlineSuites.length > 0) {
  results.push(...(await runPool(offlineSuites, OPTS.concurrency, runSuite)));
}
if (liveSuites.length > 0) {
  results.push(...(await runPool(liveSuites, 1, runSuite)));
}

/** 本轮各离线套件的实测耗时 → 下一轮 LPT 权重。只在离线层跑过时才写。 */
if (offlineSuites.length > 0) persistDurations(results);

// ---- 汇总 ----
const wallMs = Date.now() - wallStart;
results.sort((a, b) => a.order - b.order);

console.log('\n' + '='.repeat(70));
const failed = results.filter((r) => r.exit !== 0);
const timedOutCount = results.filter((r) => r.timedOut).length;

console.log(`汇总：${results.length} 个套件，失败 ${failed.length} 个`);
for (const r of results) {
  const status = r.exit === 0 ? 'PASS' : 'FAIL';
  const mark = r.timedOut ? '  [TIMEOUT]' : '';
  console.log(`  ${r.id.padEnd(8)} ${r.layer.padEnd(8)} exit=${r.exit}  ${status}  ${r.elapsedMs}ms${mark}`);
}

if (failed.length > 0) {
  console.log('');
  console.log('-'.repeat(70));
  console.log('失败详情：');
  for (const r of failed) {
    console.log('');
    console.log(`  [${r.id}] ${r.title ?? ''}`);
    console.log(`  脚本：${r.script}`);
    if (r.timedOut) console.log('  原因：执行超时被强杀');
    if (r.signal !== null && r.signal !== undefined) console.log(`  信号：${r.signal}`);
    const tail = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim().split(/\r?\n/).slice(-25);
    if (tail.length > 0 && tail.join('').trim() !== '') {
      console.log('  输出尾部：');
      for (const line of tail) console.log(`    ${line}`);
    }
  }
  console.log('-'.repeat(70));
}

const sumMs = results.reduce((acc, r) => acc + r.elapsedMs, 0);
console.log('-'.repeat(70));
console.log(`累计耗时（串行等价）：${(sumMs / 1000).toFixed(1)}s`);
console.log(`墙钟总耗时：${(wallMs / 1000).toFixed(1)}s`);
if (timedOutCount > 0) console.log(`超时被强杀：${timedOutCount} 个`);

console.log('='.repeat(70));
if (failed.length > 0) {
  console.log(`结论：失败 ${failed.length} 个套件`);
  process.exit(1);
}
console.log('结论：全部通过');
