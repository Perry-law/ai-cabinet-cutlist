import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { canonicalWorkspaceJson, type WorkspaceContext } from '../core/workspace';
import { loadModuleDir, type CabinetModule } from '../core/module';
import { buildBoardMaterials, type BoardGeometry } from '../core/connections';
import { evalCtxOf, type ProjectState } from '../core/store';
import { resolveProjectModules } from '../core/structure';
import { buildCutlist, toCsv } from '../adapter/exporter';
import { holesToCsv, type HoleExportManifest } from '../adapter/holes';
import { ExplicitOperationsSchema, prepareHoleManifest, type ExplicitOperations } from '../adapter/explicit-operations';
import { banSpecsFromManifest, writeBanDrafts, assertJobOutputDir } from '../adapter/ban-export';
import { writeBan, type BanBoardSpec } from '../adapter/ban-writer';
import { parseBan } from '../adapter/ban';
import { makeBanGrainTemplate, resolveBanGrains } from '../adapter/ban-grain';
import { identityIndex, rekeyBoardGeometries, rekeyBanSpecs, type JobIdentity } from '../adapter/job-identity';
import { assertRectangularNcGeometry } from '../adapter/nc-outline-guard';
import { assertNestMatchesProject, expectedFromCutlist, sheetsFromNest, writeNcDrafts, renderSheetNc, ncFileName } from '../adapter/nc-export';
import { buildNcIdentity, type NcIdentity } from '../adapter/nc-identity';
import { runPreflight, mapErrorToIssues } from '../adapter/preflight';
import { productionLabels } from '../adapter/production-labels';
import { buildProductionCoverage, type ArtifactCoverage, type CoverageReport, type MachineProfileEvidence } from '../adapter/production-coverage';
import { grooveToBanSlot } from '../adapter/groove-export';
import { assertOperationProfile, machineProfileHash, MachineProfileSchema, ncMachineOf,
  type MachineOperation, type MachineProfile } from '../adapter/machine-profile';
import type { NestResult } from './nest';
import type { PreflightCandidates } from '../adapter/preflight';
import { DraftWorkerActionSchema, type DraftWorkerAction, type ProductionResult } from '../desktop/production-contract';
import type { WorkspaceController } from './workspace-controller';

const hash = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const stable = canonicalWorkspaceJson;
const MACHINE_PROFILE_FILES = ['lnc-router-rectangle.json', 'six-sided-drill-ban.json'] as const;
interface LoadedMachineProfile { evidence: MachineProfileEvidence; profile: MachineProfile }
interface Evidence { format: 1; kind: 'identity' | 'grain' | 'operations'; context: WorkspaceContext; projectHash: string; identityId: string | null; data: unknown }

/** Synchronous preparation/write runs in the utility worker; HTTP pages never supply file paths. */
export class DraftExportService {
  private readonly evidenceRoot: string;
  private readonly machineOverridesDir: string;
  constructor(private readonly controller: WorkspaceController, appData: string,
    private readonly forbiddenRoots: string[] = [],
    private readonly testHooks: { beforeReadback?: (staging: string) => void; beforeCommit?: () => void } = {},
    private readonly profilesDir = resolve('profiles')) {
    this.evidenceRoot = join(appData, 'draft-evidence');
    this.machineOverridesDir = join(appData, 'machine-profiles');
  }

  private loadMachineProfiles(target: 'ban' | 'nc' | 'both' | 'both_labels'): LoadedMachineProfile[] {
    const files = target === 'nc' ? MACHINE_PROFILE_FILES.slice(0, 1)
      : target === 'ban' ? MACHINE_PROFILE_FILES.slice(1) : MACHINE_PROFILE_FILES;
    return files.map(file => {
      const override = join(this.machineOverridesDir, file);
      const fromOverride = file === MACHINE_PROFILE_FILES[0] && existsSync(override);
      const profile = MachineProfileSchema.parse(JSON.parse(readFileSync(fromOverride ? override : join(this.profilesDir, file), 'utf8')));
      if (fromOverride && !profile.ncCoordinates) throw new Error('NC_MACHINE_FRAME：本地开料机配置缺已核坐标');
      return { profile, evidence: { id: profile.id, sha256: machineProfileHash(profile), status: profile.status } };
    });
  }

