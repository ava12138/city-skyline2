"""Read-only footprint screening. Candidate sites are not approved placements."""
import json
import math
import re
from pathlib import Path

import numpy as np
from shapely import STRtree, contains_xy
from shapely.geometry import Point, Polygon, box

import cs2_scale as scale
import terrain
from district_geometry import protected_land
from transit_geometry import SURFACE_SUBTYPES

DOCS = Path(__file__).resolve().parents[1] / "docs"


def catalog():
    directory = DOCS.parent / "data" / "cs2-assets"
    rows = json.loads((directory / "cs2-core.json").read_text("utf-8-sig"))
    rows.extend(json.loads((directory / "buildings.json").read_text("utf-8-sig")))
    # The earlier hand-curated list is a fallback, never a second official inventory.
    for line in (DOCS / "CS2_FACILITIES.md").read_text("utf-8-sig").splitlines():
        fields = [s.strip() for s in line.strip("|").split("|")]
        if len(fields) == 5 and re.fullmatch(r"\d+×\d+", fields[2]):
            w, d = map(int, fields[2].split("×"))
            rows.append(dict(id="ref:" + fields[1], name=fields[1], category=fields[0],
                             pack="community reference", status="reference",
                             widthCells=w, depthCells=d, source="docs/CS2_FACILITIES.md"))
    return rows


def select_asset(rows, key):
    matches = [a for a in rows if a["id"] == key]
    if not matches:
        matches = [a for a in rows if a["name"].casefold() == key.casefold()
                   or a.get("nameZh") == key]
    if len(matches) != 1:
        raise ValueError("use a unique asset ID, found %d matches for %s" % (len(matches), key))
    asset = matches[0]
    if asset.get("prefabType") == "BuildingExtensionPrefab" or any(
            x.startswith("Placeholder") for x in asset.get("roles", [])):
        raise ValueError("not a standalone footprint: " + key)
    for field in ("widthCells", "depthCells"):
        v = asset.get(field)
        if type(v) not in (int, float) or not math.isfinite(v) or v <= 0:
            raise ValueError("asset has no usable footprint: " + key)
    return asset


def footprint(line, station, side, width_m, depth_m, offset_m):
    """Front edge follows a local chord. First two corners are the street frontage."""
    half = scale.meters_to_px(width_m / 2)
    if station < half or station + half > line.length:
        return None
    a, b = (line.interpolate(station + t) for t in (-half, half))
    length = a.distance(b)
    if length < 1e-6:
        return None
    ux, uy = (b.x - a.x) / length, (b.y - a.y) / length
    center = line.interpolate(station)
    near, far = (side * scale.meters_to_px(m) for m in (offset_m, offset_m + depth_m))
    return Polygon([(center.x + ux*t - uy*n, center.y + uy*t + ux*n)
                    for t, n in [(-half, near), (half, near), (half, far), (-half, far)]])


def physical_screen(poly, rasters, protected):
    flags = []
    if not box(*rasters["playable"]).covers(poly):
        return ["outsidePlayable"], None
    if protected.intersects(poly):
        flags.append("protected")
    x0, y0, x1, y1 = poly.bounds
    yy, xx = np.mgrid[int(y0):math.ceil(y1)+1, int(x0):math.ceil(x1)+1]
    inside = contains_xy(poly, xx, yy)
    x, y = xx[inside], yy[inside]
    corners = np.rint(np.array(poly.exterior.coords[:-1])).astype(int)
    x, y = np.r_[x, corners[:, 0]], np.r_[y, corners[:, 1]]
    if (rasters["depth1600"][y, x] > 0).any():
        flags.append("water")
    z = rasters["elev1600"][y, x]
    if not np.isfinite(z).all():
        return flags + ["missingTerrain"], None
    return flags, round(float(np.ptp(z)), 2)


