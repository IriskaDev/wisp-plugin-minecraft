/**
 * 统一世界感知门面（`WorldPerception`）：
 *   - 单一真相源：同时服务 `mc-world-view` 常驻视野、`mc_observe` 工具与沙箱 `api.sense.observe`；
 *   - 坐标缓存防抖：宏观地貌采用位移缓存（位移 < 6 格、同维度同半径直接复用），
 *     保障 `renderWorldView()` 微秒级响应及 `t` 与 `t+1500ms` 字节级时间确定性；
 *   - 沉淀与读取分世界模糊地貌记忆：自动节流将 64×64 区域印象写入现有 `WorldLedger`
 *     （按 `worldFingerprint` / `fp10` 隔离），并在 `mc-world-view` 与 `mc_observe(scope='memory')` 显式标明为历史记忆。
 */

import type { BotLike, McEnvironmentExtras } from '../connection/bot-session.js';
import type { BodyPosition, BodyVitals, ObservedEntity } from '../primitives/types.js';
import type { BlockPos, McBlockView, McBotLike } from '../primitives/world.js';
import {
  enrichObservedEntities,
  formatFarEntitiesViewLine,
  formatPrioritizedEntitiesViewText,
  summarizeFarEntities,
  type EnrichedObservedEntity,
  type FarEntityGroup,
} from './entity-awareness.js';
import {
  LOCAL_GEOMETRY_MAX_RADIUS,
  buildDirectionalFineView,
  buildNearMinimap,
  createCachedBlockReader,
  formatCompassShortCn,
  formatLocalGeometryViewLine,
  formatLocalSurroundingsViewLine,
  formatNearMinimapLines,
  isLavaBlockName,
  resolveDirectionVector,
  safeReadBlockAt,
  sampleLocalGeometry,
  UNTRUSTED_SIGN_TEXT_NOTICE,
  type DirectionalFineViewSnapshot,
  type LocalGeometrySnapshot,
  type RawBlockSample,
} from './local-geometry.js';
import {
  determineMacroMode,
  formatMacroPanoramaCompactLine,
  formatMacroTopographyViewLines,
  sampleMacroTopography,
  type MacroTargetKind,
  type MacroTopographyMode,
  type MacroTopographySnapshot,
} from './macro-topography.js';
import { formatBotForwardSightlineLine } from './player-gaze-raycast.js';
import {
  formatBiomeReadableCn,
  formatProprioceptionViewLine,
  sampleProprioception,
  type ProprioceptionSnapshot,
} from './proprioception.js';
import {
  ShortTermTrail,
  formatShortTermTrailViewLine,
  type ShortTermTrailSnapshot,
} from './short-term-trail.js';
import {
  detectVisibleBuildings,
  formatVisibleBuildingsViewLine,
  type VisibleBuildingsSnapshot,
} from './visible-buildings.js';
import type {
  BaseUtilityRef,
  BaseWorkshopRecord,
  ContainerSnapshotRecord,
  FurnaceSlotSnapshot,
  FurnaceSnapshotRecord,
  RegionMemoryRecord,
  ShelterKind,
  ShelterRecord,
  WorldLedger,
} from './world-ledger.js';

export type ObserveScope = 'local' | 'macro' | 'memory' | 'full';

export interface WorldPerceptionMemoryView {
  readonly source: 'memory';
  readonly shortTermTrail: ShortTermTrailSnapshot;
  readonly fuzzyWorldRegions: readonly {
    readonly rx: number;
    readonly rz: number;
    readonly center: { readonly x: number; readonly z: number };
    readonly distance: number | null;
    readonly directionCn: string | null;
    readonly dominantTerrain: string;
    readonly biome: string | null;
    readonly biomeLabelCn: string | null;
    readonly features: readonly string[];
    readonly samplePoint: BlockPos | null;
    readonly summary: string;
    readonly observedAtMs: number;
  }[];
  readonly shelters: readonly {
    readonly key: string;
    readonly kind: ShelterKind;
    readonly pos: BlockPos;
    readonly distance: number | null;
    readonly directionCn: string | null;
    readonly hasDoor: boolean;
    readonly hasTorch: boolean;
    readonly hasTable: boolean;
    readonly hasFurnace: boolean;
    readonly hasChest: boolean;
    readonly hasBed: boolean;
    readonly summary: string;
    readonly observedAtMs: number;
  }[];
  readonly baseWorkshops: readonly {
    readonly baseName: string;
    readonly center: BlockPos;
    readonly distance: number | null;
    readonly directionCn: string | null;
    readonly utilitiesCount: number;
    readonly utilities: readonly BaseUtilityRef[];
    readonly pinned: boolean;
  }[];
  readonly containerSnapshots: readonly {
    readonly pos: BlockPos;
    readonly partnerPos?: BlockPos | null;
    readonly containerType: string;
    readonly distance: number | null;
    readonly directionCn: string | null;
    readonly items: readonly { readonly itemName: string; readonly count: number }[];
    readonly totalUniqueItems: number;
    readonly truncated: boolean;
    readonly stale: boolean;
    readonly freshnessCn: string;
    readonly observedAtMs: number;
  }[];
  readonly furnaceSnapshots: readonly {
    readonly pos: BlockPos;
    readonly containerType: string;
    readonly distance: number | null;
    readonly directionCn: string | null;
    readonly input: FurnaceSlotSnapshot | null;
    readonly fuel: FurnaceSlotSnapshot | null;
    readonly output: FurnaceSlotSnapshot | null;
    readonly burning: boolean;
    readonly fuelRemainingSeconds: number | null;
    readonly progressRatio: number | null;
    readonly observedAtMs: number;
  }[];
}

export interface WorldPerceptionObserveInput {
  readonly bot: BotLike | McBotLike | null;
  readonly vitals: BodyVitals;
  readonly extras: McEnvironmentExtras;
  readonly observedEntities: readonly ObservedEntity[];
  readonly maxRadius: number;
  readonly farObservedEntities?: readonly ObservedEntity[] | undefined;
  readonly detailedRadius?: number | undefined;
  readonly farHorizon?: number | undefined;
  readonly scope?: ObserveScope | undefined;
  readonly macroRadius?: number | undefined;
  readonly targetKind?: MacroTargetKind | undefined;
  readonly includeBlocks?: boolean | undefined;
  readonly includeGrid?: boolean | undefined;
  readonly includeFluids?: boolean | undefined;
  readonly direction?: string | undefined;
  readonly lookAt?: { readonly x: number; readonly z: number } | undefined;
  readonly lookDepth?: number | undefined;
  readonly lookWidth?: number | undefined;
  readonly nowMs: number;
  readonly enclosedSheltered?: boolean | undefined;
  readonly hasIndoorOpenExit?: boolean | undefined;
  readonly includeMaps?: boolean | undefined;
  readonly ownerName?: string | null | undefined;
  readonly worldLedger?: WorldLedger | null | undefined;
  readonly isBlockVisible?: ((pos: BlockPos, sample: RawBlockSample) => boolean) | undefined;
  readonly isSelfPlacedBlock?: ((pos: BlockPos, blockName: string) => boolean) | undefined;
  readonly isBlockAllowedForResource?: ((pos: BlockPos, blk: McBlockView, kind: string) => boolean) | undefined;
  readonly onIsolatedError?: ((err: unknown, context: string) => void) | undefined;
}

