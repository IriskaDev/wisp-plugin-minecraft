/**
 * 内置持续 Mode 脚本：农田收割补种、浆果采摘、地面拾遗与自给食物链（forage）。
 *   - 优先检查安全熟食（与 SAFE_AUTO_EAT_FOODS 对齐）与附近/在途熔炉成品；
 *   - 其次采收现有耕地上的成熟农作物（wheat/carrots/potatoes age=7，beetroots age=3）并自动补种，
 *     或安全侧向采摘甜浆果丛（绝不踩入浆果丛、不破坏既有 farmland）；
 *   - 顺手拾取附近地面掉落物（避开递物后 15 秒抑制窗内的玩家身边掉落，并复用雪层/半砖同步等待）；
 *   - 若仍缺粮或饥饿且周边安全且未处于熔炉 10s 烧炼期：受控狩猎野外可食动物 → 拾取掉落 →
 *     使用附近熔炉/烟熏炉（或圆石 >= 8 时安全自制并放置熔炉）配合主世界安全燃料烧炼生肉。
 */

export const meta = {
  name: 'forage',
  description:
    '采收现有耕地成熟作物并自动补种、安全采摘甜浆果、拾取周边掉落物，并在缺粮且安全时受控狩猎野外食用动物并烧炼生肉（不破坏耕地、不伤害圈养家畜；如需开荒种地可用 use_item_on_block）。',
  params: {
    targetCount: {
      type: 'number',
      default: 0,
      description: '期望收获或烹制次数；0 表示持续觅食直到停下',
    },
    maxDistance: {
      type: 'number',
      default: 12,
      description: '搜寻成熟作物与掉落物的水平半径（格，3–20）',
    },
    huntMaxDistance: {
      type: 'number',
      default: 0,
      description: '可选：野外狩猎扫描半径上限（格，0 表示按可见范围，显式传入 4–64）',
    },
    replant: {
      type: 'boolean',
      default: true,
      description: '收割耕地作物后是否用背包种子/块茎自动补种',
    },
    pickUpDrops: {
      type: 'boolean',
      default: true,
      description: '是否顺手拾取周边地面掉落物',
    },
    allowHunting: {
      type: 'boolean',
      default: true,
      description: '缺粮且周围安全时是否允许受控狩猎野外动物并生火烧炼生肉',
    },
    pollIntervalMs: {
      type: 'number',
      default: 600,
      description: '无待收目标时的轮询间隔（毫秒）',
    },
  },
};

// 与 McSupervisor.SAFE_AUTO_EAT_FOODS 严格对齐，避免 eat({}) 不认而反复失败
const READY_SAFE_FOODS = {
  cooked_beef: 1, cooked_porkchop: 1, cooked_chicken: 1, cooked_mutton: 1, cooked_rabbit: 1,
  cooked_cod: 1, cooked_salmon: 1, bread: 1, baked_potato: 1, pumpkin_pie: 1,
  apple: 1, carrot: 1, melon_slice: 1, sweet_berries: 1, cookie: 1,
  beetroot: 1, golden_carrot: 1, golden_apple: 1,
  glow_berries: 1, dried_kelp: 1, mushroom_stew: 1, beetroot_soup: 1, rabbit_stew: 1, honey_bottle: 1,
  enchanted_golden_apple: 1,
};

