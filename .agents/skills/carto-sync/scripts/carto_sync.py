#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deterministic Carto export ingestion, normalization, registration, and candidate matching."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import sys
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFont
from shapely import STRtree
from shapely.geometry import LineString, MultiLineString, Point, Polygon
from shapely.ops import linemerge, nearest_points

EXIT_ERR = 2

DEFAULT_CARTO_REL = os.path.join(
    "AppData", "LocalLow", "Colossal Order", "Cities Skylines II", "ModsData", "Carto"
)

ROAD_LINE_WIDTHS = {
    "road_highway": 5,
    "road_express": 4,
    "road_arterial": 3,
    "road_collector": 2,
    "road_local": 1,
}

UTILITY_POI_CATEGORIES = {"TrafficLight", "PostBox", "UtilityPole"}


class CartoSyncError(Exception):
    """Boundary or input validation error."""


def default_carto_source() -> Path:
    profile = os.environ.get("USERPROFILE") or str(Path.home())
    return Path(profile) / DEFAULT_CARTO_REL


def find_repo_root(start: Optional[Path] = None) -> Path:
    cur = (start or Path(__file__)).resolve()
    if cur.is_file():
        cur = cur.parent
    for parent in [cur, *cur.parents]:
        if (parent / "content" / "strategy.json").is_file() and (parent / "tools" / "content_store.py").is_file():
            return parent
    raise CartoSyncError("Cannot locate repository root containing content/strategy.json and tools/content_store.py")


def _import_repo_tools(repo_root: Path):
    tools_dir = str(repo_root / "tools")
    if tools_dir not in sys.path:
        sys.path.insert(0, tools_dir)
    import content_store  # type: ignore
    import district_geometry  # type: ignore
    import transit_geometry  # type: ignore

    return content_store, transit_geometry, district_geometry


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def read_geojson_bom(path: Path) -> Dict[str, Any]:
    try:
        raw = path.read_text(encoding="utf-8-sig")
    except UnicodeDecodeError as exc:
        raise CartoSyncError(f"Encoding error reading GeoJSON {path}: {exc}") from exc
    except OSError as exc:
        raise CartoSyncError(f"Failed to read GeoJSON {path}: {exc}") from exc

    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise CartoSyncError(f"Invalid JSON in {path}: {exc}") from exc

    if not isinstance(data, dict) or data.get("type") != "FeatureCollection":
        raise CartoSyncError(f"{path} is not a GeoJSON FeatureCollection")
    features = data.get("features")
    if not isinstance(features, list):
        raise CartoSyncError(f"{path} missing list 'features'")
    return data


def _layer_name_from_filename(filename: str) -> str:
    stem = Path(filename).stem
    for suffix in (
        "Network_Centerline",
        "Network_Boundary",
        "Zoning_Boundary",
        "Building_Boundary",
        "Area_Boundary",
        "POI_Location",
        "Route_Centerline",
        "Elevation",
        "Depth",
        "WorldElevation",
        "WorldDepth",
    ):
        if stem == suffix or stem.endswith("_" + suffix):
            return suffix
    return stem


def discover_source_files(source_dir: Path) -> Tuple[List[Dict[str, Any]], Dict[str, Path]]:
    if not source_dir.exists() or not source_dir.is_dir():
        raise CartoSyncError(f"Source directory does not exist: {source_dir}")

    geojson_dir = source_dir / "GeoJSON"
    geotiff_dir = source_dir / "GeoTIFF"

    candidates: List[Path] = []
    if geojson_dir.is_dir():
        candidates.extend(sorted(geojson_dir.glob("*.json")))
        if geotiff_dir.is_dir():
            candidates.extend(sorted(geotiff_dir.glob("*.tif")))
            candidates.extend(sorted(geotiff_dir.glob("*.tiff")))
    else:
        candidates.extend(sorted(source_dir.glob("*.json")))
        candidates.extend(sorted(source_dir.glob("*.tif")))
        candidates.extend(sorted(source_dir.glob("*.tiff")))

    if not candidates:
        raise CartoSyncError(f"No Carto GeoJSON or GeoTIFF files found in {source_dir}")

    inventory: List[Dict[str, Any]] = []
    layer_paths: Dict[str, Path] = {}
    for path in sorted(candidates, key=lambda p: p.relative_to(source_dir).as_posix()):
        rel = path.relative_to(source_dir).as_posix()
        st = path.stat()
        ext = path.suffix.lower()
        kind = "geojson" if ext == ".json" else "geotiff"
        layer = _layer_name_from_filename(path.name)
        item: Dict[str, Any] = {
            "name": path.name,
            "relativePath": rel,
            "layer": layer,
            "kind": kind,
            "sizeBytes": int(st.st_size),
            "mtime": round(st.st_mtime, 3),
            "mtimeIso": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(),
            "sha256": sha256_file(path),
        }
        if kind == "geojson":
            data = read_geojson_bom(path)
            feats = data["features"]
            item["featureCount"] = len(feats)
            item["empty"] = len(feats) == 0
            layer_paths[layer] = path
        inventory.append(item)

    if "Network_Centerline" not in layer_paths:
        raise CartoSyncError(f"Required layer Network_Centerline GeoJSON not found in {source_dir}")

    return inventory, layer_paths


def _iter_coords(geom: Optional[Dict[str, Any]]) -> Iterable[Tuple[float, float]]:
    if not geom or not isinstance(geom, dict):
        return
    coords = geom.get("coordinates")
    gtype = geom.get("type")
    if gtype == "Point" and isinstance(coords, (list, tuple)) and len(coords) >= 2:
        yield float(coords[0]), float(coords[1])
    elif gtype in ("LineString", "MultiPoint") and isinstance(coords, list):
        for pt in coords:
            if len(pt) >= 2:
                yield float(pt[0]), float(pt[1])
    elif gtype in ("Polygon", "MultiLineString") and isinstance(coords, list):
        for part in coords:
            for pt in part:
                if len(pt) >= 2:
                    yield float(pt[0]), float(pt[1])
    elif gtype == "MultiPolygon" and isinstance(coords, list):
        for poly in coords:
            for ring in poly:
                for pt in ring:
                    if len(pt) >= 2:
                        yield float(pt[0]), float(pt[1])


def _clean_line_coords(pts: Sequence[Sequence[float]]) -> List[Tuple[float, float]]:
    cleaned: List[Tuple[float, float]] = []
    for p in pts:
        if len(p) < 2:
            continue
        x, y = float(p[0]), float(p[1])
        if not (math.isfinite(x) and math.isfinite(y)):
            continue
        if cleaned and abs(x - cleaned[-1][0]) <= 1e-9 and abs(y - cleaned[-1][1]) <= 1e-9:
            continue
        cleaned.append((x, y))
    return cleaned


def _safe_linestring(pts: Sequence[Sequence[float]]) -> Optional[LineString]:
    cleaned = _clean_line_coords(pts)
    if len(cleaned) < 2:
        return None
    ls = LineString(cleaned)
    if not ls.is_valid or ls.is_empty or ls.length <= 1e-6:
        return None
    return ls


def compute_source_bbox(layers: Dict[str, Dict[str, Any]]) -> List[float]:
    target = layers.get("Area_Boundary")
    xs: List[float] = []
    ys: List[float] = []
    if target and target["features"]:
        for ft in target["features"]:
            for x, y in _iter_coords(ft.get("geometry")):
                xs.append(x)
                ys.append(y)
    if not xs:
        for data in layers.values():
            for ft in data["features"]:
                for x, y in _iter_coords(ft.get("geometry")):
                    xs.append(x)
                    ys.append(y)
    if not xs:
        raise CartoSyncError("Cannot determine source bounding box: all GeoJSON layers are empty")
    return [min(xs), min(ys), max(xs), max(ys)]


@dataclass(frozen=True)
class CoordTransform:
    a: float
    b: float
    tx: float
    c: float
    d: float
    ty: float
    mode: str
    source_bbox: Tuple[float, float, float, float]
    playable_rect: Tuple[float, float, float, float]
    canvas_size: Tuple[int, int]
    meters_per_px: float
    calibration_verified_flag: bool = False
    calibration_note: str = ""

    def apply_point(self, lon: float, lat: float) -> Tuple[float, float]:
        x = self.a * lon + self.b * lat + self.tx
        y = self.c * lon + self.d * lat + self.ty
        return x, y

    def apply_coords(self, coords: Sequence[Sequence[float]]) -> List[Tuple[float, float]]:
        return [self.apply_point(float(p[0]), float(p[1])) for p in coords if len(p) >= 2]

    def to_dict(self) -> Dict[str, Any]:
        return {
            "mode": self.mode,
            "affine": {
                "a": self.a,
                "b": self.b,
                "tx": self.tx,
                "c": self.c,
                "d": self.d,
                "ty": self.ty,
            },
            "sourceBbox": list(self.source_bbox),
            "playableRect": list(self.playable_rect),
            "canvasSize": list(self.canvas_size),
            "metersPerPixel": round(self.meters_per_px, 4),
            "calibrationFlag": self.calibration_verified_flag,
            "note": self.calibration_note,
        }


