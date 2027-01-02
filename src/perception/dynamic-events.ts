/**
 * 动态环境事件解析与非语言社交信号追踪（MC 1.21.1 感知总线辅助）：
 *   1. `damage_event` 伤害类型与投射物归因；
 *   2. 听觉通道方向化分类（危险引信/爆炸 vs 门窗箱炉/敌怪低语/雷声）；
 *   3. 系统消息 / ActionBar 中英文匹配（睡床受阻/怪物/重生点/玩家死亡播报）；
 *   4. 近期周边动态事件环形缓冲（带分类节流与 TTL，渲染零时间戳保持字节稳定）；
 *   5. 玩家非语言信号检测：连蹲致意（2.5s 内 >=3 次切换）与持续注视热点（连续 >=3 采样聚焦）。
 */

import type { BodyPosition } from '../primitives/types.js';
import { formatMcReadableName, sanitizeMcSingleLineText } from './narrative.js';
import { formatCompassShortCn } from './local-geometry.js';

const DYNAMIC_EVENT_MAX_ENTRIES = 8;
const DYNAMIC_EVENT_DEFAULT_TTL_MS = 45_000;
const CROUCH_SPAM_WINDOW_MS = 2_500;
const CROUCH_SPAM_MIN_TOGGLES = 3;
const CROUCH_SPAM_COOLDOWN_MS = 15_000;
const GAZE_HOTSPOT_MIN_TICKS = 3;
const GAZE_HOTSPOT_WINDOW_MS = 8_000;
const GAZE_HOTSPOT_COOLDOWN_MS = 20_000;

/** MC 1.21.1 原版 `minecraft:damage_type` 常见数值 ID 兜底表（无 registry 时使用）。 */
const FALLBACK_DAMAGE_TYPE_BY_ID: Readonly<Record<number, string>> = {
  0: 'in_fire',
  1: 'campfire',
  2: 'lightning_bolt',
  3: 'on_fire',
  4: 'lava',
  5: 'hot_floor',
  6: 'in_wall',
  7: 'cramming',
  8: 'drown',
  9: 'starve',
  10: 'cactus',
  11: 'fall',
  12: 'ender_pearl',
  13: 'fly_into_wall',
  14: 'out_of_world',
  15: 'generic',
  16: 'magic',
  17: 'wither',
  18: 'dragon_breath',
  19: 'dry_out',
  20: 'sweet_berry_bush',
  21: 'freeze',
  22: 'stalagmite',
  23: 'falling_block',
  24: 'falling_anvil',
  25: 'falling_stalactite',
  26: 'sting',
  27: 'mob_attack',
  28: 'mob_attack_no_aggro',
  29: 'player_attack',
  30: 'arrow',
  31: 'trident',
  32: 'spit',
  33: 'wind_charge',
  34: 'fireworks',
  35: 'fireball',
  36: 'unattributed_fireball',
  37: 'wither_skull',
  38: 'thrown',
  39: 'indirect_magic',
  40: 'thorns',
  41: 'explosion',
  42: 'player_explosion',
  43: 'sonic_boom',
  44: 'bad_respawn_point',
  45: 'outside_border',
  46: 'generic_kill',
  47: 'mace_smash',
};

const MAX_REGISTRY_DAMAGE_TYPES = 4096;
const MAX_REGISTRY_KEY_LEN = 128;
const SAFE_REGISTRY_KEY_RE = /^[a-z0-9_./:-]+$/;

function normalizeIdToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '_');
}

