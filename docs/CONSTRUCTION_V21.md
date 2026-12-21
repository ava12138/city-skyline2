# 2.1 施工推演与第三阶段验收

这是规划期的几何与路径预检。正式规划、游戏存档和工作台地形均保持只读。第三阶段已覆盖 [PRD §9](WORKBENCH_V2_PRD.md) 的解析、实建回测和模拟场景。第四阶段仍须逐路对账，第六阶段才能用实机校准游戏格网、坡折、寻路和容量。

## 复算

从仓库根目录执行。使用现有 Python 环境和 Matplotlib，图中文字优先使用微软雅黑。

~~~powershell
npm run test:construction
python tools/plan.py construction --example s2
python tools/plan.py construction --example s4
python tools/plan.py construction --example s7
python tools/plan.py construction --phase 3 --replay 20261218-s1-carto-align
python .agents/skills/carto-sync/scripts/carto_sync.py run --districts S1 --fit-named --construction-s1 --no-overlay --out E:/cs2-plan-archive/20261218-workspace/.plan/carto/s1-construction
~~~

常规输出在 .plan/construction/名称/ 下。先读 review.md，再看 sheet.png 的平面、节点、目标横断和纵断，最后用 report.json 核查逐 ID 和逐桩结果。图中标尺单位为米，绿橙等颜色按试排顺序区分，棕色为预留建筑。带 --no-plot 的运行不刷新图。旧提案回放只重算差异和选址影响，需要本机保留 proposal.json。不会调用 propose、apply 或写入原提案。

Carto 命令使用本机当前导出，输出 E:/cs2-plan-archive/20261218-workspace/.plan/carto/s1-construction/ 下的 summary.md、blind-case.json 和 s1-study.json。换导出另设 --out，核对源哈希与配准。若四面拓扑变化，重新审定样窗。不要静默沿用旧样本。

## 自定义推演

把下列内容保存为 .plan/tmp/a.json，运行 `python tools/plan.py construction --case .plan/tmp/a.json --phase 3`。修改副本 b.json 中的进深后运行 `python tools/plan.py construction --case .plan/tmp/b.json --phase 3 --against a`。用 --name 保留各次结果。对比检查规划和资产版本、配准来源、阶段、范围和服务目标，再分别列路侧、路径、纵坡与建筑变化。范围和服务目的由设计者声明，不能通过复用名称代替核对。

~~~json
{
  "scope": "parallel-160", "serviceGoal": "housing",
  "boundary": [[0,0],[160,0],[160,56],[0,56]],
  "roads": [
    {"id":"a","subType":"road_local","widthM":16,"coords":[[0,0],[160,0]],"design":[[0,60],[160,62]]},
    {"id":"b","subType":"road_local","widthM":16,"coords":[[0,56],[160,56]]}
  ],
  "frontages": [
    {"id":"row","roadId":"a","side":"left","widthCells":2,"depthCells":5}
  ]
}
~~~