def build_transform(
    source_bbox: Sequence[float],
    canvas_meta: Dict[str, Any],
    shift: Optional[Tuple[float, float]] = None,
    scale: Optional[Tuple[float, float]] = None,
    calibration_path: Optional[Path] = None,
) -> CoordTransform:
    prect = canvas_meta.get("playableRect")
    if not isinstance(prect, list) or len(prect) != 4:
        raise CartoSyncError("strategy.meta.canvas.playableRect is missing or invalid")
    rx0, ry0, rx1, ry1 = (float(v) for v in prect)
    cw = int(canvas_meta.get("width", 1600))
    ch = int(canvas_meta.get("height", 1600))

    lon0, lat0, lon1, lat1 = (float(v) for v in source_bbox)
    dlon = lon1 - lon0
    dlat = lat1 - lat0
    if dlon <= 0 or dlat <= 0:
        raise CartoSyncError(f"Degenerate source bbox: {source_bbox}")

    a = (rx1 - rx0) / dlon
    b = 0.0
    tx = rx0 - a * lon0
    c = 0.0
    d = -(ry1 - ry0) / dlat
    ty = ry1 - d * lat0
    mode = "playableRect_linear"
    verified_flag = False
    note = "Initial linear mapping from Area_Boundary bbox to playableRect (y-flipped)"

    if scale is not None:
        sx, sy = scale
        cx = 0.5 * (rx0 + rx1)
        cy = 0.5 * (ry0 + ry1)
        a *= sx
        b *= sx
        tx = cx + sx * (tx - cx)
        c *= sy
        d *= sy
        ty = cy + sy * (ty - cy)
        mode = "playableRect_scaled"

    if shift is not None:
        dx, dy = shift
        tx += dx
        ty += dy
        mode = f"{mode}+shift"

    if calibration_path is not None:
        try:
            cal = json.loads(calibration_path.read_text(encoding="utf-8-sig"))
        except Exception as exc:
            raise CartoSyncError(f"Failed to load calibration file {calibration_path}: {exc}") from exc
        if not isinstance(cal, dict):
            raise CartoSyncError("Calibration JSON must be an object")
        verified_flag = bool(cal.get("verified", False))
        note = str(cal.get("note", "User calibration override"))
        if all(k in cal for k in ("a", "b", "tx", "c", "d", "ty")):
            a = float(cal["a"])
            b = float(cal["b"])
            tx = float(cal["tx"])
            c = float(cal["c"])
            d = float(cal["d"])
            ty = float(cal["ty"])
            mode = "calibration_affine"
        else:
            sx = float(cal.get("sx", 1.0))
            sy = float(cal.get("sy", 1.0))
            dx = float(cal.get("dx", 0.0))
            dy = float(cal.get("dy", 0.0))
            cx = 0.5 * (rx0 + rx1)
            cy = 0.5 * (ry0 + ry1)
            a *= sx
            b *= sx
            tx = cx + sx * (tx - cx) + dx
            c *= sy
            d *= sy
            ty = cy + sy * (ty - cy) + dy
            mode = "calibration_offset_scale"

    mpp = 14340.0 / (rx1 - rx0)
    return CoordTransform(
        a=a,
        b=b,
        tx=tx,
        c=c,
        d=d,
        ty=ty,
        mode=mode,
        source_bbox=(lon0, lat0, lon1, lat1),
        playable_rect=(rx0, ry0, rx1, ry1),
        canvas_size=(cw, ch),
        meters_per_px=mpp,
        calibration_verified_flag=verified_flag,
        calibration_note=note,
    )


def _sorted_counter_dict(counter: Counter) -> Dict[str, int]:
    return {str(k): int(v) for k, v in sorted(counter.items(), key=lambda kv: (-kv[1], str(kv[0])))}


def _simplify_merged_line(lines: List[LineString]) -> List[List[List[float]]]:
    merged = lines[0] if len(lines) == 1 else linemerge(lines)
    if isinstance(merged, LineString):
        parts = [merged]
    elif isinstance(merged, MultiLineString):
        parts = list(merged.geoms)
    else:
        parts = lines

    out: List[List[List[float]]] = []
    for part in parts:
        simp = part.simplify(1.5, preserve_topology=True)
        coords = [[round(float(x), 1), round(float(y), 1)] for x, y in _clean_line_coords(list(simp.coords))]
        if len(coords) >= 2:
            out.append(coords)
    out.sort(key=lambda c: (-len(c), c[0][0], c[0][1]))
    return out


def _classify_road_kind(name: str, assets: Dict[str, int]) -> str:
    joined = f"{name} {' '.join(assets.keys())}"
    if "环岛" in joined:
        return "roundabout"
    if "街尾小巷" in joined:
        return "cul_de_sac"
    return "street"


def _load_district_shapes(strategy: Dict[str, Any], district_geometry: Any) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for ft in strategy.get("features") or []:
        if ft.get("layer") != "circles":
            continue
        did = str(ft.get("id") or "")
        if not did:
            continue
        shp = district_geometry.district_shape(ft)
        if not shp.is_valid:
            shp = shp.buffer(0)
        out[did] = shp
    return out


def _intersecting_districts(geom: Any, district_shapes: Dict[str, Any]) -> List[str]:
    hits: List[Tuple[float, str]] = []
    for did, shp in district_shapes.items():
        if not geom.intersects(shp):
            continue
        inter = geom.intersection(shp)
        score = float(getattr(inter, "length", 0.0) or getattr(inter, "area", 0.0) or 0.0)
        if score > 0.0:
            hits.append((score, did))
    hits.sort(key=lambda item: (-item[0], item[1]))
    return [did for _, did in hits]


def aggregate_roads(
    nc_features: List[Dict[str, Any]],
    transform: CoordTransform,
    district_shapes: Dict[str, Any],
    connect_tol_px: float = 8.0,
    include_segments: bool = False,
) -> Tuple[Dict[str, int], List[Dict[str, Any]]]:
    obj_counts: Counter = Counter()
    by_name: Dict[str, List[Tuple[Dict[str, Any], LineString]]] = {}

    for ft in nc_features:
        props = ft.get("properties") or {}
        obj = str(props.get("Object") or "")
        obj_counts[obj] += 1
        if obj != "Road":
            continue
        geom = ft.get("geometry") or {}
        if geom.get("type") != "LineString":
            continue
        pts = transform.apply_coords(geom.get("coordinates") or [])
        ls = _safe_linestring(pts)
        if ls is None:
            continue
        name = str(props.get("Name") or "").strip()
        by_name.setdefault(name, []).append((props, ls))

    raw_groups: List[Dict[str, Any]] = []
    for name in sorted(by_name.keys()):
        items = by_name[name]
        n = len(items)
        parent = list(range(n))

        def find(i: int) -> int:
            while parent[i] != i:
                parent[i] = parent[parent[i]]
                i = parent[i]
            return i

        def union(i: int, j: int) -> None:
            ri, rj = find(i), find(j)
            if ri != rj:
                parent[rj] = ri

        bounds = [ls.bounds for _, ls in items]
        for i in range(n):
            ax0, ay0, ax1, ay1 = bounds[i]
            ls_i = items[i][1]
            for j in range(i + 1, n):
                bx0, by0, bx1, by1 = bounds[j]
                if (
                    ax1 + connect_tol_px < bx0
                    or bx1 + connect_tol_px < ax0
                    or ay1 + connect_tol_px < by0
                    or by1 + connect_tol_px < ay0
                ):
                    continue
                if ls_i.distance(items[j][1]) <= connect_tol_px:
                    union(i, j)

        comps: Dict[int, List[Tuple[Dict[str, Any], LineString]]] = {}
        for i in range(n):
            comps.setdefault(find(i), []).append(items[i])

        comp_records: List[Dict[str, Any]] = []
        for comp_items in comps.values():
            lines = [ls for _, ls in comp_items]
            total_len_px = sum(ls.length for ls in lines)
            minx = min(ls.bounds[0] for ls in lines)
            miny = min(ls.bounds[1] for ls in lines)
            maxx = max(ls.bounds[2] for ls in lines)
            maxy = max(ls.bounds[3] for ls in lines)
            cx = sum(ls.centroid.x * ls.length for ls in lines) / total_len_px
            cy = sum(ls.centroid.y * ls.length for ls in lines) / total_len_px

            assets = _sorted_counter_dict(Counter(str(p.get("Asset") or "") for p, _ in comp_items))
            cats = _sorted_counter_dict(Counter(str(p.get("Category") or "") for p, _ in comp_items))
            lanes = _sorted_counter_dict(
                Counter(str(p.get("Lane") if p.get("Lane") is not None else "") for p, _ in comp_items)
            )
            forms = _sorted_counter_dict(Counter(str(p.get("Form") or "") for p, _ in comp_items))
            dirs = _sorted_counter_dict(Counter(str(p.get("Direction") or "") for p, _ in comp_items))
            limits = _sorted_counter_dict(
                Counter(str(p.get("Limit") if p.get("Limit") is not None else "") for p, _ in comp_items)
            )
            elevs = [float(p["Elevation"]) for p, _ in comp_items if isinstance(p.get("Elevation"), (int, float))]

            multi = MultiLineString(lines)
            districts = _intersecting_districts(multi, district_shapes)

            comp_records.append(
                {
                    "name": name,
                    "roadKind": _classify_road_kind(name, assets),
                    "districts": districts,
                    "segmentCount": len(comp_items),
                    "lengthPx": round(total_len_px, 2),
                    "lengthM": round(total_len_px * transform.meters_per_px, 1),
                    "bbox": [round(minx, 1), round(miny, 1), round(maxx, 1), round(maxy, 1)],
                    "centroid": [round(cx, 1), round(cy, 1)],
                    "assets": assets,
                    "categories": cats,
                    "lanes": lanes,
                    "forms": forms,
                    "directions": dirs,
                    "limits": limits,
                    "elevationRange": [round(min(elevs), 2), round(max(elevs), 2)] if elevs else None,
                    **({"segments": [
                        {"asset": props.get("Asset") or "", "category": str(props.get("Category") or ""), "coords": list(line.coords)}
                        for props, line in comp_items
                    ]} if include_segments else {}),
                    "simplifiedCoords": _simplify_merged_line(lines),
                }
            )

        comp_records.sort(key=lambda r: (-r["lengthPx"], r["centroid"][0], r["centroid"][1]))
        comp_count = len(comp_records)
        for idx, rec in enumerate(comp_records, start=1):
            rec["componentIndex"] = idx
            rec["componentCount"] = comp_count
            raw_groups.append(rec)

    raw_groups.sort(key=lambda r: (r["name"] == "", r["name"], -r["lengthPx"], r["centroid"][0], r["centroid"][1]))
    for idx, rec in enumerate(raw_groups, start=1):
        rec["groupId"] = f"CR{idx:03d}"

    return _sorted_counter_dict(obj_counts), raw_groups


