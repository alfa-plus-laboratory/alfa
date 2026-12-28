/**
 * What auto mode runs without asking the classifier: alfa's own bookkeeping tools, searching,
 * reading what isn't a secret, edits in the workspace except of protected files and secrets, and
 * shell lines that only look or edit (quiet.ts). As in Claude Code's auto mode, everything else
 * is scored. What isn't recognized is a reason to ask the classifier, never one to block.
 *
 * ★ The project's own build and test commands, its scripts, and `git commit` were in here once,
 *   because the worst could be undone with git. That holds for code the user wrote and not for a
 *   repository just cloned: `npm test` runs what package.json says, and a commit runs its hooks.
 *   The classifier is shown those texts instead (scripts.ts).
 */
import { isAbsolute } from "node:path"
import type { AskInput } from "../../tool/types.ts"
import { shellView } from "../shell.ts"
import { isProtectedPath } from "./protected.ts"
import { isSecretPath } from "./secrets.ts"

/** Touch nothing on disk or the network beyond alfa's own state */
export const INTERNAL: ReadonlySet<string> = new Set(["todo", "memory", "context", "environment", "ask", "task", "message", "recall"])

/** The pattern is a regex / glob, not a path; the files behind it are the tools' own business */
export const SEARCH: ReadonlySet<string> = new Set(["grep", "glob"])

export function isFastPath(input: AskInput, root: string): boolean {
  if (INTERNAL.has(input.permission)) return true
  if (input.patterns.length === 0) return false
  if (SEARCH.has(input.permission)) return true
  if (input.permission === "read") return input.patterns.every((path) => !isSecretPath(path, root))
  if (input.permission === "edit") return input.patterns.every((path) => editInWorkspace(path, root))
  if (input.permission === "bash") return shellView(input, root)?.harmless !== undefined
  return false
}

/** Patterns are workspace-relative inside the workspace and absolute outside it (pattern.ts) */
export function editInWorkspace(path: string, root: string): boolean {
  if (isAbsolute(path) || path.startsWith("..")) return false
  return !isProtectedPath(path, root) && !isSecretPath(path, root)
}
