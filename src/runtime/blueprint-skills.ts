/**
 * Built-in and user-extensible Markdown SKILL loader for the Minecraft blueprint
 * architect studio (`mc_blueprint_skill`).
 *
 * Scans:
 *   1. Bundled skills in `dist/architect-skills/*.md` (and `<slug>/SKILL.md`)
 *   2. Optional user skills directory (e.g. `<dataDir>/plugins-data/minecraft/architect-skills/`)
 *      supporting both `<slug>.md` and standard `<slug>/SKILL.md` layouts.
 *      User entries with the same skill name override built-in ones cleanly.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ArchitectSkillEntry {
  readonly name: string;
  readonly description: string;
  readonly source: 'builtin' | 'user';
  readonly content: string;
}

export interface ArchitectSkillSummary {
  readonly name: string;
  readonly description: string;
  readonly source: 'builtin' | 'user';
  readonly bytes: number;
}

const SKIP_FILES = new Set(['readme.md', 'third_party_notices.md', 'license.md']);
const VALID_SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const MAX_SKILL_BYTES = 64 * 1024;
const DEFAULT_BUILTIN_SKILLS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'architect-skills',
);

function parseFrontmatterAndBody(raw: string): {
  readonly name?: string;
  readonly description?: string;
  readonly body: string;
} {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { body: normalized.trim() };
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx < 0) {
    return { body: normalized.trim() };
  }
  const header = normalized.slice(4, endIdx);
  const restStart = normalized.indexOf('\n', endIdx + 4);
  const body = restStart >= 0 ? normalized.slice(restStart + 1).trim() : '';

  let name: string | undefined;
  let description: string | undefined;
  for (const line of header.split('\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line
      .slice(colon + 1)
      .trim()
      .replace(/^["']|["']$/g, '');
    if (key === 'name' && val !== '') name = val;
    else if (key === 'description' && val !== '') description = val;
  }
  return {
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    body,
  };
}

function inferDescription(body: string, fallbackName: string): string {
  for (const line of body.split('\n')) {
    const t = line.trim();
    if (t === '' || t.startsWith('#') || t.startsWith('---')) continue;
    return t.replace(/^[-*]\s+/, '').slice(0, 140);
  }
  return `Minecraft 建筑设计技能：${fallbackName}`;
}

function scanSkillDir(dirPath: string, source: 'builtin' | 'user'): Map<string, ArchitectSkillEntry> {
  const map = new Map<string, ArchitectSkillEntry>();
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return map;
  }
  const resolvedRoot = resolve(dirPath);

  const loadFile = (filePath: string, fallbackSlug: string): void => {
    const resolvedFile = resolve(filePath);
    if (!resolvedFile.startsWith(resolvedRoot)) return;
    let st;
    try {
      st = statSync(resolvedFile);
    } catch {
      return;
    }
    if (!st.isFile() || st.size > MAX_SKILL_BYTES) return;
    let raw: string;
    try {
      raw = readFileSync(resolvedFile, 'utf8');
    } catch {
      return;
    }
    const parsed = parseFrontmatterAndBody(raw);
    const candidateName = (parsed.name ?? fallbackSlug).trim();
    if (!VALID_SKILL_NAME_RE.test(candidateName)) return;
    const key = candidateName.toLowerCase();
    map.set(key, {
      name: candidateName,
      description: parsed.description ?? inferDescription(parsed.body, candidateName),
      source,
      content: parsed.body || raw.trim(),
    });
  };

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      if (SKIP_FILES.has(entry.name.toLowerCase())) continue;
      const slug = entry.name.slice(0, -3);
      if (!VALID_SKILL_NAME_RE.test(slug)) continue;
      loadFile(join(dirPath, entry.name), slug);
    } else if (entry.isDirectory()) {
      if (!VALID_SKILL_NAME_RE.test(entry.name)) continue;
      loadFile(join(dirPath, entry.name, 'SKILL.md'), entry.name);
    }
  }
  return map;
}

function loadMergedSkills(
  userSkillsDir?: string,
  builtinSkillsDir = DEFAULT_BUILTIN_SKILLS_DIR,
): Map<string, ArchitectSkillEntry> {
  const merged = scanSkillDir(builtinSkillsDir, 'builtin');
  if (typeof userSkillsDir === 'string' && userSkillsDir.trim() !== '') {
    const userMap = scanSkillDir(userSkillsDir.trim(), 'user');
    for (const [k, v] of userMap.entries()) {
      merged.set(k, v);
    }
  }
  return merged;
}

export function listArchitectSkills(
  userSkillsDir?: string,
  builtinSkillsDir?: string,
): readonly ArchitectSkillSummary[] {
  const merged = loadMergedSkills(userSkillsDir, builtinSkillsDir);
  return [...merged.values()]
    .map((s) => ({
      name: s.name,
      description: s.description,
      source: s.source,
      bytes: Buffer.byteLength(s.content, 'utf8'),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function readArchitectSkills(
  names: readonly string[],
  userSkillsDir?: string,
  builtinSkillsDir?: string,
): {
  readonly found: readonly ArchitectSkillEntry[];
  readonly missing: readonly string[];
} {
  const merged = loadMergedSkills(userSkillsDir, builtinSkillsDir);
  const found: ArchitectSkillEntry[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const rawName of names) {
    if (typeof rawName !== 'string') continue;
    const trimmed = rawName.trim();
    if (trimmed === '') continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const hit = merged.get(key);
    if (hit) {
      found.push(hit);
    } else {
      missing.push(trimmed);
    }
  }
  return { found, missing };
}

export function formatArchitectSkillCatalog(
  userSkillsDir?: string,
  builtinSkillsDir?: string,
): string {
  const list = listArchitectSkills(userSkillsDir, builtinSkillsDir);
  if (list.length === 0) return '（暂无可用建筑 SKILL）';
  return list
    .map((s) => `  - \`${s.name}\`${s.source === 'user' ? ' [自定义]' : ''}：${s.description}`)
    .join('\n');
}