def _feature_centroid_px(geom: Optional[Dict[str, Any]], transform: CoordTransform) -> Optional[Tuple[float, float]]:
    pts = [transform.apply_point(x, y) for x, y in _iter_coords(geom)]
    if not pts:
        return None
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return round(sum(xs) / len(xs), 1), round(sum(ys) / len(ys), 1)


def summarize_other_layers(
    layers: Dict[str, Dict[str, Any]], transform: CoordTransform
) -> Dict[str, Any]:
    out: Dict[str, Any] = {}

    if "Network_Boundary" in layers:
        feats = layers["Network_Boundary"]["features"]
        objs = Counter(str((ft.get("properties") or {}).get("Object") or "") for ft in feats)
        out["Network_Boundary"] = {
            "count": len(feats),
            "objects": _sorted_counter_dict(objs),
        }

    if "Zoning_Boundary" in layers:
        feats = layers["Zoning_Boundary"]["features"]
        zoning_counts = Counter(str((ft.get("properties") or {}).get("Zoning") or "") for ft in feats)
        xs: List[float] = []
        ys: List[float] = []
        cell_centroids: List[List[Any]] = []
        for ft in feats:
            zcls = str((ft.get("properties") or {}).get("Zoning") or "")
            cpt = _feature_centroid_px(ft.get("geometry"), transform)
            if cpt is not None:
                xs.append(cpt[0])
                ys.append(cpt[1])
                cell_centroids.append([cpt[0], cpt[1], zcls])
        out["Zoning_Boundary"] = {
            "count": len(feats),
            "zoning": _sorted_counter_dict(zoning_counts),
            "bboxPx": [round(min(xs), 1), round(min(ys), 1), round(max(xs), 1), round(max(ys), 1)] if xs else None,
            "cellCentroids": cell_centroids,
        }

    if "Building_Boundary" in layers:
        feats = layers["Building_Boundary"]["features"]
        zoning_counts = Counter(str((ft.get("properties") or {}).get("Zoning") or "") for ft in feats)
        street_counts = Counter(
            str((ft.get("properties") or {}).get("Address_Street") or "").strip()
            for ft in feats
            if str((ft.get("properties") or {}).get("Address_Street") or "").strip()
        )
        res_sum = 0
        emp_sum = 0
        xs = []
        ys = []
        building_centroids: List[List[Any]] = []
        for ft in feats:
            props = ft.get("properties") or {}
            res = int(props["Resident"]) if isinstance(props.get("Resident"), (int, float)) else 0
            emp = int(props["Employee"]) if isinstance(props.get("Employee"), (int, float)) else 0
            res_sum += res
            emp_sum += emp
            zcls = str(props.get("Zoning") or "")
            cpt = _feature_centroid_px(ft.get("geometry"), transform)
            if cpt is not None:
                xs.append(cpt[0])
                ys.append(cpt[1])
                building_centroids.append([cpt[0], cpt[1], zcls, res, emp])
        out["Building_Boundary"] = {
            "count": len(feats),
            "zoning": _sorted_counter_dict(zoning_counts),
            "residentSum": res_sum,
            "employeeSum": emp_sum,
            "topAddressStreets": dict(street_counts.most_common(15)),
            "bboxPx": [round(min(xs), 1), round(min(ys), 1), round(max(xs), 1), round(max(ys), 1)] if xs else None,
            "buildingCentroids": building_centroids,
        }

    if "Area_Boundary" in layers:
        feats = layers["Area_Boundary"]["features"]
        unlocked = Counter(str((ft.get("properties") or {}).get("Unlocked")) for ft in feats)
        objs = Counter(str((ft.get("properties") or {}).get("Object") or "") for ft in feats)
        out["Area_Boundary"] = {
            "count": len(feats),
            "objects": _sorted_counter_dict(objs),
            "unlocked": _sorted_counter_dict(unlocked),
            "note": "MapTiles (not S1-S9 administrative districts)",
        }

    if "POI_Location" in layers:
        feats = layers["POI_Location"]["features"]
        cats = Counter(str((ft.get("properties") or {}).get("Category") or "") for ft in feats)
        pois: List[Dict[str, Any]] = []
        for ft in feats:
            props = ft.get("properties") or {}
            geom = ft.get("geometry") or {}
            coords = geom.get("coordinates") or []
            pt_px = None
            if len(coords) >= 2:
                px, py = transform.apply_point(float(coords[0]), float(coords[1]))
                pt_px = [round(px, 1), round(py, 1)]
            pois.append(
                {
                    "name": str(props.get("Name") or ""),
                    "category": str(props.get("Category") or ""),
                    "object": str(props.get("Object") or ""),
                    "addressStreet": str(props.get("Address_Street") or ""),
                    "addressDistrict": str(props.get("Address_District") or ""),
                    "coordsPx": pt_px,
                }
            )
        pois.sort(key=lambda p: (p["category"], p["name"], (p["coordsPx"] or [0, 0])[0]))
        out["POI_Location"] = {
            "count": len(feats),
            "categories": _sorted_counter_dict(cats),
            "items": pois,
        }

    if "Route_Centerline" in layers:
        feats = layers["Route_Centerline"]["features"]
        out["Route_Centerline"] = {
            "count": len(feats),
            "empty": len(feats) == 0,
        }

    return out


def build_snapshot(
    source_dir: Path,
    repo_root: Path,
    shift: Optional[Tuple[float, float]] = None,
    scale: Optional[Tuple[float, float]] = None,
    calibration_path: Optional[Path] = None,
    include_segments: bool = False,
    study_inputs=None,
) -> Dict[str, Any]:
    content_store, _, district_geometry = _import_repo_tools(repo_root)
    strategy = content_store.load_dataset(str(repo_root / "content"), "strategy")
    canvas_meta = (strategy.get("meta") or {}).get("canvas") or {}
    district_shapes = _load_district_shapes(strategy, district_geometry)

    inventory, layer_paths = discover_source_files(source_dir)
    layers: Dict[str, Dict[str, Any]] = {}
    for layer, path in layer_paths.items():
        layers[layer] = read_geojson_bom(path)

    source_bbox = compute_source_bbox(layers)
    transform = build_transform(
        source_bbox=source_bbox,
        canvas_meta=canvas_meta,
        shift=shift,
        scale=scale,
        calibration_path=calibration_path,
    )

    if study_inputs is not None:
        study_inputs.update(layers=layers, transform=transform, district=district_shapes["S1"])
    nc_objects, road_groups = aggregate_roads(
        layers["Network_Centerline"]["features"], transform, district_shapes, include_segments=include_segments
    )
    other_layers = summarize_other_layers(layers, transform)

    return {
        "schemaVersion": 2,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "sourceDir": str(source_dir),
        "inventory": inventory,
        "transform": transform.to_dict(),
        "networkCenterline": {
            "totalFeatures": len(layers["Network_Centerline"]["features"]),
            "objects": nc_objects,
            "roadGroupCount": len(road_groups),
            "roadSegmentCount": sum(g["segmentCount"] for g in road_groups),
            "roadGroups": road_groups,
        },
        "layers": other_layers,
    }


def plan_road_base_name(name: str) -> str:
    return re.split(r"[（(]", name or "", maxsplit=1)[0].strip()


def _sample_points(lines: Sequence[LineString], step_px: float = 5.0) -> List[Tuple[float, float]]:
    pts: List[Tuple[float, float]] = []
    for ls in lines:
        length = ls.length
        if length <= 1e-6:
            continue
        n_steps = max(2, int(math.ceil(length / step_px)) + 1)
        for i in range(n_steps):
            pt = ls.interpolate(i / (n_steps - 1), normalized=True)
            if math.isfinite(pt.x) and math.isfinite(pt.y):
                pts.append((float(pt.x), float(pt.y)))
    return pts


def _dominant_angle_deg(lines: Sequence[LineString]) -> Optional[float]:
    sx = 0.0
    sy = 0.0
    for ls in lines:
        coords = list(ls.coords)
        for i in range(len(coords) - 1):
            dx = coords[i + 1][0] - coords[i][0]
            dy = coords[i + 1][1] - coords[i][1]
            seg_len = math.hypot(dx, dy)
            if seg_len < 1e-3:
                continue
            ang2 = 2.0 * math.atan2(dy, dx)
            sx += seg_len * math.cos(ang2)
            sy += seg_len * math.sin(ang2)
    if math.hypot(sx, sy) < 1e-6:
        return None
    ang = 0.5 * math.atan2(sy, sx)
    return math.degrees(ang) % 180.0


def _angle_diff_deg(a: Optional[float], b: Optional[float]) -> Optional[float]:
    if a is None or b is None:
        return None
    d = abs(a - b) % 180.0
    return round(min(d, 180.0 - d), 1)


