#!/usr/bin/env node
/**
 * YSM custom 模型目录与 MC 1.21.1 `/trigger` 数据包同步生成器。
 *
 * 用法：
 *   node scripts/sync-ysm-datapack.mjs --custom-dir=<dir> --datapack-dir=<dir>
 *     [--catalog-out=<file>] [--objective=wisp_ysm_pick] [--reset-id=999]
 *     [--emote-objective=wisp_ysm_emote] [--emote-stop-id=999]
 *     [--emote-meta=<file>] [--default-model-dir=<dir>] [--no-emotes] [--dry-run]
 */

import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const HELP = `YSM 目录清单与 MC 1.21.1 数据包同步工具 (scripts/sync-ysm-datapack.mjs)

参数：
  --custom-dir=<dir>        YSM custom/ 模型目录（必填）
  --datapack-dir=<dir>      MC 1.21.1 数据包输出目录（必填）
  --catalog-out=<file>      目录清单 JSON 输出路径（默认 <custom-dir>/wisp-ysm-catalog.json）
  --objective=<name>        模型计分板 trigger 目标名（默认 wisp_ysm_pick，1..16 位 [A-Za-z0-9_.-]）
  --reset-id=<int|none>     恢复默认模型的保留 triggerId（默认 999，none 表示不生成重置槽位）
  --emote-objective=<name>  动作轮盘计分板 trigger 目标名（默认 wisp_ysm_emote，与 --objective 不同）
  --emote-stop-id=<int|none> 停止当前额外动画的保留 triggerId（默认 999，none 表示不生成 stop 槽位）
  --emote-meta=<file>       可选 JSON 动作标签覆盖文件（为加密 .ysm 提供真实标签/别名/时长）
  --default-model-dir=<dir> 可选未加密 default 模型目录（提取默认模型轮盘动作）
  --no-emotes               仅同步模型列表，不生成动作轮盘 trigger
  --dry-run                 仅扫描并预览，不写入任何文件
  --help                    显示本帮助`;

function parseArgs(argv) {
  const opts = {
    customDir: null,
    datapackDir: null,
    catalogOut: null,
    objective: 'wisp_ysm_pick',
    resetId: 999,
    emoteObjective: null,
    emoteStopId: 999,
    emoteMeta: null,
    defaultModelDir: null,
    noEmotes: false,
    dryRun: false,
    help: false,
  };

  for (const raw of argv) {
    if (raw === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    if (raw === '--no-emotes') {
      opts.noEmotes = true;
      continue;
    }
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
      continue;
    }
    if (!raw.startsWith('--')) {
      throw new Error(`未知参数：${raw}`);
    }
    const eq = raw.indexOf('=');
    if (eq === -1) {
      throw new Error(`参数缺少等号赋值：${raw}`);
    }
    const key = raw.slice(2, eq);
    const val = raw.slice(eq + 1);
    switch (key) {
      case 'custom-dir':
        opts.customDir = val;
        break;
      case 'datapack-dir':
        opts.datapackDir = val;
        break;
      case 'catalog-out':
        opts.catalogOut = val;
        break;
      case 'objective':
        opts.objective = val;
        break;
      case 'reset-id':
        if (val === 'none' || val === 'null') {
          opts.resetId = null;
        } else {
          const n = Number(val);
          if (!Number.isSafeInteger(n) || n < 1 || n > 2_147_483_647) {
            throw new Error(`--reset-id 必须是正整数（1..2147483647）或 none，收到：${val}`);
          }
          opts.resetId = n;
        }
        break;
      case 'emote-objective':
        opts.emoteObjective = val;
        break;
      case 'emote-stop-id':
        if (val === 'none' || val === 'null') {
          opts.emoteStopId = null;
        } else {
          const n = Number(val);
          if (!Number.isSafeInteger(n) || n < 1 || n > 2_147_483_647) {
            throw new Error(`--emote-stop-id 必须是正整数（1..2147483647）或 none，收到：${val}`);
          }
          opts.emoteStopId = n;
        }
        break;
      case 'emote-meta':
        opts.emoteMeta = val;
        break;
      case 'default-model-dir':
        opts.defaultModelDir = val;
        break;
      default:
        throw new Error(`未知参数：--${key}`);
    }
  }

  return opts;
}

