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
import { validateZoningImport } from "../../shared/importValidate";
import { initLayout } from "../../shared/layout";
import { initShell, setBuildBadge, setCampaign, showFatal } from "../../shared/shell";
import { appendPriorityLabels, appendSelectionTag, type LabelCandidate } from "../../shared/labels";
import { populatePhaseSelect, renderGuide, renderPhaseButtons, renderViewButtons, findView } from "../../shared/ui";
import { showContractWarnings, validateWorkbenchContracts } from "../../shared/contract";
import { readSharedPhase, writeSharedPhase } from "../../shared/phase";
import type { ViewSheetOptions } from "../../shared/export";
import zonePalette from "../../shared/zone-palette.json";
import type { ZoningData } from "../../shared/types";

initShell();
initLayout();

const workbench = await loadWorkbenchState(["strategy", "traffic", "zoning"]).catch((error) => {
  showFatal(`无法连接规划后端：${String(error?.message || error)}\n请先在项目根目录运行 start.bat`);
  throw error;
});
const CONTENT_HASH: string = workbench.manifest.contentHash;
const BUILD_ID: string = workbench.manifest.buildId;
const draftResult = loadDraft<ZoningData>("zoning", CONTENT_HASH);
let data: ZoningData = draftResult.status === "fresh" && draftResult.data ? draftResult.data : clone(workbench.zoning);
let staleDraft: ZoningData | null = draftResult.status === "stale" ? draftResult.data : null;
const BASE = workbench.zoning;
const roadData = workbench.traffic;
const stratData = workbench.strategy;
const accessFeatures = new Map(roadData.features.map(feature => [feature.id, feature]));
const saveStatus = document.getElementById("save-status");
const staleExportButton = document.getElementById("btn-export-stale");
const proposalButton = document.getElementById("btn-export-proposal");
applyDraftLoadStatus(saveStatus, draftResult);
if (staleExportButton) staleExportButton.hidden = !staleDraft;
if (proposalButton) proposalButton.disabled = !!staleDraft;
const UI = data.meta.ui || {};
const VIEWS = UI.views?.length ? UI.views : [{id:"p12",label:"全图",bbox:[0,0,1600,1600]}];
const DEFAULT_VIEW = findView(VIEWS, UI.defaultView) || VIEWS[0];
const defaultPhase = typeof UI.defaultPhase === "number" ? UI.defaultPhase : 2;
const sharedPhase = readSharedPhase(defaultPhase);
const initialPhase = data.phases.some(p => p.id === sharedPhase && !p.disabled) ? sharedPhase : defaultPhase;
const phaseViews = {1: "p1", 2: "p12", 3: "p3", 4: "p4", 5: "full"};
const viewOpeningPhase = {p3: 3, s4: 3, s5: 3, p4: 4, s2north: 4, s6: 4, s7: 4, s8: 5, s9: 5};
const activeAt = (item, phase) => item.phase <= phase && phase < (item.retirePhase ?? 6);
setBuildBadge(BUILD_ID);

  const state = {
    phase: initialPhase, tool:"select", selectedId:null, selectedKind:null,
    op:0.84, showRoads:true, showStrat:false, showLabels:true,
    compare:false, compareSplit:800,
    visZones:{}, visFac:{}, undoStack:[]
  };
  const initialQuery = new URLSearchParams(location.search);
  const querySel = initialQuery.get("sel");
  const queryKind = initialQuery.get("kind");
  if (querySel && queryKind === "block" && data.blocks.some(b => b.id === querySel)) {
    state.selectedKind = "block"; state.selectedId = querySel;
  } else if (querySel && queryKind === "fac" && data.facilities.some(f => f.id === querySel)) {
    state.selectedKind = "fac"; state.selectedId = querySel;
  }
  const initialSelection = state.selectedKind === "block"
    ? data.blocks.find(b => b.id === state.selectedId)
    : data.facilities.find(f => f.id === state.selectedId);
  if (initialSelection) {
    state.phase = Math.max(state.phase, initialSelection.phase);
    if (initialSelection.retirePhase <= state.phase) state.phase = initialSelection.phase;
  }
  data.zoneTypes.forEach(z => state.visZones[z.id] = true);
  data.facilityLayers.forEach(f => state.visFac[f.id] = true);
  const ztMap = Object.fromEntries(data.zoneTypes.map(z => [z.id, z]));
  const flMap = Object.fromEntries(data.facilityLayers.map(f => [f.id, f]));

  // Presentation palette: semantic families with enough hue/lightness separation
  // to read at 45% overview.  Content colours stay untouched; exports use the
  // rendered SVG, so the legend, map and PNG all agree.
  const ZONE_COLORS = zonePalette.zones as Record<string, string>;
  const FACILITY_COLORS = zonePalette.facilities as Record<string, string>;
  const zoneColor = (id: string, fallback?: string) => ZONE_COLORS[id] || fallback || "#94a3b8";
  const facilityColor = (id: string, fallback?: string) => FACILITY_COLORS[id] || fallback || "#94a3b8";

  type LabelMode = "district" | "facility" | "detail";
  let labelMode: LabelMode = "facility";
  let hoverZone: string | null = null;
  let hoverFac: string | null = null;
  function nextLabelMode(zoom: number, current: LabelMode): LabelMode {
    if (current === "detail") {
      if (zoom >= 1.02) return "detail";
      return zoom < 0.57 ? "district" : "facility";
    }
    if (current === "facility") {
      if (zoom >= 1.08) return "detail";
      if (zoom < 0.56) return "district";
      return "facility";
    }
    if (zoom >= 1.08) return "detail";
    if (zoom >= 0.62) return "facility";
    return "district";
  }
  function updateLabelModeReadout(): void {
    const el = document.getElementById("label-mode-readout");
    if (!el) return;
    el.textContent = labelMode === "district" ? "片区" : labelMode === "facility" ? "设施" : "街区 + 设施";
  }

  const viewport = document.getElementById("viewport"), stage = document.getElementById("stage"), svg = document.getElementById("svg-main"), tooltip = document.getElementById("tooltip");
  let labelRenderTimer: number | null = null;
  function scheduleLabelRender(): void {
    if (labelRenderTimer !== null) window.clearTimeout(labelRenderTimer);
    labelRenderTimer = window.setTimeout(() => {
      labelRenderTimer = null;
      render();
    }, 120);
  }
  const camera = new Camera(viewport, stage, { size:1600, minZoom:0.3, maxZoom:4.8, onChange: () => {
    const zoomReadout = document.getElementById("zoom-readout");
    if (zoomReadout) zoomReadout.textContent = Math.round(camera.zoom*100)+"%";
    const next = nextLabelMode(camera.zoom, labelMode);
    if (next !== labelMode) {
      labelMode = next;
      updateLabelModeReadout();
      // Wheel gestures fire many times; rebuilding the label layer mid-gesture
      // causes a long task. Wait until the wheel settles.
      scheduleLabelRender();
    }
  } });
  function focusBox(x0,y0,x1,y1){ camera.focusBox(x0,y0,x1,y1); }
  let activeView = phaseViews[state.phase] || DEFAULT_VIEW.id;
  function focusView(id) {
    const view = VIEWS.find(v => v.id === id) || DEFAULT_VIEW;
    activeView = view.id;
    document.querySelectorAll("#bm-group button[data-bm]").forEach(button =>
      button.classList.toggle("active", button.dataset.bm === view.id));
    focusBox(...view.bbox);
  }
  document.getElementById("tips-box").innerHTML = data.meta.zoningPrinciples.map(t=>`<div class="tip-item">${escapeHtml(t)}</div>`).join("");
  renderGuide(document.getElementById("guide-title"), document.getElementById("guide-body"), UI.copy, "区域工作台使用指南");
  renderPhaseButtons(document.getElementById("phase-group"), data.phases, state.phase, setPhase);
  renderViewButtons(document.getElementById("bm-group"), VIEWS, activeView, view => {
    if (viewOpeningPhase[view.id] > state.phase) setPhase(viewOpeningPhase[view.id]);
    focusView(view.id);
    render();
  });
  populatePhaseSelect(document.getElementById("f-phase"), data.phases, false);
  showContractWarnings(validateWorkbenchContracts(workbench));

  function pushUndo() { state.undoStack.push(JSON.stringify(data)); if (state.undoStack.length > 25) state.undoStack.shift(); }
  function save(): boolean {
    const result = saveDraft("zoning", data, CONTENT_HASH);
    if (result.ok) markDraftSaved(saveStatus, result.savedAt);
    else markDraftSaveFailed(saveStatus, result.error || "本地存储写入失败");
    return result.ok;
  }

  function syncSelectionUrl() {
    try {
      const url = new URL(location.href);
      if (state.selectedId && state.selectedKind) {
        url.searchParams.set("sel", state.selectedId);
        url.searchParams.set("kind", state.selectedKind);
      } else {
        url.searchParams.delete("sel");
        url.searchParams.delete("kind");
      }
      history.replaceState(null, "", url.toString());
    } catch { /* ignore */ }
  }
  function clearSelection(): void {
    if (!state.selectedKind && !state.selectedId) return;
    state.selectedKind = null;
    state.selectedId = null;
    tooltip.style.display = "none";
    syncSelectionUrl();
    applySelectionVisuals();
    renderInsp();
  }
  function toggleSelection(kind: "block" | "fac", id: string): void {
    tooltip.style.display = "none";
    if (state.selectedKind === kind && state.selectedId === id) {
      state.selectedKind = null;
      state.selectedId = null;
    } else {
      state.selectedKind = kind;
      state.selectedId = id;
    }
    syncSelectionUrl();
    applySelectionVisuals();
  }
  function polyCentroid(pts) { return [pts.reduce((s,p)=>s+p[0],0)/pts.length, pts.reduce((s,p)=>s+p[1],0)/pts.length]; }
  function polyArea(pts) {
    let area = 0;
    for (let i=0;i<pts.length;i++) {
      const a = pts[i], b = pts[(i+1)%pts.length];
      area += a[0]*b[1] - b[0]*a[1];
    }
    return Math.abs(area)/2;
  }

  // Geometry is immutable between edits, but a full zoning render asks for the
  // same points/area/centroid of every block several times.  Cache the derived
  // values per object and invalidate them only when vertex editing runs.
  let geomVersion = 0;
  const geomCache = new WeakMap<object, { v: number; points: string; area: number; centroid: [number, number]; bounds: [number, number, number, number] }>();
  function markGeometryDirty() { geomVersion += 1; }
  function geomOf(obj: any) {
    let cached = geomCache.get(obj);
    if (cached && cached.v === geomVersion) return cached;
    const coords = obj.coords || [];
    let area2 = 0;
    let cx = 0;
    let cy = 0;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const parts: string[] = new Array(coords.length);
    for (let i = 0; i < coords.length; i++) {
      const p = coords[i];
      const n = coords[(i + 1) % coords.length];
      parts[i] = p[0] + "," + p[1];
      area2 += p[0] * n[1] - n[0] * p[1];
      cx += p[0];
      cy += p[1];
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
    const count = coords.length || 1;
    cached = {
      v: geomVersion,
      points: parts.join(" "),
      area: Math.abs(area2) / 2,
      centroid: [cx / count, cy / count],
      bounds: [minX, minY, maxX, maxY],
    };
    geomCache.set(obj, cached);
    return cached;
  }
  function pointsOf(obj: any) { return geomOf(obj).points; }
  function areaOf(obj: any) { return geomOf(obj).area; }
  function centroidOf(obj: any) { return geomOf(obj).centroid; }
  const blockShapes = new Map<string, SVGElement[]>();
  const facShapes = new Map<string, SVGElement>();
  let blockLayers: SVGElement[] = [];
  let facilityLayers: SVGElement[] = [];
  function syncZoningDim(): void {
    const dim = !!(state.selectedKind && state.selectedId) && !hoverZone && !hoverFac;
    blockLayers.forEach(layer => layer.setAttribute("opacity", String(dim ? state.op * .42 : state.op)));
    facilityLayers.forEach(layer => layer.setAttribute("opacity", dim ? ".38" : "1"));
  }

  function drawFacilityGlyph(g, layer, px, py, r) {
    const s = r * 0.62;
    const stroke = "#ffffff";
    const sw = 1.5;
    const add = (tag, attrs) => g.appendChild(svgEl(tag, { ...attrs, fill: "none", stroke, "stroke-width": sw, "stroke-linecap": "round", "stroke-linejoin": "round", "pointer-events": "none" }));
    if (layer === "fac_gov") {
      add("path", { d: `M ${px-s} ${py} L ${px} ${py-s*0.85} L ${px+s} ${py} Z` });
      add("line", { x1: px-s*0.7, y1: py, x2: px-s*0.7, y2: py+s*0.75 });
      add("line", { x1: px, y1: py, x2: px, y2: py+s*0.75 });
      add("line", { x1: px+s*0.7, y1: py, x2: px+s*0.7, y2: py+s*0.75 });
    } else if (layer === "fac_edu") {
      add("path", { d: `M ${px-s} ${py-s*0.45} L ${px} ${py-s*0.9} L ${px+s} ${py-s*0.45} Z` });
      add("line", { x1: px-s*0.8, y1: py-s*0.2, x2: px+s*0.8, y2: py-s*0.2 });
      add("line", { x1: px, y1: py-s*0.2, x2: px, y2: py+s*0.55 });
      add("line", { x1: px-s*0.6, y1: py+s*0.55, x2: px+s*0.6, y2: py+s*0.55 });
    } else if (layer === "fac_health") {
      add("line", { x1: px-s*0.75, y1: py, x2: px+s*0.75, y2: py });
      add("line", { x1: px, y1: py-s*0.75, x2: px, y2: py+s*0.75 });
    } else if (layer === "fac_safety") {
      add("path", { d: `M ${px} ${py-s} L ${px+s*0.85} ${py-s*0.65} L ${px+s*0.7} ${py+s*0.25} L ${px} ${py+s} L ${px-s*0.7} ${py+s*0.25} L ${px-s*0.85} ${py-s*0.65} Z` });
      add("line", { x1: px, y1: py-s*0.2, x2: px, y2: py+s*0.3 });
    } else if (layer === "fac_utility") {
      add("path", { d: `M ${px-s*0.25} ${py-s} L ${px+s*0.55} ${py-s*0.2} L ${px+s*0.05} ${py-s*0.2} L ${px+s*0.35} ${py+s} L ${px-s*0.55} ${py+s*0.05} L ${px-s*0.05} ${py+s*0.05} Z` });
    } else if (layer === "fac_stop" || layer === "fac_hub") {
      add("rect", { x: px-s, y: py-s, width: 2*s, height: 1.6*s, rx: s*0.3 });
      if (layer === "fac_hub") add("line", { x1:px, y1:py-s, x2:px, y2:py+s*0.6 });
      add("line", { x1:px-s, y1:py, x2:px+s, y2:py });
    } else if (layer === "fac_freight") {
      add("rect", { x: px-s, y: py-s*0.65, width: 2*s, height: 1.3*s });
      add("line", { x1:px-s/3, y1:py-s*0.65, x2:px-s/3, y2:py+s*0.65 });
      add("line", { x1:px+s/3, y1:py-s*0.65, x2:px+s/3, y2:py+s*0.65 });
    } else if (layer === "fac_green") {
      add("polygon", { points: [[px,py-s],[px+s,py+s*.5],[px-s,py+s*.5]].map(p=>p.join(",")).join(" ") });
      add("line", { x1:px, y1:py+s*.5, x2:px, y2:py+s });
    } else {
      add("circle", { cx: px, cy: py, r: s * 0.45 });
    }
  }


  function applySpotlight(): void {
    if (!hoverZone && !hoverFac) {
      if (svg.classList.contains("zone-focus") || svg.classList.contains("fac-focus")) {
        svg.querySelectorAll(".is-focused").forEach(el => el.classList.remove("is-focused"));
        svg.classList.remove("zone-focus", "fac-focus");
      }
      syncZoningDim();
      return;
    }
    let zoneHits = 0;
    let facHits = 0;
    svg.querySelectorAll<SVGElement>(".feat-shape[data-zone-type]").forEach(el => {
      const match = !!hoverZone && el.getAttribute("data-zone-type") === hoverZone;
      el.classList.toggle("is-focused", match);
      if (match) zoneHits += 1;
    });
    svg.querySelectorAll<SVGElement>(".fac-pin[data-fac-layer]").forEach(el => {
      const match = !!hoverFac && el.getAttribute("data-fac-layer") === hoverFac;
      el.classList.toggle("is-focused", match);
      if (match) facHits += 1;
    });
    // Do not dim the whole map when the hovered type is hidden by the phase or
    // by its own checkbox.
    svg.classList.toggle("zone-focus", !!hoverZone && zoneHits > 0);
    svg.classList.toggle("fac-focus", !!hoverFac && facHits > 0);
    syncZoningDim();
  }

  function render() {
    if (labelRenderTimer !== null) {
      window.clearTimeout(labelRenderTimer);
      labelRenderTimer = null;
    }
    const frag = document.createDocumentFragment();
    blockShapes.clear();
    facShapes.clear();
    blockLayers = [];
    facilityLayers = [];
    const pObj = data.phases.find(p => p.id === state.phase);
    document.getElementById("phase-hud").textContent = pObj.code + " " + (pObj.label || pObj.name);
    setCampaign(pObj.code, pObj.label || pObj.name);
    const labelCandidates: LabelCandidate[] = [];
    const overview = labelMode === "district";

    // Optional Strategy / ECO reference overlay
    if (state.showStrat && stratData) {
      const sg = svgEl("g", {"pointer-events":"none"});
      stratData.features.filter(x => x.layer==="eco" || (x.layer==="circles" && x.phase<=state.phase)).forEach(z => {
        sg.appendChild(svgEl("path", {
          d: strategyPolygonPath(z), "fill-rule": "evenodd",
          fill: z.layer==="eco" ? "#059669" : z.color, "fill-opacity": z.layer==="eco" ? 0.14 : 0.05,
          stroke: z.layer==="eco" ? "#10b981" : "#94a3b8", "stroke-width": 1.6, "stroke-dasharray": "6 5"
        }));
      });
      frag.appendChild(sg);
    }

    // 1. Organic Curved Zoning Blocks
    const visBlocks = data.blocks.filter(b => {
      if (!state.visZones[b.zoneType]) return false;
      if (b.retirePhase && state.phase >= b.retirePhase) return false;
      return b.phase <= state.phase;
    });

    const drawBlockLayer = (container, list) => {
      const zg = svgEl("g", { opacity: state.op, class: "block-layer" });
      blockLayers.push(zg);
      list.forEach(b => {
        const sel = state.selectedKind==="block" && b.id===state.selectedId;
        const meta = ztMap[b.zoneType] || {color:b.color};
        const fill = zoneColor(b.zoneType, meta.color);
        const isNew = state.phase > 1 && b.phase === state.phase;
        // The light transport reserve needs a dark outline to read on the photo.
        const outline = b.zoneType === "transport_site" ? "#0f172a" : fill;
        const pts = pointsOf(b);
        const poly = svgEl("polygon", {
          points: pts,
          "data-zone-id": b.id,
          "data-zone-type": b.zoneType,
          fill, "fill-opacity": isNew ? 0.76 : 0.63,
          stroke: outline,
          "stroke-width": b.zoneType === "transport_site" ? 1.8 : isNew ? 1.6 : 1.15,
          "stroke-linejoin": "round",
          class: "feat-shape" + (isNew ? " phase-new" : "")
        });
        poly.onmousedown = e => { if(state.tool==="add_fac") return; e.stopPropagation(); toggleSelection("block", b.id); };
        poly.onmousemove = e => {
          tooltip.style.display="block"; tooltip.style.left=(e.clientX+12)+"px"; tooltip.style.top=(e.clientY+12)+"px";
          tooltip.innerHTML=`<b>${escapeHtml(b.name)}</b><span class="tip-accent">${escapeHtml(meta.name||"")} · P${b.phase}</span><span class="tip-note">${escapeHtml(b.notes || "")}</span>`;
        };
        poly.onmouseleave = () => tooltip.style.display="none";
        const existing = blockShapes.get(b.id);
        if (existing) existing.push(poly);
        else blockShapes.set(b.id, [poly]);
        zg.appendChild(poly);
      });
      container.appendChild(zg);
    };

    let labelBlocks = visBlocks;
    if (state.compare) {
      const split = state.compareSplit;
      const defs = svgEl("defs");
      const clipL = svgEl("clipPath", { id: "zoning-cmp-left" });
      clipL.appendChild(svgEl("rect", { x: 0, y: 0, width: split, height: 1600 }));
      const clipR = svgEl("clipPath", { id: "zoning-cmp-right" });
      clipR.appendChild(svgEl("rect", { x: split, y: 0, width: 1600 - split, height: 1600 }));
      defs.appendChild(clipL); defs.appendChild(clipR); frag.appendChild(defs);
      const leftBlocks = data.blocks.filter(b => {
        if (!state.visZones[b.zoneType]) return false;
        if (b.retirePhase && 1 >= b.retirePhase) return false;
        return b.phase <= 1;
      });
      const leftGroup = svgEl("g", { "clip-path": "url(#zoning-cmp-left)" });
      drawBlockLayer(leftGroup, leftBlocks);
      frag.appendChild(leftGroup);
      const rightGroup = svgEl("g", { "clip-path": "url(#zoning-cmp-right)" });
      drawBlockLayer(rightGroup, visBlocks);
      frag.appendChild(rightGroup);
      labelBlocks = visBlocks.filter(b => {
        if (state.selectedKind==="block" && b.id===state.selectedId) return true;
        const [cx] = centroidOf(b);
        return b.phase === 1 || cx >= split;
      });
    } else {
      drawBlockLayer(frag, visBlocks);
    }
    frag.appendChild(svgEl("g", { class: "selection-underlay", "pointer-events": "none" }));

    // 2. Roads and the starting-phase interchange reserve
    if (state.showRoads && roadData) {
      const rg = svgEl("g", { opacity: 0.84, "pointer-events":"none" });
      const rOrder = Object.fromEntries((roadData.subTypes || []).map(st => [st.id, st.order ?? 10]));
      const roads = roadData.features.filter(r => r.category==="road" && r.phase<=state.phase && r.type==="polyline");
      roads.sort((a,b) => (rOrder[a.subType]??10) - (rOrder[b.subType]??10)).forEach(r => {
        const pts = pointsOf(r);
        const wMap = {road_highway:4.4, road_express:3.2, road_arterial:2.6, road_collector:1.9, road_local:1.05, road_alley:0.8};
        const cMap = {road_highway:"#f97316", road_express:"#fb7185", road_arterial:"#facc15", road_collector:"#38bdf8", road_local:"#e2e8f0", road_alley:"#94a3b8"};
        const w = wMap[r.subType] || 1.2;
        const c = cMap[r.subType] || "#f1f5f9";
        if (r.subType==="road_highway") {
          rg.appendChild(svgEl("polyline",{points:pts,fill:"none",stroke:"#0f172a","stroke-width":w+2.4,"stroke-linecap":"round","stroke-linejoin":"round"}));
        }
        rg.appendChild(svgEl("polyline",{
          points:pts, fill:"none", stroke:c, "stroke-width":w,
          "stroke-dasharray":r.subType==="road_alley"?"5 4":"",
          "stroke-linecap":"round", "stroke-linejoin":"round"
        }));
      });
      // Neutral reserve ring at the current IC_P1_TRUMPET node
      const trumpet = roadData.features.find(r => r.id === "IC_P1_TRUMPET");
      const [rtx, rty] = trumpet?.coords?.[0] ?? [680, 852];
      rg.appendChild(svgEl("circle",{cx:rtx,cy:rty,r:20,fill:"rgba(148,163,184,0.06)",stroke:"rgba(148,163,184,0.55)","stroke-width":1.6,"stroke-dasharray":"5 4"}));
      frag.appendChild(rg);
    }

    // 3. Gather block labels (priority by area), placed after facilities.
    if (state.showLabels && labelMode === "detail") {
      [...labelBlocks]
        .sort((a,b) => areaOf(b) - areaOf(a))
        .forEach(b => {
          const [cx, cy] = centroidOf(b);
          const sel = state.selectedKind==="block" && b.id===state.selectedId;
          const area = areaOf(b);
          if (!sel && b.district && area * camera.zoom ** 2 < 1150) return;
          labelCandidates.push({
            x: cx, y: cy,
            text: b.shortName || b.name.slice(0,6),
            cls: "feat-label",
            priority: Math.min(30, Math.floor(area / 150)),
            force: sel,
            fontSize: Math.max(2.4, 12 / camera.zoom)
          });
        });
    }

    // 4. Facilities
    const visFacs = data.facilities.filter(f => state.visFac[f.layer] && activeAt(f, state.phase));
    const facilityLayer = svgEl("g", { class: "facility-layer" });
    facilityLayers.push(facilityLayer);
    visFacs.forEach(f => {
      if (state.compare && f.phase > 1 && f.coords[0][0] < state.compareSplit) return;
      const sel = state.selectedKind==="fac" && f.id===state.selectedId;
      const [px,py] = f.coords[0];
      const g = svgEl("g",{class:"feat-shape fac-pin", "data-fac-layer":f.layer, "data-fac-id":f.id});
      const radius = sel ? 9.5 : overview ? 4.6 : 7.2;
      g.appendChild(svgEl("circle",{cx:px,cy:py,r:radius,fill:facilityColor(f.layer, f.color),stroke:sel?"#facc15":"#ffffff","stroke-width":overview?1.3:2.2}));
      if (!overview || sel) drawFacilityGlyph(g, f.layer, px, py, radius);
      g.onmousedown = e => { if(state.tool==="add_fac") return; e.stopPropagation(); toggleSelection("fac", f.id); };
      g.onmousemove = e => {
        const fl = flMap[f.layer];
        tooltip.style.display="block"; tooltip.style.left=(e.clientX+12)+"px"; tooltip.style.top=(e.clientY+12)+"px";
        tooltip.innerHTML=`<b>${escapeHtml(f.name)}</b><span class="tip-warn">${escapeHtml(fl?fl.name:"")} · P${f.phase}</span><span class="tip-note">${escapeHtml(f.notes || "")}</span>`;
      };
      g.onmouseleave = () => tooltip.style.display="none";
      facShapes.set(f.id, g);
      facilityLayer.appendChild(g);
      if (state.showLabels && labelMode !== "district") {
        labelCandidates.push({
          x: px, y: py - 11,
          text: f.shortName || f.name.split("(")[0].trim().slice(0,6),
          cls: "fac-label",
          priority: labelMode === "detail" ? 26 : 35,
          force: sel,
          fontSize: Math.max(2.2, 11 / camera.zoom)
        });
      }
    });
    frag.appendChild(facilityLayer);
    frag.appendChild(svgEl("g", { class: "selection-facility", "pointer-events": "none" }));

    const viewBounds = camera.visibleBounds(14);
    if (state.showLabels && labelMode === "district") {
      for (const district of stratData.features.filter(f => f.layer === "circles" && /^S[1-9]$/.test(f.id) && f.phase <= state.phase)) {
        const [x,y] = district.labelAt ?? polyCentroid(district.coords);
        labelCandidates.push({
          x, y,
          text: district.name.split(" ")[1],
          cls:"zoning-district-label",
          priority:50,
          fontSize: Math.max(8, 15 / camera.zoom)
        });
      }
    }
    if (state.showLabels && labelCandidates.length) {
      const compact = window.matchMedia("(max-width: 1180px)").matches;
      const mid = window.matchMedia("(max-width: 1360px)").matches;
      appendPriorityLabels(frag, labelCandidates, {
        charWidth: compact ? 13 : mid ? 10.5 : 10,
        height: compact ? 21 : mid ? 16 : 14,
        bounds: viewBounds
      });
    }

    if (state.compare) {
      const split = state.compareSplit;
      const compareBounds = camera.visibleBounds(14);
      const labelY = compareBounds.y0 + 34;
      frag.appendChild(svgEl("line", {
        x1: split, y1: 0, x2: split, y2: 1600,
        stroke: "#f97316", "stroke-width": 2.2, "stroke-dasharray": "9 6",
        opacity: 0.9, "pointer-events": "none"
      }));
      const leftLabel = svgEl("text", { x: compareBounds.x0 + 14, y: labelY, class: "compare-label", "text-anchor": "start" });
      leftLabel.textContent = "P1 起步";
      const rightLabel = svgEl("text", { x: compareBounds.x1 - 14, y: labelY, class: "compare-label", "text-anchor": "end" });
      rightLabel.textContent = "P1 + P2";
      frag.appendChild(leftLabel); frag.appendChild(rightLabel);
    }

    document.getElementById("count-readout").textContent = `用地 ${visBlocks.length} 块 · 设施 ${visFacs.length} / ${data.facilities.length} 处`;

    const newFacilities = visFacs.filter(f => f.phase === state.phase).length;
    const newBlocks = visBlocks.filter(b => b.phase === state.phase).length;
    const phaseSummary = document.getElementById("phase-summary");
    if (phaseSummary) {
      phaseSummary.innerHTML = `<b>${escapeHtml(pObj.code)} ${escapeHtml(pObj.label || pObj.name)}</b><span>本阶段新增 ${newBlocks} 块用地、${newFacilities} 处设施 · 当前显示 ${visBlocks.length} 块、${visFacs.length} 处</span>` +
        (state.phase > 1 ? '<small>同色较实的街坊为当期新增</small>' : "") +
        (state.compare ? '<small class="compare-note">分屏 · 左 P1 / 右 P1+P2</small>' : "");
    }

    const landuseBar = document.getElementById("landuse-bar");
    const landuseLegend = document.getElementById("landuse-legend");
    const landusePhase = document.getElementById("landuse-phase");
    if (landuseBar && landuseLegend) {
      const areaByGroup = new Map<string, number>();
      for (const block of visBlocks) {
        const groupId = zoneGroupOf(block.zoneType).id;
        areaByGroup.set(groupId, (areaByGroup.get(groupId) || 0) + areaOf(block));
      }
      const rows = ZONE_GROUPS.map(group => ({ ...group, area: areaByGroup.get(group.id) || 0 }));
      const total = rows.reduce((sum, row) => sum + row.area, 0);
      const activeRows = rows.filter(row => row.area > 0);
      if (landusePhase) landusePhase.textContent = pObj.code;
      if (total <= 0) {
        landuseBar.innerHTML = "";
        landuseLegend.innerHTML = `<div class="landuse-empty">当前阶段暂无可见街区</div>`;
      } else {
        landuseBar.innerHTML = activeRows
          .map(row => {
            const pct = (row.area / total) * 100;
            return `<span style="width:${pct.toFixed(2)}%;background:${escapeHtml(row.color)}" title="${escapeHtml(row.label)} ${pct.toFixed(1)}%"></span>`;
          })
          .join("");
        landuseLegend.innerHTML = activeRows
          .map(row => {
            const pct = (row.area / total) * 100;
            return `<div class="landuse-row"><span class="landuse-key" style="--c:${escapeHtml(row.color)}"></span><b>${escapeHtml(row.label)}</b><span>${pct.toFixed(0)}%</span></div>`;
          })
          .join("");
      }
    }

    // 5. Vertex Editing Handles (Drag + Midpoint Insert + Right-click Delete)
    if (state.tool==="edit" && state.selectedId) {
      const obj = state.selectedKind==="block" ? data.blocks.find(b=>b.id===state.selectedId) : data.facilities.find(f=>f.id===state.selectedId);
      if (obj) {
        if (state.selectedKind==="block" && obj.coords.length >= 3) {
          for (let i=0; i<obj.coords.length; i++) {
            const a=obj.coords[i], b=obj.coords[(i+1)%obj.coords.length], mx=(a[0]+b[0])/2, my=(a[1]+b[1])/2;
            const mh = svgEl("circle",{cx:mx,cy:my,r:4.2,class:"mid-handle"});
            mh.onmousedown = e => { e.stopPropagation(); pushUndo(); markGeometryDirty(); obj.coords.splice(i+1,0,[Math.round(mx),Math.round(my)]); save(); render(); };
            frag.appendChild(mh);
          }
        }
        obj.coords.forEach((pt, idx) => {
          const h = svgEl("circle",{cx:pt[0],cy:pt[1],r:5.8,class:"vertex-handle"});
          h.onmousedown = e => {
            if (e.button===2) {
              e.preventDefault(); e.stopPropagation();
              if (state.selectedKind==="block" && obj.coords.length>3) { pushUndo(); markGeometryDirty(); obj.coords.splice(idx,1); save(); render(); }
              return;
            }
            e.stopPropagation(); pushUndo();
            const mv = ev => { const r=svg.getBoundingClientRect(); pt[0]=Math.round((ev.clientX-r.left)/r.width*1600); pt[1]=Math.round((ev.clientY-r.top)/r.height*1600); markGeometryDirty(); render(); };
            const up = () => { window.removeEventListener("mousemove",mv); window.removeEventListener("mouseup",up); save(); };
            window.addEventListener("mousemove",mv); window.addEventListener("mouseup",up);
          };
          h.oncontextmenu = e => e.preventDefault();
          frag.appendChild(h);
        });
      }
    }
    svg.replaceChildren(frag);
    applySelectionVisuals();
    applySpotlight();
  }

  function applySelectionVisuals(): void {
    const hasSelection = !!(state.selectedKind && state.selectedId);
    svg.classList.toggle("has-selection", hasSelection);
    svg.querySelectorAll(".feat-shape.is-selected").forEach(el => el.classList.remove("is-selected"));
    svg.querySelector(".selection-extra")?.remove();
    const blockUnderlay = svg.querySelector(".selection-underlay");
    const facilityUnderlay = svg.querySelector(".selection-facility");
    blockUnderlay?.replaceChildren();
    facilityUnderlay?.replaceChildren();
    syncZoningDim();
    if (!hasSelection) { renderInsp(); return; }
    const kind = state.selectedKind;
    const id = state.selectedId;
    const obj = kind === "block"
      ? data.blocks.find(b => b.id === id)
      : data.facilities.find(f => f.id === id);
    if (!obj) { renderInsp(); return; }
    if (kind === "block") {
      (blockShapes.get(id) || []).forEach(el => el.classList.add("is-selected"));
    } else {
      facShapes.get(id)?.classList.add("is-selected");
    }
    const extra = svgEl("g", { class: "selection-extra", "pointer-events": "none" });
    const anchor = kind === "block" ? centroidOf(obj) : obj.coords[0];
    if (kind === "block") {
      const meta = ztMap[obj.zoneType] || { color: obj.color };
      const isNew = state.phase > 1 && obj.phase === state.phase;
      blockUnderlay?.appendChild(svgEl("polygon", {
        points: pointsOf(obj), fill: zoneColor(obj.zoneType, meta.color),
        "fill-opacity": isNew ? 0.76 : 0.63, stroke: "#ffffff", "stroke-width": 3.2,
        "stroke-linejoin": "round"
      }));
      extra.appendChild(svgEl("polygon", {
        points: pointsOf(obj), fill: "none", stroke: "#ff8a5c", "stroke-width": 6,
        "stroke-linejoin": "round", opacity: .9
      }));
    } else {
      const [px, py] = obj.coords[0];
      facilityUnderlay?.appendChild(svgEl("circle", {
        cx: px, cy: py, r: 9.5, fill: facilityColor(obj.layer, obj.color),
        stroke: "#facc15", "stroke-width": 2.4
      }));
      if (facilityUnderlay) drawFacilityGlyph(facilityUnderlay, obj.layer, px, py, 9.5);
      extra.appendChild(svgEl("circle", {
        cx: px, cy: py, r: 14.5, fill: "none", stroke: "#ff8a5c", "stroke-width": 2.5
      }));
    }
    appendSelectionTag(extra, `${obj.name} · P${obj.phase}`, anchor[0], anchor[1], {
      bounds: camera.visibleBounds(14),
      zoom: camera.zoom
    });
    svg.appendChild(extra);
    renderInsp();
  }

  function renderInsp() {
    const obj = state.selectedKind==="block" ? data.blocks.find(b=>b.id===state.selectedId) : data.facilities.find(f=>f.id===state.selectedId);
    document.getElementById("insp-empty").style.display = obj ? "none" : "block";
    document.getElementById("insp-form").style.display = obj ? "block" : "none";
    if (!obj) return;
    document.getElementById("f-name").value = obj.name || "";
    document.getElementById("f-short").value = obj.shortName || "";
    document.getElementById("f-phase").value = obj.phase;
    const access = accessFeatures.get(obj.roadAccessRef || obj.accessRef);
    const accessRow = document.getElementById("f-access");
    accessRow.hidden = !access;
    accessRow.replaceChildren();
    if (access) {
      accessRow.appendChild(document.createTextNode("接入参考 "));
      const link = document.createElement("a");
      link.className = "cross-link";
      const phase = Math.max(state.phase, Number(access.phase) || state.phase);
      link.href = `./traffic.html?phase=${phase}&sel=${encodeURIComponent(access.id)}`;
      link.title = "打开路网交通页并选中该道路";
      link.textContent = access.name.split("（")[0];
      accessRow.appendChild(link);
      accessRow.append(" · P" + access.phase + " 开通");
    }
    const statusRow = document.getElementById("f-planning-status");
    const status = [obj.planningStatus, obj.accessStatus, obj.retirePhase && ("P" + obj.retirePhase + " 退出")]
      .filter(Boolean).join(" · ");
    statusRow.hidden = !status;
    statusRow.textContent = status;
    document.getElementById("f-notes").value = obj.notes || "";
    document.getElementById("wrap-zt").style.display = state.selectedKind==="block" ? "flex" : "none";
    document.getElementById("wrap-fl").style.display = state.selectedKind==="fac" ? "flex" : "none";
    if (state.selectedKind==="block") document.getElementById("f-zt").value = obj.zoneType;
    else document.getElementById("f-fl").value = obj.layer;
  }

  // Left Sidebar Controls
  const zc = document.getElementById("zone-controls"), fZt = document.getElementById("f-zt");
  const zoneTypeCountEl = document.getElementById("zone-type-count");
  if (zoneTypeCountEl) zoneTypeCountEl.textContent = String(data.zoneTypes.length);
  const facTotalCountEl = document.getElementById("fac-total-count");
  if (facTotalCountEl) facTotalCountEl.textContent = String(data.facilities.length);
  const zoneBlockCounts = new Map<string, number>();
  data.blocks.forEach(b => zoneBlockCounts.set(b.zoneType, (zoneBlockCounts.get(b.zoneType) || 0) + 1));

  const ZONE_SECTIONS = [
    { id: "res", label: "住宅 / 混合", match: /^res_/ },
    { id: "com", label: "商业", match: /^com_/ },
    { id: "off", label: "办公", match: /^off_/ },
    { id: "ind", label: "工业 / 采集", match: /^ind_/ },
    { id: "green", label: "公园 / 防护", match: /^(?:park_civic|protection_green)$/ },
    { id: "civic", label: "公共服务", match: /^civic_/ },
    { id: "trans", label: "交通 / 预留", match: /^transport_/ },
  ];
  // Land-use structure keeps mixed use separate from pure housing and separates
  // civic/transport from parks.  Sidebar headings stay coarser to avoid noise.
  const ZONE_GROUPS = [
    { id: "res", label: "住宅", color: zoneColor("res_med"), match: /^res_(?:low|med|high)$/ },
    { id: "mix", label: "商住混合", color: zoneColor("res_mix"), match: /^res_mix$/ },
    { id: "com", label: "商业", color: zoneColor("com_low"), match: /^com_/ },
    { id: "off", label: "办公", color: zoneColor("off_low"), match: /^off_/ },
    { id: "ind", label: "工业/采集", color: zoneColor("ind_mfg"), match: /^ind_/ },
    { id: "green", label: "公园/防护", color: zoneColor("park_civic"), match: /^(?:park_civic|protection_green)$/ },
    { id: "civic", label: "公共服务", color: zoneColor("civic_site"), match: /^civic_/ },
    { id: "trans", label: "交通/预留", color: zoneColor("transport_site"), match: /^transport_/ },
    { id: "other", label: "其他", color: "#94a3b8", match: /$^/ },
  ];
  const zoneGroupOf = (id: string) => ZONE_GROUPS.find(g => g.match.test(id)) || ZONE_GROUPS[ZONE_GROUPS.length - 1];
  const bindZoneSpotlight = (el: HTMLElement, zoneId: string) => {
    el.addEventListener("mouseenter", () => { hoverZone = zoneId; hoverFac = null; applySpotlight(); });
    el.addEventListener("mouseleave", () => { if (hoverZone === zoneId) { hoverZone = null; applySpotlight(); } });
    const input = el.querySelector("input");
    if (input) {
      input.addEventListener("focus", () => { hoverZone = zoneId; hoverFac = null; applySpotlight(); });
      input.addEventListener("blur", () => { if (hoverZone === zoneId) { hoverZone = null; applySpotlight(); } });
    }
  };
  data.zoneTypes.forEach(z => {
    const opt = document.createElement("option"); opt.value=z.id; opt.textContent=z.name; fZt.appendChild(opt);
  });
  ZONE_SECTIONS.forEach(section => {
    const types = data.zoneTypes.filter(z => section.match.test(z.id));
    if (!types.length) return;
    const heading = document.createElement("div");
    heading.className = "zone-group-title";
    const blockCount = data.blocks.filter(b => section.match.test(b.zoneType)).length;
    heading.innerHTML = `<span>${escapeHtml(section.label)}</span><b>${types.length} 类 · ${blockCount} 块</b>`;
    zc.appendChild(heading);
    types.forEach(z => {
      const lbl = document.createElement("label");
      lbl.className = "zone-row";
      lbl.dataset.zoneType = z.id;
      lbl.title = `${z.name} · ${zoneBlockCounts.get(z.id) || 0} 块 · 悬停高亮`;
      lbl.innerHTML = `<input type="checkbox" id="chk_z_${escapeHtml(z.id)}" checked/><span class="swatch" style="background:${escapeHtml(zoneColor(z.id, z.color))}"></span><span class="zone-name" title="${escapeHtml(z.name)}">${escapeHtml(z.name)}</span><b class="row-count">${zoneBlockCounts.get(z.id) || 0}</b>`;
      lbl.querySelector("input").onchange = e => { state.visZones[z.id]=e.target.checked; render(); };
      bindZoneSpotlight(lbl, z.id);
      zc.appendChild(lbl);
    });
  });
  // Unknown future zone types stay reachable instead of disappearing.
  data.zoneTypes.filter(z => !ZONE_SECTIONS.some(section => section.match.test(z.id))).forEach(z => {
    const lbl = document.createElement("label");
    lbl.className = "zone-row";
    lbl.dataset.zoneType = z.id;
    lbl.title = `${z.name} · ${zoneBlockCounts.get(z.id) || 0} 块 · 悬停高亮`;
    lbl.innerHTML = `<input type="checkbox" id="chk_z_${escapeHtml(z.id)}" checked/><span class="swatch" style="background:${escapeHtml(zoneColor(z.id, z.color))}"></span><span class="zone-name" title="${escapeHtml(z.name)}">${escapeHtml(z.name)}</span><b class="row-count">${zoneBlockCounts.get(z.id) || 0}</b>`;
    lbl.querySelector("input").onchange = e => { state.visZones[z.id]=e.target.checked; render(); };
    bindZoneSpotlight(lbl, z.id);
    zc.appendChild(lbl);
  });
  document.getElementById("btn-all-zones").onclick = () => {
    const allOn = data.zoneTypes.every(z => state.visZones[z.id]);
    data.zoneTypes.forEach(z => { state.visZones[z.id]=!allOn; document.getElementById("chk_z_"+z.id).checked=!allOn; });
    render();
  };

  const fc = document.getElementById("fac-controls"), fFl = document.getElementById("f-fl");
  const FACILITY_SHORT: Record<string, string> = {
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
  const facilityCounts = new Map<string, number>();
  data.facilities.forEach(f => facilityCounts.set(f.layer, (facilityCounts.get(f.layer) || 0) + 1));
  const bindFacilitySpotlight = (el: HTMLElement, layerId: string) => {
    el.addEventListener("mouseenter", () => { hoverFac = layerId; hoverZone = null; applySpotlight(); });
    el.addEventListener("mouseleave", () => { if (hoverFac === layerId) { hoverFac = null; applySpotlight(); } });
    const input = el.querySelector("input");
    if (input) {
      input.addEventListener("focus", () => { hoverFac = layerId; hoverZone = null; applySpotlight(); });
      input.addEventListener("blur", () => { if (hoverFac === layerId) { hoverFac = null; applySpotlight(); } });
    }
  };
  data.facilityLayers.forEach(fl => {
    const count = facilityCounts.get(fl.id) || 0;
    const lbl = document.createElement("label");
    lbl.className = "zone-row fac-row";
    lbl.dataset.facLayer = fl.id;
    lbl.title = `${fl.name} · ${count} 处 · 悬停高亮`;
    lbl.innerHTML = `<input type="checkbox" id="chk_f_${escapeHtml(fl.id)}" checked/><span class="swatch fac-swatch" style="background:${escapeHtml(facilityColor(fl.id))}"></span><span class="zone-name" title="${escapeHtml(fl.name)}">${escapeHtml(FACILITY_SHORT[fl.id] || fl.name)}</span><b class="row-count">${count}</b>`;
    lbl.querySelector("input").onchange = e => { state.visFac[fl.id]=e.target.checked; render(); };
    bindFacilitySpotlight(lbl, fl.id);
    fc.appendChild(lbl);
    const opt = document.createElement("option"); opt.value=fl.id; opt.textContent=fl.name; fFl.appendChild(opt);
  });
  document.getElementById("btn-all-fac").onclick = () => {
    const allOn = data.facilityLayers.every(f => state.visFac[f.id]);
    data.facilityLayers.forEach(f => { state.visFac[f.id]=!allOn; document.getElementById("chk_f_"+f.id).checked=!allOn; });
    render();
  };

  document.getElementById("chk-roads").onchange = e => { state.showRoads=e.target.checked; render(); };
  document.getElementById("chk-strat").onchange = e => { state.showStrat=e.target.checked; render(); };
  document.getElementById("chk-labels").onchange = e => { state.showLabels=e.target.checked; render(); };

  ["f-name","f-short","f-zt","f-fl","f-phase","f-notes"].forEach(id => document.getElementById(id).onchange = () => {
    const obj = state.selectedKind==="block" ? data.blocks.find(b=>b.id===state.selectedId) : data.facilities.find(f=>f.id===state.selectedId);
    if (!obj) return;
    pushUndo();
    obj.name = document.getElementById("f-name").value;
    obj.shortName = document.getElementById("f-short").value;
    obj.phase = parseInt(document.getElementById("f-phase").value,10);
    obj.notes = document.getElementById("f-notes").value;
    if (state.selectedKind==="block") { obj.zoneType=document.getElementById("f-zt").value; obj.color=zoneColor(obj.zoneType, ztMap[obj.zoneType]?.color); }
    else { obj.layer=document.getElementById("f-fl").value; }
    save(); render();
  });
  document.getElementById("btn-clear-sel").onclick = clearSelection;
  document.getElementById("btn-del").onclick = () => {
    pushUndo();
    if (state.selectedKind==="block") data.blocks = data.blocks.filter(b=>b.id!==state.selectedId);
    else data.facilities = data.facilities.filter(f=>f.id!==state.selectedId);
    state.selectedId=null; state.selectedKind=null; syncSelectionUrl(); save(); render();
  };

  function setPhase(phase) {
    state.phase = phase;
    if (phase !== 2 && state.compare) {
      state.compare = false;
      syncCompareUI();
    }
    writeSharedPhase(phase);
    renderPhaseButtons(document.getElementById("phase-group"), data.phases, state.phase, setPhase);
    const selected = state.selectedKind === "block"
      ? data.blocks.find(b => b.id === state.selectedId)
      : data.facilities.find(f => f.id === state.selectedId);
    if (selected && (selected.phase > phase || selected.retirePhase <= phase)) {
      state.selectedId = null;
      syncSelectionUrl();
    }
    focusView(phaseViews[phase] || DEFAULT_VIEW.id);
    render();
    svg.classList.remove("phase-in");
    void svg.getBoundingClientRect();
    svg.classList.add("phase-in");
  }

  const compareChk = document.getElementById("chk-compare");
  const splitSlider = document.getElementById("split-slider");
  function syncCompareUI() {
    if (compareChk) compareChk.checked = state.compare;
    if (splitSlider) {
      splitSlider.disabled = !state.compare;
      splitSlider.value = String(state.compareSplit);
    }
  }
  compareChk.onchange = () => {
    state.compare = !!compareChk.checked;
    if (state.compare && state.phase !== 2) {
      setPhase(2);
    }
    syncCompareUI();
    render();
  };
  splitSlider.oninput = () => {
    state.compareSplit = Number(splitSlider.value);
    if (state.compare) render();
  };
  syncCompareUI();

  const zoneSearch = document.getElementById("zone-search");
  const zoneSearchResults = document.getElementById("zone-search-results");
  function runZoneSearch() {
    const q = String(zoneSearch.value || "").trim().toLowerCase();
    if (!q) {
      zoneSearchResults.innerHTML = "";
      return;
    }
    const blocks = data.blocks
      .filter(b => b.id.toLowerCase().includes(q) || String(b.name).toLowerCase().includes(q) || String(b.notes).toLowerCase().includes(q) || String(ztMap[b.zoneType]?.name || "").toLowerCase().includes(q))
      .slice(0, 6);
    const facs = data.facilities
      .filter(f => f.id.toLowerCase().includes(q) || String(f.name).toLowerCase().includes(q) || String(f.notes).toLowerCase().includes(q) || String(flMap[f.layer]?.name || "").toLowerCase().includes(q))
      .slice(0, 6);
    if (!blocks.length && !facs.length) {
      zoneSearchResults.innerHTML = `<div class="search-empty">没有匹配的街区或设施</div>`;
      return;
    }
    zoneSearchResults.innerHTML =
      blocks.map(b => `<button class="search-result" data-kind="block" data-id="${escapeHtml(b.id)}"><b>${escapeHtml(b.name)}</b><small>${escapeHtml(b.id)} · 街区 · P${b.phase}</small></button>`).join("") +
      facs.map(f => `<button class="search-result" data-kind="fac" data-id="${escapeHtml(f.id)}"><b>${escapeHtml(f.name)}</b><small>${escapeHtml(f.id)} · 设施 · P${f.phase}</small></button>`).join("");
    zoneSearchResults.querySelectorAll<HTMLButtonElement>(".search-result").forEach(button => {
      button.onclick = () => {
        const kind = button.dataset.kind;
        const id = button.dataset.id;
        const obj = kind === "block" ? data.blocks.find(b => b.id === id) : data.facilities.find(f => f.id === id);
        if (!obj) return;
        if (state.compare) {
          state.compare = false;
          syncCompareUI();
        }
        if (obj.phase > state.phase || obj.retirePhase <= state.phase) setPhase(obj.phase);
        if (kind === "block") {
          state.visZones[obj.zoneType] = true;
          document.getElementById("chk_z_" + obj.zoneType).checked = true;
        } else {
          state.visFac[obj.layer] = true;
          document.getElementById("chk_f_" + obj.layer).checked = true;
        }
        state.selectedKind = kind;
        state.selectedId = id;
        const anchor = kind === "block" ? polyCentroid(obj.coords) : obj.coords[0];
        focusBox(anchor[0] - 170, anchor[1] - 120, anchor[0] + 170, anchor[1] + 120);
        syncSelectionUrl();
        render();
      };
    });
  }
  if (zoneSearch && zoneSearchResults) {
    zoneSearch.addEventListener("input", runZoneSearch);
    zoneSearch.addEventListener("keydown", e => {
      if (e.key === "Enter") {
        const first = zoneSearchResults.querySelector<HTMLButtonElement>(".search-result");
        if (first) { e.preventDefault(); first.click(); }
      } else if (e.key === "Escape") {
        e.stopPropagation();
        zoneSearch.value = "";
        zoneSearchResults.innerHTML = "";
        zoneSearch.blur();
      }
    });
    document.addEventListener("keydown", e => {
      const target = e.target as HTMLElement;
      if (e.key === "/" && !["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) {
        e.preventDefault();
        zoneSearch.focus();
      }
    });
  }
  function setTool(t) {
    state.tool = t;
    document.querySelectorAll("#tool-group button").forEach(x=>x.classList.toggle("active",x.dataset.tool===t));
    viewport.classList.toggle("tool-draw", t==="add_fac");
    render();
  }
  document.querySelectorAll("#tool-group button").forEach(b => b.onclick = () => setTool(b.dataset.tool));
  document.getElementById("btn-undo").onclick = () => { if(!state.undoStack.length) return; data=JSON.parse(state.undoStack.pop()); state.selectedId=null; syncSelectionUrl(); save(); render(); };

  document.getElementById("op-slider").oninput = e => { state.op=e.target.value/100; document.getElementById("op-val").textContent=e.target.value+"%"; render(); };

  viewport.onwheel = e => {
    e.preventDefault();
    camera.zoomAt(e.clientX, e.clientY, e.deltaY);
  };
  viewport.onmousedown = e => {
    if (e.button===0 && state.tool==="add_fac") {
      const r=svg.getBoundingClientRect(); const pt=[Math.round((e.clientX-r.left)/r.width*1600), Math.round((e.clientY-r.top)/r.height*1600)];
      pushUndo(); const id="FAC_NEW_"+Math.floor(Math.random()*900+100);
      data.facilities.push({id, name:"新增公共设施", shortName:"新设施", layer:"fac_edu", phase:state.phase, color:"#38bdf8", notes:"手动新增公共服务设施点位。", coords:[pt]});
      state.selectedKind="fac"; state.selectedId=id; syncSelectionUrl(); setTool("edit"); save(); render(); return;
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
    if (target instanceof Element && target.closest(".feat-shape, .hud-compass, .map-decor, button, a, input, select, textarea")) return;
    if (state.selectedKind || state.selectedId) clearSelection();
  });
  window.addEventListener("keydown", e => {
    if (e.key !== "Escape") return;
    const target = e.target as HTMLElement;
    if (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
    if (state.selectedKind || state.selectedId) {
      e.preventDefault();
      clearSelection();
    }
  });

  document.getElementById("btn-export-json").onclick = () => downloadJSON("zoning.json", data);
  document.getElementById("btn-export-js").onclick = () => downloadText("zoning.js", "window.CS2_ZONING = " + JSON.stringify(data,null,2) + ";\n");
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
      const check = validateZoningImport(parsed, workbench.zoning);
      if (!check.ok) {
        markImportFailed(saveStatus, check.errors);
        console.warn("[import] zoning rejected", check.errors);
        fileInput.value = "";
        return;
      }
      pushUndo();
      data = parsed as ZoningData;
      staleDraft = null;
      if (staleExportButton) staleExportButton.hidden = true;
      if (proposalButton) proposalButton.disabled = false;
      state.selectedId = null;
      syncSelectionUrl();
      const saved = save();
      if (saved) markImportApplied(saveStatus);
      render();
      fileInput.value = "";
    };
    rd.readAsText(file);
  };
  const zoningSheet = (): ViewSheetOptions => {
    const blocks = data.blocks.filter(b => state.visZones[b.zoneType] && (!b.retirePhase || state.phase < b.retirePhase) && b.phase <= state.phase);
    const facs = data.facilities.filter(f => state.visFac[f.layer] && activeAt(f, state.phase));
    const pObj = data.phases.find(p => p.id === state.phase);
    return {
      title: "宣彤市 · 区域设施",
      subtitle: `${pObj.code} ${pObj.label || pObj.name} · ${state.compare ? "P1/P2 分屏" : "当前视口"}`,
      svg,
      camera,
      baseImage: document.getElementById("img-master") as HTMLImageElement,
      legend: ZONE_GROUPS.filter(group => group.id !== "other").map(group => ({ label: group.label, color: group.color })),
      footerRight: `${blocks.length} 街区 · ${facs.length} 设施`,
      baseName: "xuantong-zoning-view",
      statusEl: document.getElementById("save-status")
    };
  };
  document.getElementById("btn-export-png").onclick = async () => {
    const { exportFullMapPng } = await import("../../shared/export");
    exportFullMapPng({
      svg,
      baseImage: document.getElementById("img-master") as HTMLImageElement,
      fileName: "xuantong-zoning-map.png",
      statusEl: document.getElementById("save-status")
    });
  };
  document.getElementById("btn-export-view").onclick = async () => {
    const { exportCurrentViewPng } = await import("../../shared/export");
    exportCurrentViewPng(zoningSheet());
  };
  document.getElementById("btn-export-pdf").onclick = async () => {
    const { exportCurrentViewPdf } = await import("../../shared/export");
    exportCurrentViewPdf(zoningSheet());
  };

  if (staleExportButton) {
    staleExportButton.onclick = () => {
      if (!staleDraft) return;
      downloadJSON(`zoning-stale-draft-${(draftResult.baseContentHash || "old").slice(0, 8)}.json`, staleDraft);
      markDraftExported(saveStatus, "旧草稿已导出");
    };
  }
  if (proposalButton) {
    proposalButton.onclick = () => {
      if (staleDraft) {
        alert("当前页面使用的是旧版本定稿，不能直接生成提案；请先导出旧草稿或刷新页面。");
        return;
      }
      const result = buildProposal("zoning", BASE, data, CONTENT_HASH, BUILD_ID);
      if (result.errors.length) {
        alert("提案生成失败：\n" + result.errors.join("\n"));
        return;
      }
      if (!result.proposal) {
        alert("当前草稿相对定稿没有变更。");
        return;
      }
      downloadProposal("zoning", result.proposal);
      markDraftExported(saveStatus, "变更提案已导出");
    };
  }

  document.getElementById("btn-reset").onclick = () => {
    if(!confirm("清除本地草稿并恢复定稿？")) return;
    if (clearDraft("zoning")) markDraftReset(saveStatus);
    data=clone(workbench.zoning);
    staleDraft = null;
    if (staleExportButton) staleExportButton.hidden = true;
    if (proposalButton) proposalButton.disabled = false;
    state.selectedId=null; syncSelectionUrl(); render();
  };

  window.addEventListener("workbench:layout", () => requestAnimationFrame(() => camera.resize()));
  window.onresize = () => camera.resize();
  focusView(activeView);
  if (initialSelection) {
    const [x,y] = state.selectedKind === "block" ? polyCentroid(initialSelection.coords) : initialSelection.coords[0];
    focusBox(x-90,y-90,x+90,y+90);
  }
  render();
  updateLabelModeReadout();
