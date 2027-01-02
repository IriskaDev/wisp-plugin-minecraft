/**
 * 共享轻量化方块语义与 BlockState 真相源（MC 1.13–1.21+）。
 *
 * 纪律：
 *   1. 纯 ESM、零 `minecraft-data` / `prismarine-physics` 运行时依赖；
 *   2. 零 `any`、零 `as never`（满足 `check-boundaries.mjs` 约束）；
 *   3. 统一为 `perception/*`、`primitives/world.ts` 与 `cerebellum/adapter/block-semantics.ts` 提供：
 *      - 全向方块朝向分类（`axis` / 4 类水平 `facing` / 6 向 / 5 向漏斗 / `half` / `face`）
 *      - `getProperties()` 安全解析与 `waterlogged` / 岩浆 `level` / 告示牌前后文读取
 *      - 统一视觉遮挡 `isOpaqueVisualOccluder`、步行危害 `isWalkHazardBlock`、1.5 高围栏/墙、攀爬、塌方与半高块判定
 */

import { normalizeMcBlockName } from '../runtime/supervisor.js';

export type BlockAxis = 'x' | 'y' | 'z';
export type BlockCardinalFacing = 'north' | 'south' | 'east' | 'west';
export type BlockSixFacing = BlockCardinalFacing | 'up' | 'down';
export type BlockAttachFace = 'floor' | 'wall' | 'ceiling';
export type BlockHalf = 'top' | 'bottom';

export type BlockOrientationClass =
  | 'axis'
  | 'front_toward_player'
  | 'away_from_player'
  | 'rotated_90'
  | 'six_way_look'
  | 'attach_face'
  | 'hopper_into_ref'
  | 'face_attached'
  | 'none';

export type HalfCompareMode =
  | 'stairs_trapdoor_half'
  | 'slab_type'
  | 'lantern_hanging'
  | 'door_ignore_half'
  | 'none';

const AXIS_EXACT_NAMES: ReadonlySet<string> = new Set([
  'muddy_mangrove_roots',
  'bamboo_block',
  'stripped_bamboo_block',
  'basalt',
  'polished_basalt',
  'chain',
  'quartz_pillar',
  'hay_block',
  'purpur_pillar',
  'bone_block',
  'deepslate',
  'infested_deepslate',
  'ochre_froglight',
  'verdant_froglight',
  'pearlescent_froglight',
]);

const FRONT_TOWARD_PLAYER_EXACT: ReadonlySet<string> = new Set([
  'furnace',
  'blast_furnace',
  'smoker',
  'chest',
  'trapped_chest',
  'ender_chest',
  'stonecutter',
  'lectern',
  'loom',
  'beehive',
  'bee_nest',
  'carved_pumpkin',
  'jack_o_lantern',
  'chiseled_bookshelf',
  'calibrated_sculk_sensor',
  'repeater',
  'comparator',
]);

const AWAY_FROM_PLAYER_EXACT: ReadonlySet<string> = new Set([
  'campfire',
  'soul_campfire',
]);

const ROTATED_90_EXACT: ReadonlySet<string> = new Set([
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
]);

const SIX_WAY_LOOK_EXACT: ReadonlySet<string> = new Set([
  'dispenser',
  'dropper',
  'piston',
  'sticky_piston',
  'observer',
  'barrel',
]);

const ATTACH_FACE_EXACT: ReadonlySet<string> = new Set([
  'wall_torch',
  'soul_wall_torch',
  'redstone_wall_torch',
  'ladder',
  'end_rod',
  'lightning_rod',
  'shulker_box',
  'amethyst_cluster',
  'large_amethyst_bud',
  'medium_amethyst_bud',
  'small_amethyst_bud',
]);

const FACE_ATTACHED_EXACT: ReadonlySet<string> = new Set([
  'lever',
  'grindstone',
]);

