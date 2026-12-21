# -*- coding: utf-8 -*-
import json
import math
import os
import sys
import numpy as np
from PIL import Image, ImageDraw
from scipy.ndimage import distance_transform_edt, gaussian_filter, binary_opening, binary_closing, label
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONTENT_DIR = os.path.join(BASE_DIR, "content")
GENERATED_DIR = os.path.join(BASE_DIR, "generated")
APPLY = "--apply" in sys.argv
OUT_DIR = CONTENT_DIR if APPLY else GENERATED_DIR
os.makedirs(OUT_DIR, exist_ok=True)
sys.path.insert(0, os.path.join(BASE_DIR, "tools"))
from enrich_ui_contract import enrich_traffic
from district_geometry import district_mask, twin_hills_mask

# 1. Load master map and build clean water & buildable terrain masks (AGENTS.md §2)
im = np.array(Image.open(os.path.join(BASE_DIR, "assets", "map-master.jpg")), dtype=float)
H, W, _ = im.shape  # 1600 x 1600

raw_water = (im[:, :, 2] > im[:, :, 0] + 8) & (im[:, :, 0] < 45) & (im[:, :, 1] < 76)
w0 = binary_closing(binary_opening(raw_water, iterations=1), iterations=2)
lbl, num_comp = label(w0)
comp_sizes = np.bincount(lbl.ravel())
keep_water = np.zeros(num_comp + 1, dtype=bool)
keep_water[comp_sizes >= 500] = True
keep_water[0] = False
WATER = keep_water[lbl]

ROCKY = (im[:, :, 0] > 118) & (im[:, :, 1] > 112) & (np.abs(im[:, :, 0] - im[:, :, 1]) < 24)
ROCKY = binary_closing(ROCKY, iterations=3)

with open(os.path.join(CONTENT_DIR, "strategy.json"), "r", encoding="utf-8") as f:
    STRATEGY = json.load(f)


def poly_to_mask(coords):
    m = Image.new("L", (W, H), 0)
    ImageDraw.Draw(m).polygon([tuple(p) for p in coords], fill=1)
    return np.array(m, dtype=bool)


ZONE_MASKS = {}
ECO_MASK = np.zeros((H, W), dtype=bool)
for feat in STRATEGY["features"]:
    if feat["layer"] == "circles":
        ZONE_MASKS[feat["id"]] = district_mask(feat, (H, W))
    elif feat["layer"] == "eco":
        ECO_MASK |= poly_to_mask(feat["coords"])

yy, xx = np.mgrid[0:H, 0:W]
ECO_MASK |= twin_hills_mask("core", (H, W))
for hx, hy, hr in [
    (1255, 516, 48),  # 东屿岛主峰
    (1366, 194, 24),  # 双镜湖
    (990, 1085, 32),  # 松涛南丘
    (860, 1135, 24),  # 望镜岩丘
]:
    ECO_MASK |= ((xx - hx) ** 2 + (yy - hy) ** 2) <= hr ** 2

DIST_WATER = distance_transform_edt(~WATER)
DIST_SMOOTH = gaussian_filter(DIST_WATER, sigma=14.0)
GY, GX = np.gradient(DIST_SMOOTH)
GNORM = np.hypot(GX, GY) + 1e-6
UX, UY = GX / GNORM, GY / GNORM

PLAYABLE = np.zeros((H, W), dtype=bool)
PLAYABLE[92:1508, 88:1502] = True
DRY_SAFE = (~WATER) & (DIST_WATER >= 8.0) & (~ECO_MASK) & (~ROCKY) & PLAYABLE

# District-specific Xuantong street naming families (AGENTS.md §4.3 & §4.4)
DISTRICT_STREET_NAMES = {
    "S1": ("朝晖街", "双山坊路"),
    "S2": ("汇金街", "经纬坊路"),
    "S3": ("松涛街", "观海坊路"),
    "S4": ("博学街", "知行坊路"),
    "S5": ("听涛街", "白沙坊路"),
    "S6": ("澄江街", "东屿坊路"),
    "S7": ("向阳街", "晴海坊路"),
    "S8": ("云翼街", "映心坊路"),
    "S9": ("精工街", "能源坊路"),
}


def is_safe_pt(x, y, zone_mask=None):
    ix, iy = int(round(x)), int(round(y))
    if ix < 0 or iy < 0 or ix >= W or iy >= H:
        return False
    if not DRY_SAFE[iy, ix]:
        return False
    if zone_mask is not None and not zone_mask[iy, ix]:
        return False
    return True


def simplify_polyline(pts, tol=2.2):
    if len(pts) <= 2:
        return [[round(float(p[0]), 1), round(float(p[1]), 1)] for p in pts]
    p0 = np.array(pts[0], dtype=float)
    p1 = np.array(pts[-1], dtype=float)
    line = p1 - p0
    ln = np.hypot(line[0], line[1])
    max_d = -1.0
    idx = 0
    for i in range(1, len(pts) - 1):
        p = np.array(pts[i], dtype=float)
        if ln < 1e-6:
            d = np.hypot(p[0] - p0[0], p[1] - p0[1])
        else:
            d = abs(line[0] * (p0[1] - p[1]) - (p0[0] - p[0]) * line[1]) / ln
        if d > max_d:
            max_d = d
            idx = i
    if max_d > tol:
        left = simplify_polyline(pts[:idx + 1], tol)
        right = simplify_polyline(pts[idx:], tol)
        return left[:-1] + right
    return [[round(float(p0[0]), 1), round(float(p0[1]), 1)], [round(float(p1[0]), 1), round(float(p1[1]), 1)]]


def catmull_rom_spline(ctrl_pts, n_per_seg=8):
    pts = [np.array(p, dtype=float) for p in ctrl_pts]
    if len(pts) < 3:
        return [[round(float(p[0]), 1), round(float(p[1]), 1)] for p in pts]
    ext = [pts[0] + (pts[0] - pts[1])] + pts + [pts[-1] + (pts[-1] - pts[-2])]
    out = []
    for i in range(1, len(ext) - 2):
        p0, p1, p2, p3 = ext[i - 1], ext[i], ext[i + 1], ext[i + 2]
        for j in range(n_per_seg):
            t = j / n_per_seg
            t2, t3 = t * t, t * t * t
            q = 0.5 * (
                (2 * p1)
                + (-p0 + p2) * t
                + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2
                + (-p0 + 3 * p1 - 3 * p2 + p3) * t3
            )
            out.append([round(float(q[0]), 1), round(float(q[1]), 1)])
    out.append([round(float(pts[-1][0]), 1), round(float(pts[-1][1]), 1)])
    return simplify_polyline(out, tol=1.5)


def snap_to_shore_band(ctrl_pts, target_dist=4.5, search_r=26, pin_first=False, pin_last=False):
    """Snap shoreline control points cleanly to dry shoreline while optionally pinning endpoints to exact junction coords."""
    snapped = []
    for idx, (x, y) in enumerate(ctrl_pts):
        if (pin_first and idx == 0) or (pin_last and idx == len(ctrl_pts) - 1):
            snapped.append([float(x), float(y)])
            continue
        cx, cy = int(round(x)), int(round(y))
        x0, x1 = max(2, cx - search_r), min(W - 2, cx + search_r)
        y0, y1 = max(2, cy - search_r), min(H - 2, cy + search_r)
        sub_d = DIST_WATER[y0:y1, x0:x1]
        sub_w = WATER[y0:y1, x0:x1]
        yy_s, xx_s = np.mgrid[y0:y1, x0:x1]
        dist_from_anchor = np.hypot(xx_s - x, yy_s - y)
        score = np.abs(sub_d - target_dist) * 3.5 + dist_from_anchor * 0.45
        score = np.where((~sub_w) & (sub_d >= 3.0), score, 1e9)
        bi = np.unravel_index(np.argmin(score), score.shape)
        if score[bi] < 1e8:
            snapped.append([int(x0 + bi[1]), int(y0 + bi[0])])
        else:
            snapped.append([x, y])
    raw = catmull_rom_spline(snapped, n_per_seg=8)
    fixed = []
    for i, (px, py) in enumerate(raw):
        if (pin_first and i == 0) or (pin_last and i == len(raw) - 1):
            fixed.append([round(float(px), 1), round(float(py), 1)])
            continue
        ix, iy = int(round(px)), int(round(py))
        if WATER[iy, ix] or DIST_WATER[iy, ix] < 2.2:
            fx, fy = float(px), float(py)
            for _ in range(12):
                iix, iiy = int(round(fx)), int(round(fy))
                if not WATER[iiy, iix] and DIST_WATER[iiy, iix] >= 2.8:
                    break
                fx += UX[iiy, iix] * 1.5
                fy += UY[iiy, iix] * 1.5
            fixed.append([round(fx, 1), round(fy, 1)])
        else:
            fixed.append([px, py])
    return fixed


def poly_length(pts):
    return sum(math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) for i in range(len(pts) - 1))


def clip_curve_to_mask(pts, zone_mask, min_len=24.0):
    segs = []
    cur = []
    for p in pts:
        if is_safe_pt(p[0], p[1], zone_mask):
            cur.append(p)
        else:
            if len(cur) >= 3 and poly_length(cur) >= min_len:
                segs.append(simplify_polyline(cur, tol=2.0))
            cur = []
    if len(cur) >= 3 and poly_length(cur) >= min_len:
        segs.append(simplify_polyline(cur, tol=2.0))
    return segs


def extract_coastal_organic_network(zone_id, phase, levels_local, radial_spacing=42, radial_len=115, prefix="ORG"):
    """Generate clean shoreline-hugging organic local streets (NO alleys per user preference)."""
    zmask = ZONE_MASKS[zone_id]
    st_shore, st_rad = DISTRICT_STREET_NAMES[zone_id]
    feats = []
    fig, ax = plt.subplots()

    cs_local = ax.contour(DIST_SMOOTH, levels=levels_local)
    idx = 1
    seed_points = []
    for lvl_i, segs_lvl in enumerate(cs_local.allsegs):
        for seg in segs_lvl:
            if len(seg) < 6:
                continue
            clipped = clip_curve_to_mask(seg, zmask, min_len=28.0)
            for cseg in clipped:
                feats.append({
                    "id": f"{prefix}_L{idx}",
                    "name": f"{st_shore}（顺岸有机普通道路）",
                    "category": "road",
                    "subType": "road_local",
                    "phase": phase,
                    "type": "polyline",
                    "color": "#e2e8f0",
                    "style": "solid",
                    "notes": "游戏【小型道路】双车道顺岸弧线生活街，围绕主干道与支道自然展开，车流先汇入支道再上主干道。",
                    "coords": cseg
                })
                idx += 1
            if lvl_i == 0:
                acc = 0.0
                for k in range(1, len(seg)):
                    d = math.hypot(seg[k][0] - seg[k - 1][0], seg[k][1] - seg[k - 1][1])
                    acc += d
                    if acc >= radial_spacing and is_safe_pt(seg[k][0], seg[k][1], zmask):
                        seed_points.append((float(seg[k][0]), float(seg[k][1])))
                        acc = 0.0

    plt.close(fig)

    ridx = 1
    used_seeds = []
    for sx, sy in seed_points:
        if any(math.hypot(sx - ux, sy - uy) < radial_spacing * 0.72 for ux, uy in used_seeds):
            continue
        used_seeds.append((sx, sy))
        pts = [[sx, sy]]
        cx, cy = sx, sy
        for _ in range(int(radial_len / 4)):
            ix, iy = int(round(cx)), int(round(cy))
            if ix < 2 or iy < 2 or ix >= W - 2 or iy >= H - 2:
                break
            nx = cx + UX[iy, ix] * 4.0
            ny = cy + UY[iy, ix] * 4.0
            if not is_safe_pt(nx, ny, zmask):
                break
            pts.append([nx, ny])
            cx, cy = nx, ny
        if len(pts) >= 5 and poly_length(pts) >= 26.0:
            feats.append({
                "id": f"{prefix}_R{ridx}",
                "name": f"{st_rad}（滨海放射普通道路）",
                "category": "road",
                "subType": "road_local",
                "phase": phase,
                "type": "polyline",
                "color": "#e2e8f0",
                "style": "solid",
                "notes": "游戏【小型道路】垂直海岸弧线的纵向生态网格街，衔接滨海支道与内陆大道。",
                "coords": simplify_polyline(pts, tol=1.8)
            })
            ridx += 1

    return feats


