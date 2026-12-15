# 内容、草稿与构建的性能优化

> 状态：已实施。本文只记录本轮性能优化的数据布局与调用约定，不改变规划内容、
> 命名或坐标。相关入口：[tools/content_store.py](../tools/content_store.py)、
> [tools/build.py](../tools/build.py)、[tools/plan.py](../tools/plan.py)、
> [tools/serve.mjs](../tools/serve.mjs)、[src/shared/storage.ts](../src/shared/storage.ts)。

## 1. zoning 分片

`zoning` 仍然是一个逻辑数据集，API 和校验拿到的对象不变；只是磁盘上拆成三个文件：

```text
content/zoning.json             meta / phases / zoneTypes / facilityLayers
content/zoning.blocks.json      blocks[]
content/zoning.facilities.json  facilities[]
```

`tools/content_store.py` 负责组合与写入：

- `load_dataset("zoning")` 把三份文件合成 `ZoningData`；
- `save_dataset("zoning", value)` 只写内容真正变化的文件；改一个街区不再重写
  1.7 MB 的 blocks 文件，也不会碰 facilities 分片；
- `plan.py propose/apply/rollback`、`validate.py`、`build.py`、`serve.mjs`、
  Vite dev 中间件都走同一个组合规则；
- 旧格式（`zoning.json` 仍带 `blocks`/`facilities`）仍能读取，便于回滚旧备份。

迁移命令（幂等）：

```powershell
python tools/plan.py shard-zoning
```

## 2. 阶段摘要 / 首页瘦身

`tools/build.py` 现在预计算 `data/summary.json`：每个阶段的道路/街区/设施累计与
新增，以及道路阶段流。首页不再为了 KPI 下载完整的 `traffic` + `zoning`，只请求：

```text
/api/state?include=strategy,summary
```

城市建设页仍然请求 `strategy,traffic,zoning`；`summary` 也会随全量 `/api/state`
返回，不影响旧调用。摘要与 `manifest.files` 一起校验，内容漂移时 `build.py --check`
会报告。

## 3. 按需生成 data/*.js

`data/*.js` 是导出/审计快照，页面运行不读取。日常 `npm run build` 现在使用：

```powershell
python tools/build.py --no-data
```

只写 `data/summary.json` 和 `manifest.json`，跳过三份大 JS 快照。发布/归档或需要
刷新 `data/*.js` 时显式运行：

```powershell
npm run build:data
```

`npm run verify` 仍然会 `build.py --check` 检查 `data/*.js`、`summary.json` 与
`manifest.json`，因此内容变更后未刷新快照会在 CI 暴露。

## 4. 草稿改为差量

`src/shared/storage.ts` 的草稿格式升级为 v2：

```json
{
  "v": 2,
  "page": "zoning",
  "baseContentHash": "…",
  "savedAt": "…",
  "operations": [
    {"op": "update", "collection": "blocks", "item": {"id": "ZB_…"}},
    {"op": "remove", "collection": "facilities", "id": "FAC_…"}
  ]
}
```

- 保存时和当前定稿做差量；差量比完整数据更小时写 v2，否则回退 v1 完整快照；
- 加载时 `applyDraftOperations(base, operations)` 在内存中恢复，不把完整数据
  塞进 `localStorage`；
- 旧 v1 草稿继续可读；旧版本草稿仍保留导出入口（v2 导出差量包）。

## 5. 延迟克隆

`city.html` 初始化时把 API 的 `traffic`/`zoning` 当只读基准，不再无条件深拷贝。
只有第一次进入编辑（改曲线、画路、标点、改街区、加设施、表单修改）时，
对应图层调用 `ensureMutable()` 克隆一次；纯浏览不会产生两份 1–2 MB 的对象图。

## 6. 复测

```powershell
npm run verify
npm run build:web
npm run smoke
npm run perf    # 结果写 .plan/perf/latest.json
```

当前基准（1440×900 headless Edge，内容约 480 条交通要素 / 677 街区）：

- 首页首屏请求从 `strategy,traffic,zoning`（约 950 KB / 266 KB gzip）降到
  `strategy,summary`（约 132 KB / 34 KB gzip）；
