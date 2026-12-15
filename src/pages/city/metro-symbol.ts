/**
 * Metro station symbol shared by the site layer (stations that have a zoning
 * facility) and the standalone station layer (stations without one).
 *
 * Apple-Maps-transit-like convention: a station is a **white roundel with the
 * line colour(s) on its ring**, not a filled dot.  An interchange gets one arc
 * per line, so 1/3/4 号线 can be read straight off the marker; bus/tram stops
 * stay small dots and never look like a subway station.
 */
import { svgEl } from "../../shared/dom";
import trafficPalette from "../../shared/traffic-palette.json";

export const METRO_LINE_COLORS = (trafficPalette.metroLines || {}) as Record<string, string>;

/** `TR_M1` / `TR_M2_N` → `M1` / `M2`; anything else → "". */
export function metroLineKeyOfRoute(routeId: string | null | undefined): string {
  const match = /^TR_M(\d+)/.exec(String(routeId || ""));
  return match ? `M${match[1]}` : "";
}

/** Unique, palette-ordered line keys (M1 … M4). */
export function orderMetroLines(keys: Array<string | null | undefined> | null | undefined): string[] {
  const clean = (keys || []).filter((key): key is string => typeof key === "string" && !!key);
  return [...new Set(clean)]
    .filter((key) => METRO_LINE_COLORS[key])
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Append one station symbol to `g`.
 * `r` is the disc radius (site layer passes its own 7.2 / 9.5 / 4.6 scale).
 */
export interface MetroRoundelOptions {
  x: number;
  y: number;
  r: number;
  lines?: Array<string | null | undefined>;
  selected?: boolean;
  overview?: boolean;
}

export function drawMetroRoundel(g: SVGElement, opts: MetroRoundelOptions): string[] {
  const { x, y, r, lines = [], selected = false, overview = false } = opts;
  const keys = orderMetroLines(lines);
  const colors = keys.length ? keys.map((key) => METRO_LINE_COLORS[key]) : ["#94a3b8"];
  const width = overview ? 1.3 : selected ? 2.8 : 2.2;

  // Dark hairline just outside the coloured ring: the white disc stays readable
  // on both the dark basemap and the lighter land-use fills.
  g.appendChild(
    svgEl("circle", {
      cx: x,
      cy: y,
      r: r + width / 2 + 0.7,
      fill: "none",
      stroke: "rgba(15,23,42,.55)",
      "stroke-width": 0.9,
      class: "metro-outline",
    })
  );
  g.appendChild(svgEl("circle", { cx: x, cy: y, r, fill: "#f8fafc", class: "metro-disc" }));
  if (colors.length === 1) {
    g.appendChild(
      svgEl("circle", {
        cx: x,
        cy: y,
        r,
        fill: "none",
        stroke: colors[0],
        "stroke-width": width,
        class: "metro-ring",
      })
    );
  } else {
    // One arc per line, starting at 12 o'clock.  Three or four colours still
    // read as “interchange” at 14px diameter.
    for (let i = 0; i < colors.length; i++) {
      const a0 = -Math.PI / 2 + (i * Math.PI * 2) / colors.length;
      const a1 = a0 + (Math.PI * 2) / colors.length;
      const x0 = (x + r * Math.cos(a0)).toFixed(2);
      const y0 = (y + r * Math.sin(a0)).toFixed(2);
      const x1 = (x + r * Math.cos(a1)).toFixed(2);
      const y1 = (y + r * Math.sin(a1)).toFixed(2);
      g.appendChild(
        svgEl("path", {
          d: `M ${x0} ${y0} A ${r} ${r} 0 0 1 ${x1} ${y1}`,
          fill: "none",
          stroke: colors[i],
          "stroke-width": width,
          "stroke-linecap": "butt",
          class: "metro-ring",
        })
      );
    }
  }
  if (selected) {
    g.appendChild(
      svgEl("circle", {
        cx: x,
        cy: y,
        r: r + 4.5,
        fill: "none",
        stroke: "#facc15",
        "stroke-width": 2.2,
        class: "metro-selected",
      })
    );
  }
  return keys;
}

/** “地铁 1/3/4 号线” */
export function metroLinesText(keys: Array<string | null | undefined>): string {
  return `地铁 ${orderMetroLines(keys)
    .map((key) => key.slice(1))
    .join("/")} 号线`;
}