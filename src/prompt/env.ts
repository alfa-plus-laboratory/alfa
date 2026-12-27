/**
 * Where the model stands: folder, platform, shell, date, its own name and version.
 *
 * Built once per session. Nothing in here may change with what the model does: branch and
 * working tree are in the snapshot on the first message (git.ts), permission mode and grants
 * in the session note, and the `environment` tool reports everything else. The date is
 * accepted: a model without it assumes the year its training ended.
 */
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolveShell } from "../env/shell.ts"
import type { ModelProfile } from "../llm/types.ts"
import { VERSION } from "../update/release.ts"

export interface EnvInput {
  cwd: string
  /** Workspace root (usually the git root) */
  root: string
  /** For injection; pinned in tests */
  now?: Date
  platform?: string
  shell?: string
  /** The folder the shell's $TMPDIR points at. Default: the system's */
  temporary?: string
  /** `provider/model`, i.e. the `-m` string. If unavailable, this line is left out */
  model?: string
  /** For injection; pinned in tests. Defaults to this binary's own version */
  version?: string
}

export function environmentBlock(input: EnvInput, profile: ModelProfile = "full"): string {
  const date = formatDate(input.now ?? new Date())
  const platform = input.platform ?? process.platform
  const shell = input.shell ?? defaultShell()
  const version = input.version ?? VERSION
  const git = isGitRepo(input.root)
  if (profile === "compact") {
    const repository = !git ? "no git repository" : input.root === input.cwd ? "git repository" : `in the git repository ${input.root}`
    return [
      `Project folder: ${input.cwd} (${repository})`,
      `${platform}, ${shell}, today is ${date}. alfa ${version}${input.model ? `, model ${input.model}` : ""}`,
    ].join("\n")
  }
  return [
    "<env>",
    `Working directory: ${input.cwd}`,
    ...(input.root === input.cwd ? [] : [`Workspace root: ${input.root}`]),
    `Git repository: ${git ? "yes" : "no"}`,
    `Platform: ${platform}, shell: ${shell}`,
    `Temporary directory: ${input.temporary ?? tmpdir()} ($TMPDIR in the shell)`,
    `Date: ${date}`,
    `${input.model ? `Model: ${input.model}, ` : ""}alfa ${version}`,
    "</env>",
  ].join("\n")
}

/** .git can be a directory (a regular repo) or a file (worktree / submodule); both count. */
function isGitRepo(root: string): boolean {
  return existsSync(join(root, ".git"))
}

/**
 * YYYY-MM-DD, local time zone. ISO's UTC would show users in time zones east of UTC
 * "yesterday" in the middle of the night.
 */
function formatDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * ★ What's asked for is **the shell that will actually be used to run commands** (see
 * env/shell.ts), not $SHELL.
 *
 * On Windows the two are entirely different things: there is no $SHELL there, so this
 * line used to always say "unknown", and a model that sees unknown assumes it's on
 * POSIX and goes on writing `| head -20`. Now it honestly says bash / powershell / cmd
 * — the whole point of the environment block is to keep it from guessing.
 */
function defaultShell(): string {
  return resolveShell().label
}
