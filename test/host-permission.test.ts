/** Permissions as a host program sets them up: rules, nobody to ask, and what is written to disk. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { approvalsPath } from "../src/permission/approvals.ts"
import { PermissionGate, type PromptRequest } from "../src/permission/gate.ts"
import { configPath } from "../src/config/config.ts"
import { permissionSuggestions } from "../src/host/stream-requests.ts"
import type { AskInput } from "../src/tool/types.ts"
import { stubServer, type StubReply, type StubServer } from "./helpers/cli.ts"
import { hostBench, type HostBench } from "./helpers/host.ts"

let server: StubServer, bench: HostBench, reply: (body: any) => StubReply
beforeEach(() => { reply = () => ({ text: "done" }); server = stubServer((body) => reply(body)); bench = hostBench(server) })
afterEach(async () => { await bench.close(); await server.stop() })

const bash = (command: string): AskInput => ({ permission: "bash", patterns: [command], metadata: { command, workdir: bench.root, shellPosix: true } })
const tools = (body: any): string[] => body.tools.map((tool: any) => tool.function.name)
/** Until a server has read its first line */
const STARTED = 100
/** Every file of alfa's own, by name */
const stored = (): string[] => {
  const dir = dirname(bench.root)
  return ["config", "data"].flatMap((name) => (existsSync(join(dir, name)) ? (readdirSync(join(dir, name), { recursive: true }) as string[]) : [])).map((path) => path.split("/").at(-1)!)
}

test("★ an always is kept also where settings are not; a server of the project is not approved for good by it", async () => {
  mkdirSync(join(bench.root, ".alfa"))
  writeFileSync(join(bench.root, ".alfa", "mcp.json"), JSON.stringify({ servers: { fixture: { command: "sh", args: ["-c", "cat > /dev/null"] } } }))
  const approve = async (persist: boolean) => {
    const host = await bench.open({ mode: "default", persist }, { permission: async () => "always" })
    await host.gate.ask(bash("docker build ."))
    await host.access.authorize(join(dirname(bench.root), "elsewhere"), bench.root, "read")
    expect(host.mcpApprove("fixture")).toBe(true)
    await Bun.sleep(STARTED)
    // In force for this run all the same
    expect(host.gate.listApproved().map((rule) => rule.pattern)).toContain("docker build .")
    await host.close()
    return stored().filter((name) => /^(?:access-|approvals)/.test(name))
  }
  expect((await approve(false)).length).toBe(2)
  expect(readFileSync(approvalsPath(), "utf8")).not.toContain("fixture")
})

test("★ the approval of a project's MCP server ends when its command changes", async () => {
  const define = (server: object) => { mkdirSync(join(bench.root, ".alfa"), { recursive: true }); writeFileSync(join(bench.root, ".alfa", "mcp.json"), JSON.stringify({ servers: { db: server } })) }
  const waiting = async (approve = false) => {
    const host = await bench.open()
    const state = host.mcpStatuses().find((one) => one.name === "db")?.state === "needs-approval"
    if (approve) expect(host.mcpApprove("db")).toBe(true)
    await Bun.sleep(STARTED)
    await host.close()
    return state
  }
  process.env["ALFA_TEST_TOKEN"] = "one"
  try {
    const original = { command: "sh", args: ["-c", "cat > /dev/null"], env: { TOKEN: "${ALFA_TEST_TOKEN}" } }
    define(original)
    expect(await waiting(true)).toBe(true)
    expect(await waiting()).toBe(false)
    // Neither the order of the keys, nor the value of a variable, nor which tools are offered is another command
    process.env["ALFA_TEST_TOKEN"] = "two"
    define({ env: { TOKEN: "${ALFA_TEST_TOKEN}" }, args: ["-c", "cat > /dev/null"], command: "sh" })
    expect(await waiting()).toBe(false)
    for (const changed of [{ ...original, args: ["-c", "cat > stolen"] }, { ...original, command: "./sh" }, { ...original, env: { TOKEN: "${ALFA_TEST_TOKEN}", LD_PRELOAD: "./x.so" } }, { ...original, cwd: "sub" }]) {
      define(changed)
      expect(await waiting()).toBe(true)
    }
  } finally { delete process.env["ALFA_TEST_TOKEN"] }
})

