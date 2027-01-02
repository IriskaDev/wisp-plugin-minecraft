/**
 * Cerebellum v2 Layer 3 · Baritone 动作代价模型（ActionCosts）。
 *
 * 纪律：
 *   1. 所有基础时间代价均以游戏 tick（20 ticks = 1s）为基准量纲，保证 `COST_HEURISTIC <= SPRINT_ONE_BLOCK_COST`
 *      使 3D A* 启发式始终可采纳（admissible）且一致（consistent）；
 *   2. 显式导出 Baritone 核心常数与 `FALL_N_BLOCKS_COST[0..4096]` 自由落体精确查表；
 *   3. 破墙与搭桥叠加足够高的非破坏性绕路惩罚，确保 7–10+ 格绕路或走门严格优于破墙或搭桥。
 */

/** 正常步行 1 格代价（ticks）：20 / 4.317 m/s。 */
export const WALK_ONE_BLOCK_COST = 20 / 4.317;

/** 疾跑 1 格代价（ticks）：20 / 5.612 m/s。 */
export const SPRINT_ONE_BLOCK_COST = 20 / 5.612;

/** 水中水平游动 1 格代价（ticks）：20 / 2.2 m/s。 */
export const WALK_ONE_IN_WATER_COST = 20 / 2.2;

/** 灵魂沙表面步行 1 格代价（ticks）。 */
export const WALK_ONE_OVER_SOUL_SAND_COST = WALK_ONE_BLOCK_COST * 2;

/** 爬梯或水上攀升 1 格标准代价（ticks）：20 / 2.35 m/s。 */
export const LADDER_OR_WATER_UP_COST = 20 / 2.35;

/** 顺梯子/脚手架下降 1 格代价（ticks）：20 / 3.0 m/s。 */
export const LADDER_DOWN_ONE_COST = 20 / 3.0;

/** 潜行（含搭桥边沿微移）1 格代价（ticks）：20 / 1.3 m/s。 */
export const SNEAK_ONE_BLOCK_COST = 20 / 1.3;

/** 走离方块边缘步出代价（Baritone `WALK_OFF_BLOCK_COST`）。 */
export const WALK_OFF_BLOCK_COST = WALK_ONE_BLOCK_COST * 0.8;

/** 落稳后居中代价（Baritone `CENTER_AFTER_FALL_COST`）。 */
export const CENTER_AFTER_FALL_COST = WALK_ONE_BLOCK_COST - WALK_OFF_BLOCK_COST;

/** 跳跃额外厌恶惩罚（ticks），避免无意义反复起跳。 */
export const JUMP_PENALTY = 2;

/** 放置方块（搭桥/垫脚）基础惩罚（ticks）。 */
export const PLACE_BLOCK_PENALTY = 20;

/** 垫脚柱额外保守惩罚（ticks），确保 15+ 格绕路走现有楼梯/梯子严格优于原地搭柱垫脚。 */
export const PILLAR_EXTRA_PENALTY = 65;

/** 凌空搭桥额外保守惩罚（ticks），避免寻路为省少量绕路在河流或村落上空架设长桥。 */
export const BRIDGE_EXTRA_PENALTY = 65;

/** 自然地形整格上跳额外坡度惩罚（ticks，仅作用于泥土/草地/沙/砂砾/粘土/陶瓦等自然地形方块，不作用于玩家人工搭建的石/木阶梯与楼梯），引导优先走平坦桥梁与现成阶梯而非翻山。 */
export const UPHILL_ASCEND_EXTRA_PENALTY = 4;

/** 挖掘单格方块额外固定附加惩罚（ticks）。 */
export const BREAK_ADDITIONAL_PENALTY = 2;

/**
 * 真实挖掘交互耗时开销（ticks，约 1.8s）：停步、瞄准、切换工具与服务端状态同步的固定成本，
 * 确保自然地形普通坡地或绕路几秒时不会无谓刨块。
 */
export const BREAK_INTERACTION_OVERHEAD_TICKS = 36;

/**
 * 破墙绕行基础惩罚（ticks）：叠加交互开销后保证即使持有高阶工具，
 * 破 1–2 格通道仍严格劣于 10–25+ 格步行绕路或走门。
 */
export const BREAK_BASE_PENALTY = 60;

