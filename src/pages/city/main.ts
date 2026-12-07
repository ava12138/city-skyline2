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
import { MODE_ORDER, MODE_PRESETS, SCENE_FILTERS, defaultGroups } from "./layers";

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

const state = {
  mode: initialMode,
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
const stratPref = { traffic: true, zoning: false, integrated: true };
state.showStrat = stratPref[state.mode];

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

function bumpDataVersion() {
  dataVersion += 1;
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
  trafficStatusEl,
  zoningStatusEl,
  mode: () => state.mode,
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

// ---- selection & URLs -----------------------------------------------------

function setSelection(selection) {
  state.selection = selection;
  if (!selection) {
    traffic.setCorridor(null);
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
    history.replaceState(null, "", url.toString());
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

// ---- strategy overlay -----------------------------------------------------

function drawStrategyOverlay(frag, labels) {
  const occupied = [];
  if (!state.showStrat || !store.strategy) return occupied;
  const group = svgEl("g", { "pointer-events": "none", class: "strategy-overlay" });
  const playable = store.traffic.meta?.canvas?.playableRect;
  if (playable) {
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
  store.strategy.features
    .filter((x) => x.layer === "circles" || x.layer === "eco")
    .forEach((zone) => {
      group.appendChild(
        svgEl("path", {
          d: strategyPolygonPath(zone),
          "fill-rule": "evenodd",
          fill: zone.layer === "eco" ? "#059669" : zone.color,
          "fill-opacity": zone.layer === "eco" ? 0.1 : 0.06,
          stroke: zone.layer === "eco" ? "rgba(16,185,129,0.35)" : "rgba(148,163,184,0.35)",
          "stroke-width": 1.5,
          "stroke-dasharray": "6 6",
        })
      );
    });
  const gatewayAnchors = [];
  store.strategy.features
    .filter((x) => x.layer === "gateways")
    .forEach((gateway) => {
      const [gx, gy] = gateway.coords[0];
      group.appendChild(svgEl("circle", { cx: gx, cy: gy, r: 9, fill: "rgba(15,23,42,0.9)", stroke: gateway.color, "stroke-width": 3 }));
      occupied.push({ x0: gx - 10, y0: gy - 10, x1: gx + 10, y1: gy + 10 });
      // Two gateways can sit within a few px; stack the second label below its dot
      // instead of letting the collision solver drop it.
      const crowded = gatewayAnchors.some(([px, py]) => Math.hypot(px - gx, py - gy) < 40);
      gatewayAnchors.push([gx, gy]);
      labels.push({ x: gx, y: crowded ? gy + 26 : gy - 18, text: gateway.id, cls: "gw-label", priority: 96 });
    });
  frag.appendChild(group);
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
 */
function buildScene(container, scenePhase, collect) {
  const mode = state.mode;
  const preset = MODE_PRESETS[mode];
  const groups = state.groups;
  state.scenePhase = scenePhase;
  const zoningOpacity = mode === "integrated" ? zoning.state.op * 0.5 : zoning.state.op;

  const strategyOccupied = drawStrategyOverlay(container, collect.labels);
  const zStats = zoning.drawBlocks(container, {
    phase: scenePhase,
    mode,
    preset,
    labels: collect.labels,
    showLabels: state.showLabels,
    showZones: groups.zones,
    opacity: zoningOpacity,
  });
  const tStats = traffic.draw(container, {
    phase: scenePhase,
    mode,
    preset,
    groups,
    contextOnly: preset.contextRoads,
    labels: collect.labels,
    showLabels: state.showLabels,
    showShore: groups.shore,
  });
  zoning.drawOverlays(container);
  const sStats = sites.draw(container, {
    phase: scenePhase,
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

function renderCompare(frag) {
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
  const leftStats = buildScene(leftGroup, left, leftCollect);
  placeLabels(leftGroup, leftCollect.labels, leftCollect.occupied);
  frag.appendChild(leftGroup);

  const rightGroup = svgEl("g", { class: "compare-scene", "clip-path": "url(#city-cmp-right)", "pointer-events": "none" });
  const rightCollect = { labels: [], occupied: [] };
  const rightStats = buildScene(rightGroup, right, rightCollect);
  placeLabels(rightGroup, rightCollect.labels, rightCollect.occupied);
  frag.appendChild(rightGroup);

  const divider = svgEl("g", { class: "compare-divider", "pointer-events": "none" });
  divider.appendChild(
    svgEl("line", { x1: split, y1: 0, x2: split, y2: 1600, stroke: "#f97316", "stroke-width": 2.4, "stroke-dasharray": "10 6", opacity: 0.95 })
  );
  compareCaption(divider, split - 12, "end", phaseByNumber(left));
  compareCaption(divider, split + 12, "start", phaseByNumber(right));
  frag.appendChild(divider);

  return { left: leftStats, right: rightStats };
}

function render() {
  if (labelTimer !== null) {
    window.clearTimeout(labelTimer);
    labelTimer = null;
  }
  const frag = document.createDocumentFragment();
  let result;
  if (state.compare.on) {
    result = renderCompare(frag);
    state.scenePhase = null;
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
    return;
  }

  const collect = { labels: [], occupied: [] };
  const stats = buildScene(frag, state.phase, collect);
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
    shoreLegend.style.display = traffic.state.highlightShore || state.selection?.kind === "shore" ? "block" : "none";
  }

  traffic.renderChrome(stats.tStats);
  updateCounts({ single: stats, pObj, pShort });
  applySelection();
  zoning.applySpotlight();
  syncModeChrome();
}

function updateCounts(result) {
  const countEl = document.getElementById("count-readout");
  const summary = document.getElementById("phase-summary");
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
    if (summary) {
      summary.innerHTML =
        `<b>${escapeHtml(leftPhase.code)} ↔ ${escapeHtml(rightPhase.code)}</b>` +
        `<span>分屏对比 · 只读（点阶段轴或关闭对比回到单视图）</span>` +
        `<small>左：${escapeHtml(leftPhase.label || leftPhase.name)}</small>` +
        `<small>右：${escapeHtml(rightPhase.label || rightPhase.name)}</small>`;
    }
    return;
  }

  const { single, pObj, pShort } = result;
  if (countEl) {
    const trafficShown = mode === "zoning" ? single.tStats.feats.length : single.tStats.feats.length + single.sStats.trafficPoints;
    const trafficPart =
      mode === "zoning"
        ? `交通背景 ${trafficShown} 条`
        : mode === "integrated"
          ? `交通 ${trafficShown} 条（骨架）· 岸线 ${single.tStats.shoreCount} 段`
          : `交通 ${trafficShown} / ${store.traffic.features.length} 条 · 岸线 ${single.tStats.shoreCount} 段`;
    countEl.textContent = `${trafficPart} · 用地 ${single.zStats.blocks} 块 · 设施 ${single.sStats.facilityCount} / ${store.zoning.facilities.length} 处`;
  }
  if (summary) {
    const trafficNew = store.traffic.features.filter((f) => f.phase === state.phase).length;
    const blocksNew = store.zoning.blocks.filter((b) => b.phase === state.phase).length;
    const facNew = getIndex().sites.filter((s) => s.phase === state.phase).length;
    summary.innerHTML =
      `<b>${escapeHtml(pObj.code)} ${escapeHtml(pShort)}</b><span>本阶段新增 ${trafficNew} 条交通要素 · ${blocksNew} 块用地 · ${facNew} 处设施</span>` +
      (state.phase > 1 && state.groups.zones ? "<small>同色较实的街坊为当期新增</small>" : "");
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
  const view = VIEWS.find((v) => v.id === state.viewId);
  const readout = document.getElementById("view-readout");
  if (readout) readout.textContent = view ? view.label : "";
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
    }
  }
  syncSelectionUrl();
  render();
  svg.classList.remove("phase-in");
  void svg.getBoundingClientRect();
  svg.classList.add("phase-in");
}

// ---- modes & tools --------------------------------------------------------

function setMode(mode) {
  if (!MODE_ORDER.includes(mode)) return;
  state.mode = mode;
  if (app) app.dataset.mode = mode;
  state.showStrat = stratPref[mode];
  const stratCheck = document.getElementById("chk-strat");
  if (stratCheck) stratCheck.checked = state.showStrat;
  // The mode only seeds the layer defaults; the checkboxes stay the contract.
  state.groups = defaultGroups(mode);
  state.siteMode = MODE_PRESETS[mode].siteMode;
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
  // Open the drawer that belongs to the mode; the other one stays collapsed.
  const trafficEditor = document.getElementById("traffic-editor");
  const zoningEditor = document.getElementById("zoning-editor");
  if (trafficEditor) trafficEditor.open = mode === "traffic";
  if (zoningEditor) zoningEditor.open = mode === "zoning";
  syncModeChrome();
  syncSelectionUrl();
  render();
}

function setGroup(key, on) {
  if (!(key in state.groups)) return;
  state.groups[key] = !!on;
  state.filterId = null;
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
  const note = document.getElementById("compare-note");
  if (note) {
    note.textContent = state.compare.on
      ? `左 ${phaseByNumber(state.compare.left).code} / 右 ${phaseByNumber(state.compare.right).code} · 分屏为只读对比`
      : "关闭对比时按阶段轴显示单张地图。";
  }
  syncViewChrome();
}

function setTool(tool) {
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
  camera.zoomAt(e.clientX, e.clientY, e.deltaY);
};
viewport.onmousedown = (e) => {
  const point = () => {
    const r = svg.getBoundingClientRect();
    return [Math.round(((e.clientX - r.left) / r.width) * 1600), Math.round(((e.clientY - r.top) / r.height) * 1600)];
  };
  if (state.compare.on) {
    camera.beginPan(e);
    return;
  }
  if (e.button === 0 && state.tool === "draw_line") {
    const pt = point();
    const drawing = traffic.drawing() || [];
    drawing.push(pt);
    traffic.setDrawing(drawing);
    render();
    return;
  }
  if (e.button === 0 && state.tool === "draw_point") {
    traffic.addPoint(point());
    return;
  }
  if (e.button === 0 && state.tool === "add_fac") {
    zoning.addFacility(point());
    return;
  }
  camera.beginPan(e);
};
viewport.oncontextmenu = (e) => e.preventDefault();
viewport.onmousemove = (e) => {
  const p = camera.toMap(e.clientX, e.clientY);
  document.getElementById("coord-readout").textContent = `(${Math.round(p.x)}, ${Math.round(p.y)})`;
  document.getElementById("metric-readout").textContent = `东 ${((p.x - 82) * 0.01005).toFixed(2)}km · 北 ${((1513 - p.y) * 0.01005).toFixed(2)}km`;
};

let pointerDownAt = null;
window.addEventListener(
  "mousedown",
  (e) => {
    if (e.button === 0) pointerDownAt = { x: e.clientX, y: e.clientY };
  },
  true
);
window.addEventListener("mouseup", (e) => {
  if (!pointerDownAt || e.button !== 0) return;
  const moved = Math.hypot(e.clientX - pointerDownAt.x, e.clientY - pointerDownAt.y) > 5;
  pointerDownAt = null;
  if (moved || state.tool !== "select") return;
  const target = e.target;
  if (!(target instanceof Node) || !viewport.contains(target)) return;
  if (
    target instanceof Element &&
    target.closest(".feat-shape, .shore-hit, .shore-anchor, .hud-shore-legend, .sel-tag, button, a, input, select, textarea")
  )
    return;
  if (state.selection) clearSelection();
});

window.addEventListener("keydown", (e) => {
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
    } else setGroup(key, input.checked);
    render();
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
  if (state.compare.on) render();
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
click("btn-reserve", (e) => {
  traffic.setReserveHighlight(!traffic.state.highlightReserve);
  e.target.classList.toggle("warn-active", traffic.state.highlightReserve);
  document.getElementById("btn-shore")?.classList.toggle("shore-active", traffic.state.highlightShore);
  render();
});
click("btn-shore", (e) => {
  traffic.setShoreHighlight(!traffic.state.highlightShore);
  e.target.classList.toggle("shore-active", traffic.state.highlightShore);
  document.getElementById("btn-reserve")?.classList.toggle("warn-active", traffic.state.highlightReserve);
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
  render();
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
click("btn-export-png", async () => {
  const { exportFullMapPng } = await import("../../shared/export");
  exportFullMapPng({
    svg,
    baseImage: document.getElementById("img-master"),
    fileName: state.mode === "zoning" ? "xuantong-city-zoning-map.png" : "xuantong-city-traffic-map.png",
    opacity: state.mode === "zoning" ? zoning.state.op : traffic.state.op,
    statusEl: state.mode === "zoning" ? zoningStatusEl : trafficStatusEl,
  });
});
click("btn-export-view", async () => {
  const { exportCurrentViewPng } = await import("../../shared/export");
  exportCurrentViewPng(state.mode === "zoning" ? zoning.buildViewSheet() : traffic.buildViewSheet());
});
click("btn-export-pdf", async () => {
  const { exportCurrentViewPdf } = await import("../../shared/export");
  exportCurrentViewPdf(state.mode === "zoning" ? zoning.buildViewSheet() : traffic.buildViewSheet());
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

setMode(state.mode);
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

window.addEventListener("workbench:layout", () => requestAnimationFrame(() => camera.resize()));
window.onresize = () => camera.resize();