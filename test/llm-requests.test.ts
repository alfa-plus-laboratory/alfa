/**
 * What happens to a request between alfa and a server that isn't perfect: refused fields,
 * overflows, broken connections, malformed calls.
 *
 * End to end over HTTP, because the error shapes are the SDK's and the runtime's, not ours. A
 * unit test on an error made up here would go on passing after they change.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { z } from "zod"
import { errorKind, streamWithRetry, withRetry } from "../src/llm/retry.ts"
import { classify, explain, overflowSizes } from "../src/llm/errors.ts"
import { patientFetch, type Patience } from "../src/llm/transport.ts"
import { stream } from "../src/llm/stream.ts"
import { LLMRegistry } from "../src/llm/registry.ts"
import { anthropicProvider } from "../src/llm/providers/anthropic.ts"
import { toModelMessages } from "../src/llm/to-model-messages.ts"
import { ContextOverflowError, type LLMEvent, type LLMMessage, type LLMRequest } from "../src/llm/types.ts"
import type { ToolContext, ToolDef } from "../src/tool/types.ts"
import { ask, broken, call, drain, finish, LLAMA_PROPS, modelServer, more, progress, registryFor, sse, text, textOf, thought, type Chunk, type ModelServer } from "./helpers/model-server.ts"

let server: ModelServer | undefined
afterEach(() => { server?.stop(); server = undefined })
const serve = (options: Parameters<typeof modelServer>[0]): ModelServer => { server?.stop(); return (server = modelServer(options)) }

const refuse = (status: number, message: string, extra: object = {}) => Response.json({ error: { message, ...extra } }, { status })
const fast = { sleep: async () => {} }
const failure = async (handle: { events: AsyncIterable<LLMEvent> }): Promise<any> => {
  try {
    const last = (await drain(handle)).at(-1)
    return last?.type === "error" ? last.error : undefined
  } catch (error) { return error }
}

const ran: unknown[] = []
const Note: ToolDef<any> = {
  id: "note", description: "The long description.", parameters: z.object({ text: z.string(), times: z.number().optional() }),
  compact: { description: "Short.", parameters: z.object({ text: z.string() }) },
  async execute(args) { ran.push(args); return { output: `noted ${args.text}`, metadata: { truncated: false } } },
}
const makeToolContext: LLMRequest["makeToolContext"] = ({ abortSignal, callID }) => ({ abortSignal, callID, metadata() {} }) as unknown as ToolContext
const withNote = (more: Partial<LLMRequest> = {}) => { ran.length = 0; return ask({ tools: [Note], makeToolContext, ...more }) }

describe("a refusal that says what to change", () => {
  test("★ an unknown effort name: mapped to one the server lists, once, and remembered", async () => {
    const { url, bodies } = serve({ chat: (body) => (["low", "high"].includes(body.reasoning_effort ?? "low") ? [text("ok"), finish()] : refuse(400, `Unexpected reasoning effort: ${body.reasoning_effort}. Supported: low, high, off`)) })
    const registry = registryFor({ url })
    expect(textOf(await drain(stream(registry, ask({ effort: "medium" }))))).toBe("ok")
    expect(bodies.map((one) => one.reasoning_effort)).toEqual(["medium", "low"])
    await drain(stream(registry, ask({ effort: "xhigh" })))
    expect(bodies.at(-1).reasoning_effort).toBe("high")
    expect(bodies).toHaveLength(3)
  })

  test("a field of ours the server doesn't know is left out from then on", async () => {
    const { url, bodies } = serve({ chat: (body) => {
      const extra = Object.keys(body).find((key) => ["top_k", "chat_template_kwargs"].includes(key))
      return extra ? refuse(422, `Extra inputs are not permitted: ${extra}`) : [text("ok"), finish()]
    } })
    const registry = registryFor({ url })
    expect(textOf(await drain(stream(registry, ask({ modelID: "qwen3.6-27b", thinking: false }))))).toBe("ok")
    expect(bodies).toHaveLength(3)
    await drain(stream(registry, ask({ modelID: "qwen3.6-27b", thinking: false })))
    expect(bodies).toHaveLength(4)
  })

  test("★ a field the user configured is not: they have to see the error", async () => {
    const { url, bodies } = serve({ chat: () => refuse(400, "Unsupported parameter: top_k") })
    const error = await failure(streamWithRetry(registryFor({ url }, { models: { m: { sampling: { topK: 3 } } } }), ask(), fast))
    expect(error.message).toContain("top_k")
    expect(bodies.length).toBeLessThanOrEqual(2)
    expect(bodies.at(-1).top_k).toBe(3)
  })

  // The image stays in the history, so every later message met the same refusal: seven tries
  // with growing pauses, two minutes, and the turn failed
  test("★ a server that lost its eyes: a note takes the image's place, at once and from then on", async () => {
    const sees = (body: any): boolean => JSON.stringify(body.messages).includes("image_url")
    const images = { messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "look" }, { type: "file" as const, mediaType: "image/png", data: "data:image/png;base64,iVBORw0KGgo=" }] }] }
    for (const said of ["image input is not supported - hint: if this is unexpected, you may need to provide the mmproj", "this model is missing data required for image input"]) {
      const { url, bodies } = serve({ chat: (body) => (sees(body) ? refuse(500, said) : [text("ok"), finish()]) })
      const registry = registryFor({ url })
      expect(textOf(await drain(streamWithRetry(registry, ask(images), fast)))).toBe("ok")
      expect(bodies.map(sees)).toEqual([true, false])
      expect(JSON.stringify(bodies[1].messages)).toContain("does not accept images")
      await drain(streamWithRetry(registry, ask(images), fast))
      expect(bodies.map(sees)).toEqual([true, false, false])
      // The user says it takes them. Then they have to see the error, but not after two minutes
      const set = serve({ chat: () => refuse(500, said) })
      const error = await failure(streamWithRetry(registryFor({ url: set.url }, { images: true }), ask(images), fast))
      expect([error.message, classify(error)]).toEqual([expect.stringContaining(said.slice(0, 20)), "never"])
      expect(set.bodies.length).toBeLessThanOrEqual(2)
    }
  })

  test("max_tokens under its new name", async () => {
    const { url, bodies } = serve({ chat: (body) => ("max_tokens" in body ? refuse(400, "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.") : [text("ok"), finish()]) })
    expect(textOf(await drain(stream(registryFor({ url }, { local: false }), ask())))).toBe("ok")
    expect(bodies[1].max_completion_tokens).toBe(bodies[0].max_tokens)
  })

  test("★ the prompt fits and only the reply asked for is too long: asked for less, not an overflow", async () => {
    const message = "This model's maximum context length is 8192 tokens. However, you requested 14192 tokens (6000 in the messages, 8192 in the completion)."
    const { url, bodies } = serve({ chat: (body) => (body.max_tokens > 2_192 ? refuse(400, message) : [text("ok"), finish()]) })
    const registry = registryFor({ url })
    expect(textOf(await drain(stream(registry, ask())))).toBe("ok")
    expect(bodies[1].max_tokens).toBe(2_176)
    // And the window is known from now on
    expect(registry.resolve("s/m").info).toMatchObject({ limit: { context: 8_192 }, limitSource: "server" })
  })
})

describe("max_tokens", () => {
  const maxTokens = async (request: Partial<LLMRequest>, context = 32_768) => {
    const { url, bodies } = serve({ get: { "/v1/models": { data: [{ id: "m", max_model_len: context }] } } })
    const registry = registryFor({ url })
    await registry.probe("s/m")
    await drain(stream(registry, ask(request)))
    return bodies[0].max_tokens
  }
  test("★ never more than what the prompt leaves", async () => {
    expect(await maxTokens({})).toBe(6_144)
    const system = ["word ".repeat(21_000)]
    const left = await maxTokens({ system })
    expect(left).toBeLessThan(32_768 - 105_000 / 3.6)
    expect(left).toBeGreaterThan(2_000)
    // Chinese counts by the character
    expect(await maxTokens({ system: ["字".repeat(36_000)] })).toBeLessThan(3_800)
    expect(await maxTokens({ maxOutputTokens: 64 })).toBe(64)
  })
  test("a window that is only a guess shortens nothing", async () => {
    const { url, bodies } = serve({})
    await drain(stream(registryFor({ url }, { local: false }), ask({ system: ["word ".repeat(200_000)] })))
    expect(bodies[0].max_tokens).toBe(16_000)
  })
  test("the server's count of one request corrects the estimate of the next", async () => {
    const { url, bodies } = serve({ get: { "/v1/models": { data: [{ id: "m", max_model_len: 32_768 }] } }, chat: () => [text("ok"), finish("stop", 30_000)] })
    const registry = registryFor({ url })
    await registry.probe("s/m")
    const request = ask({ system: ["word ".repeat(17_000)] })
    await drain(stream(registry, request))
    await drain(stream(registry, request))
    expect(bodies[0].max_tokens).toBe(6_144)
    expect(bodies[1].max_tokens).toBeLessThan(2_600)
  })
})

describe("overflow", () => {
  const LLAMA = { code: 400, message: "request (41219 tokens) exceeds the available context size (4096 tokens), try increasing it", type: "exceed_context_size_error", n_prompt_tokens: 41_219, n_ctx: 4_096 }

  test("★ every server's wording, with the numbers it gives", () => {
    const cases: Array<[string, number | undefined, number | undefined]> = [
      [JSON.stringify({ error: LLAMA }), 41_219, 4_096],
      [LLAMA.message, 41_219, 4_096],
      ["This model's maximum context length is 32768 tokens. However, your request has 40000 input tokens. Please reduce the length of the input messages.", 40_000, 32_768],
      ["This model's maximum context length is 128,000 tokens. However, your messages resulted in 130,512 tokens.", 130_512, 128_000],
      ["prompt is too long: 250000 tokens > 200000 maximum", 250_000, 200_000],
      ["input length and `max_tokens` exceed context limit: 190000 + 21333 > 200000, decrease input length", 190_000, 200_000],
      ["The input (9000 tokens) is longer than the model's context length (8192 tokens).", 9_000, 8_192],
      ["Input length (9000 tokens) exceeds the maximum allowed length (8191 tokens). Use a shorter input.", 9_000, 8_191],
      ["Requested token count exceeds the model's maximum context length of 8192 tokens. You requested a total of 12000 tokens: 9000 tokens from the input messages and 3000 tokens for the completion.", 9_000, 8_192],
      ["Trying to keep the first 9000 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough... greater than the context length", undefined, undefined],
      ["prompt too long; exceeded max context length by 812 tokens", undefined, undefined],
      ["invalid params, context window exceeds limit", undefined, undefined],
      ["Invalid request: Your request exceeded model token limit: 262144", undefined, 262_144],
      ["Range of input length should be [1, 98304]", undefined, 98_304],
      ["This endpoint's maximum context length is 32768 tokens. However, you requested about 36123 tokens (18123 of text input, 2000 of tool input, 16000 in the output). Please reduce the length of either one.", 20_123, 32_768],
      ["The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).", 1_200_000, 1_048_576],
      ["Input is too long for requested model.", undefined, undefined],
      ["This model's maximum prompt length is 131072 but the request contains 140000 tokens.", 140_000, 131_072],
      ["Input tokens exceed the configured limit of 272000 tokens. Your messages resulted in 290000 tokens. Please reduce the length of the messages.", 290_000, 272_000],
      ["the input length exceeds the context length", undefined, undefined],
      ["Prompt exceeds max length", undefined, undefined],
      ["litellm.ContextWindowExceededError: litellm.BadRequestError: Context Window exceeded for given call. No context window fallback group found", undefined, undefined],
      ["Input length 140000 exceeds the maximum allowed input length of 131072 tokens.", 140_000, 131_072],
      ["prompt token count of 130000 exceeds the limit of 128000", 130_000, 128_000],
    ]
    for (const [message, promptTokens, contextTokens] of cases) {
      const error = explain(Object.assign(new Error(message), { statusCode: 400 }))
      expect([message, error.name]).toEqual([message, "ContextOverflowError"])
      expect([message, overflowSizes(message)]).toEqual([message, { ...(promptTokens ? { promptTokens } : {}), ...(contextTokens ? { contextTokens } : {}) }])
    }
  })

  test("★ the prompt fits and the reply asked for doesn't: asked for less, also where the server names only its window", async () => {
    const wordings = [
      (prompt: number, output: number) => `This endpoint's maximum context length is 32768 tokens. However, you requested about ${prompt + output} tokens (${prompt} of text input, ${output} in the output). Please reduce the length of either one.`,
      () => "This model's maximum context length is 32768 tokens.",
    ]
    for (const wording of wordings) {
      const { url, bodies } = serve({ chat: (body) => 20_000 + body.max_tokens > 32_768 ? refuse(400, wording(20_000, body.max_tokens)) : [text("ok"), finish()] })
      const events = await drain(stream(registryFor({ url }, { local: false }), ask({ system: ["word ".repeat(14_000)] })))
      expect(textOf(events)).toBe("ok")
      expect(bodies).toHaveLength(2)
      expect(bodies[0].max_tokens).toBe(16_000)
      expect(bodies[1].max_tokens).toBe(6_144)
    }
    // Refused all the same, it is the prompt, and nobody asks a third time
    const { url, bodies } = serve({ chat: () => refuse(400, "This model's maximum context length is 32768 tokens.") })
    expect(await failure(stream(registryFor({ url }, { local: false }), ask({ system: ["word ".repeat(14_000)] })))).toBeInstanceOf(Error)
    expect(bodies).toHaveLength(2)
  })

  test("★ too many tokens per minute is a rate limit: waiting helps, folding the history doesn't", () => {
    const error = explain(Object.assign(new Error("Too many tokens per minute"), { statusCode: 429 }))
    expect(error).not.toBeInstanceOf(ContextOverflowError)
    expect([classify(error), errorKind(error)]).toEqual(["passing", "rate_limit"])
  })

  test("llama.cpp over HTTP: one attempt, both numbers, and the window is corrected", async () => {
    const { url, bodies } = serve({ chat: () => Response.json({ error: LLAMA }, { status: 400 }) })
    const registry = registryFor({ url })
    const error = await failure(streamWithRetry(registry, ask(), fast))
    expect(error).toBeInstanceOf(ContextOverflowError)
    expect(error).toMatchObject({ promptTokens: 41_219, contextTokens: 4_096 })
    expect(errorKind(error)).toBe("context_overflow")
    expect(bodies).toHaveLength(1)
    expect(registry.resolve("s/m").info.limit.context).toBe(4_096)
  })

  test("a server that names no numbers is asked for its window, before anyone makes room", async () => {
    // LM Studio's shape: the SDK shows only "Bad Request" for it
    const { url } = serve({
      get: { "/api/v1/models": { models: [{ key: "m", loaded_instances: [{ id: "m", config: { context_length: 8_192 } }] }] } },
      chat: () => Response.json({ error: "The number of tokens to keep from the initial prompt is greater than the context length." }, { status: 400 }),
    })
    const registry = registryFor({ url })
    const error = await failure(streamWithRetry(registry, ask(), fast))
    expect(error).toBeInstanceOf(ContextOverflowError)
    expect(error.message).toContain("greater than the context length")
    expect(registry.resolve("s/m").info.limit.context).toBe(8_192)
  })
})

describe("asking again", () => {
  const TEMPLATE = "\n------------\nWhile executing CallExpression at line 85, column 32 in source:\n...first %}\u21b5            {{- raise_exception('System message must be at the beginnin...\n                                           ^\nError: Jinja Exception: System message must be at the beginning."

  test("★ a chat template that says no is never retried, and its sentence is what the user reads", async () => {
    const { url, bodies } = serve({ chat: () => refuse(500, TEMPLATE, { code: 500, type: "server_error" }) })
    const error = await failure(streamWithRetry(registryFor({ url }), ask(), fast))
    expect(bodies).toHaveLength(1)
    expect(error.message).toBe("The model's chat template refused the request: System message must be at the beginning.")
    expect(error.statusCode).toBe(500)
  })

  test("output that didn't fit the format is worth one more try", async () => {
    const { url, bodies } = serve({ chat: () => refuse(500, "The model produced output that does not match the expected peg-native format") })
    await failure(streamWithRetry(registryFor({ url }), ask(), fast))
    expect(bodies).toHaveLength(2)
  })

  test("an empty account is not a rate limit", async () => {
    const { url, bodies } = serve({ chat: () => refuse(429, "You exceeded your current quota", { code: "insufficient_quota", type: "insufficient_quota" }) })
    const error = await failure(streamWithRetry(registryFor({ url }), ask(), fast))
    expect([bodies.length, errorKind(error)]).toEqual([1, "billing_error"])
  })

  test("a rate limit is waited out", async () => {
    const { url, bodies } = serve({ chat: (_, index) => (index < 3 ? refuse(429, "slow down") : [text("ok"), finish()]) })
    expect(textOf(await drain(streamWithRetry(registryFor({ url }), ask(), fast)))).toBe("ok")
    expect(bodies).toHaveLength(4)
  })

  test("★ nobody there: three attempts in seconds, and the address in the error", async () => {
    const { url, stop } = serve({})
    stop()
    const delays: number[] = [], kinds: string[] = []
    const error = await failure(streamWithRetry(registryFor({ url }), ask(), { ...fast, onRetry: (info) => { delays.push(info.delayMs); kinds.push(info.kind) } }))
    expect(error.message).toContain(`Nothing answers at ${url}`)
    expect(errorKind(error)).toBe("endpoint_unreachable")
    expect(kinds).toEqual(["endpoint_unreachable", "endpoint_unreachable"])
    expect(delays.reduce((sum, ms) => sum + ms, 0)).toBeLessThan(10_000)
  })

  test("a hosted name that doesn't resolve is a laptop between two networks: the full backoff", async () => {
    const lost = Object.assign(new Error("getaddrinfo ENOTFOUND api.example.com"), { url: "https://api.example.com/v1/messages" })
    let attempts = 0
    const run = async (url: string) => {
      attempts = 0
      const error = await failure({ events: withRetry(async function* () { attempts++; throw Object.assign(lost, { url }) }, fast) })
      return [attempts, errorKind(error)]
    }
    expect(await run("https://api.example.com/v1/messages")).toEqual([8, "endpoint_unreachable"])
    // The same in one's own network is a wrong name
    expect(await run("http://gpu-box:8080/v1/chat/completions")).toEqual([3, "endpoint_unreachable"])
  })

  test("★ a server that is loading its model says so itself, and is waited for", async () => {
    const { url, bodies } = serve({
      get: { "/props": () => (server!.bodies.length > 20 ? LLAMA_PROPS : refuse(503, "Loading model")) },
      chat: (_, index) => (index < 20 ? refuse(503, "Loading model", { type: "unavailable_error", code: 503 }) : [text("ok"), finish()]),
    })
    const seen = new Set<string>()
    const registry = registryFor({ url })
    expect(textOf(await drain(streamWithRetry(registry, ask(), { ...fast, onRetry: (info) => seen.add(`${info.kind}: ${info.error.message}`) })))).toBe("ok")
    expect(bodies).toHaveLength(21)
    expect([...seen]).toEqual(["model_loading: The server is still loading the model."])
  })

  test("a server that comes back after a restart is asked for its window again", async () => {
    const { url } = serve({ get: { "/props": { ...LLAMA_PROPS, default_generation_settings: { n_ctx: 16_384 } } }, chat: (_, index) => (index === 0 ? refuse(503, "Loading model") : [text("ok"), finish()]) })
    const registry = registryFor({ url })
    await drain(streamWithRetry(registry, ask(), fast))
    expect(registry.resolve("s/m").info).toMatchObject({ limit: { context: 16_384 }, server: "llama.cpp" })
  })
})

describe("a connection that breaks in the middle", () => {
  const half = () => broken([thought("hm"), text("half a sen")])

  test("★ the step starts over, and the reader is told to forget the first half", async () => {
    const { url, bodies } = serve({ chat: (_, index) => (index === 0 ? half() : [text("whole"), finish()]) })
    const events = await drain(streamWithRetry(registryFor({ url }), ask({ restartable: true }), fast))
    const at = events.findIndex((event) => event.type === "restart")
    expect(textOf(events.slice(0, at))).toBe("half a sen")
    expect(textOf(events.slice(at))).toBe("whole")
    expect(events.slice(at + 1)[0]!.type).toBe("step-start")
    expect(bodies).toHaveLength(2)
  })

  test("a reader that doesn't know about it gets the error, not the text twice", async () => {
    const { url, bodies } = serve({ chat: half })
    const error = await failure(streamWithRetry(registryFor({ url }), ask(), fast))
    expect(error).toBeInstanceOf(Error)
    expect(bodies).toHaveLength(1)
  })

  test("twice, and then it is an error", async () => {
    const { url, bodies } = serve({ chat: half })
    const events = await drain(streamWithRetry(registryFor({ url }), ask({ restartable: true }), fast)).catch((error) => error)
    expect(bodies).toHaveLength(3)
    if (Array.isArray(events)) expect(events.at(-1)!.type).toBe("error")
  })

  test("an error inside the stream counts the same", async () => {
    const { url } = serve({ chat: (_, index) => (index === 0 ? [text("half"), { error: { code: 500, message: "slot unavailable", type: "server_error" } }] : [text("whole"), finish()]) })
    const events = await drain(streamWithRetry(registryFor({ url }), ask({ restartable: true }), fast))
    expect(events.some((event) => event.type === "restart")).toBe(true)
    expect(textOf(events)).toBe("halfwhole")
  })

  test("★ never after a tool has begun, and a call of the lost reply never runs", async () => {
    const { url, bodies } = serve({ chat: (_, index) => (index === 0 ? broken([call("note", { text: "lost" })]) : [call("note", { text: "kept" }), finish("tool_calls")]) })
    const events = await drain(streamWithRetry(registryFor({ url }), withNote({ restartable: true }), fast))
    expect(ran).toEqual([{ text: "kept" }])
    expect(events.filter((event) => event.type === "tool-result")).toHaveLength(1)
    expect(bodies).toHaveLength(2)
  })
})

describe("thinking that comes without its opening tag", () => {
  const run = async (pieces: string[], options: Partial<LLMRequest> = { restartable: true }, first: Chunk[] = []) => {
    const { url } = serve({ chat: () => [...first, ...pieces.map(text), finish()] })
    const events = await drain(stream(registryFor({ url }), ask(options)))
    const kept = events.slice(events.findLastIndex((event) => event.type === "restart") + 1)
    return { restarted: kept.length < events.length, text: textOf(kept), thinking: kept.map((event) => (event.type === "reasoning-delta" ? event.text : "")).join(""), start: kept[0]!.type as string }
  }

  test("★ taken back and sent again as thinking, wherever the tag is split", async () => {
    const split = { restarted: true, text: "The answer.", thinking: "Let me see.", start: "step-start" }
    expect(await run(["Let me ", "see.\n", "</think>", "\n\nThe ", "answer."])).toEqual(split)
    expect(await run(["Let me see.</thi", "nk>\n\nThe answer."])).toEqual(split)
    expect(await run(["</think>\n\nThe answer."])).toEqual({ ...split, thinking: "" })
  })

  test("a tag that is only talked about changes nothing, nor one in a reply that was split already", async () => {
    expect((await run(["The tag </think> ends it."])).restarted).toBe(false)
    expect((await run(["Use `</think>\n` here."])).restarted).toBe(false)
    expect((await run(["a\n</think>\nb"], { restartable: true }, [thought("hm")])).restarted).toBe(false)
    expect((await run(["a\n</think>\nb"], {})).restarted).toBe(false)
  })
})

describe("patience", () => {
  const quick: Patience = { firstMs: 250, idleMs: 120, keepAliveCounts: false }
  /** Sends the pieces with pauses between them, and never ends on its own */
  const slowly = (pieces: Array<string | number>) => new Response(new ReadableStream({
    async start(controller) {
      for (const piece of pieces) typeof piece === "number" ? await Bun.sleep(piece) : controller.enqueue(new TextEncoder().encode(piece))
      await Bun.sleep(3_000)
    },
  }), { headers: { "content-type": "text/event-stream" } })
  const read = async (pieces: Array<string | number>, patience: Patience) => {
    const { url } = serve({ get: { "/slow": () => slowly(pieces) } })
    const started = performance.now()
    let got = ""
    try {
      const response = await patientFetch(url.replace("/v1", "/slow"), {}, patience)
      for await (const chunk of response.body!) got += new TextDecoder().decode(chunk)
    } catch (error) { return { got, kind: errorKind(error), class: classify(error), message: (error as Error).message, ms: performance.now() - started } }
    return { got }
  }

  test("★ reports on reading the prompt start the clock anew, keep-alives of a local server don't", async () => {
    const report = (n: number) => `data: {"prompt_progress":{"processed":${n}}}\n\n`
    const reading = await read([report(1), 180, report(2), 180, report(3), 180, "data: {}\n\n"], quick)
    expect(reading.got).toEndWith("data: {}\n\n")
    expect(reading.message).toContain("in the middle")
    const dead = await read([": ping\n\n", 100, ": ping\n\n", 100, ": ping\n\n", 100, ": ping\n\n"], quick)
    expect(dead).toMatchObject({ kind: "timeout", class: "stalled", message: expect.stringContaining("did not start to reply") })
    // A hosted service thinks for minutes behind its keep-alives
    expect((await read([": ping\n\n", 180, ": ping\n\n", 180, "data: {}\n\n"], { ...quick, keepAliveCounts: true })).got).toEndWith("data: {}\n\n")
  })

  test("the user's stop is not a time limit", async () => {
    const { url } = serve({ get: { "/slow": () => slowly(["data: {}\n\n"]) } })
    const controller = new AbortController()
    const response = await patientFetch(url.replace("/v1", "/slow"), { signal: controller.signal }, { ...quick, idleMs: 60_000 })
    setTimeout(() => controller.abort(), 30)
    const error = await response.text().catch((caught) => caught)
    expect(error.name).toBe("AbortError")
  })

  test("a machine that accepts nothing is told apart from one that is slow", async () => {
    // Listens, so it is only slow
    const patient = await read([600, "data: {}\n\n"], { ...quick, connectMs: 30, firstMs: 200 })
    expect(patient.kind).toBe("timeout")
  })
})

