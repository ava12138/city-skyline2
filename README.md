# 宣彤市 · 地图工作台（工程说明）

> 工程入口。操作与整个工作区的硬规则先看 [AGENTS.md](AGENTS.md)；规划内容看 [docs/XUANTONG_PLAN.md](docs/XUANTONG_PLAN.md)；完整文档地图见 AGENTS。

这是一个 **AI-native、基于地图的城市规划工作台**，面向《都市：天际线2》。规划数据在 `content/`，两页前端在 `src/`，写回与校验在 `tools/`。

## 1. 启动

```text
start.bat → 检查 Node/依赖 → dist 过期则 build → node tools/serve.mjs --open
          → http://127.0.0.1:5755/ （端口被占自动顺延）
```

- 日常运行只有一个 Node 进程（只读 API + `dist/` 静态服务）；`Ctrl+C` 停止。
- 前端开发：`npm run dev` → Vite 5173，内置同形状 `/api` 中间件，不需要另起后端。
- 环境：Node 20.19+ / 22.12+，Python 3.9+（见 `requirements.txt`），渲染用 Windows Microsoft YaHei。
- `start.bat` → `scripts/start.ps1`；`scripts/build.ps1|verify.ps1|render.ps1` 是 PowerShell 包装。

## 2. 架构

```text
src/ (Vite + TS) ── HTTP /api ──▶ tools/serve.mjs（只读 API + dist 静态服务）
                                      │
                                      ▼
                              content/*.json + manifest.json
                                      ▲
                                      │ 定稿 / 校验 / 备份
                              tools/plan.py（agent 写回）
                                      │
                                      ▼
                              data/*.js + renders/*
```

- **前端**只经 `/api` 取数，不能直接 `import content/`；不直接写 `content/`、`manifest.json`、`data/*.js`。
- **内容**：`content/strategy.json`、`traffic.json`、`zoning.json`（块的正文在 `zoning.blocks.json`、设施在 `zoning.facilities.json`）、`lexicon.json`、`map.json` 是唯一事实源。
- **工具**：`plan.py`（status/get/context/audit/propose/preview/apply/rollback）、`plan_ai.py`（邻域/软审计/预览）、`validate.py`、`build.py`、`terrain.py`、`map_import.py`、`serve.mjs`、`smoke.mjs`。
- **生成物**：`data/*.js`、`data/summary.json`、`data/carto-links.json`、`manifest.json`、`renders/*`、`dist/*` 都由工具生成，不手改。`data/carto-current.json`、`data/twin-hills.json`、`data/cs2-assets/` 是输入资料。
- 只有两页：`index.html`（发展阶段）和 `city.html`（城市建设）。旧 `/traffic.html`、`/zoning.html` 由服务器和 Vite 302 到 `city.html`。

### API

`tools/serve.mjs` 只读、不写文件，同时服务 `dist/`。主要路由：

- `GET /api/health`、`/api/manifest`、`/api/map`、`/api/state?include=strategy,traffic`
- `GET /api/content/:dataset`（strategy/traffic/zoning/lexicon）、`/api/maps`
- `GET /api/proposals`、`/api/proposals/:id`、`/api/proposals/:id/preview.png`（只读预览 `.plan/proposals/`）
- `GET /api/as-built`：读 `data/carto-current.json`，地图 ID/底图哈希必须匹配；不匹配或缺失返回 null。
- `/api/state` 一次返回 manifest+map+strategy+traffic+zoning；`include=` 只取所需数据集（manifest 总会带上）。JSON/state 按 mtime 缓存；带 hash 的 assets 长缓存，HTML 用 ETag。

## 3. 目录与长期规则

完整白名单、责任与生命周期在 [AGENTS.md §0](AGENTS.md)。一句话：**根目录只放入口/配置；真源、生成物、输入资料、`.plan` 证据、临时物分开。**

