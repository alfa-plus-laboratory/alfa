/**
 * What the makers of open-weight models say about running them: sampling, how thinking is
 * switched, and whether earlier thinking belongs in the prompt.
 *
 * The values are from the model cards and chat templates. Greedy decoding, which was sent to
 * every one of them before, is what the Qwen cards warn about: it ends in endless
 * repetition. An unknown model gets nothing at all, so the server's own defaults apply.
 *
 * ★ No repetition penalty of any kind, not even where a card names one: a coding agent has to
 *   repeat paths, names and indentation exactly, and that is what a penalty corrupts.
 */
import type { Sampling } from "./types.ts"

export interface Family {
  id: string
  /** Against the model's name in lower case */
  name: RegExp
  /** Against the chat template, for a model served under a name of its own */
  template?: RegExp
  /** switch = `enable_thinking`; effort = only more or less of it, never off; none = it doesn't */
  thinking: "switch" | "effort" | "none"
  /** Unset = it thinks unless told not to */
  thinksWhenAsked?: true
  /** Effort names it takes, lowest first. Any other name is an error in most templates */
  efforts?: readonly string[]
  sampling?: Sampling
  /** With thinking off, where the card gives other values */
  plain?: Sampling
  /** Whether it was trained to see its thinking from earlier turns */
  keepReasoning: "loop" | "all"
  /** What the template has to be told for that */
  preserve?: Record<string, boolean>
  /** It reads the call's name out of the call's id. See callIDs in to-model-messages.ts */
  callIDs?: "kimi"
}

const QWEN: Sampling = { temperature: 0.6, topP: 0.95, topK: 20 }
const QWEN_WARM: Sampling = { temperature: 1, topP: 0.95, topK: 20 }
const QWEN_PLAIN: Sampling = { temperature: 0.7, topP: 0.8, topK: 20 }

/** First match wins, so the narrower name comes first */
const FAMILIES: readonly Family[] = [
  { id: "qwen4", name: /qwen-?4/, template: /reasoning_effort[\s\S]*<function=|<function=[\s\S]*reasoning_effort/, thinking: "switch", efforts: ["low", "high", "xhigh"], sampling: QWEN_WARM, plain: QWEN_PLAIN, keepReasoning: "all" },
  { id: "qwen3.8", name: /qwen-?3\.8/, thinking: "switch", efforts: ["low", "medium", "xhigh"], sampling: QWEN_WARM, plain: QWEN_PLAIN, keepReasoning: "all" },
  { id: "qwen3.6", name: /qwen-?3\.6/, template: /preserve_thinking/, thinking: "switch", sampling: QWEN, plain: QWEN_PLAIN, keepReasoning: "all", preserve: { preserve_thinking: true } },
  { id: "qwen3-coder", name: /qwen-?3-coder/, thinking: "none", sampling: QWEN_PLAIN, keepReasoning: "loop" },
  { id: "qwen3", name: /qwen-?3(?!\d)/, template: /enable_thinking[\s\S]*<function=|<function=[\s\S]*enable_thinking/, thinking: "switch", sampling: QWEN, plain: QWEN_PLAIN, keepReasoning: "loop" },
  { id: "gemma4", name: /gemma-?4/, thinking: "switch", thinksWhenAsked: true, sampling: { temperature: 1, topP: 0.95, topK: 64 }, keepReasoning: "loop" },
  { id: "devstral", name: /devstral/, thinking: "none", sampling: { temperature: 0.15 }, keepReasoning: "loop" },
  { id: "gpt-oss", name: /gpt-oss/, template: /<\|channel\|>/, thinking: "effort", efforts: ["low", "medium", "high"], keepReasoning: "loop" },
  { id: "north", name: /north-mini-code/, thinking: "none", sampling: { temperature: 1, topP: 0.95 }, keepReasoning: "loop" },
  { id: "glm", name: /glm-?(4\.[5-9]|[5-9])/, template: /clear_thinking/, thinking: "switch", sampling: { temperature: 0.7, topP: 1 }, keepReasoning: "all", preserve: { clear_thinking: false } },
  { id: "kimi", name: /kimi-?k\d/, template: /<\|tool_call_begin\|>/, thinking: "none", keepReasoning: "loop", callIDs: "kimi" },
]

export function familyOf(modelID: string, template = ""): Family | undefined {
  const name = modelID.toLowerCase()
  return (name ? FAMILIES.find((one) => one.name.test(name)) : undefined) ?? (template ? FAMILIES.find((one) => one.template?.test(template)) : undefined)
}

export function familyByID(id: string | undefined): Family | undefined {
  return id === undefined ? undefined : FAMILIES.find((one) => one.id === id)
}

/**
 * Models that only their makers serve, or only machines nobody has at home: behind an address
 * in one's own network such a name means a gateway, not a small local model. A size in the
 * name (`deepseek-r1-7b`) says that it is one after all.
 */
const HOSTED = /(?:^|[/._:-])(?:claude|gpt-(?!oss)|chatgpt|o[1-9](?![a-z\d])|gemini|grok|deepseek|kimi|moonshot|glm|minimax|qwen[\w.]*-(?:max|plus))/i
export function isHostedName(modelID: string): boolean {
  return HOSTED.test(modelID) && !/\d+b\b/i.test(modelID)
}
