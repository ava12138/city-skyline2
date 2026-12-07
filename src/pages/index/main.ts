import "../../styles/tokens.css";
import "../../styles/shell.css";
import "./style.css";
import { loadWorkbenchState, clone } from "../../shared/data";
import { $, downloadJSON, escapeHtml, svgEl } from "../../shared/dom";
import { Camera } from "../../shared/camera";
import { strategyPolygonPath } from "../../shared/strategyGeometry";
import { clearDraft, loadDraft, loadUI, saveDraft, saveUI } from "../../shared/storage";
import { initShell, setBuildBadge, setCampaign, showFatal } from "../../shared/shell";
import { applyDraftLoadStatus, markDraftExported, markDraftReset, markDraftSaved, markDraftSaveFailed } from "../../shared/draftUi";
import { buildProposal, downloadProposal } from "../../shared/proposal";
import { initLayout } from "../../shared/layout";
import { appendSelectionTag } from "../../shared/labels";
import { renderPhaseButtons } from "../../shared/ui";
import { showContractWarnings, validateWorkbenchContracts } from "../../shared/contract";
import { clampPhase, readSharedPhase, writeSharedPhase } from "../../shared/phase";
import type { ViewSheetOptions } from "../../shared/export";
import type { StrategyData } from "../../shared/types";

initShell();
initLayout();

const workbench = await loadWorkbenchState(["strategy", "traffic", "zoning"]).catch((error) => {
  showFatal(`无法连接规划后端：${String(error?.message || error)}\n请先在项目根目录运行 start.bat`);
  throw error;
});
const STRATEGY = workbench.strategy as StrategyData;
const CONTENT_HASH: string = workbench.manifest.contentHash;
const BUILD_ID: string = workbench.manifest.buildId;
const BASE = STRATEGY;
const draftResult = loadDraft<StrategyData>("index", CONTENT_HASH);
const ui = loadUI<any>("index", { phase: 0, op: 0.85, vis: null });
const saveStatus = document.getElementById("save-status");
const staleExportButton = document.getElementById("btn-export-stale") as HTMLButtonElement | null;
const proposalButton = document.getElementById("btn-export-proposal") as HTMLButtonElement | null;
applyDraftLoadStatus(saveStatus, draftResult);
let staleDraft: StrategyData | null = draftResult.status === "stale" ? draftResult.data : null;
if (staleExportButton) staleExportButton.hidden = !staleDraft;
if (proposalButton) proposalButton.disabled = !!staleDraft;
setBuildBadge(BUILD_ID);

let data: StrategyData = draftResult.status === "fresh" && draftResult.data ? draftResult.data : clone(BASE);
const UI = data.meta.ui || {};
const initialPhase = clampPhase(
  readSharedPhase(typeof ui.phase === "number" ? ui.phase : UI.defaultPhase ?? 0),
  0,
  5
);
const state = {
  phase: initialPhase,
  tool: "select",
  selectedId: null,
  op: typeof ui.op === "number" ? ui.op : 0.85,
  vis: {} as Record<string, boolean>,
};
data.layers.forEach((l) => {
  state.vis[l.id] = ui.vis && l.id in ui.vis ? !!ui.vis[l.id] : l.defaultVisible !== false;
});

const viewport = $("viewport");
const stage = $("stage");
const svg = $("svg-main");
const tooltip = $("tooltip");
const camera = new Camera(viewport, stage, {
  size: 1600,
  minZoom: 0.25,
  maxZoom: 3.5,
  onChange: () => {
    $("zoom-readout").textContent = Math.round(camera.zoom * 100) + "%";
  },
});
const allBtn = document.getElementById("btn-all-phases");
if (allBtn) {
  allBtn.textContent = UI.allPhase?.label || "全周期总览";
  allBtn.title = UI.allPhase?.meta || "";
}
const guideTitle = document.getElementById("strategy-guide-title");
if (guideTitle) guideTitle.textContent = UI.copy?.emptyTitle || "宣彤市 v3.1 核心策略";
renderPhaseButtons(document.getElementById("phase-group"), data.phases, state.phase, setPhase);
showContractWarnings(validateWorkbenchContracts(workbench));

