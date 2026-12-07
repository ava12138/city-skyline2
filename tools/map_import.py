#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Import a game map screenshot as the new base map.

Default is a dry-run: it writes a preview under assets/maps/<timestamp>/ and
does not touch the live map.  Use --apply to replace:
  assets/map-master.jpg
  assets/map-full-4k.jpg
  content/map.json

Existing content coordinates were authored against the previous map.  After
an import, re-run the planning/validation workflow for the new frame.
"""
import argparse
import json
import os
import shutil
import sys
from datetime import datetime

from PIL import Image, ImageOps

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ASSETS_DIR = os.path.join(BASE_DIR, "assets")
CONTENT_DIR = os.path.join(BASE_DIR, "content")
MAPS_DIR = os.path.join(ASSETS_DIR, "maps")
PLAN_DIR = os.path.join(BASE_DIR, ".plan")
PREVIEWS_DIR = os.path.join(PLAN_DIR, "map-previews")
MAP_MASTER = os.path.join(ASSETS_DIR, "map-master.jpg")
MAP_FULL4K = os.path.join(ASSETS_DIR, "map-full-4k.jpg")
MAP_META = os.path.join(CONTENT_DIR, "map.json")

sys.stdout.reconfigure(encoding="utf-8")


def sha256_file(path):
    import hashlib
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_crop(value):
    if not value:
        return None
    parts = [int(x.strip()) for x in value.split(",")]
    if len(parts) != 4:
        raise ValueError("--crop must be x0,y0,x1,y1")
    return parts


def load_image(path, rotate=0, crop=None):
    im = Image.open(path).convert("RGB")
    im = ImageOps.exif_transpose(im)
    if rotate:
        im = im.rotate(-rotate, expand=True)
    if crop:
        x0, y0, x1, y1 = crop
        if x1 <= x0 or y1 <= y0 or x0 < 0 or y0 < 0 or x1 > im.width or y1 > im.height:
            raise ValueError("crop outside source image (%dx%d): %s" % (im.width, im.height, crop))
        im = im.crop(crop)
    return im


def fit_square(im, size, mode):
    if mode == "cover":
        side = min(im.width, im.height)
        left = (im.width - side) // 2
        top = (im.height - side) // 2
        im = im.crop((left, top, left + side, top + side))
        return im.resize((size, size), Image.Resampling.LANCZOS)
    if mode == "contain":
        im = im.copy()
        im.thumbnail((size, size), Image.Resampling.LANCZOS)
        canvas = Image.new("RGB", (size, size), (0, 0, 0))
        canvas.paste(im, ((size - im.width) // 2, (size - im.height) // 2))
        return canvas
    raise ValueError("--fit must be cover or contain")


def save_jpeg_atomic(im, path, quality=95):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    im.save(tmp, format="JPEG", quality=quality)
    os.replace(tmp, path)


def rel(path):
    return os.path.relpath(path, BASE_DIR).replace("\\", "/")


def stamp():
    return datetime.now().strftime("%Y%m%d-%H%M%S")


def main():
    parser = argparse.ArgumentParser(description="Import a map screenshot")
    parser.add_argument("--image", required=True, help="source screenshot path")
    parser.add_argument("--crop", help="x0,y0,x1,y1 after rotation")
    parser.add_argument("--rotate", type=int, default=0, choices=[0, 90, 180, 270],
                        help="clockwise rotation before crop")
    parser.add_argument("--fit", default="cover", choices=["cover", "contain"])
    parser.add_argument("--size", type=int, default=1600, help="master size (full4k = 2x)")
    parser.add_argument("--apply", action="store_true", help="write live map + content/map.json")
    parser.add_argument("--build", action="store_true", help="after --apply, run tools/build.py + npm build:web")
    parser.add_argument("--note", default="")
    args = parser.parse_args()

    src = os.path.abspath(args.image)
    if not os.path.exists(src):
        print("[ERROR] image not found: " + src)
        return 2
    crop = parse_crop(args.crop)
    im = load_image(src, args.rotate, crop)
    master = fit_square(im, args.size, args.fit)
    full = fit_square(im, args.size * 2, args.fit)

    if not args.apply:
        preview_dir = os.path.join(PREVIEWS_DIR, stamp())
        os.makedirs(preview_dir, exist_ok=True)
        preview = os.path.join(preview_dir, "preview.jpg")
        save_jpeg_atomic(master, preview)
        print("[map] source: %s (%dx%d)" % (src, im.width, im.height))
        print("[map] crop: %s rotate: %s fit: %s" % (crop, args.rotate, args.fit))
        print("[map] preview: " + rel(preview))
        print("[dry-run] no live files changed. Re-run with --apply to replace the base map.")
        print("[dry-run] existing content coordinates will need re-planning on the new frame.")
        return 0

    run_dir = os.path.join(MAPS_DIR, stamp())
    os.makedirs(run_dir, exist_ok=True)
    preview = os.path.join(run_dir, "preview.jpg")
    save_jpeg_atomic(master, preview)
    print("[map] source: %s (%dx%d)" % (src, im.width, im.height))
    print("[map] crop: %s rotate: %s fit: %s" % (crop, args.rotate, args.fit))
    print("[map] preview: " + rel(preview))

    backup_dir = os.path.join(run_dir, "backup")
    os.makedirs(backup_dir, exist_ok=True)
    for old in (MAP_MASTER, MAP_FULL4K, MAP_META):
        if os.path.exists(old):
            shutil.copy2(old, os.path.join(backup_dir, os.path.basename(old)))

    ext = os.path.splitext(src)[1].lower() or ".png"
    archived = os.path.join(run_dir, "source" + ext)
    shutil.copy2(src, archived)

    save_jpeg_atomic(master, MAP_MASTER)
    save_jpeg_atomic(full, MAP_FULL4K)

    meta = {
        "version": 1,
        "source": rel(archived),
        "sourceHash": sha256_file(archived),
        "master": rel(MAP_MASTER),
        "masterHash": sha256_file(MAP_MASTER),
        "full4k": rel(MAP_FULL4K),
        "full4kHash": sha256_file(MAP_FULL4K),
        "crop": crop or [0, 0, im.width, im.height],
        "rotation": args.rotate,
        "fit": args.fit,
        "size": args.size,
        "ingestedAt": datetime.now().astimezone().isoformat(timespec="seconds"),
        "note": args.note or "Imported by tools/map_import.py",
    }
    os.makedirs(CONTENT_DIR, exist_ok=True)
    tmp = MAP_META + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, MAP_META)

    print("[apply] master:  " + rel(MAP_MASTER))
    print("[apply] full4k:  " + rel(MAP_FULL4K))
    print("[apply] meta:    " + rel(MAP_META))
    print("[backup] " + rel(backup_dir))
    print("[WARN] existing content/*.json coordinates are still in the old frame; re-plan/validate on the new map.")

    if args.build:
        import subprocess

        def restore_map():
            for name, dst in (
                ("map-master.jpg", MAP_MASTER),
                ("map-full-4k.jpg", MAP_FULL4K),
                ("map.json", MAP_META),
            ):
                src = os.path.join(backup_dir, name)
                if os.path.exists(src):
                    shutil.copy2(src, dst)
            print("[rollback] restored previous map from " + rel(backup_dir))

        steps = [
            [sys.executable, os.path.join(BASE_DIR, "tools", "build.py")],
            [sys.executable, os.path.join(BASE_DIR, "scripts", "render_maps.py")],
            [sys.executable, os.path.join(BASE_DIR, "tools", "build.py")],
        ]
        for cmd in steps:
            if subprocess.run(cmd, cwd=BASE_DIR).returncode != 0:
                restore_map()
                subprocess.run([sys.executable, os.path.join(BASE_DIR, "tools", "build.py")], cwd=BASE_DIR)
                return 1
        npm = shutil.which("npm") or shutil.which("npm.cmd")
        if npm:
            cmd = ["cmd", "/c", npm, "run", "build:web"] if os.name == "nt" else [npm, "run", "build:web"]
            if subprocess.run(cmd, cwd=BASE_DIR).returncode != 0:
                restore_map()
                subprocess.run([sys.executable, os.path.join(BASE_DIR, "tools", "build.py")], cwd=BASE_DIR)
                subprocess.run(cmd, cwd=BASE_DIR)
                return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
