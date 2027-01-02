export const meta = {
  name: 'build_blueprint',
  description: '按持久化蓝图 ID 执行实景 Diff 建造/续建/受损修补：支持房屋与农田基建（自动跳过完好格、清理杂草与阻挡物、按地基→地板/水源→补土开垦耕地→墙/围栏→外到内屋顶→家具火把→门/栅栏门施工，不碰已种作物），高处施工优先使用并自动合成竹脚手架(scaffolding)，并在多轮回填后重新体检完整率。',
  params: {
    id: { type: 'string', required: true, description: '蓝图 ID（通过 mc_blueprint design/list 规划或查询）' },
    maxPasses: { type: 'number', default: 3, description: '缺格多轮回填最大轮数（1–5，默认 3）' },
    autoCraftDoor: { type: 'boolean', default: true, description: '缺木门且背包有足够木板时是否自动合成木门（默认 true）' },
    autoCraftScaffolding: { type: 'boolean', default: true, description: '高处施工时若背包有竹子(>=6)与线(>=1)且竹脚手架不足，是否自动在工作台优先合成竹脚手架(scaffolding)（默认 true）' },
    allowSubstituteMaterials: { type: 'boolean', default: false, description: '主材不足时是否允许同系同类建材替代（默认 false，严格按蓝图精准用料；仅显式传 true 时允许同色系/同石系替代）' },
    allowAnyWoodTone: { type: 'boolean', default: false, description: '是否允许跨木料色系自由混拼替代（默认 false）' },
    allowPartial: { type: 'boolean', default: true, description: '材料不足以一次完工时是否先尽量建造并保存进度（默认 true）' },
    clearObstacles: { type: 'boolean', default: true, description: '施工前是否自动清理占住门洞或设计格的非保护杂物（默认 true）' },
    cleanScaffolds: { type: 'string', default: 'on_complete', description: '脚手架清理策略：on_complete（默认，蓝图全部完工 intact 时自动拆净；未完工时保留供你续建并回报坐标清单，由你决定拆不拆）| always（无论是否完工都拆净）| never（保留全部脚手架）' },
    cleanScaffoldsOnly: { type: 'boolean', default: false, description: '默认 false；设为 true 时仅安全下楼并拆净该蓝图周边的自搭脚手架，不执行建造' },
  },
};
const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');
const cleanName = (v) => (typeof v === 'string' ? v.trim().toLowerCase().replace(/^minecraft:/, '') : '');
const STONE_LIKE = new Set('cobblestone,cobbled_deepslate,stone_bricks,stone,andesite,diorite,granite,tuff,deepslate,sandstone,red_sandstone,blackstone,netherrack,smooth_stone,mossy_cobblestone,mossy_stone_bricks,cracked_stone_bricks,chiseled_stone_bricks'.split(','));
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
const extractStoneFamily = (raw) => {
  const n = cleanName(raw);
  if (!n) return '';
  if (n.includes('deepslate')) return 'deepslate';
  if (n.includes('blackstone')) return 'blackstone';
  if (n.includes('red_sandstone')) return 'red_sandstone';
  if (n.includes('sandstone')) return 'sandstone';
  if (n.includes('nether_brick')) return 'nether_brick';
  if (n.includes('mud_brick')) return 'mud_brick';
  if (n.includes('prismarine')) return 'prismarine';
  if (n.includes('quartz')) return 'quartz';
  if (n.includes('copper')) return 'copper';
  if (n.includes('purpur')) return 'purpur';
  if (n.includes('tuff')) return 'tuff';
  if (n === 'netherrack') return 'netherrack';
  if (n === 'bricks' || n === 'brick_stairs' || n === 'brick_slab' || n === 'brick_wall') return 'brick';
  if (n.includes('granite')) return 'granite';
  if (n.includes('diorite')) return 'diorite';
  if (n.includes('andesite')) return 'andesite';
  if (/^(cobblestone|stone|stone_bricks?|smooth_stone|mossy_cobblestone|mossy_stone_bricks?|cracked_stone_bricks|chiseled_stone_bricks)(_stairs|_slab)?$/.test(n)) return 'cobble_stone';
  return n;
};
const sameStoneFamily = (a, b) => {
  const ca = cleanName(a), cb = cleanName(b);
  return ca === cb || (Boolean(ca && cb) && extractStoneFamily(ca) === extractStoneFamily(cb));
};
const glassVariantKey = (raw) => {
  const n = cleanName(raw);
  if (n === 'glass' || n === 'glass_pane') return 'plain';
  if (n === 'tinted_glass') return 'tinted';
  if (n.endsWith('_stained_glass_pane')) return `stained:${n.slice(0, -19)}`;
  if (n.endsWith('_stained_glass')) return `stained:${n.slice(0, -14)}`;
  return n;
};
const sameGlassVariant = (a, b) => {
  const ca = cleanName(a), cb = cleanName(b);
  return ca === cb || (Boolean(ca && cb) && glassVariantKey(ca) === glassVariantKey(cb));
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
const isFootBlock = (sp, bp) => {
  if (!sp || !bp) return false;
  const hw = 0.3 - 1e-6;
  const x0 = Math.floor(sp.x - hw), x1 = Math.floor(sp.x + hw);
  const z0 = Math.floor(sp.z - hw), z1 = Math.floor(sp.z + hw);
  const fy = Math.floor(sp.y + 1e-5) - 1;
  const ys = sp.y - Math.floor(sp.y) > 0.15 ? [fy, Math.floor(sp.y)] : [fy];
  return ys.includes(Math.floor(bp.y)) && Math.floor(bp.x) >= x0 && Math.floor(bp.x) <= x1 && Math.floor(bp.z) >= z0 && Math.floor(bp.z) <= z1;
};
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
if (grp === 'stone_like') return pick((n) => STONE_LIKE.has(n) && sameStoneFamily(n, want));
if (grp === 'wood_stairs') return pick((n) => isWoodStairs(n) && (allowAnyTone || sameWoodTone(n, want)));
if (grp === 'stone_stairs') return pick((n) => isStoneStairs(n) && sameStoneFamily(n, want));
if (grp === 'wood_slab') return pick((n) => isWoodSlab(n) && (allowAnyTone || sameWoodTone(n, want)));
if (grp === 'stone_slab') return pick((n) => isStoneSlab(n) && sameStoneFamily(n, want));
if (grp === 'log') return pick((n) => isLogName(n) && (allowAnyTone || sameWoodTone(n, want)));
if (grp === 'glass') return pick((n) => isGlassLike(n) && sameGlassVariant(n, want));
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
function chooseCraftableDoor(counts, prefDoor, allowSub = false) {
const want = cleanName(prefDoor);
const p = isDoorName(want) ? `${want.slice(0, -5)}_planks` : '';
if (p && (counts.get(p) || 0) >= 6) return want;
if (!allowSub) return '';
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
const autoCraftDoor = p.autoCraftDoor !== false, autoCraftScaffolding = p.autoCraftScaffolding !== false, allowSubst = p.allowSubstituteMaterials === true;
const allowPartial = p.allowPartial !== false, clearObstacles = p.clearObstacles !== false;
const cleanScaffoldsOnly = p.cleanScaffoldsOnly === true;
const rawCleanScaffolds = typeof p.cleanScaffolds === 'string' ? p.cleanScaffolds.trim().toLowerCase() : p.cleanScaffolds;
const cleanMode = cleanScaffoldsOnly || rawCleanScaffolds === true || rawCleanScaffolds === 'always'
  ? 'always'
  : (rawCleanScaffolds === false || rawCleanScaffolds === 'never' || rawCleanScaffolds === 'keep' ? 'never' : 'on_complete');
const reachMax = 4.4, hardReachMax = 4.7;
let vRes = await api.sense.blueprintStore({ action: 'verify', id, ...(p.allowAnyWoodTone === true ? { allowAnyWoodTone: true } : {}) });
if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
if (!vRes?.ok || !vRes.blueprint || !vRes.report) {
return { ok: false, outcome: 'failure', reason: vRes?.reason || 'blueprint_not_found', detail: vRes?.detail || `未找到蓝图 "${id}"，请先用 mc_blueprint(op="design") 生成` };
}
let bp = vRes.blueprint, report = vRes.report;
const hasFenceGateInBp = Array.isArray(bp?.blocks) && bp.blocks.some((b) => b && (b.role === 'fence_gate' || isFenceGateName(cleanName(b.itemName))));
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
  const scaffoldsPlaced = [];
  let cachedScafSnap = null;
  const invalidateScafCache = () => { cachedScafSnap = null; };
  const climbTimeoutMs = (dy, baseMs = 6500) => Math.min(24000, Math.max(baseMs, Math.round(Math.abs(dy) * 750 + 5000)));
  const refreshCur = async (prev) => (!api.aborted ? ((await api.sense.vitals?.())?.position ?? prev) : prev);
  const queryLiveScaffolds = async () => {
    if (!api.aborted && typeof api.sense.blueprintStore === 'function') {
      const sRes = await api.sense.blueprintStore({ action: 'scaffolds', id }).catch(() => null);
      if (sRes && sRes.ok === true && typeof sRes.totalCount === 'number' && Array.isArray(sRes.columns)) {
        cachedScafSnap = sRes;
        return sRes;
      }
    }
    const dedup = new Map();
    for (const q of scaffoldsPlaced) {
      if (!q || !Number.isFinite(q.x) || !Number.isFinite(q.y) || !Number.isFinite(q.z)) continue;
      const ip = { x: Math.floor(q.x), y: Math.floor(q.y), z: Math.floor(q.z), ...(q.itemName ? { itemName: cleanName(q.itemName) } : {}) };
      dedup.set(posKey(ip), ip);
    }
    const colMap = new Map();
    for (const ip of dedup.values()) {
      const ck = `${ip.x},${ip.z}`;
      const c = colMap.get(ck);
      if (!c) colMap.set(ck, { x: ip.x, z: ip.z, minY: ip.y, maxY: ip.y, height: 1, blockNames: ip.itemName ? [ip.itemName] : [], inReservedAir: false, distance: 0 });
      else {
        c.minY = Math.min(c.minY, ip.y);
        c.maxY = Math.max(c.maxY, ip.y);
        c.height += 1;
        if (ip.itemName && !c.blockNames.includes(ip.itemName)) c.blockNames.push(ip.itemName);
      }
    }
    const positions = [...dedup.values()];
    const columns = [...colMap.values()];
    const fallbackRes = {
      ok: true,
      totalCount: positions.length,
      columnCount: columns.length,
      columns,
      positions,
      summaryCn: positions.length === 0 ? '当前未发现自搭残留脚手架方块。' : `当前共有 ${positions.length} 格自搭脚手架（共 ${columns.length} 处柱位）。`,
    };
    cachedScafSnap = fallbackRes;
    return fallbackRes;
  };
  const listLiveScaffoldingColumns = async () => {
    const snap = cachedScafSnap ?? (await queryLiveScaffolds());
    if (!snap || !Array.isArray(snap.columns)) return [];
    return snap.columns.filter((c) => c && Number.isFinite(c.x) && Number.isFinite(c.z) && Number.isFinite(c.minY) && Number.isFinite(c.maxY) && Array.isArray(c.blockNames) && c.blockNames.includes('scaffolding'));
  };
  const recordPlacedScaffolds = (positions, itemName) => {
    if (!Array.isArray(positions) || positions.length === 0) return;
    const cleanItem = itemName ? cleanName(itemName) : '';
    for (const p of positions) {
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) continue;
      scaffoldsPlaced.push(cleanItem ? { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z), itemName: cleanItem } : { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });
    }
    invalidateScafCache();
  };
  const mvNear = async (pos, distance, timeoutMs = 5500, prevCur = null, extra = null) => {
    if (typeof api.actions.moveNear !== 'function' || api.aborted) return { res: null, cur: prevCur };
    const mv = await api.actions.moveNear({
      position: pos,
      distance,
      verticalTolerance: 3,
      maxDropDown: 3,
      timeoutMs,
      ...(hasFenceGateInBp ? { allowFenceGates: true } : {}),
      ...(extra && typeof extra === 'object' ? extra : {}),
    });
    if (api.aborted) return { res: mv, cur: prevCur };
    const nextCur = (await api.sense.vitals?.())?.position ?? prevCur;
    return { res: mv, cur: nextCur };
  };
  const stepOffBlock = async (bpPos, startCur, forceMove = false) => {
    let cur = startCur ?? (await refreshCur(null));
    if (api.aborted || !cur || typeof api.actions.moveNear !== 'function') return cur;
    if (!forceMove && !isFootBlock(cur, bpPos)) return cur;
    if (typeof api.sense.findSafeSpot === 'function') {
      const sp = await api.sense.findSafeSpot({ around: bpPos, minRadius: 1.6, maxRadius: 3.5, avoidSelfRadius: 0.9, maxYDelta: 3, requireAirFeet: true });
      if (api.aborted) return cur;
      if (sp?.found && sp.position) {
        const mv = await mvNear(sp.position, 0.4, 4500, cur);
        cur = mv.cur;
        if (api.aborted || (cur && !isFootBlock(cur, bpPos))) return cur;
      }
    }
    const sy = Math.floor(bpPos.y);
    const dirs = [[2, 0, 0.6], [0, 2, 0.6], [-2, 0, 0.6], [0, -2, 0.6], [1, 1, 0.3], [-1, 1, 0.3], [-1, -1, 0.3], [1, -1, 0.3], [1, 0, 0.15], [0, 1, 0.15], [-1, 0, 0.15], [0, -1, 0.15]];
    for (const [dx, dz, dist] of dirs) {
      if (api.aborted) break;
      const mv = await mvNear({ x: bpPos.x + dx + 0.5, y: sy, z: bpPos.z + dz + 0.5 }, dist, 4000, cur);
      cur = mv.cur;
      if (api.aborted || (cur && !isFootBlock(cur, bpPos))) return cur;
    }
    return cur;
  };
  const cleanupAllScaffolds = async (startCur) => {
    if (typeof api.actions.reclaimScaffolds !== 'function' || api.aborted) {
      return { cur: startCur, reclaimed: 0, remaining: 0 };
    }
    let cur = startCur ?? (await refreshCur(null));
    let knownScaffolds = scaffoldsPlaced;
    if (knownScaffolds.length === 0 && !api.aborted) {
      const preSnap = await queryLiveScaffolds();
      if (Array.isArray(preSnap?.positions) && preSnap.positions.length > 0) knownScaffolds = preSnap.positions;
    }
    // 若仍在高屋顶上且有脚手架待拆，先沿安全路径下到地面层，避免人还站在屋顶上就把下楼脚手架拆掉
    if (cur && knownScaffolds.length > 0 && bp?.bounds?.min && Math.floor(cur.y) >= bp.bounds.min.y + 4 && typeof api.actions.moveNear === 'function') {
      const groundTarget = bp.doorOutside
        ? { x: bp.doorOutside.x + 0.5, y: bp.doorOutside.y, z: bp.doorOutside.z + 0.5 }
        : { x: knownScaffolds[0].x + 0.5, y: bp.bounds.min.y + 1, z: knownScaffolds[0].z + 0.5 };
      const downRes = await mvNear(groundTarget, 2.5, climbTimeoutMs(Math.floor(cur.y) - groundTarget.y, 5500), cur, { maxDropDown: 3 });
      cur = downRes.cur;
      if (!api.aborted && cur && Math.floor(cur.y) >= bp.bounds.min.y + 4 && Math.floor(cur.y) - groundTarget.y <= 10 && !isOk(downRes.res)) {
        const downFallback = await mvNear(groundTarget, 2.5, climbTimeoutMs(Math.floor(cur.y) - groundTarget.y, 5500), cur, { maxDropDown: 5 });
        cur = downFallback.cur;
      }
    }
    if (knownScaffolds.length > 0 && cur) {
      const stoodOn = knownScaffolds.find((q) => isFootBlock(cur, q));
      if (stoodOn) cur = await stepOffBlock(stoodOn, cur, true);
    }
    let totalReclaimed = 0;
    const liveSnapForClean = cachedScafSnap ?? (await queryLiveScaffolds());
    const scafColsKnown = new Set();
    for (const c of Array.isArray(liveSnapForClean?.columns) ? liveSnapForClean.columns : []) {
      if (c && Number.isFinite(c.x) && Number.isFinite(c.z) && Array.isArray(c.blockNames) && c.blockNames.includes('scaffolding')) {
        scafColsKnown.add(`${c.x},${c.z}`);
      }
    }
    for (const q of scaffoldsPlaced) {
      if (q && Number.isFinite(q.x) && Number.isFinite(q.z) && cleanName(q.itemName) === 'scaffolding') {
        scafColsKnown.add(`${Math.floor(q.x)},${Math.floor(q.z)}`);
      }
    }
    const inspectedColIsScaf = new Map();
    let recRes = await api.actions.reclaimScaffolds({
      positions: scaffoldsPlaced,
      blueprintId: id,
      includeActive: true,
    }).catch(() => null);
    totalReclaimed += finiteNonNeg(recRes?.reclaimedCount ?? 0);
    if (totalReclaimed > 0) invalidateScafCache();
    let rem = Array.isArray(recRes?.remainingPositions) ? recRes.remainingPositions : [];
    let stallHops = 0;
    for (let hop = 0; hop < 16 && rem.length > 0 && !api.aborted; hop++) {
      cur = await refreshCur(cur);
      if (api.aborted) break;
      const colMap = new Map();
      for (const p0 of rem) {
        if (!p0 || !Number.isFinite(p0.x) || !Number.isFinite(p0.y) || !Number.isFinite(p0.z)) continue;
        const px = Math.floor(p0.x), py = Math.floor(p0.y), pz = Math.floor(p0.z);
        const ck = `${px},${pz}`;
        let col = colMap.get(ck);
        if (!col) {
          col = { key: ck, x: px, z: pz, minY: py, maxY: py, positions: [] };
          colMap.set(ck, col);
        }
        col.minY = Math.min(col.minY, py);
        col.maxY = Math.max(col.maxY, py);
        col.positions.push({ x: px, y: py, z: pz });
      }
      const remCols = [...colMap.values()].sort((a, b) => {
        const da = cur ? Math.hypot(cur.x - (a.x + 0.5), cur.z - (a.z + 0.5)) : 0;
        const db = cur ? Math.hypot(cur.x - (b.x + 0.5), cur.z - (b.z + 0.5)) : 0;
        return da - db;
      });
      const col = remCols[Math.min(stallHops, remCols.length - 1)];
      if (!col) break;
      col.positions.sort((a, b) => a.y - b.y);
      let isBambooTower = false;
      let scafMinY = col.minY;
      if (col.positions.length >= 2) {
        if (scafColsKnown.has(col.key)) {
          isBambooTower = true;
          scafMinY = col.minY;
          if (!inspectedColIsScaf.has(col.key) && typeof api.sense.inspectBlock === 'function') {
            const b0 = await api.sense.inspectBlock({ position: { x: col.x, y: col.minY, z: col.z } }).catch(() => null);
            if (api.aborted) break;
            const n0 = b0?.found ? cleanName(b0.name) : '';
            if (n0 && n0 !== 'scaffolding') {
              let foundY = col.minY;
              for (let yi = 1; yi < Math.min(col.positions.length, 4); yi++) {
                const candidateY = col.positions[yi].y;
                const b1 = await api.sense.inspectBlock({ position: { x: col.x, y: candidateY, z: col.z } }).catch(() => null);
                if (api.aborted) break;
                if (b1?.found && cleanName(b1.name) === 'scaffolding') { foundY = candidateY; break; }
              }
              scafMinY = foundY;
              inspectedColIsScaf.set(col.key, { hasScaffolding: true, scafMinY: foundY });
            } else {
              inspectedColIsScaf.set(col.key, { hasScaffolding: true, scafMinY: col.minY });
            }
          } else if (inspectedColIsScaf.has(col.key)) {
            scafMinY = inspectedColIsScaf.get(col.key).scafMinY;
          }
        } else if (inspectedColIsScaf.has(col.key)) {
          const info = inspectedColIsScaf.get(col.key);
          isBambooTower = info.hasScaffolding;
          scafMinY = info.scafMinY;
        } else if (typeof api.sense.inspectBlock === 'function') {
          const b0 = await api.sense.inspectBlock({ position: { x: col.x, y: col.minY, z: col.z } }).catch(() => null);
          if (api.aborted) break;
          if (b0?.found && cleanName(b0.name) === 'scaffolding') {
            isBambooTower = true;
            scafMinY = col.minY;
            inspectedColIsScaf.set(col.key, { hasScaffolding: true, scafMinY: col.minY });
          } else {
            const secondY = col.positions[1].y;
            const b1 = await api.sense.inspectBlock({ position: { x: col.x, y: secondY, z: col.z } }).catch(() => null);
            if (api.aborted) break;
            if (b1?.found && cleanName(b1.name) === 'scaffolding') {
              isBambooTower = true;
              scafMinY = secondY;
              inspectedColIsScaf.set(col.key, { hasScaffolding: true, scafMinY: secondY });
            } else {
              inspectedColIsScaf.set(col.key, { hasScaffolding: false, scafMinY: col.minY });
            }
          }
        }
      }
      const target = isBambooTower
        ? { x: col.x, y: scafMinY, z: col.z }
        : { x: col.x, y: col.maxY, z: col.z };
      const moveTargetY = isBambooTower
        ? Math.max(bp?.bounds?.min?.y ?? scafMinY, scafMinY)
        : Math.max(bp?.bounds?.min?.y ?? col.maxY, col.maxY - 1);
      const moveDist = isBambooTower ? 2.5 : 3.0;
      if (cur && isFootBlock(cur, target)) {
        cur = await stepOffBlock(target, cur, true);
        if (api.aborted) break;
      } else if (typeof api.actions.moveNear === 'function') {
        const mv = await mvNear(
          { x: target.x + 0.5, y: moveTargetY, z: target.z + 0.5 },
          moveDist,
          5500,
          cur,
        );
        cur = mv.cur;
        if (api.aborted) break;
        if (cur && isFootBlock(cur, target)) {
          cur = await stepOffBlock(target, cur, true);
          if (api.aborted) break;
        }
      }
      recRes = await api.actions.reclaimScaffolds({
        positions: rem,
        blueprintId: id,
        includeActive: true,
      }).catch(() => null);
      if (api.aborted) break;
      const got = finiteNonNeg(recRes?.reclaimedCount ?? 0);
      totalReclaimed += got;
      if (got > 0) invalidateScafCache();
      const nextRem = Array.isArray(recRes?.remainingPositions) ? recRes.remainingPositions : [];
      if (got === 0 && nextRem.length >= rem.length) {
        stallHops += 1;
        if (stallHops >= 3) { rem = nextRem; break; }
      } else {
        stallHops = 0;
      }
      rem = nextRem;
    }
    return { cur, reclaimed: totalReclaimed, remaining: rem.length };
  };
  if (cleanScaffoldsOnly) {
    const cleanOnly = await cleanupAllScaffolds(null);
    if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted', placedCount: 0, clearedCount: 0 };
    const afterSnap = await queryLiveScaffolds();
    const remaining = Math.max(cleanOnly.remaining, cleanOnly.reclaimed > 0 && afterSnap.totalCount === 0 ? 0 : (afterSnap.totalCount || cleanOnly.remaining));
    return {
      ok: remaining === 0,
      outcome: remaining === 0 ? 'success' : 'failure',
      status: remaining === 0 ? 'scaffolds_cleaned' : 'partial',
      id, label: bp.label || id,
      placedCount: 0, clearedCount: 0,
      scaffoldsReclaimed: cleanOnly.reclaimed,
      scaffoldsRemaining: remaining,
      ...(Array.isArray(afterSnap?.columns) && afterSnap.columns.length > 0 ? { scaffoldColumns: afterSnap.columns.slice(0, 8) } : {}),
      ...(typeof afterSnap?.summaryCn === 'string' && afterSnap.summaryCn !== '' ? { scaffoldSummary: afterSnap.summaryCn } : {}),
      ...(remaining > 0 ? { reason: 'scaffolds_remaining' } : {}),
    };
  }
  let coBuildEntered = false;
  let sawCoBuilders = false;
  const coBuilderNames = new Set();
  const recordCoBuilders = (list) => {
    if (!Array.isArray(list) || list.length === 0) return;
    sawCoBuilders = true;
    for (const b of list) {
      const n = typeof b?.username === 'string' && b.username.trim() !== ''
        ? b.username.trim()
        : (typeof b?.entityId === 'string' && b.entityId.trim() !== '' ? b.entityId.trim() : '');
      if (n !== '') coBuilderNames.add(n);
    }
  };
  const enterCoBuild = async () => {
    if (coBuildEntered || api.aborted || typeof api.actions.manageBlueprint !== 'function') return null;
    const r = await api.actions.manageBlueprint({ action: 'cobuild_enter', id }).catch(() => null);
    if (r && r.coBuild === true) {
      coBuildEntered = true;
      recordCoBuilders(r.otherActiveBuilders);
      return r;
    }
    return null;
  };
  const leaveCoBuild = async () => {
    if (!coBuildEntered || typeof api.actions.manageBlueprint !== 'function') return;
    coBuildEntered = false;
    await api.actions.manageBlueprint({ action: 'cobuild_leave', id }).catch(() => {});
  };
  const queryCoBuildStatus = async () => {
    if (api.aborted || typeof api.sense.blueprintStore !== 'function') return null;
    const r = await api.sense.blueprintStore({ action: 'cobuild_status', id }).catch(() => null);
    if (r && r.coBuild === true) {
      recordCoBuilders(r.otherActiveBuilders);
      return r;
    }
    return null;
  };
  const claimCoBuildBatch = async (items) => {
    if (api.aborted || !Array.isArray(items) || items.length === 0 || typeof api.sense.blueprintStore !== 'function') return null;
    const candidates = items.map((c) => ({ key: posKey(c), x: c.x, y: c.y, z: c.z, role: c.role }));
    const r = await api.sense.blueprintStore({ action: 'cobuild_claim', id, candidates }).catch(() => null);
    if (r && r.coBuild === true && Array.isArray(r.claimedKeys)) {
      recordCoBuilders(r.otherActiveBuilders);
      return r;
    }
    return null;
  };
  const isLiveAirBlock = async (pos) => {
    if (api.aborted || typeof api.sense.inspectBlock !== 'function') return false;
    const blk = await api.sense.inspectBlock({ position: { x: pos.x, y: pos.y, z: pos.z } }).catch(() => null);
    if (!blk || blk.found !== true) return false;
    const bn = cleanName(blk.name);
    return bn === '' || bn === 'air' || bn === 'cave_air' || bn === 'void_air';
  };
  const isLiveNonEmptyOccupied = async (pos) => {
    if (api.aborted || typeof api.sense.inspectBlock !== 'function') return false;
    const blk = await api.sense.inspectBlock({ position: { x: pos.x, y: pos.y, z: pos.z } }).catch(() => null);
    if (!blk || blk.found !== true) return false;
    const bn = cleanName(blk.name);
    if (bn === '' || EMPTY_LIQ.has(bn) || isFoliage(bn)) return false;
    return true;
  };
  if (report.summary?.state === 'intact') {
    let deferredCoBuilders = [];
    let shouldCleanIntact = cleanMode !== 'never';
    if (cleanMode === 'on_complete') {
      const cb = await queryCoBuildStatus();
      if (cb && cb.canAutoCleanScaffolds === false && Array.isArray(cb.otherActiveBuilders) && cb.otherActiveBuilders.length > 0) {
        shouldCleanIntact = false;
        deferredCoBuilders = cb.otherActiveBuilders.map((b) => b.username || b.entityId).filter(Boolean);
      }
    }
    const cleanAlready = shouldCleanIntact ? await cleanupAllScaffolds(null) : { cur: null, reclaimed: 0, remaining: 0 };
    const keptSnap = !shouldCleanIntact ? await queryLiveScaffolds() : null;
    if (typeof api.actions.manageBlueprint === 'function') await api.actions.manageBlueprint({ action: 'sync_verify', id });
    return {
      ok: true, outcome: 'success', status: 'already_intact', id, label: bp.label || id,
      placedCount: 0, clearedCount: 0,
      ...(coBuilderNames.size > 0 ? { coBuilders: [...coBuilderNames] } : {}),
      ...(deferredCoBuilders.length > 0 ? { scaffoldsDeferredForCoBuilders: deferredCoBuilders } : {}),
      ...(cleanAlready.reclaimed > 0 ? { scaffoldsReclaimed: cleanAlready.reclaimed } : {}),
      ...(cleanAlready.remaining > 0 ? { scaffoldsRemaining: cleanAlready.remaining } : {}),
      ...(keptSnap && keptSnap.totalCount > 0 ? {
        scaffoldsKept: keptSnap.totalCount,
        scaffoldsRemaining: keptSnap.totalCount,
        scaffoldColumns: keptSnap.columns.slice(0, 8),
        scaffoldSummary: keptSnap.summaryCn,
        ...(deferredCoBuilders.length > 0
          ? { scaffoldNote: `同伴 ${deferredCoBuilders.join('、')} 仍在协同施工本蓝图，为避免抽梯已暂保留周边 ${keptSnap.totalCount} 格脚手架，待最后一位完工后再统一拆除。` }
          : {}),
      } : {}),
      ...summarizeReportCounts(report, true),
      passes: 0, integrity: report.summary,
      ...((report.supersededCount ?? 0) > 0 ? { supersededCount: report.supersededCount, ...(Array.isArray(report.supersededByIds) ? { supersededByIds: report.supersededByIds } : {}) } : {}),
      ...(report.enclosure ? { enclosure: report.enclosure } : {}), ...(Array.isArray(report.materialSubstitutions) && report.materialSubstitutions.length > 0 ? { materialSubstitutions: report.materialSubstitutions } : {}),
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
  let totalScaffoldsUsed = 0, scaffoldExhausted = false, idleScafRecycles = 0;
  const bpHeight = bp?.bounds?.min && bp?.bounds?.max ? Math.max(1, bp.bounds.max.y - bp.bounds.min.y + 1) : 8;
  const maxTotalScaffolds = Math.min(64, Math.max(24, bpHeight * 2));
  const NO_PROGRESS_STALL_MS = 28_000;
  let lastProgressAt = Date.now(), stalledNoProgress = false;
  const markProgress = () => { lastProgressAt = Date.now(); };
  const isStalled = () => {
    if (Date.now() - lastProgressAt >= NO_PROGRESS_STALL_MS) {
      stalledNoProgress = true;
      return true;
    }
    return false;
  };
  let materialShortfallSkips = 0, reachFailureSkips = 0;
  let minUnreachableY = Infinity, maxUnreachableY = -Infinity;
  const noteUnreachablePos = (pos) => {
    reachFailureSkips += 1;
    if (pos && Number.isFinite(pos.y)) {
      const py = Math.floor(pos.y);
      if (py < minUnreachableY) minUnreachableY = py;
      if (py > maxUnreachableY) maxUnreachableY = py;
    }
  };
  let knownScaffoldingCount = 0;
  const orientationRepairTried = new Set(), failedDetails = [], cellScaffoldRetries = new Map(), blockedByPlayers = [], blockedPlayerKeys = new Set(), upperWalkFailsByStartY = new Map(), failedRoofSteps = new Set();
  const recordPlayerBlocked = (pos, res, itemName) => {
    const k = posKey(pos);
    if (blockedPlayerKeys.has(k)) return;
    blockedPlayerKeys.add(k);
    if (blockedByPlayers.length < 12) {
      const pn = typeof res?.playerName === 'string' && res.playerName.trim() !== ''
        ? res.playerName.trim()
        : (typeof res?.output?.playerName === 'string' ? res.output.playerName.trim() : 'player');
      blockedByPlayers.push({ x: pos.x, y: pos.y, z: pos.z, playerName: pn, ...(itemName ? { itemName } : {}) });
    }
  };
  const tickProgress = async (force = false) => {
    markProgress();
    actionCounter += 1;
    if ((force || actionCounter % 8 === 0) && typeof api.actions.noteProgress === 'function' && !api.aborted) {
      await api.actions.noteProgress({ label: `blueprint:${id}` });
    }
  };
  let roofClimbAttempts = 0, roofClimbAtY = -Infinity;
  const baseFloorY = () => (bp?.doorOutside && Number.isFinite(bp.doorOutside.y) ? Math.floor(bp.doorOutside.y) : (bp?.bounds?.min ? Math.floor(bp.bounds.min.y) : 0));
  const isNearGroundFloor = (cur) => {
    if (!cur || !bp?.bounds?.min) return true;
    return Math.floor(cur.y) <= Math.max(bp.bounds.min.y + 3, baseFloorY() + 3);
  };
  const isInsideFootprint = (pos) => {
    if (!pos || !bp?.bounds?.min || !bp?.bounds?.max) return false;
    return pos.x >= bp.bounds.min.x && pos.x <= bp.bounds.max.x + 1
      && pos.z >= bp.bounds.min.z && pos.z <= bp.bounds.max.z + 1;
  };
  const hasBlueprintBlockAbove = (x, z, yFrom, yTo, presentSet) => {
    if (!presentSet || presentSet.size === 0 || yFrom > yTo) return false;
    for (let y = yFrom; y <= yTo; y++) {
      if (presentSet.has(`${x},${y},${z}`)) return true;
    }
    return false;
  };
  const hasRoofLayerStrictlyBetween = (cur, targetY, presentSet, bpMap) => {
    if (!cur || !presentSet || presentSet.size === 0 || !bpMap) return false;
    const cy = Math.floor(cur.y);
    if (targetY <= cy + 2) return false;
    const cx = Math.floor(cur.x), cz = Math.floor(cur.z);
    if (hasBlueprintBlockAbove(cx, cz, cy + 2, Math.min(targetY - 1, cy + 24), presentSet)) return true;
    if (!isInsideFootprint(cur)) return false;
    const nearGround = isNearGroundFloor(cur);
    let localCanopy = 0, deckBelowTarget = 0;
    for (const k of presentSet) {
      const b = bpMap.get(k);
      if (!b || (b.role !== 'roof' && b.role !== 'floor')) continue;
      if (b.y >= cy + 2 && b.y < targetY) {
        if (Math.abs(b.x - cx) <= 1 && Math.abs(b.z - cz) <= 1) {
          localCanopy += 1;
          if (localCanopy >= 4) return true;
        }
        if (nearGround) {
          deckBelowTarget += 1;
          if (deckBelowTarget >= 4) return true;
        }
      }
    }
    return false;
  };
  const hasOverheadRoofLayer = (cur, targetY, presentSet, bpMap) => {
    if (!cur || !presentSet || presentSet.size === 0 || !bpMap) return false;
    const cy = Math.floor(cur.y);
    if (targetY < cy + 2) return false;
    const cx = Math.floor(cur.x), cz = Math.floor(cur.z);
    if (hasBlueprintBlockAbove(cx, cz, cy + 2, Math.min(targetY, cy + 24), presentSet)) return true;
    if (!isInsideFootprint(cur)) return false;
    const nearGround = isNearGroundFloor(cur);
    let localCanopy = 0, deckBelowTarget = 0, roofAtTarget = 0;
    for (const k of presentSet) {
      const b = bpMap.get(k);
      if (!b || (b.role !== 'roof' && b.role !== 'floor')) continue;
      if (b.y >= cy + 2 && b.y <= targetY && Math.abs(b.x - cx) <= 1 && Math.abs(b.z - cz) <= 1) {
        localCanopy += 1;
        if (localCanopy >= 4) return true;
      }
      if (nearGround) {
        if (b.y >= cy + 2 && b.y < targetY) {
          deckBelowTarget += 1;
          if (deckBelowTarget >= 4) return true;
        } else if (b.role === 'roof' && b.y === targetY && b.y >= cy + 2) {
          roofAtTarget += 1;
        }
      }
    }
    return nearGround && roofAtTarget >= 6;
  };
  const exitHouseIfInside = async (cur) => {
    if (!cur || api.aborted || !isInsideFootprint(cur) || !isNearGroundFloor(cur) || !bp?.doorOutside || typeof api.actions.moveNear !== 'function') return cur;
    const mvOut = await mvNear({ x: bp.doorOutside.x + 0.5, y: bp.doorOutside.y, z: bp.doorOutside.z + 0.5 }, 1.5, 4500, cur);
    return mvOut.cur ?? cur;
  };
  const findBuiltRoofStep = (t, cur, presentSet, bpMap) => {
    if (!cur || !presentSet || presentSet.size === 0 || !bpMap) return null;
    const cy = Math.floor(cur.y);
    const maxStepUp = isNearGroundFloor(cur) ? 2 : 3;
    let best = null, bestScore = Infinity;
    for (const k of presentSet) {
      const b = bpMap.get(k);
      if (!b || (b.role !== 'roof' && b.role !== 'wall' && b.role !== 'floor')) continue;
      if (b.y < cy - 3 || b.y > t.y - 1) continue;
      const standY = b.y + 1;
      if (standY > cy + maxStepUp || standY < cy - 2) continue;
      if (presentSet.has(`${b.x},${b.y + 1},${b.z}`) || presentSet.has(`${b.x},${b.y + 2},${b.z}`)) continue;
      if (failedRoofSteps.has(`${b.x},${standY},${b.z}`)) continue;
      const standPos = { x: b.x + 0.5, y: standY, z: b.z + 0.5 };
      if (eyeDist(standPos, t) > reachMax) continue;
      const jumpCost = standY > cy ? (standY - cy) * 2.5 : 0;
      const distCost = Math.hypot(cur.x - standPos.x, cur.z - standPos.z);
      const score = jumpCost + distCost;
      if (score < bestScore) { bestScore = score; best = standPos; }
    }
    return best;
  };
  const hasUnbuiltBlueprintCellInCol = (px, pz, yFrom, yTo, bpMap, presentSet) => {
    if (!bpMap || yFrom > yTo) return false;
    for (let y = yFrom; y <= yTo; y++) {
      const k = `${px},${y},${pz}`;
      if (bpMap.has(k) && (!presentSet || !presentSet.has(k))) return true;
    }
    return false;
  };
  const DELICATE_BP_ROLES = new Set(['door', 'fence_gate', 'torch', 'window', 'furnishing', 'farmland', 'water']);
  const isDelicateBlueprintCell = (spec) => {
    if (!spec) return false;
    if (DELICATE_BP_ROLES.has(spec.role)) return true;
    const n = cleanName(spec.itemName);
    return n.endsWith('_stairs') || n.endsWith('_slab') || isDoorName(n) || isFenceName(n) || isFenceGateName(n);
  };
  const isSolidTerrainSupportAt = async (px, sy, pz, presentSet) => {
    if (presentSet && presentSet.has(`${px},${sy},${pz}`)) return true;
    if (api.aborted || typeof api.sense.inspectBlock !== 'function') return false;
    const blk = await api.sense.inspectBlock({ position: { x: px, y: sy, z: pz } }).catch(() => null);
    if (!blk || blk.found !== true) return false;
    const bn = cleanName(blk.name);
    return Boolean(bn && !EMPTY_LIQ.has(bn) && !isFoliage(bn));
  };
  const tryHorizontalCantilever = async (t, cur, anchorCol, presentSet = null, bpMap = null) => {
    if (!cur || !anchorCol || api.aborted || isStalled() || scaffoldExhausted || knownScaffoldingCount <= 0 || totalScaffoldsUsed >= maxTotalScaffolds || typeof api.actions.place !== 'function') {
      return { extended: false, cur };
    }
    const standY = Math.floor(cur.y);
    if (standY < t.y - 3) return { extended: false, cur };
    if (hDist(cur, t) <= reachMax - 0.1 || hDist(cur, t) > reachMax + 4.5) return { extended: false, cur };
    let curX = Math.floor(cur.x), curZ = Math.floor(cur.z);
    let placedAny = false;
    for (let step = 0; step < 4 && !api.aborted && !isStalled() && !scaffoldExhausted && knownScaffoldingCount > 0 && totalScaffoldsUsed < maxTotalScaffolds; step++) {
      if (eyeDist(cur, t) <= reachMax) return { extended: placedAny, cur };
      const curD = Math.hypot(curX + 0.5 - (t.x + 0.5), curZ + 0.5 - (t.z + 0.5));
      const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]]
        .map(([sx, sz]) => {
          const nx = curX + sx, nz = curZ + sz;
          const mDist = Math.abs(nx - anchorCol.x) + Math.abs(nz - anchorCol.z);
          const nextD = Math.hypot(nx + 0.5 - (t.x + 0.5), nz + 0.5 - (t.z + 0.5));
          return { sx, sz, nx, nz, mDist, nextD };
        })
        .filter((d) => d.mDist <= 4 && d.nextD < curD - 0.05)
        .sort((a, b) => a.nextD - b.nextD);
      if (dirs.length === 0) break;
      let stepped = false;
      for (const d of dirs) {
        if (api.aborted || isStalled()) break;
        const cPos = { x: d.nx, y: standY - 1, z: d.nz };
        const ck = posKey(cPos);
        if ((presentSet && presentSet.has(ck)) || (bpMap && bpMap.has(ck))) continue;
        let alreadyScaf = false;
        if (typeof api.sense.inspectBlock === 'function') {
          const [blkFloor, blkFeet, blkHead] = await Promise.all([
            api.sense.inspectBlock({ position: cPos }).catch(() => null),
            api.sense.inspectBlock({ position: { x: d.nx, y: standY, z: d.nz } }).catch(() => null),
            api.sense.inspectBlock({ position: { x: d.nx, y: standY + 1, z: d.nz } }).catch(() => null),
          ]);
          const fName = blkFloor?.found ? cleanName(blkFloor.name) : '';
          if (fName === 'scaffolding') {
            alreadyScaf = true;
          } else if (blkFloor?.found && fName && !EMPTY_LIQ.has(fName) && !isFoliage(fName)) {
            continue;
          }
          const ftName = blkFeet?.found ? cleanName(blkFeet.name) : '';
          if (blkFeet?.found && ftName && !EMPTY_LIQ.has(ftName) && !isFoliage(ftName) && ftName !== 'scaffolding') continue;
          const hdName = blkHead?.found ? cleanName(blkHead.name) : '';
          if (blkHead?.found && hdName && !EMPTY_LIQ.has(hdName) && !isFoliage(hdName) && hdName !== 'scaffolding') continue;
        }
        if (!alreadyScaf) {
          const supportSide = d.sx === 1 ? 'west' : d.sx === -1 ? 'east' : d.sz === 1 ? 'north' : 'south';
          const pRes = await api.actions.place({ position: cPos, itemName: 'scaffolding', supportSide });
          if (api.aborted) return { extended: placedAny, cur };
          if (!isOk(pRes)) continue;
          knownScaffoldingCount = Math.max(0, knownScaffoldingCount - 1);
          recordPlacedScaffolds([cPos], 'scaffolding');
          totalScaffoldsUsed += 1;
          placedAny = true;
          markProgress();
        }
        const mv = await mvNear({ x: d.nx + 0.5, y: standY, z: d.nz + 0.5 }, 0.45, 3500, cur, { verticalTolerance: 1, allowPlace: false, allowDig: false });
        cur = await refreshCur(mv.cur ?? cur);
        if (api.aborted || !cur) return { extended: placedAny, cur };
        if (Math.floor(cur.y) < standY - 1) return { extended: placedAny, cur };
        if (Math.floor(cur.x) === d.nx && Math.floor(cur.z) === d.nz) {
          curX = d.nx;
          curZ = d.nz;
          stepped = true;
          break;
        }
      }
      if (!stepped) break;
    }
    return { extended: placedAny || eyeDist(cur, t) <= reachMax, cur };
  };
  const tryReuseOrExtendScaffolding = async (t, cur, presentSet = null, bpMap = null) => {
    if (!cur || api.aborted || isStalled() || typeof api.actions.moveNear !== 'function') return { reused: false, cur };
    const cols = await listLiveScaffoldingColumns();
    if (cols.length === 0 || api.aborted) return { reused: false, cur };
    const cy = Math.floor(cur.y);
    const cands = [];
    for (const col of cols) {
      if (col.maxY < col.minY) continue;
      const dColT = Math.hypot(col.x + 0.5 - (t.x + 0.5), col.z + 0.5 - (t.z + 0.5));
      const directReach = dColT <= reachMax - 0.1;
      const cantileverReach = !directReach && dColT <= reachMax + 4.5 && knownScaffoldingCount > 0;
      const deckAdjacent = !directReach && !cantileverReach && presentSet && [[-1, 0], [1, 0], [0, -1], [0, 1]].some(([ox, oz]) =>
        presentSet.has(`${col.x + ox},${col.maxY},${col.z + oz}`) || presentSet.has(`${col.x + ox},${col.maxY - 1},${col.z + oz}`),
      ) && dColT <= 10;
      if (!directReach && !cantileverReach && !deckAdjacent) continue;
      const tallEnough = col.maxY + 1 >= Math.max(t.y - 2, cy + 2);
      const needsExtend = !tallEnough;
      if (needsExtend) {
        if (knownScaffoldingCount <= 0 || scaffoldExhausted || totalScaffoldsUsed >= maxTotalScaffolds || typeof api.actions.pillarScaffold !== 'function') continue;
        if (hasBlueprintBlockAbove(col.x, col.z, col.maxY + 1, t.y + 1, presentSet)) continue;
      }
      const deficit = Math.max(0, (t.y - 1) - (col.maxY + 1));
      const kindScore = directReach ? 0 : cantileverReach ? 10 : 15;
      const heightScore = tallEnough ? 0 : 6 + deficit * 0.5;
      const dCur = Math.hypot(col.x + 0.5 - cur.x, col.z + 0.5 - cur.z);
      cands.push({ col, directReach, cantileverReach, deckAdjacent, tallEnough, score: kindScore + heightScore + dCur * 0.2 });
    }
    if (cands.length === 0) return { reused: false, cur };
    cands.sort((a, b) => a.score - b.score);
    for (const cand of cands.slice(0, 2)) {
      if (api.aborted || isStalled()) break;
      const { col, cantileverReach, deckAdjacent, tallEnough } = cand;
      if (tallEnough) {
        const climbY = Math.min(col.maxY + 1, Math.max(col.minY + 1, t.y - 1));
        const mv = await mvNear(
          { x: col.x + 0.5, y: climbY, z: col.z + 0.5 },
          0.75,
          climbTimeoutMs(climbY - cy),
          cur,
          { verticalTolerance: 1, allowPlace: false, allowDig: false },
        );
        cur = mv.cur ?? cur;
        if (api.aborted || !cur) break;
        if (eyeDist(cur, t) <= reachMax) {
          await tickProgress(true);
          return { reused: true, cur };
        }
        if (Math.floor(cur.y) >= Math.min(climbY - 1, cy + 2)) {
          if (cantileverReach && Math.floor(cur.y) >= col.maxY && knownScaffoldingCount > 0) {
            const cantRes = await tryHorizontalCantilever(t, cur, col, presentSet, bpMap);
            cur = cantRes.cur ?? cur;
            if (api.aborted || !cur) break;
          }
          if (eyeDist(cur, t) <= reachMax || deckAdjacent) {
            await tickProgress(true);
            return { reused: true, cur };
          }
        }
      } else {
        const topY = col.maxY + 1;
        const mv = await mvNear(
          { x: col.x + 0.5, y: topY, z: col.z + 0.5 },
          0.65,
          climbTimeoutMs(topY - cy),
          cur,
          { verticalTolerance: 1, allowPlace: false, allowDig: false },
        );
        cur = mv.cur ?? cur;
        if (api.aborted || !cur) break;
        if (Math.hypot(cur.x - (col.x + 0.5), cur.z - (col.z + 0.5)) > 0.95 || Math.floor(cur.y) < col.maxY) continue;
        let gainedTotal = 0;
        const maxChain = Math.min(6, Math.ceil(Math.max(1, (t.y - Math.floor(cur.y)) / 8)) + 1);
        for (let chain = 0; chain < maxChain && Math.floor(cur.y) < t.y - 1 && !api.aborted && !isStalled() && !scaffoldExhausted && knownScaffoldingCount > 0 && totalScaffoldsUsed < maxTotalScaffolds; chain++) {
          const remDy = t.y - Math.floor(cur.y);
          const wantStep = Math.max(1, Math.min(8, knownScaffoldingCount, remDy - 1, maxTotalScaffolds - totalScaffoldsUsed));
          if (wantStep <= 0) break;
          const sc = await api.actions.pillarScaffold({ count: wantStep, maxHeightDelta: wantStep, allowCheapFromInventory: true, checkFullHeadroom: true });
          if (sc?.reason === 'no_scaffold_blocks' || sc?.reason === 'partial_no_scaffold_blocks') {
            scaffoldExhausted = true;
            setFail('no_scaffold_blocks', sc?.detail);
          }
          const gained = Array.isArray(sc?.placedPositions) ? sc.placedPositions.length : 0;
          if (!api.aborted && gained > 0) {
            if (sc?.itemName === 'scaffolding') knownScaffoldingCount = Math.max(0, knownScaffoldingCount - gained);
            recordPlacedScaffolds(sc.placedPositions, sc?.itemName);
            totalScaffoldsUsed += gained;
            gainedTotal += gained;
            markProgress();
            cur = await refreshCur(cur);
          }
          if (gained === 0 || api.aborted || !cur) break;
        }
        if (eyeDist(cur, t) > reachMax && cantileverReach && knownScaffoldingCount > 0 && Math.floor(cur.y) >= col.maxY) {
          const cantRes = await tryHorizontalCantilever(t, cur, { ...col, maxY: Math.floor(cur.y) - 1 }, presentSet, bpMap);
          cur = cantRes.cur ?? cur;
          if (api.aborted || !cur) break;
        }
        if (gainedTotal > 0 || eyeDist(cur, t) <= reachMax) {
          await tickProgress(true);
          return { reused: true, cur };
        }
      }
    }
    return { reused: false, cur };
  };
  const tryClimbOntoRoofDeck = async (t, cur, presentSet, bpMap) => {
    if (!cur || !presentSet || presentSet.size === 0 || !bpMap || !bp?.bounds?.min || !bp?.bounds?.max) return cur;
    if (scaffoldExhausted || totalScaffoldsUsed >= maxTotalScaffolds || typeof api.actions.pillarScaffold !== 'function') return cur;
    if (isStalled()) return cur;
    const startY = Math.floor(cur.y);
    if (t.y < startY + 3 && !hasOverheadRoofLayer(cur, t.y, presentSet, bpMap)) return cur;
    if (roofClimbAtY === startY && roofClimbAttempts >= 2) return cur;
    if (roofClimbAtY !== startY) { roofClimbAtY = startY; roofClimbAttempts = 0; }
    roofClimbAttempts += 1;
    // 若人在有顶的底层室内，先从门口走到屋外空地，再沿屋外檐边上顶，绝不在室内原地搭柱
    cur = await exitHouseIfInside(cur);
    if (api.aborted || !cur) return cur;
    const liveScafCols = await listLiveScaffoldingColumns();
    if (api.aborted) return cur;
    const cy = Math.floor(cur.y);
    const nearGround = isNearGroundFloor(cur);
    const min = bp.bounds.min, max = bp.bounds.max;
    const maxClimbDy = knownScaffoldingCount >= 4 ? Math.min(32, knownScaffoldingCount + 1) : 6;
    const deckCands = [];
    const unsupportedElevatedCands = [];
    for (const k of presentSet) {
      const b = bpMap.get(k);
      if (!b || (b.role !== 'roof' && b.role !== 'wall' && b.role !== 'floor')) continue;
      const dy = (b.y + 1) - cy;
      if (dy < 2 || dy > maxClimbDy) continue;
      if (presentSet.has(`${b.x},${b.y + 1},${b.z}`) || presentSet.has(`${b.x},${b.y + 2},${b.z}`)) continue;
      const outDirs = [];
      for (const [ox, oz] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        if (!presentSet.has(`${b.x + ox},${b.y},${b.z + oz}`) && !presentSet.has(`${b.x + ox},${b.y + 1},${b.z + oz}`)) {
          outDirs.push([ox, oz]);
        }
      }
      for (const [ox, oz] of outDirs) {
        const px = b.x + ox, pz = b.z + oz;
        // 严禁在屋檐投影下方或任何已有屋顶方块正下方搭上顶柱
        if (hasBlueprintBlockAbove(px, pz, cy + 2, b.y + 3, presentSet)) continue;
        // 反并排重复柱：2.5 格内已有竹脚手架柱时，严禁再在旁边 1–2 格立新柱
        const existingCol = liveScafCols.find((sc) => sc.x === px && sc.z === pz) || null;
        if (!existingCol && liveScafCols.some((sc) => {
          const d = Math.hypot(sc.x - px, sc.z - pz);
          return d > 0 && d <= 2.5;
        })) continue;
        const outsideBounds = px < min.x || px > max.x || pz < min.z || pz > max.z;
        const pollutesBp = knownScaffoldingCount <= 0 && hasUnbuiltBlueprintCellInCol(px, pz, cy, b.y - 1, bpMap, presentSet);
        const dToTarget = Math.hypot(b.x - t.x, b.z - t.z);
        const dFromCur = Math.hypot(px + 0.5 - cur.x, pz + 0.5 - cur.z);
        const cand = { b, px, pz, ox, oz, dy, existingCol, score: (existingCol ? -6 : 0) + (outsideBounds ? 0 : 8) + (pollutesBp ? 30 : 0) + dToTarget + dFromCur * 0.5 };
        if (!nearGround && !existingCol && !presentSet.has(`${px},${cy - 1},${pz}`)) {
          unsupportedElevatedCands.push(cand);
        } else {
          deckCands.push(cand);
        }
      }
    }
    if (deckCands.length === 0 && !nearGround && unsupportedElevatedCands.length > 0 && typeof api.sense.inspectBlock === 'function') {
      unsupportedElevatedCands.sort((a, b) => a.score - b.score);
      for (const cand of unsupportedElevatedCands.slice(0, 4)) {
        if (api.aborted) break;
        if (await isSolidTerrainSupportAt(cand.px, cy - 1, cand.pz, presentSet)) {
          deckCands.push(cand);
          if (deckCands.length >= 2) break;
        }
      }
    }
    if (deckCands.length === 0) return cur;
    deckCands.sort((a, b) => a.score - b.score);
    for (const cand of deckCands.slice(0, 2)) {
      if (api.aborted || isStalled() || scaffoldExhausted || totalScaffoldsUsed >= maxTotalScaffolds) break;
      // 若需 4–5 格高柱（如地面 y=70 上 y=75 阁楼屋檐），在非竹脚手架时先在柱外侧放 2 格缓冲台阶保证下楼 maxDropDown<=3 零摔伤
      if (!cand.existingCol && cand.dy >= 5 && knownScaffoldingCount < cand.dy && totalScaffoldsUsed + 2 < maxTotalScaffolds) {
        const stepX = cand.px + cand.ox, stepZ = cand.pz + cand.oz;
        const stepSupported = nearGround || (await isSolidTerrainSupportAt(stepX, cy - 1, stepZ, presentSet));
        if (stepSupported && !hasBlueprintBlockAbove(stepX, stepZ, cy + 2, cy + 4, presentSet)) {
          const smv = await mvNear({ x: stepX + 0.5, y: cy, z: stepZ + 0.5 }, 0.7, 4500, cur);
          cur = smv.cur;
          if (api.aborted || !cur) break;
          if (Math.hypot(cur.x - (stepX + 0.5), cur.z - (stepZ + 0.5)) <= 1.3) {
            const stepSc = await api.actions.pillarScaffold({ count: 2, maxHeightDelta: 2, allowCheapFromInventory: true, checkFullHeadroom: true });
            if (stepSc?.reason === 'no_scaffold_blocks' || stepSc?.reason === 'partial_no_scaffold_blocks') {
              scaffoldExhausted = true;
              setFail('no_scaffold_blocks', stepSc?.detail);
            }
            if (!api.aborted && Array.isArray(stepSc?.placedPositions) && stepSc.placedPositions.length > 0) {
              if (stepSc?.itemName === 'scaffolding') knownScaffoldingCount = Math.max(0, knownScaffoldingCount - stepSc.placedPositions.length);
              recordPlacedScaffolds(stepSc.placedPositions, stepSc?.itemName);
              totalScaffoldsUsed += stepSc.placedPositions.length;
              markProgress();
              cur = await refreshCur(cur);
            }
            if (api.aborted || !cur) break;
          }
        }
      }
      const targetStartY = cand.existingCol ? cand.existingCol.maxY + 1 : cy;
      const mv = await mvNear(
        { x: cand.px + 0.5, y: targetStartY, z: cand.pz + 0.5 },
        0.7,
        cand.existingCol ? climbTimeoutMs(targetStartY - cy, 5500) : 5500,
        cur,
        cand.existingCol ? { verticalTolerance: 1, allowPlace: false, allowDig: false } : null,
      );
      cur = mv.cur;
      if (api.aborted || !cur) break;
      if (Math.hypot(cur.x - (cand.px + 0.5), cur.z - (cand.pz + 0.5)) > 1.3) continue;
      if (cand.existingCol && Math.floor(cur.y) < cand.existingCol.maxY) continue;
      const maxClimbChain = knownScaffoldingCount > 0 ? Math.min(6, Math.ceil(cand.dy / 6) + 1) : 3;
      for (let chain = 0; chain < maxClimbChain && Math.floor(cur.y) < cand.b.y && !api.aborted && !scaffoldExhausted && totalScaffoldsUsed < maxTotalScaffolds; chain++) {
        const remH = cand.b.y - Math.floor(cur.y);
        const perCallMax = knownScaffoldingCount > 0 ? Math.min(8, knownScaffoldingCount) : 5;
        const wantH = Math.max(1, Math.min(perCallMax, remH, maxTotalScaffolds - totalScaffoldsUsed));
        if (wantH <= 0) break;
        const sc = await api.actions.pillarScaffold({ count: wantH, maxHeightDelta: wantH, allowCheapFromInventory: true, checkFullHeadroom: true });
        if (sc?.reason === 'no_scaffold_blocks' || sc?.reason === 'partial_no_scaffold_blocks') {
          scaffoldExhausted = true;
          setFail('no_scaffold_blocks', sc?.detail);
        }
        const gained = Array.isArray(sc?.placedPositions) ? sc.placedPositions.length : 0;
        if (!api.aborted && gained > 0) {
          if (sc?.itemName === 'scaffolding') knownScaffoldingCount = Math.max(0, knownScaffoldingCount - gained);
          recordPlacedScaffolds(sc.placedPositions, sc?.itemName);
          totalScaffoldsUsed += gained;
          markProgress();
          cur = await refreshCur(cur);
        }
        if (gained === 0 || api.aborted || !cur) break;
        if (knownScaffoldingCount <= 0 && remH > perCallMax) break;
      }
      if (Math.floor(cur.y) >= cand.b.y) {
        const stepMv = await mvNear({ x: cand.b.x + 0.5, y: cand.b.y + 1, z: cand.b.z + 0.5 }, 0.7, 4500, cur);
        cur = stepMv.cur;
        if (api.aborted || !cur) break;
        if (Math.floor(cur.y) >= cand.b.y + 1) {
          roofClimbAttempts = 0;
          await tickProgress(true);
          return cur;
        }
      }
    }
    return cur;
  };
  const moveOutsideForScaffold = async (t, cur) => {
    if (typeof api.actions.moveNear !== 'function' || !cur) return cur;
    // 高处楼层/塔身上严禁套用全局 bounds 外缘坐标，否则会直接跨下塔沿摔落地面
    if (!isNearGroundFloor(cur)) return cur;
    cur = await exitHouseIfInside(cur);
    if (api.aborted || !cur) return cur;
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
        const sp = await api.sense.findSafeSpot({ around: c, minRadius: 0, maxRadius: 2.0, avoidSelfRadius: 0, maxYDelta: 2, requireAirFeet: true });
        if (api.aborted) break;
        if (sp?.found && sp.position) {
          if (Math.abs(Math.floor(sp.position.y) - cy) > 2) continue;
          pos = sp.position;
        }
      }
      const m = await mvNear(pos, 1.2, 5500, cur);
      if (api.aborted) break;
      if (isOk(m.res) || (m.cur && Math.hypot(m.cur.x - cur.x, m.cur.z - cur.z) >= 0.8)) return m.cur;
    }
    return cur;
  };
  const tryScaffoldOnce = async (t, cur, presentSet = null, bpMap = null) => {
    if (!cur || scaffoldExhausted || totalScaffoldsUsed >= maxTotalScaffolds || typeof api.actions.pillarScaffold !== 'function') return { sc: null, cur };
    // 已有屋顶/楼板在头顶时，严禁在室内原地搭脚手架，立刻回报 ceiling_blocked 走屋外上顶路线
    if (hasOverheadRoofLayer(cur, t.y, presentSet, bpMap)) {
      return { sc: { ok: false, outcome: 'failure', reason: 'ceiling_blocked', placedPositions: [], heightGained: 0 }, cur };
    }
    // 反并排重复柱：脚下不在现有竹脚手架柱上但 2.5 格内已有可复用柱子时，优先爬/接长现有柱子
    const liveColsPre = await listLiveScaffoldingColumns();
    if (api.aborted) return { sc: null, cur };
    const selfFx = Math.floor(cur.x), selfFz = Math.floor(cur.z);
    const onScafCol = liveColsPre.some((c) => c.x === selfFx && c.z === selfFz);
    if (!onScafCol && liveColsPre.some((c) => Math.hypot(c.x - selfFx, c.z - selfFz) <= 2.5 && Math.hypot(c.x + 0.5 - (t.x + 0.5), c.z + 0.5 - (t.z + 0.5)) <= reachMax + 4.5 && !hasBlueprintBlockAbove(c.x, c.z, c.maxY + 1, t.y + 1, presentSet))) {
      const reusedRes = await tryReuseOrExtendScaffolding(t, cur, presentSet, bpMap);
      if (reusedRes.reused) {
        return { sc: { ok: true, outcome: 'success', reusedExisting: true, placedPositions: [], heightGained: 0 }, cur: reusedRes.cur };
      }
      cur = reusedRes.cur ?? cur;
    }
    // 水平距离超过手长时，原地向上垫脚也绝不可能够到目标格，严禁在屋外反复乱叠无用圆石柱
    if (hDist(cur, t) > 4.4) return { sc: null, cur };
    const cy = Math.floor(cur.y), dy = t.y - cy;
    // 目标高差过大且背包没有足够竹脚手架时，禁止在地面徒劳垫 3 格圆石废柱
    if (dy > 10 && knownScaffoldingCount < Math.max(1, dy - 3)) {
      return { sc: { ok: false, outcome: 'failure', reason: 'too_high_without_scaffolding', placedPositions: [], heightGained: 0 }, cur };
    }
    const maxStepH = knownScaffoldingCount > 0 ? Math.min(8, knownScaffoldingCount) : 3;
    const wantH = Math.max(1, Math.min(maxStepH, dy - 1, maxTotalScaffolds - totalScaffoldsUsed));
    if (wantH <= 0 || api.aborted) return { sc: null, cur };
    // 非竹脚手架时尽量避开未建造蓝图格，避免把圆石/泥土塞进楼梯/门/窗等蓝图槽位
    if (knownScaffoldingCount <= 0 && bpMap) {
      const cx = Math.floor(cur.x), cz = Math.floor(cur.z);
      if (hasUnbuiltBlueprintCellInCol(cx, cz, cy, cy + wantH - 1, bpMap, presentSet)) {
        const nearGround = isNearGroundFloor(cur);
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = cx + dx, nz = cz + dz;
          if (hDist({ x: nx + 0.5, z: nz + 0.5 }, t) > 4.4) continue;
          if (hasBlueprintBlockAbove(nx, nz, cy + 2, cy + wantH + 1, presentSet)) continue;
          if (hasUnbuiltBlueprintCellInCol(nx, nz, cy, cy + wantH - 1, bpMap, presentSet)) continue;
          if (!nearGround && (!presentSet || !presentSet.has(`${nx},${cy - 1},${nz}`))) continue;
          const smv = await mvNear({ x: nx + 0.5, y: cy, z: nz + 0.5 }, 0.5, 3000, cur);
          if (api.aborted || !smv.cur) return { sc: null, cur: smv.cur ?? cur };
          cur = smv.cur;
          if (Math.floor(cur.x) === nx && Math.floor(cur.z) === nz) break;
        }
        const fx = Math.floor(cur.x), fz = Math.floor(cur.z), fy = Math.floor(cur.y);
        for (let y = fy; y <= fy + wantH - 1; y++) {
          const ck = `${fx},${y},${fz}`;
          const spec = bpMap.get(ck);
          if (spec && (!presentSet || !presentSet.has(ck)) && isDelicateBlueprintCell(spec)) {
            return { sc: { ok: false, outcome: 'failure', reason: 'scaffold_would_pollute_blueprint', placedPositions: [], heightGained: 0 }, cur };
          }
        }
      }
    }
    let sc = await api.actions.pillarScaffold({ count: wantH, maxHeightDelta: wantH, allowCheapFromInventory: true, checkFullHeadroom: true });
    if (sc?.reason === 'no_scaffold_blocks' || sc?.reason === 'partial_no_scaffold_blocks') {
      scaffoldExhausted = true;
      setFail('no_scaffold_blocks', sc?.detail);
    }
    let nextCur = cur;
    if (!api.aborted && Array.isArray(sc?.placedPositions) && sc.placedPositions.length > 0) {
      if (sc?.itemName === 'scaffolding') knownScaffoldingCount = Math.max(0, knownScaffoldingCount - sc.placedPositions.length);
      recordPlacedScaffolds(sc.placedPositions, sc?.itemName);
      totalScaffoldsUsed += sc.placedPositions.length;
      await tickProgress(true);
      nextCur = await refreshCur(cur);
    }
    if (!api.aborted && sc?.itemName === 'scaffolding' && Array.isArray(sc?.placedPositions) && sc.placedPositions.length > 0) {
      const maxChain = Math.min(5, Math.ceil(dy / 8));
      for (let chain = 1; chain < maxChain && !api.aborted && !isStalled() && !scaffoldExhausted && totalScaffoldsUsed < maxTotalScaffolds && knownScaffoldingCount > 0; chain++) {
        const remDy = t.y - Math.floor(nextCur.y);
        if (remDy <= 3) break;
        const wantStep = Math.max(1, Math.min(8, knownScaffoldingCount, remDy - 1, maxTotalScaffolds - totalScaffoldsUsed));
        const sc2 = await api.actions.pillarScaffold({ count: wantStep, maxHeightDelta: wantStep, allowCheapFromInventory: true, checkFullHeadroom: true });
        if (sc2?.reason === 'no_scaffold_blocks' || sc2?.reason === 'partial_no_scaffold_blocks') {
          scaffoldExhausted = true;
          setFail('no_scaffold_blocks', sc2?.detail);
        }
        const gained2 = Array.isArray(sc2?.placedPositions) ? sc2.placedPositions.length : 0;
        if (gained2 > 0) {
          if (sc2?.itemName === 'scaffolding') knownScaffoldingCount = Math.max(0, knownScaffoldingCount - gained2);
          recordPlacedScaffolds(sc2.placedPositions, sc2?.itemName);
          totalScaffoldsUsed += gained2;
          await tickProgress(true);
          nextCur = await refreshCur(nextCur);
          sc = sc2;
        }
        if (gained2 === 0 || sc2?.itemName !== 'scaffolding' || !nextCur) break;
      }
    }
    return { sc, cur: nextCur };
  };
  const findStrictDeckYBetween = (cur, targetY, presentSet, bpMap) => {
    if (!cur || !presentSet || presentSet.size === 0 || !bpMap) return null;
    const cy = Math.floor(cur.y);
    if (targetY <= cy + 2) return null;
    let maxDeckY = null;
    for (const k of presentSet) {
      const b = bpMap.get(k);
      if (!b || (b.role !== 'roof' && b.role !== 'floor')) continue;
      if (b.y >= cy + 2 && b.y < targetY) {
        if (maxDeckY === null || b.y > maxDeckY) maxDeckY = b.y;
      }
    }
    return maxDeckY;
  };
  const tryReachUpperFloorWithoutScaffold = async (t, cur, presentSet = null, bpMap = null) => {
    if (!cur || api.aborted || isStalled() || typeof api.actions.moveNear !== 'function') return { climbed: false, cur };
    const startY = Math.floor(cur.y);
    if (t.y < startY + 2) return { climbed: false, cur };
    const failInfo = upperWalkFailsByStartY.get(startY);
    if (failInfo && failInfo.count >= 2 && t.y >= failInfo.minFailedY) return { climbed: false, cur };

    const deckY = findStrictDeckYBetween(cur, t.y, presentSet, bpMap);
    const minClimbY = Math.max(startY + 2, deckY !== null ? deckY + 1 : startY + 2);
    const dy = t.y - startY;
    const rawGoalY = dy >= 6 ? t.y - 2 : dy >= 5 ? t.y - 1 : dy === 4 ? t.y : Math.min(t.y, startY + 2);
    const goalY = Math.max(minClimbY, rawGoalY);
    const vTol = dy >= 6 && goalY - 2 >= minClimbY ? 2 : 1;

    const candidates = [];
    const seen = new Set();
    const pushCand = (pos, distance, verticalTolerance) => {
      if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return;
      const ck = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)},${verticalTolerance}`;
      if (seen.has(ck)) return;
      seen.add(ck);
      candidates.push({ pos, distance, verticalTolerance });
    };

    if (typeof api.sense.findSafeSpot === 'function') {
      const sp1 = await api.sense.findSafeSpot({
        around: { x: t.x, y: goalY, z: t.z },
        minRadius: 1.0,
        maxRadius: 4.5,
        avoidSelfRadius: 0,
        maxYDelta: 2,
        requireAirFeet: true,
      });
      if (api.aborted) return { climbed: false, cur };
      let safeSpot = sp1?.found && sp1.position && Math.floor(sp1.position.y) >= minClimbY ? sp1.position : null;
      if ((!safeSpot || eyeDist(safeSpot, t) > reachMax) && dy >= 5) {
        const sp2 = await api.sense.findSafeSpot({
          around: { x: t.x, y: Math.max(minClimbY, t.y - 2), z: t.z },
          minRadius: 1.0,
          maxRadius: 4.5,
          avoidSelfRadius: 0,
          maxYDelta: 2,
          requireAirFeet: true,
        });
        if (api.aborted) return { climbed: false, cur };
        if (sp2?.found && sp2.position && Math.floor(sp2.position.y) >= minClimbY) {
          if (!safeSpot || eyeDist(sp2.position, t) < eyeDist(safeSpot, t)) {
            safeSpot = sp2.position;
          }
        }
      }
      if (safeSpot) pushCand(safeSpot, 1.5, 1);
    }

    if (presentSet && presentSet.size > 0 && bpMap) {
      let bestBpPos = null, bestBpScore = Infinity;
      for (const k of presentSet) {
        const b = bpMap.get(k);
        if (!b || (b.role !== 'floor' && b.role !== 'roof' && b.role !== 'wall')) continue;
        const standY = b.y + 1;
        if (standY < minClimbY || standY > t.y + 1) continue;
        if (presentSet.has(`${b.x},${b.y + 1},${b.z}`) || presentSet.has(`${b.x},${b.y + 2},${b.z}`)) continue;
        const standPos = { x: b.x + 0.5, y: standY, z: b.z + 0.5 };
        if (eyeDist(standPos, t) > reachMax) continue;
        const score = Math.hypot(standPos.x - (t.x + 0.5), standPos.z - (t.z + 0.5)) + Math.hypot(cur.x - standPos.x, cur.z - standPos.z) * 0.25;
        if (score < bestBpScore) {
          bestBpScore = score;
          bestBpPos = standPos;
        }
      }
      if (bestBpPos) pushCand(bestBpPos, 1.2, 1);
    }

    pushCand({ x: t.x + 0.5, y: goalY, z: t.z + 0.5 }, 3.2, vTol);

    for (let ci = 0; ci < Math.min(2, candidates.length); ci++) {
      if (api.aborted) break;
      const cand = candidates[ci];
      const mv = await mvNear(cand.pos, cand.distance, climbTimeoutMs(cand.pos.y - startY, ci === 0 ? 6500 : 5000), cur, {
        verticalTolerance: cand.verticalTolerance,
        allowPlace: false,
        allowDig: false,
      });
      cur = mv.cur ?? cur;
      if (api.aborted || !cur) break;
      if (Math.floor(cur.y) >= minClimbY || Math.floor(cur.y) >= startY + 2 || (Math.floor(cur.y) > startY && eyeDist(cur, t) <= reachMax)) {
        upperWalkFailsByStartY.clear();
        await tickProgress(true);
        return { climbed: true, cur };
      }
      if (ci === 0 && mv.res?.reason === 'timeout' && Math.floor(cur.y) <= startY) break;
    }
    const prev = upperWalkFailsByStartY.get(startY);
    upperWalkFailsByStartY.set(startY, {
      count: (prev?.count || 0) + 1,
      minFailedY: Math.min(prev?.minFailedY ?? Infinity, t.y),
    });
    return { climbed: false, cur };
  };
  const climbOrMoveOutside = async (t, cur, presentSet, bpMap) => {
    const beforeClimbY = cur ? Math.floor(cur.y) : 0;
    if (presentSet && bpMap) {
      cur = await tryClimbOntoRoofDeck(t, cur, presentSet, bpMap);
      if (api.aborted || !cur) return cur;
      if (Math.floor(cur.y) > beforeClimbY) {
        if (eyeDist(cur, t) <= reachMax) return cur;
        const step = findBuiltRoofStep(t, cur, presentSet, bpMap);
        if (step) {
          cur = (await mvNear(step, 0.8, 4500, cur)).cur;
          if (api.aborted || !cur || eyeDist(cur, t) <= reachMax) return cur;
        }
        if (!hasOverheadRoofLayer(cur, t.y, presentSet, bpMap)) {
          const outDeck = await tryScaffoldOnce(t, cur, presentSet, bpMap);
          return outDeck.cur;
        }
        return cur;
      }
    }
    if (!cur || !isNearGroundFloor(cur)) return cur;
    const gapY = t.y - Math.floor(cur.y);
    if (gapY > 10 && knownScaffoldingCount < Math.max(1, gapY - 3)) return cur;
    cur = await moveOutsideForScaffold(t, cur);
    if (!api.aborted && cur && t.y >= Math.floor(cur.y) + 2 && !hasOverheadRoofLayer(cur, t.y, presentSet, bpMap)) {
      const out2 = await tryScaffoldOnce(t, cur, presentSet, bpMap);
      cur = out2.cur;
    }
    return cur;
  };
  const tryRecycleIdleScaffoldingColumn = async (t, cur) => {
    if (!cur || api.aborted || isStalled() || idleScafRecycles >= 6 || typeof api.actions.reclaimScaffolds !== 'function' || typeof api.actions.moveNear !== 'function') {
      return { recycled: false, cur };
    }
    const dy = t.y - Math.floor(cur.y);
    if (dy < 4) return { recycled: false, cur };
    if (!scaffoldExhausted && knownScaffoldingCount >= Math.min(16, Math.max(4, dy - 1))) {
      return { recycled: false, cur };
    }
    if (sawCoBuilders) {
      const cb = await queryCoBuildStatus();
      if (api.aborted) return { recycled: false, cur };
      if (cb && cb.canAutoCleanScaffolds === false && Array.isArray(cb.otherActiveBuilders) && cb.otherActiveBuilders.length > 0) {
        return { recycled: false, cur };
      }
    }
    const snap = await queryLiveScaffolds();
    if (api.aborted) return { recycled: false, cur };
    const cols = await listLiveScaffoldingColumns();
    if (cols.length === 0 || api.aborted) return { recycled: false, cur };
    const cands = cols
      .filter((col) => {
        if (col.height < 3) return false;
        const dColT = Math.hypot(col.x + 0.5 - (t.x + 0.5), col.z + 0.5 - (t.z + 0.5));
        if (dColT <= reachMax + 4.5) return false;
        if (Math.hypot(col.x + 0.5 - cur.x, col.z + 0.5 - cur.z) <= 1.2 && Math.floor(cur.y) >= col.minY + 1) return false;
        if (!isNearGroundFloor(cur) && Math.abs(Math.floor(cur.y) - col.minY) > 6) return false;
        return true;
      })
      .map((col) => ({
        col,
        score: Math.hypot(col.x + 0.5 - cur.x, col.z + 0.5 - cur.z) - col.height * 0.5,
      }))
      .sort((a, b) => a.score - b.score);
    if (cands.length === 0) return { recycled: false, cur };
    const { col } = cands[0];
    const mv = await mvNear(
      { x: col.x + 0.5, y: col.minY, z: col.z + 0.5 },
      2.5,
      climbTimeoutMs(Math.floor(cur.y) - col.minY, 5500),
      cur,
      { maxDropDown: 3 },
    );
    cur = mv.cur ?? cur;
    if (api.aborted || !cur) return { recycled: false, cur };
    if (Math.hypot(cur.x - (col.x + 0.5), cur.y + 1.62 - (col.minY + 0.5), cur.z - (col.z + 0.5)) > 5.0) {
      return { recycled: false, cur };
    }
    let colPositions = Array.isArray(snap?.positions)
      ? snap.positions
          .filter((p) => p && Math.floor(p.x) === col.x && Math.floor(p.z) === col.z)
          .map((p) => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }))
      : [];
    if (colPositions.length === 0) {
      colPositions = [];
      for (let y = col.minY; y <= col.maxY; y++) colPositions.push({ x: col.x, y, z: col.z });
    }
    const rRes = await api.actions.reclaimScaffolds({ positions: colPositions, includeActive: false }).catch(() => null);
    if (api.aborted) return { recycled: false, cur };
    const got = finiteNonNeg(rRes?.reclaimedCount ?? 0);
    if (got <= 0) return { recycled: false, cur };
    const remKeys = new Set(
      (Array.isArray(rRes?.remainingPositions) ? rRes.remainingPositions : []).map((p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`),
    );
    for (let si = scaffoldsPlaced.length - 1; si >= 0; si--) {
      const sp = scaffoldsPlaced[si];
      if (sp && Math.floor(sp.x) === col.x && Math.floor(sp.z) === col.z && !remKeys.has(`${Math.floor(sp.x)},${Math.floor(sp.y)},${Math.floor(sp.z)}`)) {
        scaffoldsPlaced.splice(si, 1);
      }
    }
    invalidateScafCache();
    totalScaffoldsUsed = Math.max(0, totalScaffoldsUsed - got);
    const freshInv = await readInvCounts(api);
    if (freshInv.readable) knownScaffoldingCount = freshInv.counts.get('scaffolding') || 0;
    else knownScaffoldingCount += got;
    if (knownScaffoldingCount > 0) scaffoldExhausted = false;
    idleScafRecycles += 1;
    await tickProgress(true);
    if (!api.aborted && hDist(cur, t) > 4.0) {
      const backMv = await mvNear(
        { x: t.x + 0.5, y: Math.floor(cur.y), z: t.z + 0.5 },
        2.5,
        climbTimeoutMs(hDist(cur, t), 6500),
        cur,
      );
      cur = backMv.cur ?? cur;
    }
    return { recycled: true, cur };
  };
  const ensureHighReach = async (t, cur, key, forceOutside = false, presentSet = null, bpMap = null) => {
    if (!cur || t.y < Math.floor(cur.y) + 2 || isStalled()) {
      return cur;
    }
    if (!forceOutside && eyeDist(cur, t) <= reachMax) return cur;
    // 1. 优先复用附近现有竹脚手架柱（直爬 / 顶上接高 / 水平悬挑），避免另立并排重复柱
    const reuseRes = await tryReuseOrExtendScaffolding(t, cur, presentSet, bpMap);
    cur = reuseRes.cur ?? cur;
    if (api.aborted || !cur) return cur;
    if (reuseRes.reused) {
      if (eyeDist(cur, t) <= reachMax || t.y < Math.floor(cur.y) + 2) return cur;
      const rStep = findBuiltRoofStep(t, cur, presentSet, bpMap);
      if (rStep) {
        cur = (await mvNear(rStep, 0.8, 4500, cur, { verticalTolerance: 2, allowPlace: false })).cur;
        if (api.aborted || !cur || eyeDist(cur, t) <= reachMax || t.y < Math.floor(cur.y) + 2) return cur;
      }
    }
    // 2. 再尝试无垫脚寻路走现有楼梯/台阶/梯子上高层（哪怕背包零脚手架材料也能直接走上去）
    const walkUp = await tryReachUpperFloorWithoutScaffold(t, cur, presentSet, bpMap);
    cur = walkUp.cur;
    if (api.aborted || !cur) return cur;
    if (walkUp.climbed) {
      if (eyeDist(cur, t) <= reachMax || t.y < Math.floor(cur.y) + 2) return cur;
      const upStep = findBuiltRoofStep(t, cur, presentSet, bpMap);
      if (upStep) {
        cur = (await mvNear(upStep, 0.8, 4500, cur, { verticalTolerance: 2, allowPlace: false })).cur;
      } else {
        cur = (await mvNear(
          { x: t.x + 0.5, y: Math.min(t.y, Math.floor(cur.y) + 1), z: t.z + 0.5 },
          2.2,
          5500,
          cur,
          { verticalTolerance: 2, allowPlace: false },
        )).cur;
      }
      if (api.aborted || !cur || eyeDist(cur, t) <= reachMax || t.y < Math.floor(cur.y) + 2) return cur;
    }
    // 2.5. 若背包竹脚手架不足且远处有闲置立柱，先拆塌回收补充库存
    if ((cellScaffoldRetries.get(key) || 0) < 2 && typeof api.actions.pillarScaffold === 'function') {
      const rec = await tryRecycleIdleScaffoldingColumn(t, cur);
      cur = rec.cur ?? cur;
      if (api.aborted || !cur) return cur;
    }
    // 3. 确认无法无垫脚走上去后，再按受控分级攀爬或垫脚手架
    if (scaffoldExhausted || totalScaffoldsUsed >= maxTotalScaffolds || (cellScaffoldRetries.get(key) || 0) >= 2 || typeof api.actions.pillarScaffold !== 'function') {
      return cur;
    }
    cellScaffoldRetries.set(key, (cellScaffoldRetries.get(key) || 0) + 1);
    const overheadBlocked = hasOverheadRoofLayer(cur, t.y, presentSet, bpMap);
    if (forceOutside) {
      // 已站在露天高处露台/屋顶面时，优先在当前平台靠近目标，绝不盲目赶回墙外摔落地面
      if (!isNearGroundFloor(cur) && !overheadBlocked) {
        const step = findBuiltRoofStep(t, cur, presentSet, bpMap);
        if (step) {
          const mvStep = await mvNear(step, 0.8, 4500, cur);
          cur = mvStep.cur;
          if (api.aborted || !cur || eyeDist(cur, t) <= reachMax) return cur;
        }
        const outEl = await tryScaffoldOnce(t, cur, presentSet, bpMap);
        return outEl.cur;
      }
      return await climbOrMoveOutside(t, cur, presentSet, bpMap);
    }
    // 被楼板/悬挑屋顶遮挡或高处水平距离过远时，先尝试沿可用楼层边沿逐级上爬（仅底层才允许外移到 bounds 外）
    const farHighRoof = Boolean(presentSet && bpMap && presentSet.size > 0 && t.y >= Math.floor(cur.y) + 3 && hDist(cur, t) > 4.2);
    if (overheadBlocked || farHighRoof) {
      return await climbOrMoveOutside(t, cur, presentSet, bpMap);
    }
    const out = await tryScaffoldOnce(t, cur, presentSet, bpMap);
    cur = out.cur;
    if (!api.aborted && out.sc?.reason === 'too_high_without_scaffolding') {
      return cur;
    }
    if (!api.aborted && out.sc?.reason === 'ceiling_blocked' && !scaffoldExhausted && totalScaffoldsUsed < maxTotalScaffolds) {
      return await climbOrMoveOutside(t, cur, presentSet, bpMap);
    }
    return cur;
  };
  const pickClearIdx = (arr, cur) => {
    if (!cur || arr.length <= 1) return 0;
    // 清障优先处理当前可达高度带 (ct.y <= cy + 4)，同高度带内严格自顶向下（高 y 先清），避免被高处不可达错块卡死
    const cy = Math.floor(cur.y);
    let bestR = -1, bestRY = -Infinity, bestRD = Infinity;
    let bestBand = 0, bestBandGroup = Infinity, bestBandY = -Infinity, bestBandD = Infinity;
    for (let i = 0; i < arr.length; i++) {
      const ct = arr[i], d = eyeDist(cur, ct);
      if (d <= reachMax && (ct.y > bestRY || (ct.y === bestRY && d < bestRD))) { bestR = i; bestRY = ct.y; bestRD = d; }
      const grp = ct.y <= cy + 4 ? 0 : 1;
      if (grp < bestBandGroup || (grp === bestBandGroup && (ct.y > bestBandY || (ct.y === bestBandY && d < bestBandD)))) {
        bestBand = i; bestBandGroup = grp; bestBandY = ct.y; bestBandD = d;
      }
    }
    return bestR >= 0 ? bestR : bestBand;
  };
  const buildPresentState = (bpObj, repObj) => {
    const wSet = new Set((Array.isArray(repObj?.wrongBlocks) ? repObj.wrongBlocks : []).map(posKey));
    const mSet = new Set((Array.isArray(repObj?.missing) ? repObj.missing : []).map(posKey));
    const pSet = new Set(), bMap = new Map();
    for (const b of (bpObj?.blocks || [])) {
      const k = posKey(b);
      bMap.set(k, b);
      if (!mSet.has(k) && !wSet.has(k)) pSet.add(k);
    }
    return { wrongSet: wSet, missingSet: mSet, presentSet: pSet, bpMap: bMap };
  };
  const runClearTargets = async (targets, initCur, presentSet = null, bpMap = null) => {
    if (!clearObstacles || typeof api.actions.dig !== 'function' || targets.length === 0) return { cleared: 0, cur: initCur };
    let cur = initCur ?? (await refreshCur(null));
    if (api.aborted) return { cleared: 0, cur };
    let localCleared = 0, consecutiveClearFailures = 0, consecutiveHighClearFails = 0;
    let clearUnreachableYFloor = Infinity, clearUnreachableAtSelfY = -Infinity;
    const remClear = [...targets];
    while (remClear.length > 0 && !api.aborted) {
      if (isStalled()) break;
      const ct = remClear.splice(pickClearIdx(remClear, cur), 1)[0];
      const cKey = posKey(ct);
      if (cur && ct.y >= clearUnreachableYFloor && Math.floor(cur.y) <= clearUnreachableAtSelfY) {
        noteUnreachablePos(ct);
        continue;
      }
      if (cur && isFootBlock(cur, ct)) {
        cur = await stepOffBlock(ct, cur, true);
        if (api.aborted) break;
      }
      let triedHighReach = false;
      if (cur && hasRoofLayerStrictlyBetween(cur, ct.y, presentSet, bpMap)) {
        triedHighReach = true;
        cur = await ensureHighReach(ct, cur, cKey, true, presentSet, bpMap);
        if (api.aborted) break;
      }
      if (cur && eyeDist(cur, ct) > reachMax) {
        const cy = Math.floor(cur.y);
        if (ct.y >= cy + 2 && hasOverheadRoofLayer(cur, ct.y, presentSet, bpMap)) {
          if (!triedHighReach) {
            triedHighReach = true;
            cur = await ensureHighReach(ct, cur, cKey, false, presentSet, bpMap);
          }
        } else {
          const roofStep = ct.y >= cy + 2 && (!isNearGroundFloor(cur) ? ct.y <= cy + 6 : ct.y < cy + 4) ? findBuiltRoofStep(ct, cur, presentSet, bpMap) : null;
          if (roofStep) {
            cur = (await mvNear(roofStep, 0.8, 5500, cur)).cur;
            if (!api.aborted && cur && (Math.hypot(cur.x - roofStep.x, cur.z - roofStep.z) > 1.2 || Math.abs(Math.floor(cur.y) - Math.floor(roofStep.y)) > 1)) {
              failedRoofSteps.add(`${Math.floor(roofStep.x)},${Math.floor(roofStep.y)},${Math.floor(roofStep.z)}`);
            }
          } else if (ct.y >= cy + 4) {
            if (!triedHighReach) {
              triedHighReach = true;
              cur = await ensureHighReach(ct, cur, cKey, false, presentSet, bpMap);
            }
          } else {
            const m = await mvNear(
              { x: ct.x + 0.5, y: Math.min(ct.y, cy + 1), z: ct.z + 0.5 },
              ct.y >= cy + 2 ? 2.0 : 3.0,
              5500,
              cur,
            );
            cur = m.cur;
          }
        }
        if (api.aborted) break;
      }
      if (cur && !triedHighReach && ct.y >= Math.floor(cur.y) + 2 && eyeDist(cur, ct) > reachMax) {
        triedHighReach = true;
        cur = await ensureHighReach(ct, cur, cKey, false, presentSet, bpMap);
        if (api.aborted) break;
      }
      if (cur && eyeDist(cur, ct) > hardReachMax) {
        noteUnreachablePos(ct);
        consecutiveClearFailures += 1;
        const cy = Math.floor(cur.y);
        if (ct.y >= cy + 2) consecutiveHighClearFails += 1;
        setFail(scaffoldExhausted ? 'no_scaffold_blocks' : 'out_of_reach');
        if (failedDetails.length < 12) failedDetails.push({ x: ct.x, y: ct.y, z: ct.z, reason: lastReason, phase: 'clear' });
        if (consecutiveHighClearFails >= 2 || consecutiveClearFailures >= 4) {
          if (ct.y >= cy + 2) {
            clearUnreachableYFloor = Math.min(clearUnreachableYFloor, ct.y);
            clearUnreachableAtSelfY = Math.max(clearUnreachableAtSelfY, cy);
          }
          const hasLowerRem = remClear.some((r) => r.y <= cy + 4 && r.y < clearUnreachableYFloor);
          if (!hasLowerRem || consecutiveClearFailures >= 4) {
            if (consecutiveHighClearFails >= 2) {
              for (const r of remClear) {
                if (r.y > cy + 4) noteUnreachablePos(r);
              }
            }
            break;
          }
        }
        continue;
      }
      if (cur && isFootBlock(cur, ct)) {
        cur = await stepOffBlock(ct, cur, true);
        if (api.aborted) break;
      }
      if (sawCoBuilders && (await isLiveAirBlock(ct))) {
        consecutiveClearFailures = 0;
        consecutiveHighClearFails = 0;
        if (ct.isOrient) orientationRepairTried.add(cKey);
        continue;
      }
      let dr = await api.actions.dig({ position: { x: ct.x, y: ct.y, z: ct.z }, autoEquipTool: true, blueprintId: id });
      if (api.aborted) break;
      if (!isOk(dr) && (dr?.reason === 'footing_protected' || dr?.reason === 'footing_support')) {
        cur = await stepOffBlock(ct, cur, true);
        if (api.aborted) break;
        if (cur && eyeDist(cur, ct) <= hardReachMax) {
          dr = await api.actions.dig({ position: { x: ct.x, y: ct.y, z: ct.z }, autoEquipTool: true, blueprintId: id });
          if (api.aborted) break;
        }
      }
      if (!isOk(dr) && !triedHighReach && cur && ct.y >= Math.floor(cur.y) + 2 && (cellScaffoldRetries.get(cKey) || 0) < 2) {
        triedHighReach = true;
        cur = await ensureHighReach(ct, cur, cKey, true, presentSet, bpMap);
        if (api.aborted) break;
        if (cur && eyeDist(cur, ct) <= hardReachMax && !api.aborted) {
          dr = await api.actions.dig({ position: { x: ct.x, y: ct.y, z: ct.z }, autoEquipTool: true, blueprintId: id });
          if (api.aborted) break;
        }
      }
      if (isOk(dr)) {
        consecutiveClearFailures = 0;
        consecutiveHighClearFails = 0;
        if (ct.isOrient) orientationRepairTried.add(cKey);
        clearedCount += 1; localCleared += 1;
        await tickProgress();
      } else if (dr?.reason === 'protected_by_other_blueprint') {
        setFail('protected_by_other_blueprint', dr?.detail);
        if (failedDetails.length < 12) failedDetails.push({ x: ct.x, y: ct.y, z: ct.z, reason: 'protected_by_other_blueprint', phase: 'clear' });
      } else {
        consecutiveClearFailures += 1;
        if (scaffoldExhausted) setFail('no_scaffold_blocks');
        else if (dr?.reason || dr?.detail) setFail(dr?.reason || lastReason || 'dig_failed', dr?.detail);
        if (failedDetails.length < 12) failedDetails.push({ x: ct.x, y: ct.y, z: ct.z, reason: lastReason, phase: 'clear' });
        if (consecutiveClearFailures >= 4) break;
      }
    }
    return { cleared: localCleared, cur };
  };
  let initCur = null;
  let passesExecuted = 0, doorCraftTried = false, hoeCraftTried = false, scaffoldCraftTried = false, stairsCraftAttempts = 0, scaffoldsCleaned = false, scaffoldsReclaimedTotal = 0, scaffoldsRemainingTotal = 0;
  const triedStairs = new Set();
  const ensureScaffoldingCrafted = async (invState, curPos, targetList) => {
    if (!autoCraftScaffolding || scaffoldCraftTried || !invState?.readable || typeof api.actions.craft !== 'function') {
      return { inv: invState, cur: curPos };
    }
    const scafOwned = invState.counts.get('scaffolding') || 0;
    const bambooCnt = invState.counts.get('bamboo') || 0;
    const stringCnt = invState.counts.get('string') || 0;
    const refY = curPos ? Math.floor(curPos.y) : (bp?.bounds?.min?.y ?? 0);
    let maxHighY = -Infinity;
    for (const m of (Array.isArray(targetList) ? targetList : [])) {
      if (m && Number.isFinite(m.y) && m.y >= refY + 3 && m.y > maxHighY) maxHighY = Math.floor(m.y);
    }
    if (!Number.isFinite(maxHighY)) return { inv: invState, cur: curPos };
    const desiredScaf = Math.min(36, Math.max(12, Math.ceil((maxHighY - refY + 2) / 6) * 6));
    if (scafOwned >= desiredScaf || bambooCnt < 6 || stringCnt < 1) return { inv: invState, cur: curPos };
    scaffoldCraftTried = true;
    const deficitSets = Math.ceil((desiredScaf - scafOwned) / 6);
    const sets = Math.min(6, deficitSets, Math.floor(bambooCnt / 6), stringCnt);
    if (sets <= 0) return { inv: invState, cur: curPos };
    const wantScaf = sets * 6;
    let nextCur = curPos;
    let crSc = await api.actions.craft({ itemName: 'scaffolding', count: wantScaf, autoExpandBase: false });
    if (api.aborted) return { inv: invState, cur: nextCur };
    if (!isOk(crSc) && crSc?.reason === 'needs_crafting_table' && typeof api.sense.findUtilityBlock === 'function') {
      const tbl = await api.sense.findUtilityBlock({ kind: 'crafting_table', maxDistance: 24 });
      if (api.aborted) return { inv: invState, cur: nextCur };
      if (tbl?.found && tbl.position) {
        nextCur = (await mvNear(tbl.position, 3.0, 5000, nextCur)).cur;
        if (api.aborted) return { inv: invState, cur: nextCur };
        crSc = await api.actions.craft({ itemName: 'scaffolding', count: wantScaf, autoExpandBase: false, tablePos: tbl.position });
        if (api.aborted) return { inv: invState, cur: nextCur };
      }
    }
    if (isOk(crSc)) {
      markProgress();
      const freshInv = await readInvCounts(api);
      if (freshInv.readable) knownScaffoldingCount = freshInv.counts.get('scaffolding') || 0;
      initCur = nextCur;
      return { inv: freshInv, cur: nextCur };
    }
    return { inv: invState, cur: nextCur };
  };
  await enterCoBuild();
  try {
  let preInv = await readInvCounts(api);
  if (preInv.readable) knownScaffoldingCount = preInv.counts.get('scaffolding') || 0;
  if (api.aborted) {
    return { ok: false, outcome: 'aborted', reason: 'aborted', placedCount, clearedCount };
  }
  const clearTargets = clearObstacles && typeof api.actions.dig === 'function'
    ? [
        ...((report.blockedAir || []).filter((b) => b.clearable !== false).map((b) => ({ x: b.x, y: b.y, z: b.z, isOrient: false }))),
        ...((report.wrongBlocks || []).filter((w) => w.clearable !== false && (w.mismatchKind !== 'orientation' || !orientationRepairTried.has(posKey(w)))).map((w) => ({ x: w.x, y: w.y, z: w.z, isOrient: w.mismatchKind === 'orientation' }))),
      ]
    : [];
  if (preInv.readable && (clearTargets.length > 0 || (Array.isArray(report.missing) && report.missing.length > 0))) {
    initCur = await refreshCur(initCur);
    if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted', placedCount, clearedCount };
    const preCraft = await ensureScaffoldingCrafted(preInv, initCur, [...clearTargets, ...(Array.isArray(report.missing) ? report.missing : [])]);
    preInv = preCraft.inv;
    initCur = preCraft.cur;
  }
  if (api.aborted) {
    return { ok: false, outcome: 'aborted', reason: 'aborted', placedCount, clearedCount };
  }
  if (clearTargets.length > 0) {
    const initState = buildPresentState(bp, report);
    const clearRes0 = await runClearTargets(clearTargets, initCur, initState.presentSet, initState.bpMap);
    initCur = clearRes0.cur;
  }
  if (api.aborted) {
    return { ok: false, outcome: 'aborted', reason: 'aborted', placedCount, clearedCount };
  }
for (let pass = 0; pass < (sawCoBuilders ? Math.min(8, maxPasses + 3) : maxPasses); pass++) {
if (isStalled()) break;
invalidateScafCache();
if (pass > 0 || clearedCount > 0) {
if (api.aborted) break;
vRes = await api.sense.blueprintStore({ action: 'verify', id });
if (api.aborted || !vRes?.ok || !vRes.report) break;
bp = vRes.blueprint || bp; report = vRes.report;
}
if (pass > 0 && clearObstacles && typeof api.actions.dig === 'function') {
const orientTargets = (report.wrongBlocks || []).filter((w) => w.clearable !== false && w.mismatchKind === 'orientation' && !orientationRepairTried.has(posKey(w))).map((w) => ({ x: w.x, y: w.y, z: w.z, isOrient: true }));
if (orientTargets.length > 0) {
  const orientState = buildPresentState(bp, report);
  const orientRes = await runClearTargets(orientTargets, initCur, orientState.presentSet, orientState.bpMap);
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
const { wrongSet, presentSet, bpMap } = buildPresentState(bp, report);
const emptyMiss = new Set();
for (const md of (report.missingAirDetails || [])) if (EMPTY_LIQ.has(String(md?.actual || ''))) emptyMiss.add(posKey(md));
const unSup = new Set(misSup.map(posKey));
passesExecuted += 1;
if (api.aborted) break;
let inv = await readInvCounts(api);
if (inv.readable) knownScaffoldingCount = inv.counts.get('scaffolding') || 0;
if (api.aborted) break;
let passPlaced = 0, cur = initCur ?? (await refreshCur(null));
if (api.aborted) break;
if (!scaffoldCraftTried) {
  const passCraft = await ensureScaffoldingCrafted(inv, cur, missing);
  inv = passCraft.inv;
  cur = passCraft.cur;
  if (api.aborted) break;
}
const tryStepNear = async (pos, d, cur) => (cur && eyeDist(cur, pos) > reachMax ? (await mvNear({ x: pos.x + 0.5, y: Math.min(pos.y + 1, Math.floor(cur.y) + 1), z: pos.z + 0.5 }, d, 5500, cur)).cur : cur);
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
else if (sr?.reason === 'other_player_in_way') { if (inv.readable) inv.counts.set(si, (inv.counts.get(si) || 0) + 1); recordPlayerBlocked(sup, sr, si); setFail('other_player_in_way', sr?.detail); }
else { if (inv.readable) inv.counts.set(si, (inv.counts.get(si) || 0) + 1); setFail(sr?.reason || 'support_place_failed', sr?.detail); }
}
}
const batches = groupBatches(missing);
let stepIdx = 0, stopHighBatches = false, unreachableYFloor = Infinity, unreachableAtSelfY = -Infinity, passPartnerSkipped = 0;
for (let bIdx = 0; bIdx < batches.length && !api.aborted; bIdx++) {
if (isStalled()) break;
const curYFloor = cur ? Math.floor(cur.y) : -Infinity;
if (stopHighBatches && cur && batches[bIdx].y >= curYFloor + 2) break;
if (batches[bIdx].y > unreachableYFloor && curYFloor <= unreachableAtSelfY) {
  noteUnreachablePos({ y: batches[bIdx].y });
  continue;
}
let rem = [...batches[bIdx].items];
const initClaim = await claimCoBuildBatch(rem);
if (api.aborted) break;
if (initClaim) {
  if (initClaim.deferredAllToPartners && initClaim.claimedKeys.length === 0) {
    passPartnerSkipped += rem.length;
    continue;
  }
  if (initClaim.coBuildActive && initClaim.claimedKeys.length > 0) {
    const claimedSet = new Set(initClaim.claimedKeys);
    const filteredRem = rem.filter((item) => claimedSet.has(posKey(item)));
    if (filteredRem.length > 0) {
      passPartnerSkipped += rem.length - filteredRem.length;
      rem = filteredRem;
    }
  }
}
const defW = new Set();
let consecutivePlaceReachFails = 0, batchPlaced = 0, nextCoBuildRefreshAt = 8;
while (rem.length > 0 && !api.aborted) {
if (isStalled()) break;
if (batchPlaced >= nextCoBuildRefreshAt) {
  nextCoBuildRefreshAt = batchPlaced + 8;
  const midClaim = await claimCoBuildBatch(rem);
  if (api.aborted) break;
  if (midClaim && midClaim.coBuildActive) {
    if (midClaim.deferredAllToPartners && midClaim.claimedKeys.length === 0) {
      passPartnerSkipped += rem.length;
      break;
    }
    if (midClaim.claimedKeys.length > 0) {
      const midSet = new Set(midClaim.claimedKeys);
      const nextRem = rem.filter((item) => midSet.has(posKey(item)));
      if (nextRem.length > 0) {
        passPartnerSkipped += rem.length - nextRem.length;
        rem = nextRem;
      }
    }
  }
}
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
const isSafeBasinWallForBucket = (blk) => {
  if (!blk || blk.found !== true || blk.boundingBox !== 'block') return false;
  const n = cleanName(blk.name);
  if (!n) return false;
  if (
    n.endsWith('_slab') || n.endsWith('_stairs') || n.endsWith('_fence') || n.endsWith('_wall') ||
    n.endsWith('_trapdoor') || n.endsWith('_door') || n.endsWith('_fence_gate') || n.endsWith('_pane') ||
    n.endsWith('_sign') || n.endsWith('_hanging_sign') || n.endsWith('_leaves') ||
    n.endsWith('_shulker_box') || n.endsWith('_bed')
  ) return false;
  const blocked = new Set([
    'iron_bars', 'chain', 'lantern', 'soul_lantern', 'chest', 'trapped_chest', 'ender_chest', 'barrel',
    'scaffolding', 'ladder', 'campfire', 'soul_campfire', 'crafting_table', 'furnace', 'blast_furnace',
    'smoker', 'anvil', 'chipped_anvil', 'damaged_anvil', 'cauldron', 'water_cauldron', 'lava_cauldron',
    'powder_snow_cauldron', 'composter', 'hopper', 'lectern', 'loom', 'stonecutter', 'grindstone',
    'cartography_table', 'smithing_table', 'jukebox', 'note_block', 'bell', 'beacon', 'brewing_stand',
    'enchanting_table',
  ]);
  return !blocked.has(n);
};
const tryPourWaterInto = async (target) => {
  let res = await api.actions.useItemOnBlock({ position: { x: target.x, y: target.y - 1, z: target.z }, face: 'top', itemName: 'water_bucket' });
  if (api.aborted || isOk(res) || res?.reason !== 'bucket_line_of_sight_blocked') return res;
  if (typeof api.sense.inspectBlock !== 'function') return res;
  const walls = [
    { x: target.x, y: target.y, z: target.z - 1, face: 'south' },
    { x: target.x, y: target.y, z: target.z + 1, face: 'north' },
    { x: target.x - 1, y: target.y, z: target.z, face: 'east' },
    { x: target.x + 1, y: target.y, z: target.z, face: 'west' },
  ];
  for (const w of walls) {
    if (api.aborted) return res;
    let blk = null;
    try { blk = await api.sense.inspectBlock({ position: { x: w.x, y: w.y, z: w.z } }); } catch { blk = null; }
    if (!isSafeBasinWallForBucket(blk)) continue;
    res = await api.actions.useItemOnBlock({ position: { x: w.x, y: w.y, z: w.z }, face: w.face, itemName: 'water_bucket' });
    if (api.aborted || isOk(res) || res?.reason !== 'bucket_line_of_sight_blocked') return res;
  }
  return res;
};
if (typeof api.actions.useItemOnBlock !== 'function') { setFail('use_item_on_block_unavailable'); continue; }
if (inv.readable && (inv.counts.get('water_bucket') || 0) <= 0) { materialShortfallSkips += 1; setFail('insufficient_materials'); continue; }
cur = await refreshCur(cur);
if (api.aborted) break;
const onW = Boolean(cur && Math.floor(cur.x) === t.x && Math.floor(cur.z) === t.z && Math.abs(Math.floor(cur.y) - t.y) <= 1);
if (cur && (onW || eyeDist(cur, t) > Math.min(reachMax, 3.6))) { cur = (await mvNear({ x: t.x + 1.5, y: t.y + 1, z: t.z + 0.5 }, 1.2, 5500, cur)).cur; if (api.aborted) break; }
if (api.aborted) break;
let wRes = await tryPourWaterInto(t);
if (!api.aborted && !isOk(wRes) && wRes?.reason === 'bucket_line_of_sight_blocked') {
  if (typeof api.sense.findSafeSpot === 'function') {
    let spot = null;
    try {
      spot = await api.sense.findSafeSpot({ around: { x: t.x, y: t.y + 1, z: t.z }, minRadius: 1.0, maxRadius: 2.6, maxYDelta: 2, avoidSelfRadius: 0, requireAirFeet: true, requireLineOfSight: true });
    } catch { spot = null; }
    if (spot?.found && spot.position) {
      cur = (await mvNear(spot.position, 0.7, 6000, cur)).cur;
      if (api.aborted) break;
    }
  }
  wRes = await tryPourWaterInto(t);
  if (!api.aborted && !isOk(wRes) && wRes?.reason === 'bucket_line_of_sight_blocked') {
    const losMv1 = await mvNear({ x: t.x + 0.5, y: t.y + 1, z: t.z + 0.5 }, 1.2, 6000, cur, { requireLineOfSight: true });
    cur = losMv1.cur;
    if (api.aborted) break;
    if (!isOk(losMv1.res)) {
      cur = (await mvNear({ x: t.x + 0.5, y: t.y, z: t.z + 0.5 }, 2.2, 6000, cur, { requireLineOfSight: true })).cur;
      if (api.aborted) break;
    }
    wRes = await tryPourWaterInto(t);
  }
}
if (api.aborted) break;
if (isOk(wRes)) { if (inv.readable) inv.counts.set('water_bucket', Math.max(0, (inv.counts.get('water_bucket') || 1) - 1)); presentSet.add(tKey); placedCount += 1; passPlaced += 1; consecutivePlaceReachFails = 0; await tickProgress(); }
else {
  if (wRes?.reason === 'bucket_pour_failed' && wRes?.bucketEmptied === true && inv.readable) {
    inv.counts.set('water_bucket', Math.max(0, (inv.counts.get('water_bucket') || 1) - 1));
  }
  setFail(wRes?.reason || 'water_place_failed', wRes?.detail);
}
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
if (isOk(crH)) { markProgress(); inv = await readInvCounts(api); if (api.aborted) break; hoeName = findHoeInInv(inv.counts); }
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
const doorAllowSub = allowSubst && resolveGroup(t) !== 'exact';
const wantDoor = cleanName(t.itemName);
const hasMatchingDoor = doorAllowSub
  ? [...inv.counts.entries()].some(([k, v]) => v > 0 && isDoorName(k))
  : (inv.counts.get(wantDoor) || 0) > 0;
if (!hasMatchingDoor) {
const dName = chooseCraftableDoor(inv.counts, wantDoor, doorAllowSub);
if (dName) {
doorCraftTried = true;
if (api.aborted) break;
const cr = await api.actions.craft({ itemName: dName, count: 1 });
if (api.aborted) break;
if (isOk(cr)) { markProgress(); inv = await readInvCounts(api); if (api.aborted) break; }
}
}
}
const wantClean = cleanName(t.itemName);
if (isWoodStairs(wantClean) && inv.readable && stairsCraftAttempts < 3 && typeof api.actions.craft === 'function') {
const stairAllowSub = allowSubst && resolveGroup(t) !== 'exact';
const hasStairs = (inv.counts.get(wantClean) || 0) > 0 || (stairAllowSub && [...inv.counts.entries()].some(([k, v]) => v > 0 && isWoodStairs(k) && (allowAnyWoodTone || sameWoodTone(k, wantClean))));
if (!hasStairs) {
const sp = chooseCraftableStairs(inv.counts, wantClean, stairAllowSub, allowAnyWoodTone);
if (sp && !triedStairs.has(sp.itemName)) {
triedStairs.add(sp.itemName); stairsCraftAttempts += 1;
const matchNeedStair = (b) => {
  const bn = cleanName(b.itemName);
  if (bn === wantClean) return true;
  return stairAllowSub && resolveGroup(b) === 'wood_stairs' && (allowAnyWoodTone || sameWoodTone(bn, wantClean));
};
let need = 1 + rem.filter(matchNeedStair).length;
for (let fi = bIdx + 1; fi < batches.length; fi++) need += batches[fi].items.filter(matchNeedStair).length;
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
if (isOk(crS)) { markProgress(); inv = await readInvCounts(api); if (api.aborted) break; }
}
}
}
if (SUP_ROLES.has(t.role) && unSup.has(`${t.x},${t.y - 1},${t.z}`)) { setFail('missing_ground_support'); continue; }
const chosenItem = inv.readable ? takeMaterial(inv.counts, t, allowSubst, allowAnyWoodTone) : (wantClean || 'cobblestone');
if (!chosenItem) { materialShortfallSkips += 1; setFail('insufficient_materials'); continue; }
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
let triedHighReach = false;
if (cur && hasRoofLayerStrictlyBetween(cur, t.y, presentSet, bpMap)) {
  // 目标位于已建成封顶屋顶/阁楼板或悬挑层之上：即使直线眼距<=4.4也被实体天花板隔断，先尝试走现有楼梯/梯子上高层，不通再沿可用层边上爬
  triedHighReach = true;
  cur = await ensureHighReach(t, cur, tKey, true, presentSet, bpMap);
  if (api.aborted) break;
} else if (cur && overlapsSelf(cur, t) && typeof api.actions.moveNear === 'function') {
if (api.aborted) break;
const spot = typeof api.sense.findSafeSpot === 'function' ? await api.sense.findSafeSpot({ around: t, minRadius: 1.5, maxRadius: 3.0, avoidSelfRadius: 0, requireAirFeet: true }) : null;
if (api.aborted) break;
cur = (await mvNear(spot?.found && spot.position ? spot.position : { x: t.x + 2.2, y: t.y, z: t.z + 0.5 }, spot?.found ? 0.7 : 1.0, 4500, cur)).cur;
if (api.aborted) break;
} else if (cur && (eyeDist(cur, t) > reachMax || (sameLayer && hDist(cur, t) < 0.85))) {
const cy = Math.floor(cur.y);
if (t.y >= cy + 2 && hasOverheadRoofLayer(cur, t.y, presentSet, bpMap)) {
  // 头顶被屋顶或悬挑层遮挡：先尝试走现有楼梯/梯子，不通再沿层边攀爬
  triedHighReach = true;
  cur = await ensureHighReach(t, cur, tKey, false, presentSet, bpMap);
} else {
  const roofStep = t.y >= cy + 2 && (!isNearGroundFloor(cur) ? t.y <= cy + 6 : t.y < cy + 4) ? findBuiltRoofStep(t, cur, presentSet, bpMap) : null;
  if (roofStep) {
    cur = (await mvNear(roofStep, 0.8, 5500, cur)).cur;
    if (!api.aborted && cur && (Math.hypot(cur.x - roofStep.x, cur.z - roofStep.z) > 1.2 || Math.abs(Math.floor(cur.y) - Math.floor(roofStep.y)) > 1)) {
      failedRoofSteps.add(`${Math.floor(roofStep.x)},${Math.floor(roofStep.y)},${Math.floor(roofStep.z)}`);
    }
  } else if (t.y >= cy + 4) {
    triedHighReach = true;
    cur = await ensureHighReach(t, cur, tKey, false, presentSet, bpMap);
  } else if (t.y >= cy + 3 && hDist(cur, t) > 4.2 && presentSet.size > 0 && !(roofClimbAtY === cy && roofClimbAttempts >= 2)) {
    triedHighReach = true;
    cur = await ensureHighReach(t, cur, tKey, false, presentSet, bpMap);
  } else {
    cur = (await mvNear({ x: t.x + 0.5, y: Math.min(t.y, cy + 1), z: t.z + 0.5 }, t.y >= cy + 2 ? 2.0 : Math.min(3.2, reachMax), 6500, cur)).cur;
  }
}
if (api.aborted) break;
}
if (cur && !triedHighReach && t.y >= Math.floor(cur.y) + 2 && eyeDist(cur, t) > reachMax) {
  triedHighReach = true;
  cur = await ensureHighReach(t, cur, tKey, false, presentSet, bpMap);
  if (api.aborted) break;
}
if (cur && eyeDist(cur, t) > hardReachMax) {
if (inv.readable) inv.counts.set(chosenItem, (inv.counts.get(chosenItem) || 0) + 1);
noteUnreachablePos(t);
setFail(scaffoldExhausted ? 'no_scaffold_blocks' : 'out_of_reach');
consecutivePlaceReachFails += 1;
const isHighBatchFail = batchPlaced === 0 && t.y >= Math.floor(cur.y) + 2;
const failCap = isHighBatchFail ? (t.y >= Math.floor(cur.y) + 8 ? 2 : 3) : 6;
if (consecutivePlaceReachFails >= failCap) {
  if (scaffoldExhausted && t.y >= Math.floor(cur.y) + 2) stopHighBatches = true;
  if (isHighBatchFail) {
    unreachableYFloor = Math.min(unreachableYFloor, batches[bIdx].y);
    unreachableAtSelfY = Math.max(unreachableAtSelfY, Math.floor(cur.y));
  }
  break;
}
continue;
}
if (api.aborted) break;
if (sawCoBuilders && (await isLiveNonEmptyOccupied(t))) {
  if (inv.readable) inv.counts.set(chosenItem, (inv.counts.get(chosenItem) || 0) + 1);
  presentSet.add(tKey);
  passPartnerSkipped += 1;
  continue;
}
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
if (!isOk(res) && !triedHighReach && cur && t.y >= Math.floor(cur.y) + 2 && (cellScaffoldRetries.get(tKey) || 0) < 2 && /out_of_reach|够不到|line_of_sight|视线|blocked|阻挡|太远/i.test(`${res?.reason || ''} ${res?.detail || ''}`)) {
  triedHighReach = true;
  cur = await ensureHighReach(t, cur, tKey, true, presentSet, bpMap);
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
if (isOk(res)) { presentSet.add(tKey); placedCount += 1; passPlaced += 1; batchPlaced += 1; consecutivePlaceReachFails = 0; await tickProgress(); }
else if (res?.reason === 'other_player_in_way') {
if (inv.readable) inv.counts.set(chosenItem, (inv.counts.get(chosenItem) || 0) + 1);
recordPlayerBlocked(t, res, chosenItem);
setFail('other_player_in_way', res?.detail);
if (failedDetails.length < 12) failedDetails.push({ x: t.x, y: t.y, z: t.z, itemName: chosenItem, reason: 'other_player_in_way' });
}
else if (sawCoBuilders && res?.reason === 'block_occupied') {
if (inv.readable) inv.counts.set(chosenItem, (inv.counts.get(chosenItem) || 0) + 1);
presentSet.add(tKey);
passPartnerSkipped += 1;
}
else {
if (inv.readable) inv.counts.set(chosenItem, (inv.counts.get(chosenItem) || 0) + 1);
setFail(res?.reason || 'place_failed', res?.detail);
if (failedDetails.length < 12) failedDetails.push({ x: t.x, y: t.y, z: t.z, itemName: chosenItem, reason: lastReason, ...(t.axis ? { axis: t.axis } : {}), ...(t.facing ? { facing: t.facing } : {}) });
if (/out_of_reach|够不到|line_of_sight|视线|blocked|阻挡|太远|no_scaffold/i.test(`${res?.reason || ''} ${res?.detail || ''}`)) {
  noteUnreachablePos(t);
  consecutivePlaceReachFails += 1;
  const isHighBatchFail = batchPlaced === 0 && cur && t.y >= Math.floor(cur.y) + 2;
  const failCap = isHighBatchFail ? (t.y >= Math.floor(cur.y) + 8 ? 2 : 3) : 6;
  if (consecutivePlaceReachFails >= failCap) {
    if (scaffoldExhausted && cur && t.y >= Math.floor(cur.y) + 2) stopHighBatches = true;
    if (isHighBatchFail) {
      unreachableYFloor = Math.min(unreachableYFloor, batches[bIdx].y);
      unreachableAtSelfY = Math.max(unreachableAtSelfY, Math.floor(cur.y));
    }
    break;
  }
}
}
}
}
initCur = cur;
if (passPlaced === 0 && !(sawCoBuilders && passPartnerSkipped > 0 && pass < 2)) break;
}
} finally {
await leaveCoBuild();
if (cleanMode === 'always' && !scaffoldsCleaned && !api.aborted && scaffoldsPlaced.length > 0 && typeof api.actions.reclaimScaffolds === 'function') {
  await api.actions.reclaimScaffolds({ positions: scaffoldsPlaced, blueprintId: id, includeActive: true }).catch(() => {});
}
}
if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted', placedCount, clearedCount };
if (typeof api.actions.manageBlueprint === 'function') { const sync = await api.actions.manageBlueprint({ action: 'sync_verify', id, ...(allowAnyWoodTone ? { allowAnyWoodTone: true } : {}) }); if (sync?.report) report = sync.report; }
else { const fresh = await api.sense.blueprintStore({ action: 'verify', id, ...(allowAnyWoodTone ? { allowAnyWoodTone: true } : {}) }); if (fresh?.report) report = fresh.report; }
const finalState = report?.summary?.state || 'in_progress', isComplete = finalState === 'intact';
let deferredCoBuilders = [];
let shouldCleanScaffolds = cleanMode === 'always' || (cleanMode === 'on_complete' && isComplete);
if (cleanMode === 'on_complete' && isComplete) {
  const cbStatus = await queryCoBuildStatus();
  if (cbStatus && cbStatus.canAutoCleanScaffolds === false && Array.isArray(cbStatus.otherActiveBuilders) && cbStatus.otherActiveBuilders.length > 0) {
    shouldCleanScaffolds = false;
    deferredCoBuilders = cbStatus.otherActiveBuilders.map((b) => b.username || b.entityId).filter(Boolean);
  }
}
let keptScaffoldSnap = null;
if (shouldCleanScaffolds && typeof api.actions.reclaimScaffolds === 'function') {
  const cleanRes = await cleanupAllScaffolds(initCur);
  initCur = cleanRes.cur;
  scaffoldsReclaimedTotal = cleanRes.reclaimed;
  scaffoldsRemainingTotal = cleanRes.remaining;
  scaffoldsCleaned = true;
} else {
  keptScaffoldSnap = await queryLiveScaffolds();
  scaffoldsRemainingTotal = keptScaffoldSnap?.totalCount ?? 0;
}
if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted', placedCount, clearedCount };
const playerModList = Array.isArray(report?.playerModified) ? report.playerModified : [];
const finalHasShortfall = Object.keys(report.materialShortfall || {}).length > 0;
const preservedBlockReasons = new Set(['other_player_in_way', 'protected_by_other_blueprint', 'missing_hoe', 'missing_ground_support', 'missing_water_basin_support']);
const selfY = initCur && Number.isFinite(initCur.y) ? Math.floor(initCur.y) : null;
let finalReason = '';
let finalDetail = '';
let scaffoldingSources = [];
if (!isComplete) {
  if (preservedBlockReasons.has(lastReason)) {
    finalReason = lastReason;
    finalDetail = lastDetail;
  } else if (reachFailureSkips > 0 && (materialShortfallSkips === 0 || (placedCount === 0 && materialShortfallSkips < reachFailureSkips))) {
    finalReason = lastReason && lastReason !== 'insufficient_materials' ? lastReason : (scaffoldExhausted ? 'no_scaffold_blocks' : 'out_of_reach');
    finalDetail = lastDetail;
  } else if (materialShortfallSkips > 0 || (finalHasShortfall && reachFailureSkips === 0 && (!lastReason || lastReason === 'insufficient_materials'))) {
    finalReason = 'insufficient_materials';
  } else {
    finalReason = lastReason || (finalHasShortfall ? 'insufficient_materials' : 'blueprint_incomplete');
    finalDetail = lastDetail;
  }
  if ((finalReason === 'out_of_reach' || finalReason === 'no_scaffold_blocks' || finalReason === 'ceiling_blocked') && Number.isFinite(minUnreachableY)) {
    const targetSpan = minUnreachableY === maxUnreachableY ? `y=${minUnreachableY}` : `y=${minUnreachableY}..${maxUnreachableY}`;
    let scafHint = '';
    const endInv = await readInvCounts(api);
    const invScaf = endInv.readable ? (endInv.counts.get('scaffolding') || 0) : 0;
    const invBamboo = endInv.readable ? (endInv.counts.get('bamboo') || 0) : 0;
    const invString = endInv.readable ? (endInv.counts.get('string') || 0) : 0;
    if (invBamboo >= 6 && invString >= 1) {
      scafHint = `背包已有竹子×${invBamboo} 与线×${invString}，请先在工作台合成竹脚手架(scaffolding)再高空施工`;
    } else if (typeof api.sense.worldLedger === 'function') {
      const refPos = initCur ?? bp?.origin ?? null;
      const wl = await api.sense.worldLedger({ action: 'list_containers', limit: 20 }).catch(() => null);
      const rawContainers = Array.isArray(wl?.containers) ? wl.containers : [];
      let totalBamboo = invBamboo, totalString = invString;
      const found = [];
      for (const c of rawContainers) {
        if (!c || c.stale === true || !c.pos || !Array.isArray(c.items)) continue;
        const dist = refPos ? Math.hypot(c.pos.x - refPos.x, c.pos.y - refPos.y, c.pos.z - refPos.z) : 0;
        if (refPos && dist > 64) continue;
        let cScaf = 0, cBam = 0, cStr = 0;
        for (const it of c.items) {
          const nm = cleanName(it?.itemName ?? it?.name);
          const cnt = finiteNonNeg(it?.count ?? 0);
          if (nm === 'scaffolding') cScaf += cnt;
          else if (nm === 'bamboo') cBam += cnt;
          else if (nm === 'string') cStr += cnt;
        }
        if (cScaf > 0 || cBam > 0 || cStr > 0) {
          totalBamboo += cBam;
          totalString += cStr;
          found.push({ pos: { x: Math.floor(c.pos.x), y: Math.floor(c.pos.y), z: Math.floor(c.pos.z) }, dist, ...(cScaf > 0 ? { scaffolding: cScaf } : {}), ...(cBam > 0 ? { bamboo: cBam } : {}), ...(cStr > 0 ? { string: cStr } : {}) });
        }
      }
      found.sort((a, b) => ((b.scaffolding || 0) > 0 ? 1 : 0) - ((a.scaffolding || 0) > 0 ? 1 : 0) || a.dist - b.dist);
      const usable = found.filter((f) => (f.scaffolding || 0) > 0 || (totalBamboo >= 6 && totalString >= 1));
      scaffoldingSources = usable.slice(0, 3).map(({ dist: _d, ...rest }) => rest);
      if (scaffoldingSources.length > 0) {
        const best = scaffoldingSources[0];
        const parts = [];
        if (best.scaffolding) parts.push(`scaffolding×${best.scaffolding}`);
        if (best.bamboo) parts.push(`bamboo×${best.bamboo}`);
        if (best.string) parts.push(`string×${best.string}`);
        scafHint = `附近箱子 (${best.pos.x},${best.pos.y},${best.pos.z}) 存有 ${parts.join('、')}，建议优先取用/合成竹脚手架(scaffolding)再高空施工`;
      }
    }
    if ((selfY !== null && minUnreachableY >= selfY + 4) || stalledNoProgress) {
      const gapText = selfY !== null ? `高出约 ${Math.max(1, minUnreachableY - selfY)} 格` : '';
      const reachTargetY = selfY !== null ? Math.max(selfY + 1, minUnreachableY - 2) : Math.max(1, minUnreachableY - 2);
      const stallPrefix = stalledNoProgress ? '长时间无进展已提前中止，' : '';
      finalDetail = `${stallPrefix}当前位于 ${selfY !== null ? `y=${selfY}` : '较低位置'}，待施工目标在 ${targetSpan}${gapText ? `（${gapText}）` : ''}，无法直接触及或搭柱到达；请先沿楼梯/梯子或携带竹脚手架（scaffolding）升至 y>=${reachTargetY} 后再续建${scafHint ? `。${scafHint}。` : '。'}`;
    } else if (scafHint && invScaf <= 0) {
      finalDetail = `${finalDetail ? `${finalDetail}；` : ''}${scafHint}。`;
    }
  }
}
return {
ok: isComplete, outcome: isComplete ? 'success' : 'failure',
status: isComplete ? 'completed' : placedCount > 0 || clearedCount > 0 ? 'partial' : 'blocked',
id, label: bp.label || id, placedCount, clearedCount,
...(coBuilderNames.size > 0 ? { coBuilders: [...coBuilderNames] } : {}),
...(deferredCoBuilders.length > 0 ? { scaffoldsDeferredForCoBuilders: deferredCoBuilders } : {}),
...(scaffoldsReclaimedTotal > 0 ? { scaffoldsReclaimed: scaffoldsReclaimedTotal } : {}),
...(scaffoldsRemainingTotal > 0 ? { scaffoldsRemaining: scaffoldsRemainingTotal } : {}),
...(!shouldCleanScaffolds && keptScaffoldSnap && keptScaffoldSnap.totalCount > 0 ? {
  scaffoldsKept: keptScaffoldSnap.totalCount,
  ...(Array.isArray(keptScaffoldSnap.columns) && keptScaffoldSnap.columns.length > 0 ? { scaffoldColumns: keptScaffoldSnap.columns.slice(0, 8) } : {}),
  ...(typeof keptScaffoldSnap.summaryCn === 'string' && keptScaffoldSnap.summaryCn !== '' ? { scaffoldSummary: keptScaffoldSnap.summaryCn } : {}),
  scaffoldNote: deferredCoBuilders.length > 0
    ? `同伴 ${deferredCoBuilders.join('、')} 仍在协同施工本蓝图，为避免抽梯已暂保留周边 ${keptScaffoldSnap.totalCount} 格脚手架，待最后一位完工后再统一拆除。`
    : `已暂保留周边 ${keptScaffoldSnap.totalCount} 格自搭脚手架供续建使用；可调用 mc_blueprint({ op: "scaffolds", id: "${id}" }) 查看全部脚手架坐标，由你自行决定保留，或随时调用 build_blueprint({ id: "${id}", cleanScaffoldsOnly: true }) 拆净。`,
} : {}),
...(playerModList.length > 0 ? {
  playerModifiedCount: playerModList.length,
  playerModifiedSample: playerModList.slice(0, 8),
  playerEditNote: `已自动保护主人在该蓝图范围内改建/新增的 ${playerModList.length} 处方块（未覆盖或拆除）；若希望把主人的改动永久同步为蓝图新基准，可调用 mc_blueprint({ op: "adopt_live", id: "${id}" })。`,
} : {}),
...summarizeReportCounts(report, isComplete),
...summarizeReportSamples(report, isComplete),
passes: passesExecuted, integrity: report.summary,
missingByRole: report.missingByRole || {}, materialShortfall: report.materialShortfall || {},
...(reachFailureSkips > 0 && Number.isFinite(minUnreachableY) ? { unreachableHeight: { ...(selfY !== null ? { selfY } : {}), minY: minUnreachableY, maxY: maxUnreachableY } } : {}),
...(scaffoldingSources.length > 0 ? { scaffoldingSources } : {}),
...(report.enclosure ? { enclosure: report.enclosure } : {}),
...(Array.isArray(report.materialSubstitutions) && report.materialSubstitutions.length > 0 ? { materialSubstitutions: report.materialSubstitutions } : {}),
...(!isComplete && failedDetails.length > 0 ? { failedDetails } : {}),
...(!isComplete && blockedByPlayers.length > 0 ? {
  blockedByPlayers,
  note: `仅这 ${blockedByPlayers.length} 格待放方块因玩家正踩在该格上而暂跳过，其余蓝图位置已照常施工；玩家站在蓝图内部其他无需放方块的空位完全不影响建房，绝不要另找地方或重画蓝图，等玩家挪开脚原地续建即可。`,
} : {}),
...(isComplete ? {} : { reason: finalReason, ...(finalDetail !== '' ? { detail: finalDetail } : {}) }),
};
}
