"""Shared geometry for administrative districts on the master-map pixel grid."""

import numpy as np
from shapely import box, contains_xy, prepare, union_all
from shapely.geometry import MultiPolygon, Polygon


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
