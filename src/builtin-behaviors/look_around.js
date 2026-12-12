/**
 * 内置行动脚本：原地环顾四周并汇总视野观察结果。
 */

export const meta = {
  name: 'look_around',
  description: '原地环顾四周并汇总视野观察结果。',
  params: {
    radius: {
      type: 'number',
      default: 16,
      description: '观察半径（格）',
    },
    pauseMs: {
      type: 'number',
      default: 150,
      description: '每个方向转向后的停顿间隔（毫秒）',
    },
    includeBlocks: {
      type: 'boolean',
      default: true,
      description: '是否采集附近方块摘要',
    },
  },
};

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export async function run(api, params) {
  const radius = clamp(Number(params.radius ?? 16), 2, 32);
  const pauseMs = clamp(Number(params.pauseMs ?? 150), 0, 2000);
  const includeBlocks = params.includeBlocks !== false;

  const vitals = await api.sense.vitals();
  const initial = await api.sense.observe({ radius, includeBlocks });
  const origin =
    initial && initial.position && typeof initial.position.x === 'number'
      ? initial.position
      : { x: 0, y: 64, z: 0 };

  const eyeY = origin.y + 1.62;
  const directions = [
    { label: 'east', position: { x: origin.x + 6, y: eyeY, z: origin.z } },
    { label: 'south', position: { x: origin.x, y: eyeY, z: origin.z + 6 } },
    { label: 'west', position: { x: origin.x - 6, y: eyeY, z: origin.z } },
    { label: 'north', position: { x: origin.x, y: eyeY, z: origin.z - 6 } },
  ];

  const seenEntities = new Map();
  const seenBlocks = new Map();

  function collectObservation(obs) {
    if (!obs || typeof obs !== 'object') return;
    if (Array.isArray(obs.entities)) {
      for (const entity of obs.entities) {
        if (!entity || typeof entity !== 'object') continue;
        const key = String(entity.handle ?? entity.id ?? entity.name ?? seenEntities.size);
        if (!seenEntities.has(key)) {
          seenEntities.set(key, entity);
        }
      }
    }
    if (Array.isArray(obs.nearbyBlocks)) {
      for (const block of obs.nearbyBlocks) {
        if (!block || typeof block !== 'object') continue;
        const pos = block.position;
        const key =
          pos && typeof pos.x === 'number'
            ? `${block.name ?? 'block'}@${pos.x},${pos.y},${pos.z}`
            : `${block.name ?? 'block'}#${seenBlocks.size}`;
        if (!seenBlocks.has(key)) {
          seenBlocks.set(key, block);
        }
      }
    }
  }

  collectObservation(initial);

  const directionsScanned = [];
  for (const dir of directions) {
    if (api.aborted) {
      return {
        ok: false,
        reason: 'aborted',
        vitals,
        directionsScanned,
        entities: Array.from(seenEntities.values()),
        nearbyBlocks: Array.from(seenBlocks.values()),
      };
    }

    await api.actions.lookAt({ position: dir.position });
    directionsScanned.push(dir.label);

    if (pauseMs > 0) {
      await api.sleep(pauseMs);
    }

    if (api.aborted) {
      return {
        ok: false,
        reason: 'aborted',
        vitals,
        directionsScanned,
        entities: Array.from(seenEntities.values()),
        nearbyBlocks: Array.from(seenBlocks.values()),
      };
    }

    const obs = await api.sense.observe({ radius, includeBlocks });
    collectObservation(obs);
  }

  api.log(
    `环顾四周完成：发现 ${seenEntities.size} 个实体，${seenBlocks.size} 个关注方块`,
  );

  return {
    ok: true,
    reason: 'completed',
    vitals,
    position: origin,
    directionsScanned,
    entities: Array.from(seenEntities.values()),
    nearbyBlocks: Array.from(seenBlocks.values()),
  };
}
