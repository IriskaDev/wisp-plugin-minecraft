/**
 * Worker 沙箱行动脚本系统统一导出入口。
 */

export * from './types.js';
export {
  StaticValidator,
  scanJsSource,
  validateScriptStatic,
  type ScannedJsSource,
  type StaticValidatorOptions,
} from './static-validator.js';
export {
  parseModuleExports,
  transformModuleExports,
  validateMetaObject,
  type ExportTransformResult,
  type ParsedModuleExportsResult,
} from './worker-bootstrap.js';
export {
  WorkerScriptRunner,
  type WorkerScriptRunnerOptions,
} from './script-runner.js';
export {
  runBlueprintDraftJs,
  type RunBlueprintDraftJsInput,
  type RunBlueprintDraftJsResult,
} from './blueprint-draft-runner.js';
export {
  BehaviorScriptStore,
  DEFAULT_MAX_CONSECUTIVE_LOGICAL_FAILURES,
  applyBehaviorPatchEdits,
  composeWrappedBehavior,
  computeCodeSha256,
  type BehaviorScriptStoreOptions,
  type ScriptValidatorLike,
} from './script-store.js';
export {
  MC_VFS_DOCS_FILE,
  MC_VFS_INVOCATION_DISCIPLINE,
  MC_VFS_MOUNT_PATH,
  createMcRuntimeVfsHost,
  createMcVfsMountSpec,
  registerMcVfsMount,
  type McRuntimeVfsSource,
  type McVfsHost,
} from './mc-vfs-mount.js';
