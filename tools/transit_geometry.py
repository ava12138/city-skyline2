"""Shared road-network graph, snapping, and geometry helpers for transit generation and validation."""

from __future__ import annotations

import heapq
import math
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

from shapely.geometry import LineString, Point, Polygon
from shapely.ops import nearest_points

ROAD_SUBTYPES: Set[str] = {
    "road_arterial",
    "road_collector",
    "road_local",
    "road_express",
    "road_highway",
}

SURFACE_SUBTYPES: Set[str] = {"road_arterial", "road_collector", "road_local"}
SNAP_TOL = 3.5

ROUTE_WEIGHTS: Dict[str, Dict[str, float]] = {
    "brt": {
        "road_arterial": 1.0,
        "road_collector": 1.4,
        "road_express": 0.8,
        "road_highway": 1.2,
        "road_local": 3.0,
    },
    "bus": {
        "road_arterial": 1.0,
        "road_collector": 1.1,
        "road_local": 1.6,
        "road_express": 0.8,
        "road_highway": 0.8,
    },
    "micro": {
        "road_arterial": 1.2,
        "road_collector": 1.0,
        "road_local": 1.0,
        "road_express": 9.9,
        "road_highway": 9.9,
    },
    "tram": {
        "road_arterial": 1.0,
        "road_collector": 1.2,
        "road_local": 9.9,
        "road_express": 9.9,
        "road_highway": 9.9,
    },
}


def dist(a: Sequence[float], b: Sequence[float]) -> float:
    return math.hypot(a[0] - b[0], a[1] - b[1])


def point_seg_dist(
    p: Sequence[float], a: Sequence[float], b: Sequence[float]
) -> Tuple[float, float, Tuple[float, float]]:
    ax, ay = a[0], a[1]
    bx, by = b[0], b[1]
    dx, dy = bx - ax, by - ay
    l2 = dx * dx + dy * dy
    if l2 == 0.0:
        return math.hypot(p[0] - ax, p[1] - ay), 0.0, (float(ax), float(ay))
    u = ((p[0] - ax) * dx + (p[1] - ay) * dy) / l2
    u = max(0.0, min(1.0, u))
    qx, qy = ax + u * dx, ay + u * dy
    return math.hypot(p[0] - qx, p[1] - qy), u, (qx, qy)


def seg_intersection(
    a: Sequence[float],
    b: Sequence[float],
    c: Sequence[float],
    d: Sequence[float],
) -> Optional[Tuple[float, float]]:
    """Return proper segment intersection point (excluding near-endpoints) for X-crossings."""
    x1, y1 = a[0], a[1]
    x2, y2 = b[0], b[1]
    x3, y3 = c[0], c[1]
    x4, y4 = d[0], d[1]
    if max(x1, x2) < min(x3, x4) - 1e-6 or max(x3, x4) < min(x1, x2) - 1e-6:
        return None
    if max(y1, y2) < min(y3, y4) - 1e-6 or max(y3, y4) < min(y1, y2) - 1e-6:
        return None
    denom = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4)
    if abs(denom) < 1e-9:
        return None
    t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / denom
    u = ((x1 - x3) * (y1 - y2) - (y1 - y3) * (x1 - x2)) / denom
    if 0.0 < t < 1.0 and 0.0 < u < 1.0:
        return (x1 + t * (x2 - x1), y1 + t * (y2 - y1))
    return None


