# 路网交通 + 区域设施合并为「城市建设」单页 — 实施说明

> 状态：**已实施（v1）**。本文保留评估与分阶段设计，并记录最终实现与偏差。
> 目标：把 `traffic.html` 与 `zoning.html` 合并成一个“城市建设”工作台，让路网、轨道、公交、用地、公共设施在同一张图上联动。
> 结论：**已做；只合并工作台，未合并 `content/traffic.json` 与 `content/zoning.json`。**

---

## 0. 落地结果（先看这里）

```text
city.html                      # 唯一城市建设入口：?mode=traffic|zoning|integrated
src/pages/city/
  main.ts                      # 相机/阶段/选中/URL/工具栏/双草稿/双提案/唯一标签入口
  traffic-layer.ts             # 路网·铁路·地铁·电车·BRT·公交·水运·航空·岸线·立交图谱
  zoning-layer.ts              # 用地色块·用地结构·分区/设施色卡·P1/P2 分屏
  sites.ts                     # 去重后的设施站点（交通/用地两侧合一）
  layers.ts                    # 三模式可见矩阵（图层顺序与透明度起点）
  context.ts                   # 图层模块与宿主（main.ts）之间的接口
  style.css                    # 合并样式，图层前缀 .layer-traffic / .layer-zoning
src/shared/cityIndex.ts        # 跨数据集设施归并（facilityRef → 同坐标 → ≤12px + 名称包含）
```

- 旧页 `traffic.html` / `zoning.html` **已删除**；`tools/serve.mjs` 与 `vite.config.ts` 的 dev 中间件把旧地址 302 到 `city.html?mode=...`，查询参数原样保留。smoke 覆盖三种旧链接。
- 导航从三页变两页：`01 发展阶段` / `02 城市建设`；模式切换在工具条的分段控件里，不再占顶级导航。
- 数据侧零改动：没有合并 JSON、没有新增 `/api/city`、没有改 `plan.py`/`build.py`/`validate.py` 的数据集定义，也没有为去重删除任何交通点或设施。
- 验证：`npm run verify`、`npm run build:web`、`npm run smoke`（两页 + 三模式 + 旧链接 302 + 设施去重 + 双草稿/双提案 + PNG/PDF + 768/1024 布局）全绿。

### 0.1 与评估稿的偏差（实施时定的）

1. **标签只保留一个入口**：两个图层模块不再调用 `appendPriorityLabels`，只把 `LabelCandidate[]` 推给 `main.ts`；`main.ts` 在全图合成后调用一次，避免两套避让互相压盖。
2. **设施渲染整体移出 zoning-layer**：`sites.ts` 统一画交通点与设施点，`zoning-layer` 只画色块/结构/分屏；`traffic-layer` 跳过已并入站点的点要素。这样“机务段/总站两个点”在渲染层根治，而不是靠命名特判。
3. **站点与设施的保留规则**：站点在任一角色存活期间都显示（`phase = min(成员)`、`retirePhase = max(成员)`）；用地模式只显示“用地侧还活着”的设施，避免退工地块在用地视图里还挂着一个设施点。
4. **模式可见矩阵放在 `layers.ts`**，而不是把两套 `visSub`/`visZones` 互相同步。切换模式只改“画什么”，用户的细类开关保留；`任务预设` 按钮才会重置开关。
5. **分屏只在用地模式生效**（`state.compare && mode === zoning`），并且同样裁剪设施站点，符合“分屏裁剪不能只作用在色块层”的要求。
6. **视图合并**：交通的 6 个常用全景做一级按钮，用地的 9 个分区/工程视图进“更多视图”折叠区；id 冲突的 `p12`/`east` 保留交通侧语义，用地侧改名为 `s3_east`。
7. **搜索**：一个输入框，结果按 `设施 / 交通 / 岸线 / 街区` 分组；标题/ID 命中优先于备注命中，设施结果只出现一次（合并站点用交通侧角色名做别名，搜索“宣中西公交电车停保场”能命中 `FAC_S2_WEST_DEPOT`）。街区和设施仍能按“用地类型 / 设施分类”名称命中，语义与原两页一致。
8. **标签避让修正**：`appendPriorityLabels` 之前把 `y` 当文本框中心、并按固定 `charWidth` 估宽，中文标签在 1440px 会互相压线。合并页改成：CJK 按 1.5×`charWidth`、拉丁按 0.56×`charWidth` 估宽，`y` 按基线取框（−0.8em / +0.25em），并保留 1.5px 安全边距；同时新增 `occupied` 参数，把路牌、地铁线路牌、“预留”角标、门户圆点占用的矩形喂给避让器。1440px 下三种模式的标签互相压盖降到 0（用 `getBBox()` 逐个求交验证）。

### 0.2 v2 / v3 信息架构重做（2026-12，按使用反馈）

第一版把两页的功能原样搬进一个左栏，结果是「视图 + 任务预设 + 交通分类 + 叠加参考 + 搜索 + 用地结构 + 两套色卡 + 路网读法」平铺十几张卡，且默认落在交通模式。现在改成：

1. **默认综合**：`city.html` 无参数时进 `integrated`；模式顺序改为 `综合 / 交通 / 用地`。
2. **模式切换回到页头**：`综合 / 交通 / 用地` 分段控件放在阶段行（campaign），命令栏第一项是 `视图` 下拉；两者不再共处一行。
3. **左栏按模式分开**：
   - `综合`：阶段对比 → 综合筛选（5 个镜头预设 + `细调图层` 抽屉：8 组图层 / 标签 / 策略边界 / 透明度）→ 快速定位。
   - `交通`：阶段对比 → 交通编辑（检索 + 读法 + 5 大类 + 19 细类 + 地铁线路 + 累积/预留/堤岸/图谱 + 站点 + 图例）。
   - `用地`：阶段对比 → 用地编辑（检索 + 用地结构 + 14 类色卡 + 9 类设施）。
   - 阶段对比三个模式都在，是同一组控件；分屏内容跟随当前模式（综合=色块+路网+设施，交通=只路网，用地=只有色块与设施）。原「任务预设」三按钮、独立「图层」卡、编辑块前的说明段全部删除。
   - 检索框是同一个 DOM 节点：综合时在筛选卡之后，交通/用地时由脚本移入对应编辑抽屉顶部（一次实现，两处复用）。
4. **模式只给默认值**：模式切换把图层勾选重置为该模式的默认组合，之后以勾选状态为准；手改任意勾选会把 `综合筛选` 的高亮复位为「无预设」，不再出现“勾着但被模式藏掉”。
5. **分屏对比升级为场景级**：左右各选一个阶段（默认 P1 / P5），整个场景（色块 + 路网 + 轨道 + 设施 + 标签）各画一遍再 clipPath 切半；三个模式通用，分屏期间只读。旧实现只支持 P1 vs P2 且只裁色块层，已删除。
6. **工程视图描述统一**：内容提案 `ui-views-unified` 把两份数据集的 `meta.ui.views` 写成同一份 18 项清单（`kind` = overview / phase / district，阶段视图 bbox = 该阶段开工分区的并集），`validate.py` 强制两侧逐项一致；前端删除 `p12`/`east` 别名与 `s3_east` 补丁。改动走新增的 `plan.py` `set` 操作（只允许 `meta.` 前缀）。
7. **工作台字号放大**：UI chrome 基线 12.5px → 14px，按钮 13px、卡片标题 13px、行文本 13px、状态栏 12.5px、弹窗正文 12.5px；地图内 SVG 标签（13px / 片区 27px / 路牌 12px）保持不变。左右栏宽度 300 / 356px，1440px 下命令栏不横向滚动。
8. **标签避让再校准**：CJK 估宽、基线框、底部 7px 余量、门户标签错层；1440 / 1180 / 1024 三种宽度、三种模式用 `getBBox()` 两两求交验证 0 压盖。
9. **启动/切页不闪原始底图（v3.1）**：底图写在 HTML 里，会在数据到达前先画出来。现在 `#stage` 在首帧渲染前保持 `opacity: 0`，每页 boot 结束给 `.app` 加 `is-ready` 才淡入；`#map-veil`（主题色 + 旋转点 + “正在装配规划图层…”）延迟 200ms 才淡入，快的加载只看到中性底、慢的加载看到明确的加载态。boot 同时改成**只渲染一次**（原来 `setMode()` 和结尾各渲染一次），并留 6s 兜底：任何异常都不会留下空白地图。
10. **构建产物**：以上都不需要改 `content/`（除了统一视图那次提案）；`plan.py`/`build.py`/`validate.py` 的 dataset 定义没动。
11. **岸线改为按需叠加 + 共线绿道让位（v3.2）**：滨水绿道和岸线画的是同一条水边线，原来岸线常开，等于同一条线画两遍。现在：
    - `MODE_PRESETS` 三个模式的 `shore` 全部为 `false`（此前综合/交通是 `true`）；`SCENE_FILTERS` 只有 `岸线堤防` 这一个预设会带出岸线。
    - 入口：交通编辑块点「堤岸 / 自然岸线」= 开关该层并进入堤岸阅读态（`highlightShore`：压暗其它图层、显示图例、岸线段中点圆点）；综合模式在 `细调图层` 勾「岸线（按需）」= 只叠加、不压暗；「岸线堤防」镜头预设两者都做。图层面板、按钮、图例共用 `state.groups.shore` 这一份状态。
    - 共线让位：岸线打开时，`traffic-layer.ts → collinearShoreGreenways()` 用 24px 网格做“点到岸线线段”的邻域查询，把“≥55% 顶点落在任一岸线线段 14px 内”的滨水绿道（绿道沿退线平行后退，视觉上离岸线 5–15px；P5 当前为 5 条）不再单独描线（被选中的那一条仍会画出来，方便编辑）；岸线图例追加“已隐藏 N 条与岸线共线的滨水绿道”。阈值按几何算，不写死绿道 id，数据改线后自动跟随。
    - 计数口径：要素总数不变（共线绿道是“并入岸线”，不是删除），但未打开岸线时状态栏不再显示“岸线 N 段”；`?shore=SH_...` 旧链接和搜索/图例选中岸线会自动把该层带出来。
    - smoke 断言：交通页默认 0 段岸线 → 点「堤岸」后 >5 段且共线绿道消失、图例出现 → 再点收起；综合模式勾选只叠加不压暗。