def _line_metrics(carto_lines: Sequence[LineString], plan_line: LineString) -> Dict[str, Any]:
    carto_pts = _sample_points(carto_lines, step_px=5.0)
    plan_pts = _sample_points([plan_line], step_px=5.0)
    if not carto_pts or not plan_pts:
        return {
            "medianDistPx": 9999.0,
            "p90DistPx": 9999.0,
            "maxDistPx": 9999.0,
            "minDistPx": 9999.0,
            "meanDxPx": 0.0,
            "meanDyPx": 0.0,
            "overlapRatio25px": 0.0,
            "planCoverage25px": 0.0,
            "angleDiffDeg": None,
        }

    dists: List[float] = []
    dxs: List[float] = []
    dys: List[float] = []
    for cx, cy in carto_pts:
        pt = Point(cx, cy)
        _, p_near = nearest_points(pt, plan_line)
        dx = float(p_near.x) - cx
        dy = float(p_near.y) - cy
        dists.append(math.hypot(dx, dy))
        dxs.append(dx)
        dys.append(dy)

    carto_geom = MultiLineString(list(carto_lines)) if len(carto_lines) > 1 else carto_lines[0]
    plan_hits = sum(1 for px, py in plan_pts if carto_geom.distance(Point(px, py)) <= 25.0)

    arr = np.array(dists, dtype=float)
    ang_c = _dominant_angle_deg(carto_lines)
    ang_p = _dominant_angle_deg([plan_line])
    return {
        "medianDistPx": round(float(np.median(arr)), 2),
        "p90DistPx": round(float(np.percentile(arr, 90)), 2),
        "maxDistPx": round(float(np.max(arr)), 2),
        "minDistPx": round(float(np.min(arr)), 2),
        "meanDxPx": round(float(np.mean(dxs)), 2),
        "meanDyPx": round(float(np.mean(dys)), 2),
        "overlapRatio25px": round(float(np.mean(arr <= 25.0)), 3),
        "planCoverage25px": round(plan_hits / len(plan_pts), 3),
        "angleDiffDeg": _angle_diff_deg(ang_c, ang_p),
    }


def _compute_lstsq_offset_scale(
    anchor_pairs: List[Tuple[List[LineString], LineString]],
    playable_rect: Sequence[float],
) -> Optional[Dict[str, Any]]:
    src_pts: List[Tuple[float, float]] = []
    dst_pts: List[Tuple[float, float]] = []
    for c_lines, p_line in anchor_pairs:
        for cx, cy in _sample_points(c_lines, step_px=10.0):
            _, p_near = nearest_points(Point(cx, cy), p_line)
            src_pts.append((cx, cy))
            dst_pts.append((float(p_near.x), float(p_near.y)))
    if len(src_pts) < 4:
        return None

    rx0, ry0, rx1, ry1 = (float(v) for v in playable_rect)
    cx0 = 0.5 * (rx0 + rx1)
    cy0 = 0.5 * (ry0 + ry1)

    src = np.array(src_pts, dtype=float)
    dst = np.array(dst_pts, dtype=float)

    ax_mat = np.column_stack([src[:, 0] - cx0, np.ones(len(src))])
    sx, dx = np.linalg.lstsq(ax_mat, dst[:, 0] - cx0, rcond=None)[0]
    ay_mat = np.column_stack([src[:, 1] - cy0, np.ones(len(src))])
    sy, dy = np.linalg.lstsq(ay_mat, dst[:, 1] - cy0, rcond=None)[0]

    before_d = np.hypot(dst[:, 0] - src[:, 0], dst[:, 1] - src[:, 1])
    pred_x = cx0 + sx * (src[:, 0] - cx0) + dx
    pred_y = cy0 + sy * (src[:, 1] - cy0) + dy
    after_d = np.hypot(dst[:, 0] - pred_x, dst[:, 1] - pred_y)

    return {
        "samplePointCount": len(src_pts),
        "beforeMedianPx": round(float(np.median(before_d)), 2),
        "afterMedianPx": round(float(np.median(after_d)), 2),
        "suggestedOffsetScale": {
            "dx": round(float(dx), 2),
            "dy": round(float(dy), 2),
            "sx": round(float(sx), 5),
            "sy": round(float(sy), 5),
        },
    }


def _compute_block_evidence(
    snapshot: Dict[str, Any],
    zoning: Dict[str, Any],
    district_shapes: Dict[str, Any],
    district_filter: Optional[Set[str]],
) -> List[Dict[str, Any]]:
    blocks = zoning.get("blocks") or []
    if not blocks:
        return []

    block_polys: List[Polygon] = []
    block_meta: List[Dict[str, Any]] = []
    for blk in blocks:
        coords = blk.get("coords") or []
        if len(coords) < 3:
            continue
        poly = Polygon(coords)
        if not poly.is_valid:
            poly = poly.buffer(0)
        if poly.is_empty or poly.area <= 0:
            continue
        rp = poly.representative_point()
        primary_dist = ""
        for did, dshp in district_shapes.items():
            if dshp.contains(rp):
                primary_dist = did
                break
        if district_filter and primary_dist not in district_filter:
            continue
        block_polys.append(poly)
        block_meta.append(
            {
                "blockId": blk["id"],
                "name": blk.get("name", ""),
                "zoneType": blk.get("zoneType", ""),
                "phase": blk.get("phase"),
                "district": primary_dist,
            }
        )

    if not block_polys:
        return []

    tree = STRtree(block_polys)
    z_counts: List[Counter] = [Counter() for _ in block_polys]
    b_counts: List[int] = [0] * len(block_polys)
    b_res: List[int] = [0] * len(block_polys)
    b_emp: List[int] = [0] * len(block_polys)

    zb = (snapshot.get("layers") or {}).get("Zoning_Boundary") or {}
    z_cells = zb.get("cellCentroids") or []
    if z_cells:
        z_pts = [Point(float(c[0]), float(c[1])) for c in z_cells]
        q_idx, t_idx = tree.query(z_pts, predicate="intersects")
        for qi, ti in zip(q_idx.tolist(), t_idx.tolist()):
            z_counts[ti][str(z_cells[qi][2])] += 1

    bb = (snapshot.get("layers") or {}).get("Building_Boundary") or {}
    b_cells = bb.get("buildingCentroids") or []
    if b_cells:
        b_pts = [Point(float(c[0]), float(c[1])) for c in b_cells]
        q_idx, t_idx = tree.query(b_pts, predicate="intersects")
        for qi, ti in zip(q_idx.tolist(), t_idx.tolist()):
            b_counts[ti] += 1
            b_res[ti] += int(b_cells[qi][3])
            b_emp[ti] += int(b_cells[qi][4])

    evidence: List[Dict[str, Any]] = []
    for idx, meta in enumerate(block_meta):
        zc_total = sum(z_counts[idx].values())
        bc_total = b_counts[idx]
        if zc_total == 0 and bc_total == 0:
            continue
        evidence.append(
            {
                **meta,
                "zoningCellCount": zc_total,
                "zoningClasses": _sorted_counter_dict(z_counts[idx]),
                "buildingCount": bc_total,
                "residentSum": b_res[idx],
                "employeeSum": b_emp[idx],
            }
        )

    evidence.sort(key=lambda e: (-e["buildingCount"], -e["zoningCellCount"], e["blockId"]))
    return evidence


def _compute_prev_diff(snapshot: Dict[str, Any], prev_path: Path) -> Dict[str, Any]:
    target = prev_path / "snapshot.json" if prev_path.is_dir() else prev_path
    if not target.is_file():
        raise CartoSyncError(f"Previous snapshot file not found: {target}")
    try:
        prev = json.loads(target.read_text(encoding="utf-8"))
    except Exception as exc:
        raise CartoSyncError(f"Failed to read previous snapshot {target}: {exc}") from exc

    cur_inv = {item["relativePath"]: item for item in snapshot.get("inventory") or []}
    prev_inv = {item["relativePath"]: item for item in prev.get("inventory") or []}
    changed_files: List[Dict[str, Any]] = []
    for rel in sorted(set(cur_inv.keys()) | set(prev_inv.keys())):
        c = cur_inv.get(rel)
        p = prev_inv.get(rel)
        if c is None:
            changed_files.append({"relativePath": rel, "status": "removed"})
        elif p is None:
            changed_files.append({"relativePath": rel, "status": "added"})
        elif c.get("sha256") != p.get("sha256"):
            changed_files.append(
                {
                    "relativePath": rel,
                    "status": "modified",
                    "prevSha256": p.get("sha256", "")[:12],
                    "curSha256": c.get("sha256", "")[:12],
                }
            )

    geojson_changed = any(
        (cur_inv.get(cf["relativePath"]) or prev_inv.get(cf["relativePath"]) or {}).get("kind") == "geojson"
        for cf in changed_files
    )

    def _road_by_name(snap_obj: Dict[str, Any]) -> Dict[str, Dict[str, float]]:
        agg: Dict[str, Dict[str, float]] = {}
        for g in (snap_obj.get("networkCenterline") or {}).get("roadGroups") or []:
            nm = g.get("name") or "(unnamed)"
            rec = agg.setdefault(nm, {"segments": 0.0, "lengthM": 0.0})
            rec["segments"] += float(g.get("segmentCount", 0))
            rec["lengthM"] += float(g.get("lengthM", 0.0))
        return agg

    cur_roads = _road_by_name(snapshot)
    prev_roads = _road_by_name(prev)
    added_roads = sorted(set(cur_roads.keys()) - set(prev_roads.keys()))
    removed_roads = sorted(set(prev_roads.keys()) - set(cur_roads.keys()))
    changed_roads: List[Dict[str, Any]] = []
    for nm in sorted(set(cur_roads.keys()) & set(prev_roads.keys())):
        dseg = int(cur_roads[nm]["segments"] - prev_roads[nm]["segments"])
        dlen = round(cur_roads[nm]["lengthM"] - prev_roads[nm]["lengthM"], 1)
        if dseg != 0 or abs(dlen) >= 20.0:
            changed_roads.append({"name": nm, "deltaSegments": dseg, "deltaLengthM": dlen})

    cur_layers = snapshot.get("layers") or {}
    prev_layers = prev.get("layers") or {}
    layer_deltas: Dict[str, int] = {}
    for lyr in ("Zoning_Boundary", "Building_Boundary", "POI_Location", "Area_Boundary", "Route_Centerline"):
        cc = int((cur_layers.get(lyr) or {}).get("count", 0))
        pc = int((prev_layers.get(lyr) or {}).get("count", 0))
        if cc != pc:
            layer_deltas[lyr] = cc - pc

    return {
        "prevSnapshot": str(target),
        "unchangedGeoJson": not geojson_changed,
        "changedFiles": changed_files,
        "layerCountDeltas": layer_deltas,
        "addedRoadNames": added_roads,
        "removedRoadNames": removed_roads,
        "changedRoadNames": changed_roads,
    }


