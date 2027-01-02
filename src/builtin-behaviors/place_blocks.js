export const meta = {
  name: 'place_blocks',
  description: '零星方块放置与局部修补工具：仅限单格/零星修补（单次 ≤8 块建筑方块）、放告示牌/床/箱/炉/台等功能方块、种花种苗、插火把/灯笼，或应急短距 pillar/stairs/bridge/line（≤8 格；临时登高若背包有脚手架或竹子+线，强烈优先用 itemName:"scaffolding"，不受 8 块上限且底拆整柱回收）。严禁用于手拼建筑——所有新建或改建建筑/构筑物（无论大小：房、亭、猫窝、哨屋、桥、围栏圈、步道、船等）必须统一先调用 mc_blueprint(op="design"|"revise") 规划蓝图再用 build_blueprint 施工。',
  params: {
    blocks: { type: 'array', description: '方块列表 [{x,y,z,itemName?,half?,facing?,axis?,face?,supportSide?}] 或 {dx,dy,dz}；支持单格精确放置上半块/下半块(half:"top"|"bottom")、朝向与依附面；兼容 blocks="dirt"+positions' },
    positions: { type: 'array', description: '坐标列表（blocks 别名）' },
    pattern: { type: 'string', default: '', description: '仅限应急短距原语: pillar/stairs/bridge/line（总数 ≤8 格；临时垂直登高有脚手架或竹子+线时优先传 itemName:"scaffolding"，免受 8 块上限）；wall/floor/roof 及一切建筑/围栏/步道请改用 mc_blueprint + build_blueprint' },
    origin: { type: 'object', description: '起点 {x,y,z}（留空默认以脚下为中心）' },
    size: { type: 'object', description: '尺寸 {x,y,z}；兼容 dx/dy/dz/width/height/depth' },
    itemName: { type: 'string', default: '', description: '方块 ID' },
    material: { type: 'string', default: '', description: '方块 ID（itemName 别名）' },
    half: { type: 'string', default: '', description: '可选：精确半格位置 top|bottom（上半砖/下半砖、倒/正楼梯、上/下活板门、挂/立灯笼），也可写在 blocks 每项里' },
    facing: { type: 'string', default: '', description: '可选：方块朝向 north|south|east|west|up|down（楼梯/活板门/漏斗/木桶/熔炉/床等；注意楼梯 *_stairs 的 facing 指向高边/上坡/椅背方向，作座椅想面朝某方向时需传其相反方向，如面朝东坐传 facing:"west"），也可写在 blocks 每项里' },
    axis: { type: 'string', default: '', description: '可选：原木/柱子/锁链轴向 x|y|z，也可写在 blocks 每项里' },
    face: { type: 'string', default: '', description: '可选：拉杆/按钮/告示牌附着面 floor|wall|ceiling（告示牌紧邻箱子/木桶/熔炉时默认自动潜行贴壁，传 face:"floor" 才插地立牌），也可写在 blocks 每项里' },
    supportSide: { type: 'string', default: '', description: '可选：显式指定依附相邻方向方块 below|above|north|south|east|west（缺省自动优先整块实心方块并避开同材质半砖合并），也可写在 blocks 每项里' },
    direction: { type: 'string', default: '', description: 'wall/stairs/bridge 方向: north|south|east|west' },
    length: { type: 'number', description: 'wall/stairs/bridge/line 长度' },
    width: { type: 'number', description: 'stairs/bridge/floor/wall 宽度' },
    height: { type: 'number', description: 'wall/pillar 高度' },
    ascending: { type: 'boolean', default: true, description: 'stairs 向上搭阶(false 向下)' },
    railings: { type: 'boolean', default: false, description: 'bridge 宽>=3 时加两侧护边' },
    doorway: { type: 'boolean', default: false, description: 'wall 中央留 1x2 门洞' },
    window: { type: 'boolean', default: false, description: 'wall 中央留 1x1 窗洞' },
    allowPartial: { type: 'boolean', default: true, description: '缺料或部分受阻时继续完成可放部分(default true，传 false 时若开启 checkMaterials 先拦截)' },
    checkMaterials: { type: 'boolean', default: false, description: '是否前置整批校验材料齐备(默认 false)' },
    skipExisting: { type: 'boolean', default: true, description: '目标格已有同种方块幂等跳过(默认 true；不同方块则传 skipAnySolid:true 才会跳过)' },
    skipAnySolid: { type: 'boolean', default: false, description: '目标格已被任意其它实心方块占用时是否也跳过而非报错(默认 false)' },
    maxDistance: { type: 'number', default: 4.2, description: '手部距离上限(2.5-4.8)' },
    signText: { type: 'string', default: '', description: '可选：放置告示牌后顺手写到正面的文字（最多 4 行、每行最多 45 字符，多行用 \\n 分隔）' },
    backText: { type: 'string', default: '', description: '可选：放置告示牌后顺手写到背面的文字（最多 4 行、每行最多 45 字符）' },
    keepExactFacing: { type: 'boolean', default: false, description: '可选：放床时设为 true 可禁用贴墙自动校正床头朝向，严格按原坐标与 facing 放置' },
  },
};

