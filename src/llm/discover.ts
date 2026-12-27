/**
 * Ask the endpoint: which models do you have?
 *
 * ── Why this is worth doing at all ──
 * A config with only a baseURL and one model name is **half a config**: tab in `/model`
 * offers no candidates, and the user has to dig through docs and copy model names by hand.
 * Yet nearly every endpoint provides this — official Anthropic, official OpenAI and all
 * sorts of compatible gateways implement `GET /models`, and one request gets the lot.
 *
 * ── A window only from whoever runs the model ──
 * It decides when to compact, and an overestimate shows up as requests rejected in the
 * middle of a conversation. So it is reported where the server says what it runs with, and
 * is null everywhere else: never a trained maximum, never a guess from the name (see
 * probe.ts).
 *
 * discoverEndpoint says why it failed, for a host that has to tell its user. discoverModels
 * is for a form that goes on without the list: any failure is "couldn't ask".
 */
import type { ProviderType } from "../config/config.ts"
import { uiText } from "../i18n/index.ts"
import { isRecord } from "../util/record.ts"
import { authHeaders, isLocalEndpoint, trimSlash } from "./endpoint.ts"
import { messageOf } from "./errors.ts"
import { describeEntry, entries, kindOf, survey, type ServerFacts } from "./probe.ts"
import { tune } from "./tuning.ts"
import type { ReasoningEffort, ServerKind } from "./types.ts"

const TIMEOUT_MS = 10_000
/**
 * How many to keep at most. OpenAI's official list alone has dozens of entries, and a
 * candidate list you can't scroll to the end of is about as good as none — anyone who
 * really needs more can edit config by hand.
 */
const MAX_MODELS = 40

/**
 * Obviously not meant for chat.
 *
 * ★ This is **a guess by name**, so it only cuts a few families that are recognizable at a
 *   glance, and does not do a "keep only gpt-*" style allowlist — an allowlist would shut
 *   out every model released tomorrow, which is exactly the one the user most wants to
 *   switch to. How many were cut must be reported (see DiscoverResult.dropped): a list
 *   that is quietly missing a few rows is harder to debug than a noisy one.
 */
const NOT_CHAT = /embed|whisper|\btts\b|audio|dall-?e|moderation|rerank|speech|image|video|ocr/i

export interface DiscoverInput {
  type: ProviderType
  apiKey: string
  keyHeader?: string
  /** Omitted means that provider's official endpoint */
  baseURL?: string
  /** See ProviderConfig.local. Unset = told from the address */
  local?: boolean
  timeoutMs?: number
}

export interface DiscoveredModel {
  id: string
  /** What one request may use, where the server says so */
  context: number | null
  vision: boolean | null
  /** Effort levels worth offering, "none" = thinking can be turned off. Absent = unknown */
  efforts?: readonly ReasoningEffort[]
}

export interface DiscoveredEndpoint {
  /** The address that answered: with `/v1` behind it if only that one did */
  baseURL: string
  server: ServerKind
  models: DiscoveredModel[]
  latencyMs: number
}

export type DiscoverErrorCode = "bad_base_url" | "unreachable" | "timeout" | "tls_error" | "auth_failed" | "not_openai"

export class DiscoverError extends Error {
  constructor(readonly code: DiscoverErrorCode, message: string) {
    super(message)
    this.name = "DiscoverError"
  }
}

