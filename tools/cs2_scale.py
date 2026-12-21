#!/usr/bin/env python3
"""CS2 real-world scale, road right-of-way widths, and 6-cell zoning envelope helpers.

Calibrated against Cities: Skylines II 8m grid and local Carto Network_Boundary
measurements (see docs/WORKBENCH_V2_PRD.md).
"""
import math

from shapely.geometry import LineString, Polygon
from shapely.ops import unary_union
from shapely.strtree import STRtree

METERS_PER_PX = 10.05
CELL_M = 8.0
ZONING_DEPTH_CELLS = 6
ZONING_DEPTH_M = CELL_M * ZONING_DEPTH_CELLS  # 48.0 m
MIN_SHALLOW_DEPTH_CELLS = 3.0
MIN_SHALLOW_DEPTH_M = CELL_M * MIN_SHALLOW_DEPTH_CELLS  # 24.0 m

WIDTH_MIN_M = 2.0
WIDTH_MAX_M = 80.0

DEFAULT_ROAD_WIDTH_M = {
    "road_highway": 32.0,
    "road_express": 29.0,
    "road_arterial": 40.0,
    "road_collector": 32.0,
    "road_local": 16.0,
    "road_greenway": 6.0,
}

ROAD_WIDTH_SUBTYPES = set(DEFAULT_ROAD_WIDTH_M.keys())
ZONABLE_SUBTYPES_ALL = {"road_collector", "road_local"}
ZONABLE_SUBTYPES_ARTERIAL = {"road_arterial"}

EXEMPT_ENVELOPE_ZONES = {
    "park_civic",
    "civic_site",
    "transport_site",
    "protection_green",
    "ind_mfg",
    "ind_spec",
}

ARTERIAL_FRONTAGE_ZONES = {
    "com_low",
    "com_high",
    "off_low",
    "off_high",
    "res_mix",
    "civic_site",
    "park_civic",
}

ROW_OVERLAP_MIN_PCT = 10.0
ROW_OVERLAP_MIN_M2 = 150.0
UNCOVERED_CORE_MIN_PCT = 35.0
UNCOVERED_CORE_MIN_M2 = 2500.0


def meters_to_px(meters):
    return float(meters) / METERS_PER_PX


def px_to_meters(px):
    return float(px) * METERS_PER_PX


def meters_to_cells(meters):
    return float(meters) / CELL_M


def px_to_cells(px):
    return px_to_meters(px) / CELL_M


def area_px2_to_m2(area_px2):
    return float(area_px2) * (METERS_PER_PX * METERS_PER_PX)


def road_width_m(feature):
    """Return (width_m, source) where source is 'override', 'default', or 'none'."""
    if not isinstance(feature, dict):
        return 0.0, "none"
    sub = feature.get("subType")
    if sub not in DEFAULT_ROAD_WIDTH_M:
        return 0.0, "none"
    raw = feature.get("widthM")
    if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw > 0:
        return float(raw), "override"
    return float(DEFAULT_ROAD_WIDTH_M[sub]), "default"


def _dedupe_ring(ring):
    if not ring:
        return []
    out = []
    for pt in ring:
        if not isinstance(pt, (list, tuple)) or len(pt) < 2:
            continue
        p = (float(pt[0]), float(pt[1]))
        if not out or (abs(p[0] - out[-1][0]) > 1e-6 or abs(p[1] - out[-1][1]) > 1e-6):
            out.append(p)
    if len(out) >= 2 and abs(out[0][0] - out[-1][0]) <= 1e-6 and abs(out[0][1] - out[-1][1]) <= 1e-6:
        out.pop()
    return out


def block_polygon(block):
    ring = _dedupe_ring(block.get("coords") or [])
    if len(ring) < 3:
        return None
    poly = Polygon(ring)
    if not poly.is_valid:
        poly = poly.buffer(0)
    if poly.is_empty or poly.area <= 1e-9:
        return None
    return poly