const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');
const ALIAS = {
  '白桦木板': 'birch_planks', '橡木木板': 'oak_planks', '云杉木板': 'spruce_planks',
  '深色橡木木板': 'dark_oak_planks', '圆石': 'cobblestone', '石头': 'cobblestone',
  '石砖': 'stone_bricks', '泥土': 'dirt', '火把': 'torch', '白桦门': 'birch_door',
  '橡木门': 'oak_door', '云杉门': 'spruce_door', '工作台': 'crafting_table',
  '熔炉': 'furnace', '箱子': 'chest', '木桶': 'barrel', '床': 'bed', '白色床': 'white_bed',
  '白桦树苗': 'birch_sapling', '橡树树苗': 'oak_sapling', '云杉树苗': 'spruce_sapling',
  '虞美人': 'poppy', '蒲公英': 'dandelion', '灯笼': 'lantern', '告示牌': 'oak_sign',
  '梯子': 'ladder', '脚手架': 'scaffolding',
};
const MAX_MANUAL_STRUCTURAL_BLOCKS = 8;
const ARCHITECTURAL_PATTERNS = new Set([
  'wall', 'floor', 'roof', 'pavilion', 'gazebo', 'tower', 'gate', 'arch', 'dock',
  'fence', 'pen', 'ship', 'deck', 'porch', 'balcony', 'veranda', 'shed', 'barn',
  'platform', 'path', 'road',
]);
const NON_STRUCTURAL_EXACT = new Set([
  'bamboo', 'cactus', 'wheat', 'carrots', 'potatoes', 'beetroots',
  'melon_seeds', 'pumpkin_seeds', 'sweet_berries', 'kelp',
  'torch', 'wall_torch', 'soul_torch', 'soul_wall_torch', 'redstone_torch', 'redstone_wall_torch',
  'lantern', 'soul_lantern', 'scaffolding', 'ladder', 'snow',
  'rail', 'powered_rail', 'detector_rail', 'activator_rail',
  'redstone', 'redstone_wire', 'repeater', 'comparator', 'lever',
  'sign', 'bed', 'chest', 'trapped_chest', 'barrel', 'ender_chest', 'shulker_box',
  'crafting_table', 'furnace', 'blast_furnace', 'smoker', 'anvil', 'chipped_anvil', 'damaged_anvil',
  'enchanting_table', 'grindstone', 'smithing_table', 'stonecutter', 'loom', 'cartography_table',
  'lectern', 'composter', 'cauldron', 'brewing_stand', 'bell', 'beacon', 'jukebox', 'note_block',
  'item_frame', 'glow_item_frame', 'painting', 'armor_stand', 'flower_pot',
]);
const NON_STRUCTURAL_SUFFIXES = [
  '_sapling', '_seeds', '_flower', '_tulip', '_orchid', '_mushroom', '_roots', '_fungus', '_sprouts', '_azalea',
  '_carpet', '_button', '_pressure_plate', '_sign', '_hanging_sign', '_bed', '_shulker_box',
];
const FOLIAGE = new Set([
  'short_grass', 'tall_grass', 'grass', 'fern', 'large_fern', 'dead_bush', 'snow',
  'dandelion', 'poppy', 'azure_bluet', 'oxeye_daisy', 'cornflower', 'lily_of_the_valley',
  'pink_petals', 'vine', 'sugar_cane', 'bush', 'firefly_bush', 'leaf_litter', 'wildflowers',
  'short_dry_grass', 'tall_dry_grass', 'moss_carpet', 'sweet_berry_bush', 'cobweb',
  'glow_lichen', 'hanging_roots', 'bamboo_sapling', 'red_mushroom', 'brown_mushroom',
  'sunflower', 'lilac', 'rose_bush', 'peony', 'pitcher_plant', 'torchflower', 'cactus_flower',
  'seagrass', 'tall_seagrass', 'lily_pad',
]);
const isClearableFoliage = (name) => Boolean(name) && (FOLIAGE.has(name) || name.endsWith('_leaves') || name.endsWith('_sapling'));
const isNonStructuralItem = (rawName) => {
  const n = cleanItem(rawName);
  if (!n) return false;
  if (FOLIAGE.has(n) || isClearableFoliage(n) || NON_STRUCTURAL_EXACT.has(n)) return true;
  return NON_STRUCTURAL_SUFFIXES.some((suf) => n.endsWith(suf));
};
const NON_SOLID = new Set(['air', 'cave_air', 'void_air', 'water', 'flowing_water', 'lava', 'flowing_lava', 'fire', 'soul_fire']);
const SIDES = { north: 'north', n: 'north', '北': 'north', south: 'south', s: 'south', '南': 'south', east: 'east', e: 'east', '东': 'east', west: 'west', w: 'west', '西': 'west', none: 'none', '无': 'none' };
const VECS = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };

const cleanItem = (v) => {
  if (typeof v !== 'string') return '';
  const t = v.trim();
  if (!t) return '';
  if (ALIAS[t]) return ALIAS[t];
  const l = t.toLowerCase();
  return l.startsWith('minecraft:') ? l.slice(10) : l;
};
const parseSide = (v, def = '') => (typeof v === 'string' ? SIDES[v.trim().toLowerCase()] || def : def);
const parseOptFacing = (v) => { if (typeof v !== 'string') return ''; const n = v.trim().toLowerCase(); return ['north', 'south', 'east', 'west', 'up', 'down'].includes(n) ? n : ''; };
const parseOptHalf = (v) => {
  if (typeof v !== 'string') return '';
  const n = v.trim().toLowerCase();
  if (n === 'top' || n === 'upper' || n === '上' || n === '上半' || n === '上半砖' || n === '上半块') return 'top';
  if (n === 'bottom' || n === 'lower' || n === '下' || n === '下半' || n === '下半砖' || n === '下半块') return 'bottom';
  return '';
};
const parseOptAxis = (v) => { if (typeof v !== 'string') return ''; const n = v.trim().toLowerCase(); return (n === 'x' || n === 'y' || n === 'z') ? n : ''; };
const parseOptFace = (v) => { if (typeof v !== 'string') return ''; const n = v.trim().toLowerCase(); return (n === 'floor' || n === 'wall' || n === 'ceiling') ? n : ''; };
const parseOptSupportSide = (v) => {
  if (typeof v !== 'string') return '';
  const n = v.trim().toLowerCase();
  if (n === 'below' || n === 'down' || n === 'bottom' || n === '下') return 'below';
  if (n === 'above' || n === 'up' || n === 'top' || n === '上') return 'above';
  if (n === 'north' || n === 'n' || n === '北') return 'north';
  if (n === 'south' || n === 's' || n === '南') return 'south';
  if (n === 'east' || n === 'e' || n === '东') return 'east';
  if (n === 'west' || n === 'w' || n === '西') return 'west';
  return '';
};
const isSignBlockItem = (v) => { const n = cleanItem(v); return Boolean(n) && (n === 'sign' || n === 'wall_sign' || n.endsWith('_sign') || n.endsWith('_hanging_sign')); };
const isBedBlockItem = (v) => { const n = cleanItem(v); return n === 'bed' || n.endsWith('_bed'); };
const BED_OPP = { north: 'south', south: 'north', east: 'west', west: 'east' };
const BED_PERP = { north: [[1, 0], [-1, 0]], south: [[1, 0], [-1, 0]], east: [[0, 1], [0, -1]], west: [[0, 1], [0, -1]] };
const NON_WALL_FURN = new Set(['chest', 'trapped_chest', 'barrel', 'ender_chest', 'crafting_table', 'furnace', 'blast_furnace', 'smoker', 'lectern', 'loom', 'stonecutter', 'grindstone', 'cartography_table', 'smithing_table', 'anvil', 'chipped_anvil', 'damaged_anvil', 'composter', 'cauldron', 'enchanting_table', 'brewing_stand']);
async function resolveSmartBedForBlock(api, target, cur, keepExactFacing) {
  const expDir = VECS[target.facing] ? target.facing : '';
  if (keepExactFacing || typeof api.sense.inspectBlock !== 'function') {
    const v = VECS[expDir];
    return { pos: { x: target.x, y: target.y, z: target.z }, facing: target.facing || '', head: v ? { x: target.x + v[0], y: target.y, z: target.z + v[1] } : null };
  }
  const cache = new Map();
  let anyFound = false;
  const probe = async (x, y, z) => {
    const k = `${x},${y},${z}`;
    if (cache.has(k)) return cache.get(k);
    if (api.aborted) return null;
    try { const r = await api.sense.inspectBlock({ position: { x, y, z } }); if (r?.found) anyFound = true; cache.set(k, r ?? null); return r ?? null; }
    catch { cache.set(k, null); return null; }
  };
  const isAir = (b) => Boolean(b && b.found === true && (b.boundingBox === 'empty' || NON_SOLID.has(cleanItem(b.name)) || isClearableFoliage(cleanItem(b.name))));
  const isFloor = (b) => Boolean(b && b.found === true && b.boundingBox === 'block');
  const isWallBlk = (b) => {
    if (!b || b.found !== true || b.boundingBox !== 'block') return false;
    const bn = cleanItem(b.name);
    if (!bn || isBedBlockItem(bn) || NON_WALL_FURN.has(bn)) return false;
    return !bn.endsWith('_door') && !bn.endsWith('_trapdoor') && !bn.endsWith('_fence_gate') && !bn.endsWith('_carpet') && !bn.endsWith('_slab') && !bn.endsWith('_stairs') && !bn.endsWith('_fence');
  };
  const isWall = async (x, y, z) => isWallBlk(await probe(x, y, z)) && isWallBlk(await probe(x, y + 1, z));
  const isFree = async (x, y, z) => isAir(await probe(x, y, z)) && isFloor(await probe(x, y - 1, z));
  const pos = { x: target.x, y: target.y, z: target.z };
  if (!(await isFree(pos.x, pos.y, pos.z)) || !anyFound) {
    const v = VECS[expDir];
    return { pos, facing: target.facing || '', head: v ? { x: pos.x + v[0], y: pos.y, z: pos.z + v[1] } : null };
  }
  if (expDir) {
    const [dx, dz] = VECS[expDir];
    if ((await isWall(pos.x + dx, pos.y, pos.z + dz)) && (await isFree(pos.x - dx, pos.y, pos.z - dz))) {
      return { pos: { x: pos.x - dx, y: pos.y, z: pos.z - dz }, facing: expDir, head: pos };
    }
    if ((await isWall(pos.x - dx, pos.y, pos.z - dz)) && (await isFree(pos.x + dx, pos.y, pos.z + dz)) && !(await isWall(pos.x + 2 * dx, pos.y, pos.z + 2 * dz))) {
      return { pos: { x: pos.x + dx, y: pos.y, z: pos.z + dz }, facing: BED_OPP[expDir], head: pos };
    }
    return { pos, facing: expDir, head: { x: pos.x + dx, y: pos.y, z: pos.z + dz } };
  }
  let best = null;
  for (const d of ['north', 'south', 'east', 'west']) {
    const [dx, dz] = VECS[d];
    for (const pair of [{ foot: pos, head: { x: pos.x + dx, y: pos.y, z: pos.z + dz }, atPos: true }, { foot: { x: pos.x - dx, y: pos.y, z: pos.z - dz }, head: pos, atPos: false }]) {
      const other = pair.atPos ? pair.head : pair.foot;
      if (!(await isFree(other.x, other.y, other.z))) continue;
      const hw = await isWall(pair.head.x + dx, pair.head.y, pair.head.z + dz);
      const fw = await isWall(pair.foot.x - dx, pair.foot.y, pair.foot.z - dz);
      let sw = false;
      for (const [px, pz] of BED_PERP[d]) if (await isWall(pair.head.x + px, pair.head.y, pair.head.z + pz)) { sw = true; break; }
      let sc = (hw ? 100 : 0) + (fw && !hw ? -80 : 0) + (sw ? 12 : 0) + (pair.atPos ? 2 : 0);
      if (cur && ((pair.head.x - pair.foot.x) * (pair.foot.x + 0.5 - cur.x) + (pair.head.z - pair.foot.z) * (pair.foot.z + 0.5 - cur.z)) > 0) sc += 5;
      if (!best || sc > best.sc) best = { pos: pair.foot, facing: d, head: pair.head, sc };
    }
  }
  return best ? { pos: best.pos, facing: best.facing, head: best.head } : { pos, facing: target.facing || '', head: null };
}
const isWallVariantMatch = (existing, target) => {
  if (!existing || !target) return false;
  if (existing === target) return true;
  if (target === 'torch' && existing === 'wall_torch') return true;
  if (target === 'soul_torch' && existing === 'soul_wall_torch') return true;
  if (target === 'redstone_torch' && existing === 'redstone_wall_torch') return true;
  if (target.endsWith('_hanging_sign') && existing === `${target.slice(0, -13)}_wall_hanging_sign`) return true;
  if (target.endsWith('_sign') && !target.endsWith('_wall_sign') && existing === `${target.slice(0, -5)}_wall_sign`) return true;
  if (target === 'sign' && existing === 'wall_sign') return true;
  return false;
};
const precheckSignWriteText = (raw) => {
  let textStr;
  if (typeof raw === 'string') textStr = raw;
  else if (Array.isArray(raw) && raw.every((line) => typeof line === 'string')) textStr = raw.join('\n');
  else return { ok: false, reason: 'invalid_sign_text', detail: '告示牌文字必须为字符串或字符串数组' };
  const normalized = textStr.replace(/\r\n?/g, '\n').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '');
  const lines = normalized.split('\n');
  if (lines.length > 4) return { ok: false, reason: 'sign_too_many_lines', detail: `告示牌最多支持 4 行文字（当前 ${lines.length} 行）` };
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].length > 45) return { ok: false, reason: 'sign_line_too_long', detail: `告示牌第 ${i + 1} 行超过 45 字符上限` };
  }
  return { ok: true };
};
const pickNonEmptySignText = (raw) => {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') return raw !== '' ? raw : undefined;
  if (Array.isArray(raw)) return raw.length > 0 ? raw : undefined;
  return raw;
};
const clampInt = (v, def, lo, hi) => (Number.isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Math.floor(Number(v)))) : def);
const pKey = (p) => `${p.x},${p.y},${p.z}`;
const hDist = (a, b) => Math.hypot(a.x - (b.x + 0.5), a.z - (b.z + 0.5));
const dist3 = (a, b) => Math.hypot(a.x - (b.x + 0.5), a.y - (b.y + 0.5), a.z - (b.z + 0.5));
const eyeDist = (a, b) => Math.hypot(a.x - (b.x + 0.5), a.y + 1.62 - (b.y + 0.5), a.z - (b.z + 0.5));
const mNear = (api, pos, distance, timeoutMs) => api.actions.moveNear({ position: pos, distance, timeoutMs });
const getV = (api) => (typeof api.sense.vitals === 'function' ? api.sense.vitals() : null);

function parseCoord(raw) {
  if (Array.isArray(raw) && raw.length >= 3) {
    const [x, y, z] = [Number(raw[0]), Number(raw[1]), Number(raw[2])];
    return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) } : null;
  }
  if (raw && typeof raw === 'object') {
    const src = raw.position && typeof raw.position === 'object' ? raw.position : raw;
    if (Array.isArray(src) && src.length >= 3) return parseCoord(src);
    const [x, y, z] = [Number(src.x), Number(src.y), Number(src.z)];
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
  }
  return null;
}

