# 宣彤市建筑数据与设施选址

用于在画普通道路前预留地块。全城以 `content/` 中已有的设施和交通关系为基准。本表是选型资料，不能直接当作存档已安装资产、已建清单或已核准的选址。项目中文简称仅供检索。

**资产对照是必做步骤。** 建筑或扩建先运行 `python tools/plan.py assets --query ... --sized`，记下真实 `assetId` 与 `widthCells×depthCells`；只是通用占位时必须写「占位、未对照」，不能据此定街坊。道路先按 [WORKBENCH_V2_PRD §3.1](WORKBENCH_V2_PRD.md) 的实测路幅档位（16m≈2车道 / 24m≈4车道 / 32m≈6车道 / 40m≈8车道）选档，再用 `python tools/plan.py networks --kind road --min-width ... --lanes ...` 查具体 road prefab（`core:RoadPrefab:<name>`、派生 `widthM`、车道/单双向、限速、可区划、桥）。路网资产范围与口径见 [路网资产导出](CS2_NETWORK_ASSETS.md)；完整核对顺序与 2026-12-18 的核验记录见 [资产对照记录](CS2_ASSET_CHECKS.md)。

## 0. 规划工具自动核对建筑占地

由 Agent 负责查资料、留地、试排和说明冲突。玩家在游戏里决定最终建筑，不用先选资产或填写尺寸。试排采用的建筑是估算用地的参照，不会写入规划或限制游戏选择。资料优先级为本存档实测、当前安装资源、社区参考。

