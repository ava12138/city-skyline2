---
name: carto-sync
description: 当用户在本项目说“我更新了 Carto 导出”、重新导出了游戏现状，或要求按最新 Carto 数据更新工作台时使用。读取最新路网/分区/建筑/POI 快照，理解游戏里已建了什么，动态调整工作台的分期规划与内容，并通过 plan.py 提案写回；不做 1:1 转换，不直接改 content。
whenToUse: 用户提到 Carto 更新、重新导出、游戏里的路网/分区/设施已改、要把已建现状反映到工作台，或要据此调整后续阶段时。
metadata:
  version: "1.0"
---

# Carto 现状 → 宣彤工作台

用户在本项目说“我更新了 Carto 导出”时启用本技能。默认理解用户要的是完整闭环：找到最新导出 → 读懂已建现状 → 与规划对账 → 必要时调整阶段和工作台数据 → 校验并汇报。不要先问“要我做什么”，先看数据。

## 核心立场

- **Carto 是现状快照，不是规划真值**：导出里既有玩家新建的路、街区和设施，也有默认地图遗留道路、步行路径、水道和地图块。不要把要素 1:1 写进 `content/`。
- **已建现状是一等证据**：游戏里已经建成的东西优先被理解为玩家的真实选择。规划应跟着现状修正，未建阶段随之调整；除非撞上水体、生态红线、双山保护、命名等硬约束，或明显是临时施工/默认遗留。
- **保持现有数据模型**：只用已有字段、ID 规则、`phase` 1–5、`retirePhase`、`planningStatus`、`accessStatus`、`deferred`、`notes`、`coords`、`accessRef` 等；不要新增自定义字段或阶段。没有合适字段时先在汇报里说明，由用户决定是否扩模型。
- **不直接改 `content/*.json`**，也不手改生成物。所有写回走 `plan.py propose` → 看过 diff → `apply`；失败可回滚。
- **这不是常驻服务**：不需要文件监听、固定转换器、新 API 或后台进程。“实时”= 用户说更新后立即跑一次确定性 CLI（`.agents/skills/carto-sync/scripts/carto_sync.py`）；**严禁把原始 GeoJSON 读进 AI 上下文**，AI 只读脚本输出的 `summary.md`、`matches.json`、`registration.json`、`overlay.png`。
- **最小必要改动**：没有实质差异就不提案；只把有助于“现状准确 + 后续阶段可用”的调整写进去。

## 1. 先对齐规则和现状

按顺序读：

1. `docs/XUANTONG_PLAN.md`：至少第 1、3 章（坐标、命名、道路分级、§3.8 街坊路成网、§3.10 沿街建筑和公共设施落位）、第 4 章铁律、第 5 章流程。
2. `docs/COPY_STYLE.md`：说明文字按“现实 / 建造”两层。
3. `docs/AGENT_WORKBENCH.md` 第 5–7 节：proposal 格式、阶段、命名与地形提示。
4. `docs/TERRAIN.md`：只有高程/水深导出的处理与配准。

然后跑：

```powershell
python tools/plan.py status --json
python tools/terrain.py status --verbose
python tools/terrain.py audit --phases 1-3
```

涉及道路、街区、设施前先看审计提示；地形提示只用于分类“可顺地形、需要整平/台地/桥隧、现状已建按实景为准”，不是硬门禁。

## 2. 锁定本次导出，跑确定性脚本

- **必须先跑确定性 CLI**：不要自己读原始 GeoJSON，也不要手写临时解析脚本。
- 默认目录：`%USERPROFILE%\AppData\LocalLow\Colossal Order\Cities Skylines II\ModsData\Carto\`；用户给了路径就用 `--source` 指定。

```powershell
# 一键运行：读取导出 -> 规范化 -> 配准评估 -> 候选匹配 -> overlay.png + summary.md
python .agents/skills/carto-sync/scripts/carto_sync.py run --fit-named

# S1 实建街坊研究，配准通过后输出 s1-study.json 和 s1-streets.png，方法见 docs/S1_BUILT_STUDY.md
python .agents/skills/carto-sync/scripts/carto_sync.py run --districts S1 --fit-named --study-s1 --out .plan/carto/s1-study

# 仅在复算 2.1 街坊工程回测时运行。核对导出哈希，结果详见 docs/CONSTRUCTION_V21.md
python .agents/skills/carto-sync/scripts/carto_sync.py run --districts S1 --fit-named --construction-s1 --no-overlay --out .plan/carto/s1-construction

