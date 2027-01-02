/**
 * `@wisp/plugin-minecraft` — 标准同进程 Cordis 插件入口。
 *
 * 导出标准 Cordis 插件契约（`name` / `inject` / `configSchema` / `apply` 与 default 导出），
 * 将 `McGameAdapter` 注册到 `ctx.play`，并监听 `kernel/halt` 与 `kernel/resume` 保护全局急停底线。
 */

import '@wisp/plugin-api';
import '@wisp/play-api';
import type { Context } from '@deepseek-ai/cordis';
import { McGameAdapter } from './adapter.js';
import { registerMcCombatReflectionSlots } from './combat/index.js';
import { registerMcVfsMount } from './sandbox/mc-vfs-mount.js';
import { registerMcBlueprintArchitect } from './runtime/blueprint-architect.js';
import { registerMcReflectionTools } from './tools.js';
import {
  MC_PLUGIN_CONFIG_SCHEMA,
  DEFAULT_AUTONOMY_RADIUS_BLOCKS,
  DEFAULT_NO_SAFE_FOOD_COOLDOWN_MS,
  DEFAULT_HOSTILE_NEARBY_RADIUS,
  DEFAULT_STUCK_TIMEOUT_MS,
  DEFAULT_APPEARANCE_MIN_INTERVAL_MS,
  DEFAULT_DEATH_RECOVERY,
  DEFAULT_DEATH_RESPAWN_TIMEOUT_MS,
  DEFAULT_EMOTE_MIN_INTERVAL_MS,
  DEFAULT_BLUEPRINT_REASONING_EFFORT,
  buildMcEntityConfigSchema,
  configSchema,
  normalizeYsmEntityModels,
  resolveAppearancePolicyFromEntityConfig,
  resolveEntityAppearancePolicy,
  resolveMcPluginConfig,
  type McBlueprintReasoningEffort,
  type McDeathRecoveryPolicy,
  type McEntityAppearanceBinding,
  type McEntityAppearanceMap,
  type McEntityAppearanceRule,
  type McEntityConfigModelOption,
  type McPluginConfig,
  type ResolvedEntityAppearancePolicy,
  type ResolvedEntityAppearanceRule,
} from './config-schema.js';

export const name = 'wisp-plugin-minecraft';

export const inject = ['kernel', 'entities', 'tools', 'prompts', 'play'] as const;

export {
  buildMcEntityConfigSchema,
  configSchema,
  MC_PLUGIN_CONFIG_SCHEMA,
  normalizeYsmEntityModels,
  resolveAppearancePolicyFromEntityConfig,
  resolveEntityAppearancePolicy,
  resolveMcPluginConfig,
  DEFAULT_AUTONOMY_RADIUS_BLOCKS,
  DEFAULT_HOSTILE_NEARBY_RADIUS,
  DEFAULT_STUCK_TIMEOUT_MS,
  DEFAULT_NO_SAFE_FOOD_COOLDOWN_MS,
  DEFAULT_APPEARANCE_MIN_INTERVAL_MS,
  DEFAULT_DEATH_RECOVERY,
  DEFAULT_DEATH_RESPAWN_TIMEOUT_MS,
  DEFAULT_EMOTE_MIN_INTERVAL_MS,
  DEFAULT_BLUEPRINT_REASONING_EFFORT,
};
export type {
  McBlueprintReasoningEffort,
  McDeathRecoveryPolicy,
  McEntityAppearanceBinding,
  McEntityAppearanceMap,
  McEntityAppearanceRule,
  McEntityConfigModelOption,
  McPluginConfig,
  McPluginJsonConfig,
  McVisionConfig,
  ResolvedEntityAppearancePolicy,
  ResolvedEntityAppearanceRule,
  ResolvedMcPluginConfig,
} from './config-schema.js';

export {
  MC_PLAYBOOK_PROVIDER,
  createMcPlaybookProvider,
} from './playbook.js';

export {
  McGameAdapter,
  MC_ADDRESS_SCHEMA,
  MC_IDENTITY_SCHEMA,
  MC_USERNAME_RULE_HINT,
  MC_USERNAME_RE,
} from './adapter.js';

