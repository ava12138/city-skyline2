# 城市建设页 Canvas 渲染迁移指南（交接用）

> **状态（2026-12-08）：Stage 0–5 全部完成，默认渲染器 = canvas。** 提交序列
> `fa6edbf → 9664bca → 11b0ac3 → 1ca8a95 → 4edc8d8` + Stage 5 收尾。
> 本文其余部分是迁移方案与验收方法（仍是改渲染前的必读），实测数字与偏差见
> [docs/OPTIMIZATION_PIPELINE.md](OPTIMIZATION_PIPELINE.md) §9。
> 与原文不同的三点结论：① 块层与线网层是**两张**扁平位图（不是一张阶段全场景图），
> 这样不透明度滑杆/选中 dim 只改 blit alpha；② `--disable-gpu` 下画布的存在本身会让
> 兄弟节点栅格化偏移 ~1%，所以 canvas↔svg 等价性用 `npm run visual:canvas`（1:1 位图
> 对比）证明，截图 diff 只做单渲染器回归；③ `.feat-shape`/`.shore-*` CSS **不删**——
> `?renderer=svg` 是保留一个版本周期的硬回退，删 CSS 就废了回滚。
>
> 交接对象：接手的 agent / 工程师（默认你没有这个仓库的历史对话）。
> 范围：**只改前端渲染实现**——色块、路网/轨道/公交/水运/航空线、地铁线。标签、设施标记、选中态、编辑手柄继续用 SVG。
> 不改：`content/*.json`、配色、图层顺序、标签避让算法、`/api/state` 形状、`plan.py` 流程。
> 前置必读：[docs/CITY_INTERACTION_GUIDE.md](CITY_INTERACTION_GUIDE.md)（几何拾取规则）、[README.md](../README.md) §5.4 / §5.5（热路径约定与拾取现值）、[docs/CITY_WORKBENCH_MERGE.md](CITY_WORKBENCH_MERGE.md) §11.5（交互现值表）。
> 本文数字都在本机（Windows / Edge headless / 1440×900 / `--disable-gpu`）实测。**看比例和来源，不要背绝对值。**

---

## 0. 一页速览

| 问题 | 答案 |
| :--- | :--- |
| 要做什么 | 把「色块 + 线网」从 SVG 图元改成一张 1600×1600 的 `<canvas>` 绘制 |
| 为什么 | 现在每次切阶段主线程要 22 ms（其中 JS 11.2 ms），必然丢帧；同一份数据 Canvas 重画只要 2.6 ms |
| 收益 | 切阶段 22 ms → 3–5 ms（Stage 2），加阶段位图缓存 → 1 ms 内（Stage 3） |
| 代价 | 渲染实现重写约 500–700 行；smoke 里 77 行 SVG 图元断言要改；导出链路要跟着改 |
| 怎么开始 | 先读 §1 的工作区状态 → 跑 §7 Stage 0（基线 + 开关）→ 一阶段一提交 |
| 怎么验收 | 数字门禁：`verify` + `smoke` + `perf` + `visual:diff`；人工只看 9 张截图（§9） |
| 硬回退 | `?renderer=svg|canvas`，默认先 svg；出问题改默认值即可，不动数据 |

---

## 1. 接手前必须知道的工作区状态

1. **工作区是脏的，而且混了两个来源的未提交改动**：城市建设页的交互重构（pointer 手势、几何拾取 `pick.ts`、同址选单）＋ 前几轮的性能优化（批量建 DOM、组级事件委托、相机缓存）。这些改动**不要 revert、不要 stash、不要 `git add -A`**；提交前先 `git status` 看清路径，只挑你要提的文件。
2. **测试当前全绿**：`npm run verify`、`npm run smoke`、`npm run perf` 都通过，`consoleErrors: []`。这是你改坏东西时唯一可靠的信号。
3. **构建/内容标识**：`buildId = 80686db0c1a0`，`contentHash = 80686db0c1a0…`（`/api/health` 可查）。截图基线就是按这个构建录的；内容或构建变了要重录基线。
4. **`dist/` 是静态服务根**：`tools/serve.mjs` 和所有截图/冒烟脚本读的是 **`dist/`**。改完源码先 `npm run build:web`，再去截图，否则测的是旧产物。
5. **临时脚本在 `.plan/tmp/`**（gitignored，随手可删）：本会话测性能用的 CDP 脚本。它们不是交付物，但想复测可以直接参考。

---

## 2. 为什么要迁移

当前每次切换阶段/模式/筛选都会把整场重建：1248 个 `.feat-shape` 图元、约 1789 个 SVG 节点、约 1.4 万个属性。用 Chrome `Performance.getMetrics` 拆开一次「综合模式 P5 切阶段」：

