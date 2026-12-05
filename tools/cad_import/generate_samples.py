from pathlib import Path
import openskp,ezdxf,json,math,sys
if len(sys.argv)!=2: raise SystemExit('用法：python generate_samples.py 全新样例目录')
out=Path(sys.argv[1]);out.mkdir(parents=True,exist_ok=False)
b=openskp.create();mat=b.add_material('示例木色',(175,133,91,255))
faces=[[0,3,2,1],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]]
# 600宽720高400深六板柜，明确硬编码的几何样例，不是实单gold/工艺确认。
parts=[('左侧',18,400,720,(0,0,0)),('右侧',18,400,720,(582,0,0)),('底板',564,400,18,(18,0,0)),('顶板',564,400,18,(18,0,702)),('背板',564,18,684,(18,0,18)),('层板',564,382,18,(18,18,350))]
defs=[]
for name,x,y,z,translation in parts:
 with b.add_component_definition(name) as d:
  vs=[[0,0,0],[x,0,0],[x,y,0],[0,y,0],[0,0,z],[x,0,z],[x,y,z],[0,y,z]]
  for face in faces:d.add_face([[v/25.4 for v in vs[i]] for i in face])
 defs.append((d,name,translation))
for d,name,translation in defs:
 b.add_instance(d,name=name,translation=tuple(v/25.4 for v in translation),material=mat)
b.save(str(out/'六板柜_几何样例.skp'))
doc=ezdxf.new();doc.header['$INSUNITS']=4
for name,x,y,z,translation in parts:
 block=doc.blocks.new(name);vs=[[0,0,0],[x,0,0],[x,y,0],[0,y,0],[0,0,z],[x,0,z],[x,y,z],[0,y,z]]
 for face in faces:block.add_3dface([vs[i] for i in face])
 doc.modelspace().add_blockref(name,translation)
doc.saveas(out/'六板柜_几何样例.dxf')
plan=ezdxf.new();plan.header['$INSUNITS']=4
plan.modelspace().add_lwpolyline([(0,0),(600,0),(600,720),(0,720)],close=True)
plan.modelspace().add_line((18,0),(18,720));plan.modelspace().add_line((582,0),(582,720))
plan.modelspace().add_line((18,359),(582,359));plan.modelspace().add_text('600 x 720 FRONT',dxfattribs={'height':25,'insert':(0,760)})
plan.saveas(out/'二维立面_只读图纸.dxf')
print('样例',[(p.name,p.stat().st_size) for p in out.iterdir()])
