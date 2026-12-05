import { buildCutlist, toCsv } from '../adapter/exporter';
import { buildHoleManifest, holesToCsv } from '../adapter/holes';
import { runPreflight, type PreflightCandidates } from '../adapter/preflight';
import type { PreflightTarget } from '../core/preflight';
import { loadModuleDir } from '../core/module';
import type { Session } from './session';

export type WorkspacePreflightTarget = PreflightTarget;

/**
 * Read-only output-center inspection. Candidates are generated from the same
 * active Session and adapters used by the existing export commands; the browser
 * cannot provide a forged CSV, hole manifest, or nest result as evidence.
 */
export function inspectWorkspacePreflight(session: Session, target: WorkspacePreflightTarget) {
  const revision = session.revision;
  const state = session.snapshot();
  const modules = loadModuleDir(session.modulesDir);
  let context;
  try { context = session.rulesContext(); } catch { context = undefined; }

  const candidates: PreflightCandidates = {};
  try {
    const panels = buildCutlist(state, modules, context);
    candidates.cutlistCsv = toCsv(panels);
  } catch { /* runPreflight will report the authoritative evaluation issue */ }

  if (target === 'holes' || target === 'ban' || target === 'full') {
    if (context) {
      try {
        const manifest = buildHoleManifest(state, modules, context, { revision });
        candidates.holesCsv = holesToCsv(manifest);
      } catch { /* runPreflight rebuilds and maps the precise error/location */ }
    }
  }

  const storedNest = session.nestResult;
  const hasCurrentNest = storedNest !== null && storedNest.revision === revision;
  if ((target === 'nc' || target === 'full') && hasCurrentNest)
    candidates.nest = storedNest.data;

  const report = runPreflight({ target, state, modules, ...(context ? { context } : {}), revision, candidates });

  const usesNest = target === 'nc' || target === 'full';
  const nestFreshness = !usesNest ? 'notRequired' : storedNest === null ? 'missing'
    : hasCurrentNest ? 'current' : 'stale';
  return {
    report,
    freshness: nestFreshness,
    candidateAvailability: {
      cutlistCsv: candidates.cutlistCsv !== undefined,
      holesCsv: candidates.holesCsv !== undefined,
      currentNest: hasCurrentNest,
      banBoards: false,
    },
  } as const;
}