| 项目 | 每次切换 |
| :--- | ---: |
| `ScriptDuration`（JS） | 11.2 ms |
| `RecalcStyleDuration`（样式重算） | 2.7 ms |
| `LayoutDuration`（布局） | 2.3 ms |
| `TaskDuration`（主线程任务合计） | **22 ms** |
| 帧间隔地板（一次 rAF） | 16.8 ms |

DOM 构建已经压过一轮（批量建 DOM + 组级委托，见 [docs/OPTIMIZATION_PIPELINE.md](OPTIMIZATION_PIPELINE.md) §7/§8）：每次重建的 DOM API 耗时 8.17 → 5.47 ms。**继续抠 DOM 只剩 2–3 ms**，真正的大头是「每帧重新绘制 1248 个矢量图元」。

同一份数据（697 街区 + 429 条线）在 Canvas 上实测：

| 做法 | 耗时 |
| :--- | ---: |
| Canvas 全量重画（1600²，按 zoneType / subType 分组批量 `fill`/`stroke`） | **2.6 ms**（median，max 5.7） |
| 4× 放大视口内裁剪后重画（400×400 地图单位） | **0.3 ms** |
| 把某阶段现成位图 `drawImage` 上屏 | **≈ 0 ms** |
| 软件渲染下强制栅格化一次 1600²（`getImageData` flush） | 31.8 ms（**一次性**，可缓存） |
| 现在 SVG 的栅格化（从 bench 帧时间反推） | 12–27 ms（**每次内容变化都要重来**） |

结论：Canvas 把「每次重建 + 每次栅格」变成「一次画命令 + 一次栅格」，而且能按阶段缓存位图。

---

## 3. 目标架构

`#stage` 内层级（从底到顶）：

```text
#stage  (1600×1600，整体由 CSS transform 做平移/缩放；相机与手势都不动)
├── img#img-master         现有底图，不动
├── canvas#scene-canvas    色块 + 路网/轨道/公交/水运/航空线 + 地铁线（批量图层）
└── svg#svg-main           保留：标签、设施/枢纽标记、选中覆盖层、编辑手柄、岸线组、比例尺
```

**DOM 预算**：约 1789 → 约 500 个节点（标签 ~100、设施 ~145、地铁圆环 ~120、控件若干）。

为什么这样切：

- 色块和线网占 1100+ 图元，且**不需要 DOM 身份**——拾取早就是几何的（`src/pages/city/pick.ts` + 各图层 `pickables()` 登记表，与节点无关）；
- 标签必须是真文字（清晰度、`src/shared/labels.ts` 的避让算法），设施标记要能被 tooltip / 选中命中，留 SVG 最省事；
- 选中态、hover 高亮、编辑手柄只有几十个节点，留 SVG 不需要重画 canvas。

Canvas 尺寸与坐标：

```text
canvas.width  = 1600 * dpr        // dpr = min(devicePixelRatio, 2)
canvas.height = 1600 * dpr
ctx.scale(dpr, dpr)               // 之后所有坐标仍用 0..1600 地图单位
canvas.style.width = canvas.style.height = '1600px'
```

平移/缩放仍只在 `#stage` 上写 `transform`（[src/shared/camera.ts](../src/shared/camera.ts) 已缓存视口矩形，**不要再读布局**）。缩放过程中不重画 canvas（CSS 缩放位图），等缩放停下（跨过标签档位或 150 ms 无滚轮）再按新 `zoom` 重画一次，保证放大不糊。

---

## 4. 模块设计

### 4.1 新增 `src/pages/city/scene-canvas.ts`

纯绘制模块：不碰 DOM 结构、不挂事件、不读相机，只消费「这一帧画什么」。

```ts
export interface SceneInput {
  traffic: TrafficData;
  zoning: ZoningData;
  phase: number;
  mode: CityMode;                              // src/pages/city/layers.ts
  groups: LayerGroups;
  visSub: Record<string, boolean>;
  visFac: Record<string, boolean>;
  readMode: "skeleton" | "full";
  highlightReserve: boolean;
  highlightShore: boolean;
  siteMode: SiteMode;
  corridorCode: string | null;
  mergedGreenways: Set<string> | null;         // 共线绿道让位结果，由 traffic-layer 算好传进来
  labelMode: "detail" | "district" | "none";
}

export interface SceneDrawOptions {
  scale?: number;                              // 导出时 >1：按大图重画，比栅格化 SVG 清晰
  clip?: [number, number, number, number];     // 导出/分屏只画一块
  canvasOpacity?: { zones: number; traffic: number }; // 不透明度滑杆的实时预览
}

export function drawScene(ctx: CanvasRenderingContext2D, input: SceneInput, opts?: SceneDrawOptions): void;
```

