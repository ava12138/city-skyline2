"""Write a strategy proposal for Xuantong's nine administrative districts."""

import argparse
import json
from pathlib import Path

import numpy as np
from scipy.ndimage import binary_fill_holes, distance_transform_edt, label
from shapely import contains_xy, simplify
from shapely.geometry import Polygon
from shapely.geometry.polygon import orient

from district_geometry import mask_shape
from validate import BASE_DIR, build_water_mask, load, sha256_file


# Catchments follow the channels around the bay and share inland divides.
# Earlier entries claim their cells first.
CATCHMENTS = {
    "S7": [(160, 70), (1090, 70), (1105, 160), (1160, 240), (1100, 345),
           (1035, 417), (1015, 500), (1090, 560), (1060, 620), (985, 670),
           (795, 580), (420, 570), (270, 577), (260, 490), (222, 403),
           (217, 339), (263, 259), (193, 183), (165, 130)],
    "S9": [(1085, 70), (1530, 70), (1530, 558), (1400, 535), (1342, 452),
           (1302, 392), (1281, 315), (1247, 250), (1198, 248), (1100, 345),
           (1030, 370)],
    "S6": [(1100, 345), (1170, 253), (1200, 218), (1520, 218), (1520, 1008),
           (1372, 997), (1222, 1004), (1125, 1025), (1081, 993), (1093, 937),
           (1060, 860), (1021, 785), (951, 752), (948, 709), (985, 670),
           (1060, 620), (1090, 560), (1015, 500), (1035, 417)],
    "S5": [(1125, 1025), (1222, 1004), (1372, 997), (1520, 1008),
           (1520, 1530), (937, 1530), (967, 1490), (1020, 1460), (1037, 1415),
           (1044, 1370), (1015, 1333), (1040, 1287), (1048, 1238), (1075, 1196),
           (1086, 1144), (1117, 1090)],
    "S1": [(505, 585), (741, 580), (793, 703), (777, 760), (774, 818),
           (787, 881), (730, 900), (645, 897), (545, 876), (539, 817),
           (542, 751), (522, 690)],
    "S3": [(741, 580), (960, 590), (1070, 794), (1132, 994), (1128, 1107),
           (1065, 1086), (1001, 1076), (943, 1063), (869, 1041), (787, 1031),
           (760, 943), (730, 900), (787, 881), (774, 818), (777, 760), (793, 703)],
    "S2": [(70, 70), (340, 70), (454, 480), (505, 585), (522, 690),
           (542, 751), (539, 817), (545, 876), (507, 905), (352, 919),
           (211, 919), (131, 951), (70, 963)],
    "S4": [(352, 919), (507, 905), (545, 876), (645, 897), (730, 900),
           (760, 943), (787, 1031), (869, 1041), (943, 1063), (1001, 1076),
           (1065, 1086), (1128, 1107), (1130, 1530), (310, 1530), (333, 1365),
           (322, 1280), (315, 1200), (302, 1125), (330, 1035)],
}

LABELS = {
    "S1": [651, 771], "S2": [352, 802], "S3": [911, 945], "S4": [523, 1135],
    "S5": [1306, 1333], "S6": [1288, 802], "S7": [685, 426],
    "S8": [201, 1165], "S9": [1385, 351],
}


def rings(polygon):
    polygon = orient(polygon)
    return [
        [[int(x), int(y)] for x, y in list(ring.coords)[:-1]]
        for ring in (polygon.exterior, *polygon.interiors)
    ]


def build_operations(strategy):
    bounds = strategy["meta"]["canvas"]["playableRect"]
    x0, y0, x1, y1 = bounds
    water = build_water_mask()
    playable = np.s_[y0:y1, x0:x1]
    eligible = np.zeros_like(water)
    eligible[playable] = binary_fill_holes(~water[playable])
    y, x = np.ogrid[:water.shape[0], :water.shape[1]]
    # Mirror Bay's inner basin and the South Ocean harbor share S4's jurisdiction.
    harbor = Polygon([(368, 1287), (505, 1328), (576, 1288), (698, 1222),
                      (780, 1180), (747, 1050), (556, 1090)])
    eligible[playable] |= contains_xy(
        harbor, x[:, x0:x1] + 0.5, y[y0:y1] + 0.5
    )
    # Limit each catchment to land and the included water; no catchments touch in area.
    ownership = np.zeros(water.shape, dtype=np.uint8)
    ownership[(x <= 352) & (y >= 919)] = 8
    for district, boundary in reversed(CATCHMENTS.items()):
        catchment = Polygon(boundary)
        if not catchment.is_valid:
            raise ValueError(f"{district} has an invalid catchment")
        ownership[contains_xy(catchment, x + 0.5, y + 0.5)] = int(district[1:])
    unclaimed = eligible & (ownership == 0)
    nearest = distance_transform_edt(ownership == 0, return_distances=False, return_indices=True)
    ownership[unclaimed] = ownership[tuple(nearest[:, unclaimed])]

    # Keep banks and islands together where a guide line crosses a winding channel.
    land_labels, _ = label(~water[playable])
    assigned = ownership[playable]
    for anchor, old_owner, owner in [
        (LABELS["S7"], None, 7),
        (LABELS["S9"], None, 9),
        (LABELS["S2"], 7, 2),
        (LABELS["S6"], 9, 6),
        (LABELS["S6"], 3, 6),
        (LABELS["S6"], 4, 5),
        ((820, 1460), None, 4),  # 白沙洲南端隔水与晴澜海岸相望
    ]:
        ax, ay = anchor
        component = land_labels[ay - y0, ax - x0]
        if component == 0:
            raise ValueError(f"Shore assignment anchor {anchor} must be on land")
        same_land = land_labels == component
        if old_owner is not None:
            same_land &= assigned == old_owner
        assigned[same_land] = owner

    operations = []
    for district, anchor in LABELS.items():
        mask = eligible & (ownership == int(district[1:]))
        if not mask[anchor[1], anchor[0]] or water[anchor[1], anchor[0]]:
            raise ValueError(f"{district} label must fall inside its own land")
        geom = simplify(mask_shape(mask, bounds), 0)
        components = sorted(geom.geoms if geom.geom_type == "MultiPolygon" else [geom],
                            key=lambda part: (-part.area, part.bounds))
        (outer, *holes), *parts = [rings(part) for part in components]
        operations.append({
            "op": "update", "dataset": "strategy", "id": district,
            "fields": {"coords": outer, "holes": holes, "parts": parts, "labelAt": anchor},
        })
    return operations


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--id", default="20261207-district-land-coverage")
    args = parser.parse_args()
    map_info = load("map")
    expected_map = "c4e84a8cb7ab4ee022b3d8ea1aa45540dfb55f175d301d4d1fb96a701c7d06e5"
    if sha256_file(Path(BASE_DIR) / map_info["master"]) != expected_map:
        parser.error("These catchments were drawn for Xuantong's original master map.")
    proposal = {
        "id": args.id,
        "title": "宣彤市九区补齐可玩陆地",
        "reason": "按海岸、河口、山脊和既有发展核心划定完整行政区，补齐近岸、半岛、岛屿与市界陆地。",
        "operations": build_operations(load("strategy")),
    }
    args.output.write_text(json.dumps(proposal, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
