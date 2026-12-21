# S1 双山东立交 · 已建现状回写（v0.1）

2026-12-18 19:47 · `s1-shuangshan-e-v01` **已 apply**。回写前 contentHash `33f455ace140b484a78d3572ad27bf644a86deb179d8f5db460bd896f10c3f47` → 回写后 `0937b7aa066ae9aef1413816ddb272c35bd0726c8b5d05a2c78f794c05e29b1b`。Carto 快照 2026-12-15（只有 S1）。备份 `.plan/backups/20261218-194702-s1-shuangshan-e-v01`。

## 1. 判定

![双山东立交：Carto 2026-12-15 已建高速路面；白线为提案后的 AR_S1_RAD，红虚线和红叉是已删的旧南延残段和旧环岛点](../assets/planning/s1-shuangshan-east.png)

`IC_P1_TRUMPET` 原先是按旧存档南口环岛写的一枚过渡卡片：名字写「紧凑菱形」，`icCode` 是「菱形」，`upgradePath` 还说 P2 要拆掉环岛重生一遍紧凑 Diamond。这个说法现在不成立。

2026-12-15 快照里，双山东已有一整组实建高速路面，落在 [608.7,841.2]–[666.3,870.5] 附近，包含西/东两条主线幅、北侧长环、南侧短环和两侧外切匝道，三向（西、东、北），没有南臂。它们由 6 组 `road_highway` 组成，61 段，合计约 4.54 km（按 1 px = 10.05 m）：

| Carto 道路名 | 段 | km |
|---|---:|---:|
| 克莱斯特伍德公路 | 25 | 1.99 |
| 松树公路 | 8 | 0.52 |
| 罗宾公路 | 18 | 1.45 |
| 玫瑰崖公路 | 3 | 0.23 |
| 麦迪逊公路 | 4 | 0.10 |
| 苔林公路 | 3 | 0.23 |

这 61 段不是「默认遗留」：它们互相连通成同一个三向互通，且西、东两端已经接上规划的主线走廊。`data/carto-links.json` 目前只把其中一部分记到 `EX_S_RING`、`EX_E_PEN_START` 的 partial 上；`AR_S1_RAD` 的原南延残段还压在这组立交上。

关键更正两点：

- 双山大道现在止于 **[642.4,841.2]**，在这里接上北侧长环。原规划往 [620,868] 拉的两段残线（[639.797,844.314]→[628.16,858.238] 与 [621.706,865.959]→[620,868]）是未建余段，不再适用。
- 立交本体是一个 **三向双环匝道**，不是四臂紧凑菱形，也不再需要按 P2 的 Diamond / Parclo 资产重搭。`icType` 仍用现有目录的 `ddi` 类（目录内同时含 Diamond / DDI / Parclo），`icCode` 改成「双环匝道」，并在卡片文字里写清现状。

## 2. 已应用的 `s1-shuangshan-e-v01`

输入文件 `.plan/s1-shuangshan-e/proposal.json`；预览 `E:/cs2-plan-archive/20261218-workspace/.plan/proposals/s1-shuangshan-e-v01/`（`diff.md`、`preview.png`）。4 条 update：

1. **`IC_P1_TRUMPET`**：改名「双山东立交（山前与东湾快速路 × 双山大道 · 已建双环匝道）」；`icCode` 双环匝道；`coords` 从旧环岛的 [620,868] 移到已建立交外包框中心 [637.5,855.8]；`upgradePath` / `rampSpec` / `notes` 改为「按 2026-12-15 现状收口，不再重搭紧凑菱形」。
2. **`AR_S1_RAD`**：`coords` 截至 [642.4,841.2]（原 10 点变 9 点），notes 改掉「南端喇叭立交」和旧的延线说法。
3. **`TR_B102`**：去掉 [621.4505,866.2646] 这一站尽头，终点改到 [642.4,841.2]；`双山东北口` 站随之移到 [642.4,841.2]。最大移站 328.3 m。
4. **`TR_B107`**：去掉起点 [620,868]，从 [642.4,841.2] 起步；`双山东北口` 移到 [642.4,841.2]（322.9 m）。`望霞麓路口` 从旧残线移到 [641.079,822.948]（原 AR 与 `CO_S1_SOUTH` 的真实交点是 [641.38,827.16]，向北 4.2 px 是为了避开与上一站 <18 px 的站距）。

这两条公交改动不是顺手扩范围：AR 的残段原来承载着 102、107 两线的两个 `双山东北口` 站和 `望霞麓路口` 站，不迁站就无法通过校验。Soft Audit 如实标了最大移站 328.3 m，G1（500 m 公交覆盖）从 742/775 升到 744/775，原覆盖转失联 0；G2 177/192、G3 87/97 不变。

## 3. 复算和边界

- `python tools/plan.py propose --file .plan/s1-shuangshan-e/proposal.json`：`content validation passed`，proposal valid；`Soft Audit introduced 0 / resolved 0`。
- 用户确认后，`python tools/plan.py apply --proposal s1-shuangshan-e-v01` 于 19:47 成功。apply 后已重跑 `npm run verify` 与 `npm run smoke`，通过。
- apply 后 `data/carto-links.json` 实测：`AR_S1_RAD` 的 share 0.844 → 0.986，state partial → built；`builtInPlan` 64 → 65，`partial` 7 → 6（余段 25 → 22 片），`orphan` 29 → 31（新增 CR067_253 玫瑰崖公路、CR087_396 麦迪逊公路），`builtToPlan` 369 → 367。双山大道现在和其它 64 条 built 规划路一样只由观测层显示；`unify_audit` 在 P1–P5 的 hiddenBuilt=65、leaks=0。
- **没有改** `EX_S_RING` / `EX_E_PEN_START` / `EX_E_PEN` 的主线残段。这三条东—西主线的规划线和观测线仍差一段，本轮只先把被点名的「立交」本体和双山大道收口。下一步应逐条把主线对齐到实际两幅，或明确拆成实建/未建两段。
- 已 apply 4 条 update；备份见上。`content/`、`data/`、`manifest.json`、`renders/`、`dist/` 均已由 `plan.py apply` 重建。

卷帘：http://127.0.0.1:5755/city.html?phase=2&proposal=s1-shuangshan-e-v01

## 4. 证据文件

- `data/carto-current.json` 的 S1 快照 2026-12-15（398 roads）
- `E:/cs2-plan-archive/20261218-workspace/.plan/carto/s1-hills-built/state.json`、`report.md`、`carto-roads.json`
- `data/carto-links.json` 的 `roads.plan.AR_S1_RAD`、`EX_S_RING`、`EX_E_PEN_START`
- `E:/cs2-plan-archive/20261218-workspace/.plan/proposals/s1-shuangshan-e-v01/diff.md`
