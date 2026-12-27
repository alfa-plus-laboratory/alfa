/**
 * Every tool that changes files says so before it does. Forget it in one, and undo brings
 * back some of a turn's files and not the others.
 */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { forgetReads, noteRead } from "../src/fs/freshness.ts"
import { ApplyPatchTool } from "../src/tool/apply-patch.ts"
import { createToolContext } from "../src/tool/context.ts"
import { EditTool } from "../src/tool/edit.ts"
import { WriteTool } from "../src/tool/write.ts"

let root: string, kept: Array<[string, string | undefined]>
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "alfa-checkpoint-"))); kept = [] })
afterEach(() => { forgetReads(); rmSync(root, { recursive: true, force: true }) })

const context = (ask = async () => {}) => createToolContext({
  cwd: root, root, sessionID: "s", ask, onProgress() {}, onMetadata() {},
  checkpoint: async path => { kept.push([basename(path), existsSync(path) ? readFileSync(path, "utf8") : undefined]) },
}, { messageID: "m", callID: "c", abortSignal: new AbortController().signal })
const old = (name: string) => { writeFileSync(join(root, name), "old\n"); noteRead("s", join(root, name)); return name }

test("★ write, edit and apply_patch hand over the file as it was", async () => {
  await WriteTool.execute({ filePath: "new.txt", content: "new\n" }, context())
  await WriteTool.execute({ filePath: old("write.txt"), content: "new\n" }, context())
  await EditTool.execute({ filePath: old("edit.txt"), oldString: "old", newString: "new" }, context())
  const patch = (operation: Parameters<typeof ApplyPatchTool.execute>[0]["operation"]) => ApplyPatchTool.execute({ callId: "c", operation }, context())
  await patch({ type: "create_file", path: "created.txt", diff: "+new\n" })
  await patch({ type: "update_file", path: old("patch.txt"), diff: "@@\n-old\n+new" })
  await patch({ type: "delete_file", path: old("deleted.txt") })
  expect(kept).toEqual([["new.txt", undefined], ["write.txt", "old\n"], ["edit.txt", "old\n"], ["created.txt", undefined], ["patch.txt", "old\n"], ["deleted.txt", "old\n"]])
})

test("nothing is kept for a change that was refused", async () => {
  await expect(WriteTool.execute({ filePath: "x", content: "x" }, context(async () => { throw new Error("no") }))).rejects.toThrow("no")
  expect(kept).toEqual([])
})