  private checkMachineOperations(action: Extract<DraftWorkerAction, { operation: 'export' }>,
    profiles: LoadedMachineProfile[], boards: BoardGeometry[], sourceSpecs: BanBoardSpec[],
    nest: Parameters<typeof sheetsFromNest>[0] | undefined): MachineOperation[] {
    const operations: MachineOperation[] = [];
    const boardById = new Map(boards.map(board => [board.boardId, board]));
    if (action.target !== 'nc') {
      const loaded = profiles.find(item => item.profile.deviceKind === 'six-sided-drill');
      if (!loaded) throw new Error('OPERATION_PROFILE：缺BAN设备profile');
      for (const spec of sourceSpecs) {
        const board = boardById.get(spec.code);
        if (!board) throw new Error('OPERATION_PROFILE：BAN来源板件不存在');
        const operation: MachineOperation = {
          format: 'dsh-machine-operation-v1', operationId: `ban:${spec.code}`, kind: 'ban',
          sourceBoardId: spec.code, requirementId: null, profileId: loaded.profile.id,
          profileSha256: loaded.evidence.sha256, profileRevision: loaded.profile.controller.revision,
          verification: loaded.profile.status, evidence: structuredClone(loaded.profile.evidence),
          toolDiameterMm: null, thicknessMm: spec.thickness,
          nativeFaces: [...new Set([spec.planeNo ?? 'A', ...spec.holes.map(hole => hole.face)])] as MachineOperation['nativeFaces'],
          nativeTransform: board.nativeTransform ? structuredClone(board.nativeTransform) : null,
        };
        assertOperationProfile(operation, loaded.profile); operations.push(operation);
      }
    }
    if (action.target !== 'ban') {
      const loaded = profiles.find(item => item.profile.deviceKind === 'lnc-router');
      if (!loaded || !nest) throw new Error('OPERATION_PROFILE：缺NC设备profile或排样');
      const toolDiameterMm = nest.params!.cutterDiameter!;
      for (const sheet of sheetsFromNest(nest, ncMachineOf(loaded.profile))) for (const part of sheet.parts) {
        if (!part.srcId) throw new Error('OPERATION_PROFILE：NC刀路块缺物理板件ID');
        const operation: MachineOperation = {
          format: 'dsh-machine-operation-v1',
          operationId: `rectangle-cut:${ncFileName(sheet.index, sheet.thickness, sheet.material)}:${part.srcId}`,
          kind: 'rectangle-cut', sourceBoardId: part.srcId, requirementId: null,
          profileId: loaded.profile.id, profileSha256: loaded.evidence.sha256,
          profileRevision: loaded.profile.controller.revision, verification: loaded.profile.status,
          evidence: structuredClone(loaded.profile.evidence), toolDiameterMm, thicknessMm: sheet.thickness,
          nativeFaces: null, nativeTransform: null,
        };
        assertOperationProfile(operation, loaded.profile); operations.push(operation);
      }
    }
    return operations;
  }

  private grooveMachineOperations(profiles: LoadedMachineProfile[], state: ProjectState,
    evaluated: ReadonlyMap<string, CabinetModule>, boards: BoardGeometry[], sourceSpecs: BanBoardSpec[],
    currentRevision: number): MachineOperation[] {
    const loaded = profiles.find(item => item.profile.deviceKind === 'six-sided-drill');
    if (!loaded) throw new Error('OPERATION_PROFILE：缺槽BAN设备profile');
    const operations: MachineOperation[] = [];
    const boardById = new Map(boards.map(board => [board.boardId, board]));
    for (const id of state.order) for (const slot of evaluated.get(state.cabinets[id]!.moduleId)!.grooves ?? []) {
      if (slot.cabinetId !== id) continue;
      const spec = sourceSpecs.find(board => board.code === slot.sourceBoardId);
      const board = boardById.get(slot.sourceBoardId);
      if (!spec || !board) throw new Error(`GROOVE_BOARD：槽${slot.grooveId}的来源板件不一致`);
      if (slot.execution.profileId !== loaded.profile.id)
        throw new Error(`GROOVE_PROFILE：槽${slot.grooveId}声明${slot.execution.profileId}与实际${loaded.profile.id}不符`);
      grooveToBanSlot(slot, spec, currentRevision);
      const operation: MachineOperation = {
        format: 'dsh-machine-operation-v1', operationId: `ban:groove:${slot.grooveId}`, kind: 'ban',
        sourceBoardId: slot.sourceBoardId, requirementId: slot.requirementId, profileId: loaded.profile.id,
        profileSha256: loaded.evidence.sha256, profileRevision: loaded.profile.controller.revision,
        verification: loaded.profile.status,
        evidence: [...structuredClone(loaded.profile.evidence), ...structuredClone(slot.evidence)],
        toolDiameterMm: null, thicknessMm: spec.thickness, nativeFaces: [slot.geometry.nativeFace],
        nativeTransform: board.nativeTransform ? structuredClone(board.nativeTransform) : null,
      };
      assertOperationProfile(operation, loaded.profile); operations.push(operation);
    }
    return operations;
  }

