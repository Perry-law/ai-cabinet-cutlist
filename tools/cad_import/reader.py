"""Local-only CAD/SKP -> source geometry draft. No manufacturing defaults or output."""
from __future__ import annotations
import collections, hashlib, json, math, sys, importlib.metadata
from pathlib import Path
MAX_FILE=64*1024*1024
MAX_OBJECTS=5000
MAX_VERTICES=500000
MAX_FACES=500000
UNITS={'mm':1.0,'cm':10.0,'m':1000.0,'inch':25.4}
class ImportFailure(Exception):
 def __init__(self,code,message):super().__init__(message);self.code=code

def clean(x):
 x=float(x)
 if not math.isfinite(x):raise ImportFailure('NON_FINITE','几何含非有限坐标')
 return 0.0 if abs(x)<1e-10 else round(x,8)
def point(p,factor):return [clean(p[0]*factor),clean(p[2]*factor),clean(-p[1]*factor)]
def object_id(path):return 'o_'+hashlib.sha256(path.encode()).hexdigest()[:20]

def detect_box(vertices,faces):
 """Prove every bounding plane is exactly covered, with no internal/slanted faces."""
 from shapely.geometry import Polygon, box
 from shapely.ops import unary_union
 if len(vertices)<8 or len(faces)<6:return None
 lo=[min(p[i] for p in vertices) for i in range(3)];hi=[max(p[i] for p in vertices) for i in range(3)]
 size=[hi[i]-lo[i] for i in range(3)];tol=max(1e-6,max(size)*1e-8)
 if min(size)<=tol:return None
 planes=collections.defaultdict(list)
 try:
  for rings in faces:
   pts=[vertices[i] for ring in rings for i in ring]
   if not pts:return None
   matches=[(axis,side) for axis in range(3) for side,value in enumerate([lo[axis],hi[axis]]) if all(abs(p[axis]-value)<=tol for p in pts)]
   if len(matches)!=1:return None
   axis,side=matches[0];uv=[i for i in range(3) if i!=axis]
   rr=[[(vertices[i][uv[0]],vertices[i][uv[1]]) for i in ring] for ring in rings]
   poly=Polygon(rr[0],rr[1:])
   if not poly.is_valid or poly.area<=tol*tol:return None
   planes[(axis,side)].append(poly)
  for axis in range(3):
   uv=[i for i in range(3) if i!=axis];rect=box(lo[uv[0]],lo[uv[1]],hi[uv[0]],hi[uv[1]])
   for side in range(2):
    polys=planes[(axis,side)]
    if not polys:return None
    union=unary_union(polys)
    if union.symmetric_difference(rect).area>max(tol*tol,rect.area*1e-8):return None
    # overlapping duplicate faces indicate an invalid shell, not a larger solid.
    if sum(p.area for p in polys)-union.area>max(tol*tol,rect.area*1e-8):return None
 except (ValueError,IndexError,TypeError):return None
 return {'size':[clean(x) for x in size],'center':[clean((lo[i]+hi[i])/2) for i in range(3)]}

def split_solids(vertices,faces):
 """Split only disconnected source topology; never cut a connected cabinet by guesswork."""
 parent=list(range(len(vertices)))
 def root(i):
  while parent[i]!=i:parent[i]=parent[parent[i]];i=parent[i]
  return i
 for face in faces:
  ids=[i for ring in face for i in ring]
  for i in ids[1:]:parent[root(i)]=root(ids[0])
 groups=collections.defaultdict(list)
 for face in faces:groups[root(face[0][0])].append(face)
 for group in groups.values():
  ids=sorted({i for face in group for ring in face for i in ring});remap={old:i for i,old in enumerate(ids)}
  yield ids[0],[vertices[i] for i in ids],[[[remap[i] for i in ring] for ring in face] for face in group]

def emit_object(out,path,name,vertices,faces,materials=(),hidden=False,split=False,**extra):
 if split:
  solids=list(split_solids(vertices,faces))
  if len(solids)>1:
   for index,vs,ff in solids:
    emit_object(out,f'{path}/solid{index}',f'{name or "未命名对象"} · 实体{index}',vs,ff,materials,hidden,containerSourcePath=path,**extra)
   return
 if not faces:return
 if len(out['objects'])>=MAX_OBJECTS:raise ImportFailure('OBJECT_LIMIT','对象数超过原型上限5000，未截断出单')
 out['_vertices']+=len(vertices);out['_faces']+=len(faces)
 if out['_vertices']>MAX_VERTICES or out['_faces']>MAX_FACES:raise ImportFailure('GEOMETRY_LIMIT','几何量超过原型上限，未截断出单')
 bounds=detect_box(vertices,faces)
 out['objects'].append({'sourceId':object_id(path),'sourcePath':path,'name':name or '未命名对象',
  'vertices':vertices,'faces':faces,'materials':sorted(set(materials)),'hidden':bool(hidden),
  'box':bounds,'issues':[] if bounds else ['NON_BOX_OR_UNSUPPORTED_POSE'],**extra})

