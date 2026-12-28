/**
 * What a shell command runs, reads and writes, as far as its text tells: for the user's rules
 * about commands and files, for what an approval covers, and for the warnings of auto mode.
 *
 * ★ These questions want everything that is possible: a file that may be meant counts, a name
 *   that can't be told is said to be so (`unclear`), and whoever asks then looks at it. Whether
 *   a line may run without a review is the opposite question, and quiet.ts answers it alone.
 */
import { homedir } from "node:os"
import { basename, isAbsolute, join, relative, resolve } from "node:path"
import { gitThatLooks } from "../env/git.ts"
import { canonicalPath, within } from "../fs/guard.ts"
import { baseName, harmlessRedirect, isPlain, plainCommand, scan, type ScanResult } from "../tool/bash/scan.ts"
import type { Part, Redirect, ShellCommand, Word } from "../tool/bash/parse.ts"
import type { AskInput } from "../tool/types.ts"
import { expand, filesBelow, follow, isFolder, leavesOut, MANY, nameMatcher, ofTheSystem } from "./files.ts"
import { FROM_STDIN, inside } from "./inside.ts"
import { LOOKING, readOptions, type Known } from "./options.ts"
import { judge, type Harmless } from "./quiet.ts"

export interface CommandView {
  command: ShellCommand
  /** It needs no review of its own, see quiet.ts */
  harmless: Harmless | undefined
  /** Files whose contents it shows, at their real place. Folders if it goes through all of them */
  reads: string[]
  /** Which of the files below a folder it searches it leaves out for certain */
  leavesOut?: (file: string, folder: string) => boolean
  /** Files it writes, moves or deletes */
  writes: string[]
  /** Those among them that a redirect writes; undefined = can't be told */
  redirected: Array<string | undefined>
  /** It reads or writes something whose name can't be told from the text */
  unclear: { read: boolean; write: boolean }
  /** It gives a shell a text that can't be read */
  unread: boolean
  /** Its work is with files as such, like that of cp, tar and git. An approval of it was not given for a secret one */
  files: boolean
  /** It may run outside the workspace, or on something there. An approval given here doesn't count for that */
  away: boolean
}

export interface ShellView {
  text: string
  /** False = PowerShell or cmd: the text says nothing to this reader */
  posix: boolean
  scan: ScanResult
  commands: CommandView[]
  /** The line as a whole may run without a review: it only looks, or only that and edits */
  harmless: Harmless | undefined
  /** If not: why, for the model */
  why?: string
  /** Files outside the workspace whose contents a harmless line shows; system files left out */
  outside: string[]
  /** Secret files a search through a folder would come across */
  secrets: string[]
}

const views = new WeakMap<AskInput, { root: string; view: ShellView | undefined }>()

/** Read once per request; undefined when it carries no command */
export function shellView(input: AskInput, root: string): ShellView | undefined {
  // The tool runs the line by the same reading that it was let through with
  if (input.shell) return input.shell
  let known = views.get(input)
  if (known?.root !== root) {
    const metadata = input.metadata ?? {}
    // The project check passes its command as the only pattern, without metadata.command
    const text = typeof metadata["command"] === "string" ? metadata["command"] : input.patterns.length === 1 ? input.patterns[0] : undefined
    const workdir = typeof metadata["workdir"] === "string" ? metadata["workdir"] : root
    known = { root, view: text?.trim() ? readShell(text, workdir, root, metadata["shellPosix"] !== false) : undefined }
    views.set(input, known)
  }
  return known.view
}

/** ★ Never throws: a command that can't be read is one that somebody looks at, not one that fails */
export function readShell(text: string, workdir: string, root: string, posix = true): ShellView {
  const line = scan(text), judged = judge(text, workdir, root), place = new Place(workdir, root, line)
  const commands = line.commands.map((command) => place.look(command))
  // Two readers that don't find the same commands: one of them is wrong
  const agreed = posix && line.complete && judged.commands.length === commands.length
  if (agreed) commands.forEach((each, at) => { each.harmless = judged.commands[at] })
  return {
    text, posix, scan: line, commands, harmless: agreed ? judged.line : undefined,
    ...(judged.why ? { why: judged.why } : {}), outside: judged.outside, secrets: judged.secrets,
  }
}