describe("events of a long step", () => {
  test("★ llama.cpp's progress on the prompt, before the first word and outside the retry's commit point", async () => {
    const { url } = serve({ get: { "/props": LLAMA_PROPS }, chat: (_, index) => (index === 0 ? broken([progress(0, 7_900, 512), progress(2_048, 7_900, 512)]) : [progress(7_900, 7_900, 512), text("ok"), finish()]) })
    const registry = registryFor({ url })
    await registry.probe("s/m")
    const events = await drain(streamWithRetry(registry, ask(), fast))
    expect(events.filter((event) => event.type === "prefill")).toEqual([
      { type: "prefill", processed: 0, total: 7_900, cached: 512 }, { type: "prefill", processed: 2_048, total: 7_900, cached: 512 }, { type: "prefill", processed: 7_900, total: 7_900, cached: 512 },
    ])
    expect(events.some((event) => event.type === "restart")).toBe(false)
    expect(events.filter((event) => event.type === "step-start")).toHaveLength(1)
  })

  test("a long call's arguments arrive piece by piece", async () => {
    const { url } = serve({ chat: () => [call("note", '{"text": "a'), more("bc"), more('d"}'), finish("tool_calls")] })
    const events = await drain(stream(registryFor({ url }), withNote()))
    const start = events.find((event) => event.type === "tool-input-start")!
    const deltas = events.filter((event) => event.type === "tool-input-delta")
    expect(deltas.map((event) => event.text).join("")).toBe('{"text": "abcd"}')
    expect(new Set(deltas.map((event) => event.callID))).toEqual(new Set([start.type === "tool-input-start" ? start.callID : ""]))
    expect(ran).toEqual([{ text: "abcd" }])
  })
})

