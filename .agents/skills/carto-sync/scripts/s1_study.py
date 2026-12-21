"""Phase 1 S1 morphology. Consumes the registered in-memory Carto run only."""
from collections import Counter, defaultdict
from pathlib import Path
import json
import math

import numpy as np
from scipy.ndimage import map_coordinates
from shapely import contains_xy, set_precision, get_parts, union_all
from shapely.affinity import affine_transform
from shapely.geometry import LineString, Point, box, shape
from shapely.ops import polygonize
import terrain

# Fixed comparison windows in the 1600 master frame, not new district boundaries.
WINDOWS = {"north": (623, 669, 728, 745), "slope": (589, 768, 640, 833),
           "hill": (646, 760, 736, 830)}


def quartiles(values):
    if not len(values):
        return None
    return np.percentile(values, [25, 50, 75]).round(2).tolist()


def dimensions(poly, scale):
    v = np.array(poly.minimum_rotated_rectangle.exterior.coords)
    return sorted(np.linalg.norm(np.diff(v[:3], axis=0), axis=1) * scale)


def orientation(line):
    dx, dy = np.subtract(line.coords[-1], line.coords[0])
    return "across" if abs(dx) >= abs(dy) else "link"


def housing(asset):
    if "Row" in asset:
        return "row"
    if "ResidentialLow" in asset:
        return "low"
    if "ResidentialMedium" in asset:
        return "medium"
    return "other"


def junctions(net, boundary, m):
    # Count distinct half-edges, never Carto segment IDs. Ignore cut edges at S1.
    adj = defaultdict(set)
    for line in get_parts(net):
        for a, b in zip(line.coords, list(line.coords)[1:]):
            adj[a].add(b)
            adj[b].add(a)
    nodes = Counter()
    angles = defaultdict(list)
    spans = []
    for a, links in adj.items():
        if len(links) < 3 or boundary.boundary.distance(Point(a))*m < 2:
            continue
        nodes[len(links)] += 1
        bearings = []
        for b in links:
            path = [a, b]
            while len(adj[b]) == 2:
                b = next(x for x in adj[b] if x != path[-2])
                path.append(b)
            arm = LineString(path)
            if len(adj[b]) >= 3 and a < b and boundary.boundary.distance(Point(b))*m >= 2:
                spans.append(arm.length*m)
            p = arm.interpolate(20/m)
            bearings.append(math.degrees(math.atan2(p.y-a[1], p.x-a[0])) % 360)
        turns = sorted(bearings)
        angles[len(links)].append(min(np.diff(turns+[turns[0]+360])))
    return dict(degree=dict(nodes), minAngleQ={k: quartiles(v) for k,v in angles.items()},
                links=len(spans), lengthQ=quartiles(spans))


