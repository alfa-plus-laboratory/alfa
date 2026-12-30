/**
 * Consumes LLMEvents, persists them, emits UI events.
 *
 * One Processor instance corresponds to **one assistant message**; it isn't reused across
 * turns. Responses item metadata stays on each text part: the session part ID is local,
 * and discarding the provider item ID/phase would turn progress into an apparent answer.
 *
 * ── Why every event is persisted, and deltas only twice a second ──
 * The main loop's correctness rests on "storage is the single source of truth": every turn
 * it re-reads history from the Store instead of carrying on with an in-memory array. Only
 * that way are interrupt wind-down, external history edits and post-crash recovery all the
 * same code path. A save writes the whole part, so one per delta grew with the square of
 * the reply: 16,000 deltas took 5 seconds and wrote 830 MB. The end of a block, a tool
 * state and the wind-down always save; a crash loses at most SAVE_EVERY_MS of text.
 *
 * ── The single most important thing on interrupt ──
 * A tool part stuck at running must be rewritten to error. Leaving it running isn't a
 * problem as mild as "the status is off": when history is fed back it becomes a tool_use
 * with no result, and from then on **every** request gets a 400. See the top of
 * to-model-messages.ts.
 */
import { storedError } from "../llm/errors.ts"
import { ContextOverflowError, type LLMEvent, type ModelInfo, type ResponsesTextMetadata, type Tokens } from "../llm/types.ts"
import {
  type AssistantMessage,
  type Part,
  type ReasoningPart,
  type StepFinishPart,
  type TextPart,
  type ToolPart,
} from "../session/schema.ts"
import { newPartID } from "../session/id.ts"
import type { Store } from "../session/store.ts"
import { throughMoreTools } from "../tool/more_tools.ts"
import { Emitter, type UIEvent } from "./events.ts"
import { cutCall, cutSibling, type EndlessWatch } from "./recovery.ts"
import { INTERRUPTED, NEVER_RAN } from "./to-model-messages.ts"
import { accumulateBilled, emptyTokens } from "./tokens.ts"

export interface ProcessorOutcome {
  /** finishReason of the last step. undefined if the stream never reached step-finish. */
  finishReason?: string
  /** Context measure: usage of the **last** step, not a running total */
  contextTokens: Tokens
  /** Billing measure: all steps summed */
  billedTokens: Tokens
  /** Error that occurred in the stream (already written to message.error) */
  error?: Error
  /** Whether it was wound down by an interrupt */
  interrupted: boolean
  /** How many tool calls the model made in this stream */
  toolCalls: number
  /** The same and those whose arguments never came to an end */
  tools: number
  /** What it said, without progress notes */
  text: string
  /** Some of the text was a progress note, not an answer. See TextPart.responses */
  commentary: boolean
  reasoning: string
  /** It made calls and not one of them ran, for a reason only the provider knows */
  unrun: boolean
  /** Tools whose calls were turned down before they ran: wrong arguments, or no such tool */
  invalid: string[]
  /** Tools that did run */
  ranTools: string[]
  /** It was going round in circles, or thinking without an end, and reading stopped there */
  endless: boolean
}

const SAVE_EVERY_MS = 500

export class Processor {
  private text = new Map<string, TextPart>()
  private reasoning = new Map<string, ReasoningPart>()
  private tools = new Map<string, ToolPart>()
  /** Metadata a tool has reported, held here while its part hasn't landed yet */
  private toolMetadata = new Map<string, Record<string, unknown>>()
  /** Calls whose executor really began. "running" only says the arguments are complete */
  private started = new Set<string>()
  private turnedDown = new Set<string>()
  /** When a streaming part was last saved. See saveSoon */
  private savedAt = new Map<string, number>()
  private finishReason: string | undefined
  private contextTokens: Tokens = emptyTokens()
  private billedTokens: Tokens = emptyTokens()
  private error: Error | undefined
  private interrupted = false
  private toolCalls = 0
  private endless = false
  private unrun = false
  private done = false
  /** Every text and thinking block of this message, ended ones too */
  private written: Array<TextPart | ReasoningPart> = []