describe("tool calls", () => {
  const outcome = (events: LLMEvent[]) => events.flatMap((event) => (event.type === "tool-result" ? [`${event.tool}: ${event.output}`] : event.type === "tool-error" ? [event.error] : []))
  const reply = async (chunks: Chunk[], request: Partial<LLMRequest> = {}) => {
    const { url } = serve({ chat: () => chunks })
    return await drain(stream(registryFor({ url }, { models: { m: { profile: "full" } } }), withNote(request)))
  }

  test("★ the server's ids never get in: the same call_0 in every reply is two different calls here", async () => {
    const ids = new Set<string>()
    for (let i = 0; i < 2; i++) {
      const events = await reply([call("note", { text: "a" }), call("note", { text: "b" }, "call_0", 1), finish("tool_calls")])
      const calls = events.filter((event) => event.type === "tool-call")
      expect(calls).toHaveLength(2)
      for (const event of calls) ids.add(event.callID)
      expect(new Set(events.flatMap((event) => (event.type === "tool-result" ? [event.callID] : [])))).toEqual(new Set(calls.map((event) => event.callID)))
    }
    expect(ids.size).toBe(4)
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9]{9}$/)
  })

  test("a wrong name, type and comma still run the tool, under its own name everywhere", async () => {
    const events = await reply([call("Note", '{"text": "hi", "times": "3",}'), finish("tool_calls")])
    expect(ran).toEqual([{ text: "hi", times: 3 }])
    expect(events.flatMap((event) => ("tool" in event ? [event.tool] : []))).toEqual(["note", "note", "note"])
    expect(events.find((event) => event.type === "tool-call")).toMatchObject({ input: { text: "hi", times: 3 } })
  })

  test("★ what can't run comes back as one plain sentence, not as a dump of the validator", async () => {
    expect(outcome(await reply([call("note", {}), finish("tool_calls")]))).toEqual(["note did not run: text is missing. Send the call again with that corrected."])
    expect(outcome(await reply([call("nothing", {}), finish("tool_calls")]))).toEqual(['There is no tool "nothing". The tools are: note. Nothing ran.'])
    expect(ran).toEqual([])
  })

  test("★ cut off by the output limit: no call of that reply runs, complete or not", async () => {
    const events = await reply([call("note", { text: "complete" }), call("note", '{"text": "half of', "call_1", 1), finish("length")])
    expect(ran).toEqual([])
    expect(outcome(events)).toEqual([expect.stringContaining("cut off after about 17 characters"), expect.stringContaining("hit the output limit after this call")])
    // A tool's input is an object for everyone who reads it later
    for (const event of events) if (event.type === "tool-call") expect(event.input).toBeObject()
  })

  test("a server that calls the cut-off reply finished doesn't get half a file written either", async () => {
    expect(outcome(await reply([call("note", '{"text": "half of'), finish("tool_calls")]))).toEqual([expect.stringContaining("cut off")])
    expect(ran).toEqual([])
  })

  test("a deferred tool called by its own name goes through the tool that runs it", async () => {
    const redirectTool: LLMRequest["redirectTool"] = ({ tool, input }) => (tool === "far_away" ? { tool: "note", input: { text: `${tool} ${JSON.stringify(input)}` } } : undefined)
    await reply([call("far_away", { x: 1 }), finish("tool_calls")], { redirectTool })
    expect(ran).toEqual([{ text: 'far_away {"x":1}' }])
  })
})

