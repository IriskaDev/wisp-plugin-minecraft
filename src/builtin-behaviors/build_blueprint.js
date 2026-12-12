export const meta = {
  name: 'build_blueprint',
  description: '按持久化蓝图 ID 执行实景 Diff 建造/续建/受损修补：支持房屋与农田基建（自动跳过完好格、清理杂草与阻挡物、按地基→地板/水源→补土开垦耕地→墙/围栏→外到内屋顶→家具火把→门/栅栏门施工，不碰已种作物），并在多轮回填后重新体检完整率。',
  params: {
    id: { type: 'string', required: true, description: '蓝图 ID（通过 mc_blueprint design/list 规划或查询）' },
    maxPasses: { type: 'number', default: 3, description: '缺格多轮回填最大轮数（1–5，默认 3）' },
    autoCraftDoor: { type: 'boolean', default: true, description: '缺木门且背包有足够木板时是否自动合成木门（默认 true）' },
    allowSubstituteMaterials: { type: 'boolean', default: true, description: '主材不足时是否允许同类建材替代，如其他木板或石料（默认 true）' },
    allowAnyWoodTone: { type: 'boolean', default: false, description: '是否允许跨木料色系自由混拼替代（默认 false）' },
    allowPartial: { type: 'boolean', default: true, description: '材料不足以一次完工时是否先尽量建造并保存进度（默认 true）' },
    clearObstacles: { type: 'boolean', default: true, description: '施工前是否自动清理占住门洞或设计格的非保护杂物（默认 true）' },
  },
};
const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');
const cleanName = (v) => (typeof v === 'string' ? v.trim().toLowerCase().replace(/^minecraft:/, '') : '');
const STONE_LIKE = new Set('cobblestone,cobbled_deepslate,stone_bricks,stone,andesite,diorite,granite,tuff,deepslate,bricks,sandstone,red_sandstone,blackstone,netherrack,smooth_stone,mossy_cobblestone,mossy_stone_bricks,cracked_stone_bricks,chiseled_stone_bricks'.split(','));
const WOOD_SPECIES = new Set('oak,spruce,birch,jungle,acacia,dark_oak,mangrove,cherry,pale_oak,bamboo,bamboo_mosaic,crimson,warped'.split(','));
const WOOD_TONE_BY_SPECIES = { dark_oak: 'dark', spruce: 'dark', oak: 'warm', jungle: 'warm', acacia: 'warm', birch: 'light', pale_oak: 'light', bamboo: 'light', bamboo_mosaic: 'light', mangrove: 'red', cherry: 'red', crimson: 'red', warped: 'cyan' };
const extractWoodSpecies = (raw) => {
  let base = cleanName(raw);
  if (!base) return '';
  if (base.startsWith('stripped_')) base = base.slice(9);
  for (const sfx of ['_planks', '_stairs', '_slab', '_log', '_wood', '_stem', '_hyphae', '_block']) {
    if (base.endsWith(sfx)) { const sp = base.slice(0, -sfx.length); if (WOOD_SPECIES.has(sp)) return sp; }
  }
  return '';
};
const sameWoodTone = (a, b) => {
  const ca = cleanName(a), cb = cleanName(b);
  if (ca === cb) return true;
  const ta = WOOD_TONE_BY_SPECIES[extractWoodSpecies(ca)], tb = WOOD_TONE_BY_SPECIES[extractWoodSpecies(cb)];
  return Boolean(ta && ta === tb);
};
const UTILITY_EXACT = new Set('crafting_table,furnace,blast_furnace,smoker,chest,trapped_chest,barrel,anvil,enchanting_table,brewing_stand,lectern,loom,smithing_table,stonecutter,grindstone,cartography_table,composter,cauldron,bell'.split(','));
const DIRT_LIKE = new Set('dirt,grass_block,dirt_path,coarse_dirt,rooted_dirt,podzol,mycelium'.split(','));
const FOLIAGE = new Set('short_grass,tall_grass,grass,fern,large_fern,dead_bush,snow,dandelion,poppy,azure_bluet,oxeye_daisy,cornflower,lily_of_the_valley,pink_petals,vine,sugar_cane,bush,firefly_bush,leaf_litter,wildflowers,short_dry_grass,tall_dry_grass,moss_carpet,sweet_berry_bush,cobweb,glow_lichen,hanging_roots,bamboo_sapling,red_mushroom,brown_mushroom'.split(','));
const hasAxialNeighbor = (t, set) => t.axis === 'x' ? set.has(`${t.x - 1},${t.y},${t.z}`) || set.has(`${t.x + 1},${t.y},${t.z}`) : t.axis === 'z' ? set.has(`${t.x},${t.y},${t.z - 1}`) || set.has(`${t.x},${t.y},${t.z + 1}`) : false;
const isFoliage = (n) => Boolean(n) && (FOLIAGE.has(n) || n.endsWith('_leaves') || n.endsWith('_sapling'));
const isDoorName = (n) => n === 'wooden_door' || (n.endsWith('_door') && n !== 'iron_door');
const isFenceName = (n) => n === 'fence' || (n.endsWith('_fence') && !n.endsWith('_fence_gate'));
const isFenceGateName = (n) => n === 'fence_gate' || n.endsWith('_fence_gate');
const isBedName = (n) => n === 'bed' || n.endsWith('_bed');
const isTorchName = (n) => n === 'torch' || n === 'soul_torch' || n === 'wall_torch' || n === 'soul_wall_torch';
const isHoeName = (n) => n.endsWith('_hoe');
const isLogName = (n) => n.endsWith('_log') || n.endsWith('_stem') || n.endsWith('_wood') || n.endsWith('_hyphae') || n === 'bamboo_block' || n === 'stripped_bamboo_block';
const isGlassLike = (n) => n === 'glass' || n === 'tinted_glass' || n.endsWith('_stained_glass') || n.endsWith('_glass_pane') || n === 'glass_pane';
const isWoodStairs = (n) => n.endsWith('_stairs') && WOOD_SPECIES.has(n.slice(0, -7));
const isStoneStairs = (n) => n.endsWith('_stairs') && !isWoodStairs(n);
const isWoodSlab = (n) => n.endsWith('_slab') && WOOD_SPECIES.has(n.slice(0, -5));
const isStoneSlab = (n) => n.endsWith('_slab') && !isWoodSlab(n);
const isDirtLike = (n) => DIRT_LIKE.has(n);
const hDist = (a, b) => Math.hypot(a.x - (b.x + 0.5), a.z - (b.z + 0.5));
const eyeDist = (a, b) => Math.hypot(a.x - (b.x + 0.5), a.y + 1.62 - (b.y + 0.5), a.z - (b.z + 0.5));
const overlapsSelf = (sp, t) => Boolean(sp) && sp.x - 0.35 < t.x + 1 && sp.x + 0.35 > t.x && sp.y < t.y + 1 && sp.y + 1.8 > t.y && sp.z - 0.35 < t.z + 1 && sp.z + 0.35 > t.z;
const posKey = (p) => `${p.x},${p.y},${p.z}`;
const occupiedName = (res) => { const m = /目标位置不是空气（([^）]+)）/.exec(`${res?.reason || ''} ${res?.detail || ''}`); return m && m[1] ? cleanName(m[1]) : ''; };
const doorAboveOccupied = (res) => { const m = /门上方格不是空气（([^）]+)）/.exec(`${res?.reason || ''} ${res?.detail || ''}`); return m && m[1] ? cleanName(m[1]) : ''; };
async function readInvCounts(api) {
const counts = new Map();
if (typeof api.sense.inventory !== 'function') return { readable: false, counts };
try {
const inv = await api.sense.inventory();
if (!inv || inv.readable !== true || !Array.isArray(inv.items)) return { readable: false, counts };
for (const it of inv.items) {
if (!it || typeof it.name !== 'string') continue;
const n = cleanName(it.name), c = Number(it.count ?? 0);
if (n && Number.isFinite(c) && c > 0) counts.set(n, (counts.get(n) || 0) + Math.floor(c));
}
return { readable: true, counts };
} catch { return { readable: false, counts }; }
}
function resolveGroup(spec) {
const w = cleanName(spec.itemName), raw = spec.acceptGroup;
if (raw && raw !== 'any_solid') return raw;
if (spec.role === 'water' || w === 'water' || w === 'flowing_water') return 'water';
if (spec.role === 'farmland' || w === 'farmland') return 'farmland';
if (spec.role === 'fence_gate' || isFenceGateName(w)) return 'fence_gate';
if (spec.role === 'fence' || isFenceName(w)) return 'fence';
if (spec.role === 'door' || isDoorName(w)) return 'door';
if (w === 'lantern' || w === 'soul_lantern') return 'exact';
if (spec.role === 'torch' || isTorchName(w)) return 'torch';
if (isBedName(w)) return 'bed';
if (UTILITY_EXACT.has(w)) return 'exact';
if (isGlassLike(w)) return 'glass';
if (w.endsWith('_stairs')) return isWoodStairs(w) ? 'wood_stairs' : 'stone_stairs';
if (w.endsWith('_slab')) return isWoodSlab(w) ? 'wood_slab' : 'stone_slab';
if (isLogName(w)) return 'log';
if (w.endsWith('_planks')) return 'planks';
if (STONE_LIKE.has(w)) return 'stone_like';
if (spec.role === 'foundation' || spec.role === 'floor') return 'any_solid';
return 'exact';
}
function takeMaterial(counts, spec, allowSub, allowAnyTone = false) {
const want = cleanName(spec.itemName);
const dec = (k) => { const cur = counts.get(k) || 0; if (cur <= 0) return ''; counts.set(k, cur - 1); return k; };
if (want && dec(want)) return want;
if (!allowSub) return '';
const grp = resolveGroup(spec);
const pick = (pred) => {
let best = '', bestC = -1;
for (const [k, v] of counts.entries()) if (v > 0 && pred(k) && v > bestC) { best = k; bestC = v; }
return best ? dec(best) : '';
};
if (grp === 'door') return pick(isDoorName);
if (grp === 'fence_gate') return pick(isFenceGateName);
if (grp === 'fence') return pick(isFenceName);
if (grp === 'bed') return pick(isBedName);
if (grp === 'torch') return pick(isTorchName);
if (grp === 'planks') return pick((n) => n.endsWith('_planks') && (allowAnyTone || sameWoodTone(n, want)));
if (grp === 'stone_like') return pick((n) => STONE_LIKE.has(n));
if (grp === 'wood_stairs') return pick((n) => isWoodStairs(n) && (allowAnyTone || sameWoodTone(n, want)));
if (grp === 'stone_stairs') return pick(isStoneStairs);
if (grp === 'wood_slab') return pick((n) => isWoodSlab(n) && (allowAnyTone || sameWoodTone(n, want)));
if (grp === 'stone_slab') return pick(isStoneSlab);
if (grp === 'log') return pick((n) => isLogName(n) && (allowAnyTone || sameWoodTone(n, want)));
if (grp === 'glass') return pick(isGlassLike);
if (grp === 'any_solid') {
const allowDirt = spec.role === 'foundation' || isDirtLike(want);
return pick((n) => n.endsWith('_planks') || STONE_LIKE.has(n) || isLogName(n) || (allowDirt && isDirtLike(n)));
}
return '';
}
function findHoeInInv(counts) { for (const [k, v] of counts.entries()) if (v > 0 && isHoeName(k)) return k; return ''; }
function chooseCraftableHoe(counts) {
const cobble = counts.get('cobblestone') || 0, sticks = counts.get('stick') || 0;
let planks = 0, logs = 0;
for (const [k, v] of counts.entries()) { if (v > 0) { if (k.endsWith('_planks')) planks += v; else if (isLogName(k)) logs += v; } }
if (cobble >= 2 && (sticks >= 2 || planks >= 2 || logs >= 1)) return 'stone_hoe';
if ((planks >= 2 && (sticks >= 2 || planks >= 4 || logs >= 1)) || logs >= 2) return 'wooden_hoe';
return '';
}
function chooseCraftableDoor(counts, prefDoor) {
const p = isDoorName(prefDoor) ? `${prefDoor.slice(0, -5)}_planks` : '';
if (p && (counts.get(p) || 0) >= 6) return prefDoor;
for (const [k, v] of counts.entries()) if (k.endsWith('_planks') && v >= 6) return `${k.slice(0, -7)}_door`;
return '';
}
function equivPlanks(counts, sp) {
if (!sp || sp === 'bamboo_mosaic') return 0;
let tot = counts.get(`${sp}_planks`) || 0;
const sum = (keys) => keys.reduce((s, k) => s + (counts.get(k) || 0), 0);
if (sp === 'bamboo') tot += sum(['bamboo_block', 'stripped_bamboo_block']) * 2;
else if (sp === 'crimson' || sp === 'warped') tot += sum([`${sp}_stem`, `stripped_${sp}_stem`, `${sp}_hyphae`]) * 4;
else tot += sum([`${sp}_log`, `stripped_${sp}_log`, `${sp}_wood`, `stripped_${sp}_wood`]) * 4;
return tot;
}
function chooseCraftableStairs(counts, prefStairs, allowSub, allowAnyTone = false) {
if (isWoodStairs(prefStairs)) {
const eq = equivPlanks(counts, prefStairs.slice(0, -7));
if (eq >= 6) return { itemName: prefStairs, maxCraftable: Math.floor(eq / 6) * 4 };
}
if (!allowSub) return null;
const wantTone = allowAnyTone ? '' : (WOOD_TONE_BY_SPECIES[extractWoodSpecies(prefStairs)] || '');
for (const sp of WOOD_SPECIES) {
if (sp === 'bamboo_mosaic') continue;
if (wantTone && WOOD_TONE_BY_SPECIES[sp] !== wantTone) continue;
const eq = equivPlanks(counts, sp);
if (eq >= 6) return { itemName: `${sp}_stairs`, maxCraftable: Math.floor(eq / 6) * 4 };
}
return null;
}
const takeSup=(c,r)=>{const o=(r==='water_basin_floor'||r==='water_basin_wall')?['dirt','cobblestone','cobbled_deepslate','stone','andesite','diorite','granite']:['dirt','cobblestone','cobbled_deepslate','stone','oak_planks','spruce_planks','birch_planks'];for(const n of o){const v=c.get(n)||0;if(v>0){c.set(n,v-1);return n;}}for(const[k,v]of c.entries())if(v>0&&(isDirtLike(k)||STONE_LIKE.has(k)||k.endsWith('_planks'))){c.set(k,v-1);return k;}return '';};
const EMPTY_LIQ=new Set(['air','cave_air','void_air','water','flowing_water','lava','flowing_lava']);
const SUP_ROLES=new Set(['foundation','floor','farmland','wall','door','fence','fence_gate']);
const ROLE_STAGE = { foundation: 0, floor: 0, water: 0, farmland: 0, wall: 1, fence: 1, roof: 2, window: 2, torch: 3, furnishing: 3, door: 4, fence_gate: 4 };
const CARDINAL = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
const hasCardinal = (t, set) => CARDINAL.some(([dx, dy, dz]) => set.has(`${t.x + dx},${t.y + dy},${t.z + dz}`));
function groupBatches(missing) {
const m = new Map();
for (const t of missing) {
const st = ROLE_STAGE[t.role] ?? 2, k = `${st}:${t.y}`;
let b = m.get(k);
if (!b) { b = { stage: st, y: t.y, items: [] }; m.set(k, b); }
b.items.push(t);
}
return [...m.values()].sort((a, b) => a.stage - b.stage || a.y - b.y);
}
function finiteNonNeg(v) {
const n = Number(v);
return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}
const MAX_REPORT_SAMPLES = 8;
function toSampleItem(entry, isWrong) {
  if (!entry || typeof entry !== 'object') return null;
  const x = Number(entry.x), y = Number(entry.y), z = Number(entry.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  const expected = String(entry.expected ?? entry.itemName ?? '').trim();
  const sample = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z), expected };
  if (typeof entry.actual === 'string' && entry.actual.trim() !== '') {
    sample.actual = entry.actual.trim();
  }
  if (isWrong && entry.mismatchKind === 'orientation') {
    sample.mismatchKind = 'orientation';
  }
  return sample;
}
function summarizeReportSamples(report, isComplete = false) {
  if (isComplete || !report || typeof report !== 'object') return {};
  const wrongRaw = Array.isArray(report.wrongBlocks) ? report.wrongBlocks : [];
  const wrongKeys = new Set();
  const wrongSamples = [];
  for (const w of wrongRaw) {
    const item = toSampleItem(w, true);
    if (!item) continue;
    wrongKeys.add(posKey(item));
    if (wrongSamples.length < MAX_REPORT_SAMPLES) wrongSamples.push(item);
  }
  const missingSource = Array.isArray(report.missingAirDetails) && report.missingAirDetails.length > 0
    ? report.missingAirDetails
    : Array.isArray(report.missingAir) && report.missingAir.length > 0
      ? report.missingAir
      : Array.isArray(report.missing)
        ? report.missing.filter((m) => m && !wrongKeys.has(posKey(m)))
        : [];
  const missingSamples = [];
  for (const m of missingSource) {
    if (missingSamples.length >= MAX_REPORT_SAMPLES) break;
    const item = toSampleItem(m, false);
    if (item) missingSamples.push(item);
  }
  return {
    ...(missingSamples.length > 0 ? { missingSamples } : {}),
    ...(wrongSamples.length > 0 ? { wrongSamples } : {}),
  };
}
function summarizeReportCounts(report, isComplete = false) {
return {
remainingCount: isComplete ? 0 : finiteNonNeg(report?.summary?.missingCount ?? 0),
missingAirCount: isComplete ? 0 : finiteNonNeg(report?.summary?.missingAirCount ?? 0),
wrongCount: isComplete ? 0 : finiteNonNeg(report?.summary?.wrongCount ?? 0),
orientationMismatchCount: isComplete || !Array.isArray(report?.wrongBlocks)
? 0
: report.wrongBlocks.filter((w) => w.mismatchKind === 'orientation').length,
};
}
export async function run(api, params) {
const p = params && typeof params === 'object' ? params : {};
const id = String(p.id ?? p.name ?? '').trim();
if (!id) return { ok: false, outcome: 'failure', reason: 'missing_blueprint_id', detail: '请提供要施工的蓝图 id' };
if (typeof api.sense.blueprintStore !== 'function' || typeof api.actions.place !== 'function') return { ok: false, outcome: 'failure', reason: 'blueprint_bridge_unavailable' };
const maxPasses = Math.max(1, Math.min(5, Math.floor(Number(p.maxPasses ?? 3) || 3)));
const autoCraftDoor = p.autoCraftDoor !== false, allowSubst = p.allowSubstituteMaterials !== false;
const allowPartial = p.allowPartial !== false, clearObstacles = p.clearObstacles !== false;
const reachMax = 4.4, hardReachMax = 4.7;
let vRes = await api.sense.blueprintStore({ action: 'verify', id, ...(p.allowAnyWoodTone === true ? { allowAnyWoodTone: true } : {}) });
if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
if (!vRes?.ok || !vRes.blueprint || !vRes.report) {
return { ok: false, outcome: 'failure', reason: vRes?.reason || 'blueprint_not_found', detail: vRes?.detail || `未找到蓝图 "${id}"，请先用 mc_blueprint(op="design") 生成` };
}
let bp = vRes.blueprint, report = vRes.report;
const allowAnyWoodTone = p.allowAnyWoodTone === true || bp.allowAnyWoodTone === true;
if (report.summary?.state === 'demolished' && vRes.demolishedRebuildAllowed !== true) {
return {
ok: false, outcome: 'failure', reason: 'blueprint_demolished',
detail: `蓝图「${bp.label || id}」主体已被大面积拆除（仅剩 ${report.summary.intactCount}/${report.summary.checkedBlocks}），默认不擅自重建；若确认仍要执行，带 ignoreDanger: true 调用即可`,
id, label: bp.label || id, placedCount: 0, clearedCount: 0, ...summarizeReportCounts(report, false),
...summarizeReportSamples(report, false),
integrity: report.summary,
};
}
  if (report.summary?.state === 'intact') {
    if (typeof api.actions.manageBlueprint === 'function') await api.actions.manageBlueprint({ action: 'sync_verify', id });
    return {
      ok: true, outcome: 'success', status: 'already_intact', id, label: bp.label || id,
      placedCount: 0, clearedCount: 0, ...summarizeReportCounts(report, true),
      passes: 0, integrity: report.summary, ...(report.enclosure ? { enclosure: report.enclosure } : {}), ...(Array.isArray(report.materialSubstitutions) && report.materialSubstitutions.length > 0 ? { materialSubstitutions: report.materialSubstitutions } : {}),
    };
  }
  if (!allowPartial && Object.keys(report.materialShortfall || {}).length > 0) {
    return {
      ok: false, outcome: 'failure', reason: 'insufficient_materials',
      detail: `建造蓝图「${bp.label || id}」材料不足`,
      id, label: bp.label || id, placedCount: 0, clearedCount: 0, ...summarizeReportCounts(report, false),
      ...summarizeReportSamples(report, false),
      materialShortfall: report.materialShortfall, integrity: report.summary,
    };
  }
  let clearedCount = 0, placedCount = 0, lastReason = '', lastDetail = '', actionCounter = 0;
  const setFail = (reason, detail = '') => {
    lastReason = reason;
    lastDetail = typeof detail === 'string' && detail.trim() !== '' ? detail : '';
  };
  let totalScaffoldsUsed = 0, scaffoldExhausted = false;
  const maxTotalScaffolds = 24, scaffoldsPlaced = [], orientationRepairTried = new Set(), failedDetails = [], cellScaffoldRetries = new Map();
  const tickProgress = async () => {
    actionCounter += 1;
    if (actionCounter % 12 === 0 && typeof api.actions.noteProgress === 'function' && !api.aborted) {
      await api.actions.noteProgress({ label: `blueprint:${id}` });
    }
  };
  const refreshCur = async (prev) => (!api.aborted ? ((await api.sense.vitals?.())?.position ?? prev) : prev);
  const mvNear = async (pos, distance, timeoutMs = 5500, prevCur = null) => {
    if (typeof api.actions.moveNear !== 'function' || api.aborted) return { res: null, cur: prevCur };
    const mv = await api.actions.moveNear({ position: pos, distance, verticalTolerance: 3, timeoutMs });
    if (api.aborted) return { res: mv, cur: prevCur };
    const nextCur = (await api.sense.vitals?.())?.position ?? prevCur;
    return { res: mv, cur: nextCur };
  };
  const moveOutsideForScaffold = async (t, cur) => {
    if (typeof api.actions.moveNear !== 'function' || !cur) return cur;
    const min = bp?.bounds?.min ?? { x: t.x - 2, y: t.y - 3, z: t.z - 2 }, max = bp?.bounds?.max ?? { x: t.x + 2, y: t.y, z: t.z + 2 };
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v)), cy = Math.floor(cur.y);
    const cands = [
      { x: clamp(t.x, min.x, max.x), y: cy, z: min.z - 2 }, { x: clamp(t.x, min.x, max.x), y: cy, z: max.z + 2 },
      { x: min.x - 2, y: cy, z: clamp(t.z, min.z, max.z) }, { x: max.x + 2, y: cy, z: clamp(t.z, min.z, max.z) },
    ].sort((a, b) => Math.hypot(a.x - t.x, a.z - t.z) - Math.hypot(b.x - t.x, b.z - t.z));
    for (const c of cands.slice(0, 2)) {
      if (api.aborted) break;
      let pos = { x: c.x + 0.5, y: c.y, z: c.z + 0.5 };
      if (typeof api.sense.findSafeSpot === 'function') {
        const sp = await api.sense.findSafeSpot({ around: c, minRadius: 0, maxRadius: 2.0, avoidSelfRadius: 0, requireAirFeet: true });
        if (api.aborted) break;
        if (sp?.found && sp.position) pos = sp.position;
      }
      const m = await mvNear(pos, 1.2, 5500, cur);
      if (api.aborted) break;
      if (isOk(m.res) || (m.cur && Math.hypot(m.cur.x - cur.x, m.cur.z - cur.z) >= 0.8)) return m.cur;
    }
    return cur;
  };
  const tryScaffoldOnce = async (t, cur) => {
    if (!cur || scaffoldExhausted || totalScaffoldsUsed >= maxTotalScaffolds || typeof api.actions.pillarScaffold !== 'function') return { sc: null, cur };
    const dy = t.y - Math.floor(cur.y), wantH = Math.max(1, Math.min(3, dy - 1, maxTotalScaffolds - totalScaffoldsUsed));
    if (wantH <= 0 || api.aborted) return { sc: null, cur };
    const sc = await api.actions.pillarScaffold({ count: wantH, maxHeightDelta: wantH, allowCheapFromInventory: true });
    if (sc?.reason === 'no_scaffold_blocks' || sc?.reason === 'partial_no_scaffold_blocks') {
      scaffoldExhausted = true;
      setFail('no_scaffold_blocks', sc?.detail);
    }
    let nextCur = cur;
    if (!api.aborted && Array.isArray(sc?.placedPositions) && sc.placedPositions.length > 0) {
      scaffoldsPlaced.push(...sc.placedPositions);
      totalScaffoldsUsed += sc.placedPositions.length;
      nextCur = await refreshCur(cur);
    }
    return { sc, cur: nextCur };
  };
  const ensureHighReach = async (t, cur, key, forceOutside = false) => {
    if (!cur || t.y < Math.floor(cur.y) + 2 || scaffoldExhausted || totalScaffoldsUsed >= maxTotalScaffolds || (cellScaffoldRetries.get(key) || 0) >= 2 || typeof api.actions.pillarScaffold !== 'function') {
      return cur;
    }
    if (!forceOutside && eyeDist(cur, t) <= reachMax) return cur;
    cellScaffoldRetries.set(key, (cellScaffoldRetries.get(key) || 0) + 1);
    if (forceOutside) {
      cur = await moveOutsideForScaffold(t, cur);
      if (api.aborted || !cur || t.y < Math.floor(cur.y) + 2 || scaffoldExhausted || totalScaffoldsUsed >= maxTotalScaffolds) return cur;
      const outF = await tryScaffoldOnce(t, cur);
      return outF.cur;
    }
    const out = await tryScaffoldOnce(t, cur);
    cur = out.cur;
    if (!api.aborted && out.sc?.reason === 'ceiling_blocked' && !scaffoldExhausted && totalScaffoldsUsed < maxTotalScaffolds) {
      cur = await moveOutsideForScaffold(t, cur);
      if (!api.aborted && cur && t.y >= Math.floor(cur.y) + 2) {
        const out2 = await tryScaffoldOnce(t, cur);
        cur = out2.cur;
      }
    }
    return cur;
  };
  const pickClearIdx = (arr, cur) => {
    if (!cur || arr.length <= 1) return 0;
    let bestR = -1, bestRY = Infinity, bestRD = Infinity;
    let bestA = 0, bestAY = Infinity, bestAD = Infinity;
    for (let i = 0; i < arr.length; i++) {
      const ct = arr[i], d = eyeDist(cur, ct);
      if (d <= reachMax && (ct.y < bestRY || (ct.y === bestRY && d < bestRD))) { bestR = i; bestRY = ct.y; bestRD = d; }
      if (ct.y < bestAY || (ct.y === bestAY && d < bestAD)) { bestA = i; bestAY = ct.y; bestAD = d; }
    }
    return bestR >= 0 ? bestR : bestA;
  };
  const runClearTargets = async (targets, initCur) => {
    if (!clearObstacles || typeof api.actions.dig !== 'function' || targets.length === 0) return { cleared: 0, cur: initCur };
    let cur = initCur ?? (await refreshCur(null));
    if (api.aborted) return { cleared: 0, cur };
    let localCleared = 0, consecutiveClearFailures = 0;
    const remClear = [...targets];
    while (remClear.length > 0 && !api.aborted) {
      const ct = remClear.splice(pickClearIdx(remClear, cur), 1)[0];
      const cKey = posKey(ct);
      if (cur && eyeDist(cur, ct) > reachMax) {
        const m = await mvNear(
          { x: ct.x + 0.5, y: Math.min(ct.y, Math.floor(cur.y) + 2), z: ct.z + 0.5 },
          ct.y >= Math.floor(cur.y) + 2 ? 2.0 : 3.0,
          5500,
          cur,
        );
        cur = m.cur;
        if (api.aborted) break;
      }
      if (cur && eyeDist(cur, ct) > reachMax && !scaffoldExhausted) {
        cur = await ensureHighReach(ct, cur, cKey, false);
        if (api.aborted) break;
      }
      if (cur && eyeDist(cur, ct) > hardReachMax) {
        consecutiveClearFailures += 1;
        setFail(scaffoldExhausted ? 'no_scaffold_blocks' : 'out_of_reach');
        if (failedDetails.length < 12) failedDetails.push({ x: ct.x, y: ct.y, z: ct.z, reason: lastReason, phase: 'clear' });
        if (consecutiveClearFailures >= 6) break;
        continue;
      }
      let dr = await api.actions.dig({ position: { x: ct.x, y: ct.y, z: ct.z }, autoEquipTool: true });
      if (api.aborted) break;
      if (!isOk(dr) && cur && ct.y >= Math.floor(cur.y) + 2 && !scaffoldExhausted && (cellScaffoldRetries.get(cKey) || 0) < 2) {
        cur = await ensureHighReach(ct, cur, cKey, true);
        if (api.aborted) break;
        if (cur && eyeDist(cur, ct) <= hardReachMax && !api.aborted) {
          dr = await api.actions.dig({ position: { x: ct.x, y: ct.y, z: ct.z }, autoEquipTool: true });
          if (api.aborted) break;
        }
      }
      if (isOk(dr)) {
        consecutiveClearFailures = 0;
        if (ct.isOrient) orientationRepairTried.add(cKey);
        clearedCount += 1; localCleared += 1;
        await tickProgress();
      } else {
        consecutiveClearFailures += 1;
        if (scaffoldExhausted) setFail('no_scaffold_blocks');
        else if (dr?.reason || dr?.detail) setFail(dr?.reason || lastReason || 'dig_failed', dr?.detail);
        if (failedDetails.length < 12) failedDetails.push({ x: ct.x, y: ct.y, z: ct.z, reason: lastReason, phase: 'clear' });
        if (consecutiveClearFailures >= 6) break;
      }
    }
    return { cleared: localCleared, cur };
  };
  let initCur = null;
  if (clearObstacles && typeof api.actions.dig === 'function') {
    const clearTargets = [
      ...((report.blockedAir || []).filter((b) => b.clearable !== false).map((b) => ({ x: b.x, y: b.y, z: b.z, isOrient: false }))),
      ...((report.wrongBlocks || []).filter((w) => w.clearable !== false && (w.mismatchKind !== 'orientation' || !orientationRepairTried.has(posKey(w)))).map((w) => ({ x: w.x, y: w.y, z: w.z, isOrient: w.mismatchKind === 'orientation' }))),
    ];
    const clearRes0 = await runClearTargets(clearTargets, null);
    initCur = clearRes0.cur;
  }
  if (api.aborted) {
    if (scaffoldsPlaced.length > 0 && typeof api.actions.reclaimScaffolds === 'function') { await api.actions.reclaimScaffolds({ positions: scaffoldsPlaced }).catch(() => {}); }
    return { ok: false, outcome: 'aborted', reason: 'aborted', placedCount, clearedCount };
  }
  let passesExecuted = 0, doorCraftTried = false, hoeCraftTried = false, stairsCraftAttempts = 0, scaffoldsCleaned = false;
  const triedStairs = new Set();
