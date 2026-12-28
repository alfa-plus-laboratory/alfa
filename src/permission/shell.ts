/**
 * What a shell command runs, reads and writes, as far as its text tells: for the user's rules
 * about commands and files, for what an approval covers, and for the warnings of auto mode.
 *
 * ★ These questions want everything that is possible: a file that may be meant counts, a name
 *   that can't be told is said to be so (`unclear`), and whoever asks then looks at it. Whether
 *   a line may run without a review is the opposite question, and quiet.ts answers it alone.
 */
import { homedir } from "node:os"
import { join, relative, resolve } from "node:path"
import { GitOfLine } from "../env/git.ts"
import { canonicalPath, within } from "../fs/guard.ts"
import { harmlessRedirect, isPlain, plainCommand, scan, type ScanResult } from "../tool/bash/scan.ts"
import type { Part, Redirect, ShellCommand, Word } from "../tool/bash/parse.ts"
import type { AskInput } from "../tool/types.ts"
import { expand, follow, isFolder, MANY, ofTheSystem } from "./files.ts"
import { filesFound, type Found } from "./find.ts"
import { FROM_STDIN, inputOf, inside, several } from "./inside.ts"
import { programName } from "./programs.ts"
import { judge, type Harmless } from "./quiet.ts"
import { isCoded, SOMETHING, touch, type LeavesOut, type Mode, type Through } from "./touches.ts"

export interface CommandView {
  command: ShellCommand
  /** It needs no review of its own, see quiet.ts */
  harmless: Harmless | undefined
  /** Files whose contents it shows, at their real place. Folders if it goes through all of them */
  reads: string[]
  /** Files it writes, moves or deletes */
  writes: string[]
  /** Which of the files below a folder among those it leaves out for certain */
  leavesOut?: LeavesOut
  /** Folders it goes through, and only when it runs it shows which of their files it touches */
  through: Through[]
  /** Files that a `find` hands to it under a condition that shows only then */
  perhaps: Record<Mode, string[]>
  /** Folders it changes, and nothing in them */
  folders: string[]
  /** Those among `writes` that are not its work: of a redirect, or `git diff --output=x`. undefined = can't be told */
  beside: Array<string | undefined>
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
  const repo = new GitOfLine(root), line = scan(text), judged = judge(text, workdir, root, repo), place = new Place(workdir, root, line, repo)
  const commands = line.commands.map((command) => place.look(command))
  // Two readers that don't find the same commands: one of them is wrong
  const agreed = posix && line.complete && judged.commands.length === commands.length
  if (agreed) commands.forEach((each, at) => { each.harmless = judged.commands[at] })
  // What git said about its patch was before `git add x` in front of it
  const first = !line.commands.some((each) => each.nested) && !line.forms.has("control") && !line.forms.has("function") ? commands[0] : undefined
  for (const each of commands) if (each === first || (agreed && judged.line === "looks")) each.through = each.through.filter((one) => !one.told)
  return {
    text, posix, scan: line, commands, harmless: agreed ? judged.line : undefined,
    ...(judged.why ? { why: judged.why } : {}), outside: judged.outside, secrets: judged.secrets,
  }
}

/** The commands with what the variables of the line itself hold: `X=publish; npm $X`. Several if one can be several things */
export function withValues(line: ScanResult, workdir: string, root: string): ShellCommand[] {
  const place = new Place(workdir, root, line, new GitOfLine(root))
  return line.commands.flatMap((command) => (command.words.every(isPlain) ? [command] : place.withValues(command)))
}

/** `X=…` behind them is an assignment too */
const DECLARE: ReadonlySet<string> = new Set(["export", "declare", "typeset", "local", "readonly"])
/** They give variables values that stand nowhere in the line */
const FILLS: ReadonlySet<string> = new Set(["read", "mapfile", "readarray", "getopts", "eval", "source", ".", "set"])
const DIRS_LIMIT = 8
const nothing = (command: ShellCommand, away = false): CommandView =>
  ({ command, harmless: undefined, reads: [], writes: [], through: [], perhaps: { read: [], write: [] }, folders: [], beside: [], unclear: { read: false, write: false }, unread: false, files: false, away })

class Place {
  private readonly home: string
  /** Folders the command may be in. `cd a; ls` runs in both, because cd can fail. undefined = anywhere */
  private dirs: string[] | undefined
  /** What each variable of the line can be, all of its values together; undefined = can't be told */
  private readonly variables = new Map<string, string[] | undefined>()
  /** What the last command was a `find` for */
  private found: Found | undefined
  /** What stands for `{}`, and for the names xargs gets */
  private listed: string[] | undefined
  /** Links that the line itself makes. ★ On the disk there is none yet: `ln -s ../protected/a l; echo x > l` */
  private readonly links: Array<{ name: string; target: string }> = []