$("wind-summary").textContent = data.meta.windSummary;
if (data.meta.designPrinciples) {
  $("principles-box").innerHTML = data.meta.designPrinciples
    .map((t: string) => `<div class="tip-item">${escapeHtml(t)}</div>`)
    .join("");
}

function save(): boolean {
  const result = saveDraft("index", data, CONTENT_HASH);
  if (result.ok) markDraftSaved(saveStatus, result.savedAt);
  else markDraftSaveFailed(saveStatus, result.error || "本地存储写入失败");
  saveUI("index", { phase: state.phase, op: state.op, vis: state.vis });
  return result.ok;
}

function render() {
  svg.innerHTML = "";
  svg.style.opacity = state.op;
  const [x0, y0, x1, y1] = data.meta.canvas.playableRect;
  svg.appendChild(
    svgEl("rect", {
      x: x0,
      y: y0,
      width: x1 - x0,
      height: y1 - y0,
      fill: "none",
      stroke: "rgba(250,204,21,0.5)",
      "stroke-width": 2,
      "stroke-dasharray": "12 10",
    })
  );
  if (state.vis.wind) {
    const wg = svgEl("g", { opacity: "0.45", "pointer-events": "none" });
    for (let gx = 160; gx <= 1440; gx += 180) {
      for (let gy = 160; gy <= 1440; gy += 180) {
        wg.appendChild(svgEl("line", { x1: gx - 16, y1: gy + 16, x2: gx + 16, y2: gy - 16, stroke: "#fbbf24", "stroke-width": 2 }));
        wg.appendChild(svgEl("polygon", { points: `${gx + 18},${gy - 18} ${gx + 7},${gy - 15} ${gx + 15},${gy - 7}`, fill: "#fbbf24" }));
      }
    }
    svg.appendChild(wg);
  }
  const order = { circles: 0, eco: 1, wind: 2, arrows: 3, gateways: 4 };
  data.features
    .filter((f) => state.vis[f.layer] && (state.phase === 0 || f.phase <= state.phase))
    .sort((a, b) => (order[a.layer] ?? 9) - (order[b.layer] ?? 9))
    .forEach((f) => {
      const selected = f.id === state.selectedId;
      if (f.type === "polygon") {
        const el = svgEl("path", {
          d: strategyPolygonPath(f),
          "fill-rule": "evenodd",
          fill: f.color,
          "fill-opacity": f.layer === "eco" ? 0.25 : 0.26,
          stroke: selected ? "#fff" : f.color,
          "stroke-width": selected ? 3 : f.layer === "circles" ? 1.5 : 3,
          "stroke-linejoin": "round",
          "data-feature-id": f.id,
          class: "feat-shape",
        });
        bindFeat(el, f);
        svg.appendChild(el);
        const [cx, cy] = f.labelAt ?? [
          f.coords.reduce((s, p) => s + p[0], 0) / f.coords.length,
          f.coords.reduce((s, p) => s + p[1], 0) / f.coords.length,
        ];
        const t = svgEl("text", { x: cx, y: cy, class: "feat-label" });
        t.textContent = f.name;
        svg.appendChild(t);
      } else if (f.type === "polyline") {
        const el = svgEl("polyline", {
          points: f.coords.map((p) => p.join(",")).join(" "),
          fill: "none",
          stroke: selected ? "#fff" : f.color,
          "stroke-width": 6,
          "stroke-dasharray": f.style === "dashed" ? "12 8" : "",
          "stroke-linecap": "round",
          class: "feat-shape",
        });
        bindFeat(el, f);
        svg.appendChild(el);
        const a = f.coords[f.coords.length - 2];
        const b = f.coords[f.coords.length - 1];
        const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
        svg.appendChild(
          svgEl("polygon", {
            points: `${b[0]},${b[1]} ${b[0] - 22 * Math.cos(ang - 0.45)},${b[1] - 22 * Math.sin(ang - 0.45)} ${b[0] - 22 * Math.cos(ang + 0.45)},${b[1] - 22 * Math.sin(ang + 0.45)}`,
            fill: f.color,
          })
        );
        const m = f.coords[Math.floor(f.coords.length / 2)];
        const t = svgEl("text", { x: m[0], y: m[1] - 14, class: "feat-label" });
        t.textContent = f.name;
        svg.appendChild(t);
      } else if (f.type === "point") {
        const [px, py] = f.coords[0];
        const c = svgEl("circle", {
          cx: px,
          cy: py,
          r: selected ? 13 : 10,
          fill: f.color,
          stroke: selected ? "#facc15" : "#fff",
          "stroke-width": 3,
          class: "feat-shape",
        });
        bindFeat(c, f);
        svg.appendChild(c);
        const t = svgEl("text", { x: px - 26, y: py - 16, class: "feat-label" });
        t.textContent = f.name.replace(/^[^ ]+ /, "");
        svg.appendChild(t);
      }
    });
  if (state.tool === "edit" && state.selectedId) {
    const f = data.features.find((x) => x.id === state.selectedId);
    if (f && f.layer !== "circles") {
      f.coords.forEach((pt) => {
        const h = svgEl("circle", { cx: pt[0], cy: pt[1], r: 7, class: "vertex-handle" });
        h.onmousedown = (e) => {
          e.stopPropagation();
          const move = (ev) => {
            const r = svg.getBoundingClientRect();
            pt[0] = Math.round(((ev.clientX - r.left) / r.width) * 1600);
            pt[1] = Math.round(((ev.clientY - r.top) / r.height) * 1600);
            render();
          };
          const up = () => {
            window.removeEventListener("mousemove", move);
            window.removeEventListener("mouseup", up);
            save();
          };
          window.addEventListener("mousemove", move);
          window.addEventListener("mouseup", up);
        };
        svg.appendChild(h);
      });
    }
  }

  const selectedFeature = data.features.find((x) => x.id === state.selectedId);
  if (selectedFeature) {
    const coords = selectedFeature.coords;
    const anchor = selectedFeature.labelAt ?? (selectedFeature.type === "point"
      ? coords[0]
      : [
          coords.reduce((sum, p) => sum + p[0], 0) / coords.length,
          coords.reduce((sum, p) => sum + p[1], 0) / coords.length,
        ]);
    appendSelectionTag(
      svg,
      `${String(selectedFeature.name).split(" (")[0].split("（")[0]} · P${selectedFeature.phase}`,
      anchor[0],
      anchor[1],
      { bounds: camera.visibleBounds(14), zoom: camera.zoom }
    );
  }
  renderTips();
  renderInsp();
}

