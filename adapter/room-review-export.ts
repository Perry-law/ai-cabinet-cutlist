import { assertRoomReview, roomReviewHash, type RoomReview } from '../core/room-review';

const escape = (value: unknown): string => String(value).replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

export function renderRoomReviewReport(raw: RoomReview): string {
  const review = assertRoomReview(raw);
  const sources = review.sources.map(source => `<li>${escape(source.kind)} · ${escape(source.path)} · ${escape(source.sha256)} · ${source.confirmedBy ? '已确认' : '待确认'}</li>`).join('');
  const objects = review.objects.map(object => `<li>${escape(object.objectId)} · ${escape(object.label)} · ${escape(object.dimensionStatus)} · ${object.box ? '有明确几何' : '待核/无房间几何'}</li>`).join('');
  const issues = review.issues.map(issue => `<li>${issue.status === 'open' ? '待处理' : '已答复'} · ${escape(issue.title)} · ${escape(issue.detail)}${issue.answer ? ` · ${escape(issue.answer.text)}` : ''}</li>`).join('');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>房间展示复核</title><body><h1>房间展示复核，不是拆单生产包</h1><p>房间 ${escape(review.roomId)} · 版本 ${escape(review.versionId)} · 内容SHA ${roomReviewHash(review)}</p><h2>来源</h2><ul>${sources}</ul><h2>对象</h2><ul>${objects}</ul><h2>覆盖</h2><pre>${escape(JSON.stringify(review.coverage, null, 2))}</pre><h2>问题与答复</h2><ul>${issues}</ul><p>未读/未核项保持unknown/notChecked；本报告不含生产导出。</p></body></html>`;
}
