/**
 * `@wisp/plugin-minecraft` 插件配置受限 JSON Schema 与运行时配置解析。
 *
 * 严格遵循 `@wisp/plugin-api` 的受限 JSON Schema 子集：
 *   - 只使用受支持的关键字；
 *   - 所有数值边界必须是有限安全整数；
 *   - 构建时由 `scripts/copy-plugin-assets.mjs` 校验并导出至 `dist/config-schema.json`。
 */

import type { JsonSchema } from '@wisp/plugin-api';
import type { BotFactory } from './connection/bot-session.js';
import type { CerebellumMovementBackend } from './primitives/movement.js';
import type { VisionConfig } from './vision/types.js';

/** 可序列化的 RGB-D 视觉与 OpenCV 快速识别配置。 */
export type McVisionConfig = VisionConfig;

/** 实体在 Minecraft 中死亡时的生命周期恢复策略。 */
export type McDeathRecoveryPolicy = 'teardown' | 'respawn';

/** 后台建筑蓝图设计的思考强度策略（`inherit` 表示跟随伙伴主思考强度）。 */
export type McBlueprintReasoningEffort = 'inherit' | 'none' | 'low' | 'medium' | 'high' | 'max';

/** 单个伙伴的 YSM 外观绑定规则对象。 */
export interface McEntityAppearanceRule {
  /** 入服/恢复活跃后自动切换的默认模型（支持 modelId 或目录中唯一的模型名，也支持 "default"）。 */
  readonly defaultModel?: string;
  /** 允许该伙伴查看与切换的衣柜白名单（不配或仅含 1 项且与 defaultModel 一致时视为固定单模）。 */
  readonly wardrobe?: readonly string[];
}

/** 单个伙伴的外观配置：支持直接填写模型名/modelId 字符串简写，或传入规则对象。 */
export type McEntityAppearanceBinding = string | McEntityAppearanceRule;

/** 按伙伴绑定的 YSM 模型规则表（键支持 entityId、displayName、username 或末尾带 `*` 的前缀通配）。 */
export type McEntityAppearanceMap = Readonly<Record<string, McEntityAppearanceBinding>>;

/** 规范化后的单条伙伴外观策略。 */
export interface ResolvedEntityAppearanceRule {
  readonly defaultModel: string | null;
  readonly wardrobe: readonly string[] | null;
  readonly fixedSingleModel: boolean;
}

/** 针对具体入服伙伴解析后的 YSM 外观策略。 */
export interface ResolvedEntityAppearancePolicy extends ResolvedEntityAppearanceRule {
  readonly matchedKey: string;
}

/** 可序列化的插件 JSON 配置项（与 `dist/config-schema.json` 一一对应）。 */
export interface McPluginJsonConfig {
  /** 默认最大感知视野距离（格，4–128，默认 32）。 */
  readonly defaultViewDistance?: number;
  /** 单实体在游戏公屏发言的最小间隔（毫秒，0–60000，默认 2000）。 */
  readonly speechMinIntervalMs?: number;
  /** 沙箱行动脚本单次运行的默认超时上限（毫秒，1000–300000，默认 60000）。 */
  readonly behaviorTimeoutMs?: number;
  /** 行动脚本（含 custom / `patch` / `wrap` 合成产物）与战斗战术最大 UTF-8 字节数（0 表示不限制，默认 0）。 */
  readonly maxScriptBytes?: number;
  /** 可选：主线程自主活动半径硬围栏（格，12–512；省略 / null / 0 表示不限制）。 */
  readonly autonomyRadiusBlocks?: number | null;
  /** 可选：YSM 模型目录清单 `wisp-ysm-catalog.json`（或包含该文件的目录）路径。 */
  readonly ysmCatalogPath?: string;
  /** 死亡恢复策略：`'teardown'` 立即销毁身体并上报 `died`；`'respawn'` 保持会话自动重生（默认 `'respawn'`）。 */
  readonly deathRecovery?: McDeathRecoveryPolicy;
  /** 后台建筑蓝图设计的思考强度（默认 `'max'`；设为 `'inherit'` 跟随伙伴主思考强度）。 */
  readonly blueprintReasoningEffort?: McBlueprintReasoningEffort;
  /** 可选：将后台建筑蓝图设计外包给 Wisp 外部 CLI/ACP 代理的配置 ID（留空则默认使用伙伴自身 API）。 */
  readonly blueprintAcpProfile?: string;
  /** 可选：外部 ACP 代理不可用、超时或未完成提交时，是否自动回退到伙伴自身 API（默认 `true`）。 */
  readonly blueprintAcpFallbackToBuiltin?: boolean;
  /** 可选：双轨视觉系统配置（真实 3D WebGL 渲染 + OpenCV WASM 景深快速识别）。 */
  readonly vision?: McVisionConfig;
}