def road_linestring(feature):
    coords = feature.get("coords") or []
    pts = []
    for pt in coords:
        if not isinstance(pt, (list, tuple)) or len(pt) < 2:
            continue
        p = (float(pt[0]), float(pt[1]))
        if not pts or (abs(p[0] - pts[-1][0]) > 1e-6 or abs(p[1] - pts[-1][1]) > 1e-6):
            pts.append(p)
    if len(pts) < 2:
        return None
    return LineString(pts)


def build_road_scale_index(traffic, phase=5):
    """Build spatial indices for real road ROW buffers and 6-cell zoning envelopes."""
    row_geoms = []
    env_local_geoms = []
    env_arterial_geoms = []
    zoning_depth_px = meters_to_px(ZONING_DEPTH_M)

    for f in traffic.get("features") or []:
        if (f.get("phase") or 1) > phase:
            continue
        retire = f.get("retirePhase")
        if retire is not None and retire <= phase:
            continue
        width_m, src = road_width_m(f)
        if src == "none" or width_m <= 0:
            continue
        line = road_linestring(f)
        if line is None:
            continue
        half_px = meters_to_px(width_m * 0.5)
        row_buf = line.buffer(half_px, cap_style=2, join_style=2, resolution=4)
        if not row_buf.is_empty:
            row_geoms.append(row_buf)
        sub = f.get("subType")
        if sub in ZONABLE_SUBTYPES_ALL:
            env = line.buffer(half_px + zoning_depth_px, cap_style=2, join_style=2, resolution=4)
            if not env.is_empty:
                env_local_geoms.append(env)
        elif sub in ZONABLE_SUBTYPES_ARTERIAL:
            env = line.buffer(half_px + zoning_depth_px, cap_style=2, join_style=2, resolution=4)
            if not env.is_empty:
                env_arterial_geoms.append(env)

    return {
        "phase": phase,
        "row_geoms": row_geoms,
        "row_tree": STRtree(row_geoms) if row_geoms else None,
        "env_local_geoms": env_local_geoms,
        "env_local_tree": STRtree(env_local_geoms) if env_local_geoms else None,
        "env_arterial_geoms": env_arterial_geoms,
        "env_arterial_tree": STRtree(env_arterial_geoms) if env_arterial_geoms else None,
    }


def _query_union(tree, geoms, target_geom):
    if tree is None or not geoms:
        return None
    hits = tree.query(target_geom)
    if len(hits) == 0:
        return None
    parts = [geoms[int(i)] for i in hits]
    if len(parts) == 1:
        return parts[0]
    return unary_union(parts)


def estimate_effective_depth_m(geom):
    """Estimate minor-axis depth (m) of a polygon in map pixels."""
    if geom is None or geom.is_empty or geom.area <= 1e-9:
        return 0.0
    area = geom.area
    perim = geom.length
    if perim <= 1e-9:
        return 0.0
    disc = perim * perim - 16.0 * area
    if disc >= 0.0:
        width_px = (perim - math.sqrt(disc)) / 4.0
    else:
        width_px = 2.0 * math.sqrt(area / math.pi)
    return px_to_meters(max(0.0, width_px))


