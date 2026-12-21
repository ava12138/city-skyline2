# 城市建设交互逻辑优化指南（交接用）

> **状态（2026-12 v3.4）：§2 的 P0-1 / P0-2 / P0-3、P1、以及 §2 P2 里的 hover 预览、指针化（触屏/笔）、隐藏图层提示、键盘选单已落地。**
> 本文保留为**规则依据**：§3 的目标模型就是当前实现，§4 的文件级拆解已按 `pick.ts` 落地。
> 落地位置：`src/pages/city/pick.ts`（纯函数拾取）、`main.ts`（pointer 手势 / 同址选单 / hover / 同址列表 / 隐藏提示）、
> 各图层的 `pickables()` 登记、`style.css` 的交互态、`tools/smoke.mjs`（交互断言）、`tools/ui_logic_test.cjs`（`pick:` 单测）。
> 尚未做：§3.2 的双指缩放、§4.5 的"点独立地铁站跳线路"（现在点站点会选中它所在的地铁线，因为站就压在线路上）、多选/框选。
>
> **v3.7 修正（骨架分层 + 底纹可点）**：
> ① **④支道 / 次干道（`road_collector`）升为骨架正式成员**——骨架读法下全彩 + 出路名，
> 不再压成底纹（它是"两层成网"里的骨干层，见 `docs/XUANTONG_PLAN.md` §3.4）。
> ② 剩下的底纹（街坊路 / 巷 / 绿道 / 常规公交 / 微循环）不再"看得见点不到"：照样登记为可拾取对象，
> 只把优先级降到 `PICK_PRIORITY.context`（低于所有正式要素、高于街区色块），选中即提回全彩；
> `is-context` 的 `pointer-events: none` 已删。
> ③ 骨架压暗**只跟细类走**：岸线关联的退线道路在骨架读法下同样压暗，只有"岸线阅读态"
> （`highlight-shore`）才豁免。细类清单只有一份：`layers.ts → SKELETON_CONTEXT_SUBTYPES / isSkeletonContext()`。
> 详见 §P0-2 与 §3.3。
>
> **v3.5 追加（Canvas 之后）**：① hover 改成 `#hover-geo` 双层描边 + tooltip 里报"同址 N 项"；
> ② `Alt+↑/↓` 同址循环；③ 高倍细节层 `#detail-canvas`（放大后按可见区重画，清晰度回到矢量水平）；
> ④ 全站快捷键表 `src/pages/city/shortcuts.ts`（`1–5` 阶段 / `[ ]` 翻页 / `0` 全图 / `+ - ←↑↓→` 视图 /
> `M` 模式 / `V E L P F` 工具 / `S` 岸线 / `R` 预留 / `B` 读法 / `C` 分屏 / `Delete` 删除 / `?` 总览），
> 输入框内不触发、带 Ctrl/Cmd 不接管。
> 交接对象：接手的 agent。
> 范围：**只改交互逻辑**（点选、平移、手势、同址要素、选中状态），不改规划数据 `content/*.json`，不改视觉规范（配色、字号、图层顺序、符号样式）。
> 表现层已验收：三种模式的图层、符号、标签、图例、暗色、1024/1180/1440 布局均无重叠、无横向溢出、无 console 错误（见 §1）。所以**不要为了做交互顺便改视觉**。
> 现状代码入口：`src/pages/city/main.ts`（相机/选中/URL/事件）、`traffic-layer.ts`（路网/轨道/公交/岸线/立交）、`sites.ts`（设施/枢纽/车站标记）、`metro-stations.ts` + `metro-symbol.ts`（地铁站圆环）、`zoning-layer.ts`（色块/设施）、`style.css`（命中与选中态）。

---

## 1. 表现层现状（已验收，不要回退）

