// @ts-nocheck
import "../../styles/tokens.css";
import "../../styles/shell.css";
import "./style.css";
import { loadWorkbenchState, clone } from "../../shared/data";
import { downloadJSON, downloadText, escapeHtml, svgEl } from "../../shared/dom";
import { strategyPolygonPath } from "../../shared/strategyGeometry";
import { Camera } from "../../shared/camera";
import { clearDraft, loadDraft, saveDraft } from "../../shared/storage";
import { applyDraftLoadStatus, markDraftExported, markDraftReset, markDraftSaved, markDraftSaveFailed, markImportApplied, markImportFailed } from "../../shared/draftUi";
import { buildProposal, downloadProposal } from "../../shared/proposal";
import { validateTrafficImport } from "../../shared/importValidate";
import { initLayout } from "../../shared/layout";
import { initShell, setBuildBadge, setCampaign, showFatal, shortPhaseName } from "../../shared/shell";
import { appendPriorityLabels, appendSelectionTag, type LabelCandidate } from "../../shared/labels";
import { populatePhaseSelect, renderGuide, renderPhaseButtons, renderViewButtons, findView } from "../../shared/ui";
import { showContractWarnings, validateWorkbenchContracts } from "../../shared/contract";
import { readSharedPhase, writeSharedPhase } from "../../shared/phase";
import trafficPalette from "../../shared/traffic-palette.json";
import type { ViewSheetOptions } from "../../shared/export";
import type { TrafficData } from "../../shared/types";

initShell();
initLayout();

