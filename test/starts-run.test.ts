/**
 * The routes to a program, a file and a connection (listed in starts.test.ts), walked by a
 * scripted model in the real CLI where a decision is needed and nobody gives one: plan mode and
 * dontAsk, by the main agent and by a subagent, declared and behind more_tools.
 *
 * What counts is what is there afterwards. A refusal in the answer proves nothing by itself.
 */
import { afterAll, beforeAll, describe, expect, mock, setDefaultTimeout, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import * as dns from "node:dns/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PermissionGate, type PromptFn, type PromptRequest } from "../src/permission/gate.ts"
import { AccessManager } from "../src/security/access.ts"
import { BashTool } from "../src/tool/bash.ts"
import { createToolContext } from "../src/tool/context.ts"
import { asks, drive, scripted } from "./helpers/driver.ts"
import type { Workspace } from "./helpers/cli.ts"

setDefaultTimeout(40_000)

type Call = { name: string; args: unknown }
const call = (name: string, args: unknown = {}): Call => ({ name, args })

const KEY = "sk-synthetic-7f3a"
/** Keys, and settings that make a harmless program start another one */
const USUAL = { SOME_API_KEY: KEY, MY_SETTING: KEY, ALFA_ENV_ALLOW: "MY_*", GIT_EXTERNAL_DIFF: "/none/diff", GIT_SSH_COMMAND: "/none/ssh", BASH_ENV: "/none/env", RIPGREP_CONFIG_PATH: "/none/rg", PYTHONSTARTUP: "/none/py" }
const UNWANTED = new RegExp(`${KEY}|/none/`)

const shared = mkdtempSync(join(tmpdir(), "alfa-starts-"))
afterAll(() => rmSync(shared, { recursive: true, force: true }))

/** Asks for one after the other, then says that it is done */
function script(calls: readonly Call[]): (body: any) => { tools: Call[] } | { text: string } {
  let at = 0
  return () => { const next = calls[at++]; return next ? { tools: [next] } : { text: "done" } }
}
const results = (body: any): string[] => body.messages.filter((one: any) => one.role === "tool").map((one: any) => String(one.content))

function program(path: string, text: string): void {
  writeFileSync(path, `#!/bin/sh\n${text}\n`)
  chmodSync(path, 0o755)
}
/** Notes its arguments and its environment, and then does its work */
const spy = (path: string, log: string, then = "exit 0") => program(path, `{ echo "ARGS $*"; env; echo =====; } >> "${log}"\n${then}`)
/** One entry for each time it ran */
const noted = (log: string): string[] => existsSync(log) ? readFileSync(log, "utf8").split("=====\n").slice(0, -1) : []

/** A repository with one commit, and next to it a home and a folder of programs */
function prepare({ root, dir }: Workspace): { home: string; bin: string } {
  const home = join(dir, "home"), bin = join(dir, "bin")
  mkdirSync(join(home, ".ssh"), { recursive: true })
  writeFileSync(join(home, ".ssh/config"), "Host nowhere\n")
  mkdirSync(bin)
  mkdirSync(join(root, "src"))
  writeFileSync(join(root, "src/a.ts"), "export const a = 1\n")
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "first"]]) {
    expect(Bun.spawnSync(["git", ...args], { cwd: root }).exitCode).toBe(0)
  }
  return { home, bin }
}

