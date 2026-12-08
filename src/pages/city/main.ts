// @ts-nocheck
/**
 * 城市建设 (City) workbench — the merged replacement for traffic.html and
 * zoning.html.
 *
 * One page, one camera, one SVG, three modes.  The two content datasets stay
 * separate (`traffic.json` / `zoning.json`) and each keeps its own draft,
 * proposal, import and checkboxes; this file only decides what is drawn on top
 * of what and which object a click selects.
 *
 * Layer order (bottom → top):
 *   strategy reference · land-use blocks · shorelines · roads · rail · metro ·
 *   tram/BRT/bus · water/air · sites · labels · selection overlay
 */
import "../../styles/tokens.css";
import "../../styles/shell.css";
import "./style.css";
import { loadWorkbenchState, clone } from "../../shared/data";
import { downloadJSON, downloadText, escapeHtml, svgEl } from "../../shared/dom";
import { strategyPolygonPath } from "../../shared/strategyGeometry";
import { Camera } from "../../shared/camera";
import { applyDraftOperations, loadDraft } from "../../shared/storage";
import { applyDraftLoadStatus, markDraftExported, markImportApplied, markImportFailed } from "../../shared/draftUi";
import { buildProposal, downloadProposal } from "../../shared/proposal";
import { validateTrafficImport, validateZoningImport } from "../../shared/importValidate";
import { initLayout } from "../../shared/layout";
import { initShell, setBuildBadge, setCampaign, showFatal, shortPhaseName } from "../../shared/shell";
import { appendPriorityLabels } from "../../shared/labels";
import { populatePhaseSelect, renderGuide, renderPhaseButtons } from "../../shared/ui";
import { showContractWarnings, validateWorkbenchContracts } from "../../shared/contract";
import { readSharedPhase, writeSharedPhase } from "../../shared/phase";
import { createCityIndex } from "../../shared/cityIndex";
import { createTrafficLayer } from "./traffic-layer";
import { createZoningLayer } from "./zoning-layer";
import { createSiteLayer, facilityColorOf, trafficColorOf } from "./sites";
import { createMetroStationLayer } from "./metro-stations";
import { MODE_ORDER, MODE_PRESETS, SCENE_FILTERS, defaultGroups, trafficGroupOf } from "./layers";
import { drawScene, emptySpec, ensureCanvasSize, hasBitmap, invalidateSceneCache, paintSceneForExport, sceneCacheStats, warmLayerBitmap } from "./scene-canvas";
import {
  AREA_TOL_PX,
  DRAG_THRESHOLD_PX,
  LINE_TOL_PX,
  POINT_TOL_PX,
  collectCandidates,
  midpointOfCoords,
  sameSelection,
} from "./pick";

initShell();
initLayout();

const workbench = await loadWorkbenchState(["strategy", "traffic", "zoning"]).catch((error) => {
  showFatal(`无法连接规划后端：${String(error?.message || error)}\n请先在项目根目录运行 start.bat`);
  throw error;
});
const CONTENT_HASH = workbench.manifest.contentHash;
const BUILD_ID = workbench.manifest.buildId;
const BASE_TRAFFIC = workbench.traffic;
const BASE_ZONING = workbench.zoning;
const draftTraffic = loadDraft("traffic", CONTENT_HASH);
const draftZoning = loadDraft("zoning", CONTENT_HASH);

const app = document.querySelector(".app");
const viewport = document.getElementById("viewport");
const stage = document.getElementById("stage");
const svg = document.getElementById("svg-main");
const tooltip = document.getElementById("tooltip");
const trafficStatusEl = document.getElementById("save-status");
const zoningStatusEl = document.getElementById("save-status-zoning");

// Canvas scene layer (docs/CITY_CANVAS_RENDER_GUIDE.md §3).  Stage 0: wired
// but only draws a shell frame; the SVG path still owns every pixel of content.
const sceneCanvas = document.getElementById("scene-canvas");
const sceneCtx = sceneCanvas && sceneCanvas.getContext ? sceneCanvas.getContext("2d") : null;

applyDraftLoadStatus(trafficStatusEl, draftTraffic);
applyDraftLoadStatus(zoningStatusEl, draftZoning);

function freshDraftValue(result, base) {
  if (result.status !== "fresh") return base;
  if (result.data) return result.data;
  if (result.operations?.length) return applyDraftOperations(base, result.operations);
  return base;
}
function staleDraftPayload(result) {
  if (result.status !== "stale") return null;
  if (result.data) return result.data;
  return {
    v: 2,
    page: result === draftTraffic ? "traffic" : "zoning",
    baseContentHash: result.baseContentHash,
    savedAt: result.savedAt,
    operations: result.operations || [],
  };
}
const staleTraffic = staleDraftPayload(draftTraffic);
const staleZoning = staleDraftPayload(draftZoning);
setBuildBadge(BUILD_ID);

const store = {
  traffic: freshDraftValue(draftTraffic, BASE_TRAFFIC),
  zoning: freshDraftValue(draftZoning, BASE_ZONING),
  strategy: workbench.strategy,
  baseTraffic: BASE_TRAFFIC,
  baseZoning: BASE_ZONING,
};

// ---- views ----------------------------------------------------------------

/**
 * One engineering-view list for the whole workbench.  It lives in
 * `content/*.json → meta.ui.views` (both datasets carry the identical list;
 * validate.py fails if they drift) and every entry declares its `kind`, so the
 * selector can group 全景 / 阶段 / 分区 instead of mixing the two conventions.
 */
const FALLBACK_VIEWS = [{ id: "all", label: "宣彤全域", bbox: [0, 0, 1600, 1600], kind: "overview" }];
const VIEWS = (() => {
  const list = BASE_TRAFFIC.meta.ui?.views;
  const source = Array.isArray(list) && list.length ? list : FALLBACK_VIEWS;
  return source.map((view) => ({
    ...view,
    kind: view.kind || (view.id === "all" ? "overview" : /^p\d$/.test(view.id) ? "phase" : "district"),
  }));
})();
const VIEW_GROUPS = [
  { kind: "overview", label: "全景" },
  { kind: "phase", label: "阶段 P1–P5" },
  { kind: "district", label: "分区 S1–S9" },
];
/** The phase that opens a district, so jumping to S6 also opens P4. */
const VIEW_PHASE = { s1: 1, s2: 2, s2n: 4, s2nw: 2, s2w: 2, s3: 2, s4: 3, s5: 3, s6: 4, s7: 4, s8: 5, s9: 5 };
function viewPhase(id) {
  if (/^p\d$/.test(id)) return Number(id.slice(1));
  return VIEW_PHASE[id] || null;
}
const DEFAULT_VIEW_ID = "all";

// ---- state ----------------------------------------------------------------

const params = new URLSearchParams(location.search);
const KIND_BY_PREFIX = [
  ["FAC_", "facility"],
  ["ZB_", "block"],
  ["SH_", "shore"],
];

function kindFromQuery(kind, id) {
  if (kind === "fac") return "facility";
  if (kind === "block" || kind === "feature" || kind === "shore" || kind === "facility") return kind;
  for (const [prefix, value] of KIND_BY_PREFIX) if (String(id || "").startsWith(prefix)) return value;
  return id ? "feature" : null;
}

const initialMode = (() => {
  const raw = params.get("mode");
  if (MODE_ORDER.includes(raw)) return raw;
  try {
    const stored = localStorage.getItem("cs2_ui_v2:cityMode");
    if (MODE_ORDER.includes(stored)) return stored;
  } catch {
    /* ignore */
  }
  // The merged page opens on 综合: it is the only view that shows the city as one object.
  return "integrated";
})();

/**
 * Scene renderer switch (docs/CITY_CANVAS_RENDER_GUIDE.md §9): the URL query
 * wins and is remembered, otherwise the stored preference, otherwise `canvas`
 * (flipped from `svg` after the Stage 3 acceptance gate passed: 1:1 bitmap
 * parity + both-renderer smoke green; `?renderer=svg` stays as hard rollback).
 */
const RENDERER_KEY = "cs2_ui_v2:cityRenderer";
const initialRenderer = (() => {
  const raw = params.get("renderer");
  if (raw === "svg" || raw === "canvas") {
    try {
      localStorage.setItem(RENDERER_KEY, raw);
    } catch {
      /* ignore */
    }
    return raw;
  }
  try {
    const stored = localStorage.getItem(RENDERER_KEY);
    if (stored === "canvas" || stored === "svg") return stored;
  } catch {
    /* ignore */
  }
  return "canvas";
})();

const state = {
  mode: initialMode,
  renderer: initialRenderer,
  phase: Math.max(1, Math.min(5, readSharedPhase(5))),
  tool: "select",
  selection: null,
  showLabels: true,
  showStrat: true,
  viewId: DEFAULT_VIEW_ID,
  /** Set while building one scene, so every layer reads the same phase. */
  scenePhase: null,
  compare: { on: false, left: 1, right: 5, split: 800 },
  groups: defaultGroups(initialMode),
  siteMode: MODE_PRESETS[initialMode].siteMode,
  filterId: "all",
};

const camera = new Camera(viewport, stage, {
  size: 1600,
  minZoom: 0.25,
  maxZoom: 4.8,
  onChange: () => {
    const readout = document.getElementById("zoom-readout");
    if (readout) readout.textContent = Math.round(camera.zoom * 100) + "%";
    const next = zoning.nextLabelMode(camera.zoom, zoning.labelMode());
    if (next !== zoning.labelMode()) {
      zoning.setLabelMode(next);
      scheduleLabelRender();
    }
  },
});
let labelTimer = null;
function scheduleLabelRender() {
  if (labelTimer !== null) window.clearTimeout(labelTimer);
  labelTimer = window.setTimeout(() => {
    labelTimer = null;
    render();
  }, 120);
}

let dataVersion = 0;
let indexCache = null;
let indexVersion = -1;
/** Last URL written by syncSelectionUrl(), so renders do not touch history. */
let lastSyncedUrl = "";

function bumpDataVersion() {
  dataVersion += 1;
  // canvas 位图缓存与数据版本绑定（§12.6）：任何编辑后旧位图立即失效。
  invalidateSceneCache();
}

function getIndex() {
  if (!indexCache || indexVersion !== dataVersion) {
    indexCache = createCityIndex(store.traffic, store.zoning, {
      facilityColor: facilityColorOf,
      trafficColor: trafficColorOf,
    });
    indexVersion = dataVersion;
  }
  return indexCache;
}

function siteSelection(site) {
  if (site.facility) {
    return { kind: "facility", id: site.facility.id, trafficIds: site.trafficPoints.map((p) => p.id) };
  }
  return { kind: "feature", id: site.id };
}

