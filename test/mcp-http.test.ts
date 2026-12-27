/**
 * MCP over HTTP against a scripted server: sessions, event streams, restarts, refusals. What
 * a real one does is decided per request, so each test says how to answer.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { loadMcpConfig, type McpServerEntry } from "../src/mcp/config.ts"
import { McpManager } from "../src/mcp/manager.ts"
import { createToolContext } from "../src/tool/context.ts"

interface Seen { http: string; path: string; headers: Headers; body: any; signal: AbortSignal }
type Answer = (seen: Seen) => Response | undefined | Promise<Response | undefined>

let seen: Seen[], answer: Answer, managers: McpManager[], servers: Array<ReturnType<typeof Bun.serve>>
beforeEach(() => { seen = []; answer = () => undefined; managers = []; servers = [] })
afterEach(async () => { for (const one of managers) await one.close(); for (const one of servers) void one.stop(true) })

const json = (value: unknown, init: ResponseInit = {}) => new Response(typeof value === "string" ? value : JSON.stringify(value), { ...init, headers: { "content-type": "application/json", ...(init.headers as object) } })
const result = (seen: Seen, value: unknown) => json({ jsonrpc: "2.0", id: seen.body.id, result: value })
const text = (value: string) => ({ content: [{ type: "text", text: value }] })
const event = (value: unknown, id?: string) => `${id ? `id: ${id}\n` : ""}data: ${JSON.stringify(value)}\n\n`
/** An event stream in these pieces, a moment apart */
const stream = (...pieces: Array<string | Uint8Array>) => new Response(new ReadableStream({ async start(controller) {
  for (const piece of pieces) {
    controller.enqueue(typeof piece === "string" ? new TextEncoder().encode(piece) : piece)
    await Bun.sleep(5)
  }
  controller.close()
} }), { headers: { "content-type": "text/event-stream" } })
const calls = () => seen.filter(one => one.body?.method === "tools/call").length

const serve = (port = 0) => {
  const server = Bun.serve({ port, hostname: "127.0.0.1", idleTimeout: 30, async fetch(request) {
    const one: Seen = { http: request.method, path: new URL(request.url).pathname, headers: request.headers, body: request.method === "POST" ? await request.json() : undefined, signal: request.signal }
    seen.push(one)
    const scripted = await answer(one)
    if (scripted) return scripted
    switch (one.body?.method) {
      case "initialize": return json({ jsonrpc: "2.0", id: one.body.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "web", version: "1" } } }, { headers: { "mcp-session-id": `session-${seen.filter(each => each.body?.method === "initialize").length}` } })
      case "tools/list": return result(one, { tools: [{ name: "echo" }] })
      case "tools/call": return result(one, text(String(one.body.params.arguments.text ?? "")))
      default: return new Response(null, { status: 202 })
    }
  } })
  servers.push(server)
  return server
}
const entryFor = (url: string, extra: Partial<McpServerEntry> = {}): McpServerEntry => ({ name: "web", url, shown: url, origin: "global", source: "config.json", ...extra })
const open = async (one: McpServerEntry): Promise<McpManager> => {
  const manager = new McpManager({ root: "/", entries: [one], isTrusted: () => true })
  managers.push(manager)
  manager.start()
  await manager.settled(10_000)
  return manager
}
const connect = (extra: Partial<McpServerEntry> = {}) => open(entryFor(`${serve().url.origin}/mcp`, extra))
const call = async (manager: McpManager, value = "hi", signal = new AbortController().signal, progress: string[] = []): Promise<string> =>
  (await manager.tools()[0]!.execute({ text: value }, createToolContext(
    { cwd: "/", root: "/", sessionID: "s", ask: async () => {}, onProgress: (_id, line) => { progress.push(line) }, onMetadata() {} },
    { messageID: "m", callID: "c", abortSignal: signal },
  ))).output
const failure = (promise: Promise<unknown>): Promise<string> => promise.then(value => `no error: ${value}`, (error: Error) => error.message)