const workbench = await loadWorkbenchState(["strategy", "traffic"]).catch((error) => {
  showFatal(`无法连接规划后端：${String(error?.message || error)}\n请先在项目根目录运行 start.bat`);
  throw error;
});
const CONTENT_HASH: string = workbench.manifest.contentHash;
const BUILD_ID: string = workbench.manifest.buildId;
const draftResult = loadDraft<TrafficData>("traffic", CONTENT_HASH);
let data: TrafficData = draftResult.status === "fresh" && draftResult.data ? draftResult.data : clone(workbench.traffic);
let staleDraft: TrafficData | null = draftResult.status === "stale" ? draftResult.data : null;
const BASE = workbench.traffic;
const strat = workbench.strategy;
const icCatalog = data.interchangeCatalog || {};
const saveStatus = document.getElementById("save-status");
const staleExportButton = document.getElementById("btn-export-stale");
const proposalButton = document.getElementById("btn-export-proposal");
applyDraftLoadStatus(saveStatus, draftResult);
if (staleExportButton) staleExportButton.hidden = !staleDraft;
if (proposalButton) proposalButton.disabled = !!staleDraft;
setBuildBadge(BUILD_ID);

  const UI = data.meta.ui || {};
  const VIEWS = UI.views?.length ? UI.views : [{id:"all",label:"全图",bbox:[0,0,1600,1600]}];
  const DEFAULT_VIEW = findView(VIEWS, UI.defaultView) || VIEWS[0];
  const defaultPhase = typeof UI.defaultPhase === "number" ? UI.defaultPhase : 5;
  const sharedPhase = readSharedPhase(defaultPhase);
  const initialPhase = sharedPhase >= 1 && sharedPhase <= 5 ? sharedPhase : defaultPhase;
  const state = {
    phase: initialPhase, phaseOnly:false, highlightReserve:false, highlightShore:false, highlightIcType:null,
    readMode:"skeleton", corridorCode:null,
    showStratRef:true, showLabels:true, showStops:false,
    tool:"select", selectedId:null, selectedShoreId:null, op:0.95, visSub:{},
    drawing:null, undoStack:[]
  };
  data.subTypes.forEach(s => state.visSub[s.id] = s.defaultVisible !== false);
  const subMap = Object.fromEntries(data.subTypes.map(s => [s.id, s]));
  const TRAFFIC_COLORS = trafficPalette.subtypes as Record<string, string>;
  const TRAFFIC_CAT_COLORS = trafficPalette.categories as Record<string, string>;
  const METRO_LINE_COLORS = trafficPalette.metroLines as Record<string, string>;
  const METRO_LINE_ORDER = ["M1", "M2", "M3", "M4"];
  const trafficColor = (id: string, fallback?: string) => TRAFFIC_COLORS[id] || fallback || "#94a3b8";
  function metroLineKey(f: any): string {
    if (!f || f.subType !== "transit_metro") return "";
    if (f.isLead || f.depot) return "INFRA";
    if (f.type === "point") return "";
    const byId = /^TR_M(\d+)/.exec(String(f.id || ""));
    if (byId) return `M${byId[1]}`;
    const byName = /(?:^|\D)(\d+)\s*号线/.exec(String(f.name || ""));
    return byName ? `M${byName[1]}` : "";
  }
  function featureColor(f: any, fallback?: string): string {
    if (f && f.subType === "transit_metro") {
      const key = metroLineKey(f);
      if (key && METRO_LINE_COLORS[key]) return METRO_LINE_COLORS[key];
    }
    return trafficColor(f?.subType, fallback || f?.color);
  }
  function readableOn(hex: string): string {
    const raw = String(hex || "").replace("#", "");
    const full = raw.length === 3 ? raw.split("").map(c => c + c).join("") : raw.padEnd(6, "0").slice(0, 6);
    const n = parseInt(full, 16);
    if (Number.isNaN(n)) return "#ffffff";
    const channel = (v: number) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    const lum = 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
    return (lum + 0.05) / 0.05 > 1.05 / (lum + 0.05) ? "#0b1220" : "#ffffff";
  }
  const featureCountBySub = new Map<string, number>();
  data.features.forEach(f => featureCountBySub.set(f.subType, (featureCountBySub.get(f.subType) || 0) + 1));
  function trafficDash(f: any, meta: any): string {
    if (f.style === "tunnel") return "9 6";
    if (meta.category === "water") return "2 4";
    if (meta.category === "transit") return "7 5";
    if (meta.category === "rail") return "10 4";
    if (f.subType === "air_corridor") return "10 6";
    if (f.style === "dashed") return "7 5";
    if (f.style === "greenway") return "7 4 2 4";
    return "";
  }
  const initialQuery = new URLSearchParams(location.search);
  const initialSel = initialQuery.get("sel");
  const initialShore = initialQuery.get("shore");
  if (initialSel && data.features.some(f => f.id === initialSel)) state.selectedId = initialSel;
  if (initialShore && (data.shorelines || []).some(s => s.id === initialShore)) state.selectedShoreId = initialShore;
  const initialFeature = initialSel ? data.features.find(f => f.id === initialSel) : null;
  const initialShoreline = initialShore ? (data.shorelines || []).find(s => s.id === initialShore) : null;
  if (initialFeature) state.phase = Math.max(state.phase, initialFeature.phase);
  if (initialShoreline) state.phase = Math.max(state.phase, initialShoreline.phase);

  const viewport = document.getElementById("viewport"), stage = document.getElementById("stage"), svg = document.getElementById("svg-main"), tooltip = document.getElementById("tooltip");
  const camera = new Camera(viewport, stage, { size:1600, minZoom:0.25, maxZoom:4.2, onChange: () => { document.getElementById("zoom-readout").textContent = Math.round(camera.zoom*100)+"%"; } });
  function focusBox(x0,y0,x1,y1){ camera.focusBox(x0,y0,x1,y1); }
  function focusView(id) { const v = findView(VIEWS, id) || DEFAULT_VIEW; focusBox(...v.bbox); }
  function focusCoords(coords) {
    if (!coords || !coords.length) return;
    const xs = coords.map(p => p[0]), ys = coords.map(p => p[1]);
    const pad = 80;
    focusBox(Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad);
  }
  document.getElementById("tips-box").innerHTML = data.meta.noRebuildTips.map(t=>`<div class="tip-item">${escapeHtml(t)}</div>`).join("");
  renderGuide(document.getElementById("guide-title"), document.getElementById("guide-body"), UI.copy, "交通工作台使用指南");
  renderPhaseButtons(document.getElementById("phase-group"), data.phases, state.phase, setPhase);
  renderViewButtons(document.getElementById("bm-group"), VIEWS, DEFAULT_VIEW.id, v => { focusBox(...v.bbox); render(); });
  populatePhaseSelect(document.getElementById("f-phase"), data.phases, false);
  showContractWarnings(validateWorkbenchContracts(workbench));

  function pushUndo() { state.undoStack.push(JSON.stringify(data)); if (state.undoStack.length > 25) state.undoStack.shift(); }
  function save(): boolean {
    const result = saveDraft("traffic", data, CONTENT_HASH);
    if (result.ok) markDraftSaved(saveStatus, result.savedAt);
    else markDraftSaveFailed(saveStatus, result.error || "本地存储写入失败");
    return result.ok;
  }

  function syncSelectionUrl() {
    try {
      const url = new URL(location.href);
      if (state.selectedId) url.searchParams.set("sel", state.selectedId); else url.searchParams.delete("sel");
      if (state.selectedShoreId) url.searchParams.set("shore", state.selectedShoreId); else url.searchParams.delete("shore");
      history.replaceState(null, "", url.toString());
    } catch { /* ignore */ }
  }
  function isReservedFeature(f) {
    return f.subType === "road_arterial" || f.subType === "road_interchange" || f.subType === "transit_metro" || f.subType === "transit_tram" || f.subType === "transit_brt" || f.subType === "transit_bus" || f.subType === "transit_microbus" || f.id.startsWith("TN_") || f.style === "tunnel";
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

  function drawRouteShields(container, feats) {
    const bounds = camera.visibleBounds(0);
    const groups = new Map();
    feats.forEach(f => {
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
        .map(f => ({ f, pts: f.coords.filter(p => p[0] >= bounds.x0 && p[0] <= bounds.x1 && p[1] >= bounds.y0 && p[1] <= bounds.y1) }))
        .filter(item => item.pts.length)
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
      const g = svgEl("g", { class: "route-shield", "pointer-events": "none" });
      g.appendChild(svgEl("rect", {
        x, y, width, height, rx: 3,
        fill: color, stroke: "#ffffff", "stroke-width": 1.6, opacity: 0.96,
        class: "route-shield-bg"
      }));
      const text = svgEl("text", {
        x: x + width / 2, y: y + height / 2 + 0.5,
        class: "route-shield-text"
      });
      text.textContent = code;
      g.appendChild(text);
      container.appendChild(g);
    });
  }

  // One compact wayfinding badge per metro line, so colours stay decodable at
  // overview zoom even when the line name label loses the collision battle.
  function drawMetroShields(container, feats) {
    const bounds = camera.visibleBounds(0);
    const groups = new Map<string, { f: any; pts: number[][] }>();
    feats.forEach(f => {
      if (f.type !== "polyline" || f.subType !== "transit_metro" || f.isLead || f.depot) return;
      const key = metroLineKey(f);
      if (!key) return;
      const pts = f.coords.filter(p => p[0] >= bounds.x0 && p[0] <= bounds.x1 && p[1] >= bounds.y0 && p[1] <= bounds.y1);
      if (!pts.length) return;
      const prev = groups.get(key);
      if (!prev || pts.length > prev.pts.length) groups.set(key, { f, pts });
    });
    const selected = data.features.find(f => f.id === state.selectedId);
    const selectedKey = selected ? metroLineKey(selected) : "";
    groups.forEach(({ f, pts }, key) => {
      const anchor = pts[Math.floor(pts.length / 2)];
      const label = `${key.slice(1)}号线`;
      const width = 42, height = 17;
      const x = Math.max(bounds.x0 + 4, Math.min(bounds.x1 - width - 4, anchor[0] - width / 2));
      const y = Math.max(bounds.y0 + 4, Math.min(bounds.y1 - height - 4, anchor[1] - 27));
      const color = METRO_LINE_COLORS[key] || featureColor(f);
      const g = svgEl("g", {
        class: "route-shield metro-shield",
        "pointer-events": "none",
        opacity: selected && selectedKey !== key ? 0.32 : 1
      });
      g.appendChild(svgEl("rect", {
        x, y, width, height, rx: 3,
        fill: color, stroke: "#f8fafc", "stroke-width": 1.4, opacity: 0.97
      }));
      const text = svgEl("text", {
        x: x + width / 2, y: y + height / 2 + 0.5,
        class: "metro-shield-text",
        fill: readableOn(color)
      });
      text.textContent = label;
      g.appendChild(text);
      container.appendChild(g);
    });
  }

  const IC_GLYPH_COLORS = {
    turbine: "#f97316",
    trumpet: "#fbbf24",
    ddi: "#38bdf8",
    spui: "#a78bfa",
    directional_y: "#34d399",
    roundabout_asym: "#f472b6"
  };
  const IC_TYPE_LABELS = {
    turbine: "涡轮",
    trumpet: "喇叭",
    ddi: "DDI",
    spui: "SPUI",
    directional_y: "定向 Y",
    roundabout_asym: "环岛"
  };

  function renderInterchangeLegend() {
    const box = document.getElementById("ic-type-legend");
    if (!box) return;
    const counts = {};
    data.features
      .filter(f => f.subType === "road_interchange" && f.phase <= state.phase)
      .forEach(f => { counts[f.icType] = (counts[f.icType] || 0) + 1; });
    box.innerHTML = `<div class="ic-legend-title">立交型式 · ${Object.values(counts).reduce((a, b) => a + b, 0)} 处</div>` +
      Object.entries(IC_GLYPH_COLORS).map(([type, color]) =>
        `<div class="ic-legend-row"><span class="ic-legend-dot" style="--c:${color}"></span><b>${IC_TYPE_LABELS[type]}</b><span>${counts[type] || 0}</span></div>`
      ).join("");
  }

  function renderRouteLegend() {
    const box = document.getElementById("route-legend");
    if (!box) return;
    const routes = ["S1", "S2", "S3", "S4", "S5"];
    const counts = {};
    data.features
      .filter(f => f.type === "polyline" && f.phase <= state.phase)
      .forEach(f => {
        const code = routeCode(f);
        if (code) counts[code] = (counts[code] || 0) + 1;
      });
    box.innerHTML = `<span class="route-legend-title">干线路牌</span>` +
      routes.map(code => `<span class="route-legend-item" title="${code} · ${counts[code] || 0} 段可见"><i>${code}</i><small>${counts[code] || 0}</small></span>`).join("");
  }


  function drawInterchangeGlyph(g, f, px, py, sz, sel) {
    const type = f.icType || "ddi";
    const color = IC_GLYPH_COLORS[type] || f.color || "#f97316";
    if (sel) {
      g.appendChild(svgEl("circle", { cx: px, cy: py, r: sz + 6, fill: "none", stroke: "#ff8a5c", "stroke-width": 2.5, "pointer-events": "none" }));
    }
    g.appendChild(svgEl("circle", {
      cx: px, cy: py, r: sz + 1.5,
      fill: "rgba(15,23,42,0.94)", stroke: color, "stroke-width": sel ? 3 : 2.2
    }));
    const stroke = sel ? "#fff4cf" : "#ffffff";
    const sw = sel ? 2.2 : 1.8;
    const line = (x1, y1, x2, y2) => g.appendChild(svgEl("line", {
      x1: px + x1, y1: py + y1, x2: px + x2, y2: py + y2,
      stroke, "stroke-width": sw, "stroke-linecap": "round"
    }));
    const s = sz * 0.56;

    if (type === "turbine") {
      g.appendChild(svgEl("circle", { cx: px, cy: py, r: s * 0.9, fill: "none", stroke, "stroke-width": sw }));
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        line(dx * s * 0.7, dy * s * 0.7, dx * s * 1.35, dy * s * 1.35);
      }
    } else if (type === "trumpet") {
      g.appendChild(svgEl("path", {
        d: `M ${px - s} ${py + s * 0.55} C ${px - s * 0.2} ${py + s * 0.4}, ${px - s * 0.25} ${py - s * 0.65}, ${px + s * 0.85} ${py - s * 0.6} L ${px + s} ${py + s * 0.35}`,
        fill: "none", stroke, "stroke-width": sw, "stroke-linecap": "round", "stroke-linejoin": "round"
      }));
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


  function shoreMeta(s) {
    const meta = (data.shoreClasses || {})[s.shoreClass];
    return meta || {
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
      tickLength: 0
    };
  }

  function setFeatureHover(id, on) {
    if (!id) return;
    svg.querySelectorAll(`[data-feature-id="${id}"]`).forEach(el => el.classList.toggle("is-hover-linked", on));
  }

  function setShoreHover(id, on) {
    if (!id) return;
    svg.querySelectorAll(`[data-shore-id="${id}"]`).forEach(el => el.classList.toggle("is-hover-linked", on));
  }

  function shoreTicks(group, s, color, length, spacing) {
    const coords = s.coords || [];
    const tg = svgEl("g", { class: "shore-ticks", "pointer-events": "none" });
    for (let i = 0; i < coords.length - 1; i++) {
      const [x1, y1] = coords[i], [x2, y2] = coords[i + 1];
      const dx = x2 - x1, dy = y2 - y1;
      const len = Math.hypot(dx, dy);
      if (len < 2) continue;
      const ux = dx / len, uy = dy / len;
      const nx = s.waterSide === "left" ? -uy : uy;
      const ny = s.waterSide === "left" ? ux : -ux;
      for (let d = spacing / 2; d < len; d += spacing) {
        const px = x1 + ux * d, py = y1 + uy * d;
        tg.appendChild(svgEl("line", {
          x1: px, y1: py,
          x2: px + nx * length, y2: py + ny * length,
          stroke: color, "stroke-width": 1.6, "stroke-linecap": "round"
        }));
        if (s.shoreClass === "quay_port") {
          tg.appendChild(svgEl("circle", {
            cx: px + nx * length, cy: py + ny * length, r: 1.7,
            fill: color, "pointer-events": "none"
          }));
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
    const used = [...new Set(visible.map(s => s.shoreClass))];
    const ids = Object.keys(classes);
    used.forEach(id => { if (!ids.includes(id)) ids.push(id); });
    const counts = {};
    visible.forEach(s => { counts[s.shoreClass] = (counts[s.shoreClass] || 0) + 1; });
    body.innerHTML = ids.map(id => {
      const m = classes[id] || shoreMeta({ shoreClass: id, elevationM: "—" });
      const count = counts[id] ? ` · ${counts[id]} 段` : "";
      return `<div class="shore-legend-row"><span class="shore-legend-key" style="--c:${escapeHtml(m.color)}"></span><b>${escapeHtml(m.name)}</b><span>${escapeHtml(String(m.elevationM))} m${count}</span></div>`;
    }).join("") +
      `<div class="shore-chips">${visible.map(s => {
        const m = shoreMeta(s);
        return `<button class="shore-chip${state.selectedShoreId === s.id ? " active" : ""}" data-select-shore="${escapeHtml(s.id)}" title="${escapeHtml(s.name)}">${escapeHtml(s.zone)} · ${escapeHtml(m.short || s.shoreClass)}</button>`;
      }).join("")}</div>` +
      `<div class="shore-legend-note">${escapeHtml(UI.copy?.shoreLegendNote || "朝水侧短齿为挡土墙 / 码头泊位 · 点击岸线或滨水道路联动")}</div>`;
    body.querySelectorAll("[data-select-shore]").forEach(btn => {
      btn.onclick = () => {
        const hadCorridor = !!state.corridorCode;
        state.selectedShoreId = btn.dataset.selectShore;
        state.selectedId = null;
        state.corridorCode = null;
        tooltip.style.display = "none";
        syncSelectionUrl();
        if (hadCorridor) render(); else applyTrafficSelectionVisuals();
      };
    });
  }

  function drawReserveBadges(container, marks) {
    marks.forEach(({ x, y }) => {
      const g = svgEl("g", { class: "reserve-badge", "pointer-events": "none" });
      g.appendChild(svgEl("rect", {
        x: x - 17, y: y - 8, width: 34, height: 16, rx: 2,
        class: "reserve-badge-bg"
      }));
      const t = svgEl("text", { x, y: y + 1, class: "reserve-badge-text" });
      t.textContent = "预留";
      g.appendChild(t);
      container.appendChild(g);
    });
  }

  function renderShoreLayer(container, visible, linkedShoreId) {    const layer = svgEl("g", { class: "shore-layer" });
    visible.forEach(s => {
      const meta = shoreMeta(s);
      const isSelected = state.selectedShoreId === s.id;
      const isLinked = linkedShoreId === s.id;
      const cls = `shore-group shore-${s.shoreClass}` +
        (isLinked ? " is-linked" : "") +
        (isSelected ? " is-selected" : "") +
        (state.highlightShore ? " is-emphasis" : "");
      const grp = svgEl("g", {
        class: cls,
        "data-shore-id": s.id,
        "data-linked-road-id": s.linkedRoadId || ""
      });
      const pts = s.coords.map(p => p.join(",")).join(" ");
      const pattern = meta.pattern || "solid";
      const width = meta.lineWidth ?? 3.2;
      const under = meta.underlayWidth ?? 0;
      const dash = pattern === "dashed" ? (meta.dash || "14 6") : pattern === "dotted" ? (meta.dash || "3 6") : "";
      const tickLen = meta.tickLength || 0;
      const spacing = meta.tickSpacing || 20;

      if (under) {
        grp.appendChild(svgEl("polyline", {
          class: "shore-underlay", points: pts,
          stroke: "#0f172a", "stroke-width": under
        }));
      }
      if (tickLen) shoreTicks(grp, s, meta.color, tickLen, spacing);
      grp.appendChild(svgEl("polyline", {
        class: "shore-line", points: pts,
        stroke: meta.color, "stroke-width": width,
        "stroke-dasharray": dash
      }));
      const hit = svgEl("polyline", {
        class: "shore-hit", points: pts,
        "stroke-width": Math.max(14, width + 9)
      });
      const selectShore = e => {
        e.stopPropagation();
        tooltip.style.display = "none";
        const hadCorridor = !!state.corridorCode;
        if (state.selectedShoreId === s.id) {
          state.selectedShoreId = null;
        } else {
          state.selectedShoreId = s.id;
          state.selectedId = null;
          state.corridorCode = null;
        }
        syncSelectionUrl();
        if (hadCorridor) render(); else applyTrafficSelectionVisuals();
      };
      const hoverShore = e => {
        tooltip.style.display = "block";
        tooltip.style.left = e.clientX + 12 + "px";
        tooltip.style.top = e.clientY + 12 + "px";
        tooltip.innerHTML = `<b>${escapeHtml(s.name)}</b><span class="tip-accent">${escapeHtml(meta.name)} · P${s.phase}</span><span class="tip-note">${escapeHtml(String(s.lengthM))} m · 护壁 ${escapeHtml(String(s.elevationM))} · 退线 ${escapeHtml(String(s.setbackM))} m</span>`;
        setFeatureHover(s.linkedRoadId, true);
      };
      const leaveShore = () => {
        tooltip.style.display = "none";
        setFeatureHover(s.linkedRoadId, false);
      };
      hit.onmousedown = selectShore;
      hit.onmousemove = hoverShore;
      hit.onmouseleave = leaveShore;
      grp.appendChild(hit);

      if (state.highlightShore || isSelected || isLinked) {
        const mid = s.coords[Math.floor(s.coords.length / 2)];
        const dot = svgEl("circle", {
          cx: mid[0], cy: mid[1], r: 6,
          fill: meta.color, stroke: "#0f172a", "stroke-width": 1.5,
          class: "shore-anchor", "data-shore-id": s.id
        });
        dot.onmousedown = selectShore;
        dot.onmousemove = hoverShore;
        dot.onmouseleave = leaveShore;
        grp.appendChild(dot);
      }
      layer.appendChild(grp);
    });
    container.appendChild(layer);
  }


  // Interchange Real-Photo Modal Controller
  const modalBg = document.getElementById("ic-modal-backdrop");
  const modalTabs = document.getElementById("modal-ic-tabs");
  const icKeys = Object.keys(icCatalog);
  let activeModalIc = icKeys[0] || "turbine";

  function openIcModal(icKey) {
    if (!icCatalog[icKey]) icKey = icKeys[0];
    activeModalIc = icKey;
    const info = icCatalog[icKey];
    document.getElementById("modal-ic-title").textContent = info.name;
    document.getElementById("modal-ic-level").textContent = "适用道路级别：" + info.level;
    document.getElementById("modal-ic-img").src = info.image;
    document.getElementById("modal-ic-cap").textContent = `现实世界航拍实景参考 — ${info.name}（本地高清缓存）`;
    document.getElementById("modal-ic-pros").textContent = info.pros;
    document.getElementById("modal-ic-cs2").textContent = info.cs2Build;
    document.getElementById("modal-ic-ramp").textContent = info.rampRule;

    // Render tabs
    modalTabs.innerHTML = "";
    icKeys.forEach(k => {
      const b = document.createElement("button");
      b.className = "ic-tab" + (k === icKey ? " active" : "");
      b.textContent = icCatalog[k].short;
      b.onclick = () => openIcModal(k);
      modalTabs.appendChild(b);
    });

    // Matching map nodes
    const nodes = data.features.filter(f => f.icType === icKey);
    const chipBox = document.getElementById("modal-ic-nodes");
    chipBox.innerHTML = "";
    nodes.forEach(n => {
      const ch = document.createElement("button");
      ch.className = "ic-node-chip";
      ch.textContent = `P${n.phase} · ${n.name.split("：")[0]} (${n.id})`;
      ch.onclick = () => {
        closeIcModal();
        if (state.phase < n.phase) {
          state.phase = n.phase;
          document.querySelectorAll("#phase-group button").forEach(x => x.classList.toggle("active", parseInt(x.dataset.phase,10) === state.phase));
        }
        state.selectedId = n.id;
        state.selectedShoreId = null;
        const [nx, ny] = n.coords[0];
        focusBox(nx - 220, ny - 180, nx + 220, ny + 180);
        render();
      };
      chipBox.appendChild(ch);
    });

    modalBg.style.display = "flex";
  }
  function closeIcModal() { modalBg.style.display = "none"; }
  document.getElementById("btn-close-modal").onclick = closeIcModal;
  modalBg.onclick = e => { if (e.target === modalBg) closeIcModal(); };
  document.getElementById("btn-ic-gallery").onclick = () => {
    const sel = data.features.find(x => x.id === state.selectedId);
    openIcModal(sel && sel.icType ? sel.icType : activeModalIc);
  };
  document.getElementById("btn-open-ic-modal").onclick = () => {
    const sel = data.features.find(x => x.id === state.selectedId);
    if (sel && sel.icType) openIcModal(sel.icType);
  };
  document.getElementById("ic-card-thumb").onclick = () => {
    const sel = data.features.find(x => x.id === state.selectedId);
    if (sel && sel.icType) openIcModal(sel.icType);
  };

  let trafficShapes: Array<{ el: SVGElement; f: any; kind: "line" | "point" | "glyph"; stroke: string; width: number; r?: number }> = [];

  function visibleShorelinesNow() {
    return (data.shorelines || []).filter(s => s.phase <= state.phase);
  }

  function applyTrafficSelectionVisuals() {
    const selectedFeature = data.features.find(f => f.id === state.selectedId);
    const selectedShoreId = state.selectedShoreId;
    const hasSelection = !!state.selectedId;
    svg.classList.toggle("has-selection", hasSelection);
    svg.classList.toggle("has-shore-selection", !!selectedShoreId);
    svg.classList.toggle("has-corridor", !!state.corridorCode);
    svg.classList.toggle("skeleton", state.readMode === "skeleton");
    svg.classList.toggle("highlight-reserve", state.highlightReserve);
    svg.classList.toggle("highlight-shore", state.highlightShore);
    svg.querySelector(".selection-extra")?.remove();

    const linkedShoreId = selectedFeature?.linkedShoreId;
    svg.querySelectorAll(".shore-group").forEach(grp => {
      const id = grp.getAttribute("data-shore-id");
      grp.classList.toggle("is-selected", id === selectedShoreId);
      grp.classList.toggle("is-linked", !!linkedShoreId && id === linkedShoreId);
    });

    const extra = svgEl("g", { class: "selection-extra", "pointer-events": "none" });
    for (const rec of trafficShapes) {
      const sel = rec.f.id === state.selectedId;
      const linked = !!selectedShoreId && rec.f.linkedShoreId === selectedShoreId;
      rec.el.classList.toggle("is-selected", sel);
      rec.el.classList.toggle("is-linked", linked);
      rec.el.classList.toggle("sel-glow", sel);
      if (rec.kind === "line") {
        // Keep the line's own colour when selected so metro lines stay identifiable;
        // selection is carried by the glow and the thicker stroke instead.
        rec.el.setAttribute("stroke", linked ? "#ffd166" : rec.stroke);
        rec.el.setAttribute("stroke-width", String(sel ? rec.width + 2.4 : linked ? rec.width + 2 : rec.width));
      } else if (rec.kind === "point") {
        rec.el.setAttribute("r", String(sel ? 10.5 : rec.r));
        rec.el.setAttribute("stroke", sel ? "#fde047" : linked ? "#ffd166" : rec.stroke);
      }
    }

    if (selectedFeature) {
      if (selectedFeature.type !== "polyline") {
        const [px, py] = selectedFeature.coords[0];
        extra.appendChild(svgEl("circle", {
          cx: px, cy: py, r: selectedFeature.subType === "road_interchange" ? 21 : 13,
          fill: "none", stroke: "#ff8a5c", "stroke-width": 2.5
        }));
      }
      const selStops = selectedFeature.stops || selectedFeature.stations;
      if (Array.isArray(selStops) && selStops.length) {
        const stopStroke = featureColor(selectedFeature);
        const stopLabels: LabelCandidate[] = [];
        selStops.forEach((st: any) => {
          const [sx, sy] = st.at;
          extra.appendChild(svgEl("circle", {
            cx: sx, cy: sy, r: 3.6, fill: "#ffffff", stroke: stopStroke, "stroke-width": 2
          }));
          if (st.name) {
            stopLabels.push({ x: sx, y: sy - 7, text: st.name, cls: "stop-label", priority: 55, force: false });
          }
        });
        if (stopLabels.length) {
          appendPriorityLabels(extra, stopLabels, { charWidth: 7.5, height: 13, bounds: camera.visibleBounds(12) });
        }
      }
      const anchor = selectedFeature.type === "polyline"
        ? selectedFeature.coords[Math.floor(selectedFeature.coords.length / 2)]
        : selectedFeature.coords[0];
      appendSelectionTag(
        extra,
        `${String(selectedFeature.name).split("（")[0].split(" (")[0]} · P${selectedFeature.phase}`,
        anchor[0], anchor[1],
        { bounds: camera.visibleBounds(14), zoom: camera.zoom }
      );
    } else if (selectedShoreId) {
      const shore = (data.shorelines || []).find(s => s.id === selectedShoreId);
      if (shore) {
        const meta = shoreMeta(shore);
        const anchor = shore.coords[Math.floor(shore.coords.length / 2)];
        extra.appendChild(svgEl("circle", {
          cx: anchor[0], cy: anchor[1], r: 6, fill: meta.color,
          stroke: "#0f172a", "stroke-width": 1.5
        }));
        appendSelectionTag(
          extra,
          `${shore.name} · ${meta.short || meta.name}`,
          anchor[0], anchor[1],
          { bounds: camera.visibleBounds(14), zoom: camera.zoom }
        );
      }
    }
    if (extra.childNodes.length) svg.appendChild(extra);
    if (state.highlightShore || selectedShoreId) renderShoreLegend(visibleShorelinesNow());
    syncMetroLineChips();
    renderInsp();
  }

  function render() {
    const frag = document.createDocumentFragment();
    trafficShapes = [];
    svg.style.opacity = state.op;
    const pObj = data.phases.find(p=>p.id===state.phase);
    const pShort = shortPhaseName(pObj.name, 14);
    document.getElementById("phase-hud").textContent = `查看：${pObj.code} ${pShort}`;
    setCampaign(pObj.code, pShort);
    const visibleShorelines = visibleShorelinesNow();
    if (state.selectedShoreId && !visibleShorelines.some(s => s.id === state.selectedShoreId)) {
      state.selectedShoreId = null;
    }
    document.getElementById("hud-shore-legend").style.display = state.highlightShore ? "block" : "none";
    renderShoreLegend(visibleShorelines);
    const selectedFeature = data.features.find(f => f.id === state.selectedId);

    // Optional v3.1 strategy reference outlines + 5 custom gateways
    if (state.showStratRef && strat) {
      const sg = svgEl("g", {"pointer-events":"none"});
      const [px0,py0,px1,py1] = data.meta.canvas.playableRect;
      sg.appendChild(svgEl("rect",{x:px0,y:py0,width:px1-px0,height:py1-py0,fill:"none",stroke:"rgba(250,204,21,0.38)","stroke-width":2,"stroke-dasharray":"12 10"}));
      strat.features.filter(x => x.layer==="circles" || x.layer==="eco").forEach(z => {
        sg.appendChild(svgEl("path",{
          d:strategyPolygonPath(z), "fill-rule":"evenodd",
          fill:z.layer==="eco"?"#059669":z.color, "fill-opacity":z.layer==="eco"?0.10:0.06,
          stroke:z.layer==="eco"?"rgba(16,185,129,0.35)":"rgba(148,163,184,0.35)", "stroke-width":1.5, "stroke-dasharray":"6 6"
        }));
      });
      strat.features.filter(x => x.layer==="gateways").forEach(gw => {
        const [gx,gy] = gw.coords[0];
        sg.appendChild(svgEl("circle",{cx:gx,cy:gy,r:9,fill:"rgba(15,23,42,0.9)",stroke:gw.color,"stroke-width":3}));
        const t = svgEl("text",{x:Math.max(48,Math.min(1552,gx)), y:gy-14, class:"gw-label"});
        t.textContent = gw.id; sg.appendChild(t);
      });
      frag.appendChild(sg);
    }

    renderShoreLayer(frag, visibleShorelines, selectedFeature?.linkedShoreId);

    const feats = data.features.filter(f => state.visSub[f.subType] && (state.phaseOnly ? f.phase===state.phase : f.phase<=state.phase));
    document.getElementById("count-readout").textContent = `当前可见 ${feats.length} / ${data.features.length} 条交通要素 · ${visibleShorelines.length} 段真实岸线`;
    const visibleCounts = new Map<string, number>();
    feats.forEach(f => visibleCounts.set(f.subType, (visibleCounts.get(f.subType) || 0) + 1));
    document.querySelectorAll<HTMLElement>("#cat-controls .sub-count[data-subtype]").forEach(el => {
      el.textContent = String(visibleCounts.get(el.dataset.subtype || "") || 0);
    });
    const phaseNew = data.features.filter(f => f.phase === state.phase).length;
    const phaseSummary = document.getElementById("phase-summary");
    if (phaseSummary) {
      phaseSummary.innerHTML = `<b>${escapeHtml(pObj.code)} ${escapeHtml(pShort)}</b><span>本阶段新增 ${phaseNew} · 累计 ${feats.length} 条要素</span>`;
    }
    renderInterchangeLegend();
    renderRouteLegend();
    syncRouteCatChips();
    const readNote = document.getElementById("read-mode-note");
    if (readNote) {
      readNote.textContent = state.readMode === "skeleton"
        ? "骨架：突出高速、快速、主干、立交、铁路与骨干公交，支路压成城市底纹。"
        : `全量：${feats.length} / ${data.features.length} 条要素，适合工程核对。`;
    }

    const orderOf = (f) => f.type==="point"
      ? (f.subType==="road_interchange" ? 105 : 99)
      : (subMap[f.subType]?.order ?? 10);
    const selectedShoreId = state.selectedShoreId;
    const labels: LabelCandidate[] = [];
    const reserveMarks = [];
    feats.sort((a,b) => orderOf(a) - orderOf(b)).forEach(f => {
      const sel = f.id === state.selectedId;
      const meta = subMap[f.subType] || {width:3, color:f.color};
      const glowReserve = state.highlightReserve && isReservedFeature(f);
      const isShoreLinked = !!(f.linkedShoreId || f.shoreType);
      const dim = (state.highlightReserve && !glowReserve) || (state.highlightShore && !isShoreLinked);
      const linkedToSelectedShore = !!selectedShoreId && f.linkedShoreId === selectedShoreId;
      const modeDim = state.readMode === "skeleton" && isContextFeature(f) && !sel && !linkedToSelectedShore;
      const corridorMatch = !!state.corridorCode && routeCode(f) === state.corridorCode;
      const deferred = f.deferred === true;
      const staticClass = "feat-shape" +
        (glowReserve ? " reserve-glow" : "") +
        (deferred ? " is-deferred" : "") +
        (corridorMatch ? " corridor-focus" : "") +
        (isShoreLinked ? " shore-linked" : "") +
        (isContextFeature(f) ? " is-context" : "") +
        (isReservedFeature(f) ? " is-reserve" : "");

      if (f.type === "polyline") {
        const pts = f.coords.map(p=>p.join(",")).join(" ");
        const strokeColor = featureColor(f, meta.color);
        const strokeW = glowReserve ? meta.width + 1.4 : meta.width;
        const dash = trafficDash(f, meta);

        if (f.style==="bridge" || meta.id==="road_highway" || meta.id==="air_runway") {
          frag.appendChild(svgEl("polyline",{points:pts,fill:"none",stroke:"#0f172a","stroke-width":strokeW+2.8,"stroke-linecap":"round","stroke-linejoin":"round"}));
        }
        const ln = svgEl("polyline",{
          points:pts, fill:"none", stroke:strokeColor, "stroke-width":strokeW,
          "stroke-dasharray":dash, "stroke-linecap":"round", "stroke-linejoin":"round",
          class:staticClass
        });
        bindFeat(ln, f); frag.appendChild(ln);
        trafficShapes.push({ el: ln, f, kind: "line", stroke: strokeColor, width: strokeW });

        if (state.showLabels && !modeDim && f.subType!=="road_local" && f.subType!=="road_alley" && f.subType!=="road_greenway" && f.subType!=="transit_metro" && !dim && (!state.corridorCode || corridorMatch || sel)) {
          const m = f.coords[Math.floor(f.coords.length/2)];
          labels.push({ x:m[0], y:m[1]-8, text:displayLabel(f), cls:"feat-label", priority:labelPriority(f), force:sel });
        }
        if (deferred && state.showLabels && !modeDim && !dim && (!state.corridorCode || corridorMatch)) {
          const m = f.coords[Math.floor(f.coords.length/2)];
          reserveMarks.push({ x:m[0], y:m[1] + 18 });
        }
      } else if (f.type === "point" && f.subType === "road_interchange") {
        const [px,py] = f.coords[0];
        const sz = sel ? 14 : 11.5;
        const g = svgEl("g", {class:staticClass + " ic-glyph" + (glowReserve ? " ic-pulse" : "")});
        drawInterchangeGlyph(g, f, px, py, sz, sel);
        bindFeat(g, f);
        frag.appendChild(g);
        trafficShapes.push({ el: g, f, kind: "glyph", stroke: "", width: 0 });
        if (state.showLabels && !modeDim && !dim) {
          labels.push({ x:px, y:py-sz-8, text:displayLabel(f), cls:"feat-label", priority:100, force:sel });
        }
        if (deferred && state.showLabels && !modeDim && !dim) reserveMarks.push({ x:px, y:py+sz+10 });
      } else if (f.type === "point") {
        const [px,py] = f.coords[0];
        const baseR = glowReserve ? 9.5 : 8;
        const stroke = glowReserve ? "#fde047" : "#fff";
        const c = svgEl("circle",{
          cx:px,cy:py,r:baseR, fill:featureColor(f, meta.color), stroke,
          "stroke-width":2.5, class:staticClass
        });
        bindFeat(c, f); frag.appendChild(c);
        trafficShapes.push({ el: c, f, kind: "point", stroke, width: 2.5, r: baseR });
        if (state.showLabels && !modeDim && !dim) {
          labels.push({ x:px, y:py-14, text:displayLabel(f), cls:"feat-label", priority:labelPriority(f), force:sel });
        }
        if (deferred && state.showLabels && !modeDim && !dim) reserveMarks.push({ x:px, y:py+18 });
      }
    });

    if (state.showStops) {
      const stopGroup = svgEl("g", { class: "all-stops-layer", "pointer-events": "none" });
      feats.forEach(f => {
        const list = f.stops || f.stations;
        if (!Array.isArray(list) || !list.length) return;
        const col = featureColor(f);
        list.forEach((st: any) => {
          stopGroup.appendChild(svgEl("circle", {
            cx: st.at[0], cy: st.at[1], r: 2.3, fill: "#ffffff", stroke: col, "stroke-width": 1.3
          }));
        });
      });
      frag.appendChild(stopGroup);
    }

    if (state.showLabels && labels.length) {
      const compact = window.matchMedia("(max-width: 1180px)").matches;
      const viewBounds = camera.visibleBounds(14);
      appendPriorityLabels(frag, labels, {
        charWidth: compact ? 10 : 8,
        height: compact ? 20 : 15,
        bounds: viewBounds
      });
    }
    if (state.showLabels) {
      drawRouteShields(frag, feats);
      drawMetroShields(frag, feats);
    }
    if (reserveMarks.length) drawReserveBadges(frag, reserveMarks);

    // Vertex editing handles
    if (state.tool==="edit" && state.selectedId) {
      const f = data.features.find(x=>x.id===state.selectedId);
      if (f) {
        if (f.type === "polyline") {
          for (let i=0; i<f.coords.length-1; i++) {
            const a=f.coords[i], b=f.coords[i+1], mx=(a[0]+b[0])/2, my=(a[1]+b[1])/2;
            const mh = svgEl("circle",{cx:mx,cy:my,r:4.5,class:"mid-handle"});
            mh.onmousedown = e => { e.stopPropagation(); pushUndo(); f.coords.splice(i+1,0,[Math.round(mx),Math.round(my)]); save(); render(); };
            frag.appendChild(mh);
          }
        }
        f.coords.forEach((pt, idx) => {
          const h = svgEl("circle",{cx:pt[0],cy:pt[1],r:6,class:"vertex-handle"});
          h.onmousedown = e => {
            if (e.button===2) {
              e.preventDefault(); e.stopPropagation();
              if (f.type==="polyline" && f.coords.length>2) { pushUndo(); f.coords.splice(idx,1); save(); render(); }
              return;
            }
            e.stopPropagation(); pushUndo();
            const mv = ev => { const r=svg.getBoundingClientRect(); pt[0]=Math.round((ev.clientX-r.left)/r.width*1600); pt[1]=Math.round((ev.clientY-r.top)/r.height*1600); render(); };
            const up = () => { window.removeEventListener("mousemove",mv); window.removeEventListener("mouseup",up); save(); };
            window.addEventListener("mousemove",mv); window.addEventListener("mouseup",up);
          };
          h.oncontextmenu = e => e.preventDefault();
          frag.appendChild(h);
        });
      }
    }
    if (state.drawing && state.drawing.length) {
      frag.appendChild(svgEl("polyline",{points:state.drawing.map(p=>p.join(",")).join(" "),fill:"none",stroke:"#38bdf8","stroke-width":3,"stroke-dasharray":"6 4"}));
      state.drawing.forEach(p => frag.appendChild(svgEl("circle",{cx:p[0],cy:p[1],r:4.5,fill:"#facc15"})));
    }
    svg.replaceChildren(frag);
    applyTrafficSelectionVisuals();
  }

  function bindFeat(el, f) {
    el.dataset.featureId = f.id;
    el.dataset.subType = f.subType;
    if (f.subType === "transit_metro") el.dataset.metroLine = metroLineKey(f) || "INFRA";
    if (f.linkedShoreId) el.dataset.linkedShoreId = f.linkedShoreId;
    el.onmousedown = e => {
      if (state.tool.startsWith("draw_")) return;
      e.stopPropagation();
      tooltip.style.display = "none";
      const hadCorridor = !!state.corridorCode;
      if (state.selectedId === f.id && !state.selectedShoreId) {
        state.selectedId = null;
      } else {
        state.selectedId = f.id;
        state.selectedShoreId = null;
        state.corridorCode = null;
      }
      syncSelectionUrl();
      if (hadCorridor) render(); else applyTrafficSelectionVisuals();
    };
    el.ondblclick = e => {
      if (f.icType) { e.stopPropagation(); openIcModal(f.icType); }
    };
    el.onmouseenter = () => {
      if (f.linkedShoreId) setShoreHover(f.linkedShoreId, true);
    };
    el.onmousemove = e => {
      const meta = subMap[f.subType];
      tooltip.style.display="block"; tooltip.style.left=(e.clientX+12)+"px"; tooltip.style.top=(e.clientY+12)+"px";
      let extra = "";
      if (f.icType) extra = `<span class="tip-warn">点击选中后可查看现实航拍立交示例图（双击直开）</span>`;
      else if (f.linkedShoreId) extra = `<span class="tip-moss">关联岸线 ${f.linkedShoreId} · 点击查看堤岸详情</span>`;
      else if (f.shoreNote) extra = `<span class="tip-moss">${f.shoreNote}</span>`;
      tooltip.innerHTML=`<b>${escapeHtml(f.name)}</b><span class="tip-accent">${escapeHtml(meta?meta.name:"")} · P${f.phase} · ${escapeHtml(f.id)}</span><span class="tip-note">${escapeHtml(f.notes || "")}</span>${extra}`;
    };
    el.onmouseleave = () => {
      tooltip.style.display = "none";
      if (f.linkedShoreId) setShoreHover(f.linkedShoreId, false);
    };
  }

  function renderInsp() {
    const shore = state.selectedShoreId
      ? (data.shorelines || []).find(s => s.id === state.selectedShoreId)
      : null;
    const f = data.features.find(x=>x.id===state.selectedId);
    const hasShore = !!shore;
    document.getElementById("insp-empty").style.display = (f || hasShore) ? "none" : "block";
    document.getElementById("insp-form").style.display = f && !hasShore ? "block" : "none";
    document.getElementById("shore-form").style.display = hasShore ? "block" : "none";

    if (hasShore) {
      const meta = shoreMeta(shore);
      const road = shore.linkedRoadId ? data.features.find(x => x.id === shore.linkedRoadId) : null;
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
          state.selectedId = road.id;
          state.selectedShoreId = null;
          state.corridorCode = null;
          syncSelectionUrl();
          focusSearchFeature(road);
          applyTrafficSelectionVisuals();
        };
      }
      return;
    }
    if (!f) return;

    // Corridor focus: all segments sharing the same route code.
    const code = routeCode(f);
    const corridorButton = document.getElementById("btn-corridor");
    if (corridorButton) {
      corridorButton.style.display = code ? "inline-block" : "none";
      corridorButton.textContent = state.corridorCode === code ? "退出走廊" : "整条走廊";
      corridorButton.onclick = () => {
        state.corridorCode = state.corridorCode === code ? null : code;
        render();
      };
    }

    // Interchange photo card
    const icCard = document.getElementById("ic-preview-card");
    if (f.icType && icCatalog[f.icType]) {
      const info = icCatalog[f.icType];
      icCard.style.display = "block";
      document.getElementById("ic-card-badge").textContent = "★ " + info.name;
      document.getElementById("ic-card-thumb").src = info.image;
      document.getElementById("ic-card-fromto").textContent = f.fromTo || info.level;
      document.getElementById("ic-card-upgrade").textContent = f.upgradePath || "按阶段原位升级";
      document.getElementById("ic-card-ramp").textContent = f.rampSpec || info.rampRule;
    } else {
      icCard.style.display = "none";
    }

    // Coastal shore badge (new linked shoreline first, legacy shoreType as fallback)
    const shoreCard = document.getElementById("shore-info-card");
    const linkedShore = f.linkedShoreId
      ? (data.shorelines || []).find(s => s.id === f.linkedShoreId)
      : null;
    const gotoShore = document.getElementById("btn-goto-shore");
    if (gotoShore) gotoShore.hidden = !linkedShore;
    if (linkedShore) {
      const meta = shoreMeta(linkedShore);
      shoreCard.style.display = "block";
      shoreCard.style.border = `1px solid ${meta.color}`;
      shoreCard.innerHTML = `<div class="shore-title" style="color:${escapeHtml(meta.color)}">关联真实岸线</div><div class="shore-note">${escapeHtml(linkedShore.name)} · ${escapeHtml(meta.name)} · 退线 ${escapeHtml(String(linkedShore.setbackM))} m</div>`;
      if (gotoShore) {
        gotoShore.onclick = () => {
          state.selectedShoreId = linkedShore.id;
          state.selectedId = null;
          state.corridorCode = null;
          syncSelectionUrl();
          focusCoords(linkedShore.coords);
          applyTrafficSelectionVisuals();
        };
      }
    } else if (f.shoreType && f.shoreNote) {
      shoreCard.style.display = "block";
      const clr = f.shoreType==="quay" ? "#00e5ff" : (f.shoreType==="natural" ? "#34d399" : "#fbbf24");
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
        const classLabel: Record<string, string> = {
          brt: "BRT 快速公交",
          bus: "常规公交",
          micro: "社区微循环",
          tram: "有轨电车",
        };
        const kind = f.depot
          ? "公交停保场"
          : (classLabel[f.routeClass] || (f.subType === "transit_metro" ? "地铁" : (f.subType === "water_ferry" ? "水上巴士" : "公共交通")));
        const badge = f.routeCode || f.shortName || f.id;
        const depotObj = f.depotRef ? data.features.find((x: any) => x.id === f.depotRef) : null;
        const viaHtml = Array.isArray(f.viaRoads) && f.viaRoads.length
          ? `<div class="transit-via"><b>经由道路</b><span>${escapeHtml(
              Array.from(new Set(f.viaRoads.map((rid: string) => {
                const rd = data.features.find((x: any) => x.id === rid);
                return rd ? String(rd.name).split("（")[0].split("(")[0].trim() : rid;
              }))).join(" → ")
            )}</span></div>`
          : "";
        const metricsParts: string[] = [];
        if (f.headwayMin) metricsParts.push(`<span><b>高峰间隔</b>${f.headwayMin} 分钟</span>`);
        if (f.lengthKm) metricsParts.push(`<span><b>线长</b>${f.lengthKm} km</span>`);
        if (f.fleet) metricsParts.push(`<span><b>配车</b>${f.fleet} 辆</span>`);
        if (depotObj) metricsParts.push(`<span><b>停保场</b>${escapeHtml(String(depotObj.name).split("（")[0])}</span>`);
        if (f.blockRef) metricsParts.push(`<span><b>落位街区</b>${escapeHtml(f.blockRef)}</span>`);
        const deferredTag = f.deferred ? `<span class="transit-deferred">随对应快速路/高速通车启用</span>` : "";
        const stopsHtml = Array.isArray(stopList) && stopList.length
          ? `<div class="transit-stops-head">有序站点（${stopList.length} 站 · 点击定位）</div><div class="transit-stops-list">${stopList.map((st: any, idx: number) =>
              `<button type="button" class="transit-stop-btn" data-sx="${st.at[0]}" data-sy="${st.at[1]}"><i>${idx + 1}</i><span>${escapeHtml(st.name)}</span></button>`
            ).join("")}</div>`
          : "";
        transitCard.style.display = "block";
        const badgeColor = featureColor(f);
        transitCard.innerHTML = `<div class="transit-head"><span class="transit-badge" style="background:${escapeHtml(badgeColor)};color:${readableOn(badgeColor)}">${escapeHtml(badge)}</span><b>${escapeHtml(kind)} · P${f.phase}</b>${deferredTag}</div>${metricsParts.length ? `<div class="transit-metrics">${metricsParts.join("")}</div>` : ""}${viaHtml}${stopsHtml}`;
        transitCard.querySelectorAll<HTMLButtonElement>(".transit-stop-btn").forEach(btn => {
          btn.onclick = () => {
            const sx = Number(btn.dataset.sx), sy = Number(btn.dataset.sy);
            focusBox(sx - 130, sy - 100, sx + 130, sy + 100);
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

  const cc = document.getElementById("cat-controls"), fSub = document.getElementById("f-sub");
  const routeChipsBox = document.getElementById("route-cat-chips");
  const routeChips = new Map<string, { button: HTMLButtonElement; subs: any[] }>();
  const ROUTE_CAT_STYLE: Record<string, { label: string; color: string }> = {
    road: { label: "路网", color: TRAFFIC_CAT_COLORS.road || "#f97316" },
    rail: { label: "铁路", color: TRAFFIC_CAT_COLORS.rail || "#1d4ed8" },
    transit: { label: "公交", color: TRAFFIC_CAT_COLORS.transit || "#db2777" },
    air: { label: "机场", color: TRAFFIC_CAT_COLORS.air || "#a855f7" },
    water: { label: "水运", color: TRAFFIC_CAT_COLORS.water || "#0d9488" },
  };
  function syncRouteCatChips(): void {
    routeChips.forEach(({ button, subs }) => {
      const active = subs.filter(s => state.visSub[s.id] !== false).length;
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
  function subtypePattern(s: any): string {
    if (s.id === "road_interchange") return "node";
    if (s.id === "road_greenway") return "dashdot";
    if (s.category === "rail") return "rail";
    if (s.category === "transit") return "dashed";
    if (s.category === "water") return "dotted";
    if (s.id === "air_corridor") return "dashed";
    return "solid";
  }
  data.categories.forEach(cat => {
    const subs = data.subTypes.filter(s=>s.category===cat.id);
    const catStyle = ROUTE_CAT_STYLE[cat.id] || { label: cat.shortName || cat.id, color: subs[0]?.color || "#94a3b8" };
    if (routeChipsBox) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "route-cat-chip";
      chip.dataset.cat = cat.id;
      chip.dataset.fullName = cat.name;
      chip.style.setProperty("--c", catStyle.color);
      chip.title = `${cat.name} · 点击整组显隐`;
      chip.innerHTML = `<span class="route-cat-dot"></span><span class="route-cat-name">${escapeHtml(catStyle.label)}</span><span class="route-cat-count"></span>`;
      chip.onclick = () => {
        const allOn = subs.every(s=>state.visSub[s.id] !== false);
        subs.forEach(s => {
          state.visSub[s.id] = !allOn;
          const input = document.getElementById("chk_"+s.id) as HTMLInputElement | null;
          if (input) input.checked = !allOn;
        });
        render();
      };
      routeChipsBox.appendChild(chip);
      routeChips.set(cat.id, { button: chip, subs });
    }
    const hdr = document.createElement("div"); hdr.className="cat-header";
    const title = cat.shortName || String(cat.name).replace(/^[^\u4e00-\u9fa5A-Za-z0-9]+/, "");
    hdr.innerHTML = `<span>${escapeHtml(title)}</span><button style="padding:1px 6px;font-size:11px;">全/关</button>`;
    hdr.title = cat.name;
    hdr.querySelector("button").onclick = () => {
      const allOn = subs.every(s=>state.visSub[s.id] !== false);
      subs.forEach(s => { state.visSub[s.id]=!allOn; document.getElementById("chk_"+s.id).checked=!allOn; });
      render();
    };
    cc.appendChild(hdr);
    subs.forEach(s => {
      const lbl = document.createElement("label"); lbl.className="sub-row";
      const count = featureCountBySub.get(s.id) || 0;
      const color = trafficColor(s.id, s.color);
      lbl.title = `${s.name} · ${count} 条`;
      lbl.innerHTML = `<input type="checkbox" id="chk_${escapeHtml(s.id)}" ${state.visSub[s.id] !== false ? "checked" : ""}/><span class="line-swatch" data-pattern="${subtypePattern(s)}" style="--c:${escapeHtml(color)}"></span><span class="sub-name" title="${escapeHtml(s.name)}">${escapeHtml(s.shortName || s.name)}</span><b class="sub-count" data-subtype="${escapeHtml(s.id)}">${count}</b>`;
      lbl.querySelector("input").onchange = e => { state.visSub[s.id]=e.target.checked; render(); };
      cc.appendChild(lbl);
      const opt = document.createElement("option"); opt.value=s.id; opt.textContent=s.name; fSub.appendChild(opt);
    });
  });

  const metroLineChips: Array<{ key: string; phase: number; primary: any; button: HTMLButtonElement }> = [];
  function buildMetroLineKey() {
    const box = document.getElementById("metro-line-chips");
    const wrap = document.getElementById("metro-line-key");
    if (!box || !wrap) return;
    box.innerHTML = "";
    metroLineChips.length = 0;
    METRO_LINE_ORDER.forEach(key => {
      const routes = data.features.filter(f => f.type === "polyline" && f.subType === "transit_metro" && metroLineKey(f) === key);
      if (!routes.length) return;
      const primary = routes.slice().sort((a, b) => b.coords.length - a.coords.length)[0];
      const phase = Math.min(...routes.map(f => f.phase));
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
          const input = document.getElementById("chk_transit_metro") as HTMLInputElement | null;
          if (input) input.checked = true;
        }
        if (state.phase < phase) setPhase(phase);
        state.selectedId = primary.id;
        state.selectedShoreId = null;
        state.corridorCode = null;
        focusCoords(primary.coords);
        syncSelectionUrl();
        render();
      };
      box.appendChild(chip);
      metroLineChips.push({ key, phase, primary, button: chip });
    });
    wrap.hidden = metroLineChips.length === 0;
  }
  function syncMetroLineChips() {
    const selected = data.features.find(f => f.id === state.selectedId);
    const selectedKey = selected ? metroLineKey(selected) : "";
    const layerOn = state.visSub["transit_metro"] !== false;
    metroLineChips.forEach(item => {
      const built = state.phase >= item.phase;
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
  buildMetroLineKey();
  syncRouteCatChips();

  document.getElementById("chk-strategy-ref").onchange = e => { state.showStratRef=e.target.checked; render(); };
  document.getElementById("chk-labels").onchange = e => { state.showLabels=e.target.checked; render(); };
  const chkStops = document.getElementById("chk-stops") as HTMLInputElement | null;
  if (chkStops) chkStops.onchange = e => { state.showStops = (e.target as HTMLInputElement).checked; render(); };

  ["f-name","f-sub","f-phase","f-style","f-notes"].forEach(id => document.getElementById(id).onchange = () => {
    const f = data.features.find(x=>x.id===state.selectedId); if(!f) return;
    pushUndo();
    f.name = document.getElementById("f-name").value;
    f.subType = document.getElementById("f-sub").value;
    f.category = subMap[f.subType].category;
    f.color = trafficColor(f.subType, subMap[f.subType].color);
    f.phase = parseInt(document.getElementById("f-phase").value,10);
    f.style = document.getElementById("f-style").value;
    f.notes = document.getElementById("f-notes").value;
    save(); render();
  });
  document.getElementById("btn-del").onclick = () => { pushUndo(); data.features=data.features.filter(x=>x.id!==state.selectedId); state.selectedId=null; state.selectedShoreId=null; state.corridorCode=null; syncSelectionUrl(); save(); render(); };

  function setPhase(phase) {
    state.phase = phase;
    writeSharedPhase(phase);
    renderPhaseButtons(document.getElementById("phase-group"), data.phases, state.phase, setPhase);
    render();
    svg.classList.remove("phase-in");
    void svg.getBoundingClientRect();
    svg.classList.add("phase-in");
  }

  function setReadMode(mode) {
    state.readMode = mode === "full" ? "full" : "skeleton";
    document.querySelectorAll("#read-mode-group button").forEach(b => {
      b.classList.toggle("active", b.dataset.read === state.readMode);
    });
    render();
  }
  document.querySelectorAll("#read-mode-group button").forEach(b => {
    b.onclick = () => setReadMode(b.dataset.read);
  });

  const searchInput = document.getElementById("feature-search");
  const searchResults = document.getElementById("search-results");
  function focusSearchFeature(f) {
    const anchor = f.type === "polyline"
      ? f.coords[Math.floor(f.coords.length / 2)]
      : f.coords[0];
    focusBox(anchor[0] - 180, anchor[1] - 130, anchor[0] + 180, anchor[1] + 130);
  }
  function runFeatureSearch() {
    const q = String(searchInput.value || "").trim().toLowerCase();
    if (!q) {
      searchResults.innerHTML = "";
      return;
    }
    const features = data.features
      .filter(f => f.id.toLowerCase().includes(q) || String(f.name).toLowerCase().includes(q) || String(f.notes).toLowerCase().includes(q))
      .slice(0, 7);
    const shores = (data.shorelines || [])
      .filter(s => s.id.toLowerCase().includes(q) || String(s.name).toLowerCase().includes(q) || String(s.notes).toLowerCase().includes(q))
      .slice(0, 4);
    if (!features.length && !shores.length) {
      searchResults.innerHTML = `<div class="search-empty">没有匹配的道路、立交或岸线</div>`;
      return;
    }
    searchResults.innerHTML =
      features.map(f =>
        `<button class="search-result" data-kind="feature" data-id="${escapeHtml(f.id)}"><b>${escapeHtml(f.name)}</b><small>${escapeHtml(f.id)} · ${escapeHtml(subMap[f.subType]?.shortName || subMap[f.subType]?.name || f.subType)} · P${f.phase}</small></button>`
      ).join("") +
      shores.map(s =>
        `<button class="search-result" data-kind="shore" data-id="${escapeHtml(s.id)}"><b>${escapeHtml(s.name)}</b><small>${escapeHtml(s.id)} · 岸线 · P${s.phase}</small></button>`
      ).join("");
    searchResults.querySelectorAll<HTMLButtonElement>(".search-result").forEach(button => {
      button.onclick = () => {
        if (button.dataset.kind === "shore") {
          const shore = (data.shorelines || []).find(s => s.id === button.dataset.id);
          if (!shore) return;
          state.selectedShoreId = shore.id;
          state.selectedId = null;
          state.corridorCode = null;
          const anchor = shore.coords[Math.floor(shore.coords.length / 2)];
          focusBox(anchor[0] - 180, anchor[1] - 130, anchor[0] + 180, anchor[1] + 130);
        } else {
          const feature = data.features.find(f => f.id === button.dataset.id);
          if (!feature) return;
          state.selectedId = feature.id;
          state.selectedShoreId = null;
          state.corridorCode = null;
          focusSearchFeature(feature);
        }
        syncSelectionUrl();
        render();
      };
    });
  }
  if (searchInput && searchResults) {
    searchInput.addEventListener("input", runFeatureSearch);
    searchInput.addEventListener("keydown", e => {
      if (e.key === "Enter") {
        const first = searchResults.querySelector<HTMLButtonElement>(".search-result");
        if (first) { e.preventDefault(); first.click(); }
      } else if (e.key === "Escape") {
        e.stopPropagation();
        searchInput.value = "";
        searchResults.innerHTML = "";
        searchInput.blur();
      }
    });
    document.addEventListener("keydown", e => {
      const target = e.target as HTMLElement;
      if (e.key === "/" && !["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) {
        e.preventDefault();
        searchInput.focus();
      }
    });
  }
  document.getElementById("btn-phase-only").onclick = e => {
    state.phaseOnly = !state.phaseOnly; e.target.textContent = state.phaseOnly?"模式：仅新增":"模式：累积"; e.target.classList.toggle("active",state.phaseOnly); render();
  };
  document.getElementById("btn-reserve").onclick = e => {
    state.highlightReserve = !state.highlightReserve;
    if (state.highlightReserve) { state.highlightShore = false; document.getElementById("btn-shore").classList.remove("shore-active"); }
    e.target.classList.toggle("warn-active", state.highlightReserve); render();
  };
  document.getElementById("btn-shore").onclick = e => {
    state.highlightShore = !state.highlightShore;
    if (state.highlightShore) { state.highlightReserve = false; document.getElementById("btn-reserve").classList.remove("warn-active"); }
    e.target.classList.toggle("shore-active", state.highlightShore); render();
  };
  function setTool(t) {
    state.tool = t; state.drawing = null;
    document.querySelectorAll("#tool-group button").forEach(x=>x.classList.toggle("active",x.dataset.tool===t));
    viewport.classList.toggle("tool-draw", t.startsWith("draw_"));
    document.getElementById("btn-finish").style.display = t==="draw_line" ? "inline-block" : "none";
    render();
  }
  document.querySelectorAll("#tool-group button").forEach(b => b.onclick = () => setTool(b.dataset.tool));

  function commitDraw() {
    if (!state.drawing || state.drawing.length<2) return;
    pushUndo();
    const id = "RD_NEW_" + Math.floor(Math.random()*900+100);
      data.features.push({id, name:"新增曲线道路/线路", category:"road", subType:"road_collector", phase:state.phase, type:"polyline", color:"#38bdf8", style:"solid", notes:"手动新增有机线路。", coords:state.drawing});
    state.drawing=null; state.selectedId=id; state.selectedShoreId=null; setTool("edit"); save(); render();
  }
  document.getElementById("btn-finish").onclick = commitDraw;
  document.getElementById("btn-undo").onclick = () => { if(!state.undoStack.length) return; data=JSON.parse(state.undoStack.pop()); buildMetroLineKey(); state.selectedId=null; state.selectedShoreId=null; state.corridorCode=null; syncSelectionUrl(); save(); render(); };

  function clearSelection() {
    if (!state.selectedId && !state.selectedShoreId) return;
    const hadCorridor = !!state.corridorCode;
    state.selectedId = null;
    state.selectedShoreId = null;
    state.corridorCode = null;
    tooltip.style.display = "none";
    syncSelectionUrl();
    if (hadCorridor) render(); else applyTrafficSelectionVisuals();
  }

  function resetToFullView() {
    state.selectedId = null;
    state.selectedShoreId = null;
    state.corridorCode = null;
    state.drawing = null;
    tooltip.style.display = "none";
    syncSelectionUrl();
    document.querySelectorAll("#bm-group button").forEach(x => x.classList.toggle("active", x.dataset.bm === "all"));
    focusView("all");
    render();
  }

  document.getElementById("btn-clear-sel").onclick = resetToFullView;
  document.getElementById("btn-close-shore").onclick = clearSelection;

  window.addEventListener("keydown", e => {
    if (e.key==="Escape") {
      if (modalBg.style.display==="flex") { closeIcModal(); return; }
      if (state.drawing) { state.drawing=null; render(); return; }
      if (state.selectedId || state.selectedShoreId) { clearSelection(); return; }
    }
    if (e.key==="Enter" && state.drawing) commitDraw();
  });

  document.getElementById("op-slider").oninput = e => { state.op=e.target.value/100; document.getElementById("op-val").textContent=e.target.value+"%"; render(); };

  viewport.onwheel = e => {
    e.preventDefault();
    camera.zoomAt(e.clientX, e.clientY, e.deltaY);
  };
  viewport.onmousedown = e => {
    if (e.button===0 && state.tool==="draw_line") {
      const r=svg.getBoundingClientRect(); const pt=[Math.round((e.clientX-r.left)/r.width*1600), Math.round((e.clientY-r.top)/r.height*1600)];
      if (!state.drawing) state.drawing=[pt]; else state.drawing.push(pt);
      render(); return;
    }
    if (e.button===0 && state.tool==="draw_point") {
      const r=svg.getBoundingClientRect(); const pt=[Math.round((e.clientX-r.left)/r.width*1600), Math.round((e.clientY-r.top)/r.height*1600)];
      pushUndo(); const id="IC_NEW_"+Math.floor(Math.random()*900+100);
      data.features.push({id, name:"新增交通枢纽/立交点", category:"road", subType:"road_interchange", phase:state.phase, type:"point", color:"#f97316", icType:"trumpet", icCode:"喇叭", fromTo:"高速 × 快速路", notes:"手动标注立交节点。", coords:[pt]});
      state.selectedId=id; state.selectedShoreId=null; setTool("edit"); save(); render(); return;
    }
    camera.beginPan(e);
  };
  viewport.oncontextmenu = e => e.preventDefault();
  viewport.onmousemove = e => {
    const p=camera.toMap(e.clientX,e.clientY);
    document.getElementById("coord-readout").textContent=`(${Math.round(p.x)}, ${Math.round(p.y)})`;
    document.getElementById("metric-readout").textContent=`东 ${((p.x-82)*0.01005).toFixed(2)}km · 北 ${((1513-p.y)*0.01005).toFixed(2)}km`;
  };

  // Empty-map click clears selection; a pan (movement > 5px) does not.
  let pointerDownAt = null;
  window.addEventListener("mousedown", e => {
    if (e.button === 0) pointerDownAt = { x: e.clientX, y: e.clientY };
  }, true);
  window.addEventListener("mouseup", e => {
    if (!pointerDownAt || e.button !== 0) return;
    const moved = Math.hypot(e.clientX - pointerDownAt.x, e.clientY - pointerDownAt.y) > 5;
    pointerDownAt = null;
    if (moved || state.tool !== "select") return;
    const target = e.target;
    if (!(target instanceof Node) || !viewport.contains(target)) return;
    if (target instanceof Element && target.closest(".feat-shape, .shore-hit, .shore-anchor, .hud-shore-legend, button, a, input, select, textarea")) return;
    if (state.selectedId || state.selectedShoreId) clearSelection();
  });

  document.getElementById("btn-export-json").onclick = () => downloadJSON("traffic.json", data);
  document.getElementById("btn-export-js").onclick = () => downloadText("traffic.js", "window.CS2_TRAFFIC = " + JSON.stringify(data,null,2) + ";\n");
  const fileInput = document.getElementById("file-input") as HTMLInputElement;
  document.getElementById("btn-import").onclick = () => fileInput.click();
  fileInput.onchange = () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    const rd = new FileReader();
    rd.onerror = () => markImportFailed(saveStatus, ["文件读取失败"]);
    rd.onload = ev => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(ev.target?.result || ""));
      } catch {
        markImportFailed(saveStatus, ["JSON 格式错误"]);
        fileInput.value = "";
        return;
      }
      const check = validateTrafficImport(parsed, workbench.traffic);
      if (!check.ok) {
        markImportFailed(saveStatus, check.errors);
        console.warn("[import] traffic rejected", check.errors);
        fileInput.value = "";
        return;
      }
      pushUndo();
      data = parsed as TrafficData;
      buildMetroLineKey();
      staleDraft = null;
      if (staleExportButton) staleExportButton.hidden = true;
      if (proposalButton) proposalButton.disabled = false;
      state.selectedId = null;
      state.selectedShoreId = null;
      state.corridorCode = null;
      syncSelectionUrl();
      const saved = save();
      if (saved) markImportApplied(saveStatus);
      render();
      fileInput.value = "";
    };
    rd.readAsText(file);
  };
  const viewSheet = (): ViewSheetOptions => {
    const pObj = data.phases.find(p => p.id === state.phase);
    const mode = state.readMode === "skeleton" ? "骨架" : "全量";
    const focus = state.selectedShoreId
      ? `选中岸线 ${state.selectedShoreId}`
      : state.selectedId
        ? `选中 ${state.selectedId}`
        : "当前视口";
    return {
      title: "宣彤市 · 路网交通",
      subtitle: `${pObj?.code || "P"} ${pObj ? shortPhaseName(pObj.name, 14) : ""} · ${mode}阅读 · ${focus}`,
      svg,
      camera,
      baseImage: document.getElementById("img-master") as HTMLImageElement,
      legend: [
        { label: "高速", color: "#f97316" },
        { label: "快速", color: "#fb7185" },
        { label: "主干", color: "#facc15" },
        { label: "支道", color: "#38bdf8" },
        { label: "立交", color: "#f97316" },
        { label: "1号线", color: METRO_LINE_COLORS.M1 },
        { label: "2号线", color: METRO_LINE_COLORS.M2 },
        { label: "3号线", color: METRO_LINE_COLORS.M3 },
        { label: "4号线", color: METRO_LINE_COLORS.M4 }
      ],
      footerRight: `${data.features.length} 条要素 · ${(data.shorelines || []).length} 段岸线`,
      baseName: "xuantong-traffic-view",
      opacity: state.op,
      statusEl: document.getElementById("save-status")
    };
  };
  document.getElementById("btn-export-png").onclick = async () => {
    const { exportFullMapPng } = await import("../../shared/export");
    exportFullMapPng({
      svg,
      baseImage: document.getElementById("img-master") as HTMLImageElement,
      fileName: "xuantong-traffic-map.png",
      opacity: state.op,
      statusEl: document.getElementById("save-status")
    });
  };
  document.getElementById("btn-export-view").onclick = async () => {
    const { exportCurrentViewPng } = await import("../../shared/export");
    exportCurrentViewPng(viewSheet());
  };
  document.getElementById("btn-export-pdf").onclick = async () => {
    const { exportCurrentViewPdf } = await import("../../shared/export");
    exportCurrentViewPdf(viewSheet());
  };


  if (staleExportButton) {
    staleExportButton.onclick = () => {
      if (!staleDraft) return;
      downloadJSON(`traffic-stale-draft-${(draftResult.baseContentHash || "old").slice(0, 8)}.json`, staleDraft);
      markDraftExported(saveStatus, "旧草稿已导出");
    };
  }
  if (proposalButton) {
    proposalButton.onclick = () => {
      if (staleDraft) {
        alert("当前页面使用的是旧版本定稿，不能直接生成提案；请先导出旧草稿或刷新页面。");
        return;
      }
      const result = buildProposal("traffic", BASE, data, CONTENT_HASH, BUILD_ID);
      if (result.errors.length) {
        alert("提案生成失败：\n" + result.errors.join("\n"));
        return;
      }
      if (!result.proposal) {
        alert("当前草稿相对定稿没有变更。");
        return;
      }
      downloadProposal("traffic", result.proposal);
      markDraftExported(saveStatus, "变更提案已导出");
    };
  }

  document.getElementById("btn-reset").onclick = () => {
    if(!confirm("重置回默认宣彤市 v3.3 五级逐级降级路网数据？")) return;
    if (clearDraft("traffic")) markDraftReset(saveStatus);
    data=clone(workbench.traffic);
    buildMetroLineKey();
    staleDraft = null;
    if (staleExportButton) staleExportButton.hidden = true;
    if (proposalButton) proposalButton.disabled = false;
    state.selectedId=null; state.selectedShoreId=null; state.corridorCode=null; syncSelectionUrl(); render();
  };

  window.addEventListener("workbench:layout", () => requestAnimationFrame(() => camera.resize()));
  window.onresize = () => camera.resize();
  if (initialFeature) focusCoords(initialFeature.coords);
  else if (initialShoreline) focusCoords(initialShoreline.coords);
  else focusView(DEFAULT_VIEW.id);
  render();