/** 插件运行时完整配置（在 JSON 配置之外支持测试/宿主程序化注入依赖）。 */
export interface McPluginConfig extends McPluginJsonConfig {
  /** 可选（仅程序化/兼容旧配置）：按伙伴配置 YSM 默认外观模型与衣柜白名单；桌面端请改用伙伴级「游玩插件配置」。 */
  readonly ysmEntityModels?: McEntityAppearanceMap;
  /** 可选：外观切模指令最小间隔（毫秒，0–60000，默认 1500）。 */
  readonly appearanceMinIntervalMs?: number;
  /** 可选：YSM 动作轮盘触发最小间隔（毫秒，0–60000，默认 1000；stop 免冷却）。 */
  readonly emoteMinIntervalMs?: number;
  /** 可选 Bot 工厂注入（离线测试可传入假 Bot 替身；省略时按需加载 mineflayer）。 */
  readonly botFactory?: BotFactory;
  /** 可选 Cerebellum v2 移动后端覆盖（程序化/单测可传入自定义后端或 `null` 禁用）。 */
  readonly cerebellumBackend?: CerebellumMovementBackend | null;
  /** 可选脚本持久化根目录覆盖（默认取 `ctx.kernel.dataDir`）。 */
  readonly dataDir?: string;
  /** 周期感知采样间隔（毫秒，默认 1000；<= 0 时不启动定时器）。 */
  readonly perceptionIntervalMs?: number;
  /** 周期反射泵间隔（毫秒，默认 400；<= 0 时不启动定时器）。 */
  readonly reflexIntervalMs?: number;
  /** 伤害事件防风暴合并窗口（毫秒，默认 25；0 表示微任务合并）。 */
  readonly damageCoalesceMs?: number;
  /** 持续模式反卡死看门狗阈值（毫秒，默认 12000）。 */
  readonly stuckTimeoutMs?: number;
  /** 近距敌对生物触发 `on-threat-nearby` 反射的水平/空间距离阈值（格，默认 8）。 */
  readonly hostileNearbyRadius?: number;
  /** 缺安全食物或低饱食同级状态重复提醒冷却窗口（毫秒，默认 240000 / 4 分钟）。 */
  readonly noSafeFoodCooldownMs?: number;
  /** 死亡恢复等待 `spawn` 的超时阈值（毫秒，仅运行时/测试覆写，默认 15000）。 */
  readonly deathRespawnTimeoutMs?: number;
  /** 可选时钟注入（默认 `Date.now`）。 */
  readonly now?: () => number;
  /** 可选单实体 bot 异常隔离回调。 */
  readonly onIsolatedError?: (entityId: string, err: unknown, context: string) => void;
}

/** 归一化后的确定配置值。 */
export interface ResolvedMcPluginConfig {
  readonly defaultViewDistance: number;
  readonly speechMinIntervalMs: number;
  readonly behaviorTimeoutMs: number;
  readonly maxScriptBytes: number;
  readonly autonomyRadiusBlocks: number | null;
  readonly perceptionIntervalMs: number;
  readonly reflexIntervalMs: number;
  readonly damageCoalesceMs: number;
  readonly stuckTimeoutMs: number;
  readonly hostileNearbyRadius: number;
  readonly noSafeFoodCooldownMs: number;
  readonly ysmCatalogPath: string | null;
  readonly ysmEntityModels: Readonly<Record<string, ResolvedEntityAppearanceRule>>;
  readonly appearanceMinIntervalMs: number;
  readonly deathRecovery: McDeathRecoveryPolicy;
  readonly blueprintReasoningEffort: McBlueprintReasoningEffort;
  readonly blueprintAcpProfile: string;
  readonly blueprintAcpFallbackToBuiltin: boolean;
  readonly deathRespawnTimeoutMs: number;
  readonly emoteMinIntervalMs: number;
  readonly vision: McVisionConfig & { readonly enabled: boolean };
  readonly now: () => number;
  readonly botFactory?: BotFactory;
  readonly cerebellumBackend?: CerebellumMovementBackend | null;
  readonly dataDir?: string;
  readonly onIsolatedError?: (entityId: string, err: unknown, context: string) => void;
}