实现要点：

1. **色块先画**：按 `zoneType` 分组，每组一条 path → 一次 `fill()`。颜色取 `src/shared/zone-palette.json`（`ZONE_COLORS`）与 `zoneColor()` 规则；`fill-opacity` 用 `ctx.globalAlpha`；`isNew`（`b.phase === phase && phase > 1`）的 0.76 / 1.6 描边差异照抄。
2. **线网后画**：按 `subTypes[].order` 分组，每组一条 path → 一次 `stroke()`；`lineCap/lineJoin = 'round'`。
3. 必须复刻的细节（漏一个就是视觉回归）：
   - `bridge` / `road_highway` / `air_runway` 的深色外框（先画 `strokeWidth + 2.8` 的 `#0f172a`）；`elevated` 都市高架双层共线改画更宽的主干道黄地面层（`strokeWidth + 5.6` 的 `#facc15`），快速路主线仍叠在其上，表达「上层快速路 + 下层主干道」；
   - `trafficDash()` 的虚线（tunnel / water / transit / rail / air_corridor / dashed / greenway）；
   - 地铁线按线路配色（`traffic-palette.json → metroLines`，`metroLineKey()` 判定）；
   - 共线绿道让位：**过滤留在 `traffic-layer`**，canvas 只画传进来的结果；
   - 骨架读法的压暗（色块 `opacity × 0.42`、底纹道路 `0.16`）：级联本体在 `src/pages/city/dim.ts → trafficAlpha()`
     （纯函数，ui_logic 单测钉住），CSS 里那几条 `.is-context` / `.shore-linked` / `:not(.highlight-shore)`
     规则是它的 SVG 版本，改一条必须同步改另一条，否则 `visual:canvas` 会抖；
     哪些细类是底纹只认 `layers.ts → SKELETON_CONTEXT_SUBTYPES`（④支道是骨架成员，不压暗）；
   - `highlightReserve` / `highlightShore` / `corridorCode` 的压暗与高亮。
4. **登记表不动**：`pickables()` / `pickableFeatures` / `pickableBlocks` 仍由各图层填，canvas 只是另一条出口。保持「谁画出来谁登记」。
5. 不要在这个模块里 `getBoundingClientRect()`、不要读 `devicePixelRatio`（由调用方传 `scale/DPR` 设置好 transform）。

### 4.2 新增（Stage 3）`src/pages/city/scene-cache.ts`

```ts
getPhaseBitmap(key, draw): CanvasImageSource   // 命中直接 drawImage
invalidate(): void                            // 模式 / 图层 / 数据版本 / 渲染尺寸变化时清空
```

- key = `dataVersion + mode + phase + groups(zones/road/rail/transit/airwater/shore) + 可见用地类型 + visSub + readMode + phaseOnly + showStops + highlight* + renderScale`（真值在 `main.ts → sceneCacheKey / trafficCacheKey`）；
  **凡是烘进位图的状态都必须进键**：公交 / 电车细点（`traffic.state.showStops`）曾经漏在键外，结果关掉开关仍读到旧位图上的点。
- value = `OffscreenCanvas`（不支持则用离屏 `<canvas>`），LRU 2–3；
- 内存：1600²×4B ≈ 10 MB/张（DPR 1）。**不要缓存 5 个阶段 × DPR 2**（会到 200 MB）；
- 预热放 `requestIdleCallback`，一次一张，别在切阶段时批量生成。

### 4.3 改 `src/pages/city/main.ts`

`buildScene(container, phase, collect)` 拆两段：

- `collectScene(phase)`：算可见集合、填 `pickables`、收集标签候选、盾牌/角标（现逻辑保留）；
- `paintScene(phase)`：`drawScene()` 画 canvas，命中缓存则 `drawImage`。

`render()` 顺序：清 canvas → 画 canvas → SVG 覆盖层（标签 / 设施 / 选中 / 编辑手柄）→ chrome / 计数 / 检查器。

`renderCompare(frag)`：左右各画一份到离屏 canvas（或同一 canvas `ctx.clip()` 画两遍），分隔线与标签仍走 SVG；`applyCompareSplit()` 在 canvas 版里只改裁剪参数并重画，不要整场重建。

### 4.4 各图层改造

| 文件 | 改动 |
| :--- | :--- |
| `traffic-layer.ts` | `draw()` 不再建 polyline/circle 节点；保留过滤、排序、pick 登记、标签候选、盾牌、预留角标。`trafficShapes` 只为「选中装饰」服务——改成从 `pickableFeatures` 取，装饰画到 SVG 覆盖层 |
| `zoning-layer.ts` | `drawBlocks()` 不再建 polygon；保留 `pickableBlocks`、标签候选、`isBlockDrawn()`、聚光/压暗（改为重画 canvas 或设两组不透明度） |
| `sites.ts` / `metro-stations.ts` | **先不动**（145 + 120 节点，不是瓶颈），Stage 2 之后再评估 |
| `src/shared/labels.ts` | 不动 |
| `src/shared/export.ts` | `rasterizeOverlay()` 改成直接 `drawScene(ctx, input, { scale, clip })`；导出变清晰 |

