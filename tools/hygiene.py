#!/usr/bin/env python3
"""Read-only workspace hygiene gate for cs2-plan.

Checks the top-level whitelist, the docs allowlist, the active .plan layout,
and stale duplicate skill sources.  Exit code 0 = clean, 1 = findings.
Run from anywhere: npm run hygiene  (or: python tools/hygiene.py)
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

ALLOWED_TOP_DIRS = {
    ".agents", ".plan", "assets", "content", "data", "dist", "docs",
    "renders", "scripts", "src", "tools",
}
ALLOWED_TOP_FILES = {
    ".gitattributes", ".gitignore", "AGENTS.md", "README.md",
    "package.json", "package-lock.json", "tsconfig.json", "vite.config.ts",
    "requirements.txt", "start.bat", "index.html", "city.html", "manifest.json",
}
INFRA_DIRS = {".git", "node_modules"}

ALLOWED_DOCS = {
    "AGENT_WORKBENCH.md", "CITY_CANVAS_RENDER_GUIDE.md",
    "CITY_INTERACTION_GUIDE.md", "CITY_WORKBENCH_MERGE.md", "COPY_STYLE.md",
    "CS2_FACILITIES.md", "OPTIMIZATION_PIPELINE.md", "TERRAIN.md",
    "TYPECHECK.md", "WORKBENCH_V2_PRD.md", "XUANTONG_MASTERPLAN.md",
    "XUANTONG_PLAN.md",
    "CARTO_UNITY.md",
    "CONSTRUCTION_V21.md",
    "CS2_ASSET_CHECKS.md",
    "CS2_NETWORK_ASSETS.md",
    "S1_BUILT_STUDY.md",
    "S1_RECONCILIATION.md",
    "S1_SHUANGSHAN_EAST.md",
}

ALLOWED_PLAN_DIRS = {
    "reports", "construction", "west-construction", "unify",
    "s1-shuangshan-e", "proposals", "backups", "tmp",
}
BANNED_TOP = {".dsh": "stale duplicate skill tree", ".dsh-reports": "old agent logs"}


def check(root: Path) -> list[str]:
    errors: list[str] = []
    top = sorted(root.iterdir(), key=lambda p: p.name)
    for p in top:
        if p.name in INFRA_DIRS:
            if not p.is_dir():
                errors.append(f"top-level infrastructure is not a directory: {p.name}")
            continue
        if p.name in BANNED_TOP:
            errors.append(f"banned top-level entry {p.name}/ ({BANNED_TOP[p.name]})")
            continue
        if p.is_dir():
            if p.name not in ALLOWED_TOP_DIRS:
                errors.append(f"unexpected top-level directory: {p.name}/")
        elif p.is_file():
            if p.name not in ALLOWED_TOP_FILES:
                errors.append(f"unexpected top-level file: {p.name}")
        else:
            errors.append(f"unexpected top-level entry: {p.name}")

    docs = root / "docs"
    if not docs.is_dir():
        errors.append("missing docs/ directory")
    else:
        actual = {p.name for p in docs.iterdir()}
        for name in sorted(actual - ALLOWED_DOCS):
            errors.append(f"docs/ not in allowlist: {name}")
        for name in sorted(ALLOWED_DOCS - actual):
            errors.append(f"docs/ allowlisted file missing: {name}")

    plan = root / ".plan"
    if plan.exists():
        if not plan.is_dir():
            errors.append(".plan exists but is not a directory")
        else:
            for p in plan.iterdir():
                if p.is_dir() and p.name in ALLOWED_PLAN_DIRS:
                    continue
                errors.append(f"unexpected .plan entry: {p.name}")
            tmp = plan / "tmp"
            if tmp.exists():
                if not tmp.is_dir():
                    errors.append(".plan/tmp is not a directory")
                else:
                    for p in tmp.iterdir():
                        errors.append(f".plan/tmp not empty: {p.name}")
            backups = plan / "backups"
            if backups.is_dir():
                n = len(list(backups.iterdir()))
                if n > 1:
                    errors.append(f".plan/backups has {n} entries; keep only the latest rollback backup")
            for required in ("reports", "proposals"):
                if not (plan / required).is_dir():
                    errors.append(f"missing {required} in .plan")

    # A skill must have exactly one source: .agents/skills.
    for p in root.rglob("SKILL.md"):
        rel = p.relative_to(root)
        if rel.parts[:2] != (".agents", "skills"):
            errors.append(f"duplicate SKILL.md outside .agents/skills: {rel.as_posix()}")

    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="cs2-plan workspace hygiene gate")
    parser.add_argument("--root", default=str(ROOT), help="workspace root")
    args = parser.parse_args(argv)
    root = Path(args.root).resolve()
    if not (root / "AGENTS.md").is_file():
        print(f"[ERROR] not a cs2-plan workspace (no AGENTS.md): {root}")
        return 1
    errors = check(root)
    if errors:
        print(f"[FAIL] workspace hygiene: {len(errors)} finding(s)")
        for e in errors:
            print(" - " + e)
        return 1
    print("[OK] workspace hygiene: top-level whitelist")
    print(f"[OK] docs/ allowlist: {len(ALLOWED_DOCS)} files")
    print("[OK] .plan/ active layout; tmp empty; single rollback backup")
    print("[OK] single skill source: .agents/skills")
    return 0


if __name__ == "__main__":
    sys.exit(main())
