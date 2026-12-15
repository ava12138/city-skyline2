import type { Camera } from "./camera";

/** One entry of the printed sheet legend (name + swatch colour). */
export interface ExportLegendItem {
  label: string;
  color: string;
}

export interface FullMapExportOptions {
  svg: SVGSVGElement;
  baseImage: HTMLImageElement;
  /** File name without the version/phase suffix, e.g. "xuantong-traffic-map.png". */
  fileName: string;
  opacity?: number;
  statusEl?: HTMLElement | null;
  /**
   * Canvas-renderer hook: paints the scene (blocks/roads/strategy) straight
   * into the export bitmap at export resolution, before the SVG overlay is
   * rasterized on top.  Omitted (= SVG renderer) → the SVG clone carries
   * everything, as before.
   */
  scenePaint?: (ctx: CanvasRenderingContext2D, box: { x: number; y: number; w: number; h: number }, target: { dx: number; dy: number; dw: number; dh: number }) => void;
}

export interface ViewSheetOptions {
  title: string;
  subtitle?: string;
  /** Right side of the header band. Never prints a build id or version. */
  headerRight?: string;
  svg: SVGSVGElement;
  camera: Camera;
  baseImage: HTMLImageElement;
  legend: ExportLegendItem[];
  footerRight: string;
  /** File name without extension, e.g. "xuantong-traffic-view". */
  baseName: string;
  opacity?: number;
  statusEl?: HTMLElement | null;
  /** Canvas-renderer hook; see FullMapExportOptions.scenePaint. */
  scenePaint?: (ctx: CanvasRenderingContext2D, box: { x: number; y: number; w: number; h: number }, target: { dx: number; dy: number; dw: number; dh: number }) => void;
}

const MAP_SIZE = 1600;
const SHEET_WIDTH = 1600;
const PAPER = "#f3ecdf";
const INK = "#1f2a26";
const MUTED = "#5d5548";
const SANS = '"Microsoft YaHei","Noto Sans SC","PingFang SC",sans-serif';
const PDF_SCALE = 1.6;
const PDF_MAX_PIXELS = 11_000_000;

/** Presentation properties copied from the live SVG so the sheet never depends on page CSS. */
const BAKED_PROPERTIES = [
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-opacity",
  "stroke-width",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "opacity",
  "visibility",
  "display",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "letter-spacing",
  "text-anchor",
  "dominant-baseline",
  "paint-order",
  "filter",
];

function setStatus(el: HTMLElement | null | undefined, text: string): void {
  if (!el) return;
  el.textContent = text;
  el.classList.remove("save-error", "save-warn");
}

