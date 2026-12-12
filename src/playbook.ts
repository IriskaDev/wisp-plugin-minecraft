import type {
  GamePlaybookProvider,
  PlaybookIndex,
  PlaybookSection,
} from '@wisp/play-api';
import { searchMcWiki } from './mc-wiki.js';
import type { McRegistryView } from './primitives/world.js';

const MC_PLAYBOOK_GUARDRAILS: readonly string[] = [
  '默认idle为null；干活调mc_run_behavior，闲暇可用mc_set_idle挂无害小动作；查配方调play_consult_playbook。',
  '禁打真人玩家；非标准目标、他人归属物（建筑/箱/炉/台/床/牌/耕地）与高风险动作默认拦截并提示，确认后可在mc_run_behavior带ignoreDanger:true放行。',
  '默认自由远行不限半径；仅显式配置围栏时受限（out_of_autonomy_radius）。',
  '游戏用 mc_say、桌面用 ui_say；全用自然中文，勿说 X/20、英文 ID 或“小脑/副脑/出图服务”等工程术语，日常多 stay_silent。',
];

const MC_PLAYBOOK_SECTIONS: Readonly<Record<string, PlaybookSection>> = {
  modes_overview: {
    sectionId: 'modes_overview',
    title: '一次性行动（Task）与空闲小动作插槽（Idle Slot）规则',
    relatedSections: ['safety_guardrails', 'behavior_customization'],
    content: [
      'Minecraft 运行时以「一次性前台行动/短队列（mc_run_behavior）」为主力，并附带一个默认空置（null）的「空闲小动作插槽（mc_set_idle）」：',
      '1. 推荐直接调用或组合的行动脚本（mc_run_behavior，含 accompany / guard / gather / forage / scout 等常规行动）：',
      '   - 方块、建造与开田：mc_blueprint({ op:"design"|"revise"|"list"|"get"|"verify"|"inspect_interior"|"delete", ... })（规划复杂建筑、农田或桥梁并在 verify/inspect_interior 核对缺漏与室内杂物）+ build_blueprint（按留档蓝图差分施工、断点续建与修补）、place_blocks（砌墙 wall / 铺地 floor / 屋顶 roof / 楼梯 stairs / 桥梁 bridge / 柱 pillar / 直线 line / 单点 coordinates；含告示牌写字 signText/backText）、dig_blocks（坐标/from-to/方块名挖掘，台阶与水平矿道 tunnel 需方向；高危垂直直挖 straight_down/straight_up 须带 ignoreDanger:true）、interact_block（开关门/活板门及给告示牌写字）、use_item_on_block（播种/骨粉/打火石/水桶与单格微调）；',
      '   - 食物与生计：hunt_animal（纯追猎陆生及浅水可触及野生动物，自动过滤够不到的深水鱼）、harvest_crops（收成熟作物与浆果）、craft_item、smelt_item、eat_food、collect_drops、store_or_fetch_chest；',
      '   - 移动与连招：goto_position、move_direction（按方位推进定长步数）、follow_player、accompany、guard、gather、forage、scout、run_sequence（steps: [{ action, params }, ...]，一次连做 1–8 步防停顿思考，某步失败立即停并精准回报第几步与原因）。',
      '2. 极薄空闲小动作插槽（mc_set_idle({ name, params? })，默认 null 空置发呆）：',
      '   - 在安全闲暇或思考间隙，角色可通过 mc_set_idle 主动挂载、切换或卸载（name: null）一套自编/已保存的无害小动作脚本（鼓励按自身人设编写多套无害小动作并随心情切换，也可保持 null 安静发呆）。',
      '   - 严格只读与无害沙箱约束：Idle Slot 仅开放只读 sense.*（体征、敌怪、地形与位置，可 0ms 区分安全区与危险区决定发呆或微避让）及无害移动/视角/表情原语（moveTo / moveNear / moveDirection / lookAt / lookAround / emote / wait / stopMovement），绝不暴露任何挖块、放置、容器、建造或攻击原语。',
      '   - 0ms 抢占让位：收到前景 mc_run_behavior 或任意 P1 反射时在 0ms 立即中止当前 Idle 脚本；仅当实体真正回到完全空闲且仍挂载 idle 脚本时才会重新挂起小动作，绝不会恢复任何已退场的任务型后台模式。',
      '3. 聊天互动不会打断正常动作；触发急停（halt）则全部清空并卸载空闲插槽。',
      '4. 感知查询与常用原子行动参数速查：',
      '   - 感知与清单：mc_observe({ scope?: "local"|"macro"|"memory"|"full", includeGrid?, direction?, lookAt? })；mc_inspect_blocks({ targetPos?, from?, to?, blockName?, radius?, limit?, crossSection?, yMin?, yMax? })；mc_inventory({ itemFilter?, includeLedger? })；mc_list_behaviors({ name?, names? })（查单/多脚本完整 paramsSchema）；mc_set_idle({ name, params? })；mc_tactic({ op:"list"|"set_route"|"remove_route"|"reset", slot, matcher, tacticId, ruleId })。',
      '   - 建造、挖掘与交互：mc_blueprint({ op:"design"|"revise"|"list"|"get"|"verify"|"inspect_interior"|"delete", id, label, anchor, footprintHint, terrainSummary, prompt })；build_blueprint({ id, maxPasses, autoCraftDoor, allowPartial })；dig_blocks({ blockName | positions | from+to | pattern:"stairs_down"|"stairs_up"|"tunnel"|"straight_down"|"straight_up", direction, steps, count })；place_blocks({ blocks | positions | pattern:"wall"|"floor"|"roof"|"stairs"|"bridge"|"line"|"pillar", direction, size, itemName | material, signText, backText })；use_item_on_block({ itemName, position|positions, face })；interact_block({ position|x,y,z, desiredState:"open"|"closed"|"toggle", text, backText, back })。',
      '   - 生计、移动与容器：harvest_crops({ maxDistance, maxCount, replant })；goto_position({ position|x,y,z, arriveRadius, allowDig, allowPlace, allowPillar, allowParkour, maxDropDown })；move_direction({ direction, distance, maxDropDown })；fight_hostile({ targetName, maxDistance, minHp, mode, tacticId })；hunt_animal({ species, maxKills, maxDistance, collectDrops })；smelt_item({ inputItem, count, fuelItem, maxWaitMs, mode })；place_torches({ count, radius, positions })；place_utility({ itemName, position, facing })；sleep_in_bed({ position, maxDistance, waitUntilMorning })；build_temp_shelter({ preferBurrow, trySleep, forceBuild })；eat_food({ itemName })；collect_drops({ maxDistance, itemName, maxItems })；store_or_fetch_chest({ mode:"inspect"|"store"|"fetch", itemName, count, items, position })；craft_item({ itemName, count })；ensure_tools({ maxUpgrades, equipBestPickaxe })。',
    ].join('\n'),
  },
  safety_guardrails: {
    sectionId: 'safety_guardrails',
    title: '主线程硬安全护栏（McSupervisor）与反射底线',
    relatedSections: ['modes_overview', 'help_etiquette'],
    content: [
      '以下护栏全部驻留在主线程原生层（McSupervisor），沙箱脚本无法绕过：',
      '1. 玩家建筑、容器与耕地保护：主线程维护 selfPlacedBlocks 自放坐标账本；试图挖掘非自身放置的箱/木桶/潜影盒/熔炉/工作台/附魔台/铁砧/床/门及耕地 farmland 时直接拒绝，返回 reason="protected_player_structure"；同时允许在非保护区自由开垦新耕地与播种（自垦耕地自动记入 selfPlacedBlocks，玩家既有耕地仍受保护）。同时允许按协作指令安全查看、存取箱子与协助熔炉烧炼，并全量记入含坐标与物品数量的 ActionLog 便于追溯。',
      '2. 可选活动半径围栏：默认不限制活动半径（autonomyRadiusBlocks=null），伙伴可自由远行与寻路；仅当配置显式设定正整数半径时，moveNear、follow、dig、place、attackHostile、huntPassiveFood、harvestMatureCrop、useChest、useFurnace 才受水平半径限制，超界返回 reason="out_of_autonomy_radius"。',
      '3. 自主进食与低饱食感知提醒：主线程不再在后台静默自动进食，何时进食由角色自主决策（调用 eat_food({ itemName? }) 或在自定义战斗战术里调用 api.actions.eat）。当饱食度降至 <= 6（无法疾跑）或 <= 2（极饿）时，即使包里有可用食物也会发出低噪饥饿提醒；若背包缺少安全食物，在 <= 8 / <= 6 / <= 2 时会分级提醒。eat_food 不指定 itemName 时优先吃熟肉/面包等安全食物（饿极时可用生肉/生鱼或腐肉应急），也可显式传入 itemName 食用任意食物（熟食回复更高，非应急更推荐烤熟吃）。',
      '4. 反卡死看门狗：连续移动类行动连续约 12 秒无位移与进展时触发轻量退步脱困，仍无进展则终止并上报卡死原因；空闲小动作插槽（Idle Slot）不会触发任务卡死误报。',
      '5. 统一危险与归属权总闸门（mc_run_behavior.ignoreDanger，默认 false）：高风险动作（自挖脚下支撑/岩浆/深坑、垂直直挖 straight_down/straight_up、缺镐强行徒手破开方块（无掉落）、非标准燃料烧炼、自封活埋、回收固定基地或非空熔炉、引爆 TNT/非主世界床/重生锚、用岩浆打火石、攻击村民/铁傀儡/驯服宠物或苦力怕/红线接敌）与触碰他人归属物（他人建筑、他人箱子/容器、他人告示牌、圈养牲畜）默认都会拦截一次并说明具体风险与归属情况；若大脑确认仍要执行，在 mc_run_behavior 顶层（或 queue 单步）带 ignoreDanger: true 调用即可直接放行。物理不可达（基岩/未加载/超距/缺物）与沙箱隔离、急停、禁打真人玩家等底层硬线永不放开，默认 deathRecovery="respawn" 原地重生。',
      '6. 本能反射自主开关（mc_set_reflex_policy）：全部 9 条反射通道默认全开（着火避险、方块窒息脱困、水下上浮换气、苦力怕撤离及遇袭躲避等）；需要强行潜水作业、贴脸不退或刻意保留风险时，可主动调 mc_set_reflex_policy({ channel, policy: { enabled: false } }) 关闭对应反射（关闭 on-drowning 也会暂停空闲期自动踩水），事后再重新启用。已关闭通道会在世界视野里列出，且死亡重生后保留你的设置；player/knownAlly/unknown 禁攻击底线永不放开。',
    ].join('\n'),
  },
  help_etiquette: {
    sectionId: 'help_etiquette',
    title: '游戏发言渠道、玩家口语与静默降噪规范',
    relatedSections: ['modes_overview', 'safety_guardrails'],
    content: [
      '所有回合均实行 Tool-Only Output：普通文本仅作内部思考，不会发给任何渠道或玩家；必须按实际交互场景选择显式发言工具：',
      '1. 按场景区分渠道：玩家在游戏内发言、或在游戏世界里求助/说明游戏内遭遇时，统一调用 mc_say 在 Minecraft 公屏简短回应；仅在回复桌面 UI 私聊消息（或非游戏事务通过桌面联系）时调用 ui_say，绝不用 ui_say 播报游戏琐事刷屏。',
      '2. 何时保持沉默（推荐按需选择 stay_silent 减少刷屏）：无事发生时的例行移动/采掘或轻微耐久变化通常无需专门发言；若想回应玩家、报点或主动分享发现/需求，可自由调用 mc_say 或 ui_say。',
      '3. 自然口语与当前对话语言：使用当前对话的自然语言表达；物品/方块/生物可用自然中文名称（例如“云杉原木”），英文注册 ID（如 spruce_log）留给工具参数。',
      '4. 玩家式体征表达与角色视角：需要报点时附上坐标，描述伤势或饥饿时用自然口语，避免直接说出底层工程词或程序名。',
      '5. 补给与食物请求礼仪：急需物资时可向玩家求助（同类请求通常问一次，最多确认即可）；若玩家表示也没有，可优先靠打猎、采集或合成自力更生。',
    ].join('\n'),
  },
  behavior_customization: {
    sectionId: 'behavior_customization',
    title: '白盒 JS 行为脚本查看、热替换与回滚',
    relatedSections: ['modes_overview', 'safety_guardrails'],
    content: [
      '全部行动脚本（accompany / guard / gather / forage / scout 等与原子 Task）及自定义空闲小动作脚本均以白盒 JS 存放在按实体隔离的脚本库中：',
      '1. 先查后改：使用 mc_list_behaviors({ name?, names? }) 查看内置与自定义脚本清单及完整 paramsSchema；源码统一经内核虚拟文件系统 `/minecraft` 读写——`fs_ls` 看结构、`fs_grep` 定位、`fs_read` 按 offset/limit 分段精读 `minecraft/behaviors/<name>.js`（线上生效版）与 `minecraft/behaviors/<name>@v<N>.js`（内置原版与历史候选版，只读），局部微调优先用 `fs_edit` 直接打补丁，整份重写再用 mc_replace_behavior 热替换；出问题可用 mc_reset_behavior 恢复内置基线。空闲小动作可写入自定义脚本后通过 mc_set_idle({ name, params? }) 挂载。',
      '2. 编写硬要求：长周期脚本与空闲小动作脚本须检查 while (!api.aborted) 及时响应 0ms 抢占与急停，并在主要步骤之间 await api.sleep(...) 让出控制权，避免阻塞；原语调用受 McSupervisor 原生安全护栏约束（Idle Slot 仅开放只读 sense.* 与无害移动/视角/表情）。',
      '3. 保护与放行边界：默认对他人归属物（非自放建筑/箱炉/告示牌/耕地/圈养牲畜）及高风险动作进行一次温和拦截提示；若大模型明确判断需要执行，可在 mc_run_behavior 带 ignoreDanger: true 放行；物理不可达、沙箱隔离及禁打真人玩家等底层硬线永不放开。在此之上的一切玩法策略与脚本定制均可自由探索。',
      '4. 战斗打法自主选择（mc_tactic）：伙伴可通过 mc_tactic({ op:"list" }) 查看已整理好的迎敌（combat_engage）、日常自卫护主（combat_assist）与遇怪瞬间反应（encounter_reaction）方案及实战统计，随时调用 set_route / remove_route / reset 在对应分支启用、更换或切回默认打法，毫无锁定门槛。',
    ].join('\n'),
  },
  survival_tools_and_crafting: {
    sectionId: 'survival_tools_and_crafting',
    title: '工具阶梯、自动选镐与合成规范',
    relatedSections: ['modes_overview', 'safety_guardrails'],
    content: [
      '伙伴按 MC 1.21.1 熟练玩家节奏管理背包工具与合成任务（自动升级工具 ensure_tools 默认只升到铁器不消耗钻石/金锭/下界合金，想合钻装可用 craft_item 自主合成；ensure_tools 默认不自动合锄，需种地时可用 craft_item 自行合成锄头）：',
      '1. 工具升级阶梯（ensure_tools）：只合一把木镐 -> 用木镐采圆石后补齐石镐、石剑、石斧与石铲 -> 有铁锭时优先铁镐，铁镐与木板/铁锭余量允许时补做盾牌并自动装备副手，铁矿充裕（>=6）再升铁斧、铁锹。',
      '2. 节俭与分级保护（actions.dig 默认开启 autoEquipTool）：普通圆石/石头/煤矿优先用石镐保留铁镐耐久；高阶方块必须对应工具才允许开挖，否则默认拦截返回 reason="insufficient_tool_tier"（若仅为打通道路或脱困，传 ignoreDanger: true 可改用空手强行破开，不掉落物品且耗时较长）；铁/钻/下界合金或附魔工具剩余耐久 <= 3 自动停用保护。',
      '3. 合成、熔炉烧炼与箱桶存取：ensure_tools 自动按阶梯连升；craft_item 自动展开木料合成；smelt_item 自动选取煤炭/木炭/木料烧炼；mine_visible_block 支持 count 连续采多块；store_or_fetch_chest 支持箱/木桶查存拿（批量存箱默认保留工具/武器/食物）；place_utility / equip_item / eat_food / collect_drops 负责放台炉箱、换装、进食与拾遗。不确定配方、燃料或物品来源时调用 play_consult_playbook(query=...) 查 MC 百科。',
    ].join('\n'),
  },
  collaboration_navigation_and_sleep: {
    sectionId: 'collaboration_navigation_and_sleep',
    title: '协作递物、坐标行进、过门与过夜规则',
    relatedSections: ['modes_overview', 'safety_guardrails'],
    content: [
      '1. 定点行进（goto_position）：玩家报出坐标或地标时（可参考世界视野中的玩家最后已知位置）调用 goto_position 自动分段前往；寻路遇关着的木门/栅栏门支持受控开启，无门再脱坑。',
      '2. 物品递交与箱炉协作（drop_to_player / store_or_fetch_chest / smelt_item）：给玩家物资调 drop_to_player（递物后 accompany 与 forage 15 秒内不拾取）；需要存取箱子/木桶或协助熔炉烧炼时优先调用对应协作 Task，每次存取与取成品均含明确坐标与数量记录。',
      '3. 受控过门（actions.activateBlock）：仅可开关木门/铜门/栅栏门/活板门等；铁门需红石开关，右键无法直接打开（返回 redstone_only_door），开箱/炉请用 useChest / useFurnace。',
      '4. 入睡、照明与临时庇护所（sleep_in_bed / place_torches / build_temp_shelter）：在主世界夜晚或雷暴时可找未占用床入睡过夜；非主世界（如下界/末地）不额外前置拦床，按原生游戏机制处理；黄昏野外无严格封闭掩体时可调用 build_temp_shelter（半遮蔽或凹坑不会被误当已造小屋；需要跳过已有掩体强行建造可传 forceBuild: true）分层找床、合床、沿斜坡山壁挖洞（2x2x3 或陡坡紧凑 1x2x2）或用充足/少量建材（最少 13 方块或 4 原木即可封闭防怪）搭建临时避难小屋。',
      '5. 室内外门前跟随：玩家在室内或门后时按直线视线与遮蔽状态跟入，仅开启挡路可开门并保持敞开（不自动关门），遇铁门停止且不绕去翻墙翻屋顶。',
    ].join('\n'),
  },
};

