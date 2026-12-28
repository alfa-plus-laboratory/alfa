/**
 * What a shell command does, as far as its text tells: which of its commands only look at
 * things, and which files it reads and writes.
 *
 * One answer for everybody. Default mode had a list of names (`sort *`, `git branch *`,
 * `cat *`) and auto a stricter one with checks, so `git branch -D` or `cat .env` ran without
 * a question in the one and was reviewed in the other. Every mode now asks here.
 *
 * "Quiet" means: changes nothing, starts nothing the project wrote, and shows no file that
 * may hold a secret. ⚠ What isn't recognised is not quiet, and that is no verdict either; it
 * goes to whoever decides in the current mode.
 *
 * A name is quiet only with options known to be harmless (options.ts), and paths are
 * followed the way the kernel follows them: through symlinks, `cd` and wildcards.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { insideOwnRepository, lookWithGit, startsNothing } from "../env/git.ts"
import { canonicalPath, within } from "../fs/guard.ts"
import { baseName, harmlessRedirect, isPlain, plainCommand, scan, type ScanResult } from "../tool/bash/scan.ts"
import type { Loop, Part, Redirect, ShellCommand, Word } from "../tool/bash/parse.ts"
import type { AskInput } from "../tool/types.ts"
import { isProtectedPath } from "./auto/protected.ts"
import { hasSecretName, isSecretPath } from "./auto/secrets.ts"
import { inside } from "./inside.ts"
import { AWK, awkOnlyPrints, findOnlyLooks, GIT_READ_ONLY, PINNED_BY, READ_ONLY, readOptions, SED, sedOnlyPrints, SUBCOMMANDS, VERSIONED, type Known, type ReadOptions } from "./options.ts"

export interface CommandView {
  command: ShellCommand
  quiet: boolean
  /** Quiet only in the environment that a line of quiet commands gets, see env/git.ts */
  guarded: boolean
  /** Quiet, and creates files or folders in the workspace (mkdir, touch) */
  creates: boolean
  /** Files whose contents it shows, at their real place. Folders if it goes through all of them */
  reads: string[]
  /** Of the files below a folder it searches, those it opens: rg passes over hidden ones, `git grep` over untracked ones */
  opens?: (files: string[], folder: string) => string[]
  /** Files it writes, moves or deletes */
  writes: string[]
  /** Those among them that a redirect writes; undefined = can't be told */
  redirected: Array<string | undefined>
  /** It reads or writes something whose name can't be told from the text */
  unclear: boolean
  /** It gives a shell a text that can't be read */
  unread: boolean
  /** It may run outside the workspace, or on something there. An approval given here doesn't count for that */
  away: boolean
}

export interface ShellView {
  text: string
  /** False = PowerShell or cmd: the text says nothing to this reader */
  posix: boolean
  scan: ScanResult
  commands: CommandView[]
  /** Every command is quiet and nothing about the line itself needs a look */
  quiet: boolean
  creates: boolean
  /** Files outside the workspace whose contents a quiet command shows; system files left out */
  outside: string[]
  /** Secret files a search through a folder would come across */
  secrets: string[]
}

const views = new WeakMap<AskInput, { root: string; view: ShellView | undefined }>()

