#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Add the UI contract fields to content/*.json (idempotent).

The front-end should not own labels, view boxes, phase axes, shore styles or
guide copy.  This migration keeps those conventions in content/meta.ui.
"""
import json
import os
import re
import sys

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONTENT_DIR = os.path.join(BASE_DIR, "content")

TRAFFIC_PHASES = {
    1: ("彤湾", "西津接线"),
    2: ("宣中东湾", "双翼展开"),
    3: ("镜湾晴澜", "穿山跨口"),
    4: ("东峡山阳", "东西合龙"),
    5: ("全网", "五级成网"),
}
ZONING_PHASES = {
    1: ("仅看 P1 起步期", "0 – 5,000 人 · S1 双山湾"),
    2: ("完整展开", "5,000 – 25,000 人 · 主 CBD"),
    3: ("镜湾 / 晴澜", "本页未覆盖"),
    4: ("东峡 / 山阳", "本页未覆盖"),
    5: ("西原 / 东溟", "本页未覆盖"),
}
STRATEGY_PHASES = {
    1: ("彤湾起步", "0 – 5,000 人"),
    2: ("西拓 · 宣中 / 东湾", "5,000 – 25,000 人"),
    3: ("南进 · 镜湾 / 晴澜", "25,000 – 80,000 人"),
    4: ("东峡 · 山阳", "80,000 – 180,000 人"),
    5: ("西原空港 · 东溟重工", "180,000 – 300,000+ 人"),
}

TRAFFIC_VIEWS = [
    {"id": "all", "label": "宣彤全图", "bbox": [0, 0, 1600, 1600]},
    {"id": "p12", "label": "P1-P2 主城", "bbox": [75, 415, 1075, 1100]},
    {"id": "nw", "label": "西津水道", "bbox": [70, 70, 560, 720]},
    {"id": "south", "label": "P3 镜湾晴澜", "bbox": [220, 910, 1520, 1520]},
    {"id": "east", "label": "P4 东峡山阳", "bbox": [220, 160, 1520, 1010]},
    {"id": "ne", "label": "P5 东溟重工", "bbox": [1060, 70, 1540, 560]},
]
ZONING_VIEWS = [
    {"id": "p1", "label": "P1 双山湾", "bbox": [505, 650, 815, 935]},
    {"id": "p12", "label": "P1-P2 双翼", "bbox": [75, 420, 1055, 1145]},
    {"id": "cbd", "label": "S2 主 CBD", "bbox": [335, 690, 610, 895]},
    {"id": "east", "label": "S3 东湾半岛", "bbox": [720, 760, 1055, 1100]},
    {"id": "west", "label": "西门户 / 重工", "bbox": [80, 425, 375, 1140]},
]

TRAFFIC_SUBTYPES = {
    "road_highway": (5, "高速", 90, True),
    "road_express": (4, "快速路", 80, True),
    "road_arterial": (3, "主干道", 60, True),
    "road_collector": (2, "支道", 40, True),
    "road_local": (1, "普通道路", 30, True),
    "road_interchange": (105, "立交 / 环岛", 100, True),
    "road_greenway": (2.5, "绿道", 20, True),
    "rail_intercity": (8, "国铁", 70, True),
    "rail_freight": (8.5, "货铁", 70, True),
    "transit_metro": (9, "地铁", 70, True),
    "transit_tram": (9.5, "电车", 70, True),
    "transit_bus": (9.8, "公交", 70, True),
    "air_runway": (6, "机场跑道", 65, True),
    "air_corridor": (6.5, "进离场", 65, True),
    "water_cargo": (7, "货运航道", 65, True),
    "water_cruise": (7.2, "邮轮", 65, True),
    "water_ferry": (7.5, "水上巴士", 65, True),
}
TRAFFIC_CATEGORIES = {
    "road": "五级路网 · 立交",
    "rail": "宣铁 · 地铁 · 公交",
    "air": "云翼机场航路",
    "water": "南洋 · 宣湾 · 东峡",
}
SHORE_STYLES = {
    "quay_urban": {"pattern": "ticks", "lineWidth": 4.4, "underlayWidth": 7.5,
                   "dash": "", "tickSpacing": 17, "tickLength": 7},
    "quay_port": {"pattern": "ticks", "lineWidth": 6, "underlayWidth": 9.5,
                  "dash": "", "tickSpacing": 22, "tickLength": 10},
    "quay_mixed": {"pattern": "dashed", "lineWidth": 4, "underlayWidth": 0,
                   "dash": "14 6", "tickSpacing": 0, "tickLength": 0},
    "natural_shore": {"pattern": "dotted", "lineWidth": 2.8, "underlayWidth": 0,
                      "dash": "3 6", "tickSpacing": 0, "tickLength": 0},
}


def load(name):
    with open(os.path.join(CONTENT_DIR, name + ".json"), "r", encoding="utf-8") as f:
        return json.load(f)


def save(name, value):
    path = os.path.join(CONTENT_DIR, name + ".json")
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(value, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def setif(obj, key, value):
    if key not in obj:
        obj[key] = value


def enrich_phases(phases, mapping, add_missing=False, disabled_from=None):
    by_id = {p.get("id"): p for p in phases}
    for pid, (label, meta) in mapping.items():
        if pid not in by_id:
            if not add_missing:
                continue
            p = {"id": pid, "code": "P%d" % pid, "name": "P%d" % pid}
            phases.append(p)
            by_id[pid] = p
        p = by_id[pid]
        setif(p, "label", label)
        setif(p, "meta", meta)
        if disabled_from is not None:
            p["disabled"] = pid >= disabled_from
        if pid in (1, 2) and disabled_from is not None:
            p["inRange"] = True


def enrich_traffic(d):
    meta = d.setdefault("meta", {})
    ui = meta.setdefault("ui", {})
    setif(ui, "views", TRAFFIC_VIEWS)
    setif(ui, "defaultView", "p12")
    setif(ui, "defaultPhase", 5)
    copy = ui.setdefault("copy", {})
    setif(copy, "guideTitle", "交通工作台使用指南")
    setif(copy, "emptyTitle", "交通工作台使用指南")
    setif(copy, "shoreLegendNote", "朝水侧短齿为挡土墙 / 码头泊位 · 点击岸线或滨水道路联动")
    setif(copy, "guide", [
        {"title": "高速不穿城。", "body": "城际高速只走外围与疏港外环，在橙色涡轮 / 喇叭立交降级为城市快速路。"},
        {"title": "快速路只经立交降级。", "body": "珊瑚红 DDI / SPUI 把车流接到 XX 大道，主干道与支道 100% 实体闭环。"},
        {"title": "普通道路沿大道生长。", "body": "支道围绕大道与生态展开；小巷留给玩家自由发挥。"},
        {"title": "", "body": "单击或双击地图上的菱形立交标，可查看现实航拍示例与《天际线 2》铺法；顶栏的“堤岸 / 自然岸线”可检查贴岸标准。"},
    ])
    enrich_phases(d.setdefault("phases", []), TRAFFIC_PHASES)
    for s in d.setdefault("subTypes", []):
        fields = TRAFFIC_SUBTYPES.get(s.get("id"))
        if fields:
            order, short, priority, visible = fields
            setif(s, "order", order)
            setif(s, "shortName", short)
            setif(s, "labelPriority", priority)
            setif(s, "defaultVisible", visible)
    for c in d.setdefault("categories", []):
        setif(c, "shortName", TRAFFIC_CATEGORIES.get(c.get("id"), c.get("name", "")))
    for cid, style in SHORE_STYLES.items():
        cls = (d.get("shoreClasses") or {}).get(cid)
        if cls:
            for key, value in style.items():
                setif(cls, key, value)

    # Explicit deferred flags replace the old regex/heuristic in the front end.
    def is_deferred(f):
        text = "%s %s" % (f.get("name", ""), f.get("notes", ""))
        if not re.search(r"预留|后续", text):
            return False
        if f.get("type") == "point":
            return f.get("subType") in ("road_interchange", "air_runway", "water_route")
        return (
            f.get("subType") in ("road_highway", "road_express", "air_runway",
                                 "water_route", "transit_metro", "transit_rail")
            or bool(re.match(r"^(EX_|HW_|IC_|TN_)", str(f.get("id", ""))))
        )

    for f in d.get("features", []):
        if "deferred" not in f:
            f["deferred"] = is_deferred(f)
    return d


def enrich_zoning(d):
    meta = d.setdefault("meta", {})
    ui = meta.setdefault("ui", {})
    setif(ui, "views", ZONING_VIEWS)
    setif(ui, "defaultView", "p12")
    setif(ui, "defaultPhase", 2)
    copy = ui.setdefault("copy", {})
    setif(copy, "guideTitle", "区域工作台使用指南")
    setif(copy, "emptyTitle", "区域工作台使用指南")
    setif(copy, "guide", [
        {"title": "", "body": "本页与 v3.3 五级路网对齐：所有街坊严格贴合海湾弧线大道、放射支路与半山等高线，0% 入水、0% 侵占双山与生态红线。"},
        {"title": "", "body": "点击任意弧形涂色街坊或圆形设施图标，查看游戏内选哪个图标涂、为什么放在这里；切到“调整弧形边界”可拖白点微调轮廓。"},
        {"title": "", "body": "顶部阶段轴可直观对比东北角临时工厂洗白过程。"},
    ])
    enrich_phases(d.setdefault("phases", []), ZONING_PHASES, add_missing=True, disabled_from=3)
    return d


def enrich_strategy(d):
    meta = d.setdefault("meta", {})
    ui = meta.setdefault("ui", {})
    setif(ui, "views", [{"id": "all", "label": "全图", "bbox": [0, 0, 1600, 1600]}])
    setif(ui, "defaultView", "all")
    setif(ui, "defaultPhase", 0)
    setif(ui, "allPhase", {"label": "全周期总览", "meta": "P1 – P5 · 0 → 300,000+ 人"})
    copy = ui.setdefault("copy", {})
    setif(copy, "emptyTitle", "宣彤市 v3.1 核心策略")
    enrich_phases(d.setdefault("phases", []), STRATEGY_PHASES)
    return d


def main():
    datasets = {name: load(name) for name in ("strategy", "traffic", "zoning")}
    datasets["strategy"] = enrich_strategy(datasets["strategy"])
    datasets["traffic"] = enrich_traffic(datasets["traffic"])
    datasets["zoning"] = enrich_zoning(datasets["zoning"])
    for name, value in datasets.items():
        save(name, value)
    traffic = datasets["traffic"]
    print("deferred:", sum(1 for f in traffic.get("features", []) if f.get("deferred") is True))
    print("traffic views:", [v["id"] for v in traffic["meta"]["ui"]["views"]])
    print("zoning phases:", [(p["id"], p.get("disabled")) for p in datasets["zoning"]["phases"]])
    return 0


if __name__ == "__main__":
    sys.exit(main())
