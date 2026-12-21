import json
import math
import os
import sys
import numpy as np
from PIL import Image, ImageDraw
from scipy.ndimage import (
    distance_transform_edt,
    gaussian_filter,
    binary_opening,
    binary_closing,
    label,
)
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
from enrich_ui_contract import enrich_zoning
from district_geometry import district_mask, geometry_mask, load_twin_hills, twin_hills_mask
import content_store

# ==============================================================================
# 1. Load master terrain masks (exact AGENTS.md §2 benchmarks) + strategy + traffic
# ==============================================================================
im = np.array(Image.open(os.path.join(BASE_DIR, "assets", "map-master.jpg")), dtype=float)
H, W, _ = im.shape  # 1600 x 1600
yy, xx = np.mgrid[0:H, 0:W]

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

DIST_WATER = distance_transform_edt(~WATER)
DIST_SMOOTH = gaussian_filter(DIST_WATER, sigma=14.0)

with open(os.path.join(CONTENT_DIR, "strategy.json"), "r", encoding="utf-8") as f:
    STRATEGY = json.load(f)
with open(os.path.join(CONTENT_DIR, "traffic.json"), "r", encoding="utf-8") as f:
    TRAFFIC = json.load(f)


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

# Twin-hill protection comes from the approved polygon set (data/twin-hills.json).
# core is the hard boundary; shoulder is the outer cautious-development ring.
TWIN_HILLS = load_twin_hills()
HILL_W_MASK = geometry_mask(TWIN_HILLS[0]["core"], (H, W))
HILL_E_MASK = geometry_mask(TWIN_HILLS[1]["core"], (H, W))
TWIN_HILLS_CORE = twin_hills_mask("core", (H, W))
TWIN_HILLS_SHOULDER = twin_hills_mask("shoulder", (H, W)) & ~TWIN_HILLS_CORE
TWIN_HILLS_STRICT = TWIN_HILLS_CORE
# Generator keeps new blocks out of the cautious shoulder ring too.
TWIN_HILLS_PAD = TWIN_HILLS_CORE | TWIN_HILLS_SHOULDER

# P1 Roundabout -> P2 Trumpet Interchange reserve circle at IC_P1_TRUMPET (715, 846)
IC_P1_RESERVE = np.hypot(xx - 715.0, yy - 846.0) <= 21.0

PLAYABLE = np.zeros((H, W), dtype=bool)
PLAYABLE[90:1510, 86:1504] = True

ROAD_MAP = {f["id"]: f["coords"] for f in TRAFFIC["features"] if f["type"] == "polyline"}


# ==============================================================================
# 2. Curve-Side Predicates & Road Barrier Masks (Strict Organic Street Hugging)
# ==============================================================================
def draw_polylines_mask(road_ids_and_widths):
    """Rasterize road corridors onto 1600x1600 boolean barrier mask."""
    img = Image.new("L", (W, H), 0)
    d = ImageDraw.Draw(img)
    for rid, width in road_ids_and_widths:
        pts = ROAD_MAP.get(rid)
        if not pts:
            continue
        tpts = [tuple(p) for p in pts]
        d.line(tpts, fill=1, width=width)
        r = width / 2.0
        for px, py in tpts:
            d.ellipse([px - r, py - r, px + r, py + r], fill=1)
    return np.array(img, dtype=bool)


MAJOR_ROADS_P1 = [
    ("EX_S_RING", 10),
    ("AR_S1_ARC", 9),
    ("AR_S1_RAD", 8),
    ("CO_S1_SHORE", 7),
    ("CO_S1_SOUTH", 7),
]
MAJOR_ROADS_P2 = MAJOR_ROADS_P1 + [
    ("HW_W_GATE", 10),
    ("HW_W_NW", 10),
    ("EX_E_PEN", 9),
    ("AR_S2_ARC", 9),
    ("AR_S2_STA", 8),
    ("AR_S2_NW", 8),
    ("AR_S3_ARC", 8),
    ("CO_S2_SHORE", 7),
    ("CO_S3_SLOPE", 7),
]
DIVIDER_RADIALS = [
    ("S1_ORG_R3", 5),
    ("S2_ORG_R2", 5),
    ("S2_ORG_R5", 5),
    ("S2_ORG_R6", 5),
    ("S2_ORG_R7", 5),
    ("S3_ORG_R3", 5),
]

BARRIER_P1 = draw_polylines_mask(MAJOR_ROADS_P1 + [("S1_ORG_R3", 5)]) | IC_P1_RESERVE
BARRIER_P2 = draw_polylines_mask(MAJOR_ROADS_P2 + DIVIDER_RADIALS) | IC_P1_RESERVE


def poly_y_of_x(coords, x_arr):
    """Interpolate y(x) along an east-west monotonic polyline with linear end extrapolation."""
    pts = sorted(coords, key=lambda p: p[0])
    xs = np.array([p[0] for p in pts], dtype=float)
    ys = np.array([p[1] for p in pts], dtype=float)
    _, idx = np.unique(xs, return_index=True)
    xs, ys = xs[idx], ys[idx]
    out = np.interp(x_arr, xs, ys)
    if len(xs) >= 2:
        sl_l = (ys[1] - ys[0]) / max(1e-6, xs[1] - xs[0])
        sl_r = (ys[-1] - ys[-2]) / max(1e-6, xs[-1] - xs[-2])
        m_l = x_arr < xs[0]
        m_r = x_arr > xs[-1]
        out[m_l] = ys[0] + sl_l * (x_arr[m_l] - xs[0])
        out[m_r] = ys[-1] + sl_r * (x_arr[m_r] - xs[-1])
    return out


def poly_x_of_y(coords, y_arr):
    """Interpolate x(y) along a north-south monotonic polyline with linear end extrapolation."""
    pts = sorted(coords, key=lambda p: p[1])
    ys = np.array([p[1] for p in pts], dtype=float)
    xs = np.array([p[0] for p in pts], dtype=float)
    _, idx = np.unique(ys, return_index=True)
    ys, xs = ys[idx], xs[idx]
    out = np.interp(y_arr, ys, xs)
    if len(ys) >= 2:
        sl_t = (xs[1] - xs[0]) / max(1e-6, ys[1] - ys[0])
        sl_b = (xs[-1] - xs[-2]) / max(1e-6, ys[-1] - ys[-2])
        m_t = y_arr < ys[0]
        m_b = y_arr > ys[-1]
        out[m_t] = xs[0] + sl_t * (y_arr[m_t] - ys[0])
        out[m_b] = xs[-1] + sl_b * (y_arr[m_b] - ys[-1])
    return out


X_ROW = np.arange(W, dtype=float)
Y_COL = np.arange(H, dtype=float)

Y_CO_S1_SHORE = poly_y_of_x(ROAD_MAP["CO_S1_SHORE"], X_ROW)[None, :]
Y_AR_S1_ARC = poly_y_of_x(ROAD_MAP["AR_S1_ARC"], X_ROW)[None, :]
Y_CO_S1_SOUTH = poly_y_of_x(ROAD_MAP["CO_S1_SOUTH"], X_ROW)[None, :]
Y_EX_S_RING = poly_y_of_x(ROAD_MAP["EX_S_RING"], X_ROW)[None, :]

