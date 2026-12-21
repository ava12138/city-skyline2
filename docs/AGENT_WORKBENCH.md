# 宣彤市 Agent 工作台操作手册

这份文档是给 agent 用的。目标不是“打开一个网页”，而是让 agent 能安全地：

1. 读取当前地图与规划数据；
2. 导入一张新的游戏地图截图；
3. 产出阶段策略 / 路网 / 区域规划提案；
4. 校验、预览、应用、回退；
5. 把结果变成可 review、可提交的 Git 变更。

> 规划规则见 [XUANTONG_PLAN.md](XUANTONG_PLAN.md)；前端/后端/API 见 [../README.md](../README.md)；项目上下文见 [../AGENTS.md](../AGENTS.md)。

## 1. 启动工作台

```text
双击 start.bat
→ http://127.0.0.1:5755/
```

`start.bat` 只在 `dist/` 缺失或过期时构建，然后启动一个零依赖 Node 静态/API 服务。日常使用不需要 Vite watcher。

开发前端时用：

```powershell
npm run dev
```

## 2. 唯一事实源与生成物

- **唯一手改源**：`content/*.json`（`strategy` / `traffic` / `zoning` / `lexicon` / `map`）。
- **前端运行数据**：页面通过 `/api/state` 读取后端定稿数据，不直接 `import content/*.json`，也不读 `data/*.js`。
- **生成物**：`data/*.js`、`manifest.json`、`dist/`、`renders/*`。不要手改。
- **地形资产**：`assets/terrain/raw/<dataset>/` 是只读原始 Carto 导出；`assets/terrain/*-1600.*` 由 `tools/terrain.py` 派生。不要手改 `assets/terrain/**`；`content/map.json → terrain` 也不能用 `plan.py` 的 `set` 改，统一走 `python tools/terrain.py import --apply`。
- **坐标基准**：1600×1600，可玩边界 `[82, 87, 1508, 1513]`，`1 px ≈ 10.05 m`，上北下南。

## 3. Agent 读取数据

```powershell
# 当前内容 hash、build、计数、地图、git 状态、生成物是否漂移
python tools/plan.py status --json

# 按 ID 取一个要素
python tools/plan.py get --dataset traffic --id IC_WEST_TURB --json

# 按阶段/分类/类型筛选
python tools/plan.py get --dataset traffic --sub-type road_arterial --json
python tools/plan.py get --dataset zoning --zone-type ind_mfg --json
python tools/plan.py get --dataset zoning --layer fac_edu --json
python tools/plan.py get --dataset strategy --layer gateways --json
```

输出中的 `items[].collection` 表示它属于 `features` / `blocks` / `facilities`；修改时用它作为 `collection`。

### 3.1 地形读取与审计

```powershell
python tools/terrain.py status --verbose
python tools/terrain.py sample --x 611 --y 834 --json
python tools/terrain.py audit --phases 1-3
```

- `status`：看当前数据集、配准矩形、`waterMaskIoU`、原始/派生文件。
- `sample`：查询任一地图像素的自然高程、坡度百分比/角度和水深；适合在改线前核对关键点。
- `audit`：对 P1–P3（默认）道路、街区和设施做**自然地形提示**；`--json` 给机器读，`--out` 另存报告。
- 地形是参考层，不是唯一真值：必要的整平、台地、填挖、桥隧可以覆盖自然地形；审计只用于问“能不能更顺地形”，不是否决重点片区的理由。详规则见 [TERRAIN.md](TERRAIN.md)。
- 当前先优化 **P1–P3**；P4–P5 用 `--phases 4-5` 之后再扩，不要一开始被全城噪声带跑。

### 3.2 Carto 导出更新（触发式技能）

当用户说“我更新了 Carto 导出”时，先读取并遵循项目技能 [`.agents/skills/carto-sync/SKILL.md`](../.agents/skills/carto-sync/SKILL.md)。要点：

- 先运行确定性 CLI `python .agents/skills/carto-sync/scripts/carto_sync.py run --fit-named`，产物落在 `.plan/carto/<YYYYMMDD-HHMMSS>/`（`summary.md`、`matches.json`、`registration.json`、`overlay.png`）。
- AI 只读 `summary.md` / `matches.json` / `overlay.png` 等摘要产物，不把原始 GeoJSON 读进上下文；脚本只做观测与候选匹配，不做自动写回。
- 区分玩家新建、默认遗留和干扰层后，对账结果写 `.plan/carto/<时间>/analysis.md`；所有 `content/` 写回仍走 `plan.py propose → diff → apply`，保持现有字段与 P1–P5 阶段模型。
- 不需要常驻转换器或文件监听；只有高程/水深也更新时才按 §3.1 / [TERRAIN.md](TERRAIN.md) 单独重导入地形。

