"""Derive the observation ↔ planning link table for the unified city scene.

data/carto-current.json is the dated Carto observation (the sole source of
what has actually been built in S1).  content/*.json stays the planning
source.  The two speak different object models: 398 exported road segments vs.
73 planned road ids.  This script writes the deterministic correspondence that
lets every phase view draw the observation once, in its raw geometry, and keep
only the genuinely unbuilt remainder as planning.

Output: data/carto-links.json  (derived; never hand-edit)
  roads.plan[id]  -> {state, share, built[], residual[[[x,y],...]]}
      state: built   share >= 0.95 (observation is the whole road)
             partial 0.05 <= share < 0.95 (draw the residual plan line)
             planned share < 0.05 (no reliable observation; keep the plan line)
  roads.built[id] -> plan id (best correspondence, for name lookup only)
  roads.orphan    -> built ids with no planning counterpart (default / legacy)
  sites.facility[id] -> {i, m} snapshot site index + distance in metres
  sites.site[i]   -> facility id or null

Run:  python tools/carto_links.py
      python tools/carto_links.py --check
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from collections import Counter
from pathlib import Path

from shapely import STRtree, union_all
from shapely.geometry import LineString, Point

ROOT = Path(__file__).resolve().parents[1]
METERS_PER_PX = 10.05
TOLM = 16.0
TOL_PX = TOLM / METERS_PER_PX
COS30 = math.cos(math.radians(30))
ROAD_SUBTYPES = ("road_highway", "road_express", "road_arterial", "road_collector", "road_local")


def _read(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def _samples(line, step_m=8.0):
    """Mid-point samples along the line, with a short local tangent."""
    if line.length <= 0:
        return []
    n = max(1, math.ceil(line.length * METERS_PER_PX / step_m))
    tang = min(0.6, line.length / 4)
    out = []
    for j in range(n):
        s = line.length * (j + 0.5) / n
        p = line.interpolate(s)
        a = line.interpolate(max(0.0, s - tang))
        b = line.interpolate(min(line.length, s + tang))
        out.append((p, b.x - a.x, b.y - a.y))
    return out


def _parallel(dx, dy, bx, by):
    m = math.hypot(dx, dy) * math.hypot(bx, by)
    return m > 0 and abs(dx * bx + dy * by) / m >= COS30


def _near_hits(targets, tree, point, dx, dy, tol=TOL_PX):
    """Target indices whose local tangent is parallel within tol (direction reversible)."""
    hits = []
    for i in tree.query(point.buffer(tol)):
        t = targets[i]
        j = t.project(point)
        a = t.interpolate(max(0.0, j - 0.6))
        b = t.interpolate(min(t.length, j + 0.6))
        if _parallel(dx, dy, b.x - a.x, b.y - a.y):
            hits.append(i)
    return hits


def _residual(line, covered):
    """Plan-line pieces not covered by the observation (list of coord arrays)."""
    rest = line.difference(covered)
    parts = []
    for geom in getattr(rest, "geoms", [rest]):
        if geom.is_empty or geom.geom_type not in ("LineString", "MultiLineString"):
            continue
        for sub in getattr(geom, "geoms", [geom]):
            if sub.length < 1.0:
                continue
            parts.append([[round(x, 3), round(y, 3)] for x, y in sub.coords])
    parts.sort(key=lambda c: -LineString(c).length)
    return parts


def _facility_category_ok(fac, category):
    layer = fac.get("layer") or ""
    if category == "EducationElementary":
        return layer == "fac_edu"
    if category == "Health":
        return layer == "fac_health"
    if category in ("Fire", "Police"):
        return layer == "fac_safety"
    if category in ("Communication", "PowerSubstation", "Water", "Maintenance", "Water, Park"):
        return layer == "fac_utility"
    if category == "Park":
        return layer in ("fac_green", "fac_utility")
    return False


def _content_hash():
    try:
        return _read(ROOT / "manifest.json").get("contentHash")
    except Exception:
        return None


def build_links(snapshot, traffic, facilities):
    built_feats = snapshot["roads"]["features"]
    if not built_feats:
        # 没有可用的现状观测：不回写、不猜测，链接表保持空。
        return {
            "schema": 1, "mapId": snapshot.get("mapId"),
            "exported": snapshot.get("roads", {}).get("exported", ""),
            "contentHash": _content_hash(),
            "roads": {"plan": {}, "built": {}, "orphan": []},
            "sites": {"facility": {}, "site": [None] * len(snapshot.get("sites", []))},
            "stats": {"planRoads": 0, "builtRoads": 0, "builtInPlan": 0, "partial": 0,
                      "builtToPlan": 0, "orphan": 0, "facilityLinks": 0},
        }
    built_lines = [LineString(f["coords"]) for f in built_feats]
    btree = STRtree(built_lines)
    built_union = union_all(built_lines)
    covered = built_union.buffer(TOL_PX)

    plans = [f for f in traffic["features"]
             if f.get("type") == "polyline" and f.get("category") == "road"
             and f.get("subType") in ROAD_SUBTYPES]
    plan_lines = {f["id"]: LineString(f["coords"]) for f in plans}
    plan_ids = [f["id"] for f in plans]
    ptree = STRtree([plan_lines[f["id"]] for f in plans])

    # plan -> observation
    plan_links = {}
    for f in plans:
        line = plan_lines[f["id"]]
        samples = _samples(line)
        if not samples:
            continue
        hit = 0
        by_built = Counter()
        for p, dx, dy in samples:
            hs = _near_hits(built_lines, btree, p, dx, dy)
            if hs:
                hit += 1
                for i in hs:
                    by_built[built_feats[i]["id"]] += 1
        share = hit / len(samples)
        if share <= 0.0:
            continue
        if share >= 0.95:
            state = "built"
        elif share >= 0.05:
            state = "partial"
        else:
            state = "planned"
        rec = {"state": state, "share": round(share, 3),
               "built": [k for k, _ in by_built.most_common(8)]}
        if state == "partial":
            rec["residual"] = _residual(line, covered)
        plan_links[f["id"]] = rec

    # observation -> plan (display name only; never used to reshape geometry)
    built_links = {}
    for i, f in enumerate(built_feats):
        line = built_lines[i]
        samples = _samples(line)
        votes = Counter()
        for p, dx, dy in samples:
            for j in _near_hits([plan_lines[k] for k in plan_ids], ptree, p, dx, dy):
                votes[plan_ids[j]] += 1
        if votes:
            pid, n = votes.most_common(1)[0]
            if n / max(1, len(samples)) >= 0.5:
                built_links[f["id"]] = pid
    orphan = [f["id"] for f in built_feats if f["id"] not in built_links]

    # facility <-> POI candidates (same function family, nearby)
    site_links = {}
    site_to_fac = [None] * len(snapshot.get("sites", []))
    if snapshot.get("sites"):
        for fac in facilities:
            coords = fac.get("coords") or []
            if not coords:
                continue
            pt = Point(coords[0])
            best = None
            for i, site in enumerate(snapshot["sites"]):
                d = pt.distance(Point(site["at"])) * METERS_PER_PX
                if _facility_category_ok(fac, site.get("category", "")) and d <= 60.0 and (best is None or d < best[1]):
                    best = (i, d)
            if best:
                site_links[fac["id"]] = {"i": best[0], "m": round(best[1], 1)}
                site_to_fac[best[0]] = fac["id"]

    stats = {
        "planRoads": len(plans),
        "builtRoads": len(built_feats),
        "builtInPlan": sum(1 for r in plan_links.values() if r["state"] == "built"),
        "partial": sum(1 for r in plan_links.values() if r["state"] == "partial"),
        "builtToPlan": len(built_links),
        "orphan": len(orphan),
        "facilityLinks": len(site_links),
    }
    out = {
        "schema": 1,
        "mapId": snapshot.get("mapId"),
        "exported": snapshot["roads"]["exported"],
        "contentHash": _content_hash(),
        "roads": {"plan": plan_links, "built": built_links, "orphan": orphan},
        "sites": {"facility": site_links, "site": site_to_fac},
        "stats": stats,
    }
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--check", action="store_true", help="exit 1 when the derived file is stale")
    ap.add_argument("--out", type=Path, default=ROOT / "data" / "carto-links.json")
    args = ap.parse_args()
    snapshot = _read(ROOT / "data" / "carto-current.json")
    traffic = _read(ROOT / "content" / "traffic.json")
    facilities = _read(ROOT / "content" / "zoning.facilities.json")
    links = build_links(snapshot, traffic, facilities)
    text = json.dumps(links, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    if args.check:
        current = args.out.read_text(encoding="utf-8") if args.out.exists() else ""
        if current.rstrip("\n") != text:
            print("[STALE] data/carto-links.json; run python tools/carto_links.py")
            return 1
        print("[OK] data/carto-links.json is current")
        return 0
    args.out.write_text(text + "\n", encoding="utf-8")
    print("[OK] wrote", args.out.name)
    print("   ", json.dumps(links["stats"], ensure_ascii=False))
    for pid, rec in sorted(links["roads"]["plan"].items(), key=lambda kv: kv[1]["share"]):
        if rec["state"] != "built":
            print("    %-16s %-8s %.3f residual=%d" % (pid, rec["state"], rec["share"], len(rec.get("residual", []))))
    return 0


if __name__ == "__main__":
    sys.exit(main())