async function readInv(api) {
  if (typeof api.sense.inventory !== 'function') return { readable: false, counts: new Map() };
  try {
    const inv = await api.sense.inventory();
    if (!inv || inv.readable !== true || !Array.isArray(inv.items)) return { readable: false, counts: new Map() };
    const counts = new Map();
    for (const it of inv.items) {
      if (!it || typeof it.name !== 'string') continue;
      const n = cleanItem(it.name), c = Number(it.count ?? 0);
      if (n && Number.isFinite(c) && c > 0) counts.set(n, (counts.get(n) || 0) + c);
    }
    return { readable: true, counts };
  } catch { return { readable: false, counts: new Map() }; }
}

function pickFromInv(inv, pred) {
  if (!inv.readable) return '';
  let best = '', bestScore = -1;
  for (const [name, cnt] of inv.counts.entries()) {
    if (cnt <= 0) continue;
    const score = pred(name, cnt);
    if (score > bestScore) { bestScore = score; best = name; }
  }
  return bestScore > 0 ? best : '';
}
const pickWall = (inv) => pickFromInv(inv, (n, c) => {
  const t = n.endsWith('_planks') ? 5 : ['cobblestone', 'cobbled_deepslate', 'stone_bricks', 'bricks'].includes(n) ? 4 : ['stone', 'andesite', 'granite', 'diorite'].includes(n) ? 3 : n.endsWith('_log') ? 2 : (n === 'dirt' || n === 'sandstone') ? 1 : 0;
  return t ? t * 1000 + Math.min(999, c) : 0;
});
const pickDoor = (inv) => pickFromInv(inv, (n) => (n.endsWith('_door') && n !== 'iron_door' ? 1 : 0));
const pickBed = (inv) => pickFromInv(inv, (n) => (n === 'bed' || n.endsWith('_bed') ? 1 : 0));

function resolveSize(p, pat) {
  const r = p.size && typeof p.size === 'object' ? p.size : {};
  const rx = r.x ?? r.w ?? r.width ?? p.dx ?? p.width ?? p.w;
  const ry = r.y ?? r.h ?? r.height ?? p.dy ?? p.height ?? p.h;
  const rz = r.z ?? r.d ?? r.depth ?? r.length ?? p.dz ?? p.depth ?? p.d ?? p.length;
  if (pat === 'room') return { x: clampInt(rx, 5, 3, 9), y: clampInt(ry, 4, 3, 6), z: clampInt(rz, 5, 3, 9) };
  if (pat === 'floor') return { x: clampInt(rx ?? p.length, 3, 1, 12), y: 1, z: clampInt(rz ?? p.width ?? p.length, 3, 1, 12) };
  if (pat === 'wall') return { x: clampInt(rx ?? p.length, 3, 1, 16), y: clampInt(ry, 3, 1, 8), z: clampInt(rz ?? p.width, 1, 1, 16) };
  if (pat === 'pillar') return { x: 1, y: clampInt(ry, 3, 1, 12), z: 1 };
  return { x: clampInt(rx, 3, 1, 8), y: clampInt(ry, pat === 'floor' ? 1 : 3, 1, 6), z: clampInt(rz, pat === 'wall' ? 1 : 3, 1, 8) };
}

function doorGeoFor(sx, sz, ds) {
  const mx = Math.floor(sx / 2), mz = Math.floor(sz / 2);
  if (ds === 'north') return { dx: mx, dz: 0, inDx: mx, inDz: 1, outDx: mx, outDz: -1 };
  if (ds === 'south') return { dx: mx, dz: sz - 1, inDx: mx, inDz: sz - 2, outDx: mx, outDz: sz };
  if (ds === 'west') return { dx: 0, dz: mz, inDx: 1, inDz: mz, outDx: -1, outDz: mz };
  if (ds === 'east') return { dx: sx - 1, dz: mz, inDx: sx - 2, inDz: mz, outDx: sx, outDz: mz };
  return null;
}