const RAW_MEATS = 'beef porkchop mutton chicken rabbit salmon cod'.split(' ');
const WOODS = 'oak birch spruce jungle acacia dark_oak mangrove cherry pale_oak'.split(' ');
const LOG_TO_PLK = Object.fromEntries([...WOODS.flatMap((w) => [[`${w}_log`, `${w}_planks`], [`${w}_wood`, `${w}_planks`], [`stripped_${w}_log`, `${w}_planks`], [`stripped_${w}_wood`, `${w}_planks`]]), ['bamboo_block', 'bamboo_planks'], ['stripped_bamboo_block', 'bamboo_planks']]);
const FUEL_SET = new Set('coal charcoal coal_block blaze_rod dried_kelp_block stick bamboo'.split(' '));
const MEAT_SET = new Set(RAW_MEATS);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const posKey = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
const dist3 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');
const isOvPlk = (n) => typeof n === 'string' && n.endsWith('_planks') && n !== 'crimson_planks' && n !== 'warped_planks';
const isFurnLost = (r) => r === 'no_furnace' || r === 'not_a_furnace' || r === 'block_changed' || r === 'target_missing' || r === 'invalid_block' || r === 'out_of_autonomy_radius' || r === 'block_unloaded';
const ROAM_DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1], [0.707, 0.707], [-0.707, 0.707], [-0.707, -0.707], [0.707, -0.707]];
const secKey = (p) => `${Math.floor(p.x / 12)},${Math.floor(p.z / 12)}`;
async function getDeathZones(api) {
  if (typeof api.sense?.socialContext !== 'function') return [];
  try { const sc = await api.sense.socialContext({ maxDistance: 32 }); return Array.isArray(sc?.deathDropExclusionZones) ? sc.deathDropExclusionZones : []; } catch { return []; }
}
function inDeathZone(pos, zones) {
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    if (z && Number.isFinite(z.x) && Number.isFinite(z.y) && Number.isFinite(z.z) && dist3(pos, z) <= (Number.isFinite(z.radius) && z.radius > 0 ? z.radius : 6)) return true;
  }
  return false;
}
function pruneMap(m, now) { for (const k of Object.keys(m)) if (m[k] <= now) delete m[k]; }
function normDrop(pos) { const f = pos.y - Math.floor(pos.y); return { x: pos.x, y: f > 0.01 && f < 0.9 ? Math.floor(pos.y) : pos.y, z: pos.z }; }

function sumFoodInv(inv) {
  const items = inv?.readable && Array.isArray(inv.items) ? inv.items : [];
  const cnt = {}, sPlk = {}, sCr = {}, sLog = {};
  let safeFood = 0, rawMeat = 0, cobble = 0, hasTbl = false, hasFurn = false, hasFuel = false, firstLog = null;
  for (const it of items) {
    if (!it || typeof it.name !== 'string' || typeof it.count !== 'number' || it.count <= 0) continue;
    const n = it.name, c = it.count;
    cnt[n] = (cnt[n] || 0) + c;
    if (READY_SAFE_FOODS[n]) safeFood += c;
    if (MEAT_SET.has(n)) rawMeat += c;
    if (n === 'cobblestone' || n === 'cobbled_deepslate' || n === 'blackstone') cobble += c;
    if (n === 'crafting_table') hasTbl = true;
    if (n === 'furnace') hasFurn = true;
    if (isOvPlk(n)) { sPlk[n] = (sPlk[n] || 0) + c; hasFuel = true; }
    if (LOG_TO_PLK[n]) {
      const pN = LOG_TO_PLK[n], y = (n === 'bamboo_block' || n === 'stripped_bamboo_block') ? 2 : 4;
      sCr[pN] = (sCr[pN] || 0) + c * y; sLog[pN] ||= n; hasFuel = true; firstLog ||= n;
    }
    if (FUEL_SET.has(n)) hasFuel = true;
  }
  let canTbl = false, tblLog = null, tblHave = 0;
  for (const pN of Object.keys({ ...sPlk, ...sCr })) {
    const hv = sPlk[pN] || 0;
    if (hv + (sCr[pN] || 0) >= 4) { canTbl = true; tblLog = sLog[pN] || null; tblHave = hv; break; }
  }
  let bestMeat = null, bestCnt = 0;
  for (const m of RAW_MEATS) if ((cnt[m] || 0) > bestCnt) { bestMeat = m; bestCnt = cnt[m]; }
  return { safeFood, rawMeat, bestMeat, bestCnt, cobble, canTbl, tblLog, tblHave, hasTbl, hasFurn, hasFuel, firstLog };
}

function areaSafe(vitals, hRes) {
  if (vitals && typeof vitals.health === 'number' && vitals.health <= 8) return false;
  for (const h of (Array.isArray(hRes?.hostiles) ? hRes.hostiles : [])) {
    if (!h) continue;
    if (h.isCreeper && (typeof h.distance !== 'number' || h.distance <= 8)) return false;
    if (typeof h.distance === 'number' && h.distance <= 5) return false;
  }
  return true;
}

async function hasEnt(api, h, md) {
  const o = await api.sense.observe({ radius: md, includeBlocks: false });
  return (Array.isArray(o?.entities) ? o.entities : []).some((e) => e?.handle === h);
}