/** Commands that change the files they are given; mv, cp and the like are in `files` below */
const WRITERS: ReadonlySet<string> = new Set(["rm", "rmdir", "unlink", "shred", "touch", "mkdir", "truncate", "tee", "chmod", "chown", "chgrp", "sponge", "patch"])
const COPIERS: ReadonlySet<string> = new Set(["mv", "cp", "ln", "install", "rsync", "scp"])
const EDITORS: ReadonlySet<string> = new Set(["ed", "ex", "vi", "vim", "nvim", "nano", "emacs"])
/** They take whole folders */
const PACKERS: ReadonlySet<string> = new Set(["tar", "bsdtar", "zip", "7z"])
/** They show what they are given, like the programs in options.ts */
const READERS: ReadonlySet<string> = new Set(["awk", "gawk", "mawk", "nawk", "less", "more", "bat", "od", "hexdump", "xxd", "base64", "strings", "sed", "perl"])
/** `X=…` behind them is an assignment too */
const DECLARE: ReadonlySet<string> = new Set(["export", "declare", "typeset", "local", "readonly"])
/** They give variables values that stand nowhere in the line */
const FILLS: ReadonlySet<string> = new Set(["read", "mapfile", "readarray", "getopts", "eval", "source", ".", "set"])
const DIRS_LIMIT = 8

class Place {
  private readonly home: string
  /** Folders the command may be in. `cd a; ls` runs in both, because cd can fail. undefined = anywhere */
  private dirs: string[] | undefined
  /** What each variable of the line can be, all of its values together; undefined = can't be told */
  private readonly variables = new Map<string, string[] | undefined>()
  /** What the last command was a `find` for */
  private found: string[] | undefined
  /** What stands for `{}`, and for the names xargs gets */
  private listed: string[] | undefined

  constructor(workdir: string, private readonly root: string, private readonly line: ScanResult) {
    this.home = canonicalPath(root)
    this.dirs = [workdir]
  }

  look(command: ShellCommand, depth = 0): CommandView {
    const away = !this.dirs?.every((dir) => within(canonicalPath(dir), this.home)) || command.words.slice(1).some((word) => this.elsewhere(word))
    const view: CommandView = { command, harmless: undefined, reads: [], writes: [], redirected: [], unclear: { read: false, write: false }, unread: false, files: false, away }
    for (const redirect of command.redirects) this.redirect(redirect, view)
    const [name, ...rest] = plainCommand(command).words, { words, scripts, unread } = inside(command, depth)
    view.unread = unread
    const search = words.find((each) => baseName(each[0]?.text ?? "") === "find")
    this.listed = search ? this.finds(search) : command.piped ? this.found : undefined
    for (const each of words) this.files(each, view)
    // A shell of its own: where it goes is over with it
    const { dirs } = this
    for (const each of scripts) {
      const inner = this.look(each, depth + 1)
      view.reads.push(...inner.reads)
      view.writes.push(...inner.writes)
      view.unread ||= inner.unread
      view.unclear = { read: view.unclear.read || inner.unclear.read, write: view.unclear.write || inner.unclear.write }
    }
    this.dirs = dirs
    this.found = search ? this.finds(search) : undefined
    if (name?.text === "cd") this.changeDirectory(rest)
    if (name?.text === "pushd" || name?.text === "popd") this.dirs = undefined
    return view
  }

  /** `make test -f /tmp/x`, `npm test --prefix ../other`: the same words, and the code of another place */
  private elsewhere(word: Word): boolean {
    return (this.value(word) ?? []).some((value) => {
      const path = /^(?:-[^=]*=|-[A-Za-z](?=[/~.]))?((?:\/|~\/|(?:\S*\/)?\.\.(?:\/|$))\S*)$/.exec(value)?.[1]
      return path !== undefined && this.places(path).some((each) => !within(canonicalPath(each), this.home) && !ofTheSystem(each))
    })
  }

  private redirect(redirect: Redirect, view: CommandView): void {
    if (harmlessRedirect(redirect)) return
    const paths = this.dirs && this.value(redirect.target)?.flatMap((value) => this.places(value)), mode = redirect.op === "<" ? "read" : "write"
    if (paths === undefined) view.unclear[mode] = true
    if (mode === "read") { view.reads.push(...(paths ?? [])); return }
    view.writes.push(...(paths ?? []))
    view.redirected.push(...(paths ?? [undefined]))
  }

