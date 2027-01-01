#!/usr/bin/env node
/**
 * 单包 Cordis 插件边界与安全契约检查（`@wisp/plugin-minecraft`）。
 *
 * 检查项：
 *   1. `src/` 零旧契约/旧 SDK 残留（`wisp-plugin/2`、`wisp-hsm/2`、`@wisp/plugin-sdk`、`wisp-plugin-sdk`、`CONTRACT_SOURCE`）
 *   2. `src/primitives/` 零 `as never` 强转（守住真实 Mineflayer API 类型约束）
 *   3. `src/` 零内核内部直引（`../wisp/src/`、`../../wisp/src/`、`wisp-kernel`），仅允许白名单依赖（Cordis / `@wisp/plugin-api` / `@wisp/play-api` / `node:*` / 声明的 `dependencies`）
 *   4. `src/sandbox/` 纵深隔离加固（`worker_threads` + `vm.createContext` + `codeGeneration: { strings: false, wasm: false }`，且零 `eval(` / `new Function(` 绕过）
 *   5. `package.json` 插件清单契约与构建后 `dist/config-schema.json` 存在性校验
 *   6. `src/builtin-behaviors/` 全部 37 个内置行为脚本存在且通过静态安全校验（无 `require(` / `process.` / `eval(`）
 *
 * 用法：node scripts/check-boundaries.mjs
 */

