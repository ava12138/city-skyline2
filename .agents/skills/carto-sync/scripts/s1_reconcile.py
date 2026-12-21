"""S1 evidence ledger. No proposal application or writes to active datasets."""
from collections import Counter
import json
from math import ceil, cos, radians
from service_review import dependencies

from shapely import STRtree, get_parts
from shapely.affinity import affine_transform
from shapely.geometry import LineString, Point, shape

import content_store
import cs2_scale
from district_geometry import protected_land, twin_hills_core, twin_hills_shoulder

TYPES = {"Residential":{"res_low","res_med","res_high","res_mix"},
         "Residential, Commercial":{"res_mix"}, "Commercial":{"com_low","com_high","res_mix"},
         "Office":{"off_low","off_high"}}
# Functional candidates, not declarations of identity or completion.
POIS = {"EducationElementary":["FAC_EDU1"], "Health":["FAC_MED1"],
        "MortuaryCemetery":["FAC_MED2"],"Police":["FAC_SAF1"],"Fire":["FAC_SAF1"],
        "PowerSubstation":["FAC_UT2"],"Communication":["FAC_UT7"],
        "Park":["FAC_S1_PARK","FAC_S1_CAPE_ENTRY"]}


def parts(line,area):
    return [g for g in get_parts(line.intersection(area)) if g.geom_type=="LineString" and g.length>0]


def network(source,target,m):
    """Sample every <=8m. Require parallel local tangent, not just a nearby junction."""
    tree=STRtree([g for _,g in target])
    def tangent(g,s):
        a,b=g.interpolate(max(0,s-6/m)),g.interpolate(min(g.length,s+6/m))
        return complex(b.x-a.x,b.y-a.y)
    result=[]
    for info,g in source:
        n=ceil(g.length*m/8)
        near=Counter()
        levels=[0,0,0]
        for j in range(n):
            s=g.length*(j+.5)/n
            p=g.interpolate(s)
            v=tangent(g,s)
            choices=[]
            for i in tree.query(p.buffer(32/m)):
                dest,line=target[i]
                if info["family"]!=dest["family"]:
                    continue
                w=tangent(line,line.project(p))
                if not v or not w or abs((v*w.conjugate()).real)<cos(radians(30))*abs(v*w):
                    continue
                choices.append((line.distance(p)*m,dest["id"]))
            if choices:
                distance,key=min(choices)
                for idx,limit in enumerate((8,16,32)):
                    levels[idx]+=distance<=limit
                if distance<=16:
                    near[key]+=1
        result.append(dict(info,lengthM=round(g.length*m,3),pieces=n,hits=levels,
                           nearby=dict(near),share16=round(levels[1]/n,4)))
    return result


def stats(rows):
    out={}
    for family in sorted({r["family"] for r in rows}):
        group=[r for r in rows if r["family"]==family]
        length=sum(r["lengthM"] for r in group)
        totals=[sum(r["lengthM"]*r["hits"][i]/r["pieces"] for r in group) for i in range(3)]
        out[family]=dict(parts=len(group),lengthM=round(length),withinM=list(map(round,totals)),
                         percent=[round(t*100/length,1) for t in totals])
    return out