def obstacles(content, phase):
    shapes, labels = [], []

    def add(shape, kind, feature):
        if shape is not None and not shape.is_empty:
            shapes.append(shape)
            labels.append((kind, feature["id"]))

    def active(f):
        return f["phase"] <= phase and (not f.get("retirePhase") or phase < f["retirePhase"])

    for f in content["traffic"]["features"]:
        if not active(f) or f["type"] != "polyline":
            continue
        line = scale.road_linestring(f)
        width, _ = scale.road_width_m(f)
        if line is not None and width:
            kind = "gradeSeparated" if f.get("style") in ("bridge", "tunnel", "elevated") else "row"
            add(line.buffer(scale.meters_to_px(width / 2), cap_style=2, join_style=2), kind, f)
        elif f["subType"].startswith("rail_") or f["subType"] == "transit_metro":
            add(line, "rail", f)
    for f in content["zoning"]["blocks"]:
        if active(f):
            add(scale.block_polygon(f), "blocks", f)
    for f in content["zoning"]["facilities"]:
        if active(f):
            add(Point(f["coords"][0]), "facilities", f)
    return STRtree(shapes), labels


def screen(content, facility_id, asset, phase=None, setback_m=0, cache=None):
    fac = next((f for f in content["zoning"]["facilities"] if f["id"] == facility_id), None)
    if not fac:
        raise ValueError("unknown facility: " + facility_id)
    phase = phase or fac["phase"]
    if not math.isfinite(setback_m) or setback_m < 0:
        raise ValueError("setback must be finite and non-negative")
    road_id = fac.get("roadAccessRef") or fac.get("accessRef")
    road = next((r for r in content["traffic"]["features"] if r["id"] == road_id), None)
    if not road or road["subType"] not in SURFACE_SUBTYPES:
        raise ValueError("missing eligible roadAccessRef: " + str(road_id))
    for f in (fac, road):
        if f["phase"] > phase or (f.get("retirePhase") or 6) <= phase:
            raise ValueError(f["id"] + " inactive in selected phase")
    line = scale.road_linestring(road)
    anchor = Point(fac["coords"][0])
    origin = line.project(anchor)
    if cache is None:
        cache = {}
    if phase not in cache:
        cache[phase] = obstacles(content, phase)
    if "land" not in cache:
        cache["land"] = protected_land(content["strategy"])
    tree, labels = cache[phase]
    land = cache["land"]
    rasters = terrain.load_derived_rasters()
    w, d = (asset[k] * scale.CELL_M for k in ("widthCells", "depthCells"))
    candidates = []
    for delta in (0, -32, 32, -64, 64, -96, 96):
        station = origin + scale.meters_to_px(delta)
        for side in (-1, 1):
            for width, depth in sorted({(w, d), (d, w)}):
                poly = footprint(line, station, side, width, depth, scale.road_width_m(road)[0]/2 + setback_m)
                if poly is None:
                    continue
                flags, relief = physical_screen(poly, rasters, land)
                overlaps = {k: [] for k in ("row", "gradeSeparated", "rail", "blocks", "facilities")}
                for i in tree.query(poly, predicate="intersects"):
                    kind, key = labels[i]
                    if kind == "facilities" and key == facility_id:
                        continue
                    if kind in ("row", "blocks") and poly.intersection(tree.geometries[i]).area < 1e-6:
                        continue
                    overlaps[kind].append(key)
                for names in overlaps.values():
                    names.sort()
                if overlaps["row"]:
                    flags.append("roadOverlap")
                candidates.append(dict(frontM=width, depthM=depth, alongM=delta, side=side,
                                       reliefM=relief, flags=flags, overlaps=overlaps,
                                       corners=[[round(x, 4), round(y, 4)] for x, y in poly.exterior.coords[:-1]]))
    candidates.sort(key=lambda c: (bool(c["flags"]), len(c["flags"]),
                                   len(c["overlaps"]["facilities"]), abs(c["alongM"]),
                                   c["reliefM"] if c["reliefM"] is not None else math.inf))
    return dict(facility=facility_id, asset=asset, phase=phase, road=road_id, setbackM=setback_m,
                anchorDistanceM=round(scale.px_to_meters(line.distance(anchor)), 1),
                screened=len(candidates), clearOfRasterAndRoadConflicts=sum(not c["flags"] for c in candidates),
                candidates=candidates)


