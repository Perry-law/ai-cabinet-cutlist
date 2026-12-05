import './import-style.css';
import { mountWorkspaceNav } from './workspace-nav';
import { mountImportViewer } from './import-viewer';
import type { DesignReview,DesignDraft } from '../../adapter/design-import';
import { getDesignReview, getWorkspaceMeta } from './api';
import { WorkspaceContextSchema } from '../../core/workspace';
const el=<K extends keyof HTMLElementTagNameMap>(tag:K,text='',cls='')=>{const e=document.createElement(tag);e.textContent=text;e.className=cls;return e;};
const REVIEW_SESSION_KEY='dsh-design-review-current-v1';
export function mountDesignImporter(root:HTMLElement){
 root.replaceChildren();
 const header=el('header','','topbar');header.append(el('div','DSH · 设计文件导入','brand'),el('span','本地原型 · 几何核对阶段','badge'));
 const workspace=el('main','','workspace'),left=el('aside','','sidebar'),center=el('section','','center'),right=el('aside','','details');
 const title=el('h1','从设计文件开始'),intro=el('p','导入 SKP 或 DXF，保留原始几何与来源，自动识别支持的板件。','muted');
 const drop=el('label','','dropzone');const file=el('input') as HTMLInputElement;file.type='file';file.accept='.skp,.dxf,.dwg';file.setAttribute('aria-label','选择设计文件');drop.append(el('strong','选择或拖入设计文件'),el('span','SKP / DXF · 最大64MiB'),file);
 const unitLabel=el('label','DXF单位','unit-field'),unit=el('select') as HTMLSelectElement;unit.setAttribute('aria-label','DXF单位');
 for(const [value,label] of [['','按文件声明'],['mm','毫米 mm'],['cm','厘米 cm'],['m','米 m'],['inch','英寸 inch']]){const o=el('option',label);o.value=value!;unit.append(o);}unitLabel.append(unit);
 const inspectButton=el('button','读取并核对','primary');inspectButton.disabled=true;
 const status=el('div','尚未选择文件','status');status.setAttribute('role','status');
 const summary=el('div','','summary'),search=el('input') as HTMLInputElement;search.placeholder='搜索对象名称 / 来源ID';search.setAttribute('aria-label','搜索对象');
 const sample=el('button','试一下六板柜样例','sample-button');
 const list=el('div','','object-list');left.append(title,intro,drop,sample,unitLabel,inspectButton,status,summary,search,list);
 const tools=el('div','','view-tools'),threeButton=el('button','原模型 3D'),twoButton=el('button','CAD 图纸 2D');
 const three=el('div','','viewport'),two=el('div','','drawing');two.hidden=true;
 const info=el('div','木色：矩形薄板候选 · 灰色：未识别对象 · 点击查看来源','view-caption');
 tools.append(threeButton,twoButton);
 let viewer:ReturnType<typeof mountImportViewer>|null=null;
 try{viewer=mountImportViewer(three,pick);}catch{three.textContent='此环境无法启用3D，请使用对象列表核对。';}
 for(const [mode,text] of [['iso','等轴'],['front','正视'],['top','俯视'],['left','左视']]){const b=el('button',text);b.addEventListener('click',()=>viewer?.frame(mode));tools.append(b);}
 center.append(tools,three,two,info);workspace.append(left,center,right);root.append(header,workspace);
 let selected:File|null=null,review:DesignReview|null=null,reviewId:string|null=null,busy=false,epoch=0;
 function choose(f:File|undefined){if(!f)return;selected=f;epoch++;inspectButton.disabled=false;status.textContent=`已选 ${f.name} · ${(f.size/1024/1024).toFixed(2)}MiB`+(review?' · 下方保留上次成功核对结果':'');
  inspectButton.textContent=busy?'重新读取并核对':'读取并核对';}
 file.addEventListener('change',()=>choose(file.files?.[0]));
 for(const event of ['dragover','drop'])drop.addEventListener(event,e=>{e.preventDefault();if(event==='drop')choose((e as DragEvent).dataTransfer?.files[0]);});
 unit.addEventListener('change',()=>{epoch++;inspectButton.disabled=!selected;status.textContent='单位设置已变更，请重新读取'+(review?'；下方仍是上次成功核对结果':'');});
 async function inspect(){
  if(!selected)return;const current=++epoch,input=selected,chosenUnit=unit.value;busy=true;inspectButton.disabled=true;status.textContent='正在本地读取与识别…'+(review?' · 保留上次成功结果，待新结果通过后替换':'');
  try{
   if(input.size>64*1024*1024)throw new Error('文件超过64MiB上限');
   const data=await new Promise<string>((ok,no)=>{const reader=new FileReader();reader.onload=()=>ok(String(reader.result).split(',')[1]??'');reader.onerror=()=>no(new Error('文件读取失败'));reader.readAsDataURL(input);});
   if(epoch!==current)return;
   const response=await fetch('/api/design/inspect',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:input.name,base64:data,...(chosenUnit?{unit:chosenUnit}:{})})});
   const result=await response.json() as {ok:boolean;reviewId?:string;review?:DesignReview;error?:{code:string;message:string}};
   if(epoch!==current)return;if(!response.ok||!result.ok||!result.review||!result.reviewId)throw new Error(`${result.error?.code??'IMPORT'}：${result.error?.message??'读取失败'}`);
   const rawContext=response.headers?.get('X-DSH-Workspace');
   if(rawContext){
    const context=WorkspaceContextSchema.parse(JSON.parse(rawContext));
    const active=await getWorkspaceMeta();
    if(epoch!==current)return;
    if(active&&(active.context.workspaceId!==context.workspaceId||active.context.epoch!==context.epoch))
     throw new Error('读取期间拆单项目已切换，请重新读取设计文件');
   }
   review=result.review;reviewId=result.reviewId;
   try{if(rawContext){const context=WorkspaceContextSchema.parse(JSON.parse(rawContext));sessionStorage.setItem(REVIEW_SESSION_KEY,JSON.stringify({workspaceId:context.workspaceId,epoch:context.epoch,reviewId}));}else sessionStorage.removeItem(REVIEW_SESSION_KEY);}
   catch{/* The parsed review remains visible; only the optional cross-page pointer is unavailable. */}
   status.textContent=`已读取并保存几何核对草稿 ${review.draft.source.name} · ${review.draft.source.parser.name} ${review.draft.source.parser.version}`;
   renderSummary();renderList();viewer?.update(review.draft.objects,new Set(review.panels.map(p=>p.sourceId)));renderDrawing(review.draft.drawing);
   if(!review.draft.objects.length&&review.draft.drawing.length)show2D();else show3D();pick(review.panels[0]?.sourceId??review.draft.objects[0]?.sourceId??null);
  }catch(e){if(epoch===current)status.textContent=`读取失败：${e instanceof Error?e.message:String(e)}`;}
  finally{busy=false;if(epoch===current)inspectButton.disabled=false;}
 }
 inspectButton.addEventListener('click',()=>{void inspect();});
 sample.addEventListener('click',async()=>{
  const current=++epoch;sample.disabled=true;review=null;summary.replaceChildren();list.replaceChildren();right.replaceChildren();viewer?.update([],new Set());two.replaceChildren();status.textContent='正在加载本机样例…';
  try{const response=await fetch('/api/design/sample');if(!response.ok)throw new Error('本机样例读取失败');
   const bytes=await response.arrayBuffer();if(current!==epoch)return;choose(new File([bytes],'六板柜_几何样例.skp'));await inspect();
  }catch(e){if(current===epoch)status.textContent=e instanceof Error?e.message:String(e);}
  finally{sample.disabled=false;}
 });
 function download(name:string,text:string,type:string){const url=URL.createObjectURL(new Blob([text],{type}));const a=el('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),10_000);}
 function renderSummary(){if(!review)return;
  summary.replaceChildren(el('strong',`${review.panels.length} 块板件候选 / ${review.draft.objects.length} 个几何对象`),el('p','仅成品几何核对，工艺尚未确认。','warning'));
  if(review.draft.issues.includes('TWO_D_DRAWING_NEEDS_STRUCTURE'))summary.append(el('p','这份CAD仍是二维图纸：已读图元与文字，尚未恢复柜体结构。','warning'));
  if(review.draft.diagnostics.length)summary.append(el('p',`有 ${review.draft.diagnostics.length} 类未重建图元，详见识别草稿。`,'warning'));
  const save=el('button','下载核对草稿副本');save.addEventListener('click',()=>{if(review)download('设计输入_几何核对草稿.json',JSON.stringify(review,null,2),'application/json');});summary.append(save);
 }
 function renderList(){list.replaceChildren();if(!review)return;const text=search.value.toLowerCase();const objects=review.draft.objects.filter(o=>`${o.name} ${o.sourceId}`.toLowerCase().includes(text));
  for(const object of objects.slice(0,300)){const row=el('button','','object-row');row.dataset.sourceId=object.sourceId;row.append(el('strong',object.name),el('small',`${object.hidden?'隐藏 · ':''}${review.panels.some(p=>p.sourceId===object.sourceId)?'板件候选':'待识别'} · ${object.sourceId.slice(-8)}`));row.addEventListener('click',()=>pick(object.sourceId));list.append(row);}
  if(objects.length>300)list.append(el('p',`显示前300 / ${objects.length}项，请搜索缩小范围。`));
 }
 search.addEventListener('input',renderList);
 function pick(id:string|null){viewer?.select(id);right.replaceChildren(el('h2','对象信息'));
  for(const row of list.querySelectorAll<HTMLElement>('[data-source-id]'))row.classList.toggle('selected',row.dataset.sourceId===id);
  const object=review?.draft.objects.find(o=>o.sourceId===id);if(!object){right.append(el('p','点击模型或左侧对象查看信息。','muted'));return;}
  const p=review!.panels.find(p=>p.sourceId===id);right.append(el('h3',object.name));
  const field=(name:string,value:string)=>{const box=el('div','','info-field');box.append(el('label',name),el('span',value));right.append(box);};
  field('来源ID',object.sourceId);field('原始路径',object.sourcePath);field('材质原文',object.materials.join(' / ')||'原文件未配置');
  if(p){field('成品几何 L × W × T',`${p.length} × ${p.width} × ${p.thickness} mm`);field('几何板轴',p.axesDescription);field('引擎实体ID',p.entityId);field('中心坐标',p.center.join(' / ')+' mm');}
  else field('识别说明',review!.excluded.find(e=>e.sourceId===id)?.reason??'未形成可拆板');
  field('镜像',object.mirrored?'是（原变换已保留）':'否 / 无声明');field('封边 / 纹向 / 加工面','待确认；没有套用默认生产值');
  right.append(el('p','还需确定柜体归属、连接五金与孔槽，再进入正式拆单。','warning'));
 }
 function show3D(){three.hidden=false;two.hidden=true;threeButton.classList.add('active');twoButton.classList.remove('active');window.dispatchEvent(new Event('resize'));}
 function show2D(){three.hidden=true;two.hidden=false;twoButton.classList.add('active');threeButton.classList.remove('active');}
 threeButton.addEventListener('click',show3D);twoButton.addEventListener('click',show2D);
 function renderDrawing(elements:DesignDraft['drawing']){
  two.replaceChildren();const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');svg.setAttribute('aria-label','CAD图纸预览');
  const points:number[][]=[];
  const elem=(tag:string,attrs:Record<string,string>)=>{const e=document.createElementNS(ns,tag);for(const [k,v] of Object.entries(attrs))e.setAttribute(k,v);svg.append(e);return e;};
  for(const d of elements){
   if(d.points?.length){points.push(...d.points);elem(d.closed?'polygon':'polyline',{points:d.points.map(p=>`${p[0]},${-p[1]}`).join(' '),fill:'none',stroke:d.hasArc?'#af7435':'#5b6770','stroke-width':'1','vector-effect':'non-scaling-stroke'});}
   else if(d.type==='text'&&d.point){points.push(d.point);const text=elem('text',{x:String(d.point[0]),y:String(-d.point[1]),'font-size':'14',fill:'#263443'});text.textContent=d.text??'';}
   else if(d.center&&d.radius!==undefined){const [x,y]=d.center,r=d.radius;points.push([x-r,y-r],[x+r,y+r]);
    if(d.type==='circle')elem('circle',{cx:String(x),cy:String(-y),r:String(r),fill:'none',stroke:'#5b6770','stroke-width':'1','vector-effect':'non-scaling-stroke'});
    else{const start=(d.start??0)*Math.PI/180,end=(d.end??360)*Math.PI/180,sweep=((d.end??360)-(d.start??0)+360)%360;
     elem('path',{d:`M ${x+r*Math.cos(start)} ${-y-r*Math.sin(start)} A ${r} ${r} 0 ${sweep>180?1:0} 0 ${x+r*Math.cos(end)} ${-y-r*Math.sin(end)}`,fill:'none',stroke:'#5b6770','stroke-width':'1','vector-effect':'non-scaling-stroke'});}
   }
  }
  if(points.length){let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;for(const p of points){minX=Math.min(minX,p[0]!);maxX=Math.max(maxX,p[0]!);minY=Math.min(minY,-p[1]!);maxY=Math.max(maxY,-p[1]!);}const w=maxX-minX,h=maxY-minY,pad=Math.max(w,h,100)*.04;svg.setAttribute('viewBox',`${minX-pad} ${minY-pad} ${w+pad*2} ${h+pad*2}`);two.append(svg);}
  else two.append(el('p','这份文件没有可显示的二维图元。'));
 }
 right.append(el('h2','对象信息'),el('p','导入文件后，点击模型中的对象。','muted'));
 void restoreSavedReview();
 async function restoreSavedReview(){
  const current=epoch;
  try{
   const saved=JSON.parse(sessionStorage.getItem(REVIEW_SESSION_KEY)??'null') as {workspaceId?:string;epoch?:number;reviewId?:string}|null;
   if(!saved?.reviewId)return;
   const meta=await getWorkspaceMeta();
   if(epoch!==current)return;
   if(!meta||meta.context.workspaceId!==saved.workspaceId||meta.context.epoch!==saved.epoch){sessionStorage.removeItem(REVIEW_SESSION_KEY);return;}
   const restored=await getDesignReview(saved.reviewId);
   if(epoch!==current)return;
   reviewId=restored.reviewId;review=restored.review;status.textContent=`已恢复几何核对草稿 ${review.draft.source.name} · 仅供几何核对`;
   renderSummary();renderList();viewer?.update(review.draft.objects,new Set(review.panels.map(p=>p.sourceId)));renderDrawing(review.draft.drawing);
   if(!review.draft.objects.length&&review.draft.drawing.length)show2D();else show3D();pick(review.panels[0]?.sourceId??review.draft.objects[0]?.sourceId??null);
  }catch(error){if(epoch!==current)return;sessionStorage.removeItem(REVIEW_SESSION_KEY);status.textContent=`之前的核对草稿无法恢复：${error instanceof Error?error.message:String(error)}；请重新选择设计文件`;}
 }
 return {dispose(){epoch++;viewer?.dispose();root.replaceChildren();},getReview:()=>review};
}
mountWorkspaceNav();
if(document.getElementById('import-app'))mountDesignImporter(document.getElementById('import-app')!);