const ctx = {
  store,
  svg,
  tooltip,
  camera,
  contentHash: CONTENT_HASH,
  /** Canvas renderer?  Layers emit paint specs instead of shape markup. */
  canvasMode: () => state.renderer === "canvas" && !!sceneCanvas && !!sceneCtx,
  trafficStatusEl,
  zoningStatusEl,
  mode: () => state.mode,
  groups: () => state.groups,
  phase: () => (state.scenePhase == null ? state.phase : state.scenePhase),
  setPhase: (phase) => setPhase(phase),
  selection: () => state.selection,
  setSelection: (selection) => setSelection(selection),
  tool: () => state.tool,
  setTool: (tool) => setTool(tool),
  showLabels: () => state.showLabels,
  index: () => getIndex(),
  siteSelection,
  siteAt: (x, y, phase, tolerance) => sites.siteAt(x, y, phase, tolerance),
  requestRender: () => render(),
  requestSelectionRefresh: () => applySelection(),
  requestCanvasRepaint: () => requestCanvasRepaint(),
  focusBox: (x0, y0, x1, y1) => camera.focusBox(x0, y0, x1, y1),
  focusCoords: (coords) => {
    if (!coords || !coords.length) return;
    const xs = coords.map((p) => p[0]);
    const ys = coords.map((p) => p[1]);
    camera.focusBox(Math.min(...xs) - 80, Math.min(...ys) - 80, Math.max(...xs) + 80, Math.max(...ys) + 80);
  },
  focusView: (id) => focusView(id),
  syncSelectionUrl: () => syncSelectionUrl(),
  bumpDataVersion,
  openIcModal: (type) => traffic.openIcModal(type),
  cloneBaseTraffic: () => clone(BASE_TRAFFIC),
  cloneBaseZoning: () => clone(BASE_ZONING),
  toolsBlockSelection: () => state.tool === "add_fac",
};

const traffic = createTrafficLayer(ctx);
const zoning = createZoningLayer(ctx);
const sites = createSiteLayer(ctx);
const metroStations = createMetroStationLayer(ctx);

// ---- selection & URLs -----------------------------------------------------

function setSelection(selection) {
  state.selection = selection;
  if (!selection) {
    traffic.setCorridor(null);
  } else if (selection.kind === "shore" && !state.groups.shore) {
    // 岸线默认按需显示：从搜索 / 旧链接选中一段岸线时，自动把这一层带出来。
    state.groups.shore = true;
    traffic.setShoreHighlight(true);
    syncModeChrome();
  }
  syncSelectionUrl();
}

function syncSelectionUrl() {
  try {
    const url = new URL(location.href);
    url.searchParams.set("mode", state.mode);
    if (state.selection) {
      url.searchParams.set("sel", state.selection.id);
      url.searchParams.set(
        "kind",
        state.selection.kind === "facility" ? "fac" : state.selection.kind === "block" ? "block" : state.selection.kind === "shore" ? "shore" : "feature"
      );
    } else {
      url.searchParams.delete("sel");
      url.searchParams.delete("kind");
    }
    const next = url.toString();
    // `render()` calls this on every pass; a no-op replaceState still costs a
    // full history/session-store update, so only write when something moved.
    if (next === lastSyncedUrl) return;
    lastSyncedUrl = next;
    history.replaceState(null, "", next);
  } catch {
    /* ignore */
  }
}

function clearSelection() {
  if (!state.selection) return;
  const hadCorridor = traffic.corridorOn();
  traffic.clearSelectionState();
  setSelection(null);
  tooltip.style.display = "none";
  if (hadCorridor) render();
  else applySelection();
}

function applySelection() {
  if (state.compare.on) {
    // Split screen is a read-only comparison; the scene groups ignore pointer events.
    svg.querySelector(".selection-extra")?.remove();
    updateInspector();
    return;
  }
  svg.querySelector(".selection-extra")?.remove();
  svg.querySelector(".selection-underlay")?.replaceChildren();
  const extra = svgEl("g", { class: "selection-extra", "pointer-events": "none" });
  traffic.decorateSelection(extra);
  zoning.decorateSelection(extra);
  sites.decorateSelection(extra);
  if (extra.childNodes.length) svg.appendChild(extra);
  sites.applySelection();
  zoning.syncZoningDim();
  updateInspector();
}

function updateInspector() {
  const selection = state.selection;
  const empty = document.getElementById("insp-empty");
  if (empty) empty.style.display = selection ? "none" : "block";
  traffic.renderInspector();
  zoning.renderInspector();
  renderPickAlternatives();
  const card = document.getElementById("site-card");
  const wrap = document.getElementById("site-card-wrap");
  const site = selection && selection.kind === "facility" ? sites.siteOfSelection(selection) : null;
  if (wrap) wrap.hidden = !site;
  if (!card) return;
  if (!site) {
    card.replaceChildren();
    return;
  }
  const built = sites.buildFacilityCard(site);
  card.innerHTML = built.html;
  card.querySelectorAll("[data-role-id]").forEach((button) => {
    button.onclick = () => {
      const feature = store.traffic.features.find((f) => f.id === button.dataset.roleId);
      if (!feature) return;
      setSelection({ kind: "feature", id: feature.id });
      syncSelectionUrl();
      traffic.focusSearchFeature(feature);
      render();
    };
  });
  card.querySelectorAll("[data-route-id]").forEach((button) => {
    button.onclick = () => {
      const route = store.traffic.features.find((f) => f.id === button.dataset.routeId);
      if (!route) return;
      setSelection({ kind: "feature", id: route.id });
      syncSelectionUrl();
      traffic.focusSearchFeature(route);
      render();
    };
  });
  const accessButton = card.querySelector("#btn-site-access");
  if (built.access && accessButton) {
    accessButton.onclick = () => {
      setSelection({ kind: "feature", id: built.access.id });
      syncSelectionUrl();
      traffic.focusSearchFeature(built.access);
      render();
    };
  }
}

// ---- 同址要素（检查器里的第二出口） ---------------------------------------

/** 选中对象这一帧是否真的画出来了；没画就提示"已隐藏"并给一键恢复。 */
function selectionDrawn(selection) {
  if (!selection) return false;
  // 网络侧的点会并入设施站，由 sites.ts 画那一枚标记——所以两边都要问。
  if (selection.kind === "feature") return traffic.isDrawn("feature", selection.id) || sites.isSiteDrawn(selection.id);
  if (selection.kind === "shore") return traffic.isDrawn("shore", selection.id);
  if (selection.kind === "block") return zoning.isBlockDrawn(selection.id);
  if (selection.kind === "facility")
    return sites.isSiteDrawn(selection.id) || (selection.trafficIds || []).some((id) => sites.isSiteDrawn(id));
  return false;
}

function selectionAnchor(selection) {
  if (selection.kind === "feature") {
    const merged = getIndex().trafficToSite.get(selection.id);
    if (merged) return merged.coords;
    const feature = store.traffic.features.find((f) => f.id === selection.id);
    return feature ? midpointOfCoords(feature.coords) : null;
  }
  if (selection.kind === "shore") {
    const shore = (store.traffic.shorelines || []).find((s) => s.id === selection.id);
    return shore ? midpointOfCoords(shore.coords) : null;
  }
  if (selection.kind === "block") {
    const block = store.zoning.blocks.find((b) => b.id === selection.id);
    return block ? zoning.centroidOf(block) : null;
  }
  if (selection.kind === "facility") {
    const site = getIndex().byId.get(selection.id) || sites.findSiteByTraffic(selection.id);
    return site ? site.coords : null;
  }
  return null;
}

/** 把被收起的图层重新打开，并保持当前选中（"重新打开并选中"）。 */
function revealSelection() {
  const selection = state.selection;
  if (!selection) return;
  if (selection.kind === "shore") {
    state.groups.shore = true;
    traffic.setShoreHighlight(true);
  } else if (selection.kind === "feature") {
    const feature = store.traffic.features.find((f) => f.id === selection.id);
    if (!feature) return;
    const group = trafficGroupOf(feature.subType);
    if (group && state.groups[group] === false) state.groups[group] = true;
    traffic.setSubtypeVisible(feature.subType, true);
    if (feature.phase > state.phase) {
      syncModeChrome();
      setPhase(feature.phase);
      return;
    }
  } else if (selection.kind === "block") {
    const block = store.zoning.blocks.find((b) => b.id === selection.id);
    if (!block) return;
    zoning.setZoneTypeVisible(block.zoneType, true);
    if (!state.groups.zones) state.groups.zones = true;
  } else if (selection.kind === "facility") {
    state.siteMode = "all";
    const site = getIndex().byId.get(selection.id) || sites.findSiteByTraffic(selection.id);
    const layer = site?.facility?.layer;
    if (layer) zoning.setFacilityLayerVisible(layer, true);
  }
  syncModeChrome();
  render();
}

let pickAltHits = [];

function renderPickAlternatives() {
  const card = document.getElementById("pick-alts");
  const list = document.getElementById("pick-alts-list");
  const hint = document.getElementById("pick-alts-hint");
  if (!card || !list) return;
  const selection = state.selection;
  if (!selection || state.compare.on) {
    card.hidden = true;
    list.replaceChildren();
    pickAltHits = [];
    return;
  }
  const drawn = selectionDrawn(selection);
  // 优先用"最后一次点击的位置"：同址是相对点击点说的，不是相对要素的几何中点。
  const anchor = lastPickPoint && lastPickKey === selectionKey(selection) ? lastPickPoint : selectionAnchor(selection);
  pickAltHits = anchor
    ? collectCandidates(pickTargets(), anchor[0], anchor[1], {
        zoom: camera.zoom,
        lineTolPx: 12,
        pointTolPx: 12,
        areaTolPx: 0,
        limit: PICK_ALT_LIMIT,
      }).filter((hit) => hit.shape !== "area" && !sameSelection(hit.selection, selection))
    : [];
  if (!pickAltHits.length && drawn) {
    card.hidden = true;
    list.replaceChildren();
    return;
  }
  card.hidden = false;
  if (hint) hint.textContent = pickAltHits.length ? "叠在同一位置 " + pickAltHits.length + " 项" : "";
  const warn = drawn
    ? ""
    : '<div class="pick-alts-warn">当前选中已隐藏（所在图层已收起）。<button type="button" class="link-button" data-pick-reveal="1">重新打开并选中</button></div>';
  list.innerHTML =
    warn +
    pickAltHits
      .map(
        (hit, index) =>
          '<button type="button" class="pick-alt" data-pick-index="' +
          index +
          '"><i style="background:' +
          escapeHtml(hit.color || "#94a3b8") +
          '"></i><span>' +
          escapeHtml(hit.name) +
          "</span><small>" +
          escapeHtml(hit.typeLabel || "") +
          " · P" +
          hit.phase +
          "</small></button>"
      )
      .join("");
  const reveal = list.querySelector("[data-pick-reveal]");
  if (reveal) reveal.onclick = () => revealSelection();
  list.querySelectorAll("[data-pick-index]").forEach((button) => {
    button.onclick = () => {
      const hit = pickAltHits[Number(button.dataset.pickIndex)];
      if (hit) selectPick(hit, anchor);
    };
  });
}

// ---- strategy overlay -----------------------------------------------------

/**
 * Strategy reference underlay.  SVG mode appends nodes below the blocks;
 * canvas mode emits the same geometry as a paint spec so the block layer can
 * move to #scene-canvas without changing the layer order (guide §3/§11).
 */
