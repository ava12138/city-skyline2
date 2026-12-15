# 宣彤市 · 地图工作台（工程说明）

> 本文件只讲**工程实现**：前后端边界、API、构建、启动、CI。
> 城市规划内容见 [docs/XUANTONG_PLAN.md](docs/XUANTONG_PLAN.md)；说明文案规范见 [docs/COPY_STYLE.md](docs/COPY_STYLE.md)；项目上下文与 agent 工作流见 [AGENTS.md](AGENTS.md)；agent 操作细节见 [docs/AGENT_WORKBENCH.md](docs/AGENT_WORKBENCH.md)；玩家速查见 [docs/XUANTONG_MASTERPLAN.md](docs/XUANTONG_MASTERPLAN.md)。
> 地形（Carto 高程/水深、配准、派生资产、P1–P3 坡度审计）见 [docs/TERRAIN.md](docs/TERRAIN.md)。

## 1. 架构：前后端分离

```text
src/ (Vite + TypeScript) ── HTTP /api ──▶ tools/serve.mjs (只读 API + 静态服务)
                                                │
                                                ▼
                                        content/*.json + manifest.json
                                                ▲
                                                │ 定稿 / 校验 / 备份
                                        tools/plan.py (agent 写回)
                                                │
                                                ▼
                                        data/*.js + renders/*
```

- **前端**：`src/`，Vite 多页（`index` / `traffic` / `zoning`），只通过 `/api` 取数，不直接 `import content/`。前端可以单独替换、美化，不影响规划数据。
- **后端内容**：`content/*.json` 是唯一事实源；`tools/validate.py` 校验，`tools/build.py` 生成 `manifest.json` 与 `data/*.js`，`tools/plan.py` 负责 agent 写回，`tools/terrain.py` 负责 Carto 地形导入/配准/审计，`scripts/render_maps.py` 出 PNG。
- **后端 API**：`tools/serve.mjs`，零依赖 Node，只读，不写文件；同时服务 `dist/` 静态页。
- **一键启动**：`start.bat` → `scripts/start.ps1` → `node tools/serve.mjs`。只起一个 Node 进程；Vite 仅在不构建过期时运行。
- **开发**：`npm run dev` 启动 Vite dev server，`vite.config.ts` 内置同形状 `/api` 中间件，不需要额外后端进程。

这不是“重后端”：没有数据库、没有 Web 框架、没有多用户。**定稿数据在 `content/`，展示在 `src/`，写回在 `tools/plan.py`。**

### API

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| GET | `/api/health` | `{ ok, contentHash, buildId }` |
| GET | `/api/state` | 一次返回 `manifest + map + strategy + traffic + zoning`，前端主入口 |
| GET | `/api/state?include=strategy,traffic` | 只返回指定数据集（`manifest` 总会被带上），页面按需取数 |
| GET | `/api/manifest` | 构建清单 |
| GET | `/api/map` | 地图来源/裁剪/哈希，以及 `terrain` 地形配准元数据 |
| GET | `/api/maps` | 当前活跃地图；多地图扩展预留 |
| GET | `/api/content/:dataset` | `strategy` / `traffic` / `zoning` / `lexicon` |

`tools/serve.mjs` 会把解析后的 JSON 与 `/api/state` 的 gzip 响应按文件 mtime 缓存；`/assets/*-<hash>.*` 使用一年 immutable 缓存，HTML 使用 `ETag` + `no-cache` 重新验证。页面只请求自己需要的数据集：路网页不拉 `zoning`，区域页/首页不拉未使用的 `map`。

## 2. 一键启动

```text
双击 start.bat
→ 检查 Node / 依赖
→ dist/ 不存在或过期时执行 npm run build
→ node tools/serve.mjs --open
→ http://127.0.0.1:5755/
```

- 端口 5755 被占用自动顺延；`Ctrl+C` 停止。
- 首次会执行一次 `npm install` 和 `npm run build`。
- 日常运行不跑 watcher；资源占用就是一个 Node 静态/API 进程。
- 开发前端：`npm run dev`（Vite + HMR，端口 5173）。

## 3. 目录结构

