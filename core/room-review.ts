import { sha256Text } from './sha256';
import { z } from 'zod';
import { canonicalWorkspaceJson } from './workspace';

const id = z.string().trim().min(1), sha = z.string().regex(/^[a-f0-9]{64}$/);
const vec = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const AnswerSchema = z.object({ sourceId: id, text: z.string().trim().min(1), answeredBy: id, versionId: id }).strict();
export type ReviewAnswer = z.infer<typeof AnswerSchema>;

export const RoomReviewSchema = z.object({
  format: z.literal('dsh-room-review-v1'), roomId: id, versionId: id,
  sources: z.array(z.object({ sourceId: id,
    kind: z.enum(['measurement-cad', 'confirmed-render', 'model', 'photo', 'note']),
    path: z.string().min(1), sha256: sha, confirmedBy: z.string().nullable(), confirmedAt: z.string().nullable() }).strict()).min(1),
  transforms: z.array(z.object({ transformId: id, unit: z.enum(['mm', 'unknown']), origin: vec,
    matrix: z.array(z.number().finite()).length(16).nullable(), status: z.enum(['confirmed', 'unknown']) }).strict()),
  objects: z.array(z.object({ objectId: id,
    kind: z.enum(['wall', 'door-window', 'cabinet', 'equipment', 'other', 'unknown']),
    sourceId: id, sourcePath: z.string().min(1), label: z.string().min(1),
    box: z.object({ center: vec, size: vec }).strict().nullable(), transformId: id.nullable(),
    dimensionStatus: z.enum(['confirmed', 'pending', 'unknown']),
    presentation: z.enum(['confirmed', 'candidate', 'unknown']) }).strict()).min(1),
  issues: z.array(z.object({ issueId: id, objectId: id.nullable(), title: z.string().min(1), detail: z.string(),
    severity: z.enum(['error', 'warning', 'info']), status: z.enum(['open', 'closed']),
    answer: AnswerSchema.nullable() }).strict()),
  coverage: z.object({ expected: z.array(id), read: z.array(id), displayed: z.array(id),
    unmatched: z.array(id), unknown: z.array(id), notChecked: z.array(z.string()) }).strict(),
}).strict().superRefine((review, ctx) => {
  const unique = (values: string[], label: string) => {
    if (new Set(values).size !== values.length) ctx.addIssue({ code: 'custom', message: `ROOM_ID：${label}重复` });
  };
  unique(review.sources.map(item => item.sourceId), '来源ID'); unique(review.transforms.map(item => item.transformId), '变换ID');
  unique(review.objects.map(item => item.objectId), '对象ID'); unique(review.issues.map(item => item.issueId), '问题ID');
  const sources = new Set(review.sources.map(item => item.sourceId));
  const transforms = new Map(review.transforms.map(item => [item.transformId, item]));
  const objects = new Map(review.objects.map(item => [item.objectId, item]));
  for (const source of review.sources) if (source.kind === 'confirmed-render' && !source.confirmedBy)
    ctx.addIssue({ code: 'custom', message: `ROOM_SOURCE：确认效果图缺确认人：${source.sourceId}` });
  for (const object of review.objects) {
    if (!sources.has(object.sourceId)) ctx.addIssue({ code: 'custom', message: `ROOM_SOURCE：对象来源不存在：${object.objectId}` });
    const transform = object.transformId ? transforms.get(object.transformId) : undefined;
    if (object.transformId && !transform) ctx.addIssue({ code: 'custom', message: `ROOM_TRANSFORM：变换不存在：${object.objectId}` });
    if (object.box && (!transform || transform.status !== 'confirmed' || transform.unit !== 'mm' || !transform.matrix))
      ctx.addIssue({ code: 'custom', message: `ROOM_TRANSFORM：未确认单位/变换不得携带房间几何：${object.objectId}` });
    if (!object.transformId && object.box) ctx.addIssue({ code: 'custom', message: `ROOM_TRANSFORM：无变换不得放置对象：${object.objectId}` });
    if (!object.transformId && object.dimensionStatus === 'confirmed')
      ctx.addIssue({ code: 'custom', message: `ROOM_DIMENSION：缺变换不得称尺寸已确认：${object.objectId}` });
  }
  for (const issue of review.issues) if (issue.status === 'closed') {
    if (!issue.answer || issue.answer.versionId !== review.versionId || !sources.has(issue.answer.sourceId))
      ctx.addIssue({ code: 'custom', message: `ROOM_ISSUE：closed问题缺同版有效答复：${issue.issueId}` });
  }
  for (const field of ['expected', 'read', 'displayed', 'unmatched', 'unknown'] as const) {
    const values = review.coverage[field];
    if (new Set(values).size !== values.length) ctx.addIssue({ code: 'custom', message: `ROOM_COVERAGE：${field}含重复对象` });
    for (const value of values) if (!objects.has(value))
      ctx.addIssue({ code: 'custom', message: `ROOM_COVERAGE：${field}引用不存在对象：${value}` });
  }
  const read = new Set(review.coverage.read), unknown = new Set(review.coverage.unknown);
  for (const value of review.coverage.displayed) {
    const object = objects.get(value);
    if (!read.has(value) || !object?.box || unknown.has(value))
      ctx.addIssue({ code: 'custom', message: `ROOM_COVERAGE：未读/未知/无几何对象不得displayed：${value}` });
  }
  for (const value of unknown) if (!read.has(value))
    ctx.addIssue({ code: 'custom', message: `ROOM_COVERAGE：unknown对象未read：${value}` });
});
export type RoomReview = z.infer<typeof RoomReviewSchema>;

export function assertRoomReview(raw: unknown): RoomReview { return RoomReviewSchema.parse(raw); }
export function roomReviewHash(raw: unknown): string {
  return sha256Text(canonicalWorkspaceJson(assertRoomReview(raw)));
}

export function closeReviewIssue(raw: RoomReview, issueId: string, rawAnswer: ReviewAnswer): RoomReview {
  const review = assertRoomReview(raw);
  let answer: ReviewAnswer;
  try { answer = AnswerSchema.parse(rawAnswer); }
  catch { throw new Error('ROOM_ANSWER：答复字段不完整'); }
  const issue = review.issues.find(item => item.issueId === issueId);
  if (!issue) throw new Error(`ROOM_ANSWER：问题不存在：${issueId}`);
  if (!review.sources.some(source => source.sourceId === answer.sourceId) || answer.versionId !== review.versionId)
    throw new Error('ROOM_ANSWER：答复来源或版本不符');
  const next = structuredClone(review), target = next.issues.find(item => item.issueId === issueId)!;
  target.status = 'closed'; target.answer = answer;
  return assertRoomReview(next);
}