const CLIMBABLE_EXACT: ReadonlySet<string> = new Set([
  'ladder',
  'vine',
  'scaffolding',
  'twisting_vines',
  'twisting_vines_plant',
  'weeping_vines',
  'weeping_vines_plant',
  'cave_vines',
  'cave_vines_plant',
]);

const WALK_HAZARD_EXACT: ReadonlySet<string> = new Set([
  'fire',
  'soul_fire',
  'magma_block',
  'sweet_berry_bush',
  'cactus',
  'wither_rose',
  'powder_snow',
  'cobweb',
  'web',
  'pointed_dripstone',
]);

const FALLING_BLOCK_EXACT: ReadonlySet<string> = new Set([
  'sand',
  'red_sand',
  'gravel',
  'suspicious_sand',
  'suspicious_gravel',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'pointed_dripstone',
]);

const SUB_BLOCK_HEIGHT_EXACT: ReadonlySet<string> = new Set([
  'farmland',
  'dirt_path',
  'soul_sand',
  'mud',
  'honey_block',
  'chest',
  'trapped_chest',
  'ender_chest',
  'enchanting_table',
  'campfire',
  'soul_campfire',
  'stonecutter',
  'daylight_detector',
  'moss_carpet',
  'pale_moss_carpet',
  'lectern',
  'composter',
  'cauldron',
  'water_cauldron',
  'lava_cauldron',
  'powder_snow_cauldron',
]);

const SOLID_UNWINDOWED_DOORS: ReadonlySet<string> = new Set([
  'spruce_door',
  'dark_oak_door',
  'birch_door',
  'mangrove_door',
  'crimson_door',
  'warped_door',
  'pale_oak_door',
]);

const NON_OPAQUE_EXACT: ReadonlySet<string> = new Set([
  'glass',
  'tinted_glass',
  'glass_pane',
  'iron_bars',
  'azalea',
  'flowering_azalea',
  'mangrove_roots',
  'lantern',
  'soul_lantern',
  'chain',
  'cobweb',
  'web',
  'bamboo',
  'campfire',
  'soul_campfire',
  'farmland',
  'dirt_path',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'composter',
  'cauldron',
  'water_cauldron',
  'lava_cauldron',
  'powder_snow_cauldron',
  'enchanting_table',
  'chest',
  'trapped_chest',
  'ender_chest',
  'stonecutter',
  'grindstone',
  'bell',
  'lectern',
  'daylight_detector',
  'hopper',
  'ice',
  'moss_carpet',
  'pale_moss_carpet',
  'iron_door',
  'iron_trapdoor',
  'torch',
  'wall_torch',
  'soul_torch',
  'soul_wall_torch',
  'redstone_torch',
  'redstone_wall_torch',
  'scaffolding',
]);

function unwrapBlockObject(input: unknown): Record<string, unknown> | null {
  if (input === null || input === undefined || typeof input !== 'object') return null;
  const obj = input as Record<string, unknown>;
  const innerRaw = obj['raw'];
  if (innerRaw !== null && innerRaw !== undefined && typeof innerRaw === 'object') {
    return innerRaw as Record<string, unknown>;
  }
  return obj;
}

function readBlockNameGeneric(input: unknown): string {
  if (typeof input === 'string') return normalizeMcBlockName(input);
  if (input === null || input === undefined || typeof input !== 'object') return '';
  const obj = input as Record<string, unknown>;
  const nameRaw = obj['name'];
  if (typeof nameRaw === 'string') return normalizeMcBlockName(nameRaw);
  const inner = unwrapBlockObject(obj);
  if (inner !== null && typeof inner['name'] === 'string') {
    return normalizeMcBlockName(inner['name']);
  }
  return '';
}

export function parseBoolBlockProp(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true' || raw === 1 || raw === '1') return true;
  if (raw === 'false' || raw === 0 || raw === '0') return false;
  return null;
}

export function parseIntBlockProp(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.floor(raw);
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed !== '' && /^-?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return Math.floor(n);
    }
  }
  return null;
}

