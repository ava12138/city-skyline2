#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Read/write the content datasets, with large zoning collections sharded.

The canonical zoning layout is:
  content/zoning.json             meta / phases / zoneTypes / facilityLayers
  content/zoning.blocks.json      blocks[]
  content/zoning.facilities.json  facilities[]

`load_dataset()` always returns the composed object the API and validator
expect, so only the write path needs to know about the shards.  Writes only
touch files whose bytes actually changed; editing one block no longer rewrites
the 1.7 MB block array or the unrelated facility shard.
"""
import json
import os

ZONING_COLLECTIONS = ("blocks", "facilities")
ZONING_META_FILE = "zoning.json"


def zoning_shard_path(root, collection):
    return os.path.join(root, "zoning.%s.json" % collection)


def load_json(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def write_json(path, value):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(value, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def write_json_if_changed(path, value):
    if os.path.exists(path):
        try:
            if load_json(path) == value:
                return False
        except (OSError, ValueError):
            pass
    write_json(path, value)
    return True


def load_zoning(root):
    zoning = load_json(os.path.join(root, ZONING_META_FILE))
    for collection in ZONING_COLLECTIONS:
        shard = zoning_shard_path(root, collection)
        if os.path.exists(shard):
            zoning[collection] = load_json(shard)
    return zoning


def load_dataset(root, name):
    if name == "zoning":
        return load_zoning(root)
    return load_json(os.path.join(root, name + ".json"))


def load_content(root):
    return {
        name: load_dataset(root, name)
        for name in ("strategy", "traffic", "zoning")
    }


def save_dataset(root, name, value):
    """Write only the changed zoning shard (or the whole small dataset)."""
    if name != "zoning":
        write_json_if_changed(os.path.join(root, name + ".json"), value)
        return
    meta = {
        key: item
        for key, item in value.items()
        if key not in ZONING_COLLECTIONS
    }
    write_json_if_changed(os.path.join(root, ZONING_META_FILE), meta)
    for collection in ZONING_COLLECTIONS:
        if collection in value:
            write_json_if_changed(zoning_shard_path(root, collection), value[collection])


def split_zoning(root):
    """One-time migration: move blocks/facilities out of zoning.json."""
    value = load_zoning(root)
    save_dataset(root, "zoning", value)
    return value
