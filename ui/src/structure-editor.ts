import type { CabinetView, ViewResult, ErrResult } from './api';
import type { StructureFeature } from '../../core/structure-schema';
import './structure-editor.css';
type FeatureType=StructureFeature['type'];
const names:Record<FeatureType,string>={shelves:'层板',doors:'门板',drawers:'抽屉'};
export function buildStructureDialog(cab:CabinetView,revision:number,send:(c:unknown)=>Promise<ViewResult|ErrResult>,onView:(v:ViewResult)=>void,initial:FeatureType='shelves'):HTMLDialogElement{
 const d=document.createElement('dialog');d.className='structure-dialog';d.setAttribute('aria-label','柜体结构编辑');
 const text=(tag:string,value:string)=>{const e=document.createElement(tag);e.textContent=value;return e;};
 d.append(text('h2',`${cab.id} · 添加 / 修改结构`),text('p','先确定区域与板材，再添加部件；支持 [K]、[G] 等参数公式。尺寸按成品计算。'),text('p','区域按本柜局部坐标填写；框架样例 +Z 为前。自动填入的是可改结构示例，尚非本单厂规。'),text('p','活动层板总上中下3档；门铰、层托、滑轨与三合一安装孔仍须配置。本窗口不自动补猜孔。'));
 const error=text('p','');error.className='structure-error';error.setAttribute('role','alert');
 const list=document.createElement('div');list.className='structure-existing';let editing:string|null=null,busy=false,newId='';
 const form=document.createElement('form');form.className='structure-form';const fields=new Map<string,HTMLInputElement|HTMLSelectElement>();
 const input=(key:string,label:string,value='')=>{const wrap=text('label',label),el=document.createElement('input');el.name=key;el.setAttribute('aria-label',label);el.value=value;el.required=true;el.maxLength=500;wrap.append(el);form.append(wrap);fields.set(key,el);return el;};
 const select=(key:string,label:string,options:[string,string][],value='')=>{const wrap=text('label',label),el=document.createElement('select');el.name=key;el.setAttribute('aria-label',label);el.required=true;
  for(const[v,n]of options){const o=document.createElement('option');o.value=v;o.textContent=n;el.append(o);}el.value=value;wrap.append(el);form.append(wrap);fields.set(key,el);return el;};
 const type=select('type','添加部件',[['shelves','层板'],['doors','门板'],['drawers','抽面 + 托底抽箱']],initial);
 input('name','部件名称');const count=input('count','数量（张 / 扇 / 抽）','1');count.type='number';count.min='1';count.max='20';
 select('mounting','层板固定方式',[['adjustable','活动层板'],['fixed','固定层板']],'adjustable');
 const labels:Record<string,string>={left:'区域左 X',right:'区域右 X',bottom:'区域下 Y',top:'区域上 Y',back:'区域后 Z',front:'区域前 Z',thickness:'部件板厚',gap:'门缝 / 抽面缝',sideGap:'抽箱距所填区域单侧让位',backGap:'抽箱后让位',topGap:'抽面上沿至抽箱顶',bottomGap:'抽面下沿至抽底底',bottomThickness:'抽底厚度'};
 for(const[k,label]of Object.entries(labels))input(k,label);
 input('material','板材名称（本单确认）');select('grain','纹向（相对于本板 L/W）',[['','请选择'],['length','顺 L'],['width','顺 W'],['free','无纹向限制']]);
 for(const k of ['F','B','L','R'])select('edge'+k,`封边 ${k}（1 = 项目厚度）`,[['','请选择'],['0','不封'],['1','封'],['follow','跟随项目开关']]);
 const value=(k:string)=>fields.get(k)!.value.trim(),set=(k:string,v:string)=>{fields.get(k)!.value=v;};
 const sync=()=>{const t=value('type');for(const k of ['gap','sideGap','backGap','topGap','bottomGap','bottomThickness','mounting']){
  const visible=k==='mounting'?t==='shelves':k==='gap'?t!=='shelves':t==='drawers';const f=fields.get(k)!;f.disabled=!visible;f.closest('label')!.hidden=!visible;}};
 const reset=()=>{editing=null;newId='f'+crypto.randomUUID().replaceAll('-','').slice(0,20);type.disabled=false;const t=value('type') as FeatureType;set('name',names[t]);set('count','1');
  for(const k of Object.keys(labels))set(k,'');
  if((cab.structure?.base.moduleId??cab.moduleId)==='structure_cabinet'){
   const a=t==='doors'?{left:'1.5',right:'[K]-1.5',bottom:'1.5',top:'[G]-1.5',back:'0',front:'[S]+2'}:{left:'[T]',right:'[K]-[T]',bottom:'[T]',top:'[G]-[T]',back:'[T]',front:t==='drawers'?'[S]-10':'[S]-20'};
   for(const[k,v]of Object.entries(a))set(k,v);set('thickness','[T]');if(t!=='shelves')set('gap','3');
  }error.textContent='';sync();};
 const load=(f:StructureFeature)=>{editing=f.id;type.value=f.type;type.disabled=true;for(const[k,v]of Object.entries(f)){if(fields.has(k))set(k,String(v));}
  for(const[k,v]of Object.entries(f.region))set(k,v);for(const[k,v]of Object.entries(f.edgeband))set('edge'+k,String(v));error.textContent=`正在编辑 ${f.name}；部件ID保留`;sync();};
 const act=async(command:unknown)=>{if(busy)return;busy=true;const controls=[...d.querySelectorAll<HTMLInputElement|HTMLSelectElement|HTMLButtonElement>('input,select,button')].map(e=>[e,e.disabled] as const);for(const[e]of controls)e.disabled=true;
  try{const result=await send(command);if(!result.ok){error.textContent=result.error.message;return;}onView(result);d.close();}catch(e){error.textContent=e instanceof Error?e.message:String(e);}finally{busy=false;for(const[e,disabled]of controls)e.disabled=disabled;}};
 for(const f of cab.structure?.features??[]){const row=document.createElement('div');row.append(text('span',`${f.name} · ${names[f.type]} × ${f.count}`));
  const edit=text('button','编辑') as HTMLButtonElement;edit.type='button';edit.addEventListener('click',()=>load(f));const remove=text('button','删除') as HTMLButtonElement;remove.type='button';remove.setAttribute('aria-label',`删除部件 ${f.name}`);
  remove.addEventListener('click',()=>void act({action:'remove_structure_feature',id:cab.id,featureId:f.id,expectedRevision:revision}));row.append(edit,remove);list.append(row);}
 form.addEventListener('submit',event=>{event.preventDefault();const t=value('type') as FeatureType;
  if(!value('material')||!value('grain')||['F','B','L','R'].some(k=>!value('edge'+k))){error.textContent='请明确板材、纹向和逐边封边';return;}
  const f:Record<string,unknown>={id:editing??newId,name:value('name'),type:t,count:Number(value('count')),region:Object.fromEntries(['left','right','bottom','top','back','front'].map(k=>[k,value(k)])),thickness:value('thickness'),material:value('material'),grain:value('grain'),edgeband:Object.fromEntries(['F','B','L','R'].map(k=>[k,value('edge'+k)==='follow'?'follow':Number(value('edge'+k))]))};
  if(t==='shelves')f.mounting=value('mounting');else f.gap=value('gap');if(t==='drawers')for(const k of ['sideGap','backGap','topGap','bottomGap','bottomThickness'])f[k]=value(k);
  void act({action:editing?'update_structure_feature':'add_structure_feature',id:cab.id,expectedRevision:revision,feature:f});});
 type.addEventListener('change',reset);reset();const buttons=document.createElement('div');buttons.className='structure-buttons';
 const apply=text('button','应用并查看模型') as HTMLButtonElement;apply.type='submit';const fresh=text('button','新建另一部件') as HTMLButtonElement;fresh.type='button';fresh.addEventListener('click',reset);const cancel=text('button','关闭') as HTMLButtonElement;cancel.type='button';cancel.addEventListener('click',()=>d.close());buttons.append(apply,fresh,cancel);form.append(buttons);d.append(list,form,error);d.addEventListener('close',()=>d.remove(),{once:true});return d;
}