### 3.2.1 工作台 2.1 施工推演

用 [施工工具与验收记录](CONSTRUCTION_V21.md) 中的局部米制场景运行 `python tools/plan.py construction --case <文件>`。--against 对比同范围结果，--replay 只读检查旧提案。通过模拟不代表可以直接应用。

### 3.3 空间上下文查询、地形选线与工程软审计（2.0 工具链）

改某一片区或要素前，优先用 `plan.py context`、`plan.py envelope` 和 `terrain.py profile/route` 一次性拿到地形态势、真实路幅与 6 格净地包络，避免写临时脚本扫整份 JSON：

```powershell
# 按坐标查邻域（含 terrainSummary、道路有效 widthM、街区 6 格净地指标；--crop 默认叠等高线与陡坡提示）
python tools/plan.py context --x 611 --y 834 --radius 80 --crop .plan/tmp/ctx.png --json

# 按要素 ID 查邻域（默认 bbox 外扩 pad=60）
python tools/plan.py context --id IC_WEST_TURB --json

# 按区查看真实路幅扣除后的 6 格（48 m）可建包络与街区净深指标
python tools/plan.py envelope --district S1 --phase 3 --json

# 任意折线/道路纵断面分析与挖填基线估算
python tools/terrain.py profile --id AR_S1_ARC --json
python tools/terrain.py profile --coords "570,835;620,810;680,760" --sub-type road_collector --json

# 顺等高线、避水与生态红线的候选选线器
python tools/terrain.py route --from 570,835 --to 680,760 --sub-type road_collector --max-slope 8 --json
```

用户在 `city.html` 右栏顶部点击「复制 AI 上下文」（或按快捷键 `Y`）时，剪贴板会生成包含当前选中要素 / 光标坐标 / 所在分区 / 深链 URL 以及对应 `plan.py context` 命令的结构化片段，可直接贴入对话作为定位起点。

工程软审计检查急弯、断头端点、超坡度、真实路幅重叠（`block_road_overlap`）、街区净深不足 3 格（`block_too_shallow`）、6 格包络外空心过大（`block_uncovered_core`）与跨引用，**非阻断**（只作复核提示；公园、生态带、大公建与工业自动豁免净深/空心检查）：

```powershell
# 审当前定稿（默认 P1–P3）
python tools/plan.py audit --phases 1-3 --json

# 对比指定提案相对当前定稿新增 / 消除的软告警
python tools/plan.py audit --proposal 20261207-01 --json
```

## 4. 导入新的地图截图

先 dry-run 看预览，再 apply：

```powershell
# 默认输出到 .plan/map-previews/<timestamp>/preview.jpg，不动线上地图
python tools/plan.py map import --image "C:\path\to\map.png"

# 旋转、裁剪、方形适配后替换 assets/map-master.jpg、assets/map-full-4k.jpg、content/map.json
python tools/plan.py map import --image "C:\path\to\map.png" --rotate 180 --crop 120,80,1820,1780 --fit cover --apply --build
```

- `--rotate`：顺时针 0/90/180/270，先旋转再裁剪。
- `--crop`：旋转后的像素坐标 `x0,y0,x1,y1`。
- `--fit cover`：取中心正方形再缩放；`contain`：完整保留并补黑边。
- `--apply` 会备份旧地图到 `assets/maps/<timestamp>/backup/`，并把源图归档到 `assets/maps/<timestamp>/source.*`。
- **导入新地图后，旧坐标仍然基于旧地图。** 必须重新规划/校验，不要直接沿用旧坐标发布。
- 导入的源图在 `assets/maps/<timestamp>/source.*`，和 `content/map.json` 一起提交；否则 `tools/validate.py` 会报 source missing。
- `--build` 会依次重建 `data/*.js`、PNG + sidecar、`dist/`，不需要再手动跑渲染。
- 导入新图后，旧地形配准也失效：先重新跑 `python tools/terrain.py import --apply --build`，确认 `waterMaskIoU` 后再做地形审计。

## 5. 写回协议：先 propose，再 apply

agent 不直接改 `content/*.json`。先写一个 proposal：

```json
{
  "id": "20261207-01",
  "title": "P2 西津立交增加重卡提示",
  "reason": "玩家反馈西津门户重卡误入主城",
  "operations": [
    {
      "op": "update",
      "dataset": "traffic",
      "id": "IC_WEST_TURB",
      "fields": {
        "notes": "重卡只走南北外围疏港高速，禁止在此下匝道进主城。"
      }
    }
  ]
}
```

