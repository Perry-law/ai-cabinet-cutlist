import { createHash } from 'node:crypto';
import { canonicalWorkspaceJson, type WorkspaceContext } from '../core/workspace';
import { evalCtxOf, type ProjectState } from '../core/store';
import type { CabinetModule } from '../core/module';
import type { Panel } from '../core/cabinet';
import type { RulesContext } from '../core/rules';
import type { PreflightReport, CheckStatus } from '../core/preflight';
import { cutSize } from './cutsize';
import { toProjectJson } from './exporter';
import { buildNcIdentity, type NcIdentity } from './nc-identity';
import { sheetsFromNest, type NestLike } from './nc-export';
import type { HoleExportManifest } from './holes';
import type { JobIdentity } from './job-identity';
import { identityIndex } from './job-identity';
import type { ExplicitOperations } from './explicit-operations';
import type { BanBoardSpec } from './ban-writer';

export type CoverageTarget = 'nc' | 'ban' | 'both' | 'both_labels';
export type CoverageReportKind = 'candidate' | 'readback';

export interface EvidenceRef {
  kind: string;
  sourceId: string;
  path?: string | undefined;
  sha256?: string | undefined;
  note?: string | undefined;
}

export interface FieldEvidence {
  status: 'verified' | 'failed' | 'notChecked' | 'unknown';
  evidence: EvidenceRef[];
}

export interface FieldCoverage {
  recognition: FieldEvidence;
  processing: FieldEvidence;
  measurement: FieldEvidence;
  trialAssembly: FieldEvidence;
}

export interface CheckCoverage {
  id: string;
  status: CheckStatus;
  scope: { cabinetId?: string; sourceBoardId?: string };
  evidence: EvidenceRef[];
}

export interface RequirementCoverage {
  coverageKey: string;
  requirementId: string | null;
  scope: { cabinetId?: string; sourceBoardId?: string };
  kind: 'cut' | 'machining-coverage' | 'hole' | 'groove' | 'hardware' | 'label' | 'manual' | 'outsourced';
  requirement: {
    status: 'declared' | 'unknown' | 'notApplicable';
    source: EvidenceRef[];
    quantity: { value: number | null; unit: string };
  };
  capability: { status: 'supported' | 'notConfigured' | 'unsupported' | 'unknown' | 'notApplicable'; reason?: string };
  execution: {
    status: 'generated' | 'notGenerated' | 'stale' | 'failed' | 'notApplicable' | 'unknown';
    artifactKeys: string[];
    reconciliation: 'matched' | 'missing' | 'extra' | 'unknown' | 'notApplicable';
  };
  checks: CheckCoverage[];
  field: FieldCoverage;
}

export interface BoardCoverage {
  sourceBoardId: string;
  sourceCabinetId: string;
  panelId: string;
  machineCode: string | null;
  finished: { L: number; W: number; T: number };
  cutSize: { L: number; W: number };
  material: string;
  requirementKeys: string[];
  nc: { sheet: number; block: number; artifactKey: string } | null;
  banArtifactKey: string | null;
  labelArtifactKey: string | null;
}

export interface ArtifactCoverage {
  artifactKey: string;
  kind: 'nc' | 'ban' | 'label' | 'nc-identity' | 'other';
  path: string;
  expectedSha256: string | null;
  actualSha256: string | null;
  bytes: number | null;
  verification: 'candidate-only' | 'byte-readback' | 'semantic-readback';
}

export interface CoverageIssue {
  code: string;
  severity: 'error' | 'warning' | 'info';
  scope: { cabinetId?: string; sourceBoardId?: string };
  message: string;
  evidence: EvidenceRef[];
}

export interface TargetReadiness {
  target: CoverageTarget;
  draftReady: boolean;
  blockers: CoverageIssue[];
  unknowns: CoverageIssue[];
  notChecked: CoverageIssue[];
  released: false;
}

export interface MachineProfileEvidence {
  id: string;
  sha256: string;
  status: 'verified' | 'legacy-candidate' | 'unknown';
}

