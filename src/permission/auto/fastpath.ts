/**
 * What auto mode runs without asking the classifier at all.
 *
 * ── The rule: what can't run anything nobody reviewed ──
 * This tier covers
 *   · alfa's own bookkeeping tools (todo, memory, context, environment, ask, task — a
 *     subagent's own steps still come through here one by one);
 *   · searching, and reading anything that isn't a secret (the first read outside the
 *     workspace is asked about separately; see security/access.ts);
 *   · edits inside the workspace, except protected paths (protected.ts) and secrets;
 *   · shell commands made only of read-only commands, read-only git, and mkdir / touch /
 *     cd inside the workspace.
 * It matches Claude Code's auto mode: reads and working-directory edits are approved
 * outright, everything else goes to the classifier.
 *
 * ── What was taken out, and why ──
 * This list once also held the project's own build / test / lint commands, running any
 * script in the workspace, and `git add` / `commit` / `fetch`. The argument was that a
 * model round trip per test run buys nothing when the worst case is "undo it with git".
 * That argument holds for code the user wrote and fails for a repository they just
 * cloned. `npm test` runs whatever package.json says, a workspace script is whoever wrote
 * it, and `git commit` runs hooks that husky or lefthook installed from the repository.
 * None of that code had been looked at by anyone, and an unfamiliar repository is
 * exactly where auto mode gets used. They now go to the classifier, which is shown the
 * script text (scripts.ts). Putting them back reopens "clone, say 'run the tests',
 * execute anything". The cost is one classifier call per test run, the same as in
 * Claude Code.
 *
 * ── What still goes to the classifier ──
 * Secrets, anywhere and by any route (read tool, `cat`, `git show HEAD:.env`). Reading
 * one sends it to the model provider, which is fine when the task needs it and is
 * exactly what the classifier's intent score is for. Also: edits outside the workspace
 * or to protected paths, deletion, moves, history rewrites, network, installs,
 * publishing, project scripts, anything scan.ts flags (substitution, privilege
 * escalation, `| sh`, exec flags), redirects that write, and any shape this file doesn't
 * recognize. Not recognizing something is a reason to ask the classifier, never a reason
 * to block.
 *
 * What a shell command does is read in permission/shell.ts, the same for every mode.
 *
 * This classifies operations; it does not isolate processes or enforce OS permissions.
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
  if (input.permission === "bash") return shellView(input, root)?.quiet === true
  return false
}

/** Patterns are workspace-relative inside the workspace and absolute outside it (pattern.ts) */
export function editInWorkspace(path: string, root: string): boolean {
  if (isAbsolute(path) || path.startsWith("..")) return false
  return !isProtectedPath(path, root) && !isSecretPath(path, root)
}