def read_skp(path,out):
 from openskp import SkpFile
 from openskp._core import multiply_matrices,transform_point
 model=SkpFile.open(str(path)).parse()
 out['source'].update(parser={'name':'openskp','version':importlib.metadata.version('openskp')},fileVersion=model.version,unit='inch',toMm=25.4)
 hidden_layers={l.name for l in model.layers if l.hidden}
 mats=model.materials_by_id
 def walk(d,prefix,mat=None,matrix=None,hidden=False,stack=(),attrs=None,depth=0,instance_name=""):
  if depth>64:raise ImportFailure('DEPTH_LIMIT','组件嵌套超过64层')
  if d.id in stack:raise ImportFailure('COMPONENT_CYCLE','组件引用存在循环，拒绝不完整读取')
  if d.faces:
   used_edges={eid for f in d.faces.values() for loop in f.loops for eid,_ in loop}
   keys=sorted({v for eid in used_edges for v in (d.edges[eid].v1_id,d.edges[eid].v2_id)});indices={k:i for i,k in enumerate(keys)}
   vs=[point(transform_point((d.vertices[k].x,d.vertices[k].y,d.vertices[k].z),matrix),25.4) for k in keys]
   faces=[];material_names=set()
   for face in d.faces.values():
    loops=[]
    for loop in face.loops:
     ring=[];end=None
     for edge_id,orient in loop:
      e=d.edges.get(edge_id)
      if not e:raise ImportFailure('BROKEN_FACE','面环引用缺失边')
      a,b=(e.v1_id,e.v2_id) if orient==1 else (e.v2_id,e.v1_id)
      if end is not None and a!=end:raise ImportFailure('BROKEN_FACE','面边序不连续')
      ring.append(indices[a]);end=b
     if not ring or indices[end]!=ring[0]:raise ImportFailure('BROKEN_FACE','面环不闭合')
     loops.append(ring)
    faces.append(loops)
    for mid in [face.material_id if face.material_id is not None else mat,face.back_material_id]:
     if mid is not None and mid in mats:material_names.add(mats[mid].name)
   det=1 if not matrix else (matrix[0]*(matrix[4]*matrix[8]-matrix[5]*matrix[7])-matrix[1]*(matrix[3]*matrix[8]-matrix[5]*matrix[6])+matrix[2]*(matrix[3]*matrix[7]-matrix[4]*matrix[6]))
   emit_object(out,prefix,instance_name or d.name,vs,faces,material_names,hidden,split=True,nativeMatrix=matrix,mirrored=det<0,attributes=attrs or {},definitionName=d.name)
  for i,instance in enumerate(d.instances):
   child=model.definitions.get(instance.ref_idx)
   if child is None:raise ImportFailure('MISSING_DEFINITION','实例引用缺失组件定义')
   next_path=f'{prefix}/i{i}:{instance.guid or instance.ref_idx}'
   walk(child,next_path,instance.material_id if instance.material_id is not None else mat,
    multiply_matrices(matrix,instance.matrix),hidden or instance.hidden or instance.layer in hidden_layers,
    (*stack,d.id),instance.attribute_dictionaries,depth+1,instance.name)
 walk(model.root,'skp/root')
 out['inventory']={'definitions':len(model.definitions),'objects':len(out['objects'])}
 if not out['objects']:out['issues'].append('NO_SURFACE_GEOMETRY')

