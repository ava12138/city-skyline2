#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""AI-native spatial context, visual diff preview, and soft audit for plan.py."""
import json
import math
import os
from PIL import Image, ImageDraw, ImageFont
import numpy as np
from shapely import STRtree
from shapely.geometry import LineString, MultiPolygon, Point, Polygon

import content_store
import cs2_scale
import service_review
import facility_fit
import district_geometry
import terrain

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONTENT_DIR = os.path.join(BASE_DIR, "content")
ASSETS_DIR = os.path.join(BASE_DIR, "assets")
TERRAIN_DIR = os.path.join(ASSETS_DIR, "terrain")
MAP_MASTER = os.path.join(ASSETS_DIR, "map-master.jpg")
MAP_SIZE = 1600

COLLECTIONS = (
    ("strategy", "features"),
    ("traffic", "features"),
    ("traffic", "shorelines"),
    ("zoning", "blocks"),
    ("zoning", "facilities"),
)

REF_SCALAR_FIELDS = (
    "linkedRoadId",
    "linkedShoreId",
    "accessRef",
    "roadAccessRef",
    "facilityRef",
    "blockRef",
    "depotRef",
)
REF_LIST_FIELDS = ("viaRoads", "hubs")
AUDIT_REF_FIELDS = ("linkedRoadId", "linkedShoreId", "accessRef")

AUDIT_THRESHOLDS = {
    "sharp_turn_warn_deg": 25.0,
    "sharp_turn_high_deg": 70.0,
    "sharp_turn_skip_subtypes": frozenset({"road_greenway", "road_interchange"}),
    "dangling_subtypes": frozenset({"road_collector", "road_local"}),
    "dangling_road_dist_px": 16.0,
    "dangling_boundary_dist_px": 20.0,
    "terrain_road_grade_pct": dict(terrain.ROAD_GRADE_LIMITS_PCT),
    "terrain_block_mean_slope_pct": float(terrain.BLOCK_MEAN_SLOPE_LIMIT_PCT),
    "terrain_facility_slope_pct": float(terrain.FACILITY_SLOPE_LIMIT_PCT),
    "terrain_skip_styles": frozenset({"bridge", "tunnel", "elevated"}),
    "terrain_scale_m_per_px": 10.05,
    "terrain_step_px": 5.0,
}

PREVIEW_STYLE = {
    "min_crop_px": 240,
    "min_panel_w": 420,
    "max_panel_w": 720,
    "header_h": 54,
    "divider_w": 4,
    "header_bg": (17, 24, 39, 255),
    "text_light": (243, 244, 246, 255),
    "text_muted": (156, 163, 175, 255),
    "removed": (239, 68, 68, 255),
    "added": (34, 197, 94, 255),
    "modified": (245, 158, 11, 255),
    "focus": (56, 189, 248, 255),
    "context_line": (226, 232, 240, 95),
    "context_fill": (226, 232, 240, 32),
    "context_outline": (226, 232, 240, 75),
    "label_bg": (15, 23, 42, 210),
}

FONT_CANDIDATES = (
    r"C:\Windows\Fonts\msyhbd.ttc",
    r"C:\Windows\Fonts\msyh.ttc",
    r"C:\Windows\Fonts\segoeui.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
)


def _load_font(size):
    for path in FONT_CANDIDATES:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except OSError:
                continue
    return ImageFont.load_default()


def _is_point_pair(val):
    return (
        isinstance(val, (list, tuple))
        and len(val) >= 2
        and isinstance(val[0], (int, float))
        and isinstance(val[1], (int, float))
    )


def _coords_list(item):
    raw = item.get("coords")
    if not raw:
        return []
    if _is_point_pair(raw):
        return [(float(raw[0]), float(raw[1]))]
    pts = []
    for p in raw:
        if _is_point_pair(p):
            pts.append((float(p[0]), float(p[1])))
    return pts


def item_points(item):
    pts = list(_coords_list(item))
    for ring in item.get("holes") or []:
        for p in ring:
            if _is_point_pair(p):
                pts.append((float(p[0]), float(p[1])))
    for part in item.get("parts") or []:
        for ring in part:
            for p in ring:
                if _is_point_pair(p):
                    pts.append((float(p[0]), float(p[1])))
    return pts


def _is_polygon_item(item, dataset, collection):
    if collection == "blocks":
        return True
    if dataset == "strategy" and item.get("type") == "polygon":
        return True
    if item.get("parts") or item.get("holes"):
        return True
    return False


def _is_point_item(item, dataset, collection):
    if collection == "facilities":
        return True
    if item.get("type") == "point":
        return True
    return len(_coords_list(item)) == 1


def _dedupe_ring(pts):
    out = []
    for p in pts:
        if not out or p != out[-1]:
            out.append(p)
    return out


def item_geom(item, dataset, collection):
    pts = _coords_list(item)
    if not pts:
        return None
    if _is_polygon_item(item, dataset, collection):
        if item.get("parts") or item.get("holes"):
            try:
                return district_geometry.district_shape(item)
            except Exception:
                pass
        clean = _dedupe_ring(pts)
        if len(clean) >= 3:
            poly = Polygon(clean)
            if not poly.is_valid:
                poly = poly.buffer(0)
            return poly
        if len(clean) == 2:
            return LineString(clean)
        return Point(clean[0])
    if _is_point_item(item, dataset, collection):
        return Point(pts[0])
    clean = _dedupe_ring(pts)
    if len(clean) >= 2:
        return LineString(clean)
    return Point(clean[0])


def item_bbox(item):
    pts = item_points(item)
    if not pts:
        return None
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return (min(xs), min(ys), max(xs), max(ys))


def item_centroid(item, dataset, collection):
    geom = item_geom(item, dataset, collection)
    if geom is not None and not geom.is_empty:
        c = geom.representative_point() if geom.geom_type in ("Polygon", "MultiPolygon") else geom.centroid
        return (float(c.x), float(c.y))
    pts = item_points(item)
    if not pts:
        return None
    return (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))


def clamp_bbox(bbox, pad=80, min_size=240):
    x0, y0, x1, y1 = bbox
    x0 -= pad
    y0 -= pad
    x1 += pad
    y1 += pad
    w = x1 - x0
    h = y1 - y0
    if w < min_size:
        d = (min_size - w) / 2.0
        x0 -= d
        x1 += d
    if h < min_size:
        d = (min_size - h) / 2.0
        y0 -= d
        y1 += d
    if x0 < 0:
        x1 = min(float(MAP_SIZE), x1 - x0)
        x0 = 0.0
    if x1 > MAP_SIZE:
        x0 = max(0.0, x0 - (x1 - MAP_SIZE))
        x1 = float(MAP_SIZE)
    if y0 < 0:
        y1 = min(float(MAP_SIZE), y1 - y0)
        y0 = 0.0
    if y1 > MAP_SIZE:
        y0 = max(0.0, y0 - (y1 - MAP_SIZE))
        y1 = float(MAP_SIZE)
    ix0 = max(0, int(math.floor(x0)))
    iy0 = max(0, int(math.floor(y0)))
    ix1 = min(MAP_SIZE, int(math.ceil(x1)))
    iy1 = min(MAP_SIZE, int(math.ceil(y1)))
    if ix1 - ix0 < 2:
        ix1 = min(MAP_SIZE, ix0 + 2)
    if iy1 - iy0 < 2:
        iy1 = min(MAP_SIZE, iy0 + 2)
    return (ix0, iy0, ix1, iy1)


