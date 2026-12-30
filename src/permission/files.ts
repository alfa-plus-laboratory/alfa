/**
 * Names in a command line → files: as the kernel follows a path, as the shell expands a
 * wildcard, and what a search below a folder comes across. No verdict in here, and nothing
 * that throws because of a strange name.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve } from "node:path"
import { canonicalPath, isNetworkPath, within } from "../fs/guard.ts"
import type { ReadOptions } from "./options.ts"

/** More names than this are nothing to decide about one by one */
export const MANY = 2_000

/** World-readable by design. ⚠ /proc is in here only because secrets.ts knows its private files */
const SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/opt", "/etc", "/proc", "/sys", "/dev/null", "/dev/stdin", "/System", "/Library", "/private/etc", "/nix/store"]
export const ofTheSystem = (path: string): boolean => SYSTEM.some((dir) => within(path, dir))

const WINDOWS = process.platform === "win32"

/**
 * A path as Git Bash understands it: `/c/x`, which `pwd` prints there, is `C:/x`, and `/tmp` the
 * folder for temporary files. ⚠ Any other that begins with a slash lies wherever Git was installed.
 */
export function ofGitBash(path: string): string {
  return path.replace(/^\/tmp(?=\/|$)/, () => tmpdir()).replace(/^(?:(?:\/cygdrive)?\/([a-z])|([a-z]):)(?=[\\/]|$)/i, (_, slash: string | undefined, colon: string) => `${(slash ?? colon).toUpperCase()}:`).replace(/^[A-Z]:$/, "$&/")
}

/** A word of a shell line as a path. `link/..` is the parent of what the link points to */
export function follow(base: string, word: string): string {
  const path = WINDOWS ? ofGitBash(word) : word
  if (!path.split("/").includes("..")) return resolve(base, path)
  const front = frontOf(path)
  let at = front === "" ? base : front
  for (const part of path.slice(front.length).split("/")) {
    if (part === "" || part === ".") continue
    at = part === ".." ? dirname(canonicalPath(at)) : join(at, part)
  }
  return at
}

/** What makes it an absolute path: `/`, on Windows `C:/` */
const frontOf = (path: string): string => (WINDOWS ? /^(?:[a-z]:)?[\\/]/i : /^\//).exec(path)?.[0] ?? ""

export function isFolder(path: string): boolean {
  try { return !isNetworkPath(path) && statSync(path).isDirectory() } catch { return false }
}

/** A device, a pipe or a socket: whoever reads it may wait for ever, take something away from it, or be connected */
export function isDevice(path: string, real = canonicalPath(path)): boolean {
  // The command's own input, wherever that leads for alfa
  if (path === "/dev/null" || path === "/dev/stdin") return false
  if ([path, real].some((each) => within(each, "/dev") && each !== "/dev" && each !== "/dev/null")) return true
  const stat = statSync(path, { throwIfNoEntry: false })
  return stat !== undefined && !stat.isFile() && !stat.isDirectory()
}

/**
 * For one name, without a slash in it. ⚠ How many `?` an `é` takes depends on the locale, one or
 * two, so in a name that isn't ASCII only the ends of the pattern count.
 */
function nameMatcher(glob: string): (name: string) => boolean {
  const pieces = glob.match(/\[(?:\[:\w+:\]|[^\]])+\]|[\s\S]/g) ?? []
  const source = `^${pieces.map((piece) => {
    if (piece === "*") return ".*"
    // `[[:alpha:]]` is any letter for one program and something else for the next
    if (piece === "?" || piece.startsWith("[[")) return "."
    return piece.length > 1 ? `[${piece.slice(1, -1).replace(/^!/, "^").replaceAll("\\", "\\\\")}]` : piece.replace(/[.+^${}()|[\]\\]/, "\\$&")
  }).join("")}$`
  let usual: RegExp
  // `[z-a]`
  try { usual = new RegExp(source, "su") } catch { return () => false }
  const ends = glob.split(/[*?[\]]/), wild = ends.length > 1
  return (name) => usual.test(name) || (wild && /[^\0-\x7f]/.test(name) && name.startsWith(ends[0]!) && name.endsWith(ends.at(-1)!))
}

/** Stands for bytes that are no text. Such a name leads nowhere from here, so nothing can be said about its file */
const NO_TEXT = "\ufffd"

