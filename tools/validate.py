#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Validate the single source of truth in content/.

Checks:
  - required structure, IDs, phases, coordinate bounds
  - traffic subtype/category/interchange catalog consistency
  - road-name suffix rules and facility canonical names
  - cross-file ID references in user-visible notes
  - deprecated names and stale copy strings
  - water / ECO red line / twin-hill geometry guards
"""
import hashlib
import json
import math
import os
import re
import sys
from collections import Counter

sys.stdout.reconfigure(encoding="utf-8")

import numpy as np
from PIL import Image, ImageDraw
from scipy.ndimage import binary_closing, binary_dilation, binary_opening, distance_transform_edt, label
from shapely import box, union_all
from shapely.errors import GEOSException
from shapely.geometry import Point, LineString, Polygon
from shapely.validation import explain_validity

from district_geometry import district_shape, mask_shape, polygon_rings, twin_hills_core, twin_hills_shoulder
from transit_geometry import (
    SNAP_TOL,
    dist as tg_dist,
    is_stop_eligible_road,
    load_roads,
    on_road,
    point_in_poly,
    point_seg_dist,
    poly_centroid,
)

import content_store

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONTENT_DIR = os.environ.get("PLAN_CONTENT_DIR", os.path.join(BASE_DIR, "content"))
MAP_PATH = os.path.join(BASE_DIR, "assets", "map-master.jpg")

ERRORS = []
WARNINGS = []


def err(msg):
    ERRORS.append(msg)


def warn(msg):
    WARNINGS.append(msg)


def load(name):
    return content_store.load_dataset(CONTENT_DIR, name)


def is_num(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def strings(value, trail=""):
    if isinstance(value, str):
        yield trail, value
    elif isinstance(value, dict):
        for k, v in value.items():
            yield from strings(v, trail + "/" + str(k))
    elif isinstance(value, list):
        for i, v in enumerate(value):
            yield from strings(v, trail + "/" + str(i))


def check_coords(feature, playable, strict=False, label_prefix="", allow_outside=False):
    fid = feature.get("id", "?")
    ftype = feature.get("type", "?")
    coords = feature.get("coords")
    if not isinstance(coords, list) or not coords:
        err("%s%s: missing coords" % (label_prefix, fid))
        return
    need = {"point": 1, "polyline": 2, "polygon": 3}.get(ftype)
    if need is not None and len(coords) < need:
        err("%s%s: %s needs >= %d points" % (label_prefix, fid, ftype, need))
    tol = 2 if strict else (240 if allow_outside else 20)
    for idx, pt in enumerate(coords):
        if not isinstance(pt, (list, tuple)) or len(pt) != 2 or not all(is_num(v) for v in pt):
            err("%s%s: bad coord[%d]" % (label_prefix, fid, idx))
            continue
        x, y = float(pt[0]), float(pt[1])
        if not (math.isfinite(x) and math.isfinite(y)):
            err("%s%s: non-finite coord[%d]" % (label_prefix, fid, idx))
        if not (playable[0] - tol <= x <= playable[2] + tol and playable[1] - tol <= y <= playable[3] + tol):
            err("%s%s: coord[%d]=(%s,%s) outside playable rect" % (label_prefix, fid, idx, x, y))


def check_features(name, features, allowed_layers, allowed_types, max_phase, playable):
    ids = []
    for f in features:
        fid = f.get("id")
        if not fid:
            err("%s: feature without id" % name)
            continue
        ids.append(fid)
        for key in ("name", "type", "phase", "coords"):
            if key not in f:
                err("%s %s: missing `%s`" % (name, fid, key))
        if f.get("layer") is not None and allowed_layers is not None and f["layer"] not in allowed_layers:
            err("%s %s: bad layer `%s`" % (name, fid, f["layer"]))
        if f.get("type") not in allowed_types:
            err("%s %s: bad type `%s`" % (name, fid, f.get("type")))
        if f.get("phase") not in range(1, max_phase + 1):
            err("%s %s: bad phase `%s`" % (name, fid, f.get("phase")))
        allow_outside = f.get("layer") == "wind" or f.get("category") == "air"
        check_coords(f, playable, strict=(name == "zoning"), label_prefix=name + " ", allow_outside=allow_outside)
    dup = [k for k, v in Counter(ids).items() if v > 1]
    if dup:
        err("%s: duplicate ids: %s" % (name, ", ".join(sorted(dup))))


def check_strategy(strategy, playable):
    layers = {x["id"] for x in strategy["layers"]}
    for f in strategy["features"]:
        if f.get("layer") not in layers:
            err("strategy %s: bad layer" % f.get("id"))
        expected = {
            "circles": "polygon",
            "eco": "polygon",
            "gateways": "point",
            "arrows": "polyline",
            "wind": "polyline",
        }.get(f.get("layer"))
        if expected and f.get("type") != expected:
            err("strategy %s: layer %s expects %s, got %s" % (f.get("id"), f.get("layer"), expected, f.get("type")))
    check_features("strategy", strategy["features"], layers, {"polygon", "polyline", "point"}, 5, playable)


def check_traffic(traffic, playable):
    categories = {x["id"] for x in traffic["categories"]}
    sub_types = {x["id"]: x for x in traffic["subTypes"]}
    catalog = traffic.get("interchangeCatalog", {})
    check_features(
        "traffic",
        traffic["features"],
        None,
        {"polyline", "point"},
        5,
        playable,
    )
    for f in traffic["features"]:
        fid = f.get("id")
        sub = f.get("subType")
        meta = sub_types.get(sub)
        if not meta:
            err("traffic %s: bad subType `%s`" % (fid, sub))
            continue
        if f.get("category") != meta.get("category"):
            err("traffic %s: category != subType.category" % fid)
        if f.get("category") not in categories:
            err("traffic %s: bad category `%s`" % (fid, f.get("category")))
        if f.get("type") == "point" and sub == "road_interchange":
            if f.get("icType") not in catalog:
                err("traffic %s: unknown icType `%s`" % (fid, f.get("icType")))
            if not f.get("icCode"):
                warn("traffic %s: interchange without icCode" % fid)
        if sub == "transit_metro" and fid.startswith("TR_M") and not f.get("isLead"):
            if not re.match(r"^[1-4]号线", f.get("name", "")):
                err("traffic %s: metro name must start with 1/2/3/4号线" % fid)
        base_name = re.split(r"[（(]", f.get("name", ""))[0].strip()
        suffix = {
            "road_highway": ["高速"],
            "road_express": ["快速路", "绕道", "隧道"],
            "road_arterial": ["大道"],
            "road_collector": ["路", "山道", "环路"],
            "road_local": ["街", "坊路"],
            "road_interchange": ["立交", "环岛"],
        }.get(sub)
        if suffix and not any(base_name.endswith(s) for s in suffix):
            err("traffic %s: name `%s` violates %s suffix rule" % (fid, base_name, sub))


def check_zoning(zoning, traffic, lexicon, playable):
    zone_types = {x["id"] for x in zoning["zoneTypes"]}
    facility_layers = {x["id"] for x in zoning["facilityLayers"]}
    phases = {p["id"] for p in zoning["phases"] if not p.get("disabled")}
    links = {f["id"]: f for f in traffic["features"] if f["type"] == "polyline"}
    for item in zoning["blocks"] + zoning["facilities"]:
        for field in ("accessRef", "roadAccessRef"):
            access = item.get(field)
            if not access:
                continue
            link = links.get(access)
            if not link:
                err("zoning %s: unknown %s %s" % (item.get("id"), field, access))
            elif item.get("phase") in phases and link["phase"] > item["phase"]:
                err("zoning %s: %s %s opens in a later phase" % (item.get("id"), field, access))
            elif field == "roadAccessRef" and (link.get("deferred") or link.get("style") == "tunnel" or
                    link.get("subType") not in {"road_arterial", "road_collector", "road_local", "road_alley"}):
                err("zoning %s: %s cannot serve as ground access" % (item.get("id"), access))
        retire = item.get("retirePhase")
        if retire is not None and (retire not in phases or item.get("phase") not in phases or retire <= item["phase"]):
            err("zoning %s: invalid retirement phase" % item.get("id"))
    for b in zoning["blocks"]:
        if b.get("zoneType") not in zone_types:
            err("zoning %s: bad zoneType `%s`" % (b.get("id"), b.get("zoneType")))
        if b.get("phase") not in phases:
            err("zoning %s: bad phase" % b.get("id"))
        check_coords({"id": b.get("id"), "type": "polygon", "coords": b.get("coords")}, playable, strict=True, label_prefix="zoning block ")
    for f in zoning["facilities"]:
        if f.get("layer") not in facility_layers:
            err("zoning %s: bad facility layer `%s`" % (f.get("id"), f.get("layer")))
        if f.get("phase") not in phases:
            err("zoning %s: bad phase" % f.get("id"))
        check_coords({"id": f.get("id"), "type": "point", "coords": f.get("coords")}, playable, strict=True, label_prefix="zoning facility ")
    for fid, expected in lexicon.get("facilityCanonical", {}).items():
        f = next((x for x in zoning["facilities"] if x.get("id") == fid), None)
        if not f:
            err("zoning: canonical facility `%s` is missing" % fid)
        elif f.get("name") != expected:
            err("zoning %s: name `%s` != canonical `%s`" % (fid, f.get("name"), expected))


VIEW_KINDS = {"overview", "phase", "district"}


def view_signature(views):
    """Comparable fingerprint of the engineering-view spec."""
    return [
        (v.get("id"), v.get("label"), v.get("kind"), tuple(v.get("bbox") or []))
        for v in views
    ]


def check_ui_contract(strategy, traffic, zoning):
    """The front-end contract lives in content meta.ui; fail early if it drifts."""
    for name, dataset in (("strategy", strategy), ("traffic", traffic), ("zoning", zoning)):
        phases = dataset.get("phases", [])
        if not phases:
            err("%s: phases is empty" % name)
        for p in phases:
            if not p.get("label"):
                err("%s phase %s: missing label" % (name, p.get("id")))
            if not p.get("meta"):
                err("%s phase %s: missing meta" % (name, p.get("id")))

    traffic_ui = traffic.get("meta", {}).get("ui", {})
    views = traffic_ui.get("views", [])
    if not views:
        err("traffic.meta.ui.views is empty")
    view_ids = set()
    for v in views:
        if not v.get("id") or not v.get("label"):
            err("traffic.meta.ui.views item needs id/label")
        if v.get("id") in view_ids:
            err("traffic.meta.ui.views duplicate id %s" % v.get("id"))
        view_ids.add(v.get("id"))
        bbox = v.get("bbox")
        if not (isinstance(bbox, list) and len(bbox) == 4 and all(is_num(x) for x in bbox)):
            err("traffic.meta.ui.views %s: bbox must be [x0,y0,x1,y1]" % v.get("id"))
        elif not (bbox[0] < bbox[2] and bbox[1] < bbox[3]):
            err("traffic.meta.ui.views %s: invalid bbox order" % v.get("id"))
        if v.get("kind") is not None and v.get("kind") not in VIEW_KINDS:
            err("traffic.meta.ui.views %s: kind must be one of %s" % (v.get("id"), sorted(VIEW_KINDS)))
    if traffic_ui.get("defaultView") not in view_ids:
        err("traffic.meta.ui.defaultView is not in views")

    for st in traffic.get("subTypes", []):
        for key in ("order", "shortName", "labelPriority", "defaultVisible"):
            if key not in st:
                err("traffic subType %s: missing %s" % (st.get("id"), key))
        if "order" in st and not is_num(st["order"]):
            err("traffic subType %s: order must be numeric" % st.get("id"))
        if "labelPriority" in st and not is_num(st["labelPriority"]):
            err("traffic subType %s: labelPriority must be numeric" % st.get("id"))
        if "defaultVisible" in st and not isinstance(st["defaultVisible"], bool):
            err("traffic subType %s: defaultVisible must be boolean" % st.get("id"))

    shore_classes = traffic.get("shoreClasses") or {}
    allowed_patterns = {"solid", "dashed", "dotted", "ticks"}
    for cid, cls in shore_classes.items():
        if cls.get("pattern") not in allowed_patterns:
            err("traffic.shoreClasses %s: invalid pattern %r" % (cid, cls.get("pattern")))
        for key in ("lineWidth", "underlayWidth", "tickSpacing", "tickLength"):
            if not is_num(cls.get(key)):
                err("traffic.shoreClasses %s: %s must be numeric" % (cid, key))
        if cls.get("pattern") in ("dashed", "dotted") and not cls.get("dash"):
            err("traffic.shoreClasses %s: dash is required for %s" % (cid, cls.get("pattern")))

    feature_ids = {f.get("id") for f in traffic.get("features", [])}
    shore_ids = {s.get("id") for s in traffic.get("shorelines", [])}
    for s in traffic.get("shorelines", []):
        if s.get("shoreClass") not in shore_classes:
            err("traffic shoreline %s: unknown shoreClass %s" % (s.get("id"), s.get("shoreClass")))
        if s.get("linkedRoadId") and s.get("linkedRoadId") not in feature_ids:
            err("traffic shoreline %s: linkedRoadId not found %s" % (s.get("id"), s.get("linkedRoadId")))
    for f in traffic.get("features", []):
        if not isinstance(f.get("deferred"), bool):
            err("traffic feature %s: deferred must be boolean" % f.get("id"))
        if f.get("linkedShoreId") and f.get("linkedShoreId") not in shore_ids:
            err("traffic feature %s: linkedShoreId not found %s" % (f.get("id"), f.get("linkedShoreId")))
        if "widthM" in f and f.get("widthM") is not None:
            wm = f.get("widthM")
            if not is_num(wm) or wm < 2 or wm > 80:
                err("traffic feature %s: widthM must be numeric in [2, 80]" % f.get("id"))

    zoning_ui = zoning.get("meta", {}).get("ui", {})
    zviews = zoning_ui.get("views", [])
    if zviews:
        zids = {v.get("id") for v in zviews}
        if zoning_ui.get("defaultView") not in zids:
            err("zoning.meta.ui.defaultView is not in views")
        for v in zviews:
            bbox = v.get("bbox")
            if not (isinstance(bbox, list) and len(bbox) == 4 and all(is_num(x) for x in bbox)):
                err("zoning.meta.ui.views %s: bbox must be [x0,y0,x1,y1]" % v.get("id"))
            if v.get("kind") is not None and v.get("kind") not in VIEW_KINDS:
                err("zoning.meta.ui.views %s: kind must be one of %s" % (v.get("id"), sorted(VIEW_KINDS)))
        # One engineering-view spec for the whole workbench: the merged city page
        # reads a single list, so a view added on one side must be added on both.
        if view_signature(zviews) != view_signature(views):
            err("traffic/zoning meta.ui.views must be identical "
                "(same ids, labels, kinds and bboxes): %s vs %s"
                % ([v.get("id") for v in views], [v.get("id") for v in zviews]))
    else:
        err("zoning.meta.ui.views is empty")


def check_names(strategy, traffic, zoning, lexicon):
    datasets = {"strategy": strategy, "traffic": traffic, "zoning": zoning}
    forbidden = lexicon.get("forbiddenTerms", [])
    for dname, obj in datasets.items():
        for path, text in strings(obj):
            for term in forbidden:
                if term in text:
                    err("%s%s: deprecated term `%s`" % (dname, path, term))


def check_refs(strategy, traffic, zoning):
    known = set()
    for f in strategy["features"]:
        known.add(f.get("id"))
    for f in traffic["features"]:
        known.add(f.get("id"))
    for sh in traffic.get("shorelines", []):
        known.add(sh.get("id"))
    for b in zoning["blocks"]:
        known.add(b.get("id"))
    for f in zoning["facilities"]:
        known.add(f.get("id"))
    known.discard(None)
    pattern = re.compile(
        r"\b(?:S[1-9]|AR|CO|EX|HW|IC|TR|TN|RL|WAT|AIR|GWY|GW|ECO|ZB|FAC|SH)_[A-Z0-9_]+\b"
    )
    for dname, obj in (("strategy", strategy), ("traffic", traffic), ("zoning", zoning)):
        for path, text in strings(obj):
            for ref in pattern.findall(text):
                if ref not in known:
                    err("%s%s: dangling reference `%s`" % (dname, path, ref))


def check_copy(lexicon):
    files = [
        "index.html",
        "city.html",
        "docs/XUANTONG_PLAN.md",
        "docs/XUANTONG_MASTERPLAN.md",
        "docs/AGENT_WORKBENCH.md",
        "scripts/render_maps.py",
        "scripts/generate_organic_traffic.py",
        "scripts/generate_organic_zoning.py",
        "README.md",
    ]
    for rel_path in files:
        path = os.path.join(BASE_DIR, rel_path)
        if not os.path.exists(path):
            continue
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            text = f.read()
        for term in lexicon.get("copyForbidden", []):
            if term in text:
                err("%s: stale copy `%s`" % (rel_path, term))


def build_water_mask():
    im = np.array(Image.open(MAP_PATH).convert("RGB"), dtype=float)
    raw = (im[:, :, 2] > im[:, :, 0] + 8) & (im[:, :, 0] < 45) & (im[:, :, 1] < 76)
    opened = binary_opening(raw, iterations=1)
    closed = binary_closing(opened, iterations=2)
    labels, count = label(closed)
    sizes = np.bincount(labels.ravel())
    keep = np.zeros(count + 1, dtype=bool)
    keep[sizes >= 500] = True
    keep[0] = False
    return keep[labels]


def poly_mask(coords, width=1600, height=1600):
    img = Image.new("1", (width, height), 0)
    ImageDraw.Draw(img).polygon([tuple(p) for p in coords], fill=1)
    return np.array(img, dtype=bool)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def check_map_meta(playable):
    """Validate content/map.json when present (new agent-ingested map)."""
    path = os.path.join(CONTENT_DIR, "map.json")
    if not os.path.exists(path):
        warn("content/map.json missing (legacy map); map provenance is not recorded")
        return
    with open(path, "r", encoding="utf-8") as f:
        meta = json.load(f)
    for key in ("source", "master", "full4k", "sourceHash", "masterHash", "full4kHash"):
        if key not in meta:
            err("map.json: missing `%s`" % key)
    for key, hash_key in (("master", "masterHash"), ("full4k", "full4kHash"), ("source", "sourceHash")):
        rel = meta.get(key)
        if not rel:
            continue
        abs_path = os.path.join(BASE_DIR, rel)
        if not os.path.exists(abs_path):
            err("map.json: `%s` not found: %s" % (key, rel))
            continue
        if meta.get(hash_key) and sha256_file(abs_path) != meta[hash_key]:
            err("map.json: `%s` hash mismatch: %s" % (key, rel))

    terrain = meta.get("terrain")
    if terrain is None:
        return
    if not isinstance(terrain, dict):
        err("map.json: terrain must be an object")
        return
    for key in ("version", "dataset", "crs", "elevationDatum", "registration", "raw", "derived", "stats"):
        if key not in terrain:
            err("map.json: terrain missing `%s`" % key)
    registration = terrain.get("registration") or {}
    if registration.get("frame") != "map-pixel-1600":
        err("map.json: terrain.registration.frame must be map-pixel-1600")
    if list(registration.get("canvas") or []) != [1600, 1600]:
        err("map.json: terrain.registration.canvas must be [1600, 1600]")
    rect = registration.get("playableRect")
    if not isinstance(rect, list) or [float(v) for v in rect] != [float(v) for v in playable]:
        err("map.json: terrain.registration.playableRect differs from canvas playableRect")

    raw = terrain.get("raw") or {}
    raw_files = raw.get("files") or {}
    if not raw_files:
        err("map.json: terrain.raw.files is empty")
    for rel_path, digest in raw_files.items():
        abs_path = os.path.join(BASE_DIR, rel_path)
        if not os.path.exists(abs_path):
            err("map.json: terrain raw file missing: %s" % rel_path)
        elif digest and sha256_file(abs_path) != digest:
            err("map.json: terrain raw hash mismatch: %s" % rel_path)
    for name in ("elevation", "depth"):
        item = raw.get(name) or {}
        if not item.get("path"):
            err("map.json: terrain.raw.%s.path missing" % name)
        elif item["path"] not in raw_files:
            err("map.json: terrain.raw.%s.path is not listed in terrain.raw.files" % name)

    derived = terrain.get("derived") or {}
    derived_count = 0
    for name in ("elevation", "slope", "hillshade", "waterDepth", "contours"):
        item = derived.get(name)
        if not isinstance(item, dict) or not item.get("path"):
            err("map.json: terrain.derived.%s.path missing" % name)
            continue
        rel_path = item["path"]
        abs_path = os.path.join(BASE_DIR, rel_path)
        if not os.path.exists(abs_path):
            err("map.json: terrain derived file missing: %s" % rel_path)
            continue
        derived_count += 1
        if item.get("sha256") and sha256_file(abs_path) != item["sha256"]:
            err("map.json: terrain derived hash mismatch: %s" % rel_path)
        if name in ("elevation", "slope", "hillshade", "waterDepth"):
            try:
                with Image.open(abs_path) as image:
                    if image.size != (1600, 1600):
                        err("map.json: terrain derived %s must be 1600x1600 (got %s)" % (name, image.size))
            except Exception as exc:
                err("map.json: terrain derived %s cannot be opened (%s)" % (name, exc))
    if derived_count == 5:
        print("[OK] terrain: %s | raw files %d | derived files %d" % (
            terrain.get("dataset"), len(raw_files), derived_count))


def check_district_coverage(strategy, water):
    districts = [f for f in strategy["features"] if f.get("layer") == "circles"]
    if sorted(f.get("id", "") for f in districts) != [f"S{i}" for i in range(1, 10)]:
        err("strategy: administrative districts must be S1–S9")
        return

    bounds = strategy["meta"]["canvas"]["playableRect"]
    rectangle = box(*bounds)
    valid = []
    for district in districts:
        fid = district["id"]
        try:
            geometry = district_shape(district)
            if geometry.is_empty or not geometry.is_valid:
                err(f"strategy {fid}: invalid district geometry ({explain_validity(geometry)})")
                continue
            if not rectangle.covers(geometry):
                err(f"strategy {fid}: district extends outside playable bounds")
            anchor = district.get("labelAt")
            if anchor is not None and not geometry.contains(Point(anchor)):
                err(f"strategy {fid}: labelAt must be inside the district")
        except (GEOSException, IndexError, KeyError, TypeError, ValueError) as exc:
            err(f"strategy {fid}: malformed district geometry ({exc})")
            continue
        valid.append((fid, geometry))

    if len(valid) != len(districts):
        return
    for index, (fid, geometry) in enumerate(valid):
        for other_id, other in valid[:index]:
            overlap = geometry.intersection(other).area
            if overlap > 1e-6:
                err(f"strategy {fid}/{other_id}: districts overlap by {overlap:,.2f} px²")

    land = mask_shape(~water, bounds)
    coverage = union_all([geometry for _, geometry in valid])
    missing = land.difference(coverage)
    if missing.area > 1e-6:
        x, y = missing.representative_point().coords[0]
        err(f"strategy: {missing.area:,.2f} px² of playable land has no district (e.g. {x:.1f}, {y:.1f})")
    else:
        print(f"[OK] districts: {land.area:,.0f} px² of playable land covered")


def check_geometry(strategy, traffic, zoning):
    water = build_water_mask()
    h, w = water.shape
    check_district_coverage(strategy, water)

    eco_mask = np.zeros((h, w), dtype=bool)
    for f in strategy["features"]:
        if f.get("layer") == "eco" and f.get("type") == "polygon":
            for outer, *holes in polygon_rings(f):
                eco_mask |= poly_mask(outer, w, h)
                for hole in holes:
                    eco_mask &= ~poly_mask(hole, w, h)

    # Carto edges can be narrower than a pixel. Use exact intersections for the
    # surveyed boundaries, including roads crossing a thin spur between samples.
    hill_core = twin_hills_core()
    hill_shoulder = twin_hills_shoulder()

    def coverage(footprint, zone):
        if not footprint.area or not footprint.intersects(zone):
            return 0.0
        return footprint.intersection(zone).area / footprint.area * 100

    for b in zoning["blocks"]:
        mask = poly_mask(b["coords"], w, h)
        total = int(mask.sum())
        if total <= 0:
            err("zoning %s: empty polygon" % b.get("id"))
            continue
        water_pct = float((mask & water).sum()) / total * 100.0
        eco_pct = float((mask & eco_mask).sum()) / total * 100.0
        footprint = Polygon(b["coords"]).buffer(0) if len(b["coords"]) >= 3 else Polygon()
        hill_pct = coverage(footprint, hill_core)
        hill_shoulder_pct = coverage(footprint, hill_shoulder)
        if water_pct >= 2.0:
            err("zoning %s: water coverage %.2f%% >= 2%%" % (b.get("id"), water_pct))
        if eco_pct > 1.0:
            err("zoning %s: ECO overlap %.2f%% > 1%%" % (b.get("id"), eco_pct))
        if b.get("zoneType") != "park_civic" and hill_pct > 0.5:
            err("zoning %s: twin-hill core overlap %.2f%% > 0.5%%" % (b.get("id"), hill_pct))
        if hill_shoulder_pct > 0.5:
            warn("zoning %s: twin-hill shoulder coverage %.2f%% (advisory only; review siting)" % (
                b.get("id"), hill_shoulder_pct))

    for f in zoning["facilities"]:
        px, py = f["coords"][0]
        ix, iy = int(round(px)), int(round(py))
        if 0 <= iy < h and 0 <= ix < w and water[iy, ix]:
            err("zoning %s: facility falls in water at (%s,%s)" % (f.get("id"), px, py))
        if hill_core.covers(Point(px, py)):
            err("zoning %s: facility inside twin-hill core at (%s,%s)" % (f.get("id"), px, py))
        elif hill_shoulder.covers(Point(px, py)):
            warn("zoning %s: facility in twin-hill shoulder at (%s,%s) (advisory only)" % (
                f.get("id"), px, py))

    forbidden_by_type = {"road_local": water | eco_mask, "water_ferry": ~water}
    for f in traffic["features"]:
        subtype = f.get("subType")
        if f.get("type") != "polyline" or len(f.get("coords", [])) < 2:
            continue
        coords = f["coords"]
        if subtype in {"road_local", "road_greenway"}:
            centerline = LineString(coords)
            if centerline.intersects(hill_core):
                err("traffic %s: %s enters twin-hill core" % (f.get("id"), subtype))
            if centerline.intersects(hill_shoulder):
                warn("traffic %s: %s touches twin-hill shoulder (advisory only)" % (f.get("id"), subtype))
        if subtype not in forbidden_by_type:
            continue
        forbidden = forbidden_by_type[subtype]
        for a, b in zip(coords, coords[1:]):
            count = max(2, math.ceil(math.dist(a, b) * 4) + 1)
            x, y = np.rint(np.linspace(a, b, count)).astype(int).T
            inside = (0 <= x) & (x < w) & (0 <= y) & (y < h)
            x, y = x[inside], y[inside]
            invalid = np.flatnonzero(forbidden[y, x])
            if invalid.size:
                index = invalid[0]
                reason = "local road enters water or protected land" if subtype == "road_local" else "ferry route enters land"
                err(f"traffic {f.get('id')}: {reason} near ({x[index]},{y[index]})")
                break

    shorelines = traffic.get("shorelines", [])
    if shorelines:
        shore_mask = binary_dilation(water, iterations=1) & (~water)
        dist_to_shore = distance_transform_edt(~shore_mask)
        valid_classes = {"quay_urban", "quay_port", "quay_mixed", "natural_shore"}
        road_ids = {f.get("id") for f in traffic["features"]}
        sh_ids = []
        far_hits = 0
        playable = strategy.get("meta", {}).get("canvas", {}).get("playableRect", [82, 87, 1508, 1513])
        for sh in shorelines:
            sid = sh.get("id")
            if not sid:
                err("traffic shoreline without id")
                continue
            sh_ids.append(sid)
            for key in ("name", "zone", "phase", "shoreClass", "coords", "notes"):
                if key not in sh:
                    err("traffic shoreline %s: missing `%s`" % (sid, key))
            if sh.get("shoreClass") not in valid_classes:
                err("traffic shoreline %s: bad shoreClass `%s`" % (sid, sh.get("shoreClass")))
            phase = sh.get("phase")
            if phase not in range(1, 6):
                err("traffic shoreline %s: bad phase `%s`" % (sid, phase))
            retire = sh.get("retirePhase")
            if retire is not None and (retire not in range(2, 6) or phase not in range(1, retire)):
                err("traffic shoreline %s: bad retirePhase `%s`" % (sid, retire))
            linked = sh.get("linkedRoadId")
            if linked and linked not in road_ids:
                err("traffic shoreline %s: linkedRoadId `%s` not found in traffic.features" % (sid, linked))
            check_coords({"id": sid, "type": "polyline", "coords": sh.get("coords")}, playable, strict=False, label_prefix="shoreline ")
            for px, py in sh.get("coords", []):
                ix, iy = int(round(px)), int(round(py))
                if 0 <= iy < h and 0 <= ix < w:
                    d = float(dist_to_shore[iy, ix])
                    if d > 3.5:
                        far_hits += 1
                        err("traffic shoreline %s: vertex (%s,%s) is %.1fpx (>3.5px) from coastline" % (sid, px, py, d))
        dup_sh = [k for k, v in Counter(sh_ids).items() if v > 1]
        if dup_sh:
            err("traffic shorelines: duplicate ids: %s" % ", ".join(sorted(dup_sh)))
        if far_hits == 0:
            print("[OK] shorelines: %d segments, all vertices <= 3.5px from coastline" % len(shorelines))


def check_transit(traffic, zoning, strategy, water, playable):
    """Validate transit routes, rail trunks, stops, depots/yards, metro stations, and coverage."""
    transit_subs = {"transit_brt", "transit_bus", "transit_microbus", "transit_tram"}
    roads = load_roads(traffic)
    road_by_id = {r["id"]: r for r in roads}
    surface_roads = [r for r in roads if is_stop_eligible_road(r)]
    fac_by_id = {f["id"]: f for f in zoning["facilities"]}
    block_by_id = {b["id"]: b for b in zoning["blocks"]}
    depot_by_id = {
        f["id"]: f
        for f in traffic["features"]
        if f.get("type") == "point" and f.get("depot") is True
    }
    depot_zts = {"transport_site", "ind_mfg", "civic_site", "off_low", "com_low"}
    name_patterns = {
        "transit_brt": r"^BRT [1-9]路",
        "transit_bus": r"^[1-3]\d\d路",
        "transit_microbus": r"^微([1-9]|1\d|20)路",
        "transit_tram": r"^电车 T[1-5] 线",
    }
    allowed_by_sub = {
        "transit_brt": {"road_arterial", "road_collector", "road_express"},
        "transit_bus": {"road_arterial", "road_collector", "road_local", "road_express", "road_highway"},
        "transit_microbus": {"road_arterial", "road_collector", "road_local"},
        "transit_tram": {"road_arterial", "road_collector"},
    }
    expected_depot_sub = {
        "transit_brt": "transit_bus",
        "transit_bus": "transit_bus",
        "transit_microbus": "transit_bus",
        "transit_tram": "transit_tram",
        "transit_metro": "transit_metro",
        "rail_intercity": "rail_intercity",
        "rail_freight": "rail_freight",
    }

    # 1) Validate all depots/yards (bus, tram, metro, passenger rail, freight rail)
    for did, dep in depot_by_id.items():
        pt = dep["coords"][0]
        dphase = int(dep["phase"])
        bref = dep.get("blockRef")
        blk = block_by_id.get(bref) if bref else None
        if not blk:
            err("transit depot %s: missing/unknown blockRef %r" % (did, bref))
        else:
            if blk.get("zoneType") not in depot_zts:
                err("transit depot %s: block %s has disallowed zoneType %r" % (did, bref, blk.get("zoneType")))
            if int(blk["phase"]) > dphase:
                err("transit depot %s: block %s opens in later phase P%s" % (did, bref, blk["phase"]))
            if not point_in_poly(pt, blk["coords"], tol=3.5):
                err("transit depot %s: point not inside block %s" % (did, bref))
        near_road = any(
            int(r["phase"]) <= dphase
            and min(point_seg_dist(pt, r["coords"][i], r["coords"][i + 1])[0] for i in range(len(r["coords"]) - 1)) <= 25.0
            for r in surface_roads
        )
        if not near_road:
            err("transit depot %s: no surface arterial/collector/local road within 25px at P%d" % (did, dphase))

    # 2) Validate bus / brt / microbus / tram polylines
    transit_lines = [
        f for f in traffic["features"] if f.get("type") == "polyline" and f.get("subType") in transit_subs
    ]
    for f in transit_lines:
        fid = f["id"]
        sub = f["subType"]
        phase = int(f["phase"])
        deferred = bool(f.get("deferred", False))
        for req in ("routeCode", "routeClass", "stops", "viaRoads", "headwayMin", "depotRef"):
            if f.get(req) is None:
                err("transit %s: missing required field `%s`" % (fid, req))
        if f.get("depotRef"):
            dep = depot_by_id.get(f["depotRef"])
            if not dep:
                err("transit %s: unknown depotRef `%s`" % (fid, f["depotRef"]))
            else:
                if dep.get("subType") != expected_depot_sub[sub]:
                    err("transit %s: depotRef %s subType %s != %s" % (fid, f["depotRef"], dep.get("subType"), expected_depot_sub[sub]))
                if int(dep["phase"]) > phase:
                    err("transit %s: depotRef %s opens in later phase" % (fid, f["depotRef"]))
        pat = name_patterns.get(sub)
        if pat and not re.match(pat, f.get("name", "")):
            err("transit %s: name `%s` violates %s naming rule" % (fid, f.get("name", ""), sub))

        via_ids = f.get("viaRoads") or []
        via_objs = []
        allowed_subs = allowed_by_sub[sub]
        for rid in via_ids:
            rd = road_by_id.get(rid)
            if not rd:
                err("transit %s: unknown viaRoad `%s`" % (fid, rid))
                continue
            if rd["subType"] not in allowed_subs:
                err("transit %s: viaRoad %s has disallowed subType %s" % (fid, rid, rd["subType"]))
            if sub == "transit_tram" and rd.get("style") == "tunnel":
                err("transit %s: tram cannot use tunnel road %s" % (fid, rid))
            if int(rd["phase"]) > phase:
                err("transit %s: viaRoad %s opens in later phase P%s" % (fid, rid, rd["phase"]))
            if not deferred and rd.get("deferred"):
                err("transit %s: non-deferred route uses deferred road %s" % (fid, rid))
            via_objs.append(rd)

        coords = f["coords"]
        if via_objs:
            bad_pt = on_road(coords, via_objs, tol=SNAP_TOL)
            if bad_pt is not None:
                err("transit %s: polyline leaves road at %s (>%.1fpx)" % (fid, bad_pt, SNAP_TOL))

        stops = f.get("stops") or []
        if len(stops) < 2:
            err("transit %s: needs >= 2 stops, got %d" % (fid, len(stops)))
        elig_surface = [
            r for r in via_objs if is_stop_eligible_road(r) and int(r["phase"]) <= phase and (deferred or not r.get("deferred"))
        ]
        # Compute route distance for each stop
        cum = [0.0]
        for i in range(len(coords) - 1):
            cum.append(cum[-1] + tg_dist(coords[i], coords[i + 1]))
        stop_pos = []
        prev_s = 0.0
        for idx, st in enumerate(stops):
            pt = st["at"]
            best_d = 1e9
            best_s = 0.0
            mono_d = 1e9
            mono_s = prev_s
            for i in range(len(coords) - 1):
                d, u, _ = point_seg_dist(pt, coords[i], coords[i + 1])
                s_val = cum[i] + u * (cum[i + 1] - cum[i])
                if d < best_d:
                    best_d = d
                    best_s = s_val
                if s_val >= prev_s - 5.0 and d <= 1.5:
                    if mono_d > 1.5 or s_val < mono_s:
                        mono_d = d
                        mono_s = s_val
            if best_d > 1.5:
                err("transit %s stop %d (%s): %.1fpx off route polyline" % (fid, idx, st.get("name"), best_d))
            use_s = mono_s if mono_d <= 1.5 else best_s
            stop_pos.append(use_s)
            prev_s = use_s
            on_elig = any(
                min(point_seg_dist(pt, r["coords"][i], r["coords"][i + 1])[0] for i in range(len(r["coords"]) - 1)) <= SNAP_TOL
                for r in elig_surface
            )
            if not on_elig:
                err("transit %s stop %d (%s): not on stop-eligible surface road" % (fid, idx, st.get("name")))
            for ref in st.get("refs") or []:
                fac = fac_by_id.get(ref)
                if not fac or fac.get("layer") not in ("fac_stop", "fac_hub"):
                    err("transit %s stop %d: bad facility ref %r" % (fid, idx, ref))
                elif int(fac["phase"]) > phase:
                    err("transit %s stop %d: ref %s opens in later phase" % (fid, idx, ref))
                elif tg_dist(pt, fac["coords"][0]) > 20.0:
                    err("transit %s stop %d: ref %s is >20px away" % (fid, idx, ref))
        has_non_stop_road = any(not is_stop_eligible_road(r) for r in via_objs)
        for i in range(len(stops) - 1):
            d_eu = tg_dist(stops[i]["at"], stops[i + 1]["at"])
            if d_eu < 18.0:
                err("transit %s stops %d-%d too close (%.1fpx < 18px)" % (fid, i, i + 1, d_eu))
            if not has_non_stop_road and (stop_pos[i + 1] - stop_pos[i]) > 160.0:
                err("transit %s stops %d-%d gap %.1fpx > 160px" % (fid, i, i + 1, stop_pos[i + 1] - stop_pos[i]))

    # 3) Validate metro stations & depotRef
    h, w = water.shape
    for f in traffic["features"]:
        if f.get("subType") == "transit_metro" and f.get("type") == "polyline":
            fid = f["id"]
            phase = int(f["phase"])
            dref = f.get("depotRef")
            dep = depot_by_id.get(dref) if dref else None
            if not dep or dep.get("subType") != "transit_metro":
                err("transit metro %s: missing/invalid metro depotRef %r" % (fid, dref))
            elif int(dep["phase"]) > phase:
                err("transit metro %s: depotRef %s opens in later phase" % (fid, dref))
            if f.get("isLead"):
                continue
            sts = f.get("stations") or []
            if len(sts) < 2:
                err("transit metro %s: needs >= 2 stations" % fid)
            seen_names = set()
            coords = f["coords"]
            for idx, st in enumerate(sts):
                nm = st.get("name", "")
                if nm in seen_names:
                    err("transit metro %s: duplicate station name `%s`" % (fid, nm))
                seen_names.add(nm)
                pt = st["at"]
                d_line = min(point_seg_dist(pt, coords[i], coords[i + 1])[0] for i in range(len(coords) - 1))
                if d_line > 1.5:
                    err("transit metro %s station `%s`: %.1fpx off line" % (fid, nm, d_line))
                ix, iy = int(round(pt[0])), int(round(pt[1]))
                if 0 <= iy < h and 0 <= ix < w and water[iy, ix]:
                    err("transit metro %s station `%s`: falls in water" % (fid, nm))

    # 3b) Validate passenger & freight rail depotRef and boundary connectivity
    px0, py0, px1, py1 = playable
    def touches_boundary(coords):
        return any(
            p[0] <= px0 + 5.0 or p[0] >= px1 - 5.0 or p[1] <= py0 + 5.0 or p[1] >= py1 - 5.0
            for p in coords
        )
    for rail_sub in ("rail_intercity", "rail_freight"):
        rlines = [f for f in traffic["features"] if f.get("subType") == rail_sub and f.get("type") == "polyline"]
        for f in rlines:
            fid = f["id"]
            phase = int(f["phase"])
            dref = f.get("depotRef")
            dep = depot_by_id.get(dref) if dref else None
            if not dep or dep.get("subType") != rail_sub:
                err("rail %s: missing/invalid %s depotRef %r" % (fid, rail_sub, dref))
            elif int(dep["phase"]) > phase:
                err("rail %s: depotRef %s opens in later phase" % (fid, dref))
        # Connected components must each reach a playable boundary
        par = list(range(len(rlines)))
        def find_c(i):
            while par[i] != i:
                par[i] = par[par[i]]
                i = par[i]
            return i
        for i in range(len(rlines)):
            ci = rlines[i]["coords"]
            for j in range(i + 1, len(rlines)):
                cj = rlines[j]["coords"]
                linked = any(
                    point_seg_dist(p, cj[k], cj[k + 1])[0] <= 5.0
                    for p in ci for k in range(len(cj) - 1)
                ) or any(
                    point_seg_dist(p, ci[k], ci[k + 1])[0] <= 5.0
                    for p in cj for k in range(len(ci) - 1)
                )
                if linked:
                    par[find_c(i)] = find_c(j)
        comps = {}
        for i, f in enumerate(rlines):
            comps.setdefault(find_c(i), []).append(f)
        for comp in comps.values():
            if not any(touches_boundary(f["coords"]) for f in comp):
                err("rail %s: isolated rail component %s does not reach map boundary" % (rail_sub, [f["id"] for f in comp]))

    # 4) Coverage summary (warn only)
    all_stops = [
        (st["at"], int(line["phase"]), bool(line.get("deferred", False)), st.get("refs") or [])
        for line in transit_lines
        for st in line.get("stops") or []
    ]
    districts = [(f["id"], district_shape(f)) for f in strategy["features"] if f.get("layer") == "circles"]
    g1_types = {"res_low", "res_med", "res_mix", "res_high", "com_low", "com_high", "off_low", "off_high", "civic_site"}
    g2_types = {"res_high", "res_mix", "com_high", "off_high"}
    g1_hit = g1_tot = g2_hit = g2_tot = g3_hit = g3_tot = 0
    res_phases = {}
    for b in zoning["blocks"]:
        zt = b.get("zoneType")
        bp = int(b["phase"])
        cx, cy = poly_centroid(b["coords"])
        p = Point(cx, cy)
        did = next((d for d, poly in districts if poly.covers(p)), "OTHER")
        if zt.startswith("res_"):
            res_phases[did] = min(res_phases.get(did, 99), bp)
        elig = [s[0] for s in all_stops if s[1] <= bp]
        min_d = min((tg_dist((cx, cy), sp) for sp in elig), default=1e9)
        if zt in g1_types:
            g1_tot += 1
            if min_d <= 50.0:
                g1_hit += 1
        if zt in g2_types:
            g2_tot += 1
            if min_d <= 30.0:
                g2_hit += 1
        if zt == "ind_mfg":
            g3_tot += 1
            if min_d <= 80.0:
                g3_hit += 1

    referenced = set()
    for line in transit_lines:
        for st in line.get("stops") or []:
            referenced.update(st.get("refs") or [])
    for f in traffic["features"]:
        if f.get("facilityRef"):
            referenced.add(f["facilityRef"])
    missing_facs = [
        f["id"]
        for f in zoning["facilities"]
        if f.get("layer") in ("fac_stop", "fac_hub") and f["id"] not in referenced
    ]
    res_fail = []
    for did, min_p in res_phases.items():
        poly = next((p for d, p in districts if d == did), None)
        if poly is None:
            continue
        ok = any(
            not line.get("deferred", False)
            and int(line["phase"]) <= min_p
            and any(poly.covers(Point(st["at"][0], st["at"][1])) for st in line.get("stops") or [])
            for line in transit_lines
        )
        if not ok:
            res_fail.append(did)

    g1_pct = g1_hit / g1_tot * 100.0 if g1_tot else 100.0
    g2_pct = g2_hit / g2_tot * 100.0 if g2_tot else 100.0
    g3_pct = g3_hit / g3_tot * 100.0 if g3_tot else 100.0
    print(
        "[INFO] transit coverage: G1(<=500m)=%d/%d (%.1f%%) | G2(core<=300m)=%d/%d (%.1f%%) | G3(ind<=800m)=%d/%d (%.1f%%) | missingFac=%d | resOpenFail=%d"
        % (g1_hit, g1_tot, g1_pct, g2_hit, g2_tot, g2_pct, g3_hit, g3_tot, g3_pct, len(missing_facs), len(res_fail))
    )
    if g1_pct < 95.0:
        warn("transit coverage G1 %.1f%% < 95%%" % g1_pct)
    if g2_pct < 90.0:
        warn("transit coverage G2 %.1f%% < 90%%" % g2_pct)
    if g3_pct < 80.0:
        warn("transit coverage G3 %.1f%% < 80%%" % g3_pct)
    if missing_facs:
        warn("transit coverage missing fac_stop/hub: %s" % ", ".join(missing_facs))
    if res_fail:
        warn("transit coverage res district opening fail: %s" % ", ".join(res_fail))


def main():
    strategy = load("strategy")
    traffic = load("traffic")
    zoning = load("zoning")
    lexicon = load("lexicon")

    if not strategy.get("meta", {}).get("canvas"):
        err("strategy: missing meta.canvas")
    canvas = strategy.get("meta", {}).get("canvas", {})
    playable = canvas.get("playableRect", [82, 87, 1508, 1513])
    if canvas.get("width") != 1600 or canvas.get("height") != 1600:
        err("strategy: canvas must be 1600x1600")
    for name, obj in (("traffic", traffic), ("zoning", zoning)):
        other = obj.get("meta", {}).get("canvas", {}).get("playableRect")
        if other and list(other) != list(playable):
            err("%s: playableRect differs from strategy" % name)

    check_strategy(strategy, playable)
    check_traffic(traffic, playable)
    check_zoning(zoning, traffic, lexicon, playable)
    check_ui_contract(strategy, traffic, zoning)
    check_names(strategy, traffic, zoning, lexicon)
    check_refs(strategy, traffic, zoning)
    check_copy(lexicon)
    check_map_meta(playable)
    check_geometry(strategy, traffic, zoning)
    check_transit(traffic, zoning, strategy, build_water_mask(), playable)

    traffic_features = traffic["features"]
    print("[INFO] strategy features: %d" % len(strategy["features"]))
    print("[INFO] traffic features: %d" % len(traffic_features))
    print("[INFO] collectors: %d | interchanges: %d | local roads: %d | shorelines: %d" % (
        sum(1 for f in traffic_features if f["subType"] == "road_collector"),
        sum(1 for f in traffic_features if f["subType"] == "road_interchange"),
        sum(1 for f in traffic_features if f["subType"] == "road_local"),
        len(traffic.get("shorelines", [])),
    ))
    print("[INFO] zoning blocks: %d | facilities: %d" % (len(zoning["blocks"]), len(zoning["facilities"])))
    print("[INFO] highway names: %s" % ", ".join(
        sorted(s["name"].split("（")[0] for s in traffic_features if s["subType"] == "road_highway")
    ))

    for w in WARNINGS:
        print("[WARN] " + w)
    if ERRORS:
        print("\n[FAIL] %d validation error(s):" % len(ERRORS))
        for e in ERRORS:
            print("  - " + e)
        return 1
    print("\n[OK] content validation passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
