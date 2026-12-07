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
  }

  apply(): void {
    this.stage.style.transform = `translate(${this.panX}px,${this.panY}px) scale(${this.zoom})`;
    this.lastWidth = this.viewport.clientWidth;
    this.lastHeight = this.viewport.clientHeight;
    this.options.onChange?.();
  }

  /** Keep the map center and zoom when a rail collapses or the window resizes. */
  resize(): void {
    const width = this.viewport.clientWidth;
    const height = this.viewport.clientHeight;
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
    const z = Math.min(
      (this.viewport.clientWidth - padding * 2) / this.size,
      (this.viewport.clientHeight - padding * 2) / this.size
    );
    this.zoom = Math.max(this.minZoom, z);
    this.panX = (this.viewport.clientWidth - this.size * this.zoom) / 2;
    this.panY = (this.viewport.clientHeight - this.size * this.zoom) / 2;
    this.apply();
  }

  focusBox(x0: number, y0: number, x1: number, y1: number): void {
    const z = Math.max(
      this.minZoom,
      Math.min(
        this.maxZoom,
        Math.min(
          (this.viewport.clientWidth - 24) / Math.max(1, x1 - x0),
          (this.viewport.clientHeight - 24) / Math.max(1, y1 - y0)
        )
      )
    );
    this.zoom = z;
    this.panX = this.viewport.clientWidth / 2 - ((x0 + x1) / 2) * z;
    this.panY = this.viewport.clientHeight / 2 - ((y0 + y1) / 2) * z;
    this.apply();
  }

  zoomAt(clientX: number, clientY: number, deltaY: number): void {
    const r = this.viewport.getBoundingClientRect();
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
    const r = this.stage.getBoundingClientRect();
    return {
      x: ((clientX - r.left) / r.width) * this.size,
      y: ((clientY - r.top) / r.height) * this.size,
    };
  }

  /** Map-space rectangle currently visible through the viewport, with padding. */
  visibleBounds(paddingPx = 10): { x0: number; y0: number; x1: number; y1: number } {
    const pad = paddingPx / this.zoom;
    const left = -this.panX / this.zoom;
    const top = -this.panY / this.zoom;
    const right = (this.viewport.clientWidth - this.panX) / this.zoom;
    const bottom = (this.viewport.clientHeight - this.panY) / this.zoom;
    return {
      x0: Math.max(0, left + pad),
      y0: Math.max(0, top + pad),
      x1: Math.min(this.size, right - pad),
      y1: Math.min(this.size, bottom - pad),
    };
  }
}
