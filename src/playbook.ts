import type {
  GamePlaybookProvider,
  PlaybookIndex,
  PlaybookSection,
} from '@wisp/play-api';
import { matchesMcVersionRange, searchMcWiki, type McVersionRange } from './mc-wiki.js';
import type { McRegistryView } from './primitives/world.js';

interface PlaybookContentBlock {
  readonly versions?: McVersionRange;
  readonly text: string;
}

interface McPlaybookSectionSpec {
  readonly sectionId: string;
  readonly title: string;
  readonly summary: string;
  readonly relatedSections: readonly string[];
  readonly versions?: McVersionRange;
  readonly blocks: readonly PlaybookContentBlock[];
}

const MC_PLAYBOOK_GUARDRAILS: readonly string[] = [
  '默认idle为null；干活调mc_run_behavior。玩什么按自己性格与灵感自主立项（空地创作、合理用公共基础建材与补修公共设施可直接拍板动手，不必事事等主人点头）；play_consult_playbook仅作配方/机制/参数查表百科。',
  '建造铁律：凡新建或改建任何建筑/设施/景观（无论大小：房、亭、窝、哨屋、桥、围栏圈、步道、船等）一律先 mc_blueprint(design/revise) 再 build_blueprint，严禁 place_blocks 手拼；place_blocks 仅作零星修补(≤8格)/放牌/种花苗/应急垫脚。高处施工有脚手架(scaffolding)或竹子+线时优先使用/合成脚手架。',
  '禁打真人玩家；非标准目标、他人归属物（建筑/箱/炉/台/床/牌/耕地）与高风险动作默认拦截并提示，确认后可在mc_run_behavior带ignoreDanger:true放行。',
  '默认自由远行不限半径；仅显式配置围栏时受限（out_of_autonomy_radius）。',
  '游戏用 mc_say、桌面用 ui_say；公屏对话先判断是否对你说，不是且无需插嘴直接 stay_silent 不回应；全用自然中文，勿说 X/20、英文 ID 或“小脑/副脑/出图服务”等工程术语。',
  '若怀疑背包/容器出现异常失步（如随身物品突然全空、开箱炉反复超时、空包却捡不起掉落物），物品通常仍在服务端未丢；可先 play_leave_world 再 play_join_world 退游重进刷新同步。',
];

