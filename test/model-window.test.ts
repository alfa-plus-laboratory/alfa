/**
 * From what the server says to what the session does with it: the gauge, the notice, the
 * refusal to start, and a reply that has to begin again. Against a scripted server, in one
 * process where the screen isn't the point.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Processor } from "../src/agent/processor.ts"
import { collectFinalText } from "../src/agent/collect-text.ts"
import { Emitter, type UIEvent } from "../src/agent/events.ts"
import { renderContextReport } from "../src/cli/context.ts"
import { newMessageID, newSessionID } from "../src/session/id.ts"
import { Store } from "../src/session/store.ts"
import type { AssistantMessage } from "../src/session/schema.ts"
import type { LLMEvent } from "../src/llm/types.ts"
import { broken, finish, LLAMA_PROPS, modelServer, progress, text, type ModelServer } from "./helpers/model-server.ts"
import { workspace, type Workspace } from "./helpers/cli.ts"
import { hostBench, type HostBench } from "./helpers/host.ts"

let server: ModelServer | undefined, bench: HostBench | undefined
afterEach(async () => { await bench?.close(); server?.stop(); bench = server = undefined })
const props = (context: number) => ({ ...LLAMA_PROPS, default_generation_settings: { n_ctx: context } })

describe("the server's window in a session", () => {
  test("★ configured larger than the server has: the server's is used, and the user hears it once", async () => {
    server = modelServer({ get: { "/props": props(32_768) } })
    bench = hostBench(server, {}, { limit: { context: 131_072, output: 8_000 } })
    const host = await bench.open()
    expect(host.models.limit()).toEqual({ context: 32_768, output: 8_000 })
    expect(host.meter.snapshot.limit).toBe(32_768)
    await host.runTurn({ text: "one" })
    await host.runTurn({ text: "two" })
    const said = bench.notices.filter((one) => one.text.includes("131072"))
    expect(said.map((one) => one.text)).toEqual(["The server runs stub/m with a window of 32768 tokens, not the configured 131072. Using 32768."])
  })

  test("a server that gives too little is refused at the start, before anything is opened, with the way to give more", async () => {
    server = modelServer({ get: { "/props": props(4_096) } })
    bench = hostBench(server, {}, { limit: { context: 65_536, output: 8_000 } })
    await expect(bench.open()).rejects.toThrow("stub/m has a context window of 4096 tokens. alfa needs at least 16384. Start the server with a larger one: llama-server -c 32768")
  })

  test("★ with somebody to choose another model it opens all the same: no request goes out, and /model or a larger server end that", async () => {
    let context = 4_096
    server = modelServer({ get: { "/props": () => Response.json(props(context)), "/v1/models": { data: [{ id: "m" }, { id: "big" }] } } })
    bench = hostBench(server)
    const host = await bench.open({ openAnyway: true }), small = "stub/m has a context window of 4096 tokens"
    expect(bench.notices.map((one) => one.text)).toEqual([expect.stringContaining(small)])
    expect(await host.runTurn({ text: "one" })).toEqual({ verdict: "context-too-small", errorKind: "context_overflow", error: expect.stringContaining(small) })
    expect(server.bodies).toHaveLength(0)
    context = 32_768
    expect(await host.runTurn({ text: "two" })).toEqual({ verdict: "answered" })
    expect(host.models.limit().context).toBe(32_768)
    // What was asked in between is not lost
    expect(JSON.stringify(server.bodies[0].messages)).toContain("one")
  })

  test("★ a server that came up after alfa is asked again before the first message", async () => {
    let up = false
    server = modelServer({ get: { "/props": () => up ? Response.json(props(65_536)) : new Response("loading", { status: 503 }) } })
    bench = hostBench(server)
    const host = await bench.open()
    expect(host.models.limit().context).toBe(32_768)
    up = true
    await host.runTurn({ text: "go" })
    expect(host.models.limit().context).toBe(65_536)
    expect(bench.notices).toEqual([])
  })

  test.each([["lists its models", { "/v1/models": { data: [{ id: "m" }] } }], ["says nothing at all", {}]])("★ a window that is only assumed is said so once, with the number and the setting: a server that %s", async (_, get) => {
    server = modelServer({ get })
    bench = hostBench(server)
    const host = await bench.open()
    await host.runTurn({ text: "one" })
    await host.runTurn({ text: "two" })
    expect(bench.notices.map((one) => one.text)).toEqual(["The window of stub/m is not known, 32768 tokens are assumed. Set the real one in /settings → Model window."])
    expect(renderContextReport(host.measure(), "stub/m")).toContain("so 32k is used")
  })

  test("★ a server restarted with less: the refused prompt corrects the gauge in the same turn", async () => {
    server = modelServer({
      get: { "/props": props(65_536) },
      chat: () => Response.json({ error: { code: 400, message: "request (30000 tokens) exceeds the available context size (16384 tokens), try increasing it", type: "exceed_context_size_error", n_prompt_tokens: 30_000, n_ctx: 16_384 } }, { status: 400 }),
    })
    bench = hostBench(server)
    const host = await bench.open()
    expect(host.meter.snapshot.limit).toBe(65_536)
    await host.runTurn({ text: "go" })
    expect(host.models.limit().context).toBe(16_384)
    expect(host.meter.snapshot.limit).toBe(16_384)
  })

  test("★ switching asks for the window first: the receipt has it, and a model that can't work is neither used nor saved", async () => {
    const served = (id: string, max_model_len: number) => ({ id, max_model_len, owned_by: "vllm" })
    server = modelServer({ get: { "/v1/models": { data: [served("m", 32_768), served("big", 131_072), served("tiny", 8_192)] } } })
    bench = hostBench(server)
    const host = await bench.open()
    expect(await host.models.switch("stub/big")).toBeUndefined()
    expect(host.meter.snapshot.limit).toBe(131_072)
    expect(bench.config().model).toBe("stub/big")
    expect(await host.models.switch("stub/tiny")).toBe("stub/tiny has a context window of 8192 tokens. alfa needs at least 16384. Start the server with a larger one: vllm serve <model> --max-model-len 32768")
    expect([host.spec(), bench.config().model]).toEqual(["stub/big", "stub/big"])
  })

  test("off means off: a setting chosen once reaches the server, one never chosen doesn't", async () => {
    server = modelServer({ get: { "/props": LLAMA_PROPS } })
    bench = hostBench(server)
    const host = await bench.open()
    await host.runTurn({ text: "one" })
    host.setThinking(false)
    await host.runTurn({ text: "two" })
    host.setThinking(true)
    host.setEffort("none")
    await host.runTurn({ text: "three" })
    expect(server.bodies.map((body) => body.chat_template_kwargs?.enable_thinking)).toEqual([undefined, false, false])
  })
})

describe("what a person at a terminal sees of it", () => {
  /** The start on a real terminal, until the input box is there; then what is typed */
  async function screen(space: Workspace, ...typed: Array<{ line: string; until: string }>): Promise<string> {
    let out = ""
    const terminal = new (Bun as any).Terminal({ cols: 140, rows: 40, data: (_: unknown, bytes: Uint8Array) => { out += new TextDecoder().decode(bytes) } })
    const child = space.terminal(terminal)
    const until = async (what: string, from = 0): Promise<void> => { for (let i = 0; i < 400 && !out.slice(from).includes(what); i++) await Bun.sleep(25) }
    try {
      await until("window")
      await Bun.sleep(300)
      for (const { line, until: what } of typed) {
        const from = out.length
        terminal.write(line)
        await Bun.sleep(100)
        terminal.write("\r")
        await until(what, from)
      }
      return out
    } finally { child.kill(); await child.exited; terminal.close() }
  }
  const below = (out: string): string => out.slice(out.lastIndexOf("\x1b[2J"))

  test("★ what is said before the screen is cleared stands below the banner", async () => {
    server = modelServer({ get: { "/props": props(32_768) } })
    const space = workspace(server, {}, { limit: { context: 131_072, output: 8_000 } }), auth = join(space.dir, "data", "alfa", "auth.json")
    try {
      mkdirSync(dirname(auth), { recursive: true })
      writeFileSync(auth, "{}", { mode: 0o644 })
      mkdirSync(join(space.root, ".alfa"))
      writeFileSync(join(space.root, ".alfa/config.json"), '{"permissions":{"deny":["Read(.env)"]}}')
      const seen = below(await screen(space))
      // Rules that don't apply are worth a line, or nobody finds out before it matters
      expect(seen).toContain("The permissions in")
      expect(seen).toContain("not the configured 131072. Using 32768.")
      expect(seen).toContain("is readable by other users")
    } finally { space.remove() }
  }, 30_000)

  test("★ too small a window doesn't lock anybody out: the reason, and /model works; -p gets the reason alone", async () => {
    const served = (id: string, max_model_len: number) => ({ id, max_model_len, owned_by: "vllm" })
    server = modelServer({ get: { "/v1/models": { data: [served("m", 8_192), served("big", 65_536)] } } })
    const space = workspace(server), reason = "stub/m has a context window of 8192 tokens"
    try {
      const { exit, stderr } = await space.run(["-p", "hi"])
      expect([exit, stderr]).toEqual([1, expect.stringContaining(reason)])
      const out = below(await screen(space, { line: "/model stub/big", until: "default for next time" }))
      expect(out).toContain(reason)
      expect(out).toContain("switched to stub/big · 64k window")
      expect(JSON.parse(readFileSync(join(space.dir, "config", "alfa", "config.json"), "utf8")).model).toBe("stub/big")
    } finally { space.remove() }
  }, 30_000)
})