function buildPatternPlan(p, selfPos, defItem) {
  const rawPat = [p.pattern, p.mode, p.shape, p.type].map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : '')).find(Boolean) || (p.line ? 'line' : '');
  if (!rawPat) return { pat: '', targets: [], skippedOptional: [], metaOut: null };
  if (['room', 'house', 'shelter', 'cabin', 'hut', 'box', 'farm'].includes(rawPat)) {
    return { pat: rawPat, rejectedTemplate: rawPat, targets: [], skippedOptional: [], metaOut: null };
  }
  if (ARCHITECTURAL_PATTERNS.has(rawPat)) {
    return { pat: rawPat, rejectedBlueprintPattern: rawPat, targets: [], skippedOptional: [], metaOut: null };
  }
  const pat = rawPat === 'roof' ? 'floor' : rawPat;

  const fromC = parseCoord((p.line && typeof p.line === 'object' ? p.line.from : null) || p.from);
  const toC = parseCoord((p.line && typeof p.line === 'object' ? p.line.to : null) || p.to);
  if (fromC && toC) {
    const x0 = Math.min(fromC.x, toC.x), x1 = Math.max(fromC.x, toC.x), y0 = Math.min(fromC.y, toC.y), y1 = Math.max(fromC.y, toC.y), z0 = Math.min(fromC.z, toC.z), z1 = Math.max(fromC.z, toC.z);
    if (pat === 'line' && x1 !== x0 && z1 !== z0) {
      const steps = Math.max(x1 - x0, z1 - z0), out = [];
      for (let i = 0; i <= steps && out.length < 96; i++) out.push({ x: Math.round(fromC.x + ((toC.x - fromC.x) * i) / steps), y: Math.round(fromC.y + ((toC.y - fromC.y) * i) / steps), z: Math.round(fromC.z + ((toC.z - fromC.z) * i) / steps), itemName: defItem, role: 'structure' });
      return { pat: 'line', targets: out, skippedOptional: [], metaOut: null };
    }
    return buildPatternPlan({ ...p, pattern: pat, mode: pat, from: undefined, to: undefined, line: undefined, origin: { x: x0, y: y0, z: z0 }, size: { x: x1 - x0 + 1, y: y1 - y0 + 1, z: z1 - z0 + 1 } }, selfPos, defItem);
  }

  const s = resolveSize(p, pat);
  const topC = Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)) && Number.isFinite(Number(p.z)) ? { x: Math.floor(Number(p.x)), y: Math.floor(Number(p.y)), z: Math.floor(Number(p.z)) } : null;
  const o = (p.origin ? parseCoord(p.origin) : topC) || (selfPos ? { x: Math.floor(selfPos.x) - 1, y: Math.floor(selfPos.y), z: Math.floor(selfPos.z) - 1 } : { x: 0, y: 64, z: 0 });
  const targets = [], skippedOptional = [];
  if (pat === 'floor') { for (let dx = 0; dx < s.x; dx++) for (let dz = 0; dz < s.z; dz++) targets.push({ x: o.x + dx, y: o.y, z: o.z + dz, itemName: defItem, role: 'floor' }); return { pat: rawPat, targets, skippedOptional, metaOut: null }; }
  if (pat === 'pillar') { for (let dy = 0; dy < s.y; dy++) targets.push({ x: o.x, y: o.y + dy, z: o.z, itemName: defItem, role: 'structure' }); return { pat: 'pillar', targets, skippedOptional, metaOut: null }; }
  if (pat === 'wall') {
    const dir = parseSide(p.direction, ''), wx = (dir === 'north' || dir === 'south') ? 1 : clampInt(dir ? p.length ?? s.x : s.x, s.x, 1, 16), wz = (dir === 'east' || dir === 'west') ? 1 : clampInt(dir ? p.length ?? s.z : s.z, s.z, 1, 16);
    const sx = dir === 'west' ? -1 : 1, sz = dir === 'north' ? -1 : 1, len = Math.max(wx, wz), mid = Math.floor(len / 2);
    const doorI = p.doorway && s.y >= 2 ? clampInt(typeof p.doorway === 'object' ? p.doorway.offset : mid, mid, 0, len - 1) : -1, dItem = cleanItem(p.doorItem);
    let dp = null;
    for (let dy = 0; dy < s.y; dy++) for (let ix = 0; ix < wx; ix++) for (let iz = 0; iz < wz; iz++) {
      const idx = wx >= wz ? ix : iz;
      if (idx === doorI && dy <= 1) { if (dy === 0) dp = { x: o.x + ix * sx, y: o.y, z: o.z + iz * sz }; continue; }
      if (p.window && len >= 3 && dy === 1 && idx === mid && idx !== doorI) continue;
      targets.push({ x: o.x + ix * sx, y: o.y + dy, z: o.z + iz * sz, itemName: defItem, role: 'wall' });
    }
    if (dp && dItem) targets.push({ ...dp, itemName: dItem, role: 'door' });
    return { pat: 'wall', targets, skippedOptional, metaOut: null };
  }
  if (pat === 'stairs' || pat === 'bridge') {
    const dir = parseSide(p.direction, 'north'), [vx, vz] = VECS[dir] || VECS.north, [px, pz] = vx !== 0 ? [0, 1] : [1, 0], br = pat === 'bridge';
    const len = clampInt(p.length ?? Math.max(s.x, s.z), br ? 5 : 4, 1, br ? 24 : 16), wid = clampInt(p.width, 1, 1, 3), stepY = br ? 0 : (p.ascending === false ? -1 : 1);
    for (let i = 0; i < len; i++) {
      for (let w = 0; w < wid; w++) targets.push({ x: o.x + i * vx + w * px, y: o.y + i * stepY, z: o.z + i * vz + w * pz, itemName: defItem, role: br ? 'floor' : 'structure' });
      if (br && p.railings && wid >= 3) { targets.push({ x: o.x + i * vx, y: o.y + 1, z: o.z + i * vz, itemName: defItem, role: 'wall' }); targets.push({ x: o.x + i * vx + (wid - 1) * px, y: o.y + 1, z: o.z + i * vz + (wid - 1) * pz, itemName: defItem, role: 'wall' }); }
    }
    return { pat, targets, skippedOptional, metaOut: null };
  }
  if (pat === 'line') {
    const dir = parseSide(p.direction, ''), len = clampInt(p.length ?? Math.max(s.x, s.z), 3, 1, 24), [sx, sz] = dir && VECS[dir] ? VECS[dir] : (s.x >= s.z ? [1, 0] : [0, 1]);
    for (let i = 0; i < len; i++) targets.push({ x: o.x + i * sx, y: o.y, z: o.z + i * sz, itemName: defItem, role: 'structure' });
    return { pat: 'line', targets, skippedOptional, metaOut: null };
  }
  return { pat, targets: [], skippedOptional, metaOut: null };
}