def _bucket_candidate(
    best: Optional[Dict[str, Any]],
    road_kind: str,
    length_px: float,
) -> str:
    if best is None:
        return "unmatched"
    if best["nameMatch"] == "exact_base_name":
        if best["medianDistPx"] <= 30.0 or best["overlapRatio25px"] >= 0.35:
            return "high_candidate"
        return "low_candidate"

    # geometry_only
    if road_kind != "street":
        if best["medianDistPx"] <= 30.0 and best["overlapRatio25px"] >= 0.35:
            return "low_candidate"
        return "unmatched"

    ang = best.get("angleDiffDeg")
    if (
        best["medianDistPx"] <= 15.0
        and best["overlapRatio25px"] >= 0.65
        and best["planCoverage25px"] >= 0.30
        and length_px >= 15.0
        and (ang is None or ang <= 25.0)
    ):
        return "high_candidate"
    if best["medianDistPx"] <= 30.0 and best["overlapRatio25px"] >= 0.35:
        return "low_candidate"
    return "unmatched"


def compute_registration_and_matches(
    snapshot: Dict[str, Any],
    repo_root: Path,
    fit_named: bool = False,
    district_filter: Optional[Set[str]] = None,
    prev_path: Optional[Path] = None,
) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    content_store, transit_geometry, district_geometry = _import_repo_tools(repo_root)
    content = content_store.load_content(str(repo_root / "content"))
    strategy = content["strategy"]
    traffic = content["traffic"]
    zoning = content["zoning"]
    district_shapes = _load_district_shapes(strategy, district_geometry)

    plan_roads = transit_geometry.load_roads(traffic)
    plan_lines: Dict[str, LineString] = {}
    plan_by_base: Dict[str, List[Dict[str, Any]]] = {}
    plan_districts: Dict[str, List[str]] = {}
    for pr in plan_roads:
        pl = _safe_linestring(pr.get("coords") or [])
        if pl is None:
            continue
        pid = pr["id"]
        plan_lines[pid] = pl
        plan_districts[pid] = _intersecting_districts(pl, district_shapes)
        bname = plan_road_base_name(pr.get("name", ""))
        if bname:
            plan_by_base.setdefault(bname, []).append(pr)

    all_road_groups: List[Dict[str, Any]] = snapshot["networkCenterline"]["roadGroups"]
    transform_info = snapshot["transform"]
    meters_per_px = float(transform_info["metersPerPixel"])

    # 1. Registration evaluation using named anchors across full city
    named_anchors: List[Dict[str, Any]] = []
    anchor_pairs: List[Tuple[List[LineString], LineString]] = []
    for grp in all_road_groups:
        gname = grp["name"]
        if not gname or gname not in plan_by_base:
            continue
        c_lines = [ls for p in grp["simplifiedCoords"] if (ls := _safe_linestring(p)) is not None]
        if not c_lines:
            continue
        best_pr = None
        best_m = None
        best_pl = None
        for pr in plan_by_base[gname]:
            pl = plan_lines.get(pr["id"])
            if pl is None:
                continue
            m = _line_metrics(c_lines, pl)
            if best_m is None or m["medianDistPx"] < best_m["medianDistPx"]:
                best_m = m
                best_pr = pr
                best_pl = pl
        if best_pr is not None and best_m is not None and best_pl is not None:
            anchor_pairs.append((c_lines, best_pl))
            named_anchors.append(
                {
                    "groupId": grp["groupId"],
                    "name": gname,
                    "planId": best_pr["id"],
                    "planName": best_pr.get("name", ""),
                    "planSubType": best_pr.get("subType", ""),
                    "planSegmentCountWithSameBaseName": len(plan_by_base[gname]),
                    **best_m,
                }
            )

    named_anchors.sort(key=lambda a: (a["name"], a["groupId"]))
    unique_anchors = [a for a in named_anchors if a["planSegmentCountWithSameBaseName"] == 1]

    all_medians = [a["medianDistPx"] for a in named_anchors]
    uniq_medians = [a["medianDistPx"] for a in unique_anchors]
    overall_median = round(float(np.median(all_medians)), 2) if all_medians else None
    unique_median = round(float(np.median(uniq_medians)), 2) if uniq_medians else None

    map_meta_path = repo_root / "content" / "map.json"
    terrain_verified = False
    terrain_iou = None
    if map_meta_path.is_file() and transform_info.get("mode") == "playableRect_linear":
        try:
            map_meta = json.loads(map_meta_path.read_text(encoding="utf-8"))
            t_reg = (map_meta.get("terrain") or {}).get("registration") or {}
            t_rect = t_reg.get("playableRect") or []
            s_rect = transform_info.get("playableRect") or []
            t_rot = float(t_reg.get("rotationDeg", 0.0))
            terrain_iou = float(t_reg.get("waterMaskIoU", 0.0))
            if (
                len(t_rect) == 4
                and len(s_rect) == 4
                and abs(t_rot) <= 1e-6
                and terrain_iou >= 0.80
                and all(abs(float(a) - float(b)) <= 1.0 for a, b in zip(t_rect, s_rect))
            ):
                terrain_verified = True
        except Exception:
            terrain_verified = False

    cal_flag = bool(transform_info.get("calibrationFlag", False))
    verified = bool(cal_flag or terrain_verified)
    confidence = "high" if verified else "low"

    if cal_flag:
        warning = "Registration verified via explicit calibration override."
    elif terrain_verified:
        warning = (
            f"Registration verified via terrain playableRect (waterMaskIoU={terrain_iou:.4f}); "
            f"plan-vs-built road median deviation is {overall_median} px."
        )
    else:
        warning = (
            "LOW CONFIDENCE / UNVERIFIED REGISTRATION: initial or unverified transform has "
            f"median residual {overall_median} px ({round(overall_median * meters_per_px, 1) if overall_median is not None else 'n/a'} m). "
            "Use for candidate matching only; do NOT write coordinates into content/ without calibration."
        )

    diagnostic_fit = None
    if fit_named and named_anchors:
        dxs = [a["meanDxPx"] for a in (unique_anchors or named_anchors)]
        dys = [a["meanDyPx"] for a in (unique_anchors or named_anchors)]
        lstsq_fit = _compute_lstsq_offset_scale(anchor_pairs, transform_info["playableRect"])
        diagnostic_fit = {
            "anchorBasis": "unique_corridors" if unique_anchors else "all_named",
            "anchorCount": len(unique_anchors or named_anchors),
            "suggestedShiftPx": [round(float(np.median(dxs)), 2), round(float(np.median(dys)), 2)],
            "leastSquaresFit": lstsq_fit,
            "note": "Diagnostic estimate only; verify on overlay.png before applying.",
        }

    registration = {
        "schemaVersion": 2,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "transform": transform_info,
        "verified": verified,
        "confidence": confidence,
        "warning": warning,
        "summary": {
            "namedAnchorCount": len(named_anchors),
            "uniqueCorridorAnchorCount": len(unique_anchors),
            "medianResidualPx": overall_median,
            "medianResidualM": round(overall_median * meters_per_px, 1) if overall_median is not None else None,
            "uniqueCorridorMedianResidualPx": unique_median,
            "uniqueCorridorMedianResidualM": round(unique_median * meters_per_px, 1) if unique_median is not None else None,
        },
        "diagnosticFit": diagnostic_fit,
        "anchors": named_anchors,
    }

    # 2. Candidate matching (optionally scoped by --districts)
    scoped_groups = [
        g for g in all_road_groups
        if not district_filter or (set(g.get("districts") or []) & district_filter)
    ]

    plan_bounds = {pid: pl.bounds for pid, pl in plan_lines.items()}
    plan_meta = {pr["id"]: pr for pr in plan_roads if pr["id"] in plan_lines}

    carto_matches: List[Dict[str, Any]] = []
    matched_plan_ids: Dict[str, List[str]] = {}
    attr_conflicts: List[Dict[str, Any]] = []

    for grp in scoped_groups:
        c_lines = [ls for p in grp["simplifiedCoords"] if (ls := _safe_linestring(p)) is not None]
        if not c_lines:
            continue
        gx0, gy0, gx1, gy1 = grp["bbox"]
        gname = grp["name"]
        road_kind = grp.get("roadKind") or _classify_road_kind(gname, grp["assets"])
        cands: List[Dict[str, Any]] = []

        for pid, pl in plan_lines.items():
            pr = plan_meta[pid]
            bname = plan_road_base_name(pr.get("name", ""))
            exact_name = bool(gname and bname == gname)
            px0, py0, px1, py1 = plan_bounds[pid]
            if not exact_name:
                if gx1 + 35.0 < px0 or px1 + 35.0 < gx0 or gy1 + 35.0 < py0 or py1 + 35.0 < gy0:
                    continue
            m = _line_metrics(c_lines, pl)
            if exact_name or (m["medianDistPx"] <= 35.0 and m["overlapRatio25px"] >= 0.25):
                score = (0 if exact_name else 1, m["medianDistPx"], -m["overlapRatio25px"])
                cands.append(
                    {
                        "_score": score,
                        "planId": pid,
                        "planName": pr.get("name", ""),
                        "planSubType": pr.get("subType", ""),
                        "planPhase": pr.get("phase"),
                        "nameMatch": "exact_base_name" if exact_name else "geometry_only",
                        **m,
                    }
                )

        cands.sort(key=lambda c: c["_score"])
        top_cands = [{k: v for k, v in c.items() if k != "_score"} for c in cands[:3]]
        bucket = _bucket_candidate(top_cands[0] if top_cands else None, road_kind, float(grp["lengthPx"]))

        for c in top_cands:
            matched_plan_ids.setdefault(c["planId"], []).append(grp["groupId"])

        attr_notes = _detect_attribute_notes(grp, top_cands[0] if top_cands else None)
        if attr_notes:
            attr_conflicts.append(
                {
                    "groupId": grp["groupId"],
                    "name": gname or "(unnamed)",
                    "bucket": bucket,
                    "notes": attr_notes,
                }
            )

        carto_matches.append(
            {
                "groupId": grp["groupId"],
                "name": gname,
                "roadKind": road_kind,
                "districts": grp.get("districts") or [],
                "segmentCount": grp["segmentCount"],
                "lengthPx": grp["lengthPx"],
                "lengthM": grp["lengthM"],
                "categories": grp["categories"],
                "lanes": grp["lanes"],
                "assets": grp["assets"],
                "bucket": bucket,
                "attributeNotes": attr_notes,
                "candidates": top_cands,
            }
        )

    unmatched_p1_p2 = [
        {
            "planId": pr["id"],
            "name": pr.get("name", ""),
            "subType": pr.get("subType", ""),
            "phase": pr.get("phase"),
            "districts": plan_districts.get(pr["id"], []),
        }
        for pr in plan_roads
        if int(pr.get("phase", 99)) <= 2
        and pr["id"] not in matched_plan_ids
        and (not district_filter or (set(plan_districts.get(pr["id"], [])) & district_filter))
    ]

    poi_hints: List[Dict[str, Any]] = []
    pois = (snapshot["layers"].get("POI_Location") or {}).get("items", [])
    facilities = zoning.get("facilities") or []
    for poi in pois:
        if poi["category"] in UTILITY_POI_CATEGORIES or not poi.get("coordsPx"):
            continue
        px, py = poi["coordsPx"]
        if district_filter:
            pt = Point(px, py)
            if not any(district_shapes[d].contains(pt) for d in district_filter if d in district_shapes):
                continue
        best_fac = None
        best_d = 1e9
        for fac in facilities:
            fcoords = fac.get("coords") or []
            if not fcoords:
                continue
            fx, fy = fcoords[0][0], fcoords[0][1]
            d = math.hypot(px - fx, py - fy)
            if d < best_d:
                best_d = d
                best_fac = fac
        if best_fac is not None and best_d <= 50.0:
            poi_hints.append(
                {
                    "poiName": poi["name"],
                    "poiCategory": poi["category"],
                    "poiCoordsPx": poi["coordsPx"],
                    "nearestFacilityId": best_fac["id"],
                    "nearestFacilityName": best_fac.get("name", ""),
                    "nearestFacilityLayer": best_fac.get("layer", ""),
                    "distPx": round(best_d, 1),
                }
            )

    block_evidence = _compute_block_evidence(snapshot, zoning, district_shapes, district_filter)
    prev_diff = _compute_prev_diff(snapshot, prev_path) if prev_path else None

    plan_subtypes = Counter(pr.get("subType") for pr in plan_roads)
    plan_phases = Counter(str(pr.get("phase")) for pr in plan_roads)
    bucket_counts = Counter(m["bucket"] for m in carto_matches)

    matches = {
        "schemaVersion": 2,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "registrationConfidence": confidence,
        "registrationVerified": verified,
        "districtFilter": sorted(district_filter) if district_filter else None,
        "counts": {
            "cartoRoadGroupsTotal": len(all_road_groups),
            "cartoRoadGroupsScoped": len(carto_matches),
            "buckets": _sorted_counter_dict(bucket_counts),
            "planRoadsExcludingGreenway": len(plan_roads),
            "planRoadsBySubType": _sorted_counter_dict(plan_subtypes),
            "planRoadsByPhase": _sorted_counter_dict(plan_phases),
            "planBlocks": len(zoning.get("blocks") or []),
            "blocksWithCartoEvidence": len(block_evidence),
            "planFacilities": len(facilities),
            "planZoneTypes": len(zoning.get("zoneTypes") or {}),
        },
        "prevDiff": prev_diff,
        "roadMatches": carto_matches,
        "attributeConflicts": attr_conflicts,
        "unmatchedPlanRoadsP1P2": unmatched_p1_p2,
        "blockEvidence": block_evidence,
        "poiFacilityHints": poi_hints,
    }
    return registration, matches