async function loadCatalogModule() {
  const modPath = join(REPO_ROOT, 'dist', 'appearance', 'ysm-catalog.js');
  try {
    return await import(pathToFileURL(modPath).href);
  } catch (err) {
    throw new Error(
      `无法加载 ${modPath}，请先在仓库根目录执行 npm run build（${err instanceof Error ? err.message : String(err)}）`,
    );
  }
}

async function assertWritableRegularFileTarget(targetPath, label) {
  let st = null;
  try {
    st = await lstat(targetPath);
  } catch (err) {
    if ((err && err.code) === 'ENOENT') return false;
    throw err;
  }
  if (st.isDirectory()) {
    throw new Error(`${label} 不能指向已存在的目录：${targetPath}`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`${label} 不允许指向符号链接：${targetPath}`);
  }
  if (!st.isFile()) {
    throw new Error(`${label} 不是常规文件：${targetPath}`);
  }
  return true;
}

async function writeFileAtomic(targetPath, content) {
  const parent = dirname(targetPath);
  await mkdir(parent, { recursive: true });
  const tmpPath = join(
    parent,
    `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  try {
    await writeFile(tmpPath, content, 'utf8');
    await rename(tmpPath, targetPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`参数错误：${err instanceof Error ? err.message : String(err)}\n`);
    console.error(HELP);
    process.exit(2);
  }

  if (opts.help) {
    console.log(HELP);
    process.exit(0);
  }

  if (!opts.customDir || opts.customDir.trim() === '') {
    console.error('缺少必填参数 --custom-dir=<dir>\n');
    console.error(HELP);
    process.exit(2);
  }
  if (!opts.datapackDir || opts.datapackDir.trim() === '') {
    console.error('缺少必填参数 --datapack-dir=<dir>\n');
    console.error(HELP);
    process.exit(2);
  }

  const {
    YSM_CATALOG_FILE_NAME,
    YSM_DEFAULT_EMOTE_OBJECTIVE,
    YSM_MAX_CATALOG_BYTES,
    YSM_OBJECTIVE_RE,
    loadYsmCatalog,
    loadYsmEmoteMetaFile,
    scanYsmCustomDirAndBuildCatalog,
    buildYsmDatapackFiles,
  } = await loadCatalogModule();

  if (!YSM_OBJECTIVE_RE.test(opts.objective)) {
    throw new Error(`--objective 非法（须匹配 ${String(YSM_OBJECTIVE_RE)}）：${opts.objective}`);
  }
  if (opts.emoteObjective !== null) {
    if (!YSM_OBJECTIVE_RE.test(opts.emoteObjective)) {
      throw new Error(
        `--emote-objective 非法（须匹配 ${String(YSM_OBJECTIVE_RE)}）：${opts.emoteObjective}`,
      );
    }
    if (opts.emoteObjective === opts.objective) {
      throw new Error('--emote-objective 不得与 --objective 相同');
    }
  } else if (!opts.noEmotes && opts.objective === YSM_DEFAULT_EMOTE_OBJECTIVE) {
    throw new Error(
      `--objective=${opts.objective} 与默认 --emote-objective 冲突，请同时指定不同的 --emote-objective 或传入 --no-emotes`,
    );
  }

  const customDir = resolve(opts.customDir);
  const datapackDir = resolve(opts.datapackDir);
  const catalogOut = opts.catalogOut
    ? resolve(opts.catalogOut)
    : join(customDir, YSM_CATALOG_FILE_NAME);

  let emoteMeta = null;
  if (opts.emoteMeta !== null && opts.emoteMeta.trim() !== '') {
    emoteMeta = await loadYsmEmoteMetaFile(resolve(opts.emoteMeta));
  }
  const defaultModelDir =
    opts.defaultModelDir !== null && opts.defaultModelDir.trim() !== ''
      ? resolve(opts.defaultModelDir)
      : null;

  const existed = await assertWritableRegularFileTarget(catalogOut, '--catalog-out');
  let existingCatalog = null;
  if (existed) {
    const prev = await loadYsmCatalog(catalogOut);
    if (prev.ok) {
      existingCatalog = prev.catalog;
    } else {
      console.warn(
        `[sync-ysm-datapack] 警告：既有清单 ${catalogOut} 校验未通过（${prev.reason}: ${prev.detail}），将重新分配 triggerId`,
      );
    }
  }

  const { catalog, skipped } = await scanYsmCustomDirAndBuildCatalog(customDir, {
    objective: opts.objective,
    resetTriggerId: opts.resetId,
    existingCatalog,
    emoteObjective: opts.emoteObjective ?? undefined,
    emoteStopTriggerId: opts.emoteStopId,
    emoteMeta,
    defaultModelDir,
    emotesMode: opts.noEmotes ? 'none' : 'auto',
  });

  const datapackFiles = buildYsmDatapackFiles(catalog);
  const catalogJson = `${JSON.stringify(catalog, null, 2)}\n`;
  const catalogBytes = Buffer.byteLength(catalogJson, 'utf8');
  if (catalogBytes > YSM_MAX_CATALOG_BYTES) {
    throw new Error(
      `生成的目录清单体积 ${catalogBytes} 字节超过运行时上限 ${YSM_MAX_CATALOG_BYTES} 字节，请精简模型或动作别名/描述后重试`,
    );
  }

  if (!opts.dryRun) {
    await writeFileAtomic(catalogOut, catalogJson);

    for (const [relPath, content] of Object.entries(datapackFiles)) {
      const targetFile = resolve(datapackDir, ...relPath.split('/'));
      await writeFileAtomic(targetFile, content);
    }
  }

  console.log(`=== WISP YSM 目录与数据包同步${opts.dryRun ? '（仅预览 --dry-run）' : ''} ===`);
  console.log(`custom 目录 : ${customDir}`);
  console.log(`目录清单    : ${catalogOut}`);
  console.log(`数据包目录  : ${datapackDir}`);
  console.log(`trigger 目标: ${catalog.objective}（resetTriggerId=${catalog.resetTriggerId ?? 'none'}）`);
  console.log(`已纳管模型  : ${catalog.models.length} 个`);
  for (const m of catalog.models) {
    const modelEmotes = m.emotes ?? [];
    const labeledCount = modelEmotes.filter((e) => e.labeled).length;
    const emoteSummary =
      m.hasExtraAnimations === undefined
        ? ''
        : m.hasExtraAnimations
          ? ` | extra=${modelEmotes.length}(labeled=${labeledCount})`
          : ' | extra=0';
    console.log(`  [${String(m.triggerId).padStart(3, ' ')}] ${m.modelId} -> ${m.name}${emoteSummary}`);
  }
  if (catalog.emoteObjective !== undefined) {
    const masterEmotes = catalog.emotes ?? [];
    console.log(
      `动作轮盘目标: ${catalog.emoteObjective}（stopTriggerId=${catalog.emoteStopTriggerId ?? 'none'}，可触发槽位=${masterEmotes.length}）`,
    );
    for (const e of masterEmotes) {
      const tagNote = e.labeled ? e.label : `${e.label} [unlabeled]`;
      console.log(`  [${String(e.triggerId).padStart(3, ' ')}] ${e.animId} -> ${tagNote}`);
    }
  }
  if (skipped.length > 0) {
    console.log(`已跳过文件  : ${skipped.length} 个`);
    for (const s of skipped) {
      console.log(`  - ${s.fileName} (${s.reason})`);
    }
  }
  if (!opts.dryRun) {
    console.log('\n请在运行中的 MC 服务端控制台依次执行以下指令使其生效：');
    console.log('  ysm model reload');
    console.log('  reload');
  }
}

main().catch((err) => {
  console.error(`执行失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
