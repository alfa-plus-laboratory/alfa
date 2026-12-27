/**
 * Everything a Chat Completions request carries besides messages and tools.
 *
 * The standard has no field for turning thinking off, and one for effort whose accepted names
 * differ per model: a name the chat template doesn't know is an error on every turn, not a
 * rounding. So what is sent goes by what the server reported, then by the model family.
 *
 * ★ A field outside the standard goes only to a server on the user's own hardware, or to a
 *   model family known to read it. Hosted endpoints reject unknown fields, and a rejected one
 *   is left out from then on (ServerFacts.refuses).
 */
import type { ModelConfig } from "../config/config.ts"
import { isRecord } from "../util/record.ts"
import { familyByID, familyOf } from "./family.ts"
import { effortRank, type ServerFacts } from "./probe.ts"
import { isReasoningEffort, REASONING_EFFORTS, type EffortLevel, type ReasoningEffort, type Sampling } from "./types.ts"

export interface TuningInput {
  modelID: string
  local: boolean
  facts?: ServerFacts
  config?: Pick<ModelConfig, "sampling" | "thinkingBudget" | "extraBody">
  thinking?: boolean
  effort?: EffortLevel
  sampling?: Sampling
  jsonSchema?: { name: string; schema: Record<string, unknown> }
  /** What the model may write in this request, the thinking included */
  maxOutput: number
}

export interface Tuning {
  /** Merged into the request body */
  body: Record<string, unknown>
  /** See ModelInfo */
  efforts?: ReasoningEffort[]
  supportsThinking: boolean
  keepReasoning: "loop" | "all"
  callIDs?: "kimi"
}

export function tune(input: TuningInput): Tuning {
  const { facts, local } = input
  const family = familyOf(input.modelID) ?? familyByID(facts?.family)
  const canSwitch = facts?.thinkingSwitch ?? (family ? family.thinking === "switch" : undefined)
  const levels = facts?.effortLevels ?? family?.efforts
  // An unknown template ignores the switch, so on one's own server there is nothing to lose
  const sendsSwitch = canSwitch ?? (local && family === undefined)
  const off = input.thinking === false
  const llamaCpp = local && facts?.kind === "llama.cpp"
  // Without levels of its own the model still gets the setting, as a share of the reply
  const budgeted = llamaCpp && canSwitch === true

  const added: Record<string, unknown> = {}
  const template: Record<string, unknown> = {}
  if (off && sendsSwitch) template["enable_thinking"] = false
  if (off && facts?.kind === "ollama") added["reasoning_effort"] = "none"
  if (off && !sendsSwitch && levels?.length) added["reasoning_effort"] = levels[0]
  const level = off || !input.effort ? undefined : levels ? mapEffort(input.effort, levels) : input.effort
  if (level !== undefined) added["reasoning_effort"] = level
  // Whoever sets an effort wants it to think. Some templates reject the two together
  const asked = !off && (input.thinking === true || input.effort !== undefined)
  if (asked && canSwitch && level === undefined) template["enable_thinking"] = true

  const preserve = family?.preserve ?? (facts?.preservesReasoning === "on-request" ? { preserve_thinking: true } : undefined)
  const keeps = facts?.preservesReasoning !== "never" && (family ? family.keepReasoning === "all" && (local || !preserve) : facts?.preservesReasoning !== undefined)
  if (keeps && preserve) Object.assign(template, preserve)
  if (Object.keys(template).length > 0) added["chat_template_kwargs"] = template

  const thinks = asked || (!off && !family?.thinksWhenAsked)
  const budget = input.config?.thinkingBudget ?? (budgeted ? Math.floor(input.maxOutput * budgetShare(input.effort)) : undefined)
  if (thinks && budget !== undefined && llamaCpp) {
    added["reasoning_budget_tokens"] = budget
    added["reasoning_budget_message"] = "\nI have thought enough. I will act now.\n"
  }
  if (thinks && budget !== undefined && facts?.kind === "vllm") added["thinking_token_budget"] = budget
  if (llamaCpp) added["return_progress"] = true
  if (local && input.jsonSchema) added["response_format"] = { type: "json_schema", json_schema: { ...input.jsonSchema, strict: true } }

  const card = thinks || family?.thinking === "none" ? family?.sampling : (family?.plain ?? family?.sampling)
  Object.assign(added, wireSampling(card ?? {}, local))
  for (const field of facts?.refuses ?? []) delete added[field]

  // The user's own values come last, and none of them is ever left out
  const body = merge(merge(added, wireSampling({ ...input.config?.sampling, ...input.sampling }, true)), input.config?.extraBody ?? {})
  const efforts = offered(levels, canSwitch === true || (levels ?? []).some((one) => effortRank(one) < effortRank("minimal")), budgeted)
  return {
    body,
    ...(efforts ? { efforts } : {}),
    supportsThinking: canSwitch === true || (levels?.length ?? 0) > 0,
    keepReasoning: keeps ? "all" : "loop",
    ...(family?.callIDs ? { callIDs: family.callIDs } : {}),
  }
}

/** The same name, else the next lower one, else the lowest there is. undefined = it takes none */
export function mapEffort(wanted: EffortLevel, levels: readonly string[]): string | undefined {
  const real = levels.filter((one) => effortRank(one) >= effortRank("minimal")).toSorted((a, b) => effortRank(a) - effortRank(b))
  return real.findLast((one) => effortRank(one) <= effortRank(wanted)) ?? real[0]
}

/** A thinking model left alone can spend the whole reply on it and never get to the answer */
function budgetShare(effort: EffortLevel | undefined): number {
  switch (effort) {
    case "low": return 0.2
    case "high": return 0.55
    case "xhigh":
    case "max": return 0.7
    default: return 0.4
  }
}

function offered(levels: readonly string[] | undefined, canStop: boolean, budgeted: boolean): ReasoningEffort[] | undefined {
  if (!levels && !canStop) return undefined
  const scale = levels?.length ? levels.filter((one): one is EffortLevel => one !== "none" && isReasoningEffort(one)) : budgeted ? REASONING_EFFORTS.slice(0, 3) : []
  return [...(canStop ? (["none"] as const) : []), ...scale]
}

function wireSampling(sampling: Sampling, everyField: boolean): Record<string, unknown> {
  const { temperature, topP, topK, minP, presencePenalty } = sampling
  return Object.fromEntries(
    Object.entries({
      temperature, top_p: topP, presence_penalty: presencePenalty,
      ...(everyField ? { top_k: topK, min_p: minP } : {}),
    }).filter(([, value]) => value !== undefined),
  )
}

/** One level deep, so that a configured `chat_template_kwargs` adds to ours */
function merge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out = { ...base }
  for (const [key, value] of Object.entries(over)) {
    const under = out[key]
    out[key] = isRecord(under) && isRecord(value) ? { ...under, ...value } : value
  }
  return out
}

/** Named in a refusal, one of these is left out and the request sent again */
export const OPTIONAL_FIELDS = [
  "chat_template_kwargs", "return_progress", "reasoning_budget_tokens", "reasoning_budget_message", "thinking_token_budget",
  "response_format", "top_k", "min_p", "top_p", "temperature", "presence_penalty", "reasoning_effort",
] as const
