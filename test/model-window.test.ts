/**
 * From what the server says to what the session does with it: the gauge, the notice, the
 * refusal to start, and a reply that has to begin again. In one process, against a scripted
 * server.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { Processor } from "../src/agent/processor.ts"
import { collectFinalText } from "../src/agent/collect-text.ts"
import { Emitter, type UIEvent } from "../src/agent/events.ts"
import { newMessageID, newSessionID } from "../src/session/id.ts"
import { Store } from "../src/session/store.ts"
import type { AssistantMessage } from "../src/session/schema.ts"
import type { LLMEvent } from "../src/llm/types.ts"
import { broken, finish, LLAMA_PROPS, modelServer, progress, text, type ModelServer } from "./helpers/model-server.ts"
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

  test("a server that gives too little is refused at the start, before anything is opened", async () => {
    server = modelServer({ get: { "/props": props(4_096) } })
    bench = hostBench(server, {}, { limit: { context: 65_536, output: 8_000 } })
    await expect(bench.open()).rejects.toThrow("stub/m has a context window of 4096 tokens")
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

  test("switching to another model asks for its window too", async () => {
    server = modelServer({ get: { "/v1/models": { data: [{ id: "m", max_model_len: 32_768 }, { id: "big", max_model_len: 131_072 }] } } })
    bench = hostBench(server)
    const host = await bench.open()
    expect(host.models.switch("stub/big")).toBeUndefined()
    for (let i = 0; i < 100 && host.models.limit().context !== 131_072; i++) await Bun.sleep(10)
    expect(host.models.limit().context).toBe(131_072)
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
