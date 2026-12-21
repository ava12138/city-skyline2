#!/usr/bin/env python3
"""Read-only query helpers over data/cs2-assets/networks.json (road / pathway / track prefabs).

CLI is wired through:  python tools/plan.py networks --query 四车道
"""
from __future__ import annotations

import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
NETWORKS = HERE.parent / "data" / "cs2-assets" / "networks.json"
LANES = HERE.parent / "data" / "cs2-assets" / "lanes.json"

SUMMARY_FIELDS = (
    "id", "name", "nameZh", "kind", "widthM", "carLanes", "laneCounts", "oneway",
    "speedLimitKmhEU", "zoning", "aggregateType",
)


def load(path=NETWORKS):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def _summary(row):
    out = {k: row.get(k) for k in SUMMARY_FIELDS if k in row}
    out["hasBridge"] = bool(row.get("bridge"))
    return out


def search(row_iter, query="", kind=None, min_width=None, max_width=None, lanes=None,
           zoning=False, oneway=None, bridge=False):
    q = (query or "").casefold()
    out = []
    for r in row_iter:
        if kind and r["kind"] != kind:
            continue
        if min_width is not None and r["widthM"] < min_width:
            continue
        if max_width is not None and r["widthM"] > max_width:
            continue
        if lanes is not None and r["carLanes"]["total"] != lanes:
            continue
        if zoning and not r.get("zoning"):
            continue
        if oneway == "yes" and r.get("oneway") is not True:
            continue
        if oneway == "no" and r.get("oneway") is not False:
            continue
        if bridge and not r.get("bridge"):
            continue
        hay = " ".join(str(r.get(k, "")) for k in
                       ("id", "name", "nameZh", "aggregateType", "trackTypes"))
        if q and q not in hay.casefold():
            continue
        out.append(r)
    return out


def run(args):
    rows = load()
    if args.limit <= 0 or args.offset < 0:
        raise ValueError("limit must be positive, offset non-negative")
    matches = search(rows, query=args.query, kind=args.kind,
                     min_width=args.min_width, max_width=args.max_width,
                     lanes=args.lanes, zoning=args.zoning,
                     oneway=args.oneway, bridge=args.bridge)
    page = matches[args.offset:args.offset + args.limit]
    items = [r if args.details else _summary(r) for r in page]
    print(json.dumps({"count": len(matches), "items": items}, ensure_ascii=False, indent=2))
    return 0
