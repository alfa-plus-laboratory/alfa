/**
 * auto mode's decision for one operation: fast path → classifier scores → policy.
 *
 * The pieces, each replaceable on its own:
 *   fastpath.ts   what runs without a classifier call
 *   evidence.ts   what the classifier is shown
 *   floors.ts     levels the program knows by itself, whatever the classifier says
 *   rubric.ts     the four questions and their levels
 *   classifier.ts the backend interface (llm.ts today; a System-One model such as Jev
 *                 plugs in here)
 *   policy.ts     scores → run or block, and the text the agent gets back
 *
 * ── Failure is not a verdict ──
 * A timeout, a provider error or an unreadable answer blocks the operation — running
 * something nobody reviewed is not an option — but the agent is told it was the review
 * that failed, and that retrying is fine. The previous reviewer said "do not retry" for
 * both, so one flaky request made the agent abandon a perfectly ordinary step. A second
 * failure in a row goes to the user (see the gate).
 *
 * ★ No approval is remembered. Each call is scored on its own evidence, so leaving auto
 *   leaves nothing behind, and a "yes" from the user counts because it is in the
 *   history the next score reads, not because a grant was written somewhere.
 *
 * ── The classifier can be turned off ──
 * Settings → Auto classifier → Off, behind a warning the user has to get past (the
 * cursor starts on "keep it on"). Off means every operation the fast path would have
 * sent here runs unscored: no classifier call, no block, so the gate's pause after
 * repeated blocks never trips either. What stays is outside this file: deny rules
 * (checked by the gate before it gets here), the saved OS sandbox setting and the first
 * outside-the-workspace read question (security/access.ts). Someone running alfa inside
 * a disposable box, or whose classifier model keeps failing, would otherwise have to
 * leave auto and answer prompts all day.
 * ⚠ `enabled` is read per call, not captured: the switch takes effect on the next
 *   operation, including ones from subagents already running. Off never skips the
 *   cancellation check in the gate — that sits before this decider.
 */
import type { AgentExecutionContext } from "../../llm/types.ts"
import type { Answerer, AskInput } from "../../tool/types.ts"
import type { Classifier, ClassifierState } from "./classifier.ts"
import { describeOperation } from "./evidence.ts"
import { isFastPath } from "./fastpath.ts"
import { applyFloors, riskFloors } from "./floors.ts"
import { assess, explain, type Assessment } from "./policy.ts"
import { QUESTIONS } from "./rubric.ts"

export type AutoVerdict =
  | { allow: true; assessment?: Assessment }
  /** `failed`: the review didn't happen (timeout, error); not a block, see the gate's counter. `why` says it briefly */
  | { allow: false; message: string; assessment?: Assessment; failed?: true; why?: string }

/** @param who Who can answer the agent this verdict goes to. Default: a subagent asks its main agent, others the user */
export type AutoDecider = (input: AskInput, who?: Answerer) => Promise<AutoVerdict>

export const CLASSIFIER_TIMEOUT_MS = 20_000
/** A small model on the user's own machine may still be busy with the conversation when the check arrives */
export const LOCAL_CLASSIFIER_TIMEOUT_MS = 60_000

export function createAutoDecider(options: {
  root: string
  /** Read per call: the settings can switch the backend's model while running */
  classifier(): Classifier
  /** The user's side of the evidence, read fresh for every decision */
  context(input: AskInput): Pick<ClassifierState, "user" | "delegatedTask">
  execution?(input: AskInput): Partial<AgentExecutionContext>
  /** false = the user turned the classifier off; everything runs unscored. Absent = on */
  enabled?(): boolean
  /** Read per call, like the classifier: another model may need another limit */
  timeoutMs?: number | (() => number)
}): AutoDecider {
  return async (input, asked) => {
    if (isFastPath(input, options.root)) return { allow: true }
    if (options.enabled?.() === false) return { allow: true }
    let classifier: Classifier | undefined
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let cancel = () => {}
    let who = asked ?? "user"
    try {
      classifier = options.classifier()
      const state: ClassifierState = { workspace: options.root, operation: describeOperation(input, options.root), ...options.context(input) }
      if (asked === undefined && state.delegatedTask !== undefined) who = "main"
      const timeoutMs = (typeof options.timeoutMs === "function" ? options.timeoutMs() : options.timeoutMs) ?? CLASSIFIER_TIMEOUT_MS
      // ★ Raced, not just aborted: a backend that ignores the signal must still not hold
      //   the operation past the limit
      const stopped = new Promise<never>((_, reject) => {
        cancel = () => { controller.abort(); reject(new Error("cancelled")) }
        timer = setTimeout(() => { controller.abort(); reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`)) }, timeoutMs)
        input.signal?.addEventListener("abort", cancel, { once: true })
        if (input.signal?.aborted) cancel()
      })
      stopped.catch(() => {})
      const scored = await Promise.race([classifier.score(state, QUESTIONS, controller.signal, options.execution?.(input)), stopped])
      const scores = applyFloors(scored, riskFloors(input, options.root))
      const assessment = assess(scores)
      if (assessment.allow) return { allow: true, assessment }
      return { allow: false, message: explain(assessment, scores, who), assessment }
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      return { allow: false, failed: true, why, message: failure(classifier?.id ?? "classifier", why, who) }
    } finally {
      controller.abort()
      clearTimeout(timer)
      input.signal?.removeEventListener("abort", cancel)
    }
  }
}

function failure(id: string, why: string, who: Answerer): string {
  return (
    `Blocked for now: the auto-mode classifier (${id}) could not score this operation: ${why}. It did not run. This is not a risk verdict, so you may retry once. ` +
    (who === "user" ? "If it fails again, alfa asks the user about it." : "If it fails again, leave this step out and report it.")
  )
}
