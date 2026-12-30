/**
 * The form of patterns for files: relative to the workspace. ⚠ With absolute paths `id_rsa*` or
 * `.envrc` would never match, without any error, and `src/*` is what people write anyway. The
 * absolute path is for display and goes into metadata.
 */
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { canonicalPath, within } from "../fs/guard.ts"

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
 * The path as it is named below the workspace, if its front leads there under another name: a
 * link above the project, as /tmp is one on macOS. Links inside the workspace keep their names.
 */
export function fromWorkspace(path: string, root: string): string {
  if (within(path, root)) return path
  const home = canonicalPath(root)
  for (let top = path; ; top = dirname(top)) {
    if (canonicalPath(top) === home) return join(root, relative(top, path))
    if (top === dirname(top)) return path
  }
}

/**
 * What a file tool asks about: the file where it really is, and for a link its own name as well,
 * because a rule or a question may be about either. ★ While it was only the first, `read .env`
 * showed what `cat .env` asked about, as soon as `.env` led to a file with another name.
 */
export function filePatterns(path: string, target: string, { cwd, root }: { cwd: string; root: string }): string[] {
  return [...new Set([workspacePattern(canonicalPath(path), canonicalPath(root)), workspacePattern(fromWorkspace(resolve(cwd, target), root), root)])]
}
