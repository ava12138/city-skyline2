// @ts-nocheck
/**
 * Site layer: one clickable marker per real-world hub / depot / port / terminal.
 *
 * Both sides of the merge converge here.  Traffic-mode point features that the
 * city index merged into a zoning facility are *not* drawn by the traffic
 * layer any more, and facilities are not drawn by the zoning layer any more.
 * That is what removes the "机务段 / 总站 两个点" problem at its root.
 */
import { escapeHtml, svgEl } from "../../shared/dom";
import { activeSites, type SiteRef } from "../../shared/cityIndex";
import { MODE_PRESETS } from "./layers";
import zonePalette from "../../shared/zone-palette.json";
import trafficPalette from "../../shared/traffic-palette.json";

const FACILITY_COLORS = zonePalette.facilities;
const TRAFFIC_COLORS = trafficPalette.subtypes;
const STATION_BUFFER_PX = 6;

const FACILITY_SHORT = {
  fac_gov: "政务行政",
  fac_edu: "教育学校",
  fac_health: "医疗殡葬",
  fac_safety: "消防治安",
  fac_utility: "水电市政",
  fac_stop: "公交电车",
  fac_hub: "客运枢纽",
  fac_freight: "货运港区",
  fac_green: "公园绿道",
};

export function facilityColorOf(layerId, fallback) {
  return FACILITY_COLORS[layerId] || fallback || "#94a3b8";
}

export function trafficColorOf(subType, fallback) {
  return TRAFFIC_COLORS[subType] || fallback || "#94a3b8";
}

export function facilityGlyph(g, layer, px, py, r) {
  const s = r * 0.62;
  const stroke = "#ffffff";
  const sw = 1.5;
  const add = (tag, attrs) =>
    g.appendChild(
      svgEl(tag, {
        ...attrs,
        fill: "none",
        stroke,
        "stroke-width": sw,
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "pointer-events": "none",
      })
    );
  if (layer === "fac_gov") {
    add("path", { d: `M ${px - s} ${py} L ${px} ${py - s * 0.85} L ${px + s} ${py} Z` });
    add("line", { x1: px - s * 0.7, y1: py, x2: px - s * 0.7, y2: py + s * 0.75 });
    add("line", { x1: px, y1: py, x2: px, y2: py + s * 0.75 });
    add("line", { x1: px + s * 0.7, y1: py, x2: px + s * 0.7, y2: py + s * 0.75 });
  } else if (layer === "fac_edu") {
    add("path", { d: `M ${px - s} ${py - s * 0.45} L ${px} ${py - s * 0.9} L ${px + s} ${py - s * 0.45} Z` });
    add("line", { x1: px - s * 0.8, y1: py - s * 0.2, x2: px + s * 0.8, y2: py - s * 0.2 });
    add("line", { x1: px, y1: py - s * 0.2, x2: px, y2: py + s * 0.55 });
    add("line", { x1: px - s * 0.6, y1: py + s * 0.55, x2: px + s * 0.6, y2: py + s * 0.55 });
  } else if (layer === "fac_health") {
    add("line", { x1: px - s * 0.75, y1: py, x2: px + s * 0.75, y2: py });
    add("line", { x1: px, y1: py - s * 0.75, x2: px, y2: py + s * 0.75 });
  } else if (layer === "fac_safety") {
    add("path", { d: `M ${px} ${py - s} L ${px + s * 0.85} ${py - s * 0.65} L ${px + s * 0.7} ${py + s * 0.25} L ${px} ${py + s} L ${px - s * 0.7} ${py + s * 0.25} L ${px - s * 0.85} ${py - s * 0.65} Z` });
    add("line", { x1: px, y1: py - s * 0.2, x2: px, y2: py + s * 0.3 });
  } else if (layer === "fac_utility") {
    add("path", { d: `M ${px - s * 0.25} ${py - s} L ${px + s * 0.55} ${py - s * 0.2} L ${px + s * 0.05} ${py - s * 0.2} L ${px + s * 0.35} ${py + s} L ${px - s * 0.55} ${py + s * 0.05} L ${px - s * 0.05} ${py + s * 0.05} Z` });
  } else if (layer === "fac_stop" || layer === "fac_hub") {
    add("rect", { x: px - s, y: py - s, width: 2 * s, height: 1.6 * s, rx: s * 0.3 });
    if (layer === "fac_hub") add("line", { x1: px, y1: py - s, x2: px, y2: py + s * 0.6 });
    add("line", { x1: px - s, y1: py, x2: px + s, y2: py });
  } else if (layer === "fac_freight") {
    add("rect", { x: px - s, y: py - s * 0.65, width: 2 * s, height: 1.3 * s });
    add("line", { x1: px - s / 3, y1: py - s * 0.65, x2: px - s / 3, y2: py + s * 0.65 });
    add("line", { x1: px + s / 3, y1: py - s * 0.65, x2: px + s / 3, y2: py + s * 0.65 });
  } else if (layer === "fac_green") {
    add("polygon", { points: [[px, py - s], [px + s, py + s * 0.5], [px - s, py + s * 0.5]].map((p) => p.join(",")).join(" ") });
    add("line", { x1: px, y1: py + s * 0.5, x2: px, y2: py + s });
  } else {
    add("circle", { cx: px, cy: py, r: s * 0.45 });
  }
}