- 交通模式：不出现用地片区/街区名；地铁站是线路色圆环（有设施的站在 `sites.ts` 画，其余在 `metro-stations.ts`），公交细点默认关；岸线按需、与共线绿道去重。
- 用地模式：只保留色块 / 片区名 / 街区名 / 设施名 / 地铁圆环；交通图层压暗成背景，不再画路名和“预留”角标。
- 综合模式：色块 + 骨架路网 + 轨道 + 设施 + 标签，标签统一由 `appendPriorityLabels` 避让。
- 实测（1440×900、1180、1024、暗色、分屏）：`text` 两两 `getBBox()` 无重叠；无横向/纵向滚动；`consoleErrors: []`。
- 地铁站：全城视图约 4–4.7px，放大到 170% 约 29–31px；站名在 ≥100% 缩放时放在圆环下方（可能被更优先的标签挤掉，这是避让器的正常行为）。
- 换乘站：`河口新都` 已合并为 M1/M4 同点换乘（数据提案 `merge-hjkxd-interchange`）。

---

## 2. 已确认的交互问题（按优先级）

### P0-1 从线/站点上拖动不能平移

- 现状：所有要素在 `mousedown` 就选中并 `stopPropagation`（[traffic-layer.ts](../src/pages/city/traffic-layer.ts) 的 `bindFeat`，`sites.ts` 的 `g.onmousedown`），所以从线、站点、立交上按下拖动不会触发 `camera.beginPan`（[main.ts](../src/pages/city/main.ts) 的 `viewport.onmousedown`）。
- 实测：从一条线上按住拖 96px，`#stage` 的 transform 不变；从空白拖才平移。
- 影响：高倍缩放时道路/轨道/线路密布，几乎找不到空白，平移非常别扭。

### P0-2 骨架模式的底纹道路仍可点

- 原始现状：`is-context` 只是 `opacity: .16`（[style.css](../src/pages/city/style.css)），`pointer-events` 仍是 `auto`。
- 实测：能选中几乎看不见的 `road_local`，而不是上面亮着的主干/快速路。
- **第一版修法（已废弃）**：把底纹整条踢出拾取。副作用是"看得见却点不动"——底纹仍画在屏幕上，
  hover 没提示、点下去没反应，用户只会认为 bug；且同一个 0.16 的视觉，有的能点（岸线关联支道、被选中项）有的不能点。
- **现行规则（v3.7）**：
  - 分层先纠对：**④支道 / 次干道（`road_collector`）是骨架正式成员**（全彩 + 路名），
    底纹只剩街坊路 / 巷 / 绿道 / 常规公交 / 微循环；
  - 底纹照样登记为可拾取对象，优先级统一降到 `PICK_PRIORITY.context`（220），
    低于所有正式要素、高于街区色块。于是"点骨架永远先命中骨架，点空白处的底纹也能选中它"，
    选中后 `trafficAlpha` 立刻把它提回全彩，等于就地确认。代价只有一个：底纹不能靠"吞掉事件"来让位。

### P0-3 细线命中热区太小

- 现状：命中完全依赖 SVG 描边；fit 40% 时街坊路 0.52px、支路 0.96px、主干 1.36px，没有透明加宽层。
- 实测：偏离线 3px 还能点到、4px 就落到别的线；低倍下选路靠运气。

### P1 同一条走廊上的多层要素只能点到最上面一条

- 数据事实：**6 条电车 + 8 条 BRT + 24 条绿道 = 38 条线，逐点都在某条道路 3px 内**（完全共走廊）。绘制顺序：道路 `order 1–5`，公交 9.3–9.4，BRT 9.6，电车 9.7，地铁 9.8，立交 105。SVG 谁在上面就点谁。
- 实测：点电车 T1 覆盖主干道的位置 → 选中 T1；再点一次是**取消选中**，不是切换。把电车层关掉后再点，命中的是 BRT7；还要再关 BRT 才轮到道路。
- 影响：这正是你提到的“电车道和主干道是一条、绿道和支道是一条”的核心问题；现在只能靠关图层或搜索绕开。

### P2 次要问题

- 只注册了 `mousedown`，没有 pointer/touch，触屏和笔不可用。
- 没有 hover 预览：用户点之前不知道会选中谁。
- 隐藏某类图层后，选中项还留在检查器里（形状已消失），状态不一致。
- 第二次点击同一点会取消选中，和“同址循环”的预期冲突（改 P1 时要统一）。
- 普通阶段分屏 / 提案对比的右半是只读的（`pointer-events: none`），不要在这里加拾取；提案对比左半「当前规划·实建为准」的实建观测道路是唯一例外（`obs-road`，见 §3.1）。