def _iter_items(content):
    for dataset, collection in COLLECTIONS:
        for item in content.get(dataset, {}).get(collection, []):
            yield dataset, collection, item


def load_terrain_rasters():
    elev_path = os.path.join(TERRAIN_DIR, "elevation-1600.png")
    slope_path = os.path.join(TERRAIN_DIR, "slope-1600.png")
    depth_path = os.path.join(TERRAIN_DIR, "water-depth-1600.png")
    if not (os.path.exists(elev_path) and os.path.exists(slope_path) and os.path.exists(depth_path)):
        return None
    offset_m = 0.0
    no_data = 65535
    map_meta_path = os.path.join(CONTENT_DIR, "map.json")
    if os.path.exists(map_meta_path):
        try:
            meta = content_store.load_json(map_meta_path)
            elev_meta = meta.get("terrain", {}).get("derived", {}).get("elevation", {})
            offset_m = float(elev_meta.get("offsetM", 0.0))
            no_data = int(elev_meta.get("noData", 65535))
        except Exception:
            pass
    return {
        "elevation": np.array(Image.open(elev_path)),
        "slope": np.array(Image.open(slope_path)),
        "waterDepth": np.array(Image.open(depth_path)),
        "offsetM": offset_m,
        "noData": no_data,
    }


def sample_terrain_point(rasters, x, y):
    if rasters is None:
        return None
    if x < 0 or x >= MAP_SIZE or y < 0 or y >= MAP_SIZE:
        return None
    ix = min(MAP_SIZE - 1, max(0, int(round(x))))
    iy = min(MAP_SIZE - 1, max(0, int(round(y))))
    raw_elev = int(rasters["elevation"][iy, ix])
    if raw_elev == rasters["noData"]:
        return None
    elev_grid = rasters["elevation"].astype(np.float64)
    elev_v = float(terrain.sample_grid(elev_grid, [x], [y], order=1)[0]) - rasters["offsetM"]
    if raw_elev == rasters["noData"] or elev_v > 60000:
        elev_v = float(raw_elev) - rasters["offsetM"]
    slope_pct = float(terrain.sample_grid(rasters["slope"], [x], [y], order=1)[0])
    depth_m = float(terrain.sample_grid(rasters["waterDepth"], [x], [y], order=0)[0])
    return {
        "elevationM": round(elev_v, 2),
        "slopePct": round(slope_pct, 2),
        "slopeDeg": round(math.degrees(math.atan(slope_pct / 100.0)), 2),
        "waterDepthM": round(max(depth_m, 0.0), 2),
        "isWater": bool(depth_m > 0),
    }


def _find_district(content, x, y):
    pt = Point(x, y)
    for feat in content.get("strategy", {}).get("features", []):
        if feat.get("layer") != "circles":
            continue
        try:
            shape = district_geometry.district_shape(feat)
            if shape.covers(pt):
                return {"id": feat.get("id"), "name": feat.get("name")}
        except Exception:
            continue
    return None


def _item_outgoing_refs(item):
    refs = []
    for field in REF_SCALAR_FIELDS:
        val = item.get(field)
        if isinstance(val, str) and val.strip():
            refs.append((field, val.strip()))
    for field in REF_LIST_FIELDS:
        vals = item.get(field)
        if isinstance(vals, list):
            for v in vals:
                if isinstance(v, str) and v.strip():
                    refs.append((field, v.strip()))
                elif isinstance(v, dict) and isinstance(v.get("ref"), str) and v["ref"].strip():
                    refs.append((field, v["ref"].strip()))
    stations = item.get("stations")
    if isinstance(stations, list):
        for st in stations:
            if isinstance(st, dict) and isinstance(st.get("ref"), str) and st["ref"].strip():
                refs.append(("stations.ref", st["ref"].strip()))
    return refs


def _index_content(content):
    index = {}
    for dataset, collection, item in _iter_items(content):
        item_id = item.get("id")
        if item_id:
            index[item_id] = (dataset, collection, item)
    return index


def _extract_references(content, target_ids):
    target_set = set(target_ids)
    index = _index_content(content)
    incoming = []
    outgoing = []
    seen_in = set()
    seen_out = set()

    for tid in target_ids:
        entry = index.get(tid)
        if not entry:
            continue
        _ds, _col, item = entry
        for field, ref_id in _item_outgoing_refs(item):
            key = (tid, field, ref_id)
            if key in seen_out:
                continue
            seen_out.add(key)
            target = index.get(ref_id)
            outgoing.append({
                "fromId": tid,
                "field": field,
                "targetId": ref_id,
                "exists": target is not None,
                "targetName": target[2].get("name") if target else None,
            })

    for dataset, collection, item in _iter_items(content):
        src_id = item.get("id")
        if not src_id or src_id in target_set:
            continue
        for field, ref_id in _item_outgoing_refs(item):
            if ref_id in target_set:
                key = (src_id, field, ref_id)
                if key in seen_in:
                    continue
                seen_in.add(key)
                incoming.append({
                    "id": src_id,
                    "name": item.get("name"),
                    "collection": collection,
                    "field": field,
                    "targetId": ref_id,
                })

    return {"incoming": incoming, "outgoing": outgoing}


def _compact_nearby_entry(item, collection, dist_px):
    entry = {
        "id": item.get("id"),
        "name": item.get("name"),
        "phase": item.get("phase"),
        "distancePx": round(float(dist_px), 1),
        "collection": collection,
    }
    if collection == "features":
        entry["subType"] = item.get("subType")
        wm, wsrc = cs2_scale.road_width_m(item)
        if wsrc != "none":
            entry["widthM"] = wm
            entry["widthSource"] = wsrc
    elif collection == "shorelines":
        entry["shoreType"] = item.get("shoreType") or item.get("shoreClass")
    elif collection == "blocks":
        entry["zoneType"] = item.get("zoneType")
    elif collection == "facilities":
        entry["layer"] = item.get("layer")
    return entry


# ---------------------------------------------------------------------------
# 1. Visual Diff Preview
# ---------------------------------------------------------------------------

def diff_content_items(before, after):
    changes = {"added": [], "removed": [], "modified": []}
    for dataset, collection in COLLECTIONS:
        b_map = {
            item["id"]: item
            for item in before.get(dataset, {}).get(collection, [])
            if item.get("id")
        }
        a_map = {
            item["id"]: item
            for item in after.get(dataset, {}).get(collection, [])
            if item.get("id")
        }
        for item_id, item in a_map.items():
            if item_id not in b_map:
                changes["added"].append((dataset, collection, item))
            elif b_map[item_id] != item:
                changes["modified"].append((dataset, collection, b_map[item_id], item))
        for item_id, item in b_map.items():
            if item_id not in a_map:
                changes["removed"].append((dataset, collection, item))
    return changes


def _union_bbox(bboxes):
    valid = [b for b in bboxes if b is not None]
    if not valid:
        return None
    return (
        min(b[0] for b in valid),
        min(b[1] for b in valid),
        max(b[2] for b in valid),
        max(b[3] for b in valid),
    )


def _to_panel(pts, x0, y0, scale):
    return [((p[0] - x0) * scale, (p[1] - y0) * scale) for p in pts]


