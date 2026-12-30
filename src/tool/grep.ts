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
import { authorizePath, canonicalPath, within } from "../fs/guard.ts"
import { escapePattern, grep, skippedFolders, toRegExp, type GrepResult } from "../fs/ripgrep.ts"
import { hasSecretName } from "../permission/auto/secrets.ts"
import { fromWorkspace, workspacePattern } from "../permission/pattern.ts"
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
    const pattern = (args.pattern ?? "").replace(/^[\r\n]+|[\r\n]+$/g, "")
    if (!pattern) throw new Error("pattern is required")
    refuseLineBreaks(pattern)
    const named = fromWorkspace(resolve(ctx.cwd, args.path ?? ""), ctx.root), target = args.path ? await authorizePath(args.path, ctx, "read") : ctx.cwd
    await ctx.ask({ permission: "grep", patterns: [pattern], metadata: { path: target } })

    const stat = statSync(target, { throwIfNoEntry: false })
    if (!stat) throw new Error(`File not found: ${args.path ?? ctx.cwd}\nThere is no such folder or file to search. Look for it with glob.`)
    if (!stat.isDirectory() && !stat.isFile()) throw new Error(`${args.path} is not a regular file or a folder, so there is nothing to search.`)
    const [folder, file] = stat.isDirectory() ? [target] : [dirname(target), basename(target)]

    const limits = limitsOf(ctx)
    // As the model named it: a link may be closed under its own name, and then so is what is below it
    const at = (path: string) => (file ? named : join(named, path)), show = (path: string) => displayed(at(path), ctx)
    // Links are not followed on the way, so where the folder is says where its files are
    const real = canonicalPath(target)
    const skip = (path: string) => (ctx.mayRead ? !ctx.mayRead(at(path), file ? real : join(real, path)) : hasSecretName(file ? workspacePattern(named, ctx.root) : path))
    const result: GrepResult = file && skip(file)
      ? { matches: [], truncated: false, skipped: [file], skippedCount: 1, files: 0, engine: "ripgrep" }
      : await grep({
          cwd: folder,
          root: ctx.root,
          ...(file ? { file } : {}),
          pattern,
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
    const where = args.path ?? "the workspace"
    if (shown === 0 && result.files > 0) notes.push(`No match for ${pattern} in ${where}${args.include ? `, in files ${args.include}` : ""}. ${nothingFound(pattern)}`)
    // ★ Not "no match": it would be taken as proof that the text isn't there
    else if (shown === 0 && result.skippedCount === 0) {
      notes.push(`Nothing was searched: ${args.include ? `no file in ${where} fits include ${args.include}. It is a glob for the name or the path, such as *.ts or src/**/*.ts.` : `there is no file in ${where}.`}`)
    }
    if (result.excluded) notes.push("(.gitignore excludes these files; there were no others to search)")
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
      title: pattern,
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

/** Each line is searched by itself, so such a pattern finds nothing, whatever is there */
function refuseLineBreaks(pattern: string): void {
  // In brackets it only says what else may not follow: `foo[^\n]*bar`
  const parts = pattern.replace(/\\[^n]|\[\^?\]?(?:\\.|[^\]\\])*\]|(\\n|\n)/gs, (hit, lineBreak) => (lineBreak ? "\0" : hit)).split("\0")
  if (parts.length === 1) return
  const usable = parts.map((part) => part.trim()).filter((part) => {
    try { return part !== "" && toRegExp(part) } catch { return false }
  })
  const longest = usable.toSorted((a, b) => b.length - a.length)[0]
  throw new Error(`Nothing was searched: a pattern matches within one line, and this one has a line break. Search for one of its lines${longest ? `, such as ${longest}` : ""}, and read the file from there.`)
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