async function pickDrop(api, d, md, skip) {
  const ap = normDrop(d.position), mv = await api.actions.moveNear({ position: ap, distance: 0.6, verticalTolerance: 1.5, timeoutMs: 5000 });
  if (api.aborted) return 'aborted';
  if (!isOk(mv)) { skip[d.handle ? `h:${d.handle}` : `p:${posKey(d.position)}`] = Date.now() + 10_000; return 'failed'; }
  if (!d.handle) { const s = await api.sleep(250); return !s || api.aborted ? 'aborted' : 'picked'; }
  for (let i = 0; i < 3; i++) {
    const s = await api.sleep(140); if (!s || api.aborted) return 'aborted';
    if (!(await hasEnt(api, d.handle, md))) return 'picked'; if (api.aborted) return 'aborted';
  }
  const v = await api.sense.vitals(); if (api.aborted) return 'aborted';
  if (v?.position && dist3(v.position, d.position) <= 2.2) {
    const dx = d.position.x - v.position.x, dz = d.position.z - v.position.z, h = Math.hypot(dx, dz);
    const nx = h >= 0.08 ? (dx / h) * 0.45 : 0.4, nz = h >= 0.08 ? (dz / h) * 0.45 : 0.25;
    const nr = await api.actions.moveNear({ position: { x: Number((ap.x + nx).toFixed(2)), y: ap.y, z: Number((ap.z + nz).toFixed(2)) }, distance: 0.5, verticalTolerance: 1.5, timeoutMs: 2500 });
    if (api.aborted) return 'aborted';
    if (isOk(nr)) for (let i = 0; i < 2; i++) { const s = await api.sleep(150); if (!s || api.aborted) return 'aborted'; if (!(await hasEnt(api, d.handle, md))) return 'picked'; }
  }
  skip[`h:${d.handle}`] = Date.now() + 10_000;
  return 'failed';
}

async function nearGift(api, pos, vitals) {
  if (!(vitals && typeof vitals.msSinceLastDrop === 'number' && vitals.msSinceLastDrop < 15_000)) return false;
  const pl = await api.sense.findPlayer({ maxDistance: 12 });
  return api.aborted ? true : Boolean(pl?.found && pl.position && dist3(pos, pl.position) <= 4.5);
}

async function nextDrop(api, md, vitals, skip, meatOnly) {
  const zones = await getDeathZones(api);
  if (api.aborted) return null;
  const okC = async (c) => {
    if (!c?.position || (skip[c.handle ? `h:${c.handle}` : `p:${posKey(c.position)}`] || 0) > Date.now()) return null;
    if (inDeathZone(c.position, zones)) return null;
    return (await nearGift(api, c.position, vitals)) || api.aborted ? null : c;
  };
  const dir = await api.sense.findEntity({ kind: 'item', maxDistance: md });
  if (api.aborted) return null;
  if (dir?.found && (!meatOnly || (typeof dir.itemName === 'string' && MEAT_SET.has(dir.itemName)))) { const c = await okC(dir); if (c) return c; }
  if (api.aborted || typeof api.sense.observe !== 'function') return null;
  const obs = await api.sense.observe({ radius: md, includeBlocks: false });
  if (api.aborted) return null;
  const sp = vitals?.position || obs?.vitals?.position, items = [];
  for (const e of (Array.isArray(obs?.entities) ? obs.entities : [])) {
    if (!e || e.category !== 'item' || !e.position) continue;
    const isM = typeof e.itemName === 'string' && MEAT_SET.has(e.itemName);
    if (meatOnly && !isM) continue;
    const d = typeof e.distance === 'number' ? e.distance : (sp ? dist3(sp, e.position) : 0);
    if (d <= md) items.push({ cand: { found: true, handle: e.handle, name: e.name, itemName: e.itemName ?? null, itemCount: e.itemCount ?? null, position: e.position, distance: d }, isM, d });
  }
  items.sort((a, b) => (a.isM === b.isM ? a.d - b.d : a.isM ? -1 : 1));
  for (const it of items) { const c = await okC(it.cand); if (api.aborted) return null; if (c) return c; }
  return null;
}

async function findFurn(api, md) {
  if (typeof api.sense.findUtilityBlock !== 'function') return null;
  const ex = [];
  for (let i = 0; i < 4; i++) {
    const f = await api.sense.findUtilityBlock({ kind: 'furnace', maxDistance: clamp(md, 1, 48), includeBaseAnchor: true, excludePositions: ex });
    if (api.aborted || !f?.found || !f.position) return null;
    if (f.name === 'blast_furnace') { ex.push(f.position); continue; }
    return { position: f.position, name: f.name || 'furnace', distance: typeof f.distance === 'number' ? f.distance : 0, isFixedBase: Boolean(f.isFixedBase) };
  }
  return null;
}

