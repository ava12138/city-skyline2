"""Explicit modal graph. Coordinates alone never create a transfer."""
from heapq import heappush,heappop
from math import dist,isfinite
from collections import defaultdict
from shapely.geometry import LineString


def analyze(case):
    nodes={n["id"]:n for n in case.get("nodes",[])}
    links={e["id"]:e for e in case.get("links",[])}
    road={r["id"]:r for r in case.get("roads",[])}
    adj=defaultdict(list)
    issues=[]
    paths={}
    for k,e in links.items():
        a,b=e["from"],e["to"]
        u,v=nodes[a],nodes[b]
        kind=e.get("kind","street")
        if u.get("level",0)!=v.get("level",0) and kind not in ("lift","ramp","stairs"):
            issues.append(dict(link=k,reason="missingLevelConnection"))
            continue
        direct=dist(u["xy"],v["xy"])
        length=e.get("lengthM",direct)
        if length<direct-1e-6 or not isfinite(length) or length<0:
            raise ValueError("invalid link length "+k)
        modes=set(e["modes"])
        if kind=="stairs":
            modes&={"walk"}
        if kind=="lift":
            modes&={"walk","accessible"}
        if e.get("roadId"):
            r=road[e["roadId"]]
            if r["subType"] in ("road_express","road_highway"):
                modes-={"walk","accessible"}
            if kind not in ("lift","ramp","stairs") and r.get("level",0)!=u.get("level",0):
                issues.append(dict(link=k,reason="roadLevelMismatch"))
                continue
        adj[a].append((b,k,length,modes))
        if not e.get("oneway"):
            adj[b].append((a,k,length,modes))
        paths[k]=(LineString([u["xy"],v["xy"]]),modes,u.get("level",0),v.get("level",0))
    conflicts=[]
    for k,(l,m,z,t) in paths.items():
        if "freight" not in m:
            continue
        for other,(line,modes,zz,tt) in paths.items():
            if "walk" in modes and z==t==zz==tt and (k==other or l.intersects(line)):
                conflicts.append([k,other])
    banned={(t["via"],t["in"],t["out"]) for t in case.get("bannedTurns",[])}
    def trip(t):
        a,b,mode=t["from"],t["to"],t["mode"]
        direct=dist(nodes[a]["xy"],nodes[b]["xy"])
        data=dict(id=t["id"],mode=mode,straightM=round(direct,2))
        queue=[(0,a,"",[])]
        visited=set()
        while queue:
            d,n,prev,route=heappop(queue)
            if (n,prev) in visited:
                continue
            visited.add((n,prev))
            if n==b:
                return dict(data,reachable=True,distanceM=round(d,2),detourM=round(d-direct,2),
                            path=route,estimated=any("lengthM" not in links[key] for key in route))
            for v,k,w,modes in adj[n]:
                if mode in modes and (n,prev,k) not in banned:
                    heappush(queue,(d+w,v,k,route+[k]))
        return dict(data,reachable=False,distanceM=None,path=[])
    junctions=[]
    for key,n in nodes.items():
        arms=[]
        for k,e in links.items():
            if e["to"]!=key and (e["from"]!=key or e.get("oneway")):
                continue
            if k not in paths:
                continue
            turns=[j for v,j,w,modes in adj[key] if j!=k and modes & paths[k][1] and (key,k,j) not in banned]
            spec=n.get("approaches",{}).get(k,{})
            queue=spec.get("queueM")
            storage=spec.get("storageM")
            arms.append(dict(link=k,turns=turns,lanes=spec.get("lanes"),queueM=queue,storageM=storage,
                             overflow=queue>storage if None not in (storage,queue) else None))
        junctions.append(dict(id=key,approaches=arms,crossing=n.get("crossing"),waiting=n.get("waiting"),
                              futureReserveM=n.get("futureReserveM")))
    return dict(trips=[trip(t) for t in case.get("trips",[])],issues=issues,
                freightWalkConflicts=conflicts,junctions=junctions)