def analyze(snap, layers, transform, district, out_dir, construction=False):
    t = transform
    m = t.meters_per_px
    matrix = [t.a, t.b, t.c, t.d, t.tx, t.ty]
    def features(layer):
        for f in layers[layer]["features"]:
            g = affine_transform(shape(f["geometry"]), matrix)
            if not g.is_empty and district.intersects(g):
                yield g, f["properties"]

    files = {item["layer"]: Path(snap["sourceDir"])/item["relativePath"] for item in snap["inventory"]}
    elev, info = terrain.read_raster(files["Elevation"])
    depth, water_info = terrain.read_raster(files["Depth"])
    if info["epsg"] != water_info["epsg"] or not np.allclose(np.array(elev.shape)*info["pixelScaleM"], np.array(depth.shape)*water_info["pixelScaleM"]):
        raise ValueError("Unmatched terrain grids")
    def sample(grid, pts):
        x, y = np.asarray(pts).T
        u, v = terrain.coords_to_raw(x, y, t.playable_rect, grid.shape[1], grid.shape[0])
        return map_coordinates(grid, [v,u], order=0 if grid is depth else 1, output=float, mode="nearest")

    root = Path(__file__).resolve().parents[4]
    assets = {a["name"]: a for fn in ("cs2-core.json", "buildings.json")
              for a in json.loads((root/"data"/"cs2-assets"/fn).read_text("utf-8-sig"))}
    poi = Counter(p["Category"] for g,p in features("POI_Location") if district.covers(g.centroid))
    pavement = []
    widths = defaultdict(list)
    for g,p in features("Network_Boundary"):
        if p["Object"] == "Road" and "Highway" not in str(p.get("Category")):
            pavement.append(g if g.is_valid else g.buffer(0))
            if isinstance(p.get("Width"), (float, int)):
                widths[p["Asset"]].append(p["Width"])
    paved = union_all(pavement)
    paths = sum(g.intersection(district).length*m for g,p in features("Network_Centerline")
                if p["Object"] == "Pathway")
    lines, roads, lengths, kinds = [], [], Counter(), Counter()
    for group in snap["networkCenterline"]["roadGroups"]:
        touched = False
        for seg in group["segments"]:
            cut = LineString(seg["coords"]).intersection(district)
            for line in get_parts(cut):
                if line.geom_type != "LineString" or line.length == 0:
                    continue
                touched = True
                category = seg["category"].split(",")[0]
                lengths[category] += line.length*m
                roads.append((line, category, group["name"], seg["asset"]))
                if category != "Highway":
                    lines.append(set_precision(line, .001))
        if touched:
            kinds[group["roadKind"]] += 1
    net = union_all(lines)
    faces = [f for f in polygonize(net) if f.area*m*m >= 4000]
    if construction:
        import s1_construction
        prediction = s1_construction.blind(roads, widths, faces, m, out_dir)
        edges = s1_construction.edge_tests(roads,widths,m)
    buildings = [(g,p) for g,p in features("Building_Boundary") if district.covers(g.centroid)]
    aliases = defaultdict(list)
    for a in assets.values():
        if a.get("nameZh"):
            aliases[a["nameZh"]].append(a["name"])
    buildings = [(g, dict(p, Asset=aliases[p["Asset"]][0]))
                 if p["Asset"] not in assets and len(aliases[p["Asset"]])==1 else (g,p)
                 for g,p in buildings]
    zones = [(g,p) for g,p in features("Zoning_Boundary") if district.covers(g.centroid)]
    report = dict(mPerPx=m, terrainPixel=info["pixelScaleM"], roadKinds=dict(kinds),
                  roadLengthM={k: round(v) for k,v in lengths.items()}, clippedParts=len(roads),
                  pathLengthM=round(paths), poi=dict(poi), intersections=junctions(net,district,m),
                  widths={k: quartiles(v) for k,v in widths.items()}, windows={})
    for key, area in [("S1", district)] + [(k,box(*bb)) for k,bb in WINDOWS.items()]:
        cells = [(g,p) for g,p in zones if area.covers(g.centroid)]
        lots = [(g,p) for g,p in buildings if area.covers(g.centroid)]
        blocks = [f for f in faces if area.covers(f.centroid)]
        dims = [dimensions(f,m) for f in blocks]
        streets = [(l,n,a) for l,c,n,a in roads if c=="Small" and area.covers(l.interpolate(.5,normalized=True))]
        stats = dict(faceCount=len(blocks), shortQ=quartiles([x for x,y in dims]),
                     longQ=quartiles([y for x,y in dims]), areaHaQ=quartiles([f.area*m*m/10000 for f in blocks]),
                     pavedPct=quartiles([100*f.intersection(paved).area/f.area for f in blocks]),
                     cells=len(cells), use=dict(Counter(p["Zoning"] for g,p in cells)),
                     cellTypes=dict(Counter(p["Name"] for g,p in cells)),
                     buildings=len(lots), built=dict(Counter(p["Zoning"] for g,p in lots)),
                     residents=sum(p.get("Resident") or 0 for g,p in lots),
                     employees=sum(p.get("Employee") or 0 for g,p in lots),
                     smallRoadParts=len(streets), byDirection={})
        homes = [(g,p) for g,p in lots if p["Zoning"]=="Residential"]
        sizes = [assets.get(p["Asset"]) for g,p in homes]
        stats["housing"] = dict(Counter(housing(p["Asset"]) for g,p in homes))
        stats["matched"] = sum(bool(r) for r in sizes)
        stats["depthCells"] = dict(Counter(r["depthCells"] for r in sizes if r))
        stats["topSizes"] = Counter("%sx%s"%(r["widthCells"],r["depthCells"]) for r in sizes if r).most_common(6)
        stats["cellsInFaces"] = int(contains_xy(union_all(blocks), *np.asarray([g.centroid.coords[0] for g,p in cells]).T).sum()) if cells else 0
        stats["streetGrades"] = {}
        for direction in ("across","link"):
            group = [(l,n) for l,n,a in streets if orientation(l)==direction]
            samples, cross = [], []
            for l,n in group:
                # Fixed 40 m baselines. Exclude shorter fragments, no interval over a junction.
                z = sample(elev, l.coords)
                stats["streetGrades"].setdefault(n,[]).append([round(l.length*m), direction,
                                                               round(z[0],1),round(z[-1],1)])
                for j in range(int(l.length*m/40)):
                    a, b = [np.array(l.interpolate(k*40/m).coords[0]) for k in (j,j+1)]
                    h0,h1 = sample(elev,[a,b])
                    samples.append(abs(h1-h0)*2.5)
                    v = b-a
                    if np.linalg.norm(v) > 0:
                        normal = np.array([-v[1],v[0]]) / np.linalg.norm(v) * 20/m
                        ha,hb = sample(elev,[(a+b)/2-normal,(a+b)/2+normal])
                        cross.append(abs(ha-hb)*2.5)
            addresses = Counter()
            for g,p in homes:
                near = [l for l,n,a in streets if n==p.get("Address_Street")]
                if near and orientation(min(near,key=g.centroid.distance))==direction:
                    addresses[housing(p["Asset"])] += 1
            stats["byDirection"][direction] = dict(intervals=len(samples), gradeQ=quartiles(samples),
                                                    crossQ=quartiles(cross),homes=dict(addresses))
        if key!="slope":
            del stats["streetGrades"]
        else:
            stats["strips"] = sorted([[round(f.centroid.x),round(f.centroid.y),round(x),round(y),
                                       round((f.area-f.intersection(paved).area)*m*m/y,1)]
                                      for f,(x,y) in zip(blocks,dims)],key=lambda r:r[1])
        report["windows"][key]=stats
    report["unknownHomes"] = Counter(p["Asset"] for g,p in buildings
                                     if p["Zoning"]=="Residential" and p["Asset"] not in assets)
    report["slopeAddresses"] = Counter(p["Address_Street"]+" "+housing(p["Asset"]) for g,p in buildings
                                       if p["Zoning"]=="Residential" and box(*WINDOWS["slope"]).covers(g.centroid))
    spots = {}
    for l,c,n,a in roads:
        if n in ("卡拉维街","朝晖街") and orientation(l)=="link" and max(sample(elev,[l.coords[0],l.coords[-1]])) >= 64:
            for pt in (l.coords[0],l.coords[-1]):
                if box(595,789,632,825).covers(Point(pt)):
                    spots[pt] = round(sample(elev,[pt])[0],1)
    report["spots"] = [[*p,h] for p,h in spots.items()]
    report["stripHomes"] = {round(f.centroid.y):dict(Counter(
        p["Asset"].split("_")[-1] for g,p in buildings if f.covers(g.centroid) and p["Zoning"]=="Residential"))
        for f in faces if box(607,796,616,820).covers(f.centroid)}
    draw(out_dir, district, m, roads, buildings, pavement, sample, elev, depth, spots)
    if construction:
        report["construction"] = s1_construction.compare(prediction, buildings, zones, assets, m)
        report["construction"]["edges"]=edges
        from construction_grade import analyze as grades
        runs = [r for r in prediction[0]["roads"] if r["id"].startswith("run-")]
        lots = [dict(id=f'{f["id"]}/{i}',footprint=p)
                for f in prediction[2][6] for i,p in enumerate(f["footprints"])]
        def height(x,y):
            return sample(elev,[[610+x/m,810-y/m]])[0]
        report["construction"]["grade"]=grades(dict(roads=runs,lots=lots),height)
    return report