async function ensureFurn(api, inv, placedUtils) {
  const ex = await findFurn(api, 48);
  if (api.aborted || ex) return ex;
  if ((!inv.hasFurn && inv.cobble < 8) || typeof api.actions.place !== 'function') return null;
  if (!inv.hasFurn) {
    if (typeof api.actions.craft !== 'function') return null;
    let tPos = null;
    if (typeof api.sense.findUtilityBlock === 'function') {
      const tbl = await api.sense.findUtilityBlock({ kind: 'crafting_table', maxDistance: 48, includeBaseAnchor: true });
      if (api.aborted) return null;
      if (tbl?.found && tbl.position) tPos = tbl.position;
    }
    if (!tPos) {
      let hasT = inv.hasTbl;
      if (!hasT && inv.canTbl) {
        let crT = await api.actions.craft({ itemName: 'crafting_table', count: 1, autoExpandBase: true });
        if (api.aborted) return null;
        if (!isOk(crT) && inv.tblLog && inv.tblHave < 4) {
          const ln = inv.tblLog, y = (ln === 'bamboo_block' || ln === 'stripped_bamboo_block') ? 2 : 4;
          const exR = await api.actions.craft({ itemName: LOG_TO_PLK[ln], count: Math.ceil((4 - inv.tblHave) / y) * y });
          if (api.aborted) return null;
          if (isOk(exR)) { crT = await api.actions.craft({ itemName: 'crafting_table', count: 1, autoExpandBase: true }); if (api.aborted) return null; }
        }
        if (isOk(crT)) hasT = true;
      }
      if (!hasT) return null;
      const v = await api.sense.vitals(); if (api.aborted || !v?.position) return null;
      const ts = typeof api.sense.findSafeSpot === 'function' ? await api.sense.findSafeSpot({ around: v.position, minRadius: 1, maxRadius: 3, avoidSelfRadius: 1, requireAirFeet: true }) : null;
      if (api.aborted || !ts?.found || !ts.position) return null;
      const pT = await api.actions.place({ position: ts.position, itemName: 'crafting_table' });
      if (api.aborted || !isOk(pT)) return null;
      tPos = pT.position || ts.position;
      placedUtils.push({ kind: 'crafting_table', position: tPos });
    }
    const mvT = await api.actions.moveNear({ position: tPos, distance: 3.0, timeoutMs: 6000 });
    if (api.aborted || !isOk(mvT)) return null;
    const cF = await api.actions.craft({ itemName: 'furnace', count: 1, tablePos: tPos });
    if (api.aborted || !isOk(cF)) return null;
  }
  const va = await api.sense.vitals(); if (api.aborted || !va?.position) return null;
  const fs = typeof api.sense.findSafeSpot === 'function' ? await api.sense.findSafeSpot({ around: va.position, minRadius: 1, maxRadius: 3, avoidSelfRadius: 1, requireAirFeet: true }) : null;
  if (api.aborted || !fs?.found || !fs.position) return null;
  const pF = await api.actions.place({ position: fs.position, itemName: 'furnace' });
  if (api.aborted || !isOk(pF)) return null;
  const fPos = pF.position || fs.position;
  placedUtils.push({ kind: 'furnace', position: fPos });
  return { position: fPos, name: 'furnace', distance: 1.5, isFixedBase: false };
}

async function reclaimWildernessUtils(api, placedUtils) {
  if (api.aborted || !placedUtils.length || typeof api.actions?.reclaimUtility !== 'function') return;
  for (let i = placedUtils.length - 1; i >= 0 && !api.aborted; i--) {
    const u = placedUtils[i];
    try {
      await api.actions.moveNear({ position: u.position, distance: 3.0, timeoutMs: 5000, optional: true });
      if (api.aborted) return;
      await api.actions.reclaimUtility({ position: u.position, kind: u.kind });
    } catch { /* ignore */ }
  }
}