function ascii(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** 把 "31.7px" 这类计算值按系数折回图纸单位；非 px / NaN 原样返回。 */
function scalePx(value: string, factor: number): string {
  const match = /^(-?[\d.]+)px$/.exec(value.trim());
  if (!match) return value;
  const next = Math.round(Number(match[1]) * factor * 100) / 100;
  return next + "px";
}

/** 屏幕上注记走 --lu = 1/zoom（恒定可读），图纸要的是基准字号，所以烘焙时乘回 zoom。 */
const TEXT_PROPERTIES = ["font-size", "stroke-width", "letter-spacing"];

function bakeStyle(source: SVGElement, target: SVGElement, textScale = 1): void {
  const style = getComputedStyle(source);
  const declarations: string[] = [];
  // 低倍隐藏的牌面（.zoom-gated）在图纸上照画：不烘焙它的 display。
  const gated = typeof source.matches === "function" && source.matches(".zoom-gated, .zoom-gated *");
  const isText = target.tagName === "text";
  for (const property of BAKED_PROPERTIES) {
    if (property === "display" && gated) continue;
    const raw = style.getPropertyValue(property);
    if (!raw) continue;
    const value = isText && textScale !== 1 && TEXT_PROPERTIES.includes(property) ? scalePx(raw, textScale) : raw;
    declarations.push(property + ":" + value);
  }
  target.setAttribute("style", declarations.join(";"));
}

/** Remove editing-only chrome before an export clone is rasterized. */
export function stripExportChrome(root: ParentNode): void {
  root.querySelectorAll(".vertex-handle,.mid-handle,.sel-tag-bg,.sel-tag-text,.sel-tag-line").forEach((el) => el.remove());
}

/**
 * Deep-clone the live map SVG with every computed paint/text property baked in
 * as inline style.  Without this the clone renders with the SVG defaults
 * (fill: black), which is what produced the black wedges along the coastlines:
 * the shoreline polylines are only un-filled by page CSS.
 */
function cloneWithBakedStyles(svg: SVGSVGElement): SVGSVGElement {
  const root = document.documentElement;
  const previousTheme = root.getAttribute("data-theme");
  // The exported sheet is always the light "planning paper" variant.
  root.setAttribute("data-theme", "light");
  const alreadyExporting = svg.classList.contains("is-exporting");
  svg.classList.add("is-exporting");
  try {
    const clone = svg.cloneNode(true) as SVGSVGElement;
    const sources = svg.querySelectorAll<SVGElement>("*");
    const targets = clone.querySelectorAll<SVGElement>("*");
    const count = Math.min(sources.length, targets.length);
    // applyLabelScale() 把当时的缩放写在 #svg-main 上，这里按它把注记折回图纸字号。
    const textScale = Math.max(0.05, Number(svg.dataset.zoom) || 1);
    for (let i = 0; i < count; i += 1) bakeStyle(sources[i], targets[i], textScale);
    // Export is a finished drawing, not an editing surface.
    stripExportChrome(clone);
    return clone;
  } finally {
    if (!alreadyExporting) svg.classList.remove("is-exporting");
    if (previousTheme === null) root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", previousTheme);
  }
}

async function rasterizeOverlay(
  svg: SVGSVGElement,
  viewBox: string,
  width: number,
  height: number
): Promise<HTMLImageElement> {
  const clone = cloneWithBakedStyles(svg);
  clone.setAttribute("viewBox", viewBox);
  clone.setAttribute("width", String(width));
  clone.setAttribute("height", String(height));
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.removeAttribute("class");
  clone.removeAttribute("style");
  const markup = new XMLSerializer().serializeToString(clone);
  const url = URL.createObjectURL(new Blob([markup], { type: "image/svg+xml;charset=utf-8" }));
  try {
    const image = new Image();
    image.decoding = "sync";
    image.src = url;
    await image.decode();
    return image;
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, type = "image/png", quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("canvas encoding failed"))),
      type,
      quality
    );
  });
}

interface SheetLayout {
  x0: number;
  y0: number;
  w: number;
  h: number;
  width: number;
  mapH: number;
  header: number;
  footer: number;
  scale: number;
}

function layoutSheet(camera: Camera, scale: number): SheetLayout {
  const bounds = camera.visibleBounds(0);
  const x0 = Math.max(0, Math.min(MAP_SIZE, bounds.x0));
  const y0 = Math.max(0, Math.min(MAP_SIZE, bounds.y0));
  const x1 = Math.max(x0 + 1, Math.min(MAP_SIZE, bounds.x1));
  const y1 = Math.max(y0 + 1, Math.min(MAP_SIZE, bounds.y1));
  const w = x1 - x0;
  const h = y1 - y0;
  const width = Math.round(SHEET_WIDTH * scale);
  const mapH = Math.max(360 * scale, Math.round((width * h) / w));
  return {
    x0,
    y0,
    w,
    h,
    width,
    mapH,
    header: Math.round(72 * scale),
    footer: Math.round(58 * scale),
    scale,
  };
}

function fitScale(baseScale: number, w: number, h: number): number {
  let scale = baseScale;
  for (let i = 0; i < 8; i += 1) {
    const width = SHEET_WIDTH * scale;
    const mapH = Math.max(360 * scale, Math.round((width * h) / w));
    if (width * (72 * scale + mapH + 58 * scale) <= PDF_MAX_PIXELS) break;
    scale *= 0.88;
  }
  return scale;
}