def run(snap,layers,transform,district,out_dir,repo_root,evidence):
    content=content_store.load_content(str(repo_root/"content"))
    m=transform.meters_per_px
    t=transform
    def features(layer):
        for i,f in enumerate(layers[layer]["features"]):
            geom=affine_transform(shape(f["geometry"]),[t.a,t.b,t.c,t.d,t.tx,t.ty])
            if not geom.is_empty and district.covers(geom.centroid):
                yield i,geom,f["properties"]
    def family(k):
        return {"road_highway":"highway","road_express":"highway","road_local":"local"}.get(k,"main")
    def plan_roads(data):
        return [(dict(id=f["id"],name=f["name"],phase=f["phase"],family=family(f["subType"])),g)
                for f in data["traffic"]["features"] if f["subType"] in cs2_scale.DEFAULT_ROAD_WIDTH_M
                and f["subType"]!="road_greenway" and f["phase"]<=1 and (f.get("retirePhase") or 6)>1
                for g in parts(LineString(f["coords"]),district)]
    plan=plan_roads(content)
    built=[(dict(id=f["id"],name=f["name"],family=family(f["subType"])),LineString(f["coords"]))
           for f in evidence["features"]]
    forward=network(built,plan,m)
    reverse=network(plan,built,m)
    old=repo_root/".plan/proposals/20261218-s1-carto-align"
    legacy={}
    if (old/"carto-roads.json").exists():
        prior=json.loads((old/"carto-roads.json").read_text("utf-8-sig"))
        legacy["sameEvidence"]=prior==json.loads(json.dumps(evidence))
        legacy["segments"]=len(prior["features"])
    if (old/"content/traffic.json").exists():
        candidate=plan_roads(content_store.load_content(str(old/"content")))
        legacy["builtToProposal"]=stats(network(built,candidate,m))
        legacy["proposalToBuilt"]=stats(network(candidate,built,m))
    blocks=[(b,cs2_scale.block_polygon(b)) for b in content["zoning"]["blocks"] if b["phase"]==1
            and (b.get("retirePhase") or 6)>1]
    blocks=[(b,p) for b,p in blocks if p is not None and district.intersection(p).area>0]
    tree=STRtree([p for _,p in blocks])
    roads=STRtree([g for _,g in built])
    protected=protected_land(content["strategy"])
    hills=twin_hills_core()
    shoulder=twin_hills_shoulder()
    dependents=content["traffic"]["features"]+content["zoning"]["facilities"]+content["zoning"]["blocks"]
    for row in reverse:
        row["referencedBy"]=sorted(f["id"] for f in dependents if row["id"] in dependencies(f))
    for row,(_,line) in zip(forward,built):
        row["protectedM"]=round(line.intersection(protected).length*m,2)
        row["hillShoulderM"]=round(line.intersection(shoulder).length*m,2)
    def road_at(c):
        i=roads.nearest(c)
        return [built[i][0]["id"],round(built[i][1].distance(c)*m,1)]
    def record(i,g,p):
        c=g.centroid
        matches=sorted(int(j) for j in tree.query(c,predicate="intersects"))
        zone=p.get("Zoning")
        status=("special" if zone not in TYPES else "outside" if not matches else
                "multiple" if len(matches)>1 else "compatible" if blocks[matches[0]][0]["zoneType"] in TYPES[zone]
                else "different")
        return dict(index=i,at=[round(c.x,3),round(c.y,3)],use=zone,asset=p.get("Asset",p.get("Name")),
                    street=p.get("Address_Street"),blocks=[blocks[j][0]["id"] for j in matches],
                    status=status,protected=protected.intersects(g),
                    hillOverlapM2=round(hills.intersection(g).area*m*m,1) if hills.intersects(g) else 0,
                    hillShoulderOverlapM2=round(shoulder.intersection(g).area*m*m,1) if shoulder.intersects(g) else 0,
                    protectedCentre=protected.covers(c),nearestRoad=road_at(c))
    buildings=[record(*row) for row in features("Building_Boundary")]
    cells=[record(*row) for row in features("Zoning_Boundary")]
    block_rows=[]
    for b,_ in blocks:
        row=dict(id=b["id"],name=b["name"],zone=b["zoneType"],access=b.get("accessRef"))
        for key,items in (("buildings",buildings),("cells",cells)):
            row[key]=Counter(a["use"] for a in items if b["id"] in a["blocks"])
        block_rows.append(row)
    sites={f["id"]:f for f in content["zoning"]["facilities"] if district.covers(Point(f["coords"][0]))}
    pois=[]
    for i,g,p in features("POI_Location"):
        tag=p.get("Category")
        candidates={k:round(g.distance(Point(sites[k]["coords"][0]))*m,1)
                    for k in POIS.get(tag,[]) if k in sites}
        pois.append(dict(index=i,category=tag,name=p.get("Name"),at=list(g.centroid.coords[0]),
                         candidateDistanceM=candidates,nearestRoad=road_at(g.centroid)))
    facilities=[dict(id=k,name=f["name"],phase=f["phase"],at=f["coords"][0],
                     access=f.get("roadAccessRef") or f.get("accessRef"),nearestRoad=road_at(Point(f["coords"][0])),
                     poiIndices=[p["index"] for p in pois if k in p["candidateDistanceM"]]) for k,f in sites.items()]
    route_count=len(layers["Route_Centerline"]["features"]) if "Route_Centerline" in layers else None
    summary=dict(builtToPlan=stats(forward),planToBuilt=stats(reverse),legacy=legacy,
                 buildings=Counter(b["status"] for b in buildings),cells=Counter(b["status"] for b in cells),
                 blocks=len(blocks),facilities=len(sites),pois=len(pois),routeCount=route_count,
                 protectedBuildings=sum(b["protected"] for b in buildings),
                 hillCoreBuildings=sum(b["hillOverlapM2"]>0 for b in buildings),
                 hillShoulderBuildings=sum(b["hillShoulderOverlapM2"]>0 for b in buildings))
    data=dict(summary=summary,builtToPlan=forward,planToBuilt=reverse,blocks=block_rows,
              facilities=facilities,pois=pois,buildings=buildings,cells=cells)
    for filename,obj in [("ledger",data),("carto-roads",evidence),("state",dict(
            contentHash=json.loads((repo_root/"manifest.json").read_text("utf8"))["contentHash"],
            layers={i["layer"]:i["sha256"] for i in snap["inventory"]},status="review-only",applied=False))]:
        (out_dir/(filename+".json")).write_text(json.dumps(obj,ensure_ascii=False,indent=2),"utf8")
    draw(out_dir,plan,built,buildings,facilities,pois,hills,m,shoulder=shoulder)
    (out_dir/"report.md").write_text(report_text(data),"utf8")
    print(json.dumps(summary,ensure_ascii=False))