export const DEFAULT_VIEW_DISTANCE = 32;
export const DEFAULT_SPEECH_MIN_INTERVAL_MS = 2000;
export const DEFAULT_BEHAVIOR_TIMEOUT_MS = 60_000;
export const DEFAULT_AUTONOMY_RADIUS_BLOCKS: number | null = null;
export const DEFAULT_PERCEPTION_INTERVAL_MS = 1000;
export const DEFAULT_REFLEX_INTERVAL_MS = 400;
export const DEFAULT_DAMAGE_COALESCE_MS = 25;
export const DEFAULT_STUCK_TIMEOUT_MS = 12_000;
export const DEFAULT_HOSTILE_NEARBY_RADIUS = 8;
export const DEFAULT_NO_SAFE_FOOD_COOLDOWN_MS = 240_000;
export const DEFAULT_APPEARANCE_MIN_INTERVAL_MS = 1_500;
export const DEFAULT_DEATH_RECOVERY: McDeathRecoveryPolicy = 'respawn';
export const DEFAULT_BLUEPRINT_REASONING_EFFORT: McBlueprintReasoningEffort = 'max';
export const DEFAULT_BLUEPRINT_ACP_PROFILE = '';
export const DEFAULT_BLUEPRINT_ACP_FALLBACK_TO_BUILTIN = true;
export const DEFAULT_DEATH_RESPAWN_TIMEOUT_MS = 15_000;
export const DEFAULT_EMOTE_MIN_INTERVAL_MS = 1_000;

