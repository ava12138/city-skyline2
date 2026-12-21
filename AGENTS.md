# AGENTS.md — 宣彤市规划工作台

> 操作入口，只放必须知道的事。详细规则从下方文档进入；改 `content/*.json` 前必须先读 [docs/XUANTONG_PLAN.md](docs/XUANTONG_PLAN.md)。

## 0. 工作区契约（所有会话长期有效）

**一个事实一个位置**：真源、生成物、证据、临时物分开。这里约束整个 `cs2-plan` 工作区，不是阶段报告。

- **顶层白名单**（只读检查器 `tools/hygiene.py`，`npm run hygiene`）——目录：`.agents/` `.plan/` `assets/` `content/` `data/` `dist/` `docs/` `renders/` `scripts/` `src/` `tools/`；根文件：`.gitattributes` `.gitignore` `AGENTS.md` `README.md` `package.json` `package-lock.json` `tsconfig.json` `vite.config.ts` `requirements.txt` `start.bat` `index.html` `city.html` `manifest.json`。`.git/`、`node_modules/` 是基础设施。根目录不放 scratch；新顶层条目必须同时改规范和 hygiene。
- **docs/**：存放长期规范、工具说明、实建研究与可复用案例（白名单见 `tools/hygiene.py`）。本轮提案说明、草稿和验收证据放 `.plan/reports/`。可复用知识整理进 docs，配图放 `assets/planning/`。
- **真源**：只改 `content/strategy.json`、`traffic.json`、`zoning.json`、`lexicon.json`、`map.json`，且必须 `plan.py propose → apply`。**生成物不手改**：`data/*.js`、`data/summary.json`、`data/carto-links.json`、`manifest.json`、`renders/*`、`dist/*`。`data/carto-current.json`、`data/twin-hills.json`、`data/cs2-assets/` 是输入资料。`assets/terrain/**` 只由 `tools/terrain.py` 管理。
- **资产对照必做**：建筑/扩建查 `plan.py assets --query ... --sized`（真实 assetId 与宽深；占位须明说）；道路先按 WORKBENCH_V2_PRD §3.1 的路幅档位，再查 `plan.py networks` 的 `networks.json`。`widthM` 是 state 0 派生值，不是 prefab 原字段；缺项/占位不能当已选资产。
- **.plan/（gitignored 的当前工作区）**：顶层只允许 `reports/` `construction/` `west-construction/` `unify/` `s1-shuangshan-e/` `proposals/` `backups/` `tmp/`。`reports/` 放阶段报告；`proposals/` 只留当前待审；`backups/` 只留最新可回滚备份；`tmp/` 交付前必须为空。旧档按批次存放在 `E:\cs2-plan-archive\` 下，V10 前归档为 `20261219-pre-v10`（原 `.plan` 相对结构），不是正常流程依赖。
- **收尾**：`npm run hygiene` 必须通过；没清掉的临时脚本、截图、日志和空目录算未完成。

## 1. 先读哪一份

| 要做的事 | 先读 |
| :--- | :--- |
| 规划/命名/分区/生态/道路分级 | [docs/XUANTONG_PLAN.md](docs/XUANTONG_PLAN.md)、[玩家速查](docs/XUANTONG_MASTERPLAN.md) |
| Agent 操作、proposal、地图/地形导入 | [docs/AGENT_WORKBENCH.md](docs/AGENT_WORKBENCH.md)、[docs/WORKBENCH_V2_PRD.md](docs/WORKBENCH_V2_PRD.md) |
| 地形 / 游戏资产 / 文案 | [docs/TERRAIN.md](docs/TERRAIN.md)、[docs/CS2_FACILITIES.md](docs/CS2_FACILITIES.md)、[docs/COPY_STYLE.md](docs/COPY_STYLE.md) |
| City 合并页 / Canvas / 交互 | [docs/CITY_WORKBENCH_MERGE.md](docs/CITY_WORKBENCH_MERGE.md)、[docs/CITY_CANVAS_RENDER_GUIDE.md](docs/CITY_CANVAS_RENDER_GUIDE.md)、[docs/CITY_INTERACTION_GUIDE.md](docs/CITY_INTERACTION_GUIDE.md) |
| 类型检查 / 性能 | [docs/TYPECHECK.md](docs/TYPECHECK.md)、[docs/OPTIMIZATION_PIPELINE.md](docs/OPTIMIZATION_PIPELINE.md) |
| 更新 Carto / 片区精规 | [.agents/skills/carto-sync/SKILL.md](.agents/skills/carto-sync/SKILL.md)、[.agents/skills/district-plan/SKILL.md](.agents/skills/district-plan/SKILL.md) |

长期知识见 [资产核对](docs/CS2_ASSET_CHECKS.md)、[路网资产](docs/CS2_NETWORK_ASSETS.md)、[实建图层](docs/CARTO_UNITY.md)、[施工推演](docs/CONSTRUCTION_V21.md)、[老城样本](docs/S1_BUILT_STUDY.md)、[现状对账](docs/S1_RECONCILIATION.md)、[双山东案例](docs/S1_SHUANGSHAN_EAST.md)。

宣中区 V10 接续先读 [.plan/reports/S2_V09.md](.plan/reports/S2_V09.md) 和[校核表](.plan/reports/S2_V09_CHECKS.md)。V09 仍是待审提案。保留 `.plan/west-construction/v09/` 及其使用的 `.plan/reports/S2_V08_DESIGN.json`。

## 2. 项目边界

AI-native 的城市规划工作台，面向《都市：天际线2》。**两页**：`index.html` 发展阶段、`city.html` 城市建设（默认 integrated，另有 traffic/zoning）。`content/` 是唯一事实源；`src/` 只经 `/api` 读，不直接 import content；`tools/serve.mjs` 提供只读 API + `dist/` 静态服务；`tools/plan.py` 负责读取/提案/写回/回滚。不要为框架完整引入数据库、框架或多用户。

## 3. 默认工作流

```powershell
python tools/plan.py status --json
python tools/plan.py context --x 611 --y 834 --radius 80 --json
python tools/terrain.py audit --phases 1-3
python tools/plan.py propose --file <proposal.json>
# 读 .plan/proposals/<id>/diff.md（含 ## Soft Audit）和 preview.png，向用户展示后再 apply
python tools/plan.py apply --proposal <id>
python tools/plan.py rollback --backup .plan/backups/<timestamp>-<id>
```

修改前先 `status`；涉地形先 audit（软提示，不是法律）。`propose` 默认生成 diff 和 preview；涉及几何必须看图。**先给用户一版可看的，等用户指导再改；未经确认不 apply。** apply 自动备份。

## 4. 硬规则与验收

1. **禁止直接手改 `content/*.json`**；只能 propose → 看 diff/Soft Audit/preview → 用户确认 → apply。
2. 禁止手改 `data/*.js`、`manifest.json`、`renders/*`、`dist/*`、`assets/terrain/**`；生成物用 `tools/build.py` / `scripts/render_maps.py` 重建。
3. 改完跑 `npm run verify`；有浏览器时 `npm run smoke`；交付前 `npm run hygiene`。改了坐标/名称/图例才重跑 `python scripts/render_maps.py`。
4. 规划命名 100% 符合 [docs/XUANTONG_PLAN.md](docs/XUANTONG_PLAN.md) 第 3 章；零旧称。
5. 所有改动完成后看 `git diff -- content/` 是否与预期一致；没有用户明确要求，不 commit、不 push。
6. 临时物：一次性脚本/截图/日志写入 `.plan/tmp/`，**当轮结束删除**；要长期复用的工具才进 `tools/`。不保存过时基线（只保留当前 contentHash/备份）。

## 5. 多 Agent 分工与协作

工作区由四个 Agent 协同参与，按“双主控串行设计 + 外包编码执行 + 独立只读审阅”运行：

| Agent | 定位 | 职责范围 | 写权限 |
| :--- | :--- | :--- | :--- |
| **Antigravity** | 主控架构师 / 审美把关 | 工程方向、系统设计、前端视觉与交互审美、浏览器实测验收、规划统筹、文档与约束编写、核心高风险算法、派单与终验 | 完整（代码按外包边界优先派单） |
| **Codex** | 主控架构师 / 工程规划 | 与 Antigravity 对等；侧重工程架构、Python 工具链与校验体系、城市规划推演、文档与约束编写、核心高风险算法、派单与终验 | 完整（代码按外包边界优先派单） |
| **Gemini 桌面客户端** | 方向审阅官 / 长上下文顾问 | 直连本地工作区，使用独立 Pro 额度；负责大改前的架构/工程/规划方向评审、跨文档规则冲突挑刺与长上下文二次复核 | **严格只读**（禁改文件、禁写命令） |
| **DeepSeek Harness**（`dsh-crew` MCP） | 外包编码执行器 | 承接边界清晰、模块化的代码实现、常规脚本、单元测试与机械性重构 | 仅限主控派单范围内的工作区写入 |

### 协作规则

1. **串行主控，零冗余交接文档**：Antigravity 与 Codex 同一时刻只由一方主控当前任务，不并行改同一模块/提案；交接一律直接读取 `git status`、`git diff`、`plan.py status` 及既有产物（当前提案 `diff.md`、阶段报告），**禁止**额外生成交接摘要或状态备忘文档。
2. **代码外包边界与豁免**：
   - `src/`、`tools/`、`scripts/` 及测试的常规/模块化代码实现，由主控先定接口、约束与验收命令，再经 `dsh-crew` MCP 派给 DeepSeek Harness。
   - **主控直做（不外包）**：文档与规范（`AGENTS.md`、`docs/`、`.agents/skills/`）、规划提案设计与 `plan.py propose → apply` 决策、**关键核心算法 / 复杂几何与高风险状态逻辑**，以及 ≤10 行的极小改动或紧急修复。
   - **止损熔断**：同一任务经 DeepSeek Harness 连续 2 轮失败或改偏时，停止机械重试，由主控直接收回重写或拆细。
3. **DSH Crew 派单与验收纪律**：
   - 派单前先读各自环境的 `dsh-playbook`（Codex 见 `~/.codex/prompts/dsh-playbook.md` §2–6；Antigravity 见 `dsh-playbook` skill）。
   - `cwd` 用本仓库绝对路径，同 `cwd` 只允许一个写者；共享未提交改动，绝不覆盖他人工作；brief 必须自包含（绝对路径、验收命令、禁改范围、禁自动 commit/push）。
   - **避坑 hygiene**：`tools/hygiene.py` 禁止根目录出现 `.dsh/` 与 `.dsh-reports/`；大输出落盘须将 `report_dir` 设为 `.plan/tmp`（交付前清空）或仓库外目录，避免污染根目录与 `.gitignore`。
   - **验收解耦**：不轻信 worker 自报 `VERIFIED`，主控必须亲自复核 `git diff` 并运行 `npm run verify`、`npm run hygiene`（涉及界面/交互再跑 `npm run smoke`）。
4. **Gemini 客户端审阅节点**：重大架构调整、工程方向拿不准、大版本规划提案落地前，或需要跨多文件核对规范一致性时，交由 Gemini 桌面客户端直接读取本地文件做只读评审；评审结论由当前主控吸收并落盘。
