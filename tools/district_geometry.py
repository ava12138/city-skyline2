"""Shared geometry for administrative districts and the approved twin hills.

The twin-hill boundary is the approved polygon set in data/twin-hills.json.
`core` is hard-protected; `shoulder` is an outer advisory buffer for cautious
development. The file is read directly at runtime; nothing here depends on
`.plan/` scratch files.
"""

import json
import os

import numpy as np
from shapely import box, contains_xy, prepare, union_all
from shapely.geometry import MultiPolygon, Polygon, shape

_BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TWIN_HILLS_PATH = os.path.join(_BASE_DIR, "data", "twin-hills.json")
_TWIN_HILL_CACHE = {}


def polygon_rings(feature):
    """Yield [exterior, *holes] for every land component."""
    yield [feature["coords"], *feature.get("holes", [])]
    yield from feature.get("parts", [])


def district_shape(feature):
    return MultiPolygon([Polygon(outer, holes) for outer, *holes in polygon_rings(feature)])


def mask_shape(mask, bounds):
    """Vectorize true cells within bounds. Pixel (x, y) spans [x,x+1] × [y,y+1]."""
    x0, y0, x1, y1 = bounds
    edges = np.diff(np.pad(mask[y0:y1, x0:x1].astype(np.int8), ((0, 0), (1, 1))), axis=1)
    rows, starts = np.nonzero(edges == 1)
    _, ends = np.nonzero(edges == -1)
    return union_all(box(starts + x0, rows + y0, ends + x0, rows + y0 + 1))


def district_mask(feature, shape):
    """Sample complete geometry at pixel centers, including islands and lake holes."""
    y, x = np.ogrid[:shape[0], :shape[1]]
    geometry = district_shape(feature)
    prepare(geometry)
    return contains_xy(geometry, x + 0.5, y + 0.5)


def _twin_hill_rows(path=None):
    """Load and cache the approved twin-hill geometry from data/twin-hills.json."""
    full = os.path.abspath(path or TWIN_HILLS_PATH)
    try:
        mtime = os.stat(full).st_mtime_ns
    except OSError as exc:
        raise FileNotFoundError(
            "approved twin-hill geometry is missing: %s (core polygons are required; "
            "no circular fallback exists)" % full
        ) from exc
    key = (full, mtime)
    rows = _TWIN_HILL_CACHE.get(key)
    if rows is None:
        with open(full, "r", encoding="utf-8-sig") as handle:
            raw = json.load(handle)
        if not isinstance(raw, list) or not raw:
            raise ValueError("twin-hills geometry must be a non-empty list: %s" % full)
        rows = []
        for index, item in enumerate(raw):
            if not isinstance(item, dict) or "core" not in item or "shoulder" not in item:
                raise ValueError("twin-hills[%d]: missing core/shoulder geometry" % index)
            core = shape(item["core"])
            shoulder = shape(item["shoulder"])
            if core.is_empty or shoulder.is_empty or not core.is_valid or not shoulder.is_valid:
                raise ValueError("twin-hills[%d]: invalid core/shoulder geometry" % index)
            record = dict(item)
            record["core"] = core
            record["shoulder"] = shoulder
            rows.append(record)
        _TWIN_HILL_CACHE.clear()
        _TWIN_HILL_CACHE[key] = rows
    return rows


def load_twin_hills(path=None):
    """Return approved hills in source order, with shapely `core`/`shoulder`.

    Polygon interior rings (the shoulder holes) are kept by shapely.shape().
    Do not rebuild protection boundaries from exterior rings alone.
    """
    return [dict(row) for row in _twin_hill_rows(path)]


def twin_hills_core(path=None):
    """Union of the approved hard-protection cores (never the shoulder)."""
    return union_all([row["core"] for row in _twin_hill_rows(path)])


def twin_hills_shoulder(path=None):
    """Union of the approved outer shoulder buffer (advisory, not a hard ban)."""
    return union_all([row["shoulder"] for row in _twin_hill_rows(path)])


def geometry_mask(geometry, shape=(1600, 1600)):
    """Boolean pixel-centre mask for a shapely geometry; holes stay empty."""
    height, width = (int(shape[0]), int(shape[1]))
    y, x = np.ogrid[:height, :width]
    prepare(geometry)
    return contains_xy(geometry, x + 0.5, y + 0.5)


def twin_hills_mask(kind, shape=(1600, 1600), path=None):
    """Boolean pixel-centre mask for kind='core' or kind='shoulder'.

    Holes stay empty because the mask is evaluated against the full shapely
    geometry (exterior + interior rings), not an exterior-only ring.
    """
    if kind == "core":
        area = twin_hills_core(path)
    elif kind == "shoulder":
        area = twin_hills_shoulder(path)
    else:
        raise ValueError("twin_hills_mask kind must be 'core' or 'shoulder', got %r" % (kind,))
    return geometry_mask(area, shape)


def protected_land(strategy):
    """Hard-protected land: ECO red-line polygons plus the approved hill cores.

    The shoulder is deliberately not included: it is reported separately as an
    advisory (cautious-development) hint. Call twin_hills_shoulder() for it.
    """
    areas = [district_shape(f) for f in strategy["features"]
             if f.get("layer") == "eco" and f.get("type") == "polygon"]
    areas.append(twin_hills_core())
    return union_all(areas)
