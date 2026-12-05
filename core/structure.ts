import { createHash } from 'node:crypto';
import { ModuleSchema, moduleHash, type CabinetModule } from './module';
import { assertModuleCurrent } from './guard';
import { layoutCabinet } from './layout';
import { evalCtxOf, type ProjectState } from './store';
import { StructureStackSchema, type StructureStack, type StructureFeature } from './structure-schema';
export class StructureError extends Error { constructor(message:string){super(message);this.name='StructureError';} }
const stableStringify=(v:unknown):string=>Array.isArray(v)?`[${v.map(stableStringify).join(',')}]`
  :v!==null&&typeof v==='object'?`{${Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+stableStringify((v as Record<string,unknown>)[k])).join(',')}}`:JSON.stringify(v);
const sub=(a:string,b:string)=>`((${a})-(${b}))`;
const add=(a:string,b:string)=>`((${a})+(${b}))`;
const mul=(a:string,b:string)=>`((${a})*(${b}))`;
const div=(a:string,b:string)=>`((${a})/(${b}))`;
const mid=(a:string,b:string)=>div(add(a,b),'2');
type PanelDef=CabinetModule['panels'][number];
/** Feature registry architecture inspired by AIGenFurniture; formulas and DSH adapter are original. */
export function compileStructure(base:CabinetModule,raw:StructureStack,ownerId:string):CabinetModule {
  const stack=StructureStackSchema.parse(raw);
  assertModuleCurrent({id:'结构基线',...stack.base},base);
  if(base.id!==stack.base.moduleId)throw new StructureError('结构基线ID不符');
  const mod=structuredClone(base);mod.panels=[...mod.panels];
  const constraints=[...(mod.constraints??[])],requirements=[...(mod.machiningRequirements??[])];
  const condition=(expr:string,label:string)=>constraints.push({expr,error:`结构部件：${label}`});
  for(const f of stack.features){
    const a=f.region,W=sub(a.right,a.left),H=sub(a.top,a.bottom),D=sub(a.front,a.back),T=f.thickness;
    for(const [n,v] of Object.entries({净宽:W,净高:H,净深:D,厚度:T}))condition(`(${v})>0`,`${f.name}${n}必须为正`);
    const push=(suffix:string,name:string,L:string,PW:string,thick:string,x:string,y:string,z:string,orient:'horizontal'|'front'|'side',kind:PanelDef['kind'])=>{
      const id=`fx_${f.id}_${suffix}`;
      mod.panels.push({id,name:`${f.name}·${name}`,size:{L,W:PW},thickness:thick,material:f.material,grain:f.grain,
        edgeband:structuredClone(f.edgeband),qty:1,pose:{center:{x,y,z},orient},...(kind?{kind}:{})});return id;
    };
    const pending=(panelId:string,suffix:string,label:string)=>requirements.push({requirementId:`fx_${f.id}_${suffix}_assembly`,panelId,instance:1,
      kind:'other',quantity:1,evidence:{source:`动态结构：${label}的安装连接/五金孔待配置；1表示整项需求，不是1个孔`,status:'pending'}});
    if(f.type==='shelves'){
      const gap=div(sub(H,mul(String(f.count),T)),String(f.count+1));condition(`(${gap})>0`,`${f.name}均分后净空不足`);
      for(let i=0;i<f.count;i++){
        const y=add(a.bottom,add(mul(String(i+1),gap),mul(String(i+.5),T)));
        const id=push(`s${i+1}`,`层板${i+1}`,W,D,T,mid(a.left,a.right),y,mid(a.back,a.front),'horizontal','shelf');
        pending(id,`s${i+1}`,f.mounting==='adjustable'?'活动层板总上中下3档层托pattern':'固定层板三合一连接');
      }
    }else if(f.type==='doors'){
      condition(`(${f.gap})>=0`,`${f.name}门缝不得为负`);
      const leaf=div(sub(W,mul(String(f.count-1),f.gap)),String(f.count));
      for(let i=0;i<f.count;i++){
        const x=add(a.left,add(mul(String(i),add(leaf,f.gap)),div(leaf,'2')));
        pending(push(`d${i+1}`,`门板${i+1}`,H,leaf,T,x,mid(a.bottom,a.top),add(a.front,div(T,'2')),'front','door'),`d${i+1}`,'门向/铰链型号及杯/底座孔');
      }
    }else{
      for(const [n,v] of Object.entries({抽面缝:f.gap,单边滑轨让位:f.sideGap,背后让位:f.backGap,上让位:f.topGap,下让位:f.bottomGap}))condition(`(${v})>=0`,`${f.name}${n}不得为负`);
      condition(`(${f.bottomThickness})>0`,`${f.name}抽底厚须为正`);
      const leaf=div(sub(H,mul(String(f.count-1),f.gap)),String(f.count));
      const left=add(a.left,f.sideGap),right=sub(a.right,f.sideGap),BW=sub(right,left),BZ=add(a.back,f.backGap),BD=sub(a.front,BZ);
      const bodyH=sub(sub(leaf,f.topGap),f.bottomGap),wallH=sub(bodyH,f.bottomThickness);
      condition(`(${sub(BW,mul('2',T))})>0`,`${f.name}抽箱内宽不足`);condition(`(${sub(BD,mul('2',T))})>0`,`${f.name}抽箱内深不足`);
      condition(`(${wallH})>0`,`${f.name}抽箱内高不足`);
      for(let i=0;i<f.count;i++){
        const fy=add(a.bottom,mul(String(i),add(leaf,f.gap))),by=add(fy,f.bottomGap),wy=add(add(by,f.bottomThickness),div(wallH,'2')),cx=mid(left,right),cz=mid(BZ,a.front);
        const n=`r${i+1}`;
        const face=push(n+'_face',`抽面${i+1}`,leaf,W,T,mid(a.left,a.right),add(fy,div(leaf,'2')),add(a.front,div(T,'2')),'front','door');
        push(n+'_bottom',`抽底${i+1}`,BW,BD,f.bottomThickness,cx,add(by,div(f.bottomThickness,'2')),cz,'horizontal','deco');
        push(n+'_left',`抽左侧${i+1}`,wallH,BD,T,add(left,div(T,'2')),wy,cz,'side','deco');
        push(n+'_right',`抽右侧${i+1}`,wallH,BD,T,sub(right,div(T,'2')),wy,cz,'side','deco');
        push(n+'_front',`抽内前${i+1}`,wallH,sub(BW,mul('2',T)),T,cx,wy,sub(a.front,div(T,'2')),'front','deco');
        push(n+'_back',`抽后${i+1}`,wallH,sub(BW,mul('2',T)),T,cx,wy,add(BZ,div(T,'2')),'front','deco');
        pending(face,n,'抽箱连接/滑轨选型安装孔；托底式结构，不含未声明的槽');
      }
    }
  }
  if(mod.panels.length>500)throw new StructureError('当前柜体结构超过500板上限');
  mod.constraints=constraints;mod.machiningRequirements=requirements;
  mod.id='structure_'+createHash('sha256').update(stableStringify({ownerId,base:stack.base,features:stack.features})).digest('hex').slice(0,20);
  return ModuleSchema.parse(mod);
}
/** Pure per-project overlay; immutable library is never written. Bad local recipes are omitted, so the
 * existing unknown-module guards reject their cabinet while healthy cabinets and deletion still work. */