  constructor(
    private readonly store: Store,
    private readonly emitter: Emitter<UIEvent>,
    private readonly message: AssistantMessage,
    private readonly info: ModelInfo,
    private readonly watch?: EndlessWatch,
  ) {}

  async run(events: AsyncIterable<LLMEvent>): Promise<ProcessorOutcome> {
    for await (const event of events) {
      this.handle(event)
      const kind = event.type === "text-delta" ? "text" as const : event.type === "reasoning-delta" ? "reasoning" as const : undefined
      if (kind && this.watch?.add(kind, (event as { text: string }).text)) {
        this.endless = true
        break
      }
    }
    return this.outcome()
  }

  /** Also for calls the loop makes itself, from a call the model wrote as text */
  handle(event: LLMEvent): void {
    switch (event.type) {
      // ── Text ──
      case "text-start":
        this.openText(event.id, event.responses)
        break
      case "text-delta": {
        const part = this.openText(event.id)
        part.text += event.text
        this.saveSoon(part)
        this.emitter.emit({ type: "part.delta", part, delta: event.text })
        break
      }
      case "text-end": {
        const part = this.text.get(event.id)
        if (!part) break
        if (event.responses) part.responses = { ...part.responses, ...event.responses }
        if (part.time) part.time.end = Date.now()
        this.save(part)
        this.emitter.emit({ type: "part.end", part })
        this.text.delete(event.id)
        break
      }

      // ── Reasoning ──
      case "reasoning-start":
        this.openReasoning(event.id)
        break
      case "reasoning-delta": {
        const part = this.openReasoning(event.id)
        part.text += event.text
        this.saveSoon(part)
        this.emitter.emit({ type: "part.delta", part, delta: event.text })
        break
      }
      case "reasoning-end": {
        const part = this.reasoning.get(event.id)
        if (!part) break
        // The signature must be stored. If it's missing when fed back next turn, Anthropic
        // rejects the whole thinking block.
        if (event.signature) part.signature = event.signature
        if (event.redacted) part.redacted = true
        if (part.time) part.time.end = Date.now()
        this.save(part)
        this.emitter.emit({ type: "part.end", part })
        this.reasoning.delete(event.id)
        break
      }

      // ── Tools ──
      case "tool-input-start": {
        // Arguments aren't all in yet; hold a placeholder first. The UI can already show
        // "preparing to call xxx" at this point.
        const part = this.openTool(event.callID, event.tool)
        this.emitter.emit({ type: "tool.state", part })
        break
      }
      case "tool-input-delta": {
        const part = this.tools.get(event.callID)
        if (part) this.emitter.emit({ type: "tool.input", part, delta: event.text })
        break
      }
      case "tool-call": {
        const part = this.openTool(event.callID, event.tool)
        part.tool = event.tool
        this.toolCalls++
        const real = throughMoreTools(event.tool, event.input)
        if (real) {
          part.via = event.tool
          part.tool = real.tool
        }
        part.state = { status: "running", input: real ? real.input : event.input, time: { start: Date.now() } }
        this.save(part)
        this.emitter.emit({ type: "tool.state", part })
        break
      }
      case "tool-result": {
        const part = this.openTool(event.callID, event.tool)
        const start = startOf(part)
        part.state = {
          status: "completed",
          input: inputOf(part),
          output: event.output,
          metadata: this.toolMetadata.get(event.callID) ?? {},
          time: { start, end: Date.now() },
        }
        this.save(part)
        this.emitter.emit({ type: "tool.state", part })
        break
      }
      case "tool-error": {
        const part = this.openTool(event.callID, event.tool)
        const start = startOf(part)
        if (!this.started.has(event.callID)) this.turnedDown.add(event.callID)
        part.state = {
          status: "error",
          input: inputOf(part),
          error: event.error,
          metadata: this.toolMetadata.get(event.callID) ?? {},
          time: { start, end: Date.now() },
        }
        this.save(part)
        this.emitter.emit({ type: "tool.state", part })
        break
      }

      case "prefill":
        this.emitter.emit({ type: "prefill", message: this.message, processed: event.processed, total: event.total, cached: event.cached })
        break
      case "restart":
        this.restart()
        break

      // ── step ──
      case "step-start": {
        const part: Part = {
          id: newPartID(),
          sessionID: this.message.sessionID,
          messageID: this.message.id,
          timeCreated: Date.now(),
          type: "step-start",
        }
        this.save(part)
        this.emitter.emit({ type: "part.start", part })
        break
      }
      case "step-finish": {
        this.finishReason = event.finishReason
        // Context measure takes the last step, not a sum — every step's input already
        // contains the full history
        this.contextTokens = event.tokens
        this.billedTokens = accumulateBilled(this.billedTokens, event.tokens)
        const part: StepFinishPart = {
          id: newPartID(),
          sessionID: this.message.sessionID,
          messageID: this.message.id,
          timeCreated: Date.now(),
          type: "step-finish",
          finishReason: event.finishReason,
          tokens: event.tokens,
          cost: 0,
        }
        this.save(part)
        this.emitter.emit({ type: "step.finish", part })
        break
      }

      case "error":
        this.error = event.error
        // The loop makes room and asks again; only if that fails is it news
        if (!(event.error instanceof ContextOverflowError)) this.emitter.emit({ type: "error", error: event.error })
        break
    }
  }

