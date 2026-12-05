import { z } from 'zod';
import { ModuleSchema, moduleHash } from '../core/module';
import { emptyProject, ZERO_POSE, evalCtxOf } from '../core/store';
import { buildCutlist } from './exporter';
import { layoutCabinet, type EntityPlacement } from '../core/layout';

const finite = z.number().finite();
const Vec = z.tuple([finite,finite,finite]);
const Pair = z.tuple([finite,finite]);
const ObjectSchema = z.object({
 sourceId:z.string().min(1).max(200),sourcePath:z.string().min(1).max(20000),name:z.string().max(20000),
 vertices:z.array(Vec).max(500000), faces:z.array(z.array(z.array(z.number().int().nonnegative()).min(3)).min(1)).max(500000),
 materials:z.array(z.string().max(20000)).max(5000),hidden:z.boolean(),
 box:z.object({size:z.tuple([finite.positive(),finite.positive(),finite.positive()]),center:Vec}).nullable(),
 issues:z.array(z.string()),nativeMatrix:z.array(finite).nullable().optional(),mirrored:z.boolean().optional(),
 attributes:z.record(z.unknown()).optional(),definitionName:z.string().optional(),containerSourcePath:z.string().optional(),
}).strict().superRefine((o,ctx)=>{
 if (o.faces.some(face=>face.some(r=>r.some(i=>i>=o.vertices.length))))
  ctx.addIssue({code:'custom',message:'面索引超出真实顶点数组'});
 if(o.box){
  const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity];
  for(const p of o.vertices)for(let i=0;i<3;i++){lo[i]=Math.min(lo[i]!,p[i]!);hi[i]=Math.max(hi[i]!,p[i]!);}
  if(lo.some((v,i)=>Math.abs(hi[i]!-v-o.box!.size[i]!)>1e-4||Math.abs((hi[i]!+v)/2-o.box!.center[i]!)>1e-4))
   ctx.addIssue({code:'custom',message:'已证明外包与实际顶点不一致'});
 }
});
export const DesignDraftSchema=z.object({
 format:z.literal('dsh-design-draft'),version:z.literal(1),
 source:z.object({name:z.string(),sha256:z.string().regex(/^[0-9a-f]{64}$/),format:z.enum(['skp','dxf']),
  parser:z.object({name:z.string(),version:z.string()}),fileVersion:z.string(),unit:z.string(),toMm:finite.positive(),
  unitOrigin:z.string().optional(),declaredUnitCode:z.number().int().optional()}).strict(),
 coordinateSystem:z.literal('mm:X-right,Y-up,Z=-sourceY'),objects:z.array(ObjectSchema).max(5000),
 drawing:z.array(z.object({type:z.enum(['line','polyline','text','circle','arc']),sourcePath:z.string(),layer:z.string(),
  points:z.array(Pair).optional(),point:Pair.optional(),text:z.string().optional(),closed:z.boolean().optional(),hasArc:z.boolean().optional(),
  center:Pair.optional(),radius:finite.nonnegative().optional(),start:finite.optional(),end:finite.optional()}).strict()).max(50000),
 issues:z.array(z.string()),diagnostics:z.array(z.record(z.unknown())),inventory:z.record(z.number().int().nonnegative()),
}).strict().superRefine((d,ctx)=>{
 const ids=new Set<string>();
 for(const o of d.objects){if(ids.has(o.sourceId))ctx.addIssue({code:'custom',message:`重复来源ID：${o.sourceId}`});ids.add(o.sourceId);}
});
export type DesignDraft=z.infer<typeof DesignDraftSchema>;
export interface ReviewPanel {
 sourceId:string;sourcePath:string;entityId:string;name:string;length:number;width:number;thickness:number;
 material:string|null;materialStatus:'source-text-only'|'unresolved';grain:null;edgeband:null;
 axesDescription:string;center:[number,number,number];
}
export interface DesignReview {
 status:'geometry-review-only';productionReady:false;draft:DesignDraft;
 panels:ReviewPanel[];excluded:{sourceId:string;reason:string}[];pending:string[];
 view:{cabinets:{id:string;entities:EntityPlacement[]}[]};
}
const literal=(n:number)=>n.toFixed(8).replace(/\.?0+$/,'')||'0';
/** 原型只返回识别草稿/成品几何，不暴露可直接走生产的module/project/NC输入。 */
export function buildDesignReview(raw:unknown):DesignReview {
 const draft=DesignDraftSchema.parse(raw),excluded:DesignReview['excluded']=[];
 const choices=draft.objects.flatMap(o=>{
  if(o.hidden){excluded.push({sourceId:o.sourceId,reason:'隐藏对象，仅保留原几何'});return [];}
  if(!o.box){excluded.push({sourceId:o.sourceId,reason:'非完整轴对齐矩形实体或位姿未支持；原几何保留'});return [];}
  const s=o.box.size;const axis=s.indexOf(Math.min(...s));const other=s.filter((_,i)=>i!==axis);
  if(s[axis]!>60||s[axis]!*2>=Math.min(...other)){
   excluded.push({sourceId:o.sourceId,reason:'未得到唯一薄板厚度候选，待确认对象用途'});return [];
  }
  const [li,wi,orient,description]=axis===0?[1,2,'side','几何L沿世界Y，W沿世界Z；纹向未定'] as const
   :axis===1?[0,2,'horizontal','几何L沿世界X，W沿世界Z；纹向未定'] as const
   :[0,1,'upright','几何L沿世界X，W沿世界Y；纹向未定'] as const;
  return [{o,axis,li,wi,orient,description}];
 });
 const result:DesignReview={status:'geometry-review-only',productionReady:false,draft,panels:[],excluded,
  pending:['板件用途/柜体归属','实际材质与板厚','几何板轴与纹向','逐板封边','加工面/BAN原生声明','连接/五金/孔槽'],view:{cabinets:[]}};
 if(!choices.length)return result;
 const mod=ModuleSchema.parse({id:`import_${draft.source.sha256.slice(0,16)}`,name:`导入核对：${draft.source.name}`,
  version:1,doc:'外部几何只读核对快照；零封边/free仅为内部求值占位，不是生产确认。',params:{},
  panels:choices.map(({o,li,wi,axis,orient},i)=>({id:`p_${i}_${o.sourceId.replace(/[^a-z0-9_]/g,'_')}`,
   name:o.name,thickness:literal(o.box!.size[axis]!),material:o.materials.join(' / ')||'待确认材质',
   size:{L:literal(o.box!.size[li]!),W:literal(o.box!.size[wi]!)},grain:'free',edgeband:{F:0,B:0,L:0,R:0},qty:1,
   pose:{center:{x:literal(o.box!.center[0]),y:literal(o.box!.center[1]),z:literal(o.box!.center[2])},orient},kind:'deco'}))});
 const id=`导入_${draft.source.sha256.slice(0,10)}`;
 const state=emptyProject();state.edgebandThick=0;state.edgebandFollow=0;
 state.order=[id];state.cabinets[id]={id,moduleId:mod.id,moduleVersion:mod.version,moduleHash:moduleHash(mod),params:{},instance:{...ZERO_POSE}};
 const panels=buildCutlist(state,new Map([[mod.id,mod]]));
 const entities=layoutCabinet(mod,id,{},evalCtxOf(state));
 result.panels=panels.map((p,i)=>{const c=choices[i]!;return {sourceId:c.o.sourceId,sourcePath:c.o.sourcePath,entityId:p.panelId,name:p.name,
  length:p.length,width:p.width,thickness:p.thickness,material:c.o.materials.length?c.o.materials.join(' / '):null,
  materialStatus:c.o.materials.length?'source-text-only':'unresolved',grain:null,edgeband:null,
  axesDescription:c.description,center:[...c.o.box!.center]};});
 result.view.cabinets=[{id,entities}];
 return result;
}
/** 明确不同于生产cutlist.csv；不出现猜测的纹向/封边或开料尺寸。 */
export function reviewCsv(review:DesignReview):string {
 const cell=(value:unknown)=>{
  let s=String(value??'待确认');if(/^[=+@\-\t\r]/.test(s))s="'"+s;
  return /[",\n\r]/.test(s)?`"${s.replace(/"/g,'""')}"`:s;
 };
 const rows=[['成品几何核对：不可作为开料或机床文件'],['来源ID','实体ID','名称','成品几何L_mm','成品几何W_mm','几何厚度_mm','材质原文_待核','板轴说明']];
 for(const p of review.panels)rows.push([p.sourceId,p.entityId,p.name,String(p.length),String(p.width),String(p.thickness),p.material??'待确认',p.axesDescription]);
 return rows.map(row=>row.map(cell).join(',')).join('\n')+'\n';
}
