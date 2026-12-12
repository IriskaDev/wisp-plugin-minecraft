#!/usr/bin/env node
/**
 * Cerebellum v2 Layer 5 · `SpatialTargetBlacklist` 与 `computeAdjacentSignature` 离线单元测试。
 *
 * 覆盖：
 *   1. 维度隔离、`block:x,y,z` / `entity:<handle>` 两类键与 `getEntry` / `clearDimension` / `clearAll`
 *   2. 严格大于 `allowedFailures`（默认 `2`）才拉黑及边界计数
 *   3. 绝无固定时间 TTL 自动解封
 *   4. 三类条件改善重置（`toolTier` 严格升级、`distSq < bestDistSq - 1` 滞回死区、`adjacentHash` 变化）
 *   5. `isBlacklisted` 传入变更 `currentAdjacentHash` 时自动删除失效（且空串/未记录基线不误删）
 *   6. `notifyBlockChanged` 精准清理自身 + 6 邻接（不波及斜角、实体与跨维度）
 *   7. `computeAdjacentSignature` 纯只读 7 格邻域签名与无 `blockAt`/未加载降级
 *
 * 用法：node tests/mc-cerebellum-blacklist.mjs
 */

import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const modUrl = pathToFileURL(resolve(REPO_ROOT, 'dist', 'cerebellum', 'recovery', 'spatial-blacklist.js')).href;

const {
  DEFAULT_ALLOWED_FAILURES,
  DIST_SQ_IMPROVEMENT_DEADBAND,
  SpatialTargetBlacklist,
  computeAdjacentSignature,
} = await import(modUrl);

let total = 0;
let passed = 0;
const failures = [];

