#!/usr/bin/env node
/**
 * 构建后资产复制脚本：
 *   1. 将 `src/builtin-behaviors/*.js` 逐字复制到 `dist/builtin-behaviors/`；
 *   2. 导入编译后的 `dist/config-schema.js`，用 `@wisp/plugin-api` 的 `compileSchema`
 *      校验合法性后写出 `dist/config-schema.json`（与 `package.json#wisp.configSchema` 一致）。
 */

import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileSchema } from '@wisp/plugin-api';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC_BEHAVIORS_DIR = join(REPO_ROOT, 'src', 'builtin-behaviors');
const SRC_VISION_DIR = join(REPO_ROOT, 'src', 'vision');
const SRC_ARCHITECT_SKILLS_DIR = join(REPO_ROOT, 'src', 'architect-skills');
const DIST_DIR = join(REPO_ROOT, 'dist');
const DIST_BEHAVIORS_DIR = join(DIST_DIR, 'builtin-behaviors');
const DIST_VISION_DIR = join(DIST_DIR, 'vision');
const DIST_ARCHITECT_SKILLS_DIR = join(DIST_DIR, 'architect-skills');

async function copyVisionAssets() {
  let entries;
  try {
    entries = await readdir(SRC_VISION_DIR, { withFileTypes: true });
  } catch {
    return 0;
  }
  await mkdir(DIST_VISION_DIR, { recursive: true });
  let count = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (
      !entry.name.endsWith('.cjs') &&
      !entry.name.endsWith('.html') &&
      !entry.name.endsWith('.mjs')
    ) {
      continue;
    }
    await copyFile(join(SRC_VISION_DIR, entry.name), join(DIST_VISION_DIR, entry.name));
    count += 1;
  }
  return count;
}

async function copyBuiltinBehaviors() {
  await mkdir(DIST_BEHAVIORS_DIR, { recursive: true });
  const entries = await readdir(SRC_BEHAVIORS_DIR, { withFileTypes: true });
  let count = 0;

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
    const srcPath = join(SRC_BEHAVIORS_DIR, entry.name);
    const dstPath = join(DIST_BEHAVIORS_DIR, entry.name);
    await copyFile(srcPath, dstPath);
    count += 1;
  }

  if (count === 0) {
    throw new Error(`未在 ${SRC_BEHAVIORS_DIR} 找到任何内置行为 .js 脚本`);
  }
  return count;
}

async function emitConfigSchema() {
  const schemaModUrl = pathToFileURL(join(DIST_DIR, 'config-schema.js')).href;
  const mod = await import(schemaModUrl);
  const schema = mod.MC_PLUGIN_CONFIG_SCHEMA ?? mod.configSchema;
  if (schema === undefined || schema === null || typeof schema !== 'object') {
    throw new Error('dist/config-schema.js 未导出 MC_PLUGIN_CONFIG_SCHEMA / configSchema');
  }

  const compiled = compileSchema(schema);
  if (!compiled.ok) {
    throw new Error(`MC 插件配置 Schema 未通过 @wisp/plugin-api 校验：${compiled.message}`);
  }

  const targetPath = join(DIST_DIR, 'config-schema.json');
  await writeFile(targetPath, `${JSON.stringify(schema, null, 2)}\n`, 'utf8');
  return targetPath;
}

async function copyArchitectSkills() {
  let entries;
  try {
    entries = await readdir(SRC_ARCHITECT_SKILLS_DIR, { withFileTypes: true });
  } catch {
    return 0;
  }
  await mkdir(DIST_ARCHITECT_SKILLS_DIR, { recursive: true });
  let count = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
    await copyFile(
      join(SRC_ARCHITECT_SKILLS_DIR, entry.name),
      join(DIST_ARCHITECT_SKILLS_DIR, entry.name),
    );
    count += 1;
  }
  return count;
}

const copiedCount = await copyBuiltinBehaviors();
const copiedVisionCount = await copyVisionAssets();
const copiedSkillsCount = await copyArchitectSkills();
const schemaPath = await emitConfigSchema();
console.log(
  `[copy-plugin-assets] copied ${copiedCount} builtin behavior(s), ${copiedVisionCount} vision asset(s), ${copiedSkillsCount} architect skill doc(s), and wrote ${schemaPath}`,
);