async function tryCollect(api, fPos) {
  if (typeof api.actions.useFurnace !== 'function') return { taken: 0, stillCooking: false, missing: false };
  const mv = await api.actions.moveNear({ position: fPos, distance: 3.2, timeoutMs: 6000 });
  if (api.aborted || !isOk(mv)) return { taken: 0, stillCooking: false, missing: mv?.reason === 'out_of_autonomy_radius' || mv?.reason === 'block_unloaded' };
  const insp = await api.actions.useFurnace({ position: fPos, action: 'inspect' });
  if (api.aborted) return { taken: 0, stillCooking: false, missing: false };
  if (!isOk(insp)) return { taken: 0, stillCooking: false, missing: isFurnLost(insp?.reason) };
  const f = insp.furnace || {}, stillCooking = Boolean(f.input?.count > 0 && ((f.fuel?.count > 0) || f.burning || (f.fuelSeconds ?? 0) > 0 || (f.progressRatio ?? 0) > 0)), out = f.output;
  if (!out || typeof out.itemName !== 'string' || !READY_SAFE_FOODS[out.itemName] || !(out.count > 0)) return { taken: 0, stillCooking, missing: false };
  const tk = await api.actions.useFurnace({ position: fPos, action: 'take_output' });
  if (api.aborted || !isOk(tk)) return { taken: 0, stillCooking, missing: false };
  return { taken: typeof tk.takenOutput?.count === 'number' ? tk.takenOutput.count : out.count, stillCooking, missing: false };
}