def _draw_item_overlay(draw, item, dataset, collection, x0, y0, scale, color, width=3, fill_alpha=75):
    pts = _coords_list(item)
    if not pts:
        return
    if _is_polygon_item(item, dataset, collection) and len(pts) >= 3:
        fill = (color[0], color[1], color[2], fill_alpha)
        outline = (color[0], color[1], color[2], 235)
        draw.polygon(_to_panel(pts, x0, y0, scale), fill=fill, outline=outline)
        for part in item.get("parts") or []:
            if part and len(part[0]) >= 3:
                draw.polygon(_to_panel(part[0], x0, y0, scale), fill=fill, outline=outline)
    elif _is_point_item(item, dataset, collection):
        px, py = _to_panel([pts[0]], x0, y0, scale)[0]
        r = max(5, int(round(5 * min(scale, 1.5))))
        draw.ellipse((px - r, py - r, px + r, py + r), fill=color, outline=(255, 255, 255, 255), width=2)
    elif len(pts) >= 2:
        draw.line(_to_panel(pts, x0, y0, scale), fill=color, width=width, joint="curve")


def _draw_label(draw, text, cx, cy, panel_w, panel_h, font, accent_color):
    if not text:
        return
    bbox = draw.textbbox((0, 0), text, font=font)
    tw = bbox[2] - bbox[0]
    th = bbox[3] - bbox[1]
    pad_x, pad_y = 4, 2
    lx = max(4, min(panel_w - tw - pad_x * 2 - 4, int(round(cx - tw / 2.0))))
    ly = max(4, min(panel_h - th - pad_y * 2 - 4, int(round(cy - th / 2.0))))
    rect = (lx - pad_x, ly - pad_y, lx + tw + pad_x, ly + th + pad_y)
    draw.rounded_rectangle(rect, radius=3, fill=PREVIEW_STYLE["label_bg"], outline=accent_color, width=1)
    draw.text((lx, ly - 1), text, fill=PREVIEW_STYLE["text_light"], font=font)


def _load_map_crop(crop_box, panel_w, panel_h):
    x0, y0, x1, y1 = crop_box
    if os.path.exists(MAP_MASTER):
        with Image.open(MAP_MASTER) as base_img:
            crop = base_img.convert("RGBA").crop((x0, y0, x1, y1))
            return crop.resize((panel_w, panel_h), Image.Resampling.LANCZOS)
    return Image.new("RGBA", (panel_w, panel_h), (30, 41, 59, 255))


def _bbox_intersects(a, b):
    return not (a[2] < b[0] or a[0] > b[2] or a[3] < b[1] or a[1] > b[3])


def _draw_context_layer(draw, content, skip_ids, crop_box, scale):
    x0, y0, x1, y1 = crop_box
    for dataset, collection in (("zoning", "blocks"), ("traffic", "features"), ("traffic", "shorelines")):
        for item in content.get(dataset, {}).get(collection, []):
            item_id = item.get("id")
            if item_id in skip_ids:
                continue
            bb = item_bbox(item)
            if not bb or not _bbox_intersects(bb, crop_box):
                continue
            pts = _coords_list(item)
            if not pts:
                continue
            if collection == "blocks" and len(pts) >= 3:
                draw.polygon(
                    _to_panel(pts, x0, y0, scale),
                    fill=PREVIEW_STYLE["context_fill"],
                    outline=PREVIEW_STYLE["context_outline"],
                )
            elif len(pts) >= 2:
                draw.line(_to_panel(pts, x0, y0, scale), fill=PREVIEW_STYLE["context_line"], width=1)


def render_preview(before, after, out_path, proposal_id="", title="", pad=80):
    changes = diff_content_items(before, after)
    bboxes = []
    changed_ids = set()
    for _ds, _col, item in changes["added"]:
        bboxes.append(item_bbox(item))
        changed_ids.add(item.get("id"))
    for _ds, _col, item in changes["removed"]:
        bboxes.append(item_bbox(item))
        changed_ids.add(item.get("id"))
    for _ds, _col, b_item, a_item in changes["modified"]:
        bboxes.append(item_bbox(b_item))
        bboxes.append(item_bbox(a_item))
        changed_ids.add(b_item.get("id"))

    union = _union_bbox(bboxes)
    if union is None:
        return None

    crop_box = clamp_bbox(union, pad=pad, min_size=PREVIEW_STYLE["min_crop_px"])
    x0, y0, x1, y1 = crop_box
    crop_w = x1 - x0
    crop_h = y1 - y0

    if crop_w < PREVIEW_STYLE["min_panel_w"]:
        scale = PREVIEW_STYLE["min_panel_w"] / float(crop_w)
    elif crop_w > PREVIEW_STYLE["max_panel_w"]:
        scale = PREVIEW_STYLE["max_panel_w"] / float(crop_w)
    else:
        scale = 1.0
    panel_w = max(PREVIEW_STYLE["min_panel_w"], min(PREVIEW_STYLE["max_panel_w"], int(round(crop_w * scale))))
    panel_h = max(240, int(round(crop_h * scale)))

    left_panel = _load_map_crop(crop_box, panel_w, panel_h)
    right_panel = left_panel.copy()
    left_overlay = Image.new("RGBA", (panel_w, panel_h), (0, 0, 0, 0))
    right_overlay = Image.new("RGBA", (panel_w, panel_h), (0, 0, 0, 0))
    dl = ImageDraw.Draw(left_overlay)
    dr = ImageDraw.Draw(right_overlay)

    _draw_context_layer(dl, before, changed_ids, crop_box, scale)
    _draw_context_layer(dr, after, changed_ids, crop_box, scale)

    font_label = _load_font(12)
    font_title = _load_font(15)
    font_sub = _load_font(12)

    left_labels = []
    right_labels = []

    for ds, col, item in changes["removed"]:
        _draw_item_overlay(dl, item, ds, col, x0, y0, scale, PREVIEW_STYLE["removed"], width=4, fill_alpha=95)
        c = item_centroid(item, ds, col)
        if c:
            left_labels.append((item.get("id"), (c[0] - x0) * scale, (c[1] - y0) * scale, PREVIEW_STYLE["removed"]))

    for ds, col, item in changes["added"]:
        _draw_item_overlay(dr, item, ds, col, x0, y0, scale, PREVIEW_STYLE["added"], width=4, fill_alpha=95)
        c = item_centroid(item, ds, col)
        if c:
            right_labels.append((item.get("id"), (c[0] - x0) * scale, (c[1] - y0) * scale, PREVIEW_STYLE["added"]))

    for ds, col, b_item, a_item in changes["modified"]:
        _draw_item_overlay(dl, b_item, ds, col, x0, y0, scale, PREVIEW_STYLE["modified"], width=4, fill_alpha=90)
        _draw_item_overlay(dr, a_item, ds, col, x0, y0, scale, PREVIEW_STYLE["modified"], width=4, fill_alpha=90)
        cb = item_centroid(b_item, ds, col)
        ca = item_centroid(a_item, ds, col)
        if cb:
            left_labels.append((b_item.get("id"), (cb[0] - x0) * scale, (cb[1] - y0) * scale, PREVIEW_STYLE["modified"]))
        if ca:
            right_labels.append((a_item.get("id"), (ca[0] - x0) * scale, (ca[1] - y0) * scale, PREVIEW_STYLE["modified"]))

    for label, lx, ly, color in left_labels[:30]:
        _draw_label(dl, label, lx, ly, panel_w, panel_h, font_label, color)
    for label, lx, ly, color in right_labels[:30]:
        _draw_label(dr, label, lx, ly, panel_w, panel_h, font_label, color)

    left_panel = Image.alpha_composite(left_panel, left_overlay)
    right_panel = Image.alpha_composite(right_panel, right_overlay)

    header_h = PREVIEW_STYLE["header_h"]
    div_w = PREVIEW_STYLE["divider_w"]
    total_w = panel_w * 2 + div_w
    total_h = header_h + panel_h
    canvas = Image.new("RGBA", (total_w, total_h), PREVIEW_STYLE["header_bg"])
    canvas.paste(left_panel, (0, header_h))
    canvas.paste(right_panel, (panel_w + div_w, header_h))

    dc = ImageDraw.Draw(canvas)
    header_title = ("%s  %s" % (proposal_id, title)).strip() if title else (proposal_id or "Proposal Preview")
    dc.text((12, 8), header_title, fill=PREVIEW_STYLE["text_light"], font=font_title)

    legend_items = [
        ("Removed", PREVIEW_STYLE["removed"]),
        ("Added", PREVIEW_STYLE["added"]),
        ("Modified", PREVIEW_STYLE["modified"]),
    ]
    rx = total_w - 12
    for label, color in reversed(legend_items):
        tb = dc.textbbox((0, 0), label, font=font_sub)
        tw = tb[2] - tb[0]
        rx -= tw
        dc.text((rx, 10), label, fill=PREVIEW_STYLE["text_light"], font=font_sub)
        rx -= 16
        dc.rectangle((rx, 12, rx + 10, 22), fill=color)
        rx -= 14

    stats_text = "+%d  -%d  ~%d  |  crop (%d,%d)-(%d,%d)" % (
        len(changes["added"]), len(changes["removed"]), len(changes["modified"]),
        x0, y0, x1, y1,
    )
    dc.text((12, 32), "BEFORE", fill=PREVIEW_STYLE["removed"], font=font_sub)
    dc.text((panel_w + div_w + 12, 32), "AFTER", fill=PREVIEW_STYLE["added"], font=font_sub)
    sb = dc.textbbox((0, 0), stats_text, font=font_sub)
    dc.text((total_w - (sb[2] - sb[0]) - 12, 32), stats_text, fill=PREVIEW_STYLE["text_muted"], font=font_sub)

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    canvas.convert("RGB").save(out_path, format="PNG")
    return out_path


