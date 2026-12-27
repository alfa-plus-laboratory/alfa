/**
 * grep tool: regex search over file contents.
 *
 * It asks once for the search itself and never for a file. What may hold secrets, or what a
 * rule of the user closes, is left out and named; the model can `read` such a file, and the
 * question comes then, about that one file. See fs/ripgrep.ts.
 */
import { z } from "zod"
import { statSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { authorizePath, within } from "../fs/guard.ts"
import { escapePattern, grep, skippedFolders } from "../fs/ripgrep.ts"
import { hasSecretName } from "../permission/auto/secrets.ts"
import { workspacePattern } from "../permission/pattern.ts"
import { resultTokens } from "./fit.ts"
import { limitsOf } from "./present.ts"
import type { ToolContext, ToolDef } from "./types.ts"

const Parameters = z.object({
  pattern: z.string().describe("The regular expression"),
  path: z.string().optional().describe("Folder or file to search. Default: the workspace."),
  include: z.string().optional().describe("Only files whose name matches this glob, such as *.ts or *.{ts,tsx}"),
})

type Args = z.infer<typeof Parameters>

/** For the lines that say what was left out */
const NOTES_TOKENS = 250

export const GrepTool: ToolDef<Args> = {
  id: "grep",
  outputSource: "command",
  description: (setup) => `Searches file contents with a regular expression and returns path, line number and line.

- Put \\ before \`. * + ? ( ) [ ] { } |\` to search for them literally. Start the pattern with \`(?i)\` to ignore case.
- Hidden files are searched. What .gitignore excludes and the .git folder are not.
- Files that may hold secrets (.env, keys) are skipped, and the result names them.
- At most ${limitsOf(setup ?? {}).grep.matches} matches come back. If there are more, narrow the pattern, \`path\` or \`include\`.`,
  parameters: Parameters,
  compact: {
    description: (setup) => `Searches file contents with a regular expression. Returns file, line number and line, at most ${limitsOf(setup ?? {}).grep.matches} matches.`,
    parameters: z.object({
      pattern: z.string(),
      path: z.string().optional().describe("Folder or file to search"),
      include: z.string().optional().describe("Only files with matching names, for example *.ts"),
    }),
  },
  compactFrom: 32_000,

  async execute(args, ctx) {
    if (!args.pattern) throw new Error("pattern is required")
    const target = args.path ? await authorizePath(args.path, ctx, "read") : ctx.cwd
    await ctx.ask({ permission: "grep", patterns: [args.pattern], metadata: { path: target } })

    let folder = target, file: string | undefined
    try {
      if (!statSync(target).isDirectory()) [folder, file] = [dirname(target), basename(target)]
    } catch {
      throw new Error(`File not found: ${args.path ?? ctx.cwd}\nThere is no such folder or file to search. Look for it with glob.`)
    }

    const limits = limitsOf(ctx)
    const show = (path: string) => displayed(join(folder, path), ctx)
    const skip = (path: string) => {
      const absolute = join(folder, path)
      return ctx.mayRead ? !ctx.mayRead(absolute) : hasSecretName(file ? workspacePattern(absolute, ctx.root) : path)
    }
    const result = file && skip(file)
      ? { matches: [], truncated: false, skipped: [file], skippedCount: 1, engine: "ripgrep" as const }
      : await grep({
          cwd: folder,
          ...(file ? { file } : {}),
          pattern: args.pattern,
          ...(args.include ? { include: args.include } : {}),
          limit: limits.grep.matches,
          lineChars: limits.grep.lineChars,
          skip,
          signal: ctx.abortSignal,
        })

    // Paths can take more room than the lines, so the number of matches alone doesn't
    // keep the result within its share of the window
    const out: string[] = []
    let current: string | undefined, shown = 0, left = limits.toolResultTokens - NOTES_TOKENS
    for (const match of result.matches) {
      const lines = [...(match.path === current ? [] : [`${show(match.path)}:`]), `${match.line}: ${match.text}`]
      left -= resultTokens(lines.join("\n")) + 1
      if (left < 0 && shown > 0) break
      out.push(...lines)
      current = match.path
      shown++
    }
    const truncated = result.truncated || shown < result.matches.length

    const notes: string[] = []
    if (shown === 0 && !(file && result.skippedCount > 0)) {
      notes.push(`No match for ${args.pattern} in ${args.path ?? "the workspace"}${args.include ? `, in files ${args.include}` : ""}. ${nothingFound(args.pattern)}`)
    }
    if (truncated) notes.push(`(first ${shown} matches, there are more: narrow the pattern, path or include)`)
    if (result.skippedCount > 0) {
      const more = result.skippedCount - result.skipped.length
      notes.push(`(not searched, because they may hold secrets or a rule closes them: ${result.skipped.map(show).join(", ")}${more > 0 ? ` and ${more} more` : ""}; if you need one, call read on it)`)
    }
    if (result.incomplete) notes.push(`(the search is not complete: ${result.incomplete})`)
    const folders = shown === 0 && !file ? skippedFolders(folder) : []
    if (folders.length > 0) notes.push(`(not searched: ${folders.join(", ")}; give one as path to search it)`)

    return {
      output: [...out, ...notes].join("\n"),
      title: args.pattern,
      metadata: {
        truncated,
        matches: shown,
        engine: result.engine,
        ...(result.skippedCount > 0 ? { skipped: result.skippedCount } : {}),
        ...(result.incomplete ? { partial: true } : {}),
      },
    }
  },
}

/** The first of these that applies is the most likely reason */
function nothingFound(pattern: string): string {
  const escaped = escapePattern(pattern)
  // `\.` or `(a|b)` was written on purpose; a bare `foo(` or `a.b` often wasn't
  if (escaped !== pattern && !pattern.includes("\\") && !/\||\.\*|\.\+|\[.+\]/.test(pattern)) return `To search for this exact text, use ${escaped}`
  if (/[A-Z]/.test(pattern.replace(/\\./g, "")) && !pattern.startsWith("(?i)")) return "Try (?i) in front to ignore case, or a shorter word."
  return "Try a shorter word or a wider path."
}

/** Relative to where the model's own relative paths start, so it can pass it on as it is */
export function displayed(path: string, ctx: Pick<ToolContext, "cwd">): string {
  const cwd = resolve(ctx.cwd)
  return path !== cwd && within(path, cwd) ? path.slice(cwd.endsWith("/") ? cwd.length : cwd.length + 1) : path
}