export {
  MC_TOOL_NAMES,
  MC_APPEARANCE_TOOL_NAMES,
  MC_EMOTE_TOOL_NAMES,
  MC_VISION_TOOL_NAMES,
  MC_REFLECTION_TOOL_NAMES,
  MC_REFLECTION_SECTION_NAME,
  MC_WORLD_VIEW_CONTEXT_NAME,
  createMcTools,
  createMcAppearanceTools,
  createMcEmoteTools,
  createMcVisionTools,
  createMcReflectionTools,
  registerMcEntityTools,
  registerMcReflectionTools,
  type McTacticReflectionHost,
  type McToolName,
  type McAppearanceToolName,
  type McEmoteToolName,
  type McVisionToolName,
  type McReflectionToolName,
} from './tools.js';

export * from './vision/index.js';

export {
  CharacterRuntime,
  HandActionLockError,
  computeMcSayCollapseKey,
  normalizeBehaviorStorageEntityId,
  normalizeMcErrorSignature,
  type ActiveBehaviorSnapshot,
  type ActiveIdleSpec,
  type ActiveYsmEmote,
  type BehaviorSlotKind,
  type CharacterActionRecordInput,
  type CharacterLiveStateSnapshot,
  type CharacterObservationEvent,
  type CharacterRuntimeOptions,
  type CharacterRuntimeState,
  type HandActionOptions,
  type IdleSlotSnapshot,
  type LastKnownPlayerRecord,
  type McListModelsResult,
  type McObserveSnapshot,
  type McPlayEmoteResult,
  type McRunBehaviorResult,
  type McSayResult,
  type McSelectModelResult,
  type McSetIdleResult,
  type McSlotRunStatus,
  type McStatusFailureStreak,
  type McStatusSnapshot,
  type McStopBehaviorResult,
  type RecentBehaviorOutcome,
  type SelectedAppearanceModel,
} from './runtime/character-runtime.js';

export {
  DEFAULT_PLAYER_GAZE_MAX_DISTANCE,
  PLAYER_EYE_HEIGHT_SNEAKING,
  PLAYER_EYE_HEIGHT_STANDING,
  raycastPlayerGaze,
  raycastSpeakerGazeFromBot,
  resolveSpeakerEntity,
  type PlayerGazeHit,
  type PlayerGazePoint,
  type PlayerGazeRaycastOptions,
} from './perception/player-gaze-raycast.js';

export * from './appearance/ysm-catalog.js';

export {
  McSupervisor,
  DEFAULT_SUPERVISOR_NO_SAFE_FOOD_COOLDOWN_MS,
  DEFAULT_PLAYER_FOOD_REFUSAL_TTL_MS,
  PROTECTED_PLAYER_STRUCTURE_EXACT_NAMES,
  PROTECTED_PLAYER_STRUCTURE_SUFFIXES,
  EMERGENCY_EDIBLE_FOODS,
  RAW_EDIBLE_FOODS,
  SAFE_AUTO_EAT_FOODS,
  horizontalDistance,
  isNaturallyEvolvedBlockMatch,
  isProtectedPlayerStructureName,
  normalizeMcBlockName,
  toBlockKey,
  type HungryAlertTier,
  type McSupervisorOptions,
  type SupervisorGuardResult,
  type SupervisorHungerAlertOutcome,
  type SupervisorHungerBotLike,
  type SupervisorPos,
  type SupervisorWatchdogDecision,
} from './runtime/supervisor.js';

export {
  formatMcReadableName,
  formatEnchantmentCn,
  formatDamageCauseCn,
  formatMcInventorySlotText,
  formatMcInventoryFullText,
  formatMcHealthSummary,
  formatMcFoodSummary,
  formatMcBehaviorLabel,
  formatMcOutcomeReason,
  sanitizeMcSingleLineText,
} from './perception/narrative.js';

export {
  PerEntityHaltBarrier,
  HaltBarrierRegistry,
  type HaltEvent,
  type HaltStateSnapshot,
  type UnhaltEvent,
} from './runtime/halt-barrier.js';