def run(args, content):
    if args.command == "sites":
        print(json.dumps(review_sites(content, args.phase), ensure_ascii=False, indent=2))
        return 0
    rows = catalog()
    if args.command == "assets":
        if not args.include_reference:
            rows = [r for r in rows if not r["id"].startswith("ref:")]
        if args.limit <= 0 or args.offset < 0:
            raise ValueError("limit must be positive, offset non-negative")
        if args.pack:
            rows = [r for r in rows if r["pack"].casefold() == args.pack.casefold()]
        if args.category:
            rows = [r for r in rows if r["category"].casefold() == args.category.casefold()]
        q = args.query.casefold()
        matches = [r for r in rows if any(q in str(r.get(k, "")).casefold()
                   for k in ("id", "name", "pack", "category", "nameZh", "zone"))]
        if args.sized:
            matches = [r for r in matches if r.get("widthCells") and r.get("depthCells")]
        report = {"count": len(matches), "items": matches[args.offset:args.offset+args.limit]}
    else:
        report = screen(content, args.id, select_asset(rows, args.asset), args.phase, args.setback)
    print(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False))
    return 0
# Planning proxies, never player selections. Multiple entries mean separate buildings.
PROXIES = {
    "CityHall01": "GOV1", "CentralBank01": "GOV2", "WelfareOffice01": "GOV2",
    "ElementarySchool01": "EDU1 EDU3 EDU4 EDU6 S4_SCHOOL S4_XINGLIN_SCHOOL S5_SCHOOL S5_EAST_SCHOOL S6_SCHOOL S6_SCHOOL_W S7_SCHOOL S7_SCHOOL_E",
    "HighSchool01": "EDU2 S4_SECONDARY S5_SECONDARY S6_SECONDARY S7_SECONDARY",
    "College01": "EDU5", "University01": "S4_UNIVERSITY", "TechnicalUniversity01": "S4_TECH",
    "MedicalUniversity01": "S4_MED_UNI", "Cemetery01": "MED2",
    "Hospital01": "MED3 S4_HOSPITAL S6_HOSPITAL",
    "MedicalClinic01": "MED1 MED4 MED5 S4_CLINIC S4_WEST_CLINIC S5_CLINIC S5_EAST_HEALTH S6_EAST_CLINIC S7_CLINIC S7_HEALTH_W S8_HEALTH S9_HEALTH S4_SOUTH_CLINIC S6_BEIYU_CLINIC",
    "FireHouse01": "SAF1 SAF4", "PoliceStation02": "SAF1 SAF4 S6_POLICE",
    "FireStation01": "SAF2 SAF3 S4_FIRE S4_PORT_FIRE S5_FIRE S6_FIRE S7_FIRE S8_FIRE S9_FIRE",
    "PoliceStation01": "SAF2", "TransformerStation01": "UT2 S6_SUBSTATION S9_POWER",
    "GasPowerPlant01": "UT3", "GroundwaterPumpingStation01": "UT4",
    "WastewaterTreatmentPlant01": "UT5", "IncinerationPlant01": "UT6",
    "TelecomTower01": "UT7 UT9", "PostOffice01": "UT8",
    "TrainStation01": "S2_CENTRAL S4_SOUTH S6_HUB S8_RAIL",
    "BusDepot01": "S2_WEST_DEPOT",
    "BusStation01": "S5_EAST_STOP S2_WEST_PR S4_EAST_HUB",
    "TramStation01": "S4_EAST_HUB",
    "CargoTrainTerminal01": "S4_PORT_RAIL",
    "TrainStation02": "S2_WEST_RAIL",

}


