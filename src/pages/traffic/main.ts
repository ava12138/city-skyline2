// @ts-nocheck
import { loadWorkbenchState, clone } from "../../shared/data";
import { downloadJSON, downloadText, svgEl } from "../../shared/dom";
import { Camera } from "../../shared/camera";
import { clearDraft, loadDraft, saveDraft } from "../../shared/storage";
import type { TrafficData } from "../../shared/types";

const workbench = await loadWorkbenchState().catch((error) => {
  document.body.innerHTML = `<pre style="padding:24px;color:#fca5a5;background:#0b1120;font:14px/1.6 'Microsoft YaHei'">无法连接规划后端：${String(error?.message || error)}\n请先在项目根目录运行 start.bat</pre>`;
  throw error;
});
const CONTENT_HASH: string = workbench.manifest.contentHash;
const BUILD_ID: string = workbench.manifest.buildId;
const draftData = loadDraft<TrafficData>("traffic", CONTENT_HASH);
let data: TrafficData = draftData ?? clone(workbench.traffic);
const strat = workbench.strategy;
const icCatalog = data.interchangeCatalog || {};

  const state = {
    phase:5, phaseOnly:false, highlightReserve:false, highlightShore:false, highlightIcType:null,
    showStratRef:true, showLabels:true,
    tool:"select", selectedId:null, op:0.95, br:0.62, visSub:{},
    drawing:null, undoStack:[]
  };
  data.subTypes.forEach(s => state.visSub[s.id] = true);
  const subMap = Object.fromEntries(data.subTypes.map(s => [s.id, s]));

  const viewport = document.getElementById("viewport"), stage = document.getElementById("stage"), svg = document.getElementById("svg-main"), tooltip = document.getElementById("tooltip");
  const buildBadge = document.getElementById("build-id");
  if (buildBadge) buildBadge.textContent = BUILD_ID;
  const camera = new Camera(viewport, stage, { size:1600, minZoom:0.25, maxZoom:4.2, onChange: () => { document.getElementById("zoom-readout").textContent = Math.round(camera.zoom*100)+"%"; } });
  function focusBox(x0,y0,x1,y1){ camera.focusBox(x0,y0,x1,y1); }
  document.getElementById("tips-box").innerHTML = data.meta.noRebuildTips.map(t=>`<div class="tip-item">${t}</div>`).join("");

  function pushUndo() { state.undoStack.push(JSON.stringify(data)); if (state.undoStack.length > 25) state.undoStack.shift(); }
  function save() { try { saveDraft("traffic", data, CONTENT_HASH); document.getElementById("save-status").textContent="草稿已暂存 " + new Date().toLocaleTimeString(); } catch(e){} }
  const BMS = {
    all:[0,0,1600,1600],
    p12:[75,415,1075,1100],
    nw:[70,70,560,720],
    south:[220,910,1520,1520],
    east:[220,160,1520,1010],
    ne:[1060,70,1540,560]
  };

  function isReservedFeature(f) {
    return f.subType === "road_arterial" || f.subType === "road_interchange" || f.subType === "transit_metro" || f.subType === "transit_tram" || f.subType === "transit_bus" || f.id.startsWith("TN_") || f.style === "tunnel";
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

  function render() {
    svg.innerHTML = ""; svg.style.opacity = state.op;
    const pObj = data.phases.find(p=>p.id===state.phase);
    document.getElementById("phase-hud").textContent = `当前：${pObj.code} ${pObj.name}`;
    document.getElementById("hud-shore-legend").style.display = state.highlightShore ? "block" : "none";

    // Optional v3.1 strategy reference outlines + 5 custom gateways
    if (state.showStratRef && strat) {
      const sg = svgEl("g", {"pointer-events":"none"});
      const [px0,py0,px1,py1] = data.meta.canvas.playableRect;
      sg.appendChild(svgEl("rect",{x:px0,y:py0,width:px1-px0,height:py1-py0,fill:"none",stroke:"rgba(250,204,21,0.38)","stroke-width":2,"stroke-dasharray":"12 10"}));
      strat.features.filter(x => x.layer==="circles" || x.layer==="eco").forEach(z => {
        sg.appendChild(svgEl("polygon",{
          points:z.coords.map(p=>p.join(",")).join(" "),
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
      svg.appendChild(sg);
    }

    const feats = data.features.filter(f => state.visSub[f.subType] && (state.phaseOnly ? f.phase===state.phase : f.phase<=state.phase));
    document.getElementById("count-readout").textContent = `当前可见：${feats.length} 条宣彤五级降级交通要素 (20处降级立交)`;

    const order = {road_alley:0, road_local:1, road_collector:2, road_greenway:2.5, road_arterial:3, road_express:4, road_highway:5, road_interchange:105};
    feats.sort((a,b) => (a.type==="point"?(a.subType==="road_interchange"?105:99):(order[a.subType]??10)) - (b.type==="point"?(b.subType==="road_interchange"?105:99):(order[b.subType]??10))).forEach(f => {
      const sel = f.id === state.selectedId;
      const meta = subMap[f.subType] || {width:3, color:f.color};
      const glowReserve = state.highlightReserve && isReservedFeature(f);
      const isShoreHit = state.highlightShore && !!f.shoreType;
      const dim = (state.highlightReserve && !glowReserve) || (state.highlightShore && !isShoreHit);
      const baseOp = dim ? 0.18 : 1.0;

      if (f.type === "polyline") {
        const pts = f.coords.map(p=>p.join(",")).join(" ");
        let strokeColor = sel ? "#ffffff" : (f.style === "tunnel" && f.subType === "road_express" ? "#38bdf8" : (f.color || meta.color));
        let strokeW = sel ? meta.width + 2.4 : (glowReserve ? meta.width + 1.4 : meta.width);
        let extraClass = glowReserve ? " reserve-glow" : "";
        let dash = f.style==="tunnel"?"9 6":(f.style==="dashed"?"7 5":(f.style==="rail"?"10 4":(f.style==="greenway"?"7 4 2 4":"")));

        if (isShoreHit) {
          strokeW = meta.width + 3.2;
          if (f.shoreType === "quay") { strokeColor = "#00e5ff"; dash = ""; extraClass = " shore-quay-glow"; }
          else if (f.shoreType === "natural") { strokeColor = "#34d399"; dash = "10 5"; extraClass = " shore-nat-glow"; }
          else { strokeColor = "#fbbf24"; dash = "14 4 4 4"; extraClass = " shore-mix-glow"; }
        }

        if (f.style==="bridge" || meta.id==="road_highway" || meta.id==="air_runway") {
          svg.appendChild(svgEl("polyline",{points:pts,fill:"none",stroke:"#0f172a","stroke-width":strokeW+2.8,"stroke-linecap":"round","stroke-linejoin":"round",opacity:baseOp}));
        }
        const ln = svgEl("polyline",{
          points:pts, fill:"none", stroke:strokeColor, "stroke-width":strokeW,
          "stroke-dasharray":dash, "stroke-linecap":"round", "stroke-linejoin":"round",
          opacity:baseOp, class:"feat-shape" + extraClass
        });
        bindFeat(ln, f); svg.appendChild(ln);

        if (state.showLabels && f.subType!=="road_local" && f.subType!=="road_alley" && f.subType!=="road_greenway" && !dim) {
          const m = f.coords[Math.floor(f.coords.length/2)];
          const t = svgEl("text",{x:m[0],y:m[1]-8,class:"feat-label"}); t.textContent = f.id; svg.appendChild(t);
        }
      } else if (f.type === "point" && f.subType === "road_interchange") {
        // Distinct diamond badge for Modern Interchanges (click to inspect / double-click for real photo!)
        const [px,py] = f.coords[0];
        const g = svgEl("g", {opacity:baseOp, class:"feat-shape" + (sel || glowReserve ? " ic-pulse" : "")});
        const sz = sel ? 15 : 12.5;
        const pts = `${px},${py-sz} ${px+sz},${py} ${px},${py+sz} ${px-sz},${py}`;
        g.appendChild(svgEl("polygon",{points:pts, fill:f.color||"#f97316", stroke:sel?"#fde047":"#ffffff", "stroke-width":sel?3:2.2}));
        const codeTxt = svgEl("text",{x:px, y:py+0.5, class:"ic-pin-label"});
        codeTxt.textContent = f.icCode || "立交";
        g.appendChild(codeTxt);
        bindFeat(g, f);
        svg.appendChild(g);
        if (state.showLabels && !dim) {
          const t = svgEl("text",{x:px, y:py-18, class:"feat-label"}); t.textContent = f.id; svg.appendChild(t);
        }
      } else if (f.type === "point") {
        const [px,py] = f.coords[0];
        const c = svgEl("circle",{
          cx:px,cy:py,r:sel?10.5:(glowReserve?9.5:8), fill:f.color||meta.color, stroke:sel||glowReserve?"#fde047":"#fff",
          "stroke-width":2.5, opacity:baseOp, class:"feat-shape" + (glowReserve?" reserve-glow":"")
        });
        bindFeat(c, f); svg.appendChild(c);
        if (state.showLabels && !dim) {
          const t = svgEl("text",{x:px,y:py-14,class:"feat-label"}); t.textContent = f.id; svg.appendChild(t);
        }
      }
    });

    // Vertex editing handles
    if (state.tool==="edit" && state.selectedId) {
      const f = data.features.find(x=>x.id===state.selectedId);
      if (f) {
        if (f.type === "polyline") {
          for (let i=0; i<f.coords.length-1; i++) {
            const a=f.coords[i], b=f.coords[i+1], mx=(a[0]+b[0])/2, my=(a[1]+b[1])/2;
            const mh = svgEl("circle",{cx:mx,cy:my,r:4.5,class:"mid-handle"});
            mh.onmousedown = e => { e.stopPropagation(); pushUndo(); f.coords.splice(i+1,0,[Math.round(mx),Math.round(my)]); save(); render(); };
            svg.appendChild(mh);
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
          svg.appendChild(h);
        });
      }
    }
    if (state.drawing && state.drawing.length) {
      svg.appendChild(svgEl("polyline",{points:state.drawing.map(p=>p.join(",")).join(" "),fill:"none",stroke:"#38bdf8","stroke-width":3,"stroke-dasharray":"6 4"}));
      state.drawing.forEach(p => svg.appendChild(svgEl("circle",{cx:p[0],cy:p[1],r:4.5,fill:"#facc15"})));
    }
    renderInsp();
  }

  function bindFeat(el, f) {
    el.onmousedown = e => {
      if (state.tool.startsWith("draw_")) return;
      e.stopPropagation();
      state.selectedId = f.id;
      render();
    };
    el.ondblclick = e => {
      if (f.icType) { e.stopPropagation(); openIcModal(f.icType); }
    };
    el.onmousemove = e => {
      const meta = subMap[f.subType];
      tooltip.style.display="block"; tooltip.style.left=(e.clientX+12)+"px"; tooltip.style.top=(e.clientY+12)+"px";
      let extra = "";
      if (f.icType) extra = `<br><span style="color:#fde047;font-weight:700;">📐 点击选中后可查看现实航拍立交示例图（双击直开）</span>`;
      else if (f.shoreNote) extra = `<br><span style="color:#34d399;">🌊 ${f.shoreNote}</span>`;
      tooltip.innerHTML=`<b>${f.name}</b><br><span style="color:#38bdf8;">${meta?meta.name:""} · P${f.phase}</span><br><span style="color:#cbd5e1;">${f.notes}</span>${extra}`;
    };
    el.onmouseleave = () => tooltip.style.display="none";
  }

  function renderInsp() {
    const f = data.features.find(x=>x.id===state.selectedId);
    document.getElementById("insp-empty").style.display = f ? "none" : "block";
    document.getElementById("insp-form").style.display = f ? "block" : "none";
    if (!f) return;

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

    // Coastal shore badge
    const shoreCard = document.getElementById("shore-info-card");
    if (f.shoreType && f.shoreNote) {
      shoreCard.style.display = "block";
      const clr = f.shoreType==="quay" ? "#00e5ff" : (f.shoreType==="natural" ? "#34d399" : "#fbbf24");
      shoreCard.style.border = `1px solid ${clr}`;
      shoreCard.innerHTML = `<div style="font-weight:700;color:${clr};margin-bottom:3px;">🌊 临海岸线工程标准</div><div style="color:#e2e8f0;">${f.shoreNote}</div>`;
    } else {
      shoreCard.style.display = "none";
    }

    document.getElementById("f-name").value = f.name;
    document.getElementById("f-sub").value = f.subType;
    document.getElementById("f-phase").value = f.phase;
    document.getElementById("f-style").value = f.style || "solid";
    document.getElementById("f-notes").value = f.notes;
  }

  const cc = document.getElementById("cat-controls"), fSub = document.getElementById("f-sub");
  data.categories.forEach(cat => {
    const hdr = document.createElement("div"); hdr.className="cat-header";
    hdr.innerHTML = `<span>${cat.name}</span><button style="padding:1px 6px;font-size:11px;">全选/关</button>`;
    const subs = data.subTypes.filter(s=>s.category===cat.id);
    hdr.querySelector("button").onclick = () => {
      const allOn = subs.every(s=>state.visSub[s.id]);
      subs.forEach(s => { state.visSub[s.id]=!allOn; document.getElementById("chk_"+s.id).checked=!allOn; });
      render();
    };
    cc.appendChild(hdr);
    subs.forEach(s => {
      const lbl = document.createElement("label"); lbl.className="sub-row";
      lbl.innerHTML = `<input type="checkbox" id="chk_${s.id}" checked/><span class="line-swatch" style="background:${s.color}"></span><span>${s.name}</span>`;
      lbl.querySelector("input").onchange = e => { state.visSub[s.id]=e.target.checked; render(); };
      cc.appendChild(lbl);
      const opt = document.createElement("option"); opt.value=s.id; opt.textContent=s.name; fSub.appendChild(opt);
    });
  });

  document.getElementById("chk-strategy-ref").onchange = e => { state.showStratRef=e.target.checked; render(); };
  document.getElementById("chk-labels").onchange = e => { state.showLabels=e.target.checked; render(); };

  ["f-name","f-sub","f-phase","f-style","f-notes"].forEach(id => document.getElementById(id).onchange = () => {
    const f = data.features.find(x=>x.id===state.selectedId); if(!f) return;
    pushUndo();
    f.name = document.getElementById("f-name").value;
    f.subType = document.getElementById("f-sub").value;
    f.category = subMap[f.subType].category;
    f.color = subMap[f.subType].color;
    f.phase = parseInt(document.getElementById("f-phase").value,10);
    f.style = document.getElementById("f-style").value;
    f.notes = document.getElementById("f-notes").value;
    save(); render();
  });
  document.getElementById("btn-del").onclick = () => { pushUndo(); data.features=data.features.filter(x=>x.id!==state.selectedId); state.selectedId=null; save(); render(); };

  document.querySelectorAll("#bm-group button").forEach(b => b.onclick = () => {
    document.querySelectorAll("#bm-group button").forEach(x=>x.classList.toggle("active",x===b));
    focusBox(...BMS[b.dataset.bm]);
  });
  document.querySelectorAll("#phase-group button").forEach(b => b.onclick = () => {
    state.phase = parseInt(b.dataset.phase,10);
    document.querySelectorAll("#phase-group button").forEach(x=>x.classList.toggle("active",x===b));
    render();
  });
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
    state.drawing=null; state.selectedId=id; setTool("edit"); save(); render();
  }
  document.getElementById("btn-finish").onclick = commitDraw;
  document.getElementById("btn-undo").onclick = () => { if(!state.undoStack.length) return; data=JSON.parse(state.undoStack.pop()); save(); render(); };
  window.addEventListener("keydown", e => {
    if (e.key==="Escape") {
      if (modalBg.style.display==="flex") { closeIcModal(); return; }
      if (state.drawing) { state.drawing=null; render(); }
    }
    if (e.key==="Enter" && state.drawing) commitDraw();
  });

  document.getElementById("op-slider").oninput = e => { state.op=e.target.value/100; document.getElementById("op-val").textContent=e.target.value+"%"; render(); };
  document.getElementById("br-slider").oninput = e => { state.br=e.target.value/100; document.getElementById("br-val").textContent=e.target.value+"%"; document.getElementById("img-master").style.filter=`brightness(${state.br})`; };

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
      state.selectedId=id; setTool("edit"); save(); render(); return;
    }
    camera.beginPan(e);
  };
  viewport.oncontextmenu = e => e.preventDefault();
  viewport.onmousemove = e => {
    const p=camera.toMap(e.clientX,e.clientY);
    document.getElementById("coord-readout").textContent=`(${Math.round(p.x)}, ${Math.round(p.y)})`;
    document.getElementById("metric-readout").textContent=`东 ${((p.x-82)*0.01005).toFixed(2)}km · 北 ${((1513-p.y)*0.01005).toFixed(2)}km`;
  };

  document.getElementById("btn-export-json").onclick = () => downloadJSON("traffic.json", data);
  document.getElementById("btn-export-js").onclick = () => downloadText("traffic.js", "window.CS2_TRAFFIC = " + JSON.stringify(data,null,2) + ";\n");
  document.getElementById("btn-import").onclick = () => document.getElementById("file-input").click();
  document.getElementById("file-input").onchange = e => {
    const file=e.target.files[0]; if(!file) return;
    const rd=new FileReader(); rd.onload=ev=>{ try { const p=JSON.parse(ev.target.result); if(p.features){ pushUndo(); data=p; save(); render(); } } catch(err){ alert("JSON 格式错误"); } }; rd.readAsText(file);
  };
  document.getElementById("btn-export-png").onclick = () => {
    const c=document.createElement("canvas"); c.width=1600; c.height=1600; const ctx=c.getContext("2d");
    ctx.filter=`brightness(${state.br})`; ctx.drawImage(document.getElementById("img-master"),0,0,1600,1600); ctx.filter="none";
    const img=new Image(); img.onload=()=>{ ctx.globalAlpha=state.op; ctx.drawImage(img,0,0); const a=document.createElement("a"); a.href=c.toDataURL(); a.download=`xuantong-traffic-v3.3-P${state.phase}.png`; a.click(); };
    img.src="data:image/svg+xml;charset=utf-8,"+encodeURIComponent(new XMLSerializer().serializeToString(svg));
  };
  document.getElementById("btn-reset").onclick = () => { if(!confirm("重置回默认宣彤市 v3.3 五级逐级降级路网数据？")) return; clearDraft("traffic"); data=clone(workbench.traffic); state.selectedId=null; render(); };

  window.onresize = () => focusBox(...BMS.p12);
  focusBox(...BMS.p12);
  render();