```powershell
python tools/plan.py propose --file proposal.json

前端页面也可以从当前草稿直接“导出变更提案”（`proposal-*.json`）；它已经是 `operations` 格式，可直接作为 `--file` 输入，不需要手写。旧版本草稿只允许导出原始草稿，不允许直接生成提案。
python tools/plan.py apply --proposal 20261207-01
```

`propose` 会：

1. 在 `.plan/proposals/<id>/content/` 里生成候选数据；
2. 跑 `tools/validate.py`（结构、命名、引用、水体/ECO/双山）；
3. 生成 `.plan/proposals/<id>/diff.md`，并自动附加 `## Soft Audit`（统计本次提案新增和消除的急弯、断头、坡度等软告警）；
4. 涉及几何改动时自动渲染 `.plan/proposals/<id>/preview.png`（Before / After 局部并排对比图）；也可随时用 `python tools/plan.py preview --proposal <id> [--pad 80] [--out path.png]` 重绘；
5. 只有硬校验通过才提示可以 apply。

涉及街坊或设施前先跑 `python tools/plan.py sites --phase 3`（按目标阶段调整）。由 Agent 核对建筑实际占地，优先按道路、站场和升降坡组织预留。具体建筑留给玩家进游戏后确定。参照物、冲突分类、替代尺寸与复核边界见 [建筑数据与设施选址](CS2_FACILITIES.md)。提案后检查 `python tools/plan.py audit --proposal <id> --json` 的 services 和 siteChanges，特别核对原有覆盖转失联、站序、换乘、场站、绿道和失去试排候选的位置。原有提案需重跑 audit 才能看到新检查，不直接改旧 diff.md。

浏览器实时审阅：启动工作台后，访问 `city.html?proposal=<id>`，或在左栏「阶段对比 → 提案对比」下拉中选择该提案，即可用卷帘实时对比左（当前定稿，**实建为准**：已建按 Carto 观测、未建按规划余段）与右（提案候选）。左半的实建观测道路可点选：右栏显示实建道路详情（等级 / 实建长度 / Carto ID / 导出日），并经 `data/carto-links.json` 给出 `built` / `partial` / `planned` 状态与对应规划路（`kind=obsroad` 可深链；`road` 图层的实建路随 `groups.road` / `visSub` 与 `phaseOnly` 同口径隐藏）。

核对游戏已建道路时，先生成提案，再运行 `python .agents/skills/carto-sync/scripts/carto_sync.py run --fit-named --districts S1 --compare-proposal <id>`。配准通过后，脚本将单区道路证据写入提案目录的 `carto-roads.json`。重新打开提案，左侧仅显示该区 Carto 导出当天的道路，含街坊路、小巷、环岛和跨区道路在区内的部分，左侧阶段锁定。右侧仍按阶段显示候选规划。道路颜色按 Carto 类别和资产估算。这个附件仅供浏览器核对，静态预览、差异和 apply 仍以规划为基准。

`apply` 会：

1. 再校验一次候选数据；
2. 备份当前 `content/` 和 `manifest.json` 到 `.plan/backups/`；
3. 原子写入 `content/`；
4. 重建 `data/*.js`、`manifest.json`、PNG + sidecar；
5. 重建 Vite `dist/`；
6. 可选 `npm run smoke`。

失败会自动恢复备份并重建，不会留下半套数据。

## 6. 支持的操作

```json
{"op":"update","dataset":"traffic","id":"AR_S1_ARC","fields":{"notes":"..."}}
{"op":"add","dataset":"zoning","collection":"blocks","item":{ "...": "完整 block 对象" }}
{"op":"remove","dataset":"zoning","collection":"facilities","id":"FAC_EDU1"}
{"op":"set","dataset":"traffic","path":"meta.ui.views","value":[ "...": "完整视图数组" ]}
{"op":"replace","dataset":"strategy","value":{ "...": "完整 dataset 对象" }}
```

- `dataset`：`strategy` / `traffic` / `zoning`。
- `zoning` 的 `add` 必须给 `collection`（`blocks` 或 `facilities`）。
- `update` 不允许改 `id`；要换 ID 请 `add` 新项 + `remove` 旧项。
- `set` 只允许写 `meta.` 与 `interchangeCatalog.` 前缀路径（展示契约，例如 `meta.ui.views`、`meta.ui.defaultView`、`interchangeCatalog.ddi.level`）。工程视图表是两份数据集共用的一份：改了 traffic 就必须同步改 zoning，`validate.py` 会校验两者逐项一致（id / label / kind / bbox）。
- `replace` 会整体替换 dataset，风险最高；优先用细粒度 `update`/`add`/`remove`/`set`。

