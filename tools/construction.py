"""Construction studies stay outside content. Local x east, y north, metres."""
from pathlib import Path
from copy import deepcopy
import hashlib
import json
import math
import re

from shapely.geometry import LineString, Polygon
from shapely import get_parts
from shapely.affinity import affine_transform
import cs2_scale as scale
import facility_fit
from district_geometry import protected_land, mask_shape

ROOT = Path(__file__).resolve().parents[1]


def simple_parts(poly):
    """Split holes without filling the land inside a ring (Shapely 2.0)."""
    from shapely.ops import split
    if not poly.interiors:
        yield poly
        return
    x = Polygon(poly.interiors[0]).representative_point().x
    _, bottom, _, top = poly.bounds
    pieces = split(poly, LineString([(x,bottom-1),(x,top+1)]))
    if len(pieces.geoms)<2:
        raise ValueError("unable to split polygon")
    for part in pieces.geoms:
        yield from simple_parts(part)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read(path):
    return json.loads(path.read_text("utf-8-sig"))


def token(value):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", value):
        raise ValueError("expected a simple ID")
    return value


def spacing(width_a, width_b, depths, yard=0):
    if min(width_a,width_b)<=0 or yard<0 or not 1<=len(depths)<=2 or any(
            type(d) is not int or not 1<=d<=6 for d in depths):
        raise ValueError("invalid section")
    return (width_a+width_b)/2 + sum(depths)*scale.CELL_M + yard