  /**
   * The text was nothing but a tool call, and is replaced by that call. Both in the history
   * would show the model its own mistake as the way to do it.
   */
  dropText(): void {
    for (const part of this.written) {
      if (part.type !== "text" || part.text.length === 0) continue
      part.text = ""
      this.save(part)
    }
  }

  /** The output limit ended this reply. Its calls are settled here, before the general wording */
  private settleCut(now: number): void {
    for (const part of this.tools.values()) {
      if (part.state.status === "completed" || this.started.has(part.callID)) continue
      // An error at this point is the SDK's complaint about half a JSON text
      const half = part.state.status !== "running", raw = "input" in part.state ? part.state.input : undefined
      const start = startOf(part)
      part.state = {
        status: "error",
        input: typeof raw === "string" ? {} : inputOf(part),
        error: half ? cutCall(part.tool, typeof raw === "string" ? raw.length : undefined) : cutSibling(part.tool),
        metadata: { cut: true },
        time: { start, end: now },
      }
      this.save(part)
      this.emitter.emit({ type: "tool.state", part })
    }
  }

  /** No tool has run yet, so nothing but the parts themselves has to go */
  private restart(): void {
    for (const part of [...this.text.values(), ...this.reasoning.values()]) this.emitter.emit({ type: "part.end", part })
    this.text.clear()
    this.reasoning.clear()
    this.tools.clear()
    this.turnedDown.clear()
    this.written = []
    this.toolCalls = 0
    // The same words again aren't a reply that goes round in circles
    this.watch?.reset()
    this.store.clearParts(this.message.id)
    this.emitter.emit({ type: "message.restart", message: this.message })
  }

  /** A call has run, so this reply can't be taken back any more */
  get ran(): boolean {
    return this.started.size > 0
  }

  toolStarted(callID: string): void {
    this.started.add(callID)
  }

  /**
   * Metadata a tool reports while executing (diff, exitCode, on-disk path...).
   *
   * Timing: it arrives **before** tool-result (the tool calls ctx.metadata before it has
   * returned), so it's held first and written in once the part becomes completed/error.
   * If the part has already landed, patch it in place and emit the event again.
   */
  setToolMetadata(callID: string, patch: Record<string, unknown>): void {
    const merged = { ...(this.toolMetadata.get(callID) ?? {}), ...patch }
    this.toolMetadata.set(callID, merged)

    const part = this.tools.get(callID)
    if (!part) return
    if (part.state.status !== "completed" && part.state.status !== "error") return
    part.state.metadata = { ...part.state.metadata, ...patch }
    this.save(part)
    this.emitter.emit({ type: "tool.state", part })
  }

