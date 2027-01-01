export const meta = {
  name: 'interact_block',
  description: '开关指定位置的木门/铜门/栅栏门/活板门/按钮/拉杆，交互敲钟/音符盒/唱片机退唱片/堆肥桶/讲台/炼药锅，或向告示牌（*_sign/*_hanging_sign）写入正面/背面文字；未指定坐标则自动查找 8 格内最近的门。',
  params: {
    position: {
      type: 'object',
      description: '目标方块坐标 { x, y, z }',
    },
    x: {
      type: 'number',
      description: '目标 X 坐标（可选替代 position）',
    },
    y: {
      type: 'number',
      description: '目标 Y 坐标（可选替代 position）',
    },
    z: {
      type: 'number',
      description: '目标 Z 坐标（可选替代 position）',
    },
    desiredState: {
      type: 'string',
      description: '期望门状态：open | closed | toggle（默认 toggle；兼容 state/action 别名及 close）',
    },
    text: {
      type: 'string',
      description: '可选：写入告示牌的文字（最多 4 行、每行最多 45 字符，多行用 \\n 分隔；兼容 signText 别名）',
    },
    backText: {
      type: 'string',
      description: '可选：写入告示牌背面的文字（最多 4 行、每行最多 45 字符）',
    },
    back: {
      type: 'boolean',
      default: false,
      description: '可选：传入 text/signText 时是否写到告示牌背面（默认 false 写正面）',
    },
  },
};

const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');
const MAX_SIGN_LINES = 4;
const MAX_SIGN_LINE_LENGTH = 45;

function toFiniteCoordNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function precheckSignWriteText(raw) {
  let textStr;
  if (typeof raw === 'string') {
    textStr = raw;
  } else if (Array.isArray(raw)) {
    if (!raw.every((line) => typeof line === 'string')) {
      return { ok: false, reason: 'invalid_sign_text', detail: '告示牌文字数组元素必须全部为字符串' };
    }
    textStr = raw.join('\n');
  } else {
    return { ok: false, reason: 'invalid_sign_text', detail: '告示牌文字必须为字符串或字符串数组' };
  }
  const normalized = textStr.replace(/\r\n?/g, '\n').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '');
  const lines = normalized.split('\n');
  if (lines.length > MAX_SIGN_LINES) {
    return { ok: false, reason: 'sign_too_many_lines', detail: `告示牌最多支持 ${MAX_SIGN_LINES} 行文字（当前 ${lines.length} 行）` };
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].length > MAX_SIGN_LINE_LENGTH) {
      return { ok: false, reason: 'sign_line_too_long', detail: `告示牌第 ${i + 1} 行超过 ${MAX_SIGN_LINE_LENGTH} 字符上限` };
    }
  }
  return { ok: true, text: normalized };
}

