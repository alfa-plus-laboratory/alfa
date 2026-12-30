/**
 * A model server whose every answer is scripted: what it says about itself (GET) and what it
 * replies to a chat request, down to the single chunk. helpers/cli.ts has the short form for
 * tests that only care about the reply's content.
 */
import { createServer } from "node:http"
import { LLMRegistry } from "../../src/llm/registry.ts"
import { openAICompatProvider } from "../../src/llm/providers/openai-compat.ts"
import type { LLMEvent, LLMRequest } from "../../src/llm/types.ts"
import { ToolRegistry } from "../../src/tool/registry.ts"
import { registerBuiltins } from "../../src/tool/builtin.ts"

export interface ModelServer {
  url: string
  /** Bodies of the chat requests, in order */
  bodies: any[]
  /** Path and query of every GET */
  asked: string[]
  stop(): void
}

export type Chunk = Record<string, unknown>

export function modelServer(options: {
  /** By path, e.g. "/props". Anything else is a 404 */
  get?: Record<string, unknown>
  post?: Record<string, (body: any) => unknown>
  chat?(body: any, index: number): Response | Chunk[] | Promise<Response | Chunk[]>
}): ModelServer {
  const bodies: any[] = [], asked: string[] = []
  const answer = (value: unknown): Response => (value instanceof Response ? value : value === undefined ? new Response("", { status: 404 }) : Response.json(value))
  const handle = async (request: Request): Promise<Response> => {
    const { pathname, search } = new URL(request.url)
    if (request.method === "GET") {
      asked.push(pathname + search)
      const value = options.get?.[pathname]
      return answer(typeof value === "function" ? await value(request) : value)
    }
    const body = await request.json()
    if (!pathname.endsWith("/chat/completions")) return answer(options.post?.[pathname]?.(body))
    bodies.push(body)
    const reply = await (options.chat ?? (() => [text("ok"), finish()]))(body, bodies.length - 1)
    return reply instanceof Response ? reply : sse(reply)
  }
  // Not Bun.serve: only here can a connection be cut in the middle of a reply without a stack
  // trace in the test output
  const server = createServer(async (incoming, outgoing) => {
    const chunks: Uint8Array[] = []
    for await (const one of incoming) chunks.push(one)
    try {
      const response = await handle(new Request(`http://127.0.0.1${incoming.url}`, {
        method: incoming.method!, headers: incoming.headers as Record<string, string>, ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
      }))
      outgoing.writeHead(response.status, Object.fromEntries(response.headers))
      if (response.body) for await (const one of response.body) outgoing.write(one)
      outgoing.end()
    } catch { outgoing.destroy() }
  }).listen(0, "127.0.0.1")
  const { port } = server.address() as { port: number }
  return { url: `http://127.0.0.1:${port}/v1`, bodies, asked, stop: () => { server.closeAllConnections(); server.close() } }
}

export const sse = (chunks: Chunk[], done = true): Response =>
  new Response(chunks.map((one) => `data: ${JSON.stringify(one)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : ""), { headers: { "content-type": "text/event-stream" } })

/** Sends the chunks, and then the connection breaks */
export const broken = (chunks: Chunk[]): Response =>
  new Response(new ReadableStream({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(chunks.map((one) => `data: ${JSON.stringify(one)}\n\n`).join("")))
      // Long enough for a busy machine to have read the first part
      await Bun.sleep(150)
      controller.error(new Error("the test server breaks the connection"))
    },
  }), { headers: { "content-type": "text/event-stream" } })

const chunk = (choice: object, extra: object = {}): Chunk => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: null, ...choice }], ...extra })
export const text = (content: string): Chunk => chunk({ delta: { content } })
export const thought = (reasoning_content: string): Chunk => chunk({ delta: { reasoning_content } })
export const call = (name: string, args: unknown, id = "call_0", index = 0): Chunk =>
  chunk({ delta: { tool_calls: [{ index, id, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } }] } })
export const more = (args: string, index = 0): Chunk => chunk({ delta: { tool_calls: [{ index, function: { arguments: args } }] } })
export const finish = (reason: string | null = "stop", promptTokens = 10): Chunk =>
  chunk({ finish_reason: reason }, { usage: { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens + 5 } })
export const progress = (processed: number, total: number, cache = 0): Chunk =>
  chunk({ delta: { role: "assistant", content: null } }, { prompt_progress: { total, cache, processed, time_ms: 1 } })

/** What llama.cpp build 13368 answers, shortened to what is read from it */
export const LLAMA_PROPS = {
  default_generation_settings: { n_ctx: 32_768, params: { temperature: 0.8 } },
  total_slots: 1,
  model_alias: "qwen3.5-2b",
  modalities: { vision: false, audio: false },
  chat_template: "{%- if enable_thinking is defined and enable_thinking is true %}<think>{% endif %}<tool_call>\n<function=",
  chat_template_caps: { supports_parallel_tool_calls: true, supports_preserve_reasoning: false, supports_reasoning_effort: false, reasoning_effort_levels: [], reasoning_effort_rejected: [] },
  build_info: "b13368-7b923e60a",
}
export const LLAMA_MODELS = { object: "list", data: [{ id: "qwen3.5-2b", aliases: ["qwen3.5-2b"], owned_by: "llamacpp", meta: { n_ctx: 32_768, n_ctx_train: 262_144 } }] }

type ProviderOptions = NonNullable<Parameters<typeof openAICompatProvider>[0]>

/** One provider "s" in front of the server */
export function registryFor(server: { url: string }, options: ProviderOptions = {}): LLMRegistry {
  return new LLMRegistry().register(openAICompatProvider({ id: "s", noKey: true, baseURL: server.url, ...options }))
}

export const builtins = registerBuiltins(new ToolRegistry()).list()

export function ask(overrides: Partial<LLMRequest> & { modelID?: string } = {}): LLMRequest {
  const { modelID = "m", ...rest } = overrides
  return {
    model: { providerID: "s", modelID }, system: ["You are a test."],
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [],
    makeToolContext: () => { throw new Error("no tool may run in this test") },
    abortSignal: new AbortController().signal,
    ...rest,
  }
}

export async function drain(handle: { events: AsyncIterable<LLMEvent> }): Promise<LLMEvent[]> {
  const out: LLMEvent[] = []
  for await (const event of handle.events) out.push(event)
  return out
}

export const textOf = (events: LLMEvent[]): string => events.map((event) => (event.type === "text-delta" ? event.text : "")).join("")
