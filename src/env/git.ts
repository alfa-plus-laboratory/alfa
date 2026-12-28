/**
 * Git that only looks. `git status` starts whatever the repository's config names: a file
 * system monitor, hooks, filters, a diff driver. That config never comes with a clone, but it
 * does with an archive or a shared folder.
 *
 * ★ Two halves, and both are needed. What one fixed value switches off is switched off through
 *   the environment. A diff driver or filter can have any name and no value turns it off, so a
 *   config that has one is told apart here, and git is then not a command that only looks.
 */
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { canonicalPath, within } from "../fs/guard.ts"
import { buildChildEnv } from "./whitelist.ts"

const SWITCHED_OFF: Record<string, string> = {
  "core.fsmonitor": "false",
  "core.hooksPath": "/dev/null",
  "core.sshCommand": "ssh",
  "credential.helper": "",
  "log.showSignature": "false",
  // Not a folder with HEAD, objects and a config that somebody committed (git 2.38)
  "safe.bareRepository": "explicit",
}

/** What to add to the environment of a git that only looks. Settings of the user's own stay in front */
export function lookingGitEnv(env: Record<string, string | undefined> = {}): Record<string, string> {
  const first = Number(env["GIT_CONFIG_COUNT"]) || 0, settings = Object.entries(SWITCHED_OFF)
  return {
    GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat",
    GIT_CONFIG_COUNT: String(first + settings.length),
    ...Object.fromEntries(settings.flatMap(([key, value], at) => [[`GIT_CONFIG_KEY_${first + at}`, key], [`GIT_CONFIG_VALUE_${first + at}`, value]])),
  }
}

/** Names of settings whose value is a program, decides how one is reached, or is a file git quotes in an error */
const PROGRAMS = /^(?:ignorerevsfile|command|textconv|external|clean|smudge|process|program|defaultkeycommand|alternaterefscommand|gitproxy|askpass|uploadpack|vcs|allow)$/
const HEADERS = /^\s*(?:\[(?:[^\]"]|"(?:[^"\\]|\\.)*")*\]\s*)+/

/**
 * Is the repository at `root` its own, and does its config start no program?
 *
 * @param bare Without the environment above, in a line where other commands need theirs
 */
export function startsNothing(root: string, bare = false): boolean {
  const home = canonicalPath(root)
  try {
    const git = gitFolder(home)
    if (git === undefined) return false
    const common = resolve(git, read(join(git, "commondir"))?.trim() ?? ".")
    if (bare && exists(join(common, "hooks/post-index-change"))) return false
    return [git, ...(common === git ? [] : [common]), ...submodules(join(common, "modules"))].every((dir) =>
      ["config", "config.worktree"].every((name) => harmless(read(join(dir, name)) ?? "", dir, home, bare)))
  } catch {
    return false
  }
}

/** ⚠ `.git` may be a file or a link that leads to a folder which came with the project's files */
function gitFolder(home: string): string | undefined {
  const at = join(home, ".git")
  const git = statSync(at).isDirectory() ? canonicalPath(at) : canonicalPath(resolve(home, /^gitdir: (.+)/.exec(readFileSync(at, "utf8"))?.[1] ?? "."))
  return git === at || !within(git, home) ? git : undefined
}

function harmless(config: string, dir: string, home: string, bare: boolean): boolean {
  return config.split("\n").every((line) => {
    const headers = HEADERS.exec(line)?.[0] ?? "", [, name = "", value = ""] = /^\s*([a-z][a-z0-9-]*)\s*(?:=\s*(.*))?/i.exec(line.slice(headers.length)) ?? []
    const key = name.toLowerCase(), text = value.trim()
    if (/\[\s*include/i.test(headers) || PROGRAMS.test(key)) return false
    // A submodule has its files in another place, but not outside the project
    if (key === "worktree" && text) return !/["\\#;]/.test(text) && within(canonicalPath(resolve(dir, text)), home)
    if (!bare) return true
    return key === "fsmonitor" ? /^(?:true|false|)$/i.test(text) : key !== "hookspath" || !(/["\\#;]/.test(text) || exists(resolve(home, text, "post-index-change")))
  })
}

function submodules(dir: string, depth = 0): string[] {
  let names: string[]
  try { names = readdirSync(dir, { withFileTypes: true }).filter((each) => each.isDirectory()).map((each) => each.name) } catch { return [] }
  if (depth > 5 || names.length > 500) throw new Error("too many to look at")
  return names.flatMap((name) => {
    const at = join(dir, name)
    // A name may have slashes in it: `modules/vendor/lib`
    return exists(join(at, "HEAD")) ? [at, ...submodules(join(at, "modules"), depth + 1)] : submodules(at, depth + 1)
  })
}

function read(path: string): string | undefined {
  try { return readFileSync(path, "utf8") } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined
    throw error
  }
}

/** Nothing above `dir`, up to the workspace, that git would take for a repository of its own */
export function insideOwnRepository(dir: string, root: string): boolean {
  const home = canonicalPath(root)
  let at = canonicalPath(dir)
  if (!within(at, home)) return false
  for (; at !== home; at = dirname(at)) {
    // One of the two is enough for git: `commondir` leads to a folder with the rest
    if ([".git", "HEAD", "commondir"].some((name) => exists(join(at, name)))) return false
  }
  // Without a .git here git would search above, in a repository that isn't this one
  return exists(join(home, ".git"))
}

/** Links that lead nowhere too: git takes such a HEAD for a branch without commits */
const exists = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined

/** The user has pressed Enter and waits: going without beats getting stuck in a huge repository */
const TIMEOUT_MS = 2_000

/**
 * Runs one read-only git command in the workspace. undefined = it failed, took too long, or
 * the repository would have started something. Without the user's keys in the environment.
 */
export function lookWithGit(args: string[], root: string): string | undefined {
  if (!startsNothing(root)) return undefined
  try {
    const { env } = buildChildEnv()
    const proc = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: TIMEOUT_MS, env: { ...env, ...lookingGitEnv(env) } })
    return proc.success ? proc.stdout.toString() : undefined
  } catch {
    return undefined
  }
}
