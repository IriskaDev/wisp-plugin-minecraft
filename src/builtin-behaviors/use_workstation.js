export const meta = {
  name: 'use_workstation',
  description: '使用七种功能工作站：制图台（扩图/复制/锁图）、附魔台（查看三槽/附魔）、砂轮（去附魔/修复）、酿造台（查看/装填/取出）、切石机（按配方切割）、锻造台（1.21.1 四槽升级/纹饰）、织布机（旗帜图案）。',
  params: {
    station: {
      type: 'string',
      required: true,
      description: '工作站名或中文别名：cartography_table/制图台、enchanting_table/附魔台、grindstone/砂轮、brewing_stand/酿造台、stonecutter/切石机、smithing_table/锻造台、loom/织布机',
    },
    mode: {
      type: 'string',
      default: '',
      description: '操作模式（制图台 expand/clone/lock；附魔台 inspect/enchant；砂轮 disenchant/repair；酿造台 inspect/load/take；切石机 cut；锻造台 upgrade/trim；织布机 pattern）',
    },
    position: {
      type: 'object',
      description: '可选：工作站坐标 { x, y, z }；留空自动查找附近对应工作站',
    },
    itemName: {
      type: 'string',
      default: '',
      description: '主输入物品 ID（地图/待附魔装备/药水瓶/石材/待升级装备/旗帜等）',
    },
    secondItem: {
      type: 'string',
      default: '',
      description: '副输入物品 ID（制图台材料/砂轮第二件/酿造原料/锻造矿锭或晶体/染料等）',
    },
    thirdItem: {
      type: 'string',
      default: '',
      description: '第三输入物品 ID（锻造台模板/织布机旗帜图案/酿造燃料烈焰粉）',
    },
    wantOutput: {
      type: 'string',
      default: '',
      description: '可选：切石机期望产出物品 ID（如 stone_brick_stairs）',
    },
    choice: {
      type: 'number',
      description: '可选：附魔槽位（0/1/2）或切石机配方索引',
    },
    patternIndex: {
      type: 'number',
      description: '可选：织布机图案索引',
    },
    count: {
      type: 'number',
      default: 1,
      description: '操作数量或装瓶上限（1–64，默认 1）',
    },
    takeAll: {
      type: 'boolean',
      default: false,
      description: '酿造台 take 模式是否一并取回原料槽（默认 false）',
    },
    searchRadius: {
      type: 'number',
      default: 20,
      description: '未指定坐标时自动搜索半径（格，4–32，默认 20）',
    },
  },
};

const STATION_ALIASES = {
  制图台: 'cartography_table',
  cartography: 'cartography_table',
  cartography_table: 'cartography_table',
  附魔台: 'enchanting_table',
  enchant: 'enchanting_table',
  enchanting: 'enchanting_table',
  enchanting_table: 'enchanting_table',
  砂轮: 'grindstone',
  grindstone: 'grindstone',
  酿造台: 'brewing_stand',
  brew: 'brewing_stand',
  brewing: 'brewing_stand',
  brewing_stand: 'brewing_stand',
  切石机: 'stonecutter',
  stonecutter: 'stonecutter',
  锻造台: 'smithing_table',
  smithing: 'smithing_table',
  smithing_table: 'smithing_table',
  织布机: 'loom',
  loom: 'loom',
};

const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');
const norm = (s) => (typeof s === 'string' ? s.trim().toLowerCase().replace(/^minecraft:/, '') : '');

function parsePos(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const z = Number(raw.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  if (typeof api.actions.useWorkstation !== 'function') {
    return { ok: false, outcome: 'failure', reason: 'use_workstation_unavailable' };
  }

  const rawStation = typeof p.station === 'string' ? p.station.trim() : '';
  const station = STATION_ALIASES[rawStation] ?? STATION_ALIASES[norm(rawStation)] ?? '';
  if (!station) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'unsupported_workstation',
      detail: '支持 cartography_table/制图台、enchanting_table/附魔台、grindstone/砂轮、brewing_stand/酿造台、stonecutter/切石机、smithing_table/锻造台、loom/织布机',
    };
  }

  const searchRadius = Math.max(4, Math.min(32, Number(p.searchRadius ?? 20) || 20));
  let pos = parsePos(p.position);
  if (!pos && typeof api.sense.findUtilityBlock === 'function') {
    const f = await api.sense.findUtilityBlock({ kind: station, maxDistance: searchRadius });
    if (f?.found && f.position) pos = parsePos(f.position);
  }
  if (!pos) {
    return { ok: false, outcome: 'failure', reason: 'workstation_not_found', detail: `附近 ${searchRadius} 格内没有找到 ${station}` };
  }

  if (typeof api.actions.moveNear === 'function') {
    const v = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
    const d = v?.position
      ? Math.hypot(v.position.x - (pos.x + 0.5), v.position.y - (pos.y + 0.5), v.position.z - (pos.z + 0.5))
      : 99;
    if (d > 3.6) {
      await api.actions.moveNear({
        position: { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 },
        distance: 2.6,
        timeoutMs: 10000,
      });
      if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
    }
  }

  const res = await api.actions.useWorkstation({
    station,
    position: pos,
    ...(typeof p.mode === 'string' && p.mode.trim() !== '' ? { mode: p.mode.trim().toLowerCase() } : {}),
    ...(p.itemName ? { itemName: norm(p.itemName) } : {}),
    ...(p.secondItem ? { secondItem: norm(p.secondItem) } : {}),
    ...(p.thirdItem ? { thirdItem: norm(p.thirdItem) } : {}),
    ...(p.wantOutput ? { wantOutput: norm(p.wantOutput) } : {}),
    ...(Number.isInteger(Number(p.choice)) && p.choice !== undefined && p.choice !== null && p.choice !== '' ? { choice: Math.floor(Number(p.choice)) } : {}),
    ...(Number.isInteger(Number(p.patternIndex)) && p.patternIndex !== undefined && p.patternIndex !== null && p.patternIndex !== '' ? { patternIndex: Math.floor(Number(p.patternIndex)) } : {}),
    count: Math.max(1, Math.min(64, Math.floor(Number(p.count ?? 1) || 1))),
    takeAll: p.takeAll === true,
  });

  return isOk(res)
    ? { ok: true, outcome: 'success', ...res }
    : { ok: false, outcome: res?.outcome || 'failure', reason: res?.reason || 'workstation_failed', ...(res?.detail ? { detail: res.detail } : {}) };
}