export interface CoverageReport {
  format: 'dsh-production-coverage-v1';
  reportKind: CoverageReportKind;
  target: CoverageTarget;
  context: WorkspaceContext;
  machineProfiles: MachineProfileEvidence[];
  inputHashes: {
    projectSha256: string;
    modulesSha256: Record<string, string>;
    rulesSha256: string | null;
    hardwareSha256: Record<string, string>;
    profileSha256: string | null;
    nestSha256: string | null;
    identitySha256: string | null;
  };
  requirements: RequirementCoverage[];
  boards: BoardCoverage[];
  artifacts: ArtifactCoverage[];
  issues: CoverageIssue[];
  readiness: TargetReadiness;
}

export interface NotApplicableDeclaration {
  id: string;
  kind: RequirementCoverage['kind'];
  scope: { cabinetId?: string; sourceBoardId?: string };
  evidence: EvidenceRef[];
}

export interface CompleteMachiningDeclaration {
  id: string;
  scope: { cabinetId?: string; sourceBoardId?: string };
  evidence: EvidenceRef[];
}

export interface ProductionCoverageInput {
  context: WorkspaceContext;
  target: CoverageTarget;
  reportKind: CoverageReportKind;
  state: ProjectState;
  modules: ReadonlyMap<string, CabinetModule>;
  rulesContext?: RulesContext;
  panels: Panel[];
  nest?: NestLike;
  nestFreshness: 'current' | 'missing' | 'stale' | 'notRequired';
  identity?: JobIdentity;
  holeManifest?: HoleExportManifest;
  banBoards?: BanBoardSpec[];
  preflight: PreflightReport;
  explicitOperations?: ExplicitOperations;
  artifacts?: ArtifactCoverage[];
  notApplicableDeclarations?: NotApplicableDeclaration[];
  completeMachiningDeclarations?: CompleteMachiningDeclaration[];
  ncMachine?: Parameters<typeof sheetsFromNest>[1];
  ncIdentityPath?: 'nc-identity.json' | 'nc/nc-identity.json';
  machineProfiles?: MachineProfileEvidence[];
  profile: { status: 'legacy-candidate' | 'verified' | 'unknown'; sha256: string | null };
}

const sha256 = (value: unknown): string => createHash('sha256').update(canonicalWorkspaceJson(value)).digest('hex');
const evidence = (kind: string, sourceId: string): EvidenceRef[] => [{ kind, sourceId }];
const includesNc = (target: CoverageTarget) => target !== 'ban';
const includesBan = (target: CoverageTarget) => target !== 'nc';
const fieldNotChecked = (): FieldCoverage => ({
  recognition: { status: 'notChecked', evidence: [] }, processing: { status: 'notChecked', evidence: [] },
  measurement: { status: 'notChecked', evidence: [] }, trialAssembly: { status: 'notChecked', evidence: [] },
});
const issue = (code: string, message: string, scope: CoverageIssue['scope'] = {},
  severity: CoverageIssue['severity'] = 'error'): CoverageIssue => ({ code, severity, scope, message, evidence: [] });

function validateArtifacts(input: ProductionCoverageInput): ArtifactCoverage[] {
  for (const artifact of input.artifacts ?? []) {
    if (!artifact.path || artifact.path.startsWith('/') || artifact.path.includes('\\') ||
      artifact.path.split('/').includes('..')) throw new Error('COVERAGE_ARTIFACT_PATH：产物路径必须相对job root且不得越界');
    if (input.reportKind === 'candidate' && (artifact.actualSha256 !== null || artifact.bytes !== null))
      throw new Error('COVERAGE_CANDIDATE_ARTIFACT：candidate不得包含实际产物hash/bytes');
    if (input.reportKind === 'readback' && (artifact.actualSha256 === null || artifact.bytes === null ||
      artifact.verification === 'candidate-only')) throw new Error('COVERAGE_READBACK_ARTIFACT：readback缺实际产物hash/bytes');
  }
  return [...(input.artifacts ?? [])];
}