function bindFeat(el, f) {
  el.onmousedown = (e) => {
    e.stopPropagation();
    state.selectedId = f.id;
    render();
  };
  el.onmousemove = (e) => {
    tooltip.style.display = "block";
    tooltip.style.left = e.clientX + 12 + "px";
    tooltip.style.top = e.clientY + 12 + "px";
    tooltip.innerHTML = `<b>${escapeHtml(f.name)}</b><span class="tip-note">${escapeHtml(f.notes || "")}</span>`;
  };
  el.onmouseleave = () => {
    tooltip.style.display = "none";
  };
}

function renderTips() {
  const tEl = $("phase-title");
  const pEl = $("phase-pop");
  const box = $("phase-tips");
  const hud = document.getElementById("phase-hud");
  if (state.phase === 0) {
    tEl.textContent = "五阶段全周期总览";
    pEl.textContent = "0 → 30万+人";
    box.innerHTML = data.phases
      .map(
        (p) =>
          `<div class="tip-item"><b>${p.code} ${escapeHtml(String(p.name).split("：")[0])}</b><span class="tip-note">${escapeHtml(p.pop || "")}</span></div>`
      )
      .join("");
    if (hud) hud.textContent = "全周期 · 5 阶段";
    setCampaign("全周期", "P1 – P5 · 0 → 300,000+ 人");
  } else {
    const p = data.phases.find((x) => x.id === state.phase);
    const short = String(p.name).split("：")[0];
    tEl.textContent = `${p.code} ${short}`;
    pEl.textContent = p.pop;
    box.innerHTML = p.tips.map((t) => `<div class="tip-item">${escapeHtml(t)}</div>`).join("");
    if (hud) hud.textContent = `${p.code} · ${p.pop}`;
    setCampaign(`${p.code} ${short}`, p.pop);
  }
  renderPhaseKpi();
}