function drawStrategyOverlay(frag, labels, sink) {
  const occupied = [];
  if (!state.showStrat || !store.strategy) return occupied;
  const playable = store.traffic.meta?.canvas?.playableRect;
  const zones = store.strategy.features.filter((x) => x.layer === "circles" || x.layer === "eco");
  const gateways = store.strategy.features.filter((x) => x.layer === "gateways");
  const group = sink ? null : svgEl("g", { "pointer-events": "none", class: "strategy-overlay" });
  const strategy = sink ? { playableRect: playable || null, polygons: [], dots: [] } : null;

  if (playable && group) {
    const [px0, py0, px1, py1] = playable;
    group.appendChild(
      svgEl("rect", {
        x: px0,
        y: py0,
        width: px1 - px0,
        height: py1 - py0,
        fill: "none",
        stroke: "rgba(250,204,21,0.38)",
        "stroke-width": 2,
        "stroke-dasharray": "12 10",
      })
    );
  }
  for (const zone of zones) {
    const eco = zone.layer === "eco";
    if (group) {
      group.appendChild(
        svgEl("path", {
          d: strategyPolygonPath(zone),
          "fill-rule": "evenodd",
          fill: eco ? "#059669" : zone.color,
          "fill-opacity": eco ? 0.1 : 0.06,
          stroke: eco ? "rgba(16,185,129,0.35)" : "rgba(148,163,184,0.35)",
          "stroke-width": 1.5,
          "stroke-dasharray": "6 6",
        })
      );
    } else {
      strategy.polygons.push({
        path: strategyPolygonPath(zone),
        fill: eco ? "#059669" : zone.color,
        fillAlpha: eco ? 0.1 : 0.06,
        stroke: eco ? "rgba(16,185,129,0.35)" : "rgba(148,163,184,0.35)",
        strokeWidth: 1.5,
        dash: "6 6",
        evenOdd: true,
      });
    }
  }
  const gatewayAnchors = [];
  for (const gateway of gateways) {
    const [gx, gy] = gateway.coords[0];
    if (group) group.appendChild(svgEl("circle", { cx: gx, cy: gy, r: 9, fill: "rgba(15,23,42,0.9)", stroke: gateway.color, "stroke-width": 3 }));
    else strategy.dots.push({ x: gx, y: gy, r: 9, fill: "rgba(15,23,42,0.9)", stroke: gateway.color, strokeWidth: 3 });
    occupied.push({ x0: gx - 10, y0: gy - 10, x1: gx + 10, y1: gy + 10 });
    // Two gateways can sit within a few px; stack the second label below its dot
    // instead of letting the collision solver drop it.
    const crowded = gatewayAnchors.some(([px, py]) => Math.hypot(px - gx, py - gy) < 40);
    gatewayAnchors.push([gx, gy]);
    labels.push({ x: gx, y: crowded ? gy + 26 : gy - 18, text: gateway.id, cls: "gw-label", priority: 96 });
  }
  if (group) frag.appendChild(group);
  else sink.strategy = strategy;
  return occupied;
}

// ---- render ---------------------------------------------------------------

function labelMetrics() {
  const compact = window.matchMedia("(max-width: 1180px)").matches;
  const mid = window.matchMedia("(max-width: 1360px)").matches;
  return { charWidth: compact ? 12 : mid ? 10 : 8.5, height: compact ? 20 : mid ? 16 : 15 };
}

function placeLabels(container, labels, occupied) {
  if (!state.showLabels || !labels.length) return;
  appendPriorityLabels(container, labels, {
    ...labelMetrics(),
    bounds: camera.visibleBounds(14),
    occupied,
  });
}

/**
 * Build one full scene for `scenePhase` into `container`.
 * `collect` accumulates label candidates and rectangles taken by badges.
 * `sink` (canvas mode) is the SceneSpec that #scene-canvas paints instead of
 * receiving shape nodes — the layers make the same decisions in both paths.
 */
function buildScene(container, phase, collect, sink) {
  const mode = state.mode;
  const preset = MODE_PRESETS[mode];
  const groups = state.groups;
  state.scenePhase = phase;
  const zoningOpacity = mode === "integrated" ? zoning.state.op * 0.5 : zoning.state.op;

  const strategyOccupied = drawStrategyOverlay(container, collect.labels, sink && !params.has("nostrat") ? sink : null);
  const zStats = zoning.drawBlocks(container, {
    phase,
    mode,
    preset,
    labels: collect.labels,
    showLabels: state.showLabels,
    showZones: groups.zones,
    opacity: zoningOpacity,
    sink: sink || null,
  });
  const tStats = traffic.draw(container, {
    phase,
    mode,
    preset,
    groups,
    contextOnly: preset.contextRoads,
    labels: collect.labels,
    showLabels: state.showLabels,
    showShore: groups.shore,
    sink: sink || null,
  });
  zoning.drawOverlays(container);
  // 地铁站常显：有设施的地铁站在 sites.ts 里画成线路色圆环，没有设施的在这里补。
  metroStations.draw(container, {
    phase,
    mode,
    preset,
    labels: collect.labels,
    showLabels: state.showLabels,
    labelMode: zoning.labelMode(),
  });
  const sStats = sites.draw(container, {
    phase,
    mode,
    preset,
    labels: collect.labels,
    showLabels: state.showLabels,
    labelMode: zoning.labelMode(),
    visFac: zoning.state.visFac,
    visTrafficSub: traffic.state.visSub,
    showSites: groups.sites,
    siteMode: state.siteMode,
  });
  collect.occupied.push(...strategyOccupied, ...(tStats.occupied || []));
  return { zStats, tStats, sStats };
}

function phaseByNumber(value) {
  return store.traffic.phases.find((p) => p.id === value) || store.traffic.phases[0];
}

function compareCaption(container, x, anchor, phase) {
  const text = svgEl("text", { x, y: camera.visibleBounds(14).y0 + 30, class: "compare-label", "text-anchor": anchor });
  text.textContent = `${phase.code} ${shortPhaseName(phase.name, 10)}`;
  container.appendChild(text);
}

function renderCompare(frag, canvasMode) {
  const { left, right, split } = state.compare;
  // The two halves are read-only: clear any single-view selection styling.
  svg.classList.remove("has-selection", "has-shore-selection", "has-corridor", "highlight-reserve", "highlight-shore");
  svg.classList.toggle("skeleton", traffic.state.readMode === "skeleton");
  const defs = svgEl("defs");
  const clipL = svgEl("clipPath", { id: "city-cmp-left" });
  clipL.appendChild(svgEl("rect", { x: 0, y: 0, width: split, height: 1600 }));
  const clipR = svgEl("clipPath", { id: "city-cmp-right" });
  clipR.appendChild(svgEl("rect", { x: split, y: 0, width: 1600 - split, height: 1600 }));
  defs.appendChild(clipL);
  defs.appendChild(clipR);
  frag.appendChild(defs);

  const leftGroup = svgEl("g", { class: "compare-scene", "clip-path": "url(#city-cmp-left)", "pointer-events": "none" });
  const leftCollect = { labels: [], occupied: [] };
  const leftSpec = canvasMode ? emptySpec() : null;
  const leftStats = buildScene(leftGroup, left, leftCollect, leftSpec);
  placeLabels(leftGroup, leftCollect.labels, leftCollect.occupied);
  frag.appendChild(leftGroup);

  const rightGroup = svgEl("g", { class: "compare-scene", "clip-path": "url(#city-cmp-right)", "pointer-events": "none" });
  const rightCollect = { labels: [], occupied: [] };
  const rightSpec = canvasMode ? emptySpec() : null;
  const rightStats = buildScene(rightGroup, right, rightCollect, rightSpec);
  placeLabels(rightGroup, rightCollect.labels, rightCollect.occupied);
  frag.appendChild(rightGroup);

  if (canvasMode) lastScene = { compare: true, left: leftSpec, right: rightSpec, split };

  const divider = svgEl("g", { class: "compare-divider", "pointer-events": "none" });
  divider.appendChild(
    svgEl("line", { x1: split, y1: 0, x2: split, y2: 1600, stroke: "#f97316", "stroke-width": 2.4, "stroke-dasharray": "10 6", opacity: 0.95 })
  );
  compareCaption(divider, split - 12, "end", phaseByNumber(left));
  compareCaption(divider, split + 12, "start", phaseByNumber(right));
  frag.appendChild(divider);

  return { left: leftStats, right: rightStats };
}

/**
 * Dragging the split only moves the divider and the two clip rects.  Rebuilding
 * both scenes on every input event (2 × ~20ms) is what made the drag stutter.
 */
function applyCompareSplit() {
  const split = state.compare.split;
  if (ctx.canvasMode() && lastScene && lastScene.compare) {
    // Canvas 版分屏拖动只改裁剪参数并重画（guide §4.3），不碰 SVG 场景。
    lastScene.split = split;
    paintCanvasScene();
  }
  const leftClip = svg.querySelector("#city-cmp-left rect");
  const rightClip = svg.querySelector("#city-cmp-right rect");
  if (!leftClip || !rightClip) {
    render();
    return;
  }
  leftClip.setAttribute("width", String(split));
  rightClip.setAttribute("x", String(split));
  rightClip.setAttribute("width", String(1600 - split));
  const divider = svg.querySelector(".compare-divider");
  if (!divider) return;
  const line = divider.querySelector("line");
  if (line) {
    line.setAttribute("x1", String(split));
    line.setAttribute("x2", String(split));
  }
  const captions = divider.querySelectorAll("text");
  if (captions[0]) captions[0].setAttribute("x", String(split - 12));
  if (captions[1]) captions[1].setAttribute("x", String(split + 12));
}

/** Last collected scene, kept so selection / dim / opacity changes can
 *  repaint the canvas without rebuilding the SVG overlay (guide §4.3). */
let lastScene = null;

/** Paint-time state (selection dim, spotlight, opacities).  Mirrors the
 *  root-class CSS cascade of style.css L373–381 for the SVG path. */
function canvasView() {
  const sel = state.selection;
  return {
    selectedKind: sel ? sel.kind : null,
    selectedId: sel ? sel.id : null,
    selectedShoreId: sel && sel.kind === "shore" ? sel.id : null,
    corridorCode: traffic.state.corridorCode,
    readMode: traffic.state.readMode,
    highlightReserve: traffic.state.highlightReserve,
    highlightShore: traffic.state.highlightShore,
    zoneSpotlight: zoning.spotlightZone(),
    blockDim: zoning.zoningDimmed(),
    canvasOpacity: { zones: zoning.state.op, traffic: traffic.state.op },
  };
}

/** 结构缓存键：凡影响位图内容（不是 blit 参数）的状态都进键。 */
function sceneCacheKey(phase) {
  const g = state.groups;
  const vz = Object.keys(zoning.state.visZones)
    .filter((k) => zoning.state.visZones[k])
    .join(",");
  return [dataVersion, state.mode, phase, g.zones ? 1 : 0, vz].join("|");
}

/** 线网位图键：影响 lines/dots trace 的结构状态（选中态走临时层，不进键）。 */
function trafficCacheKey(phase) {
  const g = state.groups;
  const vs = Object.keys(traffic.state.visSub)
    .filter((k) => traffic.state.visSub[k])
    .join(",");
  return [
    sceneCacheKey(phase),
    "t",
    g.road ? 1 : 0, g.rail ? 1 : 0, g.transit ? 1 : 0, g.airwater ? 1 : 0, g.shore ? 1 : 0,
    vs,
    traffic.state.readMode,
    traffic.state.phaseOnly ? 1 : 0,
    traffic.state.highlightReserve ? 1 : 0,
    traffic.state.highlightShore ? 1 : 0,
  ].join("|");
}

/** 策略层键：与阶段无关。 */
function strategyCacheKey() {
  return "strat|" + dataVersion + "|" + state.mode + "|" + (state.showStrat ? 1 : 0);
}