export interface WorldPerceptionWorldViewInput {
  readonly bot: BotLike | McBotLike | null;
  readonly vitals: BodyVitals;
  readonly extras: McEnvironmentExtras;
  readonly observedEntities: readonly ObservedEntity[];
  readonly farObservedEntities?: readonly ObservedEntity[] | undefined;
  readonly detailedRadius?: number | undefined;
  readonly farHorizon?: number | undefined;
  readonly nowMs: number;
  readonly enclosedSheltered?: boolean | undefined;
  readonly hasIndoorOpenExit?: boolean | undefined;
  readonly includeMaps?: boolean | undefined;
  readonly ownerName?: string | null | undefined;
  readonly isActivelyMoving?: boolean | undefined;
  readonly worldLedger?: WorldLedger | null | undefined;
  readonly isBlockVisible?: ((pos: BlockPos, sample: RawBlockSample) => boolean) | undefined;
  readonly isSelfPlacedBlock?: ((pos: BlockPos, blockName: string) => boolean) | undefined;
  readonly isBlockAllowedForResource?: ((pos: BlockPos, blk: McBlockView, kind: string) => boolean) | undefined;
  readonly onIsolatedError?: ((err: unknown, context: string) => void) | undefined;
}

export interface WorldPerceptionWorldViewSupplement {
  readonly proprioceptionLine: string | null;
  readonly proprioceptionMedium: ProprioceptionSnapshot['medium'];
  readonly entitiesText: string;
  readonly farEntitiesLine: string | null;
  readonly forwardSightlineLine: string | null;
  readonly localGeometryLine: string | null;
  readonly localSurroundingsLine: string | null;
  readonly macroPanoramaLine: string | null;
  readonly nearMinimapLines: readonly string[];
  readonly forwardStripLines: readonly string[];
  readonly macroLines: readonly string[];
  readonly macroStructuresLine: string | null;
  readonly visibleBuildingsLine: string | null;
  readonly hasExternalVisibleBuildings: boolean;
  readonly shortTermTrailLine: string | null;
  readonly worldMemoryLine: string | null;
  readonly baseMemoryLine: string | null;
  readonly localResources: LocalGeometrySnapshot['nearbyResources'];
  readonly distantOres: NonNullable<LocalGeometrySnapshot['distantOres']>;
}

const MACRO_CACHE_REUSE_DIST = 6;
const MACRO_CACHE_MAX_DY = 3;
const MACRO_CACHE_TTL_MS = 60_000;
const BUILDINGS_CACHE_TTL_MS = 12_000;
const REGION_PERSIST_COOLDOWN_MS = 60_000;

function normalizeDimensionName(dim: string | null | undefined): string | null {
  if (typeof dim !== 'string') return null;
  const trimmed = dim.trim().toLowerCase();
  if (trimmed === '') return null;
  return trimmed.startsWith('minecraft:') ? trimmed.slice('minecraft:'.length) : trimmed;
}