Y_CO_S2_SHORE = poly_y_of_x(ROAD_MAP["CO_S2_SHORE"], X_ROW)[None, :]
Y_AR_S2_ARC = poly_y_of_x(ROAD_MAP["AR_S2_ARC"], X_ROW)[None, :]
Y_HW_W_GATE = poly_y_of_x(ROAD_MAP["HW_W_GATE"], X_ROW)[None, :]
Y_HW_SOUTH_ALL = poly_y_of_x(ROAD_MAP["HW_W_GATE"] + ROAD_MAP["EX_S_RING"][1:], X_ROW)[None, :]

# East Bay Peninsula (S3) NW-SE curves
Y_AR_S3_ARC = poly_y_of_x(ROAD_MAP["AR_S3_ARC"], X_ROW)[None, :]
Y_EX_E_PEN = poly_y_of_x(ROAD_MAP["EX_E_PEN"], X_ROW)[None, :]
Y_CO_S3_SLOPE = poly_y_of_x(ROAD_MAP["CO_S3_SLOPE"], X_ROW)[None, :]
# Clean envelope curves where AR_S3_ARC and EX_E_PEN cross near (910, 930)
Y_S3_UPPER = np.minimum(Y_AR_S3_ARC, Y_EX_E_PEN)
Y_S3_LOWER = np.maximum(Y_AR_S3_ARC, Y_EX_E_PEN)

# North-South / Radial curves
X_AR_S1_RAD = poly_x_of_y(ROAD_MAP["AR_S1_RAD"], Y_COL)[:, None]
X_S1_R3 = poly_x_of_y(ROAD_MAP["S1_ORG_R3"], Y_COL)[:, None]
X_AR_S2_STA = poly_x_of_y(ROAD_MAP["AR_S2_STA"], Y_COL)[:, None]
X_S2_R5 = poly_x_of_y(ROAD_MAP["S2_ORG_R5"], Y_COL)[:, None]
X_S2_R7 = poly_x_of_y(ROAD_MAP["S2_ORG_R7"], Y_COL)[:, None]
X_S2_R9 = poly_x_of_y(ROAD_MAP["S2_ORG_R9"], Y_COL)[:, None]
X_HW_W_NW = poly_x_of_y(ROAD_MAP["HW_W_NW"], Y_COL)[:, None]
Y_S2_R2 = poly_y_of_x(ROAD_MAP["S2_ORG_R2"], X_ROW)[None, :]
# Reference P3 SW highway curve for organic SW farm/forest boundary
X_HW_W_SW = poly_x_of_y(ROAD_MAP["HW_W_SW"], Y_COL)[:, None]


def simplify_ring(pts, tol=1.4):
    """Ramer-Douglas-Peucker simplification for closed polygon ring."""
    if len(pts) <= 4:
        return [[round(float(p[0]), 1), round(float(p[1]), 1)] for p in pts]

    def rdp(arr):
        if len(arr) <= 2:
            return [arr[0], arr[-1]]
        p0, p1 = arr[0], arr[-1]
        line = p1 - p0
        ln = np.hypot(line[0], line[1])
        max_d, idx = -1.0, 0
        for i in range(1, len(arr) - 1):
            p = arr[i]
            d = np.hypot(p[0] - p0[0], p[1] - p0[1]) if ln < 1e-6 else abs(line[0] * (p0[1] - p[1]) - (p0[0] - p[0]) * line[1]) / ln
            if d > max_d:
                max_d, idx = d, i
        if max_d > tol:
            left = rdp(arr[:idx + 1])
            right = rdp(arr[idx:])
            return left[:-1] + right
        return [p0, p1]

    arr = np.array(pts, dtype=float)
    d0 = np.hypot(arr[:, 0] - arr[0, 0], arr[:, 1] - arr[0, 1])
    far = int(np.argmax(d0))
    if far == 0 or far == len(arr) - 1:
        far = len(arr) // 2
    a1 = rdp(arr[:far + 1])
    a2 = rdp(np.vstack([arr[far:], arr[0:1]]))
    comb = a1[:-1] + a2[:-1]
    return [[round(float(p[0]), 1), round(float(p[1]), 1)] for p in comb]


def mask_to_organic_polygon(mask, smooth_sigma=1.25, tol=1.45, min_area=80):
    """Extract the largest smooth curved polygon from a boolean mask."""
    m = binary_opening(mask, iterations=1)
    m = binary_closing(m, iterations=1)
    lbl_m, n_m = label(m)
    if n_m == 0:
        return None, 0
    sizes = np.bincount(lbl_m.ravel())
    sizes[0] = 0
    best = int(np.argmax(sizes))
    area = int(sizes[best])
    if area < min_area:
        return None, area
    comp = (lbl_m == best).astype(float)
    sm = gaussian_filter(comp, sigma=smooth_sigma)
    fig, ax = plt.subplots()
    cs = ax.contour(sm, levels=[0.5])
    segs = cs.allsegs[0] if cs.allsegs else []
    plt.close(fig)
    if not segs:
        return None, area
    longest = max(segs, key=lambda s: len(s))
    ring = simplify_ring(longest, tol=tol)
    return ring, area


# ==============================================================================
# 3. Define ALL P1 & P2 Organic Curved Blocks (Strictly Hugging v3.0 Bay Streets)
# ==============================================================================
DRY_BUILD = (~WATER) & (DIST_WATER >= 8.0) & (~ECO_MASK) & (~ROCKY) & PLAYABLE
DRY_PARK = (~WATER) & (DIST_WATER >= 3.5) & PLAYABLE

# Smooth curved internal block dividers
Y_S1_MID_S = 0.48 * Y_AR_S1_ARC + 0.52 * Y_CO_S1_SOUTH
X_CBD_COM_SPLIT = 0.45 * X_S2_R7 + 0.55 * X_AR_S2_STA
# Generous curved radial dividing CBD Core from TOD Residential / Civic Plaza (shifted slightly west of S2_ORG_R9)
X_CBD_TOD_SPLIT = X_S2_R9 - 14.0
Y_CIVIC_TOP = 0.50 * Y_AR_S2_ARC + 0.50 * Y_EX_S_RING + 2.0

# S3 diagonal split perpendicular to peninsula axis (upper bay vs mid bay)
S3_DIAG_SPLIT = (xx - 865.0) + (yy - 892.0)