  constructor(workdir: string, private readonly root: string, private readonly line: ScanResult, private readonly repo: GitOfLine) {
    this.home = canonicalPath(root)
    this.dirs = [workdir]
  }

  look(command: ShellCommand, depth = 0): CommandView {
    const away = !this.dirs?.every((dir) => within(canonicalPath(dir), this.home)) || command.words.slice(1).some((word) => this.elsewhere(word))
    const view = nothing(command, away)
    for (const redirect of command.redirects) this.redirect(redirect, view)
    const [name, ...rest] = plainCommand(command).words, { words, scripts, unread } = inside(command, depth)
    view.unread = unread
    const search = words.find((each) => programName(each[0]?.text ?? "") === "find"), found = search ? this.finds(search) : command.piped ? this.found : undefined
    this.listed = found?.sure
    for (const each of words) this.files(each, view)
    if (found && found.perhaps.length > 0) {
      this.listed = found.perhaps
      const doubt = nothing(command)
      for (const each of words) this.files(each, doubt)
      view.perhaps = { read: doubt.reads, write: doubt.writes }
    }
    // A shell of its own: where it goes is over with it
    const { dirs } = this
    for (const each of scripts) {
      const inner = this.look(each, depth + 1)
      view.reads.push(...inner.reads)
      view.writes.push(...inner.writes)
      view.through.push(...inner.through)
      view.folders.push(...inner.folders)
      view.beside.push(...inner.beside)
      for (const mode of ["read", "write"] as const) view.perhaps[mode].push(...inner.perhaps[mode])
      view.unread ||= inner.unread
      view.unclear = { read: view.unclear.read || inner.unclear.read, write: view.unclear.write || inner.unclear.write }
    }
    this.dirs = dirs
    this.found = search ? found : undefined
    if (name?.text === "cd") this.changeDirectory(rest, this.certainly(command))
    if (name?.text === "pushd" || name?.text === "popd") this.dirs = undefined
    // Every ending of `sudo tool a b c` has named them again
    view.reads = [...new Set(view.reads)]
    view.writes = [...new Set(view.writes)]
    return view
  }

  withValues(command: ShellCommand): ShellCommand[] {
    const words = command.words.map((word): Word[][] => {
      const [only] = word.parts, bare = word.parts.length === 1 && only && "variable" in only && only.bare === true
      // A pattern stays one, and without quotes a value is as many words as it has
      const values = isPlain(word) || word.glob ? undefined : bare ? this.variable(only.variable, false) : this.value(word)
      return values?.map((value) => (bare ? value.split(/\s+/).filter(Boolean) : [value]).map((text) => ({ raw: text, text, parts: [{ text }], literal: true, glob: false, quoted: false }))) ?? [[word]]
    })
    return Array.from({ length: Math.max(...words.map((each) => each.length)) }, (_, at) => ({ ...command, words: words.flatMap((each) => each[at % each.length]!) }))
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
    view.beside.push(...(paths ?? [undefined]))
  }

  /**
   * ★ Behind `cd src &&` nothing runs in the folder before it: src is there, and `cd` stands
   *   first and by itself, so it can't be skipped or fail. Counting the old folder too
   *   refused `cd src && grep -r x .` because of a file beside src.
   */
  private certainly(command: ShellCommand): boolean {
    const { commands, forms } = this.line, at = commands.indexOf(command)
    return at >= 0 && !command.nested && !(["control", "group", "function", "background"] as const).some((form) => forms.has(form)) &&
      commands.slice(0, at + 1).every((each) => each.words[0]?.text === "cd" && each.assignments.length + each.redirects.length === 0 && /^(?:&&|;|\n|)$/.test(each.then ?? ""))
  }

  private changeDirectory(rest: Word[], certain: boolean): void {
    // `cd -`, `cd +1`, and `cd -P` without a folder goes home
    const known = rest.length === 1 ? this.value(rest[0]!) : rest.length === 0 ? [homedir()] : undefined
    if (known?.length !== 1 || /^[-+]/.test(known[0]!) || this.dirs === undefined) { this.dirs = undefined; return }
    const next = new Set<string>()
    const go = (dir: string) => { next.add(canonicalPath(resolve(dir, known[0]!))); next.add(follow(dir, known[0]!)) }
    this.dirs.forEach(go)
    if (certain && [...next].every(isFolder) && process.env["CDPATH"] === undefined) { this.dirs = [...next]; return }
    for (const dir of this.dirs) next.add(dir)
    // In a loop it may go on from there
    if (this.line.forms.has("control")) for (const dir of next) if (next.size <= DIRS_LIMIT && isFolder(dir)) go(dir)
    this.dirs = next.size > DIRS_LIMIT ? undefined : [...next]
  }

  // ─────────────────────────────────────────── names