def load_roads(traffic: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Return all road polylines excluding greenways."""
    return [
        f
        for f in traffic.get("features", [])
        if f.get("category") == "road"
        and f.get("type") == "polyline"
        and f.get("subType") in ROAD_SUBTYPES
    ]


def is_stop_eligible_road(road: Dict[str, Any]) -> bool:
    """Stops can only be placed on solid surface arterial/collector/local roads."""
    return (
        road.get("subType") in SURFACE_SUBTYPES
        and (road.get("style") or "solid") == "solid"
    )


class RoadGraph:
    """Undirected road graph with exact road-following edges and T/X intersections."""

    def __init__(self, roads: List[Dict[str, Any]], snap_tol: float = SNAP_TOL) -> None:
        self.roads = roads
        self.road_by_id: Dict[str, Dict[str, Any]] = {r["id"]: r for r in roads}
        self.nodes: List[Tuple[float, float]] = []
        self._node_grid: Dict[Tuple[int, int], List[int]] = {}
        # adj[u] = list of (v, edge_dict)
        self.adj: Dict[int, List[Tuple[int, Dict[str, Any]]]] = {}
        self.edges: List[Dict[str, Any]] = []
        self.snap_tol = snap_tol
        self._build()

    def _add_node(self, pt: Sequence[float], merge_tol: float = 3.5) -> int:
        gx = int(round(pt[0] / 4.0))
        gy = int(round(pt[1] / 4.0))
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for nid in self._node_grid.get((gx + dx, gy + dy), ()):
                    if dist(self.nodes[nid], pt) <= merge_tol:
                        return nid
        nid = len(self.nodes)
        self.nodes.append((float(pt[0]), float(pt[1])))
        self._node_grid.setdefault((gx, gy), []).append(nid)
        self.adj[nid] = []
        return nid

    def _build(self) -> None:
        # Collect split parameters u in [0, 1] per (road_idx, seg_idx)
        splits: Dict[Tuple[int, int], List[float]] = {}
        seg_bboxes: List[List[Tuple[float, float, float, float]]] = []
        for r_idx, r in enumerate(self.roads):
            coords = r["coords"]
            bboxes = []
            for s_idx in range(len(coords) - 1):
                a, b = coords[s_idx], coords[s_idx + 1]
                splits[(r_idx, s_idx)] = [0.0, 1.0]
                bboxes.append(
                    (
                        min(a[0], b[0]) - self.snap_tol,
                        min(a[1], b[1]) - self.snap_tol,
                        max(a[0], b[0]) + self.snap_tol,
                        max(a[1], b[1]) + self.snap_tol,
                    )
                )
            seg_bboxes.append(bboxes)

        # 1) Vertex-to-segment T-junctions & shared vertices
        for i, ri in enumerate(self.roads):
            ci = ri["coords"]
            for v_idx, pt in enumerate(ci):
                px, py = pt[0], pt[1]
                for j, rj in enumerate(self.roads):
                    if i == j:
                        continue
                    cj = rj["coords"]
                    for s_idx, (bx0, by0, bx1, by1) in enumerate(seg_bboxes[j]):
                        if px < bx0 or px > bx1 or py < by0 or py > by1:
                            continue
                        d, u, _ = point_seg_dist(pt, cj[s_idx], cj[s_idx + 1])
                        if d <= self.snap_tol:
                            splits[(j, s_idx)].append(u)

        # 2) Proper X-crossings only between surface solid roads
        surface_indices = [
            i for i, r in enumerate(self.roads) if is_stop_eligible_road(r)
        ]
        for idx_a in range(len(surface_indices)):
            i = surface_indices[idx_a]
            ci = self.roads[i]["coords"]
            bi = seg_bboxes[i]
            for idx_b in range(idx_a + 1, len(surface_indices)):
                j = surface_indices[idx_b]
                cj = self.roads[j]["coords"]
                bj = seg_bboxes[j]
                for si in range(len(ci) - 1):
                    ax0, ay0, ax1, ay1 = bi[si]
                    for sj in range(len(cj) - 1):
                        bx0, by0, bx1, by1 = bj[sj]
                        if ax1 < bx0 or bx1 < ax0 or ay1 < by0 or by1 < ay0:
                            continue
                        ip = seg_intersection(ci[si], ci[si + 1], cj[sj], cj[sj + 1])
                        if ip is not None:
                            _, ui, _ = point_seg_dist(ip, ci[si], ci[si + 1])
                            _, uj, _ = point_seg_dist(ip, cj[sj], cj[sj + 1])
                            splits[(i, si)].append(ui)
                            splits[(j, sj)].append(uj)

        # 3) Build nodes and split segments into graph edges
        for r_idx, r in enumerate(self.roads):
            coords = r["coords"]
            rid = r["id"]
            sub = r["subType"]
            style = r.get("style") or "solid"
            phase = int(r["phase"])
            deferred = bool(r.get("deferred", False))
            for s_idx in range(len(coords) - 1):
                a, b = coords[s_idx], coords[s_idx + 1]
                us = sorted(splits[(r_idx, s_idx)])
                # Deduplicate close u values
                dedup_u: List[float] = []
                seg_len = dist(a, b)
                for u in us:
                    if not dedup_u or abs(u - dedup_u[-1]) * max(seg_len, 1.0) > 0.5:
                        dedup_u.append(u)
                    elif u == 1.0:
                        dedup_u[-1] = 1.0
                if dedup_u[0] != 0.0:
                    dedup_u.insert(0, 0.0)
                if dedup_u[-1] != 1.0:
                    dedup_u.append(1.0)

                pts = [
                    (a[0] + u * (b[0] - a[0]), a[1] + u * (b[1] - a[1]))
                    for u in dedup_u
                ]
                node_ids = [self._add_node(p) for p in pts]
                for k in range(len(node_ids) - 1):
                    u_nid = node_ids[k]
                    v_nid = node_ids[k + 1]
                    if u_nid == v_nid:
                        continue
                    elen = dist(self.nodes[u_nid], self.nodes[v_nid])
                    if elen < 1e-3:
                        continue
                    edge = {
                        "roadId": rid,
                        "subType": sub,
                        "style": style,
                        "phase": phase,
                        "deferred": deferred,
                        "len": elen,
                    }
                    self.edges.append(edge)
                    self.adj[u_nid].append((v_nid, edge))
                    self.adj[v_nid].append((u_nid, edge))

    def snap_point(
        self,
        xy: Sequence[float],
        allowed_subtypes: Set[str],
        allow_deferred: bool,
        max_phase: int,
        allow_tunnel: bool = True,
        max_dist: float = 40.0,
    ) -> Tuple[int, float]:
        """Snap xy to the nearest eligible graph node; raise ValueError if > max_dist."""
        best_nid = -1
        best_d = 1e9
        for nid, edges in self.adj.items():
            if not any(
                e["subType"] in allowed_subtypes
                and (allow_deferred or not e["deferred"])
                and e["phase"] <= max_phase
                and (allow_tunnel or e["style"] != "tunnel")
                for _, e in edges
            ):
                continue
            d = dist(self.nodes[nid], xy)
            if d < best_d:
                best_d = d
                best_nid = nid
        if best_nid < 0 or best_d > max_dist:
            raise ValueError(
                f"Cannot snap point {xy} within {max_dist}px (best={best_d:.1f}px)"
            )
        return best_nid, best_d

    def shortest_path(
        self,
        src: int,
        dst: int,
        route_class: str,
        allowed_subtypes: Set[str],
        allow_deferred: bool,
        max_phase: int,
        allow_tunnel: bool = True,
        avoid_u_turn: bool = True,
    ) -> Optional[Tuple[List[int], List[Dict[str, Any]]]]:
        """Dijkstra shortest path returning (node_ids, edge_dicts) or None."""
        if src == dst:
            return [src], []
        weights = ROUTE_WEIGHTS[route_class]
        # State: (cost, node, prev_road_id)
        pq: List[Tuple[float, int, Optional[str]]] = [(0.0, src, None)]
        best_cost: Dict[Tuple[int, Optional[str]], float] = {(src, None): 0.0}
        parent: Dict[Tuple[int, Optional[str]], Tuple[Tuple[int, Optional[str]], Dict[str, Any]]] = {}

        while pq:
            cost, u, prev_road = heapq.heappop(pq)
            if u == dst:
                # Reconstruct
                nodes = [u]
                edges: List[Dict[str, Any]] = []
                cur = (u, prev_road)
                while cur in parent:
                    pstate, edge = parent[cur]
                    nodes.append(pstate[0])
                    edges.append(edge)
                    cur = pstate
                nodes.reverse()
                edges.reverse()
                return nodes, edges
            if cost > best_cost.get((u, prev_road), 1e18):
                continue
            for v, edge in self.adj[u]:
                if edge["subType"] not in allowed_subtypes:
                    continue
                if not allow_deferred and edge["deferred"]:
                    continue
                if edge["phase"] > max_phase:
                    continue
                if not allow_tunnel and edge["style"] == "tunnel":
                    continue
                w = weights.get(edge["subType"], 2.0)
                turn_pen = 0.0
                if prev_road is not None and edge["roadId"] != prev_road:
                    turn_pen = 1.5
                ncost = cost + edge["len"] * w + turn_pen
                state = (v, edge["roadId"] if avoid_u_turn else None)
                if ncost < best_cost.get(state, 1e18):
                    best_cost[state] = ncost
                    parent[state] = ((u, prev_road), edge)
                    heapq.heappush(pq, (ncost, v, state[1]))
        return None


def build_graph(
    roads: List[Dict[str, Any]],
    allowed_subtypes: Optional[Set[str]] = None,
    allow_deferred: bool = True,
    max_phase: int = 5,
) -> RoadGraph:
    filtered = [
        r
        for r in roads
        if (allowed_subtypes is None or r["subType"] in allowed_subtypes)
        and (allow_deferred or not r.get("deferred", False))
        and int(r["phase"]) <= max_phase
    ]
    return RoadGraph(filtered)


def on_road(
    points: Sequence[Sequence[float]],
    roads: Iterable[Dict[str, Any]],
    tol: float = SNAP_TOL,
) -> Optional[Tuple[float, float]]:
    """Sample polyline every 2px; return first point farther than tol from all roads, else None."""
    road_segs: List[Tuple[Sequence[float], Sequence[float], float, float, float, float]] = []
    for r in roads:
        c = r["coords"]
        for i in range(len(c) - 1):
            a, b = c[i], c[i + 1]
            road_segs.append(
                (
                    a,
                    b,
                    min(a[0], b[0]) - tol,
                    min(a[1], b[1]) - tol,
                    max(a[0], b[0]) + tol,
                    max(a[1], b[1]) + tol,
                )
            )
    for i in range(len(points) - 1):
        a, b = points[i], points[i + 1]
        seg_len = dist(a, b)
        steps = max(1, int(math.ceil(seg_len / 2.0)))
        for s in range(steps + 1):
            u = s / steps
            px = a[0] + u * (b[0] - a[0])
            py = a[1] + u * (b[1] - a[1])
            ok = False
            for ra, rb, x0, y0, x1, y1 in road_segs:
                if px < x0 or px > x1 or py < y0 or py > y1:
                    continue
                d, _, _ = point_seg_dist((px, py), ra, rb)
                if d <= tol:
                    ok = True
                    break
            if not ok:
                return (round(px, 2), round(py, 2))
    return None


def poly_centroid(coords: Sequence[Sequence[float]]) -> Tuple[float, float]:
    if len(coords) < 3:
        xs = [p[0] for p in coords]
        ys = [p[1] for p in coords]
        return (sum(xs) / len(xs), sum(ys) / len(ys))
    poly = Polygon(coords)
    if not poly.is_valid:
        poly = poly.buffer(0)
    c = poly.centroid
    return (float(c.x), float(c.y))


def point_in_poly(
    pt: Sequence[float], coords: Sequence[Sequence[float]], tol: float = 3.0
) -> bool:
    if len(coords) < 3:
        return False
    poly = Polygon(coords)
    if not poly.is_valid:
        poly = poly.buffer(0)
    p = Point(pt[0], pt[1])
    return poly.distance(p) <= tol


def point_inside_block_near_road(
    block_coords: Sequence[Sequence[float]],
    roads: Iterable[Dict[str, Any]],
    inset_px: float = 3.0,
) -> Tuple[float, float]:
    """Pick a point inside block_coords closest to any road, inset by inset_px."""
    poly = Polygon(block_coords)
    if not poly.is_valid:
        poly = poly.buffer(0)
    inner = poly.buffer(-inset_px)
    target_poly = inner if (not inner.is_empty and inner.area > 1.0) else poly
    lines = [LineString(r["coords"]) for r in roads if len(r["coords"]) >= 2]
    if not lines:
        rp = target_poly.representative_point()
        return (round(rp.x, 1), round(rp.y, 1))
    best_pt = None
    best_d = 1e9
    for ln in lines:
        d = target_poly.distance(ln)
        if d < best_d:
            best_d = d
            p_poly, _ = nearest_points(target_poly, ln)
            best_pt = p_poly
    if best_pt is None or not poly.covers(best_pt):
        rp = target_poly.representative_point()
        return (round(rp.x, 1), round(rp.y, 1))
    return (round(best_pt.x, 1), round(best_pt.y, 1))