function paintCanvasScene() {
  if (!ctx.canvasMode() || !sceneCtx || !sceneCanvas || !lastScene) return;
  sceneCtx.setTransform(1, 0, 0, 1, 0, 0);
  sceneCtx.clearRect(0, 0, sceneCanvas.width, sceneCanvas.height);
  ensureCanvasSize(sceneCanvas, sceneCtx, 1600);
  const pr = sceneCanvas.width / 1600;
  const view = canvasView();
  const skey = strategyCacheKey();
  if (lastScene.compare) {
    const split = lastScene.split;
    // 分屏只读：SVG 路径会剥掉 has-selection/corridor 类，位图侧同步剥掉选中 dim。
    // 且 compare 的 render 提前 return，不会走 applySelection→syncZoningDim 的
    // opacity 改写 —— 分屏块层的真实 alpha 是 drawBlocks 时的 op×0.5。
    const view2 = {
      ...view,
      selectedKind: null,
      selectedId: null,
      selectedShoreId: null,
      corridorCode: null,
      canvasOpacity: { ...view.canvasOpacity, zones: zoning.state.op * 0.5 },
    };
    drawScene(sceneCtx, lastScene.left, view2, { clip: [0, 0, split, 1600], pixelRatio: pr, cacheKey: sceneCacheKey(state.compare.left), trafficCacheKey: trafficCacheKey(state.compare.left), strategyCacheKey: skey });
    drawScene(sceneCtx, lastScene.right, view2, { clip: [split, 0, 1600 - split, 1600], pixelRatio: pr, cacheKey: sceneCacheKey(state.compare.right), trafficCacheKey: trafficCacheKey(state.compare.right), strategyCacheKey: skey });
  } else {
    drawScene(sceneCtx, lastScene.spec, view, { pixelRatio: pr, cacheKey: sceneCacheKey(state.phase), trafficCacheKey: trafficCacheKey(state.phase), strategyCacheKey: skey });
  }
}

let repaintQueued = false;
function requestCanvasRepaint() {
  // Selection / dim / opacity changes coalesce into one canvas repaint.
  if (repaintQueued || !ctx.canvasMode()) return;
  repaintQueued = true;
  window.requestAnimationFrame(() => {
    repaintQueued = false;
    paintCanvasScene();
  });
}

function applyRenderer() {
  const canvasMode = ctx.canvasMode();
  stage.classList.toggle("renderer-canvas", canvasMode);
  if (!sceneCtx || !sceneCanvas) return;
  if (!canvasMode) {
    // SVG 模式：canvas 必须一个像素都不留（visual:diff 的 0 差异前提）。
    sceneCtx.save();
    sceneCtx.setTransform(1, 0, 0, 1, 0, 0);
    sceneCtx.clearRect(0, 0, sceneCanvas.width, sceneCanvas.height);
    sceneCtx.restore();
    lastScene = null;
  }
}

function render() {
  if (labelTimer !== null) {
    window.clearTimeout(labelTimer);
    labelTimer = null;
  }
  applyRenderer();
  const canvasMode = ctx.canvasMode();
  const frag = document.createDocumentFragment();
  let result;
  if (state.compare.on) {
    result = renderCompare(frag, canvasMode);
    state.scenePhase = null;
    if (canvasMode) paintCanvasScene();
    svg.replaceChildren(frag);
    const leftPhase = phaseByNumber(state.compare.left);
    const rightPhase = phaseByNumber(state.compare.right);
    const hud = document.getElementById("phase-hud");
    if (hud) hud.textContent = `对比：${leftPhase.code} ↔ ${rightPhase.code}`;
    setCampaign(`${leftPhase.code}↔${rightPhase.code}`, "分屏对比 · 只读");
    traffic.renderChrome(result.right.tStats);
    updateCounts(result);
    updateInspector();
    syncModeChrome();
    const legend = document.getElementById("hud-shore-legend");
    if (legend) legend.style.display = "none";
    return;
  }

  const collect = { labels: [], occupied: [] };
  const spec = canvasMode ? emptySpec() : null;
  const stats = buildScene(frag, state.phase, collect, spec);
  if (canvasMode) {
    lastScene = { compare: false, spec };
    paintCanvasScene();
  } else {
    lastScene = null;
  }
  frag.appendChild(svgEl("g", { class: "selection-underlay", "pointer-events": "none" }));
  frag.appendChild(svgEl("g", { class: "selection-facility", "pointer-events": "none" }));
  placeLabels(frag, collect.labels, collect.occupied);
  traffic.drawEditing(frag);
  zoning.drawEditing(frag);
  state.scenePhase = null;
  svg.replaceChildren(frag);

  const pObj = phaseByNumber(state.phase);
  const pShort = shortPhaseName(pObj.name, 14);
  const hud = document.getElementById("phase-hud");
  if (hud) hud.textContent = `查看：${pObj.code} ${pShort}`;
  setCampaign(pObj.code, pShort);
  const shoreLegend = document.getElementById("hud-shore-legend");
  if (shoreLegend) {
    // 图例只跟岸线图层走；选中岸线本身会自动打开图层（见 setSelection）。
    const on = !!state.groups.shore || traffic.state.highlightShore;
    shoreLegend.style.display = on ? "block" : "none";
  }

  traffic.renderChrome(stats.tStats);
  updateCounts({ single: stats, pObj, pShort });
  applySelection();
  zoning.applySpotlight();
  syncModeChrome();
  scheduleWarming();
}

/** 空闲预热相邻阶段的块位图（§4.2：一次一张，别在切阶段时批量生成）。 */
let warmToken = 0;
function scheduleWarming() {
  if (!ctx.canvasMode() || !sceneCanvas) return;
  const token = ++warmToken;
  const idle = window.requestIdleCallback || ((fn) => window.setTimeout(fn, 120));
  idle(() => {
    if (token !== warmToken || !ctx.canvasMode()) return;
    // 只预热前进方向一档（LRU 容量 = 当前对 + 相邻对，铺太宽会自相挤出）。
    const order = [state.phase < 5 ? state.phase + 1 : state.phase - 1];
    const view = { selectedKind: null, selectedId: null, readMode: traffic.state.readMode, highlightReserve: traffic.state.highlightReserve, highlightShore: traffic.state.highlightShore };
    let warmed = false;
    for (const ph of order) {
      const key = sceneCacheKey(ph);
      const tkey = trafficCacheKey(ph);
      const needBlocks = !hasBitmap(key);
      const needTraffic = !hasBitmap(tkey);
      if (!needBlocks && !needTraffic) continue;
      const spec = emptySpec();
      if (needTraffic) {
        const wp = traffic.warmPaints(ph);
        spec.lines = wp.lines;
        spec.dots = wp.dots;
        spec.layerAlpha.traffic = wp.layerTraffic;
      }
      if (needBlocks) spec.blocks = zoning.blockPaints(ph);
      const hasContent = spec.blocks.length || spec.lines.length || spec.dots.length;
      if (!hasContent) continue;
      if (needTraffic) warmLayerBitmap("traffic", tkey, spec, view, { pixelRatio: sceneCanvas.width / 1600 });
      if (needBlocks) warmLayerBitmap("blocks", key, spec, view, { pixelRatio: sceneCanvas.width / 1600 });
      warmed = true;
      break;
    }
    // 链式预热：每建一张让出一个任务再画下一张。
    if (warmed) scheduleWarming();
  }, { timeout: 600 });
}

function updateCounts(result) {
  const countEl = document.getElementById("count-readout");
  const mode = state.mode;

  if (state.compare.on) {
    const { left, right } = result;
    const leftPhase = phaseByNumber(state.compare.left);
    const rightPhase = phaseByNumber(state.compare.right);
    if (countEl) {
      countEl.textContent =
        `左 ${leftPhase.code}：交通 ${left.tStats.feats.length} 条 · 用地 ${left.zStats.blocks} 块` +
        `　|　右 ${rightPhase.code}：交通 ${right.tStats.feats.length} 条 · 用地 ${right.zStats.blocks} 块`;
    }
    return;
  }

  const { single } = result;
  if (countEl) {
    const trafficShown = mode === "zoning" ? single.tStats.feats.length : single.tStats.feats.length + single.sStats.trafficPoints;
    // 岸线按需叠加：没打开就不在计数里出现，避免"写着 N 段但图上看不到"。
    const shorePart = single.tStats.shoreCount ? ` · 岸线 ${single.tStats.shoreCount} 段` : "";
    const trafficPart =
      mode === "zoning"
        ? `交通背景 ${trafficShown} 条`
        : mode === "integrated"
          ? `交通 ${trafficShown} 条（骨架）${shorePart}`
          : `交通 ${trafficShown} / ${store.traffic.features.length} 条${shorePart}`;
    countEl.textContent = `${trafficPart} · 用地 ${single.zStats.blocks} 块 · 设施 ${single.sStats.facilityCount} / ${store.zoning.facilities.length} 处`;
  }
  const phaseOnly = document.getElementById("btn-phase-only");
  if (phaseOnly) {
    phaseOnly.textContent = traffic.state.phaseOnly ? "模式：仅新增" : "模式：累积";
    phaseOnly.classList.toggle("active", traffic.state.phaseOnly);
  }
}

function focusView(id) {
  const view = VIEWS.find((v) => v.id === id) || VIEWS[0];
  state.viewId = view.id;
  camera.focusBox(...view.bbox);
  syncViewChrome();
}

function syncViewChrome() {
  const select = document.getElementById("view-select");
  if (select && select.value !== state.viewId) select.value = state.viewId;
}

// ---- phase ----------------------------------------------------------------

function setPhase(phase) {
  state.phase = phase;
  if (state.compare.on) {
    state.compare.on = false;
  }
  writeSharedPhase(phase);
  renderPhaseButtons(document.getElementById("phase-group"), store.traffic.phases, state.phase, setPhase);
  const selected = state.selection;
  if (selected) {
    if (selected.kind === "block") {
      const block = store.zoning.blocks.find((b) => b.id === selected.id);
      if (!block || block.phase > phase || (block.retirePhase && block.retirePhase <= phase)) state.selection = null;
    } else if (selected.kind === "facility") {
      const site = getIndex().byId.get(selected.id);
      if (site && (site.phase > phase || phase >= site.retirePhase)) state.selection = null;
    } else if (selected.kind === "feature") {
      const feature = store.traffic.features.find((f) => f.id === selected.id);
      if (feature && feature.phase > phase) state.selection = null;
    } else if (selected.kind === "shore") {
      const shore = store.traffic.shorelines?.find((s) => s.id === selected.id);
      if (!shore || phase < shore.phase || phase >= (shore.retirePhase ?? Infinity)) state.selection = null;
    }
  }
  syncSelectionUrl();
  render();
  replayPhaseFade();
}

/**
 * Re-run the `phaseFade` cross-fade without a forced layout.
 * The old code called `svg.getBoundingClientRect()` after rebuilding ~1.8k SVG
 * nodes, which cost ~5ms per phase switch only to restart a 280ms fade.
 */
function replayPhaseFade() {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  svg.classList.remove("phase-in");
  if (sceneCanvas) sceneCanvas.classList.remove("phase-in");
  window.requestAnimationFrame(() => {
    svg.classList.add("phase-in");
    if (sceneCanvas && ctx.canvasMode()) sceneCanvas.classList.add("phase-in");
  });
}

// ---- modes & tools --------------------------------------------------------

