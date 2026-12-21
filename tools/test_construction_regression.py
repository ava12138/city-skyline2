"""Regression checks for easily-missed 2.1 construction tool edge cases.

The main contract suite lives in test_construction.py.  These tests pin down
behaviour that is easy to regress: disallowed frontages, accessible routing
through stairs, same-count stop moves, retired dependencies and unknown
elevations.  Only synthetic dictionaries are used; no planning file is touched.

Run with: npm run test:construction
"""
import json
import unittest
from copy import deepcopy

from shapely.geometry import Polygon

import construction as build
import construction_access as access
import construction_delta as delta
import construction_grade as grade
import construction_grid as grid


def road(rid, y, sub_type="road_local", **extra):
    item = dict(id=rid, coords=[[0, y], [160, y]], subType=sub_type)
    item.update(extra)
    return item


def prepared(case):
    case, _ = build.prepare(case, {}, 3)
    return case


class FrontageRestrictions(unittest.TestCase):
    """Highways and other no-growth roads must never donate building plots."""

    def test_highway_and_express_never_get_frontage(self):
        case = dict(
            roads=[road("highway", 0, "road_highway"),
                   road("express", 90, "road_express")],
            frontages=[
                dict(id="fh-a", roadId="highway", side="left", widthCells=2,
                     depthCells=4, use="commercial"),
                dict(id="fh-b", roadId="highway", side="right", widthCells=2,
                     depthCells=4),
                dict(id="fe-a", roadId="express", side="left", widthCells=2,
                     depthCells=4, use="office"),
                dict(id="fe-b", roadId="express", side="right", widthCells=1,
                     depthCells=1),
            ],
        )
        result = grid.analyze(prepared(case))
        for frontage in result["frontages"]:
            with self.subTest(frontage=frontage["id"]):
                self.assertEqual(frontage["count"], 0)
                self.assertEqual(frontage["footprints"], [])
                self.assertEqual(frontage["losses"], {"noFrontage": 1})
                self.assertIsNone(frontage["minDepthCells"])
                self.assertEqual(frontage["longestM"], 0)
                self.assertIsNone(frontage["endRemainderM"])
                self.assertEqual(sum(frontage["trialCounts"]), 0)
        self.assertEqual(result["occupiedM2"], 0)

    def test_arterial_use_gate_and_non_ground_or_greenway_blocks(self):
        case = dict(
            roads=[
                road("arterial-ok", 0, "road_arterial"),
                road("arterial-no", 90, "road_arterial"),
                road("elevated", 180, "road_local", level=1),
                road("bridged", 270, "road_local", structure="bridge"),
                road("tunneled", 360, "road_local", structure="tunnel"),
                road("greenway", 450, "road_greenway"),
                road("local", 540, "road_local"),
            ],
            frontages=[
                dict(id="arterial-ok", roadId="arterial-ok", side="left",
                     widthCells=2, depthCells=4, use="civic"),
                dict(id="arterial-no", roadId="arterial-no", side="left",
                     widthCells=2, depthCells=4, use="residential"),
                dict(id="elevated", roadId="elevated", side="left",
                     widthCells=2, depthCells=4),
                dict(id="bridged", roadId="bridged", side="left",
                     widthCells=2, depthCells=4),
                dict(id="tunneled", roadId="tunneled", side="left",
                     widthCells=2, depthCells=4),
                dict(id="greenway", roadId="greenway", side="left",
                     widthCells=2, depthCells=4),
                dict(id="local", roadId="local", side="left",
                     widthCells=2, depthCells=4),
            ],
        )
        result = grid.analyze(prepared(case))
        by_id = {f["id"]: f for f in result["frontages"]}
        for fid in ("arterial-no", "elevated", "bridged", "tunneled",
                    "greenway"):
            with self.subTest(frontage=fid):
                self.assertEqual(by_id[fid]["count"], 0)
                self.assertEqual(by_id[fid]["losses"], {"noFrontage": 1})
        self.assertGreater(by_id["arterial-ok"]["count"], 0)
        self.assertGreater(by_id["local"]["count"], 0)