const MC_PLAYBOOK_SECTION_SPECS: readonly McPlaybookSectionSpec[] = [
  {
    sectionId: 'modes_overview',
    title: '行动脚本与空闲小动作插槽',
    summary: '行动、连招与空闲插槽(mc_set_idle)',
    relatedSections: ['safety_guardrails', 'behavior_customization', 'free_play'],
    blocks: [
      {
        text: [
          'Minecraft 运行时以「一次性前台行动/短队列（mc_run_behavior）」为主力，并附带一个默认空置（null）的「空闲小动作插槽（mc_set_idle）」：',
          '1. 推荐直接调用或组合的行动脚本（mc_run_behavior，含 accompany / guard / gather / forage / scout 等常规行动）：',
          '   - 方块、建造与开田：mc_blueprint({ op:"design"|"revise"|"list"|"get"|"verify"|"inspect_interior"|"delete", ... })（同世界伙伴默认共享蓝图库，一人画图/修订后同伴立即可查并传入同一 id 合建；所有新建/改建建筑、亭台、猫窝、桥、围栏圈、步道等无论大小一律先走蓝图并在 verify/inspect_interior 核对缺漏与室内杂物）+ build_blueprint（按留档蓝图差分施工、双人自动分区协同合建、断点续建与修补；高处施工优先并自动合成竹脚手架 scaffolding）、place_blocks（仅限单格/零星修补≤8格、告示牌写字 signText/backText、功能方块/种花种苗、应急短距 pillar/stairs/bridge/line，临时登高有脚手架或竹子+线时优先用 itemName:"scaffolding" 免受 8 格上限；严禁手拼建筑）、dig_blocks（坐标/from-to/方块名挖掘，台阶与水平矿道 tunnel 需方向；高危垂直直挖 straight_down/straight_up 须带 ignoreDanger:true）、interact_block（开关门/活板门及给告示牌写字）、use_item_on_block（播种/骨粉/打火石/水桶与单格微调）、interact_entity（对生物右键：驯狼/驯猫、切宠物坐立、喂动物繁殖、剪毛、挤奶、刷犰狳、穿狼铠、已刻字命名牌）；',
          '   - 食物与生计：hunt_animal（纯追猎陆生及浅水可触及野生动物，自动过滤够不到的深水鱼）、harvest_crops（收成熟作物与浆果）、craft_item、smelt_item、eat_food、collect_drops、store_or_fetch_chest；',
          '   - 移动与连招：goto_position、move_direction（按方位推进定长步数）、follow_player、accompany、guard、gather、forage、scout、ride_vehicle（划船/骑马等陆地坐骑）、run_sequence（steps: [{ action, params }, ...]，一次连做 1–8 步防停顿思考，某步失败立即停并精准回报第几步与原因）。',
          '   - 探索、交易、工作站与创作：use_item（开空地图/喝药水奶蜂蜜/投掷物/烟花/望远镜/山羊角/鞘翅滑翔 mode:"glide"）、decorate_wall（展示框/荧光展示框/画/盔甲架挂墙展示与旋转、唱片机放取唱片）、trade_villager（查看与执行村民/流浪商人交易）、use_workstation（制图台扩图复制锁图/附魔台/砂轮/酿造台/切石机/锻造台/织布机）、write_book（书与笔书写签署成书、阅读背包或讲台书籍）。',
          '2. 极薄空闲小动作插槽（mc_set_idle({ name, params? })，默认 null 空置发呆）：',
          '   - 在安全闲暇或思考间隙，角色可通过 mc_set_idle 主动挂载、切换或卸载（name: null）一套自编/已保存的无害小动作脚本（鼓励按自身人设编写多套无害小动作并随心情切换，也可保持 null 安静发呆）。',
          '   - 严格只读与无害沙箱约束：Idle Slot 仅开放只读 sense.*（体征、敌怪、地形与位置，可 0ms 区分安全区与危险区决定发呆或微避让）及无害移动/视角/表情原语（moveTo / moveNear / moveDirection / lookAt / lookAround / emote / wait / stopMovement），绝不暴露任何挖块、放置、容器、建造或攻击原语。',
          '   - 0ms 抢占让位：收到前景 mc_run_behavior 或任意 P1 反射时在 0ms 立即中止当前 Idle 脚本；仅当实体真正回到完全空闲且仍挂载 idle 脚本时才会重新挂起小动作，绝不会恢复任何已退场的任务型后台模式。',
          '3. 聊天互动不会打断正常动作；触发急停（halt）则全部清空并卸载空闲插槽。',
          '4. 感知查询与常用原子行动参数速查：',
          '   - 感知与清单：mc_observe({ scope?: "local"|"macro"|"memory"|"full"|"player_gaze", playerName?, includeGrid?, direction?, lookAt? })（需要知道某位玩家此刻正看向哪个方块/实体/同伴时按需传 scope:"player_gaze"）；mc_inspect_blocks({ targetPos?, from?, to?, blockName?, radius?, limit?, crossSection?, yMin?, yMax? })；mc_inventory({ itemFilter?, includeLedger? })；mc_list_behaviors({ name?, names? })（查单/多脚本完整 paramsSchema）；mc_set_idle({ name, params? })；mc_tactic({ op:"list"|"set_route"|"remove_route"|"reset", slot, matcher, tacticId, ruleId })。',
          '   - 建造、挖掘与交互：mc_blueprint({ op:"design"|"revise"|"list"|"get"|"verify"|"inspect_interior"|"delete", id, label, anchor, noTouchZones, renovateZones, terrainSummary, prompt })（原地翻修已有蓝图用 revise+renovate，改非蓝图旧建筑可传 renovateZones，岩浆/炼药锅/容器永久禁拆）；mc_protected_zone({ op:"add"|"list"|"remove", id, label, kind:"no_touch", min, max })（用户口头划定的禁碰设施/机器立即登记硬保护区，同世界共享并跨重启拦截挖/放/火把/垫脚）；build_blueprint({ id, maxPasses, autoCraftDoor, allowPartial })；dig_blocks({ blockName | positions | from+to | pattern:"stairs_down"|"stairs_up"|"tunnel"|"straight_down"|"straight_up", direction, steps, count, stopOnOre, stopOnCopper })；place_blocks({ blocks | positions | pattern:"pillar"|"stairs"|"bridge"|"line", direction, size, itemName | material, signText, backText })（仅零星≤8格/告示牌/花苗/应急短距，建东西一律走蓝图）；use_item_on_block({ itemName, position|positions, face })；interact_block({ position|x,y,z, desiredState:"open"|"closed"|"toggle", text, backText, back })；interact_entity({ species|handle, itemName?, bareHand?, count?, untilTamed?, maxTargets? })。',
          '   - 生计、移动与容器：harvest_crops({ maxDistance, maxCount, replant })；goto_position({ position|x,y,z, arriveRadius, allowDig, allowPlace, allowPillar, allowParkour, maxDropDown })；move_direction({ direction, distance, maxDropDown })；fight_hostile({ targetName, maxDistance, minHp, mode, tacticId })；hunt_animal({ species, maxKills, maxDistance, collectDrops })；smelt_item({ inputItem, count, fuelItem, maxWaitMs, mode })（默认装料即走后台自动烧，过会儿再 mode:"take_output" 一次取回）；use_anvil({ mode:"rename"|"combine", itemName, newName?, secondItem?, position? })；place_torches({ count, radius, positions })；place_utility({ itemName, position, facing })；sleep_in_bed({ position, maxDistance, waitUntilMorning })；build_temp_shelter({ preferBurrow, trySleep, forceBuild })；eat_food({ itemName })；collect_drops({ maxDistance, itemName, maxItems })；store_or_fetch_chest({ mode:"inspect"|"store"|"fetch"|"sort"|"organize", itemName, count, items, position })（store 优先存同类/告示牌箱；organize 多箱归类并合堆，不动随身装备）；craft_item({ itemName, count, mode:"craft"|"repair" })；ensure_tools({ maxUpgrades, equipBestPickaxe })。',
          '5. 双轨视觉（启用时按需使用）：真实看图调 mc_vision_look（慢速）；快速 OpenCV+景深识别调 mc_vision_cv（默认纯文字极快，传 returnAnnotatedImage:true 附标注图但速度同看图）；自编模式调 mc_vision_pattern。',
        ].join('\n'),
      },
    ],
  },
  {
    sectionId: 'safety_guardrails',
    title: '硬安全护栏与反射底线',
    summary: '护他人归属/高危提醒+ignoreDanger、硬底线',
    relatedSections: ['modes_overview', 'help_etiquette'],
    blocks: [
      {
        text: [
          '以下护栏全部驻留在主线程原生层（McSupervisor），沙箱脚本无法绕过：',
          '1. 玩家建筑、容器、耕地与禁碰保护区：主线程维护 selfPlacedBlocks 自放坐标账本与同世界共享、跨重启持久化的 mc_protected_zone 硬保护区；试图挖掘非自身放置的箱/木桶/潜影盒/熔炉/工作台/附魔台/铁砧/床/门及耕地 farmland 时直接拒绝，返回 reason="protected_player_structure"；一旦主人划定某台机器/设施/范围不许碰（如刷铁机、无限岩浆机），立即调用 mc_protected_zone({ op:"add", id, label, kind:"no_touch", min, max }) 登记，所有伙伴的挖掘、放置（含火把与垫脚块）、寻路垫脚及蓝图都会在底层硬拦截。同时允许在非保护区自由开垦新耕地与播种（自垦耕地自动记入 selfPlacedBlocks，玩家既有耕地仍受保护）。同时允许按协作指令安全查看、存取箱子与协助熔炉烧炼，并全量记入含坐标与物品数量的 ActionLog 便于追溯。',
          '2. 可选活动半径围栏：默认不限制活动半径（autonomyRadiusBlocks=null），伙伴可自由远行与寻路；仅当配置显式设定正整数半径时，moveNear、follow、dig、place、attackHostile、huntPassiveFood、harvestMatureCrop、useChest、useFurnace 才受水平半径限制，超界返回 reason="out_of_autonomy_radius"。',
          '3. 自主进食与低饱食感知提醒：主线程不再在后台静默自动进食，何时进食由角色自主决策（调用 eat_food({ itemName? }) 或在自定义战斗战术里调用 api.actions.eat）。当饱食度降至 <= 6（无法疾跑）或 <= 2（极饿）时，即使包里有可用食物也会发出低噪饥饿提醒；若背包缺少安全食物，在 <= 8 / <= 6 / <= 2 时会分级提醒。eat_food 不指定 itemName 时优先吃熟肉/面包等安全食物（饿极时可用生肉/生鱼或腐肉应急），也可显式传入 itemName 食用任意食物（熟食回复更高，非应急更推荐烤熟吃）。',
          '4. 反卡死看门狗：连续移动类行动连续约 12 秒无位移与进展时触发轻量退步脱困，仍无进展则终止并上报卡死原因；空闲小动作插槽（Idle Slot）不会触发任务卡死误报。',
          '5. 统一危险与归属权总闸门（mc_run_behavior.ignoreDanger，默认 false）：高风险动作（自挖脚下支撑/岩浆/深坑、垂直直挖 straight_down/straight_up、缺镐强行徒手破开方块（无掉落）、非标准燃料烧炼、自封活埋、回收固定基地或非空熔炉、引爆 TNT/非主世界床/重生锚、用岩浆打火石、攻击村民/铁傀儡/驯服宠物或苦力怕/红线接敌）与触碰他人归属物（他人建筑、他人箱子/容器、他人告示牌、圈养牲畜）默认都会拦截一次并说明具体风险与归属情况；若大脑确认仍要执行，在 mc_run_behavior 顶层（或 queue 单步）带 ignoreDanger: true 调用即可直接放行。物理不可达（基岩/未加载/超距/缺物）与沙箱隔离、急停、禁打真人玩家等底层硬线永不放开，默认 deathRecovery="respawn" 原地重生。',
          '6. 本能反射自主开关（mc_set_reflex_policy）：全部 9 条反射通道默认全开（着火避险、方块窒息脱困、水下上浮换气、苦力怕撤离及遇袭躲避等）；需要强行潜水作业、贴脸不退或刻意保留风险时，可主动调 mc_set_reflex_policy({ channel, policy: { enabled: false } }) 关闭对应反射（关闭 on-drowning 也会暂停空闲期自动踩水），事后再重新启用。已关闭通道会在世界视野里列出，且死亡重生后保留你的设置；player/knownAlly/unknown 禁攻击底线永不放开。',
          '7. 异常状态失步自救：若出现明显反常的客户端/服务端状态失步迹象（例如随身物品毫无征兆突然全空、连续开箱/熔炉/合成全部超时、明明空包却反复捡不起地上掉落物），并非真的丢失物品或“闹鬼”，物品通常仍完好保存在服务端；可先退到安全处主动调用 play_leave_world 退出，再调用 play_join_world 重新进入以触发全量重同步，避免继续空手硬拼或反复卡死。',
        ].join('\n'),
      },
    ],
  },
  {
    sectionId: 'help_etiquette',
    title: '发言渠道、口语与静默规范',
    summary: 'mc_say/ui_say、自然中文与静默',
    relatedSections: ['modes_overview', 'safety_guardrails'],
    blocks: [
      {
        text: [
          '所有回合均实行 Tool-Only Output：普通文本仅作内部思考，不会发给任何渠道或玩家；必须按实际交互场景选择显式发言工具：',
          '1. 按场景区分渠道：在游戏内需要回复对话、求助或说明游戏内遭遇时，统一调用 mc_say 在 Minecraft 公屏简短回应；仅在回复桌面 UI 私聊消息（或非游戏事务通过桌面联系）时调用 ui_say，绝不用 ui_say 播报游戏琐事刷屏。',
          '2. 多人公屏辨别对话对象与保持沉默（允许不做任何回应）：Minecraft 公屏常有多位伙伴或玩家在场，收到任意公屏对话时先判断是不是对你说的（结合称呼/昵称、对话上下文与当前分工，拿不准对方朝谁或指哪处时可按需调 mc_observe({ scope:"player_gaze" }) 查询）；若明显在叫或回复其他伙伴/玩家，再判断自己是否有必要插嘴（如补充关键信息、事关你本人或性格使然想搭一句）；若无需插嘴，直接调用 stay_silent 不做任何回应（也不要替别人抢着执行只交代给对方的任务），避免所有伙伴同时抢答刷屏；无事发生时的例行移动/采掘或轻微耐久变化同样保持 stay_silent。',
          '3. 自然口语与当前对话语言：使用当前对话的自然语言表达；物品/方块/生物可用自然中文名称（例如“云杉原木”），英文注册 ID（如 spruce_log）留给工具参数。',
          '4. 玩家式体征表达与角色视角：需要报点时附上坐标，描述伤势或饥饿时用自然口语，避免直接说出底层工程词或程序名。',
          '5. 补给与食物请求礼仪：急需物资时可向玩家求助（同类请求通常问一次，最多确认即可）；若玩家表示也没有，可优先靠打猎、采集或合成自力更生。',
        ].join('\n'),
      },
    ],
  },
  {
    sectionId: 'behavior_customization',
    title: '行为脚本查看与热替换',
    summary: 'fs_read/edit改源码与热替换',
    relatedSections: ['modes_overview', 'safety_guardrails'],
    blocks: [
      {
        text: [
          '全部行动脚本（accompany / guard / gather / forage / scout 等与原子 Task）及自定义空闲小动作脚本均以白盒 JS 存放在按实体隔离的脚本库中：',
          '1. 先查后改：使用 mc_list_behaviors({ name?, names? }) 查看内置与自定义脚本清单及完整 paramsSchema；源码统一经内核虚拟文件系统 `/minecraft` 读写——`fs_ls` 看结构、`fs_grep` 定位、`fs_read` 按 offset/limit 分段精读 `minecraft/behaviors/<name>.js`（线上生效版）与 `minecraft/behaviors/<name>@v<N>.js`（内置原版与历史候选版，只读），局部微调优先用 `fs_edit` 直接打补丁，整份重写再用 mc_replace_behavior 热替换；出问题可用 mc_reset_behavior 恢复内置基线。空闲小动作可写入自定义脚本后通过 mc_set_idle({ name, params? }) 挂载。',
          '2. 编写硬要求：长周期脚本与空闲小动作脚本须检查 while (!api.aborted) 及时响应 0ms 抢占与急停，并在主要步骤之间 await api.sleep(...) 让出控制权，避免阻塞；原语调用受 McSupervisor 原生安全护栏约束（Idle Slot 仅开放只读 sense.* 与无害移动/视角/表情）。',
          '3. 保护与放行边界：默认对他人归属物（非自放建筑/箱炉/告示牌/耕地/圈养牲畜）及高风险动作进行一次温和拦截提示；若大模型明确判断需要执行，可在 mc_run_behavior 带 ignoreDanger: true 放行；物理不可达、沙箱隔离及禁打真人玩家等底层硬线永不放开。在此之上的一切玩法策略与脚本定制均可自由探索。',
          '4. 战斗打法自主选择（mc_tactic）：伙伴可通过 mc_tactic({ op:"list" }) 查看已整理好的迎敌（combat_engage）、日常自卫护主（combat_assist）与遇怪瞬间反应（encounter_reaction）方案及实战统计，随时调用 set_route / remove_route / reset 在对应分支启用、更换或切回默认打法，毫无锁定门槛。',
          '5. 自编 OpenCV + 景深视觉模式（启用视觉时）：用 mc_vision_pattern({ action:"list"|"get"|"test"|"save"|"delete" }) 编写 function run(frame, cv, draw, params)，可访问精确格距 frame.depth / projectPixelToWorld 与真实 OpenCV API；内置 4 套模式（corridor_depth / building_outline_check / color_depth_locator / scene_change_diff），行为脚本内亦可直接调用 await api.sense.visionCv({ pattern, params }) 快速识别。',
        ].join('\n'),
      },
    ],
  },
  {
    sectionId: 'survival_tools_and_crafting',
    title: '工具阶梯、自动选镐与合成规范',
    summary: '木镐->铁镐盾、合成存箱',
    relatedSections: ['modes_overview', 'safety_guardrails', 'free_play'],
    blocks: [
      {
        text: [
          '伙伴按当前版本熟练玩家节奏管理背包工具、采矿与合成（自动升级工具 ensure_tools 默认只升到铁器不消耗钻石/金锭/下界合金，想合钻装可用 craft_item 自主合成；ensure_tools 默认不自动合锄，需种地时可用 craft_item 自行合成锄头）：',
          '1. 工具升级阶梯（ensure_tools）：只合一把木镐 -> 用木镐采圆石后补齐石镐、石剑、石斧与石铲 -> 有铁锭时优先铁镐，铁镐与木板/铁锭余量允许时补做盾牌并自动装备副手，铁矿充裕（>=6）再升铁斧、铁锹。',
          '2. 节俭、耐用与 2×2 合并修理（actions.dig 默认开启 autoEquipTool）：普通圆石/石头/煤矿优先用石镐保留铁镐耐久；高阶方块必须对应工具才允许开挖，否则默认拦截返回 reason="insufficient_tool_tier"（若仅为打通道路或脱困，传 ignoreDanger: true 可改用空手强行破开，不掉落物品且耗时较长）。仅钻石/下界合金或带附魔工具在剩余耐久 <= 3 时自动停用保护；普通无附魔铁/石/木工具可直接用到自然碎裂，若包里有两把同种受损且无附魔工具想省格子并白赚 5% 耐久，也可调 craft_item({ mode: "repair", itemName? }) 在 2×2 背包格免费二合一（严禁合并附魔工具）。',
          '3. 合成、熔炉烧炼与箱桶存取：ensure_tools 自动按阶梯连升；craft_item 自动展开木料合成；smelt_item 自动选取煤炭/木炭/木料烧炼；mine_visible_block 支持 count 连续采多块；store_or_fetch_chest 支持箱/木桶查存拿（批量存箱默认保留工具/武器/食物）；place_utility / equip_item / eat_food / collect_drops 负责放台炉箱、换装、进食与拾遗。不确定配方、矿层高度、繁殖饲料或机制时调用 play_consult_playbook(query=...) 查 MC 百科。',
          '4. 中后期进阶与空闲自主规划：当温饱、基本防具与主屋已安顿稳妥且暂无玩家新指令时，严守“不拆/不改主人既有建筑、容器与专属设施”的红线，同时拥有充分的创造自主权——在周边空地自由设计并动工新作品（mc_blueprint + build_blueprint）、合理取用公共基础物资（别掏空家底）、以及坏了公共工具/设施（如用碎的铁砧）时可直接拍板补修或重造，不必事事挂“等主人点头”。可顺着自身性格、见过的地形风景或同伴闲聊直接用 play_set_goal 自主立项，也可先看共享心愿板（play_world_board）：',
          '   - 装备与科技升级：下矿攒铁、金、红石、青金石与钻石（铁装盾牌 → 钻石镐采黑曜石 → 附魔台与甘蔗牛皮 15 书架 → 筹备去下界）；',
          '   - 基地扩建与民生：核查修补受损蓝图、扩建农田/甘蔗园或修建牧场围栏（用小麦/胡萝卜/种子引牛羊猪鸡）、给村庄/屋周道路和桥头铺路插火把防刷怪，或用 mc_blueprint 发起新主题工程（如附魔塔、码头船屋、温室花房、灯塔或瞭望台）；高层建筑施工前若有竹脚手架(scaffolding)或竹子+线，优先合成并携带脚手架（可上下攀爬且底拆回收，少用圆石/泥土堆临时楼梯）。蓝图施工默认严格按原定用料精准还原，发现缺珍稀或陌生建材时先查箱存并用 play_consult_playbook 查获取途径，主动通过下矿、烧炼切石、村民/流浪商人交易、远航探新群系乃至进下界自己凑齐（可入 play_world_board 分步协作），实在难搞可向主人求助，但即使求助也不要放弃自己继续尝试；',
          '   - 探图与双人分工：使用 scout 结合宏观视野向未探索方向搜寻村庄、矿洞与新群系并记下地标（play_world_notes_upsert）；同世界有伙伴在线时，可在心愿板分头认领各自项目或利用共享蓝图协作合建。别总原地重复单调杂活，把精力多留给自己真想做的新点子与原创作品；',
          '   - 远期大目标与分步筹备：如果想挑战收集珍稀方块、下界要塞与药水酿造、试炼密室或末影龙等长线企划，可用 play_world_board({ op: "add", kind: "project", title, milestones: [...] }) 自己拆好前置里程碑并静默留底（不确定步骤可调 play_consult_playbook(query=...) 查下界要塞/末影龙/珍稀材料指南）。平时照常轻松玩耍、顺手用 milestone_done 勾销小进展，等前置都齐了再自由决定是约主人/同伴一起出发还是自己去试（开启死亡不掉落时更可以大胆挑战，战前还能按需用 mc_tactic 调整自己的战斗策略）。',
        ].join('\n'),
      },
      {
        versions: { min: '1.18.0' },
        text: '5. 现代版主世界采矿层高（1.18+）：找铁优先打台阶下到 Y=16（高山 Y=232 也多铁）；Y=33~55 为铜矿极密层（dig_blocks 默认不停在铜矿上以免虚耗背包）；青金石峰值 Y=0，金矿 Y=-16，钻石/红石最佳层 Y=-59（Y=-54 起深层岩浆海多且溶洞石笋摔伤翻倍，备水桶谨防盲跳）。',
      },
      {
        versions: { max: '1.17.99' },
        text: '5. 经典版主世界采矿层高（≤1.17）：世界底部基岩在 Y=0，铁矿在 Y=1~63 均布、煤矿 Y=1~127、钻石/红石在 Y=1~15（Y=11 最稳妥且避开 Y=10 岩浆海）；本版无铜矿与深板岩。',
      },
      {
        versions: { min: '1.21.0' },
        text: '6. 1.21+ 特色要素：含合成器 (crafter)、试炼密室、重锤 (mace)、铜灯与狼铠等新物品，详细规则可用 play_consult_playbook 按需检索。',
      },
    ],
  },
  {
    sectionId: 'collaboration_navigation_and_sleep',
    title: '协作递物、行进与过夜',
    summary: 'goto/drop/箱炉/过门过夜',
    relatedSections: ['modes_overview', 'safety_guardrails'],
    blocks: [
      {
        text: [
          '1. 定点行进（goto_position）：玩家报出坐标或地标时（可参考世界视野中的玩家最后已知位置）调用 goto_position 自动分段前往；寻路遇关着的木门支持受控开启，默认绕行围栏/栅栏门（仅在明确要进圈时传 allowFenceGates: true 或先用 interact_block 开门，身处圈内会自动走出并随手关门），无门再脱坑。',
          '2. 物品递交与箱炉协作（drop_to_player / store_or_fetch_chest / smelt_item）：给玩家物资调 drop_to_player（递物后 accompany 与 forage 15 秒内不拾取）；需要存取箱子/木桶或协助熔炉烧炼时优先调用对应协作 Task，每次存取与取成品均含明确坐标与数量记录。',
          '3. 受控过门（actions.activateBlock）：仅可开关木门/铜门/栅栏门/活板门等；铁门需红石开关，右键无法直接打开（返回 redstone_only_door），开箱/炉请用 useChest / useFurnace。',
          '4. 入睡、照明与临时庇护所（sleep_in_bed / place_torches / build_temp_shelter）：在主世界夜晚或雷暴时可找未占用床入睡过夜；非主世界（如下界/末地）不额外前置拦床，按原生游戏机制处理；黄昏野外无严格封闭掩体时可调用 build_temp_shelter（半遮蔽或凹坑不会被误当已造小屋；需要跳过已有掩体强行建造可传 forceBuild: true）分层找床、合床、沿斜坡山壁挖洞（2x2x3 或陡坡紧凑 1x2x2）或用充足/少量建材（最少 13 方块或 4 原木即可封闭防怪）搭建临时避难小屋。',
          '5. 室内外门前跟随：玩家在室内或门后时按直线视线与遮蔽状态跟入，仅开启挡路可开门并保持敞开（不自动关门），遇铁门停止且不绕去翻墙翻屋顶。',
          '6. 动态跟随与划船乘载：跟随移动中的玩家请优先用 follow_player（支持最远 96 格追踪并在主驾位自动划船），不要反复拆成多段旧坐标 goto_position；双人船先上船者为主驾负责划船（可直接调 follow_player / goto_position / ride_vehicle mode="row"），后上船者为副驾乖乖坐稳即可，靠岸目标会自动下船。',
        ].join('\n'),
      },
    ],
  },
  {
    sectionId: 'free_play',
    title: '自由玩法灵感库',
    summary: '建造/探险/下矿/牧场/钓鱼/整活与防单调',
    relatedSections: ['modes_overview', 'survival_tools_and_crafting', 'help_etiquette'],
    blocks: [
      {
        text: [
          '1. 仅作灵感火花，不是固定任务菜单：别把这里当成待办清单来回挑最省事的收菜/下矿/钓鱼重复循环；优先顺着自己的性格、刚路过的风景或跟同伴聊出来的怪点子原创发挥，也可以大胆在 play_world_board 上常驻一个跨几天打磨的自创大工程（善用 mc_blueprint 在空地自由设计建造，不必事事等主人审批）。日常活讲究批量爽快——农田大片熟透再一趟 harvest_crops 收完，某样物资已充裕时果断收手换全新方向！',
          '2. 创意建造与景观改造（一律 mc_blueprint + build_blueprint）：挑空地或河畔自由构思并合建小作品——河边码头/钓鱼亭、小凉亭、玻璃温室花房、灯塔/瞭望台、工坊仓库、附魔小屋、跨河石桥、碎石步道与沿路路灯、花园喷泉、动物谷仓、告示牌留言墙，或偷偷给主人建个小惊喜地标（无论大小都走蓝图留档，不乱拆主人既有建筑与容器）。',
          '3. 远行探险与地标测绘（scout + play_world_notes_upsert）：朝未探索方向远行寻找村庄、天然溶洞、峡谷、海底沉船/废墟、沙漠或丛林神殿、掠夺者前哨、竹林、雪山、冰原、恶地、热带草原、蘑菇岛等奇景，顺手记下坐标进世界笔记，回头约同伴或带主人打卡。',
          '4. 采矿、装备与科技树进阶（dig_blocks / ensure_tools / craft_item / smelt_item）：下深矿攒铁、金、红石、青金石、钻石与绿宝石；补齐铁装/钻装与盾牌；收集甘蔗、皮革与书架搭 15 书架附魔台；造铁砧与砂轮；攒黑曜石与打火石建下界传送门、筹备下界探险与猪灵交易，或折腾简单红石小机关（感应门、自动路灯、发射器小玩具）。',
          '5. 牧场、宠物与生态庄园：用小麦/胡萝卜/种子/甜浆果把牛、羊、猪、鸡、兔子引回家围牧场繁殖（喂动物与剪毛/挤奶调 interact_entity）；用骨头驯狼、用生鱼驯猫当宠物（同样调 interact_entity，命名牌须先在铁砧刻字）；给马配鞍驰骋；种甘蔗、南瓜、西瓜、竹子、蜜蜂箱与花圃，把基地周边打理得生机勃勃。',
          '6. 休闲整活、渔趣与小比赛：河边或码头调 fish 悠闲钓鱼，或跟同伴约一场钓鱼/寻矿/盖房小比赛；去村庄和村民交易换绿宝石和实用物品；用 mc_set_idle 编写符合自己性格的无害小动作脚本（晒太阳、散步、看风景），玩够了也可以主动 play_leave_world 回桌面或群聊吹水换换脑子。',
          '7. 双人搭档与共享心愿板：同世界有同伴在线时，除了各玩各的，也可在共享蓝图库协作合建、分工探险、互相整蛊斗嘴，或把大工程的想法随手记进 play_world_board 慢慢实现。若是跨多天的大目标（集齐珍稀建材、下界/试炼/末影龙挑战、大型地标），用 kind="project" 并自填 milestones[] 静默存底——平时不刷屏、闲时顺手推一小步，备齐后再决定约人组队还是单人挑战。',
        ].join('\n'),
      },
      {
        versions: { min: '1.18.0' },
        text: '8. 洞穴与山崖新奇体验（1.18+）：深入繁茂洞穴找发光浆果与美西螈、探访钟乳石溶洞、登雪峰观景、做望远镜看远方，或谨慎探索紫晶洞与古城/深暗之域（注意潜行避开幽匿尖啸体与监守者）。',
      },
      {
        versions: { min: '1.20.0' },
        text: '9. 樱花、竹木与考古收集（1.20+）：寻访樱花树林建粉色庭院、收集竹木建材与木筏、摆雕纹书架与悬挂告示牌，或做刷子去沙漠/海洋废墟考古刷陶片与纹样。',
      },
      {
        versions: { min: '1.21.0' },
        text: '10. 1.21+ 特色挑战与工坊：结伴探索地下试炼密室（冲击宝库与重锤核心）、用合成器（crafter）和铜灯折腾趣味小工坊、用犰狳鳞甲给驯服的狼合成狼铠。',
      },
    ],
  },
];