export {
  McConnection,
  MineflayerSession,
  installScaffoldingPhysicsPatch,
  installSlotComponentProtocolPatch,
  installWindowInventorySafetyPatch,
  patchProtocolSlotComponentsForVersion,
  makeMineflayerFactory,
  resolveMineflayerVersion,
  classifyMcEntity,
  validateMcConfig,
  extractHashedSeedFromPacket,
  readWorldIdentitySeedFromBot,
  HOSTILE_MOB_NAMES,
  type BotEntityLike,
  type BotFactory,
  type BotLike,
  type McConnectionConfig,
  type McConnectionOptions,
  type McEnvironmentExtras,
  type WorldIdentitySeed,
} from './connection/bot-session.js';

export {
  REGION_GRID_SIZE,
  WorldLedger,
  computeWorldFingerprint,
  sampleChunkLandmarks,
  sortContainerItemsByValue,
  type BaseUtilityMatch,
  type BaseUtilityRef,
  type BaseWorkshopRecord,
  type ContainerItemEntry,
  type ContainerSnapshotRecord,
  type FurnaceSlotSnapshot,
  type FurnaceSnapshotRecord,
  type LiveBlockAtFn,
  type RecordBaseWorkshopInput,
  type RecordContainerSnapshotInput,
  type RecordFurnaceSnapshotInput,
  type RecordRegionMemoryInput,
  type RecordShelterInput,
  type RegionMemoryFeature,
  type RegionMemoryRecord,
  type ShelterKind,
  type ShelterRecord,
  type WorldFingerprint,
  type WorldFingerprintInput,
  type WorldFingerprintSource,
  type WorldLedgerOptions,
  type WorldNoteUpsertPayload,
  type WorldNotesBridge,
} from './perception/world-ledger.js';

export {
  WorldPerception,
  type ObserveScope,
  type WorldPerceptionMemoryView,
  type WorldPerceptionWorldViewSupplement,
} from './perception/world-perception.js';
export {
  detectVisibleBuildings,
  formatVisibleBuildingsViewLine,
  isBuildingSeedBlockName,
  isBuildingSupportBlockName,
  type VisibleBuilding,
  type VisibleBuildingsOptions,
  type VisibleBuildingsSnapshot,
} from './perception/visible-buildings.js';
export { type BodyMedium, type ProprioceptionSnapshot } from './perception/proprioception.js';
export {
  formatLocalSurroundingsViewLine,
  inspectVisibleBlocks,
  type DirectionTerrainStatus,
  type DirectionFootingSummary,
  type PitTopologySummary,
  type LocalSpatialGrid,
  type LocalFenceEnclosureGate,
  type LocalFenceEnclosureLivestock,
  type LocalFenceEnclosureSummary,
  type LocalGeometrySnapshot,
  type InspectVisibleBlocksOptions,
  type InspectDisplayEntityHit,
  type InspectVisibleBlockEntry,
  type InspectSingleBlockResult,
  type InspectBlocksPointResponse,
  type InspectBlocksSearchResponse,
  type InspectBlocksCrossSectionResponse,
  type InspectVisibleBlocksResult,
} from './perception/local-geometry.js';
export {
  extractItemEnchantments,
  type ItemEnchantmentEntry,
  type InventoryGearEntry,
  type InventoryHotbarSlot,
} from './primitives/tool-strategy.js';
export { type MacroTopographySnapshot } from './perception/macro-topography.js';

export {
  ANVIL_BLOCKS,
  isAnvilBlockName,
  isFurnaceSafeToReclaimSnapshot,
  useAnvil,
  type FurnaceReclaimSafetyResult,
} from './primitives/container.js';

export {
  evaluateCombatReadiness,
  assessBotCombatReadiness,
  classifyWeaponTier,
  selectBestMeleeWeapon,
  selectBestWeapon,
  scoreEquippedArmor,
  readEquippedArmorNames,
  isHighThreatHostile,
  isRangedHostile,
  isBossThreatName,
  CREEPER_REDLINE_DISTANCE,
  OUTNUMBERED_RADIUS,
  THREAT_EVAL_RADIUS,
  type CombatHostileInput,
  type CombatReadinessAction,
  type CombatReadinessInput,
  type CombatReadinessResult,
  type CombatRecommendedTarget,
  type CombatRedlineReason,
} from './primitives/combat-readiness.js';

export {
  elytraGlide,
  hasItemCustomName,
  interactEntity,
  isSignBlockName,
  placeHangingEntity,
  readEntityTameSitState,
  readItemCustomName,
  steerMount,
  updateSignBlock,
  useHeldItem,
  useItemOnBlock,
} from './primitives/interaction.js';

