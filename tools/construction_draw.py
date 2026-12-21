"""Offline plan and section sheet. Distances in metres."""
from shapely.geometry import LineString
from shapely import get_parts


def render(case,report,output):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    import numpy as np
    from matplotlib import font_manager
    from matplotlib.patches import Patch
    colors=["#2a7c75","#d98851","#7670a6","#a65d68"]
    ink="#1c3845"
    available={f.name for f in font_manager.fontManager.ttflist}
    font=next((f for f in ["Microsoft YaHei","Noto Sans CJK SC","SimHei"] if f in available),"DejaVu Sans")
    with plt.rc_context({"font.family":font,"axes.spines.top":False,"axes.spines.right":False,
                         "axes.labelcolor":ink,"text.color":ink,"font.size":9}):
        fig,axes=plt.subplots(2,2,figsize=(13,8),gridspec_kw={"height_ratios":[1.5,1]})
        (plan,zoom),(cross,profile)=axes
        fig.subplots_adjust(top=.86,bottom=.09,left=.07,right=.96,wspace=.24,hspace=.45)
        roads={r["id"]:r for r in case["roads"]}
        rid=case.get("focusRoad",next(iter(roads),None))
        r=roads.get(rid)
        nodes={n["id"]:n for n in case["nodes"]}
        focus=nodes.get(case.get("focusNode"),next(iter(nodes.values()),None))
        fig.text(.06,.943,"宣彤   /   街坊施工推演",weight="bold",size=18)
        fig.text(.96,.95,"2.1     ·     "+("模拟场景" if report["inputs"].get("synthetic") else "几何估算")+"     /     单位 m",ha="right")
        for ax in (plan,zoom):
            ax.set_aspect("equal",adjustable="box")
            ax.set_facecolor("#f5f3ed")
            for pts in case.get("exclusions",[]):
                ax.fill(*zip(*pts),color="#e4d5c0",lw=0)
            for road in sorted(roads.values(),key=lambda x:x["level"]):
                line=LineString(road["coords"])
                for p in get_parts(line.buffer(road["widthM"]/2,cap_style=2)):
                    ax.fill(*p.exterior.xy,color="#637684" if road["level"] else "#bdc8c9",lw=0)
                ax.plot(*line.xy,color="white",ls="--",lw=.8)
            for j,f in enumerate(report["grid"]["frontages"]):
                for pts in f["footprints"]:
                    ax.fill(*zip(*pts),fc=colors[j%4],ec="white",lw=.6)
            for lot in case["lots"]:
                ax.fill(*zip(*lot["footprint"]),fc="#b69a66")
                if lot.get("entry"):
                    ax.plot(*lot["entry"],marker="^",color=ink)
            for edge in case["links"]:
                a,b=[nodes[edge[k]]["xy"] for k in ("from","to")]
                ax.plot(*zip(a,b),color="#ba5542" if "freight" in edge["modes"] else "#15587c",lw=1.6)
            for i,n in enumerate(nodes.values()):
                ax.plot(*n["xy"],"o",color=ink,ms=4)
                if ax==zoom:
                    ax.annotate(n["id"]+" L"+str(n.get("level",0)),n["xy"],xytext=(5,6+11*(i%3)),
                                textcoords="offset points",bbox=dict(facecolor="white",alpha=.85,edgecolor="none"))
        if roads:
            xs,ys=zip(*(pt for item in roads.values() for pt in item["coords"]))
            plan.set(xlim=(min(xs)-65,max(xs)+65),ylim=(min(ys)-65,max(ys)+65))
        plan.set_title("01   逐侧排布   /   北 ↑",loc="left")
        if report["grid"]["frontages"]:
            plan.legend(handles=[Patch(color=colors[j%4],label=f["id"]+" × "+str(f["count"]))
                             for j,f in enumerate(report["grid"]["frontages"][:4])],ncol=2,loc="upper left",fontsize=8)
        zoom.set_title("02   接点放大   /   线位相交需另核分层",loc="left")
        if focus or r:
            x,y=focus["xy"] if focus else r["coords"][0]
            zoom.set(xlim=(x-65,x+65),ylim=(y-48,y+48))
        cross.set_title("03   目标横断   /   "+str(rid),loc="left")
        profile.set_title("04   道路纵断   /   "+str(rid),loc="left")
        if r:
            w=r["widthM"]
            cross.barh(0,w,left=-w/2,color="#bdc8c9")
            cross.text(0,0,f"{w:g} m",ha="center")
            for j,f in enumerate(case["frontages"]):
                if f["roadId"]==rid:
                    d=f["depthCells"]*8
                    start=-w/2-d if f["side"]=="left" else w/2
                    cross.barh(0,d,left=start,color=colors[j%4])
                    cross.text(start+d/2,0,f"{d} m",color="white",ha="center")
            samples=next((a["samples"] for a in report["grade"]["roads"] if a["id"]==rid),[])
            for key,label,color in [("ground","地面",ink),("design","设计",colors[1])]:
                if any(p[key] is not None for p in samples):
                    profile.plot([p["s"] for p in samples],[np.nan if p[key] is None else p[key] for p in samples],
                                 label=label,color=color,lw=2)
                else:
                    profile.text(.03,.86 if key=="ground" else .73,label+"高程未知",transform=profile.transAxes)
            if profile.lines:
                profile.legend(loc="lower right")
        cross.set(yticks=[],ylim=(-1,1),xlabel="距中心线")
        profile.set(xlabel="桩号",ylabel="标高")
        profile.grid(alpha=.25)
        fig.savefig(output,dpi=130)
        plt.close(fig)