def draw(out,plan,built,buildings,sites,pois,hills,m,shoulder=None):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib.collections import LineCollection
    from matplotlib.lines import Line2D
    import numpy as np
    plt.rcParams["font.sans-serif"]=["Microsoft YaHei","Noto Sans CJK SC","DejaVu Sans"]
    fig,axes=plt.subplots(1,2,figsize=(14,7.8))
    fig.subplots_adjust(left=.02,right=.98,top=.90,bottom=.11,wspace=.035)
    colors={"compatible":"#148576","different":"#b53853","outside":"#d78a27",
            "special":"#263a54","multiple":"#7b4ba0"}
    for i,ax in enumerate(axes):
        ax.set(xlim=(513,778),ylim=(887,625),aspect="equal",xticks=[],yticks=[])
        ax.set_facecolor("#f7f6f1")
        for sp in ax.spines.values():
            sp.set_visible(False)
        if shoulder is not None:
            for p in get_parts(shoulder):
                ax.fill(*p.exterior.xy,facecolor="#eef3df",ec="#8aa36f",lw=.6,ls="--")
                for hole in p.interiors:
                    ax.fill(*hole.xy,facecolor="#f7f6f1",ec="none")
        for p in get_parts(hills):
            ax.fill(*p.exterior.xy,facecolor="#d7e7c5",ec="#54723f",lw=.9)
            for hole in p.interiors:
                ax.fill(*hole.xy,facecolor="#f7f6f1",ec="none")
        if i==0:
            for data,color,style in [(plan,"#cc6550","--"),(built,"#126176","-")]:
                for family,width in (("main",1.8),("highway",1.8),("local",.95)):
                    ax.add_collection(LineCollection([g.coords for r,g in data if r["family"]==family],
                                                    colors=color,linewidths=width,linestyles=style))
            handles=[Line2D([],[],color="#cc6550",ls="--",label="P1 现行规划"),
                     Line2D([],[],color="#126176",label="Carto 实建道路")]
        else:
            ax.add_collection(LineCollection([g.coords for _,g in built],colors="#9faeb4",linewidths=.7))
            for k,label in zip(colors,["用途相容","用途不同","规划块外","非分区建筑","重叠"]):
                xy=np.array([b["at"] for b in buildings if b["status"]==k])
                if xy.size:
                    ax.scatter(*xy.T,s=10,c=colors[k],label=label,linewidths=0)
            ax.scatter(*np.array([f["at"] for f in sites]).T,s=52,marker="s",facecolors="none",
                       edgecolors="#202f44",label="规划设施")
            for p in pois:
                if p["candidateDistanceM"] and p["category"]!="Park":
                    ax.scatter(*p["at"],marker="*",s=100,c="#372652",edgecolors="white",lw=.6)
            handles=ax.get_legend_handles_labels()[0]+[Line2D([],[],color="#372652",marker="*",ls="",label="专项 POI")]
        ax.legend(handles=handles,loc="upper center",bbox_to_anchor=(.5,-.01),
                  ncol=3,frameon=False,fontsize=9)
        ax.plot([525,525+500/m],[863,863],color="#233746",lw=2)
        ax.text(525,861,"500 m",fontsize=8)
        ax.set_title(["01   彤湾  /  实建与现行规划","02   建筑用途  /  双山保护边界及设施"][i],
                     loc="left",color="#20364b",weight="bold",pad=12,fontsize=14)
    fig.savefig(out/"comparison.png",dpi=130)
    plt.close(fig)

