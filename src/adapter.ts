/**
 * `McGameAdapter`：`@wisp/play-api` `GameAdapter` 的 Minecraft 同进程 Cordis 实现。
 *
 *职责：
 *   1. 向 `ctx.play` 声明 `gameId: 'minecraft'`、`pluginId: 'wisp-plugin-minecraft'`、受限地址/身份 Schema 与 `playbook`；
 *   2. 在 `join(scope, { address, identity })` 时校验入参、建立 `McConnection`、创建 `CharacterRuntime`，
 *      并在专属实体级 Cordis disposer 中挂载全部 12 个核心 `mc_*` 工具（配置 `ysmCatalogPath` 时含 +2 个可选外观工具）与 `mc-world-view` 动态上下文；
 *   3. 在 `leave()`、掉线（`lost`）、死亡（`died`）或 `scope` 销毁时原子卸载全部已挂载工具、
 *      动态上下文与运行时资源，并向 `onBodyLost` 监听器上报断线/死亡事件；
 *   4. 响应 `kernel/halt` 与 `kernel/resume` 联动所有活跃实体的急停屏障与 Worker 硬中断；
 *   5. 支持通过插件配置注入 `botFactory` 以支持无实服的确定性离线集成测试。
 */

import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import {
  compileSchema,
  stableStringify,
  validateValue,
  type EntityScope,
  type Json,
  type JsonSchema,
  type ReflectionService,
} from '@wisp/plugin-api';
import type {
  GameAdapter,
  GamePlaybookProvider,
  GameUsernameCheck,
  JoinBodyResult,
  PlayWorldNoteEntry,
  PlayWorldNoteQueryFilter,
} from '@wisp/play-api';
import {
  buildMcEntityConfigSchema,
  resolveAppearancePolicyFromEntityConfig,
  resolveEntityAppearancePolicy,
  resolveMcPluginConfig,
  type McPluginConfig,
  type ResolvedMcPluginConfig,
} from './config-schema.js';
import { YsmCatalogCache } from './appearance/ysm-catalog.js';
import {
  McConnection,
  installSlotComponentProtocolPatch,
  makeMineflayerFactory,
  validateMcConfig,
  type BotFactory,
  type McConnectionConfig,
} from './connection/bot-session.js';
import { McNarrativeTracker } from './perception/narrative.js';
import type {
  WorldNoteUpsertPayload,
  WorldNotesBridge,
} from './perception/world-ledger.js';
import { createMcPlaybookProvider } from './playbook.js';
import { McReflexChannels } from './reflex/channels.js';
import {
  CharacterRuntime,
  normalizeBehaviorStorageEntityId,
  type CharacterActionRecordInput,
  type CharacterLiveStateSnapshot,
  type CharacterObservationEvent,
  type WorldCompanionSummary,
} from './runtime/character-runtime.js';
import { HaltBarrierRegistry } from './runtime/halt-barrier.js';
import { BlueprintStore } from './runtime/blueprint-store.js';
import { ProtectedZoneStore } from './runtime/protected-zone-store.js';
import { BlueprintCoBuildCoordinator } from './runtime/blueprint-cobuild.js';
import {
  BEHAVIOR_IDENTIFIER_RE,
  BehaviorScriptStore,
  WorkerScriptRunner,
  type BehaviorInspectResult,
  type BehaviorPatchEdit,
  type BehaviorReplaceResult,
  type BehaviorResetResult,
  type BehaviorResetTarget,
  type BehaviorSaveOptions,
  type BehaviorSummary,
  type BehaviorTestOptions,
  type BehaviorTestResult,
  type McVfsHost,
} from './sandbox/index.js';
import {
  registerMcEntityTools,
  type McTacticReflectionHost,
} from './tools.js';
import {
  MC_DEFAULT_MIN_TRIALS,
  MC_REFLECTION_DOMAIN,
  TacticStore,
  computeMatcherSpecificity,
  getOptionalReflectionService,
  runTacticSmokeTest,
  sanitizePartnerSummary,
  type CombatTacticSlot,
  type SmokeTestReport,
  type TacticMatcher,
  type TacticRecord,
} from './combat/index.js';
import type {
  BlueprintArchitectController,
  BlueprintDesignResult,
  McBlueprintArchitectHost,
} from './runtime/blueprint-architect.js';
import type { BlueprintSpec } from './runtime/blueprint-store.js';
import { MinecraftVisionService } from './vision/index.js';

/** 共享服务器地址 Schema（绝不含 `writeOnly` 字段）。 */
export const MC_ADDRESS_SCHEMA: JsonSchema = {
  type: 'object',
  title: 'Minecraft 服务器地址',
  properties: {
    host: {
      type: 'string',
      minLength: 1,
      description: '服务器主机名或 IP 地址',
    },
    port: {
      type: 'integer',
      minimum: 1,
      maximum: 65535,
      default: 25565,
      description: '服务器端口（1–65535）',
    },
    version: {
      type: 'string',
      description: '可选协议版本（省略或 auto 表示自动协商）',
    },
    offlineMode: {
      type: 'boolean',
      default: true,
      description: '离线模式（默认 true）',
    },
  },
  required: ['host', 'port'],
  additionalProperties: false,
};

/** 实体私有身份 Schema（仅需 `username`，允许首次入服沿用实体显示名）。 */
export const MC_IDENTITY_SCHEMA: JsonSchema = {
  type: 'object',
  title: 'Minecraft 角色身份',
  properties: {
    username: {
      type: 'string',
      minLength: 1,
      maxLength: 16,
      // 这里只留长度约束：`@wisp/plugin-api` 的 `compileSchema` 不支持 `pattern` 关键字，
      // 写上去会在编译期直接报错。真正的字符集规则由 `McGameAdapter.validateUsername`
      // 与 `validateMcConfig` 在协议层兜底。
      description: '游戏内用户名',
    },
  },
  required: ['username'],
  additionalProperties: false,
};

/** 面向慢脑 LLM 的 Minecraft 用户名规则提示（纯静态文本，不含任何身份值）。 */
export const MC_USERNAME_RULE_HINT =
  '3–16 位英文字母、数字或下划线（如 Arona、Arona_01），不可含空格、中文或特殊符号';

/** Minecraft Java 版标准用户名格式。 */
export const MC_USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;

const COMPILED_ADDRESS_SCHEMA = (() => {
  const res = compileSchema(MC_ADDRESS_SCHEMA);
  if (!res.ok) throw new Error(`MC_ADDRESS_SCHEMA invalid: ${res.message}`);
  return res.compiled;
})();

const COMPILED_IDENTITY_SCHEMA = (() => {
  const res = compileSchema(MC_IDENTITY_SCHEMA);
  if (!res.ok) throw new Error(`MC_IDENTITY_SCHEMA invalid: ${res.message}`);
  return res.compiled;
})();

interface ActiveEntityBinding {
  readonly entityId: string;
  readonly bodyId: string;
  readonly username: string;
  readonly displayName: string;
  readonly runtime: CharacterRuntime;
  readonly disposeTools: () => void;
  readonly disposeScopeEffect: (() => Promise<void> | void) | null;
}

