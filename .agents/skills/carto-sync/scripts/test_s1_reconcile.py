import sys
import unittest
from pathlib import Path
from shapely.geometry import LineString, box

sys.path.insert(0,str(Path(__file__).resolve().parents[4]/"tools"))
from s1_reconcile import network, parts, stats


class TestJoin(unittest.TestCase):
    def test_geometry(self):
        line=LineString([(0,0),(80,0)])
        src=[(dict(id="a",family="local"),line)]
        dest=[(dict(id="reverse",family="local"),LineString([(80,12),(0,12)])),
              (dict(id="cross",family="local"),LineString([(40,-40),(40,40)])),
              (dict(id="main",family="main"),line)]
        rows=network(src,dest,1)
        self.assertEqual(rows[0]["nearby"],{"reverse":10})
        self.assertEqual(stats(rows)["local"]["withinM"],[0,80,80])
        self.assertEqual(network(src,[],1)[0]["hits"],[0,0,0])

    def test_clip(self):
        self.assertEqual(len(parts(LineString([(0,0),(1,1)]),box(1,1,2,2))),0)
        self.assertEqual(len(parts(LineString([(0,0),(4,0),(4,1),(0,1)]),box(1,-1,2,2))),2)