```text
cs2-plan/
├─ start.bat / scripts/start.ps1   # 一键启动
├─ content/                        # 后端唯一事实源
│  ├─ strategy.json / traffic.json / zoning.json
│  ├─ lexicon.json                 # 命名/后缀/设施标准
│  └─ map.json                     # mapId / 来源 / 裁剪 / 哈希
├─ src/
│  ├─ shared/                      # data(API) / camera / storage / dom / types / cityIndex
│  └─ pages/                       # index（发展阶段）/ city（城市建设三模式）两个入口
├─ index.html / city.html          # traffic.html、zoning.html 已合并，旧链接 302 到 city.html
├─ tools/
│  ├─ serve.mjs                    # 生产：只读 API + dist 静态服务
│  ├─ plan.py                      # agent：status/get/propose/apply/rollback
│  ├─ build.py                     # content -> data/*.js + manifest.json
│  ├─ validate.py                  # 结构/命名/引用/水体/ECO/双山/公交沿路与覆盖
│  ├─ transit_geometry.py          # 道路拓扑图、投影吸附与沿路几何共享库
│  ├─ transit_network.py           # 基于路网与用地的公交线网生成器与覆盖率报告
│  ├─ transit_spec.json            # BRT / 常规公交 / 微循环 / 电车 / 停保场设计规格
│  ├─ map_import.py                # 截图 -> 1600/3200 底图 + map.json
│  ├─ terrain.py                   # Carto 高程/水深 -> 配准 + 派生资产 + P1–P3 坡度审计
│  ├─ smoke.mjs                    # 无头 Edge/Chrome 冒烟
│  └─ check_html_js.cjs            # 页面入口 + 生成数据检查
├─ scripts/
│  ├─ verify.ps1 / build.ps1 / render.ps1
│  ├─ render_maps.py               # PNG + sidecar
│  ├─ generate_organic_traffic.py / generate_organic_zoning.py
│  ├─ stitch_map.py / fetch_interchange_photos.py
│  └─ sync_data.py                 # tools/build.py 兼容包装
├─ data/                           # 生成的导出快照（页面不读）
├─ dist/                           # Vite 构建产物（忽略）
├─ assets/                         # 底图、立交照片、原始截图、标签页图标
├─ assets/terrain/                  # Carto 原始归档 (raw/) + 1600 派生高程/坡度/阴影/水深/等高线
├─ renders/                        # 策略、路网与各期分区详图 PNG + sidecar
├─ manifest.json                   # contentHash / buildId / 文件哈希 / 计数
├─ docs/
│  ├─ XUANTONG_PLAN.md             # 规划宪章（地图具体内容）
│  ├─ XUANTONG_MASTERPLAN.md       # 玩家实战手册
│  ├─ TERRAIN.md                    # 地形数据、配准、整平原则与 P1–P3 审计
│  └─ AGENT_WORKBENCH.md           # agent 操作手册
├─ package.json / package-lock.json
├─ tsconfig.json / vite.config.ts
├─ requirements.txt
└─ .github/workflows/verify.yml
```

## 4. 常用命令

```powershell
start.bat                         # 一键启动
npm run dev                       # Vite 开发服务器（带 /api）
npm run build                     # 校验 content + 生成 data/manifest + tsc + vite
npm run build:web                 # 只做 tsc + vite（不碰 content）
npm run typecheck                 # tsc --noEmit
npm run smoke                     # 临时服务 + 无头浏览器两页冒烟（三模式 + 旧链接 302）
npm run perf                      # 无头浏览器性能基准（结果写 .plan/perf/latest.json）
npm run terrain:status            # Carto 地形数据集、配准与派生资产
npm run terrain:audit             # P1–P3 地形提示（道路纵坡 / 街区坡度 / 设施点位）

# 浏览器类脚本的调试端口（smoke/perf/canvas/visual）不再写死：Windows 的保留端口段
# （Hyper-V/WSL，netsh int ipv4 show excludedportrange protocol=tcp）会让落在里面的端口
# bind 失败，表现是"浏览器起来了但没有 DevTools 端口、页面永远不 ready"。tools/net_port.mjs
# 的 pickPort() 会从默认端口往上挑一个能 bind 的，并在换了端口时打印 [INFO]。

python tools/validate.py          # content 门禁（含公交沿路、站点、停保场与覆盖率校验）
python tools/transit_network.py --report  # 输出公交线网里程、站数与五项覆盖率报告
python tools/build.py             # data/*.js + manifest.json
python tools/build.py --check     # 生成物是否漂移
python tools/plan.py status --json
python tools/terrain.py status --verbose
python tools/terrain.py sample --x 611 --y 834 --json
python tools/terrain.py audit --phases 1-3   # 只作提示，不阻断；P4–P5 之后再做
python scripts/render_maps.py     # 重绘规划图 PNG + sidecar

powershell -ExecutionPolicy Bypass -File scripts/verify.ps1
powershell -ExecutionPolicy Bypass -File scripts/build.ps1
powershell -ExecutionPolicy Bypass -File scripts/render.ps1
```

环境：Node 20.19+ 或 22.12+、Python 3.9+（Pillow/numpy/scipy/matplotlib/contourpy）。渲染需要 Windows Microsoft YaHei 字体。

## 5. 数据流与定稿

1. 规划/agent 修改 `content/*.json`（agent 走 `plan.py propose → apply`）。
2. `tools/validate.py` 校验结构、命名、跨文件引用、水体/ECO/双山。
3. `tools/build.py` 生成 `data/*.js`（导出快照）与 `manifest.json`（contentHash/buildId/文件哈希）。
4. `scripts/render_maps.py` 重绘规划图 PNG + sidecar。
5. `npm run build:web` 只构建前端；前端运行时从 `/api/state` 取最新定稿数据，不需要为数据变更重新打包。

`data/*.js` 仍保留，用于导出/兼容/审计，但页面运行**不依赖**它。

### 地图导入

