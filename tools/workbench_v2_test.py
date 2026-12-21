"""Regression tests for the read-only 2.0 review tools, using the project's master map."""
import copy
import unittest
from pathlib import Path

from shapely.geometry import LineString, Point

import content_store
import district_geometry
import facility_fit
import service_review
import terrain


class WorkbenchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.content = content_store.load_content(str(Path(__file__).resolve().parents[1] / "content"))
        cls.rows = facility_fit.catalog()

    def test_unique_sources_and_dimensions(self):
        self.assertEqual(len(self.rows), len(set(a["id"] for a in self.rows)))
        for row in self.rows:
            self.assertTrue(row["source"] and row["pack"] and row["name"], row)
            self.assertIn(row["status"], ("reference", "verified"))
            for axis in ("widthCells", "depthCells"):
                self.assertTrue(row[axis] is None or 0 < row[axis] <= 512, row)
        asset = facility_fit.select_asset(self.rows, "core:BuildingPrefab:Hospital01")
        self.assertEqual((asset["widthCells"], asset["depthCells"]), (23, 10))
        with self.assertRaises(ValueError):
            facility_fit.select_asset(self.rows, "core:BuildingExtensionPrefab:Hospital01 Helipad")

    def test_official_packages_and_auto_screen(self):
        ids = {r["id"] for r in self.rows}
        names = {r["name"] for r in self.rows if not r["id"].startswith("ref:")}
        for name in facility_fit.PROXIES:
            self.assertIn("core:BuildingPrefab:" + name, ids)
        for choices in facility_fit.COMPARATORS.values():
            self.assertTrue(set(choices) <= names, set(choices) - names)
        self.assertTrue({"China Pack", "German Pack", "French Pack", "UK Pack", "Japan Pack",
                         "Eastern Europe Pack", "Netherlands Pack", "USA Southwest Pack",
                         "USA Northeast Pack", "CityStations", "BridgesAndPorts", "ParkAdventures"}
                        <= {r["pack"] for r in self.rows})
        german = facility_fit.select_asset(self.rows, "GER_ElementarySchool01_7x7")
        self.assertEqual((german["widthCells"], german["depthCells"]), (9, 9))
        results = facility_fit.review_sites(self.content, 1)
        self.assertEqual(len(results), sum(f["phase"] == 1 for f in self.content["zoning"]["facilities"]))
        self.assertEqual(len(results["FAC_SAF1"]["checks"]), 2)

    def test_hills_and_route(self):
        core = district_geometry.twin_hills_core()
        shoulder = district_geometry.twin_hills_shoulder()
        land = district_geometry.protected_land(self.content["strategy"])
        self.assertTrue(land.covers(core))
        p = core.representative_point()
        self.assertTrue(land.covers(p))
        shoulder_only = shoulder.difference(core).representative_point()
        self.assertFalse(land.covers(shoulder_only))
        with self.assertRaises(ValueError):
            terrain.route_terrain((p.x, p.y), (p.x + 40, p.y))
        route = terrain.route_terrain((530, 738), (600, 738))
        self.assertTrue(LineString(route["coords"]).disjoint(land))
        self.assertIn("shoulderOverlapPx", route)
        advisory_route = terrain.route_terrain((shoulder_only.x, shoulder_only.y),
                                               (shoulder_only.x + 5, shoulder_only.y + 5))
        self.assertGreater(advisory_route["shoulderOverlapPx"], 0)

    def test_footprint_follows_road(self):
        line = LineString([(0, 0), (30, 40)])
        self.assertIsNone(facility_fit.footprint(line, 0, 1, 24, 56, 8))
        for sign in (-1, 1):
            poly = facility_fit.footprint(line, 25, sign, 24, 56, 8)
            self.assertAlmostEqual(facility_fit.scale.area_px2_to_m2(poly.area), 24*56)
            self.assertAlmostEqual(facility_fit.scale.px_to_meters(line.distance(poly)), 8)

    def test_site_phase(self):
        station = facility_fit.select_asset(self.rows, "core:BuildingPrefab:TrainStation01")
        with self.assertRaises(ValueError):
            facility_fit.screen(self.content, "FAC_S2_CENTRAL", station, phase=1)
        report = facility_fit.screen(self.content, "FAC_S2_CENTRAL", station)
        self.assertGreater(report["screened"], 0)
        for c in report["candidates"]:
            self.assertEqual(bool(c["overlaps"]["row"]), "roadOverlap" in c["flags"])

    def test_service_shift_and_rail_refs(self):
        def block(x):
            return dict(id=str(x), phase=1, zoneType="res_low",
                        coords=[[x, 1], [x+1, 1], [x, 2], [x+1, 2]])
        before = {"zoning": {"facilities": [], "blocks": [block(0), block(100)]},
                  "traffic": {"features": [
                      dict(id="a", subType="transit_bus", phase=1, stops=[dict(at=[0, 1], name="A")]),
                      dict(id="b", subType="transit_metro", phase=1,
                           stations=[dict(at=[0, 1], name="B", ref="old")])]}}
        after = copy.deepcopy(before)
        after["traffic"]["features"][0]["stops"][0]["at"] = [100, 1]
        after["traffic"]["features"][1]["stations"][0]["ref"] = "new"
        review = service_review.compare(before, after)
        self.assertEqual(review["coverage"]["G1"]["lost"], ["0"])
        self.assertEqual(review["coverage"]["G1"]["gained"], ["100"])
        self.assertEqual(review["items"][0]["maxStopShiftM"], 1005)
        self.assertTrue(review["items"][1]["stopOrderOrRefsChanged"])

    def test_no_false_changes(self):
        self.assertFalse(service_review.compare(self.content, self.content)["items"])


if __name__ == "__main__":
    unittest.main()