function renderPhaseKpi() {
  const box = document.getElementById("phase-kpi");
  if (!box) return;
  const phase = state.phase;
  const roads = workbench.traffic.features.filter((f) => f.category === "road");
  const blocks = workbench.zoning.blocks;
  const facilities = workbench.zoning.facilities;
  const alive = (item: any) => !item.retirePhase || item.retirePhase > phase;
  const roadTotal = phase === 0 ? roads.length : roads.filter((f) => f.phase <= phase).length;
  const blockTotal = phase === 0 ? blocks.length : blocks.filter((b) => b.phase <= phase && alive(b)).length;
  const facTotal = phase === 0 ? facilities.length : facilities.filter((f) => f.phase <= phase).length;
  const roadNew = phase === 0 ? roads.length : roads.filter((f) => f.phase === phase).length;
  const blockNew = phase === 0 ? blocks.length : blocks.filter((b) => b.phase === phase && alive(b)).length;
  const facNew = phase === 0 ? facilities.length : facilities.filter((f) => f.phase === phase).length;
  const cells = [
    ["道路", roadTotal, roadNew],
    ["街区", blockTotal, blockNew],
    ["设施", facTotal, facNew],
  ];
  box.innerHTML =
    `<div class="kpi-grid">` +
    cells
      .map(
        ([label, total, added]) =>
          `<div class="kpi-cell"><span>${label}</span><b>${total}</b><small>${phase === 0 ? "全周期" : `本阶段 +${added}`}</small></div>`
      )
      .join("") +
    `</div>` +
    `<div class="kpi-note">${phase === 0 ? "五阶段累计" : `P${phase} 新增：道路 ${roadNew} · 街区 ${blockNew} · 设施 ${facNew}`}</div>`;
  renderPhaseTimeline();
}

function renderPhaseTimeline() {
  const box = document.getElementById("phase-timeline");
  if (!box) return;
  const roads = workbench.traffic.features.filter((f) => f.category === "road");
  const rows = [1, 2, 3, 4, 5].map((p) => {
    const added = roads.filter((f) => f.phase === p).length;
    const retired = roads.filter((f) => f.retirePhase === p).length;
    const retained = roads.filter((f) => f.phase < p && (!f.retirePhase || f.retirePhase > p)).length;
    return { p, added, retired, retained, total: added + retired + retained };
  });
  const max = Math.max(1, ...rows.map((r) => r.total));
  box.innerHTML =
    `<div class="phase-timeline-title">道路阶段流 · 新增 / 保留 / 退役</div>` +
    rows
      .map((r) => {
        const active = state.phase === r.p;
        const segments = [
          ["new", r.added],
          ["keep", r.retained],
          ["retire", r.retired],
        ]
          .filter(([, value]) => Number(value) > 0)
          .map(([kind, value]) => `<span class="phase-timeline-seg ${kind}" style="width:${(Number(value) / max) * 100}%"></span>`)
          .join("");
        return (
          `<button class="phase-timeline-row${active ? " active" : ""}" data-phase="${r.p}">` +
          `<b>P${r.p}</b>` +
          `<span class="phase-timeline-main"><span class="phase-timeline-bar">${segments}</span>` +
          `<small>+${r.added} · 留 ${r.retained} · 退 ${r.retired}</small></span>` +
          `</button>`
        );
      })
      .join("");
  box.querySelectorAll<HTMLButtonElement>(".phase-timeline-row").forEach((button) => {
    button.onclick = () => {
      stopPlay();
      setPhase(parseInt(button.dataset.phase || "1", 10));
    };
  });
}

