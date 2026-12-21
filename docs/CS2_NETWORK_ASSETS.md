# CS2 路网资产导出 · 道路 / 步道 / 轨道

2026-12-18 · 从本机《都市：天际线2》`Cities2_Data/resources.assets` 读出的道路、步道、轨道资产表。
和建筑资产表（`cs2-core.json` / `buildings.json`）并列放在 `data/cs2-assets/`，不进入 `content/`，不改规划。

## 1. 这次导出了什么

| 文件 | 行数 | 内容 |
| :--- | ---: | :--- |
| [networks.json](../data/cs2-assets/networks.json) | 189 | 109 `RoadPrefab` + 56 `PathwayPrefab` + 24 `TrackPrefab`：宽度、车速、车道、单双向、可区划、桥、坡度… |
| [network-sections.json](../data/cs2-assets/network-sections.json) | 224 个断面 / 1,829 个 piece | 全部断面 prefab 的 piece 变体、状态要求和车道位置（不只是默认态） |
| [lanes.json](../data/cs2-assets/lanes.json) | 337 | 全部 `NetLanePrefab` / `NetLaneGeometryPrefab`；64 个直接出现在默认断面里 |
| [networks-report.json](../data/cs2-assets/networks-report.json) | — | 范围、来源哈希、字段语义、核对结果、未本地化名称等 |

提取器：[tools/extract_game_networks.py](../tools/extract_game_networks.py)（可重跑、只读游戏文件）。
自校验：[tools/validate_networks.py](../tools/validate_networks.py)。查询入口：`python tools/plan.py networks ...`。

上面 4 个 JSON 是这次新增的全部导出物；原来的建筑资产文件、`coverage-report.json` 不变。
地区包 `.cok` 根类型统计里没有 RoadPrefab/PathwayPrefab/TrackPrefab（`coverage-report.json → rootTypeCounts`），
所以路网资产全部来自 `resources.assets`，不来自独立包。

### 每条 `networks.json` 记录是什么

`id` 与建筑表同一写法：`core:RoadPrefab:Small Road`、`core:PathwayPrefab:Brick Pathway Small`、`core:TrackPrefab:Double Tram Track`。
记 `assetId` 时直接抄这个 id；`source` 是 `Cities2_Data/resources.assets#<pathID>`。

| 字段 | 含义 |
| :--- | :--- |
| `name` / `nameZh` | 内部 prefab 名 / 官方简中名（173/189 有；16 条没有本地化条目，保持缺省不改猜） |
| `kind` | `road` / `pathway` / `track`（来自 prefab 类型，不是名字猜的） |
| `widthM` | **派生值**：state 0（默认直行、地面、无任何可选状态）断面的 piece 宽度之和。不是 prefab 里某个字段 |
| `laneCounts` | state 0 下的 `car` / `bicycle` / `pedestrian` / `parking` / `track` / `utility` 车道数 |
| `carLanes` | `normal` / `inverted` / `twoway` / `total`。`normal`/`inverted` 是单向车道按所在断面 `m_Invert` 分组，**不是绝对方位**；`twoway` 是车道 prefab 自己 `m_Twoway` |
| `directionalLanes` | car + bicycle + track 的同一套 `normal` / `inverted` / `twoway` 计数 |
| `oneway` | `true` 单向 / `false` 双向 / `null` 没有可移动车道（如纯步道）。由 `directionalLanes` 推出来，不是原字段 |
| `speedLimitInternal` | `RoadPrefab.m_SpeedLimit` 原值；游戏内部单位 |
| `speedLimitKmhEU` | 欧盟主题界面显示值 = 内部值 / 2（wiki 脚注：80→40、100→50、120→60、160→80、200→100、240→120 km/h 全部一致）。北美主题 mph 是非线性档位，本次不换算 |
| `zoning` | `RoadPrefab.m_ZoneBlock != null`：可拉出分区格 |
| `trafficLights` / `highwayRules` / `roadType` | 分别为 `m_TrafficLights`、`m_HighwayRules`、`m_RoadType`（Normal / PublicTransport） |
| `aggregateType` | `m_AggregateType` 指向的名称，如 Street / Highway / Bridge |
| `maxSlopeSteepness` | `NetGeometryPrefab.m_MaxSlopeSteepness`，0.2 = 20% 坡度；这是 prefab 限制，不是实测坡度 |
| `elevationRangeM` / `xpReward` / `allowParallel` / `allowMirror` | `PlaceableNet` 组件 |
| `noisePollutionFactor` / `airPollutionFactor` | `NetPollution` 组件 |
| `connections.electricity` / `connections.water` | 是否有 `ElectricityConnection` / `WaterPipeConnection` 组件（不写容量） |
| `trackTypes` | `TrackPrefab.m_TrackType` 位掩码解码：Train / Tram / Subway |
| `bridge` | 有 `Bridge` 组件时：`segmentLengthM`、`hanging`、`elevationOnWaterM`、`canCurve`、`allowMinimalLength`、`waterFlow`、`buildStyle`、`fixedSegments`（每段的 `countRange` / `lengthM` / 状态要求）。75/189 条有 |
| `sections` | state 0 实际生效的断面（按 `m_Sections` 顺序）：`sectionId`（`core:NetSectionPrefab:<name>`，可对 `network-sections.json`）、`section` 名、`widthM`、`invert`/`flip`/`median`/`halfLength`、`hiddenLayers`、`offset`、`states`（该断面的 all/any/none 要求）、`pieces`（含每条 lane 的 id/kinds/offset） |
| `sectionCount` / `activeSectionCount` | prefab 的 `m_Sections` 总数 / state 0 生效数 |

