import { createHash } from 'node:crypto';
import type { Panel } from '../core/cabinet';
import type { ProjectState } from '../core/store';
import { machiningFaceOf } from '../core/machining-face';
import type { NestResult } from '../server/nest';
import { identityIndex, type JobIdentity } from './job-identity';
import { verifyNestForLabels } from './label-verify';
import { labelPrintHtml } from './label-print';
import { labelFabricationFields } from './label';
import type { LabelBoardInput } from './label-gen';
import type { NcIdentity } from './nc-identity';

interface ProductionLabelEntry {
  sourceBoardId: string;
  machineCode: string;
  banFile: string;
  sheetNo: string;
  ncFile: string;
  block: number;
  blockCount: number;
}

/** Construct machine labels only from a checked saved identity and frozen Session data. */
export function productionLabels(state: ProjectState, panels: readonly Panel[], cutlistCsv: string,
  nest: NestResult, revision: number, identity: JobIdentity, ncIdentity: NcIdentity, firstNcSheet?: number): {
    html: string; index: ProductionLabelEntry[]; bySheet: Map<string, string>;
  } {
  const mapped = identityIndex(identity);
  const moduleDeps = Object.fromEntries(state.order.map(id => {
    const c = state.cabinets[id]!;
    return [c.moduleId, { version: c.moduleVersion, hash: c.moduleHash }];
  }));
  const items = verifyNestForLabels({ nest, currentRevision: revision,
    currentCutlistHash: createHash('sha256').update(cutlistCsv).digest('hex'), currentModuleDeps: moduleDeps,
    panels: panels.map(p => ({ panelId: p.panelId, cabinetId: p.cabinetId, qty: p.qty,
      length: p.length, width: p.width, thickness: p.thickness, material: p.material,
      grain: p.grain, edgeband: { ...p.edgeband } })),
    edgebandThick: { F: 0, B: 0, L: 0, R: 0 }, // every current panel provides its effective values
  });
  if (mapped.size !== items.length) throw new Error('LABEL_IDENTITY：机床映射和排样实例数量不同');
  const byPanel = new Map(panels.map(p => [p.panelId, p]));
  const bySource = new Map(items.map(item => [item.srcId, item]));
  const order = ncIdentity.sheets;
  const start = firstNcSheet === undefined ? 0 : order.findIndex(sheet => sheet.sheet === firstNcSheet);
  if (start < 0) throw new Error(`LABEL_NC_SHEET：找不到标签起始大板 ${firstNcSheet}`);
  const orderedSheets = [...order.slice(start), ...order.slice(0, start)];
  const index: ProductionLabelEntry[] = [];
  const batches = new Map<string, LabelBoardInput[]>();
  const seen = new Set<string>();
  for (const sheet of orderedSheets) {
    const sheetNo = String(sheet.sheet).padStart(3, '0');
    const origin = sheet.machineFrame?.stockOrigin ?? { x: 0, y: 0 };
    const ncName = sheet.ncFile.slice('nc/'.length);
    const batch = sheet.parts.map(part => {
      const item = bySource.get(part.srcId), entry = mapped.get(part.srcId);
      const panel = item && byPanel.get(item.placement.panelId);
      if (!panel || !entry || seen.has(part.srcId) || entry.sourceCabinetId !== panel.cabinetId ||
        part.machineCode !== entry.machineCode || part.banFile !== `ban/${entry.machineCode}.ban`)
        throw new Error(`LABEL_IDENTITY：${part.srcId} 的 NC 块、来源柜体或机床板号不匹配`);
      seen.add(part.srcId);
      index.push({ sourceBoardId: part.srcId, machineCode: entry.machineCode, banFile: part.banFile, sheetNo, ncFile: sheet.ncFile,
        block: part.block, blockCount: sheet.parts.length });
      return { srcId: part.srcId, panelName: panel.name,
        ...labelFabricationFields(part.srcId, panel, panel.edgeband, state.panelLabelMarks?.[panel.panelId],
          machiningFaceOf(panel, state)),
        machineCode: entry.machineCode, sheetNo, ncName, ncBlock: `${part.block}/${sheet.parts.length}`,
        sheet: { pageW: sheet.board.L, pageH: sheet.board.W, material: sheet.material,
          thickness: sheet.thickness, machineAxes: !!sheet.machineFrame,
          rects: sheet.parts.map(p => ({ x: p.x - origin.x, y: p.y - origin.y, w: p.w, h: p.h,
            active: p.srcId === part.srcId, rotated: p.rotated ?? false })) }, qrUrl: null };
    });
    batches.set(`labels-by-sheet/${sheetNo}.html`, batch);
  }
  if (seen.size !== items.length) throw new Error('LABEL_IDENTITY：NC 块未完整覆盖经核对的物理板件');
  return { html: labelPrintHtml([...batches.values()].flat()), index,
    bySheet: new Map([...batches].map(([path, batch]) => [path, labelPrintHtml(batch)])) };
}