/** 供 `@wisp/plugin-api` `compileSchema` 与桌面端配置表单消费的受限 JSON Schema。 */
export const MC_PLUGIN_CONFIG_SCHEMA: JsonSchema = {
  type: 'object',
  title: 'Minecraft 插件配置',
  description: '配置 Minecraft 适配器的视野范围、公屏发言节流与沙箱行为/战术脚本安全上限。',
  properties: {
    defaultViewDistance: {
      type: 'integer',
      title: '默认视野半径',
      description: '实体感知默认最大视野距离（格，4–128）',
      minimum: 4,
      maximum: 128,
      default: DEFAULT_VIEW_DISTANCE,
    },
    speechMinIntervalMs: {
      type: 'integer',
      title: '发言最小间隔 (ms)',
      description: '单具身体向游戏公屏发言的最小间隔毫秒数（防刷屏限速）',
      minimum: 0,
      maximum: 60000,
      default: DEFAULT_SPEECH_MIN_INTERVAL_MS,
    },
    behaviorTimeoutMs: {
      type: 'integer',
      title: '行为脚本超时上限 (ms)',
      description: '沙箱行动脚本单次运行的默认超时上限（毫秒）',
      minimum: 1000,
      maximum: 300000,
      default: DEFAULT_BEHAVIOR_TIMEOUT_MS,
    },
    maxScriptBytes: {
      type: 'integer',
      title: '脚本体积上限 (bytes)',
      description: '行动脚本（含 custom / patch / wrap 合成产物）与战斗战术允许的最大 UTF-8 字节数（0 表示不限制）',
      minimum: 0,
      default: 0,
    },
    autonomyRadiusBlocks: {
      type: ['integer', 'null'],
      title: '可选自主活动半径围栏 (格)',
      description: '可选：McSupervisor 允许移动、挖掘与放置的最大水平活动半径（格，12–512；null 或 0 表示不限制）',
      minimum: 0,
      maximum: 512,
      default: DEFAULT_AUTONOMY_RADIUS_BLOCKS,
    },
    ysmCatalogPath: {
      type: 'string',
      title: 'YSM 模型目录清单路径',
      description:
        '可选：YSM wisp-ysm-catalog.json（或包含该文件的目录）路径；配置后实体可查看可选模型并自由切换，亦可在各伙伴单独的「游玩插件配置」中指定默认模型或衣柜（留空关闭）',
      maxLength: 512,
      default: '',
    },
    deathRecovery: {
      type: 'string',
      title: '死亡恢复策略',
      description: '实体在游戏中死亡后的会话处理方式：respawn 保持连接自动重生（默认）；teardown 上报死亡并卸载身体',
      enum: ['teardown', 'respawn'],
      default: DEFAULT_DEATH_RECOVERY,
    },
    blueprintReasoningEffort: {
      type: 'string',
      title: '蓝图设计思考强度',
      description:
        '建筑蓝图后台设计的思考强度：max 最高（默认）、inherit 跟随伙伴档案主设置，或显式指定 none / low / medium / high / max',
      enum: ['inherit', 'none', 'low', 'medium', 'high', 'max'],
      default: DEFAULT_BLUEPRINT_REASONING_EFFORT,
    },
    blueprintAcpProfile: {
      type: 'string',
      title: '蓝图设计外部 CLI 代理（ACP）',
      description:
        '可选：从「服务商 → 外部 CLI 代理（ACP）」中已启用的代理（如 AGY）接管建筑蓝图后台设计；留空或未启用时默认使用伙伴自身 API。',
      format: 'acp-profile',
      maxLength: 64,
      default: DEFAULT_BLUEPRINT_ACP_PROFILE,
    },
    blueprintAcpFallbackToBuiltin: {
      type: 'boolean',
      title: '外部 ACP 失败时自动回退',
      description: '外部 CLI 代理不可用、超时或未提交合法蓝图时，自动回退到伙伴自身 API 完成设计（默认开启）',
      default: DEFAULT_BLUEPRINT_ACP_FALLBACK_TO_BUILTIN,
    },
    vision: {
      type: 'object',
      title: 'RGB-D 图像视觉与 OpenCV 快速识别',
      description:
        '可选：启用后向实体挂载 mc_vision_look（慢速真看图）、mc_vision_cv（快速 OpenCV+景深）与 mc_vision_pattern（自编视觉模式管理）工具。',
      properties: {
        enabled: {
          type: 'boolean',
          title: '启用视觉工具',
          description: '是否挂载 RGB-D 视觉与 OpenCV 快速识别工具（默认关闭）',
          default: false,
        },
        clientJarPath: {
          type: 'string',
          title: 'MC 客户端 JAR 路径',
          description: '用于读取原版方块模型与纹理的客户端 JAR 路径（同时自动探测同级启用材质包与 mods 贴图）',
          maxLength: 512,
          default: '',
        },
        resourcePackPaths: {
          type: 'array',
          title: '附加材质包路径列表（可选）',
          description: '可选：自定义资源包 ZIP 或目录路径列表（优先级高于原版 JAR，留空自动读取同目录 options.txt 中启用的材质包）',
          items: { type: 'string', maxLength: 512 },
          maxItems: 16,
          default: [],
        },
        modsDir: {
          type: 'string',
          title: 'Mod 目录路径（可选）',
          description: '可选：存放 Mod JAR 的目录，用于加载 Mod 方块模型与贴图（留空自动探测客户端 JAR 同级 mods 目录）',
          maxLength: 512,
          default: '',
        },
        electronPath: {
          type: 'string',
          title: 'Electron 可执行文件路径',
          description: '用于离屏 WebGL2 三维渲染的 Electron 路径（留空时自动探测，不可用时回退软件光追）',
          maxLength: 512,
          default: '',
        },
        companionCameraUrl: {
          type: 'string',
          title: '伴生相机 Mod HTTP 地址（可选）',
          description: '可选：NeoForge 伴生相机 Mod 地址（如 http://127.0.0.1:25580），用于直接抓取含加密 YSM 与光影的实机画面',
          maxLength: 512,
          default: '',
        },
        ysmPacksDir: {
          type: 'string',
          title: '未加密 YSM 模型包目录（可选）',
          description: '可选：存放未加密 Bedrock .geo.json + .png YSM 模型的目录，用于在离屏渲染器中直接绘制模型几何',
          maxLength: 512,
          default: '',
        },
        defaultWidth: {
          type: 'integer',
          title: '默认图像宽度 (px)',
          minimum: 160,
          maximum: 960,
          default: 640,
        },
        defaultHeight: {
          type: 'integer',
          title: '默认图像高度 (px)',
          minimum: 120,
          maximum: 540,
          default: 360,
        },
        maxViewDistance: {
          type: 'integer',
          title: '最大渲染视野距离 (格)',
          minimum: 12,
          maximum: 160,
          default: 96,
        },
        idleShutdownMs: {
          type: 'integer',
          title: '渲染进程空闲自动回收时长 (ms)',
          minimum: 0,
          maximum: 3600000,
          default: 180000,
        },
      },
      additionalProperties: false,
      default: { enabled: false },
    },
  },
  additionalProperties: false,
};