/** 从 MC 1.20.5+/1.21.1 `registry_data` 包中提取动态 `minecraft:damage_type` ID 映射表（带长度与字符集上限）。 */
export function extractDamageTypesFromRegistryPacket(packet: unknown): ReadonlyMap<number, string> | null {
  if (packet === null || packet === undefined || typeof packet !== 'object' || Array.isArray(packet)) {
    return null;
  }
  const rec = packet as { readonly id?: unknown; readonly entries?: unknown };
  const rawId = typeof rec.id === 'string' ? normalizeIdToken(rec.id) : '';
  if (rawId !== 'damage_type' || !Array.isArray(rec.entries)) {
    return null;
  }
  const map = new Map<number, string>();
  const limit = Math.min(rec.entries.length, MAX_REGISTRY_DAMAGE_TYPES);
  for (let i = 0; i < limit; i += 1) {
    if (!(i in rec.entries)) continue;
    const entry = rec.entries[i] as { readonly key?: unknown } | null | undefined;
    if (
      entry !== null &&
      entry !== undefined &&
      typeof entry.key === 'string' &&
      entry.key.length <= MAX_REGISTRY_KEY_LEN
    ) {
      const normKey = normalizeIdToken(entry.key);
      if (normKey !== '' && SAFE_REGISTRY_KEY_RE.test(normKey)) {
        map.set(i, normKey);
      }
    }
  }
  return map;
}

/** 解析 `damage_event` 的 `sourceType`（优先服务端动态 `registry_data` 表，再查 bot.registry 与兜底表）。 */
export function resolveMcDamageTypeName(
  rawType: unknown,
  registry?: unknown,
  dynamicDamageTypes?: ReadonlyMap<number, string> | null,
): string | null {
  if (typeof rawType === 'string' && rawType.trim() !== '') {
    return normalizeIdToken(rawType);
  }
  if (typeof rawType === 'number' && Number.isFinite(rawType)) {
    const id = Math.floor(rawType);
    const fromDynamic = dynamicDamageTypes?.get(id);
    if (typeof fromDynamic === 'string' && fromDynamic !== '') {
      return fromDynamic;
    }
    if (registry !== null && registry !== undefined && typeof registry === 'object') {
      const dtMap = Reflect.get(registry, 'damageTypes') as
        | Readonly<Record<number, { readonly name?: string }>>
        | undefined;
      const fromReg = dtMap?.[id]?.name;
      if (typeof fromReg === 'string' && fromReg.trim() !== '') {
        return normalizeIdToken(fromReg);
      }
    }
    return FALLBACK_DAMAGE_TYPE_BY_ID[id] ?? null;
  }
  return null;
}

export type ClassifiedSoundCategory =
  | 'creeper_primed'
  | 'tnt_primed'
  | 'explosion'
  | 'door_toggle'
  | 'chest_open'
  | 'anvil_use'
  | 'portal_hum'
  | 'hostile_near'
  | 'thunder'
  | 'water_splash';

export interface ClassifiedSoundEvent {
  readonly category: ClassifiedSoundCategory;
  readonly isDanger: boolean;
  readonly distance: number | null;
  readonly directionCn: string | null;
  readonly summary: string;
}