---

## 3. 目标交互模型（推荐方案）

### 3.1 拾取：几何命中 + 同址选单

不要依赖 SVG 的描边命中，改为**在点击位置做几何拾取**：

1. 点击（或 pointerup 且位移 < 4px）时，以屏幕 **8px** 容差收集候选：
   - 折线：点到线段的距离 ≤ `8 / camera.zoom`（地图单位）；
   - 点要素/立交/站点/设施：屏幕距离 ≤ 12px；
   - 岸线：沿用现有 `shore-hit` 的 14px 语义，或统一按折线处理。
2. 过滤：尊重当前模式、`state.groups`、`state.visSub`、阶段（`phaseOnly`）、`siteMode`、`contextOnly`（用地模式的交通层是纯背景，不登记）、`trafficToSite`（已被设施合并的点不再作为独立要素）。骨架读法的底纹**不过滤**，只降优先级（见 §3.3）。
3. 排序（只有 1 个候选时直接选中；多个时按此排序展示）：
   `设施/站点 > 立交 > 地铁 > 电车 > BRT > 铁路 > 高速 > 快速 > 主干 > 绿道 > 支路 > 街坊路 > 公交/微循环`；同优先级按距离近者优先。
4. **同址选单**：候选 ≥2 时，在鼠标旁弹一个紧凑列表（最多 5–6 条，带类型色块 / 名称 / `P阶段` / `id`），点哪条选哪条；Esc 或点空白关闭。选单不改变地图视野，只调用现有 `setSelection`。
5. **检查器“同址要素”列表**：选中后，在右栏顶部列出同一位置附近的其他候选（同一套收集逻辑，容差可放宽到 12px），可一键切换；这也是发现“被盖住的线”的主要出口。

**实建观测道路（`obs-road`，2026-12 增量）**：
- 单视图与**提案对比左半**（`state.proposal && !state.proposal.cartoRoads`，且地图 `x ≤ compare.split`）把
  `observedRoadPickTargets()`（Carto 原始折点；过滤与 `drawObserved` 同：`groups.road` / `visTrafficSub` / `phaseOnly`，用地模式 `contextOnly` 不登记）
  并入 `pickTargets()`；`kind` 为 `obs-road`，优先级取 `priorityOfSubType()`（与同等级规划路同档、按距离排序），
  同一位置就和规划要素一起进同址选单 / 同址列表 / Alt+↑↓。拾取只认几何数据，不依赖 DOM：SVG / canvas 两种渲染器都成立
  （观测层本身始终是 SVG DOM；hover 走 `#hover-geo`）。
- 对比模式只有左半可拾取（`comparePickContext()` / `pickingAllowedAt()`）；普通阶段分屏与提案右半仍不拾取；点空白左半清空选中。
- URL：`sel=<CartoID>&kind=obsroad`（也接受 `kind=obs-road` / 只带 CR 前缀的 `sel=`）；切换提案时保留选中，并在需要时把卷帘推到选中路之后。
- 右栏 `#obs-form`：游戏道路名 / 实际等级 / 实建长度（折点 × 10.05 m）/ Carto ID / 分区与导出日 / 映射状态 / 对应规划道路。
  映射读 `carto-links.roads.built`（best correspondence）与 `roads.plan[planId].state`（built / partial / planned；无记录 = 未建，
  不冒充 built），两者都没有才是 orphan。实建观测没有规划 notes；`#btn-obs-goto-plan` 会切到映射的规划道路（对比中会退出对比）。
  反向：选中已建 / 部分已建的规划路时，`decorateObservedSelection()` 顺 `link.built` 点亮对应的实建几何。
- 选中态：`.obs-road.is-obs-selected` + `#svg-main.has-obs-selection`（DOM 类两种渲染器一致）+ `selection-extra` 暖色光晕与 `sel-tag`。

### 3.2 手势：点击 vs 平移