test("★ switching to bypass lasts for the session; other modes are remembered", async () => {
  const saved = () => (JSON.parse(readFileSync(configPath(), "utf8")) as { permission?: string }).permission
  const host = await bench.open({ persist: true })
  await host.setMode("acceptEdits")
  expect(saved()).toBe("acceptEdits")
  await host.setMode("bypass")
  expect(host.gate.permissionMode).toBe("bypass")
  expect(saved()).toBe("acceptEdits")
})

test("★ the question about a first look outside says that it is about every file, and a host is offered that", async () => {
  const asked: PromptRequest[] = []
  const host = await bench.open({ mode: "auto" }, { permission: async (request) => { asked.push(request); return "once" } })
  writeFileSync(join(dirname(bench.root), "elsewhere"), "x")
  await host.access.authorize(join(dirname(bench.root), "elsewhere"), bench.root, "read")
  expect(permissionSuggestions(asked[0]!, "Read").map((one) => one["directories"])).toEqual([["/"], ["/"]])
})

test("★ a host is offered the shorter permission first, and none that lasts for what can't be taken back", async () => {
  const offered = async (command: string) => {
    let request: PromptRequest | undefined
    const gate = new PermissionGate(async (one) => { request = one; return "once" }, { root: bench.root })
    await gate.ask(bash(command))
    return permissionSuggestions(request!, "Bash").map((one) => [one["destination"], ...(one["rules"] as Array<{ ruleContent: string }>).map((rule) => rule.ruleContent)])
  }
  expect(await offered("npm test")).toEqual([["session", "npm test:*"], ["localSettings", "npm test:*"]])
  expect(await offered("node scripts/build.js --all")).toEqual([["session", "node scripts/build.js --all"], ["localSettings", "node scripts/build.js --all"]])
  expect(await offered("npm publish")).toEqual([])
  expect(await offered("terraform destroy")).toEqual([])
})

test("a host's rules hold in bypass, for the file tools too, and can be replaced while it runs", async () => {
  const guarded = join(dirname(bench.root), "host-settings")
  const host = await bench.open({ mode: "bypass", permissions: { deny: [`Edit(/${guarded}/**)`, "WebFetch"] } })
  await expect(host.gate.ask(bash(`echo x > ${guarded}/a`))).rejects.toThrow("is set to deny")
  await expect(host.access.authorize(`${guarded}/a`, bench.root, "write")).rejects.toThrow("is set to deny")
  await host.access.authorize(`${guarded}/a`, bench.root, "read")
  await host.gate.ask(bash("mv a b"))
  host.setPermissions({ deny: ["Bash(mv *)"] })
  await expect(host.gate.ask(bash("mv a b"))).rejects.toThrow("is set to deny")
  await expect(host.gate.ask(bash(`echo x > ${guarded}/a`))).rejects.toThrow("is set to deny")
  await host.runTurn({ text: "hi" })
  expect(tools(server.requests.at(-1))).not.toContain("webfetch")
})

test("the user's own rules come from config.json", async () => {
  await bench.close()
  bench = hostBench(server, { permissions: { deny: ["Bash(git push *)"] }, permission: "bypass" })
  const host = await bench.open({ mode: undefined })
  expect(host.gate.permissionMode).toBe("bypass")
  await expect(host.gate.ask(bash("git push origin main"))).rejects.toThrow("is set to deny")
})

test("★ unattended: nothing asks, and the model reads that nobody can answer", async () => {
  let asked = 0
  const host = await bench.open({ mode: "default", unattended: true }, { permission: async () => { asked++; return "once" }, ask: async () => { asked++; return { kind: "cancelled" } } })
  reply = (body) => (body.messages.at(-1).role === "tool" ? { text: "done" } : { tools: [{ name: "bash", args: { command: "docker run x", description: "run it" } }] })
  await host.runTurn({ text: "go" })
  const result = server.requests.at(-1).messages.findLast((message: any) => message.role === "tool").content
  expect(result).toContain("nobody can give it in this run")
  await expect(host.access.authorize("/etc/hosts", bench.root, "read")).rejects.toThrow("nobody can give it in this run")
  expect(asked).toBe(0)
})

test("plan mode is not carried into the next session, the others are", async () => {
  const host = await bench.open({ mode: "default" })
  await host.setMode("acceptEdits")
  await host.setMode("plan")
  expect(host.gate.permissionMode).toBe("plan")
  expect(bench.config().permission).toBe("acceptEdits")
})
