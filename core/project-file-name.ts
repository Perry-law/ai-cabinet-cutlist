/** Human-facing saved/downloaded project naming; internal bundle filenames stay unchanged. */
export function cuttingProjectName(name: unknown): string {
  if (typeof name !== 'string' || name.trim().length === 0) throw new Error('项目名不能为空');
  return name.includes('拆单') ? name : `${name}_拆单`;
}