  // ───────────────────────────────────────────── Wind-down

  /**
   * Wind down. Both normal completion and interrupts go through here, and it **must run
   * exactly once**.
   *
   * @param reason "done" finished normally / "interrupted" was interrupted / "error"
   *               aborted on an error / "discarded" nobody will use it, and it is about to be
   *               taken out of the store
   */
  cleanup(reason: "done" | "interrupted" | "error" | "discarded", error?: Error): ProcessorOutcome {
    if (this.done) return this.outcome()
    this.done = true
    if (error) this.error = error
    if (reason === "interrupted") this.interrupted = true
    const now = Date.now()

    // Give blocks that never got text-end / reasoning-end an end time, or the UI spins
    // forever
    for (const part of [...this.text.values(), ...this.reasoning.values()]) {
      if (part.time) part.time.end = now
      this.save(part)
      this.emitter.emit({ type: "part.end", part })
    }
    this.text.clear()
    this.reasoning.clear()

    if (this.finishReason === "length" && reason === "done") this.settleCut(now)

    // ★ Key point: every tool part that hasn't landed must be rewritten to error.
    //   Leaving a pending/running one in history = a 400 on every turn after.
    for (const part of this.tools.values()) {
      if (part.state.status === "completed" || part.state.status === "error") continue
      const start = startOf(part)
      if (reason === "done" && this.started.size === 0) this.unrun = true
      part.state = {
        status: "error",
        input: inputOf(part),
        error:
          reason === "interrupted"
            ? INTERRUPTED
            : // ★ Whether something happened is the point of all these texts. "Nothing changed"
              //   about a command that did run has the model run it again; "did not complete"
              //   about one that never started leaves it guessing what is on disk
              this.started.has(part.callID)
            ? `The connection to the model failed while ${part.tool} was running, so its result is lost. It may have taken effect: check before you call it again.`
            : reason === "error"
            ? `${part.tool} did not run, because the connection to the model failed. Nothing changed. Send it again if it is still needed.`
            : `${NEVER_RAN} The reply had ended with "${this.finishReason ?? "nothing"}".`,
        metadata: { interrupted: reason === "interrupted" },
        time: { start, end: now },
      }
      this.save(part)
      this.emitter.emit({ type: "tool.state", part })
    }

    this.message.timeCompleted = now
    this.message.tokens = this.contextTokens
    // The loop goes on behind a reply whose calls ran, although its prompt was too long
    const failed = reason === "done" && this.ran && this.error instanceof ContextOverflowError ? undefined : this.error
    if (reason === "interrupted" || reason === "discarded") this.message.finish = reason
    else if (failed) this.message.finish = "error"
    else this.message.finish = this.finishReason ?? "unknown"
    if (failed) this.message.error = storedError(failed)
    this.store.upsertMessage(this.message)
    this.store.touchSession(this.message.sessionID)
    this.emitter.emit({ type: "message.end", message: this.message })

    return this.outcome()
  }

  // ───────────────────────────────────────────── Internals

  private openText(id: string, responses?: ResponsesTextMetadata): TextPart {
    const existing = this.text.get(id)
    if (existing) {
      if (responses) {
        existing.responses = { ...existing.responses, ...responses }
        this.save(existing)
      }
      return existing
    }
    const part: TextPart = {
      id: newPartID(),
      sessionID: this.message.sessionID,
      messageID: this.message.id,
      timeCreated: Date.now(),
      type: "text",
      text: "",
      ...(responses ? { responses } : {}),
      time: { start: Date.now() },
    }
    this.text.set(id, part)
    this.written.push(part)
    this.save(part)
    this.emitter.emit({ type: "part.start", part })
    return part
  }