def report_text(data):
    summary=data["summary"]
    lines=["# S1 · P1 现状与规划对账","",
           "只读核查。未应用旧提案，未修改正式数据，无备份或回滚操作。基线见 state.json。",
           "按最长 8 m 的等分小段中点比较同类道路。局部切向夹角至多 30°，方向可逆。表格给出平面接近的长度比例，不能确认道路身份、层级连通或建设阶段。","","![对照图](comparison.png)","",
           "|方向|类组|总长 m|8 m 内|16 m 内|32 m 内|","|---|---|---:|---:|---:|---:|"]
    for key,label in [("builtToPlan","实建对规划"),("planToBuilt","规划对实建"),
                      ("builtToProposal","实建对旧提案"),("proposalToBuilt","旧提案对实建")]:
        for k,item in summary.get(key,summary["legacy"].get(key,{})).items():
            pct="|".join(f"{v}%" for v in item["percent"])
            lines.append(f'|{label}|{k}|{item["lengthM"]}|{pct}|')
    lines.extend(["","## 规划道路与直接引用","","同一 ID 的区内片段合并。关联候选按命中的采样点数排序，不自动吸附。引用含后续阶段。",
                  "","|规划 ID|名称|区内 m|16 m 内|实建候选（前三）|引用对象|","|---|---|---:|---:|---|---|"])
    names={r["id"]:r["name"] for r in data["builtToPlan"]}
    for key in sorted(set(r["id"] for r in data["planToBuilt"])):
        group=[r for r in data["planToBuilt"] if r["id"]==key]
        row=group[0]
        totals=next(iter(stats(group).values()))
        matched=Counter()
        for r in group:
            for i,n in r["nearby"].items():
                matched[names[i]]+=n
        candidates="、".join(k for k,n in matched.most_common(3)) or "未命中"
        lines.append(f'|{key}|{row["name"]}|{totals["lengthM"]}|{totals["percent"][1]}%|{candidates}|{", ".join(row["referencedBy"])}|')
    lines.extend(["","## 实建道路分组","","|导出组|名称|类组|区内 m|16 m 内|保护区内 m|","|---|---|---|---:|---:|---:|"])
    for group in sorted({r["id"].rsplit("_",1)[0] for r in data["builtToPlan"]}):
        rows=[r for r in data["builtToPlan"] if r["id"].rsplit("_",1)[0]==group]
        for k,total in stats(rows).items():
            length=sum(r["protectedM"] for r in rows if r["family"]==k)
            lines.append(f'|{group}|{rows[0]["name"]}|{k}|{total["lengthM"]}|{total["percent"][1]}%|{length:.1f}|')
    lines.extend(["","## 设施","","候选按功能筛选，距离为规划点与 POI 的直线间距。无候选不代表未建。","","|ID|规划设施|规划接入|同功能候选及距离 m|","|---|---|---|---|"])
    for f in data["facilities"]:
        candidates="、".join(p["category"]+" "+str(p["candidateDistanceM"][f["id"]]) for p in data["pois"]
                             if f["id"] in p["candidateDistanceM"])
        lines.append(f'|{f["id"]}|{f["name"]}|{f["access"] or "待核"}|{candidates or "待核"}|')
    lines.extend(["","## 用地","","按中心点归属。重叠时各块均列，勿直接加总。","","|规划块|名称|类别|建筑|用途格|","|---|---|---|---|---|"])
    def counts(d):
        return "、".join(f"{k} {v}" for k,v in d.items()) or "无记录"
    for b in data["blocks"]:
        lines.append(f'|{b["id"]}|{b["name"]}|{b["zone"]}|{counts(b["buildings"])}|{counts(b["cells"])}|')
    return "\n".join(lines)+"\n"