const overlapsSelf = (sp, t) => Boolean(sp) && sp.x - 0.35 < t.x + 1 && sp.x + 0.35 > t.x && sp.y < t.y + 1 && sp.y + 1.8 > t.y && sp.z - 0.35 < t.z + 1 && sp.z + 0.35 > t.z;
const occupiedName = (res) => { const m = /目标位置不是空气（([^）]+)）/.exec(`${res?.reason || ''} ${res?.detail || ''}`); return m && m[1] ? cleanItem(m[1]) : ''; };
const doorAboveOccupiedName = (res) => { const m = /门上方格不是空气（([^）]+)）/.exec(`${res?.reason || ''} ${res?.detail || ''}`); return m && m[1] ? cleanItem(m[1]) : ''; };

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  if (typeof api.actions.place !== 'function') return { ok: false, outcome: 'failure', reason: 'place_primitive_unavailable' };
  const vitals = await getV(api); if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
  const selfPos = vitals?.position ?? null;
  let defItem = [p.itemName, p.blockName, p.block, p.blockType, p.item, p.material, typeof p.blocks === 'string' ? p.blocks : ''].map(cleanItem).find(Boolean) ?? '';
  const reachMax = Math.max(2.5, Math.min(4.8, Number(p.maxDistance ?? 4.2) || 4.2));
  const inv = await readInv(api); if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };

  const targets = [];
  let plan = { pat: '', targets: [], skippedOptional: [], metaOut: null };
  const rawList = Array.isArray(p.blocks) && p.blocks.length ? p.blocks : Array.isArray(p.placements) && p.placements.length ? p.placements : Array.isArray(p.positions) && p.positions.length ? p.positions : Array.isArray(p.targets) && p.targets.length ? p.targets : null;
  const hasPat = Boolean((typeof p.pattern === 'string' && p.pattern.trim()) || (typeof p.mode === 'string' && p.mode.trim()) || (typeof p.shape === 'string' && p.shape.trim()) || (typeof p.type === 'string' && p.type.trim()) || p.line);
  if (hasPat && !rawList && defItem === '' && inv.readable && (inv.counts.get('scaffolding') || 0) > 0) {
    const rawPatPeek = [p.pattern, p.mode, p.shape, p.type].map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : '')).find(Boolean) || '';
    if (rawPatPeek === 'pillar') defItem = 'scaffolding';
  }

  if (rawList) {
    const defFacing = parseOptFacing(p.facing), defHalf = parseOptHalf(p.half), defAxis = parseOptAxis(p.axis), defFace = parseOptFace(p.face), defSupportSide = parseOptSupportSide(p.supportSide ?? p.against);
    const defSignText = pickNonEmptySignText(p.signText !== undefined ? p.signText : p.text);
    const defBackText = pickNonEmptySignText(p.backText);
    const defBack = p.back === true;
    for (const b of rawList) {
      if (!b || typeof b !== 'object') continue;
      if (Array.isArray(b)) {
        const c = parseCoord(b);
        if (c) targets.push({ ...c, itemName: defItem, role: 'explicit', ...(defFacing ? { facing: defFacing } : {}), ...(defHalf ? { half: defHalf } : {}), ...(defAxis ? { axis: defAxis } : {}), ...(defFace ? { face: defFace } : {}), ...(defSupportSide ? { supportSide: defSupportSide } : {}), ...(defSignText !== undefined ? { signText: defSignText } : {}), ...(defBackText !== undefined ? { backText: defBackText } : {}), ...(defBack ? { signBack: true } : {}) });
        continue;
      }
      const po = b.position && typeof b.position === 'object' ? b.position : b, rel = !Array.isArray(po) && !Number.isFinite(Number(po.x)) && (Number.isFinite(Number(b.dx)) || Number.isFinite(Number(b.dy)) || Number.isFinite(Number(b.dz)));
      const coord = rel && selfPos ? { x: Math.floor(selfPos.x) + Number(b.dx ?? 0), y: Math.floor(selfPos.y) + Number(b.dy ?? 0), z: Math.floor(selfPos.z) + Number(b.dz ?? 0) } : parseCoord(b);
      if (!coord) continue;
      const bItem = [b.itemName, b.block, b.blockName, b.blockType, b.name, b.type, b.item, b.material, defItem].map(cleanItem).find(Boolean) ?? '';
      const bFacing = parseOptFacing(b.facing ?? p.facing), bHalf = parseOptHalf(b.half ?? p.half), bAxis = parseOptAxis(b.axis ?? p.axis), bFace = parseOptFace(b.face ?? p.face), bSupportSide = parseOptSupportSide(b.supportSide ?? b.against ?? p.supportSide ?? p.against);
      const bSignRaw = b.signText !== undefined ? b.signText : (b.text !== undefined ? b.text : (p.signText !== undefined ? p.signText : p.text));
      const bSignText = pickNonEmptySignText(bSignRaw);
      const bBackText = pickNonEmptySignText(b.backText !== undefined ? b.backText : p.backText);
      const bSignBack = b.back !== undefined ? b.back === true : defBack;
      targets.push({ x: Math.floor(coord.x), y: Math.floor(coord.y), z: Math.floor(coord.z), itemName: bItem, role: 'explicit', ...(bFacing ? { facing: bFacing } : {}), ...(bHalf ? { half: bHalf } : {}), ...(bAxis ? { axis: bAxis } : {}), ...(bFace ? { face: bFace } : {}), ...(bSupportSide ? { supportSide: bSupportSide } : {}), ...(bSignText !== undefined ? { signText: bSignText } : {}), ...(bBackText !== undefined ? { backText: bBackText } : {}), ...(bSignBack ? { signBack: true } : {}) });
    }
  } else if (hasPat) {
    plan = buildPatternPlan(p, selfPos, defItem);
    if (plan.rejectedTemplate) {
      return {
        ok: false,
        outcome: 'failure',
        reason: 'template_removed',
        detail: `建房/农田/盒体禁止使用预设模板 "${plan.rejectedTemplate}"；请先观察地形后调用 mc_blueprint({ op: "design", ... }) 规划蓝图留档，再用 build_blueprint 施工`,
      };
    }
    if (plan.rejectedBlueprintPattern) {
      return {
        ok: false,
        outcome: 'failure',
        reason: 'blueprint_required',
        detail: `禁止用 place_blocks 手动建造 "${plan.rejectedBlueprintPattern}" 结构；所有新建/改建建筑与构筑物（无论大小：房屋、凉亭、猫窝、哨屋、桥、围栏圈、步道等）必须先调用 mc_blueprint({ op: "design"|"revise", ... }) 规划蓝图，再用 build_blueprint({ id }) 施工。place_blocks 仅限单格/零星修补（≤8 块）、放告示牌/功能方块、种花种苗或应急短距 pillar/stairs/bridge/line。`,
      };
    }
    targets.push(...plan.targets);
  } else if (Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)) && Number.isFinite(Number(p.z))) {
    const tFacing = parseOptFacing(p.facing), tHalf = parseOptHalf(p.half), tAxis = parseOptAxis(p.axis), tFace = parseOptFace(p.face), tSupportSide = parseOptSupportSide(p.supportSide ?? p.against);
    const tSignText = pickNonEmptySignText(p.signText !== undefined ? p.signText : p.text);
    const tBackText = pickNonEmptySignText(p.backText);
    const tSignBack = p.back === true;
    targets.push({ x: Math.floor(Number(p.x)), y: Math.floor(Number(p.y)), z: Math.floor(Number(p.z)), itemName: defItem, role: 'explicit', ...(tFacing ? { facing: tFacing } : {}), ...(tHalf ? { half: tHalf } : {}), ...(tAxis ? { axis: tAxis } : {}), ...(tFace ? { face: tFace } : {}), ...(tSupportSide ? { supportSide: tSupportSide } : {}), ...(tSignText !== undefined ? { signText: tSignText } : {}), ...(tBackText !== undefined ? { backText: tBackText } : {}), ...(tSignBack ? { signBack: true } : {}) });
  }
  if (targets.length === 0) return { ok: false, outcome: 'failure', reason: 'invalid_position', detail: '未提供有效放置坐标 blocks / positions / pattern' };

  const structuralCount = targets.filter((t) => !isNonStructuralItem(t.itemName || defItem)).length;
  if (structuralCount > MAX_MANUAL_STRUCTURAL_BLOCKS) {
    return {
      ok: false,
      outcome: 'failure',
      reason: 'blueprint_required',
      structuralCount,
      maxManualStructuralBlocks: MAX_MANUAL_STRUCTURAL_BLOCKS,
      detail: `禁止用 place_blocks 批量手拼建筑（本次包含 ${structuralCount} 块建筑方块，超过零星修补上限 ${MAX_MANUAL_STRUCTURAL_BLOCKS} 块）；所有新建/改建构筑物（无论大小，含小屋、凉亭、猫窝、桥、围栏圈、步道等）必须统一调用 mc_blueprint({ op: "design"|"revise", ... }) 规划蓝图后用 build_blueprint({ id }) 施工。`,
    };
  }

  const capLimit = hasPat ? 128 : 96;
  const capped = targets.slice(0, capLimit);
  const droppedCount = Math.max(0, targets.length - capped.length);

  const checkMats = p.checkMaterials === true;
  if (checkMats && inv.readable && p.allowPartial === false) {
    const req = {};
    for (const t of capped) {
      if (t.role === 'torch' || t.role === 'furnishing') continue;
      const nm = cleanItem(t.itemName);
      if (!nm) return { ok: false, outcome: 'failure', reason: 'missing_item', detail: '未指定或背包缺少可用建筑主材' };
      req[nm] = (req[nm] || 0) + 1;
    }
    const available = {}, shortfall = {};
    let miss = false;
    for (const [nm, n] of Object.entries(req)) { const av = inv.counts.get(nm) || 0; available[nm] = av; if (av < n) { shortfall[nm] = n - av; miss = true; } }
    if (miss) return { ok: false, outcome: 'failure', reason: 'insufficient_materials', detail: `建筑材料不足（${Object.entries(shortfall).map(([k, v]) => `${k}缺${v}`).join('、')}）`, required: req, available, shortfall };
  }

  const placedPositions = [], skippedExisting = [], placedTorches = [], placedFurnishings = [], failedPositions = [];
  const signedPositions = [], signWriteErrors = [];
  let placedDoor = false, lastReason = '', lastDetail = '', cur = selfPos;
  const setFail = (reason, detail = '') => {
    lastReason = reason;
    lastDetail = typeof detail === 'string' && detail.trim() !== '' ? detail : '';
  };
  const abRet = () => ({ ok: false, outcome: 'aborted', reason: 'aborted', placedCount: placedPositions.length, totalRequested: capped.length, placedPositions, failedPositions });

  const runPlacementPass = async (passTargets) => {
    const retryList = [];
    for (let idx = 0; idx < passTargets.length; idx++) {
      const t = passTargets[idx];
      if (api.aborted) return null;
      const isSelfPassableClimb = cleanItem(t.itemName) === 'scaffolding' || cleanItem(t.itemName) === 'ladder';
      const sameLevel = cur !== null && Math.abs(t.y - Math.floor(cur.y)) <= 1;
      const needFreshVitals = cur === null || t.role === 'door' || idx % 8 === 0 || (!isSelfPassableClimb && overlapsSelf(cur, t)) || eyeDist(cur, t) > reachMax - 0.6 || (!isSelfPassableClimb && sameLevel && hDist(cur, t) < 1.2);
      if (needFreshVitals) {
        cur = (await getV(api))?.position ?? cur;
        if (api.aborted) return null;
      }
      if (t.role === 'door' && t.doorOutside && cur && (overlapsSelf(cur, t) || hDist(cur, t) < 0.85) && typeof api.actions.moveNear === 'function') {
        await mNear(api, { x: t.doorOutside.x + 0.5, y: t.doorOutside.y, z: t.doorOutside.z + 0.5 }, 0.7, 5000);
        if (api.aborted) return null;
        cur = (await getV(api))?.position ?? cur;
      }
      if (cur && !isSelfPassableClimb && overlapsSelf(cur, t) && typeof api.actions.moveNear === 'function') {
        const spot = typeof api.sense.findSafeSpot === 'function' ? await api.sense.findSafeSpot({ around: t, minRadius: 1.5, maxRadius: 3.0, avoidSelfRadius: 0, requireAirFeet: true }) : null;
        await mNear(api, spot?.found && spot.position ? spot.position : { x: t.x + 2.2, y: t.y, z: t.z + 0.5 }, spot?.found ? 0.7 : 1.0, 4000);
        if (api.aborted) return null;
        cur = (await getV(api))?.position ?? cur;
      } else if (cur && (eyeDist(cur, t) > reachMax || (!isSelfPassableClimb && Math.abs(t.y - Math.floor(cur.y)) <= 1 && hDist(cur, t) < 0.85)) && typeof api.actions.moveNear === 'function') {
        const mv = await mNear(api, { x: t.x + 0.5, y: t.y, z: t.z + 0.5 }, Math.min(3.2, reachMax), 7000);
        if (api.aborted) return null;
        if (!isOk(mv)) { setFail(mv?.reason || 'move_failed', mv?.detail); retryList.push({ t, reason: lastReason }); continue; }
        cur = (await getV(api))?.position ?? cur;
      }

      let placePos = { x: t.x, y: t.y, z: t.z };
      let placeFacing = t.facing || '';
      if (isBedBlockItem(t.itemName)) {
        const smartB = await resolveSmartBedForBlock(api, t, cur, p.keepExactFacing === true);
        if (api.aborted) return null;
        placePos = smartB.pos;
        placeFacing = smartB.facing;
        if (cur && (overlapsSelf(cur, placePos) || (smartB.head && overlapsSelf(cur, smartB.head))) && typeof api.actions.moveNear === 'function') {
          const excl = smartB.head ? [placePos, smartB.head] : [placePos];
          const sp = typeof api.sense.findSafeSpot === 'function'
            ? await api.sense.findSafeSpot({ around: placePos, minRadius: 1.5, maxRadius: 3.5, avoidSelfRadius: 0, maxYDelta: 1, requireAirFeet: true, excludePositions: excl })
            : null;
          if (sp?.found && sp.position) {
            await mNear(api, sp.position, 0.7, 4000);
            if (api.aborted) return null;
            cur = (await getV(api))?.position ?? cur;
          }
        }
      }
      const orientOpts = {
        ...(placeFacing ? { facing: placeFacing } : {}),
        ...(t.half ? { half: t.half } : {}),
        ...(t.axis ? { axis: t.axis } : {}),
        ...(t.face ? { face: t.face } : {}),
        ...(t.supportSide ? { supportSide: t.supportSide } : {}),
      };
      let res = await api.actions.place({ position: placePos, ...(t.itemName ? { itemName: t.itemName } : {}), ...orientOpts });
      if (api.aborted) return null;
      for (let clearTry = 0; !isOk(res) && clearTry < 2 && typeof api.actions.dig === 'function'; clearTry++) {
        const ex = occupiedName(res);
        const exAbove = doorAboveOccupiedName(res);
        const digPos = ex && isClearableFoliage(ex)
          ? { x: placePos.x, y: placePos.y, z: placePos.z }
          : exAbove && isClearableFoliage(exAbove)
            ? { x: placePos.x, y: placePos.y + 1, z: placePos.z }
            : null;
        if (!digPos) break;
        const dr = await api.actions.dig({ position: digPos, autoEquipTool: false });
        if (api.aborted) return null;
        if (!isOk(dr)) break;
        res = await api.actions.place({ position: placePos, ...(t.itemName ? { itemName: t.itemName } : {}), ...orientOpts });
        if (api.aborted) return null;
      }
      if (!isOk(res)) {
        const ex = occupiedName(res);
        const targetClean = cleanItem(t.itemName);
        if (
          ex &&
          !isClearableFoliage(ex) &&
          p.skipExisting !== false &&
          (isWallVariantMatch(ex, targetClean) ||
            (p.skipAnySolid === true && !['door', 'torch', 'furnishing'].includes(t.role) && !NON_SOLID.has(ex)))
        ) {
          skippedExisting.push({ x: t.x, y: t.y, z: t.z, block: ex }); continue;
        }
        if (ex && !isClearableFoliage(ex) && !isWallVariantMatch(ex, targetClean) && !NON_SOLID.has(ex)) {
          setFail('occupied_by_other_block');
          retryList.push({ t, reason: 'occupied_by_other_block' });
          continue;
        }
      }
      if (isOk(res)) {
        const blk = res?.placed || t.itemName || 'block';
        placedPositions.push({ x: t.x, y: t.y, z: t.z, block: blk });
        if (t.role === 'door' || String(blk).endsWith('_door')) placedDoor = true;
        else if (t.role === 'torch') placedTorches.push({ x: t.x, y: t.y, z: t.z });
        else if (t.role === 'furnishing') placedFurnishings.push({ x: t.x, y: t.y, z: t.z, block: blk });
        if (isSignBlockItem(blk) && (t.signText !== undefined || t.backText !== undefined)) {
          const primarySide = t.signBack === true && t.backText === undefined ? 'back' : 'front';
          if (typeof api.actions.updateSignBlock !== 'function') {
            setFail('update_sign_unavailable');
            signWriteErrors.push({ x: t.x, y: t.y, z: t.z, side: t.signText !== undefined ? primarySide : 'back', reason: 'update_sign_unavailable' });
          } else {
            if (cur && eyeDist(cur, t) > 4.45 && typeof api.actions.moveNear === 'function') {
              const mvSign = await mNear(api, { x: t.x + 0.5, y: t.y, z: t.z + 0.5 }, 3.2, 5000);
              if (api.aborted) return null;
              if (isOk(mvSign)) cur = (await getV(api))?.position ?? cur;
            }
            const frontCheck = t.signText !== undefined ? precheckSignWriteText(t.signText) : { ok: true };
            const backCheck = t.backText !== undefined ? precheckSignWriteText(t.backText) : { ok: true };
            if (!frontCheck.ok || !backCheck.ok) {
              if (!frontCheck.ok) {
                setFail(frontCheck.reason, frontCheck.detail);
                signWriteErrors.push({ x: t.x, y: t.y, z: t.z, side: primarySide, reason: frontCheck.reason, detail: frontCheck.detail });
              }
              if (!backCheck.ok) {
                setFail(backCheck.reason, backCheck.detail);
                signWriteErrors.push({ x: t.x, y: t.y, z: t.z, side: 'back', reason: backCheck.reason, detail: backCheck.detail });
              }
            } else {
              let frontUpdated = false;
              let backUpdated = false;
              if (t.signText !== undefined) {
                const writeToBack = primarySide === 'back';
                const sRes = await api.actions.updateSignBlock({ position: { x: t.x, y: t.y, z: t.z }, text: t.signText, back: writeToBack });
                if (api.aborted) return null;
                if (isOk(sRes)) {
                  if (writeToBack) backUpdated = true;
                  else frontUpdated = true;
                } else {
                  const err = { side: primarySide, reason: sRes?.reason || 'update_sign_failed', ...(sRes?.detail ? { detail: sRes.detail } : {}) };
                  setFail(err.reason, err.detail);
                  signWriteErrors.push({ x: t.x, y: t.y, z: t.z, ...err });
                }
              }
              if (t.backText !== undefined) {
                const bRes = await api.actions.updateSignBlock({ position: { x: t.x, y: t.y, z: t.z }, text: t.backText, back: true });
                if (api.aborted) return null;
                if (isOk(bRes)) {
                  backUpdated = true;
                } else {
                  const err = { side: 'back', reason: bRes?.reason || 'update_sign_failed', ...(bRes?.detail ? { detail: bRes.detail } : {}) };
                  setFail(err.reason, err.detail);
                  signWriteErrors.push({ x: t.x, y: t.y, z: t.z, ...err });
                }
              }
              if (frontUpdated || backUpdated) {
                signedPositions.push({
                  x: t.x,
                  y: t.y,
                  z: t.z,
                  block: blk,
                  ...(frontUpdated ? { frontUpdated: true } : {}),
                  ...(backUpdated ? { backUpdated: true } : {}),
                });
              }
            }
          }
        }
      } else {
        setFail(res?.reason || 'place_failed', res?.detail);
        retryList.push({ t, reason: lastReason });
      }
    }
    return retryList;
  };

  let remainingFailed = await runPlacementPass(capped);
  if (remainingFailed === null) return abRet();
  if (remainingFailed.length > 0 && placedPositions.length > 0 && hasPat) {
    remainingFailed = await runPlacementPass(remainingFailed.map((x) => x.t));
    if (remainingFailed === null) return abRet();
  }
  for (const item of remainingFailed) {
    failedPositions.push({ x: item.t.x, y: item.t.y, z: item.t.z, reason: item.reason });
  }

  const placedCount = placedPositions.length, skippedExistingCount = skippedExisting.length;
  const allOk = (placedCount + skippedExistingCount) > 0 && failedPositions.length === 0 && signWriteErrors.length === 0;
  const primaryBlock = placedPositions[0]?.block || defItem || '';
  let scaffoldingTip = '';
  if (hasPat && (plan.pat === 'pillar' || plan.pat === 'stairs' || plan.pat === 'bridge') && primaryBlock !== 'scaffolding' && primaryBlock !== 'ladder' && inv.readable) {
    const scafCnt = inv.counts.get('scaffolding') || 0;
    const bamCnt = inv.counts.get('bamboo') || 0;
    const strCnt = inv.counts.get('string') || 0;
    if (scafCnt > 0) {
      scaffoldingTip = `背包里已有竹脚手架(scaffolding ×${scafCnt})，临时登高建议优先使用脚手架（不受 8 块上限、上下零摔伤且底拆整柱回收），尽量别用圆石/泥土搭残柱或楼梯。`;
    } else if (bamCnt >= 6 && strCnt >= 1) {
      scaffoldingTip = `背包里已有竹子(×${bamCnt})与线(×${strCnt})，临时登高建议优先在工作台合成竹脚手架(scaffolding，6竹+1线=6脚手架)替代圆石/泥土楼梯。`;
    }
  }
  return {
    ok: allOk, outcome: allOk ? 'success' : 'failure', status: allOk ? 'placed' : (placedCount + skippedExistingCount) > 0 ? 'partial' : 'place_failed',
    placedCount, ...(skippedExistingCount > 0 ? { skippedExistingCount, skippedExisting } : {}), ...(primaryBlock ? { blockName: primaryBlock } : {}),
    ...(plan.metaOut ? plan.metaOut : {}), ...(placedDoor ? { placedDoor: true } : {}),
    ...(placedTorches.length ? { placedTorches } : {}), ...(placedFurnishings.length ? { placedFurnishings } : {}),
    ...(signedPositions.length ? { signedPositions } : {}), ...(signWriteErrors.length ? { signWriteErrors } : {}),
    ...(plan.skippedOptional.length ? { skippedMissingOptional: plan.skippedOptional } : {}),
    ...(scaffoldingTip ? { scaffoldingTip } : {}),
    totalRequested: capped.length,
    ...(droppedCount > 0 ? { truncated: true, droppedCount } : {}),
    placedPositions, failedPositions, ...(allOk ? {} : { reason: lastReason || 'place_failed', ...(lastDetail !== '' ? { detail: lastDetail } : {}) }),
  };
}
