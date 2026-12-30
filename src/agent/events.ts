/**
 * UI event bus.
 *
 * The main loop and rendering talk **only through this channel**. The reason isn't a
 * decoupling fetish: a direct console.log anywhere in the main loop fights the streaming
 * output for stdout and tears apart the line being typed. The render layer is the sole owner
 * of stdout; everyone else can only emit events.
 *
 * Events carry **the persisted part objects**, not incremental fragments — the render layer
 * can redraw a whole block at any moment without accumulating state of its own. delta is
 * just a fast path offered along the way.
 */
import type { LLMErrorKind } from "../llm/errors.ts"
import type { AssistantMessage, Part, StepFinishPart, ToolPart, UserMessage } from "../session/schema.ts"

export type UIEvent =
  /** A user message landed, synthetic ones included (every text part says so) */
  | { type: "message.user"; message: UserMessage; parts: Part[] }
  | { type: "message.start"; message: AssistantMessage }
  | { type: "message.end"; message: AssistantMessage }
  | { type: "part.start"; part: Part }
  | { type: "part.delta"; part: Part; delta: string }
  | { type: "part.end"; part: Part }
  | { type: "tool.state"; part: ToolPart }
  /** More of a pending call's arguments, as raw JSON text. Only shows that it is growing */
  | { type: "tool.input"; part: ToolPart; delta: string }
  /** The server is reading the prompt; `processed` includes the `cached` part */
  | { type: "prefill"; message: AssistantMessage; processed: number; total: number; cached: number }
  /** The reply broke off and is asked for again: every part of this message so far is void */
  | { type: "message.restart"; message: AssistantMessage }
  | { type: "step.finish"; part: StepFinishPart }
  /** Retrying. attempt is the one that just failed. */
  | { type: "retry"; attempt: number; maxAttempts: number; delayMs: number; message: string; kind?: LLMErrorKind }
  | { type: "error"; error: Error }
  /** History is being folded into a summary; between two rounds of a turn if midTurn */
  | ({ type: "compaction.start" } & CompactionInfo)
  /** failed = nothing was folded, and why; otherwise the summary and how much it replaced */
  | ({ type: "compaction.end"; tokensAfter: number; failed?: string; summary?: string; folded?: number; kept?: number } & CompactionInfo)
  /** Old tool results were taken out of the context, without a summary. They stay in the store */
  | { type: "results.cleared"; sessionID: string; results: number; tokensBefore: number; tokensAfter: number }
  /**
   * A reply that got the work nowhere, and what the loop does about it. After `limit` times
   * the turn ends with a verdict that says so.
   */
  | { type: "recovery"; kind: RecoveryKind; attempt: number; limit: number }

export type RecoveryKind =
  /** The same call again, or two calls in turn */
  | "repeat"
  /** A tool call written as text */
  | "leaked-call"
  /** Thinking without an end; asked again without it */
  | "thinking"
  | "empty"
  /** Text cut off by the output limit */
  | "truncated"
  /** A tool call cut off by the output limit */
  | "cut-call"
  /** Calls of one tool that never run, because their arguments are wrong each time */
  | "invalid-call"

export interface CompactionInfo {
  sessionID: string
  trigger: "manual" | "auto"
  midTurn: boolean
  tokensBefore: number
}

export type Listener<E> = (event: E) => void

export class Emitter<E extends { type: string }> {
  private listeners = new Set<Listener<E>>()

  on(listener: Listener<E>): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * One subscriber throwing must **not** take down the main loop — a render-layer bug
   * shouldn't kill a running tool call midway; that leaves a tool_use with no tool_result,
   * and the next turn gets a 400 outright.
   */
  emit(event: E): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // the subscriber's own problem; swallow it
      }
    }
  }

  clear(): void {
    this.listeners.clear()
  }
}
