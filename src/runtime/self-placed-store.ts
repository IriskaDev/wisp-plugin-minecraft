/**
 * 按实体 + 世界隔离的自建/自放方块账本持久化仓库（`SelfPlacedStore`）。
 *
 * 目录布局（当配置了 `dataDir` 时）：
 *   `<dataDir>/entities/<entityId>/mc-self-placed.json`
 *
 * 解决重连或重启进程后内存级 `#selfPlacedBlocks` 清空、导致角色把自己盖的墙/床/炉/箱/田误判为他人建筑而拒拆的问题。
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { BEHAVIOR_IDENTIFIER_RE } from '../sandbox/types.js';
import { normalizeMcBlockName } from './supervisor.js';

export const MAX_SELF_PLACED_PER_WORLD = 16384;

interface StoredSelfPlacedDocument {
  version: number;
  worlds: Record<string, Record<string, string | null>>;
}

export interface SelfPlacedStoreOptions {
  readonly dataDir?: string | null;
}

const VALID_BLOCK_KEY_RE = /^-?\d+,-?\d+,-?\d+$/;

function normalizeWorldKey(raw: string | null | undefined): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return s !== '' ? s : 'default';
}

function createEmptyDocument(): StoredSelfPlacedDocument {
  return { version: 1, worlds: {} };
}

function normalizeStoredEntries(raw: unknown): Map<string, string | null> {
  const map = new Map<string, string | null>();
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return map;
  }
  const obj = raw as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    if (!VALID_BLOCK_KEY_RE.test(k)) continue;
    if (v === null) {
      map.set(k, null);
    } else if (typeof v === 'string') {
      const norm = normalizeMcBlockName(v);
      map.set(k, norm !== '' ? norm : null);
    }
  }
  if (map.size > MAX_SELF_PLACED_PER_WORLD) {
    const excess = map.size - MAX_SELF_PLACED_PER_WORLD;
    let removed = 0;
    for (const k of map.keys()) {
      map.delete(k);
      removed += 1;
      if (removed >= excess) break;
    }
  }
  return map;
}

function normalizeStoredDocument(raw: unknown): StoredSelfPlacedDocument {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return createEmptyDocument();
  }
  const obj = raw as Record<string, unknown>;
  const rawWorlds =
    obj['worlds'] !== null && typeof obj['worlds'] === 'object' && !Array.isArray(obj['worlds'])
      ? (obj['worlds'] as Record<string, unknown>)
      : {};
  const worlds: Record<string, Record<string, string | null>> = {};
  for (const [wk, entries] of Object.entries(rawWorlds)) {
    const map = normalizeStoredEntries(entries);
    if (map.size > 0) {
      worlds[normalizeWorldKey(wk)] = Object.fromEntries(map);
    }
  }
  return { version: 1, worlds };
}

/** 实体级自建方块账本持久化仓库。未传 `dataDir` 时自动退化为内存存储。 */
export class SelfPlacedStore {
  readonly dataDir: string | null;
  readonly #memoryDocs = new Map<string, StoredSelfPlacedDocument>();

  constructor(options: SelfPlacedStoreOptions = {}) {
    this.dataDir =
      typeof options.dataDir === 'string' && options.dataDir.trim() !== ''
        ? resolve(options.dataDir)
        : null;
  }

