import { roadGradeColor } from "./road-grade-colors";

/** A dated observation. Never pass planned features or drafts to this renderer. */
type XY = [number, number];
type Building = {
  use: string; name: string; street: string;
  geometry: {type: "Polygon"; coordinates: XY[][]} | {type: "MultiPolygon"; coordinates: XY[][][]};
};
export type Snapshot = {
  scope?: string;
  roads: {district: string; exported: string; features: {id: string; coords: XY[]; name: string; subType: string}[]};
  buildings: Building[];
  zoning?: {use: string; name: string; cells: number; rings: XY[][]}[];
  sites: {name: string; category: string; at: XY}[];
};

/**
 * Deterministic correspondence produced by tools/carto_links.py from the snapshot
 * and content.  It is what lets every phase draw the observation once and keep
 * only the genuinely unbuilt remainder as planning (see .plan/reports/CARTO_UNITY.md).
 */
export type RoadLink = {
  state: "built" | "partial" | "planned";
  share: number;
  built: string[];
  residual?: XY[][];
};
export type CartoLinks = {
  schema: number;
  exported: string;
  contentHash?: string | null;
  roads: {plan: Record<string, RoadLink>; built: Record<string, string>; orphan: string[]};
  sites: {facility: Record<string, {i: number; m: number}>; site: (string | null)[]};
  stats?: Record<string, number>;
};
export type Observation = Snapshot & {links?: CartoLinks};

export async function loadCurrent(): Promise<Observation | null> {
  try {
    const res = await fetch("/api/as-built", {cache: "no-store"});
    if (!res.ok) return null;
    const data: Observation | null = await res.json();
    if ((data?.roads?.district === "S1" || data?.roads?.district === "ALL") && data.roads.features?.length && data.buildings?.length
        && Array.isArray(data.sites)) return data;
  } catch (err) {
    console.warn("Carto 现状不可用", err);
  }
  return null;
}

export const OBSERVED_USE_COLORS: Record<string, string> = {
  Residential: "#a3d8ac",
  Commercial: "#82c6f4",
  Office: "#cdadf6",
  Industrial: "#edd575",
  "Residential, Commercial": "#6ddcc8",
  None: "#e1dfcf",
};

export function observationSignature(obs: Observation | null): string {
  if (!obs) return "none";
  return [obs.roads.exported, obs.roads.features.length, obs.buildings.length,
    obs.zoning?.reduce((n, z) => n + z.cells, 0) ?? 0, obs.links?.stats?.builtInPlan ?? 0].join(":");
}

const uses: Record<string, [string,string]> = {
  Residential: ["住宅", "#a3d8ac"],
  Commercial: ["商业", "#82c6f4"],
  Office: ["办公", "#cdadf6"],
  Industrial: ["工业", "#edd575"],
  "Residential, Commercial": ["商住", "#6ddcc8"],
  None: ["其他建筑", "#e1dfcf"],
};

export function drawCurrent(svg: SVGSVGElement, data: Snapshot, mode: string) {
  const group = document.createElementNS(svg.namespaceURI, "g");
  group.id = "built-map";
  const line = (pts: XY[]) => "M" + pts.map(([x,y]) => x.toFixed(3) + "," + y.toFixed(3)).join("L");
  function node(tag: string, attrs: Record<string,string|number>, label: string) {
    const el = document.createElementNS(svg.namespaceURI, tag);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
    el.setAttribute("data-observation", label);
    group.appendChild(el);
    return el;
  }
  if (mode === "zoning") for (const z of data.zoning ?? []) {
    const [label, color] = uses[z.use] || uses.None;
    const d = z.rings.map(ring => line(ring) + "Z").join("");
    node("path", {d, class:"built-grid", fill:color, "fill-opacity":0.5, "fill-rule":"evenodd", stroke:"#172e25",
      "stroke-width":0.05}, [label, z.name].filter(Boolean).join(" · "));
  }
  if (mode !== "traffic") for (const b of data.buildings) {
    const [label, color] = uses[b.use] || uses.None;
    const polygons = b.geometry.type === "Polygon" ? [b.geometry.coordinates] : b.geometry.coordinates;
    const d = polygons.map(poly => poly.map(ring => line(ring) + "Z").join("")).join("");
    node("path", {d, fill:color, "fill-rule":"evenodd", stroke:"#183933","stroke-width":0.12},
      [label, b.street, b.name].filter(Boolean).join(" · "));
  }
  for (const r of data.roads.features) {
    const width = r.subType === "road_local" ? 0.94 : r.subType === "road_collector" ? 1.6 : 2.25;
    node("path", {d:line(r.coords), fill:"none", stroke:roadGradeColor(r.subType),
      "stroke-width":width, "stroke-linecap":"round", "stroke-linejoin":"round",
      opacity:mode === "zoning" ? 0.42 : 1}, r.name || "未命名道路");
  }
  for (const p of data.sites) {
    node("circle", {cx:p.at[0],cy:p.at[1],r:1.32,fill:"#095666",stroke:"#fff","stroke-width":0.42},
      p.category === "Park" && p.name?.startsWith("Assets.NAME[") ? "社区公园" : p.name || p.category);
  }
  svg.replaceChildren(group);
  const date = data.roads.exported.slice(0,10);
  const text = (id:string, value:string) => { const el = document.getElementById(id); if (el) el.textContent = value; };
  text("built-date",date);
  text("phase-hud", (data.roads.district === "S1" ? "彤湾实建 · " : "全城实建 · ") + date);
  const cells = data.zoning?.reduce((n,z) => n + z.cells, 0);
  const grid = mode === "zoning" && cells ? cells + " 格已划用地 · " : "";
  const buildings = mode === "traffic" ? "" : data.buildings.length + " 栋建筑 · ";
  text("count-readout", grid + data.roads.features.length + " 段道路 · " + buildings + data.sites.length + " 处设施");
  text("rail-mode-name","Carto 实建快照");
}

export function inspectCurrent(x: number, y: number) {
  const target = document.elementsFromPoint(x,y).find(el => el.hasAttribute("data-observation"));
  const info = document.getElementById("built-info");
  if (info) info.textContent = target?.getAttribute("data-observation") || "点选道路、建筑或设施查看导出名称。";
}
