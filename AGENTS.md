# AGENTS.md — 宣彤市项目上下文与 Agent 工作流

> 本文件只放**项目级上下文、文档边界、前后端边界与 agent 操作规则**。
> 不在这里堆城市规划细节；规划内容在 [docs/XUANTONG_PLAN.md](docs/XUANTONG_PLAN.md)。
> 工程实现、API、构建与 CI 在 [README.md](README.md)。
> Agent 详细操作在 [docs/AGENT_WORKBENCH.md](docs/AGENT_WORKBENCH.md)。
> 玩家速查在 [docs/XUANTONG_MASTERPLAN.md](docs/XUANTONG_MASTERPLAN.md)。

## 1. 文档地图（先读哪一份）

| 你要做的事 | 先读 |
| :--- | :--- |
| 改城市布局、命名、道路分级、分区/生态规则 | **[docs/XUANTONG_PLAN.md](docs/XUANTONG_PLAN.md)**（规划宪章，强制） |
| 改前端、后端 API、构建、CI、一键启动 | **[README.md](README.md)** |
| 用 agent 读数据、导入地图、写 proposal、apply/rollback | **[docs/AGENT_WORKBENCH.md](docs/AGENT_WORKBENCH.md)** |
| 给玩家看的阶段/区/路网速查 | **[docs/XUANTONG_MASTERPLAN.md](docs/XUANTONG_MASTERPLAN.md)** |
| 改「城市建设」合并页（交通/用地/综合三模式、设施去重、图层顺序） | **[docs/CITY_WORKBENCH_MERGE.md](docs/CITY_WORKBENCH_MERGE.md)** |
| 改说明文案、提示语、岸线与道路描述 | **[docs/COPY_STYLE.md](docs/COPY_STYLE.md)**（现实 / 建造两层） |
| 改点选 / 平移手势 / 同址选单（几何拾取规则） | **[docs/CITY_INTERACTION_GUIDE.md](docs/CITY_INTERACTION_GUIDE.md)**（规则依据）＋ [docs/CITY_WORKBENCH_MERGE.md](docs/CITY_WORKBENCH_MERGE.md) §11.5（现值表） |
| 加快捷键 / 改快捷键说明 | **`src/pages/city/shortcuts.ts`**（唯一事实源：`?` 帮助面板由这张表生成，`main.ts → runShortcut()` 分发） |
| 改城市建设页渲染（**色块/线网已默认 Canvas 绘制**，标签/设施/选中留 SVG） | **[docs/CITY_CANVAS_RENDER_GUIDE.md](docs/CITY_CANVAS_RENDER_GUIDE.md)**（架构、缓存、`?renderer` 回退、验收） |
| 改类型 / 加新模块 / 想摘 `@ts-nocheck` | **[docs/TYPECHECK.md](docs/TYPECHECK.md)**（哪些文件真在被检查、四个大模块的迁移顺序） |
| 改地形 / 高程 / 等高线 / 坡度审计、Carto 导入与配准 | **[docs/TERRAIN.md](docs/TERRAIN.md)**（原始导出、派生资产、P1–P3 审计、整平原则） |

**任何会话在修改 `content/*.json` 前，必须先读 `docs/XUANTONG_PLAN.md`。** 规划命名、坐标基准、九大区、六门户、六级道路后缀、纯数字地铁、公共机构名称都以该文件为准。

## 2. 项目定位

这是一个 **AI-native、基于地图的城市规划工作台**，面向《都市：天际线2》：

- 输入：一张游戏地图截图；
- 后端：把地图落成 1600×1600 底图，规划阶段策略、路网与区域，定稿写入 `content/`；
- 前端：Vite + TypeScript **两页**工作台（`index.html` 发展阶段 / `city.html` 城市建设），通过只读 API 展示和微调；
- Agent：用 `tools/plan.py` 读取、提案、写回、回滚，不直接手改数据。

目标不是通用 GIS，也不是多用户 SaaS。**不要为了“框架完整”引入不必要的前端规范、状态库或后端服务。**

## 3. 前后端边界

```text
src/ (Vite + TS 前端)  ──HTTP──▶  tools/serve.mjs (本地只读 API + 静态服务)
                                      │
                                      ▼
                              content/*.json + manifest.json
                                      ▲
                                      │ 定稿/备份/校验
                              tools/plan.py (agent 写回)
                                      │
                                      ▼
                              data/*.js + renders/*
```

