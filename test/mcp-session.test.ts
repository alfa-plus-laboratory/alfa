/** MCP servers in a session: what the first request holds, and what /mcp's data says. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { join } from "node:path"
import { hostBench, type HostBench } from "./helpers/host.ts"
import { stubServer, workspace, type StubServer } from "./helpers/cli.ts"

let model: StubServer, bench: HostBench | undefined, mcp: ReturnType<typeof Bun.serve>, handshakeMs: number, up: boolean
beforeEach(() => {
  handshakeMs = 0; up = true; bench = undefined
  model = stubServer(() => ({ text: "done" }))
  mcp = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    if (!up) return new Response("", { status: 503 })
    if (request.method !== "POST") return new Response(null, { status: 405 })
    const { id, method } = await request.json() as { id?: number; method: string }
    if (id === undefined) return new Response(null, { status: 202 })
    if (method === "initialize") await Bun.sleep(handshakeMs)
    return Response.json({ jsonrpc: "2.0", id, result: method === "initialize" ? { protocolVersion: "2025-06-18" } : { tools: [
      { name: "find", description: "Find it", inputSchema: { type: "object", properties: { q: { type: "string", pattern: "[a-z]" } } }, _meta: { "anthropic/alwaysLoad": true } }, { name: "drop" },
    ] } })
  } })
})
afterEach(async () => { await bench?.close(); await model.stop(); void mcp.stop(true) })

const config = () => ({ mcp: { servers: { web: { url: `${mcp.url.origin}/mcp`, tools: { exclude: ["drop"] } } } } })
const names = (body: any): string[] => body.tools.map((tool: any) => tool.function.name)

test("★ the first request waits for a server that is still connecting, and has its tools", async () => {
  handshakeMs = 400
  bench = hostBench(model, config())
  const host = await bench.open()
  await host.runTurn({ text: "go" })
  expect(names(model.requests[0])).toContain("mcp__web__find")
  expect(names(model.requests[0])).not.toContain("mcp__web__drop")
  expect(JSON.stringify(model.requests[0].tools.find((tool: any) => tool.function.name === "mcp__web__find"))).toContain("(pattern: [a-z])")
  expect(await host.mcpCheck()).toMatchObject([{ name: "web", state: "ready", tools: 1 }])
  up = false
  expect((await host.mcpCheck())[0]).toMatchObject({ state: "failed", tools: 1 })
  up = true
  expect([await host.mcpReconnect("web"), await host.mcpSetEnabled("web", false), host.mcpStatuses()[0]!.state]).toEqual([true, true, "off"])
})

test("★ esc while waiting ends the turn, and the message is kept", async () => {
  handshakeMs = 3_000
  bench = hostBench(model, config())
  const host = await bench.open(), begun = Date.now()
  const turn = host.runTurn({ text: "go" })
  setTimeout(() => host.interrupt(), 50)
  expect(await turn).toMatchObject({ interrupted: true })
  expect(Date.now() - begun).toBeLessThan(1_500)
  expect(model.requests).toHaveLength(0)
  expect(host.store.listAll(host.session.id)[0]!.parts.some(part => part.type === "text" && part.text === "go")).toBe(true)
})

test("/mcp on the command line: what is, what isn't, and how to go on", async () => {
  const space = workspace(model, { mcp: { servers: {
    ...config().mcp.servers, gone: { command: join("/", "no", "such", "server") }, broken: { url: "ftp://x" },
  } } })
  try {
    const { stdout } = await space.run([], { stdin: "/mcp reconnect web\n/mcp reconnect gone\n/mcp reconnect nobody\n/mcp\n" })
    expect(stdout).toContain("web is connected")
    expect(stdout).toMatch(/● web global {2}1 tool/)
    expect(stdout).toMatch(/● gone global\n +could not start "\/no\/such\/server"/)
    expect(stdout).toContain('"url" must start with http:// or https://')
    expect(stdout).toContain("gone could not be connected")
    expect(stdout).toContain('no server called "nobody"')
  } finally { space.remove() }
})
