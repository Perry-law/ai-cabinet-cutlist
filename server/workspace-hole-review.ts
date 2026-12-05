import { buildHoleReviewReport } from '../adapter/hole-review';
import { loadModuleDir } from '../core/module';
import type { WorkspaceContext } from '../core/workspace';
import type { Session } from './session';

export function inspectWorkspaceHoleReview(session: Session, cabinetId: string | undefined, context: WorkspaceContext) {
  let rules;
  try { rules = session.rulesContext(); } catch { rules = undefined; }
  return buildHoleReviewReport({ state: session.snapshot(), modules: loadModuleDir(session.modulesDir),
    ...(rules ? { context: rules } : {}), workspaceContext: context, ...(cabinetId ? { cabinetId } : {}), revision: session.revision });
}
