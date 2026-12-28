/**
 * What makes a command another one than an "always" for its first words was given for: a yes to
 * `git fetch origin` was stored as `git fetch *`, and that ran
 * `git fetch --upload-pack='any program' .` without a question.
 *
 * ★ Git, tar and docker have dozens of such options, take them abbreviated and get new ones
 *   every year. So for them there is a list of what an always covers, and with anything else the
 *   rule is the whole command. The other programs have a few each, and those are named.
 *
 * ⚠ None of this refuses anything. A word too many in here costs one more question.
 */
import { GIT_GREP, GIT_LOOKING, readOptions, type Known } from "./options.ts"

const plumbing = (flags = "", long = "", values = ""): Known => ({ operands: "names", flags, long, values })
const looks = (sub: string, more: string): Known => ({ ...GIT_LOOKING[sub]!, long: `${GIT_LOOKING[sub]!.long} ${more}` })
const sends = "all? append depth= dry-run prune tags no-tags quiet verbose progress jobs= recurse-submodules? unshallow set-upstream"
const picks = plumbing("nx", "no-commit no-edit continue", "m")

/** By subcommand, with the second word where that one says what is done */
const GIT: Record<string, Known> = {
  ...GIT_LOOKING, diff: looks("diff", "exit-code check relative?"), log: looks("log", "check relative?"), show: looks("show", "check relative?"), grep: GIT_GREP,
  reflog: GIT_LOOKING["log"]!, shortlog: plumbing("sne", "summary numbered email since= until= no-merges all group="), whatchanged: GIT_LOOKING["log"]!, "range-diff": GIT_LOOKING["diff"]!,
  "rev-list": looks("log", "count objects parents children no-walk disk-usage"), describe: plumbing("", "tags always long all contains exact-match first-parent dirty? abbrev= match= exclude= candidates="), "merge-base": plumbing("a", "all is-ancestor octopus independent fork-point"),
  "ls-tree": plumbing("rtdlz", "name-only name-status long full-tree full-name abbrev? format="), "ls-remote": plumbing("qht", "quiet heads tags refs symref exit-code get-url sort="), "show-ref": plumbing("sqd", "heads tags hash? verify quiet dereference"), "for-each-ref": plumbing("", "format= sort= count= merged? no-merged? contains? no-contains? points-at="),
  "cat-file": plumbing("tsep"), "check-ignore": plumbing("vqn", "verbose quiet non-matching no-index"), "check-attr": plumbing("a", "all"), "name-rev": plumbing("", "name-only tags all always"), "count-objects": plumbing("vH", "verbose human-readable"), fsck: plumbing("", "full strict no-dangling connectivity-only"), var: plumbing(),
  add: plumbing("AuvnN", "all update verbose dry-run intent-to-add no-all ignore-errors"),
  commit: plumbing("amvqs", "all message= amend no-edit quiet verbose signoff allow-empty allow-empty-message dry-run date= author= trailer= fixup= squash= short porcelain", "m"),
  mv: plumbing("kvn", "verbose dry-run"), init: plumbing("qb", "quiet bare initial-branch="),
  merge: plumbing("qv", "no-ff ff ff-only squash no-commit commit no-edit message= quiet verbose stat no-stat log? signoff continue", "m"), "cherry-pick": picks, revert: picks,
  apply: plumbing("Rv3", "check stat numstat summary index cached 3way reverse verbose recount", "p"),
  fetch: plumbing("apqvtn", `${sends} multiple keep`, "j"), pull: plumbing("pqvtn", `${sends} rebase? no-rebase ff ff-only no-ff no-edit autostash no-autostash stat no-stat`, "j"), clone: plumbing("qvnls", "quiet verbose progress depth= branch= single-branch no-single-branch no-checkout no-tags recurse-submodules? recursive shallow-submodules shallow-since= filter= bare mirror sparse local no-local no-hardlinks jobs= origin=", "bjo"),
  "stash push": plumbing("kqum", "keep-index no-keep-index quiet include-untracked message= staged"), "stash save": plumbing("kqu", "keep-index quiet include-untracked"), "stash pop": plumbing("q", "index quiet"), "stash apply": plumbing("q", "index quiet"), "stash list": GIT_LOOKING["log"]!, "stash show": looks("diff", "include-untracked only-untracked"),
  "worktree list": plumbing("v", "verbose porcelain"), "worktree add": plumbing("d", "detach track no-track quiet", "b"),
  "submodule status": plumbing("", "recursive cached quiet"), "submodule update": plumbing("q", "init recursive depth= jobs= quiet progress no-fetch", "j"), "submodule init": plumbing(), "submodule sync": plumbing("", "recursive quiet"), "submodule summary": plumbing("", "cached files"),
  "remote show": plumbing("n"), "remote get-url": plumbing("", "push all"), "remote add": plumbing("tm", "fetch tags no-tags"), "remote update": plumbing("p", "prune"),
  "bisect start": plumbing("", "first-parent no-checkout"), "bisect good": plumbing(), "bisect bad": plumbing(), "bisect skip": plumbing(), "bisect log": plumbing(), "bisect reset": plumbing(),
  "notes list": plumbing(), "notes show": plumbing(), "notes add": plumbing("", "message=", "m"),
}

