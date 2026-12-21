"""Read building metadata from a local CS2 installation (Unity 2022, file format 22).

Only semantic identifiers, short display names and derived dimensions are retained.
No models, textures, descriptions or serialized objects are redistributed.
"""
import argparse
import json
import mmap
import struct
import zipfile
from collections import Counter
from io import BytesIO
from pathlib import Path

BUILDING = "BuildingPrefab"
EXTENSION = "BuildingExtensionPrefab"
ROLES = ("SignatureBuilding", "School", "Hospital", "FireStation", "PoliceStation",
         "TransportStation", "TransportDepot", "CargoTransportStation", "ParkingFacility",
         "GarbageFacility", "PowerPlant", "WaterPumpingStation", "SewageOutlet",
         "TelecomFacility", "PostFacility", "Park", "ExtractorFacility", "Attraction",
         "CityServiceBuilding", "SpawnableBuilding", "PlaceableZonedBuilding",
         "ServiceUpgrade", "PlaceholderBuilding", "PlaceholderObject")


def objects(path, wanted):
    """Unity serialized files with stripped type trees, local object IDs only."""
    with path.open("rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as data:
        if struct.unpack_from(">I", data, 8)[0] != 22 or data[16] != 0:
            raise ValueError("Unsupported Unity format: " + path.name)
        base = struct.unpack_from(">Q", data, 32)[0]
        pos = data.find(b"\0", 48, 100) + 5
        if pos < 53 or data[pos] or not data[48:53] == b"2022.":
            raise ValueError("Unsupported type tree or Unity version")
        count = struct.unpack_from("<I", data, pos+1)[0]
        pos += 5
        types = []
        for _ in range(count):
            kind = struct.unpack_from("<i", data, pos)[0]
            types.append(kind)
            pos += 23 + (16 if kind == 114 else 0)
        count = struct.unpack_from("<I", data, pos)[0]
        pos += 4
        for _ in range(count):
            pos = (pos + 3) & ~3
            pid, offset, size, index = struct.unpack_from("<QQII", data, pos)
            pos += 24
            if index >= len(types) or base + offset + size > len(data):
                raise ValueError("Invalid Unity asset directory")
            if types[index] == wanted:
                yield pid, data[base+offset:base+offset+size]


def short_name(blob, pos):
    length = struct.unpack_from("<I", blob, pos)[0]
    end = pos + 4 + length
    if end > len(blob):
        raise ValueError("Invalid serialized name")
    return blob[pos+4:end].decode("utf-8"), (end + 3) & ~3


def loc_string(stream):
    size = 0
    for i in range(5):
        byte = stream.read(1)[0]
        size |= (byte & 127) << (7*i)
        if byte < 128:
            return stream.read(size).decode("utf-8")
    raise ValueError("Invalid localization string")


def localized_names(path):
    with zipfile.ZipFile(path) as archive:
        stream = BytesIO(archive.read("zh-HANS.loc"))
    stream.read(2)
    for _ in range(3):
        loc_string(stream)
    names = {}
    for _ in range(int.from_bytes(stream.read(4), "little")):
        key, value = loc_string(stream), loc_string(stream)
        if key.startswith("Assets.NAME[") and key.endswith("]"):
            names[key[12:-1]] = value
    return names


def extract(root):
    scripts = {pid: short_name(b, 0)[0] for pid, b in objects(root/"globalgamemanagers.assets", 115)}
    locale = localized_names(root/"Content/Game/Locale.cok")
    for path in sorted((root/"Content").glob("*/Locale.cok")):
        if path.parent.name == "Game" or not zipfile.is_zipfile(path):
            continue
        with zipfile.ZipFile(path) as archive:
            if "zh-HANS.loc" not in archive.namelist():
                continue
        for key, label in localized_names(path).items():
            locale.setdefault(key, label)
    types, requirements, buildings, spawn = {}, {}, [], {}
    for pid, b in objects(root/"resources.assets", 114):
        script = struct.unpack_from("<q", b, 20)[0]
        kind = scripts.get(script)
        name, pos = short_name(b, 28)
        types[pid] = (kind, name)
        if kind == "SpawnableBuilding":
            spawn[pid] = struct.unpack_from("<q", b, len(b)-16)[0]
        if kind == "ContentPrerequisite":
            requirements[pid] = struct.unpack_from("<q", b, len(b)-8)[0]
        if kind not in (BUILDING, EXTENSION):
            continue
        n = struct.unpack_from("<I", b, pos+12)[0]
        if pos + 16 + 12*n > len(b):
            raise ValueError("Invalid component count for " + name)
        refs = [struct.unpack_from("<q", b, pos+20+12*i)[0] for i in range(n)]
        width, depth = (struct.unpack_from("<ii", b, len(b)-8)
                        if kind == BUILDING else (None, None))
        if kind == BUILDING and not (0 < width <= 512 and 0 < depth <= 512):
            raise ValueError("Unexpected lot dimensions: " + name)
        buildings.append((pid, kind, name, refs, width, depth))

    rows = []
    for pid, kind, name, refs, w, d in buildings:
        components = {types[r][0] for r in refs if r}
        packs = {types[requirements[r]][1] for r in refs if r in requirements and requirements[r]}
        roles = [s for s in ROLES if s in components]
        category = "Extension" if kind == EXTENSION else next(iter(roles), "Building")
        zone = next((types[spawn[r]][1] for r in refs if r in spawn and
                     types.get(spawn[r], (None,))[0] == "ZonePrefab"), None)
        rows.append(dict(zone=zone, id="core:"+kind+":"+name, name=name, nameZh=locale.get(name),
                         category=category, roles=roles, prefabType=kind,
                         pack="+".join(sorted(packs)) or "Game", widthCells=w, depthCells=d,
                         status="reference", source="Cities2_Data/resources.assets#"+str(pid)))
    if len({r["id"] for r in rows}) != len(rows):
        raise ValueError("Duplicate core identifiers")
    by_name = {r["name"]: (r["widthCells"], r["depthCells"]) for r in rows}
    for name, dims in {"Hospital01": (23, 10), "ElementarySchool01": (18, 8),
                       "TrainStation01": (25, 14)}.items():
        if by_name.get(name) != dims:
            raise ValueError("Review lot layout for this game version: " + name)
    return sorted(rows, key=lambda row: row["id"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path, help="Cities2_Data directory")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    rows = extract(args.data)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text("[\n" + ",\n".join(json.dumps(r, ensure_ascii=False) for r in rows)
                        + "\n]\n", encoding="utf8")
    print(len(rows), "records", sum(bool(r["nameZh"]) for r in rows), "localized")
    print(Counter(r["pack"] for r in rows))
