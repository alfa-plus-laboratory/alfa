/**
 * The main loop.
 *
 * ── The prompt only grows ──
 * System prompt and tool list are taken once per run, and the host keeps them for the whole
 * session. What changes after that is a message at the end: a setting, the step limit, a
 * recovery. So each request begins with the one before it, byte for byte, and a server that
 * keeps its prompt cache reads only what is new. One changed line in the system prompt used to
 * cost a local model minutes of reading. The one exception is making room (LoopDeps.relieve).
 *
 * ── Re-read the full history from storage every round ──
 * Not caution — a correctness requirement. Interrupt wind-down **rewrites** parts already
 * persisted (running → error). If the loop clung to an in-memory copy and kept going,
 * those rewrites wouldn't take effect, and what the model sees would fork from what's in
 * storage — a fork that raises no error and only shows up as "why is it reading that file
 * it already read, again". Only the live part is read (Store.listLive): parsing the whole
 * of a long session cost 50 ms per step.
 *
 * ── Why not the SDK's stopWhen ──
 * Handing multi-round control to the AI SDK also hands over everything between rounds:
 * compaction, the step cap, re-planning after a permission block, re-reading history. All
 * of that happens **at round boundaries**, so we have to write it ourselves.
 *
 * ── Why the exit test ignores finishReason ──
 * See needsAnotherRound(). This is the easiest place in this file to get wrong.
 */
import { atPrompt } from "../env/reader.ts"
import { uiText } from "../i18n/index.ts"
import {
  ContextOverflowError,
  type LLMRequest,
  type AgentExecutionContext,
  type LLMStreamFn,
  type ModelInfo,
  type ModelRef,
  type ReasoningEffort,
  type Tokens,
} from "../llm/types.ts"
import { storedError } from "../llm/errors.ts"
import { findLeakedCalls } from "../llm/leaked-calls.ts"
import { newCallID, runTool } from "../llm/tool-call.ts"
import { MAX_STEPS, maxStepsPrompt } from "../prompt/max-steps.ts"
import { newMessageID } from "../session/id.ts"
import type { AssistantMessage, MessageWithParts, ToolPart } from "../session/schema.ts"
import type { Store } from "../session/store.ts"
import { redirectDeferred } from "../tool/more_tools.ts"
import type { ToolContext, ToolDef } from "../tool/types.ts"
import { PROSE_CHARS } from "../util/tokens.ts"
import { fixedTokens, promptSize, type PromptSize } from "./context.ts"
import { Emitter, type RecoveryKind, type UIEvent } from "./events.ts"
import { contextLimits } from "./limits.ts"
import { Processor, type ProcessorOutcome } from "./processor.ts"
import { EMPTY_NOTE, EndlessWatch, GIVEN_UP, invalidAgain, InvalidCalls, LEAKED_NOTE, NO_STEPS_LEFT, RECOVERY_LIMITS, RepeatGuard, THINKING_OFF_AFTER, truncatedNote } from "./recovery.ts"
import { liveHistory, toLLMMessages } from "./to-model-messages.ts"
import { accumulateBilled, emptyTokens } from "./tokens.ts"
import { appendUserMessage, type Attachment, type UserMessageInput } from "./user-message.ts"