## 7. 三个阶段规划怎么落

规划规则不在这里重复；区名、路名后缀、坐标基准、分区/生态铁律见 [XUANTONG_PLAN.md](XUANTONG_PLAN.md)。

- **阶段策略**：`plan get --dataset strategy --layer circles --json` 读取九区。每区的 `coords` 是主外环，`holes` 是主外环的内环列表，`parts` 是附属多边形列表（每项为 `[外环, ...内环]`），`labelAt` 是区名锚点。坐标环由程序闭合。Python 可用 `tools/district_geometry.py` 的 `district_shape` 或 `district_mask` 读取整区。
- **地形先导（P1–P3）**：改任何道路/街区/设施之前先跑 `python tools/terrain.py audit --phases 1-3`；把提示分成“可以顺地形改线”“必须建设、需要整平/台地/桥隧”“现状已建、按实景为准”。不要把自然地形当唯一真值；重点是结合设计意图判断。
- **行政区调整**：成对调整共用边界，通过同一提案提交。`python tools/propose_districts.py .plan/districts.json` 可从宣彤底图和已审阅的区界导出候选提案。校验要求九区无面积重叠、无越界、无漏掉的可玩陆地。行政区可含内湖或港湾，计算道路与用地候选面时仍须叠加水体、红线、双山、地形和岸线退界。
- **路网**：新增道路用 `add`，`subType`、名称后缀、立交 `icType` 必须符合 plan doc；支道两端必须接现有道路。
- **区域**：`blocks`/`facilities`；设施名 canonical 在 `content/lexicon.json`；街区不得入水/压 ECO/双山。
- 不确定时先 `plan get --json`，不要凭记忆写坐标。

## 8. 回退

```powershell
# 列出备份
python tools/plan.py status --json

# 回退到指定备份
python tools/plan.py rollback --backup .plan/backups/<timestamp>-<id>
```

回退会恢复 `content/`，重建数据、PNG、前端 `dist/`，不需要手动清理。

## 9. 发布前检查

```powershell
npm run verify
npm run smoke
git diff -- content/
git status
```

- `npm run verify`：内容校验 + 生成物漂移 + TypeScript。
- `npm run smoke`：启动临时服务，用无头 Edge/Chrome 检查两页渲染（含城市建设三模式）、旧链接 302 和关键交互。
- 前端只有 `index.html` 与 `city.html`；旧 `traffic.html` / `zoning.html` 由服务端 302 到 `city.html`，`renders/*`、文档里的旧地址仍可用。合并页仍按 dataset 提案：交通草稿导出 `proposal-traffic-*`，用地草稿导出 `proposal-zoning-*`。
- 提交时只提交 `content/`、`src/`、`tools/`、`scripts/`、`docs/`、配置与生成物；不要提交 `node_modules/`、`dist/`、`.plan/`、`generated/`。
- 发布打 tag，tag message 记录 `contentHash` / `buildId`。

## 10. Agent 检查清单

- [ ] `plan.py status --json` 的 `buildCheck` 是 `ok`
- [ ] 新地图已 `--apply --build`，并理解旧坐标需要重规划
- [ ] 涉及道路/用地/设施前，已跑 `python tools/terrain.py audit --phases 1-3`，并记录哪些地形提示属于设计性整平/台地
- [ ] proposal 的 `operations` 只包含必要改动
- [ ] `plan.py propose` 0 error，已看过 `diff.md`（含 `## Soft Audit`）；有几何改动时已看 `preview.png`（或 `city.html?proposal=<id>`）
- [ ] `plan.py apply` 成功，备份路径已记录
- [ ] `npm run smoke` 通过
- [ ] `git diff -- content/` 与预期一致
- [ ] 提交 / tag / push

### 更新当前实建视图

完成 S1 对账并核对导出日期、配准和范围后，运行 `python tools/carto_current.py --review .plan/carto/<本次目录>`。非默认源追加 `--source <导出目录>`。只有配准已验证、源文件哈希和坐标变换均与审阅快照一致才更新 `data/carto-current.json`。刷新 `city.html` 检查实际道路、建筑轮廓及设施点。快照独立于提案，不能用规划线补齐未导出的公交线路。双山以 `data/twin-hills.json` 的 core 和 shoulder 分层复核，保留既有水塔。