class FrontageRange(unittest.TestCase):
    """startM/offsetM/endM and explicit boundary limits stay local."""

    def test_range_and_boundary_are_applied(self):
        case = dict(
            roads=[road("r", 0)],
            frontages=[dict(id="range", roadId="r", side="left",
                            widthCells=2, depthCells=4,
                            startM=16, endM=48, offsetM=8)],
        )
        frontage = grid.analyze(prepared(case))["frontages"][0]
        self.assertEqual(frontage["lengthM"], 24.0)
        self.assertEqual(frontage["count"], 1)
        self.assertTrue(frontage["footprints"])
        for plot in frontage["footprints"]:
            xs = [p[0] for p in plot]
            ys = [p[1] for p in plot]
            self.assertGreaterEqual(min(xs), 24.0 - 1e-6)
            self.assertLessEqual(max(xs), 48.0 + 1e-6)
            self.assertGreaterEqual(min(ys), 8.0 - 1e-6)

        boundary = [[0, 0], [40, 0], [40, 60], [0, 60]]
        case = dict(
            roads=[road("r", 0)],
            boundary=boundary,
            frontages=[dict(id="bounded", roadId="r", side="left",
                            widthCells=2, depthCells=4)],
        )
        result = grid.analyze(prepared(case))
        bounded = result["frontages"][0]
        self.assertEqual(bounded["count"], 2)
        self.assertEqual(bounded["longestM"], 40.0)
        self.assertGreater(bounded["losses"].get("outside", 0), 0)
        zone = Polygon(boundary).buffer(1e-6)
        for plot in bounded["footprints"]:
            self.assertTrue(zone.covers(Polygon(plot)))
        self.assertIn("netM2", result)
        self.assertLess(result["unusedM2"], result["netM2"])


class AccessEdges(unittest.TestCase):
    """Only explicit accessible links count; stairs never become accessible."""

    def setUp(self):
        self.nodes = [dict(id="low", xy=[0, 0], level=0),
                      dict(id="high", xy=[0, 0], level=1)]
        self.trips = [
            dict(id="walk", mode="walk", **{"from": "low", "to": "high"}),
            dict(id="accessible", mode="accessible",
                 **{"from": "low", "to": "high"}),
            dict(id="freight", mode="freight",
                 **{"from": "low", "to": "high"}),
        ]

    def links(self):
        return [
            dict(id="stairs", kind="stairs", modes=["walk", "accessible"],
                 lengthM=12, **{"from": "low", "to": "high"}),
            dict(id="lift", kind="lift",
                 modes=["walk", "accessible", "freight"], lengthM=30,
                 **{"from": "low", "to": "high"}),
        ]

    def test_stairs_never_serve_accessible(self):
        result = access.analyze(dict(nodes=self.nodes, links=self.links()[:1],
                                     trips=self.trips))
        trips = {t["id"]: t for t in result["trips"]}
        self.assertTrue(trips["walk"]["reachable"])
        self.assertEqual(trips["walk"]["path"], ["stairs"])
        self.assertFalse(trips["accessible"]["reachable"])
        self.assertIsNone(trips["accessible"]["distanceM"])
        self.assertFalse(trips["freight"]["reachable"])
        self.assertEqual(result["issues"], [])

    def test_lift_is_the_accessible_option_and_modes_stay_explicit(self):
        result = access.analyze(dict(nodes=self.nodes, links=self.links(),
                                     trips=self.trips))
        trips = {t["id"]: t for t in result["trips"]}
        self.assertEqual(trips["walk"]["path"], ["stairs"])
        self.assertTrue(trips["accessible"]["reachable"])
        self.assertEqual(trips["accessible"]["path"], ["lift"])
        self.assertEqual(trips["accessible"]["distanceM"], 30.0)
        self.assertFalse(trips["freight"]["reachable"])

        ramp = [dict(id="ramp", kind="ramp", modes=["walk"], lengthM=30,
                     **{"from": "low", "to": "high"})]
        ramp_trips = [t for t in self.trips if t["id"] != "freight"]
        result = access.analyze(dict(nodes=self.nodes, links=ramp,
                                     trips=ramp_trips))
        trips = {t["id"]: t for t in result["trips"]}
        self.assertTrue(trips["walk"]["reachable"])
        self.assertFalse(trips["accessible"]["reachable"])

    def test_level_jump_without_ramp_is_an_issue(self):
        links = [dict(id="flat", kind="street", modes=["walk"], lengthM=30,
                      **{"from": "low", "to": "high"})]
        result = access.analyze(dict(nodes=self.nodes, links=links,
                                     trips=self.trips))
        self.assertEqual(result["issues"],
                         [dict(link="flat", reason="missingLevelConnection")])
        self.assertFalse(result["trips"][0]["reachable"])