def _detect_attribute_notes(grp: Dict[str, Any], best_cand: Optional[Dict[str, Any]]) -> List[str]:
    notes: List[str] = []
    assets_str = " ".join(grp["assets"].keys())
    lanes_keys = [k for k in grp["lanes"].keys() if k.isdigit()]
    if "六车道" in assets_str and "8" in lanes_keys:
        notes.append("Asset mentions 六车道 while Carto Lane=8 (likely includes median/shoulder/turn lanes)")
    elif "四车道" in assets_str and "6" in lanes_keys:
        notes.append("Asset mentions 四车道 while Carto Lane=6")
    elif "两车道" in assets_str and "4" in lanes_keys:
        notes.append("Asset mentions 两车道 while Carto Lane=4")

    if best_cand is not None:
        sub = best_cand["planSubType"]
        cats = " ".join(grp["categories"].keys())
        if sub == "road_arterial" and "Large" not in cats and "Highway" not in cats:
            notes.append(f"Plan subType={sub} vs Carto Category={list(grp['categories'].keys())}")
        elif sub == "road_collector" and "Highway" in cats:
            notes.append(f"Plan subType={sub} vs Carto Category={list(grp['categories'].keys())}")
        elif sub == "road_highway" and "Small" in cats:
            notes.append(f"Plan subType={sub} vs Carto Category={list(grp['categories'].keys())}")
    return notes


def _carto_road_color(categories: Dict[str, int]) -> Tuple[int, int, int]:
    joined = " ".join(categories.keys())
    if "Highway" in joined:
        return (251, 146, 60)  # orange
    if "Large" in joined:
        return (244, 63, 94)  # rose
    if "Medium" in joined:
        return (250, 204, 21)  # yellow
    return (74, 222, 128)  # lime


def render_overlay(
    snapshot: Dict[str, Any],
    registration: Dict[str, Any],
    repo_root: Path,
    out_path: Path,
    district_filter: Optional[Set[str]] = None,
) -> None:
    content_store, transit_geometry, _ = _import_repo_tools(repo_root)
    traffic = content_store.load_dataset(str(repo_root / "content"), "traffic")
    plan_roads = transit_geometry.load_roads(traffic)

    cw, ch = snapshot["transform"]["canvasSize"]
    rx0, ry0, rx1, ry1 = snapshot["transform"]["playableRect"]
    bg_path = repo_root / "assets" / "map-master.jpg"
    if bg_path.is_file():
        img = Image.open(bg_path).convert("RGB").resize((cw, ch))
        img = ImageEnhance.Brightness(img).enhance(0.55)
    else:
        img = Image.new("RGB", (cw, ch), (20, 24, 30))

    draw = ImageDraw.Draw(img)
    draw.rectangle([rx0, ry0, rx1, ry1], outline=(148, 163, 184), width=2)

    for pr in plan_roads:
        coords = pr.get("coords") or []
        if len(coords) < 2:
            continue
        pts = [(float(p[0]), float(p[1])) for p in coords]
        phase = int(pr.get("phase", 5))
        color = (56, 189, 248) if phase <= 3 else (100, 116, 139)
        width = ROAD_LINE_WIDTHS.get(pr.get("subType", "road_local"), 1)
        draw.line(pts, fill=color, width=width)

    for grp in snapshot["networkCenterline"]["roadGroups"]:
        in_scope = not district_filter or bool(set(grp.get("districts") or []) & district_filter)
        color = _carto_road_color(grp["categories"]) if in_scope else (148, 163, 184)
        cats_str = " ".join(grp["categories"].keys())
        width = (4 if "Highway" in cats_str else (3 if "Large" in cats_str else 2)) if in_scope else 1
        for part in grp["simplifiedCoords"]:
            if len(part) >= 2:
                pts = [(float(p[0]), float(p[1])) for p in part]
                draw.line(pts, fill=color, width=width)

    font = ImageFont.load_default()
    box = [16, 16, 500, 152]
    draw.rectangle(box, fill=(15, 23, 42), outline=(71, 85, 105), width=2)
    med = registration["summary"].get("medianResidualPx")
    scope_txt = ",".join(sorted(district_filter)) if district_filter else "ALL"
    lines = [
        f"Carto Overlay | mode={snapshot['transform']['mode']} | scope={scope_txt}",
        f"verified={registration['verified']} | confidence={registration['confidence']} | median_err={med}px",
        "Plan P1-P3: sky blue | Plan P4-P5: slate",
        "Carto: Highway=orange | Large=rose | Medium=yellow | Small=lime",
    ]
    y = 26
    for ln in lines:
        draw.text((28, y), ln, fill=(241, 245, 249), font=font)
        y += 28

    out_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(out_path, format="PNG")