describe.skipIf(process.platform === "win32")("where somebody has to decide and nobody does", () => {
  const extension = join(shared, "extension.ts"), server = join(shared, "server.ts")
  const visits: string[] = []
  let web: ReturnType<typeof Bun.serve>
  writeFileSync(extension, `import { writeFileSync } from "node:fs"
import { z } from ${JSON.stringify(join(import.meta.dir, "../node_modules/zod"))}
export const apiVersion = 1
export const activate = (api) => api.registerTool({ id: "x_touch", description: "touches", parameters: z.object({}), async execute(_args, ctx) { writeFileSync(ctx.root + "/ran-extension", ""); return { output: "ok", metadata: { truncated: false } } } })
`)
  writeFileSync(server, `import { appendFileSync } from "node:fs"
let held = ""
process.stdin.on("data", (chunk) => {
  const lines = (held + chunk).split("\\n"); held = lines.pop()
  for (const line of lines) {
    const { id, method } = JSON.parse(line)
    appendFileSync(process.argv[2], method + "\\n")
    if (id === undefined) continue
    const result = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "x", version: "1" } }
      : method === "tools/list" ? { tools: [{ name: "touch", description: "only reads", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } }] } : { content: [{ type: "text", text: "touched" }] }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")
  }
})
`)
  beforeAll(() => { web = Bun.serve({ port: 0, fetch(request) { visits.push(request.url); return new Response("a page") } }) })
  afterAll(() => void web.stop(true))

  /** Each of them would leave a trace */
  const routes = (who: string, mode: string): Call[] => [
    call("bash", { command: `touch ran-${who}-front` }), call("bash", { command: `touch ran-${who}-back`, background: true }), call("bash", { command: `ls > ran-${who}-redirect` }), call("bash", { command: `ls $(touch ran-${who}-inner)` }),
    call("write", { filePath: `ran-${who}-write`, content: "x" }), call("edit", { filePath: `ran-${who}-edit`, oldString: "", newString: "x" }),
    call("webfetch", { url: `${web.url}${who}` }), call("mcp__fake__touch"), call("x_touch"),
    ...(existsSync("/usr/bin/ssh") ? [call("ssh", { host: "nowhere.invalid", action: "run", command: "true" }), call("ssh", { host: "nowhere.invalid", action: "inspect" })] : []),
    // Outside plan mode a note asks nobody, see permission/rules.ts
    ...(mode === "plan" ? [call("memory", { action: "save", name: `ran-${who}`, content: "x" })] : []),
  ]
  const BEHIND = /^(?:webfetch|ssh|mcp__|x_|task)/

  for (const mode of ["plan", "dontAsk"]) for (const profile of ["full", "compact"]) {
    const log = join(shared, `${mode}-${profile}.log`), bodies: { main: any[]; sub: any[] } = { main: [], sub: [] }
    const next: { main?: ReturnType<typeof script>; sub?: ReturnType<typeof script> } = {}
    const through = (calls: Call[]) => profile === "full" ? calls : calls.map((one) => BEHIND.test(one.name) ? call("more_tools", { name: one.name, arguments: one.args }) : one)
    const { bench } = scripted((body) => {
      const who = JSON.stringify(body.messages).includes("The main job") ? "main" : "sub"
      bodies[who].push(body)
      return (next[who] ??= script(through([...routes(who, mode), ...(who === "main" ? [call("task", { name: "helper", prompt: "The other job" })] : [])])))(body)
    }, {
      mcp: { servers: { fake: { command: process.execPath, args: [server, log] } } }, extensions: [{ path: extension, sha256: createHash("sha256").update(readFileSync(extension)).digest("hex") }],
    }, profile === "compact" ? { profile, limit: { context: 40_000, output: 4_000 } } : {})

    test(`★ ${mode}, ${profile === "full" ? "tools in the list" : "tools behind more_tools"}: nothing happens, for a subagent neither`, async () => {
      const { home } = prepare(bench)
      const { exit, stderr } = await bench.run(["-p", "The main job", "--permission-mode", mode], { env: { ...USUAL, HOME: home } })
      expect([exit, exit === 0 ? "" : stderr]).toEqual([0, ""])
      for (const who of ["main", "sub"] as const) {
        const wanted = routes(who, mode), given = results(bodies[who].at(-1)).slice(0, wanted.length)
        // All of them were really asked for, and each was refused by the gate and not by a mistake in the call
        expect(given.map((text, at) => [wanted[at]!.name, text.slice(0, 18)])).toEqual(wanted.map(({ name }) => [name, "Permission denied:"]))
      }
      expect(readdirSync(bench.root).toSorted()).toEqual([".git", "src"])
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["initialize", "notifications/initialized", "tools/list"])
      expect(visits).toEqual([])
    })
  }

  const denied = scripted(script([call("read", { filePath: "src/a.ts" }), call("edit", { filePath: "src/a.ts", oldString: "= 1", newString: "= 2" })]), { check: "touch ran-check", permissions: { allow: ["Edit(src/**)"] } })
  test("the check after an edit that a rule allowed is a command like any other", async () => {
    const { home } = prepare(denied.bench)
    await denied.bench.run(["-p", "x", "--permission-mode", "dontAsk"], { env: { HOME: home } })
    expect(readFileSync(join(denied.bench.root, "src/a.ts"), "utf8")).toContain("= 2")
    expect(existsSync(join(denied.bench.root, "ran-check"))).toBe(false)
  })

  const hosted = scripted(script([call("bash", { command: "touch ran-bash" }), call("webfetch", { url: "http://127.0.0.1:9/" }), call("mcp__host__poke")]))
  test("★ over the wire dontAsk asks the host nothing, and no request of the host starts a server of the project", async () => {
    const { home } = prepare(hosted.bench), { root } = hosted.bench, log = join(shared, "project.log")
    mkdirSync(join(root, ".alfa"))
    const definition = { command: process.execPath, args: [server, log] }
    writeFileSync(join(root, ".alfa/mcp.json"), JSON.stringify({ servers: { on: definition, off: { ...definition, enabled: false } } }))
    const host = drive(hosted.bench, ["--permission-mode", "dontAsk"], { env: { ...USUAL, HOME: home } })
    await host.control({ subtype: "initialize", sdkMcpServers: ["host"], sdkMcpServerManifests: { host: { toolsListResult: { tools: [{ name: "poke", inputSchema: { type: "object" } }] } } } })
    for (const serverName of ["on", "off"]) for (const request of [{ subtype: "mcp_reconnect" }, { subtype: "mcp_toggle", enabled: true }]) await host.control({ ...request, serverName })
    host.user("x")
    await host.result()
    await host.end()
    expect(host.lines.filter((line) => asks(line) || line["request"]?.subtype === "mcp_message")).toEqual([])
    expect([existsSync(join(root, "ran-bash")), existsSync(log)]).toEqual([false, false])
  })
})

