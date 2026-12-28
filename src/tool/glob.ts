/**
 * glob tool: find paths by file-name pattern, newest modification first (recently changed
 * files tend to be more relevant).
 *
 * What .gitignore excludes is left out at first: build output is always the newest, and
 * would fill the list before any source file. If nothing else matches, it is looked at
 * after all, and said so. A model that asks for `dist/index.js` wants that file, and "No
 * file" would be false.
 *
 * A file that a rule of the user closes is counted, not named. The name of a file that may
 * hold a secret is none.
 */
import { z } from "zod"
import { statSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"
import { authorizePath } from "../fs/guard.ts"
import { pathGlob } from "../fs/glob.ts"
import { DEPENDENCY_DIRS, walk } from "../fs/walk.ts"
import { resultTokens } from "./fit.ts"
import { displayed } from "./grep.ts"
import { limitsOf } from "./present.ts"
import type { ToolDef } from "./types.ts"

const Parameters = z.object({
  pattern: z.string().describe("The glob, for example **/*.ts or src/**/test_*.py"),
  path: z.string().optional().describe("Folder to search. Default: the workspace."),
})

type Args = z.infer<typeof Parameters>

/** For the lines behind the list */
const NOTES_TOKENS = 100

export const GlobTool: ToolDef<Args> = {
  id: "glob",
  description: (setup) => `Finds files by name, newest change first. It takes a glob such as \`src/**/*.test.ts\`, not a regular expression; to search inside files use grep. At most ${limitsOf(setup ?? {}).globFiles} files come back.`,
  parameters: Parameters,
  compact: {
    description: (setup) => `Finds files by name, newest first, at most ${limitsOf(setup ?? {}).globFiles}.`,
    parameters: z.object({
      pattern: z.string().describe("For example **/test_*.py"),
      path: z.string().optional().describe("Folder to search"),
    }),
  },
  compactFrom: 32_000,

  async execute(args, ctx) {
    if (!args.pattern) throw new Error("pattern is required")
    const named = resolve(ctx.cwd, args.path ?? ""), folder = args.path ? await authorizePath(args.path, ctx, "read") : ctx.cwd
    await ctx.ask({ permission: "glob", patterns: [args.pattern], metadata: { path: folder } })

    let isFolder = false
    try { isFolder = statSync(folder).isDirectory() } catch { /* not there */ }
    if (!isFolder) throw new Error(`${args.path ?? folder} is not a folder. Leave path out to search the whole workspace.`)

    // An absolute pattern inside the folder means the same as a relative one
    const pattern = (isAbsolute(args.pattern) ? relative(folder, args.pattern) : args.pattern).replaceAll("\\", "/").replace(/^\.\//, "")
    const glob = pathGlob(pattern)
    const enter = DEPENDENCY_DIRS.filter((name) => pattern.includes(name))
    const found: Array<{ path: string; mtime: number }> = [], ignored: string[] = []
    const closed = new Set<string>()
    let unnamed = 0
    const take = (path: string) => {
      if (!glob.match(path)) return
      const rule = ctx.closedBy?.(join(named, path))
      if (rule !== undefined) { closed.add(rule); unnamed++; return }
      try { found.push({ path, mtime: statSync(join(folder, path)).mtimeMs }) } catch { /* gone in the meantime */ }
    }
    const options = { enter, signal: ctx.abortSignal }
    for await (const path of walk(folder, { ...options, into: glob.into, onIgnored: (path, isFolder) => ignored.push(isFolder ? `${path}/` : path) })) take(path)
    const excluded = found.length + unnamed === 0
    if (excluded) {
      for (const path of ignored) {
        if (!path.endsWith("/")) take(path)
        else for await (const below of walk(join(folder, path), { ...options, ignored: true, into: (each) => glob.into(path + each) })) take(path + below)
      }
    }
    if (ctx.abortSignal.aborted) throw new Error("Search interrupted")

    const note = unnamed > 0 ? [`(not named because of the user's rule ${[...closed].join(", ")}: ${unnamed})`] : []
    if (found.length === 0) {
      const deeper = pattern.startsWith("**/") ? "" : " A name in any folder needs **/ in front."
      return {
        output: note[0] ?? `No file matches ${args.pattern} under ${args.path ?? "the workspace"}.${deeper}`,
        title: args.pattern,
        metadata: { truncated: false, files: 0 },
      }
    }

    // Files of one checkout have the same time; by name, two runs give the same list
    found.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : 1))
    const limits = limitsOf(ctx), out: string[] = []
    let left = limits.toolResultTokens - NOTES_TOKENS
    for (const file of found.slice(0, limits.globFiles)) {
      const path = displayed(join(folder, file.path), ctx)
      left -= resultTokens(path) + 1
      if (left < 0) break
      out.push(path)
    }
    const shown = out.length, truncated = shown < found.length
    if (truncated) out.push(`(the newest ${shown} of ${found.length}: narrow the pattern to see others)`)
    if (excluded) out.push("(.gitignore excludes these)")
    out.push(...note)

    return {
      output: out.join("\n"),
      title: args.pattern,
      metadata: { truncated, files: found.length },
    }
  },
}