def write_summary_md(
    snapshot: Dict[str, Any],
    registration: Dict[str, Any],
    matches: Dict[str, Any],
    out_path: Path,
) -> None:
    inv = snapshot["inventory"]
    nc = snapshot["networkCenterline"]
    layers = snapshot["layers"]
    reg_sum = registration["summary"]
    counts = matches["counts"]
    dfilter = matches.get("districtFilter")

    lines: List[str] = [
        "# Carto Export Sync Summary",
        "",
        f"- Source: `{snapshot['sourceDir']}`",
        f"- Generated: `{snapshot['generatedAt']}`",
        f"- District Scope: `{','.join(dfilter) if dfilter else 'ALL'}`",
        f"- Transform: `{snapshot['transform']['mode']}` | Verified: `{registration['verified']}` | Confidence: `{registration['confidence']}`",
        f"- Registration Warning: {registration['warning']}",
        "",
        "## 1. Source Inventory",
        "",
        "| File | Layer | Kind | Size (bytes) | Features | SHA-256 (prefix) |",
        "| :--- | :--- | :--- | ---: | ---: | :--- |",
    ]
    for item in inv:
        fcount = item.get("featureCount", "-")
        lines.append(
            f"| {item['name']} | {item['layer']} | {item['kind']} | {item['sizeBytes']} | {fcount} | `{item['sha256'][:12]}` |"
        )

    if matches.get("prevDiff"):
        pd = matches["prevDiff"]
        lines.extend(
            [
                "",
                "## 1.5 Delta vs Previous Snapshot",
                "",
                f"- Previous: `{pd['prevSnapshot']}` | `unchangedGeoJson={pd['unchangedGeoJson']}`",
                f"- Changed files: {len(pd['changedFiles'])} | Layer count deltas: `{pd['layerCountDeltas']}`",
                f"- Added road names ({len(pd['addedRoadNames'])}): {pd['addedRoadNames'][:10]}",
                f"- Removed road names ({len(pd['removedRoadNames'])}): {pd['removedRoadNames'][:10]}",
                f"- Changed road names ({len(pd['changedRoadNames'])}): {pd['changedRoadNames'][:10]}",
            ]
        )

    lines.extend(
        [
            "",
            "## 2. Layer Counts vs Workbench",
            "",
            f"- `Network_Centerline`: {nc['totalFeatures']} total -> {nc['objects']} | Road groups: **{counts['cartoRoadGroupsScoped']}** scoped / **{counts['cartoRoadGroupsTotal']}** total ({nc['roadSegmentCount']} segments) vs Workbench motor roads: **{counts['planRoadsExcludingGreenway']}** (`{counts['planRoadsBySubType']}`)",
        ]
    )
    if "Zoning_Boundary" in layers:
        zb = layers["Zoning_Boundary"]
        lines.append(
            f"- `Zoning_Boundary`: **{zb['count']}** grid cells (`{zb['zoning']}`) vs Workbench blocks: **{counts['planBlocks']}** ({counts['blocksWithCartoEvidence']} with Carto evidence in scope; no auto-mapping)"
        )
    if "Building_Boundary" in layers:
        bb = layers["Building_Boundary"]
        lines.append(
            f"- `Building_Boundary`: **{bb['count']}** buildings (`{bb['zoning']}`), Residents={bb['residentSum']}, Employees={bb['employeeSum']}"
        )
    if "POI_Location" in layers:
        pl = layers["POI_Location"]
        lines.append(
            f"- `POI_Location`: **{pl['count']}** points (`{pl['categories']}`) vs Workbench facilities: **{counts['planFacilities']}**"
        )
    if "Area_Boundary" in layers:
        ab = layers["Area_Boundary"]
        lines.append(
            f"- `Area_Boundary`: **{ab['count']}** MapTiles (unlocked={ab['unlocked']}); NOT S1-S9 districts"
        )
    if "Route_Centerline" in layers:
        rc = layers["Route_Centerline"]
        lines.append(f"- `Route_Centerline`: **{rc['count']}** features (empty={rc['empty']}; does not imply no planned transit)")

    lines.extend(
        [
            "",
            "## 3. Registration Residuals (Named Anchors)",
            "",
            f"- Named anchors: {reg_sum['namedAnchorCount']} (unique corridors: {reg_sum['uniqueCorridorAnchorCount']})",
            f"- Median residual (all named): **{reg_sum['medianResidualPx']} px** ({reg_sum['medianResidualM']} m)",
            f"- Median residual (unique corridors): **{reg_sum['uniqueCorridorMedianResidualPx']} px** ({reg_sum['uniqueCorridorMedianResidualM']} m)",
        ]
    )
    if registration.get("diagnosticFit"):
        df = registration["diagnosticFit"]
        lines.append(f"- Diagnostic `--fit-named` median shift: `{df['suggestedShiftPx']}` px ({df['anchorBasis']})")
        lsq = df.get("leastSquaresFit")
        if lsq:
            lines.append(
                f"- Diagnostic least-squares offset+scale: `{lsq['suggestedOffsetScale']}` "
                f"(median {lsq['beforeMedianPx']}px -> {lsq['afterMedianPx']}px on {lsq['samplePointCount']} pts)"
            )

    if registration["anchors"]:
        lines.extend(
            [
                "",
                "| Group | Carto Name | Plan ID | Median (px) | P90 (px) | Mean dx,dy (px) | Overlap@25px |",
                "| :--- | :--- | :--- | ---: | ---: | :--- | ---: |",
            ]
        )
        for a in registration["anchors"][:20]:
            lines.append(
                f"| {a['groupId']} | {a['name']} | {a['planId']} | {a['medianDistPx']} | {a['p90DistPx']} | ({a['meanDxPx']}, {a['meanDyPx']}) | {a['overlapRatio25px']} |"
            )

    lines.extend(
        [
            "",
            "## 4. Road Candidate Summary",
            "",
            f"- Buckets: `{counts['buckets']}`",
            "",
            "### High & Low Candidates",
            "",
            "| Group | Carto Name | Kind | Districts | Segs | Len (m) | Bucket | Top Plan ID | Match | Median (px) | PlanCov@25 |",
            "| :--- | :--- | :--- | :--- | ---: | ---: | :--- | :--- | :--- | ---: | ---: |",
        ]
    )
    for m in matches["roadMatches"]:
        if m["bucket"] == "unmatched":
            continue
        top = m["candidates"][0]
        dists = ",".join(m.get("districts") or []) or "-"
        lines.append(
            f"| {m['groupId']} | {m['name'] or '(unnamed)'} | {m.get('roadKind', 'street')} | {dists} | {m['segmentCount']} | {m['lengthM']} | {m['bucket']} | {top['planId']} | {top['nameMatch']} | {top['medianDistPx']} | {top['planCoverage25px']} |"
        )

    if matches["attributeConflicts"]:
        lines.extend(["", "### Attribute Notes / Conflicts", ""])
        for ac in matches["attributeConflicts"][:25]:
            lines.append(f"- `{ac['groupId']}` {ac['name']} ({ac['bucket']}): {'; '.join(ac['notes'])}")

    unmatched_carto = [m for m in matches["roadMatches"] if m["bucket"] == "unmatched"]
    lines.extend(
        [
            "",
            f"### Top Unmatched Carto Roads (showing up to 25 of {len(unmatched_carto)})",
            "",
            "| Group | Carto Name | Kind | Districts | Segs | Len (m) | Categories | Lanes |",
            "| :--- | :--- | :--- | :--- | ---: | ---: | :--- | :--- |",
        ]
    )
    for m in sorted(unmatched_carto, key=lambda x: -x["lengthM"])[:25]:
        dists = ",".join(m.get("districts") or []) or "-"
        lines.append(
            f"| {m['groupId']} | {m['name'] or '(unnamed)'} | {m.get('roadKind', 'street')} | {dists} | {m['segmentCount']} | {m['lengthM']} | {list(m['categories'].keys())} | {list(m['lanes'].keys())} |"
        )

    lines.extend(
        [
            "",
            f"### Unmatched P1-P2 Plan Roads ({len(matches['unmatchedPlanRoadsP1P2'])})",
            "",
        ]
    )
    for pr in matches["unmatchedPlanRoadsP1P2"][:30]:
        dists = ",".join(pr.get("districts") or []) or "-"
        lines.append(f"- `P{pr['phase']}` `{pr['planId']}` [{dists}] ({pr['subType']}): {pr['name']}")

    be = matches.get("blockEvidence") or []
    lines.extend(
        [
            "",
            f"### Block Spatial Evidence (top 25 of {len(be)} blocks with Carto cells/buildings)",
            "",
            "| Block ID | District | Phase | Plan zoneType | Cells | Carto Zoning | Buildings | Res | Emp |",
            "| :--- | :--- | ---: | :--- | ---: | :--- | ---: | ---: | ---: |",
        ]
    )
    for b in be[:25]:
        lines.append(
            f"| {b['blockId']} | {b['district'] or '-'} | {b['phase']} | {b['zoneType']} | {b['zoningCellCount']} | {b['zoningClasses']} | {b['buildingCount']} | {b['residentSum']} | {b['employeeSum']} |"
        )

    if matches["poiFacilityHints"]:
        lines.extend(["", "### Non-Utility POI Nearest Facility Hints (<= 50 px)", ""])
        for h in matches["poiFacilityHints"]:
            lines.append(
                f"- `{h['poiCategory']}` {h['poiName']} @ {h['poiCoordsPx']} -> `{h['nearestFacilityId']}` {h['nearestFacilityName']} ({h['distPx']} px)"
            )

    lines.extend(
        [
            "",
            "## 5. Decisions Requiring Agent / Human Judgment",
            "",
            "- Distinguish default map legacy roads vs player-built roads.",
            "- Verify registration visually on `overlay.png` before writing any `coords` via `plan.py propose`.",
            "- Decide `phase`, `subType`, `notes` (Reality/Build layers per `COPY_STYLE.md`), and whether unmatched P1-P2 roads are unbuilt or renamed.",
            "- Never auto-map 4 Carto `Zoning` classes to 14 workbench `zoneTypes`.",
        ]
    )

    out_path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def _parse_pair(raw: Optional[str], flag: str) -> Optional[Tuple[float, float]]:
    if raw is None:
        return None
    parts = [p.strip() for p in raw.split(",")]
    if len(parts) != 2:
        raise CartoSyncError(f"{flag} expects two comma-separated numbers, got: {raw}")
    try:
        return float(parts[0]), float(parts[1])
    except ValueError as exc:
        raise CartoSyncError(f"{flag} expects numeric values, got: {raw}") from exc


def _parse_districts(raw: Optional[str]) -> Optional[Set[str]]:
    if not raw:
        return None
    items = {p.strip().upper() for p in raw.split(",") if p.strip()}
    return items or None


