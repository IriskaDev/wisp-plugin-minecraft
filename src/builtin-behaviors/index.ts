/**
 * 内置行动脚本加载器与沙箱 API 契约文档（经 `/minecraft` 挂载的 `docs/behavior-api.md` 提供给 LLM）。
 */

import { readFileSync } from 'node:fs';
import type { BehaviorMeta, BuiltinBehaviorEntry } from '../sandbox/types.js';

export const BUILTIN_MODE_NAMES = [] as const;

export type BuiltinModeName = (typeof BUILTIN_MODE_NAMES)[number];

export const BUILTIN_MODE_NAME_SET: ReadonlySet<string> = new Set(BUILTIN_MODE_NAMES);

export const BUILTIN_TASK_NAMES = [
  'follow_player',
  'approach_player',
  'mine_visible_block',
  'look_around',
  'accompany',
  'gather',
  'guard',
  'forage',
  'scout',
  'place_utility',
  'equip_item',
  'craft_item',
  'ensure_tools',
  'collect_drops',
  'goto_position',
  'drop_to_player',
  'sleep_in_bed',
  'place_torches',
  'store_or_fetch_chest',
  'smelt_item',
  'use_anvil',
  'eat_food',
  'build_temp_shelter',
  'place_blocks',
  'dig_blocks',
  'interact_block',
  'use_item_on_block',
  'interact_entity',
  'hunt_animal',
  'fight_hostile',
  'harvest_crops',
  'move_direction',
  'run_sequence',
  'build_blueprint',
  'ride_vehicle',
  'fish',
  'snuggle_player',
  'use_item',
  'decorate_wall',
  'trade_villager',
  'use_workstation',
  'write_book',
] as const;

export type BuiltinTaskName = (typeof BUILTIN_TASK_NAMES)[number];

export const BUILTIN_TASK_NAME_SET: ReadonlySet<string> = new Set(BUILTIN_TASK_NAMES);

export const BUILTIN_BEHAVIOR_NAMES = [
  'follow_player',
  'approach_player',
  'mine_visible_block',
  'look_around',
  'accompany',
  'gather',
  'guard',
  'forage',
  'scout',
  'place_utility',
  'equip_item',
  'craft_item',
  'ensure_tools',
  'collect_drops',
  'goto_position',
  'drop_to_player',
  'sleep_in_bed',
  'place_torches',
  'store_or_fetch_chest',
  'smelt_item',
  'use_anvil',
  'eat_food',
  'build_temp_shelter',
  'place_blocks',
  'dig_blocks',
  'interact_block',
  'use_item_on_block',
  'interact_entity',
  'hunt_animal',
  'fight_hostile',
  'harvest_crops',
  'move_direction',
  'run_sequence',
  'build_blueprint',
  'ride_vehicle',
  'fish',
  'snuggle_player',
  'use_item',
  'decorate_wall',
  'trade_villager',
  'use_workstation',
  'write_book',
] as const;

export type BuiltinBehaviorName = (typeof BUILTIN_BEHAVIOR_NAMES)[number];

