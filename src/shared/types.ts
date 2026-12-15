export type Coord = [number, number];

export type FeatureType = "polygon" | "polyline" | "point";

export interface Feature {
  id: string;
  name: string;
  shortName?: string;
  layer?: string;
  category?: string;
  subType?: string;
  phase: number;
  type: FeatureType;
  color: string;
  style?: string;
  notes: string;
  coords: Coord[];
  holes?: Coord[][];
  parts?: Coord[][][];
  labelAt?: Coord;
  icType?: string;
  icCode?: string;
  fromTo?: string;
  upgradePath?: string;
  rampSpec?: string;
  shoreType?: string;
  shoreNote?: string;
  linkedShoreId?: string;
  deferred?: boolean;
  zoneType?: string;
  retirePhase?: number;
  accessRef?: string;
  roadAccessRef?: string;
  accessStatus?: string;
  planningStatus?: string;
  routeCode?: string;
  routeClass?: string;
  stops?: Array<{ name: string; at: Coord; refs?: string[]; ref?: string }>;
  stations?: Array<{ name: string; at: Coord; ref?: string }>;
  viaRoads?: string[];
  depotRef?: string;
  depot?: boolean;
  blockRef?: string;
  facilityRef?: string;
  headwayMin?: number;
  lengthKm?: number;
  fleet?: number;
  loop?: boolean;
  isLead?: boolean;
}

export interface ShoreClassMeta {
  name: string;
  short: string;
  color: string;
  elevationM: string;
  cs2Build: string;
  pattern: "solid" | "dashed" | "dotted" | "ticks";
  lineWidth: number;
  underlayWidth: number;
  dash?: string;
  tickSpacing: number;
  tickLength: number;
}

export interface ViewDef {
  id: string;
  label: string;
  bbox: [number, number, number, number];
  /** Engineering-view family: whole map, a phase's build area, or a district. */
  kind?: "overview" | "phase" | "district";
}

export interface PhaseDef {
  id: number;
  code: string;
  name: string;
  label?: string;
  meta?: string;
  pop?: string;
  tips?: string[];
  disabled?: boolean;
  inRange?: boolean;
}

export interface SubType {
  id: string;
  category: string;
  name: string;
  shortName?: string;
  color: string;
  width: number;
  order: number;
  labelPriority: number;
  defaultVisible: boolean;
}

export interface UiCopy {
  guideTitle?: string;
  emptyTitle?: string;
  shoreLegendNote?: string;
  guide?: Array<{ title?: string; body?: string } | string>;
}

export interface UiMeta {
  views?: ViewDef[];
  defaultView?: string;
  defaultPhase?: number;
  allPhase?: { label: string; meta?: string };
  copy?: UiCopy;
}

export interface Shoreline {
  id: string;
  name: string;
  zone: string;
  phase: number;
  retirePhase?: number;
  shoreClass: string;
  linkedRoadId?: string;
  setbackM: number;
  elevationM: string;
  waterSide: "left" | "right";
  lengthM: number;
  notes: string;
  coords: Coord[];
}

export interface Layer {
  id: string;
  name: string;
  defaultVisible?: boolean;
}

export interface StrategyData {
  meta: { ui?: UiMeta; [key: string]: any };
  phases: PhaseDef[];
  layers: Layer[];
  features: Feature[];
}

export interface TrafficData {
  meta: { ui?: UiMeta; [key: string]: any };
  interchangeCatalog: Record<string, any>;
  phases: PhaseDef[];
  categories: Array<{ id: string; name: string; shortName?: string }>;
  subTypes: SubType[];
  features: Feature[];
  shoreClasses?: Record<string, ShoreClassMeta>;
  shorelines?: Shoreline[];
}

export interface ZoningData {
  meta: { ui?: UiMeta; [key: string]: any };
  phases: PhaseDef[];
  zoneTypes: any[];
  facilityLayers: any[];
  blocks: Feature[];
  facilities: Feature[];
}

export interface PhaseSummary {
  phase: number;
  roads: { total: number; new: number };
  blocks: { total: number; new: number };
  facilities: { total: number; new: number };
}

export interface TimelineSummary {
  phase: number;
  added: number;
  retained: number;
  retired: number;
  total: number;
}

export interface SummaryData {
  schemaVersion: number;
  phases: PhaseSummary[];
  timeline: TimelineSummary[];
}