BLOCK_SPECS = [
    # ------------------------------------------------------------------
    # PHASE 1: S1 南岸双山湾起步老城 (11 块有机弧形街坊 + 双山公园)
    # ------------------------------------------------------------------
    {
        "id": "ZB_P1_PARK_BAY",
        "name": "老城弧形滨海公园绿带",
        "shortName": "老城滨海园",
        "zoneType": "park_civic",
        "phase": 1,
        "notes": "海边第一排永远留给公园绿道和观海步道！严格贴合海岸线与弧形滨海支道 CO_S1_SHORE 之间，直接把后面整片住宅地价抬高一档。",
        "mask": DRY_PARK & (~BARRIER_P1) & (~TWIN_HILLS_STRICT) & (yy >= 628) & (yy < Y_CO_S1_SHORE) & (xx >= 547) & (xx <= 732),
    },
    {
        "id": "ZB_P1_HILL_W",
        "name": "西宣山中央山体公园[禁推平]",
        "shortName": "西宣山公园",
        "zoneType": "park_civic",
        "phase": 1,
        "notes": "西宣山核心保留自然林地，严禁推平。顺等高线保护山脚教堂。",
        "mask": DRY_PARK & (HILL_W_MASK) & (~draw_polylines_mask([("CO_S1_SHORE", 5), ("AR_S1_ARC", 6)])),
    },
    {
        "id": "ZB_P1_HILL_E",
        "name": "东彤山森林山体公园[禁推平]",
        "shortName": "东彤山公园",
        "zoneType": "park_civic",
        "phase": 1,
        "notes": "东彤山保留山脊、林地和既有水塔，严禁推平。步道沿山肩绕行。",
        "mask": DRY_PARK & (HILL_E_MASK) & (~draw_polylines_mask([("AR_S1_RAD", 6), ("CO_S1_SOUTH", 6)])),
    },
    {
        "id": "ZB_P1_COM_BAY",
        "name": "双山湾海滨风情低密水街",
        "shortName": "双山湾水街",
        "zoneType": "com_low",
        "phase": 1,
        "notes": "【低密度商业】严格镶嵌在滨海支道 CO_S1_SHORE 与老城弧形主干道 AR_S1_ARC 之间的扇形弧带内，西靠西宣山、东接鞍部干道，开海边咖啡馆与小商铺噪音极低。",
        "mask": DRY_BUILD & (~BARRIER_P1) & (~TWIN_HILLS_PAD) & (yy > Y_CO_S1_SHORE) & (yy < Y_AR_S1_ARC) & (xx < X_AR_S1_RAD) & (xx >= 548),
    },
    {
        "id": "ZB_P1_RMED_N",
        "name": "弧湾北段中密排屋社区",
        "shortName": "弧湾排屋坊",
        "zoneType": "res_med",
        "phase": 1,
        "notes": "【中密度住宅】顺着海湾弧度铺设联排别墅与矮公寓，紧贴滨海公园与放射支路，P1 前期最稳的冲人口与收税核心坊。",
        "mask": DRY_BUILD & (~BARRIER_P1) & (~TWIN_HILLS_PAD) & (yy > Y_CO_S1_SHORE) & (yy < Y_AR_S1_ARC) & (xx > X_AR_S1_RAD) & (xx < X_S1_R3),
    },
    {
        "id": "ZB_P1_MIX_W",
        "name": "老城主轴西段弧形商住坊",
        "shortName": "主轴西商住",
        "zoneType": "res_mix",
        "phase": 1,
        "notes": "【商住混合】紧贴老城弧形主干道 AR_S1_ARC 南侧（记得留出 1 格种树缓冲给 P2 升 6 车道电车！），楼下买菜楼上住人大幅减少私家车。",
        "mask": DRY_BUILD & (~BARRIER_P1) & (~TWIN_HILLS_PAD) & (yy > Y_AR_S1_ARC) & (yy < Y_S1_MID_S - 2.0) & (xx < X_AR_S1_RAD) & (xx >= 554),
    },
    {
        "id": "ZB_P1_MIX_E",
        "name": "老城主轴东段弧形商住坊",
        "shortName": "主轴东商住",
        "zoneType": "res_mix",
        "phase": 1,
        "notes": "【商住混合】北靠主干道 AR_S1_ARC、南绕东彤山北坡，紧邻市立中学与社区诊所，步行 3 分钟全搞定。",
        "mask": DRY_BUILD & (~BARRIER_P1) & (~TWIN_HILLS_PAD) & (yy > Y_AR_S1_ARC) & (yy < Y_CO_S1_SOUTH) & (xx > X_AR_S1_RAD) & (xx < X_S1_R3) & (yy < 792),
    },
    {
        "id": "ZB_P1_RMED_SW",
        "name": "老城西南安静排屋学区坊",
        "shortName": "西南学区坊",
        "zoneType": "res_med",
        "phase": 1,
        "notes": "【中密度住宅】藏在鞍部干道西侧与山麓支道 CO_S1_SOUTH 之间的安静扇形街坊，老城第一小学就放这里，小孩步行上学不穿大马路。",
        "mask": DRY_BUILD & (~BARRIER_P1) & (~TWIN_HILLS_PAD) & (yy > Y_S1_MID_S + 2.0) & (yy < Y_CO_S1_SOUTH) & (xx < X_AR_S1_RAD) & (xx >= 558),
    },
    {
        "id": "ZB_P1_RLOW_SE",
        "name": "东彤山东南花园低密宅区",
        "shortName": "东麓花园宅",
        "zoneType": "res_low",
        "phase": 1,
        "notes": "【低密度住宅】位于东彤山东侧上风位、远离临时工厂烟羽，紧邻东麓松林，专供早期高收入家庭住花园小楼。",
        "mask": DRY_BUILD & (~BARRIER_P1) & (~TWIN_HILLS_PAD) & (yy > Y_AR_S1_ARC) & (yy < Y_CO_S1_SOUTH) & (xx > X_S1_R3) & (xx <= 762) & (yy > 768),
    },
    {
        "id": "ZB_P1_RLOW_S",
        "name": "老城南麓山脚独栋别墅带",
        "shortName": "南麓别墅带",
        "zoneType": "res_low",
        "phase": 1,
        "notes": "【低密度住宅】顺着山麓支道 CO_S1_SOUTH 与山脚高速 EX_S_RING 之间的弧形缓坡铺设（东端主动避开 IC_P1_TRUMPET 立交预留圈！），背山面海最安静。",
        "mask": DRY_BUILD & (~BARRIER_P1) & (~TWIN_HILLS_PAD) & (yy > Y_CO_S1_SOUTH) & (yy < Y_EX_S_RING) & (xx >= 566) & (xx <= 702),
    },
    {
        "id": "ZB_P1_TEMP_IND",
        "name": "P1东北下风角临时工业[P2拆迁]",
        "shortName": "东北临工[拆]",
        "zoneType": "ind_mfg",
        "phase": 1,
        "retirePhase": 2,
        "notes": "【制造工业 · 临时过渡】严格贴合东北弧形海岸与放射街 S1_ORG_R3 东侧！西南风把烟直接吹向中央海湾，P2 一买下西北走廊立刻全拆洗白！",
        "mask": DRY_BUILD & (~BARRIER_P1) & (~TWIN_HILLS_PAD) & (yy > Y_CO_S1_SHORE) & (yy < Y_AR_S1_ARC) & (xx > X_S1_R3) & (xx <= 758),
    },

    # ------------------------------------------------------------------
    # PHASE 2: 老城工业洗白 + S2 南岸金融主CBD + 西门户 + 西北避风重工
    # ------------------------------------------------------------------
    {
        "id": "ZB_P2_WASH_OFF",
        "name": "原临时工业洗白→滨海创意办公湾",
        "shortName": "洗白办公湾",
        "zoneType": "off_low",
        "phase": 2,
        "notes": "【低密度办公】P2 拆掉 P1 东北角临时工厂后原地洗白，顺海岸弧度建成零污染高税收的滨海科技/创意办公湾，无缝衔接东湾半岛！",
        "mask": DRY_BUILD & (~BARRIER_P2) & (~TWIN_HILLS_PAD) & (yy > Y_CO_S1_SHORE) & (yy < Y_AR_S1_ARC) & (xx > X_S1_R3) & (xx <= 758),
    },
    {
        "id": "ZB_P2_CBD_PARK",
        "name": "主CBD弧形滨海音乐草坪公园",
        "shortName": "CBD滨海园",
        "zoneType": "park_civic",
        "phase": 2,
        "notes": "主CBD临海第一排全留滨海草坪与音乐水岸公园，严格贴合主CBD海湾岸线与 CO_S2_SHORE，并与老城滨海绿带连成 3km 连续海滨长廊！",
        "mask": DRY_PARK & (~BARRIER_P2) & (~TWIN_HILLS_STRICT) & (yy >= 685) & (yy < Y_CO_S2_SHORE) & (xx >= 352) & (xx <= 541),
    },
    {
        "id": "ZB_P2_CBD_COML",
        "name": "主CBD西翼海滨风情商业水街",
        "shortName": "CBD西水街",
        "zoneType": "com_low",
        "phase": 2,
        "notes": "【低密度商业】位于主CBD西翼弧形滨海带（放射街 S2_ORG_R7 与站前分界线之间），紧挨音乐草坪公园，布局精品餐厅与海景书店。",
        "mask": DRY_BUILD & (~BARRIER_P2) & (~TWIN_HILLS_PAD) & (yy > Y_CO_S2_SHORE) & (yy < Y_AR_S2_ARC) & (xx > X_S2_R7) & (xx < X_CBD_COM_SPLIT - 2.5),
    },
    {
        "id": "ZB_P2_CBD_COMH1",
        "name": "中央火车站站前高密商业核心",
        "shortName": "站前高密商",
        "zoneType": "com_high",
        "phase": 2,
        "notes": "【高密度商业】紧贴中央火车总站与纵干道 AR_S2_STA 西侧，大商场承接高铁与 T1 电车巨量客流，南侧由摩天写字楼挡噪音。",
        "mask": DRY_BUILD & (~BARRIER_P2) & (~TWIN_HILLS_PAD) & (yy > Y_CO_S2_SHORE) & (yy < Y_AR_S2_ARC) & (xx > X_CBD_COM_SPLIT + 2.5) & (xx < X_AR_S2_STA),
    },
    {
        "id": "ZB_P2_CBD_COMH2",
        "name": "主CBD东段百货购物中心",
        "shortName": "CBD百货核",
        "zoneType": "com_high",
        "phase": 2,
        "notes": "【高密度商业】镶嵌在 AR_S2_STA 与东侧弧形放射街之间，正面贴 T1 电车大道，背面由弧形小巷走送货车，绝不堵大门。",
        "mask": DRY_BUILD & (~BARRIER_P2) & (~TWIN_HILLS_PAD) & (yy > Y_CO_S2_SHORE) & (yy < Y_AR_S2_ARC) & (xx > X_AR_S2_STA) & (xx < X_CBD_TOD_SPLIT - 2.5),
    },
    {
        "id": "ZB_P2_CBD_RHIGH",
        "name": "中央站东侧TOD滨海高层公寓",
        "shortName": "东侧TOD宅",
        "zoneType": "res_high",
        "phase": 2,
        "notes": "【高密度住宅】顺着滨海支道、弧形主干道与西宣山公园西坡自然围合！上班族下楼就是电车与中央站，步行通勤不买私家车。",
        "mask": DRY_BUILD & (~BARRIER_P2) & (~TWIN_HILLS_PAD) & (yy > Y_CO_S2_SHORE) & (yy < Y_AR_S2_ARC) & (xx > X_CBD_TOD_SPLIT + 2.5) & (xx <= 548),
    },
    {
        "id": "ZB_P2_CBD_MIX",
        "name": "主CBD与老城过渡商住活力带",
        "shortName": "CBD过渡坊",
        "zoneType": "res_mix",
        "phase": 2,
        "notes": "【商住混合】连接主CBD写字楼群与 P1 老城的弧形活力街坊，紧贴 AR_S2_ARC 南侧，底商餐饮加白领公寓。",
        "mask": DRY_BUILD & (~BARRIER_P2) & (~TWIN_HILLS_PAD) & (yy > Y_AR_S2_ARC) & (yy < Y_CIVIC_TOP - 2.5) & (xx > X_CBD_TOD_SPLIT - 8.0) & (xx <= 550),
    },
    {
        "id": "ZB_P2_CIVIC_PLAZA",
        "name": "双山西麓政务中心广场",
        "shortName": "政务广场",
        "zoneType": "park_civic",
        "phase": 2,
        "notes": "【政务广场与公园】位于主CBD与老城黄金交界处、山脚高速北侧弧形平地，集中摆放市政厅、福利局与中央银行，全市享 buff！",
        "mask": DRY_BUILD & (~BARRIER_P2) & (~TWIN_HILLS_PAD) & (yy > Y_CIVIC_TOP + 2.5) & (yy < Y_EX_S_RING) & (xx > X_CBD_TOD_SPLIT - 14.0) & (xx <= 553),
        "fallback_mask": DRY_BUILD & (~TWIN_HILLS_PAD) & (xx >= 529) & (xx <= 554) & (yy >= 821) & (yy <= 864),
    },
    {
        "id": "ZB_P2_OFF_HIGH_W",
        "name": "主CBD南排摩天写字楼群(西)",
        "shortName": "西摩天办公",
        "zoneType": "off_high",
        "phase": 2,
        "notes": "【高密度办公】严格贴合主干道 AR_S2_ARC 与山脚高速 HW_W_GATE 之间的弧形大地块！摩天楼不怕高速吵，还能当隔音墙并形成香港式山海天际线。",
        "mask": DRY_BUILD & (~BARRIER_P2) & (~TWIN_HILLS_PAD) & (yy > Y_AR_S2_ARC) & (yy < Y_HW_SOUTH_ALL) & (xx > X_S2_R7) & (xx < X_AR_S2_STA),
    },
    {
        "id": "ZB_P2_OFF_HIGH_E",
        "name": "主CBD南排摩天写字楼群(东)",
        "shortName": "东摩天办公",
        "zoneType": "off_high",
        "phase": 2,
        "notes": "【高密度办公】软件、金融与跨国总部首选区，紧邻中央火车站与消防/警察总局，高税收零污染。",
        "mask": DRY_BUILD & (~BARRIER_P2) & (~TWIN_HILLS_PAD) & (yy > Y_AR_S2_ARC) & (yy < Y_HW_SOUTH_ALL) & (xx > X_AR_S2_STA) & (xx < X_CBD_TOD_SPLIT - 18.0),
    },
    {
        "id": "ZB_P2_OFF_BUF",
        "name": "主CBD西缘低密办公隔音带",
        "shortName": "西缘办公带",
        "zoneType": "off_low",
        "phase": 2,
        "notes": "【低密度办公】沿着放射街 S2_ORG_R5 与 S2_ORG_R7 之间的扇形廊道北段展开，夹在西门户大货车环路与主CBD滨海商业之间做完美隔音缓冲！",
        "mask": DRY_BUILD & (~BARRIER_P2) & (DIST_WATER >= 12) & (yy < Y_AR_S2_ARC) & (xx > X_S2_R5) & (xx < X_S2_R7) & (yy >= 722),
    },
    {
        "id": "ZB_P2_COLLEGE_PK",
        "name": "南岸职院科创与P+R换乘园",
        "shortName": "职院科创园",
        "zoneType": "off_low",
        "phase": 2,
        "notes": "【低密度办公 & 学院配套】紧贴 AR_S2_ARC 南侧与山脚高速北侧弧形夹角，承载南岸职业技术学院与 TN_PR_W 换乘枢纽，把大货车噪音彻底挡在 CBD 外！",
        "mask": DRY_BUILD & (~draw_polylines_mask([("HW_W_GATE", 10), ("AR_S2_ARC", 9), ("S2_ORG_R5", 5), ("S2_ORG_R7", 5)])) & (yy > Y_AR_S2_ARC) & (yy < Y_HW_W_GATE) & (xx > X_S2_R5) & (xx < X_S2_R7),
    },
    {
        "id": "ZB_P2_WM_IND",
        "name": "西门户货运环路仓储与轻工",
        "shortName": "西门户仓储",
        "zoneType": "ind_mfg",
        "phase": 2,
        "notes": "【仓储与无烟轻工】严格环抱 300m 单向大货车环路 CO_W_TRUCK 与西门户货运总站，只放仓库和低烟组装厂，大货车直接上西外环高速不进主CBD！",
        "mask": DRY_BUILD & (~draw_polylines_mask([("HW_W_GATE", 10), ("HW_W_NW", 10), ("S2_ORG_R5", 5)])) & (DIST_WATER >= 12) & (yy < Y_HW_W_GATE) & (xx > X_HW_W_NW) & (xx < X_S2_R5) & (yy >= 705),
    },
    {
        "id": "ZB_P2_WM_RES",
        "name": "西门户南侧产业工人花园社区",
        "shortName": "西城工人坊",
        "zoneType": "res_med",
        "phase": 2,
        "notes": "【中密度住宅】顺着山脚高速 HW_W_GATE 南侧缓坡展开，位于全部工业区的绝对上风位，工人坐公交或步行过天桥就能上班，零烟害！",
        "mask": DRY_BUILD & (~BARRIER_P2) & (yy > Y_HW_W_GATE) & (yy <= 890) & (xx >= 92) & (xx <= 268),
    },
    {
        "id": "ZB_P2_NW_HVY_N",
        "name": "西北避风走廊重工业北区",
        "shortName": "西北重工北",
        "zoneType": "ind_mfg",
        "phase": 2,
        "notes": "【重污染制造工业】顺西北谷地干道 AR_S2_NW 与海岸曲线自然铺开，搭配燃气电厂与焚烧厂；实测西南风将黑烟直接吹过北岸无人高山出界！",
        "mask": DRY_BUILD & (~draw_polylines_mask([("S2_ORG_R2", 6)])) & ZONE_MASKS["S2"] & (DIST_WATER >= 12) & (yy >= 442) & (yy < Y_S2_R2) & (xx <= 218),
    },
    {
        "id": "ZB_P2_NW_HVY_S",
        "name": "西北避风走廊重工业南区",
        "shortName": "西北重工南",
        "zoneType": "ind_mfg",
        "phase": 2,
        "notes": "【重污染制造工业】紧贴西翼疏港高速 HW_W_NW 与货运铁路 RL_FRT_W，原料铁路进、成品高速出，全城零货车穿市中心！",
        "mask": DRY_BUILD & (~draw_polylines_mask([("S2_ORG_R2", 6)])) & ZONE_MASKS["S2"] & (DIST_WATER >= 12) & (yy > Y_S2_R2) & (yy <= 676) & (xx <= 238),
    },

    # ------------------------------------------------------------------
    # PHASE 2 东翼补齐 (v3.0 新增!): S3 东湾山海半岛 (严格顺岸弧线 + 半坡等高线S弯)
    # ------------------------------------------------------------------
    {
        "id": "ZB_P2_S3_PARK",
        "name": "东湾半岛滨海礁石绿带",
        "shortName": "东湾滨海园",
        "zoneType": "park_civic",
        "phase": 2,
        "notes": "【滨海公园】顺着东湾半岛曲折海岸线留出一线生态观海步道，保护礁石湾滩并直接拉满半岛海景住宅地价。",
        "mask": DRY_PARK & (~draw_polylines_mask([("AR_S3_ARC", 5), ("EX_E_PEN", 6)])) & ZONE_MASKS["S3"] & (DIST_WATER <= 14.5) & (yy < Y_S3_UPPER) & (xx >= 764) & (yy <= 1060),
    },
    {
        "id": "ZB_P2_S3_COM",
        "name": "东湾海角北欧风情水街",
        "shortName": "东湾北欧街",
        "zoneType": "com_low",
        "phase": 2,
        "notes": "【低密度商业】镶嵌在东湾滨海步道与弧形主干道 AR_S3_ARC 北段之间，北欧风情咖啡馆、海鲜市集与观景露台。",
        "mask": DRY_BUILD & (~BARRIER_P2) & ZONE_MASKS["S3"] & (DIST_WATER >= 19.0) & (yy < Y_S3_UPPER) & (S3_DIAG_SPLIT < -4) & (xx >= 764),
    },
    {
        "id": "ZB_P2_S3_MIX",
        "name": "东湾中轴弧形商住社区",
        "shortName": "东湾弧商住",
        "zoneType": "res_mix",
        "phase": 2,
        "notes": "【商住混合】顺着 AR_S3_ARC 东段弧湾与东峡西岸展开，紧靠未来 T1 电车东延线与 P4 跨东峡桥头，打造高活力海湾门户坊。",
        "mask": DRY_BUILD & (~BARRIER_P2) & ZONE_MASKS["S3"] & (DIST_WATER >= 19.0) & (yy < Y_S3_UPPER) & (S3_DIAG_SPLIT > 4) & (yy <= 1048),
    },
    {
        "id": "ZB_P2_S3_OFF",
        "name": "东湾桥头低密创意办公角",
        "shortName": "东湾办公角",
        "zoneType": "off_low",
        "phase": 2,
        "notes": "【低密度办公】夹在东湾主干道 AR_S3_ARC 与景观快路 EX_E_PEN 之间的弧形楔地（主动避开立交预留圈），兼具隔音墙与东翼就业中心功能。",
        "mask": DRY_BUILD & (~BARRIER_P2) & ZONE_MASKS["S3"] & (yy > Y_AR_S3_ARC) & (yy < Y_EX_E_PEN) & (xx >= 746) & (xx <= 885),
    },
    {
        "id": "ZB_P2_S3_RMED",
        "name": "东湾半坡中密排屋社区",
        "shortName": "东湾半坡坊",
        "zoneType": "res_med",
        "phase": 2,
        "notes": "【中密度住宅】严格顺着景观快路 EX_E_PEN / AR_S3_ARC 与南坡等高线支道 CO_S3_SLOPE 之间的弧形缓坡排布，梯田式联排公寓家家看海！",
        "mask": DRY_BUILD & (~BARRIER_P2) & ZONE_MASKS["S3"] & (yy > Y_S3_LOWER) & (yy < Y_CO_S3_SLOPE) & (xx >= 768) & (xx <= 985),
    },
    {
        "id": "ZB_P2_S3_RLOW",
        "name": "东湾南麓等高线海景别墅区",
        "shortName": "东湾海景墅",
        "zoneType": "res_low",
        "phase": 2,
        "notes": "【低密度住宅】顺着 CO_S3_SLOPE 南侧等高线 S 弯舒展的高端山海别墅群，背靠原生松林、面朝东峡碧水，拒绝平地推土机！",
        "mask": DRY_BUILD & (~BARRIER_P2) & ZONE_MASKS["S3"] & (yy > Y_CO_S3_SLOPE) & (xx >= 776) & (xx <= 1018) & (yy <= 1072),
    },

    # ------------------------------------------------------------------
    # PHASE 2 专项农业与林业采集 (顺山谷/道路走势有机曲线地块，0% 侵占 ECO_S 与水体!)
    # ------------------------------------------------------------------
    {
        "id": "ZB_P2_AGRO",
        "name": "西南上风口肥沃良田(农牧采集)",
        "shortName": "西南良田",
        "zoneType": "ind_spec",
        "phase": 2,
        "notes": "【专项工业：农业/畜牧】位于全图最纯净的西南上风谷地（严格避开 ECO_S 生态红线、心形湖与未来 P3 西翼疏港高速！），自产粮食蔬菜直供全市超市。",
        "mask": DRY_BUILD & (~ECO_MASK) & (xx >= 104) & (xx < X_HW_W_SW - 10.0) & (yy >= 1016) & (yy <= 1126 - 0.14 * (xx - 104)),
    },
    {
        "id": "ZB_P2_FOREST",
        "name": "西南山麓原生林场(木材采集)",
        "shortName": "山麓林场",
        "zoneType": "ind_spec",
        "phase": 2,
        "notes": "【专项工业：林业】顺着未来西翼疏港高速东侧与中南山脉西南麓原生松林缓坡自然贴合（100% 在 ECO_S 红线之外），原地可持续采伐自产木材！",
        "mask": DRY_BUILD & (~ECO_MASK) & (xx > X_HW_W_SW + 10.0) & (xx <= 355 - 0.25 * (yy - 1016)) & (yy >= 1016) & (yy <= 1102),
    },
]