function renderInsp() {
  const f = data.features.find((x) => x.id === state.selectedId);
  $("insp-empty").style.display = f ? "none" : "block";
  $("insp-form").style.display = f ? "block" : "none";
  $("district-boundary-note").hidden = f?.layer !== "circles" || state.tool !== "edit";
  if (!f) return;
  $("f-name").value = f.name;
  $("f-color").value = f.color;
  $("f-notes").value = f.notes;
}

["f-name", "f-color", "f-notes"].forEach((id) => {
  $(id).onchange = () => {
    const f = data.features.find((x) => x.id === state.selectedId);
    if (!f) return;
    f.name = $("f-name").value;
    f.color = $("f-color").value;
    f.notes = $("f-notes").value;
    save();
    render();
  };
});

const lc = $("layer-controls");
data.layers.forEach((l) => {
  const lbl = document.createElement("label");
  lbl.className = "layer-row";
  lbl.innerHTML = `<input type="checkbox" ${state.vis[l.id] ? "checked" : ""}/><span>${escapeHtml(l.name)}</span>`;
  lbl.querySelector("input").onchange = (e) => {
    state.vis[l.id] = (e.target as HTMLInputElement).checked;
    saveUI("index", { phase: state.phase, op: state.op, vis: state.vis });
    render();
  };
  lc.appendChild(lbl);
});

function setPhase(phase: number) {
  state.phase = phase;
  writeSharedPhase(phase);
  document.querySelectorAll<HTMLButtonElement>("#phase-group button").forEach((x) => {
    x.classList.toggle("active", parseInt(x.dataset.phase, 10) === phase);
  });
  document.getElementById("phase-group")?.classList.toggle("all", phase === 0);
  document.getElementById("btn-all-phases")?.classList.toggle("active", phase === 0);
  saveUI("index", { phase: state.phase, op: state.op, vis: state.vis });
  render();
  svg.classList.remove("phase-in");
  void svg.getBoundingClientRect();
  svg.classList.add("phase-in");
}

document.querySelectorAll<HTMLButtonElement>("#phase-group button").forEach((b) => {
  b.onclick = () => setPhase(parseInt(b.dataset.phase, 10));
});
document.getElementById("phase-group").addEventListener("click", () => stopPlay(), true);
document.getElementById("btn-all-phases").onclick = () => { stopPlay(); setPhase(0); };

let playTimer: number | null = null;
function stopPlay() {
  if (playTimer !== null) {
    window.clearTimeout(playTimer);
    playTimer = null;
  }
  const button = document.getElementById("btn-play-phases");
  if (button) {
    button.textContent = "播放五阶段";
    button.classList.remove("active");
  }
}
function playPhases() {
  if (playTimer !== null) {
    stopPlay();
    return;
  }
  const button = document.getElementById("btn-play-phases");
  if (button) {
    button.textContent = "停止播放";
    button.classList.add("active");
  }
  let next = 1;
  const tick = () => {
    if (next > 5) {
      stopPlay();
      return;
    }
    setPhase(next);
    next += 1;
    playTimer = window.setTimeout(tick, 700);
  };
  tick();
}
document.getElementById("btn-play-phases")!.onclick = playPhases;
document.querySelectorAll<HTMLButtonElement>("#tool-group button").forEach((b) => {
  b.onclick = () => {
    state.tool = b.dataset.tool;
    document.querySelectorAll("#tool-group button").forEach((x) => x.classList.toggle("active", x === b));
    render();
  };
});

$("btn-fit").onclick = () => camera.fit();
$("op-slider").value = String(Math.round(state.op * 100));
$("op-val").textContent = Math.round(state.op * 100) + "%";
$("op-slider").oninput = (e) => {
  state.op = e.target.value / 100;
  $("op-val").textContent = e.target.value + "%";
  saveUI("index", { phase: state.phase, op: state.op, vis: state.vis });
  render();
};

