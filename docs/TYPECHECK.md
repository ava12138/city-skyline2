# 类型检查现状与迁移顺序

页面代码不是同一批写的：早期的大模块靠 `// @ts-nocheck` 先跑起来，后来新写的模块直接过类型检查。
从 2026-12 起 `tsconfig.json` 打开了 `strictNullChecks` 与 `noImplicitAny`，下面写清哪些代码真的在被检查、
哪些还没接回来、以及怎么接。

## 现在的账

| 范围 | 状态 |
| :--- | :--- |
| `src/shared/*` | 全量检查（strict null + 隐式 any 关闭不了） |
| `src/pages/index/main.ts`、`src/pages/index/style.css` | 全量检查 |
| `src/pages/city/metro-symbol.ts`、`metro-stations.ts` | 全量检查 |
| `src/pages/city/main.ts`、`traffic-layer.ts`、`zoning-layer.ts`、`sites.ts` | `// @ts-nocheck`，尚未接回 |

文件首行的注释就是开关。**新代码不要再加 `@ts-nocheck`**，新模块从第一天起就要能过 `tsc`。

## 为什么没有一次全接回

把四个大模块的 `@ts-nocheck` 一起摘掉，当前会报约 1095 个错误（main 495 / traffic-layer 346 / zoning-layer 182 / sites 55），
而且大多集中在"宿主对象用 `any` 传参"这一类形状问题上。一次改完风险高于收益，所以按下面的顺序分块迁移，
每块单独提交、单独跑 `npm run verify`。

## 迁移顺序（建议）

1. **`sites.ts`（~55 处）**：最小的一块。它只需要 `CityHost`（已经定义在 `context.ts`）+ 一个 `SiteOptions` 接口，
   摘掉首行注释、补齐 `opts` / `rec` / `frag` 的参数类型即可。
2. **`zoning-layer.ts`（~182 处）**：同样是"宿主 + opts"的形状；色块与设施两条路径分开迁移，先色块后设施。
3. **`traffic-layer.ts`（~346 处）**：体量最大，建议先给 `sink` / `opts` / `subMap` 建接口，再逐分支收。
   它的 `draw()` 同时喂 SVG 与 canvas 两条路径，接口一立，两边的字段就都受约束了。
4. **`main.ts`（~495 处）**：最后做，因为它引用上面三块；等它们有类型后，`main.ts` 里大部分 `any` 会自己消失。

## 迁移时的一条经验

不要把 `any` 换成 `unknown` 了事。这些模块的报错绝大多数来自两个东西：
宿主对象（`ctx`）和绘图规格（`opts` / `sink`）。把这两个接口写在各自文件顶部，
一次性给 300 多处参数赋值，比逐行加断言快得多，也是真正有用的那层检查。