/** 对附近声音进行方向化与危险度分类（>24 格非雷声忽略，避免远距 noise）。 */
export function classifySoundEvent(
  rawSoundName: string,
  soundPos: BodyPosition | null,
  selfPos: BodyPosition | null,
): ClassifiedSoundEvent | null {
  const norm = normalizeIdToken(rawSoundName);
  if (norm === '') return null;
  const normDot = norm.replace(/_/g, '.');

  let distance: number | null = null;
  let directionCn: string | null = null;
  if (soundPos !== null && selfPos !== null) {
    const d = Math.hypot(
      soundPos.x - selfPos.x,
      soundPos.y - selfPos.y,
      soundPos.z - selfPos.z,
    );
    if (Number.isFinite(d)) {
      distance = Math.round(d * 10) / 10;
      if (Math.hypot(soundPos.x - selfPos.x, soundPos.z - selfPos.z) >= 0.8) {
        directionCn = formatCompassShortCn(soundPos.x - selfPos.x, soundPos.z - selfPos.z);
      }
    }
  }

  let category: ClassifiedSoundCategory | null = null;
  let label = '';
  let isDanger = false;

  if (normDot.includes('creeper.primed')) {
    category = 'creeper_primed';
    label = '苦力怕嗤嗤引信声';
    isDanger = true;
  } else if (normDot.includes('tnt.primed')) {
    category = 'tnt_primed';
    label = 'TNT 引信嘶响';
    isDanger = true;
  } else if (normDot.includes('explode') || normDot.includes('explosion')) {
    category = 'explosion';
    label = '剧烈爆炸声';
    isDanger = true;
  } else if (normDot.includes('lightning.bolt') || normDot.includes('thunder')) {
    category = 'thunder';
    label = '雷鸣轰响';
  } else if (
    normDot.includes('chest.open') ||
    normDot.includes('chest.locked') ||
    normDot.includes('barrel.open') ||
    normDot.includes('enderchest.open') ||
    normDot.includes('ender.chest.open')
  ) {
    category = 'chest_open';
    label = '近处传来开箱声';
  } else if (
    normDot.includes('door.open') ||
    normDot.includes('door.close') ||
    normDot.includes('fence.gate') ||
    normDot.includes('trapdoor')
  ) {
    category = 'door_toggle';
    label = '附近传来开关门声';
  } else if (normDot.includes('anvil.use') || normDot.includes('anvil.land') || normDot.includes('anvil.destroy')) {
    category = 'anvil_use';
    label = '附近传来锻造铁砧敲击声';
  } else if (normDot.includes('portal')) {
    category = 'portal_hum';
    label = '附近传来传送门嗡鸣声';
  } else if (
    normDot.includes('zombie.') ||
    normDot.includes('skeleton.') ||
    normDot.includes('spider.') ||
    normDot.includes('witch.') ||
    normDot.includes('enderman.') ||
    normDot.includes('pillager.') ||
    normDot.includes('warden.') ||
    normDot.includes('breeze.') ||
    normDot.includes('bogged.')
  ) {
    category = 'hostile_near';
    label = '附近听到敌对生物声响';
  } else if (normDot.includes('splash') || normDot.includes('swim')) {
    category = 'water_splash';
    label = '附近传来落水或拍水声';
  }

  if (category === null) return null;
  const maxRange = category === 'thunder' ? 64 : 24;
  if (distance !== null && distance > maxRange) return null;

  const locTag =
    directionCn !== null && distance !== null
      ? `${directionCn}约${Math.round(distance)}格`
      : directionCn !== null
        ? `${directionCn}方向`
        : distance !== null
          ? `约${Math.round(distance)}格处`
          : '';
  const summary = locTag !== '' ? `${locTag}听到${label}` : `听到${label}`;
  return { category, isDanger, distance, directionCn, summary };
}

export interface ParsedSystemAlert {
  readonly kind:
    | 'bed_obstructed'
    | 'bed_monsters'
    | 'bed_day'
    | 'respawn_set'
    | 'player_death';
  readonly summary: string;
  readonly wakeMain: boolean;
  readonly actorName?: string;
}

