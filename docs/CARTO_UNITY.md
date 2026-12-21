# Carto 实建统一 · P1–P5 同源现状

> 为什么：进入「实建」和 P1–P5 看彤湾同一个已建街坊，看到的实建道路、建筑轮廓、已划格子、设施位置必须一致。
> 已建部分以 Carto 观测为唯一来源；未来阶段只是在它上面叠加尚未建设的内容。

## 1. 单一来源

| 文件 | 角色 |
| :--- | :--- |
| `data/carto-current.json` | 经审阅的 Carto 观测快照（S1）：398 段道路、868 栋建筑、7400 格已划用地、18 个设施点。**唯一真源**，不被规划改写。 |
| `data/carto-links.json` | `tools/carto_links.py` 从快照 + content 算出的对应表（派生文件，不手改）：`roads.plan[id]` 的 `state/share/built/residual`、`roads.built`、`roads.orphan`、`sites`。 |
| `content/*.json` | 正式规划：命名、阶段、预留、线路、设施语义、引用关系。 |

`data/carto-links.json` 的 `contentHash` 是生成时的 manifest contentHash；`tools/build.py` 在每次重建时
用当前 content 重算它，`--check` 发现漂移即失败。`tools/carto_current.py --review <审阅目录>` 在发布新快照后
也会立刻重算它（见 §4）。

## 2. 道路对应（tools/carto_links.py）

- 对每条规划道路（`road_highway/express/arterial/collector/local`）沿折线约每 8 m 采样，在 16 m 容差内找**切向夹角 ≤30°**
  （方向可逆）的实建道路；`share` = 采样命中比例。
- `state`：`built`（share ≥ 0.95，整条由观测代表）/ `partial`（0.05–0.95，规划层只画余段）/ `planned`（<0.05）。
  没有进入对应表的规划路 = 未建（照常按规划画）。
- `partial` 的 `residual` = 规划线 − 实建线 16 m 缓冲，保留 ≥1 单位的 LineString 片段；它们继续按规划发阶段显示。
  **只有当快照没有覆盖的时候才画规划线**，已建的那一段不再被平滑的规划线重复绘制。
- `roads.built[id]` 只是显示用名对应（采样 ≥50%），从不反向改写几何。
- `roads.orphan` 是找不到规划对应的实建道路（31 段，含双山东立交未对上单独规划对象的匝道片段）；它们仍只由观测层绘制，不写进 content。
- 跨等级接近（例如规划快速路贴着实建高速）在 `tools/unify_audit.py` 的 `classificationConflicts` 单列（当前 3 条：
  EX_S_RING、EX_E_PEN_START、CO_S1_EAST），**不自动改等级，也不因此声称已建**。

当前结果（2026-12-15 快照，2026-12-18 19:47 应用 s1-shuangshan-e-v01 后）：built 65、partial 6（余段 22 片）、planned 1、orphan 31；`built→plan` 367。

## 3. 渲染规则（src/pages/city/observed-layer.ts）

`buildScene()` 在规划色块之后、规划交通层之前调用 `drawObserved(container, observation, …)`：

| 图层 | 何时画 | 数量（默认图层） |
| :--- | :--- | ---: |
| `.obs-cell` | 仅用地模式，`groups.zones` 开 | 7400 格（12 组路径，`data-obs-cells` 标格数） |
| `.obs-building` | 综合 / 用地模式，`groups.zones` 开 | 868 栋 |
| `.obs-road` | 所有模式，`groups.road` 开且未被细类开关关掉 | 398 段（原始折点，不做 `smoothPolyline`） |
| `.obs-site` | `groups.sites` 开 | 13 个未配对 POI；5 个与规划设施同位（0 m）的仍由设施标记代表 |

- **规划层去重**：`traffic-layer.visibleFeatsFor()` 跳过 `state == built` 的规划路；`partial` 只把
  `residual` 片段放回 feats（共用原 id，同一条路可以有多片）。`drawnFeatureIds`、拾取、图层计数都随之变化。
- 平滑只发生在规划线（`smoothPolyline`）；观测线直接沿用快照坐标。
- 「仅新增」模式隐藏观测层（它不是新增）；快照 / 对应表缺失时，整个观测层缺席、规划层全量回退（规划照旧）。
- `OBSERVED_SIG`（导出时间 + 各层数量 + built 数）进 `sceneCacheKey()`，快照刷新即失效缓存。
- 分屏对比 / 提案 / 导出都走同一个 `buildScene()`，所以两个半屏使用同一份观测。
- 状态栏读数追加 `· 实建 N 段路 / N 栋 / N 格 / N 处 POI`（≤1024px 屏宽 CSS 隐藏，避免横向溢出）。
  2026-12-15 数据（双山东回写后）：P5 交通 `交通 490 / 539 条`（490 = 539 − 65 条 built + 22 片余段 − 并入站点的点要素合计）。

## 4. 刷新流程（下次玩家更新 Carto）

```powershell
python .agents/skills/carto-sync/scripts/carto_sync.py run --districts S1 --fit-named --reconcile-s1 --out .plan/carto/<新目录>
python tools/carto_current.py --review .plan/carto/<新目录>   # 发布快照，并自动重算 data/carto-links.json
python tools/build.py                                        # 重新生成 content→data 与对应表
python tools/unify_audit.py --json .plan/unify/audit.json   # 逐阶段核对
npm run verify && npm run smoke
```

`carto_current.py` 只在配准 `verified`、导出哈希和 transform 与审阅快照一致时才发布；`carto_links` 是对快照和
`content/` 的确定性函数（`python tools/carto_links.py`，`--check` 只比较不写）。

## 5. 验收与自动化

- `python tools/unify_audit.py --json .plan/unify/audit.json`：逐 P1–P5 输出观测对象数、规划道路对象数 /
  唯一 id 数 / 余段片数、被隐藏的 built id 数、泄漏进交通层的 built id（应 0）、纯规划新增 id。
  P1–P5 的 `observed` 恒为 398 / 868 / 7400 / 18，`leakedBuiltIds` 恒为空。
- `python -m unittest discover -s tools -p test_carto_links.py`：整条 / 部分重合 / 跨区不误连 / 跨等级 /
  空快照回退 / orphan / 设施候选 / 确定性 / 与当前项目一致。已并入 `npm run test:planning`。
- `npm run smoke` 的 `city unify` 段：P1–P5 综合模式 `.obs-road = 398`、`.obs-building = 868`，
  用地模式格子合计 7400、交通模式不画建筑，raw 折点与快照一致，partial 只画余段，切阶段数量不变，
  65 个 built 规划 id 不出现在交通层。

## 6. 已知待核（不改数据）

- 3 条跨等级近邻（§2）仍按规划等级显示并保留余段；是否改等级需另审。
- 18 个 POI 只有 5 个和规划设施同位（EDU1、MED1、SAF1、UT7、S1_POLICE）。其余 13 个以观测点显示，
  不对应规划设施、也不生成新设施记录。
- 快照只有 S1（彤湾）。其他区没有可靠观测，仍按规划渲染；不把底图/默认道路升级为正式规划。
- 当前观测层是只读展示，不参与交通层拾取；规划层仍按既有拾取/编辑入口工作。
