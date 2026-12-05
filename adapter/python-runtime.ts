import { dirname, join } from 'node:path';

/** Only trusted AppPaths can select the site directory; renderer requests cannot. */
export function pythonEntryArguments(entry: string, args: string[], siteDirectory?: string): string[] {
  return siteDirectory
    ? ['-I', '-B', join(dirname(entry), 'python_bootstrap.py'), siteDirectory, entry, ...args]
    : [entry, ...args];
}
