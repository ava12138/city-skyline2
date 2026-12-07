"""Generate Xuantong City transit network (v3.8) from road network, zoning, and transit_spec.json."""

from __future__ import annotations

import argparse
import collections
import copy
import json
import math
import os
import re
import sys
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

import numpy as np
from PIL import Image
from shapely.geometry import Point, Polygon

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(BASE_DIR, "tools"))

from transit_geometry import (
    SURFACE_SUBTYPES,
    RoadGraph,
    dist,
    is_stop_eligible_road,
    load_roads,
    point_inside_block_near_road,
    point_seg_dist,
    poly_centroid,
)
import content_store

CONTENT_DIR = os.path.join(BASE_DIR, "content")
SPEC_PATH = os.path.join(BASE_DIR, "tools", "transit_spec.json")

TARGET_SPACING = {"brt": 80.0, "bus": 50.0, "micro": 35.0, "tram": 45.0}
SPEED_KMH = {"brt": 25.0, "bus": 18.0, "micro": 15.0, "tram": 22.0}

BRT_COLORS = ["#dc2626", "#ef4444", "#b91c1c", "#f43f5e"]
BUS_1XX_COLORS = ["#fb923c", "#f97316", "#fdba74"]
BUS_2XX_COLORS = ["#f59e0b", "#fbbf24", "#d97706"]
BUS_3XX_COLORS = ["#fb7185", "#f472b6", "#e879f9"]
MICRO_COLORS = ["#a3e635", "#84cc16", "#bef264"]

DEPOT_ZONE_TYPES = {"transport_site", "ind_mfg", "civic_site", "off_low", "com_low"}
STOP_SUFFIXES = [
    "预留",
    "快速公交站",
    "公交首末站",
    "公交电车换乘站",
    "公交电车停车场",
    "公交换乘站",
    "公交站",
    "电车换乘站",
    "电车站",
    "小巴站",
]


def load_json(path: str) -> Any:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def build_water_mask() -> np.ndarray:
    im = np.array(Image.open(os.path.join(BASE_DIR, "assets", "map-master.jpg")).convert("RGB"))
    r, g, b = im[:, :, 0].astype(int), im[:, :, 1].astype(int), im[:, :, 2].astype(int)
    return (b > r + 8) & (r < 45) & (g < 76)


def clean_facility_name(name: str) -> str:
    s = re.split(r"[（(]", name)[0].strip()
    changed = True
    while changed:
        changed = False
        for suf in STOP_SUFFIXES:
            if s.endswith(suf) and len(s) > len(suf):
                s = s[: -len(suf)].strip()
                changed = True
    return s


def road_base_name(road: Dict[str, Any]) -> str:
    s = re.split(r"[（(]", road.get("name", ""))[0].strip()
    return s