/** Cordis 标准插件导出的配置 Schema 别名。 */
export const configSchema: JsonSchema = MC_PLUGIN_CONFIG_SCHEMA;

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/**
 * 归一化脚本体积上限：未配置 / 非有限数 / `<= 0` 一律视为 `0`（不限制），
 * 显式正整数向下取整后原样保留（由用户承担该上限）。
 */
function resolveMaxScriptBytes(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  const floored = Math.floor(raw);
  return floored > 0 ? floored : 0;
}

function resolveOptionalTrimmedString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

function resolveAutonomyRadius(raw: unknown): number | null {
  if (raw === undefined || raw === null) return DEFAULT_AUTONOMY_RADIUS_BLOCKS;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_AUTONOMY_RADIUS_BLOCKS;
  const floored = Math.floor(raw);
  if (floored <= 0) return null;
  return Math.max(12, Math.min(512, floored));
}

function resolveDeathRecovery(raw: unknown): McDeathRecoveryPolicy {
  if (raw === 'teardown' || raw === 'respawn') return raw;
  return DEFAULT_DEATH_RECOVERY;
}

function resolveBlueprintReasoningEffort(raw: unknown): McBlueprintReasoningEffort {
  if (
    raw === 'inherit' ||
    raw === 'none' ||
    raw === 'low' ||
    raw === 'medium' ||
    raw === 'high' ||
    raw === 'max'
  ) {
    return raw;
  }
  return DEFAULT_BLUEPRINT_REASONING_EFFORT;
}

const UNSAFE_APPEARANCE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const APPEARANCE_CTRL_RE = /[\x00-\x1f\x7f\u0080-\u009f]/;
const MAX_ENTITY_APPEARANCE_REF_CHARS = 128;
const MAX_ENTITY_APPEARANCE_WARDROBE_ITEMS = 32;

function normalizeAppearanceRef(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    trimmed === '' ||
    APPEARANCE_CTRL_RE.test(trimmed) ||
    [...trimmed].length > MAX_ENTITY_APPEARANCE_REF_CHARS
  ) {
    return null;
  }
  return trimmed;
}

function normalizeAppearanceKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    trimmed === '' ||
    UNSAFE_APPEARANCE_KEYS.has(trimmed) ||
    APPEARANCE_CTRL_RE.test(trimmed) ||
    [...trimmed].length > MAX_ENTITY_APPEARANCE_REF_CHARS
  ) {
    return null;
  }
  return trimmed;
}

function normalizeSingleAppearanceRule(raw: unknown): ResolvedEntityAppearanceRule | null {
  if (typeof raw === 'string') {
    const model = normalizeAppearanceRef(raw);
    if (model === null) return null;
    return Object.freeze({
      defaultModel: model,
      wardrobe: Object.freeze([model]),
      fixedSingleModel: true,
    });
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const defaultModel = normalizeAppearanceRef(obj['defaultModel']);
  const dedupedWardrobe: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(obj['wardrobe'])) {
    for (const item of obj['wardrobe']) {
      if (dedupedWardrobe.length >= MAX_ENTITY_APPEARANCE_WARDROBE_ITEMS) break;
      const ref = normalizeAppearanceRef(item);
      if (ref === null || seen.has(ref)) continue;
      seen.add(ref);
      dedupedWardrobe.push(ref);
    }
  }

  if (defaultModel !== null && dedupedWardrobe.length === 0) {
    return Object.freeze({
      defaultModel,
      wardrobe: Object.freeze([defaultModel]),
      fixedSingleModel: true,
    });
  }
  if (dedupedWardrobe.length > 0) {
    if (defaultModel !== null && !seen.has(defaultModel)) {
      dedupedWardrobe.unshift(defaultModel);
    }
    const frozenWardrobe = Object.freeze(dedupedWardrobe);
    return Object.freeze({
      defaultModel,
      wardrobe: frozenWardrobe,
      fixedSingleModel: defaultModel !== null && frozenWardrobe.length <= 1,
    });
  }
  return null;
}