def generate_fishbone_valley_network(zone_id, phase, spine_ctrl, rib_spacing=38, rib_len=82, bend=0.20, prefix="VLY"):
    """Generate clean curved fishbone valley local streets (NO alleys per user preference)."""
    zmask = ZONE_MASKS[zone_id]
    st_shore, st_rad = DISTRICT_STREET_NAMES[zone_id]
    spine = catmull_rom_spline(spine_ctrl, n_per_seg=12)
    feats = []
    dense = []
    for i in range(len(spine) - 1):
        p0, p1 = np.array(spine[i]), np.array(spine[i + 1])
        d = np.hypot(*(p1 - p0))
        steps = max(1, int(d / 4.0))
        for s in range(steps):
            dense.append(p0 + (p1 - p0) * (s / steps))
    dense.append(np.array(spine[-1]))

    idx = 1
    acc = rib_spacing * 0.4
    for i in range(2, len(dense) - 2):
        acc += np.hypot(*(dense[i] - dense[i - 1]))
        if acc < rib_spacing:
            continue
        acc = 0.0
        tang = dense[i + 2] - dense[i - 2]
        tn = np.hypot(tang[0], tang[1]) + 1e-6
        tx, ty = tang[0] / tn, tang[1] / tn
        nx, ny = -ty, tx
        for side in (-1.0, 1.0):
            rib_pts = []
            cx, cy = float(dense[i][0]), float(dense[i][1])
            for s in range(0, int(rib_len), 4):
                frac = s / rib_len
                ang_shift = bend * (frac ** 1.3) * side
                vx = (nx * side) * math.cos(ang_shift) - (ny * side) * math.sin(ang_shift)
                vy = (nx * side) * math.sin(ang_shift) + (ny * side) * math.cos(ang_shift)
                cx += vx * 4.0
                cy += vy * 4.0
                if is_safe_pt(cx, cy, zmask):
                    rib_pts.append([cx, cy])
                else:
                    break
            if len(rib_pts) >= 5 and poly_length(rib_pts) >= 26.0:
                feats.append({
                    "id": f"{prefix}_L{idx}",
                    "name": f"{st_rad}（河谷生态鱼骨普通道路）",
                    "category": "road",
                    "subType": "road_local",
                    "phase": phase,
                    "type": "polyline",
                    "color": "#e2e8f0",
                    "style": "solid",
                    "notes": "游戏【小型道路】顺河谷平地微弧展开的生活街，汇入片区支道与主干道。",
                    "coords": simplify_polyline(rib_pts, tol=1.8)
                })
                idx += 1

    for off_dist in (-46, 46):
        lpts = []
        for k in range(2, len(dense) - 2):
            tg = dense[k + 2] - dense[k - 2]
            tgn = np.hypot(tg[0], tg[1]) + 1e-6
            px = dense[k][0] + (-tg[1] / tgn) * off_dist
            py = dense[k][1] + (tg[0] / tgn) * off_dist
            lpts.append([px, py])
        for cseg in clip_curve_to_mask(lpts, zmask, min_len=35.0):
            feats.append({
                "id": f"{prefix}_C{idx}",
                "name": f"{st_shore}（顺谷生态联络普通道路）",
                "category": "road",
                "subType": "road_local",
                "phase": phase,
                "type": "polyline",
                "color": "#e2e8f0",
                "style": "solid",
                "notes": "游戏【小型道路】顺河谷曲线串联各条鱼骨街坊，形成柔和生态街区。",
                "coords": cseg
            })
            idx += 1

    return feats


def S(pts):
    return catmull_rom_spline(pts, n_per_seg=8)


# ==============================================================================
# v3.3 MODERN 5-TIER STEP-DOWN HIERARCHY (CJJ 37 / AASHTO)
#   ① Highway (外围城际/疏港，严禁穿城！)
#      ↓ [全互通立交: 涡轮 / 喇叭 / 定向Y]
#   ② Urban Expressway (城内山前/跨海/地下快速路)
#      ↓ [分离式降级出入口: DDI / SPUI]
#   ③ Arterial (XX大道 · 城市骨架，含打通东湾↔镜湾的东镜大道！)
#      ↓ [渠化平交 / 有机大环岛 · 100% 闭环交汇，零悬空蓝线！]
#   ④ Collector (XX路 / XX山道 / XX环路 · 精准贴岸 Quay & 片区微循环)
#      ↓ [T型/十字小路口]
#   ⑤ Local Street (XX街 / XX坊路 · 生态有机街坊，已移除小巷)
# ==============================================================================

# Precompute shoreline-snapped Quay polylines whose endpoints are PINNED to exact arterial junctions!
CO_S2_SHORE_PTS = snap_to_shore_band([[355,795],[378,728],[425,716],[462,712],[515,698],[548,672]], target_dist=4.6, pin_first=True)
CO_S1_SHORE_PTS = snap_to_shore_band([CO_S2_SHORE_PTS[-1],[585,648],[615,658],[658,674],[708,698],[748,735],[742,782]], target_dist=5.0, pin_first=True, pin_last=True)
AR_S6_RIVER_PTS = snap_to_shore_band([[1112,945],[1122,885],[1135,830],[1088,782],[1042,732],[1025,675],[1065,622],[1112,565],[1085,508]], target_dist=4.8, pin_last=True)
CO_S7_MARINA_PTS = snap_to_shore_band([[362,378],[375,442],[435,452],[462,445],[532,402],[585,388],[638,398],[665,445],[725,465],[795,432]], target_dist=4.5, pin_first=True, pin_last=True)
CO_S4_CAMPUS_PTS = snap_to_shore_band([[445,1162],[538,1172],[615,1142],[678,1095],[745,1082],[818,1122],[868,1178]], target_dist=8.5, pin_first=True, pin_last=True)

# Helper to find exact point on a polyline closest to target (x, y)
def nearest_pt_on(poly, tx, ty):
    best = min(poly, key=lambda p: (p[0] - tx) ** 2 + (p[1] - ty) ** 2)
    return [best[0], best[1]]

P_S2_SHORE_STA = nearest_pt_on(CO_S2_SHORE_PTS, 462, 712)
P_S2_SHORE_E = nearest_pt_on(CO_S2_SHORE_PTS, 515, 698)
P_S1_SHORE_RAD = nearest_pt_on(CO_S1_SHORE_PTS, 615, 658)
P_S6_RIVER_MID = nearest_pt_on(AR_S6_RIVER_PTS, 1135, 830)
P_S6_RIVER_N = nearest_pt_on(AR_S6_RIVER_PTS, 1042, 732)
P_S6_RIVER_S = AR_S6_RIVER_PTS[0]
P_S7_MARINA_W = nearest_pt_on(CO_S7_MARINA_PTS, 462, 445)
P_S7_MARINA_E = nearest_pt_on(CO_S7_MARINA_PTS, 665, 445)
P_S4_CAMPUS_W = nearest_pt_on(CO_S4_CAMPUS_PTS, 538, 1172)
P_S4_CAMPUS_E = nearest_pt_on(CO_S4_CAMPUS_PTS, 745, 1082)

