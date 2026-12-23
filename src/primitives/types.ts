/**
 * Minecraft 原语、连接与状态基础类型定义。
 *
 * 供 `connection/`、`primitives/`、`perception/`、`reflex/` 与上层运行时共用。
 */

/** 任意 JSON 值。 */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** JSON Schema 对象。 */
export type JsonSchema = { [key: string]: Json };

/** 原语效果类别。 */
export type EffectKind = 'read-only' | 'continuous-control' | 'world-mutation';

/** 三维世界坐标。 */
export interface BodyPosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** 身体生命体征与位置摘要。 */
export interface BodyVitals {
  readonly health: number | null;
  readonly food: number | null;
  /** 是否在空中 / 掉落 / 水中浮空。 */
  readonly airborne: boolean;
  readonly position: BodyPosition | null;
}

/** 连接状态。 */
export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'lost';

/** 玩家在 Minecraft 中的实时游戏模式。 */
export type PlayerGameMode = 'survival' | 'creative' | 'adventure' | 'spectator';

/** 视野内观察到的实体摘要。 */
export interface ObservedEntity {
  /** 适配器内稳定句柄（如 MC 实体 id 字符串）。 */
  readonly handle: string;
  /** 原始注册实体名（小写无命名空间，如 `tnt_minecart` / `chest_boat`，用于精确分桶）。 */
  readonly rawName?: string | null;
  /** 显示名（玩家名或实体名称）。 */
  readonly displayName: string;
  /** 分类结果；无法确认时为 null（上层视为 unknown）。 */
  readonly category: string | null;
  readonly position: BodyPosition | null;
  readonly distance: number | null;
  /** 掉落物物品名（仅当 category === 'item' 时提供）。 */
  readonly itemName?: string | null;
  /** 掉落物数量（仅当 category === 'item' 时提供）。 */
  readonly itemCount?: number | null;
  /** 玩家游戏模式（仅当 category === 'player' 且已知时提供）。 */
  readonly gamemode?: PlayerGameMode | null;
  /** 是否处于旁观模式（`gamemode === 'spectator'`）。 */
  readonly isSpectator?: boolean;
}

/** 身体连接抽象接口。 */
export interface BodyConnection {
  readonly state: ConnectionState;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  vitals(): BodyVitals;
  observe(): Promise<readonly ObservedEntity[]>;
  sendControl(intent: string, params: Json): Promise<void>;
  sendWorldMutation(intent: string, params: Json, actionExecutionId: string): Promise<Json>;
  onStateChange(cb: (state: ConnectionState, reason: string) => void): () => void;
}

/** 实体位置解析结果。 */
export interface ResolvedEntityPosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** 眼高（相对脚部），缺省按 1.62 计。 */
  readonly eyeHeight?: number;
}

/** 原语执行上下文。 */
export interface PrimitiveContext {
  /** 实时存活 / 急停检查（每次控制或变更前均需调用）。 */
  readonly checkAlive: () => { readonly ok: true } | { readonly ok: false; readonly reason: string };
  /** 剩余执行预算（毫秒）。 */
  readonly remainingMs: number;
  /** 当前逻辑时间戳（毫秒）。 */
  readonly now: number;
  /** 所属实体 id（多实体同进程场景定位对应 bot）。 */
  readonly entityId?: string;
  /** 按实体 handle 解析实时位置。 */
  readonly resolveEntityPosition?: (handle: string) => ResolvedEntityPosition | null;
  /** 可选：中止信号（用于长切片等待原语快速退出）。 */
  readonly signal?: AbortSignal;
}

/** 原语执行结果。 */
export type PrimitiveResult =
  | { readonly outcome: 'success'; readonly output: Json }
  | { readonly outcome: 'failure'; readonly reason: string; readonly output: Json | null }
  | { readonly outcome: 'invalidated'; readonly reason: string; readonly output: Json | null }
  | { readonly outcome: 'timeout'; readonly reason: string; readonly output: Json | null }
  | { readonly outcome: 'outcomeUnknown'; readonly reason: string; readonly output: Json | null }
  | { readonly outcome: 'interrupted'; readonly reason: string; readonly output: Json | null };

/** 原语声明。 */
export interface PrimitiveDecl {
  readonly id: string;
  readonly effect: EffectKind;
  readonly resources: readonly string[];
  readonly inputSchema: JsonSchema;
  readonly outputSchema: JsonSchema;
  readonly defaultTimeoutMs: number;
  readonly guard: string | null;
}

/** 原语实现函数。 */
export type PrimitiveImpl = (input: Json, ctx: PrimitiveContext) => Promise<PrimitiveResult>;

/** 已注册的原语条目。 */
export interface RegisteredPrimitive {
  readonly decl: PrimitiveDecl;
  readonly impl: PrimitiveImpl;
}

/** 返回空的身体体征快照。 */
export function emptyVitals(): BodyVitals {
  return { health: null, food: null, airborne: false, position: null };
}

/** 计算两点欧氏距离。 */
export function distanceBetween(a: BodyPosition, b: BodyPosition): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** 校验位置坐标是否全部为有限数值（防 NaN / Infinity 污染感知与距离判断）。 */
export function isValidPosition(p: BodyPosition | null): boolean {
  if (p === null) return false;
  return Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z);
}

/** 判断 effect 取值是否合法。 */
export function isValidEffect(v: unknown): v is EffectKind {
  return v === 'read-only' || v === 'continuous-control' || v === 'world-mutation';
}

/** 原语注册表。 */
export class PrimitiveRegistry {
  readonly #items = new Map<string, RegisteredPrimitive>();

