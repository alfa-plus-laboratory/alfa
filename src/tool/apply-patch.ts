/**
 * One native patch operation uses the same path authorization, session freshness, lock,
 * and human diff approval as edit/write. The SDK adapter lives in llm, never here.
 *
 * ★ The lock covers preflight through approval and commit, but external editors do not
 * share our mutex. Recheck both identity and exact bytes after approval, then commit with
 * no asynchronous gap. Updates stage in a sibling file and rename so write failure cannot
 * leave half a file. Native calls are single-file transactions, not a multi-file batch.
 * Existing symlinks resolve to their authorized target; a changed target aborts. Moves,
 * binary text and fuzzy hunks are unsupported rather than silently approximated.
 * Replacement preserves Unix owner/group and rwx mode; extended attributes/ACLs are not
 * copied by rename. There is no cross-process filesystem compare-and-swap: the final
 * synchronous checks narrow races but cannot lock out an unrelated OS process.
 */
import { z } from "zod"
import { lstatSync, readFileSync, writeFileSync, renameSync, linkSync, unlinkSync, chmodSync, chownSync, existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { ensureDirSync } from "../fs/dir.ts"
import { authorizePath, canonicalPath } from "../fs/guard.ts"
import { assertFresh, noteEdited, noteRead } from "../fs/freshness.ts"
import { withFileLock } from "../fs/mutex.ts"
import { workspacePattern } from "../permission/pattern.ts"
import { describeChange, renderDiffPreview } from "./edit/diff.ts"
import { bomJoin, decodeWithBomStrict, keepLineEndings, normalizeLineEndings } from "./edit/line-ending.ts"
import { applyV4A } from "./patch/v4a.ts"
import { missingFile } from "./read.ts"
import { syntaxReport } from "./syntax.ts"
import type { ToolDef } from "./types.ts"

const Parameters = z.object({
  callId: z.string(),
  operation: z.discriminatedUnion("type", [
    z.object({ type: z.literal("create_file"), path: z.string().min(1), diff: z.string() }).strict(),
    z.object({ type: z.literal("update_file"), path: z.string().min(1), diff: z.string() }).strict(),
    z.object({ type: z.literal("delete_file"), path: z.string().min(1) }).strict(),
  ]).describe("The operation: its type, the path and the diff"),
})

export const ApplyPatchTool: ToolDef<z.infer<typeof Parameters>> = {
  id: "apply_patch",
  description: 'Creates, changes or deletes one file with a V4A diff. Read an existing file first, and again if it changed on disk. Every hunk needs context lines that match the file exactly and occur once; line numbers are not used. In a new file every line starts with "+". One call changes one file, and moving a file is not supported.',
  parameters: Parameters,
  async execute(input, ctx) {
    const { operation } = Parameters.parse(input)
    const authorized = await authorizePath(operation.path, ctx, "write")
    const path = canonicalPath(authorized)
    const execute = async () => {
      const creating = operation.type === "create_file"
      const stat = (() => {
        try { return lstatSync(path) } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
          throw error
        }
      })()
      if (creating && stat) throw new Error(`Nothing changed: Cannot create ${operation.path}: the file already exists`)
      if (!creating && !stat) throw new Error(missingFile(operation.path, path))
      if (stat && (!stat.isFile() || stat.nlink > 1)) throw new Error(`Nothing changed: apply_patch requires a regular file without hard links: ${operation.path}`)
      if (!creating) assertFresh(ctx.sessionID, authorized, operation.path, "apply_patch")
      const snapshot = creating ? undefined : readFileSync(path)
      const source = snapshot ? decodeWithBomStrict(snapshot, operation.path) : { text: "", bom: "" }
      if (source.text.includes("\u0000")) throw new Error("Nothing changed: apply_patch only supports text files without NUL bytes")
      const before = normalizeLineEndings(source.text)
      const after = operation.type === "delete_file" ? "" : applyV4A(before, operation.diff, creating)
      const { patch, ...stats } = describeChange(path, before, after)
      await ctx.ask({
        permission: "edit",
        patterns: [workspacePattern(path, canonicalPath(ctx.root))],
        metadata: { filePath: path, diff: patch, preview: renderDiffPreview(patch), creating, deleting: operation.type === "delete_file", ...stats },
      })
      if (ctx.abortSignal.aborted) throw new Error("Patch aborted before writing")
      // Authorize the original spelling again: a directory symlink may have moved during approval.
      const checked = await authorizePath(operation.path, ctx, "write")
      if (canonicalPath(checked) !== path) throw new Error("Nothing changed: Patch target changed during approval; read it again")
      if (ctx.abortSignal.aborted) throw new Error("Patch aborted before writing")
      await ctx.checkpoint?.(path)
      if (creating) {
        ensureDirSync(dirname(path))
        if (canonicalPath(checked) !== path) throw new Error("Nothing changed: Patch target changed while creating its parent directory")
      }
      if (!creating) {
        assertFresh(ctx.sessionID, authorized, operation.path, "apply_patch")
        const current = lstatSync(path)
        if (!current.isFile() || current.ino !== stat!.ino || current.dev !== stat!.dev || current.mode !== stat!.mode || current.uid !== stat!.uid || current.gid !== stat!.gid || current.nlink !== stat!.nlink || !readFileSync(path).equals(snapshot!)) {
          throw new Error("Nothing changed: File changed during patch approval; read it again")
        }
      }
      const text = bomJoin(keepLineEndings(source.text, after), source.bom)
      if (operation.type === "delete_file") {
        unlinkSync(path)
      } else {
        const temporary = join(dirname(path), `.alfa-patch-${randomUUID()}.tmp`)
        try {
          writeFileSync(temporary, text, { flag: "wx", mode: stat ? stat.mode & 0o777 : 0o666 })
          if (stat) {
            const staged = lstatSync(temporary)
            if (staged.uid !== stat.uid || staged.gid !== stat.gid) chownSync(temporary, stat.uid, stat.gid)
            chmodSync(temporary, stat.mode & 0o777)
          }
          // Linking is exclusive: even a late concurrent creator cannot be overwritten.
          if (creating) linkSync(temporary, path)
          else renameSync(temporary, path)
        } finally {
          if (existsSync(temporary)) unlinkSync(temporary)
        }
      }
      if (operation.type !== "delete_file") {
        const note = creating ? noteRead : noteEdited
        note(ctx.sessionID, authorized)
        if (authorized !== path) note(ctx.sessionID, path)
      }
      const broken = operation.type === "delete_file"
        ? undefined
        : await syntaxReport({ sessionID: ctx.sessionID, path, label: operation.path, before: creating ? undefined : before, after, root: ctx.root })
      const metadata = { filePath: path, diff: patch, ...(broken ? { syntaxError: broken.problem } : {}), ...stats }
      ctx.metadata(metadata)
      const done = operation.type === "create_file" ? "Created" : operation.type === "delete_file" ? "Deleted" : "Changed"
      return {
        output: [`${done} ${operation.path}.`, ...(broken ? [broken.text] : [])].join("\n"),
        title: `${operation.path} (+${stats.additions} -${stats.deletions})`,
        metadata: { truncated: false, ...metadata },
      }
    }
    // edit/write lock the authorized spelling; also lock the target to serialize aliases.
    return authorized === path
      ? withFileLock(path, execute)
      : withFileLock(authorized, () => withFileLock(path, execute))
  },
}
