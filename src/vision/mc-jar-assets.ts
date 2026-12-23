/**
 * Pure-Node ZIP Central Directory reader for Minecraft 1.21.1 client JAR assets
 * (`assets/minecraft/textures/block/*.png` & `entity/*.png`) plus block-visual
 * mapping and optional unencrypted YSM Bedrock `.geo.json` + `.png` loader.
 *
 * Encrypted `.ysm` (`YSGP`) files are strictly NOT decrypted; they are cleanly
 * skipped for geometry while their model IDs remain available for entity tags.
 */

import { existsSync } from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// Minimal Pure-JS ZIP Reader (reads Central Directory directly from JAR)
// ---------------------------------------------------------------------------

interface ZipEntryRecord {
  readonly name: string;
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

export class JarZipReader {
  readonly #jarPath: string;
  readonly #entries = new Map<string, ZipEntryRecord>();
  #indexed = false;

  constructor(jarPath: string) {
    this.#jarPath = jarPath;
  }

  get jarPath(): string {
    return this.#jarPath;
  }

  async ensureIndexed(): Promise<number> {
    if (this.#indexed) return this.#entries.size;
    const fh = await open(this.#jarPath, 'r');
    try {
      const stat = await fh.stat();
      const tailLen = Math.min(stat.size, 65_557);
      const tail = Buffer.allocUnsafe(tailLen);
      await fh.read(tail, 0, tailLen, stat.size - tailLen);

      let eocdPos = -1;
      for (let i = tailLen - 22; i >= 0; i -= 1) {
        if (tail.readUInt32LE(i) === EOCD_SIG) {
          eocdPos = i;
          break;
        }
      }
      if (eocdPos < 0) {
        throw new Error(`Invalid JAR/ZIP (EOCD not found): ${this.#jarPath}`);
      }

      const cdSize = tail.readUInt32LE(eocdPos + 12);
      const cdOffset = tail.readUInt32LE(eocdPos + 16);
      const cdBuf = Buffer.allocUnsafe(cdSize);
      await fh.read(cdBuf, 0, cdSize, cdOffset);

      let pos = 0;
      while (pos + 46 <= cdBuf.length) {
        if (cdBuf.readUInt32LE(pos) !== CD_SIG) break;
        const compressionMethod = cdBuf.readUInt16LE(pos + 10);
        const compressedSize = cdBuf.readUInt32LE(pos + 20);
        const uncompressedSize = cdBuf.readUInt32LE(pos + 24);
        const nameLen = cdBuf.readUInt16LE(pos + 28);
        const extraLen = cdBuf.readUInt16LE(pos + 30);
        const commentLen = cdBuf.readUInt16LE(pos + 32);
        const localHeaderOffset = cdBuf.readUInt32LE(pos + 42);
        const name = cdBuf.toString('utf8', pos + 46, pos + 46 + nameLen);
        this.#entries.set(name, {
          name,
          compressionMethod,
          compressedSize,
          uncompressedSize,
          localHeaderOffset,
        });
        pos += 46 + nameLen + extraLen + commentLen;
      }

      this.#indexed = true;
      return this.#entries.size;
    } finally {
      await fh.close();
    }
  }

  has(entryName: string): boolean {
    return this.#entries.has(entryName);
  }

  listPrefix(prefix: string): string[] {
    const out: string[] = [];
    for (const key of this.#entries.keys()) {
      if (key.startsWith(prefix)) out.push(key);
    }
    return out;
  }