  private openReasoning(id: string): ReasoningPart {
    const existing = this.reasoning.get(id)
    if (existing) return existing
    const part: ReasoningPart = {
      id: newPartID(),
      sessionID: this.message.sessionID,
      messageID: this.message.id,
      timeCreated: Date.now(),
      type: "reasoning",
      text: "",
      time: { start: Date.now() },
    }
    this.reasoning.set(id, part)
    this.written.push(part)
    this.save(part)
    this.emitter.emit({ type: "part.start", part })
    return part
  }

  /**
   * Get the tool part by callID, creating it if there is none.
   *
   * Must tolerate missing events: some providers skip tool-input-start and go straight to
   * tool-call; worse, tool-result can arrive before tool-call (seen with retries and
   * out-of-order delivery). So every branch goes through this function instead of assuming
   * the previous event must have come.
   */
  private openTool(callID: string, tool: string): ToolPart {
    const existing = this.tools.get(callID)
    if (existing) return existing
    // callID is unique within a message (the DDL has a unique index on it), so it can be
    // recovered after a restart
    const stored = this.store.findToolPart(this.message.id, callID)
    if (stored && stored.type === "tool") {
      this.tools.set(callID, stored)
      return stored
    }
    const part: ToolPart = {
      id: newPartID(),
      sessionID: this.message.sessionID,
      messageID: this.message.id,
      timeCreated: Date.now(),
      type: "tool",
      callID,
      tool,
      state: { status: "pending" },
    }
    this.tools.set(callID, part)
    this.save(part)
    return part
  }

  private saveSoon(part: Part): void {
    const now = performance.now()
    if (now - (this.savedAt.get(part.id) ?? 0) < SAVE_EVERY_MS) return
    this.savedAt.set(part.id, now)
    this.save(part)
  }

  private save(part: Part): void {
    this.store.upsertPart(part)
  }

  private outcome(): ProcessorOutcome {
    return {
      ...(this.finishReason ? { finishReason: this.finishReason } : {}),
      contextTokens: this.contextTokens,
      billedTokens: this.billedTokens,
      ...(this.error ? { error: this.error } : {}),
      interrupted: this.interrupted,
      toolCalls: this.toolCalls,
      tools: this.tools.size,
      text: this.said((part) => part.type === "text" && part.responses?.phase !== "commentary"),
      commentary: this.written.some((part) => part.type === "text" && part.responses?.phase === "commentary"),
      reasoning: this.said((part) => part.type === "reasoning"),
      unrun: this.unrun,
      invalid: this.toolsOf(this.turnedDown),
      ranTools: this.toolsOf(this.started),
      endless: this.endless,
    }
  }

  private toolsOf(calls: ReadonlySet<string>): string[] {
    return [...new Set([...calls].flatMap((callID) => this.tools.get(callID)?.tool ?? []))]
  }

  private said(which: (part: TextPart | ReasoningPart) => boolean): string {
    return this.written.filter(which).map((part) => part.text).join("").trim()
  }

  /** For the main loop to judge context pressure */
  modelInfo(): ModelInfo {
    return this.info
  }
}

function startOf(part: ToolPart): number {
  const state = part.state
  return "time" in state && state.time ? state.time.start : part.timeCreated
}

/**
 * The known call arguments, or {} if there are none.
 *
 * ⚠ Must not return undefined. The part is persisted via JSON.stringify, so an undefined
 *   key **vanishes entirely**; read back, the completed state lacks its input field → zod
 *   parsing fails → that message can never be read again, and the whole session is dead.
 *   Also, on the Anthropic side tool_use.input must be an object, and {} is exactly the
 *   value to send when feeding it back.
 *
 *   The trigger path isn't rare: a provider sends tool-result out of order, before
 *   tool-call.
 */
function inputOf(part: ToolPart): unknown {
  const state = part.state
  if ("input" in state && state.input !== undefined) return state.input
  return {}
}