用 pointer 事件重写地图手势：

- `pointerdown`：记录起点，开始候选平移（调用现有 `camera.beginPan` 的替代实现），**不选中**。
- `pointermove`：位移 ≥ 4px → 进入“平移中”，更新相机；位移 < 4px 不做选中。
- `pointerup`：若从未超过 4px 阈值 → 视为点击 → 走 §3.1 拾取；否则结束平移、不选中。
- 绘制工具（`draw_line` / `draw_point` / `add_fac`）仍按“按下即落点”，但同样用 4px 阈值避免拖动误落点。
- 触屏/笔：同一套 pointer 逻辑；双指缩放可以后续再做，不在本次范围。
- 右键继续 `preventDefault`；双击立交开图册的行为保留。

### 3.3 骨架模式与图层可见性

- 骨架读法的分层（v3.7）：**全彩骨干 = 高速 / 快速 / 主干 / ④支道·次干道 / 立交 / 铁路 / 地铁 /
  电车 / BRT / 水运 / 航空**；**底纹 = 街坊路 / 巷 / 绿道 / 常规公交 / 微循环**。
  ④支道进骨干层的理由：`docs/XUANTONG_PLAN.md` §3.4 把它和主干并称"两层成网"的骨干，
  压成底纹会让人误以为它不属于骨架（用户实测报障：东峡北麓路在骨架模式下像"没算进来"）。
- 两种"背景"要分开：
  - `contextOnly`（用地模式）：交通层整层是背景，**不登记拾取**，且整组 `pointer-events: none`。
  - `is-context`（骨架读法底纹）：**照常登记拾取**，优先级 `PICK_PRIORITY.context`，选中即提回全彩。
    细类清单只有一份：`layers.ts` 的 `SKELETON_CONTEXT_SUBTYPES` / `isSkeletonContext()`
    （压暗、标签让位、拾取降级三处都读它）。
- 压暗**只跟细类走**：岸线关联的退线道路（`.shore-linked`）在骨架读法下同样压暗；
  只有"岸线阅读态"（`highlight-shore`）才豁免——那时它们是核对退线与堤岸做法的对象。
- 底纹在骨架读法下不出路名标签（`traffic-layer` 的 `!modeDim` 判定），但 hover 有 tooltip、能选中，
  所以"没标签"不等于"不存在"。
- “全量”读法下底纹回到正常优先级。
- 收起某类图层（`state.visSub[id] = false` 或整组关闭）时：若当前选中项属于该层，检查器顶部显示“当前选中已隐藏”，提供“重新打开并选中”；或者直接清除选中。二选一，建议**保留选中 + 提示**，避免用户丢上下文。

### 3.4 视觉反馈（只加交互态，不改视觉规范）

- hover：给目标线加 1px 高亮描边 / 轻微发光，光标变 `pointer`；通过透明命中层或几何 hover（节流到 `requestAnimationFrame`）。
- 选中：沿用现有 `.is-selected` / 橙色 tag，不新增风格。
- 同址选单：复用现有 panel 变量（`--panel-2` / `--line` / `--accent`），字号 12–13px，和右栏卡片一致，不引入新组件库。

**Canvas 渲染后的落地形态（2026-12 v3.5）**：色块与线网没有 DOM 节点了，CSS 的
`filter: drop-shadow` 用不上，所以 hover 改由 `main.ts → showGeoHover()` 画一个
`#hover-geo` 覆盖层：**外层同色半透明光晕（stroke-opacity .28）+ 内层本色细边**，
复刻原 `.is-hover-target` 的观感；选中态仍由 `traffic-layer → decorateGlows()` 补
`sel-glow` 克隆（`.sel-glow` 的 drop-shadow 也只在 SVG 覆盖层成立）。
另外两件 canvas 之后才做成的提示：

- **hover 就报同址数量**：`同址 N 项 · 点击展开选择`（N ≥ 2 才出现）。点之前就知道
  会弹选单，不用先点一次再关掉。
- **Alt+↑/↓ 同址循环**：不用开选单，在同一点的候选之间直接换选中（视野不动）。
  右侧 `#pick-alts` 的提示里写了这个键。

