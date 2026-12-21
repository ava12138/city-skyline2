"""Local metric trial placement. No CS2 growth or traffic simulator."""
from collections import Counter
from math import floor

from shapely import STRtree, union_all
from shapely.geometry import LineString, Polygon, Point

from cs2_scale import CELL_M as C


def clearance(line, station, sign, half, width, depth):
    a,b=(line.interpolate(station+d) for d in (0,width))
    length=a.distance(b)
    if length<1e-6:
        return None
    u,v=(b.x-a.x)/length,(b.y-a.y)/length
    x,y=(a.x+b.x-width*u)/2,(a.y+b.y-width*v)/2
    return Polygon([(x+u*s-sign*v*t,y+v*s+sign*u*t) for s,t in
                    [(0,half),(width,half),(width,half+depth),(0,half+depth)]])


def analyze(case):
    roads={r["id"]:r for r in case["roads"]}
    axes={k:LineString(r["coords"]) for k,r in roads.items()}
    obstacles=[(l.buffer(roads[k]["widthM"]/2,cap_style=2),"road")
               for k,l in axes.items() if not roads[k].get("level",0)]
    obstacles.extend((Polygon(p),"reserved") for p in case.get("exclusions",[]))
    if any(not g.is_valid for g,_ in obstacles):
        raise ValueError("invalid road or exclusion boundary")
    tree=STRtree([g for g,_ in obstacles])

    def blocked(p,boundary):
        if p is None:
            return "turn"
        if boundary is not None and not boundary.covers(p):
            return "outside"
        for i in tree.query(p,predicate="intersects"):
            g,kind=obstacles[i]
            if p.intersection(g).area>1e-5:
                return kind
        return None

    def trial(f):
        r=roads[f["roadId"]]
        l=axes[f["roadId"]]
        a,b=f.get("startM",0)+f.get("offsetM",0),min(l.length,f.get("endM",l.length))
        if not 0<=a<b:
            raise ValueError("invalid station range "+f["id"])
        sign=1 if f["side"]=="left" else -1
        half=r["widthM"]/2
        w,d=f["widthCells"]*C,f["depthCells"]*C
        boundary=f.get("boundary",case.get("boundary"))
        zone=Polygon(boundary).buffer(1e-6) if boundary else None
        if case.get("boundary") and f.get("boundary"):
            zone=zone.intersection(Polygon(case["boundary"]).buffer(1e-6))
        allowed=r["subType"] in ("road_local","road_collector") or (
            r["subType"]=="road_arterial" and f.get("use") in ("commercial","office","civic"))
        result=dict(id=f["id"],lengthM=round(b-a,3),depths=[],runs=[],losses={})
        if not allowed or r.get("level",0) or r.get("structure","ground")!="ground":
            result.update(minDepthCells=None,longestM=0,endRemainderM=None)
            result["losses"]["noFrontage"]=1
            return result,[[]]
        n=floor((b-a+1e-6)/C)
        losses=Counter()
        candidates=[]
        run=None
        for j in range(n):
            s=a+j*C
            # Geometric estimate. Move the tangent rectangle slightly outward
            # on a curved kerb; do not shrink its width or depth.
            def fit(width,depth):
                for extra in (0,.25,.5,1):
                    p=clearance(l,s,sign,half+extra,width,depth)
                    why=blocked(p,zone)
                    if not why:
                        return p,None
                    if why!="road":
                        break
                return None,why
            depth=0
            for k in range(1,7):
                if fit(C,k*C)[1]:
                    break
                depth=k
            result["depths"].append(depth)
            if depth>=f["depthCells"]:
                if run is None:
                    run=[round(s,3),0]
                    result["runs"].append(run)
                run[1]+=C
            else:
                run=None
            if s+w<=b+1e-6:
                p,reason=fit(w,d)
                if reason:
                    losses[reason]+=1
                else:
                    candidates.append((s,p))
        result.update(losses=dict(losses),minDepthCells=min(result["depths"],default=None),
                      longestM=max((r[1] for r in result["runs"]),default=0),
                      endRemainderM=round(max(0,b-a-n*C),3))
        alternatives=[candidates]
        # Freezing a common tangent allows a full row of adjacent rectangles.
        # Keep every entrance within 2 m of the kerb. Keep both edge stations
        # on the same side, including near the inside of a bend.
        for run_cells in (24,12,6):
            row=[]
            span=max(1,run_cells//f["widthCells"])*w
            start=a
            while start+w<=b+1e-6:
                stop=min(start+span,b)
                chord=LineString([l.interpolate(start),l.interpolate(stop)])
                if chord.length>0:
                    for j in range(floor((stop-start-w+1e-6)/C)+1):
                        pos=j*C
                        if pos+w>chord.length+1e-6:
                            break
                        for extra in (0,.5,1,1.5,2):
                            p=clearance(chord,pos,sign,half+extra,w,d)
                            if p is None or max(l.distance(Point(pt)) for pt in list(p.exterior.coords)[:2])>half+2.001:
                                continue
                            if not blocked(p,zone):
                                row.append((start+pos,p))
                                break
                start=stop
            alternatives.append(row)
        return result,alternatives

    pending=[trial(f) for f in case.get("frontages",[])]
    def allocate(order):
        taken=[]
        results={}
        for data,options in order:
            choices=[]
            for row in options:
                chosen=[]
                end=-1
                conflicts=0
                for s,p in row:
                    if s<end-1e-6:
                        continue
                    if any(p.intersects(q) and p.intersection(q).area>1e-5 for q in taken+chosen):
                        conflicts+=1
                        continue
                    end=s+LineString(list(p.exterior.coords)[:2]).length
                    chosen.append(p)
                choices.append((chosen,conflicts))
            best=max(range(len(choices)),key=lambda i:len(choices[i][0]))
            picked,conflicts=choices[best]
            taken.extend(picked)
            plots=[list(p.exterior.coords)[:-1] for p in picked]
            results[data["id"]]=dict(data,count=len(plots),footprints=plots,conflicts=conflicts,
                orientation=["tangent","row24","row12","row6"][best],
                trialCounts=[len(p) for p,_ in choices])
        return results,taken
    results,taken=allocate(pending)
    reverse,_=allocate(reversed(pending))
    for k,v in results.items():
        v["reverseCount"]=reverse[k]["count"]
    usage=union_all(taken)
    out=dict(frontages=list(results.values()),occupiedM2=round(usage.area,2),
             order=list(results),reverseTotal=sum(v["count"] for v in reverse.values()))
    if case.get("boundary"):
        net=Polygon(case["boundary"]).difference(union_all([g for g,_ in obstacles]))
        out.update(netM2=round(net.area,2),unusedM2=round(net.difference(usage).area,2))
    return out