traffic_feats = [
    # ------------------------------------------------------------------
    # ① 高速公路 (宣高速 S1–S5 · 纯外围城际/疏港，严禁穿城！入城总枢纽降级为快速路)
    # ------------------------------------------------------------------
    {"id": "HW_W_GATE", "name": "S1 宣西高速（西津门户城际段 · 接 GW_W）", "category": "road", "subType": "road_highway", "phase": 2, "type": "polyline", "color": "#f97316", "style": "bridge",
     "notes": "游戏【双向6车道高速】。严格遵循“高速不穿城”原则：从西津门户 GW_W 接入后，在城郊【西津立交】降级分流为城内【南岸山前快速路】与南北疏港高速！",
     "coords": S([[82,780],[124,792],[165,805]])},

    {"id": "HW_W_NW", "name": "S2 西津疏港高速（北涧西外环段）", "category": "road", "subType": "road_highway", "phase": 2, "type": "polyline", "color": "#f97316", "style": "bridge",
     "notes": "游戏【双向6车道高速】。紧贴北涧走廊西侧外围绕城北上，直抵西津桥立交（与城内西津大道拉开 500m，重卡零穿城）。",
     "coords": S([[165,805],[138,685],[130,565],[146,445]])},

    {"id": "HW_W_SW", "name": "S2 西津疏港高速（西原—南洋港外环南段）", "category": "road", "subType": "road_highway", "phase": 3, "type": "polyline", "color": "#f97316", "style": "bridge",
     "notes": "游戏【双向6车道高速】。绕西原平谷外侧直抵南洋集装箱港区，在空港立交分流出空港快速路。",
     "coords": S([[165,805],[202,945],[248,1075],[318,1195],[382,1272]])},

    {"id": "HW_SE_GATE", "name": "S3 晴澜高速（晴澜门户城际段 · 接 GW_SE）", "category": "road", "subType": "road_highway", "phase": 3, "type": "polyline", "color": "#f97316", "style": "bridge",
     "notes": "游戏【双向6车道高速】。仅承接晴澜门户 GW_SE 至城郊【晴澜城际立交】，进入城区即降级为【晴澜快速路】！",
     "coords": S([[1508,1365],[1438,1352],[1365,1342]])},

    {"id": "HW_E_GATE", "name": "S4 东峡高速（东峡门户城际段 · 接 GW_E）", "category": "road", "subType": "road_highway", "phase": 4, "type": "polyline", "color": "#f97316", "style": "bridge",
     "notes": "游戏【双向6车道高速】。从东峡门户 GW_E 接入至【东峡立交】，入城段即降级为【东峡跨江快速路】与【山阳北环快速路】！",
     "coords": S([[1508,825],[1392,856],[1272,882]])},

    {"id": "HW_NE_HVY", "name": "S5 东溟货运高速（东溟—东屿北桥段 · 接 GW_NE）", "category": "road", "subType": "road_highway", "phase": 5, "type": "polyline", "color": "#f97316", "style": "bridge",
     "notes": "游戏【双向6车道高速】。右上角绝对下风口专用重卡外环高速！从东溟货运门户跨北桥上东屿北台地，随后入隧道穿山绝不硬翻山脊。",
     "coords": S([[1508,245],[1395,278],[1312,320],[1260,382],[1252,455]])},

    {"id": "HW_NE_TUN", "name": "S5 东溟货运高速（东屿山货运穿山隧道）", "category": "road", "subType": "road_highway", "phase": 5, "type": "polyline", "color": "#fb923c", "style": "tunnel",
     "notes": "游戏【高速公路-地下隧道模式】。穿越东屿岛中央高耸山峰，出洞直入东峡盆地接东峡立交。",
     "coords": S([[1252,455],[1258,575],[1268,705]])},

    {"id": "HW_NE_S", "name": "S5 东溟货运高速（东峡盆地南接段）", "category": "road", "subType": "road_highway", "phase": 5, "type": "polyline", "color": "#f97316", "style": "bridge",
     "notes": "游戏【双向6车道高速】。出东屿山隧道后直抵东峡立交。",
     "coords": S([[1268,705],[1270,795],[1272,882]])},

    # ------------------------------------------------------------------
    # ② 城市快速路 (城内高架/山前/跨海/地下快速体系 · 游戏内用4/6车道公路资产实现)
    # ------------------------------------------------------------------
    {"id": "EX_S_RING", "name": "南岸山前快速路（西津立交—云屏立交—双山东立交）", "category": "road", "subType": "road_express", "phase": 1, "type": "polyline", "color": "#fb7185", "style": "solid",
     "notes": "【现代高速不穿城典范】游戏内用【双向4/6车道高速】修建，但属城内快速路！P1先修云屏—双山东段，P2西延接西津立交；在西津/云屏/双山东三处立交逐级降级分流进城！",
     "coords": S([[165,805],[255,845],[355,868],[445,872],[535,870],[625,862],[715,846]])},

    {"id": "EX_RING_CBD_TUN", "name": "中环地下快速路（宣中—彤湾东京C2地下内环）", "category": "road", "subType": "road_express", "phase": 2, "type": "polyline", "color": "#38bdf8", "style": "tunnel",
     "notes": "游戏【四车道高速-地下模式】。从南岸山前快速路潜入地下，经【宣中立交(DDI)】向中环降级分流（禁重卡），把地面海景100%留给大道、电车与绿道！",
     "coords": S([[255,845],[355,815],[455,755],[585,785],[715,846]])},

    {"id": "EX_E_PEN", "name": "东湾快速路（经东镜平谷绕避松涛南丘）", "category": "road", "subType": "road_express", "phase": 2, "type": "polyline", "color": "#fb7185", "style": "solid",
     "notes": "游戏【四车道高速】。已按 4K 地形优化：从双山东立交沿东湾山麓经【东湾咀立交】【东湾跨江立交】进入【东镜平谷】，绕避松涛南丘设【东镜立交(DDI)】强力连通东湾与镜湾！",
     "coords": S([[715,846],[805,868],[888,922],[922,1055],[925,1138],[992,1178],[1048,1195]])},

    {"id": "EX_PASS", "name": "云屏穿山快速路（云屏山隧道）", "category": "road", "subType": "road_express", "phase": 3, "type": "polyline", "color": "#38bdf8", "style": "tunnel",
     "notes": "游戏【四车道高速-地下模式】。穿云屏隘口直抵镜湾区，在【镜湾北立交(DDI)】降级分流至学府大道！",
     "coords": S([[445,872],[462,955],[488,1035],[505,1085]])},

    {"id": "EX_SE_BRG", "name": "白沙洲跨海快速路（白沙洲大桥）", "category": "road", "subType": "road_express", "phase": 3, "type": "polyline", "color": "#fb7185", "style": "bridge",
     "notes": "游戏【高架跨海桥】。以优雅弧线跨越东峡南口，零填海保护白沙洲国家湿地，串联东湾快速路与晴澜快速路。",
     "coords": S([[1048,1195],[1095,1235],[1145,1288]])},

    {"id": "EX_SE_URBAN", "name": "晴澜快速路（白沙洲立交—晴澜城际立交）", "category": "road", "subType": "road_express", "phase": 3, "type": "polyline", "color": "#fb7185", "style": "solid",
     "notes": "游戏【四车道高速】。城内旅游快速路（非穿城高速！），在白沙洲立交与晴澜城际立交两侧降级汇入晴澜滨海大道。",
     "coords": S([[1145,1288],[1255,1318],[1365,1342]])},

    {"id": "EX_E_CROSS", "name": "东峡跨江快速路（东峡大桥—澄江立交—东峡立交）", "category": "road", "subType": "road_express", "phase": 4, "type": "polyline", "color": "#fb7185", "style": "bridge",
     "notes": "游戏【跨江斜拉桥 + 四车道快路】。跨东峡水道后在【澄江立交(SPUI)】降级服务河口新都，东接【东峡立交】升级上 S4 东峡高速。",
     "coords": S([[888,922],[975,896],[1062,876],[1148,862],[1210,872],[1272,882]])},

    {"id": "EX_TUN_BAY", "name": "宣湾海底隧道（南北双CBD沉管快速路）", "category": "road", "subType": "road_express", "phase": 4, "type": "polyline", "color": "#38bdf8", "style": "tunnel",
     "notes": "游戏【四车道高速-地下模式】。海床下直连宣中立交(DDI)与山阳立交(DDI)，零破坏海景天际线。",
     "coords": S([[455,755],[458,595],[455,425]])},

    {"id": "EX_RING_N_TUN", "name": "山阳地下快速路（海底隧道北延联络段）", "category": "road", "subType": "road_express", "phase": 4, "type": "polyline", "color": "#38bdf8", "style": "tunnel",
     "notes": "游戏【四车道高速-地下模式】。从山阳立交直通山阳北环快速路，实现全城环海快速路与地下内环无缝转换。",
     "coords": S([[455,425],[455,378],[455,335]])},

    {"id": "EX_NW_BRG", "name": "西津大桥快速路（西津高塔斜拉大桥）", "category": "road", "subType": "road_express", "phase": 4, "type": "polyline", "color": "#fb7185", "style": "bridge",
     "notes": "游戏【大型斜拉跨海桥】。顺西津水道最窄 370m 峡口优美 S 弯跨越，串联西津桥立交与山阳北环快速路。",
     "coords": S([[146,445],[202,395],[248,378],[308,358],[375,335]])},

    {"id": "EX_N_ARC", "name": "山阳北环快速路（经东屿北桥与西岸平地合龙）", "category": "road", "subType": "road_express", "phase": 4, "type": "polyline", "color": "#fb7185", "style": "solid",
     "notes": "游戏【四车道高速】。沿苍岭南麓东行，在【山阳东立交(SPUI)】降级衔接山阳滨海大道，独立跨东屿北桥绕避山峰直抵东峡立交。",
     "coords": S([[375,335],[455,335],[575,336],[695,352],[835,392],[945,442],[1032,456],[1112,482],[1102,605],[1118,728],[1195,825],[1272,882]])},

    {"id": "EX_AIR", "name": "空港快速路（云翼国际机场迎宾线）", "category": "road", "subType": "road_express", "phase": 5, "type": "polyline", "color": "#fb7185", "style": "solid",
     "notes": "游戏【四车道高速】。从空港立交分流直抵航站楼，末端在【机场站环岛】降级接映心湖大道。",
     "coords": S([[248,1075],[235,1165],[225,1245]])},

    # ------------------------------------------------------------------
    # ③ 主干道 (全城仅主干道用“XX大道”！承接快速路降级，全城连通含东湾↔镜湾直连！)
    # ------------------------------------------------------------------
    {"id": "AR_S1_ARC", "name": "宣彤大道（彤湾双山鞍部段 · 留电车T1）", "category": "road", "subType": "road_arterial", "phase": 1, "type": "polyline", "color": "#facc15", "style": "solid",
     "notes": "游戏【大型道路】4/6车道。顺双山鞍部平谷走线，西连宣中段、东连东湾大道，两侧支道均实体交汇于此！P1先铺便宜双车道空1格种树，P2原位升级。",
     "coords": S([[525,768],[578,766],[625,748],[678,750],[742,782]])},

    {"id": "AR_S1_RAD", "name": "双山大道（老港—双山坊—双山东立交纵轴）", "category": "road", "subType": "road_arterial", "phase": 1, "type": "polyline", "color": "#facc15", "style": "solid",
     "notes": "游戏【大型道路】。承接【双山东立交(DDI/喇叭)】下匝道降级车流，经双山坊环岛直通老港滨海路！",
     "coords": S([P_S1_SHORE_RAD,[625,748],[645,805],[715,846]])},

    {"id": "AR_S2_ARC", "name": "宣彤大道（宣中中环金融城段 · 西接西津大道）", "category": "road", "subType": "road_arterial", "phase": 2, "type": "polyline", "color": "#facc15", "style": "solid",
     "notes": "游戏【大型道路】6车道。西起西津门户集疏口，交汇西津大道、西津集疏环路、中环滨海堤岸路与宣彤站前大道，串联宣中与彤湾。",
     "coords": S([[135,795],[188,798],[245,805],[355,795],[455,782],[525,768]])},

    {"id": "AR_S2_STA", "name": "宣彤站前大道（中环堤岸—宣中立交—云屏立交纵轴）", "category": "road", "subType": "road_arterial", "phase": 2, "type": "polyline", "color": "#facc15", "style": "solid",
     "notes": "游戏【大型道路】。双向承接【宣中立交(DDI)】与【云屏立交(DDI)】两处快速路降级分流，北接中环滨海堤岸路，末 60m 用 3+2 不对称左转道。",
     "coords": S([P_S2_SHORE_STA,[455,755],[455,782],[445,872]])},

    {"id": "AR_S2_NW", "name": "西津大道（宣彤大道—北涧走廊—西津轻货港）", "category": "road", "subType": "road_arterial", "phase": 2, "type": "polyline", "color": "#facc15", "style": "solid",
     "shoreType": "quay", "shoreNote": "【港口段硬质工业堤岸 (Quay) + 山脚自然峡湾】西津轻货港区段紧贴水边修重型混凝土货岸；北侧西津大桥山脚保自然峭壁。",
     "notes": "游戏【大型道路】。南端在 [188,798] 实体交汇宣彤大道，北抵宣彤港·西津轻货港区并经西津桥立交上 S2 高速。",
     "coords": S([[188,798],[190,715],[188,620],[186,525],[196,472],[146,445]])},

    {"id": "AR_S3_ARC", "name": "东湾大道（彤湾—东湾咀—东镜立交滨海主轴）", "category": "road", "subType": "road_arterial", "phase": 2, "type": "polyline", "color": "#facc15", "style": "solid",
     "shoreType": "natural", "shoreNote": "【原生态自然海岸·零堤岸】退离东湾礁石岸线 50–70m（开贴合地形），绝不拉硬水泥护墙。",
     "notes": "游戏【大型道路】。北接宣彤大道，中经东湾咀联络线承接东湾快速路降级车流，南延至【东镜立交】无缝汇入东镜大道直通镜湾区！",
     "coords": S([[742,782],[805,808],[868,858],[925,922],[952,962],[955,1012],[922,1055]])},

    {"id": "AR_S3_S4_LINK", "name": "东镜大道（东湾区 ↔ 镜湾区直连主干道大动脉！）", "category": "road", "subType": "road_arterial", "phase": 3, "type": "polyline", "color": "#facc15", "style": "solid",
     "notes": "游戏【大型道路】6车道。彻底补齐东湾区与镜湾区之间的主干道直连！沿松涛南丘北侧天然平谷穿越，在【东镜立交(DDI)】承接东湾快速路降级分流，无缝接通东湾大道与学府大道！",
     "coords": S([[922,1055],[872,1052],[825,1062]])},

    {"id": "AR_S4_FJORD", "name": "学府大道（镜湾大学城上台地主轴 · 留电车T2）", "category": "road", "subType": "road_arterial", "phase": 3, "type": "polyline", "color": "#facc15", "style": "solid",
     "shoreType": "natural", "shoreNote": "【原生态自然海岸·零堤岸】位于上层台地，经知行路/格物路两条支道向南降级衔接镜湾环湖路，留足 400–700m 生态校园腹地。",
     "notes": "游戏【大型道路】。在【镜湾北立交(DDI)】承接云屏山隧道降级车流，东连东镜大道直通东湾区，西接南洋疏港大道直达深水港！",
     "coords": S([[432,1075],[505,1085],[625,1065],[725,1032],[825,1062],[898,1135]])},

    {"id": "AR_S4_PORT", "name": "南洋疏港大道（学府大道—南洋集装箱港区）", "category": "road", "subType": "road_arterial", "phase": 3, "type": "polyline", "color": "#facc15", "style": "solid",
     "shoreType": "quay", "shoreNote": "【硬质工业码头堤岸 (Quay)】南洋集装箱港区修重型混凝土直立护岸，匹配吊机与重卡回转。",
     "notes": "游戏【大型道路】。北接学府大道 [432,1075]、中交镜湾环湖路 [445,1162]，沿西岸平地直抵南洋港区与南洋港立交 [382,1272]。",
     "coords": S([[432,1075],[445,1162],[422,1218],[382,1272]])},

    {"id": "AR_S5_SUN", "name": "晴澜滨海大道（白沙洲立交—晴澜湾—晴澜城际立交）", "category": "road", "subType": "road_arterial", "phase": 3, "type": "polyline", "color": "#facc15", "style": "solid",
     "shoreType": "natural", "shoreNote": "【原生态自然海岸·零堤岸】黄金度假沙滩与白沙洲国家湿地，道路主动退岸留滩。",
     "notes": "游戏【大型道路】。两端分别承接【白沙洲立交】与【晴澜城际立交】降级车流，中段经珊瑚路交汇白沙洲观光路，形成完整晴澜大道—支道闭环。",
     "coords": S([[1145,1288],[1128,1352],[1240,1372],[1268,1374],[1365,1378],[1455,1368],[1365,1342]])},

    {"id": "AR_S6_RIVER", "name": "澄江滨江大道（东峡水岸精准贴岸 Quay 主轴 · 留T4）", "category": "road", "subType": "road_arterial", "phase": 4, "type": "polyline", "color": "#facc15", "style": "solid",
     "shoreType": "quay", "shoreNote": "【硬质都市滨江堤岸 (Quay)】精确贴合澄江东岸真实水线（距岸 48m）！高出水面 5–7.5m 拉连续曲线自动生护壁，串联东峡河口新都与东屿岛！",
     "notes": "游戏【大型道路】。逐湾紧贴澄江东岸，交汇澄江生活桥、澄江立交、东峡大道、东峡北麓路与东屿大桥大道！",
     "coords": AR_S6_RIVER_PTS},

    {"id": "AR_S6_VALLEY", "name": "东峡大道（宣彤东站—河口新都中轴—东峡立交辅口）", "category": "road", "subType": "road_arterial", "phase": 4, "type": "polyline", "color": "#facc15", "style": "solid",
     "notes": "游戏【大型道路】。西起宣彤东站交汇澄江滨江大道，经澄江立交联络道与河口北路交汇东峡北麓路，东抵东门枢轴。",
     "coords": S([P_S6_RIVER_MID,[1148,862],[1265,810],[1355,805],[1455,814]])},

    {"id": "AR_S6_NORTH_BRG", "name": "东屿大桥大道（东屿岛—山阳滨海大道跨峡桥）", "category": "road", "subType": "road_arterial", "phase": 4, "type": "polyline", "color": "#facc15", "style": "bridge",
     "notes": "游戏【大型道路/跨海拱桥】。位于山阳北环快速路东屿北桥南侧（双桥分离零重叠！），无缝接通澄江滨江大道与山阳滨海大道。",
     "coords": S([[1085,508],[1018,498],[945,485]])},

    {"id": "AR_S7_SUN", "name": "山阳滨海大道（北环会展城中台地主轴 · 留T3）", "category": "road", "subType": "road_arterial", "phase": 4, "type": "polyline", "color": "#facc15", "style": "solid",
     "shoreType": "mixed", "shoreNote": "【分段切换岸线】西段经晴海路/月牙路衔接低矮月牙湾 Quay 堤岸路；东段贴苍岭东麓保持原生态自然山海岸线。",
     "notes": "游戏【大型道路】。承接【山阳立交(DDI)】与【山阳东立交(SPUI)】两处快速路降级分流，北联苍岭山道、南联月牙湾堤岸路，三层路网彻底打通！",
     "coords": S([[362,378],[388,380],[455,382],[562,368],[675,378],[795,432],[818,440],[945,485]])},

    {"id": "AR_S8_AIR", "name": "映心湖大道（西原有机农林—空港航站楼）", "category": "road", "subType": "road_arterial", "phase": 5, "type": "polyline", "color": "#facc15", "style": "solid",
     "notes": "游戏【大型道路】。服务映心湖农林牧场，南端经空港环路交汇空港快速路 [225,1245]，北端经西原联络路接西津门户。",
     "coords": S([[185,1015],[182,1115],[186,1215],[225,1245],[162,1308]])},

    {"id": "AR_S9_RING", "name": "双镜环湖大道（东溟重工园环城主干道）", "category": "road", "subType": "road_arterial", "phase": 5, "type": "polyline", "color": "#facc15", "style": "solid",
     "notes": "游戏【大型道路】。承接【东溟立交(喇叭)】下匝道降级车流，绕双镜湖平缓台地成环并直接交汇东溟集疏环路。",
     "coords": S([[1332,245],[1342,165],[1438,162],[1468,265],[1435,345],[1350,332],[1332,245]])},

    # ------------------------------------------------------------------
    # ④ 支道 / 次干道 (XX路 / XX山道 / XX环路 · 100% 闭环交汇于主干道，零悬空蓝线！)
    # ------------------------------------------------------------------
    {"id": "CO_S1_SHORE", "name": "老港滨海路（彤湾水岸分段堤岸支道 · 两端闭环）", "category": "road", "subType": "road_collector", "phase": 1, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "shoreType": "mixed", "shoreNote": "【过渡型半自然分段堤岸】精确贴合彤湾真实海岸！西段接中环堤岸路修石砌老城堤岸；中东段绕双山湾退回自然沙滩，东端直接汇入宣彤大道/东湾大道 [742,782]！",
     "notes": "游戏【中型道路】。西接中环滨海堤岸路、中交双山大道、东汇宣彤大道，完整闭环！",
     "coords": CO_S1_SHORE_PTS},

    {"id": "CO_S1_SOUTH", "name": "望霞麓路（彤湾山麓公共服务支道 · 两端汇入宣彤大道）", "category": "road", "subType": "road_collector", "phase": 1, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【中型道路】。西起宣彤大道 [525,768] 绕西宣山麓，中交双山大道 [645,805]，东回宣彤大道 [742,782]——彻底消除悬空，小学/诊所/派出所沿此落位！",
     "coords": S([[525,768],[565,832],[645,805],[715,818],[742,782]])},

    {"id": "CO_S2_SHORE", "name": "中环滨海堤岸路（宣中维港级 Quay · 两端闭环）", "category": "road", "subType": "road_collector", "phase": 2, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "shoreType": "quay", "shoreNote": "【硬质都市堤岸 (Quay)】精确贴合宣湾南岸真实水线（距岸 45m）！西端折南汇入宣彤大道 [355,795]，中交宣彤站前大道，东接老港滨海路！",
     "notes": "游戏【中型道路】。紧贴宣湾南岸水线托起中环金融城天际线，通过西端、宣彤站前大道与海晏路三处交汇主干道！",
     "coords": CO_S2_SHORE_PTS},

    {"id": "CO_S2_LINK", "name": "海晏路（中环堤岸 ↔ 宣彤大道纵向支道）", "category": "road", "subType": "road_collector", "phase": 2, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【中型道路】。连接中环滨海堤岸路与宣彤大道的加密支道，均衡分流中环东段商务客流。",
     "coords": S([P_S2_SHORE_E,[520,735],[525,768]])},

    {"id": "CO_W_TRUCK", "name": "西津集疏环路（宣彤西货运总站 300m 单向环）", "category": "road", "subType": "road_collector", "phase": 2, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【单向两车道中型道路】300m 单行大椭圆环，在 [188,798] 与 [245,805] 两处交汇宣彤大道，大货车右进右出永不堵死。",
     "coords": S([[188,798],[192,768],[248,772],[245,805],[242,832],[188,828],[188,798]])},

    {"id": "CO_S2_NW_LINK", "name": "北涧联络路（西津大道 ↔ 地铁车库 ↔ 宣彤大道）", "category": "road", "subType": "road_collector", "phase": 2, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【中型道路】。串联北涧走廊西津大道、西津地铁车库平地与宣彤大道，让片区次干道闭环互通。",
     "coords": S([[188,620],[218,695],[245,805]])},

    {"id": "CO_S3_SPUI_LINK", "name": "东湾咀连接路（东湾咀立交 ↔ 东湾大道降级支道）", "category": "road", "subType": "road_collector", "phase": 2, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【中型道路】。把东湾咀立交(SPUI)下匝道车流平顺引入东湾大道与东湾松涛山道。",
     "coords": S([[772,898],[805,868],[805,808]])},

    {"id": "CO_S3_SLOPE", "name": "东湾松涛山道（东湾南坡 ↔ 镜湾环湖路直连山道）", "category": "road", "subType": "road_collector", "phase": 2, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【中型道路】。北起宣彤大道 [742,782]，经东湾咀南麓顺松涛半山等高线蜿蜒，P3 穿过东镜平谷无缝接入镜湾环湖路 [868,1178] 与学府大道 [898,1135]，提供第二条东湾↔镜湾通道！",
     "coords": S([[742,782],[772,898],[835,952],[885,1012],[872,1052],[898,1135],[868,1178]])},

    {"id": "CO_S4_CAMPUS", "name": "镜湾环湖路（学府谷滨湖支道 · 东连东湾西连南洋）", "category": "road", "subType": "road_collector", "phase": 3, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "shoreType": "natural", "shoreNote": "【原生态自然海岸·零堤岸】沿镜湾北岸退离水线 60–80m 留生态草坪，经知行路/格物路两道纵支道直连上层学府大道！",
     "notes": "游戏【中型道路】。西交南洋疏港大道 [445,1162]、东汇松涛山道与学府大道，中段两条纵支道紧密铆合学府大道，零悬空！",
     "coords": CO_S4_CAMPUS_PTS},

    {"id": "CO_S4_LINK_W", "name": "知行路（学府大道 ↔ 镜湾环湖路西联络支道）", "category": "road", "subType": "road_collector", "phase": 3, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【中型道路】。连接学府大道镜湾北立交附近与镜湾环湖路西段，承接大学城西翼降级分流。",
     "coords": S([[505,1085],[522,1132],P_S4_CAMPUS_W])},

    {"id": "CO_S4_LINK_E", "name": "格物路（学府大道 ↔ 镜湾环湖路东联络支道）", "category": "road", "subType": "road_collector", "phase": 3, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【中型道路】。连接学府大道中段与镜湾环湖路北湾心，串联图书馆与科研园区。",
     "coords": S([[725,1032],[735,1058],P_S4_CAMPUS_E])},

    {"id": "CO_S5_LAGOON", "name": "白沙洲观光路（湿地东缘与阳光沙滩支道 · 两端闭环）", "category": "road", "subType": "road_collector", "phase": 3, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "shoreType": "natural", "shoreNote": "【原生态自然海岸·零堤岸】紧邻白沙洲国家湿地红线，退岸留滩严禁水泥护岸。",
     "notes": "游戏【中型道路】。西起晴澜滨海大道 [1128,1352]，沿湿地东缘与阳光海岸展开，东回晴澜滨海大道 [1455,1368]，完整闭环！",
     "coords": S([[1128,1352],[1142,1432],[1268,1442],[1425,1425],[1455,1368]])},

    {"id": "CO_S5_LINK", "name": "珊瑚路（晴澜滨海大道 ↔ 白沙洲观光路中轴支道）", "category": "road", "subType": "road_collector", "phase": 3, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【中型道路】。连接晴澜湾度假区核心与阳光沙滩观光支道。",
     "coords": S([[1268,1374],[1268,1408],[1268,1442]])},

    {"id": "CO_S6_BRIDGES", "name": "澄江生活桥路（东湾大道 ↔ 澄江滨江大道跨江拱桥）", "category": "road", "subType": "road_collector", "phase": 4, "type": "polyline", "color": "#38bdf8", "style": "bridge",
     "notes": "游戏【中型道路/低坡度拱桥】。西端实体交汇东湾大道 [952,962]、东端实体交汇澄江滨江大道 [1112,945]，专供公交与慢行跨江。",
     "coords": S([[952,962],[1032,950],P_S6_RIVER_S])},

    {"id": "CO_S6_BASIN", "name": "东峡北麓路（澄江滨江大道 ↔ 盆地平谷 ↔ 东峡大道）", "category": "road", "subType": "road_collector", "phase": 4, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【中型道路】。已彻底按 4K 地形改走盆地平谷（零翻山脊！）且两端闭环：西起澄江滨江大道、东汇东峡大道 [1455,814]！",
     "coords": S([P_S6_RIVER_N,[1155,752],[1265,750],[1375,775],[1455,814]])},

    {"id": "CO_S6_LINK", "name": "河口北路（东峡大道 ↔ 东峡北麓路纵联支道）", "category": "road", "subType": "road_collector", "phase": 4, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【中型道路】。将东峡大道与北麓支道中段打通，均衡疏散河口新都北翼通勤车流。",
     "coords": S([[1265,810],[1265,780],[1265,750]])},

    {"id": "CO_S7_MARINA", "name": "月牙湾堤岸路（山阳北环—月牙游艇湾 Quay · 两端闭环）", "category": "road", "subType": "road_collector", "phase": 4, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "shoreType": "quay", "shoreNote": "【低矮亲水港池堤岸 (Marina Quay)】精确贴合北环与月牙游艇湾真实水线（+3~5m 低矮石砌护岸），东西两端直接折北汇入山阳滨海大道！",
     "notes": "游戏【中型道路】。西起山阳滨海大道 [362,378]，贴月牙湾水岸展开，东回山阳滨海大道 [795,432]，中段经晴海路与月牙路双线交汇主干道！",
     "coords": CO_S7_MARINA_PTS},

    {"id": "CO_S7_LINK_W", "name": "晴海路（山阳滨海大道 ↔ 月牙湾堤岸路西纵支道）", "category": "road", "subType": "road_collector", "phase": 4, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【中型道路】。经山阳立交(DDI)将过海车流降级导入山阳滨海大道与北环水岸。",
     "coords": S([[455,382],[455,425],P_S7_MARINA_W])},

    {"id": "CO_S7_LINK_E", "name": "月牙路（山阳东立交 ↔ 月牙湾环岛 ↔ 月牙湾堤岸路）", "category": "road", "subType": "road_collector", "phase": 4, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【中型道路】。串联苍岭山道、山阳东立交(SPUI)、月牙湾环岛与游艇码头，形成北岸南北降级主轴！",
     "coords": S([[685,318],[695,352],[675,378],P_S7_MARINA_E])},

    {"id": "CO_S7_HILL", "name": "苍岭山道（苍岭半山顺等高线S弯 · 两端汇入山阳滨海大道）", "category": "road", "subType": "road_collector", "phase": 4, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【中型/小型双车道】。西起山阳滨海大道 [388,380]，顺苍岭半山缓坡等高线（≤8%）优美盘旋，中交苍岭连接路与月牙路，东回山阳滨海大道 [818,440]！",
     "coords": S([[388,380],[415,318],[525,305],[615,314],[685,318],[752,348],[818,440]])},

    {"id": "CO_S7_HILL_LINK", "name": "苍岭连接路（苍岭山道 ↔ 山阳滨海大道中段支道）", "category": "road", "subType": "road_collector", "phase": 4, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【中型道路】。服务苍岭半山微巴（微11–微20路）快速下山接驳主干道与 1/2号线。",
     "coords": S([[562,310],[562,340],[562,368]])},

    {"id": "CO_S8_LINK", "name": "西原联络路（映心湖大道 ↔ 宣彤大道西端）", "category": "road", "subType": "road_collector", "phase": 5, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【中型道路】。把西原有机农林区与西津门户主干道系统平顺连通，农副产品不挤高速直接进城。",
     "coords": S([[185,1015],[175,905],[188,798]])},

    {"id": "CO_S9_TRUCK", "name": "东溟集疏环路（东溟重载编组站 300m 单向环）", "category": "road", "subType": "road_collector", "phase": 5, "type": "polyline", "color": "#38bdf8", "style": "solid",
     "notes": "游戏【单向中型道路】300米大环路，西接双镜环湖大道 [1338,265]、东接 [1468,265] 与东溟立交下匝道，右进右出永不堵死。",
     "coords": S([[1338,265],[1385,252],[1468,265],[1422,315],[1352,312],[1338,265]])},

    # ------------------------------------------------------------------
    # 滨海与跨峡慢行超级绿道 (NACTO / 哥本哈根模式 · 贴合真实水岸)
    # ------------------------------------------------------------------
    {"id": "GWY_SOUTH_BAY", "name": "宣湾南岸超级滨海绿道（宣中—彤湾—东湾）", "category": "road", "subType": "road_greenway", "phase": 1, "type": "polyline", "color": "#10b981", "style": "greenway",
     "notes": "游戏【人行道/滨海树荫步廊】。紧贴宣湾南岸水岸贯通中环、双山湾与东湾，步行比开车快直接分流 20–30% 短途私家车！",
     "coords": snap_to_shore_band([[378,728],[455,712],[548,672],[618,656],[705,695],[775,775],[855,838],[935,922]], target_dist=3.5)},

    {"id": "GWY_S1_SADDLE", "name": "双山鞍部生态步行天桥廊道", "category": "road", "subType": "road_greenway", "phase": 1, "type": "polyline", "color": "#10b981", "style": "greenway",
     "notes": "游戏【人行道 + 跨街步行天桥】。穿过西宣山与东彤山绿谷，架天桥跨越宣彤大道直通老港广场。",
     "coords": S([[575,830],[625,748],P_S1_SHORE_RAD])},

    {"id": "GWY_S4_FJORD", "name": "镜湾学府谷 60m 生态环湖绿道", "category": "road", "subType": "road_greenway", "phase": 3, "type": "polyline", "color": "#10b981", "style": "greenway",
     "notes": "游戏【人行道】。紧贴镜湾自然草坡串联宣彤大学各学院与图书馆，校园通勤零汽车化。",
     "coords": snap_to_shore_band([[445,1168],[538,1176],[618,1145],[682,1102],[748,1088],[818,1128],[868,1182]], target_dist=4.5)},

    {"id": "GWY_S5_WETLAND", "name": "白沙洲湿地观鸟栈道与晴澜海滨绿道", "category": "road", "subType": "road_greenway", "phase": 3, "type": "polyline", "color": "#10b981", "style": "greenway",
     "notes": "游戏【人行道】。保护白沙洲国家湿地零机动化，游客沿泻湖栈道步行直达晴澜湾度假酒店群。",
     "coords": S([[1132,1278],[1128,1352],[1138,1436],[1268,1446],[1445,1434]])},

    {"id": "GWY_EAST_STRAIT", "name": "澄江双岸跨桥人行与骑行观光连廊", "category": "road", "subType": "road_greenway", "phase": 4, "type": "polyline", "color": "#10b981", "style": "greenway",
     "notes": "借澄江生活桥与东屿大桥两侧独立人行/骑行道，实现东湾—河口新都—东屿岛—山阳全程慢行贯通。",
     "coords": S([[952,962],[1032,950],P_S6_RIVER_S,P_S6_RIVER_MID,P_S6_RIVER_N,[1025,675],[1112,565],[1085,508],[1018,498],[945,485]])},

    {"id": "GWY_NORTH_SHORE", "name": "山阳月牙湾超级滨海绿道", "category": "road", "subType": "road_greenway", "phase": 4, "type": "polyline", "color": "#10b981", "style": "greenway",
     "notes": "紧贴北环会展城与月牙游艇湾水岸一线，无缝接驳宣渡 F1 总站与 2号线 出口。",
     "coords": snap_to_shore_band([[375,445],[435,454],[532,404],[585,390],[638,400],[668,448],[745,468],[855,478],[945,485]], target_dist=3.5)},

    # ------------------------------------------------------------------
    # SYSTEM 2: 铁路与公共交通预留 (纯数字 1/2/3/4 号线 · 宣铁 S1/S2 · 电车 T1-T5)
    # ------------------------------------------------------------------
    {"id": "RL_S1", "name": "宣铁 S1 线（东西横贯城际高铁：西津门户—宣彤站—宣彤东站—东峡门户）", "category": "rail", "subType": "rail_intercity", "phase": 2, "type": "polyline", "color": "#2563eb", "style": "rail",
     "notes": "游戏【双轨铁路】。P2通西津门户至宣彤站；P4跨东峡经宣彤东站直出东峡门户 GW_E，贯通宣彤市东西！",
     "coords": S([[82,768],[245,795],[455,782],[655,775],[885,875],P_S6_RIVER_MID,[1335,815],[1508,825]])},

    {"id": "RL_S2", "name": "宣铁 S2 线（南北空港—镜湾—晴澜观光快铁）", "category": "rail", "subType": "rail_intercity", "phase": 3, "type": "polyline", "color": "#3b82f6", "style": "rail",
     "notes": "游戏【双轨铁路】。P3通宣彤站—宣彤南站（学府谷）—晴澜湾至 GW_SE；P5向西接宣彤机场站，截流大量游客与移民私家车。",
     "coords": S([[215,1265],[375,1175],[505,1085],[462,955],[455,782],[755,835],[922,1055],[1048,1195],[1245,1355],[1508,1365]])},

    {"id": "RL_FRT_W", "name": "西津—南洋港货运专列（零货列进主城）", "category": "rail", "subType": "rail_freight", "phase": 2, "type": "polyline", "color": "#e11d48", "style": "rail",
     "notes": "游戏【货运铁路】。在西津立体飞线 TN_FLY_W 与客铁架桥分离（留 ≥300m 缓冲防死锁），北接北涧走廊与西津轻货港，南接南洋港铁联运站。",
     "coords": S([[155,495],[175,785],[222,995],[312,1165],[382,1272]])},

    {"id": "RL_FRT_W_IN", "name": "西津门户外部货铁与宣中微仓支线", "category": "rail", "subType": "rail_freight", "phase": 2, "type": "polyline", "color": "#e11d48", "style": "rail",
     "notes": "西津门户 GW_W 接入后经立体飞线连接宣彤西货运总站与中环西缘微仓（微仓转小货车给 CBD 补货）。",
     "coords": S([[82,792],[175,785],[225,802],[358,808]])},

    {"id": "RL_FRT_NE", "name": "东溟重载货运专列（接东溟货运门户 GW_NE）", "category": "rail", "subType": "rail_freight", "phase": 5, "type": "polyline", "color": "#e11d48", "style": "rail",
     "notes": "游戏【双轨货运铁路】。专供东溟区双镜湖重工园与能源港，从 GW_NE 直接东进东出，南延经东屿山隧道补给东峡微仓。",
     "coords": S([[1508,235],[1388,285],[1285,365],[1268,585],[1272,785]])},

    {"id": "TR_M1", "name": "1号线（宣湾环线 · P4闭环）", "category": "rail", "subType": "transit_metro", "phase": 4, "type": "polyline", "color": "#22c55e", "style": "tunnel",
     "notes": "地下独立路权地铁！串联宣彤站—双山公园—东湾咀—宣彤东站—东屿岛—月牙湾—北环会展城，打造宣湾15分钟核心通勤环！",
     "coords": S([[455,782],[625,748],[868,858],P_S6_RIVER_MID,[1108,585],[945,485],[638,405],[455,382],[455,782]])},

    {"id": "TR_M2", "name": "2号线（南北科创线 · P3→P4）", "category": "rail", "subType": "transit_metro", "phase": 3, "type": "polyline", "color": "#06b6d4", "style": "tunnel",
     "notes": "P3先通镜湾学府谷—穿云屏山—宣彤站；P4向北潜过宣湾海底直达月牙湾游艇总站。",
     "coords": S([[825,1062],[505,1085],[462,945],[455,782],[545,585],[638,405]])},

    {"id": "TR_M3", "name": "3号线（东西空港线 · P5）", "category": "rail", "subType": "transit_metro", "phase": 5, "type": "polyline", "color": "#a855f7", "style": "tunnel",
     "notes": "大站快车地下动脉！贯通宣彤机场站—西津门户—宣彤站—双山公园—宣彤东站—东门枢轴。",
     "coords": S([[215,1265],[225,805],[455,782],[625,748],[888,895],P_S6_RIVER_MID,[1355,805]])},

    {"id": "TR_M4", "name": "4号线（东峡晴澜线 · P4）", "category": "rail", "subType": "transit_metro", "phase": 4, "type": "polyline", "color": "#f472b6", "style": "tunnel",
     "notes": "南北贯通东半城！串联东屿岛—宣彤东站—澄江南岸—白沙洲—晴澜湾度假区，与1/3号线在宣彤东站三线换乘。",
     "coords": S([[1085,508],[1108,655],P_S6_RIVER_MID,[1142,1025],[1165,1215],[1268,1374],[1435,1368]])},

    {"id": "TR_T1", "name": "电车 T1 线（宣中—彤湾—东湾—镜湾贯通线 · P2→P3）", "category": "rail", "subType": "transit_tram", "phase": 2, "type": "polyline", "color": "#eab308", "style": "solid",
     "notes": "直接铺在宣彤大道—东湾大道—东镜大道中轴，P3 可一路向南直通镜湾学府谷，实现南岸东西大贯通！",
     "coords": S([[355,795],[455,782],[525,768],[625,748],[742,782],[868,858],[952,962],[922,1055],[825,1062]])},

    {"id": "TR_T2", "name": "电车 T2 线（镜湾学府谷环线 · P3）", "category": "rail", "subType": "transit_tram", "phase": 3, "type": "polyline", "color": "#eab308", "style": "solid",
     "notes": "铺在学府大道正中轴，接送宣彤大学、宣彤理工与宣彤医大师生，东端在 [825,1062] 与 T1 线换乘。",
     "coords": S([[432,1075],[505,1085],[625,1065],[725,1032],[825,1062]])},

    {"id": "TR_T3", "name": "电车 T3 线（山阳阳光海岸线 · P4）", "category": "rail", "subType": "transit_tram", "phase": 4, "type": "polyline", "color": "#eab308", "style": "solid",
     "notes": "铺在山阳滨海大道中轴，串联北环会展城、月牙湾与东屿大桥。",
     "coords": S([[362,378],[455,382],[562,368],[675,378],[795,432],[945,485]])},

    {"id": "TR_T4", "name": "电车 T4 线（澄江滨江观光线 · P4）", "category": "rail", "subType": "transit_tram", "phase": 4, "type": "polyline", "color": "#eab308", "style": "solid",
     "notes": "沿澄江滨江大道亲水堤岸铺设，通勤观江两不误。",
     "coords": AR_S6_RIVER_PTS},

    {"id": "TR_T5", "name": "电车 T5 线（晴澜湾度假观光线 · P3）", "category": "rail", "subType": "transit_tram", "phase": 3, "type": "polyline", "color": "#eab308", "style": "solid",
     "notes": "沿晴澜滨海大道铺设，串联白沙洲湿地口与海滨酒店群。",
     "coords": S([[1128,1352],[1240,1372],[1365,1378],[1455,1368]])},

    {"id": "TR_BUS_P1", "name": "BRT 1路 & 101路（彤湾起步公交环线与P2快速公交走廊）", "category": "rail", "subType": "transit_bus", "phase": 1, "type": "polyline", "color": "#fb923c", "style": "dashed",
     "notes": "P1先用101路与微1路社区小巴走宣彤大道+望霞麓路串联彤湾双山；P2沿宣彤大道开 BRT 1路快速公交。",
     "coords": S([[245,805],[455,782],[625,748],[742,782],[715,818],[645,805],[565,832],[525,768],[455,782]])},

    # ------------------------------------------------------------------
    # SYSTEM 3: 航路系统 (宣彤云翼国际机场 · 04/22 逆风双跑道)
    # ------------------------------------------------------------------
    {"id": "AIR_RWY", "name": "宣彤云翼国际机场 04/22 逆风双跑道", "category": "air", "subType": "air_runway", "phase": 5, "type": "polyline", "color": "#c084fc", "style": "bridge",
     "notes": "严格顺 45° 西南风（逆风起降最安全），落位西原区最纯净上风平谷，噪音远离中环与北环高楼。",
     "coords": [[142,1342],[288,1196]]},

    {"id": "AIR_CORR", "name": "云翼机场进离场净空航路走廊", "category": "air", "subType": "air_corridor", "phase": 5, "type": "polyline", "color": "#a855f7", "style": "dashed",
     "notes": "进离场航线向南洋外海与西津水道空域爬升，完全避开宣中与山阳双CBD摩天楼群。",
     "coords": S([[35,1448],[142,1342],[288,1196],[395,1085],[225,520],[165,75]])},

    # ------------------------------------------------------------------
    # SYSTEM 4: 水路系统 (南洋货港 + 西津轻货北出 + 南北穿湾邮轮 + 宣渡 F1/F2/F3)
    # ------------------------------------------------------------------
    {"id": "WAT_CARGO", "name": "南洋远洋集装箱货运航道（接南洋航门 GW_SW）", "category": "water", "subType": "water_cargo", "phase": 3, "type": "polyline", "color": "#6366f1", "style": "dashed",
     "notes": "大型集装箱货轮仅走南洋外海进出宣彤港·南洋集装箱港区，严禁驶入宣湾与东峡水道！",
     "coords": S([[360,1515],[385,1425],[402,1340]])},

    {"id": "WAT_CARGO_NW", "name": "西津水道近海轻货航道（仅向北出西津北航门 GW_NW_SEA）", "category": "water", "subType": "water_cargo", "phase": 2, "type": "polyline", "color": "#818cf8", "style": "dashed",
     "notes": "游戏【航道】。P2提前吃海运红利！宣彤港·西津轻货港区仅经西津水道向北直出 GW_NW_SEA，绝不拐入宣湾！",
     "coords": S([[215,472],[242,455],[246,410],[247,360],[268,310],[294,260],[296,225],[230,185],[188,135],[202,82]])},

    {"id": "WAT_CRUISE", "name": "宣彤国际邮轮南北黄金穿湾线（南洋→东峡→宣湾母港→西津北出）", "category": "water", "subType": "water_cruise", "phase": 4, "type": "polyline", "color": "#38bdf8", "style": "dashed",
     "notes": "全城最震撼的“南进北出”不回头邮轮黄金水道：从南洋经晴澜湾、穿东峡停宣彤国际邮轮母港，再穿西津大桥底从西津北航门出海！",
     "coords": S([[895,1515],[955,1465],[1012,1380],[1006,1340],[1042,1280],[1065,1220],[1052,1160],[1100,1100],[1108,1040],[1088,980],[1042,920],[1025,860],[975,780],[895,700],[765,615],[635,642],[485,615],[345,585],[285,535],[252,480],[246,410],[247,360],[268,310],[294,260],[296,225],[230,185],[188,135],[202,82]])},

    {"id": "WAT_FERRY_BAY", "name": "宣渡 F1 线（宣湾环线水上巴士）", "category": "water", "subType": "water_ferry", "phase": 4, "type": "polyline", "color": "#f8fafc", "style": "dashed",
     "notes": "游戏【轮渡航线】。串联老港湾—中环码头—北环会展码头—月牙游艇湾—东屿西码头，水上直线跨湾极快！",
     "coords": S([[635,642],[572,620],[465,682],[465,480],[535,445],[595,422],[535,465],[545,568],[785,578],[930,595],[1025,642],[875,652],[635,642]])},

    {"id": "WAT_FERRY_STRAIT", "name": "宣渡 F2 线（澄江—东峡南北观光水巴）", "category": "water", "subType": "water_ferry", "phase": 4, "type": "polyline", "color": "#f8fafc", "style": "dashed",
     "notes": "游戏【轮渡航线】。沿东峡水道/澄江深水航道南北穿梭，串联东屿岛、河口新都、东湾咀与白沙洲门户！",
     "coords": S([[1092,580],[1045,620],[1005,680],[1008,760],[1035,860],[1042,920],[1088,980],[1108,1040],[1100,1100],[1052,1160]])},

    {"id": "WAT_FERRY_NW", "name": "宣渡 F3 线（西津水道—西津大桥观光水巴）", "category": "water", "subType": "water_ferry", "phase": 4, "type": "polyline", "color": "#f8fafc", "style": "dashed",
     "notes": "游戏【轮渡航线】。盘活西津水道！串联中环西码头、西津地铁换乘点、西津大桥观景码头与北环会展码头。",
     "coords": S([[465,682],[355,615],[285,535],[248,465],[247,360],[275,295],[294,265],[268,325],[252,435],[285,535],[375,555],[465,480]])},

    # ------------------------------------------------------------------
    # 19 处逐级降级分流立交与渠化节点 (精确落于共同坐标点 · 三级清晰分色！)
    #   橙色 = ①高速×②快速路(全互通) | 珊瑚红 = ②快速路×③主干道(DDI/SPUI降级) | 明黄 = ③主干道×④支道(环岛/渠化)
    # ------------------------------------------------------------------
    # === A. ① 高速 ↔ ② 快速路 (全互通立交：高速在此降级入城，严禁穿城！) ===
    {"id": "IC_WEST_TURB", "name": "西津立交（①宣西/西津高速 → ②南岸山前快速路 · 四向涡轮）", "category": "road", "subType": "road_interchange", "phase": 2, "type": "point", "color": "#f97316",
     "icType": "turbine", "icCode": "涡轮", "fromTo": "① 高速公路 × ② 城市快速路（城郊降级总口）",
     "upgradePath": "P2先建三向预留南口 → P3南延南洋港高速后合龙四向涡轮全互通。",
     "rampSpec": "高速不穿城总阀门：城际客车在此平稳转入【南岸山前快速路】，重卡走南北外环零进城！",
     "notes": "宣彤市西大门一级降级总枢纽，彻底拦截过境大货车。", "coords": [[165,805]]},

    {"id": "IC_EAST_TURB", "name": "东峡立交（①东峡/东溟高速 → ②跨江/北环快速路 · 四向涡轮）", "category": "road", "subType": "road_interchange", "phase": 4, "type": "point", "color": "#f97316",
     "icType": "turbine", "icCode": "涡轮", "fromTo": "① 高速公路 × ② 城市快速路（东境降级总口）",
     "upgradePath": "P4先通东西+北环三向 → P5北接东屿山货运隧道合龙四向涡轮。",
     "rampSpec": "东界城际高速在此降级入城；重卡直穿东屿山隧道赴东溟区，不扰澄江滨江区。",
     "notes": "宣彤市东半城一级降级总枢纽。", "coords": [[1272,882]]},

    {"id": "IC_S5_TRUMPET", "name": "晴澜城际立交（①晴澜高速 → ②晴澜快速路 / ③晴澜大道 · 喇叭）", "category": "road", "subType": "road_interchange", "phase": 3, "type": "point", "color": "#f97316",
     "icType": "trumpet", "icCode": "喇叭", "fromTo": "① 高速公路 × ② 城市快速路 × ③ 晴澜滨海大道",
     "upgradePath": "P3随 GW_SE 门户同步建成，兼具高速降级为晴澜快速路与导入滨海大道双功能。",
     "rampSpec": "旅游大巴下匝道留 ≥120m 蓄车段平滑汇入晴澜滨海大道。",
     "notes": "东南晴澜门户的高速→快速路/大道降级大门。", "coords": [[1365,1342]]},

    {"id": "IC_NW_Y", "name": "西津桥立交（①西津疏港高速 → ②西津大桥快速路 · 定向Y）", "category": "road", "subType": "road_interchange", "phase": 4, "type": "point", "color": "#f97316",
     "icType": "directional_y", "icCode": "定向Y", "fromTo": "① 高速公路 × ② 跨海快速路 × ③ 西津大道",
     "upgradePath": "P2建 S2 高速时桥头留空 → P4架西津斜拉桥顺势对接。",
     "rampSpec": "大半径定向匝道零急弯，旁设西津轻货港区专用下匝道衔接西津大道。",
     "notes": "西津高速与跨海斜拉大桥的优雅定向分流节点。", "coords": [[146,445]]},

    {"id": "IC_AIR_TRUMPET", "name": "空港立交（①西津疏港高速 → ②空港快速路 · 大喇叭）", "category": "road", "subType": "road_interchange", "phase": 5, "type": "point", "color": "#f97316",
     "icType": "trumpet", "icCode": "喇叭", "fromTo": "① 高速公路 × ② 空港快速路",
     "upgradePath": "P3建 S2 高速时留西侧绿地 → P5建云翼机场原地拍下大喇叭。",
     "rampSpec": "机场客流与南洋港重卡提前全立交分离，下匝道 ≥150m 缓冲。",
     "notes": "宣彤云翼国际机场的城际高速降级迎宾大门。", "coords": [[248,1075]]},

    {"id": "IC_PORT_SW_TRUMP", "name": "南洋港立交（①西津疏港高速 → ③南洋疏港大道 · 大喇叭）", "category": "road", "subType": "road_interchange", "phase": 3, "type": "point", "color": "#f97316",
     "icType": "trumpet", "icCode": "喇叭", "fromTo": "① 高速公路 × ③ 南洋疏港大道（深水港终点）",
     "upgradePath": "P3随宣彤港·南洋集装箱港区同步建成，重载喇叭直接对接港口大门。",
     "rampSpec": "大半径重载匝道配 ≥150m 港口集卡排队蓄车段，严禁倒灌高速主线。",
     "notes": "南洋远洋集装箱深水港专属重卡降级终点立交。", "coords": [[382,1272]]},

    {"id": "IC_NE_TRUMPET", "name": "东溟立交（①东溟货运高速 → ③双镜环湖大道 · 重载喇叭）", "category": "road", "subType": "road_interchange", "phase": 5, "type": "point", "color": "#f97316",
     "icType": "trumpet", "icCode": "喇叭", "fromTo": "① 高速公路 × ③ 双镜环湖大道",
     "upgradePath": "P5同步建成大半径重载型喇叭立交，直连 300m 东溟集疏环路。",
     "rampSpec": "大货车右进右出集疏环路，双镜湖重工园永不拥堵。",
     "notes": "东溟区重工能源港专属重载降级出口。", "coords": [[1395,278]]},

    # === B. ② 城市快速路 ↔ ②/③ 主干道 (DDI / SPUI / 喇叭 / 定向Y 精准降级分流！) ===
    {"id": "IC_P1_TRUMPET", "name": "双山东立交（②南岸/东湾快速路 → ③双山大道 · P1转盘升喇叭）", "category": "road", "subType": "road_interchange", "phase": 1, "type": "point", "color": "#fb7185",
     "icType": "trumpet", "icCode": "喇叭", "fromTo": "② 城市快速路（山前/东湾/地下内环） × ③ 双山大道",
     "upgradePath": "P1开局先放小圆环并留80m树圈不盖楼 → P2车多后原位升级大喇叭全互通，零拆迁！",
     "rampSpec": "下匝道经双山大道平滑降级导入彤湾区，重卡禁入西侧中环地下快速路。",
     "notes": "彤湾区最早落地的不拆路降级样板立交！", "coords": [[715,846]]},

    {"id": "IC_CBD_DDI", "name": "宣中立交（②中环地下快环/海底隧道 → ③宣彤站前大道 · DDI）", "category": "road", "subType": "road_interchange", "phase": 2, "type": "point", "color": "#fb7185",
     "icType": "ddi", "icCode": "DDI", "fromTo": "② 地下快速路/海底隧道 × ③ 宣彤站前大道",
     "upgradePath": "P2先启中环地下内环出口 → P4北通宣湾海底隧道。",
     "rampSpec": "占地极小、左转零冲突（吞吐2.5倍）！匝道口禁行重卡，出站直接降级进入站前大道与宣彤大道。",
     "notes": "中环金融城核心的二级降级高效分流口。", "coords": [[455,755]]},

    {"id": "IC_S4_DDI", "name": "云屏立交（②南岸山前快速路 × ②云屏山隧道 × ③站前大道 · DDI）", "category": "road", "subType": "road_interchange", "phase": 3, "type": "point", "color": "#fb7185",
     "icType": "ddi", "icCode": "DDI", "fromTo": "② 山前快速路 × ② 云屏山隧道 × ③ 宣彤站前大道",
     "upgradePath": "P1-P2预留云屏隘口北侧绿地 → P3打通云屏山隧道时原位建 DDI。",
     "rampSpec": "出口留 ≥150m 蓄车段防倒灌山前快速路，南向隧道直通镜湾区。",
     "notes": "南岸主城与镜湾穿山隧道之间的二级转换枢纽。", "coords": [[445,872]]},

    {"id": "IC_S4_N_DDI", "name": "镜湾北立交（②云屏山隧道南口 → ③学府大道 · DDI）", "category": "road", "subType": "road_interchange", "phase": 3, "type": "point", "color": "#fb7185",
     "icType": "ddi", "icCode": "DDI", "fromTo": "② 云屏穿山快速路 × ③ 学府大道",
     "upgradePath": "P3随云屏山隧道同步建成，出隧道直接通过 DDI 降级分流至学府大道与知行路！",
     "rampSpec": "完美避免快速路车流直接冲撞校园小街，下匝道 ≥120m 缓冲。",
     "notes": "镜湾学府谷西入口的标准快速路→大道降级立交。", "coords": [[505,1085]]},

    {"id": "IC_S3_SPUI", "name": "东湾咀立交（②东湾快速路 → ③东湾大道/松涛山道 · SPUI）", "category": "road", "subType": "road_interchange", "phase": 2, "type": "point", "color": "#fb7185",
     "icType": "spui", "icCode": "SPUI", "fromTo": "② 东湾快速路 × ④ 东湾咀连接路 → ③ 东湾大道",
     "upgradePath": "P2一次性拉出单点紧凑菱形下穿结构，贴半岛山坡极省地。",
     "rampSpec": "四条对角匝道汇于桥面单一灯组，向北接东湾大道、向南接松涛山道。",
     "notes": "东湾区中段紧凑高效的降级出入口。", "coords": [[805,868]]},

    {"id": "IC_E_CROSS_Y", "name": "东湾跨江立交（②东湾快速路 × ②东峡跨江快速路 · 定向Y）", "category": "road", "subType": "road_interchange", "phase": 4, "type": "point", "color": "#fb7185",
     "icType": "directional_y", "icCode": "定向Y", "fromTo": "② 东湾快速路 × ② 东峡大桥快速路",
     "upgradePath": "P2建东湾快速路时预留东口 → P4引出双幅高架桥无缝跨峡。",
     "rampSpec": "全定向无交织快速路互通，保障东西两岸高速直达。",
     "notes": "缝合东西两岸的高颜值快速路定向立交。", "coords": [[888,922]]},

    {"id": "IC_S3_S4_DDI", "name": "东镜立交（②东湾快速路 → ③东湾大道 & 东镜大道 · DDI）", "category": "road", "subType": "road_interchange", "phase": 3, "type": "point", "color": "#fb7185",
     "icType": "ddi", "icCode": "DDI", "fromTo": "② 东湾快速路 × ③ 东湾大道 / 东镜大道（东湾↔镜湾核心！）",
     "upgradePath": "P2东湾快速路建好后预留平谷用地 → P3打通东镜大道时原位建 DDI 立交！",
     "rampSpec": "核心打通东湾区与镜湾区：快速路车流可在此高效降级进入东镜大道直奔学府谷，彻底消除两区割裂！",
     "notes": "v3.3 新增关键降级枢纽！让东湾区与镜湾区实现快速路+主干道+支道三重直连。", "coords": [[922,1055]]},

    {"id": "IC_SE_TRUMPET", "name": "白沙洲立交（②白沙洲跨海快路 × ②晴澜快路 → ③晴澜大道 · 喇叭）", "category": "road", "subType": "road_interchange", "phase": 3, "type": "point", "color": "#fb7185",
     "icType": "trumpet", "icCode": "喇叭", "fromTo": "② 跨海/晴澜快速路 × ③ 晴澜滨海大道",
     "upgradePath": "P3随白沙洲大桥同步建成，顺山麓盘出喇叭口引流至晴澜滨海大道西端。",
     "rampSpec": "严格避让西侧白沙洲国家湿地红线，保护湿地静谧。",
     "notes": "晴澜区西侧门户的快速路→大道降级立交。", "coords": [[1145,1288]]},

    {"id": "IC_S6_SPUI", "name": "澄江立交（②东峡跨江快速路 → ③东峡大道/澄江大道 · SPUI）", "category": "road", "subType": "road_interchange", "phase": 4, "type": "point", "color": "#fb7185",
     "icType": "spui", "icCode": "SPUI", "fromTo": "② 东峡跨江快速路 × ③ 东峡大道",
     "upgradePath": "P4配合宣彤东站五网枢纽同步落地。",
     "rampSpec": "下穿河口新都不挡澄江江景，向西 100m 即接宣彤东站换乘 1/3/4号线与 T4 电车。",
     "notes": "河口新都核心的紧凑快速路→大道降级口。", "coords": [[1148,862]]},

    {"id": "IC_N_CBD_DDI", "name": "山阳立交（②宣湾海底隧道 → ③山阳滨海大道 / ④晴海路 · DDI）", "category": "road", "subType": "road_interchange", "phase": 4, "type": "point", "color": "#fb7185",
     "icType": "ddi", "icCode": "DDI", "fromTo": "② 宣湾海底隧道 / 山阳地下快速路 × ④ 晴海路 → ③ 山阳滨海大道",
     "upgradePath": "P4随宣湾海底隧道同步启用。",
     "rampSpec": "零左转冲突快速疏解过海车流，经晴海路南北同步分流至山阳滨海大道与月牙湾堤岸路，严禁重卡进隧道。",
     "notes": "山阳北环会展城地下高效降级门户。", "coords": [[455,425]]},

    {"id": "IC_S7_E_SPUI", "name": "山阳东立交（②山阳北环快速路 → ④月牙路 → ③山阳滨海大道 · SPUI）", "category": "road", "subType": "road_interchange", "phase": 4, "type": "point", "color": "#fb7185",
     "icType": "spui", "icCode": "SPUI", "fromTo": "② 山阳北环快速路 × ④ 月牙路 → ③ 山阳滨海大道",
     "upgradePath": "P4随山阳北环快速路同步建成，南接月牙湾环岛与游艇湾，北接苍岭山道 P+R。",
     "rampSpec": "下匝道 ≥120m 蓄车段，实现北环快路→大道→半山/游艇湾三级平滑降级。",
     "notes": "山阳区东翼关键降级接口。", "coords": [[695,352]]},

    # === C. ③ 主干道 ↔ ④ 支道 (示范有机大环岛 / 不对称渠化平交) ===
    {"id": "IC_S1_RND", "name": "双山坊环岛（③宣彤大道 × ③双山大道 · 有机大环岛）", "category": "road", "subType": "road_interchange", "phase": 1, "type": "point", "color": "#facc15",
     "icType": "roundabout_asym", "icCode": "环岛", "fromTo": "③ 主干道 × ③/④ 支道（老城平交示范）",
     "upgradePath": "P1用中型环岛 → P2随宣彤大道扩6车道升大型绿化环岛 + 电车 T1 优先。",
     "rampSpec": "其余大道×支道平交口末 60m 用 3+2 不对称左转道 + 关闭路边停车，严禁大道直挂密集小街。",
     "notes": "双山鞍部有机弧线交汇标杆。", "coords": [[625,748]]},

    {"id": "IC_S7_MARINA_RND", "name": "月牙湾环岛（③山阳滨海大道 × ④月牙路 · 滨海有机环岛）", "category": "road", "subType": "road_interchange", "phase": 4, "type": "point", "color": "#facc15",
     "icType": "roundabout_asym", "icCode": "环岛", "fromTo": "③ 山阳滨海大道 × ④ 月牙路（北岸平交示范）",
     "upgradePath": "P4同步建成带树荫中心岛与电车 T3 优先信号的慢行友好环岛。",
     "rampSpec": "外侧宽斑马线无缝接驳山阳滨海绿道与宣渡 F1 码头。",
     "notes": "月牙游艇湾主干道→支道降级示范节点。", "coords": [[675,378]]},

    # ------------------------------------------------------------------
    # KEY RAIL FLYOVER, PORT, HUB, DEPOT & P+R NODES (宣彤市标准命名)
    # ------------------------------------------------------------------
    {"id": "GW_NW_SEA", "name": "西津北航门（北界西津水道外部海运口）", "category": "water", "subType": "water_cruise", "phase": 2, "type": "point", "color": "#38bdf8",
     "notes": "游戏内拉航道到北界 [202, 87] 开通北向海运外部连接！供西津轻货港与南北穿湾邮轮双向通航。", "coords": [[202,87]]},
    {"id": "TN_PORT_NW", "name": "宣彤港·西津轻货港区（P2提前海运分流）", "category": "water", "subType": "water_cargo", "phase": 2, "type": "point", "color": "#818cf8",
     "notes": "紧邻宣中北涧走廊西津大道，货轮仅向北经西津水道直出西津北航门，严禁拐入宣湾！", "coords": [[200,478]]},
    {"id": "TN_FLY_W", "name": "西津客货铁立体飞线（宣彤西货运总站 · ≥300m防死锁）", "category": "rail", "subType": "rail_freight", "phase": 2, "type": "point", "color": "#e11d48",
     "notes": "宣铁 S1 客线与西津货铁架桥立体分离，道岔后留 ≥300m 缓冲防长货列死锁。", "coords": [[175,785]]},
    {"id": "TN_PR_W", "name": "宣中西缘公交/电车车库 & P+R 换乘中心", "category": "rail", "subType": "transit_bus", "phase": 2, "type": "point", "color": "#fb923c",
     "notes": "落位宣彤大道与中环滨海堤岸路西端交汇处旁，中环拉高停车费引导私家车外围换乘 BRT 与电车 T1。", "coords": [[358,808]]},
    {"id": "TN_MET_DEP", "name": "西津地铁总车库预留平地", "category": "rail", "subType": "transit_metro", "phase": 3, "type": "point", "color": "#06b6d4",
     "notes": "落位北涧联络路旁平地，地下出入段线直连 1/2/3号线。", "coords": [[218,695]]},
    {"id": "TN_PORT_SW", "name": "宣彤港·南洋集装箱港区（南洋港铁联运站）", "category": "water", "subType": "water_cargo", "phase": 3, "type": "point", "color": "#6366f1",
     "notes": "南洋外海远洋深水集装箱大港，港铁直连南洋港立交。", "coords": [[395,1292]]},
    {"id": "TN_PR_N", "name": "苍岭半山脚 P+R 换乘中心（微11-微20接驳站）", "category": "rail", "subType": "transit_bus", "phase": 4, "type": "point", "color": "#fb923c",
     "notes": "紧邻苍岭山道与山阳东立交，拦截半山别墅私家车换乘 1/2号线 过海进宣中。", "coords": [[685,332]]},
    {"id": "TN_FERRY_N", "name": "月牙湾游艇码头与宣渡 F1 轮渡总站", "category": "water", "subType": "water_ferry", "phase": 4, "type": "point", "color": "#38bdf8",
     "notes": "2号线（月牙湾）+ 宣渡 F1 线无缝换乘核心。", "coords": [[612,418]]},
    {"id": "TN_EAST_HUB", "name": "宣彤东站综合枢纽（宣铁S1 + 1/3/4号线 + T4 + F2）", "category": "rail", "subType": "rail_intercity", "phase": 4, "type": "point", "color": "#10b981",
     "notes": "东峡河口新都五网合一交通心脏，三线地铁+国铁+电车+轮渡零换乘。", "coords": [P_S6_RIVER_MID]},
    {"id": "TN_FLY_NE", "name": "东溟重载编组站 & 立体飞线（接 GW_NE）", "category": "rail", "subType": "rail_freight", "phase": 5, "type": "point", "color": "#e11d48",
     "notes": "东溟区双镜湖重工园与东溟能源港专属重载编组总站。", "coords": [[1388,285]]},
    {"id": "TN_AIR_HUB", "name": "宣彤机场站空铁枢纽（宣铁S2 + 3号线）", "category": "air", "subType": "air_runway", "phase": 5, "type": "point", "color": "#c084fc",
     "notes": "宣彤云翼国际机场航站楼无缝衔接宣铁 S2 线与 3号线。", "coords": [[215,1265]]}
]