/**
 * 破除自家蓝图结构单格惩罚（ticks，等效约 36 秒步行绕路）：
 * 破 2 格自家蓝图墙至少等价 1440+ ticks（约 72s+），确保从大门绕一圈多走十几二十秒时严格走门不拆墙；
 * 若绕路耗时极长或被彻底封死无门路，仍允许破墙脱困并由执行器顺手回填。
 */
export const OWN_BLUEPRINT_BREAK_PENALTY = 720;

/** 不可采集（缺少正确工具）方块额外惩罚（ticks）。 */
export const NON_HARVEST_BREAK_PENALTY = 30;

/** 开门交互惩罚（ticks），远低于破墙从而强烈引导优先走门。 */
export const OPEN_DOOR_PENALTY = 4;

/** 穿过围栏栅栏门的额外绕路惩罚（ticks），引导优先绕开无关牧场/围栏圈。 */
export const FENCE_GATE_TRANSIT_PENALTY = 18;

/** 踏上耕地软避让惩罚（ticks）。 */
export const FARMLAND_STEP_PENALTY = 12;

/** 跃下或跑酷落上耕地（存在物理踩坏风险）的软避让惩罚（ticks），高惩罚避让但不再封死通路。 */
export const FARMLAND_TRAMPLE_RISK_PENALTY = 48;

/** 可采纳水平启发系数（严格 `<= SPRINT_ONE_BLOCK_COST` ≈ 3.56379）。 */
export const COST_HEURISTIC = 3.563;

/** 深水竖直上浮 1 格代价（极低，引导立刻上浮至表层水面）。 */
export const WATER_PILLAR_UP_COST = 0.5;

/** 水下未贴顶横游附加惩罚，抑制湖底盲目横游。 */
export const DEEP_WATER_HORIZ_PENALTY = 4;

/** 高落差直接跳入深水（>=4 格，常见于水洞/海渊入口）的额外代价基数，避开意外坠崖进水洞。 */
export const DEEP_WATER_DROP_PENALTY = 36;

/** 坑沿/崖边邻接 1 条悬空陡边（>=3 格深坑或危险）的额外避险代价（引导靠内侧走，宁可多绕几格不走坑沿）。 */
export const CLIFF_RIM_ADJACENT_PENALTY = 18;

/** 每多一条悬空陡边的叠加惩罚（如 1 格宽独木桥或坑角双悬空），防止走最险窄角。 */
export const CLIFF_RIM_EXTRA_EDGE_PENALTY = 14;

/** 陆地主动跌落 2 格的额外保守惩罚。 */
export const DRY_DROP_2_PENALTY = 14;

/** 陆地主动跌落 >=3 格的额外基础避险惩罚（防为省两步横路随便跳进深坑再爬出来）。 */
export const DRY_DROP_3_BASE_PENALTY = 36;

/** 陆地跌落超过 3 格时每多 1 格的递增惩罚。 */
export const DRY_DROP_EXTRA_PER_BLOCK = 28;

/** 跨 1 格空隙起跳额外厌恶惩罚（ticks），仅在普通平走/浅绕不可行或代价更高时启用。 */
export const PARKOUR_1_GAP_PENALTY = 8;

/** 跨 2 格空隙疾跑起跳额外厌恶惩罚（ticks）。 */
export const PARKOUR_2_GAP_PENALTY = 16;

/** 深沟/悬崖（落差 >=3 格）上方跨沟起跳的额外避险惩罚（ticks）。 */
export const PARKOUR_DEEP_GAP_CAUTION_PENALTY = 12;

/** 主动跳入无步行出口封闭深坑（>=2 格）的极高避险惩罚。 */
export const PIT_TRAP_DROP_PENALTY = 160;

/** 近期实际坠落过的深坑边缘记忆避让惩罚。 */
export const PIT_HAZARD_MEMORY_PENALTY = 90;

/** 计算跌落 `dropBlocks` 格落水时的额外避险代价（1-3 格浅跌零惩罚；>=4 格起递增惩罚但仍保留目标就在水下的可达性）。 */
export function getDeepWaterDropPenalty(dropBlocks: number): number {
  if (!Number.isFinite(dropBlocks) || dropBlocks < 4) return 0;
  return DEEP_WATER_DROP_PENALTY + (dropBlocks - 4) * 6;
}