  private changeDirectory(rest: Word[]): void {
    // `cd -`, `cd +1`, and `cd -P` without a folder goes home
    const known = rest.length === 1 ? this.value(rest[0]!) : rest.length === 0 ? [homedir()] : undefined
    if (known?.length !== 1 || /^[-+]/.test(known[0]!) || this.dirs === undefined) { this.dirs = undefined; return }
    const next = new Set(this.dirs)
    const go = (dir: string) => { next.add(canonicalPath(resolve(dir, known[0]!))); next.add(follow(dir, known[0]!)) }
    this.dirs.forEach(go)
    // In a loop it may go on from there
    if (this.line.forms.has("control")) for (const dir of next) if (next.size <= DIRS_LIMIT && isFolder(dir)) go(dir)
    this.dirs = next.size > DIRS_LIMIT ? undefined : [...next]
  }

  // ─────────────────────────────────────────── names

  /** The texts the program may get for a word, every one that is possible. undefined = can't be told */
  private value(word: Word): string[] | undefined {
    if (word === FROM_STDIN || (this.listed && word.text === "{}")) return this.listed
    if (word.tilde === "other") return undefined
    let texts = [""]
    for (const part of word.parts) {
      const next = "text" in part ? [part.text] : "variable" in part ? this.variable(part.variable, part.bare === true) : undefined
      if (next === undefined || texts.length * next.length > MANY) return undefined
      texts = texts.flatMap((text) => next.map((each) => text + each))
    }
    if (word.tilde === "home") texts = texts.map((text) => homedir() + text.slice(1))
    if (!word.glob) return texts
    if (this.dirs === undefined) return undefined
    const all = [...texts]
    for (const text of texts) for (const dir of this.dirs) {
      const at = text.startsWith("-") ? text.indexOf("=") + 1 : 0, names = expand(text.slice(at), dir)
      if (names === undefined || all.length + names.length > MANY) return undefined
      all.push(...names)
    }
    return all
  }