- **后端内容**：`content/*.json` 是唯一事实源；`tools/validate.py`、`tools/build.py`、`tools/plan.py`、`tools/render_maps.py` 负责校验、定稿、写回与出图。
- **后端 API**：`tools/serve.mjs` 提供 `/api/state`、`/api/manifest`、`/api/map`、`/api/content/:dataset`；只读，不写文件。
- **前端**：`src/` 只通过 `/api` 取数，**不直接 import `content/`**；前端可替换/美化而不动规划数据。
- **页面**：只有两页入口——`index.html`（发展阶段）与 `city.html`（城市建设，默认 `?mode=integrated`，另有 `traffic` / `zoning`）。旧 `traffic.html` / `zoning.html` 不再是文件，由 `tools/serve.mjs` 与 Vite dev 中间件 302 到 `city.html`；不要在文档或环境里重新生成这两个页面。
- **启动契约**：首帧前 `#stage` 隐藏（`opacity: 0`），每页 boot 结束（`render()` 之后）给 `.app` 加 `is-ready` 才淡入；`#map-veil` 延迟 200ms 淡入，6s 兜底。新增页面必须照抄，否则会闪“原始底图”（smoke 有断言）。boot 只渲染一次：`setMode(mode, true)` → `focusView()` → `render()` → `is-ready`。
- **视图契约**：`content/*.json → meta.ui.views` 是全工作台唯一一份工程视图表；两份数据集必须逐项一致（id / label / kind / bbox），`validate.py` 会直接报错。`kind ∈ overview | phase | district`，前端按它分组，不再做 id 别名。改视图清单走 `plan.py propose` 的 `set` 操作（`{"op":"set","dataset":"traffic","path":"meta.ui.views","value":[...]}`，只允许 `meta.` 前缀）。
- **合并页分层**：`src/pages/city/` 下 `traffic-layer.ts`（路网/轨道/公交/水运/航空）、`zoning-layer.ts`（色块/用地结构）、`sites.ts`（跨数据集设施去重后的一枚标记）、`layers.ts`（模式预设 + 图层组 + 综合筛选预设）、`main.ts`（唯一相机/阶段/选中/标签/分屏场景编排入口）。模式只给图层勾选一个默认值，之后以勾选状态为准；分屏对比把整个场景画两遍再 clipPath 切半，左右阶段任选、三个模式都有。左栏按模式分家：综合=阶段对比+筛选+定位，交通=阶段对比+交通编辑，用地=阶段对比+用地编辑；模式切换在页头阶段行，命令栏第一项才是视图。**岸线默认关（按需叠加）**：它与滨水绿道共线，常开等于把同一条水边线画两遍；入口是 `#btn-shore` / `细调图层` 的「岸线（按需）」/「岸线堤防」预设，叠加时与岸线共线的绿道按几何判定让位（`collinearShoreGreenways()`），不要改回默认开启。岸线图例是「4 类做法行 + 岸段定位下拉」，别恢复平铺按钮；`linkedRoadId` / `linkedShoreId` 只表示陆侧退线接驳（不是沿路建堤岸），`shoreType` / `shoreNote` 才是这条路的沿岸做法。**交通模式不生成用地街区名 / 片区名**；地铁站用线路色圆环（`metro-symbol.ts` / `metro-stations.ts`，有设施的站在 `sites.ts` 画），三个模式常显，公交细点才按需打开。
- **展示契约**：阶段轴、视口、岸线样式、指南文案等约定在 `content/*.json` 的 `meta.ui`；前端运行时校验未知岸线/断引用/计数不一致并显示黄色提示条。
- **一键启动**：`start.bat` 启动 `tools/serve.mjs`，同时提供 API 与 `dist/` 静态页；只起一个 Node 进程。
- **开发**：`npm run dev` 使用 Vite dev server，`vite.config.ts` 内置同形状 `/api` 中间件。

## 4. 单一事实源与生成物

- **只改**：`content/strategy.json`、`traffic.json`、`zoning.json`、`lexicon.json`、`map.json`。
- **生成物（不要手改）**：`data/*.js`、`manifest.json`、`renders/*`、`dist/*`。
- **地图**：`content/map.json` 记录来源、裁剪/旋转、master/full4k 哈希与 `mapId`；导入新图后旧坐标必须重规划。
- **地形**：`assets/terrain/raw/carto-20261214/` 是只读原始 Carto 导出；`assets/terrain/*-1600.*` 由 `tools/terrain.py` 派生，不要手改；`content/map.json` 的 `terrain` 记录配准、原始/派生哈希与统计，细节见 [docs/TERRAIN.md](docs/TERRAIN.md)。**地形是参考层，不是唯一真值**：必要的整平、台地、填挖、桥隧是设计的一部分；审计结果只作复核提示。当前优先范围是 **P1–P3**。
- **草稿**：浏览器只存 `cs2_ui_v2:*` 与 `cs2_draft_v2:*`；草稿带 `baseContentHash`，内容变化后旧草稿不载入但保留导出入口。不要把整份数据塞进 `localStorage`。

## 5. Agent 工作流

```powershell
# 1. 读现状
python tools/plan.py status --json
python tools/plan.py get --dataset traffic --id IC_WEST_TURB --json

# 2. 导入地图（先 dry-run 看 .plan/map-previews/，再 apply）
python tools/plan.py map import --image "C:\path\to\map.png"
python tools/plan.py map import --image "C:\path\to\map.png" --rotate 180 --crop 120,80,1820,1780 --apply --build

# 2.5 地形（Carto 高程/水深）：先 status，改道路/用地前看 P1–P3 审计
python tools/terrain.py status --verbose
python tools/terrain.py audit --phases 1-3
python tools/terrain.py sample --x 611 --y 834
# 重新导入 Carto：python tools/terrain.py import --apply --build（自动备份 map.json）

# 3. 写 proposal -> 沙箱校验 -> 看 diff
python tools/plan.py propose --file proposal.json

# 4. 应用（自动备份/校验/重建；失败自动回退）
python tools/plan.py apply --proposal 20261207-01

# 5. 回退
python tools/plan.py rollback --backup .plan/backups/<timestamp>-<id>
```

