/**
 * 内置行动脚本：低头贴到玩家身边蹭蹭贴贴（陪伴撒娇互动动作，遇危急或急停立即起身让位）。
 */

export const meta = {
  name: 'snuggle_player',
  description: '低头贴到玩家身边蹭蹭贴贴（想黏着对方或撒娇贴贴时可自主使用；遇危急或急停立即抬头让位）。',
  params: {
    targetName: {
      type: 'string',
      required: false,
      default: '',
      description: '想贴贴的玩家名称；留空则自动寻找视野内最近玩家（优先主人）',
    },
    durationMs: {
      type: 'number',
      default: 3500,
      description: '低头贴在身边的时长（毫秒，800–8000，默认 3500）',
    },
    maxDistance: {
      type: 'number',
      default: 24,
      description: '寻人走近贴贴的最大距离（格，4–32，默认 24）',
    },
  },
};

function clampFinite(raw, fallback, min, max) {
  const n = typeof raw === 'number' ? raw : raw === undefined || raw === null ? fallback : Number(raw);
  return Math.min(max, Math.max(min, Number.isFinite(n) ? n : fallback));
}

function isOk(res) {
  return Boolean(res) && res.ok !== false && (!res.outcome || res.outcome === 'success');
}

function dist3(a, b) {
  if (!a || !b) return Infinity;
  return Math.hypot((a.x ?? 0) - (b.x ?? 0), (a.y ?? 0) - (b.y ?? 0), (a.z ?? 0) - (b.z ?? 0));
}

async function resolveTargetPlayer(api, targetName, maxDistance) {
  if (typeof api.sense?.findPlayer !== 'function') return null;
  const res = await api.sense.findPlayer({
    ...(targetName ? { name: targetName } : {}),
    maxDistance,
  });
  return res?.found === true ? res : null;
}