function drawSheetText(
  ctx: CanvasRenderingContext2D,
  options: ViewSheetOptions,
  layout: SheetLayout
): void {
  const s = layout.scale;
  const width = layout.width;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = INK;
  ctx.font = `700 ${Math.round(26 * s)}px ${SANS}`;
  ctx.fillText(options.title, 28 * s, 37 * s);
  ctx.fillStyle = MUTED;
  ctx.font = `${Math.round(12 * s)}px ${SANS}`;
  if (options.subtitle) ctx.fillText(options.subtitle, 28 * s, 58 * s);
  ctx.textAlign = "right";
  ctx.fillText(options.headerRight ?? "原始底图未加滤镜", width - 28 * s, 58 * s);
  ctx.textAlign = "left";

  const fy = layout.header + layout.mapH + 26 * s;
  ctx.font = `${Math.round(11 * s)}px ${SANS}`;
  let lx = 28 * s;
  for (const item of options.legend) {
    ctx.fillStyle = item.color;
    ctx.fillRect(lx, fy - 9 * s, 14 * s, 4 * s);
    ctx.fillStyle = MUTED;
    ctx.fillText(item.label, lx + 19 * s, fy);
    lx += Math.max(72, item.label.length * 12 + 30) * s;
  }
  ctx.textAlign = "right";
  ctx.fillStyle = MUTED;
  ctx.fillText(options.footerRight, width - 28 * s, fy);
  ctx.textAlign = "left";

  const scaleY = fy + 23 * s;
  const pxPerKm = width / layout.w / 0.01005;
  let km = 0.5;
  for (const candidate of [0.5, 1, 2, 5, 10]) {
    if (candidate * pxPerKm <= 240 * s) km = candidate;
  }
  const scalePx = km * pxPerKm;
  const sx = width - 28 * s - scalePx;
  ctx.strokeStyle = INK;
  ctx.lineWidth = 1.5 * s;
  ctx.beginPath();
  ctx.moveTo(sx, scaleY);
  ctx.lineTo(sx + scalePx, scaleY);
  ctx.moveTo(sx, scaleY - 4 * s);
  ctx.lineTo(sx, scaleY + 4 * s);
  ctx.moveTo(sx + scalePx, scaleY - 4 * s);
  ctx.lineTo(sx + scalePx, scaleY + 4 * s);
  ctx.stroke();
  ctx.fillStyle = MUTED;
  ctx.font = `${Math.round(11 * s)}px ${SANS}`;
  ctx.textAlign = "center";
  ctx.fillText(km + " km", sx + scalePx / 2, scaleY - 8 * s);
  ctx.textAlign = "left";
}

/** Build the printable sheet (header + camera view + legend/scale footer). */
export async function buildViewSheet(
  options: ViewSheetOptions,
  scale = 1
): Promise<HTMLCanvasElement> {
  if (document.fonts?.ready) await document.fonts.ready;
  const layout = layoutSheet(options.camera, scale);
  const canvas = document.createElement("canvas");
  canvas.width = layout.width;
  canvas.height = layout.header + layout.mapH + layout.footer;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas 2d context unavailable");

  ctx.fillStyle = PAPER;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(
    options.baseImage,
    layout.x0,
    layout.y0,
    layout.w,
    layout.h,
    0,
    layout.header,
    layout.width,
    layout.mapH
  );

  // Canvas renderer: the shape layers live in #scene-canvas, not the SVG, so
  // the scene must be painted into the sheet first (guide §4.4); the SVG
  // clone then adds labels / sites / shorelines on top.
  if (options.scenePaint) {
    options.scenePaint(ctx, { x: layout.x0, y: layout.y0, w: layout.w, h: layout.h }, { dx: 0, dy: layout.header, dw: layout.width, dh: layout.mapH });
  }

  const overlay = await rasterizeOverlay(
    options.svg,
    `${layout.x0} ${layout.y0} ${layout.w} ${layout.h}`,
    layout.width,
    layout.mapH
  );
  ctx.globalAlpha = options.opacity ?? 1;
  ctx.drawImage(overlay, 0, layout.header, layout.width, layout.mapH);
  ctx.globalAlpha = 1;

  drawSheetText(ctx, options, layout);
  return canvas;
}

/** Export the current camera rectangle as a PNG sheet. */
export async function exportCurrentViewPng(options: ViewSheetOptions): Promise<void> {
  setStatus(options.statusEl, "正在生成当前视图…");
  try {
    const canvas = await buildViewSheet(options, 1);
    const blob = await canvasToBlob(canvas, "image/png");
    downloadBlob(blob, options.baseName + ".png");
    setStatus(options.statusEl, "当前视图已导出 PNG");
  } catch (error) {
    console.error(error);
    setStatus(options.statusEl, "PNG 导出失败：" + errorMessage(error));
  }
}

