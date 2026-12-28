/**
 * Which files a program shows and changes, going by the names on its line. For the user's
 * rules about files, and for what an approval covers; shell.ts says what the words are.
 *
 * ★ Two kinds of answers. `reads` and `writes` are what the line names, and a rule that denies
 *   one refuses. `through` is a folder the program goes over by its own choice: a formatter, a
 *   patch without a path, `git clean`. Refusing there made `black .` impossible for everybody
 *   who denies edits of `.env`, so a file of the rule in such a folder is a question.
 *
 * A program that isn't in here counts as reading what it is given, and as writing what an
 * option with a usual name says. ⚠ Not as writing every name: whoever denies edits of the tests
 * still wants `pytest tests/test_a.py` to run.
 */
import { existsSync } from "node:fs"
import { basename, join, relative } from "node:path"
import { gitThatLooks } from "../env/git.ts"
import { findWorkspaceRoot } from "../fs/workspace.ts"
import { filesBelow, isFolder, leavesOut } from "./files.ts"
import { GIT_LOOKING, LOOKING, readOptions, valuesOf, type Known } from "./options.ts"

export type Mode = "read" | "write"
export type LeavesOut = (file: string, folder: string) => boolean

export interface Through { mode: Mode; folder: string; leavesOut: LeavesOut }

/** Where shell.ts puts what is found */
export interface Hands {
  /** Folders the command may run in */
  dirs: readonly string[]
  /** The workspace */
  home: string
  /** The files a `find` in the line comes across */
  listed: string[] | undefined
  /** What a here-document gives it to read */
  input: string
  /** Names → files, in the folders of the command or in others */
  at(names: readonly string[], dirs?: readonly string[]): string[]
  reads(names: readonly string[], dirs?: readonly string[]): void
  writes(names: readonly string[], dirs?: readonly string[]): void
  through(found: Through): void
  /** Of the folders among what is read or written: which files in them stay out for certain */
  leavesOut(rule: LeavesOut): void
  /** One of the words can't be told, and SOMETHING stands in its place */
  hidden: boolean
  /** It touches something whose name can't be told */
  unclear(mode: Mode): void
}

/** The name of a file that shows only when it runs */
export const SOMETHING = "…"

/** Commands that change the files they are given */
const WRITERS: ReadonlySet<string> = new Set(["rm", "rmdir", "unlink", "shred", "touch", "mkdir", "truncate", "tee", "chmod", "chown", "chgrp", "sponge", "patch", "rename", "dos2unix", "unix2dos"])
const COPIERS: ReadonlySet<string> = new Set(["mv", "cp", "ln", "install", "rsync", "scp"])
const EDITORS: ReadonlySet<string> = new Set(["ed", "ex", "vi", "vim", "nvim", "nano", "emacs"])
/** They take whole folders */
const PACKERS: ReadonlySet<string> = new Set(["tar", "gtar", "bsdtar", "zip", "7z"])
/** They put another file in the place of the one they are given */
const COMPRESSORS = /^(?:g(?:un)?zip|(?:un)?xz|b(?:un)?zip2|(?:un)?(?:zstd|lz4|lzma|compress))$/
/** They show what they are given, like the programs in options.ts */
const READERS: ReadonlySet<string> = new Set(["awk", "gawk", "mawk", "nawk", "less", "more", "bat", "od", "hexdump", "xxd", "base64", "strings", "sed", "gsed", "perl", "ruby"])
/** With this option they change the file they would show. ⚠ Letters and digits stand in front of it: `perl -0pi` */
const IN_PLACE: Record<string, RegExp> = {
  sed: /^(?:-[a-zA-Z]*i|--in-place)/, gsed: /^(?:-[a-zA-Z]*i|--in-place)/, perl: /^-[\dacflnpsStTuUvwWX]*i/, ruby: /^-[\daclnpsSvwW]*i/,
}
/** What stands in a script as the name of a file */
const IN_SCRIPT: Array<[programs: RegExp, mode: Mode, name: RegExp]> = [
  [/^g?sed$/, "write", /(?:^|[^a-zA-Z]|[gpeIM])w\s+([^\s;}]+)/g], [/^g?sed$/, "read", /(?:^|[^a-zA-Z])[rR]\s+([^\s;}]+)/g],
  [/awk$/, "write", />\s*"([^"]+)"/g], [/awk$/, "read", /<\s*"([^"]+)"/g],
]