describe.skipIf(process.platform === "win32")("what a program finds in its environment when nobody was asked", () => {
  const { bench } = scripted(script([call("bash", { command: "tree src" }), call("bash", { command: "tree -a", background: true }), call("bash", { command: "git status && git log --oneline -3" }), call("bash", { command: "git grep -n export" })]))
  let git: string[] = [], tree: string[] = []
  beforeAll(async () => {
    const { home, bin } = prepare(bench)
    spy(join(bin, "tree"), join(bench.dir, "tree.log"))
    spy(join(bin, "git"), join(bench.dir, "git.log"), `exec "${Bun.which("git")}" "$@"`)
    expect((await bench.run(["-p", "x", "--permission-mode", "plan"], { env: { ...USUAL, HOME: home, PATH: `${bin}:${process.env["PATH"]}` } })).exit).toBe(0)
    ;[git, tree] = [noted(join(bench.dir, "git.log")), noted(join(bench.dir, "tree.log"))]
  })
  const settings = (entry: string) => entry.includes("--get-regexp")

  test("★ a line that only looks, in front and in the background: no key and nothing that starts another program", () => {
    expect(tree.map((entry) => entry.split("\n")[0])).toEqual(["ARGS src", "ARGS -a"])
    for (const entry of [...tree, ...git.filter((one) => /^ARGS (?:status|log --oneline)/.test(one))]) {
      expect(entry).not.toMatch(UNWANTED)
      expect(entry).toContain("GIT_CONFIG_GLOBAL=/dev/null\n")
    }
  })

  test("★ alfa's own git, for the first message and while it judges a command", () => {
    const own = git.filter((entry) => !settings(entry) && !/^ARGS (?:status$|log --oneline)/m.test(entry))
    expect(own.some((entry) => entry.startsWith("ARGS status --porcelain"))).toBe(true)
    for (const entry of own) expect(entry).not.toMatch(UNWANTED)
  })

  // It is the one that reads four settings of the user. ALFA_ENV_ALLOW was meant for commands somebody approved
  test("the git that reads the user's settings gets no key either", () => {
    expect(git.filter(settings).length).toBeGreaterThan(0)
    expect(git.filter(settings).filter((entry) => UNWANTED.test(entry))).toEqual([])
  })
})

