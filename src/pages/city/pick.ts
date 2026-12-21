/**
 * 城市建设页的几何拾取引擎（纯函数，不碰 DOM）。
 *
 * 为什么不用 SVG 描边命中：fit 40% 时街坊路只有 0.5px、支路 1px、主干 1.4px；
 * 同一条走廊上还叠着 6 条电车 + 8 条 BRT + 24 条绿道（逐点都在某条道路 3px 内），
 * 而 SVG 谁在上面就点谁，于是"点不到下面那条"成了常态。
 * 所以拾取改成 **在点击位置做几何距离判定 + 按优先级排序 + 同址选单**：
 * DOM 只负责 hover 视觉与 tooltip，不再作为命中真值（elementFromPoint 对细线不可靠）。
 *
 * 本模块不读状态也不读 DOM：谁画了什么、画在哪，由各图层在 draw() 时把
 * PickTarget 交上来（已按模式 / 图层 / 阶段 / 骨架读法过滤过），这里只做
 * bbox 预筛、距离、排序、去重。
 */

export type PickShape = "line" | "point" | "area";

export type PickSelectionKind = "feature" | "shore" | "block" | "facility" | "obs-road";

export interface PickSelection {
  kind: PickSelectionKind;
  id: string;
  /** 合并站点带上被并入的交通点 id（见 main.ts siteSelection）。 */
  trafficIds?: string[];
}

/** 一个"可以被点到"的对象。由图层绘制时登记。 */
export interface PickTarget {
  kind: "feature" | "shore" | "block" | "facility" | "obs-road";
  /** 对象 id（要素 / 岸段 / 街区 / 设施）。 */
  id: string;
  name: string;
  subType?: string;
  /** 选单第二行用的分类名（"主干道" / "国铁" / "岸线" ...）。 */
  typeLabel?: string;
  phase: number;
  shape: PickShape;
  coords: Array<[number, number]>;
  /** 地图单位 bbox，缺省由 collectCandidates 现算。 */
  bbox?: [number, number, number, number];
  /** 越大越优先（同址时先出）。 */
  priority: number;
  /** 屏幕像素容差；缺省按形状取 LINE_TOL_PX / POINT_TOL_PX / AREA_TOL_PX。 */
  tolPx?: number;
  /** 命中后交给 setSelection 的实体。 */
  selection: PickSelection;
  /** hover 高亮用的 DOM 属性名与值。 */
  domAttr: string;
  domValue: string;
  /** 选单里的类型色块。 */
  color?: string;
}

export type PickHit = PickTarget & { bbox: [number, number, number, number]; distancePx: number };

export interface CollectOptions {
  /** 当前缩放；容差按屏幕像素换算成地图单位，缺省 1。 */
  zoom?: number;
  lineTolPx?: number;
  pointTolPx?: number;
  areaTolPx?: number;
  /** 最多返回多少个候选（选单显示前几个由调用方再截断）。 */
  limit?: number;
}

/** 按下到松开的位移超过它才算平移，否则算点击。 */
export const DRAG_THRESHOLD_PX = 4;
/** 折线命中半径（屏幕像素）。 */
export const LINE_TOL_PX = 8;
/** 点要素 / 立交 / 站点 / 设施命中半径（屏幕像素）。 */
export const POINT_TOL_PX = 12;
/** 面要素（街区）外扩容差（屏幕像素）。 */
export const AREA_TOL_PX = 6;

/**
 * 同址优先级，严格按表现层读法排序：
 * 设施/站点 > 立交 > 地铁 > 岸线 > 电车 > BRT > 铁路 > 水运 > 航空 >
 * 高速 > 快速 > 主干 > 绿道 > 支路 > 街坊路 > 公交/微循环 >
 * 骨架底纹（context，可点但不抢骨架）> 街区色块。
 * 同一优先级内按屏幕距离近者优先。
 */
export const PICK_PRIORITY = {
  facility: 1000,
  interchange: 950,
  metro: 900,
  shore: 870,
  tram: 850,
  brt: 800,
  rail: 750,
  water: 725,
  air: 710,
  highway: 700,
  express: 650,
  arterial: 600,
  greenway: 550,
  collector: 500,
  local: 450,
  bus: 400,
  microbus: 350,
  other: 300,
  /**
   * 骨架读法下的"底纹"（见 layers.ts → isSkeletonContext）：压到 0.16 的
   * 支路 / 公交 / 绿道仍然画在屏幕上，所以必须可点；但任何正式要素都在它之上，
   * 于是"点骨架永远先命中骨架，点空白处的底纹也能选到自己那一条"。
   */
  context: 220,
  block: 100,
} as const;

