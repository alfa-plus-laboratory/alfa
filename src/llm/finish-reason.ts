import type { LanguageModelMiddleware } from "ai"

/** Text of the error @ai-sdk/openai-compatible (3.0.33+) emits when the stream had no finish_reason */
const NO_FINISH = "ended without a finish reason"

/**
 * Give a complete tool call a finish reason the SDK runs tools on.
 *
 * ai 7.0.70+ executes tools only when the step finished with "stop" or "tool-calls". A
 * compatible server that sends its own word (`eos_token`), null or nothing maps to "other",
 * and then no tool ever runs: the model is told its call wasn't executed, repeats it, and the
 * turn goes round until MAX_STEPS. The SDK only emits a tool-call part once its arguments are
 * complete JSON, so a call that got here is one that can run. "length" and "content-filter"
 * stay as they are: those say the server cut the answer.
 */
export const runnableFinishReason: LanguageModelMiddleware = {
  specificationVersion: "v4",
  async wrapStream({ doStream }) {
    const { stream, ...rest } = await doStream()
    let called = false
    let held: unknown
    return {
      ...rest,
      stream: stream.pipeThrough(new TransformStream({
        transform(part, controller) {
          if (part.type === "tool-call") called = true
          if (part.type === "error" && String((part.error as Error)?.message ?? part.error).includes(NO_FINISH)) { held = part; return }
          if (part.type === "finish") {
            const cut = part.finishReason.unified === "other" || (held !== undefined && part.finishReason.unified === "error")
            if (called && cut) { controller.enqueue({ ...part, finishReason: { ...part.finishReason, unified: "tool-calls" } }); return }
            if (held !== undefined) controller.enqueue(held as typeof part)
          }
          controller.enqueue(part)
        },
      })),
    }
  },
}
