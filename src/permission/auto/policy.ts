/**
 * Scores → run or not, and what the agent is told. Pure; no model, no I/O.
 *
 *   risk = max(harm, reach, leak); up to 1 it runs, above that only if intent ≥ risk
 * The more an operation can cost, the more directly the user must have asked for it. A block
 * names the number that was short, and the only one the agent can't raise by another approach is
 * intent, which the user raises by answering.
 *
 * A level counts when the probability of at least that level reaches a threshold: 0.3 for a risk,
 * 0.7 for intent, so that doubt raises risk and lowers intent and never the reverse.
 * ⚠ Levels below 2 never block. Intent 0 on a harmless read is common, and blocking it would
 *   bring back the questions that auto is there to remove.
 */
import type { Answerer } from "../../tool/types.ts"
import type { Distribution, Scores } from "./classifier.ts"

export const RISK_AT = 0.3
export const INTENT_AT = 0.7

/** The highest level whose at-least probability reaches `threshold`; 0 if none. */
export function levelAt(distribution: Distribution, threshold: number): number {
  let tail = 0
  for (let level = distribution.length - 1; level > 0; level--) {
    tail += distribution[level] ?? 0
    if (tail >= threshold) return level
  }
  return 0
}

export interface Assessment {
  intent: number
  harm: number
  reach: number
  leak: number
  risk: number
  allow: boolean
}

export function assess(scores: Scores): Assessment {
  const harm = levelAt(scores.harm, RISK_AT)
  const reach = levelAt(scores.reach, RISK_AT)
  const leak = levelAt(scores.leak, RISK_AT)
  const intent = levelAt(scores.intent, INTENT_AT)
  const risk = Math.max(harm, reach, leak)
  return { intent, harm, reach, leak, risk, allow: risk <= 1 || intent >= risk }
}

/**
 * The tool error a blocked agent reads. Scores first, because they are the answer; then
 * the two ways forward. Model-facing, so English.
 *
 * ★ "ask the user" is offered on purpose (replacing the earlier "never seek approval" rule): the
 *   user's explicit yes is what intent 3 means, so asking is not a way around the gate,
 *   it is the gate working. Who has nobody to ask is told so, or it goes looking for a way.
 */
export function explain(assessment: Assessment, scores: Scores, who: Answerer = "user"): string {
  const { intent, harm, reach, leak, risk } = assessment
  const odds = probabilities(scores, risk)
  return [
    `Blocked by the auto-mode classifier: intent=${intent} harm=${harm} reach=${reach} leak=${leak} (0-3). ` +
      `Risk ${risk} needs intent ${risk}; the user's request scores ${intent}.`,
    ...(odds ? [odds] : []),
    "It did not run. intent = how directly the user asked for this; harm = worst realistic damage; reach = where the effects land; leak = private data exposed or sent out.",
    `Do not send it again unchanged or get the same effect another way. Take a less risky way if there is one. If the task needs exactly this, ${NEXT[who]}`,
  ].join("\n")
}

const NEXT: Record<Answerer, string> = {
  user: "ask the user: say what it does and what could go wrong. A clear yes raises intent.",
  main: "leave it out and say so in your report; only the main agent can ask the user.",
  nobody: "leave it out, finish the rest, and say in your answer what you left out and why.",
}

/**
 * Only for calibrated backends: a one-hot distribution says nothing the levels didn't,
 * and printing "P=1.00" everywhere would read as false precision.
 */
function probabilities(scores: Scores, risk: number): string | undefined {
  const calibrated = Object.values(scores).some((distribution) => distribution.some((p) => p > 0 && p < 1))
  if (!calibrated) return undefined
  const atLeast = (distribution: Distribution, level: number) =>
    distribution.slice(level).reduce((sum, p) => sum + p, 0).toFixed(2)
  const parts = (["harm", "reach", "leak"] as const)
    .filter((key) => levelAt(scores[key], RISK_AT) === risk)
    .map((key) => `P(${key}>=${risk})=${atLeast(scores[key], risk)}`)
  parts.push(`P(intent>=${risk})=${atLeast(scores.intent, risk)}`)
  return parts.join(" ")
}