/**
 * 安全读取方块的 BlockState 属性对象（兼容 `getProperties()`、`properties` 与 `_properties`）。
 */
export function readRawBlockProps(block: unknown): Record<string, unknown> | null {
  const target = unwrapBlockObject(block);
  if (target === null) return null;
  const getProps = target['getProperties'];
  if (typeof getProps === 'function') {
    try {
      const res = (getProps as () => unknown).call(target);
      if (res !== null && res !== undefined && typeof res === 'object') {
        return res as Record<string, unknown>;
      }
    } catch {
      /* ignore property read failure */
    }
  }
  const directProps = target['properties'];
  if (directProps !== null && directProps !== undefined && typeof directProps === 'object') {
    return directProps as Record<string, unknown>;
  }
  const hiddenProps = target['_properties'];
  if (hiddenProps !== null && hiddenProps !== undefined && typeof hiddenProps === 'object') {
    return hiddenProps as Record<string, unknown>;
  }
  return null;
}

/** 判定方块名是否为具有 `axis`（`x|y|z`）的原木/菌柄/柱体类方块。 */
export function isAxisBlockName(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  if (n === '') return false;
  if (AXIS_EXACT_NAMES.has(n)) return true;
  return (
    n.endsWith('_log') ||
    n.endsWith('_wood') ||
    n.endsWith('_stem') ||
    n.endsWith('_hyphae') ||
    n.endsWith('_pillar') ||
    n.endsWith('_froglight')
  );
}

/** 判定方块名在 MC 1.21.1 中的朝向决定类别。 */
export function classifyBlockOrientation(rawName: string | null | undefined): BlockOrientationClass {
  const n = normalizeMcBlockName(rawName);
  if (n === '') return 'none';
  if (n === 'hopper') return 'hopper_into_ref';
  if (isAxisBlockName(n)) return 'axis';
  if (ATTACH_FACE_EXACT.has(n) || n.endsWith('_shulker_box') || n.endsWith('_wall_sign')) {
    return 'attach_face';
  }
  if (FACE_ATTACHED_EXACT.has(n) || n.endsWith('_button')) return 'face_attached';
  if (SIX_WAY_LOOK_EXACT.has(n)) {
    return 'six_way_look';
  }
  if (ROTATED_90_EXACT.has(n)) return 'rotated_90';
  if (
    AWAY_FROM_PLAYER_EXACT.has(n) ||
    n === 'bed' ||
    n.endsWith('_bed') ||
    n.endsWith('_stairs') ||
    n.endsWith('_door') ||
    n === 'door' ||
    n.endsWith('_fence_gate') ||
    n === 'fence_gate'
  ) {
    return 'away_from_player';
  }
  if (
    FRONT_TOWARD_PLAYER_EXACT.has(n) ||
    n.endsWith('_trapdoor') ||
    n === 'trapdoor' ||
    n === 'trap_door' ||
    n.endsWith('_glazed_terracotta')
  ) {
    return 'front_toward_player';
  }
  return 'none';
}

/** 判定方块的 `half` 校验语义（严格禁止用 `top|bottom` 比对门类 `upper|lower`）。 */
export function classifyHalfCompareMode(rawName: string | null | undefined): HalfCompareMode {
  const n = normalizeMcBlockName(rawName);
  if (n === '') return 'none';
  if (n.endsWith('_trapdoor') || n === 'trapdoor' || n === 'trap_door' || n.endsWith('_stairs')) {
    return 'stairs_trapdoor_half';
  }
  if (n === 'door' || n.endsWith('_door')) {
    return 'door_ignore_half';
  }
  if (n === 'slab' || n.endsWith('_slab')) {
    return 'slab_type';
  }
  if (n === 'lantern' || n === 'soul_lantern') {
    return 'lantern_hanging';
  }
  return 'none';
}