def resolve_waypoint(
    wp: Any,
    fac_by_id: Dict[str, Dict[str, Any]],
    pts_by_id: Dict[str, Dict[str, Any]],
    road_by_id: Dict[str, Dict[str, Any]],
) -> Tuple[Tuple[float, float], Optional[str]]:
    if isinstance(wp, (list, tuple)) and len(wp) == 2:
        return (float(wp[0]), float(wp[1])), None
    if isinstance(wp, str):
        if wp.startswith("F:"):
            fid = wp[2:]
            f = fac_by_id[fid]
            c = f["coords"][0]
            return (float(c[0]), float(c[1])), fid
        if wp.startswith("P:"):
            pid = wp[2:]
            p = pts_by_id[pid]
            c = p["coords"][0]
            return (float(c[0]), float(c[1])), None
        if wp.startswith("R:"):
            spec = wp[2:]
            rid, pos = spec.split("@")
            r = road_by_id[rid]
            c = r["coords"]
            if pos == "a":
                pt = c[0]
            elif pos == "b":
                pt = c[-1]
            elif pos == "m":
                pt = c[len(c) // 2]
            else:
                raise ValueError(f"Unknown @pos in {wp}")
            return (float(pt[0]), float(pt[1])), None
    raise ValueError(f"Invalid waypoint: {wp!r}")


def strip_old_transit(traffic: Dict[str, Any]) -> Dict[str, Any]:
    out = copy.deepcopy(traffic)
    kept = []
    for f in out["features"]:
        sub = f.get("subType")
        fid = f.get("id", "")
        if f.get("type") == "polyline" and sub in (
            "transit_brt",
            "transit_bus",
            "transit_microbus",
            "transit_metro",
            "rail_intercity",
            "rail_freight",
        ):
            continue
        if (
            fid == "TR_T1_S"
            or fid.startswith("TN_DEP_")
            or fid.startswith("TN_RAIL_DEP_")
            or fid.startswith("TN_FRT_DEP_")
            or fid.startswith("TN_TRAM_DEP_")
            or fid in ("TN_MET_DEP", "TN_MET_DEP_E")
        ):
            continue
        if sub == "water_ferry" and f.get("type") == "polyline":
            f.pop("stops", None)
        if fid == "TN_PR_N":
            f["name"] = "苍岭半山脚 P+R 换乘中心（微11–微12 接驳站）"
        if fid == "TN_EAST_HUB":
            f["name"] = "宣彤东站综合枢纽（宣铁S1/S3 + 1/3/4号线 + T4 + F2）"
        kept.append(f)
    out["features"] = kept
    return out


def update_top_level_meta(traffic: Dict[str, Any]) -> None:
    cats = []
    has_transit = False
    for c in traffic["categories"]:
        if c["id"] == "rail":
            cats.append({"id": "rail", "name": "🚆 国铁与货运铁路", "shortName": "国铁 · 货铁"})
        elif c["id"] == "transit":
            cats.append(c)
            has_transit = True
        else:
            cats.append(c)
    if not has_transit:
        # Insert transit right after rail
        idx = next((i + 1 for i, c in enumerate(cats) if c["id"] == "rail"), len(cats))
        cats.insert(
            idx,
            {
                "id": "transit",
                "name": "🚌 公共交通（地铁 · 电车 · BRT · 公交 · 微循环）",
                "shortName": "公共交通",
            },
        )
    traffic["categories"] = cats

    subs_by_id = {s["id"]: s for s in traffic["subTypes"]}
    subs_by_id["transit_metro"].update(
        {"category": "transit", "order": 9.8, "shortName": "地铁", "labelPriority": 70, "defaultVisible": True}
    )
    subs_by_id["transit_tram"].update(
        {"category": "transit", "order": 9.7, "shortName": "电车", "labelPriority": 70, "defaultVisible": True}
    )
    subs_by_id["transit_bus"].update(
        {
            "category": "transit",
            "name": "常规公交 101–399路 / 停保场与 P+R",
            "color": "#fb923c",
            "width": 2.2,
            "order": 9.4,
            "shortName": "常规公交",
            "labelPriority": 50,
            "defaultVisible": True,
        }
    )
    if "transit_brt" not in subs_by_id:
        subs_by_id["transit_brt"] = {
            "id": "transit_brt",
            "category": "transit",
            "name": "BRT 1–9路 快速公交（大道公交专用道 · 大站快线）",
            "color": "#ef4444",
            "width": 3.0,
            "order": 9.6,
            "shortName": "BRT",
            "labelPriority": 72,
            "defaultVisible": True,
        }
    if "transit_microbus" not in subs_by_id:
        subs_by_id["transit_microbus"] = {
            "id": "transit_microbus",
            "category": "transit",
            "name": "微1–微20路 社区微循环（普通道路 · 半山/社区接驳）",
            "color": "#a3e635",
            "width": 1.6,
            "order": 9.3,
            "shortName": "微循环",
            "labelPriority": 35,
            "defaultVisible": True,
        }
    ordered_ids = [
        "road_highway",
        "road_express",
        "road_arterial",
        "road_collector",
        "road_local",
        "road_interchange",
        "road_greenway",
        "rail_intercity",
        "rail_freight",
        "transit_metro",
        "transit_tram",
        "transit_brt",
        "transit_bus",
        "transit_microbus",
        "air_runway",
        "air_corridor",
        "water_cargo",
        "water_cruise",
        "water_ferry",
    ]
    traffic["subTypes"] = [subs_by_id[sid] for sid in ordered_ids if sid in subs_by_id]

    for f in traffic["features"]:
        if f.get("subType", "").startswith("transit_"):
            f["category"] = "transit"

    meta = traffic["meta"]
    meta["version"] = "3.9"
    meta["title"] = "宣彤市·路网与综合交通专精 v3.9（三横三纵快速路 · 国铁货铁重构与全方式车库成网）"
    bus_tip = "【全方式公共交通与车库闭环】国铁 S1/S2/S3 五向拉通边界、货铁北西南/东北双独立网零进主城；地铁 1–4号线配西津/东峡双车辆段与出入段线；电车 3 子网各配车库；8 BRT + 31 常规 + 20 微循环配 9 座停保场。"
    tips = [t for t in meta.get("noRebuildTips", []) if not t.startswith("【公交优先")]
    tips.append(bus_tip)
    meta["noRebuildTips"] = tips
    guide = meta.get("ui", {}).get("copy", {}).get("guide", [])
    if not any(isinstance(g, dict) and g.get("title") == "公交沿路成网。" for g in guide):
        guide.append(
            {
                "title": "公交沿路成网。",
                "body": "地铁/电车/BRT/常规公交/微循环按道路等级分工；点选任意线路可查看经由道路、配车间隔与有序站点。",
            }
        )


def build_depots(
    spec_depots: List[Dict[str, Any]],
    zoning: Dict[str, Any],
    roads: List[Dict[str, Any]],
    fac_by_id: Dict[str, Dict[str, Any]],
    default_sub: str = "transit_bus",
    default_cat: str = "transit",
    default_color: str = "#fb923c",
) -> List[Dict[str, Any]]:
    surface_roads = [r for r in roads if is_stop_eligible_road(r) and not r.get("deferred")]
    depots = []
    for d in spec_depots:
        tx, ty = d["target"]
        dphase = int(d["phase"])
        best_block = None
        best_score = 1e9
        for b in zoning["blocks"]:
            if b.get("zoneType") not in DEPOT_ZONE_TYPES or int(b["phase"]) > dphase:
                continue
            cx, cy = poly_centroid(b["coords"])
            cd = math.hypot(cx - tx, cy - ty)
            if cd > 100.0:
                continue
            poly = Polygon(b["coords"])
            if not poly.is_valid:
                poly = poly.buffer(0)
            ok_road = any(
                int(r["phase"]) <= dphase
                and any(poly.distance(Point(p[0], p[1])) <= 25.0 for p in r["coords"])
                for r in surface_roads
            )
            if not ok_road:
                continue
            prio = 0.0 if b.get("zoneType") == "transport_site" else 15.0
            score = cd + prio
            if score < best_score:
                best_score = score
                best_block = b
        if best_block is None:
            raise RuntimeError(f"No suitable zoning block within 100px for depot {d['id']} at {d['target']}")
        elig_roads = [r for r in surface_roads if int(r["phase"]) <= dphase]
        pt = point_inside_block_near_road(best_block["coords"], elig_roads, inset_px=3.0)
        item: Dict[str, Any] = {
            "id": d["id"],
            "name": d["name"],
            "shortName": d.get("shortName")
            or d["name"].replace("公交首末站暨停保场", "首末站").replace("公交停保场", "停保场").replace("公交电车停保场", "停保场"),
            "category": d.get("category", default_cat),
            "subType": d.get("subType", default_sub),
            "phase": dphase,
            "type": "point",
            "color": d.get("color", default_color),
            "notes": d["notes"],
            "coords": [[pt[0], pt[1]]],
            "deferred": False,
            "depot": True,
            "blockRef": best_block["id"],
        }
        if "facilityRef" in d:
            item["facilityRef"] = d["facilityRef"]
        depots.append(item)
    return depots


def build_rail_and_metro(
    t: Dict[str, Any],
    spec: Dict[str, Any],
    rail_depots: List[Dict[str, Any]],
    metro_depots: List[Dict[str, Any]],
) -> None:
    depot_coords = {d["id"]: d["coords"][0] for d in rail_depots + metro_depots}
    for r in spec.get("rail_lines", []):
        coords = r["coords"]
        total_px = sum(dist(coords[i], coords[i + 1]) for i in range(len(coords) - 1))
        feat: Dict[str, Any] = {
            "id": r["id"],
            "name": r["name"],
            "shortName": r.get("shortName", r["id"]),
            "category": "rail",
            "subType": r["subType"],
            "phase": int(r["phase"]),
            "type": "polyline",
            "color": r["color"],
            "style": r.get("style", "rail"),
            "notes": r["notes"],
            "coords": coords,
            "deferred": bool(r.get("deferred", False)),
            "depotRef": r["depotRef"],
            "lengthKm": round(total_px * 10.05 / 1000.0, 2),
        }
        if r.get("stations"):
            feat["stations"] = r["stations"]
        t["features"].append(feat)

    for m in spec.get("metro_lines", []):
        coords = [list(p) for p in m["coords"]]
        # Snap yard lead start to exact generated depot coordinate
        if m.get("isLead") and m["depotRef"] in depot_coords:
            coords[0] = list(depot_coords[m["depotRef"]])
        total_px = sum(dist(coords[i], coords[i + 1]) for i in range(len(coords) - 1))
        length_km = round(total_px * 10.05 / 1000.0, 2)
        feat = {
            "id": m["id"],
            "name": m["name"],
            "shortName": m.get("shortName", m["id"]),
            "category": "transit",
            "subType": "transit_metro",
            "phase": int(m["phase"]),
            "type": "polyline",
            "color": m["color"],
            "style": m.get("style", "tunnel"),
            "notes": m["notes"],
            "coords": coords,
            "deferred": bool(m.get("deferred", False)),
            "depotRef": m["depotRef"],
            "lengthKm": length_km,
        }
        if m.get("isLead"):
            feat["isLead"] = True
        else:
            hw = int(m.get("headwayMin", 4))
            loop = bool(m.get("loop", False))
            mult = 1 if loop else 2
            feat["headwayMin"] = hw
            feat["loop"] = loop
            feat["fleet"] = max(2, int(math.ceil((mult * length_km / 42.0 * 60.0 + 8.0) / hw)))
            feat["stations"] = m.get("stations", [])
        t["features"].append(feat)


def route_allowed_subtypes(route_class: str, express: bool = False) -> Set[str]:
    if route_class == "brt":
        return {"road_arterial", "road_collector", "road_express"}
    if route_class == "bus":
        base = {"road_arterial", "road_collector", "road_local"}
        if express:
            base |= {"road_express", "road_highway"}
        return base
    if route_class == "micro":
        return {"road_arterial", "road_collector", "road_local"}
    if route_class == "tram":
        return {"road_arterial", "road_collector"}
    raise ValueError(route_class)


def generate_stops(
    coords: List[Tuple[float, float]],
    edge_roads: List[Dict[str, Any]],
    cum_dists: List[float],
    forced_indices: Set[int],
    route_class: str,
    route_phase: int,
    roads: List[Dict[str, Any]],
    facilities: List[Dict[str, Any]],
    blocks: List[Dict[str, Any]],
    forbidden_terms: List[str],
) -> List[Dict[str, Any]]:
    spacing = TARGET_SPACING[route_class]
    # edge_roads[i] corresponds to segment coords[i] -> coords[i+1]
    def idx_eligible(idx: int) -> bool:
        if idx < len(edge_roads) and is_stop_eligible_road(edge_roads[idx]):
            return True
        if idx > 0 and is_stop_eligible_road(edge_roads[idx - 1]):
            return True
        return False

    def road_at_idx(idx: int) -> Dict[str, Any]:
        if idx < len(edge_roads) and is_stop_eligible_road(edge_roads[idx]):
            return edge_roads[idx]
        if idx > 0:
            return edge_roads[idx - 1]
        return edge_roads[0]

    # Pick forced vertices (if a forced vertex is on an express/bridge segment, snap to nearest eligible vertex)
    stop_indices: Set[int] = set()
    for fi in forced_indices:
        if idx_eligible(fi):
            stop_indices.add(fi)
        else:
            best_i = min(
                (i for i in range(len(coords)) if idx_eligible(i)),
                key=lambda i: abs(cum_dists[i] - cum_dists[fi]),
                default=None,
            )
            if best_i is not None:
                stop_indices.add(best_i)
    # Always ensure start and end eligible stops
    first_elig = next((i for i in range(len(coords)) if idx_eligible(i)), None)
    last_elig = next((i for i in range(len(coords) - 1, -1, -1) if idx_eligible(i)), None)
    if first_elig is not None:
        stop_indices.add(first_elig)
    if last_elig is not None:
        stop_indices.add(last_elig)

    ordered = sorted(stop_indices)
    # Infill gaps > spacing * 1.3 along each contiguous eligible run
    final_pts: List[Tuple[Tuple[float, float], Dict[str, Any], float]] = []
    # Find contiguous eligible segment runs [run_start, run_end] in vertex indices
    runs: List[Tuple[int, int]] = []
    in_run = False
    r_start = 0
    for m in range(len(edge_roads)):
        elig = is_stop_eligible_road(edge_roads[m])
        if elig and not in_run:
            in_run = True
            r_start = m
        elif not elig and in_run:
            in_run = False
            runs.append((r_start, m))
    if in_run:
        runs.append((r_start, len(edge_roads)))

    for rs, re_idx in runs:
        run_stops = sorted({i for i in ordered if rs <= i <= re_idx} | {rs, re_idx})
        for k, si in enumerate(run_stops):
            final_pts.append((coords[si], road_at_idx(si), cum_dists[si]))
            if k + 1 < len(run_stops):
                sj = run_stops[k + 1]
                span = cum_dists[sj] - cum_dists[si]
                if span > spacing * 1.3:
                    n_add = int(math.ceil(span / spacing)) - 1
                    for step in range(1, n_add + 1):
                        target_d = cum_dists[si] + span * (step / (n_add + 1))
                        for m in range(si, sj):
                            if cum_dists[m] <= target_d <= cum_dists[m + 1] and is_stop_eligible_road(edge_roads[m]):
                                seg_l = cum_dists[m + 1] - cum_dists[m]
                                u = 0.0 if seg_l == 0 else (target_d - cum_dists[m]) / seg_l
                                px = coords[m][0] + u * (coords[m + 1][0] - coords[m][0])
                                py = coords[m][1] + u * (coords[m + 1][1] - coords[m][1])
                                final_pts.append(((px, py), edge_roads[m], target_d))
                                break

    final_pts.sort(key=lambda x: x[2])
    # Deduplicate stops closer than 22px (keep forced ones if possible, simple greedy filter)
    filtered: List[Tuple[Tuple[float, float], Dict[str, Any], float]] = []
    for item in final_pts:
        if not filtered or (item[2] - filtered[-1][2] >= 22.0 and dist(item[0], filtered[-1][0]) >= 22.0):
            filtered.append(item)
    # Ensure last point is kept if it was dropped due to closeness to previous
    if len(final_pts) >= 2 and filtered[-1][2] != final_pts[-1][2]:
        if len(filtered) >= 2 and final_pts[-1][2] - filtered[-2][2] >= 22.0:
            filtered[-1] = final_pts[-1]

    # Name stops and attach facility refs
    stop_facs = [
        f
        for f in facilities
        if f.get("layer") in ("fac_stop", "fac_hub") and int(f["phase"]) <= route_phase
    ]
    used_names: Dict[str, int] = {}
    stops_out: List[Dict[str, Any]] = []
    for idx, (pt, cur_road, _) in enumerate(filtered, 1):
        refs = []
        best_fac = None
        best_fd = 1e9
        for f in stop_facs:
            fd = dist(pt, f["coords"][0])
            if fd <= 20.0:
                refs.append(f["id"])
                if fd < best_fd:
                    best_fd = fd
                    best_fac = f
        name = None
        if best_fac is not None:
            name = clean_facility_name(best_fac["name"])
        if not name:
            # Cross road within 10px
            cur_base = road_base_name(cur_road)
            best_cross = None
            best_cd = 10.0
            for r in roads:
                if r["id"] == cur_road["id"] or not is_stop_eligible_road(r):
                    continue
                rb = road_base_name(r)
                if rb == cur_base:
                    continue
                rc = r["coords"]
                for m in range(len(rc) - 1):
                    d, _, _ = point_seg_dist(pt, rc[m], rc[m + 1])
                    if d <= best_cd:
                        best_cd = d
                        best_cross = rb
            if best_cross:
                name = f"{cur_base}{best_cross}"
        if not name:
            # Nearest block within 40px
            best_blk = None
            best_bd = 40.0
            for b in blocks:
                if b.get("zoneType") in ("protection_green",):
                    continue
                cx, cy = poly_centroid(b["coords"])
                bd = math.hypot(cx - pt[0], cy - pt[1])
                if bd <= best_bd:
                    best_bd = bd
                    best_blk = b.get("shortName") or re.split(r"[（(]", b.get("name", ""))[0].strip()
            if best_blk:
                name = best_blk
        if not name:
            name = f"{road_base_name(cur_road)}{idx}号"

        for term in forbidden_terms:
            if term in name:
                name = name.replace(term, "")

        cnt = used_names.get(name, 0) + 1
        used_names[name] = cnt
        if cnt > 1:
            name = f"{name}·{cnt}"

        stops_out.append(
            {
                "name": name,
                "at": [round(pt[0], 1), round(pt[1], 1)],
                "refs": refs,
            }
        )
    return stops_out


def build_route_from_waypoints(
    spec_item: Dict[str, Any],
    route_class: str,
    sub_type: str,
    color: str,
    graph: RoadGraph,
    fac_by_id: Dict[str, Dict[str, Any]],
    pts_by_id: Dict[str, Dict[str, Any]],
    roads: List[Dict[str, Any]],
    facilities: List[Dict[str, Any]],
    blocks: List[Dict[str, Any]],
    depots: List[Dict[str, Any]],
    forbidden_terms: List[str],
    avoid_u_turn: bool = True,
) -> Dict[str, Any]:
    road_by_id = graph.road_by_id
    express = bool(spec_item.get("express", False))
    allow_deferred = bool(spec_item.get("allowDeferred", False))
    allow_tunnel = route_class != "tram"
    allowed = route_allowed_subtypes(route_class, express=express)
    spec_phase = int(spec_item["phase"])

    wps = [
        resolve_waypoint(wp, fac_by_id, pts_by_id, road_by_id)
        for wp in spec_item["waypoints"]
    ]

    # Try with max_phase = spec_phase first; if no path, relax to 5 and warn
    def run_path(max_p: int) -> Optional[Tuple[List[int], List[Dict[str, Any]], Set[int]]]:
        all_nodes: List[int] = []
        all_edges: List[Dict[str, Any]] = []
        forced_idx: Set[int] = set()
        snapped = [
            graph.snap_point(pt, allowed, allow_deferred, max_p, allow_tunnel=allow_tunnel, max_dist=40.0)[0]
            for pt, _ in wps
        ]
        for k in range(len(snapped) - 1):
            res = graph.shortest_path(
                snapped[k],
                snapped[k + 1],
                route_class,
                allowed,
                allow_deferred,
                max_p,
                allow_tunnel=allow_tunnel,
                avoid_u_turn=avoid_u_turn,
            )
            if res is None:
                return None
            nids, edges = res
            if not all_nodes:
                all_nodes.extend(nids)
                if wps[0][1] is not None:
                    forced_idx.add(0)
            else:
                all_nodes.extend(nids[1:])
            all_edges.extend(edges)
            if wps[k + 1][1] is not None and all_nodes:
                forced_idx.add(len(all_nodes) - 1)
        return all_nodes, all_edges, forced_idx

    res = run_path(spec_phase)
    if res is None:
        res = run_path(5)
        if res is None:
            raise RuntimeError(f"Route {spec_item['id']} failed to find path between waypoints")
    nodes, edges, forced_idx = res

    actual_phase = max([spec_phase] + [int(e["phase"]) for e in edges])
    if actual_phase > spec_phase:
        print(f"[WARN] {spec_item['id']}: phase raised from P{spec_phase} to P{actual_phase} due to road phase")
    used_deferred = any(e["deferred"] for e in edges)
    if used_deferred and not allow_deferred:
        raise RuntimeError(f"Route {spec_item['id']} used deferred road without allowDeferred")

    coords_raw = [graph.nodes[n] for n in nodes]
    # Remove zero-length duplicate consecutive nodes while keeping forced_idx accurate
    coords: List[Tuple[float, float]] = []
    edge_roads: List[Dict[str, Any]] = []
    new_forced: Set[int] = set()
    for i, pt in enumerate(coords_raw):
        if not coords or dist(pt, coords[-1]) > 0.2:
            if i in forced_idx:
                new_forced.add(len(coords))
            coords.append(pt)
            if i > 0:
                edge_roads.append(road_by_id[edges[i - 1]["roadId"]])
        else:
            if i in forced_idx and coords:
                new_forced.add(len(coords) - 1)

    cum_dists = [0.0]
    for i in range(len(coords) - 1):
        cum_dists.append(cum_dists[-1] + dist(coords[i], coords[i + 1]))

    via_roads: List[str] = []
    for er in edge_roads:
        if not via_roads or via_roads[-1] != er["id"]:
            via_roads.append(er["id"])

    stops = generate_stops(
        coords,
        edge_roads,
        cum_dists,
        new_forced,
        route_class,
        actual_phase,
        roads,
        facilities,
        blocks,
        forbidden_terms,
    )

    total_px = cum_dists[-1]
    length_km = round(total_px * 10.05 / 1000.0, 2)
    headway = int(spec_item.get("headwayMin", 8))
    loop = bool(spec_item.get("loop", False))
    mult = 1 if loop else 2
    fleet = max(1, int(math.ceil((mult * length_km / SPEED_KMH[route_class] * 60.0 + 10.0) / headway)))

    # Pick explicit depotRef if specified, else nearest eligible depot
    depot_ref = spec_item.get("depotRef")
    if not depot_ref and depots:
        first_pt = stops[0]["at"] if stops else coords[0]
        elig_depots = [d for d in depots if int(d["phase"]) <= actual_phase]
        best_dep = min(
            elig_depots,
            key=lambda d: dist(d["coords"][0], first_pt),
            default=depots[0],
        )
        # Prefer path distance if reachable
        try:
            s_nid, _ = graph.snap_point(first_pt, allowed, allow_deferred, actual_phase, allow_tunnel=allow_tunnel)
            best_plen = 1e18
            for d in elig_depots:
                try:
                    d_nid, _ = graph.snap_point(d["coords"][0], allowed, allow_deferred, actual_phase, allow_tunnel=allow_tunnel)
                    p = graph.shortest_path(d_nid, s_nid, route_class, allowed, allow_deferred, actual_phase, allow_tunnel=allow_tunnel)
                    if p is not None:
                        plen = sum(e["len"] for e in p[1])
                        if plen < best_plen:
                            best_plen = plen
                            best_dep = d
                except ValueError:
                    continue
        except ValueError:
            pass
        depot_ref = best_dep["id"]

    road_names = " → ".join(dict.fromkeys(road_base_name(road_by_id[rid]) for rid in via_roads[:5]))
    if route_class == "brt":
        notes = f"游戏里把大道中间两条车道换成【公交专用道】，只在大站摆【公交站】，配铰接巴士，高峰约 {headway} 分钟一班；快速路段不停站。经由：{road_names}。"
    elif route_class == "bus":
        notes = f"用【公交线路】工具沿 {road_names} 画线，配普通巴士，高峰约 {headway} 分钟一班。"
    elif route_class == "micro":
        notes = f"小巴/少量普通巴士绕社区和半山小路（{road_names}），约 {headway} 分钟一班，接驳地铁/电车/BRT。"
    else:
        notes = f"游戏【有轨电车轨道】沿 {road_names} 路面中轴铺设，高峰约 {headway} 分钟一班，与公交站台同站换乘。"
    if used_deferred:
        notes += "（等对应快速路/高速通车后再开。）"

    return {
        "id": spec_item["id"],
        "name": spec_item["name"],
        "shortName": spec_item["code"],
        "category": "transit",
        "subType": sub_type,
        "phase": actual_phase,
        "type": "polyline",
        "color": color,
        "style": "solid",
        "notes": notes,
        "coords": [[round(p[0], 1), round(p[1], 1)] for p in coords],
        "deferred": used_deferred,
        "routeCode": spec_item["code"],
        "routeClass": route_class,
        "viaRoads": via_roads,
        "stops": stops,
        "depotRef": depot_ref,
        "headwayMin": headway,
        "lengthKm": length_km,
        "fleet": fleet,
        "loop": loop,
    }


def build_microbus_waypoints(
    item: Dict[str, Any],
    graph: RoadGraph,
    fac_by_id: Dict[str, Dict[str, Any]],
    pts_by_id: Dict[str, Dict[str, Any]],
    roads: List[Dict[str, Any]],
) -> List[Any]:
    hub_wp = item["hub"]
    hub_pt, _ = resolve_waypoint(hub_wp, fac_by_id, pts_by_id, graph.road_by_id)
    prefixes = tuple(item["prefixes"])
    filt = item.get("filter")

    def match_filter(pt: Tuple[float, float]) -> bool:
        if not filt:
            return True
        x, y = pt
        if filt.startswith("x<"):
            return x < float(filt[2:])
        if filt.startswith("x>="):
            return x >= float(filt[3:])
        if filt.startswith("y<"):
            return y < float(filt[2:])
        if filt.startswith("y>="):
            return y >= float(filt[3:])
        raise ValueError(f"Unknown filter: {filt}")

    candidates = []
    allowed = route_allowed_subtypes("micro")
    hub_nid, _ = graph.snap_point(hub_pt, allowed, False, 5, max_dist=40.0)
    for r in roads:
        if r["subType"] != "road_local":
            continue
        if not any(r["id"].startswith(p) for p in prefixes):
            continue
        c = r["coords"]
        mid = c[len(c) // 2]
        if not match_filter((mid[0], mid[1])):
            continue
        try:
            mnid, _ = graph.snap_point(mid, allowed, False, 5, max_dist=15.0)
        except ValueError:
            continue
        if graph.shortest_path(hub_nid, mnid, "micro", allowed, False, 5, avoid_u_turn=False) is not None:
            candidates.append((r["id"], (float(mid[0]), float(mid[1]))))

    # Greedy nearest-neighbor tour starting and ending at hub, thinned to stay <= 580px
    ordered_wps: List[Any] = [hub_wp]
    cur = hub_pt
    rem = list(candidates)
    selected_pts: List[Tuple[float, float]] = [hub_pt]
    est_len = 0.0
    while rem:
        # Filter out candidates within 45px of already selected waypoints
        rem = [x for x in rem if min(dist(x[1], sp) for sp in selected_pts) >= 45.0]
        if not rem:
            break
        nxt = min(rem, key=lambda x: dist(cur, x[1]))
        step_d = dist(cur, nxt[1]) * 1.35
        ret_d = dist(nxt[1], hub_pt) * 1.35
        if len(ordered_wps) >= 2 and est_len + step_d + ret_d > 340.0:
            break
        rem.remove(nxt)
        ordered_wps.append(f"R:{nxt[0]}@m")
        selected_pts.append(nxt[1])
        est_len += step_d
        cur = nxt[1]
    ordered_wps.append(hub_wp)
    return ordered_wps


def add_metro_stations_and_split(
    traffic: Dict[str, Any],
    facilities: List[Dict[str, Any]],
    blocks: List[Dict[str, Any]],
    roads: List[Dict[str, Any]],
    water_mask: np.ndarray,
) -> None:
    hubs = [f for f in facilities if f.get("layer") == "fac_hub"]
    stops_fac = [f for f in facilities if f.get("layer") in ("fac_stop", "fac_hub")]
    h, w = water_mask.shape

    def in_water(pt: Sequence[float]) -> bool:
        ix, iy = int(round(pt[0])), int(round(pt[1]))
        return 0 <= iy < h and 0 <= ix < w and bool(water_mask[iy, ix])

    def landmark_name(pt: Sequence[float], fallback: str) -> str:
        # 1) nearest fac_stop/fac_hub within 45px
        nf = min(stops_fac, key=lambda f: dist(pt, f["coords"][0]), default=None)
        if nf and dist(pt, nf["coords"][0]) <= 45.0:
            return clean_facility_name(nf["name"])
        # 2) nearest zoning block within 90px
        best_b = None
        best_d = 90.0
        for b in blocks:
            if b.get("zoneType") == "protection_green":
                continue
            cx, cy = poly_centroid(b["coords"])
            d = math.hypot(cx - pt[0], cy - pt[1])
            if d < best_d:
                best_d = d
                best_b = b.get("shortName") or re.split(r"[（(]", b.get("name", ""))[0].strip()
        if best_b:
            return re.sub(r"\d+$", "", best_b).strip() or best_b
        # 3) nearest arterial/collector road
        nr = min(
            (r for r in roads if r["subType"] in ("road_arterial", "road_collector")),
            key=lambda r: min(point_seg_dist(pt, r["coords"][i], r["coords"][i + 1])[0] for i in range(len(r["coords"]) - 1)),
            default=None,
        )
        if nr:
            return road_base_name(nr)
        return fallback

    # Split TR_M2 at vertex closest to FAC_S2_CENTRAL [455, 782]
    m2 = next(f for f in traffic["features"] if f["id"] == "TR_M2")
    c2 = m2["coords"]
    split_i = min(range(len(c2)), key=lambda i: dist(c2[i], [455.0, 782.0]))
    m2["coords"] = c2[: split_i + 1]
    m2["name"] = "2号线（南北科创线 · P3 镜湾—宣彤站）"
    m2_n = {
        "id": "TR_M2_N",
        "name": "2号线（南北科创线 · P4 宣湾北延段）",
        "category": "transit",
        "subType": "transit_metro",
        "phase": 4,
        "type": "polyline",
        "color": m2["color"],
        "style": "tunnel",
        "notes": "2号线 P4 向北潜过宣湾海底直达月牙湾游艇总站。",
        "coords": c2[split_i:],
        "deferred": False,
    }
    traffic["features"].append(m2_n)

    for f in traffic["features"]:
        if f.get("subType") != "transit_metro" or f.get("type") != "polyline":
            continue
        f["category"] = "transit"
        pts = f["coords"]
        cum = [0.0]
        for i in range(len(pts) - 1):
            cum.append(cum[-1] + dist(pts[i], pts[i + 1]))

        stations_raw: List[Tuple[float, Tuple[float, float], str, Optional[str]]] = []
        for hub in hubs:
            hp = hub["coords"][0]
            best_d = 1e9
            best_pos = 0.0
            best_q = (0.0, 0.0)
            for i in range(len(pts) - 1):
                d, u, q = point_seg_dist(hp, pts[i], pts[i + 1])
                if d < best_d:
                    best_d = d
                    best_pos = cum[i] + u * (cum[i + 1] - cum[i])
                    best_q = q
            if best_d <= 15.0 and not in_water(best_q):
                stations_raw.append((best_pos, best_q, clean_facility_name(hub["name"]), hub["id"]))

        # Ensure start/end stations if not near a hub
        for end_pos, end_pt, fallback_nm in ((0.0, pts[0], "始发站"), (cum[-1], pts[-1], "终点站")):
            if not any(abs(s[0] - end_pos) < 35.0 for s in stations_raw) and not in_water(end_pt):
                stations_raw.append((end_pos, (float(end_pt[0]), float(end_pt[1])), landmark_name(end_pt, fallback_nm), None))

        stations_raw.sort(key=lambda x: x[0])
        # Infill gaps > 200px every ~130px, skipping water
        filled = list(stations_raw)
        for k in range(len(stations_raw) - 1):
            d0, d1 = stations_raw[k][0], stations_raw[k + 1][0]
            if d1 - d0 > 200.0:
                n_add = int((d1 - d0) // 130.0)
                for s in range(1, n_add + 1):
                    td = d0 + (d1 - d0) * (s / (n_add + 1))
                    for m in range(len(pts) - 1):
                        if cum[m] <= td <= cum[m + 1]:
                            sl = cum[m + 1] - cum[m]
                            u = 0.0 if sl == 0 else (td - cum[m]) / sl
                            q = (pts[m][0] + u * (pts[m + 1][0] - pts[m][0]), pts[m][1] + u * (pts[m + 1][1] - pts[m][1]))
                            if not in_water(q):
                                filled.append((td, q, landmark_name(q, f"中间站{s}"), None))
                            break
        filled.sort(key=lambda x: x[0])
        used: Dict[str, int] = {}
        stations_out = []
        for _, pt, nm, ref in filled:
            cnt = used.get(nm, 0) + 1
            used[nm] = cnt
            final_nm = nm if cnt == 1 else f"{nm}·{cnt}"
            st: Dict[str, Any] = {"name": final_nm, "at": [round(pt[0], 1), round(pt[1], 1)]}
            if ref:
                st["ref"] = ref
            stations_out.append(st)
        f["stations"] = stations_out


def add_ferry_stops(traffic: Dict[str, Any], facilities: List[Dict[str, Any]]) -> None:
    facs = [f for f in facilities if f.get("layer") in ("fac_hub", "fac_stop")]
    for f in traffic["features"]:
        if f.get("subType") != "water_ferry" or f.get("type") != "polyline":
            continue
        pts = f["coords"]
        stops = []
        seen: List[Tuple[float, float]] = []
        for idx, pt in enumerate(pts):
            is_end = idx == 0 or idx == len(pts) - 1
            near = min((f2 for f2 in facs), key=lambda f2: dist(pt, f2["coords"][0]), default=None)
            nd = dist(pt, near["coords"][0]) if near else 1e9
            if is_end or nd <= 35.0:
                if any(dist(pt, s) < 20.0 for s in seen):
                    continue
                seen.append((pt[0], pt[1]))
                nm = clean_facility_name(near["name"]) + "码头" if nd <= 35.0 else (f"起点码头" if idx == 0 else "终点码头")
                st: Dict[str, Any] = {"name": nm, "at": [round(pt[0], 1), round(pt[1], 1)]}
                if nd <= 35.0:
                    st["ref"] = near["id"]
                stops.append(st)
        f["stops"] = stops


def compute_coverage(
    traffic: Dict[str, Any],
    zoning: Dict[str, Any],
    strategy: Dict[str, Any],
) -> Dict[str, Any]:
    transit_lines = [
        f
        for f in traffic["features"]
        if f.get("type") == "polyline"
        and f.get("subType") in ("transit_brt", "transit_bus", "transit_microbus", "transit_tram")
    ]
    all_stops = [
        (st["at"], int(line["phase"]), bool(line.get("deferred", False)), st.get("refs", []))
        for line in transit_lines
        for st in line.get("stops", [])
    ]

    # Map block centroid to district
    districts = [
        (f["id"], Polygon(f["coords"]))
        for f in strategy["features"]
        if f.get("layer") == "circles"
    ]

    def block_district(cx: float, cy: float) -> str:
        p = Point(cx, cy)
        for did, poly in districts:
            if poly.covers(p):
                return did
        return "OTHER"

    g1_types = {"res_low", "res_med", "res_mix", "res_high", "com_low", "com_high", "off_low", "off_high", "civic_site"}
    g2_types = {"res_high", "res_mix", "com_high", "off_high"}

    g1_tot = g1_hit = 0
    g2_tot = g2_hit = 0
    g3_tot = g3_hit = 0
    uncovered: List[Tuple[str, str, str, float]] = []

    res_phases: Dict[str, int] = {}
    for b in zoning["blocks"]:
        zt = b.get("zoneType")
        bp = int(b["phase"])
        cx, cy = poly_centroid(b["coords"])
        did = block_district(cx, cy)
        if zt.startswith("res_"):
            res_phases[did] = min(res_phases.get(did, 99), bp)

        elig = [s[0] for s in all_stops if s[1] <= bp]
        min_d = min((dist((cx, cy), sp) for sp in elig), default=1e9)
        if zt in g1_types:
            g1_tot += 1
            if min_d <= 50.0:
                g1_hit += 1
            else:
                uncovered.append((did, b["id"], zt, min_d))
        if zt in g2_types:
            g2_tot += 1
            if min_d <= 30.0:
                g2_hit += 1
        if zt == "ind_mfg":
            g3_tot += 1
            if min_d <= 80.0:
                g3_hit += 1

    referenced_facs: Set[str] = set()
    for line in transit_lines:
        for st in line.get("stops", []):
            referenced_facs.update(st.get("refs", []))
    for f in traffic["features"]:
        if f.get("facilityRef"):
            referenced_facs.add(f["facilityRef"])
    missing_facs = [
        f["id"]
        for f in zoning["facilities"]
        if f.get("layer") in ("fac_stop", "fac_hub") and f["id"] not in referenced_facs
    ]

    # Gate 5: each residential district has >=1 non-deferred line at its earliest residential phase
    res_gate_fail: List[str] = []
    for did, min_p in res_phases.items():
        poly = next((p for d, p in districts if d == did), None)
        if poly is None:
            continue
        has_line = any(
            not line.get("deferred", False)
            and int(line["phase"]) <= min_p
            and any(poly.covers(Point(st["at"][0], st["at"][1])) for st in line.get("stops", []))
            for line in transit_lines
        )
        if not has_line:
            res_gate_fail.append(f"{did}(P{min_p})")

    return {
        "g1": (g1_hit, g1_tot, g1_hit / g1_tot * 100.0 if g1_tot else 100.0),
        "g2": (g2_hit, g2_tot, g2_hit / g2_tot * 100.0 if g2_tot else 100.0),
        "g3": (g3_hit, g3_tot, g3_hit / g3_tot * 100.0 if g3_tot else 100.0),
        "missingFacs": missing_facs,
        "resGateFail": res_gate_fail,
        "uncovered": uncovered,
    }


def generate_traffic(
    traffic: Dict[str, Any],
    zoning: Dict[str, Any],
    lexicon: Dict[str, Any],
    spec: Dict[str, Any],
) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    t = strip_old_transit(traffic)
    update_top_level_meta(t)
    roads = load_roads(t)
    graph = RoadGraph(roads)
    fac_by_id = {f["id"]: f for f in zoning["facilities"]}
    pts_by_id = {f["id"]: f for f in t["features"] if f.get("type") == "point"}
    forbidden = lexicon.get("forbiddenTerms", [])

    depots = build_depots(spec["depots"], zoning, roads, fac_by_id)
    rail_depots = build_depots(spec.get("rail_depots", []), zoning, roads, fac_by_id, default_sub="rail_intercity", default_cat="rail", default_color="#2563eb")
    metro_depots = build_depots(spec.get("metro_depots", []), zoning, roads, fac_by_id, default_sub="transit_metro", default_cat="transit", default_color="#06b6d4")
    tram_depots = build_depots(spec.get("tram_depots", []), zoning, roads, fac_by_id, default_sub="transit_tram", default_cat="transit", default_color="#eab308")
    t["features"].extend(depots + rail_depots + metro_depots + tram_depots)
    build_rail_and_metro(t, spec, rail_depots, metro_depots)

    generated: List[Dict[str, Any]] = []
    for idx, item in enumerate(spec["brt"]):
        feat = build_route_from_waypoints(
            item,
            "brt",
            "transit_brt",
            BRT_COLORS[idx % len(BRT_COLORS)],
            graph,
            fac_by_id,
            pts_by_id,
            roads,
            zoning["facilities"],
            zoning["blocks"],
            depots,
            forbidden,
        )
        generated.append(feat)
        t["features"].append(feat)

    for idx, item in enumerate(spec["bus"]):
        code_num = int(re.match(r"(\d+)", item["code"]).group(1))
        pal = BUS_1XX_COLORS if code_num < 200 else (BUS_2XX_COLORS if code_num < 300 else BUS_3XX_COLORS)
        feat = build_route_from_waypoints(
            item,
            "bus",
            "transit_bus",
            pal[idx % len(pal)],
            graph,
            fac_by_id,
            pts_by_id,
            roads,
            zoning["facilities"],
            zoning["blocks"],
            depots,
            forbidden,
        )
        generated.append(feat)
        t["features"].append(feat)

    for idx, item in enumerate(spec["microbus"]):
        wps = build_microbus_waypoints(item, graph, fac_by_id, pts_by_id, roads)
        m_spec = {**item, "headwayMin": 12, "loop": True, "waypoints": wps}
        feat = build_route_from_waypoints(
            m_spec,
            "micro",
            "transit_microbus",
            MICRO_COLORS[idx % len(MICRO_COLORS)],
            graph,
            fac_by_id,
            pts_by_id,
            roads,
            zoning["facilities"],
            zoning["blocks"],
            depots,
            forbidden,
            avoid_u_turn=False,
        )
        generated.append(feat)
        t["features"].append(feat)

    # Rebuild trams
    tram_by_id = {f["id"]: f for f in t["features"] if f.get("subType") == "transit_tram"}
    for item in spec["tram"]:
        feat = build_route_from_waypoints(
            item,
            "tram",
            "transit_tram",
            "#eab308",
            graph,
            fac_by_id,
            pts_by_id,
            roads,
            zoning["facilities"],
            zoning["blocks"],
            depots,
            forbidden,
        )
        if item["id"] in tram_by_id:
            tram_by_id[item["id"]].clear()
            tram_by_id[item["id"]].update(feat)
        else:
            t["features"].append(feat)
        generated.append(feat)

    add_ferry_stops(t, zoning["facilities"])
    return t, generated


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--report", action="store_true")
    ap.add_argument("--proposal", help="Output proposal JSON path")
    ap.add_argument("--id", default="20261207-transit-network-v38")
    args = ap.parse_args()

    traffic = load_json(os.path.join(CONTENT_DIR, "traffic.json"))
    zoning = content_store.load_dataset(CONTENT_DIR, "zoning")
    strategy = load_json(os.path.join(CONTENT_DIR, "strategy.json"))
    lexicon = load_json(os.path.join(CONTENT_DIR, "lexicon.json"))
    spec = load_json(SPEC_PATH)

    new_traffic, generated = generate_traffic(traffic, zoning, lexicon, spec)
    cov = compute_coverage(new_traffic, zoning, strategy)

    if args.report or not args.proposal:
        for r in generated:
            px_len = round(r["lengthKm"] * 1000.0 / 10.05)
            flag = " [>600px!]" if r["routeClass"] == "micro" and px_len > 600 else ""
            print(
                f"{r['id']:10s} P{r['phase']} {'D' if r['deferred'] else ' '} "
                f"len={r['lengthKm']:5.2f}km({px_len:4d}px) stops={len(r['stops']):2d} "
                f"depot={str(r['depotRef']):10s}{flag}"
            )
        print("\n=== Coverage Report ===")
        print(f"Gate 1 (res+com+off+civic <=50px): {cov['g1'][0]}/{cov['g1'][1]} ({cov['g1'][2]:.1f}%) [target >=95%]")
        print(f"Gate 2 (core <=30px):              {cov['g2'][0]}/{cov['g2'][1]} ({cov['g2'][2]:.1f}%) [target >=90%]")
        print(f"Gate 3 (ind_mfg <=80px):           {cov['g3'][0]}/{cov['g3'][1]} ({cov['g3'][2]:.1f}%) [target >=80%]")
        print(f"Gate 4 (missing fac_stop/hub):     {cov['missingFacs']}")
        print(f"Gate 5 (res district opening):     {cov['resGateFail']}")
        if cov["uncovered"]:
            print(f"Uncovered G1 blocks ({len(cov['uncovered'])}):")
            for did, bid, zt, d in sorted(cov["uncovered"]):
                print(f"  {did} {bid} ({zt}) dist={d:.1f}px")

    if args.proposal:
        os.makedirs(os.path.dirname(os.path.abspath(args.proposal)), exist_ok=True)
        proposal = {
            "id": args.id,
            "title": "宣彤市公共交通线网重构（traffic v3.8）",
            "reason": "基于已构建路网与九区用地重新设计公交优先线网（8条BRT+常规公交+20条微循环+9座停保场+电车沿路重走+地铁/轮渡站点化）",
            "operations": [
                {
                    "op": "replace",
                    "dataset": "traffic",
                    "value": new_traffic,
                }
            ],
        }
        with open(args.proposal, "w", encoding="utf-8", newline="\n") as f:
            json.dump(proposal, f, ensure_ascii=False, indent=2)
        print(f"Wrote proposal to {args.proposal}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