12. **岸线图例与关联语义（v3.2.1）**：点击堤岸后，HUD 曾把当前阶段的 78 段岸线平铺成 78 个按钮（实测 380×468px、占地图面积 34%，内部滚动 934px），现在改为：
    - **4 类做法行**（都市硬质堤岸 / 港口作业护岸 / 短段步行堤岸与亲水缓坡 / 自然与生态岸线），行上 `title` 直接给出 `shoreClasses[].cs2Build`；悬停“短段步行堤岸与亲水缓坡（分段堤岸）”能看到“只在码头口等必要收边铺短段窄堤岸，其余接回自然缓坡”，这就是“分段堤岸”的含义。
    - **一行「岸段定位」下拉**（按 S1–S9 `optgroup` 分组，78 项），选中即选中并聚焦该段；不再平铺 chip。实测 380×251px、占地图 19%、无滚动。smoke 断言：不存在 `.shore-chip`、图例高度 < 地图一半、下拉 >20 项且按区成组、选中后右栏出现岸段详情。
    - **关联文案修正**：道路检查器里的 `关联真实岸线` 改为 `陆侧关联岸段`，并显示该路自己的沿岸做法（`shoreType` → “本路按退线处理，沿岸保留自然岸坡（零堤岸）”等）+ 一句“关联只表示陆侧退线接驳，不要求道路贴着堤岸修建”；岸线检查器的 `关联滨水道路` 改为 `陆侧关联道路（退线接驳）`，并加同样说明。
    - **两套分类不要混**：`shoreClasses` 是 79 段岸线本体的做法（4 类，图例用 `name`，`short` 只作图纸简称）；道路上的 `shoreType` 是 27 条滨水道路各自的沿岸处理（quay / natural / mixed）。前端两边都显示，但字段、文案、图例不能互相替代。
13. **交通模式清场 + 地铁站符号（v3.3）**：按使用反馈“交通界面要干净、地铁站要能认出来”重做两处：
    - **不再出现用地名称**：`zoning-layer.ts → drawBlocks()` 的标签生成统一加 `ctx.mode() !== "traffic"`（`canLabel`），街区名带 `zoning-block-label`、片区名仍是 `zoning-district-label`。交通模式无论缩放到 district / facility / detail 哪一档都不再出现这两类文本；用地模式放大仍照常显示街区名（smoke 两个方向都有断言）。
    - **地铁站是线路色圆环**：以前地铁站和公交站都是 `r=2.3` 的白心小圆点，分不出来。现在 `metro-symbol.ts → drawMetroRoundel()` 画“白底圆盘 + 线路色描边”，换乘站按线路数平分圆环（1/3/4 号线一眼可读），选中时外圈变黄。挂着 `FAC_*` 设施的车站直接在 `sites.ts` 的设施标记位置画圆环（并给 tooltip / 设施卡补“地铁 N 号线 · 换乘站”）；没有设施的站由新增的 `metro-stations.ts` 补画，站名在放大后放在圆环**下方**（线路牌 `1号线` 固定在线路中点上方，放上面会被 `occupied` 挤掉）。站点数量从数据推算，不写死。
    - **三个模式常显，公交细点按需**：地铁站不受 `chk-stops` 影响；该开关是“显示公交 / 电车细站”，只补 `transit_bus / tram / brt` 的小圆点（`traffic-layer.ts` 的 `all-stops-layer` 跳过 `transit_metro`）。用地模式只显示地铁圆环，不画轨道线、不画公交点，符合“探索模式只放重要 POI”的取向。
      （v3.4.2 修订：圆环在用地模式仍是 POI 常显，在交通 / 综合则跟 `groups.rail` 与「场站 / 设施标记」走，见 #15 / #16。）
    - **用地模式不再画交通标注（v3.3.2）**：交通图层在用地模式是压暗的上下文（`contextOnly`），此前仍会把 80 多条路名和 14 个“预留”角标以全不透明度叠在色块上，和“片区 / 街区 / 设施”抢读者。现在 `draw()` 用 `trafficLabels = opts.showLabels && !contextOnly` 统一闸门，路名、立交名、点要素标签、预留角标都不在 contextOnly 下生成；色块、色卡、片区名、街区名、设施名、地铁圆环不变。smoke 断言：用地 P5 下 `text.feat-label` 不含 `zoning-block-label` 的为 0、`.reserve-badge` 为 0，同时仍有用地类标注。
    - smoke 断言：交通页地铁站圆环数 = 全部地铁站（从内容推算）、放大后 0 个用地标签、公交细点默认 0；用地页同样有全部圆环、放大后仍有街区名；河口新都是唯一的 M1/M4 换乘站。
14. **河口新都同点换乘（v3.3.1，数据）**：1 号线与 4 号线的“河口新都”原先相距约 60px。提案 `merge-hjkxd-interchange` 把两站的 `stations[].at` 都改到 `[1137,665]`，并把 4 号线该处的线路顶点从 `(1116,665)` 移到 `(1137,665)`（1 号线本来就经过该点），两条线在同一个点设站；前端按坐标去重后得到一个 M1+M4 的双弧圆环。`validate.py` 的“站必须落在线路上（≤1.5px）”通过，线路其余几何不变。
15. **站点跟着线路走（v3.4.1）**：反馈是「交通页面把路网全关掉，地图上还剩几十个站点」——线一条不画，站独自留在底图上；而且 `交通` 模式当时根本没有收起站点的开关（`#chk-layer-sites` 只在综合的 `细调图层` 里，还没绑事件，点下去没反应）。现在的规则：
    - **一份真值**：`layers.ts → subtypeOn(subType, groups, visSub)` 回答“这条细类此刻画不画”（图层组勾选 + 细类开关），`traffic-layer.ts` 的 `visibleFeatsFor()` 与站点层共用它，不再各写一套过滤。
    - **站点必须有线路撑着**：`siteNetworkSources()` 取一个站点的交通理由（并进来的点要素 `trafficPoints[].subType` + 停靠它的线路 `stationRefs[].subType`，后者由 `cityIndex.ts` 补上 `subType`），`siteHasVisibleNetwork()` 任一理由在画才落点。以前只看 `trafficPoints[0]`，一个点多角色时会漏判。按当前数据交通模式默认少一个点（东溟货运查验与待车区：8 个 `fac_freight` 里唯一没有任何线路停靠的场站），这是期望行为——用地 / 综合仍照常显示它。
    - **地铁圆环闸**：`metroSymbolOn()` — 用地模式把地铁站当 POI 常显（预设关掉轨道线也不影响），交通 / 综合里圆环跟着 `groups.rail` + `visSub.transit_metro` + 场站勾选走；`sites.ts` 的弧线与 `metro-stations.ts` 的独立站同一判断。站点的地铁身份仍写在 tooltip / 设施卡里，不因为收起图层就改写事实。
    - **交通模式补上开关**：`交通编辑` 的路线大类下方新增「场站 / 设施标记」（`data-layer="sites"`），并把「场站」「公交细站」两行提到 `细类开关` 之前，免得落在左栏折线以下。
    - **综合勾选修好**：`#chk-layer-sites` 现在带 `data-layer="sites"` 并真正生效，一次点击同时写 `state.groups.sites` 与 `state.siteMode`（`state.siteModeKeep` 记住收起前的读法）。
    - smoke 断言：交通模式五个大类全关 → `fac-pin` / `metro-station` / `metro-ring` / 线网全为 0，恢复后站点回来；交通模式「场站」开关 → 站点 0 但线网仍在；综合「设施 / 场站」勾选同样生效。

