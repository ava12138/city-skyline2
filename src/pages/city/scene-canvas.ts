/**
 * Pure drawing module for the Canvas scene renderer
 * (docs/CITY_CANVAS_RENDER_GUIDE.md §4.1).
 *
 * Rules:
 * - no DOM structure changes, no event handlers, no camera reads;
 * - it only consumes "what to paint this frame" (`SceneSpec` + `SceneView`)
 *   that the layer modules computed during `collectScene()`;
 * - geometry/style decisions stay in `traffic-layer.ts` / `zoning-layer.ts`
 *   so the SVG renderer and the Canvas renderer can never drift apart
 *   (single source of truth — same code path decides what is drawn).
 *
 * Coordinate space: everything in 0..1600 map units.  The caller sets up the
 * context transform (`ensureCanvasSize` applies the devicePixelRatio scale);
 * `drawScene` never touches it.
 */

export interface StrategyPaint {
  /** 可玩范围虚线框 [x0, y0, x1, y1]，或 null。 */
  playableRect: [number, number, number, number] | null;
  polygons: Array<{
    path: string;
    fill: string;
    fillAlpha: number;
    stroke: string;
    strokeWidth: number;
    dash: string;
    evenOdd: boolean;
  }>;
  dots: Array<{ x: number; y: number; r: number; fill: string; stroke: string; strokeWidth: number }>;
}

export interface BlockPaint {
  /** Path2D source: "M x y L ... Z" built from the cached block points. */
  path: string;
  fill: string;
  /** Per-polygon fill-opacity (isNew ? 0.76 : 0.63) — same as the SVG attr. */
  fillAlpha: number;
  stroke: string;
  strokeWidth: number;
  zoneType: string;
  /** transport_site blocks keep the dark casing in the SVG markup. */
}

export interface LinePaint {
  path: string;
  stroke: string;
  width: number;
  dash: string;
  /** Dark casing drawn under the line (bridge / highway / runway). */
  outline: string | null;
  outlineWidth: number;
  /** Feature identity + paint-level flags so `drawScene` can reproduce the
   *  CSS dim/glow cascade without the layers recomputing anything. */
  id: string;
  isContext: boolean;
  isReserve: boolean;
  shoreLinked: boolean;
  corridorMatch: boolean;
  glow: string | null;
}

export interface DotPaint {
  x: number;
  y: number;
  r: number;
  fill: string;
  stroke: string;
  strokeWidth: number;
  id: string;
  isContext: boolean;
  isReserve: boolean;
  shoreLinked: boolean;
  corridorMatch: boolean;
  glow: string | null;
}

export interface SceneSpec {
  strategy: StrategyPaint | null;
  blocks: BlockPaint[];
  lines: LinePaint[];
  dots: DotPaint[];
  /** Layer-group alphas taken from the SVG group opacity attributes. */
  layerAlpha: { zones: number; traffic: number };
}

export interface SceneView {
  /** Selection dimming mirrors style.css rules L373–381 (later wins). */
  selectedKind?: string | null;
  selectedId?: string | null;
  selectedShoreId?: string | null;
  corridorCode?: string | null;
  readMode?: "skeleton" | "full";
  highlightReserve?: boolean;
  highlightShore?: boolean;
  /** 侧栏悬停某用地类型时的聚光（对应 .zone-focus）。 */
  zoneSpotlight?: string | null;
  /** 用地整体压暗（zoning 选中时 block 层 × 0.42，对应 syncZoningDim）。 */
  blockDim?: boolean;
  /** 不透明度滑杆实时值（0..1，已含模式乘数）。 */
  canvasOpacity?: { zones: number; traffic: number };
}

export interface SceneDrawOptions {
  /** 导出时 >1：按大图重画，比栅格化 SVG 清晰。 */
  scale?: number;
  /** 导出/分屏只画一块：[x0, y0, w, h]，地图单位。 */
  clip?: [number, number, number, number];
}

/** Size the backing store for `dpr` and install the map-unit transform. */
export function ensureCanvasSize(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  size = 1600,
  dpr = Math.min(window.devicePixelRatio || 1, 2)
): void {
  const w = Math.round(size * dpr);
  if (canvas.width !== w || canvas.height !== w) {
    canvas.width = w;
    canvas.height = w;
  }
  canvas.style.width = `${size}px`;
  canvas.style.height = `${size}px`;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

/** Stage 0 shell: the canvas is wired up but takes over nothing yet.
 *  Only a hairline frame is drawn so `?renderer=canvas` is visibly alive. */
export function drawSceneShellFrame(ctx: CanvasRenderingContext2D, size = 1600): void {
  ctx.save();
  ctx.lineWidth = 2;
  ctx.strokeStyle = "rgba(148,163,184,0.35)";
  ctx.strokeRect(1, 1, size - 2, size - 2);
  ctx.restore();
}