# ---------------------------------------------------------------------------
# 2. Spatial Context Lookup
# ---------------------------------------------------------------------------

def _find_focus_item(content, item_id, dataset_filter=None):
    datasets = (dataset_filter,) if dataset_filter else ("traffic", "zoning", "strategy")
    for ds in datasets:
        for col_ds, col in COLLECTIONS:
            if col_ds != ds:
                continue
            for item in content.get(ds, {}).get(col, []):
                if item.get("id") == item_id:
                    return ds, col, item
    return None, None, None


def _blend_terrain_overlay(base_rgba, crop_box, panel_w, panel_h):
    """Overlay subtle steep-slope tint (>12% amber, >20% red) and 20m contours onto a context crop."""
    x0, y0, x1, y1 = crop_box
    slope_path = os.path.join(TERRAIN_DIR, "slope-1600.png")
    contour_path = os.path.join(TERRAIN_DIR, "contours-1600.geojson")
    out = base_rgba.copy()
    if os.path.exists(slope_path):
        try:
            slope_img = Image.open(slope_path).crop((x0, y0, x1, y1)).resize((panel_w, panel_h), Image.BILINEAR)
            s_arr = np.array(slope_img, dtype=np.float32)
            tint = np.zeros((panel_h, panel_w, 4), dtype=np.uint8)
            amber = (s_arr >= 12.0) & (s_arr < 20.0)
            red = s_arr >= 20.0
            tint[amber] = (245, 158, 11, 58)
            tint[red] = (239, 68, 68, 92)
            out = Image.alpha_composite(out, Image.fromarray(tint, mode="RGBA"))
        except Exception:
            pass
    if os.path.exists(contour_path):
        try:
            scale_x = panel_w / float(max(1, x1 - x0))
            scale_y = panel_h / float(max(1, y1 - y0))
            c_layer = Image.new("RGBA", (panel_w, panel_h), (0, 0, 0, 0))
            cd = ImageDraw.Draw(c_layer)
            fc = content_store.load_json(contour_path)
            for feat in fc.get("features") or []:
                coords = (feat.get("geometry") or {}).get("coordinates") or []
                if len(coords) < 2:
                    continue
                xs = [p[0] for p in coords]
                ys = [p[1] for p in coords]
                if max(xs) < x0 or min(xs) > x1 or max(ys) < y0 or min(ys) > y1:
                    continue
                elev = float((feat.get("properties") or {}).get("elevationM") or 0.0)
                major = abs(elev % 100.0) < 1e-3
                pts = [((p[0] - x0) * scale_x, (p[1] - y0) * scale_y) for p in coords]
                cd.line(pts, fill=(92, 64, 40, 155 if major else 90), width=2 if major else 1)
            out = Image.alpha_composite(out, c_layer)
        except Exception:
            pass
    return out


def _render_context_crop(content, query_geom, focus_info, nearby, cx, cy, radius, out_path, show_terrain=True):
    if focus_info is not None:
        bb = item_bbox(focus_info[2]) or (cx, cy, cx, cy)
        crop_box = clamp_bbox(bb, pad=max(radius, 60), min_size=PREVIEW_STYLE["min_crop_px"])
    else:
        crop_box = clamp_bbox((cx - radius, cy - radius, cx + radius, cy + radius), pad=40, min_size=PREVIEW_STYLE["min_crop_px"])
    x0, y0, x1, y1 = crop_box
    crop_w, crop_h = x1 - x0, y1 - y0
    scale = min(PREVIEW_STYLE["max_panel_w"] / float(crop_w), max(1.0, PREVIEW_STYLE["min_panel_w"] / float(crop_w)))
    panel_w = max(PREVIEW_STYLE["min_panel_w"], min(PREVIEW_STYLE["max_panel_w"], int(round(crop_w * scale))))
    panel_h = max(240, int(round(crop_h * scale)))

    base = _load_map_crop(crop_box, panel_w, panel_h)
    if show_terrain:
        base = _blend_terrain_overlay(base, crop_box, panel_w, panel_h)
    overlay = Image.new("RGBA", (panel_w, panel_h), (0, 0, 0, 0))
    d = ImageDraw.Draw(overlay)
    font_label = _load_font(11)
    font_title = _load_font(14)

    index = _index_content(content)
    nearby_ids = []
    for bucket in ("blocks", "traffic", "shorelines", "facilities"):
        for entry in nearby.get(bucket, []):
            nearby_ids.append(entry["id"])

    _draw_context_layer(d, content, set(nearby_ids), crop_box, scale)

    for nid in nearby_ids:
        found = index.get(nid)
        if not found:
            continue
        ds, col, item = found
        _draw_item_overlay(d, item, ds, col, x0, y0, scale, PREVIEW_STYLE["modified"], width=2, fill_alpha=45)
        c = item_centroid(item, ds, col)
        if c:
            _draw_label(d, nid, (c[0] - x0) * scale, (c[1] - y0) * scale, panel_w, panel_h, font_label, PREVIEW_STYLE["modified"])

    if focus_info is not None:
        ds, col, item = focus_info
        _draw_item_overlay(d, item, ds, col, x0, y0, scale, PREVIEW_STYLE["focus"], width=4, fill_alpha=100)
        _draw_label(d, item.get("id"), (cx - x0) * scale, (cy - y0) * scale, panel_w, panel_h, font_label, PREVIEW_STYLE["focus"])
    else:
        px = (cx - x0) * scale
        py = (cy - y0) * scale
        rr = radius * scale
        d.ellipse((px - rr, py - rr, px + rr, py + rr), outline=PREVIEW_STYLE["focus"], width=2)
        d.ellipse((px - 5, py - 5, px + 5, py + 5), fill=PREVIEW_STYLE["focus"], outline=(255, 255, 255, 255), width=2)

    img = Image.alpha_composite(base, overlay)
    header_h = 34
    canvas = Image.new("RGBA", (panel_w, panel_h + header_h), PREVIEW_STYLE["header_bg"])
    canvas.paste(img, (0, header_h))
    dc = ImageDraw.Draw(canvas)
    title = (
        "Context: %s  (pad=%dpx)" % (focus_info[2].get("id"), int(round(radius)))
        if focus_info is not None
        else "Context: (%.1f, %.1f)  r=%dpx" % (cx, cy, int(round(radius)))
    )
    dc.text((10, 8), title, fill=PREVIEW_STYLE["text_light"], font=font_title)
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    canvas.convert("RGB").save(out_path, format="PNG")
    return out_path