---

## 4. 实现拆解（文件级）

### 4.1 新增 `src/pages/city/pick.ts`

纯函数模块，不碰 DOM：

```ts
export interface PickCandidate {
  kind: "feature" | "shore" | "facility" | "interchange" | "metro-station";
  id: string;
  name: string;
  subType?: string;
  phase: number;
  distancePx: number;
  priority: number;
  anchor: [number, number];
}

export function collectCandidates(ctx, mapPoint, opts): PickCandidate[];
```

要点：
- 遍历 `ctx.store.traffic.features` + `shorelines` + `ctx.index().sites`；
- 折线距离用 `pointSegmentDistance`，先用 bbox 预筛（避免 479 条要素全量算）；
- 容差 `tol = 8 / ctx.camera.zoom`，站点/立交按屏幕 12px；
- **不要**在 `requestAnimationFrame` 里跑全量拾取，只在点击/悬停时算；
- 暴露一个测试钩子（例如 `window.__cityPick = (x, y) => ...`，仅 `import.meta.env.DEV` 或 smoke 可读），方便 smoke 断言；或者让 smoke 直接派发 `pointerdown/up` 后再读 DOM。

### 4.2 `main.ts` 手势与选单

- 把现有 `viewport.onmousedown / onmousemove / onmouseup` 改为 `pointerdown / pointermove / pointerup`（保留 `onmousedown` 兼容可选）。
- 新建 `pickAt(clientX, clientY)`：
  - 转换到地图坐标（`camera.toMap`，注意相机缓存 rect 的改动）；
  - `collectCandidates`；
  - 0 个 → 点击空白：清空选中（推荐）或保持（二选一，写进注释）；
  - 1 个 → `setSelection`；
  - ≥2 → 打开选单（一个绝对定位的 `<div class="pick-menu">`，挂在 `#viewport` 内，`z-index` 高于标签、低于 tooltip）。
- 选单键盘：↑/↓ 移动、Enter 选中、Esc 关闭；Esc 关闭时不要同时清空选中（先关菜单，再按一次才清空）。
- 选中逻辑统一走 `setSelection`（已有 URL 同步），不要在各图层里各写一套。

### 4.3 `traffic-layer.ts`

- `bindFeat` 的 `onmousedown` 改为“只提供 hover/双击”；选中改由 §4.2 统一拾取，避免 mousedown 抢跑。
- 或保留 `onmousedown` 但只做 `preventDefault` + 不再 `stopPropagation`，让 viewport 手势接管；双击立交仍保留。
- 透明命中层：给每条折线追加同 `points` 的 `polyline`，`stroke: transparent`、`stroke-width: 12`、`pointer-events: stroke`、`data-feature-id`；仅在 hover 时用来找目标（或者只用几何拾取，二选一）。
- `shore-hit` 已经 14px，可保持不变；岸线仍按现有 `setSelection({kind:"shore"})`。
- 过滤：`is-context` **仍然登记**，优先级取 `pickPriorityOf(subType, true) === PICK_PRIORITY.context`；
  用地模式（`contextOnly`）才完全不登记。

### 4.4 `sites.ts`

- 设施/枢纽标记的 `onmousedown` 同样改为不直接选中；把“站点”作为候选交给 §4.1（`kind: "facility"`，anchor = 站点坐标）。
- 保持 `siteAt()` 去重逻辑；已被设施合并的交通点不重复出现在候选中。

### 4.5 `metro-stations.ts`

- 地铁站（独立站）目前只有 tooltip、不可选。若要做“点站看线路”，在候选里加 `kind:"metro-station"`，选中后跳到该站所在线路（`setSelection({kind:"feature", id: lineId})`）或打开一个轻量站卡。
- 注意：有设施的站由 `sites.ts` 负责，不要在 `metro-stations.ts` 再重复命中。

### 4.6 CSS