  #assertEntityId(entityId: string): string {
    const clean = entityId.trim();
    if (!BEHAVIOR_IDENTIFIER_RE.test(clean)) {
      throw new Error(`Invalid entityId for SelfPlacedStore: "${entityId}"`);
    }
    return clean;
  }

  #filePath(entityId: string): string {
    if (this.dataDir === null) {
      throw new Error('SelfPlacedStore dataDir is not configured');
    }
    const cleanEntity = this.#assertEntityId(entityId);
    const entitiesRoot = resolve(this.dataDir, 'entities');
    const target = resolve(entitiesRoot, cleanEntity, 'mc-self-placed.json');
    if (!target.startsWith(entitiesRoot + sep)) {
      throw new Error(`Unsafe entity path resolved for SelfPlacedStore: ${target}`);
    }
    return target;
  }

  async #readDoc(entityId: string): Promise<StoredSelfPlacedDocument> {
    const cleanEntity = this.#assertEntityId(entityId);
    if (this.dataDir === null) {
      return this.#memoryDocs.get(cleanEntity) ?? createEmptyDocument();
    }
    const filePath = this.#filePath(cleanEntity);
    try {
      const raw = await readFile(filePath, 'utf8');
      return normalizeStoredDocument(JSON.parse(raw));
    } catch {
      return createEmptyDocument();
    }
  }

  async #writeDoc(entityId: string, doc: StoredSelfPlacedDocument): Promise<void> {
    const cleanEntity = this.#assertEntityId(entityId);
    if (this.dataDir === null) {
      this.#memoryDocs.set(cleanEntity, doc);
      return;
    }
    const filePath = this.#filePath(cleanEntity);
    await mkdir(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const serialized = `${JSON.stringify(doc, null, 2)}\n`;
    try {
      await writeFile(tmpPath, serialized, 'utf8');
      await rename(tmpPath, filePath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  async load(entityId: string, worldKey?: string): Promise<Map<string, string | null>> {
    const wk = normalizeWorldKey(worldKey);
    const doc = await this.#readDoc(entityId);
    return normalizeStoredEntries(doc.worlds[wk]);
  }

  /**
   * 加载同世界下所有其他实体的历史自放方块映射，用于跨重启团队共建互认。
   * 仅读取合法实体目录下的 `mc-self-placed.json`，容忍单文件缺失或损坏。
   */
  async loadAllEntitiesForWorld(
    worldKey?: string,
    excludeEntityId?: string,
  ): Promise<Array<{ readonly entityId: string; readonly entries: Map<string, string | null> }>> {
    const wk = normalizeWorldKey(worldKey);
    const exclude = typeof excludeEntityId === 'string' ? excludeEntityId.trim() : '';
    const out: Array<{ readonly entityId: string; readonly entries: Map<string, string | null> }> = [];

    if (this.dataDir === null) {
      for (const [eid, doc] of this.#memoryDocs.entries()) {
        if (eid === exclude) continue;
        const entries = normalizeStoredEntries(doc.worlds[wk]);
        if (entries.size > 0) out.push({ entityId: eid, entries });
      }
      return out;
    }

    const entitiesRoot = resolve(this.dataDir, 'entities');
    let dirEntries: import('node:fs').Dirent[] = [];
    try {
      dirEntries = await readdir(entitiesRoot, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const ent of dirEntries) {
      if (!ent.isDirectory()) continue;
      const eid = ent.name.trim();
      if (eid === exclude || !BEHAVIOR_IDENTIFIER_RE.test(eid)) continue;
      try {
        const doc = await this.#readDoc(eid);
        const entries = normalizeStoredEntries(doc.worlds[wk]);
        if (entries.size > 0) out.push({ entityId: eid, entries });
      } catch {
        // 忽略单个损坏文件，不影响其余伙伴互认
      }
    }
    return out;
  }

  async save(
    entityId: string,
    worldKey: string,
    entries: ReadonlyMap<string, string | null>,
  ): Promise<void> {
    const wk = normalizeWorldKey(worldKey);
    const doc = await this.#readDoc(entityId);
    const bounded = new Map<string, string | null>();
    for (const [k, v] of entries.entries()) {
      if (!VALID_BLOCK_KEY_RE.test(k)) continue;
      if (bounded.size >= MAX_SELF_PLACED_PER_WORLD) {
        const oldest = bounded.keys().next().value;
        if (oldest !== undefined) bounded.delete(oldest);
      }
      const norm = typeof v === 'string' ? normalizeMcBlockName(v) : '';
      bounded.set(k, norm !== '' ? norm : null);
    }
    doc.worlds[wk] = Object.fromEntries(bounded);
    await this.#writeDoc(entityId, doc);
  }
}