# ==============================================================================
# GENERATE CLEAN ORGANIC LOCAL STREETS (NO ALLEYS PER USER REQUEST!)
# ==============================================================================
traffic_feats += extract_coastal_organic_network("S1", 1, levels_local=[26, 56, 88, 118], radial_spacing=40, radial_len=112, prefix="S1_ORG")
traffic_feats += extract_coastal_organic_network("S2", 2, levels_local=[26, 58, 92, 126, 160], radial_spacing=44, radial_len=148, prefix="S2_ORG")
traffic_feats += extract_coastal_organic_network("S3", 2, levels_local=[24, 54, 86, 118], radial_spacing=44, radial_len=115, prefix="S3_ORG")
traffic_feats += extract_coastal_organic_network("S5", 3, levels_local=[42, 80, 118], radial_spacing=48, radial_len=118, prefix="S5_ORG")
traffic_feats += extract_coastal_organic_network("S7", 4, levels_local=[26, 58, 92, 128, 164], radial_spacing=46, radial_len=148, prefix="S7_ORG")

traffic_feats += generate_fishbone_valley_network("S4", 3, [[432,1075],[505,1085],[625,1065],[725,1035],[865,1115]], rib_spacing=44, rib_len=82, bend=0.20, prefix="S4_VLY")
traffic_feats += generate_fishbone_valley_network("S5", 3, [[1185,1358],[1285,1375],[1385,1375],[1468,1362]], rib_spacing=44, rib_len=74, bend=0.18, prefix="S5_VLY")
traffic_feats += generate_fishbone_valley_network("S6", 4, [[1135,885],[1165,830],[1275,805],[1415,815]], rib_spacing=44, rib_len=95, bend=0.18, prefix="S6_VLY")
traffic_feats += generate_fishbone_valley_network("S6", 4, [[1065,735],[1055,655],[1108,565]], rib_spacing=42, rib_len=65, bend=0.20, prefix="S6E_VLY")
traffic_feats += generate_fishbone_valley_network("S8", 5, [[185,1015],[182,1115],[188,1215]], rib_spacing=48, rib_len=82, bend=0.15, prefix="S8_VLY")
traffic_feats += generate_fishbone_valley_network("S9", 5, [[1335,172],[1425,175],[1462,265],[1435,345]], rib_spacing=44, rib_len=76, bend=0.20, prefix="S9_VLY")

