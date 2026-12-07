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
    path = os.path.join(CONTENT_DIR, name + ".json")
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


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
        if sub == "transit_metro" and fid.startswith("TR_M"):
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


def check_zoning(zoning, lexicon, playable):
    zone_types = {x["id"] for x in zoning["zoneTypes"]}
    facility_layers = {x["id"] for x in zoning["facilityLayers"]}
    for b in zoning["blocks"]:
        if b.get("zoneType") not in zone_types:
            err("zoning %s: bad zoneType `%s`" % (b.get("id"), b.get("zoneType")))
        if b.get("phase") not in (1, 2):
            err("zoning %s: bad phase" % b.get("id"))
        check_coords({"id": b.get("id"), "type": "polygon", "coords": b.get("coords")}, playable, strict=True, label_prefix="zoning block ")
    for f in zoning["facilities"]:
        if f.get("layer") not in facility_layers:
            err("zoning %s: bad facility layer `%s`" % (f.get("id"), f.get("layer")))
        if f.get("phase") not in (1, 2):
            err("zoning %s: bad phase" % f.get("id"))
        check_coords({"id": f.get("id"), "type": "point", "coords": f.get("coords")}, playable, strict=True, label_prefix="zoning facility ")
    for fid, expected in lexicon.get("facilityCanonical", {}).items():
        f = next((x for x in zoning["facilities"] if x.get("id") == fid), None)
        if not f:
            err("zoning: canonical facility `%s` is missing" % fid)
        elif f.get("name") != expected:
            err("zoning %s: name `%s` != canonical `%s`" % (fid, f.get("name"), expected))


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
        "traffic.html",
        "zoning.html",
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


def check_map_meta():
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


def check_geometry(strategy, traffic, zoning):
    water = build_water_mask()
    h, w = water.shape

    eco_mask = np.zeros((h, w), dtype=bool)
    for f in strategy["features"]:
        if f.get("layer") == "eco" and f.get("type") == "polygon":
            eco_mask |= poly_mask(f["coords"], w, h)

    yy, xx = np.mgrid[0:h, 0:w]
    hill_mask = ((xx - 564.0) ** 2 + (yy - 738.0) ** 2 <= 26.0 ** 2) | (
        (xx - 675.0) ** 2 + (yy - 803.0) ** 2 <= 28.0 ** 2
    )

    for b in zoning["blocks"]:
        mask = poly_mask(b["coords"], w, h)
        total = int(mask.sum())
        if total <= 0:
            err("zoning %s: empty polygon" % b.get("id"))
            continue
        water_pct = float((mask & water).sum()) / total * 100.0
        eco_pct = float((mask & eco_mask).sum()) / total * 100.0
        hill_pct = float((mask & hill_mask).sum()) / total * 100.0
        if water_pct >= 2.0:
            err("zoning %s: water coverage %.2f%% >= 2%%" % (b.get("id"), water_pct))
        if eco_pct > 1.0:
            err("zoning %s: ECO overlap %.2f%% > 1%%" % (b.get("id"), eco_pct))
        if b.get("zoneType") != "park_civic" and hill_pct > 0.5:
            err("zoning %s: twin-hill overlap %.2f%% > 0.5%%" % (b.get("id"), hill_pct))

    for f in zoning["facilities"]:
        px, py = f["coords"][0]
        ix, iy = int(round(px)), int(round(py))
        if 0 <= iy < h and 0 <= ix < w and water[iy, ix]:
            err("zoning %s: facility falls in water at (%s,%s)" % (f.get("id"), px, py))

    local_water_hits = 0
    for f in traffic["features"]:
        if f.get("subType") != "road_local" or f.get("type") != "polyline":
            continue
        for px, py in f["coords"]:
            ix, iy = int(round(px)), int(round(py))
            if 0 <= iy < h and 0 <= ix < w and water[iy, ix]:
                local_water_hits += 1
                err("traffic %s: local road vertex in water at (%s,%s)" % (f.get("id"), px, py))
    if local_water_hits == 0:
        print("[OK] local roads: 0 water vertices")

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
            if sh.get("phase") not in range(1, 6):
                err("traffic shoreline %s: bad phase `%s`" % (sid, sh.get("phase")))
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
    check_zoning(zoning, lexicon, playable)
    check_ui_contract(strategy, traffic, zoning)
    check_names(strategy, traffic, zoning, lexicon)
    check_refs(strategy, traffic, zoning)
    check_copy(lexicon)
    check_map_meta()
    check_geometry(strategy, traffic, zoning)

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