/** 读取方块是否含水（`waterlogged === true`）。 */
export function isBlockWaterlogged(block: unknown): boolean {
  const props = readRawBlockProps(block);
  if (props !== null && parseBoolBlockProp(props['waterlogged']) === true) {
    return true;
  }
  const target = unwrapBlockObject(block);
  return target !== null && parseBoolBlockProp(target['waterlogged']) === true;
}

/** 是否可攀爬方块（梯子、藤蔓、脚手架与洞穴藤蔓）。 */
export function isClimbableBlockName(rawName: string | null | undefined): boolean {
  return CLIMBABLE_EXACT.has(normalizeMcBlockName(rawName));
}

/** 是否需要按住潜行（`sneak`）抓稳防滑落的可攀爬方块（严格排除脚手架——脚手架按潜行会下沉）。 */
export function isSneakHoldClimbableBlockName(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  return n !== 'scaffolding' && CLIMBABLE_EXACT.has(n);
}

/** 是否为 1.5 格高、正常步行不可直接迈上的栅栏/石墙。 */
export function isFenceOrWallTallName(rawName: string | null | undefined): boolean {
  const n = normalizeMcBlockName(rawName);
  return n === 'fence' || n === 'wall' || n.endsWith('_fence') || n.endsWith('_wall');
}

/** 是否为可踏入或踏上即受伤/受困的危险方块（熄灭营火自动放行）。 */
export function isWalkHazardBlock(
  blockOrName: unknown,
  explicitProps?: Readonly<Record<string, unknown>> | null,
): boolean {
  const n = readBlockNameGeneric(blockOrName);
  if (n === '') return false;
  if (WALK_HAZARD_EXACT.has(n)) return true;
  if (n === 'campfire' || n === 'soul_campfire') {
    const props = explicitProps ?? readRawBlockProps(blockOrName);
    const lit = props ? parseBoolBlockProp(props['lit']) : null;
    return lit !== false;
  }
  return false;
}

/** 是否受重力下落/头顶有塌方风险的方块。 */
export function isFallingBlockName(rawName: string | null | undefined): boolean {
  return FALLING_BLOCK_EXACT.has(normalizeMcBlockName(rawName));
}

/** 是否非整格高度（站于其上时 `Math.floor(pos.y)` 落在自身而非下层）。 */
export function isSubBlockHeightName(
  rawName: string | null | undefined,
  explicitProps?: Readonly<Record<string, unknown>> | null,
): boolean {
  const n = normalizeMcBlockName(rawName);
  if (n === '') return false;
  if (SUB_BLOCK_HEIGHT_EXACT.has(n)) return true;
  if (n.endsWith('_carpet') || n === 'bed' || n.endsWith('_bed')) return true;
  if (n === 'slab' || n.endsWith('_slab')) {
    const t = explicitProps?.['type'];
    return t !== 'double';
  }
  if (n === 'snow') {
    const layers = parseIntBlockProp(explicitProps?.['layers']);
    return layers === null || layers < 8;
  }
  return false;
}

/**
 * 统一视觉遮挡判别（兼容 `RawBlockSample` 与 `McBlockView`）：
 *   - 放行玻璃、栅栏、石墙、楼梯、非 `double` 半砖、活板门、床、箱子、灯笼、铁链、耕地、草径、爬行块、开放木门；
 *   - 准确阻断满格不透明墙体、`type === 'double'` 双半砖、`snow(layers=8)` 及关闭的实心木门。
 */