def analyze_block_scale(block, road_index):
    """Compute real-ROW overlap, net depth, and 6-cell envelope coverage for a zoning block."""
    poly = block_polygon(block)
    if poly is None:
        return None
    gross_area_px2 = poly.area
    gross_area_m2 = area_px2_to_m2(gross_area_px2)
    ztype = block.get("zoneType") or ""
    exempt = ztype in EXEMPT_ENVELOPE_ZONES

    row_local = _query_union(road_index["row_tree"], road_index["row_geoms"], poly)
    if row_local is not None:
        overlap_geom = poly.intersection(row_local)
        overlap_px2 = overlap_geom.area if not overlap_geom.is_empty else 0.0
        net_geom = poly.difference(row_local)
    else:
        overlap_px2 = 0.0
        net_geom = poly

    net_px2 = net_geom.area if not net_geom.is_empty else 0.0
    overlap_m2 = area_px2_to_m2(overlap_px2)
    net_m2 = area_px2_to_m2(net_px2)
    overlap_pct = (overlap_px2 / gross_area_px2 * 100.0) if gross_area_px2 > 0 else 0.0

    # Envelope coverage on net buildable area
    env_parts = []
    loc_env = _query_union(road_index["env_local_tree"], road_index["env_local_geoms"], poly)
    if loc_env is not None:
        env_parts.append(loc_env)
    if ztype in ARTERIAL_FRONTAGE_ZONES:
        art_env = _query_union(road_index["env_arterial_tree"], road_index["env_arterial_geoms"], poly)
        if art_env is not None:
            env_parts.append(art_env)

    if env_parts and net_px2 > 1e-9:
        env_union = env_parts[0] if len(env_parts) == 1 else unary_union(env_parts)
        covered_geom = net_geom.intersection(env_union)
        covered_px2 = covered_geom.area if not covered_geom.is_empty else 0.0
    else:
        covered_px2 = 0.0

    uncovered_px2 = max(0.0, net_px2 - covered_px2)
    covered_pct = (covered_px2 / net_px2 * 100.0) if net_px2 > 1e-9 else 0.0
    uncovered_pct = (uncovered_px2 / net_px2 * 100.0) if net_px2 > 1e-9 else 0.0
    uncovered_m2 = area_px2_to_m2(uncovered_px2)

    depth_m = estimate_effective_depth_m(net_geom)
    depth_cells = meters_to_cells(depth_m)

    return {
        "grossAreaM2": round(gross_area_m2, 1),
        "rowOverlapAreaM2": round(overlap_m2, 1),
        "rowOverlapPct": round(overlap_pct, 1),
        "netAreaM2": round(net_m2, 1),
        "effectiveDepthM": round(depth_m, 1),
        "effectiveDepthCells": round(depth_cells, 2),
        "envelopeCoveredPct": round(covered_pct, 1),
        "uncoveredCoreAreaM2": round(uncovered_m2, 1),
        "uncoveredCorePct": round(uncovered_pct, 1),
        "exempt": exempt,
    }


def audit_scale_blocks(traffic, zoning, phases=None):
    """Non-blocking soft scale audit for zoning blocks against real CS2 road widths and 6-cell envelopes."""
    max_phase = max(phases) if phases else 5
    road_index = build_road_scale_index(traffic, phase=max_phase)
    findings = []

    for b in zoning.get("blocks") or []:
        b_phase = b.get("phase") or 1
        if phases is not None and b_phase not in phases:
            continue
        metrics = analyze_block_scale(b, road_index)
        if metrics is None:
            continue
        bid = b.get("id") or ""
        bname = b.get("name") or ""
        ztype = b.get("zoneType") or ""

        if metrics["rowOverlapPct"] >= ROW_OVERLAP_MIN_PCT and metrics["rowOverlapAreaM2"] >= ROW_OVERLAP_MIN_M2:
            findings.append({
                "kind": "block_road_overlap",
                "dataset": "zoning",
                "id": bid,
                "name": bname,
                "phase": b_phase,
                "zoneType": ztype,
                "detail": "overlap %.1f%% (%.0f m2) with real road ROW" % (
                    metrics["rowOverlapPct"], metrics["rowOverlapAreaM2"]
                ),
                "metrics": metrics,
            })

        if metrics["exempt"]:
            continue

        if metrics["netAreaM2"] > 0 and metrics["effectiveDepthCells"] < MIN_SHALLOW_DEPTH_CELLS:
            findings.append({
                "kind": "block_too_shallow",
                "dataset": "zoning",
                "id": bid,
                "name": bname,
                "phase": b_phase,
                "zoneType": ztype,
                "detail": "net depth %.1fm (%.1f cells < %.0f cells)" % (
                    metrics["effectiveDepthM"], metrics["effectiveDepthCells"], MIN_SHALLOW_DEPTH_CELLS
                ),
                "metrics": metrics,
            })

        if (
            metrics["uncoveredCorePct"] >= UNCOVERED_CORE_MIN_PCT
            and metrics["uncoveredCoreAreaM2"] >= UNCOVERED_CORE_MIN_M2
        ):
            findings.append({
                "kind": "block_uncovered_core",
                "dataset": "zoning",
                "id": bid,
                "name": bname,
                "phase": b_phase,
                "zoneType": ztype,
                "detail": "uncovered core %.1f%% (%.0f m2) outside 6-cell (48m) road envelope" % (
                    metrics["uncoveredCorePct"], metrics["uncoveredCoreAreaM2"]
                ),
                "metrics": metrics,
            })

    return findings