const SUBTYPE_PRIORITY: Record<string, number> = {
  road_interchange: PICK_PRIORITY.interchange,
  road_highway: PICK_PRIORITY.highway,
  road_express: PICK_PRIORITY.express,
  road_arterial: PICK_PRIORITY.arterial,
  road_greenway: PICK_PRIORITY.greenway,
  road_collector: PICK_PRIORITY.collector,
  road_local: PICK_PRIORITY.local,
  rail_intercity: PICK_PRIORITY.rail,
  rail_freight: PICK_PRIORITY.rail,
  transit_metro: PICK_PRIORITY.metro,
  transit_tram: PICK_PRIORITY.tram,
  transit_brt: PICK_PRIORITY.brt,
  transit_bus: PICK_PRIORITY.bus,
  transit_microbus: PICK_PRIORITY.microbus,
  air_runway: PICK_PRIORITY.air,
  air_corridor: PICK_PRIORITY.air,
  water_cargo: PICK_PRIORITY.water,
  water_cruise: PICK_PRIORITY.water,
  water_ferry: PICK_PRIORITY.water,
};

export function priorityOfSubType(subType: string | undefined | null): number {
  if (!subType) return PICK_PRIORITY.other;
  return SUBTYPE_PRIORITY[subType] ?? PICK_PRIORITY.other;
}

/**
 * 登记拾取目标时用的最终优先级。`context` = 骨架读法里的底纹要素：
 * 统一降到 PICK_PRIORITY.context，彼此之间仍按屏幕距离分先后。
 */
export function pickPriorityOf(subType: string | undefined | null, context = false): number {
  return context ? PICK_PRIORITY.context : priorityOfSubType(subType);
}

export function sameSelection(
  a: PickSelection | null | undefined,
  b: PickSelection | null | undefined
): boolean {
  if (!a || !b) return !a && !b;
  return a.kind === b.kind && a.id === b.id;
}

export function bboxOf(coords: Array<[number, number]>): [number, number, number, number] {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < coords.length; i++) {
    const p = coords[i];
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  if (!Number.isFinite(minX)) return [0, 0, 0, 0];
  return [minX, minY, maxX, maxY];
}

/** 点到线段距离的平方。 */
function segmentDistanceSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const qx = ax + t * dx - px;
  const qy = ay + t * dy - py;
  return qx * qx + qy * qy;
}

/** 折线最短距离（地图单位）；单点坐标时退化为点距离。 */
export function distanceToCoords(coords: Array<[number, number]>, x: number, y: number): number {
  if (!coords || !coords.length) return Infinity;
  if (coords.length === 1) return Math.hypot(coords[0][0] - x, coords[0][1] - y);
  let best = Infinity;
  for (let i = 0; i < coords.length - 1; i++) {
    const d2 = segmentDistanceSq(x, y, coords[i][0], coords[i][1], coords[i + 1][0], coords[i + 1][1]);
    if (d2 < best) best = d2;
  }
  return Math.sqrt(best);
}

/** 偶奇规则点在环内判定（街区只有一圈顶点）。 */
export function ringContains(coords: Array<[number, number]>, x: number, y: number): boolean {
  if (!coords || coords.length < 3) return false;
  let inside = false;
  for (let i = 0, j = coords.length - 1; i < coords.length; j = i++) {
    const xi = coords[i][0];
    const yi = coords[i][1];
    const xj = coords[j][0];
    const yj = coords[j][1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** 折线 / 点 / 环的中点，用于"同址要素"列表的检索锚点。 */
export function midpointOfCoords(coords: Array<[number, number]>): [number, number] | null {
  if (!coords || !coords.length) return null;
  const p = coords[Math.floor(coords.length / 2)];
  return [p[0], p[1]];
}

function toleranceOf(target: PickTarget, options: CollectOptions): number {
  const zoom = options.zoom && options.zoom > 0 ? options.zoom : 1;
  const px =
    target.tolPx ??
    (target.shape === "line"
      ? options.lineTolPx ?? LINE_TOL_PX
      : target.shape === "point"
        ? options.pointTolPx ?? POINT_TOL_PX
        : options.areaTolPx ?? AREA_TOL_PX);
  return px / zoom;
}

/**
 * 收集点击位（地图坐标）附近的候选，按优先级 → 距离排序后返回。
 * 只做几何，不判断"该不该画"：调用方交上来的 target 已经是当前场景里的对象。
 */
export function collectCandidates(
  targets: PickTarget[],
  x: number,
  y: number,
  options: CollectOptions = {}
): PickHit[] {
  const zoom = options.zoom && options.zoom > 0 ? options.zoom : 1;
  const hits: PickHit[] = [];
  for (const target of targets) {
    const coords = target.coords;
    if (!coords || !coords.length) continue;
    const tol = toleranceOf(target, options);
    const bbox = target.bbox ?? bboxOf(coords);
    if (x < bbox[0] - tol || x > bbox[2] + tol || y < bbox[1] - tol || y > bbox[3] + tol) continue;
    const distance =
      target.shape === "area" && ringContains(coords, x, y) ? 0 : distanceToCoords(coords, x, y);
    if (distance > tol) continue;
    hits.push({ ...target, bbox, distancePx: distance * zoom });
  }
  hits.sort((a, b) => b.priority - a.priority || a.distancePx - b.distancePx);
  // 同一个实体只留一条（例如独立地铁站与它所在的地铁线会落到同一个 selection）。
  const seen = new Set<string>();
  const unique: PickHit[] = [];
  for (const hit of hits) {
    const key = hit.selection.kind + ":" + hit.selection.id;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(hit);
    if (options.limit && unique.length >= options.limit) break;
  }
  return unique;
}
