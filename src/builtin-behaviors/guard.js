/**
 * 内置持续 Mode 脚本：警戒护卫（guard）。
 *   - 围绕玩家或指定守卫点巡逻警戒，优先装配副手盾牌与近战武器；
 *   - 遇远程/突袭敌对威胁先举盾格挡，通过引擎门控 `attackHostile` 仅清剿非苦力怕 `hostileMob`；
 *   - 严格守卫安全底线：绝不攻击玩家/盟友/未知/中立生物与苦力怕；低血量或苦力怕靠近时立即后撤避险。
 */

export const meta = {
  name: 'guard',
  description: '围绕玩家或守卫点警戒防卫：可自动装盾格挡并仅驱逐非苦力怕敌对怪物，低血量或遇苦力怕自动避让回撤。',
  params: {
    targetName: {
      type: 'string',
      default: '',
      description: '优先守护的玩家名称；留空则自动守护最近在线玩家或固定守卫点',
    },
    postPosition: {
      type: 'object',
      description: '可选：固定守卫坐标 { x, y, z }；留空则以在线玩家位置为守卫中心',
    },
    guardRadius: {
      type: 'number',
      default: 12,
      description: '主动警戒接战半径（格，4–24）',
    },
    minHp: {
      type: 'number',
      default: 6,
      description: '保命撤退血量下限（<= minHp 时停止追击并后撤举盾，4–16）',
    },
    pollIntervalMs: {
      type: 'number',
      default: 400,
      description: '警戒巡查间隔（毫秒）',
    },
  },
};

const WEAPON_PRIORITY = [
  'netherite_sword',
  'netherite_axe',
  'diamond_sword',
  'diamond_axe',
  'iron_sword',
  'stone_sword',
  'golden_sword',
  'wooden_sword',
  'iron_axe',
  'stone_axe',
  'wooden_axe',
  'trident',
  'mace',
];

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function parsePos(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const z = Number(raw.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x, y, z };
}

function horizDist(a, b) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