export interface LoopDeps {
  store: Store
  emitter: Emitter<UIEvent>
  stream: LLMStreamFn
  /** The model as known now; a server may say more about itself at any request. Without it nothing is known before the first reply, and no room is made before then */
  info?(): ModelInfo
  /**
   * Asked before each run: can this model be worked with? A returned sentence says why not.
   * `outgrown` = the last run ended because the window was too small. The user was told to
   * start the server with a larger one, so what is known about it may be old.
   */
  ready?(outgrown: boolean): Promise<string | undefined>
  /** Asked once per run: the list can't change under a turn without the server reading everything again */
  tools(): ToolDef<any>[]
  /** Asked once per run, like the tools. What changes meanwhile has to be told in a message */
  system(): string[]
  makeToolContext(call: { messageID: string; callID: string; abortSignal: AbortSignal }): ToolContext
  /**
   * It's about to wrap up; run one more check.
   *
   * Returns text = there's a problem: that text is fed back as a **synthetic user
   * message**, the loop keeps turning, and it has to deal with the problem before it can
   * really finish. Returns undefined = no problem / not applicable / not configured.
   *
   * Why hook it here rather than on the edit tool: editing ten files in one turn would run
   * the check ten times, and nine of those errors would be "you're only halfway done" —
   * noise that drowns out the real problem, and ten times slower. At wrap-up it runs just
   * once, and that moment is precisely the second before "it's about to say done".
   */
  verify?(input: VerifyInput): Promise<string | undefined>
  /**
   * Before the first message of a new session, attach the project memory.
   *
   * ── Why attach it here rather than splice it into the system prompt ──
   * See MemoryPart in session/schema.ts. The gist: it has to be accountable on its own (a
   * slice of its own in `/context`), and it's **a one-off fact**, not a per-turn
   * instruction — whatever the model remembers or deletes afterwards is all in tool
   * results (see tool/memory.ts).
   *
   * ── Why only on the first message ──
   * That's what "new conversations get it automatically" means. When picking an old session
   * back up it isn't injected again: the copy attached at that session's start is still in
   * history, and attaching another would put the same batch of notes into the same context
   * twice.
   */
  memory?(sessionID: string): { text: string; notes: number } | undefined
  /** The program's own notes in front of a new session's first message, before the other two */
  opening?(sessionID: string): string[]
  /**
   * Before the first message of a new session, also attach a repo snapshot (branch,
   * uncommitted changes, recent commits).
   *
   * ── Why not splice it into the system prompt ──
   * Those three change more often than anything else in a session, and system is the
   * longest cacheable prefix — a single commit by the model would send tools + system back
   * to full-price recomputation (see the opening passage of prompt/git.ts). Attached to
   * history it's different: history only grows and is never changed, so the attached text
   * never changes by a single character afterwards.
   *
   * ── Why only on the first message ──
   * The same reason as memory, plus a harder one: later changes are **mostly its own
   * doing**, and the result of every edit / commit it makes is already in history. Where
   * accuracy really matters, the block tells it to run git itself.
   */
  gitContext?(): string | undefined
  /**
   * Make room in the history. Reasons: the next prompt is at compactAt or over
   * (agent/limits.ts), or the server just refused one as too long. "nothing" = there was
   * nothing left to take away, so asking again would be the same. "off" = the user wants to
   * do that themselves. See agent/auto-compact.ts.
   *
   * ★ Asked before every request, the first one of a turn too. At that moment no call is
   *   running and no history is half written. Bound to the end of a turn, as it once was, it
   *   never came for a turn of thirty rounds, for `-p` or for a subagent.
   */
  relieve?(input: RelieveInput): Promise<"freed" | "nothing" | "off">
}

export interface RelieveInput {
  sessionID: string
  reason: "pressure" | "overflow"
  /** The last reported prompt plus an estimate of what was added since; after an overflow, what the server counted */
  promptTokens: number
  signal: AbortSignal
  /** Of these, the system prompt and the tool list */
  fixedTokens?: number
  /** The window the server has shown to have, where that is less than the model's info says */
  window?: number
  /** No turn is running */
  idle?: boolean
}

export interface VerifyInput {
  /** Files touched by edit/write/apply_patch this turn (absolute paths, deduplicated) */
  touched: string[]
  abortSignal: AbortSignal
}

/**
 * Max number of verifications per turn.
 *
 * Must be more than 1: problem found → it fixes → **the fix needs verifying again**,
 * otherwise "fixed it" is, again, only its own word. It can't be large either: a problem
 * it can't fix would have it burning money here over and over — at the cap it's let go to
 * answer, and the receipt in the UI still says the check failed, so the user can see it.
 */
const MAX_VERIFY_ROUNDS = 2

export interface RunInput {
  execution?: AgentExecutionContext
  sessionID: string
  model: ModelRef
  /**
   * What the user said this turn. Absent means "carry on from last time" (used when
   * resuming a session).
   */
  text?: string
  abortSignal: AbortSignal
  thinking?: boolean
  /** Unset = the provider's default. See ReasoningEffort in llm/types.ts */
  effort?: ReasoningEffort
  /** Images on this turn's message. Ignored without text */
  attachments?: Attachment[]
  /** See UserMessage.clientID. Ignored without text */
  clientID?: string
  /** Hangs on the message, behind what a session's first one brings along. Ignored without text */
  background?: UserMessageInput["background"]
  /** Model requests at most, the last one without tools. Default MAX_STEPS */
  maxSteps?: number
}

/** How a turn ended. Only "answered" is a result a script may rely on */
export type Verdict =
  | "answered"
  /** No text and no tool call, or only thinking */
  | "empty"
  /** Cut off by the output limit */
  | "truncated"
  /** The model wrote a tool call as text */
  | "leaked-tool-call"
  /** The same calls over and over, or calls that are never valid */
  | "loop"
  | "step-limit"
  /** Even relieved, the history doesn't fit */
  | "context-too-small"
  | "error"
  | "interrupted"

export interface RunResult {
  verdict: Verdict
  /** Number of request rounds actually sent */
  steps: number
  /** Cumulative usage, by the billing measure */
  billedTokens: Tokens
  interrupted: boolean
  error?: Error
  /** Stopped because it hit the step limit */
  hitStepLimit: boolean
}