硬规则：

1. **禁止直接手改 `content/*.json`**；必须走 `propose` → `apply`。
2. 禁止手改 `data/*.js`、`manifest.json`、`renders/*`、`dist/*`。
3. 禁止手改 `assets/terrain/**`。原始导出和派生资产由 `tools/terrain.py` 管理；地形导入走 `python tools/terrain.py import --apply`（先备份 `content/map.json`）。**地形审计不是法律**：必要的整平、台地、填挖、桥隧可以改变自然地形，重点片区不因坡度提示被否定；当前先服务 P1–P3。
4. `apply` 前必须看过 `.plan/proposals/<id>/diff.md`。
5. 改完跑 `npm run verify`；有浏览器时再跑 `npm run smoke`。
6. 提交前 `git diff -- content/` 必须与预期一致；提交/发布打 tag。

## 6. 内容模型与多地图决策

**当前选择：单活跃地图。**

- `content/` 就是当前地图的数据；`content/map.json` 里的 `mapId` / `cityName` / `planDoc` 标识它。
- 原因是：正常玩法只沿一张城市地图推进，多地图是扩展功能，不值得提前引入目录/迁移/选择器复杂度。
- 未来扩展路径（已定，不现在实现）：
  ```text
  content/maps.json                 # { active: "xuantong", maps: [...] }
  content/maps/<mapId>/map.json
  content/maps/<mapId>/strategy.json
  content/maps/<mapId>/traffic.json
  content/maps/<mapId>/zoning.json
  content/maps/<mapId>/lexicon.json
  ```
  - `plan.py` 增加 `--map <id>`；
  - API 增加 `/api/maps/:id/...`；
  - 前端增加地图选择器。
- 在真正做第二张地图前，保持 `content/` 单活跃地图，避免无收益的抽象。

## 7. 工程红线（Definition of Done）

每次改动后必须：

1. `python tools/validate.py`：结构、命名、跨文件引用、水体/ECO/双山 0 error。
2. `python tools/build.py` + `python tools/build.py --check`：`data/*.js`、`manifest.json` 无漂移。
3. `node tools/check_html_js.cjs` + `node tools/contract_test.cjs` + `node tools/ui_logic_test.cjs` + `npm run typecheck` + `npm run build:web`：页面入口、UI 契约、草稿/提案/导入、TS、Vite 零报错。
   > `npm run typecheck` 现在开着 `strictNullChecks` + `noImplicitAny`：`src/shared/*`、`pages/index/*`、
   > `city/metro-*.ts` 全量检查；`city/main.ts`、`traffic-layer.ts`、`zoning-layer.ts`、`sites.ts` 仍是
   > `// @ts-nocheck`，**新代码不要再加**，迁移顺序见 [docs/TYPECHECK.md](docs/TYPECHECK.md)。
4. 有 Edge/Chrome 时 `npm run smoke`：两页渲染（城市建设默认综合、三模式、任选两阶段分屏、综合筛选）、旧链接 302、地图/立交图加载、阶段切换、缩放交互通过。
5. 改了坐标/名称/图例：`python scripts/render_maps.py` 重绘并用 `read_file` 查看 PNG。
6. 规划命名 100% 符合 [docs/XUANTONG_PLAN.md](docs/XUANTONG_PLAN.md) 第 3 章；零旧称残留。
7. 涉及道路 / 用地 / 设施调整时，先跑 `python tools/terrain.py audit --phases 1-3` 看自然地形提示；它只作复核，不阻断，不替代设计判断。

## 8. 快速命令

```powershell
start.bat                         # 一键启动：构建过期则重建，然后起 API + 静态服务
python tools/plan.py status --json
npm run verify                    # content 校验 + 生成物漂移 + TypeScript
npm run terrain:status            # Carto 地形数据集、配准与派生资产
npm run terrain:audit             # P1–P3 道路/街区/设施自然地形提示
npm run smoke                     # 无头浏览器冒烟（两页 + 三模式 + 旧链接 302）
npm run perf                      # 无头浏览器性能基准（.plan/perf/latest.json）
npm run visual:baseline           # 渲染改动的像素基线（.plan/visual/baseline）
npm run visual:capture            # 改完后再拍一组（.plan/visual/current）
npm run visual:canvas             # canvas↔svg 1:1 位图门禁（tools/canvas_check.mjs）
npm run visual:diff               # 像素门禁：超阈值非零退出
python tools/build.py             # 生成 data/*.js + manifest
python scripts/render_maps.py     # 重绘 5 张 PNG + sidecar
```