```css
.feat-shape { cursor: pointer; }
.is-hover-target { filter: drop-shadow(0 0 2px var(--accent)); }
.pick-menu { position: absolute; z-index: 12; min-width: 220px; ... }
.pick-menu button { ... }
/* 故意没有 pointer-events: none：底纹可点，让位靠拾取优先级 */
#svg-main.skeleton .layer-traffic .feat-shape.is-context:not(.is-selected) { opacity: .16 !important; }
```

### 4.7 分屏 / 绘制 / 编辑

- `state.compare.on`：不进入拾取（场景本身 `pointer-events: none`）。例外：提案对比左半（`comparePickContext()` 且 `x ≤ split`）的实建观测道路可拾取（`obs-road`）；右半 / 普通分屏仍只读。
- `state.tool` 为 `draw_line / draw_point / add_fac`：跳过拾取，保留落点；用 4px 阈值防误落。
- `edit` 工具：顶点/中点 handle 先命中（它们有独立 `onmousedown`），命中 handle 时不进入拾取；否则照常拾取。
- `state.tool` 为 `select` 时才启用同址选单。

---

## 5. 分阶段提交建议

1. **P0 手势层**：pointer 化 + 4px 阈值；不动拾取算法。验收“从线上能拖图”。（当时的“`is-context` 不可点”已被 v3.7 的优先级降级取代，见 §P0-2。）
2. **P0 命中层**：几何拾取 + 透明命中层（或纯几何），单候选直接选中。验收“细线在 40% 缩放下也能点中”。
3. **P1 同址**：多候选选单 + 检查器同址列表；把“再次点击取消选中”改成“选单/清空”语义。
4. **P2**：hover 预览、触屏、隐藏图层选中提示、键盘循环。

每一阶段单独跑 `npm run verify` + `npm run smoke`，并补对应断言（见 §6）。

---

## 6. 测试与验收

### 6.1 smoke（`tools/smoke.mjs`，在 `city-traffic` / `city-integrated` 里加）

- 重叠拾取：在电车/主干道共线的已知坐标点击（可用 `Input.dispatchMouseEvent` 或页面内派发 pointer 事件），断言出现 `.pick-menu` 且候选项 ≥2；点“主干道”后 `f-sub` 为 `road_arterial`。
- 单候选：关掉电车、BRT 后再点同一点，断言直接选中道路、不出现选单。
- 拖动：从线上按下移动 80px 再松开，断言 `#stage` transform 变化且选中未改变。
- 骨架（v3.7，三条，见 `tools/smoke.mjs` 的 city-traffic）：
  ① skeleton 读法下点一条孤立的 `road_local`，断言**选中它**（底纹看得见就点得到）；
  ② 再点一处 `road_local` 与 `road_arterial` 共线的位置，断言命中的是主干道（底纹让位）；
  ③ 断言 ④支道 `road_collector` 在 skeleton 与 full 两种读法下**登记数量一致且全部可点**（它是骨架成员，不是底纹）。
- 空白：点空白后 `#insp-empty` 可见。
- 分屏：`chk-compare` 打开后点击场景，断言选中不变。
- 提案对比（若 `/api/proposals` 有提案）：左半 `obs-road` = 全部 967、右半 0、左规划层无 built 规划线；点实建路选中 `obs-road` 且右栏出实建详情（含 Carto ID / 等级 / 长度 / 映射）；退出提案、普通分屏、单视图回归（`tools/smoke.mjs` 的 proposal compare as-built 段）。
- 绘制/编辑：现有绘制与顶点编辑断言保持通过。
- 隐藏图层：关闭某类后，断言“选中已隐藏”提示或选中已清除（按最终选择实现）。

### 6.2 手工矩阵

- 缩放：33% / 40% / 86% / 170% / 276%；
- 主题：light / dark；
- 宽度：1440 / 1180 / 1024 / 768（map-only）；
- 模式：综合 / 交通 / 用地；
- 工具：select / edit / draw_line / draw_point / add_fac；
- 状态：有选中 / 无选中 / 分屏 / 岸线打开 / 预留聚焦。

### 6.3 性能

- 拾取只在点击/悬停触发；479 条要素 + bbox 预筛，单次 < 2ms。
- 不要每帧计算；hover 用 rAF 节流。
- `npm run perf` 的 consoleErrors 必须为空，readyMs 不应明显回退。