async function prepareCombatGear(api, equippedState) {
  if (typeof api.sense.inventory !== 'function') return;
  const inv = await api.sense.inventory();
  if (!inv || !inv.readable || !Array.isArray(inv.items) || api.aborted) return;

  const shieldOffHand = inv.offHandItemName === 'shield';
  const shieldInItems = inv.items.some((it) => it.name === 'shield' && it.count > 0);
  if (shieldOffHand) {
    equippedState.hasShield = true;
  } else if (shieldInItems) {
    const eqShield = await api.actions.equip({ itemName: 'shield', destination: 'off-hand' });
    equippedState.hasShield = Boolean(eqShield && eqShield.ok);
    if (api.aborted) return;
  } else {
    equippedState.hasShield = false;
  }

  for (let i = 0; i < WEAPON_PRIORITY.length; i += 1) {
    const wName = WEAPON_PRIORITY[i];
    if (inv.items.some((it) => it.name === wName && it.count > 0)) {
      if (inv.heldItemName !== wName) {
        await api.actions.equip({ itemName: wName, destination: 'hand' });
      }
      break;
    }
  }
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  const targetName = typeof p.targetName === 'string' ? p.targetName.trim() : '';
  const postPos = parsePos(p.postPosition);
  const guardRadius = clamp(Number(p.guardRadius ?? 12) || 12, 4, 24);
  const explicitMinHp =
    p.minHp !== undefined && p.minHp !== null && Number.isFinite(Number(p.minHp))
      ? clamp(Number(p.minHp), 0, 20)
      : null;
  const minHp = explicitMinHp ?? 6;
  const allowCreeperKite = p.allowCreeperKite === true;
  const pollMs = clamp(Number(p.pollIntervalMs ?? 400) || 400, 150, 2000);

  const gearState = { hasShield: false };
  await prepareCombatGear(api, gearState);

  let attacksIssued = 0;
  let shieldBlocks = 0;
  let retreats = 0;
  let loops = 0;

  while (!api.aborted) {
    loops += 1;
    const vitals = await api.sense.vitals();
    if (api.aborted) break;
    const selfPos = vitals && vitals.position ? vitals.position : null;
    const hp = vitals && typeof vitals.health === 'number' ? vitals.health : null;

    let anchorPos = postPos;
    if (anchorPos === null) {
      const player = await api.sense.findPlayer({
        ...(targetName !== '' ? { name: targetName } : {}),
        maxDistance: 28,
      });
      if (api.aborted) break;
      if (player && player.found && player.position) {
        anchorPos = player.position;
      } else if (selfPos !== null) {
        anchorPos = selfPos;
      }
    }

    const hostilesSnap = await api.sense.nearbyHostiles({
      maxDistance: Math.min(24, guardRadius + 4),
      includeCreepers: true,
    });
    if (api.aborted) break;
    const hostiles = hostilesSnap && Array.isArray(hostilesSnap.hostiles) ? hostilesSnap.hostiles : [];

    // 1. 苦力怕近身优先撤离（若传 allowCreeperKite=true 则允许疾跑击退苦力怕）
    const closeCreeper = allowCreeperKite ? null : hostiles.find((h) => h.isCreeper && h.distance <= 6.5);
    if (closeCreeper) {
      retreats += 1;
      await api.actions.stepBack({ awayFrom: closeCreeper.position, distance: 4 });
      if (api.aborted) break;
      const slept = await api.sleep(pollMs);
      if (!slept || api.aborted) break;
      continue;
    }

    // 2. 低血量严格后撤避战，有盾优先举盾挡伤
    if (hp !== null && hp <= minHp) {
      const nearest = hostiles[0];
      if (nearest) {
        retreats += 1;
        await api.actions.stepBack({ awayFrom: nearest.position, distance: 3.5 });
        if (api.aborted) break;
        if (gearState.hasShield && typeof api.actions.defendWithShield === 'function') {
          const blockRes = await api.actions.defendWithShield({
            holdMs: 550,
            handle: nearest.handle,
          });
          if (blockRes && blockRes.ok) {
            shieldBlocks += 1;
          } else if (blockRes && blockRes.reason === 'missing_shield') {
            gearState.hasShield = false;
          }
          if (api.aborted) break;
        }
      }
      const slept = await api.sleep(Math.max(pollMs, 600));
      if (!slept || api.aborted) break;
      continue;
    }

    // 3. 筛选半径内可安全迎击的非苦力怕敌对怪物
    const targets = hostiles.filter(
      (h) => (allowCreeperKite || !h.isCreeper) && h.withinRadius !== false && h.distance <= guardRadius + 1,
    );
    if (targets.length > 0) {
      let readiness = null;
      if (typeof api.sense.combatReadiness === 'function') {
        readiness = await api.sense.combatReadiness({
          maxDistance: Math.min(24, guardRadius + 4),
          ...(targetName !== '' ? { ownerName: targetName } : {}),
        });
        if (api.aborted) break;
        if (readiness) {
          gearState.hasShield = Boolean(readiness.hasShield);
        }
      }
      if (readiness?.suppressed) {
        if (typeof api.actions.stopMove === 'function') {
          await api.actions.stopMove();
        }
        const slept = await api.sleep(Math.max(pollMs, 500));
        if (!slept || api.aborted) break;
        continue;
      }
      if (readiness?.action === 'retreat') {
        retreats += 1;
        const awayPos = readiness.creeperWithinRedline
          ? (readiness.nearestCreeperPosition ?? readiness.nearestThreatPosition ?? targets[0].position)
          : (readiness.recommendedTarget?.position ?? readiness.nearestThreatPosition ?? targets[0].position);
        await api.actions.stepBack({
          ...(awayPos ? { awayFrom: awayPos } : {}),
          distance: 3.5,
        });
        if (api.aborted) break;
        if (gearState.hasShield && !readiness.creeperWithinRedline && typeof api.actions.defendWithShield === 'function') {
          const blkRetreat = await api.actions.defendWithShield({
            holdMs: 500,
            handle: targets[0].handle,
          });
          if (blkRetreat && blkRetreat.ok) {
            shieldBlocks += 1;
          } else if (blkRetreat && blkRetreat.reason === 'missing_shield') {
            gearState.hasShield = false;
          }
          if (api.aborted) break;
        }
        const slept = await api.sleep(Math.max(pollMs, 500));
        if (!slept || api.aborted) break;
        continue;
      }

      await prepareCombatGear(api, gearState);
      if (api.aborted) break;

      const recHandle = readiness?.recommendedTarget?.handle ?? null;
      const target = (recHandle !== null ? targets.find((t) => t.handle === recHandle) : null) ?? targets[0];
      const effectiveMinHp =
        explicitMinHp !== null
          ? explicitMinHp
          : readiness?.action === 'skirmish_assist'
            ? Math.max(minHp, 8)
            : minHp;
      if (target.isRanged && target.distance > 3.2 && target.distance <= 14 && gearState.hasShield) {
        const blk = await api.actions.defendWithShield({
          holdMs: 350,
          handle: target.handle,
        });
        if (blk && blk.ok) {
          shieldBlocks += 1;
        } else if (blk && blk.reason === 'missing_shield') {
          gearState.hasShield = false;
        }
        if (api.aborted) break;
      }

      if (target.distance > 3.2) {
        await api.actions.follow({
          handle: target.handle,
          distance: 2.3,
          timeoutMs: 2800,
        });
        if (api.aborted) break;
      }

      const atkRes = await api.actions.attackHostile({
        handle: target.handle,
        minHp: effectiveMinHp,
      });
      if (atkRes && atkRes.ok) {
        attacksIssued += 1;
        if (target.isRanged && gearState.hasShield) {
          const postBlock = await api.actions.defendWithShield({
            holdMs: 280,
            handle: target.handle,
          });
          if (postBlock && postBlock.ok) {
            shieldBlocks += 1;
          } else if (postBlock && postBlock.reason === 'missing_shield') {
            gearState.hasShield = false;
          }
        }
      }
      const slept = await api.sleep(260);
      if (!slept || api.aborted) break;
      continue;
    }

    // 4. 周边无威胁：保持在守护锚点安全距离内并间歇巡视与整备副手盾牌
    if (loops % 6 === 0) {
      await prepareCombatGear(api, gearState);
      if (api.aborted) break;
    }
    if (anchorPos !== null && selfPos !== null && horizDist(selfPos, anchorPos) > (postPos ? 3.5 : 6)) {
      await api.actions.moveNear({
        position: anchorPos,
        distance: postPos ? 2.0 : 3.5,
        timeoutMs: 6000,
      });
      if (api.aborted) break;
    } else if (loops % 4 === 0 && selfPos !== null) {
      const angle = (loops / 4) * 1.4;
      await api.actions.lookAt({
        position: {
          x: selfPos.x + Math.cos(angle) * 4,
          y: selfPos.y + 1.5,
          z: selfPos.z + Math.sin(angle) * 4,
        },
      });
      if (api.aborted) break;
    }

    const slept = await api.sleep(pollMs);
    if (!slept || api.aborted) break;
  }

  return {
    ok: true,
    status: 'guard_ended',
    attacksIssued,
    shieldBlocks,
    retreats,
  };
}
