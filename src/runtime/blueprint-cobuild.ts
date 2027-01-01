/**
 * 同世界多伙伴蓝图协同施工协调器（`BlueprintCoBuildCoordinator`）。
 *
 * 职责：
 *   1. 在 `McGameAdapter` 级维护同世界在线伙伴名录，区分“同伴施工”与“人类玩家手动改建”；
 *   2. 维护 `(worldKey, blueprintId)` 维度的活跃施工伙伴与短租约方块认领（soft block claims），
 *      双人并发 `build_blueprint` 时按空间两端自动分区认领，避免争抢同一格或挤在一起；
 *   3. 维护同世界“团队已放方块”与“团队脚手架”共享账本，避免把同伴刚放好的方块误判为主人改建或陌生结构；
 *   4. 提供防抽梯判定（`canAutoCleanScaffolds`）：仍有同伴在同蓝图施工时，先完工者暂不自动拆除脚手架。
 */

import type { BlockPos } from '../primitives/world.js';
import { isNaturallyEvolvedBlockMatch, normalizeMcBlockName } from './supervisor.js';

export const DEFAULT_COBUILD_CLAIM_TTL_MS = 20_000;
export const DEFAULT_COBUILD_BUILDER_TTL_MS = 45_000;
export const DEFAULT_COBUILD_MAX_BATCH_CLAIMS = 16;
const MAX_TEAM_PLACED_PER_WORLD = 32_768;
const MAX_TEAM_SCAFFOLDS_PER_WORLD = 1_024;

export interface CoBuildActiveBuilder {
  readonly entityId: string;
  readonly username: string;
  readonly position: BlockPos | null;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
}

export interface CoBuildCandidateBlock {
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly role?: string;
}

export interface CoBuildClaimInput {
  readonly worldKey: string;
  readonly blueprintId: string;
  readonly entityId: string;
  readonly username: string;
  readonly selfPos?: BlockPos | null;
  readonly candidates: readonly CoBuildCandidateBlock[];
  readonly maxBatch?: number;
  readonly ttlMs?: number;
}

export interface CoBuildClaimResult {
  readonly coBuildActive: boolean;
  readonly claimedKeys: readonly string[];
  readonly partnerClaimedKeys: readonly string[];
  readonly activeBuilders: readonly CoBuildActiveBuilder[];
  readonly otherActiveBuilders: readonly CoBuildActiveBuilder[];
  readonly deferredAllToPartners: boolean;
}

export interface CoBuildStatusSnapshot {
  readonly activeBuilders: readonly CoBuildActiveBuilder[];
  readonly otherActiveBuilders: readonly CoBuildActiveBuilder[];
  readonly canAutoCleanScaffolds: boolean;
  readonly activeClaimsCount: number;
}

export interface TeamScaffoldRecord {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly blockName: string | null;
  readonly entityId: string;
  readonly placedAtMs: number;
}

export interface BlueprintCoBuildCoordinatorOptions {
  readonly now?: () => number;
  readonly claimTtlMs?: number;
  readonly builderTtlMs?: number;
}

interface MutableActiveBuilder {
  readonly entityId: string;
  username: string;
  position: BlockPos | null;
  readonly startedAtMs: number;
  updatedAtMs: number;
  expiresAtMs: number;
}

interface MutableBlockClaim {
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly entityId: string;
  expiresAtMs: number;
}

interface BlueprintSessionState {
  readonly builders: Map<string, MutableActiveBuilder>;
  readonly claims: Map<string, MutableBlockClaim>;
}

interface TeamBlockEntry {
  readonly blockName: string | null;
  readonly entityId: string;
  readonly placedAtMs: number;
}

function toIntPos(pos: BlockPos): BlockPos {
  return {
    x: Math.floor(pos.x),
    y: Math.floor(pos.y),
    z: Math.floor(pos.z),
  };
}