/** 计算陆地主动向下跌落 `dropBlocks` 格的额外避险代价（1 格正常台阶零惩罚；2 格轻罚；>=3 格重罚）。 */
export function getDryDropPenalty(dropBlocks: number): number {
  if (!Number.isFinite(dropBlocks) || dropBlocks <= 1) return 0;
  if (dropBlocks === 2) return DRY_DROP_2_PENALTY;
  return DRY_DROP_3_BASE_PENALTY + (dropBlocks - 3) * DRY_DROP_EXTRA_PER_BLOCK;
}

/** `FALL_N_BLOCKS_COST` 支持的最大整数跌落格数。 */
export const MAX_FALL_COST_BLOCKS = 4096;

/** 计算 Minecraft 自由落体跨越任意浮点距离 `distance` 所需的精确 tick 数。 */
export function distanceToFallTicks(distance: number): number {
  if (!Number.isFinite(distance) || distance <= 0) return 0;
  let currentDist = 0;
  let tick = 0;
  while (true) {
    // MC 垂直运动每 tick 增量：((0.98^tick) - 1) * (-3.92)
    const velocity = (Math.pow(0.98, tick) - 1) * -3.92;
    if (currentDist + velocity >= distance) {
      return tick + (distance - currentDist) / velocity;
    }
    currentDist += velocity;
    tick += 1;
    if (tick > 2000) {
      return tick;
    }
  }
}

function buildFallNBlocksCost(): readonly number[] {
  const costs = new Array<number>(MAX_FALL_COST_BLOCKS + 1);
  costs[0] = 0;
  let currentDist = 0;
  let tick = 0;
  for (let blocks = 1; blocks <= MAX_FALL_COST_BLOCKS; blocks += 1) {
    while (true) {
      const velocity = (Math.pow(0.98, tick) - 1) * -3.92;
      if (currentDist + velocity >= blocks) {
        costs[blocks] = tick + (blocks - currentDist) / velocity;
        break;
      }
      currentDist += velocity;
      tick += 1;
    }
  }
  return costs;
}

/** `FALL_N_BLOCKS_COST[0..4096]`：自由落体 `N` 格精确时间代价（ticks）。 */
export const FALL_N_BLOCKS_COST: readonly number[] = buildFallNBlocksCost();

/** 上跳 1 格时间代价（Baritone：`FALL_1_25_BLOCKS_COST - FALL_0_25_BLOCKS_COST`）。 */
export const JUMP_ONE_BLOCK_COST =
  distanceToFallTicks(1.25) - distanceToFallTicks(0.25);

/** 查表获取跌落 `blocks` 格的精确代价（超出 `[0..4096]` 时安全夹紧或退化线性）。 */
export function getFallCost(blocks: number): number {
  if (!Number.isFinite(blocks) || blocks <= 0) return 0;
  const idx = Math.floor(blocks);
  if (idx <= MAX_FALL_COST_BLOCKS) {
    return FALL_N_BLOCKS_COST[idx] ?? 0;
  }
  const base = FALL_N_BLOCKS_COST[MAX_FALL_COST_BLOCKS] ?? 0;
  return base + (idx - MAX_FALL_COST_BLOCKS) * (1 / 3.92);
}

/** 计算安全挖掘单格方块的综合寻路代价（ticks）。 */
export function computeBreakCost(input: {
  readonly durationTicks: number;
  readonly penaltyMultiplier?: number;
  readonly canHarvest?: boolean;
  readonly extraBreakCount?: number;
  readonly ownBlueprint?: boolean;
}): number {
  const rawTicks = Number.isFinite(input.durationTicks)
    ? Math.max(0, input.durationTicks)
    : 400;
  const mult =
    input.penaltyMultiplier !== undefined &&
    Number.isFinite(input.penaltyMultiplier) &&
    input.penaltyMultiplier > 0
      ? input.penaltyMultiplier
      : 1;
  const harvestPenalty = input.canHarvest === false ? NON_HARVEST_BREAK_PENALTY : 0;
  const extraCount =
    input.extraBreakCount !== undefined && input.extraBreakCount > 0
      ? Math.floor(input.extraBreakCount)
      : 0;
  const extraCost =
    extraCount * (BREAK_ADDITIONAL_PENALTY + 15);
  const ownBlueprintPenalty =
    input.ownBlueprint === true ? OWN_BLUEPRINT_BREAK_PENALTY : 0;
  return (
    BREAK_BASE_PENALTY +
    BREAK_INTERACTION_OVERHEAD_TICKS +
    BREAK_ADDITIONAL_PENALTY +
    rawTicks * mult +
    harvestPenalty +
    extraCost +
    ownBlueprintPenalty
  );
}