describe("talking", () => {
  test("★ headers, session and protocol version go with every request, and the session is ended", async () => {
    // Slow to take the notification: nothing may overtake it
    let initialized = false
    answer = async one => {
      if (one.body?.method === "notifications/initialized") { await Bun.sleep(50); initialized = true }
      if (one.body?.method === "tools/list") expect(initialized).toBe(true)
      return undefined
    }
    const manager = await connect({ headers: { Authorization: "Bearer abc", "X-Team": "blue", Accept: "nonsense" } })
    expect(manager.statuses()[0]).toMatchObject({ state: "ready", tools: 1, server: { name: "web" } })
    expect(await call(manager)).toContain("hi")
    for (const one of seen) expect([one.headers.get("authorization"), one.headers.get("x-team"), one.headers.get("accept")]).toEqual(["Bearer abc", "blue", "application/json, text/event-stream"])
    expect(seen.map(one => [one.headers.get("mcp-session-id"), one.headers.get("mcp-protocol-version")])).toEqual([[null, null], ...seen.slice(1).map(() => ["session-1", "2025-06-18"])])
    await manager.close()
    expect(seen.at(-1)).toMatchObject({ http: "DELETE" })
    expect(seen.at(-1)!.headers.get("mcp-session-id")).toBe("session-1")
  })

  test("★ an event stream: progress, a question from the server, then the answer, cut anywhere", async () => {
    let bytes = new Uint8Array()
    answer = one => {
      if (one.body?.method !== "tools/call") return undefined
      const all = ": hello\r\n\r\n" + event({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: one.body.id, progress: 1, total: 2 } }).replaceAll("\n", "\r\n") +
        event({ jsonrpc: "2.0", id: 77, method: "ping" }) + 'event: message\ndata: {"jsonrpc":"2.0",\ndata: "id":' + one.body.id + ',"result":{"content":[{"type":"text","text":"日本"}]}}\n\n'
      bytes = new TextEncoder().encode(all)
      return stream(...Array.from({ length: Math.ceil(bytes.length / 7) }, (_, index) => bytes.slice(index * 7, index * 7 + 7)))
    }
    const manager = await connect(), progress: string[] = []
    expect(await call(manager, "x", undefined, progress)).toContain("日本")
    expect(progress).toEqual(["1/2"])
    await Bun.sleep(20)
    expect(seen.some(one => one.body?.id === 77 && one.body.result !== undefined)).toBe(true)
  })

  test("a redirect on the same host is followed and remembered; to another host nothing is sent", async () => {
    answer = one => one.path === "/mcp" ? new Response(null, { status: 307, headers: { location: "/mcp/" } }) : undefined
    const manager = await connect()
    expect(await call(manager)).toContain("hi")
    expect(seen.filter(one => one.path === "/mcp")).toHaveLength(1)

    const other = serve(), count = seen.length
    answer = one => one.headers.get("host") === other.url.host ? undefined : new Response(null, { status: 302, headers: { location: `${other.url.origin}/login?token=1` } })
    const refused = await connect({ headers: { "X-Key": "k" } })
    expect(refused.statuses()[0]!.why).toContain(`redirects to ${other.url.origin} — put the address`)
    expect(seen.slice(count).every(one => one.headers.get("host") !== other.url.host)).toBe(true)
  })
})

describe("a server that goes away", () => {
  test.each([404, 400])("★ restarted, it doesn't know the session (%d): a new one is opened and the call made again", async status => {
    const manager = await connect()
    answer = one => one.headers.get("mcp-session-id") === "session-1" ? json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Bad Request: No valid session ID provided" } }, { status }) : undefined
    expect(await call(manager)).toContain("hi")
    expect(seen.at(-1)!.headers.get("mcp-session-id")).toBe("session-2")
    expect(manager.statuses()[0]!.state).toBe("ready")
  })

  test("★ down and up again", async () => {
    const server = serve(), port = server.port!
    const manager = await open(entryFor(`http://127.0.0.1:${port}/mcp`))
    await server.stop(true)
    expect((await manager.check())[0]).toMatchObject({ state: "failed", tools: 1, why: expect.stringContaining(`could not connect to http://127.0.0.1:${port}/mcp`) })
    expect(await failure(call(manager))).toContain("could not be connected again")
    serve(port)
    expect(await call(manager, "back")).toContain("back")
    expect(manager.statuses()[0]!.state).toBe("ready")
  })

  test("★ an answer that breaks off isn't asked for again: the call may have been carried out", async () => {
    const manager = await connect()
    answer = one => one.body?.method === "tools/call" ? stream(": working\n\n") : undefined
    expect(await failure(call(manager))).toContain("not known whether the call took effect")
    expect(calls()).toBe(1)
  })

  test("★ killed in the middle of a call, headers sent or not", async () => {
    let started = 0, polite = true
    const raw = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(socket, data) {
      const request = data.toString(), body = request.slice(request.indexOf("\r\n\r\n") + 4)
      if (!body.startsWith("{")) return void socket.end("HTTP/1.1 202 Accepted\r\ncontent-length: 0\r\n\r\n")
      const { id, method } = JSON.parse(body)
      if (method === "tools/call") {
        started++
        if (polite) socket.write("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 500\r\n\r\n{")
        socket.flush()
        return void setTimeout(() => socket.terminate(), 10)
      }
      const reply = JSON.stringify({ jsonrpc: "2.0", id, result: method === "initialize" ? { protocolVersion: "2025-06-18" } : { tools: [{ name: "echo" }] } })
      socket.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${reply.length}\r\n\r\n${reply}`)
    } } })
    try {
      const manager = await open(entryFor(`http://127.0.0.1:${raw.port}/mcp`))
      for (polite of [true, false]) expect(await failure(call(manager))).toContain("not known whether the call took effect")
      expect(started).toBe(2)
    } finally { raw.stop(true) }
  })

  test("★ one that can be picked up is, from the last event seen", async () => {
    const manager = await connect()
    let id: number
    answer = one => {
      if (one.body?.method === "tools/call") { id = one.body.id; return stream("retry: 10\nid: e1\ndata:\n\n") }
      if (one.http === "GET") return one.headers.get("last-event-id") === "e1" ? stream("id: e2\ndata:\n\n") : stream(event({ jsonrpc: "2.0", id, result: text("at last") }))
      return undefined
    }
    expect(await call(manager)).toContain("at last")
    expect([calls(), seen.filter(one => one.http === "GET").map(one => one.headers.get("last-event-id"))]).toEqual([1, ["e1", "e2"]])
  })
})

