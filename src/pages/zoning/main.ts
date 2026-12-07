// @ts-nocheck
import "../../styles/tokens.css";
import "../../styles/shell.css";
import "./style.css";
import { loadWorkbenchState, clone } from "../../shared/data";
import { downloadJSON, downloadText, svgEl } from "../../shared/dom";
import { Camera } from "../../shared/camera";
import { clearDraft, loadDraft, saveDraft } from "../../shared/storage";
import { initShell, setBuildBadge, setCampaign, showFatal } from "../../shared/shell";
import { appendPriorityLabels, appendSelectionTag, type LabelCandidate } from "../../shared/labels";
import { populatePhaseSelect, renderGuide, renderPhaseButtons, renderViewButtons, findView } from "../../shared/ui";
import { showContractWarnings, validateWorkbenchContracts } from "../../shared/contract";
import { readSharedPhase, writeSharedPhase } from "../../shared/phase";
import type { ZoningData } from "../../shared/types";

initShell();

const workbench = await loadWorkbenchState().catch((error) => {
  showFatal(`无法连接规划后端：${String(error?.message || error)}\n请先在项目根目录运行 start.bat`);
  throw error;
});
const CONTENT_HASH: string = workbench.manifest.contentHash;
const BUILD_ID: string = workbench.manifest.buildId;
const draftData = loadDraft<ZoningData>("zoning", CONTENT_HASH);
let data: ZoningData = draftData ?? clone(workbench.zoning);
const roadData = workbench.traffic;
const stratData = workbench.strategy;
const UI = data.meta.ui || {};
const VIEWS = UI.views?.length ? UI.views : [{id:"p12",label:"全图",bbox:[0,0,1600,1600]}];
const DEFAULT_VIEW = findView(VIEWS, UI.defaultView) || VIEWS[0];
const defaultPhase = typeof UI.defaultPhase === "number" ? UI.defaultPhase : 2;
const sharedPhase = readSharedPhase(defaultPhase);
const initialPhase = sharedPhase >= 1 && sharedPhase <= 2 ? sharedPhase : defaultPhase;
setBuildBadge(BUILD_ID);

  const state = {
    phase: initialPhase, globalPhase: sharedPhase, tool:"select", selectedId:null, selectedKind:null,
    op:0.84, showRoads:true, showStrat:false, showLabels:true,
    visZones:{}, visFac:{}, undoStack:[]
  };
  data.zoneTypes.forEach(z => state.visZones[z.id] = true);
  data.facilityLayers.forEach(f => state.visFac[f.id] = true);
  const ztMap = Object.fromEntries(data.zoneTypes.map(z => [z.id, z]));
  const flMap = Object.fromEntries(data.facilityLayers.map(f => [f.id, f]));

  const viewport = document.getElementById("viewport"), stage = document.getElementById("stage"), svg = document.getElementById("svg-main"), tooltip = document.getElementById("tooltip");
  const camera = new Camera(viewport, stage, { size:1600, minZoom:0.3, maxZoom:4.8, onChange: () => { document.getElementById("zoom-readout").textContent = Math.round(camera.zoom*100)+"%"; } });
  function focusBox(x0,y0,x1,y1){ camera.focusBox(x0,y0,x1,y1); }
  function focusView(id) { const v = findView(VIEWS, id) || DEFAULT_VIEW; focusBox(...v.bbox); }
  document.getElementById("tips-box").innerHTML = data.meta.zoningPrinciples.map(t=>`<div class="tip-item">${t}</div>`).join("");
  renderGuide(document.getElementById("guide-title"), document.getElementById("guide-body"), UI.copy, "区域工作台使用指南");
  renderPhaseButtons(document.getElementById("phase-group"), data.phases, state.phase, setPhase);
  renderViewButtons(document.getElementById("bm-group"), VIEWS, DEFAULT_VIEW.id, v => focusBox(...v.bbox));
  populatePhaseSelect(document.getElementById("f-phase"), data.phases, false);
  showContractWarnings(validateWorkbenchContracts(workbench));

  function pushUndo() { state.undoStack.push(JSON.stringify(data)); if (state.undoStack.length > 25) state.undoStack.shift(); }
  function save() { try { saveDraft("zoning", data, CONTENT_HASH); document.getElementById("save-status").textContent="草稿已暂存 " + new Date().toLocaleTimeString(); } catch(e){} }
  function polyCentroid(pts) { return [pts.reduce((s,p)=>s+p[0],0)/pts.length, pts.reduce((s,p)=>s+p[1],0)/pts.length]; }
  function polyArea(pts) {
    let area = 0;
    for (let i=0;i<pts.length;i++) {
      const a = pts[i], b = pts[(i+1)%pts.length];
      area += a[0]*b[1] - b[0]*a[1];
    }
    return Math.abs(area)/2;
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
    } else {
      add("circle", { cx: px, cy: py, r: s * 0.45 });
    }
  }


  function render() {
    svg.innerHTML = "";
    const pShort = state.phase === 1 ? "仅看 P1 起步期" : "P1 + P2 完整展开";
    document.getElementById("phase-hud").textContent = pShort;
    setCampaign(state.phase === 1 ? "P1" : "P1 + P2", state.phase === 1 ? "仅看起步期" : "完整展开");
    const hasSelection = !!(state.selectedKind && state.selectedId);
    const labelCandidates: LabelCandidate[] = [];

    // Optional Strategy / ECO reference overlay
    if (state.showStrat && stratData) {
      const sg = svgEl("g", {"pointer-events":"none"});
      stratData.features.filter(x => x.layer==="eco" || (x.layer==="circles" && x.phase<=2)).forEach(z => {
        sg.appendChild(svgEl("polygon", {
          points: z.coords.map(p=>p.join(",")).join(" "),
          fill: z.layer==="eco" ? "#059669" : z.color, "fill-opacity": z.layer==="eco" ? 0.14 : 0.05,
          stroke: z.layer==="eco" ? "#10b981" : "#94a3b8", "stroke-width": 1.6, "stroke-dasharray": "6 5"
        }));
      });
      svg.appendChild(sg);
    }

    // 1. Organic Curved Zoning Blocks
    const zg = svgEl("g", { opacity: state.op });
    const visBlocks = data.blocks.filter(b => {
      if (!state.visZones[b.zoneType]) return false;
      if (b.retirePhase && state.phase >= b.retirePhase) return false;
      return b.phase <= state.phase;
    });
    visBlocks.forEach(b => {
      const sel = state.selectedKind==="block" && b.id===state.selectedId;
      const meta = ztMap[b.zoneType] || {color:b.color};
      const dimBySelection = hasSelection && !sel;
      const isNew = state.phase === 2 && b.phase === 2;
      const pts = b.coords.map(p=>p.join(",")).join(" ");
      if (sel) {
        zg.appendChild(svgEl("polygon",{
          points: pts, fill:"none", stroke:"#ff8a5c", "stroke-width":6,
          "stroke-linejoin":"round", opacity:.9, "pointer-events":"none"
        }));
      }
      const poly = svgEl("polygon", {
        points: pts,
        fill: meta.color, "fill-opacity": 0.46,
        stroke: sel ? "#ffffff" : isNew ? "#ff8a5c" : meta.color,
        "stroke-width": sel ? 3.2 : isNew ? 2.6 : 1.7,
        "stroke-linejoin": "round",
        opacity: dimBySelection ? 0.42 : 1,
        class: "feat-shape" + (sel ? " sel-glow" : "") + (isNew ? " phase-new" : "")
      });
      poly.onmousedown = e => { if(state.tool==="add_fac") return; e.stopPropagation(); tooltip.style.display="none"; state.selectedKind="block"; state.selectedId=b.id; render(); };
      poly.onmousemove = e => {
        tooltip.style.display="block"; tooltip.style.left=(e.clientX+12)+"px"; tooltip.style.top=(e.clientY+12)+"px";
        tooltip.innerHTML=`<b>${b.name}</b><span class="tip-accent">${meta.name||""} · P${b.phase}</span><span class="tip-note">${b.notes}</span>`;
      };
      poly.onmouseleave = () => tooltip.style.display="none";
      zg.appendChild(poly);
    });
    svg.appendChild(zg);

    // 2. Underlay v3.3 Step-down P1-P2 Road Network + IC_P1_TRUMPET Reserve Ring
    if (state.showRoads && roadData) {
      const rg = svgEl("g", { opacity: 0.84, "pointer-events":"none" });
      const rOrder = Object.fromEntries((roadData.subTypes || []).map(st => [st.id, st.order ?? 10]));
      const roads = roadData.features.filter(r => r.category==="road" && r.phase<=state.phase && r.type==="polyline");
      roads.sort((a,b) => (rOrder[a.subType]??10) - (rOrder[b.subType]??10)).forEach(r => {
        const pts = r.coords.map(p=>p.join(",")).join(" ");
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
      svg.appendChild(rg);
    }

    // 3. Gather block labels (priority by area), placed after facilities.
    if (state.showLabels) {
      [...visBlocks]
        .sort((a,b) => polyArea(b.coords) - polyArea(a.coords))
        .forEach(b => {
          const [cx, cy] = polyCentroid(b.coords);
          const sel = state.selectedKind==="block" && b.id===state.selectedId;
          labelCandidates.push({
            x: cx, y: cy,
            text: b.shortName || b.name.slice(0,6),
            cls: "feat-label",
            priority: Math.min(100, Math.floor(polyArea(b.coords) / 150)),
            force: sel
          });
        });
    }

    // 4. Public Facilities (26 Facilities)
    const visFacs = data.facilities.filter(f => state.visFac[f.layer] && f.phase<=state.phase);
    visFacs.forEach(f => {
      const sel = state.selectedKind==="fac" && f.id===state.selectedId;
      const dimBySelection = hasSelection && !sel;
      const [px,py] = f.coords[0];
      const g = svgEl("g",{opacity:dimBySelection?0.38:1,class:"feat-shape fac-pin" + (sel?" sel-glow":"")});
      g.appendChild(svgEl("circle",{cx:px,cy:py,r:sel?9.5:7.2,fill:f.color,stroke:sel?"#facc15":"#ffffff","stroke-width":2.2}));
      drawFacilityGlyph(g, f.layer, px, py, sel?9.5:7.2);
      g.onmousedown = e => { if(state.tool==="add_fac") return; e.stopPropagation(); tooltip.style.display="none"; state.selectedKind="fac"; state.selectedId=f.id; render(); };
      g.onmousemove = e => {
        const fl = flMap[f.layer];
        tooltip.style.display="block"; tooltip.style.left=(e.clientX+12)+"px"; tooltip.style.top=(e.clientY+12)+"px";
        tooltip.innerHTML=`<b>${f.name}</b><span class="tip-warn">${fl?fl.name:""} · P${f.phase}</span><span class="tip-note">${f.notes}</span>`;
      };
      g.onmouseleave = () => tooltip.style.display="none";
      svg.appendChild(g);
      if (sel) {
        svg.appendChild(svgEl("circle",{cx:px,cy:py,r:9.5+5,fill:"none",stroke:"#ff8a5c","stroke-width":2.5,"pointer-events":"none"}));
      }
      if (state.showLabels) {
        labelCandidates.push({
          x: px, y: py-11,
          text: f.shortName || f.name.split("(")[0].trim().slice(0,6),
          cls: "fac-label",
          priority: 35,
          force: sel
        });
      }
    });

    const viewBounds = camera.visibleBounds(14);
    if (state.showLabels && labelCandidates.length) {
      const compact = window.matchMedia("(max-width: 1180px)").matches;
      const mid = window.matchMedia("(max-width: 1360px)").matches;
      appendPriorityLabels(svg, labelCandidates, {
        charWidth: compact ? 13 : mid ? 10.5 : 10,
        height: compact ? 21 : mid ? 16 : 14,
        bounds: viewBounds
      });
    }
    if (hasSelection) {
      const obj = state.selectedKind === "block"
        ? data.blocks.find(b => b.id === state.selectedId)
        : data.facilities.find(f => f.id === state.selectedId);
      if (obj) {
        const anchor = state.selectedKind === "block" ? polyCentroid(obj.coords) : obj.coords[0];
        appendSelectionTag(
          svg,
          `${obj.name} · P${obj.phase}`,
          anchor[0],
          anchor[1],
          { bounds: viewBounds, zoom: camera.zoom }
        );
      }
    }

    document.getElementById("count-readout").textContent = `有机弧形街区: ${visBlocks.length} 块 | 公共设施: ${visFacs.length} / ${data.facilities.length} 座`;

    const pObj = data.phases.find(p => p.id === state.phase) || data.phases[1];
    const newBlocks = visBlocks.filter(b => b.phase === state.phase).length;
    const phaseSummary = document.getElementById("phase-summary");
    if (phaseSummary) {
      const scope = state.globalPhase === 0
        ? `<small>全周期 · 本页覆盖 P1–P2</small>`
        : state.globalPhase > 2
          ? `<small>全局 P${state.globalPhase} · 本页覆盖 P1–P2</small>`
          : "";
      phaseSummary.innerHTML = `<b>${pObj.code} ${pObj.label || pObj.name}</b><span>本阶段新增 ${newBlocks} 块 · 累计 ${visBlocks.length} 块 · 设施 ${visFacs.length} 座</span>` +
        (state.phase === 2 ? `<small class="phase-new-note">橙色描边 = P2 新增街坊</small>` : "") + scope;
    }

    // 5. Vertex Editing Handles (Drag + Midpoint Insert + Right-click Delete)
    if (state.tool==="edit" && state.selectedId) {
      const obj = state.selectedKind==="block" ? data.blocks.find(b=>b.id===state.selectedId) : data.facilities.find(f=>f.id===state.selectedId);
      if (obj) {
        if (state.selectedKind==="block" && obj.coords.length >= 3) {
          for (let i=0; i<obj.coords.length; i++) {
            const a=obj.coords[i], b=obj.coords[(i+1)%obj.coords.length], mx=(a[0]+b[0])/2, my=(a[1]+b[1])/2;
            const mh = svgEl("circle",{cx:mx,cy:my,r:4.2,class:"mid-handle"});
            mh.onmousedown = e => { e.stopPropagation(); pushUndo(); obj.coords.splice(i+1,0,[Math.round(mx),Math.round(my)]); save(); render(); };
            svg.appendChild(mh);
          }
        }
        obj.coords.forEach((pt, idx) => {
          const h = svgEl("circle",{cx:pt[0],cy:pt[1],r:5.8,class:"vertex-handle"});
          h.onmousedown = e => {
            if (e.button===2) {
              e.preventDefault(); e.stopPropagation();
              if (state.selectedKind==="block" && obj.coords.length>3) { pushUndo(); obj.coords.splice(idx,1); save(); render(); }
              return;
            }
            e.stopPropagation(); pushUndo();
            const mv = ev => { const r=svg.getBoundingClientRect(); pt[0]=Math.round((ev.clientX-r.left)/r.width*1600); pt[1]=Math.round((ev.clientY-r.top)/r.height*1600); render(); };
            const up = () => { window.removeEventListener("mousemove",mv); window.removeEventListener("mouseup",up); save(); };
            window.addEventListener("mousemove",mv); window.addEventListener("mouseup",up);
          };
          h.oncontextmenu = e => e.preventDefault();
          svg.appendChild(h);
        });
      }
    }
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
    document.getElementById("f-notes").value = obj.notes || "";
    document.getElementById("wrap-zt").style.display = state.selectedKind==="block" ? "flex" : "none";
    document.getElementById("wrap-fl").style.display = state.selectedKind==="fac" ? "flex" : "none";
    if (state.selectedKind==="block") document.getElementById("f-zt").value = obj.zoneType;
    else document.getElementById("f-fl").value = obj.layer;
  }

  // Left Sidebar Controls
  const zc = document.getElementById("zone-controls"), fZt = document.getElementById("f-zt");
  const compactZones = window.matchMedia("(max-width: 1024px)").matches;
  const compactZoneShort: Record<string, string> = {
    "制造工业与仓库": "工业与仓库",
    "公园绿地与政务广场": "公园与政务",
  };
  const ZONE_GROUPS = [
    { id: "res", label: "住宅", match: /^res_/ },
    { id: "com", label: "商业", match: /^com_/ },
    { id: "off", label: "办公", match: /^off_/ },
    { id: "ind", label: "工业 / 采集", match: /^ind_/ },
    { id: "civic", label: "公园 / 政务", match: /^park_/ },
  ];
  const zoneGroupOf = (id: string) => ZONE_GROUPS.find(g => g.match.test(id)) || ZONE_GROUPS[4];
  let lastZoneGroup = "";
  data.zoneTypes.forEach(z => {
    const group = zoneGroupOf(z.id);
    if (group.id !== lastZoneGroup) {
      const heading = document.createElement("div");
      heading.className = "zone-group-title";
      const count = data.zoneTypes.filter(x => group.match.test(x.id)).length;
      heading.innerHTML = `<span>${group.label}</span><b>${count}</b>`;
      zc.appendChild(heading);
      lastZoneGroup = group.id;
    }
    const lbl = document.createElement("label"); lbl.className="zone-row";
    const short = compactZones
      ? (compactZoneShort[z.name] || String(z.name).replace(/\s*[（(].*$/, ""))
      : z.name;
    lbl.innerHTML = `<input type="checkbox" id="chk_z_${z.id}" checked/><span class="swatch" style="background:${z.color}"></span><span title="${z.name}">${short}</span>`;
    lbl.querySelector("input").onchange = e => { state.visZones[z.id]=e.target.checked; render(); };
    zc.appendChild(lbl);
    const opt = document.createElement("option"); opt.value=z.id; opt.textContent=z.name; fZt.appendChild(opt);
  });
  document.getElementById("btn-all-zones").onclick = () => {
    const allOn = data.zoneTypes.every(z => state.visZones[z.id]);
    data.zoneTypes.forEach(z => { state.visZones[z.id]=!allOn; document.getElementById("chk_z_"+z.id).checked=!allOn; });
    render();
  };

  const fc = document.getElementById("fac-controls"), fFl = document.getElementById("f-fl");
  data.facilityLayers.forEach(fl => {
    const lbl = document.createElement("label"); lbl.className="zone-row";
    lbl.innerHTML = `<input type="checkbox" id="chk_f_${fl.id}" checked/><span>${fl.name}</span>`;
    lbl.querySelector("input").onchange = e => { state.visFac[fl.id]=e.target.checked; render(); };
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
    if (state.selectedKind==="block") { obj.zoneType=document.getElementById("f-zt").value; obj.color=ztMap[obj.zoneType].color; }
    else { obj.layer=document.getElementById("f-fl").value; }
    save(); render();
  });
  document.getElementById("btn-del").onclick = () => {
    pushUndo();
    if (state.selectedKind==="block") data.blocks = data.blocks.filter(b=>b.id!==state.selectedId);
    else data.facilities = data.facilities.filter(f=>f.id!==state.selectedId);
    state.selectedId=null; save(); render();
  };

  function setPhase(phase) {
    state.phase = phase;
    state.globalPhase = phase;
    writeSharedPhase(phase);
    renderPhaseButtons(document.getElementById("phase-group"), data.phases, state.phase, setPhase);
    render();
    svg.classList.remove("phase-in");
    void svg.getBoundingClientRect();
    svg.classList.add("phase-in");
  }
  function setTool(t) {
    state.tool = t;
    document.querySelectorAll("#tool-group button").forEach(x=>x.classList.toggle("active",x.dataset.tool===t));
    viewport.classList.toggle("tool-draw", t==="add_fac");
    render();
  }
  document.querySelectorAll("#tool-group button").forEach(b => b.onclick = () => setTool(b.dataset.tool));
  document.getElementById("btn-undo").onclick = () => { if(!state.undoStack.length) return; data=JSON.parse(state.undoStack.pop()); save(); render(); };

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
      state.selectedKind="fac"; state.selectedId=id; setTool("edit"); save(); render(); return;
    }
    camera.beginPan(e);
  };
  viewport.oncontextmenu = e => e.preventDefault();
  viewport.onmousemove = e => {
    const p=camera.toMap(e.clientX,e.clientY);
    document.getElementById("coord-readout").textContent=`(${Math.round(p.x)}, ${Math.round(p.y)})`;
    document.getElementById("metric-readout").textContent=`东 ${((p.x-82)*0.01005).toFixed(2)}km · 北 ${((1513-p.y)*0.01005).toFixed(2)}km`;
  };

  document.getElementById("btn-export-json").onclick = () => downloadJSON("zoning.json", data);
  document.getElementById("btn-export-js").onclick = () => downloadText("zoning.js", "window.CS2_ZONING = " + JSON.stringify(data,null,2) + ";\n");
  document.getElementById("btn-import").onclick = () => document.getElementById("file-input").click();
  document.getElementById("file-input").onchange = e => {
    const file=e.target.files[0]; if(!file) return;
    const rd=new FileReader(); rd.onload=ev=>{ try { const p=JSON.parse(ev.target.result); if(p.blocks && p.facilities){ pushUndo(); data=p; save(); render(); } } catch(err){ alert("JSON 格式错误"); } }; rd.readAsText(file);
  };
  document.getElementById("btn-export-png").onclick = () => {
    const c=document.createElement("canvas"); c.width=1600; c.height=1600; const ctx=c.getContext("2d");
    ctx.drawImage(document.getElementById("img-master"),0,0,1600,1600);
    const img=new Image(); img.onload=()=>{ ctx.drawImage(img,0,0); const a=document.createElement("a"); a.href=c.toDataURL(); a.download=`zoning-v3-P${state.phase}.png`; a.click(); };
    img.src="data:image/svg+xml;charset=utf-8,"+encodeURIComponent(new XMLSerializer().serializeToString(svg));
  };
  document.getElementById("btn-reset").onclick = () => { if(!confirm("重置回默认 v3.0 有机街坊规划数据？")) return; clearDraft("zoning"); data=clone(workbench.zoning); state.selectedId=null; render(); };

  window.onresize = () => focusView(DEFAULT_VIEW.id);
  focusView(DEFAULT_VIEW.id);
  render();
