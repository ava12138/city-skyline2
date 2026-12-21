# 地形数据（Carto 高程 / 水深）与坡度审计

> 状态：已实施（Carto 导出 2026-12-14，导入 2026-12-15），数据集 `carto-20261214`。
> **当前优先范围：P1–P3。** P4–P5 的全城全阶段优化等前三阶段跑顺之后再扩，别先被全城噪声淹没。
> **定位：地形是参考层，不是唯一真值。** 必要的整平、台地、削坡、填方是设计的一部分；本文件里的审计只给复核提示，不代替设计判断。

## 1. 为什么引入这层数据

原来的二维校验只能回答“在不在水里、压没压生态红线、有没有断头”，回答不了：

- 这条路是不是在 60% 的陡坡上直上直下；
- 这片街区平均坡度多大、是否大部分落在陡坡；
- 码头位置的水深够不够；
- 道路是不是横切山谷、挡住汇水；
- 哪些等高线和山脊山坳会被设计忽略。

Carto 的价格是“多一层地形”，不是“把地形当法律”。例如宣中 CBD 这类必须在山地上建设的重点片区，原计划已经通过整平场地实现；地形审计读到自然地形时会把它标成陡坡，这是**提示你确认是否属于有意改造**，不是让你把 CBD 搬走。

## 2. 原始导出与归档

数据来自《都市：天际线2》Carto 模组的导出目录：

`%USERPROFILE%/AppData/LocalLow/Colossal Order/Cities Skylines II/ModsData/Carto/`

当前导入的数据集为 `carto-20261214`，归档在 `assets/terrain/raw/carto-20261214/`，共 9 个文件：

| 文件 | 说明 |
| :--- | :--- |
| `宣彤_Elevation.tif` | 4096×4096，16-bit Int16，3.5 m/px；高程 0–541，相对游戏内原点，不是海拔 |
| `宣彤_Depth.tif` | 2048×2048，16-bit Int16，7 m/px；水域约 45.5 km²，陆地 nodata |
| `宣彤_Network_Centerline.json` | 现状道路 / 路径中心线 GeoJSON（含 `Elevation` 属性，后续可用于校准已建道路坡度） |
| `宣彤_Network_Boundary.json` | 现状网络边界面 |
| `宣彤_Zoning_Boundary.json` | 现状分区格子 |
| `宣彤_Building_Boundary.json` | 现状建筑轮廓 |
| `宣彤_Area_Boundary.json` | 现状区域边界 |
| `宣彤_POI_Location.json` | 现状 POI |
| `宣彤_Route_Centerline.json` | 现状公交/运输路线（本次为空） |

Carto 同时导出的 `WorldElevation.tif`、`WorldDepth.tif` 故意没有归档：World 层是周边不可玩区域，且游戏不会随存档更新。原始文件只读，不手改；每个文件的 SHA-256 都记在 `content/map.json` 的 `terrain.raw.files`，`tools/validate.py` 会逐个校验。

原始 GeoTIFF 是未压缩、单波段、16-bit strip TIFF；`tools/terrain.py` 自带一个极小的读取器，不依赖 GDAL / rasterio。

## 3. 配准结果

- 坐标系：项目 1600×1600 地图像素网格（上北下南），可玩矩形取自 `strategy.meta.canvas.playableRect`，当前为 `[82, 87, 1508, 1513]`。
- Carto 可玩区栅格直接映射到该矩形，**不旋转**；高程用双线性重采样，水深用最近邻；地图像素中心按 `+0.5` 处理。
- 校验：以 `map-master.jpg` 的水体掩膜与 Carto 水深水体掩膜对比，`waterMaskIoU = 0.8384`；西宣山保护圆中心 `(564,738)` 与地形局部峰 `(562.1,739.8)` 偏差约 2 px。
- 高程基准是游戏内原点相对值，不是海拔；跨数据源谈“绝对高度”时要先标定。
- 如果以后替换底图或旋转地图，必须重新导入地形并重新检查配准；旧 `content/map.json` 的 terrain 记录会随 `map.json` 一起更新。

完整机器可读元数据在 `content/map.json` 的 `terrain`：

```json
{
  "dataset": "carto-20261214",
  "crs": "EPSG:32631",
  "elevationDatum": "relative to in-game origin; not sea level",
  "registration": {
    "frame": "map-pixel-1600",
    "canvas": [1600, 1600],
    "playableRect": [82.0, 87.0, 1508.0, 1513.0],
    "rotationDeg": 0,
    "waterMaskIoU": 0.8384
  }
}
```

## 4. 派生资产

以下文件由 `tools/terrain.py import --apply` 生成，**不要手改**：

| 文件 | 规格 | 用途 |
| :--- | :--- | :--- |
| `assets/terrain/elevation-1600.png` | 16-bit PNG，1600×1600，单位 m，65535 为可玩区外 nodata | 项目坐标下的高程；分析仍以原始 TIFF 为准 |
| `assets/terrain/slope-1600.png` | 8-bit PNG，坡度百分比，截断到 0–255 | 快速查看坡度；审计用原始高程重算 |
| `assets/terrain/hillshade-1600.png` | 8-bit PNG，西北向山体阴影 | 地形/山脊/山谷的肉眼复核 |
| `assets/terrain/water-depth-1600.png` | 8-bit PNG，单位 m，0 为陆地 | 岸线、码头、桥位的水深初筛 |
| `assets/terrain/contours-1600.geojson` | GeoJSON，20 m 等高距，932 条等高线 | 项目坐标下的等高线；每个 feature 带 `elevationM` |