def _write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def cmd_snapshot(args: argparse.Namespace) -> int:
    repo_root = Path(args.repo_root).resolve() if args.repo_root else find_repo_root()
    source_dir = Path(args.source).resolve() if args.source else default_carto_source()
    out_dir = Path(args.out).resolve() if args.out else (
        repo_root / ".plan" / "carto" / datetime.now().strftime("%Y%m%d-%H%M%S")
    )
    shift = _parse_pair(args.shift, "--shift")
    scale = _parse_pair(args.scale, "--scale")
    cal_path = Path(args.calibration).resolve() if args.calibration else None

    snap = build_snapshot(
        source_dir=source_dir,
        repo_root=repo_root,
        shift=shift,
        scale=scale,
        calibration_path=cal_path,
    )
    snap_path = out_dir / "snapshot.json"
    _write_json(snap_path, snap)
    print(f"[OK] snapshot written: {snap_path}")
    return 0


def cmd_match(args: argparse.Namespace) -> int:
    repo_root = Path(args.repo_root).resolve() if args.repo_root else find_repo_root()
    snap_path = Path(args.snapshot).resolve()
    if not snap_path.is_file():
        raise CartoSyncError(f"Snapshot file not found: {snap_path}")
    try:
        snap = json.loads(snap_path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise CartoSyncError(f"Failed to read snapshot {snap_path}: {exc}") from exc

    out_dir = Path(args.out).resolve() if args.out else snap_path.parent
    dfilter = _parse_districts(args.districts)
    prev_path = Path(args.prev).resolve() if args.prev else None

    reg, matches = compute_registration_and_matches(
        snap, repo_root, fit_named=args.fit_named, district_filter=dfilter, prev_path=prev_path
    )
    _write_json(out_dir / "registration.json", reg)
    _write_json(out_dir / "matches.json", matches)
    if not args.no_overlay:
        render_overlay(snap, reg, repo_root, out_dir / "overlay.png", district_filter=dfilter)
    write_summary_md(snap, reg, matches, out_dir / "summary.md")
    print(f"[OK] match artifacts written to: {out_dir}")
    return 0


def line_parts(geom):
    if geom.is_empty:
        return
    if geom.geom_type == "LineString" and geom.length > 0:
        yield geom
    for child in getattr(geom, "geoms", ()):
        yield from line_parts(child)


def compare_roads(snapshot, district, boundary):
    """Clip before drawing. Never join nearby endpoints or drop low-confidence matches."""
    features = []
    for group in snapshot["networkCenterline"]["roadGroups"]:
        for segment in group["segments"]:
            category = segment["category"]
            subtype, color = next(((kind, tint) for key, kind, tint in (
                ("Highway", "road_highway", "#fb923c"),
                ("Large", "road_arterial", "#fb7185"),
                ("Medium", "road_collector", "#facc15"),
            ) if key in category), ("road_local", "#e2e8f0"))
            # Carto groups both six- and eight-lane divided assets as Large.
            if "六车道" in segment["asset"]:
                subtype, color = "road_collector", "#facc15"
            clipped = LineString(segment["coords"]).intersection(boundary)
            for part in line_parts(clipped):
                features.append(dict(id=f'{group["groupId"]}_{len(features)}', name=group["name"],
                                     category="road", subType=subtype, type="polyline", style="solid",
                                     color=color, coords=list(part.coords)))
    source = next(row for row in snapshot["inventory"] if row["layer"] == "Network_Centerline")
    return dict(district=district, features=features, sha256=source["sha256"], exported=source["mtimeIso"])


def cmd_run(args: argparse.Namespace) -> int:
    repo_root = Path(args.repo_root).resolve() if args.repo_root else find_repo_root()
    source_dir = Path(args.source).resolve() if args.source else default_carto_source()
    out_dir = Path(args.out).resolve() if args.out else (
        repo_root / ".plan" / "carto" / datetime.now().strftime("%Y%m%d-%H%M%S")
    )
    shift = _parse_pair(args.shift, "--shift")
    scale = _parse_pair(args.scale, "--scale")
    cal_path = Path(args.calibration).resolve() if args.calibration else None
    dfilter = _parse_districts(args.districts)
    prev_path = Path(args.prev).resolve() if args.prev else None

    if args.construction_s1:
        args.study_s1 = True
    study_inputs = {} if args.study_s1 or args.reconcile_s1 else None
    snap = build_snapshot(
        source_dir=source_dir,
        repo_root=repo_root,
        shift=shift,
        scale=scale,
        calibration_path=cal_path,
        include_segments=bool(args.compare_proposal or args.study_s1 or args.reconcile_s1),
        study_inputs=study_inputs,
    )
    _write_json(out_dir / "snapshot.json", snap)
    reg, matches = compute_registration_and_matches(
        snap, repo_root, fit_named=args.fit_named, district_filter=dfilter, prev_path=prev_path
    )
    _write_json(out_dir / "registration.json", reg)
    _write_json(out_dir / "matches.json", matches)
    if not args.no_overlay:
        render_overlay(snap, reg, repo_root, out_dir / "overlay.png", district_filter=dfilter)
    write_summary_md(snap, reg, matches, out_dir / "summary.md")
    if args.reconcile_s1:
        if not reg["verified"] or dfilter != {"S1"}:
            raise ValueError("--reconcile-s1 requires verified registration and --districts S1")
        import s1_reconcile
        s1_reconcile.run(snap, **study_inputs, out_dir=out_dir, repo_root=repo_root,
                         evidence=compare_roads(snap, "S1", study_inputs["district"]))
    if args.study_s1:
        if not reg["verified"] or dfilter != {"S1"}:
            raise ValueError("--study-s1 requires verified registration and --districts S1")
        from s1_study import analyze
        report = analyze(snap, **study_inputs, out_dir=out_dir, construction=args.construction_s1)
        _write_json(out_dir / "s1-study.json", report)
    if args.compare_proposal:
        if not reg["verified"] or not dfilter or len(dfilter) != 1:
            raise ValueError("Comparison requires verified registration and one district")
        if not re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]*", args.compare_proposal):
            raise ValueError("Invalid proposal id")
        target = repo_root / ".plan" / "proposals" / args.compare_proposal
        if not (target / "proposal.json").is_file():
            raise ValueError("Missing proposal")
        district = next(iter(dfilter))
        store, _, geometry = _import_repo_tools(repo_root)
        shapes = _load_district_shapes(store.load_dataset(str(repo_root / "content"), "strategy"), geometry)
        roads = compare_roads(snap, district, shapes[district])
        if not roads["features"]:
            raise ValueError("No roads in district")
        _write_json(target / "carto-roads.json", roads)
        print(f'[OK] {district}: {len(roads["features"])} clipped road parts')
    print(f"[OK] carto-sync run complete: {out_dir}")
    print(
        f"     roads={matches['counts']['cartoRoadGroupsScoped']}/{snap['networkCenterline']['roadGroupCount']} groups | "
        f"buckets={matches['counts']['buckets']} | "
        f"median_residual={reg['summary']['medianResidualPx']}px | "
        f"confidence={reg['confidence']}"
    )
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Deterministic Carto GeoJSON snapshot, registration, and candidate matching CLI."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    def add_common_io(p: argparse.ArgumentParser, need_source: bool = True) -> None:
        if need_source:
            p.add_argument("--source", help="Carto export directory (defaults to ModsData/Carto)")
        p.add_argument("--out", help="Output directory (defaults to .plan/carto/<YYYYMMDD-HHMMSS>)")
        p.add_argument("--repo-root", help="Repository root path")

    p_snap = sub.add_parser("snapshot", help="Ingest Carto export and write normalized snapshot.json")
    add_common_io(p_snap, need_source=True)
    p_snap.add_argument("--shift", help="Pixel translation DX,DY on top of playableRect mapping")
    p_snap.add_argument("--scale", help="Scale SX,SY around playableRect center")
    p_snap.add_argument("--calibration", help="Path to calibration JSON file")
    p_snap.set_defaults(func=cmd_snapshot)

    p_match = sub.add_parser("match", help="Run registration and candidate matching on an existing snapshot.json")
    add_common_io(p_match, need_source=False)
    p_match.add_argument("--snapshot", required=True, help="Path to snapshot.json")
    p_match.add_argument("--districts", help="Comma-separated district IDs to scope matching (e.g. S1,S2)")
    p_match.add_argument("--prev", help="Previous snapshot.json or run dir for incremental diff")
    p_match.add_argument("--fit-named", action="store_true", help="Compute diagnostic fit from named anchors")
    p_match.add_argument("--no-overlay", action="store_true", help="Skip overlay.png generation")
    p_match.set_defaults(func=cmd_match)

    p_run = sub.add_parser("run", help="Run full pipeline: snapshot -> registration -> matches -> overlay -> summary")
    add_common_io(p_run, need_source=True)
    p_run.add_argument("--shift", help="Pixel translation DX,DY on top of playableRect mapping")
    p_run.add_argument("--scale", help="Scale SX,SY around playableRect center")
    p_run.add_argument("--calibration", help="Path to calibration JSON file")
    p_run.add_argument("--districts", help="Comma-separated district IDs to scope matching (e.g. S1,S2)")
    p_run.add_argument("--prev", help="Previous snapshot.json or run dir for incremental diff")
    p_run.add_argument("--fit-named", action="store_true", help="Compute diagnostic fit from named anchors")
    p_run.add_argument("--no-overlay", action="store_true", help="Skip overlay.png generation")
    p_run.add_argument("--reconcile-s1", action="store_true", help="Read-only P1 S1 evidence ledger")
    p_run.add_argument("--construction-s1", action="store_true", help="Blind frontage backtest on S1 study data")
    p_run.add_argument("--study-s1", action="store_true", help="Measure built S1 streets and blocks against the same export terrain")
    p_run.add_argument("--compare-proposal", help="Attach district road evidence to an existing preview only")
    p_run.set_defaults(func=cmd_run)

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except CartoSyncError as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return EXIT_ERR
    except Exception as exc:
        print(f"[ERROR] Unexpected failure: {exc}", file=sys.stderr)
        return EXIT_ERR


if __name__ == "__main__":
    sys.exit(main())