---

## 5. Pipeline 影响（改不改流程）

**内容和后端 pipeline 一行都不改**：

| 环节 | 是否变化 |
| :--- | :--- |
| `content/*.json` 事实源、zoning 分片 | 不变 |
| `validate.py` / `build.py` / `manifest.json` / `data/*.js` | 不变 |
| `plan.py propose / apply / rollback` | 不变 |
| `tools/serve.mjs`、`/api/state` 形状、`?include=` | 不变 |
| 接口契约（`meta.ui.views`、`meta.ui` 展示约定） | 不变 |

**构建与 CI 命令不变，但其中两项的内部实现要改**：

| 环节 | 变化 |
| :--- | :--- |
| `npm run build:web` | 命令不变；新模块自然打进 bundle |
| `npm run verify` | 命令不变；`ui_logic_test.cjs` 纯逻辑，预计不动 |
| `npm run smoke` | **命令不变，断言要改**：77 行依赖 SVG 图元（`.feat-shape`、`polyline[data-sub-type]`、`polygon[data-zone-id]`），见 §8 |
| `npm run perf` | 命令不变；`svgNodes` 会大降，需新增 canvas 指标（重画耗时、缓存命中） |
| `.github/workflows/verify.yml` | 步骤列表不变 |

新增的负担是**视觉正确性要数字证明**，所以本仓库已经带了截图基线工具（§9），不用自己从头搭。

---

## 6. 分阶段实施

每阶段独立可回退，每阶段跑 `npm run verify` + `npm run smoke` + `npm run perf` + `npm run visual:diff`，把 perf 数字写进提交说明。

### Stage 0 — 基线与开关（不改视觉）
- `npm run build:web` → `npm run visual:baseline`（要更全的矩阵用 `node tools/visual_capture.mjs --out=.plan/visual/baseline --matrix=full`）；
- 记下 `npm run perf` 数字（`.plan/perf/latest.json`）；
- 加 `?renderer=svg|canvas` 查询参数 + `localStorage cs2_ui_v2:cityRenderer`，默认 `svg`；加空壳 `scene-canvas.ts`（先只画一个底框，不接管内容）；
- 验收：三模式与现在完全一致，`smoke` 全绿，`visual:diff` 0 差异。

### Stage 1 — 色块转 Canvas
- `zoning-layer.drawBlocks()` 只留 pick 登记 / 标签候选 / `isBlockDrawn()`；颜色与透明度按 §4.1；
- 验收：用地模式 `visual:diff` ≤ 0.4% 且差异只在色块边缘；切阶段主线程下降 2–3 ms。

### Stage 2 — 线网转 Canvas（主要收益）
- 含 bridge 外框、dash、地铁线颜色、骨架压暗、共线绿道让位；
- 验收：交通/综合模式视觉一致；`TaskDuration` 22 → ≤ 10 ms；拾取全过；`visual:diff` ≤ 1.5% 且逐张看 `diff.png` 确认差异只在边缘。

### Stage 3 — 阶段位图缓存
- 按 §4.2；缩放结束 / `bumpDataVersion()` / 图层变化时失效；
- 验收：切阶段 ≤ 3 ms，命中时 ≈ blit；`visual:diff` ≤ 0.05%（缓存不应改变像素）；内存 ≤ 40 MB。

### Stage 4 — 导出改造
- `exportFullMapPng` / `buildViewSheet` 改用 `drawScene(scale)`；保持 `layoutSheet()` 的版式；
- 验收：PNG/PDF 与迁移前对比，图元位置一致、文字清晰。

### Stage 5 — 收尾
- 默认渲染器切 `canvas`，删 SVG 建节点死代码与失效 CSS（`style.css` / `shell.css` 里约 26 条 `.feat-shape` / `.shore-*` 规则）；
- 更新 README §5.4/§5.5、AGENTS 文档地图、`docs/OPTIMIZATION_PIPELINE.md`；
- 验收：全部门禁绿 + 人工抽查 9 张图（§9）。

---

## 7. smoke 断言改造

三类断言，改法不同：

