import hashlib
import json
import math
import os
from PIL import Image, ImageDraw, ImageEnhance, ImageFont
from PIL.PngImagePlugin import PngInfo

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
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
    b2 = 200.0 * scale
    d.rounded_rectangle([sx - 8, sy - 12, sx + b2 + 70, sy + 24], radius=7, fill=(15, 23, 42, 210))
    d.line([(sx, sy + 10), (sx + b2, sy + 10)], fill=(255, 255, 255, 255), width=3)
    d.text((sx + b2 + 8, sy - 2), "2 km", font=get_font(15, bold=True), fill=(255, 255, 255, 255))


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
        if sh.get("phase", 5) > max_phase:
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
    with open(os.path.join(CONTENT_DIR, "zoning.json"), encoding="utf-8") as f:
        zoning = json.load(f)

    im_4k = Image.open(os.path.join(BASE_DIR, "assets", "map-full-4k.jpg"))
    sub_map = {s["id"]: s for s in traffic["subTypes"]}

    # 01: Macro Strategy v3.0
    c1, sc1, of1 = prepare_crop(im_4k, (0, 0, 1600, 1600), out_w=1560, brightness=0.88)
    ov1 = Image.new("RGBA", c1.size, (0, 0, 0, 0))
    d1 = ImageDraw.Draw(ov1, "RGBA")
    badges1 = Image.new("RGBA", ov1.size)
    badge_draw1 = ImageDraw.Draw(badges1)
    placed1 = []
    order1 = {"eco": 0, "circles": 1, "wind": 2, "arrows": 3, "gateways": 4}
    for f in sorted(strategy["features"], key=lambda x: order1.get(x["layer"], 9)):
        pts = tx_pts(f["coords"], sc1, of1)
        if f["type"] == "polygon":
            d1.polygon(pts, fill=hex_to_rgba(f["color"], 65))
            d1.line(pts + [pts[0]], fill=hex_to_rgba(f["color"], 220), width=4)
            cx, cy = poly_centroid(pts)
            draw_badge(badge_draw1, cx, cy, f["name"], hex_to_rgba(f["color"], 215), font=get_font(15, bold=True), placed=placed1)
        elif f["type"] == "polyline":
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
            ("#3b82f6", "S2/S3 宣中区 & 东湾区 (P2)", "宣中建主CBD与北涧过渡工业；东湾区顺岸展开补齐东翼空白。"),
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
        f"02｜宣彤市交通专精 v{tver} (P1-P2细部)：P1永久接外 · S2北贯边界 · 双山东菱形",
        "对应交互网页：traffic.html (橙立交=高速降快路 | 红立交=快路降大道 | 黄环岛=大道接支道)",
        f"v{tver} P1-P2 施工落地要点",
        [
            ("#f97316", "① P1 沿最终走廊接西津门户", "从西津门户 (82,780) 经 (165,805)、云屏 (445,872) 先铺双车道接双山大道，P2 原位拓宽与升立交。"),
            ("#fb7185", "② 双山东 (680,852) 贯通主线+菱形", "P1 低速平交留地；P2 南岸山前直延东湾快速路，双山大道偏西设小型菱形立交，中环地下东端退出。"),
            ("#facc15", "③ 双山大道与望霞麓路绕避东彤山", "双山大道改走东彤山西南侧接 (680,852)；望霞麓路仅留西段接 (632,810)，东侧街坊从宣彤大道接入。"),
            ("#38bdf8", "④ 西津货站专用联络路 (P2)", "西津疏港高速北段 (148,735) 跨货铁立交直连西津集疏环路 (192,768)；中环滨海堤岸路陆侧退线留步道。"),
            ("#e2e8f0", "⑤ 普通道路 (银白 · 生态有机街坊)", "围绕大道与支道自然展开，已清空双山东 (680,852) 立交预留区冲突小街，学校诊所入口放样后再定。"),
            ("#10b981", "[超级绿道+水岸退线]", "中环堤岸 (479,712)–(508,707) 向陆侧退线留给步道；老港西石砌东留滩；东湾大道退岸保礁石。"),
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
    draw_traffic_layer(ov3, traffic["features"], sub_map, sc3, of3, max_phase=5, label_major=True)
    draw_chrome(ov3, (0, 0, 1600, 1600), sc3, of3, show_wind=True)
    save_out(
        c3, ov3,
        f"03｜宣彤市交通专精 v{tver} (P1-P5全景)：零断头S2外环 · 晴峡直连 · {ic_cnt}立交",
        "对应交互网页：traffic.html (双纵外环自由流 · 正交四向东峡涡轮 · R380m平曲线 · 12段真实海岸堤岸)",
        f"宣彤市现代综合交通体系 (v{tver})",
        [
            ("#f97316", f"[高速不穿城+{ic_cnt}降级立交] 分期落地", "双山东改 (680,852) 小型菱形；东镜立交先留地按车流再建；西津/东溟均配货站专用联络路。"),
            ("#facc15", "[P3 东镜先行 · 晴澜门户起步]", "P3 先通东镜大道与云屏山隧道；晴澜先由晴澜门户独立起步，白沙洲大桥按避让双红线跨峡方案预留。"),
            ("#38bdf8", f"[全城 {collector_cnt} 条支道 · 滨水退线]", "中环堤岸与澄江滨江大道退至干燥内侧台地（0 处入水）；西津与东溟新增货站专用联络路。"),
            ("#2563eb", "[P4 东西双跨水优先 · 隧道预留]", "先开东峡门户/东峡大桥与西津大桥，北环分段合龙；宣湾海底隧道留待跨湾通勤持续排队后启用。"),
            ("#06b6d4", "[纯数字地铁+电车] 1/2/3/4号线 & T1-T5", "1/2/3/4号线与 T1–T5 覆盖全城；宣铁 S2 晴澜段经湿地另行复核，晴澜开区无需等待铁路。"),
            ("#c084fc", "[云翼机场+东溟独立运转]", "空港快速路短桥避水、航站楼与机场站退离跑道中心线至 (225,1215) 试摆；东溟可先依赖东溟门户独立运转。")
        ],
        "03_交通专精_P1至P5全图综合交通图.png"
    )

    # Helper for Zoning Renders (P1 and P2)
    zt_map = {z["id"]: z for z in zoning["zoneTypes"]}
    def render_zoning_png(phase, crop_box, fname, title, subtitle, heading, items):
        cz, scz, ofz = prepare_crop(im_4k, crop_box, out_w=1560, brightness=0.72)
        ovz = Image.new("RGBA", cz.size, (0, 0, 0, 0))
        dz = ImageDraw.Draw(ovz, "RGBA")
        placed = []

        # 1. Blocks
        for b in zoning["blocks"]:
            if b.get("retirePhase") and phase >= b["retirePhase"]:
                continue
            if b["phase"] > phase:
                continue
            pts = tx_pts(b["coords"], scz, ofz)
            col = zt_map[b["zoneType"]]["color"]
            dz.polygon(pts, fill=hex_to_rgba(col, 125))
            dz.line(pts + [pts[0]], fill=hex_to_rgba(col, 240), width=3)

        # 2. Road underlay + P1->P2 IC_P1_TRUMPET interchange reserve ring
        draw_traffic_layer(ovz, [r for r in traffic["features"] if r["category"] == "road"], sub_map, scz, ofz, max_phase=phase, label_major=False, dim_lines=True)
        ic_p1 = next((f for f in traffic["features"] if f.get("id") == "IC_P1_TRUMPET"), None)
        ic_pt = ic_p1["coords"][0] if ic_p1 and ic_p1.get("coords") else [680, 852]
        ic_x, ic_y = tx_pts([ic_pt], scz, ofz)[0]
        ic_r = 22.0 * scz
        if 0 <= ic_x <= ovz.width and 0 <= ic_y <= ovz.height:
            dz.ellipse([ic_x - ic_r, ic_y - ic_r, ic_x + ic_r, ic_y + ic_r], fill=(249, 115, 22, 32), outline=(251, 146, 60, 220), width=3)

        # 3. Block labels + Facilities (using crisp shortName, zero truncation)
        lbl_font_blk = get_font(13 if phase == 2 else 14, bold=True)
        lbl_font_fac = get_font(12 if phase == 2 else 13, bold=True)
        for b in zoning["blocks"]:
            if b.get("retirePhase") and phase >= b["retirePhase"]:
                continue
            if b["phase"] > phase:
                continue
            pts = tx_pts(b["coords"], scz, ofz)
            cx, cy = poly_centroid(pts)
            if 30 <= cx <= ovz.width - 30 and 30 <= cy <= ovz.height - 30:
                col = zt_map[b["zoneType"]]["color"]
                lbl_txt = b.get("shortName") or b["name"].split("[")[0][:6]
                draw_badge(dz, cx, cy, lbl_txt, hex_to_rgba(col, 215), font=lbl_font_blk, pad_x=5, pad_y=2, placed=placed)

        for fac in zoning["facilities"]:
            if fac["phase"] > phase:
                continue
            px, py = tx_pts(fac["coords"], scz, ofz)[0]
            if 15 <= px <= ovz.width - 15 and 15 <= py <= ovz.height - 15:
                dz.ellipse([px - 9, py - 9, px + 9, py + 9], fill=hex_to_rgba(fac["color"], 255), outline=(255, 255, 255, 245), width=2)
                ftxt = fac.get("shortName") or fac["name"].split("(")[0].strip()[:6]
                draw_badge(dz, px, py - 17, ftxt, (15, 23, 42, 235), font=lbl_font_fac, pad_x=4, pad_y=2, placed=placed)

        draw_chrome(ovz, crop_box, scz, ofz, show_wind=True)
        save_out(cz, ovz, title, subtitle, heading, items, fname)

    # 04: Zoning P1 (v3.0 Organic Curved Old Town)
    render_zoning_png(
        1, (505, 628, 815, 935),
        "04_区域专精_P1起步期街区涂色与公共设施摆位图.png",
        "04｜区域专精 v3.0 (P1起步期)：双山湾有机弧形老城涂色与设施摆位",
        "对应交互网页：zoning.html | 0-5,000人开局对照图（严格贴合弧形海湾街道 + 双山留白 + 立交预留圈）",
        "P1 有机弧形涂色与摆位要点",
        [
            ("#10b981", "弧形滨海公园 + 双山公园", "临海第一排严守公园绿带抬地价；西宣山/东彤山 100% 保留严禁推平。"),
            ("#38bdf8", "低密滨海水街 & 弧形商住坊", "顺着主干道 AR_S1_ARC 铺商住混合（两侧空1格种树留电车位），海湾放低密小店。"),
            ("#22c55e", "弧湾中密排屋 & 南麓别墅带", "扇形中密排屋快速冲人口稳税收；最安静的山脚缓坡放低密别墅（避开 IC_P1_TRUMPET）。"),
            ("#eab308", "东北下风角临时工业 [P2洗白]", "顺东北海岸弧线暂放小工业，西南风把烟吹向海面；P2 西拓后立刻拆掉改办公！"),
            ("#38bdf8", "小学/中学/诊所/消防/公墓", "小学藏在西南安静支道，公墓放东南林边；前期只盖小诊所，山脊插风机卖电。")
        ]
    )

    # 05: Zoning P2 (v3.0 Organic Curved Full P1-P2 including Main CBD + West + S3 East Bay Peninsula!)
    render_zoning_png(
        2, (75, 408, 1055, 1145),
        "05_区域专精_P2西拓与主CBD街区涂色及设施全图.png",
        "05｜区域专精 v3.0 (P2双翼展开)：主CBD · 西门户 · 西北重工 · 东湾半岛 S3",
        "对应交互网页：zoning.html | 5k-25k人全图（100% 贴合弧形路网 · 老城工业洗白 · 补齐东湾山海半岛）",
        "P2 双翼有机涂色与 26 座设施要点",
        [
            ("#7e22ce", "高/低密办公 (摩天墙 + 隔音带)", "CBD 后排摩天写字楼挡高速噪音；西缘低密办公带隔离货车环路；老城旧厂洗白办公。"),
            ("#1d4ed8", "高密商业 (中央站前 + 百货核)", "紧贴中央火车站与 T1 电车弧形大道，背后由弧形小巷走送货车绝不堵大门。"),
            ("#15803d", "TOD 滨海高层公寓 (步行通勤)", "紧挨中央站与西宣山公园，白领步行坐火车/电车上班不买私家车。"),
            ("#14b8a6", "东湾山海半岛 S3 (v3.0 新增)", "顺海岸弧线与南坡等高线 S 弯展开：滨海礁石绿带 + 北欧水街 + 梯田排屋 + 半山别墅。"),
            ("#eab308", "西北避风重工 & 300m 货车环", "重工业/电厂/焚烧厂放西北走廊（黑烟过北山出界）；西门户 300m 单向环路放轻工仓储。"),
            ("#d97706", "西南洁净良田 & 山麓林场", "严格避开 ECO_S 生态红线与心形湖，自产粮食木材零污染省进口费。"),
            ("#a855f7", "26 座全覆盖公共设施", "宣彤市政厅坐镇政务广场；宣彤市中心医院贴高速匝道；双山山顶插电信塔；S3 配套独立校医消。")
        ]
    )


if __name__ == "__main__":
    main()
