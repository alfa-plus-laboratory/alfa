/** edit, write and apply_patch as the model calls them: what lands on disk, and what it is told. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ApplyPatchTool } from "../src/tool/apply-patch.ts"
import { EditTool } from "../src/tool/edit.ts"
import { ReadTool } from "../src/tool/read.ts"
import { WriteTool } from "../src/tool/write.ts"
import { failure, workspace, type Workspace } from "./helpers/tool.ts"

let space: Workspace
beforeEach(() => { space = workspace("edit") })
afterEach(() => space.dispose())

const read = (filePath: string, over: object = {}) => ReadTool.execute({ filePath, ...over }, space.ctx())
const edit = (filePath: string, oldString: string, newString: string, over: object = {}) => EditTool.execute({ filePath, oldString, newString, ...over }, space.ctx())
const write = (filePath: string, content: string) => WriteTool.execute({ filePath, content }, space.ctx())
const file = async (path: string, content: string) => { space.write(path, content); await read(path) }

describe("edit", () => {
  test("says which lines it changed", async () => {
    await file("a.txt", "one\ntwo\nthree\n")
    expect((await edit("a.txt", "two\n", "2\nzwei\n")).output).toBe("Changed a.txt, lines 2-3.")
    expect((await edit("a.txt", "one", "1")).output).toBe("Changed a.txt, line 1.")
    expect(space.read("a.txt")).toBe("1\n2\nzwei\nthree\n")
  })

  test("★ replaceAll with dollar signs", async () => {
    await file("d.sh", "echo PID\nkill PID\n")
    expect((await edit("d.sh", "PID", "$$", { replaceAll: true })).output).toBe("Changed 2 places in d.sh.")
    expect(space.read("d.sh")).toBe("echo $$\nkill $$\n")
  })

  test("★ text it had to fit is shown as it stands now", async () => {
    await file("a.py", "class A:\n    def f(self):\n        if self.x:\n            return 1\n        return 2\n")
    const result = await edit("a.py", "if self.x:\n    return 1\nreturn 2", "if self.x:\n    return 10\nreturn 20")
    expect(result.output).toBe("Changed a.py, lines 3-5. Your text was indented by 8 spaces more to fit the file. It now reads:\n3:         if self.x:\n4:             return 10\n5:         return 20")
    expect(result.metadata["match"]).toBe("indentation")
    expect(space.read("a.py")).toBe("class A:\n    def f(self):\n        if self.x:\n            return 10\n        return 20\n")
  })

  test("one line changed in a file with both line endings leaves the others alone", async () => {
    await file("h.txt", "a\r\nb\nc\nd\n")
    await edit("h.txt", "c", "C")
    expect(space.read("h.txt")).toBe("a\r\nb\nC\nd\n")
  })

  test("★ from the second miss on a short file it points at write; a success ends the count", async () => {
    await file("a.txt", "one\ntwo\n")
    expect(await failure(edit("a.txt", "nothing like it", "x"))).not.toContain("write")
    expect(await failure(edit("a.txt", "still not there", "x"))).toEndWith("This is the second failed edit of a.txt. The file is short (2 lines): read it once more and send the whole new content with write.")
    await edit("a.txt", "one", "1")
    expect(await failure(edit("a.txt", "nothing like it", "x"))).not.toContain("write")
  })

  test("not for a long file: writing it anew costs more than a third try", async () => {
    await file("long.txt", "line\n".repeat(200))
    await failure(edit("long.txt", "nothing like it", "x"))
    expect(await failure(edit("long.txt", "nothing like it", "x"))).not.toContain("with write")
  })

  // The user can take a minute to answer, and the editor beside it is open
  test("★ what was saved while the user was deciding is not overwritten", async () => {
    await file("c.txt", "one\ntwo\n")
    const typed = () => space.ctx({ ask: async () => appendFileSync(join(space.root, "c.txt"), "typed meanwhile\n") })
    const message = "Nothing changed: c.txt is different on disk from what you read, through a command you ran or another program. Read it again and redo the change on what is there now."
    expect(await failure(EditTool.execute({ filePath: "c.txt", oldString: "one", newString: "ONE" }, typed()))).toBe(message)
    expect(space.read("c.txt")).toBe("one\ntwo\ntyped meanwhile\n")
    await read("c.txt")
    expect(await failure(WriteTool.execute({ filePath: "c.txt", content: "new" }, typed()))).toBe(message)
    expect(space.read("c.txt")).toBe("one\ntwo\ntyped meanwhile\ntyped meanwhile\n")
  })

  test("a file that appeared while the user was deciding is not overwritten either", async () => {
    const ctx = () => space.ctx({ ask: async () => writeFileSync(join(space.root, "new.txt"), "theirs") })
    expect(await failure(WriteTool.execute({ filePath: "new.txt", content: "mine" }, ctx()))).toContain("Nothing changed")
    expect(space.read("new.txt")).toBe("theirs")
  })
})

describe("write needs the whole file seen", () => {
  const big = Array.from({ length: 300 }, (_, i) => `x${i} = ${i}`).join("\n") + "\n"

  // 20 of 5000 lines read, then the file replaced: 4980 lines nobody had looked at were gone
  test("★ after a read of a part, write is refused and edit is not", async () => {
    space.write("big.py", big)
    await read("big.py", { limit: 20 })
    expect(await failure(write("big.py", "x0 = 0\n"))).toBe("Nothing changed: you have read only part of big.py, and write replaces all of it. Read the rest first, or change the part you know with edit.")
    await edit("big.py", "x0 = 0", "x0 = 1")
    expect(await failure(write("big.py", "x0 = 0\n"))).toContain("read only part")
    expect(space.read("big.py")).toBe(big.replace("x0 = 0", "x0 = 1"))
  })

  test("★ parts that add up to the whole count as the whole", async () => {
    space.write("big.py", big)
    await read("big.py", { offset: 101, limit: 100 })
    await read("big.py", { offset: 1, limit: 100 })
    expect(await failure(write("big.py", "x"))).toContain("read only part")
    await read("big.py", { offset: 190, limit: 200 })
    expect((await write("big.py", "x0 = 0\n")).output).toBe("Wrote big.py, 1 line.")
  })

  test("a gap between the parts, or a line cut short, is not the whole", async () => {
    space.write("big.py", big)
    await read("big.py", { offset: 1, limit: 100 })
    await read("big.py", { offset: 102, limit: 300 })
    expect(await failure(write("big.py", "x"))).toContain("read only part")
    space.write("wide.txt", `short\n${"w".repeat(3_000)}\n`)
    await read("wide.txt")
    expect(await failure(write("wide.txt", "x"))).toContain("read only part")
  })

  test("what it wrote itself it knows", async () => {
    await write("a.txt", "one\n")
    expect((await write("a.txt", "two\n")).output).toBe("Wrote a.txt, 1 line.")
    expect((await write("a.txt", "two\n")).output).toBe("No changes: a.txt already has this exact content.")
  })
})

describe("a file that is not UTF-8", () => {
  // write used to take the replacement characters the model had read and store them
  test.each([
    ["Latin-1", Buffer.from("# Café Müller\nx = 1\n", "latin1")],
    ["GBK", Buffer.concat([Buffer.from("# "), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from("\nx = 1\n")])],
  ])("★ %s: read says so, and nothing writes over it", async (_name, bytes) => {
    space.write("old.py", bytes)
    const seen = (await read("old.py")).output
    expect(seen).toEndWith("2: x = 1\n(end of file, 2 lines)\n(not UTF-8: some characters could not be shown, and edit and write refuse this file)")
    const text = seen.split("\n")[0]!.slice(3)
    expect(await failure(write("old.py", `${text}\nx = 2\n`))).toStartWith("Nothing changed: old.py is not valid UTF-8")
    expect(await failure(edit("old.py", "x = 1", "x = 2"))).toStartWith("Nothing changed: old.py is not valid UTF-8")
    expect(readFileSync(join(space.root, "old.py"))).toEqual(bytes)
    expect(space.asked.filter((one) => one.permission === "edit")).toEqual([])
  })
})

describe("syntax check after a change", () => {
  test("★ a new error comes with the result; what broke before does not", async () => {
    await file("a.ts", "export function f() {\n  return 1\n}\n")
    const broken = await edit("a.ts", "  return 1\n}", "  return [1\n}")
    expect(broken.output).toStartWith("Changed a.ts, lines 2-3.\nThis change left a syntax error in a.ts that was not there before, line 3: ")
    expect(broken.output).toContain("\n2:   return [1\n3: }\n")
    expect(broken.output).toEndWith("Fix it before you go on.")
    expect(broken.metadata["syntaxError"]).toMatchObject({ line: 3 })
    // Still broken: silence would read as repaired
    expect((await edit("a.ts", "function f", "function g")).output).toContain("a.ts still has a syntax error, line 3: ")
    expect((await edit("a.ts", "[1", "1")).output).toBe("Changed a.ts, line 2.")

    await file("old.ts", "export const a = {\n")
    expect((await edit("old.ts", "const a", "const b")).output).toBe("Changed old.ts, line 1.")
  })

  test("write and apply_patch check as well", async () => {
    expect((await write("a.json", '{\n  "a": 1,\n}\n')).output).toMatch(/^Wrote a\.json, 3 lines\.\nThis change left a syntax error in a\.json that was not there before, line 3: /)
    await file("b.ts", "const a = 1\n")
    const patched = await ApplyPatchTool.execute({ callId: "c", operation: { type: "update_file", path: "b.ts", diff: "@@\n-const a = 1\n+const a = (1\n" } }, space.ctx())
    expect(patched.output).toContain("This change left a syntax error in b.ts")
  })
})