def prepare(source, content, phase):
    import terrain
    from scipy.ndimage import map_coordinates
    c=deepcopy(source)
    roads=c.setdefault("roads",[])
    origin=c.get("originPx")
    sample=None
    if origin is not None:
        ox,oy=origin
        m=scale.METERS_PER_PX
        if not (0<=ox<1600 and 0<=oy<1600):
            raise ValueError("outside master")
        base={r["id"]:r for r in content["traffic"]["features"]}
        def active(r):
            return (r.get("phase") or 1)<=phase<(r.get("retirePhase") or 6)
        for rid in c.get("roadIds",[]):
            r=base[rid]
            if not active(r):
                raise ValueError("inactive road "+rid)
            roads.append(dict(r,coords=[[(x-ox)*m,(oy-y)*m] for x,y in r["coords"]],source="plan"))
        rasters=terrain.load_derived_rasters()
        def sample(x,y):
            u,v=ox+x/m,oy-y/m
            if not (0<=u<1600 and 0<=v<1600):
                return None
            z=float(map_coordinates(rasters["elev1600"],[[v],[u]],order=1,mode="nearest")[0])
            return z if math.isfinite(z) else None
        # Clip the protected areas and raster water mask to the working window.
        from shapely.geometry import box
        master=[(ox+x/m,oy-y/m) for r in roads for x,y in r["coords"]]
        if not master or any(not(0<=x<1600 and 0<=y<1600) for x,y in master):
            raise ValueError("invalid master extent")
        xs,ys=zip(*master)
        bounds=(max(0,int(min(xs))-12),max(0,int(min(ys))-12),
                min(1600,int(max(xs))+13),min(1600,int(max(ys))+13))
        window=box(*bounds)
        protected=protected_land(content["strategy"]).intersection(window)
        water=mask_shape(rasters["depth1600"]>0,bounds)
        for poly in get_parts(affine_transform(protected.union(water),[m,0,0,-m,-ox*m,oy*m])):
            if poly.geom_type!="Polygon" or poly.is_empty:
                continue
            pieces=simple_parts(poly)
            c.setdefault("exclusions",[]).extend([list(p.exterior.coords) for p in pieces])
        # Neighbouring planned streets are obstacles, never implicit junctions.
        known={r["id"] for r in roads}|set(c.get("replaces",[]))
        for r in base.values():
            if r["id"] in known or not active(r) or r.get("subType") not in scale.DEFAULT_ROAD_WIDTH_M:
                continue
            line=scale.road_linestring(r)
            if line and window.intersects(line):
                width,_=scale.road_width_m(r)
                shape=affine_transform(line.buffer(width/2/m).intersection(window),[m,0,0,-m,-ox*m,oy*m])
                for p in get_parts(shape):
                    if p.geom_type!="Polygon" or p.is_empty:
                        continue
                    parts=simple_parts(p)
                    c.setdefault("exclusions",[]).extend([list(a.exterior.coords) for a in parts])
    elif c.get("roadIds"):
        raise ValueError("roadIds require originPx")
    for key in ("roads","nodes","links","trips","frontages","lots"):
        ids=[x["id"] for x in c.setdefault(key,[])]
        if len(set(ids))!=len(ids) or any(not isinstance(i,str) or not i for i in ids):
            raise ValueError("invalid or duplicate ID in "+key)
    for r in roads:
        width,src=scale.road_width_m(r)
        if not width or not math.isfinite(width) or ("widthM" in r and src!="override"):
            raise ValueError("unknown type or invalid width: "+r["id"])
        r.update(widthM=width,widthSource=src)
        measured=r.get("measuredWidthM")
        if measured is not None:
            if not isfinite(measured) or measured<=0:
                raise ValueError("invalid measured width")
            r["widthDeltaM"]=round(measured-width,3)
        r.setdefault("structure","ground" if not r.get("level") else "unknown")
        r.setdefault("level",0)
        r.setdefault("source","candidate")
        line=LineString(r["coords"])
        if not line.is_valid or line.length<=0:
            raise ValueError("invalid line "+r["id"])
        r["lengthM"]=round(line.length,3)
        if "carriagewaysM" in r:
            a,b=r["carriagewaysM"]
            if min(a,b)<=0 or r["medianM"]<0:
                raise ValueError("invalid divided width")
            r["totalM"]=a+b+r["medianM"]
            if not math.isclose(width,r["totalM"]):
                raise ValueError("resolve split and combined widths before trial: "+r["id"])
    assets=None
    for f in c["frontages"]:
        if f["roadId"] not in {r["id"] for r in roads} or f["side"] not in ("left","right"):
            raise ValueError("invalid frontage "+f["id"])
        if f.get("assetId"):
            if assets is None:
                assets=facility_fit.catalog()
            asset=facility_fit.select_asset(assets,f["assetId"])
            for k in ("widthCells","depthCells"):
                if f.get(k,asset[k])!=asset[k]:
                    raise ValueError("asset dimension conflict")
                f[k]=asset[k]
        if any(type(f[k]) is not int or f[k]<1 for k in ("widthCells","depthCells")) or f["depthCells"]>6:
            raise ValueError("invalid cell dimensions")
    for lot in c["lots"]:
        c.setdefault("exclusions",[]).append(lot["footprint"])
    return c,sample


def analyze(case,sample=None):
    import construction_grid, construction_grade, construction_access
    grid=construction_grid.analyze(case)
    placed=[dict(id=f'{f["id"]}/{i}',footprint=p)
            for f in grid["frontages"] for i,p in enumerate(f["footprints"])]
    grade=construction_grade.analyze(dict(case,lots=case["lots"]+placed),sample)
    access=construction_access.analyze(case)
    if "before" in case:
        old=construction_access.analyze(case["before"])
        def index(report):
            return {row["id"]:row for row in report["trips"]}
        a,b=index(old),index(access)
        access["changes"]=[dict(id=k,before=a.get(k),after=b.get(k)) for k in sorted(a.keys()|b.keys())
                           if a.get(k)!=b.get(k)]
        access["previousIssues"]=old["issues"]
    return dict(grid=grid,grade=grade,access=access,
                sections=[spacing(**s) for s in case.get("sections",[])])