def query_context(content, x=None, y=None, radius=80.0, item_id=None, dataset=None, pad=60.0, phase=5, crop_path=None, show_terrain=True):
    focus_info = None
    focus_item = None
    if item_id:
        ds, col, item = _find_focus_item(content, item_id, dataset_filter=dataset)
        if item is None:
            raise KeyError("id not found: %s" % item_id)
        focus_info = (ds, col, item)
        focus_item = item
        geom = item_geom(item, ds, col)
        centroid = item_centroid(item, ds, col)
        if geom is None or centroid is None:
            raise ValueError("item %s has no geometry" % item_id)
        cx, cy = centroid
        eff_radius = float(pad)
        query_geom = geom
    else:
        if x is None or y is None:
            raise ValueError("specify either --id or both --x and --y")
        cx, cy = float(x), float(y)
        eff_radius = float(radius)
        query_geom = Point(cx, cy)

    rasters = load_terrain_rasters()
    terrain_sample = sample_terrain_point(rasters, cx, cy)
    try:
        terrain_summary = terrain.summarize_neighborhood_terrain(cx, cy, radius_px=eff_radius)
    except Exception:
        terrain_summary = None
    district = _find_district(content, cx, cy)

    buckets = {"traffic": [], "shorelines": [], "blocks": [], "facilities": []}
    bucket_map = {
        ("traffic", "features"): "traffic",
        ("traffic", "shorelines"): "shorelines",
        ("zoning", "blocks"): "blocks",
        ("zoning", "facilities"): "facilities",
    }

    for (ds, col), bucket in bucket_map.items():
        for item in content.get(ds, {}).get(col, []):
            if item_id and item.get("id") == item_id:
                continue
            item_phase = item.get("phase")
            if item_phase is not None and item_phase > phase:
                continue
            g = item_geom(item, ds, col)
            if g is None or g.is_empty:
                continue
            dist = float(g.distance(query_geom))
            if dist <= eff_radius:
                buckets[bucket].append(_compact_nearby_entry(item, col, dist))

    for bucket in buckets:
        buckets[bucket].sort(key=lambda r: (r["distancePx"], r["id"] or ""))
        buckets[bucket] = buckets[bucket][:15]

    if buckets["blocks"]:
        road_idx = cs2_scale.build_road_scale_index(content.get("traffic", {}), phase=phase)
        b_lookup = {b.get("id"): b for b in content.get("zoning", {}).get("blocks", [])}
        for entry in buckets["blocks"]:
            b_obj = b_lookup.get(entry.get("id"))
            if b_obj is not None:
                m = cs2_scale.analyze_block_scale(b_obj, road_idx)
                if m is not None:
                    entry["scale"] = {
                        "rowOverlapPct": m["rowOverlapPct"],
                        "netAreaM2": m["netAreaM2"],
                        "effectiveDepthCells": m["effectiveDepthCells"],
                        "envelopeCoveredPct": m["envelopeCoveredPct"],
                    }

    if item_id:
        ref_targets = [item_id]
    else:
        all_nearby = []
        for b in ("traffic", "shorelines", "blocks", "facilities"):
            all_nearby.extend(buckets[b])
        all_nearby.sort(key=lambda r: r["distancePx"])
        ref_targets = [r["id"] for r in all_nearby[:5] if r.get("id")]

    references = _extract_references(content, ref_targets)

    result = {
        "query": {
            "x": round(cx, 2),
            "y": round(cy, 2),
            "radius": round(eff_radius, 2),
            "id": item_id,
            "phase": int(phase),
        },
        "district": district,
        "terrain": terrain_sample,
        "terrainSummary": terrain_summary,
        "focus": focus_item,
        "nearby": buckets,
        "references": references,
    }

    if crop_path:
        _render_context_crop(
            content, query_geom, focus_info, buckets, cx, cy, eff_radius, crop_path, show_terrain=show_terrain
        )
        result["crop"] = crop_path

    return result


def format_context_text(ctx):
    q = ctx["query"]
    lines = []
    if q["id"]:
        lines.append("Context for %s at (%.1f, %.1f) | pad=%.0fpx | phase<=P%d" % (
            q["id"], q["x"], q["y"], q["radius"], q["phase"]))
    else:
        lines.append("Context at (%.1f, %.1f) | radius=%.0fpx | phase<=P%d" % (
            q["x"], q["y"], q["radius"], q["phase"]))
    dist = ctx["district"]
    lines.append("District: %s" % ("%s (%s)" % (dist["id"], dist["name"]) if dist else "none"))
    t = ctx["terrain"]
    if t:
        water = "yes (%.1fm)" % t["waterDepthM"] if t["isWater"] else "no"
        lines.append("Terrain:  elev=%.1fm | slope=%.1f%% (%.1f deg) | water=%s" % (
            t["elevationM"], t["slopePct"], t["slopeDeg"], water))
    else:
        lines.append("Terrain:  unavailable")
    if ctx["focus"]:
        f = ctx["focus"]
        lines.append("Focus:    %s | %s | P%s" % (f.get("id"), f.get("name"), f.get("phase")))
    for bucket in ("traffic", "shorelines", "blocks", "facilities"):
        rows = ctx["nearby"][bucket]
        lines.append("Nearby %s (%d):" % (bucket, len(rows)))
        for r in rows:
            kind = r.get("subType") or r.get("shoreType") or r.get("zoneType") or r.get("layer") or ""
            lines.append("  %-22s P%-2s %-16s %5.1fpx  %s" % (
                r["id"], r.get("phase"), kind, r["distancePx"], r.get("name") or ""))
    refs = ctx["references"]
    if refs["outgoing"] or refs["incoming"]:
        lines.append("References: %d outgoing, %d incoming" % (len(refs["outgoing"]), len(refs["incoming"])))
        for r in refs["outgoing"][:10]:
            status = "" if r["exists"] else " [MISSING]"
            lines.append("  out %-14s -> %-20s%s" % (r["field"], r["targetId"], status))
        for r in refs["incoming"][:10]:
            lines.append("  in  %-20s (%s.%s)" % (r["id"], r["collection"], r["field"]))
    if ctx.get("crop"):
        lines.append("Crop:     %s" % ctx["crop"])
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# 3. Soft Geometry / Engineering Audit
# ---------------------------------------------------------------------------

