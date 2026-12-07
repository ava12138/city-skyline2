import type { Feature } from "./types";

export function strategyPolygonPath(feature: Feature): string {
  const rings = [feature.coords, ...(feature.holes ?? []), ...(feature.parts ?? []).flat()];
  return rings.map(ring => `M${ring.map(point => point.join(",")).join("L")}Z`).join(" ");
}
