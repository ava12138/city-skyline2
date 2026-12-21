"""Read-only service comparison for proposal review, independent of Carto availability."""
from collections import defaultdict
from math import dist

from scipy.spatial import cKDTree
from shapely.geometry import LineString, Point

from cs2_scale import px_to_meters
from transit_geometry import poly_centroid

SURFACE = {"transit_brt", "transit_bus", "transit_microbus", "transit_tram"}
GENERAL = {"res_low", "res_med", "res_mix", "res_high", "com_low", "com_high",
           "off_low", "off_high", "civic_site"}
CORE = {"res_high", "res_mix", "com_high", "off_high"}
# Match validate.py's map-pixel thresholds for opening-phase coverage.
TARGETS = {"G1": (GENERAL, 50), "G2": (CORE, 30), "G3": ({"ind_mfg"}, 80)}
REFS = ("depotRef", "roadAccessRef", "accessRef", "linkedRoadId", "linkedShoreId")


def coverage(content):
    routes = [f for f in content["traffic"]["features"] if f["subType"] in SURFACE]
    groups = defaultdict(list)
    for b in content["zoning"]["blocks"]:
        if b["zoneType"] in GENERAL or b["zoneType"] == "ind_mfg":
            groups[b["phase"]].append(b)
    hits = {k: {} for k in TARGETS}
    for phase, blocks in groups.items():
        stops = [s["at"] for r in routes if r["phase"] <= phase for s in r.get("stops", [])]
        centers = [poly_centroid(b["coords"]) for b in blocks]
        distances = cKDTree(stops).query(centers)[0] if stops else [float("inf")] * len(blocks)
        for block, distance in zip(blocks, distances):
            for key, (types, limit) in TARGETS.items():
                if block["zoneType"] in types:
                    hits[key][block["id"]] = bool(distance <= limit)
    return hits


def stops(f):
    return (f.get("stops") or []) + (f.get("stations") or [])


def dependencies(f):
    ids = set(f.get("viaRoads") or [])
    ids.update(f[k] for k in REFS if f.get(k))
    for stop in stops(f):
        if stop.get("ref"):
            ids.add(stop["ref"])
        ids.update(stop.get("refs") or [])
    return ids


def green_access(content):
    lines = [f for f in content["traffic"]["features"] if f["subType"] == "road_greenway"]
    shapes = [(f["phase"], LineString(f["coords"])) for f in lines]
    return {f["id"] for f in content["zoning"]["facilities"]
            if any(p <= f["phase"] and px_to_meters(g.distance(Point(f["coords"][0]))) <= 250
                   for p, g in shapes)}


def compare(before, after):
    def index(c):
        return {f["id"]: f for f in c["traffic"]["features"] + c["zoning"]["facilities"]}
    old, new = index(before), index(after)
    changed = {k for k in old.keys() | new.keys() if old.get(k) != new.get(k)}
    records = []
    for key in sorted(old.keys() | new.keys()):
        a, b = old.get(key, {}), new.get(key, {})
        affected = (dependencies(a) | dependencies(b)) & changed
        if key not in changed and not affected:
            continue
        entry = {"id": key, "action": "added" if not a else "removed" if not b else
                 "modified" if a != b else "dependency", "affectedBy": sorted(affected)}
        fields = ("name", "phase", "retirePhase", "deferred", "subType", "layer", "routeCode",
                  "headwayMin", "viaRoads", "modes", "widthM", "loop") + REFS
        entry["changes"] = {k: [a.get(k), b.get(k)] for k in fields if a.get(k) != b.get(k)}
        if a.get("coords") != b.get("coords"):
            entry["geometryChanged"] = True
        if stops(a) != stops(b):
            s0, s1 = stops(a), stops(b)
            entry["stops"] = [s0, s1]
            entry["stopOrderOrRefsChanged"] = (
                [(s.get("name"), s.get("refs"), s.get("ref")) for s in s0] !=
                [(s.get("name"), s.get("refs"), s.get("ref")) for s in s1])
            if not entry["stopOrderOrRefsChanged"] and s0 and all(s.get("at") for s in s0+s1):
                entry["maxStopShiftM"] = round(px_to_meters(max(
                    dist(u["at"], v["at"]) for u, v in zip(s0, s1))), 1)
        records.append(entry)
    a, b = coverage(before), coverage(after)
    metrics = {}
    for k in TARGETS:
        common = a[k].keys() & b[k].keys()
        metrics[k] = {"before": [sum(a[k].values()), len(a[k])],
                      "after": [sum(b[k].values()), len(b[k])],
                      "lost": sorted(i for i in common if a[k][i] and not b[k][i]),
                      "gained": sorted(i for i in common if b[k][i] and not a[k][i]),
                      "removedFromGroup": sorted(a[k].keys() - b[k].keys()),
                      "addedToGroup": sorted(b[k].keys() - a[k].keys())}
    g0, g1 = green_access(before), green_access(after)
    return {"items": records, "coverage": metrics, "greenAccessLost": sorted(g0 - g1),
            "greenAccessGained": sorted(g1 - g0)}


def summary(report):
    lines = ["交通与设施复核（开通阶段，直线距离估算）"]
    for key, row in report["coverage"].items():
        lines.append("- %s %d/%d → %d/%d，原覆盖转失联 %s，新增覆盖 %s" % (
            key, *row["before"], *row["after"], ", ".join(row["lost"]) or "无",
            ", ".join(row["gained"]) or "无"))
    lines.append("- 250 m 绿道接驳减少的设施或已移除设施 " + (", ".join(report["greenAccessLost"]) or "无"))
    for item in report["items"]:
        flags = list(item["changes"])
        if item.get("geometryChanged"):
            flags.append("线位或点位")
        if item.get("stopOrderOrRefsChanged"):
            flags.append("站名、站序或换乘引用变化")
        if "maxStopShiftM" in item:
            flags.append("最大移站 %g m" % item["maxStopShiftM"])
        if item["affectedBy"]:
            flags.append("关联 " + ", ".join(item["affectedBy"]))
        lines.append("- %s %s %s" % (item["id"], item["action"], " / ".join(flags)))
    return lines
