// @ts-nocheck — 待迁移：这几个大模块还没接回类型检查，迁移方案见 docs/TYPECHECK.md
/**
 * Land-use layer of the merged city workbench.
 *
 * Extracted from the old `src/pages/zoning/main.ts`.  Roads and facilities are
 * gone from here: roads come from the traffic layer (so both pages agree on
 * width and colour) and facilities from the shared site layer (one marker per
 * real-world site).  What is left is the thing this dataset actually owns —
 * the coloured blocks, the land-use structure and the per-zone controls.
 * (Phase split-screen lives in main.ts: it duplicates the whole scene, not just
 * the blocks.)
 */
import { escapeHtml, svgEl } from "../../shared/dom";
import { appendSelectionTag } from "../../shared/labels";
import { clearDraft, saveDraft } from "../../shared/storage";
import { markDraftReset, markDraftSaved, markDraftSaveFailed } from "../../shared/draftUi";
import zonePalette from "../../shared/zone-palette.json";
import { PICK_PRIORITY } from "./pick";

const ZONE_COLORS = zonePalette.zones;
const FACILITY_COLORS = zonePalette.facilities;

const ZONE_SECTIONS = [
  { id: "res", label: "住宅 / 混合", match: /^res_/ },
  { id: "com", label: "商业", match: /^com_/ },
  { id: "off", label: "办公", match: /^off_/ },
  { id: "ind", label: "工业 / 采集", match: /^ind_/ },
  { id: "green", label: "公园 / 防护", match: /^(?:park_civic|protection_green)$/ },
  { id: "civic", label: "公共服务", match: /^civic_/ },
  { id: "trans", label: "交通 / 预留", match: /^transport_/ },
];

const ZONE_GROUPS = [
  { id: "res", label: "住宅", color: ZONE_COLORS.res_med, match: /^res_(?:low|med|high)$/ },
  { id: "mix", label: "商住混合", color: ZONE_COLORS.res_mix, match: /^res_mix$/ },
  { id: "com", label: "商业", color: ZONE_COLORS.com_low, match: /^com_/ },
  { id: "off", label: "办公", color: ZONE_COLORS.off_low, match: /^off_/ },
  { id: "ind", label: "工业/采集", color: ZONE_COLORS.ind_mfg, match: /^ind_/ },
  { id: "green", label: "公园/防护", color: ZONE_COLORS.park_civic, match: /^(?:park_civic|protection_green)$/ },
  { id: "civic", label: "公共服务", color: ZONE_COLORS.civic_site, match: /^civic_/ },
  { id: "trans", label: "交通/预留", color: ZONE_COLORS.transport_site, match: /^transport_/ },
  { id: "other", label: "其他", color: "#94a3b8", match: /$^/ },
];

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