export function createSiteLayer(ctx) {
  /** facility id / traffic feature id → rendered `<g>` */
  const shapes = new Map();

  function sitesForMode(mode, phase) {
    const sites = activeSites(ctx.index(), phase);
    if (mode === "zoning") {
      // Land-use mode shows the land side only; a retired facility leaves the map
      // even when its network node keeps running.
      return sites.filter((site) => site.facility && phase < (site.facility.retirePhase ?? 6));
    }
    return sites;
  }

  function visibility(mode, site, phase, opts) {
    if (opts.showSites === false) return false;
    const siteMode = opts.siteMode || "all";
    if (siteMode === "none") return false;
    if (site.facility) {
      if (opts.visFac && opts.visFac[site.facility.layer] === false) return false;
      if (siteMode === "traffic") return ["fac_hub", "fac_stop", "fac_freight"].includes(site.facility.layer);
      return true;
    }
    // Network-only sites are traffic-side objects; land-use mode has no switch for them.
    if (mode === "zoning") return false;
    const subType = site.trafficPoints[0]?.subType;
    if (subType && opts.visTrafficSub && opts.visTrafficSub[subType] === false) return false;
    return true;
  }

  function draw(frag, opts) {
    const phase = opts.phase;
    const mode = opts.mode;
    const preset = MODE_PRESETS[mode];
    const overview = opts.labelMode === "district";
    const group = svgEl("g", { class: "facility-layer", opacity: preset.siteOpacity });
    const list = sitesForMode(mode, phase);
    let drawn = 0;
    let facilityCount = 0;
    let trafficPoints = 0;
    list.forEach((site) => {
      if (!visibility(mode, site, phase, opts)) return;
      const selection = ctx.selection();
      const sel = selection?.kind === "facility" && (selection.id === site.id || selection.trafficIds?.includes(site.id));
      const [px, py] = site.coords;
      const g = svgEl("g", {
        class: "feat-shape fac-pin",
        "data-fac-layer": site.facility?.layer || site.layerId,
        "data-fac-id": site.facility?.id || "",
        "data-site-id": site.id,
        "data-site-kind": site.kind,
        "data-site-roles": String(site.trafficPoints.length),
      });
      const radius = sel ? 9.5 : overview ? 4.6 : 7.2;
      g.appendChild(
        svgEl("circle", {
          cx: px,
          cy: py,
          r: radius,
          fill: site.color,
          stroke: sel ? "#facc15" : "#ffffff",
          "stroke-width": overview ? 1.3 : 2.2,
        })
      );
      if (!overview || sel) facilityGlyph(g, site.facility?.layer || site.layerId, px, py, radius);
      g.onmousedown = (event) => {
        if (ctx.toolsBlockSelection?.()) return;
        event.stopPropagation();
        const current = ctx.selection();
        const selected = current?.kind === "facility" && current.id === (site.facility?.id || site.id);
        ctx.setSelection(selected ? null : ctx.siteSelection(site));
        ctx.requestSelectionRefresh();
      };
      g.onmousemove = (event) => {
        const layerName = site.facility
          ? FACILITY_SHORT[site.facility.layer] || site.facility.layer
          : site.trafficPoints[0]?.subType || site.layerId;
        const roles =
          site.trafficPoints.length > 1
            ? `<span class="tip-moss">交通侧 ${site.trafficPoints.length} 个角色 · 点击查看合并信息</span>`
            : "";
        ctx.tooltip.style.display = "block";
        ctx.tooltip.style.left = event.clientX + 12 + "px";
        ctx.tooltip.style.top = event.clientY + 12 + "px";
        ctx.tooltip.innerHTML = `<b>${escapeHtml(site.name)}</b><span class="tip-warn">${escapeHtml(String(layerName))} · P${site.phase}</span><span class="tip-note">${escapeHtml(site.notes || "")}</span>${roles}`;
      };
      g.onmouseleave = () => {
        ctx.tooltip.style.display = "none";
      };
      shapes.set(site.id, g);
      if (site.facility) shapes.set(site.facility.id, g);
      group.appendChild(g);
      drawn += 1;
      if (site.facility) facilityCount += 1;
      trafficPoints += site.trafficPoints.length;
      if (opts.showLabels && opts.labelMode !== "district" && site.id !== selection?.id) {
        opts.labels.push({
          x: px,
          y: py - 11,
          text: site.shortName || site.name.split("(")[0].trim().slice(0, 6),
          cls: "fac-label",
          priority: opts.labelMode === "detail" ? 26 : 35,
          force: false,
          fontSize: Math.max(2.2, 11 / ctx.camera.zoom),
        });
      }
    });
    frag.appendChild(group);
    return { count: drawn, group, facilityCount, trafficPoints };
  }

  /** Keep stop dots from stacking a white dot on top of a site marker. */
  function siteAt(x, y, phase, tolerance = STATION_BUFFER_PX) {
    return activeSites(ctx.index(), phase).find(
      (site) => Math.hypot(site.coords[0] - x, site.coords[1] - y) <= tolerance
    );
  }

  function applySelection() {
    const selection = ctx.selection();
    const activeId = selection?.kind === "facility" ? selection.id : null;
    const trafficIds = selection?.kind === "facility" ? selection.trafficIds || [] : [];
    shapes.forEach((el, id) => {
      el.classList.toggle("is-selected", !!activeId && (id === activeId || trafficIds.includes(id)));
    });
  }

  function decorateSelection(extra) {
    const selection = ctx.selection();
    if (!selection || selection.kind !== "facility") return false;
    const site = ctx.index().byId.get(selection.id) || findSiteByTraffic(selection.id);
    if (!site) return false;
    const [px, py] = site.coords;
    extra.appendChild(
      svgEl("circle", { cx: px, cy: py, r: 14.5, fill: "none", stroke: "#ff8a5c", "stroke-width": 2.5 })
    );
    return true;
  }

  function findSiteByTraffic(id) {
    return ctx.index().trafficToSite.get(id) || null;
  }

  function siteOfSelection(selection) {
    if (!selection || selection.kind !== "facility") return null;
    return ctx.index().byId.get(selection.id) || findSiteByTraffic(selection.id);
  }

  function buildFacilityCard(site) {
    const facility = site.facility;
    const layerMeta = facility
      ? FACILITY_SHORT[facility.layer] || facility.layer
      : site.trafficPoints[0]?.subType || site.layerId;
    const accessId = facility ? facility.roadAccessRef || facility.accessRef : null;
    const access = accessId ? ctx.store.traffic.features.find((f) => f.id === accessId) : null;
    const status = facility
      ? [facility.planningStatus, facility.accessStatus, facility.retirePhase && "P" + facility.retirePhase + " 退出"]
          .filter(Boolean)
          .join(" · ")
      : "";
    const roles = site.trafficPoints.length
      ? `<div class="site-roles"><div class="site-roles-head">交通侧角色（${site.trafficPoints.length}）</div>${site.trafficPoints
          .map(
            (point) =>
              `<button type="button" class="site-role" data-role-id="${escapeHtml(point.id)}"><b>${escapeHtml(point.name)}</b><small>${escapeHtml(point.id)} · ${escapeHtml(point.subType || "")} · P${point.phase}</small></button>`
          )
          .join("")}</div>`
      : "";
    const refs = site.stationRefs.length
      ? `<div class="site-refs"><div class="site-refs-head">线路停靠（${site.stationRefs.length}）</div>${Array.from(
          new Map(site.stationRefs.map((ref) => [ref.routeId, ref])).values()
        )
          .slice(0, 12)
          .map(
            (ref) =>
              `<button type="button" class="site-ref" data-route-id="${escapeHtml(ref.routeId)}">${escapeHtml(ref.routeName.split("（")[0])}</button>`
          )
          .join("")}</div>`
      : "";
    return {
      html: `<div class="site-head"><b>${escapeHtml(site.name)}</b><span>${escapeHtml(layerMeta)} · P${site.phase}</span></div>` +
        (site.kind === "facility" ? `<div class="site-note">用地侧设施 ${escapeHtml(site.id)}</div>` : "") +
        (access
          ? `<div class="site-access">接入道路 <button type="button" class="cross-link" id="btn-site-access">${escapeHtml(access.name.split("（")[0])}</button> · P${access.phase} 开通</div>`
          : "") +
        (status ? `<div class="site-status">${escapeHtml(status)}</div>` : "") +
        roles +
        refs +
        `<div class="site-note">${escapeHtml(site.notes || "")}</div>`,
      access,
    };
  }

  return {
    draw,
    applySelection,
    decorateSelection,
    siteAt,
    siteOfSelection,
    buildFacilityCard,
    findSiteByTraffic,
  };
}