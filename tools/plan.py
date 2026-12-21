#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Agent-facing operations for the Xuantong map workbench.

The browser is a viewer/editor; this CLI is the safe write path for agents.

Examples:
  python tools/plan.py status --json
  python tools/plan.py get --dataset traffic --id IC_WEST_TURB --json
  python tools/plan.py propose --file proposal.json
  python tools/plan.py apply --proposal 20261207-01
  python tools/plan.py rollback --backup .plan/backups/....

Proposal format:
{
  "id": "20261207-01",
  "title": "short title",
  "reason": "why",
  "operations": [
    {"op": "update", "dataset": "traffic", "id": "AR_S1_ARC", "fields": {"notes": "..."}},
    {"op": "add", "dataset": "zoning", "collection": "blocks", "item": {...}},
    {"op": "remove", "dataset": "zoning", "collection": "facilities", "id": "..."},
    {"op": "set", "dataset": "traffic", "path": "meta.ui.views", "value": [...]},
    {"op": "replace", "dataset": "strategy", "value": {...}}
  ]
}

`set` only accepts display-contract paths under `meta.` (e.g. `meta.ui.views`,
`meta.ui.defaultView`): the UI contract belongs in content, but a whole-dataset
`replace` would rewrite every feature just to change a label.
"""
import argparse
import copy
import difflib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime

import content_store
import cs2_scale
import plan_ai

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONTENT_DIR = os.path.join(BASE_DIR, "content")
PLAN_DIR = os.path.join(BASE_DIR, ".plan")
PROPOSALS_DIR = os.path.join(PLAN_DIR, "proposals")
BACKUPS_DIR = os.path.join(PLAN_DIR, "backups")
MANIFEST_PATH = os.path.join(BASE_DIR, "manifest.json")

DATASETS = {
    "strategy": ["features"],
    "traffic": ["features", "shorelines"],
    "zoning": ["blocks", "facilities"],
}

sys.stdout.reconfigure(encoding="utf-8")


def now_id():
    return datetime.now().strftime("%Y%m%d-%H%M%S")


def safe_id(value):
    value = re.sub(r"[^A-Za-z0-9._-]+", "-", str(value or "")).strip("-")
    return value or now_id()


def load_json(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def write_json(path, value):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(value, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def load_content(root=CONTENT_DIR):
    return content_store.load_content(root)


def snapshot_content(dst_root):
    os.makedirs(dst_root, exist_ok=True)
    for name in os.listdir(CONTENT_DIR):
        if not name.endswith(".json"):
            continue
        shutil.copy2(os.path.join(CONTENT_DIR, name), os.path.join(dst_root, name))


def run(cmd, env=None, capture=False):
    print("$ " + " ".join(str(c) for c in cmd))
    full_env = os.environ.copy()
    if env:
        full_env.update(env)
    if capture:
        return subprocess.run(cmd, cwd=BASE_DIR, env=full_env, text=True,
                              capture_output=True, encoding="utf-8")
    return subprocess.run(cmd, cwd=BASE_DIR, env=full_env)


def npm_run(script):
    npm = shutil.which("npm") or shutil.which("npm.cmd")
    if not npm:
        print("[ERROR] npm not found")
        return 1
    if os.name == "nt":
        cmd = ["cmd", "/c", npm, "run", script]
    else:
        cmd = [npm, "run", script]
    return run(cmd).returncode


def validate_dir(root):
    res = run([sys.executable, os.path.join(BASE_DIR, "tools", "validate.py")],
              env={"PLAN_CONTENT_DIR": root}, capture=True)
    output = (res.stdout or "") + (res.stderr or "")
    print(output.rstrip())
    return res.returncode


def find_item(dataset, collection, item_id):
    for item in dataset.get(collection, []):
        if item.get("id") == item_id:
            return item
    return None


def collection_for(dataset_name, dataset, op):
    """Resolve a collection; for multi-collection datasets search all lists."""
    requested = op.get("collection")
    if requested:
        if requested not in DATASETS[dataset_name]:
            raise ValueError("dataset %s has no collection %s" % (dataset_name, requested))
        return requested
    cols = DATASETS[dataset_name]
    if len(cols) == 1:
        return cols[0]
    item_id = op.get("id")
    hits = [c for c in cols if find_item(dataset, c, item_id)]
    if len(hits) == 1:
        return hits[0]
    if not hits:
        raise ValueError("%s id not found: %s (specify collection)" % (dataset_name, item_id))
    raise ValueError("%s id %s is ambiguous across %s" % (dataset_name, item_id, hits))


def apply_operations(base, operations):
    result = copy.deepcopy(base)
    summary = []
    for index, op in enumerate(operations):
        kind = (op.get("op") or "").lower()
        dataset_name = op.get("dataset")
        if dataset_name not in DATASETS:
            raise ValueError("operation %d: bad dataset %r" % (index, dataset_name))
        dataset = result[dataset_name]
        if kind == "replace":
            value = op.get("value")
            if not isinstance(value, dict):
                raise ValueError("operation %d: replace.value must be an object" % index)
            result[dataset_name] = copy.deepcopy(value)
            summary.append({"op": "replace", "dataset": dataset_name})
            continue
        if kind == "set":
            path = str(op.get("path") or "")
            parts = [p for p in path.split(".") if p]
            if len(parts) < 2 or parts[0] not in ("meta", "interchangeCatalog"):
                raise ValueError(
                    "operation %d: set.path must start with 'meta.' or 'interchangeCatalog.' (display contract only)" % index
                )
            target = dataset
            for part in parts[:-1]:
                if not isinstance(target, dict) or part not in target:
                    raise ValueError("operation %d: set.path not found: %s" % (index, path))
                target = target[part]
            if not isinstance(target, dict):
                raise ValueError("operation %d: set.path parent is not an object: %s" % (index, path))
            if "value" not in op:
                raise ValueError("operation %d: set requires value" % index)
            target[parts[-1]] = copy.deepcopy(op["value"])
            summary.append({"op": "set", "dataset": dataset_name, "path": path})
            continue
        if kind not in ("add", "update", "remove"):
            raise ValueError("operation %d: bad op %r" % (index, kind))
        if kind == "add":
            collection = op.get("collection")
            if not collection:
                raise ValueError("operation %d: add requires collection" % index)
            if collection not in DATASETS[dataset_name]:
                raise ValueError("operation %d: bad collection %s" % (index, collection))
            item = op.get("item")
            if not isinstance(item, dict) or not item.get("id"):
                raise ValueError("operation %d: add.item needs id" % index)
            if find_item(dataset, collection, item["id"]):
                raise ValueError("operation %d: duplicate id %s" % (index, item["id"]))
            dataset[collection].append(copy.deepcopy(item))
            summary.append({"op": "add", "dataset": dataset_name, "collection": collection, "id": item["id"]})
            continue
        collection = collection_for(dataset_name, dataset, op)
        item_id = op.get("id")
        if not item_id:
            raise ValueError("operation %d: %s requires id" % (index, kind))
        item = find_item(dataset, collection, item_id)
        if kind == "update":
            if not item:
                raise ValueError("operation %d: id not found: %s" % (index, item_id))
            fields = op.get("fields")
            if not isinstance(fields, dict):
                raise ValueError("operation %d: update.fields must be an object" % index)
            if "id" in fields and fields["id"] != item_id:
                raise ValueError("operation %d: changing id is not allowed; add/remove instead" % index)
            item.update(copy.deepcopy(fields))
            summary.append({"op": "update", "dataset": dataset_name, "collection": collection,
                            "id": item_id, "fields": sorted(fields.keys())})
        else:
            if not item:
                raise ValueError("operation %d: id not found: %s" % (index, item_id))
            dataset[collection].remove(item)
            summary.append({"op": "remove", "dataset": dataset_name, "collection": collection, "id": item_id})
    return result, summary


def unified_diff(name, before, after):
    a = json.dumps(before, ensure_ascii=False, indent=2, sort_keys=True).splitlines()
    b = json.dumps(after, ensure_ascii=False, indent=2, sort_keys=True).splitlines()
    return list(difflib.unified_diff(a, b, fromfile=name + " (before)", tofile=name + " (after)", lineterm=""))


def write_proposal_bundle(proposal, base, result, summary):
    proposal_id = safe_id(proposal.get("id"))
    pdir = os.path.join(PROPOSALS_DIR, proposal_id)
    if os.path.isdir(pdir):
        shutil.rmtree(pdir)
    content_dir = os.path.join(pdir, "content")
    snapshot_content(content_dir)
    for name, value in result.items():
        content_store.save_dataset(content_dir, name, value)
    proposal["id"] = proposal_id
    write_json(os.path.join(pdir, "proposal.json"), proposal)

    parts = ["# " + (proposal.get("title") or proposal_id), ""]
    if proposal.get("reason"):
        parts += ["**Reason:** " + str(proposal["reason"]), ""]
    parts += ["## Operations", ""]
    for item in summary:
        parts.append("- " + json.dumps(item, ensure_ascii=False))
    parts += ["", "## Diff", ""]
    for name in DATASETS:
        if base.get(name) != result.get(name):
            parts += ["### " + name, "```diff"]
            parts += unified_diff(name, base[name], result[name])
            parts += ["```", ""]
    with open(os.path.join(pdir, "diff.md"), "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(parts).rstrip() + "\n")
    return proposal_id, pdir, content_dir


def cmd_status(args):
    manifest = load_json(MANIFEST_PATH) if os.path.exists(MANIFEST_PATH) else {}
    content = load_content()
    git = subprocess.run(["git", "status", "--porcelain"], cwd=BASE_DIR, text=True,
                         capture_output=True, encoding="utf-8")
    map_meta = load_json(os.path.join(CONTENT_DIR, "map.json")) if os.path.exists(
        os.path.join(CONTENT_DIR, "map.json")) else {}
    terrain = map_meta.get("terrain") or {}
    proposals = sorted(os.listdir(PROPOSALS_DIR)) if os.path.isdir(PROPOSALS_DIR) else []
    backups = sorted(os.listdir(BACKUPS_DIR)) if os.path.isdir(BACKUPS_DIR) else []
    build_check = subprocess.run(
        [sys.executable, os.path.join(BASE_DIR, "tools", "build.py"), "--check"],
        cwd=BASE_DIR, text=True, capture_output=True, encoding="utf-8"
    )
    payload = {
        "buildCheck": "ok" if build_check.returncode == 0 else "stale",
        "contentHash": manifest.get("contentHash"),
        "buildId": manifest.get("buildId"),
        "contentVersions": manifest.get("contentVersions"),
        "counts": {
            "strategyFeatures": len(content["strategy"].get("features", [])),
            "trafficFeatures": len(content["traffic"].get("features", [])),
            "trafficCollectors": sum(1 for f in content["traffic"].get("features", []) if f.get("subType") == "road_collector"),
            "trafficInterchanges": sum(1 for f in content["traffic"].get("features", []) if f.get("subType") == "road_interchange"),
            "trafficShorelines": len(content["traffic"].get("shorelines", [])),
            "zoningBlocks": len(content["zoning"].get("blocks", [])),
            "zoningFacilities": len(content["zoning"].get("facilities", [])),
        },
        "map": {
            "masterHash": map_meta.get("masterHash"),
            "source": map_meta.get("source"),
            "terrain": terrain.get("dataset"),
            "terrainRegistered": bool(terrain.get("registration")),
        },
        "gitDirty": bool(git.stdout.strip()),
        "proposals": proposals[-10:],
        "backups": backups[-10:],
    }
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print("contentHash: %s" % payload["contentHash"])
        print("buildId:     %s" % payload["buildId"])
        print("counts:      %s" % json.dumps(payload["counts"], ensure_ascii=False))
        print("map:         %s" % payload["map"])
        print("git dirty:   %s" % payload["gitDirty"])
        print("proposals:   %s" % (payload["proposals"] or "none"))
        print("backups:     %s" % (payload["backups"] or "none"))
    return 0


def cmd_get(args):
    dataset_name = args.dataset
    data = load_content()[dataset_name]
    items = []
    for collection in DATASETS[dataset_name]:
        for item in data.get(collection, []):
            if args.id and item.get("id") != args.id:
                continue
            if args.phase is not None and item.get("phase") != args.phase:
                continue
            if args.layer and item.get("layer") != args.layer:
                continue
            if args.category and item.get("category") != args.category:
                continue
            if args.sub_type and item.get("subType") != args.sub_type:
                continue
            if args.zone_type and item.get("zoneType") != args.zone_type:
                continue
            if args.search:
                haystack = " ".join(str(item.get(k, "")) for k in ("id", "name", "shortName", "notes"))
                if args.search.lower() not in haystack.lower():
                    continue
            items.append({"collection": collection, **item})
    if args.id and not items:
        print("[ERROR] not found: %s" % args.id)
        return 1
    if args.limit:
        items = items[: args.limit]
    if args.json:
        print(json.dumps({"dataset": dataset_name, "count": len(items), "items": items},
                         ensure_ascii=False, indent=2))
    else:
        for item in items:
            print("%-14s P%s %-26s %s" % (item.get("id"), item.get("phase"), item.get("collection"), item.get("name")))
        print("count:", len(items))
    return 0


def cmd_propose(args):
    proposal = load_json(args.file)
    proposal_id = safe_id(args.id or proposal.get("id") or now_id())
    proposal["id"] = proposal_id
    operations = proposal.get("operations") or proposal.get("changes") or []
    if not isinstance(operations, list) or not operations:
        print("[ERROR] proposal has no operations")
        return 2
    try:
        base = load_content()
        result, summary = apply_operations(base, operations)
    except Exception as exc:
        print("[ERROR] " + str(exc))
        return 2
    proposal_id, pdir, content_dir = write_proposal_bundle(proposal, base, result, summary)
    print("[proposal] " + pdir)
    print("[diff]     " + os.path.join(pdir, "diff.md"))
    try:
        preview_path = plan_ai.render_preview(
            base,
            result,
            os.path.join(pdir, "preview.png"),
            proposal_id=proposal_id,
            title=proposal.get("title") or "",
        )
        if preview_path:
            print("[preview]  " + preview_path)
    except Exception as exc:
        print("[warn] preview failed: " + str(exc))
    try:
        audit_report = plan_ai.audit_proposal_diff(base, result)
        with open(os.path.join(pdir, "diff.md"), "a", encoding="utf-8", newline="\n") as f:
            f.write(plan_ai.format_audit_markdown(audit_report))
        print("[audit]    introduced=%d resolved=%d" % (
            audit_report["counts"]["introduced"], audit_report["counts"]["resolved"]))
    except Exception as exc:
        print("[warn] soft audit failed: " + str(exc))
    code = validate_dir(content_dir)
    if code != 0:
        print("[FAIL] proposal is invalid; content/ was not touched")
        return 1
    print("[OK] proposal is valid; apply with: python tools/plan.py apply --proposal %s" % proposal_id)
    return 0


def resolve_proposal(value):
    if os.path.isfile(value):
        return load_json(value), os.path.dirname(os.path.abspath(value))
    pdir = os.path.join(PROPOSALS_DIR, safe_id(value))
    path = os.path.join(pdir, "proposal.json")
    if not os.path.exists(path):
        raise FileNotFoundError("proposal not found: " + value)
    return load_json(path), pdir


def backup_current(label):
    os.makedirs(BACKUPS_DIR, exist_ok=True)
    base = os.path.join(BACKUPS_DIR, now_id() + "-" + safe_id(label))
    dst = base
    n = 2
    while os.path.exists(dst):
        dst = base + "-" + str(n)
        n += 1
    snapshot_content(os.path.join(dst, "content"))
    if os.path.exists(MANIFEST_PATH):
        shutil.copy2(MANIFEST_PATH, os.path.join(dst, "manifest.json"))
    return dst


def restore_backup(backup_dir):
    src = os.path.join(backup_dir, "content")
    for name in os.listdir(src):
        if name.endswith(".json"):
            shutil.copy2(os.path.join(src, name), os.path.join(CONTENT_DIR, name))


def cmd_apply(args):
    proposal, pdir = resolve_proposal(args.proposal)
    operations = proposal.get("operations") or proposal.get("changes") or []
    try:
        base = load_content()
        result, summary = apply_operations(base, operations)
    except Exception as exc:
        print("[ERROR] " + str(exc))
        return 2

    staging = os.path.join(PLAN_DIR, "staging-" + safe_id(proposal.get("id") or now_id()))
    if os.path.isdir(staging):
        shutil.rmtree(staging)
    snapshot_content(staging)
    for name, value in result.items():
        content_store.save_dataset(staging, name, value)

    print("[check] proposed content")
    if validate_dir(staging) != 0:
        print("[FAIL] proposed content is invalid; content/ was not touched")
        return 1

    backup = backup_current(proposal.get("id") or "apply")
    print("[backup] " + backup)
    try:
        for name, value in result.items():
            content_store.save_dataset(CONTENT_DIR, name, value)
        if run([sys.executable, os.path.join(BASE_DIR, "tools", "build.py")]).returncode != 0:
            raise RuntimeError("build.py failed")
        if run([sys.executable, os.path.join(BASE_DIR, "tools", "validate.py")]).returncode != 0:
            raise RuntimeError("validate.py failed after apply")
        if not args.no_render:
            if run([sys.executable, os.path.join(BASE_DIR, "scripts", "render_maps.py")]).returncode != 0:
                raise RuntimeError("render_maps.py failed")
            if run([sys.executable, os.path.join(BASE_DIR, "tools", "build.py")]).returncode != 0:
                raise RuntimeError("build.py failed after render")
        if not args.no_web:
            if npm_run("build:web") != 0:
                raise RuntimeError("npm run build:web failed")
        if args.smoke:
            if npm_run("smoke") != 0:
                raise RuntimeError("npm run smoke failed")
    except Exception as exc:
        print("[FAIL] apply failed: " + str(exc))
        print("[rollback] restoring " + backup)
        restore_backup(backup)
        run([sys.executable, os.path.join(BASE_DIR, "tools", "build.py")])
        if not args.no_render:
            run([sys.executable, os.path.join(BASE_DIR, "scripts", "render_maps.py")])
            run([sys.executable, os.path.join(BASE_DIR, "tools", "build.py")])
        if not args.no_web:
            npm_run("build:web")
        return 1

    print("[OK] applied proposal %s" % proposal.get("id"))
    print("[backup] " + backup)
    print("[next] git diff -- content/ ; npm run smoke")
    return 0


def cmd_rollback(args):
    backup = args.backup
    if not os.path.isdir(backup):
        candidate = os.path.join(BACKUPS_DIR, safe_id(backup))
        if os.path.isdir(candidate):
            backup = candidate
        else:
            print("[ERROR] backup not found: " + args.backup)
            return 2
    restore_backup(backup)
    print("[rollback] restored " + backup)
    if run([sys.executable, os.path.join(BASE_DIR, "tools", "build.py")]).returncode != 0:
        return 1
    if run([sys.executable, os.path.join(BASE_DIR, "tools", "validate.py")]).returncode != 0:
        return 1
    if not args.no_render:
        if run([sys.executable, os.path.join(BASE_DIR, "scripts", "render_maps.py")]).returncode != 0:
            return 1
        if run([sys.executable, os.path.join(BASE_DIR, "tools", "build.py")]).returncode != 0:
            return 1
    if npm_run("build:web") != 0:
        return 1
    print("[OK] rollback complete")
    return 0


def cmd_check(args):
    code = run([sys.executable, os.path.join(BASE_DIR, "tools", "validate.py")]).returncode
    if code != 0:
        return code
    return run([sys.executable, os.path.join(BASE_DIR, "tools", "build.py"), "--check"]).returncode


def cmd_shard_zoning(args):
    value = content_store.split_zoning(CONTENT_DIR)
    print("[OK] zoning shards: %d blocks, %d facilities" % (
        len(value.get("blocks", [])), len(value.get("facilities", []))
    ))
    return 0


def cmd_preview(args):
    try:
        proposal, pdir = resolve_proposal(args.proposal)
    except FileNotFoundError as exc:
        print("[ERROR] " + str(exc))
        return 1
    after_dir = os.path.join(pdir, "content")
    if not os.path.isdir(after_dir):
        print("[ERROR] proposal content dir not found: " + after_dir)
        return 1
    before = load_content()
    after = load_content(after_dir)
    out_path = args.out or os.path.join(pdir, "preview.png")
    rendered = plan_ai.render_preview(
        before,
        after,
        out_path,
        proposal_id=proposal.get("id") or os.path.basename(pdir),
        title=proposal.get("title") or "",
        pad=args.pad,
    )
    if rendered is None:
        print("[preview] no geometric changes")
        return 0
    print("[preview] " + rendered)
    return 0


def cmd_context(args):
    if not args.id and (args.x is None or args.y is None):
        print("[ERROR] specify either --id or both --x and --y")
        return 2
    content = load_content()
    try:
        ctx = plan_ai.query_context(
            content,
            x=args.x,
            y=args.y,
            radius=args.radius,
            item_id=args.id,
            dataset=args.dataset,
            pad=args.pad,
            phase=args.phase,
            crop_path=args.crop,
            show_terrain=not args.no_terrain,
        )
    except KeyError as exc:
        print("[ERROR] " + str(exc))
        return 1
    except ValueError as exc:
        print("[ERROR] " + str(exc))
        return 2
    if args.json:
        print(json.dumps(ctx, ensure_ascii=False, indent=2))
    else:
        print(plan_ai.format_context_text(ctx))
    return 0


def cmd_audit(args):
    if args.proposal:
        try:
            _proposal, pdir = resolve_proposal(args.proposal)
        except FileNotFoundError as exc:
            print("[ERROR] " + str(exc))
            return 1
        after_dir = os.path.join(pdir, "content")
        if not os.path.isdir(after_dir):
            print("[ERROR] proposal content dir not found: " + after_dir)
            return 1
        report = plan_ai.audit_proposal_diff(load_content(), load_content(after_dir))
    else:
        try:
            report = plan_ai.audit_active(load_content(), phases_spec=args.phases)
        except ValueError as exc:
            print("[ERROR] " + str(exc))
            return 2
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(plan_ai.format_audit_text(report))
    return 0


def cmd_facility(args):
    import facility_fit
    try:
        return facility_fit.run(args, load_content() if args.command != "assets" else None)
    except (ValueError, OSError) as exc:
        print("[ERROR] " + str(exc), file=sys.stderr)
        return 2


def cmd_networks(args):
    import network_assets
    try:
        return network_assets.run(args)
    except (ValueError, OSError) as exc:
        print("[ERROR] " + str(exc), file=sys.stderr)
        return 2


def cmd_envelope(args):
    content = load_content()
    try:
        report = cs2_scale.district_envelope_summary(
            content["strategy"], content["traffic"], content["zoning"],
            district_id=args.district, phase=args.phase,
        )
    except KeyError as exc:
        print("[ERROR] " + str(exc))
        return 1
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        d = report["district"]
        s = report["summary"]
        print("Envelope %s (%s) | P<=%d | area=%.0f m2" % (d["id"], d["name"], d["phase"], d["areaM2"]))
        print("roadROW=%.0f m2 | 6-cell envelope=%.0f m2 | blocks=%d (overlap=%d, shallow=%d, uncoveredCore=%d)" % (
            s["roadRowAreaM2"], s["zoningEnvelope6CellM2"], s["blockCount"],
            s["overlapBlocks"], s["shallowBlocks"], s["uncoveredCoreBlocks"],
        ))
        for b in report["blocks"][:15]:
            if not b["flags"]:
                continue
            print("  %-24s %-10s overlap=%4.1f%% depth=%4.1fu cov=%4.1f%%  [%s]" % (
                b["id"], b["zoneType"], b["rowOverlapPct"], b["effectiveDepthCells"],
                b["envelopeCoveredPct"], ",".join(b["flags"]),
            ))
    return 0


def cmd_construction(args):
    import construction
    try:
        return construction.run(args, load_content, apply_operations)
    except (ValueError, KeyError, TypeError, OSError) as exc:
        print("[construction] " + str(exc), file=sys.stderr)
        return 2


def cmd_map_import(args):
    cmd = [sys.executable, os.path.join(BASE_DIR, "tools", "map_import.py"),
           "--image", args.image,
           "--rotate", str(args.rotate),
           "--fit", args.fit,
           "--size", str(args.size)]
    if args.crop:
        cmd += ["--crop", args.crop]
    if args.note:
        cmd += ["--note", args.note]
    if args.apply:
        cmd.append("--apply")
    if args.build:
        cmd.append("--build")
    return run(cmd).returncode


def main():
    parser = argparse.ArgumentParser(description="Agent operations for the Xuantong workbench")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("status", help="summarize content, manifest, map, git state")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_status)

    p = sub.add_parser("get", help="query features/blocks/facilities")
    p.add_argument("--dataset", required=True, choices=list(DATASETS))
    p.add_argument("--id")
    p.add_argument("--phase", type=int)
    p.add_argument("--layer")
    p.add_argument("--category")
    p.add_argument("--sub-type", dest="sub_type")
    p.add_argument("--zone-type", dest="zone_type")
    p.add_argument("--search")
    p.add_argument("--limit", type=int)
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_get)

    p = sub.add_parser("propose", help="apply a proposal in a sandbox and validate")
    p.add_argument("--file", required=True)
    p.add_argument("--id")
    p.set_defaults(func=cmd_propose)

    p = sub.add_parser("apply", help="validate, backup, write content, rebuild")
    p.add_argument("--proposal", required=True, help="proposal id or proposal.json path")
    p.add_argument("--no-web", action="store_true")
    p.add_argument("--no-render", action="store_true")
    p.add_argument("--smoke", action="store_true")
    p.set_defaults(func=cmd_apply)

    p = sub.add_parser("rollback", help="restore a backup and rebuild")
    p.add_argument("--backup", required=True)
    p.add_argument("--no-render", action="store_true")
    p.set_defaults(func=cmd_rollback)

    p = sub.add_parser("check", help="validate content and generated files")
    p.set_defaults(func=cmd_check)

    p = sub.add_parser("shard-zoning", help="move zoning blocks/facilities into content shards")
    p.set_defaults(func=cmd_shard_zoning)

    p = sub.add_parser("preview", help="render side-by-side visual diff PNG for a proposal")
    p.add_argument("--proposal", required=True, help="proposal id or proposal.json path")
    p.add_argument("--out", help="output PNG path (default .plan/proposals/<id>/preview.png)")
    p.add_argument("--pad", type=int, default=80, help="padding around changed bbox in px")
    p.set_defaults(func=cmd_preview)

    p = sub.add_parser("context", help="spatial context lookup by (x, y) or element id")
    p.add_argument("--x", type=float)
    p.add_argument("--y", type=float)
    p.add_argument("--radius", type=float, default=80.0)
    p.add_argument("--id")
    p.add_argument("--dataset", choices=list(DATASETS))
    p.add_argument("--pad", type=float, default=60.0)
    p.add_argument("--phase", type=int, default=5)
    p.add_argument("--crop", help="optional path to save annotated local crop PNG")
    p.add_argument("--no-terrain", dest="no_terrain", action="store_true", help="disable contour/slope overlay on crop PNG")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_context)

    p = sub.add_parser("audit", help="non-blocking soft geometry/engineering audit")
    p.add_argument("--proposal", help="proposal id or proposal.json path to diff against active content")
    p.add_argument("--phases", default="1-3", help="phase filter for active audit (default 1-3)")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_audit)

    p = sub.add_parser("assets", help="search building reference data (JSON)")
    p.add_argument("--query", default="")
    p.add_argument("--sized", action="store_true")
    p.add_argument("--include-reference", action="store_true", help="also include community guide estimates")
    p.add_argument("--pack")
    p.add_argument("--category")
    p.add_argument("--limit", type=int, default=25)
    p.add_argument("--offset", type=int, default=0)
    p.set_defaults(func=cmd_facility)

    p = sub.add_parser("sites", help="screen planned facility proxies at opening phase (JSON)")
    p.add_argument("--phase", type=int, choices=range(1, 6), default=3)
    p.set_defaults(func=cmd_facility)

    p = sub.add_parser("networks", help="search road/pathway/track prefab reference data (JSON)")
    p.add_argument("--query", default="")
    p.add_argument("--kind", choices=["road", "pathway", "track"])
    p.add_argument("--min-width", type=float)
    p.add_argument("--max-width", type=float)
    p.add_argument("--lanes", type=int, help="exact motor-vehicle car lane count")
    p.add_argument("--zoning", action="store_true", help="only roads that carry a zone block")
    p.add_argument("--oneway", choices=["yes", "no"])
    p.add_argument("--bridge", action="store_true", help="only prefabs with a Bridge component")
    p.add_argument("--details", action="store_true", help="include the state-0 cross-section")
    p.add_argument("--limit", type=int, default=25)
    p.add_argument("--offset", type=int, default=0)
    p.set_defaults(func=cmd_networks)

    p = sub.add_parser("site", help="screen facility footprints along the access road (JSON)")
    p.add_argument("--id", required=True)
    p.add_argument("--asset", required=True)
    p.add_argument("--phase", type=int, choices=range(1, 6))
    p.add_argument("--setback", type=float, default=0, help="extra road setback in metres")
    p.set_defaults(func=cmd_facility)

    p = sub.add_parser("envelope", help="CS2 real road ROW and 6-cell (48m) zoning envelope summary for a district")
    p.add_argument("--district", required=True, help="district id, e.g. S1..S9")
    p.add_argument("--phase", type=int, default=5)
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_envelope)

    p = sub.add_parser("construction", help="2.1 read-only construction scenario / replay")
    source = p.add_mutually_exclusive_group(required=True)
    source.add_argument("--case", help="local metric scenario JSON")
    source.add_argument("--example", choices=["s2", "s4", "s7"])
    source.add_argument("--replay", help="existing proposal ID, in-memory only")
    p.add_argument("--phase", type=int, choices=range(1,6), default=3)
    p.add_argument("--name", help="report directory under .plan/construction")
    p.add_argument("--against", help="prior named construction report for same-scope comparison")
    p.add_argument("--no-plot", action="store_true")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_construction)

    p = sub.add_parser("map", help="map ingestion")
    map_sub = p.add_subparsers(dest="map_command", required=True)
    p_import = map_sub.add_parser("import", help="import a screenshot as the new base map")
    p_import.add_argument("--image", required=True)
    p_import.add_argument("--crop", help="x0,y0,x1,y1 after rotation")
    p_import.add_argument("--rotate", type=int, default=0, choices=[0, 90, 180, 270])
    p_import.add_argument("--fit", default="cover", choices=["cover", "contain"])
    p_import.add_argument("--size", type=int, default=1600)
    p_import.add_argument("--apply", action="store_true")
    p_import.add_argument("--build", action="store_true")
    p_import.add_argument("--note", default="")
    p_import.set_defaults(func=cmd_map_import)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