/** 识别系统提示与 ActionBar（中英文睡眠受阻/重生点设置/玩家死亡播报）。 */
export function parseSystemAlertMessage(rawMsg: string): ParsedSystemAlert | null {
  const clean = sanitizeMcSingleLineText(rawMsg);
  if (clean === '') return null;
  const low = clean.toLowerCase();

  if (
    low.includes('bed is obstructed') ||
    low.includes('bed_obstructed') ||
    low.includes('not safe') ||
    clean.includes('床已被阻挡') ||
    clean.includes('床被挡住') ||
    clean.includes('无法在这张床上休息')
  ) {
    return {
      kind: 'bed_obstructed',
      summary: '床位被方块或狭小空间阻挡，暂时无法躺下休息',
      wakeMain: false,
    };
  }
  if (
    low.includes('monsters nearby') ||
    clean.includes('周围有怪物') ||
    clean.includes('附近有怪物')
  ) {
    return {
      kind: 'bed_monsters',
      summary: '附近还有怪物游荡，暂时无法入睡',
      wakeMain: true,
    };
  }
  if (
    low.includes('sleep only at night') ||
    low.includes('during thunderstorms') ||
    clean.includes('只能在夜间')
  ) {
    return {
      kind: 'bed_day',
      summary: '现在是白天，只能在夜晚或雷暴时睡觉',
      wakeMain: false,
    };
  }
  if (low.includes('respawn point set') || clean.includes('已设置重生点') || clean.includes('重生点已设置')) {
    return {
      kind: 'respawn_set',
      summary: '已在床边重设重生点',
      wakeMain: false,
    };
  }

  const enDeathVerb =
    'was slain|died|fell|drowned|burned|blew up|tried to swim|suffocated|starved|withered|hit the ground|went up in flames|walked into|was shot|was killed|was struck|was squished|froze to death|experienced kinetic energy|was impaled|was pummeled|was poked|was roasted|was obliterated|was stung|was fireballed|was blown up|was pricked|discovered the floor was lava|went off with a bang|was squashed|was doomed to fall';
  const deathSubjectEn = '([A-Za-z0-9_\\u4e00-\\u9fff\\u3040-\\u30ff\\uac00-\\ud7af·\\-]{1,24})';
  const deathSubjectCn = '([A-Za-z0-9_\\u4e00-\\u9fff\\u3040-\\u30ff\\uac00-\\ud7af·\\-]{1,24}?)';
  if (!clean.startsWith('<') && !clean.startsWith('[')) {
    const enDeath = new RegExp(`^${deathSubjectEn}\\s+(?:${enDeathVerb})\\b`, 'i').exec(clean);
    if (enDeath?.[1]) {
      return {
        kind: 'player_death',
        actorName: enDeath[1],
        summary: `玩家死亡播报：${clean}`,
        wakeMain: true,
      };
    }
    const cnDeath = new RegExp(
      `^${deathSubjectCn}\\s*(?:被.*(?:杀死|杀害|射杀|射死|炸死|击杀|刺穿|砸死|压扁|击毙|火球砸死|闪电击中|蛰死|打死)|摔死了|从高处摔了下来|坠落而死|落地过猛|溺水身亡|淹死了|试图在熔岩中游泳|试图在岩浆中游泳|在火焰中死亡|浴火焚身|被烧死了|饿死了|在墙里窒息而亡|窒息而死|冻死了|凋零而死|枯萎而死|死于.*|死了|去世了)`,
    ).exec(clean);
    if (cnDeath?.[1]) {
      return {
        kind: 'player_death',
        actorName: cnDeath[1],
        summary: `玩家死亡播报：${clean}`,
        wakeMain: true,
      };
    }
  }

  return null;
}

export interface DynamicEventEntry {
  readonly key: string;
  readonly category: string;
  readonly summary: string;
  readonly expiresAtMs: number;
  readonly recordedAtMs: number;
}

/** 近期周边动态事件环形缓冲（带节流冷却与 TTL，渲染时剔除时间避免视图抖动）。 */
export class RecentDynamicEventsBuffer {
  readonly #entries: DynamicEventEntry[] = [];
  readonly #throttles = new Map<string, number>();

  clear(): void {
    this.#entries.length = 0;
    this.#throttles.clear();
  }

  delete(key: string): boolean {
    const idx = this.#entries.findIndex((e) => e.key === key);
    if (idx < 0) return false;
    this.#entries.splice(idx, 1);
    return true;
  }

  tryThrottle(throttleKey: string, cooldownMs: number, nowMs: number): boolean {
    const until = this.#throttles.get(throttleKey);
    if (until !== undefined && nowMs < until) {
      return false;
    }
    this.#throttles.set(throttleKey, nowMs + Math.max(0, cooldownMs));
    if (this.#throttles.size > 128) {
      for (const [k, exp] of this.#throttles) {
        if (nowMs >= exp) this.#throttles.delete(k);
      }
    }
    return true;
  }