export class WorldPerception {
  readonly #trail = new ShortTermTrail();
  #lastPitGuard: { readonly x: number; readonly y: number; readonly z: number; readonly inPitOrPerch: boolean } | null =
    null;
  #macroCache: {
    readonly pos: BodyPosition;
    readonly dimension: string | null;
    readonly radius: number;
    readonly targetKind: MacroTargetKind;
    readonly mode: MacroTopographyMode;
    readonly hasSelfPlacedFilter: boolean;
    readonly computedAtMs: number;
    readonly snapshot: MacroTopographySnapshot;
  } | null = null;
  #buildingsCache: {
    readonly botRef: object | null;
    readonly pos: BodyPosition;
    readonly dimension: string | null;
    readonly radius: number;
    readonly mode: MacroTopographyMode | undefined;
    readonly enclosedSheltered: boolean;
    readonly hasSelfPlacedFilter: boolean;
    readonly computedAtMs: number;
    readonly snapshot: VisibleBuildingsSnapshot;
  } | null = null;
  readonly #lastRegionPersist = new Map<
    string,
    { readonly sig: string; readonly atMs: number }
  >();
  #lastAutoPassageRecordAtMs = Number.NEGATIVE_INFINITY;
  #lastAutoPassageSignature: string | null = null;

  reset(): void {
    this.#trail.reset();
    this.#macroCache = null;
    this.#buildingsCache = null;
    this.#lastRegionPersist.clear();
    this.#lastAutoPassageSignature = null;
  }

  invalidateMacroCache(): void {
    this.#macroCache = null;
    this.#buildingsCache = null;
  }

  invalidateBuildingsCache(): void {
    this.#buildingsCache = null;
  }

  #getOrComputeVisibleBuildings(
    bot: BotLike | McBotLike | null,
    origin: BodyPosition | null,
    dimension: string | null,
    radius: number,
    nowMs: number,
    isSelfPlacedBlock?: (pos: BlockPos, blockName: string) => boolean,
    enclosedSheltered?: boolean,
    macroMode?: MacroTopographyMode,
    hintPositions?: readonly BlockPos[],
  ): VisibleBuildingsSnapshot {
    const hasSelfPlacedFilter = isSelfPlacedBlock !== undefined;
    const enclosed = enclosedSheltered === true;
    const botRef = bot as object | null;
    const canReuse =
      this.#buildingsCache !== null &&
      origin !== null &&
      this.#buildingsCache.botRef === botRef &&
      this.#buildingsCache.dimension === dimension &&
      this.#buildingsCache.radius === radius &&
      this.#buildingsCache.mode === macroMode &&
      this.#buildingsCache.enclosedSheltered === enclosed &&
      this.#buildingsCache.hasSelfPlacedFilter === hasSelfPlacedFilter &&
      nowMs - this.#buildingsCache.computedAtMs < BUILDINGS_CACHE_TTL_MS &&
      Math.abs(origin.y - this.#buildingsCache.pos.y) < MACRO_CACHE_MAX_DY &&
      Math.hypot(origin.x - this.#buildingsCache.pos.x, origin.z - this.#buildingsCache.pos.z) <
        MACRO_CACHE_REUSE_DIST;
    if (canReuse && this.#buildingsCache !== null) {
      return this.#buildingsCache.snapshot;
    }

    const snap = detectVisibleBuildings(bot, origin, {
      radius,
      dimension,
      enclosedSheltered: enclosed,
      macroMode,
      isSelfPlacedBlock,
      hintPositions,
    });
    if (origin !== null && snap.known) {
      this.#buildingsCache = {
        botRef,
        pos: { ...origin },
        dimension,
        radius,
        mode: macroMode,
        enclosedSheltered: enclosed,
        hasSelfPlacedFilter,
        computedAtMs: nowMs,
        snapshot: snap,
      };
    }
    return snap;
  }

  #getOrComputeMacro(
    bot: BotLike | McBotLike | null,
    origin: BodyPosition | null,
    dimension: string | null,
    radius: number,
    targetKind: MacroTargetKind,
    proprioception: ProprioceptionSnapshot,
    nowMs: number,
    isSelfPlacedBlock?: (pos: BlockPos, blockName: string) => boolean,
    enclosedSheltered?: boolean,
  ): MacroTopographySnapshot {
    const expectedMode =
      bot !== null &&
      origin !== null &&
      typeof Reflect.get(bot as object, 'blockAt') === 'function'
        ? determineMacroMode(bot, origin, dimension, proprioception, enclosedSheltered)
        : null;
    const hasSelfPlacedFilter = isSelfPlacedBlock !== undefined;
    const canReuse =
      this.#macroCache !== null &&
      origin !== null &&
      this.#macroCache.dimension === dimension &&
      this.#macroCache.radius === radius &&
      this.#macroCache.targetKind === targetKind &&
      this.#macroCache.hasSelfPlacedFilter === hasSelfPlacedFilter &&
      (expectedMode === null || this.#macroCache.mode === expectedMode) &&
      nowMs - this.#macroCache.computedAtMs < MACRO_CACHE_TTL_MS &&
      Math.abs(origin.y - this.#macroCache.pos.y) < MACRO_CACHE_MAX_DY &&
      Math.hypot(origin.x - this.#macroCache.pos.x, origin.z - this.#macroCache.pos.z) <
        MACRO_CACHE_REUSE_DIST;
    if (canReuse && this.#macroCache !== null) {
      return this.#macroCache.snapshot;
    }

    const snap = sampleMacroTopography(bot, origin, {
      radius,
      dimension,
      proprioception,
      targetKind,
      isSelfPlacedBlock,
      enclosedSheltered,
      ...(expectedMode !== null ? { modeOverride: expectedMode } : {}),
    });
    if (origin !== null && snap.known) {
      this.#macroCache = {
        pos: { ...origin },
        dimension,
        radius,
        targetKind,
        mode: snap.mode,
        hasSelfPlacedFilter,
        computedAtMs: nowMs,
        snapshot: snap,
      };
    }
    return snap;
  }

  #scheduleRegionMemoryPersistence(
    ledger: WorldLedger | null | undefined,
    macro: MacroTopographySnapshot,
    dimension: string | null,
    nowMs: number,
    onError?: (err: unknown, context: string) => void,
  ): void {
    if (ledger === null || ledger === undefined || !macro.known || macro.regionImpressions.length === 0) {
      return;
    }
    for (const imp of macro.regionImpressions) {
      const regionKey = `${ledger.fp10}:${dimension ?? 'overworld'}:${imp.rx},${imp.rz}`;
      const sig = `${imp.dominantTerrain}|${imp.biome ?? ''}|${imp.features.join(',')}`;
      const prev = this.#lastRegionPersist.get(regionKey);
      if (prev !== undefined && prev.sig === sig && nowMs - prev.atMs < REGION_PERSIST_COOLDOWN_MS) {
        continue;
      }
      this.#lastRegionPersist.set(regionKey, { sig, atMs: nowMs });
      void ledger
        .recordRegionMemory({
          rx: imp.rx,
          rz: imp.rz,
          dominantTerrain: imp.dominantTerrain,
          biome: imp.biome,
          features: imp.features,
          samplePoint: imp.samplePoint,
          summary: imp.summary,
          observedAtMs: nowMs,
          dimension,
        })
        .catch((err) => {
          onError?.(err, 'world-perception:record-region-memory');
        });
    }
  }

  async queryMemory(
    worldLedger: WorldLedger | null | undefined,
    currentPos: BodyPosition | null,
  ): Promise<WorldPerceptionMemoryView> {
    const shortTermTrail = this.#trail.snapshot(currentPos);
    let rawRegions: readonly RegionMemoryRecord[] = [];
    let rawBases: readonly BaseWorkshopRecord[] = [];
    let rawContainers: readonly ContainerSnapshotRecord[] = [];
    let rawShelters: readonly ShelterRecord[] = [];
    let rawFurnaces: readonly FurnaceSnapshotRecord[] = [];
    if (worldLedger !== null && worldLedger !== undefined) {
      [rawRegions, rawBases, rawContainers, rawShelters, rawFurnaces] = await Promise.all([
        worldLedger.listRegionMemories(32),
        worldLedger.listBaseWorkshops(),
        worldLedger.listContainerSnapshots(24),
        worldLedger.listShelters(),
        worldLedger.listFurnaceSnapshots(16),
      ]);
    }

    const fuzzyWorldRegions = rawRegions
      .map((r) => {
        const refX = r.samplePoint?.x ?? r.center.x;
        const refZ = r.samplePoint?.z ?? r.center.z;
        const dist =
          currentPos === null ? null : Math.round(Math.hypot(refX - currentPos.x, refZ - currentPos.z));
        const dir =
          currentPos === null ? null : formatCompassShortCn(refX - currentPos.x, refZ - currentPos.z);
        return {
          rx: r.rx,
          rz: r.rz,
          center: r.center,
          distance: dist,
          directionCn: dir,
          dominantTerrain: r.dominantTerrain,
          biome: r.biome,
          biomeLabelCn: formatBiomeReadableCn(r.biome),
          features: r.features,
          samplePoint: r.samplePoint,
          summary: r.summary,
          observedAtMs: r.observedAtMs,
        };
      })
      .sort(
        (a, b) =>
          (a.distance ?? Number.POSITIVE_INFINITY) - (b.distance ?? Number.POSITIVE_INFINITY),
      );

    const shelters = rawShelters
      .map((s) => ({
        key: s.key,
        kind: s.kind,
        pos: s.pos,
        distance:
          currentPos === null
            ? null
            : Math.round(Math.hypot(s.pos.x - currentPos.x, s.pos.z - currentPos.z)),
        directionCn:
          currentPos === null
            ? null
            : formatCompassShortCn(s.pos.x - currentPos.x, s.pos.z - currentPos.z),
        hasDoor: s.hasDoor,
        hasTorch: s.hasTorch,
        hasTable: s.hasTable,
        hasFurnace: s.hasFurnace,
        hasChest: s.hasChest,
        hasBed: s.hasBed,
        summary: s.summary,
        observedAtMs: s.observedAtMs,
      }))
      .sort(
        (a, b) =>
          (a.distance ?? Number.POSITIVE_INFINITY) - (b.distance ?? Number.POSITIVE_INFINITY),
      );

    const baseWorkshops = rawBases.map((b) => ({
      baseName: b.baseName,
      center: b.center,
      distance:
        currentPos === null
          ? null
          : Math.round(Math.hypot(b.center.x - currentPos.x, b.center.z - currentPos.z)),
      directionCn:
        currentPos === null
          ? null
          : formatCompassShortCn(b.center.x - currentPos.x, b.center.z - currentPos.z),
      utilitiesCount: b.utilities.length,
      utilities: b.utilities,
      pinned: b.pinned,
    }));

    const containerSnapshots = rawContainers.map((c) => ({
      pos: c.pos,
      ...(c.partnerPos !== undefined ? { partnerPos: c.partnerPos } : {}),
      containerType: c.containerType,
      distance:
        currentPos === null
          ? null
          : Math.round(Math.hypot(c.pos.x - currentPos.x, c.pos.z - currentPos.z)),
      directionCn:
        currentPos === null
          ? null
          : formatCompassShortCn(c.pos.x - currentPos.x, c.pos.z - currentPos.z),
      items: c.items,
      totalUniqueItems: c.totalUniqueItems ?? c.items.length,
      truncated: c.truncated === true,
      stale: c.stale === true,
      freshnessCn: c.stale === true ? '近期他人开启过（待复查）' : '已观测',
      observedAtMs: c.observedAtMs,
    }));

    const furnaceSnapshots = rawFurnaces.map((f) => ({
      pos: f.pos,
      containerType: f.containerType,
      distance:
        currentPos === null
          ? null
          : Math.round(Math.hypot(f.pos.x - currentPos.x, f.pos.z - currentPos.z)),
      directionCn:
        currentPos === null
          ? null
          : formatCompassShortCn(f.pos.x - currentPos.x, f.pos.z - currentPos.z),
      input: f.input,
      fuel: f.fuel,
      output: f.output,
      burning: f.burning,
      fuelRemainingSeconds: f.fuelRemainingSeconds,
      progressRatio: f.progressRatio,
      observedAtMs: f.observedAtMs,
    }));

    return {
      source: 'memory',
      shortTermTrail,
      fuzzyWorldRegions,
      shelters,
      baseWorkshops,
      containerSnapshots,
      furnaceSnapshots,
    };
  }

  /** 为 `mc_observe` / 沙箱 `api.sense.observe` 构造结构化感知结果。 */
  async buildObserveResult(input: WorldPerceptionObserveInput): Promise<{
    readonly entities: readonly EnrichedObservedEntity[];
    readonly nearbyBlocks: readonly {
      readonly name: string;
      readonly position: BlockPos;
      readonly distance: number;
      readonly moisture?: number;
      readonly hydrated?: boolean;
      readonly age?: number;
      readonly matureAge?: number;
      readonly maxAge?: number;
      readonly mature?: boolean;
      readonly blockLight?: number;
      readonly skyLight?: number;
      readonly waterLevel?: number;
      readonly isWaterSource?: boolean;
      readonly waterKind?: 'source' | 'flowing' | 'falling';
      readonly facing?: string;
      readonly axis?: string;
      readonly half?: string;
      readonly open?: boolean;
      readonly lit?: boolean;
      readonly powered?: boolean;
      readonly occupied?: boolean;
      readonly waterlogged?: boolean;
      readonly chestType?: string;
      readonly chestBlockedTop?: boolean;
      readonly signText?: string;
      readonly signTextUntrusted?: true;
      readonly lavaKind?: 'source' | 'flowing' | 'falling' | 'unknown';
    }[];
    readonly untrustedSignTextNotice?: string;
    readonly proprioception: ProprioceptionSnapshot;
    readonly localGeometry: LocalGeometrySnapshot;
    readonly nearMinimap?: readonly string[];
    readonly forwardStrip?: readonly string[];
    readonly directionalView?: DirectionalFineViewSnapshot;
    readonly macroTopography?: MacroTopographySnapshot;
    readonly visibleBuildings?: VisibleBuildingsSnapshot;
    readonly memory?: WorldPerceptionMemoryView;
    readonly farEntities?: readonly FarEntityGroup[];
    readonly farEntitiesSummary?: string | null;
    readonly perceptionMeta: {
      readonly scope: ObserveScope;
      readonly requestedRadius: number;
      readonly effectiveEntityRadius: number;
      readonly detailedEntityRadius?: number;
      readonly farEntityHorizon?: number;
      readonly effectiveLocalBlockRadius: number;
      readonly effectiveMacroRadius: number | null;
      readonly blockScanAvailable: boolean;
    };
  }> {
    const scope: ObserveScope = input.scope ?? 'local';
    const dim = normalizeDimensionName(input.extras.dimension);
    const pos = input.vitals.position;
    const entityReadBlock =
      input.bot !== null && typeof Reflect.get(input.bot as object, 'blockAt') === 'function'
        ? createCachedBlockReader(input.bot, { includeBiome: false })
        : undefined;
    const entities = enrichObservedEntities(input.observedEntities, input.bot, pos, {
      dimension: dim,
      ownerName: input.ownerName ?? null,
      readBlock: entityReadBlock,
    });
    const proprioception = sampleProprioception(input.bot, input.vitals, input.extras);

    const localGeometry = sampleLocalGeometry(input.bot, pos, {
      radius: Math.min(input.maxRadius, LOCAL_GEOMETRY_MAX_RADIUS),
      blockLimit: 24,
      includeBlocks: input.includeBlocks === true,
      includeGrid: input.includeGrid === true || input.includeBlocks === true || scope === 'full',
      includeFluids: input.includeFluids === true,
      entities,
      isBlockVisible: input.isBlockVisible,
      isSelfPlacedBlock: input.isSelfPlacedBlock,
      isBlockAllowedForResource: input.isBlockAllowedForResource,
    });
    const inPitOrPerch =
      localGeometry.pitTopology !== null &&
      (localGeometry.pitTopology.trapped || localGeometry.pitTopology.perchTrapped === true);
    if (pos !== null) {
      this.#lastPitGuard = {
        x: Math.floor(pos.x),
        y: Math.floor(pos.y),
        z: Math.floor(pos.z),
        inPitOrPerch,
      };
    }
    const nearLava = localGeometry.edges.some((e) => e.kind === 'lava_edge' && e.distance <= 3.5);
    this.#trail.recordSample(pos, proprioception.medium, proprioception.biomeLabelCn, dim, {
      inPitOrPerch: inPitOrPerch || proprioception.vehicleLabelCn !== null,
      nearLava,
      readOnlySeed: true,
    });

    const nearbyBlocks = localGeometry.visibleBlocks.map((b) => ({
      name: b.name,
      position: b.position,
      distance: b.distance,
      ...(b.moisture !== undefined ? { moisture: b.moisture } : {}),
      ...(b.hydrated !== undefined ? { hydrated: b.hydrated } : {}),
      ...(b.age !== undefined ? { age: b.age } : {}),
      ...(b.matureAge !== undefined ? { matureAge: b.matureAge } : {}),
      ...(b.maxAge !== undefined ? { maxAge: b.maxAge } : {}),
      ...(b.mature !== undefined ? { mature: b.mature } : {}),
      ...(b.blockLight !== undefined ? { blockLight: b.blockLight } : {}),
      ...(b.skyLight !== undefined ? { skyLight: b.skyLight } : {}),
      ...(b.waterLevel !== undefined ? { waterLevel: b.waterLevel } : {}),
      ...(b.isWaterSource !== undefined ? { isWaterSource: b.isWaterSource } : {}),
      ...(b.waterKind !== undefined ? { waterKind: b.waterKind } : {}),
      ...(b.facing !== undefined ? { facing: b.facing } : {}),
      ...(b.axis !== undefined ? { axis: b.axis } : {}),
      ...(b.half !== undefined ? { half: b.half } : {}),
      ...(b.open !== undefined ? { open: b.open } : {}),
      ...(b.lit !== undefined ? { lit: b.lit } : {}),
      ...(b.powered !== undefined ? { powered: b.powered } : {}),
      ...(b.occupied !== undefined ? { occupied: b.occupied } : {}),
      ...(b.waterlogged !== undefined ? { waterlogged: b.waterlogged } : {}),
      ...(b.chestType !== undefined ? { chestType: b.chestType } : {}),
      ...(b.chestBlockedTop !== undefined ? { chestBlockedTop: b.chestBlockedTop } : {}),
      ...(b.signText !== undefined ? { signText: b.signText, signTextUntrusted: true as const } : {}),
      ...(b.lavaKind !== undefined ? { lavaKind: b.lavaKind } : {}),
    }));

    let macroTopography: MacroTopographySnapshot | undefined;
    let effectiveMacroRadius: number | null = null;
    if (scope === 'macro' || scope === 'full') {
      effectiveMacroRadius = Math.min(96, Math.max(16, Math.floor(input.macroRadius ?? 64)));
      const targetKind: MacroTargetKind = input.targetKind ?? 'all';
      macroTopography = this.#getOrComputeMacro(
        input.bot,
        pos,
        dim,
        effectiveMacroRadius,
        targetKind,
        proprioception,
        input.nowMs,
        input.isSelfPlacedBlock,
        input.enclosedSheltered === true,
      );
      this.#scheduleRegionMemoryPersistence(
        input.worldLedger,
        macroTopography,
        dim,
        input.nowMs,
        input.onIsolatedError,
      );
    }

    let visibleBuildings: VisibleBuildingsSnapshot | undefined;
    if (
      (scope === 'local' || scope === 'macro' || scope === 'full') &&
      input.bot !== null &&
      typeof Reflect.get(input.bot as object, 'blockAt') === 'function' &&
      pos !== null
    ) {
      const bldgRadius = scope === 'local' ? 32 : Math.min(96, effectiveMacroRadius ?? 96);
      const effectiveBldgMode =
        macroTopography?.mode ??
        determineMacroMode(input.bot, pos, dim, proprioception, input.enclosedSheltered === true);
      const hintPositions =
        macroTopography !== undefined
          ? macroTopography.landmarks
              .filter((lm) => lm.kind === 'structure' && lm.isSelfBuilt !== true)
              .map((lm) => lm.position)
          : undefined;
      visibleBuildings = this.#getOrComputeVisibleBuildings(
        input.bot,
        pos,
        dim,
        bldgRadius,
        input.nowMs,
        input.isSelfPlacedBlock,
        input.enclosedSheltered === true,
        effectiveBldgMode,
        hintPositions,
      );
    }

    let memory: WorldPerceptionMemoryView | undefined;
    if (scope === 'memory' || scope === 'full') {
      memory = await this.queryMemory(input.worldLedger, pos);
    }

    const detailedRadius = input.detailedRadius ?? input.maxRadius;
    const farHorizon = input.farHorizon ?? input.maxRadius;
    const tieredEnabled = farHorizon > detailedRadius;
    const farEntities = tieredEnabled
      ? summarizeFarEntities(input.farObservedEntities ?? [], input.bot, pos, {
          dimension: dim,
          readBlock: entityReadBlock,
        })
      : undefined;
    const farEntitiesSummary =
      tieredEnabled && farEntities !== undefined && farEntities.length > 0
        ? formatFarEntitiesViewLine(farEntities, detailedRadius, farHorizon)
        : tieredEnabled
          ? null
          : undefined;

    let directionalView: DirectionalFineViewSnapshot | undefined;
    if (
      (input.direction !== undefined || input.lookAt !== undefined) &&
      input.bot !== null &&
      typeof Reflect.get(input.bot as object, 'blockAt') === 'function' &&
      pos !== null
    ) {
      const yawRaw = input.bot.entity ? Reflect.get(input.bot.entity as object, 'yaw') : undefined;
      const yaw = typeof yawRaw === 'number' && Number.isFinite(yawRaw) ? yawRaw : null;
      const dir = resolveDirectionVector({
        direction: input.direction,
        lookAt: input.lookAt,
        yaw,
        origin: pos,
      });
      const lookDepth = Math.min(32, Math.max(12, Math.floor(input.lookDepth ?? 28)));
      const lookWidth = Math.min(15, Math.max(7, Math.floor(input.lookWidth ?? 11) | 1));
      const allEntities =
        Array.isArray(input.farObservedEntities) && input.farObservedEntities.length > 0
          ? [
              ...entities,
              ...enrichObservedEntities(input.farObservedEntities, input.bot, pos, {
                dimension: dim,
                ownerName: input.ownerName ?? null,
                readBlock: entityReadBlock,
              }),
            ]
          : entities;
      directionalView = buildDirectionalFineView(input.bot, pos, {
        dir,
        startDist: 1,
        endDist: lookDepth,
        width: lookWidth,
        entities: allEntities,
        isIndoors: input.enclosedSheltered === true,
        isSelfPlacedBlock: input.isSelfPlacedBlock,
      });
    }

    let nearMinimap: readonly string[] | undefined;
    let forwardStrip: readonly string[] | undefined;
    const hasBlockAt =
      input.bot !== null &&
      typeof Reflect.get(input.bot as object, 'blockAt') === 'function' &&
      pos !== null;
    if (
      (scope === 'local' || scope === 'full' || input.includeGrid === true) &&
      hasBlockAt &&
      pos !== null &&
      input.bot !== null
    ) {
      const allMapEntities =
        Array.isArray(input.farObservedEntities) && input.farObservedEntities.length > 0
          ? [
              ...entities,
              ...enrichObservedEntities(input.farObservedEntities, input.bot, pos, {
                dimension: dim,
                ownerName: input.ownerName ?? null,
                readBlock: entityReadBlock,
              }),
            ]
          : entities;
      const minimap = buildNearMinimap(input.bot, pos, allMapEntities, {
        radius: 8,
        isIndoors: input.enclosedSheltered === true,
        isSelfPlacedBlock: input.isSelfPlacedBlock,
      });
      nearMinimap = formatNearMinimapLines(minimap);

      const yawRaw = input.bot.entity ? Reflect.get(input.bot.entity as object, 'yaw') : undefined;
      const yaw = typeof yawRaw === 'number' && Number.isFinite(yawRaw) ? yawRaw : null;
      if (input.enclosedSheltered !== true && yaw !== null && minimap.loadedCells > 0) {
        const dir = resolveDirectionVector({ direction: 'forward', yaw, origin: pos });
        const strip = buildDirectionalFineView(input.bot, pos, {
          dir,
          startDist: 9,
          endDist: 24,
          width: 9,
          entities: allMapEntities,
          isSelfPlacedBlock: input.isSelfPlacedBlock,
        });
        if (strip.visibleRatio >= 0.12 && strip.gridLines.length > 0) {
          forwardStrip = strip.gridLines;
        }
      }
    }

    const hasUntrustedSignText =
      nearbyBlocks.some((b) => b.signText !== undefined) ||
      localGeometry.artificialMarkers.some((m) => m.signText !== undefined);

    return {
      entities,
      nearbyBlocks,
      ...(hasUntrustedSignText ? { untrustedSignTextNotice: UNTRUSTED_SIGN_TEXT_NOTICE } : {}),
      proprioception,
      localGeometry,
      ...(nearMinimap !== undefined ? { nearMinimap } : {}),
      ...(forwardStrip !== undefined ? { forwardStrip } : {}),
      ...(directionalView !== undefined ? { directionalView } : {}),
      ...(macroTopography !== undefined ? { macroTopography } : {}),
      ...(visibleBuildings !== undefined ? { visibleBuildings } : {}),
      ...(memory !== undefined ? { memory } : {}),
      ...(farEntities !== undefined ? { farEntities } : {}),
      ...(farEntitiesSummary !== undefined ? { farEntitiesSummary } : {}),
      perceptionMeta: {
        scope,
        requestedRadius: input.maxRadius,
        effectiveEntityRadius: input.maxRadius,
        ...(tieredEnabled ? { detailedEntityRadius: detailedRadius, farEntityHorizon: farHorizon } : {}),
        effectiveLocalBlockRadius: localGeometry.effectiveRadius,
        effectiveMacroRadius,
        blockScanAvailable: localGeometry.known,
      },
    };
  }

  /** 在后台轮询采样周期调用：刷新宏观缓存并将 64×64 模糊区域印象节流沉淀至 `WorldLedger`。 */
  recordTickPerception(input: {
    readonly bot: BotLike | McBotLike | null;
    readonly vitals: BodyVitals;
    readonly extras: McEnvironmentExtras;
    readonly nowMs: number;
    readonly isActivelyMoving?: boolean | undefined;
    readonly worldLedger?: WorldLedger | null;
    readonly isSelfPlacedBlock?: ((pos: BlockPos, blockName: string) => boolean) | undefined;
    readonly onIsolatedError?: (err: unknown, context: string) => void;
  }): void {
    const dim = normalizeDimensionName(input.extras.dimension);
    const pos = input.vitals.position;
    const proprioception = sampleProprioception(input.bot, input.vitals, input.extras);
    const hasBlockAt =
      input.bot !== null &&
      typeof Reflect.get(input.bot as object, 'blockAt') === 'function' &&
      pos !== null;
    let nearLavaTick = false;
    if (hasBlockAt && pos !== null && proprioception.medium === 'dry_land') {
      const fx = Math.floor(pos.x);
      const fy = Math.floor(pos.y);
      const fz = Math.floor(pos.z);
      outerLava: for (let dx = -2; dx <= 2; dx += 1) {
        for (let dz = -2; dz <= 2; dz += 1) {
          if (Math.abs(dx) + Math.abs(dz) > 3) continue;
          const b0 = safeReadBlockAt(input.bot, { x: fx + dx, y: fy, z: fz + dz }, { includeBiome: false });
          const b1 = safeReadBlockAt(input.bot, { x: fx + dx, y: fy - 1, z: fz + dz }, { includeBiome: false });
          if (isLavaBlockName(b0?.name) || isLavaBlockName(b1?.name)) {
            nearLavaTick = true;
            break outerLava;
          }
        }
      }
    }
    const inPitOrPerchTick =
      pos !== null &&
      this.#lastPitGuard !== null &&
      this.#lastPitGuard.inPitOrPerch &&
      Math.hypot(
        Math.floor(pos.x) - this.#lastPitGuard.x,
        Math.floor(pos.y) - this.#lastPitGuard.y,
        Math.floor(pos.z) - this.#lastPitGuard.z,
      ) <= 2;
    this.#trail.recordSample(pos, proprioception.medium, proprioception.biomeLabelCn, dim, {
      inPitOrPerch: inPitOrPerchTick || proprioception.vehicleLabelCn !== null,
      nearLava: nearLavaTick,
      isMoving: input.isActivelyMoving === true,
    });
    this.#maybeRecordMinePassageFromTrail(
      input.worldLedger,
      hasBlockAt ? input.bot : null,
      pos,
      dim,
      input.nowMs,
      input.onIsolatedError,
    );

    if (!hasBlockAt || pos === null) return;

    const macro = this.#getOrComputeMacro(
      input.bot,
      pos,
      dim,
      64,
      'all',
      proprioception,
      input.nowMs,
      input.isSelfPlacedBlock,
    );
    this.#scheduleRegionMemoryPersistence(
      input.worldLedger,
      macro,
      dim,
      input.nowMs,
      input.onIsolatedError,
    );
  }

  /** 为 `CharacterRuntime.renderWorldView()` 生成精简、确定性的多维世界视野补充块（纯只读无副作用）。 */
  renderWorldViewSupplement(
    input: WorldPerceptionWorldViewInput,
  ): WorldPerceptionWorldViewSupplement {
    const dim = normalizeDimensionName(input.extras.dimension);
    const pos = input.vitals.position;
    const entityReadBlock =
      input.bot !== null && typeof Reflect.get(input.bot as object, 'blockAt') === 'function'
        ? createCachedBlockReader(input.bot, { includeBiome: false })
        : undefined;
    const enrichedEntities = enrichObservedEntities(input.observedEntities, input.bot, pos, {
      dimension: dim,
      ownerName: input.ownerName ?? null,
      readBlock: entityReadBlock,
    });
    const entitiesText = formatPrioritizedEntitiesViewText(enrichedEntities);
    const detailedRadius = input.detailedRadius ?? 32;
    const farHorizon = input.farHorizon ?? detailedRadius;
    const farEntitiesLine =
      farHorizon > detailedRadius && Array.isArray(input.farObservedEntities) && input.farObservedEntities.length > 0
        ? formatFarEntitiesViewLine(
            summarizeFarEntities(input.farObservedEntities, input.bot, pos, {
              dimension: dim,
              readBlock: entityReadBlock,
            }),
            detailedRadius,
            farHorizon,
          )
        : null;
    const proprioception = sampleProprioception(input.bot, input.vitals, input.extras);

    const hasBlockAt =
      input.bot !== null &&
      typeof Reflect.get(input.bot as object, 'blockAt') === 'function' &&
      pos !== null;

    const proprioceptionLine = hasBlockAt ? formatProprioceptionViewLine(proprioception) : null;
    const localGeometry = hasBlockAt
      ? sampleLocalGeometry(input.bot, pos, {
          radius: LOCAL_GEOMETRY_MAX_RADIUS,
          includeBlocks: false,
          entities: enrichedEntities,
          isBlockVisible: input.isBlockVisible,
          isSelfPlacedBlock: input.isSelfPlacedBlock,
          isBlockAllowedForResource: input.isBlockAllowedForResource,
        })
      : null;
    const inPitOrPerch =
      localGeometry !== null &&
      localGeometry.pitTopology !== null &&
      (localGeometry.pitTopology.trapped || localGeometry.pitTopology.perchTrapped === true);
    if (pos !== null) {
      this.#lastPitGuard = {
        x: Math.floor(pos.x),
        y: Math.floor(pos.y),
        z: Math.floor(pos.z),
        inPitOrPerch,
      };
    }
    const nearLava =
      localGeometry !== null &&
      localGeometry.edges.some((e) => e.kind === 'lava_edge' && e.distance <= 3.5);
    this.#trail.recordSample(pos, proprioception.medium, proprioception.biomeLabelCn, dim, {
      inPitOrPerch: inPitOrPerch || proprioception.vehicleLabelCn !== null,
      nearLava,
      readOnlySeed: true,
    });
    const forwardSightlineLine =
      hasBlockAt && input.bot !== null
        ? formatBotForwardSightlineLine(input.bot as BotLike, { maxDistance: 20 })
        : null;
    const localGeometryLine = localGeometry !== null ? formatLocalGeometryViewLine(localGeometry) : null;
    const localSurroundingsLine =
      localGeometry !== null
        ? formatLocalSurroundingsViewLine(localGeometry, {
            enclosedSheltered: input.enclosedSheltered === true,
            hasIndoorOpenExit: input.hasIndoorOpenExit === true,
            health: input.vitals.health,
          })
        : null;

    const includeMaps = input.includeMaps !== false;
    let nearMinimapLines: readonly string[] = [];
    let forwardStripLines: readonly string[] = [];
    if (includeMaps && hasBlockAt && pos !== null && input.bot !== null) {
      const allMapEntities =
        Array.isArray(input.farObservedEntities) && input.farObservedEntities.length > 0
          ? [
              ...enrichedEntities,
              ...enrichObservedEntities(input.farObservedEntities, input.bot, pos, {
                dimension: dim,
                ownerName: input.ownerName ?? null,
                readBlock: entityReadBlock,
              }),
            ]
          : enrichedEntities;
      const nearMinimap = buildNearMinimap(input.bot, pos, allMapEntities, {
        radius: 8,
        isIndoors: input.enclosedSheltered === true,
        isSelfPlacedBlock: input.isSelfPlacedBlock,
      });
      nearMinimapLines = formatNearMinimapLines(nearMinimap);

      const yawRaw = input.bot.entity ? Reflect.get(input.bot.entity as object, 'yaw') : undefined;
      const yaw = typeof yawRaw === 'number' && Number.isFinite(yawRaw) ? yawRaw : null;
      if (input.enclosedSheltered !== true && yaw !== null && nearMinimap.loadedCells > 0) {
        const dir = resolveDirectionVector({ direction: 'forward', yaw, origin: pos });
        const strip = buildDirectionalFineView(input.bot, pos, {
          dir,
          startDist: 9,
          endDist: 24,
          width: 9,
          entities: allMapEntities,
          isSelfPlacedBlock: input.isSelfPlacedBlock,
        });
        if (strip.visibleRatio >= 0.12) {
          forwardStripLines = strip.gridLines;
        }
      }
    }

    let macroLines: readonly string[] = [];
    let macroSnapshot: MacroTopographySnapshot | null = null;
    if (includeMaps && hasBlockAt && pos !== null) {
      macroSnapshot = this.#getOrComputeMacro(
        input.bot,
        pos,
        dim,
        64,
        'all',
        proprioception,
        input.nowMs,
        input.isSelfPlacedBlock,
        input.enclosedSheltered === true,
      );
      macroLines = formatMacroTopographyViewLines(macroSnapshot);
    } else if (hasBlockAt && pos !== null && input.enclosedSheltered !== true) {
      macroSnapshot = this.#getOrComputeMacro(
        input.bot,
        pos,
        dim,
        64,
        'all',
        proprioception,
        input.nowMs,
        input.isSelfPlacedBlock,
        false,
      );
    }
    const macroPanoramaLine =
      input.enclosedSheltered === true ? null : formatMacroPanoramaCompactLine(macroSnapshot);

    let visibleBuildingsLine: string | null = null;
    let hasExternalVisibleBuildings = false;
    if (
      hasBlockAt &&
      pos !== null &&
      input.enclosedSheltered !== true &&
      (macroSnapshot?.mode ?? determineMacroMode(input.bot, pos, dim, proprioception, false)) === 'surface'
    ) {
      const hintPositions =
        macroSnapshot !== null
          ? macroSnapshot.landmarks
              .filter((lm) => lm.kind === 'structure' && lm.isSelfBuilt !== true)
              .map((lm) => lm.position)
          : undefined;
      const vbSnap = this.#getOrComputeVisibleBuildings(
        input.bot,
        pos,
        dim,
        96,
        input.nowMs,
        input.isSelfPlacedBlock,
        false,
        'surface',
        hintPositions,
      );
      visibleBuildingsLine = formatVisibleBuildingsViewLine(vbSnap);
      hasExternalVisibleBuildings = vbSnap.externalNearCount + vbSnap.externalFarCount > 0;
    }

    let macroStructuresLine: string | null = null;
    if (
      input.enclosedSheltered !== true &&
      macroSnapshot !== null &&
      macroSnapshot.known &&
      macroSnapshot.mode === 'surface'
    ) {
      const structLm = macroSnapshot.landmarks.find(
        (lm) => lm.kind === 'structure' && lm.isSelfBuilt !== true,
      );
      if (structLm !== undefined) {
        const dy = typeof structLm.elevationDelta === 'number' ? structLm.elevationDelta : 0;
        const elevHint = dy >= 3 ? `·高+${dy}格` : dy <= -3 ? `·低${dy}格` : '';
        macroStructuresLine = `- 远方建筑线索：${structLm.label}（${structLm.bearingCn}约 ${structLm.distance} 格${elevHint}，位置 (${structLm.position.x}, ${structLm.position.y}, ${structLm.position.z})）`;
      }
    }

    const trailSnap = this.#trail.snapshot(pos);
    const shortTermTrailLine = formatShortTermTrailViewLine(trailSnap, proprioception.medium, {
      ...(input.isActivelyMoving !== undefined ? { isActivelyMoving: input.isActivelyMoving } : {}),
    });

    const worldMemoryLine = this.#formatCachedRegionsViewLine(input.worldLedger, pos, proprioception.medium, dim);
    const baseMemoryLine = this.#formatCachedBaseViewLine(input.worldLedger, pos);

    return {
      proprioceptionLine,
      proprioceptionMedium: proprioception.medium,
      entitiesText,
      farEntitiesLine,
      forwardSightlineLine,
      localGeometryLine,
      localSurroundingsLine,
      macroPanoramaLine,
      nearMinimapLines,
      forwardStripLines,
      macroLines,
      macroStructuresLine,
      visibleBuildingsLine,
      hasExternalVisibleBuildings,
      shortTermTrailLine,
      worldMemoryLine,
      baseMemoryLine,
      localResources: localGeometry?.nearbyResources ?? [],
      distantOres: localGeometry?.distantOres ?? [],
    };
  }

  #formatCachedRegionsViewLine(
    ledger: WorldLedger | null | undefined,
    pos: BodyPosition | null,
    medium: ProprioceptionSnapshot['medium'],
    dimension?: string | null,
  ): string | null {
    if (ledger === null || ledger === undefined || pos === null) return null;
    const isEndDim = dimension === 'the_end' || dimension === 'end';
    const rawCached = ledger.listCachedRegionsSync(24);
    const cached = isEndDim ? rawCached : rawCached.filter((r) => !r.summary.includes('虚空/深谷'));
    if (cached.length === 0) return null;

    const inWater = medium === 'shallow_water' || medium === 'deep_water' || medium === 'underwater';
    const curRx = Math.floor(pos.x / 64);
    const curRz = Math.floor(pos.z / 64);

    // 优先挑选：落水时挑含干地/树林的区域，否则挑跨出当前区域或含树林/石料/建筑的特征区域
    const scored = cached
      .map((r) => {
        const refX = r.samplePoint?.x ?? r.center.x;
        const refZ = r.samplePoint?.z ?? r.center.z;
        const dist = Math.round(Math.hypot(refX - pos.x, refZ - pos.z));
        const sameCell = r.rx === curRx && r.rz === curRz;
        let score = 0;
        if (!sameCell) score += 10;
        if (inWater && (r.features.includes('dry_land') || r.features.includes('trees'))) score += 30;
        if (r.features.includes('trees') || r.features.includes('stone') || r.features.includes('structure')) {
          score += 12;
        }
        return { r, dist, refX, refZ, score, sameCell };
      })
      .filter((x) => !x.sameCell || x.r.features.length > 0)
      .sort((a, b) => b.score - a.score || a.dist - b.dist || a.r.key.localeCompare(b.r.key))
      .slice(0, 3);

    if (scored.length === 0) return null;
    const parts = scored.map((item) => {
      const dir = formatCompassShortCn(item.refX - pos.x, item.refZ - pos.z);
      const displayDist = item.dist >= 30 ? Math.round(item.dist / 10) * 10 : item.dist;
      const coord = item.r.samplePoint
        ? `(${item.r.samplePoint.x}, ${item.r.samplePoint.y}, ${item.r.samplePoint.z})`
        : `中心(${Math.round(item.refX)},${Math.round(item.refZ)})`;
      return `${dir}约${displayDist}格「${item.r.summary}」${coord}`;
    });
    return `- 世界模糊记忆（历史印象，非实时；更多请查 scope="memory"）：${parts.join('｜')}`;
  }

  #formatCachedBaseViewLine(
    ledger: WorldLedger | null | undefined,
    pos: BodyPosition | null,
  ): string | null {
    if (ledger === null || ledger === undefined || pos === null) return null;
    const bases = ledger.listCachedBasesSync();
    if (bases.length === 0) return null;
    const nearest = [...bases]
      .map((b) => ({
        base: b,
        dist: Math.round(Math.hypot(b.center.x - pos.x, b.center.z - pos.z)),
      }))
      .sort((a, b) => a.dist - b.dist)[0];
    if (nearest === undefined || nearest.dist <= 12) return null;
    const dir = formatCompassShortCn(nearest.base.center.x - pos.x, nearest.base.center.z - pos.z);
    return `- 基地记忆（历史印象，非实时）：「${nearest.base.baseName}」在${dir}约 ${nearest.dist} 格 (${nearest.base.center.x}, ${nearest.base.center.y}, ${nearest.base.center.z})`;
  }

  #hasSolidOverheadRoof(bot: BotLike | McBotLike, pos: BlockPos): boolean {
    for (let dy = 2; dy <= 10; dy += 1) {
      const blk = safeReadBlockAt(bot, { x: pos.x, y: pos.y + dy, z: pos.z }, { includeBiome: false });
      if (blk === null) continue;
      if (blk.boundingBox !== 'block') continue;
      const n = blk.name;
      if (
        n === '' ||
        n === 'air' ||
        n === 'cave_air' ||
        n === 'void_air' ||
        n.endsWith('_leaves') ||
        n.includes('water') ||
        n.includes('glass')
      ) {
        continue;
      }
      return true;
    }
    return false;
  }

  #maybeRecordMinePassageFromTrail(
    ledger: WorldLedger | null | undefined,
    bot: BotLike | McBotLike | null,
    pos: BodyPosition | null,
    dimension: string | null,
    nowMs: number,
    onIsolatedError?: ((err: unknown, context: string) => void) | undefined,
  ): void {
    if (ledger === null || ledger === undefined || pos === null) return;
    if (nowMs - this.#lastAutoPassageRecordAtMs < 15_000) return;

    const snap = this.#trail.snapshot(pos);
    const dryWaypoints = snap.recentWaypoints.filter((w) => w.medium === 'dry_land');
    if (dryWaypoints.length < 2) return;

    let topIdx = 0;
    let botIdx = 0;
    for (let i = 1; i < dryWaypoints.length; i += 1) {
      if (dryWaypoints[i]!.position.y > dryWaypoints[topIdx]!.position.y) topIdx = i;
      if (dryWaypoints[i]!.position.y < dryWaypoints[botIdx]!.position.y) botIdx = i;
    }
    const topPos = dryWaypoints[topIdx]!.position;
    const botPos = dryWaypoints[botIdx]!.position;
    if (topPos.y - botPos.y < 12) return;
    if (
      bot !== null &&
      botPos.y >= 60 &&
      !this.#hasSolidOverheadRoof(bot, botPos) &&
      !this.#hasSolidOverheadRoof(bot, topPos)
    ) {
      return;
    }
    if (Math.hypot(topPos.x - botPos.x, topPos.y - botPos.y, topPos.z - botPos.z) > 160) return;

    const loIdx = Math.min(topIdx, botIdx);
    const hiIdx = Math.max(topIdx, botIdx);
    for (let i = loIdx + 1; i <= hiIdx; i += 1) {
      const prev = dryWaypoints[i - 1]!.position;
      const cur = dryWaypoints[i]!.position;
      if (Math.hypot(cur.x - prev.x, cur.y - prev.y, cur.z - prev.z) > 32) {
        return;
      }
    }

    const rawMids: BlockPos[] = [];
    if (topIdx <= botIdx) {
      for (let i = topIdx + 1; i < botIdx; i += 1) rawMids.push(dryWaypoints[i]!.position);
    } else {
      for (let i = topIdx - 1; i > botIdx; i -= 1) rawMids.push(dryWaypoints[i]!.position);
    }
    const midWaypoints: BlockPos[] = [];
    if (rawMids.length <= 3) {
      midWaypoints.push(...rawMids);
    } else {
      for (let i = 0; i < 3; i += 1) {
        const idx = Math.min(rawMids.length - 1, Math.floor(((i + 0.5) * rawMids.length) / 3));
        midWaypoints.push(rawMids[idx]!);
      }
    }

    const sig = `${topPos.x},${topPos.y},${topPos.z}|${botPos.x},${botPos.y},${botPos.z}|${dimension ?? ''}`;
    if (this.#lastAutoPassageSignature === sig) return;

    this.#lastAutoPassageRecordAtMs = nowMs;
    this.#lastAutoPassageSignature = sig;
    void ledger
      .recordMinePassage({
        label: '已探索矿道',
        entryPos: topPos,
        exitPos: botPos,
        waypoints: midWaypoints,
        isStairs: false,
        hasTorches: false,
        observedAtMs: nowMs,
        dimension,
      })
      .catch((err) => {
        onIsolatedError?.(err, 'world-ledger:auto-passage-trail');
      });
  }
}