# ==============================================================================
# 4. Extract Polygons & Strict Validation (Water, Hills, ECO, Pairwise Overlap)
# ==============================================================================
zone_types = [
    {"id": "res_low", "name": "低密度住宅 (独栋别墅)", "color": "#86efac"},
    {"id": "res_med", "name": "中密度住宅 (排屋/矮公寓)", "color": "#22c55e"},
    {"id": "res_mix", "name": "商住混合 (底商公寓)", "color": "#14b8a6"},
    {"id": "res_high", "name": "高密度住宅 (高层公寓)", "color": "#15803d"},
    {"id": "com_low", "name": "低密度商业 (小店/水街)", "color": "#38bdf8"},
    {"id": "com_high", "name": "高密度商业 (大商场)", "color": "#1d4ed8"},
    {"id": "off_low", "name": "低密度办公 (隔音缓冲)", "color": "#c084fc"},
    {"id": "off_high", "name": "高密度办公 (摩天写字楼)", "color": "#7e22ce"},
    {"id": "ind_mfg", "name": "制造工业与仓库", "color": "#eab308"},
    {"id": "ind_spec", "name": "专项采集 (农田/林场)", "color": "#d97706"},
    {"id": "park_civic", "name": "公园绿地与政务广场", "color": "#10b981"},
]
zt_color = {z["id"]: z["color"] for z in zone_types}

