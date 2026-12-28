/**
 * Git that only looks. `git status` starts whatever the repository's config names: a file
 * system monitor, hooks, filters, a diff driver. That config never comes with a clone, but it
 * does with an archive or a shared folder.
 *
 * ★ Git itself is asked where it would look and what it would read there. A reading of our own
 *   differed from git's in places nobody thought of, and each difference ran a program.
 *   Settings of the machine and the user are left out, the few that could start something are
 *   overridden, and in the repository's own config every setting has to be one that is known to
 *   start nothing. What isn't known makes it a repository that git isn't quiet in.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs"
import { join, parse, sep } from "node:path"
import { canonicalPath, within } from "../fs/guard.ts"
import { installed } from "./installed.ts"
import { plainEnv } from "./whitelist.ts"

const SWITCHED_OFF = {
  "core.fsmonitor": "false",
  "core.hooksPath": "/dev/null",
  "log.showSignature": "false",
  // `git diff` writes the index when a file only has a new time, and GIT_OPTIONAL_LOCKS doesn't stop it
  "diff.autoRefreshIndex": "false",
  // Not a folder with HEAD, objects and a config that somebody committed (git 2.38)
  "safe.bareRepository": "explicit",
  // Git runs git in a submodule, with that one's own config
  "diff.ignoreSubmodules": "all", "diff.submodule": "short", "status.submoduleSummary": "false",
}

/** Settings of the user that change what git says and start nothing. Without them every file is changed on Windows, and a container's repository belongs to a stranger */
const KEPT = String.raw`^(core\.(excludesfile|autocrlf|eol)|safe\.directory)$`
const KEPT_MS = 10_000
let kept: { home: string; until: number; settings: Array<[string, string]> } | undefined

function keptSettings(root: string): Array<[string, string]> {
  const home = process.env["HOME"] ?? ""
  if (kept?.home !== home || performance.now() > kept.until) {
    // Outside of every repository, so only the user's and the machine's are read
    const xdg = process.env["XDG_CONFIG_HOME"], env = { ...plainEnv(), ...(xdg ? { XDG_CONFIG_HOME: xdg } : {}) }
    const listed = run(["config", "-z", "--includes", "--get-regexp", KEPT], parse(process.cwd()).root, root, env) ?? ""
    kept = { home, until: performance.now() + KEPT_MS, settings: listed.split("\0").filter(Boolean).map((each) => [each.split("\n", 1)[0]!, each.slice(each.indexOf("\n") + 1)]) }
  }
  return kept.settings
}

/** What a git that only looks has in its environment, besides plainEnv() */
export function lookingGitEnv(root: string): Record<string, string> {
  const settings = [...keptSettings(root), ...Object.entries(SWITCHED_OFF)]
  return {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1",
    // A clone without all its objects would fetch the rest, with whatever program its config names for that
    GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none",
    GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat",
    GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(settings.flatMap(([key, value], at) => [[`GIT_CONFIG_KEY_${at}`, key], [`GIT_CONFIG_VALUE_${at}`, value]])),
  }
}

/** ⚠ None of these names a program, a file that git quotes, or another config. hooksPath does, and is overridden above */
const STARTS_NOTHING = new RegExp(`^(?:${[
  "core\\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|eol|safecrlf|sparsecheckout|sparsecheckoutcone|untrackedcache|commitgraph|longpaths|quotepath|abbrev|hookspath)",
  "extensions\\.\\w+", "(?:user|author|committer)\\.\\w+", "(?:pull|push|fetch|init|gc|rebase|rerere|advice)\\.\\w+", "commit\\.gpgsign", "tag\\.gpgsign",
  "remote\\..*\\.(?:url|pushurl|fetch|push|mirror|prune|tagopt|promisor|partialclonefilter|gh-resolved)",
  // Of one branch. `branch.sort` can be the signature, and then git asks gpg for it
  "branch\\..*\\..*", "branch\\.autosetup(?:merge|rebase)", "submodule\\..*\\.(?:url|active)", "submodule\\.active", "lfs\\..*", "https?\\..*",
].join("|")})$`, "s")

/**
 * May git look at the repository `dir` is in, and start nothing? The repository has to be that
 * of the workspace, which may be one of its subfolders, with an ordinary `.git` folder.
 */
export function onlyLooks(dir: string, root: string): boolean {
  const looked = look(["rev-parse", "--absolute-git-dir", "--show-toplevel"], dir, root)?.trimEnd().split("\n").map((path) => path.replaceAll("/", sep))
  if (looked?.length !== 2) return false
  const [git, top] = looked as [string, string]
  // A link, a file that names another folder, `core.worktree`: all of them lead somewhere else
  if (git !== join(top, ".git") || !within(canonicalPath(root), top)) return false
  // Whoever reads an index in two parts gives the shared one a new time
  if (readdirSync(git).some((name) => name.startsWith("sharedindex."))) return false
  const settings = look(["config", "--list", "-z", "--show-scope"], dir, root)?.split("\0").slice(0, -1) ?? []
  let overridden = false
  for (let at = 0; at < settings.length; at += 2) {
    const [key = "", value = ""] = (settings[at + 1] ?? "").split("\n")
    // A git too old for settings from the environment (2.31) shows none of ours
    if (settings[at] === "command") overridden ||= key === "core.fsmonitor"
    else if (!STARTS_NOTHING.test(key) && !(key === "core.fsmonitor" && /^(?:true|false)$/.test(value))) return false
  }
  return overridden && submodulesStayOut(top, dir, root)
}

/** The one setting that beats ours stands in .gitmodules, or in the last commit if the file is gone */
function submodulesStayOut(top: string, dir: string, root: string): boolean {
  const file = join(top, ".gitmodules"), stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat) return stat.isFile() && !/ignore/i.test(readFileSync(file, "utf8"))
  return look(["cat-file", "--batch-check"], dir, root, ":.gitmodules\nHEAD:.gitmodules\n") === ":.gitmodules missing\nHEAD:.gitmodules missing\n"
}

/** The user has pressed Enter and waits: going without beats getting stuck in a huge repository */
const TIMEOUT_MS = 2_000

function run(args: string[], cwd: string, root: string, env: Record<string, string>, stdin?: string): string | undefined {
  try {
    const git = installed("git", root)
    if (!git) return undefined
    const proc = Bun.spawnSync([git, ...args], { cwd, env, stdin: stdin === undefined ? "ignore" : Buffer.from(stdin), stdout: "pipe", stderr: "ignore", timeout: TIMEOUT_MS })
    return proc.success ? proc.stdout.toString() : undefined
  } catch {
    return undefined
  }
}

const look = (args: string[], cwd: string, root: string, stdin?: string) => run(args, cwd, root, { ...plainEnv(), ...lookingGitEnv(root) }, stdin)

/**
 * For alfa's own questions to the workspace's repository, without the user's keys in the
 * environment. undefined = this repository would start something, or it is none. The function's
 * undefined = that command failed or took too long.
 */
export function gitThatLooks(root: string): ((args: string[]) => string | undefined) | undefined {
  try { return onlyLooks(root, root) ? (args) => look(args, root, root) : undefined } catch { return undefined }
}