  register(
    decl: PrimitiveDecl,
    impl: PrimitiveImpl,
  ): { readonly ok: boolean; readonly reason: string | null } {
    if (this.#items.has(decl.id)) {
      return { ok: false, reason: `原语 id 重复：${decl.id}` };
    }
    if (!isValidEffect(decl.effect)) {
      return { ok: false, reason: `无效的 effect：${String(decl.effect)}` };
    }
    if (!Number.isSafeInteger(decl.defaultTimeoutMs) || decl.defaultTimeoutMs <= 0) {
      return { ok: false, reason: 'defaultTimeoutMs 必须是正安全整数' };
    }
    this.#items.set(decl.id, { decl, impl });
    return { ok: true, reason: null };
  }

  get(id: string): RegisteredPrimitive | null {
    return this.#items.get(id) ?? null;
  }

  declarations(): readonly PrimitiveDecl[] {
    return [...this.#items.values()].map((x) => x.decl).sort((a, b) => a.id.localeCompare(b.id));
  }

  effectMap(): Readonly<Record<string, EffectKind>> {
    const out: Record<string, EffectKind> = {};
    for (const [id, item] of this.#items) {
      out[id] = item.decl.effect;
    }
    return out;
  }

  resourcesOf(id: string): readonly string[] | undefined {
    return this.#items.get(id)?.decl.resources;
  }

  get size(): number {
    return this.#items.size;
  }

  clear(): void {
    this.#items.clear();
  }
}

/** 原语安全底线检查器。 */
export class SafetyGuard {
  readonly #checks: {
    readonly name: string;
    readonly check: (input: Json, ctx: PrimitiveContext) => string | null;
  }[] = [];

  add(name: string, check: (input: Json, ctx: PrimitiveContext) => string | null): void {
    this.#checks.push({ name, check });
  }

  evaluate(
    input: Json,
    ctx: PrimitiveContext,
  ): { readonly allowed: true } | { readonly allowed: false; readonly reason: string; readonly guard: string } {
    for (const c of this.#checks) {
      const reason = c.check(input, ctx);
      if (reason !== null) {
        return { allowed: false, reason, guard: c.name };
      }
    }
    return { allowed: true };
  }

  get size(): number {
    return this.#checks.length;
  }
}

/** 通用安全底线（预算、距离、超时上限）。 */
export function makeCommonGuards(): SafetyGuard {
  const g = new SafetyGuard();

  g.add('no-time-budget', (_input, ctx) => (ctx.remainingMs <= 0 ? '剩余时间预算为 0' : null));

  g.add('finite-distance', (input) => {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
    const d = (input as Record<string, Json>)['distance'];
    if (d === undefined) return null;
    if (typeof d !== 'number') return 'distance 必须是数字';
    if (!Number.isFinite(d)) return 'distance 必须是有限数';
    if (d < 0) return 'distance 不能为负';
    return null;
  });

  g.add('sane-timeout', (input) => {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
    const t = (input as Record<string, Json>)['timeoutMs'];
    if (t === undefined) return null;
    if (typeof t !== 'number' || !Number.isSafeInteger(t) || t <= 0) {
      return 'timeoutMs 必须是正安全整数';
    }
    if (t > 300_000) return 'timeoutMs 超过 5 分钟上限';
    return null;
  });

  return g;
}

/**
 * 带存活校验与安全底线的原语统一执行器。
 *
 * 执行顺序：checkAlive -> SafetyGuard -> primitive.impl（异常捕获为 failure）。
 */
export async function runPrimitive(input: {
  readonly primitive: RegisteredPrimitive;
  readonly args: Json;
  readonly ctx: PrimitiveContext;
  readonly guard?: SafetyGuard;
}): Promise<PrimitiveResult> {
  const { primitive, args, ctx } = input;

  const alive = ctx.checkAlive();
  if (!alive.ok) {
    return { outcome: 'invalidated', reason: alive.reason, output: null };
  }

  const guard = input.guard ?? makeCommonGuards();
  const verdict = guard.evaluate(args, ctx);
  if (!verdict.allowed) {
    return {
      outcome: 'failure',
      reason: `安全底线「${verdict.guard}」：${verdict.reason}`,
      output: null,
    };
  }

  try {
    return await primitive.impl(args, ctx);
  } catch (err) {
    return {
      outcome: 'failure',
      reason: err instanceof Error ? err.message : String(err),
      output: null,
    };
  }
}

export function success(output: Json): PrimitiveResult {
  return { outcome: 'success', output };
}

export function failure(reason: string, output: Json | null = null): PrimitiveResult {
  return { outcome: 'failure', reason, output };
}

export function invalidated(reason: string): PrimitiveResult {
  return { outcome: 'invalidated', reason, output: null };
}

export function timedOut(reason: string): PrimitiveResult {
  return { outcome: 'timeout', reason, output: null };
}

export function outcomeUnknown(reason: string, output: Json | null = null): PrimitiveResult {
  return { outcome: 'outcomeUnknown', reason, output };
}

export function interrupted(reason: string, output: Json | null = null): PrimitiveResult {
  return { outcome: 'interrupted', reason, output };
}

/** 支持外部 AbortSignal 立即唤醒的可中断短等待（供长切片原语与协调器复用）。 */
export function waitAbortable(
  ms: number,
  ...signals: readonly (AbortSignal | undefined)[]
): Promise<void> {
  if (ms <= 0 || signals.some((s) => s?.aborted)) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const active = signals.filter((s): s is AbortSignal => s !== undefined);
    const cleanup = (): void => {
      for (const sig of active) {
        sig.removeEventListener('abort', onAbort);
      }
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, ms);
    for (const sig of active) {
      sig.addEventListener('abort', onAbort, { once: true });
    }
  });
}
