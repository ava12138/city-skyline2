import type { Coord, Feature } from "../../shared/types";

export interface AiContextSelection {
  id: string;
  kind: string;
  dataset: string;
  collection: string;
  name?: string;
  phase?: number;
  subType?: string;
  zoneType?: string;
  shoreType?: string;
  layer?: string;
}

export interface AiContextInput {
  mode: string;
  phase: number;
  cursor?: { x: number; y: number } | null;
  district?: { id: string; name: string } | null;
  selection?: AiContextSelection | null;
  urlPath: string;
}

function pointInRing(x: number, y: number, ring: ReadonlyArray<Coord>): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointInPolygonWithHoles(
  x: number,
  y: number,
  outer: ReadonlyArray<Coord>,
  holes?: ReadonlyArray<ReadonlyArray<Coord>>
): boolean {
  if (!outer || outer.length < 3 || !pointInRing(x, y, outer)) return false;
  if (holes) {
    for (const hole of holes) {
      if (hole.length >= 3 && pointInRing(x, y, hole)) return false;
    }
  }
  return true;
}

/** Find the containing administrative district (`layer === "circles"`) at map coordinates `(x, y)`. */
export function findDistrictAt(
  features: ReadonlyArray<Feature> | undefined | null,
  x: number,
  y: number
): { id: string; name: string } | null {
  if (!features || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  for (const feature of features) {
    if (feature.layer !== "circles" || feature.type !== "polygon") continue;
    let hit = pointInPolygonWithHoles(x, y, feature.coords, feature.holes);
    if (!hit && feature.parts) {
      for (const part of feature.parts) {
        if (!part.length) continue;
        if (pointInPolygonWithHoles(x, y, part[0], part.slice(1))) {
          hit = true;
          break;
        }
      }
    }
    if (hit) {
      const rawName = String(feature.name || "").trim();
      const prefix = `${feature.id} `;
      const cleanName = rawName.startsWith(prefix) ? rawName.slice(prefix.length).trim() : rawName;
      return { id: feature.id, name: cleanName || feature.id };
    }
  }
  return null;
}

function round1(value: number): string {
  return (Math.round(value * 10) / 10).toFixed(1);
}

/** Format a concise, deterministic plain-text context block for pasting into Agent chat. */
export function formatAiContext(input: AiContextInput): string {
  const lines: string[] = ["[宣彤工作台上下文]"];
  const sel = input.selection;
  if (sel) {
    const metaParts: string[] = [`${sel.dataset}/${sel.collection}`];
    if (sel.phase != null && Number.isFinite(sel.phase)) {
      metaParts.push(`P${sel.phase}`);
    }
    const typeToken = sel.subType || sel.zoneType || sel.shoreType || sel.layer || sel.kind;
    if (typeToken) {
      metaParts.push(typeToken);
    }
    const nameSuffix = sel.name ? ` ${sel.name}` : "";
    lines.push(`要素: ${sel.id} (${metaParts.join(", ")})${nameSuffix}`);
  }

  if (input.district) {
    const dId = input.district.id;
    const dName = input.district.name;
    const label = dName && dName !== dId ? `${dId} ${dName}` : dId;
    lines.push(`行政区: ${label}`);
  }

  const coords = input.cursor;
  if (coords && Number.isFinite(coords.x) && Number.isFinite(coords.y)) {
    lines.push(`坐标: (${round1(coords.x)}, ${round1(coords.y)})`);
  }

  lines.push(`视图: mode=${input.mode}, phase=P${input.phase}`);
  lines.push(`链接: ${input.urlPath}`);

  if (sel) {
    lines.push(`命令: python tools/plan.py context --id ${sel.id} --json`);
  } else if (coords && Number.isFinite(coords.x) && Number.isFinite(coords.y)) {
    lines.push(`命令: python tools/plan.py context --x ${round1(coords.x)} --y ${round1(coords.y)} --json`);
  } else {
    lines.push("命令: python tools/plan.py status --json");
  }

  return lines.join("\n");
}

/** Copy plain text to clipboard with `navigator.clipboard` and a textarea fallback. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to legacy textarea copy fallback.
  }
  try {
    if (typeof document === "undefined" || !document.body) return false;
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = typeof document.execCommand === "function" ? document.execCommand("copy") : false;
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}
