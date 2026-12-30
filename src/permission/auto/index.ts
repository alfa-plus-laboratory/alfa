/**
 * auto mode's decision for one operation: what runs anyway (fastpath.ts), else the classifier's
 * scores (classifier.ts, llm.ts) for the evidence (evidence.ts) on four questions (rubric.ts),
 * with the levels that the program knows by itself (floors.ts), and what follows (policy.ts).
 *
 * ★ A failure is no verdict. A timeout or an unreadable answer blocks, because nobody reviewed
 *   the operation, but the agent is told that the review failed and that it may try again: one
 *   flaky request made it abandon ordinary steps. A second failure in a row goes to the user.
 * ★ No approval is remembered. A yes of the user counts because the next score reads it.
 *
 * The user can switch the classifier off, behind a warning: for a disposable box, or a model that
 * keeps failing. Then everything runs unscored, and what stays are the user's rules, the sandbox
 * and the question about reading outside the workspace. ⚠ Read per call, so that it holds for the
 * next operation, of a running subagent too.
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