const TAR: Known = {
  operands: "names", flags: "ctxzjJavkp", values: "fC",
  long: "create extract get list gzip gunzip ungzip bzip2 xz zstd auto-compress verbose file= directory= exclude= strip-components= keep-old-files preserve-permissions",
}
const build: Known = plumbing("q", "tag= file= target= build-arg= no-cache pull progress= platform= label= quiet load network= cache-from= memory= shm-size=", "tfm"), up = "detach build no-build force-recreate no-recreate no-deps wait wait-timeout= remove-orphans quiet-pull pull= scale= timeout= abort-on-container-exit exit-code-from= attach= no-attach= no-log-prefix no-color"
const DOCKER: Record<string, Known> = { build, "buildx build": build, "compose build": plumbing("q", "no-cache pull progress= build-arg= quiet parallel with-dependencies", "m"), "compose up": plumbing("d", up, "t") }

/** Of the others: a program or its code, code of another place, or a file of the settings that names one */
const OPTIONS: Record<string, RegExp> = {
  fd: /^(?:-[a-zA-Z]*[xX]|--exec)/, man: /^(?:-[a-zA-Z]*[PHC]|--(?:pa|ht|con|pr))/, split: /^--f/, install: /^--strip-/, zip: /^(?:-[a-zA-Z]*[Tm]|--(?:u|te|mo))/,
  go: /-(?:ext(?:ld|ar)|linkmode|overlay|modfile|toolexec|vettool)/, cargo: /^(?:--conf|-Z)/, rustc: /linker|codegen-backend/, make: /^(?:SHELL|\.SHELLFLAGS|MAKE\w*)\s*[:+?]?=|^\w+[:+?]?=(?:[.~/]|.*[\s;|&$`])|^--ev|^-[a-zA-Z]*E/, bazel: /_command\b|run_under/,
  dotnet: /^[-/]{1,2}(?:t|target):/i, mvn: /^-Dexec\b|\bexec(?:-maven-plugin)?:/, gradle: /^(?:-[Ic]|--(?:init-script|settings-file|build-file|include-build))/, npm: /^--(?:git|editor|viewer|browser|userconfig|globalconfig|init-module)\b/,
  pandoc: /^(?:-[a-zA-Z]*[FLd]|--(?:fi|lu|pd|de))/, openssl: /^-(?:engine|provider)/, hg: /^--conf/,
}
const SAME: Record<string, string> = { fdfind: "fd", gmake: "make", mvnw: "mvn", gradlew: "gradle", pnpm: "npm", yarn: "npm" }
/** Of any program: options that take a program or its code */
const TAKES_PROGRAM = /^-{1,2}(?!-?no-)(?:[\w-]+[-_])?(?:exec(?:-batch)?|toolexec|vettool|(?:upload|receive)-pack|to-command|(?:use-)?compress-program|checkpoint-action|rsh|extcmd|eval|call|cmd|command|program|pager|shell|wrapper|shell-escape|node-options)(?:=|$)/

/**
 * @param words Behind the program, as the program gets them. undefined = that shows only when it runs
 * @param checks The program is a test or a check, and what stands behind it says what to look at
 */
export function strays(program: string, words: readonly (string | undefined)[], checks: boolean): boolean {
  if (checks) return words.some((word) => word !== undefined && TAKES_PROGRAM.test(word))
  if (words.includes(undefined)) return true
  const known = words as string[], kind = Object.hasOwn(SAME, program) ? SAME[program]! : program, own = Object.hasOwn(OPTIONS, kind) ? OPTIONS[kind] : undefined
  switch (program) {
    case "git": return straysInGit(known)
    case "tar": case "bsdtar": {
      // `tar czf a.tgz src`: letters without a dash, and the archive behind them
      const bundle = known[0] !== undefined && !known[0].startsWith("-") ? known[0] : undefined, name = bundle?.includes("f")
      if (bundle !== undefined && !/^[ctxzjJavkpf]+$/.test(bundle)) return true
      const read = readOptions(TAR, bundle === undefined ? known : known.slice(name ? 2 : 1))
      // `host:file` is an archive that it gets with rsh
      return typeof read === "string" || [...(read.options.get("f") ?? []), ...(read.options.get("file") ?? []), ...(name ? [known[1] ?? ""] : [])].some((file) => file.includes(":"))
    }
    case "docker": case "podman": case "docker-compose": {
      const front = program === "docker-compose" ? ["compose", ...known] : known, size = /^(?:compose|buildx)$/.test(front[0] ?? "") ? 2 : 1, table = DOCKER[front.slice(0, size).join(" ")], read = table && readOptions(table, front.slice(size))
      // What it builds may stand on somebody's server
      return typeof read === "string" || (read !== undefined && read.operands.some((at) => /:\/\/|^git@/.test(front[size + at]!)))
    }
  }
  return known.some((word) => TAKES_PROGRAM.test(word) || own?.test(word) === true)
}

function straysInGit(words: readonly string[]): boolean {
  const size = /^(?:stash|worktree|submodule|remote|bisect|notes)$/.test(words[0] ?? "") ? 2 : 1, sub = words.slice(0, size).join(" "), table = Object.hasOwn(GIT, sub) ? GIT[sub] : undefined
  // The rule for the subcommand alone, as it is stored
  const read = table && readOptions(table, words.slice(size))
  if (read === undefined || typeof read === "string") return true
  const names = read.operands.map((at) => words[size + at]!)
  // `ext::program` is a place to fetch from
  if (names.some((name) => name.includes("::"))) return true
  // From a remote this repository knows, and not into a branch: `git fetch . +old:main`
  return /^(?:fetch|pull)$/.test(sub) && names.some((name, at) => (at === 0 ? !/^\w[\w.-]*$/.test(name) : /^\+|:/.test(name)))
}

/** The word as the program gets it. undefined = a variable or a pattern decides, and it may become an option */
export function plain(raw: string): string | undefined {
  let text = "", quote = ""
  // Folders, whatever else they are
  const word = raw.replace(/^("?)\$(?:HOME|PWD|\{(?:HOME|PWD)\})(?=\/|"?$)/, "$1/")
  for (let at = 0; at < word.length; at++) {
    const char = word[at]!
    if (quote === "'") { if (char === "'") quote = ""; else text += char; continue }
    if (char === "\\") { text += word[++at] ?? ""; continue }
    if (char === quote) { quote = ""; continue }
    if (!quote && /["']/.test(char)) { quote = char; continue }
    if (/[$`]/.test(char) && (!quote || text === "" || text.startsWith("-"))) return undefined
    if (!quote && ((/[*?[]/.test(char) && text === "") || (char === "{" && /^-?-?$/.test(text)))) return undefined
    text += char
  }
  return text
}
