/**
 * Observation layer for phase views — the same Carto snapshot that the 实建 tab
 * shows, drawn inside P1–P5 so a built street never looks different per phase.
 *
 * It is pure read-only evidence: raw snapshot vertices (never smoothed), the
 * dated snapshot only (never drafts or proposals), and nothing when the link
 * table or the snapshot is missing (callers fall back to the old planning view).
 *
 * Layer order mirrors the 实建 tab: zoning cells → buildings → roads → sites.
 */
import { OBSERVED_USE_COLORS, type Observation, type CartoLinks, type RoadLink } from "./as-built";
import { roadGradeColor } from "./road-grade-colors";
import { isSkeletonContext } from "./layers";
import { LINE_TOL_PX, pickPriorityOf, type PickTarget } from "./pick";

let observationLinks: CartoLinks | null = null;

/** 只从 main.ts 的启动数据调用：快照变了缓存键也跟着变（见 observationSignature）。 */
export function setObservationLinks(links: CartoLinks | null | undefined) {
  observationLinks = links || null;
}
export function getObservationLinks(): CartoLinks | null {
  return observationLinks;
}
export function planRoadLink(id: string) {
  return observationLinks?.roads.plan?.[id] || null;
}
export function facilitySiteLink(id: string) {
  return observationLinks?.sites?.facility?.[id] || null;
}

/** Carto 观测道路的等级中文名（只用于拾取菜单 / 详情的展示；颜色与宽度仍走 roadGradeColor）。 */
export const OBSERVED_ROAD_GRADE_LABEL: Record<string, string> = {
  road_highway: "高速公路",
  road_express: "快速路",
  road_arterial: "主干道",
  road_collector: "支道",
  road_local: "普通道路",
  road_alley: "街巷",
  road_greenway: "绿道",
};

/** 这一帧真正画出的实建观测道路 id（drawObserved 里登记，拾取与"选中是否已隐藏"共用）。 */
let drawnRoadIds: Set<string> = new Set();
export function observedRoadIsDrawn(id: string): boolean {
  return drawnRoadIds.has(id);
}
export function drawnObservedRoadIds(): string[] {
  return Array.from(drawnRoadIds);
}

/**
 * 反向映射层：Carto 观测道路 → carto-links 的规划路。
 * `planRoadLink()` 是 规划→链接；这里补 观测→{规划 id, 链接}，供实建路详情/切换使用。
 * 注意 `roads.built` 在 carto_links.py 里是 "best correspondence, for name lookup only"：
 * 有对应 id ≠ 规划路已建。建况只能读 `roads.plan[planId].state`（built / partial / planned）；
 * 没有 plan 记录（share≈0）就是这条对应规划路未建，不能冒充 built。
 * 连 `roads.built` 都没有的才是 orphan（carto-links.roads.orphan）；不要猜。
 */
export function observedRoadPlanLink(cartoId: string): { planId: string; link: RoadLink | null } | null {
  const links = observationLinks;
  if (!links) return null;
  const planId = links.roads?.built?.[cartoId];
  if (!planId) return null;
  return { planId, link: links.roads?.plan?.[planId] ?? null };
}
export function observedRoadIsOrphan(cartoId: string): boolean {
  return !!observationLinks?.roads?.orphan?.includes(cartoId);
}

/** 映射的反向：规划路（state=built/partial）这一帧有没有对应的实建观测几何被画出。 */
export function planRoadObservedDrawn(planId: string): boolean {
  const link = observationLinks?.roads?.plan?.[planId];
  if (!link || (link.state !== "built" && link.state !== "partial")) return false;
  return (link.built || []).some((id) => drawnRoadIds.has(id));
}

/**
 * 实建观测道路的拾取目标（几何拾取，不依赖 DOM；SVG / canvas 两种渲染器同口径）。
 * 调用方只在"这一帧真的画出了观测层"时把它并入 pickTargets()：
 * 与 drawObserved 共用 showRoad / visTrafficSub / skeleton 三个过滤条件。
 */
export function observedRoadPickTargets(
  obs: Observation,
  opts: { showRoad: boolean; visTrafficSub?: Record<string, boolean>; skeleton?: boolean }
): PickTarget[] {
  if (!obs.links || !opts.showRoad) return [];
  const vis = opts.visTrafficSub || {};
  const out: PickTarget[] = [];
  for (const r of obs.roads.features) {
    if (vis[r.subType] === false) continue;
    out.push({
      kind: "obs-road",
      id: r.id,
      name: r.name || "未命名道路",
      subType: r.subType,
      typeLabel: "实建 " + (OBSERVED_ROAD_GRADE_LABEL[r.subType] || "道路"),
      phase: 0,
      shape: "line",
      coords: r.coords,
      priority: pickPriorityOf(r.subType, !!(opts.skeleton && isSkeletonContext(r.subType))),
      tolPx: LINE_TOL_PX,
      selection: { kind: "obs-road", id: r.id },
      domAttr: "data-obs-id",
      domValue: r.id,
      color: roadGradeColor(r.subType),
    });
  }
  return out;
}