  /** The texts the program may get for a word, every one that is possible. undefined = can't be told */
  private value(word: Word): string[] | undefined {
    if (word === FROM_STDIN || (this.listed && /^\{\}(?:\/[\w.\/-]*)?$/.test(word.text))) return this.listed?.map((path) => path + word.text.slice(2))
    if (word.tilde === "other") return undefined
    const last = word.parts.at(-1)
    if (last && "hidden" in last && last.hidden === "" && !last.bare) {
      const words = inBraces(word)
      return words && words.length <= MANY ? words.flatMap((each) => this.value(each) ?? [undefined]).reduce<string[] | undefined>((all, each) => (all && each !== undefined ? [...all, each] : undefined), []) : undefined
    }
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
    return this.withLinks((this.dirs ?? []).map((dir) => follow(dir, value)))
  }

  private withLinks(paths: string[]): string[] {
    const all = new Set(paths)
    for (const path of all) for (const { name, target } of this.links) if (within(path, name) && all.size < MANY) all.add(join(target, relative(name, path)))
    return [...all]
  }

  /** What a `find` hands on */
  private finds([, ...rest]: Word[]): Found | undefined {
    const values = rest.map((word) => this.value(word))
    if (this.dirs === undefined || values.some((value) => value === undefined)) return undefined
    const found = filesFound(values.flatMap((value) => value!), (name) => this.places(name))
    return found && found.sure.length + found.perhaps.length <= MANY ? found : undefined
  }

  // ─────────────────────────────────────────── which files does a command touch?

  private files([first, ...rest]: Word[], view: CommandView): void {
    if (!first) return
    const program = programName(first.text), coded = isPlain(first) && isCoded(program)
    // `sed "s/a/$X/" f`: what is hidden there is no file
    const front = (word: Word) => { const [part] = word.parts; return coded && part && "text" in part && !part.text.startsWith("-") ? part.text + SOMETHING : SOMETHING }
    const values = rest.map((word) => this.value(word)), args = values.flatMap((value, at) => value ?? [front(rest[at]!)])
    // ⚠ An empty name is none, and not the folder it runs in: `sed -i '' s/a/b/ x`
    const at = (names: readonly string[], dirs: readonly string[] = this.dirs ?? []) => this.withLinks(names.filter(Boolean).flatMap((name) => dirs.map((dir) => follow(dir, name))))
    const hidden = this.dirs === undefined || values.some((value) => value === undefined), loose = this.dirs === undefined || values.some((value, at) => value === undefined && several(rest[at]!))
    const unclear = (mode: Mode) => { view.unclear[mode] = true }
    const used = new Set<Mode>()
    const add = (mode: Mode, target: string[]) => (names: readonly string[], dirs?: readonly string[]) => {
      if (coded ? loose || names.some((name) => name.includes(SOMETHING)) : hidden) used.add(mode)
      target.push(...at(names, dirs))
    }
    const reads = add("read", view.reads), writes = add("write", view.writes)
    // `X=tee; $X file`: it may do anything with what is named
    if (!isPlain(first)) {
      const operands = args.filter((arg) => !arg.startsWith("-"))
      reads(operands)
      writes(operands)
      view.files = true
      if (hidden) { unclear("read"); unclear("write") }
      return
    }
    const filing = touch(program, args, {
      dirs: this.dirs ?? [], home: this.home, listed: this.listed, repo: this.repo, settings: view.command.assignments.some((each) => each.text.startsWith("GIT_")), input: inputOf(view.command)?.text ?? "", at, reads, writes, hidden, unclear,
      aside: (names, dirs) => {
        if (names === undefined || names.some((name) => name.includes(SOMETHING))) view.beside.push(undefined)
        if (!names?.length) return
        writes(names, dirs)
        view.beside.push(...at(names, dirs))
      },
      itself: (names) => { view.folders.push(...names) },
      link: (name, target) => { this.links.push({ name, target }) },
      through: (found) => { view.through.push(found) },
      leavesOut: (rule) => { view.leavesOut = rule },
    })
    view.files ||= filing
    // What a program that nobody knows does with a name it is given isn't known either
    if (filing && program !== "git") used.forEach(unclear)
  }
}

/** `src/{a,b}.ts` as the words it stands for. undefined = more than plain names in one pair of braces after the other */
function inBraces(word: Word): Word[] | undefined {
  if (!/^(?:[\w.\/*?=:@%+-]|\{[\w.\/*?=:@%+-]*(?:,[\w.\/*?=:@%+-]*)+\})+$/.test(word.raw) || /\{[^{}]*\.\./.test(word.raw)) return undefined
  const texts = word.raw.split(/(\{[^{}]*\})/).reduce((all, piece) => all.flatMap((front) => (piece.startsWith("{") ? piece.slice(1, -1).split(",") : [piece]).map((each) => front + each)), [""])
  return texts.map((text) => ({ ...word, raw: text, text, parts: [{ text }] }))
}