16. **一轮可读性 / 密度修订（v3.4.2）**：接着 #15 把同类残留堵完，并把“看图说话”的两处硬伤改掉。
    - **真值收成一个函数**：`layers.ts → drawnNow(item, {groups, visSub, mode, phase, phaseOnly})` = 图层组勾选 + 细类开关 + 模式排除（综合不画常规公交 / 微循环，`INTEGRATED_HIDDEN`）+ 阶段读法（累积 / 仅新增）。线网、站点、地铁圆环、选中装饰四条路径全部走它，不再各写一遍。修掉三类残留：「累积 · 仅新增」下 P5 线从 429 收到 62 条而站点仍是 62 个（现在 17 个）、综合「枢纽场站」预设里 8 个只靠公交线撑着的公交站、以及无线路场站从 63→62 的判定只看 `trafficPoints[0]`。
    - **位图缓存键补 `showStops`**：`main.ts → trafficCacheKey()` 之前不含公交细点开关，细点是烘进线网位图的，于是“关了还看得见 / 开了看不见”。规则：**凡烘进位图的状态必须进键**（见 [CITY_CANVAS_RENDER_GUIDE.md](CITY_CANVAS_RENDER_GUIDE.md) §4.2）。
    - **站点每帧重建登记表**：`sites.ts → draw()` 开头 `shapes.clear()`（与 `drawnFeatureIds` / `drawnBlockIds` 同一约定），“选中已隐藏 + 重新打开并选中”对站点才真的有出口；`revealSelection()` 同时恢复图层组、细类与场站勾选，无线路撑着的场站退回“全部设施”。
    - **选中装饰以“这一帧画了没”为准**：线没画就不再追加它的停靠白点 / 站名 / 选中环 / 名牌（`traffic-layer.ts → decorateSelection`），站点环与街区 underlay / 名牌同理（`sites.ts`、`zoning-layer.ts`）。
    - **注记屏幕恒定**：`main.ts → applyLabelScale()` 在 `#svg-main` 上写 `--lu = 1 / zoom` 与 `data-zoom`，路名 / 站名 / 片区名 / 分屏标注按 `calc(BASEpx * var(--lu))` 取号，光晕改成 em；`labelMetrics()` 的碰撞盒与 `labels.ts` 的呼吸量同步按 1/zoom 放大（否则屏幕恒定字会挤在一起）。1440 全景下路名从 **6.9px → 13px**，标签数从 67 → 40 左右（读得清的才留下）。导出侧在 `export.ts → bakeStyle()` 把烘焙字号乘回 `data-zoom`，所以视图 PNG / A3 图纸拿到的仍是基准字号，版面不变。
    - **低倍收起牌面**：路线牌 / 地铁牌 / 预留角标加 `.zoom-gated`，`zoom < 0.95` 时隐藏（此时它们只有 4–9px，读不出 S1 / G3 之类编号）；“不拆路预留”开启时角标例外。导出走 `bakeStyle()` 的 gated 分支——不烘焙 `display`，图纸照旧带牌面。
    - **密度与可达性**：栅格行高 64/96/50/32 → 56/76/44/26，左右栏 300/356 → 280/328（1440 下地图 784×658 → **832×698**，可视面积 +13%）；未指定字号的 `<small>` 给 11.5px 下限；滑块 3px → 16px；折叠行 / 小按钮 ≥22px；全局 `:focus-visible` 焦点环；同址列表名称放两行不再截断；≤1180 图层勾选单列、地铁线路牌自动换行（`auto-fit`）。
    - **细点让位也走同一真值**：`sites.ts → stopBlockedBySite()` 取代只比坐标的 `siteAt()`（canvas 模式下 DOM 里数不到细点，故加 `__cityStopDots()` 观测钩子）——旧写法在关掉「场站 / 设施标记」后，线网会在这些坐标留下规则的缺点空洞；细点数与站点入参由 `main.ts → siteOptsFor(phase)` 单点提供，避免两处各算各的。
    - **reveal 清预设高亮**：`revealSelection()` 抬起 `siteMode` 时一并 `state.filterId = null`，否则出现「chip 还亮着交通骨架、画面已是全部设施」。
    - **搜索框焦点环**：`.search-card input[type=\"search\"]` 的 `outline: none` 特异度高于全局 `input:focus-visible`，键盘 Tab 过去没有环，已就地补 `:focus-visible` 规则。
    - 测试：`tools/ui_logic_test.cjs` 新增 5 条 `layers:` 纯函数用例（含用真实索引核对“交通模式无孤立场站”，当前唯一无线路场站是 `FAC_S9_GATE`）；smoke 新增 5 条（芯片全关 / 图层组全关 / 场站开关 / 综合勾选 / 注记恒定与牌面阈值），并把两条标签压盖断言改成只看可见节点（`checkVisibility({checkVisibilityCSS: true})`）。

### 0.3 已知取舍

- 交通模式只显示交通类设施（枢纽/场站/货站），学校医院等不在交通视图里出现；要看全部设施请切“用地”或“综合”。
- 合并站点用 `FAC_*` 的坐标和分类色；交通侧坐标（例如停保场点位与设施点位相差约 78px）不再单独落点，而是在检查器里作为“交通侧角色”列出。
- `zoning` 模式下道路是压暗背景且不可点击；要选路请切“交通/综合”。
- **岸线与道路的关联是“陆侧退线接驳”，不是几何贴合**：13 条道路声明 `linkedShoreId`，34 段岸线声明 `linkedRoadId`，其中约 11 对双向声明；前端两个方向都能解析，所以点一条没有反向声明的道路也能找到它服务的岸段。数据里道路通常沿退线后退几十米（东湾大道退礁石岸 50–70m），关联只用于互跳与地图高亮，不表示沿路修堤岸；该路沿岸怎么处理看 `shoreType` / `shoreNote`。
- 岸线本体（`shoreClasses`，79 段，4 类）与道路沿岸做法（`shoreType`，27 条路）是两套分类，含义不同，不要在图例/检查器里混用。

---

## 评估稿 TL;DR（原文保留）

- **推荐**：新建 `city.html` / `src/pages/city/`，一个地图、一套相机/阶段/搜索/草稿，三种工作模式：`交通`、`用地`、`综合`。
- **保留**：`traffic.json`、`zoning.json`、`/api/state`、`plan.py`、`build.py`、`validate.py` 的数据边界不变。
- **不推荐**：把两份 JSON 合成一份；会破坏 proposal/rollback、分区校验、生成物和现有规划工作流。
- **页面合并的真正成本**不在数据，在：图层合成、标签避让、选中优先级、重复交通设施归并、双数据集草稿/提案。
- **旧链接**（`traffic.html?...`、`zoning.html?...`）用服务端 302 保留，避免已生成的 `renders/*` 和文档链接失效。
- **建议分阶段**：先同页双模式（低风险）→ 再叠加对方图层（上下文）→ 最后统一选中/检查器/去重。

---

## 1. 现状判断

### 1.1 两页已经在共享什么