def _turn_angle_deg(a, b, c):
    dx1, dy1 = b[0] - a[0], b[1] - a[1]
    dx2, dy2 = c[0] - b[0], c[1] - b[1]
    if math.hypot(dx1, dy1) < 1e-6 or math.hypot(dx2, dy2) < 1e-6:
        return 0.0
    d1 = math.atan2(dy1, dx1)
    d2 = math.atan2(dy2, dx2)
    return abs(((d2 - d1) * 180.0 / math.pi + 180.0) % 360.0 - 180.0)


def _road_max_grade_from_1600(elev_grid, offset_m, no_data, coords):
    points = terrain._polyline_samples(coords, step_px=AUDIT_THRESHOLDS["terrain_step_px"])
    if len(points) < 2:
        return 0.0
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    zs = terrain.sample_grid(elev_grid, xs, ys, order=1)
    scale_m = AUDIT_THRESHOLDS["terrain_scale_m_per_px"]
    max_grade = 0.0
    for i in range(len(points) - 1):
        if zs[i] >= no_data - 1 or zs[i + 1] >= no_data - 1:
            continue
        run = math.hypot((xs[i + 1] - xs[i]) * scale_m, (ys[i + 1] - ys[i]) * scale_m)
        if run <= 1e-6:
            continue
        grade = abs((zs[i + 1] - offset_m) - (zs[i] - offset_m)) / run * 100.0
        if grade > max_grade:
            max_grade = grade
    return float(max_grade)


def _playable_rect(content):
    rect = content.get("strategy", {}).get("meta", {}).get("canvas", {}).get("playableRect")
    if isinstance(rect, list) and len(rect) == 4:
        return [float(v) for v in rect]
    return [0.0, 0.0, float(MAP_SIZE), float(MAP_SIZE)]


def _boundary_dist(pt, rect):
    x, y = pt
    x0, y0, x1, y1 = rect
    return min(x - x0, x1 - x, y - y0, y1 - y)


def _finding_key(f):
    return (f["rule"], f["id"], f.get("subKey", ""))