viewport.onwheel = (e) => {
  e.preventDefault();
  camera.zoomAt(e.clientX, e.clientY, e.deltaY);
};
viewport.onmousedown = (e) => camera.beginPan(e);
viewport.onmousemove = (e) => {
  const p = camera.toMap(e.clientX, e.clientY);
  $("coord-readout").textContent = `(${Math.round(p.x)}, ${Math.round(p.y)})`;
};

$("btn-export-json").onclick = () => downloadJSON("strategy.json", data);
$("btn-export-png").onclick = async () => {
  const { exportFullMapPng } = await import("../../shared/export");
  exportFullMapPng({
    svg,
    baseImage: $("img-master"),
    fileName: "xuantong-strategy-map.png",
    opacity: state.op,
    statusEl: $("save-status")
  });
};

$("btn-export-view").onclick = async () => {
  const { exportCurrentViewPng } = await import("../../shared/export");
  exportCurrentViewPng(strategySheet());
};
$("btn-export-pdf").onclick = async () => {
  const { exportCurrentViewPdf } = await import("../../shared/export");
  exportCurrentViewPdf(strategySheet());
};


function strategySheet(): ViewSheetOptions {
  const visible = data.features.filter((f) => state.phase === 0 || f.phase <= state.phase);
  const p = state.phase === 0 ? null : data.phases.find((x) => x.id === state.phase);
  return {
    title: "宣彤市 · 发展阶段",
    subtitle: state.phase === 0
      ? "五阶段全周期 · 当前视口"
      : `${p?.code || "P" + state.phase} ${p?.label || p?.name || ""} · 当前视口`,
    svg,
    camera,
    baseImage: $("img-master"),
    legend: [
      { label: "行政区", color: "#c084fc" },
      { label: "生态红线", color: "#10b981" },
      { label: "门户", color: "#f97316" },
      { label: "风向", color: "#fbbf24" }
    ],
    footerRight: `${visible.length} 个策略要素`,
    baseName: "xuantong-strategy-view",
    opacity: state.op,
    statusEl: $("save-status")
  };
}
if (staleExportButton) {
  staleExportButton.onclick = () => {
    if (!staleDraft) return;
    downloadJSON(`index-stale-draft-${(draftResult.baseContentHash || "old").slice(0, 8)}.json`, staleDraft);
  };
}
if (proposalButton) {
  proposalButton.onclick = () => {
    if (staleDraft) {
      alert("当前页面使用的是旧版本定稿，不能直接生成提案；请先导出旧草稿或刷新页面。");
      return;
    }
    const result = buildProposal("index", BASE as unknown as Record<string, unknown>, data as unknown as Record<string, unknown>, CONTENT_HASH, BUILD_ID);
    if (result.errors.length) {
      alert("提案生成失败：\n" + result.errors.join("\n"));
      return;
    }
    if (!result.proposal) {
      alert("当前草稿相对定稿没有变更。");
      return;
    }
    downloadProposal("index", result.proposal);
    markDraftExported(saveStatus, "变更提案已导出");
  };
}
$("btn-reset").onclick = () => {
  if (!confirm("清除本地草稿并恢复定稿？")) return;
  if (clearDraft("index")) markDraftReset(saveStatus);
  data = clone(BASE);
  staleDraft = null;
  if (staleExportButton) staleExportButton.hidden = true;
  if (proposalButton) proposalButton.disabled = false;
  state.selectedId = null;
  render();
};

window.addEventListener("workbench:layout", () => requestAnimationFrame(() => camera.resize()));
window.onresize = () => camera.resize();
document.querySelectorAll<HTMLButtonElement>("#phase-group button").forEach((b) => {
  b.classList.toggle("active", parseInt(b.dataset.phase, 10) === state.phase);
});
document.getElementById("phase-group")?.classList.toggle("all", state.phase === 0);
document.getElementById("btn-all-phases")?.classList.toggle("active", state.phase === 0);
camera.fit();
render();