- [核心资源](../data/cs2-assets/cs2-core.json) 从本机 Cities2_Data/resources.assets 读取，关联 globalgamemanagers.assets 的脚本类型、内容前置条件、分区及简中名称。本机版本记录 1.7.0f1。3,925 条建筑与 238 条扩建定义，其中 3,397 条生长建筑带分区。Game 表示未发现直接内容前置条件，也包括免费更新。核心文件还包含 BridgesAndPorts、ParkAdventures、DowntownMarketSet、LandmarkBuildings、SanFranciscoSet 等。
- [独立包](../data/cs2-assets/buildings.json) 按安装文件及官方账号的 9 个地区包扫描。范围另对照 [官方扩展目录](https://www.paradoxinteractive.com/games/cities-skylines-ii/add-ons) 与 [官方地区包](https://www.paradoxinteractive.com/games/cities-skylines-ii/modding/cities-skylines-ii-region-packs)。索引按 BuildingPrefab、BuildingExtensionPrefab 计数，含楼型、等级、附属及内部定义。电台、普通模型、材质和道路附件不计作建筑。安装文件存在不保证存档启用、可独立摆放或已解锁。
- 复合设施按多个实物分别检查，另做联合排布。无尺寸的扩建保留未知，不套用主体尺寸。独立建筑的矩形也不含场坪、站前集散、升级和道路退距。详见下方项目清单。

### 后端命令

~~~powershell
python tools/plan.py sites --phase 3
python tools/plan.py audit --proposal <id> --json
python tools/plan.py assets --query 医院 --sized
python tools/plan.py assets --pack "China Pack" --limit 20 --offset 0
python tools/plan.py networks --kind road --min-width 15 --max-width 17 --lanes 2 --zoning
python tools/plan.py site --id FAC_MED3 --asset core:BuildingPrefab:Hospital01 --setback 8
python tools/extract_game_buildings.py "<游戏目录>\Cities2_Data" --out .plan/tmp/core-check.json
~~~

批量 sites 默认按各设施启用阶段核对 P1–P3。工具依据 facility_fit.py 的 PROXIES 自动匹配参考建筑。stopReview、greenSpaceReview、hubReview、logisticsReview、utilityReview 分别提示站点、绿地、枢纽、物流和市政专项复核。unmapped 为暂未映射的其他点位。noClearCandidate 表示至少一个参考建筑没有通过初筛的摆法，screened 为零表示所试道路没有满足长度条件的位置。jointLayoutNeeded 表示多个建筑分别有候选、仍需联合试排。candidateOnly 仅说明存在初筛候选。若参照物没有候选，工具会在已配置的同类资产中试排其他尺寸，结果列在 alternatives。只用于判断是否应扩大用地或改变入口，不能自动替换容量、服务等级和风格。新提案自动比较前后结果，差异写入 Soft Audit 和 JSON 的 siteChanges。

单点 site 从设施到道路中心线的投影出发，沿路前后 0、32、64、96 米，在两侧分别用长边和短边临街，剔除超出道路长度的样本。路幅边缘起算，setback 为额外退距米数。corners 前两点是假设临街面。初筛检查地形栅格、水深、保护范围与地面道路或绿道重叠。高架和隧道、铁路和地铁、其他设施点、用地街区另列交叠清单。零初筛冲突仍要复核地块、入口、建筑高差、净空、轨道、扩建和实际吸附。使用 carto-20261214 地形，后续整地单列。

核心索引提取器适用于本次检查的 Unity 2022 序列化格式 22。按脚本类型、字段范围和已知建筑尺寸校验，仅留名称、分类、引用和尺寸等元数据。更新后先比对差异，字段布局变化时重新标定。

## 1. 社区早期参考（仅补缺）

下表尺寸来自社区的 [建筑占地表](https://steamah.com/cities-skylines-ii-building-footprint-sizes-guide/) 及 [Steam 原指南](https://steamcommunity.com/sharedfiles/filedetails/?id=3062661544)，两者可能同源。均为早期版本参考，未在本存档实测。单位为格，按项目每格 8 米换算，两个方向需在游戏中核对临街面。未包含外接道路、轨道、额外场坪、扩建和高差处理。游戏版本、DLC 和模组不同可能有差异。

| 功能 | 资产检索名 | 格 | 米 | 选址与预留 |
|---|---|---:|---:|---|
| 观景塔 | Observation Tower | 19×14 | 152×112 | 公共观景面，避开山体保护范围 |
| 摩天轮 | Ferris Wheel | 20×16 | 160×128 | 滨水步行节点，保留连续岸线 |
| 美术馆 | National Gallery of Art | 42×18 | 336×144 | 核对版本与解锁，预留文化广场 |
| 市政厅 | City Hall | 16×20 | 128×160 | 广场主入口与后勤分开 |
| 诊所 | Medical Clinic | 11×6 | 88×48 | 社区主街，核对侧翼扩建 |
| 医院 | Hospital | 23×10 | 184×80 | 急诊通道和公交落客分离 |
| 小型消防 | Fire House | 5×5 | 40×40 | 查单行与掉头距离 |
| 消防站 | Fire Station | 14×18 | 112×144 | 支道出车，避开排队路段 |
| 警察局 | Police Station | 12×7 | 96×56 | 核对分隔带与辖区出警路径 |
| 小学 | Elementary School | 18×8 | 144×64 | 慢行通学与侧街接送 |
| 中学 | High School | 22×16 | 176×128 | 体育场另核 |
| 大学 | University | 40×28 | 320×224 | 校园组团，校门连接公交与骑行 |
| 变电站 | Transformer Substation | 6×7 | 48×56 | 预留线路走廊与检修入口 |
| 燃气电厂 | Gas Power Plant | 27×37 | 216×296 | 核对燃料运输、外送线路与邻近住区 |
| 地下水泵站 | Groundwater Pumping Station | 6×6 | 48×48 | 查地下水源和污染 |
| 岸边泵站 | Water Pumping Station | 4×6 | 32×48 | 核对岸坡、取水方向与步道绕行 |
| 污水处理厂 | Wastewater Treatment Plant | 12×10 | 96×80 | 另核处理模块、管网和排放点 |
| 回收中心 | Recycling Center | 22×18 | 176×144 | 垃圾车进出、排队和仓储 |
| 焚烧厂 | Incineration Plant | 25×27 | 200×216 | 结合风向、工业服务路及发电外送 |
| 邮局 | Post Office | 10×8 | 80×64 | 车库、装卸与步行入口 |
| 电信塔 | Telecom Tower | 7×7 | 56×56 | 复核覆盖、山脊景观与维护道路 |
| 服务器场 | Server Farm | 24×18 | 192×144 | 核对电力和服务接口 |
| 公交总站 | Bus Station | 13×13 | 104×104 | 站台、折返及站前行人流线 |
| 公交车场 | Bus Depot | 18×9 | 144×72 | 出入库路径，另留车库 |
| 电车车场 | Tram Depot | 19×17 | 152×136 | 接轨半径、出入库与正线冲突 |
| 客运火车站 | Train Station | 25×14 | 200×112 | 两端道岔和站前集散另留 |
| 铁路车场 | Rail Yard | 45×28 | 360×224 | 咽喉区、进出线与周边地形 |
| 地面地铁站 | Overground Subway Station | 21×6 | 168×48 | 正线、折返与换乘通道 |
| 地下地铁站 | Underground Subway Station | 3×2 | 24×16 | 仅作地表参考，另核地下站体、区间与埋深 |
| 地铁车场 | Subway Yard | 44×20 | 352×160 | 接轨、检修及扩建 |

[官方城市服务说明](https://www.paradoxinteractive.com/games/cities-skylines-ii/features/city-services-districts-policies)区分地块内扩建和附属建筑。按选定升级逐项试放，不能统一加一个退距代替。[现代建筑包](https://www.paradoxinteractive.com/games/cities-skylines-ii/add-ons/cities-skylines-ii-modern-architecture)另有现代医院、社区小学、消防及通信设施，未确认启用前只列为备选，不沿用同类基础资产尺寸。

## 2. 从设施点到可施工地块

1. **全城查缺口**。按阶段核对既有设施、交通场站和服务需求。结合可达时间、服务容量、实际覆盖和预计增长判断增设时机。地标校核视廊与公共空间，环卫、电力、通信和水务核对资源、管线、环境影响与车行通道。跨区服务可共用，不能按区平均摊派。
2. **画用地**。以原点位和道路引用为起点，在片区草案叠加可旋转的资产轮廓、扩建用地、入口、站前广场或作业场、工程边坡和管线。核对道路边缘、建筑四角高差、保护区、周边划格、慢行连续性及施工顺序。地块进深可超过六格。消警合设、综合换乘等复合点按多个实物试排，分别算面积。
3. **分清证据**。每个选型记录游戏版本、资产名或 ID、来源包、格数、朝向、升级、接入侧和证据。社区表用于预留。Carto 建筑轮廓与 POI 可辅助定位，不能独自证明可放置边界。当前存档实机试放或同版本资产定义核实后，才标记相应字段已验证。遇到冲突保留不同版本，列明待核项及替代用地。
4. **交付选址**。针对每个大设施给出推荐位置、为何选这里、使用哪条道路、怎么摆、分期和余地。受限时给替代地块及代价。交通和服务指标标明是设计目标、几何估算还是游戏观测。具体规范引用须写适用条件和来源。详细结果先放片区提案附件，正式点位或用地变更仍走 propose、审图、确认、apply。

## 3. 先复核的项目

| 现有点位 | 需要确认的空间关系 |
|---|---|
| 宣彤站 `FAC_S2_CENTRAL` | 保留现点 [455,782]、铁路 RL_S1 和道路 AR_S2_STA。P2 试排站房、两端轨道、站前广场、公交折返和 T1 接驳。预留 P3 地铁 2 号线与宣铁 S2 线、P4 地铁 1 号线、P5 地铁 3 号线的换乘与施工空间。先检查远期叠合，再画附近街廓。 |
| 市中心医院 `FAC_MED3` | 先试排医院主体和扩建，模拟从支道到急诊入口的转向，校核步行到站、后勤与周边坡差。 |
| 老城消警 `FAC_SAF1` | 核查现有消防与警务各自的实体和出车方向，避免按一个小型消防地块估算合设需求。 |
| 双山电信塔 `FAC_UT7` | 核对实建资产、服务缺口、维护通道与双山保护核心区，不能为追求高点侵入保护范围。 |

以上为复核任务，尚未完成场地试放。公交站牌、公交总站、停保场分别处理。地铁终点还须核对折返、存车和换乘，不默认套用地铁车场。

## 4. 占地冲突清单（基线 482e8f5b359c，P1–P3）

2026-12-18 本地资源核对共 9,523 条定义，其中 9,007 条有宽深，516 条扩建没有独立格数。地区包 4,851 条，独立 DLC 和免费更新 509 条，核心资源 4,163 条。独立包按来源复读 5,360 条通过。ParkAdventures 独立 Prefabs.cok 是空文件，核心资源中另有 99 条带对应前置条件的定义。14 条独立包记录的名称后缀与实际尺寸不同，采用字段值。例如德国小学 GER_ElementarySchool01_7x7 实为 9×9 格，照名字留地会少 16 米宽和 16 米深。

按设施启用期核对 86 个点，50 个点有默认参照物。33 个出现初筛候选，4 个仍需联合试排，13 个参照物无可用候选。以下是规划侧复核次序，不能直接认定游戏里放不下。另有 13 个站点、12 个绿地、5 个市政、3 个物流和 1 个枢纽另走专项检查，杏林园、听涛街两个社区服务中心待明确实物构成。

| 处理方式 | 涉及设施 | 设计动作 |
|---|---|---|
| 先保交通骨架 | 宣彤站、宣彤西站预留 | 按正线和站台定向，保留换乘、折返、站场与远期工程空间。当前试排不能替代枢纽专项。 |
| 先保整块用地 | 福利局与中央银行、静安公墓与火葬场、西北垃圾回收与焚烧发电厂、宣彤医科大学 | 复核完整设施构成与后勤通道。部分焚烧厂候选触水。复合点的一栋建筑即使能放下，也不能代表整个设施。 |
| 先核对接入道路 | 宣彤理工大学 | 默认地块沿现有接入路没有满足长度的采样点。先研究校门及内部道路，不能由此判定整片校园不可用。 |
| 其他尺寸有候选 | 宣彤一中、南岸职业技术学院、老城社区小诊所、镜湾第一中学、晴澜门户公交首末站、晴澜第一中学 | 保持原服务要求，先校核入口、连续地块及不同版本尺寸，再决定是否调整内部路网。不得仅因紧凑资产能放下就缩减预留。 |

已有站点、设施点、用地和规划线位均未因初筛改动。旧提案风险见 [2.0 PRD §8.3](WORKBENCH_V2_PRD.md)。
