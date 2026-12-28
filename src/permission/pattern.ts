/**
 * The form of patterns for files: relative to the workspace. ⚠ With absolute paths `id_rsa*` or
 * `.envrc` would never match, without any error, and `src/*` is what people write anyway. The
 * absolute path is for display and goes into metadata.
 */
import { isAbsolute, relative } from "node:path"

/**
 * Absolute path → workspace-relative path. Anything out of bounds (in theory already
 * blocked by the guard) falls back to the absolute path.
 */
export function workspacePattern(absolute: string, root: string): string {
  const rel = relative(root, absolute)
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return absolute
  return rel
}
