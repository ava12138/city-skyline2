#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Unit tests for carto_sync.py."""

from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import unittest
import warnings
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import carto_sync  # noqa: E402


def _write_bom_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8-sig")


def _px_to_lonlat(px: float, py: float) -> list[float]:
    # Inverse of playableRect [82, 87, 1508, 1513] -> [-1.55, -0.06]..[-1.42, 0.06]
    lon = -1.55 + (px - 82.0) / (1508.0 - 82.0) * (-1.42 - (-1.55))
    lat = -0.06 + (1513.0 - py) / (1513.0 - 87.0) * (0.06 - (-0.06))
    return [lon, lat]


def _make_fixture_carto(root: Path, nested: bool = True, extra_road: bool = False) -> Path:
    gj = root / "GeoJSON" if nested else root
    gj.mkdir(parents=True, exist_ok=True)

    _write_bom_json(
        gj / "宣彤_Area_Boundary.json",
        {
            "type": "FeatureCollection",
            "features": [
                {
                    "type": "Feature",
                    "properties": {"Name": "Tile1", "Object": "MapTile", "Unlocked": True},
                    "geometry": {
                        "type": "Polygon",
                        "coordinates": [[
                            [-1.55, -0.06],
                            [-1.42, -0.06],
                            [-1.42, 0.06],
                            [-1.55, 0.06],
                            [-1.55, -0.06],
                        ]],
                    },
                }
            ],
        },
    )

    # Pick a real S1 planned road and a real S1 planned block for spatial tests
    repo_root = carto_sync.find_repo_root()
    cs, tg, _ = carto_sync._import_repo_tools(repo_root)
    traffic = cs.load_dataset(str(repo_root / "content"), "traffic")
    zoning = cs.load_dataset(str(repo_root / "content"), "zoning")
    s1_road = next(r for r in tg.load_roads(traffic) if r["id"] == "CO_S1_SHORE")
    r_p0 = _px_to_lonlat(s1_road["coords"][0][0], s1_road["coords"][0][1])
    r_p1 = _px_to_lonlat(s1_road["coords"][1][0], s1_road["coords"][1][1])

    s1_block = next(b for b in zoning["blocks"] if b.get("phase") == 1 and len(b.get("coords", [])) >= 3)
    bxs = [p[0] for p in s1_block["coords"]]
    bys = [p[1] for p in s1_block["coords"]]
    bc_lonlat = _px_to_lonlat(sum(bxs) / len(bxs), sum(bys) / len(bys))

    nc_features = [
        {
            "type": "Feature",
            "properties": {
                "Name": "宣彤大道",
                "Object": "Road",
                "Category": "Large, Bicycle",
                "Asset": "八车道分道行驶道路",
                "Lane": 8,
                "Form": "Normal",
                "Direction": "Forward",
                "Limit": 60.0,
            },
            "geometry": {"type": "LineString", "coordinates": [[-1.50, 0.00], [-1.49, 0.00]]},
        },
        {
            "type": "Feature",
            "properties": {
                "Name": "宣彤大道",
                "Object": "Road",
                "Category": "Large, Bicycle",
                "Asset": "八车道分道行驶道路",
                "Lane": 8,
                "Form": "Normal",
                "Direction": "Forward",
                "Limit": 60.0,
            },
            "geometry": {"type": "LineString", "coordinates": [[-1.49, 0.00], [-1.48, 0.00]]},
        },
        {
            "type": "Feature",
            "properties": {
                "Name": "宣彤大道",
                "Object": "Road",
                "Category": "Large",
                "Asset": "六车道分道行驶道路",
                "Lane": 8,
                "Form": "Normal",
                "Direction": "Forward",
                "Limit": 60.0,
            },
            "geometry": {"type": "LineString", "coordinates": [[-1.44, 0.04], [-1.43, 0.04]]},
        },
        # Roundabout sitting right on CO_S1_SHORE (must NOT become high_candidate)
        {
            "type": "Feature",
            "properties": {
                "Name": "小型条纹环岛（花坛）",
                "Object": "Road",
                "Category": "Small",
                "Asset": "小型条纹环岛（花坛）",
                "Lane": 2,
                "Form": "Normal",
                "Direction": "Forward",
                "Limit": 40.0,
            },
            "geometry": {"type": "LineString", "coordinates": [r_p0, r_p1]},
        },
        # Degenerate zero-length Road (must be skipped cleanly without RuntimeWarning)
        {
            "type": "Feature",
            "properties": {"Name": "退化点", "Object": "Road", "Category": "Small"},
            "geometry": {"type": "LineString", "coordinates": [[-1.50, 0.00], [-1.50, 0.00]]},
        },
        {
            "type": "Feature",
            "properties": {"Name": "滨水步道", "Object": "Pathway", "Category": "None"},
            "geometry": {"type": "LineString", "coordinates": [[-1.50, -0.01], [-1.49, -0.01]]},
        },
        {
            "type": "Feature",
            "properties": {"Name": "航道1", "Object": "Waterway", "Category": "None"},
            "geometry": {"type": "LineString", "coordinates": [[-1.52, -0.02], [-1.51, -0.02]]},
        },
    ]
    if extra_road:
        nc_features.append(
            {
                "type": "Feature",
                "properties": {"Name": "新增测试路", "Object": "Road", "Category": "Medium"},
                "geometry": {"type": "LineString", "coordinates": [[-1.50, 0.01], [-1.495, 0.01]]},
            }
        )

    _write_bom_json(
        gj / "宣彤_Network_Centerline.json",
        {"type": "FeatureCollection", "features": nc_features},
    )

    _write_bom_json(
        gj / "宣彤_Zoning_Boundary.json",
        {
            "type": "FeatureCollection",
            "features": [
                {
                    "type": "Feature",
                    "properties": {"Name": "Z1", "Object": "Zoning", "Zoning": "Residential"},
                    "geometry": {"type": "Polygon", "coordinates": [[bc_lonlat, bc_lonlat, bc_lonlat]]},
                }
            ],
        },
    )

    _write_bom_json(
        gj / "宣彤_Building_Boundary.json",
        {
            "type": "FeatureCollection",
            "features": [
                {
                    "type": "Feature",
                    "properties": {"Name": "B1", "Object": "Building", "Zoning": "Residential", "Resident": 12, "Employee": 2},
                    "geometry": {"type": "Polygon", "coordinates": [[bc_lonlat, bc_lonlat, bc_lonlat]]},
                }
            ],
        },
    )

    _write_bom_json(
        gj / "宣彤_Route_Centerline.json",
        {"type": "FeatureCollection", "features": []},
    )
    return root


