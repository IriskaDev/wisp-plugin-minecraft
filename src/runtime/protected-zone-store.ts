/**
 * 按世界共享的持久化硬保护区仓库（`ProtectedZoneStore`）。
 *
 * 文件路径（当配置了 `dataDir` 时）：
 *   `<dataDir>/mc-world-protected-zones.json`
 *
 * 让用户口头划定的禁碰设施/机器（如刷铁机、无限岩浆机）真正落入底层 `ProtectedZoneRegistry`，
 * 同世界所有伙伴共享、跨重启持久化，统一拦截挖掘、放置（`no_touch` 含火把与垫脚块）、寻路垫脚及蓝图覆盖。
 */

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { BlockPos, ProtectedZone, ProtectedZoneKind } from '../cerebellum/types.js';

export const PROTECTED_ZONE_FILE_NAME = 'mc-world-protected-zones.json';
export const MAX_PROTECTED_ZONES_PER_WORLD = 64;
export const MAX_PROTECTED_ZONE_SPAN = 128;

export interface PersistedProtectedZone extends ProtectedZone {
  readonly createdBy?: string;
}

interface StoredWorldBucket {
  updatedAtMs: number;
  zones: PersistedProtectedZone[];
}

interface StoredProtectedZonesDocument {
  version: number;
  worlds: Record<string, StoredWorldBucket>;
}

export interface ProtectedZoneStoreOptions {
  readonly dataDir?: string | null;
  readonly now?: () => number;
}

const VALID_KINDS: ReadonlySet<string> = new Set<ProtectedZoneKind>([
  'shelter',
  'player_base',
  'custom_build',
  'no_touch',
]);

function normalizeWorldKey(raw: string | null | undefined): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return s !== '' ? s : 'default';
}

function normalizeKind(raw: unknown): ProtectedZoneKind {
  if (typeof raw === 'string' && VALID_KINDS.has(raw.trim())) {
    return raw.trim() as ProtectedZoneKind;
  }
  return 'no_touch';
}

function normalizeCorner(raw: unknown): BlockPos | null {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const x = typeof obj['x'] === 'number' ? obj['x'] : Number.NaN;
  const y = typeof obj['y'] === 'number' ? obj['y'] : Number.NaN;
  const z = typeof obj['z'] === 'number' ? obj['z'] : Number.NaN;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

function normalizeZone(raw: unknown): PersistedProtectedZone | null {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj['id'] === 'string' ? obj['id'].trim() : '';
  if (id === '' || id.length > 64) return null;
  const a = normalizeCorner(obj['min']);
  const b = normalizeCorner(obj['max']);
  if (a === null || b === null) return null;
  const min: BlockPos = {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    z: Math.min(a.z, b.z),
  };
  const max: BlockPos = {
    x: Math.max(a.x, b.x),
    y: Math.max(a.y, b.y),
    z: Math.max(a.z, b.z),
  };
  if (
    max.x - min.x > MAX_PROTECTED_ZONE_SPAN ||
    max.z - min.z > MAX_PROTECTED_ZONE_SPAN ||
    max.y - min.y > MAX_PROTECTED_ZONE_SPAN
  ) {
    return null;
  }
  const label =
    typeof obj['label'] === 'string' && obj['label'].trim() !== ''
      ? obj['label'].trim().slice(0, 120)
      : undefined;
  const createdBy =
    typeof obj['createdBy'] === 'string' && obj['createdBy'].trim() !== ''
      ? obj['createdBy'].trim().slice(0, 64)
      : undefined;
  const createdAtMs =
    typeof obj['createdAtMs'] === 'number' && Number.isFinite(obj['createdAtMs'])
      ? Math.floor(obj['createdAtMs'])
      : Date.now();
  return {
    id,
    kind: normalizeKind(obj['kind']),
    ...(label !== undefined ? { label } : {}),
    min,
    max,
    createdAtMs,
    ...(createdBy !== undefined ? { createdBy } : {}),
  };
}

function createEmptyDocument(): StoredProtectedZonesDocument {
  return { version: 1, worlds: {} };
}

function normalizeDocument(raw: unknown): StoredProtectedZonesDocument {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return createEmptyDocument();
  }
  const obj = raw as Record<string, unknown>;
  const rawWorlds =
    obj['worlds'] !== null && typeof obj['worlds'] === 'object' && !Array.isArray(obj['worlds'])
      ? (obj['worlds'] as Record<string, unknown>)
      : {};
  const worlds: Record<string, StoredWorldBucket> = {};
  for (const [wk, bucket] of Object.entries(rawWorlds)) {
    if (bucket === null || bucket === undefined || typeof bucket !== 'object' || Array.isArray(bucket)) {
      continue;
    }
    const bObj = bucket as Record<string, unknown>;
    const rawZones = Array.isArray(bObj['zones']) ? bObj['zones'] : [];
    const seen = new Set<string>();
    const zones: PersistedProtectedZone[] = [];
    for (const item of rawZones) {
      const norm = normalizeZone(item);
      if (norm === null || seen.has(norm.id)) continue;
      seen.add(norm.id);
      zones.push(norm);
      if (zones.length >= MAX_PROTECTED_ZONES_PER_WORLD) break;
    }
    if (zones.length > 0) {
      const updatedAtMs =
        typeof bObj['updatedAtMs'] === 'number' && Number.isFinite(bObj['updatedAtMs'])
          ? Math.floor(bObj['updatedAtMs'])
          : Date.now();
      worlds[normalizeWorldKey(wk)] = { updatedAtMs, zones };
    }
  }
  return { version: 1, worlds };
}