const MC_PLAYBOOK_TOPICS = Object.values(MC_PLAYBOOK_SECTIONS).map((sec) => ({
  sectionId: sec.sectionId,
  title: sec.title,
  summary:
    sec.sectionId === 'modes_overview'
      ? '一次性行动、run_sequence 与空闲小动作插槽(mc_set_idle)'
      : sec.sectionId === 'safety_guardrails'
        ? '护他人归属物/高风险默认提醒+ignoreDanger:true放行、可选围栏与硬底线'
        : sec.sectionId === 'help_etiquette'
          ? 'mc_say/ui_say、口语体征、自然命名与补给不催问'
          : sec.sectionId === 'behavior_customization'
            ? 'fs_read/fs_edit 读改源码、mc_replace/reset 热替换'
            : sec.sectionId === 'survival_tools_and_crafting'
              ? '木镐->石剑斧锹->铁镐盾，选具合成存箱'
              : '分段goto/drop/chest/torches/过门过夜',
}));

export interface McPlaybookProviderOptions {
  readonly getRegistry?: (entityId: string) => McRegistryView | null;
}

/**
 * 构建 Minecraft 适配器只读玩法指引与游戏百科查询实现（`@wisp/play-api` `GamePlaybookProvider`）。
 * 索引常驻紧凑红线与 6 个按需章节，并支持通过 `search(entityId, query)` 自由检索配方、来源与机制百科。
 */
export function createMcPlaybookProvider(options?: McPlaybookProviderOptions): GamePlaybookProvider {
  const index: PlaybookIndex = {
    guardrails: MC_PLAYBOOK_GUARDRAILS,
    topics: MC_PLAYBOOK_TOPICS,
    suggestedSections: [
      'modes_overview',
      'safety_guardrails',
      'help_etiquette',
      'survival_tools_and_crafting',
    ],
  };
  return {
    getIndex(_entityId: string): PlaybookIndex {
      return index;
    },
    getSection(_entityId: string, sectionId: string): PlaybookSection | null {
      const normalized = sectionId.trim();
      return Object.hasOwn(MC_PLAYBOOK_SECTIONS, normalized)
        ? MC_PLAYBOOK_SECTIONS[normalized]!
        : null;
    },
    search(entityId: string, query: string) {
      const registry = options?.getRegistry?.(entityId) ?? null;
      return searchMcWiki(query, registry, MC_PLAYBOOK_SECTIONS);
    },
  };
}

/** `McGameAdapter` 默认静态玩法指引提供者（离线单测及无绑定回退共用）。 */
export const MC_PLAYBOOK_PROVIDER: GamePlaybookProvider = createMcPlaybookProvider();
