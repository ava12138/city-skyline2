export interface CameraOptions {
  size?: number;
  minZoom?: number;
  maxZoom?: number;
  onChange?: () => void;
}

/**
 * Shared pan/zoom for the three map pages.  Kept deliberately small: a map
 * coordinate is 0..size on both axes; the stage is transformed as a whole.
 */
export class Camera {
  zoom = 1;
  panX = 0;
  panY = 0;
  readonly size: number;
  readonly minZoom: number;
  readonly maxZoom: number;
  private lastWidth = 0;
  private lastHeight = 0;
  /**
   * Cached viewport rect.  `toMap()` runs on every pointer move (and therefore
   * on every pan frame), so it must not call `getBoundingClientRect()`: reading
   * layout right after `apply()` wrote a transform forces a synchronous
   * style+layout pass over the whole 1600×1600 stage.  The rect only changes on
   * resize / rail collapse, which the observer below catches.
   */
  private rect = { left: 0, top: 0, width: 0, height: 0 };

  constructor(
    private readonly viewport: HTMLElement,
    private readonly stage: HTMLElement,
    private readonly options: CameraOptions = {}
  ) {
    this.size = options.size ?? 1600;
    this.minZoom = options.minZoom ?? 0.25;
    this.maxZoom = options.maxZoom ?? 4.2;
    this.lastWidth = this.viewport.clientWidth;
    this.lastHeight = this.viewport.clientHeight;
    this.measure();
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => this.measure()).observe(this.viewport);
    }
  }

  /** Refresh the cached viewport rect (called on resize, not per frame). */
  private measure(): void {
    const r = this.viewport.getBoundingClientRect();
    this.rect = { left: r.left, top: r.top, width: r.width, height: r.height };
  }

  /** Fallback for the very first frame, before CSS/ResizeObserver have run. */
  private ensureMeasured(): void {
    if (!this.rect.width || !this.rect.height) this.measure();
  }

  apply(): void {
    // No layout reads here: this runs on every pan frame, and `clientWidth`
    // right after the transform write would force a synchronous layout pass
    // over the whole 1600×1600 stage.  The ResizeObserver above keeps the
    // cached rect current instead.
    this.stage.style.transform = `translate(${this.panX}px,${this.panY}px) scale(${this.zoom})`;
    this.options.onChange?.();
  }

  /** Keep the map center and zoom when a rail collapses or the window resizes. */
  resize(): void {
    this.measure();
    const width = this.rect.width;
    const height = this.rect.height;
    if (!this.lastWidth || !this.lastHeight || (width === this.lastWidth && height === this.lastHeight)) {
      return;
    }
    const centerX = (this.lastWidth / 2 - this.panX) / this.zoom;
    const centerY = (this.lastHeight / 2 - this.panY) / this.zoom;
    this.panX = width / 2 - centerX * this.zoom;
    this.panY = height / 2 - centerY * this.zoom;
    this.lastWidth = width;
    this.lastHeight = height;
    this.apply();
  }

  fit(padding = 24): void {
    this.measure();
    const width = this.rect.width;
    const height = this.rect.height;
    const z = Math.min((width - padding * 2) / this.size, (height - padding * 2) / this.size);
    this.zoom = Math.max(this.minZoom, z);
    this.panX = (width - this.size * this.zoom) / 2;
    this.panY = (height - this.size * this.zoom) / 2;
    this.apply();
  }

  focusBox(x0: number, y0: number, x1: number, y1: number): void {
    this.measure();
    const width = this.rect.width;
    const height = this.rect.height;
    const z = Math.max(
      this.minZoom,
      Math.min(
        this.maxZoom,
        Math.min((width - 24) / Math.max(1, x1 - x0), (height - 24) / Math.max(1, y1 - y0))
      )
    );
    this.zoom = z;
    this.panX = width / 2 - ((x0 + x1) / 2) * z;
    this.panY = height / 2 - ((y0 + y1) / 2) * z;
    this.apply();
  }

  zoomAt(clientX: number, clientY: number, deltaY: number): void {
    this.ensureMeasured();
    const r = this.rect;
    const mx = clientX - r.left;
    const my = clientY - r.top;
    const next = Math.max(
      this.minZoom,
      Math.min(this.maxZoom, this.zoom * (deltaY < 0 ? 1.12 : 0.89))
    );
    this.panX = mx - ((mx - this.panX) / this.zoom) * next;
    this.panY = my - ((my - this.panY) / this.zoom) * next;
    this.zoom = next;
    this.apply();
  }

  beginPan(event: MouseEvent): void {
    if (event.button !== 0) return;
    const sx = event.clientX - this.panX;
    const sy = event.clientY - this.panY;
    this.viewport.classList.add("panning");
    const move = (ev: MouseEvent) => {
      this.panX = ev.clientX - sx;
      this.panY = ev.clientY - sy;
      this.apply();
    };
    const up = () => {
      this.viewport.classList.remove("panning");
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  toMap(clientX: number, clientY: number): { x: number; y: number } {
    // Same result as reading `stage.getBoundingClientRect()` (the stage is
    // translated by `pan` and scaled by `zoom`, origin 0 0), but with no layout
    // read — this is called on every pointer move.
    this.ensureMeasured();
    const r = this.rect;
    return {
      x: (clientX - r.left - this.panX) / this.zoom,
      y: (clientY - r.top - this.panY) / this.zoom,
    };
  }

  /** Map-space rectangle currently visible through the viewport, with padding. */
  visibleBounds(paddingPx = 10): { x0: number; y0: number; x1: number; y1: number } {
    // Cached size: this is called while a scene is being built (labels,
    // selection tags), i.e. right after DOM writes, where `clientWidth` would
    // force a synchronous layout.
    this.ensureMeasured();
    const pad = paddingPx / this.zoom;
    const left = -this.panX / this.zoom;
    const top = -this.panY / this.zoom;
    const right = (this.rect.width - this.panX) / this.zoom;
    const bottom = (this.rect.height - this.panY) / this.zoom;
    return {
      x0: Math.max(0, left + pad),
      y0: Math.max(0, top + pad),
      x1: Math.min(this.size, right - pad),
      y1: Math.min(this.size, bottom - pad),
    };
  }
}