```powershell
python tools/plan.py map import --image "C:\path\to\map.png"
python tools/plan.py map import --image "C:\path\to\map.png" --rotate 180 --crop 120,80,1820,1780 --apply --build
```

- 默认 dry-run 到 `.plan/map-previews/`；
- `--apply` 写 `assets/map-master.jpg`、`assets/map-full-4k.jpg`、`content/map.json`；
- `--build` 依次重建 data、PNG + sidecar、dist；
- 源图归档到 `assets/maps/<timestamp>/source.*`，和 `content/map.json` 一起提交，否则校验会报 source missing；
- 导入新图后，旧坐标必须重新规划。
- 导入新图后，旧坐标必须重新规划；地形配准（`content/map.json → terrain`）也要用 `tools/terrain.py import` 重新登记并核对 `waterMaskIoU`。

### 地形导入与配准（Carto）

```powershell
# dry-run：读取 Carto 导出的 Elevation/Depth 与 GeoJSON，打印配准和统计
python tools/terrain.py import
# 归档原始导出、生成 1600 派生资产、写 content/map.json 的 terrain 块并 build
python tools/terrain.py import --source "%USERPROFILE%\AppData\LocalLow\Colossal Order\Cities Skylines II\ModsData\Carto" --dataset carto-20261214 --apply --build
```

- 原始导出归档在 `assets/terrain/raw/<dataset>/`（当前 `carto-20261214`）；派生文件写到 `assets/terrain/`，不要手改。
- 地形配准以 `strategy.meta.canvas.playableRect` 为准，不旋转；高程/水深栅格与地图像素的对应关系统一记录在 `content/map.json → terrain.registration`，并用 `map-master.jpg` 水体掩膜复核（当前 `waterMaskIoU=0.8384`）。
- `tools/validate.py` 校验原始/派生文件存在、哈希与尺寸；派生文件计入 `manifest.json`。
- **地形是参考层，不是唯一真值**：必要的整平、台地、填挖、桥隧是设计的一部分；`terrain.py audit` 的坡度提示不阻断、不替代设计判断。当前先聚焦 **P1–P3**，P4–P5 随后扩。
- 完整说明见 [docs/TERRAIN.md](docs/TERRAIN.md)。

## 5.1 UI 契约（展示约定收回数据）

前端不再用硬编码的阶段按钮、视口 `BMS`、岸线 if/else、指南文案。各数据集的 `meta.ui` 提供稳定展示契约：

```json
{
  "meta": {
    "ui": {
      "views": [{ "id": "p12", "label": "P1-P2 主城", "bbox": [75, 415, 1075, 1100] }],
      "defaultView": "p12",
      "defaultPhase": 5,
      "copy": {
        "guideTitle": "交通工作台使用指南",
        "emptyTitle": "交通工作台使用指南",
        "guide": [{ "title": "高速不穿城。", "body": "..." }]
      }
    }
  }
}
```

同时从代码搬到数据的字段：

- `phases[].label` / `meta` / `disabled`：阶段轴由 `data.phases` 生成，不再手写 P1–P5；
- `subTypes[].order` / `shortName` / `labelPriority` / `defaultVisible`：渲染顺序、侧栏短名、标签优先级、默认图层；
- `shoreClasses[].pattern` / `lineWidth` / `underlayWidth` / `dash` / `tickSpacing` / `tickLength`：岸线制图规则；
- `Feature.deferred: boolean`：替代“名称/备注正则猜预留”；
- `meta.ui.views` / `defaultView`：视口预设，替代前端 `BMS`；
- `meta.ui.copy`：右侧指南、空状态、岸线图例说明。

运行时契约检查在 [src/shared/contract.ts](src/shared/contract.ts)：

- `shorelines[].shoreClass` 未注册：保留降级样式，同时页面底部黄色提示条 + console warning；
- `linkedRoadId` / `linkedShoreId` 找不到：不崩溃，提示数据引用异常；
- `features.length` 与 `manifest.counts` 不一致：黄色提示条。

后端 [tools/validate.py](tools/validate.py) 同步校验上述字段；[tools/contract_test.cjs](tools/contract_test.cjs) 覆盖未知岸线、断引用、计数不一致三种告警。

## 5.2 前端草稿、提案与分屏

- **草稿状态**：页面底部明确显示 `已同步定稿` / `已恢复本地草稿` / `草稿已暂存` / `草稿写入失败` / `本地草稿基于旧版本`；配额或权限失败不再静默。
- **旧版本草稿**：不会覆盖当前定稿，但保留在内存中，可通过“导出旧草稿”取回。
- **导出变更提案**：按数据集/集合生成 `add` / `update` / `remove` 操作，附 `baseContentHash`、`buildId`，可直接交给 `plan.py propose`；旧版本草稿禁用提案导出。
- **导入校验**：交通/区域导入先检查 `meta`、`phases`、几何、类型和引用，失败时保留原草稿；名称/备注在搜索、tooltip、图例中按文本渲染。
- **分屏布局**：左右栏可折叠，`Alt+[` / `Alt+]`；`Alt+M` 或“地图独占”隐藏双栏。窗口/resize/折叠后保留地图中心与缩放；窄窗口工具条换行，不再横向滚动。
- **同页联动**：区域设施的“接入参考”不再跳页，直接在同页选中并聚焦对应交通要素；岸线 ↔ 滨水道路、街区 → 设施、设施 → 街区全部走 `selectAndFocus()`，复用 `mode` / `phase` / `sel` / `kind` / `shore` 参数。