- **坐标与证据**　局部米制，向右为东，向上为北。可提供 originPx 为工作台原点、roadIds 为同阶段规划道路 ID 列表。按工作台 10.05 m/px 转换，采样现有 1600 高程，扣除邻路、水深栅格和保护区。替换某段旧路时用 replaces 显式列出不再占位的 ID。场景中的 carto 可记录批次、配准和来源。未提供原点时高程未知，外部道路、保护区与水域需显式输入 exclusions。S1 专项命令单独使用同批 Carto 标定和高程。
- **道路**　每条 road 有 id、coords 和 subType，可指定 widthM、asset、source、level、structure、design、maxSlopePct。公路主线区分 road_highway 与 road_express，匝道按功能另注。双幅可传 carriagewaysM 两个宽度与 medianM，合计须等于总路幅。沿线坐标即控制折线。设计标高按 [桩号米,高程米] 线性插值，区间外未知。stepM 为正整数，默认 8。引坡单列道路并给出坡度目标。设计与地面之差不等于挖填方量。
- **逐侧划格**　left/right 相对道路行进方向。每侧可选 startM、endM、offsetM、boundary。用资产库唯一 assetId 代替手填宽深；六格以外的专用地按 lots 预留。主干仅显式 commercial、office、civic 可试排。公路、非地面道路无生长带。exclusions 为简单面数组。按先后顺序占地并反序复算。场景 boundary 范围可算剩余净地。未输入院落和通道时不会自行生成。
- **结果**　depths 按每 8 m 局部切向试深，runs 给出满足目标深度的起点及连续长度，losses 为候选位置受阻次数，不能与某栋数直接相减。trialCounts 依次为逐栋旋转与按最多 24、12、6 格面宽分组共用方向的试排。组内用直弦并允许门前退让至多 2 m。这是几何假设，无法保证游戏格网相位。取可放较多的一种，不保证全局最优。共用角地比较 reverseCount。footprints 前两角朝街。
- **设施与节点**　lots 每项给 id、footprint 和可选 entry，开口与升级另用 plan.py site / sites 筛查。clearances 每项为 upper、lower、xy、deckM、requiredM，需给两条路的设计标高。nodes 每项为 id、xy、level，可给 crossing、waiting、futureReserveM 和按进口 link ID 索引的 approaches，填 lanes、queueM、storageM。队长和桥厚均需输入，未做交通流仿真。
- **路径**　见 [三个可运行算例](../tools/construction_examples.py)。links 显式填写 from、to、kind、modes，可选 oneway、lengthM、roadId。跨层用 ramp、stairs 或 lift。无障碍模式 accessible 必须显式声明，楼梯仍禁用。bannedTurns 逐项给 via 节点和 in、out 边。trips 指定起讫、模式和 ID。未给长度时按平面直线估计。给 before 子图可对比同一批行程。未录入的连线、站口、通道和换乘不能判作游戏里确实断路。

## 本次实测记录

规划基线 482e8f5b359c，Carto 来源与 [第一阶段](S1_BUILT_STUDY.md) 相同。S1 先按道路和既定住宅规格估算，再打开建筑数据核对。样本来自已知设计，第二版算法已参考首轮偏差调整，结果属于回测，尚需新片区独立验证。

| 西南横带 | 逐栋旋转 | 成排试排后 | 实建 | 差值 | 解释与待核 |
|---|---:|---:|---:|---:|---|
| 卡拉维街 | 11 | 21 | 20 | +1 | 内弯后角冲突明显，需核对两端格网相位 |
| 桃金娘巷 | 5 | 6 | 5 | +1 | 3 格面宽，街角留白与入口待核 |
| 贝德福德街 | 15 | 20 | 17 | +3 | 偏差最大，复查弯段切换、留空与实际可划起点 |
| 沙棘巷 | 5 | 6 | 6 | 0 | 数量相符，仍需验证单栋位置 |

两侧坡路只截取五层路口间的八段，未覆盖整个 B 窗的 62 栋深连排。西侧预测 7、7、6、8，实建 7、6、7、9；东侧预测 6、5、6、8，实建 5、5、6、8。5 格与 6 格试排均为 53 栋。总数一致仍有四段相差一栋。住宅划格缺失，不能从这些差值推断游戏拒建原因。grade 保存 12 段道路及 106 个候选建筑的地表采样。

北岸荆棘堡街与山脚枫树巷各取一段，统一试排 2×4。按导出方向左右两侧分别为 8/12、3/6 栋。以开口线段直接试排，不封闭山体。这两组只检验路缘几何，未计地形整平、全部保护范围和住户需求。

| 验收场景 | 结果 |
|---|---|
| 两条 16 m 路 | 单排 5 格、双排 4+5、双排 6+6 下限为 56、88、112 m。另加 8 m 庭院时各增加 8 m |
| 宣中合成站城 | 正交路网可划，行人按过街点换乘。模拟排队 18 m 对 15 m 储车段给出溢出提示 |
| 镜湾合成校园 | 庭院禁划，货运能到码头，不能借校园抄近路 |
| 山阳合成分层 | 平面重合的两个点，楼梯路径 24 m，无障碍绕行 144 m，无连接层不可达。模拟桥下净空 6 m |
| 旧提案回放 | TR_MB01 最大移站 588.6 m，一般街坊覆盖 743/776 降至 742/776，FAC_UT2 单个变电站试排从 4/12 降至 0/12。原提案未应用 |