export interface ObservedOptions {
  mode: string;
  showZones: boolean;
  showRoad: boolean;
  showSites: boolean;
  visTrafficSub?: Record<string, boolean>;
  phaseOnly?: boolean;
  skeleton?: boolean;
}
export interface ObservedStats { cells: number; buildings: number; roads: number; sites: number; }

const NS = "http://www.w3.org/2000/svg";

function polylinePath(pts: number[][]) {
  let d = "";
  for (let i = 0; i < pts.length; i++) d += (i ? "L" : "M") + pts[i][0].toFixed(3) + "," + pts[i][1].toFixed(3);
  return d;
}

/**
 * Draw the observation layer into a scene fragment.  Counts returned are the
 * *drawn* numbers (DOM nodes), used by the readout and the smoke audit.
 */
export function drawObserved(container: Element, obs: Observation, opts: ObservedOptions): ObservedStats {
  const stats: ObservedStats = { cells: 0, buildings: 0, roads: 0, sites: 0 };
  drawnRoadIds = new Set();
  const links = obs.links;
  if (!links || opts.phaseOnly) return stats;

  const g = document.createElementNS(NS, "g");
  g.setAttribute("class", "layer-observed");
  g.setAttribute("pointer-events", "none");
  let markup = "";

  const zoneMode = opts.mode === "zoning";
  const buildingMode = opts.mode === "integrated" || opts.mode === "zoning";

  if (zoneMode && opts.showZones) {
    for (const z of obs.zoning ?? []) {
      const color = OBSERVED_USE_COLORS[z.use] || OBSERVED_USE_COLORS.None;
      let d = "";
      for (const ring of z.rings) d += polylinePath(ring) + "Z";
      markup += `<path class="obs-cell" data-obs-kind="cell" data-obs-use="${z.use}" data-obs-cells="${z.cells}" d="${d}" fill="${color}" fill-opacity="0.5" fill-rule="evenodd" stroke="#172e25" stroke-width="0.05"/>`;
      stats.cells += z.cells;
    }
  }

  if (buildingMode && opts.showZones) {
    for (let i = 0; i < obs.buildings.length; i++) {
      const b = obs.buildings[i];
      const color = OBSERVED_USE_COLORS[b.use] || OBSERVED_USE_COLORS.None;
      const polys = b.geometry.type === "Polygon" ? [b.geometry.coordinates] : b.geometry.coordinates;
      let d = "";
      for (const poly of polys) for (const ring of poly) d += polylinePath(ring) + "Z";
      markup += `<path class="obs-building" data-obs-kind="building" data-obs-i="${i}" d="${d}" fill="${color}" fill-rule="evenodd" stroke="#183933" stroke-width="0.12"/>`;
      stats.buildings += 1;
    }
  }

  if (opts.showRoad && opts.mode !== undefined) {
    const vis = opts.visTrafficSub || {};
    for (let i = 0; i < obs.roads.features.length; i++) {
      const r = obs.roads.features[i];
      if (vis[r.subType] === false) continue;
      const width = r.subType === "road_local" ? 0.94 : r.subType === "road_collector" ? 1.6 : 2.25;
      const stroke = roadGradeColor(r.subType);
      const dim = opts.skeleton && isSkeletonContext(r.subType) ? ' opacity="0.16"' : "";
      const op = opts.mode === "zoning" ? 0.42 : 1;
      markup += `<path class="obs-road" data-obs-kind="road" data-obs-id="${r.id}" d="${polylinePath(r.coords)}" fill="none" stroke="${stroke}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" opacity="${dim ? 0.16 : op}"/>`;
      stats.roads += 1;
      drawnRoadIds.add(r.id);
    }
  }

  if (opts.showSites) {
    const matched = new Set(links.sites?.site ?? []);
    for (let i = 0; i < obs.sites.length; i++) {
      if (matched.has(String(links.sites?.site?.[i] ?? ""))) continue; // plan facility marker already marks this site
      const p = obs.sites[i];
      markup += `<circle class="obs-site" data-obs-kind="site" data-obs-i="${i}" cx="${p.at[0].toFixed(3)}" cy="${p.at[1].toFixed(3)}" r="1.32" fill="#095666" stroke="#fff" stroke-width="0.42"/>`;
      stats.sites += 1;
    }
  }

  g.innerHTML = markup;
  container.appendChild(g);
  return stats;
}
