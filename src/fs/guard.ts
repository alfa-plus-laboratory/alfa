/**
 * Paths are canonicalized before authorization. The old synchronous guard is kept for
 * hosts without an authorizer; test fixtures must not turn into allow-by-default.
 */
import { existsSync, readlinkSync, realpathSync } from "node:fs"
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

/** As many as Linux follows before it gives up */
const MAX_LINKS = 40

/**
 * Where a path really leads, whether something is there yet or not.
 *
 * ★ Written to, a link with nothing behind it creates the file it names. realpath fails for
 *   one, and then the link's own place was taken for the real one: `notes -> ../.zshenv`, which
 *   git clones as it is, passed every check as a file of the workspace. So where realpath
 *   gives up, the links are followed one by one.
 */
export function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return followed(resolve(path))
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
  if (inside === target || inside === "" || within(resolve(target), resolve(opts.root)) || existsSync(target)) return undefined
  return existsSync(resolve(opts.cwd, inside)) ? inside : undefined
}

export async function authorizePath(target: string, ctx: import("../tool/types.ts").ToolContext, mode: "read" | "write"): Promise<string> {
  const meant = withoutSlash(target, ctx)
  if (meant !== undefined) throw new Error(`There is no ${target}, but the project folder has ${meant}. Send the call again with ${meant}, without the slash in front.`)
  return ctx.access ? ctx.access.authorize(target, ctx.cwd, mode, ctx.abortSignal, ctx.owner) : assertInsideWorkspace(target, ctx)
}