blocks_out = []
extracted_masks = {}
print("=== Extracting & Validating Organic Curved Zoning Blocks ===")
for spec in BLOCK_SPECS:
    ring, area = mask_to_organic_polygon(spec["mask"], smooth_sigma=1.25, tol=1.45, min_area=80)
    if not ring and spec.get("fallback_mask") is not None:
        ring, area = mask_to_organic_polygon(spec["fallback_mask"], smooth_sigma=1.25, tol=1.45, min_area=80)
        if ring:
            print(f"  [FALLBACK] {spec['id']} used fallback mask (primary area=0)")
    if not ring:
        print(f"  [ERROR] Failed to extract polygon for {spec['id']} (area={area})")
        continue
    pm = poly_to_mask(ring)
    extracted_masks[spec["id"]] = pm
    tot_px = max(1, int(pm.sum()))
    water_pct = float((pm & WATER).sum()) / tot_px * 100.0
    hill_pct = float((pm & TWIN_HILLS_STRICT).sum()) / tot_px * 100.0
    shoulder_pct = float((pm & TWIN_HILLS_SHOULDER).sum()) / tot_px * 100.0
    eco_pct = float((pm & ECO_MASK).sum()) / tot_px * 100.0
    flag = ""
    if water_pct >= 2.0:
        flag += " [WATER!]"
    if spec["zoneType"] != "park_civic" and hill_pct > 0.5:
        flag += " [HILL!]"
    if spec["zoneType"] != "park_civic" and shoulder_pct > 0.5:
        flag += " [SHOULDER?]"
    if eco_pct > 0.5:
        flag += " [ECO!]"
    print(f"  {spec['id']:18s} P{spec['phase']} {spec['zoneType']:10s} pts={len(ring):2d} px={tot_px:5d} water={water_pct:4.2f}% hill={hill_pct:4.2f}% shoulder={shoulder_pct:4.2f}% eco={eco_pct:4.2f}%{flag}")
    blk = {
        "id": spec["id"],
        "name": spec["name"],
        "shortName": spec["shortName"],
        "layer": "zone",
        "zoneType": spec["zoneType"],
        "phase": spec["phase"],
        "color": zt_color[spec["zoneType"]],
        "notes": spec["notes"],
        "coords": ring,
    }
    if "retirePhase" in spec:
        blk["retirePhase"] = spec["retirePhase"]
    blocks_out.append(blk)