- 区域内容写入只 touch 变更分片；改一个街区不再重写 facilities 分片；
- 纯浏览不克隆数据，首次编辑才复制一次；
- 草稿 `localStorage` 从整份数据降为变更操作（单条道路改名约 578 B，
  完整 traffic 草稿约 267 KB，约为 0.22%）。

## 7. 渲染路径：别再逼布局、别重复写 DOM

一轮 profile（CDP sampling + 原型打点）显示，交互卡顿不完全在业务代码里：

- `setPhase()` 重建完场景后调用 `svg.getBoundingClientRect()` 只是为了重放
  淡入动画，这一下把 1600×1600 的舞台强制布局一遍（约 5 ms/次）；
- `Camera.apply()` 在每帧平移后读 `viewport.clientWidth`，同样强制布局；
- `visibleBounds()` 在建场景/选中态里被调用，读 `clientWidth`；
- 不透明度滑杆、分屏拖拽每次都整场重建（2×20 ms）；
- 侧栏图例、用地条、阶段按钮在每次 `render()` 里重写 `innerHTML`，
  进而触发侧栏 `ResizeObserver` / `MutationObserver` 再读一次布局。

现在的约定：

| 位置 | 约定 |
| :--- | :--- |
| `src/shared/camera.ts` | `apply()` 不读布局；`toMap()` / `visibleBounds()` / `zoomAt()` 只用缓存矩形（`measure()` + `ResizeObserver` 维护，`ensureMeasured()` 兜底首帧） |
| `src/pages/city/main.ts` | 阶段淡入用 `requestAnimationFrame` 重放 class；分屏拖拽只改两个 clip 矩形；不透明度滑杆只改图层 `opacity` |
| `src/shared/shell.ts` | 侧栏滚动提示的 `update()` 合并到一帧一次，答案没变就不写 class |
| `src/shared/ui.ts` | 阶段按钮只在阶段表/选中阶段变化时重写 |
| `src/shared/cityIndex.ts` | `activeSites()` 按 (index, phase) 记忆化；站点去重会按街点逐个调用它 |
| `src/shared/dom.ts` | `svgEl()` 用 `for...in` 设属性，不再为每个节点分配 `Object.entries` 数组 |

基准里补了三个回归指标（`tools/perf_bench.mjs`）：`*-opacity-drag-max`、
`*-split-drag-max`、`city-traffic-pan-move-max`。它们正常应在 1 ms 量级；
一旦回到 20 ms 以上，说明又有人在拖拽/滑杆里整场重建了。

选中也改成 pointer 手势（按下→抬起、4 px 阈值），基准里的点击步骤用
`PICK()` 派发真实的 pointerdown/pointerup，不要退回去只发 `mousedown`。

## 8. 场景批量建 DOM

选中改成几何拾取后，线/点/色块节点不再需要各自挂 `mousedown`，于是整批用
markup 字符串一次插入，事件改成组级委托：

| 图层 | 做法 | 备注 |
| :--- | :--- | :--- |
| 色块（684 个 `<polygon>`） | 一条 `innerHTML` + `zg` 上的 `mouseover` / `mouseleave` 委托 | 选中态类直接写进 markup；`isBlockDrawn()` 改查 `drawnBlockIds` Set |
| 路网 / 轨道 / 公交 / 水运 / 航空（约 400 条 `<polyline>` + 点） | `<g class="feature-layer">` 一次 `innerHTML`，立交符号（order 105）在插入后 append 保序 | `data-feature-id` / `data-sub-type` / `data-metro-line` / `data-linked-shore-id` 必须照旧发出：smoke 与拾取回查都依赖它们 |
| 公交细站（169 个 `<circle>`） | 一段字符串一次写入 | 仅在 `#chk-stops` 打开时存在 |

实测（同一台机器、同一次 render，用 DOM 原型打点统计每次重建的 API 耗时）：

