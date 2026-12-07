import type { StrategyData, TrafficData, ZoningData } from "./types";

export interface WorkbenchState {
  manifest: any;
  map: any;
  strategy: StrategyData;
  traffic: TrafficData;
  zoning: ZoningData;
}

const API_BASE = (import.meta.env.VITE_API_BASE || "").replace(/\/$/, "");

/**
 * The frontend is a display/client layer.  It never imports content directly;
 * it reads the finalized plan from the local read-only API.
 */
export async function loadWorkbenchState(): Promise<WorkbenchState> {
  const response = await fetch(`${API_BASE}/api/state`, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`plan API ${response.status}: ${response.statusText}`);
  }
  return (await response.json()) as WorkbenchState;
}

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
