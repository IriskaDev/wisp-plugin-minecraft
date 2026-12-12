/**
 * 强类型 Mineflayer 适配层。
 *
 * 设计原则：**转发，不复制**。
 *   1. 将真实 `mineflayer@4.39.0` API 精确映射到 `McBotLike`：
 *      - `heldItem` 只读属性（含耐久元数据）
 *      - `entityById(id)` -> `bot.entities[String(id)]`（返回真实 Entity）
 *      - `itemByName(name)` -> `bot.inventory.items().find(...)`（返回真实 Item）
 *      - `waitForTicks(n)` -> `bot.waitForTicks(n)`
 *      - `blockAt(pos)` -> `bot.blockAt(new Vec3(...))`（返回真实 Block）
 *      - `lookAt(pos, force)` -> `bot.lookAt(new Vec3(...), force)`
 *   2. 其余属性与方法通过 `Proxy` 原样透传并绑定 `this` 到真实 `Bot`，
 *      零 `bot as never` 强转，零摘要对象失真。
 */

import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';

import { pickBestMatchingItem, type BlockPos, type HeldItem, type McBotLike } from './world.js';

interface ItemLike {
  readonly name: string;
  readonly count: number;
  readonly slot?: number;
  readonly durabilityUsed?: number;
  readonly maxDurability?: number;
  readonly enchants?: unknown;
  readonly components?: unknown;
  readonly nbt?: unknown;
}

/**
 * 将真实 `mineflayer` `Bot` 实例适配为强类型 `McBotLike`。
 */
export function adaptMineflayerBot(bot: Bot): McBotLike {
  const overrides: Record<string, unknown> = {
    get heldItem(): HeldItem | null {
      const it = bot.heldItem as ItemLike | null | undefined;
      if (it === null || it === undefined) return null;
      const durabilityUsed =
        typeof it.durabilityUsed === 'number' && Number.isFinite(it.durabilityUsed)
          ? it.durabilityUsed
          : null;
      const maxDurability =
        typeof it.maxDurability === 'number' && Number.isFinite(it.maxDurability) && it.maxDurability > 0
          ? it.maxDurability
          : null;
      return {
        name: it.name,
        count: it.count,
        canHarvest: [],
        ...(typeof it.slot === 'number' ? { slot: it.slot } : {}),
        ...(durabilityUsed === null ? {} : { durabilityUsed }),
        ...(maxDurability === null ? {} : { maxDurability }),
        ...(it.enchants !== undefined ? { enchants: it.enchants } : {}),
        ...(it.components !== undefined ? { components: it.components } : {}),
        ...(it.nbt !== undefined ? { nbt: it.nbt } : {}),
      };
    },

    entityById(id: number): unknown | null {
      const all = bot.entities;
      if (all === undefined || all === null) return null;
      return (all as Record<string, unknown>)[String(id)] ?? null;
    },

    itemByName(name: string): unknown | null {
      const inv = bot.inventory;
      if (inv === undefined || inv === null) return null;
      const items = inv.items();
      return pickBestMatchingItem(items, name);
    },

    async waitForTicks(n: number): Promise<void> {
      await bot.waitForTicks(n);
    },

    blockAt(pos: BlockPos): unknown | null {
      return bot.blockAt(new Vec3(pos.x, pos.y, pos.z)) ?? null;
    },

    async lookAt(pos: BlockPos, force?: boolean): Promise<void> {
      await bot.lookAt(new Vec3(pos.x, pos.y, pos.z), force);
    },

    async _placeBlockWithOptions(
      referenceBlock: unknown,
      faceVector: BlockPos,
      options?: {
        readonly half?: 'top' | 'bottom';
        readonly forceLook?: boolean | 'ignore';
        readonly swingArm?: 'right' | 'left';
      },
    ): Promise<void> {
      const fn = Reflect.get(bot as object, '_placeBlockWithOptions');
      if (typeof fn === 'function') {
        await (fn as (ref: unknown, face: Vec3, opts?: unknown) => Promise<void>).call(
          bot,
          referenceBlock,
          new Vec3(faceVector.x, faceVector.y, faceVector.z),
          options,
        );
        return;
      }
      await (
        bot.placeBlock as (ref: unknown, face: Vec3) => Promise<void>
      )(referenceBlock, new Vec3(faceVector.x, faceVector.y, faceVector.z));
    },
  };

  const view = new Proxy(bot as unknown as Record<string | symbol, unknown>, {
    get(target, prop) {
      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(overrides, prop)) {
        return overrides[prop];
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value === 'function') {
        return (value as (...args: unknown[]) => unknown).bind(target);
      }
      return value;
    },

    has(target, prop) {
      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(overrides, prop)) {
        return true;
      }
      return prop in target;
    },
  }) as unknown as McBotLike;

  return view;
}