function setMode(mode, silent) {
  if (!MODE_ORDER.includes(mode)) return;
  closePickMenu();
  state.mode = mode;
  if (app) app.dataset.mode = mode;
  const stratCheck = document.getElementById("chk-strat");
  if (stratCheck) stratCheck.checked = state.showStrat;
  // The mode only seeds the layer defaults; the checkboxes stay the contract.
  state.groups = defaultGroups(mode);
  state.siteMode = MODE_PRESETS[mode].siteMode;
  // 岸线是按需图层：模式预设一律关闭，只有当前选中的就是岸线时才带出来。
  const keepShore = state.selection?.kind === "shore";
  state.groups.shore = state.groups.shore || keepShore;
  traffic.setShoreHighlight(keepShore);
  if (mode !== "integrated") state.filterId = "all";
  try {
    localStorage.setItem("cs2_ui_v2:cityMode", mode);
  } catch {
    /* ignore */
  }
  document.querySelectorAll("#mode-group button").forEach((button) => {
    const active = button.dataset.mode === mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  if (mode === "zoning" && state.tool !== "add_fac" && state.tool !== "edit") state.tool = "select";
  if (mode === "traffic" && state.tool !== "draw_line" && state.tool !== "draw_point" && state.tool !== "edit") state.tool = "select";
  if (mode === "integrated" && state.tool !== "edit") state.tool = "select";
  // Open the drawer that belongs to the mode; the other one stays collapsed.
  const trafficEditor = document.getElementById("traffic-editor");
  const zoningEditor = document.getElementById("zoning-editor");
  if (trafficEditor) trafficEditor.open = mode === "traffic";
  if (zoningEditor) zoningEditor.open = mode === "zoning";
  placeSearchCard(mode);
  syncModeChrome();
  syncSelectionUrl();
  if (!silent) render();
}

/**
 * The quick-jump box is a single node: in 综合 it sits under the filter card,
 * in 交通 / 用地 it becomes the first block of that mode's editor drawer.
 */
function placeSearchCard(mode) {
  const card = document.getElementById("card-search");
  if (!card) return;
  if (mode === "integrated") {
    card.classList.remove("in-drawer");
    const filters = document.getElementById("card-filters");
    if (filters && filters.nextElementSibling !== card) filters.after(card);
    return;
  }
  const editor = document.getElementById(mode === "zoning" ? "zoning-editor" : "traffic-editor");
  if (!editor) return;
  card.classList.add("in-drawer");
  const summary = editor.querySelector(":scope > summary");
  if (summary) summary.after(card);
  else editor.prepend(card);
}

function setGroup(key, on) {
  if (!(key in state.groups)) return;
  state.groups[key] = !!on;
  state.filterId = null;
  // 收起岸线时一并退出"堤岸"阅读态（压暗其它图层），避免留下没有岸线的暗场。
  if (key === "shore" && !on) traffic.setShoreHighlight(false);
  syncModeChrome();
  render();
}

function setFilterReadMode(mode) {
  state.filterId = null;
  traffic.setReadMode(mode);
  syncModeChrome();
}

function setCompare(on) {
  state.compare.on = !!on;
  if (state.compare.on) {
    traffic.setDrawing(null);
    traffic.clearSelectionState();
    setSelection(null);
    setTool("select");
  }
  syncModeChrome();
  render();
}

function applyFilter(id) {
  const filter = SCENE_FILTERS.find((item) => item.id === id) || SCENE_FILTERS[0];
  state.filterId = filter.id;
  state.groups = { ...filter.groups };
  state.siteMode = filter.siteMode;
  // 只有「岸线堤防」这个预设会带出岸线，其余预设一律收起（岸线按需）。
  // 必须在 setReadMode() 之前同步，否则它触发的这一帧会按旧状态绘制。
  traffic.setShoreHighlight(!!filter.groups.shore);
  traffic.setReadMode(filter.readMode);
  syncModeChrome();
}

function syncModeChrome() {
  const mode = state.mode;
  const slider = document.getElementById("op-slider");
  const value = document.getElementById("op-val");
  const current = mode === "zoning" ? Math.round(zoning.state.op * 100) : Math.round(traffic.state.op * 100);
  if (slider && document.activeElement !== slider) slider.value = String(current);
  if (value) value.textContent = `${current}%`;
  document.querySelectorAll("#tool-group button").forEach((button) => {
    button.classList.toggle("active", button.dataset.tool === state.tool);
  });
  const undo = document.getElementById("btn-undo");
  if (undo) undo.textContent = mode === "zoning" ? "撤销（用地）" : "撤销（交通）";
  document.querySelectorAll("[data-layer]").forEach((input) => {
    const key = input.dataset.layer;
    if (key in state.groups) input.checked = !!state.groups[key];
  });
  const siteToggle = document.getElementById("chk-layer-sites");
  if (siteToggle) siteToggle.checked = state.siteMode !== "none";
  document.querySelectorAll("#filter-chips button").forEach((button) => {
    button.classList.toggle("active", button.dataset.filter === state.filterId);
  });
  // 「堤岸 / 预留」是两种互斥的聚焦阅读；按钮状态只从这里同步，不在事件里各点各的。
  const shoreBtn = document.getElementById("btn-shore");
  if (shoreBtn) {
    const on = !!state.groups.shore;
    shoreBtn.classList.toggle("shore-active", on);
    shoreBtn.setAttribute("aria-pressed", String(on));
  }
  const reserveBtn = document.getElementById("btn-reserve");
  if (reserveBtn) {
    const on = !!traffic.state.highlightReserve;
    reserveBtn.classList.toggle("warn-active", on);
    reserveBtn.setAttribute("aria-pressed", String(on));
  }
  const compareChk = document.getElementById("chk-compare");
  if (compareChk) compareChk.checked = state.compare.on;
  const left = document.getElementById("cmp-left");
  const right = document.getElementById("cmp-right");
  if (left) left.value = String(state.compare.left);
  if (right) right.value = String(state.compare.right);
  const split = document.getElementById("split-slider");
  if (split) {
    split.disabled = !state.compare.on;
    if (document.activeElement !== split) split.value = String(state.compare.split);
  }
  const modeName = document.getElementById("rail-head-mode");
  if (modeName) modeName.textContent = `${MODE_PRESETS[mode].label}视图`;
  const modeHint = document.getElementById("rail-mode-name");
  if (modeHint) modeHint.textContent = MODE_PRESETS[mode].hint;
  syncViewChrome();
}

function setTool(tool) {
  closePickMenu();
  clearHover();
  state.tool = tool;
  traffic.setTool(tool);
  if (tool !== "select" && state.mode === "zoning") zoning.ensureMutable();
  document.querySelectorAll("#tool-group button").forEach((button) => {
    button.classList.toggle("active", button.dataset.tool === tool);
  });
  viewport.classList.toggle("tool-draw", tool.startsWith("draw_") || tool === "add_fac");
  const finish = document.getElementById("btn-finish");
  if (finish) finish.style.display = tool === "draw_line" ? "inline-block" : "none";
  render();
}

// ---- search ---------------------------------------------------------------

const searchInput = document.getElementById("city-search");
const searchResultsEl = document.getElementById("city-search-results");

function siteLabel(site) {
  const layer = site.facility ? site.facility.layer : site.trafficPoints[0]?.subType;
  return site.facility ? "设施" : "交通点";
}

function scoreOf(id, name, notes, alias, q) {
  if (String(id).toLowerCase().includes(q)) return 3;
  if (String(name || "").toLowerCase().includes(q)) return 2;
  if (String(alias || "").toLowerCase().includes(q)) return 2;
  if (String(notes || "").toLowerCase().includes(q)) return 1;
  return 0;
}

/** Name matches beat note matches: a note match is only kept when nothing named matches. */
function rankHits(items, q, limit) {
  const scored = items
    .map((item) => ({ ...item, score: scoreOf(item.id, item.name, item.notes, item.alias, q) }))
    .filter((item) => item.score > 0);
  const named = scored.some((item) => item.score > 1);
  return scored
    .filter((item) => !named || item.score > 1)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

function runSearch() {
  const q = String(searchInput?.value || "").trim().toLowerCase();
  if (!searchResultsEl) return;
  if (!q) {
    searchResultsEl.innerHTML = "";
    return;
  }
  const index = getIndex();
  const siteHits = rankHits(
    index.sites.map((site) => ({
      kind: "site",
      id: site.id,
      name: site.name,
      notes: site.notes,
      // A merged site answers to the names of its network roles too, and to its
      // facility category ("教育学校" ...) the way the zoning page used to.
      alias: site.trafficPoints
        .map((point) => `${point.name} ${point.id}`)
        .concat(site.stationRefs.map((ref) => ref.name))
        .concat(
          site.facility
            ? [store.zoning.facilityLayers.find((layer) => layer.id === site.facility.layer)?.name || ""]
            : []
        )
        .join(" "),
    })),
    q,
    6
  );
  const featureHits = rankHits(
    store.traffic.features
      .filter((feature) => !index.trafficToSite.has(feature.id))
      .map((feature) => ({
        kind: "feature",
        id: feature.id,
        name: feature.name,
        notes: feature.notes,
        meta: `${feature.id} · ${store.traffic.subTypes.find((s) => s.id === feature.subType)?.shortName || feature.subType} · P${feature.phase}`,
      })),
    q,
    6
  );
  const shoreHits = rankHits(
    (store.traffic.shorelines || []).map((shore) => ({
      kind: "shore",
      id: shore.id,
      name: shore.name,
      notes: shore.notes,
      meta: `${shore.id} · 岸线 · P${shore.phase}`,
    })),
    q,
    4
  );
  const blockHits = rankHits(
    store.zoning.blocks.map((block) => ({
      kind: "block",
      id: block.id,
      name: block.name,
      notes: block.notes,
      alias: store.zoning.zoneTypes.find((zone) => zone.id === block.zoneType)?.name || "",
      meta: `${block.id} · 街区 · P${block.phase}`,
    })),
    q,
    5
  );

  const siteItems = siteHits.map((hit) => {
    const site = index.byId.get(hit.id);
    return {
      ...hit,
      meta: `${site.id} · ${siteLabel(site)} · P${site.phase}${site.trafficPoints.length > 1 ? ` · 交通侧 ${site.trafficPoints.length}` : ""}`,
    };
  });
  const groups = [
    { label: "设施", items: siteItems },
    { label: "交通", items: featureHits },
    { label: "岸线", items: shoreHits },
    { label: "街区", items: blockHits },
  ].filter((group) => group.items.length);

  if (!groups.length) {
    searchResultsEl.innerHTML = `<div class="search-empty">没有匹配的道路、设施、岸线或街区</div>`;
    return;
  }
  searchResultsEl.innerHTML = groups
    .map(
      (group) =>
        `<div class="search-group"><div class="search-group-title">${group.label} · ${group.items.length}</div>${group.items
          .map(
            (item) =>
              `<button class="search-result" data-kind="${item.kind}" data-id="${escapeHtml(item.id)}"><b>${escapeHtml(item.name)}</b><small>${escapeHtml(item.meta)}</small></button>`
          )
          .join("")}</div>`
    )
    .join("");

  searchResultsEl.querySelectorAll(".search-result").forEach((button) => {
    button.onclick = () => {
      const kind = button.dataset.kind;
      const id = button.dataset.id;
      if (kind === "site") {
        const site = index.byId.get(id);
        if (!site) return;
        if (state.phase < site.phase) setPhase(site.phase);
        setSelection(siteSelection(site));
        camera.focusBox(site.coords[0] - 170, site.coords[1] - 120, site.coords[0] + 170, site.coords[1] + 120);
      } else if (kind === "block") {
        zoning.selectEntry({ kind: "block", id });
        return;
      } else {
        traffic.selectEntry({ kind, id });
        return;
      }
      syncSelectionUrl();
      render();
    };
  });
}

if (searchInput && searchResultsEl) {
  searchInput.addEventListener("input", runSearch);
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const first = searchResultsEl.querySelector(".search-result");
      if (first) {
        e.preventDefault();
        first.click();
      }
    } else if (e.key === "Escape") {
      e.stopPropagation();
      searchInput.value = "";
      searchResultsEl.innerHTML = "";
      searchInput.blur();
    }
  });
  document.addEventListener("keydown", (e) => {
    const target = e.target;
    if (e.key === "/" && !["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) {
      e.preventDefault();
      searchInput.focus();
    }
  });
}

// ---- map interaction ------------------------------------------------------

viewport.onwheel = (e) => {
  e.preventDefault();
  closePickMenu();
  camera.zoomAt(e.clientX, e.clientY, e.deltaY);
};
viewport.oncontextmenu = (e) => e.preventDefault();

/* ── 拾取 / 手势契约（docs/CITY_INTERACTION_GUIDE.md §3）
 * 1. pointerdown 只记起点，不选中；位移 ≥ 4px 才算平移，pointerup 时位移 < 4px 才算点击。
 *    这样"从线 / 站点按住拖动"就能平移，不再被 mousedown 抢跑。
 * 2. 点击走几何拾取（pick.ts）：折线 8px、点要素 / 立交 / 站点 / 设施 12px、街区 6px。
 * 3. 唯一候选直接选中；≥2 个候选弹"同址选单"；空白点击清空选中。
 * 4. 分屏对比只读；绘制 / 编辑工具不进入拾取。
 */
const PICK_MENU_LIMIT = 6;
const PICK_ALT_LIMIT = 12;
/** 这些元素自己处理按下（下拉、按钮、选单），视口手势不参与。 */
const GESTURE_EXEMPT = ".pick-menu, button, a, input, select, textarea, label, .hud-shore-legend, .map-veil";

let pickMenuEl = null;
let pickMenuHits = [];
/** 选单 / 点击落在哪个地图坐标：同址列表以这个位置检索，而不是要素的几何中点。 */
let pickMenuPoint = null;
let lastPickPoint = null;
let lastPickKey = "";
let pickMenuIndex = 0;

/** 当前场景里所有能点到的对象：只认图层这一帧画出来的东西。 */
function pickTargets() {
  return traffic.pickables().concat(zoning.pickables(), sites.pickables());
}

function pickAt(clientX, clientY, options) {
  const point = camera.toMap(clientX, clientY);
  return collectCandidates(pickTargets(), point.x, point.y, {
    zoom: camera.zoom,
    lineTolPx: LINE_TOL_PX,
    pointTolPx: POINT_TOL_PX,
    areaTolPx: AREA_TOL_PX,
    limit: (options && options.limit) || PICK_MENU_LIMIT,
  });
}

function selectionKey(selection) {
  return selection ? selection.kind + ":" + selection.id : "";
}

/** 统一走 setSelection；走廊高亮与"岸线按需"这两种情况需要重画一帧。 */
function selectPick(hit, point) {
  const next = hit.selection;
  lastPickPoint = point || null;
  lastPickKey = selectionKey(next);
  if (sameSelection(state.selection, next)) {
    applySelection();
    return;
  }
  const hadCorridor = traffic.corridorOn();
  const shoreWasOn = !!state.groups.shore;
  traffic.setCorridor(null);
  tooltip.style.display = "none";
  setSelection(next);
  const needRender = hadCorridor || (next.kind === "shore" && !shoreWasOn);
  if (needRender) render();
  else applySelection();
}

function pickMenuOpen() {
  return !!pickMenuEl && !pickMenuEl.hidden;
}

function closePickMenu() {
  if (!pickMenuEl || pickMenuEl.hidden) return;
  pickMenuEl.hidden = true;
  pickMenuEl.innerHTML = "";
  pickMenuHits = [];
  pickMenuIndex = 0;
}

function syncPickMenuIndex() {
  if (!pickMenuEl) return;
  pickMenuEl.querySelectorAll(".pick-item").forEach((button, index) => {
    button.classList.toggle("is-active", index === pickMenuIndex);
    button.setAttribute("aria-selected", String(index === pickMenuIndex));
  });
}

function openPickMenu(hits, clientX, clientY) {
  if (!pickMenuEl) {
    pickMenuEl = document.createElement("div");
    pickMenuEl.className = "pick-menu";
    pickMenuEl.id = "pick-menu";
    pickMenuEl.setAttribute("role", "listbox");
    pickMenuEl.setAttribute("aria-label", "同址要素");
    pickMenuEl.hidden = true;
    viewport.appendChild(pickMenuEl);
  }
  pickMenuHits = hits.slice(0, PICK_MENU_LIMIT);
  pickMenuIndex = 0;
  pickMenuPoint = mapPointAt(clientX, clientY);
  pickMenuEl.innerHTML =
    `<div class="pick-menu-head">同址 ${hits.length} 项 · ↑↓ 选择 · Enter 确认</div>` +
    pickMenuHits
      .map(
        (hit, index) =>
          `<button type="button" class="pick-item" role="option" data-pick-index="${index}" aria-selected="${index === 0}">` +
          `<i class="pick-dot" style="background:${escapeHtml(hit.color || "#94a3b8")}"></i>` +
          `<span class="pick-name">${escapeHtml(hit.name)}</span>` +
          `<small>${escapeHtml(hit.typeLabel || "")} · P${hit.phase} · ${escapeHtml(hit.id)}</small></button>`
      )
      .join("");
  pickMenuEl.querySelectorAll(".pick-item").forEach((button) => {
    button.onclick = () => {
      const hit = pickMenuHits[Number(button.dataset.pickIndex)];
      const point = pickMenuPoint;
      closePickMenu();
      if (hit) selectPick(hit, point);
    };
  });
  pickMenuEl.hidden = false;
  // 贴着鼠标弹，但不许出视口。
  const box = viewport.getBoundingClientRect();
  const width = pickMenuEl.offsetWidth;
  const height = pickMenuEl.offsetHeight;
  const left = Math.min(Math.max(8, clientX - box.left + 14), Math.max(8, box.width - width - 8));
  const top = Math.min(Math.max(8, clientY - box.top + 12), Math.max(8, box.height - height - 8));
  pickMenuEl.style.left = Math.round(left) + "px";
  pickMenuEl.style.top = Math.round(top) + "px";
}

function movePickMenu(step) {
  if (!pickMenuHits.length) return;
  pickMenuIndex = (pickMenuIndex + step + pickMenuHits.length) % pickMenuHits.length;
  syncPickMenuIndex();
}

/* ── hover 预览（只加交互态，不改视觉规范） ───────────────── */

let hoveredEl = null;
let hoveredKey = "";
let hoverRaf = 0;
let hoverX = 0;
let hoverY = 0;
/** canvas 模式：命中的图元没有 DOM 节点，用一个小 SVG 覆盖层复刻 hover 效果。 */
let geoHoverEl = null;
let geoTooltipOn = false;

function clearGeoHover() {
  if (geoHoverEl) {
    geoHoverEl.remove();
    geoHoverEl = null;
  }
  if (geoTooltipOn) {
    tooltip.style.display = "none";
    geoTooltipOn = false;
  }
}

function showGeoHover(hit, clientX, clientY) {
  if (hit.kind === "block") {
    const block = zoning.blockOf(hit.id);
    if (!block) return;
    let g = svg.querySelector("#hover-geo");
    if (!g) {
      g = svgEl("g", { id: "hover-geo", "pointer-events": "none" });
      svg.appendChild(g);
    }
    g.innerHTML =
      `<polygon points="${zoning.pointsOf(block)}" fill="none" stroke="${escapeHtml(hit.color || "#facc15")}"` +
      ` stroke-width="1.8" stroke-linejoin="round" class="feat-shape is-hover-target" />`;
    geoHoverEl = g;
    tooltip.style.display = "block";
    tooltip.style.left = clientX + 12 + "px";
    tooltip.style.top = clientY + 12 + "px";
    tooltip.innerHTML = zoning.blockTooltipHtml(block);
    geoTooltipOn = true;
  } else if (hit.kind === "feature") {
    const f = traffic.featureOf(hit.id);
    if (!f) return;
    let g = svg.querySelector("#hover-geo");
    if (!g) {
      g = svgEl("g", { id: "hover-geo", "pointer-events": "none" });
      svg.appendChild(g);
    }
    if (f.type === "polyline" && (f.coords || []).length > 1) {
      const pts = f.coords.map((p) => p.join(",")).join(" ");
      g.innerHTML =
        `<polyline points="${pts}" fill="none" stroke="${escapeHtml(hit.color || "#facc15")}" stroke-width="3"` +
        ` stroke-linecap="round" stroke-linejoin="round" class="feat-shape is-hover-target" />`;
    } else if (f.coords && f.coords.length) {
      const [px, py] = f.coords[0];
      g.innerHTML =
        `<circle cx="${px}" cy="${py}" r="9" fill="none" stroke="${escapeHtml(hit.color || "#facc15")}"` +
        ` stroke-width="2.5" class="feat-shape is-hover-target" />`;
    }
    geoHoverEl = g;
    tooltip.style.display = "block";
    tooltip.style.left = clientX + 12 + "px";
    tooltip.style.top = clientY + 12 + "px";
    tooltip.innerHTML = traffic.featureTooltipHtml(f);
    geoTooltipOn = true;
  }
}

function clearHover() {
  if (hoveredEl) hoveredEl.classList.remove("is-hover-target");
  hoveredEl = null;
  hoveredKey = "";
  viewport.classList.remove("pick-hover");
  clearGeoHover();
}

function scheduleHover(clientX, clientY) {
  hoverX = clientX;
  hoverY = clientY;
  if (hoverRaf) return;
  hoverRaf = window.requestAnimationFrame(() => {
    hoverRaf = 0;
    updateHover(hoverX, hoverY);
  });
}

function updateHover(clientX, clientY) {
  const blocked =
    state.compare.on ||
    gesture.panning ||
    pickMenuOpen() ||
    state.tool === "draw_line" ||
    state.tool === "draw_point" ||
    state.tool === "add_fac";
  if (blocked) {
    clearHover();
    return;
  }
  const hit = pickAt(clientX, clientY, { limit: 1 })[0] || null;
  const key = hit ? hit.domAttr + "=" + hit.domValue : "";
  if (key === hoveredKey) {
    if (geoTooltipOn) {
      tooltip.style.left = clientX + 12 + "px";
      tooltip.style.top = clientY + 12 + "px";
    }
    return;
  }
  if (hoveredEl) hoveredEl.classList.remove("is-hover-target");
  hoveredEl = null;
  hoveredKey = key;
  clearGeoHover();
  viewport.classList.toggle("pick-hover", !!hit);
  if (!hit) return;
  const el = svg.querySelector(`[${hit.domAttr}="${hit.domValue}"]`);
  if (el) {
    el.classList.add("is-hover-target");
    hoveredEl = el;
  } else if (ctx.canvasMode()) {
    showGeoHover(hit, clientX, clientY);
  }
}

/* ── 手势：按下 → 平移 or 点击 ────────────────────────────── */

const gesture = { active: false, pointerId: -1, startX: 0, startY: 0, panX: 0, panY: 0, panning: false };

function readouts(clientX, clientY) {
  const p = camera.toMap(clientX, clientY);
  const coord = document.getElementById("coord-readout");
  if (coord) coord.textContent = `(${Math.round(p.x)}, ${Math.round(p.y)})`;
  const metric = document.getElementById("metric-readout");
  if (metric)
    metric.textContent = `东 ${((p.x - 82) * 0.01005).toFixed(2)}km · 北 ${((1513 - p.y) * 0.01005).toFixed(2)}km`;
}

function mapPointAt(clientX, clientY) {
  const p = camera.toMap(clientX, clientY);
  return [Math.round(p.x), Math.round(p.y)];
}

/** 点击落点：绘制 / 落点工具先走，其余走拾取。 */
function handleMapClick(clientX, clientY) {
  if (state.compare.on) return; // 分屏是只读对照
  const point = mapPointAt(clientX, clientY);
  if (state.tool === "draw_line") {
    const drawing = traffic.drawing() || [];
    drawing.push(point);
    traffic.setDrawing(drawing);
    render();
    return;
  }
  if (state.tool === "draw_point") {
    traffic.addPoint(point);
    return;
  }
  if (state.tool === "add_fac") {
    zoning.addFacility(point);
    return;
  }
  const hits = pickAt(clientX, clientY);
  if (!hits.length) {
    closePickMenu();
    if (state.selection) clearSelection();
    return;
  }
  if (hits.length === 1) {
    closePickMenu();
    selectPick(hits[0], point);
    return;
  }
  openPickMenu(hits, clientX, clientY);
}

viewport.addEventListener("pointerdown", (event) => {
  if (event.pointerType === "mouse" && event.button !== 0 && event.button !== 1) return;
  const target = event.target;
  if (target instanceof Element) {
    if (target.closest(GESTURE_EXEMPT)) return;
    // 顶点 / 中点手柄自己在 mousedown 里拖动几何，别让平移抢跑。
    if (target.closest(".vertex-handle, .mid-handle")) return;
  }
  closePickMenu();
  clearHover();
  gesture.active = true;
  gesture.pointerId = event.pointerId;
  gesture.startX = event.clientX;
  gesture.startY = event.clientY;
  gesture.panX = camera.panX;
  gesture.panY = camera.panY;
  gesture.panning = false;
  try {
    viewport.setPointerCapture(event.pointerId);
  } catch {
    /* 合成事件 / 已释放的指针：没有捕获也能用 */
  }
});

function trackPan(event) {
  if (!gesture.active || event.pointerId !== gesture.pointerId) return;
  const dx = event.clientX - gesture.startX;
  const dy = event.clientY - gesture.startY;
  if (!gesture.panning) {
    if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
    gesture.panning = true;
    viewport.classList.add("panning");
    tooltip.style.display = "none";
    clearHover();
    closePickMenu();
  }
  camera.panX = gesture.panX + dx;
  camera.panY = gesture.panY + dy;
  camera.apply();
}

viewport.addEventListener("pointermove", (event) => {
  readouts(event.clientX, event.clientY);
  trackPan(event);
  scheduleHover(event.clientX, event.clientY);
});
// 平移中指针可能移出视口（有捕获时也走这里），所以拖动跟到 window。
window.addEventListener("pointermove", trackPan);

function finishGesture(event) {
  if (!gesture.active || event.pointerId !== gesture.pointerId) return;
  const panned = gesture.panning;
  gesture.active = false;
  gesture.panning = false;
  gesture.pointerId = -1;
  viewport.classList.remove("panning");
  // 只承认左键点击：中键拖动是"临时平移"，松手不该落点或改选中。
  if (panned || event.button !== 0) return;
  handleMapClick(event.clientX, event.clientY);
}
window.addEventListener("pointerup", finishGesture);
window.addEventListener("pointercancel", (event) => {
  if (!gesture.active || event.pointerId !== gesture.pointerId) return;
  gesture.active = false;
  gesture.panning = false;
  gesture.pointerId = -1;
  viewport.classList.remove("panning");
});
viewport.addEventListener("pointerleave", () => {
  if (!gesture.active) clearHover();
});

window.addEventListener("keydown", (e) => {
  // 选单开着时按键归选单：先关菜单，再按一次 Esc 才清空选中。
  if (pickMenuOpen()) {
    if (e.key === "Escape") {
      e.preventDefault();
      closePickMenu();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      movePickMenu(e.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const hit = pickMenuHits[pickMenuIndex];
      const point = pickMenuPoint;
      closePickMenu();
      if (hit) selectPick(hit, point);
      return;
    }
  }
  if (e.key === "Escape") {
    if (traffic.icModalOpen()) {
      traffic.closeIcModal();
      return;
    }
    if (traffic.drawing()) {
      traffic.setDrawing(null);
      render();
      return;
    }
    if (state.selection) {
      clearSelection();
      return;
    }
  }
  if (e.key === "Enter" && state.tool === "draw_line" && traffic.drawing()) traffic.commitDraw();
});

// ---- commandbar wiring ----------------------------------------------------

function bind(id, event, handler) {
  const el = document.getElementById(id);
  if (el) el[event] = handler;
}
function click(id, handler) {
  bind(id, "onclick", handler);
}

document.querySelectorAll("#mode-group button").forEach((button) => {
  button.onclick = () => setMode(button.dataset.mode);
});
document.querySelectorAll("#tool-group button").forEach((button) => {
  button.onclick = () => setTool(button.dataset.tool);
});

const viewSelect = document.getElementById("view-select");
if (viewSelect) {
  viewSelect.innerHTML = VIEW_GROUPS.map((group) => {
    const options = VIEWS.filter((view) => view.kind === group.kind)
      .map((view) => `<option value="${escapeHtml(view.id)}">${escapeHtml(view.label)}</option>`)
      .join("");
    return options ? `<optgroup label="${group.label}">${options}</optgroup>` : "";
  }).join("");
  viewSelect.value = state.viewId;
  viewSelect.onchange = () => {
    const view = VIEWS.find((item) => item.id === viewSelect.value);
    if (!view) return;
    const opening = viewPhase(view.id);
    if (opening && opening > state.phase) setPhase(opening);
    focusView(view.id);
    render();
  };
}

document.querySelectorAll("#filter-chips button").forEach((button) => {
  button.onclick = () => applyFilter(button.dataset.filter);
});
document.querySelectorAll("[data-layer]").forEach((input) => {
  input.onchange = () => {
    const key = input.dataset.layer;
    if (key === "sites") {
      state.siteMode = input.checked ? MODE_PRESETS[state.mode].siteMode : "none";
      state.filterId = null;
      syncModeChrome();
      render();
    } else setGroup(key, input.checked);
  };
});

bind("chk-compare", "onchange", (e) => setCompare(e.target.checked));
[["cmp-left", "left"], ["cmp-right", "right"]].forEach(([id, key]) => {
  const select = document.getElementById(id);
  if (!select) return;
  select.innerHTML = store.traffic.phases
    .map((phase) => `<option value="${phase.id}">${escapeHtml(phase.code)} ${escapeHtml(shortPhaseName(phase.label || phase.name, 8))}</option>`)
    .join("");
  select.value = String(state.compare[key]);
  select.onchange = () => {
    state.compare[key] = Number(select.value);
    if (state.compare.on) render();
    syncModeChrome();
  };
});
bind("split-slider", "oninput", (e) => {
  state.compare.split = Number(e.target.value);
  if (state.compare.on) applyCompareSplit();
});

click("btn-finish", () => traffic.commitDraw());
click("btn-undo", () => {
  if (state.mode === "zoning") zoning.undo();
  else traffic.undo();
});
click("btn-clear-sel", () => {
  traffic.clearSelectionState();
  setSelection(null);
  traffic.setDrawing(null);
  tooltip.style.display = "none";
  focusView("all");
  render();
});
click("btn-phase-only", () => {
  traffic.setPhaseOnly(!traffic.state.phaseOnly);
  render();
});
click("btn-reserve", () => {
  traffic.setReserveHighlight(!traffic.state.highlightReserve);
  // 预留聚焦和堤岸聚焦互斥：打开预留时收起岸线，避免两套压暗规则叠在一起。
  if (traffic.state.highlightReserve && state.groups.shore) state.groups.shore = false;
  syncModeChrome();
  render();
});
click("btn-shore", () => {
  // 按需叠加：按钮 = 岸线图层的开关，同时进入"堤岸"阅读态（压暗其它图层、显示图例）。
  const next = !state.groups.shore;
  state.groups.shore = next;
  state.filterId = null;
  traffic.setShoreHighlight(next);
  syncModeChrome();
  render();
});
click("btn-ic-gallery", () => {
  const selected = state.selection?.kind === "feature" ? store.traffic.features.find((f) => f.id === state.selection.id) : null;
  traffic.openIcModal(selected?.icType);
});
document.querySelectorAll("#read-mode-group button").forEach((button) => {
  button.onclick = () => setFilterReadMode(button.dataset.read);
});

bind("chk-strat", "onchange", (e) => {
  state.showStrat = e.target.checked;
  stratPref[state.mode] = state.showStrat;
  render();
});
bind("chk-labels", "onchange", (e) => {
  state.showLabels = e.target.checked;
  render();
});
bind("chk-stops", "onchange", (e) => {
  traffic.state.showStops = e.target.checked;
  render();
});
bind("op-slider", "oninput", (e) => {
  const value = Number(e.target.value) / 100;
  document.getElementById("op-val").textContent = `${e.target.value}%`;
  if (state.mode === "zoning") zoning.setOpacity(value);
  else if (state.mode === "integrated") {
    zoning.setOpacity(value);
    traffic.setOpacity(value);
  } else traffic.setOpacity(value);
  // Opacity lives on the layer groups that are already in the scene: repaint
  // those, do not rebuild ~1.8k nodes on every slider step.
  zoning.syncZoningDim();
});

["f-name", "f-sub", "f-phase", "f-style", "f-notes"].forEach((id) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.onchange = () => {
    if (state.selection?.kind !== "feature") return;
    traffic.ensureMutable();
    const f = store.traffic.features.find((x) => x.id === state.selection.id);
    if (!f) return;
    traffic.pushUndo();
    f.name = document.getElementById("f-name").value;
    f.subType = document.getElementById("f-sub").value;
    f.category = store.traffic.subTypes.find((s) => s.id === f.subType)?.category;
    f.color = trafficColorOf(f.subType, store.traffic.subTypes.find((s) => s.id === f.subType)?.color);
    f.phase = parseInt(document.getElementById("f-phase").value, 10);
    f.style = document.getElementById("f-style").value;
    f.notes = document.getElementById("f-notes").value;
    traffic.save();
    render();
  };
});
click("btn-del", () => {
  const kind = state.selection?.kind;
  if (kind === "feature") traffic.deleteSelected();
  else if (kind === "block" || kind === "facility") zoning.deleteSelected();
});
click("btn-close-shore", () => clearSelection());

["zf-name", "zf-short", "zf-zt", "zf-fl", "zf-phase", "zf-notes"].forEach((id) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.onchange = () => zoning.updateSelectedFromForm();
});
click("z-btn-del", () => zoning.deleteSelected());
click("z-btn-clear-sel", () => clearSelection());

