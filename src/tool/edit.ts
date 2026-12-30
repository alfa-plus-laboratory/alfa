/**
 * edit tool.
 *
 * Structure: validate args → file lock → read → match → build diff → request
 * authorization → look again → write to disk. Authorization **must** happen inside the lock:
 * otherwise a second edit of the same file starts from text the first one is about to
 * change. The lock only holds back alfa's own tools, hence the second look.
 */
import { z } from "zod"
import { existsSync, statSync } from "node:fs"
import { dirname } from "node:path"
import { ensureDir } from "../fs/dir.ts"
import { assertFresh, assertUnchanged, noteEdited, noteRead } from "../fs/freshness.ts"
import { authorizePath } from "../fs/guard.ts"
import { withFileLock } from "../fs/mutex.ts"
import { filePatterns } from "../permission/pattern.ts"
import { describeChange, renderDiffPreview } from "./edit/diff.ts"
import {
  bomJoin,
  decodeWithBomStrict,
  keepLineEndings,
  normalizeLineEndings,
} from "./edit/line-ending.ts"
import { numbered } from "./edit/nearest.ts"
import { IDENTICAL, NoMatchError, replace, type ReplaceResult } from "./edit/replace.ts"
import { missingFile } from "./read.ts"
import { syntaxReport } from "./syntax.ts"
import type { ToolDef } from "./types.ts"

const Parameters = z.object({
  filePath: z.string().describe("File to change, absolute or relative to the workspace"),
  oldString: z.string().describe("The text to replace, exactly as it is in the file"),
  newString: z.string().describe("The text that takes its place"),
  replaceAll: z.boolean().optional().describe("true changes every occurrence, for example to rename something"),
})

type Args = z.infer<typeof Parameters>

const DESCRIPTION = `Replaces one piece of text in a file.

- Read the file first. If something else changed it after that, read it again.
- \`oldString\` is copied exactly from the file, with its indentation and without the line numbers, and has to occur once. Take in a neighbouring line or two if it occurs more often, or set \`replaceAll\`.
- Several small edits are better than one large one. Lines you leave out of \`newString\` are deleted.
- If all of \`oldString\` is indented too little or too much by the same amount, alfa fits both texts to the file and says so.
- An empty \`oldString\` creates a new file with \`newString\`.`

/** How many edits of a file failed in a row, by session and path */
const failures = new Map<string, number>()
/** A file this short is cheaper to write anew than to miss a third time */
const SHORT_FILE_LINES = 150
/** Lines of a changed place shown when alfa had to fit the text */
const MAX_SHOWN = 12

export const EditTool: ToolDef<Args> = {
  id: "edit",
  description: DESCRIPTION,
  parameters: Parameters,
  compact: {
    description: "Replaces text in one file. Read the file first. Copy oldString exactly from the file, without the line numbers, and take enough lines that it occurs only once.",
    parameters: z.object({
      filePath: z.string(),
      oldString: z.string().describe("Text that is in the file now"),
      newString: z.string().describe("Text to put in its place, with its indentation"),
      replaceAll: z.boolean().optional().describe("true changes every occurrence"),
    }),
  },
  compactFrom: 32_000,

  async execute(args, ctx) {
    if (!args.filePath) throw new Error("filePath is required")
    // Before anything else, or {oldString: "", newString: ""} reports the wrong error
    if (args.oldString === args.newString) throw new Error(IDENTICAL)
    const path = await authorizePath(args.filePath, ctx, "write")

    return withFileLock(path, async () => {
      const creating = args.oldString === "" && !existsSync(path)
      if (!creating) {
        if (!existsSync(path)) throw new Error(missingFile(args.filePath, path))
        if (statSync(path).isDirectory()) throw new Error(`Path is a directory, not a file: ${args.filePath}`)
        // Inside the lock, before reading the disk. See fs/freshness.ts
        if (args.oldString !== "") assertFresh(ctx.sessionID, path, args.filePath, "edit")
      }

      const bytes = creating ? undefined : new Uint8Array(await Bun.file(path).arrayBuffer())
      const source = bytes ? decodeWithBomStrict(bytes, args.filePath) : { text: "", bom: "" }
      const oldLF = normalizeLineEndings(source.text)

      const key = `${ctx.sessionID}\0${path}`
      let result: ReplaceResult | undefined
      try {
        if (!creating) result = replace(oldLF, normalizeLineEndings(args.oldString), normalizeLineEndings(args.newString), { replaceAll: args.replaceAll, path: args.filePath })
      } catch (error) {
        if (!(error instanceof NoMatchError)) throw error
        const count = (failures.get(key) ?? 0) + 1, lines = lineCount(oldLF)
        failures.set(key, count)
        if (count < 2 || lines > SHORT_FILE_LINES) throw error
        const nth = count === 2 ? "the second failed edit" : `failed edit number ${count}`
        throw new NoMatchError(`${error.message}\nThis is ${nth} of ${args.filePath}. The file is short (${lines} lines): read it once more and send the whole new content with write.`)
      }
      failures.delete(key)
      const newLF = result?.content ?? normalizeLineEndings(args.newString)
      const { patch, ...stat } = describeChange(path, oldLF, newLF)

      await ctx.ask({
        permission: "edit",
        // Relative path — an absolute path makes rules like "*.env" silently stop working,
        // see permission/pattern.ts
        patterns: filePatterns(path, args.filePath, ctx),
        metadata: {
          filePath: path,
          diff: patch,
          preview: renderDiffPreview(patch),
          creating,
          ...stat,
        },
      })

      if (ctx.abortSignal.aborted) throw new Error("Edit aborted before writing")
      await ctx.checkpoint?.(path)
      assertUnchanged(path, args.filePath, bytes)
      if (creating) await ensureDir(dirname(path))
      await Bun.write(path, bomJoin(creating ? args.newString : keepLineEndings(source.text, newLF), source.bom))
      // What was just written is the latest content it has "seen". Without re-stamping,
      // when it edits the same file twice in a row, the second cut gets ruled stale by its
      // own first cut
      if (creating) noteRead(ctx.sessionID, path)
      else noteEdited(ctx.sessionID, path)

      const broken = await syntaxReport({ sessionID: ctx.sessionID, path, label: args.filePath, before: creating ? undefined : oldLF, after: newLF, root: ctx.root })
      const metadata = {
        filePath: path,
        diff: patch,
        replacements: result?.replacements ?? 1,
        ...(result && result.match !== "exact" ? { match: result.match } : {}),
        ...(broken ? { syntaxError: broken.problem } : {}),
        ...stat,
      }
      ctx.metadata(metadata)
      return {
        output: [result ? describeResult(args.filePath, result) : `Created ${args.filePath}.`, ...(broken ? [broken.text] : [])].join("\n"),
        title: `${args.filePath} (+${stat.additions} -${stat.deletions})`,
        metadata: { truncated: false, ...metadata },
      }
    })
  },
}

function describeResult(label: string, result: ReplaceResult): string {
  if (result.replacements > 1) return `Changed ${result.replacements} places in ${label}.`
  const { from, to } = result.lines
  const where = `Changed ${label}, ${from === to ? `line ${from}` : `lines ${from}-${to}`}.`
  if (!result.fitted) return where
  // The model hasn't seen this text: it is not what it sent
  const changed = result.content.split("\n").slice(from - 1, to), shown = changed.slice(0, MAX_SHOWN)
  const more = changed.length - shown.length
  return `${where} Your text ${result.fitted} to fit the file. It now reads:\n${numbered(shown, from)}${more > 0 ? `\n(${more} more lines)` : ""}`
}

function lineCount(text: string): number {
  return text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0)
}
