import type { StrategyData, SummaryData, TrafficData, ZoningData } from "./types";

export interface WorkbenchState {
  manifest: any;
  map: any;
  strategy: StrategyData;
  traffic: TrafficData;
  zoning: ZoningData;
  summary?: SummaryData;
}

const API_BASE = (import.meta.env.VITE_API_BASE || "").replace(/\/$/, "");

export type WorkbenchDataset = "manifest" | "map" | "strategy" | "traffic" | "zoning" | "summary";

/**
 * The frontend is a display/client layer.  It never imports content directly;
 * it reads the finalized plan from the local read-only API.
 *
 * `include` narrows the payload for pages that do not need every dataset
 * (the traffic page never reads zoning, for example).
 */
export async function loadWorkbenchState(
  include?: WorkbenchDataset[]
): Promise<WorkbenchState> {
  const query = include?.length ? `?include=${include.join(",")}` : "";
  const response = await fetch(`${API_BASE}/api/state${query}`, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`plan API ${response.status}: ${response.statusText}`);
  }
  return (await response.json()) as WorkbenchState;
}

export function clone<T>(value: T): T {
  if (typeof structuredClone === "function") return structuredClone(value);
  return JSON.parse(JSON.stringify(value)) as T;
}
