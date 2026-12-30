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
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, parse, resolve, sep } from "node:path"
import { canonicalPath, within } from "../fs/guard.ts"
import { installed } from "./installed.ts"
import { plainEnv } from "./whitelist.ts"

const SWITCHED_OFF = {
  "core.fsmonitor": "false",
  "core.hooksPath": "/dev/null",
  "log.showSignature": "false",
  // ⚠ Not diff.autoRefreshIndex: without it `git diff --name-only` names every file that only has a
  // new time. That git then writes these times into its index is its own bookkeeping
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

/**
 * The files that the user's git reads for its own settings, those included and named there as
 * well. For a sandbox where a closed file is refused: git takes that for an error and does nothing.
 */
export function gitsOwnFiles(root: string): string[] {
  const xdg = process.env["XDG_CONFIG_HOME"], from = (file: string, path: string) => (/^~(?=\/)/.test(path) ? path.replace("~", () => process.env["HOME"] ?? homedir()) : resolve(file, "..", path))
  const said = run(["config", "--global", "--includes", "--list", "--show-origin", "-z"], root, root, { ...plainEnv(), ...(xdg ? { XDG_CONFIG_HOME: xdg } : {}) })?.split("\0") ?? []
  return [...new Set(said.flatMap((origin, at) => {
    if (at % 2 !== 0 || !origin.startsWith("file:")) return []
    const file = origin.slice(5), [key = "", ...value] = said[at + 1]!.split("\n")
    return [file, ...(/^(?:include\.path|core\.(?:excludesfile|attributesfile))$/.test(key) ? [from(file, value.join("\n"))] : [])]
  }))]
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

/**
 * ⚠ None of these names a program that a look starts, a file that git quotes, or another config,
 *   and none makes git tell less about what it shows, as diff.relative does. hooksPath names one,
 *   and is overridden above
 */
const STARTS_NOTHING = new RegExp(`^(?:${[
  "core\\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|eol|safecrlf|sparsecheckout|sparsecheckoutcone|untrackedcache|commitgraph|longpaths|quotepath|abbrev|hookspath|whitespace|compression|preloadindex|fscache|sharedrepository|trustctime|checkstat|multipackindex|bigfilethreshold)",
  "extensions\\.\\w+", "(?:user|author|committer)\\.\\w+", "(?:pull|push|fetch|init|gc|rebase|rerere|advice|status|index|feature|receive|pack|protocol|i18n|column)\\.\\w+", "commit\\.(?:gpgsign|template|verbose|cleanup)", "tag\\.(?:gpgsign|sort)", "gpg\\.format",
  "log\\.(?:date|decorate|abbrevcommit)", "diff\\.(?:algorithm|renames|renamelimit|context|noprefix|mnemonicprefix|colormoved|indentheuristic)", "merge\\.(?:conflictstyle|ff)", "remote\\.pushdefault", "submodule\\.recurse",
  // Of programs around git, and its own upkeep
  "(?:color|maintenance|gui|gitflow|oh-my-zsh|git-town|gitbutler)\\..*",
  "remote\\..*\\.(?:url|pushurl|fetch|push|mirror|prune|tagopt|promisor|partialclonefilter|gh-resolved)",
  // Of one branch. `branch.sort` can be the signature, and then git asks gpg for it
  "branch\\..*\\..*", "branch\\.autosetup(?:merge|rebase)", "submodule\\..*\\.(?:url|active)", "submodule\\.active", "lfs\\..*", "https?\\..*",
].join("|")})$`, "s")
/** These start nothing with this value. The file is the one that everybody calls like that */
const PLAIN_VALUE = /^(?:core\.fsmonitor=(?:true|false)|branch\.sort=-?(?:refname|(?:author|committer|creator)date)|blame\.ignorerevsfile=\.git-blame-ignore-revs)$/

/** May git look at the repository `dir` is in, and start nothing? */
export const onlyLooks = (dir: string, root: string): boolean => obstacle(dir, root) === undefined

/**
 * Why git may start something there, or look elsewhere, in words for the model. The repository
 * has to be that of the workspace, which may be one of its subfolders, with an ordinary `.git` folder.
 */
function obstacle(dir: string, root: string): string | undefined {
  const looked = look(["rev-parse", "--absolute-git-dir", "--show-toplevel"], dir, root)?.trimEnd().split("\n").map((path) => path.replaceAll("/", sep))
  if (looked?.length !== 2) return "git finds no repository of yours here"
  const [git, top] = looked as [string, string], unusual = "the repository is not an ordinary one, so git may look elsewhere"
  // A link, a file that names another folder, `core.worktree`: all of them lead somewhere else
  if (git !== join(top, ".git") || !within(canonicalPath(root), top)) return unusual
  // Whoever reads an index in two parts gives the shared one a new time
  if (readdirSync(git).some((name) => name.startsWith("sharedindex."))) return unusual
  let overridden = false
  for (const { key, value, ours } of settingsOf(dir, root)) {
    // A git too old for settings from the environment (2.31) shows none of ours
    if (ours) overridden ||= key === "core.fsmonitor"
    else if (!STARTS_NOTHING.test(key) && !PLAIN_VALUE.test(`${key}=${value}`)) return `alfa doesn't know the setting ${key} in the repository's config, and git may start a program for it`
    // Git quotes a line that is no commit, and a link may lead to any file
    else if (key === "blame.ignorerevsfile" && lstatSync(join(top, value), { throwIfNoEntry: false })?.isFile() === false) return unusual
  }
  return overridden && submodulesStayOut(top, dir, root) ? undefined : unusual
}

/** The settings of the repository, and ours in front of them. ⚠ A value may have line breaks in it: `false\n./evil` was a harmless `false` */
function settingsOf(dir: string, root: string): Array<{ key: string; value: string; ours: boolean }> {
  const said = look(["config", "--list", "-z", "--show-scope"], dir, root)?.split("\0").slice(0, -1) ?? []
  return said.flatMap((scope, at) => { const [key = "", ...value] = (said[at + 1] ?? "").split("\n"); return at % 2 === 0 ? [{ key, value: value.join("\n"), ours: scope === "command" }] : [] })
}

/**
 * Why git may start something in a repository without an obstacle, once our settings aren't in
 * front of its own: in a line with the user's environment, because another command needs that.
 */
function starts(dir: string, root: string): string | undefined {
  const top = look(["rev-parse", "--show-toplevel"], dir, root)?.trimEnd() ?? "", own = settingsOf(dir, root).filter((each) => !each.ours)
  const hooks = [join(top, ".git/hooks"), ...own.flatMap(({ key, value }) => (key === "core.hookspath" ? [resolve(top, value)] : []))]
  const what = own.find(({ key, value }) => /^(?:core\.fsmonitor|extensions\.partialclone|remote\..*\.(?:promisor|partialclonefilter))$/s.test(key) && value !== "false")?.key
    ?? (hooks.some((each) => existsSync(join(each, "post-index-change"))) ? "post-index-change" : undefined)
    // Entries of this kind are other repositories
    ?? (/^160000 /m.test(look(["ls-files", "-s"], top, root) ?? "160000 ") ? "submodules" : undefined)
  return what && `next to another command git runs with your settings, and in this repository it may start a program then: ${what}`
}

/** The one setting that beats ours stands in .gitmodules, or in the last commit if the file is gone */
function submodulesStayOut(top: string, dir: string, root: string): boolean {
  const file = join(top, ".gitmodules"), stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat) return stat.isFile() && !/ignore/i.test(readFileSync(file, "utf8"))
  return look(["cat-file", "--batch-check"], dir, root, ":.gitmodules\nHEAD:.gitmodules\n") === ":.gitmodules missing\nHEAD:.gitmodules missing\n"
}

/**
 * The files whose contents a patch shows, by their full names, and before a rename too.
 *
 * ★ Git is asked with the very same words, and only the form of the answer is another one.
 *   Which files and commits are in it depends on renames, filters and counts together: with
 *   `--no-renames` in here alone, `--diff-filter=R` was a list of nothing and a patch of `.env`.
 *
 * @param options and `operands` of `git <sub>`, apart, because an option behind a path is an error
 * @returns A string is why it can't be told. ⚠ Any failure is one. Only a commit that isn't there
 *   is none for the command itself either
 */
function filesInPatch(dir: string, root: string, sub: string, options: readonly string[], operands: readonly string[]): string[] | string {
  const env = { ...plainEnv(), ...lookingGitEnv(root) }, git = installed("git", root)
  if (!git) return "there is no git outside the workspace"
  const args = [sub, ...options, "--name-status", ...(sub === "diff" ? [] : ["--format="]), "-z", ...operands]
  const proc = Bun.spawnSync([git, ...args], { cwd: dir, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: PATCH_TIMEOUT_MS })
  if (proc.exitCode === null || proc.signalCode) return "git takes too long to say which files it would show. With a count such as -5 it is quicker"
  if (!proc.success && proc.exitCode === 128 && proc.stdout.length === 0 && NO_SUCH_COMMIT.test(proc.stderr.toString())) return []
  // The letters in front of the names stay in the list; there may be files called `M`
  const top = proc.success ? look(["rev-parse", "--show-toplevel"], dir, root)?.trimEnd() : undefined, said = proc.stdout.toString().split(/[\0\n]/).filter(Boolean)
  if (top === undefined) return "git doesn't say which files it would show"
  // The patch of a file in conflict comes whatever the filter says, and the list of names keeps to it
  if (sub === "diff" && options.some((each) => /^(?:-[a-zA-Z]*[SG]|--diff-filter)/.test(each)) && look(["ls-files", "-u"], top, root) !== "") return "git shows more than a filter lets through during a merge"
  // A merge that renames shows the lines of a file whose name it leaves out
  if (said.some((each) => /^[ACDMRTUXB]{2,}$/.test(each) && /[RC]/.test(each))) return "a file was renamed in a merge"
  return [...new Set(said)].map((path) => join(top, path))
}

const NO_SUCH_COMMIT = /^fatal: (?:bad revision|ambiguous argument|your current branch '.*' does not have any commits)/

/** What each of these words stands for by itself, `commit` say. A name that is none, like that of a file, is `missing`. undefined = git doesn't say */
function typesOf(dir: string, root: string, names: readonly string[]): string[] | undefined {
  if (names.length === 0) return []
  return look(["cat-file", "--batch-check"], dir, root, names.map((name) => `${name}^{}\n`).join(""))?.split("\n").filter(Boolean).map((line) => /^\S+ (\w+)(?: \d+)?$/.exec(line)?.[1] ?? "missing")
}

/** The user has pressed Enter and waits: going without beats getting stuck in a huge repository */
const TIMEOUT_MS = 2_000
/** The program stands still meanwhile, and a question is quicker than a long history */
const PATCH_TIMEOUT_MS = 500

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

/**
 * What git is asked about one line of the shell. Two readers want to know the same, and each
 * question takes a few milliseconds, in a long history up to the limit.
 */
export class GitOfLine {
  private readonly known = new Map<string, unknown>()

  constructor(private readonly root: string) {}

  /** See obstacle() */
  obstacle(dir: string): string | undefined {
    return this.once(["obstacle", dir], () => { try { return obstacle(dir, this.root) } catch { return "alfa can't read the repository" } })
  }

  /** See starts() */
  starts(dir: string): string | undefined {
    return this.once(["starts", dir], () => { try { return starts(dir, this.root) } catch { return "alfa can't read the repository" } })
  }

  /**
   * @param operands Places of the words that belong to no option
   * @param prints Does it print patches at all? ★ `git show -s <id of a file>` prints the file all the same
   * @returns The files whose contents it shows, without the one that `HEAD:a.ts` names. A string is why it can't be told
   */
  patch(dir: string, sub: string, words: readonly string[], operands: readonly number[], prints: boolean): string[] | string {
    if (!prints && sub !== "show") return []
    const untold = "git would show parts of commits without saying which files they are"
    const dash = words.findIndex((word, at) => word === "--" && !operands.includes(at)), named = new Set([...operands, dash])
    const about = words.filter((_, at) => named.has(at)), revisions = operands.filter((at) => dash < 0 || at < dash).map((at) => words[at]!)
    // `HEAD^{/a:b}`, `main@{2026-01-01 10:00}` and `:/a`
    if (revisions.some((word) => /\{(?![\w-]*\})/.test(word) || word.startsWith(":/"))) return "it names a commit by a text or a time"
    // Next to another word or an option like `--all` it shows more than that file, and behind the id of a folder the name begins there
    if (revisions.some((word) => word.includes(":"))) return sub === "show" && words.length === 1 && /^(?:commit|missing)$/.test(typesOf(dir, this.root, [words[0]!.split(":")[0]!])?.[0] ?? "") ? [] : untold
    // `--exit-code` changes how it ends and nothing of what it shows
    const options = words.filter((word, at) => !named.has(at) && word !== "--exit-code")
    return this.once(["patch", dir, sub, String(prints), ...options, "--", ...about], () => {
      const obstacle = this.obstacle(dir)
      if (obstacle) return obstacle
      // A tag may be on a file
      if (sub === "show" && options.some((each) => /^--(?:all|tags|remotes)/.test(each))) return untold
      /**
       * ★ Asked about each side of `a..b` for itself. The id of a file or a folder has no name to it,
       *   and as one word the two were nothing git knows, which looked like the name of a file here
       */
      const ranges = revisions.filter((word) => word.includes("..")), sides = ranges.flatMap((word) => word.split(/\.{2,3}/)).filter(Boolean)
      // `^x` and `x^!` are ranges too, and `^` in front of an id made it nothing git knows
      const single = revisions.filter((word) => !ranges.includes(word)).map((word) => word.replace(/^\^|\^(?:[!@]|-\d*)$/g, "")), types = typesOf(dir, this.root, [...sides, ...single])
      if (types === undefined || types.slice(0, sides.length).some((type) => type !== "commit") || types.some((type) => type === "blob" || (type === "tree" && sub === "diff"))) {
        return untold
      }
      return prints ? filesInPatch(dir, this.root, sub, options, about) : []
    })
  }

  private once<T>(question: string[], ask: () => T): T {
    const key = question.join("\0")
    if (!this.known.has(key)) this.known.set(key, ask())
    return this.known.get(key) as T
  }
}