  private current(context: WorkspaceContext) {
    const checked = this.controller.validateRequestContext(context);
    if (!checked.ok) throw new Error(`${checked.code}：${checked.message}`);
    const session = this.controller.getSession(), json = session.serializeProject();
    return { session, json, projectHash: hash(stable(JSON.parse(json))) };
  }

  private boards(state: ProjectState, modules: ReadonlyMap<string, CabinetModule>): BoardGeometry[] {
    const evaluated = resolveProjectModules(state, modules);
    return state.order.flatMap(id => {
      const cabinet = state.cabinets[id]!, mod = evaluated.get(cabinet.moduleId);
      if (!mod) throw new Error(`未知柜型 ${cabinet.moduleId}`);
      return [...buildBoardMaterials(mod, id, evalCtxOf(state), { params: cabinet.params, instance: cabinet.instance }).values()];
    });
  }

  private checkedIdentity(data: unknown, boards: BoardGeometry[]): JobIdentity {
    const index = identityIndex(data);
    const sources = new Map(boards.map(board => [board.boardId, board.panel.cabinetId]));
    if (index.size !== sources.size || [...index].some(([source, entry]) => sources.get(source) !== entry.sourceCabinetId))
      throw new Error('JOB_IDENTITY：持久化板号映射与当前物理板件/柜体集合不一致');
    return structuredClone(data) as JobIdentity;
  }

  private load(id: string, kind: Evidence['kind'], context: WorkspaceContext, projectHash: string): Evidence {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('证据ID不合法');
    const text = readFileSync(join(this.evidenceRoot, id + '.json'), 'utf8');
    if (hash(text) !== id) throw new Error('证据文件哈希不符');
    const artifact = JSON.parse(text) as Evidence;
    if (artifact.format !== 1 || artifact.kind !== kind || stable(artifact.context) !== stable(context) || artifact.projectHash !== projectHash)
      throw new Error('证据属于另一工作区或已过期，请重新导入并核验');
    return artifact;
  }

  private store(artifact: Evidence): string {
    const text = stable(artifact), id = hash(text), path = join(this.evidenceRoot, id + '.json');
    mkdirSync(this.evidenceRoot, { recursive: true });
    if (existsSync(path)) { if (readFileSync(path, 'utf8') !== text) throw new Error('证据存储冲突'); }
    else writeFileSync(path, text, { encoding: 'utf8', flag: 'wx' });
    return id;
  }