def run(args, load_content, apply_operations):
    content=load_content()
    manifest=read(ROOT/"manifest.json")
    source=args.example or args.replay or Path(args.case).stem
    out=ROOT/".plan"/"construction"/token(args.name or source)
    if not out.resolve().is_relative_to((ROOT/".plan"/"construction").resolve()):
        raise ValueError("invalid output path")
    out.mkdir(parents=True,exist_ok=True)
    inputs=dict(phase=args.phase,contentHash=manifest["contentHash"],
                assets={p.name:digest(p) for p in (ROOT/"data"/"cs2-assets").glob("*.json")},
                terrain=None,carto=None)
    if args.replay:
        if args.against:
            raise ValueError("--replay already compares against the current plan")
        import service_review, construction_delta
        path=ROOT/".plan"/"proposals"/token(args.replay)/"proposal.json"
        proposal=read(path)
        after,_=apply_operations(content,proposal.get("operations") or proposal["changes"])
        report=dict(delta=construction_delta.compare(content,after,args.phase),
                    services=service_review.compare(content,after),
                    siteChanges=facility_fit.review_delta(content,after))
        inputs.update(proposal=args.replay,sha256=digest(path))
        case=None
    else:
        if args.example:
            from construction_examples import examples
            raw=examples()[args.example]
        else:
            raw=read(Path(args.case))
        if not isinstance(raw,dict) or raw.get("phase",args.phase)!=args.phase:
            raise ValueError("invalid case or phase mismatch")
        case,sample=prepare(raw,content,args.phase)
        inputs.update(synthetic=bool(args.example),carto=case.get("carto"),
                      sha256=hashlib.sha256(json.dumps(raw,sort_keys=True).encode()).hexdigest())
        if sample:
            inputs["terrain"]=read(ROOT/"content"/"map.json")["terrain"]["derived"]
        report=analyze(case,sample)
        report["scenario"]=case
        report["inputs"]=inputs
        if args.against:
            prior=out.parent/token(args.against)
            if prior==out:
                raise ValueError("use a distinct --name to preserve baseline")
            baseline=read(prior/"report.json")
            report["comparison"]=compare_runs(baseline,report)
        if not args.no_plot:
            import construction_draw
            construction_draw.render(case,report,out/"sheet.png")
    report["inputs"]=inputs
    encoded=json.dumps(report,ensure_ascii=False,allow_nan=False,indent=2)
    (out/"report.json").write_text(encoded,"utf8")
    (out/"review.md").write_text(review(case,report),"utf8")
    print(encoded if args.json else str(out/"review.md"))
    return 0

def compare_runs(a,b):
    for k in ("phase","contentHash","terrain","carto","assets","synthetic"):
        if a["inputs"][k]!=b["inputs"][k]:
            raise ValueError("different baseline: "+k)
    for k in ("originPx","boundary","scope","serviceGoal"):
        if a["scenario"].get(k)!=b["scenario"].get(k):
            raise ValueError("different study scope: "+k)
    if not a["scenario"].get("scope") or not a["scenario"].get("serviceGoal"):
        raise ValueError("set matching scope and serviceGoal before comparing")
    diff={"baseline":a["inputs"]["sha256"]}
    for group,key,fields in (("grid","frontages",("count","minDepthCells","longestM","conflicts")),
                             ("access","trips",("mode","reachable","distanceM","path")),
                             ("grade","roads",("maxAbsDesignPct","overLimitM")),
                             ("grade","lots",("frontRise","depthRise","entryGround"))):
        def select(report):
            return {r["id"]:{f:r.get(f) for f in fields} for r in report[group][key]}
        old,new=select(a),select(b)
        diff[key]=[dict(id=k,before=old.get(k),after=new.get(k)) for k in sorted(old.keys()|new.keys())
                   if old.get(k)!=new.get(k)]
    return diff