function parseTargetCoord(raw) {
  if (Array.isArray(raw) && raw.length >= 3) {
    const x = toFiniteCoordNum(raw[0]);
    const y = toFiniteCoordNum(raw[1]);
    const z = toFiniteCoordNum(raw[2]);
    if (x !== null && y !== null && z !== null) {
      return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
    }
    return null;
  }
  if (typeof raw === 'string') {
    const m = raw.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (m) {
      return { x: Math.floor(Number(m[1])), y: Math.floor(Number(m[2])), z: Math.floor(Number(m[3])) };
    }
    return null;
  }
  if (raw && typeof raw === 'object') {
    const x = toFiniteCoordNum(raw.x);
    const y = toFiniteCoordNum(raw.y);
    const z = toFiniteCoordNum(raw.z);
    if (x !== null && y !== null && z !== null) {
      return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
    }
  }
  return null;
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  const hasPrimaryText = p.text !== undefined || p.signText !== undefined;
  const hasBackText = p.backText !== undefined;
  const isSignWrite = hasPrimaryText || hasBackText;

  if (!isSignWrite && typeof api.actions.activateBlock !== 'function') {
    return { ok: false, outcome: 'failure', reason: 'activate_block_unavailable' };
  }
  if (isSignWrite && typeof api.actions.updateSignBlock !== 'function') {
    return { ok: false, outcome: 'failure', reason: 'update_sign_unavailable' };
  }

  const hasExplicitCoord =
    p.position !== undefined || p.target !== undefined || p.x !== undefined || p.y !== undefined || p.z !== undefined;
  const xyzX = toFiniteCoordNum(p.x);
  const xyzY = toFiniteCoordNum(p.y);
  const xyzZ = toFiniteCoordNum(p.z);
  let target =
    parseTargetCoord(p.position) ??
    (xyzX !== null && xyzY !== null && xyzZ !== null
      ? { x: Math.floor(xyzX), y: Math.floor(xyzY), z: Math.floor(xyzZ) }
      : null) ??
    parseTargetCoord(p.target);

  if (hasExplicitCoord && !target) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'invalid_position',
      detail: '传入的目标坐标 position / target / x,y,z 格式无效',
    };
  }

  if (!target && !isSignWrite && typeof api.sense.findUtilityBlock === 'function') {
    const found = await api.sense.findUtilityBlock({ kind: 'door', maxDistance: 8 });
    if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
    if (found?.found && found.position) {
      target = { x: Math.floor(found.position.x), y: Math.floor(found.position.y), z: Math.floor(found.position.z) };
    }
  }

  if (!target) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'no_target_block',
      detail: isSignWrite
        ? '写入告示牌文字必须提供目标坐标 position / x,y,z'
        : '未提供门坐标且 8 格内未发现可交互门',
    };
  }

  const primaryText = isSignWrite && hasPrimaryText ? (p.text !== undefined ? p.text : p.signText) : undefined;
  const writePrimaryToBack = p.back === true && !hasBackText;
  if (isSignWrite) {
    if (hasPrimaryText) {
      const checkFront = precheckSignWriteText(primaryText);
      if (!checkFront.ok) {
        return { ok: false, outcome: 'failure', reason: checkFront.reason, detail: checkFront.detail, position: target };
      }
    }
    if (hasBackText) {
      const checkBack = precheckSignWriteText(p.backText);
      if (!checkBack.ok) {
        return { ok: false, outcome: 'failure', reason: checkBack.reason, detail: checkBack.detail, position: target };
      }
    }
  }

  const v = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
  if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
  if (v?.position && typeof api.actions.moveNear === 'function') {
    const d = Math.hypot(v.position.x - (target.x + 0.5), v.position.y - target.y, v.position.z - (target.z + 0.5));
    if (d > 3.2) {
      const mv = await api.actions.moveNear({ position: target, distance: 2.5, timeoutMs: 8000 });
      if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
      if (!isOk(mv)) {
        return { ok: false, outcome: 'failure', reason: mv?.reason || 'move_failed', position: target };
      }
    }
  }

  if (isSignWrite) {
    let lastRes = null;
    let frontUpdated = false;
    let backUpdated = false;
    if (hasPrimaryText) {
      const res = await api.actions.updateSignBlock({
        position: target,
        text: primaryText,
        back: writePrimaryToBack,
      });
      if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
      if (!isOk(res)) {
        return {
          ok: false,
          outcome: 'failure',
          reason: res?.reason || 'update_sign_failed',
          ...(res?.detail ? { detail: res.detail } : {}),
          position: target,
        };
      }
      lastRes = res;
      if (writePrimaryToBack) backUpdated = true;
      else frontUpdated = true;
    }
    if (hasBackText) {
      const res = await api.actions.updateSignBlock({
        position: target,
        text: p.backText,
        back: true,
      });
      if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
      if (!isOk(res)) {
        return {
          ok: false,
          outcome: 'failure',
          reason: res?.reason || 'update_sign_failed',
          ...(res?.detail ? { detail: res.detail } : {}),
          position: target,
          ...(frontUpdated ? { frontUpdated: true } : {}),
        };
      }
      lastRes = res;
      backUpdated = true;
    }
    return {
      ok: true,
      outcome: 'success',
      status: 'sign_updated',
      signUpdated: true,
      position: target,
      blockName: lastRes?.blockName ?? null,
      back: backUpdated && !frontUpdated,
      ...(frontUpdated ? { frontUpdated: true } : {}),
      ...(backUpdated ? { backUpdated: true } : {}),
    };
  }

  let desiredState = 'toggle';
  for (const raw of [p.desiredState, p.state, p.action]) {
    if (typeof raw !== 'string') continue;
    const s = raw.trim().toLowerCase();
    if (s === 'open') { desiredState = 'open'; break; }
    if (s === 'close' || s === 'closed') { desiredState = 'closed'; break; }
  }

  const actRes = await api.actions.activateBlock({ position: target, desiredState });
  if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
  if (!isOk(actRes)) {
    return {
      ok: false,
      outcome: 'failure',
      reason: actRes?.reason || 'activate_failed',
      ...(typeof actRes?.detail === 'string' && actRes.detail !== '' ? { detail: actRes.detail } : {}),
      position: target,
    };
  }

  return {
    ok: true,
    outcome: 'success',
    status: 'interacted',
    position: target,
    blockName: actRes?.blockName ?? null,
    open: actRes?.open ?? null,
    changed: actRes?.changed ?? null,
  };
}
