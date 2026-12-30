/**
 * Paths are canonicalized before authorization. The old synchronous guard is kept for
 * hosts without an authorizer; test fixtures must not turn into allow-by-default.
 */
import { existsSync, readlinkSync, realpathSync as byLinks } from "node:fs"
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path"

export class OutsideWorkspaceError extends Error {
  constructor(target: string, root: string) {
    super(
      `Refusing to access "${target}": outside the workspace root "${root}". ` +
        `Only paths inside the workspace are allowed.`,
    )
    this.name = "OutsideWorkspaceError"
  }
}

/**
 * Resolve a path to an absolute path and assert it is inside the workspace; returns the
 * resolved absolute path.
 *
 * Both checks are required:
 * 1. the literal path after resolve — blocks ../../etc/passwd
 * 2. the real path after realpath — blocks symlinks pointing outside the workspace
 *
 * A target that doesn't exist yet is checked where it would be created, see canonicalPath.
 */
export function assertInsideWorkspace(target: string, opts: { cwd: string; root: string }): string {
  const absolute = isAbsolute(target) ? resolve(target) : resolve(opts.cwd, target)
  const root = resolve(opts.root)

  if (!within(absolute, root)) throw new OutsideWorkspaceError(target, root)

  // A symlink may point the path outside the workspace
  const real = canonicalPath(absolute)
  const realRoot = realpathSafe(root)
  if (!within(real, realRoot)) throw new OutsideWorkspaceError(target, root)

  return absolute
}

/** ⚠ On Windows only the native one says the name on the disk. The other follows links and leaves `PROJECT` and `GIT~1` as they were typed */
const realpathSync: (path: string) => string = process.platform === "win32" ? byLinks.native : byLinks

export function within(path: string, root: string): boolean {
  if (path === root) return true
  const rel = relative(root, path)
  return rel !== "" && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel)
}

function realpathSafe(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** macOS finds a file under both Unicode forms of its name, and lists it in the one it was made with. For comparing them */
export const oneForm: (name: string) => string = process.platform === "darwin" ? (name) => name.normalize("NFC") : (name) => name

/**
 * For comparing with names. On Windows with forward slashes, and without what may stand behind a
 * name there and still opens the same file: `.env.`, `.npmrc::$DATA`
 */
export const plainPath: (path: string) => string = process.platform !== "win32" ? (path) => path
  : (path) => path.replaceAll("\\", "/").replace(/([^/:]{2,}):[^/]*/g, "$1").replace(/([^/. ])[. ]+(?=\/|$)/g, "$1")

/** As many as Linux follows before it gives up */
const MAX_LINKS = 40

/**
 * On Windows: is it on another computer? ⚠ Only looking at such a path signs the user in to the
 * computer that it names, so nobody may touch it before the user has said yes to it.
 */
export function isNetworkPath(path: string): boolean {
  if (process.platform !== "win32" || !/^[\\/]{2}/.test(path)) return false
  const share = (each: string) => parse(resolve(each)).root.toLowerCase()
  // A project may lie on one itself, and alfa runs in it
  if (ownShare === undefined) try { ownShare = share(realpathSync(process.cwd())) } catch { ownShare = "" }
  return share(path) !== ownShare
}
let ownShare: string | undefined

/**
 * Where a path really leads, whether something is there yet or not.
 *
 * ★ Written to, a link with nothing behind it creates the file it names. realpath fails for
 *   one, and then the link's own place was taken for the real one: `notes -> ../.zshenv`, which
 *   git clones as it is, passed every check as a file of the workspace. So where realpath
 *   gives up, the links are followed one by one.
 *
 * ★ And of what is there the disk says the name. macOS and Windows open a folder under several:
 *   in another case or Unicode form, `GIT~1` for `.git`, a drive letter that stands for a folder.
 *   A new file in it was outside the workspace, or no file of `.git`, by the name that was typed.
 */
export function canonicalPath(path: string): string {
  if (isNetworkPath(path)) return resolve(path)
  try {
    return realpathSync(path)
  } catch {
    const end = followed(resolve(path))
    for (let top = dirname(end); ; top = dirname(top)) {
      try { return join(realpathSync(top), end.slice(top.length)) } catch { if (top === dirname(top)) return end }
    }
  }
}

function followed(path: string): string {
  const names = (text: string) => text.split(process.platform === "win32" ? /[\\/]+/ : "/")
  let at = parse(path).root, links = 0
  const left = names(path.slice(at.length))
  while (left.length > 0) {
    const name = left.shift()!
    if (name === "" || name === ".") continue
    // What is in front has been followed already, so its parent is the parent
    if (name === "..") { at = dirname(at); continue }
    const next = join(at, name)
    let target: string | undefined
    try { target = readlinkSync(next) } catch { /* no link, or nothing there */ }
    // In a circle nothing can be opened either
    if (target === undefined || ++links > MAX_LINKS) { at = next; continue }
    const { root } = parse(target)
    if (root) at = root
    left.unshift(...names(target.slice(root.length)))
  }
  return at
}

/**
 * Small models write `/src/a.ts` for `src/a.ts`, and again after "not found". Taken as it
 * is, the user is asked about a place outside the project where nothing is.
 */
function withoutSlash(target: string, opts: { cwd: string; root: string }): string | undefined {
  const inside = target.replace(/^\/+/, "")
  if (inside === target || inside === "" || within(resolve(target), resolve(opts.root)) || isNetworkPath(target) || existsSync(target)) return undefined
  return existsSync(resolve(opts.cwd, inside)) ? inside : undefined
}

export async function authorizePath(target: string, ctx: import("../tool/types.ts").ToolContext, mode: "read" | "write"): Promise<string> {
  const meant = withoutSlash(target, ctx)
  if (meant !== undefined) throw new Error(`There is no ${target}, but the project folder has ${meant}. Send the call again with ${meant}, without the slash in front.`)
  return ctx.access ? ctx.access.authorize(target, ctx.cwd, mode, ctx.abortSignal, ctx.owner) : assertInsideWorkspace(target, ctx)
}