| 指标 | 逐个建节点 | 批量建 |
| :--- | ---: | ---: |
| `setAttribute` | 5.31 ms | **2.59 ms** |
| `createElementNS` | 0.78 ms | 0.52 ms |
| `appendChild` | 0.40 ms | 0.23 ms |
| DOM API 合计 | 8.17 ms | **5.47 ms** |

约定：

- 委托监听挂在图层组上，用 `event.target.closest("[data-feature-id]")` 回查；
  tooltip / linked-shore hover / 双击立交都走 `bindFeatureHoverEvents()`；
- 选中装饰需要节点引用时，插入后一次性 `querySelectorAll("[data-feature-id]")`
  建回 `trafficShapes`，不要在循环里保存引用；
- 新的图层如果还要逐节点挂闭包，先想想是不是能并进这一批——一次建场 1500+ 个
  闭包光 GC 就要几毫秒。

## 9. 色块 / 线网改 Canvas（渲染重构）

§7、§8 把 DOM 构建压到每次重建 5.47 ms 后，剩下的主线程大头是**每帧重新栅格化
1200+ 个矢量图元**：一次综合模式切阶段 `TaskDuration ≈ 22 ms`（JS 11.2 + 样式重算
2.7 + 布局 2.3），必然丢帧。§8 的批量建 DOM 继续抠只剩 2–3 ms，于是把可批量画的
**色块 + 路网 / 轨道 / 公交 / 水运 / 航空线 + 地铁线**搬进一张 1600×1600
`#scene-canvas`（见 [CITY_CANVAS_RENDER_GUIDE.md](CITY_CANVAS_RENDER_GUIDE.md) 全文）。

分阶段实施（每阶段独立提交、独立门禁）：

| Stage | 内容 | 提交 |
| :--- | :--- | :--- |
| 0 | `?renderer=svg\|canvas` 开关 + 空壳 `scene-canvas.ts`，视觉不变、双门禁 0 差异 | `fa6edbf` |
| 1 | 色块（含策略参考层）转 Canvas，`visual:canvas` 1:1 门禁 0 px | `9664bca` |
| 2 | 线网（bridge 外框 / dash / 地铁配色 / 骨架压暗 / 共线绿道让位）转 Canvas | `11b0ac3` |
| 3 | 结构化位图缓存（块层 + 线网层各一张扁平离屏，键 LRU）+ 空闲预热，默认切 canvas | `1ca8a95` |
| 4 | 导出走 `drawScene`（导出分辨率重画，比光栅 SVG 清晰） | `4edc8d8` |
| 5 | 清死代码、更新文档、人工抽查 9 图 | 本次 |

关键结论（本机 Windows / headless / `--disable-gpu` 实测，看比例不看绝对值）：

- **DOM 从约 1790 → 685 个 SVG 节点**（保留标签 ~100、设施 ~145、地铁圆环 ~120、
  控件若干），切阶段主线程在命中缓存时 **13–16 ms**，缩放 / 平移 / 不透明度滑杆
  每步 **≤0.3 ms**，位图 blit ≈ 0。
- **组 alpha 必须先拍平再乘**：`g.block-layer opacity=0.84` 在 SVG 里是整层拍平后
  乘透明度，逐图元 `globalAlpha` 复现会得到不同像素（1:1 门禁 3.6% vs 0.0%）；
  所以块层与线网层各自画进一张扁平离屏图，blit 时乘组 alpha。
- **画布存在本身在 `--disable-gpu` 下改变兄弟节点栅格化**：截图级 `visual:diff`
  即使内容逐像素相同也有 ~1% 边缘噪声，因此 canvas↔svg 的像素等价性用 1:1 位图
  门禁 `npm run visual:canvas` 证明，截图门禁只在单一渲染器内做回归。
- **分屏块层 alpha 是 op×0.5 不是 op**：`render()` 在 compare 模式提前 return，
  不走 `applySelection → syncZoningDim` 的 opacity 改写，Canvas 侧第一版误用 0.84
  导致分屏偏亮，已修（Stage 4 导出对比 14.9%→0.35%）。
