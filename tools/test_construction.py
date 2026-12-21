"""Cross-module checks for the 2.1 construction contract."""
import json
import unittest
from shapely.geometry import Polygon
import construction as build


def street(name,y,kind="road_local",level=0):
    return dict(id=name,coords=[[0,y],[160,y]],subType=kind,widthM=16,level=level)


def grid_case(gap=56):
    return dict(roads=[street("a",0),street("b",gap)],
                frontages=[dict(id="f",roadId="a",side="left",widthCells=2,depthCells=5)])


class Integration(unittest.TestCase):
    def run_case(self,c):
        prepared,sample=build.prepare(c,{},3)
        result=build.analyze(prepared,sample)
        json.dumps(result,allow_nan=False)
        return result

    def test_spacing(self):
        for d,gap in [([5],56),([4,5],88),([6,6],112)]:
            for yard in [0,8]:
                self.assertEqual(build.spacing(16,16,d,yard),gap+yard)
        for gap,count in [(56,10),(55,0)]:
            self.assertEqual(self.run_case(grid_case(gap))["grid"]["frontages"][0]["count"],count)

    def test_reserved(self):
        c=grid_case()
        c["lots"]=[dict(id="school",entry=[16,8],footprint=[[0,8],[32,8],[32,48],[0,48]])]
        self.assertEqual(self.run_case(c)["grid"]["frontages"][0]["count"],8)

    def test_turn_order(self):
        c=grid_case()
        c["roads"][1]["coords"]=[[0,0],[0,160]]
        c["frontages"].append(dict(id="side",roadId="b",side="right",widthCells=2,depthCells=4))
        for _ in range(2):
            lots=[Polygon(p) for f in self.run_case(c)["grid"]["frontages"] for p in f["footprints"]]
            self.assertTrue(lots)
            for i,a in enumerate(lots):
                for b in lots[:i]:
                    self.assertLess(a.intersection(b).area,1e-6)
            c["frontages"].reverse()

    def test_split_and_override(self):
        r=street("h",0,"road_express")
        r.update(carriagewaysM=[7,7],medianM=2)
        self.assertEqual(build.prepare(dict(roads=[r]),{},3)[0]["roads"][0]["totalM"],16)
        r.update(widthM=17)
        with self.assertRaises(ValueError):
            build.prepare(dict(roads=[r]),{},3)

    def test_open_bend(self):
        c=grid_case()
        c["roads"]=c["roads"][:1]
        c["roads"][0]["coords"]=[[0,0],[100,0],[200,30],[300,100]]
        c["frontages"].append(dict(c["frontages"][0],id="outer",side="right"))
        fs=self.run_case(c)["grid"]["frontages"]
        self.assertEqual(len(fs),2)
        self.assertTrue(all(f["count"] for f in fs))

    def test_no_virtual_interchange(self):
        c=dict(roads=[street("h",0,"road_highway",1),dict(street("r",1),coords=[[80,-50],[80,50]])],
               nodes=[dict(id="a",xy=[80,0],level=1),dict(id="b",xy=[80,0],level=0)],
               trips=[dict(id="car",mode="car",**{"from":"a","to":"b"})])
        self.assertFalse(self.run_case(c)["access"]["trips"][0]["reachable"])

    def test_station_order_and_retired_dependency(self):
        from construction_delta import compare
        from copy import deepcopy
        stops=[dict(id="x",at=[0,0]),dict(id="y",at=[10,0])]
        route=dict(id="bus",stops=stops,viaRoads=["road"])
        old=dict(traffic=dict(features=[route,dict(id="road")]),zoning={})
        new=deepcopy(old)
        new["traffic"]["features"][1]["retirePhase"]=3
        after=new["traffic"]["features"][0]["stops"]
        after.reverse()
        after[0]["at"]=[20,0]
        d=compare(old,new,3)
        self.assertEqual(d["introduced"],[("bus","road")])
        self.assertTrue(d["items"][0]["stopOrderChanged"])
        self.assertAlmostEqual(d["items"][0]["shifts"][0]["metres"],100.5)

    def test_modern(self):
        from construction_examples import examples
        for name,case in examples().items():
            r=self.run_case(case)
            trips={t["id"]:t for t in r["access"]["trips"]}
            self.assertTrue(r["grid"]["frontages"][0]["count"])
            if name=="s2":
                self.assertTrue(trips["transfer"]["reachable"])
            if name=="s4":
                self.assertFalse(trips["noShortcut"]["reachable"])
                self.assertTrue(trips["cargo"]["reachable"])
                for f in r["grid"]["frontages"]:
                    for p in f["footprints"]:
                        self.assertAlmostEqual(Polygon(p).intersection(Polygon(case["exclusions"][0])).area,0)
            if name=="s7":
                self.assertFalse(trips["disconnected"]["reachable"])
                self.assertGreater(trips["accessible"]["distanceM"],trips["stairs"]["distanceM"])

    def test_grade(self):
        from construction_grade import analyze
        from construction_examples import examples
        case=examples()["s7"]
        case.update(lots=[dict(id="plot",footprint=[[0,8],[8,8],[8,40],[0,40]])])
        result=analyze(case,lambda x,y:60+y/10)
        self.assertEqual(result["clearances"][0]["clearanceM"],6)
        self.assertTrue(result["clearances"][0]["sufficient"])
        self.assertEqual(result["lots"][0]["depthRise"],[3.2,3.2])
        self.assertEqual(result["roads"][0]["samples"][0]["crossPct"],-10)
        self.assertIsNone(analyze(case)["lots"][0]["entryGround"])

    def test_links(self):
        from construction_access import analyze
        from construction_examples import examples
        c=examples()["s2"]
        c["bannedTurns"]=[{"via":"corner","in":"exit-corner","out":"corner-cross"}]
        self.assertFalse(analyze(c)["trips"][0]["reachable"])
        c["links"][1]["modes"].append("freight")
        self.assertTrue(analyze(c)["freightWalkConflicts"])

    def test_compare_runs(self):
        from copy import deepcopy
        case=grid_case()
        a=dict(self.run_case(case),inputs=dict(phase=3,contentHash="hash",sha256="a",
            terrain=None,assets={},carto=None,synthetic=True),scenario=dict(scope="P",serviceGoal="walk"))
        b=deepcopy(a)
        b["grid"]["frontages"][0]["count"]-=1
        self.assertEqual(build.compare_runs(a,b)["frontages"][0]["id"],"f")
        b["inputs"]["phase"]=4
        with self.assertRaises(ValueError):
            build.compare_runs(a,b)

    def test_depot_block_retirement(self):
        from construction_delta import compare
        c=dict(traffic=dict(features=[dict(id="depot",blockRef="site")]),
               zoning=dict(blocks=[dict(id="site",phase=1,retirePhase=2)]))
        self.assertFalse(compare(c,c,1)["retainedMissing"])
        self.assertEqual(compare(c,c,2)["retainedMissing"],[("depot","site")])

    def test_preserve_hole(self):
        p=Polygon([(0,0),(12,0),(12,12),(0,12)],holes=[[(1,1),(9,1),(9,9),(1,9)]])
        parts=list(build.simple_parts(p))
        self.assertAlmostEqual(sum(g.area for g in parts),p.area)
        self.assertFalse(any(g.interiors for g in parts))


if __name__=="__main__":
    unittest.main()
