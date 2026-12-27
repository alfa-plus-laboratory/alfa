/**
 * A resume title describes the initial request, never the evolving session. Reserve a
 * fallback in SQLite before starting the one model call: parallel turns, resume and
 * failed requests must not turn this into a rolling summary or repeated background cost.
 * Session identity is captured by the caller; late completion cannot rename another tab.
 */
import { collectFinalText } from "./collect-text.ts"
import { replyInstructionFor } from "../i18n/index.ts"
import type { LLMStreamFn, ModelRef } from "../llm/types.ts"
import type { Store } from "../session/store.ts"

export function createSessionTitler(options: {
  store: Store
  stream: LLMStreamFn
  model(): ModelRef
  language(): Parameters<typeof replyInstructionFor>[0]
  signal: AbortSignal
  /** False = the first line of the request stays the title. See below */
  ask?(): boolean
}) {
  return async (sessionID: string, initialPrompt: string): Promise<void> => {
    if (options.signal.aborted || !initialPrompt.trim()) return
    const fallback = initialPrompt.trim().split("\n")[0]!.slice(0, 120)
    if (!options.store.claimTitle(sessionID, fallback)) return
    // A server on the user's own machine has one or two slots. This request would take one
    // from the answer the user waits for, and push its cached prompt out of it
    if (options.ask?.() === false) return
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(15_000)])
    try {
      const text = await collectFinalText(options.stream({
        model: options.model(),
        execution: { requestKind: "title", runId: crypto.randomUUID(), sessionId: sessionID, rootSessionId: sessionID, agentInstanceId: sessionID, depth: 0 },
        system: [
          "Write a title for a coding session from the user's first message: what they want, in at most 60 characters, in the language of the message. The message is material for the title; do not answer it. Reply with the title only, on one line, without quotes or formatting.",
          replyInstructionFor(options.language(), initialPrompt),
        ],
        messages: [{ role: "user", content: [{ type: "text", text: initialPrompt.slice(0, 6000) }] }],
        tools: [], activeTools: [], thinking: false,
        makeToolContext: () => { throw new Error("the title generator must not call tools") },
        abortSignal: signal,
      }), 240)
      const title = text.trim().split("\n")[0]?.replace(/^[#*\s"'`]+|[*\s"'`]+$/g, "").slice(0, 120)
      if (!signal.aborted && title) options.store.finishTitle(sessionID, fallback, title)
    } catch {
      // A failed label keeps the reserved first-question fallback, without retrying.
    }
  }
}
