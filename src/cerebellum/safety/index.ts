/**
 * Cerebellum v2 Layer 2：安全挖掘与建筑保护引擎导出入口。
 */

export {
  FALLBACK_BLOCK_SEMANTICS_ADAPTER,
  FootingGuard,
  createFallbackBlockSemanticsAdapter,
  toIntBlockPos,
  type FootingGuardOptions,
  type FootprintCell,
} from './footing-guard.js';

export {
  FiveNeighborSafety,
  type FiveNeighborSafetyOptions,
  type NeighborSafetyInspection,
  type NeighborSafetyOptions,
} from './neighbor-safety.js';

export {
  ProtectedZoneRegistry,
  type ProtectedZoneRegistryOptions,
} from './protected-zones.js';

export {
  AMBIGUOUS_BUILDING_EXACT,
  AMBIGUOUS_BUILDING_SUFFIXES,
  BuildingProtectionClassifier,
  DigSafetyEvaluator,
  FUNCTIONAL_ANCHOR_EXTRA_EXACT,
  FUNCTIONAL_ANCHOR_EXTRA_SUFFIXES,
  STRONG_ARTIFICIAL_BUILDING_EXACT,
  type BuildingProtectionClassifierOptions,
  type DigSafetyEvaluatorOptions,
} from './building-protection.js';