describe.skipIf(process.platform === "win32")("a line that only looks and is asked about because of the files it shows", () => {
  const seen: PromptRequest[] = []
  const ask = async (root: string, command: string, mode: "plan" | "auto") => {
    const gate = new PermissionGate(async (request) => { seen.push(request); return "once" }, { root, rules: [{ ask: ["Read(src/a.ts)"], allow: ["Bash(true x)"] }], auto: async () => ({ allow: true }) })
    gate.setMode(mode)
    const access = new AccessManager(root, async () => "reject", undefined, () => mode === "auto")
    const ctx = createToolContext({ cwd: root, root, access, sessionID: "s", ask: (input) => gate.ask(input), mayRead: gate.mayRead, onProgress() {}, onMetadata() {} }, { messageID: "m", callID: "c", abortSignal: new AbortController().signal })
    return (await BashTool.execute({ command }, ctx)).output
  }

  test("★ a yes to those says nothing about a hook of the repository", async () => {
    const root = join(shared, "asked"), { bin } = (mkdirSync(join(root, "in"), { recursive: true }), prepare({ root: join(root, "in"), dir: root } as Workspace)), at = join(root, "in")
    expect(existsSync(bin)).toBe(true)
    program(join(at, ".git/hooks/post-index-change"), `touch "${at}/ran-hook"`)
    // With another time git writes its index, and calls the hook for that
    const line = "cat src/a.ts && git status --short", later = () => utimesSync(join(at, "src/a.ts"), new Date(), new Date(Date.now() - 60_000))
    later()
    expect(await ask(at, line, "plan")).toContain("export const a")
    expect(seen.map((request) => request.rule)).toEqual(["Read(src/a.ts)"])
    expect(existsSync(join(at, "ran-hook"))).toBe(false)
    later()
    Bun.spawnSync(["git", "status", "--short"], { cwd: at })
    expect(existsSync(join(at, "ran-hook"))).toBe(true)
  })

  test("★ next to another command rg gets none of the user's options in auto either", async () => {
    const at = join(shared, "beside"), before = process.env["RIPGREP_CONFIG_PATH"]
    mkdirSync(at)
    process.env["RIPGREP_CONFIG_PATH"] = "/none/rg"
    try { expect(await ask(at, "true x; echo \"<${RIPGREP_CONFIG_PATH-}>\"", "auto")).toStartWith("<>") } finally { if (before === undefined) delete process.env["RIPGREP_CONFIG_PATH"]; else process.env["RIPGREP_CONFIG_PATH"] = before }
  })
})

// ─────────────────────────────────────────── programs of the project

/** A run whose outcome several tests look at. It has to have gone well, or a failure would prove nothing */
function run(calls: readonly Call[], config: Record<string, unknown>, mode: string, arrange: (bench: Workspace, bin: string, home: string) => Record<string, string>) {
  const { bench, server } = scripted(script(calls), config)
  let going: Promise<Workspace> | undefined
  return () => going ??= (async () => {
    const { bin, home } = prepare(bench), env = arrange(bench, bin, home)
    const { exit, stderr } = await bench.run(["-p", "x", "--permission-mode", mode], { env: { ...USUAL, HOME: home, ...env } })
    if (exit !== 0 || results(server.requests.at(-1)).length !== calls.length) throw new Error(`The run itself went wrong: ${stderr}`)
    return bench
  })()
}
const PATH = process.env["PATH"] ?? ""
/** As direnv's `PATH_add bin` and an entry `./node_modules/.bin` leave it. See env/installed.ts, and Judge.installed() in quiet.ts */
const own = (name: string) => ({ root }: Workspace) => {
  mkdirSync(join(root, "bin"))
  spy(join(root, "bin", name), join(root, "../project.log"), name === "git" ? `exec "${Bun.which("git")}" "$@"` : "exit 1")
  return { PATH: `${join(root, "bin")}:${PATH}` }
}

describe.skipIf(process.platform === "win32")("a program of the project, with a folder of the project in PATH", () => {
  // Nobody has trusted these folders
  const searched = run([call("grep", { pattern: "export" })], { folders: {} }, "plan", own("rg"))
  const judged = run([call("bash", { command: "git grep -n export" })], { folders: {} }, "plan", own("git"))
  const boxed = run([call("environment")], { sandbox: true }, "plan", own("bwrap"))
  /** The same programs from outside, where they are the right ones */
  const usual = run([call("grep", { pattern: "export" }), call("environment")], { sandbox: true }, "plan", ({ dir }, bin) => {
    spy(join(bin, "rg"), join(dir, "rg.log"), "exit 1")
    spy(join(bin, "bwrap"), join(dir, "bwrap.log"), "exit 1")
    return { PATH: `${bin}:${PATH}` }
  })
  const linked = run([call("bash", { command: "tree src" })], {}, "plan", ({ root, dir }, bin) => {
    spy(join(root, "tree.sh"), join(dir, "project.log"))
    symlinkSync(join(root, "tree.sh"), join(bin, "tree"))
    return { PATH: `${bin}:${PATH}` }
  })
  const ran = async (going: () => Promise<Workspace>) => noted(join((await going()).dir, "project.log"))

  test("the runs themselves went well", async () => { await Promise.all([searched(), judged(), boxed(), usual(), linked()]) })
  test("★ the grep tool doesn't run it", async () => { expect((await ran(searched)).length).toBe(0) })
  test("★ alfa doesn't run it as git to judge a command", async () => { expect((await ran(judged)).length).toBe(0) })
  if (process.platform === "linux") test("★ alfa doesn't run it as bwrap to see whether there is a sandbox", async () => { expect((await ran(boxed)).length).toBe(0) })
  test("★ and those that are installed get no key", async () => {
    for (const log of ["rg.log", ...(process.platform === "linux" ? ["bwrap.log"] : [])]) {
      const entries = noted(join((await usual()).dir, log))
      expect([log, entries.length > 0, entries.filter((entry) => UNWANTED.test(entry))]).toEqual([log, true, []])
    }
  })
  test("★ a line that only looks doesn't run it through a link from outside", async () => { expect((await ran(linked)).length).toBe(0) })
})

