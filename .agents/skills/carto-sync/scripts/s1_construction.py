"""Independent capacity test using registered roads only, then unblind building observations."""
from shapely.geometry import Point, LineString, box
from shapely.ops import linemerge
from shapely import get_parts


def road_case(roads, widths, faces, m):
    # Lock a design program before opening the Building and Zoning layers.
    def local(p):
        return [(p[0]-610)*m, (810-p[1])*m]

    strips = sorted((f for f in faces if box(607,796,616,820).covers(f.centroid)),
                    key=lambda f: f.centroid.y)
    if len(strips) != 4:
        raise ValueError("S1 strip topology changed: review the test window before comparing")
    items, fronts = [], []
    for i, (line, category, name, asset) in enumerate(roads):
        if not line.intersects(box(590,785,631,826)):
            continue
        measured = widths.get(asset, [])
        width = sorted(measured)[len(measured)//2] if measured else None
        if not width:
            raise ValueError("Unknown S1 road width: "+str(asset))
        items.append(dict(id=str(i), coords=[local(p) for p in line.coords], name=name,
                          subType={"Small":"road_local","Medium":"road_collector",
                                   "Large":"road_arterial","Highway":"road_highway"}[category],
                          asset=asset,widthM=width,level=0,source="Carto"))
    def add(line, tag, side, w, d, poly=None):
        # Use an explicit baseline for a composite run across multiple Carto pieces.
        coords = [local(p) for p in line.coords]
        nearest = min(items,key=lambda r: LineString(r["coords"]).distance(LineString(coords).interpolate(.45,normalized=True)))
        rid = "run-"+tag
        items.append(dict(nearest,id=rid,coords=coords))
        front = dict(id=tag,roadId=rid,side=side,widthCells=w,depthCells=d)
        if poly is not None:
            front["boundary"] = [local(p) for p in poly.exterior.coords]
        fronts.append(front)
    for i, f in enumerate(strips):
        # North edge, directed east. Choose edges by projection relative to strip centre.
        pts = list(f.exterior.coords)
        segments = [LineString([p,q]) for p,q in zip(pts,pts[1:])
                    if abs(q[0]-p[0])>abs(q[1]-p[1]) and (p[1]+q[1])/2 < f.centroid.y]
        top = max(get_parts(linemerge(segments)), key=lambda l:l.length)
        if top.coords[0][0]>top.coords[-1][0]:
            top=top.reverse()
        add(top,"strip"+str(i+1),"right",*[(1,4),(3,5)][i%2],f)
    for i,f in enumerate(strips):
        pts=list(f.exterior.coords)
        for west in (True,False):
            segs=[LineString([p,q]) for p,q in zip(pts,pts[1:])
                  if abs(q[0]-p[0])<=abs(q[1]-p[1]) and ((p[0]+q[0])/2 < f.centroid.x)==west]
            l=max(get_parts(linemerge(segs)),key=lambda l:l.length)
            if l.coords[0][1]>l.coords[-1][1]:
                l=l.reverse()
            add(l,("west" if west else "east")+str(i+1),"right" if west else "left",1,6)
    return dict(roads=items,frontages=fronts),strips


def blind(roads,widths,faces,m,out):
    import json
    case,strips=road_case(roads,widths,faces,m)
    (out/'blind-case.json').write_text(json.dumps(case,ensure_ascii=False),'utf8')
    import construction_grid
    outputs={}
    for depth in (5,6):
        for f in case["frontages"][4:]:
            f["depthCells"]=depth
        outputs[depth]=construction_grid.analyze(case)["frontages"]
    return case,strips,outputs


def compare(prediction, buildings,zones,assets,m):
    case,strips,outputs=prediction
    result=[]
    for j,front in enumerate(case["frontages"]):
        road=next(r for r in case["roads"] if r["id"]==front["roadId"])
        line=LineString(road["coords"])
        def selected(g,p):
            c=g.centroid
            if j<4:
                return strips[j].covers(c)
            pt=Point((c.x-610)*m,(810-c.y)*m)
            # Assign to nearest exterior run only, never count above/below the test endpoints.
            if p.get("Address_Street")!=road["name"] or not 0 < line.project(pt)<line.length:
                return False
            return line.distance(pt)<=60 and not any(f.covers(c) for f in strips)
        homes=[p for g,p in buildings if p["Zoning"]=="Residential" and selected(g,p)]
        actual=len(homes)
        sizes=[assets.get(p["Asset"],{}) for p in homes]
        predicted={str(k):v[j]["count"] for k,v in outputs.items()}
        result.append(dict(id=front["id"],street=road["name"],lengthM=round(line.length,1),
                           widthM=road["widthM"],observed=actual,addresses=sorted(set(p.get("Address_Street","") for p in homes)),
                           observedDepths=[s.get("depthCells") for s in sizes],
                           predicted=predicted if j>=4 else {"strip":predicted["6"]},
                           difference={k:n-actual for k,n in predicted.items()} if j>=4 else {"strip":predicted["6"]-actual},
                           zoning="unknown" if not any(p["Zoning"]=="Residential" and selected(g,p) for g,p in zones) else "present"))
    return dict(method="North edge strips; independent 5/6-cell outer runs between terminal junctions. Capacity minus observed, not demand.",
                rows=result,case=case,placements=outputs[6])

def edge_tests(roads,widths,m):
    """Test an actual north bend and an open-ended hill run without closing a polygon."""
    import construction_grid
    out={}
    for tag,bb in (("north",(623,669,728,745)),("hill",(646,760,736,830))):
        window=box(*bb)
        candidates=[]
        context=[]
        for j,(line,c,n,a) in enumerate(roads):
            if not line.intersects(window.buffer(8)) or not widths.get(a):
                continue
            width=sorted(widths[a])[len(widths[a])//2]
            context.append(dict(id=str(j),name=n,subType="road_local" if c=="Small" else "road_arterial",
                                coords=[[(x-bb[0])*m,(bb[1]-y)*m] for x,y in line.coords],widthM=width))
            if c=="Small" and window.covers(line.centroid) and line.length*m>100:
                chord=Point(line.coords[0]).distance(Point(line.coords[-1]))
                if chord>line.length*.75:
                    candidates.append((line.length-chord,str(j),n))
        if not candidates:
            raise ValueError("S1 test streets changed")
        _,key,name=max(candidates)
        fs=[dict(id=side,roadId=key,side=side,widthCells=2,depthCells=4) for side in ("left","right")]
        case=dict(roads=context,frontages=fs)
        out[tag]=dict(street=name,roadId=key,frontages=construction_grid.analyze(case)["frontages"])
    return out
