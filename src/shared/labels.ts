/** Map label placement: priority + simple collision avoidance + visible-bounds guard. */
import { svgEl } from "./dom";

export interface LabelCandidate {
  x: number;
  y: number;
  text: string;
  cls: string;
  priority: number;
  force?: boolean;
  /** Optional map-unit font size. Use 12 / camera.zoom for constant screen size. */
  fontSize?: number;
}

export interface MapBounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** A map-space rectangle already taken by a badge / shield / marker. */
export interface LabelBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const MAP_EDGE = 8;
/** CJK / full-width glyphs are ~1em wide; Latin ~0.56em. */
const WIDE_GLYPH = /[\u2e80-\u9fff\u3000-\u303f\uff00-\uffef\u2014\u2018-\u201d]/;
const WIDE_UNIT = 1.5;

function textAdvance(text: string, em: number): number {
  let total = 0;
  for (const ch of text) total += WIDE_GLYPH.test(ch) ? em : em * 0.56;
  return total;
}

/**
 * Append labels to an SVG in priority order.  Higher priority wins the space;
 * forced (selected) labels are placed even when they collide.  With `bounds`,
 * labels that would leave the currently visible map are skipped or clamped.
 * `occupied` lets callers reserve rectangles that were drawn outside this
 * solver (route shields, metro shields, "预留" badges, gateway dots) so text
 * never lands on top of them.
 */
export function appendPriorityLabels(
  svg: any,
  candidates: LabelCandidate[],
  opts: { charWidth?: number; height?: number; bounds?: MapBounds; occupied?: LabelBox[] } = {}
): number {
  const charWidth = opts.charWidth ?? 8;
  const height = opts.height ?? 14;
  const bounds: MapBounds = opts.bounds ?? {
    x0: MAP_EDGE,
    y0: MAP_EDGE,
    x1: 1600 - MAP_EDGE,
    y1: 1600 - MAP_EDGE,
  };
  const boxes: Box[] = (opts.occupied || []).map((b) => ({ ...b }));
  let placed = 0;

  const ordered = [...candidates].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return Number(!!b.force) - Number(!!a.force);
  });

  for (const c of ordered) {
    if (!c.text) continue;
    const fs = c.fontSize && c.fontSize > 0 ? c.fontSize : 0;
    const em = fs ? fs : charWidth * WIDE_UNIT;
    const ch = fs ? Math.max(9, fs * 1.35) : height;
    const width = Math.max(20, textAdvance(c.text, em) + (fs ? 8 : 6));
    let x = c.x;
    let y = c.y;

    const outside =
      x - width / 2 < bounds.x0 ||
      x + width / 2 > bounds.x1 ||
      y < bounds.y0 ||
      y > bounds.y1;

    if (outside) {
      if (!c.force) continue;
      x = Math.min(bounds.x1 - width / 2, Math.max(bounds.x0 + width / 2, x));
      y = Math.min(bounds.y1, Math.max(bounds.y0, y));
    }

    // `y` is the text baseline, not the visual centre of the line box: reserve the
    // space the glyphs actually occupy so two labels never meet on a descendant.
    // The bottom is padded harder than the top: `getBBox()` of CJK glyphs extends
    // ~0.7em below the baseline, well past the nominal line box.
    const box: Box = { x0: x - width / 2, y0: y - ch * 0.8, x1: x + width / 2, y1: y + ch * 0.25 };
    // 呼吸量按字号走：注记是“屏幕恒定”的（用户单位 = 基准 / zoom），
    // 固定 2/2/7 用户单位在全景下相对就小了四倍，两行字会挤到一起去。
    const padScale = Math.max(1, charWidth / 8);
    const padX = 2 * padScale;
    const padTop = 2 * padScale;
    const padBottom = 7 * padScale;
    const hit = boxes.some(
      (b) =>
        !(
          box.x1 + padX < b.x0 ||
          box.x0 - padX > b.x1 ||
          box.y1 + padBottom < b.y0 ||
          box.y0 - padTop > b.y1
        )
    );
    if (hit && !c.force) continue;

    const text = svgEl("text", { x: Math.round(x), y: Math.round(y), class: c.cls });
    if (fs) text.style.fontSize = `${fs}px`;
    text.textContent = c.text;
    svg.appendChild(text);
    boxes.push(box);
    placed += 1;
  }

  return placed;
}

/**
 * A selected-object callout: opaque paper tag + leader line.  It is the one
 * element that uses accent + name together, so the edited object is findable
 * without reading the right rail.
 */
export function appendSelectionTag(
  svg: any,
  text: string,
  x: number,
  y: number,
  opts: { bounds?: MapBounds; zoom?: number } = {}
): void {
  const bounds = opts.bounds ?? { x0: 8, y0: 8, x1: 1592, y1: 1592 };
  const zoom = opts.zoom ?? 1;
  // Keep the callout at a constant screen size: 14px type, 380px max width.
  // Without the 1/zoom conversion the tag becomes enormous when zoomed in.
  const unit = 1 / Math.max(0.2, zoom);
  const fs = 14 * unit;
  const charWidth = fs * 0.95;
  const short = text.length > 26 ? text.slice(0, 26) + "…" : text;
  const width = Math.min(380 * unit, Math.max(90 * unit, short.length * charWidth + 18 * unit));
  const height = fs + 12 * unit;
  const gap = 26 * unit;

  let tx = x + gap;
  let ty = y - height - gap;
  if (tx + width > bounds.x1) tx = x - width - gap;
  tx = Math.min(bounds.x1 - width, Math.max(bounds.x0, tx));
  ty = Math.min(bounds.y1 - height, Math.max(bounds.y0, ty));

  const group = svgEl("g", { class: "sel-tag", "pointer-events": "none" });
  group.appendChild(
    svgEl("line", {
      x1: tx + Math.min(width / 2, 28 * unit),
      y1: ty + height,
      x2: x,
      y2: y,
      class: "sel-tag-line",
    })
  );
  group.appendChild(
    svgEl("rect", {
      x: tx,
      y: ty,
      width,
      height,
      class: "sel-tag-bg",
    })
  );
  const t = svgEl("text", {
    x: tx + 9 * unit,
    y: ty + height / 2,
    class: "sel-tag-text",
    "font-size": fs,
  });
  t.textContent = short;
  group.appendChild(t);
  svg.appendChild(group);
}