/** 规范化按伙伴配置 YSM 外观映射表（防原型污染、去重并识别固定单模）。 */
export function normalizeYsmEntityModels(
  raw: unknown,
): Readonly<Record<string, ResolvedEntityAppearanceRule>> {
  const out: Record<string, ResolvedEntityAppearanceRule> = Object.create(null);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return Object.freeze(out);
  }
  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    const key = normalizeAppearanceKey(rawKey);
    if (key === null) continue;
    const rule = normalizeSingleAppearanceRule(rawVal);
    if (rule === null) continue;
    out[key] = rule;
  }
  return Object.freeze(out);
}

/**
 * 按确定优先级解析具体入服伙伴匹配的 YSM 外观策略：
 *   1. `entityId` 精确匹配；
 *   2. `displayName` 精确匹配；
 *   3. 游戏 `username` 精确匹配；
 *   4. 末尾带 `*` 的前缀通配规则（优先最长前缀；同前缀按 `displayName` > `username` > `entityId`）。
 */
export function resolveEntityAppearancePolicy(
  rules: Readonly<Record<string, ResolvedEntityAppearanceRule>> | null | undefined,
  target: {
    readonly entityId?: string | null;
    readonly displayName?: string | null;
    readonly username?: string | null;
  },
): ResolvedEntityAppearancePolicy | null {
  if (rules === null || rules === undefined) return null;
  const entityId = normalizeAppearanceKey(target.entityId);
  const displayName = normalizeAppearanceKey(target.displayName);
  const username = normalizeAppearanceKey(target.username);

  for (const exactKey of [entityId, displayName, username]) {
    if (exactKey !== null && Object.hasOwn(rules, exactKey)) {
      const rule = rules[exactKey];
      if (rule !== undefined) {
        return { matchedKey: exactKey, ...rule };
      }
    }
  }

  let best: {
    readonly prefixLen: number;
    readonly targetRank: number;
    readonly key: string;
    readonly rule: ResolvedEntityAppearanceRule;
  } | null = null;

  const candidates: readonly { readonly value: string; readonly rank: number }[] = [
    ...(displayName !== null ? [{ value: displayName, rank: 3 }] : []),
    ...(username !== null ? [{ value: username, rank: 2 }] : []),
    ...(entityId !== null ? [{ value: entityId, rank: 1 }] : []),
  ];
  if (candidates.length === 0) return null;

  for (const [key, rule] of Object.entries(rules)) {
    if (rule === undefined || !key.endsWith('*')) continue;
    const prefix = key.slice(0, -1);
    for (const candidate of candidates) {
      if (!candidate.value.startsWith(prefix)) continue;
      if (
        best === null ||
        prefix.length > best.prefixLen ||
        (prefix.length === best.prefixLen && candidate.rank > best.targetRank)
      ) {
        best = { prefixLen: prefix.length, targetRank: candidate.rank, key, rule };
      }
    }
  }

  return best !== null ? { matchedKey: best.key, ...best.rule } : null;
}

/** 构造伙伴级 Minecraft 游玩配置 Schema 所需的精简 YSM 模型选项。 */
export interface McEntityConfigModelOption {
  readonly modelId: string;
  readonly name?: string;
}

/**
 * 依据当前已加载的 YSM 模型目录构造伙伴级游玩插件配置 Schema（供 `GameAdapter.getEntityConfigSchema` 返回）。
 *
 * 使用受限 JSON Schema 的 `oneOf: [{ const, title }]`（单选下拉）与 `array + items.oneOf`（多选勾选框），
 * 全留空时伙伴进服后可从完整目录中自由选模。
 */
