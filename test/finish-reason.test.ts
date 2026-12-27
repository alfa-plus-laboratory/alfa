/**
 * The SDK (ai 7.0.70+) runs tools only on a finish reason it knows. Compatible servers send
 * their own word, null or nothing, and then every tool call was answered "not run" and
 * repeated until the step cap. No error anywhere, so it is checked on the wire.
 */
import { expect, test } from "bun:test"
import { z } from "zod"
import { openAICompatProvider } from "../src/llm/providers/openai-compat.ts"
import { LLMRegistry } from "../src/llm/registry.ts"
import { stream } from "../src/llm/stream.ts"
import type { ToolDef } from "../src/tool/types.ts"

async function events(finish: string | null | undefined): Promise<{ types: string[]; ran: number }> {
  let ran = 0
  const probe: ToolDef<any> = { id: "probe", description: "probe", parameters: z.object({}), async execute() { ran++; return { output: "ok", title: "probe", metadata: { truncated: false } } } }
  const chunk = (delta: object, reason?: string | null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, ...(reason === undefined ? {} : { finish_reason: reason }) }] })}\n\n`
  const server = Bun.serve({ port: 0, fetch: () => new Response(
    chunk({ role: "assistant", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "probe", arguments: "{}" } }] }) + chunk({}, finish) + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } }) })
  try {
    const registry = new LLMRegistry().register(openAICompatProvider({ id: "local", noKey: true, baseURL: server.url.href }))
    const types: string[] = []
    const handle = stream(registry, {
      model: { providerID: "local", modelID: "m" }, system: ["s"], messages: [{ role: "user", content: [{ type: "text", text: "go" }] }], tools: [probe],
      makeToolContext: (call) => ({ abortSignal: call.abortSignal, ask: async () => {}, metadata: () => {}, onProgress: () => {} }) as never, abortSignal: new AbortController().signal,
    })
    for await (const event of handle.events) types.push(event.type)
    return { types, ran }
  } finally { await server.stop(true) }
}

for (const finish of ["tool_calls", "stop", "eos_token", null, undefined]) {
  test(`★ a complete tool call runs when the server finishes with ${JSON.stringify(finish) ?? "nothing"}`, async () => {
    const { types, ran } = await events(finish)
    expect(ran).toBe(1)
    expect(types).toContain("tool-result")
    expect(types).not.toContain("error")
  })
}

test("a call the server cut off at its output limit still doesn't run", async () => {
  expect((await events("length")).ran).toBe(0)
})
