/**
 * Links that lead to nothing yet. Git clones them as they are, and writing to one creates the
 * file it names, so every check has to be about that file, whichever tool writes.
 */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { assertInsideWorkspace, canonicalPath } from "../src/fs/guard.ts"
import { noteRead } from "../src/fs/freshness.ts"
import { PermissionGate, type PromptRequest } from "../src/permission/gate.ts"
import { runsFreely, type PermissionMode } from "../src/permission/mode.ts"
import { filePatterns } from "../src/permission/pattern.ts"
import { describeOperation } from "../src/permission/auto/evidence.ts"
import { parseRules, UserRules, type PermissionRules } from "../src/permission/user-rules.ts"
import { pathGlob } from "../src/fs/glob.ts"
import { MEMORY_DIR } from "../src/prompt/memory.ts"
import { ApplyPatchTool } from "../src/tool/apply-patch.ts"
import { createToolContext } from "../src/tool/context.ts"
import { AccessManager } from "../src/security/access.ts"
import { EditTool } from "../src/tool/edit.ts"
import { GlobTool } from "../src/tool/glob.ts"
import { GrepTool } from "../src/tool/grep.ts"
import { ReadTool } from "../src/tool/read.ts"
import { WriteTool } from "../src/tool/write.ts"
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

test("★ a link counts under its own name too, for the user's rules and as a file that may hold secrets", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "alfa-links-"))), files = { "config/dev": "KEY=1\n", "AGENTS.md": "one\n", "conf/x.txt": "KEY=2\n" }
  const put = () => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); noteRead("s", join(root, path)) } }
  const calls = {
    read: (filePath: string, ctx: Ctx) => ReadTool.execute({ filePath }, ctx), grep: (path: string, ctx: Ctx) => GrepTool.execute({ pattern: "KEY", path }, ctx), glob: (path: string, ctx: Ctx) => GlobTool.execute({ pattern: "*", path }, ctx),
    edit: (filePath: string, ctx: Ctx) => EditTool.execute({ filePath, oldString: readFileSync(join(root, filePath), "utf8"), newString: "new\n" }, ctx), write: (filePath: string, ctx: Ctx) => WriteTool.execute({ filePath, content: "new\n" }, ctx),
    patch: (path: string, ctx: Ctx) => ApplyPatchTool.execute({ callId: "c", operation: { type: "delete_file", path } }, ctx),
  }
  type Ctx = ReturnType<typeof createToolContext>
  const tries = async (mode: PermissionMode, rules: PermissionRules, tool: keyof typeof calls, path: string) => {
    put()
    const asked: PromptRequest[] = [], gate: PermissionGate = new PermissionGate(async (request) => { asked.push(request); return "always" }, { root, rules: [rules], auto: async () => ({ allow: true }) })
    gate.setMode(mode)
    const access = new AccessManager(root, gate.put, undefined, () => runsFreely(mode), undefined, gate.checkFile.bind(gate), { bypass: () => mode === "bypass" })
    const ctx = createToolContext({ cwd: root, root, access, sessionID: "s", ask: (input) => gate.ask(input), mayRead: gate.mayRead, closedBy: gate.closedBy, onProgress() {}, onMetadata() {} }, { messageID: "m", callID: "c", abortSignal: new AbortController().signal })
    const said = await calls[tool](path, ctx).then((result) => result.output, (error: Error) => error.message)
    return { end: said.includes("is set to deny") ? "deny" : asked.length > 0 ? "ask" : /not (?:searched|named)/.test(said) ? "left out" : "run", stored: gate.listApproved().map((rule) => rule.pattern), said }
  }
  try {
    symlinkSync("config/dev", join(root, ".env")); symlinkSync("AGENTS.md", join(root, "CLAUDE.md")); symlinkSync("conf", join(root, "closed"))
    for (const [mode, rules, tools, path, end] of [
      ["bypass", { deny: ["Read(.env)"] }, ["read", "grep"], ".env", "deny"], ["bypass", { deny: ["Edit(.env)"] }, ["edit", "write", "patch"], ".env", "deny"], ["bypass", { deny: ["Edit(config/**)"] }, ["edit", "write", "patch"], ".env", "deny"],
      ["acceptEdits", { ask: ["Edit(CLAUDE.md)"] }, ["edit", "write", "patch"], "CLAUDE.md", "ask"], ["bypass", { ask: ["Read(CLAUDE.md)"] }, ["read"], "CLAUDE.md", "ask"],
      ["default", {}, ["read"], ".env", "ask"], ["default", {}, ["grep"], ".env", "left out"], ["acceptEdits", {}, ["edit", "write", "patch"], ".env", "ask"], ["default", { allow: ["Read(.env)"] }, ["read"], ".env", "ask"],
      ["bypass", { deny: ["Read(closed/x.txt)"] }, ["grep", "glob"], "closed", "left out"], ["bypass", { deny: ["Read(**/closed/x.*)"] }, ["grep", "glob"], "closed", "left out"],
      // What neither name says anything about
      ["default", {}, ["read", "grep"], "CLAUDE.md", "run"], ["acceptEdits", { deny: ["Edit(.env)"] }, ["edit", "write", "patch"], "CLAUDE.md", "run"], ["default", {}, ["grep", "glob"], "closed", "run"],
    ] as const) for (const tool of tools) expect([mode, rules, tool, path, (await tries(mode, rules as PermissionRules, tool, path))]).toMatchObject([mode, rules, tool, path, { end }])
    expect((await tries("default", {}, "grep", ".env")).said).toContain("closes them: .env; if you need one")
    expect(describeOperation({ permission: "edit", patterns: ["config/dev", ".env"], metadata: { filePath: join(root, "config/dev"), diff: "+KEY=1" } }, root).details["diff"]).toBe("(omitted: secret file)")
    // A yes for good is for what was asked about, and not for the folder it leads to or every file
    expect((await tries("default", {}, "read", ".env")).stored).toEqual([".env"])
    expect((await tries("default", {}, "edit", "CLAUDE.md")).stored).toEqual(["AGENTS.md"])
    // And one for the folder it leads to is enough for a link whose name says nothing
    const gate = new PermissionGate(async () => "reject", { root })
    gate.restoreApproved([{ permission: "edit", pattern: "conf/*", action: "allow" }])
    await gate.ask({ permission: "edit", patterns: ["conf/x.txt", "closed/x.txt"] })
    expect((await tries("acceptEdits", {}, "edit", ".env")).stored).toEqual([".env"])
    expect((await tries("bypass", { deny: ["Read(.env)"] }, "read", ".env")).said).toContain('read on ".env" is set to deny')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("★ a file of the workspace is one however the way to the workspace is named", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "alfa-links-"))), root = join(dir, "code/repo"), other = join(dir, "short/repo")
  try {
    mkdirSync(join(root, "src"), { recursive: true }); mkdirSync(join(root, "away"))
    writeFileSync(join(root, "src/a.ts"), "KEY\n"); symlinkSync("code", join(dir, "short")); symlinkSync("src", join(root, "linked"))
    const patterns = (target: string) => filePatterns(canonicalPath(target), target, { cwd: root, root })
    expect(patterns(join(other, "src/a.ts"))).toEqual(["src/a.ts"])
    expect(patterns(join(other, "src/new.ts"))).toEqual(["src/new.ts"])
    // A link inside keeps its own name, and what is outside stays there
    expect(patterns(join(other, "linked/a.ts"))).toEqual(["src/a.ts", "linked/a.ts"])
    expect(patterns(join(dir, "short/x.ts"))).toEqual([join(dir, "code/x.ts"), join(dir, "short/x.ts")])
    const ctx = createToolContext({ cwd: root, root, sessionID: "s", access: new AccessManager(root, async () => "reject"), ask: async () => {}, onProgress() {}, onMetadata() {} }, { messageID: "m", callID: "c", abortSignal: new AbortController().signal })
    expect((await GrepTool.execute({ pattern: "KEY", path: join(other, "src") }, ctx)).output).toStartWith("src/a.ts:")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test.skipIf(process.platform !== "darwin")("★ macOS opens a folder in any case and either Unicode form, and it is the same folder for alfa", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "alfa-links-"))), [disk, typed] = [["プロジェクト", "ガイド"].map((name) => name.normalize("NFD")), ["プロジェクト", "ガイド"]] as [string[], string[]]
  const root = join(dir, disk[0]!, "Repo"), other = join(dir, typed[0]!, "repo"), access = new AccessManager(root, async () => "reject")
  try {
    mkdirSync(join(root, "docs"), { recursive: true }); writeFileSync(join(root, `docs/${disk[1]}.md`), "x")
    // Not every disk is like that
    if (!existsSync(other)) return
    for (const name of ["new.ts", "new/a.ts"]) expect(await access.authorize(join(other, name), root, "write")).toBe(join(canonicalPath(root), name))
    const listed = join(root, `docs/${disk[1]}.md`)
    for (const rule of ["Read(ガイド.md)", "Read(**/ガイド.md)", "Read(docs/ガイド*)", "Read(docs/ガイド.md)"]) expect([rule, new UserRules(parseRules({ deny: [rule] }, root), root).file(listed, "read")?.action]).toEqual([rule, "deny"])
    expect(pathGlob("**/ガイド*.md").match(`docs/${disk[1]}.md`)).toBe(true)
  } finally { access.dispose(); rmSync(dir, { recursive: true, force: true }) }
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