async function test(title, fn) {
  total += 1;
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${title}`);
  } catch (err) {
    failures.push({ title, err });
    console.error(`FAIL  ${title}`);
    console.error(err);
  }
}

function makeWorldBot(blocksByKey, opts = {}) {
  const calls = [];
  return {
    calls,
    entity: opts.entity ?? { position: { x: 0.5, y: 64, z: 0.5 } },
    blockAt(pos) {
      assert.equal(typeof pos.floored, 'function', 'query pos 应兼容 Vec3.floored()');
      assert.equal(typeof pos.offset, 'function', 'query pos 应兼容 Vec3.offset()');
      const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
      calls.push(key);
      return blocksByKey.get(key) ?? null;
    },
  };
}

await test('默认 allowedFailures=2 严格大于门槛与 block/entity 键规范化', () => {
  assert.equal(DEFAULT_ALLOWED_FAILURES, 2);
  assert.equal(DIST_SQ_IMPROVEMENT_DEADBAND, 1);

  const bl = new SpatialTargetBlacklist();
  const fracPos = { x: 8.9, y: 62.1, z: -7.48 };
  const flooredPos = { x: 8, y: 62, z: -8 };

  assert.equal(bl.getEntry('overworld', flooredPos), null);
  assert.equal(bl.isBlacklisted('overworld', flooredPos), false);

  // 第 1 次失败：1 <= 2 不拉黑
  assert.equal(
    bl.recordFailure({
      dimension: 'overworld',
      pos: fracPos,
      currentDistSq: 16,
      toolTier: 1,
      reason: 'blocked',
    }),
    false,
  );
  assert.equal(bl.isBlacklisted('overworld', flooredPos), false);

  // 第 2 次失败：2 <= 2 不拉黑
  assert.equal(
    bl.recordFailure({
      dimension: 'overworld',
      pos: flooredPos,
      currentDistSq: 16,
      toolTier: 1,
      reason: 'still_blocked',
    }),
    false,
  );
  assert.equal(bl.isBlacklisted('overworld', flooredPos), false);

  // 第 3 次失败：3 > 2 严格大于后拉黑
  assert.equal(
    bl.recordFailure({
      dimension: 'overworld',
      pos: flooredPos,
      currentDistSq: 16,
      toolTier: 1,
      reason: 'no_path',
    }),
    true,
  );
  assert.equal(bl.isBlacklisted('overworld', fracPos), true);

  const entry = bl.getEntry('overworld', flooredPos);
  assert.ok(entry !== null);
  assert.equal(entry.key, 'block:8,62,-8');
  assert.equal(entry.dimension, 'overworld');
  assert.deepEqual(entry.pos, { x: 8, y: 62, z: -8 });
  assert.equal(entry.entityHandle, null);
  assert.equal(entry.failures, 3);
  assert.equal(entry.allowedFailures, 2);
  assert.equal(entry.bestDistSq, 16);
  assert.equal(entry.bestToolTier, 1);
  assert.equal(entry.lastFailureReason, 'no_path');

  // getEntry 返回防御性快照，修改返回值不影响内部状态
  entry.pos.x = 9999;
  assert.equal(bl.getEntry('overworld', flooredPos)?.pos?.x, 8);

  // 实体句柄键 entity:<handle> 与 allowedFailures=0 边界
  assert.equal(
    bl.recordFailure({
      dimension: 'overworld',
      entityHandle: 'zombie-42',
      currentDistSq: 20,
      toolTier: 0,
      allowedFailures: 0,
      reason: 'unreachable_mob',
    }),
    true,
  );
  const entEntry = bl.getEntry('overworld', 'zombie-42');
  assert.ok(entEntry !== null);
  assert.equal(entEntry.key, 'entity:zombie-42');
  assert.equal(entEntry.entityHandle, 'zombie-42');
  assert.equal(entEntry.pos, null);
  assert.equal(bl.isBlacklisted('overworld', 'zombie-42'), true);

  // -0 坐标应规范为 0
  bl.recordFailure({
    dimension: 'overworld',
    pos: { x: -0, y: -0, z: -0 },
    currentDistSq: 4,
    toolTier: 0,
    allowedFailures: 0,
  });
  const zeroEntry = bl.getEntry('overworld', { x: 0, y: 0, z: 0 });
  assert.equal(zeroEntry?.key, 'block:0,0,0');
  assert.equal(Object.is(zeroEntry?.pos?.x, -0), false);
});

await test('维度隔离与 clearDimension / clearAll 语义', () => {
  const bl = new SpatialTargetBlacklist();
  const pos = { x: 10, y: 64, z: -5 };

  for (let i = 0; i < 3; i += 1) {
    bl.recordFailure({ dimension: 'overworld', pos, currentDistSq: 9, toolTier: 0 });
    bl.recordFailure({ dimension: 'the_nether', pos, currentDistSq: 9, toolTier: 0 });
    bl.recordFailure({ dimension: 'overworld', entityHandle: 'skeleton-7', currentDistSq: 9, toolTier: 0 });
  }

  assert.equal(bl.isBlacklisted('overworld', pos), true);
  assert.equal(bl.isBlacklisted('the_nether', pos), true);
  assert.equal(bl.isBlacklisted('the_end', pos), false);
  assert.equal(bl.isBlacklisted('overworld', 'skeleton-7'), true);
  assert.equal(bl.isBlacklisted('the_nether', 'skeleton-7'), false);

  bl.clearDimension('overworld');
  assert.equal(bl.isBlacklisted('overworld', pos), false);
  assert.equal(bl.getEntry('overworld', pos), null);
  assert.equal(bl.isBlacklisted('overworld', 'skeleton-7'), false);
  assert.equal(bl.isBlacklisted('the_nether', pos), true);

  bl.clearAll();
  assert.equal(bl.isBlacklisted('the_nether', pos), false);
  assert.equal(bl.getEntry('the_nether', pos), null);
});

await test('无固定短时间 TTL：时钟跃迁与真实等待后仍保持拉黑', async () => {
  const bl = new SpatialTargetBlacklist();
  const pos = { x: 3, y: 65, z: 3 };
  for (let i = 0; i < 3; i += 1) {
    bl.recordFailure({ dimension: 'overworld', pos, currentDistSq: 25, toolTier: 1 });
  }
  assert.equal(bl.isBlacklisted('overworld', pos), true);

  // 即使系统时钟向前拨 1 小时并真实等待，也绝不因 TTL 自动解封
  const realDateNow = Date.now;
  try {
    Date.now = () => realDateNow() + 3_600_000;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(bl.isBlacklisted('overworld', pos), true);
    assert.equal(bl.getEntry('overworld', pos)?.failures, 3);
  } finally {
    Date.now = realDateNow;
  }
});

await test('条件 (a)：toolTier 严格提升才清零重计，降级再升回旧最高等级不重置', () => {
  const bl = new SpatialTargetBlacklist();
  const pos = { x: -4, y: 50, z: 12 };

  for (let i = 0; i < 3; i += 1) {
    bl.recordFailure({ dimension: 'overworld', pos, currentDistSq: 12, toolTier: 0 });
  }
  assert.equal(bl.isBlacklisted('overworld', pos), true);

  // 同等级不重置
  assert.equal(bl.recordFailure({ dimension: 'overworld', pos, currentDistSq: 12, toolTier: 0 }), true);
  assert.equal(bl.getEntry('overworld', pos)?.failures, 4);

  // 严格升级到 tier=1：清零后 +1 -> failures=1，解除拉黑
  assert.equal(bl.recordFailure({ dimension: 'overworld', pos, currentDistSq: 12, toolTier: 1 }), false);
  assert.equal(bl.isBlacklisted('overworld', pos), false);
  assert.equal(bl.getEntry('overworld', pos)?.failures, 1);
  assert.equal(bl.getEntry('overworld', pos)?.bestToolTier, 1);

  // 切回空手 tier=0：不重置，bestToolTier 保持 1
  assert.equal(bl.recordFailure({ dimension: 'overworld', pos, currentDistSq: 12, toolTier: 0 }), false);
  assert.equal(bl.getEntry('overworld', pos)?.failures, 2);
  assert.equal(bl.getEntry('overworld', pos)?.bestToolTier, 1);

  // 再切回 tier=1（不严格大于 bestToolTier=1）：不重置，累计到 3 再次拉黑
  assert.equal(bl.recordFailure({ dimension: 'overworld', pos, currentDistSq: 12, toolTier: 1 }), true);
  assert.equal(bl.isBlacklisted('overworld', pos), true);
  assert.equal(bl.getEntry('overworld', pos)?.failures, 3);
});

await test('条件 (b)：currentDistSq < bestDistSq - 1 滞回死区严格生效', () => {
  const bl = new SpatialTargetBlacklist();
  const pos = { x: 20, y: 63, z: -10 };

  // 初次在 distSq=25.0 失败
  assert.equal(bl.recordFailure({ dimension: 'overworld', pos, currentDistSq: 25.0, toolTier: 1 }), false);

  // 微幅靠近 24.6（不满足 < 24.0）：不重置，bestDistSq 保持 25.0（防止碎步蠕动绕过拉黑）
  assert.equal(bl.recordFailure({ dimension: 'overworld', pos, currentDistSq: 24.6, toolTier: 1 }), false);
  assert.equal(bl.getEntry('overworld', pos)?.bestDistSq, 25.0);

  // 恰好踩在死区边界 24.0（24.0 < 25.0 - 1 为 false）：不重置，第 3 次直接拉黑
  assert.equal(bl.recordFailure({ dimension: 'overworld', pos, currentDistSq: 24.0, toolTier: 1 }), true);
  assert.equal(bl.isBlacklisted('overworld', pos), true);
  assert.equal(bl.getEntry('overworld', pos)?.failures, 3);
  assert.equal(bl.getEntry('overworld', pos)?.bestDistSq, 25.0);

  // 显著更靠近 23.99（< 24.0）：清零重计 -> failures=1，更新 bestDistSq=23.99
  assert.equal(bl.recordFailure({ dimension: 'overworld', pos, currentDistSq: 23.99, toolTier: 1 }), false);
  assert.equal(bl.isBlacklisted('overworld', pos), false);
  assert.equal(bl.getEntry('overworld', pos)?.failures, 1);
  assert.equal(bl.getEntry('overworld', pos)?.bestDistSq, 23.99);

  // 近距离 bestDistSq=0.8 时，走到 0.0（0 < -0.2 为 false）不再无限重置
  const closePos = { x: 21, y: 63, z: -10 };
  bl.recordFailure({ dimension: 'overworld', pos: closePos, currentDistSq: 0.8, toolTier: 1 });
  bl.recordFailure({ dimension: 'overworld', pos: closePos, currentDistSq: 0.2, toolTier: 1 });
  assert.equal(bl.recordFailure({ dimension: 'overworld', pos: closePos, currentDistSq: 0.0, toolTier: 1 }), true);
});

await test('条件 (c) 与 isBlacklisted 邻域哈希自动失效及空串守卫', () => {
  const bl = new SpatialTargetBlacklist();
  const pos = { x: 5, y: 70, z: 5 };

  for (let i = 0; i < 3; i += 1) {
    bl.recordFailure({
      dimension: 'overworld',
      pos,
      currentDistSq: 10,
      toolTier: 1,
      adjacentHash: 'hash-v1',
    });
  }
  assert.equal(bl.isBlacklisted('overworld', pos), true);

  // 传入空串或省略 adjacentHash：不误触发重置或删除
  assert.equal(
    bl.recordFailure({
      dimension: 'overworld',
      pos,
      currentDistSq: 10,
      toolTier: 1,
      adjacentHash: '',
    }),
    true,
  );
  assert.equal(bl.getEntry('overworld', pos)?.adjacentHash, 'hash-v1');
  assert.equal(bl.getEntry('overworld', pos)?.failures, 4);
  assert.equal(bl.isBlacklisted('overworld', pos, ''), true);
  assert.equal(bl.isBlacklisted('overworld', pos, 'hash-v1'), true);

  // recordFailure 传入新非空 adjacentHash：清零重计并刷新哈希
  assert.equal(
    bl.recordFailure({
      dimension: 'overworld',
      pos,
      currentDistSq: 10,
      toolTier: 1,
      adjacentHash: 'hash-v2',
    }),
    false,
  );
  assert.equal(bl.getEntry('overworld', pos)?.failures, 1);
  assert.equal(bl.getEntry('overworld', pos)?.adjacentHash, 'hash-v2');

  // 再次打满至拉黑后，isBlacklisted 检测到新 hash-v3 自动删除该条目并返回 false
  bl.recordFailure({ dimension: 'overworld', pos, currentDistSq: 10, toolTier: 1, adjacentHash: 'hash-v2' });
  assert.equal(
    bl.recordFailure({ dimension: 'overworld', pos, currentDistSq: 10, toolTier: 1, adjacentHash: 'hash-v2' }),
    true,
  );
  assert.equal(bl.isBlacklisted('overworld', pos, 'hash-v3'), false);
  assert.equal(bl.getEntry('overworld', pos), null);

  // 若录黑时未提供 adjacentHash（基线为空串），查询方即使传入签名也不应误删
  const noHashPos = { x: 6, y: 70, z: 5 };
  for (let i = 0; i < 3; i += 1) {
    bl.recordFailure({ dimension: 'overworld', pos: noHashPos, currentDistSq: 10, toolTier: 1 });
  }
  assert.equal(bl.isBlacklisted('overworld', noHashPos, 'stone:block|_:_'), true);
  assert.ok(bl.getEntry('overworld', noHashPos) !== null);
});

await test('notifyBlockChanged 清除中心及 6 邻接方块黑名单，保留斜角/实体/跨维度', () => {
  const bl = new SpatialTargetBlacklist();
  const center = { x: 10, y: 64, z: 10 };
  const sixNeighbors = [
    { x: 11, y: 64, z: 10 },
    { x: 9, y: 64, z: 10 },
    { x: 10, y: 65, z: 10 },
    { x: 10, y: 63, z: 10 },
    { x: 10, y: 64, z: 11 },
    { x: 10, y: 64, z: 9 },
  ];
  const diagonals = [
    { x: 11, y: 65, z: 10 },
    { x: 11, y: 64, z: 11 },
  ];

  const targets = [center, ...sixNeighbors, ...diagonals];
  for (const p of targets) {
    for (let i = 0; i < 3; i += 1) {
      bl.recordFailure({ dimension: 'overworld', pos: p, currentDistSq: 9, toolTier: 1 });
    }
    assert.equal(bl.isBlacklisted('overworld', p), true);
  }
  for (let i = 0; i < 3; i += 1) {
    bl.recordFailure({ dimension: 'the_nether', pos: center, currentDistSq: 9, toolTier: 1 });
    bl.recordFailure({ dimension: 'overworld', entityHandle: 'creeper-9', currentDistSq: 9, toolTier: 1 });
  }

  bl.notifyBlockChanged('overworld', center);

  assert.equal(bl.isBlacklisted('overworld', center), false);
  assert.equal(bl.getEntry('overworld', center), null);
  for (const n of sixNeighbors) {
    assert.equal(bl.isBlacklisted('overworld', n), false);
    assert.equal(bl.getEntry('overworld', n), null);
  }

  for (const d of diagonals) {
    assert.equal(bl.isBlacklisted('overworld', d), true);
  }
  assert.equal(bl.isBlacklisted('overworld', 'creeper-9'), true);
  assert.equal(bl.isBlacklisted('the_nether', center), true);
});

await test('computeAdjacentSignature 纯函数降级与搭桥/拆墙/开门联动解封', () => {
  // 无 blockAt 或未加载时返回稳定空串
  assert.equal(computeAdjacentSignature(null, { x: 1, y: 64, z: 1 }), '');
  assert.equal(computeAdjacentSignature({ entity: { position: { x: 0, y: 64, z: 0 } } }, { x: 1, y: 64, z: 1 }), '');
  const emptyBot = makeWorldBot(new Map());
  assert.equal(computeAdjacentSignature(emptyBot, { x: 1, y: 64, z: 1 }), '');
  assert.equal(emptyBot.calls.length, 7);

  // 真实 7 格签名：高精度坐标 Vec3.floored().offset() 不因浮点尾数漂移
  const makeVec3 = (x, y, z) => ({
    x,
    y,
    z,
    floored: () => makeVec3(Math.floor(x), Math.floor(y), Math.floor(z)),
    offset: (dx, dy, dz) => makeVec3(x + dx, y + dy, z + dz),
  });

  const blocks = new Map([
    ['123456,64,-8', { name: 'minecraft:stone', boundingBox: 'block', diggable: true, light: 12 }],
    ['123457,64,-8', { name: 'air', boundingBox: 'empty', diggable: false, light: 15 }],
    ['123455,64,-8', { name: 'air', boundingBox: 'empty', diggable: false }],
    ['123456,65,-8', { name: 'oak_door', boundingBox: 'block', diggable: true, getProperties: () => ({ open: false, facing: 'north' }) }],
    ['123456,63,-8', { name: 'ice', boundingBox: 'block', diggable: true }],
    ['123456,64,-7', { name: 'water', boundingBox: 'empty', diggable: false }],
    ['123456,64,-9', { name: 'air', boundingBox: 'empty', diggable: false }],
  ]);
  const bot = makeWorldBot(blocks, {
    entity: { position: makeVec3(123456.789012345, 64.0, -7.48) },
  });

  const target = { x: 123456.4, y: 64.2, z: -7.1 };
  const sig1 = computeAdjacentSignature(bot, target);
  const sig2 = computeAdjacentSignature(bot, { x: 123456, y: 64, z: -8 });
  assert.ok(sig1 !== '', '已加载 7 格邻域应返回非空签名');
  assert.equal(sig1, sig2, '同一方块格分数坐标与整数坐标签名应一致');

  // 光照变化不应触发误失效
  blocks.set('123456,64,-8', { name: 'stone', boundingBox: 'block', diggable: true, light: 0, skyLight: 0 });
  assert.equal(computeAdjacentSignature(bot, target), sig1, '光照变化不应改变邻域签名');

  const bl = new SpatialTargetBlacklist();
  for (let i = 0; i < 3; i += 1) {
    bl.recordFailure({
      dimension: 'overworld',
      pos: target,
      currentDistSq: 16,
      toolTier: 1,
      adjacentHash: sig1,
    });
  }
  assert.equal(bl.isBlacklisted('overworld', target, computeAdjacentSignature(bot, target)), true);

  // 邻格搭桥（air -> cobblestone）导致签名变化，isBlacklisted 自动失效解封
  blocks.set('123457,64,-8', { name: 'cobblestone', boundingBox: 'block', diggable: true });
  const sigAfterBridge = computeAdjacentSignature(bot, target);
  assert.notEqual(sigAfterBridge, sig1);
  assert.equal(bl.isBlacklisted('overworld', target, sigAfterBridge), false);
  assert.equal(bl.getEntry('overworld', target), null);

  // 门状态变化（open: false -> open: true）同样改变签名
  for (let i = 0; i < 3; i += 1) {
    bl.recordFailure({
      dimension: 'overworld',
      pos: target,
      currentDistSq: 16,
      toolTier: 1,
      adjacentHash: sigAfterBridge,
    });
  }
  blocks.set('123456,65,-8', {
    name: 'oak_door',
    boundingBox: 'block',
    diggable: true,
    getProperties: () => ({ facing: 'north', open: true }),
  });
  const sigAfterDoorOpen = computeAdjacentSignature(bot, target);
  assert.notEqual(sigAfterDoorOpen, sigAfterBridge);
  assert.equal(bl.isBlacklisted('overworld', target, sigAfterDoorOpen), false);
});

await test('9. isBlacklisted 上下文传入更近 distSq / 更高 toolTier 时立即失效解封', () => {
  const bl = new SpatialTargetBlacklist();
  const target = { x: 10, y: 64, z: 10 };
  for (let i = 0; i < 3; i += 1) {
    bl.recordFailure({
      dimension: 'overworld',
      pos: target,
      currentDistSq: 25,
      toolTier: 1,
      adjacentHash: 'same-adj',
      reason: 'no_path',
    });
  }
  // 滞回死区内（25 -> 24.5）且工具同级 -> 仍被拉黑
  assert.equal(
    bl.isBlacklisted('overworld', target, 'same-adj', { currentDistSq: 24.5, toolTier: 1 }),
    true,
  );
  // 严格更近（25 -> 4 < 24） -> isBlacklisted 主动删条目放行
  assert.equal(
    bl.isBlacklisted('overworld', target, 'same-adj', { currentDistSq: 4, toolTier: 1 }),
    false,
  );
  assert.equal(bl.getEntry('overworld', target), null);

  // 重新拉黑后测试 toolTier 严格升级解封
  for (let i = 0; i < 3; i += 1) {
    bl.recordFailure({
      dimension: 'overworld',
      pos: target,
      currentDistSq: 4,
      toolTier: 1,
      adjacentHash: 'same-adj',
      reason: 'dig_failed',
    });
  }
  assert.equal(
    bl.isBlacklisted('overworld', target, 'same-adj', { currentDistSq: 4, toolTier: 1 }),
    true,
  );
  assert.equal(
    bl.isBlacklisted('overworld', target, 'same-adj', { currentDistSq: 4, toolTier: 2 }),
    false,
  );
  assert.equal(bl.getEntry('overworld', target), null);
});

await test('10. 批 2A：显式配置 entryTtlMs 后到期自动解封（默认未设仍维持无 TTL 契约）', () => {
  let fakeNow = 10_000;
  const bl = new SpatialTargetBlacklist({
    entryTtlMs: 30_000,
    now: () => fakeNow,
  });
  const pos = { x: 12, y: 64, z: -5 };
  for (let i = 0; i < 3; i += 1) {
    bl.recordFailure({ dimension: 'overworld', pos, currentDistSq: 16, toolTier: 0, reason: 'move_failed' });
  }
  assert.equal(bl.isBlacklisted('overworld', pos), true);
  fakeNow += 29_999;
  assert.equal(bl.isBlacklisted('overworld', pos), true);
  fakeNow += 1;
  assert.equal(bl.isBlacklisted('overworld', pos), false);
  assert.equal(bl.getEntry('overworld', pos), null);
});

console.log(`\nSummary: ${passed}/${total} passed, ${failures.length} failed.`);
if (failures.length > 0) {
  process.exit(1);
}