type BodyLostListener = (entityId: string, kind: 'lost' | 'died', detail: string) => void;

function createDefaultMineflayerFactory(
  onIsolatedError?: (err: unknown, context: string) => void,
): BotFactory {
  let cachedFactory: BotFactory | null = null;
  return async (cfg) => {
    if (cachedFactory === null) {
      installSlotComponentProtocolPatch();
      const mf = createRequire(import.meta.url)('mineflayer') as {
        createBot: (opts: Record<string, unknown>) => unknown;
      };
      cachedFactory = makeMineflayerFactory(mf.createBot, {
        ...(onIsolatedError !== undefined ? { onIsolatedError } : {}),
      });
    }
    return await cachedFactory(cfg);
  };
}

/**
 * Minecraft 游戏适配器（实现 `@wisp/play-api` `GameAdapter`）。
 */
export class McGameAdapter implements GameAdapter, McTacticReflectionHost, McBlueprintArchitectHost, McVfsHost {
  readonly gameId = 'minecraft';
  readonly pluginId = 'wisp-plugin-minecraft';
  readonly displayName = 'Minecraft';
  readonly addressSchema: JsonSchema = MC_ADDRESS_SCHEMA;
  readonly identitySchema: JsonSchema = MC_IDENTITY_SCHEMA;
  readonly identityUsernameOnly = true;
  readonly usernameRuleHint = MC_USERNAME_RULE_HINT;
  readonly speechChannel = { channel: 'minecraft', toolName: 'mc_say' } as const;
  readonly playbook: GamePlaybookProvider;

  /**
   * 校验实体自选的角色名是否符合 Minecraft 规则。
   *
   * 内核在 `bindBody` 之前调用它，非法名字不会走到握手阶段，
   * 也不会污染存档或触发冷却。
   */
  validateUsername(username: string): GameUsernameCheck {
    if (typeof username !== 'string' || !MC_USERNAME_RE.test(username)) {
      return {
        ok: false,
        reason: 'Minecraft 用户名须为 3–16 位英文字母、数字或下划线（如 Arona、Arona_01）',
      };
    }
    return { ok: true };
  }