1. **纯 UI / 交互状态**（模式、阶段按钮、检查器、草稿、导出、302 跳转）——不动。
2. **数图元**（`.feat-shape` 数量、`polyline[data-sub-type^="road_"]` 数量）——改成数 `pickables()`。在 `main.ts` 加只在 DEV/smoke 可用的钩子：
   ```js
   window.__cityPickables = () => ({
     traffic: traffic.pickables(),   // 折线/点要素 + 岸线（concat，见 traffic-layer.ts）
     blocks: zoning.pickables(),
     sites: sites.pickables(),
   });
   ```
   断言从「P1 有 N 个节点」改成「`traffic.filter(f => f.phase <= 1).length === N`」。
3. **看颜色/可见性**（"presentation colors match"、"block visible"）——改成采样 canvas：`ctx.getImageData(x, y, 1, 1)` 在已知坐标断言色相（±8/通道），或整图交给 `visual:diff`。

另外补两条：
- **拾取**：在已知坐标点按 → 选中 id 与迁移前一致（canvas 不影响它，正好用来证明"没改坏"）；
- **缓存**：P1→P5→P1，缓存命中数 ≥ 1（Stage 3）。

**重要契约**：批量建 DOM 时 `data-feature-id` / `data-sub-type` / `data-metro-line` / `data-linked-shore-id` 这些属性是 smoke 与拾取回查依赖的，迁移时别顺手删（本会话就因为这个挂了 8 条 smoke）。

---

## 8. 视觉验收工具链（不依赖视觉能力）

**前提**：不要指望"看一眼就知道对不对"。仓库自带两件工具，已实测过：

```powershell
npm run visual:baseline     # 迁移前录基线（9 张：3 模式 × P1/P3/P5）
npm run visual:capture      # 每次改完录当前
npm run visual:diff         # 逐像素比对，超阈值非零退出
```

- `tools/visual_capture.mjs`：无头 Edge/Chrome + CDP，固定视口 1440×900、固定主题/相机、`prefers-reduced-motion: reduce`，等 `is-ready` + 字体 + 底图 + 两帧 rAF 再截图；`manifest.json` 记录 `buildId`/`contentHash`（内容一变就要重录基线）。`--matrix=full` 追加暗色与 4 个视图缩放档。
- `tools/visual_diff.py`：逐通道容差（默认 6/255）+ 变化像素占比 + 变化包围盒 + 最大连通块；输出 `report.json` 与 `*.diff.png`（红=变化）。
- 已验证：同一构建连拍两次 **9/9 张 0 像素差异**；换一张别的模式截图立刻 `17.083% / blob 87156 / FAIL`。

阈值（**Stage 1 实测后再校准，不要照抄**）：

| 阶段 | `--max-ratio` | `--max-blob` | 预期 |
| :--- | ---: | ---: | :--- |
| Stage 1（色块） | 0.004 | 4000 | 只有色块边缘抗锯齿差异 |
| Stage 2（线网） | 0.015 | 20000 | 线边缘差异更多，逐张看 `diff.png` 确认只在边缘 |
| Stage 3（缓存） | 0.0005 | 500 | 应与 Stage 2 完全一致 |

diff 抓不到的两件事，用别的办法兜：

1. **基线本身是错的**——diff 只比"和迁移前像不像"，所以基线必须是当前已验收版本；
2. **整片错画/漏画**——用 `getImageData` 在 5–10 个已知坐标（各类型街区中心、主干线中点、地铁线、留白）采样颜色断言（建议直接进 smoke）。

**人工检查点**：每阶段结束把 `.plan/visual/current/` 的 9 张图（暗色再加 3 张）交给有视觉能力的人或多模态模型看一遍，只看三件事：**有没有整块缺失、颜色是否明显不对、图层顺序是否颠倒**。这一步只在阶段门禁做，不是每次提交。

---

## 9. 风险与回退

| # | 风险 | 等级 | 缓解 |
| :--- | :--- | :--- | :--- |
| 1 | 视觉细节回归（描边宽度、dash、圆角、叠放顺序、压暗比例） | 高 | `?renderer=` 双实现 A/B + `visual:diff` 三档阈值 + 逐张看 `diff.png` |
| 2 | smoke 断言失效导致覆盖率下降 | 高 | 按 §7 改造；`pick.ts` 单测保留；补坐标采样与截图矩阵 |
| 3 | 导出版面错位 | 中 | 导出复用同一 `drawScene()` 与 `layoutSheet()`；对比迁移前后 PNG 尺寸/图例位置/底图比例 |
| 4 | 高分屏 / 放大发糊 | 中 | `dpr = min(devicePixelRatio, 2)`；缩放结束按新 zoom 重画；Stage 3 按 zoom 分档缓存 |
| 5 | 内存（多阶段位图） | 中 | LRU ≤ 3、按渲染尺寸缓存、只缓存当前结构配置 |
| 6 | 分屏对比画两遍 | 中 | 两个离屏 canvas 各画一次；命中缓存只 blit（实测 ≈ 0 ms） |
| 7 | 编辑态与 canvas 不同步 | 中 | 编辑手柄/预览继续走 SVG；`drawEditing()` 不变；保存后 `bumpDataVersion()` → 缓存失效 |
| 8 | 触屏/缩放回归 | 低 | 手势层与渲染无关，不动 |
| 9 | 可访问性 | 低 | SVG 图元本来无语义；UI 控件不动 |