def district_envelope_summary(strategy, traffic, zoning, district_id, phase=5):
    """Summarize real road ROW, 6-cell envelope coverage, and block scale stats inside one district."""
    import district_geometry
    district_shape = district_geometry.district_shape

    target = None
    for f in strategy.get("features") or []:
        if f.get("layer") == "circles" and f.get("id") == district_id:
            target = f
            break
    if target is None:
        raise KeyError("district not found: %s" % district_id)

    d_geom = district_shape(target)
    road_index = build_road_scale_index(traffic, phase=phase)

    row_in = _query_union(road_index["row_tree"], road_index["row_geoms"], d_geom)
    row_area_m2 = area_px2_to_m2(d_geom.intersection(row_in).area) if row_in is not None else 0.0

    env_parts = []
    loc_env = _query_union(road_index["env_local_tree"], road_index["env_local_geoms"], d_geom)
    if loc_env is not None:
        env_parts.append(loc_env)
    art_env = _query_union(road_index["env_arterial_tree"], road_index["env_arterial_geoms"], d_geom)
    if art_env is not None:
        env_parts.append(art_env)

    if env_parts:
        env_union = env_parts[0] if len(env_parts) == 1 else unary_union(env_parts)
        net_env = d_geom.intersection(env_union)
        if row_in is not None:
            net_env = net_env.difference(row_in)
        env_area_m2 = area_px2_to_m2(net_env.area)
    else:
        env_area_m2 = 0.0

    block_rows = []
    overlap_cnt = 0
    shallow_cnt = 0
    uncovered_cnt = 0
    for b in zoning.get("blocks") or []:
        if (b.get("phase") or 1) > phase:
            continue
        poly = block_polygon(b)
        if poly is None or not d_geom.intersects(poly.representative_point()):
            continue
        m = analyze_block_scale(b, road_index)
        if m is None:
            continue
        flags = []
        if m["rowOverlapPct"] >= ROW_OVERLAP_MIN_PCT and m["rowOverlapAreaM2"] >= ROW_OVERLAP_MIN_M2:
            overlap_cnt += 1
            flags.append("row_overlap")
        if not m["exempt"]:
            if m["netAreaM2"] > 0 and m["effectiveDepthCells"] < MIN_SHALLOW_DEPTH_CELLS:
                shallow_cnt += 1
                flags.append("too_shallow")
            if m["uncoveredCorePct"] >= UNCOVERED_CORE_MIN_PCT and m["uncoveredCoreAreaM2"] >= UNCOVERED_CORE_MIN_M2:
                uncovered_cnt += 1
                flags.append("uncovered_core")
        block_rows.append({
            "id": b.get("id"),
            "name": b.get("name"),
            "zoneType": b.get("zoneType"),
            "phase": b.get("phase"),
            "flags": flags,
            **m,
        })

    block_rows.sort(key=lambda r: (0 if r["flags"] else 1, -r["rowOverlapPct"], -r["uncoveredCorePct"], r["id"] or ""))

    return {
        "district": {
            "id": target.get("id"),
            "name": target.get("name"),
            "phase": phase,
            "areaM2": round(area_px2_to_m2(d_geom.area), 1),
        },
        "scale": {
            "metersPerPx": METERS_PER_PX,
            "cellM": CELL_M,
            "zoningDepthCells": ZONING_DEPTH_CELLS,
            "zoningDepthM": ZONING_DEPTH_M,
            "defaultRoadWidthM": dict(DEFAULT_ROAD_WIDTH_M),
        },
        "summary": {
            "roadRowAreaM2": round(row_area_m2, 1),
            "zoningEnvelope6CellM2": round(env_area_m2, 1),
            "blockCount": len(block_rows),
            "overlapBlocks": overlap_cnt,
            "shallowBlocks": shallow_cnt,
            "uncoveredCoreBlocks": uncovered_cnt,
        },
        "blocks": block_rows,
    }