## 5.3 城市建设合并页（city.html）

`traffic.html` 与 `zoning.html` 已合并为 **`city.html`**，一个相机、一个 SVG、三种模式；`content/traffic.json` 与 `content/zoning.json` **保持分离**（`plan.py propose/apply/rollback`、`validate.py` 的分区/公交/岸线校验都不变）。

| 模式 | 查看地址 | 默认可见 |
| :--- | :--- | :--- |
| 综合（默认） | `city.html?mode=integrated`（无参数时） | 色块（半透明）+ 骨架路网 + 轨道 + 设施叠加，用于总图核对（岸线按需） |
| 交通 | `city.html?mode=traffic` | 道路/铁路/地铁 1–4/电车/BRT/公交/微循环/水运/航空 + 交通类设施（枢纽、场站、货站）；岸线按需 |
| 用地 | `city.html?mode=zoning` | 665 块用地色块（P5）、14 类色卡、全部公共设施；路网压暗为不可点背景，轨道关闭，岸线按需 |

- **左栏按模式分家（自 2026-12 v3 起）**：
  - `综合`：阶段对比 → 综合筛选（5 个镜头预设 + `细调图层` 抽屉）→ 快速定位。
  - `交通`：阶段对比 → 交通编辑（读法 / 5 大类 / 19 细类 / 地铁线路 / 累积·预留·堤岸 / 立交图谱 / 站点 / 图例，检索框并入抽屉顶部）。
  - `用地`：阶段对比 → 用地编辑（用地结构 / 14 类色卡 / 9 类设施，检索框并入抽屉顶部）。
  - 模式切换在**页头阶段行**（`综合 / 交通 / 用地` 分段），命令栏第一项才是 `视图`；两者不再混在同一行。
  - 阶段对比三个模式都在：同一组控件，分屏内容跟随当前模式（综合=色块+路网+设施，交通=只路网，用地=只有色块与设施）。