def _content_hashes(repo_root: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for p in sorted((repo_root / "content").glob("*.json")):
        out[p.name] = hashlib.sha256(p.read_bytes()).hexdigest()
    return out


class CartoSyncTests(unittest.TestCase):
    def test_preview_keeps_local_segments_and_clips_crossings(self):
        from shapely.geometry import box
        group = {"groupId": "CR001", "name": "测试街", "segments": [
            {"asset": "小巷", "category": "Small", "coords": [(-2, 1), (1, 2), (2, 1)]},
            {"asset": "六车道分道行驶道路", "category": "Large", "coords": [(2, 1), (5, 1)]},
            {"asset": "小巷", "category": "Small", "coords": [(6, 1), (7, 1)]},
        ]}
        snap = {"networkCenterline": {"roadGroups": [group]},
                "inventory": [{"layer": "Network_Centerline", "sha256": "hash", "mtimeIso": "date"}]}
        roads = carto_sync.compare_roads(snap, "S1", box(0, 0, 4, 4))["features"]
        self.assertEqual([f["subType"] for f in roads], ["road_local", "road_collector"])
        self.assertEqual(roads[0]["coords"][1:], [(1, 2), (2, 1)])
        self.assertEqual(roads[1]["coords"][-1], (4, 1))

    def setUp(self) -> None:
        self.repo_root = carto_sync.find_repo_root()

    def test_bom_filter_aggregation_roundabout_cap_block_evidence_and_no_warnings(self) -> None:
        before_hashes = _content_hashes(self.repo_root)
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            src = _make_fixture_carto(tmp_path / "src", nested=True)
            out1 = tmp_path / "out1"
            out2 = tmp_path / "out2"

            with warnings.catch_warnings(record=True) as wrec:
                warnings.simplefilter("always")
                rc1 = carto_sync.main(["run", "--source", str(src), "--out", str(out1), "--fit-named", "--no-overlay"])
            self.assertEqual(rc1, 0)
            runtime_warns = [w for w in wrec if issubclass(w.category, RuntimeWarning)]
            self.assertEqual(runtime_warns, [])

            snap = json.loads((out1 / "snapshot.json").read_text(encoding="utf-8"))
            nc = snap["networkCenterline"]
            self.assertEqual(nc["totalFeatures"], 7)
            self.assertEqual(nc["objects"], {"Road": 5, "Pathway": 1, "Waterway": 1})
            # 2 connected 宣彤大道 + 1 distant 宣彤大道 + 1 roundabout (degenerate point skipped)
            self.assertEqual(nc["roadGroupCount"], 3)
            self.assertTrue(snap["layers"]["Route_Centerline"]["empty"])

            matches = json.loads((out1 / "matches.json").read_text(encoding="utf-8"))
            rb = next(m for m in matches["roadMatches"] if "环岛" in m["name"])
            self.assertEqual(rb["roadKind"], "roundabout")
            self.assertNotEqual(rb["bucket"], "high_candidate")

            # Block evidence should detect the S1 block with 1 zoning cell and 1 building (12 res, 2 emp)
            self.assertGreaterEqual(len(matches["blockEvidence"]), 1)
            top_be = matches["blockEvidence"][0]
            self.assertEqual(top_be["zoningCellCount"], 1)
            self.assertEqual(top_be["buildingCount"], 1)
            self.assertEqual(top_be["residentSum"], 12)
            self.assertEqual(top_be["employeeSum"], 2)

            # Reproducibility + --prev unchanged check
            rc2 = carto_sync.main(["run", "--source", str(src), "--out", str(out2), "--prev", str(out1), "--no-overlay"])
            self.assertEqual(rc2, 0)
            m2 = json.loads((out2 / "matches.json").read_text(encoding="utf-8"))
            self.assertTrue(m2["prevDiff"]["unchangedGeoJson"])
            self.assertEqual(matches["roadMatches"], m2["roadMatches"])

        self.assertEqual(before_hashes, _content_hashes(self.repo_root))

    def test_districts_scope_and_prev_diff_changes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            src1 = _make_fixture_carto(tmp_path / "src1", nested=False, extra_road=False)
            src2 = _make_fixture_carto(tmp_path / "src2", nested=False, extra_road=True)
            out1 = tmp_path / "out1"
            out2 = tmp_path / "out2"

            self.assertEqual(carto_sync.main(["run", "--source", str(src1), "--out", str(out1), "--no-overlay"]), 0)
            self.assertEqual(
                carto_sync.main([
                    "run",
                    "--source", str(src2),
                    "--out", str(out2),
                    "--districts", "S1",
                    "--prev", str(out1),
                    "--no-overlay",
                ]),
                0,
            )
            m2 = json.loads((out2 / "matches.json").read_text(encoding="utf-8"))
            self.assertEqual(m2["districtFilter"], ["S1"])
            self.assertFalse(m2["prevDiff"]["unchangedGeoJson"])
            self.assertIn("新增测试路", m2["prevDiff"]["addedRoadNames"])
            for rm in m2["roadMatches"]:
                self.assertIn("S1", rm["districts"])

    def test_shift_and_calibration_override(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            src = _make_fixture_carto(tmp_path / "src", nested=False)
            out = tmp_path / "out"
            cal_file = tmp_path / "cal.json"
            cal_file.write_text(
                json.dumps({"dx": 10.0, "dy": -5.0, "sx": 1.0, "sy": 1.0, "verified": False, "note": "test shift"}),
                encoding="utf-8",
            )
            rc = carto_sync.main([
                "run",
                "--source", str(src),
                "--out", str(out),
                "--calibration", str(cal_file),
                "--no-overlay",
            ])
            self.assertEqual(rc, 0)
            snap = json.loads((out / "snapshot.json").read_text(encoding="utf-8"))
            self.assertEqual(snap["transform"]["mode"], "calibration_offset_scale")
            reg = json.loads((out / "registration.json").read_text(encoding="utf-8"))
            self.assertFalse(reg["verified"])

    def test_error_handling_nonzero_exit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            self.assertNotEqual(carto_sync.main(["run", "--source", str(tmp_path / "missing"), "--out", str(tmp_path / "o1")]), 0)

            empty_src = tmp_path / "empty_src"
            empty_src.mkdir()
            _write_bom_json(empty_src / "宣彤_Route_Centerline.json", {"type": "FeatureCollection", "features": []})
            self.assertNotEqual(carto_sync.main(["run", "--source", str(empty_src), "--out", str(tmp_path / "o2")]), 0)

            bad_json = tmp_path / "bad_json"
            bad_json.mkdir()
            (bad_json / "宣彤_Network_Centerline.json").write_text("{broken", encoding="utf-8-sig")
            self.assertNotEqual(carto_sync.main(["run", "--source", str(bad_json), "--out", str(tmp_path / "o3")]), 0)

            bad_utf8 = tmp_path / "bad_utf8"
            bad_utf8.mkdir()
            (bad_utf8 / "宣彤_Network_Centerline.json").write_bytes(b"\xff\xfe\x00\x80")
            self.assertNotEqual(carto_sync.main(["run", "--source", str(bad_utf8), "--out", str(tmp_path / "o4")]), 0)


if __name__ == "__main__":
    unittest.main()