export function buildMcEntityConfigSchema(
  models: readonly McEntityConfigModelOption[],
): JsonSchema | null {
  const seen = new Set<string>();
  const branches: Array<{ readonly const: string; readonly title: string }> = [];
  for (const model of models) {
    const id = normalizeAppearanceRef(model.modelId);
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    const displayName = typeof model.name === 'string' ? model.name.trim() : '';
    const title = displayName !== '' && displayName !== id ? `${displayName}（${id}）` : id;
    branches.push({ const: id, title });
  }
  if (branches.length === 0) return null;

  return {
    type: 'object',
    title: 'Minecraft 伙伴外观配置',
    description: '为当前伙伴单独设置 YSM 外观模型或衣柜；全部留空则进服后由伙伴自由挑选。',
    properties: {
      ysmDefaultModel: {
        type: 'string',
        title: '默认 YSM 外观模型',
        description: '可选：留空则由伙伴进服后自由挑选；选择后入服自动穿戴该模型。',
        oneOf: branches,
      },
      ysmWardrobe: {
        type: 'array',
        title: '允许切换的 YSM 衣柜',
        description:
          '可选：全不勾选时，若已选默认模型则固定单模，否则开放目录全部模型；勾选多项则限定该伙伴仅可在所选模型间切换。',
        items: {
          type: 'string',
          oneOf: branches,
        },
        maxItems: MAX_ENTITY_APPEARANCE_WARDROBE_ITEMS,
      },
    },
    additionalProperties: false,
  };
}

/**
 * 从伙伴级 `entityConfig` 解析该实体的 YSM 外观策略。
 *
 * 未配置 `ysmDefaultModel` 且未勾选 `ysmWardrobe` 时返回 `null`（交由伙伴自由选模）。
 */
export function resolveAppearancePolicyFromEntityConfig(
  entityConfig: unknown,
): ResolvedEntityAppearancePolicy | null {
  if (entityConfig === null || typeof entityConfig !== 'object' || Array.isArray(entityConfig)) {
    return null;
  }
  const obj = entityConfig as Record<string, unknown>;
  const rule = normalizeSingleAppearanceRule({
    defaultModel: obj['ysmDefaultModel'],
    wardrobe: obj['ysmWardrobe'],
  });
  if (rule === null) return null;
  return {
    matchedKey: 'entityConfig',
    ...rule,
  };
}

function resolveVisionConfig(raw: McVisionConfig | undefined): McVisionConfig & { readonly enabled: boolean } {
  const clientJarPath = resolveOptionalTrimmedString(raw?.clientJarPath);
  const resourcePackPaths = Array.isArray(raw?.resourcePackPaths)
    ? raw.resourcePackPaths
        .filter((p): p is string => typeof p === 'string' && p.trim() !== '')
        .map((p) => p.trim())
        .slice(0, 16)
    : [];
  const modsDir = resolveOptionalTrimmedString(raw?.modsDir);
  const electronPath = resolveOptionalTrimmedString(raw?.electronPath);
  const companionCameraUrl = resolveOptionalTrimmedString(raw?.companionCameraUrl);
  const ysmPacksDir = resolveOptionalTrimmedString(raw?.ysmPacksDir);
  return {
    enabled: raw?.enabled === true,
    ...(clientJarPath !== null ? { clientJarPath } : {}),
    ...(resourcePackPaths.length > 0 ? { resourcePackPaths } : {}),
    ...(modsDir !== null ? { modsDir } : {}),
    ...(electronPath !== null ? { electronPath } : {}),
    ...(companionCameraUrl !== null ? { companionCameraUrl } : {}),
    ...(ysmPacksDir !== null ? { ysmPacksDir } : {}),
    defaultWidth: clampInt(raw?.defaultWidth, 640, 160, 960),
    defaultHeight: clampInt(raw?.defaultHeight, 360, 120, 540),
    maxViewDistance: clampInt(raw?.maxViewDistance, 96, 12, 160),
    idleShutdownMs: clampInt(raw?.idleShutdownMs, 180_000, 0, 3_600_000),
  };
}