`network-sections.json` 按断面 prefab 名列出全部变体：每个 piece 的 `widthM` / `lengthM` / `offset` /
`requirements`（`all`/`any`/`none`，枚举名来自 `NetPieceRequirements`）及车道；还有 `subsections`。
`defaultWidthM` 是该断面在 state 0 下自身 piece 宽度之和（不含它是否在某条路上被启用的判断）。

`lanes.json` 每条是车道 prefab：`kinds` 是语义角色（car / bicycle / pedestrian / parking / track / utility / other），
`components` 保留 `CarLane`（`widthM`、`roadTypes`、`maxSize`、`twoway`、`busLane`、…）、`TrackLane`、`PedestrianLane`、
`ParkingLane`、`UtilityLane` 的原字段。`inDefaultState0` 标出是否被某条路的 state 0 断面直接引用。
`bicycle` 表示 CarLane 的 `RoadTypes` 含 Bicycle：若同时含 Car 是混行（另计 `bicycleAccessCarLanes`），不含 Car 才是专用自行车道。

## 2. widthM / oneway 是怎么推出来的

CS2 的 `RoadPrefab` 不直接存“路宽”。它存 `m_Sections`（`NetSectionInfo[]`），每条引用一个 `NetSectionPrefab`；
`NetSectionPrefab` 又列 `NetPieceInfo[]`，每个 piece 是 `NetPiecePrefab`（有 `m_Width`/`m_Length`）。
用 `NetPieceRequirements` 状态位筛选 piece，再求和，就能得到几何宽度。

- **state 0**：不设任何 `NetPieceRequirements` 位（默认直行、地面、无中分、无公交道、无电车轨……）。
- 断面启用规则照 Game.dll `NetCompositionHelpers.TestSectionFlags`：`((all | none) & state) == all` 且 `any` 为空或 `any & state != 0`。
  在 state 0 下等价于：`all` 为空且 `any` 为空；`none` 只排除状态、不会在 state 0 触发。
- `widthM = Σ 生效断面的 Σ 生效 piece.widthM`。`networks.json` 的 `sections` 只列生效断面；未生效的都在 `network-sections.json`。
- 单双向：state 0 的 car/bicycle/track 道里，`m_Twoway` 道算双向；其余按断面 `m_Invert` 分 `normal`/`inverted`。
  只有一边 → `oneway: true`；两边都有 → `false`；没有可移动车道 → `null`。
  例：`Small Road` 两条 Car Drive 断面一条 invert 一条不 invert → 双向；`Small Road Oneway` 两条都不 invert → 单向。
  桥梁里 `Twoway Train Track` 是单条 `TrackLane.m_Twoway=true`，所以不按 invert 判，仍是双向。

### 已验证的核对（`networks-report.json → checks`）

- **横向对照 Carto 实测档位 4/4 命中**：`Small Road` 16.0（实测 15.9–16.0）、`Medium Road` 24.0（23.9–24.5）、
  `Large Road` 32.0（32.1）、`XL Road Divided` 40.0（40.2）。
  `Medium Road Divided` 24.0、`Large Road Divided` 32.0、`XL Road Divided` 40.0 也回到 16/24/32/40 的整数档；
  说明 state 0 的筛选没有把 Node/Median/Tram 变体重复算进去。
- **名字里的车道数 20/20 吻合**（如 `Highway Twoway - 4 lanes` → 4、`Large Road Asymmetric - 2+4 lanes` → 6）。
- **Oneway / Twoway 名字 53/53 吻合**（含步道、轨道；`OneWayBikePath` 1 道、`Twoway Train Track` 单条 twoway 道等）。
- 每条 `widthM` 都等于 `sections` 之和；每条 lane 数都等于 `sections` 车道计数；189 个 id 唯一；所有 blob 解析正好读到末尾。
- 自校验命令：`python tools/validate_networks.py`（只读 JSON，不需要游戏目录）。

## 3. 怎么查

