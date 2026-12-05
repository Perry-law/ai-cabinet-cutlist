import { z } from 'zod';
const formula = z.string().trim().min(1).max(500);
const edge = z.union([z.literal(0), z.literal(1), z.literal('follow')]);
const common = {
  id: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), name: z.string().trim().min(1).max(80),
  region: z.object({ left: formula, right: formula, bottom: formula, top: formula, back: formula, front: formula }).strict(),
  thickness: formula, material: z.string().trim().min(1).max(120), grain: z.enum(['length','width','free']),
  edgeband: z.object({F:edge,B:edge,L:edge,R:edge}).strict(), count: z.number().int().min(1).max(20),
};
export const StructureFeatureSchema = z.discriminatedUnion('type', [
  z.object({...common,type:z.literal('shelves'), mounting:z.enum(['fixed','adjustable'])}).strict(),
  z.object({...common,type:z.literal('doors'), gap:formula}).strict(),
  z.object({...common,type:z.literal('drawers'), gap:formula, sideGap:formula, backGap:formula,
    topGap:formula,bottomGap:formula,bottomThickness:formula}).strict(),
]);
export type StructureFeature = z.infer<typeof StructureFeatureSchema>;
export const StructureStackSchema = z.object({
  version:z.literal(1), base:z.object({moduleId:z.string().min(1),moduleVersion:z.number().int().positive(),
    moduleHash:z.string().regex(/^[a-f0-9]{12}$/)}).strict(),
  features:z.array(StructureFeatureSchema).max(40), retiredIds:z.array(z.string()).max(1000),
}).strict().superRefine((s,ctx)=>{
  const ids=new Set<string>();
  for(const f of s.features){if(ids.has(f.id)||s.retiredIds.includes(f.id))ctx.addIssue({code:'custom',message:'部件ID重复或已退休',path:['features']});ids.add(f.id);}
  if(new Set(s.retiredIds).size!==s.retiredIds.length)ctx.addIssue({code:'custom',message:'重复退休ID',path:['retiredIds']});
});
export type StructureStack = z.infer<typeof StructureStackSchema>;