// ---- import / export / proposals -----------------------------------------

function importDataset(dataset) {
  const input = document.getElementById(`file-input-${dataset}`);
  const reader = new FileReader();
  reader.onerror = () => markImportFailed(dataset === "traffic" ? trafficStatusEl : zoningStatusEl, ["文件读取失败"]);
  reader.onload = (event) => {
    let parsed;
    try {
      parsed = JSON.parse(String(event.target?.result || ""));
    } catch {
      markImportFailed(dataset === "traffic" ? trafficStatusEl : zoningStatusEl, ["JSON 格式错误"]);
      input.value = "";
      return;
    }
    const check = dataset === "traffic" ? validateTrafficImport(parsed, BASE_TRAFFIC) : validateZoningImport(parsed, BASE_ZONING);
    const statusEl = dataset === "traffic" ? trafficStatusEl : zoningStatusEl;
    if (!check.ok) {
      markImportFailed(statusEl, check.errors);
      console.warn(`[import] ${dataset} rejected`, check.errors);
      input.value = "";
      return;
    }
    if (dataset === "traffic") traffic.setData(parsed);
    else zoning.setData(parsed);
    state.selection = null;
    syncSelectionUrl();
    const layer = dataset === "traffic" ? traffic : zoning;
    if (layer.save()) markImportApplied(statusEl);
    render();
    input.value = "";
  };
  reader.readAsText(input.files[0]);
}

