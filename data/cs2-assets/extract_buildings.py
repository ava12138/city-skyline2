#!/usr/bin/env python3
"""Local-only CS2 building metadata extractor for DLC/update .cok files and official Region Packs.

Scope: Content/Prefabs*.cok under the local Cities2_Data/Content tree and the nine
pdx_mods_cache.json items authored by "Cities: Skylines Official" (their installed .cok).
No network is used. This script writes only buildings.json and coverage-report.json
next to itself. It does not read resources.assets or edit project content.
"""
from __future__ import annotations

import argparse
import collections
import hashlib
import json
import re
import sys
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_CONTENT_ROOT = Path("E:/SteamLibrary/steamapps/common/Cities Skylines II/Cities2_Data/Content")
DEFAULT_MOD_CACHE_ROOT = Path.home() / "AppData/LocalLow/Colossal Order/Cities Skylines II/.cache/mods"
OFFICIAL_AUTHOR = "Cities: Skylines Official"
OFFICIAL_PACK_COUNT = 9
BUILDING_TYPES = ("BuildingPrefab", "BuildingExtensionPrefab")
CATEGORY_BY_TYPE = {"BuildingPrefab": "building", "BuildingExtensionPrefab": "extension"}
LOCALE_CODES = ("zh-HANS", "zh-HANT")
NAME_PREFIX = "Assets.NAME["
SUFFIX_SIZE = re.compile(r"(\d+)x(\d+)$")
NAME_FIELD = b"\x27\x01\x04\x00\x00\x00" + "name".encode("utf-16le")
LOT_WIDTH = "m_LotWidth"
LOT_DEPTH = "m_LotDepth"
INT_FIELD_DESCRIPTOR = b"\x17\x01"