  /**
   * 按实体返回当前动态游玩插件配置 Schema（供桌面端「游玩 → 游玩插件配置」按伙伴渲染表单）。
   *
   * 已配置并加载出有效 YSM 模型清单时，动态提供默认外观下拉与允许切换衣柜勾选框；
   * 未配置 YSM 清单或清单不可用时返回 `null`。
   */
  async getEntityConfigSchema(_entityId: string): Promise<JsonSchema | null> {
    if (this.#ysmCatalogCache === null) return null;
    const loaded = await this.#ysmCatalogCache.load();
    if (!loaded.ok) return null;
    return buildMcEntityConfigSchema(loaded.catalog.models);
  }

  readonly #ctx: Context;
  readonly #config: ResolvedMcPluginConfig;
  readonly #ysmCatalogCache: YsmCatalogCache | null;
  readonly #dataDir: string;
  readonly #botFactory: BotFactory;
  readonly #haltBarriers = new HaltBarrierRegistry();
  readonly #reflexChannels = new McReflexChannels();
  readonly #narrative = new McNarrativeTracker();
  readonly #scriptRunner: WorkerScriptRunner;
  readonly #scriptStore: BehaviorScriptStore;
  readonly #blueprintStore: BlueprintStore;
  readonly #protectedZoneStore: ProtectedZoneStore;
  readonly #blueprintCoBuild: BlueprintCoBuildCoordinator;
  readonly #visionService: MinecraftVisionService | null;
  readonly #bindings = new Map<string, ActiveEntityBinding>();
  readonly #teardownPromises = new Map<string, Promise<void>>();
  readonly #bodyLostListeners = new Set<BodyLostListener>();
  readonly #pausedEntities = new Set<string>();

  #unsubGatePhase: (() => void) | null = null;
  #globalHalted = false;
  #globalHaltReason: string | null = null;
  #hasExplicitGlobalHaltReason = false;
  #disposed = false;
  #blueprintArchitect: BlueprintArchitectController | null = null;

  constructor(ctx: Context, rawConfig?: McPluginConfig) {
    this.#ctx = ctx;
    this.#config = resolveMcPluginConfig(rawConfig);
    this.#ysmCatalogCache =
      this.#config.ysmCatalogPath !== null
        ? new YsmCatalogCache(this.#config.ysmCatalogPath)
        : null;
    this.playbook = createMcPlaybookProvider({
      getRegistry: (entityId) => this.#bindings.get(entityId)?.runtime.getRegistryView() ?? null,
      getServerVersion: (entityId) => this.#bindings.get(entityId)?.runtime.getServerVersion() ?? null,
    });
    this.#botFactory =
      this.#config.botFactory ??
      createDefaultMineflayerFactory((err, context) => {
        this.#config.onIsolatedError?.('default', err, context);
      });

    this.#scriptRunner = new WorkerScriptRunner({
      maxScriptBytes: this.#config.maxScriptBytes,
      defaultRunTimeoutMs: this.#config.behaviorTimeoutMs,
    });

    const dataDir = this.#config.dataDir ?? this.#ctx.kernel.dataDir;
    this.#dataDir = dataDir;
    this.#scriptStore = new BehaviorScriptStore({
      dataDir,
      validator: this.#scriptRunner,
    });
    this.#blueprintStore = new BlueprintStore({
      dataDir,
      sharedByWorld: true,
    });
    this.#protectedZoneStore = new ProtectedZoneStore({
      dataDir,
      now: this.#config.now,
    });
    this.#blueprintCoBuild = new BlueprintCoBuildCoordinator({
      now: this.#config.now,
    });
    this.#visionService = this.#config.vision.enabled
      ? new MinecraftVisionService({
          config: this.#config.vision,
          dataDir,
        })
      : null;

    // 同步当前内核门控急停初态并订阅实时阶段变更（halting / halted / faulted / stopping 立即同步急停）
    const gate = this.#ctx.kernel?.gate;
    const phase = gate?.phase;
    if (phase === 'halted' || phase === 'halting' || phase === 'faulted' || phase === 'stopping') {
      this.#globalHalted = true;
      const initFault =
        typeof gate?.faultReason === 'string' && gate.faultReason.trim() !== ''
          ? gate.faultReason.trim()
          : null;
      this.#hasExplicitGlobalHaltReason = initFault !== null;
      this.#globalHaltReason = initFault ?? `kernel-${phase}`;
    }
    if (typeof gate?.onPhaseChange === 'function') {
      this.#unsubGatePhase = gate.onPhaseChange((nextPhase, faultReason) => {
        if (
          nextPhase === 'halting' ||
          nextPhase === 'halted' ||
          nextPhase === 'faulted' ||
          nextPhase === 'stopping'
        ) {
          const explicitFault =
            typeof faultReason === 'string' && faultReason.trim() !== ''
              ? faultReason.trim()
              : null;
          void this.#applyGlobalHalt(explicitFault ?? `kernel-${nextPhase}`, explicitFault === null);
        }
      });
    }
  }

  /** 将指定实体绑定进入目标 Minecraft 世界并挂载全部核心 `mc_*` 工具（及可选 YSM 外观工具）。 */
  async join(
    scope: EntityScope,
    input: { readonly address: Json; readonly identity: Json; readonly entityConfig?: Json },
  ): Promise<JoinBodyResult> {
    const addrDiags = validateValue(COMPILED_ADDRESS_SCHEMA, input.address);
    if (addrDiags.length > 0) {
      return {
        ok: false,
        reason: 'address-invalid',
        detail: addrDiags.map((d) => `${d.path}: ${d.message}`).join('; '),
      };
    }

    const idDiags = validateValue(COMPILED_IDENTITY_SCHEMA, input.identity);
    if (idDiags.length > 0) {
      return {
        ok: false,
        reason: 'identity-invalid',
        detail: idDiags.map((d) => `${d.path}: ${d.message}`).join('; '),
      };
    }

    const addrObj = input.address as Record<string, Json>;
    const idObj = input.identity as Record<string, Json>;
    const host = String(addrObj['host']);
    const port = Number(addrObj['port']);
    const username = String(idObj['username']);
    const rawVersion = addrObj['version'];
    const offlineMode = addrObj['offlineMode'] === undefined ? true : addrObj['offlineMode'] === true;

    const mcConfig: McConnectionConfig = {
      host,
      port,
      username,
      ...(typeof rawVersion === 'string' && rawVersion.trim() !== '' ? { version: rawVersion.trim() } : {}),
      offlineMode,
      viewDistance: this.#config.defaultViewDistance,
    };

    const configCheck = validateMcConfig(mcConfig);
    if (!configCheck.ok) {
      return { ok: false, reason: 'profile-invalid', detail: configCheck.reason };
    }

    // 建连前强制校验内核门控：急停或非运行态严禁建立游戏连接
    if (this.#isKernelHalted()) {
      return {
        ok: false,
        reason: 'kernel-halted',
        detail: '内核处于急停或非运行态，禁止建立游戏连接',
      };
    }

    // 若该实体已有旧绑定或在途异步 teardown（如断线/死亡后立即重连），
    // 必须串行等待旧身体清理完全结束再建连，防止旧 teardown 误删新身体的屏障或补发 onBodyLost
    while (this.#bindings.has(scope.entityId) || this.#teardownPromises.has(scope.entityId)) {
      if (this.#bindings.has(scope.entityId)) {
        await this.#teardownBinding(scope.entityId, null);
      } else {
        const pending = this.#teardownPromises.get(scope.entityId);
        if (pending !== undefined) await pending;
      }
    }

    // 等待旧 teardown 期间内核可能已切入急停，再次复检门控
    if (this.#isKernelHalted()) {
      return {
        ok: false,
        reason: 'kernel-halted',
        detail: '内核处于急停或非运行态，禁止建立游戏连接',
      };
    }

    const connection = new McConnection(mcConfig, this.#botFactory, {
      onIsolatedError: (err, context) => {
        this.#config.onIsolatedError?.(scope.entityId, err, context);
      },
    });

    try {
      await connection.connect();
    } catch (err) {
      return {
        ok: false,
        reason: 'body-connect-failed',
        detail: err instanceof Error ? err.message : String(err),
      };
    }

    // 建连期间若内核切入急停或非运行态，立即断开连接并拒绝绑定
    if (this.#isKernelHalted()) {
      await connection.disconnect().catch(() => {});
      return {
        ok: false,
        reason: 'kernel-halted',
        detail: '建连期间内核进入急停或非运行态，已立即断开连接',
      };
    }

    const bodyId = `mc-${scope.entityId}-${randomUUID().slice(0, 8)}`;
    const addressDigest = createHash('sha256').update(stableStringify(input.address)).digest('hex');
    const haltBarrier = this.#haltBarriers.forEntity(scope.entityId);
    if (this.#globalHalted) {
      haltBarrier.halt(this.#globalHaltReason ?? 'kernel-halt');
    }
    if (this.#pausedEntities.has(scope.entityId)) {
      haltBarrier.halt('entity-paused');
    }

    const displayNameRaw = (scope as { readonly config?: { readonly displayName?: unknown } }).config
      ?.displayName;
    const displayName = typeof displayNameRaw === 'string' ? displayNameRaw.trim() : '';
    const appearancePolicy =
      resolveAppearancePolicyFromEntityConfig(input.entityConfig) ??
      resolveEntityAppearancePolicy(this.#config.ysmEntityModels, {
        entityId: scope.entityId,
        displayName,
        username,
      });

    let lostDuringInit: { readonly kind: 'lost' | 'died'; readonly detail: string } | null = null;
    const runtime = new CharacterRuntime({
      entityId: scope.entityId,
      narrativeScopeKey: bodyId,
      username,
      host,
      port,
      connection,
      haltBarrier,
      reflexChannels: this.#reflexChannels,
      narrative: this.#narrative,
      scriptRunner: this.#scriptRunner,
      scriptStore: this.#scriptStore,
      blueprintStore: this.#blueprintStore,
      blueprintCoBuild: this.#blueprintCoBuild,
      onWorldBlueprintsChanged: (worldKey) => {
        this.#notifyWorldBlueprintsChanged(worldKey, scope.entityId);
      },
      protectedZoneStore: this.#protectedZoneStore,
      onWorldProtectedZonesChanged: (worldKey) => {
        this.#notifyWorldProtectedZonesChanged(worldKey, scope.entityId);
      },
      defaultViewDistance: this.#config.defaultViewDistance,
      speechMinIntervalMs: this.#config.speechMinIntervalMs,
      behaviorTimeoutMs: this.#config.behaviorTimeoutMs,
      maxScriptBytes: this.#config.maxScriptBytes,
      autonomyRadiusBlocks: this.#config.autonomyRadiusBlocks,
      stuckTimeoutMs: this.#config.stuckTimeoutMs,
      noSafeFoodCooldownMs: this.#config.noSafeFoodCooldownMs,
      perceptionIntervalMs: this.#config.perceptionIntervalMs,
      reflexIntervalMs: this.#config.reflexIntervalMs,
      damageCoalesceMs: this.#config.damageCoalesceMs,
      blackboxOptions: {
        enabled: true,
        dumpDir: join(
          this.#dataDir,
          'entities',
          normalizeBehaviorStorageEntityId(scope.entityId),
          'blackbox',
        ),
        entityId: scope.entityId,
        maxDumpFiles: 20,
        dumpCooldownMs: 2_000,
      },
      hostileNearbyRadius: this.#config.hostileNearbyRadius,
      ...(this.#config.ysmCatalogPath !== null ? { ysmCatalogPath: this.#config.ysmCatalogPath } : {}),
      ...(appearancePolicy !== null ? { appearancePolicy } : {}),
      appearanceMinIntervalMs: this.#config.appearanceMinIntervalMs,
      deathRecovery: this.#config.deathRecovery,
      deathRespawnTimeoutMs: this.#config.deathRespawnTimeoutMs,
      emoteMinIntervalMs: this.#config.emoteMinIntervalMs,
      now: this.#config.now,
      ...(this.#config.cerebellumBackend !== undefined
        ? { cerebellumBackend: this.#config.cerebellumBackend }
        : {}),
      ...(this.#visionService !== null ? { visionService: this.#visionService } : {}),
      onRequestBlueprintDesign: (req) => {
        if (!this.#blueprintArchitect) {
          return {
            ok: false,
            accepted: false,
            status: 'rejected',
            id: req.id,
            detail: '蓝图规划能力尚未就绪',
          };
        }
        return this.#blueprintArchitect.dispatchDesign(req);
      },
      getActiveBlueprintDesignId: () => this.#blueprintArchitect?.getActiveDesignId(scope.entityId) ?? null,
      getActiveBlueprintDesignIds: () => {
        const statuses = this.#getWorldBlueprintDesignStatuses(scope.entityId);
        return statuses.length > 0
          ? statuses.map((s) => s.id)
          : (this.#blueprintArchitect?.getActiveDesignIds(scope.entityId) ?? []);
      },
      getBlueprintDesignStatus: (id) => this.#getWorldBlueprintDesignStatuses(scope.entityId, id),
      cancelBlueprintDesign: (id, reason) =>
        this.#blueprintArchitect?.cancelDesign(scope.entityId, id, reason) ?? {
          ok: false,
          cancelledIds: [],
          detail: '蓝图规划能力尚未就绪',
        },
      isUserAccount: (speaker) => {
        try {
          return this.#ctx.play.isUserAccount(this.pluginId, speaker);
        } catch {
          return false;
        }
      },
      getWorldCompanions: () => this.#listOtherWorldCompanions(scope.entityId),
      worldNotes: this.#createWorldNotesBridge(scope.entityId, bodyId),
      recordSighting: (speaker) => {
        try {
          void this.#ctx.play
            .recordSighting({
              pluginId: this.pluginId,
              addressDigest,
              speakerName: speaker,
            })
            .catch(() => {});
        } catch {
          /* ignore */
        }
      },
      onObservation: (obs) => this.#forwardObservation(scope, obs),
      getReflection: () => getOptionalReflectionService(this.#ctx),
      onBodyLost: (kind, detail) => {
        if (this.#bindings.get(scope.entityId)?.bodyId === bodyId) {
          void this.#teardownBinding(scope.entityId, { kind, detail });
        } else {
          lostDuringInit = { kind, detail };
        }
      },
      onStateReport: (snapshot) => this.#publishLiveState(scope.entityId, bodyId, snapshot),
      onActionRecord: (entry) => this.#recordAction(scope.entityId, bodyId, entry),
      onIsolatedError: (err, context) => {
        this.#config.onIsolatedError?.(scope.entityId, err, context);
      },
    });

    // 预热 YSM 目录缓存，使 `hasEmoteCatalogConfigured()` 可在工具挂载前准确判定（缺目录异常仅隔离上报一次且不发加入提示）
    try {
      await runtime.warmupAppearanceCatalog();
    } catch (err) {
      await runtime.dispose().catch(() => {});
      return {
        ok: false,
        reason: 'appearance-warmup-failed',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
    if (this.#disposed || this.#isKernelHalted()) {
      await runtime.dispose().catch(() => {});
      return {
        ok: false,
        reason: 'kernel-halted',
        detail: '初始化期间内核进入急停或适配器已卸载，已断开连接',
      };
    }
    const initRespawning = runtime.isRespawning();
    if (lostDuringInit !== null || !runtime.isLive() || initRespawning) {
      await runtime.dispose().catch(() => {});
      const lost = lostDuringInit as { readonly kind: 'lost' | 'died'; readonly detail: string } | null;
      const diedDuringInit = lost?.kind === 'died' || initRespawning;
      return {
        ok: false,
        reason: diedDuringInit ? 'body-died-during-init' : 'body-connect-failed',
        detail: lost?.detail ?? (initRespawning ? '初始化期间角色在 Minecraft 中死亡' : '初始化期间游戏连接已断开'),
      };
    }

    // 在实体的 Cordis 上下文中挂载 12 个核心 mc_* 工具（及可选外观/动作工具）与 mc-world-view 动态上下文
    const disposeTools = registerMcEntityTools(scope, runtime);

    // 绑定到实体 scope 的 Cordis effect，防止实体删除时遗留孤儿连接或工具
    let disposeScopeEffect: (() => Promise<void> | void) | null = null;
    if (typeof scope.ctx.effect === 'function') {
      try {
        disposeScopeEffect = scope.ctx.effect(
          () => async () => {
            if (this.#bindings.get(scope.entityId)?.bodyId === bodyId) {
              await this.#teardownBinding(scope.entityId, null);
            }
          },
          `wisp-plugin-minecraft:entity:${scope.entityId}`,
        );
      } catch {
        // 若 scope.ctx 处于无 fiber 场景则由 leave / disposeAll 兜底回收
        disposeScopeEffect = null;
      }
    }

    this.#bindings.set(scope.entityId, {
      entityId: scope.entityId,
      bodyId,
      username,
      displayName,
      runtime,
      disposeTools,
      disposeScopeEffect,
    });

    runtime.startLoops();
    // 刚入服即推送首份实时状态槽快照，避免桌面端首屏等待首个周期采样才显示体征
    runtime.publishStateNow(true);
    return { ok: true, bodyId };
  }

  /** 主动离开世界并卸载该实体的全部已挂载 `mc_*` 工具、动态上下文与运行时。 */
  async leave(scope: EntityScope, _reason: string): Promise<void> {
    await this.#teardownBinding(scope.entityId, null);
  }

  /** 查询实体当前是否仍有活跃身体连接。 */
  isBodyLive(entityId: string): boolean {
    const binding = this.#bindings.get(entityId);
    return binding !== undefined && binding.runtime.isLive();
  }

  /** 订阅身体掉线/死亡事件，返回退订函数。 */
  onBodyLost(listener: BodyLostListener): () => void {
    this.#bodyLostListeners.add(listener);
    return () => {
      this.#bodyLostListeners.delete(listener);
    };
  }

  /**
   * 立即同步置位全局急停、触发所有活跃实体急停屏障与 Worker 硬中断（<20ms），
   * 并返回所有 Worker 终止完成的 Promise。
   */
  handleGlobalHalt(reason: string | null): Promise<void> {
    const raw = reason !== null && reason.trim() !== '' ? reason.trim() : null;
    return this.#applyGlobalHalt(raw ?? 'kernel-halt', raw === null);
  }

  #applyGlobalHalt(reason: string, isSynthetic: boolean): Promise<void> {
    this.#globalHalted = true;
    const effectiveReason =
      isSynthetic && this.#hasExplicitGlobalHaltReason && this.#globalHaltReason !== null
        ? this.#globalHaltReason
        : reason;
    if (!isSynthetic) {
      this.#hasExplicitGlobalHaltReason = true;
    }
    this.#globalHaltReason = effectiveReason;
    const tasks: Promise<void>[] = [];
    for (const binding of this.#bindings.values()) {
      tasks.push(binding.runtime.halt(effectiveReason));
    }
    return Promise.all(tasks).then(() => undefined);
  }

  /** 响应 `kernel/halt`：立即急停全部活跃实体并等待所有 Worker 终止。 */
  async haltAll(reason: string | null): Promise<void> {
    await this.handleGlobalHalt(reason);
  }

  /** 响应 `kernel/resume`：解除全部活跃实体全局急停屏障（保留 `entity-paused` 实体暂停态，绝不自动重启已中止脚本）。 */
  resumeAll(): void {
    this.#globalHalted = false;
    this.#globalHaltReason = null;
    this.#hasExplicitGlobalHaltReason = false;
    for (const binding of this.#bindings.values()) {
      if (this.#pausedEntities.has(binding.entityId)) {
        this.#haltBarriers.get(binding.entityId)?.retainOnlyReason('entity-paused');
        binding.runtime.publishStateNow(true);
      } else {
        binding.runtime.unhalt({ force: true });
      }
    }
  }

  /** 响应 `entity/status-changed`：实体暂停或删除时立即置位 `entity-paused` 屏障强杀活跃 Worker，恢复活跃时仅释放该原因。 */
  handleEntityStatusChange(entityId: string, status: string): void {
    if (status === 'paused' || status === 'deleting') {
      if (status === 'paused') {
        this.#pausedEntities.add(entityId);
      } else {
        this.#pausedEntities.delete(entityId);
      }
      const barrier = this.#haltBarriers.get(entityId);
      if (barrier !== null) {
        barrier.halt('entity-paused');
      }
      return;
    }

    if (status === 'active') {
      this.#pausedEntities.delete(entityId);
      const barrier = this.#haltBarriers.get(entityId);
      if (barrier !== null) {
        const res = barrier.releaseReason('entity-paused', { force: true });
        if (res.ok && res.stillHalted) {
          this.#bindings.get(entityId)?.runtime.publishStateNow(true);
        }
      }
    }
  }

  /** 获取某实体当前运行时（供诊断与测试使用）。 */
  getRuntime(entityId: string): CharacterRuntime | undefined {
    return this.#bindings.get(entityId)?.runtime;
  }

  /** 绑定/解绑插件级 `mc-blueprint` 建筑小脑控制器。 */
  setBlueprintArchitectController(controller: BlueprintArchitectController | null): void {
    this.#blueprintArchitect = controller;
  }

  /** 获取建筑小脑控制器实例（供测试或生命周期管理）。 */
  getBlueprintArchitectController(): BlueprintArchitectController | null {
    return this.#blueprintArchitect;
  }

  /** 获取插件级同世界共享蓝图库实例（供测试或诊断读取）。 */
  getBlueprintStore(): BlueprintStore {
    return this.#blueprintStore;
  }

  /** 获取插件级多伙伴协同施工协调器实例（供测试或诊断读取）。 */
  getBlueprintCoBuildCoordinator(): BlueprintCoBuildCoordinator {
    return this.#blueprintCoBuild;
  }

  /** 读取插件配置中的蓝图设计思考强度（供建筑设计后台循环透明消费）。 */
  getBlueprintReasoningEffort() {
    return this.#config.blueprintReasoningEffort;
  }

  /** 读取可选的外部 ACP 建筑设计师配置 ID（留空表示默认使用伙伴自身 API）。 */
  getBlueprintAcpProfile(): string {
    return this.#config.blueprintAcpProfile;
  }

  /** 读取外部 ACP 失败时是否自动回退到伙伴自身 API 的开关。 */
  getBlueprintAcpFallbackToBuiltin(): boolean {
    return this.#config.blueprintAcpFallbackToBuiltin;
  }

  /** 读取用户可扩展的建筑师 SKILL Markdown 目录（`<dataDir>/plugins-data/minecraft/architect-skills`）。 */
  getArchitectSkillsDir(): string {
    return join(this.#dataDir, 'plugins-data', 'minecraft', 'architect-skills');
  }

  /** 读取共享 RGB-D WebGL2 视觉引擎（供建筑师虚拟创造沙盘渲染真贴图多视角与剖面图）。 */
  getVisionService() {
    return this.#visionService;
  }

  getEntityBlueprintRuntimeContext(entityId: string) {
    const binding = this.#bindings.get(entityId);
    if (!binding) return null;
    return binding.runtime.getBlueprintRuntimeContext();
  }

  async commitDesignedBlueprint(entityId: string, spec: BlueprintSpec) {
    const binding = this.#bindings.get(entityId);
    if (!binding) {
      return { ok: false as const, error: `实体 "${entityId}" 当前未绑定活跃运行时` };
    }
    return await binding.runtime.commitDesignedBlueprint(spec);
  }

  notifyBlueprintDesignFinished(entityId: string, result: BlueprintDesignResult): void {
    this.#bindings.get(entityId)?.runtime.notifyBlueprintDesignFinished(result);
  }

  /** 插件卸载时清理全部活跃实体绑定与共享状态。 */
  async disposeAll(): Promise<void> {
    this.#disposed = true;
    if (this.#unsubGatePhase !== null) {
      try {
        this.#unsubGatePhase();
      } catch {
        /* ignore */
      }
      this.#unsubGatePhase = null;
    }
    const ids = [...this.#bindings.keys()];
    for (const entityId of ids) {
      await this.#teardownBinding(entityId, null);
    }
    if (this.#teardownPromises.size > 0) {
      await Promise.all([...this.#teardownPromises.values()]);
    }
    this.#pausedEntities.clear();
    this.#bodyLostListeners.clear();
    this.#haltBarriers.clear();
    this.#ysmCatalogCache?.clear();
    this.#narrative.clearAll();
    this.#blueprintCoBuild.clearAll();
    if (this.#visionService !== null) {
      await this.#visionService.dispose().catch(() => {});
    }
  }

  #notifyWorldBlueprintsChanged(worldKey: string, sourceEntityId: string): void {
    if (!worldKey) return;
    for (const [eid, binding] of this.#bindings.entries()) {
      if (eid === sourceEntityId) continue;
      if (binding.runtime.currentWorldKey() !== worldKey) continue;
      void binding.runtime.refreshSharedBlueprints(worldKey).catch(() => {});
    }
  }

  #notifyWorldProtectedZonesChanged(worldKey: string, sourceEntityId: string): void {
    if (!worldKey) return;
    for (const [eid, binding] of this.#bindings.entries()) {
      if (eid === sourceEntityId) continue;
      if (binding.runtime.currentWorldKey() !== worldKey) continue;
      binding.runtime.notifyWorldProtectedZonesChanged(worldKey);
    }
  }

  #getWorldBlueprintDesignStatuses(selfEntityId: string, id?: string) {
    if (!this.#blueprintArchitect) return [];
    const selfBinding = this.#bindings.get(selfEntityId);
    const selfWorldKey = selfBinding?.runtime.currentWorldKey() ?? '';
    const merged = [...this.#blueprintArchitect.getDesignStatus(selfEntityId, id)];
    const seen = new Set(merged.map((s) => `${s.id}:${s.phase}`));
    if (selfWorldKey !== '') {
      for (const [eid, binding] of this.#bindings.entries()) {
        if (eid === selfEntityId) continue;
        if (binding.runtime.currentWorldKey() !== selfWorldKey) continue;
        for (const st of this.#blueprintArchitect.getDesignStatus(eid, id)) {
          const key = `${st.id}:${st.phase}`;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(st);
        }
      }
    }
    return merged;
  }

  #listOtherWorldCompanions(selfEntityId: string): readonly WorldCompanionSummary[] {
    const selfBinding = this.#bindings.get(selfEntityId);
    const selfWorldKey = selfBinding?.runtime.currentWorldKey() ?? '';
    if (selfWorldKey === '') return [];
    const out: WorldCompanionSummary[] = [];
    for (const [eid, binding] of this.#bindings.entries()) {
      if (eid === selfEntityId) continue;
      if (!binding.runtime.isLive()) continue;
      if (binding.runtime.currentWorldKey() !== selfWorldKey) continue;
      out.push({
        entityId: binding.entityId,
        username: binding.username,
        displayName: binding.displayName,
      });
    }
    return out;
  }

  #isKernelHalted(): boolean {
    return this.#globalHalted || this.#ctx.kernel?.gate?.running === false;
  }

  #forwardObservation(scope: EntityScope, obs: CharacterObservationEvent): void {
    if (!this.#bindings.has(scope.entityId)) return;
    const sourceKind = obs.kind === 'chat' ? 'external' : 'observation';
    const wakeReason = obs.meta?.['wakeReason'];
    const rawOccurredAtMs = obs.occurredAtMs;
    const createdAtMs =
      typeof rawOccurredAtMs === 'number' && Number.isFinite(rawOccurredAtMs)
        ? Math.max(0, Math.trunc(rawOccurredAtMs))
        : Date.now();
    try {
      void scope
        .enqueueTrigger({
          sourceKind,
          sourceActorId: obs.sourceActorId,
          content: obs.content,
          allowSilence: true,
          createdAtMs,
          meta: obs.meta,
          ...(wakeReason === 'task-finished' ? { maxStepsPerTurn: 6 } : {}),
        })
        .catch((err) => {
          this.#config.onIsolatedError?.(scope.entityId, err, `enqueueTrigger:${obs.kind}`);
        });
    } catch (err) {
      this.#config.onIsolatedError?.(scope.entityId, err, `enqueueTrigger:sync:${obs.kind}`);
    }
  }

  #createWorldNotesBridge(entityId: string, bodyId: string): WorldNotesBridge {
    const fallbackEntry = (input: WorldNoteUpsertPayload): PlayWorldNoteEntry => {
      const nowMs = Math.max(0, Math.floor(this.#config.now()));
      return {
        key: input.key,
        value: input.value,
        updatedAt: new Date(nowMs).toISOString(),
        updatedAtMs: nowMs,
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        ...(input.tags !== undefined ? { tags: [...input.tags] } : {}),
      };
    };

    const isActiveBinding = (): boolean => {
      if (this.#disposed) return false;
      const binding = this.#bindings.get(entityId);
      return binding !== undefined && binding.bodyId === bodyId;
    };

    const reportIfUnexpected = (err: unknown, context: string): void => {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'WORLD_NOTES_BAD_ARG') return;
      this.#config.onIsolatedError?.(entityId, err, context);
    };

    return {
      get: async (key: string): Promise<PlayWorldNoteEntry | null> => {
        if (!isActiveBinding()) return null;
        const play = this.#ctx.play;
        if (typeof play?.getWorldNote !== 'function') return null;
        try {
          return (
            (await play.getWorldNote({
              entityId,
              pluginId: this.pluginId,
              bodyId,
              key,
            })) ?? null
          );
        } catch (err) {
          reportIfUnexpected(err, 'play:getWorldNote');
          return null;
        }
      },

      upsert: async (input: WorldNoteUpsertPayload): Promise<PlayWorldNoteEntry> => {
        if (!isActiveBinding()) return fallbackEntry(input);
        const play = this.#ctx.play;
        if (typeof play?.upsertWorldNote !== 'function') return fallbackEntry(input);
        try {
          return await play.upsertWorldNote({
            entityId,
            pluginId: this.pluginId,
            bodyId,
            key: input.key,
            value: input.value,
            ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
            ...(input.tags !== undefined ? { tags: input.tags } : {}),
          });
        } catch (err) {
          reportIfUnexpected(err, 'play:upsertWorldNote');
          return fallbackEntry(input);
        }
      },

      query: async (filter?: PlayWorldNoteQueryFilter): Promise<readonly PlayWorldNoteEntry[]> => {
        if (!isActiveBinding()) return [];
        const play = this.#ctx.play;
        if (typeof play?.queryWorldNotes !== 'function') return [];
        try {
          const res = await play.queryWorldNotes({
            entityId,
            pluginId: this.pluginId,
            bodyId,
            ...(filter !== undefined ? { filter } : {}),
          });
          return Array.isArray(res) ? res : [];
        } catch (err) {
          reportIfUnexpected(err, 'play:queryWorldNotes');
          throw err;
        }
      },

      remove: async (key: string): Promise<boolean> => {
        if (!isActiveBinding()) return false;
        const play = this.#ctx.play;
        if (typeof play?.removeWorldNote !== 'function') return false;
        try {
          return (
            (await play.removeWorldNote({
              entityId,
              pluginId: this.pluginId,
              bodyId,
              key,
            })) === true
          );
        } catch (err) {
          reportIfUnexpected(err, 'play:removeWorldNote');
          return false;
        }
      },
    };
  }

  #publishLiveState(
    entityId: string,
    bodyId: string,
    snapshot: CharacterLiveStateSnapshot,
  ): boolean {
    const binding = this.#bindings.get(entityId);
    if (binding === undefined || binding.bodyId !== bodyId) return false;
    const play = this.#ctx.play;
    if (typeof play?.reportState !== 'function') return false;
    try {
      play.reportState({
        entityId,
        pluginId: this.pluginId,
        bodyId,
        activity: snapshot.activity,
        slots: snapshot.slots,
        workingNotes: snapshot.workingNotes,
      });
      return true;
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      // 离场/重连交接瞬间内核侧可能已提前解绑该 bodyId，属于正常竞态，静默忽略
      if (code !== 'STATE_BODY_UNKNOWN') {
        this.#config.onIsolatedError?.(entityId, err, 'play:reportState');
      }
      return false;
    }
  }

  #clearLiveState(entityId: string, bodyId: string): void {
    const play = this.#ctx.play;
    if (typeof play?.clearState !== 'function') return;
    try {
      play.clearState({
        entityId,
        pluginId: this.pluginId,
        bodyId,
      });
    } catch (err) {
      this.#config.onIsolatedError?.(entityId, err, 'play:clearState');
    }
  }

  #recordAction(entityId: string, bodyId: string, entry: CharacterActionRecordInput): void {
    const binding = this.#bindings.get(entityId);
    if (binding === undefined || binding.bodyId !== bodyId) return;
    const play = this.#ctx.play;
    if (typeof play?.recordAction !== 'function') return;
    try {
      play.recordAction({
        entityId,
        pluginId: this.pluginId,
        bodyId,
        activityName: entry.activityName,
        kind: entry.kind,
        summary: entry.summary,
        ...(entry.collapseKey !== undefined ? { collapseKey: entry.collapseKey } : {}),
        ...(entry.errorSignature !== undefined ? { errorSignature: entry.errorSignature } : {}),
        ...(entry.count !== undefined ? { count: entry.count } : {}),
        ...(entry.outcome !== undefined ? { outcome: entry.outcome } : {}),
        ...(entry.salience !== undefined ? { salience: entry.salience } : {}),
        ...(entry.occurredAtMs !== undefined ? { occurredAtMs: entry.occurredAtMs } : {}),
      });
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      // 离场/重连交接瞬间内核侧可能已提前解绑该 bodyId，属于正常竞态，静默忽略
      if (code !== 'ACTION_BODY_UNKNOWN') {
        this.#config.onIsolatedError?.(entityId, err, 'play:recordAction');
      }
    }
  }

  getScriptStore(): BehaviorScriptStore {
    return this.#scriptStore;
  }

  storageEntityIdFor(entityId: string): string {
    return normalizeBehaviorStorageEntityId(entityId);
  }

  hasEntityBehaviorAccess(entityId: string): boolean {
    return !this.#disposed && this.#bindings.has(entityId);
  }

  async listEntityBehaviors(entityId: string): Promise<readonly BehaviorSummary[]> {
    const binding = this.#bindings.get(entityId);
    if (binding !== undefined) {
      return await binding.runtime.listBehaviors();
    }
    return await this.#scriptStore.list(normalizeBehaviorStorageEntityId(entityId));
  }

  async inspectEntityBehavior(
    entityId: string,
    behaviorName: string,
    version?: number,
  ): Promise<BehaviorInspectResult | null> {
    const binding = this.#bindings.get(entityId);
    if (binding !== undefined) {
      return await binding.runtime.inspectBehavior(behaviorName, version);
    }
    if (!BEHAVIOR_IDENTIFIER_RE.test(behaviorName)) return null;
    return await this.#scriptStore.inspect(normalizeBehaviorStorageEntityId(entityId), behaviorName, version);
  }

  #checkBehaviorWriteAllowed(entityId: string): { readonly code: string; readonly message: string } | null {
    if (this.#disposed) {
      return { code: 'ADAPTER_DISPOSED', message: 'Minecraft adapter has been disposed.' };
    }
    if (this.#isKernelHalted()) {
      return { code: 'KERNEL_HALTED', message: 'Minecraft kernel is halted.' };
    }
    const barrier = this.#haltBarriers.get(entityId);
    if (barrier?.isHalted) {
      return {
        code: 'ENTITY_HALTED',
        message: `Entity "${entityId}" is halted (${barrier.reason ?? 'halted'}).`,
      };
    }
    return null;
  }

  async wrapEntityBehavior(
    entityId: string,
    behaviorName: string,
    wrapperCode: string,
    note?: string,
    options?: BehaviorSaveOptions,
  ): Promise<BehaviorReplaceResult> {
    const blocked = this.#checkBehaviorWriteAllowed(entityId);
    if (blocked !== null) return { ok: false, diagnostics: [blocked] };
    const binding = this.#bindings.get(entityId);
    if (binding !== undefined) {
      return await binding.runtime.wrapBehavior(behaviorName, wrapperCode, note, options);
    }
    if (!BEHAVIOR_IDENTIFIER_RE.test(behaviorName)) {
      return {
        ok: false,
        diagnostics: [{ code: 'INVALID_BEHAVIOR_NAME', message: `Invalid behavior name "${behaviorName}".` }],
      };
    }
    return await this.#scriptStore.wrap(
      normalizeBehaviorStorageEntityId(entityId),
      behaviorName,
      wrapperCode,
      note,
      options,
    );
  }

  async patchEntityBehavior(
    entityId: string,
    behaviorName: string,
    edits: readonly BehaviorPatchEdit[],
    note?: string,
    options?: BehaviorSaveOptions,
  ): Promise<BehaviorReplaceResult> {
    const blocked = this.#checkBehaviorWriteAllowed(entityId);
    if (blocked !== null) return { ok: false, diagnostics: [blocked] };
    const binding = this.#bindings.get(entityId);
    if (binding !== undefined) {
      return await binding.runtime.patchBehavior(behaviorName, edits, note, options);
    }
    if (!BEHAVIOR_IDENTIFIER_RE.test(behaviorName)) {
      return {
        ok: false,
        diagnostics: [{ code: 'INVALID_BEHAVIOR_NAME', message: `Invalid behavior name "${behaviorName}".` }],
      };
    }
    return await this.#scriptStore.patch(
      normalizeBehaviorStorageEntityId(entityId),
      behaviorName,
      edits,
      note,
      options,
    );
  }

  async replaceEntityBehavior(
    entityId: string,
    behaviorName: string,
    code: string,
    note?: string,
    options?: BehaviorSaveOptions,
  ): Promise<BehaviorReplaceResult> {
    const blocked = this.#checkBehaviorWriteAllowed(entityId);
    if (blocked !== null) return { ok: false, diagnostics: [blocked] };
    const binding = this.#bindings.get(entityId);
    if (binding !== undefined) {
      return await binding.runtime.replaceBehavior(behaviorName, code, note, options);
    }
    if (!BEHAVIOR_IDENTIFIER_RE.test(behaviorName)) {
      return {
        ok: false,
        diagnostics: [{ code: 'INVALID_BEHAVIOR_NAME', message: `Invalid behavior name "${behaviorName}".` }],
      };
    }
    return await this.#scriptStore.replace(
      normalizeBehaviorStorageEntityId(entityId),
      behaviorName,
      code,
      note,
      options,
    );
  }

  async testEntityBehavior(
    entityId: string,
    behaviorName: string,
    options: BehaviorTestOptions,
  ): Promise<BehaviorTestResult> {
    const blocked = this.#checkBehaviorWriteAllowed(entityId);
    if (blocked !== null) {
      return { ok: false, name: behaviorName, mode: options.mode, diagnostics: [blocked] };
    }
    const binding = this.#bindings.get(entityId);
    if (binding !== undefined) {
      return await binding.runtime.testBehavior(behaviorName, options);
    }
    if (!BEHAVIOR_IDENTIFIER_RE.test(behaviorName)) {
      return {
        ok: false,
        name: behaviorName,
        mode: options.mode,
        diagnostics: [{ code: 'INVALID_BEHAVIOR_NAME', message: `Invalid behavior name "${behaviorName}".` }],
      };
    }
    return await this.#scriptStore.testCandidate(
      normalizeBehaviorStorageEntityId(entityId),
      behaviorName,
      options,
    );
  }

  async resetEntityBehavior(
    entityId: string,
    behaviorName: string,
    target: BehaviorResetTarget = 'builtin',
  ): Promise<BehaviorResetResult> {
    const blocked = this.#checkBehaviorWriteAllowed(entityId);
    if (blocked !== null) return { ok: false, reason: blocked.message };
    const binding = this.#bindings.get(entityId);
    if (binding !== undefined) {
      return await binding.runtime.resetBehavior(behaviorName, target);
    }
    if (!BEHAVIOR_IDENTIFIER_RE.test(behaviorName)) {
      return { ok: false, reason: `Invalid behavior name "${behaviorName}".` };
    }
    return await this.#scriptStore.reset(normalizeBehaviorStorageEntityId(entityId), behaviorName, target);
  }

  async listEntityTactics(entityId: string, slot?: CombatTacticSlot): Promise<readonly TacticRecord[]> {
    const binding = this.#bindings.get(entityId);
    if (binding !== undefined) {
      return await binding.runtime.listTactics(slot);
    }
    return await new TacticStore(this.#dataDir).list(normalizeBehaviorStorageEntityId(entityId), slot);
  }

  async inspectEntityTactic(entityId: string, expId: string): Promise<TacticRecord | null> {
    const binding = this.#bindings.get(entityId);
    if (binding !== undefined) {
      return await binding.runtime.inspectTactic(expId);
    }
    return await new TacticStore(this.#dataDir).findByExpId(normalizeBehaviorStorageEntityId(entityId), expId);
  }

  async testEntityTactic(
    entityId: string,
    input: {
      readonly slot: CombatTacticSlot;
      readonly code: string;
      readonly matcher: TacticMatcher;
    },
  ): Promise<SmokeTestReport> {
    const binding = this.#bindings.get(entityId);
    if (binding !== undefined) {
      return await binding.runtime.testTacticCandidate(input);
    }
    return await runTacticSmokeTest({
      ...input,
      ...(this.#config.maxScriptBytes > 0 ? { maxScriptBytes: this.#config.maxScriptBytes } : {}),
    });
  }

  async proposeEntityTactic(
    entityId: string,
    input: {
      readonly slot: CombatTacticSlot;
      readonly expId?: string;
      readonly name: string;
      readonly summary?: string;
      readonly matcher: TacticMatcher;
      readonly rationale: string;
      readonly code: string;
    },
  ): Promise<{
    readonly ok: boolean;
    readonly record?: TacticRecord;
    readonly smokeReport: SmokeTestReport;
    readonly error?: string;
  }> {
    const blocked = this.#checkBehaviorWriteAllowed(entityId);
    if (blocked !== null) {
      return {
        ok: false,
        smokeReport: { ok: false, diagnostics: [blocked], scenarios: [] },
        error: blocked.message,
      };
    }
    const binding = this.#bindings.get(entityId);
    if (binding !== undefined) {
      return await binding.runtime.proposeTactic(input);
    }
    const smokeReport = await runTacticSmokeTest({
      slot: input.slot,
      code: input.code,
      matcher: input.matcher,
      ...(this.#config.maxScriptBytes > 0 ? { maxScriptBytes: this.#config.maxScriptBytes } : {}),
    });
    if (!smokeReport.ok) {
      return {
        ok: false,
        smokeReport,
        error: smokeReport.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ') || 'smoke test failed',
      };
    }
    const nowMs = this.#config.now();
    const store = new TacticStore(this.#dataDir);
    const normId = normalizeBehaviorStorageEntityId(entityId);
    const expId = (input.expId?.trim() || `mc-${nowMs.toString(36)}`).replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 64);
    if (expId.startsWith('baseline_')) {
      return {
        ok: false,
        smokeReport,
        error: `禁止使用保留基线前缀 "baseline_" 作为战术 ID: ${expId}`,
      };
    }
    const prev = await store.findByExpId(normId, expId);
    if (prev && prev.slot !== input.slot) {
      return {
        ok: false,
        smokeReport,
        error: `战术 ID "${expId}" 已存在于槽位 ${prev.slot}，请更换 expId 后再写入 ${input.slot}`,
      };
    }
    const record: TacticRecord = {
      expId,
      domain: MC_REFLECTION_DOMAIN,
      slot: input.slot,
      name: input.name.trim().slice(0, 60) || expId,
      summary: sanitizePartnerSummary(input.summary ?? prev?.summary, input.rationale),
      version: prev ? prev.version + 1 : 1,
      matcher: input.matcher,
      specificity: computeMatcherSpecificity(input.matcher),
      status: 'testing',
      rationale: input.rationale.trim().slice(0, 200),
      code: input.code,
      minTrials: MC_DEFAULT_MIN_TRIALS,
      createdAtMs: prev?.createdAtMs ?? nowMs,
      updatedAtMs: nowMs,
    };
    await store.save(normId, record);
    const svc = getOptionalReflectionService(this.#ctx);
    if (svc && typeof svc.registerExperiment === 'function') {
      await svc.registerExperiment(entityId, {
        expId: record.expId,
        domain: MC_REFLECTION_DOMAIN,
        slot: record.slot,
        name: record.name,
        version: record.version,
        matcher: record.matcher as unknown as Readonly<Record<string, Json>>,
        specificity: record.specificity,
        artifactRef: `tactic:${record.slot}:${record.expId}`,
        rationale: record.rationale,
        status: 'testing',
        minTrials: MC_DEFAULT_MIN_TRIALS,
      });
    }
    return { ok: true, record, smokeReport };
  }

  async #teardownBinding(
    entityId: string,
    lostEvent: { readonly kind: 'lost' | 'died'; readonly detail: string } | null,
  ): Promise<void> {
    const binding = this.#bindings.get(entityId);
    if (binding === undefined) {
      const inFlight = this.#teardownPromises.get(entityId);
      if (inFlight !== undefined) {
        await inFlight;
      }
      return;
    }
    // 先移除索引，确保幂等与重入安全（disposeScopeEffect 回调再次进入将立即返回）
    this.#bindings.delete(entityId);
    this.#blueprintCoBuild.unregisterCompanion(entityId);

    // 0. 同步按 bodyId 精准清理内核内存中的实时状态槽（避免误删已重连的新身体状态）
    this.#clearLiveState(entityId, binding.bodyId);

    // 1. 同步立即卸载全部已挂载 mc_* 工具与 mc-world-view 动态上下文
    try {
      binding.disposeTools();
    } catch (err) {
      this.#config.onIsolatedError?.(entityId, err, 'teardown:disposeTools');
    }

    // 2. 启动异步资源回收并立即登记进 #teardownPromises，保证后续零间隔 join() 必串行等待回收完成
    const task = (async (): Promise<void> => {
      if (binding.disposeScopeEffect !== null) {
        try {
          await binding.disposeScopeEffect();
        } catch {
          /* ignore */
        }
      }

      try {
        await binding.runtime.dispose();
      } finally {
        this.#haltBarriers.delete(entityId);
      }
    })();

    this.#teardownPromises.set(entityId, task);

    // 3. 在首个 await 之前同步广播 onBodyLost，确保上层 PlayBroker.onBodyEvent 先于任何零间隔
    //    play.join 抢占实体锁完成旧会话结算，不会倒过来抹掉重连后的新身体存档与状态槽
    if (lostEvent !== null) {
      for (const listener of [...this.#bodyLostListeners]) {
        try {
          listener(entityId, lostEvent.kind, lostEvent.detail);
        } catch (err) {
          this.#config.onIsolatedError?.(entityId, err, `onBodyLost:${lostEvent.kind}`);
        }
      }
    }

    try {
      await task;
    } finally {
      if (this.#teardownPromises.get(entityId) === task) {
        this.#teardownPromises.delete(entityId);
      }
    }
  }
}