# Alternate envelope tests only. A smaller footprint does not imply equal capacity.
COMPARATORS = {
    "TrainStation01": ("TrainStation02", "TrainStation03", "RS_TrainStation01",
                       "Pack7-TrainStation03", "FR_Station", "GER_LargeStation"),
    "TrainStation02": ("TrainStation03", "RS_TrainStation02", "EE_TrainStation2"),
    "ElementarySchool01": ("ElementarySchool02", "RS_ElementarySchool01", "FR_ElementarySchool"),
    "HighSchool01": ("HighSchool02", "RS_HighSchool01", "CCP6_ServiceBuilding04",
                     "GER_HighSchool01_8x9", "NL_HighSchool01"),
    "University01": ("CN_University", "JP_University01"),
    "College01": ("RS_College01", "CN_College", "EE_College"),
    "TechnicalUniversity01": ("RS_TechUniversity01",),
    "Hospital01": ("RS_Hospital01", "FR_Hospital"),
    "MedicalClinic01": ("MedicalClinic02", "RS_MedicalClinic01", "NL_MedicalClinic01"),
    "BusStation01": ("BusStation02", "BusStation03"),
}


def review_sites(content, through=3):
    """Evaluate default reference footprints at opening. Never silently pass untyped sites."""
    rows = {a["id"]: a for a in catalog()}
    by_name = {a["name"]: a for a in rows.values() if not a["id"].startswith("ref:")}
    proxies = {}
    for name, ids in PROXIES.items():
        for key in ids.split():
            proxies.setdefault("FAC_" + key, []).append("core:BuildingPrefab:" + name)
    report = {}
    cache = {}
    for f in content["zoning"]["facilities"]:
        if f["phase"] > through:
            continue
        key = f["id"]
        results = []
        for asset_id in proxies.get(key, []):
            item = {"asset": asset_id}
            results.append(item)
            if asset_id not in rows:
                item["review"] = "missingAsset"
                continue
            try:
                data = screen(content, key, rows[asset_id], cache=cache)
            except ValueError as exc:
                item["review"] = str(exc)
                continue
            variants = data["candidates"]
            item["viableSamples"] = [[v["alongM"], v["side"], v["frontM"], v["reliefM"]]
                                     for v in variants if not v["flags"]]
            item.update(screened=len(variants), clear=data["clearOfRasterAndRoadConflicts"],
                        conflicts=sorted({v for c in variants for v in c["overlaps"]["row"]}),
                        flags=sorted({v for c in variants for v in c["flags"]}))
            if not item["clear"]:
                item["alternatives"] = []
                for name in COMPARATORS.get(rows[asset_id]["name"], ()):
                    other = by_name.get(name)
                    if not other or not other.get("widthCells") or not other.get("depthCells"):
                        continue
                    alternative = screen(content, key, other, cache=cache)
                    item["alternatives"].append(dict(asset=other["id"], screened=alternative["screened"],
                                                     clear=alternative["clearOfRasterAndRoadConflicts"]))
        if not results:
            status = {"fac_green": "greenSpaceReview", "fac_stop": "stopReview",
                      "fac_hub": "hubReview", "fac_freight": "logisticsReview",
                      "fac_utility": "utilityReview"}.get(f["layer"], "unmapped")
        elif any("review" in a for a in results):
            status = "needsReview"
        elif any(not a["clear"] for a in results):
            status = "noClearCandidate"
        elif len(results) > 1:
            status = "jointLayoutNeeded"
        else:
            status = "candidateOnly"
        report[key] = dict(name=f["name"], phase=f["phase"], road=f.get("roadAccessRef"), anchor=f["coords"][0],
                           status=status, checks=results)
    return report


def review_delta(before, after):
    old, new = review_sites(before, 5), review_sites(after, 5)
    return {k: {"before": old.get(k), "after": new.get(k)} for k in sorted(old.keys() | new.keys())
            if old.get(k) != new.get(k)}


def summary(changes):
    lines = ["", "设施占地试排变化（参考建筑，未定型）"]
    if not changes:
        return lines + ["- 已检查项目的初筛统计无变化，未匹配设施仍需单独核对。"]
    for key, diff in changes.items():
        def label(row):
            if not row:
                return "无记录"
            counts = ["%s %d/%d" % (a["asset"].split(":")[-1], a["clear"], a["screened"])
                      for a in row["checks"] if "clear" in a]
            return row["status"] + " " + ", ".join(counts)
        a, b = label(diff["before"]), label(diff["after"])
        lines.append("- %s %s → %s" % (key, a, b) if a != b else
                     "- %s %s（位置、试排样本或冲突对象变化）" % (key, a))
    return lines
