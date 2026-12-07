/**
 * Scene model for the city workbench.
 *
 * One rule: a *mode* only seeds the defaults, the *layer groups* are the single
 * source of truth for what is painted.  That keeps the left rail honest — a
 * checkbox is either on (the layer is drawn) or off, instead of "on but hidden
 * by the current mode".
 *
 * The four common groups live at the top of the left rail in every mode;
 * the 交通 / 用地 editing drawers below only change per-subtype / per-zone
 * details inside those groups.
 */
import type { CityMode } from "./context";

export interface LayerGroups {
  zones: boolean;
  road: boolean;
  rail: boolean;
  transit: boolean;
  airwater: boolean;
  shore: boolean;
  sites: boolean;
}

export type SiteMode = "all" | "traffic" | "none";

export interface ModePreset {
  id: CityMode;
  label: string;
  hint: string;
  groups: LayerGroups;
  siteMode: SiteMode;
  /** Block opacity multiplier inside the mode. */
  zoneOpacity: number;
  /** Traffic layer opacity; land-use mode dims it into a background. */
  trafficLayerOpacity: number;
  siteOpacity: number;
  /** Route / metro shields only make sense when the network is the subject. */
  showRouteShields: boolean;
  /** Land-use mode paints roads as a non-interactive background. */
  contextRoads: boolean;
}

export const MODE_ORDER: CityMode[] = ["integrated", "traffic", "zoning"];

export const MODE_PRESETS: Record<CityMode, ModePreset> = {
  integrated: {
    id: "integrated",
    label: "综合",
    hint: "色块 + 骨架路网 + 轨道 + 设施",
    groups: { zones: true, road: true, rail: true, transit: true, airwater: true, shore: true, sites: true },
    siteMode: "all",
    zoneOpacity: 0.42,
    trafficLayerOpacity: 0.92,
    siteOpacity: 0.95,
    showRouteShields: true,
    contextRoads: false,
  },
  traffic: {
    id: "traffic",
    label: "交通",
    hint: "路网 / 轨道 / 公交 / 水运 / 航空",
    groups: { zones: false, road: true, rail: true, transit: true, airwater: true, shore: true, sites: true },
    siteMode: "traffic",
    zoneOpacity: 0,
    trafficLayerOpacity: 1,
    siteOpacity: 1,
    showRouteShields: true,
    contextRoads: false,
  },
  zoning: {
    id: "zoning",
    label: "用地",
    hint: "街坊 / 用地类型 / 公共设施",
    groups: { zones: true, road: true, rail: false, transit: false, airwater: false, shore: false, sites: true },
    siteMode: "all",
    zoneOpacity: 0.84,
    trafficLayerOpacity: 0.62,
    siteOpacity: 1,
    showRouteShields: false,
    contextRoads: true,
  },
};

export function modeLabel(mode: CityMode): string {
  return MODE_PRESETS[mode]?.label || mode;
}

export function defaultGroups(mode: CityMode): LayerGroups {
  return { ...MODE_PRESETS[mode].groups };
}

export interface SceneFilter {
  id: string;
  label: string;
  hint: string;
  groups: LayerGroups;
  siteMode: SiteMode;
  readMode: "skeleton" | "full";
}

/**
 * 综合模式的「筛选视图」：不是滤镜，是把同一份场景推到某一个阅读目的上。
 * 每项都写清关掉什么，避免出现"点了没变化"的按钮。
 */
export const SCENE_FILTERS: SceneFilter[] = [
  {
    id: "all",
    label: "全部",
    hint: "三类图层全开",
    groups: { zones: true, road: true, rail: true, transit: true, airwater: true, shore: true, sites: true },
    siteMode: "all",
    readMode: "full",
  },
  {
    id: "skeleton",
    label: "交通骨架",
    hint: "高速公路闭环 + 轨道 + 枢纽，隐藏用地色块",
    groups: { zones: false, road: true, rail: true, transit: true, airwater: true, shore: true, sites: true },
    siteMode: "traffic",
    readMode: "skeleton",
  },
  {
    id: "landuse",
    label: "用地与设施",
    hint: "色块 + 设施 + 主干路背景，隐藏轨道与公交",
    groups: { zones: true, road: true, rail: false, transit: false, airwater: false, shore: false, sites: true },
    siteMode: "all",
    readMode: "skeleton",
  },
  {
    id: "shore",
    label: "岸线堤防",
    hint: "岸线 + 退线道路，隐藏色块与设施",
    groups: { zones: false, road: true, rail: false, transit: false, airwater: false, shore: true, sites: false },
    siteMode: "none",
    readMode: "skeleton",
  },
  {
    id: "hubs",
    label: "枢纽场站",
    hint: "只留枢纽 / 场站 / 货站，色块做底",
    groups: { zones: true, road: true, rail: true, transit: true, airwater: true, shore: false, sites: true },
    siteMode: "traffic",
    readMode: "skeleton",
  },
];

/** Which layer group a traffic subtype belongs to. */
export function trafficGroupOf(subType: string): keyof Omit<LayerGroups, "zones" | "sites"> | null {
  if (!subType) return null;
  if (subType.startsWith("road_")) return "road";
  if (subType.startsWith("rail_")) return "rail";
  if (subType === "transit_metro") return "rail";
  if (subType.startsWith("transit_")) return "transit";
  if (subType.startsWith("air_") || subType.startsWith("water_")) return "airwater";
  return null;
}