- **工程视图只有一套**：`content/*.json → meta.ui.views` 两份数据集必须完全一致（id / label / kind / bbox），`validate.py` 会报错；`kind` 分 `overview | phase | district`，下拉按「全景 / 阶段 P1–P5 / 分区 S1–S9」分组。阶段视图的 bbox 是该阶段开工分区的并集，不再出现 phase 与 district 混用、id 冲突（旧 `p12`/`east` 别名、`s3_east` 别名已删除）。
- **分屏对比是场景级的**：左右各选一个阶段（默认 左 P1 / 右 P5），`main.ts` 把整个场景（色块 + 路网 + 轨道 + 设施 + 标签）各画一遍再用 clipPath 切半；分屏期间只读（场景 `pointer-events: none`、清空选中），点阶段轴会退出对比。
- **工作台字号与密度**：UI chrome 基线 14px、按钮 13px、卡片标题 13px、行文本 13px、状态栏 12.5px；未单独指定字号的 `<small>` 有 11.5px 下限（否则按 80% 掉到 10px）。栅格行高 56 / 76 / 44 / 1fr / 26，左栏 280px、右栏 328px（1180/1024 再按断点收窄），1440×900 下地图可视区 832×698。滑块给到 16px 命中高度、折叠行 26px、小按钮 ≥22px，并有全局 `:focus-visible` 焦点环。
- **岸线按需叠加（自 2026-12 v3.2 起）**：滨水绿道和岸线画的是同一条水边线，所以岸线默认**关闭**。入口有三个：交通编辑块点「堤岸 / 自然岸线」（叠加并进入堤岸阅读态：压暗其它图层、显示岸线图例）、综合模式 `细调图层` 勾「岸线（按需）」（只叠加、不压暗）、「岸线堤防」镜头预设（两者都做）。岸线打开时，与岸线共线的滨水绿道（≥55% 顶点落在任一岸线线段 14px 内，按几何判定、P5 当前 5 条）不再单独描线，图例会写“已隐藏 N 条”，避免同一条线画两遍；旧链接 `?shore=SH_...` 和搜索/图例选中岸线会自动把该层带出来。实现见 `layers.ts → MODE_PRESETS`、`main.ts → #btn-shore / setGroup / applyFilter`、`traffic-layer.ts → collinearShoreGreenways()`。
- **岸线图例与关联语义**：HUD 不再把岸线逐段平铺成按钮（实测会盖住约 1/3 地图），改为「4 类做法行 + 一行按 S1–S9 分组的岸段定位下拉」，高度约 250px（占地图约 19%）；分类行悬停可看该类做法说明（`shoreClasses[].cs2Build`，例如“分段堤岸”=只在码头口铺短段窄堤岸、其余接回自然缓坡）。`shorelines[].linkedRoadId` 与 `features[].linkedShoreId` **只表示陆侧退线接驳关系**（如东湾大道 → 东湾半岛原生态礁石海岸，退线 70m、零堤岸），不代表道路要贴着堤岸修；道路自己的 `shoreType` / `shoreNote` 才描述这条路沿岸怎么处理（自然退线 / 硬质堤岸 / 局部短段）。检查器分别显示岸线类型与“本路沿岸做法”。
- **交通模式只画交通（参考 Apple 地图公共交通模式的阅读规范）**：放大后不再冒出街区名 / 片区名——`zoning-layer.ts` 的标签只在非 `traffic` 模式生成（`zoning-block-label` / `zoning-district-label`）。地铁站从“和公交站一样的小圆点”改成**线路色圆环**：白底圆盘 + 线路色描边，换乘站一线一段弧（1/3/4 号线一眼可读），有设施的站在 `sites.ts` 里直接画成圆环，没有设施的站由 `metro-stations.ts` 补画；地铁站**三个模式常显**，公交 / 电车细站仍由交通编辑里的「显示公交 / 电车细站（地铁站常显）」按需打开。符号与命名集中在 `metro-symbol.ts`（`drawMetroRoundel` / `metroLinesText`）。河口新都的 1/4 号线站已合并为同点换乘（`plan.py` 提案 `merge-hjkxd-interchange`）。
- **用地模式（参考 Apple 地图探索模式的 POI 规范）**：色块、色卡与设施点不变，地铁站在色块上以同样的线路色圆环呈现（不画轨道线），重要车站一眼可辨；道路/铁路压暗成背景，**不再额外画路名和“预留”角标**，标注只留片区名 / 街区名 / 设施名；放大到街区级仍保留街区名，命名与统计不受影响。
- **模块边界**：`src/pages/city/traffic-layer.ts`、`zoning-layer.ts`、`sites.ts`、`metro-stations.ts`、`metro-symbol.ts`、`layers.ts`（模式预设 + 图组 + 筛选预设）、`context.ts`（host 接口）、`main.ts`（唯一相机/阶段/选中/URL/标签/场景编排入口）。图层只往 `main.ts` 传入的 `DocumentFragment` 追加，`appendPriorityLabels` 每个场景只调用一次，避免两套避让互相压盖；避让器按 CJK/拉丁分别估宽、按文本基线取框（底部多留 7px），并接收路牌/线路牌/“预留”角标/门户圆点占用的矩形（`occupied`）。
- **图层顺序**：底图 → 策略/ECO → 用地色块 → 岸线 → 道路 → 铁路 → 地铁 → 电车/BRT/公交 → 水运/航空 → 设施点 → 标签/路牌 → 选中覆盖层。
- **设施去重**：`src/shared/cityIndex.ts` 在运行时把两侧数据合成“一站一标记”：先认 `facilityRef`，再认同坐标，最后认 ≤12px + 名称包含；`traffic.features` 里被合并的点不再单独绘制，设施的检查器会列出全部交通侧角色（例如 `FAC_S2_WEST_DEPOT` 同时列出 `TN_DEP_S2W` 与 `TN_TRAM_DEP_W`）。**不删除任何交通点或设施数据**，去重只发生在渲染与索引层。
- **地图注记屏幕恒定**：`#svg-main` 上的 `--lu = 1 / zoom`（`main.ts → applyLabelScale()`）驱动路名 / 站名 / 分屏标注的字号，标签碰撞盒与选中名牌同步换算，所以全景下注记仍是 13px 可读，而导出图纸拿到的始终是基准字号（`export.ts` 烘焙时乘回 `data-zoom`）。路线牌 / 地铁牌 / 预留角标在 `zoom < 0.95` 时由 `.zoom-gated` 隐藏（4–9px 读不出编号），但导出照旧保留。
- **站点跟着线路走**：`layers.ts` 的 `subtypeOn()` 是“这条细类此刻画不画”的唯一真值，`siteHasVisibleNetwork()` / `metroSymbolOn()` 用它决定站点标记与地铁圆环是否留图——把路网全关掉，地图上不再剩下孤零零的站场点；交通模式另有「场站 / 设施标记」开关可整层收起。
- **标签页图标**：`assets/favicon.svg`（朱红牌面 + 环线穿站，亮 / 暗两套底色）+ `assets/favicon-32.png` 兜底，两页 `<head>` 各引一次；`src/shared/theme.ts → applyTheme()` 同步 `<meta name="theme-color">`，切主题时浏览器标签底色跟着页面。
- **双草稿/双提案**：交通与用地各自保存草稿、各自导出提案、各自重置导入；状态栏两个 chip 分别显示，不合并成一个模糊的“已保存”。
- **旧链接**：`/traffic.html?...` → `302 /city.html?mode=traffic&...`，`/zoning.html?...` → `302 /city.html?mode=zoning&...`（`tools/serve.mjs` 与 Vite dev 中间件都处理）；`renders/*`、文档与旧书签不会失效。
- 设计与分阶段说明见 [docs/CITY_WORKBENCH_MERGE.md](docs/CITY_WORKBENCH_MERGE.md)。