**硬回退**：`?renderer=svg|canvas` + `localStorage cs2_ui_v2:cityRenderer`，两套并存一个版本；默认只在 Stage 3 验收通过后切 canvas。出问题改默认值即可，不动数据。

---

## 10. 验收清单（Done）

- 切阶段主线程 `TaskDuration` ≤ 10 ms（Stage 2）、≤ 3 ms（Stage 3）；
- 拖拽/缩放每步 ≤ 1 ms（现在 0.1–0.3 ms，不能退化）；
- `npm run visual:diff` 在 §8 阈值内非零退出即为不通过；
- `pick.ts` 单测、smoke 拾取场景、搜索/深链/Esc/分屏只读全部保持；
- PNG/PDF 导出可用且版面一致；
- `npm run verify` / `npm run smoke` / `npm run perf` 全绿，`consoleErrors: []`。

---

## 11. 不要做

- 不要动 `content/*.json`、配色、图层顺序、标签避让参数、`meta.ui` 契约；
- 不要把标签或编辑手柄塞进 canvas（丢文字清晰度与现有交互）；
- 不要退回「SVG 描边命中」，拾取只走 `pick.ts`；
- 不要为了 canvas 改 `/api/state` 形状或分片方式；
- 不要一次性把默认渲染器切过去；
- 不要在 `pointermove` 里重画 canvas（只有渲染、缩放结束、数据变更才重画）。

---

## 12. 常见坑（本会话踩过的）

1. **先 `build:web` 再截图/冒烟**：`serve.mjs` 读 `dist/`，否则测的是旧产物。
2. **端口**：`perf` 用 5770/9444，`visual` 用 5811/9491，`smoke` 自己起服务；同时跑会抢端口。
3. **`data-*` 属性是契约**：`data-feature-id` / `data-sub-type` / `data-metro-line` / `data-linked-shore-id` 别删（smoke 与 hover/拾取回查在用）。
4. **标签依赖相机可见范围**：`placeLabels` 用 `camera.visibleBounds(14)`；canvas 迁移后标签仍需每帧重排（或按缩放档缓存），不要"画一次就不管"。
4.1 **路名有配额，别退回"每段贴一次"**：`traffic-layer.ts` 的 `pushRoadLabels()` 在交给碰撞求解器之前做两件事——
一帧里一个路名只留一条（取覆盖最长的那段），以及在 `zoom < 0.62`（全景）只贴主干道及以上。
480 段路逐段贴名时全景是一层字盖住线网；这个配额是"地图能读"的前提。选中项的标签 `force` 不参与配额。
5. **`geomOf()` 缓存**：街区 points/面积/质心/包围盒都缓存，几何一变必须 `markGeometryDirty()`。
6. **`bumpDataVersion()`**：任何编辑后它会让 `cityIndex` 重建；canvas 缓存也必须挂在这上面失效。
7. **`state.scenePhase`**：`buildScene()` 期间各图层靠它读同一阶段；拆成 collect/paint 两段后要保持同样的时序。
8. **分屏只读**：`state.compare.on` 时场景 `pointer-events: none`、不拾取。唯一例外是提案对比左半（`proposal && !cartoRoads` 且 `x ≤ split`）的实建观测道路 → `obs-road`：拾取候选来自 `observedRoadPickTargets()` 的几何数据（不依赖 DOM，SVG / canvas 同口径），右半提案与普通阶段分屏仍只读（见 CITY_INTERACTION_GUIDE §3.1）。
9. **不透明度滑杆**：现在是只改图层组 `opacity`（0.2 ms），canvas 版要能实时改两组 alpha 而不重画整个场景（或重画，但 2.6 ms 也能接受——先测再定）。
10. **阶段淡入**：`replayPhaseFade()` 用 rAF 重启，不要加回 `getBoundingClientRect()` 强迫回流。

---

## 13. 关键位置