/** 内置脚本的权威元信息声明（与对应 `.js` 文件的 `export const meta` 保持一致）。 */
export const BUILTIN_BEHAVIOR_METAS: Readonly<Record<BuiltinBehaviorName, BehaviorMeta>> = {
  accompany: {
    name: 'accompany',
    description: '10 格舒适区内自主伴随互动（安全漫步、门前通行、安全顺手拾取与轻蹲致意），超出范围平滑追赶。',
    params: {
      targetName: {
        type: 'string',
        default: '',
        description: '要陪伴的玩家名称；留空则自动寻找视野内最近玩家',
      },
      leashRadius: {
        type: 'number',
        default: 10,
        description: '舒适区半径（格）；玩家在此范围内不追赶，自由活动并互动',
      },
      distance: {
        type: 'number',
        default: 4,
        description: '玩家超出舒适区触发追赶时，期望追回到的水平距离（格）',
      },
      pollIntervalMs: {
        type: 'number',
        default: 600,
        description: '伴随状态轮询间隔（毫秒）',
      },
      pickUpNearbyDrops: {
        type: 'boolean',
        default: true,
        description: '舒适区内周边安全时是否顺手拾取附近地面掉落物（递物后 15 秒内自动抑制）',
      },
      allowOpenDoors: {
        type: 'boolean',
        default: true,
        description: '追赶玩家遇无路时是否允许受控开启挡路木门（常规寻路默认不经过围栏/栅栏门）',
      },
      allowFenceGates: {
        type: 'boolean',
        default: false,
        description: '追赶玩家时是否允许穿过或开启围栏栅栏门（默认 false，仅在明确要进入围栏/牧场内时传 true）',
      },
    },
  },
  gather: {
    name: 'gather',
    description: '在自主活动半径内持续采集自然资源（优先原木与常见矿石、自动工具切换与升级、采后拾取掉落物、无路脱坑）。',
    params: {
      blockName: {
        type: 'string',
        default: '',
        description: '目标方块名（如 oak_log；留空表示自动优先采集原木与矿石等天然资源）',
      },
      blockNames: {
        type: 'array',
        description: '可选：候选方块名数组',
      },
      targetCount: {
        type: 'number',
        default: 0,
        description: '目标采集数量；0 表示持续采集模式直至停下或背包空位不足',
      },
      maxDistance: {
        type: 'number',
        default: 24,
        description: '单次搜索半径（格，4–32，默认 24）',
      },
      reachDistance: {
        type: 'number',
        default: 2.5,
        description: '挖掘前靠近距离（格，1–4.5，默认 2.5）',
      },
      pollIntervalMs: {
        type: 'number',
        default: 250,
        description: '两次采集循环之间的等待间隔（毫秒）',
      },
      autoCollectDrops: {
        type: 'boolean',
        default: true,
        description: '默认 true：每轮挖掘后顺手拾取附近掉落物',
      },
      autoUpgradeTools: {
        type: 'boolean',
        default: true,
        description: '默认 true：材料与工作台条件满足时自动尝试合成或升级工具',
      },
      minEmptySlots: {
        type: 'number',
        default: 2,
        description: '背包空位低于该值时自动停止采集（默认 2）',
      },
      finishTree: {
        type: 'boolean',
        default: true,
        description: '默认 true：已开始采集的自然树即便到达目标数也尽量砍完防浮空',
      },
    },
  },
  follow_player: {
    name: 'follow_player',
    description: '持续跟随指定玩家并保持目标距离（支持最远 96 格追踪与划船追随），留空目标名时自动锁定主人或视野内唯一/最近玩家；目标消失后诚实回报 target_lost。',
    params: {
      targetName: {
        type: 'string',
        required: false,
        default: '',
        description: '要跟随的玩家名称；留空自动锁定主人或视野内最近玩家',
      },
      distance: {
        type: 'number',
        default: 3,
        description: '期望保持的水平距离（格）',
      },
      durationMs: {
        type: 'number',
        default: 20000,
        description: '持续跟随总时长上限（毫秒）',
      },
      pollIntervalMs: {
        type: 'number',
        default: 300,
        description: '跟随循环的轮询间隔（毫秒）',
      },
      allowOpenDoors: {
        type: 'boolean',
        default: true,
        description: '跟随途中遇无路时是否允许受控开启挡路木门（常规寻路默认不经过围栏/栅栏门）',
      },
      allowFenceGates: {
        type: 'boolean',
        default: false,
        description: '跟随时是否允许穿过或开启围栏栅栏门（默认 false，仅在明确要进入围栏/牧场内时传 true）',
      },
    },
  },
  approach_player: {
    name: 'approach_player',
    description: '移动到指定玩家附近后停止并转向对方，途经闭锁可开门支持受控开启。',
    params: {
      targetName: {
        type: 'string',
        required: false,
        default: '',
        description: '要靠近的玩家名称；留空且视野内仅有 1 名玩家时自动锁定',
      },
      distance: {
        type: 'number',
        default: 2.5,
        description: '停靠距离（格）',
      },
      timeoutMs: {
        type: 'number',
        default: 12000,
        description: '移动超时上限（毫秒）',
      },
      allowOpenDoors: {
        type: 'boolean',
        default: true,
        description: '靠近途中遇闭锁非铁门时是否允许受控开启（常规寻路默认不经过围栏/栅栏门）',
      },
      allowFenceGates: {
        type: 'boolean',
        default: false,
        description: '靠近玩家时是否允许穿过或开启围栏栅栏门（默认 false，仅在明确要进入围栏/牧场内时传 true）',
      },
    },
  },
  mine_visible_block: {
    name: 'mine_visible_block',
    description: '寻找视野内指定类型方块、靠近、转向并挖掘；支持 count 一次连续采多块。',
    params: {
      blockName: {
        type: 'string',
        default: '',
        description: '目标方块名（留空表示任意可挖方块）',
      },
      count: {
        type: 'number',
        default: 1,
        description: '期望连续挖掘的数量（1–16，默认 1）',
      },
      pickUpDrops: {
        type: 'boolean',
        default: true,
        description: '挖掘多块时是否顺路靠近拾取附近刚掉落的物品（默认 true）',
      },
      maxDistance: {
        type: 'number',
        default: 16,
        description: '搜索半径（格）',
      },
      reachDistance: {
        type: 'number',
        default: 3,
        description: '挖掘前需要靠近的距离（格）',
      },
      toolName: {
        type: 'string',
        default: '',
        description: '可选：挖掘前尝试装备的背包物品名',
      },
    },
  },
  look_around: {
    name: 'look_around',
    description: '原地环顾四周并汇总视野观察结果。',
    params: {
      radius: {
        type: 'number',
        default: 16,
        description: '观察半径（格）',
      },
      pauseMs: {
        type: 'number',
        default: 150,
        description: '每个方向转向后的停顿间隔（毫秒）',
      },
      includeBlocks: {
        type: 'boolean',
        default: true,
        description: '是否采集附近方块摘要',
      },
    },
  },
  place_utility: {
    name: 'place_utility',
    description: '在指定位置或安全落脚点放置工作台、熔炉、箱子、火把等功能方块。',
    params: {
      itemName: {
        type: 'string',
        description: '待放置的功能方块物品名（默认 crafting_table；兼容 item / type / kind / utility / block 别名）',
      },
      position: {
        type: 'object',
        description: '可选：目标放置方块坐标 { x, y, z }；缺省时自动寻找附近安全位置',
      },
      facing: {
        type: 'string',
        description: '可选：显式指定朝向 north|south|east|west|up|down；箱/炉/工作台朝向开放站位侧，床的 position 为床尾、facing 指向床头(枕头)且贴墙时会自动把枕头靠墙、床尾朝向室内',
      },
      keepExactFacing: {
        type: 'boolean',
        default: false,
        description: '可选：放床时设为 true 可禁用贴墙自动校正床头朝向，严格按原 position 与 facing 放置',
      },
      maxWalkDistance: {
        type: 'number',
        default: 16,
        description: '最大允许走近距离（格）',
      },
      reuseExisting: {
        type: 'boolean',
        default: true,
        description: '默认 true：未指定坐标且近邻或固定基地已有同类可用设施时直接复用',
      },
      forcePlace: {
        type: 'boolean',
        default: false,
        description: '设为 true 时跳过复用检查，强制新放设施',
      },
      recordBaseWorkshop: {
        type: 'boolean',
        default: false,
        description: '设为 true 时将该设施登记到当前世界 L2 固定基地工坊',
      },
      baseName: {
        type: 'string',
        description: '可选：固定基地工坊名称（如 primary）',
      },
      center: {
        type: 'object',
        description: '可选：基地工坊中心坐标 { x, y, z }',
      },
      utilities: {
        type: 'array',
        description: '可选：额外并入基地工坊锚点的 { kind, position } 列表',
      },
      pinned: {
        type: 'boolean',
        description: '可选：是否置顶主基地工坊记录',
      },
    },
  },
  equip_item: {
    name: 'equip_item',
    description: '装备背包中的指定物品到目标槽位、自动穿戴最高阶护甲，或通过 mode:"unequip" 将穿在身上的护甲/副手/手持物品安全脱回背包。',
    params: {
      mode: {
        type: 'string',
        default: 'equip',
        description: '操作模式：equip（装备/穿戴，默认）/ unequip（将穿在身上的护甲、副手或手持物品安全脱回背包，支持 destination:"all" 全脱护甲）',
      },
      itemName: {
        type: 'string',
        default: '',
        description: '要装备的物品名；当 autoArmor 为 true 时可留空',
      },
      destination: {
        type: 'string',
        description: '装备槽位：hand | off-hand | head | torso | legs | feet（默认 hand；兼容 slot / offhand / 副手 等常用别名）',
      },
      autoArmor: {
        type: 'boolean',
        default: false,
        description: '为 true 时自动扫描背包装备各部位最高阶护甲',
      },
    },
  },
  craft_item: {
    name: 'craft_item',
    description: '在背包或工作台合成指定物品（支持原木自动展开与工作台自动靠近或临时放置；mode:"repair" 支持背包 2×2 免费二合一无附魔受损工具）。',
    params: {
      itemName: {
        type: 'string',
        default: '',
        description: '目标物品 ID（兼容 item / name / target 别名），例如 crafting_table / stone_pickaxe / torch / chest；repair 模式下可留空自动挑最旧同类工具',
      },
      count: {
        type: 'number',
        default: 1,
        description: '目标产出份数（1–64，默认 1）',
      },
      mode: {
        type: 'string',
        default: 'craft',
        description: '操作模式：craft（合成物品，默认）/ repair（背包 2×2 合并两件同类无附魔受损工具并+5%耐久，绝不合并附魔装备）',
      },
      autoExpandBase: {
        type: 'boolean',
        default: true,
        description: '材料不足时是否自动将原木展开为木板、木板展开为木棍',
      },
      autoPlaceTable: {
        type: 'boolean',
        default: true,
        description: '需要工作台且附近无工作台时，是否自动合成或放置背包中的工作台',
      },
      tableSearchRadius: {
        type: 'number',
        default: 48,
        description: '查找附近已有或固定基地工作台的半径（格，4–48）',
      },
    },
  },
  ensure_tools: {
    name: 'ensure_tools',
    description: '按熟练玩家阶梯自动合成并升级基础工具武器（木镐 -> 石镐 -> 石剑 -> 石斧 -> 石铲 -> 铁镐与盾牌），并在完成后手持最佳镐及副手装备盾牌。',
    params: {
      maxUpgrades: {
        type: 'number',
        default: 8,
        description: '单次最多连续合成或升级的工具/装备件数（1–8，默认 8）',
      },
      equipBestPickaxe: {
        type: 'boolean',
        default: true,
        description: '完成后是否自动将最高阶可用镐装备到主手',
      },
      tableSearchRadius: {
        type: 'number',
        default: 48,
        description: '查找附近已有或固定基地工作台的半径（格，4–48）',
      },
    },
  },
  collect_drops: {
    name: 'collect_drops',
    description: '拾取附近指定或全部地面掉落物，遇敌对生物近身则安全中止并避开不可达目标。',
    params: {
      itemName: {
        type: 'string',
        default: '',
        description: '仅拾取指定物品名；留空则拾取最近掉落物',
      },
      maxItems: {
        type: 'number',
        default: 8,
        description: '单次最多拾取掉落物堆数（1–32，默认 8）',
      },
      maxDistance: {
        type: 'number',
        default: 16,
        description: '掉落物搜索半径（格，2–32，默认 16）',
      },
      safeHostileRadius: {
        type: 'number',
        default: 0,
        description: '可选：敌对生物安全避让半径（格，默认 0 不阻拦，传正数则避开近距敌怪）',
      },
    },
  },
  goto_position: {
    name: 'goto_position',
    description: '分段路点移动前往指定坐标或地标（长距离自动按约 36 格切片行进），途经关闭的可开门可受控开启，遇无路支持受控脱坑。',
    params: {
      x: {
        type: 'number',
        description: '目标 X 坐标（亦可直接传 position 对象）',
      },
      y: {
        type: 'number',
        description: '目标 Y 坐标',
      },
      z: {
        type: 'number',
        description: '目标 Z 坐标',
      },
      position: {
        type: 'object',
        description: '可选目标坐标对象 { x, y, z }（优先于独立 x/y/z 字段）',
      },
      distance: {
        type: 'number',
        description: '到达判定水平/空间容差（格，0.5–8，默认 2；支持 tolerance 别名，优先尝试最高精度）',
      },
      timeoutMs: {
        type: 'number',
        default: 45000,
        description: '总行进超时预算（毫秒，1000–55000，默认 45000）',
      },
      allowOpenDoors: {
        type: 'boolean',
        default: true,
        description: '遇无路时是否允许受控开启前方挡路木门（常规寻路默认不经过围栏/栅栏门）',
      },
      allowFenceGates: {
        type: 'boolean',
        default: false,
        description: '是否允许穿过或开启围栏栅栏门（默认 false，仅在明确要进入围栏/牧场内时传 true）',
      },
      allowEscapePit: {
        type: 'boolean',
        default: true,
        description: '遇无路时是否允许调用受控脱坑',
      },
      allowDig: {
        type: 'boolean',
        default: false,
        description: '是否允许在寻路遇阻时受控挖开障碍方块（默认 false，常规寻路不顺手挖方块；仅确需破障开路时显式传 true）',
      },
      allowPlace: {
        type: 'boolean',
        description: '是否允许在遇断层/沟壑时使用廉价方块搭桥或垫脚通行（默认 false，常规寻路不随手垫方块；仅确需搭桥/垫脚通行时显式传 true，兼容 allowPillar）',
      },
      allowParkour: {
        type: 'boolean',
        default: true,
        description: '是否允许跨 1–2 格窄沟/断层助跑起跳',
      },
      maxDropDown: {
        type: 'number',
        description: '最大允许受控往下跳落的格数（1–8；健康 >=14 时默认 5，否则 3；遇高台无路时可设 5–7 安全下撤）',
      },
    },
  },
  drop_to_player: {
    name: 'drop_to_player',
    description: '核对背包库存并走到玩家身边，转向对方安全递出指定数量物品。',
    params: {
      itemName: {
        type: 'string',
        required: true,
        description: '要递交的物品名称（如 oak_log / iron_pickaxe / bread）',
      },
      count: {
        type: 'number',
        default: 1,
        description: '期望递出的数量（1–64，默认 1）',
      },
      targetName: {
        type: 'string',
        default: '',
        description: '目标玩家名；留空则自动选择最近可见玩家',
      },
      maxDistance: {
        type: 'number',
        default: 24,
        description: '搜寻目标玩家的最大距离（格，2–32，默认 24）',
      },
      reachDistance: {
        type: 'number',
        default: 2.5,
        description: '递物前需靠近玩家的水平/空间距离（格，1.5–4，默认 2.5）',
      },
      allowOpenDoors: {
        type: 'boolean',
        default: true,
        description: '走近玩家途中遇挡路关门时是否允许受控开门（常规寻路默认不经过围栏/栅栏门）',
      },
      allowFenceGates: {
        type: 'boolean',
        default: false,
        description: '递物走近时是否允许穿过或开启围栏栅栏门（默认 false，仅在明确要进入围栏/牧场内时传 true）',
      },
    },
  },
  sleep_in_bed: {
    name: 'sleep_in_bed',
    description: '寻找附近可用床铺并上床睡觉；主世界默认等待夜晚/雷暴与周边安全，非主世界交由游戏原生逻辑处理。',
    params: {
      maxDistance: {
        type: 'number',
        default: 16,
        description: '搜寻附近可用床铺的半径（格，2–32，默认 16）',
      },
      waitUntilMorning: {
        type: 'boolean',
        default: true,
        description: '躺下后是否持续守望到自然醒/天亮（默认 true）',
      },
      maxWaitMs: {
        type: 'number',
        default: 45000,
        description: '多人服等待他人一同入睡的最长守望时间（毫秒，2000–55000，默认 45000）',
      },
      safeHostileRadius: {
        type: 'number',
        default: 0,
        description: '可选：周边敌对生物警界半径（格，默认 0 不前置拦睡，传正数则避开近距敌怪）',
      },
      allowOpenDoors: {
        type: 'boolean',
        default: true,
        description: '寻床进屋途中遇关门时是否允许受控开门',
      },
      position: {
        type: 'object',
        description: '可选：指定目标床位坐标 { x, y, z }；留空则自动寻找附近最近可用床铺',
      },
    },
  },
  guard: {
    name: 'guard',
    description: '围绕玩家或守卫点警戒防卫：可自动装盾格挡并仅驱逐非苦力怕敌对怪物，低血量或遇苦力怕自动避让回撤。',
    params: {
      targetName: {
        type: 'string',
        default: '',
        description: '优先守护的玩家名称；留空则自动守护最近在线玩家或固定守卫点',
      },
      postPosition: {
        type: 'object',
        description: '可选：固定守卫坐标 { x, y, z }；留空则以在线玩家位置为守卫中心',
      },
      guardRadius: {
        type: 'number',
        default: 12,
        description: '主动警戒接战半径（格，4–24）',
      },
      minHp: {
        type: 'number',
        default: 6,
        description: '保命撤退血量下限（<= minHp 时停止追击并后撤举盾，4–16）',
      },
      pollIntervalMs: {
        type: 'number',
        default: 400,
        description: '警戒巡查间隔（毫秒）',
      },
    },
  },
  forage: {
    name: 'forage',
    description:
      '采收现有耕地成熟作物并自动补种、安全采摘甜浆果、拾取周边掉落物，并在缺粮且安全时受控狩猎野外食用动物并烧炼生肉（不破坏耕地、不伤害圈养家畜；如需开荒种地可用 use_item_on_block）。',
    params: {
      targetCount: {
        type: 'number',
        default: 0,
        description: '期望收获或烹制次数；0 表示持续觅食直到停下',
      },
      maxDistance: {
        type: 'number',
        default: 12,
        description: '搜寻成熟作物与掉落物的水平半径（格，3–20）',
      },
      huntMaxDistance: {
        type: 'number',
        default: 0,
        description: '可选：野外狩猎扫描半径上限（格，0 表示按可见范围，显式传入 4–64）',
      },
      replant: {
        type: 'boolean',
        default: true,
        description: '收割耕地作物后是否用背包种子/块茎自动补种',
      },
      pickUpDrops: {
        type: 'boolean',
        default: true,
        description: '是否顺手拾取周边地面掉落物',
      },
      allowHunting: {
        type: 'boolean',
        default: true,
        description: '缺粮且周围安全时是否允许受控狩猎野外动物并生火烧炼生肉',
      },
      pollIntervalMs: {
        type: 'number',
        default: 600,
        description: '无待收目标时的轮询间隔（毫秒）',
      },
    },
  },
  scout: {
    name: 'scout',
    description: '在安全半径内多方位侦察周边地形、遮蔽庇护、光源、作物、设施与敌对威胁；支持连续巡查或有限轮次回报。',
    params: {
      around: {
        type: 'object',
        description: '可选：侦察中心坐标 { x, y, z }；留空则以主玩家或当前位置为中心',
      },
      radius: {
        type: 'number',
        default: 14,
        description: '单轮侦察扇区外探半径（格，5–28）',
      },
      waypointsPerCycle: {
        type: 'number',
        default: 4,
        description: '每轮踩点方位数（2–8）',
      },
      maxCycles: {
        type: 'number',
        default: 0,
        description: '侦察轮数；0 表示持续巡查模式，>0 表示完成指定轮数后返回简报',
      },
      pollIntervalMs: {
        type: 'number',
        default: 600,
        description: '扇区之间停顿采样间隔（毫秒）',
      },
      direction: {
        type: 'string',
        description:
          '可选：定向远征方向（north/south/east/west/northeast/northwest/southeast/southwest 或 北/南/东/西/东北/东南/西北/西南）；传入后沿该方向单调推进不再绕圈',
      },
      seek: {
        type: 'string',
        description:
          "可选：搜索目标类型（'land'/'dry_land'/'trees'/'bamboo'/'竹子'/'sugar_cane'/'甘蔗'/'stone'/'structure'/'village'，或任意方块英文名如 'pumpkin'），命中即停下回报 targetFound",
      },
      stepBlocks: {
        type: 'number',
        default: 28,
        description: '定向远征单步推进距离（格，16–40，默认 28）',
      },
    },
  },
  place_torches: {
    name: 'place_torches',
    description: '使用背包现有火把在自身或指定位置周围昏暗地面/墙面插火把照明（自动跳过亮处并登记自放方块）。',
    params: {
      count: {
        type: 'number',
        default: 4,
        description: '期望插放火把数量（1–16，默认 4）',
      },
      radius: {
        type: 'number',
        default: 12,
        description: '寻找照明落点的水平半径（格，3–24，默认 12）',
      },
      spacing: {
        type: 'number',
        default: 6,
        description: '相邻火把最小水平间距（格，3–12，默认 6）',
      },
      lightThreshold: {
        type: 'number',
        default: 7,
        description: '亮度 <= lightThreshold 时判定为需要补火把（0–14，默认 7）',
      },
      torchType: {
        type: 'string',
        default: 'torch',
        description: '优先使用的火把物品名（torch 或 soul_torch）',
      },
      position: {
        type: 'object',
        description: '可选：照明中心坐标 { x, y, z }；留空则以当前站位为中心',
      },
      positions: {
        type: 'array',
        description: '可选：显式指定要插火把的坐标列表 [{ x, y, z }, ...]，最多 16 个',
      },
    },
  },
  store_or_fetch_chest: {
    name: 'store_or_fetch_chest',
    description: '查看、存入、取出或整理附近/指定箱子、木桶、潜影盒与末影箱中的物品（store 自动优先存入已有同类或告示牌匹配的箱子并保留随身必需装备与食物；sort 单箱合并排序；organize 扫描附近多箱多趟跨箱归类、合并零散堆叠并逐箱排整齐，绝不动随身背包原有物品）。',
    params: {
      mode: {
        type: 'string',
        default: 'store',
        description: '操作模式：inspect（查看）/ store（存入，未指定坐标时自动优先存入已有同类或告示牌匹配的箱子）/ fetch（取出）/ sort（单箱合并堆叠并按类别排整齐）/ organize（盘点附近多个箱子，按告示牌、主导类别或同物归集多趟跨箱整理并逐箱排整齐，仅借用空背包中转、绝不存走随身装备与原背包物品）',
      },
      itemName: {
        type: 'string',
        description: '单个物品 ID（如 cobblestone / iron_ingot）；store 模式留空时批量存放多余物资并保留随身必需装备与食物',
      },
      count: {
        type: 'number',
        description: '存取数量（正整数；缺省时转移全部匹配数量）',
      },
      items: {
        type: 'array',
        description: '可选：批量物品列表 [{ itemName, count? }]，优先于 itemName/count',
      },
      position: {
        type: 'object',
        description: '可选：指定箱子/木桶坐标 { x, y, z }；留空则自动查找附近可用容器',
      },
      searchRadius: {
        type: 'number',
        default: 16,
        description: '未指定坐标时查找附近容器的半径（格，4–32，默认 16）',
      },
      keepEssentialGear: {
        type: 'boolean',
        default: true,
        description: '批量 store 时是否保留工具、武器、护甲、盾牌、弓箭、少量火把与随身食物（默认 true）',
      },
      containerKind: {
        type: 'string',
        default: 'any',
        description: '可选：限定容器类型 any | chest | ender_chest | shulker_box（默认 any；organize 模式不触碰个人末影箱）',
      },
    },
  },
  use_anvil: {
    name: 'use_anvil',
    description: '走到附近或指定铁砧处给命名牌/装备改名刻字（mode:"rename"，默认只改 1 张命名牌不浪费），或修复/合并附魔装备（mode:"combine"）。',
    params: {
      mode: {
        type: 'string',
        default: 'rename',
        description: '操作模式：rename（改名/给命名牌刻字，默认）/ combine（合并修理或打附魔书；兼容 repair/enchant/merge 别名）',
      },
      itemName: {
        type: 'string',
        required: true,
        description: '左格物品 ID 或中文名（如 name_tag / 命名牌 / iron_pickaxe / 铁镐）',
      },
      newName: {
        type: 'string',
        default: '',
        description: '目标自定义名称（rename 模式必填，最多 50 字符；combine 模式可选顺带改名）',
      },
      secondItem: {
        type: 'string',
        default: '',
        description: '右格材料或副物品 ID/中文名（combine 模式必填，如 iron_ingot / 铁锭 / enchanted_book）',
      },
      count: {
        type: 'number',
        default: 1,
        description: 'rename 模式下一次改名的堆叠数量（默认 1，避免一次改掉整组命名牌）',
      },
      position: {
        type: 'object',
        description: '可选：指定铁砧坐标 { x, y, z }；留空自动查找附近铁砧',
      },
      searchRadius: {
        type: 'number',
        default: 24,
        description: '未指定坐标时搜寻铁砧的最大距离（格，4–48，默认 24）',
      },
    },
  },
  smelt_item: {
    name: 'smelt_item',
    description: '使用附近或指定熔炉/高炉/烟熏炉查看、装料点火或回收成品（默认装好原料与燃料后立即返回，让熔炉后台自动烧炼，过会儿用 mode:"take_output" 一次取回；仅在显式传 maxWaitMs > 0 时才原地等待）。',
    params: {
      mode: {
        type: 'string',
        default: 'smelt',
        description: '操作模式：smelt（装料烧炼并收取成品）/ inspect（查看槽位与进度）/ take_output（仅收集现有成品）/ take_fuel（仅取回燃料槽剩余燃料，不影响原料与成品）/ take_all（清空并取回炉内成品、原料与燃料）',
      },
      inputItem: {
        type: 'string',
        description: '待烧炼原料 ID（如 raw_iron / cobblestone / beef），也支持直接填期望成品（如 iron_ingot）',
      },
      itemName: {
        type: 'string',
        description: 'inputItem 别名（如 raw_iron / iron_ingot）',
      },
      count: {
        type: 'number',
        default: 1,
        description: '期望烧炼件数（1–64，默认 1）',
      },
      fuelItem: {
        type: 'string',
        description: '可选：指定安全燃料（coal / charcoal / oak_planks 等）；缺省自动选择安全燃料',
      },
      fuelCount: {
        type: 'number',
        description: '可选：指定放入燃料数量（正整数）',
      },
      position: {
        type: 'object',
        description: '可选：指定熔炉坐标 { x, y, z }；留空则自动寻找附近可用熔炉',
      },
      searchRadius: {
        type: 'number',
        default: 16,
        description: '自动搜索熔炉半径（格，4–32）',
      },
      maxWaitMs: {
        type: 'number',
        default: 0,
        description: '装料后最长等待烧炼成品时间（毫秒，0–120000；默认 0 表示装好点火即返回，不用干等；需要原地等烤完时再显式传入正数）',
      },
      pollSliceMs: {
        type: 'number',
        default: 2500,
        description: '显式等待成品时的轮询检查间隔（毫秒，150–5000，默认 2500）',
      },
    },
  },
  eat_food: {
    name: 'eat_food',
    description: '主动进食补充饱食度或回血：未指定 itemName 时优先熟食/果蔬（food<=6 自动用生肉/生鱼垫肚子，food<=2 可吃腐肉救急）；传 itemName 可直接吃任意食物（含生肉、生鱼、腐肉等）。',
    params: {
      itemName: {
        type: 'string',
        default: '',
        description: '可选：指定要吃的食物英文物品名（如 cooked_beef / mutton / rotten_flesh）；留空按熟食→极饿生肉/应急食物顺序自动选择',
      },
    },
  },
  build_temp_shelter: {
    name: 'build_temp_shelter',
    description:
      '黄昏/夜晚临时庇护所备援：优先进已有掩体或床，其次合床入睡，纯野外挖山洞（2x2x3/1x2x2）或搭封闭火把小屋。',
    params: {
      searchRadius: { type: 'number', default: 14, description: '搜索掩体/建址半径（格，4–24）' },
      trySleep: { type: 'boolean', default: true, description: '夜晚或雷暴有床时是否入睡' },
      placeTorches: { type: 'boolean', default: true, description: '搭好庇护所后是否插火把' },
      preferBurrow: { type: 'boolean', default: true, description: '纯野外是否优先山体挖洞' },
      allowExistingCover: { type: 'boolean', default: true, description: '是否优先进已有掩体或床；设 false/forceBuild=true 则强制新建' },
      forceBuild: { type: 'boolean', default: false, description: '设 true 时直接新建山洞或小屋' },
    },
  },
  place_blocks: {
    name: 'place_blocks',
    description: '零星方块放置与局部修补工具：仅限单格/零星修补（单次 ≤8 块建筑方块）、放告示牌/床/箱/炉/台等功能方块、种花种苗、插火把/灯笼，或应急短距 pillar/stairs/bridge/line（≤8 格；临时登高若背包有脚手架或竹子+线，强烈优先用 itemName:"scaffolding"，不受 8 块上限且底拆整柱回收）。严禁用于手拼建筑——所有新建或改建建筑/构筑物（无论大小：房、亭、猫窝、哨屋、桥、围栏圈、步道、船等）必须统一先调用 mc_blueprint(op="design"|"revise") 规划蓝图再用 build_blueprint 施工。',
    params: {
      blocks: { type: 'array', description: '方块列表 [{x,y,z,itemName?,half?,facing?,axis?,face?,supportSide?}] 或 {dx,dy,dz}；支持单格精确放置上半块/下半块(half:"top"|"bottom")、朝向与依附面；兼容 blocks="dirt"+positions' },
      positions: { type: 'array', description: '坐标列表（blocks 别名）' },
      pattern: { type: 'string', default: '', description: '仅限应急短距原语: pillar/stairs/bridge/line（总数 ≤8 格；临时垂直登高有脚手架或竹子+线时优先传 itemName:"scaffolding"，免受 8 块上限）；wall/floor/roof 及一切建筑/围栏/步道请改用 mc_blueprint + build_blueprint' },
      origin: { type: 'object', description: '起点 {x,y,z}（留空默认以脚下为中心）' },
      size: { type: 'object', description: '尺寸 {x,y,z}；兼容 dx/dy/dz/width/height/depth' },
      itemName: { type: 'string', default: '', description: '方块 ID' },
      material: { type: 'string', default: '', description: '方块 ID（itemName 别名）' },
      half: { type: 'string', default: '', description: '可选：精确半格位置 top|bottom（上半砖/下半砖、倒/正楼梯、上/下活板门、挂/立灯笼），也可写在 blocks 每项里' },
      facing: { type: 'string', default: '', description: '可选：方块朝向 north|south|east|west|up|down（楼梯/活板门/漏斗/木桶/熔炉/床等；注意楼梯 *_stairs 的 facing 指向高边/上坡/椅背方向，作座椅想面朝某方向时需传其相反方向，如面朝东坐传 facing:"west"），也可写在 blocks 每项里' },
      axis: { type: 'string', default: '', description: '可选：原木/柱子/锁链轴向 x|y|z，也可写在 blocks 每项里' },
      face: { type: 'string', default: '', description: '可选：拉杆/按钮/告示牌附着面 floor|wall|ceiling（告示牌紧邻箱子/木桶/熔炉时默认自动潜行贴壁，传 face:"floor" 才插地立牌），也可写在 blocks 每项里' },
      supportSide: { type: 'string', default: '', description: '可选：显式指定依附相邻方向方块 below|above|north|south|east|west（缺省自动优先整块实心方块并避开同材质半砖合并），也可写在 blocks 每项里' },
      direction: { type: 'string', default: '', description: 'wall/stairs/bridge 方向: north|south|east|west' },
      length: { type: 'number', description: 'wall/stairs/bridge/line 长度' },
      width: { type: 'number', description: 'stairs/bridge/floor/wall 宽度' },
      height: { type: 'number', description: 'wall/pillar 高度' },
      ascending: { type: 'boolean', default: true, description: 'stairs 向上搭阶(false 向下)' },
      railings: { type: 'boolean', default: false, description: 'bridge 宽>=3 时加两侧护边' },
      doorway: { type: 'boolean', default: false, description: 'wall 中央留 1x2 门洞' },
      window: { type: 'boolean', default: false, description: 'wall 中央留 1x1 窗洞' },
      allowPartial: { type: 'boolean', default: true, description: '缺料或部分受阻时继续完成可放部分(default true，传 false 时若开启 checkMaterials 先拦截)' },
      checkMaterials: { type: 'boolean', default: false, description: '是否前置整批校验材料齐备(默认 false)' },
      skipExisting: { type: 'boolean', default: true, description: '目标格已有同种方块幂等跳过(默认 true；不同方块则传 skipAnySolid:true 才会跳过)' },
      skipAnySolid: { type: 'boolean', default: false, description: '目标格已被任意其它实心方块占用时是否也跳过而非报错(默认 false)' },
      maxDistance: { type: 'number', default: 4.2, description: '手部距离上限(2.5-4.8)' },
      signText: { type: 'string', default: '', description: '可选：放置告示牌后顺手写到正面的文字（最多 4 行、每行最多 45 字符，多行用 \\n 分隔）' },
      backText: { type: 'string', default: '', description: '可选：放置告示牌后顺手写到背面的文字（最多 4 行、每行最多 45 字符）' },
      keepExactFacing: { type: 'boolean', default: false, description: '可选：放床时设为 true 可禁用贴墙自动校正床头朝向，严格按原坐标与 facing 放置' },
    },
  },
  dig_blocks: {
    name: 'dig_blocks',
    description:
      '精准挖掘指定坐标/小区域/方向矿道（"stairs_down" 45°斜下、"stairs_up"/"stairs" 45°斜上、"tunnel" 水平1×2矿道，须传 direction；"straight_down"/"straight_up" 垂直直挖为高危操作，须顶层传 ignoreDanger:true 放行）或近距可见目标方块，自动跳过空气格，可选拾掉落。',
    params: {
      positions: {
        type: 'array',
        description: '显式坐标列表 [{ x, y, z }, ...]，最多 48 块',
      },
      pattern: {
        type: 'string',
        description:
          '特殊挖掘模式："stairs_down"（45°斜下矿道，清3格净空）、"stairs_up"/"stairs"（45°斜上台阶）、"tunnel"（水平1×2平推矿道）、"straight_down"（1×1脚底直挖，高危需 ignoreDanger:true）、"straight_up"（1×1头顶直挖，高危需 ignoreDanger:true）',
      },
      direction: {
        type: 'string',
        description: 'pattern="stairs_down" / "stairs_up" / "stairs" / "tunnel" 时的必填掘进方向（north/south/east/west/ne/nw/se/sw 等；straight_down/straight_up 无需）',
      },
      steps: {
        type: 'number',
        description: '掘进级数/深度：stairs_down / tunnel / straight_down 为 1–16（默认 6）；stairs_up 1–10 / straight_up 1–12（默认 4）',
      },
      placeTorches: {
        type: 'boolean',
        default: true,
        description: 'pattern="stairs_down" 或 "tunnel" 时是否每隔 6 格顺手插火把照明（背包无火把时静默跳过）',
      },
      pillarUp: {
        type: 'boolean',
        default: true,
        description: 'pattern="straight_up" 时是否每挖一格顺手垫脚手架上升（无垫脚材料时仍可继续挖触及范围内的头顶格）',
      },
      from: {
        type: 'object',
        description: '与 to 配合指定小长方体清理范围起点 { x, y, z }',
      },
      to: {
        type: 'object',
        description: '与 from 配合指定小长方体清理范围终点 { x, y, z }',
      },
      blockName: {
        type: 'string',
        default: '',
        description: '目标方块名（如 oak_log / stone / dirt，兼容 tree / log / cobble 等常用词）',
      },
      count: {
        type: 'number',
        default: 4,
        description: '按 blockName 检索时的期望挖掘数量（1–32，默认 4）',
      },
      maxDistance: {
        type: 'number',
        default: 24,
        description: '按 blockName 检索时的最大水平距离（格，2–40，默认 24）',
      },
      collectDrops: {
        type: 'boolean',
        default: true,
        description: '挖掘完成后是否顺手拾取附近地面掉落物',
      },
      followVein: {
        type: 'boolean',
        default: true,
        description: '显式挖到矿石后是否自动顺着 26 邻域暴露同种矿脉连挖（默认 true）',
      },
      maxVeinBlocks: {
        type: 'number',
        default: 16,
        description: '单次矿脉连挖最大扩展格数（1–32，默认 16）',
      },
      stopOnOre: {
        type: 'boolean',
        default: true,
        description: 'stairs_down / tunnel / straight_down / straight_up 掘进途中发现新暴露矿脉时是否立即停步并汇报（默认 true）',
      },
      stopOnCopper: {
        type: 'boolean',
        default: false,
        description: '掘进遇矿停步（stopOnOre）时是否也将铜矿作为停步目标（默认 false，默认仅在暴露铁/煤/金/钻/红石/青金石/绿宝石等矿脉时停步）',
      },
    },
  },
  interact_block: {
    name: 'interact_block',
    description: '开关指定位置的木门/铜门/栅栏门/活板门/按钮/拉杆，交互敲钟/音符盒/唱片机退唱片/堆肥桶/讲台/炼药锅，或向告示牌（*_sign/*_hanging_sign）写入正面/背面文字；未指定坐标则自动查找 8 格内最近的门。',
    params: {
      position: {
        type: 'object',
        description: '目标方块坐标 { x, y, z }',
      },
      x: {
        type: 'number',
        description: '目标 X 坐标（可选替代 position）',
      },
      y: {
        type: 'number',
        description: '目标 Y 坐标（可选替代 position）',
      },
      z: {
        type: 'number',
        description: '目标 Z 坐标（可选替代 position）',
      },
      desiredState: {
        type: 'string',
        description: '期望门状态：open | closed | toggle（默认 toggle；兼容 state/action 别名及 close）',
      },
      text: {
        type: 'string',
        description: '可选：写入告示牌的文字（最多 4 行、每行最多 45 字符，多行用 \\n 分隔；兼容 signText 别名）',
      },
      backText: {
        type: 'string',
        description: '可选：写入告示牌背面的文字（最多 4 行、每行最多 45 字符）',
      },
      back: {
        type: 'boolean',
        default: false,
        description: '可选：传入 text/signText 时是否写到告示牌背面（默认 false 写正面）',
      },
    },
  },
  use_item_on_block: {
    name: 'use_item_on_block',
    description: '持指定物品或工具右键作用于目标方块（播种、骨粉、打火石、取水/倾倒、拴绳拴栅栏、唱片机插唱片、堆肥桶、炼药锅、或自动路由放置展示框/画/盔甲架/小船，最多 24 格）。整片建田也可配合 mc_blueprint 规划施工。',
    params: {
      itemName: {
        type: 'string',
        default: '',
        description: '要使用的物品 ID（如 wooden_hoe / wheat_seeds / bone_meal / water_bucket / flint_and_steel / lead / music_disc_cat / item_frame）',
      },
      position: {
        type: 'object',
        description: '单个目标方块坐标 { x, y, z }',
      },
      positions: {
        type: 'array',
        description: '批量目标方块坐标列表 [{ x, y, z }, ...]，最多 24 个',
      },
      face: {
        type: 'string',
        default: 'top',
        description: '交互朝向面：top | bottom | north | south | east | west（默认 top）',
      },
    },
  },
  hunt_animal: {
    name: 'hunt_animal',
    description: '单意图受控追猎附近安全的野外可食动物并可选顺手拾取掉落物（自动跳过深水不可触及的鱼，不自动造熔炉或盲巡）。',
    params: {
      species: {
        type: 'string',
        default: '',
        description: '可选：限定目标物种（如 pig / cow / sheep / chicken / rabbit），留空自动选择最近合规野生动物',
      },
      speciesList: {
        type: 'array',
        description: '可选：允许物种数组',
      },
      maxKills: {
        type: 'number',
        default: 1,
        description: '本次最多猎杀数量（1–64，默认 1）',
      },
      maxDistance: {
        type: 'number',
        default: 40,
        description: '扫描与追猎半径（格，4–64，默认 40）',
      },
      collectDrops: {
        type: 'boolean',
        default: true,
        description: '击杀后是否顺手拾取地面掉落肉类与战利品',
      },
      minHp: {
        type: 'number',
        description: '可选：允许开猎或继续追猎的最低生命值阈值（0–20）',
      },
      creeperSafeDistance: {
        type: 'number',
        description: '可选：与苦力怕保持的安全避让距离（0–24，0 表示忽略避让）',
      },
      hostileSafeDistance: {
        type: 'number',
        description: '可选：与其他敌对生物保持的避让距离（0–24，0 表示忽略避让）',
      },
    },
  },
  fight_hostile: {
    name: 'fight_hostile',
    description: '主动迎击附近敌对生物（支持动态接敌战术演化；默认基线为换武器直接迎战或空手拉距）。',
    params: {
      targetName: {
        type: 'string',
        default: '',
        description: '可选：限定目标敌对生物名称（如 zombie / skeleton / spider / creeper）',
      },
      maxDistance: {
        type: 'number',
        default: 24,
        description: '索敌与追击最大半径（格，4–32，默认 24）',
      },
      minHp: {
        type: 'number',
        default: 0,
        description: '可选：低于等于该血量则自动撤退（默认 0 表示不限制）',
      },
      collectDrops: {
        type: 'boolean',
        default: true,
        description: '击杀后是否顺手拾取地面战利品',
      },
      mode: {
        type: 'string',
        default: '',
        description: '可选：传入 flee 时执行脱离拉距基线',
      },
      tacticId: {
        type: 'string',
        default: '',
        description: '可选：显式指定本次迎敌要用的自定义战术 ID',
      },
    },
  },
  harvest_crops: {
    name: 'harvest_crops',
    description: '单意图采收附近成熟耕地作物与甜浆果丛（可选自动补种并顺手拾取掉落物）；如需开垦新耕地或播种可用 use_item_on_block。',
    params: {
      maxDistance: {
        type: 'number',
        default: 12,
        description: '搜索成熟作物的水平半径（格，3–24，默认 12）',
      },
      maxCount: {
        type: 'number',
        default: 16,
        description: '单次最多采收植株数（1–32，默认 16）',
      },
      replant: {
        type: 'boolean',
        default: true,
        description: '收割耕地作物后是否用背包同种种子自动补种',
      },
      collectDrops: {
        type: 'boolean',
        default: true,
        description: '采收完成后是否顺手拾取周边地面掉落物',
      },
    },
  },
  move_direction: {
    name: 'move_direction',
    description: '按指定罗盘方位朝直线方向移动定长步数（支持分段推进与优先找干燥地面），纯粹移动不混采集与建造。',
    params: {
      direction: {
        type: 'string',
        default: 'forward',
        description: '行进方向：north/south/east/west/northeast/northwest/southeast/southwest 或中文方位，forward 为当前朝向，down/下 为顺梯子/安全下高台，up/上 为沿身旁梯子/脚手架向上攀爬',
      },
      steps: {
        type: 'number',
        description: '期望前进格数（1–64，默认 24；兼容 blocks/distance 或 duration 秒数别名）',
      },
      preferDryLand: {
        type: 'boolean',
        default: true,
        description: '是否尽量向干燥可站立地面落点推进',
      },
      maxDropDown: {
        type: 'number',
        description: '可选：最大允许受控往下跳落格数（1–8）',
      },
      allowParkour: {
        type: 'boolean',
        default: true,
        description: '可选：是否允许跨 1–2 格窄沟起跳',
      },
      allowDig: {
        type: 'boolean',
        default: false,
        description: '可选：是否允许在遇阻时挖开障碍方块（默认 false，常规移动不顺手挖方块；仅确需破障开路时显式传 true）',
      },
      allowPlace: {
        type: 'boolean',
        default: false,
        description: '可选：是否允许在遇断层/沟壑时使用廉价方块搭桥或垫脚通行（默认 false，常规移动不随手垫方块；仅确需搭桥/垫脚通行时显式传 true）',
      },
    },
  },
  run_sequence: {
    name: 'run_sequence',
    description: '在单次 Worker 中连续顺序执行 1–8 个原子动作（避免连招之间原地停顿思考）；任一步失败默认立即停步并精确回报已完成步数与卡点原因。',
    params: {
      steps: {
        type: 'array',
        description: '有序步骤列表 [{ action, params }, ...]（兼容 name / behavior / type），支持 goto / move_direction / dig_blocks / place_blocks / place_utility / interact_block / use_item_on_block / collect_drops / craft / smelt / equip / eat / hunt_animal / harvest_crops / sleep_in_bed / look_around / wait',
      },
      stopOnFailure: {
        type: 'boolean',
        default: true,
        description: '某一步失败时是否立即中止序列（默认 true）',
      },
    },
  },
  build_blueprint: {
    name: 'build_blueprint',
    description: '按持久化蓝图 ID 执行实景 Diff 建造/续建/受损修补：支持房屋与农田基建（自动跳过完好格、清理杂草与阻挡物、按地基→地板/水源→补土开垦耕地→墙/围栏→外到内屋顶→家具火把→门/栅栏门施工，不碰已种作物），高处施工优先使用并自动合成竹脚手架(scaffolding)，并在多轮回填后重新体检完整率。',
    params: {
      id: {
        type: 'string',
        required: true,
        description: '蓝图 ID（通过 mc_blueprint design/list 规划或查询）',
      },
      maxPasses: {
        type: 'number',
        default: 3,
        description: '缺格多轮回填最大轮数（1–5，默认 3）',
      },
      autoCraftDoor: {
        type: 'boolean',
        default: true,
        description: '缺木门且背包有足够木板时是否自动合成木门（默认 true）',
      },
      autoCraftScaffolding: {
        type: 'boolean',
        default: true,
        description: '高处施工时若背包有竹子(>=6)与线(>=1)且竹脚手架不足，是否自动在工作台优先合成竹脚手架(scaffolding)（默认 true）',
      },
      allowSubstituteMaterials: {
        type: 'boolean',
        default: false,
        description: '主材不足时是否允许同系同类建材替代（默认 false，严格按蓝图精准用料；仅显式传 true 时允许同色系/同石系替代）',
      },
      allowAnyWoodTone: {
        type: 'boolean',
        default: false,
        description: '是否允许跨木料色系自由混拼替代（默认 false）',
      },
      allowPartial: {
        type: 'boolean',
        default: true,
        description: '材料不足以一次完工时是否先尽量建造并保存进度（默认 true）',
      },
      clearObstacles: {
        type: 'boolean',
        default: true,
        description: '施工前是否自动清理占住门洞或设计格的非保护杂物（默认 true）',
      },
      cleanScaffolds: {
        type: 'string',
        default: 'on_complete',
        description: '脚手架清理策略：on_complete（默认，蓝图全部完工 intact 时自动拆净；未完工时保留供你续建并回报坐标清单，由你决定拆不拆）| always（无论是否完工都拆净）| never（保留全部脚手架）',
      },
      cleanScaffoldsOnly: {
        type: 'boolean',
        default: false,
        description: '默认 false；设为 true 时仅安全下楼并拆净该蓝图周边的自搭脚手架，不执行建造',
      },
    },
  },
  ride_vehicle: {
    name: 'ride_vehicle',
    description: '操作小船/木筏/矿车及马/驴/骡/骆驼/猪/炽足兽等坐骑：支持放船入水并登船、直接登上附近空船或坐骑、主驾位划船/骑乘前进与跳跃以及安全下船/下马。',
    params: {
      mode: {
        type: 'string',
        default: 'auto',
        description: '操作模式：auto（有载具优先上，无船且包里有船则放船并登船）/ board（登上附近载具）/ place_and_board（放船并坐上去）/ place（仅放船）/ row（划船或骑乘前进）/ ride（骑乘陆地坐骑前进、疾跑与跳跃）/ dismount（下船/下马）',
      },
      itemName: {
        type: 'string',
        default: '',
        description: '可选：放船时指定背包内的小船物品名（如 birch_boat / oak_boat）；留空自动选背包里的小船',
      },
      preferPlayerName: {
        type: 'string',
        default: '',
        description: '可选：优先乘坐该玩家所在双人船的空位（如主人玩家名）；留空时也会自动优先就近同乘有空位的双人船',
      },
      targetName: {
        type: 'string',
        default: '',
        description: '可选：划船模式（row）下要追随的玩家或实体名',
      },
      direction: {
        type: 'string',
        default: '',
        description: '可选：划船模式（row）下的航行方向（north/south/east/west/northeast/northwest/southeast/southwest 或 北/南/东/西/东北/东南/西北/西南）',
      },
      position: {
        type: 'object',
        description: '可选：指定放船水面坐标、目标载具附近坐标或划船目的地坐标 { x, y, z }',
      },
      distance: {
        type: 'number',
        default: 3,
        description: '划船模式（row）的到达判定距离（格，1–12，默认 3）',
      },
      durationMs: {
        type: 'number',
        default: 12000,
        description: '划船模式（row）的最长持续时间（毫秒，500–30000，默认 12000）',
      },
      autoDismountAtShore: {
        type: 'boolean',
        default: false,
        description: '划船模式（row）靠岸或遇陆地阻挡时是否自动下船（默认 false）',
      },
      maxDistance: {
        type: 'number',
        default: 16,
        description: '搜索附近小船或水面的最大距离（格，3–32，默认 16）',
      },
      jump: {
        type: 'boolean',
        default: false,
        description: '陆地坐骑模式（ride）下是否主动起跳一次（默认 false）',
      },
      sprint: {
        type: 'boolean',
        default: false,
        description: '陆地坐骑模式（ride）下是否疾跑（默认 false）',
      },
    },
  },
  fish: {
    name: 'fish',
    description: '在河边/湖边岸上使用钓鱼竿抛竿钓鱼（支持按条数或时长持续垂钓，自动找岸边安全干地与开阔水面，缺鱼竿且背包有线与木棍时可自动合成）。',
    params: {
      count: {
        type: 'number',
        default: 3,
        description: '目标垂钓收获次数（1–32，默认 3）',
      },
      maxDurationSec: {
        type: 'number',
        default: 180,
        description: '最长垂钓时长（秒，15–600，默认 180）',
      },
      position: {
        type: 'object',
        description: '可选：指定目标水面或岸边坐标 { x, y, z }；留空自动搜索附近开阔水面',
      },
      searchRadius: {
        type: 'number',
        default: 24,
        description: '自动搜索附近河湖水面的半径（格，6–32，默认 24）',
      },
      autoCraftRod: {
        type: 'boolean',
        default: true,
        description: '缺少钓鱼竿且背包有线(>=2)与木棍/木板时是否自动合成（默认 true）',
      },
      stayInPlace: {
        type: 'boolean',
        default: false,
        description: '是否强制留在当前站位抛竿（默认 false；即使为 false，只要当前站位如钓台/高岸已在河湖合理抛竿范围内也会原地直接抛竿，仅当距离过远或抛竿受阻落岸时才自动下岸）',
      },
    },
  },
  snuggle_player: {
    name: 'snuggle_player',
    description: '低头贴到玩家身边蹭蹭贴贴（想黏着对方或撒娇贴贴时可自主使用；遇危急或急停立即抬头让位）。',
    params: {
      targetName: {
        type: 'string',
        required: false,
        default: '',
        description: '想贴贴的玩家名称；留空则自动寻找视野内最近玩家（优先主人）',
      },
      durationMs: {
        type: 'number',
        default: 3500,
        description: '低头贴在身边的时长（毫秒，800–8000，默认 3500）',
      },
      maxDistance: {
        type: 'number',
        default: 24,
        description: '寻人走近贴贴的最大距离（格，4–32，默认 24）',
      },
    },
  },
  interact_entity: {
    name: 'interact_entity',
    description: '走近并用指定物品或空手右键交互生物或展示实体（驯狼/驯猫、切宠物坐立、喂动物繁殖、剪毛、挤奶、刷犰狳、穿狼铠、马鞍/马铠/驴箱、物品展示框放图与旋转、盔甲架穿戴、拴绳、已刻字命名牌命名；村民交易请用 trade_villager）。禁止对真人玩家使用。',
    params: {
      species: {
        type: 'string',
        default: '',
        description: '目标生物或展示实体名/中文别名（如 wolf/狼、cat/猫、horse/马、donkey/驴、item_frame/展示框、glow_item_frame/荧光展示框、armor_stand/盔甲架）',
      },
      handle: {
        type: 'string',
        default: '',
        description: '指定实体句柄 ID（可选；省略时自动就近选择匹配物种的非玩家实体）',
      },
      itemName: {
        type: 'string',
        default: '',
        description: '手中使用的物品 ID 或中文别名（如 bone/骨头、wheat/小麦、cod/生鳕鱼、shears/剪刀、bucket/桶、saddle/鞍、iron_horse_armor/铁马铠、chest/箱子、filled_map/地图、name_tag/命名牌）',
      },
      bareHand: {
        type: 'boolean',
        default: false,
        description: '是否强制空手交互（如让已驯服的狼/猫坐下或站起；默认 false）',
      },
      count: {
        type: 'number',
        default: 0,
        description: '对同一目标最多交互次数（0 表示自动：驯狼/驯猫默认连续喂到驯服上限 10 次，其余默认 1 次）',
      },
      untilTamed: {
        type: 'boolean',
        description: '是否持续交互直到目标变为已驯服（驯狼喂骨头、驯猫喂生鱼时未显式指定 count 则默认 true）',
      },
      maxTargets: {
        type: 'number',
        default: 1,
        description: '批量交互不同目标的数量上限（1–8，默认 1；喂两只牛/羊繁殖可传 2）',
      },
      maxDistance: {
        type: 'number',
        default: 16,
        description: '搜索目标生物的最大半径（格，2–32，默认 16）',
      },
    },
  },
  use_item: {
    name: 'use_item',
    description: '在空气中右键使用、饮用、投掷或长按手持物品（打开空地图获得已探索地图、喝药水/牛奶/蜂蜜瓶、扔雪球/鸡蛋/末影珍珠/风弹/喷溅药水、放烟花、吹山羊角、用望远镜），以及 mode: "glide" 展开鞘翅滑翔并用烟花推进。',
    params: {
      itemName: {
        type: 'string',
        default: '',
        description: '物品 ID 或中文别名（如 map/空地图、milk_bucket/牛奶、potion/药水、honey_bottle/蜂蜜瓶、ender_pearl/末影珍珠、snowball/雪球、egg/鸡蛋、wind_charge/风弹、firework_rocket/烟花、goat_horn/山羊角、spyglass/望远镜、elytra/鞘翅）',
      },
      mode: {
        type: 'string',
        default: 'use',
        description: '操作模式：use（默认使用/自动判定饮用或长按）/ drink（饮用）/ throw（投掷）/ glide（鞘翅滑翔）',
      },
      offHand: {
        type: 'boolean',
        default: false,
        description: '是否使用副手物品（默认 false）',
      },
      holdMs: {
        type: 'number',
        default: 0,
        description: '可选：长按持续时间（毫秒，0 表示按物品自动决定）',
      },
      lookAt: {
        type: 'object',
        description: '可选：使用前朝向的目标坐标 { x, y, z }',
      },
      direction: {
        type: 'string',
        default: '',
        description: '可选：滑翔或投掷朝向（north/south/east/west 或 北/南/东/西）',
      },
      useFirework: {
        type: 'boolean',
        default: true,
        description: '滑翔模式（glide）下是否使用烟花火箭推进（默认 true）',
      },
      fireworkCount: {
        type: 'number',
        default: 1,
        description: '滑翔模式（glide）下最多发射烟花数（0–3，默认 1）',
      },
      durationMs: {
        type: 'number',
        default: 5000,
        description: '滑翔模式（glide）持续时间（毫秒，500–20000，默认 5000）',
      },
      count: {
        type: 'number',
        default: 1,
        description: '连续使用次数（1–16，默认 1；滑翔模式忽略）',
      },
    },
  },
  decorate_wall: {
    name: 'decorate_wall',
    description: '挂墙装饰与展示：安全放置物品展示框/荧光物品展示框/画/盔甲架，向展示框挂入或旋转地图与物品，给盔甲架穿戴装备，以及向唱片机插入或弹出音乐唱片。',
    params: {
      mode: {
        type: 'string',
        default: 'place',
        description: '操作模式：place（放置展示框/画/盔甲架，传 displayItem 时顺带挂上/穿戴）/ hang_item（向附近展示框挂物品）/ rotate（旋转展示框内物品）/ armor_stand（给盔甲架穿戴装备）/ jukebox（向唱片机插拔唱片）',
      },
      itemName: {
        type: 'string',
        default: '',
        description: '放置或使用的物品 ID 或中文别名（如 item_frame/展示框、glow_item_frame/荧光展示框、painting/画、armor_stand/盔甲架、music_disc_cat/唱片）',
      },
      displayItem: {
        type: 'string',
        default: '',
        description: '可选：要挂进展示框或穿在盔甲架上的物品 ID（如 filled_map / diamond_sword / iron_helmet）',
      },
      position: {
        type: 'object',
        description: '可选：目标支撑墙面方块或唱片机坐标 { x, y, z }',
      },
      face: {
        type: 'string',
        default: 'north',
        description: '挂载朝向面：north | south | east | west | top | bottom（默认 north）',
      },
      rotations: {
        type: 'number',
        default: 1,
        description: 'rotate 模式下的旋转次数（1–7，默认 1）',
      },
      handle: {
        type: 'string',
        default: '',
        description: '可选：指定已有展示框或盔甲架实体句柄 ID',
      },
      maxDistance: {
        type: 'number',
        default: 12,
        description: '搜索附近展示框/盔甲架/唱片机的最大半径（格，3–24，默认 12）',
      },
    },
  },
  trade_villager: {
    name: 'trade_villager',
    description: '查看或执行村民与流浪商人的交易（自动走近目标，支持按交易序号 tradeIndex 或目标产出 wantOutput 匹配）。',
    params: {
      mode: {
        type: 'string',
        default: 'inspect',
        description: '操作模式：inspect（查看全部交易清单）/ trade（执行交易）',
      },
      species: {
        type: 'string',
        default: '',
        description: '可选：限定 villager/村民 或 wandering_trader/流浪商人；留空自动找最近的交易对象',
      },
      handle: {
        type: 'string',
        default: '',
        description: '可选：指定实体句柄 ID',
      },
      tradeIndex: {
        type: 'number',
        description: '可选：指定交易项索引（从 0 开始）',
      },
      wantOutput: {
        type: 'string',
        default: '',
        description: '可选：按产出物品 ID 匹配交易（如 emerald / bread / enchanted_book）',
      },
      count: {
        type: 'number',
        default: 1,
        description: '交易次数上限（1–64，默认 1）',
      },
      maxDistance: {
        type: 'number',
        default: 24,
        description: '搜索附近村民/流浪商人的最大半径（格，4–32，默认 24）',
      },
    },
  },
  use_workstation: {
    name: 'use_workstation',
    description: '使用七种功能工作站：制图台（扩图/复制/锁图）、附魔台（查看三槽/附魔）、砂轮（去附魔/修复）、酿造台（查看/装填/取出）、切石机（按配方切割）、锻造台（1.21.1 四槽升级/纹饰）、织布机（旗帜图案）。',
    params: {
      station: {
        type: 'string',
        required: true,
        description: '工作站名或中文别名：cartography_table/制图台、enchanting_table/附魔台、grindstone/砂轮、brewing_stand/酿造台、stonecutter/切石机、smithing_table/锻造台、loom/织布机',
      },
      mode: {
        type: 'string',
        default: '',
        description: '操作模式（制图台 expand/clone/lock；附魔台 inspect/enchant；砂轮 disenchant/repair；酿造台 inspect/load/take；切石机 cut；锻造台 upgrade/trim；织布机 pattern）',
      },
      position: {
        type: 'object',
        description: '可选：工作站坐标 { x, y, z }；留空自动查找附近对应工作站',
      },
      itemName: {
        type: 'string',
        default: '',
        description: '主输入物品 ID（地图/待附魔装备/药水瓶/石材/待升级装备/旗帜等）',
      },
      secondItem: {
        type: 'string',
        default: '',
        description: '副输入物品 ID（制图台材料/砂轮第二件/酿造原料/锻造矿锭或晶体/染料等）',
      },
      thirdItem: {
        type: 'string',
        default: '',
        description: '第三输入物品 ID（锻造台模板/织布机旗帜图案/酿造燃料烈焰粉）',
      },
      wantOutput: {
        type: 'string',
        default: '',
        description: '可选：切石机期望产出物品 ID（如 stone_brick_stairs）',
      },
      choice: {
        type: 'number',
        description: '可选：附魔槽位（0/1/2）或切石机配方索引',
      },
      patternIndex: {
        type: 'number',
        description: '可选：织布机图案索引',
      },
      count: {
        type: 'number',
        default: 1,
        description: '操作数量或装瓶上限（1–64，默认 1）',
      },
      takeAll: {
        type: 'boolean',
        default: false,
        description: '酿造台 take 模式是否一并取回原料槽（默认 false）',
      },
      searchRadius: {
        type: 'number',
        default: 20,
        description: '未指定坐标时自动搜索半径（格，4–32，默认 20）',
      },
    },
  },
  write_book: {
    name: 'write_book',
    description: '在书与笔（writable_book）中书写多页内容、签署为成书（written_book），或阅读背包中与讲台（lectern）上的书籍内容。',
    params: {
      mode: {
        type: 'string',
        default: 'write',
        description: '操作模式：write（写入草稿）/ sign（签署成书，需 title）/ read（阅读背包书籍或讲台上的书）',
      },
      pages: {
        type: 'array',
        description: '可选：页面文本数组（最多 100 页）',
      },
      text: {
        type: 'string',
        default: '',
        description: '可选：单字符串正文（可用 \\n---\\n 分页）',
      },
      title: {
        type: 'string',
        default: '',
        description: '可选：sign 模式成书标题（最多 32 字符）；read 模式可作标题筛选',
      },
      author: {
        type: 'string',
        default: '',
        description: '可选：sign 模式作者名（默认角色名）',
      },
      position: {
        type: 'object',
        description: '可选：read 模式下指定讲台（lectern）坐标 { x, y, z }',
      },
      searchRadius: {
        type: 'number',
        default: 16,
        description: 'read 模式未指定讲台坐标且背包无书时的搜索半径（格，4–32，默认 16）',
      },
    },
  },
};

