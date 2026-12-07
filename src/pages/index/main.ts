// @ts-nocheck
import "../../styles/tokens.css";
import "../../styles/shell.css";
import "./style.css";
import { loadWorkbenchState, clone } from "../../shared/data";
import { $, downloadJSON, svgEl } from "../../shared/dom";
import { Camera } from "../../shared/camera";
import { clearDraft, loadDraft, loadUI, saveDraft, saveUI } from "../../shared/storage";
import { initShell, setBuildBadge, setCampaign, showFatal } from "../../shared/shell";
import { appendSelectionTag } from "../../shared/labels";
import { renderPhaseButtons } from "../../shared/ui";
import { showContractWarnings, validateWorkbenchContracts } from "../../shared/contract";
import { clampPhase, readSharedPhase, writeSharedPhase } from "../../shared/phase";
import type { StrategyData } from "../../shared/types";

initShell();

const workbench = await loadWorkbenchState().catch((error) => {
  showFatal(`无法连接规划后端：${String(error?.message || error)}\n请先在项目根目录运行 start.bat`);
  throw error;
});
const STRATEGY = workbench.strategy as StrategyData;
const CONTENT_HASH: string = workbench.manifest.contentHash;
const BUILD_ID: string = workbench.manifest.buildId;
const BASE = STRATEGY;
const draft = loadDraft<StrategyData>("index", CONTENT_HASH);
const ui = loadUI<any>("index", { phase: 0, op: 0.85, vis: null });
setBuildBadge(BUILD_ID);

let data: StrategyData = draft ?? clone(BASE);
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
    .map((t: string) => `<div class="tip-item">${t}</div>`)
    .join("");
}

function save() {
  saveDraft("index", data, CONTENT_HASH);
  saveUI("index", { phase: state.phase, op: state.op, vis: state.vis });
  $("save-status").textContent = "草稿已暂存 " + new Date().toLocaleTimeString();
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
  const order = { eco: 0, circles: 1, wind: 2, arrows: 3, gateways: 4 };
  data.features
    .filter((f) => state.vis[f.layer] && (state.phase === 0 || f.phase <= state.phase))
    .sort((a, b) => (order[a.layer] ?? 9) - (order[b.layer] ?? 9))
    .forEach((f) => {
      const selected = f.id === state.selectedId;
      if (f.type === "polygon") {
        const el = svgEl("polygon", {
          points: f.coords.map((p) => p.join(",")).join(" "),
          fill: f.color,
          "fill-opacity": f.layer === "eco" ? 0.25 : 0.26,
          stroke: selected ? "#fff" : f.color,
          "stroke-width": selected ? 4 : 3,
          class: "feat-shape",
        });
        bindFeat(el, f);
        svg.appendChild(el);
        const cx = f.coords.reduce((s, p) => s + p[0], 0) / f.coords.length;
        const cy = f.coords.reduce((s, p) => s + p[1], 0) / f.coords.length;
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
    if (f) {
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
    const anchor = selectedFeature.type === "point"
      ? coords[0]
      : [
          coords.reduce((sum, p) => sum + p[0], 0) / coords.length,
          coords.reduce((sum, p) => sum + p[1], 0) / coords.length,
        ];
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
    tooltip.innerHTML = `<b>${f.name}</b><span class="tip-note">${f.notes}</span>`;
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
          `<div class="tip-item"><b>${p.code} ${String(p.name).split("：")[0]}</b><span class="tip-note">${p.pop}</span></div>`
      )
      .join("");
    if (hud) hud.textContent = "全周期 · 5 阶段";
    setCampaign("全周期", "P1 – P5 · 0 → 300,000+ 人");
  } else {
    const p = data.phases.find((x) => x.id === state.phase);
    const short = String(p.name).split("：")[0];
    tEl.textContent = `${p.code} ${short}`;
    pEl.textContent = p.pop;
    box.innerHTML = p.tips.map((t) => `<div class="tip-item">${t}</div>`).join("");
    if (hud) hud.textContent = `${p.code} · ${p.pop}`;
    setCampaign(`${p.code} ${short}`, p.pop);
  }
}

function renderInsp() {
  const f = data.features.find((x) => x.id === state.selectedId);
  $("insp-empty").style.display = f ? "none" : "block";
  $("insp-form").style.display = f ? "block" : "none";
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
  lbl.innerHTML = `<input type="checkbox" ${state.vis[l.id] ? "checked" : ""}/><span>${l.name}</span>`;
  lbl.querySelector("input").onchange = (e) => {
    state.vis[l.id] = e.target.checked;
    saveUI("index", { phase: state.phase, op: state.op, vis: state.vis });
    render();
  };
  lc.appendChild(lbl);
});

function setPhase(phase: number) {
  state.phase = phase;
  writeSharedPhase(phase);
  document.querySelectorAll("#phase-group button").forEach((x) => {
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

document.querySelectorAll("#phase-group button").forEach((b) => {
  b.onclick = () => setPhase(parseInt(b.dataset.phase, 10));
});
document.getElementById("btn-all-phases").onclick = () => setPhase(0);
document.querySelectorAll("#tool-group button").forEach((b) => {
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
$("btn-export-png").onclick = () => {
  const c = document.createElement("canvas");
  c.width = 1600;
  c.height = 1600;
  const ctx = c.getContext("2d");
  ctx.drawImage($("img-master"), 0, 0, 1600, 1600);
  const img = new Image();
  img.onload = () => {
    ctx.globalAlpha = state.op;
    ctx.drawImage(img, 0, 0);
    const a = document.createElement("a");
    a.href = c.toDataURL();
    a.download = `strategy-P${state.phase}.png`;
    a.click();
  };
  img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(svg));
};
$("btn-reset").onclick = () => {
  clearDraft("index");
  data = clone(BASE);
  state.selectedId = null;
  render();
};

window.onresize = () => camera.fit();
document.querySelectorAll("#phase-group button").forEach((b) => {
  b.classList.toggle("active", parseInt(b.dataset.phase, 10) === state.phase);
});
document.getElementById("phase-group")?.classList.toggle("all", state.phase === 0);
document.getElementById("btn-all-phases")?.classList.toggle("active", state.phase === 0);
camera.fit();
render();
