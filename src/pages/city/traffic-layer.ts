// @ts-nocheck
/**
 * Traffic layer of the merged city workbench.
 *
 * Extracted from the old `src/pages/traffic/main.ts`.  The rule that changed:
 * this module never calls `svg.replaceChildren` and never places labels itself.
 * It appends shapes to the fragment `main.ts` passes in and pushes label
 * candidates into `opts.labels`, so the merged page keeps one collision solver
 * and one layer order.
 *
 * Merged sites (`ctx.index().trafficToSite`) are not drawn here: `sites.ts`
 * owns the single marker for a hub / depot / port.
 */
import { svgEl, escapeHtml } from "../../shared/dom";
import { appendPriorityLabels, appendSelectionTag } from "../../shared/labels";
import { shortPhaseName } from "../../shared/shell";
import { clearDraft, saveDraft } from "../../shared/storage";
import { markDraftReset, markDraftSaved, markDraftSaveFailed } from "../../shared/draftUi";
import trafficPalette from "../../shared/traffic-palette.json";
import { trafficGroupOf } from "./layers";

const METRO_LINE_ORDER = ["M1", "M2", "M3", "M4"];
const IC_GLYPH_COLORS = {
  turbine: "#f97316",
  trumpet: "#fbbf24",
  ddi: "#38bdf8",
  spui: "#a78bfa",
  directional_y: "#34d399",
  roundabout_asym: "#f472b6",
};
const IC_TYPE_LABELS = {
  turbine: "涡轮",
  trumpet: "喇叭",
  ddi: "DDI",
  spui: "SPUI",
  directional_y: "定向 Y",
  roundabout_asym: "环岛",
};
const ROUTE_CAT_STYLE = {
  road: { label: "路网", color: trafficPalette.categories.road || "#f97316" },
  rail: { label: "铁路", color: trafficPalette.categories.rail || "#1d4ed8" },
  transit: { label: "公交", color: trafficPalette.categories.transit || "#db2777" },
  air: { label: "机场", color: trafficPalette.categories.air || "#a855f7" },
  water: { label: "水运", color: trafficPalette.categories.water || "#0d9488" },
};
const CATEGORY_ORDER = ["road", "rail", "transit", "air", "water"];