["traffic", "zoning"].forEach((dataset) => {
  click(`btn-import-${dataset}`, () => document.getElementById(`file-input-${dataset}`).click());
  const input = document.getElementById(`file-input-${dataset}`);
  if (input) {
    input.onchange = () => {
      if (input.files && input.files[0]) importDataset(dataset);
    };
  }
});

click("btn-export-json-traffic", () => downloadJSON("traffic.json", store.traffic));
click("btn-export-json-zoning", () => downloadJSON("zoning.json", store.zoning));
click("btn-export-js", () =>
  downloadText("traffic.js", "window.CS2_TRAFFIC = " + JSON.stringify(store.traffic, null, 2) + ";\n")
);
/**
 * Canvas 模式导出：把当前场景（或分屏两侧）以导出分辨率重画进目标矩形。
 * SVG 模式返回 null → export.ts 走整 SVG 光栅的老路。
 */
function makeScenePaint() {
  if (!ctx.canvasMode() || !lastScene) return undefined;
  const entries = lastScene.compare
    ? (() => {
        const view2 = {
          ...canvasView(),
          selectedKind: null,
          selectedId: null,
          selectedShoreId: null,
          corridorCode: null,
          canvasOpacity: { zones: zoning.state.op * 0.5, traffic: traffic.state.op },
        };
        const split = lastScene.split;
        return [
          { spec: lastScene.left, view: view2, clip: [0, 0, split, 1600] },
          { spec: lastScene.right, view: view2, clip: [split, 0, 1600 - split, 1600] },
        ];
      })()
    : [{ spec: lastScene.spec, view: canvasView(), clip: null }];
  return (c2d, box, target) => {
    for (const e of entries) paintSceneForExport(c2d, e.spec, e.view, box, target, e.clip ?? undefined);
  };
}