  push(input: {
    readonly key: string;
    readonly category: string;
    readonly summary: string;
    readonly nowMs: number;
    readonly ttlMs?: number;
    readonly throttleMs?: number;
    readonly throttleKey?: string;
  }): boolean {
    if (
      input.throttleMs !== undefined &&
      input.throttleMs > 0 &&
      !this.tryThrottle(input.throttleKey ?? input.key, input.throttleMs, input.nowMs)
    ) {
      return false;
    }
    this.prune(input.nowMs);
    const clean = sanitizeMcSingleLineText(input.summary);
    if (clean === '') return false;
    const ttl = Math.max(5_000, input.ttlMs ?? DYNAMIC_EVENT_DEFAULT_TTL_MS);
    const existingIdx = this.#entries.findIndex((e) => e.key === input.key);
    const nextEntry: DynamicEventEntry = {
      key: input.key,
      category: input.category,
      summary: clean,
      expiresAtMs: input.nowMs + ttl,
      recordedAtMs: input.nowMs,
    };
    if (existingIdx >= 0) {
      this.#entries.splice(existingIdx, 1);
    }
    this.#entries.push(nextEntry);
    while (this.#entries.length > DYNAMIC_EVENT_MAX_ENTRIES) {
      this.#entries.shift();
    }
    return true;
  }

  prune(nowMs: number): void {
    for (let i = this.#entries.length - 1; i >= 0; i -= 1) {
      if (nowMs >= this.#entries[i]!.expiresAtMs) {
        this.#entries.splice(i, 1);
      }
    }
  }