export function createTrafficLayer(ctx) {
  let data = ctx.store.traffic;
  const saveStatus = () => ctx.trafficStatusEl;

  /**
   * The API/base dataset is shared until the first edit.  Cloning on demand
   * keeps read-only visits cheap; every mutation path calls this first.
   */
  function ensureMutable() {
    if (data === ctx.store.baseTraffic) {
      data = ctx.cloneBaseTraffic();
      ctx.store.traffic = data;
      ctx.bumpDataVersion();
    }
    return data;
  }

  const UI = data.meta.ui || {};
  const VIEWS = UI.views?.length ? UI.views : [{ id: "all", label: "全图", bbox: [0, 0, 1600, 1600] }];
  const DEFAULT_VIEW = VIEWS.find((v) => v.id === UI.defaultView) || VIEWS[0];

  const state = {
    phaseOnly: false,
    highlightReserve: false,
    highlightShore: false,
    readMode: "skeleton",
    corridorCode: null,
    showStops: false,
    visSub: {},
    drawing: null,
    undoStack: [],
    op: 0.95,
  };
  data.subTypes.forEach((s) => (state.visSub[s.id] = s.defaultVisible !== false));

  const subMap = Object.fromEntries(data.subTypes.map((s) => [s.id, s]));
  const TRAFFIC_COLORS = trafficPalette.subtypes;
  const TRAFFIC_CAT_COLORS = trafficPalette.categories;
  const METRO_LINE_COLORS = trafficPalette.metroLines;
  const icCatalog = () => data.interchangeCatalog || {};

  const trafficColor = (id, fallback) => TRAFFIC_COLORS[id] || fallback || "#94a3b8";
  const featureCountBySub = new Map();
  const countSubtypes = () => {
    featureCountBySub.clear();
    data.features.forEach((f) => featureCountBySub.set(f.subType, (featureCountBySub.get(f.subType) || 0) + 1));
  };
  countSubtypes();

  let trafficShapes = [];
  let shapesGroup = null;
  const metroLineChips = [];
  const routeChips = new Map();

  function metroLineKey(f) {
    if (!f || f.subType !== "transit_metro") return "";
    if (f.isLead || f.depot) return "INFRA";
    if (f.type === "point") return "";
    const byId = /^TR_M(\d+)/.exec(String(f.id || ""));
    if (byId) return `M${byId[1]}`;
    const byName = /(?:^|\D)(\d+)\s*号线/.exec(String(f.name || ""));
    return byName ? `M${byName[1]}` : "";
  }

  function featureColor(f, fallback) {
    if (f && f.subType === "transit_metro") {
      const key = metroLineKey(f);
      if (key && METRO_LINE_COLORS[key]) return METRO_LINE_COLORS[key];
    }
    return trafficColor(f?.subType, fallback || f?.color);
  }

  function readableOn(hex) {
    const raw = String(hex || "").replace("#", "");
    const full = raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw.padEnd(6, "0").slice(0, 6);
    const n = parseInt(full, 16);
    if (Number.isNaN(n)) return "#ffffff";
    const channel = (v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    const lum = 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
    return (lum + 0.05) / 0.05 > 1.05 / (lum + 0.05) ? "#0b1220" : "#ffffff";
  }

  function trafficDash(f, meta) {
    if (f.style === "tunnel") return "9 6";
    if (meta.category === "water") return "2 4";
    if (meta.category === "transit") return "7 5";
    if (meta.category === "rail") return "10 4";
    if (f.subType === "air_corridor") return "10 6";
    if (f.style === "dashed") return "7 5";
    if (f.style === "greenway") return "7 4 2 4";
    return "";
  }

  function isReservedFeature(f) {
    return (
      f.subType === "road_arterial" ||
      f.subType === "road_interchange" ||
      f.subType === "transit_metro" ||
      f.subType === "transit_tram" ||
      f.subType === "transit_brt" ||
      f.subType === "transit_bus" ||
      f.subType === "transit_microbus" ||
      f.id.startsWith("TN_") ||
      f.style === "tunnel"
    );
  }

  function labelPriority(f) {
    return subMap[f.subType]?.labelPriority ?? 30;
  }

  function isContextFeature(f) {
    return ["road_local", "road_alley", "road_collector", "road_greenway", "transit_bus", "transit_microbus"].includes(f.subType);
  }

  function displayLabel(f) {
    const raw = String(f.name || "").split(/[（(:：]/)[0].trim();
    const name = f.shortName || raw;
    const max = f.type === "polyline" ? 15 : 12;
    return name.length > max ? name.slice(0, max) + "…" : name;
  }

  function routeCode(f) {
    const text = String(f.name || "");
    const route = text.match(/\b(S\d+|G\d+|T\d+|F\d+)\b/);
    if (route) return route[0];
    const metro = text.match(/(\d+)\s*号线/);
    return metro ? `${metro[1]}号线` : "";
  }

  const selection = () => ctx.selection();
  const selectedFeatureId = () => (selection()?.kind === "feature" ? selection().id : null);
  const selectedShoreId = () => (selection()?.kind === "shore" ? selection().id : null);

  function visibleShorelinesNow() {
    return (data.shorelines || []).filter((s) => s.phase <= ctx.phase());
  }

  function shoreMeta(s) {
    const meta = (data.shoreClasses || {})[s.shoreClass];
    return (
      meta || {
        name: s.shoreClass,
        short: s.shoreClass,
        color: "#38bdf8",
        elevationM: s.elevationM || "—",
        cs2Build: "按后端岸线类型施工。",
        pattern: "solid",
        lineWidth: 3.2,
        underlayWidth: 0,
        dash: "",
        tickSpacing: 0,
        tickLength: 0,
      }
    );
  }

  function setFeatureHover(id, on) {
    if (!id) return;
    ctx.svg.querySelectorAll(`[data-feature-id="${id}"]`).forEach((el) => el.classList.toggle("is-hover-linked", on));
  }

  function setShoreHover(id, on) {
    if (!id) return;
    ctx.svg.querySelectorAll(`[data-shore-id="${id}"]`).forEach((el) => el.classList.toggle("is-hover-linked", on));
  }

  function shoreTicks(group, s, color, length, spacing) {
    const coords = s.coords || [];
    const tg = svgEl("g", { class: "shore-ticks", "pointer-events": "none" });
    for (let i = 0; i < coords.length - 1; i++) {
      const [x1, y1] = coords[i];
      const [x2, y2] = coords[i + 1];
      const dx = x2 - x1;
      const dy = y2 - y1;
      const len = Math.hypot(dx, dy);
      if (len < 2) continue;
      const ux = dx / len;
      const uy = dy / len;
      const nx = s.waterSide === "left" ? -uy : uy;
      const ny = s.waterSide === "left" ? ux : -ux;
      for (let d = spacing / 2; d < len; d += spacing) {
        const px = x1 + ux * d;
        const py = y1 + uy * d;
        tg.appendChild(
          svgEl("line", {
            x1: px,
            y1: py,
            x2: px + nx * length,
            y2: py + ny * length,
            stroke: color,
            "stroke-width": 1.6,
            "stroke-linecap": "round",
          })
        );
        if (s.shoreClass === "quay_port") {
          tg.appendChild(
            svgEl("circle", { cx: px + nx * length, cy: py + ny * length, r: 1.7, fill: color, "pointer-events": "none" })
          );
        }
      }
    }
    group.appendChild(tg);
  }

  function renderShoreLegend(visible) {
    const countEl = document.getElementById("shore-legend-count");
    const body = document.getElementById("shore-legend-body");
    if (!body) return;
    if (countEl) countEl.textContent = String(visible.length);
    const classes = data.shoreClasses || {};
    const used = [...new Set(visible.map((s) => s.shoreClass))];
    const ids = Object.keys(classes);
    used.forEach((id) => {
      if (!ids.includes(id)) ids.push(id);
    });
    const counts = {};
    visible.forEach((s) => {
      counts[s.shoreClass] = (counts[s.shoreClass] || 0) + 1;
    });
    body.innerHTML =
      ids
        .map((id) => {
          const m = classes[id] || shoreMeta({ shoreClass: id, elevationM: "—" });
          const count = counts[id] ? ` · ${counts[id]} 段` : "";
          return `<div class="shore-legend-row"><span class="shore-legend-key" style="--c:${escapeHtml(m.color)}"></span><b>${escapeHtml(m.name)}</b><span>${escapeHtml(String(m.elevationM))} m${count}</span></div>`;
        })
        .join("") +
      `<div class="shore-chips">${visible
        .map((s) => {
          const m = shoreMeta(s);
          return `<button class="shore-chip${selectedShoreId() === s.id ? " active" : ""}" data-select-shore="${escapeHtml(s.id)}" title="${escapeHtml(s.name)}">${escapeHtml(s.zone)} · ${escapeHtml(m.short || s.shoreClass)}</button>`;
        })
        .join("")}</div>` +
      `<div class="shore-legend-note">${escapeHtml(UI.copy?.shoreLegendNote || "朝水侧短齿为挡土墙 / 码头泊位 · 点击岸线或滨水道路联动")}</div>`;
    body.querySelectorAll("[data-select-shore]").forEach((btn) => {
      btn.onclick = () => {
        const hadCorridor = !!state.corridorCode;
        ctx.setSelection({ kind: "shore", id: btn.dataset.selectShore });
        ctx.tooltip.style.display = "none";
        ctx.syncSelectionUrl();
        if (hadCorridor) ctx.requestRender();
        else ctx.requestSelectionRefresh();
      };
    });
  }

  function drawReserveBadges(container, marks, occupied) {
    marks.forEach(({ x, y }) => {
      if (occupied) occupied.push({ x0: x - 17, y0: y - 8, x1: x + 17, y1: y + 8 });
      const g = svgEl("g", { class: "reserve-badge", "pointer-events": "none" });
      g.appendChild(svgEl("rect", { x: x - 17, y: y - 8, width: 34, height: 16, rx: 2, class: "reserve-badge-bg" }));
      const t = svgEl("text", { x, y: y + 1, class: "reserve-badge-text" });
      t.textContent = "预留";
      g.appendChild(t);
      container.appendChild(g);
    });
  }

  function drawRouteShields(container, feats, occupied) {
    const bounds = ctx.camera.visibleBounds(0);
    const groups = new Map();
    feats.forEach((f) => {
      if (f.type !== "polyline") return;
      if (!["road_highway", "road_express"].includes(f.subType)) return;
      const code = routeCode(f);
      if (!code) return;
      const list = groups.get(code) || [];
      list.push(f);
      groups.set(code, list);
    });
    groups.forEach((list, code) => {
      const visible = list
        .map((f) => ({
          f,
          pts: f.coords.filter((p) => p[0] >= bounds.x0 && p[0] <= bounds.x1 && p[1] >= bounds.y0 && p[1] <= bounds.y1),
        }))
        .filter((item) => item.pts.length)
        .sort((a, b) => b.pts.length - a.pts.length);
      if (!visible.length) return;
      const f = visible[0].f;
      const pts = visible[0].pts;
      const anchor = pts[Math.floor(pts.length / 2)];
      const width = Math.max(28, code.length * 8 + 10);
      const height = 17;
      const x = Math.max(bounds.x0 + 4, Math.min(bounds.x1 - width - 4, anchor[0] - width / 2));
      const y = Math.max(bounds.y0 + 4, Math.min(bounds.y1 - height - 4, anchor[1] - 46));
      const color = featureColor(f);
      if (occupied) occupied.push({ x0: x, y0: y, x1: x + width, y1: y + height });
      const g = svgEl("g", { class: "route-shield", "pointer-events": "none" });
      g.appendChild(
        svgEl("rect", {
          x,
          y,
          width,
          height,
          rx: 3,
          fill: color,
          stroke: "#ffffff",
          "stroke-width": 1.6,
          opacity: 0.96,
          class: "route-shield-bg",
        })
      );
      const text = svgEl("text", { x: x + width / 2, y: y + height / 2 + 0.5, class: "route-shield-text" });
      text.textContent = code;
      g.appendChild(text);
      container.appendChild(g);
    });
  }

  function drawMetroShields(container, feats, occupied) {
    const bounds = ctx.camera.visibleBounds(0);
    const groups = new Map();
    feats.forEach((f) => {
      if (f.type !== "polyline" || f.subType !== "transit_metro" || f.isLead || f.depot) return;
      const key = metroLineKey(f);
      if (!key) return;
      const pts = f.coords.filter((p) => p[0] >= bounds.x0 && p[0] <= bounds.x1 && p[1] >= bounds.y0 && p[1] <= bounds.y1);
      if (!pts.length) return;
      const prev = groups.get(key);
      if (!prev || pts.length > prev.pts.length) groups.set(key, { f, pts });
    });
    const selected = data.features.find((f) => f.id === selectedFeatureId());
    const selectedKey = selected ? metroLineKey(selected) : "";
    groups.forEach(({ f, pts }, key) => {
      const anchor = pts[Math.floor(pts.length / 2)];
      const label = `${key.slice(1)}号线`;
      const width = 42;
      const height = 17;
      const x = Math.max(bounds.x0 + 4, Math.min(bounds.x1 - width - 4, anchor[0] - width / 2));
      const y = Math.max(bounds.y0 + 4, Math.min(bounds.y1 - height - 4, anchor[1] - 27));
      const color = METRO_LINE_COLORS[key] || featureColor(f);
      if (occupied) occupied.push({ x0: x, y0: y, x1: x + width, y1: y + height });
      const g = svgEl("g", {
        class: "route-shield metro-shield",
        "pointer-events": "none",
        opacity: selected && selectedKey !== key ? 0.32 : 1,
      });
      g.appendChild(
        svgEl("rect", {
          x,
          y,
          width,
          height,
          rx: 3,
          fill: color,
          stroke: "#f8fafc",
          "stroke-width": 1.4,
          opacity: 0.97,
        })
      );
      const text = svgEl("text", {
        x: x + width / 2,
        y: y + height / 2 + 0.5,
        class: "metro-shield-text",
        fill: readableOn(color),
      });
      text.textContent = label;
      g.appendChild(text);
      container.appendChild(g);
    });
  }

  function drawInterchangeGlyph(g, f, px, py, sz, sel) {
    const type = f.icType || "ddi";
    const color = IC_GLYPH_COLORS[type] || f.color || "#f97316";
    if (sel) {
      g.appendChild(
        svgEl("circle", { cx: px, cy: py, r: sz + 6, fill: "none", stroke: "#ff8a5c", "stroke-width": 2.5, "pointer-events": "none" })
      );
    }
    g.appendChild(
      svgEl("circle", {
        cx: px,
        cy: py,
        r: sz + 1.5,
        fill: "rgba(15,23,42,0.94)",
        stroke: color,
        "stroke-width": sel ? 3 : 2.2,
      })
    );
    const stroke = sel ? "#fff4cf" : "#ffffff";
    const sw = sel ? 2.2 : 1.8;
    const line = (x1, y1, x2, y2) =>
      g.appendChild(
        svgEl("line", {
          x1: px + x1,
          y1: py + y1,
          x2: px + x2,
          y2: py + y2,
          stroke,
          "stroke-width": sw,
          "stroke-linecap": "round",
        })
      );
    const s = sz * 0.56;

    if (type === "turbine") {
      g.appendChild(svgEl("circle", { cx: px, cy: py, r: s * 0.9, fill: "none", stroke, "stroke-width": sw }));
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        line(dx * s * 0.7, dy * s * 0.7, dx * s * 1.35, dy * s * 1.35);
      }
    } else if (type === "trumpet") {
      g.appendChild(
        svgEl("path", {
          d: `M ${px - s} ${py + s * 0.55} C ${px - s * 0.2} ${py + s * 0.4}, ${px - s * 0.25} ${py - s * 0.65}, ${px + s * 0.85} ${py - s * 0.6} L ${px + s} ${py + s * 0.35}`,
          fill: "none",
          stroke,
          "stroke-width": sw,
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        })
      );
      g.appendChild(svgEl("circle", { cx: px - s * 0.25, cy: py + s * 0.55, r: s * 0.22, fill: "none", stroke, "stroke-width": sw }));
    } else if (type === "ddi" || type === "spui") {
      line(-s, 0, s, 0);
      line(0, -s, 0, s);
      line(-s * 0.75, -s * 0.75, s * 0.75, s * 0.75);
      line(-s * 0.75, s * 0.75, s * 0.75, -s * 0.75);
      if (type === "spui") {
        g.appendChild(svgEl("circle", { cx: px, cy: py, r: s * 0.42, fill: "none", stroke, "stroke-width": sw }));
      }
    } else if (type === "directional_y") {
      line(0, s * 0.75, 0, -s * 0.15);
      line(0, -s * 0.15, -s, -s * 0.85);
      line(0, -s * 0.15, s, -s * 0.85);
    } else if (type === "roundabout_asym") {
      g.appendChild(svgEl("circle", { cx: px, cy: py, r: s * 0.7, fill: "none", stroke, "stroke-width": sw }));
      line(0, 0, -s, -s * 0.75);
      line(0, 0, s, s * 0.75);
      line(0, 0, s * 0.9, -s * 0.45);
    } else {
      const d = `${px},${py - s} ${px + s},${py} ${px},${py + s} ${px - s},${py}`;
      g.appendChild(svgEl("polygon", { points: d, fill: "none", stroke, "stroke-width": sw }));
    }
  }

  function renderShoreLayer(container, visible) {
    const layer = svgEl("g", { class: "shore-layer" });
    const currentShore = selectedShoreId();
    const selectedFeature = data.features.find((f) => f.id === selectedFeatureId());
    const linkedShoreId = selectedFeature?.linkedShoreId;
    visible.forEach((s) => {
      const meta = shoreMeta(s);
      const isSelected = currentShore === s.id;
      const isLinked = linkedShoreId === s.id;
      const cls =
        `shore-group shore-${s.shoreClass}` +
        (isLinked ? " is-linked" : "") +
        (isSelected ? " is-selected" : "") +
        (state.highlightShore ? " is-emphasis" : "");
      const grp = svgEl("g", { class: cls, "data-shore-id": s.id, "data-linked-road-id": s.linkedRoadId || "" });
      const pts = s.coords.map((p) => p.join(",")).join(" ");
      const pattern = meta.pattern || "solid";
      const width = meta.lineWidth ?? 3.2;
      const under = meta.underlayWidth ?? 0;
      const dash = pattern === "dashed" ? meta.dash || "14 6" : pattern === "dotted" ? meta.dash || "3 6" : "";
      const tickLen = meta.tickLength || 0;
      const spacing = meta.tickSpacing || 20;

      if (under) {
        grp.appendChild(svgEl("polyline", { class: "shore-underlay", points: pts, stroke: "#0f172a", "stroke-width": under }));
      }
      if (tickLen) shoreTicks(grp, s, meta.color, tickLen, spacing);
      grp.appendChild(
        svgEl("polyline", { class: "shore-line", points: pts, stroke: meta.color, "stroke-width": width, "stroke-dasharray": dash })
      );
      const hit = svgEl("polyline", { class: "shore-hit", points: pts, "stroke-width": Math.max(14, width + 9) });
      const selectShore = (e) => {
        e.stopPropagation();
        ctx.tooltip.style.display = "none";
        const hadCorridor = !!state.corridorCode;
        if (selectedShoreId() === s.id) ctx.setSelection(null);
        else {
          ctx.setSelection({ kind: "shore", id: s.id });
          state.corridorCode = null;
        }
        ctx.syncSelectionUrl();
        if (hadCorridor) ctx.requestRender();
        else ctx.requestSelectionRefresh();
      };
      const hoverShore = (e) => {
        ctx.tooltip.style.display = "block";
        ctx.tooltip.style.left = e.clientX + 12 + "px";
        ctx.tooltip.style.top = e.clientY + 12 + "px";
        ctx.tooltip.innerHTML = `<b>${escapeHtml(s.name)}</b><span class="tip-accent">${escapeHtml(meta.name)} · P${s.phase}</span><span class="tip-note">${escapeHtml(String(s.lengthM))} m · 护壁 ${escapeHtml(String(s.elevationM))} · 退线 ${escapeHtml(String(s.setbackM))} m</span>`;
        setFeatureHover(s.linkedRoadId, true);
      };
      const leaveShore = () => {
        ctx.tooltip.style.display = "none";
        setFeatureHover(s.linkedRoadId, false);
      };
      hit.onmousedown = selectShore;
      hit.onmousemove = hoverShore;
      hit.onmouseleave = leaveShore;
      grp.appendChild(hit);

      if (state.highlightShore || isSelected || isLinked) {
        const mid = s.coords[Math.floor(s.coords.length / 2)];
        const dot = svgEl("circle", {
          cx: mid[0],
          cy: mid[1],
          r: 6,
          fill: meta.color,
          stroke: "#0f172a",
          "stroke-width": 1.5,
          class: "shore-anchor",
          "data-shore-id": s.id,
        });
        dot.onmousedown = selectShore;
        dot.onmousemove = hoverShore;
        dot.onmouseleave = leaveShore;
        grp.appendChild(dot);
      }
      layer.appendChild(grp);
    });
    container.appendChild(layer);
    return layer;
  }

  /**
   * Append the network layer.  `opts.contextOnly` is used by land-use mode:
   * whatever groups are on are drawn dimmed and non-interactive.
   */
  function draw(frag, opts) {
    const phase = opts.phase;
    const mode = opts.mode;
    const preset = opts.preset;
    const groups = opts.groups || {};
    const contextOnly = opts.contextOnly !== undefined ? !!opts.contextOnly : preset.contextRoads;
    trafficShapes = [];
    shapesGroup = svgEl("g", {
      class: "layer-traffic",
      opacity: preset.trafficLayerOpacity * (contextOnly ? 0.72 : 1),
    });
    if (contextOnly) shapesGroup.style.pointerEvents = "none";
    const visibleShorelines = opts.showShore ? visibleShorelinesNow() : [];
    const selectedFeature = data.features.find((f) => f.id === selectedFeatureId());

    if (opts.showShore) renderShoreLayer(shapesGroup, visibleShorelines);

    const activeIds = ctx.index().trafficToSite;
    const feats = data.features.filter((f) => {
      if (activeIds.has(f.id)) return false; // drawn once by the site layer
      const group = trafficGroupOf(f.subType);
      if (group && groups[group] === false) return false;
      if (state.visSub[f.subType] === false) return false;
      if (mode === "integrated" && ["transit_bus", "transit_microbus"].includes(f.subType)) return false;
      return state.phaseOnly ? f.phase === phase : f.phase <= phase;
    });

    const orderOf = (f) =>
      f.type === "point" ? (f.subType === "road_interchange" ? 105 : 99) : subMap[f.subType]?.order ?? 10;
    const currentShore = selectedShoreId();
    const reserveMarks = [];
    const labels = opts.labels;
    const interactive = !contextOnly;

    feats.sort((a, b) => orderOf(a) - orderOf(b)).forEach((f) => {
      const sel = f.id === selectedFeatureId();
      const meta = subMap[f.subType] || { width: 3, color: f.color };
      const glowReserve = state.highlightReserve && isReservedFeature(f);
      const isShoreLinked = !!(f.linkedShoreId || f.shoreType);
      const dim = (state.highlightReserve && !glowReserve) || (state.highlightShore && !isShoreLinked);
      const linkedToSelectedShore = !!currentShore && f.linkedShoreId === currentShore;
      const modeDim = interactive && state.readMode === "skeleton" && isContextFeature(f) && !sel && !linkedToSelectedShore;
      const corridorMatch = !!state.corridorCode && routeCode(f) === state.corridorCode;
      const deferred = f.deferred === true;
      const staticClass =
        "feat-shape" +
        (glowReserve ? " reserve-glow" : "") +
        (deferred ? " is-deferred" : "") +
        (corridorMatch ? " corridor-focus" : "") +
        (isShoreLinked ? " shore-linked" : "") +
        (isContextFeature(f) ? " is-context" : "") +
        (isReservedFeature(f) ? " is-reserve" : "");

      if (f.type === "polyline") {
        const pts = f.coords.map((p) => p.join(",")).join(" ");
        const strokeColor = featureColor(f, meta.color);
        const strokeW = glowReserve ? meta.width + 1.4 : meta.width;
        const dash = trafficDash(f, meta);
        if (f.style === "bridge" || meta.id === "road_highway" || meta.id === "air_runway") {
          shapesGroup.appendChild(
            svgEl("polyline", {
              points: pts,
              fill: "none",
              stroke: "#0f172a",
              "stroke-width": strokeW + 2.8,
              "stroke-linecap": "round",
              "stroke-linejoin": "round",
            })
          );
        }
        const ln = svgEl("polyline", {
          points: pts,
          fill: "none",
          stroke: strokeColor,
          "stroke-width": strokeW,
          "stroke-dasharray": dash,
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          class: staticClass,
        });
        if (interactive) bindFeat(ln, f);
        shapesGroup.appendChild(ln);
        trafficShapes.push({ el: ln, f, kind: "line", stroke: strokeColor, width: strokeW });

        if (
          opts.showLabels &&
          !modeDim &&
          !dim &&
          f.subType !== "road_local" &&
          f.subType !== "road_alley" &&
          f.subType !== "road_greenway" &&
          f.subType !== "transit_metro" &&
          (!state.corridorCode || corridorMatch || sel)
        ) {
          const m = f.coords[Math.floor(f.coords.length / 2)];
          labels.push({ x: m[0], y: m[1] - 8, text: displayLabel(f), cls: "feat-label", priority: labelPriority(f), force: sel });
        }
        if (deferred && opts.showLabels && !modeDim && !dim && (!state.corridorCode || corridorMatch)) {
          const m = f.coords[Math.floor(f.coords.length / 2)];
          reserveMarks.push({ x: m[0], y: m[1] + 18 });
        }
      } else if (f.type === "point" && f.subType === "road_interchange") {
        const [px, py] = f.coords[0];
        const sz = sel ? 14 : 11.5;
        const g = svgEl("g", { class: staticClass + " ic-glyph" + (glowReserve ? " ic-pulse" : "") });
        drawInterchangeGlyph(g, f, px, py, sz, sel);
        if (interactive) bindFeat(g, f);
        shapesGroup.appendChild(g);
        trafficShapes.push({ el: g, f, kind: "glyph", stroke: "", width: 0 });
        if (opts.showLabels && !modeDim && !dim) {
          labels.push({ x: px, y: py - sz - 8, text: displayLabel(f), cls: "feat-label", priority: 100, force: sel });
        }
        if (deferred && opts.showLabels && !modeDim && !dim) reserveMarks.push({ x: px, y: py + sz + 10 });
      } else if (f.type === "point") {
        const [px, py] = f.coords[0];
        const baseR = glowReserve ? 9.5 : 8;
        const stroke = glowReserve ? "#fde047" : "#fff";
        const c = svgEl("circle", {
          cx: px,
          cy: py,
          r: baseR,
          fill: featureColor(f, meta.color),
          stroke,
          "stroke-width": 2.5,
          class: staticClass,
        });
        if (interactive) bindFeat(c, f);
        shapesGroup.appendChild(c);
        trafficShapes.push({ el: c, f, kind: "point", stroke, width: 2.5, r: baseR });
        if (opts.showLabels && !modeDim && !dim) {
          labels.push({ x: px, y: py - 14, text: displayLabel(f), cls: "feat-label", priority: labelPriority(f), force: sel });
        }
        if (deferred && opts.showLabels && !modeDim && !dim) reserveMarks.push({ x: px, y: py + 18 });
      }
    });

    if (state.showStops && interactive) {
      const stopGroup = svgEl("g", { class: "all-stops-layer", "pointer-events": "none" });
      feats.forEach((f) => {
        const list = f.stops || f.stations;
        if (!Array.isArray(list) || !list.length) return;
        const col = featureColor(f);
        list.forEach((st) => {
          if (ctx.siteAt(st.at[0], st.at[1], phase)) return;
          stopGroup.appendChild(
            svgEl("circle", { cx: st.at[0], cy: st.at[1], r: 2.3, fill: "#ffffff", stroke: col, "stroke-width": 1.3 })
          );
        });
      });
      shapesGroup.appendChild(stopGroup);
    }

    const occupied = [];
    if (opts.showLabels && preset.showRouteShields) {
      drawRouteShields(shapesGroup, feats, occupied);
      drawMetroShields(shapesGroup, feats, occupied);
    }
    if (reserveMarks.length) drawReserveBadges(shapesGroup, reserveMarks, occupied);

    frag.appendChild(shapesGroup);
    return {
      feats,
      shoreCount: visibleShorelinesNow().length,
      shorelines: visibleShorelinesNow(),
      layer: shapesGroup,
      occupied,
    };
  }

  function bindFeat(el, f) {
    el.dataset.featureId = f.id;
    el.dataset.subType = f.subType;
    if (f.subType === "transit_metro") el.dataset.metroLine = metroLineKey(f) || "INFRA";
    if (f.linkedShoreId) el.dataset.linkedShoreId = f.linkedShoreId;
    el.onmousedown = (e) => {
      if (String(ctx.tool()).startsWith("draw_")) return;
      e.stopPropagation();
      ctx.tooltip.style.display = "none";
      const hadCorridor = !!state.corridorCode;
      if (selectedFeatureId() === f.id) ctx.setSelection(null);
      else {
        ctx.setSelection({ kind: "feature", id: f.id });
        state.corridorCode = null;
      }
      ctx.syncSelectionUrl();
      if (hadCorridor) ctx.requestRender();
      else ctx.requestSelectionRefresh();
    };
    el.ondblclick = (e) => {
      if (f.icType) {
        e.stopPropagation();
        ctx.openIcModal(f.icType);
      }
    };
    el.onmouseenter = () => {
      if (f.linkedShoreId) setShoreHover(f.linkedShoreId, true);
    };
    el.onmousemove = (e) => {
      const meta = subMap[f.subType];
      ctx.tooltip.style.display = "block";
      ctx.tooltip.style.left = e.clientX + 12 + "px";
      ctx.tooltip.style.top = e.clientY + 12 + "px";
      let extra = "";
      if (f.icType) extra = `<span class="tip-warn">点击选中后可查看现实航拍立交示例图（双击直开）</span>`;
      else if (f.linkedShoreId) extra = `<span class="tip-moss">关联岸线 ${f.linkedShoreId} · 点击查看堤岸详情</span>`;
      else if (f.shoreNote) extra = `<span class="tip-moss">${f.shoreNote}</span>`;
      else if (ctx.index().trafficToSite.has(f.id)) extra = `<span class="tip-moss">已并入设施站，点击查看合并信息</span>`;
      ctx.tooltip.innerHTML = `<b>${escapeHtml(f.name)}</b><span class="tip-accent">${escapeHtml(meta ? meta.name : "")} · P${f.phase} · ${escapeHtml(f.id)}</span><span class="tip-note">${escapeHtml(f.notes || "")}</span>${extra}`;
    };
    el.onmouseleave = () => {
      ctx.tooltip.style.display = "none";
      if (f.linkedShoreId) setShoreHover(f.linkedShoreId, false);
    };
  }

  /** Selection accents: shape classes + the one shared selection tag. */
  function decorateSelection(extra) {
    const svg = ctx.svg;
    const selectedFeature = data.features.find((f) => f.id === selectedFeatureId());
    const currentShore = selectedShoreId();
    svg.classList.toggle("has-selection", !!selectedFeature);
    svg.classList.toggle("has-shore-selection", !!currentShore);
    svg.classList.toggle("has-corridor", !!state.corridorCode);
    svg.classList.toggle("skeleton", state.readMode === "skeleton");
    svg.classList.toggle("highlight-reserve", state.highlightReserve);
    svg.classList.toggle("highlight-shore", state.highlightShore);

    const linkedShoreId = selectedFeature?.linkedShoreId;
    svg.querySelectorAll(".shore-group").forEach((grp) => {
      const id = grp.getAttribute("data-shore-id");
      grp.classList.toggle("is-selected", id === currentShore);
      grp.classList.toggle("is-linked", !!linkedShoreId && id === linkedShoreId);
    });

    for (const rec of trafficShapes) {
      const sel = rec.f.id === selectedFeatureId();
      const linked = !!currentShore && rec.f.linkedShoreId === currentShore;
      rec.el.classList.toggle("is-selected", sel);
      rec.el.classList.toggle("is-linked", linked);
      rec.el.classList.toggle("sel-glow", sel);
      if (rec.kind === "line") {
        rec.el.setAttribute("stroke", linked ? "#ffd166" : rec.stroke);
        rec.el.setAttribute("stroke-width", String(sel ? rec.width + 2.4 : linked ? rec.width + 2 : rec.width));
      } else if (rec.kind === "point") {
        rec.el.setAttribute("r", String(sel ? 10.5 : rec.r));
        rec.el.setAttribute("stroke", sel ? "#fde047" : linked ? "#ffd166" : rec.stroke);
      }
    }

    let tagged = false;
    if (selectedFeature) {
      if (selectedFeature.type !== "polyline") {
        const [px, py] = selectedFeature.coords[0];
        extra.appendChild(
          svgEl("circle", {
            cx: px,
            cy: py,
            r: selectedFeature.subType === "road_interchange" ? 21 : 13,
            fill: "none",
            stroke: "#ff8a5c",
            "stroke-width": 2.5,
          })
        );
      }
      const selStops = selectedFeature.stops || selectedFeature.stations;
      if (Array.isArray(selStops) && selStops.length) {
        const stopStroke = featureColor(selectedFeature);
        const stopLabels = [];
        selStops.forEach((st) => {
          const [sx, sy] = st.at;
          extra.appendChild(svgEl("circle", { cx: sx, cy: sy, r: 3.6, fill: "#ffffff", stroke: stopStroke, "stroke-width": 2 }));
          if (st.name && !ctx.siteAt(sx, sy, ctx.phase(), 6)) {
            stopLabels.push({ x: sx, y: sy - 7, text: st.name, cls: "stop-label", priority: 55, force: false });
          }
        });
        if (stopLabels.length) {
          appendPriorityLabels(extra, stopLabels, { charWidth: 7.5, height: 13, bounds: ctx.camera.visibleBounds(12) });
        }
      }
      const anchor =
        selectedFeature.type === "polyline"
          ? selectedFeature.coords[Math.floor(selectedFeature.coords.length / 2)]
          : selectedFeature.coords[0];
      appendSelectionTag(
        extra,
        `${String(selectedFeature.name).split("（")[0].split(" (")[0]} · P${selectedFeature.phase}`,
        anchor[0],
        anchor[1],
        { bounds: ctx.camera.visibleBounds(14), zoom: ctx.camera.zoom }
      );
      tagged = true;
    } else if (currentShore) {
      const shore = (data.shorelines || []).find((s) => s.id === currentShore);
      if (shore) {
        const meta = shoreMeta(shore);
        const anchor = shore.coords[Math.floor(shore.coords.length / 2)];
        extra.appendChild(
          svgEl("circle", { cx: anchor[0], cy: anchor[1], r: 6, fill: meta.color, stroke: "#0f172a", "stroke-width": 1.5 })
        );
        appendSelectionTag(extra, `${shore.name} · ${meta.short || meta.name}`, anchor[0], anchor[1], {
          bounds: ctx.camera.visibleBounds(14),
          zoom: ctx.camera.zoom,
        });
        tagged = true;
      }
    }
    if (state.highlightShore || currentShore) renderShoreLegend(visibleShorelinesNow());
    syncMetroLineChips();
    return tagged;
  }

  function drawEditing(frag) {
    if (ctx.tool() === "edit" && selectedFeatureId()) {
      const f = data.features.find((x) => x.id === selectedFeatureId());
      if (f) {
        if (f.type === "polyline") {
          for (let i = 0; i < f.coords.length - 1; i++) {
            const a = f.coords[i];
            const b = f.coords[i + 1];
            const mx = (a[0] + b[0]) / 2;
            const my = (a[1] + b[1]) / 2;
            const mh = svgEl("circle", { cx: mx, cy: my, r: 4.5, class: "mid-handle" });
            mh.onmousedown = (e) => {
              e.stopPropagation();
              pushUndo();
              f.coords.splice(i + 1, 0, [Math.round(mx), Math.round(my)]);
              save();
              ctx.requestRender();
            };
            frag.appendChild(mh);
          }
        }
        f.coords.forEach((pt, idx) => {
          const h = svgEl("circle", { cx: pt[0], cy: pt[1], r: 6, class: "vertex-handle" });
          h.onmousedown = (e) => {
            if (e.button === 2) {
              e.preventDefault();
              e.stopPropagation();
              if (f.type === "polyline" && f.coords.length > 2) {
                pushUndo();
                f.coords.splice(idx, 1);
                save();
                ctx.requestRender();
              }
              return;
            }
            e.stopPropagation();
            pushUndo();
            const mv = (ev) => {
              const r = ctx.svg.getBoundingClientRect();
              pt[0] = Math.round(((ev.clientX - r.left) / r.width) * 1600);
              pt[1] = Math.round(((ev.clientY - r.top) / r.height) * 1600);
              ctx.requestRender();
            };
            const up = () => {
              window.removeEventListener("mousemove", mv);
              window.removeEventListener("mouseup", up);
              save();
            };
            window.addEventListener("mousemove", mv);
            window.addEventListener("mouseup", up);
          };
          h.oncontextmenu = (e) => e.preventDefault();
          frag.appendChild(h);
        });
      }
    }
    if (state.drawing && state.drawing.length) {
      frag.appendChild(
        svgEl("polyline", {
          points: state.drawing.map((p) => p.join(",")).join(" "),
          fill: "none",
          stroke: "#38bdf8",
          "stroke-width": 3,
          "stroke-dasharray": "6 4",
        })
      );
      state.drawing.forEach((p) => frag.appendChild(svgEl("circle", { cx: p[0], cy: p[1], r: 4.5, fill: "#facc15" })));
    }
  }

  // ---- sidebar / chrome ---------------------------------------------------

  function renderInterchangeLegend() {
    const box = document.getElementById("ic-type-legend");
    if (!box) return;
    const counts = {};
    data.features
      .filter((f) => f.subType === "road_interchange" && f.phase <= ctx.phase())
      .forEach((f) => {
        counts[f.icType] = (counts[f.icType] || 0) + 1;
      });
    box.innerHTML =
      `<div class="ic-legend-title">立交型式 · ${Object.values(counts).reduce((a, b) => a + b, 0)} 处</div>` +
      Object.entries(IC_GLYPH_COLORS)
        .map(
          ([type, color]) =>
            `<div class="ic-legend-row"><span class="ic-legend-dot" style="--c:${color}"></span><b>${IC_TYPE_LABELS[type]}</b><span>${counts[type] || 0}</span></div>`
        )
        .join("");
  }

  function renderRouteLegend() {
    const box = document.getElementById("route-legend");
    if (!box) return;
    const routes = ["S1", "S2", "S3", "S4", "S5"];
    const counts = {};
    data.features
      .filter((f) => f.type === "polyline" && f.phase <= ctx.phase())
      .forEach((f) => {
        const code = routeCode(f);
        if (code) counts[code] = (counts[code] || 0) + 1;
      });
    box.innerHTML =
      `<span class="route-legend-title">干线路牌</span>` +
      routes
        .map(
          (code) =>
            `<span class="route-legend-item" title="${code} · ${counts[code] || 0} 段可见"><i>${code}</i><small>${counts[code] || 0}</small></span>`
        )
        .join("");
  }

  function syncRouteCatChips() {
    routeChips.forEach(({ button, subs }) => {
      const active = subs.filter((s) => state.visSub[s.id] !== false).length;
      const total = subs.length;
      const chipState = active === 0 ? "none" : active === total ? "all" : "partial";
      button.dataset.state = chipState;
      button.setAttribute("aria-pressed", chipState === "all" ? "true" : chipState === "none" ? "false" : "mixed");
      const count = button.querySelector(".route-cat-count");
      if (count) count.textContent = `${active}/${total}`;
      const featureCount = subs.reduce((sum, s) => sum + (featureCountBySub.get(s.id) || 0), 0);
      button.title = `${button.dataset.fullName || ""} · ${active}/${total} 类 · ${featureCount} 条 · 点击整组显隐`;
    });
    const summary = document.getElementById("route-cat-summary");
    if (summary) summary.textContent = `${data.categories.length} 类 · ${data.subTypes.length} 项`;
    const detailCount = document.getElementById("route-detail-count");
    if (detailCount) detailCount.textContent = String(data.subTypes.length);
  }

  function subtypePattern(s) {
    if (s.id === "road_interchange") return "node";
    if (s.id === "road_greenway") return "dashdot";
    if (s.category === "rail") return "rail";
    if (s.category === "transit") return "dashed";
    if (s.category === "water") return "dotted";
    if (s.id === "air_corridor") return "dashed";
    return "solid";
  }

  function buildRouteControls() {
    const cc = document.getElementById("cat-controls");
    const chipsBox = document.getElementById("route-cat-chips");
    const fSub = document.getElementById("f-sub");
    if (!cc) return;
    CATEGORY_ORDER.concat(data.categories.map((c) => c.id).filter((id) => !CATEGORY_ORDER.includes(id))).forEach((catId) => {
      const cat = data.categories.find((c) => c.id === catId);
      if (!cat) return;
      const subs = data.subTypes.filter((s) => s.category === cat.id);
      const catStyle = ROUTE_CAT_STYLE[cat.id] || { label: cat.shortName || cat.id, color: subs[0]?.color || "#94a3b8" };
      if (chipsBox) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "route-cat-chip";
        chip.dataset.cat = cat.id;
        chip.dataset.fullName = cat.name;
        chip.style.setProperty("--c", catStyle.color);
        chip.title = `${cat.name} · 点击整组显隐`;
        chip.innerHTML = `<span class="route-cat-dot"></span><span class="route-cat-name">${escapeHtml(catStyle.label)}</span><span class="route-cat-count"></span>`;
        chip.onclick = () => {
          const allOn = subs.every((s) => state.visSub[s.id] !== false);
          subs.forEach((s) => {
            state.visSub[s.id] = !allOn;
            const input = document.getElementById("chk_" + s.id);
            if (input) input.checked = !allOn;
          });
          ctx.requestRender();
        };
        chipsBox.appendChild(chip);
        routeChips.set(cat.id, { button: chip, subs });
      }
      const hdr = document.createElement("div");
      hdr.className = "cat-header";
      const title = cat.shortName || String(cat.name).replace(/^[^\u4e00-\u9fa5A-Za-z0-9]+/, "");
      hdr.innerHTML = `<span>${escapeHtml(title)}</span><button style="padding:1px 6px;font-size:11px;">全/关</button>`;
      hdr.title = cat.name;
      hdr.querySelector("button").onclick = () => {
        const allOn = subs.every((s) => state.visSub[s.id] !== false);
        subs.forEach((s) => {
          state.visSub[s.id] = !allOn;
          document.getElementById("chk_" + s.id).checked = !allOn;
        });
        ctx.requestRender();
      };
      cc.appendChild(hdr);
      subs.forEach((s) => {
        const lbl = document.createElement("label");
        lbl.className = "sub-row";
        const count = featureCountBySub.get(s.id) || 0;
        const color = trafficColor(s.id, s.color);
        lbl.title = `${s.name} · ${count} 条`;
        lbl.innerHTML = `<input type="checkbox" id="chk_${escapeHtml(s.id)}" ${state.visSub[s.id] !== false ? "checked" : ""}/><span class="line-swatch" data-pattern="${subtypePattern(s)}" style="--c:${escapeHtml(color)}"></span><span class="sub-name" title="${escapeHtml(s.name)}">${escapeHtml(s.shortName || s.name)}</span><b class="sub-count" data-subtype="${escapeHtml(s.id)}">${count}</b>`;
        lbl.querySelector("input").onchange = (e) => {
          state.visSub[s.id] = e.target.checked;
          ctx.requestRender();
        };
        cc.appendChild(lbl);
        if (fSub) {
          const opt = document.createElement("option");
          opt.value = s.id;
          opt.textContent = s.name;
          fSub.appendChild(opt);
        }
      });
    });
  }

  function buildMetroLineKey() {
    const box = document.getElementById("metro-line-chips");
    const wrap = document.getElementById("metro-line-key");
    if (!box || !wrap) return;
    box.innerHTML = "";
    metroLineChips.length = 0;
    METRO_LINE_ORDER.forEach((key) => {
      const routes = data.features.filter((f) => f.type === "polyline" && f.subType === "transit_metro" && metroLineKey(f) === key);
      if (!routes.length) return;
      const primary = routes.slice().sort((a, b) => b.coords.length - a.coords.length)[0];
      const phase = Math.min(...routes.map((f) => f.phase));
      const label = `${key.slice(1)}号线`;
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "metro-line-chip";
      chip.dataset.line = key;
      chip.style.setProperty("--c", METRO_LINE_COLORS[key] || featureColor(primary));
      chip.innerHTML = `<i aria-hidden="true"></i><span>${escapeHtml(label)}</span>`;
      chip.onclick = () => {
        if (state.visSub["transit_metro"] === false) {
          state.visSub["transit_metro"] = true;
          const input = document.getElementById("chk_transit_metro");
          if (input) input.checked = true;
        }
        if (ctx.phase() < phase) ctx.setPhase(phase);
        ctx.setSelection({ kind: "feature", id: primary.id });
        state.corridorCode = null;
        ctx.focusCoords(primary.coords);
        ctx.syncSelectionUrl();
        ctx.requestRender();
      };
      box.appendChild(chip);
      metroLineChips.push({ key, phase, primary, button: chip });
    });
    wrap.hidden = metroLineChips.length === 0;
  }

  function syncMetroLineChips() {
    const selected = data.features.find((f) => f.id === selectedFeatureId());
    const selectedKey = selected ? metroLineKey(selected) : "";
    const layerOn = state.visSub["transit_metro"] !== false;
    metroLineChips.forEach((item) => {
      const built = ctx.phase() >= item.phase;
      item.button.dataset.built = built ? "true" : "false";
      item.button.dataset.hidden = layerOn ? "false" : "true";
      item.button.classList.toggle("is-active", selectedKey === item.key);
      item.button.setAttribute("aria-pressed", selectedKey === item.key ? "true" : "false");
      const name = `${item.key.slice(1)}号线`;
      item.button.title = !layerOn
        ? `${name} · 地铁图层已关闭 · 点击开启并定位`
        : built
          ? `${name} · P${item.phase} 通车 · 点击定位并选中`
          : `${name} · P${item.phase} 通车 · 点击切换到 P${item.phase} 并定位`;
    });
  }

  /** Sidebar pieces that depend on the current phase / visible features. */
  function renderChrome(stats) {
    renderInterchangeLegend();
    renderRouteLegend();
    syncRouteCatChips();
    renderShoreLegend(stats.shorelines || visibleShorelinesNow());
    document.querySelectorAll("#cat-controls .sub-count[data-subtype]").forEach((el) => {
      const visible = stats.feats.filter((f) => f.subType === el.dataset.subtype).length;
      el.textContent = String(visible);
    });
    const readNote = document.getElementById("read-mode-note");
    if (readNote) {
      readNote.textContent =
        state.readMode === "skeleton"
          ? "骨架：突出高速、快速、主干、立交、铁路与骨干公交，支路压成城市底纹。"
          : `全量：${stats.feats.length} / ${data.features.length} 条要素，适合工程核对。`;
    }
    syncMetroLineChips();
  }

  // ---- inspector ----------------------------------------------------------

  function renderInspector() {
    const shore = selectedShoreId() ? (data.shorelines || []).find((s) => s.id === selectedShoreId()) : null;
    const f = data.features.find((x) => x.id === selectedFeatureId());
    const form = document.getElementById("insp-form");
    const shoreForm = document.getElementById("shore-form");
    if (form) form.style.display = f && !shore ? "block" : "none";
    if (shoreForm) shoreForm.style.display = shore ? "block" : "none";

    if (shore) {
      const meta = shoreMeta(shore);
      const road = shore.linkedRoadId ? data.features.find((x) => x.id === shore.linkedRoadId) : null;
      const set = (id, value) => {
        const el = document.getElementById(id);
        if (!el) return;
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.value = value;
        else el.textContent = value;
      };
      set("sf-name", shore.name);
      set("sf-class", `${meta.name} · ${meta.short}`);
      set("sf-zone", `${shore.zone} · P${shore.phase}`);
      set("sf-length", `${shore.lengthM} m`);
      set("sf-elev", `${shore.elevationM} m`);
      set("sf-setback", `${shore.setbackM} m`);
      set("sf-road", shore.linkedRoadId ? `${shore.linkedRoadId}${road ? " · " + road.name : ""}` : "无");
      set("sf-cs2", meta.cs2Build);
      set("sf-notes", shore.notes);
      const gotoRoad = document.getElementById("btn-goto-road");
      if (gotoRoad) {
        gotoRoad.hidden = !road;
        gotoRoad.onclick = () => {
          if (!road) return;
          ctx.setSelection({ kind: "feature", id: road.id });
          state.corridorCode = null;
          ctx.syncSelectionUrl();
          focusSearchFeature(road);
          ctx.requestSelectionRefresh();
        };
      }
      return;
    }
    if (!f) return;

    const code = routeCode(f);
    const corridorButton = document.getElementById("btn-corridor");
    if (corridorButton) {
      corridorButton.style.display = code ? "inline-block" : "none";
      corridorButton.textContent = state.corridorCode === code ? "退出走廊" : "整条走廊";
      corridorButton.onclick = () => {
        state.corridorCode = state.corridorCode === code ? null : code;
        ctx.requestRender();
      };
    }

    const mergeSite = ctx.index().trafficToSite.get(f.id);
    const gotoSite = document.getElementById("btn-goto-site");
    if (gotoSite) {
      gotoSite.hidden = !mergeSite;
      gotoSite.textContent = mergeSite ? `关联设施 · ${mergeSite.name}` : "";
      gotoSite.onclick = () => {
        if (!mergeSite) return;
        ctx.setSelection(ctx.siteSelection(mergeSite));
        ctx.syncSelectionUrl();
        ctx.requestSelectionRefresh();
      };
    }

    const icCard = document.getElementById("ic-preview-card");
    if (f.icType && icCatalog()[f.icType]) {
      const info = icCatalog()[f.icType];
      icCard.style.display = "block";
      document.getElementById("ic-card-badge").textContent = "★ " + info.name;
      document.getElementById("ic-card-thumb").src = info.image;
      document.getElementById("ic-card-fromto").textContent = f.fromTo || info.level;
      document.getElementById("ic-card-upgrade").textContent = f.upgradePath || "按阶段原位升级";
      document.getElementById("ic-card-ramp").textContent = f.rampSpec || info.rampRule;
    } else if (icCard) {
      icCard.style.display = "none";
    }

    const shoreCard = document.getElementById("shore-info-card");
    const linkedShore = f.linkedShoreId ? (data.shorelines || []).find((s) => s.id === f.linkedShoreId) : null;
    const gotoShore = document.getElementById("btn-goto-shore");
    if (gotoShore) gotoShore.hidden = !linkedShore;
    if (linkedShore) {
      const meta = shoreMeta(linkedShore);
      shoreCard.style.display = "block";
      shoreCard.style.border = `1px solid ${meta.color}`;
      shoreCard.innerHTML = `<div class="shore-title" style="color:${escapeHtml(meta.color)}">关联真实岸线</div><div class="shore-note">${escapeHtml(linkedShore.name)} · ${escapeHtml(meta.name)} · 退线 ${escapeHtml(String(linkedShore.setbackM))} m</div>`;
      if (gotoShore) {
        gotoShore.onclick = () => {
          ctx.setSelection({ kind: "shore", id: linkedShore.id });
          state.corridorCode = null;
          ctx.syncSelectionUrl();
          ctx.focusCoords(linkedShore.coords);
          ctx.requestSelectionRefresh();
        };
      }
    } else if (f.shoreType && f.shoreNote) {
      shoreCard.style.display = "block";
      const clr = f.shoreType === "quay" ? "#00e5ff" : f.shoreType === "natural" ? "#34d399" : "#fbbf24";
      shoreCard.style.border = `1px solid ${clr}`;
      shoreCard.innerHTML = `<div class="shore-title" style="color:${clr}">临海岸线工程标准</div><div class="shore-note">${escapeHtml(f.shoreNote || "")}</div>`;
    } else {
      shoreCard.style.display = "none";
    }

    const transitCard = document.getElementById("transit-info-card");
    if (transitCard) {
      const stopList = f.stops || f.stations;
      const isTransitDetail = (Array.isArray(stopList) && stopList.length > 0) || f.depot === true;
      if (isTransitDetail) {
        const classLabel = { brt: "BRT 快速公交", bus: "常规公交", micro: "社区微循环", tram: "有轨电车" };
        const kind = f.depot
          ? "公交停保场"
          : classLabel[f.routeClass] || (f.subType === "transit_metro" ? "地铁" : f.subType === "water_ferry" ? "水上巴士" : "公共交通");
        const badge = f.routeCode || f.shortName || f.id;
        const depotObj = f.depotRef ? data.features.find((x) => x.id === f.depotRef) : null;
        const viaHtml =
          Array.isArray(f.viaRoads) && f.viaRoads.length
            ? `<div class="transit-via"><b>经由道路</b><span>${escapeHtml(
                Array.from(
                  new Set(
                    f.viaRoads.map((rid) => {
                      const rd = data.features.find((x) => x.id === rid);
                      return rd ? String(rd.name).split("（")[0].split("(")[0].trim() : rid;
                    })
                  )
                ).join(" → ")
              )}</span></div>`
            : "";
        const metricsParts = [];
        if (f.headwayMin) metricsParts.push(`<span><b>高峰间隔</b>${f.headwayMin} 分钟</span>`);
        if (f.lengthKm) metricsParts.push(`<span><b>线长</b>${f.lengthKm} km</span>`);
        if (f.fleet) metricsParts.push(`<span><b>配车</b>${f.fleet} 辆</span>`);
        if (depotObj) metricsParts.push(`<span><b>停保场</b>${escapeHtml(String(depotObj.name).split("（")[0])}</span>`);
        if (f.blockRef) metricsParts.push(`<span><b>落位街区</b>${escapeHtml(f.blockRef)}</span>`);
        const deferredTag = f.deferred ? `<span class="transit-deferred">随对应快速路/高速通车启用</span>` : "";
        const stopsHtml =
          Array.isArray(stopList) && stopList.length
            ? `<div class="transit-stops-head">有序站点（${stopList.length} 站 · 点击定位）</div><div class="transit-stops-list">${stopList
                .map(
                  (st, idx) =>
                    `<button type="button" class="transit-stop-btn" data-sx="${st.at[0]}" data-sy="${st.at[1]}"><i>${idx + 1}</i><span>${escapeHtml(st.name)}</span></button>`
                )
                .join("")}</div>`
            : "";
        transitCard.style.display = "block";
        const badgeColor = featureColor(f);
        transitCard.innerHTML = `<div class="transit-head"><span class="transit-badge" style="background:${escapeHtml(badgeColor)};color:${readableOn(badgeColor)}">${escapeHtml(badge)}</span><b>${escapeHtml(kind)} · P${f.phase}</b>${deferredTag}</div>${metricsParts.length ? `<div class="transit-metrics">${metricsParts.join("")}</div>` : ""}${viaHtml}${stopsHtml}`;
        transitCard.querySelectorAll(".transit-stop-btn").forEach((btn) => {
          btn.onclick = () => {
            const sx = Number(btn.dataset.sx);
            const sy = Number(btn.dataset.sy);
            ctx.focusBox(sx - 130, sy - 100, sx + 130, sy + 100);
          };
        });
      } else {
        transitCard.style.display = "none";
      }
    }

    document.getElementById("f-name").value = f.name;
    document.getElementById("f-sub").value = f.subType;
    document.getElementById("f-phase").value = f.phase;
    document.getElementById("f-style").value = f.style || "solid";
    document.getElementById("f-notes").value = f.notes;
  }

  function focusSearchFeature(f) {
    const anchor = f.type === "polyline" ? f.coords[Math.floor(f.coords.length / 2)] : f.coords[0];
    ctx.focusBox(anchor[0] - 180, anchor[1] - 130, anchor[0] + 180, anchor[1] + 130);
  }
  function focusShore(s) {
    const anchor = s.coords[Math.floor(s.coords.length / 2)];
    ctx.focusBox(anchor[0] - 180, anchor[1] - 130, anchor[0] + 180, anchor[1] + 130);
  }

  // ---- mutations ----------------------------------------------------------

  function pushUndo() {
    ensureMutable();
    state.undoStack.push(JSON.stringify(data));
    if (state.undoStack.length > 25) state.undoStack.shift();
  }

  function save() {
    countSubtypes();
    const result = saveDraft("traffic", data, ctx.contentHash, ctx.store.baseTraffic);
    if (result.ok) markDraftSaved(saveStatus(), result.savedAt);
    else markDraftSaveFailed(saveStatus(), result.error || "本地存储写入失败");
    ctx.bumpDataVersion();
    return result.ok;
  }

  function setData(next) {
    data = next;
    ctx.store.traffic = next;
    countSubtypes();
    ctx.bumpDataVersion();
  }

  function undo() {
    if (!state.undoStack.length) return;
    setData(JSON.parse(state.undoStack.pop()));
    ctx.setSelection(null);
    state.corridorCode = null;
    save();
    buildMetroLineKey();
    ctx.requestRender();
  }

  function setReadMode(mode, silent) {
    state.readMode = mode === "full" ? "full" : "skeleton";
    document.querySelectorAll("#read-mode-group button").forEach((b) => {
      b.classList.toggle("active", b.dataset.read === state.readMode);
    });
    if (!silent) ctx.requestRender();
  }

  function setTool(tool) {
    if (tool !== "select" && ctx.mode() !== "zoning") ensureMutable();
    state.drawing = null;
    if (tool !== "edit") state.corridorCode = null;
  }

  function commitDraw() {
    if (!state.drawing || state.drawing.length < 2) return;
    ensureMutable();
    pushUndo();
    const id = "RD_NEW_" + Math.floor(Math.random() * 900 + 100);
    data.features.push({
      id,
      name: "新增曲线道路/线路",
      category: "road",
      subType: "road_collector",
      phase: ctx.phase(),
      type: "polyline",
      color: "#38bdf8",
      style: "solid",
      notes: "手动新增有机线路。",
      coords: state.drawing,
    });
    state.drawing = null;
    save();
    ctx.setSelection({ kind: "feature", id });
    ctx.setTool("edit");
    ctx.requestRender();
  }

  function addPoint(pt) {
    ensureMutable();
    pushUndo();
    const id = "IC_NEW_" + Math.floor(Math.random() * 900 + 100);
    data.features.push({
      id,
      name: "新增交通枢纽/立交点",
      category: "road",
      subType: "road_interchange",
      phase: ctx.phase(),
      type: "point",
      color: "#f97316",
      icType: "trumpet",
      icCode: "喇叭",
      fromTo: "高速 × 快速路",
      notes: "手动标注立交节点。",
      coords: [pt],
    });
    save();
    ctx.setSelection({ kind: "feature", id });
    ctx.setTool("edit");
    ctx.requestRender();
  }

  function deleteSelected() {
    if (!selectedFeatureId()) return;
    ensureMutable();
    pushUndo();
    data.features = data.features.filter((x) => x.id !== selectedFeatureId());
    ctx.setSelection(null);
    state.corridorCode = null;
    ctx.syncSelectionUrl();
    save();
    buildMetroLineKey();
    ctx.requestRender();
  }

  function resetToBase() {
    clearDraft("traffic");
    markDraftReset(saveStatus());
    setData(ctx.cloneBaseTraffic());
    buildMetroLineKey();
    ctx.setSelection(null);
    state.corridorCode = null;
    ctx.syncSelectionUrl();
    ctx.requestRender();
  }

  // ---- search entries -----------------------------------------------------

  function searchEntries(query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return [];
    const entries = [];
    data.features
      .filter(
        (f) =>
          f.id.toLowerCase().includes(q) ||
          String(f.name).toLowerCase().includes(q) ||
          String(f.notes).toLowerCase().includes(q)
      )
      .slice(0, 8)
      .forEach((f) =>
        entries.push({
          kind: "feature",
          id: f.id,
          name: f.name,
          meta: `${f.id} · ${subMap[f.subType]?.shortName || subMap[f.subType]?.name || f.subType} · P${f.phase}`,
        })
      );
    (data.shorelines || [])
      .filter(
        (s) =>
          s.id.toLowerCase().includes(q) || String(s.name).toLowerCase().includes(q) || String(s.notes).toLowerCase().includes(q)
      )
      .slice(0, 5)
      .forEach((s) => entries.push({ kind: "shore", id: s.id, name: s.name, meta: `${s.id} · 岸线 · P${s.phase}` }));
    return entries;
  }

  function selectEntry(entry) {
    const hadCorridor = !!state.corridorCode;
    state.corridorCode = null;
    if (entry.kind === "shore") {
      const shore = (data.shorelines || []).find((s) => s.id === entry.id);
      if (!shore) return;
      ctx.setSelection({ kind: "shore", id: shore.id });
      focusShore(shore);
    } else {
      const feature = data.features.find((f) => f.id === entry.id);
      if (!feature) return;
      ctx.setSelection({ kind: "feature", id: feature.id });
      focusSearchFeature(feature);
    }
    ctx.syncSelectionUrl();
    if (hadCorridor) ctx.requestRender();
    else ctx.requestSelectionRefresh();
  }

  // ---- interchange gallery modal -----------------------------------------

  const modalBg = document.getElementById("ic-modal-backdrop");
  const modalTabs = document.getElementById("modal-ic-tabs");
  let activeModalIc = Object.keys(icCatalog())[0] || "turbine";

  function openIcModal(icKey) {
    if (!modalBg) return;
    const keys = Object.keys(icCatalog());
    if (!icCatalog()[icKey]) icKey = keys[0];
    activeModalIc = icKey;
    const info = icCatalog()[icKey];
    if (!info) return;
    document.getElementById("modal-ic-title").textContent = info.name;
    document.getElementById("modal-ic-level").textContent = "适用道路级别：" + info.level;
    document.getElementById("modal-ic-img").src = info.image;
    document.getElementById("modal-ic-cap").textContent = `现实世界航拍实景参考 — ${info.name}（本地高清缓存）`;
    document.getElementById("modal-ic-pros").textContent = info.pros;
    document.getElementById("modal-ic-cs2").textContent = info.cs2Build;
    document.getElementById("modal-ic-ramp").textContent = info.rampRule;

    modalTabs.innerHTML = "";
    keys.forEach((k) => {
      const b = document.createElement("button");
      b.className = "ic-tab" + (k === icKey ? " active" : "");
      b.textContent = icCatalog()[k].short;
      b.onclick = () => openIcModal(k);
      modalTabs.appendChild(b);
    });

    const nodes = data.features.filter((f) => f.icType === icKey);
    const chipBox = document.getElementById("modal-ic-nodes");
    chipBox.innerHTML = "";
    nodes.forEach((n) => {
      const ch = document.createElement("button");
      ch.className = "ic-node-chip";
      ch.textContent = `P${n.phase} · ${n.name.split("：")[0]} (${n.id})`;
      ch.onclick = () => {
        closeIcModal();
        if (ctx.phase() < n.phase) ctx.setPhase(n.phase);
        ctx.setSelection({ kind: "feature", id: n.id });
        const [nx, ny] = n.coords[0];
        ctx.focusBox(nx - 220, ny - 180, nx + 220, ny + 180);
        ctx.requestRender();
      };
      chipBox.appendChild(ch);
    });

    modalBg.style.display = "flex";
  }
  function closeIcModal() {
    if (modalBg) modalBg.style.display = "none";
  }
  function icModalOpen() {
    return modalBg?.style.display === "flex";
  }

  // Modal chrome is wired once, at boot.
  document.getElementById("btn-close-modal")?.addEventListener("click", closeIcModal);
  if (modalBg) modalBg.addEventListener("click", (event) => {
    if (event.target === modalBg) closeIcModal();
  });
  document.getElementById("btn-open-ic-modal")?.addEventListener("click", () => {
    const sel = data.features.find((x) => x.id === selectedFeatureId());
    if (sel && sel.icType) openIcModal(sel.icType);
  });
  document.getElementById("ic-card-thumb")?.addEventListener("click", () => {
    const sel = data.features.find((x) => x.id === selectedFeatureId());
    if (sel && sel.icType) openIcModal(sel.icType);
  });

  function buildViewSheet() {
    const pObj = data.phases.find((p) => p.id === ctx.phase());
    const mode = state.readMode === "skeleton" ? "骨架" : "全量";
    const focus = selectedShoreId()
      ? `选中岸线 ${selectedShoreId()}`
      : selectedFeatureId()
        ? `选中 ${selectedFeatureId()}`
        : "当前视口";
    return {
      title: "宣彤市 · 路网交通",
      subtitle: `${pObj?.code || "P"} ${pObj ? shortPhaseName(pObj.name, 14) : ""} · ${mode}阅读 · ${focus}`,
      svg: ctx.svg,
      camera: ctx.camera,
      baseImage: document.getElementById("img-master"),
      legend: [
        { label: "高速", color: "#f97316" },
        { label: "快速", color: "#fb7185" },
        { label: "主干", color: "#facc15" },
        { label: "支道", color: "#38bdf8" },
        { label: "立交", color: "#f97316" },
        { label: "1号线", color: METRO_LINE_COLORS.M1 },
        { label: "2号线", color: METRO_LINE_COLORS.M2 },
        { label: "3号线", color: METRO_LINE_COLORS.M3 },
        { label: "4号线", color: METRO_LINE_COLORS.M4 },
      ],
      footerRight: `${data.features.length} 条要素 · ${(data.shorelines || []).length} 段岸线`,
      baseName: "xuantong-traffic-view",
      opacity: state.op,
      statusEl: saveStatus(),
    };
  }

  return {
    state,
    views: VIEWS,
    defaultView: DEFAULT_VIEW,
    getData: () => data,
    setData,
    setOpacity: (value) => {
      state.op = value;
    },
    setPhaseOnly(on) {
      state.phaseOnly = !!on;
    },
    setReserveHighlight(on) {
      state.highlightReserve = !!on;
      if (on) state.highlightShore = false;
    },
    setShoreHighlight(on) {
      state.highlightShore = !!on;
      if (on) state.highlightReserve = false;
    },
    setTool,
    setReadMode,
    draw,
    drawEditing,
    decorateSelection,
    renderChrome,
    renderInspector,
    buildControls() {
      buildRouteControls();
      buildMetroLineKey();
      syncRouteCatChips();
    },
    resetVisibility() {
      data.subTypes.forEach((s) => {
        state.visSub[s.id] = s.defaultVisible !== false;
        const input = document.getElementById("chk_" + s.id);
        if (input) input.checked = state.visSub[s.id];
      });
      syncRouteCatChips();
    },
    searchEntries,
    selectEntry,
    focusSearchFeature,
    focusShore,
    pushUndo,
    ensureMutable,
    save,
    undo,
    commitDraw,
    addPoint,
    deleteSelected,
    resetToBase,
    setDrawing(points) {
      state.drawing = points;
    },
    drawing: () => state.drawing,
    corridorOn: () => !!state.corridorCode,
    setCorridor(code) {
      state.corridorCode = code;
    },
    clearSelectionState() {
      state.corridorCode = null;
    },
    openIcModal,
    closeIcModal,
    icModalOpen,
    buildViewSheet,
    visibleShorelines: visibleShorelinesNow,
    canAddPoint: () => false,
  };
}