# Pairwise overlap check per active phase
all_overlaps = []
for ph in (1, 2):
    active = [b for b in blocks_out if b["phase"] <= ph and not (b.get("retirePhase") and ph >= b["retirePhase"])]
    overlaps = []
    for i in range(len(active)):
        for j in range(i + 1, len(active)):
            ov = int((extracted_masks[active[i]["id"]] & extracted_masks[active[j]["id"]]).sum())
            if ov > 5:
                overlaps.append((active[i]["id"], active[j]["id"], ov))
    all_overlaps.extend(overlaps)
    print(f"Phase {ph} active blocks: {len(active)} | Pairwise overlaps (>5px): {overlaps}")

# ==============================================================================
# 5. Public Facilities (26 Facilities Strictly Aligned to v3.0 Organic Roads: S1 + S2 + S3)
# ==============================================================================
facilities_out = [
    # --- 政务行政 (fac_gov) ---
    {"id": "FAC_GOV1", "name": "宣彤市政厅", "shortName": "宣彤市政厅", "layer": "fac_gov", "phase": 2, "color": "#a855f7",
     "notes": "摆在老城与主CBD黄金交界的双山西麓政务广场，顺弧形支路面向中央海湾，降贷款利息、拉满全城幸福度。",
     "coords": [[536, 844]]},
    {"id": "FAC_GOV2", "name": "福利局 & 中央银行", "shortName": "银行福利局", "layer": "fac_gov", "phase": 2, "color": "#a855f7",
     "notes": "紧挨市政厅摆放于政务广场西侧，减少犯罪与失业，拉高全城写字楼办公税收。",
     "coords": [[514, 846]]},

    # --- 教育学校 (fac_edu) ---
    {"id": "FAC_EDU1", "name": "彤湾第一小学", "shortName": "彤湾一小", "layer": "fac_edu", "phase": 1, "color": "#38bdf8",
     "notes": "小学噪音小但最怕堵车，藏在老城西南排屋坊安静支道旁（CO_S1_SOUTH 北侧），孩子步行上学不穿大马路。",
     "coords": [[598, 814]]},
    {"id": "FAC_EDU2", "name": "宣彤一中", "shortName": "宣彤一中", "layer": "fac_edu", "phase": 1, "color": "#0284c7",
     "notes": "中学辐射范围大，放在鞍部主干道 AR_S1_RAD 与中轴 AR_S1_ARC 附近，方便学生坐公交或 T1 电车。",
     "coords": [[634, 766]]},
    {"id": "FAC_EDU3", "name": "CBD东社区第二小学 (P2)", "shortName": "CBD二小", "layer": "fac_edu", "phase": 2, "color": "#38bdf8",
     "notes": "位于中央站东侧 TOD 滨海高层公寓安静背街（西宣山西侧平地），就近消化密集学龄儿童。",
     "coords": [[526, 754]]},
    {"id": "FAC_EDU4", "name": "西城工人子弟第三小学 (P2)", "shortName": "西城三小", "layer": "fac_edu", "phase": 2, "color": "#38bdf8",
     "notes": "摆在西门户南侧产业工人花园社区内，完全在工业区上风侧，空气洁净。",
     "coords": [[186, 856]]},
    {"id": "FAC_EDU5", "name": "南岸职业技术学院 College (P2)", "shortName": "职业学院", "layer": "fac_edu", "phase": 2, "color": "#0369a1",
     "notes": "摆在主CBD西缘低密办公带与 P+R 换乘点旁，快速培养中高级技工输送给写字楼与高新厂区。",
     "coords": [[346, 824]]},
    {"id": "FAC_EDU6", "name": "东湾山海小学 (P2 · S3新增)", "shortName": "东湾小学", "layer": "fac_edu", "phase": 2, "color": "#38bdf8",
     "notes": "v3.0 东湾半岛专属小学！沿着南坡等高线安静支道 CO_S3_SLOPE 布置，服务整个东湾半岛社区。",
     "coords": [[845, 932]]},

    # --- 医疗与殡葬 (fac_health) ---
    {"id": "FAC_MED1", "name": "老城社区小诊所 (P1)", "shortName": "老城诊所", "layer": "fac_health", "phase": 1, "color": "#f43f5e",
     "notes": "P1 开局只盖便宜小诊所即可（千万别上来盖大医院免得维护费破产），摆在老城中轴东段商住坊。",
     "coords": [[678, 768]]},
    {"id": "FAC_MED2", "name": "静安公墓 / 火葬场 (P1)", "shortName": "静安公墓", "layer": "fac_health", "phase": 1, "color": "#9f1239",
     "notes": "摆在老城东南山麓松林边（主动避开 IC_P1_TRUMPET 立交预留圈），既不占好地价，灵车又能秒上支道。",
     "coords": [[742, 816]]},
    {"id": "FAC_MED3", "name": "宣彤市中心医院", "shortName": "市中心医院", "layer": "fac_health", "phase": 2, "color": "#e11d48",
     "notes": "摆在中央站纵干道 AR_S2_STA 与山脚高速 HW_W_GATE 交汇口旁！救护车出门 2 秒上高速救全城，且不吵住宅。",
     "coords": [[448, 856]]},
    {"id": "FAC_MED4", "name": "西城社区诊所 (P2)", "shortName": "西城诊所", "layer": "fac_health", "phase": 2, "color": "#f43f5e",
     "notes": "服务西门户花园社区与货运物流工人。",
     "coords": [[134, 844]]},
    {"id": "FAC_MED5", "name": "东湾半岛社区诊所 (P2 · S3新增)", "shortName": "东湾诊所", "layer": "fac_health", "phase": 2, "color": "#f43f5e",
     "notes": "摆在东湾半岛主干道 AR_S3_ARC 中段，救护车顺半岛弧线快路 1 分钟覆盖整座东湾半岛。",
     "coords": [[906, 932]]},

    # --- 消防与治安 (fac_safety) ---
    {"id": "FAC_SAF1", "name": "老城小型消防站 & 派出所 (P1)", "shortName": "老城消警", "layer": "fac_safety", "phase": 1, "color": "#fb923c",
     "notes": "摆在老城双山湾海滨商业与鞍部干道旁，P1 快速覆盖老城全部弧形街坊。",
     "coords": [[604, 728]]},
    {"id": "FAC_SAF2", "name": "主CBD消防总局 & 警察总局 (P2)", "shortName": "CBD消警局", "layer": "fac_safety", "phase": 2, "color": "#ea580c",
     "notes": "摩天写字楼与大商场最怕火灾与扒手，紧贴中央站纵干道 AR_S2_STA 布置总局全城快反。",
     "coords": [[478, 818]]},
    {"id": "FAC_SAF3", "name": "西北重工专职消防警务站 (P2)", "shortName": "西北消防", "layer": "fac_safety", "phase": 2, "color": "#ea580c",
     "notes": "工厂与仓库起火极猛，必须在西北重工南北两区中轴干道 AR_S2_NW 旁单配专职消防警务站。",
     "coords": [[142, 548]]},
    {"id": "FAC_SAF4", "name": "东湾半岛消防与警务站 (P2 · S3新增)", "shortName": "东湾消警", "layer": "fac_safety", "phase": 2, "color": "#ea580c",
     "notes": "摆在东湾桥头办公角与景观快路 EX_E_PEN 旁，兼顾半岛社区安全与山林防火。",
     "coords": [[796, 856]]},

    # --- 水电垃圾电信邮政 (fac_utility) ---
    {"id": "FAC_UT1", "name": "中南山脊风力发电场 (P1)", "shortName": "山脊风电", "layer": "fac_utility", "phase": 1, "color": "#eab308",
     "notes": "中南山脊风速最稳，P1 开局在山脊插风机卖电补贴现金流，零污染。",
     "coords": [[615, 916]]},
    {"id": "FAC_UT2", "name": "老城 & 主CBD双变电站 (P1/P2)", "shortName": "双变电站", "layer": "fac_utility", "phase": 1, "color": "#eab308",
     "notes": "注意《天际线2》单台变电站上限 80MW！贴山脚高速边成对布置，防止 P2 主CBD耗电飙升跳闸。",
     "coords": [[556, 864]]},
    {"id": "FAC_UT3", "name": "西北走廊主力燃气电厂 (P2)", "shortName": "燃气电厂", "layer": "fac_utility", "phase": 2, "color": "#ca8a04",
     "notes": "摆在西北重工北区，发电并借西南风将烟气直接吹过无人北山出界。",
     "coords": [[124, 480]]},
    {"id": "FAC_UT4", "name": "山麓洁净地下水泵群 (P1)", "shortName": "地下水泵", "layer": "fac_utility", "phase": 1, "color": "#0ea5e9",
     "notes": "抽取中南山脚纯净地下水，绝对不抽污染海湾水！",
     "coords": [[518, 878]]},
    {"id": "FAC_UT5", "name": "西北外海急流污水处理厂 (P2)", "shortName": "西北污水厂", "layer": "fac_utility", "phase": 2, "color": "#0284c7",
     "notes": "摆在西北外海急流出口（严禁在中央海湾和南峡湾排一滴污水！P1 起步期先靠外接管网或临时净化站过渡）。",
     "coords": [[112, 448]]},
    {"id": "FAC_UT6", "name": "西北垃圾回收与焚烧发电厂 (P2)", "shortName": "垃圾焚烧", "layer": "fac_utility", "phase": 2, "color": "#64748b",
     "notes": "摆在西北重工北区，垃圾车走西翼高速外环不进城，黑烟吹向无人北山出界。",
     "coords": [[174, 492]]},
    {"id": "FAC_UT7", "name": "双山电信塔", "shortName": "双山电信塔", "layer": "fac_utility", "phase": 1, "color": "#14b8a6", "notes": "现实：保留东彤山北麓现有无线电塔，撤回西宣山顶新建假设。\n建造：先核对维护通道和实际覆盖，再决定宣中是否另设补点。", "coords": [[667.2113809056282, 771.5277128844822]], "roadAccessRef": "S1_ORG_R4", "accessRef": "S1_ORG_R4", "accessStatus": "实建通信点，维护入口待核"},
    {"id": "FAC_UT8", "name": "西门户邮政总局 & 公交电车库 (P2)", "shortName": "邮政电车库", "layer": "fac_utility", "phase": 2, "color": "#8b5cf6",
     "notes": "紧挨 TN_PR_W 与西门户大货车环路，邮车、公交车与 T1 有轨电车出门直上主干道 AR_S2_ARC。",
     "coords": [[312, 796]]},
    {"id": "FAC_UT9", "name": "东湾山脊变电站与电信塔 (P2 · S3新增)", "shortName": "东湾电讯", "layer": "fac_utility", "phase": 2, "color": "#14b8a6",
     "notes": "摆在东湾半岛高坡快路旁，保障东翼 80MW 供电冗余并让半岛商住/办公满格高速上网。",
     "coords": [[938, 964]]},
]