  async readEntry(entryName: string): Promise<Buffer | null> {
    await this.ensureIndexed();
    const rec = this.#entries.get(entryName);
    if (rec === undefined) return null;

    const fh = await open(this.#jarPath, 'r');
    try {
      const lfh = Buffer.allocUnsafe(30);
      await fh.read(lfh, 0, 30, rec.localHeaderOffset);
      if (lfh.readUInt32LE(0) !== LFH_SIG) return null;
      const nameLen = lfh.readUInt16LE(26);
      const extraLen = lfh.readUInt16LE(28);
      const dataStart = rec.localHeaderOffset + 30 + nameLen + extraLen;
      const compressed = Buffer.allocUnsafe(rec.compressedSize);
      await fh.read(compressed, 0, rec.compressedSize, dataStart);

      if (rec.compressionMethod === 0) return compressed;
      if (rec.compressionMethod === 8) return inflateRawSync(compressed);
      return null;
    } finally {
      await fh.close();
    }
  }
}

// ---------------------------------------------------------------------------
// MC 1.21.1 Block Visual Descriptors & Texture Resolver
// ---------------------------------------------------------------------------

export type BlockGeometryKind = 'cube' | 'slab' | 'cross' | 'torch' | 'water' | 'fence' | 'pane' | 'carpet';

export interface BlockVisualSpec {
  readonly topTex: string;
  readonly sideTex: string;
  readonly bottomTex: string;
  /** Fallback RGB color [0..255] used both for software renderer & missing textures. */
  readonly color: readonly [number, number, number];
  /** Optional biome/leaf tint multiplier [0..255] applied to top/all faces. */
  readonly topTint?: readonly [number, number, number];
  readonly sideTint?: readonly [number, number, number];
  readonly translucent: boolean;
  readonly alpha: number;
  readonly kind: BlockGeometryKind;
  readonly emissive: boolean;
}

const GRASS_TINT: readonly [number, number, number] = [124, 189, 107];
const FOLIAGE_TINT: readonly [number, number, number] = [104, 168, 78];
const BIRCH_LEAF_TINT: readonly [number, number, number] = [128, 167, 85];
const SPRUCE_LEAF_TINT: readonly [number, number, number] = [97, 153, 97];
const WATER_TINT: readonly [number, number, number] = [63, 118, 228];

const EXPLICIT_BLOCK_SPECS: Readonly<Record<string, Partial<BlockVisualSpec>>> = {
  grass_block: {
    topTex: 'grass_block_top',
    sideTex: 'grass_block_side',
    bottomTex: 'dirt',
    color: [106, 168, 79],
    topTint: GRASS_TINT,
  },
  dirt: { topTex: 'dirt', sideTex: 'dirt', bottomTex: 'dirt', color: [134, 96, 67] },
  coarse_dirt: { color: [119, 85, 59] },
  podzol: { topTex: 'podzol_top', sideTex: 'podzol_side', bottomTex: 'dirt', color: [122, 87, 57] },
  dirt_path: { topTex: 'dirt_path_top', sideTex: 'dirt_path_side', bottomTex: 'dirt', color: [148, 121, 65] },
  farmland: { topTex: 'farmland', sideTex: 'dirt', bottomTex: 'dirt', color: [110, 74, 48] },
  stone: { color: [125, 125, 125] },
  cobblestone: { color: [122, 122, 122] },
  mossy_cobblestone: { color: [104, 121, 98] },
  deepslate: { topTex: 'deepslate_top', sideTex: 'deepslate', bottomTex: 'deepslate_top', color: [80, 80, 84] },
  granite: { color: [149, 103, 85] },
  diorite: { color: [188, 188, 188] },
  andesite: { color: [136, 136, 136] },
  sand: { color: [219, 207, 163] },
  red_sand: { color: [190, 102, 33] },
  sandstone: { topTex: 'sandstone_top', sideTex: 'sandstone', bottomTex: 'sandstone_bottom', color: [216, 203, 155] },
  gravel: { color: [131, 127, 126] },
  clay: { color: [160, 166, 179] },
  bedrock: { color: [84, 84, 84] },
  water: {
    topTex: 'water_still',
    sideTex: 'water_still',
    bottomTex: 'water_still',
    color: [63, 118, 228],
    topTint: WATER_TINT,
    sideTint: WATER_TINT,
    translucent: true,
    alpha: 0.68,
    kind: 'water',
  },
  lava: {
    topTex: 'lava_still',
    sideTex: 'lava_still',
    bottomTex: 'lava_still',
    color: [232, 102, 24],
    emissive: true,
  },
  snow: { topTex: 'snow', sideTex: 'snow', bottomTex: 'snow', color: [244, 250, 252], kind: 'carpet' },
  snow_block: { topTex: 'snow', sideTex: 'snow', bottomTex: 'snow', color: [244, 250, 252] },
  ice: { color: [145, 184, 255], translucent: true, alpha: 0.72 },
  packed_ice: { color: [141, 180, 250] },
  glass: { color: [212, 236, 245], translucent: true, alpha: 0.35 },
  crafting_table: {
    topTex: 'crafting_table_top',
    sideTex: 'crafting_table_side',
    bottomTex: 'oak_planks',
    color: [142, 98, 56],
  },
  furnace: {
    topTex: 'furnace_top',
    sideTex: 'furnace_front',
    bottomTex: 'furnace_top',
    color: [110, 110, 110],
  },
  chest: {
    topTex: 'oak_planks',
    sideTex: 'oak_planks',
    bottomTex: 'oak_planks',
    color: [164, 114, 40],
  },
  torch: { topTex: 'torch', sideTex: 'torch', bottomTex: 'torch', color: [255, 208, 72], kind: 'torch', emissive: true },
  wall_torch: { topTex: 'torch', sideTex: 'torch', bottomTex: 'torch', color: [255, 208, 72], kind: 'torch', emissive: true },
  lantern: { topTex: 'lantern', sideTex: 'lantern', bottomTex: 'lantern', color: [255, 195, 77], kind: 'torch', emissive: true },
  glowstone: { color: [224, 184, 102], emissive: true },
  sea_lantern: { color: [172, 212, 206], emissive: true },
  campfire: { topTex: 'campfire_log_lit', sideTex: 'campfire_log', bottomTex: 'oak_log', color: [230, 126, 34], emissive: true },
  hay_block: { topTex: 'hay_block_top', sideTex: 'hay_block_side', bottomTex: 'hay_block_top', color: [186, 148, 36] },
  pumpkin: { topTex: 'pumpkin_top', sideTex: 'pumpkin_side', bottomTex: 'pumpkin_top', color: [212, 120, 24] },
  melon: { topTex: 'melon_top', sideTex: 'melon_side', bottomTex: 'melon_top', color: [118, 168, 42] },
  cactus: { topTex: 'cactus_top', sideTex: 'cactus_side', bottomTex: 'cactus_bottom', color: [84, 134, 48] },
  sugar_cane: { topTex: 'sugar_cane', sideTex: 'sugar_cane', bottomTex: 'sugar_cane', color: [148, 198, 92], kind: 'cross', translucent: true },
  short_grass: { topTex: 'short_grass', sideTex: 'short_grass', bottomTex: 'short_grass', color: [108, 168, 72], topTint: GRASS_TINT, sideTint: GRASS_TINT, kind: 'cross', translucent: true },
  tall_grass: { topTex: 'tall_grass_top', sideTex: 'tall_grass_bottom', bottomTex: 'tall_grass_bottom', color: [108, 168, 72], topTint: GRASS_TINT, sideTint: GRASS_TINT, kind: 'cross', translucent: true },
  fern: { color: [98, 152, 66], topTint: GRASS_TINT, sideTint: GRASS_TINT, kind: 'cross', translucent: true },
  dandelion: { color: [248, 224, 52], kind: 'cross', translucent: true },
  poppy: { color: [224, 48, 48], kind: 'cross', translucent: true },
  cornflower: { color: [72, 114, 224], kind: 'cross', translucent: true },
  oxeye_daisy: { color: [232, 232, 224], kind: 'cross', translucent: true },
  azure_bluet: { color: [216, 228, 236], kind: 'cross', translucent: true },
  allium: { color: [194, 116, 228], kind: 'cross', translucent: true },
  lilac: { topTex: 'lilac_top', sideTex: 'lilac_top', bottomTex: 'lilac_bottom', color: [204, 146, 212], kind: 'cross', translucent: true },
  rose_bush: { topTex: 'rose_bush_top', sideTex: 'rose_bush_top', bottomTex: 'rose_bush_bottom', color: [206, 48, 56], kind: 'cross', translucent: true },
  peony: { topTex: 'peony_top', sideTex: 'peony_top', bottomTex: 'peony_bottom', color: [232, 168, 206], kind: 'cross', translucent: true },
  sunflower: { topTex: 'sunflower_front', sideTex: 'sunflower_front', bottomTex: 'sunflower_bottom', color: [248, 206, 40], kind: 'cross', translucent: true },
  wheat: { topTex: 'wheat_stage7', sideTex: 'wheat_stage7', bottomTex: 'wheat_stage7', color: [212, 178, 68], kind: 'cross', translucent: true },
  oak_log: { topTex: 'oak_log_top', sideTex: 'oak_log', bottomTex: 'oak_log_top', color: [109, 85, 50] },
  birch_log: { topTex: 'birch_log_top', sideTex: 'birch_log', bottomTex: 'birch_log_top', color: [216, 213, 202] },
  spruce_log: { topTex: 'spruce_log_top', sideTex: 'spruce_log', bottomTex: 'spruce_log_top', color: [62, 42, 24] },
  dark_oak_log: { topTex: 'dark_oak_log_top', sideTex: 'dark_oak_log', bottomTex: 'dark_oak_log_top', color: [60, 46, 26] },
  jungle_log: { topTex: 'jungle_log_top', sideTex: 'jungle_log', bottomTex: 'jungle_log_top', color: [88, 69, 32] },
  acacia_log: { topTex: 'acacia_log_top', sideTex: 'acacia_log', bottomTex: 'acacia_log_top', color: [104, 97, 88] },
  cherry_log: { topTex: 'cherry_log_top', sideTex: 'cherry_log', bottomTex: 'cherry_log_top', color: [64, 38, 48] },
  mangrove_log: { topTex: 'mangrove_log_top', sideTex: 'mangrove_log', bottomTex: 'mangrove_log_top', color: [84, 67, 42] },
  oak_leaves: { color: [88, 146, 62], topTint: FOLIAGE_TINT, sideTint: FOLIAGE_TINT },
  birch_leaves: { color: [112, 152, 74], topTint: BIRCH_LEAF_TINT, sideTint: BIRCH_LEAF_TINT },
  spruce_leaves: { color: [76, 126, 76], topTint: SPRUCE_LEAF_TINT, sideTint: SPRUCE_LEAF_TINT },
  dark_oak_leaves: { color: [76, 128, 52], topTint: FOLIAGE_TINT, sideTint: FOLIAGE_TINT },
  jungle_leaves: { color: [82, 154, 48], topTint: FOLIAGE_TINT, sideTint: FOLIAGE_TINT },
  acacia_leaves: { color: [108, 146, 62], topTint: FOLIAGE_TINT, sideTint: FOLIAGE_TINT },
  cherry_leaves: { color: [242, 178, 206] },
  oak_planks: { color: [162, 130, 78] },
  birch_planks: { color: [192, 175, 121] },
  spruce_planks: { color: [114, 84, 48] },
  dark_oak_planks: { color: [66, 43, 20] },
  cherry_planks: { color: [226, 178, 172] },
  bricks: { color: [150, 97, 83] },
  stone_bricks: { color: [122, 121, 122] },
  obsidian: { color: [24, 18, 36] },
  netherrack: { color: [104, 44, 44] },
  coal_ore: { color: [98, 98, 98] },
  iron_ore: { color: [136, 128, 120] },
  copper_ore: { color: [124, 124, 114] },
  gold_ore: { color: [148, 138, 108] },
  diamond_ore: { color: [112, 146, 148] },
  redstone_ore: { color: [138, 108, 108] },
  emerald_ore: { color: [106, 144, 114] },
  lapis_ore: { color: [102, 114, 148] },
  bee_nest: { topTex: 'bee_nest_top', sideTex: 'bee_nest_side', bottomTex: 'bee_nest_top', color: [212, 168, 72] },
  beehive: { topTex: 'beehive_end', sideTex: 'beehive_side', bottomTex: 'beehive_end', color: [184, 146, 86] },
  bookshelf: { topTex: 'oak_planks', sideTex: 'bookshelf', bottomTex: 'oak_planks', color: [138, 102, 64] },
};

const DYE_COLORS: Readonly<Record<string, readonly [number, number, number]>> = {
  white: [234, 236, 237],
  orange: [240, 118, 19],
  magenta: [189, 68, 179],
  light_blue: [58, 175, 217],
  yellow: [248, 198, 39],
  lime: [112, 185, 25],
  pink: [237, 141, 172],
  gray: [62, 68, 71],
  light_gray: [142, 142, 134],
  cyan: [21, 137, 145],
  purple: [121, 42, 172],
  blue: [53, 57, 157],
  brown: [114, 71, 40],
  green: [84, 109, 27],
  red: [161, 39, 34],
  black: [20, 21, 25],
};

function inferDyeColor(name: string): readonly [number, number, number] | null {
  for (const [prefix, rgb] of Object.entries(DYE_COLORS)) {
    if (name.startsWith(`${prefix}_`)) return rgb;
  }
  return null;
}

function hashColor(name: string): readonly [number, number, number] {
  let h = 2166136261;
  for (let i = 0; i < name.length; i += 1) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return [80 + (h & 0x7f), 80 + ((h >>> 8) & 0x7f), 80 + ((h >>> 16) & 0x7f)];
}

export function resolveBlockVisualSpec(rawName: string): BlockVisualSpec {
  const name = rawName.replace(/^minecraft:/, '').toLowerCase();
  const explicit = EXPLICIT_BLOCK_SPECS[name];

  let kind: BlockGeometryKind = explicit?.kind ?? 'cube';
  let translucent = explicit?.translucent ?? false;
  let alpha = explicit?.alpha ?? 1.0;
  let emissive = explicit?.emissive ?? false;
  let color: readonly [number, number, number] = explicit?.color ?? inferDyeColor(name) ?? hashColor(name);

  if (explicit === undefined) {
    if (name.endsWith('_slab')) {
      kind = 'slab';
    } else if (name.endsWith('_carpet') || name.endsWith('_pressure_plate')) {
      kind = 'carpet';
    } else if (name.endsWith('_fence') || name.endsWith('_wall')) {
      kind = 'fence';
    } else if (name.endsWith('_pane') || name === 'iron_bars') {
      kind = 'pane';
      translucent = name.includes('glass');
      alpha = translucent ? 0.4 : 1.0;
    } else if (name.includes('stained_glass')) {
      translucent = true;
      alpha = 0.42;
    } else if (
      name.endsWith('_sapling') ||
      name.endsWith('_tulip') ||
      name.endsWith('_mushroom') ||
      name.includes('flower') ||
      name.includes('orchid') ||
      name.includes('blossom') ||
      name.includes('vine')
    ) {
      kind = 'cross';
      translucent = true;
    } else if (name.includes('torch') || name.includes('lantern')) {
      kind = 'torch';
      emissive = true;
    } else if (name.endsWith('_bed')) {
      kind = 'slab';
    }
  }

  let baseTex = name;
  if (name.endsWith('_slab')) {
    const stem = name.slice(0, -'_slab'.length);
    baseTex = stem.endsWith('oak') || stem.endsWith('birch') || stem.endsWith('spruce') || stem.endsWith('cherry') || stem.endsWith('jungle') || stem.endsWith('acacia') || stem.endsWith('mangrove') || stem.endsWith('bamboo') || stem.endsWith('crimson') || stem.endsWith('warped')
      ? `${stem}_planks`
      : stem === 'stone_brick' || stem === 'mossy_stone_brick' || stem === 'deepslate_brick' || stem === 'deepslate_tile' || stem === 'mud_brick' || stem === 'brick' || stem === 'nether_brick' || stem === 'red_nether_brick' || stem === 'end_stone_brick' || stem === 'polished_blackstone_brick'
        ? `${stem}s`
        : stem;
  } else if (name.endsWith('_stairs')) {
    const stem = name.slice(0, -'_stairs'.length);
    baseTex = stem.endsWith('oak') || stem.endsWith('birch') || stem.endsWith('spruce') || stem.endsWith('cherry') || stem.endsWith('jungle') || stem.endsWith('acacia') || stem.endsWith('mangrove') || stem.endsWith('bamboo') || stem.endsWith('crimson') || stem.endsWith('warped')
      ? `${stem}_planks`
      : stem === 'stone_brick' || stem === 'mossy_stone_brick' || stem === 'deepslate_brick' || stem === 'deepslate_tile' || stem === 'mud_brick' || stem === 'brick' || stem === 'nether_brick' || stem === 'red_nether_brick' || stem === 'end_stone_brick' || stem === 'polished_blackstone_brick'
        ? `${stem}s`
        : stem;
  } else if (name.endsWith('_wall')) {
    const stem = name.slice(0, -'_wall'.length);
    baseTex = stem === 'stone_brick' || stem === 'mossy_stone_brick' || stem === 'deepslate_brick' || stem === 'deepslate_tile' || stem === 'mud_brick' || stem === 'brick' || stem === 'nether_brick' || stem === 'red_nether_brick' || stem === 'end_stone_brick' || stem === 'polished_blackstone_brick'
      ? `${stem}s`
      : stem;
  } else if (name.endsWith('_fence') || name.endsWith('_fence_gate')) {
    const stem = name.replace(/_fence(?:_gate)?$/, '');
    baseTex = `${stem}_planks`;
  } else if (name.endsWith('_bed')) {
    const stem = name.slice(0, -'_bed'.length);
    baseTex = `${stem}_wool`;
  } else if (name.endsWith('_carpet')) {
    const stem = name.slice(0, -'_carpet'.length);
    baseTex = `${stem}_wool`;
  }

  return {
    topTex: explicit?.topTex ?? baseTex,
    sideTex: explicit?.sideTex ?? baseTex,
    bottomTex: explicit?.bottomTex ?? explicit?.topTex ?? baseTex,
    color,
    ...(explicit?.topTint !== undefined ? { topTint: explicit.topTint } : {}),
    ...(explicit?.sideTint !== undefined ? { sideTint: explicit.sideTint } : {}),
    translucent,
    alpha,
    kind,
    emissive,
  };
}

// ---------------------------------------------------------------------------
// Unencrypted YSM Bedrock `.geo.json` + `.png` Pack Descriptor
// ---------------------------------------------------------------------------

export interface BedrockCubeDescriptor {
  readonly origin: readonly [number, number, number];
  readonly size: readonly [number, number, number];
}

export interface UnencryptedYsmModelAsset {
  readonly modelId: string;
  readonly cubes: readonly BedrockCubeDescriptor[];
  readonly texturePngBase64?: string;
}

interface AssetArchiveSource {
  readonly kind: 'zip' | 'dir';
  readonly path: string;
  readonly zip?: JarZipReader;
}

export interface McAssetCatalogOptions {
  readonly clientJarPath?: string;
  readonly resourcePackPaths?: readonly string[];
  readonly modsDir?: string;
  readonly ysmPacksDir?: string;
}

function parseResourcePackNamesFromOptionsTxt(content: string): string[] {
  const match = /^resourcePacks:\[(.*)\]\s*$/m.exec(content);
  if (match === null || match[1] === undefined) return [];
  const raw = match[1].trim();
  if (raw === '') return [];
  const names: string[] = [];
  for (const token of raw.split(',')) {
    const cleaned = token.trim().replace(/^"(.*)"$/, '$1');
    if (cleaned.startsWith('file/')) {
      const name = cleaned.slice('file/'.length).trim();
      if (name !== '' && !name.includes('..') && !name.includes('/') && !name.includes('\\')) {
        names.push(name);
      }
    }
  }
  // Minecraft applies later items in `resourcePacks:[...]` on top of earlier ones -> reverse for lookup priority.
  return names.reverse();
}

export class McAssetCatalog {
  readonly #clientJarPath: string | null;
  readonly #explicitResourcePacks: readonly string[];
  readonly #explicitModsDir: string | null;
  readonly #sources: AssetArchiveSource[] = [];
  readonly #texCache = new Map<string, string | null>();
  readonly #jsonCache = new Map<string, unknown | null>();
  readonly #ysmPacksDir: string | null;
  readonly #ysmAssets = new Map<string, UnencryptedYsmModelAsset | null>();
  #ready = false;

