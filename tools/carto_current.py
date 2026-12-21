"""Publish a reviewed Carto export as a read-only map observation.

The scope follows the review run: an all-district review publishes the whole
city snapshot, while a district-filtered review keeps the old S1-only receipt.
"""
import argparse
import json
from pathlib import Path
import sys

from shapely.affinity import affine_transform
from shapely.geometry import box, shape, mapping

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / ".agents/skills/carto-sync/scripts"))
import carto_sync as cs


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def publish(source, review):
    if not read(review / "registration.json").get("verified"):
        raise ValueError("Verify Carto registration before publishing")
    inputs = {}
    snap = cs.build_snapshot(source, ROOT, include_segments=True, study_inputs=inputs)
    # Do not silently publish another export or a differently registered map.
    ref = read(review / "snapshot.json")
    hashes = {row["layer"]: row["sha256"] for row in snap["inventory"]}
    if (hashes != {row["layer"]: row["sha256"] for row in ref["inventory"]}
            or snap["transform"] != ref["transform"]):
        raise ValueError("Carto export/registration differs from the reviewed snapshot")
    t = inputs["transform"]
    matches = read(review / "matches.json")
    district_filter = matches.get("districtFilter")
    if district_filter:
        if district_filter != ["S1"]:
            raise ValueError("carto_current publishes only the S1 receipt or the all-district snapshot")
        scope = "S1"
        area = inputs["district"]
    else:
        scope = "ALL"
        area = box(*snap["transform"]["playableRect"])
    roads = cs.compare_roads(snap, scope, area)
    if not roads["features"]:
        raise ValueError(f"No {scope} roads")

    def layer(key):
        for f in inputs["layers"][key]["features"]:
            if f.get("geometry"):
                g = affine_transform(shape(f["geometry"]), [t.a,t.b,t.c,t.d,t.tx,t.ty])
                if not g.is_empty and area.covers(g.centroid):
                    yield g, f["properties"]

    buildings = []
    for g, props in layer("Building_Boundary"):
        buildings.append(dict(use=props.get("Zoning"), name=props.get("Asset") or props.get("Name"),
                              street=props.get("Address_Street"), geometry=mapping(g)))
    # Group contiguous drawing commands by zoning asset. Keep the individual grid
    # outlines, including vacant lots. Rounding is below one centimetre on this map.
    zoning = {}
    if "Zoning_Boundary" in inputs["layers"]:
        for g, props in layer("Zoning_Boundary"):
            key = (props.get("Zoning"), props.get("Asset") or props.get("Name"))
            row = zoning.setdefault(key, dict(use=key[0], name=key[1], rings=[], cells=0))
            row["cells"] += 1
            for polygon in getattr(g, "geoms", [g]):
                for ring in [polygon.exterior, *polygon.interiors]:
                    row["rings"].append([[round(x, 3), round(y, 3)] for x,y in list(ring.coords)[:-1]])
    sites = [dict(name=p.get("Name"), category=p.get("Category"), at=list(g.centroid.coords[0]))
             for g, p in layer("POI_Location") if p.get("Category") not in cs.UTILITY_POI_CATEGORIES]
    if not buildings:
        raise ValueError(f"No {scope} building footprints")
    meta = read(ROOT / "content/map.json")
    data = dict(mapId=meta["mapId"], masterHash=meta["masterHash"], hashes=hashes, scope=scope,
                roads=roads, buildings=buildings, sites=sites, zoning=list(zoning.values()))
    dest = ROOT / "data/carto-current.json"
    temp = dest.with_suffix(".tmp")
    temp.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False), encoding="utf8")
    temp.replace(dest)
    print(roads["exported"], len(roads["features"]), len(buildings), len(sites), sum(row["cells"] for row in zoning.values()))

    # Re-derive the snapshot ↔ planning link table for the unified phase scene.
    sys.path.insert(0, str(ROOT / "tools"))
    import carto_links

    links = carto_links.build_links(data, read(ROOT / "content" / "traffic.json"),
                                    read(ROOT / "content" / "zoning.facilities.json"))
    (ROOT / "data" / "carto-links.json").write_text(
        json.dumps(links, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n", encoding="utf8")
    print("[carto-links]", links["stats"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--review", type=Path, required=True)
    parser.add_argument("--source", type=Path, default=cs.default_carto_source())
    args = parser.parse_args()
    publish(args.source, args.review)