print("\n=== Validating 26 Public Facilities ===")
fac_water_hits = 0
for fac in facilities_out:
    px, py = fac["coords"][0]
    in_w = bool(WATER[int(round(py)), int(round(px))])
    if in_w:
        fac_water_hits += 1
        print(f"  [WATER!] {fac['id']} at ({px},{py})")
print(f"Total facilities: {len(facilities_out)} | Water hits: {fac_water_hits}")

zoning_obj = {
    "meta": {
        "title": "区域建设与公共设施专精 v3.0（有机弧形街坊涂色 · P1-P2 含东湾半岛 S3）",
        "version": "3.0",
        "canvas": {
            "width": 1600,
            "height": 1600,
            "file": "assets/map-master.jpg",
            "defaultFocus": [75, 420, 1055, 1145],
        },
        "zoningPrinciples": [
            "【弧形顺岸贴路涂色 · 拒绝豆腐块】所有街坊严格沿着 v3.0 弧形滨海大道、放射支路与半山等高线涂色，主干道两侧 P1 记得各空 1 格种树留给 P2 升 6 车道电车！",
            "【办公楼做隔音墙 + 海边永远留公园】临海第一排永远留公园绿带拉满地价；高/低密办公楼夹在高速/货车环/大商场与住宅之间，后面的社区零噪音投诉！",
            "【双山禁推平 + 立交预留圈不盖房】西宣山与东彤山 保留为山体公园；IC_P1_TRUMPET (715,846) 外圈 200m 种树不涂房，P2 原位升立交零拆迁！",
            "【P2 拆旧工业洗白 + 补齐东湾半岛 S3】P2 买下西北走廊后立刻拆掉 P1 东北角临时工业洗白成低密办公，同时向东顺岸展开北欧风东湾半岛 S3。",
        ],
    },
    "phases": [
        {"id": 1, "code": "P1", "name": "仅看 P1 起步期 (0-5k人 · S1双山湾弧形老城)"},
        {"id": 2, "code": "P2", "name": "P1+P2 完整展开 (5k-25k人 · 主CBD + 西门户 + 东湾半岛 S3)"},
    ],
    "zoneTypes": zone_types,
    "facilityLayers": [
        {"id": "fac_gov", "name": "🏛️ 政务行政 (市政厅/银行/福利局)"},
        {"id": "fac_edu", "name": "🎓 教育学校 (小学/中学/职院)"},
        {"id": "fac_health", "name": "🏥 医疗与殡葬 (诊所/医院/公墓)"},
        {"id": "fac_safety", "name": "🚒 消防与治安 (消防/警察)"},
        {"id": "fac_utility", "name": "⚡ 水电垃圾电信邮政"},
    ],
    "blocks": blocks_out,
    "facilities": facilities_out,
}