import { access, readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = join(REPO_ROOT, 'src');
const DIST_DIR = join(REPO_ROOT, 'dist');

const LEGACY_PATTERNS = [
  'wisp-plugin/2',
  'wisp-hsm/2',
  '@wisp/plugin-sdk',
  'wisp-plugin-sdk',
  'CONTRACT_SOURCE',
];

const REQUIRED_PEER_DEPS = [
  '@deepseek-ai/cordis',
  '@wisp/plugin-api',
  '@wisp/play-api',
];

const REQUIRED_BUILTIN_BEHAVIORS = [
  'follow_player.js',
  'approach_player.js',
  'mine_visible_block.js',
  'look_around.js',
  'accompany.js',
  'gather.js',
  'guard.js',
  'forage.js',
  'scout.js',
  'place_utility.js',
  'equip_item.js',
  'craft_item.js',
  'ensure_tools.js',
  'collect_drops.js',
  'goto_position.js',
  'drop_to_player.js',
  'sleep_in_bed.js',
  'place_torches.js',
  'store_or_fetch_chest.js',
  'smelt_item.js',
  'eat_food.js',
  'build_temp_shelter.js',
  'place_blocks.js',
  'dig_blocks.js',
  'interact_block.js',
  'use_item_on_block.js',
  'interact_entity.js',
  'hunt_animal.js',
  'fight_hostile.js',
  'harvest_crops.js',
  'move_direction.js',
  'run_sequence.js',
  'build_blueprint.js',
  'ride_vehicle.js',
  'fish.js',
  'snuggle_player.js',
  'use_anvil.js',
  'use_item.js',
  'decorate_wall.js',
  'trade_villager.js',
  'use_workstation.js',
  'write_book.js',
];

let failures = 0;
let checks = 0;

function pass(name, detail = '') {
  checks += 1;
  console.log(`PASS  ${name}${detail === '' ? '' : ` — ${detail}`}`);
}

function fail(name, detail) {
  checks += 1;
  failures += 1;
  console.log(`FAIL  ${name} — ${detail}`);
}

/** 递归收集指定扩展名文件（按相对路径排序）。 */
async function collectFiles(dir, extensions, base = dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const out = [];
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === 'dist') continue;
      out.push(...(await collectFiles(full, extensions, base)));
    } else if (extensions.some((ext) => e.name.endsWith(ext))) {
      out.push({ path: full, rel: full.slice(base.length + 1).replace(/\\/g, '/') });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function blankChar(ch) {
  return ch === '\n' || ch === '\r' ? ch : ' ';
}

/**
 * 轻量词法扫描：产出等长的 `commentStripped`（去注释，保留字面量）与 `masked`（去注释与字面量内容，
 * 保留模板 `${...}` 内表达式与全部换行符偏移）。
 */
function scanSource(source) {
  const len = source.length;
  const stripped = new Array(len);
  const masked = new Array(len);
  const templateBraceDepths = [];
  let depth = 0;

  const scanTemplateBody = (startIdx) => {
    let i = startIdx;
    while (i < len) {
      const c = source[i];
      if (c === '\\') {
        stripped[i] = c;
        masked[i] = ' ';
        i += 1;
        if (i < len) {
          stripped[i] = source[i];
          masked[i] = blankChar(source[i]);
          i += 1;
        }
        continue;
      }
      if (c === '`') {
        stripped[i] = '`';
        masked[i] = '`';
        i += 1;
        return i;
      }
      if (c === '$' && i + 1 < len && source[i + 1] === '{') {
        stripped[i] = '$';
        masked[i] = '$';
        i += 1;
        stripped[i] = '{';
        masked[i] = '{';
        i += 1;
        templateBraceDepths.push(depth);
        depth += 1;
        return i;
      }
      stripped[i] = c;
      masked[i] = blankChar(c);
      i += 1;
    }
    return i;
  };

  let i = 0;
  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    // 单行注释
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') {
        const b = blankChar(source[i]);
        stripped[i] = b;
        masked[i] = b;
        i += 1;
      }
      continue;
    }

    // 多行注释
    if (ch === '/' && next === '*') {
      stripped[i] = ' ';
      masked[i] = ' ';
      i += 1;
      if (i < len) {
        stripped[i] = ' ';
        masked[i] = ' ';
        i += 1;
      }
      while (i < len) {
        const c = source[i];
        const n = i + 1 < len ? source[i + 1] : '';
        stripped[i] = blankChar(c);
        masked[i] = blankChar(c);
        i += 1;
        if (c === '*' && n === '/') {
          stripped[i] = ' ';
          masked[i] = ' ';
          i += 1;
          break;
        }
      }
      continue;
    }

    // 单引号 / 双引号字符串
    if (ch === "'" || ch === '"') {
      const quote = ch;
      stripped[i] = ch;
      masked[i] = ch;
      i += 1;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          stripped[i] = c;
          masked[i] = ' ';
          i += 1;
          if (i < len) {
            stripped[i] = source[i];
            masked[i] = blankChar(source[i]);
            i += 1;
          }
          continue;
        }
        if (c === quote) {
          stripped[i] = c;
          masked[i] = c;
          i += 1;
          break;
        }
        stripped[i] = c;
        masked[i] = blankChar(c);
        i += 1;
      }
      continue;
    }

    // 模板字符串
    if (ch === '`') {
      stripped[i] = '`';
      masked[i] = '`';
      i += 1;
      i = scanTemplateBody(i);
      continue;
    }

    // 模板 `${...}` 结束
    if (
      ch === '}' &&
      templateBraceDepths.length > 0 &&
      templateBraceDepths[templateBraceDepths.length - 1] === depth - 1
    ) {
      depth -= 1;
      templateBraceDepths.pop();
      stripped[i] = '}';
      masked[i] = '}';
      i += 1;
      i = scanTemplateBody(i);
      continue;
    }

    if (ch === '{') depth += 1;
    else if (ch === '}') depth = Math.max(0, depth - 1);

    stripped[i] = ch;
    masked[i] = ch;
    i += 1;
  }

  return {
    commentStripped: stripped.join(''),
    masked: masked.join(''),
  };
}

