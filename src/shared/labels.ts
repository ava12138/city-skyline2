/** Map label placement: priority + simple collision avoidance + visible-bounds guard. */
import { svgEl } from "./dom";

export interface LabelCandidate {
  x: number;
  y: number;
  text: string;
  cls: string;
  priority: number;
  force?: boolean;
}

export interface MapBounds {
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

/**
 * Append labels to an SVG in priority order.  Higher priority wins the space;
 * forced (selected) labels are placed even when they collide.  With `bounds`,
 * labels that would leave the currently visible map are skipped or clamped.
 */
export function appendPriorityLabels(
  svg: any,
  candidates: LabelCandidate[],
  opts: { charWidth?: number; height?: number; bounds?: MapBounds } = {}
): number {
  const charWidth = opts.charWidth ?? 8;
  const height = opts.height ?? 14;
  const bounds: MapBounds = opts.bounds ?? {
    x0: MAP_EDGE,
    y0: MAP_EDGE,
    x1: 1600 - MAP_EDGE,
    y1: 1600 - MAP_EDGE,
  };
  const boxes: Box[] = [];
  let placed = 0;

  const ordered = [...candidates].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return Number(!!b.force) - Number(!!a.force);
  });

  for (const c of ordered) {
    if (!c.text) continue;
    const width = Math.max(20, c.text.length * charWidth + 6);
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

    const box: Box = { x0: x - width / 2, y0: y - height / 2, x1: x + width / 2, y1: y + height / 2 };
    const hit = boxes.some(
      (b) => !(box.x1 < b.x0 || box.x0 > b.x1 || box.y1 < b.y0 || box.y0 > b.y1)
    );
    if (hit && !c.force) continue;

    const text = svgEl("text", { x: Math.round(x), y: Math.round(y), class: c.cls });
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
  const fs = zoom < 0.7 ? 21 : 17;
  const charWidth = fs * 0.95;
  const short = text.length > 24 ? text.slice(0, 24) + "…" : text;
  const width = Math.min(340, Math.max(90, short.length * charWidth + 18));
  const height = fs + 12;

  let tx = x + 26;
  let ty = y - height - 26;
  if (tx + width > bounds.x1) tx = x - width - 26;
  tx = Math.min(bounds.x1 - width, Math.max(bounds.x0, tx));
  ty = Math.min(bounds.y1 - height, Math.max(bounds.y0, ty));

  svg.appendChild(
    svgEl("line", {
      x1: tx + Math.min(width / 2, 28),
      y1: ty + height,
      x2: x,
      y2: y,
      class: "sel-tag-line",
    })
  );
  svg.appendChild(
    svgEl("rect", {
      x: tx,
      y: ty,
      width,
      height,
      class: "sel-tag-bg",
    })
  );
  const t = svgEl("text", {
    x: tx + 9,
    y: ty + height / 2,
    class: "sel-tag-text",
    "font-size": fs,
  });
  t.textContent = short;
  svg.appendChild(t);
}
