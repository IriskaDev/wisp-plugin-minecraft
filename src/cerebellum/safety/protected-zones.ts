/**
 * 命名可撤销 AABB 建筑保护区注册表（`ProtectedZoneRegistry`）。
 *
 * 用于庇护所、玩家基地、自定义建造区域的显式 AABB 围栏保护；
 * 注册时自动规范化 `min`/`max` 为整数包围盒。
 */

import type { BlockPos, ProtectedZone, ProtectedZoneRegistryLike } from '../types.js';

export interface ProtectedZoneRegistryOptions {
  readonly now?: () => number;
}

function normalizeCorner(raw: BlockPos, label: string): BlockPos {
  if (!Number.isFinite(raw.x) || !Number.isFinite(raw.y) || !Number.isFinite(raw.z)) {
    throw new Error(`ProtectedZone ${label} 包含非有限坐标: ${JSON.stringify(raw)}`);
  }
  return {
    x: Math.floor(raw.x),
    y: Math.floor(raw.y),
    z: Math.floor(raw.z),
  };
}

/**
 * 命名可撤销 AABB 保护区注册表实现。
 */
export class ProtectedZoneRegistry implements ProtectedZoneRegistryLike {
  readonly #zones = new Map<string, ProtectedZone>();
  readonly #now: () => number;

  constructor(options: ProtectedZoneRegistryOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
  }

  /** 注册或更新命名 AABB 保护区，自动规范化 `min` / `max` 包围盒。 */
  registerZone(
    zone: Omit<ProtectedZone, 'createdAtMs'> & { readonly createdAtMs?: number },
  ): ProtectedZone {
    const id = zone.id.trim();
    if (id === '') {
      throw new Error('ProtectedZone id 不能为空');
    }

    const a = normalizeCorner(zone.min, 'min');
    const b = normalizeCorner(zone.max, 'max');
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

    const createdAtMs =
      typeof zone.createdAtMs === 'number' && Number.isFinite(zone.createdAtMs)
        ? zone.createdAtMs
        : this.#now();

    const normalized: ProtectedZone = {
      id,
      kind: zone.kind,
      ...(zone.label !== undefined ? { label: zone.label } : {}),
      min,
      max,
      createdAtMs,
    };

    this.#zones.set(id, normalized);
    return normalized;
  }

  /** 按 ID 撤销保护区；若存在并删除返回 `true`。 */
  removeZone(id: string): boolean {
    return this.#zones.delete(id.trim());
  }

  /** 返回当前所有已注册保护区的只读快照。 */
  listZones(): readonly ProtectedZone[] {
    return [...this.#zones.values()];
  }

  /** 查找包含给定方块坐标的首个保护区；未命中返回 `null`。 */
  findZoneContaining(pos: BlockPos): ProtectedZone | null {
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
      return null;
    }
    const px = Math.floor(pos.x);
    const py = Math.floor(pos.y);
    const pz = Math.floor(pos.z);

    for (const zone of this.#zones.values()) {
      if (
        px >= zone.min.x &&
        px <= zone.max.x &&
        py >= zone.min.y &&
        py <= zone.max.y &&
        pz >= zone.min.z &&
        pz <= zone.max.z
      ) {
        return zone;
      }
    }
    return null;
  }

  /** 判断给定方块坐标是否落入任意有效保护区内。 */
  isProtected(pos: BlockPos): boolean {
    return this.findZoneContaining(pos) !== null;
  }

  /** 清空全部保护区。 */
  clear(): void {
    this.#zones.clear();
  }
}
