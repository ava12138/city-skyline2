import hashlib
import json
import math
import os
import sys
from PIL import Image, ImageDraw, ImageEnhance, ImageFont
from PIL.PngImagePlugin import PngInfo

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(BASE_DIR, "tools"))
from district_geometry import polygon_rings
import content_store

CONTENT_DIR = os.path.join(BASE_DIR, "content")
RENDERS_DIR = os.path.join(BASE_DIR, "renders")
MANIFEST_PATH = os.path.join(BASE_DIR, "manifest.json")
os.makedirs(RENDERS_DIR, exist_ok=True)


def file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def build_meta():
    if not os.path.exists(MANIFEST_PATH):
        return {}
    try:
        with open(MANIFEST_PATH, "r", encoding="utf-8") as f:
            m = json.load(f)
        return {
            "schemaVersion": m.get("schemaVersion"),
            "contentVersions": m.get("contentVersions", {}),
            "contentHash": m.get("contentHash", ""),
            "buildId": m.get("buildId", ""),
        }
    except Exception:
        return {}

FONT_BOLD = r"C:\Windows\Fonts\msyhbd.ttc"
FONT_REG = r"C:\Windows\Fonts\msyh.ttc"


def get_font(size, bold=True):
    path = FONT_BOLD if bold and os.path.exists(FONT_BOLD) else FONT_REG
    return ImageFont.truetype(path, size)


def hex_to_rgba(hex_str, alpha=255):
    h = hex_str.lstrip("#")
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), alpha)


def poly_centroid(pts):
    return (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))


def tx_pts(coords, scale, offset):
    ox, oy = offset
    return [((p[0] - ox) * scale, (p[1] - oy) * scale) for p in coords]




def smooth_pts(pts, step=4.0):
    """舒缓曲线重采样（与 src/shared/curve.ts 同算法）：centripetal Catmull-Rom。
    经过全部控制点；共线保持直线；>150° 折返尖峰断开；25°–70° 阻尼切线。"""
    import math
    n = len(pts)
    if n < 3:
        return list(pts)

    def turn(a, b, c):
        d1 = math.atan2(b[1] - a[1], b[0] - a[0])
        d2 = math.atan2(c[1] - b[1], c[0] - b[0])
        return ((d2 - d1) * 180.0 / math.pi + 180.0) % 360.0 - 180.0

    def damp(t):
        t = abs(t)
        if t <= 25:
            return 1.0
        if t >= 70:
            return 0.3
        return 1.0 - 0.7 * (t - 25.0) / 45.0

    runs = []
    cur = [pts[0]]
    for i in range(1, n - 1):
        cur.append(pts[i])
        if abs(turn(pts[i - 1], pts[i], pts[i + 1])) > 150:
            runs.append(cur)
            cur = [pts[i]]
    cur.append(pts[n - 1])
    runs.append(cur)
    out = []

    def push(p):
        if not out or out[-1] != p:
            out.append(p)

    for run in runs:
        m = len(run)
        if m < 3:
            for p in run:
                push(p)
            continue
        span = [max(1e-6, math.sqrt(math.hypot(run[i + 1][0] - run[i][0], run[i + 1][1] - run[i][1]))) for i in range(m - 1)]
        tan = []
        for i in range(m):
            if i == 0:
                tan.append((run[1][0] - run[0][0], run[1][1] - run[0][1]))
            elif i == m - 1:
                tan.append((run[m - 1][0] - run[m - 2][0], run[m - 1][1] - run[m - 2][1]))
            else:
                k = span[i] / (span[i - 1] + span[i]) * damp(turn(run[i - 1], run[i], run[i + 1]))
                tan.append(((run[i + 1][0] - run[i - 1][0]) * k, (run[i + 1][1] - run[i - 1][1]) * k))
        for i in range(m - 1):
            p0, p1, m0, m1 = run[i], run[i + 1], tan[i], tan[i + 1]
            dist = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
            steps = max(2, min(32, int(math.ceil(dist / step))))
            for s in range(0 if i == 0 else 1, steps + 1):
                t = s / steps
                t2, t3 = t * t, t * t * t
                h00, h10, h01, h11 = 2 * t3 - 3 * t2 + 1, t3 - 2 * t2 + t, -2 * t3 + 3 * t2, t3 - t2
                push((h00 * p0[0] + h10 * m0[0] + h01 * p1[0] + h11 * m1[0],
                      h00 * p0[1] + h10 * m0[1] + h01 * p1[1] + h11 * m1[1]))
    return out


def draw_dashed(draw, p1, p2, fill, width=3, dash=12, gap=9):
    x1, y1 = p1
    x2, y2 = p2
    dx, dy = x2 - x1, y2 - y1
    dist = math.hypot(dx, dy)
    if dist < 1:
        return
    ux, uy = dx / dist, dy / dist
    pos = 0.0
    while pos < dist:
        end = min(pos + dash, dist)
        draw.line([(x1 + ux * pos, y1 + uy * pos), (x1 + ux * end, y1 + uy * end)], fill=fill, width=width)
        pos += dash + gap


def draw_arrow(draw, p1, p2, fill, width=5, head=14):
    draw.line([p1, p2], fill=fill, width=width)
    dx, dy = p2[0] - p1[0], p2[1] - p1[1]
    ang = math.atan2(dy, dx)
    a1, a2 = ang + math.radians(148), ang - math.radians(148)
    draw.polygon([p2, (p2[0] + head * math.cos(a1), p2[1] + head * math.sin(a1)), (p2[0] + head * math.cos(a2), p2[1] + head * math.sin(a2))], fill=fill)


def draw_badge(draw, cx, cy, text, bg_rgba, text_rgba=(255, 255, 255, 255), font=None, pad_x=7, pad_y=3, placed=None):
    if font is None:
        font = get_font(16, bold=True)
    bbox = draw.textbbox((0, 0), text, font=font)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]

    def rect(x, y):
        return [x - tw / 2 - pad_x, y - th / 2 - pad_y, x + tw / 2 + pad_x, y + th / 2 + pad_y]

    def ov(r1, r2):
        return not (r1[2] < r2[0] or r1[0] > r2[2] or r1[3] < r2[1] or r1[1] > r2[3])

    cx_use, cy_use = cx, cy
    if placed is not None:
        offsets = [
            (0, 0), (0, -22), (0, 22), (-36, 0), (36, 0),
            (-36, -22), (36, -22), (-36, 22), (36, 22),
            (0, -44), (0, 44), (-64, 0), (64, 0),
            (-64, -22), (64, -22), (-64, 22), (64, 22),
            (0, -66), (0, 66), (-64, -44), (64, -44),
        ]
        for dx, dy in offsets:
            r = rect(cx + dx, cy + dy)
            if not any(ov(r, b) for b in placed):
                cx_use, cy_use = cx + dx, cy + dy
                break
        placed.append(rect(cx_use, cy_use))

    x0, y0, x1, y1 = rect(cx_use, cy_use)
    draw.rounded_rectangle([x0 + 2, y0 + 2, x1 + 2, y1 + 2], radius=6, fill=(0, 0, 0, 140))
    draw.rounded_rectangle([x0, y0, x1, y1], radius=6, fill=bg_rgba, outline=(255, 255, 255, 200), width=1)
    draw.text((cx_use - tw / 2 - bbox[0], cy_use - th / 2 - bbox[1]), text, font=font, fill=text_rgba)