  execute(raw: unknown): ProductionResult {
    let action: DraftWorkerAction | undefined;
    try {
      action = DraftWorkerActionSchema.parse(raw);
      const { session, json, projectHash } = this.current(action.context);
      const state = session.snapshot(), modules = structuredClone(loadModuleDir(session.modulesDir));
      const boards = this.boards(state, modules);
      if (!boards.length) throw new Error('空项目没有可导出的物理板件');
      if (action.operation === 'importIdentity') {
        const identity = this.checkedIdentity(JSON.parse(action.json), boards);
        const evidenceId = this.store({ format: 1, kind: 'identity', context: action.context, projectHash, identityId: null, data: identity });
        return { status: 'completed', message: `已核验持久化板号映射：${identity.entries.length}块板；订单${identity.orderId}`, evidenceId, context: action.context };
      }
      const identity = action.identityId ? this.checkedIdentity(this.load(action.identityId, 'identity', action.context, projectHash).data, boards) : undefined;
      if (!identity && !(action.operation === 'export' && action.target === 'nc'))
        throw new Error('JOB_IDENTITY：BAN需要已有持久化板号映射；不会自动新编机床板号');
      const machineBoards = identity ? rekeyBoardGeometries(boards, identity) : [];
      if (action.operation === 'grainTemplate') return { status: 'completed', message: '原生纹向待配置模板已生成；所有值为空，尚未批准',
        context: action.context, templateJson: JSON.stringify(makeBanGrainTemplate(machineBoards), null, 2) + '\n' };
      if (action.operation === 'importGrain') {
        const data: unknown = JSON.parse(action.json); resolveBanGrains(data, machineBoards);
        const evidenceId = this.store({ format: 1, kind: 'grain', context: action.context, projectHash, identityId: action.identityId, data });
        return { status: 'completed', message: `已核验${boards.length}块板的原生纹向声明及框架指纹`, evidenceId, context: action.context };
      }
      if (action.operation === 'importOperations') {
        const data = ExplicitOperationsSchema.parse(JSON.parse(action.json));
        prepareHoleManifest(state, modules, session.rulesContext(), action.context.revision, data);
        const evidenceId = this.store({ format: 1, kind: 'operations', context: action.context, projectHash, identityId: action.identityId, data });
        return { status: 'completed', message: `已核对本单${data.operations.length}个显式铰杯孔和${data.manual.length}项人工工序；原项目仍需按本声明导出`, evidenceId, context: action.context };
      }
      if (action.target === 'nc' && action.operationsId) throw new Error('独立NC不接受孔位声明');
      const operationEvidence = action.operationsId ? this.load(action.operationsId, 'operations', action.context, projectHash) : undefined;
      if (operationEvidence && operationEvidence.identityId !== action.identityId) throw new Error('显式加工声明绑定另一份板号映射');
      const explicitOperations = operationEvidence ? ExplicitOperationsSchema.parse(operationEvidence.data) : undefined;
      this.controller.beginTask('export', action.context);
      try {
        const context = structuredClone(session.rulesContext());
        const panels = buildCutlist(state, modules, context), cutlist = toCsv(panels);
        const includeBan = action.target !== 'nc', includeNc = action.target !== 'ban';
        const evaluated = resolveProjectModules(state, modules);
        if (includeBan) for (const id of state.order) {
          const mod = evaluated.get(state.cabinets[id]!.moduleId)!;
          if (!mod.connections?.length && !mod.machiningRequirements?.length && !mod.grooves?.length)
            throw new Error(`HOLE_NOT_CONFIGURED：${id}未声明装配连接/加工需求，不能把空孔框架当作完整机床草稿`);
        }
        const holes = includeBan ? prepareHoleManifest(state, modules, context, action.context.revision, explicitOperations) : undefined;
        const candidates: PreflightCandidates = { cutlistCsv: cutlist, ...(holes ? { holesCsv: holesToCsv(holes) } : {}) };
        let sourceSpecs: BanBoardSpec[] = [], machineSpecs: BanBoardSpec[] = [];
        let declarations: ReturnType<typeof resolveBanGrains> | undefined;
        if (includeBan) {
          if (!action.grainId) throw new Error('BAN_GRAIN_UNRESOLVED：请先导入已核实的逐板原生纹向声明');
          const grain = this.load(action.grainId, 'grain', action.context, projectHash);
          if (grain.identityId !== action.identityId) throw new Error('纹向声明绑定另一份板号映射');
          declarations = resolveBanGrains(grain.data, machineBoards);
          sourceSpecs = banSpecsFromManifest(state, modules, holes!, { strict: true }).boards;
          for (const id of state.order) for (const slot of evaluated.get(state.cabinets[id]!.moduleId)!.grooves ?? []) {
      if (slot.cabinetId !== id) continue;
            const spec = sourceSpecs.find(board => board.code === slot.sourceBoardId);
            if (!spec) throw new Error(`GROOVE_BOARD：槽${slot.grooveId}找不到当前物理板${slot.sourceBoardId}`);
            spec.holes.push(grooveToBanSlot(slot, spec, action.context.revision));
          }
          machineSpecs = rekeyBanSpecs(sourceSpecs, identity!);
          const index = identityIndex(identity);
          for (const board of sourceSpecs) board.grain = declarations.get(index.get(board.code)!.machineCode)!.value;
          for (const board of machineSpecs) board.grain = declarations.get(board.code)!.value;
          if (explicitOperations?.orderName) {
            for (const board of sourceSpecs) board.orderName = explicitOperations.orderName;
            for (const board of machineSpecs) board.orderName = explicitOperations.orderName;
          }
          candidates.banBoards = sourceSpecs;
        }
        let nest: Parameters<typeof sheetsFromNest>[0] | undefined;
        if (includeNc) {
          const stored = session.nestResult;
          if (!stored || stored.revision !== action.context.revision) throw new Error('NEST_STALE：缺少当前版本排样或排样已过期，请重新排样');
          nest = structuredClone(stored.data) as Parameters<typeof sheetsFromNest>[0];
          assertRectangularNcGeometry(state, modules);
          assertNestMatchesProject(nest, expectedFromCutlist(panels, state.edgebandThick));
          const physical = new Map(boards.map(board => [board.boardId, board.panel.panelId]));
          const seen = new Set<string>();
          for (const group of nest.groups) for (const sheet of group.sheets) for (const placement of sheet.placements) {
            const source = (placement as { srcId?: unknown }).srcId;
            if (typeof source !== 'string' || physical.get(source) !== placement.panelId || seen.has(source))
              throw new Error('JOB_IDENTITY：排样物理实例srcId缺失/重复或与来源板不符');
            seen.add(source);
          }
          if (seen.size !== physical.size) throw new Error('JOB_IDENTITY：排样未完整覆盖持久化物理板件');
          candidates.nest = nest;
        }
        const target = action.target === 'both' || action.target === 'both_labels' ? 'full' : action.target;
        const preflight = runPreflight({ state, modules, context, revision: action.context.revision, target, candidates,
          ...(explicitOperations ? { explicitOperations } : {}) });
        if (!preflight.ok) throw new Error('PREFLIGHT_FAILED：' + preflight.errors.map(issue => `${issue.code}：${issue.message}`).join('；'));
        // NC is cut-only: record the independent hole status, but never claim it exports machining.
        const holePreflight = runPreflight({ state, modules, context, revision: action.context.revision, target: 'holes', candidates,
          ...(explicitOperations ? { explicitOperations } : {}) });
        if (includeBan && !holePreflight.ok) throw new Error('PREFLIGHT_FAILED：' + holePreflight.errors.map(issue => issue.code + '：' + issue.message).join('；'));
        const loadedProfiles = this.loadMachineProfiles(action.target);
        const router = loadedProfiles.find(item => item.profile.deviceKind === 'lnc-router')?.profile;
        const machineOperations = [...this.checkMachineOperations(action, loadedProfiles, boards, sourceSpecs, nest),
          ...(includeBan ? this.grooveMachineOperations(loadedProfiles, state, evaluated, boards, sourceSpecs, action.context.revision) : [])];
        return this.commit(action, { state, modules, context, json, projectHash, identity, holes, cutlist, candidates,
          machineSpecs, sourceSpecs, declarations, nest, preflight, holePreflight, operationEvidence, explicitOperations, router,
          machineProfiles: loadedProfiles.map(item => item.evidence), machineOperations });
      } finally { this.controller.endTask('export', action.context); }
    } catch (error) {
      const issues = mapErrorToIssues(error);
      return { status: 'error', message: issues.map(issue => issue.code + '：' + issue.message).join('；'), issues,
        ...(action ? { context: action.context } : {}) };
    }
  }

