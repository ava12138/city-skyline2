/**
 * Cross-dataset site index.
 *
 * `traffic.features` describes the network side of a hub/depot/port and
 * `zoning.facilities` describes the land side of (nearly) the same object.
 * They live in two datasets with two id systems, so the merged city page
 * needs a runtime join: one clickable marker per real-world site.
 *
 * Merge order (first match wins, later rules skip already-claimed features):
 *   1. `trafficPoint.facilityRef` → `zoningFacility.id`
 *   2. coincident coordinates (≤ 1px)
 *   3. ≤ 12px and a normalized-name containment match
 *
 * Line stops/stations are *anchors*, not facilities: they are recorded as
 * `stationRefs` on the site, never turned into another marker.
 */
import type { Feature, TrafficData, ZoningData } from "./types";

export interface SiteStationRef {
  routeId: string;
  routeName: string;
  name: string;
  kind: "station" | "stop";
  /** 线路自己的细类（transit_metro / transit_bus / water_ferry …）：站点符号按它判断线路在不在。 */
  subType: string;
  /** 线路通车阶段：站点是否落点要和线网用同一套阶段读法。 */
  phase: number;
}

export interface SiteRef {
  /** Stable display id: the facility id when present, else the traffic feature id. */
  id: string;
  kind: "facility" | "traffic";
  name: string;
  shortName: string;
  coords: [number, number];
  phase: number;
  retirePhase: number;
  facility: Feature | null;
  /** Network-side roles merged into this site (depot, tram shed, hub, port ...). */
  trafficPoints: Feature[];
  stationRefs: SiteStationRef[];
  /** Facility layer id (`fac_hub`) or traffic subtype (`rail_freight`). */
  layerId: string;
  color: string;
  notes: string;
}

export interface CityIndex {
  sites: SiteRef[];
  byId: Map<string, SiteRef>;
  trafficToSite: Map<string, SiteRef>;
  facilityToSite: Map<string, SiteRef>;
}

export interface CityIndexColors {
  facilityColor: (layerId: string, fallback?: string) => string;
  trafficColor: (subType: string, fallback?: string) => string;
}

const COINCIDENT_PX = 1;
const NEAR_PX = 12;