- 高分屏 / 放大：`dpr = min(devicePixelRatio, 2)`，位图在 DPR2 自动降回 1×（否则
  5 阶段位图会到 200 MB）；缩放过程不重画，靠 CSS 缩放位图。
  **更正（2026-12-09）**：上一版这里写"档位切换 / 停轮后重画"，实际实现里**没有按
  zoom 重画**——位图分辨率与 zoom 无关，所以清晰度 1:1 只发生在 100% 缩放，更高倍率
  是 zoom 倍上采样。这是当前唯一未修的渲染短板，方案见
  [CITY_CANVAS_RENDER_GUIDE.md](CITY_CANVAS_RENDER_GUIDE.md) §16。

约定：

- `scene-canvas.ts` 是**纯绘制模块**——不碰 DOM 结构、不挂事件、不读相机；图层在
  `draw()` 里把这一帧真正要画的几何 / 颜色 / flags 交进 `sink`（BlockPaint /
  LinePaint / DotPaint），Canvas 与 SVG 两条出口共用同一份样式决策，不会漂移。
- 拾取、标签避让、hover 几何判定**完全不变**：Canvas 只是"谁画出来谁登记"的另一条
  出口；测试数图元从数 SVG 节点改成数 `__cityPickables()` / `__cityDrawn()`。
- 标签、设施 / 枢纽标记、立交符号、岸线组、选中态、编辑手柄、比例尺**留在 SVG**：
  它们要么需要真文字清晰度与避让，要么只需几十个节点的交互态，重画 Canvas 反而亏。

### 9.1 交互时延：软件光栅 vs GPU（2026-12-09 复测，必读）

`npm run perf` 默认带 `--disable-gpu`（像素确定性需要软件光栅），但**软件光栅会把
Canvas 的位图 blit 放大成主线程瓶颈**，于是同一份 `dist/` 能跑出两套相反的结论：

| 指标 | canvas · 软件光栅 | canvas · `--gpu` | svg · 软件光栅 |
| :--- | ---: | ---: | ---: |
| 综合 切 P5（点击同步阻塞） | 76.3 ms | 8.7 ms | 21.7 ms |
| 综合 选中一条路后重画 | 70.0 ms | 11.1 ms | 33.2 ms |
| 交通 切 P5 | 31.8 ms | 8.0 ms | 12.5 ms |
| 用地 切 P3 | 37.7 ms | 8.4 ms | 11.7 ms |
| 综合 分屏拖动每步 | 8.9 ms | 0.5 ms | 0.3 ms |
| 平移每步（两者） | 0.1 ms | 0.2 ms | 0.1 ms |

结论：

1. **判断"交互卡不卡"、或比较两个渲染器，必须加 `--gpu`**：
   `node tools/perf_bench.mjs --gpu --out=.plan/perf/gpu.json`。
2. 真实运行时 Canvas 比 SVG 快 2–3 倍（与迁移目标一致）；软件光栅数字只能当"最坏
   情况回归基线"，**不要据此判断 canvas 慢**。
3. 剩下的真实开销是**缓存未命中时的重 trace + 位图分配**（LRU 按 42 MB 预算只留 4 张
   1600² 图，综合模式 5 个阶段会轮转），见 §16 的后续项。

## 10. 地形数据（Carto）与构建

- 原始 Carto 导出归档在 `assets/terrain/raw/carto-20261214/`（只读，不手改）；1600 派生高程/坡度/山体阴影/水深/等高线由 `tools/terrain.py` 写到 `assets/terrain/`。
- `manifest.json` 的 `files` 收录 5 个派生地形文件；原始 9 个文件的哈希在 `content/map.json → terrain.raw.files`，由 `tools/validate.py` 校验存在性与哈希。
- `contentHash` 包含 `map.json`，因此地形元数据（配准、哈希、统计）更新会自然改变 `contentHash`，旧草稿按既有规则失效。
- `tools/validate.py` 对地形只做完整性校验（文件、哈希、尺寸、配准矩形）；坡度提示在独立的 `python tools/terrain.py audit --phases 1-3` 中，不进入 `npm run verify` 的硬门禁。
- 改地形派生资产后必须跑 `python tools/build.py`，否则 `build.py --check` 会报派生文件漂移。