export function isOpaqueVisualOccluder(block: unknown): boolean {
  if (block === null || block === undefined || typeof block !== 'object') return false;
  const n = readBlockNameGeneric(block);
  if (
    n === '' ||
    n === 'air' ||
    n === 'cave_air' ||
    n === 'void_air' ||
    n === 'water' ||
    n === 'flowing_water' ||
    n === 'lava' ||
    n === 'flowing_lava' ||
    n === 'bubble_column'
  ) {
    return false;
  }
  const obj = block as Record<string, unknown>;
  const raw = unwrapBlockObject(obj);
  const bb =
    typeof obj['boundingBox'] === 'string'
      ? obj['boundingBox']
      : raw !== null && typeof raw['boundingBox'] === 'string'
        ? raw['boundingBox']
        : null;
  if (bb === 'empty') return false;

  if (
    NON_OPAQUE_EXACT.has(n) ||
    n.endsWith('_leaves') ||
    n.endsWith('_glass') ||
    n.endsWith('_stained_glass') ||
    n.endsWith('_glass_pane') ||
    n.endsWith('_fence') ||
    n.endsWith('_fence_gate') ||
    n.endsWith('_wall') ||
    n.endsWith('_sign') ||
    n.endsWith('_wall_sign') ||
    n.endsWith('_hanging_sign') ||
    n.endsWith('_carpet') ||
    n.endsWith('_stairs') ||
    n.endsWith('_trapdoor') ||
    n === 'trapdoor' ||
    n === 'trap_door' ||
    n.endsWith('_bed') ||
    n === 'bed' ||
    CLIMBABLE_EXACT.has(n)
  ) {
    return false;
  }

  const props = readRawBlockProps(block);
  if (n === 'slab' || n.endsWith('_slab')) {
    return props?.['type'] === 'double';
  }
  if (n === 'snow') {
    return parseIntBlockProp(props?.['layers']) === 8;
  }
  if (n === 'door' || n.endsWith('_door')) {
    const isOpen = parseBoolBlockProp(props?.['open'] ?? raw?.['open']) === true;
    if (isOpen) return false;
    return SOLID_UNWINDOWED_DOORS.has(n);
  }
  return bb === null || bb === 'block';
}

/**
 * 建筑/正门视线专用遮挡判定：在 `isOpaqueVisualOccluder` 基础上，
 * 把楼梯屋顶（`*_stairs`）、半砖（`*_slab`）与关闭的木门均视为实墙遮挡，
 * 防止斜视屋顶背坡或关闭木门透视房屋背面结构与后门（玻璃/栅栏/铁栏/开门仍透视）。
 */
export function isBuildingLosOccluder(block: unknown): boolean {
  if (isOpaqueVisualOccluder(block)) return true;
  if (block === null || block === undefined || typeof block !== 'object') return false;
  const n = readBlockNameGeneric(block);
  if (n.endsWith('_stairs') || n === 'slab' || n.endsWith('_slab')) {
    return true;
  }
  if (n === 'door' || n.endsWith('_door')) {
    const obj = block as Record<string, unknown>;
    const raw = unwrapBlockObject(obj);
    const props = readRawBlockProps(block);
    const isOpen = parseBoolBlockProp(props?.['open'] ?? raw?.['open']) === true;
    return !isOpen;
  }
  return false;
}

const MAX_SIGN_JSON_DEPTH = 8;
const MAX_SIGN_READ_CHARS = 200;

function sanitizeSignLineText(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/§[0-9a-fk-orx]/gi, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\x00-\x1f\x7f\u0080-\u009f\u00a7\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[\u{E0000}-\u{E007F}]/gu, '')
    .replace(/[「\[]/g, '(')
    .replace(/[」\]]/g, ')')
    .replace(/\s+/g, ' ')
    .trim();
}

function flattenSignComponentText(rawObj: Record<string, unknown>, depth = 0): string {
  if (depth > MAX_SIGN_JSON_DEPTH) return '';
  let out = typeof rawObj['text'] === 'string' ? rawObj['text'] : '';
  if (Array.isArray(rawObj['extra'])) {
    for (const part of rawObj['extra']) {
      if (typeof part === 'string') {
        out += part;
      } else if (part !== null && part !== undefined && typeof part === 'object' && !Array.isArray(part)) {
        out += flattenSignComponentText(part as Record<string, unknown>, depth + 1);
      }
    }
  }
  return out;
}

