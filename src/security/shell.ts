/**
 * The shell and the environment for a command line, for everyone who runs one: the bash tool,
 * and the check after edits.
 *
 * ★ A line that needs no review runs without the user's keys, settings and start files in every
 *   mode, auto included, and its git starts nothing. Any other keeps its environment: `git
 *   commit` needs the hooks. While each of the two put this together for itself, a check that
 *   only looks got through like such a line and then ran with everything.
 */
import { homedir } from "node:os"
import { lookingGitEnv } from "../env/git.ts"
import { resolveShell, withoutStartFiles, type Shell } from "../env/shell.ts"
import { buildChildEnv, plainEnv } from "../env/whitelist.ts"
import type { AccessManager } from "./access.ts"
import { sandboxShell } from "./sandbox.ts"

export interface LineToRun {
  cwd: string
  /** The workspace */
  root: string
  /** By the reading that the gate decided by, see permission/quiet.ts */
  harmless: boolean
}

/** `shell.env` is the whole environment. `dropped` are the names that were left out of it */
export function shellFor({ cwd, root, harmless }: LineToRun, access?: AccessManager): { shell: Shell & { env: Record<string, string> }; dropped: string[] } {
  const own = resolveShell(), plain = harmless ? withoutStartFiles(own) : own
  const shell = access ? sandboxShell(plain, access, [{ path: cwd, mode: "read", directory: true, persistent: false }]) : plain
  if (harmless) return { shell: { ...shell, env: { ...plainEnv(), ...lookingGitEnv(root), HOME: homedir(), PWD: cwd, ...temporary(shell.env) } }, dropped: [] }
  const { env, dropped } = buildChildEnv(process.env, process.platform, access?.unrestricted)
  // An rg next to another command runs by itself, too, and was judged without the user's options for it: `--hidden` prints `.env`
  const { RIPGREP_CONFIG_PATH: _, ...whole } = { ...env, ...shell.env }
  return { shell: { ...shell, env: whole }, dropped }
}

/** The sandbox's own folder. In auto the rest of what it sets is the user's whole environment */
function temporary(env: Record<string, string> = {}): Record<string, string> {
  return Object.fromEntries(["TMPDIR", "TMP", "TEMP"].flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]])))
}