| 路径 | 职责 |
| --- | --- |
| `content/` | 规划唯一事实源；只能 `plan.py propose → apply` 改 |
| `src/` | 两页前端（`shared/` + `pages/index`、`pages/city`） |
| `tools/` | 复用的 CLI、库、测试（含 `hygiene.py`） |
| `scripts/` | `render_maps.py`、生成脚本与 build/start/verify 包装 |
| `data/` | 输入快照 + 生成快照（`*.js`/summary/carto-links） |
| `assets/` | 底图、原始 Carto 逐像素资料与地形派生文件（后者由 terrain.py 管） |
| `renders/` | 规划图 PNG + sidecar，由 `scripts/render_maps.py` 重绘 |
| `docs/` | 长期规范、工具说明、实建研究与可复用案例，白名单由 hygiene 检查 |
| `.agents/skills/` | 唯一技能源（carto-sync、district-plan） |
| `.plan/` | gitignored 当前工作区：`reports/`、`construction/`、`west-construction/`、`unify/`、`s1-shuangshan-e/`、`proposals/`、`backups/`、`tmp/` |
| `dist/` | Vite 构建产物（忽略）；`node_modules/`、`.git/` 基础设施 |

`.plan/tmp/` 交付前必须为空；旧档统一归档在 `E:\cs2-plan-archive\` 下的批次目录（保留原相对结构）。当前方案及验收证据放 `.plan/reports/`，长期知识整理到 `docs/`，配图放 `assets/planning/`。

### 文档入口

- 规划/玩家：`docs/XUANTONG_PLAN.md`、`docs/XUANTONG_MASTERPLAN.md`、`docs/COPY_STYLE.md`
- Agent/设计：`docs/AGENT_WORKBENCH.md`、`docs/WORKBENCH_V2_PRD.md`、`docs/TERRAIN.md`、`docs/CS2_FACILITIES.md`
- 城市页：`docs/CITY_WORKBENCH_MERGE.md`、`docs/CITY_CANVAS_RENDER_GUIDE.md`、`docs/CITY_INTERACTION_GUIDE.md`
- 工程：`docs/TYPECHECK.md`、`docs/OPTIMIZATION_PIPELINE.md`；技能入口 `.agents/skills/`

## 4. 常用命令

```powershell
npm run dev          # Vite 开发（/api 中间件自带）
npm run verify       # content 校验 + 规划/施工/网络测试 + contract/logic + tsc
npm run hygiene      # 工作区卫生门（只读；交付前必跑）
npm run smoke        # 无头浏览器冒烟（临时服务；两页/三模式/旧链接 302）
npm run build        # validate → build data/manifest → tsc + vite
npm run build:web    # 只做 tsc + vite
npm run terrain:status / terrain:audit
python tools/plan.py status --json
python tools/plan.py context --x 611 --y 834 --radius 80 --json   # 地形/邻域/裁剪图
python tools/plan.py propose --file <proposal.json>
python tools/plan.py apply --proposal <id>
python tools/plan.py rollback --backup .plan/backups/<timestamp>-<id>
python tools/plan.py audit --phases 1-3 --json
python tools/plan.py envelope --district S1 --phase 3 --json
python tools/terrain.py profile --id AR_S1_ARC --json
python tools/terrain.py route --from 570,835 --to 680,760 --sub-type road_collector --max-slope 8 --json
python scripts/render_maps.py    # 重绘 16 张 PNG + sidecar
```

`npm run verify` 依次做 content validate / build --check、规划与施工测试、网络资产测试、contract_test、ui_logic_test、tsc。`npm run verify:web` 只有 tsc。改了渲染时按需 `visual:baseline|capture|diff`、`visual:canvas`；调试端口由 `tools/net_port.mjs` 自动避让，不写死。

## 5. 数据流与编辑契约

1. agent 用 `plan.py propose` 在 `.plan/proposals/<id>/` 生成候选 `content/`；看 `diff.md`（含 Soft Audit）和 `preview.png`。
2. 用户确认后 `plan.py apply`（自动备份到 `.plan/backups/`，校验/重建/失败回退）；不要直接手改 `content`。
3. `tools/validate.py` 查结构、命名、交叉引用、水体/ECO/双山；`tools/build.py` 生成 `data/*.js` + `manifest.json`。
4. `scripts/render_maps.py` 重绘规划图；`npm run build:web` 只构建前端。页面运行时从 `/api/state` 取数，不依赖 `data/*.js`。

- `contentHash` 是内容身份，`buildId` 是其前 12 位。`git diff -- content/` 必须与预期一致；没有用户明确要求不 commit/push。
- 地图导入：`python tools/plan.py map import --image ... [--apply --build]`（默认 dry-run 到 `.plan/map-previews/`；换图后旧坐标要重规划）。
- 地形：`python tools/terrain.py import ... --apply --build`；原始 Carto 在 `assets/terrain/raw/<dataset>/`，派生素材由工具生成、不手改。地形是参考层非法律；审计不阻断、不代替设计。
- 资产对照：建筑用 `plan.py assets --query ... --sized`；道路用 `plan.py networks` 查 `data/cs2-assets/networks.json`。`widthM` 是 state 0 派生值，不是 prefab 原字段；占位不得当已选资产。详见 docs/CS2_FACILITIES.md 和 `docs/CS2_NETWORK_ASSETS.md`。
- `data/carto-links.json` 是 Carto 快照↔规划对应表（由 `tools/carto_links.py`/build 生成，不手改）；`data/carto-current.json` 是核对后的实建快照。

## 6. 城市建设页（必要约定）

- `city.html` 默认 `?mode=integrated`；另有 `traffic` / `zoning`。三模式都有阶段对比；左右阶段任选；`city.html?proposal=<id>` 是实时卷帘对比。
- 展示契约在 `content/*.json → meta.ui`（`views`、`defaultView`、`defaultPhase`、`copy`、shapes/flags）。`meta.ui.views` 在 traffic/zoning 必须完全一致（id/label/kind/bbox），否则 validate 报错。
- 草稿只进 `localStorage` 的 `cs2_ui_v2:*` / `cs2_draft_v2:*`；草稿带 `baseContentHash`，旧内容变化后旧草稿不载入但仍可导出。最终只认 `content/`。
- UI 模块：`main.ts` 相机/阶段/选中/URL/场景编排；`traffic-layer.ts`、`zoning-layer.ts`、`sites.ts`、`layers.ts`、`pick.ts`、`dim.ts`、`context.ts`、`metro-*`。图层只画进传入的 fragment，唯一标签避让入口在 `main.ts`。
- 默认渲染器 Canvas（`?renderer=svg` 是硬回退，CSS 不删）；默认岸线关（按需叠加，共线绿道让位，`collinearShoreGreenways()`）；交通模式不画街区/片区名；地铁路线色圆环三模式常显。
- 手势：pointerdown 仅记起点，位移 <4px 才点击，≥4px 才平移；拾取用 `pick.ts` 的几何容差（线 8px、点 12px、面环外 6px），谁画出来谁登记 `pickables()`。分屏只读、导出、删除等规则见 docs/CITY_WORKBENCH_MERGE.md §11.5。
- 导出在 `src/shared/export.ts`（图纸烘焙计算样式）；静态资源 `/assets/*-<hash>.*` immutable；HTML ETag+no-cache。启动前 `#stage` 隐藏，每页 boot 后给 `.app` 加 `is-ready` 才淡入；boot 只渲染一次。

## 7. CI / Git

- 本地验证以 `npm run verify` 为准；有浏览器跑 `npm run smoke`；渲染改动再加 `visual:canvas` + `visual:baseline|capture|diff`。
- 仓库基线分支 `main`；标签 `baseline-v3.3` / `eng-pipeline-v1`；单次改动可 `git revert <commit>`；内容回滚用 `.plan/backups/`。
- 工作区卫生（白名单/文档/`.plan`）由 `npm run hygiene` 单独检查，不塞进 `verify`；交付前必须通过。