def review(case,report):
    info=report["inputs"]
    lines=["# 施工推演 · P%d"%info["phase"],"", "规划基线 "+info["contentHash"][:12]+" · 输入 "+info["sha256"][:12],""]
    if case is None:
        import service_review
        lines.extend(["只读回放，未写回规划。覆盖按开通阶段估算，与所选阶段的依赖变化分列。",""])
        lines.append("新增断引候选 %d 项，已解除 %d 项。"%(
            len(report["delta"]["introduced"]),len(report["delta"]["resolved"])))
        lines.extend(service_review.summary(report["services"]))
        lines.extend(facility_fit.summary(report["siteChanges"]))
        lines.extend(["","站点、设施开口和断引的逐项变化见 report.json 的 delta 与 services。"])
    else:
        lines.append("合成场景，不能据此定位施工。" if info["synthetic"] else
                     "按工作台地形复核，实际入口与坡折待试建。" if info["terrain"] else
                     "局部米制场景，缺少地形配准，地面高程未知。")
        lines.extend(["","## 道路与入口","","|道路|长度 m|路幅 m|来源|层|","|---|---:|---:|---|---:|"])
        for r in case["roads"]:
            lines.append(f'|{r["id"]}|{r["lengthM"]:.1f}|{r["widthM"]}|{r["widthSource"]}|{r["level"]}|')
        for r in case["roads"]:
            if r.get("widthDeltaM"):
                lines.append(f'\n- {r["id"]} 实测路幅与计算值相差 {r["widthDeltaM"]} m，复核断面后再施工。')
        for lot in case["lots"]:
            lines.append(f'\n- {lot["id"]} 入口 {lot.get("entry") or "待核"}')
        lines.extend(["","## 逐侧试排","","|路侧|目标格数|几何可放栋数|","|---|---|---:|"])
        counts={f["id"]:f["count"] for f in report["grid"]["frontages"]}
        for f in case["frontages"]:
            lines.append(f'|{f["id"]} · {f["roadId"]} {f["side"]}|{f["widthCells"]}×{f["depthCells"]}|{counts[f["id"]]}|')
        lines.extend(["","## 分层通行","","|行程|直线 m|可走距离 m|","|---|---:|---:|"])
        for t in report["access"]["trips"]:
            lines.append(f'|{t["id"]}|{t["straightM"]}|{t["distanceM"] if t["reachable"] else "图上不通"}|')
        if not case["trips"]:
            lines.append("\n未给行程，实际可达性未知。")
        lines.extend(["","## 试建顺序","",
                      "1. 复核已建端点标高、分层和保护边界，先放样路口平台及桥坡。",
                      "2. 从已建接点铺骨架，留出大设施、升降级与公交站位，再铺接入道路。",
                      "3. 按表中顺序试划，复查内弯与街角争格。检查门口、后缘和车行转向。",
                      "4. 逐条实走换乘与无障碍路径，导出 Carto 对照偏差。"])
        lines.extend(["","## 误差与待核","","几何排布不保证生长。道路等级、入口方向、格网相位、实际交通量和寻路需在游戏中核验。"])
        for r in report["grade"]["roads"]:
            pts=r["samples"]
            if not pts or any(t.get("design") is None or t.get("ground") is None for t in pts):
                lines.append(f'- {r["id"]} 地面或设计高程不完整。')
        for n in report["access"]["junctions"]:
            for arm in n["approaches"]:
                if arm["overflow"]:
                    lines.append(f'- {n["id"]} / {arm["link"]} 排队需求超过可用长度。')
        for g in report["grade"]["clearances"]:
            lines.append(f'- {g["upper"]} 跨 {g["lower"]} 净空 {g["clearanceM"]} m，满足输入要求 {g["sufficient"]}。')
        for pair in report["access"]["freightWalkConflicts"]:
            lines.append("- 货运与步行同层相交，复核 " + " / ".join(pair))
        lines.append("逐桩高程、建筑四角、剩余面宽、节点及路径信息见 report.json。")
    if "comparison" in report:
        delta=report["comparison"]
        lines.extend(["","## 同范围对照","","基准输入 "+delta["baseline"][:12]])
        for key in ("frontages","trips","roads","lots"):
            lines.append(f'- {key} 有 {len(delta[key])} 项变化，逐 ID 前后值见 report.json 的 comparison。')
    return "\n".join(lines)+"\n"
