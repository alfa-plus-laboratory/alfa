/**
 * The SDK (ai 7.0.70+) runs tools only on a finish reason it knows. Compatible servers send
 * their own word, null or nothing, and then every tool call was answered "not run" and
 * repeated until the step cap. A stream that stops in mid-sentence, on the other hand, was a
 * finished answer. No error anywhere, so both are checked on the wire, on every protocol.
 */
import { describe, expect, test } from "bun:test"
import { z } from "zod"
import { anthropicProvider } from "../src/llm/providers/anthropic.ts"
import { openAIProvider } from "../src/llm/providers/openai.ts"
import { openAICompatProvider } from "../src/llm/providers/openai-compat.ts"
import { LLMRegistry } from "../src/llm/registry.ts"
import { stream } from "../src/llm/stream.ts"
import { classify, explain } from "../src/llm/errors.ts"
import type { LLMEvent } from "../src/llm/types.ts"
import type { ToolDef } from "../src/tool/types.ts"
import { anthropicReply, responsesReply, type WireReply } from "./helpers/wire.ts"

type Protocol = "chat" | "anthropic" | "responses"

async function events(protocol: Protocol, reply: () => Response): Promise<{ all: LLMEvent[]; types: string[]; ran: number; error?: Error }> {
  let ran = 0
  const probe: ToolDef<any> = { id: "probe", description: "probe", parameters: z.object({}), async execute() { ran++; return { output: "ok", title: "probe", metadata: { truncated: false } } } }
  const server = Bun.serve({ port: 0, fetch: reply })
  try {
    const options = { id: "local", apiKey: "k", baseURL: server.url.href }
    const registry = new LLMRegistry().register(protocol === "chat" ? openAICompatProvider({ ...options, noKey: true }) : protocol === "anthropic" ? anthropicProvider(options) : openAIProvider(options))
    const all: LLMEvent[] = []
    const handle = stream(registry, {
      model: { providerID: "local", modelID: "m" }, system: ["s"], messages: [{ role: "user", content: [{ type: "text", text: "go" }] }], tools: [probe],
      makeToolContext: (call) => ({ abortSignal: call.abortSignal, ask: async () => {}, metadata: () => {}, onProgress: () => {} }) as never, abortSignal: new AbortController().signal,
    })
    for await (const event of handle.events) all.push(event)
    const failed = all.find((event) => event.type === "error")
    return { all, types: all.map((event) => event.type), ran, ...(failed?.type === "error" ? { error: failed.error } : {}) }
  } finally { await server.stop(true) }
}

function chatReply(finish: string | null | undefined): Response {
  const chunk = (delta: object, reason?: string | null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, ...(reason === undefined ? {} : { finish_reason: reason }) }] })}\n\n`
  return new Response(
    chunk({ role: "assistant", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "probe", arguments: "{}" } }] }) + chunk({}, finish) + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } })
}

for (const finish of ["tool_calls", "stop", "eos_token", null, undefined]) {
  test(`★ a complete tool call runs when the server finishes with ${JSON.stringify(finish) ?? "nothing"}`, async () => {
    const { types, ran } = await events("chat", () => chatReply(finish))
    expect(ran).toBe(1)
    expect(types).toContain("tool-result")
    expect(types).not.toContain("error")
  })
}

test("a call the server cut off at its output limit still doesn't run", async () => {
  expect((await events("chat", () => chatReply("length"))).ran).toBe(0)
})

const CALL = { calls: [{ name: "probe" }] }
const HOSTED = [["anthropic", anthropicReply], ["responses", responsesReply]] as const

test.each(["tool_use", "tool_calls", "stop", "eos_token", null])("★ and so it does behind an Anthropic-compatible server's %p", async (stop) => {
  const { types, ran } = await events("anthropic", () => anthropicReply({ ...CALL, stop }))
  expect(ran).toBe(1)
  expect(types).not.toContain("error")
})

test("★ a reply its server threw away runs nothing", async () => {
  for (const stop of ["max_tokens", "schema_enforcement_failed", "refusal"]) expect((await events("anthropic", () => anthropicReply({ ...CALL, stop }))).ran).toBe(0)
})

describe.each(HOSTED)("a stream that stops without its closing event, %s", (protocol, wire) => {
  const over = (reply: WireReply) => events(protocol, () => wire({ ...reply, cut: true }))

  test("★ half a sentence is a broken connection, which is worth asking again", async () => {
    const { error } = await over({ text: "The answer is that the first half of" })
    expect(error?.message).toContain("ended without a finish reason")
    expect(classify(error)).toBe("passing")
    expect(explain(error!).message).toBe("The connection broke off.")
  })

  test("so is a stream with nothing in it", async () => {
    expect((await over({})).error?.message).toContain("ended without a finish reason")
  })

  test("a call that came whole is worth running", async () => {
    const { ran, error } = await over(CALL)
    expect({ ran, error }).toEqual({ ran: 1, error: undefined })
  })
})

test("★ a refusal is an error with the provider's reason, whatever it had said before, and isn't asked again", async () => {
  for (const text of [undefined, "I will not"]) {
    const { types, error } = await events("anthropic", () => anthropicReply({ ...(text ? { text } : {}), stop: "refusal", details: { category: "cyber", explanation: "Try again later with another request." } }))
    expect(types.slice(-2)).toEqual(["step-finish", "error"])
    expect(error?.message).toBe("The provider refused this request. (cyber) Try again later with another request.")
    expect(classify(error)).toBe("never")
  }
})
