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
import { basename, dirname, join, relative } from "node:path"
import { NO_PLACE, type GitOfLine } from "../env/git.ts"
import { within } from "../fs/guard.ts"
import { findWorkspaceRoot } from "../fs/workspace.ts"
import { filesBelow, isFolder, leavesOut, nameMatcher } from "./files.ts"
import { GIT_GREP, GIT_LOOKING, LOOKING, readOptions, valuesOf, type Known } from "./options.ts"
import { sedTouches } from "./sed.ts"

export type Mode = "read" | "write"
export type LeavesOut = (file: string, folder: string) => boolean

export interface Through {
  mode: Mode
  folder: string
  leavesOut: LeavesOut
  /** Files that were there once and that it may show all the same. The function's undefined = can't be told */
  gone?(): Iterable<string> | undefined
  /** Git has said which of these files it shows, as things are before the line runs */
  told?: true
}

/** Where shell.ts puts what is found */
export interface Hands {
  /** Folders the command may run in */
  dirs: readonly string[]
  /** The workspace */
  home: string
  /** The files a `find` in the line comes across */
  listed: string[] | undefined
  repo: GitOfLine
  /** `GIT_DIR=x` in front: git looks elsewhere than alfa would */
  settings: boolean
  /** What a here-document gives it to read */
  input: string
  /** Names → files, in the folders of the command or in others */
  at(names: readonly string[], dirs?: readonly string[]): string[]
  reads(names: readonly string[], dirs?: readonly string[]): void
  writes(names: readonly string[], dirs?: readonly string[]): void
  /**
   * Files it writes although its work is to look: `git diff --output=x`, `sed -n 'w x'`. An
   * allow for it was given for looking. undefined = it may, and which one can't be told
   */
  aside(names: readonly string[] | undefined, dirs?: readonly string[]): void
  /** A folder as such, and nothing in it: `chmod 755 src`, `mkdir -p src` */
  itself(names: readonly string[]): void
  /** From now on the first is another name of the second */
  link(name: string, target: string): void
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
const WRITERS: ReadonlySet<string> = new Set(["rm", "rmdir", "unlink", "shred", "touch", "mkdir", "truncate", "tee", "chmod", "chown", "chgrp", "sponge", "patch", "rename", "dos2unix", "unix2dos", "mkfifo", "mknod"])
const COPIERS: ReadonlySet<string> = new Set(["mv", "cp", "ln", "install", "rsync", "scp"])
const EDITORS: ReadonlySet<string> = new Set(["ed", "ex", "vi", "vim", "nvim", "nano", "emacs"])
/** They take whole folders */
const PACKERS: ReadonlySet<string> = new Set(["tar", "gtar", "bsdtar", "zip", "7z"])
/** They put another file in the place of the one they are given */
const COMPRESSORS = /^(?:g(?:un)?zip|(?:un)?xz|b(?:un)?zip2|(?:un)?(?:zstd|lz4|lzma|compress))$/
/** They show what they are given, like the programs in options.ts */
const READERS: ReadonlySet<string> = new Set(["less", "more", "bat", "od", "hexdump", "xxd", "base64", "strings"])
/**
 * They show or change what they are given, as a piece of code says. ★ The code itself is no
 * file: `sed 's/process\.env/x/' a.ts` was refused by a rule about `.env`.
 *
 * `first`: without an option for it, the first word is the code. The letters: `code` has code
 * behind it, `next` another value, `file` a file with code, `rest` keeps what is attached, and
 * among those `i` changes the files in place
 */
interface Coded { first?: true; code: string; next: string; file: string; rest: string; long: RegExp }
const awk: Coded = { first: true, code: "e", next: "FvilW", file: "fE", rest: "dopDL", long: /^--(?:source|assign|field-separator)$/ }
const CODED: Record<string, Coded> = {
  sed: { first: true, code: "e", next: "l", file: "f", rest: "iI", long: /^--(?:expression|line-length)$/ }, awk, gawk: awk, mawk: awk, nawk: awk,
  perl: { code: "eE", next: "I", file: "", rest: "iFCDdmMxV", long: /^$/ }, ruby: { code: "e", next: "rIEC", file: "", rest: "iFKxTW", long: /^--(?:encoding|require)$/ },
}
/** ⚠ Whoever fills in hidden words has to say where in the code they stand, see shell.ts */
export const isCoded = (program: string): boolean => Object.hasOwn(CODED, program)
/** Starts a program or writes a file, by a name or by what a variable holds. `$3 > 100` in a condition doesn't */
const AWK_REACHES = /\bsystem\s*\(|\bprintf?\b[^;}\n]*[>|]|\|&?\s*getline|["\w)]\s*\|/

/** Formatters go through a folder and change the files of their kind */
const PYTHON = /\.(?:pyi?|ipynb)$/, WEB = /\.(?:[cm]?[jt]sx?|json[c5]?|s?css|less|html?|vue|svelte|astro|mdx?|markdown|ya?ml|graphql|gql|hbs)$/i
const FORMATTERS: Record<string, RegExp> = {
  black: PYTHON, isort: PYTHON, ruff: PYTHON, autopep8: PYTHON, yapf: PYTHON, gofmt: /\.go$/, goimports: /\.go$/, gofumpt: /\.go$/, rustfmt: /\.rs$/, shfmt: /\.(?:sh|bash|zsh|bats)$/, "clang-format": /\.(?:c|cc|cpp|cxx|h|hh|hpp|m|mm|java|proto)$/,
  prettier: WEB, eslint: WEB, stylelint: WEB, oxlint: WEB, biome: WEB,
}
const formats = (name: string, args: readonly string[]): boolean =>
  /^(?:black|isort|rustfmt)$/.test(name) ? !args.some((arg) => /^--(?:check|diff)/.test(arg)) : (/^(?:ruff|biome)$/.test(name) && args[0] === "format" && !args.includes("--check")) || args.some((arg) => /^(?:-[wi]|--(?:write|fix|in-?place|apply))/.test(arg))

const OUTPUT = /^--?(?:out|(?:out|output|log|dump|report)-?file|output-document|dump-header|cookie-jar|keyout|dest(?:ination)?)$/i
const OUTPUT_FOLDER = /^--?(?:out-?dir|output-?dir|output-directory|directory-prefix|target-directory|one-top-level|pack-destination|tmpdir)$/i
/** Short ones, by program. `-o` is one for all of them */
const SHORT_OUTPUT: Record<string, string> = { curl: "Dc", wget: "O", pg_dump: "f", pg_dumpall: "f", mysqldump: "r", csplit: "f", "ssh-keygen": "f" }
const SHORT_FOLDER: Record<string, string> = { wget: "P", unzip: "d", mktemp: "p" }
/** The last name is where it goes */
const COPIES_LAST = /^(?:(?:docker|podman|nerdctl|kubectl|oc)(?: container| compose)? cp|(?:aws|gsutil|rclone)(?: s3)? (?:cp|mv|sync|copy|move)|ffmpeg|convert|magick|objcopy)(?= |$)/
/** `-d @file`, `-F f=@file`, `-F 'f=<file'`, `--data-urlencode x@file`, `file:///x` */
const FILE_IN_VALUE = [/(?:^|[=,;]|^-\w)[@<]([^;,]+)/, /^[\w-]+@([^:]+)$/, /^file:\/\/(?:localhost)?(\/.*)$/]
/** Some file in there */
const into = (folder: string): string => join(folder, SOMETHING)
/** These change a folder and not what is in it, unless they are told to */
const SHALLOW = /^(?:mkdir|touch|rmdir|chmod|chown|chgrp)$/
/** `python3 -m json.tool in out`: the module → the words behind it that it writes */
const PYTHON_WRITES: Record<string, (words: string[]) => string[]> = {
  "json.tool": (words) => words.slice(1, 2), venv: (words) => words.map(into), virtualenv: (words) => words.map(into), zipfile: (words) => words.slice(-1).map(into), tarfile: (words) => words.slice(-1).map(into),
}
const isRemote = (name: string): boolean => /^(?:[a-z][\w+.-]*:\/\/|[\w.@-]+:)/i.test(name)
const isPattern = (name: string): boolean => /[*?[]/.test(name)

/** @returns whether its work is with files as such: an approval of it was not given for a secret one */
export function touch(name: string, all: readonly string[], hands: Hands): boolean {
  const { reads, writes, at } = hands, { args, excluded } = withoutPatterns(all)
  const operands = args.flatMap((arg) => (arg.startsWith("-") ? (arg.includes("=") ? [arg.slice(arg.indexOf("=") + 1)] : []) : [arg])).filter(Boolean)
  const known = Object.hasOwn(LOOKING, name) ? LOOKING[name]! : undefined
  const values = (letter: string, long: string) => valuesOf(args.map((text) => ({ text })), letter, long).map(({ text }) => text)

  // Behind a wrapper every ending of the line is looked at, and this one begins with an option
  if (name.startsWith("-")) return false
  if (COPIERS.has(name)) { copy(name, args, operands, excluded, depends(all), hands); return true }
  if (WRITERS.has(name)) {
    const only = SHALLOW.test(name) && !args.some((arg) => /^(?:-[a-zA-Z]*R|--rec)/.test(arg)) ? at(operands).filter(isFolder) : []
    // `mkdir -p src` changes nothing where there is one
    if (!/^(?:mkdir|touch)$/.test(name)) hands.itself(only)
    writes(at(operands).filter((path) => !only.includes(path)))
    if (name === "patch") writes(patched(hands.input))
    return true
  }
  if (EDITORS.has(name)) { reads(operands); writes(operands); return true }
  if (READERS.has(name)) {
    reads(operands.map((each) => (name === "strings" ? each.replace(/^@/, "") : each)))
    if (name === "xxd") hands.aside(args.filter((arg) => arg === "-" || !arg.startsWith("-")).slice(1))
    return true
  }
  if (isCoded(name)) { runsCode(name, args, hands); return true }
  if (COMPRESSORS.test(name)) {
    reads(operands)
    if (!args.some((arg) => /^(?:-[\da-zA-Z]*[ctl]|--(?:stdout|to-stdout|test|list))/.test(arg))) writes([...operands.flatMap((each) => [each, each.replace(/\.(?:gz|xz|bz2|zst|lz4|lzma|Z)$/, "")]), ...values("o", "output")])
    return true
  }
  if (PACKERS.has(name)) { pack(name === "zip" || name === "7z" ? name : "tar", all, hands); return true }
  if (name === "dd") {
    reads(args.filter((arg) => arg.startsWith("if=")).map((arg) => arg.slice(3)))
    writes(args.filter((arg) => arg.startsWith("of=")).map((arg) => arg.slice(3)))
    return true
  }
  if (name === "find") {
    // A hidden word may be `-delete`, unless it is what a condition is about
    if (args.some((arg, place) => arg === SOMETHING && place > 0 && !/^-(?:i?(?:name|path)|type|size|[acm](?:time|min)|newer\w*|m(?:ax|in)depth)$/.test(args[place - 1]!))) hands.unclear("write")
    // Of folders only the empty ones go
    if (args.includes("-delete")) { if (hands.listed) writes(hands.listed.filter((path) => !isFolder(path))); else hands.unclear("write") }
    hands.aside(args.flatMap((arg, place) => (/^-(?:fprint[0f]?|fls)$/.test(arg) ? [args[place + 1] ?? ""] : [])))
    return true
  }
  if (name === "git") { git(all, hands); return true }
  // A list of names or dates: what stands in there comes back in the complaints about it
  const lists = [...values("", "files0-from"), ...(/^(?:date|file)$/.test(name) ? values("f", name === "date" ? "file" : "files-from") : [])]
  if (lists.length > 0) reads(lists)
  if (known) {
    if (known.operands === "files" || known.operands === "pattern") shows(name, known, all, hands)
    if (/^(?:sort|tree)$/.test(name)) hands.aside(values("o", "output"))
    if (name === "uniq") { reads(operands.slice(0, 1)); hands.aside(operands.slice(1)) }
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
  writes([...values("o", "output"), ...after(OUTPUT), ...short(SHORT_OUTPUT[name]), ...(name === "curl" ? after(/^--(?:trace(?:-ascii)?|stderr|etag-save|hsts|alt-svc)$/) : [])])
  writes([...after(OUTPUT_FOLDER), ...short(SHORT_FOLDER[name]), ...(name === "mktemp" ? operands.slice(0, 1).map((each) => each.slice(0, each.lastIndexOf("/") + 1)).filter(Boolean) : [])].map(into))
  const module = /^(?:python3?|pypy3?)$/.test(name) ? args.indexOf("-m") : -1
  if (module >= 0 && Object.hasOwn(PYTHON_WRITES, args[module + 1] ?? "")) writes(PYTHON_WRITES[args[module + 1]!]!(args.slice(module + 2).filter((arg) => !arg.startsWith("-"))))
  if (/^(?:npm|pnpm|yarn|bun)$/.test(name)) {
    if (/^(?:init|create|innit)$/.test(operands[0] ?? "")) writes(["package.json"])
    if (operands[0] === "pack" && !args.some((arg) => arg.startsWith("--pack-dest"))) writes([into(".")])
  }
  if (name === "unzip" && !args.some((arg) => /^-[a-zA-Z]*[lptvZ]/.test(arg))) unpacks(operands.filter((each) => !short("d").includes(each)).slice(1), short("d"), hands)
  // `curl -O` and wget take the name from the address
  const saves = name === "curl" ? args.some((arg) => /^(?:-[a-zA-Z]*O|--remote-name)/.test(arg)) : name === "wget" && !args.some((arg) => /^(?:-[a-zA-Z]*O|--output-doc)/.test(arg))
  if (saves) writes(operands.filter(isRemote).map((url) => basename(url.replace(/[?#].*$/, ""))))
  if (name === "script") writes(operands.filter((each) => !values("c", "command").includes(each)))
  if (name === "split") writes(operands.slice(1))
  const last = operands.at(-1)
  if (last && COPIES_LAST.test([name, ...operands].join(" ")) && !isRemote(last)) writes([last, ...at([last]).filter(isFolder).map(into)])
  return false
}

/** What `mv`, `cp`, `ln` and the like take, and where it goes */
function copy(name: string, args: readonly string[], operands: readonly string[], excluded: readonly Excluded[], unsure: boolean, hands: Hands): void {
  const { writes, at } = hands, stays = named(excluded), has = (letter: string, long: string) => args.some((arg) => (/^-[a-zA-Z]/.test(arg) && arg.includes(letter)) || (arg.length > 4 && long.startsWith(arg)))
  // `rsync -t` keeps the times. `ln x` makes a link of that name in here
  const target = name === "rsync" || name === "scp" ? [] : name === "ln" && operands.length === 1 ? ["."] : valuesOf(args.map((text) => ({ text })), "t", "target-directory").map(({ text }) => text)
  const from = target[0] === "." && operands.length === 1 ? operands : target.length > 0 ? operands.filter((each) => !target.includes(each)) : operands.slice(0, -1)
  const symbolic = has("s", "--symbolic-link") && (name === "ln" || name === "cp")
  readsAll(from, unsure, stays, hands)
  if (excluded.length > 0) hands.leavesOut(stays)
  // Two names of one file: whatever is written to the new one later changes the old one
  if (name === "mv" || (name === "ln" && !symbolic) || (name === "cp" && has("l", "--link"))) writes(from)
  if (from.includes(SOMETHING)) hands.unclear("write")
  const links: Array<[name: string, target: string]> = []
  for (const path of at(target.length > 0 ? target : operands.slice(-1))) {
    if (name === "rsync" && args.some((arg) => arg.startsWith("--del"))) writes([path])
    if (from.length === 0) { writes([path]); continue }
    const whole = target.length === 0 && !isFolder(path) && from.length === 1
    if (whole) writes([path])
    // Into a folder: what changes is the file of the same name in there, and `new/.` stands for all it has
    for (const each of from) for (const source of at([each])) {
      const goal = whole || /(?:^|\/)\.$/.test(each) || (name === "rsync" && each.endsWith("/")) ? path : join(path, basename(source))
      if (symbolic) for (const base of [dirname(goal), ...hands.dirs]) for (const real of at([each], [base])) links.push([goal, real])
      if (whole) continue
      const inside = isFolder(source) ? (filesBelow(source)?.files ?? [source]).filter((file) => !stays(file, source)) : []
      writes(inside.length > 0 ? inside.map((file) => join(goal, relative(source, file))) : [goal])
    }
  }
  for (const [link, to] of links) hands.link(link, to)
}

/** sed, awk, perl, ruby: the files are what is neither code nor the value of an option */
function runsCode(name: string, args: readonly string[], hands: Hands): void {
  const { first, code: takesCode, next, file, rest, long } = CODED[name]!, code: string[] = [], files: string[] = [], words: string[] = []
  let given = false, inPlace = false
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!
    if (arg === "--") { words.push(...args.slice(at + 1)); break }
    if (arg.startsWith("--")) {
      const [option = "", ...own] = arg.split("="), isCode = /^--(?:expr|sour)/.test(option), isFile = /^--fi(?:le)?$|^--exec$/.test(option), value = own.length > 0 ? own.join("=") : isCode || isFile || long.test(option) ? args[++at] ?? "" : ""
      if (isCode) code.push(value)
      else if (!long.test(option)) files.push(value)
      given ||= isCode || isFile
      inPlace ||= option.startsWith("--in-p")
      continue
    }
    if (!/^-./.test(arg)) { words.push(arg); continue }
    for (let letter = 1; letter < arg.length; letter++) {
      const each = arg[letter]!
      if (rest.includes(each)) { inPlace ||= /^[iI]$/.test(each); break }
      if (!(takesCode + next + file).includes(each)) continue
      const value = arg.slice(letter + 1) || (args[++at] ?? "")
      if (takesCode.includes(each)) code.push(value)
      if (file.includes(each)) files.push(value)
      given ||= !next.includes(each)
      // `gawk -i inplace`
      inPlace ||= first === true && value === "inplace"
      break
    }
  }
  // `sed -i '' s/a/b/ x` and `sed -i .bak s/a/b/ x`, as macOS wants it
  if (name === "sed" && args.some((arg) => /^-[a-zA-Z]*[iI]$/.test(arg)) && (words[0] === "" || (words.length > 2 && /^\.\w+$/.test(words[0]!)))) words.shift()
  if (first && !given) code.push(...words.splice(0, 1))
  files.push(...words.filter((word) => CODED[name] !== awk || !/^[A-Za-z_]\w*=/.test(word)))
  const names = files.filter(Boolean)
  if (inPlace) hands.writes(names)
  else hands.reads(names)
  if (name === "sed") {
    const found = sedTouches(code.join("\n"))
    hands.reads(found.reads)
    hands.aside(found.writes.filter((path) => !/^\/dev\/std(?:out|err)$/.test(path)))
    if (!found.known || files.length > names.length || given && code.length === 0) hands.aside(undefined)
  } else if (first) {
    hands.reads(code.flatMap((text) => [...text.matchAll(/<\s*"([^"]+)"/g)].map((found) => found[1]!)))
    hands.aside(code.flatMap((text) => [...text.matchAll(/>\s*"([^"]+)"/g)].map((found) => found[1]!)))
    if (code.some((text) => AWK_REACHES.test(text)) || code.length === 0) hands.aside(undefined)
  }
}

/** Members of an archive that come out of it, into these folders or into the one it runs in */
function unpacks(members: readonly string[], folders: readonly string[], { writes, at }: Hands): void {
  const dirs = folders.length > 0 ? at(folders) : undefined
  writes([into(".")], dirs)
  writes(members.map((each) => { const wild = each.search(/[*?[]/); return wild < 0 ? each : into(each.slice(0, each.lastIndexOf("/", wild) + 1)) }), dirs)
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
  return { args, excluded: all.some((arg) => /^--(?:include|filter)/.test(arg)) ? [] : excluded.filter(({ name }) => PLAIN_GLOB.test(name)) }
}
/** ⚠ No brackets: from one on nameMatcher() says yes to everything, which here would leave too much out */
const PLAIN_GLOB = /^[\w.*?-]+$/
/** What is left out stands in a file, or depends on the order: a folder it goes through is a question then */
const depends = (args: readonly string[]): boolean => args.some((arg) => /^--(?:exclude-from|exclude-vcs-ignores|files-from|include|filter)/.test(arg))

/** The name of the file or of a folder it is in */
function named(excluded: readonly Excluded[]): LeavesOut {
  const names = excluded.map(({ name }) => nameMatcher(name))
  return (file, folder) => relative(folder, file).split("/").some((part) => names.some((name) => name.test(part)))
}

/** @param unsure Some of the files in folders may stay out */
function readsAll(names: readonly string[], unsure: boolean, stays: LeavesOut, { reads, at, through }: Hands): void {
  if (!unsure) { reads(names); return }
  for (const path of at(names)) if (isFolder(path)) through({ mode: "read", folder: path, leavesOut: stays }); else reads([path])
}

function pack(name: string, all: readonly string[], hands: Hands): void {
  const { reads, writes, at, leavesOut: leaves } = hands, { args, excluded } = withoutPatterns(all), cut = name === "zip" ? args.indexOf("-x") : -1, used = cut < 0 ? args : args.slice(0, cut)
  // A dash alone is the archive on stdout, and has the place of its name
  const operands = used.filter((arg) => arg === "-" || (arg !== "" && !arg.startsWith("-")))
  const values = (letter: string, long: string) => valuesOf(used.map((text) => ({ text })), letter, long).map(({ text }) => text)
  if (name === "zip" || name === "7z") {
    const [archive = "", ...rest] = name === "zip" ? operands : operands.slice(1), packs = name === "zip" || /^[aud]$/.test(operands[0] ?? "")
    if (!packs) { reads([archive]); if (/^[xe]$/.test(operands[0] ?? "")) unpacks(rest, values("o", ""), hands); return }
    writes([archive].filter((each) => each !== "" && each !== "-"))
    reads(rest)
    if (cut >= 0) {
      // Compared with the whole name in the archive, and a `*` goes over folders in it
      const out = args.slice(cut + 1).filter((each) => /^[\w.*?/-]+$/.test(each)).map((each) => nameMatcher(each))
      leaves((file) => hands.dirs.every((dir) => out.some((each) => each.test(relative(dir, file)))))
    }
    if (name === "zip" && used.some((arg) => /^-[a-zA-Z]*m/.test(arg))) writes(rest)
    return
  }
  // `tar czf a.tgz src`: the letters may stand without a dash, and the names of their values behind them
  const bundle = args[0] && !args[0].startsWith("-") ? args[0] : "", letters = bundle + args.filter((arg) => /^-[a-zA-Z]/.test(arg)).join("")
  const names = bundle ? operands.slice(1) : operands, archive = bundle.includes("f") ? names.slice(0, 1) : values("f", "file"), dirs = values("C", "directory")
  const rest = names.filter((each) => !archive.includes(each) && !dirs.includes(each)), files = archive.filter((each) => each !== "-")
  if (/[cruA]/.test(letters) || args.some((arg) => /^--(?:cr|ap|up|del|cat|conc)/.test(arg))) {
    // ⚠ GNU tar leaves nothing out of the folders that stand in front of the option
    const inFront = excluded.filter((each) => each.at < all.indexOf(rest[0] ?? "")), unsure = depends(all) || letters.includes("X")
    if (inFront.length > 0) leaves(named(inFront))
    writes(files)
    readsAll(rest, unsure, named(inFront), hands)
    if (dirs.length > 0) reads(rest, at(dirs))
  } else {
    reads(files)
    if ((/x/.test(letters) || args.some((arg) => /^--(?:ex|get)/.test(arg))) && !/O/.test(letters) && !args.some((arg) => /^--to-/.test(arg))) unpacks(rest, [...dirs, ...values("", "one-top-level")], hands)
  }
}

/** Of a program that shows files: which. With an option that isn't in the table every word may be one */
function shows(name: string, known: Known, args: readonly string[], hands: Hands): void {
  const read = readOptions(known, args), searches = name === "rg" || (name.endsWith("grep") && args.some((arg) => /^(?:-[a-zA-Z]*[rRd]|--(?:dereference-)?rec|--dir)/.test(arg)))
  const words = (typeof read === "string" ? withoutPatterns(args).args.flatMap((arg) => (arg.startsWith("-") ? (arg.includes("=") ? [arg.slice(arg.indexOf("=") + 1)] : []) : [arg])) : read.operands.map((at) => args[at]!))
  // `rg --files` tells names
  if (typeof read !== "string" && read.options.has("files")) return
  const given = typeof read === "string" || ["e", "regexp"].some((each) => read.options.has(each)), files = (known.operands === "pattern" && !given ? words.slice(1) : words).filter(Boolean)
  // `cat *` in a folder with folders in it says that they are folders
  if (!searches && name !== "diff") { hands.reads(files.filter((each) => !hands.at([each]).every(isFolder))); return }
  hands.reads([...files, ...(searches && files.length < (given ? 2 : 1) ? ["."] : [])])
  if (!searches) return
  const values = (...names: string[]) => (typeof read === "string" ? [] : names.flatMap((each) => read.options.get(each) ?? []))
  const skips = typeof read === "string" ? () => false : leavesOut(name, read), folders = values("exclude-dir").filter((each) => PLAIN_GLOB.test(each)).map(nameMatcher)
  // `rg -g '!.env'`, if nothing else is wanted: a later one may bring it back
  const globs = values("g", "glob"), unwanted = globs.every((glob) => glob.startsWith("!")) ? globs.map((glob) => glob.replace(/^!(?:\*\*\/)?/, "")).filter((each) => PLAIN_GLOB.test(each)) : []
  const excluded = [...withoutPatterns(args).excluded.map((each) => each.name), ...unwanted].map(nameMatcher)
  hands.leavesOut((file, folder) => skips(file, folder) || excluded.some((each) => each.test(basename(file))) || relative(folder, file).split("/").slice(0, -1).some((part) => folders.some((each) => each.test(part))))
}

// ─────────────────────────────────────────── git

/** They print contents whatever their options say, but for a few that ask for less */
const PRINTS = /^(?:diff|show|format-patch|range-diff|archive|difftool|fast-export)$/
/** They do so with an option for it */
const PRINTS_WITH = /^(?:log|reflog|whatchanged|diff-(?:tree|index|files))$/
const PIECEWISE = /^(?:add|checkout|commit|reset|restore|stash)$/
const PATCH = /^(?:-[a-zA-Z]*[pu][a-zA-Z]*|-[UL].*|-[cm]+|--(?:pat|uni|word-d|color-w|cc$|func|rem|bin|diff-m|check).*)$/
const NO_PATCH = /^(?:-s|-q|--(?:stat|numstat|shortstat|dirstat|summary|name-only|name-status|no-patch|quiet|compact-summary|raw)(?:=.*)?)$/

/** Does this git command print what is in the files it is about? */
export function printsContents(sub: string, args: readonly string[]): boolean {
  const patch = args.some((arg) => PATCH.test(arg))
  if (sub === "status" || (sub === "commit" && args.some((arg) => /^--dry/.test(arg)))) return args.some((arg) => /^(?:-[a-zA-Z]*v|--verb)/.test(arg))
  if (sub === "cat-file") return !args.some((arg) => /^(?:-[tse]|--batch-check.*)$/.test(arg))
  if (sub === "stash" && /^(?:show|list)$/.test(args[0] ?? "")) return patch
  // Piece by piece, and each is shown before the question about it
  if (PIECEWISE.test(sub)) return args.some((arg) => /^(?:-[aiuvqSW]*p|--patch)$/.test(arg) || (sub === "add" && /^(?:-i|--interactive)$/.test(arg)))
  return PRINTS.test(sub) ? patch || !args.some((arg) => NO_PATCH.test(arg)) : PRINTS_WITH.test(sub) && patch
}

function git(args: readonly string[], hands: Hands): void {
  let start = 0, dirs = hands.dirs
  while (args[start]?.startsWith("-")) {
    if (args[start] === "-C" && args[start + 1] !== undefined) dirs = hands.at([args[start + 1]!], dirs)
    start += /^(?:-[Cc]|--(?:git-dir|work-tree|namespace))$/.test(args[start]!) ? 2 : 1
  }
  // The first two change the exit code and what is printed, and not which files it is about
  const sub = args[start] ?? "", rest = args.slice(start + 1).filter((arg, at, all) => !/^--(?:exit-code|check)$/.test(arg) || all.lastIndexOf("--", at) >= 0), dash = rest.indexOf("--"), table = sub === "grep" ? GIT_GREP : Object.hasOwn(GIT_LOOKING, sub) ? GIT_LOOKING[sub] : undefined
  const known = table ? readOptions(table, rest) : ""
  const before = (typeof known === "string" ? (dash < 0 ? rest : rest.slice(0, dash)).filter((arg) => !arg.startsWith("-")) : known.operands.filter((at) => dash < 0 || at < dash).map((at) => rest[at]!)).filter(Boolean)
  const top = findWorkspaceRoot(hands.home)
  /** undefined = no ordinary repository, and then nothing stays out */
  const list = (...args: string[]) => once(() => hands.repo.names(hands.home, args))
  const tracked = list("ls-files", "-z"), fresh = list("ls-files", "--others", "--exclude-standard", "-z")
  /** What isn't there any more, and still stands in older commits */
  const deleted = list("log", "--all", "--no-renames", "--diff-filter=D", "--name-only", "--format=", "-z"), gone = () => { const names = deleted(); return names && [...names].map((name) => join(top, name)) }
  const isIn = (files: Set<string> | undefined, file: string) => files?.has(relative(hands.home, file))
  // `HEAD:src/a.ts` goes by the top of the repository, `HEAD:./a.ts` by the folder. In `HEAD^{/a:b}` and `:/a` there is no file
  const inTree = before.filter((name) => /^[^:]*:(?!\/\/)./.test(name.replaceAll(/\{[^{}]*\}/g, "")) && !name.startsWith(":/")), words = before.filter((name) => !inTree.includes(name))
  hands.reads(inTree.flatMap((name) => [...name.matchAll(/:/g)].map(({ index }) => name.slice(index + 1))).filter(Boolean), [...dirs, top])
  const behind = dash < 0 ? undefined : specs(rest.slice(dash + 1), dirs, top, hands), { places, out } = behind ?? specs(words, dirs, top, hands)
  const isOut = (file: string) => out.some((each) => within(file, each)), untracked: LeavesOut = (file) => isOut(file) || isIn(tracked(), file) === false
  const values = (letter: string, long: string) => valuesOf(rest.map((text) => ({ text })), letter, long).map(({ text }) => text)
  const writesInto = (names: readonly string[]) => hands.writes(names.map(into), dirs)
  hands.leavesOut(untracked)

  if (/^(?:blame|annotate|hash-object|merge-file|interpret-trailers)$/.test(sub) || rest.includes("--no-index")) hands.reads([...before, ...(dash < 0 ? [] : rest.slice(dash + 1))], dirs)
  else if (printsContents(sub, args.slice(start + 1))) {
    hands.reads(rest.flatMap((arg) => /^-L.*:([^:]+)$/.exec(arg)?.[1] ?? []), dirs)
    // ★ Git knows better than any reading of the line, if it is one that may be asked with
    const usual = !hands.settings && args.slice(0, start).every((arg, at) => /^(?:-C|-P|--no-pager)$/.test(arg) || args[at - 1] === "-C")
    const shown = typeof known === "string" || hands.hidden || !usual || dirs.length !== 1 ? "" : hands.repo.patch(dirs[0]!, sub, rest, known.operands)
    const told = Array.isArray(shown) ? { told: true as const } : {}
    if (Array.isArray(shown)) hands.reads(shown)
    if (shown !== undefined) {
      let limited = behind !== undefined && places.length > 0 && !behind.others
      for (const path of places) {
        const folder = isFolder(path)
        limited ||= !behind?.others && (folder || existsSync(path))
        if (folder) hands.through({ mode: "read", folder: path, leavesOut: untracked, gone, ...told }); else hands.reads([path])
      }
      // `HEAD~3` and nothing else is about everything, and so is `git diff HEAD:src`
      if (shown === NO_PLACE || (!limited && (words.length > 0 || inTree.length === 0))) hands.through({ mode: "read", folder: top, leavesOut: untracked, gone, ...told })
    }
  }
  if (sub === "grep") {
    const given = typeof known === "string" ? rest.some((arg) => /^(?:-[a-zA-Z]*e|--reg)/.test(arg)) : known.options.has("e"), more = given ? before : before.slice(1)
    // In front of `--` a word that is no file is a commit, and then it is about the files in that one
    const isFile = (name: string) => /[*?[]|^:/.test(name) || hands.at([name], dirs).some(existsSync), commits = more.filter((name) => name !== SOMETHING && (dash >= 0 || !isFile(name)))
    const where = dash >= 0 ? behind! : specs(more.filter((name) => name !== SOMETHING && isFile(name)), dirs, top, hands)
    if (more.includes(SOMETHING)) hands.unclear("read")
    // Without one of these it only opens what git knows
    const all = rest.some((arg) => /^--(?:unt|no-i|no-e)/.test(arg)), stays: LeavesOut = (file, folder) => where.out.some((each) => within(file, each)) || (!all && untracked(file, folder))
    const folders = where.places.length > 0 ? where.places : more.includes(SOMETHING) ? [] : hands.at(["."], dirs)
    hands.reads(folders)
    hands.leavesOut(stays)
    if (commits.length > 0) for (const folder of folders) hands.through({ mode: "read", folder, leavesOut: stays, gone })
  }
  if (sub === "checkout-index" && rest.some((arg) => /^(?:-p$|--(?:stdout|temp))/.test(arg))) hands.reads(places)

  if (hands.hidden && (/^(?:restore|rm|mv)$/.test(sub) || (sub === "checkout" && dash >= 0))) hands.unclear("write")
  if (sub === "rm" || sub === "mv") hands.writes(places)
  // They bring back what git has, so only a file that differs from that changes. With `--staged` alone none does
  const bringsBack = sub === "checkout" || (sub === "restore" && (!rest.some((arg) => /^(?:-[a-zA-Z]*S|--sta)/.test(arg)) || rest.some((arg) => /^(?:-[a-zA-Z]*W|--w)/.test(arg))))
  const from = sub === "restore" ? values("s", "source") : dash >= 0 || sub === "reset" ? words.slice(0, 1) : words.filter((name) => !hands.at([name], dirs).some(existsSync)).slice(0, 1)
  const changed = list("diff", "--name-only", "--relative", "-z", ...from, "--"), same: LeavesOut = (file, folder) => untracked(file, folder) || isIn(changed(), file) === false
  if (bringsBack) for (const path of places) if (isFolder(path)) hands.through({ mode: "write", folder: path, leavesOut: same }); else hands.writes([path])
  if (sub === "reset" && rest.some((arg) => /^--h/.test(arg))) hands.through({ mode: "write", folder: top, leavesOut: same })
  if (sub === "clean" && !rest.some((arg) => /^(?:-[a-zA-Z]*n|--dry)/.test(arg))) {
    const ignoredToo = rest.some((arg) => /^-[a-zA-Z]*[xX]/.test(arg))
    const stays: LeavesOut = (file) => isOut(file) || isIn(tracked(), file) === true || (!ignoredToo && isIn(fresh(), file) === false)
    for (const folder of places.length > 0 ? places : hands.at(["."], dirs)) hands.through({ mode: "write", folder, leavesOut: stays })
  }
  // An option of those that look; the others have it for their own work
  hands.aside(values("", "output"), dirs)
  if (/^(?:archive|bundle)$/.test(sub)) hands.writes([...values("o", ""), ...(before[0] === "create" ? before.slice(1, 2) : [])], dirs)
  if (sub === "format-patch") writesInto(values("o", "output-directory"))
  if (/^(?:apply|am)$/.test(sub)) { writesInto(values("", "directory")); hands.writes(patched(hands.input), dirs) }
  if (sub === "init") writesInto(words.length > 0 ? words.slice(0, 1) : ["."])
  if (sub === "clone") writesInto(before.length > 1 ? before.slice(-1) : before.map((url) => basename(url, ".git")))
  if (sub === "worktree" && before[0] === "add") writesInto(before.slice(1, 2))
  if (sub === "checkout-index") hands.writes(values("", "prefix").map((front) => `${front}${SOMETHING}`), dirs)
  if (sub === "config") { const files = values("f", "file"); if (rest.some((arg) => /^(?:-l|--(?:get|list).*|get|list)$/.test(arg))) hands.reads(files, dirs); else hands.writes(files, dirs) }
}

interface Specs {
  places: string[]
  /** What stays out: `:!src` */
  out: string[]
  /** Nothing but that, so it is about all others */
  others: boolean
}

/** Paths as git reads them: `:(top)src`, `:/src`, `src/*.ts`, and `:!src` for what stays out */
function specs(names: readonly string[], dirs: readonly string[], top: string, { at }: Hands): Specs {
  const found: Specs = { places: [], out: [], others: false }
  for (const name of names) {
    const [, magic = "", path = name] = /^:(\([^)]*\)|[/!^]*)(.*)$/s.exec(name) ?? [], from = /\/|top/.test(magic) ? [top] : dirs, wild = path.search(/[*?[]/)
    if (/[!^]|exclude/.test(magic)) { if (wild < 0 && !/glob|icase|attr/.test(magic)) found.out.push(...at([path || "."], from)) }
    else found.places.push(...at([wild < 0 ? path || "." : path.slice(0, path.lastIndexOf("/", wild) + 1) || "."], from))
  }
  if (found.places.length === 0 && names.length > 0) { found.others = true; found.places.push(...at(["."], dirs)) }
  return found
}

function once<T>(ask: () => T): () => T {
  let found: { value: T } | undefined
  return () => (found ??= { value: ask() }).value
}