def read_dxf(path,out,unit):
 import ezdxf
 from ezdxf import units
 doc=ezdxf.readfile(path)
 code=int(doc.header.get('$INSUNITS',0))
 if unit is not None and unit not in UNITS:raise ImportFailure('BAD_UNIT','单位只支持mm/cm/m/inch')
 if unit is not None:factor=UNITS[unit];label=unit;origin='user-override'
 else:
  if code==0:raise ImportFailure('UNIT_REQUIRED','DXF未声明单位，请明确选择mm/cm/m/inch，不能猜mm')
  try:factor=units.conversion_factor(code,4);label=units.unit_name(code)
  except Exception as e:raise ImportFailure('UNIT_REQUIRED',f'DXF单位不支持：{code}') from e
  origin='INSUNITS'
 out['source'].update(parser={'name':'ezdxf','version':importlib.metadata.version('ezdxf')},fileVersion=doc.dxfversion,unit=label,toMm=factor,unitOrigin=origin,declaredUnitCode=code)
 inventory=collections.Counter();unsupported=collections.Counter()
 def draw(kind,**attrs):
  if len(out['drawing'])>=50000:raise ImportFailure('DRAWING_LIMIT','图元超过50000，未截断读取')
  out['drawing'].append({'type':kind,**attrs})
 def group(entities,prefix,depth=0,stack=(),display_name='modelspace'):
  if depth>64:raise ImportFailure('DEPTH_LIMIT','DXF块嵌套超过64层')
  points=[];faces=[]
  for i,e in enumerate(entities):
   typ=e.dxftype();inventory[typ]+=1
   location=f'{prefix}/{typ}:{e.dxf.handle or i}'
   if typ=='INSERT':
    if e.dxf.name in stack:raise ImportFailure('COMPONENT_CYCLE','DXF块循环引用')
    refs=list(e.multi_insert()) if e.mcount>1 else [e]
    for j,ref in enumerate(refs):
     skipped=[]
     virtual=list(ref.virtual_entities(skipped_entity_callback=lambda item,why:skipped.append((item.dxftype(),why))))
     if skipped:raise ImportFailure('TRANSFORM_UNSUPPORTED',f'块变换丢失实体：{skipped[:3]}')
     group(virtual,f'{location}/instance{j}',depth+1,(*stack,e.dxf.name),e.dxf.name)
   elif typ=='3DFACE':
    v=list(e.wcs_vertices(close=False));v=v[:3] if len(v)==4 and v[2].isclose(v[3]) else v
    start=len(points);points.extend(point(p,factor) for p in v);faces.append([list(range(start,start+len(v)))])
   elif typ=='LWPOLYLINE':
    has_arc=any(abs(p[4])>1e-12 for p in e.get_points())
    verts=list(e.vertices_in_wcs());thick=float(e.dxf.thickness)
    preview=verts
    if has_arc:
     from ezdxf.path import make_path
     preview=list(make_path(e).flattening(distance=0.2/factor,segments=4))
     if len(preview)>100000:raise ImportFailure('DRAWING_LIMIT','弧预览细分超过100000点')
    draw('polyline',sourcePath=location,points=[[clean(p.x*factor),clean(p.y*factor)] for p in preview],closed=bool(e.closed),hasArc=has_arc,layer=e.dxf.layer)
    if e.closed and not has_arc and thick:
     normal=e.dxf.extrusion;world=verts+[p+normal*thick for p in verts];n=len(verts)
     shell=[[list(range(n-1,-1,-1))],[list(range(n,2*n))]]+[[[j,(j+1)%n,(j+1)%n+n,j+n]] for j in range(n)]
     emit_object(out,location,e.dxf.layer,[point(p,factor) for p in world],shell)
    elif has_arc:unsupported['LWPOLYLINE_ARC']+=1
   elif typ=='LINE':
    draw('line',sourcePath=location,points=[[clean(p.x*factor),clean(p.y*factor)] for p in [e.dxf.start,e.dxf.end]],layer=e.dxf.layer)
   elif typ in ('TEXT','MTEXT'):
    text=e.dxf.text if typ=='TEXT' else e.plain_text()
    p=e.dxf.insert;draw('text',sourcePath=location,text=text[:4000],point=[clean(p.x*factor),clean(p.y*factor)],layer=e.dxf.layer)
   elif typ in ('ARC','CIRCLE'):
    c=e.dxf.center
    draw('arc' if typ=='ARC' else 'circle',sourcePath=location,center=[clean(c.x*factor),clean(c.y*factor)],radius=clean(e.dxf.radius*factor),start=float(e.dxf.start_angle) if typ=='ARC' else 0,end=float(e.dxf.end_angle) if typ=='ARC' else 360,layer=e.dxf.layer)
   else:unsupported[typ]+=1
  if faces:emit_object(out,prefix,display_name,points,faces)
 group(doc.modelspace(),'dxf/modelspace')
 out['inventory']=dict(inventory)
 if unsupported:out['diagnostics'].append({'code':'DXF_ENTITIES_NOT_RECONSTRUCTED','counts':dict(unsupported)})
 if not out['objects']:out['issues'].append('TWO_D_DRAWING_NEEDS_STRUCTURE')

def inspect_file(path,unit_override=None):
 path=Path(path)
 ext=path.suffix.lower()
 if ext=='.dwg':raise ImportFailure('DWG_CONVERTER_REQUIRED','DWG转换器尚未接入；请先提供DXF，不会将DWG冒充DXF读取')
 if ext not in ('.skp','.dxf'):raise ImportFailure('UNSUPPORTED_FORMAT','仅支持SKP/DXF')
 if path.stat().st_size>MAX_FILE:raise ImportFailure('FILE_LIMIT','文件超过64MiB原型上限')
 data=path.read_bytes()
 out={'format':'dsh-design-draft','version':1,'source':{'name':path.name,'sha256':hashlib.sha256(data).hexdigest(),'format':ext[1:]},'coordinateSystem':'mm:X-right,Y-up,Z=-sourceY','objects':[],'drawing':[],'issues':[],'diagnostics':[],'_vertices':0,'_faces':0}
 if ext=='.skp':read_skp(path,out)
 else:read_dxf(path,out,unit_override)
 del out['_vertices'];del out['_faces']
 return out

if __name__=='__main__':
 try:
  result=inspect_file(sys.argv[1],sys.argv[2] if len(sys.argv)>2 else None)
  json.dump({'ok':True,'draft':result},sys.stdout,ensure_ascii=False,allow_nan=False,separators=(',',':'))
 except Exception as e:
  json.dump({'ok':False,'error':{'code':getattr(e,'code','PARSE_FAILED'),'message':str(e)[:2000]}},sys.stdout,ensure_ascii=False,allow_nan=False)
  sys.exit(1)