describe("a reply that begins again", () => {
  test("★ the lost half is gone from the history, and the model never sees it", async () => {
    server = modelServer({ get: { "/props": LLAMA_PROPS }, chat: (_, index) => (index === 0 ? broken([progress(5, 9), text("half a sen")]) : [text("whole"), finish()]) })
    bench = hostBench(server)
    const host = await bench.open()
    expect(await host.runTurn({ text: "go" })).toEqual({ verdict: "answered" })
    const stored = host.store.listAll(host.session.id).at(-1)!.parts
    expect(stored.flatMap((part) => (part.type === "text" ? [part.text] : []))).toEqual(["whole"])
    expect(stored.filter((part) => part.type === "step-finish")).toHaveLength(1)
    const kinds = bench.events.map((event) => event.type)
    expect(kinds.indexOf("prefill")).toBeLessThan(kinds.indexOf("message.restart"))
    expect(kinds.indexOf("message.restart")).toBeLessThan(kinds.indexOf("retry"))
    await host.runTurn({ text: "more" })
    expect(JSON.stringify(server.bodies.at(-1).messages)).not.toContain("half a sen")
  }, 15_000)

  test("a call that never came complete leaves no trace either", async () => {
    const store = new Store(":memory:"), sessionID = newSessionID()
    store.createSession(sessionID, "/tmp")
    const user = newMessageID()
    store.upsertMessage({ id: user, sessionID, role: "user", timeCreated: 1 })
    const message: AssistantMessage = { id: newMessageID(), sessionID, role: "assistant", parentID: user, providerID: "p", modelID: "m", cost: 0, timeCreated: 2 }
    store.upsertMessage(message)
    const emitter = new Emitter<UIEvent>(), seen: UIEvent[] = []
    emitter.on((event) => seen.push(event))
    const processor = new Processor(store, emitter, message, { ref: { providerID: "p", modelID: "m" }, limit: { context: 1, output: 1 }, supportsThinking: false, promptTemplate: "default", cacheInInput: true })
    const events: LLMEvent[] = [
      { type: "tool-input-start", callID: "a", tool: "write" }, { type: "tool-input-delta", callID: "a", text: '{"x' }, { type: "restart" },
      { type: "tool-input-start", callID: "b", tool: "read" }, { type: "tool-call", callID: "b", tool: "read", input: {} }, { type: "tool-result", callID: "b", tool: "read", output: "ok" },
    ]
    const outcome = await processor.run((async function* () { yield* events })())
    processor.cleanup("done")
    expect(outcome.toolCalls).toBe(1)
    expect(store.listParts(message.id).flatMap((part) => (part.type === "tool" ? [[part.callID, part.state.status]] : []))).toEqual([["b", "completed"]])
    expect(seen.find((event) => event.type === "tool.input")).toMatchObject({ delta: '{"x', part: { tool: "write" } })
    store.close()
  })

  test("a summary is made of the second reply alone", async () => {
    const events: LLMEvent[] = [{ type: "text-delta", id: "t", text: "lost" }, { type: "restart" }, { type: "text-delta", id: "t", text: "kept" }]
    expect(await collectFinalText({ events: (async function* () { yield* events })() }, 6)).toBe("kept")
  })
})
