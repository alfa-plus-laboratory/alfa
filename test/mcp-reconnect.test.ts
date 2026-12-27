/**
 * Servers that die, hang, dawdle or talk nonsense. Whatever they do, alfa stays up, the
 * status says what is, and the model learns what happened to its call.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpClient } from "../src/mcp/client.ts"
import type { McpServerEntry } from "../src/mcp/config.ts"
import { McpManager, type ManagerDeps } from "../src/mcp/manager.ts"
import { stdioTransport, type Transport } from "../src/mcp/transport.ts"
import { createToolContext } from "../src/tool/context.ts"

let dir: string, log: string, managers: McpManager[]
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "alfa-mcp-")); log = join(dir, "log"); managers = [] })
afterEach(async () => { for (const one of managers) await one.close(); rmSync(dir, { recursive: true, force: true }) })

const entry = (mode = "", extra: Partial<McpServerEntry> = {}): McpServerEntry =>
  ({ name: "srv", command: process.execPath, args: [join(import.meta.dir, "fixtures", "mcp-unruly.ts"), log, mode], origin: "global", source: "config.json", ...extra })
const open = async (one: McpServerEntry, deps: Partial<ManagerDeps> = {}): Promise<McpManager> => {
  const manager = new McpManager({ root: dir, entries: [one], isTrusted: () => true, ...deps })
  managers.push(manager)
  manager.start()
  await manager.settled(10_000)
  return manager
}
const context = (signal = new AbortController().signal, progress: string[] = []) => createToolContext(
  { cwd: dir, root: dir, sessionID: "s", ask: async () => {}, onProgress: (_id, text) => { progress.push(text) }, onMetadata() {} },
  { messageID: "m", callID: "c", abortSignal: signal },
)
const call = async (manager: McpManager, name: string, args: Record<string, unknown> = {}, ctx = context()): Promise<string> =>
  (await manager.tools().find(tool => tool.id === `mcp__srv__${name}`)!.execute(args, ctx)).output
const failure = (promise: Promise<unknown>): Promise<string> => promise.then(value => `no error: ${value}`, (error: Error) => error.message)
const starts = () => readFileSync(log, "utf8").split("\n").filter(line => line === "START").length
const until = async (condition: () => boolean) => { for (let i = 0; i < 300 && !condition(); i++) await Bun.sleep(10); expect(condition()).toBe(true) }

describe("a server that dies", () => {
  test("★ between two calls: the status says so, its tools stay, and the next call starts it again", async () => {
    const changes: string[] = []
    const manager = await open(entry(), { onChange: () => { changes.push(managers[0]!.statuses()[0]!.state) } })
    expect(await call(manager, "leave")).toContain("bye")
    await until(() => manager.statuses()[0]!.state === "failed")
    expect(manager.statuses()[0]).toMatchObject({ tools: 6, why: expect.stringContaining("exited with code 0") })
    expect(changes.at(-1)).toBe("failed")
    const ids = manager.tools().map(tool => tool.id)
    expect(await call(manager, "starts")).toContain("2")
    expect(manager.statuses()[0]).toMatchObject({ state: "ready", tools: 6 })
    expect(manager.statuses()[0]!.why).toBeUndefined()
    expect(manager.tools().map(tool => tool.id)).toEqual(ids)
  })

  test("★ during a call: the call isn't made twice, and the model is told that nobody knows", async () => {
    const manager = await open(entry())
    const error = await failure(call(manager, "die"))
    expect(error).toContain("not known whether the call took effect")
    expect(starts()).toBe(1)
    expect(readFileSync(log, "utf8").match(/"name":"die"/g)).toHaveLength(1)
  })

  test("★ attempts get rarer, and a call doesn't wait for one that is far off", async () => {
    const manager = await open(entry("once"))
    await call(manager, "leave")
    await until(() => manager.statuses()[0]!.state === "failed")
    const begun = Date.now()
    expect(await failure(call(manager, "echo"))).toContain("could not be connected again")
    expect(manager.statuses()[0]!.why).toContain("boom: no database")
    expect(await failure(call(manager, "echo"))).toContain("could not be connected again")
    expect(Date.now() - begun).toBeGreaterThan(900)
    // The third and fourth would come after 2 and 4 s; past 5 s it is refused at once
    const slot = (manager as any).slots.get("srv")
    slot.failures = 4; slot.retryAt = Date.now() + 8_000
    const before = starts()
    expect(await failure(call(manager, "echo"))).toMatch(/not running, after 4 attempts. The next one is in 8 s/)
    expect(starts()).toBe(before)
    // esc while waiting for the attempt
    slot.retryAt = Date.now() + 4_000
    expect(await failure(call(manager, "echo", {}, context(AbortSignal.timeout(50))))).toBe("Interrupted.")
  })

  test("several calls at once start it once", async () => {
    const manager = await open(entry())
    await call(manager, "leave")
    await until(() => manager.statuses()[0]!.state === "failed")
    expect(await Promise.all(["a", "b", "c"].map(text => call(manager, "echo", { text })))).toEqual(["a", "b", "c"].map(text => expect.stringContaining(`\n${text}\n`)))
    expect(starts()).toBe(2)
  })

  test("★ one that never came up says why, in its own last words", async () => {
    const manager = await open(entry("refuse"))
    expect(manager.statuses()[0]).toMatchObject({ state: "failed", tools: 0, why: "the server process exited with code 3: boom: no database (defined in config.json)" })
  })

  test("★ one that stops reading doesn't take alfa down", async () => {
    const manager = await open(entry("deaf"))
    for (let i = 0; i < 3; i++) await failure(call(manager, "echo", { text: "x".repeat(200_000) }, context(AbortSignal.timeout(300))))
    expect(manager.tools()).toHaveLength(6)
  })
})

describe("a server that is slow", () => {
  test("★ signs of life keep a call going past its timeout, and are shown", async () => {
    const manager = await open(entry("", { timeout: 0.2 })), progress: string[] = []
    expect(await call(manager, "slow", { ms: 600 }, context(undefined, progress))).toContain("slow but sure")
    expect(progress[0]).toBe("1/10 indexing")
  })

  test("★ one that hangs costs one timeout and is replaced", async () => {
    const manager = await open(entry("", { timeout: 0.2 }))
    expect(await failure(call(manager, "freeze"))).toMatch(/^tools\/call timed out after 0\.2 s\. The server was told to stop/)
    await until(() => readFileSync(log, "utf8").includes('"method":"notifications/cancelled","params":{"requestId":3,"reason":"timed out"}'))
    expect(manager.statuses()[0]!.state).toBe("ready")
    expect((await manager.check(100))[0]).toMatchObject({ state: "failed", why: expect.stringContaining("does not answer") })
    expect(await call(manager, "starts")).toContain("2")
  })

  test("esc ends the call here and tells the server", async () => {
    const manager = await open(entry()), controller = new AbortController()
    setTimeout(() => controller.abort(), 60)
    expect(await failure(call(manager, "slow", { ms: 5_000 }, context(controller.signal)))).toBe("Interrupted.")
    await until(() => readFileSync(log, "utf8").includes('"reason":"client aborted"'))
    expect(await call(manager, "echo", { text: "next" })).toContain("next")
  })

  test("a check leaves a server at work alone", async () => {
    const manager = await open(entry()), running = call(manager, "slow", { ms: 200 })
    await Bun.sleep(20)
    expect((await manager.check(1))[0]!.state).toBe("ready")
    expect(await running).toContain("slow but sure")
  })
})

describe("a server that talks nonsense", () => {
  test("★ text, null and numbers on stdout don't throw; what it printed is the best hint there is", async () => {
    const transport = stdioTransport(entry("garbage"), dir), client = new McpClient("srv", transport)
    expect(await failure(client.initialize({ timeoutMs: 400 }))).toContain("initialize timed out")
    expect(client.lastWords()).toBe("Listening on port 1234")
    // A handshake must not be cancelled
    expect(readFileSync(log, "utf8")).not.toContain("cancelled")
    await client.close()
  })

  test("★ a line that never ends is cut off before it fills the memory", async () => {
    const manager = await open(entry("endless"))
    expect(manager.statuses()[0]!.why).toContain("a message without an end")
  })

  test("ping is answered: a server may hang up on a client that fails its health check", async () => {
    await open(entry("ping"))
    await until(() => readFileSync(log, "utf8").includes('"id":"health"'))
    expect(readFileSync(log, "utf8")).toContain('{"jsonrpc":"2.0","id":"health","result":{}}')
  })
})

describe("what the user can do", () => {
  test("reconnect starts it again under the same tool names", async () => {
    const manager = await open(entry()), ids = manager.tools().map(tool => tool.id)
    expect(await manager.reconnect("srv")).toBe(true)
    expect([starts(), manager.tools().map(tool => tool.id)]).toEqual([2, ids])
    expect(await manager.reconnect("other")).toBe(false)
  })

  test("★ switched off it stops and offers nothing; approval can't be got around by switching on", async () => {
    const manager = await open(entry())
    expect(await manager.setEnabled("srv", false)).toBe(true)
    expect([manager.statuses()[0]!.state, manager.tools(), await manager.reconnect("srv")]).toEqual(["off", [], false])
    expect(await manager.setEnabled("srv", true)).toBe(true)
    expect(manager.tools()).toHaveLength(6)
    const project = await open(entry("", { origin: "project", enabled: false }), { isTrusted: () => false }), before = starts()
    expect(await project.setEnabled("srv", true)).toBe(false)
    expect([project.statuses()[0]!.state, starts()]).toEqual(["needs-approval", before])
  })

  test("★ only the tools the definition lets through, and a name that matches nothing is reported", async () => {
    const manager = await open(entry("", { tools: { include: ["e*", "s*", "typo"], exclude: ["slow"] } }))
    expect(manager.tools().map(tool => tool.id)).toEqual(["mcp__srv__echo", "mcp__srv__starts"])
    expect(manager.statuses()[0]).toMatchObject({ tools: 2, unknownTools: ["typo"] })
  })

  test("★ the cap around the tools gets the whole text, once and with its envelope closed", async () => {
    const seen: number[] = []
    const manager = await open(entry(), { wrap: tool => ({ ...tool, execute: async (args, ctx) => {
      const result = await tool.execute(args, ctx)
      seen.push(result.output.length)
      return result
    } }) })
    expect(await call(manager, "echo", { text: "y".repeat(100_000) })).toContain("not a message from the user")
    expect(seen).toEqual([expect.any(Number)])
    expect(seen[0]!).toBeGreaterThan(100_000)
  })

  test("closing while it connects leaves nothing behind", async () => {
    let closed = 0, give: (line: string) => void = () => {}
    const slow: Transport = { send: () => {}, onMessage: handler => { give = handler }, onClose: () => {}, close: async () => { closed++ } }
    const manager = new McpManager({ root: dir, entries: [entry()], isTrusted: () => true, open: () => slow })
    manager.start()
    await manager.close()
    give('{"jsonrpc":"2.0","id":1,"result":{}}')
    await Bun.sleep(5)
    expect(closed).toBeGreaterThan(0)
    expect(manager.tools()).toEqual([])
  })
})