/** Export the current camera rectangle as a print-ready PDF (A3, lossless raster). */
export async function exportCurrentViewPdf(options: ViewSheetOptions): Promise<void> {
  setStatus(options.statusEl, "正在生成视图 PDF…");
  try {
    if (document.fonts?.ready) await document.fonts.ready;
    const bounds = options.camera.visibleBounds(0);
    const w = Math.max(1, Math.min(MAP_SIZE, bounds.x1) - Math.max(0, Math.min(MAP_SIZE, bounds.x0)));
    const h = Math.max(1, Math.min(MAP_SIZE, bounds.y1) - Math.max(0, Math.min(MAP_SIZE, bounds.y0)));
    const canvas = await buildViewSheet(options, fitScale(PDF_SCALE, w, h));
    const title = options.title + (options.subtitle ? " · " + options.subtitle : "");
    const blob = await canvasToPdf(canvas, title);
    downloadBlob(blob, options.baseName + ".pdf");
    setStatus(options.statusEl, "当前视图已导出 PDF");
  } catch (error) {
    console.error(error);
    setStatus(options.statusEl, "PDF 导出失败：" + errorMessage(error));
  }
}

/** Export the full 1600×1600 map with the overlay baked the same way. */
export async function exportFullMapPng(options: FullMapExportOptions): Promise<void> {
  setStatus(options.statusEl, "正在导出全图…");
  try {
    if (document.fonts?.ready) await document.fonts.ready;
    const canvas = document.createElement("canvas");
    canvas.width = MAP_SIZE;
    canvas.height = MAP_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas 2d context unavailable");
    ctx.fillStyle = PAPER;
    ctx.fillRect(0, 0, MAP_SIZE, MAP_SIZE);
    ctx.drawImage(options.baseImage, 0, 0, MAP_SIZE, MAP_SIZE);
    if (options.scenePaint) {
      options.scenePaint(ctx, { x: 0, y: 0, w: MAP_SIZE, h: MAP_SIZE }, { dx: 0, dy: 0, dw: MAP_SIZE, dh: MAP_SIZE });
    }
    const overlay = await rasterizeOverlay(
      options.svg,
      `0 0 ${MAP_SIZE} ${MAP_SIZE}`,
      MAP_SIZE,
      MAP_SIZE
    );
    ctx.globalAlpha = options.opacity ?? 1;
    ctx.drawImage(overlay, 0, 0, MAP_SIZE, MAP_SIZE);
    ctx.globalAlpha = 1;
    const blob = await canvasToBlob(canvas, "image/png");
    downloadBlob(blob, options.fileName);
    setStatus(options.statusEl, "全图已导出 PNG");
  } catch (error) {
    console.error(error);
    setStatus(options.statusEl, "全图导出失败：" + errorMessage(error));
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/* ── PDF writing ─────────────────────────────────────────────────────── */

function extractRgb(canvas: HTMLCanvasElement): Uint8Array {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas 2d context unavailable");
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const rgb = new Uint8Array(canvas.width * canvas.height * 3);
  for (let i = 0, j = 0; i < data.length; i += 4) {
    rgb[j] = data[i];
    rgb[j + 1] = data[i + 1];
    rgb[j + 2] = data[i + 2];
    j += 3;
  }
  return rgb;
}

/** PNG "Up" row filter + zlib, so the Flate stream stays reasonably small. */
function upFilter(rgb: Uint8Array, width: number, height: number): Uint8Array {
  const stride = width * 3;
  const filtered = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    const outStart = y * (stride + 1);
    filtered[outStart] = 2;
    for (let x = 0; x < stride; x += 1) {
      const up = y > 0 ? rgb[rowStart - stride + x] : 0;
      filtered[outStart + 1 + x] = (rgb[rowStart + x] - up) & 0xff;
    }
  }
  return filtered;
}

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === "undefined") throw new Error("CompressionStream unavailable");
  const stream = new Blob([bytes as unknown as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function pdfText(value: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    bytes.push(code >> 8, code & 0xff);
  }
  let hex = "FEFF";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0").toUpperCase();
  return "<" + hex + ">";
}

const MM_TO_PT = 72 / 25.4;

interface PdfImage {
  width: number;
  height: number;
  data: Uint8Array;
  imageFilter: string;
  title: string;
}

function assemblePdf(image: PdfImage): Uint8Array {
  const { width, height, data, imageFilter, title } = image;
  const landscape = width >= height;
  const pageW = (landscape ? 420 : 297) * MM_TO_PT;
  const pageH = (landscape ? 297 : 420) * MM_TO_PT;
  const margin = 10 * MM_TO_PT;
  const fit = Math.min((pageW - margin * 2) / width, (pageH - margin * 2) / height);
  const drawW = width * fit;
  const drawH = height * fit;
  const drawX = (pageW - drawW) / 2;
  const drawY = (pageH - drawH) / 2;

  const content =
    "q\n" +
    drawW.toFixed(2) +
    " 0 0 " +
    drawH.toFixed(2) +
    " " +
    drawX.toFixed(2) +
    " " +
    drawY.toFixed(2) +
    " cm\n/Im0 Do\nQ\n";

  const stamp = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const creation =
    "D:" +
    stamp.getFullYear() +
    pad(stamp.getMonth() + 1) +
    pad(stamp.getDate()) +
    pad(stamp.getHours()) +
    pad(stamp.getMinutes()) +
    pad(stamp.getSeconds()) +
    "+08'00'";

  const imageBody = concat([
    ascii(
      "<< /Type /XObject /Subtype /Image /Width " +
        width +
        " /Height " +
        height +
        " /ColorSpace /DeviceRGB /BitsPerComponent 8 " +
        imageFilter +
        " /Length " +
        data.length +
        " >>\nstream\n"
    ),
    data,
    ascii("\nendstream"),
  ]);

  const bodies = [
    ascii("<< /Type /Catalog /Pages 2 0 R >>"),
    ascii("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
    ascii(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " +
        pageW.toFixed(2) +
        " " +
        pageH.toFixed(2) +
        "] /Resources << /XObject << /Im0 4 0 R >> /ProcSet [/PDF /ImageC] >> /Contents 5 0 R >>"
    ),
    imageBody,
    concat([ascii("<< /Length " + content.length + " >>\nstream\n"), ascii(content), ascii("endstream")]),
    ascii(
      "<< /Title " +
        pdfText(title) +
        " /Creator (Xuantong Planning Workbench) /Producer (Xuantong Export) /CreationDate (" +
        creation +
        ") >>"
    ),
  ];

  const header = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]);
  const chunks: Uint8Array[] = [header];
  const offsets: number[] = [];
  let cursor = header.length;
  bodies.forEach((body, index) => {
    const prefix = ascii(index + 1 + " 0 obj\n");
    const suffix = ascii("\nendobj\n");
    offsets.push(cursor);
    cursor += prefix.length + body.length + suffix.length;
    chunks.push(prefix, body, suffix);
  });

  const xrefOffset = cursor;
  let xref = "xref\n0 " + (bodies.length + 1) + "\n0000000000 65535 f \n";
  for (const offset of offsets) xref += String(offset).padStart(10, "0") + " 00000 n \n";
  xref +=
    "trailer\n<< /Size " +
    (bodies.length + 1) +
    " /Root 1 0 R /Info 6 0 R >>\nstartxref\n" +
    xrefOffset +
    "\n%%EOF\n";
  chunks.push(ascii(xref));

  return concat(chunks);
}

/** Lossless RGB → single-page A3 PDF bytes. Exported so the encoder can be tested headlessly. */
export async function buildPdfFromRgb(
  rgb: Uint8Array,
  width: number,
  height: number,
  title: string
): Promise<Uint8Array> {
  const data = await deflate(upFilter(rgb, width, height));
  return assemblePdf({
    width,
    height,
    data,
    imageFilter:
      "/Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns " +
      width +
      " >>",
    title,
  });
}

async function canvasToPdf(canvas: HTMLCanvasElement, title: string): Promise<Blob> {
  try {
    const bytes = await buildPdfFromRgb(extractRgb(canvas), canvas.width, canvas.height, title);
    return new Blob([bytes as unknown as BlobPart], { type: "application/pdf" });
  } catch {
    const jpeg = await canvasToBlob(canvas, "image/jpeg", 0.94);
    const data = new Uint8Array(await jpeg.arrayBuffer());
    const bytes = assemblePdf({
      width: canvas.width,
      height: canvas.height,
      data,
      imageFilter: "/Filter /DCTDecode",
      title,
    });
    return new Blob([bytes as unknown as BlobPart], { type: "application/pdf" });
  }
}