/** Every model the endpoint lists. Throws DiscoverError */
export async function discoverEndpoint(input: DiscoverInput): Promise<DiscoveredEndpoint> {
  const given = trimSlash(input.baseURL ?? defaultBase(input.type))
  const parsed = URL.parse(given)
  if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || parsed.search) {
    throw new DiscoverError("bad_base_url", uiText("Not a usable address. It must look like http://host:port/v1.", "地址不可用，应类似 http://host:port/v1。", "使用できないアドレスです。http://host:port/v1 の形式で指定してください。"))
  }
  const headers = authHeaders(input)
  // People copy a server's address without the version. Behind a path of its own a gateway may
  // really have none
  const versioned = `${given}/v1`
  const addresses = /\/v\d+$/.test(given) ? [given] : parsed.pathname === "/" ? [versioned, given] : [given, versioned]
  let failure: unknown
  for (const baseURL of addresses) {
    const started = performance.now()
    let listed: Array<Record<string, unknown>>
    try {
      listed = await listModels(baseURL, headers, input.timeoutMs ?? TIMEOUT_MS)
    } catch (error) {
      failure ??= error
      if (error instanceof DiscoverError && error.code === "not_openai") continue
      throw error
    }
    const latencyMs = Math.round(performance.now() - started)
    const local = isLocalEndpoint({ type: input.type, baseURL, ...(input.apiKey ? {} : { noKey: true }), ...(input.local !== undefined ? { local: input.local } : {}) })
    const ids = listed.flatMap((one) => (typeof one["id"] === "string" && one["id"] ? [{ id: one["id"], entry: one }] : []))
    const read = local && ids.length > 0 ? await survey({ baseURL, modelID: ids[0]!.id, headers }) : undefined
    let server: ServerKind = listed[0] ? kindOf(listed[0]) : "unknown"
    const models = await Promise.all(ids.map(async ({ id, entry }): Promise<DiscoveredModel> => {
      const facts: ServerFacts = (await read?.(id)) ?? describeEntry(entry)
      if (facts.kind && facts.kind !== "unknown") server = facts.kind
      const { efforts } = input.type === "openai-chat" ? tune({ modelID: id, local, facts, maxOutput: 0 }) : {}
      return { id, context: facts.context ?? null, vision: facts.vision ?? null, ...(efforts ? { efforts } : {}) }
    }))
    return { baseURL, server, models, latencyMs }
  }
  throw failure
}

async function listModels(baseURL: string, headers: Record<string, string>, timeoutMs: number): Promise<Array<Record<string, unknown>>> {
  let response: Response
  let body: unknown
  try {
    // A redirect would carry the key to another server
    response = await fetch(`${baseURL}/models`, { redirect: "error", headers, signal: AbortSignal.timeout(timeoutMs) })
    body = await response.json().catch(() => undefined)
  } catch (error) {
    throw connectionError(error, baseURL)
  }
  if (response.status === 401 || response.status === 403) {
    throw new DiscoverError("auth_failed", uiText("The server rejected the key.", "服务器拒绝了密钥。", "サーバーがキーを拒否しました。"))
  }
  if (response.status === 503) throw new DiscoverError("unreachable", uiText("The server is not ready yet.", "服务器尚未就绪。", "サーバーはまだ準備できていません。"))
  if (!response.ok || !isRecord(body) || !Array.isArray(body["data"])) {
    throw new DiscoverError("not_openai", uiText(`${baseURL}/models is not a model list.`, `${baseURL}/models 不是模型列表。`, `${baseURL}/models はモデル一覧ではありません。`))
  }
  return entries(body)
}

function connectionError(error: unknown, baseURL: string): DiscoverError {
  const text = messageOf(error), name = (error as { name?: unknown } | undefined)?.name
  if (name === "TimeoutError" || name === "AbortError") return new DiscoverError("timeout", uiText(`${baseURL} did not answer in time.`, `${baseURL} 未及时响应。`, `${baseURL} は時間内に応答しませんでした。`))
  if (/cert|self.signed|\btls\b|\bssl\b/i.test(text)) return new DiscoverError("tls_error", text)
  if (/redirect/i.test(text)) return new DiscoverError("not_openai", uiText(`${baseURL} redirects to another address.`, `${baseURL} 重定向到了其他地址。`, `${baseURL} は別のアドレスにリダイレクトします。`))
  return new DiscoverError("unreachable", uiText(`Nothing answers at ${baseURL}.`, `${baseURL} 没有响应。`, `${baseURL} から応答がありません。`))
}

export interface DiscoverResult {
  /** Model names reported by the endpoint, already filtered and truncated */
  models: string[]
  /** How many were ruled out by name (embeddings, speech and the like) */
  dropped: number
  /** How many were cut off by hitting the cap */
  truncated: number
}

/** undefined when we couldn't ask — the caller then writes nothing, not an empty list */
export async function discoverModels(input: DiscoverInput): Promise<DiscoverResult | undefined> {
  const base = trimSlash(input.baseURL ?? defaultBase(input.type))
  const listed = await listModels(base, authHeaders(input), input.timeoutMs ?? TIMEOUT_MS).catch(() => [])
  const all = listed.map((entry) => entry["id"]).filter((id): id is string => typeof id === "string" && id.length > 0)
  if (all.length === 0) return undefined
  const chat = all.filter((id) => !NOT_CHAT.test(id))
  const kept = chat.slice(0, MAX_MODELS)
  return { models: kept, dropped: all.length - chat.length, truncated: chat.length - kept.length }
}

function defaultBase(type: ProviderType): string {
  return type === "anthropic" ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1"
}