def draw(out_dir, district, m, roads, buildings, pavement, sample, elev, depth, spots):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib.collections import PolyCollection, LineCollection
    from matplotlib.patches import Rectangle, Patch

    plt.rcParams.update({"font.sans-serif": ["Microsoft YaHei", "Noto Sans CJK SC", "DejaVu Sans"],
                         "font.size": 10, "text.color": "#203a42"})
    fig, axes = plt.subplots(1,2,figsize=(13,8),gridspec_kw={"width_ratios":[1.26,1]})
    fig.subplots_adjust(left=.03,right=.97,top=.89,bottom=.13,wspace=.06)
    colors = dict(low="#62a88b", medium="#166e70", row="#e78a41", deep="#ae3844", other="#a566a2", service="#aa9867")
    for ax,bb,title in zip(axes,[(516,633,774,875),(586,767,644,835)],
                           ["01   S1   实建街坊与地形", "02   B   西南坡地放大"]):
        x0,y0,x1,y1 = bb
        x,y = np.meshgrid(np.arange(x0,x1,.25),np.arange(y0,y1,.25))
        pts = np.c_[x.ravel(),y.ravel()]
        z = sample(elev,pts).reshape(x.shape)
        water = sample(depth,pts).reshape(x.shape)>0
        ax.contourf(x,y,water,levels=[-.5,.5,1.5],colors=["#f5f3ea","#c4e0e9"])
        ax.contour(x,y,np.ma.masked_where(water,z),levels=np.arange(0,500,5),colors="#bcac8e",linewidths=.55)
        ax.add_collection(PolyCollection([g.exterior.coords for g in pavement
                                          if g.geom_type=="Polygon" and not g.interiors],color="#d1d6cf",lw=0))
        for cat,w in [("Small",8),("Medium",16),("Large",24),("Highway",15)]:
            ax.add_collection(LineCollection([l.coords for l,c,n,a in roads if c==cat],
                              colors="#657d84" if cat=="Small" else "#304d5b",linewidths=w/m*245/(x1-x0)))
        faces, fills = [], []
        for g,p in buildings:
            for poly in get_parts(g):
                faces.append(poly.exterior.coords)
                kind = housing(p["Asset"]) if p["Zoning"]=="Residential" else "service"
                if kind=="row" and p["Asset"].endswith(("1x5","1x6")):
                    kind="deep"
                fills.append(colors[kind])
        ax.add_collection(PolyCollection(faces,facecolors=fills,edgecolors="white",lw=.3))
        if ax==axes[0]:
            ax.plot(*max(get_parts(district),key=lambda g:g.area).exterior.xy, color="#718384",ls="--",lw=.7)
            for label,(a,b,c,d) in zip("ABC",WINDOWS.values()):
                ax.add_patch(Rectangle((a,b),c-a,d-b,fill=False,edgecolor="#173746",lw=1))
                ax.text(a,b,label,color="white",weight="bold",bbox=dict(fc="#173746",ec="none",pad=3))
        else:
            for (a,b),h in spots.items():
                ax.plot(a,b,"o",ms=4,color="#203a42")
                ax.annotate(f"{h:g} m",(a,b),xytext=(6 if a>614 else -33,-3),textcoords="offset points",
                            fontsize=9,bbox=dict(fc="white",ec="none",alpha=.93,pad=1.5))
        scale = 500 if ax==axes[0] else 100
        a,b=x0+.08*(x1-x0),y1-.04*(y1-y0)
        ax.plot([a,a+scale/m],[b,b],lw=2,color="#173746")
        ax.text(a,b-.012*(y1-y0),str(scale)+" m",fontsize=9)
        ax.set(xlim=(x0,x1),ylim=(y1,y0),aspect="equal")
        ax.axis("off")
        ax.set_title(title,loc="left",fontsize=14,pad=12,weight="bold")
    fig.legend([Patch(color=c) for c in colors.values()],["低密","中密","连排","窄面宽连排（5–6 格深）","未分类住宅","其他建筑"],
               ncol=6,loc="lower left",bbox_to_anchor=(.025,.045),frameon=False)
    fig.text(.97,.07,"Carto   /   北向上    ·    等高距 5 m",ha="right")
    fig.savefig(out_dir/"s1-streets.png",dpi=125)
    plt.close(fig)