export function resolveProjectModules(state:ProjectState,library:ReadonlyMap<string,CabinetModule>):ReadonlyMap<string,CabinetModule>{
  const localIds=new Set(Object.values(state.cabinets).filter(c=>c.structure).map(c=>c.moduleId));
  const out=new Map([...library].filter(([id])=>!localIds.has(id)));
  for(const c of Object.values(state.cabinets))if(c.structure){
    try{const base=library.get(c.structure.base.moduleId);if(!base)continue;
      const mod=compileStructure(base,c.structure,c.id);if(mod.id!==c.moduleId||moduleHash(mod)!==c.moduleHash||mod.version!==c.moduleVersion)continue;
      out.set(mod.id,mod);
    }catch{/* missing recipe/base fingerprint never falls back to a new library formula */}
  }
  return out;
}
/** Axis-aligned positive-volume overlaps involving a generated board; contacts are allowed.
 * Deliberately conservative for existing notched panels. This is not assembly-path validation. */
export function validateStructureCabinet(state:ProjectState,id:string,modules:ReadonlyMap<string,CabinetModule>):void{
  const c=state.cabinets[id]!;if(!c.structure)return;
  const mod=modules.get(c.moduleId);if(!mod)throw new StructureError(`柜体${id}结构基线/指纹不符或部件声明不可读`);
  const placements=layoutCabinet(mod,id,c.params,evalCtxOf(state));
  if(placements.some(p=>!p.located))throw new StructureError('新增结构需要现有板件均已定位；请先补显式位姿');
  const generated=new Set(c.structure.features.flatMap(f=>mod.panels.filter(p=>p.id.startsWith(`fx_${f.id}_`)).map(p=>p.id)));
  for(let i=0;i<placements.length;i++)for(let j=i+1;j<placements.length;j++){
    const a=placements[i]!,b=placements[j]!;if(!generated.has(a.panelId)&&!generated.has(b.panelId))continue;
    const overlap=a.center.every((v,k)=>a.size3d[k]!/2+b.size3d[k]!/2-Math.abs(v-b.center[k]!)>1e-6);
    if(overlap)throw new StructureError(`板件实体重叠：${a.entityId} 与 ${b.entityId}；请调整区域/间隙`);
  }
}
export function withStructureFeature(state:ProjectState,id:string,op:'add'|'update'|'remove',input:StructureFeature|string,library:ReadonlyMap<string,CabinetModule>):ProjectState{
  const c=state.cabinets[id];if(!c)throw new StructureError('未知柜体');
  const current=resolveProjectModules(state,library).get(c.moduleId);if(!current)throw new StructureError('未知模块或结构基线已变更');assertModuleCurrent(c,current);
  const stack:StructureStack=structuredClone(c.structure??{version:1,base:{moduleId:c.moduleId,moduleVersion:c.moduleVersion,moduleHash:c.moduleHash},features:[],retiredIds:[]});
  const fid=typeof input==='string'?input:input.id,index=stack.features.findIndex(f=>f.id===fid);
  if(op==='add'){
    if(index>=0||stack.retiredIds.includes(fid)||typeof input==='string')throw new StructureError('部件ID已存在或已退休');stack.features.push(input);
  }else{
    if(index<0)throw new StructureError('部件不存在');
    if(op==='remove'){stack.features.splice(index,1);stack.retiredIds.push(fid);}else{if(typeof input==='string')throw new StructureError('缺少部件');stack.features[index]=input;}
  }
  const base=library.get(stack.base.moduleId);if(!base)throw new StructureError('结构基线模块缺失');
  const mod=compileStructure(base,stack,id),next=structuredClone(state);
  next.cabinets[id]={...c,moduleId:mod.id,moduleVersion:mod.version,moduleHash:moduleHash(mod),structure:stack};
  const keep=new Set(mod.panels.map(p=>`${id}/${p.id}`));
  const oldKeys=new Set(current.panels.map(p=>`${id}/${p.id}`));
  for(const field of ['panelFaces','panelEdgebands','panelLabelMarks'] as const)for(const key of Object.keys(next[field]??{}))if(oldKeys.has(key)&&!keep.has(key))delete next[field]![key];
  validateStructureCabinet(next,id,resolveProjectModules(next,library));return next;
}