try {
for (let pass = 0; pass < maxPasses; pass++) {
if (pass > 0 || clearedCount > 0) {
if (api.aborted) break;
vRes = await api.sense.blueprintStore({ action: 'verify', id });
if (api.aborted || !vRes?.ok || !vRes.report) break;
bp = vRes.blueprint || bp; report = vRes.report;
}
if (pass > 0 && clearObstacles && typeof api.actions.dig === 'function') {
const orientTargets = (report.wrongBlocks || []).filter((w) => w.clearable !== false && w.mismatchKind === 'orientation' && !orientationRepairTried.has(posKey(w))).map((w) => ({ x: w.x, y: w.y, z: w.z, isOrient: true }));
if (orientTargets.length > 0) {
  const orientRes = await runClearTargets(orientTargets, initCur);
  initCur = orientRes.cur;
  if (orientRes.cleared > 0 && !api.aborted) {
    vRes = await api.sense.blueprintStore({ action: 'verify', id });
    if (api.aborted || !vRes?.ok || !vRes.report) break;
    bp = vRes.blueprint || bp; report = vRes.report;
  }
}
}
const missing = Array.isArray(report.missing) ? report.missing : [];
const misSup = Array.isArray(report.missingSupport) ? report.missingSupport : [];
if (missing.length === 0 && misSup.length === 0) break;
const wrongSet = new Set((Array.isArray(report.wrongBlocks) ? report.wrongBlocks : []).map(posKey));
const missingSet = new Set(missing.map(posKey)), presentSet = new Set(), bpMap = new Map();
for (const b of (bp.blocks || [])) { const k = posKey(b); bpMap.set(k, b); if (!missingSet.has(k) && !wrongSet.has(k)) presentSet.add(k); }
const emptyMiss = new Set();
for (const md of (report.missingAirDetails || [])) if (EMPTY_LIQ.has(String(md?.actual || ''))) emptyMiss.add(posKey(md));
const unSup = new Set(misSup.map(posKey));
passesExecuted += 1;
if (api.aborted) break;
let inv = await readInvCounts(api);
if (api.aborted) break;
let passPlaced = 0, cur = initCur ?? (await refreshCur(null));
if (api.aborted) break;
const tryStepNear = async (pos, d, cur) => (cur && eyeDist(cur, pos) > reachMax ? (await mvNear({ x: pos.x + 0.5, y: Math.min(pos.y + 1, Math.floor(cur.y) + 2), z: pos.z + 0.5 }, d, 5500, cur)).cur : cur);
if (misSup.length > 0) {
for (const sup of [...misSup].sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z)) {
if (api.aborted) break;
if (unSup.has(`${sup.x},${sup.y - 1},${sup.z}`)) { setFail('missing_ground_support'); continue; }
const si = inv.readable ? takeSup(inv.counts, sup.reason) : 'dirt';
if (!si) { setFail('insufficient_support_materials'); break; }
if (cur === null || eyeDist(cur, sup) > reachMax - 0.5 || overlapsSelf(cur, sup)) { cur = await refreshCur(cur); if (api.aborted) break; }
if (cur && overlapsSelf(cur, sup) && typeof api.actions.moveNear === 'function') { cur = (await mvNear({ x: sup.x + 1.5, y: sup.y + 1, z: sup.z + 0.5 }, 0.8, 4500, cur)).cur; if (api.aborted) break; }
else { cur = await tryStepNear(sup, 3.0, cur); if (api.aborted) break; }
if (cur && eyeDist(cur, sup) > hardReachMax) { if (inv.readable) inv.counts.set(si, (inv.counts.get(si) || 0) + 1); setFail('out_of_reach'); continue; }
if (api.aborted) break;
const sr = await api.actions.place({ position: { x: sup.x, y: sup.y, z: sup.z }, itemName: si });
if (api.aborted) break;
if (isOk(sr)) { const sk = posKey(sup); unSup.delete(sk); presentSet.add(sk); placedCount += 1; passPlaced += 1; await tickProgress(); }
else { if (inv.readable) inv.counts.set(si, (inv.counts.get(si) || 0) + 1); setFail(sr?.reason || 'support_place_failed', sr?.detail); }
}
}
const batches = groupBatches(missing);
let stepIdx = 0, stopHighBatches = false;
for (let bIdx = 0; bIdx < batches.length && !api.aborted; bIdx++) {
if (stopHighBatches && cur && batches[bIdx].y >= Math.floor(cur.y) + 2) break;
const rem = [...batches[bIdx].items], defW = new Set();
let consecutivePlaceReachFails = 0;
while (rem.length > 0 && !api.aborted) {
const supp = [];
for (let i = 0; i < rem.length; i++) if (rem[i].role !== 'roof' || hasCardinal(rem[i], presentSet)) supp.push(i);
const baseCand = supp.length > 0 ? supp : rem.map((_, i) => i);
const axialReady = baseCand.filter((ci) => hasAxialNeighbor(rem[ci], presentSet));
const candIdx = axialReady.length > 0 ? axialReady : baseCand;
let pickIdx = candIdx[0];
if (cur) {
let bestR = -1, bestRD = Infinity, bestA = candIdx[0], bestAD = Infinity;
for (const ci of candIdx) {
const d = eyeDist(cur, rem[ci]);
if (d <= reachMax && d < bestRD) { bestRD = d; bestR = ci; }
if (d < bestAD) { bestAD = d; bestA = ci; }
}
pickIdx = bestR >= 0 ? bestR : bestA;
}
const t = rem.splice(pickIdx, 1)[0], idx = stepIdx++, tKey = posKey(t);
if (wrongSet.has(tKey)) { if (!lastReason) setFail('wrong_block_remaining'); continue; }
if (t.role === 'water') {
const fk = `${t.x},${t.y - 1},${t.z}`;
const badBasin = [fk, `${t.x + 1},${t.y},${t.z}`, `${t.x - 1},${t.y},${t.z}`, `${t.x},${t.y},${t.z + 1}`, `${t.x},${t.y},${t.z - 1}`]
.some((nk) => unSup.has(nk) || (emptyMiss.has(nk) && !presentSet.has(nk) && (nk === fk || bpMap.get(nk)?.role !== 'water')));
if (badBasin) {
if (!defW.has(tKey) && rem.length > 0) { defW.add(tKey); rem.push(t); }
else setFail('missing_water_basin_support');
continue;
}
if (typeof api.actions.useItemOnBlock !== 'function') { setFail('use_item_on_block_unavailable'); continue; }
if (inv.readable && (inv.counts.get('water_bucket') || 0) <= 0) { setFail('insufficient_materials'); continue; }
cur = await refreshCur(cur);
if (api.aborted) break;
const onW = Boolean(cur && Math.floor(cur.x) === t.x && Math.floor(cur.z) === t.z && Math.abs(Math.floor(cur.y) - t.y) <= 1);
if (cur && (onW || eyeDist(cur, t) > reachMax)) { cur = (await mvNear({ x: t.x + 1.5, y: t.y, z: t.z + 0.5 }, 1.5, 5500, cur)).cur; if (api.aborted) break; }
if (api.aborted) break;
const wRes = await api.actions.useItemOnBlock({ position: { x: t.x, y: t.y - 1, z: t.z }, face: 'top', itemName: 'water_bucket' });
if (api.aborted) break;
if (isOk(wRes)) { if (inv.readable) inv.counts.set('water_bucket', Math.max(0, (inv.counts.get('water_bucket') || 1) - 1)); presentSet.add(tKey); placedCount += 1; passPlaced += 1; consecutivePlaceReachFails = 0; await tickProgress(); }
else setFail(wRes?.reason || 'water_place_failed', wRes?.detail);
continue;
}
if (t.role === 'farmland') {
const bk = `${t.x},${t.y - 1},${t.z}`;
if (unSup.has(bk) || (emptyMiss.has(bk) && !presentSet.has(bk))) { setFail('missing_ground_support'); continue; }
if (typeof api.actions.useItemOnBlock !== 'function') { setFail('use_item_on_block_unavailable'); continue; }
let hoeName = inv.readable ? findHoeInInv(inv.counts) : 'wooden_hoe';
if (!hoeName && inv.readable && !hoeCraftTried && typeof api.actions.craft === 'function') {
const cHoe = chooseCraftableHoe(inv.counts);
if (cHoe) {
hoeCraftTried = true;
if (api.aborted) break;
const crH = await api.actions.craft({ itemName: cHoe, count: 1, autoExpandBase: true });
if (api.aborted) break;
if (isOk(crH)) { inv = await readInvCounts(api); if (api.aborted) break; hoeName = findHoeInInv(inv.counts); }
}
}
if (!hoeName) { setFail('missing_hoe'); continue; }
if (idx % 6 === 0 || cur === null || eyeDist(cur, t) > reachMax - 0.8) { cur = await refreshCur(cur); if (api.aborted) break; }
const onCell = Boolean(cur && Math.floor(cur.x) === t.x && Math.floor(cur.z) === t.z && Math.floor(cur.y) === t.y + 1);
if (cur && (onCell || overlapsSelf(cur, t) || eyeDist(cur, t) > reachMax - 0.4)) {
cur = (await mvNear(onCell ? { x: t.x + 1.5, y: t.y + 1, z: t.z + 0.5 } : { x: t.x + 0.5, y: t.y + 1, z: t.z + 0.5 }, onCell ? 0.8 : 2.8, 5500, cur)).cur;
if (api.aborted) break;
}
if (api.aborted) break;
let tRes = await api.actions.useItemOnBlock({ position: { x: t.x, y: t.y, z: t.z }, face: 'top', itemName: hoeName });
if (api.aborted) break;
if (!isOk(tRes) && tRes?.reason === 'target_block_is_air' && (!inv.readable || (inv.counts.get('dirt') || 0) > 0)) {
if (api.aborted) break;
const fRes = await api.actions.place({ position: { x: t.x, y: t.y, z: t.z }, itemName: 'dirt' });
if (api.aborted) break;
if (isOk(fRes)) { if (inv.readable) inv.counts.set('dirt', Math.max(0, (inv.counts.get('dirt') || 1) - 1)); tRes = await api.actions.useItemOnBlock({ position: { x: t.x, y: t.y, z: t.z }, face: 'top', itemName: hoeName }); if (api.aborted) break; }
}
if (isOk(tRes) && tRes.afterBlock === 'dirt') { if (api.aborted) break; tRes = await api.actions.useItemOnBlock({ position: { x: t.x, y: t.y, z: t.z }, face: 'top', itemName: hoeName }); if (api.aborted) break; }
if (isOk(tRes) && (tRes.afterBlock === 'farmland' || tRes.afterBlock == null)) { presentSet.add(tKey); placedCount += 1; passPlaced += 1; consecutivePlaceReachFails = 0; await tickProgress(); }
else setFail(tRes?.reason || 'till_failed', tRes?.detail);
continue;
}
if (t.role === 'door' && autoCraftDoor && !doorCraftTried && inv.readable && typeof api.actions.craft === 'function') {
if (![...inv.counts.entries()].some(([k, v]) => v > 0 && isDoorName(k))) {
const dName = chooseCraftableDoor(inv.counts, cleanName(t.itemName));
if (dName) {
doorCraftTried = true;
if (api.aborted) break;
const cr = await api.actions.craft({ itemName: dName, count: 1 });
if (api.aborted) break;
if (isOk(cr)) { inv = await readInvCounts(api); if (api.aborted) break; }
}
}
}
const wantClean = cleanName(t.itemName);
if (isWoodStairs(wantClean) && inv.readable && stairsCraftAttempts < 3 && typeof api.actions.craft === 'function') {
const hasStairs = (inv.counts.get(wantClean) || 0) > 0 || (allowSubst && [...inv.counts.entries()].some(([k, v]) => v > 0 && isWoodStairs(k) && (allowAnyWoodTone || sameWoodTone(k, wantClean))));
if (!hasStairs) {
const sp = chooseCraftableStairs(inv.counts, wantClean, allowSubst, allowAnyWoodTone);
if (sp && !triedStairs.has(sp.itemName)) {
triedStairs.add(sp.itemName); stairsCraftAttempts += 1;
let need = 1 + rem.filter((b) => resolveGroup(b) === 'wood_stairs').length;
for (let fi = bIdx + 1; fi < batches.length; fi++) need += batches[fi].items.filter((b) => resolveGroup(b) === 'wood_stairs').length;
const batchCount = Math.min(32, sp.maxCraftable, Math.max(4, Math.ceil(need / 4) * 4));
if (api.aborted) break;
let crS = await api.actions.craft({ itemName: sp.itemName, count: batchCount, autoExpandBase: true });
if (api.aborted) break;
if (!isOk(crS) && crS?.reason === 'needs_crafting_table' && typeof api.sense.findUtilityBlock === 'function') {
const tbl = await api.sense.findUtilityBlock({ kind: 'crafting_table', maxDistance: 32 });
if (api.aborted) break;
if (tbl?.found && tbl.position) {
cur = (await mvNear(tbl.position, 3.0, 5000, cur)).cur;
if (api.aborted) break;
crS = await api.actions.craft({ itemName: sp.itemName, count: batchCount, autoExpandBase: true, tablePos: tbl.position });
if (api.aborted) break;
}
}
if (isOk(crS)) { inv = await readInvCounts(api); if (api.aborted) break; }
}
}
}
if (SUP_ROLES.has(t.role) && unSup.has(`${t.x},${t.y - 1},${t.z}`)) { setFail('missing_ground_support'); continue; }
const chosenItem = inv.readable ? takeMaterial(inv.counts, t, allowSubst, allowAnyWoodTone) : (wantClean || 'cobblestone');
if (!chosenItem) { setFail('insufficient_materials'); continue; }
const isGateOrDoor = t.role === 'door' || t.role === 'fence_gate';
const sameLayerPre = cur !== null && Math.abs(t.y - Math.floor(cur.y)) <= 1;
if (idx % 6 === 0 || cur === null || isGateOrDoor || overlapsSelf(cur, t) || eyeDist(cur, t) > reachMax - 0.6 || (sameLayerPre && hDist(cur, t) < 0.85)) {
cur = await refreshCur(cur);
if (api.aborted) break;
}
if (isGateOrDoor && bp.doorOutside && cur && (overlapsSelf(cur, t) || hDist(cur, t) < 0.9)) {
cur = (await mvNear({ x: bp.doorOutside.x + 0.5, y: bp.doorOutside.y, z: bp.doorOutside.z + 0.5 }, 0.7, 5000, cur)).cur;
if (api.aborted) break;
}
const sameLayer = cur !== null && Math.abs(t.y - Math.floor(cur.y)) <= 1;
if (cur && overlapsSelf(cur, t) && typeof api.actions.moveNear === 'function') {
if (api.aborted) break;
const spot = typeof api.sense.findSafeSpot === 'function' ? await api.sense.findSafeSpot({ around: t, minRadius: 1.5, maxRadius: 3.0, avoidSelfRadius: 0, requireAirFeet: true }) : null;
if (api.aborted) break;
cur = (await mvNear(spot?.found && spot.position ? spot.position : { x: t.x + 2.2, y: t.y, z: t.z + 0.5 }, spot?.found ? 0.7 : 1.0, 4500, cur)).cur;
if (api.aborted) break;
} else if (cur && (eyeDist(cur, t) > reachMax || (sameLayer && hDist(cur, t) < 0.85))) {
cur = (await mvNear({ x: t.x + 0.5, y: Math.min(t.y, Math.floor(cur.y) + 2), z: t.z + 0.5 }, t.y >= Math.floor(cur.y) + 2 ? 2.0 : Math.min(3.2, reachMax), 6500, cur)).cur;
if (api.aborted) break;
}
if (cur && t.y >= Math.floor(cur.y) + 2 && eyeDist(cur, t) > reachMax && !scaffoldExhausted) {
  cur = await ensureHighReach(t, cur, tKey, false);
  if (api.aborted) break;
}
if (cur && eyeDist(cur, t) > hardReachMax) {
if (inv.readable) inv.counts.set(chosenItem, (inv.counts.get(chosenItem) || 0) + 1);
setFail(scaffoldExhausted ? 'no_scaffold_blocks' : 'out_of_reach');
consecutivePlaceReachFails += 1;
if (consecutivePlaceReachFails >= 6) {
  if (scaffoldExhausted && t.y >= Math.floor(cur.y) + 2) stopHighBatches = true;
  break;
}
continue;
}
if (api.aborted) break;
const placeArgs = {
position: { x: t.x, y: t.y, z: t.z },
itemName: chosenItem,
...(t.facing ? { facing: t.facing } : {}),
...(t.half ? { half: t.half } : {}),
...(t.axis ? { axis: t.axis } : {}),
...(t.face ? { face: t.face } : {}),
};
let res = await api.actions.place(placeArgs);
if (api.aborted) break;
for (let ct = 0; !isOk(res) && ct < 2 && typeof api.actions.dig === 'function'; ct++) {
const ex = occupiedName(res), exA = doorAboveOccupied(res);
const digPos = ex && isFoliage(ex) ? { x: t.x, y: t.y, z: t.z } : exA && isFoliage(exA) ? { x: t.x, y: t.y + 1, z: t.z } : null;
if (!digPos || api.aborted) break;
const dr = await api.actions.dig({ position: digPos, autoEquipTool: false });
if (api.aborted || !isOk(dr)) break;
res = await api.actions.place(placeArgs);
if (api.aborted) break;
}
if (!isOk(res) && cur && t.y >= Math.floor(cur.y) + 2 && !scaffoldExhausted && (cellScaffoldRetries.get(tKey) || 0) < 2 && /out_of_reach|够不到|line_of_sight|视线|blocked|阻挡|太远/i.test(`${res?.reason || ''} ${res?.detail || ''}`)) {
  cur = await ensureHighReach(t, cur, tKey, true);
  if (api.aborted) break;
  if (cur && eyeDist(cur, t) <= hardReachMax && !api.aborted) {
    res = await api.actions.place(placeArgs);
    if (api.aborted) break;
  }
}
if (!isOk(res) && (t.axis === 'x' || t.axis === 'z') && String(res?.reason || '').includes('missing_axis_support')) {
const endCaps = t.axis === 'x' ? [{ x: t.x - 1, y: t.y, z: t.z }, { x: t.x + 1, y: t.y, z: t.z }] : [{ x: t.x, y: t.y, z: t.z - 1 }, { x: t.x, y: t.y, z: t.z + 1 }];
for (const cap of endCaps) {
if (api.aborted) break;
const capKey = posKey(cap);
if (presentSet.has(capKey) || (cur && (overlapsSelf(cur, cap) || eyeDist(cur, cap) > hardReachMax))) continue;
const capItem = inv.readable ? takeSup(inv.counts, 'scaffold') : 'dirt';
if (!capItem) break;
if (api.aborted) { if (inv.readable) inv.counts.set(capItem, (inv.counts.get(capItem) || 0) + 1); break; }
const capRes = await api.actions.place({ position: cap, itemName: capItem });
if (api.aborted) break;
if (!isOk(capRes)) { if (inv.readable) inv.counts.set(capItem, (inv.counts.get(capItem) || 0) + 1); continue; }
scaffoldsPlaced.push(cap);
const retryRes = await api.actions.place(placeArgs);
if (typeof api.actions.dig === 'function' && !api.aborted) {
const digCap = await api.actions.dig({ position: cap, autoEquipTool: true });
if (isOk(digCap)) {
const idxCap = scaffoldsPlaced.findIndex((p0) => posKey(p0) === capKey);
if (idxCap >= 0) scaffoldsPlaced.splice(idxCap, 1);
if (inv.readable && capItem !== 'stone') inv.counts.set(capItem, (inv.counts.get(capItem) || 0) + 1);
}
}
res = retryRes;
if (isOk(res)) break;
}
}
if (isOk(res)) { presentSet.add(tKey); placedCount += 1; passPlaced += 1; consecutivePlaceReachFails = 0; await tickProgress(); }
else {
if (inv.readable) inv.counts.set(chosenItem, (inv.counts.get(chosenItem) || 0) + 1);
setFail(res?.reason || 'place_failed', res?.detail);
if (failedDetails.length < 12) failedDetails.push({ x: t.x, y: t.y, z: t.z, itemName: chosenItem, reason: lastReason, ...(t.axis ? { axis: t.axis } : {}), ...(t.facing ? { facing: t.facing } : {}) });
if (/out_of_reach|够不到|line_of_sight|视线|blocked|阻挡|太远|no_scaffold/i.test(`${res?.reason || ''} ${res?.detail || ''}`)) {
  consecutivePlaceReachFails += 1;
  if (consecutivePlaceReachFails >= 6) {
    if (scaffoldExhausted && cur && t.y >= Math.floor(cur.y) + 2) stopHighBatches = true;
    break;
  }
}
}
}
}
if (passPlaced === 0) break;
initCur = cur;
}
if (scaffoldsPlaced.length > 0 && typeof api.actions.reclaimScaffolds === 'function' && !api.aborted) {
  const recRes = await api.actions.reclaimScaffolds({ positions: scaffoldsPlaced }).catch(() => null);
  if (!api.aborted && Array.isArray(recRes?.remainingPositions) && recRes.remainingPositions.length > 0 && typeof api.actions.moveNear === 'function') {
    const remPos = recRes.remainingPositions[0];
    initCur = (await mvNear({ x: remPos.x + 0.5, y: remPos.y, z: remPos.z + 0.5 }, 3.0, 5000, initCur)).cur;
    if (!api.aborted) {
      await api.actions.reclaimScaffolds({ positions: recRes.remainingPositions }).catch(() => {});
    }
  }
}
scaffoldsCleaned = true;
} finally {
if (!scaffoldsCleaned && !api.aborted && scaffoldsPlaced.length > 0 && typeof api.actions.reclaimScaffolds === 'function') {
  await api.actions.reclaimScaffolds({ positions: scaffoldsPlaced }).catch(() => {});
}
}
if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted', placedCount, clearedCount };
if (typeof api.actions.manageBlueprint === 'function') { const sync = await api.actions.manageBlueprint({ action: 'sync_verify', id, ...(allowAnyWoodTone ? { allowAnyWoodTone: true } : {}) }); if (sync?.report) report = sync.report; }
else { const fresh = await api.sense.blueprintStore({ action: 'verify', id, ...(allowAnyWoodTone ? { allowAnyWoodTone: true } : {}) }); if (fresh?.report) report = fresh.report; }
const finalState = report?.summary?.state || 'in_progress', isComplete = finalState === 'intact';
return {
ok: isComplete, outcome: isComplete ? 'success' : 'failure',
status: isComplete ? 'completed' : placedCount > 0 || clearedCount > 0 ? 'partial' : 'blocked',
id, label: bp.label || id, placedCount, clearedCount,
...summarizeReportCounts(report, isComplete),
...summarizeReportSamples(report, isComplete),
passes: passesExecuted, integrity: report.summary,
missingByRole: report.missingByRole || {}, materialShortfall: report.materialShortfall || {},
...(report.enclosure ? { enclosure: report.enclosure } : {}),
...(Array.isArray(report.materialSubstitutions) && report.materialSubstitutions.length > 0 ? { materialSubstitutions: report.materialSubstitutions } : {}),
...(!isComplete && failedDetails.length > 0 ? { failedDetails } : {}),
...(isComplete ? {} : Object.keys(report.materialShortfall || {}).length > 0 ? { reason: 'insufficient_materials' } : { reason: lastReason || 'blueprint_incomplete', ...(lastDetail !== '' ? { detail: lastDetail } : {}) }),
};
}
