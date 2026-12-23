/**
 * 纯内存短期工作足迹（Short-Term Working Trail，零落盘）：
 *   - 只在当前连接会话中保留最近 24 个移动采样点（环形缓冲，位移 >= 8 格记一点）；
 *   - 持续追踪最近一次安全踏在干燥地面上的坐标 `lastDryLand`；
 *   - 断线或切换维度时清空；`mc-world-view` 仅在非干地/困水等异常情境下输出 1 行回溯提示，
 *     绝不输出原始时间戳，确保字节级时间稳定性。
 */

import type { BodyPosition } from '../primitives/types.js';
import type { BlockPos } from '../primitives/world.js';
import { formatCompassShortCn } from './local-geometry.js';
import type { BodyMedium } from './proprioception.js';

const MAX_TRAIL_POINTS = 24;
const MIN_RECORD_STEP_BLOCKS = 8;
const MIN_RECORD_STEP_Y = 4;
const TELEPORT_RESET_DIST = 48;
const MAX_SAMPLE_RING = 24;

export interface TrailWaypoint {
  readonly position: BlockPos;
  readonly medium: BodyMedium;
  readonly biomeLabelCn: string | null;
  readonly deltaYFromStart?: number;
}

export interface ShortTermTrailSnapshot {
  readonly waypointsCount: number;
  readonly recentWaypoints: readonly TrailWaypoint[];
  readonly lastDryLand: {
    readonly position: BlockPos;
    readonly biomeLabelCn: string | null;
    readonly distance: number | null;
    readonly directionCn: string | null;
  } | null;
  readonly startPoint: BlockPos | null;
  readonly startMedium?: BodyMedium | null;
  readonly distanceFromStart: number | null;
  readonly distance3dFromStart: number | null;
  readonly netDeltaYFromStart: number | null;
  readonly netHeadingFromStartCn: string | null;
  readonly stuck: boolean;
  readonly loopDetected: boolean;
  readonly loopCenter: BlockPos | null;
}

export class ShortTermTrail {
  readonly #waypoints: TrailWaypoint[] = [];
  readonly #sampleRing: BlockPos[] = [];
  readonly #motionRing: BlockPos[] = [];
  #lastSampledPos: BlockPos | null = null;
  #lastDryLand: { readonly position: BlockPos; readonly biomeLabelCn: string | null } | null = null;
  #startPoint: BlockPos | null = null;
  #startMedium: BodyMedium | null = null;
  #dimension: string | null = null;

  reset(): void {
    this.#waypoints.length = 0;
    this.#sampleRing.length = 0;
    this.#motionRing.length = 0;
    this.#lastSampledPos = null;
    this.#lastDryLand = null;
    this.#startPoint = null;
    this.#startMedium = null;
    this.#dimension = null;
  }