def prepare_crop(im_4k, crop_1600, out_w=1560, brightness=0.90):
    x0, y0, x1, y1 = crop_1600
    im = im_4k.crop((x0 * 2, y0 * 2, x1 * 2, y1 * 2))
    if brightness != 1.0:
        im = ImageEnhance.Brightness(im).enhance(brightness)
    scale = out_w / (x1 - x0)
    out_h = int(round((y1 - y0) * scale))
    return im.resize((out_w, out_h), Image.Resampling.LANCZOS).convert("RGBA"), scale, (x0, y0)


def draw_chrome(ov, crop_1600, scale, offset, show_wind=True):
    d = ImageDraw.Draw(ov, "RGBA")
    if show_wind:
        x0, y0, x1, y1 = crop_1600
        step = 150
        for gx in range(int(x0 // step) * step, int(x1), step):
            for gy in range(int(y0 // step) * step, int(y1), step):
                p1, p2 = tx_pts([[gx - 15, gy + 15], [gx + 15, gy - 15]], scale, offset)
                if 15 <= p1[0] <= ov.width - 15 and 15 <= p1[1] <= ov.height - 15:
                    draw_arrow(d, p1, p2, (251, 191, 36, 95), width=2, head=9)
    w, h = ov.size
    bx, by = w - 210, 16
    d.rounded_rectangle([bx, by, w - 14, by + 64], radius=9, fill=(15, 23, 42, 225), outline=(56, 189, 248, 200), width=2)
    d.text((bx + 12, by + 9), "N ↑ 上北下南·左西右东", font=get_font(15, bold=True), fill=(248, 250, 252, 255))
    d.text((bx + 12, by + 34), "主导风：西南风 (↙ → ↗)", font=get_font(14, bold=True), fill=(251, 191, 36, 255))

    sx, sy = 20, h - 38
    distance_km = 0.5 if scale > 4.5 else 1 if scale > 2.5 else 2
    b2 = distance_km * 1000 / 10.05 * scale
    d.rounded_rectangle([sx - 8, sy - 12, sx + b2 + 70, sy + 24], radius=7, fill=(15, 23, 42, 210))
    d.line([(sx, sy + 10), (sx + b2, sy + 10)], fill=(255, 255, 255, 255), width=3)
    d.text((sx + b2 + 8, sy - 2), f"{distance_km} km", font=get_font(15, bold=True), fill=(255, 255, 255, 255))


def make_header(width, title, subtitle):
    bar = Image.new("RGBA", (width, 82), (15, 23, 42, 255))
    d = ImageDraw.Draw(bar)
    d.text((24, 12), title, font=get_font(26, bold=True), fill=(248, 250, 252, 255))
    d.text((24, 48), subtitle, font=get_font(17, bold=False), fill=(148, 163, 184, 255))
    d.line([(0, 80), (width, 80)], fill=(56, 189, 248, 210), width=3)
    return bar


def make_side(width, height, heading, items):
    panel = Image.new("RGBA", (width, height), (15, 23, 42, 255))
    d = ImageDraw.Draw(panel)
    d.line([(0, 0), (0, height)], fill=(51, 65, 85, 255), width=3)
    d.text((22, 18), heading, font=get_font(22, bold=True), fill=(56, 189, 248, 255))
    y = 60
    ft, fd = get_font(18, bold=True), get_font(15, bold=False)
    for col, t, desc in items:
        d.rounded_rectangle([22, y + 4, 38, y + 20], radius=4, fill=hex_to_rgba(col, 255), outline=(255, 255, 255, 180), width=1)
        d.text((48, y), t, font=ft, fill=(241, 245, 249, 255))
        y += 26
        line = ""
        for ch in desc:
            line += ch
            if d.textlength(line, font=fd) > width - 66:
                d.text((48, y), line, font=fd, fill=(148, 163, 184, 255))
                y += 20
                line = ""
        if line:
            d.text((48, y), line, font=fd, fill=(148, 163, 184, 255))
            y += 22
        y += 8
        if y > height - 25:
            break
    return panel


def save_out(canvas, ov, title, subtitle, side_heading, items, fname):
    comp = Image.alpha_composite(canvas, ov)
    side = make_side(530, comp.height, side_heading, items)
    body = Image.new("RGBA", (comp.width + 530, comp.height), (15, 23, 42, 255))
    body.paste(comp, (0, 0))
    body.paste(side, (comp.width, 0))
    hdr = make_header(body.width, title, subtitle)
    total = Image.new("RGBA", (body.width, hdr.height + body.height), (15, 23, 42, 255))
    total.paste(hdr, (0, 0))
    total.paste(body, (0, hdr.height))
    out = os.path.join(RENDERS_DIR, fname)
    meta = build_meta()
    info = PngInfo()
    info.add_text("Title", title)
    info.add_text("Source", "content/*.json")
    info.add_text("ContentHash", meta.get("contentHash", ""))
    info.add_text("BuildId", meta.get("buildId", ""))
    total.convert("RGB").save(out, pnginfo=info)
    sidecar = {
        "file": fname,
        "sha256": file_sha256(out),
        "title": title,
        "subtitle": subtitle,
        "sideHeading": side_heading,
        "renderer": "scripts/render_maps.py",
        "schemaVersion": meta.get("schemaVersion"),
        "contentVersions": meta.get("contentVersions", {}),
        "contentHash": meta.get("contentHash", ""),
        "buildId": meta.get("buildId", ""),
    }
    with open(os.path.join(RENDERS_DIR, fname[:-4] + ".json"), "w", encoding="utf-8", newline="\n") as f:
        json.dump(sidecar, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print("Generated:", out, total.size)


def draw_shorelines_layer(ov, shorelines, scale, offset, max_phase=5):
    if not shorelines:
        return
    d = ImageDraw.Draw(ov, "RGBA")
    style_map = {
        "quay_urban": ((250, 204, 21, 235), False, 4),
        "quay_port": ((249, 115, 22, 235), False, 5),
        "quay_mixed": ((56, 189, 248, 225), False, 4),
        "natural_shore": ((52, 211, 153, 210), True, 3),
    }
    for sh in shorelines:
        if not sh.get("phase", 5) <= max_phase < (sh.get("retirePhase") or 6):
            continue
        pts = tx_pts(sh.get("coords", []), scale, offset)
        if len(pts) < 2:
            continue
        col, is_dash, base_w = style_map.get(sh.get("shoreClass"), ((56, 189, 248, 210), False, 3))
        w = max(2, int(round(base_w * min(1.3, scale * 0.72))))
        for i in range(len(pts) - 1):
            if is_dash:
                draw_dashed(d, pts[i], pts[i + 1], col, width=w, dash=8, gap=6)
            else:
                d.line([pts[i], pts[i + 1]], fill=(15, 23, 42, 200), width=w + 2)
                d.line([pts[i], pts[i + 1]], fill=col, width=w)


def draw_traffic_layer(ov, feats, sub_map, scale, offset, max_phase=5, label_major=True, dim_lines=False):
    d = ImageDraw.Draw(ov, "RGBA")
    placed = []
    order = {"road_alley": 0, "road_local": 1, "road_collector": 2, "road_greenway": 2.5, "road_arterial": 3, "road_express": 4, "road_highway": 5}
    vis = [f for f in feats if f["phase"] <= max_phase]
    vis.sort(key=lambda f: (105 if f["subType"] == "road_interchange" else (99 if f["type"] == "point" else order.get(f["subType"], 10))))

    for f in vis:
        pts = tx_pts(f["coords"], scale, offset)
        if f["type"] == "polyline":
            pts = smooth_pts(pts, 4.0 * scale)
        meta = sub_map.get(f["subType"], {"width": 3, "color": f["color"]})
        w = max(2, int(round(meta["width"] * (scale * 0.72))))
        a = 175 if dim_lines else 245
        line_hex = "#38bdf8" if (f.get("style") == "tunnel" and f["subType"] == "road_express") else f.get("color", meta["color"])
        col = hex_to_rgba(line_hex, a)
        if f["type"] == "polyline":
            st = f.get("style", "solid")
            if meta["id"] in ("road_highway", "air_runway") and not dim_lines:
                for i in range(len(pts) - 1):
                    d.line([pts[i], pts[i + 1]], fill=(15, 23, 42, 220), width=w + 4)
            if st in ("tunnel", "dashed", "greenway"):
                dash_len = 8 if st == "greenway" else 12
                gap_len = 6 if st == "greenway" else 8
                for i in range(len(pts) - 1):
                    draw_dashed(d, pts[i], pts[i + 1], col, width=w, dash=dash_len, gap=gap_len)
            elif st == "rail":
                for i in range(len(pts) - 1):
                    d.line([pts[i], pts[i + 1]], fill=col, width=w)
                    draw_dashed(d, pts[i], pts[i + 1], (255, 255, 255, a), width=max(1, w // 2), dash=8, gap=10)
            elif st == "elevated":
                # 双层共线：先铺暖灰浅金地面辅道路基，再叠快速路主线（与前端同序）。
                for i in range(len(pts) - 1):
                    d.line([pts[i], pts[i + 1]], fill=(250, 204, 21, a), width=w + 5)
                for i in range(len(pts) - 1):
                    d.line([pts[i], pts[i + 1]], fill=col, width=w)
            else:
                for i in range(len(pts) - 1):
                    d.line([pts[i], pts[i + 1]], fill=col, width=w)
            if label_major and f["subType"] not in ("road_local", "road_alley", "road_greenway") and len(pts) >= 2:
                m = pts[len(pts) // 2]
                if 30 <= m[0] <= ov.width - 30 and 30 <= m[1] <= ov.height - 30:
                    draw_badge(d, m[0], m[1], f["id"], (15, 23, 42, 210), text_rgba=hex_to_rgba(line_hex, 255), font=get_font(12, bold=True), pad_x=4, pad_y=2, placed=placed)
        elif f["type"] == "point" and not dim_lines:
            px, py = pts[0]
            if 0 <= px <= ov.width and 0 <= py <= ov.height:
                if f["subType"] == "road_interchange":
                    sz = 18 if scale > 1.2 else 15
                    diam = [(px, py - sz), (px + sz, py), (px, py + sz), (px - sz, py)]
                    d.polygon(diam, fill=hex_to_rgba(f.get("color", "#f97316"), 245), outline=(255, 255, 255, 255))
                    d.line(diam + [diam[0]], fill=(255, 255, 255, 255), width=2)
                    code = f.get("icCode", "立交")
                    cf = get_font(11 if len(code) <= 2 else 10, bold=True)
                    bb = d.textbbox((0, 0), code, font=cf)
                    d.text((px - (bb[2] - bb[0]) / 2, py - (bb[3] - bb[1]) / 2 - 1), code, fill=(255, 255, 255, 255), font=cf)
                    draw_badge(d, px + 26, py - 20, f["id"], (15, 23, 42, 235), text_rgba=(253, 224, 71, 255), font=get_font(12, bold=True), pad_x=4, pad_y=2, placed=placed)
                else:
                    d.ellipse([px - 10, py - 10, px + 10, py + 10], fill=col, outline=(255, 255, 255, 240), width=2)
                    draw_badge(d, px + 22, py - 14, f["id"], (15, 23, 42, 230), font=get_font(13, bold=True), pad_x=5, pad_y=2, placed=placed)


def main():
    with open(os.path.join(CONTENT_DIR, "strategy.json"), encoding="utf-8") as f:
        strategy = json.load(f)
    with open(os.path.join(CONTENT_DIR, "traffic.json"), encoding="utf-8") as f:
        traffic = json.load(f)
    zoning = content_store.load_dataset(CONTENT_DIR, "zoning")

    im_4k = Image.open(os.path.join(BASE_DIR, "assets", "map-full-4k.jpg"))
    sub_map = {s["id"]: s for s in traffic["subTypes"]}

    # 01: Macro Strategy v3.0
    c1, sc1, of1 = prepare_crop(im_4k, (0, 0, 1600, 1600), out_w=1560, brightness=0.88)
    ov1 = Image.new("RGBA", c1.size, (0, 0, 0, 0))
    d1 = ImageDraw.Draw(ov1, "RGBA")
    badges1 = Image.new("RGBA", ov1.size)
    badge_draw1 = ImageDraw.Draw(badges1)
    placed1 = []
    order1 = {"circles": 0, "eco": 1, "wind": 2, "arrows": 3, "gateways": 4}
    for f in sorted(strategy["features"], key=lambda x: order1.get(x["layer"], 9)):
        pts = tx_pts(f["coords"], sc1, of1)
        if f["type"] == "polygon":
            if f["layer"] == "circles":
                fill_mask = Image.new("L", ov1.size)
                mask_draw = ImageDraw.Draw(fill_mask)
                outlines = []
                for outer, *holes in polygon_rings(f):
                    exterior = tx_pts(outer, sc1, of1)
                    interiors = [tx_pts(hole, sc1, of1) for hole in holes]
                    mask_draw.polygon(exterior, fill=255)
                    for interior in interiors:
                        mask_draw.polygon(interior, fill=0)
                    outlines.extend([exterior, *interiors])
                ov1.paste(hex_to_rgba(f["color"], 74), mask=fill_mask)
                for ring in outlines:
                    d1.line(ring + [ring[0]], fill=hex_to_rgba(f["color"], 190), width=2)
            else:
                d1.polygon(pts, fill=hex_to_rgba(f["color"], 65))
                d1.line(pts + [pts[0]], fill=hex_to_rgba(f["color"], 220), width=4)
            cx, cy = tx_pts([f["labelAt"]], sc1, of1)[0] if "labelAt" in f else poly_centroid(pts)
            draw_badge(badge_draw1, cx, cy, f["name"], hex_to_rgba(f["color"], 215), font=get_font(15, bold=True), placed=placed1)
        elif f["type"] == "polyline":
            pts = smooth_pts(pts, 4.0 * sc1)
            for i in range(len(pts) - 1):
                if f.get("style") == "dashed":
                    draw_dashed(d1, pts[i], pts[i + 1], hex_to_rgba(f["color"], 240), width=6)
                else:
                    d1.line([pts[i], pts[i + 1]], fill=hex_to_rgba(f["color"], 240), width=6)
            draw_arrow(d1, pts[-2], pts[-1], hex_to_rgba(f["color"], 250), width=6, head=18)
            m = pts[len(pts) // 2]
            draw_badge(badge_draw1, m[0], m[1], f["name"].split("：")[0], (15, 23, 42, 230), text_rgba=hex_to_rgba(f["color"], 255), font=get_font(14, bold=True), placed=placed1)
        elif f["type"] == "point":
            px, py = pts[0]
            px_clamp = max(20, min(ov1.width - 20, px))
            py_clamp = max(20, min(ov1.height - 20, py))
            d1.ellipse([px_clamp - 12, py_clamp - 12, px_clamp + 12, py_clamp + 12], fill=hex_to_rgba(f["color"], 255), outline=(255, 255, 255, 250), width=3)
            draw_badge(badge_draw1, max(75, min(ov1.width - 75, px_clamp - 36)), py_clamp - 22, f["name"].split(" ", 1)[-1], (15, 23, 42, 240), text_rgba=hex_to_rgba(f["color"], 255), font=get_font(15, bold=True), placed=placed1)
    draw_chrome(ov1, (0, 0, 1600, 1600), sc1, of1, show_wind=True)
    save_out(
        c1, Image.alpha_composite(ov1, badges1),
        "01｜宣彤市宏观发展策略 v3.1：九大行政区与八大门户总图",
        "对应交互网页：index.html | 宣湾、东峡水道、镜湾、西津水道 | 西原区空港与东溟区重工",
        "宣彤市九大行政区与八大门户",
        [
            ("#f59e0b", "S1 彤湾区 (P1起步老城)", "双山坊/老港湾；拆默认高速顺宣湾建弧形老城，云屏山脊插风机。"),
            ("#3b82f6", "S2/S3 宣中区 & 东湾区 (P2)", "宣中建主CBD。北涧过渡工业在P4前退出；东湾区顺岸展开。"),
            ("#06b6d4", "S4/S5 镜湾区 & 晴澜区 (P3)", "镜湾建宣彤大学城与南洋深水港；白沙洲东侧建晴澜阳光海岸。"),
            ("#10b981", "S6/S7 东峡区 & 山阳区 (P4)", "跨东峡建河口新都与东屿岛；山阳区建北环会展城、月牙游艇湾与苍岭半山。"),
            ("#8b5cf6", "S8 西原区 (P5上风空港极)", "宣彤云翼国际机场 + 映心湖农庄，起降完全避开市区高楼。"),
            ("#ef4444", "S9 东溟区 (P5下风重工极)", "双镜湖重工园 + 东溟能源港，接 GW_NE，黑烟 1km 内直出地图外。"),
            ("#38bdf8", "GW_* 自建 8 大边界门户", "西津、西津北高速、西津北航、南洋南高速、南洋航、晴澜、东峡、东溟货运门户全图协同。")
        ],
        "01_宏观策略_五阶段扩张与风向总图.png"
    )

    # 02: Organic Traffic v3.4 P1-P2 Fine Detail
    crop2 = (75, 420, 1065, 1085)
    c2, sc2, of2 = prepare_crop(im_4k, crop2, out_w=1560, brightness=0.64)
    ov2 = Image.new("RGBA", c2.size, (0, 0, 0, 0))
    draw_shorelines_layer(ov2, traffic.get("shorelines", []), sc2, of2, max_phase=2)
    draw_traffic_layer(ov2, traffic["features"], sub_map, sc2, of2, max_phase=2, label_major=True)
    draw_chrome(ov2, crop2, sc2, of2, show_wind=False)
    tver = traffic.get("meta", {}).get("version", "3.6")
    save_out(
        c2, ov2,
        f"02｜宣彤市交通专精 v{tver} (P1-P2细部)：彤湾街坊 · 西津至东湾咀地面快速路",
        "对应交互网页：city.html?mode=traffic (橙立交=高速降快路 | 红立交=快路降大道 | 黄环岛=大道接支道)",
        f"v{tver} P1-P2 施工落地要点",
        [
            ("#f97316", "① P1 沿最终走廊接西津门户", "从西津门户 (82,780) 经 (165,805)、云屏 (445,872) 先铺双车道接双山大道，P2 原位拓宽与升立交。"),
            ("#fb7185", "② 双山东 (620,868) 紧凑菱形", "P1 临时环岛旁留空。P2 地面高速直通东湾咀，双山大道跨线接四角匝道。中环支线从 (255,845) 单独抬升。"),
            ("#facc15", "③ 双山大道与望霞麓路绕避东彤山", "双山大道在 (611,834) 穿望霞麓路后接南口环岛。望霞麓路沿山南缘继续向东接东彤山道，社区内部用普通道路切分。"),
            ("#38bdf8", "④ 西津货站专用联络路 (P2)", "西津疏港高速北段 (148,735) 跨货铁立交直连西津集疏环路 (192,768)；中环滨海堤岸路陆侧退线留步道。"),
            ("#e2e8f0", "⑤ 两片住宅各留一个新入口", "先在 (649,845) 向南接东侧弧街，再从 (562,845) 接西林小环。两口错开北侧小街，公园内外圈保留。"),
            (sub_map["road_greenway"]["color"], "滨水绿道", "宣湾南岸绿道沿陆侧绿带连续铺设，码头和沙滩由短步道接入。"),
            ("#818cf8", "[西津轻货港区] P2北向海运分流", "宣彤港·西津轻货港区经西津疏港高速北段转港区接线，航道直出西津北航门 GW_NW_SEA。")
        ],
        "02_交通专精_P1至P2有机路网细部图.png"
    )

    # 03: Organic Traffic v3.4 P1-P5 Full Multimodal
    collector_cnt = sum(1 for f in traffic["features"] if f.get("subType") == "road_collector")
    ic_cnt = sum(1 for f in traffic["features"] if f.get("subType") == "road_interchange")
    c3, sc3, of3 = prepare_crop(im_4k, (0, 0, 1600, 1600), out_w=1560, brightness=0.52)
    ov3 = Image.new("RGBA", c3.size, (0, 0, 0, 0))
    d3_gw = ImageDraw.Draw(ov3, "RGBA")
    for gf in strategy["features"]:
        if gf["layer"] == "gateways" and gf["id"] != "GW_NW_SEA":
            px, py = tx_pts(gf["coords"], sc3, of3)[0]
            px = max(20, min(ov3.width - 20, px))
            py = max(20, min(ov3.height - 20, py))
            d3_gw.ellipse([px - 11, py - 11, px + 11, py + 11], fill=(15, 23, 42, 235), outline=hex_to_rgba(gf["color"], 255), width=3)
            draw_badge(d3_gw, max(65, min(ov3.width - 65, px - 28)), py - 20, gf["id"], (15, 23, 42, 235), text_rgba=hex_to_rgba(gf["color"], 255), font=get_font(14, bold=True))
    draw_shorelines_layer(ov3, traffic.get("shorelines", []), sc3, of3, max_phase=5)
    feats_03 = [f for f in traffic["features"] if f.get("subType") not in ("transit_bus", "transit_microbus")]
    draw_traffic_layer(ov3, feats_03, sub_map, sc3, of3, max_phase=5, label_major=True)
    draw_chrome(ov3, (0, 0, 1600, 1600), sc3, of3, show_wind=True)
    save_out(
        c3, ov3,
        f"03｜宣彤市交通专精 v{tver} (P1-P5全景)：零断头S2外环 · 晴峡直连 · {ic_cnt}立交",
        "对应交互网页：city.html?mode=traffic（街坊路、九区岸线、宣铁与宣渡）",
        f"宣彤市现代综合交通体系 (v{tver})",
        [
            ("#f97316", f"[{ic_cnt} 处立交与环岛] 分期落地", "西津到东湾咀走地面高速，横路单独跨线。中环支线和东湾咀以东采用高架共线。镜湾北短跨学府大道后落地。"),
            ("#facc15", "[P3 东镜先行 · 晴澜门户起步]", "P3 先通东镜大道与云屏山隧道；晴澜先由晴澜门户独立起步，白沙洲大桥按避让双红线跨峡方案预留。"),
            ("#38bdf8", f"[全城 {collector_cnt} 条支道 · 滨水退线]", "中环堤岸与澄江滨江大道退至干燥内侧台地（0 处入水）；西津与东溟新增货站专用联络路。"),
            ("#2563eb", "[P4 东峡先通生活桥]", "先建澄江生活桥和西津大桥。东站公交走东岸接线，北侧东峡大桥和宣湾海底隧道按需启用。"),
            ("#06b6d4", "[纯数字地铁+电车] 1/2/3/4号线 & T1-T5", "1/2/3/4号线与 T1–T5 覆盖全城；宣铁 S2 晴澜段经湿地另行复核，晴澜开区无需等待铁路。"),
            ("#c084fc", "[云翼机场+东溟独立运转]", "空港快速路短桥避水、航站楼与机场站退离跑道中心线至 (225,1215) 试摆；东溟可先依赖东溟门户独立运转。")
        ],
        "03_交通专精_P1至P5全图综合交通图.png"
    )

    # Zoning selection is driven by the same phase and color table as the workbench.
    zt_map = {z["id"]: z for z in zoning["zoneTypes"]}
    zoning_version = zoning["meta"]["version"]
    zoning_views = {view["id"]: view["bbox"] for view in zoning["meta"]["ui"]["views"]}
    def render_zoning_png(phase, crop_box, fname, title, subtitle, heading, items, overview=False):
        cz, scz, ofz = prepare_crop(im_4k, crop_box, out_w=1560, brightness=0.72)
        ovz = Image.new("RGBA", cz.size, (0, 0, 0, 0))
        dz = ImageDraw.Draw(ovz, "RGBA")
        placed = []

        if phase >= 3:
            for feature in strategy["features"]:
                if feature.get("layer") == "eco":
                    boundary = tx_pts(feature["coords"], scz, ofz)
                    dz.polygon(boundary, fill=(5, 150, 105, 32))
                    dz.line(boundary + [boundary[0]], fill=(52, 211, 153, 238), width=3)

        blocks = [b for b in zoning["blocks"] if b["phase"] <= phase < (b.get("retirePhase") or 6)]
        for b in blocks:
            pts = tx_pts(b["coords"], scz, ofz)
            col = zt_map[b["zoneType"]]["color"]
            dz.polygon(pts, fill=hex_to_rgba(col, 158))
            dz.line(pts + [pts[0]], fill=hex_to_rgba(col, 240), width=1 if overview else 2)

        # 2. Road underlay + P1->P2 IC_P1_TRUMPET interchange reserve ring
        draw_traffic_layer(ovz, [r for r in traffic["features"] if r["category"] == "road"], sub_map, scz, ofz, max_phase=phase, label_major=False, dim_lines=True)
        if phase == 5:
            airfield = [f for f in traffic["features"] if f["id"] == "AIR_RWY"]
            draw_traffic_layer(ovz, airfield, sub_map, scz, ofz, max_phase=phase, label_major=False)
        ic_p1 = next((f for f in traffic["features"] if f.get("id") == "IC_P1_TRUMPET"), None)
        ic_pt = ic_p1["coords"][0] if ic_p1 and ic_p1.get("coords") else [680, 852]
        ic_x, ic_y = tx_pts([ic_pt], scz, ofz)[0]
        ic_r = 22.0 * scz
        if 0 <= ic_x <= ovz.width and 0 <= ic_y <= ovz.height:
            dz.ellipse([ic_x - ic_r, ic_y - ic_r, ic_x + ic_r, ic_y + ic_r], fill=(249, 115, 22, 32), outline=(251, 146, 60, 220), width=3)

        if overview:
            for f in strategy["features"]:
                if f.get("layer") != "circles" or f["phase"] > phase:
                    continue
                x, y = tx_pts([f["labelAt"]], scz, ofz)[0] if "labelAt" in f else poly_centroid(tx_pts(f["coords"], scz, ofz))
                name = f["name"].split()[1]
                draw_badge(dz, x, y, name, (15, 23, 42, 238), font=get_font(20), placed=placed)
        else:
            lbl_font_blk = get_font(13 if phase == 2 else 14, bold=True)
            lbl_font_fac = get_font(12 if phase == 2 else 13, bold=True)
            for fac in zoning["facilities"]:
                if not fac["phase"] <= phase < (fac.get("retirePhase") or 6):
                    continue
                px, py = tx_pts(fac["coords"], scz, ofz)[0]
                if 15 <= px <= ovz.width - 15 and 15 <= py <= ovz.height - 15:
                    dz.ellipse([px - 7, py - 7, px + 7, py + 7], fill=hex_to_rgba(fac["color"], 255), outline=(255, 255, 255, 245), width=2)
                    ftxt = fac.get("shortName") or fac["name"].split("(")[0].strip()[:6]
                    draw_badge(dz, px, py - 15, ftxt, (15, 23, 42, 235), font=lbl_font_fac, pad_x=4, pad_y=2, placed=placed)
            for b in blocks:
                if b.get("district"):
                    continue
                cx, cy = poly_centroid(tx_pts(b["coords"], scz, ofz))
                if 30 <= cx <= ovz.width - 30 and 30 <= cy <= ovz.height - 30:
                    col = zt_map[b["zoneType"]]["color"]
                    lbl_txt = b.get("shortName") or b["name"].split("[")[0][:6]
                    draw_badge(dz, cx, cy, lbl_txt, hex_to_rgba(col, 215), font=lbl_font_blk, pad_x=5, pad_y=2, placed=placed)

        draw_chrome(ovz, crop_box, scz, ofz, show_wind=True)
        save_out(cz, ovz, title, subtitle, heading, items, fname)

    # 04: Zoning P1
    render_zoning_png(
        1, zoning_views.get("p1", (505, 628, 815, 935)),
        "04_区域专精_P1起步期街区涂色与公共设施摆位图.png",
        f"04｜区域专精 v{zoning_version} · P1 彤湾起步",
        "0–5,000 人开局对照 · 弧形街坊、双山公园与立交预留",
        "P1 有机弧形涂色与摆位要点",
        [
            ("#10b981", "弧形滨海公园 + 双山公园", "临海第一排严守公园绿带抬地价；西宣山/东彤山 100% 保留严禁推平。"),
            ("#38bdf8", "低密滨海水街 & 弧形商住坊", "顺着主干道 AR_S1_ARC 铺商住混合（两侧空1格种树留电车位），海湾放低密小店。"),
            ("#22c55e", "弧湾中密排屋 & 南麓别墅带", "扇形中密排屋快速冲人口稳税收；最安静的山脚缓坡放低密别墅（避开 IC_P1_TRUMPET）。"),
            ("#eab308", "东北下风角临时工业 [P2洗白]", "顺东北海岸弧线暂放小工业，西南风把烟吹向海面；P2 西拓后立刻拆掉改办公！"),
            ("#38bdf8", "小学、中学、诊所与消防", "小学沿安静支道布置，校门与接送车分开，先开社区诊所及消防出动口。"),
            ("#2dd4bf", "101路与东彤山接驳预留", "先用小公交串双山坊、望霞里和西宣山南麓。选好站台及过街点，再向东接东彤山东麓。")
        ]
    )

    # 05: Zoning P2
    render_zoning_png(
        2, (75, 408, 1055, 1145),
        "05_区域专精_P2西拓与主CBD街区涂色及设施全图.png",
        f"05｜区域专精 v{zoning_version} · P2 宣中与东湾",
        "5,000–25,000 人对照 · 中环金融城、西津门户与东湾半岛",
        "P2 街坊与设施要点",
        [
            ("#7e22ce", "临海摩天主核 + 南麓多层办公", "中环码头至宣彤站布局全市唯一临海摩天群；云屏北麓与西缘用低密办公隔开快速路和货运噪音。"),
            ("#1d4ed8", "站口商业裙房 + 西翼商业中心", "宣彤站口留换乘商业广场，西翼用商业综合体向海滨水街降高过渡，送货车走背街支路。"),
            ("#15803d", "TOD 滨海高层公寓 (步行通勤)", "紧挨中央站与西宣山公园，白领步行坐火车/电车上班不买私家车。"),
            ("#14b8a6", "东湾山海半岛", "顺海岸弧线与南坡等高线安排滨海礁石绿带、水街、梯田排屋和半山别墅。"),
            ("#eab308", "北涧过渡工业与西津货车环", "P2–P3 为过渡期。P4 山阳启建前退出西北工业和高排放设施，先联调西津门户接替容量。"),
            ("#d97706", "西南洁净良田 & 山麓林场", "严格避开 ECO_S 生态红线与心形湖，自产粮食木材零污染省进口费。"),
            ("#a855f7", "校、医与消防同步布局", "宣彤市政厅与中心医院服务宣中和彤湾，东湾半岛布置本区小学、诊所和消防站。"),
            ("#60a5fa", "宣彤站与两翼换乘", "宣彤站接城际、T1 及 BRT 1路，西门户设置客货独立通路，东湾用电车和小公交连接半山。")
        ]
    )

    district_maps = [
        (3, "s4", "镜湾区", [
            ("#60a5fa", "宣彤南站与东镜换乘", "先接宣铁 S2 线镜湾段、2号线和 T2，T1 从东湾延入东镜换乘。"),
            ("#a78bfa", "学府谷与杏林园", "沿博学街、杏林坊路设置大学、学校、基层医疗和教学医院。"),
            ("#34d399", "环湖绿道和滨水公园", "社区游园与环湖公园接通；镜湾内湾禁排污、禁布工业货运港。"),
            ("#f59e0b", "南洋港铁联运", "在南洋外海核对靠泊点，先摆货站与陆侧堆场，卡车走南洋疏港大道。"),
        ]),
        (3, "s5", "晴澜区", [
            ("#60a5fa", "晴澜湾换乘中心", "先由晴澜门户公交和 T5 开区，P4 换乘 4号线；跨湿地快铁待定线。"),
            ("#a78bfa", "白沙坊、听涛街生活配套", "住宅两端配小学和基层医疗，初中、消防与社区配套按入住启用。"),
            ("#34d399", "海滨公园与白沙洲东缘", "海滨绿道串联听涛社区公园，湿地红线外布置观鸟入口与游客设施。"),
        ]),
        (4, "s6", "东峡区", [
            ("#60a5fa", "宣彤东站与东屿桥头", "东站接宣铁 S1 线、1号线、4号线、T4 和宣渡 F2，P5 再接 3号线。"),
            ("#a78bfa", "河口新都公共设施", "站前留步行广场，面向北麓和东门住区布学校、医院与社区服务。"),
            ("#34d399", "澄江两岸与东门社区公园", "滨水用耐淹绿地和高位步道，内陆住区配步行可达的小公园。"),
        ]),
        (4, "s7", "山阳区", [
            ("#60a5fa", "北环会展城与月牙湾", "1号线、2号线及 T3 线连接会展与月牙湾，轮渡由陆侧步行换乘。"),
            ("#2dd4bf", "苍岭半山接驳", "山脚停车换乘，半山用小巴接电车，配套沿等高线分段建设。"),
            ("#34d399", "月牙湾滨水公园", "保护自然岸坡，游艇、轮渡和滨水绿道各有连续通行空间。"),
        ]),
        (5, "s8", "西原区", [
            ("#60a5fa", "宣彤机场站与航站楼", "先摆跑道、滑行道和航站楼，再定宣铁 S2 线、3号线及公交落客。"),
            ("#f59e0b", "行李客流与航空货运", "预留物流专用入口，急救和消防随机场试摆定位。"),
            ("#65a30d", "映心湖农林与净空", "湖岸现状保留，农林范围及低层建筑按净空、噪声和鸟击复核。"),
        ]),
        (5, "s9", "东溟区", [
            ("#f59e0b", "重载货铁与待车区", "编组站先接东溟货运门户，重卡从园内排队与查验。"),
            ("#f97316", "工业消防与工业污水", "先开特勤消防、事故水收集和预处理，再分期开工投产。"),
            ("#60a5fa", "东溟能源港陆侧预留", "先核航线、水深与专用疏港路，港口启用前由铁路与高速承担货运。"),
            ("#65a30d", "双镜湖岸防护", "保留植被及事故水隔离，工艺排水与场地雨水分开。"),
        ]),
    ]
    for number, (phase, view, district, items) in enumerate(district_maps, start=6):
        render_zoning_png(
            phase, zoning_views[view], f"{number:02d}_区域专精_P{phase}{district}设施选址图.png",
            f"{number:02d}｜区域专精 v{zoning_version} · P{phase} {district}",
            "对应交互网页 city.html?mode=zoning · 圆点为设施或入口位置，色块为用地范围",
            f"{district}开工顺序与接入", items,
        )
    colors = [(item["color"], item["name"], "") for item in zoning["zoneTypes"]]
    render_zoning_png(
        5, zoning_views["all"], "12_区域专精_P1至P5全城用地分区总图.png",
        f"12｜区域专精 v{zoning_version} · P1–P5 全城用地分区",
        "九区用地随现有路网铺展 · 水体、山体、保护区与路权保留",
        "用地分区色卡", colors, overview=True,
    )
    if "s2n" in zoning_views:
        render_zoning_png(
            4, zoning_views["s2n"], "13_区域专精_P4北涧退工与岸线修复图.png",
            f"13｜区域专精 v{zoning_version} · P4 北涧退工与岸线修复",
            "P4 前完成西北污染源退出 · 先落实公用设施接替，再开放修复岸线",
            "北涧北岸分期",
            [
                ("#65a30d", "退工修复缓冲地", "退出工业、燃气与焚烧，关闭旧污水排放和轻货港作业，按实际场地开展修复。"),
                ("#10b981", "北涧北岸公共岸线", "沿北涧北岸路和普通街道分段开放，先完成场地安全、维护与步行接入验收。"),
                ("#60a5fa", "西津门户市政接替", "P3 联调外部电力、污水外输和封闭环卫转运。通过接替验收后启动山阳开发。"),
            ],
        )
        render_zoning_png(
            4, (584, 1210, 923, 1513), "14_区域专精_P4镜南半岛与杏林南岸设施图.png",
            f"14｜区域专精 v{zoning_version} · P4 镜南半岛与杏林南岸",
            "杏林南岸先接 P3 支路 · 镜南半岛随 P4 跨海大道和应急通道启用",
            "镜湾南部半岛建设",
            [
                ("#22c55e", "杏林南岸 P3 街坊", "杏林南岸路和杏林南街组织中密住区，公交接杏林园与教学医院。"),
                ("#86efac", "镜南半岛 P4 街坊", "跨海大道、应急出路和排水验收后，按路侧台地建设低密住区。"),
                ("#a78bfa", "卫生及社区服务", "卫生服务、托育与邻里活动随首批住宅同步，桥梁条件复核后启用。"),
                ("#65a30d", "外围海岸保留", "临水低地留绿地和自然排水，外围远期范围待实测坡度后复核。"),
            ],
        )

    # 15 & 16: Dedicated Transit Network Maps
    def render_transit_png(max_phase, crop_box, fname, title, subtitle, heading, items):
        ct, sct, oft = prepare_crop(im_4k, crop_box, out_w=1560, brightness=0.52)
        ovt = Image.new("RGBA", ct.size, (0, 0, 0, 0))
        dt = ImageDraw.Draw(ovt, "RGBA")
        draw_shorelines_layer(ovt, traffic.get("shorelines", []), sct, oft, max_phase=max_phase)
        roads_only = [f for f in traffic["features"] if f.get("category") == "road" and f.get("type") == "polyline"]
        draw_traffic_layer(ovt, roads_only, sub_map, sct, oft, max_phase=max_phase, label_major=False, dim_lines=True)

        layer_order = [
            ("transit_microbus", 2),
            ("transit_bus", 3),
            ("transit_brt", 5),
            ("transit_tram", 4),
            ("rail_freight", 4),
            ("rail_intercity", 5),
            ("transit_metro", 5),
            ("water_ferry", 3),
        ]
        placed_t = []
        f_lbl = get_font(12, bold=True)
        for sub_id, width in layer_order:
            for f in traffic["features"]:
                if f.get("subType") != sub_id or f.get("type") != "polyline" or f.get("phase", 9) > max_phase:
                    continue
                pts = smooth_pts(tx_pts(f["coords"], sct, oft), 4.0 * sct)
                col = hex_to_rgba(f.get("color", sub_map[sub_id]["color"]), 235 if sub_id != "transit_microbus" else 195)
                if sub_id in ("transit_metro", "water_ferry"):
                    for i in range(len(pts) - 1):
                        draw_dashed(dt, pts[i], pts[i + 1], col, width=width, dash=12, gap=7)
                elif sub_id in ("rail_intercity", "rail_freight"):
                    dt.line(pts, fill=col, width=width, joint="curve")
                    for i in range(len(pts) - 1):
                        draw_dashed(dt, pts[i], pts[i + 1], (255, 255, 255, 210), width=max(1, width // 2), dash=7, gap=9)
                else:
                    if sub_id == "transit_brt":
                        dt.line(pts, fill=(15, 23, 42, 220), width=width + 3, joint="curve")
                    dt.line(pts, fill=col, width=width, joint="curve")
                # Draw stops / stations
                for st in (f.get("stops") or f.get("stations") or []):
                    sx, sy = tx_pts([st["at"]], sct, oft)[0]
                    if 0 <= sx < ovt.width and 0 <= sy < ovt.height:
                        r_st = 3 if sub_id in ("transit_brt", "transit_metro", "transit_tram", "rail_intercity") else 2
                        dt.ellipse([sx - r_st, sy - r_st, sx + r_st, sy + r_st], fill=(255, 255, 255, 240), outline=col, width=1)
                if sub_id in ("transit_brt", "transit_metro", "transit_tram", "rail_intercity", "rail_freight") and not f.get("isLead") and pts:
                    mx, my = pts[len(pts) // 2]
                    if 24 <= mx <= ovt.width - 24 and 24 <= my <= ovt.height - 24:
                        lbl = f.get("routeCode") or f.get("shortName") or f["name"].split("（")[0]
                        draw_badge(dt, mx, my, lbl, hex_to_rgba(f.get("color", sub_map[sub_id]["color"]), 225), font=f_lbl, placed=placed_t)

        # Depots & Yards (color-coded squares)
        for f in traffic["features"]:
            if f.get("depot") is True and f.get("phase", 9) <= max_phase:
                px, py = tx_pts(f["coords"], sct, oft)[0]
                if 0 <= px < ovt.width and 0 <= py < ovt.height:
                    dcol = hex_to_rgba(f.get("color", "#fb923c"), 250)
                    dt.rectangle([px - 6, py - 6, px + 6, py + 6], fill=dcol, outline=(255, 255, 255, 255), width=2)
                    draw_badge(dt, px, py - 14, f.get("shortName") or f["id"], (15, 23, 42, 225), text_rgba=(248, 250, 252, 255), font=f_lbl, placed=placed_t)

        # Passenger hubs from zoning
        for fac in zoning["facilities"]:
            if fac.get("layer") == "fac_hub" and fac.get("phase", 9) <= max_phase:
                px, py = tx_pts(fac["coords"], sct, oft)[0]
                if 0 <= px < ovt.width and 0 <= py < ovt.height:
                    dt.ellipse([px - 6, py - 6, px + 6, py + 6], fill=(16, 185, 129, 245), outline=(255, 255, 255, 255), width=2)

        draw_chrome(ovt, crop_box, sct, oft, show_wind=(max_phase == 5))
        save_out(ct, ovt, title, subtitle, heading, items, fname)

    tf = traffic["features"]
    n_brt = sum(1 for f in tf if f.get("subType") == "transit_brt" and f.get("type") == "polyline")
    n_bus = sum(1 for f in tf if f.get("subType") == "transit_bus" and f.get("type") == "polyline")
    n_mic = sum(1 for f in tf if f.get("subType") == "transit_microbus" and f.get("type") == "polyline")
    n_trm = sum(1 for f in tf if f.get("subType") == "transit_tram" and f.get("type") == "polyline")
    n_met = sum(1 for f in tf if f.get("subType") == "transit_metro" and f.get("type") == "polyline")
    n_fer = sum(1 for f in tf if f.get("subType") == "water_ferry" and f.get("type") == "polyline")
    n_dep = sum(1 for f in tf if f.get("depot") is True)
    n_stp = sum(len(f.get("stops") or []) for f in tf if f.get("subType") in ("transit_brt", "transit_bus", "transit_microbus", "transit_tram"))

    render_transit_png(
        5, (0, 0, 1600, 1600), "15_公交专精_P1至P5公共交通线网总图.png",
        f"15｜宣彤市公交专精 v{tver} · P1–P5 全域公共交通线网",
        f"全网 {n_brt} BRT + {n_bus} 常规公交 + {n_mic} 微循环 + {n_trm} 电车段 + {n_met} 地铁段 + {n_fer} 水巴 · {n_dep} 停保场 · {n_stp} 站点",
        f"公共交通四级体系 (v{tver})",
        [
            ("#ef4444", f"BRT 快速公交（{n_brt} 条）", "大道公交专用道大站快线（站距 ~800m，高峰 4 分钟），快速路段不停站；BRT 6/8 随跨水快速路启用。"),
            ("#fb923c", f"常规公交 101–322路（{n_bus} 条）", "覆盖全城九区主干与次干道（站距 ~500m，高峰 6–8 分钟），与地铁/电车/BRT 无缝换乘。"),
            ("#a3e635", f"社区微循环 微1–微20路（{n_mic} 条）", "深入普通道路与半山社区（站距 ~350m，高峰 12 分钟），全线严格沿路成环 ≤ 6km。"),
            ("#eab308", f"有轨电车 T1–T5（{n_trm} 段）", "纯地面大道/支道中轴铺设（站距 ~450m），不入隧道，服务宣彤、学府谷、山阳、澄江与晴澜。"),
            ("#06b6d4", f"纯数字地铁 1–4号线（{n_met} 段）", "2号线拆分为 P3 镜湾—宣彤站与 P4 宣湾北延段；全线站点按地标与枢纽落位、零入水。"),
            ("#2563eb", "国铁 S1/S2/S3 & 货铁双网", "客铁五向拉通边界（含山阳会展与空铁过站）；货铁北西南三口联通 + 东溟港铁闭环，零进主城。"),
            ("#10b981", f"覆盖率与全方式车库（{n_dep} 座）", "9 公交 + 3 电车 + 2 地铁 + 4 铁路段全落位。建成区 500m 内 95.4%，核心 300m 内 92.0%，枢纽 100%。"),
        ],
    )
    render_transit_png(
        2, (75, 415, 1075, 1100), "16_公交专精_P1至P2南岸公交细部图.png",
        f"16｜宣彤市公交专精 v{tver} · P1–P2 南岸起步公交线网细部",
        "P1 彤湾 101/102 + 微1/微2 起步 · P2 宣中/东湾扩容 BRT 1 + T1 + 103–110 + 微3–微6",
        "P1–P2 南岸公交落地要点",
        [
            ("#ef4444", "BRT 1路（宣彤大道快线）", "串联宣彤西站—宣中西缘—宣彤站—中环金融城—双山坊—东湾咀—东湾南，大道中轴专用道运行。"),
            ("#eab308", "电车 T1 线（P2 首段）", "与宣彤大道、东湾大道同步预留中轴电车路权，P3 无缝向南延伸至东镜换乘站。"),
            ("#fb923c", "常规公交 101–110路", "101/102 P1 覆盖老城双山坊与望霞里；P2 新增 103 滨海环线、104–110 织密宣中、北涧与东湾。"),
            ("#a3e635", "社区微循环 微1–微6路", "深入双山坊、望霞里、中环、宣中西与松涛半山小街，末端直驳地铁/BRT/电车站。"),
            ("#10b981", "三座先期停保场", "P1 彤湾首末站、P2 宣中西公交电车停保场与东湾停保场全部落位对应阶段合规用地。"),
        ],
    )


if __name__ == "__main__":
    main()