class BeforeSubgraph(unittest.TestCase):
    """The before subgraph must report trip changes without mutating the after graph."""

    def test_trip_change_between_before_and_after_is_reported(self):
        nodes = [dict(id="a", xy=[0, 0], level=0),
                 dict(id="b", xy=[10, 0], level=0)]
        trips = [dict(id="walk", mode="walk", **{"from": "a", "to": "b"})]
        before = dict(nodes=deepcopy(nodes), links=[], trips=deepcopy(trips))
        case = dict(nodes=nodes, trips=trips, before=before,
                    links=[dict(id="link", kind="street", modes=["walk"],
                                **{"from": "a", "to": "b"})])
        prepared_case, sample = build.prepare(case, {}, 3)
        report = build.analyze(prepared_case, sample)
        changes = report["access"]["changes"]
        self.assertEqual([c["id"] for c in changes], ["walk"])
        self.assertFalse(changes[0]["before"]["reachable"])
        self.assertTrue(changes[0]["after"]["reachable"])
        self.assertEqual(changes[0]["after"]["path"], ["link"])
        self.assertEqual(report["access"]["previousIssues"], [])
        self.assertEqual(len(report["access"]["trips"]), 1)


class StationDependencyDelta(unittest.TestCase):
    """Same station count must not hide a move, a retirement or a break."""

    def base(self):
        return {"traffic": {"features": [
                    {"id": "bus", "phase": 1,
                     "stops": [{"id": "a", "at": [0, 0]},
                               {"id": "b", "at": [100, 0]}],
                     "viaRoads": ["road"]},
                    {"id": "road", "phase": 1}]},
                "zoning": {"blocks": [], "facilities": []}}

    def test_same_count_stop_move_is_reported(self):
        old = self.base()
        new = deepcopy(old)
        new["traffic"]["features"][0]["stops"][1]["at"] = [110, 0]
        report = delta.compare(old, new, 3)
        self.assertEqual(len(report["items"]), 1)
        item = report["items"][0]
        self.assertEqual(item["id"], "bus")
        self.assertFalse(item["stopOrderChanged"])
        self.assertEqual(item["stopsAdded"], [])
        self.assertEqual(item["stopsRemoved"], [])
        self.assertEqual(len(item["shifts"]), 1)
        self.assertEqual(item["shifts"][0]["stop"][0], "b")
        self.assertAlmostEqual(item["shifts"][0]["metres"], 100.5)
        self.assertEqual(report["introduced"], [])
        self.assertEqual(report["resolved"], [])
        self.assertEqual(len(old["traffic"]["features"][0]["stops"]),
                         len(new["traffic"]["features"][0]["stops"]))
        json.dumps(report, allow_nan=False)

    def test_retirement_only_breaks_at_the_retire_phase(self):
        old = self.base()
        new = deepcopy(old)
        new["traffic"]["features"][1]["retirePhase"] = 3
        self.assertNotIn(("bus", "road"), delta.compare(old, new, 2)["introduced"])
        report = delta.compare(old, new, 3)
        self.assertIn(("bus", "road"), report["introduced"])
        items = {i["id"]: i for i in report["items"]}
        self.assertTrue(items["bus"]["activeAfter"])
        self.assertEqual(items["bus"]["dependencies"], ["road"])
        self.assertFalse(items["road"]["activeAfter"])

    def test_retained_missing_and_resolved_are_distinct_from_new_breaks(self):
        old = self.base()
        old["traffic"]["features"][1]["retirePhase"] = 2
        report = delta.compare(old, deepcopy(old), 3)
        self.assertIn(("bus", "road"), report["retainedMissing"])
        self.assertEqual(report["introduced"], [])
        self.assertEqual(report["resolved"], [])

        fixed = deepcopy(old)
        fixed["traffic"]["features"][0]["viaRoads"] = []
        report = delta.compare(old, fixed, 3)
        self.assertIn(("bus", "road"), report["resolved"])
        self.assertNotIn(("bus", "road"), report["retainedMissing"])

    def test_inactive_dependent_and_stop_ref_dependency(self):
        old = self.base()
        old["traffic"]["features"][0]["retirePhase"] = 2
        new = deepcopy(old)
        new["traffic"]["features"][1]["retirePhase"] = 3
        report = delta.compare(old, new, 3)
        self.assertNotIn(("bus", "road"), report["introduced"])

        old = self.base()
        old["traffic"]["features"][0]["viaRoads"] = []
        old["traffic"]["features"][0]["stops"][0]["refs"] = ["road"]
        new = deepcopy(old)
        new["traffic"]["features"][1]["retirePhase"] = 3
        report = delta.compare(old, new, 3)
        self.assertIn(("bus", "road"), report["introduced"])


