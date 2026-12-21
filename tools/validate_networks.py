#!/usr/bin/env python3
"""Self-consistency validator for data/cs2-assets/network*.json (no game files needed).

Checks the derived fields against each other: widths are the section sum, lane counts
match the section lanes, one-way follows the lane/flag rule, ids resolve and the
report hashes match the files on disk.  Run after extract_game_networks.py.
"""
from __future__ import annotations

import collections
import hashlib
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ASSETS = HERE.parent / "data" / "cs2-assets"


def main():
    errors = []

    def fail(msg):
        errors.append(msg)

    rows = json.loads((ASSETS / "networks.json").read_text(encoding="utf-8"))
    lanes = json.loads((ASSETS / "lanes.json").read_text(encoding="utf-8"))
    sections = json.loads((ASSETS / "network-sections.json").read_text(encoding="utf-8"))
    report = json.loads((ASSETS / "networks-report.json").read_text(encoding="utf-8"))

    if not isinstance(rows, list) or len(rows) != report["totals"]["rows"]:
        fail("networks.json length != report totals.rows")
    lane_by_id = {x["id"]: x for x in lanes}
    if len(lane_by_id) != len(lanes):
        fail("duplicate lane ids")
    section_names = {x["name"] for x in sections}
    if len(section_names) != len(sections):
        fail("duplicate section names")

    ids = [r["id"] for r in rows]
    if len(set(ids)) != len(ids):
        fail("duplicate network ids")
    names = [r["name"] for r in rows]
    if len(set(names)) != len(names):
        fail("duplicate network names")

    kinds = collections.Counter(r["kind"] for r in rows)
    if dict(kinds) != report["totals"]["byKind"]:
        fail("byKind differs from report totals")

    for r in rows:
        if not r["id"].startswith("core:%s:%s" % (r["prefabType"], r["name"])):
            fail("id format: " + r["id"])
        if r["widthM"] <= 0:
            fail("non-positive width: " + r["name"])
        if abs(r["widthM"] - sum(s["widthM"] for s in r["sections"])) > 1e-6:
            fail("width != sum(sections): " + r["name"])
        if not r["sections"]:
            fail("no state-0 sections: " + r["name"])
        for s in r["sections"]:
            if s["section"] not in section_names:
                fail("section missing from catalog: " + s["section"])
            if s.get("sectionId") != "core:NetSectionPrefab:" + s["section"]:
                fail("sectionId mismatch: " + s["section"])
            for p in s["pieces"]:
                for ln in p["lanes"]:
                    if ln["id"] not in lane_by_id:
                        fail("lane id missing from lanes.json: " + ln["id"])
        counts = collections.Counter()
        car_dir = collections.Counter()
        move_dir = collections.Counter()
        for s in r["sections"]:
            for p in s["pieces"]:
                for ln in p["lanes"]:
                    for k in ln["kinds"]:
                        counts[k] += 1
                    lane = lane_by_id[ln["id"]]
                    tw = False
                    for key in ("CarLane", "TrackLane"):
                        if key in lane["components"]:
                            tw = bool(lane["components"][key].get("twoway"))
                            break
                    if "car" in ln["kinds"]:
                        car_dir["twoway" if tw else ("inverted" if s["invert"] else "normal")] += 1
                    if any(k in ln["kinds"] for k in ("car", "bicycle", "track")):
                        move_dir["twoway" if tw else ("inverted" if s["invert"] else "normal")] += 1
        for k in ("car", "bicycle", "pedestrian", "parking", "track", "utility"):
            if counts[k] != r["laneCounts"][k]:
                fail("laneCounts.%s mismatch: %s" % (k, r["name"]))
        if sum(car_dir.values()) != r["carLanes"]["total"]:
            fail("carLanes.total mismatch: " + r["name"])
        for k in ("normal", "inverted", "twoway"):
            if car_dir[k] != r["carLanes"][k]:
                fail("carLanes.%s mismatch: %s" % (k, r["name"]))
        if sum(move_dir.values()) != r["directionalLanes"]["total"]:
            fail("directionalLanes.total mismatch: " + r["name"])
        for k in ("normal", "inverted", "twoway"):
            if move_dir[k] != r["directionalLanes"][k]:
                fail("directionalLanes.%s mismatch: %s" % (k, r["name"]))
        want = None
        if sum(move_dir.values()):
            want = (move_dir["twoway"] == 0 and
                    ((move_dir["normal"] == 0) != (move_dir["inverted"] == 0)))
        if r.get("oneway") != want:
            fail("oneway mismatch: " + r["name"])

    # report hashes and checks
    for name, info in report["outputs"].items():
        text = (ASSETS / name).read_bytes()
        if hashlib.sha256(text).hexdigest() != info["sha256"]:
            fail("sha256 differs: " + name)
        if len(text) != info["bytes"]:
            fail("bytes differ: " + name)
    for k, v in report["checks"].items():
        if isinstance(v, bool) and not v:
            fail("report check failed: " + k)
        if isinstance(v, dict) and v.get("mismatches"):
            fail("report check mismatches: " + k)
    for b in report["widthBaselineCrossCheck"]:
        if not b["match"]:
            fail("baseline mismatch: " + b["name"])

    result = {
        "ok": not errors,
        "networks": len(rows),
        "lanes": len(lanes),
        "sections": len(sections),
        "sectionPieces": sum(len(s["pieces"]) for s in sections),
        "errors": errors[:100],
    }
    print(json.dumps(result, ensure_ascii=False))
    return 0 if not errors else 1


if __name__ == "__main__":
    raise SystemExit(main())