/** Formatters go through a folder and change the files of their kind */
const PYTHON = /\.(?:pyi?|ipynb)$/, WEB = /\.(?:[cm]?[jt]sx?|json[c5]?|s?css|less|html?|vue|svelte|astro|mdx?|markdown|ya?ml|graphql|gql|hbs)$/i
const FORMATTERS: Record<string, RegExp> = {
  black: PYTHON, isort: PYTHON, ruff: PYTHON, autopep8: PYTHON, yapf: PYTHON, gofmt: /\.go$/, goimports: /\.go$/, gofumpt: /\.go$/, rustfmt: /\.rs$/, shfmt: /\.(?:sh|bash|zsh|bats)$/, "clang-format": /\.(?:c|cc|cpp|cxx|h|hh|hpp|m|mm|java|proto)$/,
  prettier: WEB, eslint: WEB, stylelint: WEB, oxlint: WEB, biome: WEB,
}
const formats = (name: string, args: readonly string[]): boolean =>
  /^(?:black|isort|rustfmt)$/.test(name) ? !args.some((arg) => /^--(?:check|diff)/.test(arg)) : (/^(?:ruff|biome)$/.test(name) && args[0] === "format" && !args.includes("--check")) || args.some((arg) => /^(?:-[wi]|--(?:write|fix|in-?place|apply))/.test(arg))