/** The names the shell puts in place of a pattern. undefined = too many, or some that are no text */
export function expand(pattern: string, dir: string, limit = MANY): string[] | undefined {
  if (isNetworkPath(pattern)) return undefined
  const front = frontOf(pattern)
  let found = [front], wild = false
  for (const part of pattern.slice(front.length).split("/").filter(Boolean)) {
    if (!/[*?[]/.test(part)) {
      found = found.map((front) => `${front}${part}/`)
      // `packages/*/package.json` with a README.md in packages
      if (wild) found = found.filter((each) => existsSync(follow(dir, each)))
      continue
    }
    wild = true
    const matches = nameMatcher(part), hidden = /^[.[]/.test(part)
    // `**` is any number of folders for zsh and, if it is told so, for bash
    if (part === "**") found = found.flatMap((front) => [front, ...(filesBelow(follow(dir, front))?.folders ?? []).map((path) => `${front}${relative(follow(dir, front), path)}/`)])
    const names = found.flatMap((front) => entries(follow(dir, front)).map((each) => each.name).filter((each) => matches(each) && (hidden || !each.startsWith("."))).map((each) => `${front}${each}/`))
    found = part === "**" ? [...new Set([...found, ...names])] : names
    if (found.length > limit || found.some((each) => each.includes(NO_TEXT))) return undefined
  }
  return found.map((each) => each.replace(/(.)\/$/, "$1"))
}

function entries(dir: string) {
  try { return readdirSync(dir, { withFileTypes: true }) } catch { return [] }
}

export interface Below {
  /** Files, and the folders that aren't looked into */
  files: string[]
  folders: string[]
  links: Set<string>
}

/** Other people's files: test keys in there are nobody's secret, and there are many. Whether a rule is about them is asked for the folder */
export const THIRD_PARTY: ReadonlySet<string> = new Set([".git", "node_modules", "site-packages"])
const WALK_LIMIT = 30_000

/** What is below a folder; for a file the file itself. undefined = too many, or names that are no text */
export function filesBelow(dir: string): Below | undefined {
  if (!isFolder(dir)) return { files: existsSync(dir) ? [dir] : [], folders: [], links: new Set() }
  const below: Below = { files: [], folders: [], links: new Set() }, queue = [dir]
  let seen = 0
  while (queue.length > 0) {
    const at = queue.pop()!
    // Not there or not ours to read: the command won't get further either
    for (const entry of entries(at)) {
      if (++seen > WALK_LIMIT || entry.name.includes(NO_TEXT)) return undefined
      const path = join(at, entry.name)
      if (entry.isDirectory()) below.folders.push(path)
      if (entry.isDirectory() && !THIRD_PARTY.has(entry.name)) { queue.push(path); continue }
      below.files.push(path)
      if (entry.isSymbolicLink()) below.links.add(path)
    }
  }
  return below
}

/** What `rg -t` stands for. Another type may well be one that `.env` belongs to. Not java: it has *.properties in it */
const TYPES: Record<string, string[]> = {
  ts: ["*.ts", "*.tsx", "*.cts", "*.mts"], js: ["*.js", "*.jsx", "*.cjs", "*.mjs", "*.vue"], py: ["*.py", "*.pyi"], go: ["*.go"], rust: ["*.rs"], css: ["*.css", "*.scss"],
}

/**
 * Which files a search through a folder leaves out for certain. Only three cases, because a
 * finer model of what grep and rg combine was wrong where it mattered: names given as `*.ts`
 * and nothing that adds others, names with a dot in front, which rg passes over, and what grep
 * is told to exclude by its plain name.
 */
export function leavesOut(name: string, { options }: Pick<ReadOptions, "options">): (file: string, folder: string) => boolean {
  const types = ["t", "type"].flatMap((each) => options.get(each) ?? []).flatMap((type) => (Object.hasOwn(TYPES, type) ? TYPES[type]! : ["?"]))
  const wanted = [...["include", "g", "glob"].flatMap((each) => options.get(each) ?? []).filter((glob) => !glob.startsWith("!")), ...types]
  const plain = (option: string) => (options.get(option) ?? []).filter((each) => !/[*?[\\]/.test(each)), folders = plain("exclude-dir")
  const inFolder = (file: string, folder: string) => relative(folder, file).split("/").some((part, at, { length }) => folders.includes(part) && (at < length - 1 || isFolder(file)))
  // With an --exclude in front of it, grep also searches what neither of the two names
  if (wanted.length > 0 && wanted.every((glob) => /^\*\.\w+$/.test(glob)) && !options.has("exclude")) return (file, folder) => (!wanted.some((glob) => file.endsWith(glob.slice(1))) && !THIRD_PARTY.has(basename(file))) || inFolder(file, folder)
  // Next to an --include the last of the two that fits counts. --exclude is about files: grep goes into a folder of that name
  if (name !== "rg") return (file, folder) => (wanted.length === 0 && plain("exclude").includes(basename(file)) && !isFolder(file)) || inFolder(file, folder)
  if (wanted.length > 0 || options.has("hidden")) return () => false
  return (file, folder) => relative(folder, file).split("/").some((part) => part.startsWith(".")) && !broughtBack(file)
}

/** A line like `!.env` in an ignore file, in any folder above too, makes rg read a hidden file after all */
function broughtBack(file: string): boolean {
  const names = file.split("/")
  const about = (line: string) => {
    const last = basename(line.slice(1).trim())
    return line.startsWith("!") && (names.includes(last) || !/^[\w.-]+$/.test(last))
  }
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    for (const each of [".gitignore", ".ignore", ".rgignore", ".git/info/exclude"]) {
      try { if (readFileSync(join(dir, each), "utf8").split("\n").some(about)) return true } catch { /* there is none */ }
    }
    if (dir === dirname(dir)) return false
  }
}
