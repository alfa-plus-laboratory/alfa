/**
 * Names in a command line → files: as the kernel follows a path, as the shell expands a
 * wildcard, and what a search below a folder comes across. No verdict in here, and nothing
 * that throws because of a strange name; quiet.ts and shell.ts ask their questions with it.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { canonicalPath, within } from "../fs/guard.ts"
import type { ReadOptions } from "./options.ts"

/** More names than this are nothing to decide about one by one */
export const MANY = 2_000

/** World-readable by design. ⚠ /proc is in here only because secrets.ts knows its private files */
const SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/opt", "/etc", "/proc", "/sys", "/dev/null", "/dev/stdin", "/System", "/Library", "/private/etc", "/nix/store"]
export const ofTheSystem = (path: string): boolean => SYSTEM.some((dir) => within(path, dir))

/** `link/..` is the parent of what the link points to */
export function follow(base: string, path: string): string {
  if (!path.split("/").includes("..")) return resolve(base, path)
  let at = isAbsolute(path) ? "/" : base
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue
    at = part === ".." ? dirname(canonicalPath(at)) : join(at, part)
  }
  return at
}

export function isFolder(path: string): boolean {
  try { return statSync(path).isDirectory() } catch { return false }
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
 * For one name, without a slash in it. ⚠ From a bracket on everything matches: classes like
 * `[[:alpha:]]` differ between programs, and too many files is the safe mistake. The same for a
 * name that isn't ASCII: how many `?` an `é` takes depends on the locale, one or two. There only
 * the ends of the pattern count.
 */
export function nameMatcher(glob: string): { test(name: string): boolean } {
  const at = glob.indexOf("["), known = at < 0 ? glob : glob.slice(0, at)
  const usual = new RegExp(`^${known.replaceAll(/[.+^${}()|\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}${at < 0 ? "" : ".*"}$`, "su")
  const ends = known.split(/[*?]/), wild = ends.length > 1 || at >= 0
  return { test: (name) => usual.test(name) || (wild && /[^\0-\x7f]/.test(name) && name.startsWith(ends[0]!) && name.endsWith(at < 0 ? ends.at(-1)! : "")) }
}

/** Stands for bytes that are no text. Such a name leads nowhere from here, so nothing can be said about its file */
const NO_TEXT = "\ufffd"

/** The names the shell puts in place of a pattern. undefined = too many, or some that are no text */
export function expand(pattern: string, dir: string): string[] | undefined {
  let found = [isAbsolute(pattern) ? "/" : ""]
  for (const part of pattern.split("/").filter(Boolean)) {
    if (!/[*?[]/.test(part)) { found = found.map((front) => `${front}${part}/`); continue }
    const name = nameMatcher(part)
    found = found.flatMap((front) => entries(resolve(dir, front)).map((each) => each.name).filter((each) => name.test(each) && (!each.startsWith(".") || /^[.[]/.test(part))).map((each) => `${front}${each}/`))
    if (found.length > MANY || found.some((each) => each.includes(NO_TEXT))) return undefined
  }
  return found.map((each) => each.replace(/(.)\/$/, "$1"))
}

function entries(dir: string) {
  try { return readdirSync(dir, { withFileTypes: true }) } catch { return [] }
}

export interface Below {
  /** Files, and the folders that aren't looked into */
  files: string[]
  /** All folders, one behind the one it is in */
  folders: Set<string>
  links: Set<string>
}

/** Other people's files: test keys in there are nobody's secret, and there are many */
const THIRD_PARTY = new Set([".git", "node_modules", "site-packages"])
const WALK_LIMIT = 30_000
const WALK_KEPT_MS = 5_000
let walked: { dir: string; at: number; below: Below | undefined } | undefined

/** What is below a folder; for a file the file itself. undefined = too many, or names that are no text */
export function filesBelow(dir: string): Below | undefined {
  if (walked?.dir !== dir || performance.now() - walked.at > WALK_KEPT_MS) walked = { dir, below: walk(dir), at: performance.now() }
  return walked.below
}

function walk(dir: string): Below | undefined {
  if (!isFolder(dir)) return { files: existsSync(dir) ? [dir] : [], folders: new Set(), links: new Set() }
  const below: Below = { files: [], folders: new Set(), links: new Set() }, queue = [dir]
  let seen = 0
  while (queue.length > 0) {
    const at = queue.pop()!
    // Not there or not ours to read: the command won't get further either
    for (const entry of entries(at)) {
      if (++seen > WALK_LIMIT || entry.name.includes(NO_TEXT)) return undefined
      const path = join(at, entry.name)
      if (entry.isDirectory()) below.folders.add(path)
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
 * Which files a search through a folder leaves out for certain. Only two cases, because a
 * finer model of what grep and rg combine was wrong where it mattered: names given as `*.ts`
 * and nothing that adds others, and names with a dot in front, which rg passes over.
 */
export function leavesOut(name: string, { options }: Pick<ReadOptions, "options">): (file: string, folder: string) => boolean {
  const types = ["t", "type"].flatMap((each) => options.get(each) ?? []).flatMap((type) => (Object.hasOwn(TYPES, type) ? TYPES[type]! : ["?"]))
  const wanted = [...["include", "g", "glob"].flatMap((each) => options.get(each) ?? []).filter((glob) => !glob.startsWith("!")), ...types]
  // With an --exclude in front of it, grep also searches what neither of the two names
  if (wanted.length > 0 && wanted.every((glob) => /^\*\.\w+$/.test(glob)) && !options.has("exclude")) return (file) => !wanted.some((glob) => file.endsWith(glob.slice(1)))
  if (name !== "rg" || wanted.length > 0 || options.has("hidden")) return () => false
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