/**
 * 世界级持久化硬保护区仓库。未传 `dataDir` 时退化为纯内存存储。
 */
export class ProtectedZoneStore {
  readonly dataDir: string | null;
  readonly #filePath: string | null;
  readonly #now: () => number;
  #doc: StoredProtectedZonesDocument = createEmptyDocument();
  #loaded = false;
  #writeChain: Promise<void> = Promise.resolve();

  constructor(options: ProtectedZoneStoreOptions = {}) {
    this.dataDir =
      typeof options.dataDir === 'string' && options.dataDir.trim() !== ''
        ? resolve(options.dataDir)
        : null;
    this.#filePath = this.dataDir !== null ? resolve(this.dataDir, PROTECTED_ZONE_FILE_NAME) : null;
    this.#now = options.now ?? (() => Date.now());
  }

  get filePath(): string | null {
    return this.#filePath;
  }

  #ensureLoaded(): void {
    if (this.#loaded) return;
    this.reloadFromDisk();
  }

  reloadFromDisk(): void {
    this.#loaded = true;
    if (this.#filePath === null) return;
    try {
      if (!existsSync(this.#filePath)) {
        this.#doc = createEmptyDocument();
        return;
      }
      const raw = readFileSync(this.#filePath, 'utf8');
      this.#doc = normalizeDocument(JSON.parse(raw));
    } catch {
      this.#doc = createEmptyDocument();
    }
  }

  listZones(worldKey: string): readonly PersistedProtectedZone[] {
    this.#ensureLoaded();
    const wk = normalizeWorldKey(worldKey);
    const bucket = this.#doc.worlds[wk];
    return bucket ? bucket.zones.map((z) => ({ ...z, min: { ...z.min }, max: { ...z.max } })) : [];
  }

  async upsertZone(
    worldKey: string,
    zone: Omit<PersistedProtectedZone, 'createdAtMs'> & { readonly createdAtMs?: number },
  ): Promise<PersistedProtectedZone> {
    this.#ensureLoaded();
    const wk = normalizeWorldKey(worldKey);
    const norm = normalizeZone({
      ...zone,
      createdAtMs: zone.createdAtMs ?? this.#now(),
    });
    if (norm === null) {
      throw new Error(
        `Invalid protected zone (id required, finite min/max, span <= ${MAX_PROTECTED_ZONE_SPAN})`,
      );
    }
    const existing = this.#doc.worlds[wk];
    const zones = existing ? [...existing.zones] : [];
    const idx = zones.findIndex((z) => z.id === norm.id);
    if (idx >= 0) {
      zones[idx] = norm;
    } else {
      if (zones.length >= MAX_PROTECTED_ZONES_PER_WORLD) {
        throw new Error(
          `World "${wk}" reached max protected zones limit (${MAX_PROTECTED_ZONES_PER_WORLD})`,
        );
      }
      zones.push(norm);
    }
    this.#doc.worlds[wk] = { updatedAtMs: this.#now(), zones };
    await this.#persist();
    return { ...norm, min: { ...norm.min }, max: { ...norm.max } };
  }

  async removeZone(worldKey: string, id: string): Promise<boolean> {
    this.#ensureLoaded();
    const wk = normalizeWorldKey(worldKey);
    const cleanId = id.trim();
    const existing = this.#doc.worlds[wk];
    if (!existing || cleanId === '') return false;
    const next = existing.zones.filter((z) => z.id !== cleanId);
    if (next.length === existing.zones.length) return false;
    if (next.length > 0) {
      this.#doc.worlds[wk] = { updatedAtMs: this.#now(), zones: next };
    } else {
      delete this.#doc.worlds[wk];
    }
    await this.#persist();
    return true;
  }

  async #persist(): Promise<void> {
    if (this.#filePath === null) return;
    const filePath = this.#filePath;
    const payload = `${JSON.stringify(this.#doc, null, 2)}\n`;
    const run = async (): Promise<void> => {
      await mkdir(dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        await writeFile(tmpPath, payload, 'utf8');
        await rename(tmpPath, filePath);
      } catch (err) {
        await rm(tmpPath, { force: true }).catch(() => {});
        throw err;
      }
    };
    const next = this.#writeChain.then(run, run);
    this.#writeChain = next.catch(() => {});
    await next;
  }
}
