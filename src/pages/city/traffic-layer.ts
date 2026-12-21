// @ts-nocheck — 待迁移：这几个大模块还没接回类型检查，迁移方案见 docs/TYPECHECK.md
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
import { smoothPolyline, smoothPointsAttr } from "../../shared/curve";
import { appendPriorityLabels, appendSelectionTag } from "../../shared/labels";
import type { LabelCandidate } from "../../shared/labels";
import { shortPhaseName } from "../../shared/shell";
import { clearDraft, saveDraft } from "../../shared/storage";
import { markDraftReset, markDraftSaved, markDraftSaveFailed } from "../../shared/draftUi";
import trafficPalette from "../../shared/traffic-palette.json";
import { MODE_PRESETS, drawnNow, isSkeletonContext } from "./layers";
import { planRoadLink } from "./observed-layer";
import { LINE_TOL_PX, PICK_PRIORITY, POINT_TOL_PX, pickPriorityOf } from "./pick";

const METRO_LINE_ORDER = ["M1", "M2", "M3", "M4"];

/* ── 路名注记配额 ──────────────────────────────────────────────
 * 480 段路各自贴一次名字，全景下就是一层字盖住线网：同一条走廊被拆成 4 段
 * "S2 西津疏港高速"、一条 17 段的坊路四个角各贴一次。这里做两件事：
 *   1. 一帧里一个路名只贴一次，留覆盖最长的那段——路名跟着最完整的一段走，
 *      不跟着被切碎的那段走；平移/缩放后重算，名字会跟到视野里最长的那段；
 *   2. 全景（< ROAD_LABEL_FULL_VIEW_ZOOM）先只贴主干道及以上，支道名留给
 *      放大后的尺度（那时它们才真的分得开）。
 * 选中项的标签不参与这两条，永远贴出来。
 */
const ROAD_LABEL_FULL_VIEW_ZOOM = 0.62;
const ROAD_LABEL_FULL_VIEW_MIN_PRIORITY = 60;

function polylineSpan(coords: Array<[number, number]>): number {
  let total = 0;
  for (let i = 1; i < coords.length; i += 1) {
    total += Math.hypot(coords[i][0] - coords[i - 1][0], coords[i][1] - coords[i - 1][1]);
  }
  return total;
}

/** 把一条走廊的重复注记收成一条，并按缩放分级后交给碰撞求解器。 */
function pushRoadLabels(
  out: LabelCandidate[],
  cands: Array<{ cand: LabelCandidate; span: number }>,
  zoom: number
): void {
  const minPriority = zoom < ROAD_LABEL_FULL_VIEW_ZOOM ? ROAD_LABEL_FULL_VIEW_MIN_PRIORITY : 0;
  const placed: LabelCandidate[] = [];
  const seen = new Set<string>();
  const ordered = cands.slice().sort((a, b) => {
    if (b.cand.priority !== a.cand.priority) return b.cand.priority - a.cand.priority;
    if (b.span !== a.span) return b.span - a.span;
    return a.cand.y - b.cand.y;
  });
  for (const item of ordered) {
    const { cand } = item;
    if (cand.priority < minPriority) continue;
    if (seen.has(cand.text)) continue;
    seen.add(cand.text);
    placed.push(cand);
  }
  for (const cand of placed) out.push(cand);
}
const IC_GLYPH_COLORS = {
  turbine: "#f97316",
  trumpet: "#fbbf24",
  ddi: "#38bdf8",
  spui: "#a78bfa",
  directional_y: "#34d399",
  roundabout_asym: "#f472b6",
  elevated_ramp: "#fb7185",
};
const IC_TYPE_LABELS = {
  turbine: "涡轮",
  trumpet: "喇叭",
  ddi: "DDI",
  spui: "SPUI",
  directional_y: "定向 Y",
  roundabout_asym: "环岛",
  elevated_ramp: "平行匝道",
};
/**
 * 道路上的 `shoreType` 说的是「这条路沿岸这一段怎么处理」，不是「这条路是不是堤岸」。
 * `linkedShoreId` / `linkedRoadId` 只记录陆侧退线接驳关系。
 */