| 能力 | 现状 | 合并后可复用 |
| :--- | :--- | :--- |
| 地图底图 / 相机 | 都使用 `Camera`、`#viewport`、`#stage`、`#svg-main` | 直接复用 |
| 阶段轴 | 都读 `data.phases`，写入共享阶段 | 直接复用 |
| 布局 | 都调用 `initLayout()`，支持左右栏折叠/地图独占 | 直接复用 |
| 搜索 | 各自一套输入框和结果列表 | 需要统一索引 |
| 详情卡 | 各自一套表单/卡片 | 需要统一选中模型 |
| 标签 | 都用 `appendPriorityLabels` / `appendSelectionTag` | 可合并候选集 |
| 草稿 | `cs2_draft_v2:traffic` / `cs2_draft_v2:zoning` | 两个草稿并存，分别保存 |
| 提案 | `buildProposal("traffic"|"zoning", ...)` | 可先分别导出，后做综合提案 |
| API | 同一个 `/api/state?include=...` | 合并页一次取 `strategy,traffic,zoning` |
| 路网背景 | **区域页已经加载 `traffic` 并画道路** | 说明合并在数据上无障碍 |

关键事实：`src/pages/zoning/main.ts` 第 26 行已经 `loadWorkbenchState(["strategy", "traffic", "zoning"])`，区域页本来就把路网当作只读背景。合并不是“接一套新后端”，而是把已有的两套渲染放进同一张 SVG。

### 1.2 为什么会有“机务段/总站重复”

这不是同一份数据被复制，而是**两个数据集各自描述了同一个城市对象的不同侧面**：

- `zoning.facilities` 把公交场站、枢纽、货站当作“用地上的公共设施点”；
- `traffic.features` 把同一处当作“公交/轨道网络里的节点或车辆段”；
- 两边的坐标和名称经常相同，但 ID 体系不同。

当前能对上的显式引用很少：

- `traffic.features[].facilityRef`：只有 2 条（`TN_DEP_S2W`、`TN_TRAM_DEP_W` 都指向 `FAC_S2_WEST_DEPOT`）。
- `stations[]` / `stops[]` 里的 `ref` / `refs`：约 39 个站有有效设施引用。
- **至少 7 个交通点要素**与区域设施同坐标/近同名，但没有 `facilityRef`：

| traffic 点 | 对应 zoning 设施 |
| :--- | :--- |
| `TN_PORT_NW` 宣彤港·西津轻货港区 | `FAC_S2_NW_PORT` |
| `TN_PORT_SW` 宣彤港·南洋集装箱港区 | `FAC_S4_PORT` |
| `TN_EAST_HUB` 宣彤东站综合枢纽 | `FAC_S6_HUB` |
| `TN_FLY_NE` 东溟重载编组站 & 立体飞线 | `FAC_S9_FREIGHT` |
| `TN_AIR_HUB` 宣彤机场站空铁枢纽 | `FAC_S8_RAIL` |
| `TN_FLY_W` 西津客货铁立体飞线 | `FAC_S2_WEST_FREIGHT` |
| `TN_PR_W` 宣中西缘公交/电车车库 & P+R | `FAC_S2_WEST_PR` |

另外，轨道/公交线路的 `stations[]`/`stops[]` 与设施点在坐标上大量重合（当前约 126 个站/停靠点落在设施点 8px 内）。**这些是线路上的“停靠锚点”，不全是重复设施**；合并页要区分“设施实体”和“线路站点”，不能简单删掉一半。

### 1.3 为什么不能只做“双页切换”或 iframe

- 双页切换不解决“路网和用地一起看”的核心诉求；
- iframe 会带来两套相机、两套选中、两套草稿和两套 API，无法做跨图层联动；
- 用户要的是“同一张图上边看路网边看用地”，必须是同一个 SVG / 同一个相机 / 同一个选中状态。

---

## 2. 可行性判断

| 方案 | 可行性 | 代价 | 结论 |
| :--- | :--- | :--- | :--- |
| A. 单页 + 三模式 + 同一地图 | 高 | 中高（渲染/选中/去重） | **推荐** |
| B. 只加导航互跳 / 双页切换 | 高 | 低 | 不解决核心问题 |
| C. 合并 `content/traffic.json` + `zoning.json` | 低 | 很高 | **不做** |
| D. 新建合并 API `/api/city` | 高但无必要 | 低 | 不需要；现有 `include` 足够 |

### 2.1 推荐方案：合并工作台，不合并数据源

```text
city.html
  ├─ 模式：交通 / 用地 / 综合
  ├─ 数据：/api/state?include=manifest,strategy,traffic,zoning
  ├─ 渲染：一个 SVG，分图层组
  ├─ 选中：feature | shore | block | facility
  └─ 草稿：traffic 草稿 + zoning 草稿分别保存
```

这样：

- `plan.py propose/apply/rollback` 仍然按 dataset 工作；
- `validate.py` 的分区/公交/岸线校验不受影响；
- `manifest`、`data/*.js`、`renders/*` 不需要合并；
- 未来仍可独立演进交通或用地模型；
- 页面上看到的是“一个城市”，而不是“两份数据拼接”。

### 2.2 可选：补齐跨数据集引用

如果希望“总站”类对象有 canonical 关联，可以单独走内容提案，**不要手工改 JSON**：

- 给上表 7 个交通点补 `facilityRef`；
- 给主要铁路/地铁换乘站的 `stations[]` 补 `ref`（已有 39 个，可逐步补）；
- 公交 `stops[]` 已有 `refs` 机制，按需补，不必一次补完。

这是 `traffic` 数据集的普通 `update` 提案，不需要改 schema。  
即使不补，前端也可以用“`ref` 优先 → 坐标 ≤6px 且名称相似”的运行时索引去重；补引用只是让语义更稳。

---

## 3. 目标信息架构

### 3.1 路由与导航

推荐新增：

```text
city.html?mode=traffic&phase=5&sel=TR_M1
city.html?mode=zoning&phase=5&kind=fac&sel=FAC_S6_HUB
city.html?mode=integrated&phase=5&view=all
```

顶部导航从三页变为两页：

```text
01 发展阶段       02 城市建设
```

`城市建设` 内用 segmented control 切 `交通 / 用地 / 综合`，不要再用三个顶级导航项。

旧链接保留：

- `traffic.html?phase=5&sel=TR_M1&shore=SH_...` → `city.html?mode=traffic&phase=5&sel=TR_M1&shore=SH_...`
- `zoning.html?phase=5&kind=fac&sel=FAC_...` → `city.html?mode=zoning&phase=5&kind=fac&sel=FAC_...`

这样 `renders/*`、`docs/XUANTONG_MASTERPLAN.md`、旧书签都不会断。

### 3.2 三种模式（建议的默认可见性）

| 图层 | 交通 | 用地 | 综合 |
| :--- | :--- | :--- | :--- |
| 用地色块 | 关（或 12% 仅作底） | 63% 主图层 | 38% 上下文 |
| 道路 | 全量 | 高速/快速/主干，0.6 背景 | 高速/快速/主干 + 立交 |
| 铁路 | 全量 | 开（背景） | 开 |
| 地铁 1–4 | 全量，按线着色 | 开（背景） | 开 |
| 电车/BRT/公交/微循环 | 全量 | 关，或只留 BRT/电车 | BRT/电车开；公交/微循环关 |
| 水运/航空 | 开 | 关 | 开 |
| 公共设施 | 仅交通类（枢纽/场站/货站） | 全量 | 枢纽/场站/货站 + 重点公共服务 |
| 岸线 | 按需（默认关，见 §0.2-11） | 按需（默认关） | 按需（默认关） |
| 标签 | 路名/轨道/枢纽 | 片区/设施 | 片区/枢纽/主干 |

具体透明度是起点，不是硬编码；以 1440px 实际截图调。

### 3.3 左栏

不要把所有开关平铺。建议顺序：

1. **地图视图**：6 个常用全景 + `更多视图`（9 个分区/工程视图折叠）。
2. **任务预设**：`交通骨架` / `用地审查` / `综合核对` 三个一键按钮。
3. **图层**：
   - 交通网络（5 个大类 chip，细类抽屉保留）；
   - 用地与设施（用地类型、设施分类，默认折叠）；
   - 叠加参考（策略边界、岸线、标签、站点、透明度）。
4. **快速定位**：统一搜索 `路名 / ID / 街区 / 设施 / 岸线`，结果按类型分组，设施只出现一次。
5. **图例 / 读法**：当前模式相关的道路分级、地铁 1–4 色卡、用地色卡、立交型式。

交通页现有的“5 大类 chip + 19 细类抽屉”继续保留；它已经解决了“默认展开太长”的问题。区域页的 14 类用地 + 9 类设施不要全部展开，放进两个可折叠分组。

### 3.4 右栏

统一选中模型：

```ts
type CitySelection =
  | { kind: "feature"; id: string }
  | { kind: "shore"; id: string }
  | { kind: "block"; id: string }
  | { kind: "facility"; id: string; trafficIds?: string[] };
```