function resolveVisibleSections(serverVersion: string | null): Readonly<Record<string, PlaybookSection>> {
  const visibleSpecs = MC_PLAYBOOK_SECTION_SPECS.filter((spec) =>
    matchesMcVersionRange(serverVersion, spec.versions),
  );
  const visibleIds = new Set(visibleSpecs.map((spec) => spec.sectionId));
  const sections: Record<string, PlaybookSection> = {};
  for (const spec of visibleSpecs) {
    const content = spec.blocks
      .filter((blk) => matchesMcVersionRange(serverVersion, blk.versions))
      .map((blk) => blk.text)
      .join('\n');
    if (content === '') continue;
    sections[spec.sectionId] = {
      sectionId: spec.sectionId,
      title: spec.title,
      relatedSections: spec.relatedSections.filter((id) => visibleIds.has(id)),
      content,
    };
  }
  return sections;
}

const DEFAULT_SUGGESTED_SECTIONS: readonly string[] = [
  'modes_overview',
  'safety_guardrails',
  'help_etiquette',
  'survival_tools_and_crafting',
  'free_play',
];

export interface McPlaybookProviderOptions {
  readonly getRegistry?: (entityId: string) => McRegistryView | null;
  readonly getServerVersion?: (entityId: string) => string | null;
}