| 用途 | 位置 |
| :--- | :--- |
| 场景编排 / 分屏 / 渲染顺序 | `src/pages/city/main.ts`（`buildScene()` / `render()` / `renderCompare()` / `applyCompareSplit()`） |
| 路网、岸线、盾牌、图例 | `src/pages/city/traffic-layer.ts` |
| 色块、用地条、聚光 | `src/pages/city/zoning-layer.ts` |
| 设施标记、地铁圆环 | `src/pages/city/sites.ts`、`metro-stations.ts`、`metro-symbol.ts` |
| 几何拾取（不要改） | `src/pages/city/pick.ts` |
| 标签避让（不要改） | `src/shared/labels.ts` |
| 路名配额（去重 / 缩放分级） | `src/pages/city/traffic-layer.ts` → `pushRoadLabels()` |
| 相机 / 视口缓存 | `src/shared/camera.ts` |
| 导出 | `src/shared/export.ts`（`rasterizeOverlay()` / `buildViewSheet()` / `exportFullMapPng()`） |
| 图层预设与分组 | `src/pages/city/layers.ts` |
| 色板 | `src/shared/zone-palette.json`、`src/shared/traffic-palette.json` |
| 测试 | `tools/smoke.mjs`、`tools/perf_bench.mjs`、`tools/ui_logic_test.cjs` |
| 视觉基线 / 像素 diff | `tools/visual_capture.mjs`、`tools/visual_diff.py`（`npm run visual:*`） |

---

## 14. 附录：本会话实测原始数据（复测可对照）

```text
场景：城市页 ?mode=integrated&phase=5，1440×900，headless Edge --disable-gpu
SVG 图元：.feat-shape 1248（684 polygon + 429 polyline + 点/圆）
SVG 节点：约 1789，属性约 14,042

切阶段（Performance.getMetrics，20 次平均）：
  ScriptDuration 11.2 ms / RecalcStyle 2.7 ms / Layout 2.3 ms / TaskDuration 22 ms

DOM 构建（原型打点，每次重建）：
  批量建前 setAttribute 5.31 ms，DOM API 合计 8.17 ms
  批量建后 setAttribute 2.59 ms，DOM API 合计 5.47 ms

Canvas 原型（同一份数据）：
  1600² 全量重画 2.6 ms（max 5.7）
  4× 视口裁剪重画 0.3 ms
  位图 blit ≈ 0 ms
  1600² 强制栅格一次 31.8 ms

节点操作成本（选择保留式方案时的参考）：
  250 个节点 display 切换 0.1 ms
  1248 个节点 class 切换 1.5 ms
  684 个节点同父重排 0.4 ms

视觉基线：9 张（3 模式 × P1/P3/P5），同构建重拍 0 像素差异
```

---

## 15. 可直接粘贴的启动提示

```text
读 docs/CITY_CANVAS_RENDER_GUIDE.md，按 Stage 0 → Stage 5 实施「城市建设页色块与线网改用 Canvas 绘制」。

开工前：
1. 先看 §1 工作区状态：工作区是脏的，混着交互重构与性能优化，不要 revert/stash/整目录提交；
2. npm run build:web 后跑 npm run visual:baseline 录基线，再跑一次 npm run perf 记数字。

硬约束：
- 只改渲染实现；不动 content/、配色、图层顺序、pick.ts、labels.ts；
- 标签、设施标记、选中覆盖层、编辑手柄继续留在 SVG；
- 默认渲染器保持 svg，Stage 3 验收通过后才切 canvas；
- 每阶段跑 verify / smoke / perf / visual:diff，perf 数字写进提交说明；
- visual:diff 超阈值 = 不通过；diff 图要自己看一遍确认差异只在边缘。

验收：
- 切阶段 TaskDuration ≤ 10 ms（Stage 2）、≤ 3 ms（Stage 3）；
- 拖拽/缩放每步 ≤ 1 ms；consoleErrors 为空；
- 9 张截图交人工/多模态模型抽查（整块缺失、颜色错、图层顺序颠倒）。
```
---

## 16. 迁移后的开放项（v3.5 候选，2026-12-09 复核）

按"用户能感知 + 只有 Canvas 才做得到"排序。第 1 项是唯一的**质量回退**，其余是增量。

### 16.1 高倍放大发糊 —— **已实现（v3.5，detail-canvas）**

现状：`#scene-canvas` 的背板固定 `1600 × min(dpr, 2)`，屏幕上是 `zoom × dpr` 个
设备像素 / 地图单位 → **上采样倍数 = zoom**。100% 缩放 1:1 清晰，276% 就是 2.76×
拉伸（细线、虚线、立交轮廓最先糊）。SVG 时代是矢量，任意倍率都清晰。

为什么 Canvas 能做到：`paintSceneForExport(ctx, spec, view, box, target, clip)` 已经
提供"按任意 `box`（地图单位）+ 任意目标像素重画"的原语（导出就在用），把
`box` 设成相机可见矩形、`target` 设成 `viewportCSS × dpr × zoom / zoom` 即可；
指南 §2 实测"4× 视口内裁剪重画 400×400 单位 = 0.3 ms"。

