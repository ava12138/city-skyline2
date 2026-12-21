"""Stage-aware dependency audit, complementary to service_review's opening radii."""
from collections import Counter
from math import dist
from service_review import dependencies as service_dependencies, stops
from cs2_scale import px_to_meters


def dependencies(feature):
    refs = service_dependencies(feature)
    if feature.get("blockRef"):
        refs.add(feature["blockRef"])
    return refs


def stop_index(route):
    occurrences=Counter()
    ordered=[]
    for s in stops(route):
        key=s.get("id") or s.get("name") or s.get("ref") or "?"
        occurrences[key]+=1
        ordered.append(((key,occurrences[key]),s))
    return dict(ordered)


def compare(before,after,phase):
    def index(c):
        return {f["id"]:f for part,key in (("traffic","features"),("traffic","shorelines"),
                                           ("zoning","blocks"),("zoning","facilities"))
                for f in c[part].get(key,[])}
    def active(f):
        return bool(f) and (f.get("phase") or 1)<=phase<(f.get("retirePhase") or 6)
    old,new=index(before),index(after)
    changed={k for k in old.keys()|new.keys() if old.get(k)!=new.get(k)}
    def missing(items):
        return {(k,d) for k,f in items.items() if active(f)
                for d in dependencies(f) if not active(items.get(d))}
    a,b=missing(old),missing(new)
    impact=[]
    for k in sorted(old.keys()|new.keys()):
        f,g=old.get(k,{}),new.get(k,{})
        affected=changed & (dependencies(f)|dependencies(g))
        if k not in changed and not affected:
            continue
        left,right=stop_index(f),stop_index(g)
        moves=[]
        for sid in sorted(left.keys()&right.keys()):
            start,end=left[sid].get("at"),right[sid].get("at")
            if start!=end:
                moves.append(dict(stop=sid,metres=round(px_to_meters(dist(start,end)),1)
                                  if start and end else None))
        impact.append(dict(id=k,activeBefore=active(f),activeAfter=active(g),
                           future=any((r.get("phase") or 1)>phase for r in (f,g)),
                           dependencies=sorted(affected),stopOrderChanged=list(left)!=list(right),
                           stopsRemoved=sorted(left.keys()-right.keys()),stopsAdded=sorted(right.keys()-left.keys()),
                           shifts=moves,refsBefore=sorted(dependencies(f)),refsAfter=sorted(dependencies(g))))
    return dict(phase=phase,items=impact,introduced=sorted(b-a),resolved=sorted(a-b),
                retainedMissing=sorted(a&b),walkDistances=None,
                note="ID or name plus occurrence. Dependency candidates require review. No explicit walking graph.")
