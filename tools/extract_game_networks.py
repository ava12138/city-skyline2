#!/usr/bin/env python3
"""Extract CS2 road / pathway / track prefab metadata from the local game install.

Reads (read-only) Cities2_Data/resources.assets (Unity 2022 serialized file, format 22),
globalgamemanagers.assets (MonoScript class names) and the official zh-HANS localization.
Writes networks.json, lanes.json and networks-report.json next to this script's data dir.

Scope:
  * RoadPrefab (roads, 109), PathwayPrefab (walk/bike paths, 56), TrackPrefab (rail/tram/subway, 24)
  * the default (state 0, straight, at-grade) cross-section: section names, widths, invert/median flags
  * the lane prefabs (CarLane / PedestrianLane / ParkingLane / TrackLane / UtilityLane)
  * Bridge components (segment length, hanging, elevation on water, fixed segments ...)

The blob is a stripped-type-tree Unity MonoBehaviour. Field order comes from Game.dll
(Colossal.Mono.Cecil dump); layout is inferred and asserted: every parsed blob must be
consumed exactly. No game models/textures/descriptions are copied.
"""
from __future__ import annotations

import argparse
import collections
import hashlib
import json
import struct
import sys
import zipfile
from io import BytesIO
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
DEFAULT_DATA_ROOT = Path(
    "E:/SteamLibrary/steamapps/common/Cities Skylines II/Cities2_Data")
DEFAULT_OUT = ROOT / "data" / "cs2-assets"

# ---------------------------------------------------------------------------
# Enum labels, in the exact Game.dll order (dumped with Mono.Cecil from the
# local Game.dll 1.7.0f1).  Kept here so the extractor needs no DLL/decompiler.
# ---------------------------------------------------------------------------
NET_PIECE_REQUIREMENTS = [
    "Node", "Intersection", "DeadEnd", "Crosswalk", "BusStop", "Median", "TrainStop",
    "OppositeTrainStop", "Inverted", "TaxiStand", "LevelCrossing", "Elevated", "Tunnel",
    "Raised", "Lowered", "LowTransition", "HighTransition", "WideMedian", "TramTrack",
    "TramStop", "OppositeTramTrack", "OppositeTramStop", "MedianBreak", "ShipStop",
    "Sidewalk", "Edge", "SubwayStop", "OppositeSubwayStop", "MiddlePlatform", "Underground",
    "Roundabout", "OppositeSidewalk", "SoundBarrier", "Overhead", "TrafficLights",
    "PublicTransportLane", "OppositePublicTransportLane", "Spillway", "MiddleGrass",
    "MiddleTrees", "WideSidewalk", "SideGrass", "SideTrees", "OppositeGrass", "OppositeTrees",
    "Opening", "Front", "Back", "Flipped", "RemoveTrafficLights", "AllWayStop", "Pavement",
    "Gravel", "Tiles", "ForbidLeftTurn", "ForbidRightTurn", "OppositeWideSidewalk",
    "OppositeForbidLeftTurn", "OppositeForbidRightTurn", "OppositeSoundBarrier", "SidePlatform",
    "AddCrosswalk", "RemoveCrosswalk", "Lighting", "OppositeBusStop", "OppositeTaxiStand",
    "OppositeRaised", "OppositeLowered", "OppositeLowTransition", "OppositeHighTransition",
    "OppositeShipStop", "OppositePlatform", "OppositeAddCrosswalk", "OppositeRemoveCrosswalk",
    "Inside", "ForbidStraight", "OppositeForbidStraight", "Hidden", "ParkingSpaces",
    "OppositeParkingSpaces", "FixedNodeSize", "HalfLength", "AbruptEnd", "OppositeAbruptEnd",
    "AttachmentTrack", "EnterGate", "ExitGate", "StyleBreak", "FerryStop", "StraightNodeEnd",
    "BicycleLane", "OppositeBicycleLane", "ForbidBicycles", "OppositeForbidBicycles",
    "ToggleZones", "Fence", "OppositeFence",
]
ROAD_TYPES = ["Car", "Watercraft", "Helicopter", "Airplane", "Bicycle"]
TRACK_TYPES = ["Train", "Tram", "Subway"]
INVERT_MODES = ["InvertLefthandTraffic", "FlipLefthandTraffic", "InvertRighthandTraffic",
                "FlipRighthandTraffic", "KeepOriginal"]
SIZE_CLASSES = ["Small", "Medium", "Large", "Undefined"]
BRIDGE_WATER_FLOW = ["Any", "Left", "Right"]
BRIDGE_BUILD_STYLE = ["Elevated", "Raised", "Quay"]
HIDDEN_LAYER_BITS = [(1, "Surface"), (2, "Bottom"), (4, "Top"), (8, "Side")]
LANE_COMPONENT_KIND = {
    "CarLane": "car", "TrackLane": "track", "PedestrianLane": "pedestrian",
    "ParkingLane": "parking", "UtilityLane": "utility",
}
KINDS = {"RoadPrefab": "road", "PathwayPrefab": "pathway", "TrackPrefab": "track"}


def bits_to_names(mask, names):
    return [names[i] for i in range(len(names)) if mask & (1 << i)]


def hidden_layers(mask):
    return [name for bit, name in HIDDEN_LAYER_BITS if mask & bit]