  recordSample(
    pos: BodyPosition | null,
    medium: BodyMedium,
    biomeLabelCn: string | null,
    dimension: string | null,
    options?: {
      readonly inPitOrPerch?: boolean;
      readonly nearLava?: boolean;
      readonly isMoving?: boolean;
      readonly readOnlySeed?: boolean;
    },
  ): void {
    if (pos === null) return;
    if (this.#dimension !== null && dimension !== null && this.#dimension !== dimension) {
      this.reset();
    }

    const intPos: BlockPos = {
      x: Math.floor(pos.x),
      y: Math.floor(pos.y),
      z: Math.floor(pos.z),
    };

    if (
      this.#lastSampledPos !== null &&
      Math.hypot(
        intPos.x - this.#lastSampledPos.x,
        intPos.y - this.#lastSampledPos.y,
        intPos.z - this.#lastSampledPos.z,
      ) >= TELEPORT_RESET_DIST
    ) {
      this.reset();
    }

    if (dimension !== null) {
      this.#dimension = dimension;
    }

    if (this.#startPoint === null) {
      this.#startPoint = intPos;
      this.#startMedium = medium;
    }

    const sameAsLast =
      this.#lastSampledPos !== null &&
      intPos.x === this.#lastSampledPos.x &&
      intPos.y === this.#lastSampledPos.y &&
      intPos.z === this.#lastSampledPos.z;

    this.#lastSampledPos = intPos;
    if (options?.readOnlySeed === true) {
      if (sameAsLast && this.#lastDryLand !== null) {
        return;
      }
    } else if (options?.isMoving === false) {
      // 机器人静止待命/聊天/睡眠时清空停滞计数，避免误报“疑似卡脚/卡树叶”
      this.#sampleRing.length = 0;
    } else {
      this.#sampleRing.push(intPos);
      if (this.#sampleRing.length > MAX_SAMPLE_RING) {
        this.#sampleRing.shift();
      }
    }

    const lastMotion = this.#motionRing[this.#motionRing.length - 1];
    if (
      lastMotion === undefined ||
      Math.hypot(intPos.x - lastMotion.x, intPos.y - lastMotion.y, intPos.z - lastMotion.z) >= 2
    ) {
      this.#motionRing.push(intPos);
      if (this.#motionRing.length > MAX_SAMPLE_RING) {
        this.#motionRing.shift();
      }
    }

    // 掉入坑洞、窄高台或紧邻岩浆岛时保留上一次安全干地，不覆盖回溯锚点
    if (
      medium === 'dry_land' &&
      options?.inPitOrPerch !== true &&
      options?.nearLava !== true
    ) {
      this.#lastDryLand = { position: intPos, biomeLabelCn };
    }

    const last = this.#waypoints[this.#waypoints.length - 1];
    const horizDist =
      last === undefined
        ? Number.POSITIVE_INFINITY
        : Math.hypot(intPos.x - last.position.x, intPos.z - last.position.z);
    const dyFromLast = last === undefined ? 0 : Math.abs(intPos.y - last.position.y);
    if (last === undefined || horizDist >= MIN_RECORD_STEP_BLOCKS || dyFromLast >= MIN_RECORD_STEP_Y) {
      const deltaYFromStart = intPos.y - this.#startPoint.y;
      this.#waypoints.push({
        position: intPos,
        medium,
        biomeLabelCn,
        ...(deltaYFromStart !== 0 ? { deltaYFromStart } : {}),
      });
      if (this.#waypoints.length > MAX_TRAIL_POINTS) {
        this.#waypoints.shift();
      }
    }
  }

  snapshot(currentPos: BodyPosition | null): ShortTermTrailSnapshot {
    const lastDryLand =
      this.#lastDryLand === null
        ? null
        : {
            position: this.#lastDryLand.position,
            biomeLabelCn: this.#lastDryLand.biomeLabelCn,
            distance:
              currentPos === null
                ? null
                : Math.round(
                    Math.hypot(
                      this.#lastDryLand.position.x - currentPos.x,
                      this.#lastDryLand.position.z - currentPos.z,
                    ),
                  ),
            directionCn:
              currentPos === null
                ? null
                : formatCompassShortCn(
                    this.#lastDryLand.position.x - currentPos.x,
                    this.#lastDryLand.position.z - currentPos.z,
                  ),
          };

    const distanceFromStart =
      currentPos !== null && this.#startPoint !== null
        ? Math.round(
            Math.hypot(currentPos.x - this.#startPoint.x, currentPos.z - this.#startPoint.z),
          )
        : null;
    const netHeadingFromStartCn =
      currentPos !== null && this.#startPoint !== null && distanceFromStart !== null && distanceFromStart >= 4
        ? formatCompassShortCn(
            currentPos.x - this.#startPoint.x,
            currentPos.z - this.#startPoint.z,
          )
        : null;

    const netDeltaYFromStart =
      currentPos !== null && this.#startPoint !== null
        ? Math.round(currentPos.y - this.#startPoint.y)
        : null;
    const distance3dFromStart =
      currentPos !== null && this.#startPoint !== null
        ? Math.round(
            Math.hypot(
              currentPos.x - this.#startPoint.x,
              currentPos.y - this.#startPoint.y,
              currentPos.z - this.#startPoint.z,
            ),
          )
        : null;

    let stuck = false;
    if (this.#sampleRing.length >= 8) {
      const tail = this.#sampleRing.slice(-8);
      const anchor = tail[0]!;
      const maxDrift = tail.reduce(
        (acc, p) => Math.max(acc, Math.hypot(p.x - anchor.x, p.y - anchor.y, p.z - anchor.z)),
        0,
      );
      if (maxDrift <= 2) {
        stuck = true;
      }
    }

    let loopDetected = false;
    let loopCenter: BlockPos | null = null;
    if (this.#motionRing.length >= 6) {
      const recent = this.#motionRing.slice(-14);
      let revisits = 0;
      let latestRevisitPos: BlockPos | null = null;
      let pathLen = 0;
      for (let i = 1; i < recent.length; i += 1) {
        pathLen += Math.hypot(
          recent[i]!.x - recent[i - 1]!.x,
          recent[i]!.y - recent[i - 1]!.y,
          recent[i]!.z - recent[i - 1]!.z,
        );
      }
      for (let j = 3; j < recent.length; j += 1) {
        const cur = recent[j]!;
        let matchedThisStep = false;
        for (let i = 0; i <= j - 3; i += 1) {
          const prev = recent[i]!;
          if (Math.hypot(cur.x - prev.x, cur.y - prev.y, cur.z - prev.z) <= 3) {
            let maxExcursion = 0;
            for (let k = i + 1; k < j; k += 1) {
              const mid = recent[k]!;
              maxExcursion = Math.max(
                maxExcursion,
                Math.hypot(mid.x - prev.x, mid.y - prev.y, mid.z - prev.z),
              );
            }
            if (maxExcursion >= 4) {
              matchedThisStep = true;
              break;
            }
          }
        }
        if (matchedThisStep) {
          revisits += 1;
          latestRevisitPos = cur;
        }
      }
      const firstPt = recent[0]!;
      const lastPt = recent[recent.length - 1]!;
      const netDisp = Math.hypot(lastPt.x - firstPt.x, lastPt.y - firstPt.y, lastPt.z - firstPt.z);
      if (revisits >= 2 || (pathLen >= 22 && netDisp <= 5)) {
        loopDetected = true;
        loopCenter = latestRevisitPos ?? lastPt;
      }
    }

    return {
      waypointsCount: this.#waypoints.length,
      recentWaypoints: [...this.#waypoints.slice(-8)],
      lastDryLand,
      startPoint: this.#startPoint,
      startMedium: this.#startMedium,
      distanceFromStart,
      distance3dFromStart,
      netDeltaYFromStart,
      netHeadingFromStartCn,
      stuck,
      loopDetected,
      loopCenter,
    };
  }
}

/**
 * 在非干地受困、原地滞留或绕障折返兜圈时输出 1 行回溯参考（零时间戳）。
 */
export function formatShortTermTrailViewLine(
  trail: ShortTermTrailSnapshot,
  medium: BodyMedium,
  options?: { readonly isActivelyMoving?: boolean },
): string | null {
  const inHazardOrWater =
    medium === 'shallow_water' ||
    medium === 'deep_water' ||
    medium === 'underwater' ||
    medium === 'lava' ||
    medium === 'airborne';
  const effectiveStuck = trail.stuck && options?.isActivelyMoving !== false;

  if (!inHazardOrWater && !trail.loopDetected && !effectiveStuck) return null;

  const parts: string[] = [];
  if ((inHazardOrWater || effectiveStuck || trail.loopDetected) && trail.lastDryLand !== null) {
    const p = trail.lastDryLand.position;
    const distPart =
      trail.lastDryLand.distance !== null && trail.lastDryLand.directionCn !== null
        ? `（${trail.lastDryLand.directionCn}约 ${trail.lastDryLand.distance} 格）`
        : '';
    parts.push(`上次踏在干地 (${p.x}, ${p.y}, ${p.z})${distPart}`);
  } else if (inHazardOrWater && trail.startPoint !== null) {
    const startInWater =
      trail.startMedium === 'shallow_water' ||
      trail.startMedium === 'deep_water' ||
      trail.startMedium === 'underwater';
    const startTag = startInWater ? '本次入场点(水中)' : '本次入场点';
    parts.push(`${startTag} (${trail.startPoint.x}, ${trail.startPoint.y}, ${trail.startPoint.z})`);
  }

  if (trail.loopDetected) {
    const c = trail.loopCenter;
    parts.push(
      c !== null
        ? `疑似绕障折返兜圈（附近 (${c.x}, ${c.y}, ${c.z})），请换向或拆垫块绕行`
        : '疑似绕障折返兜圈，请换向或拆垫块绕行',
    );
  } else if (effectiveStuck) {
    parts.push('近期多次采样位置停滞（疑似卡脚/卡树叶）');
  }

  if (trail.distanceFromStart !== null && trail.distanceFromStart >= 24 && trail.netHeadingFromStartCn !== null) {
    const dyPart =
      trail.netDeltaYFromStart !== null && Math.abs(trail.netDeltaYFromStart) >= 4
        ? `、垂直ΔY=${trail.netDeltaYFromStart > 0 ? `+${trail.netDeltaYFromStart}` : trail.netDeltaYFromStart}`
        : '';
    parts.push(`已相对入场点朝${trail.netHeadingFromStartCn}移动约 ${trail.distanceFromStart} 格${dyPart}`);
  } else if (trail.netDeltaYFromStart !== null && Math.abs(trail.netDeltaYFromStart) >= 6) {
    parts.push(
      `已相对入场点垂直位移 ΔY=${trail.netDeltaYFromStart > 0 ? `+${trail.netDeltaYFromStart}` : trail.netDeltaYFromStart} 格`,
    );
  }

  if (parts.length === 0) return null;
  return `- 短期足迹（记忆，非实时）：${parts.join('｜')}`;
}