建议做法（detail overlay，不要动主画布）：

1. `#stage` 里加第二张 `<canvas id="detail-canvas">`（`pointer-events: none`，z 在
   `#scene-canvas` 之上、`#svg-main` 之下），CSS 位置/尺寸写成**可见地图矩形**；
2. 只在 `zoom ≥ 1.35` 时启用，`pr = min(zoom × dpr, 3)`，背板 = 可见区 × pr（约
   20 MB，不是 1600² × pr）；
3. 重画时机：滚轮停手 140 ms、`render()`、选中变化（复用 `requestCanvasRepaint`
   的 rAF 合帧）；**不要**在 `pointermove` 里重画（§11 同款约束）；
4. 验收：`npm run visual:canvas`（1600²、dpr1、无缩放）必须仍是 0 px 差异——detail
   层不参与该门禁；`npm run visual:diff` 的 `view` 档位会跨过 1.35×，**需要重录
   基线**（重录前把 before/after 的高倍局部图交给人工/多模态模型看一眼：只允许
   "更锐利"，不允许位置偏移、颜色变化、整块缺失）。

**落地结果（2026-12-09 实测，1440×900 / dpr1 / GPU 无头）**：

- 背板 = 可见区 × pr，而 pr = zoom×dpr ⇒ 背板宽 = **视口宽 × dpr**，与 zoom 无关
  （4.8× 时 784×658），所以不需要按 zoom 限制内存；`DETAIL_MAX_PR = 8` 只是安全阀。
- 单次重画 **1 ms**（可见区内 39 条线 + 0 块，按 bbox 预筛后才 trace）。
- 锐利度（梯度能量，视口裁剪区内，4800% 注：zoom 4.8）：
  canvas 无细节层 **14.72** → 有细节层 **15.88** → SVG 矢量基准 **15.79**；
  比值 detail/svg = **1.01**、canvas/svg = **0.93**。即细节层把清晰度补回矢量水平。
- 对齐：把细节层平移 ±1px 再算 MAD，(0,0) 最小（4.03），±1px 升到 6.7–9.5，
  证明与主画布逐像素对齐。
- 开关：`?detail=0`；滚轮 / 拖动期间自动收起（避免拖着一条"锐利矩形"），
  停手 140 ms 后重画。冒烟断言：全图视图不出现、放大后覆盖整块可见视口、
  pr = zoom×dpr、滚轮时收起。
- 回退：删掉 `#detail-canvas` 相关代码即回到旧行为；主画布与 `visual:canvas` 门禁
  不受影响（该门禁只读 `#scene-canvas`）。
- 仍需人工确认的一项：`visual:diff` 的 `view` 档位会跨过 1.3×，基线要在内容定稿后
  重录；重录前请人工/多模态模型看 `.plan/visual/detail-ab/compare-3way.png`
  （canvas 无细节层 / 有细节层 / svg 基准 三联图）。

### 16.2 阶段轴 hover 预览（Canvas + 缓存直接解锁）

位图命中时 blit ≈ 0 ms，理论上把鼠标移到 P1…P5 上就能"预览城市长出来"，松手回原
阶段。缺口：① `drawScene` 需要一个 `SceneSpec` 才肯 blit，缓存命中时其实不需要
spec —— 建议加 `blitCachedLayer(ctx, kind, cacheKey, size, pr, alpha): boolean`；
② LRU 只有 4 张（42 MB 预算），±1 阶段之外都是 miss，需要给"预览"单独留一格或把
预算提到 ~60 MB；③ 预览期间 SVG 标签/设施仍是当前阶段，要么整体淡出覆盖层，要么
不预览。

### 16.3 交互侧的其它候选

- **框选 / 多选**：渲染侧已经没有 DOM 成本（矩形 + 几何筛选），瓶颈在选中模型
  （检查器、同址列表、URL 深链都按单选写）。
- **双指缩放**：手势层已经 pointer 化，剩下是两指中点 + 距离比换算到 `camera.zoomAt`。
- **拾取空间索引**：hover 现在每次都遍历 ~600 个 pick target（bbox 预筛），单次
  <2 ms；上网格后可以做到 <0.2 ms，收益在 hover 更顺滑，不是必需。

### 16.4 度量口径（别再踩的坑）

- 比渲染器 / 判交互卡顿：`--gpu`（见 `docs/OPTIMIZATION_PIPELINE.md` §9.1）。
- 像素门禁：`--disable-gpu` + `--force-device-scale-factor=1`（`visual:*` 已内置）。
- 冒烟断言不要在 `tools/smoke.mjs` 的模板字符串里写 `\\d` 这类转义正则——会被
  模板求值吃掉一层；用 `includes()` 或字面量比较。