if APPLY and "--force" not in sys.argv:
    canonical = os.path.join(CONTENT_DIR, "zoning.json")
    if os.path.exists(canonical):
        old = content_store.load_dataset(CONTENT_DIR, "zoning")
        if len(blocks_out) != len(old.get("blocks", [])):
            print(f"[ABORT] preview has {len(blocks_out)} blocks, canonical has {len(old.get('blocks', []))}.")
            print("        Review generated/zoning.json, then use --apply --force only if the change is intentional.")
            sys.exit(2)
        if all_overlaps:
            print(f"[ABORT] preview has {len(all_overlaps)} block overlap(s): {all_overlaps}")
            print("        Review generated/zoning.json, then use --apply --force only if the change is intentional.")
            sys.exit(2)

existing_zoning = os.path.join(CONTENT_DIR, "zoning.json")
if os.path.exists(existing_zoning):
    old_zoning = content_store.load_dataset(CONTENT_DIR, "zoning")
    old_meta = old_zoning.get("meta", {})
    if old_meta.get("ui"):
        zoning_obj["meta"].setdefault("ui", old_meta["ui"])
zoning_obj = enrich_zoning(zoning_obj)

if APPLY:
    content_store.save_dataset(CONTENT_DIR, "zoning", zoning_obj)
    print(f"\nApplied to content/zoning.json + shards ({len(blocks_out)} blocks, {len(facilities_out)} facilities).")
    print("Run python tools/build.py to regenerate data/zoning.js + manifest.json.")
else:
    with open(os.path.join(OUT_DIR, "zoning.json"), "w", encoding="utf-8") as f:
        json.dump(zoning_obj, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"\nWrote {os.path.join(OUT_DIR, 'zoning.json')} ({len(blocks_out)} blocks, {len(facilities_out)} facilities)")
    print("Preview only. Rerun with --apply to update content/zoning.json + shards, then run python tools/build.py.")