检查器按 kind 显示：

- `feature`：现有交通详情（名称/分级/阶段/线型/说明、线路卡、站点列表、关联岸线、整条走廊）。
- `shore`：现有岸线详情（岸线类型/长度/退线/关联道路）。
- `block`：用地类型/阶段/面积/所属片区/retirePhase/说明。
- `facility`：设施分类/阶段/落位街区/接入道路/关联线路；如果该设施合并了交通点，显示“交通侧”摘要。

跨页链接全部变成同页 `selectAndFocus()`：

- 设施“接入参考” → 选中并聚焦对应 traffic feature；
- 交通点“关联设施” → 选中并聚焦 facility；
- 岸线 ↔ 滨水道路；
- 街区 → 设施 / 设施 → 街区。

不要再生成 `traffic.html?...` 的跨页链接。

### 3.5 图层顺序（从底到顶）

```text
1 底图
2 策略边界 / ECO 参考
3 用地色块
4 岸线
5 道路（casing + 面线）
6 铁路
7 地铁（按线路色）
8 电车 / BRT / 公交 / 微循环
9 水运 / 航空
10 交通设施 + 公共设施（去重后）
11 标签 / 路牌 / 地铁线路牌
12 选中覆盖层
```

道路必须在色块上面；设施必须在路线上面；标签最后统一避让。

---

## 4. 技术设计

### 4.1 建议文件结构（实施后为准）

```text
city.html
src/pages/city/
  main.ts              # bootstrap、状态、URL、模式、工具栏、渲染编排、导出
  context.ts           # CityHost / CitySelection / CityMode 接口
  traffic-layer.ts     # 图层渲染/选中/检查器/侧栏/立交图谱（来自旧 traffic/main.ts）
  zoning-layer.ts      # 色块/分屏/用地结构/侧栏/检查器（来自旧 zoning/main.ts）
  sites.ts             # 去重后的设施点位 + 设施检查器卡片
  layers.ts            # 图层定义、模式预设、可见性矩阵
  style.css            # 合并后的页面样式（.layer-traffic / .layer-zoning 前缀）
src/shared/
  cityIndex.ts         # 跨数据集索引 / 重复设施归并
```

不建议把两个 `main.ts` 直接拼成一个 2600 行文件；也不建议为了“架构完整”引入 React/Vue 或状态库。**用普通 TS + 函数边界**，先把行为跑通。

### 4.2 统一状态

```ts
interface CityState {
  mode: "traffic" | "zoning" | "integrated";
  phase: number;
  view: string;
  tool: "select" | "edit" | "draw_line" | "draw_point" | "edit_block" | "add_fac";
  selection: CitySelection | null;
  layers: {
    zones: boolean;
    facilities: boolean;
    road: boolean;
    rail: boolean;
    transit: boolean;
    air: boolean;
    water: boolean;
    shore: boolean;
    strategy: boolean;
  };
  showLabels: boolean;
  showStops: boolean;
  readMode: "skeleton" | "full";       // 交通侧
  labelMode: "district" | "facility" | "detail"; // 用地侧
  blockOpacity: number;
  lineOpacity: number;
  undo: Array<{ dataset: "traffic" | "zoning"; snapshot: string }>;
}
```

两个数据集各自保留：

- `trafficDraft` / `zoningDraft`
- `trafficBase` / `zoningBase`（用于提案 diff）
- `trafficStale` / `zoningStale`

### 4.3 渲染编排

`main.ts` 只做编排，不直接画具体要素：

```ts
function render() {
  const frag = document.createDocumentFragment();
  const labels: LabelCandidate[] = [];

  if (state.mode !== "zoning") {
    // 交通图层：道路、岸线、铁路、轨道、水运、航空
    renderTrafficLayer(frag, ctx, labels);
  } else {
    // 用地模式也画道路，但压暗、pointer-events:none
    renderTrafficLayer(frag, ctx, labels, { contextOnly: true });
  }

  if (state.mode !== "traffic") {
    // 用地图层只画色块/片区，不画设施
    renderZoningLayer(frag, ctx, labels);
  }

  renderFacilitySites(frag, ctx, labels); // 去重后的设施，统一入口
  appendPriorityLabels(frag, labels, ...); // 只调用一次
  renderSelectionOverlay(frag, ctx);
  svg.replaceChildren(frag);
  applySelectionVisuals();
}
```

关键改动：

- 两个图层模块**不再各自 `svg.replaceChildren`**，只往传入的 `frag` 追加节点。
- 两个图层模块**不再各自调用 `appendPriorityLabels`**，只返回 `LabelCandidate[]`；否则两套避让会重叠。
- 各自的选择覆盖层改成 `.traffic-selection-extra` / `.zoning-selection-extra`，主层统一管理 `.selection-extra`。
- 区域页现有的硬编码道路层删除，统一由交通图层画；这会顺便消除两页道路颜色/宽度不一致。
- 区域页现有的设施绘制从 `zoning-layer` 移出，统一由 `renderFacilitySites` 画；`zoning-layer` 只画色块/片区。交通层的 depot/hub 点也同样由 `renderFacilitySites` 吸收，避免双重标记。
- 若保留 P1/P2 分屏，`renderFacilitySites` 必须读取 `compareSplit` 并做同样的左右裁剪，不能只在色块层裁剪。
- 区域页的 `state.compare`（P1/P2 分屏）保留在“用地”模式，分屏裁剪只作用于色块组。

### 4.4 标签优先级

建议统一排序：

1. 选中对象（force）
2. 地铁线路牌 / 高速路牌
3. 交通枢纽、场站、货站
4. 主干路/铁路/地铁
5. 公共设施（按 labelMode）
6. 片区名/街区名

标签最多只在当前模式显示相关类别；`showLabels` 关闭时全部不画，包括地铁线路牌。

### 4.5 重复设施归并

建议新增 `src/shared/cityIndex.ts`：

```ts
interface SiteRef {
  siteId: string;                 // 稳定显示 id，优先 FAC id
  name: string;
  coords: [number, number];
  facility?: ZoningFacility;      // zoning 侧
  trafficPoints: TrafficFeature[];// traffic 侧（可多条，如公交场站+电车车库）
  stationRefs: Array<{ routeId: string; station: any }>;
}
```

归并优先级：

1. `trafficPoint.facilityRef` 命中 `zoningFacility.id`；
2. `station.ref` / `stop.refs` 命中设施；
3. 坐标距离 ≤ 6px 且规范化名称相同/包含；
4. 其余各自保留。

渲染规则：

- 一个 site 只画一个可点击标记；
- 有 `facility` 用设施分类色；没有则用交通点色；
- `trafficPoints` 有多个（例如停保场 + 电车库）时，卡片里列“交通侧角色”，不要画两个点；
- 线路的 `stations[]` 只在“显示站点”或选中线路时画小圆环；有设施标记时，圆环围绕设施标记，不再叠一个白点；
- 公交 `stops[]` 默认不画，避免 800+ 点淹没地图。

建议验收：

- P5 下 `site` 标记之间不存在 4px 内两个可点击点；
- 搜索“宣彤东站”只返回一个设施结果，检查器里能展开 1/3/4 号线与宣铁 S1/S3；
- 搜索“宣中西公交电车停保场”显示一个站点，交通侧同时列出 `TN_DEP_S2W` 和 `TN_TRAM_DEP_W`。

### 4.6 草稿、提案、导入

当前 `storage` / `proposal` 都是按单数据集设计的，合并页要明确：

- **草稿**：`saveDraft("traffic", ...)` 和 `saveDraft("zoning", ...)` 分别调用；状态栏显示两个状态 chip（交通 / 用地），不要合成一个模糊的“已保存”。
- **旧草稿**：分别判断 stale；导出旧草稿菜单给两个入口。
- **提案（第一阶段）**：
  - “导出交通提案” → `buildProposal("traffic", trafficBase, trafficData, ...)`
  - “导出区域提案” → `buildProposal("zoning", zoningBase, zoningData, ...)`
  - 两个都改了就导出两个文件，分别 `plan.py propose/apply`。
- **综合提案（可选第二阶段）**：`plan.py` 的 `apply_operations` 已经支持 operations 混合 dataset；可以扩展 `src/shared/proposal.ts` 增加 `"city"` 页类型，把两个 diff 合并成一个 `operations[]`。但先不要做，避免一次改太多。
- **导入**：两个按钮/两个文件输入，分别用 `validateTrafficImport`、`validateZoningImport`；不要做“猜数据集”的自动导入。
- **撤销**：统一栈，条目记录 `{dataset, snapshot}`；按钮文案显示“撤销（交通）”/“撤销（用地）”。