const OUTPUT = /^--?(?:out|(?:out|output|log|dump|report)-?file|output-document|dump-header|cookie-jar|keyout|dest(?:ination)?)$/i
const OUTPUT_FOLDER = /^--?(?:out-?dir|output-?dir|output-directory|directory-prefix|target-directory|one-top-level)$/i
/** Short ones, by program. `-o` is one for all of them */
const SHORT_OUTPUT: Record<string, string> = { curl: "Dc", wget: "O", pg_dump: "f", pg_dumpall: "f", mysqldump: "r", csplit: "f", "ssh-keygen": "f" }
const SHORT_FOLDER: Record<string, string> = { wget: "P", unzip: "d", mktemp: "p" }
/** The last name is where it goes */
const COPIES_LAST = /^(?:(?:docker|podman|nerdctl|kubectl|oc)(?: container| compose)? cp|(?:aws|gsutil|rclone)(?: s3)? (?:cp|mv|sync|copy|move)|ffmpeg|convert|magick)(?= |$)/
/** `-d @file`, `-F f=@file`, `-F 'f=<file'`, `--data-urlencode x@file`, `file:///x` */
const FILE_IN_VALUE = [/(?:^|[=,;]|^-\w)[@<]([^;,]+)/, /^[\w-]+@([^:]+)$/, /^file:\/\/(?:localhost)?(\/.*)$/]
/** Some file in there */
const into = (folder: string): string => join(folder, SOMETHING)
const isRemote = (name: string): boolean => /^(?:[a-z][\w+.-]*:\/\/|[\w.@-]+:)/i.test(name)
const isPattern = (name: string): boolean => /[*?[]/.test(name)

/** @returns whether its work is with files as such: an approval of it was not given for a secret one */
export function touch(program: string, all: readonly string[], hands: Hands): boolean {
  const { reads, writes, at } = hands, { args, excluded } = withoutPatterns(all)
  const operands = args.flatMap((arg) => (arg.startsWith("-") ? (arg.includes("=") ? [arg.slice(arg.indexOf("=") + 1)] : []) : [arg]))
  const name = program === "gsed" ? "sed" : program, known = Object.hasOwn(LOOKING, name) ? LOOKING[name]! : undefined
  const values = (letter: string, long: string) => valuesOf(args.map((text) => ({ text })), letter, long).map(({ text }) => text)

  // Behind a wrapper every ending of the line is looked at, and this one begins with an option
  if (name.startsWith("-")) return false
  if (COPIERS.has(name)) {
    const stays = named(excluded)
    // `rsync -t` keeps the times
    const target = name === "rsync" || name === "scp" ? [] : values("t", "target-directory"), from = target.length > 0 ? operands.filter((each) => !target.includes(each)) : operands.slice(0, -1)
    reads(from)
    if (excluded.length > 0) hands.leavesOut(stays)
    writes(name === "mv" ? from : [])
    for (const path of at(target.length > 0 ? target : operands.slice(-1))) {
      if (name === "rsync" && args.some((arg) => arg.startsWith("--del"))) writes([path])
      if (from.length === 0 || (target.length === 0 && !isFolder(path) && from.length === 1)) { writes([path]); continue }
      // Into a folder: what changes is the file of the same name in there, and `new/.` stands for all it has
      for (const each of from) for (const source of at([each])) {
        const goal = /(?:^|\/)\.$/.test(each) || (name === "rsync" && each.endsWith("/")) ? path : join(path, basename(source))
        writes(isFolder(source) ? (filesBelow(source)?.files ?? [source]).filter((file) => !stays(file, source)).map((file) => join(goal, relative(source, file))) : [goal])
      }
    }
    return true
  }
  if (WRITERS.has(name)) { writes(operands); if (name === "patch") writes(patched(hands.input)); return true }
  if (EDITORS.has(name)) { reads(operands); writes(operands); return true }
  if (READERS.has(name)) {
    const files = operands.map((each) => (name === "strings" ? each.replace(/^@/, "") : each))
    if (args.some((arg) => IN_PLACE[name]?.test(arg))) writes(files)
    else reads(files)
    for (const [programs, mode, pattern] of IN_SCRIPT) {
      const inScript = programs.test(name) ? args.flatMap((arg) => [...arg.matchAll(pattern)].map((found) => found[1]!)) : []
      if (inScript.length > 0) hands[mode === "read" ? "reads" : "writes"](inScript)
    }
    return true
  }
  if (COMPRESSORS.test(name)) {
    reads(operands)
    if (!args.some((arg) => /^(?:-[\da-zA-Z]*[ctl]|--(?:stdout|to-stdout|test|list))/.test(arg))) writes([...operands.flatMap((each) => [each, each.replace(/\.(?:gz|xz|bz2|zst|lz4|lzma|Z)$/, "")]), ...values("o", "output")])
    return true
  }
  if (PACKERS.has(name)) { pack(name, all, hands); return true }
  if (name === "dd") {
    reads(args.filter((arg) => arg.startsWith("if=")).map((arg) => arg.slice(3)))
    writes(args.filter((arg) => arg.startsWith("of=")).map((arg) => arg.slice(3)))
    return true
  }
  if (name === "find") {
    if (args.includes("-delete")) { if (hands.listed) writes(hands.listed); else hands.unclear("write") }
    writes(args.flatMap((arg, place) => (/^-(?:fprint[0f]?|fls)$/.test(arg) ? [args[place + 1] ?? ""] : [])).filter(Boolean))
    return true
  }
  if (name === "git") { git(all, hands); return true }
  if (known) {
    if (known.operands === "files" || known.operands === "pattern") shows(name, known, all, hands)
    const output = /^(?:sort|tree)$/.test(name) ? values("o", "output") : []
    if (output.length > 0) writes(output)
    if (name === "uniq") { reads(operands.slice(0, 1)); writes(operands.slice(1)) }
    return true
  }
  if (["cd", "test", "[", "[["].includes(name)) return true

  // Unknown: it reads what it is given, `-d @file` and `--env-file=.env` included. A folder
  // says little; most tools are given `.`
  const given = [...operands, ...args.flatMap((arg) => FILE_IN_VALUE.flatMap((pattern) => pattern.exec(arg)?.[1] ?? []))]
  for (const path of at(given)) if (!isFolder(path)) reads([path])
  if (Object.hasOwn(FORMATTERS, name) && formats(name, args)) {
    if (hands.hidden) hands.unclear("write")
    const kind = FORMATTERS[name]!, files = operands.filter((each) => !/^(?:format|check|lint)$/.test(each))
    for (const each of files.length > 0 ? files : ["."]) {
      const folder = isPattern(each) ? each.slice(0, each.slice(0, each.search(/[*?[]/)).lastIndexOf("/") + 1) || "." : each
      for (const path of at([folder])) if (isPattern(each) || isFolder(path)) hands.through({ mode: "write", folder: path, leavesOut: (file) => !kind.test(file) })
      else writes([path])
    }
  } else if (!operands.some((each) => Object.hasOwn(FORMATTERS, each)) && (args.some((arg) => /^--(?:write|fix|in-?place)$/.test(arg)) || (args.includes("-i") && name === "yq"))) {
    for (const path of at(operands)) if (isFolder(path)) hands.through({ mode: "write", folder: path, leavesOut: () => false }); else writes([path])
  }
  if (name === "go" && args[0] === "fmt") for (const path of at(operands.slice(1).map((each) => each.replace(/\/?\.{3}$/, "") || "."))) hands.through({ mode: "write", folder: path, leavesOut: (file) => !file.endsWith(".go") })
  const after = (option: RegExp) => args.flatMap((arg, place) => { const [own = "", ...value] = arg.split("="); return option.test(own) ? [value.length > 0 ? value.join("=") : args[place + 1] ?? ""] : [] }).filter(Boolean)
  const short = (letters = "") => [...letters].flatMap((letter) => values(letter, ""))
  writes([...values("o", "output"), ...after(OUTPUT), ...short(SHORT_OUTPUT[name])])
  writes([...after(OUTPUT_FOLDER), ...short(SHORT_FOLDER[name]), ...(args.slice(0, 2).join(" ") === "-m venv" ? args.slice(2, 3) : []), ...(name === "mktemp" ? operands.slice(0, 1).map((each) => each.slice(0, each.lastIndexOf("/") + 1)).filter(Boolean) : [])].map(into))
  // `curl -O` and wget take the name from the address
  const saves = name === "curl" ? args.some((arg) => /^(?:-[a-zA-Z]*O|--remote-name)/.test(arg)) : name === "wget" && !args.some((arg) => /^(?:-[a-zA-Z]*O|--output-doc)/.test(arg))
  if (saves) writes(operands.filter(isRemote).map((url) => basename(url.replace(/[?#].*$/, ""))))
  if (name === "script") writes(operands.filter((each) => !values("c", "command").includes(each)))
  if (name === "split") writes(operands.slice(1))
  const last = operands.at(-1)
  if (last && COPIES_LAST.test([name, ...operands].join(" ")) && !isRemote(last)) writes([last, ...at([last]).filter(isFolder).map(into)])
  return false
}

interface Excluded { name: string; at: number }

/** The files a patch in the line is for */
const patched = (text: string): string[] => [...text.matchAll(/^(?:\+\+\+|---) (?:[ab]\/)?([^\t\n]+)/gm)].map((found) => found[1]!).filter((name) => name !== "/dev/null")

/** What is to be left out is no file it touches */
function withoutPatterns(all: readonly string[]): { args: string[]; excluded: Excluded[] } {
  const args: string[] = [], excluded: Excluded[] = []
  for (let at = 0; at < all.length; at++) {
    const arg = all[at]!, own = /^--(?:exclude|ignore)[\w-]*=(.*)$/s.exec(arg)?.[1], next = /^--(?:exclude|exclude-dir|ignore-pattern)$/.test(arg)
    if (own === undefined && !next) { args.push(arg); continue }
    if (/^--exclude(?:$|=)/.test(arg)) excluded.push({ name: own ?? all[at + 1] ?? "", at })
    if (next) at++
  }
  // What is brought back in makes it depend on the order
  return { args, excluded: all.some((arg) => /^--(?:include|filter)/.test(arg)) ? [] : excluded.filter(({ name }) => /^[\w.-]+$/.test(name)) }
}

/** The name of the file or of a folder it is in */
const named = (excluded: readonly Excluded[]): LeavesOut => (file, folder) => relative(folder, file).split("/").some((part) => excluded.some(({ name }) => name === part))

function pack(name: string, all: readonly string[], { reads, writes, at, leavesOut: leaves }: Hands): void {
  const { args, excluded } = withoutPatterns(all), cut = name === "zip" ? args.indexOf("-x") : -1, used = cut < 0 ? args : args.slice(0, cut)
  // A dash alone is the archive on stdout, and has the place of its name
  const operands = used.filter((arg) => arg === "-" || !arg.startsWith("-"))
  const values = (letter: string, long: string) => valuesOf(used.map((text) => ({ text })), letter, long).map(({ text }) => text)
  if (name === "zip" || name === "7z") {
    const [archive = "", ...rest] = name === "zip" ? operands : operands.slice(1), packs = name === "zip" || /^[aud]$/.test(operands[0] ?? "")
    if (!packs) { reads([archive]); writes(values("o", "").map(into)); return }
    writes([archive].filter((each) => each !== "" && each !== "-"))
    reads(rest)
    if (cut >= 0) leaves((file, folder) => args.slice(cut + 1).includes(relative(folder, file)))
    if (name === "zip" && used.some((arg) => /^-[a-zA-Z]*m/.test(arg))) writes(rest)
    return
  }
  // `tar czf a.tgz src`: the letters may stand without a dash, and the names of their values behind them
  const bundle = args[0] && !args[0].startsWith("-") ? args[0] : "", letters = bundle + args.filter((arg) => /^-[a-zA-Z]/.test(arg)).join("")
  const names = bundle ? operands.slice(1) : operands, archive = bundle.includes("f") ? names.slice(0, 1) : values("f", "file"), dirs = values("C", "directory")
  const rest = names.filter((each) => !archive.includes(each) && !dirs.includes(each)), files = archive.filter((each) => each !== "-")
  if (/[cruA]/.test(letters) || args.some((arg) => /^--(?:cr|ap|up|del|cat|conc)/.test(arg))) {
    // ⚠ GNU tar leaves nothing out of the folders that stand in front of the option
    const inFront = excluded.filter((each) => each.at < all.indexOf(rest[0] ?? ""))
    if (inFront.length > 0) leaves(named(inFront))
    writes(files)
    reads(rest)
    if (dirs.length > 0) reads(rest, at(dirs))
  } else {
    reads(files)
    writes([...dirs, ...values("", "one-top-level")].map(into))
  }
}

/** Of a program that shows files: which. With an option that isn't in the table every word may be one */
function shows(name: string, known: Known, args: readonly string[], hands: Hands): void {
  const read = readOptions(known, args), searches = name === "rg" || (name.endsWith("grep") && args.some((arg) => /^(?:-[a-zA-Z]*[rRd]|--(?:dereference-)?rec|--dir)/.test(arg)))
  const words = typeof read === "string" ? withoutPatterns(args).args.flatMap((arg) => (arg.startsWith("-") ? (arg.includes("=") ? [arg.slice(arg.indexOf("=") + 1)] : []) : [arg])) : read.operands.map((at) => args[at]!)
  // `rg --files` tells names
  if (typeof read !== "string" && read.options.has("files")) return
  const given = typeof read === "string" || ["e", "regexp"].some((each) => read.options.has(each)), files = known.operands === "pattern" && !given ? words.slice(1) : words
  // `cat *` in a folder with folders in it says that they are folders
  if (!searches && name !== "diff") { hands.reads(files.filter((each) => !hands.at([each]).every(isFolder))); return }
  hands.reads([...files, ...(searches && files.length < (given ? 2 : 1) ? ["."] : [])])
  if (!searches) return
  const skips = typeof read === "string" ? () => false : leavesOut(name, read), { excluded } = withoutPatterns(args)
  const folders = typeof read === "string" ? [] : read.options.get("exclude-dir") ?? []
  hands.leavesOut((file, folder) => skips(file, folder) || excluded.some((each) => each.name === basename(file)) || relative(folder, file).split("/").slice(0, -1).some((part) => folders.includes(part)))
}

// ─────────────────────────────────────────── git

/** They print contents whatever their options say, but for a few that ask for less */
const PRINTS = /^(?:diff|show|format-patch|range-diff|archive)$/
/** They do so with an option for it */
const PRINTS_WITH = /^(?:log|reflog|whatchanged|diff-(?:tree|index|files))$/
const PATCH = /^(?:-[a-zA-Z]*[pu][a-zA-Z]*|-[UL].*|-[cm]+|--(?:pat|uni|word-d|color-w|cc$|func|rem|bin|diff-m).*)$/
const NO_PATCH = /^(?:-s|-q|--(?:stat|numstat|shortstat|dirstat|summary|name-only|name-status|no-patch|quiet|check|compact-summary|raw)(?:=.*)?)$/

/** Does this git command print what is in the files it is about? */
export function printsContents(sub: string, args: readonly string[]): boolean {
  const patch = args.some((arg) => PATCH.test(arg))
  if (sub === "status") return args.some((arg) => /^(?:-[a-zA-Z]*v|--verb)/.test(arg))
  if (sub === "cat-file") return !args.some((arg) => /^(?:-[tse]|--batch-check.*)$/.test(arg))
  if (sub === "stash") return patch && /^(?:show|list)$/.test(args[0] ?? "")
  return PRINTS.test(sub) ? patch || !args.some((arg) => NO_PATCH.test(arg)) : PRINTS_WITH.test(sub) && patch
}

function git(args: readonly string[], hands: Hands): void {
  let start = 0, dirs = hands.dirs
  while (args[start]?.startsWith("-")) {
    if (args[start] === "-C" && args[start + 1] !== undefined) dirs = hands.at([args[start + 1]!], dirs)
    start += /^(?:-[Cc]|--(?:git-dir|work-tree|namespace))$/.test(args[start]!) ? 2 : 1
  }
  const sub = args[start] ?? "", rest = args.slice(start + 1), dash = rest.indexOf("--"), known = Object.hasOwn(GIT_LOOKING, sub) ? readOptions(GIT_LOOKING[sub]!, rest) : ""
  const before = typeof known === "string" ? (dash < 0 ? rest : rest.slice(0, dash)).filter((arg) => !arg.startsWith("-")) : known.operands.filter((at) => dash < 0 || at < dash).map((at) => rest[at]!)
  const top = findWorkspaceRoot(hands.home), looks = once(() => gitThatLooks(hands.home))
  /** Asked for once: a rule may be about thousands of files. undefined = no ordinary repository, and then nothing stays out */
  const list = (args: string[]) => once(() => { const out = looks()?.(args); return out === undefined ? undefined : new Set(out.split("\0")) })
  const tracked = list(["ls-files", "-z"]), fresh = list(["ls-files", "--others", "--exclude-standard", "-z"])
  const isIn = (files: Set<string> | undefined, file: string) => files?.has(relative(hands.home, file))
  const untracked: LeavesOut = (file) => isIn(tracked(), file) === false
  const inTree = before.filter((name) => /^[^:]*:(?!\/\/)./.test(name)), words = before.filter((name) => !inTree.includes(name)), paths = specs(dash < 0 ? words : rest.slice(dash + 1))
  const values = (letter: string, long: string) => valuesOf(rest.map((text) => ({ text })), letter, long).map(({ text }) => text)
  const writesInto = (names: readonly string[]) => hands.writes(names.map(into), dirs)
  hands.leavesOut(untracked)

  // `HEAD:src/a.ts` goes by the top of the repository, `HEAD:./a.ts` by the folder
  hands.reads(inTree.map((name) => name.replace(/^(?::[0-3]:|[^:]*:)/, "")), [...dirs, top])
  if (/^(?:blame|annotate|hash-object)$/.test(sub) || rest.includes("--no-index")) hands.reads([...before, ...(dash < 0 ? [] : rest.slice(dash + 1))], dirs)
  else if (printsContents(sub, rest)) {
    hands.reads(rest.flatMap((arg) => /^-L.*:([^:]+)$/.exec(arg)?.[1] ?? []), dirs)
    let limited = dash >= 0 && paths.length > 0
    for (const path of hands.at(paths, dirs)) {
      const folder = isFolder(path)
      limited ||= folder || existsSync(path)
      if (folder) hands.through({ mode: "read", folder: path, leavesOut: untracked }); else hands.reads([path])
    }
    // `HEAD~3` and nothing else is about everything
    if (!limited && (words.length > 0 || inTree.length === 0)) hands.through({ mode: "read", folder: top, leavesOut: untracked })
  }
  if (sub === "grep") {
    hands.reads(dash >= 0 ? paths : paths.length > 1 ? paths.slice(1) : ["."], dirs)
    // Without this option it only opens what git knows
    if (rest.some((arg) => /^--(?:unt|no-i|no-e)/.test(arg))) hands.leavesOut(() => false)
  }

  if (hands.hidden && (/^(?:restore|rm|mv)$/.test(sub) || (sub === "checkout" && dash >= 0))) hands.unclear("write")
  if (sub === "rm" || sub === "mv") hands.writes(paths, dirs)
  // They bring back what git has, so only a file that differs from that changes. With `--staged` alone none does
  const bringsBack = sub === "checkout" || (sub === "restore" && (!rest.some((arg) => /^(?:-[a-zA-Z]*S|--sta)/.test(arg)) || rest.some((arg) => /^(?:-[a-zA-Z]*W|--w)/.test(arg))))
  const from = sub === "restore" ? values("s", "source") : dash >= 0 || sub === "reset" ? words.slice(0, 1) : words.filter((name) => !hands.at([name], dirs).some(existsSync)).slice(0, 1)
  const changed = list(["diff", "--name-only", "--relative", "-z", ...from, "--"]), same: LeavesOut = (file, folder) => untracked(file, folder) || isIn(changed(), file) === false
  if (bringsBack) for (const path of hands.at(paths, dirs)) if (isFolder(path)) hands.through({ mode: "write", folder: path, leavesOut: same }); else hands.writes([path])
  if (sub === "reset" && rest.some((arg) => /^--h/.test(arg))) hands.through({ mode: "write", folder: top, leavesOut: same })
  if (sub === "clean" && !rest.some((arg) => /^(?:-[a-zA-Z]*n|--dry)/.test(arg))) {
    const ignoredToo = rest.some((arg) => /^-[a-zA-Z]*[xX]/.test(arg))
    const stays: LeavesOut = (file) => isIn(tracked(), file) === true || (!ignoredToo && isIn(fresh(), file) === false)
    for (const folder of hands.at(paths.length > 0 ? paths : ["."], dirs)) hands.through({ mode: "write", folder, leavesOut: stays })
  }
  hands.writes(values("", "output"), dirs)
  if (/^(?:archive|bundle)$/.test(sub)) hands.writes([...values("o", ""), ...(before[0] === "create" ? before.slice(1, 2) : [])], dirs)
  if (sub === "format-patch") writesInto(values("o", "output-directory"))
  if (/^(?:apply|am)$/.test(sub)) { writesInto(values("", "directory")); hands.writes(patched(hands.input), dirs) }
  if (sub === "init") writesInto(before.slice(0, 1))
  if (sub === "clone") writesInto(before.length > 1 ? before.slice(-1) : before.map((url) => basename(url, ".git")))
  if (sub === "worktree" && before[0] === "add") writesInto(before.slice(1, 2))
}

/** Paths as git reads them: `:(top)src`, `:/src`, `src/*.ts`, and `:!src` for what stays out */
function specs(names: readonly string[]): string[] {
  return names.flatMap((name) => {
    const [, magic = "", path = name] = /^:(\([^)]*\)|[/!^]*)(.*)$/s.exec(name) ?? []
    if (/[!^]|exclude/.test(magic)) return []
    const wild = path.search(/[*?[]/)
    return [wild < 0 ? path || "." : path.slice(0, path.lastIndexOf("/", wild) + 1) || "."]
  })
}

function once<T>(ask: () => T): () => T {
  let found: { value: T } | undefined
  return () => (found ??= { value: ask() }).value
}
