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
 *
 * 岸线（堤岸）默认关闭：滨水绿道和岸线画的是同一条水边线，两者同时打开会互相
 * 压线。岸线是"按需核对"的图层，只在用户点「堤岸 / 自然岸线」或勾选「岸线」时
 * 叠加；叠加时 traffic-layer 会把与岸线共线的滨水绿道让位（见 draw()）。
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

/** 交通读法里算“场站”的设施分类：枢纽 / 客运停靠 / 货运港区（sites.ts 与 main.ts 共用）。 */
export const HUB_LAYERS = ["fac_hub", "fac_stop", "fac_freight"];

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
    hint: "色块 + 路网 + 设施",
    groups: { zones: true, road: true, rail: true, transit: true, airwater: true, shore: false, sites: true },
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
    hint: "路网 · 轨道 · 站场",
    groups: { zones: false, road: true, rail: true, transit: true, airwater: true, shore: false, sites: true },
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
    hint: "街坊 · 用地 · 设施",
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
    hint: "三类图层全开 · 岸线按需叠加",
    groups: { zones: true, road: true, rail: true, transit: true, airwater: true, shore: false, sites: true },
    siteMode: "all",
    readMode: "full",
  },
  {
    id: "skeleton",
    label: "交通骨架",
    hint: "高速 + 快速 + 主干 + 支道骨架 + 轨道 + 枢纽，隐藏用地色块",
    groups: { zones: false, road: true, rail: true, transit: true, airwater: true, shore: false, sites: true },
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

/**
 * 一条交通细类此刻到底画不画：图层组勾选（左栏）＋细类开关（交通编辑）一起算。
 * 更完整的“这一帧画不画”请看 `drawnNow()`——它还管阶段读法与模式排除。
 */
export function subtypeOn(
  subType: string | null | undefined,
  groups: LayerGroups,
  visSub: Record<string, boolean> = {}
): boolean {
  if (!subType) return false;
  const group = trafficGroupOf(subType);
  if (group && groups[group] === false) return false;
  return visSub[subType] !== false;
}

/** 综合模式不画常规公交 / 微循环（线网与站点共用这一条排除，别在两处各写一遍）。 */
export const INTEGRATED_HIDDEN = ["transit_bus", "transit_microbus"];

/**
 * 骨架读法里压成"城市底纹"的细类——**唯一真值**。
 * 三处读它：SVG 的 `is-context` 类、canvas 的 trafficAlpha 压暗、拾取优先级降级。
 *
 * 分层口径（与 docs/XUANTONG_PLAN.md §3.4 的六级道路对齐）：
 * - **骨架正式成员**：高速 / 快速 / 主干 / **④支道·次干道（road_collector）** / 立交 /
 *   铁路 / 地铁 / 电车 / BRT / 水运 / 航空。④支道是"两层成网"里的骨干那一层，
 *   所以它在骨架读法下**全彩 + 出路名**，不是底纹。
 * - **底纹**：剩下真正只当背景的——街坊路 / 巷 / 绿道 / 常规公交 / 微循环。
 *
 * 底纹不等于"不存在"：它照样能被 hover / 点中，只是排在所有正式骨架要素之后
 * （PICK_PRIORITY.context）。压到 0.16 还画在屏幕上却点不动，是最差的一种
 * "看得见但没反应"；点中后 trafficAlpha 会把它提回全彩，等于就地确认"点对了"。
 */
export const SKELETON_CONTEXT_SUBTYPES = [
  "road_local",
  "road_alley",
  "road_greenway",
  "transit_bus",
  "transit_microbus",
] as const;

const SKELETON_CONTEXT_SET = new Set<string>(SKELETON_CONTEXT_SUBTYPES);

/** 这个细类在骨架读法里是不是"底纹"（压暗 + 拾取降级，但仍可点）。 */
export function isSkeletonContext(subType: string | null | undefined): boolean {
  return !!subType && SKELETON_CONTEXT_SET.has(subType);
}

/** 一条交通要素的“可画判定”输入：细类 + 通车阶段。 */
export interface DrawSubject {
  subType?: string | null;
  phase?: number;
}

/** 判定上下文：一次 render 里所有图层读的是同一份。 */
export interface DrawContext {
  groups: LayerGroups;
  visSub?: Record<string, boolean>;
  mode: CityMode;
  phase: number;
  /** 「累积 · 仅新增」：只看本阶段新增的要素。 */
  phaseOnly?: boolean;
}

/**
 * 唯一真值：这个要素 / 这条线路此刻在不在图上。
 * 勾选（图层组 + 细类）、模式排除（综合不画常规公交）、阶段读法（累积 / 仅新增）三层全过才算。
 * 线网、站点、地铁圆环、选中装饰都必须走这里，否则就会出现“线关了、东西还在”。
 */
export function drawnNow(item: DrawSubject | null | undefined, ctx: DrawContext): boolean {
  if (!item) return false;
  const subType = item.subType || "";
  if (!subtypeOn(subType, ctx.groups, ctx.visSub || {})) return false;
  if (ctx.mode === "integrated" && INTEGRATED_HIDDEN.includes(subType)) return false;
  const phase = Number(item.phase ?? 1);
  return ctx.phaseOnly ? phase === ctx.phase : phase <= ctx.phase;
}

export interface SiteSource {
  trafficPoints?: Array<{ subType?: string; phase?: number }>;
  stationRefs?: Array<{ subType?: string; phase?: number }>;
}

/** 撑起一个站点的交通理由：并进来的点要素 + 停靠它的线路（各带自己的通车阶段）。 */
export function siteNetworkSources(site: SiteSource | null | undefined): DrawSubject[] {
  const sources = [...(site?.trafficPoints || []), ...(site?.stationRefs || [])];
  return sources.filter((item) => item && item.subType).map((item) => ({ subType: item.subType, phase: item.phase }));
}

/** 站点是否还有“此刻在画”的线路撑着：路网通通关掉、或只剩没通车的线路，都不该落点。 */
export function siteHasVisibleNetwork(site: SiteSource | null | undefined, ctx: DrawContext): boolean {
  return siteNetworkSources(site).some((item) => drawnNow(item, ctx));
}

/**
 * 地铁站圆环出现与否。
 * 用地模式把地铁站当 POI 常显：模式预设关掉轨道线、或之前在交通模式收过地铁细类，
 * 都不该让车站从用地视图里消失（那边没有恢复入口）。
 * 交通 / 综合里圆环跟着轨道图层与场站勾选走——线路都关了，站不该独自留在空底图上。
 */
export function metroSymbolOn(mode: CityMode, groups: LayerGroups, visSub: Record<string, boolean> = {}): boolean {
  if (mode === "zoning") return groups.sites !== false;
  if (visSub.transit_metro === false) return false;
  return groups.sites !== false && groups.rail !== false;
}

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