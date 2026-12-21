"""Per-object audit of the unified phase scene (Carto observation vs P1–P5 planning).

Does not write content.  Run: python tools/unify_audit.py [--json .plan/unify/audit.json]

Answers: for each phase, does every built object exist exactly once (in raw geometry),
is any built plan feature still drawn by the planning layer, and what planned additions
remain?  Classification conflicts are listed, never auto-fixed.
"""
from __future__ import annotations

import argparse
import json
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ROAD_SUBTYPES = ("road_highway", "road_express", "road_arterial", "road_collector", "road_local")


def _load(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def load_all():
    return dict(
        traffic=_load(ROOT / "content/traffic.json"),
        blocks=_load(ROOT / "content/zoning.blocks.json"),
        facilities=_load(ROOT / "content/zoning.facilities.json"),
        snapshot=_load(ROOT / "data/carto-current.json"),
        links=_load(ROOT / "data/carto-links.json"),
    )


def road_features(traffic):
    return [f for f in traffic["features"] if f.get("type") == "polyline"
            and f.get("category") == "road" and f.get("subType") in ROAD_SUBTYPES]


def visible_plan_roads(traffic, links, phase):
    """What traffic.visibleFeatsFor() would hand to the traffic layer for this phase."""
    plan = links["roads"]["plan"]
    out = []
    hidden_built = 0
    residuals = 0
    for f in road_features(traffic):
        if f.get("phase", 0) > phase:
            continue
        link = plan.get(f["id"])
        if link and link["state"] == "built":
            hidden_built += 1
            continue
        if link and link["state"] == "partial" and link.get("residual"):
            for part in link["residual"]:
                out.append({"id": f["id"], "coords": part, "residual": True})
                residuals += 1
            continue
        out.append({"id": f["id"], "coords": f["coords"], "residual": False})
    return out, hidden_built, residuals


def audit():
    d = load_all()
    traffic, links, snap = d["traffic"], d["links"], d["snapshot"]
    plan = links["roads"]["plan"]
    built_ids = {r["id"] for r in snap["roads"]["features"]}
    subtypes = {r["id"]: r["subType"] for r in snap["roads"]["features"]}
    conflict = []
    for pid, link in plan.items():
        if link["state"] == "planned":
            continue
        subs = Counter(subtypes[b] for b in link.get("built", []) if b in subtypes)
        pf = next((f for f in traffic["features"] if f["id"] == pid), None)
        if pf is None:
            continue
        if subs and pf["subType"] not in subs:
            conflict.append({"planId": pid, "planSubtype": pf["subType"], "builtSubtypes": dict(subs),
                             "share": link["share"], "state": link["state"]})

    phases = {}
    for phase in range(1, 6):
        drawn, hidden, residuals = visible_plan_roads(traffic, links, phase)
        drawn_ids = {x["id"] for x in drawn}
        leaked = sorted(i for i in drawn_ids if plan.get(i, {}).get("state") == "built")
        phases[str(phase)] = {
            "observed": {"roads": len(snap["roads"]["features"]), "buildings": len(snap["buildings"]),
                         "zoningCells": sum(z["cells"] for z in snap.get("zoning", [])),
                         "sites": len(snap["sites"]), "matchedFacilitySites": len(links["sites"]["facility"])},
            "planRoadObjects": len(drawn), "planRoadIds": len(drawn_ids), "residualPieces": residuals,
            "hiddenBuiltPlanIds": hidden, "leakedBuiltIds": leaked,
            "partialPlanIds": sorted(i for i in drawn_ids if plan.get(i, {}).get("state") == "partial"),
            "purePlannedIds": sorted(i for i in drawn_ids if plan.get(i, {}).get("state") != "partial"),
        }
    return {
        "snapshot": {"exported": snap["roads"]["exported"], "contentHash": links.get("contentHash"),
                     "stats": links.get("stats", {})},
        "states": dict(Counter(v["state"] for v in plan.values())),
        "classificationConflicts": conflict,
        "phases": phases,
        "orphanBuilt": len(links["roads"].get("orphan", [])),
        "builtIdsAccountedFor": len(built_ids),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", type=Path, default=None)
    args = ap.parse_args()
    out = audit()
    text = json.dumps(out, ensure_ascii=False, indent=2)
    if args.json:
        args.json.write_text(text + "\n", encoding="utf-8")
    print("snapshot", out["snapshot"]["exported"], "states", out["states"], "orphans", out["orphanBuilt"])
    print("classification conflicts:", len(out["classificationConflicts"]))
    for c in out["classificationConflicts"]:
        print("  ", c)
    for phase, p in out["phases"].items():
        print("P%s planRoadObjects=%d ids=%d residual=%d hiddenBuilt=%d leaks=%d partialIds=%d purePlanned=%d" % (
            phase, p["planRoadObjects"], p["planRoadIds"], p["residualPieces"], p["hiddenBuiltPlanIds"],
            len(p["leakedBuiltIds"]), len(p["partialPlanIds"]), len(p["purePlannedIds"])))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())