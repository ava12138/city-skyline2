// @ts-nocheck
import { loadWorkbenchState, clone } from "../../shared/data";
import { downloadJSON, downloadText, svgEl } from "../../shared/dom";
import { Camera } from "../../shared/camera";
import { clearDraft, loadDraft, saveDraft } from "../../shared/storage";
import type { ZoningData } from "../../shared/types";

const workbench = await loadWorkbenchState().catch((error) => {
  document.body.innerHTML = `<pre style="padding:24px;color:#fca5a5;background:#0b1120;font:14px/1.6 'Microsoft YaHei'">无法连接规划后端：${String(error?.message || error)}\n请先在项目根目录运行 start.bat</pre>`;
  throw error;
});
const CONTENT_HASH: string = workbench.manifest.contentHash;
const BUILD_ID: string = workbench.manifest.buildId;
const draftData = loadDraft<ZoningData>("zoning", CONTENT_HASH);
let data: ZoningData = draftData ?? clone(workbench.zoning);
const roadData = workbench.traffic;
const stratData = workbench.strategy;

  const state = {
    phase:2, tool:"select", selectedId:null, selectedKind:null,
    op:0.84, br:0.72, showRoads:true, showStrat:false, showLabels:true,
    visZones:{}, visFac:{}, undoStack:[]
  };
  data.zoneTypes.forEach(z => state.visZones[z.id] = true);
  data.facilityLayers.forEach(f => state.visFac[f.id] = true);
  const ztMap = Object.fromEntries(data.zoneTypes.map(z => [z.id, z]));
  const flMap = Object.fromEntries(data.facilityLayers.map(f => [f.id, f]));

  const viewport = document.getElementById("viewport"), stage = document.getElementById("stage"), svg = document.getElementById("svg-main"), tooltip = document.getElementById("tooltip");
  const buildBadge = document.getElementById("build-id");
  if (buildBadge) buildBadge.textContent = BUILD_ID;
  const camera = new Camera(viewport, stage, { size:1600, minZoom:0.3, maxZoom:4.8, onChange: () => { document.getElementById("zoom-readout").textContent = Math.round(camera.zoom*100)+"%"; } });
  function focusBox(x0,y0,x1,y1){ camera.focusBox(x0,y0,x1,y1); }
  document.getElementById("tips-box").innerHTML = data.meta.zoningPrinciples.map(t=>`<div class="tip-item">${t}</div>`).join("");

  function pushUndo() { state.undoStack.push(JSON.stringify(data)); if (state.undoStack.length > 25) state.undoStack.shift(); }
  function save() { try { saveDraft("zoning", data, CONTENT_HASH); document.getElementById("save-status").textContent="草稿已暂存 " + new Date().toLocaleTimeString(); } catch(e){} }
  const BMS = {
    p1:[505,650,815,935],
    p12:[75,420,1055,1145],
    cbd:[335,690,610,895],
    east:[720,760,1055,1100],
    west:[80,425,375,1140]
  };

  function polyCentroid(pts) { return [pts.reduce((s,p)=>s+p[0],0)/pts.length, pts.reduce((s,p)=>s+p[1],0)/pts.length]; }

  function render() {
    svg.innerHTML = "";
    document.getElementById("phase-hud").textContent = state.phase===1
      ? "当前：仅看 P1 起步期 (0-5k人 · S1 双山湾弧形老城)"
      : "当前：P1+P2 完整展开（老城工业洗白 + 主CBD + 西门户 + 东湾半岛 S3）";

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
      const poly = svgEl("polygon", {
        points: b.coords.map(p=>p.join(",")).join(" "),
        fill: meta.color, "fill-opacity": 0.46,
        stroke: sel ? "#ffffff" : meta.color, "stroke-width": sel ? 3.2 : 1.7,
        "stroke-linejoin": "round",
        class: "feat-shape"
      });
      poly.onmousedown = e => { if(state.tool==="add_fac") return; e.stopPropagation(); state.selectedKind="block"; state.selectedId=b.id; render(); };
      poly.onmousemove = e => {
        tooltip.style.display="block"; tooltip.style.left=(e.clientX+12)+"px"; tooltip.style.top=(e.clientY+12)+"px";
        tooltip.innerHTML=`<b>${b.name}</b><br><span style="color:#38bdf8;">${meta.name||""} · P${b.phase}</span><br><span style="color:#cbd5e1;">${b.notes}</span>`;
      };
      poly.onmouseleave = () => tooltip.style.display="none";
      zg.appendChild(poly);
    });
    svg.appendChild(zg);

    // 2. Underlay v3.3 Step-down P1-P2 Road Network + IC_P1_TRUMPET Reserve Ring
    if (state.showRoads && roadData) {
      const rg = svgEl("g", { opacity: 0.84, "pointer-events":"none" });
      const rOrder = {road_alley:0, road_local:1, road_collector:2, road_arterial:3, road_express:4, road_highway:5};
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
      // Highlight P1 Roundabout -> P2 Trumpet Interchange reserve ring
      rg.appendChild(svgEl("circle",{cx:715,cy:846,r:20,fill:"rgba(249,115,22,0.12)",stroke:"#fb923c","stroke-width":1.6,"stroke-dasharray":"5 4"}));
      svg.appendChild(rg);
    }

    // 3. Block Labels (rendered cleanly above roads)
    if (state.showLabels) {
      const lg = svgEl("g", {"pointer-events":"none"});
      visBlocks.forEach(b => {
        const [cx, cy] = polyCentroid(b.coords);
        const t = svgEl("text",{x:cx,y:cy,class:"feat-label"});
        t.textContent = b.shortName || b.name.slice(0,6);
        lg.appendChild(t);
      });
      svg.appendChild(lg);
    }

    // 4. Public Facilities (26 Facilities)
    const visFacs = data.facilities.filter(f => state.visFac[f.layer] && f.phase<=state.phase);
    visFacs.forEach(f => {
      const sel = state.selectedKind==="fac" && f.id===state.selectedId;
      const [px,py] = f.coords[0];
      const c = svgEl("circle",{cx:px,cy:py,r:sel?9.5:7.2,fill:f.color,stroke:sel?"#facc15":"#ffffff","stroke-width":2.2,class:"feat-shape"});
      c.onmousedown = e => { if(state.tool==="add_fac") return; e.stopPropagation(); state.selectedKind="fac"; state.selectedId=f.id; render(); };
      c.onmousemove = e => {
        const fl = flMap[f.layer];
        tooltip.style.display="block"; tooltip.style.left=(e.clientX+12)+"px"; tooltip.style.top=(e.clientY+12)+"px";
        tooltip.innerHTML=`<b>${f.name}</b><br><span style="color:#fbbf24;">${fl?fl.name:""} · P${f.phase}</span><br><span style="color:#cbd5e1;">${f.notes}</span>`;
      };
      c.onmouseleave = () => tooltip.style.display="none";
      svg.appendChild(c);
      if (state.showLabels) {
        const t = svgEl("text",{x:px,y:py-11,class:"fac-label"});
        t.textContent = f.shortName || f.name.split("(")[0].trim().slice(0,6);
        svg.appendChild(t);
      }
    });

    document.getElementById("count-readout").textContent = `有机弧形街区: ${visBlocks.length} 块 | 公共设施: ${visFacs.length} 座`;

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
  data.zoneTypes.forEach(z => {
    const lbl = document.createElement("label"); lbl.className="zone-row";
    lbl.innerHTML = `<input type="checkbox" id="chk_z_${z.id}" checked/><span class="swatch" style="background:${z.color}"></span><span>${z.name}</span>`;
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

  document.querySelectorAll("#bm-group button").forEach(b => b.onclick = () => {
    document.querySelectorAll("#bm-group button").forEach(x=>x.classList.toggle("active",x===b));
    focusBox(...BMS[b.dataset.bm]);
  });
  document.querySelectorAll("#phase-group button").forEach(b => b.onclick = () => {
    state.phase = parseInt(b.dataset.phase,10);
    document.querySelectorAll("#phase-group button").forEach(x=>x.classList.toggle("active",x===b));
    render();
  });
  function setTool(t) {
    state.tool = t;
    document.querySelectorAll("#tool-group button").forEach(x=>x.classList.toggle("active",x.dataset.tool===t));
    viewport.classList.toggle("tool-draw", t==="add_fac");
    render();
  }
  document.querySelectorAll("#tool-group button").forEach(b => b.onclick = () => setTool(b.dataset.tool));
  document.getElementById("btn-undo").onclick = () => { if(!state.undoStack.length) return; data=JSON.parse(state.undoStack.pop()); save(); render(); };

  document.getElementById("op-slider").oninput = e => { state.op=e.target.value/100; document.getElementById("op-val").textContent=e.target.value+"%"; render(); };
  document.getElementById("br-slider").oninput = e => { state.br=e.target.value/100; document.getElementById("br-val").textContent=e.target.value+"%"; document.getElementById("img-master").style.filter=`brightness(${state.br})`; };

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
    ctx.filter=`brightness(${state.br})`; ctx.drawImage(document.getElementById("img-master"),0,0,1600,1600); ctx.filter="none";
    const img=new Image(); img.onload=()=>{ ctx.drawImage(img,0,0); const a=document.createElement("a"); a.href=c.toDataURL(); a.download=`zoning-v3-P${state.phase}.png`; a.click(); };
    img.src="data:image/svg+xml;charset=utf-8,"+encodeURIComponent(new XMLSerializer().serializeToString(svg));
  };
  document.getElementById("btn-reset").onclick = () => { if(!confirm("重置回默认 v3.0 有机街坊规划数据？")) return; clearDraft("zoning"); data=clone(workbench.zoning); state.selectedId=null; render(); };

  window.onresize = () => focusBox(...BMS.p12);
  focusBox(...BMS.p12);
  render();
