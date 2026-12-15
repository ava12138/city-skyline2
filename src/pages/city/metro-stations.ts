/**
 * Standalone metro stations.
 *
 * `transit_metro` lines carry their stations as `stations[]`.  Most of them
 * have a `ref` to a zoning facility, and those are drawn by the site layer as
 * roundels (see sites.ts) so there is exactly one symbol per station.
 * The remaining stations have no facility to hang on — this layer draws them,
 * in every mode, so a metro stop never degrades into a bus-stop dot.
 */
import { escapeHtml, svgEl } from "../../shared/dom";
import { drawMetroRoundel, metroLineKeyOfRoute, metroLinesText, orderMetroLines } from "./metro-symbol";
import { metroSymbolOn } from "./layers";
import type { LayerGroups } from "./layers";
import type { CityHost, CityMode } from "./context";

const STATION_LABEL_ZOOM = 1.0;

/** 这个模块用到的宿主能力（groups() 只有 main.ts 的完整宿主才有）。 */
type MetroStationHost = CityHost & { groups?: () => LayerGroups | null };

interface MetroDrawOptions {
  phase: number;
  labelMode?: string;
  mode: CityMode;
  groups?: LayerGroups;
  visTrafficSub?: Record<string, boolean>;
  phaseOnly?: boolean;
  showLabels?: boolean;
  labels: Array<Record<string, unknown>>;
}

interface StationRecord {
  key: string;
  x: number;
  y: number;
  name: string;
  phase: number;
  lines: string[];
  refs: string[];
}

export function createMetroStationLayer(ctx: MetroStationHost) {
  /**
   * cumulative=false 对应「累积 · 仅新增」：只认本阶段通车的线路，
   * 免得线网收到只剩一条线、其余阶段的站圆环还留在图上。
   */
  function stationsAt(phase: number, cumulative = true): StationRecord[] {
    const features: any[] = ctx.store.traffic?.features || [];
    const byId = new Map<string, StationRecord>();
    for (const line of features) {
      if (line.subType !== "transit_metro" || line.type !== "polyline") continue;
      if (line.isLead || line.depot) continue;
      if (line.phase > phase || phase >= (line.retirePhase ?? Infinity)) continue;
      if (!cumulative && line.phase !== phase) continue;
      const lineKey = metroLineKeyOfRoute(line.id);
      if (!lineKey) continue;
      for (const station of line.stations || []) {
        const at = station.at || [];
        const x = Number(at[0]);
        const y = Number(at[1]);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        const key = `${Math.round(x)}|${Math.round(y)}`;
        let rec = byId.get(key);
        if (!rec) {
          rec = { key, x, y, name: station.name || "", phase: line.phase, lines: [], refs: [] };
          byId.set(key, rec);
        }
        if (station.name && !rec.name) rec.name = station.name;
        if (!rec.lines.includes(lineKey)) rec.lines.push(lineKey);
        if (station.ref && !rec.refs.includes(station.ref)) rec.refs.push(station.ref);
        rec.phase = Math.min(rec.phase, line.phase);
      }
    }
    return [...byId.values()];
  }

  /** A station that already has a facility marker is drawn by sites.ts. */
  function ownedBySite(rec: StationRecord): boolean {
    const index = ctx.index();
    return rec.refs.some((ref) => index.facilityToSite.has(ref));
  }

  function draw(frag: DocumentFragment | SVGElement, opts: MetroDrawOptions) {
    const phase = opts.phase;
    const overview = opts.labelMode === "district";
    const zoom = ctx.camera.zoom;
    // 地铁关掉 / 场站勾选收起时，独立站圆环一并退场（用地模式仍当 POI 常显）。
    const groups: LayerGroups = opts.groups || ctx.groups?.() || ({} as LayerGroups);
    if (!metroSymbolOn(opts.mode, groups, opts.visTrafficSub || {})) return { count: 0 };
    const group = svgEl("g", { class: "metro-station-layer" });
    // 用地模式没有交通抽屉，阶段读法不在这里跨模式生效。
    const cumulative = opts.mode === "zoning" || !opts.phaseOnly;
    let count = 0;
    for (const station of stationsAt(phase, cumulative)) {
      if (ownedBySite(station)) continue;
      const lines = orderMetroLines(station.lines);
      const g = svgEl("g", {
        class: "metro-station feat-shape",
        "data-station": station.name,
        "data-station-lines": lines.join(","),
      });
      drawMetroRoundel(g, { x: station.x, y: station.y, r: overview ? 4.6 : 6.6, lines, overview });
      const linesText = metroLinesText(lines);
      const tip = `<b>${escapeHtml(station.name || "地铁站")}</b><span class="tip-accent">${escapeHtml(linesText)} · P${station.phase}</span><span class="tip-note">${lines.length > 1 ? "换乘站" : "地铁站"} · 点击地图上的线路可查看整条线路</span>`;
      g.onmousemove = (event: MouseEvent) => {
        ctx.tooltip.style.display = "block";
        ctx.tooltip.style.left = event.clientX + 12 + "px";
        ctx.tooltip.style.top = event.clientY + 12 + "px";
        ctx.tooltip.innerHTML = tip;
      };
      g.onmouseleave = () => {
        ctx.tooltip.style.display = "none";
      };
      g.onmousedown = (event: MouseEvent) => {
        event.stopPropagation();
      };
      group.appendChild(g);
      count += 1;
      if (opts.showLabels && !overview && zoom >= STATION_LABEL_ZOOM) {
        opts.labels.push({
          x: station.x,
          // 站名放在圆环下方：线路牌（1号线…）固定在线路中点的上方，
          // 放上面会被线路牌占位挤掉。
          y: station.y + 15,
          text: station.name,
          cls: "metro-station-label",
          priority: 86,
          force: false,
          fontSize: Math.max(2.4, 11 / zoom),
        });
      }
    }
    frag.appendChild(group);
    return { count };
  }

  return { draw, stationsAt };
}