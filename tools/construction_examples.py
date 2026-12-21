"""Synthetic reasoning fixtures only. No coordinates from the active plan."""
def road(key,points,width=16,level=0,kind="road_local"):
    return dict(id=key,coords=points,widthM=width,level=level,subType=kind)


def graph(positions,edges,requests):
    nodes=[dict(id=k,xy=[x,y],level=z) for k,(x,y,z) in positions.items()]
    links=[dict(id=a+"-"+b,kind=kind,modes=modes.split(),**{"from":a,"to":b})
           for a,b,kind,modes in edges]
    trips=[dict(id=k,mode=m,**{"from":a,"to":b}) for k,m,a,b in requests]
    return dict(nodes=nodes,links=links,trips=trips)


def front(r,side,w,d):
    return dict(id=r+"-"+side,roadId=r,side=side,widthCells=w,depthCells=d)


def examples():
    walk="walk accessible"
    s2=dict(roads=[road("station",[[0,0],[240,0]],24,kind="road_collector"),
                   road("street",[[0,96],[240,96]]),road("axis",[[120,-50],[120,140]])],
            frontages=[front("station","left",3,4),front("street","right",2,4)],
            lots=[dict(id="hall",entry=[60,-12],footprint=[[30,-12],[90,-12],[90,-52],[30,-52]])],
            focusNode="corner",**graph({"exit":(60,-12,0),"corner":(108,-12,0),
                    "cross":(108,12,0),"court":(108,96,0)},
                    [("exit","corner","street",walk),("corner","cross","crossing",walk),
                     ("cross","court","street",walk)],[("transfer","walk","exit","court")]))
    s4=dict(roads=[road("campus",[[0,0],[240,0]]),road("freight",[[0,156],[240,156]],32,kind="road_collector")],
            frontages=[front("campus","left",3,4)],
            exclusions=[[[80,8],[160,8],[160,120],[80,120]]],
            **graph({"gate":(120,8,0),"court":(120,112,0),"port":(0,156,0),"dock":(230,156,0)},
                    [("gate","court","street",walk),("port","dock","street","freight car")],
                    [("school","walk","gate","court"),("cargo","freight","port","dock"),
                     ("noShortcut","freight","dock","court")]))
    s7=dict(roads=[road("lower",[[0,0],[240,0]]),
                   road("upper",[[120,-80],[120,80]],29,1,"road_express")],
            frontages=[front("lower","left",2,4)],
            **graph({"low":(120,0,0),"high":(120,0,1),"stairs":(132,0,1),
                     "ramp":(192,0,1),"island":(120,0,2)},
                    [("low","stairs","stairs","walk"),("stairs","high","street",walk),
                     ("low","ramp","ramp",walk),("ramp","high","street",walk)],
                    [("stairs","walk","low","high"),("accessible","accessible","low","high"),
                     ("disconnected","walk","low","island")]))
    s2["nodes"][1].update(crossing=True,waiting=True,approaches={
        "exit-corner":dict(lanes=1,queueM=18,storageM=15)})
    s7["roads"][1].update(design=[[0,70],[160,70]],structure="bridge")
    s7["clearances"]=[dict(upper="upper",lower="lower",xy=[120,0],deckM=2,requiredM=5)]
    for c in (s2,s4,s7):
        c["roads"][0]["design"]=[[0,60],[120,62],[240,62]]
    return dict(s2=s2,s4=s4,s7=s7)
