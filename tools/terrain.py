#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Terrain import, registration and advisory audits for the Xuantong workbench.

The terrain source is the Carto mod for Cities: Skylines II. Carto exports
elevation and water depth as GeoTIFF and vector layers as GeoJSON. The working
basis is the existing 1600x1600 map-pixel grid: Carto playable-area rasters are
mapped onto the playable rectangle from content/strategy.json, with no rotation,
and the registration is checked against the master map water mask.

Written only with import --apply:
  - assets/terrain/raw/<dataset>/       raw Carto Elevation/Depth + GeoJSON
  - assets/terrain/elevation-1600.png   16-bit PNG, metres, 1600x1600
  - assets/terrain/slope-1600.png       8-bit PNG, slope percent, clipped
  - assets/terrain/hillshade-1600.png   8-bit PNG, NW hillshade
  - assets/terrain/water-depth-1600.png 8-bit PNG, metres, 0 = land
  - assets/terrain/contours-1600.geojson contour lines in map pixels
  - content/map.json                     terrain metadata block

Carto raw TIFFs are uncompressed 16-bit single-band strips. This reader is
small and dependency-free so the pipeline needs no GDAL.

Terrain is a reference layer, not the sole truth: planned flattening, terraces
and other earthworks can intentionally override natural relief. These audits are
advisory and stay outside validate.py hard errors. The current rollout is tuned
for P1-P3 first; P4-P5 are included when requested explicitly.
"""
import argparse
import hashlib
import heapq
import json
import math
import os
import shutil
import struct
import subprocess
import sys
from datetime import datetime

import numpy as np
from PIL import Image, ImageDraw
from scipy.ndimage import map_coordinates
from shapely.geometry import LineString

sys.stdout.reconfigure(encoding="utf-8")

import content_store
from district_geometry import protected_land, twin_hills_shoulder
from shapely import contains_xy

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONTENT_DIR = os.environ.get("PLAN_CONTENT_DIR", os.path.join(BASE_DIR, "content"))
PLAN_DIR = os.path.join(BASE_DIR, ".plan")
ASSETS_DIR = os.path.join(BASE_DIR, "assets")
TERRAIN_DIR = os.path.join(ASSETS_DIR, "terrain")
RAW_DIR = os.path.join(TERRAIN_DIR, "raw")
MAP_META_PATH = os.path.join(CONTENT_DIR, "map.json")
MAP_MASTER = os.path.join(ASSETS_DIR, "map-master.jpg")
LF = chr(10)

DEFAULT_CARTO_SOURCE = os.path.join(
    os.path.expanduser("~"),
    "AppData",
    "LocalLow",
    "Colossal Order",
    "Cities Skylines II",
    "ModsData",
    "Carto",
)

MAP_SIZE = 1600
CONTOUR_INTERVAL_M = 20.0
ROAD_GRADE_LIMITS_PCT = {
    "road_highway": 6.0,
    "road_express": 6.0,
    "road_arterial": 7.0,
    "road_collector": 9.0,
    "road_local": 12.0,
    "road_greenway": 10.0,
}
FACILITY_SLOPE_LIMIT_PCT = math.tan(math.radians(10.0)) * 100.0
BLOCK_MEAN_SLOPE_LIMIT_PCT = 12.0
BLOCK_P95_SLOPE_LIMIT_PCT = 25.0
DEFAULT_PHASES = "1-3"


def rel(path):
    return os.path.relpath(path, BASE_DIR).replace(os.sep, "/")


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def load_json(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def write_json_atomic(path, value, indent=2):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline=LF) as f:
        if indent is None:
            json.dump(value, f, ensure_ascii=False, separators=(",", ":"))
        else:
            json.dump(value, f, ensure_ascii=False, indent=indent)
        f.write(LF)
    os.replace(tmp, path)


def write_text_atomic(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline=LF) as f:
        f.write(text)
    os.replace(tmp, path)


def now_iso():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def mtime_iso(path):
    return datetime.fromtimestamp(os.path.getmtime(path)).astimezone().isoformat(timespec="seconds")


def _as_list(value):
    if value is None:
        return []
    if isinstance(value, (tuple, list)):
        return list(value)
    return [value]


_TIFF_TYPE_SIZES = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8}


def read_tiff_tags(path):
    with open(path, "rb") as f:
        data = f.read()
    if data[:2] == b"II":
        endian = "<"
    elif data[:2] == b"MM":
        endian = ">"
    else:
        raise ValueError("not a TIFF file: %s" % path)
    magic = struct.unpack_from(endian + "H", data, 2)[0]
    if magic != 42:
        raise ValueError("only classic TIFF (magic 42) is supported: %s" % path)
    ifd = struct.unpack_from(endian + "I", data, 4)[0]
    count = struct.unpack_from(endian + "H", data, ifd)[0]
    tags = {}
    for index in range(count):
        off = ifd + 2 + index * 12
        tag, typ, cnt = struct.unpack_from(endian + "HHI", data, off)
        size = _TIFF_TYPE_SIZES.get(typ, 1)
        total = size * cnt
        if total <= 4:
            raw = data[off + 8 : off + 8 + total]
        else:
            ptr = struct.unpack_from(endian + "I", data, off + 8)[0]
            raw = data[ptr : ptr + total]
        if typ == 2:
            value = raw.rstrip(bytes([0])).decode("ascii", "replace")
        elif typ == 3:
            value = struct.unpack(endian + "H" * cnt, raw)
        elif typ == 4:
            value = struct.unpack(endian + "I" * cnt, raw)
        elif typ == 9:
            value = struct.unpack(endian + "i" * cnt, raw)
        elif typ == 11:
            value = struct.unpack(endian + "f" * cnt, raw)
        elif typ == 12:
            value = struct.unpack(endian + "d" * cnt, raw)
        else:
            value = raw
        tags[tag] = value if cnt != 1 else (value[0] if isinstance(value, tuple) else value)
    return data, tags


def _epsg_from_tags(tags):
    directory = tags.get(34735)
    if not isinstance(directory, (tuple, list)) or len(directory) < 4:
        return None
    count = int(directory[3])
    for index in range(count):
        base = 4 + index * 4
        if base + 3 >= len(directory):
            break
        key, location, num, value = directory[base : base + 4]
        if key == 3072 and location == 0:
            return "EPSG:%d" % int(value)
    return None


def read_raster(path):
    data, tags = read_tiff_tags(path)
    width = int(tags[256])
    height = int(tags[257])
    bits = int(tags[258])
    compression = int(tags.get(259, 1))
    samples = int(tags.get(277, 1))
    sample_format = int(tags.get(339, 1))
    if compression != 1:
        raise ValueError("%s: only uncompressed TIFF is supported" % path)
    if bits != 16 or samples != 1:
        raise ValueError("%s: expected 16-bit single-band raster" % path)
    if sample_format not in (1, 2):
        raise ValueError("%s: unsupported SampleFormat %s" % (path, sample_format))
    offsets = _as_list(tags.get(273))
    counts = _as_list(tags.get(279))
    if not offsets or len(offsets) != len(counts):
        raise ValueError("%s: strip offsets/counts are missing or mismatched" % path)
    dtype = "<i2" if sample_format == 2 else "<u2"
    parts = []
    for offset, size in zip(offsets, counts):
        parts.append(np.frombuffer(data, dtype=dtype, count=int(size) // 2, offset=int(offset)))
    arr = np.concatenate(parts)
    if arr.size != width * height:
        raise ValueError("%s: decoded %d samples, expected %d" % (path, arr.size, width * height))
    arr = arr.reshape(height, width)
    scale = tags.get(33550)
    pixel_scale = float(scale[0]) if isinstance(scale, (tuple, list)) and scale else None
    no_data = None
    nd = tags.get(42113)
    if nd is not None:
        try:
            no_data = float(str(nd).strip())
        except ValueError:
            no_data = None
    info = {
        "width": width,
        "height": height,
        "bits": bits,
        "sampleFormat": sample_format,
        "dtype": "int16" if sample_format == 2 else "uint16",
        "pixelScaleM": pixel_scale,
        "noData": no_data,
        "epsg": _epsg_from_tags(tags),
    }
    return arr, info


def load_playable_rect():
    strategy = load_json(os.path.join(CONTENT_DIR, "strategy.json"))
    return [float(v) for v in strategy["meta"]["canvas"]["playableRect"]]


def project_grid_mapping(playable, raw_w, raw_h):
    x0, y0, x1, y1 = playable
    xs = np.arange(MAP_SIZE, dtype=np.float64) + 0.5
    ys = np.arange(MAP_SIZE, dtype=np.float64) + 0.5
    inside = (
        (xs[None, :] >= x0)
        & (xs[None, :] < x1)
        & (ys[:, None] >= y0)
        & (ys[:, None] < y1)
    )
    gx, gy = np.meshgrid(xs, ys)
    u = (gx - x0) / (x1 - x0) * raw_w - 0.5
    v = (gy - y0) / (y1 - y0) * raw_h - 0.5
    return u, v, inside


def project_grid(raw, playable, order=1, fill=np.nan):
    u, v, inside = project_grid_mapping(playable, raw.shape[1], raw.shape[0])
    out = np.full((MAP_SIZE, MAP_SIZE), fill, dtype=np.float64)
    out[inside] = map_coordinates(raw.astype(np.float64), [v[inside], u[inside]], order=order, mode="nearest")
    return out, inside


def coords_to_raw(x, y, playable, raw_w, raw_h):
    x = np.asarray(x, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)
    x0, y0, x1, y1 = playable
    u = (x + 0.5 - x0) / (x1 - x0) * raw_w - 0.5
    v = (y + 0.5 - y0) / (y1 - y0) * raw_h - 0.5
    return u, v


def sample_raster(raw, playable, x, y, order=1):
    u, v = coords_to_raw(x, y, playable, raw.shape[1], raw.shape[0])
    return map_coordinates(raw.astype(np.float64), [v, u], order=order, mode="nearest")


def sample_grid(grid, x, y, order=1):
    u, v = coords_to_raw(x, y, [0.0, 0.0, float(MAP_SIZE), float(MAP_SIZE)], grid.shape[1], grid.shape[0])
    return map_coordinates(grid.astype(np.float64), [v, u], order=order, mode="nearest")


def slope_percent_from_elevation(elev, pixel_scale_m):
    gy, gx = np.gradient(elev.astype(np.float64), pixel_scale_m)
    return np.hypot(gx, gy) * 100.0


def find_export_files(source):
    source = os.path.abspath(source)
    if not os.path.isdir(source):
        raise FileNotFoundError("Carto export directory not found: %s" % source)
    tif_dir = os.path.join(source, "GeoTIFF")
    if not os.path.isdir(tif_dir):
        tif_dir = source
    geo_dir = os.path.join(source, "GeoJSON")
    if not os.path.isdir(geo_dir):
        geo_dir = source

    def pick(suffix):
        candidates = []
        for name in sorted(os.listdir(tif_dir)):
            stem, ext = os.path.splitext(name)
            if ext.lower() not in (".tif", ".tiff"):
                continue
            low = stem.lower()
            if "world" in low:
                continue
            if low.endswith(suffix):
                candidates.append(os.path.join(tif_dir, name))
        if len(candidates) != 1:
            raise ValueError("expected exactly one Carto *%s.tif in %s, found %d" % (suffix, tif_dir, len(candidates)))
        return candidates[0]

    elevation = pick("_elevation")
    depth = pick("_depth")
    geojson = [
        os.path.join(geo_dir, name)
        for name in sorted(os.listdir(geo_dir))
        if name.lower().endswith(".json")
    ]
    if not geojson:
        raise ValueError("no Carto GeoJSON files found in %s" % geo_dir)
    omitted = [
        name
        for name in sorted(os.listdir(tif_dir))
        if name.lower().endswith((".tif", ".tiff")) and "world" in os.path.splitext(name)[0].lower()
    ]
    return elevation, depth, geojson, omitted


def copy_if_changed(src, dst):
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if os.path.exists(dst) and sha256_file(src) == sha256_file(dst):
        return False
    tmp = dst + ".tmp"
    shutil.copy2(src, tmp)
    os.replace(tmp, dst)
    return True


def _water_mask_iou(depth_raw, playable, master_path):
    if not os.path.exists(master_path):
        return None
    x0, y0, x1, y1 = [int(round(v)) for v in playable]
    if x1 <= x0 or y1 <= y0:
        return None
    base = np.array(Image.open(master_path).convert("RGB")).astype(np.int16)
    play = base[y0:y1, x0:x1]
    base_water = (play[:, :, 2] > play[:, :, 0] + 8) & (play[:, :, 0] < 45) & (play[:, :, 1] < 76)
    mask = depth_raw > 0
    resized = np.array(
        Image.fromarray((mask * 255).astype("uint8")).resize(
            (x1 - x0, y1 - y0), Image.Resampling.NEAREST
        )
    ) > 127
    inter = np.logical_and(resized, base_water).sum()
    union = np.logical_or(resized, base_water).sum()
    return float(inter / union) if union else None


def _hillshade_from_elevation(elevation, pixel_scale_m):
    gy, gx = np.gradient(elevation.astype(np.float64), pixel_scale_m)
    light = np.array([-0.5, -0.5, math.sqrt(0.5)], dtype=np.float64)
    normal_dot = (-gx) * light[0] + (-gy) * light[1] + light[2]
    shade = normal_dot / np.sqrt(1.0 + gx * gx + gy * gy)
    return np.clip(shade, 0.0, 1.0) * 255.0


def build_derived(elev, elev_info, depth, depth_info, playable):
    elev_float = elev.astype(np.float64)
    if elev_info.get("noData") is not None:
        bad = elev == elev_info["noData"]
        if bad.any():
            elev_float = elev_float.copy()
            elev_float[bad] = np.nan

    elev1600, inside = project_grid(elev_float, playable, order=1, fill=np.nan)
    valid = inside & np.isfinite(elev1600)
    if not valid.any():
        raise ValueError("terrain registration produced no valid elevation samples")

    emin = float(np.nanmin(elev1600[valid]))
    emax = float(np.nanmax(elev1600[valid]))
    offset = 0.0
    if emin < 0:
        offset = float(math.ceil(-emin))
    stored = np.full((MAP_SIZE, MAP_SIZE), 65535, dtype=np.uint16)
    vals = np.rint(elev1600[valid] + offset).astype(np.int64)
    vals = np.clip(vals, 0, 65534)
    stored[valid] = vals.astype(np.uint16)

    slope_raw = slope_percent_from_elevation(elev_float, elev_info.get("pixelScaleM") or 3.5)
    slope1600, _ = project_grid(slope_raw, playable, order=1, fill=0.0)
    slope8 = np.clip(np.rint(slope1600), 0, 255).astype(np.uint8)

    hill_raw = _hillshade_from_elevation(elev_float, elev_info.get("pixelScaleM") or 3.5)
    hill1600, _ = project_grid(hill_raw, playable, order=1, fill=0.0)
    hill8 = np.clip(np.rint(hill1600), 0, 255).astype(np.uint8)

    depth1600, _ = project_grid(depth.astype(np.float64), playable, order=0, fill=0.0)
    depth_clean = np.where(depth1600 > 0, depth1600, 0.0)
    depth8 = np.clip(np.rint(depth_clean), 0, 255).astype(np.uint8)

    z = np.where(valid, elev1600, np.nan)
    contour_levels = []
    contour_features = []
    max_level = math.floor(emax / CONTOUR_INTERVAL_M) * CONTOUR_INTERVAL_M
    import contourpy

    generator = contourpy.contour_generator(z=z)
    level = CONTOUR_INTERVAL_M
    while level <= max_level + 1e-9:
        lines = generator.lines(float(level))
        if lines:
            contour_levels.append(float(level))
            for line in lines:
                if len(line) < 2:
                    continue
                coords = [(float(x), float(y)) for x, y in line]
                geom = LineString(coords).simplify(0.35, preserve_topology=False)
                if geom.is_empty or geom.geom_type != "LineString":
                    continue
                simplified = [[round(float(x), 2), round(float(y), 2)] for x, y in geom.coords]
                if len(simplified) < 2:
                    continue
                contour_features.append({
                    "type": "Feature",
                    "properties": {"elevationM": float(level)},
                    "geometry": {"type": "LineString", "coordinates": simplified},
                })
        level += CONTOUR_INTERVAL_M
    contours = {"type": "FeatureCollection", "features": contour_features}

    water_pixels = int((depth > 0).sum())
    depth_res = depth_info.get("pixelScaleM") or 7.0
    stats = {
        "elevationMinM": round(emin, 2),
        "elevationMaxM": round(emax, 2),
        "elevationStoredOffsetM": offset,
        "waterAreaKm2": round(water_pixels * depth_res * depth_res / 1_000_000.0, 2),
        "contourFeatureCount": len(contour_features),
        "contourLevels": contour_levels,
    }
    return {
        "elevation": stored,
        "slope": slope8,
        "hillshade": hill8,
        "waterDepth": depth8,
        "contours": contours,
        "levels": contour_levels,
        "stats": stats,
    }


def _save_png(path, array):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp.png"
    Image.fromarray(array).save(tmp, format="PNG")
    os.replace(tmp, path)


def _derived_paths():
    return {
        "elevation": os.path.join(TERRAIN_DIR, "elevation-1600.png"),
        "slope": os.path.join(TERRAIN_DIR, "slope-1600.png"),
        "hillshade": os.path.join(TERRAIN_DIR, "hillshade-1600.png"),
        "waterDepth": os.path.join(TERRAIN_DIR, "water-depth-1600.png"),
        "contours": os.path.join(TERRAIN_DIR, "contours-1600.geojson"),
    }


def _write_derived(derived, paths):
    _save_png(paths["elevation"], derived["elevation"])
    _save_png(paths["slope"], derived["slope"])
    _save_png(paths["hillshade"], derived["hillshade"])
    _save_png(paths["waterDepth"], derived["waterDepth"])
    write_json_atomic(paths["contours"], derived["contours"], indent=None)


def _derived_meta(paths, derived, elevation_offset):
    def entry(path, **extra):
        item = {
            "path": rel(path),
            "sha256": sha256_file(path),
            "width": MAP_SIZE,
            "height": MAP_SIZE,
        }
        item.update(extra)
        return item

    levels = derived["levels"]
    return {
        "elevation": entry(
            paths["elevation"],
            encoding="uint16 PNG",
            units="m",
            offsetM=elevation_offset,
            noData=65535,
        ),
        "slope": entry(
            paths["slope"],
            encoding="uint8 PNG",
            units="percent",
            note="clipped to 0-255 percent for display; audits use the raw elevation",
        ),
        "hillshade": entry(
            paths["hillshade"],
            encoding="uint8 PNG",
            note="NW-hillshade for visual review",
        ),
        "waterDepth": entry(
            paths["waterDepth"],
            encoding="uint8 PNG",
            units="m",
            note="0 = land; rounded metres; audits use the raw Depth GeoTIFF",
        ),
        "contours": {
            "path": rel(paths["contours"]),
            "sha256": sha256_file(paths["contours"]),
            "format": "GeoJSON",
            "intervalM": CONTOUR_INTERVAL_M,
            "featureCount": len(derived["contours"]["features"]),
            "levelsM": levels,
        },
    }


def _write_map_meta_apply(terrain_meta, dataset, run_build):
    if not os.path.exists(MAP_META_PATH):
        raise FileNotFoundError("content/map.json missing; import the base map first")
    backup_dir = os.path.join(
        PLAN_DIR, "terrain-imports", datetime.now().strftime("%Y%m%d-%H%M%S") + "-" + dataset
    )
    os.makedirs(backup_dir, exist_ok=True)
    old_text = open(MAP_META_PATH, "r", encoding="utf-8").read()
    shutil.copy2(MAP_META_PATH, os.path.join(backup_dir, "map.json"))
    old_meta = json.loads(old_text)
    old_meta["terrain"] = terrain_meta
    write_json_atomic(MAP_META_PATH, old_meta)

    validate = [sys.executable, os.path.join(BASE_DIR, "tools", "validate.py")]
    result = subprocess.run(validate, cwd=BASE_DIR, text=True, capture_output=True, encoding="utf-8")
    if result.returncode != 0:
        write_text_atomic(MAP_META_PATH, old_text)
        print(result.stdout or "")
        print(result.stderr or "")
        print("[FAIL] terrain metadata failed validation; restored content/map.json")
        return 1
    print("[OK] terrain metadata passed content validation")
    if run_build:
        build = [sys.executable, os.path.join(BASE_DIR, "tools", "build.py")]
        result = subprocess.run(build, cwd=BASE_DIR, text=True, capture_output=True, encoding="utf-8")
        print(result.stdout or "")
        if result.returncode != 0:
            print(result.stderr or "")
            write_text_atomic(MAP_META_PATH, old_text)
            subprocess.run(build, cwd=BASE_DIR, text=True, capture_output=True, encoding="utf-8")
            print("[FAIL] build.py failed after terrain import; restored content/map.json")
            return 1
    return 0


def cmd_import(args):
    source = os.path.abspath(args.source or DEFAULT_CARTO_SOURCE)
    elev_path, depth_path, geo_paths, omitted = find_export_files(source)
    elev, elev_info = read_raster(elev_path)
    depth, depth_info = read_raster(depth_path)
    playable = load_playable_rect()
    if len(playable) != 4:
        print("[ERROR] strategy.meta.canvas.playableRect must have 4 values")
        return 2
    print("[terrain] source:    %s" % source)
    print("[terrain] elevation: %s (%dx%d, %s m/px)" % (
        os.path.basename(elev_path), elev_info["width"], elev_info["height"], elev_info["pixelScaleM"]))
    print("[terrain] depth:     %s (%dx%d, %s m/px)" % (
        os.path.basename(depth_path), depth_info["width"], depth_info["height"], depth_info["pixelScaleM"]))
    print("[terrain] geojson:   %d files" % len(geo_paths))
    if elev_info.get("epsg") or depth_info.get("epsg"):
        print("[terrain] crs:       %s" % (elev_info.get("epsg") or depth_info.get("epsg")))

    derived = build_derived(elev, elev_info, depth, depth_info, playable)
    iou = _water_mask_iou(depth, playable, MAP_MASTER)
    stats = derived["stats"]
    print("[terrain] elevation range: %s..%s m | water: %s km2 | contours: %d lines" % (
        stats["elevationMinM"], stats["elevationMaxM"], stats["waterAreaKm2"], stats["contourFeatureCount"]))
    print("[terrain] registration: playableRect=%s, rotation=0, waterMaskIoU=%s" % (
        playable, "n/a" if iou is None else round(iou, 4)))

    if not args.apply:
        print("[dry-run] no files changed. Re-run with --apply to write terrain assets and content/map.json.")
        return 0

    dataset = args.dataset or ("carto-" + datetime.fromtimestamp(os.path.getmtime(elev_path)).strftime("%Y%m%d"))
    raw_dst = os.path.join(RAW_DIR, dataset)
    os.makedirs(raw_dst, exist_ok=True)
    copied = 0
    raw_hashes = {}
    for src in [elev_path, depth_path] + geo_paths:
        dst = os.path.join(raw_dst, os.path.basename(src))
        if copy_if_changed(src, dst):
            copied += 1
        raw_hashes[rel(dst)] = sha256_file(dst)
    print("[terrain] raw archive: %s (%d files, %d updated)" % (rel(raw_dst), len(raw_hashes), copied))

    paths = _derived_paths()
    os.makedirs(TERRAIN_DIR, exist_ok=True)
    _write_derived(derived, paths)
    print("[terrain] derived: %s" % ", ".join(os.path.basename(p) for p in paths.values()))

    terrain_meta = {
        "version": 1,
        "dataset": dataset,
        "generatedAt": now_iso(),
        "generatedBy": "tools/terrain.py",
        "source": "Carto (Cities: Skylines II)",
        "exportedAt": mtime_iso(elev_path),
        "crs": elev_info.get("epsg") or depth_info.get("epsg"),
        "elevationDatum": "relative to in-game origin; not sea level",
        "notes": "Raw GeoTIFFs are uncompressed Int16 strips; terrain is a reference layer, not the sole truth. Planned earthworks may intentionally override natural relief.",
        "registration": {
            "frame": "map-pixel-1600",
            "canvas": [MAP_SIZE, MAP_SIZE],
            "playableRect": playable,
            "rotationDeg": 0,
            "method": "Carto playable raster mapped to playableRect; bilinear elevation, nearest depth; map pixel centres at +0.5",
            "waterMaskIoU": None if iou is None else round(iou, 4),
        },
        "raw": {
            "dir": rel(raw_dst),
            "files": raw_hashes,
            "elevation": {
                "path": rel(os.path.join(raw_dst, os.path.basename(elev_path))),
                "width": elev_info["width"],
                "height": elev_info["height"],
                "pixelScaleM": elev_info["pixelScaleM"],
                "bits": elev_info["bits"],
                "sampleFormat": elev_info["dtype"],
                "noData": elev_info["noData"],
            },
            "depth": {
                "path": rel(os.path.join(raw_dst, os.path.basename(depth_path))),
                "width": depth_info["width"],
                "height": depth_info["height"],
                "pixelScaleM": depth_info["pixelScaleM"],
                "bits": depth_info["bits"],
                "sampleFormat": depth_info["dtype"],
                "noData": depth_info["noData"],
            },
            "omittedWorldFiles": omitted,
        },
        "derived": _derived_meta(paths, derived, stats["elevationStoredOffsetM"]),
        "stats": stats,
    }
    print("[terrain] dataset: %s" % dataset)
    return _write_map_meta_apply(terrain_meta, dataset, args.build)


def load_terrain_meta():
    if not os.path.exists(MAP_META_PATH):
        raise FileNotFoundError("content/map.json missing")
    meta = load_json(MAP_META_PATH)
    terrain = meta.get("terrain")
    if not terrain:
        raise ValueError("content/map.json has no terrain block; run tools/terrain.py import --apply")
    return meta, terrain


def _raw_paths_from_meta(terrain):
    return (
        os.path.join(BASE_DIR, terrain["raw"]["elevation"]["path"]),
        os.path.join(BASE_DIR, terrain["raw"]["depth"]["path"]),
    )


def cmd_status(args):
    try:
        _meta, terrain = load_terrain_meta()
    except Exception as exc:
        print("[ERROR] " + str(exc))
        return 1
    derived = terrain.get("derived", {})
    missing = []
    for key, item in derived.items():
        if not isinstance(item, dict):
            continue
        path = item.get("path")
        if path and not os.path.exists(os.path.join(BASE_DIR, path)):
            missing.append(path)
    payload = {
        "dataset": terrain.get("dataset"),
        "crs": terrain.get("crs"),
        "exportedAt": terrain.get("exportedAt"),
        "registration": terrain.get("registration"),
        "stats": terrain.get("stats"),
        "derived": {k: (v.get("path") if isinstance(v, dict) else v) for k, v in derived.items()},
        "rawFileCount": len(terrain.get("raw", {}).get("files", {})),
        "missingDerived": missing,
    }
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print("dataset:      %s" % payload["dataset"])
        print("crs:          %s" % payload["crs"])
        print("registration: %s" % json.dumps(payload["registration"], ensure_ascii=False))
        print("stats:        %s" % json.dumps(payload["stats"], ensure_ascii=False))
        print("raw files:    %d" % payload["rawFileCount"])
        print("derived:      %d files%s" % (len(derived), "" if not missing else " (MISSING: %s)" % ", ".join(missing)))
        if args.verbose:
            for key, value in payload["derived"].items():
                print("  %-12s %s" % (key, value))
    return 0 if not missing else 1


def cmd_sample(args):
    try:
        _meta, terrain = load_terrain_meta()
    except Exception as exc:
        print("[ERROR] " + str(exc))
        return 1
    elev_path, depth_path = _raw_paths_from_meta(terrain)
    elev, elev_info = read_raster(elev_path)
    depth, _depth_info = read_raster(depth_path)
    playable = terrain["registration"]["playableRect"]
    x = float(args.x)
    y = float(args.y)
    elev_v = float(sample_raster(elev, playable, [x], [y])[0])
    slope_raw = slope_percent_from_elevation(elev, elev_info.get("pixelScaleM") or 3.5)
    slope_pct = float(sample_raster(slope_raw, playable, [x], [y])[0])
    depth_v = float(sample_raster(depth, playable, [x], [y], order=0)[0])
    payload = {
        "x": x,
        "y": y,
        "elevationM": round(elev_v, 2),
        "slopePct": round(slope_pct, 2),
        "slopeDeg": round(math.degrees(math.atan(slope_pct / 100.0)), 2),
        "waterDepthM": round(max(depth_v, 0.0), 2),
        "water": bool(depth_v > 0),
    }
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print("(%s, %s): elevation=%s m | slope=%s%% (%s deg) | water=%s%s" % (
            payload["x"], payload["y"], payload["elevationM"], payload["slopePct"], payload["slopeDeg"],
            payload["water"], "" if not payload["water"] else " (%s m deep)" % payload["waterDepthM"]))
    return 0


def parse_phases(value):
    text = str(value or DEFAULT_PHASES).strip()
    phases = set()
    for part in text.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            start, end = int(a), int(b)
            if start > end:
                start, end = end, start
            phases.update(range(start, end + 1))
        else:
            phases.add(int(part))
    phases = sorted(p for p in phases if 1 <= p <= 5)
    if not phases:
        raise ValueError("no valid phases in %r (use 1-3 or 1,2,3)" % value)
    return phases


def _polyline_samples(coords, step_px=5.0):
    if len(coords) < 2:
        return []
    segs = []
    total = 0.0
    for i in range(len(coords) - 1):
        ax, ay = coords[i]
        bx, by = coords[i + 1]
        length = math.hypot(bx - ax, by - ay)
        if length <= 0:
            continue
        segs.append((ax, ay, bx, by, length))
        total += length
    if not segs:
        return []
    step = min(step_px, total)
    targets = []
    t = 0.0
    while t < total - 1e-9:
        targets.append(t)
        t += step
    targets.append(total)
    points = []
    for target in targets:
        acc = 0.0
        for ax, ay, bx, by, length in segs:
            if acc + length >= target - 1e-9:
                f = (target - acc) / length
                points.append((ax + (bx - ax) * f, ay + (by - ay) * f))
                break
            acc += length
    return points


def _max_grade_pct(elev, playable, coords, scale_m=10.05, step_px=5.0):
    points = _polyline_samples(coords, step_px)
    if len(points) < 2:
        return 0.0
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    zs = sample_raster(elev, playable, xs, ys)
    max_grade = 0.0
    for i in range(len(points) - 1):
        run = math.hypot((xs[i + 1] - xs[i]) * scale_m, (ys[i + 1] - ys[i]) * scale_m)
        if run <= 1e-6:
            continue
        grade = abs(zs[i + 1] - zs[i]) / run * 100.0
        if grade > max_grade:
            max_grade = grade
    return float(max_grade)


def _block_slope_stats(block, slope1600):
    coords = block.get("coords") or []
    if len(coords) < 3:
        return None
    xs = [p[0] for p in coords]
    ys = [p[1] for p in coords]
    minx = max(0, int(math.floor(min(xs))))
    maxx = min(MAP_SIZE - 1, int(math.ceil(max(xs))))
    miny = max(0, int(math.floor(min(ys))))
    maxy = min(MAP_SIZE - 1, int(math.ceil(max(ys))))
    if maxx < minx or maxy < miny:
        return None
    if (maxx - minx + 1) * (maxy - miny + 1) > 400000:
        return None
    im = Image.new("1", (maxx - minx + 1, maxy - miny + 1), 0)
    ImageDraw.Draw(im).polygon([(x - minx, y - miny) for x, y in coords], fill=1)
    mask = np.array(im, dtype=bool)
    vals = slope1600[miny : maxy + 1, minx : maxx + 1][mask]
    if vals.size == 0:
        return None
    return {
        "meanPct": round(float(vals.mean()), 1),
        "p95Pct": round(float(np.percentile(vals, 95)), 1),
        "maxPct": round(float(vals.max()), 1),
        "samples": int(vals.size),
    }


def _format_audit_text(report):
    lines = []
    lines.append("Terrain audit | phases P%s | dataset %s" % (
        ",P".join(str(p) for p in report["phases"]), report["dataset"]))
    lines.append("Note: terrain is a reference, not the sole truth; flattening, terraces and earthworks can make these advisories intentional.")
    lines.append("")
    roads = report["roads"]
    lines.append("Roads: checked %d ground-level roads (%d bridge/tunnel/elevated skipped)" % (
        roads["checked"], roads["skipped"]))
    for sub, item in roads["bySubType"].items():
        if not item["checked"]:
            continue
        lines.append("  %-14s checked %3d | over %4.1f%%: %2d | max %5.1f%% | e.g. %s" % (
            sub, item["checked"], item["limitPct"], item["overLimit"], item["maxGradePct"],
            ", ".join("%s %.1f%%" % (e["id"], e["maxGradePct"]) for e in item["examples"][:2]) or "-"))
    lines.append("  total over-limit advisories: %d" % roads["overLimit"])
    lines.append("")
    blocks = report["blocks"]
    lines.append("Zoning blocks: %d checked | mean slope > %.0f%%: %d | p95 > %.0f%%: %d | median mean slope %.1f%%" % (
        blocks["checked"], BLOCK_MEAN_SLOPE_LIMIT_PCT, blocks["meanOverLimit"],
        BLOCK_P95_SLOPE_LIMIT_PCT, blocks["p95OverLimit"], blocks["medianMeanSlopePct"]))
    if blocks["examples"]:
        lines.append("  steepest blocks:")
        for item in blocks["examples"][:6]:
            lines.append("    %-28s P%s mean %.1f%% p95 %.1f%% max %.1f%%" % (
                item["id"], item["phase"], item["meanPct"], item["p95Pct"], item["maxPct"]))
    lines.append("")
    facilities = report["facilities"]
    lines.append("Facilities: %d checked | slope > %.1f%% (~10 deg): %d" % (
        facilities["checked"], FACILITY_SLOPE_LIMIT_PCT, facilities["overLimit"]))
    if facilities["examples"]:
        lines.append("  steepest points:")
        for item in facilities["examples"][:6]:
            lines.append("    %-28s P%s %5.1f%%" % (item["id"], item["phase"], item["slopePct"]))
    return LF.join(lines)


def cmd_audit(args):
    try:
        _meta, terrain = load_terrain_meta()
        phases = parse_phases(args.phases)
    except Exception as exc:
        print("[ERROR] " + str(exc))
        return 1
    elev_path, _depth_path = _raw_paths_from_meta(terrain)
    elev, elev_info = read_raster(elev_path)
    playable = terrain["registration"]["playableRect"]

    traffic = content_store.load_dataset(CONTENT_DIR, "traffic")
    zoning = content_store.load_dataset(CONTENT_DIR, "zoning")

    slope_raw = slope_percent_from_elevation(elev, elev_info.get("pixelScaleM") or 3.5)
    slope1600, _ = project_grid(slope_raw, playable, order=1, fill=0.0)

    road_by_sub = {}
    skipped = 0
    checked_roads = 0
    for feature in traffic.get("features", []):
        if feature.get("category") != "road" or feature.get("phase") not in phases:
            continue
        sub = feature.get("subType")
        if sub not in ROAD_GRADE_LIMITS_PCT:
            continue
        item = road_by_sub.setdefault(sub, {
            "checked": 0,
            "overLimit": 0,
            "maxGradePct": 0.0,
            "limitPct": ROAD_GRADE_LIMITS_PCT[sub],
            "examples": [],
        })
        if feature.get("style") in ("bridge", "tunnel", "elevated"):
            skipped += 1
            continue
        coords = feature.get("coords") or []
        if len(coords) < 2:
            continue
        item["checked"] += 1
        checked_roads += 1
        grade = _max_grade_pct(elev, playable, coords)
        item["maxGradePct"] = round(max(item["maxGradePct"], grade), 1)
        if grade > item["limitPct"]:
            item["overLimit"] += 1
            item["examples"].append({
                "id": feature.get("id"),
                "name": feature.get("name"),
                "phase": feature.get("phase"),
                "maxGradePct": round(grade, 1),
            })
    for item in road_by_sub.values():
        item["examples"].sort(key=lambda x: x["maxGradePct"], reverse=True)
        item["examples"] = item["examples"][:8]
    roads = {
        "checked": checked_roads,
        "skipped": skipped,
        "overLimit": sum(item["overLimit"] for item in road_by_sub.values()),
        "bySubType": road_by_sub,
    }

    block_rows = []
    for block in zoning.get("blocks", []):
        if block.get("phase") not in phases:
            continue
        stats = _block_slope_stats(block, slope1600)
        if not stats:
            continue
        block_rows.append({
            "id": block.get("id"),
            "name": block.get("name"),
            "phase": block.get("phase"),
            "meanPct": stats["meanPct"],
            "p95Pct": stats["p95Pct"],
            "maxPct": stats["maxPct"],
            "samples": stats["samples"],
        })
    means = [row["meanPct"] for row in block_rows]
    blocks = {
        "checked": len(block_rows),
        "meanOverLimit": sum(1 for row in block_rows if row["meanPct"] > BLOCK_MEAN_SLOPE_LIMIT_PCT),
        "p95OverLimit": sum(1 for row in block_rows if row["p95Pct"] > BLOCK_P95_SLOPE_LIMIT_PCT),
        "medianMeanSlopePct": round(float(np.median(means)), 1) if means else 0.0,
        "examples": sorted(block_rows, key=lambda row: row["meanPct"], reverse=True)[:10],
    }

    facility_rows = []
    for facility in zoning.get("facilities", []):
        if facility.get("phase") not in phases:
            continue
        coords = facility.get("coords") or []
        if not coords:
            continue
        x, y = coords[0][:2]
        slope_pct = float(sample_grid(slope1600, [x], [y])[0])
        facility_rows.append({
            "id": facility.get("id"),
            "name": facility.get("name"),
            "phase": facility.get("phase"),
            "layer": facility.get("layer"),
            "slopePct": round(slope_pct, 1),
        })
    facilities = {
        "checked": len(facility_rows),
        "overLimit": sum(1 for row in facility_rows if row["slopePct"] > FACILITY_SLOPE_LIMIT_PCT),
        "examples": sorted(facility_rows, key=lambda row: row["slopePct"], reverse=True)[:10],
    }

    report = {
        "dataset": terrain.get("dataset"),
        "phases": phases,
        "checkedAt": now_iso(),
        "advisory": True,
        "note": "Terrain is a reference layer, not the sole truth. Planned flattening, terraces and other earthworks can intentionally override natural relief; treat these as review prompts, not validation errors.",
        "roads": roads,
        "blocks": blocks,
        "facilities": facilities,
    }
    text = json.dumps(report, ensure_ascii=False, indent=2) if args.json else _format_audit_text(report)
    if args.out:
        write_text_atomic(os.path.abspath(args.out), text + LF)
        print("[terrain] audit written to %s" % args.out)
    print(text)
    return 0


_DERIVED_CACHE = None


def load_derived_rasters():
    """Load 1600x1600 derived elevation (m), slope (%), and water-depth (m) grids."""
    global _DERIVED_CACHE
    if _DERIVED_CACHE is not None:
        return _DERIVED_CACHE
    _meta, terrain = load_terrain_meta()
    derived = terrain.get("derived") or {}
    offset = float((terrain.get("stats") or {}).get("elevationStoredOffsetM") or 0.0)
    elev_path = os.path.join(BASE_DIR, derived["elevation"]["path"])
    slope_path = os.path.join(BASE_DIR, derived["slope"]["path"])
    depth_path = os.path.join(BASE_DIR, derived["waterDepth"]["path"])
    elev_raw = np.array(Image.open(elev_path), dtype=np.float32)
    valid = elev_raw < 65534.5
    elev_m = np.where(valid, elev_raw - offset, np.nan)
    slope_pct = np.array(Image.open(slope_path), dtype=np.float32)
    depth_m = np.array(Image.open(depth_path), dtype=np.float32)
    _DERIVED_CACHE = {
        "terrain": terrain,
        "playable": terrain["registration"]["playableRect"],
        "elev1600": elev_m,
        "valid1600": valid,
        "slope1600": slope_pct,
        "depth1600": depth_m,
    }
    return _DERIVED_CACHE


def summarize_neighborhood_terrain(x, y, radius_px=80.0):
    """Summarize elevation, slope distribution, dominant aspect, and contour trend inside a circle."""
    cache = load_derived_rasters()
    elev = cache["elev1600"]
    valid = cache["valid1600"]
    slope = cache["slope1600"]
    depth = cache["depth1600"]

    cx = float(x)
    cy = float(y)
    r = max(4.0, float(radius_px))
    x0 = max(0, int(math.floor(cx - r)))
    x1 = min(MAP_SIZE - 1, int(math.ceil(cx + r)))
    y0 = max(0, int(math.floor(cy - r)))
    y1 = min(MAP_SIZE - 1, int(math.ceil(cy + r)))
    if x1 <= x0 or y1 <= y0:
        return None

    yy, xx = np.ogrid[y0 : y1 + 1, x0 : x1 + 1]
    in_circle = (xx - cx) ** 2 + (yy - cy) ** 2 <= r * r
    v_sub = valid[y0 : y1 + 1, x0 : x1 + 1] & in_circle
    total = int(v_sub.sum())
    if total == 0:
        return None

    d_sub = depth[y0 : y1 + 1, x0 : x1 + 1]
    water_mask = v_sub & (d_sub > 0)
    land_mask = v_sub & (d_sub <= 0)
    land_count = int(land_mask.sum())
    water_pct = round(int(water_mask.sum()) / total * 100.0, 1)

    if land_count == 0:
        return {
            "radiusPx": round(r, 1),
            "landSamples": 0,
            "waterPct": water_pct,
        }

    e_sub = elev[y0 : y1 + 1, x0 : x1 + 1]
    s_sub = slope[y0 : y1 + 1, x0 : x1 + 1]
    e_land = e_sub[land_mask]
    s_land = s_sub[land_mask]

    # Dominant aspect from mean elevation gradient on land
    gy, gx = np.gradient(np.where(land_mask, e_sub, float(np.nanmedian(e_land))))
    mgx = float(np.mean(gx[land_mask]))
    mgy = float(np.mean(gy[land_mask]))
    grad_mag = math.hypot(mgx, mgy)
    if grad_mag < 0.05:
        aspect = "flat"
        contour_trend = "flat"
    else:
        # Downhill direction: (-mgx, -mgy) in map coords (+x=E, +y=S)
        angle_deg = (math.degrees(math.atan2(mgx, -mgy)) + 180.0) % 360.0
        dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]
        idx = int((angle_deg + 22.5) // 45.0) % 8
        aspect = dirs[idx]
        trends = ["E-W", "NW-SE", "N-S", "NE-SW", "E-W", "NW-SE", "N-S", "NE-SW"]
        contour_trend = trends[idx]

    emin = float(np.min(e_land))
    emax = float(np.max(e_land))
    return {
        "radiusPx": round(r, 1),
        "landSamples": land_count,
        "waterPct": water_pct,
        "elevMinM": round(emin, 1),
        "elevMedianM": round(float(np.median(e_land)), 1),
        "elevMaxM": round(emax, 1),
        "reliefM": round(emax - emin, 1),
        "slopeMeanPct": round(float(np.mean(s_land)), 1),
        "slopeP95Pct": round(float(np.percentile(s_land, 95)), 1),
        "slopeOver12Pct": round(float((s_land > 12.0).mean() * 100.0), 1),
        "slopeOver20Pct": round(float((s_land > 20.0).mean() * 100.0), 1),
        "dominantAspect": aspect,
        "contourTrend": contour_trend,
    }


def _parse_coords_arg(text):
    pts = []
    for token in str(text or "").split(";"):
        token = token.strip()
        if not token:
            continue
        parts = token.split(",")
        if len(parts) != 2:
            raise ValueError("invalid coordinate pair %r (expected x,y)" % token)
        pts.append([float(parts[0]), float(parts[1])])
    if len(pts) < 2:
        raise ValueError("need at least 2 coordinate pairs")
    return pts


def profile_polyline(coords, sub_type="road_collector", step_m=40.0, scale_m=10.05):
    """Sample elevation, grade%, over-limit spans, and earthwork estimate along a polyline."""
    _meta, terrain = load_terrain_meta()
    elev_path, depth_path = _raw_paths_from_meta(terrain)
    elev, _elev_info = read_raster(elev_path)
    depth, _depth_info = read_raster(depth_path)
    playable = terrain["registration"]["playableRect"]

    step_px = max(1.0, float(step_m) / scale_m)
    points = _polyline_samples(coords, step_px=step_px)
    if len(points) < 2:
        raise ValueError("polyline has fewer than 2 distinct points")

    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    zs = [float(v) for v in sample_raster(elev, playable, xs, ys)]
    ds = [max(0.0, float(v)) for v in sample_raster(depth, playable, xs, ys, order=0)]

    limit_pct = float(ROAD_GRADE_LIMITS_PCT.get(sub_type, 9.0))
    stations = [0.0]
    seg_grades = []
    samples = []
    water_segments = 0

    for i in range(len(points)):
        if i > 0:
            run_m = math.hypot((xs[i] - xs[i - 1]) * scale_m, (ys[i] - ys[i - 1]) * scale_m)
            stations.append(stations[-1] + run_m)
            grade = (abs(zs[i] - zs[i - 1]) / run_m * 100.0) if run_m > 1e-6 else 0.0
            seg_grades.append(grade)
            if ds[i] > 0 or ds[i - 1] > 0:
                water_segments += 1
        else:
            grade = 0.0
        samples.append({
            "stationM": round(stations[i], 1),
            "x": round(xs[i], 2),
            "y": round(ys[i], 2),
            "elevationM": round(zs[i], 2),
            "gradePct": round(grade, 2),
            "waterDepthM": round(ds[i], 2),
        })

    total_len_m = stations[-1]
    over_spans = []
    cur = None
    for i, g in enumerate(seg_grades):
        if g > limit_pct:
            if cur is None:
                cur = {
                    "startStationM": round(stations[i], 1),
                    "endStationM": round(stations[i + 1], 1),
                    "startCoord": [round(xs[i], 1), round(ys[i], 1)],
                    "endCoord": [round(xs[i + 1], 1), round(ys[i + 1], 1)],
                    "maxGradePct": round(g, 1),
                }
            else:
                cur["endStationM"] = round(stations[i + 1], 1)
                cur["endCoord"] = [round(xs[i + 1], 1), round(ys[i + 1], 1)]
                cur["maxGradePct"] = round(max(cur["maxGradePct"], g), 1)
        else:
            if cur is not None:
                over_spans.append(cur)
                cur = None
    if cur is not None:
        over_spans.append(cur)

    # Straight-grade baseline earthwork (cut/fill) estimate
    if total_len_m > 1e-6:
        z0, z1 = zs[0], zs[-1]
        diffs = [abs(zs[i] - (z0 + (z1 - z0) * (stations[i] / total_len_m))) for i in range(len(zs))]
        mean_earthwork = float(np.mean(diffs))
        max_earthwork = float(np.max(diffs))
    else:
        mean_earthwork = 0.0
        max_earthwork = 0.0

    max_grade = max(seg_grades) if seg_grades else 0.0
    p95_grade = float(np.percentile(seg_grades, 95)) if seg_grades else 0.0
    return {
        "subType": sub_type,
        "limitPct": limit_pct,
        "lengthM": round(total_len_m, 1),
        "startElevM": round(zs[0], 2),
        "endElevM": round(zs[-1], 2),
        "elevDeltaM": round(zs[-1] - zs[0], 2),
        "minElevM": round(min(zs), 2),
        "maxElevM": round(max(zs), 2),
        "maxGradePct": round(max_grade, 2),
        "p95GradePct": round(p95_grade, 2),
        "overLimit": bool(max_grade > limit_pct),
        "overLimitSpans": over_spans,
        "waterSegments": water_segments,
        "earthworkBaseline": {
            "meanDepthM": round(mean_earthwork, 2),
            "maxDepthM": round(max_earthwork, 2),
        },
        "samples": samples,
    }


def _format_profile_text(report, label=""):
    lines = []
    head = "Terrain profile%s | subType=%s (limit %.1f%%)" % (
        (" · " + label) if label else "", report["subType"], report["limitPct"]
    )
    lines.append(head)
    lines.append("length=%.1fm | elev %.1fm -> %.1fm (delta %+.1fm, range %.1f..%.1fm)" % (
        report["lengthM"], report["startElevM"], report["endElevM"], report["elevDeltaM"],
        report["minElevM"], report["maxElevM"],
    ))
    lines.append("grade: max=%.1f%% | p95=%.1f%% | overLimit=%s | waterSegs=%d" % (
        report["maxGradePct"], report["p95GradePct"], report["overLimit"], report["waterSegments"],
    ))
    ew = report["earthworkBaseline"]
    lines.append("straight-grade earthwork: mean=%.1fm | max=%.1fm" % (ew["meanDepthM"], ew["maxDepthM"]))
    if report["overLimitSpans"]:
        lines.append("over-limit spans (%d):" % len(report["overLimitSpans"]))
        for sp in report["overLimitSpans"][:10]:
            lines.append("  %.0fm..%.0fm max=%.1f%% %s -> %s" % (
                sp["startStationM"], sp["endStationM"], sp["maxGradePct"], sp["startCoord"], sp["endCoord"]
            ))
    return LF.join(lines)


def cmd_profile(args):
    label = ""
    sub_type = args.sub_type or "road_collector"
    if args.id:
        traffic = content_store.load_dataset(CONTENT_DIR, "traffic")
        feat = next((f for f in traffic.get("features") or [] if f.get("id") == args.id), None)
        if feat is None:
            print("[ERROR] road id not found: %s" % args.id)
            return 1
        coords = feat.get("coords") or []
        sub_type = args.sub_type or feat.get("subType") or "road_collector"
        label = "%s (%s)" % (feat.get("id"), feat.get("name") or "")
    elif args.coords:
        try:
            coords = _parse_coords_arg(args.coords)
        except ValueError as exc:
            print("[ERROR] " + str(exc))
            return 2
    else:
        print("[ERROR] specify either --id or --coords")
        return 2

    try:
        report = profile_polyline(coords, sub_type=sub_type, step_m=args.step_m)
    except Exception as exc:
        print("[ERROR] " + str(exc))
        return 1

    if args.id:
        report["id"] = args.id
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(_format_profile_text(report, label=label))
    return 0


def _build_forbidden_mask(x0, y0, x1, y1):
    strategy = content_store.load_dataset(CONTENT_DIR, "strategy")
    y, x = np.ogrid[y0:y1 + 1, x0:x1 + 1]
    # Half a cell diagonal also covers diagonal steps across a boundary.
    return contains_xy(protected_land(strategy).buffer(0.71), x, y)


def _build_shoulder_mask(x0, y0, x1, y1):
    """Advisory twin-hill shoulder cells; never a hard routing ban."""
    y, x = np.ogrid[y0:y1 + 1, x0:x1 + 1]
    return contains_xy(twin_hills_shoulder().buffer(0.71), x, y)


def _astar_segment(start_xy, end_xy, elev, depth, valid, playable, max_slope_pct, allow_bridge=False):
    px0, py0, px1, py1 = [int(round(v)) for v in playable]
    sx, sy = int(round(start_xy[0])), int(round(start_xy[1]))
    gx, gy = int(round(end_xy[0])), int(round(end_xy[1]))
    dist_px = math.hypot(gx - sx, gy - sy)
    pad = int(max(80, min(260, dist_px * 0.45)))

    x0 = max(px0, min(sx, gx) - pad)
    x1 = min(px1, max(sx, gx) + pad)
    y0 = max(py0, min(sy, gy) - pad)
    y1 = min(py1, max(sy, gy) + pad)
    if not (x0 <= sx <= x1 and y0 <= sy <= y1 and x0 <= gx <= x1 and y0 <= gy <= y1):
        raise ValueError("start or end point outside playableRect")

    forbid = _build_forbidden_mask(x0, y0, x1, y1)
    shoulder = _build_shoulder_mask(x0, y0, x1, y1)
    e_sub = elev[y0 : y1 + 1, x0 : x1 + 1]
    d_sub = depth[y0 : y1 + 1, x0 : x1 + 1]
    v_sub = valid[y0 : y1 + 1, x0 : x1 + 1]

    w = x1 - x0 + 1
    h = y1 - y0 + 1
    ssx, ssy = sx - x0, sy - y0
    ggx, ggy = gx - x0, gy - y0

    if forbid[ssy, ssx] or forbid[ggy, ggx]:
        raise ValueError("waypoint inside or too close to ECO / twin-hill protection")
    if not allow_bridge and (d_sub[ssy, ssx] > 0 or d_sub[ggy, ggx] > 0):
        raise ValueError("waypoint in water (check coordinates or use --allow-bridge)")

    scale_m = 10.05
    neighbors = (
        (-1, 0, scale_m), (1, 0, scale_m), (0, -1, scale_m), (0, 1, scale_m),
        (-1, -1, scale_m * 1.41421356), (1, -1, scale_m * 1.41421356),
        (-1, 1, scale_m * 1.41421356), (1, 1, scale_m * 1.41421356),
    )

    inf = float("inf")
    g_score = np.full((h, w), inf, dtype=np.float64)
    parent = np.full((h, w), -1, dtype=np.int32)
    closed = np.zeros((h, w), dtype=bool)

    g_score[ssy, ssx] = 0.0
    heap = [(math.hypot(ggx - ssx, ggy - ssy) * scale_m, 0.0, ssx, ssy)]
    lim = max(1.0, float(max_slope_pct))

    found = False
    while heap:
        _f, cur_g, cx, cy = heapq.heappop(heap)
        if closed[cy, cx]:
            continue
        closed[cy, cx] = True
        if cx == ggx and cy == ggy:
            found = True
            break
        cz = float(e_sub[cy, cx])
        if math.isnan(cz):
            continue
        for dx, dy, step_m in neighbors:
            nx, ny = cx + dx, cy + dy
            if nx < 0 or nx >= w or ny < 0 or ny >= h or closed[ny, nx]:
                continue
            if not v_sub[ny, nx] or forbid[ny, nx]:
                continue
            in_water = d_sub[ny, nx] > 0
            if in_water and not allow_bridge:
                continue
            nz = float(e_sub[ny, nx])
            if math.isnan(nz):
                continue
            grade = abs(nz - cz) / step_m * 100.0
            ratio = grade / lim
            mult = 1.0 + 0.15 * ratio * ratio
            if grade > lim:
                over = (grade - lim) / lim
                mult += 12.0 * over * over + 3.0 * over
            if in_water:
                mult *= 2.5
            if shoulder[ny, nx]:
                # Cautious routing preference only: the shoulder stays passable.
                mult *= 1.35
            cand = cur_g + step_m * mult
            if cand < g_score[ny, nx]:
                g_score[ny, nx] = cand
                parent[ny, nx] = cy * w + cx
                h_est = math.hypot(ggx - nx, ggy - ny) * scale_m
                heapq.heappush(heap, (cand + h_est, cand, nx, ny))

    if not found:
        raise RuntimeError("no feasible terrain route found (try --allow-bridge or check constraints)")

    path = []
    cur = ggy * w + ggx
    start_idx = ssy * w + ssx
    while cur != -1:
        py_i, px_i = divmod(cur, w)
        path.append((float(px_i + x0), float(py_i + y0)))
        if cur == start_idx:
            break
        cur = int(parent[py_i, px_i])
    path.reverse()
    return path


def route_terrain(start_xy, end_xy, via_pts=None, sub_type="road_collector", max_slope_pct=None, allow_bridge=False):
    """Compute a contour-following, grade-constrained candidate polyline between waypoints."""
    cache = load_derived_rasters()
    elev = cache["elev1600"]
    depth = cache["depth1600"]
    valid = cache["valid1600"]
    playable = cache["playable"]

    limit = float(max_slope_pct) if max_slope_pct is not None else float(ROAD_GRADE_LIMITS_PCT.get(sub_type, 9.0))
    waypoints = [start_xy] + list(via_pts or []) + [end_xy]

    protected = protected_land(content_store.load_dataset(CONTENT_DIR, "strategy"))
    coords = []
    for start, end in zip(waypoints, waypoints[1:]):
        seg = _astar_segment(start, end, elev, depth, valid, playable, limit, allow_bridge=allow_bridge)
        if len(seg) < 2:
            raise ValueError("waypoints must occupy distinct raster cells")
        seg[0], seg[-1] = [tuple(round(float(v), 1) for v in pt) for pt in (start, end)]
        raw = LineString(seg)
        # Simplification can cut straight across the inside of a protected bend.
        for tolerance in (1.8, 0.5, 0):
            line = raw.simplify(tolerance, preserve_topology=False)
            if line.intersects(protected):
                continue
            if not allow_bridge:
                pts = np.array([line.interpolate(d).coords[0] for d in np.arange(0, line.length, 0.25)])
                if np.any(sample_grid(depth, pts[:, 0], pts[:, 1], order=0) > 0):
                    continue
            coords.extend([list(pt) for pt in line.coords][1 if coords else 0:])
            break
        else:
            raise ValueError("route would cross protected land or water, adjust waypoints")

    prof = profile_polyline(coords, sub_type=sub_type, step_m=40.0)
    direct = profile_polyline([coords[0], coords[-1]], sub_type=sub_type, step_m=40.0)
    shoulder_overlap_px = LineString(coords).intersection(twin_hills_shoulder()).length
    advisories = []
    if shoulder_overlap_px > 0:
        advisories.append(
            "route touches the twin-hill shoulder for %.1f px; review siting (advisory only)"
            % shoulder_overlap_px
        )
    return {
        "subType": sub_type,
        "maxSlopeTargetPct": limit,
        "allowBridge": bool(allow_bridge),
        "waypoints": [[round(float(p[0]), 1), round(float(p[1]), 1)] for p in waypoints],
        "coords": coords,
        "pointCount": len(coords),
        "shoulderOverlapPx": round(float(shoulder_overlap_px), 2),
        "advisories": advisories,
        "profile": {k: v for k, v in prof.items() if k != "samples"},
        "directBaseline": {
            "lengthM": direct["lengthM"],
            "maxGradePct": direct["maxGradePct"],
            "p95GradePct": direct["p95GradePct"],
        },
    }


def cmd_route(args):
    try:
        sp = [float(v) for v in args.start.split(",")]
        ep = [float(v) for v in args.end.split(",")]
        if len(sp) != 2 or len(ep) != 2:
            raise ValueError("--from and --to must be x,y")
        via = []
        if args.via:
            for tok in args.via.split(";"):
                tok = tok.strip()
                if not tok:
                    continue
                parts = [float(v) for v in tok.split(",")]
                if len(parts) != 2:
                    raise ValueError("invalid --via pair %r" % tok)
                via.append(parts)
        result = route_terrain(
            sp, ep, via_pts=via, sub_type=args.sub_type,
            max_slope_pct=args.max_slope, allow_bridge=args.allow_bridge,
        )
    except Exception as exc:
        print("[ERROR] " + str(exc))
        return 1

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        p = result["profile"]
        d = result["directBaseline"]
        print("Terrain route | subType=%s | target<=%.1f%% | points=%d" % (
            result["subType"], result["maxSlopeTargetPct"], result["pointCount"]
        ))
        print("routed: length=%.1fm | maxGrade=%.1f%% | p95=%.1f%% | overLimit=%s" % (
            p["lengthM"], p["maxGradePct"], p["p95GradePct"], p["overLimit"]
        ))
        print("direct: length=%.1fm | maxGrade=%.1f%% | p95=%.1f%%" % (
            d["lengthM"], d["maxGradePct"], d["p95GradePct"]
        ))
        for note in result.get("advisories", []):
            print("advisory: " + note)
        print("coords: %s" % json.dumps(result["coords"]))
    return 0


def main():
    parser = argparse.ArgumentParser(description="Terrain import / registration / audits")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("import", help="import Carto Elevation/Depth/GeoJSON exports and register them")
    p.add_argument("--source", default=DEFAULT_CARTO_SOURCE, help="Carto export root (GeoTIFF/ + GeoJSON/)")
    p.add_argument("--dataset", help="raw dataset id under assets/terrain/raw (default carto-YYYYMMDD)")
    p.add_argument("--apply", action="store_true", help="write raw/derived assets and content/map.json terrain metadata")
    p.add_argument("--build", action="store_true", help="after --apply, run tools/build.py")
    p.set_defaults(func=cmd_import)

    p = sub.add_parser("status", help="show the registered terrain dataset")
    p.add_argument("--json", action="store_true")
    p.add_argument("--verbose", action="store_true")
    p.set_defaults(func=cmd_status)

    p = sub.add_parser("sample", help="sample elevation / slope / water depth at a map pixel")
    p.add_argument("--x", type=float, required=True)
    p.add_argument("--y", type=float, required=True)
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_sample)

    p = sub.add_parser("audit", help="advisory P1-P3 (default) terrain audit of roads/blocks/facilities")
    p.add_argument("--phases", default=DEFAULT_PHASES, help="phases, e.g. 1-3 (default) or 1,2,3; use 4-5 later")
    p.add_argument("--json", action="store_true")
    p.add_argument("--out", help="also write the report to this path")
    p.set_defaults(func=cmd_audit)

    p = sub.add_parser("profile", help="elevation and grade profile along a road ID or polyline")
    p.add_argument("--id", help="existing traffic road feature id")
    p.add_argument("--coords", help="semicolon-separated x,y pairs, e.g. '600,820;650,840'")
    p.add_argument("--sub-type", dest="sub_type", help="road subType for grade limit (default road_collector)")
    p.add_argument("--step-m", dest="step_m", type=float, default=40.0, help="sampling interval in meters")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_profile)

    p = sub.add_parser("route", help="contour-following, slope-constrained candidate road centerline")
    p.add_argument("--from", dest="start", required=True, help="start coordinate x,y")
    p.add_argument("--to", dest="end", required=True, help="end coordinate x,y")
    p.add_argument("--via", help="optional semicolon-separated waypoints x,y;...")
    p.add_argument("--sub-type", dest="sub_type", default="road_collector")
    p.add_argument("--max-slope", dest="max_slope", type=float, help="target max slope %% (default by subType)")
    p.add_argument("--allow-bridge", dest="allow_bridge", action="store_true", help="allow crossing water with bridge penalty")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_route)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
