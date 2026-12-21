#!/usr/bin/env python3
"""Re-open every source prefab cited by buildings.json and validate its metadata.

This is a read-only verifier: it imports the decoder functions from extract_buildings.py,
but re-reads every archive member independently and compares the emitted rows.
"""
from __future__ import annotations

import collections
import hashlib
import json
import sys
import zipfile
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import extract_buildings as ex  # noqa: E402


def fail(msg, errors):
    errors.append(msg)


def main():
    errors = []
    rows = json.loads((HERE / "buildings.json").read_text(encoding="utf-8"))
    report = json.loads((HERE / "coverage-report.json").read_text(encoding="utf-8"))
    if not isinstance(rows, list):
        raise SystemExit("buildings.json is not a JSON array")
    if report["totals"]["buildingEntries"] != len(rows):
        fail("report buildingEntries differs from JSON array length", errors)
    required = {"id", "name", "pack", "category", "widthCells", "depthCells", "source", "status"}
    allowed = required | {"nameZh"}
    ids = [r.get("id") for r in rows]
    names = [r.get("name") for r in rows]
    for label, values in (("id", ids), ("name", names)):
        dup = [k for k, n in collections.Counter(values).items() if n > 1]
        if dup:
            fail("duplicate %s count %d" % (label, len(dup)), errors)
    sources = collections.defaultdict(list)
    for i, r in enumerate(rows):
        keys = set(r)
        if not required <= keys or keys - allowed:
            fail("row %d has wrong keys" % i, errors)
        if r["category"] not in ("building", "extension"):
            fail("bad category " + r["id"], errors)
        if r["status"] not in ("verified", "reference"):
            fail("bad status " + r["id"], errors)
        w, d = r["widthCells"], r["depthCells"]
        if (w is None) != (d is None):
            fail("only one of the pair is null: " + r["id"], errors)
        if w is not None and (type(w) is not int or type(d) is not int or w <= 0 or d <= 0):
            fail("bad dimensions: " + r["id"], errors)
        if r["status"] == "verified" and w is None:
            fail("verified without dimensions: " + r["id"], errors)
        if r["status"] == "reference" and w is not None:
            fail("reference with dimensions: " + r["id"], errors)
        if r["category"] == "extension" and w is not None:
            fail("extension unexpectedly has dimensions: " + r["id"], errors)
        if not isinstance(r["source"], str) or "#" not in r["source"]:
            fail("bad source: " + r["id"], errors)
        if not r["source"].startswith(("Content/", "pdx_mods/")):
            fail("source is not relative to a documented root: " + r["id"], errors)
        sources[r["source"].split("#", 1)[0]].append(r)

    content_root = Path(report["sourceRoots"]["contentRoot"])
    mod_cache_root = Path(report["sourceRoots"]["modCacheRoot"])
    reopened = 0
    verified_dims = 0
    null_dims = 0
    for archive_rel, group in sorted(sources.items()):
        if archive_rel.startswith("Content/"):
            base = content_root.parent
        elif archive_rel.startswith("pdx_mods/"):
            base = mod_cache_root
        else:
            fail("unresolvable source root: " + archive_rel, errors)
            continue
        archive_path = (base / archive_rel).resolve()
        try:
            archive_path.relative_to(base.resolve())
        except ValueError:
            fail("archive escapes source root: " + archive_rel, errors)
            continue
        if not archive_path.is_file():
            fail("missing archive " + archive_rel, errors)
            continue
        with zipfile.ZipFile(archive_path) as z:
            names_set = set(z.namelist())
            for r in group:
                member = r["source"].split("#", 1)[1]
                if member not in names_set:
                    fail("missing member " + r["source"], errors)
                    continue
                blob = z.read(member)
                rt = ex.decode_root_type(blob)
                nm = ex.decode_root_name(blob)
                w, d, evidence = ex.inspect_lot_fields(blob)
                if rt != ("BuildingPrefab" if r["category"] == "building" else "BuildingExtensionPrefab"):
                    fail("root type mismatch: " + r["id"], errors)
                if nm != r["name"]:
                    fail("internal name mismatch: " + r["id"], errors)
                if (w, d) != (r["widthCells"], r["depthCells"]):
                    fail("dimension mismatch: " + r["id"], errors)
                if r["status"] == "verified":
                    if evidence.get("reason") != "confirmed root-tail pair":
                        fail("no root-tail confirmation: " + r["id"], errors)
                    else:
                        verified_dims += 1
                elif r["status"] == "reference":
                    if evidence.get("widthHits") != 0 or evidence.get("depthHits") != 0:
                        fail("reference has lot field occurrences: " + r["id"], errors)
                    else:
                        null_dims += 1
                reopened += 1

    # Verify output digest and that every source has at least one building row.
    out_info = report["outputs"]["buildings.json"]
    out_sha = hashlib.sha256((HERE / "buildings.json").read_bytes()).hexdigest()
    if out_sha != out_info["sha256"]:
        fail("buildings.json sha256 differs from coverage report", errors)
    report_sources = report["sources"]
    if sum(s["buildingEntries"] for s in report_sources) != len(rows):
        fail("sum of per-source buildingEntries != rows", errors)
    for s in report_sources:
        if s["key"] not in ("content:ParkAdventures",) and s["buildingEntries"] == 0:
            fail("readable source unexpectedly has no building rows: " + s["key"], errors)
    if reopened != len(rows):
        fail("not every source member reopened: %d of %d" % (reopened, len(rows)), errors)
    result = {
        "ok": not errors,
        "rows": len(rows),
        "sourceMembersReopened": reopened,
        "uniqueSourceArchives": len(sources),
        "verifiedDimensionsReconfirmed": verified_dims,
        "referenceNullDimensionsReconfirmed": null_dims,
        "buildingsJsonSha256": out_sha,
        "errors": errors[:100],
    }
    print(json.dumps(result, ensure_ascii=False))
    return 0 if not errors else 1


if __name__ == "__main__":
    raise SystemExit(main())
