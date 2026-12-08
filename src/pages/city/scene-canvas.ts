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
  /** Raw polyline vertices (moveTo/lineTo — no Path2D string parsing). */
  coords: number[][];
  stroke: string;
  width: number;
  dash: string;
  /** Dark casing drawn under the line (bridge / highway / runway).  The SVG
   *  casing carries no .feat-shape class, so CSS dims never touch it. */
  outline: string | null;
  outlineWidth: number;
  /** Feature identity + the flags the CSS cascade keys on.  Selection state
   *  is NOT here (select changes do not re-run the layers' draw()): the trace
   *  resolves it live from SceneView. */
  id: string;
  isContext: boolean;
  isReserve: boolean;
  shoreLinked: boolean;
  corridorMatch: boolean;
  /** For the has-shore-selection / linked restyles. */
  linkedShoreId: string | null;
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
  linkedShoreId: string | null;
  /** Stop dots have no .feat-shape class: never dimmed, never restyled. */
  plain?: boolean;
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
  /** 线网层结构键（readMode/highlight/phaseOnly/…；选中态走临时层不缓存）。 */
  trafficCacheKey?: string;
  /** 策略层键（dataVersion|mode|showStrat）。 */
  strategyCacheKey?: string;
}

/** 策略层与阶段无关（不随 phase 变化），用独立固定位图，不占 LRU 名额。 */
let strategyLayer: { key: string; pr: number; canvas: HTMLCanvasElement | OffscreenCanvas } | null = null;

