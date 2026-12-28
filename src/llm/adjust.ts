/**
 * What a refusal teaches about the next request.
 *
 * Which fields and which effort names a server takes, and how much it leaves for the reply,
 * often only shows when it says no. Such an error is not the user's to solve, and waiting
 * doesn't solve it either: the same request with one thing changed goes through.
 */
import { isRecord } from "../util/record.ts"
import { explain, IMAGE_REFUSED, messageOf, statusOf, toError } from "./errors.ts"
import { effortRank, learn, serverFacts } from "./probe.ts"
import { OPTIONAL_FIELDS } from "./tuning.ts"
import { ContextOverflowError } from "./types.ts"

/** Less than this isn't a reply. The prompt itself is what is too long then */
const MIN_REPLY = 512

export interface Sent {
  baseURL?: string
  modelID: string
  /** Asked for, and what the prompt was estimated at */
  maxOutput: number
  promptTokens: number
  /** Earlier thinking went along */
  thinking: boolean
}

/**
 * A signature or an encrypted item that can't be read, or belongs to another conversation: the
 * session was taken up again with other tools, or a gateway passed it to another account.
 */
const THINKING_REFUSED = /signature[^.]{0,20}thinking|bound to a different conversation|encrypted[_ ]content/i

/** undefined = nothing to change, the error stands */
export function adjust(failure: unknown, sent: Sent): { maxOutput?: number; withoutThinking?: true } | undefined {
  const error = toError(failure), { baseURL, modelID } = sent
  if (sent.thinking && statusOf(error) === 400 && THINKING_REFUSED.test(messageOf(error))) return { withoutThinking: true }
  const overflow = explain(error)
  if (overflow instanceof ContextOverflowError) {
    const { promptTokens = sent.promptTokens, contextTokens } = overflow
    if (contextTokens === undefined) return undefined
    if (baseURL !== undefined) learn(baseURL, modelID, { context: contextTokens })
    const maxOutput = contextTokens - promptTokens - 16
    return maxOutput >= MIN_REPLY && maxOutput < sent.maxOutput ? { maxOutput } : undefined
  }
  if (baseURL === undefined) return undefined

  const status = statusOf(error), text = messageOf(error), body = requestBody(error)
  if (!body || (status !== 400 && status !== 422 && status !== 500)) return undefined
  const facts = serverFacts(baseURL, modelID)

  // Started again without its vision part. The model gets a note in place of each image, unless
  // the configuration insists
  if (IMAGE_REFUSED.test(text)) {
    if (facts?.vision === false) return undefined
    learn(baseURL, modelID, { vision: false })
    return {}
  }

  const effort = body["reasoning_effort"]
  if (typeof effort === "string" && /reasoning[ _.]?effort/i.test(text)) {
    const levels = [...new Set(text.toLowerCase().match(/\b(off|none|minimal|low|medium|high|xhigh|max)\b/g) ?? [])]
      .filter((one) => one !== effort)
      .toSorted((a, b) => effortRank(a) - effortRank(b))
    // The same answer again: the name doesn't come from us
    if (facts?.effortLevels?.join() === levels.join()) return undefined
    learn(baseURL, modelID, { effortLevels: levels })
    return {}
  }

  if (status === 500) return undefined
  const named = [...OPTIONAL_FIELDS, ...(text.includes("max_completion_tokens") ? (["max_tokens"] as const) : [])]
    .filter((field) => field in body && new RegExp(`\\b${field}\\b`).test(text) && !facts?.refuses?.includes(field))
  if (named.length === 0) return undefined
  learn(baseURL, modelID, { refuses: [...(facts?.refuses ?? []), ...named] })
  return {}
}

function requestBody(error: Error): Record<string, unknown> | undefined {
  const body = (error as { requestBodyValues?: unknown }).requestBodyValues
  return isRecord(body) ? body : undefined
}
