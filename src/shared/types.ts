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
  icType?: string;
  icCode?: string;
  fromTo?: string;
  upgradePath?: string;
  rampSpec?: string;
  shoreType?: string;
  shoreNote?: string;
  zoneType?: string;
  retirePhase?: number;
}

export interface Layer {
  id: string;
  name: string;
  defaultVisible?: boolean;
}

export interface StrategyData {
  meta: any;
  phases: any[];
  layers: Layer[];
  features: Feature[];
}

export interface TrafficData {
  meta: any;
  interchangeCatalog: Record<string, any>;
  phases: any[];
  categories: any[];
  subTypes: any[];
  features: Feature[];
}

export interface ZoningData {
  meta: any;
  phases: any[];
  zoneTypes: any[];
  facilityLayers: any[];
  blocks: Feature[];
  facilities: Feature[];
}
