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
| GET | `/api/manifest` | 构建清单 |
| GET | `/api/map` | 地图来源/裁剪/哈希 |
| GET | `/api/maps` | 当前活跃地图；多地图扩展预留 |
| GET | `/api/content/:dataset` | `strategy` / `traffic` / `zoning` / `lexicon` |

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
│  ├─ validate.py                  # 结构/命名/引用/水体/ECO/双山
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
├─ renders/                        # 5 张 PNG + sidecar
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

python tools/validate.py          # content 门禁
python tools/build.py             # data/*.js + manifest.json
python tools/build.py --check     # 生成物是否漂移
python tools/plan.py status --json
python scripts/render_maps.py     # 重绘 5 张 PNG + sidecar

powershell -ExecutionPolicy Bypass -File scripts/verify.ps1
powershell -ExecutionPolicy Bypass -File scripts/build.ps1
powershell -ExecutionPolicy Bypass -File scripts/render.ps1
```

环境：Node 20.19+ 或 22.12+、Python 3.9+（Pillow/numpy/scipy/matplotlib）。渲染需要 Windows Microsoft YaHei 字体。

## 5. 数据流与定稿

1. 规划/agent 修改 `content/*.json`（agent 走 `plan.py propose → apply`）。
2. `tools/validate.py` 校验结构、命名、跨文件引用、水体/ECO/双山。
3. `tools/build.py` 生成 `data/*.js`（导出快照）与 `manifest.json`（contentHash/buildId/文件哈希）。
4. `scripts/render_maps.py` 重绘 5 张 PNG + sidecar。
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
- 内容版本变化后旧草稿自动失效；
- 正式内容只来自 `content/`，草稿通过“导出 JSON”提交。

## 9. CI

`.github/workflows/verify.yml`：

1. `python tools/validate.py`
2. `python tools/build.py --check`
3. `node tools/check_html_js.cjs`
4. `npm ci`
5. `npm run build:web`

CI 不渲染 PNG（Windows 字体依赖），渲染在本地 Windows 完成后再提交。

## 10. Git 与回退

- `main`：`origin https://github.com/ava12138/city-skyline2.git`
- 工程基线：`baseline-v3.3` / `eng-pipeline-v1`
- 单次改动：`git revert <commit>`
- 内容备份：`.plan/backups/`（`plan.py apply` 自动生成）
- `contentHash` 是内容稳定身份，`buildId` 是其前 12 位；Git 历史 + tag 记录版本。
