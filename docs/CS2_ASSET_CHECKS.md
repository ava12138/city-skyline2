# 游戏资产对照规划 · 必读底线

2026-12-18 · 给规划、精规、施工推演统一使用。它不改变资产数据本身。

## 1. 已经导出了什么

- [data/cs2-assets/cs2-core.json](../data/cs2-assets/cs2-core.json)：从本机 Cities2_Data 读到的 4,163 条建筑 / 扩建定义，其中 `BuildingPrefab` 3,925 条、`BuildingExtensionPrefab` 238 条。含分区、角色、宽深（格）和来源。
- [data/cs2-assets/buildings.json](../data/cs2-assets/buildings.json)：连同独立包共 5,360 条建筑 / 扩建记录（5,082 + 278）。`coverage-report.json` 的 scope 明确写着 **building prefabs only**。
- [data/cs2-assets/networks.json](../data/cs2-assets/networks.json)：2026-12-18 新导出的 189 条路网 prefab（109 `RoadPrefab` + 56 `PathwayPrefab` + 24 `TrackPrefab`），另有 224 个断面 / 1,829 个 piece（`network-sections.json`）与 337 个车道 prefab（`lanes.json`）。含派生路幅、车道数与类型、单双向、限速、可区划、桥梁分段/坡度等。查询用 `python tools/plan.py networks ...`，字段口径见 [CS2_NETWORK_ASSETS.md](CS2_NETWORK_ASSETS.md)。**“没有道路 prefab 导出”的旧边界已结束。**

## 2. 哪些东西必须对照，查到什么程度

| 对象 | 现在能对照的依据 | 不能声称的事 |
|---|---|---|
| 建筑、扩建、设施地块 | 资产库 `assetId` + `widthCells`×`depthCells`，来源包与状态。`plan.py assets --query 工业 --sized` 可查；`sites` / `construction` 的 frontage、lot 用资产库唯一 assetId | 不能用随手写的 3×4 格当真实厂房；`status: reference` 只表示元数据存在，不等于本存档已解锁/可摆 |
| 道路断面（宽、车道数） | `python tools/plan.py networks --query ...` / networks.json：具体 `core:RoadPrefab:<name>` + `widthM`（state 0 断面求和）+ 车道数与单双向 + 限速 + 是否可区划 + 桥梁/坡度。仍和 [WORKBENCH_V2_PRD §3.1](WORKBENCH_V2_PRD.md) 的 Carto 实测档位对照（16/24/32/40m 命中）；`content` 的 `widthM` 覆盖是规划值，不是 prefab 值 | 不能把派生 `widthM` 说成 prefab 原字段；不能声称标线几何、路口/匝道转弯半径、信号配时已实测；`status: verified` 不等于已解锁/可摆 |
| 立交型式 | `content/traffic.json → interchangeCatalog` 的比赛描述、`docs/XUANTONG_MASTERPLAN.md` 的选型表 | 那是选型建议 / 目录文字，不是本机游戏内资产是否存在、可摆、转弯半径实测 |
| 建筑占地外的场坪、入口、装卸院、消防和线网 | 需要单独按 `docs/CS2_FACILITIES.md` 和场地试排核 | 资产矩形的宽深不等于可施工地块总占地 |

## 3. 做方案时要走的顺序

1. 先 `python tools/plan.py assets --query <中文/英文> --sized --limit ...` 查候选，记下 `id`、`nameZh`、`widthCells`×`depthCells`、`pack`、`status`。
2. 在 `construction` 的 `frontages` / `lots` 里，优先用 `assetId` 引用资产，不手填猜测的宽深；如果只会用「通用 3×4 占位」，就在报告里写 **占位、未对照**，不能据此定街坊。
3. 道路断面先 `python tools/plan.py networks --kind road --min-width ... --max-width ... --lanes ...` 找候选并记 `id`；`widthM` 是 state 0 派生值（断面求和），不是原字段。若仍只有 §3.1 的路幅档位（未查 prefab），写明「路幅基线已看，具体资产待选」；选定后仍待游戏试放。
4. 最后核入口、站台、装卸院、停车、车轮转弯半径、四角高差和真实资产版本。把「已查资产 (assetId)」「路幅基线」「占位」「待游戏试建」分开标注。

## 4. 对当前工作的审计（2026-12-18）

- `west-gate-v02`：`CO_W_FRT_LINK` / `CO_W_GATE_S` 24m 是「四车道 23.9–24.5m」那一档，`CO_W_TRUCK` 16m 是「两车道 15.9–16.0m」那一档，`HW_W_NW` 32m 是默认双幅公路。当时只有**路幅基线**；2026-12-18 的 networks.json 已可查同宽同车道数的候选（如 Medium Road 24.0 / 4 道、Small Road 16.0 / 2 道），但本报告尚未逐条改选 prefab，仍待试放。
- 之前的 `west-gate-a-blocktest`（98 个 3×4 候选手工格）**没有对照资产**：它只是通用占位，原文已写「不是已选游戏资产」。导出里 `Industrial Manufacturing` 有 472 条，最常见是 6×6（71 条）；3×4 只有 5 条。所以 3×4 不能作为工业街坊的典型尺度。
- 2026-12-18 用同一条 `CO_W_TRUCK` 和同一范围重跑，frontage 用真实 assetId `core:BuildingPrefab:IndustrialManufacturing01_L1_6x6`（6×6 格，48×48m）后，左右侧可放从 **45 / 53（98）掉到 18 / 19（37）**。`west-gate-a-blocktest-6x6` 报告见 `.plan/construction/`。两种试排都还是旧 B 骨架，只是证明：**3×4 占位量出来的 98 个不能当工业街坊的容量**。下一版选示范街坊必须以真实资产重排。
- 设施的 `plan.py sites` 已经有资产对照流程（`docs/CS2_FACILITIES.md` §0），但道路、街坊 frontage 还没有被写进强制的 skill 步骤。这次补上。

## 5. 谁要读

- 做片区精规、街坊、工业地块：先读本文，再读 `docs/CS2_FACILITIES.md` 和 `.agents/skills/district-plan/SKILL.md`。
- 做路网、断面、立交：至少查 `WORKBENCH_V2_PRD.md` §3.1，再查 [CS2_NETWORK_ASSETS.md](CS2_NETWORK_ASSETS.md) / `plan.py networks`；不得在报告里把路幅基线写成「已选资产」。