def sha256_file(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def discover_sources(content_root, mod_cache_root):
    """Return archive descriptors plus Content dirs that had no Prefabs*.cok."""
    if not content_root.is_dir():
        raise FileNotFoundError("Content root not found: %s" % content_root)
    if not mod_cache_root.is_dir():
        raise FileNotFoundError("Mod cache root not found: %s" % mod_cache_root)
    sources = []
    content_dirs = {d.name for d in content_root.iterdir() if d.is_dir()}
    covered = set()
    all_coks = sorted(content_root.rglob("*.cok"), key=lambda p: p.as_posix().lower())
    for path in all_coks:
        if not path.name.lower().startswith("prefabs"):
            continue
        if not path.is_file():
            continue
        pack = path.parent.name
        covered.add(pack)
        sources.append({
            "kind": "content",
            "scope": pack,
            "pack": pack,
            "path": path,
            "archive_rel": path.relative_to(content_root.parent).as_posix(),
            "bytes": path.stat().st_size,
        })
    directories_without = sorted(content_dirs - covered, key=str.lower)

    cache_file = mod_cache_root / "pdx_mods_cache.json"
    if not cache_file.is_file():
        raise FileNotFoundError("Missing mod cache index: %s" % cache_file)
    cache = json.loads(cache_file.read_text(encoding="utf-8"))
    official = [it for it in cache.get("items", []) if str(it.get("author") or "").strip() == OFFICIAL_AUTHOR]
    if len(official) != OFFICIAL_PACK_COUNT:
        raise RuntimeError("Expected %d official author packs, found %d" % (OFFICIAL_PACK_COUNT, len(official)))
    for it in sorted(official, key=lambda x: int(x["id"])):
        iid = str(it["id"])
        latest = str(it.get("latestVersion"))
        version = str(it.get("version"))
        chosen_version = latest if latest not in ("None", "", "null") else version
        pkg_dir = mod_cache_root / "pdx_mods" / (iid + "_" + chosen_version)
        if not pkg_dir.is_dir():
            raise RuntimeError("Installed official pack directory missing: %s" % pkg_dir)
        coks = sorted(pkg_dir.glob("*.cok"), key=lambda p: p.name.lower())
        if not coks:
            raise RuntimeError("No .cok found for official pack %s (%s)" % (it.get("displayName"), pkg_dir))
        for path in coks:
            sources.append({
                "kind": "region",
                "scope": iid,
                "pack": str(it.get("displayName")),
                "path": path,
                "archive_rel": path.relative_to(mod_cache_root).as_posix(),
                "bytes": path.stat().st_size,
                "mod_id": iid,
                "cache_version": version,
                "cache_latest_version": latest,
                "cache_dir": pkg_dir.name,
            })
    return sources, directories_without


def decode_root_type(head):
    """The prefab object header starts with UTF-16LE 'Game.Prefabs.<Type>, Game'."""
    if len(head) < 15:
        return None
    nchars = int.from_bytes(head[7:11], "little")
    if nchars < 1 or nchars > 200:
        return None
    end = 11 + 2 * nchars
    if end > len(head):
        return None
    try:
        text = head[11:end].decode("utf-16le")
    except UnicodeDecodeError:
        return None
    if not text.startswith("Game.Prefabs."):
        return None
    return text.split(",", 1)[0].rsplit(".", 1)[-1]


def decode_root_name(blob):
    """Read the first serialized 'name' string field, immediately after the root header."""
    p = blob.find(NAME_FIELD)
    if p < 0:
        return None
    q = p + len(NAME_FIELD)
    if q + 5 > len(blob) or blob[q] != 1:
        return None
    nchars = int.from_bytes(blob[q + 1:q + 5], "little")
    end = q + 5 + 2 * nchars
    if nchars < 1 or nchars > 1000 or end > len(blob):
        return None
    try:
        return blob[q + 5:end].decode("utf-16le")
    except UnicodeDecodeError:
        return None


def find_lot_occurrences(blob, field):
    """Find UTF-16LE field names and decode the next 4 bytes as a signed LE int."""
    encoded = field.encode("utf-16le")
    descriptor = INT_FIELD_DESCRIPTOR + len(field).to_bytes(4, "little")
    hits = []
    start = 0
    while True:
        p = blob.find(encoded, start)
        if p < 0:
            break
        hits.append({
            "offset": p,
            "value": int.from_bytes(blob[p + len(encoded):p + len(encoded) + 4], "little", signed=True),
            "intDescriptor": p >= len(descriptor) and blob[p - len(descriptor):p] == descriptor,
        })
        start = p + 1
    return hits


def inspect_lot_fields(blob):
    """Only confirm the narrow root-tail int pairing; otherwise return (None, None).

    Observed BuildingPrefab layout at the end of the serialized object:
      int-field descriptor + UTF16LE m_LotWidth + int32 +
      int-field descriptor + UTF16LE m_LotDepth + int32 + 0x05 (final byte).
    A field name elsewhere (including inside another nested object) is not used.
    """
    w = find_lot_occurrences(blob, LOT_WIDTH)
    d = find_lot_occurrences(blob, LOT_DEPTH)
    evidence = {"widthHits": len(w), "depthHits": len(d)}
    if not w and not d:
        evidence["reason"] = "no lot field occurrences"
        return None, None, evidence
    if len(w) != 1 or len(d) != 1:
        evidence["reason"] = "lot field name is not unique"
        return None, None, evidence
    woff, doff = w[0]["offset"], d[0]["offset"]
    expected_gap = len(LOT_WIDTH.encode("utf-16le")) + 4 + 6
    adjacency = doff - woff == expected_gap
    ends_before_final_byte = doff + len(LOT_DEPTH.encode("utf-16le")) + 4 == len(blob) - 1
    evidence.update({
        "widthDescriptor": w[0]["intDescriptor"],
        "depthDescriptor": d[0]["intDescriptor"],
        "adjacency": adjacency,
        "endsBeforeFinalByte": ends_before_final_byte,
        "finalByteHex": blob[-1:].hex() if blob else None,
    })
    if not (w[0]["intDescriptor"] and d[0]["intDescriptor"] and adjacency
            and ends_before_final_byte and blob[-1:] == b"\x05"):
        evidence["reason"] = "root-tail structure not confirmed"
        return None, None, evidence
    wv, dv = w[0]["value"], d[0]["value"]
    if not (0 < wv <= 1000 and 0 < dv <= 1000):
        evidence["reason"] = "non-positive or implausible lot value"
        return None, None, evidence
    evidence["reason"] = "confirmed root-tail pair"
    return wv, dv, evidence


def read_7bit(data, i):
    result, shift = 0, 0
    while True:
        if i >= len(data):
            raise ValueError("7-bit integer runs past end")
        b = data[i]
        i += 1
        result |= (b & 0x7f) << shift
        if b < 0x80:
            return result, i
        shift += 7
        if shift > 35:
            raise ValueError("7-bit integer too long")


def read_loc_string(data, i):
    size, i = read_7bit(data, i)
    end = i + size
    if end > len(data):
        raise ValueError("localization string overruns file")
    return data[i:end].decode("utf-8"), end


def decode_loc(data):
    """Decode the observed official v1 .loc format; returns (language code, key/value list)."""
    if len(data) < 2 or int.from_bytes(data[:2], "little") != 1:
        raise ValueError("unexpected .loc version")
    i = 2
    _language, i = read_loc_string(data, i)
    code, i = read_loc_string(data, i)
    _native, i = read_loc_string(data, i)
    if i + 4 > len(data):
        raise ValueError("missing .loc entry count")
    count = int.from_bytes(data[i:i + 4], "little")
    i += 4
    if count > 1000000:
        raise ValueError("implausible .loc entry count")
    entries = []
    for _ in range(count):
        key, i = read_loc_string(data, i)
        value, i = read_loc_string(data, i)
        entries.append((key, value))
    return code, entries


def add_loc_blob(blob, filename, maps, stats, conflicts, errors, origin):
    stats["locFilesRead"] += 1
    try:
        code, entries = decode_loc(blob)
    except Exception as exc:
        errors.append({"source": origin, "entry": filename, "error": repr(exc)})
        return
    if code not in maps:
        return
    stats[code + "Files"] += 1
    target = maps[code]
    for key, value in entries:
        if not (key.startswith(NAME_PREFIX) and key.endswith("]")):
            continue
        name = key[len(NAME_PREFIX):-1]
        if name in target and target[name] != value:
            conflicts.append({"locale": code, "name": name, "kept": target[name], "other": value, "source": origin})
        else:
            target[name] = value


def load_localizations(sources, content_root):
    """Read zh-HANS/zh-HANT from archive-embedded .loc and sibling Locale.cok files."""
    pack_maps = {}
    stats_by_source = {}
    locale_sources = []
    conflicts = []
    errors = []
    for source in sources:
        maps = {"zh-HANS": {}, "zh-HANT": {}}
        stats = collections.Counter()
        if source["bytes"] == 0:
            stats_by_source[source["key"]] = stats
            pack_maps.setdefault(source["pack"], maps)
            continue
        try:
            with zipfile.ZipFile(source["path"]) as z:
                for info in z.infolist():
                    if not info.filename.lower().endswith(".loc"):
                        continue
                    add_loc_blob(z.read(info), info.filename, maps, stats, conflicts, errors, source["archive_rel"])
        except Exception as exc:
            errors.append({"source": source["archive_rel"], "entry": None, "error": repr(exc)})
        if source["kind"] == "content":
            locale_path = source["path"].parent / "Locale.cok"
            if locale_path.is_file():
                locale_rel = locale_path.relative_to(content_root.parent).as_posix()
                if locale_path.stat().st_size == 0:
                    locale_sources.append({"pack": source["pack"], "archive": locale_rel, "status": "empty", "locFilesRead": 0})
                else:
                    try:
                        with zipfile.ZipFile(locale_path) as z:
                            for info in z.infolist():
                                if not info.filename.lower().endswith(".loc"):
                                    continue
                                add_loc_blob(z.read(info), info.filename, maps, stats, conflicts, errors, locale_rel)
                        locale_sources.append({"pack": source["pack"], "archive": locale_rel, "status": "ok", "locFilesRead": stats["locFilesRead"]})
                    except Exception as exc:
                        errors.append({"source": locale_rel, "entry": None, "error": repr(exc)})
            else:
                locale_sources.append({"pack": source["pack"], "archive": None, "status": "missing", "locFilesRead": 0})
        pack_maps.setdefault(source["pack"], maps)
        for code in LOCALE_CODES:
            pack_maps[source["pack"]][code].update(maps[code])
        stats_by_source[source["key"]] = stats
    return pack_maps, stats_by_source, locale_sources, conflicts, errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--content-root", default=str(DEFAULT_CONTENT_ROOT))
    parser.add_argument("--mod-cache-root", default=str(DEFAULT_MOD_CACHE_ROOT))
    parser.add_argument("--output-dir", default=str(HERE))
    args = parser.parse_args()
    content_root = Path(args.content_root)
    mod_cache_root = Path(args.mod_cache_root)
    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    sources, directories_without = discover_sources(content_root, mod_cache_root)
    for src in sources:
        src["key"] = src["kind"] + ":" + src["scope"]

    rows = []
    meta_by_id = {}
    summaries = []
    summary_by_key = {}
    root_types_total = collections.Counter()
    unparsed_headers = []
    archive_issues = []
    name_fallbacks = []
    field_issues = []
    tail_issue_count = 0
    summary_by_key = {}

    for source in sources:
        summary = {
            "key": source["key"],
            "kind": source["kind"],
            "pack": source["pack"],
            "archive": source["archive_rel"],
            "archiveBytes": source["bytes"],
            "status": "ok",
            "prefabEntries": 0,
            "rootTypes": {},
            "buildingEntries": 0,
            "byCategory": {},
            "dimensionPairs": {"confirmed": 0, "null": 0},
            "statusCounts": {},
            "nameZhPresent": 0,
            "nameZhMissing": 0,
        }
        if source.get("mod_id"):
            summary.update({"modId": source["mod_id"], "cacheVersion": source["cache_version"],
                            "cacheLatestVersion": source["cache_latest_version"], "cacheDir": source["cache_dir"]})
        summaries.append(summary)
        summary_by_key[source["key"]] = summary
        if source["bytes"] == 0:
            summary["status"] = "empty"
            archive_issues.append({"archive": source["archive_rel"], "archiveBytes": 0,
                                   "error": "zero-byte file is not a readable ZIP; skipped, no prefab entries"})
            continue
        rc = collections.Counter()
        bc = collections.Counter()
        dc = collections.Counter()
        sc = collections.Counter()
        try:
            with zipfile.ZipFile(source["path"]) as z:
                for info in z.infolist():
                    if info.is_dir() or not info.filename.lower().endswith(".prefab"):
                        continue
                    summary["prefabEntries"] += 1
                    try:
                        with z.open(info) as f:
                            head = f.read(512)
                        root_type = decode_root_type(head)
                    except Exception as exc:
                        root_type = None
                        unparsed_headers.append({"source": source["archive_rel"], "entry": info.filename, "error": repr(exc)})
                    if root_type is None:
                        root_type = "<unparsed>"
                        unparsed_headers.append({"source": source["archive_rel"], "entry": info.filename, "error": "header did not decode"})
                    rc[root_type] += 1
                    root_types_total[root_type] += 1
                    if root_type not in BUILDING_TYPES:
                        continue
                    try:
                        blob = z.read(info)
                    except Exception as exc:
                        field_issues.append({"source": source["archive_rel"], "entry": info.filename,
                                             "error": "could not read building blob: %r" % (exc,)})
                        continue
                    name = decode_root_name(blob)
                    had_name = bool(name)
                    if not name:
                        fallback = info.filename.rsplit("/", 1)[-1][:-7]
                        name = fallback
                        name_fallbacks.append({"source": source["archive_rel"], "entry": info.filename})
                    width, depth, evidence = inspect_lot_fields(blob)
                    valid = width is not None and depth is not None and had_name
                    status = "verified" if valid else "reference"
                    category = CATEGORY_BY_TYPE[root_type]
                    rid = "%s:%s:%s:%s" % (source["kind"], source["scope"], root_type, name)
                    row = {
                        "id": rid,
                        "name": name,
                        "pack": source["pack"],
                        "category": category,
                        "widthCells": width,
                        "depthCells": depth,
                        "source": source["archive_rel"] + "#" + info.filename,
                        "status": status,
                    }
                    rows.append(row)
                    meta_by_id[rid] = {"entry": info.filename, "rootType": root_type,
                                       "fileStem": info.filename.rsplit("/", 1)[-1][:-7],
                                       "evidence": evidence, "fallbackName": not had_name}
                    bc[category] += 1
                    dc["confirmed" if valid else "null"] += 1
                    sc[status] += 1
                    if not valid:
                        # An extension with no lot fields is the normal null case, not an error.
                        if not (root_type == "BuildingExtensionPrefab" and evidence.get("widthHits") == 0
                                and evidence.get("depthHits") == 0 and not meta_by_id[rid]["fallbackName"]):
                            field_issues.append({"id": rid, "source": row["source"], **evidence})
                    if evidence.get("widthHits", 0) and not valid:
                        tail_issue_count += 1
        except Exception as exc:
            summary["status"] = "unreadable"
            archive_issues.append({"archive": source["archive_rel"], "archiveBytes": source["bytes"],
                                   "error": "ZIP read failed: %r" % (exc,)})
        summary["rootTypes"] = dict(sorted(rc.items()))
        summary["buildingEntries"] = sum(bc.values())
        summary["byCategory"] = dict(sorted(bc.items()))
        summary["dimensionPairs"] = {"confirmed": dc["confirmed"], "null": dc["null"]}
        summary["statusCounts"] = dict(sorted(sc.items()))

    pack_maps, loc_stats_by_source, locale_sources, loc_conflicts, loc_errors = load_localizations(sources, content_root)
    loc_whitespace_trimmed = 0
    name_zh_locale_counts = collections.Counter()
    for row in rows:
        maps = pack_maps.get(row["pack"], {})
        value = None
        for code in LOCALE_CODES:
            candidate = maps.get(code, {}).get(row["name"])
            if candidate and candidate.strip():
                value = candidate.strip()
                name_zh_locale_counts[code] += 1
                if candidate != value:
                    loc_whitespace_trimmed += 1
                break
        if value:
            row["nameZh"] = value
    for summary in summaries:
        sr = [r for r in rows if r["pack"] == summary["pack"]]
        summary["nameZhPresent"] = sum(1 for r in sr if r.get("nameZh"))
        summary["nameZhMissing"] = len(sr) - summary["nameZhPresent"]
        st = loc_stats_by_source.get(summary["key"], {})
        summary["locFilesRead"] = st.get("locFilesRead", 0)
        summary["zhHansLocFiles"] = st.get("zh-HANSFiles", 0)
        summary["zhHantLocFiles"] = st.get("zh-HANTFiles", 0)

    # Sort for deterministic output, grouped by source order then prefab name.
    kind_order = {"content": 0, "region": 1}
    source_index = {src["key"]: i for i, src in enumerate(sources)}
    source_index_by_pack = {}
    for src in sources:
        source_index_by_pack.setdefault(src["pack"], source_index[src["key"]])
    rows.sort(key=lambda r: (kind_order.get(("content" if r["id"].startswith("content:") else "region"), 9),
                             source_index_by_pack.get(r["pack"], 999), r["name"].lower(), r["id"]))

    ids = [r["id"] for r in rows]
    duplicate_ids = sorted(k for k, n in collections.Counter(ids).items() if n > 1)
    duplicate_names = sorted(k for k, n in collections.Counter(r["name"] for r in rows).items() if n > 1)
    allowed_keys = {"id", "name", "pack", "category", "widthCells", "depthCells", "source", "status", "nameZh"}
    schema_issues = []
    for r in rows:
        if set(r) - allowed_keys or not {"id", "name", "pack", "category", "widthCells", "depthCells", "source", "status"} <= set(r):
            schema_issues.append(r["id"] if "id" in r else "?")
        if r["status"] == "verified" and (r["widthCells"] is None or r["depthCells"] is None):
            schema_issues.append("verified without dims: " + r["id"])
        if r["status"] == "reference" and (r["widthCells"] is not None or r["depthCells"] is not None):
            schema_issues.append("reference with dims: " + r["id"])
        if (r["widthCells"] is None) != (r["depthCells"] is None):
            schema_issues.append("partial dims: " + r["id"])

    name_vs_stem = []
    suffix_dims = []
    for r in rows:
        meta = meta_by_id[r["id"]]
        if r["name"] != meta["fileStem"]:
            name_vs_stem.append({"pack": r["pack"], "name": r["name"], "fileStem": meta["fileStem"], "source": r["source"]})
        m = SUFFIX_SIZE.search(r["name"])
        if m and r["widthCells"] is not None:
            sw, sd = int(m.group(1)), int(m.group(2))
            if (sw, sd) != (r["widthCells"], r["depthCells"]):
                suffix_dims.append({"pack": r["pack"], "name": r["name"], "suffix": "%dx%d" % (sw, sd),
                                    "widthCells": r["widthCells"], "depthCells": r["depthCells"]})

    anomalies = {
        "archiveIssues": archive_issues,
        "unexpectedLotField": field_issues,
        "unparsedPrefabHeaders": unparsed_headers,
        "fallbackNames": name_fallbacks,
        "nullDimensions": {
            "count": sum(1 for r in rows if r["widthCells"] is None),
            "reason": "BuildingExtensionPrefab blobs contain no m_LotWidth/m_LotDepth occurrence; both fields kept null rather than borrowed from a parent building.",
        },
        "internalNameVsFileStemMismatches": name_vs_stem,
        "nameSuffixVsLotFieldMismatches": suffix_dims,
        "localizationParseErrors": loc_errors,
        "localizationConflicts": loc_conflicts,
        "duplicateIds": duplicate_ids,
        "duplicateInternalNames": duplicate_names,
        "schemaIssues": schema_issues,
    }

    total_prefabs = sum(s["prefabEntries"] for s in summaries)
    total_buildings = sum(s["buildingEntries"] for s in summaries)
    required_fields_ok = not schema_issues and not duplicate_ids
    totals = {
        "archivesDiscovered": len(sources),
        "archivesSearched": sum(1 for s in summaries if s["status"] != "empty"),
        "emptyArchives": sum(1 for s in summaries if s["status"] == "empty"),
        "prefabEntries": total_prefabs,
        "buildingEntries": len(rows),
        "byCategory": dict(collections.Counter(r["category"] for r in rows)),
        "byStatus": dict(collections.Counter(r["status"] for r in rows)),
        "dimensionsConfirmed": sum(1 for r in rows if r["widthCells"] is not None),
        "dimensionsNull": sum(1 for r in rows if r["widthCells"] is None),
        "nameZhPresent": sum(1 for r in rows if "nameZh" in r),
        "nameZhMissing": sum(1 for r in rows if "nameZh" not in r),
        "nameZhByLocale": dict(name_zh_locale_counts),
        "widthCellsMin": min(r["widthCells"] for r in rows if r["widthCells"] is not None),
        "widthCellsMax": max(r["widthCells"] for r in rows if r["widthCells"] is not None),
        "depthCellsMin": min(r["depthCells"] for r in rows if r["depthCells"] is not None),
        "depthCellsMax": max(r["depthCells"] for r in rows if r["depthCells"] is not None),
    }
    if total_buildings != len(rows) or total_prefabs != sum(root_types_total.values()):
        raise RuntimeError("Internal coverage total mismatch")

    report = {
        "schemaVersion": 1,
        "scope": "Local official CS2 building prefabs only: Cities2_Data/Content/**/Prefabs*.cok and the nine installed author='Cities: Skylines Official' Region Pack .cok archives under the local mod cache. resources.assets is excluded.",
        "sourceRoots": {"contentBase": str(content_root.parent), "contentRoot": str(content_root),
                        "modCacheRoot": str(mod_cache_root)},
        "sourceResolution": {"Content/...": "contentBase", "pdx_mods/...": "modCacheRoot"},
        "totals": totals,
        "sources": summaries,
        "rootTypeCounts": dict(sorted(root_types_total.items())),
        "localizationSources": locale_sources,
        "contentDirectoriesWithoutPrefabCok": directories_without,
        "excludedFromScope": ["Cities2_Data/resources.assets", "Content directories lacking Prefabs*.cok",
                               "non-.Prefab members; no original blob or raw localization is copied"],
        "anomalies": anomalies,
        "fieldSemantics": {
            "id": "kind:scope:rootType:internal-name; unique in this file",
            "name": "root prefab name field (not the archive member filename)",
            "pack": "Content directory name, or the region pack displayName from pdx_mods_cache.json",
            "category": "root type only: building (BuildingPrefab) or extension (BuildingExtensionPrefab); not a functional taxonomy",
            "widthCells": "int32 after UTF16LE m_LotWidth; null when not structurally confirmed",
            "depthCells": "int32 after UTF16LE m_LotDepth; null when not structurally confirmed",
            "source": "relative archive#ZIP-member path; resolve by sourceResolution",
            "status": "verified = confirmed root-tail building lot pair; reference = extension/no confirmed lot fields",
            "nameZh": "official zh-HANS Assets.NAME[<name>] value (stripped), else zh-HANT; omitted when absent"
        },
        "checks": {
            "requiredFieldsPresent": required_fields_ok,
            "idsUnique": not duplicate_ids,
            "internalNamesUnique": not duplicate_names,
            "verifiedRowsHaveDimensions": not any(r["status"] == "verified" and r["widthCells"] is None for r in rows),
            "referenceRowsHaveNullDimensions": not any(r["status"] == "reference" and r["widthCells"] is not None for r in rows),
            "dimensionsPaired": not any((r["widthCells"] is None) != (r["depthCells"] is None) for r in rows),
            "unexpectedLotFieldCount": len(field_issues),
            "locWhitespaceTrimmed": loc_whitespace_trimmed,
        },
        "outputs": {},
    }
    buildings_path = out_dir / "buildings.json"
    report_path = out_dir / "coverage-report.json"
    buildings_text = json.dumps(rows, ensure_ascii=False, indent=2) + "\n"
    buildings_path.write_bytes(buildings_text.encode("utf-8"))
    report["outputs"]["buildings.json"] = {"sha256": hashlib.sha256(buildings_text.encode("utf-8")).hexdigest(),
                                           "bytes": buildings_path.stat().st_size, "entries": len(rows)}
    report["outputs"]["extract_buildings.py"] = {"sha256": sha256_file(Path(__file__).resolve())}
    report_path.write_bytes((json.dumps(report, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))

    print("wrote", buildings_path, len(rows), "rows")
    print("wrote", report_path)
    print(json.dumps(totals, ensure_ascii=False))
    print("anomalies:", "archives=%d lotField=%d nameStem=%d suffixDims=%d locErrors=%d locConflicts=%d" % (
        len(archive_issues), len(field_issues), len(name_vs_stem), len(suffix_dims), len(loc_errors), len(loc_conflicts)))
    print("checks:", json.dumps(report["checks"], ensure_ascii=False))


if __name__ == "__main__":
    main()