  list(nowMs: number): readonly DynamicEventEntry[] {
    this.prune(nowMs);
    return [...this.#entries];
  }

  formatLine(nowMs: number, limit = 4): string | null {
    this.prune(nowMs);
    if (this.#entries.length === 0) return null;
    const tail = this.#entries.slice(-Math.max(1, limit)).map((e) => e.summary);
    return `- 近期周边变化：${tail.join('｜')}`;
  }
}

export interface NonVerbalSignalHit {
  readonly kind: 'crouch_greeting' | 'gaze_hotspot';
  readonly playerName: string;
  readonly summary: string;
  readonly targetLabel?: string;
  readonly position?: BodyPosition;
}

interface CrouchTrackState {
  lastSneaking: boolean;
  readonly edgeTimes: number[];
  lastSeenMs: number;
  cooldownUntilMs: number;
}

interface GazeTrackState {
  lastTargetKey: string | null;
  lastReportedTargetKey: string | null;
  lastTargetLabel: string;
  lastPosition: BodyPosition | null;
  consecutiveTicks: number;
  windowStartMs: number;
  lastSeenMs: number;
  cooldownUntilMs: number;
}

const MAX_TRACKED_NONVERBAL_PLAYERS = 64;
const NONVERBAL_TRACKER_TTL_MS = 300_000;

/** 玩家非语言社交信号追踪器：连续下蹲致意 + 持续凝视热点。 */
export class NonVerbalSignalTracker {
  readonly #crouches = new Map<string, CrouchTrackState>();
  readonly #gazes = new Map<string, GazeTrackState>();

  #pruneStale(nowMs: number): void {
    for (const [k, st] of this.#crouches.entries()) {
      if (nowMs - st.lastSeenMs > NONVERBAL_TRACKER_TTL_MS) {
        this.#crouches.delete(k);
      }
    }
    while (this.#crouches.size > MAX_TRACKED_NONVERBAL_PLAYERS) {
      const oldest = this.#crouches.keys().next().value;
      if (oldest === undefined) break;
      this.#crouches.delete(oldest);
    }
    for (const [k, st] of this.#gazes.entries()) {
      if (nowMs - st.lastSeenMs > NONVERBAL_TRACKER_TTL_MS) {
        this.#gazes.delete(k);
      }
    }
    while (this.#gazes.size > MAX_TRACKED_NONVERBAL_PLAYERS) {
      const oldest = this.#gazes.keys().next().value;
      if (oldest === undefined) break;
      this.#gazes.delete(oldest);
    }
  }

  clear(): void {
    this.#crouches.clear();
    this.#gazes.clear();
  }

  removePlayer(playerName: string): void {
    const key = playerName.trim().toLowerCase();
    this.#crouches.delete(key);
    this.#gazes.delete(key);
  }

  recordSneakSample(
    playerName: string,
    isSneaking: boolean,
    nowMs: number,
  ): NonVerbalSignalHit | null {
    const key = playerName.trim().toLowerCase();
    if (key === '') return null;
    this.#pruneStale(nowMs);
    let st = this.#crouches.get(key);
    if (st === undefined) {
      st = {
        lastSneaking: isSneaking,
        edgeTimes: [],
        lastSeenMs: nowMs,
        cooldownUntilMs: Number.NEGATIVE_INFINITY,
      };
      this.#crouches.set(key, st);
      return null;
    }
    st.lastSeenMs = nowMs;
    if (st.lastSneaking !== isSneaking) {
      st.lastSneaking = isSneaking;
      st.edgeTimes.push(nowMs);
      while (st.edgeTimes.length > 0 && nowMs - st.edgeTimes[0]! > CROUCH_SPAM_WINDOW_MS) {
        st.edgeTimes.shift();
      }
      if (st.edgeTimes.length >= CROUCH_SPAM_MIN_TOGGLES && nowMs >= st.cooldownUntilMs) {
        st.edgeTimes.length = 0;
        st.cooldownUntilMs = nowMs + CROUCH_SPAM_COOLDOWN_MS;
        return {
          kind: 'crouch_greeting',
          playerName: playerName.trim(),
          summary: `${playerName.trim()} 朝你连续下蹲打招呼`,
        };
      }
    }
    return null;
  }

  recordGazeSample(
    playerName: string,
    target: {
      readonly key: string;
      readonly label: string;
      readonly position: BodyPosition;
    } | null,
    nowMs: number,
  ): NonVerbalSignalHit | null {
    const pKey = playerName.trim().toLowerCase();
    if (pKey === '') return null;
    this.#pruneStale(nowMs);
    if (target === null) {
      const existing = this.#gazes.get(pKey);
      if (existing !== undefined) {
        existing.lastTargetKey = null;
        existing.lastReportedTargetKey = null;
        existing.consecutiveTicks = 0;
        existing.lastSeenMs = nowMs;
      }
      return null;
    }
    let st = this.#gazes.get(pKey);
    if (st === undefined) {
      st = {
        lastTargetKey: target.key,
        lastReportedTargetKey: null,
        lastTargetLabel: target.label,
        lastPosition: target.position,
        consecutiveTicks: 1,
        windowStartMs: nowMs,
        lastSeenMs: nowMs,
        cooldownUntilMs: Number.NEGATIVE_INFINITY,
      };
      this.#gazes.set(pKey, st);
      return null;
    }
    st.lastSeenMs = nowMs;

    const nearPrevPos =
      st.lastPosition !== null &&
      Math.hypot(
        target.position.x - st.lastPosition.x,
        target.position.y - st.lastPosition.y,
        target.position.z - st.lastPosition.z,
      ) <= 1.5;

    if (st.lastReportedTargetKey !== null && (st.lastReportedTargetKey === target.key || nearPrevPos)) {
      // 玩家持续停留在同一凝视点（例如挂机发呆），待视线移开后再重新触发
      return null;
    }

    if (
      (st.lastTargetKey === target.key || nearPrevPos) &&
      nowMs - st.windowStartMs <= GAZE_HOTSPOT_WINDOW_MS
    ) {
      st.consecutiveTicks += 1;
      st.lastTargetLabel = target.label;
      st.lastPosition = target.position;
      if (st.consecutiveTicks >= GAZE_HOTSPOT_MIN_TICKS && nowMs >= st.cooldownUntilMs) {
        st.consecutiveTicks = 0;
        st.lastReportedTargetKey = target.key;
        st.cooldownUntilMs = nowMs + GAZE_HOTSPOT_COOLDOWN_MS;
        const p = target.position;
        return {
          kind: 'gaze_hotspot',
          playerName: playerName.trim(),
          targetLabel: target.label,
          position: p,
          summary: `${playerName.trim()} 持续注视 ${target.label}(${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)})`,
        };
      }
    } else {
      st.lastTargetKey = target.key;
      st.lastReportedTargetKey = null;
      st.lastTargetLabel = target.label;
      st.lastPosition = target.position;
      st.consecutiveTicks = 1;
      st.windowStartMs = nowMs;
    }
    return null;
  }
}

const EFFECT_NAME_CN: Readonly<Record<string, string>> = {
  speed: '迅捷',
  slowness: '缓慢',
  haste: '急迫',
  mining_fatigue: '挖掘疲劳',
  strength: '力量',
  instant_health: '瞬间治疗',
  instant_damage: '瞬间伤害',
  jump_boost: '跳跃提升',
  nausea: '反胃',
  regeneration: '生命恢复',
  resistance: '抗性提升',
  fire_resistance: '防火',
  water_breathing: '水下呼吸',
  invisibility: '隐身',
  blindness: '失明',
  night_vision: '夜视',
  hunger: '饥饿',
  weakness: '虚弱',
  poison: '中毒',
  wither: '凋零',
  health_boost: '生命提升',
  absorption: '伤害吸收',
  saturation: '饱和',
  glowing: '发光',
  levitation: '飘浮',
  slow_falling: '缓降',
  conduit_power: '潮涌能量',
  dolphins_grace: '海豚的恩惠',
  bad_omen: '不祥之兆',
  hero_of_the_village: '村庄英雄',
  darkness: '黑暗',
  luck: '幸运',
  unluck: '霉运',
  trial_omen: '试炼之兆',
  raid_omen: '袭击之兆',
  wind_charged: '蓄风',
  weaving: '盘丝',
  oozing: '渗浆',
  infested: '寄生',
};

/** MC 1.21.1 状态效果数字 ID（1-based）到标准英文 key 映射。 */
const MC_121_EFFECT_ID_TO_KEY: Readonly<Record<number, string>> = {
  1: 'speed',
  2: 'slowness',
  3: 'haste',
  4: 'mining_fatigue',
  5: 'strength',
  6: 'instant_health',
  7: 'instant_damage',
  8: 'jump_boost',
  9: 'nausea',
  10: 'regeneration',
  11: 'resistance',
  12: 'fire_resistance',
  13: 'water_breathing',
  14: 'invisibility',
  15: 'blindness',
  16: 'night_vision',
  17: 'hunger',
  18: 'weakness',
  19: 'poison',
  20: 'wither',
  21: 'health_boost',
  22: 'absorption',
  23: 'saturation',
  24: 'glowing',
  25: 'levitation',
  26: 'luck',
  27: 'unluck',
  28: 'slow_falling',
  29: 'conduit_power',
  30: 'dolphins_grace',
  31: 'bad_omen',
  32: 'hero_of_the_village',
  33: 'darkness',
  34: 'trial_omen',
  35: 'raid_omen',
  36: 'wind_charged',
  37: 'weaving',
  38: 'oozing',
  39: 'infested',
};

/** 将状态效果 ID（字符串或数字 / `effect_19`）转为自然中文名称（避免 `poison`/`wither`/`effect_19` 泄漏）。 */
export function formatEffectNameCn(rawEffect: string | number): string {
  if (typeof rawEffect === 'number') {
    if (!Number.isFinite(rawEffect)) return '未知效果';
    const key = MC_121_EFFECT_ID_TO_KEY[Math.floor(rawEffect)];
    if (key !== undefined) return EFFECT_NAME_CN[key] ?? key;
    return '未知效果';
  }
  const norm = normalizeIdToken(rawEffect);
  const direct = EFFECT_NAME_CN[norm];
  if (direct !== undefined) return direct;
  const numMatch = /^(?:effect_)?(\d+)$/.exec(norm);
  if (numMatch?.[1] !== undefined) {
    const key = MC_121_EFFECT_ID_TO_KEY[Number(numMatch[1])];
    if (key !== undefined) return EFFECT_NAME_CN[key] ?? key;
  }
  return formatMcReadableName(norm, 'auto');
}

/** 格式化收礼来源归因文本。 */
export function formatGiftCollectionSummary(
  itemName: string,
  count: number,
  giverName: string | null,
): string {
  const itemCn = formatMcReadableName(itemName, 'item');
  const cntTag = count > 1 ? `×${Math.floor(count)}` : '';
  return giverName !== null && giverName.trim() !== ''
    ? `刚捡起 ${giverName.trim()} 丢来的${itemCn}${cntTag}`
    : `刚捡起地上的${itemCn}${cntTag}`;
}