def run_audit(content, phases=None, only_ids=None, rasters=None):
    phase_set = set(phases) if phases is not None else None
    id_filter = set(only_ids) if only_ids is not None else None
    if rasters is None:
        rasters = load_terrain_rasters()

    index = _index_content(content)
    playable = _playable_rect(content)

    # Build spatial index of all road geometries for dangling_endpoint checks
    road_ids = []
    road_geoms = []
    for feat in content.get("traffic", {}).get("features", []):
        if feat.get("category") != "road":
            continue
        g = item_geom(feat, "traffic", "features")
        if g is not None and not g.is_empty:
            road_ids.append(feat.get("id"))
            road_geoms.append(g)
    road_tree = STRtree(road_geoms) if road_geoms else None

    elev_float = rasters["elevation"].astype(np.float64) if rasters is not None else None
    slope_grid = rasters["slope"].astype(np.float64) if rasters is not None else None

    findings = []
    hill_core = district_geometry.twin_hills_core()
    hill_shoulder = district_geometry.twin_hills_shoulder()

    def want(item):
        item_id = item.get("id")
        if id_filter is not None:
            return item_id in id_filter
        if phase_set is not None:
            p = item.get("phase")
            return p in phase_set
        return True

    # 1. Traffic features: sharp_turn, dangling_endpoint, terrain_slope, ref_check
    for feat in content.get("traffic", {}).get("features", []):
        if not want(feat):
            continue
        fid = feat.get("id")
        sub = feat.get("subType")
        coords = _coords_list(feat)

        if feat.get("category") == "road" and feat.get("type") == "polyline" and len(coords) >= 2:
            road_line = LineString(coords)
            core_length = road_line.intersection(hill_core).length
            if core_length > 0:
                findings.append({
                    "rule": "twin_hill_core",
                    "severity": "high",
                    "id": fid,
                    "collection": "features",
                    "phase": feat.get("phase"),
                    "subKey": "hill_core",
                    "message": "enters twin-hill core for %.1f px (hard-protected)" % core_length,
                    "details": {"overlapPx": round(core_length, 2), "kind": "core"},
                })
            shoulder_length = road_line.intersection(hill_shoulder).length
            if shoulder_length > 0:
                findings.append({
                    "rule": "twin_hill_shoulder",
                    "severity": "warn",
                    "id": fid,
                    "collection": "features",
                    "phase": feat.get("phase"),
                    "subKey": "hill_shoulder",
                    "message": "touches twin-hill shoulder for %.1f px (advisory only)" % shoulder_length,
                    "details": {"overlapPx": round(shoulder_length, 2), "kind": "shoulder"},
                })

        if feat.get("category") == "road" and feat.get("type") != "point":
            # sharp_turn
            if sub not in AUDIT_THRESHOLDS["sharp_turn_skip_subtypes"] and len(coords) >= 3:
                worst_angle = 0.0
                worst_idx = -1
                warn_count = 0
                for i in range(1, len(coords) - 1):
                    ang = _turn_angle_deg(coords[i - 1], coords[i], coords[i + 1])
                    if ang > AUDIT_THRESHOLDS["sharp_turn_warn_deg"]:
                        warn_count += 1
                    if ang > worst_angle:
                        worst_angle = ang
                        worst_idx = i
                if worst_angle > AUDIT_THRESHOLDS["sharp_turn_warn_deg"]:
                    sev = "high" if worst_angle > AUDIT_THRESHOLDS["sharp_turn_high_deg"] else "warn"
                    findings.append({
                        "rule": "sharp_turn",
                        "severity": sev,
                        "id": fid,
                        "collection": "features",
                        "phase": feat.get("phase"),
                        "subKey": "",
                        "message": "max turn %.1f deg at vertex %d (%d turns > %.0f deg)" % (
                            worst_angle, worst_idx, warn_count, AUDIT_THRESHOLDS["sharp_turn_warn_deg"]),
                        "details": {
                            "maxTurnDeg": round(worst_angle, 1),
                            "vertexIndex": worst_idx,
                            "at": [round(coords[worst_idx][0], 1), round(coords[worst_idx][1], 1)],
                            "turnCount": warn_count,
                        },
                    })

            # dangling_endpoint
            if (
                sub in AUDIT_THRESHOLDS["dangling_subtypes"]
                and len(coords) >= 2
                and not feat.get("loop")
                and math.hypot(coords[0][0] - coords[-1][0], coords[0][1] - coords[-1][1]) > 1e-3
                and road_tree is not None
            ):
                road_thresh = AUDIT_THRESHOLDS["dangling_road_dist_px"]
                bound_thresh = AUDIT_THRESHOLDS["dangling_boundary_dist_px"]
                for end_name, end_pt in (("start", coords[0]), ("end", coords[-1])):
                    bdist = _boundary_dist(end_pt, playable)
                    if bdist <= bound_thresh:
                        continue
                    pt = Point(end_pt)
                    cand_indices = road_tree.query(pt.buffer(road_thresh))
                    connected = False
                    for idx in cand_indices:
                        if road_ids[idx] == fid:
                            continue
                        if road_geoms[idx].distance(pt) <= road_thresh:
                            connected = True
                            break
                    if not connected:
                        nearest_px = min(
                            (road_geoms[i].distance(pt) for i in range(len(road_geoms)) if road_ids[i] != fid),
                            default=9999.0,
                        )
                        findings.append({
                            "rule": "dangling_endpoint",
                            "severity": "warn",
                            "id": fid,
                            "collection": "features",
                            "phase": feat.get("phase"),
                            "subKey": end_name,
                            "message": "%s endpoint %.1fpx from nearest road (limit %.0fpx)" % (
                                end_name, nearest_px, road_thresh),
                            "details": {
                                "end": end_name,
                                "at": [round(end_pt[0], 1), round(end_pt[1], 1)],
                                "nearestRoadPx": round(float(nearest_px), 1),
                                "boundaryDistPx": round(float(bdist), 1),
                            },
                        })

            # terrain_slope (road)
            if (
                rasters is not None
                and sub in AUDIT_THRESHOLDS["terrain_road_grade_pct"]
                and feat.get("style") not in AUDIT_THRESHOLDS["terrain_skip_styles"]
                and len(coords) >= 2
            ):
                limit = AUDIT_THRESHOLDS["terrain_road_grade_pct"][sub]
                grade = _road_max_grade_from_1600(elev_float, rasters["offsetM"], rasters["noData"], coords)
                if grade > limit:
                    findings.append({
                        "rule": "terrain_slope",
                        "severity": "warn",
                        "id": fid,
                        "collection": "features",
                        "phase": feat.get("phase"),
                        "subKey": "road",
                        "message": "max grade %.1f%% exceeds %.1f%% limit (%s)" % (grade, limit, sub),
                        "details": {"maxGradePct": round(grade, 1), "limitPct": limit, "subType": sub},
                    })

        _check_item_refs(feat, "features", index, findings)

    # 2. Shorelines: ref_check
    for shore in content.get("traffic", {}).get("shorelines", []):
        if not want(shore):
            continue
        _check_item_refs(shore, "shorelines", index, findings)

    # 3. Blocks: terrain_slope, CS2 real-scale / 6-cell envelope, ref_check
    road_scale_idx = cs2_scale.build_road_scale_index(
        content.get("traffic", {}), phase=max(phases) if phases else 5
    )
    for block in content.get("zoning", {}).get("blocks", []):
        if not want(block):
            continue
        if rasters is not None:
            stats = terrain._block_slope_stats(block, slope_grid)
            limit = AUDIT_THRESHOLDS["terrain_block_mean_slope_pct"]
            if stats and stats["meanPct"] > limit:
                findings.append({
                    "rule": "terrain_slope",
                    "severity": "warn",
                    "id": block.get("id"),
                    "collection": "blocks",
                    "phase": block.get("phase"),
                    "subKey": "block",
                    "message": "mean slope %.1f%% exceeds %.1f%% limit" % (stats["meanPct"], limit),
                    "details": {"meanPct": stats["meanPct"], "p95Pct": stats["p95Pct"], "limitPct": limit},
                })
        scale_m = cs2_scale.analyze_block_scale(block, road_scale_idx)
        if scale_m is not None:
            if (
                scale_m["rowOverlapPct"] >= cs2_scale.ROW_OVERLAP_MIN_PCT
                and scale_m["rowOverlapAreaM2"] >= cs2_scale.ROW_OVERLAP_MIN_M2
            ):
                findings.append({
                    "rule": "block_road_overlap",
                    "severity": "warn",
                    "id": block.get("id"),
                    "collection": "blocks",
                    "phase": block.get("phase"),
                    "subKey": "row",
                    "message": "overlap %.1f%% (%.0f m2) with real road ROW" % (
                        scale_m["rowOverlapPct"], scale_m["rowOverlapAreaM2"]
                    ),
                    "details": scale_m,
                })
            if not scale_m["exempt"]:
                if scale_m["netAreaM2"] > 0 and scale_m["effectiveDepthCells"] < cs2_scale.MIN_SHALLOW_DEPTH_CELLS:
                    findings.append({
                        "rule": "block_too_shallow",
                        "severity": "warn",
                        "id": block.get("id"),
                        "collection": "blocks",
                        "phase": block.get("phase"),
                        "subKey": "depth",
                        "message": "net depth %.1fm (%.1f cells < %.0f cells)" % (
                            scale_m["effectiveDepthM"], scale_m["effectiveDepthCells"], cs2_scale.MIN_SHALLOW_DEPTH_CELLS
                        ),
                        "details": scale_m,
                    })
                if (
                    scale_m["uncoveredCorePct"] >= cs2_scale.UNCOVERED_CORE_MIN_PCT
                    and scale_m["uncoveredCoreAreaM2"] >= cs2_scale.UNCOVERED_CORE_MIN_M2
                ):
                    findings.append({
                        "rule": "block_uncovered_core",
                        "severity": "warn",
                        "id": block.get("id"),
                        "collection": "blocks",
                        "phase": block.get("phase"),
                        "subKey": "core",
                        "message": "uncovered core %.1f%% (%.0f m2) outside 6-cell (48m) road envelope" % (
                            scale_m["uncoveredCorePct"], scale_m["uncoveredCoreAreaM2"]
                        ),
                        "details": scale_m,
                    })
        block_geom = item_geom(block, "zoning", "blocks")
        if block_geom is not None and not block_geom.is_empty and block_geom.area > 0:
            core_share = block_geom.intersection(hill_core).area / block_geom.area * 100.0
            shoulder_share = block_geom.intersection(hill_shoulder).area / block_geom.area * 100.0
            if block.get("zoneType") != "park_civic" and core_share > 0.5:
                findings.append({
                    "rule": "twin_hill_core",
                    "severity": "high",
                    "id": block.get("id"),
                    "collection": "blocks",
                    "phase": block.get("phase"),
                    "subKey": "hill_core",
                    "message": "twin-hill core overlap %.2f%% of block" % core_share,
                    "details": {"overlapPct": round(core_share, 2), "kind": "core"},
                })
            if shoulder_share > 0.5:
                findings.append({
                    "rule": "twin_hill_shoulder",
                    "severity": "warn",
                    "id": block.get("id"),
                    "collection": "blocks",
                    "phase": block.get("phase"),
                    "subKey": "hill_shoulder",
                    "message": "twin-hill shoulder overlap %.2f%% (advisory only)" % shoulder_share,
                    "details": {"overlapPct": round(shoulder_share, 2), "kind": "shoulder"},
                })
        _check_item_refs(block, "blocks", index, findings)

    # 4. Facilities: terrain_slope, ref_check
    for fac in content.get("zoning", {}).get("facilities", []):
        if not want(fac):
            continue
        if rasters is not None:
            coords = _coords_list(fac)
            if coords:
                x, y = coords[0]
                slope_pct = float(terrain.sample_grid(slope_grid, [x], [y], order=1)[0])
                limit = AUDIT_THRESHOLDS["terrain_facility_slope_pct"]
                if slope_pct > limit:
                    findings.append({
                        "rule": "terrain_slope",
                        "severity": "warn",
                        "id": fac.get("id"),
                        "collection": "facilities",
                        "phase": fac.get("phase"),
                        "subKey": "facility",
                        "message": "site slope %.1f%% exceeds %.1f%% limit" % (slope_pct, limit),
                        "details": {"slopePct": round(slope_pct, 1), "limitPct": round(limit, 1)},
                    })
        fac_coords = _coords_list(fac)
        if fac_coords:
            fac_point = Point(fac_coords[0])
            if hill_core.covers(fac_point):
                findings.append({
                    "rule": "twin_hill_core",
                    "severity": "high",
                    "id": fac.get("id"),
                    "collection": "facilities",
                    "phase": fac.get("phase"),
                    "subKey": "hill_core",
                    "message": "facility inside twin-hill core",
                    "details": {"at": [round(fac_coords[0][0], 1), round(fac_coords[0][1], 1)], "kind": "core"},
                })
            elif hill_shoulder.covers(fac_point):
                findings.append({
                    "rule": "twin_hill_shoulder",
                    "severity": "warn",
                    "id": fac.get("id"),
                    "collection": "facilities",
                    "phase": fac.get("phase"),
                    "subKey": "hill_shoulder",
                    "message": "facility in twin-hill shoulder (advisory only)",
                    "details": {"at": [round(fac_coords[0][0], 1), round(fac_coords[0][1], 1)], "kind": "shoulder"},
                })
        _check_item_refs(fac, "facilities", index, findings)

    findings.sort(key=lambda f: (0 if f["severity"] == "high" else 1, f["rule"], f["id"] or "", f.get("subKey", "")))
    return findings


