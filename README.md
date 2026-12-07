# 宣彤市 · 《都市：天际线2》城市规划工作台

纯离线、单源数据驱动的三页规划工具：

- `index.html`：宏观发展策略（P1–P5、九大行政区、六大边界门户、生态红线、风向）
- `traffic.html`：五级逐级降级路网、20 处立交、铁路/地铁/电车/公交、机场与航运
- `zoning.html`：P1–P2 有机弧形街坊涂色与 26 座公共设施

直接双击任一 HTML 即可使用，不需要启动服务器。

## 唯一事实源

**`content/*.json` 是唯一需要手改的内容源。**

```text
content/
├─ strategy.json
├─ traffic.json
├─ zoning.json
└─ lexicon.json      # 标准名 / 禁用旧称 / 道路后缀规则 / 设施标准名
```

以下文件全部是构建产物，**不要手改**：

| 产物 | 生成方式 | 用途 |
| :--- | :--- | :--- |
| `data/*.js` | `python tools/build.py` | 三页离线加载的 `window.CS2_*` 数据 |
| `manifest.json` | `python tools/build.py` | contentHash / buildId / 版本 / 文件哈希 |
| `renders/*.png` | `python scripts/render_maps.py` | 5 张 2K 对照图 |
| `renders/*.json` | `python scripts/render_maps.py` | 每张图的来源、contentHash、buildId、PNG 哈希 |
| `generated/` | 生成脚本 dry-run | 预览输出，已被 `.gitignore` 忽略 |

`python scripts/sync_data.py` 仍可用，但它只是 `tools/build.py` 的兼容包装。

## 常用命令

```powershell
# 校验 content/：结构、ID、阶段、命名、跨文件引用、水体/ECO/双山
python tools/validate.py

# 从 content/ 生成 data/*.js 和 manifest.json
python tools/build.py

# 只检查生成物是否与 content/ 同步（CI 用）
python tools/build.py --check

# 重绘 5 张 PNG 并刷新 manifest
python scripts/render_maps.py
python tools/build.py

# 一键（PowerShell）
powershell -ExecutionPolicy Bypass -File scripts/verify.ps1
powershell -ExecutionPolicy Bypass -File scripts/build.ps1
powershell -ExecutionPolicy Bypass -File scripts/render.ps1
```

环境要求：Python 3.9+（Pillow / numpy / scipy / matplotlib），Node 20+（仅用于 HTML 内嵌脚本语法检查），渲染需要 Windows 的 Microsoft YaHei 字体。

## 日常修改流程

1. 改 `content/*.json`（或同时改 `scripts/generate_organic_*.py`，保持源头一致）。
2. 运行 `python tools/validate.py`，修到 0 error。
3. 运行 `python tools/build.py`，生成 `data/*.js` 与 `manifest.json`。
4. 如果改了坐标、名称或图例，运行 `python scripts/render_maps.py` 重绘 PNG。
5. 运行 `scripts/verify.ps1`，确认生成物无漂移。
6. `git add` / `git commit` / `git push`。

生成脚本默认只写 `generated/` 做预览；确认后再加 `--apply` 写回 `content/`：

```powershell
python scripts/generate_organic_zoning.py            # 预览到 generated/
python scripts/generate_organic_zoning.py --apply    # 写回 content/
python tools/build.py
```

`generate_organic_zoning.py --apply` 会先对比当前 canonical 的块数与重叠情况；若预览与 `content/zoning.json` 不一致会拒绝写入，需人工 review 后用 `--force`。`generate_organic_traffic.py` 目前可逐字段复现 `content/traffic.json`。

## Git 与回退

- 当前分支：`main`，远程：`origin https://github.com/ava12138/city-skyline2.git`
- 工程优化前的基线标签：`baseline-v3.3`
- 本次工程化标签：`eng-pipeline-v1`（tag message 记录了 contentHash / buildId）
- 回退单个改动：`git revert <commit>`
- 回退到基线：`git checkout baseline-v3.3`（或基于该 tag 新建分支）
- 每次发布建议打 tag，例如 `content-v3.4.0`；`manifest.json` 会记录 contentHash 与 buildId。

`contentHash` 是内容的稳定身份，`buildId` 是其前 12 位。生成物不写时间戳或提交号，重复构建应得到同样的 `data/*.js` 与 `manifest.json`；Git 历史 + tag 负责记录“哪次提交对应哪版内容”。

## CI

`.github/workflows/verify.yml` 在 push / PR 时执行：

1. `python tools/validate.py`
2. `python tools/build.py --check`
3. `node tools/check_html_js.cjs`

CI 不渲染 PNG（Windows 字体依赖），渲染在本地 Windows 完成后再提交。

## 目录结构

```text
cs2-plan/
├─ content/              # 唯一事实源
├─ data/                 # 生成的 *.js 离线数据
├─ tools/
│  ├─ build.py           # content -> data/*.js + manifest.json
│  ├─ validate.py        # schema / 命名 / 引用 / 几何门禁
│  └─ check_html_js.cjs  # 内嵌脚本语法检查
├─ scripts/
│  ├─ verify.ps1 / build.ps1 / render.ps1
│  ├─ sync_data.py       # 兼容包装
│  ├─ render_maps.py     # PNG 渲染 + sidecar
│  ├─ generate_organic_traffic.py
│  ├─ generate_organic_zoning.py
│  ├─ stitch_map.py
│  └─ fetch_interchange_photos.py
├─ assets/               # 底图、立交照片、原始截图
├─ renders/              # 5 张 PNG + 5 个 sidecar
├─ manifest.json         # 构建清单
├─ AGENTS.md             # 项目宪章与命名规范
└─ 规划手册_MASTERPLAN.md
```