/** Read once per request; undefined when it carries no command */
export function shellView(input: AskInput, root: string): ShellView | undefined {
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

export function readShell(text: string, workdir: string, root: string, posix = true): ShellView {
  const result = scan(text)
  const place = new Place(workdir, root, result)
  const commands = result.commands.map((command, at) => place.look(command, at))
  const plainForms = !["background", "function", "heredoc", "process-substitution", "arithmetic", "ansi-quote"].some((form) => result.forms.has(form as never))
  const quiet = posix && result.complete && plainForms && !result.details.some((reason) => reason.text.startsWith("sets the variable")) && commands.length > 0 && commands.every((each) => each.quiet)
  const shown = commands.flatMap((each) => (each.quiet ? each.reads : []))
  return {
    text, posix, scan: result, commands, quiet,
    creates: commands.some((each) => each.creates),
    outside: [...new Set(shown.map(canonicalPath).filter((path) => !within(path, place.home) && !SYSTEM.some((dir) => within(path, dir))))],
    secrets: [...place.secrets],
  }
}

/** World-readable by design. ⚠ /proc is in here only because secrets.ts knows its private files */
const SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/opt", "/etc", "/proc", "/sys", "/dev/null", "/dev/stdin", "/System", "/Library", "/private/etc", "/nix/store"]

/** Variables whose value is nobody's secret. The environment is where the keys are */
const TELLABLE = /^(?:[?#$!@*0-9-]|PATH|HOME|PWD|OLDPWD|USER|LOGNAME|SHELL|HOSTNAME|LANG|LC_\w+|TERM|TZ|TMPDIR|CI|NODE_ENV|VIRTUAL_ENV|GOPATH|GOROOT|JAVA_HOME|EDITOR|RANDOM|SECONDS|EPOCHSECONDS|BASH_VERSION|ZSH_VERSION)$/
/** `$(date)` shows what the command in it shows, and that one is judged itself */
const SUBSTITUTED = /^(?:`|\$\((?!\())/
const PIPE_STATUS = /^\$\{(?:PIPESTATUS|pipestatus)\[(?:\d+|[@*])\]\}$/
/** printf with a conversion other than %s, %b, %q and %c, or a width taken from an argument */
const NUMERIC = /%(?![-+ #0]*\d*\$?\d*(?:\.\d+)?[sbqc%])/

/** Commands that change the files they are given; mv, cp and the like are in `touch` below */
const WRITERS: ReadonlySet<string> = new Set(["rm", "rmdir", "unlink", "shred", "touch", "mkdir", "truncate", "tee", "chmod", "chown", "chgrp", "sponge", "patch"])
const COPIERS: ReadonlySet<string> = new Set(["mv", "cp", "ln", "install", "rsync", "scp"])
const EDITORS: ReadonlySet<string> = new Set(["ed", "ex", "vi", "vim", "nvim", "nano", "emacs"])
/** They take whole folders */
const PACKERS: ReadonlySet<string> = new Set(["tar", "bsdtar", "zip", "7z"])
/** What `find -exec` and `xargs` may run on every file: with one file or many, none of them writes */
const FOR_EACH: ReadonlySet<string> = new Set(["grep", "egrep", "fgrep", "cat", "head", "tail", "nl", "sed", "cut", "wc", "ls", "file", "stat", "du", "basename", "dirname", "md5", "md5sum", "sha1sum", "sha256sum", "shasum"])

class Place {
  readonly home: string
  /** Folders the command may be in. `cd a; ls` runs in both, because cd can fail. undefined = anywhere */
  private dirs: string[] | undefined
  readonly secrets = new Set<string>()
  /** What the variable of each loop can be; undefined = can't be told */
  private readonly loops = new Map<string, string[] | undefined>()
  /** The `find` whose output the next command reads */
  private found: Found | undefined

  constructor(workdir: string, private readonly root: string, private readonly line: ScanResult) {
    this.home = canonicalPath(root)
    this.dirs = [workdir]
  }

  look(command: ShellCommand, at?: number, depth = 0): CommandView {
    if (at !== undefined) for (const loop of this.line.loops) if (loop.from === at) this.enter(loop)
    const away = !this.dirs?.every((dir) => within(canonicalPath(dir), this.home)) || command.words.slice(1).some((word) => this.elsewhere(word))
    const view: CommandView = { command, quiet: false, guarded: false, creates: false, reads: [], writes: [], redirected: [], unclear: false, unread: false, away }
    const plain = plainCommand(command), found = this.found
    this.found = undefined
    view.quiet = this.each(plain, () => this.judge(plain, view, found))
    if (!view.quiet) this.touch(command, view, depth)
    return view
  }

  /** `make test -f /tmp/x`, `npm test --prefix ../other`: the same words, and the code of another place */
  private elsewhere(word: Word): boolean {
    return (this.value(word) ?? []).some((value) => {
      const path = /^(?:-[^=]*=|-[A-Za-z](?=[/~.]))?((?:\/|~\/|(?:\S*\/)?\.\.(?:\/|$))\S*)$/.exec(value)?.[1]
      return path !== undefined && this.places(path).some((each) => !within(canonicalPath(each), this.home) && !SYSTEM.some((dir) => within(each, dir)))
    })
  }

  // ─────────────────────────────────────────── loops

  private enter({ name, words }: Loop): void {
    const values = words.map((word) => this.value(word))
    this.loops.set(name, values.some((each) => each === undefined) ? undefined : values.flatMap((each) => each!))
  }

  /**
   * With the variable of a loop in it, a command has to be harmless for every value on its
   * own. All of them in one line would shift what the words mean: `sed -n "$x" file` with
   * `1p` and `w file` has one script, and the second value is it as well.
   */
  private each(command: ShellCommand, judge: () => boolean): boolean {
    const names = [...new Set(command.words.flatMap((word) => word.parts.flatMap((part) => ("variable" in part && this.loops.get(part.variable) ? [part.variable] : []))))]
    const known = names.map((name) => this.loops.get(name)!)
    if (names.length === 0) return judge()
    if (known.reduce((product, values) => product * values.length, 1) > GLOB_LIMIT) {
      if (command.words[0]?.text === "cd") this.dirs = undefined
      return false
    }
    const go = (at: number): boolean => {
      if (at === names.length) return judge()
      const fine = known[at]!.every((value) => { this.loops.set(names[at]!, [value]); return go(at + 1) })
      this.loops.set(names[at]!, known[at])
      return fine
    }
    return go(0)
  }

  // ─────────────────────────────────────────── is it quiet?

  private judge(command: ShellCommand, view: CommandView, found: Found | undefined): boolean {
    const plain = command.redirects.map((redirect) => this.redirect(redirect, view)).every(Boolean) && command.assignments.length === 0
    const [name, ...rest] = command.words
    // `> file` alone, or `X=1`: an assignment changes what later commands do
    if (!name) return plain
    if (!isPlain(name)) { view.unclear = true; return false }
    const title = name.text, known = rest.map((word) => this.value(word)), args = known.flatMap((value) => value ?? [])
    if (known.some((value) => value === undefined)) view.unclear = true
    if (title === "cd") return this.changeDirectory(rest, known) && plain
    if (title === "pushd" || title === "popd") this.dirs = undefined
    if (!plain) return false
    if (["echo", "printf", "test", "[", "[["].includes(title)) return this.speaks(title, rest)
    if (view.unclear || this.dirs === undefined) return false
    if (title === "find") this.found = args.includes("-printf") ? undefined : foundBy(args)
    else if (command.piped && found && passesNames(title, args)) this.found = found
    if (title === "xargs") return command.piped === true && found !== undefined && this.xargs(args, found, view)
    // A wildcard is the names it finds, or itself if it finds none. In `grep -r *.txt` that
    // decides whether a folder is named or all of them are searched, so both have to be quiet
    const names = known.flatMap((value) => (value && value.length > 1 ? value.slice(1) : value ?? []))
    return this.quiet(title, args, rest, view) && (names.length === args.length || this.quiet(title, names, rest, view))
  }

  /**
   * echo, printf and the tests show what is written in the line, so only variables and
   * substitutions matter. ★ Where they expect a number, zsh computes, and so does `[[` in bash:
   * `path[$(cmd)]` runs cmd, in single quotes and out of a file alike.
   */
  private speaks(name: string, words: Word[]): boolean {
    const texts = words.map((word) => word.text), testing = name !== "echo" && name !== "printf"
    if (name === "[" && texts.at(-1) !== "]") return false
    // `-v a[$(cmd)]` runs cmd as well
    if (testing && texts.some((text) => text === "-v" || text === "-R" || /\[.*[$`]/s.test(text))) return false
    if (name === "printf" && (!words[0]?.literal || texts[0]!.startsWith("-") || /%[^a-zA-Z%]*[hlLjtz]*n/.test(texts[0]!))) return false
    const counts = name === "printf" ? NUMERIC.test(texts[0]!.replaceAll("%%", "")) : testing && texts.some((text) => /^-(?:eq|ne|l[te]|g[te]|t)$/.test(text))
    return words.every((word, at) => word.parts.every((part) => {
      if (counts) return "text" in part ? (name === "printf" && at === 0) || !part.text.includes("[") : "variable" in part ? /^[?#$!]$/.test(part.variable) : PIPE_STATUS.test(part.hidden)
      // `[ -z "$CI" ]` shows nothing of the variable. Without quotes it could bring a `-v` along
      if (testing && !("text" in part) && (name === "[[" || !part.bare)) return "variable" in part || SUBSTITUTED.test(part.hidden) || PIPE_STATUS.test(part.hidden)
      return this.tells(part, !testing)
    }))
  }

  /** What stands there is no secret, or it is shown by a command that is judged itself */
  private tells(part: Part, substituted = true): boolean {
    if ("text" in part) return true
    if ("variable" in part) return TELLABLE.test(part.variable) || (substituted && this.loops.get(part.variable) !== undefined)
    return PIPE_STATUS.test(part.hidden) || (substituted && SUBSTITUTED.test(part.hidden))
  }

  /** @returns whether it leaves files alone */
  private redirect(redirect: Redirect, view: CommandView): boolean {
    if (redirect.op === "<<<") return redirect.target.parts.every((part) => this.tells(part))
    if (harmlessRedirect(redirect)) return true
    const paths = this.value(redirect.target)?.flatMap((value) => this.places(value))
    if (paths === undefined) { view.unclear = true; view.redirected.push(undefined); return false }
    if (redirect.op === "<") {
      view.reads.push(...paths)
      // /dev/tcp/host/port is a network connection
      return !paths.some((path) => isSecretPath(path, this.root) || (path.startsWith("/dev/") && path !== "/dev/null"))
    }
    view.writes.push(...paths)
    view.redirected.push(...paths)
    return false
  }

  private changeDirectory(rest: Word[], known: Array<string[] | undefined>): boolean {
    // `cd -`, `cd +1`, and `cd -P` without a folder goes home
    const target = rest.length === 0 ? homedir() : rest.length === 1 && known[0]?.length === 1 && !/^[-+]/.test(known[0][0]!) ? known[0][0]! : undefined
    if (target === undefined || this.dirs === undefined) { this.dirs = undefined; return false }
    const next = new Set(this.dirs)
    const go = (dir: string) => { next.add(canonicalPath(resolve(dir, target))); next.add(follow(dir, target)) }
    this.dirs.forEach(go)
    // In a loop it may go on from there
    if (this.line.forms.has("control")) for (const dir of next) if (next.size <= DIRS_LIMIT && existsSync(dir)) go(dir)
    this.dirs = next.size > DIRS_LIMIT ? undefined : [...next]
    return this.dirs !== undefined
  }

  /**
   * The texts the program gets for a word. A wildcard in the last component is expanded as
   * the shell does it; one in a folder's name isn't, because what it reaches depends on the
   * disk at that moment, and a check whose answer changes with the disk is no check.
   */
  private value(word: Word): string[] | undefined {
    if (word.tilde === "other") return undefined
    let texts = [""]
    for (const part of word.parts) {
      const next = "text" in part ? [part.text] : "variable" in part ? this.variable(part.variable, part.bare === true) : undefined
      if (next === undefined || texts.length * next.length > GLOB_LIMIT) return undefined
      texts = texts.flatMap((text) => next.map((each) => text + each))
    }
    if (word.tilde === "home") texts = texts.map((text) => homedir() + text.slice(1))
    const text = texts[0]
    if (text === undefined || !word.glob || (text.startsWith("-") && !text.includes("="))) return texts
    const at = text.startsWith("-") ? text.indexOf("=") + 1 : 0
    const pattern = text.slice(at)
    if (texts.length > 1 || /[*?[]/.test(dirname(pattern)) || this.dirs === undefined) return undefined
    // ★ The name as the shell passes it on, so a file called `-delete` is seen to be an option
    const hits: string[] = [text]
    const options = { dot: !/^[*?]/.test(basename(pattern)), onlyFiles: false, followSymlinks: false }
    try {
      for (const dir of isAbsolute(pattern) ? ["/"] : this.dirs) {
        for (const hit of new Bun.Glob(isAbsolute(pattern) ? pattern.slice(1) : pattern).scanSync({ cwd: dir, ...options })) {
          if (hits.push(isAbsolute(pattern) ? `/${hit}` : hit) > GLOB_LIMIT) return undefined
        }
      }
    } catch {
      return undefined
    }
    return hits
  }

  /** @param bare Without quotes the shell splits it and looks for wildcards in it */
  private variable(name: string, bare: boolean): string[] | undefined {
    const values = this.loops.has(name) ? this.loops.get(name) : name === "HOME" ? [homedir()] : name === "PWD" && this.dirs?.length === 1 ? this.dirs : undefined
    return bare && values?.some((value) => value === "" || /[\s*?[\\]/.test(value)) ? undefined : values
  }

  private places(value: string): string[] {
    return (this.dirs ?? []).map((dir) => follow(dir, value))
  }

  private quiet(name: string, args: string[], words: Word[], view: CommandView): boolean {
    if (name === "date") return args.every((arg, index) => /^(?:\+|-u$|-R$|-I[a-z]*$|--(?:utc|universal|rfc-email|rfc-3339=|iso-8601|date=)|-d.)/.test(arg) || args[index - 1] === "-d" || arg === "-d")
    if (name === "pmset") return args.length === 2 && args[0] === "-g" && ["batt", "therm"].includes(args[1]!)
    // Not `x`: with it the shell writes every variable it fills in
    if (name === "set") return args.length > 0 && args.every((arg) => /^(?:[-+][euo]+|pipefail)$/.test(arg))
    if (name === "command") return args.length > 1 && /^-[vV]$/.test(args[0]!) && !args.slice(1).some((arg) => arg.startsWith("-"))
    if (name === "printenv") return args.length > 0 && args.every((arg) => TELLABLE.test(arg))
    if (["bash", "sh", "zsh", "dash"].includes(name) && args[0] === "-n") return args.length === 2 && !args[1]!.startsWith("-") && this.shown([args[1]!], view)
    if (name === "find") return this.find(args, view)
    if (name === "sed") return this.script(SED, args, sedOnlyPrints, view)
    if (/^[gmn]?awk$/.test(name)) return this.script(AWK, args, awkOnlyPrints, view)
    if (name === "mkdir" || name === "touch") return this.create(name, args, view)
    if (VERSIONED.has(name) && args.length === 1 && (/^(?:--version|-V)$/.test(args[0]!) || (args[0] === "-v" && ["node", "npm", "pnpm", "yarn", "bun"].includes(name)) || (args[0] === "version" && ["go", "docker"].includes(name)))) return !this.pinned(name)
    if (name === "git") return this.git(args, view)
    const sub = Object.hasOwn(SUBCOMMANDS, name) && Object.hasOwn(SUBCOMMANDS[name]!, args[0] ?? "") ? SUBCOMMANDS[name]![args[0]!]! : undefined
    if (sub) {
      const read = readOptions(sub, args.slice(1))
      return read !== undefined && (sub.operands === "text" || read.operands.length === 0)
    }
    const known = Object.hasOwn(READ_ONLY, name) ? READ_ONLY[name]! : undefined
    if (!known) return false
    const read = readOptions(known, args)
    if (!read) return false
    // The columns and the option that show other programs' environments
    if (name === "ps" && (args.some((arg) => /env/i.test(arg)) || (read.options.has("e") && read.options.has("x")) || !read.operands.every((each) => /^(?:[auxwfhjlSrT]+|\d+)$/.test(each)))) return false
    // `@file` is a list of arguments to it, and it prints those it can't open
    if (name === "strings" && args.some((arg) => arg.startsWith("@"))) return false
    if (name === "less" && read.operands.some((each) => each.startsWith("+"))) return false
    if (known.operands === "none" && read.operands.length > 0) return false
    if (known.operands === "text") return true
    // `uniq in out` writes `out`
    if (name === "uniq" && read.operands.length > 1) return false
    if (name === "jq" && /\benv\b|\$ENV|\b(?:include|import|input_filename|debug|halt_error)\b/.test(words.map((word) => word.text).join(" "))) return false
    // Given a folder, diff shows the files in it without being told to, and with -N against nothing
    const folders = name === "diff" && read.operands.some((each) => this.places(each).some(isFolder))
    return this.contents(name, known, read, view, recursive(name, read) || (folders && "links"))
  }

  /** The project may bring the program itself along: `yarnPath`, a toolchain in a folder */
  private pinned(name: string): boolean {
    const files = PINNED_BY[name] ?? []
    return files.length > 0 && this.dirs!.some((dir) => {
      for (let at = canonicalPath(dir); ; at = dirname(at)) {
        if (files.some((file) => existsSync(join(at, file)))) return true
        if (at === this.home || at === dirname(at)) return false
      }
    })
  }

  /** sed and awk: the language can run commands, so only scripts that certainly don't */
  private script(known: Known, args: string[], harmless: (script: string) => boolean, view: CommandView): boolean {
    const read = readOptions(known, args)
    if (!read) return false
    const given = [...(read.options.get("e") ?? []), ...(read.options.get("expression") ?? [])]
    const scripts = given.length > 0 ? given : read.operands.slice(0, 1)
    return scripts.length > 0 && scripts.every(harmless) && this.shown(given.length > 0 ? read.operands : read.operands.slice(1), view)
  }

  private find(args: string[], view: CommandView): boolean {
    const at = args.indexOf("-exec")
    if (at < 0) return findOnlyLooks(args)
    const end = args.findIndex((arg, index) => index > at && (arg === ";" || (arg === "+" && args[index - 1] === "{}")))
    return end > 0 && findOnlyLooks(args.slice(0, at)) && findOnlyLooks(args.slice(end + 1)) && this.forEach(args.slice(at + 1, end), foundBy(args), view)
  }

  /**
   * ★ Only behind a `find`: its names begin with the folder it was given, so none of them can
   *   be taken for an option. Split at blanks they could, and `cat` would open other files.
   */
  private xargs(args: string[], found: Found, view: CommandView): boolean {
    let at = 0, whole = false
    while (args[at]?.startsWith("-")) {
      if (/^-[0rtx]+$/.test(args[at]!)) whole ||= args[at]!.includes("0")
      else if (/^-[nPL]$/.test(args[at]!)) at++
      else if (!/^-[nPL]\d+$/.test(args[at]!)) return false
      at++
    }
    const command = args.slice(at)
    return this.forEach(command, found, view) && (whole || (namesOnly(command) && found.starts.every((start) => this.places(start).every((path) => filesBelow(path)?.some((each) => /\s-/.test(each)) === false))))
  }

  /** The command `find` or `xargs` runs on the files below these folders */
  private forEach([name = "", ...rest]: string[], { starts, include }: Found, view: CommandView): boolean {
    const args = rest.filter((arg) => arg !== "{}")
    if (WRITERS.has(name)) view.writes.push(...starts.flatMap((start) => this.places(start)).map((path) => join(path, "any")))
    if (!FOR_EACH.has(name) || args.some((arg) => arg.includes("{}")) || !this.quiet(name, args, [], view)) return false
    return namesOnly([name, ...args]) || this.searched(name, starts, { options: new Map(include ? [["include", [include]]] : []), operands: [] }, view, true)
  }

  private contents(name: string, known: Known, read: ReadOptions, view: CommandView, whole: Recursion): boolean {
    if (known.namesOnly) return true
    const patternGiven = ["e", "f", "regexp", "file"].some((each) => read.options.has(each)) || read.options.has("files")
    const files = known.operands === "pattern" && !patternGiven ? read.operands.slice(1) : read.operands
    if (!this.shown((known.reads ?? []).flatMap((each) => read.options.get(each) ?? []), view)) return false
    // Any other value could be a file too
    if (!this.shown([...read.options.values()].flat().filter(Boolean), view, false)) return false
    if (!whole) return this.shown(files, view)
    return this.searched(name, files.length > 0 ? files : ["."], read, view, whole === "links")
  }

  /** @param sure The values are files for certain, so they count as read */
  private shown(files: string[], view: CommandView, sure = true): boolean {
    let fine = true
    for (const file of files) {
      if (file === "-") continue
      const places = this.places(file)
      if (sure) view.reads.push(...places)
      // `git show HEAD:.env` names a file without being a path
      if (isSecretPath(file, this.root) || places.some((path) => isSecretPath(path, this.root) || /^\/dev\/(?!null$|stdin$)/.test(path))) fine = false
    }
    return fine
  }

  /** A search goes through everything below; naming only the folder hid the secrets in it */
  private searched(name: string, folders: string[], read: ReadOptions, view: CommandView, links: boolean): boolean {
    let fine = true
    view.opens = (below, folder) => {
      const files = below.filter((each) => searchable(each, read.options))
      if (name === "rg" && passesOverHidden(read)) return files.filter((each) => !relative(folder, each).split("/").some((part) => part.startsWith(".")) || broughtBack(each, this.home))
      if (name !== "git" || files.length === 0 || read.options.has("untracked")) return files
      const tracked = lookWithGit(["ls-files", "-z", "--", ...files], this.home)?.split("\0")
      return files.filter((each) => tracked?.includes(relative(this.home, each)) !== false)
    }
    // All of them, before the first answer: rules about files want to see every folder
    view.reads.push(...folders.flatMap((folder) => this.places(folder)))
    for (const folder of folders) for (const path of this.places(folder)) {
      if (isSecretPath(folder, this.root) || isSecretPath(path, this.root)) return false
      if (!within(canonicalPath(path), this.home)) return false
      const found = secretsBelow(path, this.root)
      if (found === undefined || (links && linksOutside(path, this.home))) return false
      for (const secret of view.opens(found, path)) {
        this.secrets.add(relative(this.home, secret))
        fine = false
      }
    }
    return fine
  }

  /** An empty file or folder is harmless only where the edit rules would allow it, judged at the real path */
  private create(name: string, args: string[], view: CommandView): boolean {
    const known: Known = name === "mkdir" ? { flags: "pv", values: "m", long: "parents verbose mode=" } : { flags: "acm", long: "no-create" }
    const targets = readOptions(known, args)?.operands
    view.creates = true
    view.writes.push(...(targets ?? []).flatMap((target) => this.places(target)))
    return targets !== undefined && targets.length > 0 && targets.every((target) => this.places(target).every((path) => {
      const at = relative(this.home, canonicalPath(path))
      return at !== "" && !at.startsWith("..") && !isAbsolute(at) && !isProtectedPath(at, this.home) && !isSecretPath(at, this.home)
    }))
  }

  /** ★ Read-only git is only read-only in a repository whose config nobody planted, see env/git.ts */
  private git(args: string[], view: CommandView): boolean {
    let dirs = this.dirs!
    let rest = args
    for (;;) {
      if (rest[0] === "--no-pager" || rest[0] === "-P") rest = rest.slice(1)
      else if (rest[0] === "-C" && rest[1] !== undefined) {
        const into = rest[1]
        dirs = dirs.map((dir) => follow(dir, into))
        rest = rest.slice(2)
      } else break
    }
    const [sub, ...options] = rest
    if (!sub || !dirs.every((dir) => insideOwnRepository(dir, this.home)) || !startsNothing(this.home)) return false
    view.guarded = !startsNothing(this.home, true)
    // These formats ask gpg.program for the signature
    if (options.some((arg) => /%G|%\(signature/.test(arg))) return false
    // Listing forms only: a positional argument creates, a flag like -D deletes
    if (sub === "branch") return options.every((arg) => /^(?:-(?:a|r|v|vv)|--(?:all|remotes|list|show-current|verbose|merged|no-merged)|--(?:sort|format|contains|points-at|merged|no-merged)=.*)$/.test(arg))
    if (sub === "remote") return options.length === 0 || (options.length === 1 && options[0] === "-v") || (options[0] === "get-url" && options.slice(1).every((arg) => !arg.startsWith("-")))
    if (sub === "tag") {
      const listing = options[0] === "-l" || options[0] === "--list"
      return options.length === 0 || (listing && options.slice(1).every((arg) => !arg.startsWith("-") || /^(?:-n\d*|--(?:sort|format|contains|points-at|merged|no-merged)=.*)$/.test(arg)))
    }
    if (sub === "worktree") return options[0] === "list" && options.slice(1).every((arg) => /^(?:-v|-z|--verbose|--porcelain)$/.test(arg))
    // One setting that is no secret; `--list` shows the tokens some tools put there
    if (sub === "config") return options.length < 3 && /^(?:user\.(?:name|email)|core\.\w+|init\.\w+|pull\.\w+|push\.\w+|branch\.[\w./-]+)$/i.test(options.at(-1) ?? "") && (options.length === 1 || /^(?:--get|get)$/.test(options[0]!))
    if (sub === "stash") {
      if (options[0] === "show") return readOptions(GIT_READ_ONLY["diff"]!, options.slice(1)) !== undefined
      return options[0] === "list" && readOptions(GIT_READ_ONLY["log"]!, options.slice(1)) !== undefined
    }
    if (sub === "reflog") return !/^(?:expire|delete|drop|write|exists)$/.test(options[0] ?? "") && readOptions(GIT_READ_ONLY["log"]!, options) !== undefined
    const known = Object.hasOwn(GIT_READ_ONLY, sub) ? GIT_READ_ONLY[sub]! : undefined
    const read = known && readOptions(known, options)
    if (!known || !read) return false
    // `HEAD:src/a.ts`, for rules about files
    view.reads.push(...options.filter((arg) => !arg.startsWith("-") && arg.includes(":")).flatMap((arg) => dirs.map((dir) => follow(dir, arg.slice(arg.indexOf(":") + 1)))))
    const saved = this.dirs
    this.dirs = dirs
    try {
      return this.contents("git", known, read, view, sub === "grep")
    } finally {
      this.dirs = saved
    }
  }

  // ─────────────────────────────────────────── which files? For the user's rules

  /** Of a command that isn't quiet, and of all it runs: `sudo tee x`, `sh -c 'cat x'` */
  private touch(command: ShellCommand, view: CommandView, depth: number): void {
    const { words, scripts, unread } = inside(command, depth)
    view.unread = unread
    for (const each of words) this.files(each, view)
    // A shell of its own: where it goes is over with it
    const { dirs, found } = this
    for (const each of scripts) {
      const inner = this.look(each, undefined, depth + 1)
      view.reads.push(...inner.reads)
      view.writes.push(...inner.writes)
      view.unread ||= inner.unread
    }
    this.dirs = dirs
    this.found = found
  }

  private files([first, ...rest]: Word[], view: CommandView): void {
    if (!first) return
    const args = rest.flatMap((word) => this.value(word) ?? []), at = (values: string[]) => values.flatMap((value) => this.places(value))
    const operands = args.flatMap((arg) => (arg.startsWith("-") ? (arg.includes("=") ? [arg.slice(arg.indexOf("=") + 1)] : []) : [arg]))
    // `X=tee; $X file`: it may do anything with what is named
    if (!isPlain(first)) { view.reads.push(...at(operands)); view.writes.push(...at(operands)); return }
    const name = baseName(first.text), known = Object.hasOwn(READ_ONLY, name) ? READ_ONLY[name]! : undefined
    if (COPIERS.has(name)) {
      // `rsync -t` keeps the times
      const into = name === "rsync" || name === "scp" ? [] : valuesOf(args, "t", "target-directory"), from = into.length > 0 ? operands.filter((each) => !into.includes(each)) : operands.slice(0, -1)
      view.reads.push(...at(from))
      if (name === "mv") view.writes.push(...at(from))
      for (const path of at(into.length > 0 ? into : operands.slice(-1))) {
        if (from.length === 0 || (into.length === 0 && !isFolder(path) && from.length === 1)) { view.writes.push(path); continue }
        // Into a folder: what changes is the file of the same name in there, and `new/.` stands for all it has
        for (const each of from) for (const source of at([each])) {
          const target = /(?:^|\/)\.$/.test(each) || (name === "rsync" && each.endsWith("/")) ? path : join(path, basename(source))
          view.writes.push(...(isFolder(source) ? (filesBelow(source) ?? [source]).map((file) => join(target, relative(source, file))) : [target]))
        }
      }
    } else if (WRITERS.has(name)) view.writes.push(...at(operands))
    else if (name === "sed" || name === "perl") {
      if (args.some((arg) => /^(?:-[a-zA-Z]*i|--in-place)/.test(arg))) view.writes.push(...at(operands))
      else view.reads.push(...at(operands))
    } else if (EDITORS.has(name)) {
      view.reads.push(...at(operands))
      view.writes.push(...at(operands))
    } else if (name === "dd") {
      view.reads.push(...at(args.filter((arg) => arg.startsWith("if=")).map((arg) => arg.slice(3))))
      view.writes.push(...at(args.filter((arg) => arg.startsWith("of=")).map((arg) => arg.slice(3))))
    } else if (name === "find") {
      // With a test in front only some of the files below go, not the folder
      if (args.includes("-delete")) view.writes.push(...at(startsOf(args)).map((path) => (args.some((arg) => /^-(?:i?name|i?path|i?regex|type|newer|size|empty|[mca]time)/.test(arg)) ? join(path, "any") : path)))
    } else if (name === "git") this.gitFiles(args, view)
    else if (PACKERS.has(name)) {
      view.reads.push(...at(operands))
      if (name !== "zip") view.writes.push(...at(valuesOf(args, "C", "directory")))
    } else if (known) {
      const read = readOptions(known, args), pattern = known.operands === "pattern" && !["e", "f", "regexp", "file"].some((each) => read?.options.has(each))
      if (!known.namesOnly && known.operands !== "text" && known.operands !== "none") view.reads.push(...at((read?.operands ?? operands).slice(pattern ? 1 : 0).map((each) => each.replace(/^@/, ""))))
      if (name === "sort") view.writes.push(...at(valuesOf(args, "o", "output")))
    } else if (!["echo", "printf", "cd", "test", "[", "[["].includes(name)) {
      // Unknown: it reads what it is given, `-d @file` and `--env-file=.env` included. A folder
      // says little; most tools are given `.`
      const named = [...operands, ...args.flatMap((arg) => /(?:^|[=,;]|^-\w)@([^;,]+)/.exec(arg)?.[1] ?? [])]
      const files = at(named).filter((path) => !isFolder(path))
      view.reads.push(...files)
      if (/^(?:black|isort|rustfmt|split)$/.test(name) || args.some((arg) => /^--(?:write|fix|in-?place)$/.test(arg) || (arg === "-w" && /^(?:gofmt|goimports|shfmt)$/.test(name)) || (arg === "-i" && /^(?:clang-format|yq)$/.test(name)))) view.writes.push(...at(operands))
      view.writes.push(...at([...valuesOf(args, "o", "output"), ...(name === "wget" ? [...valuesOf(args, "O", "output-document"), ...valuesOf(args, "P", "directory-prefix")] : name === "unzip" ? valuesOf(args, "d", "") : [])]))
    }
  }

  private gitFiles(args: string[], view: CommandView): void {
    let at = 0, dirs = this.dirs ?? []
    while (args[at]?.startsWith("-")) {
      const into = args[at] === "-C" ? args[at + 1] : undefined
      if (into !== undefined) dirs = dirs.map((dir) => follow(dir, into))
      at += args[at] === "-C" || args[at] === "-c" ? 2 : 1
    }
    const sub = args[at] ?? "", rest = args.slice(at + 1), end = rest.indexOf("--")
    const paths = (values: string[]) => values.flatMap((value) => dirs.map((dir) => follow(dir, value)))
    view.reads.push(...paths(rest.filter((arg) => !arg.startsWith("-") && arg.includes(":")).map((arg) => arg.slice(arg.indexOf(":") + 1))))
    if (["diff", "blame", "hash-object"].includes(sub)) view.reads.push(...paths(rest.filter((arg) => !arg.startsWith("-"))))
    if (["checkout", "restore", "rm", "mv", "clean"].includes(sub)) view.writes.push(...paths(end >= 0 ? rest.slice(end + 1) : rest.filter((arg) => !arg.startsWith("-"))))
  }
}

const GLOB_LIMIT = 2_000
const DIRS_LIMIT = 8

interface Found { starts: string[]; include?: string }

function foundBy(args: readonly string[]): Found {
  // Whatever stands in front of the test is done for every file
  const at = args.indexOf("-name"), alone = args.lastIndexOf("-name") === at && !args.some((arg, index) => /^(?:-o|-or|-not|!|,|\()$/.test(arg) || (index < at && /^-(?:print|exec|ls)/.test(arg)))
  return { starts: startsOf(args), ...(at > 0 && alone && args[at + 1] ? { include: args[at + 1]! } : {}) }
}

/** The folders a `find` begins at */
function startsOf(args: readonly string[]): string[] {
  const from = args.findIndex((arg) => !/^-[HLP]$/.test(arg)), rest = from < 0 ? [] : args.slice(from)
  const end = rest.findIndex((arg) => /^[-(!]/.test(arg)), starts = end < 0 ? rest : rest.slice(0, end)
  return starts.length > 0 ? starts : ["."]
}

/** Between `find` and `xargs`: what comes out are lines of what went in */
function passesNames(name: string, args: readonly string[]): boolean {
  if (name === "head" || name === "tail") return args.every((arg) => /^(?:-n|-?\d+|-n\d+)$/.test(arg))
  return name === "sort" || name === "uniq" ? args.every((arg) => /^-[ru]+$/.test(arg)) : /^e?grep$/.test(name) && args.filter((arg) => !arg.startsWith("-")).length === 1 && args.every((arg) => !arg.startsWith("-") || /^-[vEiF]+$/.test(arg))
}

/** The command tells about files without showing what is in them */
function namesOnly([name = "", ...args]: readonly string[]): boolean {
  const known = Object.hasOwn(READ_ONLY, name) ? READ_ONLY[name] : undefined, read = known && readOptions(known, args)
  return known?.namesOnly === true || (name.endsWith("grep") && read !== undefined && ["l", "L", "c", "q", "files-with-matches", "files-without-match", "count", "quiet"].some((each) => read.options.has(each)))
}

/** The values of an option, however they are attached: `-o x`, `-ox`, `-so x`, `--output=x`, `--outp x` */
function valuesOf(args: readonly string[], letter: string, long: string): string[] {
  return args.flatMap((arg, at) => {
    const next = args[at + 1] ?? ""
    if (arg.startsWith("--")) {
      const [name = "", ...value] = arg.split("=")
      return name.length > 3 && `--${long}`.startsWith(name) ? [value.length > 0 ? value.join("=") : next] : []
    }
    const from = arg.startsWith("-") ? arg.indexOf(letter) : -1
    return from > 0 ? [arg.slice(from + 1) || next] : []
  }).filter(Boolean)
}

/** Follow a path as the kernel does: `link/..` is the parent of what the link points to */
function follow(base: string, path: string): string {
  if (!path.split("/").includes("..")) return resolve(base, path)
  let at = isAbsolute(path) ? "/" : base
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue
    at = part === ".." ? dirname(canonicalPath(at)) : join(at, part)
  }
  return at
}

/** "links": and through symlinks into other folders */
type Recursion = boolean | "links"

function recursive(name: string, { options }: ReadOptions): Recursion {
  const has = (...names: string[]) => names.some((each) => options.has(each))
  if (name === "rg") return has("L", "follow") ? "links" : !has("type-list", "files")
  if (name === "diff") return has("r", "recursive") && (has("no-dereference") || "links")
  if (!name.endsWith("grep")) return false
  if (has("R", "dereference-recursive")) return "links"
  return has("r", "recursive") || [...(options.get("d") ?? []), ...(options.get("directories") ?? [])].includes("recurse")
}

/** rg leaves out names with a dot in front unless it is told otherwise; a `-g` can name one */
function passesOverHidden({ options }: ReadOptions): boolean {
  return !["hidden", ".", "g", "glob", "iglob"].some((each) => options.has(each)) && (options.get("u")?.length ?? 0) + (options.get("unrestricted")?.length ?? 0) < 2
}

/** A line like `!.env` in an ignore file makes rg read a hidden file after all */
function broughtBack(secret: string, home: string): boolean {
  const names = relative(home, secret).split("/")
  for (let dir = dirname(secret); within(dir, home); dir = dirname(dir)) for (const file of [".gitignore", ".ignore", ".rgignore"]) {
    let text = ""
    try { text = readFileSync(join(dir, file), "utf8") } catch { continue }
    if (text.split("\n").some((line) => line.startsWith("!") && names.some((name) => new Bun.Glob(line.slice(1).trim().replace(/\/+$/, "").split("/").at(-1) || "*").match(name)))) return true
  }
  return false
}

/** Would the search open this file? Only `--include` and the like are taken into account, never a guess */
function searchable(path: string, options: Map<string, string[]>): boolean {
  const name = basename(path)
  const matches = (glob: string) => new Bun.Glob(glob).match(name)
  const include = options.get("include") ?? []
  if (include.length > 0 && !include.some(matches)) return false
  if ((options.get("exclude") ?? []).some(matches)) return false
  const parts = path.split("/").slice(0, -1)
  if ((options.get("exclude-dir") ?? []).some((glob) => parts.some((part) => new Bun.Glob(glob).match(part)))) return false
  const globs = [...(options.get("g") ?? []), ...(options.get("glob") ?? [])]
  const wanted = globs.filter((glob) => !glob.startsWith("!"))
  return wanted.length === 0 || wanted.some((glob) => glob.includes("/") || matches(glob))
}

/** Other people's files: test keys in there are nobody's secret, and there are many */
const THIRD_PARTY = new Set([".git", "node_modules", "site-packages"])
const WALK_LIMIT = 30_000
const WALK_KEPT_MS = 5_000
let walked: { dir: string; at: number; files: string[] | undefined; links: Set<string> } | undefined

/** Files below that may hold secrets. undefined = too many files to look at */
export function secretsBelow(dir: string, root: string): string[] | undefined {
  // Only links are followed: that costs a look at the disk each, and there can be thousands of files
  return filesBelow(dir)?.filter((path) => (walked?.links.has(path) ? isSecretPath(path, root) : hasSecretName(path) && isSecretPath(path, root, path)))
}

/** Every file below, other people's packages left out. undefined = too many */
export function filesBelow(dir: string): string[] | undefined {
  if (!walked || walked.dir !== dir || performance.now() - walked.at > WALK_KEPT_MS) {
    const links = new Set<string>()
    walked = { dir, files: walk(dir, links), links, at: performance.now() }
  }
  return walked.files
}

function linksOutside(dir: string, home: string): boolean {
  filesBelow(dir)
  return [...(walked?.links ?? [])].some((path) => !within(canonicalPath(path), home))
}

function isFolder(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true
}

function walk(dir: string, links: Set<string>): string[] | undefined {
  const found: string[] = [], queue = [dir]
  let seen = 0
  while (queue.length > 0) {
    const at = queue.pop()!
    let entries
    try { entries = readdirSync(at, { withFileTypes: true }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOTDIR") found.push(at)
      // Not there or not ours to read: the command won't get further either
      continue
    }
    for (const entry of entries) {
      if (++seen > WALK_LIMIT) return undefined
      const path = join(at, entry.name)
      if (entry.isDirectory()) { if (!THIRD_PARTY.has(entry.name)) queue.push(path) }
      else {
        found.push(path)
        if (entry.isSymbolicLink()) links.add(path)
      }
    }
  }
  return found
}