# 常用增量/分区过滤/校准参数
python .agents/skills/carto-sync/scripts/carto_sync.py run --fit-named --prev .plan/carto/<prev_run>
python .agents/skills/carto-sync/scripts/carto_sync.py run --fit-named --districts S1,S2
python .agents/skills/carto-sync/scripts/carto_sync.py snapshot --source "<path>" --out .plan/carto/<run>
python .agents/skills/carto-sync/scripts/carto_sync.py match --snapshot .plan/carto/<run>/snapshot.json --fit-named
python .agents/skills/carto-sync/scripts/carto_sync.py run --shift "DX,DY" --scale "SX,SY"
python .agents/skills/carto-sync/scripts/carto_sync.py run --calibration cal.json
```

- 输出目录默认 `.plan/carto/<YYYYMMDD-HHMMSS>/`（`.plan/` 已忽略），输出契约：
  - `snapshot.json`：源文件清单（mtime/size/SHA-256）、`playableRect` 线性变换、`Object=Road` 按路名+空间连通聚合后的路段组（含所属行政区、环岛/小巷分类）与非道路层摘要（给脚本读，不给 AI 整份读）。
  - `registration.json`：同名锚点残差、最小二乘平移/缩放诊断、是否 `verified` 与置信度提示；未验证时默认 `confidence="low"`。
  - `matches.json`：道路候选匹配（`high_candidate` / `low_candidate` / `unmatched`）、属性冲突提示、未匹配 P1–P2 规划道路、`blockEvidence`（规划街区落入的现状分区格与建筑/人口/就业统计）、`prevDiff`（与上次导出的增量变化）、非市政设施类 POI 邻近提示。
  - `overlay.png`：底图 + 规划路网 + Carto 道路叠加图，供肉眼复核配准；指定 `--districts` 时范围外现状道路以灰线淡化显示。
  - `summary.md`：AI 主读物（几十 KB 内），汇总计数、增量变化、配准风险、候选摘要、属性冲突、街区落位证据与待裁决事项。
- 每次分析还可以补充写：
  - `analysis.md`：agent 的逐项对账表与判断；
  - `proposal.json`（有实质差异时）；
  - `state.json` / `report.md`：本次处理结论与备份路径。
- 如果 `summary.md` 的文件清单和 SHA-256 与上一次一致且用户没有新说明，直接说明“没有新导出”，不要硬造提案。
- **不要**为了做这件事覆盖 `assets/terrain/raw/carto-*` 或跑 `terrain.py import`；只有高程/水深 GeoTIFF 也变了且用户要更新地形时，才按 `docs/TERRAIN.md` 单独重导入、备份 `content/map.json` 并说明。地形和现状路网是两件不同的事。

### 何时需要人工 / Agent 判断

脚本只输出客观现状、配准残差与候选匹配，以下决策**必须**由 agent 或用户完成：
1. **默认遗留 vs 玩家新建**：如 `刺柏公路` 等默认地图路网 vs 玩家按规划命名的道路。
2. **阶段与属性**：是否将某条路/街区调整到已建阶段、`subType` 是否按 `XUANTONG_PLAN.md` 升级、`Asset` 与 `Lane` 冲突时以游戏实景和宪章为准。
3. **几何回写权限**：当 `registration.json` 的 `verified` 为 `false` 或 `overlay.png` 明显错位时，只做文本/阶段/状态判断，**禁止**直接改写 `coords`。
4. **分区与文案**：4 类游戏 `Zoning` 不自动映射 14 类规划 `zoneType`；说明文案由 agent 按 `COPY_STYLE.md` 撰写。

## 3. 读懂 Carto 现状

### 图层读法（基于当前导出实测）

| 文件 | 当前规模与字段 | 怎么用 / 别误用 |
| :--- | :--- | :--- |
| `宣彤_Network_Centerline.json` | 约 1700 条中心线；`Object` 有 `Road` / `Pathway` / `Waterway`；字段有 `Name`、`Asset`、`Category`、`Lane`、`Form`、`Elevation`、`Direction`、`Limit` | 现状路网主证据。先按 `Object=Road` 过滤，别把步行路径/水道算成道路。同一路名会切很多段，要按空间聚合，不能按 feature 数量当路数。 |
| `宣彤_Network_Boundary.json` | 路段面 | 辅助看道路占地、路口形态、宽窄。 |
| `宣彤_Zoning_Boundary.json` | 约 8800 个分区格；`Zoning`（如 Residential/Commercial/Industrial）、`Name`、`Color` | 现状用途格，不是工作台的街区；必须按邻接/地名聚合成片，再与 `zoning.blocks` 对比。 |
| `宣彤_Building_Boundary.json` | 约 850 栋；`Zoning`、`Asset`、`Address_Street`、`Address_District`、`Resident`、`Employee` | 判断实际密度、业态、沿街界面和空置情况；不逐栋搬进设施表。 |
| `宣彤_POI_Location.json` | 约 40 个点；`Name`、`Category`、`Object`、地址 | 实际公共/市政 POI。对照 `zoning.facilities`，名称要用项目 `lexicon` 和规划命名，不照抄游戏译名。 |
| `宣彤_Area_Boundary.json` | 约 565 个 MapTile 多边形 | 是地图块，不是 S1–S9 行政区。不要拿它当行政区边界。 |
| `宣彤_Route_Centerline.json` | 当前可为空 | 为空不代表没有公交/轨道；只说明本次没导出路线。别据此删交通规划。 |

注意实测中 `Asset` 与 `Lane` 可能和玩家口头叫法不一致：例如 `望霞麓路` 的资产是“六车道分道行驶道路”，但 `Lane` 为 8、工作台规划 `road_collector`（6 车道支道）。**分类时以规划宪章的道路等级和用户确认/游戏实景为准，`Lane` 只作线索**；不确定时写进汇报，不要擅自改等级。

### 坐标与配准

- Carto GeoJSON 是经纬度坐标（看起来为 WGS84 经度/纬度），工程是 1600×1600 地图像素坐标，可玩边界见 `strategy.meta.canvas.playableRect`（当前 `[82, 87, 1508, 1513]`），1 px ≈ 10.05 m，上北下南。
- 起始办法：用当前导出全图范围或 `Area_Boundary` 的 bbox 线性映射到 `playableRect`，经度→x、纬度→y 翻转；在本次导出上，与规划同名道路对照，中位差约 8–19 px。**这只能用于候选匹配，不足以直接写精确坐标。**
- 写几何前先校准：用几条确定的同名道路/控制点估算整体平移、缩放（必要时旋转），把转换后的路网/分区叠到底图或规划图上检查（保存 `overlay.png`）。校验 3 个以上不同片区的地标，误差和可疑配准要写进报告。
- 如果配准仍不可靠：先只做“哪个规划要素对应哪段现状”的匹配和文字判断，不改 `coords`；把不确定项列为待确认。

### 现状 ≠ 玩家亲手建的

导出会包含默认地图遗留的道路（例如与规划命名体系不一致的游戏默认路名）和玩家自己的新建。判断时综合看：

- 是否符合项目命名词族与既有规划 ID 对应关系；
- 是否位于已开发/已有建筑的片区，是否有分区和建筑证据；
- 是否与既有规划几何大体吻合；
- 用户对话中是否提到自己在建什么、拆了什么。

暂时分不清默认遗留和玩家新建时，不要当“已建规划”写入；先汇报候选。

## 4. 对账：把现状翻译成“对规划意味着什么”

对每一类 Carto 要素和规划做匹配表（写进 `.plan/carto/<时间>/analysis.md`）：

| Carto 证据 | 对应规划 ID / 图层 | 判定 | 建议动作 |
| :--- | :--- | :--- | :--- |

判定分四类：

1. **一致已建**：规划中该要素存在，几何/等级/用途大体一致。无需改几何；可选只补 notes。
2. **已建偏差 / 未反映**：线位变了、多了一段/少了一段、车道等级改了、新街区/新设施建了、已建用途和规划用途不同。这是主要回写对象。
3. **尚未建**：规划里有、现状没有。保留，并结合已建范围调整后续阶段顺序或说明。
4. **干扰项**：步行路径、水道、MapTile、默认遗留道路、明显临时施工、重复分段、游戏自动名。通常不改规划。

匹配方法不固定，按情况用脚本：

- 路名 + 空间邻近 + 长度/走向双指标，先把同名路段聚合成“同一条路的可能集合”；
- 无同名时按几何代理（Hausdorff/最近距离、方向、相接关系、属性）；
- 分区按格聚合后与 `zoning.blocks` 多边形比较覆盖率/用途重叠；
- 建筑/POI 按地址和坐标落到附近街坊/设施，再用 `zoning.facilities` 核对。

写结论时用精确对象和数字：哪个 ID、哪条路、多少 px/米、哪个阶段、依据是什么。不要把整份导出 dump 给用户。

## 5. 决定调整工作台里的什么

顺序是“先反映已建，再优化未建”：

- **道路**：已建且规划中已有 → 更新 `coords`（校准后）、`subType`（按宪章分级）、`phase`、`notes`；桥/隧/高架保留 `style`。已建但规划完全没有且值得保留 → 视情况 `add` 一条合规道路/立交，ID 唯一，命名按 XUANTONG_PLAN 第 3 章；纯内部生活小街优先并入街区/既有街坊路逻辑，不无限堆新路。
- **街区与设施**：已建用途/范围变了 → 更新 `zoning.blocks` 的 `coords`、`zoneType`、`phase`、`notes`；设施变了 → 更新 `coords`、`accessRef`/`roadAccessRef`、`phase`、`accessStatus`、`notes`；废掉的用已有 `retirePhase` 或 remove，别新增状态字段。
- **阶段调整**：把“已建”对齐到实际可用的阶段，让后续阶段从现实出发重新排序/降级/标注；但仍保持 P1→P5 骨架一以贯之，不要把全城所有要素统一提前到 P1。改变阶段叙事/大规模重排属于较大的规划决定，单独列“后续优化建议”，拿不准先问用户。
- **说明文字**：按 COPY_STYLE 的“现实 / 建造”写；现状证据要说清楚是现状（可标 Carto 导出日期/地址），不要编造未证实的现实理由。不要把“已建”写成规划愿景。
- **牵连检查**：改一条路的阶段/线位，可能影响街区 `accessRef`/`roadAccessRef`、设施落位、公交/轨道 `viaRoad`/站点/`depotRef`、岸边 `linkedRoadId` 等。同一提案里把相关要素一起改顺；`validate.py` 会报“晚阶段引用早阶段”等问题，别把这些错误留到 apply 后。
- **硬约束冲突**：如果游戏里已建的路线/区块压到水体、ECO 红线、双山保护核心区，或命名/设施名不符合词典，不要为了迁就现状改宪章或硬规则。把它列为冲突，说明证据，请用户决定是改规划还是游戏里拆改。
- **默认名**：新要素要用宣彤词族；Carto 里的游戏默认路名只作线索，除非用户刚在游戏里明确如此命名。用户可能保留一些默认名，不确定就问，不要静默改成另一套。

可复用工具只限现有 CLI：

```powershell
python tools/plan.py get --dataset traffic --json
python tools/plan.py get --dataset zoning --zone-type res_low --json
python tools/plan.py get --dataset zoning --layer fac_edu --json
python tools/terrain.py sample --x 611 --y 834 --json
```

- 涉及 `content/` 的临时提案仍放 `.plan/carto/<时间>/`，别新增常驻 watcher、API 或前端层。

## 6. 提案、验证与落盘

把要改的东西写成 `.plan/carto/<时间>/proposal.json`：

```json
{
  "id": "20261215-carto-01",
  "title": "Carto 现状回写：...",
  "reason": "Carto 导出时间/哈希：...；已建与规划的差异：...",
  "operations": [
    {"op":"update","dataset":"traffic","id":"CO_S1_SOUTH","fields":{"coords":[[x,y]],"notes":"..."}},
    {"op":"update","dataset":"zoning","id":"ZB_...","fields":{"phase":2,"notes":"..."}}
  ]
}
```

`update` 不能改 `id`，只能列要改的字段；`add` 给完整对象，`zoning` 的 `add` 要带 `collection`；`remove` 给 id。优先细粒度操作，不要整份 `replace`。

做完后：

```powershell
python tools/plan.py propose --file .plan/carto/<时间>/proposal.json
# 读 .plan/proposals/<id>/diff.md，逐项核对是否符合 analysis.md
python tools/terrain.py audit --phases 1-3
```

- `propose` 有 error 就修到 0。核对 diff 里的 `content/` 变化是否全部有依据，是否夹带无关改动。
- 明确、证据充分、范围局限的现状回写：自查通过后可直接 `python tools/plan.py apply --proposal <id>`，并记录备份路径。
- 存在以下情况时**先不 apply**，把方案和风险告诉用户请确认：硬约束冲突；配准不确定却必须改几何；要大规模重排阶段/改命名体系；证据只能支持“可能是默认遗留”；需要改数据模型字段。
- `apply` 后跑：

```powershell
npm run verify
# 有浏览器时再 npm run smoke
git diff -- content/
```

- 更新 `.plan/carto/<时间>/report.md`（查到了什么、改了什么、哪些没改、备份在哪、回滚命令）和 `state.json`（快照哈希与已处理状态）。同一份导出只处理一次，除非用户又补充了新信息。

## 7. 向用户汇报

用中文、短、具体，默认包含：

1. **读到的现状**：导出时间/来源、主要已建、和规划的关键偏差；
2. **改了什么**：ID/路名、阶段/用途/几何的依据；
3. **故意没改什么**：默认遗留、未建阶段、干扰项、不确定项；
4. **验证与备份**：propose/validate/verify 结果、备份路径或回滚命令；
5. **需要你拍板的**：只有真正有取舍的问题才列。

若没有实质变化：直接说“本次导出与工作台一致/没有新导出”，不制造提案。

## 2.1 试建复盘与下一片区交接

S1 对照现行 P1 及历史提案时，按[第四阶段复算说明](../../../docs/S1_RECONCILIATION.md)使用 --reconcile-s1。优先检查 report.md 中的反向引用和 ledger.json 中的保护冲突，禁止按最近距离自动替换。

1. 对上一轮设计使用相同范围、阶段、接点和路侧，将已建、规划、试排三者分开。比对普通路段、路缘、街角连续格、建筑面宽与进深、站点到入口的实际路径。导出缺少设计高程或入口时标为未知。高速和快速路都可能标 Highway，核实分合流与服务功能后再判级。
2. 若划格空白而建筑存在，交叉查建筑边界、资产 ID 或唯一名称和地址。路线层空白时保留规划站线。记录证据冲突，禁止推导为拆除或未建。配准失败时继续遵守原几何禁写规则。
3. 把偏差按主动选择、临时工程、数据缺失、地形或资产限制、算法误差分开。把可重复误差及复算条件交给 [PRD §9](../../../docs/WORKBENCH_V2_PRD.md)，把玩家认可的场景和适用条件交给 [district-plan](../district-plan/SKILL.md)。只做复盘时不创建规划变更。规划对账仍走原提案流程。

## 硬性禁忌

- 不要用 Carto 全量覆盖 `traffic`/`zoning`/`strategy`，不要把规划当现状快照的附庸。
- 不要手改 `content/`、`data/`、`manifest.json`、`renders/`、`assets/terrain/**`。
- 不要新增模型字段、阶段或隐藏状态；不要为了“实时”引入 watcher/常驻转换器/新 API。
- 不要把 `Area_Boundary` 当行政区、把空 `Route_Centerline` 当无公交、把 `Pathway`/`Waterway` 当道路、把默认地图道路都当玩家规划。
- 不要在未校准坐标的情况下写 `coords`；不要把“同名”当唯一匹配。
- 不要为了迎合现状而改水体/ECO/双山/命名红线；冲突要上报。
- 不要声称独立验证过未运行的命令或未检查过的文件。

### 更新当前实建视图

完成 S1 对账并核对导出日期、配准和范围后，运行 `python tools/carto_current.py --review .plan/carto/<本次目录>`。非默认源追加 `--source <导出目录>`。只有配准已验证、源文件哈希和坐标变换均与审阅快照一致才更新 `data/carto-current.json`。刷新 `city.html` 检查实际道路、建筑轮廓及设施点。快照独立于提案，不能用规划线补齐未导出的公交线路。双山以 `data/twin-hills.json` 的 core 和 shoulder 分层复核，保留既有水塔。

`--review` 同时用 `tools/carto_links.py` 重算 `data/carto-links.json`（快照↔规划对应表：道路 built / partial 余段 / planned、orphan、设施点位对应）。这是 P1–P5 与实建共用同一份观测层的唯一入口，规则与验收见 [docs/CARTO_UNITY.md](../../../docs/CARTO_UNITY.md)。刷新后运行 `python tools/build.py`、`python tools/unify_audit.py --json .plan/unify/audit.json`、`npm run verify`、`npm run smoke`；不要手改这份派生表。快照缺失或过期时工作台自动回退规划层。
