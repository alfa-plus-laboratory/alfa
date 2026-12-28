/**
 * The write tool: whole-file writes.
 *
 * Division of labor with edit: write is "I know what the whole file should look like",
 * edit is "change one stretch of it". Overwriting an existing file likewise produces a
 * diff and goes through approval — a whole-file overwrite is more dangerous than a
 * partial replacement, and must not be more lenient just because its interface is
 * simpler.
 */
import { z } from "zod"
import { existsSync, statSync } from "node:fs"
import { dirname } from "node:path"
import { ensureDir } from "../fs/dir.ts"
import { assertFresh, assertUnchanged, noteRead } from "../fs/freshness.ts"
import { authorizePath } from "../fs/guard.ts"
import { withFileLock } from "../fs/mutex.ts"
import { filePatterns } from "../permission/pattern.ts"
import { describeChange, renderDiffPreview } from "./edit/diff.ts"
import {
  bomJoin,
  convertToLineEnding,
  decodeWithBomStrict,
  detectLineEnding,
  normalizeLineEndings,
} from "./edit/line-ending.ts"
import { syntaxReport } from "./syntax.ts"
import type { ToolDef } from "./types.ts"

const Parameters = z.object({
  filePath: z.string().describe("File to write, absolute or relative to the workspace"),
  content: z.string().describe("The complete content of the file"),
})

type Args = z.infer<typeof Parameters>

const DESCRIPTION = `Writes a whole file and creates missing folders. Use it for a new file, or to replace all of an existing one, which you must have read completely. To change part of a file use \`edit\`.

Write a README, a summary or a notes file only when the user asked for it.`

export const WriteTool: ToolDef<Args> = {
  id: "write",
  description: DESCRIPTION,
  parameters: Parameters,
  compact: {
    description: "Creates a file, or replaces a whole file that you have read. To change part of a file use edit.",
    parameters: z.object({ filePath: z.string(), content: z.string().describe("The complete file") }),
  },
  compactFrom: 32_000,

  async execute(args, ctx) {
    if (!args.filePath) throw new Error("filePath is required")
    const path = await authorizePath(args.filePath, ctx, "write")

    return withFileLock(path, async () => {
      const exists = existsSync(path)
      if (exists && statSync(path).isDirectory()) {
        throw new Error(`Path is a directory, not a file: ${args.filePath}`)
      }
      // Overwriting deserves blocking even more than a partial replacement: what gets
      // lost here is every part of the **whole file** it hasn't seen, and lost without a
      // sound. See fs/freshness.ts
      if (exists) assertFresh(ctx.sessionID, path, args.filePath, "write")

      const bytes = exists ? new Uint8Array(await Bun.file(path).arrayBuffer()) : undefined
      const source = bytes ? decodeWithBomStrict(bytes, args.filePath) : { text: "", bom: "" }

      // An existing file keeps its line-ending style; a new file follows its own content
      const ending = exists ? detectLineEnding(source.text) : detectLineEnding(args.content)
      const oldLF = normalizeLineEndings(source.text)
      const newLF = normalizeLineEndings(args.content)

      if (exists && oldLF === newLF) {
        return {
          output: `No changes: ${args.filePath} already has this exact content.`,
          title: args.filePath,
          metadata: { truncated: false, filePath: path, additions: 0, deletions: 0 },
        }
      }

      const { patch, ...stat } = describeChange(path, oldLF, newLF)

      await ctx.ask({
        permission: "edit", // key shared with edit: to the user both are "changing my files"
        patterns: filePatterns(path, args.filePath, ctx),
        metadata: {
          filePath: path,
          diff: patch,
          preview: renderDiffPreview(patch),
          creating: !exists,
          ...stat,
        },
      })

      if (ctx.abortSignal.aborted) throw new Error("Write aborted before writing")

      await ctx.checkpoint?.(path)
      assertUnchanged(path, args.filePath, bytes)
      if (!exists) await ensureDir(dirname(path))
      const finalText = bomJoin(convertToLineEnding(newLF, ending), source.bom)
      await Bun.write(path, finalText)
      // Once written, this is the latest content it has seen; a newly created file gets
      // stamped too, otherwise the edit that follows right after would say "you haven't
      // read this" — when it just wrote the thing with its own hands
      noteRead(ctx.sessionID, path)

      const broken = await syntaxReport({ sessionID: ctx.sessionID, path, label: args.filePath, before: exists ? oldLF : undefined, after: newLF, root: ctx.root })
      const metadata = { filePath: path, diff: patch, ...(broken ? { syntaxError: broken.problem } : {}), ...stat }
      ctx.metadata(metadata)
      const lines = newLF === "" ? 0 : newLF.split("\n").length - (newLF.endsWith("\n") ? 1 : 0)
      return {
        output: [`Wrote ${args.filePath}, ${lines} line${lines === 1 ? "" : "s"}.`, ...(broken ? [broken.text] : [])].join("\n"),
        title: `${args.filePath} (+${stat.additions} -${stat.deletions})`,
        metadata: { truncated: false, ...metadata },
      }
    })
  },
}