const SHORE_TYPE_TEXT = {
  quay: "本路沿岸段按硬质堤岸施工。",
  natural: "本路按退线处理，沿岸保留自然岸坡（零堤岸）。",
  mixed: "本路只在码头口等必要收边处铺短段堤岸，其余接回自然缓坡。",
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
  /**
   * 这一帧的线/点要素整批用字符串建（见 draw()）。`featureLayer` 是它们所在的
   * `<g>`，`featureById` / `shapeMeta` 供鼠标委托与选中态装饰回查。
   */
  let featureLayer = null;
  const featureById = new Map();
  const shapeMeta = new Map();
  /**
   * 几何拾取的登记表：这一帧真正画出来的要素/岸段。
   * 拾取只认这里登记的对象，所以模式、图层勾选、阶段、骨架读法、共线绿道让位
   * 这些规则全都在 draw() 里生效一次，不会在拾取里再写一套。
   */
  let pickableFeatures = [];
  /** 这一帧实际画出的公交 / 电车细点数（canvas 模式下没有 DOM 节点，smoke 用）。 */
  let stopDotCount = 0;
  let pickableShores = [];
  /** 这一帧画过的 id（含骨架底纹），用来判断"选中项是否已被收起"。 */
  const drawnFeatureIds = new Set();
  const drawnShoreIds = new Set();
  /** 上一帧因为与岸线共线而被让位的滨水绿道数量（写进岸线图例说明）。 */
  let mergedShoreGreenways = 0;
  /** 图例内容签名：没变化就不重写 DOM，避免每次 render 都触发侧栏重排。 */
  let lastShoreLegendHtml = "";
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

  /** 骨架读法里的底纹细类：唯一真值在 layers.ts（压暗 / 标签 / 拾取三处共用一份）。 */
  function isContextFeature(f) {
    return isSkeletonContext(f.subType);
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

  const orderOf = (f) =>
    f.type === "point" ? (f.subType === "road_interchange" ? 105 : 99) : subMap[f.subType]?.order ?? 10;

  /** 某阶段可见的线/点要素（draw 与位图预热共用，同一真值来源）。 */
  function visibleFeatsFor(phase, groups, mode, ignoreCartoLinks = false) {
    const activeIds = ctx.index().trafficToSite;
    // 勾选 + 模式排除 + 阶段读法：和站点层、地铁圆环共用 drawnNow()，不会出现“线关了站还在”。
    const drawCtx = { groups, visSub: state.visSub, mode, phase, phaseOnly: state.phaseOnly };
    const feats = [];
    for (const f of data.features) {
      if (activeIds.has(f.id)) continue; // drawn once by the site layer
      if (!drawnNow(f, drawCtx)) continue;
      if (!ignoreCartoLinks) {
        // Carto 现状统一（.plan/reports/CARTO_UNITY.md）：整条已建的路由实建观测层按原始折点只画一次，
        // 规划层不再重复画一条平滑副本；部分重合的只保留快照没覆盖到的余段。
        // 提案对比（ignoreCartoLinks）不套用这份当前 content 的链接：两边都是规划稿。
        const link = planRoadLink(f.id);
        if (link && link.state === "built") continue;
        if (link && link.state === "partial" && Array.isArray(link.residual) && link.residual.length) {
          for (const part of link.residual) if (part.length >= 2) feats.push({ ...f, coords: part });
          continue;
        }
      }
      feats.push(f);
    }
    feats.sort((a, b) => orderOf(a) - orderOf(b));
    return feats;
  }

  /** 单要素的画笔决策（样式真值：draw 与 warmPaints 共用）。 */
  function paintForFeature(f) {
    const meta = subMap[f.subType] || { width: 3, color: f.color };
    const glowReserve = state.highlightReserve && isReservedFeature(f);
    const isShoreLinked = !!(f.linkedShoreId || f.shoreType);
    const strokeColor = featureColor(f, meta.color);
    const strokeW = glowReserve ? meta.width + 1.4 : meta.width;
    // 都市高架双层共线：上层快速路主线，下层暖灰浅金辅道路基（比桥廓更宽）。
    const elevated = f.style === "elevated";
    const outlineCond = elevated || f.style === "bridge" || meta.id === "road_highway" || meta.id === "air_runway";
    return {
      meta,
      glowReserve,
      isShoreLinked,
      strokeColor,
      strokeW,
      dash: trafficDash(f, meta),
      outlineCond,
      outlineColor: elevated ? "#facc15" : "#0f172a",
      outlineWidth: elevated ? strokeW + 5.6 : strokeW + 2.8,
    };
  }

  function visibleShorelinesFor(phase) {
    return (data.shorelines || []).filter((s) => s.phase <= phase && phase < (s.retirePhase ?? Infinity));
  }
  function visibleShorelinesNow() {
    return visibleShorelinesFor(ctx.phase());
  }

  /**
   * 滨水绿道和岸线画的是同一条水边线，但绿道通常沿退线平行后退（视觉上 5–15px）。
   * 岸线按需打开时，先算出"与岸线并行"的绿道（≥55% 顶点落在任一岸线线段
   * 14px 内），draw() 里让它们让位，避免同一条水边线画两遍。
   * 用 24px 网格存岸线线段做邻域查询，单帧 79 段岸线 / 24 条绿道 < 1ms。
   */
  function collinearShoreGreenways(shorelines) {
    const CELL = 24;
    const RADIUS = 14;
    const NEAR_RATIO = 0.55;
    const grid = new Map();
    const addSegment = (ax, ay, bx, by) => {
      const x0 = Math.floor((Math.min(ax, bx) - RADIUS) / CELL);
      const x1 = Math.floor((Math.max(ax, bx) + RADIUS) / CELL);
      const y0 = Math.floor((Math.min(ay, by) - RADIUS) / CELL);
      const y1 = Math.floor((Math.max(ay, by) + RADIUS) / CELL);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cy = y0; cy <= y1; cy++) {
          const key = `${cx},${cy}`;
          const bucket = grid.get(key);
          if (bucket) bucket.push(ax, ay, bx, by);
          else grid.set(key, [ax, ay, bx, by]);
        }
      }
    };
    for (const s of shorelines) {
      const coords = s.coords || [];
      for (let i = 0; i < coords.length - 1; i++) addSegment(coords[i][0], coords[i][1], coords[i + 1][0], coords[i + 1][1]);
    }
    if (!grid.size) return null;
    const nearShore = (x, y) => {
      const bucket = grid.get(`${Math.floor(x / CELL)},${Math.floor(y / CELL)}`);
      if (!bucket) return false;
      for (let i = 0; i < bucket.length; i += 4) {
        const ax = bucket[i];
        const ay = bucket[i + 1];
        const dx = bucket[i + 2] - ax;
        const dy = bucket[i + 3] - ay;
        const len2 = dx * dx + dy * dy;
        let t = len2 ? ((x - ax) * dx + (y - ay) * dy) / len2 : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const px = ax + t * dx - x;
        const py = ay + t * dy - y;
        if (px * px + py * py <= RADIUS * RADIUS) return true;
      }
      return false;
    };
    const merged = new Set();
    for (const f of data.features) {
      if (f.subType !== "road_greenway" || f.type !== "polyline") continue;
      const coords = f.coords || [];
      if (coords.length < 2) continue;
      let near = 0;
      for (const [x, y] of coords) if (nearShore(x, y)) near++;
      if (near / coords.length >= NEAR_RATIO) merged.add(f.id);
    }
    return merged.size ? merged : null;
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
    if (!id) {
      if (ctx.canvasMode()) clearLinkedHoverGlow();
      return;
    }
    if (ctx.canvasMode()) {
      // 线/点在位图里没有 DOM 节点：linked 高亮走 SVG 克隆层；glyph 有 DOM 走原路径。
      const f = data.features.find((x) => x.id === id);
      const isLineDot = f && ((f.type === "polyline" && f.coords?.length > 1) || (f.type === "point" && f.subType !== "road_interchange"));
      if (on && isLineDot) {
        const g = ensureLinkedHoverGlow();
        if (f.type === "polyline") {
          const meta = subMap[f.subType] || { width: 3 };
          const dash = trafficDash(f, meta);
          const stroke = featureColor(f, meta.color);
          g.innerHTML = `<polyline points="${smoothPointsAttr(f.coords || [])}" fill="none" stroke="${stroke}" stroke-width="${meta.width}"${dash ? ` stroke-dasharray="${dash}"` : ""} stroke-linecap="round" stroke-linejoin="round" class="feat-shape is-hover-linked" />`;
        } else {
          const [px, py] = f.coords[0];
          g.innerHTML = `<circle cx="${px}" cy="${py}" r="8" fill="${featureColor(f, metaFallback(f))}" stroke="#ffffff" stroke-width="2.5" class="feat-shape is-hover-linked" />`;
        }
        return;
      }
      clearLinkedHoverGlow();
      const el = ctx.svg.querySelector(`[data-feature-id="${id}"]`);
      if (el) el.classList.toggle("is-hover-linked", on);
      return;
    }
    ctx.svg.querySelectorAll(`[data-feature-id="${id}"]`).forEach((el) => el.classList.toggle("is-hover-linked", on));
  }

  function metaFallback(f) {
    return subMap[f.subType]?.color || f.color;
  }

  function ensureLinkedHoverGlow() {
    let g = ctx.svg.querySelector("#hover-linked");
    if (!g) {
      g = svgEl("g", { id: "hover-linked", "pointer-events": "none" });
      ctx.svg.appendChild(g);
    }
    return g;
  }

  function clearLinkedHoverGlow() {
    ctx.svg.querySelector("#hover-linked")?.remove();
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

  /**
   * 岸线图例：4 类做法 + 一个按区段分组的下拉定位。
   * 之前把当前阶段所有岸段平铺成 chip（78 个按钮），HUD 会盖住三分之一地图；
   * 现在默认只有分类行和一行下拉，要定位某一段时从下拉里选。
   */
  function renderShoreLegend(visible, mergedCount) {
    const countEl = document.getElementById("shore-legend-count");
    const body = document.getElementById("shore-legend-body");
    if (!body) return;
    if (countEl) countEl.textContent = String(visible.length);
    const noteHtml = `<div class="shore-legend-note">${escapeHtml(UI.copy?.shoreLegendNote || "短齿表示挡土墙或码头泊位；点岸段查看退线、堤岸和陆侧道路。")}${
      mergedCount ? `<br />已隐藏 ${mergedCount} 条与岸线共线的滨水绿道` : ""
    }</div>`;
    if (!visible.length) {
      const empty = `<div class="shore-legend-note">当前阶段还没有岸线</div>`;
      if (body.innerHTML !== empty) body.innerHTML = empty;
      return;
    }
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
    const rows = ids
      .map((id) => {
        const m = classes[id] || shoreMeta({ shoreClass: id, elevationM: "—" });
        const count = counts[id] ? ` · ${counts[id]} 段` : "";
        const tip = `${m.name}${m.short && m.short !== m.name ? `（${m.short}）` : ""}：${m.cs2Build || ""}`;
        return `<div class="shore-legend-row" title="${escapeHtml(tip)}"><span class="shore-legend-key" style="--c:${escapeHtml(m.color)}"></span><b>${escapeHtml(m.name)}</b><span>${escapeHtml(String(m.elevationM))} m${count}</span></div>`;
      })
      .join("");
    const zones = [...new Set(visible.map((s) => s.zone))].sort();
    const options = zones
      .map((zone) => {
        const list = visible.filter((s) => s.zone === zone);
        return `<optgroup label="${escapeHtml(zone)} · ${list.length} 段">${list
          .map((s) => {
            const label = s.name.length > 20 ? s.name.slice(0, 20) + "…" : s.name;
            return `<option value="${escapeHtml(s.id)}">${escapeHtml(label)}</option>`;
          })
          .join("")}</optgroup>`;
      })
      .join("");
    const html =
      rows +
      `<div class="shore-jump-row"><label for="shore-jump">岸段定位</label><select id="shore-jump" aria-label="按区段定位岸线"><option value="">选择岸段…</option>${options}</select></div>` +
      noteHtml;
    // The legend only changes with the visible shoreline set, not on every
    // render; writing it each pass also re-fires the rail MutationObserver.
    if (html !== lastShoreLegendHtml) {
      lastShoreLegendHtml = html;
      body.innerHTML = html;
      const jump = body.querySelector("#shore-jump");
      if (jump) {
        jump.onchange = () => {
          const id = jump.value;
          if (!id) return;
          const shore = visible.find((s) => s.id === id);
          const hadCorridor = !!state.corridorCode;
          ctx.setSelection({ kind: "shore", id });
          ctx.tooltip.style.display = "none";
          ctx.syncSelectionUrl();
          if (shore) focusShore(shore);
          if (hadCorridor) ctx.requestRender();
          else ctx.requestSelectionRefresh();
        };
      }
    }
    const jump = body.querySelector("#shore-jump");
    if (!jump) return;
    const current = selectedShoreId();
    if (current && visible.some((s) => s.id === current) && jump.value !== current) jump.value = current;
  }

  function drawReserveBadges(container, marks, occupied) {
    marks.forEach(({ x, y }) => {
      const rect = { x0: x - 17, y0: y - 8, x1: x + 17, y1: y + 8 };
      if (occupied && occupied.some((o) => !(rect.x1 <= o.x0 || rect.x0 >= o.x1 || rect.y1 <= o.y0 || rect.y0 >= o.y1))) return;
      if (occupied) occupied.push(rect);
      const g = svgEl("g", { class: "reserve-badge zoom-gated", "pointer-events": "none" });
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
      const g = svgEl("g", { class: "route-shield zoom-gated", "pointer-events": "none" });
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
        class: "route-shield metro-shield zoom-gated",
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
    } else if (type === "elevated_ramp") {
      // 高架主线横贯，两侧贴平行上下匝道，端部汇入主线。
      line(-s, 0, s, 0);
      line(-s * 0.7, -s * 0.6, s * 0.7, -s * 0.6);
      line(-s * 0.7, s * 0.6, s * 0.7, s * 0.6);
      line(s * 0.7, -s * 0.6, s, 0);
      line(-s, 0, -s * 0.7, s * 0.6);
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
      // 命中热区只留着 tooltip / 光标；选中统一走 main.ts 的几何拾取，
      // 否则 mousedown 会抢在 pointer 手势前面把平移吃掉。
      const hit = svgEl("polyline", { class: "shore-hit", points: pts, "stroke-width": Math.max(14, width + 9) });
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
      hit.onmousemove = hoverShore;
      hit.onmouseleave = leaveShore;
      grp.appendChild(hit);
      drawnShoreIds.add(s.id);
      pickableShores.push({
        kind: "shore",
        id: s.id,
        name: s.name,
        subType: s.shoreClass,
        typeLabel: meta.name,
        phase: s.phase,
        shape: "line",
        coords: s.coords,
        priority: PICK_PRIORITY.shore,
        tolPx: 10,
        selection: { kind: "shore", id: s.id },
        domAttr: "data-shore-id",
        domValue: s.id,
        color: meta.color,
      });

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
    const sink = opts.sink || null;
    lastSink = sink;
    if (sink) sink.layerAlpha.traffic = preset.trafficLayerOpacity * (contextOnly ? 0.72 : 1);
    trafficShapes = [];
    pickableFeatures = [];
    pickableShores = [];
    drawnFeatureIds.clear();
    drawnShoreIds.clear();
    shapesGroup = svgEl("g", {
      class: "layer-traffic",
      opacity: preset.trafficLayerOpacity * (contextOnly ? 0.72 : 1),
    });
    if (contextOnly) shapesGroup.style.pointerEvents = "none";
    // 用地模式只画色块 / 片区 / 设施：交通图层是压暗的上下文，不再冒路名和“预留”角标。
    const trafficLabels = !!opts.showLabels && !contextOnly;
    const visibleShorelines = opts.showShore ? visibleShorelinesNow() : [];
    // 岸线按需打开时，与岸线共线的滨水绿道不重复绘制（同一条水边线只留一套）。
    const mergedGreenways = opts.showShore ? collinearShoreGreenways(visibleShorelines) : null;
    mergedShoreGreenways = mergedGreenways ? mergedGreenways.size : 0;
    const selectedFeature = data.features.find((f) => f.id === selectedFeatureId());

    if (opts.showShore) renderShoreLayer(shapesGroup, visibleShorelines);

    const feats = opts.cartoRoads ?? visibleFeatsFor(phase, groups, mode, opts.ignoreCartoLinks === true);

    const currentShore = selectedShoreId();
    const reserveMarks = [];
    const labels = opts.labels;
    // 路名先收进候选，整层画完再统一去重 / 分级（见 pushRoadLabels）。
    const featureLabels: Array<{ cand: LabelCandidate; span: number }> = [];
    const interactive = !contextOnly;
    // 一批字符串建 DOM：1556 个节点里绝大部分是这些线/点，逐个
    // createElementNS + setAttribute 才是重建一次 12 ms 的主因。
    featureLayer = svgEl("g", { class: "feature-layer" });
    featureById.clear();
    shapeMeta.clear();
    hoveringFeatureId = null;
    const markup = [];
    const glyphNodes = [];

    feats.forEach((f) => {
      const sel = f.id === selectedFeatureId();
      // 共线绿道让位给岸线；被选中的那一条仍然画出来，方便核对/编辑。
      if (mergedGreenways && mergedGreenways.has(f.id) && !sel) return;
      drawnFeatureIds.add(f.id);
      const { meta, glowReserve, isShoreLinked, strokeColor, strokeW, dash, outlineCond, outlineColor, outlineWidth } = paintForFeature(f);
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
        // 舒缓曲线：控制点折线统一重采样为缓曲线，SVG 与 Canvas 位图共用同一份点。
        const smoothed = opts.cartoRoads ? f.coords : smoothPolyline(f.coords);
        const pts = smoothed.map((p) => p.join(",")).join(" ");
        if (sink) {
          sink.lines.push({
            coords: smoothed,
            stroke: strokeColor,
            width: strokeW,
            dash,
            outline: outlineCond ? outlineColor : null,
            outlineWidth,
            id: f.id,
            isContext: isContextFeature(f),
            isReserve: isReservedFeature(f),
            shoreLinked: isShoreLinked,
            corridorMatch,
            linkedShoreId: f.linkedShoreId || null,
          });
        } else {
          const featureAttr = featureAttrs(f);
          if (outlineCond) {
            markup.push(
              `<polyline points="${pts}" fill="none" stroke="${outlineColor}" stroke-width="${outlineWidth}" stroke-linecap="round" stroke-linejoin="round" />`
            );
          }
          markup.push(
            `<polyline points="${pts}" fill="none" stroke="${strokeColor}" stroke-width="${strokeW}"` +
              (dash ? ` stroke-dasharray="${dash}"` : "") +
              ` stroke-linecap="round" stroke-linejoin="round" class="${staticClass}"${featureAttr} />`
          );
        }
        featureById.set(f.id, f);
        shapeMeta.set(f.id, { kind: "line", stroke: strokeColor, width: strokeW });
        if (interactive) registerFeaturePick(f, strokeColor);

        if (
          trafficLabels &&
          !modeDim &&
          !dim &&
          f.subType !== "road_local" &&
          f.subType !== "road_alley" &&
          f.subType !== "road_greenway" &&
          f.subType !== "transit_metro" &&
          (!state.corridorCode || corridorMatch || sel)
        ) {
          const m = smoothed[Math.floor(smoothed.length / 2)];
          const cand: LabelCandidate = { x: m[0], y: m[1] - 8, text: displayLabel(f), cls: "feat-label", priority: labelPriority(f), force: sel };
          // 选中项永远贴；其余等这一层画完再统一配额。
          if (cand.force) labels.push(cand);
          else featureLabels.push({ cand, span: polylineSpan(f.coords) });
        }
        if (deferred && trafficLabels && !modeDim && !dim && (!state.corridorCode || corridorMatch)) {
          const m = smoothed[Math.floor(smoothed.length / 2)];
          reserveMarks.push({ x: m[0], y: m[1] + 18 });
        }
      } else if (f.type === "point" && f.subType === "road_interchange") {
        const [px, py] = f.coords[0];
        const sz = sel ? 14 : 11.5;
        // 立交符号是嵌套图形，单独建节点；它排在所有线/点之后（order 105），
        // 所以先插整批字符串、再把符号组 append 进去即可保序。
        const g = svgEl("g", { class: staticClass + " ic-glyph" + (glowReserve ? " ic-pulse" : "") });
        g.dataset.featureId = f.id;
        g.dataset.subType = f.subType;
        if (f.linkedShoreId) g.dataset.linkedShoreId = f.linkedShoreId;
        drawInterchangeGlyph(g, f, px, py, sz, sel);
        glyphNodes.push(g);
        featureById.set(f.id, f);
        shapeMeta.set(f.id, { kind: "glyph", stroke: "", width: 0 });
        if (interactive) registerFeaturePick(f, IC_GLYPH_COLORS[f.icType] || "#f97316");
        if (trafficLabels && !modeDim && !dim) {
          labels.push({ x: px, y: py - sz - 8, text: displayLabel(f), cls: "feat-label", priority: 100, force: sel });
        }
        if (deferred && trafficLabels && !modeDim && !dim) reserveMarks.push({ x: px, y: py + sz + 10 });
      } else if (f.type === "point") {
        const [px, py] = f.coords[0];
        const baseR = glowReserve ? 9.5 : 8;
        const stroke = glowReserve ? "#fde047" : "#fff";
        const fill = featureColor(f, meta.color);
        if (sink) {
          sink.dots.push({
            x: px,
            y: py,
            r: baseR,
            fill,
            stroke,
            strokeWidth: 2.5,
            id: f.id,
            isContext: isContextFeature(f),
            isReserve: isReservedFeature(f),
            shoreLinked: isShoreLinked,
            corridorMatch,
            linkedShoreId: f.linkedShoreId || null,
          });
        } else {
          markup.push(
            `<circle cx="${px}" cy="${py}" r="${baseR}" fill="${fill}" stroke="${stroke}" stroke-width="2.5"` +
              ` class="${staticClass}"${featureAttrs(f)} />`
          );
        }
        featureById.set(f.id, f);
        shapeMeta.set(f.id, { kind: "point", stroke, width: 2.5, r: baseR });
        if (interactive) registerFeaturePick(f, fill);
        if (trafficLabels && !modeDim && !dim) {
          labels.push({ x: px, y: py - 14, text: displayLabel(f), cls: "feat-label", priority: labelPriority(f), force: sel });
        }
        if (deferred && trafficLabels && !modeDim && !dim) reserveMarks.push({ x: px, y: py + 18 });
      }
    });

    pushRoadLabels(labels, featureLabels, ctx.camera?.zoom ?? 1);

    // 一批插入 + 符号组补在末尾；随后一次性建回 trafficShapes（选中态装饰用）。
    featureLayer.innerHTML = markup.join("");
    glyphNodes.forEach((g) => featureLayer.appendChild(g));
    shapesGroup.appendChild(featureLayer);
    trafficShapes = [];
    featureLayer.querySelectorAll("[data-feature-id]").forEach((el) => {
      const id = el.getAttribute("data-feature-id");
      const f = featureById.get(id);
      const meta = shapeMeta.get(id);
      if (f && meta) trafficShapes.push({ el, f, kind: meta.kind, stroke: meta.stroke, width: meta.width, r: meta.r });
    });
    bindFeatureHoverEvents(featureLayer);

    stopDotCount = 0;
    if (state.showStops && interactive) {
      const stopGroup = svgEl("g", { class: "all-stops-layer", "pointer-events": "none" });
      const stopMarkup = [];
      feats.forEach((f) => {
        // 地铁站由专用圆环图层绘制（常显），这里只补公交 / 电车细站。
        if (f.subType === "transit_metro") return;
        const list = f.stops || f.stations;
        if (!Array.isArray(list) || !list.length) return;
        const col = featureColor(f);
        list.forEach((st) => {
          // 只让位给“此刻真在画”的站点：整层收起后线网不该留下缺点空洞。
          if (ctx.stopBlockedBySite(st.at[0], st.at[1], phase)) return;
          stopDotCount += 1;
          if (sink) {
            sink.dots.push({
              x: st.at[0],
              y: st.at[1],
              r: 2.3,
              fill: "#ffffff",
              stroke: col,
              strokeWidth: 1.3,
              id: "",
              isContext: false,
              isReserve: false,
              shoreLinked: false,
              corridorMatch: false,
              linkedShoreId: null,
              plain: true,
            });
            return;
          }
          stopMarkup.push(
            `<circle cx="${st.at[0]}" cy="${st.at[1]}" r="2.3" fill="#ffffff" stroke="${col}" stroke-width="1.3" />`
          );
        });
      });
      if (!sink || stopMarkup.length) stopGroup.innerHTML = stopMarkup.join("");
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
      stopDots: stopDotCount,
      shoreCount: visibleShorelines.length,
      shorelines: visibleShorelines,
      shoreMergedGreenways: mergedShoreGreenways,
      layer: shapesGroup,
      occupied,
    };
  }

  /**
   * 登记一个可拾取要素。骨架读法下的底纹（is-context）也登记，只是优先级降到
   * PICK_PRIORITY.context：它明明还在屏幕上（0.16 底纹），却点不动是最差的交互。
   * 压暗负责"让骨架跳出来"，优先级负责"点骨架时不误选底纹"，两件事分开做。
   * 选中不再写在 mousedown 上——统一由 main.ts 的手势 + 几何拾取负责，
   * 否则"从线上按下拖动"会被 mousedown 抢走。
   */
  function registerFeaturePick(f, color) {
    const meta = subMap[f.subType];
    const isLine = f.type === "polyline";
    pickableFeatures.push({
      kind: "feature",
      id: f.id,
      name: f.name,
      subType: f.subType,
      typeLabel: meta?.shortName || meta?.name || f.subType,
      phase: f.phase,
      shape: isLine ? "line" : "point",
      coords: f.coords,
      priority: pickPriorityOf(f.subType, state.readMode === "skeleton" && isContextFeature(f)),
      tolPx: isLine ? LINE_TOL_PX : POINT_TOL_PX,
      selection: { kind: "feature", id: f.id },
      domAttr: "data-feature-id",
      domValue: f.id,
      color,
    });
  }

  /**
   * 线/点要素的 tooltip 与双击改用组级委托。以前每个节点挂 4 个闭包
   * （mouseenter/mousemove/mouseleave/dblclick），一次建场要多造 1500+ 个闭包，
   * 节点一多光 GC 就能吃掉几毫秒；现在一组一份监听。
   */
  let hoveringFeatureId = null;

  /**
   * 线/点要素的公共属性。`data-sub-type` / `data-metro-line` 是 smoke 与拾取回查
   * 依赖的约定（以前由 bindFeat 逐个 setAttribute，现在随 markup 一起发出）。
   */
  function featureAttrs(f) {
    let attrs = ` data-feature-id="${escapeHtml(f.id)}" data-sub-type="${escapeHtml(f.subType)}"`;
    if (f.subType === "transit_metro") attrs += ` data-metro-line="${escapeHtml(metroLineKey(f) || "INFRA")}"`;
    if (f.linkedShoreId) attrs += ` data-linked-shore-id="${escapeHtml(f.linkedShoreId)}"`;
    return attrs;
  }

  function featureTooltipHtml(f) {
    const meta = subMap[f.subType];
    let extra = "";
    if (f.icType) extra = `<span class="tip-warn">点击选中后可查看现实航拍立交示例图（双击直开）</span>`;
    else if (f.linkedShoreId) extra = `<span class="tip-moss">陆侧关联岸段 ${f.linkedShoreId} · 点击查看退线与堤岸做法</span>`;
    else if (f.shoreNote) extra = `<span class="tip-moss">${f.shoreNote}</span>`;
    else if (ctx.index().trafficToSite.has(f.id)) extra = `<span class="tip-moss">已并入设施站，点击查看合并信息</span>`;
    return `<b>${escapeHtml(f.name)}</b><span class="tip-accent">${escapeHtml(meta ? meta.name : "")} · P${f.phase} · ${escapeHtml(f.id)}</span><span class="tip-note">${escapeHtml(f.notes || "")}</span>${extra}`;
  }

  function showFeatureTooltip(f, event) {
    ctx.tooltip.style.display = "block";
    ctx.tooltip.style.left = event.clientX + 12 + "px";
    ctx.tooltip.style.top = event.clientY + 12 + "px";
    ctx.tooltip.innerHTML = featureTooltipHtml(f);
  }

  function featureOfTarget(target) {
    const el = target instanceof Element ? target.closest("[data-feature-id]") : null;
    return el ? featureById.get(el.getAttribute("data-feature-id")) || null : null;
  }

  function bindFeatureHoverEvents(group) {
    group.addEventListener("mouseover", (event) => {
      const f = featureOfTarget(event.target);
      if (!f) return;
      if (hoveringFeatureId && hoveringFeatureId !== f.id) {
        const prev = featureById.get(hoveringFeatureId);
        if (prev?.linkedShoreId) setShoreHover(prev.linkedShoreId, false);
      }
      hoveringFeatureId = f.id;
      if (f.linkedShoreId) setShoreHover(f.linkedShoreId, true);
      showFeatureTooltip(f, event);
    });
    group.addEventListener("mousemove", (event) => {
      if (!hoveringFeatureId) return;
      ctx.tooltip.style.left = event.clientX + 12 + "px";
      ctx.tooltip.style.top = event.clientY + 12 + "px";
    });
    group.addEventListener("mouseout", (event) => {
      const f = featureOfTarget(event.target);
      if (!f) return;
      const to = event.relatedTarget instanceof Element ? event.relatedTarget.closest("[data-feature-id]") : null;
      if (to && to.getAttribute("data-feature-id") === f.id) return;
      hoveringFeatureId = null;
      ctx.tooltip.style.display = "none";
      if (f.linkedShoreId) setShoreHover(f.linkedShoreId, false);
    });
    group.addEventListener("dblclick", (event) => {
      const f = featureOfTarget(event.target);
      if (!f || !f.icType) return;
      event.stopPropagation();
      ctx.openIcModal(f.icType);
    });
  }

  /** Selection accents: shape classes + the one shared selection tag. */
  function decorateSelection(extra) {
    const svg = ctx.svg;
    const selectedFeature = data.features.find((f) => f.id === selectedFeatureId());
    const currentShore = selectedShoreId();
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
    // 选中的这一帧没画出来（图层组 / 细类 / 阶段 / 模式排除收掉了），就不再追加停靠点、
    // 站名、选中环与名牌——否则会出现“线没了，沿线那一串装饰还在”。
    const selectedDrawn = !!selectedFeature && drawnFeatureIds.has(selectedFeature.id);
    svg.classList.toggle("has-selection", selectedDrawn);
    if (selectedDrawn) {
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
          if (st.name && !ctx.stopBlockedBySite(sx, sy, ctx.phase())) {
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
    if (state.highlightShore || currentShore) renderShoreLegend(visibleShorelinesNow(), mergedShoreGreenways);
    syncMetroLineChips();
    if (ctx.canvasMode()) decorateGlows();
    return tagged;
  }

  /**
   * Canvas 模式：位图负责所有 alpha/宽度变化，SVG 只补 CSS filter 的辉光克隆
   * （sel-glow / corridor-focus / reserve-glow / shore-linked 都是 drop-shadow）。
   */
  let lastSink = null;
  function decorateGlows() {
    if (!shapesGroup || !lastSink) return;
    shapesGroup.querySelector(".glow-layer")?.remove();
    const sel = selectedFeatureId();
    const shore = selectedShoreId();
    const parts = [];
    const ptsOf = (co) => co.map((p) => p.join(",")).join(" ");
    const dashAttr = (dash) => (dash ? ` stroke-dasharray="${dash}"` : "");
    for (const l of lastSink.lines) {
      const w = l.width;
      if (sel && l.id === sel) {
        parts.push(`<polyline points="${ptsOf(l.coords)}" fill="none" stroke="${l.stroke}" stroke-width="${w + 2.4}"${dashAttr(l.dash)} stroke-linecap="round" stroke-linejoin="round" class="feat-shape is-selected sel-glow" />`);
      } else if (state.corridorCode && l.corridorMatch) {
        parts.push(`<polyline points="${ptsOf(l.coords)}" fill="none" stroke="${l.stroke}" stroke-width="${w}"${dashAttr(l.dash)} stroke-linecap="round" stroke-linejoin="round" class="feat-shape corridor-focus corridor-match" />`);
      } else if (state.highlightReserve && l.isReserve) {
        parts.push(`<polyline points="${ptsOf(l.coords)}" fill="none" stroke="${l.stroke}" stroke-width="${w}"${dashAttr(l.dash)} stroke-linecap="round" stroke-linejoin="round" class="feat-shape is-reserve reserve-glow" />`);
      } else if (shore && l.linkedShoreId === shore) {
        parts.push(`<polyline points="${ptsOf(l.coords)}" fill="none" stroke="#ffd166" stroke-width="${w + 2}"${dashAttr(l.dash)} stroke-linecap="round" stroke-linejoin="round" class="feat-shape shore-linked is-linked" />`);
      }
    }
    for (const d of lastSink.dots) {
      if (d.plain) continue;
      if (sel && d.id === sel) {
        parts.push(`<circle cx="${d.x}" cy="${d.y}" r="10.5" fill="${d.fill}" stroke="#fde047" stroke-width="2.5" class="feat-shape is-selected sel-glow" />`);
      } else if (state.highlightReserve && d.isReserve) {
        parts.push(`<circle cx="${d.x}" cy="${d.y}" r="${d.r}" fill="${d.fill}" stroke="#fde047" stroke-width="2.5" class="feat-shape is-reserve reserve-glow" />`);
      } else if (shore && d.linkedShoreId === shore) {
        parts.push(`<circle cx="${d.x}" cy="${d.y}" r="${d.r}" fill="${d.fill}" stroke="#ffd166" stroke-width="2.5" class="feat-shape shore-linked is-linked" />`);
      }
    }
    if (!parts.length) return;
    const layer = svgEl("g", { class: "glow-layer", "pointer-events": "none" });
    layer.innerHTML = parts.join("");
    shapesGroup.appendChild(layer);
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

  /** Rail legends rebuild at most once per changed signature, not per render. */
  let lastIcLegendHtml = "";
  function renderInterchangeLegend() {
    const box = document.getElementById("ic-type-legend");
    if (!box) return;
    const counts = {};
    data.features
      .filter((f) => f.subType === "road_interchange" && f.phase <= ctx.phase())
      .forEach((f) => {
        counts[f.icType] = (counts[f.icType] || 0) + 1;
      });
    const html =
      `<div class="ic-legend-title">立交型式 · ${Object.values(counts).reduce((a, b) => a + b, 0)} 处</div>` +
      Object.entries(IC_GLYPH_COLORS)
        .map(
          ([type, color]) =>
            `<div class="ic-legend-row"><span class="ic-legend-dot" style="--c:${color}"></span><b>${IC_TYPE_LABELS[type]}</b><span>${counts[type] || 0}</span></div>`
        )
        .join("");
    if (html === lastIcLegendHtml) return;
    lastIcLegendHtml = html;
    box.innerHTML = html;
  }

  let lastRouteLegendHtml = "";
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
    const html =
      `<span class="route-legend-title">干线路牌</span>` +
      routes
        .map(
          (code) =>
            `<span class="route-legend-item" title="${code} · ${counts[code] || 0} 段可见"><i>${code}</i><small>${counts[code] || 0}</small></span>`
        )
        .join("");
    if (html === lastRouteLegendHtml) return;
    lastRouteLegendHtml = html;
    box.innerHTML = html;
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
      hdr.innerHTML = `<span>${escapeHtml(title)}</span><button type="button" aria-label="${escapeHtml(title)}全部显示或全部隐藏">全 / 关</button>`;
      hdr.title = `${cat.name} · 一键显示或隐藏本组全部细类`;
      hdr.querySelector("button").onclick = () => {
        const allOn = subs.every((s) => state.visSub[s.id] !== false);
        subs.forEach((s) => {
          state.visSub[s.id] = !allOn;
          const input = document.getElementById("chk_" + s.id);
          if (input) input.checked = !allOn;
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
    renderShoreLegend(stats.shorelines || visibleShorelinesNow(), stats.shoreMergedGreenways);
    document.querySelectorAll("#cat-controls .sub-count[data-subtype]").forEach((el) => {
      const visible = stats.feats.filter((f) => f.subType === el.dataset.subtype).length;
      el.textContent = String(visible);
    });
    const readNote = document.getElementById("read-mode-note");
    if (readNote) {
      readNote.textContent =
        state.readMode === "skeleton"
          ? "骨架：全彩画高速、快速、主干、支道（次干道）、立交、铁路与骨干公交；街坊路 / 绿道 / 公交压成城市底纹（仍可 hover 与点选）。"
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
      set("sf-class", `${meta.name}${meta.short && meta.short !== meta.name ? ` · 图例简称「${meta.short}」` : ""}`);
      set("sf-zone", `${shore.zone} · P${shore.phase}`);
      set("sf-length", `${shore.lengthM} m`);
      set("sf-elev", `${shore.elevationM} m`);
      set("sf-setback", `${shore.setbackM} m`);
      set("sf-road", shore.linkedRoadId ? `${shore.linkedRoadId}${road ? " · " + road.name : ""}` : "无（独立岸段）");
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
    const visibleShorelines = visibleShorelinesNow();
    const linkedShore = visibleShorelines.find((s) => s.id === f.linkedShoreId)
      ?? visibleShorelines.find((s) => s.linkedRoadId === f.id);
    const gotoShore = document.getElementById("btn-goto-shore");
    if (gotoShore) gotoShore.hidden = !linkedShore;
    if (linkedShore) {
      const meta = shoreMeta(linkedShore);
      shoreCard.style.display = "block";
      shoreCard.style.border = `1px solid ${meta.color}`;
      shoreCard.innerHTML =
        `<div class="shore-title" style="color:${escapeHtml(meta.color)}">陆侧关联岸段</div>` +
        `<div class="shore-note">${escapeHtml(linkedShore.name)} · ${escapeHtml(meta.name)} · 退线 ${escapeHtml(String(linkedShore.setbackM))} m` +
        `<br />${escapeHtml(SHORE_TYPE_TEXT[f.shoreType] || "关联只表示陆侧退线接驳，不要求道路贴着堤岸修建。")}</div>`;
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
      shoreCard.innerHTML = `<div class="shore-title" style="color:${clr}">岸线做法</div><div class="shore-note">${escapeHtml(f.shoreNote || "")}</div>`;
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
      if (ctx.phase() < shore.phase || ctx.phase() >= (shore.retirePhase ?? Infinity)) ctx.setPhase(shore.phase);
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

  /** 预热位图用：某阶段的纯 lines/dots spec（无 DOM/pick 副作用，忽略选中）。 */
  function warmPaints(phase) {
    const mode = ctx.mode();
    const preset = MODE_PRESETS[mode];
    const groups = ctx.groups();
    const contextOnly = !!preset.contextRoads;
    const feats = visibleFeatsFor(phase, groups, mode);
    const visShore = groups.shore ? visibleShorelinesFor(phase) : [];
    const mergedGreenways = groups.shore ? collinearShoreGreenways(visShore) : null;
    const lines = [];
    const dots = [];
    for (const f of feats) {
      if (mergedGreenways && mergedGreenways.has(f.id)) continue;
      const { meta, glowReserve, isShoreLinked, strokeColor, strokeW, dash, outlineCond, outlineColor, outlineWidth } = paintForFeature(f);
      if (f.type === "polyline") {
        if (!f.coords || f.coords.length < 2) continue;
        lines.push({
          coords: f.coords,
          stroke: strokeColor,
          width: strokeW,
          dash,
          outline: outlineCond ? outlineColor : null,
          outlineWidth,
          id: f.id,
          isContext: isContextFeature(f),
          isReserve: isReservedFeature(f),
          shoreLinked: isShoreLinked,
          corridorMatch: false,
          linkedShoreId: f.linkedShoreId || null,
        });
      } else if (f.type === "point" && f.subType !== "road_interchange") {
        const [px, py] = f.coords[0];
        dots.push({
          x: px,
          y: py,
          r: glowReserve ? 9.5 : 8,
          fill: strokeColor,
          stroke: glowReserve ? "#fde047" : "#fff",
          strokeWidth: 2.5,
          id: f.id,
          isContext: isContextFeature(f),
          isReserve: isReservedFeature(f),
          shoreLinked: isShoreLinked,
          corridorMatch: false,
          linkedShoreId: f.linkedShoreId || null,
        });
      }
    }
    if (state.showStops && !contextOnly) {
      for (const f of feats) {
        if (f.subType === "transit_metro") continue;
        const list = f.stops || f.stations;
        if (!Array.isArray(list) || !list.length) continue;
        const col = featureColor(f);
        for (const st of list) {
          if (ctx.stopBlockedBySite(st.at[0], st.at[1], phase)) continue;
          dots.push({ x: st.at[0], y: st.at[1], r: 2.3, fill: "#ffffff", stroke: col, strokeWidth: 1.3, id: "", isContext: false, isReserve: false, shoreLinked: false, corridorMatch: false, linkedShoreId: null, plain: true });
        }
      }
    }
    return { lines, dots, layerTraffic: preset.trafficLayerOpacity * (contextOnly ? 0.72 : 1) };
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
    warmPaints,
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
    /** 当前帧登记的可拾取对象（要素 + 岸段）；拾取只认这里。 */
    pickables: () => pickableFeatures.concat(pickableShores),
    /** 当前帧画出的全部线（含骨架底纹，SVG/canvas 同口径；smoke 几何用）。 */
    drawnLines: () => Array.from(drawnFeatureIds)
      .map((fid) => {
        const f = featureById.get(fid);
        if (!f || f.type !== "polyline") return null;
        const sm = shapeMeta.get(fid);
        return { id: f.id, sub: f.subType, pts: f.coords, stroke: sm ? sm.stroke : "", metro: f.subType === "transit_metro" ? metroLineKey(f) : "" };
      })
      .filter(Boolean),
    /** canvas 模式几何 hover 用（见 main.ts showGeoHover）。 */
    featureOf: (id) => data.features.find((x) => x.id === id) || null,
    /** 本帧细点数（两种渲染器口径一致，canvas 下 DOM 里数不到）。 */
    stopDots: () => stopDotCount,
    featureTooltipHtml,
    clearLinkedHoverGlow,
    /** 这个要素/岸段这一帧是否真的画出来了（用来提示"选中已隐藏"）。 */
    isDrawn: (kind, id) => (kind === "shore" ? drawnShoreIds.has(id) : drawnFeatureIds.has(id)),
    /** 重新打开某一类要素（"重新打开并选中"用）。 */
    setSubtypeVisible(subType, on) {
      if (!(subType in state.visSub)) return false;
      state.visSub[subType] = !!on;
      const input = document.getElementById("chk_" + subType);
      if (input) input.checked = !!on;
      syncRouteCatChips();
      return true;
    },
  };
}