  /** @param bare Without quotes the shell splits it and looks for wildcards in it */
  private variable(name: string, bare: boolean): string[] | undefined {
    if (!this.variables.has(name)) {
      // For a value that needs itself
      this.variables.set(name, undefined)
      this.variables.set(name, this.assigned(name))
    }
    const values = this.variables.get(name)
    return bare && values?.some((value) => value === "" || /[\s*?[\\]/.test(value)) ? undefined : values
  }

  private assigned(name: string): string[] | undefined {
    const values = name === "HOME" ? [homedir()] : name === "PWD" ? [...(this.dirs ?? [])] : []
    for (const { words, assignments } of this.line.commands) {
      const program = words[0]?.text ?? ""
      if (FILLS.has(program) || (program === "printf" && words[1]?.text === "-v")) return undefined
      for (const word of [...assignments, ...(DECLARE.has(program) ? words.slice(1) : [])]) {
        if (!new RegExp(`^${name}(?:\\[.*\\])?\\+?=`).test(word.text)) continue
        const [first, ...parts] = word.parts, from = `${name}=`
        const value = first && "text" in first && first.text.startsWith(from) ? this.value({ ...word, parts: [{ text: first.text.slice(from.length) } as Part, ...parts], glob: false }) : undefined
        if (value === undefined) return undefined
        values.push(...value)
      }
    }
    for (const loop of this.line.loops) if (loop.name === name) for (const word of loop.words) {
      const value = this.value(word)
      if (value === undefined) return undefined
      values.push(...value)
    }
    return values.length === 0 || values.length > MANY ? undefined : values
  }

  private places(value: string): string[] {
    return (this.dirs ?? []).map((dir) => follow(dir, value))
  }

  /** The files a `find` comes across, with the folders it starts at */
  private finds([, ...rest]: Word[]): string[] | undefined {
    const values = rest.map((word) => this.value(word))
    if (this.dirs === undefined || values.some((value) => value === undefined)) return undefined
    const args = values.flatMap((value) => value!).filter((arg) => !/^-[HLP]$/.test(arg)), end = args.findIndex((arg) => /^[-(!]/.test(arg))
    const starts = end < 0 ? args : args.slice(0, end), tests = end < 0 ? [] : args.slice(end), at = tests.indexOf("-name")
    if (tests.includes("-printf")) return undefined
    // The name counts only if nothing stands beside it, and nothing in front that is done for every file
    const only = at >= 0 && tests.lastIndexOf("-name") === at && !tests.some((arg, index) => /^(?:-o|-or|-not|!|,|\()$/.test(arg) || (index < at && /^-(?:print|exec|ok|ls|delete|fprint)/.test(arg)))
    const name = only ? nameMatcher(tests[at + 1] ?? "") : undefined, found: string[] = []
    for (const start of (starts.length > 0 ? starts : ["."]).flatMap((each) => this.places(each))) {
      const below = filesBelow(start)
      if (!below) return undefined
      found.push(...[start, ...below.files].filter((path) => !name || name.test(basename(path))))
    }
    return found.length > MANY ? undefined : found
  }

  // ─────────────────────────────────────────── which files does a command touch?

  private files([first, ...rest]: Word[], view: CommandView): void {
    if (!first) return
    const values = rest.map((word) => this.value(word)), args = values.flatMap((value) => value ?? []), at = (texts: string[]) => texts.flatMap((text) => this.places(text))
    const hidden = this.dirs === undefined || values.some((value) => value === undefined)
    const reads = (texts: string[]) => { view.reads.push(...at(texts)); view.unclear.read ||= hidden }
    const writes = (texts: string[]) => { view.writes.push(...at(texts)); view.unclear.write ||= hidden }
    const operands = args.flatMap((arg) => (arg.startsWith("-") ? (arg.includes("=") ? [arg.slice(arg.indexOf("=") + 1)] : []) : [arg]))
    let filing = true
    // `X=tee; $X file`: it may do anything with what is named
    if (!isPlain(first)) { reads(operands); writes(operands); view.files = true; return }
    const name = baseName(first.text), known = Object.hasOwn(LOOKING, name) ? LOOKING[name]! : undefined
    if (COPIERS.has(name)) {
      // `rsync -t` keeps the times
      const into = name === "rsync" || name === "scp" ? [] : valuesOf(args, "t", "target-directory"), from = into.length > 0 ? operands.filter((each) => !into.includes(each)) : operands.slice(0, -1)
      reads(from)
      writes(name === "mv" ? from : [])
      for (const path of at(into.length > 0 ? into : operands.slice(-1))) {
        if (from.length === 0 || (into.length === 0 && !isFolder(path) && from.length === 1)) { view.writes.push(path); continue }
        // Into a folder: what changes is the file of the same name in there, and `new/.` stands for all it has
        for (const each of from) for (const source of at([each])) {
          const target = /(?:^|\/)\.$/.test(each) || (name === "rsync" && each.endsWith("/")) ? path : join(path, basename(source))
          view.writes.push(...(isFolder(source) ? (filesBelow(source)?.files ?? [source]).map((file) => join(target, relative(source, file))) : [target]))
        }
      }
    } else if (WRITERS.has(name)) writes(operands)
    else if (EDITORS.has(name)) { reads(operands); writes(operands) }
    else if (READERS.has(name)) (/^(?:sed|perl)$/.test(name) && args.some((arg) => /^(?:-[a-zA-Z]*i|--in-place)/.test(arg)) ? writes : reads)(operands.map((each) => (name === "strings" ? each.replace(/^@/, "") : each)))
    else if (name === "dd") {
      reads(args.filter((arg) => arg.startsWith("if=")).map((arg) => arg.slice(3)))
      writes(args.filter((arg) => arg.startsWith("of=")).map((arg) => arg.slice(3)))
    } else if (name === "find") {
      if (args.includes("-delete")) { view.writes.push(...(this.listed ?? [])); view.unclear.write ||= this.listed === undefined }
    } else if (name === "git") this.gitFiles(args, view)
    else if (PACKERS.has(name)) {
      reads(operands)
      if (name !== "zip") writes(valuesOf(args, name === "7z" ? "o" : "C", "directory"))
    } else if (known) {
      if (known.operands === "files" || known.operands === "pattern") this.shows(name, known, args, reads, view)
      if (name === "sort") writes(valuesOf(args, "o", "output"))
      if (name === "uniq") { reads(operands.slice(0, 1)); writes(operands.slice(1)) }
    } else if (!["cd", "test", "[", "[["].includes(name)) {
      filing = false
      // Unknown: it reads what it is given, `-d @file` and `--env-file=.env` included. A folder
      // says little; most tools are given `.`
      const named = [...operands, ...args.flatMap((arg) => /(?:^|[=,;]|^-\w)@([^;,]+)/.exec(arg)?.[1] ?? [])]
      view.reads.push(...at(named).filter((path) => !isFolder(path)))
      if (/^(?:black|isort|rustfmt|split)$/.test(name) || args.some((arg) => /^--(?:write|fix|in-?place)$/.test(arg) || (arg === "-w" && /^(?:gofmt|goimports|shfmt|prettier)$/.test(name)) || (arg === "-i" && /^(?:clang-format|yq|ruby)$/.test(name)))) writes(operands)
      view.writes.push(...at([...valuesOf(args, "o", "output"), ...(name === "wget" ? [...valuesOf(args, "O", "output-document"), ...valuesOf(args, "P", "directory-prefix")] : name === "unzip" ? valuesOf(args, "d", "") : [])]))
    }
    view.files ||= filing
  }

  /** Of a program that shows files: which. With an option that isn't in the table every word may be one */
  private shows(name: string, known: Known, args: string[], reads: (texts: string[]) => void, view: CommandView): void {
    const read = readOptions(known, args), searches = name === "rg" || (name.endsWith("grep") && args.some((arg) => /^(?:-[a-zA-Z]*[rRd]|--(?:dereference-)?rec|--dir)/.test(arg)))
    const words = typeof read === "string" ? args.filter((arg) => !arg.startsWith("-")) : read.operands.map((at) => args[at]!)
    const given = typeof read === "string" || ["e", "regexp", "files"].some((each) => read.options.has(each)), files = known.operands === "pattern" && !given ? words.slice(1) : words
    reads([...files, ...(searches && files.length < (given ? 2 : 1) ? ["."] : [])])
    if (searches && typeof read !== "string") view.leavesOut = leavesOut(name, read)
  }

  private gitFiles(args: string[], view: CommandView): void {
    let at = 0, dirs = this.dirs ?? []
    while (args[at]?.startsWith("-")) {
      const into = args[at] === "-C" ? args[at + 1] : undefined
      if (into !== undefined) dirs = dirs.map((dir) => follow(dir, into))
      at += args[at] === "-C" || args[at] === "-c" ? 2 : 1
    }
    const sub = args[at] ?? "", rest = args.slice(at + 1), end = rest.indexOf("--"), named = rest.filter((arg) => !arg.startsWith("-"))
    const paths = (values: string[]) => values.flatMap((value) => dirs.map((dir) => follow(dir, value)))
    // `HEAD:src/a.ts`
    view.reads.push(...paths(named.filter((arg) => arg.includes(":")).map((arg) => arg.slice(arg.indexOf(":") + 1))))
    if (["diff", "blame", "hash-object"].includes(sub)) view.reads.push(...paths(named))
    if (["checkout", "restore", "rm", "mv", "clean"].includes(sub)) view.writes.push(...paths(end >= 0 ? rest.slice(end + 1) : named))
    view.writes.push(...paths(valuesOf(rest.filter((arg) => arg.startsWith("--") || !arg.startsWith("-")), "", "output")))
    if (sub !== "grep") return
    view.reads.push(...paths(named.length > 1 ? named.slice(1) : ["."]))
    // Without this option it only opens what git knows
    const tracked = rest.some((arg) => /^--(?:unt|no-i|no-e)/.test(arg)) ? undefined : gitThatLooks(this.home)
    if (tracked) view.leavesOut = (file) => tracked(["ls-files", "--", relative(this.home, file)]) === ""
  }
}

/** The values of an option, however they are attached: `-o x`, `-ox`, `-so x`, `--output=x`, `--outp x` */
function valuesOf(args: readonly string[], letter: string, long: string): string[] {
  return args.flatMap((arg, at) => {
    const next = args[at + 1] ?? ""
    if (arg.startsWith("--")) {
      const [name = "", ...value] = arg.split("=")
      return name.length > 3 && `--${long}`.startsWith(name) ? [value.length > 0 ? value.join("=") : next] : []
    }
    const from = arg.startsWith("-") && letter ? arg.indexOf(letter) : -1
    return from > 0 ? [arg.slice(from + 1) || next] : []
  }).filter(Boolean)
}