---

## 7. 边界与风险

- **不要动数据**：本次不改 `content/*.json`；如果发现线路/站点坐标不对，走 `plan.py propose`，不要手改。
- **不要动视觉规范**：颜色、字号、图层顺序、`appendPriorityLabels` 的参数都由表现层锁定；交互只加 hover/选中态和选单，不加新配色。
- **相机缓存**：并行会话正在给 `Camera` 加 `getBoundingClientRect` 缓存（`measure()` + `ResizeObserver`）。拾取用 `camera.toMap` 即可；不要自己再读 layout。
- **多选/框选/编辑几何**不在本次范围；单选中模型保持不变。
- **移动端**：pointer 化后至少能点选和平移；双指缩放、长按选单可后续再做。
- **无障碍**：选单要能用键盘操作，按钮有 `aria-pressed` / 文本。
- **可回退**：分阶段提交，每阶段可单独 revert；不要一次性重写 `main.ts` 的整个事件区。

---

## 8. 不要做

- 不要把拾取改成“按住时每帧遍历所有要素”。
- 不要用 `elementFromPoint` 作为唯一真值（细线不可靠）；DOM 只用于 hover 视觉。
- 不要在 `sites.ts`、`traffic-layer.ts`、`metro-stations.ts` 里各写一套“点击 → 选中”；统一走 `main.ts` 的拾取与 `setSelection`。
- 不要为了“能点到下面那条”把图层顺序改掉；顺序是表现层约定，用同址选单解决。
- 不要删除现有的搜索、URL 深链、Esc、分屏只读行为。

---

## 9. 参考：当前关键代码位置（行号会随改动漂移）

| 用途 | 位置（v3.7） |
| :--- | :--- |
| 几何拾取（容差 / 排序 / 去重） | `pick.ts`：`collectCandidates()`、`PICK_PRIORITY`、`DRAG_THRESHOLD_PX` |
| 手势（按下 → 平移 or 点击） | `main.ts` 的 `gesture` / `trackPan()` / `finishGesture()` / `handleMapClick()` |
| 同址选单 | `main.ts` 的 `openPickMenu()` / `closePickMenu()` / `movePickMenu()`（`#pick-menu` 挂在 `#viewport` 内） |
| 同址列表 / 隐藏提示 | `main.ts` 的 `renderPickAlternatives()` / `revealSelection()` + `city.html` 的 `#pick-alts` |
| hover 预览 | `main.ts` 的 `scheduleHover()` / `updateHover()` + `.is-hover-target` |
| 谁可以被点到 | `traffic-layer.ts` `registerFeaturePick()` / `renderShoreLayer()`；`sites.ts` / `zoning-layer.ts` 的 `pickableX` 数组；都是 `pickables()` 导出 |
| 骨架分层 / 底纹压暗与让位 | 细类清单：`layers.ts` `SKELETON_CONTEXT_SUBTYPES` / `isSkeletonContext()`（④支道不在其中）；压暗：`dim.ts` `trafficAlpha()`（纯函数，canvas 直接用、SVG 侧对应 `style.css` 的 `.is-context` 两条规则）；让位：`traffic-layer.ts` `registerFeaturePick()` 里的 `pickPriorityOf(subType, true)` |
| 绘制/编辑工具 | `main.ts` `handleMapClick()`；`traffic-layer.ts` `drawEditing()`（顶点/中点手柄仍在自己的 `mousedown`，视口手势见到手柄就让路） |
| 选中与 URL | `main.ts` `setSelection()` / `selectPick()` / `syncSelectionUrl()` |

---

## 10. 交付定义（Done）

- 上面 §6.1 的 smoke 断言全部通过；
- `npm run verify`、`npm run build`、`npm run smoke`、`npm run perf` 全绿；
- 表现层无回退（§1 的检查项仍成立）；
- README §5.4 或 `docs/CITY_WORKBENCH_MERGE.md` §11 补一段“交互拾取规则”，把优先级、容差、选单行为写进文档，避免下次又被改回去。