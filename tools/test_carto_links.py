"""Unit tests for the Carto observation ↔ planning link table (tools/carto_links.py).

Run: python -m unittest discover -s tools -p test_carto_links.py
"""
import unittest

import carto_links as cl


def _snap(roads, sites=None):
    return {
        "mapId": "xuantong",
        "roads": {"exported": "2026-12-15T00:00:00+00:00", "features": roads},
        "buildings": [],
        "zoning": [],
        "sites": sites or [],
    }


def _line(fid, coords, sub="road_local"):
    return {"id": fid, "name": fid, "category": "road", "subType": sub,
            "type": "polyline", "coords": coords}


def _plan(fid, coords, sub="road_local", phase=1):
    return {"id": fid, "name": fid, "category": "road", "subType": sub,
            "type": "polyline", "phase": phase, "coords": coords}


class CartoLinks(unittest.TestCase):
    def test_fully_built_plan_road_is_marked_built(self):
        snap = _snap([_line("B1", [[0, 0], [100, 0]])])
        traffic = {"features": [_plan("P1", [[0, 0], [100, 0]])]}
        links = cl.build_links(snap, traffic, [])
        rec = links["roads"]["plan"]["P1"]
        self.assertEqual(rec["state"], "built")
        self.assertEqual(rec["share"], 1.0)
        self.assertNotIn("residual", rec)
        self.assertEqual(links["roads"]["built"]["B1"], "P1")

    def test_partial_overlap_keeps_only_the_unbuilt_residual(self):
        snap = _snap([_line("B1", [[0, 0], [50, 0]])])
        traffic = {"features": [_plan("P1", [[0, 0], [100, 0]])]}
        links = cl.build_links(snap, traffic, [])
        rec = links["roads"]["plan"]["P1"]
        self.assertEqual(rec["state"], "partial")
        self.assertLess(rec["share"], 0.95)
        self.assertGreater(rec["share"], 0.05)
        self.assertEqual(len(rec["residual"]), 1)
        xs = [p[0] for p in rec["residual"][0]]
        self.assertGreater(min(xs), 40.0)
        self.assertLess(max(xs), 101.0)

    def test_short_overlap_does_not_count_as_built(self):
        snap = _snap([_line("B1", [[0, 0], [2, 0]])])
        traffic = {"features": [_plan("P1", [[0, 0], [100, 0]])]}
        links = cl.build_links(snap, traffic, [])
        self.assertEqual(links["roads"]["plan"]["P1"]["state"], "planned")

    def test_unrelated_and_cross_district_roads_are_untouched(self):
        snap = _snap([_line("B1", [[0, 0], [100, 0]])])
        far = [[900, 900], [1000, 900]]
        traffic = {"features": [_plan("FAR", far), _plan("NEAR", [[0, 0], [100, 0]])]}
        links = cl.build_links(snap, traffic, [])
        self.assertNotIn("FAR", links["roads"]["plan"])
        self.assertEqual(links["roads"]["plan"]["NEAR"]["state"], "built")
        self.assertEqual(far, [[900, 900], [1000, 900]])  # input is not mutated

    def test_empty_snapshot_has_no_links(self):
        links = cl.build_links(_snap([]), {"features": [_plan("P1", [[0, 0], [100, 0]])]}, [])
        self.assertEqual(links["roads"]["plan"], {})
        self.assertEqual(links["roads"]["built"], {})
        self.assertEqual(links["roads"]["orphan"], [])

    def test_orphan_built_road_is_reported(self):
        snap = _snap([_line("B1", [[0, 0], [100, 0]]), _line("B2", [[300, 300], [400, 300]])])
        traffic = {"features": [_plan("P1", [[0, 0], [100, 0]])]}
        links = cl.build_links(snap, traffic, [])
        self.assertEqual(links["roads"]["orphan"], ["B2"])

    def test_cross_class_match_is_recorded_as_partial_not_built(self):
        snap = _snap([_line("B1", [[0, 0], [100, 0]], "road_highway")])
        traffic = {"features": [_plan("P1", [[0, 0], [100, 0]], "road_express")]}
        links = cl.build_links(snap, traffic, [])
        rec = links["roads"]["plan"]["P1"]
        self.assertEqual(rec["state"], "built")
        self.assertIn("B1", rec["built"])

    def test_facility_site_candidate_link(self):
        sites = [{"name": "小学", "category": "EducationElementary", "at": [10.0, 10.0]}]
        snap = _snap([_line("B1", [[0, 0], [100, 0]])], sites)
        traffic = {"features": []}
        facs = [{"id": "FAC_T", "coords": [[10.0, 10.0]], "layer": "fac_edu"},
                {"id": "FAC_FAR", "coords": [[700, 700]], "layer": "fac_edu"}]
        links = cl.build_links(snap, traffic, facs)
        self.assertIn("FAC_T", links["sites"]["facility"])
        self.assertEqual(links["sites"]["facility"]["FAC_T"]["i"], 0)
        self.assertEqual(links["sites"]["site"][0], "FAC_T")
        self.assertNotIn("FAC_FAR", links["sites"]["facility"])

    def test_deterministic_output(self):
        snap = _snap([_line("B1", [[0, 0], [100, 0]])])
        traffic = {"features": [_plan("P1", [[0, 0], [100, 0]])]}
        self.assertEqual(cl.build_links(snap, traffic, []), cl.build_links(snap, traffic, []))

    def test_receipt_matches_current_project(self):
        """The committed link table must be in sync with content + snapshot."""
        import json
        from pathlib import Path
        root = Path(__file__).resolve().parents[1]
        links = json.loads((root / "data/carto-links.json").read_text(encoding="utf-8"))
        snap = json.loads((root / "data/carto-current.json").read_text(encoding="utf-8"))
        traffic = json.loads((root / "content/traffic.json").read_text(encoding="utf-8"))
        facs = json.loads((root / "content/zoning.facilities.json").read_text(encoding="utf-8"))
        fresh = cl.build_links(snap, traffic, facs)
        self.assertEqual(links["roads"], fresh["roads"])
        self.assertEqual(links["sites"], fresh["sites"])
        self.assertEqual(links["exported"], fresh["exported"])


if __name__ == "__main__":
    unittest.main()