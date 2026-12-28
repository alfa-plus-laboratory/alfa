/**
 * The form of patterns for files: relative to the workspace. ⚠ With absolute paths `id_rsa*` or
 * `.envrc` would never match, without any error, and `src/*` is what people write anyway. The
 * absolute path is for display and goes into metadata.
 */
import { isAbsolute, relative, resolve } from "node:path"
import { canonicalPath } from "../fs/guard.ts"

/**
 * Absolute path → workspace-relative path. Anything out of bounds (in theory already
 * blocked by the guard) falls back to the absolute path.
 */
export function workspacePattern(absolute: string, root: string): string {
  const rel = relative(root, absolute)
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return absolute
  return rel
}

/**
 * What a file tool asks about: the file where it really is, and for a link its own name as well,
 * because a rule or a question may be about either. ★ While it was only the first, `read .env`
 * showed what `cat .env` asked about, as soon as `.env` led to a file with another name.
 */
export function filePatterns(path: string, target: string, { cwd, root }: { cwd: string; root: string }): string[] {
  return [...new Set([workspacePattern(canonicalPath(path), canonicalPath(root)), workspacePattern(resolve(cwd, target), root)])]
}