  constructor(options?: McAssetCatalogOptions) {
    this.#clientJarPath =
      typeof options?.clientJarPath === 'string' && options.clientJarPath.trim() !== ''
        ? options.clientJarPath.trim()
        : null;
    this.#explicitResourcePacks = Array.isArray(options?.resourcePackPaths)
      ? options.resourcePackPaths
          .filter((p): p is string => typeof p === 'string' && p.trim() !== '')
          .map((p) => p.trim())
      : [];
    this.#explicitModsDir =
      typeof options?.modsDir === 'string' && options.modsDir.trim() !== ''
        ? options.modsDir.trim()
        : null;
    this.#ysmPacksDir =
      typeof options?.ysmPacksDir === 'string' && options.ysmPacksDir.trim() !== ''
        ? options.ysmPacksDir.trim()
        : null;
  }

  get hasJar(): boolean {
    return this.#clientJarPath !== null;
  }

  async #tryAddSource(targetPath: string): Promise<void> {
    const abs = resolve(targetPath);
    if (this.#sources.some((s) => s.path === abs)) return;
    try {
      const st = await stat(abs);
      if (st.isDirectory()) {
        this.#sources.push({ kind: 'dir', path: abs });
      } else if (st.isFile()) {
        const zip = new JarZipReader(abs);
        await zip.ensureIndexed();
        this.#sources.push({ kind: 'zip', path: abs, zip });
      }
    } catch {
      // Gracefully ignore missing or malformed optional packs / mod JARs.
    }
  }