/** 通过 `fs_read`（挂载路径 `minecraft/docs/behavior-api.md`）阅读的沙箱契约文档。 */
export const BEHAVIOR_API_REFERENCE = `# Minecraft Behavior Script Sandbox API Reference

## Module Contract
Each behavior script must be a standalone UTF-8 JavaScript module exporting:
\`\`\`js
export const meta = {
  name: 'my_behavior',          // /^[a-z][a-z0-9_-]{0,63}$/
  description: 'What it does',  // non-empty string
  params: {
    targetName: { type: 'string', required: true, description: '...' },
    distance: { type: 'number', default: 3, description: '...' }
  }
};

export async function run(api, params) {
  // Return a JSON-serializable result object.
  return { ok: true };
}
\`\`\`

## Available Frozen \`api\` Surface
- \`api.sense.observe({ radius?, includeBlocks? })\`: returns current observation snapshot including inventory summary & entities (\`itemName\`/\`itemCount\` on drops).
- \`api.sense.findPlayer({ name?, maxDistance? })\`: returns \`{ found, handle?, name?, position?, distance?, crouching?, lookingAtSelf?, gazeDot?, lineOfSight?, sheltered? }\`.
- \`api.sense.findEntity({ name?, kind?, category?, maxDistance? })\`: searches visible entities (pass \`kind: 'item'\` or \`category: 'hostileMob'\`).
- \`api.sense.findBlock({ blockName?, blockNames?, minDy?, maxDy?, excludePositions?, naturalResourceOnly?, maxDistance? })\`: searches visible diggable blocks (\`maxDistance\` 1..32, default 16).
- \`api.sense.findUtilityBlock({ kind?, maxDistance?, includeBaseAnchor?, onlyClosed?, onlyInteractable?, onlyUnoccupied?, preferNear?, excludePositions? })\`: finds nearby utility block (\`'crafting_table' | 'furnace' | 'chest' | 'bed' | 'door' | 'anvil'\`, \`maxDistance\` 1..48, default 12, consults WorldLedger fixed-base anchors when \`includeBaseAnchor !== false\`); returns \`{ found, kind?, name?, position?, distance?, selfPlaced?, isFixedBase?, source?, open?, interactable?, occupied? }\`.
- \`api.sense.findMineRoute({ target, from?, minYDelta?, maxEnterDist?, maxExitHorizDist? })\`: finds a recorded mine passage or staircase tunnel bridging cross-layer vertical travel (\`minYDelta\` default 12); returns \`{ found, direction?, waypoints?, passage?, verticalCovered?, totalEstimatedDistance?, reason? }\`.
- \`api.sense.findSafeSpot({ around?, minRadius?, maxRadius?, avoidSelfRadius?, maxYDelta?, requireLineOfSight?, requireAirFeet?, requireSheltered?, requireEnclosedShelter?, preferSheltered?, seed? })\`: finds a safe walkable stroll or sheltered spot within radius.
- \`api.sense.inspectShelterArea({ searchRadius?, allowStoneBurrow?, pickaxeTier? })\`: returns \`{ playerStructureNearby: { blocked, reason, structureName?, position? }, burrow: { found, burrowStyle?, clearPositions?, alternatives?, ... }, flatHut: { found, clearPositions?, alternatives?, ... } }\` after checking player structure protection, hillside burrow (\`2x2x3\` / \`1x2x2\`), and flat \`3x3\` hut candidates.
- \`api.sense.lightAt({ position? })\`: returns \`{ known, position, blockLight, skyLight, combined }\` light levels at target or self feet.
- \`api.sense.nearbyHostiles({ maxDistance?, includeCreepers? })\`: lists visible \`hostileMob\` entities sorted by distance with \`isCreeper\`, \`isRanged\`, \`withinRadius\`.
- \`api.sense.scanCrops({ maxDistance?, includeImmature?, excludePositions? })\`: scans mature farmland crops & safe adjacent sweet_berry_bush targets.
- \`api.sense.scanWildFoodAnimals({ maxDistance?, species? })\`: scans edible wild food animals (\`pig/cow/sheep/chicken/rabbit/salmon/cod\`; default physical sight horizon \`64\` blocks, explicit \`1..64\`), automatically filtering named, leashed, tamed, baby, enclosed/sheltered livestock, and non-whitelist entities, returning \`blocked.outOfSight\` and \`blocked.nearOutOfSight\`.
- \`api.sense.scanNaturalTree({ position?, species?, maxDistance?, maxDy? })\`: inspects a natural tree trunk & 26-neighbor same-species log cluster (rejecting adjacent player cabins/protected structures with \`{ found: false, isNatural: false, rejectedReason: 'player_building_protected' }\`) and computes strategy (\`'ground' | 'leave_bottom_1' | 'scaffold_pillar' | 'spiral_2x2'\`) with ordered \`logs\`, \`basePositions\`, \`trunkWidth\`, \`height\`.
- \`api.sense.socialContext({ maxDistance?, targetName? })\`: returns nearby social boundaries plus host clock \`nowMs\`: \`activePlayerMiningBlocks\` (blocks other players are actively mining), \`deathDropExclusionZones\` (temporary drop-exclusion bubbles near downed players), \`lastKnownPlayer\`, and \`nowMs\`.
- \`api.sense.worldLedger({ action?: 'fingerprint' | 'find_base_utility' | 'list_containers', kind?, maxDistance?, excludePositions?, limit? })\`: read-only query of isolated per-world \`WorldLedger\` fingerprint, fixed-base utility anchors, & honest chest container snapshots (no chest locks or missing-item alerts).
- \`api.sense.combatReadiness({ ownerName?, targetName?, targetHandle?, maxDistance?, ownerCombat? })\`: deterministic readonly combat readiness evaluation returning \`{ action: 'engage' | 'skirmish_assist' | 'retreat', reason, hardRedline, hardRedlines, weaponTier, bestWeapon, hasShield, shieldEquipped, powerScore, rawThreatScore, effectiveThreatScore, creeperWithinRedline, nearestCreeperPosition, nearestThreatPosition, ownerInCombat, suppressed, recentAttacker, recommendedTarget, shouldInterject }\`.
- \`api.sense.inventory({ tableSearchRadius? })\`: returns \`{ readable, emptySlots, totalSlots, usedSlots, items, partialSlotRooms, tools, keyMaterials, heldItemName, offHandItemName, recommendedToolUpgrade }\`.
- \`api.sense.vitals()\`: returns \`{ health, food, airborne, onGround, position, heldItem, timeOfDay, day, isRaining, thunderState, isSleeping, dimension, msSinceLastDrop, sheltered, enclosedSheltered, inWater, onDryLand, oxygenLevel, inVehicle, inBoat, isVehicleDriver, vehicleDriverName, vehicleName, vehiclePassengers }\`.
- \`api.sense.blueprintStore({ action?: 'list' | 'get' | 'verify', id? })\`: reads persisted per-world architectural blueprints and live anti-x-ray integrity reports (\`missing\`, \`wrongBlocks\`, \`blockedAir\`, \`materialShortfall\`).
- \`api.actions.moveNear({ position, finalPosition?, distance?, verticalTolerance?, requireLineOfSight?, timeoutMs?, optional? })\`: pathfinds near target position (optional \`finalPosition\` is only pre-checked against autonomy radius before multi-hop movement; \`optional: true\` prevents transient path/timeout failures from tripping stuck watchdog).
- \`api.actions.moveTo({ position, x?, y?, z?, distance?, verticalTolerance?, requireLineOfSight?, timeoutMs?, optional? })\`: harmlessly walks near a target coordinate (in Idle Slot, strictly read-only movement without digging or placing).
- \`api.actions.moveDirection({ direction?, yaw?, distance?, blocks?, timeoutMs?, optional? })\`: walks a short step in a cardinal direction (\`north|south|east|west|forward|back|left|right\`) without digging or placing.
- \`api.actions.follow({ targetName?, handle?, position?, distance?, verticalTolerance?, requireLineOfSight?, timeoutMs?, optional? })\`: tracks target.
- \`api.actions.lookAt({ position?, handle? })\`: turns view toward target.
- \`api.actions.lookAround({ directions?, dwellMs? })\`: gently glances around nearby directions.
- \`api.actions.emote({ kind?: 'crouch_nod' | 'crouch' | 'nod' | 'jump_cheer', ysmEmote?, durationMs?, position?, handle? })\`: performs companion greeting/emote toward target (automatically uses matching verified YSM emote when available, otherwise falls back cleanly to vanilla crouch/nod/jump_cheer).
- \`api.actions.wait({ ms? })\`: waits up to \`ms\` ms; resolves early with \`{ ok: false, aborted: true }\` when preempted.
- \`api.actions.escapePit({ targetPosition?, maxPillars?, allowHarvest?, timeoutMs? })\`: escapes an enclosed pit with bounded cheap blocks (or nearby harvest); returns \`outcome\`, \`reason\`, and output \`{ action, escaped, pillarsPlaced, harvestedBlocks, placedItems }\`.
- \`api.actions.pillarScaffold({ count?, maxHeightDelta?, allowCheapFromInventory? })\`: stacks 1..3 cheap scaffold blocks beneath/near bot (capped by \`maxHeightDelta <= 3\`) while recording them for top-down cleanup; returns \`{ ok, placedPositions, heightGained, itemName?, reason? }\`.
- \`api.actions.reclaimScaffolds({ positions? })\`: reclaims active or provided scaffold blocks strictly top-down with \`explicit_dig\` guard; returns \`{ ok, reclaimedCount, remainingPositions }\`.
- \`api.actions.reclaimUtility({ position, kind? })\`: reclaims a self-placed wilderness \`crafting_table\` or empty \`furnace\`/\`blast_furnace\`/\`smoker\`, strictly refusing fixed-base/protected utilities and enforcing pickaxe-held + furnace-empty inspection lock.
- \`api.actions.recordBaseWorkshop({ position?, kind?, center?, utilities?, baseName?, label?, pinned? })\`: registers verified loaded utility blocks within autonomy radius into the per-world \`WorldLedger\` fixed-base workshop record.
- \`api.actions.useItemOnBlock({ position, itemName?, face?, faceVector? })\`: right-clicks a reachable target block with any held/specified item (hoeing dirt/grass -> farmland, planting seeds/saplings, bone_meal, water/lava_bucket, flint_and_steel, etc.); respects non-self-placed protected containers/beds/doors.
- \`api.actions.interactEntity({ handle?, species?, itemName?, bareHand? })\`: right-clicks a reachable non-player entity with an optional item or bare hand (taming wolves/cats, toggling pet sit/stand, breeding livestock, shearing sheep, milking cows, brushing armadillos, equipping wolf armor, applying anvil-renamed name tags). Hard-blocks real players and rejects unnamed name tags.
- \`api.actions.placeBoat({ position?, itemName?, radius? })\`: launches a \`*_boat\` / \`*_raft\` item from inventory onto reachable open water (or land fallback) and verifies the spawned boat entity.
- \`api.actions.mountVehicle({ handle?, vehicleName?, preferPlayerName?, maxDistance? })\`: boards a reachable nearby boat/minecart (prefers an open seat in \`preferPlayerName\`'s 2-person boat; skips full vehicles).
- \`api.actions.dismountVehicle()\`: safely dismounts the currently ridden boat/vehicle.
- \`api.actions.steerBoat({ position?, targetName?, handle?, direction?, distance?, timeoutMs?, continuous?, autoDismountAtShore? })\`: rows a ridden boat when seated in the driver seat (\`passengers[0]\`) with 20Hz vanilla physics, obstacle lookahead, and \`steer_boat\` + \`vehicle_move\` packets.
- \`api.actions.castFishing({ position?, radius?, timeoutMs? })\`: aims at reachable open water with \`fishing_rod\`, casts and reels in on bite (retracting cleanly on abort/timeout), returning caught item deltas.
- \`api.actions.manageBlueprint({ action: 'sync_verify' | 'delete', id? })\`: syncs post-build integrity verification or removes persisted architectural blueprints.
- \`api.actions.noteProgress({ label? })\`: throttled (>=1000ms) progress heart-beat requiring genuine position shift (>=2 blocks) or newly visited sector before refreshing supervisor progress.
- \`api.actions.stepBack({ distance?, awayFrom? })\`: steps away from a position/threat.
- \`api.actions.fleeCreeper({ handle?, creeperPos?, targetDistance?, timeoutMs? })\`: sector-probed sprint escape from a creeper (prefers dry ground, falls back to safe water when boxed in).
- \`api.actions.dig({ position, blockName?, autoEquipTool? })\`: digs block at position with automatic tool selection & tier gate (check \`outcome === 'outcomeUnknown'\` or \`reason === 'insufficient_tool_tier'\`).
- \`api.actions.place({ position, itemName?, facing?, half?, axis?, face? })\`: places block at position with optional MC 1.21.1 orientation (\`north|south|east|west|up|down\`, \`top|bottom\`, \`x|y|z\`, \`floor|wall|ceiling\`); returns \`{ ok, outcome, handle?, placed?, position?, actualProperties? }\`.
- \`api.actions.equip({ itemName, destination? })\`: equips item from inventory to \`hand | off-hand | head | torso | legs | feet\`.
- \`api.actions.unequip({ destination?, itemName? })\`: safely removes worn armor (\`head | torso | legs | feet\`), off-hand (\`off-hand\`), or held (\`hand\`) gear back into main inventory (refuses with \`inventory_full\` when full so items are never silently dropped).
- \`api.actions.craft({ itemName, count?, autoExpandBase?, tablePos? })\`: crafts item in inventory (2x2) or near crafting_table (3x3); returns \`{ ok, outcome, itemName, craftedCount, usedTable, reason?, needsTable?, missing? }\`.
- \`api.actions.eat({ itemName? })\`: eats edible food from inventory (prefers cooked/safe foods; auto-falls back to raw meat/fish at \`food <= 6\` and emergency foods like \`rotten_flesh\` at \`food <= 2\`; explicit \`itemName\` accepts any edible food) and restores previously held tool; returns \`{ ok, outcome, itemName?, foodBefore?, foodAfter? }\`.
- \`api.actions.drop({ itemName, count?, targetPosition? })\`: tosses \`count\` items from inventory toward optional \`targetPosition\`; returns \`{ ok, outcome, itemName, requestedCount, droppedCount, remainingCount, verifiedDelta }\`.
- \`api.actions.activateBlock({ position, desiredState?: 'open' | 'closed' | 'toggle' })\`: interacts with wooden/copper doors, fence gates, non-iron trapdoors, levers, or buttons (rejects iron doors & containers); returns \`{ ok, outcome, position, blockName, open, changed }\`.
- \`api.actions.updateSignBlock({ position, text, back? })\`: writes up to 4 lines (max 45 chars per line) to the front or back of a \`*_sign\` / \`*_hanging_sign\` block within reach; returns \`{ ok, outcome, position, blockName, back, lineCount, lines, signUpdated }\`.
- \`api.actions.sleep({ position })\`: sleeps in a bed (checks Overworld night/storm & nearby monsters only in Overworld; passes straight through in other dimensions); returns \`{ ok, outcome, alreadySleeping, isSleeping, position?, blockName?, reason? }\`.
- \`api.actions.wake()\`: wakes from a bed safely; returns \`{ ok, outcome, alreadyAwake, isSleeping, reason? }\`.
- \`api.actions.attackHostile({ handle, minHp?, allowCreeperKite?, sprintKnockback? })\`: engine-gated melee attack against verified \`hostileMob\` within 4 blocks (defaults \`minHp = 0\` with optional retreat gate when \`minHp > 0\`; hard-blocks players, allies, unknowns, passives; creepers can be attacked directly with automatic sprint knockback unless disabled).
- \`api.actions.defendWithShield({ holdMs?, aimPosition?, handle?, autoEquip? })\`: equips off-hand shield if needed and holds guarded right-click slice with guaranteed \`deactivateItem()\` cleanup.
- \`api.actions.combatAssist({ maxDurationMs?, ownerName? })\`: bounded (~10s max) deterministic P2 self-defense & owner-assist counterattack/retreat loop using \`evaluateCombatReadiness\`, auto-equipping best weapon + off-hand shield, enforcing all \`attackHostile\` guardrails & player tell-off/low-HP/creeper aborts; returns \`{ ok, outcome: 'engaged' | 'retreat' | 'noop' | 'interrupted', attacksIssued, shieldBlocks?, retreats, reason? }\`.
- \`api.actions.harvestMatureCrop({ position, replant? })\`: harvests mature farmland crops (auto-replanting seeds without breaking farmland) or right-clicks mature sweet_berry_bush from adjacent non-bush tile.
- \`api.actions.huntPassiveFood({ handle?, species?, maxKills?, maxDistance?, minHp?, creeperSafeDistance?, hostileSafeDistance? })\`: engine-gated hunting of edible wildlife (max 64 kills per run; blocks players, allies, hostiles/creepers, villagers, golems, tameables, named/leashed/tamed/enclosed livestock).
- \`api.actions.useChest({ position, action?: 'inspect' | 'deposit' | 'withdraw' | 'sort', itemName?, count?, items? })\`: inspects, deposits to, withdraws from, or merges & sorts slots inside reachable chests, trapped chests, or barrels with shared 1.21.1 window lock & ActionLog audit.
- \`api.actions.useFurnace({ position, action?: 'inspect' | 'load' | 'take_output' | 'take_fuel' | 'take_all', inputItem?, inputCount?, fuelItem?, fuelCount?, collectExistingOutputFirst? })\`: inspects, auto-picks standard fuel (or accepts non-standard \`fuelItem\` only when \`mc_run_behavior\` sets \`ignoreDanger: true\`), or takes output/fuel from reachable furnaces, blast furnaces, or smokers with shared 1.21.1 window lock & ActionLog audit.
- \`api.actions.useAnvil({ position, mode?: 'rename' | 'combine', itemName, newName?, secondItem?, count?, renameAll? })\`: renames name tags/gear (splitting 1 item by default on stacks) or combines/repairs enchanted gear at a reachable anvil with shared 1.21.1 window lock, XP validation, item-safe cleanup, and ActionLog audit.
- \`api.actions.useHeldItem({ itemName?, offHand?, holdMs?, lookAt?, yaw?, pitch? })\`: uses/drinks/throws/holds an item in air (empty \`map\` -> \`filled_map\`, potions/milk/honey, snowballs/eggs/ender_pearls/wind_charge, fireworks, goat horn, spyglass).
- \`api.actions.placeHangingEntity({ itemName: 'item_frame'|'glow_item_frame'|'painting'|'armor_stand', position, face? })\`: safely places hanging display entities via \`activateBlock\` / \`placeEntity\` with entity-spawn or inventory-delta verification.
- \`api.actions.tradeVillager({ mode?: 'inspect'|'trade', handle?, species?, tradeIndex?, wantOutput?, count? })\`: inspects or executes trades with both \`villager\` and \`wandering_trader\`.
- \`api.actions.useWorkstation({ station, position, mode?, itemName?, secondItem?, thirdItem?, wantOutput?, choice?, patternIndex?, count?, takeAll? })\`: operates \`cartography_table\`, \`enchanting_table\`, \`grindstone\`, \`brewing_stand\`, \`stonecutter\`, \`smithing_table\`, and \`loom\`.
- \`api.actions.writeBook({ mode?: 'write'|'sign'|'read', pages?, text?, title?, author?, position? })\`: writes/signs \`writable_book\` and reads inventory books or \`lectern\` blocks.
- \`api.actions.steerMount({ position?, targetName?, direction?, distance?, durationMs?, sprint?, jump? })\`: steers land mounts (\`horse\`, \`donkey\`, \`mule\`, \`camel\`, \`pig\`, \`strider\`, etc.).
- \`api.actions.elytraGlide({ yaw?, pitch?, direction?, targetPosition?, useFirework?, fireworkCount?, durationMs? })\`: equips elytra if needed, jumps to take off, glides, and boosts with firework rockets.
- \`api.actions.stopMove()\` / \`api.actions.stopMovement()\`: clears movement goals and control states.
- \`api.sleep(ms)\`: sleeps up to \`ms\` ms; resolves early with \`false\` when aborted.
- \`api.log(msg)\`: appends a diagnostic log line.
- \`api.aborted\`: read-only boolean; becomes \`true\` immediately on stop / halt / preemption.

## Idle Slot (\`mc_set_idle\`) Sandbox Restriction
- Scripts mounted on \`mc_set_idle\` receive ONLY read-only \`api.sense.*\` plus harmless actions: \`moveTo\` / \`moveNear\`, \`moveDirection\`, \`lookAt\`, \`lookAround\`, \`emote\`, \`wait\`, \`stopMovement\` / \`stopMove\`.
- All world-mutation, container, building, and combat primitives (\`dig\`, \`place\`, \`attackHostile\`, \`useItemOnBlock\`, \`activateBlock\`, \`craft\`, \`useFurnace\`, \`useChest\`, \`drop\`, \`eat\`, \`sleep\`, etc.) are omitted from \`api.actions\` in Idle Slot and immediately aborted at 0ms on \`mc_run_behavior\` or P1 reflex preemption.

## Security & Rollback Guarantees
- Forbidden: \`import\`, \`require()\`, \`process\`, \`child_process\`, \`worker_threads\`, \`Worker\`, \`SharedArrayBuffer\`, \`eval\`, \`Function\`, \`__proto__\`, \`constructor.constructor\`.
- Scripts execute inside an isolated \`node:worker_threads\` + \`vm.Context\` sandbox with string code generation disabled.
- Halt or P1 reflex preemption blocks primitive calls immediately and hard-terminates the worker.
- 2 consecutive runtime crashes or timeouts on a custom script automatically roll back to \`builtin\`.
`;

/**
 * 从磁盘读取指定内置行为脚本的原始 JS 源码。
 */
export function loadBuiltinBehaviorCode(name: BuiltinBehaviorName): string {
  const fileUrl = new URL(`./${name}.js`, import.meta.url);
  return readFileSync(fileUrl, 'utf8');
}

/**
 * 加载全部内置行为脚本（源码 + 元信息）。
 */
export function loadBuiltinBehaviors(): readonly BuiltinBehaviorEntry[] {
  return BUILTIN_BEHAVIOR_NAMES.map((name) => ({
    name,
    code: loadBuiltinBehaviorCode(name),
    meta: BUILTIN_BEHAVIOR_METAS[name],
  }));
}