## 5.4 交互性能约定（热路径）

渲染层现状：城市建设页**默认走 Canvas**（色块、路网/轨道/公交/水运/航空线、地铁线画在 `#stage` 里的一张 1600×1600 `#scene-canvas` 上）；标签、设施 / 枢纽标记、立交符号、岸线组、选中态、编辑手柄、比例尺仍是 SVG。`?renderer=svg` + `localStorage cs2_ui_v2:cityRenderer` 是硬回退，整套 SVG 建节点路径原样保留。迁移方案、位图缓存与验收口径见 [docs/CITY_CANVAS_RENDER_GUIDE.md](docs/CITY_CANVAS_RENDER_GUIDE.md)。

- **Canvas 场景 = 结构化位图缓存**：块层与线网层各是一张扁平离屏图（组 alpha 先拍平再乘，复刻 SVG `g[opacity]` 合成语义），按 `dataVersion|mode|phase|groups|readMode|highlight|…` 做键 LRU（≤42MB，DPR2 自动降回 1×）。切阶段命中即 `drawImage` blit（≈0 ms），空闲预热相邻一档；缩放 / 平移 / 不透明度滑杆 / 聚光只改 blit 参数或走临时层，不重画位图内容。
- **选中不重建**：点击道路/街区/设施只调用 `applySelection()`，通过根节点状态类和少量属性更新完成高亮/压暗；只有切换阶段、图层、阅读模式、模式才全量重建。Canvas 模式下选中 dim 是 `SceneView` 的绘制参数（阶段位图不因此重建），辉光走 SVG drop-shadow 克隆层。
- **分区压暗用一个组**（SVG 模式）：色块与设施各在自己的图层组里，选中时改组的 `opacity`，选中对象用覆盖层重绘，避免 600+ 个 polygon 同时触发样式重算；Canvas 模式下块层是单张位图，压暗只是 blit 时的 `globalAlpha`。
- **几何缓存**：区域页 `geomOf()` 缓存每个街区的 points/面积/质心/包围盒；顶点编辑、导入、重置、撤销必须调用 `markGeometryDirty()` 或换成新对象，否则缓存会过期。
- **批量化 DOM**：全量重建先在 `DocumentFragment` 里建完，再 `replaceChildren()` 一次挂载；SVG 不要边建边插。
- **设施索引按版本缓存**：`cityIndex` 只在任一数据集被编辑（`bumpDataVersion()`）后重建，单纯选中/缩放不会重算跨数据集归并。
- **滚轮只改 transform**：缩放时标签层级切换延迟 120ms 再重建标签层，避免滚轮过程中插入长任务。
- **按需加载**：导出模块通过动态 `import()` 加载；`/api/state?include=` 只取当前页要用的数据集。
- **启动/切页不闪原始底图**：底图写在 HTML 里会先于规划图层出现。现在 `#stage` 在首帧渲染前保持 `opacity: 0`，每页 boot 结束（`render()` 之后）才给 `.app` 加 `is-ready` 并淡入；`#map-veil`（主题色 + 旋转点 + “正在装配规划图层…”）延迟 200ms 才淡入——快加载只看到中性底，慢加载看到明确加载态。另有 6s 兜底，任何异常都不会留下空白地图。boot 只渲染一次（`setMode(mode, true)` → `focusView()` → `render()`），新页面必须遵守同一契约，smoke 有断言。
- **视觉回归数字化**：改渲染相关代码后，用 `npm run visual:baseline` 录一组固定视口截图（三模式 × P1/P3/P5），改完 `npm run visual:capture` + `npm run visual:diff` 做像素门禁；`tools/visual_capture.mjs` 支持 `--param=renderer=canvas` 在另一渲染器下重拍同一矩阵。Canvas 与 SVG 的位图等价性由 `npm run visual:canvas`（`tools/canvas_check.mjs`）证明：它在 **1:1 地图单位**下对比 `#scene-canvas` 读回的位图与序列化 SVG 图层的光栅（避开 `--disable-gpu` 下画布存在本身带来的 ~1% 合成栅格噪声）。默认渲染器为 canvas 时基线即 canvas 版，切回 svg 请重录基线。

## 5.5 交互拾取与平移（几何拾取）

点选**不走 SVG 描边命中**，也不在各图层里各写一套 `onmousedown`。拟合 40% 时街坊路只有 0.5px、主干 1.4px，且一条走廊上叠着电车 / BRT / 绿道（38 条线与某条道路逐点重合），描边命中注定"点不到下面那条"。

