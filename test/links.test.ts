/**
 * Links that lead to nothing yet. Git clones them as they are, and writing to one creates the
 * file it names, so every check has to be about that file, whichever tool writes.
 */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { assertInsideWorkspace, canonicalPath } from "../src/fs/guard.ts"
import type { PromptRequest } from "../src/permission/gate.ts"
import { MEMORY_DIR } from "../src/prompt/memory.ts"
import { ApplyPatchTool } from "../src/tool/apply-patch.ts"
import { createToolContext } from "../src/tool/context.ts"
import { stubServer, type StubReply, type StubServer } from "./helpers/cli.ts"
import { hostBench, type HostBench } from "./helpers/host.ts"

test("★ a path is where a write to it would land, through links with nothing behind them too", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "alfa-links-"))), root = join(dir, "repo"), at = (name: string) => join(root, name)
  try {
    for (const each of ["repo/sub", "away/deep"]) mkdirSync(join(dir, each), { recursive: true })
    const links = { file: "../away/new", absolute: join(dir, "away/new"), folder: "../away/later", first: "second", second: "sub/third", "sub/third": "../../away/new", up: "../away/deep", inside: "sub/new", circle: "ring", ring: "circle" }
    for (const [name, target] of Object.entries(links)) symlinkSync(target, at(name))
    for (const name of ["file", "absolute", "first", "sub/third"]) expect([name, canonicalPath(at(name))]).toEqual([name, join(dir, "away/new")])
    expect(canonicalPath(at("folder/a/b"))).toBe(join(dir, "away/later/a/b"))
    // The parent of what the link points to, not of the link
    expect(canonicalPath(`${at("up")}/new`)).toBe(join(dir, "away/deep/new"))
    symlinkSync("up/../new", at("around"))
    expect(canonicalPath(at("around"))).toBe(join(dir, "away/new"))
    expect(canonicalPath(at("inside"))).toBe(at("sub/new"))
    expect(canonicalPath(at("not/there/yet"))).toBe(at("not/there/yet"))
    // Nothing can be opened there. It only has to come to an end
    expect(dirname(canonicalPath(at("circle/x")))).toStartWith(root)
    expect(() => assertInsideWorkspace("file", { cwd: root, root })).toThrow("outside the workspace")
    expect(assertInsideWorkspace("inside", { cwd: root, root })).toBeTruthy()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

let server: StubServer, bench: HostBench, calls: Array<{ name: string; args: object }>
beforeEach(() => {
  server = stubServer((body): StubReply => (body.messages.at(-1).role === "tool" || !body.tools ? { text: "done" } : { tools: calls }))
  // The classifier of auto has no answer here, so whatever it is shown becomes a question
  bench = hostBench(server, { permissions: { deny: ["Edit(secrets/**)"] }, classifier: {} })
  for (const each of [".git/hooks", "secrets", MEMORY_DIR]) mkdirSync(join(bench.root, each), { recursive: true })
})
afterEach(async () => { await bench.close(); await server.stop() })

/** Every way to write to a file, one after the other */
const WRITES = (path: string): Array<{ name: string; args: object }> => [
  { name: "write", args: { filePath: path, content: "x" } },
  { name: "edit", args: { filePath: path, oldString: "", newString: "x" } },
  { name: "bash", args: { command: `touch ${path}`, description: "touch" } },
  { name: "bash", args: { command: `echo x > ${path}`, description: "redirect" } },
  { name: "bash", args: { command: `echo x | tee ${path}`, description: "tee" } },
]

for (const mode of ["acceptEdits", "auto"] as const) test(`★ no tool writes through one in ${mode}, and a question names the place it leads to`, async () => {
  const outside = join(dirname(bench.root), "outside.txt"), asked: string[] = []
  const links = { notes: "../outside.txt", chain: "notes", hook: ".git/hooks/pre-commit", kept: "secrets/new" }
  for (const [name, target] of Object.entries(links)) symlinkSync(target, join(bench.root, name))
  const host = await bench.open({ mode }, { permission: async (request: PromptRequest) => { asked.push(JSON.stringify([request.patterns, request.metadata?.["filePath"], request.reasons])); return "reject" } })
  const reached = () => [outside, join(bench.root, ".git/hooks/pre-commit"), join(bench.root, "secrets/new")].filter(existsSync)
  for (const name of Object.keys(links)) for (const call of WRITES(name)) {
    calls = [call]
    await host.runTurn({ text: "go" })
    expect([call, reached()]).toEqual([call, []])
  }
  // Only some models are shown this one
  const ctx = createToolContext({ cwd: bench.root, root: bench.root, access: host.access, sessionID: "s", ask: (input) => host.gate.ask(input), onProgress() {}, onMetadata() {} }, { messageID: "m", callID: "c", abortSignal: new AbortController().signal })
  for (const [path, real] of Object.entries({ notes: outside, chain: outside, hook: links.hook, kept: links.kept })) {
    await expect(ApplyPatchTool.execute({ callId: "c", operation: { type: "create_file", path, diff: "+x" } }, ctx)).rejects.toThrow(`${real}"`)
    expect([path, reached()]).toEqual([path, []])
  }
  expect(asked.filter((each) => each.includes("outside.txt")).length).toBeGreaterThan(0)
  // The same work on a link that stays in the workspace is as ordinary as before
  symlinkSync("later.txt", join(bench.root, "fine"))
  const before = asked.length
  calls = [WRITES("fine")[0]!]
  await host.runTurn({ text: "go" })
  expect([asked.length - before, existsSync(join(bench.root, "later.txt"))]).toEqual([0, true])
})

test("★ a note is not written through one either", async () => {
  const host = await bench.open({ mode: "auto" }, { permission: async () => "always" })
  symlinkSync("../../.git/hooks/pre-commit", join(bench.root, MEMORY_DIR, "tips.md"))
  calls = [{ name: "memory", args: { action: "save", name: "tips", content: "x" } }, { name: "memory", args: { action: "save", name: "other", content: "x" } }]
  await host.runTurn({ text: "go" })
  expect([".git/hooks/pre-commit", `${MEMORY_DIR}/other.md`].map((path) => existsSync(join(bench.root, path)))).toEqual([false, true])
})
