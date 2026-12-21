#!/usr/bin/env python3
"""Regression tests for the derived network asset data (data/cs2-assets/network*.json)."""
from __future__ import annotations

import json
import subprocess
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import network_assets  # noqa: E402


class NetworkAssetsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rows = network_assets.load()
        cls.by_name = {r["name"]: r for r in cls.rows}
        cls.lanes = json.loads((HERE.parent / "data" / "cs2-assets" / "lanes.json")
                               .read_text(encoding="utf-8"))

    def test_totals(self):
        self.assertEqual(len(self.rows), 189)
        kinds = {}
        for r in self.rows:
            kinds[r["kind"]] = kinds.get(r["kind"], 0) + 1
        self.assertEqual(kinds, {"road": 109, "pathway": 56, "track": 24})

    def test_small_road_baseline(self):
        r = self.by_name["Small Road"]
        self.assertEqual(r["widthM"], 16.0)
        self.assertEqual(r["nameZh"], "两车道道路")
        self.assertEqual(r["carLanes"]["total"], 2)
        self.assertFalse(r["oneway"])
        self.assertTrue(r["zoning"])
        self.assertEqual(r["speedLimitInternal"], 80.0)
        self.assertEqual(r["speedLimitKmhEU"], 40.0)
        self.assertEqual(r["laneCounts"]["pedestrian"], 2)

    def test_state0_width_tiers(self):
        want = {"Small Road": 16.0, "Medium Road": 24.0, "Large Road": 32.0,
                "XL Road Divided": 40.0, "Medium Road Divided": 24.0,
                "Large Road Divided": 32.0}
        for name, width in want.items():
            self.assertEqual(self.by_name[name]["widthM"], width, name)

    def test_oneway_and_direction(self):
        r = self.by_name["Highway Oneway - 4 lanes"]
        self.assertTrue(r["oneway"])
        self.assertEqual(r["carLanes"], {"normal": 4, "inverted": 0, "twoway": 0, "total": 4})
        r = self.by_name["Highway Twoway - 3 lanes"]
        self.assertFalse(r["oneway"])
        self.assertEqual(r["carLanes"]["normal"], 2)
        self.assertEqual(r["carLanes"]["inverted"], 1)
        # a single twoway TrackLane is not one-way
        self.assertFalse(self.by_name["Twoway Train Track"]["oneway"])
        self.assertTrue(self.by_name["Oneway Tram Track"]["oneway"])

    def test_bike_lanes_are_not_car_lanes(self):
        r = self.by_name["Arc Bike Bridge"]
        self.assertEqual(r["laneCounts"]["bicycle"], 2)
        self.assertEqual(r["carLanes"]["total"], 0)
        self.assertFalse(r["oneway"])  # two-way bike lanes, no car lanes
        self.assertEqual(r["directionalLanes"]["total"], 2)

    def test_bridge_data(self):
        r = self.by_name["ExtradosedBridge01"]
        self.assertEqual(r["bridge"]["segmentLengthM"], 128.0)
        self.assertEqual(r["bridge"]["elevationOnWaterM"], 20.0)
        self.assertEqual(r["widthM"], 20.0)
        self.assertNotIn("bridge", self.by_name["Small Road"])

    def test_query_workflow(self):
        got = network_assets.search(self.rows, query="四车道")
        self.assertTrue(any(r["name"] == "Medium Road" for r in got))
        got = network_assets.search(self.rows, kind="road", min_width=15, max_width=17,
                                    lanes=2, zoning=True)
        self.assertIn("Small Road", [r["name"] for r in got])
        got = network_assets.search(self.rows, oneway="yes", lanes=4)
        self.assertTrue(got)
        self.assertTrue(all(r["oneway"] is True for r in got))

    def test_validator(self):
        p = subprocess.run([sys.executable, str(HERE / "validate_networks.py")],
                           capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stderr)


if __name__ == "__main__":
    unittest.main()