function toPosKey(pos: BlockPos): string {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function sessionKey(worldKey: string, blueprintId: string): string {
  return `${worldKey}::${blueprintId}`;
}

function toPublicBuilder(b: MutableActiveBuilder): CoBuildActiveBuilder {
  return {
    entityId: b.entityId,
    username: b.username,
    position: b.position !== null ? { ...b.position } : null,
    startedAtMs: b.startedAtMs,
    updatedAtMs: b.updatedAtMs,
  };
}

function normalizePos(pos: BlockPos | null | undefined): BlockPos | null {
  if (!pos) return null;
  if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return null;
  return { x: pos.x, y: pos.y, z: pos.z };
}

export class BlueprintCoBuildCoordinator {
  readonly #now: () => number;
  readonly #claimTtlMs: number;
  readonly #builderTtlMs: number;
  readonly #companions = new Map<string, { worldKey: string; username: string; usernameLower: string }>();
  readonly #sessions = new Map<string, BlueprintSessionState>();
  readonly #teamPlacedByWorld = new Map<string, Map<string, TeamBlockEntry>>();
  readonly #teamScaffoldsByWorld = new Map<string, Map<string, TeamScaffoldRecord>>();

  constructor(options: BlueprintCoBuildCoordinatorOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#claimTtlMs =
      typeof options.claimTtlMs === 'number' && Number.isFinite(options.claimTtlMs) && options.claimTtlMs >= 1_000
        ? Math.floor(options.claimTtlMs)
        : DEFAULT_COBUILD_CLAIM_TTL_MS;
    this.#builderTtlMs =
      typeof options.builderTtlMs === 'number' &&
      Number.isFinite(options.builderTtlMs) &&
      options.builderTtlMs >= 2_000
        ? Math.floor(options.builderTtlMs)
        : DEFAULT_COBUILD_BUILDER_TTL_MS;
  }

  /** 登记或更新某伙伴当前所在世界与游戏内用户名。 */
  registerCompanion(worldKey: string, entityId: string, username: string): void {
    const cleanName = username.trim();
    if (!entityId || !cleanName) return;
    this.#companions.set(entityId, {
      worldKey,
      username: cleanName,
      usernameLower: cleanName.toLowerCase(),
    });
  }

  /** 伙伴下线或销毁时注销其在线名录与全部施工认领。 */
  unregisterCompanion(entityId: string): void {
    this.#companions.delete(entityId);
    this.releaseAllForEntity(entityId);
  }

  /** 判断指定用户名是否属于同世界（或当前在线）的己方伙伴。 */
  isCompanionUsername(worldKey: string, username: string | null | undefined): boolean {
    if (typeof username !== 'string') return false;
    const lower = username.trim().toLowerCase();
    if (lower === '') return false;
    for (const info of this.#companions.values()) {
      if (info.usernameLower !== lower) continue;
      if (worldKey === '' || info.worldKey === '' || info.worldKey === worldKey) {
        return true;
      }
    }
    return false;
  }

  /** 伙伴进入指定蓝图施工会话。 */
  enterBuilder(
    worldKey: string,
    blueprintId: string,
    entityId: string,
    username: string,
    selfPos?: BlockPos | null,
  ): CoBuildStatusSnapshot {
    const nowMs = this.#now();
    this.registerCompanion(worldKey, entityId, username);
    const session = this.#getOrCreateSession(worldKey, blueprintId);
    this.#pruneSession(session, nowMs);

    const existing = session.builders.get(entityId);
    const normPos = normalizePos(selfPos);
    if (existing) {
      existing.username = username.trim() || existing.username;
      if (normPos !== null) existing.position = normPos;
      existing.updatedAtMs = nowMs;
      existing.expiresAtMs = nowMs + this.#builderTtlMs;
    } else {
      session.builders.set(entityId, {
        entityId,
        username: username.trim() || entityId,
        position: normPos,
        startedAtMs: nowMs,
        updatedAtMs: nowMs,
        expiresAtMs: nowMs + this.#builderTtlMs,
      });
    }
    return this.#buildStatus(session, entityId);
  }

  /** 刷新活跃施工心跳与位置。 */
  heartbeatBuilder(
    worldKey: string,
    blueprintId: string,
    entityId: string,
    selfPos?: BlockPos | null,
  ): void {
    const session = this.#sessions.get(sessionKey(worldKey, blueprintId));
    if (!session) return;
    const nowMs = this.#now();
    const b = session.builders.get(entityId);
    if (!b) return;
    const normPos = normalizePos(selfPos);
    if (normPos !== null) b.position = normPos;
    b.updatedAtMs = nowMs;
    b.expiresAtMs = nowMs + this.#builderTtlMs;
  }

  /** 伙伴离开指定蓝图施工会话并立即释放其在该蓝图上的全部方块认领。 */
  leaveBuilder(worldKey: string, blueprintId: string, entityId: string): void {
    const sk = sessionKey(worldKey, blueprintId);
    const session = this.#sessions.get(sk);
    if (!session) return;
    session.builders.delete(entityId);
    for (const [ck, claim] of session.claims.entries()) {
      if (claim.entityId === entityId) {
        session.claims.delete(ck);
      }
    }
    if (session.builders.size === 0 && session.claims.size === 0) {
      this.#sessions.delete(sk);
    }
  }

  /** 释放某实体在所有蓝图上的活跃标记与方块认领（断线/卸载兜底）。 */
  releaseAllForEntity(entityId: string): void {
    for (const [sk, session] of this.#sessions.entries()) {
      session.builders.delete(entityId);
      for (const [ck, claim] of session.claims.entries()) {
        if (claim.entityId === entityId) {
          session.claims.delete(ck);
        }
      }
      if (session.builders.size === 0 && session.claims.size === 0) {
        this.#sessions.delete(sk);
      }
    }
  }

  /** 释放某实体在指定世界某坐标上的单个认领（放完块或跳过后立刻让出）。 */
  releaseBlockForEntity(worldKey: string, entityId: string, pos: BlockPos, blueprintId?: string): void {
    const k = toPosKey(pos);
    if (typeof blueprintId === 'string' && blueprintId !== '') {
      const session = this.#sessions.get(sessionKey(worldKey, blueprintId));
      if (!session) return;
      const claim = session.claims.get(k);
      if (claim && claim.entityId === entityId) {
        session.claims.delete(k);
      }
      return;
    }
    const prefix = `${worldKey}::`;
    for (const [sk, session] of this.#sessions.entries()) {
      if (!sk.startsWith(prefix)) continue;
      const claim = session.claims.get(k);
      if (claim && claim.entityId === entityId) {
        session.claims.delete(k);
      }
    }
  }

  /** 查询指定蓝图当前的协同施工状态与防抽梯结论。 */
  getStatus(worldKey: string, blueprintId: string, selfEntityId?: string): CoBuildStatusSnapshot {
    const sk = sessionKey(worldKey, blueprintId);
    const session = this.#sessions.get(sk);
    if (!session) {
      return {
        activeBuilders: [],
        otherActiveBuilders: [],
        canAutoCleanScaffolds: true,
        activeClaimsCount: 0,
      };
    }
    const nowMs = this.#now();
    this.#pruneSession(session, nowMs);
    if (session.builders.size === 0 && session.claims.size === 0) {
      this.#sessions.delete(sk);
      return {
        activeBuilders: [],
        otherActiveBuilders: [],
        canAutoCleanScaffolds: true,
        activeClaimsCount: 0,
      };
    }
    return this.#buildStatus(session, selfEntityId);
  }

  /** 仅当没有其他同伴正在施工同一蓝图时允许完工自动拆脚手架（防止抽梯）。 */
  canAutoCleanScaffolds(
    worldKey: string,
    blueprintId: string,
    entityId: string,
  ): { readonly allowed: boolean; readonly otherActiveBuilders: readonly CoBuildActiveBuilder[] } {
    const status = this.getStatus(worldKey, blueprintId, entityId);
    return {
      allowed: status.otherActiveBuilders.length === 0,
      otherActiveBuilders: status.otherActiveBuilders,
    };
  }

  /** 列出指定蓝图当前所有活跃施工者（供 `mc_blueprint(op="list"|"get"|"verify")` 与世界视野展示）。 */
  listActiveBuildersForBlueprint(worldKey: string, blueprintId: string): readonly CoBuildActiveBuilder[] {
    return this.getStatus(worldKey, blueprintId).activeBuilders;
  }

  /**
   * 为当前施工批次做空间分区与短租约认领：
   * - 单人施工时：仍登记前 `maxBatch` 格软租约（便于同伴中途加入时自动避开），同时返回全部候选，零额外切分开销；
   * - 双人/多人并发施工时：严格过滤同伴已认领格，按「离自己近 + 离同伴远 + 紧邻同侧团块 + 同点起步按主轴分端」选出无重叠作业区。
   */
  claimBatch(input: CoBuildClaimInput): CoBuildClaimResult {
    const nowMs = this.#now();
    const ttlMs =
      typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs >= 1_000
        ? Math.floor(input.ttlMs)
        : this.#claimTtlMs;
    const maxBatch =
      typeof input.maxBatch === 'number' && Number.isFinite(input.maxBatch) && input.maxBatch >= 1
        ? Math.floor(input.maxBatch)
        : DEFAULT_COBUILD_MAX_BATCH_CLAIMS;

    this.enterBuilder(input.worldKey, input.blueprintId, input.entityId, input.username, input.selfPos);
    const session = this.#getOrCreateSession(input.worldKey, input.blueprintId);
    this.#pruneSession(session, nowMs);

    const candidateMap = new Map<string, CoBuildCandidateBlock>();
    for (const c of input.candidates) {
      if (!c || typeof c.key !== 'string' || c.key === '') continue;
      if (!Number.isFinite(c.x) || !Number.isFinite(c.y) || !Number.isFinite(c.z)) continue;
      candidateMap.set(c.key, c);
    }

    // 释放本实体在本蓝图上已不在当前候选集里的旧认领（已放完或换层）
    for (const [ck, claim] of session.claims.entries()) {
      if (claim.entityId === input.entityId && !candidateMap.has(ck)) {
        session.claims.delete(ck);
      }
    }

    const activeBuilders = [...session.builders.values()].map(toPublicBuilder);
    const otherActiveBuilders = activeBuilders.filter((b) => b.entityId !== input.entityId);

    const partnerClaimedKeys = new Set<string>();
    const partnerClaimsByEntity = new Map<string, MutableBlockClaim[]>();
    for (const claim of session.claims.values()) {
      if (claim.entityId === input.entityId) continue;
      partnerClaimedKeys.add(claim.key);
      let list = partnerClaimsByEntity.get(claim.entityId);
      if (!list) {
        list = [];
        partnerClaimsByEntity.set(claim.entityId, list);
      }
      list.push(claim);
    }

    const candidates = [...candidateMap.values()];
    const unclaimed = candidates.filter((c) => !partnerClaimedKeys.has(c.key));
    const coBuildActive = otherActiveBuilders.length > 0 || partnerClaimedKeys.size > 0;
    const selfPos = normalizePos(input.selfPos);

    if (candidates.length === 0) {
      return {
        coBuildActive,
        claimedKeys: [],
        partnerClaimedKeys: [...partnerClaimedKeys],
        activeBuilders,
        otherActiveBuilders,
        deferredAllToPartners: false,
      };
    }

    // 单人施工模式：保留完整批次执行，仅给最近的前 maxBatch 格加软租约（若同伴中途加入会自动避让）
    if (!coBuildActive) {
      const sortedSolo = [...unclaimed].sort((a, b) => {
        if (selfPos === null) return a.x - b.x || a.z - b.z || a.y - b.y;
        const da = Math.hypot(a.x + 0.5 - selfPos.x, a.z + 0.5 - selfPos.z);
        const db = Math.hypot(b.x + 0.5 - selfPos.x, b.z + 0.5 - selfPos.z);
        return da - db || a.x - b.x || a.z - b.z;
      });
      const reserveCount = Math.min(maxBatch, sortedSolo.length);
      for (let i = 0; i < reserveCount; i += 1) {
        const c = sortedSolo[i]!;
        session.claims.set(c.key, {
          key: c.key,
          x: Math.floor(c.x),
          y: Math.floor(c.y),
          z: Math.floor(c.z),
          entityId: input.entityId,
          expiresAtMs: nowMs + ttlMs,
        });
      }
      return {
        coBuildActive: false,
        claimedKeys: candidates.map((c) => c.key),
        partnerClaimedKeys: [],
        activeBuilders,
        otherActiveBuilders: [],
        deferredAllToPartners: false,
      };
    }

    // 多人施工且当前批全部已被同伴认领
    if (unclaimed.length === 0) {
      return {
        coBuildActive: true,
        claimedKeys: [],
        partnerClaimedKeys: [...partnerClaimedKeys],
        activeBuilders,
        otherActiveBuilders,
        deferredAllToPartners: true,
      };
    }

    // 计算同伴作业锚点（优先同伴当前认领块质心，其次同伴实时坐标）
    const partnerAnchors: Array<{ readonly x: number; readonly z: number }> = [];
    for (const partner of otherActiveBuilders) {
      const pClaims = partnerClaimsByEntity.get(partner.entityId);
      if (pClaims && pClaims.length > 0) {
        let sx = 0;
        let sz = 0;
        for (const pc of pClaims) {
          sx += pc.x + 0.5;
          sz += pc.z + 0.5;
        }
        partnerAnchors.push({ x: sx / pClaims.length, z: sz / pClaims.length });
      } else if (partner.position !== null) {
        partnerAnchors.push({ x: partner.position.x, z: partner.position.z });
      }
    }
    for (const [peId, pClaims] of partnerClaimsByEntity.entries()) {
      if (otherActiveBuilders.some((b) => b.entityId === peId) || pClaims.length === 0) continue;
      let sx = 0;
      let sz = 0;
      for (const pc of pClaims) {
        sx += pc.x + 0.5;
        sz += pc.z + 0.5;
      }
      partnerAnchors.push({ x: sx / pClaims.length, z: sz / pClaims.length });
    }

    // 计算当前层的水平主轴，用于两名伙伴紧挨着同时起步时稳定分居两端
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const c of unclaimed) {
      if (c.x < minX) minX = c.x;
      if (c.x > maxX) maxX = c.x;
      if (c.z < minZ) minZ = c.z;
      if (c.z > maxZ) maxZ = c.z;
    }
    const spanX = maxX - minX;
    const spanZ = maxZ - minZ;
    const primaryAxis: 'x' | 'z' = spanX >= spanZ ? 'x' : 'z';
    const axisMin = primaryAxis === 'x' ? minX : minZ;
    const axisSpan = Math.max(1, primaryAxis === 'x' ? spanX : spanZ);

    const sortedBuilderIds = activeBuilders.map((b) => b.entityId).sort();
    const myRank = Math.max(0, sortedBuilderIds.indexOf(input.entityId));
    const builderCount = Math.max(2, sortedBuilderIds.length);
    const targetAxisCoord = axisMin + (myRank / (builderCount - 1)) * axisSpan;

    // 是否与同伴站在一起起步（或尚未有人认领）→ 加强主轴两端分离
    const standingNearPartner =
      selfPos === null ||
      partnerAnchors.length === 0 ||
      partnerAnchors.some((pa) => Math.hypot(selfPos.x - pa.x, selfPos.z - pa.z) < 2.5);

    const scoreCandidate = (c: CoBuildCandidateBlock): number => {
      const cx = c.x + 0.5;
      const cz = c.z + 0.5;
      const distSelf = selfPos !== null ? Math.hypot(cx - selfPos.x, cz - selfPos.z) : 0;
      let minDistPartner = 0;
      if (partnerAnchors.length > 0) {
        minDistPartner = Infinity;
        for (const pa of partnerAnchors) {
          const d = Math.hypot(cx - pa.x, cz - pa.z);
          if (d < minDistPartner) minDistPartner = d;
        }
      }
      const axisCoord = primaryAxis === 'x' ? c.x : c.z;
      const axisPenalty = Math.abs(axisCoord - targetAxisCoord) * (standingNearPartner ? 1.2 : 0.25);
      // 保留自己上一轮已经认领的块微弱粘性，避免来回换边
      const alreadyMineBonus = session.claims.get(c.key)?.entityId === input.entityId ? -1.5 : 0;
      return distSelf - 0.85 * minDistPartner + axisPenalty + alreadyMineBonus;
    };

    const scored = unclaimed
      .map((c) => ({ c, score: scoreCandidate(c) }))
      .sort((a, b) => a.score - b.score || a.c.x - b.c.x || a.c.z - b.c.z);

    // 选定己方侧的种子格，再按靠近种子格形成连片作业团块（减少来回跑动并最大化与同伴的物理隔离）
    const seed = scored[0]!.c;
    const clustered = scored
      .map((entry) => ({
        c: entry.c,
        clusterScore:
          Math.hypot(entry.c.x - seed.x, entry.c.z - seed.z) + 0.35 * entry.score,
      }))
      .sort((a, b) => a.clusterScore - b.clusterScore || a.c.x - b.c.x || a.c.z - b.c.z);

    const fairShare = Math.max(4, Math.ceil(unclaimed.length / builderCount));
    const quota = Math.min(maxBatch, fairShare, clustered.length);
    const chosen = clustered.slice(0, quota).map((e) => e.c);
    const chosenKeySet = new Set(chosen.map((c) => c.key));

    // 先清理自己未入选本批的旧认领，再写入本批新租约
    for (const [ck, claim] of session.claims.entries()) {
      if (claim.entityId === input.entityId && !chosenKeySet.has(ck)) {
        session.claims.delete(ck);
      }
    }
    for (const c of chosen) {
      session.claims.set(c.key, {
        key: c.key,
        x: Math.floor(c.x),
        y: Math.floor(c.y),
        z: Math.floor(c.z),
        entityId: input.entityId,
        expiresAtMs: nowMs + ttlMs,
      });
    }

    return {
      coBuildActive: true,
      claimedKeys: chosen.map((c) => c.key),
      partnerClaimedKeys: [...partnerClaimedKeys],
      activeBuilders,
      otherActiveBuilders,
      deferredAllToPartners: false,
    };
  }

  /** 记录某伙伴在同世界放置的方块，供队友互认为“团队建设方块”而非主人改建。 */
  recordTeamPlacedBlock(worldKey: string, pos: BlockPos, blockName: string | null, entityId: string): void {
    if (!worldKey) return;
    let map = this.#teamPlacedByWorld.get(worldKey);
    if (!map) {
      map = new Map<string, TeamBlockEntry>();
      this.#teamPlacedByWorld.set(worldKey, map);
    }
    const k = toPosKey(pos);
    const norm = blockName !== null ? normalizeMcBlockName(blockName) : '';
    map.delete(k);
    map.set(k, {
      blockName: norm !== '' ? norm : null,
      entityId,
      placedAtMs: this.#now(),
    });
    while (map.size > MAX_TEAM_PLACED_PER_WORLD) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  /**
   * 批量从持久化自放账本水合某伙伴的历史方块记录（供重启后跨伙伴互认手搭建筑）。
   * 保留内存中更鲜活的在线记录，避免覆盖最新变更。
   */
  hydrateTeamPlacedBlocks(
    worldKey: string,
    entityId: string,
    entries: Iterable<readonly [string, string | null]>,
  ): number {
    if (!worldKey || !entityId) return 0;
    let map = this.#teamPlacedByWorld.get(worldKey);
    if (!map) {
      map = new Map<string, TeamBlockEntry>();
      this.#teamPlacedByWorld.set(worldKey, map);
    }
    let added = 0;
    const nowMs = this.#now();
    for (const [k, rawName] of entries) {
      if (map.has(k)) continue;
      const norm = rawName !== null ? normalizeMcBlockName(rawName) : '';
      map.set(k, {
        blockName: norm !== '' ? norm : null,
        entityId,
        placedAtMs: nowMs,
      });
      added += 1;
      while (map.size > MAX_TEAM_PLACED_PER_WORLD) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        map.delete(oldestKey);
      }
    }
    return added;
  }

  /** 移除某坐标的团队已放记录（挖掘/拆除时同步）。 */
  forgetTeamPlacedBlock(worldKey: string, pos: BlockPos): void {
    if (!worldKey) return;
    const k = toPosKey(pos);
    this.#teamPlacedByWorld.get(worldKey)?.delete(k);
    this.#teamScaffoldsByWorld.get(worldKey)?.delete(k);
  }

  /** 判断某坐标方块是否为同世界伙伴放置（含同伴所搭脚手架）。 */
  isTeamPlacedBlock(worldKey: string, pos: BlockPos, actualName?: string | null): boolean {
    if (!worldKey) return false;
    const k = toPosKey(pos);
    const entry = this.#teamPlacedByWorld.get(worldKey)?.get(k);
    if (entry !== undefined) {
      if (entry.blockName === null) return true;
      const norm = normalizeMcBlockName(actualName);
      if (norm === '') return true;
      return isNaturallyEvolvedBlockMatch(entry.blockName, norm);
    }
    return this.isTeamScaffold(worldKey, pos, actualName);
  }

  /** 登记团队脚手架方块（`pillarScaffold` 时同步写入），供最后完工的同伴统一清理。 */
  recordTeamScaffold(worldKey: string, pos: BlockPos, blockName: string | null, entityId: string): void {
    if (!worldKey) return;
    const ip = toIntPos(pos);
    const k = `${ip.x},${ip.y},${ip.z}`;
    const norm = blockName !== null ? normalizeMcBlockName(blockName) : '';
    let map = this.#teamScaffoldsByWorld.get(worldKey);
    if (!map) {
      map = new Map<string, TeamScaffoldRecord>();
      this.#teamScaffoldsByWorld.set(worldKey, map);
    }
    map.delete(k);
    map.set(k, {
      x: ip.x,
      y: ip.y,
      z: ip.z,
      blockName: norm !== '' ? norm : null,
      entityId,
      placedAtMs: this.#now(),
    });
    while (map.size > MAX_TEAM_SCAFFOLDS_PER_WORLD) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
    this.recordTeamPlacedBlock(worldKey, ip, blockName, entityId);
  }

  forgetTeamScaffold(worldKey: string, pos: BlockPos): void {
    if (!worldKey) return;
    this.#teamScaffoldsByWorld.get(worldKey)?.delete(toPosKey(pos));
  }

  isTeamScaffold(worldKey: string, pos: BlockPos, actualName?: string | null): boolean {
    if (!worldKey) return false;
    const rec = this.#teamScaffoldsByWorld.get(worldKey)?.get(toPosKey(pos));
    if (!rec) return false;
    if (rec.blockName === null) return true;
    const norm = normalizeMcBlockName(actualName);
    if (norm === '') return true;
    return isNaturallyEvolvedBlockMatch(rec.blockName, norm);
  }

  listTeamScaffolds(worldKey: string): readonly TeamScaffoldRecord[] {
    if (!worldKey) return [];
    const map = this.#teamScaffoldsByWorld.get(worldKey);
    if (!map || map.size === 0) return [];
    return [...map.values()];
  }

  clearAll(): void {
    this.#companions.clear();
    this.#sessions.clear();
    this.#teamPlacedByWorld.clear();
    this.#teamScaffoldsByWorld.clear();
  }

  #getOrCreateSession(worldKey: string, blueprintId: string): BlueprintSessionState {
    const sk = sessionKey(worldKey, blueprintId);
    let session = this.#sessions.get(sk);
    if (!session) {
      session = {
        builders: new Map<string, MutableActiveBuilder>(),
        claims: new Map<string, MutableBlockClaim>(),
      };
      this.#sessions.set(sk, session);
    }
    return session;
  }

  #pruneSession(session: BlueprintSessionState, nowMs: number): void {
    for (const [eid, b] of session.builders.entries()) {
      if (b.expiresAtMs <= nowMs) {
        session.builders.delete(eid);
      }
    }
    for (const [ck, claim] of session.claims.entries()) {
      if (claim.expiresAtMs <= nowMs || !session.builders.has(claim.entityId)) {
        session.claims.delete(ck);
      }
    }
  }

  #buildStatus(session: BlueprintSessionState, selfEntityId?: string): CoBuildStatusSnapshot {
    const activeBuilders = [...session.builders.values()].map(toPublicBuilder);
    const otherActiveBuilders =
      typeof selfEntityId === 'string' && selfEntityId !== ''
        ? activeBuilders.filter((b) => b.entityId !== selfEntityId)
        : activeBuilders;
    return {
      activeBuilders,
      otherActiveBuilders,
      canAutoCleanScaffolds: otherActiveBuilders.length === 0,
      activeClaimsCount: session.claims.size,
    };
  }
}
