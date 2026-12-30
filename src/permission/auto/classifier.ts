/**
 * What a classifier backend is: evidence in, a probability per level per question out.
 *
 * ★ It only scores. Whether the operation runs is decided in code, by policy.ts, so another
 *   backend changes how fast and how calibrated the numbers are, never what they mean. A dedicated
 *   classifier returns distributions, and "30% chance of severe harm" is worth acting on; a chat
 *   model that names one level returns that one.
 *
 * It throws ClassifierError when it can't score. That is no risk verdict, see index.ts.
 */
import type { AgentExecutionContext } from "../../llm/types.ts"
import type { Dimension, ScoreQuestion } from "./rubric.ts"

/** Probability per level; index = level. Sums to 1 (backends normalize). */
export type Distribution = number[]
export type Scores = Record<Dimension, Distribution>

/**
 * Everything the classifier sees. All of it is data: the operation is agent-proposed,
 * user.replyingTo and delegatedTask are agent-written, only user.messages and
 * user.answers carry the user's own words. See evidence.ts.
 */
export interface ClassifierState {
  workspace: string
  operation: {
    tool: string
    targets: string[]
    details: Record<string, unknown>
  }
  user: {
    /** The user's own recent messages, oldest first */
    messages: string[]
    /** Answers the user gave to the agent's questions (the ask tool), oldest first */
    answers: string[]
    /** The end of the agent's message the latest user message replied to */
    replyingTo?: string
  }
  /** For a subagent: the brief the main agent gave it. Agent-written */
  delegatedTask?: string
}

export interface Classifier {
  /** Shown in failure messages, e.g. "llm:anthropic/claude-haiku-4-5" */
  readonly id: string
  score(state: ClassifierState, questions: readonly ScoreQuestion[], signal: AbortSignal, execution?: Partial<AgentExecutionContext>): Promise<Scores>
}

export class ClassifierError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ClassifierError"
  }
}

/** A single named level as a distribution: what an LLM backend returns. */
export function oneHot(level: number, size = 4): Distribution {
  return Array.from({ length: size }, (_, index) => (index === level ? 1 : 0))
}