def sample_height(x, y):
    """Mixed unknown samples: missing, NaN and infinite elevation."""
    xi = int(round(x))
    yi = int(round(y))
    if xi == 8:
        return None
    if xi == 16 and yi > 0:
        return None
    if xi == 24:
        return float("nan")
    if xi == 32:
        return float("inf")
    return 100.0 + yi / 10


class UnknownElevation(unittest.TestCase):
    """Null/NaN heights stay unknown instead of becoming zero."""

    def test_missing_ground_and_design_heights_stay_none(self):
        main = dict(id="main", coords=[[0, 0], [64, 0]], widthM=16,
                    subType="road_local", design=[[0, 110], [64, 110]],
                    maxSlopePct=4)
        upper = dict(id="upper", coords=[[0, 0], [64, 0]], widthM=10,
                     subType="road_local", design=[[0, 110], [20, 110]])
        lower = dict(id="lower", coords=[[0, 0], [64, 0]], widthM=10,
                     subType="road_local", design=[[0, 100], [64, 100]])
        case = dict(
            roads=[main, upper, lower],
            clearances=[
                dict(upper="upper", lower="lower", xy=[12, 0],
                     deckM=2, requiredM=5),
                dict(upper="upper", lower="lower", xy=[30, 0],
                     deckM=2, requiredM=5),
            ],
            nodes=[dict(id="known", xy=[12, 0], level=0),
                   dict(id="unknown", xy=[30, 0], level=0)],
            lots=[dict(id="cornerlot",
                       footprint=[[0, 0], [8, 0], [8, 8], [0, 8]],
                       entry=[8, 0])],
        )
        result = grade.analyze(case, sample_height)
        json.dumps(result, allow_nan=False)

        by_s = {s["s"]: s for s in result["roads"][0]["samples"]}
        self.assertEqual(by_s[0]["ground"], 100.0)
        self.assertEqual(by_s[0]["crossPct"], -10.0)
        self.assertEqual(by_s[0]["designMinusGround"], 10.0)
        for s in (8, 24, 32):
            self.assertIsNone(by_s[s]["ground"])
            self.assertIsNone(by_s[s]["groundPct"])
            self.assertIsNone(by_s[s]["designMinusGround"])
        self.assertEqual(by_s[16]["ground"], 100.0)
        self.assertIsNone(by_s[16]["left"])
        self.assertIsNone(by_s[16]["crossPct"])
        self.assertIsNone(by_s[32]["groundPct"])
        self.assertIsNone(by_s[40]["groundPct"])
        self.assertEqual(by_s[48]["groundPct"], 0.0)
        self.assertEqual(result["roads"][0]["maxAbsDesignPct"], 0.0)
        self.assertEqual(result["roads"][0]["overLimitM"], [])

        known = result["clearances"][0]
        self.assertEqual(known["clearanceM"], 8.0)
        self.assertTrue(known["sufficient"])
        unknown = result["clearances"][1]
        self.assertIsNone(unknown["clearanceM"])
        self.assertIsNone(unknown["sufficient"])

        nodes = {n["id"]: n for n in result["platforms"]}
        self.assertEqual(nodes["known"]["spreadM"], 10.0)
        self.assertIsNone(nodes["unknown"]["spreadM"])

        lot = result["lots"][0]
        self.assertIsNone(lot["corners"][1])
        self.assertIsNone(lot["frontRise"])
        self.assertIsNone(lot["depthRise"][1])
        self.assertEqual(lot["depthRise"][0], 0.8)
        self.assertIsNone(lot["entryGround"])
        self.assertFalse(lot["estimatedEntry"])

    def test_road_without_design_has_no_design_or_clearance_value(self):
        plain = dict(id="plain", coords=[[0, 0], [16, 0]], widthM=16,
                     subType="road_local")
        result = grade.analyze(dict(roads=[plain]), lambda x, y: 5.0)
        row = result["roads"][0]
        self.assertTrue(all(s["design"] is None and s["designMinusGround"] is None
                            for s in row["samples"]))
        self.assertIsNone(row["maxAbsDesignPct"])
        self.assertTrue(all(s["ground"] == 5.0 for s in row["samples"]))


if __name__ == "__main__":
    unittest.main()
