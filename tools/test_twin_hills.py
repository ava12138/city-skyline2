"""Regression checks for the approved twin-hill polygon protection boundary.

Run from tools/:  python -m unittest test_twin_hills
"""
import json
import unittest
from pathlib import Path

from shapely.geometry import LineString, Polygon, Point, shape

import district_geometry as dg


ROOT = Path(__file__).resolve().parents[1]


class TwinHillBoundary(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.raw = json.loads((ROOT / "data" / "twin-hills.json").read_text(encoding="utf-8"))
        cls.hills = dg.load_twin_hills()
        cls.core = dg.twin_hills_core()
        cls.shoulder = dg.twin_hills_shoulder()

    def test_source_is_the_data_file(self):
        self.assertEqual(Path(dg.TWIN_HILLS_PATH), ROOT / "data" / "twin-hills.json")
        self.assertNotIn(".plan", dg.TWIN_HILLS_PATH)
        self.assertEqual([h["name"] for h in self.hills], [h["name"] for h in self.raw])
        self.assertEqual(len(self.hills), 2)

    def test_polygon_replaces_the_old_circles(self):
        old = (Point(564.0, 738.0).buffer(26.0, quad_segs=64)
               .union(Point(675.0, 803.0).buffer(28.0, quad_segs=64)))
        self.assertGreater(self.core.difference(old).area, 1.0)
        self.assertGreater(old.difference(self.core.union(self.shoulder)).area, 1.0)
        # A spot that only the old circle covered is no longer hard-protected.
        old_only = old.difference(self.core.union(self.shoulder)).representative_point()
        self.assertFalse(dg.protected_land({"features": []}).covers(old_only))
        # The approved core reaches past the old circle and is hard-protected.
        new_only = self.core.difference(old).representative_point()
        self.assertTrue(dg.protected_land({"features": []}).covers(new_only))

    def test_shoulder_holes_are_preserved(self):
        east = self.hills[1]["shoulder"]
        holes = [Polygon(ring.coords) for part in east.geoms for ring in part.interiors]
        self.assertEqual(len(holes), 2)
        east_core = self.hills[1]["core"]
        self.assertTrue(any(h.symmetric_difference(east_core).area < 1e-6 for h in holes))
        hole_point = holes[0].representative_point()
        self.assertTrue(east_core.covers(hole_point))
        self.assertFalse(east.covers(hole_point))
        self.assertFalse(self.shoulder.covers(hole_point))

    def test_mask_keeps_holes(self):
        shoulder_mask = dg.twin_hills_mask("shoulder", (1600, 1600))
        core_mask = dg.twin_hills_mask("core", (1600, 1600))
        self.assertFalse((shoulder_mask & core_mask).any())
        self.assertAlmostEqual(int(shoulder_mask.sum()), self.shoulder.area,
                               delta=self.shoulder.area * 0.01)
        holes = [Polygon(ring.coords) for part in self.hills[1]["shoulder"].geoms
                 for ring in part.interiors]
        big = max(holes, key=lambda h: h.area)
        p = big.representative_point()
        self.assertFalse(shoulder_mask[int(p.y), int(p.x)])
        self.assertTrue(core_mask[int(p.y), int(p.x)])

    def test_masks_are_geometry_masks(self):
        geometry = Polygon([(10, 10), (20, 10), (20, 20), (10, 20)],
                           holes=[[(13, 13), (17, 13), (17, 17), (13, 17)]])
        mask = dg.geometry_mask(geometry, (32, 32))
        self.assertTrue(mask[11, 11])
        self.assertFalse(mask[15, 15])
        self.assertFalse(mask[0, 0])

    def test_protected_land_is_core_only_not_shoulder(self):
        land = dg.protected_land({"features": []})
        self.assertTrue(land.equals(self.core))
        shoulder_only = self.shoulder.difference(self.core).representative_point()
        self.assertTrue(self.shoulder.covers(shoulder_only))
        self.assertFalse(land.covers(shoulder_only))

    def test_missing_geometry_never_falls_back_to_circles(self):
        with self.assertRaises(FileNotFoundError):
            dg.twin_hills_core(str(ROOT / "data" / "__missing_twin_hills__.json"))
        with self.assertRaises(ValueError):
            dg.twin_hills_mask("other", (10, 10))


class TwinHillAudit(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.core = dg.twin_hills_core()
        cls.shoulder = dg.twin_hills_shoulder()
        cls.core_point = cls.core.representative_point()
        cls.shoulder_point = cls.shoulder.difference(cls.core).representative_point()

    @staticmethod
    def _block(block_id, point, half=1.0):
        return {
            "id": block_id, "name": block_id, "phase": 1, "zoneType": "res_low",
            "coords": [[point.x - half, point.y - half], [point.x + half, point.y - half],
                       [point.x + half, point.y + half], [point.x - half, point.y + half]],
        }

    @staticmethod
    def _content(blocks=(), features=()):
        return {
            "strategy": {"meta": {"canvas": {"playableRect": [82, 87, 1508, 1513]}},
                         "features": []},
            "traffic": {"features": list(features), "shorelines": []},
            "zoning": {"blocks": list(blocks), "facilities": []},
        }

    def test_block_audit_separates_core_and_shoulder(self):
        import plan_ai
        content = self._content([
            self._block("CORE", self.core_point),
            self._block("SHOULDER", self.shoulder_point),
        ])
        findings = [f for f in plan_ai.run_audit(content, phases=[1])
                    if f["rule"].startswith("twin_hill")]
        by_key = {(f["rule"], f["id"]): f for f in findings}
        self.assertEqual(by_key[("twin_hill_core", "CORE")]["severity"], "high")
        self.assertEqual(by_key[("twin_hill_shoulder", "SHOULDER")]["severity"], "warn")
        self.assertNotIn(("twin_hill_core", "SHOULDER"), by_key)
        self.assertNotIn(("twin_hill_shoulder", "CORE"), by_key)

    def test_road_audit_shoulder_is_advisory_only(self):
        import plan_ai
        p = self.shoulder_point
        line = LineString([(p.x - 2, p.y), (p.x + 2, p.y)])
        self.assertEqual(line.intersection(self.core).length, 0.0)
        feature = {
            "id": "LOCAL", "name": "LOCAL", "phase": 1, "category": "road",
            "type": "polyline", "subType": "road_local", "style": "solid",
            "coords": [list(c) for c in line.coords],
        }
        findings = plan_ai.run_audit(self._content(features=[feature]), phases=[1])
        twin = [f for f in findings if f["rule"].startswith("twin_hill")]
        self.assertEqual([(f["rule"], f["id"]) for f in twin],
                         [("twin_hill_shoulder", "LOCAL")])
        self.assertEqual(twin[0]["severity"], "warn")


class UnifiedBoundaryConsumers(unittest.TestCase):
    def test_consumers_no_longer_carry_circle_constants(self):
        files = [
            ROOT / "tools" / "validate.py",
            ROOT / "tools" / "terrain.py",
            ROOT / "tools" / "plan_ai.py",
            ROOT / ".agents" / "skills" / "carto-sync" / "scripts" / "s1_reconcile.py",
            ROOT / "scripts" / "generate_organic_zoning.py",
            ROOT / "scripts" / "generate_organic_traffic.py",
        ]
        for path in files:
            text = path.read_text(encoding="utf-8")
            self.assertNotIn("TWIN_HILLS = ((", text, path)
            self.assertNotIn("HILL_W_DIST", text, path)
            self.assertNotIn("HILL_E_DIST", text, path)
            self.assertIn("twin_hills", text, path)


if __name__ == "__main__":
    unittest.main()
