#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Compatibility wrapper: keep the historical command working.

The real build now lives in tools/build.py.  It reads content/*.json and writes
data/*.js plus manifest.json.  Prefer calling `python tools/build.py` directly.
"""
import os
import subprocess
import sys

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD = os.path.join(BASE_DIR, "tools", "build.py")


def main():
    return subprocess.call([sys.executable, BUILD])


if __name__ == "__main__":
    sys.exit(main())