async function grabDrops(api, md, vitals, skip, meatOnly, maxP) {
  let pk = 0;
  for (let i = 0; i < maxP && !api.aborted; i++) {
    const dr = await nextDrop(api, md, vitals, skip, meatOnly);
    if (!dr || api.aborted) break;
    const o = await pickDrop(api, dr, md, skip);
    if (o !== 'picked') break;
    pk += 1;
  }
  return pk;
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  const targetCount = Math.max(0, Math.floor(Number(p.targetCount ?? 0) || 0));
  const maxDistance = clamp(Number(p.maxDistance ?? 12) || 12, 3, 20);
  const huntMaxDistance =
    typeof p.huntMaxDistance === 'number' && Number.isFinite(p.huntMaxDistance) && p.huntMaxDistance > 0
      ? clamp(p.huntMaxDistance, 4, 64) : undefined;
  const replant = p.replant !== false, pickUpDrops = p.pickUpDrops !== false, allowHunting = p.allowHunting !== false;
  const pollMs = clamp(Number(p.pollIntervalMs ?? 600) || 600, 200, 3000);

  let harvestedCount = 0, replantedCount = 0, dropsPicked = 0, huntedCount = 0, cookedCount = 0;
  let eatCd = 0, huntCd = 0, smeltCd = 0, smeltingUntil = 0, furnaceCheckCd = 0, pitCd = 0;
  let patrolCd = targetCount > 0 ? 0 : Date.now() + Math.min(2000, pollMs * 8);
  let dryPolls = 0, roamHops = 0, roamBearing = 0, lastHint = '', lastFurnacePos = null, smeltMissing = '';
  const skipUntil = {}, dropSkipUntil = {}, visitedSectors = new Set(), placedUtils = [];
  const setStatusHint = (h) => { if (h && h !== lastHint && typeof api.log === 'function') { lastHint = h; api.log(`[status:forage] ${h}`); } };
  const buildOut = (ok, status, reason) => ({
    ok, ...(ok ? { outcome: 'success' } : {}), status, ...(reason ? { outcome: 'failure', reason } : {}),
    harvestedCount, replantedCount, dropsPicked, huntedCount, cookedCount,
  });

  try {
    while (!api.aborted) {
      const progressCount = harvestedCount + cookedCount;
      if (targetCount > 0 && progressCount >= targetCount) return buildOut(true, 'foraged');

      const now = Date.now();
      pruneMap(skipUntil, now);
      pruneMap(dropSkipUntil, now);
      const excludePositions = Object.keys(skipUntil).map((k) => { const [x, y, z] = k.split(',').map(Number); return { x, y, z }; });

      const vitals = await api.sense.vitals();
      if (api.aborted) break;
      if (vitals?.position) visitedSectors.add(secKey(vitals.position));
      const invRaw = typeof api.sense.inventory === 'function' ? await api.sense.inventory() : null;
      if (api.aborted) break;
      const invSummary = sumFoodInv(invRaw);
      if (invSummary.rawMeat === 0) smeltMissing = '';

      if (vitals && typeof vitals.food === 'number' && vitals.food <= 14 && invSummary.safeFood > 0 && now >= eatCd && typeof api.actions.eat === 'function') {
        const eatRes = await api.actions.eat({});
        if (api.aborted) break;
        if (!isOk(eatRes)) eatCd = Date.now() + 5000;
      }

      if (typeof api.actions.useFurnace === 'function' && now >= furnaceCheckCd && (lastFurnacePos || now < smeltingUntil || invSummary.safeFood < 4 || invSummary.rawMeat > 0)) {
        let checkPos = lastFurnacePos;
        if (!checkPos) {
          const foundF = await findFurn(api, 48);
          if (api.aborted) break;
          if (foundF) checkPos = foundF.position;
        }
        if (checkPos) {
          const res = await tryCollect(api, checkPos);
          if (api.aborted) break;
          if (res.missing) { lastFurnacePos = null; smeltingUntil = 0; }
          else {
            if (res.taken > 0) {
              cookedCount += res.taken;
              if (!res.stillCooking) smeltingUntil = 0;
              furnaceCheckCd = Date.now() + 1500;
              continue;
            }
            if (res.stillCooking && now >= smeltingUntil) smeltingUntil = Date.now() + 10_500;
          }
        }
        furnaceCheckCd = Date.now() + (now < smeltingUntil ? 2000 : 5000);
      }

      const scanRes = await api.sense.scanCrops({ maxDistance, includeImmature: false, excludePositions });
      if (api.aborted) break;
      const crops = Array.isArray(scanRes?.crops) ? scanRes.crops : [];
      if (crops.length > 0) {
        dryPolls = 0; roamHops = 0;
        setStatusHint('正在收割成熟农作物');
        const crop = crops[0];
        const standSpot = crop.standPosition || { x: crop.position.x + 0.5, y: crop.position.y, z: crop.position.z + 0.5 };
        const moveRes = await api.actions.moveNear({ position: standSpot, distance: crop.kind === 'berry_bush' ? 1.2 : 1.8, timeoutMs: 6500 });
        if (api.aborted) break;
        if (!moveRes?.ok) skipUntil[posKey(crop.position)] = Date.now() + 10_000;
        else {
          const harvRes = await api.actions.harvestMatureCrop({ position: crop.position, replant });
          if (api.aborted) break;
          if (harvRes?.ok) {
            harvestedCount += 1;
            if (harvRes.replanted === true) replantedCount += 1;
            if (pickUpDrops) {
              const nearDrop = await nextDrop(api, 5, vitals, dropSkipUntil, false);
              if (!api.aborted && nearDrop?.position && dist3(nearDrop.position, crop.position) <= 4.5) {
                const dOut = await pickDrop(api, nearDrop, 5, dropSkipUntil);
                if (dOut === 'aborted') break;
                if (dOut === 'picked') dropsPicked += 1;
              }
            }
          } else skipUntil[posKey(crop.position)] = Date.now() + 10_000;
        }
        const slept = await api.sleep(150);
        if (!slept || api.aborted) break;
        continue;
      }

      if (pickUpDrops) {
        const drop = await nextDrop(api, maxDistance, vitals, dropSkipUntil, false);
        if (api.aborted) break;
        if (drop) {
          dryPolls = 0; roamHops = 0;
          setStatusHint('正在拾取附近食物掉落物');
          const dropOutcome = await pickDrop(api, drop, maxDistance, dropSkipUntil);
          if (dropOutcome === 'aborted') break;
          if (dropOutcome === 'picked') dropsPicked += 1;
          else if (targetCount === 0) patrolCd = Math.max(patrolCd, Date.now() + 1500);
          const slept = await api.sleep(dropOutcome === 'picked' ? 150 : pollMs);
          if (!slept || api.aborted) break;
          continue;
        }
      }

      if (invSummary.bestMeat && now >= smeltCd && typeof api.actions.useFurnace === 'function') {
        let fuelPrepared = invSummary.hasFuel;
        if (!fuelPrepared && invSummary.firstLog && typeof api.actions.craft === 'function') {
          const cC = (invSummary.firstLog === 'bamboo_block' || invSummary.firstLog === 'stripped_bamboo_block') ? 2 : 4;
          const pR = await api.actions.craft({ itemName: LOG_TO_PLK[invSummary.firstLog], count: cC });
          if (api.aborted) break;
          if (isOk(pR)) fuelPrepared = true;
        }
        if (!fuelPrepared) {
          smeltMissing = 'missing_fuel';
        } else {
          const furnaceInfo = await ensureFurn(api, invSummary, placedUtils);
          if (api.aborted) break;
          if (!furnaceInfo) {
            smeltMissing = 'missing_furnace';
          } else {
            const mvF = await api.actions.moveNear({ position: furnaceInfo.position, distance: 3.2, timeoutMs: 6500 });
            if (api.aborted) break;
            if (!isOk(mvF)) {
              if (mvF?.reason === 'out_of_autonomy_radius' || mvF?.reason === 'block_unloaded') { lastFurnacePos = null; smeltingUntil = 0; }
            } else {
              lastFurnacePos = furnaceInfo.position;
              const batchCount = Math.min(8, invSummary.bestCnt);
              const loadRes = await api.actions.useFurnace({
                position: furnaceInfo.position, action: 'load', inputItem: invSummary.bestMeat,
                inputCount: batchCount, collectExistingOutputFirst: true,
              });
              if (api.aborted) break;
              if (isOk(loadRes)) {
                dryPolls = 0; roamHops = 0; smeltMissing = '';
                setStatusHint('正在用熔炉烤熟生肉');
                if (loadRes.takenOutput?.count > 0 && READY_SAFE_FOODS[loadRes.takenOutput.itemName]) cookedCount += loadRes.takenOutput.count;
                const sleptSmelt = await api.sleep(450);
                if (!sleptSmelt || api.aborted) break;
                const collectedNow = await tryCollect(api, furnaceInfo.position);
                if (api.aborted) break;
                if (collectedNow.missing) { lastFurnacePos = null; smeltingUntil = 0; }
                else if (collectedNow.taken > 0) {
                  cookedCount += collectedNow.taken;
                  if (!collectedNow.stillCooking) smeltingUntil = 0;
                } else smeltingUntil = Date.now() + Math.min(25_000, Math.max(10_500, batchCount * 6000));
                smeltCd = Date.now() + 4000; furnaceCheckCd = Date.now() + 2000;
                continue;
              }
              if (isFurnLost(loadRes?.reason)) { lastFurnacePos = null; smeltingUntil = 0; }
            }
          }
        }
        smeltCd = Date.now() + 8000;
      }

      const foodVal = vitals && typeof vitals.food === 'number' ? vitals.food : 20;
      const foodShortage = foodVal <= 16 || invSummary.safeFood < 3;
      const explicitHuntQuota = targetCount > 0 && allowHunting;
      let lastScanAnimals = null, huntingAreaSafe = true;
      if (allowHunting && (explicitHuntQuota || (foodShortage && invSummary.rawMeat < 4)) && now >= smeltingUntil && typeof api.sense.scanWildFoodAnimals === 'function') {
        const hostilesRes = typeof api.sense.nearbyHostiles === 'function' ? await api.sense.nearbyHostiles({ maxDistance: 10, includeCreepers: true }) : null;
        if (api.aborted) break;
        huntingAreaSafe = areaSafe(vitals, hostilesRes);
        if (huntingAreaSafe) {
          const scanArgs = huntMaxDistance !== undefined ? { maxDistance: huntMaxDistance } : {};
          lastScanAnimals = await api.sense.scanWildFoodAnimals(scanArgs);
          if (api.aborted) break;
          if (lastScanAnimals?.count > 0 && now >= huntCd && typeof api.actions.huntPassiveFood === 'function') {
            dryPolls = 0; roamHops = 0;
            setStatusHint('正在追猎附近野生动物');
            const wantedKills = Math.min(2, targetCount > 0 ? Math.max(1, targetCount - progressCount) : 2);
            let huntRes = null;
            try {
              huntRes = await api.actions.huntPassiveFood({ maxKills: wantedKills, ...(huntMaxDistance !== undefined ? { maxDistance: huntMaxDistance } : {}) });
            } catch { huntCd = Date.now() + 8000; continue; }
            if (api.aborted) break;
            const partialKills = typeof huntRes?.killedCount === 'number' ? huntRes.killedCount : 0;
            if (huntRes?.ok || partialKills > 0) {
              huntedCount += Math.max(1, partialKills);
              const settleSleep = await api.sleep(250);
              if (!settleSleep || api.aborted) break;
              const postHuntVitals = await api.sense.vitals();
              if (api.aborted) break;
              dropsPicked += await grabDrops(api, 12, postHuntVitals, dropSkipUntil, true, 4);
              continue;
            }
            huntCd = Date.now() + 8000;
          }
        }
      }

      if (targetCount === 0 && !foodShortage && invSummary.rawMeat === 0) { dryPolls = 0; roamHops = 0; setStatusHint('食物暂充足，周边待机观察'); }
      else if (now < smeltingUntil) { dryPolls = 0; roamHops = 0; setStatusHint('熔炉烧炼中，等待出炉'); }
      else if (!huntingAreaSafe) { dryPolls = 0; setStatusHint('周边存在敌对威胁，暂避等待'); }
      else if (lastScanAnimals?.count === 0 && (lastScanAnimals.blocked?.nearOutOfSight ?? 0) > 0 && typeof api.actions.escapePit === 'function' && now >= pitCd) {
        setStatusHint('视野受坑洼地形遮挡，正在尝试脱困');
        pitCd = Date.now() + 20_000;
        const escRes = await api.actions.escapePit({ timeoutMs: 8000 }).catch(() => null);
        if (api.aborted) break;
        if (escRes?.ok === true || escRes?.output?.escaped === true) { dryPolls = 0; continue; }
        dryPolls += 1;
      } else {
        if (invSummary.rawMeat >= 4 && smeltMissing) setStatusHint('生肉待烹，暂缺熔炉或燃料');
        dryPolls += 1;
        if ((dryPolls >= 2 || roamHops > 0) && now >= patrolCd) {
          if (roamHops < 4) {
            roamHops += 1; dryPolls = 0;
            if (vitals?.position && typeof api.actions.moveNear === 'function') {
              setStatusHint('附近暂无熟食或可猎动物，正在外扩扇区巡查');
              const hopDist = 16 + ((roamHops - 1) % 3) * 4;
              let spPos = null, spKey = null;
              for (let pass = 0; pass < 2 && !spPos; pass++) {
                const hd = pass === 0 ? hopDist : 16;
                for (let di = 0; di < ROAM_DIRS.length; di++) {
                  const idx = (roamBearing + di) % ROAM_DIRS.length;
                  const [dx, dz] = ROAM_DIRS[idx];
                  const cand = { x: vitals.position.x + dx * hd, y: vitals.position.y, z: vitals.position.z + dz * hd };
                  if (pass === 0 && visitedSectors.has(secKey(cand))) continue;
                  let spot = cand;
                  if (typeof api.sense.findSafeSpot === 'function') {
                    const sp = await api.sense.findSafeSpot({ around: cand, minRadius: 0, maxRadius: 6, avoidSelfRadius: 3, requireAirFeet: true, requireLineOfSight: false });
                    if (api.aborted) break;
                    if (!sp?.found || !sp.position) continue;
                    spot = sp.position;
                  }
                  if (pass === 0 && visitedSectors.has(secKey(spot))) continue;
                  if (dist3(vitals.position, spot) < 3) continue;
                  spPos = spot; spKey = secKey(spot); roamBearing = (idx + 1) % ROAM_DIRS.length; break;
                }
                if (api.aborted) break;
              }
              if (api.aborted) break;
              if (spPos) {
                visitedSectors.add(spKey);
                const hopMv = await api.actions.moveNear({ position: spPos, distance: 2.0, timeoutMs: 8000, optional: true }).catch(() => null);
                if (api.aborted) break;
                const afterV = await api.sense.vitals().catch(() => null);
                if (api.aborted) break;
                if (afterV?.position) visitedSectors.add(secKey(afterV.position));
                const movedD = afterV?.position ? dist3(vitals.position, afterV.position) : 0;
                if ((isOk(hopMv) || movedD >= 2) && typeof api.actions.noteProgress === 'function') {
                  await api.actions.noteProgress({ label: `forage_roam_${roamHops}` }).catch(() => null);
                }
              }
              const hopSleep = await api.sleep(180);
              if (!hopSleep || api.aborted) break;
              continue;
            }
          }
          if (roamHops >= 4) {
            if (invSummary.rawMeat >= 4 && smeltMissing) {
              setStatusHint(smeltMissing === 'missing_fuel' ? '生肉待烹但缺少燃料，已停止本轮觅食' : '生肉待烹但缺少熔炉，已停止本轮觅食');
              return buildOut(false, smeltMissing, smeltMissing);
            }
            if (progressCount > 0 && targetCount === 0) return buildOut(true, 'foraged');
            setStatusHint('外扩扇区巡查暂无食物来源，已停止本轮觅食');
            return buildOut(false, 'resource_not_found_after_roam', 'resource_not_found_after_roam');
          }
        } else if (!(invSummary.rawMeat >= 4 && smeltMissing)) {
          setStatusHint('附近暂无熟食或可猎动物，准备外扩巡查');
        }
      }

      const slept = await api.sleep(pollMs);
      if (!slept || api.aborted) break;
    }

    return buildOut(true, 'forage_ended');
  } finally {
    if (p.keepTempUtility !== true) {
      await reclaimWildernessUtils(api, placedUtils);
    }
  }
}
