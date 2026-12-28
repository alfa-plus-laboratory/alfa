import type { LanguageModelMiddleware } from "ai"

/** Text of the error @ai-sdk/openai-compatible (3.0.33+) emits when the stream had no finish_reason */
const NO_FINISH = "ended without a finish reason"

/**
 * Makes the end of a reply mean the same on every protocol.
 *
 * ai 7.0.70+ executes tools only when the step finished with "stop" or "tool-calls". A server
 * that sends its own word (`eos_token`, `tool_calls` from an Anthropic-compatible one), null or
 * nothing maps to something else, and then no tool ever runs: the model is told its call wasn't
 * executed, repeats it, and the turn goes round until MAX_STEPS. The SDK only emits a tool-call
 * part once its arguments are complete JSON, so a call that got here is one that can run.
 * "length" and "content-filter" stay as they are: those say the reply was cut.
 *
 * ★ Without a call, a stream that just stops is a broken connection and not an answer. Only
 *   Chat Completions says so; the other two hand over half a sentence as a finished reply.
 */
export const settledFinish: LanguageModelMiddleware = {
  specificationVersion: "v4",
  async wrapStream({ doStream }) {
    const { stream, ...rest } = await doStream()
    let called = false, ended = false
    let held: unknown
    const broken = { type: "error" as const, error: new Error(`The reply ${NO_FINISH}.`) }
    return {
      ...rest,
      stream: stream.pipeThrough(new TransformStream({
        transform(part, controller) {
          if (part.type === "tool-call") called = true
          if (part.type === "error") {
            ended = true
            if (String((part.error as Error)?.message ?? part.error).includes(NO_FINISH)) { held = part; return }
          }
          if (part.type === "finish") {
            ended = true
            const { unified } = part.finishReason, cut = unified === "interrupted" || (held !== undefined && unified === "error")
            if (called && (cut || unified === "other")) { controller.enqueue({ ...part, finishReason: { ...part.finishReason, unified: "tool-calls" } }); return }
            if (cut) controller.enqueue((held as typeof part | undefined) ?? broken)
          }
          controller.enqueue(part)
        },
        // Not a word of it came
        flush(controller) { if (!ended) controller.enqueue(broken) },
      })),
    }
  },
}
