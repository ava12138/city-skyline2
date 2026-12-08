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
  /** Raw polygon vertices — traced with moveTo/lineTo (Path2D(d) string
   *  parsing cost ~130 ms/scene; direct tracing is ~1.5 ms). */
  coords: number[][];
  fill: string;
  /** Per-polygon fill-opacity (isNew ? 0.76 : 0.63) — same as the SVG attr. */
  fillAlpha: number;
  stroke: string;
  strokeWidth: number;
  zoneType: string;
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
  /** 主画布有效像素比（地图单位 → 设备像素），离屏层必须用同一比例。 */
  pixelRatio?: number;
  /** 画布覆盖的地图单位范围，默认 0..1600。 */
  size?: number;
  /** 结构缓存键（main 计算）；缺省则本帧不进 LRU。 */
  cacheKey?: string;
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

/* ── Stage 1: strategy underlay + land-use blocks ───────────────────────── */

/** parse a hex color once; returns [r,g,b] or null for exotic values. */
function rgbOf(hex: string): [number, number, number] | null {
  if (hex[0] !== "#") return null;
  const raw = hex.slice(1);
  const full = raw.length === 3 ? raw[0] + raw[0] + raw[1] + raw[1] + raw[2] + raw[2] : raw;
  if (full.length !== 6) return null;
  const n = parseInt(full, 16);
  if (Number.isNaN(n)) return null;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** rgba() string for canvas fill/stroke styles that arrive as CSS colors. */
function withAlpha(color: string, alpha: number): string {
  const rgb = rgbOf(color);
  if (!rgb) return color;
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${alpha})`;
}

function dashedPath(ctx: CanvasRenderingContext2D, dash: string): void {
  if (!dash) {
    ctx.setLineDash([]);
    return;
  }
  ctx.setLineDash(dash.split(/[\s,]+/).map(Number).filter((n) => Number.isFinite(n)));
}

function drawStrategy(ctx: CanvasRenderingContext2D, strategy: StrategyPaint | null): void {
  if (!strategy) return;
  if (strategy.playableRect) {
    const [x0, y0, x1, y1] = strategy.playableRect;
    ctx.lineWidth = 2;
    ctx.strokeStyle = "rgba(250,204,21,0.38)";
    dashedPath(ctx, "12 10");
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    ctx.setLineDash([]);
  }
  for (const p of strategy.polygons) {
    const path = new Path2D(p.path);
    ctx.globalAlpha = 1;
    ctx.fillStyle = withAlpha(p.fill, p.fillAlpha);
    ctx.fill(path, p.evenOdd ? "evenodd" : "nonzero");
    ctx.lineWidth = p.strokeWidth;
    ctx.strokeStyle = p.stroke;
    dashedPath(ctx, p.dash);
    ctx.stroke(path);
  }
  ctx.setLineDash([]);
  for (const d of strategy.dots) {
    ctx.beginPath();
    ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2);
    ctx.fillStyle = d.fill;
    ctx.fill();
    ctx.lineWidth = d.strokeWidth;
    ctx.strokeStyle = d.stroke;
    ctx.stroke();
  }
}

/**
 * Blocks live in a flat offscreen bitmap, because `g.block-layer opacity=…`
 * in SVG flattens the group first (shared borders composite at full alpha)
 * and only then multiplies the group alpha — per-element `globalAlpha`
 * compositing gives measurably different pixels (1:1 gate: 3.6% vs 0.0%).
 * Inside the bitmap every polygon paints fill→stroke in DOM order.
 *
 * Bitmaps are LRU-cached by a structural key (dataVersion|mode|phase|groups|
 * readMode|highlight|corridor|renderScale): a phase switch to a visited phase
 * is a pure blit (~0 ms), the slider / selection dim only change the blit
 * alpha, and only a true content change re-traces.  Zone spotlight is a
 * per-element alpha, so it paints uncached (sidebar hover, not a hot path).
 */
const MAX_CACHED = 3;
const bitmapCache = new Map<string, { canvas: HTMLCanvasElement | OffscreenCanvas; pr: number; size: number }>();

/** Drop cached bitmaps (dataVersion bump, renderer switch, resize). */
export function invalidateSceneCache(): void {
  bitmapCache.clear();
}

export function sceneCacheStats() {
  return { entries: bitmapCache.size, max: MAX_CACHED };
}

function getOffscreen(size: number, pr: number) {
  const canvas =
    typeof OffscreenCanvas !== "undefined"
      ? new OffscreenCanvas(size * pr, size * pr)
      : Object.assign(document.createElement("canvas"), { width: size * pr, height: size * pr });
  const ctx = canvas.getContext("2d") as CanvasRenderingContext2D | null;
  if (!ctx) return null;
  ctx.setTransform(pr, 0, 0, pr, 0, 0);
  return { canvas, ctx };
}

function traceBlocks(ctx: CanvasRenderingContext2D, spec: SceneSpec, spot: string): void {
  ctx.lineJoin = "round";
  for (const b of spec.blocks) {
    const elem = spot ? (b.zoneType === spot ? 1 : 0.08) : 1;
    if (elem <= 0.003) continue;
    const co = b.coords;
    if (!co || co.length < 3) continue;
    ctx.beginPath();
    ctx.moveTo(co[0][0], co[0][1]);
    for (let i = 1; i < co.length; i++) ctx.lineTo(co[i][0], co[i][1]);
    ctx.closePath();
    ctx.globalAlpha = elem * b.fillAlpha;
    ctx.fillStyle = b.fill;
    ctx.fill();
    ctx.globalAlpha = elem;
    ctx.strokeStyle = b.stroke;
    ctx.lineWidth = b.strokeWidth;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function paintBlockBitmap(ctx: CanvasRenderingContext2D, spec: SceneSpec, view: SceneView, opts: SceneDrawOptions): void {
  if (!spec.blocks.length) return;
  const size = opts.size || 1600;
  const pr = (opts.pixelRatio || 1) * (opts.scale || 1);
  const layer = (view.canvasOpacity ? view.canvasOpacity.zones : spec.layerAlpha.zones) * (view.blockDim ? 0.42 : 1);
  if (layer <= 0.003) return;
  const spot = view.zoneSpotlight || "";
  const blit = (canvas: HTMLCanvasElement | OffscreenCanvas) => {
    ctx.save();
    ctx.globalAlpha = layer;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(canvas as CanvasImageSource, 0, 0, size, size);
    ctx.restore();
  };
  if (!opts.cacheKey || spot) {
    // 慢路径（侧栏聚光 / 无结构键）：临时离屏一次，不进 LRU。
    const off = getOffscreen(size, pr);
    if (!off) return;
    traceBlocks(off.ctx, spec, spot);
    blit(off.canvas);
    return;
  }
  const key = spot ? opts.cacheKey + "|spot:" + spot : opts.cacheKey;
  let entry = bitmapCache.get(key);
  if (!entry || entry.pr !== pr || entry.size !== size) {
    const off = getOffscreen(size, pr);
    if (!off) return;
    traceBlocks(off.ctx, spec, spot);
    entry = { canvas: off.canvas, pr, size };
    bitmapCache.set(key, entry);
    while (bitmapCache.size > MAX_CACHED) {
      const oldest = bitmapCache.keys().next().value as string;
      if (oldest === undefined) break;
      bitmapCache.delete(oldest);
    }
  } else {
    bitmapCache.delete(key);
    bitmapCache.set(key, entry);
  }
  blit(entry.canvas);
}

/** 空闲预热：把一个阶段的块位图预先画进 LRU（不 blit）。 */
export function warmBitmap(cacheKey: string, spec: SceneSpec, opts: SceneDrawOptions = {}): void {
  if (!cacheKey || !spec.blocks.length) return;
  const size = opts.size || 1600;
  const pr = (opts.pixelRatio || 1) * (opts.scale || 1);
  if (bitmapCache.has(cacheKey)) {
    bitmapCache.delete(cacheKey);
    bitmapCache.set(cacheKey, bitmapCache.get(cacheKey)!);
    return;
  }
  const off = getOffscreen(size, pr);
  if (!off) return;
  traceBlocks(off.ctx, spec, "");
  bitmapCache.set(cacheKey, { canvas: off.canvas, pr, size });
  while (bitmapCache.size > MAX_CACHED) {
    const oldest = bitmapCache.keys().next().value as string;
    if (oldest === undefined) break;
    bitmapCache.delete(oldest);
  }
}

export function hasBitmap(cacheKey: string): boolean {
  return bitmapCache.has(cacheKey);
}

/**
 * Paint one scene frame.  Caller owns the context transform (map units via
 * `ensureCanvasSize`); this function never reads the DOM or the camera.
 */
export function drawScene(
  ctx: CanvasRenderingContext2D,
  spec: SceneSpec,
  view: SceneView,
  opts: SceneDrawOptions = {}
): void {
  ctx.save();
  if (opts.scale && opts.scale !== 1) ctx.scale(opts.scale, opts.scale);
  if (opts.clip) {
    ctx.beginPath();
    ctx.rect(opts.clip[0], opts.clip[1], opts.clip[2], opts.clip[3]);
    ctx.clip();
  }
  drawStrategy(ctx, spec.strategy);
  paintBlockBitmap(ctx, spec, view, opts);
  ctx.restore();
}

export function emptySpec(): SceneSpec {
  return { strategy: null, blocks: [], lines: [], dots: [], layerAlpha: { zones: 1, traffic: 1 } };
}
