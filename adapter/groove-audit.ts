import { createHash } from 'node:crypto';
import { parseBan } from './ban';

export interface MprDocument { sourceId: string; versionId: string; text: string }
export interface GrooveAuditScope {
  orderId: string; versionId: string; boardThicknessMm: number; auditProfileId: string;
  sourceRefs: { kind: string; sourceId: string; path?: string; sha256?: string; note?: string }[];
}
export interface GrooveAuditSlot {
  auditId: string; sourceBoardCode: string; nativeFace: 'A' | 'B';
  start: [number, number, number]; end: [number, number, number];
  widthMm: number; depthMm: number; form: 'unknown';
  processAssignment: 'current-operation' | 'outside-current-operation' | 'unspecified';
  fileMatched: boolean; purpose: 'unknown'; mprSourceId: string | null;
  evidence: { kind: string; sourceId: string; sha256?: string }[];
}
export interface GrooveAudit {
  format: 'dsh-groove-audit-v1'; orderId: string; versionId: string;
  slots: GrooveAuditSlot[];
  diagnostics: { code: string; message: string; slotId?: string }[];
}
interface Nut { sourceId: string; nb: number; ti: number; points: [number, number][] }

const number = (value: string | undefined): number | null => {
  if (value === undefined || !value.trim()) return null;
  const result = Number(value); return Number.isFinite(result) ? result : null;
};
function nuts(doc: MprDocument): Nut[] {
  return [...doc.text.matchAll(/<109\b([\s\S]*?)(?=<[0-9]|!|$)/g)].flatMap(match => {
    const attrs = new Map([...match[1]!.matchAll(/([A-Z]+)="([^"]*)"/g)].map(item => [item[1]!, item[2]!]));
    const nb = number(attrs.get('NB')), ti = number(attrs.get('TI'));
    const points: [number, number][] = [[number(attrs.get('XA'))!, number(attrs.get('YA'))!],
      [number(attrs.get('XE'))!, number(attrs.get('YE'))!]];
    return nb === null || ti === null || points.some(point => point.some(value => value === null)) ? []
      : [{ sourceId: doc.sourceId, nb, ti, points }];
  });
}
const close = (a: number, b: number) => Math.abs(a - b) <= 0.005;
function samePoints(a: [number, number][], b: [number, number][]): boolean {
  const direct = a.every((point, i) => close(point[0], b[i]![0]) && close(point[1], b[i]![1]));
  const reverse = a.every((point, i) => close(point[0], b[1 - i]![0]) && close(point[1], b[1 - i]![1]));
  return direct || reverse;
}

export function auditGroovePair(banText: string, documents: MprDocument[], scope: GrooveAuditScope): GrooveAudit {
  const board = parseBan(banText);
  const sameVersion = documents.filter(doc => doc.versionId === scope.versionId);
  const available = sameVersion.flatMap(nuts);
  const profileApplies = board.thickness === 18 && scope.boardThicknessMm === 18 && scope.auditProfileId === 'ban-mpr-18mm-v1';
  const diagnostics: GrooveAudit['diagnostics'] = [];
  const slots = board.holes.filter(hole => hole.kind === 'SlotL').map(hole => {
    const auditId = `audit:${board.code}:${createHash('sha256').update(hole.raw).digest('hex').slice(0, 16)}`;
    const widthMm = Number(hole.width), depthMm = hole.depth;
    const nativeFace = hole.face as 'A' | 'B';
    const points = [hole.start, hole.end].map(point => nativeFace === 'A'
      ? [point[1], board.width - point[0]] : [point[1], point[0]]) as [number, number][];
    const match = profileApplies && hole.processAssignment === 'current-operation' ? available.find(nut =>
      close(nut.nb, widthMm) && close(nut.ti, depthMm) && samePoints(nut.points, points)) : undefined;
    if (hole.processAssignment === 'current-operation' && !profileApplies)
      diagnostics.push({ code: 'GROOVE_PROFILE', message: '仅ban-mpr-18mm-v1允许本批面/深度/坐标换算', slotId: auditId });
    else if (hole.processAssignment === 'current-operation' && !match)
      diagnostics.push({ code: sameVersion.length ? 'GROOVE_MPR_MISSING' : 'GROOVE_VERSION',
        message: '当前工序槽未找到同版同参数/坐标的MPR Nut', slotId: auditId });
    return { auditId, sourceBoardCode: board.code, nativeFace,
      start: [...hole.start] as [number, number, number], end: [...hole.end] as [number, number, number],
      widthMm, depthMm, form: 'unknown' as const, processAssignment: hole.processAssignment,
      fileMatched: Boolean(match), purpose: 'unknown' as const, mprSourceId: match?.sourceId ?? null,
      evidence: [...scope.sourceRefs, ...(match ? [{ kind: 'real-mpr', sourceId: match.sourceId }] : [])] };
  });
  return { format: 'dsh-groove-audit-v1', orderId: scope.orderId, versionId: scope.versionId, slots, diagnostics };
}
