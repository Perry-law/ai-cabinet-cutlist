import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { DesignDraft } from '../../adapter/design-import';
type SourceObject=DesignDraft['objects'][number];
/** 仅用于原文件可视化；不把三角化结果当加工轮廓或用于尺寸求值。 */
export function sourceGeometry(object:SourceObject):THREE.BufferGeometry {
 const indices:number[]=[];
 for(const originalRings of object.faces){
  const rings=originalRings.map(r=>r.length>1&&object.vertices[r[0]!]!.every((v,i)=>v===object.vertices[r[r.length-1]!]![i])?r.slice(0,-1):r);
  const ring=rings[0];if(!ring||ring.length<3)continue;
  const origin=new THREE.Vector3(...object.vertices[ring[0]!]!);let normal=new THREE.Vector3();
  for(let j=1;j<ring.length-1;j++){
   normal=new THREE.Vector3(...object.vertices[ring[j]!]!).sub(origin).cross(new THREE.Vector3(...object.vertices[ring[j+1]!]!).sub(origin));
   if(normal.lengthSq()>1e-14)break;
  }
  if(normal.lengthSq()<=1e-14)continue;
  const abs=[Math.abs(normal.x),Math.abs(normal.y),Math.abs(normal.z)],drop=abs.indexOf(Math.max(...abs));
  const axes=[0,1,2].filter(i=>i!==drop);
  const contour=(r:number[])=>r.map(i=>new THREE.Vector2(object.vertices[i]![axes[0]!]!,object.vertices[i]![axes[1]!]!));
  const flat=rings.flat();
  for(const t of THREE.ShapeUtils.triangulateShape(contour(ring),rings.slice(1).map(contour)))indices.push(...t.map(i=>flat[i]!));
 }
 const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.Float32BufferAttribute(object.vertices.flat(),3));
 geometry.setIndex(indices);geometry.computeVertexNormals();return geometry;
}
export function mountImportViewer(host:HTMLElement,onPick:(id:string|null)=>void){
 const renderer=new THREE.WebGLRenderer({antialias:true});renderer.setPixelRatio(Math.min(devicePixelRatio,2));host.append(renderer.domElement);
 const scene=new THREE.Scene();scene.background=new THREE.Color('#edf0f2');
 const camera=new THREE.PerspectiveCamera(42,1,.1,1e7);const controls=new OrbitControls(camera,renderer.domElement);controls.enableDamping=false;
 const root=new THREE.Group();scene.add(root);scene.add(new THREE.HemisphereLight(0xffffff,0xa7a6a3,2.2));
 const light=new THREE.DirectionalLight(0xffffff,2);light.position.set(800,1400,900);scene.add(light);
 let bounds=new THREE.Box3(),selected:string|null=null;
 const render=()=>renderer.render(scene,camera);
 const frame=(mode='iso')=>{
  if(bounds.isEmpty())return;const center=bounds.getCenter(new THREE.Vector3()),size=bounds.getSize(new THREE.Vector3());
  const extent=Math.max(size.x,size.y,size.z,50),distance=extent/(2*Math.tan(camera.fov*Math.PI/360))*1.55*Math.max(1,1/camera.aspect);
  const dir=mode==='front'?new THREE.Vector3(0,0,1):mode==='top'?new THREE.Vector3(.0001,1,0):mode==='left'?new THREE.Vector3(-1,0,0):new THREE.Vector3(1,.72,-1);
  camera.near=Math.max(.01,extent/10000);camera.far=distance*50+extent*10;camera.updateProjectionMatrix();camera.position.copy(center).addScaledVector(dir.normalize(),distance);controls.target.copy(center);controls.update();render();
 };
 const select=(id:string|null)=>{selected=id;root.traverse(o=>{if(o instanceof THREE.Mesh)(o.material as THREE.MeshStandardMaterial).emissive.setHex(o.name===id?0x1769aa:0);});render();};
 const resize=()=>{const w=host.clientWidth||800,h=host.clientHeight||500;renderer.setSize(w,h);camera.aspect=w/h;camera.updateProjectionMatrix();render();};
 const observer=new ResizeObserver(resize);observer.observe(host);controls.addEventListener('change',render);resize();
 let down:{x:number;y:number}|null=null;
 renderer.domElement.addEventListener('pointerdown',e=>{down={x:e.clientX,y:e.clientY};});
 renderer.domElement.addEventListener('pointerup',e=>{
  if(!down||Math.hypot(e.clientX-down.x,e.clientY-down.y)>5||e.button!==0)return;
  const rect=renderer.domElement.getBoundingClientRect(),pointer=new THREE.Vector2((e.clientX-rect.left)/rect.width*2-1,-(e.clientY-rect.top)/rect.height*2+1);
  const ray=new THREE.Raycaster();ray.setFromCamera(pointer,camera);const hit=ray.intersectObjects(root.children).find(h=>h.object instanceof THREE.Mesh);
  onPick(hit?.object.name??null);
 });
 return {select,frame,update(objects:SourceObject[],candidateIds:Set<string>){
  for(const child of [...root.children]){root.remove(child);child.traverse(o=>{if(o instanceof THREE.Mesh||o instanceof THREE.LineSegments){o.geometry.dispose();(o.material as THREE.Material).dispose();}});}
  for(const object of objects){if(object.hidden)continue;const geometry=sourceGeometry(object);
   const mesh=new THREE.Mesh(geometry,new THREE.MeshStandardMaterial({color:candidateIds.has(object.sourceId)?0xd8ba8e:0xb5bec7,roughness:.9,side:THREE.DoubleSide}));mesh.name=object.sourceId;root.add(mesh);
   // 轮廓描线与原网格同坐标；点击仍按真实mesh命中。
   const edges=new THREE.LineSegments(new THREE.EdgesGeometry(geometry,35),new THREE.LineBasicMaterial({color:0x5c6267,transparent:true,opacity:.35}));mesh.add(edges);
  }
  bounds=new THREE.Box3().setFromObject(root);select(selected);frame();
 },dispose(){observer.disconnect();controls.dispose();root.traverse(o=>{if(o instanceof THREE.Mesh||o instanceof THREE.LineSegments){o.geometry.dispose();(o.material as THREE.Material).dispose();}});renderer.dispose();renderer.domElement.remove();}};
}