### 4.7 旧链接重定向

`tools/serve.mjs` 在 `safePath()` 之前加：

```js
const LEGACY_PAGES = new Map([
  ["/traffic.html", "/city.html?mode=traffic"],
  ["/zoning.html", "/city.html?mode=zoning"],
]);

const legacy = LEGACY_PAGES.get(pathname);
if (legacy) {
  const query = url.searchParams.toString();
  res.writeHead(302, { Location: legacy + (query ? `&${query}` : "") });
  res.end();
  return;
}
```

Vite dev (`vite.config.ts` 的 `planApiDev` 或单独插件）加同样的中间件；否则 `npm run dev` 下旧链接仍 404。

如果不想依赖服务端，也可以保留两个只做 `location.replace()` 的轻量 HTML；但推荐服务端 302，避免再维护两个“假页面”。

---

## 5. 分阶段实施

### Phase 0 — 基线与隔离

- 先确认工作区：当前 `content/`、`data/`、`renders/` 有并行改动，**不要把它们和页面合并混在一个 commit**。
- 记录基线：
  - `python tools/plan.py status --json`
  - `npm run verify`
  - `npm run smoke`
  - 1440px 亮/暗两套截图（traffic/zoning）。
- 建立 `city.html` 和 `src/pages/city/` 骨架，不改旧页。

**完成标准**：新页能加载同一个 `/api/state`，显示底图、阶段轴、空工具栏。

### Phase 1 — 同页双模式（低风险）

- 新页先只渲染“当前模式”：
  - `mode=traffic`：调用抽出的交通图层；
  - `mode=zoning`：调用抽出的用地图层；
  - 模式切换不保留另一个图层，只共享 phase/camera/URL。
- 把旧页 URL 参数映射到新模式。
- 保留旧页作为 fallback，直到新页功能对齐。

**完成标准**：`city.html?mode=traffic` 与 `traffic.html` 功能等价；`city.html?mode=zoning` 与 `zoning.html` 功能等价；截图对比无明显回归。

### Phase 2 — 上下文叠加

- 交通模式：色块以 10–15% 作底（可关）；只在 `综合` 模式提高。
- 用地模式：道路由交通图层画，压暗、不可点击；保留“分期路网”开关。
- 删除区域页自带的硬编码道路层。
- 统一 `count-readout`：交通条数 / 用地块数 / 设施数。

**完成标准**：同一视口能看到“色块 + 道路 + 轨道”，不会出现两套道路或颜色漂移。

### Phase 3 — 全图层与统一标签

- 交通/用地两个渲染函数都改成往 `frag` 追加，不再各自 `replaceChildren`。
- 标签候选合并，只调用一次 `appendPriorityLabels`。
- 图层顺序固定；设施置顶。
- 选中覆盖层统一；点击空白/Esc 清除选中沿用区域页的修复。
- 地铁 1–4 色卡、道路分级、用地色卡、立交图例统一到一个“图例”卡。

**完成标准**：综合模式下无标签互相压盖、无点击穿透；1440px 首屏可读。

### Phase 4 — 统一搜索与检查器

- 一个搜索框，索引 traffic features/shorelines + zoning blocks/facilities + merged sites。
- 结果按 `交通 / 岸线 / 街区 / 设施` 分组，设施结果去重。
- 统一 `CitySelection`，右栏按 kind 渲染。
- 设施“接入参考”改成同页选中，不再跳 `traffic.html`。
- 站点列表、走廊、岸线互链全部保留。

**完成标准**：从设施卡能一键定位到接入道路，再返回设施；旧跨页链接不再生成。

### Phase 5 — 去重与内容引用（可选）

- 先做运行时 `cityIndex`，不碰内容。
- 如果确认需要 canonical 关联，再走 `plan.py` 提案给 7 个交通点补 `facilityRef`。
- 不要为了去重批量删除 `traffic` 点或 `zoning` 设施；它们是两侧语义的一部分。
- 校验去重结果，补 smoke 断言。

**完成标准**：P5 下同一枢纽只出现一个可点击标记；检查器同时展示两侧属性。

### Phase 6 — 收口与文档

- 切换导航到两页；旧页删除或只保留 302。
- 更新构建入口、检查脚本、smoke/perf、README/AGENTS/docs。
- 重新生成 `renders/*` 中带“对应交互网页”的 sidecar（如页面链接变化）。
- 全量验收后提交；提交前 `git diff -- content/` 必须只包含有意的引用提案。

---

## 6. Pipeline / 文档 / 测试改动清单

### 6.1 必须改

| 文件 | 改动 |
| :--- | :--- |
| `vite.config.ts` | `input` 增加 `city: resolve(..., "city.html")`；如删除旧页则移除 `traffic`/`zoning` 入口；dev 加旧链接重定向 |
| `city.html` | 新页面入口；保留 `#viewport` `#stage` `#svg-main` `#phase-group` `#bm-group` `#tooltip` 等共享 ID |
| `index.html` | 顶部导航改为两页 |
| `tools/serve.mjs` | 302 旧链接；API 不变 |
| `tools/check_html_js.cjs` | 页面清单改为 `index.html` + `city.html`；旧页若删除则移除 |
| `tools/validate.py` | `check_copy` 文件清单更新为 `city.html`；旧页删除则移除 |
| `tools/smoke.mjs` | 页面清单、旧链接重定向、跨页选中、地图颜色断言全部改到 `city.html` |
| `tools/perf_bench.mjs` | 路由从 traffic/zoning 改为 city 的三种模式 |
| `src/pages/traffic/`、`src/pages/zoning/` | 抽成 `src/pages/city/*-layer.ts`；不要保留两套入口逻辑 |
| `src/pages/index/main.ts` | 首页入口卡片/导航如指向旧页则更新 |
| `src/shared/proposal.ts` | 第一阶段不改；如做综合提案再扩展 |
| `src/shared/data.ts` | 不改（合并页仍用 `include=...`） |

### 6.2 文档与文案

| 文件 | 改动 |
| :--- | :--- |
| `AGENTS.md` | §2 “三页工作台” → “两页：发展阶段 + 城市建设（交通/用地/综合三模式）”；§7 DoD “三页渲染” → “两页渲染 + 旧链接重定向”；文档地图补合并说明 |
| `README.md` | 目录结构、`npm run smoke` 说明、跨页核对、导出表“三个页面” → 两个页面 |
| `docs/AGENT_WORKBENCH.md` | §9 “三页渲染”更新；必要时补“合并页仍然按 dataset 提案”的说明 |
| `docs/XUANTONG_MASTERPLAN.md` | `traffic.html` / `zoning.html` 链接改为 `city.html?mode=...`（或依赖 302，但文档应给新地址） |
| `scripts/render_maps.py` | 三处“对应交互网页”字符串改为 `city.html?mode=traffic|zoning`；重绘 sidecar |
| `docs/CITY_WORKBENCH_MERGE.md` | 本文件；实施完成后可改成最终设计说明 |

### 6.3 内容 pipeline

- **不改** `tools/plan.py`、`tools/build.py` 的 dataset 定义。
- **不改** `content/` 的 schema。
- 如果补 `facilityRef`/`ref`：必须 `python tools/plan.py propose --file ...` → 看 `diff.md` → `apply`，不能手改 JSON。
- 改完内容后 `python tools/build.py` 会更新 `data/*.js`、`manifest.json`；这是正常生成物，随提案一起提交。

---

## 7. 验收标准

### 7.1 命令

```powershell
npm run verify
npm run smoke
node tools/check_html_js.cjs
npm run build:web
npm run perf
```

### 7.2 浏览器行为

- `city.html?mode=traffic`：当前约 470 条交通要素、阶段切换、5 大类/19 细类、地铁 1–4 分色、岸线互链、立交图册、导出 PNG/PDF 全部可用。
- `city.html?mode=zoning`：677 块 / 145 设施、14 类色卡、9 类设施、缩放标签层级、P1/P2 分屏、搜索、编辑、导出全部可用。
- `city.html?mode=integrated`：色块 + 道路 + 轨道 + 设施同时可见；每个图层组可关；点击不同对象只选中一个；空白/Esc 可回到全景。
- 旧链接：
  - `traffic.html?phase=5&sel=TR_M1` → 302 到 `city.html?mode=traffic&phase=5&sel=TR_M1`；
  - `zoning.html?phase=5&kind=fac&sel=FAC_S6_HUB` → 302 到 `city.html?mode=zoning&...`。
- 重复设施：
  - `FAC_S6_HUB` / `TN_EAST_HUB` 只出一个标记；
  - `FAC_S2_WEST_DEPOT` / `TN_DEP_S2W` / `TN_TRAM_DEP_W` 只出一个标记，卡片能列出两个交通角色。
- 1440px 亮/暗主题：无横向滚动、无标签大面积压盖、对比度 lint 通过。

### 7.3 截图矩阵

至少：

1. traffic 模式 · P5 · 全城 · 暗
2. traffic 模式 · P5 · 主城 · 亮
3. zoning 模式 · P5 · 全城 · 暗
4. zoning 模式 · P2 · P1/P2 分屏 · 亮
5. integrated 模式 · P5 · 主城 · 暗
6. integrated 模式 · P5 · 东峡枢纽特写 · 亮（验证设施去重）

### 7.4 回归底线

- 交通页原有的“返回全景/取消选择/Esc/同对象再点取消”不能丢；
- 区域页原有的“滚轮标签层级 + hysteresis”不能丢；
- 交通页 19 细类、5 大类、地铁按线着色不能退化；
- 区域页 14 类用地 + 9 类设施色卡不能退化；
- 导出图必须继续使用当前 SVG（含合并层），不能只导出其中一个数据集。

---

## 8. 主要风险

| 风险 | 表现 | 对策 |
| :--- | :--- | :--- |
| 渲染量翻倍 | 首屏卡顿、缩放掉帧 | 默认模式只画必要图层；标签合并；选中不重建；`npm run perf` 基线 |
| 标签互相压盖 | 两套 `appendPriorityLabels` 各避各的 | 只保留一个标签入口，候选统一排序 |
| 点击穿透/选错 | 色块盖住道路，设施盖住线路 | 固定图层顺序；设施置顶；色块 `pointer-events` 分区；点击优先级测试 |
| 双草稿状态混乱 | 用户不知道保存了哪份 | 状态栏两个 chip；提案分两个按钮；导入分两个入口 |
| 旧链接失效 | renders/docs 里的链接打不开 | 服务端 302 + smoke 覆盖 |
| 重复设施仍出现 | 同一枢纽两个点 | `cityIndex` + 7 个 `facilityRef` 提案 + smoke 断言 |
| CSS 冲突 | 两份 page css 选择器互相覆盖 | 先列冲突清单；图层样式加 `.layer-traffic` / `.layer-zoning` 前缀；不要直接双 import 了事 |
| 内容并行改动 | 合并 commit 混入其他流 | Phase 0 先隔离工作区；`git diff -- content/` 单独审 |

---

## 9. 明确不做

- 不合并 `content/traffic.json` 与 `content/zoning.json`。
- 不新增“城市总数据”API；现有 `/api/state?include=` 足够。
- 不为了合并引入前端框架、全局状态库或后端服务。
- 不做移动端适配；以 1440px 桌面为主，保留现有 1024/1180 降级即可。
- 不在本次合并里重做规划内容/坐标/命名；只做展示与交互整合。
- 不删除两侧的交通点/设施数据来“去重”；去重只发生在渲染与索引层。

---

## 10. 后续维护的启动提示（可直接粘贴）

```text
先读 docs/CITY_WORKBENCH_MERGE.md、AGENTS.md、README.md、
src/pages/city/{main,traffic-layer,zoning-layer,sites,layers,context}.ts、
src/shared/{data,proposal,labels,layout,cityIndex}.ts。

背景：traffic.html / zoning.html 已合并为 city.html 单页三模式（交通/用地/综合），
content/traffic.json 与 content/zoning.json 仍分离；旧链接由 serve.mjs 与 Vite dev 302。

硬约束：
- 不直接改 content/*.json；如补 facilityRef，走 plan.py propose/apply。
- 不合并 data/*.js / manifest.json；不新增“城市总数据”API。
- 不引入框架；普通 TS + 现有 Camera/labels/layout/export。
- 图层模块只往 main.ts 传入的 DocumentFragment 追加节点，不调用 svg.replaceChildren，
  也不调用 appendPriorityLabels（统一入口在 main.ts）。
- 新图层样式加 .layer-traffic / .layer-zoning 前缀，避免两套 CSS 互相覆盖。
- 去重只发生在 src/shared/cityIndex.ts 与渲染层，不删除交通点/设施数据。
- 每次阶段结束跑 npm run verify + npm run smoke，并截图 1440 亮/暗。
- 当前工作区可能有并行 content/renders 改动，提交前必须拆分。
```

---

## 11. 改版操作清单（给后续 agent）

### 11.1 页面骨架

```text
city.html
├─ 顶栏 .topbar                         品牌 / 01-02 导航 / 主题
├─ 阶段行 .campaign.city-campaign      标题 · #mode-group（综合/交通/用地）· #phase-group · 阶段统计
├─ 命令栏 .commandbar.city-commandbar  #view-select（工程视图）· 编辑工具 · 布局 · 导入/导出/重置
├─ 工作区
│  ├─ 左栏 .rail-left                  按模式切换内容（见 11.2）
│  ├─ 地图 #viewport                   .map-decor · .hud-compass · #stage(img+svg) · .map-veil
│  └─ 右栏 .rail-right                 #insp-empty → #pick-alts → #insp-form / #shore-form / #z-insp-form
└─ 状态栏 .statusbar                   坐标 · 里程 · 计数 · 标注 · 缩放 · 双草稿 chip
```

### 11.2 常见改动落在哪

| 想改什么 | 动哪里 |
| :--- | :--- |
| 左栏卡片顺序 / 显隐 | `city.html` 的 `data-modes="integrated traffic zoning"`；CSS 只做显隐 |
| 检索框位置 | `main.ts` 的 `placeSearchCard(mode)`（同一节点在综合=筛选卡后、交通/用地=对应编辑抽屉顶部） |
| 模式默认图层 | `src/pages/city/layers.ts` → `MODE_PRESETS[].groups / siteMode`（`defaultGroups()` 复制） |
| 综合筛选预设 | 同文件 `SCENE_FILTERS`（groups + siteMode + readMode） |
| 新增图层组 | `LayerGroups` 接口 → `MODE_PRESETS` → `trafficGroupOf()` → `SCENE_FILTERS` → 左栏 `<input data-layer>` |
| 岸线按需 / 共线绿道让位 | 默认值在 `layers.ts` 的 `MODE_PRESETS`（保持 `shore: false`，只有「岸线堤防」预设开）；入口与阅读态在 `main.ts` 的 `#btn-shore` 点击、`setGroup("shore")`、`applyFilter()`（都要同步 `traffic.setShoreHighlight`）；共线判定在 `traffic-layer.ts` 的 `collinearShoreGreenways()`（按几何，别写死绿道 id） |
| 岸线图例 / 岸段定位 | `traffic-layer.ts → renderShoreLegend()`：4 类做法行 + `#shore-jump` 分区下拉。**不要恢复“每段一个 chip”的平铺列表**，smoke 有“无 `.shore-chip`、图例高度 < 地图一半”的断言 |
| 用地模式的交通标注 | `traffic-layer.ts` 的 `trafficLabels = showLabels && !contextOnly`；新增交通类 label 时同样用它，不要在 contextOnly 下 push |
| 交互拾取 / 平移 / 同址要素 | 规则已实现（见下方 §11.5 与 [CITY_INTERACTION_GUIDE.md](CITY_INTERACTION_GUIDE.md)）。拾取算法只在 `src/pages/city/pick.ts`（纯函数）；"谁可以被点到"由各图层在 `draw()` 里用 `registerFeaturePick()` / `pickableSites` / `pickableBlocks` 登记，**不要**在图层里再写一套 `onmousedown` 选中 |
| 交通模式的标签口径 | `zoning-layer.ts → drawBlocks()` 的 `canLabel`：交通模式不生成街区名/片区名；新增用地类标注时同样加这道闸 |
| 地铁站符号 | `metro-symbol.ts → drawMetroRoundel()`（白底圆环、换乘站分弧）；有设施的站在 `sites.ts` 画，没设施的站由 `metro-stations.ts` 补；`chk-stops` 只管公交/电车细点 |
| 站点在什么条件下出现 | `layers.ts` 的 `subtypeOn / siteNetworkSources / siteHasVisibleNetwork / metroSymbolOn`（线网真值）＋ `sites.ts → visibility()`（模式与设施分类）。改“谁该留在图上”只动这几个函数，别在图层里再写一套 `visSub` 判断 |
| 地图注记字号 / 牌面阈值 | 基准字号在 `src/pages/city/style.css` 的 `.feat-label / .stop-label / .zoning-district-label / .compare-label`（写成 `calc(BASEpx * var(--lu))`）；`--lu` 与 `data-zoom` 由 `main.ts → applyLabelScale()` 写；碰撞盒与呼吸量在 `main.ts → labelMetrics()` 与 `shared/labels.ts`；导出折回图纸字号在 `shared/export.ts → bakeStyle()`。**三者必须一起改**，只放大字不改盒子就会出现压盖 |
| 标签页图标 | `assets/favicon.svg`（朱红牌面 + 环线穿站，`@media (prefers-color-scheme)` 分亮暗）＋ `assets/favicon-32.png` 兜底；两页 `<head>` 各引一次，`theme.ts → applyTheme()` 同步 `<meta name=theme-color>` |
| 工程视图 | `plan.py propose` 的 `set`（`meta.ui.views`，两份数据集同改；`validate.py` 会拦截不一致） |
| 分屏对比 | `main.ts` 的 `renderCompare()` + `state.compare`；分屏内容就是当前模式的整场景，图层无需单独适配 |
| 启动加载态 | `#stage{opacity:0}` + `.app.is-ready` + `#map-veil`（`shell.css`）；页面 boot 结尾加 `is-ready` |
| 工作台字号 | `src/styles/shell.css`（UI chrome）与 `src/pages/city/style.css`（页面组件），**不要动 SVG 文本类** |

### 11.3 硬约束（新页面 / 新模式照抄）

1. 首帧前隐藏 `#stage`，首帧后给 `.app` 加 `is-ready`；`#map-veil` 延迟 200ms 淡入。smoke 有断言，别绕过。
2. boot 只渲染一次：`setMode(mode, true)` → `focusView()` → `render()` → `is-ready`。
3. 图层模块只往传入的 `DocumentFragment` 追加节点；不调用 `replaceChildren`，不自己调 `appendPriorityLabels`。
4. 图层组/设施可见性以 `state.groups` / `state.siteMode` 为准；模式只负责写默认值。
5. 视图清单只有一份：`content/*.json → meta.ui.views`，两侧必须逐项一致。
6. 地图标签字号在 `style.css` 的 SVG 文本类，工作台字号在 `shell.css`，两边不要互相覆盖。
7. 改完跑 `npm run verify` + `npm run smoke`；smoke 已覆盖左栏排序、模式分屏、去重、标签零压盖、启动契约，新功能顺手补一条断言。
8. **岸线是按需图层，不是默认底图**：任何模式预设 / 筛选（除「岸线堤防」）都不许默认打开 `groups.shore`；打开岸线时同步 `traffic.setShoreHighlight()` 进入堤岸阅读态并显示图例；共线绿道靠 `collinearShoreGreenways()` 的几何判定让位，不要写死 id，也不要把它们从计数里删掉（是“并入岸线”，不是删除）。
9. **交通模式不生成用地标注**：街区名 / 片区名只在非 `traffic` 模式生成；地铁站不许退回成和公交一样的小圆点（`metro-symbol.ts` 的圆环是三种模式共用的符号），公交细点保持按需。
10. **点选只有一条路径**：SVG 元素不再自己 `onmousedown` 选中（`bindFeat` / `fac-pin` / 街区 polygon / `shore-hit` 都只留 tooltip 与 `dblclick`），一律走 `main.ts` 的 pointer 手势 → `pickAt()` → `setSelection()`。谁画出来谁登记 pick target，因此模式、图层勾选、阶段、骨架读法、共线绿道让位的过滤都只在 `draw()` 里写一次。骨架读法（`skeleton`）下的 `is-context` 底纹必须同时满足：CSS `pointer-events: none` + 不进 `registerFeaturePick()`。

11. **站点不许脱离线路**：交通读法（`siteMode === "traffic"`）下一个站场 / 枢纽 / 地铁站必须还有可见的交通理由才落点——只用 `layers.ts` 的 `siteHasVisibleNetwork()` 与 `metroSymbolOn()`，它们与 `traffic-layer.ts → visibleFeatsFor()` 共用同一个 `subtypeOn()`。新增点要素图层时不要再写一套 `visSub` 判断，否则又会出现“线关了、站还在”。

### 11.4 验证基线

- `python tools/validate.py`：content 结构 + 两份视图表一致性。
- `npm run smoke`：两页 + 三模式 + 旧链接 302 + 双草稿/提案 + PNG/PDF + 1024/768 布局 + 启动契约。
- `npm run perf`：首屏 / 切阶段 / 切模式 / 开关分屏耗时写 `.plan/perf/latest.json`。
- 视口检查：1440 / 1180 / 1024 三档，重点看「命令栏是否横向滚动」「切换模式左栏是否抖动（`scrollbar-gutter: stable`）」「标签是否压盖」。

### 11.5 交互拾取与平移（2026-12 v3.4 起）

| 规则 | 值 / 行为 |
| :--- | :--- |
| 手势 | `pointerdown` 只记起点；位移 ≥ **4px** 算平移，`pointerup` 时位移 < 4px 才算点击；鼠标 / 触屏 / 笔同一套 |
| 折线容差 | **8px** 屏幕像素（地图单位 = 8 / zoom） |
| 点要素 / 立交 / 站点 / 设施 | **12px** 屏幕像素 |
| 面要素（街区） | 点在环内即命中；环外再给 **6px** 容差 |
| 排序 | 优先级优先，同优先级按屏幕距离近者优先：设施/站点 > 立交 > 地铁 > 岸线 > 电车 > BRT > 铁路 > 水运 > 航空 > 高速 > 快速 > 主干 > 绿道 > 支路 > 街坊路 > 公交/微循环 > 街区色块 |
| 唯一候选 | 直接选中，不弹菜单 |
| ≥2 个候选 | 鼠标旁弹**同址选单**（最多 6 条，带类型色 / 名称 / 分类 · P阶段 · id）；↑↓ 移动、Enter 确认、Esc 只关菜单（再按一次才清空选中） |
| 空白点击 | 清空选中（普通分屏只读；提案对比左半可点选实建观测道路，右半只读） |
| 同址列表 | 右侧检查器顶部 `#pick-alts` 以**最后点击位置**为锚（不是要素几何中点）列出 10–12px 内的其它候选，一键切换；标题提示 `N 项 · Alt+↑↓ 切换` |
| 同址键盘 | `Alt+↑/↓` 在同一位置的候选之间循环切换（不开选单、不动视野）；`#pick-alts` 里可直接点 |
| 隐藏提示 | 选中项所在图层被收起时，`#pick-alts` 顶部提示「当前选中已隐藏」并提供「重新打开并选中」 |
| hover | 只在点击/悬停时做几何拾取（rAF 节流，单次 < 2ms）；不用 `elementFromPoint` 当命中真值。SVG 渲染器给目标加 `.is-hover-target`；**canvas 渲染器**由 `showGeoHover()` 画 `#hover-geo` 覆盖层（外层光晕 + 内层本色边），并在 tooltip 里追加 `同址 N 项 · 点击展开选择` |
| 高倍清晰度 | 主画布 1600² 位图放大即上采样（倍数 = zoom）。zoom ≥ 1.3 时由 `#detail-canvas`（`main.ts → paintDetailCanvas()`）按 `pr = zoom×dpr` 重画**可见矩形**；滚轮/拖动期间收起，停手 140ms 后重画；`?detail=0` 关闭。它只覆盖屏幕，`visual:canvas` 的 1600² 门禁不受影响 |
| 键盘 | 表在 `src/pages/city/shortcuts.ts`（唯一事实源，帮助面板 `?` 由它生成）；`main.ts → handleShortcut()` 分发。新增键只改表 + 一个 `runShortcut` 分支，别在别处挂 keydown |

冒烟断言在 `tools/smoke.mjs` 的 `city-traffic`：拖线平移、骨架读法下 ④支道仍是骨架正式成员（骨架/全量登记数一致）、骨架底纹（街坊路）仍可点、点骨架先命中骨架、0.7px 细线可点、电车与主干道共走廊时选单可改选、关掉电车/BRT 后直接选中路、同址列表、隐藏提示与恢复、分屏只读。纯函数单测在 `tools/ui_logic_test.cjs` 的 `pick:` / `layers:` 段。
