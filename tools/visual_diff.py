#!/usr/bin/env python
"""Compare two screenshot sets pixel by pixel (rendering-migration safety net).

Why this exists: a rendering refactor (SVG -> canvas) has to prove "same
picture, different code".  Human eyes are bad at 0.3px stroke differences and
agents without reliable vision are worse, so the gate is numeric:

  python tools/visual_diff.py --baseline .plan/visual/baseline \
                              --current  .plan/visual/current \
                              --out      .plan/visual/report

For every capture present in both folders it prints:
  * changed pixel count / ratio (per channel tolerance applied)
  * bounding box of the changed region
  * largest connected change blob (in pixels)
and writes `<out>/<name>.diff.png` (red = changed) plus `report.json`.

Exit code is non-zero when a capture exceeds the thresholds, so it can be used
as a gate in a stage checklist:

  python tools/visual_diff.py --baseline ... --current ... --max-ratio 0.004 --max-blob 4000

No third-party service, no CI change: this is a local tool (CI does not render).
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

try:
    import numpy as np
    from PIL import Image
except ImportError:  # pragma: no cover - tooling guard
    print("[SKIP] Pillow / numpy not installed; pip install pillow numpy", file=sys.stderr)
    raise SystemExit(2)


def load_rgb(path: Path) -> np.ndarray:
    with Image.open(path) as im:
        return np.asarray(im.convert("RGB"), dtype=np.int16)


def largest_blob(mask: np.ndarray) -> int:
    """Largest 4-connected run of changed pixels, without scipy.

    Two-pass union-find over a downsampled mask keeps it fast enough for
    1440x900 screenshots while still catching "one element moved" regressions.
    """
    h, w = mask.shape
    if not mask.any():
        return 0
    # Downsample by 2 for speed, then scale the area back.
    small = mask[::2, ::2]
    labels = np.zeros(small.shape, dtype=np.int32)
    parent: list[int] = [0]

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    nxt = 0
    for y in range(small.shape[0]):
        row = small[y]
        for x in range(small.shape[1]):
            if not row[x]:
                continue
            left = labels[y, x - 1] if x > 0 else 0
            up = labels[y - 1, x] if y > 0 else 0
            if left and up:
                labels[y, x] = left
                union(left, up)
            elif left or up:
                labels[y, x] = left or up
            else:
                nxt += 1
                parent.append(nxt)
                labels[y, x] = nxt
    if nxt == 0:
        return int(mask.sum())
    counts: dict[int, int] = {}
    for v in labels.ravel():
        if v:
            root = find(int(v))
            counts[root] = counts.get(root, 0) + 1
    return int(max(counts.values()) * 4) if counts else 0


def diff_one(baseline: Path, current: Path, out_dir: Path, tolerance: int) -> dict:
    a = load_rgb(baseline)
    b = load_rgb(current)
    name = baseline.stem
    if a.shape != b.shape:
        return {
            "name": name,
            "error": f"size mismatch baseline={a.shape[1]}x{a.shape[0]} current={b.shape[1]}x{b.shape[0]}",
        }
    delta = np.abs(a - b).max(axis=2)
    mask = delta > tolerance
    changed = int(mask.sum())
    total = int(mask.size)
    result = {
        "name": name,
        "size": f"{a.shape[1]}x{a.shape[0]}",
        "changedPixels": changed,
        "ratio": round(changed / total, 6) if total else 0.0,
        "maxChannelDelta": int(delta.max()) if delta.size else 0,
        "blobPixels": largest_blob(mask),
    }
    if changed:
        ys, xs = np.nonzero(mask)
        result["bbox"] = [int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1]
        heat = np.stack([delta.clip(0, 255).astype(np.uint8)] * 3, axis=2)
        red = np.zeros_like(heat)
        red[..., 0] = 255
        overlay = (a.astype(np.uint8) // 3 + (red * (mask[..., None] // 1)) // 1).clip(0, 255).astype(np.uint8)
        Image.fromarray(overlay).save(out_dir / f"{name}.diff.png")
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description="Pixel diff for visual regression checks")
    parser.add_argument("--baseline", required=True)
    parser.add_argument("--current", required=True)
    parser.add_argument("--out", default=".plan/visual/report")
    parser.add_argument("--tolerance", type=int, default=6, help="per-channel tolerance, 0-255")
    parser.add_argument("--max-ratio", type=float, default=0.004, help="allowed changed-pixel ratio")
    parser.add_argument("--max-blob", type=int, default=4000, help="allowed largest change blob (px)")
    parser.add_argument("--json", action="store_true", help="print the JSON report only")
    args = parser.parse_args()

    baseline_dir = Path(args.baseline)
    current_dir = Path(args.current)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    shots = sorted(p for p in baseline_dir.glob("*.png") if p.is_file())
    if not shots:
        print(f"[SKIP] no baseline screenshots in {baseline_dir}", file=sys.stderr)
        return 2

    results = []
    failures = []
    for shot in shots:
        other = current_dir / shot.name
        if not other.exists():
            results.append({"name": shot.stem, "error": "missing in current"})
            failures.append(shot.stem)
            continue
        res = diff_one(shot, other, out_dir, args.tolerance)
        results.append(res)
        if res.get("error"):
            failures.append(res["name"])
            continue
        if res["ratio"] > args.max_ratio or res["blobPixels"] > args.max_blob:
            failures.append(res["name"])

    report = {
        "baseline": str(baseline_dir),
        "current": str(current_dir),
        "tolerance": args.tolerance,
        "maxRatio": args.max_ratio,
        "maxBlob": args.max_blob,
        "shots": len(results),
        "failures": failures,
        "results": results,
    }
    (out_dir / "report.json").write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")

    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        print(f"{'shot':38s} {'changed':>9s} {'ratio':>10s} {'blob':>7s}  verdict")
        for res in results:
            if res.get("error"):
                print(f"{res['name']:38s} {'-':>9s} {'-':>10s} {'-':>7s}  ERROR  {res['error']}")
                continue
            verdict = "FAIL" if res["name"] in failures else "ok"
            print(
                f"{res['name']:38s} {res['changedPixels']:9d} {res['ratio'] * 100:9.3f}% "
                f"{res['blobPixels']:7d}  {verdict}"
            )
        print()
        print("report:", out_dir / "report.json")
        if failures:
            print("failed:", ", ".join(failures))
        else:
            print("[OK] all captures within tolerance")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())