  private commit(action: Extract<DraftWorkerAction, { operation: 'export' }>, frozen: {
    state: ProjectState; modules: ReadonlyMap<string, CabinetModule>; context: ReturnType<import('./session').Session['rulesContext']>;
    json: string; projectHash: string; identity: JobIdentity | undefined; holes: HoleExportManifest | undefined;
    cutlist: string; candidates: PreflightCandidates; machineSpecs: BanBoardSpec[]; sourceSpecs: BanBoardSpec[];
    declarations: ReturnType<typeof resolveBanGrains> | undefined; nest: Parameters<typeof sheetsFromNest>[0] | undefined;
    preflight: ReturnType<typeof runPreflight>; holePreflight: ReturnType<typeof runPreflight>;
    router: MachineProfile | undefined;
    operationEvidence: Evidence | undefined; explicitOperations: ExplicitOperations | undefined;
    machineProfiles: MachineProfileEvidence[]; machineOperations: MachineOperation[];
  }): ProductionResult {
    const requested = resolve(action.outputDir), parent = realpathSync(dirname(requested));
    const output = join(parent, basename(requested));
    assertJobOutputDir(output);
    for (const root of this.forbiddenRoots) {
      const actual = existsSync(root) ? realpathSync(root) : resolve(root), rel = relative(actual, output);
      if (!rel || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)))
        throw new Error('输出目录不能位于程序资源或内部证据目录');
    }
    if (existsSync(output)) throw new Error('输出目标已存在，必须使用新的草稿目录；不覆盖或混入旧文件');
    const staging = join(parent, '.dsh-draft-staging-' + randomUUID());
    mkdirSync(output); const claim = lstatSync(output);
    let committed = false;
    try {
      mkdirSync(staging);
      const expectedFiles = new Map<string, string>();
      const put = (name: string, text: string) => {
        writeFileSync(join(staging, name), text, { encoding: 'utf8', flag: 'wx' }); expectedFiles.set(name, text);
      };
      put('project_拆单.json', frozen.json);
      if (frozen.identity) put('job-identity.json', JSON.stringify(frozen.identity, null, 2) + '\n');
      if (frozen.operationEvidence) put('explicit-operations-evidence.json', JSON.stringify(frozen.operationEvidence, null, 2) + '\n');
      put('cutlist.csv', frozen.cutlist);
      if (frozen.holes) { put('holes.csv', holesToCsv(frozen.holes)); put('holes.manifest.json', JSON.stringify(frozen.holes, null, 2)); }
      mkdirSync(join(staging, 'dependencies'));
      const used = [...new Set(frozen.state.order.map(id => frozen.state.cabinets[id]!.structure?.base.moduleId ?? frozen.state.cabinets[id]!.moduleId))];
      put('dependencies/modules.json', JSON.stringify(used.map(id => frozen.modules.get(id)), null, 2));
      put('dependencies/rules.json', JSON.stringify([...frozen.context.rules.values()], null, 2));
      put('dependencies/hardware.json', JSON.stringify([...frozen.context.hardware.values()], null, 2));
      const time = new Date().toISOString();
      let ncIdentity: NcIdentity | undefined, coverage: CoverageReport | undefined;
      let labels: ReturnType<typeof productionLabels> | undefined;
      const machine = frozen.router ? ncMachineOf(frozen.router) : undefined;
      if (action.target !== 'nc') {
        const result = writeBanDrafts(staging, frozen.machineSpecs, [], { time, grainDeclarations: frozen.declarations! });
        for (const name of result.files) expectedFiles.set(name, readFileSync(join(staging, name), 'utf8'));
        for (const spec of frozen.machineSpecs) expectedFiles.set('ban/' + spec.code + '.ban', writeBan(spec, { time }));
        put('ban-grain-evidence.json', JSON.stringify(this.load(action.grainId!, 'grain', action.context, frozen.projectHash), null, 2));
      }
      if (action.target !== 'ban') {
        const nest = frozen.nest!, sheets = sheetsFromNest(nest, machine), toolDiameter = nest.params!.cutterDiameter!;
        ncIdentity = buildNcIdentity(sheets, { toolDiameter,
          ...(action.target !== 'nc' && frozen.identity ? { identity: frozen.identity } : {}) });
        writeNcDrafts(staging, sheets, { toolDiameter });
        for (const sheet of sheets) expectedFiles.set('nc/' + ncFileName(sheet.index, sheet.thickness, sheet.material), renderSheetNc(sheet, { toolDiameter }));
        put('nc-identity.json', JSON.stringify(ncIdentity, null, 2) + '\n');
        put('nest.json', JSON.stringify(nest, null, 2));
      }
      if (action.target === 'both_labels') {
        labels = productionLabels(frozen.state, buildCutlist(frozen.state, frozen.modules, frozen.context),
          frozen.cutlist, frozen.nest as NestResult, action.context.revision, frozen.identity!, ncIdentity!, action.firstNcSheet);
        const expected = new Set(frozen.machineSpecs.map(board => board.code));
        if (labels.index.length !== expected.size || labels.index.some(entry => !expected.has(entry.machineCode)))
          throw new Error('LABEL_IDENTITY：标签与BAN机床板号集合不一致');
        put('labels.html', labels.html);
        mkdirSync(join(staging, 'labels-by-sheet'));
        for (const [path, html] of labels.bySheet) put(path, html);
        put('labels-index.json', JSON.stringify({ format: 1, scope: '工序草稿，设备扫码待验',
          labels: labels.index }, null, 2) + '\n');
      }
      const coverageArtifacts: ArtifactCoverage[] = [];
      for (const [name, expected] of expectedFiles) {
        const actual = readFileSync(join(staging, name));
        const base = { path: name, expectedSha256: hash(expected), actualSha256: hash(actual),
          bytes: actual.length, verification: 'byte-readback' as const };
        if (name.startsWith('nc/') && name.endsWith('.nc'))
          coverageArtifacts.push({ artifactKey: `nc:${name}`, kind: 'nc', ...base });
        else if (name === 'nc-identity.json')
          coverageArtifacts.push({ artifactKey: 'nc-identity', kind: 'nc-identity', ...base });
        else if (name.startsWith('ban/') && name.endsWith('.ban'))
          coverageArtifacts.push({ artifactKey: `ban:${basename(name, '.ban')}`, kind: 'ban', ...base });
      }
      if (labels) {
        const actual = readFileSync(join(staging, 'labels.html'));
        for (const label of labels.index) coverageArtifacts.push({
          artifactKey: `label:${label.machineCode}`, kind: 'label', path: `labels.html#${label.machineCode}`,
          expectedSha256: hash(labels.html), actualSha256: hash(actual), bytes: actual.length,
          verification: 'byte-readback' });
      }
      coverage = buildProductionCoverage({ context: action.context, target: action.target, reportKind: 'readback',
        state: frozen.state, modules: frozen.modules, rulesContext: frozen.context,
        panels: buildCutlist(frozen.state, frozen.modules, frozen.context),
        ...(frozen.nest ? { nest: frozen.nest } : {}),
        nestFreshness: frozen.nest ? 'current' : action.target === 'ban' ? 'notRequired' : 'missing',
        ...(frozen.identity ? { identity: frozen.identity } : {}),
        ...(frozen.holes ? { holeManifest: frozen.holes } : {}), preflight: frozen.preflight,
        ...(frozen.explicitOperations ? { explicitOperations: frozen.explicitOperations } : {}),
        artifacts: coverageArtifacts, ncIdentityPath: 'nc-identity.json', ...(machine ? { ncMachine: machine } : {}), banBoards: frozen.sourceSpecs,
        machineProfiles: frozen.machineProfiles,
        profile: { status: 'legacy-candidate', sha256: null } });
      put('coverage.json', JSON.stringify(coverage, null, 2) + '\n');
      this.testHooks.beforeReadback?.(staging);
      const actualBan: BanBoardSpec[] = [];
      for (const [name, expected] of expectedFiles) {
        const actual = readFileSync(join(staging, name), 'utf8');
        if (actual !== expected) throw new Error('ARTIFACT_READBACK_FAILED：' + name + '落盘字节不符');
        if (name.endsWith('.ban')) {
          const parsed = parseBan(actual), spec = frozen.machineSpecs.find(board => board.code === parsed.code);
          if (!spec || parsed.unsupported.length) throw new Error('BAN_READBACK_FAILED：板号或未识别节点异常');
          const expectedParsed = parseBan(expected);
          const semantic = (board: typeof parsed) => stable({ code: board.code, width: board.width, height: board.height,
            thickness: board.thickness, material: board.material, grain: board.grain, edgeFBLR: board.edgeFBLR,
            outline: board.outline, holes: board.holes.map(h => ({ kind: h.kind, face: h.face, diameter: h.diameter,
              width: h.width ?? null, start: h.start, end: h.end, isCuted: h.isCuted, name: h.name })) });
          if (semantic(parsed) !== semantic(expectedParsed)) throw new Error('BAN_READBACK_FAILED：孔/面/轮廓读回不符');
          const source = frozen.identity!.entries.find(entry => entry.machineCode === parsed.code)!;
          actualBan.push({ ...spec, code: source.sourceBoardId, width: parsed.width, height: parsed.height,
            thickness: parsed.thickness, material: parsed.material, outline: parsed.outline });
        }
      }
      if (ncIdentity) {
        const actualNcIdentity: unknown = JSON.parse(readFileSync(join(staging, 'nc-identity.json'), 'utf8'));
        if (stable(actualNcIdentity) !== stable(ncIdentity)) throw new Error('NC_IDENTITY_READBACK_FAILED：大板/刀路块/单板映射读回不符');
      }
      if (coverage) {
        const actualCoverage: unknown = JSON.parse(readFileSync(join(staging, 'coverage.json'), 'utf8'));
        if (stable(actualCoverage) !== stable(coverage)) throw new Error('COVERAGE_READBACK_FAILED：覆盖报告读回不符');
      }
      const actualCandidates: PreflightCandidates = { cutlistCsv: readFileSync(join(staging, 'cutlist.csv'), 'utf8'),
        ...(frozen.holes ? { holesCsv: readFileSync(join(staging, 'holes.csv'), 'utf8') } : {}),
        ...(actualBan.length ? { banBoards: actualBan } : {}),
        ...(frozen.nest ? { nest: JSON.parse(readFileSync(join(staging, 'nest.json'), 'utf8')) } : {}) };
      const readback = runPreflight({ state: frozen.state, modules: frozen.modules, context: frozen.context,
        revision: action.context.revision, target: action.target === 'both' || action.target === 'both_labels' ? 'full' : action.target, candidates: actualCandidates,
        ...(frozen.explicitOperations ? { explicitOperations: frozen.explicitOperations } : {}) });
      if (!readback.ok) throw new Error('PREFLIGHT_READBACK_FAILED：' + readback.errors.map(e => e.code).join('、'));
      put('preflight.json', JSON.stringify({ before: frozen.preflight, machining: frozen.holePreflight, readback }, null, 2));
      const hashes: { path: string; bytes: number; sha256: string }[] = [];
      const walk = (dir: string) => { for (const name of readdirSync(dir).sort()) {
        const file = join(dir, name), stat = lstatSync(file);
        if (stat.isSymbolicLink()) throw new Error('草稿目录含未声明的符号链接');
        if (stat.isDirectory()) walk(file);
        else {
          const rel = relative(staging, file).split(sep).join('/');
          if (!expectedFiles.has(rel)) throw new Error('草稿目录含未声明文件：' + rel);
          const bytes = readFileSync(file);
          if (bytes.toString('utf8') !== expectedFiles.get(rel)) throw new Error('草稿文件在核对后被改变：' + rel);
          hashes.push({ path: rel, bytes: bytes.length, sha256: hash(bytes) });
        }
      } }; walk(staging);
      put('draft.manifest.json', JSON.stringify({ format: 'dsh-machine-draft-v1', status: 'draft', released: false,
        context: action.context, projectHash: frozen.projectHash, createdAt: time, target: action.target,
        identityEvidence: action.identityId ?? null, grainEvidence: action.grainId ?? null,
        explicitOperationsEvidence: action.operationsId ?? null,
        snapshot: frozen.preflight.snapshot, files: hashes,
        machineProfiles: frozen.machineProfiles, machineOperations: frozen.machineOperations,
        processes: { ban: action.target !== 'nc' ? 'included' : 'notIncluded', nc: action.target !== 'ban' ? 'included' : 'notIncluded',
          holes: frozen.holes ? 'included' : frozen.holePreflight.ok ? 'notIncluded' : 'notConfigured',
          machineBarcode: frozen.identity ? 'existingMapping' : 'notProvided',
          labels: labels ? 'included' : 'notIncluded',
          ncMachineCoordinates: action.target === 'ban' ? 'notIncluded' : machine ? 'program-xy-checked' : 'legacy-unchecked',
          coverage: 'included', manualOperations: frozen.explicitOperations ? 'declaredNotVerified' : 'notChecked',
          assemblySequence: 'notChecked', hingeShelfCollision: 'notChecked', grooveCollision: 'notChecked',
          equipmentRecognition: 'notChecked', measurementAndTrialAssembly: 'notChecked' },
        note: '机床工序草稿，不是订单released包；生产放行及现场设备识别/实测/试装另验' }, null, 2));
      this.testHooks.beforeCommit?.();
      for (const [name, expected] of expectedFiles) {
        if (readFileSync(join(staging, name), 'utf8') !== expected)
          throw new Error('ARTIFACT_FINAL_READBACK_FAILED：' + name + '提交前字节不符');
      }
      const finalClaim = lstatSync(output);
      if (finalClaim.ino !== claim.ino || finalClaim.dev !== claim.dev || readdirSync(output).length)
        throw new Error('输出目录在写入期间被更改，拒绝覆盖');
      renameSync(staging, output); committed = true;
      return { status: 'completed', context: action.context, outputDir: output, files: hashes.map(file => file.path),
        message: `已生成${action.target === 'both_labels' ? 'BAN+NC+标签' : action.target === 'both' ? 'BAN+NC' : action.target.toUpperCase()}工序草稿：${output}；` +
          (action.target === 'nc' ? '仅矩形开料，不含打孔/槽程序；' : '') + (action.target !== 'ban' && !machine ? '未配置开料机坐标，沿用历史排样轴，仅供草稿对拍；' : '') + '不是生产放行包，现场验收仍待完成' };
    } finally {
      if (!committed) {
        rmSync(staging, { recursive: true, force: true });
        try { const stat = lstatSync(output); if (stat.ino === claim.ino && stat.dev === claim.dev && !readdirSync(output).length) rmdirSync(output); } catch { /* Keep external changes. */ }
      }
    }
  }
}