- **手势**：`pointerdown` 只记起点，位移 ≥ **4px** 才算平移，`pointerup` 时位移 < 4px 才算点击。所以从线 / 站点上按住拖动就是平移；鼠标、触屏、笔同一套。绘制 / 落点工具也在松手时才落点，拖动不会误落。
- **拾取**：`src/pages/city/pick.ts`（纯函数，不碰 DOM）在点击位置做几何判定——折线 **8px**、点要素 / 立交 / 站点 / 设施 **12px**、街区环内命中（环外 6px）。**谁画出来谁登记**：各图层在 `draw()` 里把当前帧真正画出的对象交给 `pickables()`，所以模式、图层勾选、阶段、骨架读法、共线绿道让位这些过滤只在绘制处写一次。
- **排序**：优先级优先，同优先级按屏幕距离近者优先——设施/站点 > 立交 > 地铁 > 岸线 > 电车 > BRT > 铁路 > 水运 > 航空 > 高速 > 快速 > 主干 > 绿道 > 支道 > 街坊路 > 公交/微循环 > 骨架底纹 > 街区色块。
- **骨架读法分两层**：全彩骨干 = 高速 / 快速 / 主干 / **④支道·次干道（`road_collector`）** / 立交 / 铁路 / 地铁 / 电车 / BRT / 水运 / 航空；底纹 = 街坊路 / 巷 / 绿道 / 常规公交 / 微循环（清单只有一份：`layers.ts` 的 `SKELETON_CONTEXT_SUBTYPES`）。④支道是「两层成网」的骨干层，所以骨架模式下它全彩 + 出路名，不再被压成底纹。
- **底纹照样能点**：底纹仍登记为可拾取对象，只是统一降到 `PICK_PRIORITY.context`。所以"点骨架先命中骨架、点空白处的底纹也能选中它"，选中后立刻提回全彩；不再用 `pointer-events: none` 吞掉点击（看了却点不动是最差的一种交互）。压暗只跟细类走——岸线关联的退线道路在骨架读法下也压暗，只有"岸线阅读态"豁免。用地模式的交通层是纯背景，那才完全不登记。
- **同址**：唯一候选直接选中；≥2 个候选在鼠标旁弹紧凑选单（最多 6 条，↑↓ / Enter / Esc），右侧检查器顶部另有 `#pick-alts` 同址列表（以最后点击位置为锚），这就是"电车和主干道是同一条"的出口。选中项所在图层被收起时提示「当前选中已隐藏」并提供一键恢复。
- **同址不必先点**：hover 时 tooltip 就写「同址 N 项 · 点击展开选择」，目标同时有外层光晕 + 内层本色边（canvas 渲染器下由 `#hover-geo` 覆盖层画，CSS `drop-shadow` 对位图无效）；`Alt+↑/↓` 直接在同址候选之间循环，不开选单也不动视野。
- **不变的部分**：搜索、URL 深链（`?sel=&kind=`）、Esc、骨架 / 全量读法、分屏只读、双击立交开图册全部保留；分屏期间与绘制工具下不拾取。Canvas 模式下命中逻辑一字不改（`pickables()` 仍由图层登记）；没有 DOM 节点的线 / 街区，hover 时由 `main.ts` 几何 hover 补一个 `#hover-geo` SVG 克隆层（`is-hover-target`）+ tooltip，立交符号有 DOM 走原路径。
- **压暗级联一处写**：`src/pages/city/dim.ts → trafficAlpha()` 是纯函数（选中压暗 / 走廊 / 骨架底纹 / 预留 / 岸线五级级联），canvas 直接调用，SVG 侧的那几条 CSS 规则是它的镜像，`npm run visual:canvas` 守两条路径一致。
- **数图元 / 看颜色的测试钩子**：`window.__cityPickables()`、`__cityDrawn()`、`__cityRenderer()`、`__cityCanvasStats()` 只在页面暴露给 smoke / perf，两种渲染器口径一致（SVG 建节点断言已全部改成数登记，见 guide §7）。
- **高倍清晰度（细节层）**：主画布是 1600² 位图，放大后是 `zoom` 倍上采样（100% 才是 1:1）。所以 zoom ≥ 1.3 时再加一张 `#detail-canvas`：只覆盖**当前可见矩形**，按 `pr = zoom × dpr` 现画（背板恒等于视口像素数，实测重画 1 ms），滚轮 / 拖动期间收起、停手 140 ms 后重画。`?detail=0` 关掉。
- **快捷键**：`1–5` 切阶段、`[ ]` 翻阶段、`0` 全图、`+ - ←↑↓→` 视图、`M` 切模式、`V/E/L/P/F` 工具、`S` 岸线、`R` 预留、`B` 骨架/全量、`C` 阶段对比、`Alt+↑/↓` 同址循环、`Delete` 删除选中、`?` 快捷键总览。表在 `src/pages/city/shortcuts.ts`（帮助面板由同一张表生成），带 Ctrl/Cmd 的组合键一律不接管，输入框里不触发。
- 规则表见 [docs/CITY_WORKBENCH_MERGE.md §11.5](docs/CITY_WORKBENCH_MERGE.md)，交接说明见 [docs/CITY_INTERACTION_GUIDE.md](docs/CITY_INTERACTION_GUIDE.md)。

## 6. 前端/后端边界

前端**可以做**：

- 展示、筛选、图层开关、缩放/平移、点击详情、草稿微调；
- 调 `/api/state`、`/api/manifest`、`/api/content/:dataset`。