function extractSignTextLinesFromRaw(rawVal: unknown, depth = 0): string[] {
  if (depth > MAX_SIGN_JSON_DEPTH) return [];
  const lines: string[] = [];
  const pushClean = (s: string): void => {
    const cleaned = sanitizeSignLineText(s);
    if (cleaned !== '') lines.push(cleaned);
  };
  if (typeof rawVal === 'string') {
    for (const part of rawVal.split(/\r?\n/)) {
      const trimmed = part.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (
            parsed !== null &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed) &&
            (typeof parsed['text'] === 'string' || Array.isArray(parsed['extra']))
          ) {
            pushClean(flattenSignComponentText(parsed, depth + 1));
            continue;
          }
        } catch {
          /* fallback to raw line */
        }
      }
      pushClean(trimmed);
    }
    return lines;
  }
  if (Array.isArray(rawVal)) {
    for (const item of rawVal) {
      lines.push(...extractSignTextLinesFromRaw(item, depth + 1));
    }
    return lines;
  }
  if (rawVal !== null && rawVal !== undefined && typeof rawVal === 'object') {
    const obj = rawVal as Record<string, unknown>;
    if (typeof obj['text'] === 'string' || Array.isArray(obj['extra'])) {
      pushClean(flattenSignComponentText(obj, depth + 1));
    }
    if (Array.isArray(obj['messages'])) {
      lines.push(...extractSignTextLinesFromRaw(obj['messages'], depth + 1));
    }
  }
  return lines;
}

/** 读取告示牌（正/背面或旧版）文本摘要，空告示牌返回 `null`。 */
export function readSignBlockText(block: unknown): string | null {
  const raw = unwrapBlockObject(block);
  if (raw === null) return null;
  const n = readBlockNameGeneric(raw);
  if (
    n !== '' &&
    n !== 'sign' &&
    n !== 'wall_sign' &&
    !n.endsWith('_sign') &&
    !n.endsWith('_hanging_sign') &&
    !n.endsWith('_wall_sign')
  ) {
    return null;
  }
  const parts: string[] = [];
  const getSignText = raw['getSignText'];
  if (typeof getSignText === 'function') {
    try {
      const res = (getSignText as () => unknown).call(raw);
      parts.push(...extractSignTextLinesFromRaw(res));
    } catch {
      /* ignore */
    }
  }
  if (parts.length === 0 && raw['signText'] !== undefined) {
    parts.push(...extractSignTextLinesFromRaw(raw['signText']));
  }
  if (parts.length === 0 && raw['entity'] !== null && raw['entity'] !== undefined && typeof raw['entity'] === 'object') {
    const ent = raw['entity'] as Record<string, unknown>;
    if (ent['front_text'] !== undefined) parts.push(...extractSignTextLinesFromRaw(ent['front_text']));
    if (ent['back_text'] !== undefined) parts.push(...extractSignTextLinesFromRaw(ent['back_text']));
    for (const k of ['Text1', 'Text2', 'Text3', 'Text4']) {
      if (ent[k] !== undefined) parts.push(...extractSignTextLinesFromRaw(ent[k]));
    }
  }
  if (parts.length === 0) return null;
  const joined = parts.join(' / ');
  const cps = [...joined];
  if (cps.length <= MAX_SIGN_READ_CHARS) return joined;
  return `${cps.slice(0, MAX_SIGN_READ_CHARS).join('')}…`;
}

/** 识别岩浆方块源头 vs 流动/下落态（兼容 `RawBlockSample` 与 `McBlockView`）。 */
export function extractLavaLevelKind(block: unknown): 'source' | 'flowing' | 'falling' | 'unknown' | null {
  const n = readBlockNameGeneric(block);
  if (n !== 'lava' && n !== 'flowing_lava') return null;
  const raw = unwrapBlockObject(block);
  const props = readRawBlockProps(block);
  const level = parseIntBlockProp(props?.['level'] ?? raw?.['metadata']);
  if (level === null) {
    return n === 'lava' ? 'source' : 'unknown';
  }
  if (level >= 8) return 'falling';
  if (level === 0) return 'source';
  return 'flowing';
}