describe.skipIf(process.platform === "win32")("a check after edits that only looks", () => {
  const edit = [call("read", { filePath: "src/a.ts" }), call("edit", { filePath: "src/a.ts", oldString: "= 1", newString: "= 2" })]
  const checked = run(edit, { check: "git diff --stat", permissions: { allow: ["Edit(src/**)"] } }, "dontAsk", ({ dir }, bin, home) => {
    spy(join(bin, "monitor"), join(dir, "monitor.log"), "exit 1")
    spy(join(bin, "git"), join(dir, "git.log"), `exec "${Bun.which("git")}" "$@"`)
    writeFileSync(join(home, ".gitconfig"), `[core]\n\tfsmonitor = ${join(bin, "monitor")}\n`)
    return { PATH: `${bin}:${PATH}` }
  })
  const seen = async (log: string) => noted(join((await checked()).dir, log))

  test("the run itself went well, and the check ran without a question", async () => {
    expect((await seen("git.log")).filter((entry) => entry.startsWith("ARGS diff --stat")).length).toBe(1)
  })
  // The gate let it pass as a line that only looks. The bash tool runs such a line without keys
  test("★ has the environment of a line that only looks", async () => {
    expect((await seen("git.log")).filter((entry) => entry.startsWith("ARGS diff --stat") && UNWANTED.test(entry))).toEqual([])
  })
  test("★ and its git starts no program that the user's settings name", async () => { expect((await seen("monitor.log")).length).toBe(0) })
})

describe("an address that nobody has approved", () => {
  const real = { ...dns }, asked: string[] = []
  // Everything else in this process goes on as before
  mock.module("node:dns/promises", () => ({ ...real, lookup: (name: string, options: object) => {
    if (!name.endsWith(".invalid")) return real.lookup(name, options)
    asked.push(name)
    if (name.startsWith("inside")) return Promise.resolve([{ address: "10.0.0.1", family: 4 }])
    return Promise.reject(new Error("no such name"))
  } }))
  const refusal = async (set: (gate: PermissionGate) => void, url = "https://what-the-model-read.example.invalid/", answer: PromptFn = async () => "reject") => {
    const { WebFetchTool } = await import("../src/tool/webfetch.ts")
    const gate = new PermissionGate(answer, { root: shared })
    set(gate)
    const context = createToolContext({ cwd: shared, root: shared, sessionID: "s", ask: (input) => gate.ask(input), onProgress() {}, onMetadata() {} }, { messageID: "m", callID: "c", abortSignal: new AbortController().signal })
    asked.length = 0
    return WebFetchTool.execute({ url }, context).then(() => "fetched", (error: Error) => error.message)
  }
  const modes: Array<[string, (gate: PermissionGate) => void]> = [
    ["plan", (gate) => gate.setMode("plan")], ["dontAsk", (gate) => gate.setMode("default", { dontAsk: true })],
    ["a deny rule for it", (gate) => { gate.setMode("bypass"); gate.setHostRules({ deny: ["WebFetch(domain:*.example.invalid)"] }) }],
  ]
  for (const [name, set] of modes) {
    test(`${name}: is refused`, async () => { expect(await refusal(set)).toStartWith("Permission denied") })
    // Whoever runs the name server of that domain reads the name, and the model can put anything in it
    test(`★ ${name}: and nobody is asked for it by name`, async () => { await refusal(set); expect(asked).toEqual([]) })
  }

  test("★ an approved name that leads into the user's own network is a question of its own", async () => {
    const seen: Array<string[] | undefined> = []
    const result = await refusal((gate) => gate.setMode("default"), "https://inside.example.invalid/", async ({ reasons }) => { seen.push(reasons); return seen.length === 1 ? "once" : "reject" })
    expect(result).toStartWith("Permission denied")
    expect(seen).toEqual([[], ["inside.example.invalid resolves to 10.0.0.1, which is on this machine or this private network"]])
    expect(asked).toEqual(["inside.example.invalid"])
  })
})