# ==============================================================================
# MATHEMATICAL TOPOLOGY, STEP-DOWN CONNECTIVITY & WATER-INTRUSION VERIFIER
# ==============================================================================
def min_dist_poly_to_poly(poly_a, poly_b):
    # Dense point sampling along both polylines to find exact minimum separation
    def sample(poly):
        out = []
        for i in range(len(poly) - 1):
            p0, p1 = np.array(poly[i]), np.array(poly[i + 1])
            st = max(1, int(np.hypot(*(p1 - p0)) / 3))
            for s in range(st + 1):
                out.append(p0 + (p1 - p0) * (s / st))
        return np.array(out) if out else np.array(poly)
    sa, sb = sample(poly_a), sample(poly_b)
    d2 = ((sa[:, None, :] - sb[None, :, :]) ** 2).sum(axis=2)
    return float(np.sqrt(d2.min()))

arterials = [f for f in traffic_feats if f["subType"] == "road_arterial"]
collectors = [f for f in traffic_feats if f["subType"] == "road_collector"]
expressways = [f for f in traffic_feats if f["subType"] == "road_express"]
highways = [f for f in traffic_feats if f["subType"] == "road_highway"]

print("=== v3.3 STEP-DOWN CONNECTIVITY AUDIT ===")
dangling_co = []
for co in collectors:
    hits = [ar["id"] for ar in arterials if min_dist_poly_to_poly(co["coords"], ar["coords"]) <= 5.0]
    if not hits:
        dangling_co.append(co["id"])
    print(f"  Collector {co['id']:16s} -> Arterials ({len(hits)}): {hits}")
