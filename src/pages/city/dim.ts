/**
 * 交通要素的压暗级联——**纯函数，唯一真值**（canvas 侧直接调用）。
 *
 * 为什么要单独一个模块：这套级联在 SVG 渲染器里是 style.css 那几条 `!important`
 * 规则，两条渲染路径各写一遍必然漂移（`visual:canvas` 门禁就是用来抓这个的）。
 * 把它挪成纯函数后，级联本身可以被 ui_logic 单测钉住，csv/css 只需保持同样的
 * "后写的规则覆盖前面的" 顺序即可。
 *
 * 顺序（后者覆盖前者，与 style.css 的行序一致）：
 * 1. 选中了某个要素 → 其余要素 0.32（岸线关联的豁免）
 * 2. 选中了某段岸线 → 非关联要素 0.24
 * 3. 走廊聚焦 → 不在走廊上的 0.16
 * 4. 骨架读法的底纹 → 0.16（v3.7：只跟细类走；岸线关联的在"岸线阅读态"下豁免）
 * 5. 预留聚焦 → 非预留 0.18
 * 6. 岸线聚焦 → 非关联 0.18
 */

/** 一个线/点要素参与压暗判定的字段（scene-canvas 的 LinePaint / DotPaint 子集）。 */
export interface DimSubject {
  id: string;
  /** layers.ts → isSkeletonContext()：骨架读法里的底纹。 */
  isContext: boolean;
  isReserve: boolean;
  /** 有陆侧岸线关联（linkedShoreId / shoreType）。 */
  shoreLinked: boolean;
  corridorMatch: boolean;
}

/** 当前帧的压暗上下文（canvasView() 计算的子集）。 */
export interface DimView {
  /** SceneView 里是宽松的 string，这里只跟 "feature" / "shore" 比较，不做穷举。 */
  selectedKind?: string | null;
  selectedId?: string | null;
  corridorCode?: string | null;
  readMode?: "skeleton" | "full";
  highlightReserve?: boolean;
  highlightShore?: boolean;
}

/** 某条线/点此刻的不透明度；1 = 全彩。 */
export function trafficAlpha(l: DimSubject, view: DimView): number {
  let a = 1;
  if (view.selectedKind === "feature" && l.id !== view.selectedId && !l.shoreLinked) a = 0.32;
  if (view.selectedKind === "shore" && !l.shoreLinked) a = 0.24;
  if (view.corridorCode && !l.corridorMatch && !l.shoreLinked) a = 0.16;
  if (view.readMode === "skeleton" && l.isContext && l.id !== view.selectedId && (!l.shoreLinked || !view.highlightShore)) a = 0.16;
  if (view.highlightReserve && !l.isReserve) a = 0.18;
  if (view.highlightShore && !l.shoreLinked) a = 0.18;
  return a;
}