前端**不要做**：

- 直接 `import content/*.json`；
- 直接写 `content/`、`manifest.json`、`data/*.js`；
- 把整份数据塞进 `localStorage`。

后端**负责**：

- `content/` 的校验、构建、备份、写回、PNG 渲染；
- `assets/terrain/` 的导入、配准、派生与 P1–P3 地形审计；
- 给前端提供只读 API；
- 给 agent 提供 `plan.py` 的 propose/apply/rollback。

这样前端可以单独美化/替换，规划数据定稿留在后端；不会因为改 UI 动到规划源。

## 7. 多地图扩展

**当前是单活跃地图**：`content/` 就是当前地图，`content/map.json` 用 `mapId` / `cityName` 标识。

多地图是扩展功能，目前不实现。未来路径：

```text
content/maps.json                 # { active: "xuantong", maps: [...] }
content/maps/<mapId>/map.json
content/maps/<mapId>/strategy.json
content/maps/<mapId>/traffic.json
content/maps/<mapId>/zoning.json
content/maps/<mapId>/lexicon.json
```

配套改动：`plan.py --map <id>`、API `/api/maps/:id/...`、前端地图选择器。正常玩法只沿一张城市地图推进，所以现在保持简单。

## 8. 浏览器草稿

- `cs2_ui_v2:<page>`：缩放、图层、阶段等 UI 偏好；
- `cs2_draft_v2:<page>`：编辑草稿，带 `baseContentHash`；
- 内容版本变化后旧草稿不再载入，但保留“导出旧草稿”入口；
- 正式内容只来自 `content/`；草稿通过“导出变更提案”生成 `plan.py` 可用的 `operations` 后提交。

## 8.1 图纸导出

两个页面工具条的导出按钮（城市建设页的交通/用地两套数据集各有入口）：

| 按钮 | 产物 | 说明 |
| :--- | :--- | :--- |
| 导出 JSON / data.js | `traffic.json` / `zoning.json` / `*.js` | 原始草稿，排障/留档用 |
| 导出交通提案 / 导出用地提案 | `proposal-traffic-<id>.json` / `proposal-zoning-<id>.json` | `add/update/remove` 操作 + 基准哈希，直接交给 `plan.py propose` |
| 导出全图 | `xuantong-city-traffic-map.png` / `xuantong-city-zoning-map.png` / `xuantong-strategy-map.png` | 1600×1600 底图 + 当前叠加层 |
| 视图 PNG | `xuantong-traffic-view.png` / `xuantong-strategy-view.png` / `xuantong-zoning-view.png` | 当前视口 + 图头、图例、比例尺 |
| 视图 PDF | 与视图 PNG 同名 `.pdf` | 同一张图纸，A3 打印版 |

- **文件名不带阶段号/版本号**（不再出现 `P5`、`v3.3`）；同一会话重复导出由浏览器自动加 `(1)`。
- 图纸上只印规划内容（阶段、要素数、比例尺），不打印构建哈希。
- 实现集中在 `src/shared/export.ts`：栅格化前把 SVG 的计算样式（fill/stroke/font/opacity…）烘焙成内联样式，因此导出不依赖页面 CSS；否则岸线等“只靠 CSS 取消填充”的折线会退回 SVG 默认的黑色填充（此前导出图上的黑色楔形块）。
- 导出纸张固定为亮色图册版式；顶点手柄、中点手柄、选中标签在克隆后显式移除，不依赖页面 CSS。
- PDF 使用无损 Flate RGB + PNG Up 预测器（`CompressionStream`），A3 横向/纵向按图纸比例自动选择，10 mm 页边距；不支持时回退 JPEG `DCTDecode`。

## 9. CI

`.github/workflows/verify.yml`：

1. `npm ci`
2. `python tools/validate.py`
3. `python tools/build.py --check`
4. `node tools/check_html_js.cjs`
5. `node tools/contract_test.cjs`
6. `node tools/ui_logic_test.cjs`
7. `npm run build:web`
8. `npm run smoke`（headless Chrome；覆盖两页渲染、城市建设三模式、旧链接 302、草稿刷新恢复、配额失败、旧草稿、无效导入、提案导出、PNG/PDF、同页互链和 768px 布局；canvas 默认下全绿，回退回归用 `$env:SMOKE_QUERY='renderer=svg'; npm run smoke`）
9. 改了渲染层：`npm run visual:canvas`（1:1 位图门禁）+ `npm run visual:baseline|capture|diff`（截图门禁）

CI 不渲染 PNG（Windows 字体依赖），渲染在本地 Windows 完成后再提交。

## 10. Git 与回退

- `main`：`origin https://github.com/ava12138/city-skyline2.git`
- 工程基线：`baseline-v3.3` / `eng-pipeline-v1`
- 单次改动：`git revert <commit>`
- 内容备份：`.plan/backups/`（`plan.py apply` 自动生成）
- `contentHash` 是内容稳定身份，`buildId` 是其前 12 位；Git 历史 + tag 记录版本。