click("btn-export-png", async () => {
  const { exportFullMapPng } = await import("../../shared/export");
  exportFullMapPng({
    svg,
    baseImage: document.getElementById("img-master"),
    fileName: state.mode === "zoning" ? "xuantong-city-zoning-map.png" : "xuantong-city-traffic-map.png",
    opacity: state.mode === "zoning" ? zoning.state.op : traffic.state.op,
    statusEl: state.mode === "zoning" ? zoningStatusEl : trafficStatusEl,
    scenePaint: makeScenePaint(),
  });
});
click("btn-export-view", async () => {
  const { exportCurrentViewPng } = await import("../../shared/export");
  const sheet = state.mode === "zoning" ? zoning.buildViewSheet() : traffic.buildViewSheet();
  sheet.scenePaint = makeScenePaint();
  exportCurrentViewPng(sheet);
});
click("btn-export-pdf", async () => {
  const { exportCurrentViewPdf } = await import("../../shared/export");
  const sheet = state.mode === "zoning" ? zoning.buildViewSheet() : traffic.buildViewSheet();
  sheet.scenePaint = makeScenePaint();
  exportCurrentViewPdf(sheet);
});

function exportProposal(dataset) {
  const stale = dataset === "traffic" ? staleTraffic : staleZoning;
  if (stale) {
    alert("当前页面使用的是旧版本定稿，不能直接生成提案；请先导出旧草稿或刷新页面。");
    return;
  }
  const result =
    dataset === "traffic"
      ? buildProposal("traffic", BASE_TRAFFIC, store.traffic, CONTENT_HASH, BUILD_ID)
      : buildProposal("zoning", BASE_ZONING, store.zoning, CONTENT_HASH, BUILD_ID);
  if (result.errors.length) {
    alert("提案生成失败：\n" + result.errors.join("\n"));
    return;
  }
  if (!result.proposal) {
    alert(`当前${dataset === "traffic" ? "交通" : "用地"}草稿相对定稿没有变更。`);
    return;
  }
  downloadProposal(dataset, result.proposal);
  markDraftExported(dataset === "traffic" ? trafficStatusEl : zoningStatusEl, "变更提案已导出");
}
click("btn-export-proposal-traffic", () => exportProposal("traffic"));
click("btn-export-proposal-zoning", () => exportProposal("zoning"));

if (staleTraffic) {
  const button = document.getElementById("btn-export-stale-traffic");
  if (button) {
    button.hidden = false;
    button.onclick = () => {
      downloadJSON(`traffic-stale-draft-${(draftTraffic.baseContentHash || "old").slice(0, 8)}.json`, staleTraffic);
      markDraftExported(trafficStatusEl, "旧草稿已导出");
    };
  }
  const proposal = document.getElementById("btn-export-proposal-traffic");
  if (proposal) proposal.disabled = true;
}
if (staleZoning) {
  const button = document.getElementById("btn-export-stale-zoning");
  if (button) {
    button.hidden = false;
    button.onclick = () => {
      downloadJSON(`zoning-stale-draft-${(draftZoning.baseContentHash || "old").slice(0, 8)}.json`, staleZoning);
      markDraftExported(zoningStatusEl, "旧草稿已导出");
    };
  }
  const proposal = document.getElementById("btn-export-proposal-zoning");
  if (proposal) proposal.disabled = true;
}

click("btn-reset-traffic", () => {
  if (!confirm("清除交通本地草稿并恢复定稿？")) return;
  traffic.resetToBase();
});
click("btn-reset-zoning", () => {
  if (!confirm("清除用地本地草稿并恢复定稿？")) return;
  zoning.resetToBase();
});

// ---- boot -----------------------------------------------------------------

renderGuide(
  document.getElementById("guide-title"),
  document.getElementById("guide-body"),
  {
    guideTitle: "城市建设使用指南",
    guide: (BASE_TRAFFIC.meta.ui?.copy?.guide || []).concat(BASE_ZONING.meta.ui?.copy?.guide || []),
  },
  "城市建设使用指南"
);

const trafficTips = document.getElementById("tips-box-traffic");
if (trafficTips) {
  trafficTips.innerHTML = (store.traffic.meta.noRebuildTips || []).map((t) => `<div class="tip-item">${escapeHtml(t)}</div>`).join("");
}
const zoningTips = document.getElementById("tips-box-zoning");
if (zoningTips) {
  zoningTips.innerHTML = (store.zoning.meta.zoningPrinciples || []).map((t) => `<div class="tip-item">${escapeHtml(t)}</div>`).join("");
}

renderPhaseButtons(document.getElementById("phase-group"), store.traffic.phases, state.phase, setPhase);
populatePhaseSelect(document.getElementById("f-phase"), store.traffic.phases, false);
populatePhaseSelect(document.getElementById("zf-phase"), store.zoning.phases, false);
traffic.buildControls();
zoning.buildControls();
zoning.updateLabelModeReadout();
if (state.mode === "integrated") traffic.setReadMode(SCENE_FILTERS[0].readMode, true);
showContractWarnings(validateWorkbenchContracts(workbench));

// Initial selection from the URL (old traffic.html / zoning.html links keep working).
const initialId = params.get("sel");
const initialShore = params.get("shore");
if (initialShore) state.selection = { kind: "shore", id: initialShore };
else if (initialId) {
  const kind = kindFromQuery(params.get("kind"), initialId);
  state.selection = { kind, id: initialId };
}
if (state.selection) {
  const site = state.selection.kind === "facility" ? getIndex().byId.get(state.selection.id) : null;
  if (site) state.phase = Math.max(state.phase, site.phase);
}

setMode(state.mode, true);
renderPhaseButtons(document.getElementById("phase-group"), store.traffic.phases, state.phase, setPhase);

if (state.selection) {
  if (state.selection.kind === "facility" || state.selection.kind === "feature") {
    const site = getIndex().byId.get(state.selection.id) || getIndex().trafficToSite.get(state.selection.id);
    if (site) camera.focusBox(site.coords[0] - 190, site.coords[1] - 140, site.coords[0] + 190, site.coords[1] + 140);
    else if (state.selection.kind === "feature") {
      const f = store.traffic.features.find((x) => x.id === state.selection.id);
      if (f) traffic.focusSearchFeature(f);
    }
  } else if (state.selection.kind === "block") {
    const block = store.zoning.blocks.find((b) => b.id === state.selection.id);
    if (block) {
      const [cx, cy] = zoning.centroidOf(block);
      camera.focusBox(cx - 90, cy - 90, cx + 90, cy + 90);
    }
  } else if (state.selection.kind === "shore") {
    const shore = (store.traffic.shorelines || []).find((s) => s.id === state.selection.id);
    if (shore) traffic.focusShore(shore);
  }
} else {
  focusView(DEFAULT_VIEW_ID);
}

syncViewChrome();
render();

// ---- dev / smoke 观测钩子（docs/CITY_CANVAS_RENDER_GUIDE.md §7）-----------
// 数图元的断言从 SVG 节点改为数 pickables()，两种渲染器下都成立。
window.__cityRenderer = () => state.renderer;
window.__cityPickables = () => ({
  traffic: traffic.pickables(),
  blocks: zoning.pickables(),
  sites: sites.pickables(),
});
window.__cityDrawn = () => traffic.drawnLines();
/** 位图缓存命中率（perf / smoke 用）。 */
window.__cityCanvasStats = () => sceneCacheStats();
/** 地图单位坐标 → 当前帧候选（smoke / 调试用）。 */
window.__cityPick = (x, y) =>
  collectCandidates(pickTargets(), x, y, {
    zoom: camera.zoom,
    lineTolPx: LINE_TOL_PX,
    pointTolPx: POINT_TOL_PX,
    areaTolPx: AREA_TOL_PX,
    limit: 6,
  }).map((hit) => ({ kind: hit.kind, id: hit.id, shape: hit.shape, d: Math.round(hit.distancePx) }));

// The base photo paints before the plan layers; drop the boot veil only now.
document.querySelector(".app")?.classList.add("is-ready");
// Safety net: if a late failure keeps us from finishing, never leave a blank map.
window.setTimeout(() => document.querySelector(".app")?.classList.add("is-ready"), 6000);

window.addEventListener("workbench:layout", () => requestAnimationFrame(() => camera.resize()));
window.onresize = () => camera.resize();