async function tryOpenDoorAhead(api, preferNear) {
  if (
    typeof api.sense?.findUtilityBlock !== 'function' ||
    typeof api.actions?.activateBlock !== 'function'
  ) {
    return false;
  }
  try {
    const door = await api.sense.findUtilityBlock({
      kind: 'door',
      maxDistance: 8,
      onlyClosed: true,
      onlyInteractable: true,
      ...(preferNear ? { preferNear } : {}),
    });
    if (!door || door.found !== true || !door.position) return false;
    if (typeof door.distance === 'number' && door.distance > 3.5 && typeof api.actions?.moveNear === 'function') {
      await api.actions.moveNear({
        position: {
          x: door.position.x + 0.5,
          y: door.position.y,
          z: door.position.z + 0.5,
        },
        distance: 2.6,
        verticalTolerance: 1.5,
        timeoutMs: 3000,
      });
      if (api.aborted) return false;
    }
    const act = await api.actions.activateBlock({
      position: door.position,
      desiredState: 'open',
    });
    return isOk(act);
  } catch {
    return false;
  }
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  const targetName = String(
    p.targetName ?? p.playerName ?? p.player ?? p.target ?? p.name ?? '',
  ).trim();
  const rawDur =
    p.durationMs ??
    p.duration ??
    (Number.isFinite(Number(p.seconds)) && Number(p.seconds) > 0 ? Number(p.seconds) * 1000 : 3500);
  const durationMs = Math.floor(clampFinite(rawDur, 3500, 800, 8000));
  const maxDistance = clampFinite(p.maxDistance, 24, 4, 32);

  let player = await resolveTargetPlayer(api, targetName, maxDistance);
  if (api.aborted) return { ok: false, outcome: 'interrupted', reason: 'aborted' };
  if (!player || !player.position) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'player_not_found',
      detail: targetName ? `附近未发现玩家 ${targetName}` : '附近未发现可贴贴的玩家',
    };
  }
  if (player.isSpectator === true) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'player_is_spectator',
      targetName: player.name,
      detail: `玩家 ${player.name} 当前处于旁观模式，无法低头贴过去`,
    };
  }

  try {
    const initialDist =
      typeof player.distance === 'number' && Number.isFinite(player.distance)
        ? player.distance
        : Infinity;

    if (initialDist > 2.0 && typeof api.actions?.moveNear === 'function') {
      let mv = await api.actions.moveNear({
        position: player.position,
        distance: 1.4,
        verticalTolerance: 1.5,
        allowOpenDoors: true,
        timeoutMs: 10000,
      });
      if (api.aborted) return { ok: false, outcome: 'interrupted', reason: 'aborted' };
      const mvReason = String(mv?.reason ?? '');
      if (!isOk(mv) && (mvReason === 'no_path' || mvReason === 'obstacle_in_path')) {
        const opened = await tryOpenDoorAhead(api, player.position);
        if (api.aborted) return { ok: false, outcome: 'interrupted', reason: 'aborted' };
        if (opened) {
          mv = await api.actions.moveNear({
            position: player.position,
            distance: 1.4,
            verticalTolerance: 1.5,
            allowOpenDoors: true,
            timeoutMs: 8000,
          });
          if (api.aborted) return { ok: false, outcome: 'interrupted', reason: 'aborted' };
        }
      }

      const refreshed = await resolveTargetPlayer(api, player.name ?? targetName, maxDistance);
      if (api.aborted) return { ok: false, outcome: 'interrupted', reason: 'aborted' };
      if (!refreshed || !refreshed.position) {
        return {
          ok: false,
          outcome: 'failure',
          reason: 'player_lost',
          targetName: player.name,
        };
      }
      if (refreshed.isSpectator === true) {
        return {
          ok: false,
          outcome: 'failure',
          reason: 'player_is_spectator',
          targetName: refreshed.name,
        };
      }
      player = refreshed;

      if (typeof player.distance === 'number' && player.distance > 3.8) {
        await api.actions.moveNear({
          position: player.position,
          distance: 1.3,
          verticalTolerance: 1.5,
          allowOpenDoors: true,
          timeoutMs: 5000,
        });
        if (api.aborted) return { ok: false, outcome: 'interrupted', reason: 'aborted' };
        const postChase = await resolveTargetPlayer(api, player.name ?? targetName, maxDistance);
        if (postChase?.position) player = postChase;
      }
    }

    const finalDist =
      typeof player.distance === 'number' && Number.isFinite(player.distance)
        ? player.distance
        : typeof api.sense?.vitals === 'function'
          ? dist3((await api.sense.vitals())?.position, player.position)
          : 0;
    if (finalDist > 4.0) {
      return {
        ok: false,
        outcome: 'failure',
        reason: 'too_far_to_snuggle',
        targetName: player.name,
        distance: Number(finalDist.toFixed(2)),
      };
    }

    if (typeof api.actions?.emote !== 'function') {
      return {
        ok: false,
        outcome: 'failure',
        reason: 'emote_unavailable',
        targetName: player.name,
      };
    }

    api.log(`低头贴到 ${player.name} 身边蹭了蹭`);
    const emRes = await api.actions.emote({
      kind: 'snuggle',
      ...(player.handle ? { handle: player.handle } : {}),
      ...(player.position ? { position: player.position } : {}),
      durationMs,
    });
    if (api.aborted || emRes?.outcome === 'interrupted') {
      return {
        ok: false,
        outcome: 'interrupted',
        reason: String(emRes?.reason ?? 'aborted'),
        targetName: player.name,
      };
    }
    if (!isOk(emRes)) {
      return {
        ok: false,
        outcome: 'failure',
        reason: String(emRes?.reason ?? 'snuggle_failed'),
        targetName: player.name,
      };
    }

    return {
      ok: true,
      outcome: 'success',
      targetName: player.name,
      durationMs,
      snuggled: true,
    };
  } finally {
    if (!api.aborted && typeof api.actions?.stopMove === 'function') {
      try {
        await api.actions.stopMove();
      } catch {
        // ignore stop errors
      }
    }
  }
}
