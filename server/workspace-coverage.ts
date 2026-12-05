import { buildCutlist, toCsv } from '../adapter/exporter';
import { buildHoleManifest, holesToCsv } from '../adapter/holes';
import { runPreflight, type PreflightCandidates } from '../adapter/preflight';
import { buildProductionCoverage, type CoverageReport, type CoverageTarget } from '../adapter/production-coverage';
import { loadModuleDir } from '../core/module';
import type { WorkspaceContext } from '../core/workspace';
import type { Session } from './session';

export function inspectWorkspaceCoverage(session: Session, target: CoverageTarget, context: WorkspaceContext): CoverageReport {
  const revision = session.revision, state = session.snapshot(), modules = loadModuleDir(session.modulesDir);
  let rulesContext;
  try { rulesContext = session.rulesContext(); } catch { rulesContext = undefined; }
  const candidates: PreflightCandidates = {};
  let panels: ReturnType<typeof buildCutlist> = [];
  try {
    panels = buildCutlist(state, modules, rulesContext);
    candidates.cutlistCsv = toCsv(panels);
  } catch { /* Preflight records the authoritative evaluation error. */ }

  let holeManifest;
  if (target !== 'nc' && rulesContext) {
    try {
      holeManifest = buildHoleManifest(state, modules, rulesContext, { revision, allowPartial: true });
      candidates.holesCsv = holesToCsv(holeManifest);
    } catch { /* Coverage keeps unconfigured requirements visible through preflight. */ }
  }
  const storedNest = session.nestResult, currentNest = storedNest !== null && storedNest.revision === revision;
  if (target !== 'ban' && currentNest) candidates.nest = storedNest.data;
  const preflight = runPreflight({ target: target === 'nc' ? 'nc' : target === 'ban' ? 'ban' : 'full',
    state, modules, ...(rulesContext ? { context: rulesContext } : {}), revision, candidates });
  const nest = currentNest ? storedNest.data as Parameters<typeof buildProductionCoverage>[0]['nest'] : undefined;
  return buildProductionCoverage({ context, target, reportKind: 'candidate', state, modules,
    ...(rulesContext ? { rulesContext } : {}), panels,
    ...(nest ? { nest } : {}),
    nestFreshness: target === 'ban' ? 'notRequired' : storedNest === null ? 'missing' : currentNest ? 'current' : 'stale',
    ...(holeManifest ? { holeManifest } : {}), preflight,
    ncIdentityPath: 'nc-identity.json', profile: { status: 'legacy-candidate', sha256: null } });
}