export {
  WORKSTATION_BLOCK_NAMES,
  normalizeStationName,
  tradeVillager,
  useWorkstation,
  writeBook,
  type WorkstationName,
} from './primitives/workstations.js';

export {
  MilestoneTracker,
  MILESTONE_GOAL_TASKS,
  type MilestoneEmitPayload,
  type MilestoneTrackerDeps,
  type SilentMilestoneCategory,
} from './runtime/milestone-tracker.js';

export {
  BlueprintCoBuildCoordinator,
  DEFAULT_COBUILD_BUILDER_TTL_MS,
  DEFAULT_COBUILD_CLAIM_TTL_MS,
  DEFAULT_COBUILD_MAX_BATCH_CLAIMS,
  type BlueprintCoBuildCoordinatorOptions,
  type CoBuildActiveBuilder,
  type CoBuildCandidateBlock,
  type CoBuildClaimInput,
  type CoBuildClaimResult,
  type CoBuildStatusSnapshot,
  type TeamScaffoldRecord,
} from './runtime/blueprint-cobuild.js';

export {
  BlueprintStore,
  MAX_BLUEPRINTS_PER_WORLD,
  MAX_BLUEPRINT_BLOCKS,
  MAX_BLUEPRINT_RESERVED_AIR,
  inspectBlueprintInterior,
  isWaterSourceBlock,
  matchesBlueprintBlock,
  normalizeBlueprintLegacyAxes,
  renderBlueprintAsciiPreview,
  resolveEffectiveAcceptGroup,
  resolveEffectiveAxis,
  validateBlueprintDraft,
  verifyBlueprintIntegrity,
  type BlueprintAcceptGroup,
  type BlueprintAirReason,
  type BlueprintAirSpec,
  type BlueprintBlockRole,
  type BlueprintBlockSpec,
  type BlueprintCardinalSide,
  type BlueprintDesignBrief,
  type BlueprintDirection,
  type BlueprintFacing,
  type BlueprintIntegritySummary,
  type BlueprintInteriorExtraBlock,
  type BlueprintInteriorExtraCategory,
  type BlueprintInteriorHeightLayer,
  type BlueprintInteriorInspectReport,
  type BlueprintInteriorInspectState,
  type BlueprintInteriorInspectSummary,
  type BlueprintMaterialSubstitutionSummary,
  type BlueprintMissingAirDetail,
  type BlueprintMissingSupportDetail,
  type BlueprintSpec,
  type BlueprintStatus,
  type BlueprintStoreOptions,
  type BlueprintStoreSnapshot,
  type BlueprintSummaryItem,
  type BlueprintVerifyReport,
  type ValidateBlueprintDraftInput,
  type ValidateBlueprintDraftResult,
} from './runtime/blueprint-store.js';

export {
  SelfPlacedStore,
  MAX_SELF_PLACED_PER_WORLD,
  type SelfPlacedStoreOptions,
} from './runtime/self-placed-store.js';

export {
  ProtectedZoneStore,
  PROTECTED_ZONE_FILE_NAME,
  MAX_PROTECTED_ZONES_PER_WORLD,
  MAX_PROTECTED_ZONE_SPAN,
  type PersistedProtectedZone,
  type ProtectedZoneStoreOptions,
} from './runtime/protected-zone-store.js';

export {
  classifyLiveBlock,
  sampleBlueprintTerrain,
  type BlueprintTerrainSnapshot,
  type TerrainProbeBlock,
} from './runtime/blueprint-terrain.js';

export {
  MC_BLUEPRINT_LOOP_KIND,
  MC_BLUEPRINT_SECTION_NAME,
  MC_BLUEPRINT_TOOL_NAMES,
  MAX_CONCURRENT_BLUEPRINT_DESIGNS_PER_ENTITY,
  registerMcBlueprintArchitect,
  type BlueprintArchitectController,
  type BlueprintDesignRequestInput,
  type BlueprintDesignResult,
  type BlueprintDispatchAck,
  type McBlueprintArchitectHost,
  type McBlueprintToolName,
} from './runtime/blueprint-architect.js';

