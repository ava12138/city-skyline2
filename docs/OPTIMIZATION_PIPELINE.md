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
