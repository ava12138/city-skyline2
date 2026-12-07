/**
 * City workbench context.
 *
 * The merged page keeps the two datasets separate (traffic / zoning) and gives
 * each one a renderer module.  `main.ts` owns the single source of truth for
 * mode / phase / selection and hands each layer a host object; layers only read
 * from the host and ask it to re-render.
 */
import type { Camera } from "../../shared/camera";
import type { CityIndex, SiteRef } from "../../shared/cityIndex";
import type { StrategyData, TrafficData, ZoningData } from "../../shared/types";

export type CityMode = "traffic" | "zoning" | "integrated";

export type SelectionKind = "feature" | "shore" | "block" | "facility";

export interface CitySelection {
  kind: SelectionKind;
  /** Feature id, shoreline id, block id or facility id — depending on `kind`. */
  id: string;
  /** Network-side roles merged into a facility site (dedup index). */
  trafficIds?: string[];
}

export interface CityView {
  id: string;
  label: string;
  bbox: [number, number, number, number];
}

export interface CityStore {
  traffic: TrafficData;
  zoning: ZoningData;
  strategy: StrategyData;
  baseTraffic: TrafficData;
  baseZoning: ZoningData;
}

/** What every layer module may use.  Implemented once by `main.ts`. */
export interface CityHost {
  store: CityStore;
  svg: SVGSVGElement;
  tooltip: HTMLElement;
  camera: Camera;

  mode(): CityMode;
  phase(): number;
  setPhase(phase: number): void;
  selection(): CitySelection | null;
  setSelection(selection: CitySelection | null): void;
  showLabels(): boolean;

  /** Rebuilt lazily whenever either dataset changes. */
  index(): CityIndex;
  siteSelection(site: SiteRef): CitySelection;

  requestRender(): void;
  requestSelectionRefresh(): void;
  focusBox(x0: number, y0: number, x1: number, y1: number): void;
  focusCoords(coords: Array<[number, number]>): void;
  focusView(id: string): void;

  syncSelectionUrl(): void;
  /** Bump whenever a dataset is edited so the site index is rebuilt. */
  bumpDataVersion(): void;
  openIcModal(type?: string): void;
}