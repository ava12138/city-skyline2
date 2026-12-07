import os
import glob
import numpy as np
from PIL import Image

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ASSETS_DIR = os.path.join(BASE_DIR, "assets")
RAW_DIR = os.path.join(ASSETS_DIR, "raw_tiles")
RENDERS_DIR = os.path.join(BASE_DIR, "renders")
os.makedirs(ASSETS_DIR, exist_ok=True)
os.makedirs(RENDERS_DIR, exist_ok=True)

TILES = [
    ("屏幕截图 2026-12-06 203712.jpg", (257, 1)),
    ("屏幕截图 2026-12-06 203725.jpg", (1924, 0)),
    ("屏幕截图 2026-12-06 203747.jpg", (194, 1077)),
    ("屏幕截图 2026-12-06 203759.jpg", (1761, 1080)),
    ("屏幕截图 2026-12-06 203948.jpg", (0, 2019)),
    ("屏幕截图 2026-12-06 204000.jpg", (1673, 2017)),
]

CANVAS_W, CANVAS_H = 4480, 3456
CROP_BOX = (376, 1, 3828, 3453)  # 3452 x 3452 square


def main():
    acc = np.zeros((CANVAS_H, CANVAS_W, 3), dtype=np.float32)
    wsum = np.zeros((CANVAS_H, CANVAS_W, 1), dtype=np.float32)

    for fname, (ox, oy) in TILES:
        fpath = os.path.join(RAW_DIR, fname)
        im = Image.open(fpath).convert("RGB")
        arr = np.array(im, dtype=np.float32)
        h, w, _ = arr.shape

        # Clean top-left OSD (y<148, x<245) by replacing bright orange/white OSD text
        # with local smooth terrain color from just below (y=155..220), AND set weight ~0
        osd_patch = arr[:148, :245]
        bg_sample = arr[155:215, :245].mean(axis=0, keepdims=True)
        bright_osd = (osd_patch[:, :, 0] > 140) | ((osd_patch[:, :, 0] + osd_patch[:, :, 1] + osd_patch[:, :, 2]) > 340)
        osd_patch[bright_osd] = np.broadcast_to(bg_sample, osd_patch.shape)[bright_osd]

        yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
        wx = np.minimum(xx + 1.0, w - xx) / (w * 0.5)
        wy = np.minimum(yy + 1.0, h - yy) / (h * 0.5)
        wt = np.clip(wx * wy, 0.001, 1.0) ** 1.8
        wt[:150, :250] = 1e-5

        acc[oy:oy + h, ox:ox + w] += arr * wt[:, :, None]
        wsum[oy:oy + h, ox:ox + w] += wt[:, :, None]

    mosaic = np.clip(acc / np.maximum(wsum, 1e-6), 0, 255).astype(np.uint8)
    mosaic_im = Image.fromarray(mosaic)
    x0, y0, x1, y1 = CROP_BOX
    sq_im = mosaic_im.crop((x0, y0, x1, y1)).transpose(Image.Transpose.ROTATE_180)

    im_4k = sq_im.resize((3200, 3200), Image.Resampling.LANCZOS)
    p_4k = os.path.join(ASSETS_DIR, "map-full-4k.jpg")
    im_4k.save(p_4k, quality=95)

    im_master = sq_im.resize((1600, 1600), Image.Resampling.LANCZOS)
    p_master = os.path.join(ASSETS_DIR, "map-master.jpg")
    im_master.save(p_master, quality=95)

    # Rotate wind screenshot 180 deg
    wind_src = os.path.join(RAW_DIR, "屏幕截图 2026-12-06 204053.jpg")
    if os.path.exists(wind_src):
        w_im = Image.open(wind_src).transpose(Image.Transpose.ROTATE_180)
        w_im.save(os.path.join(ASSETS_DIR, "wind-north-up.jpg"), quality=95)

    # Remove old split maps and old renders
    for old_f in ["map-north.jpg", "map-south.jpg"]:
        op = os.path.join(ASSETS_DIR, old_f)
        if os.path.exists(op):
            os.remove(op)
    for old_r in glob.glob(os.path.join(RENDERS_DIR, "*.png")):
        os.remove(old_r)

    print("Saved:", p_4k, im_4k.size)
    print("Saved:", p_master, im_master.size)
    print("Cleaned old split assets & renders.")


if __name__ == "__main__":
    main()