/** `宣彤东站综合枢纽（宣铁S1/S3 + 1/3/4号线）` → `宣彤东站综合枢纽`. */
export function siteNameCore(value: unknown): string {
  return String(value ?? "")
    .split(/[（(：:]/)[0]
    .replace(/[·・\s\-—–&+＋／/、,，.]/g, "")
    .trim();
}

function nameSimilar(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  return shorter.length >= 2 && longer.includes(shorter);
}

function distance(a: [number, number], b: [number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function firstCoord(feature: Feature | undefined): [number, number] | null {
  const coords = feature?.coords as [number, number][] | undefined;
  if (!coords || !coords.length) return null;
  const point = coords[0];
  if (!Array.isArray(point) || !Number.isFinite(point[0])) return null;
  return [Number(point[0]), Number(point[1])];
}

function expandRefs(station: { ref?: string; refs?: string[] }): string[] {
  const ids: string[] = [];
  if (station.ref) ids.push(String(station.ref));
  for (const ref of station.refs || []) ids.push(String(ref));
  return ids;
}

export function createCityIndex(
  traffic: TrafficData,
  zoning: ZoningData,
  colors: CityIndexColors
): CityIndex {
  const facilities = zoning.facilities || [];
  const features = traffic.features || [];
  const facilityToSite = new Map<string, SiteRef>();
  const trafficToSite = new Map<string, SiteRef>();
  const sites: SiteRef[] = [];

  const siteForFacility = (facility: Feature): SiteRef => {
    const existing = facilityToSite.get(facility.id);
    if (existing) return existing;
    const coords = firstCoord(facility) ?? [0, 0];
    const site: SiteRef = {
      id: facility.id,
      kind: "facility",
      name: facility.name,
      shortName: facility.shortName || siteNameCore(facility.name).slice(0, 8),
      coords,
      phase: facility.phase,
      retirePhase: facility.retirePhase ?? 6,
      facility,
      trafficPoints: [],
      stationRefs: [],
      layerId: facility.layer || "fac_other",
      color: colors.facilityColor(facility.layer || "", facility.color),
      notes: facility.notes || "",
    };
    facilityToSite.set(facility.id, site);
    sites.push(site);
    return site;
  };

  facilities.forEach(siteForFacility);

  // Side B: traffic-only points become sites when nothing on the zoning side claims them.
  // Interchange nodes are drawn as glyphs by the traffic layer; they are never
  // facility markers, so they stay out of the site index entirely.
  const pointFeatures = features.filter(
    (feature) => feature.type === "point" && feature.subType !== "road_interchange"
  );
  const claimed = new Set<string>();
  const merge = (site: SiteRef, feature: Feature) => {
    site.trafficPoints.push(feature);
    trafficToSite.set(feature.id, site);
    claimed.add(feature.id);
  };

  // Rule 1 — explicit facilityRef.
  for (const feature of pointFeatures) {
    const ref = feature.facilityRef ? String(feature.facilityRef) : "";
    const site = ref ? facilityToSite.get(ref) : null;
    if (site) merge(site, feature);
  }

  // Rule 2 / 3 — geometry + name, only for points nothing claimed yet.
  for (const feature of pointFeatures) {
    if (claimed.has(feature.id)) continue;
    const coords = firstCoord(feature);
    if (!coords) continue;
    const core = siteNameCore(feature.name);
    let best: { site: SiteRef; d: number } | null = null;
    for (const site of sites) {
      const d = distance(coords, site.coords);
      if (d <= COINCIDENT_PX) {
        best = { site, d };
        break;
      }
      if (d > NEAR_PX) continue;
      if (!nameSimilar(core, siteNameCore(site.name))) continue;
      if (!best || d < best.d) best = { site, d };
    }
    if (best) merge(best.site, feature);
  }

  // Rule 4 — network points stacked on one another (a bus depot and its tram
  // shed share one yard) collapse into one marker with several roles.
  const trafficSites: SiteRef[] = [];
  for (const feature of pointFeatures) {
    if (claimed.has(feature.id)) continue;
    const coords = firstCoord(feature);
    if (!coords) continue;
    const stacked = trafficSites.find((site) => distance(coords, site.coords) <= COINCIDENT_PX);
    if (stacked) {
      merge(stacked, feature);
      continue;
    }
    const site: SiteRef = {
      id: feature.id,
      kind: "traffic",
      name: feature.name,
      shortName: feature.shortName || siteNameCore(feature.name).slice(0, 8),
      coords,
      phase: feature.phase,
      retirePhase: feature.retirePhase ?? 6,
      facility: null,
      trafficPoints: [feature],
      stationRefs: [],
      layerId: feature.subType || "road_interchange",
      color: colors.trafficColor(feature.subType || "", feature.color),
      notes: feature.notes || "",
    };
    sites.push(site);
    trafficSites.push(site);
    trafficToSite.set(feature.id, site);
  }

  // A site stays on the map while *any* of its roles is alive: the land side
  // may retire (退工) while the network node keeps operating, and vice versa.
  for (const site of sites) {
    const members: Array<{ phase?: number; retirePhase?: number }> = [];
    if (site.facility) members.push(site.facility as { phase?: number; retirePhase?: number });
    site.trafficPoints.forEach((point) => members.push(point as { phase?: number; retirePhase?: number }));
    if (members.length > 1) {
      site.phase = Math.min(...members.map((item) => Number(item.phase ?? 1)));
      site.retirePhase = Math.max(...members.map((item) => Number(item.retirePhase ?? 6)));
    }
  }

  // Line stops/stations with a facility reference are listed on that site's card.
  const byId = new Map<string, SiteRef>();
  sites.forEach((site) => byId.set(site.id, site));
  for (const feature of features) {
    const stations = feature.stations || [];
    const stops = feature.stops || [];
    for (const station of stations) {
      for (const ref of expandRefs(station)) {
        const site = facilityToSite.get(ref);
        if (!site) continue;
        site.stationRefs.push({
          routeId: feature.id,
          routeName: feature.name,
          name: station.name,
          kind: "station",
          subType: feature.subType || "",
          phase: Number(feature.phase ?? 1),
        });
      }
    }
    for (const stop of stops) {
      for (const ref of expandRefs(stop)) {
        const site = facilityToSite.get(ref);
        if (!site) continue;
        site.stationRefs.push({
          routeId: feature.id,
          routeName: feature.name,
          name: stop.name,
          kind: "stop",
          subType: feature.subType || "",
          phase: Number(feature.phase ?? 1),
        });
      }
    }
  }

  sites.sort((a, b) => a.phase - b.phase || a.name.localeCompare(b.name, "zh-Hans-CN"));
  return { sites, byId, trafficToSite, facilityToSite };
}

/**
 * Sites that must be drawn/hit-tested for the current phase.
 *
 * Memoized per (index, phase): `siteAt()` is called once per stop dot, so a
 * single scene can ask for the same filtered list hundreds of times.  The index
 * object is rebuilt whenever data changes, so the cache invalidates itself.
 * Callers must not mutate the returned array.
 */
const activeSitesCache = new WeakMap<CityIndex, Map<number, SiteRef[]>>();

export function activeSites(index: CityIndex, phase: number): SiteRef[] {
  let byPhase = activeSitesCache.get(index);
  if (!byPhase) {
    byPhase = new Map();
    activeSitesCache.set(index, byPhase);
  }
  const cached = byPhase.get(phase);
  if (cached) return cached;
  const list = index.sites.filter((site) => site.phase <= phase && phase < site.retirePhase);
  byPhase.set(phase, list);
  return list;
}
