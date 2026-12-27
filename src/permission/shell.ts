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
import { existsSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { canonicalPath, within } from "../fs/guard.ts"
import { baseName, harmlessRedirect, INDIRECT_EXEC, scan, SHELL_RUNNERS, type ScanResult } from "../tool/bash/scan.ts"
import type { Redirect, ShellCommand, Word } from "../tool/bash/parse.ts"
import type { AskInput } from "../tool/types.ts"
import { isProtectedPath } from "./auto/protected.ts"
import { hasSecretName, isSecretPath } from "./auto/secrets.ts"
import { findOnlyLooks, GIT_READ_ONLY, READ_ONLY, readOptions, VERSIONED, type Known } from "./options.ts"

export interface CommandView {
  command: ShellCommand
  quiet: boolean
  /** Quiet, and creates files or folders in the workspace (mkdir, touch) */
  creates: boolean
  /** Files whose contents it shows, at their real place. Folders if it goes through all of them */
  reads: string[]
  /** Files it writes, moves or deletes */
  writes: string[]
  /** Those among them that a redirect writes; undefined = can't be told */
  redirected: Array<string | undefined>
  /** It reads or writes something whose name can't be told from the text */
  unclear: boolean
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
  const place = new Place(workdir, root)
  const commands = result.commands.map((command) => place.look(command))
  const plainForms = !["background", "function", "heredoc", "process-substitution", "arithmetic", "ansi-quote"].some((form) => result.forms.has(form as never))
  const quiet = posix && result.complete && plainForms && commands.length > 0 && commands.every((each) => each.quiet)
  const all = commands.flatMap((each) => each.reads)
  return {
    text, posix, scan: result, commands, quiet,
    creates: commands.some((each) => each.creates),
    outside: [...new Set(all.map(canonicalPath).filter((path) => !within(path, place.home) && !SYSTEM.some((dir) => within(path, dir))))],
    secrets: [...place.secrets],
  }
}

/** World-readable by design. ⚠ /proc is in here only because secrets.ts knows its private files */
const SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/opt", "/etc", "/proc", "/sys", "/dev/null", "/dev/stdin", "/System", "/Library", "/private/etc", "/nix/store"]

/** Commands that change the files they are given; mv, cp and the like are in `files` below */
const WRITERS: ReadonlySet<string> = new Set(["rm", "rmdir", "unlink", "shred", "touch", "mkdir", "truncate", "tee", "chmod", "chown", "chgrp", "sponge"])

class Place {
  readonly home: string
  /** Folders the command may be in. `cd a; ls` runs in both, because cd can fail. undefined = anywhere */
  private dirs: string[] | undefined
  readonly secrets = new Set<string>()

  constructor(workdir: string, private readonly root: string) {
    this.home = canonicalPath(root)
    this.dirs = [workdir]
  }

  look(command: ShellCommand): CommandView {
    const view: CommandView = { command, quiet: false, creates: false, reads: [], writes: [], redirected: [], unclear: false }
    const redirectsFine = command.redirects.map((redirect) => this.redirect(redirect, view)).every(Boolean)
    const [name, ...rest] = command.words
    if (!name) {
      // `> file` alone, or `X=1`: an assignment changes what later commands do
      view.quiet = redirectsFine && command.assignments.length === 0
      return view
    }
    const known = rest.map((word) => this.value(word))
    if (known.some((value) => value === undefined)) view.unclear = true
    const args = known.flatMap((value) => value ?? [])
    const title = name.literal && !name.glob && !name.tilde ? name.text : undefined
    if (title === undefined) { view.unclear = true; return view }
    this.files(baseName(title), args, view)
    if (title === "cd") {
      view.quiet = redirectsFine && command.assignments.length === 0 && this.changeDirectory(rest, known)
      return view
    }
    if (title === "pushd" || title === "popd") this.dirs = undefined
    if (!redirectsFine || command.assignments.length > 0 || view.unclear || this.dirs === undefined) {
      // `[ -z "$CI" ]` shows nothing of the variable
      const testing = redirectsFine && command.assignments.length === 0 && (title === "[" || title === "test") &&
        rest.every((word) => word.literal || (word.quoted && word.parts.every((part) => !("hidden" in part))))
      // What `echo "$(date)"` shows is what the command inside shows, and that one is judged itself
      const telling = redirectsFine && command.assignments.length === 0 && (title === "echo" || (title === "printf" && rest[0]?.literal === true)) &&
        rest.every((word) => word.parts.every((part) => "text" in part || ("hidden" in part && /^(?:`|\$\((?!\())/.test(part.hidden))))
      if (!testing && !telling) { this.remember(title, args, view); return view }
    }
    // A wildcard is the names it finds, or itself if it finds none. In `grep -r *.txt` that
    // decides whether a folder is named or all of them are searched, so both have to be quiet
    const found = known.flatMap((value) => (value && value.length > 1 ? value.slice(1) : value ?? []))
    view.quiet = this.quiet(title, args, rest, view) && (found.length === args.length || this.quiet(title, found, rest, view))
    this.remember(title, args, view)
    return view
  }

  /** For rules about files: what a reading command names, if its options couldn't be told apart */
  private remember(name: string, args: string[], view: CommandView): void {
    if (view.quiet || view.reads.length > 0 || !Object.hasOwn(READ_ONLY, name)) return
    const known = READ_ONLY[name]!
    if (known.namesOnly || known.operands === "text" || known.operands === "none") return
    view.reads.push(...args.filter((arg) => !arg.startsWith("-")).flatMap((arg) => this.places(arg)))
  }

  /** @returns whether it leaves files alone */
  private redirect(redirect: Redirect, view: CommandView): boolean {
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
    const target = rest.length === 0 ? homedir() : rest.length === 1 && known[0]?.length === 1 && known[0][0] !== "-" ? known[0][0] : undefined
    if (target === undefined || this.dirs === undefined) { this.dirs = undefined; return false }
    const next = new Set(this.dirs)
    for (const dir of this.dirs) {
      next.add(canonicalPath(resolve(dir, target)))
      next.add(follow(dir, target))
    }
    this.dirs = next.size > 8 ? undefined : [...next]
    return this.dirs !== undefined
  }

  /**
   * The texts the program gets for a word. A wildcard in the last component is expanded as
   * the shell does it; one in a folder's name isn't, because what it reaches depends on the
   * disk at that moment, and a check whose answer changes with the disk is no check.
   */
  private value(word: Word): string[] | undefined {
    if (word.tilde === "other") return undefined
    let text = ""
    for (const part of word.parts) {
      if ("text" in part) text += part.text
      else if ("variable" in part && part.variable === "HOME" && !/\s/.test(homedir())) text += homedir()
      else if ("variable" in part && part.variable === "PWD" && this.dirs?.length === 1 && !/\s/.test(this.dirs[0]!)) text += this.dirs[0]
      else return undefined
    }
    if (word.tilde === "home") text = homedir() + text.slice(1)
    if (!word.glob || (text.startsWith("-") && !text.includes("="))) return [text]
    const at = text.startsWith("-") ? text.indexOf("=") + 1 : 0
    const pattern = text.slice(at)
    if (/[*?[]/.test(dirname(pattern)) || this.dirs === undefined) return undefined
    // ★ The name as the shell passes it on, so a file called `-delete` is seen to be an option
    const hits: string[] = [text]
    const scan = { dot: !/^[*?]/.test(basename(pattern)), onlyFiles: false, followSymlinks: false }
    try {
      for (const dir of isAbsolute(pattern) ? ["/"] : this.dirs) {
        for (const hit of new Bun.Glob(isAbsolute(pattern) ? pattern.slice(1) : pattern).scanSync({ cwd: dir, ...scan })) {
          if (hits.push(isAbsolute(pattern) ? `/${hit}` : hit) > GLOB_LIMIT) return undefined
        }
      }
    } catch {
      return undefined
    }
    return hits
  }

  private places(value: string): string[] {
    return (this.dirs ?? []).map((dir) => follow(dir, value))
  }

  /** What known file commands read and write, for the user's rules about files */
  private files(name: string, args: string[], view: CommandView): void {
    const operands = args.flatMap((arg) => (arg.startsWith("-") ? (arg.includes("=") ? [arg.slice(arg.indexOf("=") + 1)] : []) : [arg]))
    if (["mv", "cp", "ln", "install", "rsync", "scp"].includes(name)) {
      const from = operands.slice(0, -1).flatMap((value) => this.places(value))
      const to = operands.slice(-1).flatMap((value) => this.places(value))
      if (name === "mv") view.writes.push(...from)
      else view.reads.push(...from)
      // Into a folder: what changes is the file of the same name in there
      view.writes.push(...to.flatMap((path) => (isFolder(path) && from.length > 0 ? from.map((each) => join(path, basename(each))) : [path])))
    } else if (WRITERS.has(name)) view.writes.push(...operands.flatMap((value) => this.places(value)))
    else if (name === "sed" || name === "perl") {
      const files = operands.slice(1).flatMap((value) => this.places(value))
      if (args.some((arg) => /^(?:-[a-zA-Z]*i|--in-place)/.test(arg))) view.writes.push(...files)
      else view.reads.push(...files)
    } else if (name === "dd") {
      view.reads.push(...args.filter((arg) => arg.startsWith("if=")).flatMap((arg) => this.places(arg.slice(3))))
      view.writes.push(...args.filter((arg) => arg.startsWith("of=")).flatMap((arg) => this.places(arg.slice(3))))
    } else if (name === "awk" || name === "less" || name === "more" || name === "base64" || name === "xxd") {
      view.reads.push(...operands.flatMap((value) => this.places(value)))
    }
  }

  private quiet(name: string, args: string[], words: Word[], view: CommandView): boolean {
    if (name === "[" || name === "test") {
      // `-v a[$(cmd)]` runs cmd, quoted or not; in zsh `a[$(cmd)] -eq 0` does too
      return !args.some((arg) => arg === "-v" || arg === "-R" || /\[.*[$`]/s.test(arg)) && (name === "test" || args.at(-1) === "]")
    }
    if (name === "echo") return true
    if (name === "printf") return args.length > 0 && !args[0]!.startsWith("-") && !/%[^a-zA-Z%]*[hlLjtz]*n/.test(args[0]!)
    if (name === "date") return args.every((arg, index) => /^(?:\+|-u$|-R$|-I[a-z]*$|--(?:utc|universal|rfc-email|rfc-3339=|iso-8601|date=)|-d.)/.test(arg) || args[index - 1] === "-d" || arg === "-d")
    if (name === "pmset") return args.length === 2 && args[0] === "-g" && ["batt", "therm"].includes(args[1]!)
    if (name === "find") return findOnlyLooks(args)
    if (name === "sed") return this.sedPrints(args, view)
    if (name === "git") return this.git(args, view)
    if (name === "mkdir" || name === "touch") return this.create(name, args, view)
    if (VERSIONED.has(name) && args.length === 1 && (/^(?:--version|-V)$/.test(args[0]!) || (args[0] === "-v" && ["node", "npm", "pnpm", "yarn", "bun"].includes(name)) || (args[0] === "version" && ["go", "docker"].includes(name)))) return true
    const known = Object.hasOwn(READ_ONLY, name) ? READ_ONLY[name]! : undefined
    if (!known) return false
    const read = readOptions(known, args)
    if (!read) return false
    if (known.operands === "none" && read.operands.length > 0) return false
    if (known.operands === "text") return true
    // `uniq in out` writes `out`
    if (name === "uniq" && read.operands.length > 1) return false
    if (name === "jq" && /\benv\b|\$ENV|\b(?:include|import|input_filename|debug|halt_error)\b/.test(words.map((word) => word.text).join(" "))) return false
    // Given a folder, diff shows the files in it without being told to, and with -N against nothing
    const folders = name === "diff" && read.operands.some((each) => this.places(each).some(isFolder))
    return this.contents(known, read, view, recursive(name, read) || (folders && "links"))
  }

  /** `sed -n '10,20p' file`, the one form that is only reading. The language itself can run commands */
  private sedPrints(args: string[], view: CommandView): boolean {
    if (args[0] !== "-n" || !/^(?:(?:\d+|\$)(?:,(?:\d+|\$|\+\d+))?p;?\s*)+$/.test(args[1] ?? "") || args.slice(2).some((arg) => arg.startsWith("-"))) return false
    return this.shown(args.slice(2), view)
  }

  private contents(known: Known, read: { options: Map<string, string[]>; operands: string[] }, view: CommandView, whole: Recursion): boolean {
    if (known.namesOnly) return true
    const patternGiven = ["e", "f", "regexp", "file"].some((name) => read.options.has(name)) || read.options.has("files")
    const files = known.operands === "pattern" && !patternGiven ? read.operands.slice(1) : read.operands
    // A value can be a file too: `--exclude-from`, `-f`
    if (!this.shown([...read.options.values()].flat().filter(Boolean), view, false)) return false
    if (!whole) return this.shown(files, view)
    return this.searched(files.length > 0 ? files : ["."], read, view, whole === "links")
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
  private searched(folders: string[], read: { options: Map<string, string[]> }, view: CommandView, links: boolean): boolean {
    let fine = true
    // All of them, before the first answer: rules about files want to see every folder
    view.reads.push(...folders.flatMap((folder) => this.places(folder)))
    for (const folder of folders) for (const path of this.places(folder)) {
      if (isSecretPath(folder, this.root) || isSecretPath(path, this.root)) return false
      if (!within(canonicalPath(path), this.home)) return false
      const found = secretsBelow(path)
      if (found === undefined || (links && linksOutside(path, this.home))) return false
      for (const secret of found.filter((each) => searchable(each, read.options))) {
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
    return targets !== undefined && targets.length > 0 && targets.every((target) => this.places(target).every((path) => {
      const inside = relative(this.home, canonicalPath(path))
      return inside !== "" && !inside.startsWith("..") && !isAbsolute(inside) && !isProtectedPath(inside, this.home) && !isSecretPath(inside, this.home)
    }))
  }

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
    if (!sub || !dirs.every((dir) => readsOwnRepository(dir, this.home))) return false
    // Listing forms only: a positional argument creates, a flag like -D deletes
    if (sub === "branch") return options.every((arg) => /^(?:-(?:a|r|v|vv)|--(?:all|remotes|list|show-current|verbose|merged|no-merged)|--(?:sort|format|contains|points-at|merged|no-merged)=.*)$/.test(arg))
    if (sub === "remote") return options.length === 0 || (options.length === 1 && options[0] === "-v") || (options[0] === "get-url" && options.slice(1).every((arg) => !arg.startsWith("-")))
    if (sub === "tag") {
      const listing = options[0] === "-l" || options[0] === "--list"
      return options.length === 0 || (listing && options.slice(1).every((arg) => !arg.startsWith("-") || /^(?:-n\d*|--(?:sort|format|contains|points-at|merged|no-merged)=.*)$/.test(arg)))
    }
    if (sub === "stash") return options[0] === "list" && readOptions(GIT_READ_ONLY["log"]!, options.slice(1)) !== undefined
    const known = Object.hasOwn(GIT_READ_ONLY, sub) ? GIT_READ_ONLY[sub]! : undefined
    const read = known && readOptions(known, options)
    if (!known || !read) return false
    // `HEAD:src/a.ts`, for rules about files
    view.reads.push(...options.filter((arg) => !arg.startsWith("-") && arg.includes(":")).flatMap((arg) => dirs.map((dir) => follow(dir, arg.slice(arg.indexOf(":") + 1)))))
    // %G asks gpg.program for the signature
    if (options.some((arg) => arg.includes("%G"))) return false
    const saved = this.dirs
    this.dirs = dirs
    try {
      return this.contents(known, read, view, sub === "grep")
    } finally {
      this.dirs = saved
    }
  }
}

const GLOB_LIMIT = 2_000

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

function recursive(name: string, { options }: { options: Map<string, string[]> }): Recursion {
  const has = (...names: string[]) => names.some((each) => options.has(each))
  if (name === "rg") return has("L", "follow") ? "links" : !has("type-list", "files")
  if (name === "diff") return has("r", "recursive") && (has("no-dereference") || "links")
  if (!name.endsWith("grep")) return false
  if (has("R", "dereference-recursive")) return "links"
  return has("r", "recursive") || [...(options.get("d") ?? []), ...(options.get("directories") ?? [])].includes("recurse")
}

/**
 * ★ Read-only git is only read-only with a config nobody planted. The workspace's own
 *   `.git/config` is written locally by clone and never comes from the remote, but a
 *   repository can commit a directory that *is* a bare repository (`vendor.git/` with
 *   HEAD, objects/, config). `cd vendor.git && git diff` then reads that config, and
 *   `diff.external` or a textconv driver runs whatever it names. So git is quiet only when
 *   the repository it will find is the workspace's own: nothing between the folder and the
 *   root looks like a git directory, and `--git-dir` and `--work-tree` aren't used.
 */
function readsOwnRepository(workdir: string, home: string): boolean {
  let dir = canonicalPath(workdir)
  if (!within(dir, home)) return false
  while (dir !== home) {
    if (existsSync(join(dir, ".git")) || looksLikeGitDir(dir)) return false
    dir = dirname(dir)
  }
  // Without a .git here git would search above, in a repository that isn't this one
  return existsSync(join(home, ".git"))
}

function looksLikeGitDir(dir: string): boolean {
  return existsSync(join(dir, "HEAD")) && existsSync(join(dir, "objects")) && existsSync(join(dir, "refs"))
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
export function secretsBelow(dir: string): string[] | undefined {
  // Only links are followed: that costs a look at the disk each, and there can be thousands of files
  return filesBelow(dir)?.filter((path) => (walked?.links.has(path) ? isSecretPath(path, dir) : hasSecretName(path)))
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

/**
 * The command inside a wrapper, for the user's rules: `sudo rm x` is an `rm x`.
 *
 * ⚠ Only for rules that refuse or ask. Every ending of the line counts, because which word
 *   belongs to the wrapper (`sudo -u bob rm x`, `timeout 5 rm x`) isn't known; that may ask
 *   once too often, and must never allow anything.
 */
export function unwrapped(command: ShellCommand, depth = 0): Array<{ words: string[]; text: string }> {
  const words = command.words.map((word) => word.text)
  const forms = [{ words, text: command.words.map((word) => word.raw).join(" ") }, { words, text: words.join(" ") }]
  const name = baseName(words[0] ?? "")
  if (name !== words[0]) forms.push({ words: [name, ...words.slice(1)], text: [name, ...words.slice(1)].join(" ") })
  if (depth > 4) return forms
  if (INDIRECT_EXEC.has(name) || name === "time") {
    for (let at = 1; at < words.length; at++) forms.push({ words: words.slice(at), text: words.slice(at).join(" ") })
  }
  if (name === "find") {
    const at = words.findIndex((word) => /^-(?:exec|ok)(?:dir)?$/.test(word))
    if (at > 0) forms.push({ words: words.slice(at + 1), text: words.slice(at + 1).join(" ") })
  }
  const script = SHELL_RUNNERS.has(name) ? words[words.findIndex((word) => /^-[a-z]*c$/.test(word)) + 1] : name === "eval" ? words.slice(1).join(" ") : undefined
  if (script && script !== words[0]) for (const inner of scan(script).commands) forms.push(...unwrapped(inner, depth + 1))
  const runner = words.findIndex((word) => SHELL_RUNNERS.has(baseName(word)))
  if (runner > 0 && forms.length > 2) {
    const at = words.findIndex((word, index) => index > runner && /^-[a-z]*c$/.test(word))
    if (at > 0 && words[at + 1]) for (const inner of scan(words[at + 1]!).commands) forms.push(...unwrapped(inner, depth + 1))
  }
  return forms
}