def _check_item_refs(item, collection, index, findings):
    item_id = item.get("id")
    item_phase = item.get("phase")
    for field in AUDIT_REF_FIELDS:
        ref_id = item.get(field)
        if not isinstance(ref_id, str) or not ref_id.strip():
            continue
        ref_id = ref_id.strip()
        target = index.get(ref_id)
        if target is None:
            findings.append({
                "rule": "ref_check",
                "severity": "high",
                "id": item_id,
                "collection": collection,
                "phase": item_phase,
                "subKey": "%s:%s" % (field, ref_id),
                "message": "%s=%s not found" % (field, ref_id),
                "details": {"field": field, "targetId": ref_id, "reason": "missing"},
            })
            continue
        t_item = target[2]
        t_retire = t_item.get("retirePhase")
        t_phase = t_item.get("phase")
        if t_retire is not None and item_phase is not None and item_phase >= t_retire:
            findings.append({
                "rule": "ref_check",
                "severity": "warn",
                "id": item_id,
                "collection": collection,
                "phase": item_phase,
                "subKey": "%s:%s" % (field, ref_id),
                "message": "%s=%s retires at P%s (item is P%s)" % (field, ref_id, t_retire, item_phase),
                "details": {"field": field, "targetId": ref_id, "reason": "retired", "targetRetirePhase": t_retire},
            })
        elif t_phase is not None and item_phase is not None and t_phase > item_phase:
            findings.append({
                "rule": "ref_check",
                "severity": "warn",
                "id": item_id,
                "collection": collection,
                "phase": item_phase,
                "subKey": "%s:%s" % (field, ref_id),
                "message": "%s=%s starts at P%s (later than item P%s)" % (field, ref_id, t_phase, item_phase),
                "details": {"field": field, "targetId": ref_id, "reason": "later_phase", "targetPhase": t_phase},
            })


def audit_proposal_diff(before, after, rasters=None):
    changes = diff_content_items(before, after)
    added_ids = {item["id"] for _ds, _col, item in changes["added"] if item.get("id")}
    removed_ids = {item["id"] for _ds, _col, item in changes["removed"] if item.get("id")}
    modified_ids = {a["id"] for _ds, _col, _b, a in changes["modified"] if a.get("id")}

    # Also include items referencing any removed ID so newly broken refs are caught
    ref_affected = set()
    if removed_ids:
        for _ds, _col, item in _iter_items(after):
            for field in AUDIT_REF_FIELDS:
                if item.get(field) in removed_ids and item.get("id"):
                    ref_affected.add(item["id"])

    before_ids = removed_ids | modified_ids | ref_affected
    after_ids = added_ids | modified_ids | ref_affected

    if rasters is None:
        rasters = load_terrain_rasters()

    before_findings = run_audit(before, only_ids=before_ids, rasters=rasters) if before_ids else []
    after_findings = run_audit(after, only_ids=after_ids, rasters=rasters) if after_ids else []

    b_keys = {_finding_key(f) for f in before_findings}
    a_keys = {_finding_key(f) for f in after_findings}

    introduced = [f for f in after_findings if _finding_key(f) not in b_keys]
    resolved = [f for f in before_findings if _finding_key(f) not in a_keys]

    return {
        "mode": "proposal",
        "services": service_review.compare(before, after),
        "siteChanges": facility_fit.review_delta(before, after),
        "changedItemCount": len(added_ids | removed_ids | modified_ids),
        "introduced": introduced,
        "resolved": resolved,
        "counts": {
            "introduced": len(introduced),
            "resolved": len(resolved),
        },
    }


def audit_active(content, phases_spec="1-3"):
    phases = terrain.parse_phases(phases_spec)
    findings = run_audit(content, phases=phases)
    by_rule = {}
    for f in findings:
        by_rule[f["rule"]] = by_rule.get(f["rule"], 0) + 1
    return {
        "mode": "active",
        "phases": phases,
        "total": len(findings),
        "byRule": by_rule,
        "findings": findings,
    }


def format_audit_text(report):
    if report["mode"] == "proposal":
        lines = [
            "Soft audit (proposal diff) | changed items: %d | introduced: %d | resolved: %d" % (
                report["changedItemCount"], report["counts"]["introduced"], report["counts"]["resolved"])
        ]
        if report["introduced"]:
            lines.append("Introduced:")
            for f in report["introduced"]:
                lines.append("  [%-4s] %-18s %-22s %s" % (f["severity"], f["rule"], f["id"], f["message"]))
        if report["resolved"]:
            lines.append("Resolved:")
            for f in report["resolved"]:
                lines.append("  [%-4s] %-18s %-22s %s" % (f["severity"], f["rule"], f["id"], f["message"]))
        lines.extend(service_review.summary(report["services"]))
        lines.extend(facility_fit.summary(report["siteChanges"]))
        return "\n".join(lines)

    lines = [
        "Soft audit | phases P%s | total: %d | %s" % (
            ",P".join(str(p) for p in report["phases"]),
            report["total"],
            json.dumps(report["byRule"], ensure_ascii=False),
        )
    ]
    for f in report["findings"][:40]:
        lines.append("  [%-4s] %-18s %-22s P%-2s %s" % (
            f["severity"], f["rule"], f["id"], f.get("phase"), f["message"]))
    if len(report["findings"]) > 40:
        lines.append("  ... and %d more (use --json for full list)" % (len(report["findings"]) - 40))
    return "\n".join(lines)


def format_audit_markdown(report):
    lines = [
        "",
        "## Soft Audit",
        "",
        "Introduced: **%d** | Resolved: **%d**" % (
            report["counts"]["introduced"], report["counts"]["resolved"]),
    ]
    if report["introduced"]:
        lines.append("")
        lines.append("### Introduced")
        for f in report["introduced"][:20]:
            lines.append("- `[%s]` **%s** `%s`: %s" % (f["severity"], f["rule"], f["id"], f["message"]))
    if report["resolved"]:
        lines.append("")
        lines.append("### Resolved")
        for f in report["resolved"][:20]:
            lines.append("- `[%s]` **%s** `%s`: %s" % (f["severity"], f["rule"], f["id"], f["message"]))
    lines.append("")
    lines.extend(service_review.summary(report["services"]))
    lines.extend(facility_fit.summary(report["siteChanges"]))
    lines.append("")
    return "\n".join(lines)