```powershell
python tools/plan.py networks --query 四车道 --limit 10
python tools/plan.py networks --kind road --min-width 15 --max-width 17 --lanes 2 --zoning
python tools/plan.py networks --oneway yes --lanes 2
python tools/plan.py networks --bridge --query 斜拉桥
python tools/plan.py networks --query 'Small Road' --details
```

也直接读 `data/cs2-assets/networks.json`（UTF-8）；要查其它状态或断面变体，查 `network-sections.json`。
`--details` 才输出 `sections`，普通查询是精简摘要（`id/name/nameZh/kind/widthM/carLanes/laneCounts/oneway/...`）。

## 4. 边界：能说什么、不能说什么

**能说**：这个 prefab 的 `assetId`、派生默认路幅、默认车道数/类型/方向分组、限速内部值和显示值、
是否可区划、是否可有信号灯、桥梁分段长度/吊高/离水高、最大坡度字段等——全部有来源和出处。

**不能说**：
- `widthM` 不是 prefab 中直接存的字段，是按 state 0 断面算出的**派生结果**；其它状态（高架/隧道/路口/中分/公交道/电车/自行车道）的断面不同，
  要把 `network-sections.json` 的 requirements 和 `networkStates` 一起看。**它不是 `content/traffic.json` 的 `widthM` 覆盖**。
- `oneway` 的 `normal`/`inverted` 只是 `m_Invert` 的同一编组，不宣称某条道路在路上是“左幅/右幅”或东西向。
- `speedLimitKmhEU` 是按 wiki 脚注（欧盟主题）换算的界面显示口径；`speedLimitInternal` 才是读出的原值。北美主题 mph 值不和内部值成简单比例（wiki：80→30、100→35、120→45、160→55），本次不导出，别用 EU 值直接当 mph。
- 没有实测：路口转弯半径、匝道最小半径、路面标线几何、标线是否抗锯齿、路口渠化、可见的进出车道箭头、信号配时的实际可摆性。
  这些不能从 `widthM` / 车道数推出来。
- 没导出 mesh、贴图、图标、描述文本；`status: verified` 只表示本次结构解析和自校验通过，**不等于存档已解锁/已装/可摆**。
- 设计用哪条 road prefab 写进方案时，仍须写 `assetId`/`nameZh` 和 `widthM` 的出处；只有路幅基线（没有具体 prefab）时不能把基线说成已选资产。
  一轮 `plan.py networks` 能缩小候选，但落位与真实可铺仍要游戏内试放。

## 5. 重跑与更新

```powershell
python tools/extract_game_networks.py
python tools/validate_networks.py
```

默认读 `E:/SteamLibrary/steamapps/common/Cities Skylines II/Cities2_Data`（可 `--data-root` 覆盖），
默认写 `data/cs2-assets/`。源文件大小/hash 记在 `networks-report.json → sourceFiles`；游戏更新后先重跑，
若字段布局变了，解析会因“没有正好读到 blob 末尾”的断言报错，而不是静默给出错数。

读取方式沿用 [extract_game_buildings.py](../tools/extract_game_buildings.py) 的 Unity 2022 格式 22 解析。
字段顺序来自本机 `Game.dll` 的类型字段（Mono.Cecil 只读转储，不随产物分发 DLL）：
`NetGeometryPrefab` → `RoadPrefab`/`PathwayPrefab`/`TrackPrefab` → `NetSectionPrefab.m_Pieces` →
`NetPiecePrefab` → `NetPieceLanes` → `NetLanePrefab` 的 `CarLane`/`PedestrianLane`/`ParkingLane`/`TrackLane`/`UtilityLane`，
以及 `Bridge`、`NetPollution`、`PlaceableNet` 等组件。这些布局未写进一个运行时依赖里，而是按字节逐字段读、全量断言。

## 6. 仍是空白

- 16 条没有官方简中名的记录（`network-report → anomalies.nameZhMissing`）：`SuspensionBridge02 Above Road` 等桥的副名、
  `Ferry Pier`/`Fishing Pier`/`Oil Pier`、车站侧"Station Side"轨道变体等。空缺保留，不翻译猜名。
- 273 个车道 prefab 不在 state 0 断面里（车道线、停止线、斑马线、公交/自行车专用件、轨道道岔…），已一并列在 `lanes.json`，
  但没有声称它们各自的用法；要读状态要求需看 `network-sections.json` 里对应 piece 的 `requirements`。
- 道路升级（如植树、隔音屏、宽人行道、公交道）只保留 `network-sections.json` 中的要求和变体名称，不声称每种升级的可选性/成本和可摆条件。
- 本导出只覆盖 `resources.assets` 的 3 类 prefab；`ZonePrefab`、地区包建筑、车辆等不在本次范围。`buildings.json` 仍只含建筑/扩建。
