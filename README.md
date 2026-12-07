# 宣彤市 · 地图工作台（工程说明）

> 本文件只讲**工程实现**：前后端边界、API、构建、启动、CI。
> 城市规划内容见 [docs/XUANTONG_PLAN.md](docs/XUANTONG_PLAN.md)；项目上下文与 agent 工作流见 [AGENTS.md](AGENTS.md)；agent 操作细节见 [docs/AGENT_WORKBENCH.md](docs/AGENT_WORKBENCH.md)；玩家速查见 [docs/XUANTONG_MASTERPLAN.md](docs/XUANTONG_MASTERPLAN.md)。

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
- **后端内容**：`content/*.json` 是唯一事实源；`tools/validate.py` 校验，`tools/build.py` 生成 `manifest.json` 与 `data/*.js`，`tools/plan.py` 负责 agent 写回，`scripts/render_maps.py` 出 PNG。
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
| GET | `/api/map` | 地图来源/裁剪/哈希 |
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
│  ├─ shared/                      # data(API) / camera / storage / dom / types
│  └─ pages/                       # index / traffic / zoning 三个入口
├─ index.html / traffic.html / zoning.html
├─ tools/
│  ├─ serve.mjs                    # 生产：只读 API + dist 静态服务
│  ├─ plan.py                      # agent：status/get/propose/apply/rollback
│  ├─ build.py                     # content -> data/*.js + manifest.json
│  ├─ validate.py                  # 结构/命名/引用/水体/ECO/双山/公交沿路与覆盖
│  ├─ transit_geometry.py          # 道路拓扑图、投影吸附与沿路几何共享库
│  ├─ transit_network.py           # 基于路网与用地的公交线网生成器与覆盖率报告
│  ├─ transit_spec.json            # BRT / 常规公交 / 微循环 / 电车 / 停保场设计规格
│  ├─ map_import.py                # 截图 -> 1600/3200 底图 + map.json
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
├─ assets/                         # 底图、立交照片、原始截图
├─ renders/                        # 策略、路网与各期分区详图 PNG + sidecar
├─ manifest.json                   # contentHash / buildId / 文件哈希 / 计数
├─ docs/
│  ├─ XUANTONG_PLAN.md             # 规划宪章（地图具体内容）
│  ├─ XUANTONG_MASTERPLAN.md       # 玩家实战手册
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
npm run smoke                     # 临时服务 + 无头浏览器三页冒烟
npm run perf                      # 无头浏览器性能基准（结果写 .plan/perf/latest.json）

python tools/validate.py          # content 门禁（含公交沿路、站点、停保场与覆盖率校验）
python tools/transit_network.py --report  # 输出公交线网里程、站数与五项覆盖率报告
python tools/build.py             # data/*.js + manifest.json
python tools/build.py --check     # 生成物是否漂移
python tools/plan.py status --json
python scripts/render_maps.py     # 重绘规划图 PNG + sidecar

powershell -ExecutionPolicy Bypass -File scripts/verify.ps1
powershell -ExecutionPolicy Bypass -File scripts/build.ps1
powershell -ExecutionPolicy Bypass -File scripts/render.ps1
```

环境：Node 20.19+ 或 22.12+、Python 3.9+（Pillow/numpy/scipy/matplotlib）。渲染需要 Windows Microsoft YaHei 字体。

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
- **跨页核对**：区域设施的“接入参考”直接跳到路网页并选中/聚焦道路；岸线与滨水道路可互相定位，复用 `phase` / `sel` / `shore` 参数。

## 5.3 交互性能约定（热路径）

- **选中不重建**：点击道路/街区只调用 `applySelectionVisuals()` / `applyTrafficSelectionVisuals()`，通过根节点状态类和少量属性更新完成高亮/压暗；只有切换阶段、图层、阅读模式才全量重建。
- **分区压暗用一个组**：区域页把街区与设施放在各自图层组里，选中时改组的 `opacity`，选中对象用覆盖层重绘，避免 600+ 个 polygon 同时触发样式重算。
- **几何缓存**：区域页 `geomOf()` 缓存每个街区的 points/面积/质心/包围盒；顶点编辑、导入、重置、撤销必须调用 `markGeometryDirty()` 或换成新对象，否则缓存会过期。
- **批量化 DOM**：全量重建先在 `DocumentFragment` 里建完，再 `replaceChildren()` 一次挂载；SVG 不要边建边插。
- **滚轮只改 transform**：缩放时标签层级切换延迟 120ms 再重建标签层，避免滚轮过程中插入长任务。
- **按需加载**：导出模块通过动态 `import()` 加载；`/api/state?include=` 只取当前页要用的数据集。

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

三个页面工具条的导出按钮：

| 按钮 | 产物 | 说明 |
| :--- | :--- | :--- |
| 导出 JSON / data.js | `*.json` / `*.js` | 原始草稿，排障/留档用 |
| 导出变更提案 | `proposal-<page>-<id>.json` | `add/update/remove` 操作 + 基准哈希，直接交给 `plan.py propose` |
| 导出全图 | `xuantong-traffic-map.png` / `xuantong-strategy-map.png` / `xuantong-zoning-map.png` | 1600×1600 底图 + 当前叠加层 |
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
8. `npm run smoke`（headless Chrome；覆盖草稿刷新恢复、配额失败、旧草稿、无效导入、提案导出、PNG/PDF、跨页链接和 768px 布局）

CI 不渲染 PNG（Windows 字体依赖），渲染在本地 Windows 完成后再提交。

## 10. Git 与回退

- `main`：`origin https://github.com/ava12138/city-skyline2.git`
- 工程基线：`baseline-v3.3` / `eng-pipeline-v1`
- 单次改动：`git revert <commit>`
- 内容备份：`.plan/backups/`（`plan.py apply` 自动生成）
- `contentHash` 是内容稳定身份，`buildId` 是其前 12 位；Git 历史 + tag 记录版本。