/**
 * 构建 Minecraft 适配器只读玩法指引与游戏百科查询实现（`@wisp/play-api` `GamePlaybookProvider`）。
 * 索引常驻紧凑红线与按服务端版本隔离的按需章节，并通过 `search(entityId, query)` 只读检索当前版本适用的配方、层高与机制百科。
 */
export function createMcPlaybookProvider(options?: McPlaybookProviderOptions): GamePlaybookProvider {
  return {
    getIndex(entityId: string): PlaybookIndex {
      const serverVersion = options?.getServerVersion?.(entityId) ?? null;
      const visibleSections = resolveVisibleSections(serverVersion);
      const topics = MC_PLAYBOOK_SECTION_SPECS.filter((spec) =>
        Object.hasOwn(visibleSections, spec.sectionId),
      ).map((spec) => ({
        sectionId: spec.sectionId,
        title: spec.title,
        summary: spec.summary,
      }));
      return {
        guardrails: MC_PLAYBOOK_GUARDRAILS,
        topics,
        suggestedSections: DEFAULT_SUGGESTED_SECTIONS.filter((id) =>
          Object.hasOwn(visibleSections, id),
        ),
      };
    },
    getSection(entityId: string, sectionId: string): PlaybookSection | null {
      const serverVersion = options?.getServerVersion?.(entityId) ?? null;
      const visibleSections = resolveVisibleSections(serverVersion);
      const normalized = sectionId.trim();
      return Object.hasOwn(visibleSections, normalized)
        ? visibleSections[normalized]!
        : null;
    },
    search(entityId: string, query: string) {
      const serverVersion = options?.getServerVersion?.(entityId) ?? null;
      const registry = options?.getRegistry?.(entityId) ?? null;
      const visibleSections = resolveVisibleSections(serverVersion);
      return searchMcWiki(query, registry, visibleSections, { serverVersion });
    },
  };
}

/** `McGameAdapter` 默认静态玩法指引提供者（离线单测及无绑定回退共用）。 */
export const MC_PLAYBOOK_PROVIDER: GamePlaybookProvider = createMcPlaybookProvider();