assert len(dangling_co) == 0, f"Dangling collectors not connected to any Arterial: {dangling_co}"

# Verify zero alleys and 0 water hits on local streets
alley_cnt = sum(1 for f in traffic_feats if f["subType"] == "road_alley")
local_cnt = sum(1 for f in traffic_feats if f["subType"] == "road_local")
water_hits = sum(
    1 for f in traffic_feats if f["subType"] == "road_local"
    for p in f["coords"] if WATER[int(round(p[1])), int(round(p[0]))]
)
print(f"Total v3.3 features: {len(traffic_feats)} | HW:{len(highways)} EX:{len(expressways)} AR:{len(arterials)} CO:{len(collectors)} Local:{local_cnt} Alley:{alley_cnt} | Local water hits:{water_hits}")

traffic_obj = {
    "meta": {
        "title": "宣彤市·路网与综合交通专精 v3.3（高速不穿城 · 五级逐级降级分流 · 东湾镜湾直连 · 精准贴岸）",
        "version": "3.3",
        "canvas": {"width": 1600, "height": 1600, "file": "assets/map-master.jpg", "playableRect": [82, 87, 1508, 1513]},
        "noRebuildTips": [
            "【五级逐级降级铁律（严禁跳级 / 高速不穿城）】①城际高速(S1-S5)仅走外围边界与疏港外环，绝不穿城；在城郊总枢纽(橙菱形涡轮/喇叭)降级为 ②城市快速路(城内用公路资产建)。",
            "【快速路→大道→支道逐级分流】②城市快速路只在红菱形 DDI/SPUI 降级进入 ③主干道(XX大道)；③主干道通过环岛或 3+2 不对称平交与 ④支道(XX路/山道/环路)闭环交汇；⑤普通道路围绕大道与支道展开（小巷游戏内自由发挥）。",
            "【东湾↔镜湾三重直连 + 零翻山脊】新增东镜立交(DDI)+东镜大道直连东湾大道与学府大道，松涛山道南延无缝接镜湾环湖路；云屏山与东屿山主峰均走隧道，东湾快速路绕避松涛南丘！",
            "【精准贴岸 Quay + 不拆路秘诀】中环滨海堤岸路、澄江滨江大道、月牙湾堤岸路已精确吸附至真实水线(距岸~45m)；P1起步大道先铺双车道空1格种树、双山东先画小转盘，后期原地升级零拆迁！"
        ]
    },
    "interchangeCatalog": {
        "turbine": {
            "name": "四向涡轮全互通立交 (Turbine Interchange)",
            "short": "涡轮立交",
            "level": "① 城际高速 × ② 城市快速路（西津立交 / 东峡立交）",
            "image": "./assets/interchanges/turbine.jpg",
            "pros": "高速不穿城的总阀门！四向全速顺滑曲线无交织、无红绿灯，客车降级进城走快速路，重卡走外围疏港高速零穿城。",
            "cs2Build": "《天际线2》实操：可用自带【三叶草/涡轮立交】资产，或用单向2车道高速+连续曲线工具绕中心画4条平滑右旋高架匝道，坡度 ≤6%。",
            "rampRule": "重卡全速直行外环不降速；入城快速路方向保持 ≥150m 加减速合流段。"
        },
        "trumpet": {
            "name": "大喇叭型三向全互通立交 (Trumpet Interchange)",
            "short": "大喇叭立交",
            "level": "①/② 高速/快路 × ②/③ 门户降级（双山东/晴澜/白沙洲/空港/南洋港/东溟立交）",
            "image": "./assets/interchanges/trumpet.jpg",
            "pros": "占地小、造价低、三向全互通无红绿灯，非常适合双山东立交 P1 小转盘原地升级，以及空港、深水港、晴澜与东溟降级接口。",
            "cs2Build": "《天际线2》实操：游戏【高速公路立交】菜单直接内置【喇叭立交】！P1开局先放小圆环并留 80m 树圈，P2 直接删圆环原地拍下，零拆迁。",
            "rampRule": "环圈半径 ≥40m 保证大货车流畅转向；下匝道接城市大道前留 ≥120m 蓄车段。"
        },
        "directional_y": {
            "name": "全定向 Y 型高架立交 (Directional Y Interchange)",
            "short": "定向Y型",
            "level": "①/② 高速/快路 × ② 跨海跨江大桥（西津桥/东湾跨江立交）",
            "image": "./assets/interchanges/directional_y.jpg",
            "pros": "无任何急转小环圈，全向保持 80–100km/h 高速通行，顺势拉起上西津高塔斜拉大桥与东峡大桥，视觉极佳。",
            "cs2Build": "《天际线2》实操：用【单向2车道高速】+【连续曲线工具】将主线一分为二，一条高架10m跨越另一条，柔和衔接桥头引道。",
            "rampRule": "分流口前 100m 提前用【高速公路车道数学】增宽 1 条专用分流道，彻底杜绝并线堵车。"
        },
        "ddi": {
            "name": "分流菱形立交 (Diverging Diamond / DDI)",
            "short": "DDI分流菱形",
            "level": "② 城市快速路/隧道 × ③ 主干道降级（宣中/云屏/镜湾北/东镜/山阳立交）",
            "image": "./assets/interchanges/ddi.jpg",
            "pros": "快速路降级进大道的现代工程神器！桥面主干道短暂“交叉换边”彻底消除左转冲突，占地极小但吞吐量是普通十字路口的 2.5 倍！",
            "cs2Build": "《天际线2》实操：下层走快速路/隧道出口，上层用两条单向2车道大道以约 45° 交叉过桥再换回，四角接单向1-2车道上下匝道。",
            "rampRule": "最适合宣湾海底隧道、云屏山隧道与东镜大道接口！隧道入口设重卡禁行牌防止大卡车涌入。"
        },
        "spui": {
            "name": "单点城市立交 (Single-Point Urban / SPUI)",
            "short": "SPUI单点立交",
            "level": "② 城市快速路 × ③/④ 大道支道紧凑降级（东湾咀/澄江/山阳东立交）",
            "image": "./assets/interchanges/spui.jpg",
            "pros": "四条对角匝道在快速路正上方汇成唯一一个宽阔信号交叉口，比普通菱形立交更省地、左转半径超大，贴山坡和半岛最好用。",
            "cs2Build": "《天际线2》实操：快速路下沉 -10m 下穿，地面大道/支道保持水平，两侧四条斜向匝道以平滑弧线汇入桥正中同一个节点，关闭路侧停车。",
            "rampRule": "出口匝道留足 ≥120m 蓄车段，且与下一个平交口保持 ≥150m 间距防溢流。"
        },
        "roundabout_asym": {
            "name": "有机多车道大环岛 / 3+2 不对称渠化平交",
            "short": "有机大环岛",
            "level": "③ 主干道（XX大道） × ④ 支道（XX路/山道）降级交汇标准",
            "image": "./assets/interchanges/roundabout_asym.jpg",
            "pros": "主干道与支道交汇标杆！避免密集红绿灯切碎有机弧线街区；中心岛种树成景，外圈配电车优先与安全斑马线。",
            "cs2Build": "《天际线2》实操：核心大道交汇用【中型/大型环岛】；普通大道×支道平交口在距离路口最后 60m 用【不对称道路 3+2】增加左转专用道，同时关闭路侧停车。",
            "rampRule": "大道只与支道相交（间距 ≥150–250m），不直接挂密集普通小街；普通街道先汇入支道再上大道！"
        }
    },
    "phases": [
        {"id": 1, "code": "P1", "name": "彤湾区起步：拆默认路，南岸山前快速路→双山东转盘→双山大道/宣彤大道→老港&望霞麓闭环支道"},
        {"id": 2, "code": "P2", "name": "宣中+东湾双翼：西津立交高速降级入城、中环地下快环+宣中DDI、中环Quay堤岸闭环、西津轻货港"},
        {"id": 3, "code": "P3", "name": "镜湾+晴澜+东镜直连：云屏山隧道→镜湾北DDI、新增东镜立交+东镜大道三重打通东湾↔镜湾、晴澜闭环"},
        {"id": 4, "code": "P4", "name": "东峡+山阳合龙：东峡立交降级入城、宣湾海底隧道+西津大桥+东屿双桥+澄江/月牙湾Quay+1/2/4号线"},
        {"id": 5, "code": "P5", "name": "西原+东溟封顶：空港立交+云翼国际机场(04/22跑道)+东屿山货运隧道直抵双镜湖重工园+3号线"}
    ],
    "categories": [
        {"id": "road", "name": "🚗 五级逐级降级路网 + 20处降级立交 & 绿道"},
        {"id": "rail", "name": "🚆 宣铁、地铁 1–4 号线、电车与公交"},
        {"id": "air", "name": "✈️ 云翼国际机场航路"},
        {"id": "water", "name": "🚢 南洋、宣湾、东峡与西津水道"}
    ],
    "subTypes": [
        {"id": "road_highway", "category": "road", "name": "① 高速公路 (外围城际/疏港，严禁穿城！)", "color": "#f97316", "width": 5.6},
        {"id": "road_express", "category": "road", "name": "② 城市快速路 (城内红明线/蓝虚隧道 · 用公路资产建)", "color": "#fb7185", "width": 4.3},
        {"id": "road_arterial", "category": "road", "name": "③ 主干道 (明黄 · 专用“XX大道” · 含东镜大道)", "color": "#facc15", "width": 3.4},
        {"id": "road_collector", "category": "road", "name": "④ 支道/次干道 (天青 · 100% 闭环交汇主干道)", "color": "#38bdf8", "width": 2.4},
        {"id": "road_local", "category": "road", "name": "⑤ 普通道路 (银白 · 围绕大道与支道的生态街坊)", "color": "#e2e8f0", "width": 1.3},
        {"id": "road_interchange", "category": "road", "name": "★ 20处逐级降级立交/环岛 (点击看现实航拍图!)", "color": "#f97316", "width": 4.0},
        {"id": "road_greenway", "category": "road", "name": "🌿 滨海与跨峡慢行超级绿道", "color": "#10b981", "width": 2.6},
        {"id": "rail_intercity", "category": "rail", "name": "国铁客运 / 宣铁 S1-S2 市域快铁", "color": "#2563eb", "width": 3.8},
        {"id": "rail_freight", "category": "rail", "name": "西津 & 东溟重载货运专列 (零进主城)", "color": "#e11d48", "width": 3.8},
        {"id": "transit_metro", "category": "rail", "name": "纯数字地铁线网 (1/2/3/4号线)", "color": "#06b6d4", "width": 3.2},
        {"id": "transit_tram", "category": "rail", "name": "有轨电车走廊 (电车 T1–T5 线)", "color": "#eab308", "width": 2.6},
        {"id": "transit_bus", "category": "rail", "name": "BRT 1–9路 / 公交与 P+R 换乘预留", "color": "#fb923c", "width": 2.4},
        {"id": "air_runway", "category": "air", "name": "宣彤云翼国际机场 04/22 逆风双跑道", "color": "#c084fc", "width": 6.0},
        {"id": "air_corridor", "category": "air", "name": "云翼机场进离场净空航路走廊", "color": "#a855f7", "width": 2.5},
        {"id": "water_cargo", "category": "water", "name": "南洋集装箱 + 西津近海轻货航道", "color": "#6366f1", "width": 3.5},
        {"id": "water_cruise", "category": "water", "name": "宣彤国际邮轮南北穿湾航线 (南进北出)", "color": "#38bdf8", "width": 3.0},
        {"id": "water_ferry", "category": "water", "name": "水上巴士 (宣渡 F1/F2/F3 线)", "color": "#f8fafc", "width": 2.8}
    ],
    "features": traffic_feats
}

existing_traffic = os.path.join(CONTENT_DIR, "traffic.json")
if os.path.exists(existing_traffic):
    with open(existing_traffic, "r", encoding="utf-8") as f:
        old_traffic = json.load(f)
    old_meta = old_traffic.get("meta", {})
    if old_meta.get("ui"):
        traffic_obj["meta"].setdefault("ui", old_meta["ui"])
    if old_traffic.get("shoreClasses"):
        traffic_obj.setdefault("shoreClasses", old_traffic["shoreClasses"])
    if old_traffic.get("shorelines"):
        traffic_obj.setdefault("shorelines", old_traffic["shorelines"])
traffic_obj = enrich_traffic(traffic_obj)

with open(os.path.join(OUT_DIR, "traffic.json"), "w", encoding="utf-8") as f:
    json.dump(traffic_obj, f, ensure_ascii=False, indent=2)
    f.write("\n")

print("Wrote", os.path.join(OUT_DIR, "traffic.json"))
if not APPLY:
    print("Preview only. Rerun with --apply to update content/traffic.json, then run python tools/build.py.")
else:
    print("Applied to content/traffic.json. Run python tools/build.py to regenerate data/traffic.js + manifest.json.")
