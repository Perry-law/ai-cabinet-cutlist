#!/usr/bin/env tsx
import { loadRulesContext } from './adapter/rules-loader';
import { writeFileSync, mkdirSync, readFileSync, renameSync, unlinkSync, realpathSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadModuleDir } from './core/module';
import { buildCutlist, toCsv, fromProjectJson, ExportError } from './adapter/exporter';
import { buildHoleManifest, holesToCsv } from './adapter/holes';
import { banSpecsFromManifest, writeBanDrafts, banGrainTemplate, declaredBanGrains } from './adapter/ban-export';
import { assertNestMatchesProject, expectedFromCutlist, sheetsFromNest, writeNcDrafts } from './adapter/nc-export';
import { MachineProfileSchema, ncMachineOf } from './adapter/machine-profile';
import { assertRectangularNcGeometry } from './adapter/nc-outline-guard';
import { runPreflight, mapErrorToIssues } from './adapter/preflight';
import { buildProductionCoverage, type CoverageTarget } from './adapter/production-coverage';
import { buildHoleReviewReport } from './adapter/hole-review';
import { emptyReport, loc, type PreflightReport, type PreflightTarget } from './core/preflight';
import { DEFAULT_NEST, type ProjectState } from './core/store';
import { ZodError } from 'zod';
const [, , cmd, projectPath, ...rest] = process.argv;
const TARGET: Record<string, PreflightTarget> = { build: 'cutlist', holes: 'holes', ban: 'ban', nc: 'nc', coverage: 'nc', 'hole-review': 'holes' };
const opt = (name: string, dft: string): string => {
  const i = rest.indexOf(`--${name}`);
  if (i >= 0 && (!rest[i + 1] || rest[i + 1]!.startsWith('--'))) throw new Error(`--${name} 缺少值`);
  return i >= 0 ? rest[i + 1]! : dft;
};
if ((cmd !== 'build' && cmd !== 'holes' && cmd !== 'ban' && cmd !== 'nc' && cmd !== 'coverage' && cmd !== 'hole-review') || !projectPath) {
  console.error('用法: pnpm cli <build|holes|ban|nc|coverage|hole-review> <project.json> [--modules modules/] [--out out/] [--hardware hardware/] [--rules rules/]\n孔位局部检查: hole-review ... [--cabinet <完整柜体ID>] [--explicit-operations <sidecar.json>]（只读JSON报告）\n覆盖报告: coverage ... --target <nc|ban|both|both_labels> [--nest 排样.json] [--machine-profile 设备配置.json]\n孔导出: holes ... [--json] [--allow-partial] [--revision 0] [--manifest sidecar.json]\nBAN草稿: ban ... --grain-template <新文件.json>，或 --grain-map <已核声明.json> --out <job包目录>（禁写machine-live）\n开料NC: nc ... --nest <排样结果.json> --out <job包目录>（两者都必填；禁写 machine-live；--replace 覆盖旧 nc/；--machine-profile <已核开料机配置.json>）');
  process.exit(2);
}
// 早期异常 → 报告（Q6）：状态不可信时的兜底快照，报告里如实反映
const earlyToReport = (e: unknown, target: PreflightTarget): PreflightReport => {
  const report = emptyReport(target, { revision: 0, moduleDeps: {}, rulesLib: null,
    nestSettings: structuredClone(DEFAULT_NEST) });
  if (e instanceof ZodError) {
    report.errors.push(...e.issues.map(i => ({ code: 'ZodError', severity: 'error' as const,
      message: i.message, location: loc('project', i.path.map(String)) })));
  } else {
    let issues = mapErrorToIssues(e);
    // fromProjectJson 刻意把 ModuleMismatchError 重包成普通 Error（adapter/exporter.ts），
    // 原码到 CLI 边界已丢；按 assertModuleCurrent 钉死的中文消息前缀认回 MODULE_MISMATCH。
    if (e instanceof Error && /柜型 .*版本不符|内容已变更但版本号未动/.test(e.message)
      && issues.every(i => i.code === 'PREFLIGHT_INTERNAL'))
      issues = issues.map(i => ({ ...i, code: 'MODULE_MISMATCH' }));
    report.errors.push(...issues);
  }
  report.ok = false;
  return report;
};
const configuredNcMachine = (diameter?: number) => {
  const path = opt('machine-profile', '');
  if (!path) return undefined;
  const profile = MachineProfileSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  const machine = ncMachineOf(profile);
  if (!machine) throw new Error('NC_MACHINE_FRAME：所选设备配置缺已核开料坐标');
  if (diameter !== undefined && !profile.tools.some(tool => tool.diameterMm.value === diameter))
    throw new Error('NC_MACHINE_FRAME：排样刀径与开料机配置不匹配');
  return machine;
};
// preflight 门禁（Q8）：warning 逐条 stderr 后继续；error → JSON 报告只写 stderr + exit 1
const gatePreflight = (report: PreflightReport): void => {
  for (const w of report.warnings) process.stderr.write(`警告[${w.code}] ${w.message}\n`);
  if (!report.ok) { process.stderr.write(JSON.stringify(report, null, 2) + '\n'); process.exit(1); }
};
try {
  const modules = loadModuleDir(opt('modules', 'modules'));
  const context = loadRulesContext(opt('hardware', 'hardware'), opt('rules', 'rules'));
  let state: ProjectState;
  try {
    state = fromProjectJson(readFileSync(projectPath, 'utf8'), modules, context);
  } catch (e) { // fromProjectJson/schema/指纹/求值的 throw 统一进报告
    process.stderr.write(JSON.stringify(earlyToReport(e, TARGET[cmd]!), null, 2) + '\n');
    process.exit(1);
  }
  if (cmd === 'coverage') {
    const target = opt('target', 'nc') as CoverageTarget;
    if (!['nc', 'ban', 'both', 'both_labels'].includes(target)) throw new Error(`coverage --target 不合法：${target}`);
    const revision = Number(opt('revision', '0'));
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('coverage revision必须是非负安全整数');
    const nestPath = opt('nest', '');
    const nest = nestPath ? JSON.parse(readFileSync(nestPath, 'utf8')) as Parameters<typeof sheetsFromNest>[0] : undefined;
    const panels = buildCutlist(state, modules, context);
    const ncMachine = target === 'ban' ? undefined : configuredNcMachine(nest?.params?.cutterDiameter);
    const holeManifest = target === 'nc' ? undefined
      : buildHoleManifest(state, modules, context, { revision, allowPartial: true });
    const preflight = runPreflight({ target: target === 'nc' ? 'nc' : target === 'ban' ? 'ban' : 'full',
      state, modules, context, revision, candidates: { cutlistCsv: toCsv(panels),
        ...(holeManifest ? { holesCsv: holesToCsv(holeManifest) } : {}), ...(nest ? { nest } : {}) } });
    const report = buildProductionCoverage({ context: { workspaceId: '00000000-0000-4000-8000-000000000000', epoch: 0, revision },
      target, reportKind: 'candidate', state, modules, rulesContext: context, panels,
      ...(nest ? { nest } : {}), nestFreshness: target === 'ban' ? 'notRequired' : nest ? 'current' : 'missing',
      ...(holeManifest ? { holeManifest } : {}), preflight,
      ncIdentityPath: 'nc/nc-identity.json', ...(ncMachine ? { ncMachine } : {}), profile: { status: 'legacy-candidate', sha256: null } });
    console.log(JSON.stringify(report, null, 2));
  } else if (cmd === 'hole-review') {
    const report = buildHoleReviewReport({ state, modules, context, revision: Number(opt('revision', '0')),
      ...(opt('cabinet', '') ? { cabinetId: opt('cabinet', '') } : {}),
      ...(opt('explicit-operations', '') ? { explicitOperations: JSON.parse(readFileSync(opt('explicit-operations', ''), 'utf8')) } : {}) });
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    if (report.status === 'blocked') process.exitCode = 1;
  } else if (cmd === 'ban') {
    const templatePath=opt('grain-template','');
    if(templatePath){
      writeFileSync(resolve(templatePath),JSON.stringify(banGrainTemplate(state,modules),null,2)+'\n',{encoding:'utf8',flag:'wx'});
      console.log(`原生Grain待配置模板：${templatePath}（没有输出BAN）`);
      process.exit(0);
    }
    const outDir = opt('out', '');
    if (!outDir) throw new Error('ban 必须显式指定 --out <job包目录>（没有默认导出位置）');
    const grainPath=opt('grain-map','');
    if(!grainPath) throw new Error('BAN_GRAIN_UNRESOLVED：必须指定 --grain-map <原生纹向声明.json>；先用 ban <项目> --grain-template <新文件.json> 生成待配置清单。不能将length/width/free直接翻译成DIR_*');
    const declarations=declaredBanGrains(state,modules,JSON.parse(readFileSync(grainPath,'utf8')));
    const manifest = buildHoleManifest(state, modules, context, { revision: Number(opt('revision', '0')) });
    const { boards, skipped } = banSpecsFromManifest(state, modules, manifest,
      { strict: !rest.includes('--allow-incomplete') });
    for(const board of boards) board.grain=declarations.get(board.code)!.value;
    gatePreflight(runPreflight({ target: 'ban', state, modules, context,
      revision: Number(opt('revision', '0')), candidates: { banBoards: boards } }));
    const result = writeBanDrafts(outDir, boards, skipped,{grainDeclarations:declarations});
    console.log(`OK：${boards.length} 块板 → ${join(result.dir, 'ban')}（${result.status}；跳过 ${skipped.length} 项；详见ban-export.manifest.json）`);
  } else if (cmd === 'nc') {
    assertRectangularNcGeometry(state, modules);
    // 排样由排样服务（真 Python 工具）产出；CLI 只负责把排样结果变成机台文件。
    const nestPath = opt('nest', '');
    if (!nestPath) throw new Error('nc 必须显式指定 --nest <排样结果.json>（CLI 不自己跑排样）');
    const outDir = opt('out', '');
    if (!outDir) throw new Error('nc 必须显式指定 --out <job包目录>（没有默认导出位置）');
    const nest = JSON.parse(readFileSync(nestPath, 'utf8')) as Parameters<typeof sheetsFromNest>[0] & { params?: { cutterDiameter?: number } };
    // 先核对排样确实来自当前项目、且是开料基准（R1）：选错文件不能照样出机台文件
    assertNestMatchesProject(nest, expectedFromCutlist(buildCutlist(state, modules, context), state.edgebandThick));
    const machine = configuredNcMachine(nest.params?.cutterDiameter);
    if (!machine) console.error('WARN：NC 未选开料机坐标配置，沿用历史排样轴，仅供草稿对拍');
    const sheets = sheetsFromNest(nest, machine);
    // assertNestMatchesProject 已保证 cutterDiameter 是正有限数；这里再取一次，缺失即抛
    const toolDiameter = nest.params?.cutterDiameter;
    if (toolDiameter === undefined) throw new Error('排样结果缺刀径，拒绝出机台文件');
    gatePreflight(runPreflight({ target: 'nc', state, modules, context, revision: 0,
      candidates: { nest } }));
    const result = writeNcDrafts(outDir, sheets, {
      toolDiameter,
      identity: { include: true },
      ...(rest.includes('--replace') ? { replace: true } : {}),
    });
    console.log(`OK：${result.files.length} 张大板 → ${result.dir}（${result.files.join('、')}）；映射 ${join(result.dir, 'nc-identity.json')}`);
    for (const warning of result.warnings ?? []) console.error(`WARN：${warning}`);
  } else if (cmd === 'holes') {
    // 存档没有会话revision；未指定时明确为0，不伪造历史版本。
    const revision = Number(opt('revision', '0'));
    const manifest = buildHoleManifest(state, modules, context, { revision, allowPartial: rest.includes('--allow-partial') });
    const json = JSON.stringify(manifest, null, 2) + '\n';
    // --allow-partial 是显式放行未配置孔；preflight 的完整性错误与之冲突，跳过（既有协议不变）。
    const allowPartial = rest.includes('--allow-partial');
    if (rest.includes('--json')) {
      if (!allowPartial)
        gatePreflight(runPreflight({ target: 'holes', state, modules, context, revision }));
      process.stdout.write(json);
    } else {
      const sidecar = resolve(opt('manifest', `${projectPath}.holes.manifest.json`)), source = realpathSync(projectPath);
      if (sidecar === resolve(projectPath) || (existsSync(sidecar) && realpathSync(sidecar) === source)) throw new Error('manifest 不能覆盖输入项目');
      const temporary = `${sidecar}.tmp-${process.pid}-${Date.now()}`;
      // 先验证CSV，再原子写manifest，成功后才向stdout输出；失败不吐误成功CSV。
      const csv = holesToCsv(manifest);
      // preflight 在写 sidecar manifest 之前：error 不落任何文件
      if (!allowPartial)
        gatePreflight(runPreflight({ target: 'holes', state, modules, context, revision,
          candidates: { holesCsv: csv } }));
      try { writeFileSync(temporary, json, { encoding: 'utf8', flag: 'wx' }); renameSync(temporary, sidecar); }
      finally { try { unlinkSync(temporary); } catch { /* renamed or never created */ } }
      process.stderr.write(`manifest: ${sidecar}\n`); process.stdout.write(csv);
    }
  } else {
    const panels = buildCutlist(state, modules, context), outDir = opt('out', 'out');
    const csv = toCsv(panels);
    // preflight 在写文件之前：error 不落盘（PF6 失败副作用）
    gatePreflight(runPreflight({ target: 'cutlist', state, modules, context, revision: 0,
      candidates: { cutlistCsv: csv } }));
    mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, 'cutlist.csv'), csv);
    console.log(`OK：${panels.length} 行板件 → ${join(outDir, 'cutlist.csv')}`);
  }
} catch (e) {
  console.error('失败：\n' + (e as Error).message);
  if (e instanceof ExportError && e.errors.length) console.error(JSON.stringify({ errors: e.errors }));
  process.exit(1);
}