describe("a server that is slow", () => {
  test.each(["timeout", "esc"])("★ giving up (%s) tells the server and drops the connection", async why => {
    const manager = await connect({ timeout: 0.1 })
    let dropped = false
    answer = one => {
      if (one.body?.method !== "tools/call") return undefined
      one.signal.addEventListener("abort", () => { dropped = true })
      return new Promise(() => {})
    }
    const error = await failure(call(manager, "x", why === "esc" ? AbortSignal.timeout(30) : undefined))
    expect(error).toMatch(why === "esc" ? /^Interrupted\.$/ : /timed out after 0\.1 s/)
    await Bun.sleep(50)
    expect(seen.find(one => one.body?.method === "notifications/cancelled")?.body.params).toMatchObject({ requestId: 3 })
    expect(dropped).toBe(true)
  })
})

describe("a server that talks nonsense", () => {
  const page = "<html><body><h1>Welcome</h1> to   nginx</body></html>"
  test.each<[string, () => Response, string]>([
    ["a web page", () => new Response(page, { headers: { "content-type": "text/html" } }), "not an MCP message (text/html: Welcome to nginx)"],
    ["other JSON", () => json({ hello: 1 }), 'not an MCP message (application/json: {"hello":1})'],
    ["null", () => json("null"), "not an MCP message"],
    ["nothing", () => new Response(null, { status: 202 }), "gave no answer"],
    ["an error page", () => new Response(page, { status: 502 }), "HTTP 502: Welcome to nginx"],
    ["no such page", () => new Response("", { status: 404 }), "nothing answers MCP requests at http"],
    ["wrong method", () => new Response("", { status: 405 }), "does not speak streamable HTTP"],
    ["an endless loop", () => new Response(null, { status: 308, headers: { location: "/mcp" } }), "redirects in circles"],
    ["garbage events", () => stream("data: {oops\n\nfoo\n\ndata: 17\n\n"), "broke off"],
  ])("★ %s instead of a handshake is said in words", async (_name, response, why) => {
    answer = one => one.body?.method === "initialize" ? response() : undefined
    const manager = await connect()
    expect(manager.statuses()[0]).toMatchObject({ state: "failed", tools: 0 })
    expect(manager.statuses()[0]!.why).toContain(why)
  })

  test("a call answered with nonsense fails alone, the next one works", async () => {
    const manager = await connect()
    answer = one => one.body?.params?.arguments?.text === "bad" ? new Response(page, { status: 500 }) : undefined
    expect(await failure(call(manager, "bad"))).toContain("HTTP 500")
    expect(await call(manager, "good")).toContain("good")
  })
})

describe("secrets", () => {
  test("★ a refused token is reported by the header's name, and a server that repeats it is censored", async () => {
    const server = serve(), token = "tok-1234567890abcdef"
    answer = one => one.body?.method === "initialize" ? new Response(`bad token ${one.headers.get("x-api-key")} ${one.headers.get("authorization")}`, { status: 500 }) : undefined
    const config = (extra: object = {}) => loadMcpConfig({
      global: { web: { url: `${server.url.origin}/\${MY_PATH_TOKEN}/mcp`, headers: { "X-Api-Key": "${WEB_TOKEN}", Authorization: "Bearer literal-0123456789" }, ...extra } },
      globalSource: "config.json", env: { WEB_TOKEN: token, MY_PATH_TOKEN: "path-0123456789abc" },
    })
    const { servers, problems } = config()
    expect(problems).toEqual([])
    expect(servers[0]).toMatchObject({ url: `${server.url.origin}/path-0123456789abc/mcp`, headers: { "X-Api-Key": token }, shown: `${server.url.origin}/\${MY_PATH_TOKEN}/mcp (X-Api-Key: \${WEB_TOKEN}, Authorization)` })
    const manager = await open(servers[0]!)
    expect(seen[0]!.headers.get("x-api-key")).toBe(token)
    const said = JSON.stringify(manager.statuses())
    expect(said).toContain("bad token [redacted]")
    for (const secret of [token, "path-0123456789abc", "literal-0123456789"]) expect(said).not.toContain(secret)

    answer = () => new Response("", { status: 401 })
    await manager.reconnect("web")
    expect(manager.statuses()[0]!.why).toContain('refused the credentials (HTTP 401) — check X-Api-Key, Authorization in "headers"')
  })
})
