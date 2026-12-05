import { accessSync, constants, existsSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const absolutePath = z.string().trim().min(1).refine(isAbsolute, '必须是绝对路径');

/** Trusted-process paths only. Never accept this object from an HTTP/renderer payload. */
export const AppPathsSchema = z.object({
  uiRoot: absolutePath,
  bundledModulesDir: absolutePath,
  bundledHardwareDir: absolutePath,
  bundledRulesDir: absolutePath,
  profilesDir: absolutePath,
  activeLibraryRoot: absolutePath,
  projectsDir: absolutePath,
  appDataDir: absolutePath,
  pythonExe: absolutePath,
  pythonSitePackagesDir: absolutePath,
  nestAdapterFile: absolutePath,
  nestToolsDir: absolutePath,
  designReaderFile: absolutePath,
  designSamplesDir: absolutePath,
}).strict();

const pathOverride = z.string().trim().min(1);
const AppPathsOverridesSchema = z.object({
  uiRoot: pathOverride.optional(),
  bundledModulesDir: pathOverride.optional(),
  bundledHardwareDir: pathOverride.optional(),
  bundledRulesDir: pathOverride.optional(),
  profilesDir: pathOverride.optional(),
  activeLibraryRoot: pathOverride.optional(),
  projectsDir: pathOverride.optional(),
  appDataDir: pathOverride.optional(),
  pythonExe: pathOverride.optional(),
  pythonSitePackagesDir: pathOverride.optional(),
  nestAdapterFile: pathOverride.optional(),
  nestToolsDir: pathOverride.optional(),
  designReaderFile: pathOverride.optional(),
  designSamplesDir: pathOverride.optional(),
}).strict();
export type AppPaths = z.infer<typeof AppPathsSchema>;
export type AppPathsOverrides = z.input<typeof AppPathsOverridesSchema>;

const SOURCE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const USER_DATA_DEFAULT = join(homedir(), '.dsh-modeler');
const CAD_PYTHON_DEFAULT = join(SOURCE_ROOT, '.venv', 'bin', 'python');
const NEST_TOOLS_DEFAULT = join(SOURCE_ROOT, 'pytools');

function findOnPath(command: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      return resolve(candidate);
    } catch { /* Keep looking; PATH entries can be stale. */ }
  }
  return undefined;
}

function sourcePython(): string {
  const configured = process.env.DSH_PYTHON ?? process.env.DSH_IMPORT_PYTHON;
  if (configured?.trim()) {
    const value = configured.trim();
    if (isAbsolute(value)) return resolve(value);
    if (value.includes(sep) || value.includes('/')) return resolve(SOURCE_ROOT, value);
    return findOnPath(value) ?? resolve(SOURCE_ROOT, value);
  }
  if (existsSync(CAD_PYTHON_DEFAULT)) return resolve(CAD_PYTHON_DEFAULT);
  return findOnPath('python3') ?? resolve(CAD_PYTHON_DEFAULT);
}

function defaultPaths(): AppPaths {
  const appDataDir = resolve(SOURCE_ROOT, process.env.DSH_MODELER_APP_DATA?.trim() || USER_DATA_DEFAULT);
  const pythonExe = sourcePython();
  const pythonBinDir = dirname(pythonExe);
  const pythonRoot = dirname(pythonBinDir);
  const pythonSitePackagesDir = pythonBinDir.toLowerCase().endsWith(`${sep}scripts`)
    ? join(pythonRoot, 'Lib', 'site-packages')
    : join(pythonRoot, 'lib', 'python3.12', 'site-packages');
  const bundledPytools = join(SOURCE_ROOT, 'pytools');
  const nestToolsDir = process.env.DSH_TOOLS_DIR?.trim()
    ? resolve(SOURCE_ROOT, process.env.DSH_TOOLS_DIR.trim())
    : (existsSync(join(bundledPytools, 'nest_sheets.py')) ? bundledPytools : NEST_TOOLS_DEFAULT);

  return {
    uiRoot: join(SOURCE_ROOT, 'ui', 'dist'),
    bundledModulesDir: join(SOURCE_ROOT, 'modules'),
    bundledHardwareDir: join(SOURCE_ROOT, 'hardware'),
    bundledRulesDir: join(SOURCE_ROOT, 'rules'),
    profilesDir: join(SOURCE_ROOT, 'profiles'),
    activeLibraryRoot: join(appDataDir, 'libraries'),
    projectsDir: process.env.DSH_MODELER_PROJECTS?.trim()
      ? resolve(SOURCE_ROOT, process.env.DSH_MODELER_PROJECTS.trim())
      : join(homedir(), 'dsh-modeler-projects'),
    appDataDir,
    pythonExe,
    pythonSitePackagesDir,
    nestAdapterFile: join(SOURCE_ROOT, 'adapter', 'nest_from_modeler.py'),
    nestToolsDir,
    designReaderFile: join(SOURCE_ROOT, 'tools', 'cad_import', 'reader.py'),
    designSamplesDir: join(SOURCE_ROOT, 'tools', 'cad_import', 'samples'),
  };
}

/** Resolve trusted CLI/main-process overrides once; relative values are based on baseDir. */
export function resolveAppPaths(rawOverrides: unknown = {}, baseDir = SOURCE_ROOT): AppPaths {
  const parsed = AppPathsOverridesSchema.safeParse(rawOverrides);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new Error(`AppPaths无效：${issue.path.join('.') || '(root)'} ${issue.message}`);
  }
  const base = resolve(baseDir);
  const supplied = Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined));
  const combined = { ...defaultPaths(), ...supplied } as AppPaths;
  const resolved = Object.fromEntries(
    Object.entries(combined).map(([key, value]) => {
      if (key === 'pythonExe' && !isAbsolute(value) && !value.includes(sep) && !value.includes('/'))
        return [key, findOnPath(value) ?? resolve(base, value)];
      return [key, resolve(base, value)];
    }),
  );
  return AppPathsSchema.parse(resolved);
}

export function validateAppPaths(value: unknown): AppPaths {
  const parsed = AppPathsSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new Error(`AppPaths无效：${issue.path.join('.') || '(root)'} ${issue.message}`);
  }
  return parsed.data;
}

export function sessionPathsFromAppPaths(paths: AppPaths): {
  modulesDir: string;
  projectsDir: string;
  rulePaths: { hardwareDir: string; rulesDir: string };
} {
  return {
    modulesDir: paths.bundledModulesDir,
    projectsDir: paths.projectsDir,
    rulePaths: { hardwareDir: paths.bundledHardwareDir, rulesDir: paths.bundledRulesDir },
  };
}