export {
  BlueprintSiteSandbox,
  parseFootprintHalfSpan,
  type BlueprintKnownFacilityRef,
  type BlueprintSiteSandboxInit,
  type SandboxBounds,
  type SandboxExternalStructure,
  type SandboxLiveVoxel,
  type SandboxNeighborBlueprint,
  type SandboxSlicePlane,
  type SliceAxis,
  type SliceOp,
  type VirtualBotViewOptions,
} from './runtime/blueprint-sandbox.js';

export {
  analyzeBlueprintLiveDiff,
  analyzeBlueprintSymmetry,
  analyzeBlueprintTerrainFit,
  applyBlueprintDraftPatch,
  renderStudioCameraView,
  type BlueprintPatchInput,
  type LiveDiffAnalysisResult,
  type StudioCameraPreset,
  type StudioCameraRenderResult,
  type StudioCameraRequest,
  type SymmetryAnalysisResult,
  type SymmetryMismatch,
  type TerrainFitAnalysisResult,
} from './runtime/blueprint-studio.js';

export * from './sandbox/index.js';
export * from './combat/index.js';
export * from './builtin-behaviors/index.js';

export {
  CerebellumBlackbox,
  DEFAULT_BLACKBOX_DUMP_COOLDOWN_MS,
  DEFAULT_BLACKBOX_DUMP_DIR,
  DEFAULT_BLACKBOX_EVENT_CAPACITY,
  DEFAULT_BLACKBOX_MAX_DUMP_FILES,
  DEFAULT_BLACKBOX_SETBACK_THRESHOLD,
  DEFAULT_BLACKBOX_TICK_CAPACITY,
  createCerebellumStack,
  createDefaultCerebellumMovementBackend,
  registerDefaultCerebellumBackend,
  getDefaultCerebellumBackend,
  type BlackboxDumpContext,
  type BlackboxSnapshot,
  type BlackboxStats,
  type BlackboxTickFrame,
  type BlackboxTransitionEvent,
  type CerebellumBlackboxOptions,
  type CerebellumMovementBackend,
  type CerebellumStack,
  type ProtectedZone,
  type ProtectedZoneKind,
  type ProtectedZoneRegistryLike,
} from './cerebellum/index.js';

/** Cordis 插件主入口：注册 Minecraft 适配器并挂载全局急停、建筑小脑、实体状态联动与卸载生命周期。 */
export function apply(ctx: Context, config?: McPluginConfig): void {
  const adapter = new McGameAdapter(ctx, config);
  const unregisterGame = ctx.play.registerGame(adapter);
  const unregisterCombatSlots = registerMcCombatReflectionSlots(ctx);
  const unregisterReflectionTools = registerMcReflectionTools(ctx, adapter);
  const unregisterVfsMount = registerMcVfsMount(ctx, adapter);
  const architect = registerMcBlueprintArchitect(ctx, adapter);
  adapter.setBlueprintArchitectController(architect.controller);

  const offHalt = ctx.on('kernel/halt', async (reason) => {
    await adapter.haltAll(reason);
  });

  const offResume = ctx.on('kernel/resume', () => {
    adapter.resumeAll();
  });

  type EntityStatusPayload = { readonly entityId: string; readonly status: string };
  const offEntityStatus = (
    ctx as unknown as {
      on(
        event: 'entity/status-changed',
        listener: (first: EntityStatusPayload | string, second?: string) => void,
      ): () => void;
    }
  ).on('entity/status-changed', (first, second) => {
    if (typeof first === 'string' && typeof second === 'string') {
      adapter.handleEntityStatusChange(first, second);
    } else if (
      first !== null &&
      typeof first === 'object' &&
      typeof first.entityId === 'string' &&
      typeof first.status === 'string'
    ) {
      adapter.handleEntityStatusChange(first.entityId, first.status);
    }
  });

  ctx.effect(
    () => async () => {
      offHalt();
      offResume();
      offEntityStatus();
      unregisterVfsMount();
      unregisterReflectionTools();
      unregisterCombatSlots();
      adapter.setBlueprintArchitectController(null);
      architect.dispose();
      unregisterGame();
      await architect.controller.awaitIdle().catch(() => {});
      await adapter.disposeAll();
    },
    'wisp-plugin-minecraft:lifecycle',
  );
}

const mcPlugin = {
  name,
  inject: [...inject] as string[],
  configSchema,
  apply,
};

export default mcPlugin;