describe("history on the wire", () => {
  const history = (input: unknown): LLMMessage[] => [
    { role: "user", content: [{ type: "text", text: "go" }] },
    { role: "assistant", content: [{ type: "tool-call", callID: "a", tool: "note", input }] },
    { role: "tool", content: [{ callID: "a", tool: "note", output: "bad arguments", isError: true }] },
  ]

  test("★ a broken call in the history is replayed as {}: chat templates fail on anything but an object", async () => {
    for (const input of ['{"text": "half', ["a"], null, undefined, 5]) {
      const { url, bodies } = serve({})
      await drain(stream(registryFor({ url }), ask({ messages: history(input) })))
      expect(bodies[0].messages[2].tool_calls[0].function.arguments).toBe("{}")
    }
  })

  test("Kimi's template reads the tool's name from the id", () => {
    const messages = [...history({}), ...history({ text: "x" }).slice(1).map((message) => JSON.parse(JSON.stringify(message).replaceAll('"a"', '"b"')))] as LLMMessage[]
    const ids = JSON.stringify(toModelMessages(messages, { callIDs: "kimi" })).match(/"toolCallId":"[^"]+"/g)
    expect([...ids!]).toEqual(["functions.note:0", "functions.note:0", "functions.note:1", "functions.note:1"].map((id) => `"toolCallId":"${id}"`))
  })

  test("★ an id Mistral's template would refuse goes out in the form it takes, the same one each time", async () => {
    const { url, bodies } = serve({}), registry = registryFor({ url })
    const old = (id: string) => JSON.parse(JSON.stringify(history({})).replaceAll('"a"', JSON.stringify(id))) as LLMMessage[]
    for (const id of ["call_00_x7GQ", "text_7a64086d-1c", "call_00_x7GQ", "abcDEF123"]) await drain(stream(registry, ask({ messages: old(id) })))
    const sent = bodies.map((body) => [body.messages[2].tool_calls[0].id, body.messages[3].tool_call_id])
    for (const [callID, resultID] of sent) expect([callID, resultID]).toEqual([expect.stringMatching(/^[A-Za-z0-9]{9}$/), callID])
    expect(sent[2]).toEqual(sent[0]!)
    expect(sent[1]).not.toEqual(sent[0]!)
    expect(sent[3]![0]).toBe("abcDEF123")
  })

  /**
   * ★ The last step of a turn wants text. Taking the tools out of that one request made every
   *   server read the whole conversation again, and Anthropic refuse it: a history with tool
   *   calls needs tools declared.
   */
  test("★ a step without tool calls declares the same tools, and a call is answered without running", async () => {
    const { url, bodies } = serve({ chat: () => [call("note", { text: "x" }), finish("tool_calls")] })
    const registry = registryFor({ url })
    await drain(stream(registry, withNote({ messages: history({}) })))
    const events = await drain(stream(registry, withNote({ messages: history({}), activeTools: [] })))
    expect(bodies[1].tools).toEqual(bodies[0].tools)
    expect(bodies[1].messages).toEqual(bodies[0].messages)
    expect([bodies[0].tool_choice, bodies[1].tool_choice]).toEqual(["auto", "none"])
    expect(ran).toEqual([])
    expect(outcomeOf(events)).toContain("No tool runs on this step")

    const anthropic: any[] = []
    const gateway = Bun.serve({ port: 0, async fetch(request) { anthropic.push(await request.json()); return sse([{ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }, { type: "message_stop" }], false) } })
    try {
      const provider = new LLMRegistry().register(anthropicProvider({ id: "s", apiKey: "k", baseURL: gateway.url.href }))
      for (const activeTools of [undefined, []]) await drain(stream(provider, withNote({ messages: history({}), ...(activeTools ? { activeTools } : {}) })))
      expect(anthropic[1].tools).toEqual(anthropic[0].tools)
      expect(anthropic[1].tools).toHaveLength(1)
    } finally { void gateway.stop(true) }
  })
})

const outcomeOf = (events: LLMEvent[]): string => events.map((event) => (event.type === "tool-error" ? event.error : "")).join("")