export function buildProductionCoverage(input: ProductionCoverageInput): CoverageReport {
  const blockers: CoverageIssue[] = [], unknowns: CoverageIssue[] = [], notChecked: CoverageIssue[] = [];
  for (const declaration of [...(input.notApplicableDeclarations ?? []), ...(input.completeMachiningDeclarations ?? [])]) {
    if (!declaration.evidence.length || declaration.evidence.some(item => !item.kind.trim() || !item.sourceId.trim()))
      throw new Error(`COVERAGE_DECLARATION_EVIDENCE：${declaration.id}缺有效证据kind/sourceId`);
  }
  const suppliedArtifacts = validateArtifacts(input);
  const preflightTarget = input.target === 'nc' ? 'nc' : input.target === 'ban' ? 'ban' : 'full';
  if (input.preflight.target !== preflightTarget)
    throw new Error(`COVERAGE_TARGET：preflight目标${input.preflight.target}与报告${input.target}不符`);
  for (const error of input.preflight.errors)
    blockers.push(issue(error.code, error.message, {
      ...(error.objectId?.cabinetId ? { cabinetId: error.objectId.cabinetId } : {}),
      ...(error.objectId?.boardId ? { sourceBoardId: error.objectId.boardId } : {}),
    }));

  const globalChecks: CheckCoverage[] = input.preflight.checks.map(check => ({
    id: check.id, status: check.status, scope: {}, evidence: evidence('preflight', check.id),
  }));
  for (const [id, label] of [['assembly.sequence', '装配顺序'], ['assembly.hinge-shelf', '门铰与层板避让']] as const)
    globalChecks.push({ id, status: 'notChecked', scope: {}, evidence: evidence('manual-check', label) });
  for (const check of globalChecks) if (check.status === 'notChecked')
    notChecked.push(issue(check.id, `检查未执行：${check.id}`, {}, 'warning'));
  notChecked.push(issue('FIELD_NOT_CHECKED', '设备识别、实际加工、量测和试装按现场证据另验', {}, 'info'));
  if (input.profile.status === 'legacy-candidate')
    notChecked.push(issue('DEVICE_PROFILE_LEGACY', '当前为可复现的历史候选设备配置，不等于设备认证', {}, 'info'));
  if (input.profile.status === 'unknown') {
    unknowns.push(issue('DEVICE_PROFILE_UNKNOWN', '设备profile未知', {}, 'warning'));
    blockers.push(issue('DEVICE_PROFILE_UNKNOWN', '设备关键参数未知，阻断其控制的新程序'));
  }

  const identities = input.identity ? identityIndex(input.identity) : undefined;
  const boards: BoardCoverage[] = [];
  for (const panel of input.panels) {
    for (let instance = 1; instance <= panel.qty; instance++) {
      const sourceBoardId = panel.qty > 1 ? `${panel.panelId}#${instance}` : panel.panelId;
      const machineCode = input.target !== 'nc' ? identities?.get(sourceBoardId)?.machineCode ?? null : null;
      boards.push({ sourceBoardId, sourceCabinetId: panel.cabinetId, panelId: panel.panelId, machineCode,
        finished: { L: panel.length, W: panel.width, T: panel.thickness },
        cutSize: cutSize(panel.length, panel.width, panel.edgeband), material: panel.material,
        requirementKeys: [], nc: null,
        banArtifactKey: machineCode ? `ban:${machineCode}` : null,
        labelArtifactKey: machineCode ? `label:${machineCode}` : null });
    }
  }
  const boardIds = new Set(boards.map(board => board.sourceBoardId));
  if (includesBan(input.target)) {
    if (!input.holeManifest) blockers.push(issue('HOLE_MANIFEST_MISSING', 'BAN缺当前孔位manifest'));
    else {
      if (input.holeManifest.revision !== input.context.revision)
        blockers.push(issue('HOLE_MANIFEST_STALE', `孔manifest revision ${input.holeManifest.revision}不属于当前${input.context.revision}`));
      if (input.holeManifest.rulesLib !== (input.state.rulesLib?.fingerprint ?? null))
        blockers.push(issue('HOLE_MANIFEST_STALE', '孔manifest规则指纹与当前项目不符'));
      for (const dep of input.holeManifest.moduleDeps) {
        const cabinet = input.state.cabinets[dep.cabinetId];
        if (!cabinet || cabinet.moduleId !== dep.moduleId || cabinet.moduleVersion !== dep.moduleVersion || cabinet.moduleHash !== dep.moduleHash)
          blockers.push(issue('HOLE_MANIFEST_STALE', `孔manifest模块快照不符：${dep.cabinetId}`));
      }
    }
    if (input.identity) for (const entry of input.identity.entries) {
      const board = boards.find(item => item.sourceBoardId === entry.sourceBoardId);
      if (!board || board.sourceCabinetId !== entry.sourceCabinetId)
        blockers.push(issue('JOB_IDENTITY', `身份含额外或错柜板件：${entry.sourceBoardId}`));
    }
  }

  let ncIdentity: NcIdentity | undefined;
  if (includesNc(input.target) && input.nestFreshness === 'current' && input.nest) {
    const toolDiameter = input.nest.params?.cutterDiameter;
    if (toolDiameter === undefined) blockers.push(issue('NC_TOOL_UNKNOWN', '当前排样缺刀径'));
    else {
      try {
        ncIdentity = buildNcIdentity(sheetsFromNest(input.nest, input.ncMachine), { toolDiameter,
          ...(input.target !== 'nc' && input.identity ? { identity: input.identity } : {}) });
      } catch (error) { blockers.push(issue('NC_IDENTITY', (error as Error).message)); }
    }
  }

  const artifactMap = new Map<string, ArtifactCoverage>();
  const ncIdentityPath = input.ncIdentityPath ?? 'nc-identity.json';
  if (ncIdentity) {
    for (const sheet of ncIdentity.sheets) artifactMap.set(`nc:${sheet.ncFile}`, {
      artifactKey: `nc:${sheet.ncFile}`, kind: 'nc', path: sheet.ncFile,
      expectedSha256: sheet.ncSha256, actualSha256: null, bytes: null, verification: 'candidate-only' });
    const text = JSON.stringify(ncIdentity, null, 2) + '\n';
    artifactMap.set('nc-identity', { artifactKey: 'nc-identity', kind: 'nc-identity', path: ncIdentityPath,
      expectedSha256: createHash('sha256').update(text).digest('hex'), actualSha256: null, bytes: null,
      verification: 'candidate-only' });
  }
  for (const artifact of suppliedArtifacts) artifactMap.set(artifact.artifactKey, artifact);
  const artifacts = [...artifactMap.values()].sort((a, b) => a.artifactKey.localeCompare(b.artifactKey));
  for (const artifact of artifacts) {
    if (artifact.expectedSha256 && artifact.actualSha256 && artifact.expectedSha256 !== artifact.actualSha256)
      blockers.push(issue('ARTIFACT_HASH_MISMATCH', `产物hash不符：${artifact.path}`));
  }
  if (input.reportKind === 'readback') {
    for (const artifact of artifacts) if (artifact.actualSha256 === null || artifact.bytes === null || artifact.verification === 'candidate-only')
      throw new Error(`COVERAGE_READBACK_ARTIFACT：最终产物仍只有candidate：${artifact.path}`);
    if (includesNc(input.target)) {
      if (!artifactMap.has('nc-identity')) throw new Error('COVERAGE_READBACK_ARTIFACT：缺实际NC身份映射');
      for (const sheet of ncIdentity?.sheets ?? []) if (!artifactMap.has(`nc:${sheet.ncFile}`))
        throw new Error(`COVERAGE_READBACK_ARTIFACT：缺实际NC文件：${sheet.ncFile}`);
    }
  }

  const ncBySource = new Map<string, { sheet: number; block: number; artifactKey: string }>();
  for (const sheet of ncIdentity?.sheets ?? []) for (const part of sheet.parts) {
    ncBySource.set(part.srcId, { sheet: sheet.sheet, block: part.block, artifactKey: `nc:${sheet.ncFile}` });
    if (!boardIds.has(part.srcId)) blockers.push(issue('EXECUTION_EXTRA', `排样含项目外物理实例：${part.srcId}`));
  }
  for (const board of boards) {
    board.nc = ncBySource.get(board.sourceBoardId) ?? null;
    if (board.banArtifactKey && !artifactMap.has(board.banArtifactKey)) board.banArtifactKey = null;
    if (board.labelArtifactKey && !artifactMap.has(board.labelArtifactKey)) board.labelArtifactKey = null;
    if (includesBan(input.target)) {
      if (!board.machineCode) blockers.push(issue('JOB_IDENTITY', `BAN缺已核机床板号：${board.sourceBoardId}`, {
        cabinetId: board.sourceCabinetId, sourceBoardId: board.sourceBoardId }));
      else if (!board.banArtifactKey) blockers.push(issue('BAN_NOT_GENERATED', `BAN产物未生成：${board.sourceBoardId}`, {
        cabinetId: board.sourceCabinetId, sourceBoardId: board.sourceBoardId }));
    }
  }

  const requirements: RequirementCoverage[] = [];
  const link = (boardId: string, key: string) => {
    const board = boards.find(item => item.sourceBoardId === boardId);
    if (board) board.requirementKeys.push(key);
  };
  const blockFor = (req: RequirementCoverage, target: 'nc' | 'ban' | 'label') => {
    const applies = target === 'nc' ? includesNc(input.target) : target === 'ban' ? includesBan(input.target) : input.target === 'both_labels';
    if (!applies || req.requirement.status === 'notApplicable') return;
    if (req.requirement.status === 'unknown') {
      blockers.push(issue('REQUIREMENT_UNKNOWN', `需求未确认：${req.coverageKey}`, req.scope));
      return;
    }
    if (req.capability.status === 'notConfigured' || req.capability.status === 'unsupported' || req.capability.status === 'unknown') {
      blockers.push(issue('CAPABILITY_NOT_READY', `工艺未配置或不支持：${req.coverageKey}`, req.scope));
      return;
    }
    if (req.execution.status !== 'generated' || req.execution.reconciliation === 'missing' || req.execution.reconciliation === 'extra')
      blockers.push(issue('EXECUTION_NOT_READY', `工序未生成/数量不符/已过期：${req.coverageKey}`, req.scope));
  };

  for (const board of boards) {
    const key = `cut:${board.sourceBoardId}`;
    link(board.sourceBoardId, key);
    const nc = ncBySource.get(board.sourceBoardId);
    const targetApplies = includesNc(input.target);
    const unsupported = input.preflight.errors.some(error => error.code === 'NC_OUTLINE_UNSUPPORTED' && error.objectId?.boardId === board.sourceBoardId);
    const execution: RequirementCoverage['execution'] = !targetApplies ? { status: 'notApplicable', artifactKeys: [], reconciliation: 'notApplicable' }
      : input.nestFreshness === 'stale' ? { status: 'stale', artifactKeys: [], reconciliation: 'missing' }
      : input.nestFreshness !== 'current' ? { status: 'notGenerated', artifactKeys: [], reconciliation: 'missing' }
      : nc && (input.reportKind === 'candidate' || artifactMap.get(nc.artifactKey)?.actualSha256)
        ? { status: 'generated', artifactKeys: [nc.artifactKey], reconciliation: 'matched' }
        : { status: 'notGenerated', artifactKeys: [], reconciliation: 'missing' };
    const req: RequirementCoverage = { coverageKey: key, requirementId: key,
      scope: { cabinetId: board.sourceCabinetId, sourceBoardId: board.sourceBoardId }, kind: 'cut',
      requirement: { status: 'declared', source: evidence('derived-geometry', board.sourceBoardId), quantity: { value: 1, unit: 'operation' } },
      capability: { status: unsupported ? 'unsupported' : 'supported' }, execution, checks: globalChecks, field: fieldNotChecked() };
    requirements.push(req); blockFor(req, 'nc');

    if (input.target === 'both_labels') {
      const labelKey = `label:${board.sourceBoardId}`; link(board.sourceBoardId, labelKey);
      const artifactKey = board.labelArtifactKey;
      const labelReq: RequirementCoverage = { coverageKey: labelKey, requirementId: labelKey,
        scope: { cabinetId: board.sourceCabinetId, sourceBoardId: board.sourceBoardId }, kind: 'label',
        requirement: { status: 'declared', source: evidence('target-label', board.sourceBoardId), quantity: { value: 1, unit: 'operation' } },
        capability: { status: board.machineCode ? 'supported' : 'notConfigured' },
        execution: artifactKey ? { status: 'generated', artifactKeys: [artifactKey], reconciliation: 'matched' }
          : { status: 'notGenerated', artifactKeys: [], reconciliation: 'missing' },
        checks: globalChecks, field: fieldNotChecked() };
      requirements.push(labelReq); blockFor(labelReq, 'label');
    }
  }

  for (const declaration of input.notApplicableDeclarations ?? []) {
    const req: RequirementCoverage = { coverageKey: declaration.id, requirementId: declaration.id, scope: declaration.scope,
      kind: declaration.kind,
      requirement: { status: 'notApplicable', source: declaration.evidence, quantity: { value: 0, unit: 'operation' } },
      capability: { status: 'notApplicable' },
      execution: { status: 'notApplicable', artifactKeys: [], reconciliation: 'notApplicable' },
      checks: globalChecks, field: fieldNotChecked() };
    requirements.push(req);
    if (declaration.scope.sourceBoardId) link(declaration.scope.sourceBoardId, declaration.id);
  }

  for (const declaration of input.completeMachiningDeclarations ?? []) {
    requirements.push({ coverageKey: declaration.id, requirementId: declaration.id, scope: declaration.scope,
      kind: 'machining-coverage',
      requirement: { status: 'declared', source: declaration.evidence, quantity: { value: null, unit: 'operation' } },
      capability: { status: 'supported' },
      execution: { status: 'notApplicable', artifactKeys: [], reconciliation: 'notApplicable' },
      checks: globalChecks, field: fieldNotChecked() });
    if (declaration.scope.sourceBoardId) link(declaration.scope.sourceBoardId, declaration.id);
  }

  const matchedHoleIds = new Set<string>();
  for (const cabinetId of input.state.order) {
    const cabinet = input.state.cabinets[cabinetId]!, mod = input.modules.get(cabinet.moduleId)!;
    const manifestCabinet = input.holeManifest?.cabinets.find(item => item.id === cabinetId);
    const boardIdOf = (panelId: string, instance: number) => {
      const definition = mod.panels.find(panel => panel.id === panelId);
      return `${cabinetId}/${panelId}${definition && definition.qty > 1 ? `#${instance}` : ''}`;
    };
    for (const slot of mod.grooves ?? []) {
      if (slot.cabinetId !== cabinetId) continue;
      const key = `groove:${slot.grooveId}`;
      link(slot.sourceBoardId, key);
      const scope = { cabinetId: slot.cabinetId, sourceBoardId: slot.sourceBoardId };
      const board = boards.find(item => item.sourceBoardId === slot.sourceBoardId);
      const generated = input.banBoards?.find(item => item.code === slot.sourceBoardId)?.holes
        .some(hole => hole.kind === 'SlotL' && hole.name === slot.grooveId) ?? false;
      const configured = slot.state === 'configured' && slot.execution.kind === 'current-ban-mpr' &&
        Boolean(slot.execution.profileId) && slot.scope.purpose !== 'unknown';
      const req: RequirementCoverage = { coverageKey: key, requirementId: slot.requirementId, scope, kind: 'groove',
        requirement: { status: slot.scope.purpose === 'unknown' || slot.state === 'unknown' ? 'unknown' : 'declared',
          source: slot.evidence, quantity: { value: 1, unit: 'operation' } },
        capability: { status: !includesBan(input.target) ? 'notApplicable' : configured ? 'supported' : 'notConfigured' },
        execution: !includesBan(input.target) ? { status: 'notApplicable', artifactKeys: [], reconciliation: 'notApplicable' }
          : generated ? { status: 'generated', artifactKeys: board?.banArtifactKey ? [board.banArtifactKey] : [], reconciliation: 'matched' }
          : { status: 'notGenerated', artifactKeys: [], reconciliation: 'missing' },
        checks: globalChecks, field: fieldNotChecked() };
      requirements.push(req); blockFor(req, 'ban');
    }
    for (const connection of mod.connections ?? []) {
      const fullId = `${cabinetId}/${connection.connectionId}`, key = `connection:${fullId}`;
      const edgeId = boardIdOf(connection.edge.panelId, connection.edge.instance);
      const receiverId = boardIdOf(connection.receiver.panelId, connection.receiver.instance);
      link(edgeId, key); link(receiverId, key);
      const holes = manifestCabinet?.holes.filter(hole => hole.connectionId === fullId) ?? [];
      for (const hole of holes) matchedHoleIds.add(hole.holeId);
      const failed = manifestCabinet?.unsupported.some(item => 'connectionId' in item && item.connectionId === fullId) ||
        manifestCabinet?.errors.some(error => error.connectionId === fullId);
      const req: RequirementCoverage = { coverageKey: key, requirementId: fullId, scope: { cabinetId }, kind: 'hardware',
        requirement: { status: 'declared', source: evidence('module-connection', fullId), quantity: { value: 1, unit: 'operation' } },
        capability: { status: !includesBan(input.target) ? 'notApplicable' : failed ? 'notConfigured' : 'supported' },
        execution: !includesBan(input.target) ? { status: 'notApplicable', artifactKeys: [], reconciliation: 'notApplicable' }
          : holes.length ? { status: 'generated', artifactKeys: [], reconciliation: 'matched' }
          : { status: 'notGenerated', artifactKeys: [], reconciliation: 'missing' },
        checks: globalChecks, field: fieldNotChecked() };
      requirements.push(req); blockFor(req, 'ban');
    }
    for (const request of mod.machiningRequirements ?? []) {
      const fullId = `${cabinetId}/${request.requirementId}`, key = `requirement:${fullId}`;
      const boardId = boardIdOf(request.panelId, request.instance); link(boardId, key);
      const explicitIds = new Set((input.explicitOperations?.operations ?? [])
        .filter(operation => operation.requirementId === fullId).map(operation => operation.id));
      const holes = manifestCabinet?.holes.filter(hole => hole.connectionId === fullId || explicitIds.has(hole.holeId)) ?? [];
      for (const hole of holes) matchedHoleIds.add(hole.holeId);
      const expected = request.kind === 'hinge_cup' ? request.quantity : null;
      const reconciliation = expected === null ? (holes.length ? 'matched' : 'missing')
        : holes.length === expected ? 'matched' : holes.length < expected ? 'missing' : 'extra';
      const req: RequirementCoverage = { coverageKey: key, requirementId: fullId,
        scope: { cabinetId, sourceBoardId: boardId }, kind: request.kind === 'hinge_cup' ? 'hole' : 'hardware',
        requirement: { status: 'declared', source: evidence('machining-requirement', request.evidence.source),
          quantity: { value: request.quantity, unit: request.kind === 'hinge_cup' ? 'hole' : 'operation' } },
        capability: { status: !includesBan(input.target) ? 'notApplicable' : holes.length ? 'supported' : 'notConfigured' },
        execution: !includesBan(input.target) ? { status: 'notApplicable', artifactKeys: [], reconciliation: 'notApplicable' }
          : holes.length ? { status: 'generated', artifactKeys: [], reconciliation }
          : { status: 'notGenerated', artifactKeys: [], reconciliation: 'missing' },
        checks: globalChecks, field: fieldNotChecked() };
      requirements.push(req); blockFor(req, 'ban');
    }
  }

  if (includesBan(input.target)) for (const cabinet of input.holeManifest?.cabinets ?? []) for (const hole of cabinet.holes) {
    if (!matchedHoleIds.has(hole.holeId)) blockers.push(issue('EXECUTION_EXTRA', `需求外孔未对账：${hole.holeId}`, {
      cabinetId: cabinet.id, sourceBoardId: hole.boardId }));
  }

  const completeMachining = new Set<string>();
  for (const declaration of [...(input.completeMachiningDeclarations ?? []),
    ...(input.notApplicableDeclarations ?? []).filter(item => item.kind === 'machining-coverage')]) {
    if (declaration.scope.sourceBoardId) completeMachining.add(declaration.scope.sourceBoardId);
    if (declaration.scope.cabinetId) completeMachining.add(declaration.scope.cabinetId);
  }
  for (const board of boards) {
    if (completeMachining.has(board.sourceBoardId) || completeMachining.has(board.sourceCabinetId)) continue;
    const key = `unknown-machining:${board.sourceBoardId}`;
    const req: RequirementCoverage = { coverageKey: key, requirementId: null,
      scope: { cabinetId: board.sourceCabinetId, sourceBoardId: board.sourceBoardId }, kind: 'machining-coverage',
      requirement: { status: 'unknown', source: [], quantity: { value: null, unit: 'operation' } },
      capability: { status: 'unknown' }, execution: { status: 'unknown', artifactKeys: [], reconciliation: 'unknown' },
      checks: globalChecks, field: fieldNotChecked() };
    requirements.push(req); unknowns.push(issue('REQUIREMENT_UNKNOWN', `板件孔槽/五金需求未确认：${board.sourceBoardId}`, req.scope, 'warning'));
    blockFor(req, 'ban');
  }

  for (const manual of input.explicitOperations?.manual ?? []) {
    requirements.push({ coverageKey: `manual:${manual.id}`, requirementId: manual.id, scope: {}, kind: 'manual',
      requirement: { status: 'declared', source: evidence('manual-operation', manual.id),
        quantity: { value: manual.quantity ?? 1, unit: 'manual-item' } },
      capability: { status: 'supported' },
      execution: { status: 'notApplicable', artifactKeys: [], reconciliation: 'notApplicable' },
      checks: globalChecks, field: fieldNotChecked() });
    notChecked.push(issue('MANUAL_NOT_VERIFIED', `人工工序未验证：${manual.process}`, {}, 'info'));
  }

  for (const req of requirements) if (req.requirement.status === 'unknown' &&
    !unknowns.some(item => item.code === 'REQUIREMENT_UNKNOWN' && item.message.includes(req.coverageKey)))
    unknowns.push(issue('REQUIREMENT_UNKNOWN', `需求未确认：${req.coverageKey}`, req.scope, 'warning'));

  const report: CoverageReport = {
    format: 'dsh-production-coverage-v1', reportKind: input.reportKind, target: input.target, context: input.context,
    machineProfiles: input.machineProfiles ?? [],
    inputHashes: {
      projectSha256: createHash('sha256').update(toProjectJson(input.state, input.rulesContext)).digest('hex'),
      modulesSha256: Object.fromEntries([...input.modules].map(([id, module]) => [id, sha256(module)])),
      rulesSha256: input.rulesContext ? sha256({ state: input.state.rulesLib, rules: [...input.rulesContext.rules.values()] }) : null,
      hardwareSha256: Object.fromEntries([...(input.rulesContext?.hardware ?? new Map()).entries()].map(([id, hardware]) => [id, sha256(hardware)])),
      profileSha256: input.machineProfiles?.length === 1 ? input.machineProfiles[0]!.sha256 : input.profile.sha256,
      nestSha256: input.nest ? sha256(input.nest) : null,
      identitySha256: input.identity ? sha256(input.identity) : null,
    },
    requirements, boards, artifacts,
    issues: [...blockers, ...unknowns, ...notChecked],
    readiness: { target: input.target, draftReady: blockers.length === 0, blockers, unknowns, notChecked, released: false },
  };
  return report;
}