  async init(): Promise<void> {
    if (this.#ready) return;
    this.#ready = true;

    // 1. Explicit resource packs (highest priority)
    for (const rp of this.#explicitResourcePacks) {
      await this.#tryAddSource(rp);
    }

    // 2. Auto-discover sibling enabled resource packs + mod JARs next to clientJarPath (HMCL/vanilla layout)
    if (this.#clientJarPath !== null) {
      const versionDir = dirname(resolve(this.#clientJarPath));
      const optionsPath = join(versionDir, 'options.txt');
      if (existsSync(optionsPath)) {
        try {
          const optTxt = await readFile(optionsPath, 'utf8');
          const packNames = parseResourcePackNamesFromOptionsTxt(optTxt);
          for (const packName of packNames) {
            const candidate = join(versionDir, 'resourcepacks', packName);
            if (existsSync(candidate)) {
              await this.#tryAddSource(candidate);
            }
          }
        } catch {
          // Ignore unreadable options.txt
        }
      }

      const modsDirs: string[] = [];
      if (this.#explicitModsDir !== null) {
        modsDirs.push(this.#explicitModsDir);
      } else {
        const siblingMods = join(versionDir, 'mods');
        if (existsSync(siblingMods)) modsDirs.push(siblingMods);
      }
      for (const mDir of modsDirs) {
        try {
          const entries = await readdir(mDir, { withFileTypes: true });
          const jarNames = entries
            .filter((e) => e.isFile() && extname(e.name).toLowerCase() === '.jar')
            .map((e) => e.name)
            .sort()
            .slice(0, 64);
          for (const jarName of jarNames) {
            await this.#tryAddSource(join(mDir, jarName));
          }
        } catch {
          // Ignore unreadable mods directory
        }
      }

      // 3. Base Minecraft client JAR
      await this.#tryAddSource(this.#clientJarPath);
    }
  }

  /** Read an asset entry (e.g. `assets/minecraft/models/block/stairs.json`) respecting pack overlay priority. */
  async readAssetEntry(relPath: string): Promise<Buffer | null> {
    await this.init();
    const cleanRel = relPath.replace(/^\/+/, '').replace(/\\/g, '/');
    if (cleanRel === '' || cleanRel.includes('..')) return null;

    for (const src of this.#sources) {
      if (src.kind === 'zip' && src.zip !== undefined) {
        if (!src.zip.has(cleanRel)) continue;
        try {
          const buf = await src.zip.readEntry(cleanRel);
          if (buf !== null && buf.length > 0) return buf;
        } catch {
          // Try next archive source
        }
      } else if (src.kind === 'dir') {
        const diskPath = join(src.path, cleanRel);
        if (!existsSync(diskPath)) continue;
        try {
          const buf = await readFile(diskPath);
          if (buf.length > 0) return buf;
        } catch {
          // Try next archive source
        }
      }
    }
    return null;
  }

  /** Read and cache a JSON asset entry from the resource overlay stack. */
  async readAssetJson<T = Record<string, unknown>>(relPath: string): Promise<T | null> {
    const cleanRel = relPath.replace(/^\/+/, '').replace(/\\/g, '/');
    if (this.#jsonCache.has(cleanRel)) {
      return (this.#jsonCache.get(cleanRel) as T | null) ?? null;
    }
    const buf = await this.readAssetEntry(cleanRel);
    if (buf === null) {
      this.#jsonCache.set(cleanRel, null);
      return null;
    }
    try {
      const parsed = JSON.parse(buf.toString('utf8')) as T;
      this.#jsonCache.set(cleanRel, parsed);
      return parsed;
    } catch {
      this.#jsonCache.set(cleanRel, null);
      return null;
    }
  }

  /**
   * Resolve a block texture key (e.g. `oak_log`, `minecraft:block/grass_block_top`,
   * `block/stone_bricks`, `mymod:block/tile`) to a base64 PNG string,
   * returning `null` if unavailable (renderer falls back to authentic block RGB color).
   */
  async getBlockTextureBase64(texKey: string): Promise<string | null> {
    await this.init();
    if (this.#texCache.has(texKey)) {
      return this.#texCache.get(texKey) ?? null;
    }
    if (this.#sources.length === 0) {
      this.#texCache.set(texKey, null);
      return null;
    }

    let ns = 'minecraft';
    let pathPart = texKey.trim();
    const colonIdx = pathPart.indexOf(':');
    if (colonIdx > 0) {
      ns = pathPart.slice(0, colonIdx);
      pathPart = pathPart.slice(colonIdx + 1);
    }
    pathPart = pathPart.replace(/^\/+/, '').replace(/\.png$/i, '');

    const candidates: string[] = [];
    if (pathPart.includes('/')) {
      candidates.push(`assets/${ns}/textures/${pathPart}.png`);
    } else {
      candidates.push(
        `assets/${ns}/textures/block/${pathPart}.png`,
        `assets/${ns}/textures/block/${pathPart}_top.png`,
        `assets/${ns}/textures/block/${pathPart}_side.png`,
        `assets/${ns}/textures/block/${pathPart}_front.png`,
        `assets/${ns}/textures/block/${pathPart}s.png`,
      );
    }

    for (const candidate of candidates) {
      const buf = await this.readAssetEntry(candidate);
      if (buf !== null && buf.length > 8) {
        const b64 = buf.toString('base64');
        this.#texCache.set(texKey, b64);
        return b64;
      }
    }

    this.#texCache.set(texKey, null);
    return null;
  }

  /**
   * Load an unencrypted Bedrock `.geo.json` + `.png` YSM pack from `ysmPacksDir/<modelId>/`.
   * Encrypted `.ysm` (`YSGP`) archives are intentionally ignored.
   */
  async getUnencryptedYsmModel(modelId: string): Promise<UnencryptedYsmModelAsset | null> {
    if (this.#ysmPacksDir === null) return null;
    const cleanId = modelId.trim();
    if (cleanId === '' || cleanId.includes('..') || cleanId.includes('/') || cleanId.includes('\\')) {
      return null;
    }
    if (this.#ysmAssets.has(cleanId)) {
      return this.#ysmAssets.get(cleanId) ?? null;
    }

    const dir = join(this.#ysmPacksDir, cleanId);
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      const geoFile = entries.find(
        (e) => e.isFile() && (e.name.endsWith('.geo.json') || e.name === 'main.json'),
      );
      if (geoFile === undefined) {
        this.#ysmAssets.set(cleanId, null);
        return null;
      }
      const rawJson = JSON.parse(await readFile(join(dir, geoFile.name), 'utf8')) as Record<
        string,
        unknown
      >;
      const cubes = extractBedrockCubes(rawJson);
      if (cubes.length === 0) {
        this.#ysmAssets.set(cleanId, null);
        return null;
      }
      const pngFile = entries.find((e) => e.isFile() && extname(e.name).toLowerCase() === '.png');
      const texturePngBase64 =
        pngFile !== undefined ? (await readFile(join(dir, pngFile.name))).toString('base64') : undefined;
      const asset: UnencryptedYsmModelAsset = {
        modelId: cleanId,
        cubes,
        ...(texturePngBase64 !== undefined ? { texturePngBase64 } : {}),
      };
      this.#ysmAssets.set(cleanId, asset);
      return asset;
    } catch {
      this.#ysmAssets.set(cleanId, null);
      return null;
    }
  }
}

function extractBedrockCubes(doc: Record<string, unknown>): BedrockCubeDescriptor[] {
  const cubes: BedrockCubeDescriptor[] = [];
  const geoList = doc['minecraft:geometry'];
  const bones: unknown[] = [];
  if (Array.isArray(geoList)) {
    for (const g of geoList) {
      if (g !== null && typeof g === 'object' && Array.isArray((g as Record<string, unknown>)['bones'])) {
        bones.push(...((g as Record<string, unknown>)['bones'] as unknown[]));
      }
    }
  }
  for (const bone of bones) {
    if (bone === null || typeof bone !== 'object') continue;
    const boneCubes = (bone as Record<string, unknown>)['cubes'];
    if (!Array.isArray(boneCubes)) continue;
    for (const c of boneCubes) {
      if (c === null || typeof c !== 'object') continue;
      const obj = c as Record<string, unknown>;
      const origin = obj['origin'];
      const size = obj['size'];
      if (
        Array.isArray(origin) &&
        origin.length === 3 &&
        Array.isArray(size) &&
        size.length === 3 &&
        origin.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
        size.every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)
      ) {
        // Bedrock model coordinates are in 1/16th block units
        cubes.push({
          origin: [origin[0]! / 16, origin[1]! / 16, origin[2]! / 16],
          size: [size[0]! / 16, size[1]! / 16, size[2]! / 16],
        });
        if (cubes.length >= 256) return cubes;
      }
    }
  }
  return cubes;
}