# ---------------------------------------------------------------------------
# Unity serialized file reader (identical envelope to extract_game_buildings.py).
# ---------------------------------------------------------------------------
def _objects(path, wanted):
    """Yield (path_id, blob) for serialized objects of one class index."""
    import mmap

    with path.open("rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as data:
        if struct.unpack_from(">I", data, 8)[0] != 22 or data[16] != 0:
            raise ValueError("Unsupported Unity format: " + path.name)
        base = struct.unpack_from(">Q", data, 32)[0]
        pos = data.find(b"\0", 48, 100) + 5
        if pos < 53 or data[pos] or data[48:53] != b"2022.":
            raise ValueError("Unsupported type tree or Unity version")
        count = struct.unpack_from("<I", data, pos + 1)[0]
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
                yield pid, data[base + offset:base + offset + size]


def _short_name(blob, pos):
    length = struct.unpack_from("<I", blob, pos)[0]
    end = pos + 4 + length
    if end > len(blob):
        raise ValueError("Invalid serialized name")
    return blob[pos + 4:end].decode("utf-8"), (end + 3) & ~3


def _loc_string(stream):
    size = 0
    for i in range(5):
        byte = stream.read(1)[0]
        size |= (byte & 127) << (7 * i)
        if byte < 128:
            return stream.read(size).decode("utf-8")
    raise ValueError("Invalid localization string")


def _localized_names(path):
    with zipfile.ZipFile(path) as archive:
        stream = BytesIO(archive.read("zh-HANS.loc"))
    stream.read(2)
    for _ in range(3):
        _loc_string(stream)
    names = {}
    for _ in range(int.from_bytes(stream.read(4), "little")):
        key, value = _loc_string(stream), _loc_string(stream)
        if key.startswith("Assets.NAME[") and key.endswith("]"):
            names[key[12:-1]] = value
    return names


class AssetData:
    """All MonoBehaviour objects of resources.assets keyed by path id."""

    def __init__(self, data_root: Path):
        self.data_root = Path(data_root)
        self.scripts = {pid: _short_name(b, 0)[0]
                        for pid, b in _objects(self.data_root / "globalgamemanagers.assets", 115)}
        self.objects = {}            # pid -> (class name, name, blob, pos_after_name)
        for pid, blob in _objects(self.data_root / "resources.assets", 114):
            script = struct.unpack_from("<q", blob, 20)[0]
            kind = self.scripts.get(script)
            try:
                name, pos = _short_name(blob, 28)
            except Exception:
                name, pos = "", 0
            self.objects[pid] = (kind, name, blob, pos)
        self.locale = _localized_names(self.data_root / "Content" / "Game" / "Locale.cok")
        for loc in sorted((self.data_root / "Content").glob("*/Locale.cok")):
            if loc.parent.name == "Game" or not zipfile.is_zipfile(loc):
                continue
            try:
                for key, label in _localized_names(loc).items():
                    self.locale.setdefault(key, label)
            except Exception:
                pass

    def name_of(self, pid):
        return self.objects.get(pid, (None, None))[1] if pid else None

    def class_of(self, pid):
        return self.objects.get(pid, (None, None))[0] if pid else None

    def comps(self, pid):
        """ComponentBase references in a PrefabBase: PPtr[count] after an 8-byte header."""
        kind, name, blob, pos = self.objects[pid]
        n = struct.unpack_from("<I", blob, pos + 12)[0]
        out = []
        for i in range(n):
            out.append(struct.unpack_from("<q", blob, pos + 20 + 12 * i)[0])
        return out

    def component_of(self, pid, kind):
        for c in self.comps(pid):
            if self.class_of(c) == kind:
                return c
        return None


# ---------------------------------------------------------------------------
# Small sequential reader for the stripped MonoBehaviour payloads.
# PPtr = int32 fileID + int64 pathID (12 bytes).
# ---------------------------------------------------------------------------
class Rd:
    __slots__ = ("b", "o")

    def __init__(self, blob, off=0):
        self.b = blob
        self.o = off

    def i(self):
        v = struct.unpack_from("<i", self.b, self.o)[0]
        self.o += 4
        return v

    def u32(self):
        v = struct.unpack_from("<I", self.b, self.o)[0]
        self.o += 4
        return v

    def f(self):
        v = struct.unpack_from("<f", self.b, self.o)[0]
        self.o += 4
        return v

    def f3(self):
        v = list(struct.unpack_from("<3f", self.b, self.o))
        self.o += 12
        return v

    def pp(self):
        self.o += 4                      # fileID
        v = struct.unpack_from("<q", self.b, self.o)[0]
        self.o += 8
        return v

    def req(self):
        n = self.i()
        out = set(struct.unpack_from("<%di" % n, self.b, self.o)) if n else set()
        self.o += 4 * n
        return out

    def req3(self):
        return (self.req(), self.req(), self.req())


def req_names(s):
    return [NET_PIECE_REQUIREMENTS[i] if 0 <= i < len(NET_PIECE_REQUIREMENTS) else str(i)
            for i in sorted(s)]


def req_match(req, state):
    """Game.Prefabs.NetCompositionHelpers.TestSectionFlags at a given state bit set."""
    allr, anyr, noner = req
    if not allr <= state:
        return False
    if noner & state:
        return False
    if anyr and not (anyr & state):
        return False
    return True


# ---------------------------------------------------------------------------
# Geometry: NetGeometryPrefab fields then the concrete prefab's own fields.
# ---------------------------------------------------------------------------
def parse_geometry(ad, pid):
    kind, name, blob, pos = ad.objects[pid]
    rd = Rd(blob, pos + 16 + 12 * struct.unpack_from("<I", blob, pos + 12)[0])
    # ^ after components; equivalent to reading count at pos+12 then 12-byte refs
    sections = []
    for _ in range(rd.i()):
        spid = rd.pp()
        r = rd.req3()
        hidden = rd.i()
        invert, flip, median, half = rd.i(), rd.i(), rd.i(), rd.i()
        off = rd.f3()
        sections.append(dict(pid=spid, req=r, hidden=hidden, invert=bool(invert),
                             flip=bool(flip), median=bool(median), halfLength=bool(half),
                             offset=off))
    edge_states = []
    for _ in range(rd.i()):
        edge_states.append(rd.req3() + (rd.req(),))
    node_states = []
    for _ in range(rd.i()):
        r = rd.req3() + (rd.req(),)
        match = rd.i()
        node_states.append(r + (match,))
    geom = dict(sections=sections, edgeStates=edge_states, nodeStates=node_states,
                maxSlopeSteepness=rd.f(), aggregateType=rd.pp(), styleType=rd.pp(),
                invertMode=rd.i())
    if kind == "RoadPrefab":
        geom.update(roadType=rd.i(), speedLimit=rd.f(), zoneBlock=rd.pp(),
                    trafficLights=bool(rd.i()), highwayRules=bool(rd.i()))
    elif kind == "PathwayPrefab":
        geom.update(speedLimit=rd.f())
    elif kind == "TrackPrefab":
        geom.update(trackType=rd.i(), speedLimit=rd.f())
    if rd.o != len(blob):
        raise ValueError("Unexpected %s layout: consumed %d of %d (%s)" % (kind, rd.o, len(blob), name))
    return geom


class Geometry:
    """State-0 (default straight, at-grade) evaluation helpers + caches."""

    def __init__(self, ad: AssetData):
        self.ad = ad
        self._sec_cache = {}
        self._piece_cache = {}
        self._lane_cache = {}

    def section(self, sid):
        if sid in self._sec_cache:
            return self._sec_cache[sid]
        kind, name, blob, pos = self.ad.objects[sid]
        rd = Rd(blob, pos + 16 + 12 * struct.unpack_from("<I", blob, pos + 12)[0])
        subs = []
        for _ in range(rd.i()):
            spid = rd.pp()
            subs.append(dict(pid=spid, req=rd.req3()))
        pieces = []
        for _ in range(rd.i()):
            ppid = rd.pp()
            r = rd.req3()
            off = rd.f3()
            pieces.append(dict(pid=ppid, req=r, offset=off))
        if rd.o != len(blob):
            raise ValueError("Unexpected NetSectionPrefab layout: %s %d/%d" % (name, rd.o, len(blob)))
        out = dict(name=name, subsections=subs, pieces=pieces)
        self._sec_cache[sid] = out
        return out

    def piece(self, ppid):
        """NetPiecePrefab: the last 48 bytes are the NetPiecePrefab fields."""
        if ppid in self._piece_cache:
            return self._piece_cache[ppid]
        kind, name, blob, pos = self.ad.objects[ppid]
        # m_Layer, m_Width, m_Length, m_HeightRange (min,max), m_WidthOffset,
        # m_NodeOffset, m_SideConnectionOffset, m_SurfaceHeights (float4)
        (layer, width, length, hmin, hmax, woff, noff, soff, sh0, sh1, sh2, sh3) = (
            struct.unpack_from("<ifff4f4f", blob, len(blob) - 48))
        out = dict(name=name, layer=layer, widthM=width, lengthM=length,
                   heightRange=[hmin, hmax], widthOffset=woff, nodeOffset=noff,
                   sideConnectionOffset=soff,
                   surfaceHeights=[sh0, sh1, sh2, sh3])
        self._piece_cache[ppid] = out
        return out

    def piece_lanes(self, ppid):
        """NetPieceLanes.m_Lanes: NetLaneInfo { PPtr lane; float3 position; bool findAnchor }."""
        c = self.ad.component_of(ppid, "NetPieceLanes")
        if not c:
            return []
        kind, name, blob, pos = self.ad.objects[c]
        rd = Rd(blob, pos + 4)            # ComponentBase.active
        out = []
        for _ in range(rd.i()):
            lane = rd.pp()
            off = rd.f3()
            anchor = rd.i()
            out.append(dict(pid=lane, offset=off, findAnchor=bool(anchor)))
        if rd.o != len(blob):
            raise ValueError("Unexpected NetPieceLanes layout %s %d/%d" % (name, rd.o, len(blob)))
        return out

    def lane(self, lpid):
        if lpid in self._lane_cache:
            return self._lane_cache[lpid]
        out = parse_lane(self.ad, lpid)
        self._lane_cache[lpid] = out
        return out


# ---------------------------------------------------------------------------
# Lane prefabs (NetLanePrefab / NetLaneGeometryPrefab + ComponentBase payloads)
# ---------------------------------------------------------------------------
def parse_car_lane(blob, pos):
    rd = Rd(blob, pos + 4)                   # active
    not_track = rd.pp(); not_bus = rd.pp()
    road_type = rd.i(); max_size = rd.i(); restricted = rd.i(); width = rd.f()
    starting = rd.i(); ending = rd.i(); twoway = rd.i(); bus = rd.i()
    if rd.o != len(blob):
        raise ValueError("CarLane layout mismatch %d/%d" % (rd.o, len(blob)))
    return dict(widthM=width, roadTypeMask=road_type,
                roadTypes=bits_to_names(road_type, ROAD_TYPES), maxSize=SIZE_CLASSES[max_size]
                if 0 <= max_size < 4 else str(max_size),
                restrictedCarTypesMask=restricted, restrictedCarTypes=bits_to_names(restricted, [
                    "PersonalCar", "Taxi", "PublicTransport", "WorkCar", "DeliveryTruck",
                    "Maintenance", "Ambulance", "Hearse", "GarbageTruck", "FireTruck",
                    "Police", "PostVan"]),
                startingLane=bool(starting), endingLane=bool(ending), twoway=bool(twoway),
                busLane=bool(bus), notTrackLane=not_track, notBusLane=not_bus)


def parse_track_lane(blob, pos):
    rd = Rd(blob, pos + 4)
    fallback = rd.pp(); end_object = rd.pp()
    tt = rd.i(); width = rd.f(); curviness = rd.f(); twoway = rd.i()
    if rd.o != len(blob):
        raise ValueError("TrackLane layout mismatch %d/%d" % (rd.o, len(blob)))
    return dict(trackTypeMask=tt, trackTypes=bits_to_names(tt, TRACK_TYPES), widthM=width,
                maxCurviness=curviness, twoway=bool(twoway), fallbackLane=fallback,
                endObject=end_object)


def parse_pedestrian_lane(blob, pos):
    rd = Rd(blob, pos + 4)
    not_walk = rd.pp(); width = rd.f(); on_water = rd.i()
    n = rd.i()
    acts = list(struct.unpack_from("<%di" % n, blob, rd.o)) if n else []
    rd.o += 4 * n
    if rd.o != len(blob):
        raise ValueError("PedestrianLane layout mismatch %d/%d" % (rd.o, len(blob)))
    return dict(widthM=width, onWater=bool(on_water), activities=acts,
                notWalkLane=not_walk)


def parse_parking_lane(blob, pos):
    rd = Rd(blob, pos + 4)
    road_type = rd.i(); sx = rd.f(); sy = rd.f(); angle = rd.f(); special = rd.i()
    if rd.o != len(blob):
        raise ValueError("ParkingLane layout mismatch %d/%d" % (rd.o, len(blob)))
    return dict(roadTypeMask=road_type, roadTypes=bits_to_names(road_type, ROAD_TYPES),
                slotSize=[sx, sy], slotAngle=angle, specialVehicles=bool(special))


def parse_utility_lane(blob, pos):
    rd = Rd(blob, pos + 4)
    ut = rd.i(); lc1 = rd.pp(); lc2 = rd.pp(); node = rd.pp()
    width = rd.f(); cap = rd.f(); hanging = rd.f(); underground = rd.i()
    if rd.o != len(blob):
        raise ValueError("UtilityLane layout mismatch %d/%d" % (rd.o, len(blob)))
    return dict(utilityTypeMask=ut, widthM=width, visualCapacity=cap, hanging=hanging,
                underground=bool(underground), localConnectionLane=lc1,
                localConnectionLane2=lc2, nodeObject=node)


LANE_PARSERS = {
    "CarLane": parse_car_lane, "TrackLane": parse_track_lane,
    "PedestrianLane": parse_pedestrian_lane, "ParkingLane": parse_parking_lane,
    "UtilityLane": parse_utility_lane,
}


def lane_kinds(parsed):
    """Semantic lane roles.

    CarLane carries a RoadTypes bitmask: a shared car lane has Car|Bicycle, a
    dedicated bike lane has only Bicycle.  Count those separately.
    """
    kinds = []
    car = parsed.get("CarLane")
    if car is not None:
        rt = set(car.get("roadTypes", []))
        if "Car" in rt:
            kinds.append("car")
        if "Bicycle" in rt:
            kinds.append("bicycle")
        if "Car" not in rt and "Bicycle" not in rt:
            kinds.append("car")
    if "TrackLane" in parsed:
        kinds.append("track")
    if "PedestrianLane" in parsed:
        kinds.append("pedestrian")
    if "ParkingLane" in parsed:
        kinds.append("parking")
    if "UtilityLane" in parsed:
        kinds.append("utility")
    return sorted(kinds) or ["other"]


def parse_lane(ad: AssetData, lpid):
    kind, name, blob, pos = ad.objects[lpid]
    comps = ad.comps(lpid)
    parsed = {}
    for c in comps:
        ck = ad.class_of(c)
        if ck in LANE_PARSERS:
            cb = ad.objects[c][2]; cp = ad.objects[c][3]
            parsed[ck] = LANE_PARSERS[ck](cb, cp)
    row = dict(id="core:%s:%s" % (kind, name), name=name,
               prefabType=kind, classes=sorted(parsed.keys()), kinds=lane_kinds(parsed))
    row["components"] = parsed
    return row


# ---------------------------------------------------------------------------
# Other prefab components worth recording
# ---------------------------------------------------------------------------
def parse_bridge(ad, cid):
    kind, name, blob, pos = ad.objects[cid]
    rd = Rd(blob, pos + 4)                              # active
    seg = rd.f(); hanging = rd.f(); elev = rd.f()
    can_curve = rd.i(); minimal = rd.i(); water = rd.i(); style = rd.i()
    n = rd.i()
    fixed = []
    for _ in range(n):
        a, b = rd.i(), rd.i()                           # int2 m_CountRange
        length = rd.f(); cc = rd.i()
        sset = rd.req(); sunset = rd.req()
        fixed.append(dict(countRange=[a, b], lengthM=length, canCurve=bool(cc),
                          setState=req_names(sset), unsetState=req_names(sunset)))
    if rd.o != len(blob):
        raise ValueError("Bridge layout mismatch %d/%d" % (rd.o, len(blob)))
    return dict(segmentLengthM=seg, hanging=hanging, elevationOnWaterM=elev,
                canCurve=bool(can_curve), allowMinimalLength=bool(minimal),
                waterFlow=BRIDGE_WATER_FLOW[water] if 0 <= water < 3 else str(water),
                buildStyle=BRIDGE_BUILD_STYLE[style] if 0 <= style < 3 else str(style),
                fixedSegments=fixed)


def parse_net_pollution(ad, cid):
    kind, name, blob, pos = ad.objects[cid]
    rd = Rd(blob, pos + 4)
    noise = rd.f(); air = rd.f()
    if rd.o != len(blob):
        raise ValueError("NetPollution layout mismatch %d/%d" % (rd.o, len(blob)))
    return dict(noisePollutionFactor=noise, airPollutionFactor=air)


def parse_placeable_net(ad, cid):
    kind, name, blob, pos = ad.objects[cid]
    rd = Rd(blob, pos + 4)
    lo = rd.f(); hi = rd.f()
    parallel = rd.i(); mirror = rd.i(); dis_zone = rd.i()
    underground = rd.pp(); xp = rd.i()
    if rd.o != len(blob):
        raise ValueError("PlaceableNet layout mismatch %d/%d" % (rd.o, len(blob)))
    return dict(elevationRangeM=[lo, hi], allowParallel=bool(parallel),
                allowMirror=bool(mirror), disableZoneOverlay=bool(dis_zone),
                undergroundPrefab=underground, xpReward=xp)


# ---------------------------------------------------------------------------
# State-0 cross-section evaluation
# ---------------------------------------------------------------------------
def evaluate_state0(geo: Geometry, ad: AssetData, pid):
    """Evaluate the default straight at-grade composition (all state flags false).

    TestSectionFlags: ((all|none) & state) == all; any empty or any & state != 0.
    At state 0 this leaves sections whose requireAll/requireAny are empty.
    """
    g = parse_geometry(ad, pid)
    state = frozenset()
    active = []
    for sec in g["sections"]:
        if not req_match(sec["req"], state):
            continue
        s = geo.section(sec["pid"])
        spieces = []
        for pinfo in s["pieces"]:
            if req_match(pinfo["req"], state):
                spieces.append(pinfo)
        ssubs = []
        for sinfo in s["subsections"]:
            if req_match(sinfo["req"], state):
                ssubs.append(sinfo)
        active.append(dict(sec=sec, secobj=s, pieces=spieces, subs=ssubs))
    return g, active


def lane_twoway(lane):
    """CarLane.m_Twoway / TrackLane.m_Twoway: the lane itself carries both directions."""
    comps = lane.get("components", {})
    for key in ("CarLane", "TrackLane"):
        if key in comps:
            return bool(comps[key].get("twoway"))
    return False


def summarise(geo: Geometry, ad: AssetData, pid, kind):
    g, active = evaluate_state0(geo, ad, pid)
    width = 0.0
    lane_counts = collections.Counter()
    car_dir = collections.Counter()
    move_dir = collections.Counter()
    car_twoway = 0
    move_twoway = 0
    bicycle_access_car_lanes = 0
    active_sections = []
    for a in active:
        sec = a["sec"]; s = a["secobj"]
        sw = 0.0
        pieces_out = []
        for pinfo in a["pieces"]:
            p = geo.piece(pinfo["pid"])
            sw += p["widthM"]
            lanes = geo.piece_lanes(pinfo["pid"])
            ln_out = []
            for li in lanes:
                lane = geo.lane(li["pid"])
                kinds = lane["kinds"]
                for k in kinds:
                    lane_counts[k] += 1
                tw = lane_twoway(lane)
                if "car" in kinds:
                    if tw:
                        car_twoway += 1
                    else:
                        car_dir["inverted" if sec["invert"] else "normal"] += 1
                if "car" in kinds and "bicycle" in kinds:
                    bicycle_access_car_lanes += 1
                if any(k in kinds for k in ("car", "bicycle", "track")):
                    if tw:
                        move_twoway += 1
                    else:
                        move_dir["inverted" if sec["invert"] else "normal"] += 1
                ln_out.append({"lane": lane["name"], "id": lane["id"], "kinds": kinds,
                               "offset": [round(v, 4) for v in li["offset"]]})
            pieces_out.append({"name": p["name"], "widthM": p["widthM"],
                               "lengthM": p["lengthM"], "lanes": ln_out})
        # state-0 matching subsections are rare but count them when they match
        for sinfo in a["subs"]:
            ss = geo.section(sinfo["pid"])
            for pinfo in ss["pieces"]:
                if req_match(pinfo["req"], frozenset()):
                    sw += geo.piece(pinfo["pid"])["widthM"]
        width += sw
        active_sections.append({
            "sectionId": "core:NetSectionPrefab:" + s["name"],
            "section": s["name"], "widthM": round(sw, 4),
            "invert": sec["invert"], "flip": sec["flip"], "median": sec["median"],
            "halfLength": sec["halfLength"], "hiddenLayers": hidden_layers(sec["hidden"]),
            "offset": [round(x, 4) for x in sec["offset"]],
            "states": {"all": req_names(sec["req"][0]), "any": req_names(sec["req"][1]),
                       "none": req_names(sec["req"][2])},
            "pieces": pieces_out,
        })

    total_car = car_dir["normal"] + car_dir["inverted"] + car_twoway
    move_total = move_dir["normal"] + move_dir["inverted"] + move_twoway
    oneway = None
    if move_total:
        oneway = (move_twoway == 0 and
                  ((move_dir["normal"] == 0) != (move_dir["inverted"] == 0)))
    row = {
        "id": "core:%s:%s" % (kind, ad.objects[pid][1]),
        "name": ad.objects[pid][1],
        "kind": KINDS[kind],
        "prefabType": kind,
        "pack": "Game",
        "status": "verified",
        "source": "Cities2_Data/resources.assets#" + str(pid),
        "widthM": round(width, 4),
        "laneCounts": {"car": lane_counts["car"], "bicycle": lane_counts["bicycle"],
                       "pedestrian": lane_counts["pedestrian"],
                       "parking": lane_counts["parking"], "track": lane_counts["track"],
                       "utility": lane_counts["utility"]},
        "bicycleAccessCarLanes": bicycle_access_car_lanes,
        "carLanes": {"normal": car_dir["normal"], "inverted": car_dir["inverted"],
                     "twoway": car_twoway, "total": total_car},
        "directionalLanes": {"normal": move_dir["normal"], "inverted": move_dir["inverted"],
                             "twoway": move_twoway, "total": move_total},
        "oneway": oneway,
        "aggregateType": ad.name_of(g["aggregateType"]),
        "maxSlopeSteepness": round(g["maxSlopeSteepness"], 4),
        "invertMode": INVERT_MODES[g["invertMode"]] if 0 <= g["invertMode"] < 5 else str(g["invertMode"]),
        "sections": active_sections,
        "sectionCount": len(g["sections"]),
        "activeSectionCount": len(active_sections),
    }
    # zh name
    zh = ad.locale.get(ad.objects[pid][1])
    if zh:
        row["nameZh"] = zh
    # pack from ContentPrerequisite (same convention as the building core file)
    for c in ad.comps(pid):
        if ad.class_of(c) == "ContentPrerequisite":
            cb = ad.objects[c][2]
            target = struct.unpack_from("<q", cb, len(cb) - 8)[0]
            nm = ad.name_of(target)
            if nm:
                row["pack"] = nm
            break
    # bridge
    bc = ad.component_of(pid, "Bridge")
    if bc:
        row["bridge"] = parse_bridge(ad, bc)
    # pollution
    pc = ad.component_of(pid, "NetPollution")
    if pc:
        row.update(parse_net_pollution(ad, pc))
    # placeable net
    plc = ad.component_of(pid, "PlaceableNet")
    if plc:
        pn = parse_placeable_net(ad, plc)
        row["elevationRangeM"] = pn["elevationRangeM"]
        row["xpReward"] = pn["xpReward"]
        row["allowParallel"] = pn["allowParallel"]
        row["allowMirror"] = pn["allowMirror"]
    # service connection presence (from component classes; no invented capacities)
    compclasses = {ad.class_of(c) for c in ad.comps(pid)}
    row["connections"] = {
        "electricity": "ElectricityConnection" in compclasses,
        "water": "WaterPipeConnection" in compclasses,
    }
    # kind-specific
    if kind == "RoadPrefab":
        row["roadType"] = "PublicTransport" if g["roadType"] == 1 else "Normal"
        row["trafficLights"] = bool(g["trafficLights"])
        row["highwayRules"] = bool(g["highwayRules"])
        row["zoning"] = bool(g["zoneBlock"])
    elif kind == "TrackPrefab":
        row["trackTypes"] = bits_to_names(g["trackType"], TRACK_TYPES)
    if "speedLimit" in g:
        row["speedLimitInternal"] = round(g["speedLimit"], 4)
        row["speedLimitKmhEU"] = round(g["speedLimit"] / 2.0, 4)   # EU-theme display (wiki footnote)
    return row


# ---------------------------------------------------------------------------
# Full section catalogue (every state variant, not just the state-0 default)
# ---------------------------------------------------------------------------
def build_section_catalog(ad: AssetData, geo: Geometry):
    seen = {}
    for pid, (kind, _name, _b, _p) in ad.objects.items():
        if kind not in KINDS:
            continue
        g = parse_geometry(ad, pid)
        for s in g["sections"]:
            seen[s["pid"]] = ad.objects[s["pid"]][1]
    out = []
    for spid in sorted(seen, key=lambda p: (seen[p].lower(), p)):
        s = geo.section(spid)
        pieces = []
        default_w = 0.0
        for pinfo in s["pieces"]:
            p = geo.piece(pinfo["pid"])
            lanes = []
            for li in geo.piece_lanes(pinfo["pid"]):
                lane = geo.lane(li["pid"])
                lanes.append({"lane": lane["name"], "id": lane["id"], "kinds": lane["kinds"],
                              "offset": [round(v, 4) for v in li["offset"]]})
            pieces.append({
                "name": p["name"], "widthM": p["widthM"], "lengthM": p["lengthM"],
                "requirements": {"all": req_names(pinfo["req"][0]),
                                 "any": req_names(pinfo["req"][1]),
                                 "none": req_names(pinfo["req"][2])},
                "offset": [round(v, 4) for v in pinfo["offset"]],
                "lanes": lanes,
            })
            if req_match(pinfo["req"], frozenset()):
                default_w += p["widthM"]
        subs = []
        for si in s["subsections"]:
            subs.append({"name": ad.objects[si["pid"]][1],
                         "id": "core:NetSectionPrefab:" + ad.objects[si["pid"]][1],
                         "requirements": {"all": req_names(si["req"][0]),
                                          "any": req_names(si["req"][1]),
                                          "none": req_names(si["req"][2])}})
        out.append({
            "id": "core:NetSectionPrefab:" + seen[spid],
            "name": seen[spid],
            "defaultWidthM": round(default_w, 4),
            "pieces": pieces,
            "subsections": subs,
        })
    return out


# ---------------------------------------------------------------------------
# Build + report
# ---------------------------------------------------------------------------
def _sha256_file(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _hint_lane_count(name):
    """Parse the lane count implied by a prefab name; None when the name has no hint."""
    import re
    m = re.search(r"(\d+)\s*\+\s*(\d+)\s*lanes?", name)
    if m:
        return int(m.group(1)) + int(m.group(2))
    m = re.search(r"(\d+)\s*lanes?\b", name)
    if m:
        return int(m.group(1))
    return None


def _build_checks(rows):
    ids = [r["id"] for r in rows]
    dup = [k for k, n in collections.Counter(ids).items() if n > 1]
    width_ok = all(
        abs(r["widthM"] - round(sum(s["widthM"] for s in r["sections"]), 4)) < 1e-6
        for r in rows)
    lane_ok = True
    for r in rows:
        counts = collections.Counter()
        for s in r["sections"]:
            for p in s["pieces"]:
                for ln in p["lanes"]:
                    for k in ln["kinds"]:
                        counts[k] += 1
        for k in ("car", "bicycle", "pedestrian", "parking", "track", "utility"):
            if counts[k] != r["laneCounts"][k]:
                lane_ok = False
    # one-way name hint
    ochecked = 0; obad = []
    for r in rows:
        nm = r["name"].lower().replace("-", " ").replace("_", " ")
        if "oneway" in nm.replace(" ", "") or "one way" in nm:
            ochecked += 1
            if r.get("oneway") is not True:
                obad.append(r["name"])
        elif "twoway" in nm.replace(" ", "") or "two way" in nm:
            ochecked += 1
            if r.get("oneway") is not False:
                obad.append(r["name"])
    lchecked = 0; lbad = []
    for r in rows:
        n = _hint_lane_count(r["name"])
        if n is not None:
            lchecked += 1
            if n != r["carLanes"]["total"]:
                lbad.append({"name": r["name"], "hint": n, "carLanes": r["carLanes"]["total"]})
    return {
        "idsUnique": not dup,
        "duplicateIds": dup[:20],
        "widthEqualsSectionSum": width_ok,
        "laneCountsMatchSections": lane_ok,
        "onewayNameConsistency": {"checked": ochecked, "mismatches": obad[:30]},
        "laneCountNameConsistency": {"checked": lchecked, "mismatches": lbad[:30]},
        "allWidthsPositive": all(r["widthM"] > 0 for r in rows),
    }


def _baseline_check(rows):
    by_name = {r["name"]: r for r in rows}
    expected = [("Small Road", 16.0, "15.9-16.0"), ("Medium Road", 24.0, "23.9-24.5"),
                ("Large Road", 32.0, "32.1"), ("XL Road Divided", 40.0, "40.2")]
    out = []
    for name, want, measured in expected:
        r = by_name.get(name)
        got = r["widthM"] if r else None
        out.append({"name": name, "derivedWidthM": got, "cartoMeasuredM": measured,
                    "cartoClassTargetM": want, "match": got == want})
    return out


def build(data_root: Path):
    ad = AssetData(data_root)
    geo = Geometry(ad)
    rows = []
    for pid, (kind, name, blob, pos) in ad.objects.items():
        if kind in KINDS:
            rows.append(summarise(geo, ad, pid, kind))
    rows.sort(key=lambda r: ({"road": 0, "pathway": 1, "track": 2}[r["kind"]],
                             r["widthM"], r["name"].lower()))

    sections = build_section_catalog(ad, geo)

    # State-0 cross-section references (lane names) - also mark which lanes those are.
    referenced = set()
    for r in rows:
        for sec in r["sections"]:
            for piece in sec["pieces"]:
                for ln in piece["lanes"]:
                    referenced.add(ln["lane"])

    all_lane_pids = [pid for pid, (k, nm, _b, _p) in ad.objects.items()
                     if k in ("NetLanePrefab", "NetLaneGeometryPrefab")]
    lanes = []
    for lpid in all_lane_pids:
        row = parse_lane(ad, lpid)
        row["source"] = "Cities2_Data/resources.assets#" + str(lpid)
        zh = ad.locale.get(row["name"])
        if zh:
            row["nameZh"] = zh
        row["inDefaultState0"] = row["name"] in referenced
        lanes.append(row)
    lanes.sort(key=lambda x: (x["kinds"], x["name"].lower()))
    unreferenced = sorted(x["name"] for x in lanes if not x["inDefaultState0"])

    totals = {
        "rows": len(rows),
        "byKind": dict(collections.Counter(r["kind"] for r in rows)),
        "withNameZh": sum(1 for r in rows if r.get("nameZh")),
        "nameZhMissing": sum(1 for r in rows if not r.get("nameZh")),
        "withBridge": sum(1 for r in rows if r.get("bridge")),
        "withZoning": sum(1 for r in rows if r.get("zoning")),
        "widthMZero": sum(1 for r in rows if not r["widthM"]),
        "sections": len(sections),
        "sectionPieces": sum(len(s["pieces"]) for s in sections),
        "lanes": len(lanes),
        "lanesInDefaultState0": len(referenced),
        "lanesNotInDefaultState0": len(unreferenced),
    }
    report = {
        "schemaVersion": 1,
        "scope": ("Local official CS2 road / pathway / track prefabs: every RoadPrefab, PathwayPrefab, "
                  "TrackPrefab in Cities2_Data/resources.assets (Unity 2022 format 22) plus their "
                  "NetSectionPrefab / NetPiecePrefab / lane prefab graph and Bridge components. "
                  "No models, textures or descriptions are copied. Region-pack .cok files do not "
                  "contain these prefab types (see coverage-report.json rootTypeCounts)."),
        "sourceRoots": {"dataRoot": str(data_root)},
        "sourceFiles": {
            "resources.assets": {"bytes": (data_root / "resources.assets").stat().st_size,
                                 "sha256": _sha256_file(data_root / "resources.assets")},
            "globalgamemanagers.assets": {
                "bytes": (data_root / "globalgamemanagers.assets").stat().st_size,
                "sha256": _sha256_file(data_root / "globalgamemanagers.assets")},
            "Content/Game/Locale.cok": {
                "bytes": (data_root / "Content" / "Game" / "Locale.cok").stat().st_size,
                "sha256": _sha256_file(data_root / "Content" / "Game" / "Locale.cok")},
        },
        "totals": totals,
        "checks": _build_checks(rows),
        "widthBaselineCrossCheck": _baseline_check(rows),
        "fieldSemantics": {
            "id": "core:<PrefabType>:<internal name>; unique in networks.json / lanes.json",
            "widthM": ("Derived: sum of the widths of the pieces selected at state 0 (the default "
                       "straight at-grade composition where no NetPieceRequirements state bit is set). "
                       "Not a value stored in the prefab."),
            "sections": ("NetSectionInfo entries active at state 0 in m_Sections order. invert=the "
                         "NetSectionInfo.m_Invert flag; median/halfLength/flip mirror neighbouring "
                         "NetSectionInfo bools; hiddenLayers is the m_HiddenLayers mask (Surface=1, "
                         "Bottom=2, Top=4, Side=8) of that section."),
            "laneCounts": ("Counted from NetPieceLanes -> NetLaneInfo -> lane prefab components at "
                           "state 0. car = CarLane whose RoadTypes include Car; bicycle = CarLane "
                           "whose RoadTypes include Bicycle (dedicated bike lane if Car is absent); "
                           "pedestrian = PedestrianLane; parking = ParkingLane; track = TrackLane; "
                           "utility = UtilityLane. A shared car|bike lane counts in both car and "
                           "bicycle."),
            "bicycleAccessCarLanes": "car lanes whose CarLane.RoadTypes also allow Bicycle",
            "carLanes": ("normal / inverted / twoway counts of car lanes at state 0. normal/inverted "
                         "group one-direction lanes by the section m_Invert flag (not an absolute "
                         "compass direction); twoway = CarLane.m_Twoway lanes."),
            "oneway": ("true when all state-0 movement lanes (car / bicycle / track) point one way: "
                       "no lane with m_Twoway, and lane section m_Invert values are all the same. "
                       "false when both directions occur; null when the composition has no movement "
                       "lane. Derived; not a stored boolean."),
            "directionalLanes": ("normal / inverted / twoway counts of state-0 movement lanes (car, "
                                 "bicycle, track). twoway = the lane prefab m_Twoway flag; the other "
                                 "two are grouped by the section m_Invert flag."),
            "speedLimitInternal": "RoadPrefab.m_SpeedLimit (internal speed units).",
            "speedLimitKmhEU": "speedLimitInternal / 2 = European-theme km/h shown by the game (wiki footnote: internal 80 = 40 km/h; 100 = 50, 120 = 60, 160 = 80, 200 = 100, 240 = 120).",
            "maxSlopeSteepness": "NetGeometryPrefab.m_MaxSlopeSteepness (0.2 = 20% grade).",
            "aggregateType": "NetGeometryPrefab.m_AggregateType (name of the AggregateNetPrefab, e.g. Street/Highway).",
            "roadType": "RoadPrefab.m_RoadType: Normal or PublicTransport (restricted lane type).",
            "zoning": "RoadPrefab.m_ZoneBlock != null: the road can carry a zone block (zonable road).",
            "trafficLights": "RoadPrefab.m_TrafficLights: traffic lights allowed on this prefab.",
            "highwayRules": "RoadPrefab.m_HighwayRules: highway rules flag.",
            "trackTypes": "TrackPrefab.m_TrackType bitmask (Train=1, Tram=2, Subway=4).",
            "invertMode": "NetGeometryPrefab.m_InvertMode enum (InvertLefthandTraffic / FlipLefthandTraffic / InvertRighthandTraffic / FlipRighthandTraffic / KeepOriginal).",
            "bridge": ("Bridge component: segmentLengthM, hanging, elevationOnWaterM, canCurve, "
                       "allowMinimalLength, waterFlow, buildStyle, fixedSegments. "
                       "Null for non-bridge networks."),
            "connections": "Presence of ElectricityConnection / WaterPipeConnection components; no capacity is claimed.",
            "pack": "ContentPrerequisite target name when present, else Game.",
            "source": "Cities2_Data/resources.assets#<local path id>",
        },
        "derivation": {
            "state0": ("Composition state with no NetPieceRequirements bit set. A section is used when "
                       "((all|none) & state) == all and (any is empty or (any & state) != 0) - the "
                       "Game.Prefabs.NetCompositionHelpers.TestSectionFlags rule. Every section and "
                       "piece requirement array is kept in network-sections.json for other states."),
            "widthFormula": "widthM = sum(piece.widthM for state-0 pieces of active sections)",
            "evidence": ("Derived widths reproduce the Carto 2026-12-14 measured class medians: "
                         "Small Road 16.0, Medium Road 24.0, Large Road 32.0, XL Road Divided 40.0 m."),
        },
        "anomalies": {
            "nameZhMissing": sorted(r["name"] for r in rows if not r.get("nameZh")),
            "lanePrefabsNotInDefaultState0": unreferenced,
        },
        "outputs": {},
    }
    return rows, lanes, sections, report


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--data-root", default=str(DEFAULT_DATA_ROOT))
    ap.add_argument("--out-dir", default=str(DEFAULT_OUT))
    args = ap.parse_args()
    out = Path(args.out_dir); out.mkdir(parents=True, exist_ok=True)
    data_root = Path(args.data_root)
    rows, lanes, sections, report = build(data_root)
    texts = {
        "networks.json": json.dumps(rows, ensure_ascii=False, indent=1) + "\n",
        "lanes.json": json.dumps(lanes, ensure_ascii=False, indent=1) + "\n",
        "network-sections.json": json.dumps(sections, ensure_ascii=False, indent=1) + "\n",
    }
    for name, text in texts.items():
        payload = text.encode("utf-8")
        (out / name).write_bytes(payload)
        report["outputs"][name] = {"rows": len(rows) if name == "networks.json" else
                                   (len(lanes) if name == "lanes.json" else len(sections)),
                                   "bytes": len(payload),
                                   "sha256": hashlib.sha256(payload).hexdigest()}
    (out / "networks-report.json").write_bytes(
        (json.dumps(report, ensure_ascii=False, indent=1) + "\n").encode("utf-8"))
    print("networks:", len(rows), "lanes:", len(lanes), "sections:", len(sections))
    print(json.dumps(report["totals"], ensure_ascii=False))
    print(json.dumps(report["checks"], ensure_ascii=False)[:2000])
    print("baseline:", report["widthBaselineCrossCheck"])


if __name__ == "__main__":
    main()