/** Of the longest reply, how much may be thinking where the window is small */
const THINKING_SHARE = 0.75

export class Loop {
  /** The last turn ended because the window was too small */
  private outgrown = false
  /** Sessions that were below the line once, so what fills them came in meanwhile */
  private readonly roomy = new Set<string>()

  constructor(private readonly deps: LoopDeps) {}

  async run(input: RunInput): Promise<RunResult> {
    const { store, emitter } = this.deps
    const execution: AgentExecutionContext = input.execution ?? {
      requestKind: "main", runId: crypto.randomUUID(), sessionId: input.sessionID,
      rootSessionId: input.sessionID, agentInstanceId: input.sessionID, depth: 0,
    }

    if (input.text !== undefined) {
      this.append({
        sessionID: input.sessionID, text: input.text,
        ...(input.clientID ? { clientID: input.clientID } : {}),
        ...(input.attachments ? { attachments: input.attachments } : {}),
        ...(input.background ? { background: input.background } : {}),
      })
    }

    const system = this.deps.system(), tools = this.deps.tools()
    const fixed = fixedTokens(system, tools)
    const maxSteps = Math.max(1, input.maxSteps ?? MAX_STEPS)
    let steps = 0
    let billed = emptyTokens()
    let interrupted = false
    let error: Error | undefined
    let hitStepLimit = false
    let verifyRounds = 0
    let gaveUp: Verdict | undefined
    const unusable = await this.deps.ready?.(this.outgrown)
    this.outgrown = false
    let info = this.deps.info?.()
    /**
     * The window as a refusal in this run has shown it, where that is less than the info says.
     * Not kept any longer: the server may be another one by the next turn, and learning it
     * again costs one refused request.
     */
    let window: number | undefined
    /** Making room brought nothing at this size. Not asked again before the prompt has grown */
    let restUntil = 0
    /** This request was already refused as too long and made shorter */
    let shortened = false
    /** Endless replies to this request, and in this turn. See EndlessWatch */
    let circles = 0, circlesInTurn = 0
    const slips = new Map<RecoveryKind, number>()
    /** Counts one more in a row. False = that was one too many */
    const recover = (kind: RecoveryKind): boolean => {
      const attempt = (slips.get(kind) ?? 0) + 1, limit = RECOVERY_LIMITS[kind]
      slips.set(kind, attempt)
      if (attempt <= limit) emitter.emit({ type: "recovery", kind, attempt, limit })
      else if (kind !== "thinking") gaveUp = GIVEN_UP[kind]
      return attempt <= limit
    }
    /** The step limit was announced for this step */
    let told = false
    const guard = new RepeatGuard((attempt) => emitter.emit({ type: "recovery", kind: "repeat", attempt: attempt - 1, limit: RECOVERY_LIMITS.repeat }))
    const offered = tools.map((tool) => guard.wrap(tool))
    const invalid = new InvalidCalls()

    while (true) {
      if (input.abortSignal.aborted) {
        interrupted = true
        break
      }

      let history = store.listLive(input.sessionID)
      if (isSettled(history)) {
        // ★ The last gate before wrapping up. What's fed back is a **synthetic** user
        //   message: the model sees it, and the UI doesn't treat it as the user's words (see
        //   TextPart.synthetic in session/schema.ts)
        const reminder = await this.verify(input, history, verifyRounds)
        if (reminder === undefined) break
        verifyRounds++
        this.append({ sessionID: input.sessionID, text: reminder, synthetic: true })
        continue
      }
      if (!latestUser(history)) break // no user message at all, nothing to answer
      if (unusable) {
        gaveUp = "context-too-small"
        error = new ContextOverflowError(unusable)
        this.fail(input, latestUser(history)!.info.id, error)
        break
      }

      const isLastStep = steps + 1 >= maxSteps
      if (isLastStep && !told) {
        told = true
        this.append({ sessionID: input.sessionID, text: maxStepsPrompt(maxSteps), synthetic: true })
        history = store.listLive(input.sessionID)
      }

      const known = info && { ...info, ref: input.model }
      const limits = known && contextLimits({ ...known.limit, context: Math.min(known.limit.context, window ?? known.limit.context) })
      let size: PromptSize | undefined = known && promptSize(history, known, fixed)
      const relieve = async (reason: RelieveInput["reason"], promptTokens: number): Promise<"freed" | "nothing" | "off"> => {
        const done = await this.deps.relieve?.({
          sessionID: input.sessionID, reason, promptTokens, signal: input.abortSignal, fixedTokens: fixed, ...(window !== undefined ? { window } : {}),
        }) ?? "off"
        if (done !== "freed") return done
        guard.forget(visibleCalls(store.listLive(input.sessionID)))
        return done
      }
      if (size && limits && size.tokens < limits.compactAt) this.roomy.add(input.sessionID)
      // ★ A window that is only a guess folds nothing by itself: a session that was already
      //   longer when it was opened, or a prompt the server took although it is longer. Models
      //   behind a gateway lost everything they had been told to a number nobody had measured
      const doubtful = known?.limitSource === "default" && window === undefined &&
        (!this.roomy.has(input.sessionID) || (size!.measured && size!.tokens > known.limit.context))
      if (known && size && limits && !doubtful && limits.compactAt > 0 && size.tokens >= Math.max(limits.compactAt, restUntil)) {
        const done = await relieve("pressure", size.tokens)
        if (input.abortSignal.aborted) {
          interrupted = true
          break
        }
        // Also without "freed": a message may have arrived while the summary was written
        history = store.listLive(input.sessionID)
        size = promptSize(history, known, fixed)
        // It wasn't enough. Next time when half of what is left is used up, not at every step
        restUntil = size.tokens >= limits.compactAt ? size.tokens + Math.max(500, Math.floor((limits.context - size.tokens) / 2)) : 0
        // Everybody else is asked: the estimate may be wrong, and so may what is known of the
        // window. Ollama doesn't refuse, it drops the start without a word
        if (done !== "off" && known.server === "ollama" && size.tokens > limits.context * (size.measured ? 1 : 1.1)) {
          gaveUp = "context-too-small"
          error = tooSmall(size.tokens, limits.context)
          this.fail(input, latestUser(history)!.info.id, error)
          break
        }
      }

      steps++
      const parentID = latestUser(history)!.info.id
      const message = this.createAssistantShell(input.sessionID, parentID, input.model)
      emitter.emit({ type: "message.start", message })

      // ⚠ Creating the stream and consuming it must share **one** error path.
      //   Split them into two trys, and an error thrown synchronously by stream() bypasses
      //   both the interrupt detection and the ContextOverflowError rewrite — on Ctrl-C the
      //   user sees "Error: aborted", and on context overflow the raw provider error.
      //   Neither is an error about a bug; both are the experience falling apart.
      //
      // processor can only be built after makeToolContext (it needs handle.info), so it's
      // declared here first and captured by the closure — by the time a tool actually
      // runs, it's certain to have been assigned.
      let processor: Processor | undefined
      // ★ Every step owns a signal, aborted as soon as the step has failed. The SDK goes on
      //   with a stream we stopped reading: an error chunk after a complete tool call still
      //   flushes that call, and the tool ran after its part had been closed as "did not run".
      const step = new AbortController()
      const thinking = circles > 0 || circlesInTurn >= THINKING_OFF_AFTER ? false : input.thinking

      const request: LLMRequest = {
        execution,
        model: input.model,
        system,
        messages: toLLMMessages(history, { model: input.model, keepReasoning: info?.keepReasoning, thinkingBound: info?.thinkingBound }),
        tools: offered,
        redirectTool: (call) => redirectDeferred(offered, call),
        makeToolContext: (call) => {
          // The tools stay in the request, and a server may ignore that none may be called
          if (isLastStep) throw new Error(NO_STEPS_LEFT)
          const signal = AbortSignal.any([call.abortSignal, step.signal])
          const ctx = this.deps.makeToolContext({ messageID: message.id, callID: call.callID, abortSignal: signal })
          if (!signal.aborted) processor?.toolStarted(call.callID)
          return {
            ...ctx,
            // Metadata a tool reports must go into the part as well — diff / exitCode /
            // on-disk path all travel this channel; cut it and the UI gets no details.
            metadata: (patch) => {
              ctx.metadata(patch)
              processor?.setToolMetadata(call.callID, patch)
            },
          }
        },
        // Empty array = tool calls forbidden (stream.ts also sets toolChoice to none)
        ...(isLastStep ? { activeTools: [] } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
        ...(input.effort && thinking !== false ? { effort: input.effort } : {}),
        restartable: true,
        abortSignal: AbortSignal.any([input.abortSignal, step.signal]),
      }

      let failure: Error | undefined
      let outcome: ProcessorOutcome | undefined
      try {
        const handle = this.deps.stream(request)
        info = handle.info
        processor = new Processor(store, emitter, message, handle.info, circles === 0 ? this.watch(handle.info, input) : undefined)
        outcome = await processor.run(handle.events)
        billed = accumulateBilled(billed, outcome.billedTokens)
        failure = outcome.error
      } catch (thrown) {
        failure = toError(thrown)
      }
      if (failure || outcome?.endless) step.abort()

      // ★ An abort does **not** throw, so the test has to be the signal itself. The AI SDK
      //   closes an aborted stream normally: without this line the turn wrapped up as "done",
      //   the killed command read "did not run" to the model, and in `alfa -p` SIGINT started
      //   a whole new round to run it again.
      if (input.abortSignal.aborted || (failure && failure.name === "AbortError")) {
        interrupted = true
        if (processor) processor.cleanup("interrupted")
        else this.closeShell(message, "interrupted", failure ?? new Error("aborted"))
        break
      }

      if (failure instanceof ContextOverflowError) {
        // Calls that did run stay, with their results: the server may notice only behind them
        // that it had dropped half the prompt
        const ran = processor?.ran === true
        if (ran) processor!.cleanup("done")
        else this.discard(message, processor)
        info = this.deps.info?.() ?? info
        const told = info?.limit.context ?? Infinity, sent = size?.tokens ?? 0
        // Without a number from the server: what it refused is more than it has
        const found = failure.contextTokens ?? (sent > 0 && sent < told * 0.9 ? sent : undefined)
        if (found !== undefined && found < told) window = found
        const context = Math.min(told, found ?? Infinity), needed = failure.promptTokens ?? sent
        const promptTokens = failure.promptTokens ?? Math.max(sent, Number.isFinite(context) ? context : 0)
        const made = shortened ? "nothing" : await relieve("overflow", promptTokens)
        if (input.abortSignal.aborted) {
          interrupted = true
          break
        }
        if (made === "freed") {
          shortened = true
          if (!ran) steps--
          continue
        }
        error = made === "off" ? describe(failure) : tooSmall(needed, context)
        if (made === "nothing") gaveUp = "context-too-small"
        this.fail(input, parentID, error)
        break
      }

      if (failure) {
        error = failure
        // The processor has reported an error that came as an event
        const reported = outcome?.error !== undefined
        if (processor) processor.cleanup("error", error)
        else this.closeShell(message, "error", error)
        if (!reported) emitter.emit({ type: "error", error })
        // Stop on error. Retries already happened in llm/retry.ts; getting here means a
        // non-retryable error or retries exhausted — another round would just keep burning
        // money in a different pose.
        break
      }
      const reply = outcome!, done = processor!
      shortened = false

      // Thinking that never came to an end, stopped here or by the output limit
      if (reply.endless || (reply.finishReason === "length" && reply.tools === 0 && reply.text.length === 0 && reply.reasoning.length > 0 && circles === 0)) {
        circles++
        circlesInTurn++
        emitter.emit({ type: "recovery", kind: "thinking", attempt: circles, limit: RECOVERY_LIMITS.thinking })
        this.discard(message, done)
        steps--
        continue
      }
      circles = 0

      if (reply.tools === 0 && !isLastStep) await this.runLeaked(reply, request, done)
      const final = done.cleanup(input.abortSignal.aborted ? "interrupted" : "done")
      if (input.abortSignal.aborted) {
        interrupted = true
        break
      }
      if (isLastStep) {
        hitStepLimit = true
        break
      }

      const slip = judge(final, request, known)
      if (slip === undefined) {
        slips.clear()
      } else {
        const again = (slips.get(slip) ?? 0) > 0
        if (!recover(slip)) break
        // The results of cut-off calls say what happened; the others need a message
        const text = slip === "leaked-call" ? LEAKED_NOTE : slip === "empty" ? EMPTY_NOTE : slip === "truncated" ? truncatedNote(again) : undefined
        if (text) this.append({ sessionID: input.sessionID, text, synthetic: true })
      }
      const wrong = slip === undefined ? invalid.add(final) : undefined
      if (wrong && wrong.times > 1) {
        const attempt = wrong.times - 1, limit = RECOVERY_LIMITS["invalid-call"]
        emitter.emit({ type: "recovery", kind: "invalid-call", attempt, limit })
        if (attempt >= limit) {
          gaveUp = GIVEN_UP["invalid-call"]
          break
        }
        if (attempt > 1) this.append({ sessionID: input.sessionID, text: invalidAgain(wrong.tool, wrong.times), synthetic: true })
      }
      if (guard.looped) {
        gaveUp = GIVEN_UP.repeat
        break
      }
    }

    this.outgrown = gaveUp === "context-too-small"
    return {
      verdict: interrupted ? "interrupted" : gaveUp ?? (error ? "error" : hitStepLimit ? "step-limit" : "answered"),
      steps,
      billedTokens: billed,
      interrupted,
      hitStepLimit,
      ...(error ? { error } : {}),
    }
  }

  // ───────────────────────────────────────────── Internals

  private append(input: UserMessageInput): void {
    // ★ "Is this the first message" must be asked **before** inserting. Ask afterwards and
    //   the message just inserted is itself that user message, so the test can never hold
    const first = !input.synthetic && !this.deps.store.hasUserMessage(input.sessionID)
    appendUserMessage(this.deps.store, { ...input, ...(first ? { background: [...this.background(input.sessionID), ...(input.background ?? [])] } : {}) }, this.deps.emitter)
  }

  /**
   * A reply that is a tool call and nothing else, only written as text, because the server
   * didn't recognise the model's format: run it like any other, permission gate included.
   *
   * ★ Never a call that stands between other words, or in the thinking: that text may quote a
   *   file, and then somebody else's words would run. The model is asked to send it again.
   */
  private async runLeaked(reply: ProcessorOutcome, request: LLMRequest, processor: Processor): Promise<void> {
    if (reply.finishReason === "length") return
    const found = findLeakedCalls({ text: reply.text }, request.tools, request.redirectTool)
    if (!found?.alone || found.calls.some((call) => !call.valid)) return
    const calls = found.calls.map((call) => ({ ...call, callID: newCallID() }))
    processor.dropText()
    for (const { tool, input, callID } of calls) processor.handle({ type: "tool-call", callID, tool, input })
    await Promise.all(calls.map(async ({ tool, input, callID }) => {
      const def = request.tools.find((one) => one.id === tool)!
      try {
        const output = await runTool(def, input, () => request.makeToolContext({ callID, abortSignal: request.abortSignal }))
        processor.handle({ type: "tool-result", callID, tool, output })
      } catch (error) {
        // Left open, it is closed as interrupted with the rest
        if (!request.abortSignal.aborted) processor.handle({ type: "tool-error", callID, tool, error: toError(error).message })
      }
    }))
  }

  private watch(info: ModelInfo, input: RunInput): EndlessWatch {
    const limits = contextLimits(info.limit)
    // Whoever asked for thinking gets as much as the reply holds; a hosted model knows when to stop
    const cap = input.thinking || info.limit.context >= 200_000 ? Infinity : limits.maxOutput * THINKING_SHARE * PROSE_CHARS
    return new EndlessWatch(cap)
  }

  /** A reply nobody will use. The front end learns that it is over; the history never had it */
  private discard(message: AssistantMessage, processor: Processor | undefined): void {
    if (processor) processor.cleanup("discarded")
    else {
      message.finish = "discarded"
      message.timeCompleted = Date.now()
      this.deps.emitter.emit({ type: "message.end", message })
    }
    this.deps.store.deleteMessage(message.id)
  }

  /** The turn ends on an error before anything was asked, or after everything it said was discarded */
  private fail(input: RunInput, parentID: string, error: Error): void {
    const message = this.createAssistantShell(input.sessionID, parentID, input.model)
    this.deps.emitter.emit({ type: "message.start", message })
    this.closeShell(message, "error", error)
    this.deps.emitter.emit({ type: "error", error })
  }

  /**
   * What goes in front of a session's first message: the program's own notes, the repo
   * snapshot, then the project memory. Facts first, then conventions, the question last — the later something sits,
   * the more likely it is acted on.
   *
   * The snapshot is a synthetic text rather than a part type of its own: compaction,
   * replay and "is this turn answered" already leave synthetic text out, and a type of its
   * own would only buy one more slice in `/context` that nobody can cut.
   */
  private background(sessionID: string): NonNullable<UserMessageInput["background"]> {
    const git = this.deps.gitContext?.(), memory = this.deps.memory?.(sessionID)
    return [
      ...(this.deps.opening?.(sessionID) ?? []).map((text) => ({ type: "text" as const, text })),
      ...(git ? [{ type: "text" as const, text: git }] : []),
      ...(memory?.text ? [{ type: "memory" as const, text: memory.text, notes: memory.notes }] : []),
    ]
  }

  /**
   * Run the pre-wrap-up verification once; returns the text to feed back.
   *
   * ⚠ This **swallows every exception**. Verification is a bonus: it breaking on its own
   *   shouldn't turn an already-answered turn into an error — the user would think the
   *   model's answer had failed.
   */
  private async verify(
    input: RunInput,
    history: MessageWithParts[],
    rounds: number,
  ): Promise<string | undefined> {
    if (!this.deps.verify) return undefined
    if (rounds >= MAX_VERIFY_ROUNDS) return undefined
    if (input.abortSignal.aborted) return undefined
    const touched = touchedFiles(history)
    if (touched.length === 0) return undefined
    try {
      return await this.deps.verify({ touched, abortSignal: input.abortSignal })
    } catch {
      return undefined
    }
  }

  private createAssistantShell(sessionID: string, parentID: string, model: ModelRef): AssistantMessage {
    const message: AssistantMessage = {
      id: newMessageID(),
      sessionID,
      role: "assistant",
      parentID,
      providerID: model.providerID,
      modelID: model.modelID,
      cost: 0,
      timeCreated: Date.now(),
    }
    // Must be persisted before it goes to processor — parts have a foreign key to it
    this.deps.store.upsertMessage(message)
    return message
  }

  /**
   * Failed before a Processor could even be built (stream() threw synchronously). The
   * shell is already persisted, so fill in its wind-down state here — otherwise history
   * keeps an empty assistant that's forever "unfinished", and isSettled(), seeing no
   * timeCompleted, thinks this turn isn't answered yet, so next time it just spins.
   */
  private closeShell(message: AssistantMessage, finish: "error" | "interrupted", error: Error): void {
    message.finish = finish
    if (finish === "error") message.error = storedError(error)
    message.timeCompleted = Date.now()
    this.deps.store.upsertMessage(message)
    this.deps.emitter.emit({ type: "message.end", message })
  }
}

// ─────────────────────────────────────────────── What a reply was worth

/** What went wrong with a finished reply, if anything did */
function judge(reply: ProcessorOutcome, request: LLMRequest, info: ModelInfo | undefined): Exclude<RecoveryKind, "repeat" | "thinking" | "invalid-call"> | undefined {
  // Without a limit on calls that don't run, a word nobody knows yet costs a hundred requests
  if (reply.tools > 0) return reply.finishReason === "length" || reply.unrun ? "cut-call" : undefined
  // A progress note ends nothing, and the loop goes on by itself (isSettled)
  if (reply.commentary && reply.text.length === 0) return undefined
  // A large model with markup in a code block explains it; a small one tries to call something
  const text = info?.profile === "compact" ? reply.text : withoutCode(reply.text)
  const leaked = findLeakedCalls({ text, thinking: reply.reasoning }, request.tools, request.redirectTool)
  if (leaked && (!leaked.inThinking || reply.text.length === 0)) return "leaked-call"
  if (reply.finishReason === "length") return "truncated"
  return reply.text.length === 0 ? "empty" : undefined
}

/** Unless code is all there is */
function withoutCode(text: string): string {
  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, "").replace(/`[^`\n]+`/g, "").trim()
  return prose.length > 0 ? prose : text
}

// ─────────────────────────────────────────────── Exit test

/**
 * Whether this turn has been answered. It's done only when all five conditions hold:
 *
 *   ① there is an assistant answer
 *   ② it answers **the current** user message (parentID matches)
 *   ③ no tool results are still waiting to be digested
 *   ④ it has been wound down (timeCompleted is set)
 *   ⑤ its last assistant text is not explicitly an interim commentary item
 *
 * Condition ② is no longer trivially true: a subagent's report is a **synthetic user
 * message**, and it may come in halfway through this turn (see deliverReport in
 * host/session-messages.ts). At that point the last assistant answered the previous user message, so
 * parentID doesn't match — which is how the loop knows "there's new work", and it goes
 * another round to digest the report. Keeping this condition back then was the right call.
 *
 * ★ Exported for the CLI: it needs to answer "is there a message nobody has answered" (if
 *   so, the main agent has to be woken up). That judgment and this one must be **the same
 *   code** — write it twice and sooner or later you get "the UI thinks it's answered,
 *   while the loop wants another round".
 */
export function isSettled(history: MessageWithParts[]): boolean {
  const user = latestUser(history)
  if (!user) return true
  const assistant = latestAssistant(history)
  if (!assistant || assistant.info.role !== "assistant") return false
  if (assistant.info.parentID !== user.info.id) return false
  if (!assistant.info.timeCompleted) return false
  // A progress-only response can end with "stop" too. Continue only on an explicit
  // phase: legacy/null phases keep their previous behavior, and errors/interrupts must
  // not silently restart a failed or cancelled request when the CLI checks this flag.
  if (assistant.info.finish !== "error" && assistant.info.finish !== "interrupted") {
    const lastText = assistant.parts.findLast(part => part.type === "text" && !part.synthetic)
    if (lastText?.type === "text" && lastText.responses?.phase === "commentary") return false
  }
  return !needsAnotherRound(assistant)
}

/**
 * ★ Whether another round has to be sent.
 *
 * The test is "did any tool run this round", **not finishReason**.
 *
 * Why: plenty of OpenAI-compatible endpoints (MiniMax is one) still report finishReason:
 * "stop" when they clearly issued a tool call. Trust it and the tools run, the results are
 * persisted, yet another round showing the model those results is never sent — what the
 * user sees is "it ran the command and then ended without a word". This bug is extremely
 * hard to spot in logs, because every step, taken on its own, succeeded.
 *
 * Conversely, interrupted tools **must not** count, or after Ctrl-C the loop spins
 * forever: it sees a tool part, thinks a result needs delivering, sends a round, gets
 * aborted again, sees the tool part again...
 */
function needsAnotherRound(message: MessageWithParts): boolean {
  const tools = message.parts.filter((part): part is ToolPart => part.type === "tool")
  return tools.some((part) => !isInterrupted(part))
}

function isInterrupted(part: ToolPart): boolean {
  return part.state.status === "error" && part.state.metadata["interrupted"] === true
}

/**
 * Which files were changed this turn.
 *
 * Walk back from the end and stop on hitting **something the user actually said**.
 * Synthetic messages (the text verification itself fed back) aren't a boundary —
 * otherwise the second verification would see only the changes made after the first,
 * when what needs verifying at that point is the whole turn's result.
 */
function touchedFiles(history: MessageWithParts[]): string[] {
  const out = new Set<string>()
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i]!
    if (entry.info.role === "user") {
      if (entry.parts.some((part) => part.type === "text" && !part.synthetic && part.text.length > 0)) break
      continue
    }
    for (const part of entry.parts) {
      if (part.type !== "tool") continue
      if (part.tool !== "edit" && part.tool !== "write" && part.tool !== "apply_patch") continue
      if (part.state.status !== "completed") continue
      const path = part.state.metadata["filePath"]
      if (typeof path === "string" && path.length > 0) out.add(path)
    }
  }
  return [...out]
}

/**
 * The last user message that **needs an answer**.
 *
 * ★ The compaction point doesn't count. It's persisted as user (the handoff has to go in
 *   as the first message of the new history, see session/schema.ts), but it isn't
 *   something anyone said — it's **the same history written another way**; nobody made a
 *   new request. Counted as awaiting an answer, the loop would go another round the moment
 *   compaction lands, and that round's input would be "a summary, and no question": the
 *   model could only talk to itself over its own handoff note, or worse — redo the work
 *   it just handed off. After automatic compaction this path is hit every single time, so
 *   it has to be cut off right here.
 */
function latestUser(history: MessageWithParts[]): MessageWithParts | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i]!
    if (entry.info.role !== "user") continue
    if (entry.parts.length > 0 && entry.parts.every((part) => part.type === "compact")) continue
    return entry
  }
  return undefined
}

function latestAssistant(history: MessageWithParts[]): MessageWithParts | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]!.info.role === "assistant") return history[i]
  }
  return undefined
}

// ─────────────────────────────────────────────── Errors

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

/** Context overflow, and the user wants to make room themselves: a line they can act on */
function describe(error: Error): Error {
  const hint = new ContextOverflowError(atPrompt(
    uiText(
      "The context window is full. Fold this session into a summary with /compact, or begin a new one with /clear.",
      "上下文窗口已满。可用 /compact 把本会话折叠成摘要，或用 /clear 开始新会话。",
      "コンテキストウィンドウがいっぱいです。/compact でこのセッションを要約するか、/clear で新しいセッションを始めてください。",
    ),
    uiText(
      "The context window is full. Compact this session, or start a new one.",
      "上下文窗口已满。请压缩本会话，或开始新会话。",
      "コンテキストウィンドウがいっぱいです。このセッションを圧縮するか、新しいセッションを始めてください。",
    ),
  ) + ` (${error.message})`)
  hint.cause = error
  return hint
}

function tooSmall(promptTokens: number, context: number): Error {
  const n = String(Math.round(promptTokens))
  // It refused a prompt that is shorter than what it says it has: then the number explains nothing
  const [en, zh, ja] = context < promptTokens
    ? [`The request needs about ${n} tokens, but this server gives ${context}.`, `该请求约需 ${n} tokens，但此服务器只提供 ${context}。`, `このリクエストには約 ${n} トークンが必要ですが、このサーバーの上限は ${context} です。`]
    : [`This server refuses the request of about ${n} tokens as too long.`, `该请求约 ${n} tokens，服务器认为过长并拒绝了它。`, `約 ${n} トークンのリクエストは長すぎるとして、サーバーに拒否されました。`]
  return new ContextOverflowError(uiText(
    `${en} Start the server with a larger context, or ${atPrompt("use /clear to begin a new session", "start a new session")}.`,
    `${zh}请用更大的上下文启动服务器，或${atPrompt("用 /clear ", "")}开始新会话。`,
    `${ja}より大きなコンテキストでサーバーを起動するか、${atPrompt("/clear で", "")}新しいセッションを始めてください。`,
  ))
}

/** Calls whose results still reach the model as they were */
function visibleCalls(history: MessageWithParts[]): Set<string> {
  return new Set(liveHistory(history).messages.flatMap((entry) => entry.parts.flatMap((part) => part.type === "tool" && !part.cleared ? [part.callID] : [])))
}