export function createZoningLayer(ctx) {
  let data = ctx.store.zoning;
  const saveStatus = () => ctx.zoningStatusEl;

  /** Clone the shared base dataset only when an edit actually starts. */
  function ensureMutable() {
    if (data === ctx.store.baseZoning) {
      data = ctx.cloneBaseZoning();
      ctx.store.zoning = data;
      ctx.bumpDataVersion();
    }
    return data;
  }

  const ztMap = Object.fromEntries(data.zoneTypes.map((z) => [z.id, z]));
  const flMap = Object.fromEntries(data.facilityLayers.map((f) => [f.id, f]));
  const zoneColor = (id, fallback) => ZONE_COLORS[id] || fallback || "#94a3b8";
  const facilityColor = (id, fallback) => FACILITY_COLORS[id] || fallback || "#94a3b8";

  const state = {
    visZones: {},
    visFac: {},
    undoStack: [],
    op: 0.84,
  };
  data.zoneTypes.forEach((z) => (state.visZones[z.id] = true));
  data.facilityLayers.forEach((f) => (state.visFac[f.id] = true));

  type LabelMode = "district" | "facility" | "detail";
  let labelMode: LabelMode = "facility";
  /** 几何拾取登记表：这一帧画出来的街区（见 pick.ts）。 */
  let pickableBlocks = [];
  let hoverZone = null;
  let hoverFac = null;

  function nextLabelMode(zoom, current = labelMode) {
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

  function setLabelMode(mode) {
    labelMode = mode;
    updateLabelModeReadout();
  }

  function updateLabelModeReadout() {
    const el = document.getElementById("label-mode-readout");
    if (!el) return;
    el.textContent = labelMode === "district" ? "片区" : labelMode === "facility" ? "设施" : "街区 + 设施";
  }

  // Geometry is immutable between edits; cache the derived values per object.
  let geomVersion = 0;
  const geomCache = new WeakMap();
  function markGeometryDirty() {
    geomVersion += 1;
  }
  function geomOf(obj) {
    let cached = geomCache.get(obj);
    if (cached && cached.v === geomVersion) return cached;
    const coords = obj.coords || [];
    let area2 = 0;
    let cx = 0;
    let cy = 0;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const parts = new Array(coords.length);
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
      d: coords.length ? `M ${parts.join(" L ")} Z` : "",
      area: Math.abs(area2) / 2,
      centroid: [cx / count, cy / count],
      bounds: [minX, minY, maxX, maxY],
    };
    geomCache.set(obj, cached);
    return cached;
  }
  const pointsOf = (obj) => geomOf(obj).points;
  const areaOf = (obj) => geomOf(obj).area;
  const centroidOf = (obj) => geomOf(obj).centroid;

  let blockGroup = null;
  /** 当前帧画出来的街区 id / 数据，供 `isBlockDrawn()` 与 tooltip 使用。 */
  const drawnBlockIds = new Set();
  const blockById = new Map();
  let blockLayers = [];
  const activeAt = (item, phase) => item.phase <= phase && phase < (item.retirePhase ?? 6);
  const zoneGroupOf = (id) => ZONE_GROUPS.find((g) => g.match.test(id)) || ZONE_GROUPS[ZONE_GROUPS.length - 1];

  function facilityLayerGroups() {
    return Array.from(ctx.svg.querySelectorAll(".facility-layer"));
  }

  function zoningDimmed() {
    const selection = ctx.selection();
    const zoningSelection = selection && (selection.kind === "block" || selection.kind === "facility");
    return !!zoningSelection && !hoverZone && !hoverFac;
  }

  function syncZoningDim() {
    const dim = zoningDimmed();
    if (ctx.canvasMode()) {
      // Canvas mode: blocks have no DOM nodes — the dim is a paint parameter.
      // The site facility groups are still SVG and keep their attribute.
      facilityLayerGroups().forEach((layer) => layer.setAttribute("opacity", dim ? ".38" : "1"));
      ctx.requestCanvasRepaint?.();
      return;
    }
    blockLayers.forEach((layer) => layer.setAttribute("opacity", String(dim ? state.op * 0.42 : state.op)));
    facilityLayerGroups().forEach((layer) => layer.setAttribute("opacity", dim ? ".38" : "1"));
  }

  function applySpotlight() {
    const svg = ctx.svg;
    if (ctx.canvasMode()) {
      // 色块聚光在 canvas 模式是绘制参数；fac-pin 聚光仍是 SVG classList。
      let facHits = 0;
      svg.querySelectorAll(".fac-pin[data-fac-layer]").forEach((el) => {
        const match = !!hoverFac && el.getAttribute("data-fac-layer") === hoverFac;
        el.classList.toggle("is-focused", match);
        if (match) facHits += 1;
      });
      svg.classList.toggle("fac-focus", !!hoverFac && facHits > 0);
      ctx.requestCanvasRepaint?.();
      return;
    }
    if (!hoverZone && !hoverFac) {
      if (svg.classList.contains("zone-focus") || svg.classList.contains("fac-focus")) {
        svg.querySelectorAll(".is-focused").forEach((el) => el.classList.remove("is-focused"));
        svg.classList.remove("zone-focus", "fac-focus");
      }
      syncZoningDim();
      return;
    }
    let zoneHits = 0;
    let facHits = 0;
    svg.querySelectorAll(".feat-shape[data-zone-type]").forEach((el) => {
      const match = !!hoverZone && el.getAttribute("data-zone-type") === hoverZone;
      el.classList.toggle("is-focused", match);
      if (match) zoneHits += 1;
    });
    svg.querySelectorAll(".fac-pin[data-fac-layer]").forEach((el) => {
      const match = !!hoverFac && el.getAttribute("data-fac-layer") === hoverFac;
      el.classList.toggle("is-focused", match);
      if (match) facHits += 1;
    });
    svg.classList.toggle("zone-focus", !!hoverZone && zoneHits > 0);
    svg.classList.toggle("fac-focus", !!hoverFac && facHits > 0);
    syncZoningDim();
  }

  function visibleBlocksFor(phase) {
    return data.blocks.filter((b) => {
      if (!state.visZones[b.zoneType]) return false;
      if (b.retirePhase && phase >= b.retirePhase) return false;
      return b.phase <= phase;
    });
  }
  function visibleBlocks() {
    return visibleBlocksFor(ctx.phase());
  }

  /** 纯函数：某阶段的块绘制规格（不碰 pickables，供空闲预热位图用）。 */
  function blockPaints(phase) {
    const out = [];
    for (const b of visibleBlocksFor(phase)) {
      const meta = ztMap[b.zoneType] || { color: b.color };
      const fill = zoneColor(b.zoneType, meta.color);
      const isNew = phase > 1 && b.phase === phase;
      const outline = b.zoneType === "transport_site" ? "#0f172a" : fill;
      const strokeWidth = b.zoneType === "transport_site" ? 1.8 : isNew ? 1.6 : 1.15;
      out.push({
        coords: b.coords,
        fill,
        fillAlpha: isNew ? 0.76 : 0.63,
        stroke: outline,
        strokeWidth,
        zoneType: b.zoneType,
      });
    }
    return out;
  }

  function blockTooltipHtml(block) {
    const meta = ztMap[block.zoneType] || { color: block.color };
    return `<b>${escapeHtml(block.name)}</b><span class="tip-accent">${escapeHtml(meta.name || "")} · P${block.phase}</span><span class="tip-note">${escapeHtml(block.notes || "")}</span>`;
  }

  function drawBlockLayer(container, list, opacity, sink) {
    if (!sink) {
      blockGroup = null;
    }
    const zg = sink ? null : svgEl("g", { opacity, class: "block-layer layer-zoning" });
    if (zg) blockLayers.push(zg);
    if (!sink) blockGroup = zg;
    drawnBlockIds.clear();
    blockById.clear();
    const phase = ctx.phase();
    const selection = ctx.selection();
    const selectedId = selection?.kind === "block" ? selection.id : null;
    // One markup string instead of 684 × (createElementNS + 8 × setAttribute):
    // the parser builds the polygons in C++, which is where most of a scene
    // rebuild used to go.  Selection is geometric (pick.ts), so the nodes do
    // not need their own handlers — one delegated tooltip listener below.
    // Canvas mode (renderer=canvas): same style decisions, but they are
    // emitted as paint specs and drawn on #scene-canvas; no nodes at all.
    const parts = [];
    for (const b of list) {
      const meta = ztMap[b.zoneType] || { color: b.color };
      const fill = zoneColor(b.zoneType, meta.color);
      const isNew = phase > 1 && b.phase === phase;
      const outline = b.zoneType === "transport_site" ? "#0f172a" : fill;
      const strokeWidth = b.zoneType === "transport_site" ? 1.8 : isNew ? 1.6 : 1.15;
      drawnBlockIds.add(b.id);
      blockById.set(b.id, b);
      pickableBlocks.push({
        kind: "block",
        id: b.id,
        name: b.name,
        subType: b.zoneType,
        typeLabel: meta.name || b.zoneType,
        phase: b.phase,
        shape: "area",
        coords: b.coords || [],
        bbox: geomOf(b).bounds,
        priority: PICK_PRIORITY.block,
        selection: { kind: "block", id: b.id },
        domAttr: "data-zone-id",
        domValue: b.id,
        color: fill,
      });
      if (sink) {
        sink.blocks.push({
          coords: b.coords,
          fill,
          fillAlpha: isNew ? 0.76 : 0.63,
          stroke: outline,
          strokeWidth,
          zoneType: b.zoneType,
        });
        continue;
      }
      parts.push(
        `<polygon points="${pointsOf(b)}" data-zone-id="${escapeHtml(b.id)}" data-zone-type="${escapeHtml(b.zoneType)}"` +
          ` fill="${fill}" fill-opacity="${isNew ? 0.76 : 0.63}" stroke="${outline}" stroke-width="${strokeWidth}"` +
          ` stroke-linejoin="round" class="feat-shape${isNew ? " phase-new" : ""}${b.id === selectedId ? " is-selected" : ""}" />`
      );
    }
    if (sink) return;
    zg.innerHTML = parts.join("");
    zg.addEventListener("mouseover", (event) => {
      const target = event.target instanceof Element ? event.target.closest("[data-zone-id]") : null;
      if (!target) return;
      const block = blockById.get(target.getAttribute("data-zone-id"));
      if (!block) return;
      ctx.tooltip.style.display = "block";
      ctx.tooltip.style.left = event.clientX + 12 + "px";
      ctx.tooltip.style.top = event.clientY + 12 + "px";
      ctx.tooltip.innerHTML = blockTooltipHtml(block);
    });
    zg.addEventListener("mouseleave", () => {
      ctx.tooltip.style.display = "none";
    });
    container.appendChild(zg);
  }

  /** Blocks only.  Phase comparison is a scene-level concern handled by main.ts. */
  function drawBlocks(frag, opts) {
    drawnBlockIds.clear();
    blockById.clear();
    blockGroup = null;
    blockLayers = [];
    pickableBlocks = [];
    const blocks = visibleBlocks();

    if (opts.showZones) {
      drawBlockLayer(frag, blocks, opts.opacity, opts.sink || null);
    }

    const labels = opts.labels;
    // 交通模式只画交通内容：放大时不再冒出街区名 / 片区名，地图保持干净。
    // 色块关掉时街区名 / 片区名一起收：只留字会读成“地块还在”，也是压盖来源。
    const canLabel = opts.showLabels && opts.showZones !== false && ctx.mode() !== "traffic";
    if (canLabel && labelMode === "detail") {
      [...blocks]
        .sort((a, b) => areaOf(b) - areaOf(a))
        .forEach((b) => {
          const [cx, cy] = centroidOf(b);
          const selection = ctx.selection();
          const sel = selection?.kind === "block" && b.id === selection.id;
          const area = areaOf(b);
          if (!sel && b.district && area * ctx.camera.zoom ** 2 < 1150) return;
          labels.push({
            x: cx,
            y: cy,
            text: b.shortName || b.name.slice(0, 6),
            cls: "feat-label zoning-block-label",
            priority: Math.min(30, Math.floor(area / 150)),
            force: sel,
            fontSize: Math.max(2.4, 12 / ctx.camera.zoom),
          });
        });
    }
    if (canLabel && labelMode === "district") {
      const phase = ctx.phase();
      for (const district of ctx.store.strategy.features.filter(
        (f) => f.layer === "circles" && /^S[1-9]$/.test(f.id) && f.phase <= phase
      )) {
        const [x, y] = district.labelAt ?? centroidOf(district);
        labels.push({
          x,
          y,
          text: district.name.split(" ")[1],
          cls: "zoning-district-label",
          // In 片区 mode the district name is the subject: place it before roads.
          priority: 96,
          fontSize: Math.max(8, 15 / ctx.camera.zoom),
        });
      }
    }

    renderLanduse(blocks);
    return { blocks: blocks.length, list: blocks };
  }

  /** P1 interchange reserve ring (a land-use annotation, not a road). */
  function drawOverlays(frag) {
    if (ctx.store.traffic && ctx.mode() !== "traffic") {
      const trumpet = ctx.store.traffic.features.find((r) => r.id === "IC_P1_TRUMPET");
      const [rtx, rty] = trumpet?.coords?.[0] ?? [680, 852];
      frag.appendChild(
        svgEl("circle", {
          cx: rtx,
          cy: rty,
          r: 20,
          fill: "rgba(148,163,184,0.06)",
          stroke: "rgba(148,163,184,0.55)",
          "stroke-width": 1.6,
          "stroke-dasharray": "5 4",
          "pointer-events": "none",
        })
      );
    }
  }

  function renderLanduse(blocks) {
    const landuseBar = document.getElementById("landuse-bar");
    const landuseLegend = document.getElementById("landuse-legend");
    const landusePhase = document.getElementById("landuse-phase");
    if (!landuseBar || !landuseLegend) return;
    const areaByGroup = new Map();
    for (const block of blocks) {
      const groupId = zoneGroupOf(block.zoneType).id;
      areaByGroup.set(groupId, (areaByGroup.get(groupId) || 0) + areaOf(block));
    }
    const rows = ZONE_GROUPS.map((group) => ({ ...group, area: areaByGroup.get(group.id) || 0 }));
    const total = rows.reduce((sum, row) => sum + row.area, 0);
    const activeRows = rows.filter((row) => row.area > 0);
    if (landusePhase) landusePhase.textContent = (data.phases.find((p) => p.id === ctx.phase()) || {}).code || "";
    if (total <= 0) {
      const barHtml = "";
      const legendHtml = `<div class="landuse-empty">当前阶段暂无可见街区</div>`;
      if (landuseBar.innerHTML !== barHtml) landuseBar.innerHTML = barHtml;
      if (landuseLegend.innerHTML !== legendHtml) landuseLegend.innerHTML = legendHtml;
      return;
    }
    const barHtml = activeRows
      .map((row) => {
        const pct = (row.area / total) * 100;
        return `<span style="width:${pct.toFixed(2)}%;background:${escapeHtml(row.color)}" title="${escapeHtml(row.label)} ${pct.toFixed(1)}%"></span>`;
      })
      .join("");
    const legendHtml = activeRows
      .map((row) => {
        const pct = (row.area / total) * 100;
        return `<div class="landuse-row"><span class="landuse-key" style="--c:${escapeHtml(row.color)}"></span><b>${escapeHtml(row.label)}</b><span>${pct.toFixed(0)}%</span></div>`;
      })
      .join("");
    // 同一个签名守卫：只有面积构成变了才重写，避免每次 render 都触发侧栏重排。
    if (landuseBar.innerHTML !== barHtml) landuseBar.innerHTML = barHtml;
    if (landuseLegend.innerHTML !== legendHtml) landuseLegend.innerHTML = legendHtml;
  }

  function drawEditing(frag) {
    if (ctx.tool() !== "edit") return;
    const selection = ctx.selection();
    if (!selection || selection.kind !== "block") return;
    const obj = data.blocks.find((b) => b.id === selection.id);
    if (!obj) return;
    if (obj.coords.length >= 3) {
      for (let i = 0; i < obj.coords.length; i++) {
        const a = obj.coords[i];
        const b = obj.coords[(i + 1) % obj.coords.length];
        const mx = (a[0] + b[0]) / 2;
        const my = (a[1] + b[1]) / 2;
        const mh = svgEl("circle", { cx: mx, cy: my, r: 4.2, class: "mid-handle" });
        mh.onmousedown = (e) => {
          e.stopPropagation();
          pushUndo();
          markGeometryDirty();
          obj.coords.splice(i + 1, 0, [Math.round(mx), Math.round(my)]);
          save();
          ctx.requestRender();
        };
        frag.appendChild(mh);
      }
    }
    obj.coords.forEach((pt, idx) => {
      const h = svgEl("circle", { cx: pt[0], cy: pt[1], r: 5.8, class: "vertex-handle" });
      h.onmousedown = (e) => {
        if (e.button === 2) {
          e.preventDefault();
          e.stopPropagation();
          if (obj.coords.length > 3) {
            pushUndo();
            markGeometryDirty();
            obj.coords.splice(idx, 1);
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
          markGeometryDirty();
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

  /** Block selection accent (facility accents live in the site layer). */
  function decorateSelection(extra) {
    const selection = ctx.selection();
    if (!selection || selection.kind !== "block") {
      ctx.svg.querySelectorAll(".layer-zoning .feat-shape.is-selected").forEach((el) => el.classList.remove("is-selected"));
      syncZoningDim();
      return false;
    }
    const obj = data.blocks.find((b) => b.id === selection.id);
    if (!obj) return false;
    // 色块被“用地色块”勾选或用地类型开关收掉时，不再追加填充 / 描边 / 名牌。
    if (!drawnBlockIds.has(obj.id)) return false;
    // 色块是一个批量 innerHTML 建出来的组，按 id 单查比维护 684 条引用便宜。
    blockGroup?.querySelectorAll(`[data-zone-id="${obj.id}"]`).forEach((el) => el.classList.add("is-selected"));
    const meta = ztMap[obj.zoneType] || { color: obj.color };
    const isNew = ctx.phase() > 1 && obj.phase === ctx.phase();
    const underlay = ctx.svg.querySelector(".selection-underlay");
    underlay?.appendChild(
      svgEl("polygon", {
        points: pointsOf(obj),
        fill: zoneColor(obj.zoneType, meta.color),
        "fill-opacity": isNew ? 0.76 : 0.63,
        stroke: "#ffffff",
        "stroke-width": 3.2,
        "stroke-linejoin": "round",
      })
    );
    extra.appendChild(
      svgEl("polygon", {
        points: pointsOf(obj),
        fill: "none",
        stroke: "#ff8a5c",
        "stroke-width": 6,
        "stroke-linejoin": "round",
        opacity: 0.9,
      })
    );
    const [cx, cy] = centroidOf(obj);
    appendSelectionTag(extra, `${obj.name} · P${obj.phase}`, cx, cy, {
      bounds: ctx.camera.visibleBounds(14),
      zoom: ctx.camera.zoom,
    });
    syncZoningDim();
    return true;
  }

  // ---- inspector ---------------------------------------------------------

  function selectedObject() {
    const selection = ctx.selection();
    if (!selection) return null;
    if (selection.kind === "block") return data.blocks.find((b) => b.id === selection.id) || null;
    if (selection.kind === "facility") return data.facilities.find((f) => f.id === selection.id) || null;
    return null;
  }

  function renderInspector() {
    const selection = ctx.selection();
    const kind = selection?.kind === "block" ? "block" : selection?.kind === "facility" ? "fac" : null;
    const obj = selectedObject();
    const form = document.getElementById("z-insp-form");
    if (form) form.style.display = obj ? "block" : "none";
    if (!obj) return;
    document.getElementById("zf-name").value = obj.name || "";
    document.getElementById("zf-short").value = obj.shortName || "";
    document.getElementById("zf-phase").value = obj.phase;
    const statusRow = document.getElementById("zf-planning-status");
    const status = [obj.planningStatus, obj.accessStatus, obj.retirePhase && "P" + obj.retirePhase + " 退出"]
      .filter(Boolean)
      .join(" · ");
    if (statusRow) {
      statusRow.hidden = !status;
      statusRow.textContent = status;
    }
    document.getElementById("zf-notes").value = obj.notes || "";
    document.getElementById("zwrap-zt").style.display = kind === "block" ? "flex" : "none";
    document.getElementById("zwrap-fl").style.display = kind === "fac" ? "flex" : "none";
    if (kind === "block") document.getElementById("zf-zt").value = obj.zoneType;
    else document.getElementById("zf-fl").value = obj.layer;
  }

  // ---- sidebar controls ---------------------------------------------------

  function bindZoneSpotlight(el, zoneId) {
    el.addEventListener("mouseenter", () => {
      hoverZone = zoneId;
      hoverFac = null;
      applySpotlight();
    });
    el.addEventListener("mouseleave", () => {
      if (hoverZone === zoneId) {
        hoverZone = null;
        applySpotlight();
      }
    });
    const input = el.querySelector("input");
    if (input) {
      input.addEventListener("focus", () => {
        hoverZone = zoneId;
        hoverFac = null;
        applySpotlight();
      });
      input.addEventListener("blur", () => {
        if (hoverZone === zoneId) {
          hoverZone = null;
          applySpotlight();
        }
      });
    }
  }

  function bindFacilitySpotlight(el, layerId) {
    el.addEventListener("mouseenter", () => {
      hoverFac = layerId;
      hoverZone = null;
      applySpotlight();
    });
    el.addEventListener("mouseleave", () => {
      if (hoverFac === layerId) {
        hoverFac = null;
        applySpotlight();
      }
    });
    const input = el.querySelector("input");
    if (input) {
      input.addEventListener("focus", () => {
        hoverFac = layerId;
        hoverZone = null;
        applySpotlight();
      });
      input.addEventListener("blur", () => {
        if (hoverFac === layerId) {
          hoverFac = null;
          applySpotlight();
        }
      });
    }
  }

  function buildControls() {
    const zc = document.getElementById("zone-controls");
    const fZt = document.getElementById("zf-zt");
    const zoneTypeCountEl = document.getElementById("zone-type-count");
    if (zoneTypeCountEl) zoneTypeCountEl.textContent = String(data.zoneTypes.length);
    const facTotalCountEl = document.getElementById("fac-total-count");
    if (facTotalCountEl) facTotalCountEl.textContent = String(data.facilities.length);

    const zoneBlockCounts = new Map();
    data.blocks.forEach((b) => zoneBlockCounts.set(b.zoneType, (zoneBlockCounts.get(b.zoneType) || 0) + 1));

    data.zoneTypes.forEach((z) => {
      const opt = document.createElement("option");
      opt.value = z.id;
      opt.textContent = z.name;
      fZt.appendChild(opt);
    });
    const appendRow = (z) => {
      const lbl = document.createElement("label");
      lbl.className = "zone-row";
      lbl.dataset.zoneType = z.id;
      lbl.title = `${z.name} · ${zoneBlockCounts.get(z.id) || 0} 块 · 悬停高亮`;
      lbl.innerHTML = `<input type="checkbox" id="chk_z_${escapeHtml(z.id)}" checked/><span class="swatch" style="background:${escapeHtml(zoneColor(z.id, z.color))}"></span><span class="zone-name" title="${escapeHtml(z.name)}">${escapeHtml(z.name)}</span><b class="row-count">${zoneBlockCounts.get(z.id) || 0}</b>`;
      lbl.querySelector("input").onchange = (e) => {
        state.visZones[z.id] = e.target.checked;
        ctx.requestRender();
      };
      bindZoneSpotlight(lbl, z.id);
      zc.appendChild(lbl);
    };
    ZONE_SECTIONS.forEach((section) => {
      const types = data.zoneTypes.filter((z) => section.match.test(z.id));
      if (!types.length) return;
      const heading = document.createElement("div");
      heading.className = "zone-group-title";
      const blockCount = data.blocks.filter((b) => section.match.test(b.zoneType)).length;
      heading.innerHTML = `<span>${escapeHtml(section.label)}</span><b>${types.length} 类 · ${blockCount} 块</b>`;
      zc.appendChild(heading);
      types.forEach(appendRow);
    });
    data.zoneTypes.filter((z) => !ZONE_SECTIONS.some((section) => section.match.test(z.id))).forEach(appendRow);
    const allZones = document.getElementById("btn-all-zones");
    if (allZones) {
      allZones.onclick = () => {
        const allOn = data.zoneTypes.every((z) => state.visZones[z.id]);
        data.zoneTypes.forEach((z) => {
          state.visZones[z.id] = !allOn;
          document.getElementById("chk_z_" + z.id).checked = !allOn;
        });
        ctx.requestRender();
      };
    }

    const fc = document.getElementById("fac-controls");
    const fFl = document.getElementById("zf-fl");
    const facilityCounts = new Map();
    data.facilities.forEach((f) => facilityCounts.set(f.layer, (facilityCounts.get(f.layer) || 0) + 1));
    data.facilityLayers.forEach((fl) => {
      const count = facilityCounts.get(fl.id) || 0;
      const lbl = document.createElement("label");
      lbl.className = "zone-row fac-row";
      lbl.dataset.facLayer = fl.id;
      lbl.title = `${fl.name} · ${count} 处 · 悬停高亮`;
      lbl.innerHTML = `<input type="checkbox" id="chk_f_${escapeHtml(fl.id)}" checked/><span class="swatch fac-swatch" style="background:${escapeHtml(facilityColor(fl.id))}"></span><span class="zone-name" title="${escapeHtml(fl.name)}">${escapeHtml(FACILITY_SHORT[fl.id] || fl.name)}</span><b class="row-count">${count}</b>`;
      lbl.querySelector("input").onchange = (e) => {
        state.visFac[fl.id] = e.target.checked;
        ctx.requestRender();
      };
      bindFacilitySpotlight(lbl, fl.id);
      fc.appendChild(lbl);
      const opt = document.createElement("option");
      opt.value = fl.id;
      opt.textContent = fl.name;
      fFl.appendChild(opt);
    });
    const allFac = document.getElementById("btn-all-fac");
    if (allFac) {
      allFac.onclick = () => {
        const allOn = data.facilityLayers.every((f) => state.visFac[f.id]);
        data.facilityLayers.forEach((f) => {
          state.visFac[f.id] = !allOn;
          document.getElementById("chk_f_" + f.id).checked = !allOn;
        });
        ctx.requestRender();
      };
    }
  }

  // ---- mutations ----------------------------------------------------------

  function pushUndo() {
    ensureMutable();
    state.undoStack.push(JSON.stringify(data));
    if (state.undoStack.length > 25) state.undoStack.shift();
  }

  function save() {
    const result = saveDraft("zoning", data, ctx.contentHash, ctx.store.baseZoning);
    if (result.ok) markDraftSaved(saveStatus(), result.savedAt);
    else markDraftSaveFailed(saveStatus(), result.error || "本地存储写入失败");
    ctx.bumpDataVersion();
    return result.ok;
  }

  function setData(next) {
    data = next;
    ctx.store.zoning = next;
    ctx.bumpDataVersion();
  }

  function undo() {
    if (!state.undoStack.length) return;
    setData(JSON.parse(state.undoStack.pop()));
    ctx.setSelection(null);
    save();
    ctx.requestRender();
  }

  function updateSelectedFromForm() {
    ensureMutable();
    const obj = selectedObject();
    if (!obj) return;
    pushUndo();
    obj.name = document.getElementById("zf-name").value;
    obj.shortName = document.getElementById("zf-short").value;
    obj.phase = parseInt(document.getElementById("zf-phase").value, 10);
    obj.notes = document.getElementById("zf-notes").value;
    if (ctx.selection()?.kind === "block") {
      obj.zoneType = document.getElementById("zf-zt").value;
      obj.color = zoneColor(obj.zoneType, ztMap[obj.zoneType]?.color);
    } else {
      obj.layer = document.getElementById("zf-fl").value;
    }
    save();
    ctx.requestRender();
  }

  function deleteSelected() {
    ensureMutable();
    const selection = ctx.selection();
    if (!selection) return;
    if (selection.kind === "block") data.blocks = data.blocks.filter((b) => b.id !== selection.id);
    else if (selection.kind === "facility") data.facilities = data.facilities.filter((f) => f.id !== selection.id);
    else return;
    pushUndo();
    ctx.setSelection(null);
    ctx.syncSelectionUrl();
    save();
    ctx.requestRender();
  }

  function addFacility(pt) {
    ensureMutable();
    pushUndo();
    const id = "FAC_NEW_" + Math.floor(Math.random() * 900 + 100);
    data.facilities.push({
      id,
      name: "新增公共设施",
      shortName: "新设施",
      layer: "fac_edu",
      phase: ctx.phase(),
      color: "#38bdf8",
      notes: "手动新增公共服务设施点位。",
      coords: [pt],
    });
    save();
    ctx.setSelection({ kind: "facility", id });
    ctx.syncSelectionUrl();
    ctx.setTool("edit");
    ctx.requestRender();
  }

  function resetToBase() {
    clearDraft("zoning");
    markDraftReset(saveStatus());
    setData(ctx.cloneBaseZoning());
    ctx.setSelection(null);
    ctx.syncSelectionUrl();
    ctx.requestRender();
  }

  // ---- search -------------------------------------------------------------

  function searchEntries(query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return [];
    return data.blocks
      .filter(
        (b) =>
          b.id.toLowerCase().includes(q) ||
          String(b.name).toLowerCase().includes(q) ||
          String(b.notes).toLowerCase().includes(q) ||
          String(ztMap[b.zoneType]?.name || "").toLowerCase().includes(q)
      )
      .slice(0, 6)
      .map((b) => ({ kind: "block", id: b.id, name: b.name, meta: `${b.id} · 街区 · P${b.phase}` }));
  }

  function selectEntry(entry) {
    const block = data.blocks.find((b) => b.id === entry.id);
    if (!block) return;
    if (block.phase > ctx.phase() || (block.retirePhase && block.retirePhase <= ctx.phase())) ctx.setPhase(block.phase);
    state.visZones[block.zoneType] = true;
    const chk = document.getElementById("chk_z_" + block.zoneType);
    if (chk) chk.checked = true;
    ctx.setSelection({ kind: "block", id: block.id });
    const [cx, cy] = centroidOf(block);
    ctx.focusBox(cx - 170, cy - 120, cx + 170, cy + 120);
    ctx.syncSelectionUrl();
    ctx.requestRender();
  }

  function buildViewSheet() {
    const blocks = visibleBlocks();
    const facs = data.facilities.filter((f) => state.visFac[f.layer] && activeAt(f, ctx.phase()));
    const pObj = data.phases.find((p) => p.id === ctx.phase());
    return {
      title: "宣彤市 · 区域设施",
      subtitle: `${pObj.code} ${pObj.label || pObj.name} · 当前视口`,
      svg: ctx.svg,
      camera: ctx.camera,
      baseImage: document.getElementById("img-master"),
      legend: ZONE_GROUPS.filter((group) => group.id !== "other").map((group) => ({ label: group.label, color: group.color })),
      footerRight: `${blocks.length} 街区 · ${facs.length} 设施`,
      baseName: "xuantong-zoning-view",
      statusEl: saveStatus(),
    };
  }

  return {
    state,
    getData: () => data,
    setData,
    setOpacity(value) {
      state.op = value;
    },
    labelsVisible: () => true,
    labelMode: () => labelMode,
    setLabelMode,
    nextLabelMode,
    updateLabelModeReadout,
    drawBlocks,
    drawOverlays,
    blockPaints,
    drawEditing,
    decorateSelection,
    renderInspector,
    renderLanduse,
    syncZoningDim,
    applySpotlight,
    buildControls,
    resetVisibility() {
      data.zoneTypes.forEach((z) => {
        state.visZones[z.id] = true;
        const chk = document.getElementById("chk_z_" + z.id);
        if (chk) chk.checked = true;
      });
      data.facilityLayers.forEach((f) => {
        state.visFac[f.id] = true;
        const chk = document.getElementById("chk_f_" + f.id);
        if (chk) chk.checked = true;
      });
    },
    pushUndo,
    ensureMutable,
    save,
    undo,
    deleteSelected,
    addFacility,
    resetToBase,
    updateSelectedFromForm,
    searchEntries,
    selectEntry,
    buildViewSheet,
    visibleBlocks,
    centroidOf,
    pointsOf,
    areaOf,
    markGeometryDirty,
    /** 当前帧登记的可拾取街区。 */
    pickables: () => pickableBlocks,
    isBlockDrawn: (id) => drawnBlockIds.has(id),
    /** canvas 模式几何 hover 的 tooltip 与聚光状态（见 main.ts）。 */
    blockTooltipHtml,
    blockOf: (id) => blockById.get(id) || data.blocks.find((b) => b.id === id) || null,
    zoningDimmed,
    spotlightZone: () => hoverZone,
    dPathOf: (block) => geomOf(block).d,
    /** 重新打开某一类用地（"重新打开并选中"用）。 */
    setZoneTypeVisible(zoneType, on) {
      if (!(zoneType in state.visZones)) return false;
      state.visZones[zoneType] = !!on;
      const chk = document.getElementById("chk_z_" + zoneType);
      if (chk) chk.checked = !!on;
      return true;
    },
    setFacilityLayerVisible(layerId, on) {
      if (!(layerId in state.visFac)) return false;
      state.visFac[layerId] = !!on;
      const chk = document.getElementById("chk_f_" + layerId);
      if (chk) chk.checked = !!on;
      return true;
    },
    clearHover() {
      hoverZone = null;
      hoverFac = null;
    },
  };
}