function paintStrategy(ctx: CanvasRenderingContext2D, spec: SceneSpec, opts: SceneDrawOptions): void {
  if (!spec.strategy || !opts.strategyCacheKey) {
    if (spec.strategy) traceStrategy(ctx, spec.strategy);
    return;
  }
  const size = opts.size || 1600;
  const pr = effPr(size, (opts.pixelRatio || 1) * (opts.scale || 1));
  if (!strategyLayer || strategyLayer.key !== opts.strategyCacheKey || strategyLayer.pr !== pr) {
    const off = getOffscreen(size, pr);
    if (!off) return;
    traceStrategy(off.ctx, spec.strategy);
    strategyLayer = { key: opts.strategyCacheKey, pr, canvas: off.canvas };
  }
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(strategyLayer.canvas as CanvasImageSource, 0, 0, size, size);
  ctx.restore();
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

function traceStrategy(ctx: CanvasRenderingContext2D, strategy: StrategyPaint): void {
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
/**
 * Memory budget (guide §4.2/§9#5): 1600² × dpr1 RGBA ≈ 10 MB per layer
 * bitmap.  Keep blocks+traffic LRU plus the persistent strategy bitmap within
 * ~40 MB at DPR 1; shrink the entry count automatically at DPR 2.
 */
const MEMORY_BUDGET = 42 * 1024 * 1024;
let cacheHits = 0;
let cacheMisses = 0;
let cacheTraces = 0;

function maxCachedLayers(size: number, pr: number): number {
  const bytesPer = size * pr * size * pr * 4;
  return Math.max(2, Math.floor(MEMORY_BUDGET / bytesPer));
}

/** 高分屏下位图降回 1×：缓存的是地图单位的扁平层，2× 会让单层到 40 MB。 */
function effPr(size: number, pr: number): number {
  return size * pr * size * pr * 4 > 16 * 1024 * 1024 ? 1 : pr;
}
const bitmapCache = new Map<string, { canvas: HTMLCanvasElement | OffscreenCanvas; pr: number; size: number }>();

/** Drop cached bitmaps (dataVersion bump, renderer switch, resize). */
export function invalidateSceneCache(): void {
  bitmapCache.clear();
  strategyLayer = null;
}

export function sceneCacheStats() {
  return {
    entries: bitmapCache.size,
    hits: cacheHits,
    misses: cacheMisses,
    traces: cacheTraces,
    max: bitmapCache.size,
  };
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

/** Generic flat offscreen layer with LRU by structural key. */
function paintLayerBitmap(
  ctx: CanvasRenderingContext2D,
  cacheKey: string | undefined,
  layer: number,
  size: number,
  pr: number,
  trace: (c: CanvasRenderingContext2D) => void
): void {
  if (layer <= 0.003) return;
  const blit = (canvas: HTMLCanvasElement | OffscreenCanvas) => {
    ctx.save();
    ctx.globalAlpha = layer;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(canvas as CanvasImageSource, 0, 0, size, size);
    ctx.restore();
  };
  if (!cacheKey) {
    const off = getOffscreen(size, pr);
    if (!off) return;
    trace(off.ctx);
    blit(off.canvas);
    return;
  }
  let entry = bitmapCache.get(cacheKey);
  if (!entry || entry.pr !== pr || entry.size !== size) {
    cacheMisses += 1;
    cacheTraces += 1;
    const off = getOffscreen(size, pr);
    if (!off) return;
    trace(off.ctx);
    entry = { canvas: off.canvas, pr, size };
    bitmapCache.set(cacheKey, entry);
    const cap = maxCachedLayers(size, pr);
    while (bitmapCache.size > cap) {
      const oldest = bitmapCache.keys().next().value as string;
      if (oldest === undefined) break;
      bitmapCache.delete(oldest);
    }
  } else {
    cacheHits += 1;
    bitmapCache.delete(cacheKey);
    bitmapCache.set(cacheKey, entry);
  }
  blit(entry.canvas);
}

/**
 * Trace blocks in style-runs: consecutive same-style polygons share ONE
 * beginPath…fill+stroke (canvas paths hold many subpaths).  Within a run
 * every polygon has the same fill and (for non-transport types) the stroke
 * IS the fill, so re-composition order is invisible; across runs DOM order is
 * preserved.  1600² per-polygon tracing costs ~60-90 ms of software raster;
 * runs cut most of the call overhead.
 */
function traceBlocks(ctx: CanvasRenderingContext2D, spec: SceneSpec, spot: string): void {
  ctx.lineJoin = "round";
  let open = false;
  let key = "";
  let cur: BlockPaint | null = null;
  const flush = () => {
    if (!open || !cur) {
      open = false;
      cur = null;
      return;
    }
    const elem = spot ? (cur.zoneType === spot ? 1 : 0.08) : 1;
    if (elem > 0.003) {
      ctx.globalAlpha = elem * cur.fillAlpha;
      ctx.fillStyle = cur.fill;
      ctx.fill();
      ctx.globalAlpha = elem;
      ctx.strokeStyle = cur.stroke;
      ctx.lineWidth = cur.strokeWidth;
      ctx.stroke();
    }
    open = false;
    cur = null;
  };
  for (const b of spec.blocks) {
    if (!b.coords || b.coords.length < 3) continue;
    const bk = b.fill + "|" + b.stroke + "|" + b.strokeWidth + "|" + b.fillAlpha + "|" + b.zoneType;
    if (bk !== key) flush();
    key = bk;
    if (!open) {
      ctx.beginPath();
      open = true;
      cur = b;
    }
    const co = b.coords;
    ctx.moveTo(co[0][0], co[0][1]);
    for (let i = 1; i < co.length; i++) ctx.lineTo(co[i][0], co[i][1]);
    ctx.closePath();
  }
  flush();
  ctx.globalAlpha = 1;
}

/**
 * Per-feature dim cascade, replicating style.css L373–381 exactly: all rules
 * are `!important` with equal specificity, so the LAST matching line wins
 * (highlight-shore overrides corridor overrides has-selection …).
 * Selection-driven dims (has-selection / has-shore-selection / has-corridor)
 * are baked too — the traffic bitmap key carries the selection signature.
 */
function trafficAlpha(l: { id: string; isContext: boolean; isReserve: boolean; shoreLinked: boolean; corridorMatch: boolean }, view: SceneView): number {
  let a = 1;
  if (view.selectedKind === "feature" && l.id !== view.selectedId && !l.shoreLinked) a = 0.32;
  if (view.selectedKind === "shore" && !l.shoreLinked) a = 0.24;
  if (view.corridorCode && !l.corridorMatch && !l.shoreLinked) a = 0.16;
  if (view.readMode === "skeleton" && l.isContext && l.id !== view.selectedId && !l.shoreLinked) a = 0.16;
  if (view.highlightReserve && !l.isReserve) a = 0.18;
  if (view.highlightShore && !l.shoreLinked) a = 0.18;
  return a;
}

/**
 * Trace lines/dots in style-runs: consecutive same-style polylines share one
 * path + stroke (casing first, then the main stroke, exactly the SVG markup
 * order per feature).  Cross-style adjacency keeps DOM order; the casing
 * style forces its own run, so bridge/highway casings never reorder against
 * differently-styled neighbours' fills.  Per-feature flags resolve via view
 * (selection is not baked into the spec).
 */
function traceTraffic(ctx: CanvasRenderingContext2D, spec: SceneSpec, view: SceneView): void {
  ctx.globalAlpha = 1;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  let key = "";
  let run: LinePaint | null = null;
  let rAlpha = 1;
  let rStroke = "";
  let rWidth = 0;
  let rDash = "";
  let rOutline: string | null = null;
  let rOutlineWidth = 0;
  let rSelected = false;
  const flush = () => {
    if (!run) return;
    if (rOutline) {
      ctx.setLineDash([]);
      ctx.globalAlpha = 1; // the SVG casing has no .feat-shape class: it never dims
      ctx.strokeStyle = rOutline;
      ctx.lineWidth = rOutlineWidth;
      ctx.stroke();
    }
    if (rAlpha > 0.003) {
      ctx.globalAlpha = rAlpha;
      ctx.strokeStyle = rStroke;
      ctx.lineWidth = rWidth;
      ctx.setLineDash(rDash ? rDash.split(/[\s,]+/).map(Number) : []);
      ctx.stroke();
    }
    run = null;
  };
  for (const l of spec.lines) {
    const co = l.coords;
    if (!co || co.length < 2) continue;
    const alpha = trafficAlpha(l, view);
    const selected = view.selectedKind === "feature" && l.id === view.selectedId;
    const linkedToShore = view.selectedKind === "shore" && !!view.selectedShoreId && l.linkedShoreId === view.selectedShoreId;
    const stroke = linkedToShore ? "#ffd166" : l.stroke;
    const width = selected ? l.width + 2.4 : linkedToShore ? l.width + 2 : l.width;
    const bk = stroke + "|" + width + "|" + l.dash + "|" + alpha.toFixed(3) + "|" + (l.outline || "x") + "|" + (l.outlineWidth || 0);
    if (bk !== key || rSelected !== selected) {
      flush();
      ctx.beginPath();
      key = bk;
      rAlpha = alpha;
      rStroke = stroke;
      rWidth = width;
      rDash = l.dash;
      rOutline = l.outline;
      rOutlineWidth = l.outlineWidth;
      rSelected = selected;
      run = l;
    }
    ctx.moveTo(co[0][0], co[0][1]);
    for (let i = 1; i < co.length; i++) ctx.lineTo(co[i][0], co[i][1]);
  }
  flush();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
  // dots: individual (few, cheap)
  for (const d of spec.dots) {
    const selected = !d.plain && view.selectedKind === "feature" && d.id === view.selectedId;
    const linkedToShore = !d.plain && view.selectedKind === "shore" && !!view.selectedShoreId && d.linkedShoreId === view.selectedShoreId;
    const alpha = d.plain ? 1 : trafficAlpha(d, view);
    if (alpha <= 0.003) continue;
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    ctx.arc(d.x, d.y, selected ? 10.5 : d.r, 0, Math.PI * 2);
    ctx.fillStyle = d.fill;
    ctx.fill();
    ctx.strokeStyle = selected ? "#fde047" : linkedToShore ? "#ffd166" : d.stroke;
    ctx.lineWidth = d.strokeWidth;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function paintBlockBitmap(ctx: CanvasRenderingContext2D, spec: SceneSpec, view: SceneView, opts: SceneDrawOptions): void {
  if (!spec.blocks.length) return;
  const size = opts.size || 1600;
  const pr = effPr(size, (opts.pixelRatio || 1) * (opts.scale || 1));
  const layer = (view.canvasOpacity ? view.canvasOpacity.zones : spec.layerAlpha.zones) * (view.blockDim ? 0.42 : 1);
  const spot = view.zoneSpotlight || "";
  paintLayerBitmap(ctx, spot ? "" : opts.cacheKey, layer, size, pr, (c) => traceBlocks(c, spec, spot));
}

function paintTrafficBitmap(ctx: CanvasRenderingContext2D, spec: SceneSpec, view: SceneView, opts: SceneDrawOptions): void {
  if (!spec.lines.length && !spec.dots.length) return;
  const size = opts.size || 1600;
  const pr = effPr(size, (opts.pixelRatio || 1) * (opts.scale || 1));
  const selected = view.selectedKind === "feature" || view.selectedKind === "shore" || !!view.corridorCode;
  if (selected) {
    // 选中态 dim 是临时状态（阶段切换通常先清选中）：临时离屏重 trace，
    // 不占用阶段位图的 LRU 名额。flatten 语义仍成立。
    paintLayerBitmap(ctx, undefined, spec.layerAlpha.traffic, size, pr, (c) => traceTraffic(c, spec, view));
    return;
  }
  paintLayerBitmap(ctx, opts.trafficCacheKey, spec.layerAlpha.traffic, size, pr, (c) => traceTraffic(c, spec, view));
}

/** 空闲预热：把某阶段的块 / 线网位图预先画进 LRU（不 blit）。 */
export function warmLayerBitmap(kind: "blocks" | "traffic", cacheKey: string, spec: SceneSpec, view: SceneView, opts: SceneDrawOptions = {}): void {
  const size = opts.size || 1600;
  const pr = effPr(size, (opts.pixelRatio || 1) * (opts.scale || 1));
  const content = kind === "blocks" ? spec.blocks.length : spec.lines.length + spec.dots.length;
  if (!cacheKey || !content) return;
  if (bitmapCache.has(cacheKey)) {
    const hit = bitmapCache.get(cacheKey)!;
    if (hit.pr === pr && hit.size === size) {
      cacheHits += 1;
      bitmapCache.delete(cacheKey);
      bitmapCache.set(cacheKey, hit);
      return;
    }
    bitmapCache.delete(cacheKey);
  }
  const off = getOffscreen(size, pr);
  if (!off) return;
  if (kind === "blocks") traceBlocks(off.ctx, spec, "");
  else traceTraffic(off.ctx, spec, view);
  cacheTraces += 1;
  bitmapCache.set(cacheKey, { canvas: off.canvas, pr, size });
  const cap = maxCachedLayers(size, pr);
  while (bitmapCache.size > cap) {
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
  if (spec.strategy) paintStrategy(ctx, spec, opts);
  paintBlockBitmap(ctx, spec, view, opts);
  paintTrafficBitmap(ctx, spec, view, opts);
  ctx.restore();
}

export function emptySpec(): SceneSpec {
  return { strategy: null, blocks: [], lines: [], dots: [], layerAlpha: { zones: 1, traffic: 1 } };
}

/**
 * Export path: paint the scene for `box` (map units) into an outW×outH pixel
 * target with NO stage-CSS scaling — the canvas re-traces at the requested
 * resolution, which is sharper than rasterizing the live SVG (guide §4.1).
 * Group flatten semantics are kept: strategy straight, blocks and traffic via
 * full-resolution temp layers blitted with their group alpha.
 */
export function paintSceneForExport(
  ctx: CanvasRenderingContext2D,
  spec: SceneSpec,
  view: SceneView,
  box: { x: number; y: number; w: number; h: number },
  target: { dx: number; dy: number; dw: number; dh: number },
  clip?: [number, number, number, number]
): void {
  const sx = target.dw / box.w;
  const sy = target.dh / box.h;
  const outW = target.dw;
  const outH = target.dh;
  ctx.save();
  ctx.setTransform(sx, 0, 0, sy, target.dx - box.x * sx, target.dy - box.y * sy);
  if (clip) {
    ctx.beginPath();
    ctx.rect(clip[0], clip[1], clip[2], clip[3]);
    ctx.clip();
  }
  if (spec.strategy) traceStrategy(ctx, spec.strategy);
  const paintFlat = (trace: (c: CanvasRenderingContext2D) => void, layer: number) => {
    if (layer <= 0.003) return;
    const off = document.createElement("canvas");
    off.width = Math.max(1, Math.round(outW));
    off.height = Math.max(1, Math.round(outH));
    const octx = off.getContext("2d") as CanvasRenderingContext2D | null;
    if (!octx) return;
    octx.setTransform(sx, 0, 0, sy, -box.x * sx, -box.y * sy);
    trace(octx);
    ctx.save();
    ctx.globalAlpha = layer;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, box.x, box.y, box.w, box.h);
    ctx.restore();
  };
  if (spec.blocks.length) {
    const layer = (view.canvasOpacity ? view.canvasOpacity.zones : spec.layerAlpha.zones) * (view.blockDim ? 0.42 : 1);
    paintFlat((c) => traceBlocks(c, spec, view.zoneSpotlight || ""), layer);
  }
  if (spec.lines.length || spec.dots.length) {
    paintFlat((c) => traceTraffic(c, spec, view), spec.layerAlpha.traffic);
  }
  ctx.restore();
}
