/**
 * What a server on the user's own hardware says about itself, and what alfa plans with after
 * that. A window taken from the wrong field raises no error here: it shows as a refused
 * prompt, or a silently shortened one, an hour into a session.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { probeServer } from "../src/llm/probe.ts"
import { isLocalEndpoint } from "../src/llm/endpoint.ts"
import { buildRegistry } from "../src/llm/setup.ts"
import { drain, LLAMA_MODELS, LLAMA_PROPS, modelServer, registryFor, ask, text, finish, type ModelServer } from "./helpers/model-server.ts"
import { stream } from "../src/llm/stream.ts"
import { ContextOverflowError } from "../src/llm/types.ts"

let server: ModelServer | undefined
afterEach(() => { server?.stop(); server = undefined })
const serve = (options: Parameters<typeof modelServer>[0]): ModelServer => (server = modelServer(options))

describe("probeServer", () => {
  test("llama.cpp: the running window, never the trained one", async () => {
    const { url } = serve({ get: { "/props": LLAMA_PROPS, "/v1/models": LLAMA_MODELS } })
    expect(await probeServer({ baseURL: url, modelID: "qwen3.5-2b" })).toEqual({
      kind: "llama.cpp", context: 32_768, slots: 1, vision: false, effortLevels: [], thinkingSwitch: true, preservesReasoning: "never", family: "qwen3",
    })
    // An old build without /props fields: the model list has it too
    server!.stop()
    const old = serve({ get: { "/props": { build_info: "b1" }, "/v1/models": { data: [{ id: "x", meta: { n_ctx: 8_192, n_ctx_train: 262_144 } }] } } })
    expect(await probeServer({ baseURL: old.url, modelID: "whatever" })).toEqual({ kind: "llama.cpp", context: 8_192 })
  })

  test("only a trained maximum in the list: no window at all", async () => {
    const { url } = serve({ get: { "/v1/models": { data: [{ id: "x", max_context_length: 262_144, meta: { n_ctx_train: 262_144 } }] } } })
    expect(await probeServer({ baseURL: url, modelID: "x" })).toEqual({ kind: "unknown" })
  })

  test("vLLM and SGLang, told apart by their owner field", async () => {
    for (const kind of ["vllm", "sglang"] as const) {
      const one = modelServer({ get: { "/v1/models": { data: [{ id: "a", owned_by: kind, max_model_len: 4_096 }, { id: "b", owned_by: kind, max_model_len: 65_536 }] } } })
      try { expect(await probeServer({ baseURL: one.url, modelID: "b" })).toEqual({ kind, context: 65_536 }) } finally { one.stop() }
    }
  })

  test("Ollama: the loaded window; before that a fixed num_ctx; otherwise unknown", async () => {
    const card = { capabilities: ["completion", "tools", "thinking"], parameters: "stop \"<|im_end|>\"\nnum_ctx   16384", model_info: { "qwen3.context_length": 262_144 } }
    const loaded = serve({ get: { "/api/ps": { models: [{ name: "qwen3:8b", context_length: 4_096 }] } }, post: { "/api/show": () => card } })
    expect(await probeServer({ baseURL: loaded.url, modelID: "qwen3:8b" })).toEqual({ kind: "ollama", context: 4_096, vision: false, thinkingSwitch: true })
    loaded.stop()
    const idle = serve({ get: { "/api/ps": { models: [] } }, post: { "/api/show": (body) => (body.model === "qwen3:8b" ? card : { capabilities: ["completion", "vision"] }) } })
    expect((await probeServer({ baseURL: idle.url, modelID: "qwen3:8b" }))?.context).toBe(16_384)
    expect(await probeServer({ baseURL: idle.url, modelID: "gemma4" })).toEqual({ kind: "ollama", vision: true, thinkingSwitch: false })
  })

  test("LM Studio: the loaded instance, not max_context_length", async () => {
    const model = { key: "qwen/qwen3", max_context_length: 262_144, capabilities: { vision: true }, loaded_instances: [{ id: "qwen/qwen3", config: { context_length: 8_192, parallel: 4 } }] }
    const { url } = serve({ get: { "/api/v1/models": { models: [model, { key: "idle", max_context_length: 131_072, loaded_instances: [] }] }, "/v1/models": { data: [{ id: "qwen/qwen3" }, { id: "idle" }] } } })
    expect(await probeServer({ baseURL: url, modelID: "qwen/qwen3" })).toEqual({ kind: "lmstudio", context: 8_192, slots: 4, vision: true })
    expect(await probeServer({ baseURL: url, modelID: "idle" })).toEqual({ kind: "lmstudio" })
  })

  test("web pages, errors and nonsense count as no answer", async () => {
    const page = new Response("<html></html>", { headers: { "content-type": "text/html" } })
    const { url } = serve({ get: { "/props": page, "/v1/models": { data: "none" }, "/api/ps": { error: "Unexpected endpoint" }, "/api/v1/models": [] } })
    expect(await probeServer({ baseURL: url, modelID: "x" })).toBeUndefined()
  })

  test("★ a redirect is not followed: it would carry the key to another server", async () => {
    const keys: Array<string | null> = []
    const other = modelServer({ get: { "/v1/models": (request: Request) => { keys.push(request.headers.get("authorization")); return LLAMA_MODELS } } })
    const { url } = serve({ get: { "/v1/models": Response.redirect(`${other.url}/models`, 302) } })
    try {
      expect(await probeServer({ baseURL: url, modelID: "x", headers: { authorization: "Bearer secret" } })).toBeUndefined()
      expect(keys).toEqual([])
    } finally { other.stop() }
  })

  test("a server that accepts and never answers costs one time limit, not four", async () => {
    const { url } = serve({ get: Object.fromEntries(["/props", "/v1/models", "/api/ps", "/api/v1/models"].map((path) => [path, () => Bun.sleep(5_000)])) })
    const started = performance.now()
    expect(await probeServer({ baseURL: url, modelID: "x", timeoutMs: 150 })).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})

describe("what counts as local", () => {
  test("by address, by the missing key, or by the user's word, and only for Chat Completions", () => {
    const chat = (baseURL: string, more = {}) => isLocalEndpoint({ type: "openai-chat", baseURL, ...more })
    for (const url of ["http://127.0.0.1:8080/v1", "http://[::1]:1/v1", "http://192.168.1.9/v1", "http://100.100.1.2:8000/v1", "http://box.local/v1", "http://0.0.0.0:8000/v1", "http://ollama:11434/v1"]) expect([url, chat(url)]).toEqual([url, true])
    for (const url of ["https://api.example.com/v1", "https://8.8.8.8/v1", "not a url"]) expect([url, chat(url)]).toEqual([url, false])
    expect(chat("https://gpu.example.com/v1", { noKey: true })).toBe(true)
    expect(chat("https://gpu.example.com/v1", { local: true })).toBe(true)
    expect(chat("http://127.0.0.1:4000/v1", { local: false })).toBe(false)
    for (const host of ["gpu.lan", "box.home", "box.tail1234.ts.net"]) expect([host, chat(`http://${host}:8080/v1`)]).toEqual([host, true])
    expect(isLocalEndpoint({ type: "anthropic", baseURL: "http://127.0.0.1:8080/v1" })).toBe(false)
  })
})

describe("the window alfa plans with", () => {
  const info = async (options: Parameters<typeof registryFor>[1] = {}, context = 32_768) => {
    const one = modelServer({ get: { "/v1/models": { data: [{ id: "m", owned_by: "vllm", max_model_len: context }] } } })
    try { return await registryFor(one, options).probe("s/m") } finally { one.stop() }
  }

  test("nothing configured: the server's own number", async () => {
    expect(await info()).toMatchObject({ limit: { context: 32_768, output: 16_000 }, limitSource: "server", server: "vllm", local: true, profile: "compact" })
  })

  test("★ configured larger than the server: the server's, and the claim is kept for one notice", async () => {
    const found = await info({ models: { m: { limit: { context: 131_072, output: 8_000 } } } })
    expect(found).toMatchObject({ limit: { context: 32_768, output: 8_000 }, limitSource: "server", declaredContext: 131_072 })
  })

  test("configured smaller: the user's, and there is nothing to say", async () => {
    const found = await info({ models: { m: { limit: { context: 20_000, output: 4_000 } } } })
    expect(found).toMatchObject({ limit: { context: 20_000, output: 4_000 }, limitSource: "config" })
    expect(found.declaredContext).toBeUndefined()
  })

  test("only the output configured: it goes with the server's window", async () => {
    expect(await info({ models: { m: { limit: { output: 2_000 } } } })).toMatchObject({ limit: { context: 32_768, output: 2_000 }, limitSource: "server" })
  })

  test("nobody answers: a cautious guess for a local server, the old one for a hosted one", async () => {
    const { url } = serve({})
    expect(await registryFor({ url }).probe("s/m")).toMatchObject({ limit: { context: 32_768 }, limitSource: "default", profile: "compact" })
    expect(server!.asked.length).toBeGreaterThan(0)
    server!.asked.length = 0
    expect(await registryFor({ url }, { local: false }).probe("s/m")).toMatchObject({ limit: { context: 256_000 }, limitSource: "default", profile: "full" })
    // A hosted endpoint is never asked
    expect(server!.asked).toEqual([])
  })

  test("★ a hosted model behind a gateway of one's own keeps the hosted window and the full prompt", async () => {
    const { url } = serve({ get: { "/v1/models": { data: [{ id: "anthropic/claude-sonnet-5" }] } } })
    const registry = registryFor({ url })
    for (const name of ["anthropic/claude-sonnet-5", "gpt-5.5", "gemini-3-pro", "deepseek-chat", "Kimi-K3", "glm-5", "MiniMax-M3", "qwen3-max"]) {
      const info = await registry.probe(`s/${name}`)
      expect([name, info]).toEqual([name, expect.objectContaining({ limit: { context: 256_000, output: 16_000 }, limitSource: "default", profile: "full" })])
      expect(info.local).toBeUndefined()
    }
    for (const name of ["gpt-oss-20b", "deepseek-r1:8b", "glm-4-9b", "qwen3.5-27b", "my-model"]) expect([name, (await registry.probe(`s/${name}`)).limit.context]).toEqual([name, 32_768])
    // A server that is known for running models at home tells its own window, whatever the name
    const ollama = serve({ get: { "/api/ps": { models: [{ name: "glm-5", context_length: 65_536 }] } } })
    expect(await registryFor(ollama).probe("s/glm-5")).toMatchObject({ limit: { context: 65_536 }, limitSource: "server", local: true, profile: "compact" })
    // And what the user says about the address wins
    expect(await registryFor(serve({}), { local: true }).probe("s/gpt-5.5")).toMatchObject({ limit: { context: 32_768 }, local: true })
  })

  test("★ a window that proves too small is given up: a guess, and what a refusal said before a restart", async () => {
    let used = 40_000
    const { url } = serve({ chat: () => used > 0 ? [text("ok"), finish("stop", used)] : Response.json({ error: { message: "This model's maximum context length is 20000 tokens." } }, { status: 400 }) })
    const registry = registryFor({ url }), send = async () => { for await (const _ of stream(registry, ask({})).events) { /* read */ } }
    expect(registry.resolve("s/m").info.limit.context).toBe(32_768)
    await send()
    expect(registry.resolve("s/m").info).toMatchObject({ limit: { context: 256_000 }, limitSource: "default", local: true })
    used = 0
    await send().catch(() => {})
    expect(registry.resolve("s/m").info).toMatchObject({ limit: { context: 20_000 }, limitSource: "server" })
    used = 19_000
    await send()
    expect(registry.resolve("s/m").info.limit.context).toBe(20_000)
    used = 30_000
    await send()
    expect(registry.resolve("s/m").info.limit.context).toBe(256_000)
  })

  test("the profile can be set, and a small window alone makes a hosted model compact", async () => {
    expect((await info({ models: { m: { profile: "full" } } })).profile).toBe("full")
    const hosted = (limit: { context: number; output: number }) => buildRegistry({ env: {}, config: { providers: { h: { type: "anthropic", baseURL: "https://gw.example/v1", noKey: true, models: { m: { limit } } } } } }).resolve("h/m").info
    expect(hosted({ context: 65_536, output: 8_000 }).profile).toBe("compact")
    expect(hosted({ context: 200_000, output: 8_000 }).profile).toBe("full")
  })

  test("what the server says about images is believed, unless configured", async () => {
    const { url } = serve({ get: { "/props": LLAMA_PROPS } })
    expect((await registryFor({ url }).probe("s/m")).images).toBe(false)
    expect((await registryFor({ url }, { images: true }).probe("s/m")).images).toBe(true)
  })

  test("a server started anew with another window: asking again replaces the old number", async () => {
    let context = 65_536
    const { url } = serve({ get: { "/v1/models": () => ({ data: [{ id: "m", max_model_len: context }] }) } })
    const registry = registryFor({ url })
    expect((await registry.probe("s/m")).limit.context).toBe(65_536)
    context = 16_384
    expect((await registry.probe("s/m")).limit.context).toBe(16_384)
  })

  /**
   * ★ Ollama tells the window only of a loaded model, and it drops the start of a prompt that
   *   doesn't fit without a word. The first reply is therefore the first chance to notice.
   */
  test("★ Ollama loaded with less than was sent: an overflow, not an answer to half a prompt", async () => {
    let loaded = false
    const { url } = serve({
      get: { "/api/ps": () => ({ models: loaded ? [{ name: "m", context_length: 4_096 }] : [] }) },
      post: { "/api/show": () => ({}) },
      chat: () => { loaded = true; return [text("hm"), finish("stop", 4_000)] },
    })
    const registry = registryFor({ url })
    expect((await registry.probe("s/m")).limitSource).toBe("default")
    const events = await drain(stream(registry, ask({ system: ["word ".repeat(12_000)] })))
    const last = events.at(-1)!
    expect(last.type === "error" && last.error).toBeInstanceOf(ContextOverflowError)
    expect(last.type === "error" && last.error).toMatchObject({ contextTokens: 4_096 })
    expect(registry.resolve("s/m").info).toMatchObject({ limit: { context: 4_096 }, limitSource: "server" })
    // The window is known now, so a short prompt goes through as usual
    expect((await drain(stream(registry, ask()))).at(-1)!.type).toBe("step-finish")
  })
})
