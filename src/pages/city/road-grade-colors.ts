/**
 * Road-grade colours shared by the built view, the phase observation layer and
 * the workbench traffic layer.  The single palette is traffic-palette.json —
 * Carto snapshot `color` values are estimates, not the workbench hierarchy.
 */
import trafficPalette from "../../shared/traffic-palette.json";

const SUBTYPE_COLORS: Record<string, string> = trafficPalette.subtypes;

/** Carto exports use road_alley for ordinary lanes; same grade as road_local. */
const ROAD_SUBTYPE_ALIAS: Record<string, string> = { road_alley: "road_local" };

export const ROAD_GRADE_COLORS: Record<string, string> = Object.fromEntries(
  Object.entries(SUBTYPE_COLORS).filter(([id]) => id.startsWith("road_"))
);

/** Resolve by subType only: width never decides a road grade or colour. */
export function roadGradeColor(subType: string | null | undefined): string {
  const id = ROAD_SUBTYPE_ALIAS[subType || ""] || subType || "";
  return ROAD_GRADE_COLORS[id] || SUBTYPE_COLORS[id] || "#94a3b8";
}