/** 规范化用户/宿主传入的插件配置并补齐安全默认值。 */
export function resolveMcPluginConfig(raw?: McPluginConfig): ResolvedMcPluginConfig {
  return {
    defaultViewDistance: clampInt(raw?.defaultViewDistance, DEFAULT_VIEW_DISTANCE, 4, 128),
    speechMinIntervalMs: clampInt(raw?.speechMinIntervalMs, DEFAULT_SPEECH_MIN_INTERVAL_MS, 0, 60_000),
    behaviorTimeoutMs: clampInt(raw?.behaviorTimeoutMs, DEFAULT_BEHAVIOR_TIMEOUT_MS, 1000, 300_000),
    maxScriptBytes: resolveMaxScriptBytes(raw?.maxScriptBytes),
    autonomyRadiusBlocks: resolveAutonomyRadius(raw?.autonomyRadiusBlocks),
    perceptionIntervalMs:
      raw?.perceptionIntervalMs !== undefined && Number.isFinite(raw.perceptionIntervalMs)
        ? Math.floor(raw.perceptionIntervalMs)
        : DEFAULT_PERCEPTION_INTERVAL_MS,
    reflexIntervalMs:
      raw?.reflexIntervalMs !== undefined && Number.isFinite(raw.reflexIntervalMs)
        ? Math.floor(raw.reflexIntervalMs)
        : DEFAULT_REFLEX_INTERVAL_MS,
    damageCoalesceMs:
      raw?.damageCoalesceMs !== undefined && Number.isFinite(raw.damageCoalesceMs)
        ? Math.max(0, Math.floor(raw.damageCoalesceMs))
        : DEFAULT_DAMAGE_COALESCE_MS,
    stuckTimeoutMs: clampInt(raw?.stuckTimeoutMs, DEFAULT_STUCK_TIMEOUT_MS, 200, 120_000),
    hostileNearbyRadius: clampInt(raw?.hostileNearbyRadius, DEFAULT_HOSTILE_NEARBY_RADIUS, 2, 32),
    noSafeFoodCooldownMs: clampInt(
      raw?.noSafeFoodCooldownMs,
      DEFAULT_NO_SAFE_FOOD_COOLDOWN_MS,
      0,
      3_600_000,
    ),
    ysmCatalogPath: resolveOptionalTrimmedString(raw?.ysmCatalogPath),
    ysmEntityModels: normalizeYsmEntityModels(raw?.ysmEntityModels),
    appearanceMinIntervalMs: clampInt(
      raw?.appearanceMinIntervalMs,
      DEFAULT_APPEARANCE_MIN_INTERVAL_MS,
      0,
      60_000,
    ),
    deathRecovery: resolveDeathRecovery(raw?.deathRecovery),
    blueprintReasoningEffort: resolveBlueprintReasoningEffort(raw?.blueprintReasoningEffort),
    blueprintAcpProfile:
      typeof raw?.blueprintAcpProfile === 'string'
        ? raw.blueprintAcpProfile.trim().slice(0, 64)
        : DEFAULT_BLUEPRINT_ACP_PROFILE,
    blueprintAcpFallbackToBuiltin:
      typeof raw?.blueprintAcpFallbackToBuiltin === 'boolean'
        ? raw.blueprintAcpFallbackToBuiltin
        : DEFAULT_BLUEPRINT_ACP_FALLBACK_TO_BUILTIN,
    deathRespawnTimeoutMs: clampInt(
      raw?.deathRespawnTimeoutMs,
      DEFAULT_DEATH_RESPAWN_TIMEOUT_MS,
      50,
      60_000,
    ),
    emoteMinIntervalMs: clampInt(
      raw?.emoteMinIntervalMs,
      DEFAULT_EMOTE_MIN_INTERVAL_MS,
      0,
      60_000,
    ),
    vision: resolveVisionConfig(raw?.vision),
    now: raw?.now ?? (() => Date.now()),
    ...(raw?.botFactory !== undefined ? { botFactory: raw.botFactory } : {}),
    ...(raw?.cerebellumBackend !== undefined ? { cerebellumBackend: raw.cerebellumBackend } : {}),
    ...(raw?.dataDir !== undefined ? { dataDir: raw.dataDir } : {}),
    ...(raw?.onIsolatedError !== undefined ? { onIsolatedError: raw.onIsolatedError } : {}),
  };
}