function offsetToLine(source, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

/**
 * 提取可执行代码中的所有模块说明符：
 *   - `import ... from 'x'` / `export ... from 'x'`
 *   - `import 'x'`
 *   - `import('x')` / `require('x')` / `createRequire(...)('x')`
 *
 * 利用等长 `masked` 定位语法骨架，再从 `commentStripped` 读取真实字面量，避免误报文档/报错字符串。
 */
function extractModuleSpecifiers(source) {
  const { commentStripped, masked } = scanSource(source);
  const specs = [];

  const readLiteralAt = (quoteIdx) => {
    const quote = commentStripped[quoteIdx];
    if (quote !== "'" && quote !== '"') return null;
    let end = quoteIdx + 1;
    while (end < commentStripped.length) {
      const c = commentStripped[end];
      if (c === '\\') {
        end += 2;
        continue;
      }
      if (c === quote) {
        return commentStripped.slice(quoteIdx + 1, end);
      }
      end += 1;
    }
    return null;
  };

  const patterns = [
    // import/export ... from '...'
    /\b(?:import|export)\b[^;{}]*?(?:\{[\s\S]*?\})?\s*\bfrom\s*(['"])/g,
    // 裸 import '...'
    /(?:^|[;\n])\s*import\s*(['"])/g,
    // 动态 import('...') / require('...')
    /\b(?:import|require)\s*\(\s*(['"])/g,
    // createRequire(...)('...')
    /\bcreateRequire\s*\([^)]*\)\s*\(\s*(['"])/g,
  ];

  const seen = new Set();
  for (const re of patterns) {
    let m;
    while ((m = re.exec(masked)) !== null) {
      const quoteIdx = m.index + m[0].length - 1;
      if (seen.has(quoteIdx)) continue;
      seen.add(quoteIdx);
      const spec = readLiteralAt(quoteIdx);
      if (spec !== null) {
        specs.push({ spec, line: offsetToLine(source, quoteIdx) });
      }
    }
  }

  return specs;
}

/** 提取裸包名（支持 scoped `@scope/pkg` 与普通 `pkg`）。 */
function barePackageName(spec) {
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec;
  }
  const slash = spec.indexOf('/');
  return slash === -1 ? spec : spec.slice(0, slash);
}

async function main() {
  console.log('=== 边界检查（@wisp/plugin-minecraft 单包模式） ===\n');

  const pkgPath = join(REPO_ROOT, 'package.json');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  const allSrcFiles = await collectFiles(SRC_DIR, ['.ts', '.js']);
  const tsSrcFiles = allSrcFiles.filter((f) => f.rel.endsWith('.ts'));

  if (tsSrcFiles.length === 0) {
    fail('src/ 存在 TypeScript 源码', `${SRC_DIR} 下未找到 .ts 文件`);
    process.exit(1);
  }

  // ---- 检查 1：src/ 零旧契约 / 旧 SDK 残留 ----
  {
    const hits = [];
    for (const f of allSrcFiles) {
      const content = await readFile(f.path, 'utf8');
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        for (const token of LEGACY_PATTERNS) {
          if (lines[i].includes(token)) {
            hits.push(`src/${f.rel}:${i + 1} (${token})`);
          }
        }
      }
    }

    if (hits.length === 0) {
      pass('src/ 零旧协议与旧 SDK 残留', `扫描 ${allSrcFiles.length} 个文件`);
    } else {
      fail('src/ 零旧协议与旧 SDK 残留', `发现 ${hits.length} 处：${hits.slice(0, 8).join('; ')}`);
    }
  }

  // ---- 检查 2：src/primitives/ 与 src/cerebellum/ 零 `as never` 强转 ----
  {
    const scanDirs = [
      { dir: join(SRC_DIR, 'primitives'), prefix: 'src/primitives/' },
      { dir: join(SRC_DIR, 'cerebellum'), prefix: 'src/cerebellum/' },
    ];
    let scannedCount = 0;
    const missingDirs = [];
    const hits = [];
    for (const target of scanDirs) {
      const files = await collectFiles(target.dir, ['.ts']);
      if (files.length === 0) {
        missingDirs.push(target.dir);
        continue;
      }
      scannedCount += files.length;
      for (const f of files) {
        const content = await readFile(f.path, 'utf8');
        const { masked } = scanSource(content);
        const re = /\bas\s+never\b/g;
        let m;
        while ((m = re.exec(masked)) !== null) {
          hits.push(`${target.prefix}${f.rel}:${offsetToLine(content, m.index)}`);
        }
      }
    }

    if (missingDirs.length > 0) {
      fail('src/primitives/ 与 src/cerebellum/ 零 `as never` 强转', `未找到 .ts 文件：${missingDirs.join('; ')}`);
    } else if (hits.length === 0) {
      pass('src/primitives/ 与 src/cerebellum/ 零 `as never` 强转', `扫描 ${scannedCount} 个文件`);
    } else {
      fail('src/primitives/ 与 src/cerebellum/ 零 `as never` 强转', `发现 ${hits.length} 处：${hits.join('; ')}`);
    }
  }

  // ---- 检查 3：src/ 零内核内部直引，仅允许白名单外部依赖 ----
  {
    const declaredDeps = Object.keys(pkg.dependencies ?? {});
    const allowedPackages = new Set([...REQUIRED_PEER_DEPS, ...declaredDeps]);
    const srcRootPrefix = SRC_DIR.endsWith(sep) ? SRC_DIR : `${SRC_DIR}${sep}`;
    const badImports = [];

    for (const f of tsSrcFiles) {
      const content = await readFile(f.path, 'utf8');
      const { commentStripped } = scanSource(content);

      // 3a. 禁止任何形式的内核内部路径或标识引用
      const kernelRe = /\.\.\/\.\.\/wisp\/src\/|\.\.\/wisp\/src\/|\bwisp-kernel\b/g;
      let km;
      while ((km = kernelRe.exec(commentStripped)) !== null) {
        badImports.push(`src/${f.rel}:${offsetToLine(content, km.index)} 引用内核内部 (${km[0]})`);
      }

      // 3b. 逐条校验 import / export / require 说明符
      for (const { spec, line } of extractModuleSpecifiers(content)) {
        if (spec.startsWith('node:')) continue;
        if (spec.startsWith('.')) {
          const resolved = resolve(dirname(f.path), spec);
          if (resolved !== SRC_DIR && !resolved.startsWith(srcRootPrefix)) {
            badImports.push(`src/${f.rel}:${line} 相对路径越界出 src/ (${spec})`);
          }
          continue;
        }
        const pkgName = barePackageName(spec);
        if (!allowedPackages.has(pkgName)) {
          badImports.push(`src/${f.rel}:${line} 未授权外部依赖 (${spec})`);
          continue;
        }
        const normalizedRel = f.rel.replace(/\\/g, '/');
        if (
          normalizedRel.startsWith('cerebellum/') &&
          (pkgName === 'minecraft-data' ||
            pkgName === 'prismarine-physics' ||
            pkgName === 'mineflayer-pathfinder')
        ) {
          badImports.push(`src/${f.rel}:${line} src/cerebellum/ 严禁依赖版本协议或旧寻路库 (${spec})`);
        }
      }
    }

    if (badImports.length === 0) {
      pass(
        'src/ 仅依赖白名单包且零内核内部引用',
        `允许：node:* + ${[...allowedPackages].sort().join(', ')}`,
      );
    } else {
      fail('src/ 仅依赖白名单包且零内核内部引用', badImports.slice(0, 8).join('; '));
    }
  }

  // ---- 检查 4：src/sandbox/ 纵深隔离加固校验 ----
  {
    const sandboxDir = join(SRC_DIR, 'sandbox');
    const sandboxFiles = await collectFiles(sandboxDir, ['.ts']);
    if (sandboxFiles.length === 0) {
      fail('src/sandbox/ 纵深隔离加固', `${sandboxDir} 下未找到 .ts 文件`);
    } else {
      let hasWorkerThreads = false;
      let hasVmCreateContext = false;
      let hasCodeGenStringsFalse = false;
      let hasCodeGenWasmFalse = false;
      const bypassHits = [];

      for (const f of sandboxFiles) {
        const content = await readFile(f.path, 'utf8');
        const { commentStripped, masked } = scanSource(content);

        if (/['"](?:node:)?worker_threads['"]/.test(commentStripped)) {
          hasWorkerThreads = true;
        }
        if (/\bvm\.createContext\s*\(/.test(masked)) {
          hasVmCreateContext = true;
        }
        const codeGenBlock = /codeGeneration\s*:\s*\{[\s\S]*?\}/.exec(masked);
        if (codeGenBlock !== null) {
          if (/\bstrings\s*:\s*false\b/.test(codeGenBlock[0])) hasCodeGenStringsFalse = true;
          if (/\bwasm\s*:\s*false\b/.test(codeGenBlock[0])) hasCodeGenWasmFalse = true;
        }

        // 在去除注释与字符串/模板内容后的可执行代码中禁止 eval( 与 new Function(
        const bypassRe = /\beval\s*\(|\bnew\s+Function\s*\(/g;
        let bm;
        while ((bm = bypassRe.exec(masked)) !== null) {
          bypassHits.push(`src/sandbox/${f.rel}:${offsetToLine(content, bm.index)} (${bm[0].trim()})`);
        }
      }

      const missing = [];
      if (!hasWorkerThreads) missing.push('缺少 worker_threads 隔离');
      if (!hasVmCreateContext) missing.push('缺少 vm.createContext 沙箱');
      if (!hasCodeGenStringsFalse || !hasCodeGenWasmFalse) {
        missing.push('缺少 codeGeneration: { strings: false, wasm: false }');
      }
      if (bypassHits.length > 0) {
        missing.push(`存在动态代码绕过：${bypassHits.join(', ')}`);
      }

      if (missing.length === 0) {
        pass('src/sandbox/ 纵深隔离加固', `worker_threads + vm.createContext(strings:false, wasm:false)，零 eval/new Function`);
      } else {
        fail('src/sandbox/ 纵深隔离加固', missing.join('; '));
      }
    }
  }

  // ---- 检查 5：package.json 清单契约与 dist/config-schema.json ----
  {
    const issues = [];
    if (pkg.type !== 'module') {
      issues.push(`type 应为 "module"，当前为 ${JSON.stringify(pkg.type)}`);
    }
    const peers = pkg.peerDependencies ?? {};
    for (const dep of REQUIRED_PEER_DEPS) {
      if (typeof peers[dep] !== 'string' || peers[dep].trim() === '') {
        issues.push(`peerDependencies 缺少 ${dep}`);
      }
    }
    if (typeof pkg.engines?.wisp !== 'string' || pkg.engines.wisp.trim() === '') {
      issues.push('engines.wisp 缺失');
    }
    if (typeof pkg.wisp?.pluginId !== 'string' || pkg.wisp.pluginId.trim() === '') {
      issues.push('wisp.pluginId 缺失');
    }
    if (typeof pkg.wisp?.configSchema !== 'string' || pkg.wisp.configSchema.trim() === '') {
      issues.push('wisp.configSchema 缺失');
    } else {
      const schemaFile = resolve(REPO_ROOT, pkg.wisp.configSchema);
      try {
        await access(schemaFile);
        const parsed = JSON.parse(await readFile(schemaFile, 'utf8'));
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          issues.push(`${pkg.wisp.configSchema} 不是合法 JSON 对象`);
        }
      } catch {
        issues.push(`构建产物 ${pkg.wisp.configSchema} 不存在或不可读（请先执行 npm run build）`);
      }
    }

    if (issues.length === 0) {
      pass(
        'package.json 清单契约与 dist/config-schema.json',
        `pluginId=${pkg.wisp.pluginId}, engines.wisp=${pkg.engines.wisp}`,
      );
    } else {
      fail('package.json 清单契约与 dist/config-schema.json', issues.join('; '));
    }
  }

  // ---- 检查 6：42 个内置行为脚本存在且通过静态安全校验 ----
  {
    const behaviorsDir = join(SRC_DIR, 'builtin-behaviors');
    const issues = [];

    let validateScriptStatic = null;
    try {
      const validatorMod = await import(
        pathToFileURL(join(DIST_DIR, 'sandbox', 'static-validator.js')).href
      );
      if (typeof validatorMod.validateScriptStatic === 'function') {
        validateScriptStatic = validatorMod.validateScriptStatic;
      }
    } catch {
      issues.push('无法加载 dist/sandbox/static-validator.js（请先执行 npm run build）');
    }

    for (const fileName of REQUIRED_BUILTIN_BEHAVIORS) {
      const fullPath = join(behaviorsDir, fileName);
      let code;
      try {
        code = await readFile(fullPath, 'utf8');
      } catch {
        issues.push(`缺少内置行为脚本 src/builtin-behaviors/${fileName}`);
        continue;
      }

      if (code.trim().length === 0) {
        issues.push(`内置行为脚本为空：${fileName}`);
        continue;
      }

      const { masked } = scanSource(code);
      if (/\brequire\s*\(/.test(masked)) issues.push(`${fileName} 包含 require(`);
      if (/\bprocess\s*\./.test(masked)) issues.push(`${fileName} 包含 process.`);
      if (/\beval\s*\(/.test(masked)) issues.push(`${fileName} 包含 eval(`);

      if (validateScriptStatic !== null) {
        const res = validateScriptStatic(code);
        if (!res.ok) {
          const detail = res.diagnostics.map((d) => `${d.code}: ${d.message}`).join(', ');
          issues.push(`${fileName} 未通过静态安全校验：${detail}`);
        }
      }
    }

    if (issues.length === 0) {
      pass(
        `${REQUIRED_BUILTIN_BEHAVIORS.length} 个内置行为脚本齐全且通过静态安全校验`,
        REQUIRED_BUILTIN_BEHAVIORS.join(', '),
      );
    } else {
      fail(`${REQUIRED_BUILTIN_BEHAVIORS.length} 个内置行为脚本齐全且通过静态安全校验`, issues.join('; '));
    }
  }

  // ---- 汇总 ----
  console.log('');
  if (failures > 0) {
    console.error(`边界检查失败：${failures} / ${checks} 项`);
    process.exit(1);
  }
  console.log(`边界检查通过：${checks} 项`);
}

await main();
