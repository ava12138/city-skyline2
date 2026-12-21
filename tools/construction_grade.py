"""Measure ground and explicitly designed profiles independently."""
from math import isfinite
import numpy as np
from shapely.geometry import LineString, Point


def difference(a,b):
    return round(a-b,4) if a is not None and b is not None else None


def analyze(case,sample=None):
    def ground(p):
        v=sample(*p) if sample else None
        return round(float(v),4) if v is not None and isfinite(v) else None
    roads=[]
    axes={}
    controls={}
    def design(rid,s):
        seq=controls[rid]
        if not seq or s<seq[0][0] or s>seq[-1][0]:
            return None
        return round(float(np.interp(s,*zip(*seq))),4)

    for r in case["roads"]:
        rid=r["id"]
        line=axes[rid]=LineString(r["coords"])
        ctrl=controls[rid]=r.get("design",[])
        if ctrl and (len(ctrl)<2 or any(len(pt)!=2 or not all(map(isfinite,pt)) or
                     pt[0]<0 or pt[0]>line.length+1e-5 for pt in ctrl)
                     or any(a[0]>=b[0] for a,b in zip(ctrl,ctrl[1:]))):
            raise ValueError("invalid design chainage: "+rid)
        step=case.get("stepM",8)
        if type(step) is not int or step<1:
            raise ValueError("stepM must be >=1")
        stations=sorted(set([0,line.length]+list(range(0,int(line.length),int(step)))+
                            [p[0] for p in ctrl]))
        pts=[]
        half=r["widthM"]/2
        for s in stations:
            v=line.interpolate(s)
            a,b=line.interpolate(max(0,s-.5)),line.interpolate(min(s+.5,line.length))
            z=ground((v.x,v.y))
            h=design(rid,s)
            left=right=None
            if a.distance(b)>1e-8:
                dx,dy=(b.x-a.x)*half/a.distance(b),(b.y-a.y)*half/a.distance(b)
                left=ground((v.x-dy,v.y+dx))
                right=ground((v.x+dy,v.y-dx))
            row=dict(s=s,xy=[v.x,v.y],ground=z,design=h,left=left,right=right,
                     crossPct=round((right-left)*50/half,3) if None not in (left,right) else None,
                     designMinusGround=difference(h,z),breakPct=None)
            for key in ("ground","design"):
                slope=None
                if pts and row[key] is not None and pts[-1][key] is not None:
                    slope=round(100*(row[key]-pts[-1][key])/(s-pts[-1]["s"]),3)
                row[key+"Pct"]=slope
            if pts:
                row["breakPct"]=difference(row["designPct"],pts[-1]["designPct"])
            pts.append(row)
        slopes=[abs(p["designPct"]) for p in pts if p["designPct"] is not None]
        roads.append(dict(id=rid,samples=pts,maxAbsDesignPct=max(slopes,default=None),
                          overLimitM=[p["s"] for p in pts if p["designPct"] is not None and
                                      abs(p["designPct"])>r["maxSlopePct"]] if "maxSlopePct" in r else None))
    lots=[]
    for lot in case.get("lots",[]):
        verts=lot["footprint"]
        if len(verts)<4:
            raise ValueError("lot requires four corners")
        z=[ground(p) for p in verts[:4]]
        entry=lot.get("entry") or [(a+b)/2 for a,b in zip(*verts[:2])]
        lots.append(dict(id=lot["id"],corners=z,entry=entry,entryGround=ground(entry),
                         estimatedEntry=not bool(lot.get("entry")),frontRise=difference(z[1],z[0]),
                         depthRise=[difference(z[3],z[0]),difference(z[2],z[1])]))
    clearances=[]
    for item in case.get("clearances",[]):
        top,base=item["upper"],item["lower"]
        pt=Point(item["xy"])
        heights=[design(k,axes[k].project(pt)) if axes[k].distance(pt)<.1 else None for k in (top,base)]
        h=difference(*heights)
        clearance=difference(h,item.get("deckM"))
        clearances.append(dict(upper=top,lower=base,clearanceM=clearance,
                               sufficient=clearance>=item["requiredM"] if clearance is not None and "requiredM" in item else None))
    platforms=[]
    for n in case.get("nodes",[]):
        pt=Point(n["xy"])
        matches=[r["id"] for r in case["roads"] if r.get("level",0)==n.get("level",0)
                 and axes[r["id"]].distance(pt)<.1]
        values=[design(k,axes[k].project(pt)) for k in matches]
        platforms.append(dict(id=n["id"],ground=ground(n["xy"]),roads=matches,design=values,
                spreadM=round(max(values)-min(values),3) if len(values)>1 and None not in values else None))
    return dict(roads=roads,lots=lots,clearances=clearances,platforms=platforms)