派生资产全部计入 `manifest.json` 的 `files`；`tools/validate.py` 校验原始文件与派生文件的哈希、尺寸和配准矩形。

## 5. 常用命令

```powershell
# dry-run：只读数据并计算统计，不写文件
python tools/terrain.py import

# 导入原始导出一组文件并注册到 content/map.json（自动备份 map.json）
python tools/terrain.py import --source "%USERPROFILE%\AppData\LocalLow\Colossal Order\Cities Skylines II\ModsData\Carto" --dataset carto-20261214 --apply --build

# 查看当前数据集、配准、派生文件
python tools/terrain.py status --verbose
python tools/terrain.py status --json

# 查询单个地图像素的高程 / 坡度 / 水深
python tools/terrain.py sample --x 611 --y 834 --json

# P1–P3 地形审计（默认就是 1-3；也支持 1,2,3 或 4-5）
python tools/terrain.py audit --phases 1-3
python tools/terrain.py audit --phases 1-3 --json --out .plan/terrain/audit-p1-p3.json

# npm 快捷入口
npm run terrain:status
npm run terrain:audit
```

- `import --apply` 会先备份 `content/map.json` 到 `.plan/terrain-imports/<时间>-<dataset>/map.json`，再写元数据并运行 `tools/validate.py`；失败会恢复旧 `map.json`。
- `import --build` 额外跑 `tools/build.py`；平时也可以单独跑 `python tools/build.py`。
- 当前 `validate.py` 对地形是**完整性校验**（文件、哈希、尺寸、配准矩形）；坡度阈值只进入 `terrain.py audit`，属提示项，不是硬错误。

### 审计阈值（可调，见 `tools/terrain.py` 顶部）

| 对象 | 提示阈值 |
| :--- | :--- |
| 高速 / 快速路 | 任意约 50 m 采样段纵坡 > 6% |
| 主干道 | > 7% |
| 支道 | > 9% |
| 街坊路 | > 12% |
| 绿道 | > 10% |
| 街区 | 平均坡度 > 12% 或 P95 > 25% |
| 设施点 | 点位坡度 > 17.6%（约 10°） |

桥、隧、高架按 `style` 跳过（路面标高不等于自然地面），当前 P1–P3 共跳过 12 条；其余按约 50 m 窗口重采样，最大纵坡按段计算。

## 6. 当前 P1–P3 基线（仅自然地形提示）

用 `carto-20261214` 跑出的第一版审计（**尚未据此改任何规划数据**）：

- 道路：171 条地面道路中 135 条超过上表提示阈值；其中街坊路 125 条中 92 条，支道 20 条中 18 条，主干道 10 条全部超限；最大值出现在山地 / 台地片区。
- 街区：636 个中，平均坡度 > 12% 的 335 个，P95 > 25% 的 363 个，平均坡度中位数为 12.9%。
- 设施：86 个设施点中 29 个点位坡度 > 17.6%。

这组数字不是“135 条路都画错了”。它至少混合了三种情况：

1. 真的需要顺等高线改线的路段；
2. 规划本来就要整平 / 做台地 / 架桥 / 挖隧道的重点建设区（例如宣中 CBD）；
3. 现状地形与底图之间的配准误差或地形精度噪声。

正确用法是：先看 P1–P3，按 `phase` 和片区排查；对每个超限项先问“这是必须建设，还是可以顺地形走”，再决定改线、改标高、整平或保留。**不要用审计数字去追着地形改掉城市最重要的空间结构。**

## 7. 与现有 pipeline 的结合

- `content/map.json → terrain`：新的事实源元数据，记录来源、配准、原始与派生素材哈希。
- `tools/validate.py`：`check_map_meta()` 新增地形完整性校验，并输出 `[OK] terrain: ...`。
- `tools/build.py`：`manifest.json` 收录派生地形文件哈希；`contentHash` 因为包含 `map.json`，更新地形元数据会自动使旧草稿失效。
- `tools/plan.py`：`status --json` 的 `map` 字段新增 `terrain` 数据集名；规划写回仍走原 proposal 流程，地形不会绕过它。
- `tools/terrain.py`：导入、配准、派生、采样、审计的唯一入口；`requirements.txt` 增加直接依赖 `contourpy`。
- 原始 Carto GeoJSON（道路 / 分区 / 建筑 / POI / 地图块）已经归档；与规划的现状对照由项目技能 [`.agents/skills/carto-sync/SKILL.md`](../.agents/skills/carto-sync/SKILL.md) 按需完成——agent 逐个判断后走 proposal，**不是**固定自动转换器。

## 8. 边界与下一步（P1–P3 先行）

已做：

- 原始数据归档、配准元数据、等高线 / 坡度 / 山体阴影 / 水深派生资产；
- 校验器完整性门禁、构建清单、导入与状态命令、P1–P3 地形审计基线。

暂不做 / 后续再做：

- 尚未把地形图层加入工作台页面或静态渲染 PNG；派生文件已按地图像素准备好，接入时不需要再改数据格式。
- 尚未按审计结果修改任何路网 / 用地 / 设施；也尚未把坡度硬阈值升级成 `validate.py` 错误。
- 尚未用 Carto 导出道路的 `Elevation` 属性反推游戏内实际可铺坡度；等 P1–P3 改造时一起校准。
- P4–P5 和全城全阶段的优化等前三阶段跑顺后再扩大范围。

使用原则：**地形优先用于发现“可以更顺”的地方，不用于否定“必须建设”的地方。**
