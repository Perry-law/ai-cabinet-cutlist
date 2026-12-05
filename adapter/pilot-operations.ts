/** Explicit experiment operations. Never chooses a machining face from a board name. */
import { checkCabinetHoles } from '../core/holecheck';
import type { BoardGeometry, HoleRecord } from '../core/connections';
import type { HoleExportManifest } from './holes';
export interface PilotFaceHole { id:string; boardId:string; face:'A'|'B'; x:number; y:number; diameter:number; depth:number; evidence:string; requirementId?:string; requirementKind?:string; }
export function appendPilotFaceHoles(manifest:HoleExportManifest, boards:Map<string,BoardGeometry>, operations:PilotFaceHole[]):HoleExportManifest {
 if(manifest.cabinets.some(c=>!c.valid||c.errors.length)) throw Error('PILOT_BASE_INVALID');
 const unresolved=manifest.cabinets.flatMap(c=>c.unsupported);
 if(unresolved.some(u=>!('requirementId' in u)))throw Error('PILOT_CONNECTION_UNCONFIGURED');
 const resolvedIds=new Set<string>();
 for(const u of unresolved){
  if(!('requirementId'in u))throw Error('PILOT_CONNECTION_UNCONFIGURED');
  const group=operations.filter(op=>op.requirementId===u.requirementId);
  if(group.length!==u.quantity||group.some(op=>op.boardId!==u.boardId||op.requirementKind!==u.kind))throw Error('PILOT_REQUIREMENT_NOT_SATISFIED: '+u.requirementId);
  const expected=u.explicitFaceHoles;
  if(!expected||expected.length!==u.quantity||new Set(expected.map(e=>e.id)).size!==expected.length)throw Error('PILOT_EXPECTED_OPERATIONS_MISSING');
  for(const op of group){
   const target=expected.find(e=>e.id===op.id);
   if(!target||op.face!==target.face||(u.face&&op.face!==u.face)||(['x','y','diameter','depth'] as const).some(k=>op[k]!==target[k]))throw Error('PILOT_OPERATION_CONTRACT_MISMATCH: '+op.id);
  }
  resolvedIds.add(u.requirementId);
 }
 if(operations.some(op=>op.requirementId&&!resolvedIds.has(op.requirementId)))throw Error('PILOT_UNKNOWN_REQUIREMENT');
 if(unresolved.length&&operations.some(op=>!op.requirementId))throw Error('PILOT_UNBOUND_OPERATION');
 const result=structuredClone(manifest), ids=new Set<string>();
 for(const op of operations){
  if(!op.id || ids.has(op.id) || !op.evidence?.trim() || !['A','B'].includes(op.face))throw Error('PILOT_OPERATION_DECLARATION');ids.add(op.id);
  const board=boards.get(op.boardId);if(!board)throw Error('PILOT_UNKNOWN_BOARD');
  const cab=result.cabinets.find(c=>c.id===board.panel.cabinetId);if(!cab)throw Error('PILOT_UNKNOWN_CABINET');
  const z=op.face==='A'?0:-board.T, dz=op.face==='A'?-op.depth:op.depth;
  const h:HoleRecord={holeId:op.id,boardId:op.boardId,connectionId:op.id,kind:'HoleV',face:op.face,nativeFace:op.face,
   faceEvidence:'unverified',diameter:op.diameter,depth:op.depth,start:[op.x,op.y,z],end:[op.x,op.y,z+dz],repeat:1,
   provenance:{ruleId:`explicit-pilot:${op.evidence}`,hardwareProfileId:'pilot-face-operation'}};
  cab.holes.push(h);
 }
 const all=result.cabinets.flatMap(c=>c.holes), checked=checkCabinetHoles(all,boards);
 if(checked.errors.length)throw Error(JSON.stringify(checked.errors));
 for(const cab of result.cabinets)cab.warnings=[...new Set([...cab.warnings,...checked.warnings.filter(w=>w.detail.boardId?.startsWith(cab.id+'/')).map(w=>w.message)])];
 for(const cab of result.cabinets)cab.unsupported=[];
 result.status='complete';
 return result;
}
