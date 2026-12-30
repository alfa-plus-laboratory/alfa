/**
 * What went wrong with a request: which kind of failure, whether asking again can help, and a
 * sentence the user can act on.
 *
 * ★ Duck typing rather than instanceof APICallError: with two copies of the same SDK
 *   installed instanceof silently stops working, and not every provider uses its classes.
 */
import { uiText } from "../i18n/index.ts"
import { isRecord } from "../util/record.ts"
import { isPrivateAddress } from "./endpoint.ts"
import { ContextOverflowError, NoCredentialsError, UnknownModelError } from "./types.ts"

/** Claude Code's names, plus the three only a server of one's own can produce */
export type LLMErrorKind =
  | "context_overflow" | "endpoint_unreachable" | "model_loading"
  | "authentication_failed" | "model_not_found" | "billing_error" | "rate_limit" | "invalid_request" | "server_error" | "timeout" | "unknown"

/** A failure we can say more about than the SDK did. The original is its `cause` */
export class LLMError extends Error {
  readonly statusCode?: number
  constructor(message: string, readonly kind: LLMErrorKind, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = "LLMError"
    const status = statusOf(cause)
    if (status !== undefined) this.statusCode = status
  }
}

export class EndpointUnreachableError extends LLMError {
  constructor(url: string | undefined, cause?: unknown) {
    const at = url ? place(url) : undefined
    super(
      at
        ? uiText(`Nothing answers at ${at}. Is the server running?`, `${at} 没有响应。服务器是否在运行？`, `${at} から応答がありません。サーバーは起動していますか？`)
        : uiText("The model server can't be reached.", "无法连接模型服务器。", "モデルサーバーに接続できません。"),
      "endpoint_unreachable", cause,
    )
    this.name = "EndpointUnreachableError"
  }
}

export class StalledError extends LLMError {
  constructor(url: string, ms: number, started: boolean) {
    const at = place(url), minutes = Math.round(ms / 60_000), time = minutes > 0 ? `${minutes} min` : `${ms} ms`
    super(
      started
        ? uiText(`${at} stopped in the middle of its reply (${time} without data).`, `${at} 在回复途中停止（${time}没有数据）。`, `${at} の応答が途中で止まりました（${time} データなし）。`)
        : uiText(`${at} did not start to reply within ${time}.`, `${at} 在 ${time} 内没有开始回复。`, `${at} は ${time} 以内に応答を開始しませんでした。`),
      "timeout",
    )
    this.name = "StalledError"
  }
}

/** The address as the user configured it: without the path the SDK added, and never with credentials */
function place(url: string): string {
  const parsed = URL.parse(url)
  return (parsed ? parsed.origin + parsed.pathname : url).replace(/\/(chat\/completions|responses|messages)$/, "")
}

// ─────────────────────────────────────────────── Overflow

/**
 * Context overflow. Recognized and turned into ContextOverflowError so the main loop knows
 * to make room rather than retry: a prompt that is too long stays too long.
 */
const OVERFLOW: RegExp[] = [
  /prompt (is )?too long/i,
  /context[_ ]length[_ ]exceeded/i,
  /exceed_context_size_error/i,
  /maximum context length/i,
  /exceeds? the (maximum |available )?context/i,
  /(greater|longer) than the (model's )?(context|maximum model) length/i, // LM Studio, SGLang
  /context (window|length|size) exceeds?( the)? limit/i,
  /exceeds the maximum allowed (input )?length/i, // SGLang, Poolside behind OpenRouter
  /prompt exceeds max length/i, // z.ai
  /context ?window ?exceeded/i, // LiteLLM, before it asks anybody
  /prompt token count of [\d,]+ exceeds the limit/i, // GitHub Copilot
  /exceeded model token limit/i, // Kimi
  /input length and `?max_tokens`? exceed/i,
  /range of input length should be/i, // DashScope
  /too many (input )?tokens/i,
  /input token count \(?\d+\)? exceeds/i, // Gemini
  /input tokens exceed the configured limit/i, // OpenAI
  /input is too long for/i, // Bedrock
  /maximum prompt length is \d+/i, // xAI
]

/** How each server words the two numbers. `prompt` is the input alone, never input plus output; two = the first less the second */
const SIZES: Array<{ at: RegExp; prompt?: number | [number, number]; context?: number }> = [
  { at: /request \((\d+) tokens\) exceeds the available context size \((\d+)/i, prompt: 1, context: 2 }, // llama.cpp
  { at: /(\d+) tokens > (\d+) maximum/i, prompt: 1, context: 2 }, // Anthropic
  { at: /exceed context limit: (\d+) \+ \d+ > (\d+)/i, prompt: 1, context: 2 }, // Anthropic, output included
  { at: /\((\d+) tokens\) (?:is longer|exceeds) [^(]*\((\d+) tokens\)/i, prompt: 1, context: 2 }, // SGLang
  { at: /(\d+) tokens from the input messages/i, prompt: 1 }, // SGLang
  { at: /requested about (\d+) tokens \([^)]*?(\d+) in the output/i, prompt: [1, 2] }, // OpenRouter
  { at: /input token count \(?(\d+)\)? exceeds [^(]*\(?(\d+)/i, prompt: 1, context: 2 }, // Gemini
  { at: /maximum prompt length is (\d+) but the request contains (\d+)/i, prompt: 2, context: 1 }, // xAI
  { at: /input length (\d+) exceeds the maximum allowed input length of (\d+)/i, prompt: 1, context: 2 }, // Poolside
  { at: /prompt token count of (\d+) exceeds the limit of (\d+)/i, prompt: 1, context: 2 }, // GitHub Copilot
  { at: /configured limit of (\d+) tokens/i, context: 1 }, // OpenAI
  { at: /exceeded model token limit: (\d+)/i, context: 1 }, // Kimi
  { at: /range of input length should be \[\d+, *(\d+)\]/i, context: 1 }, // DashScope
  { at: /\((\d+) in the messages/i, prompt: 1 }, // vLLM and OpenAI
  { at: /(?:resulted in|request has|contains at least) (\d+)/i, prompt: 1 },
  { at: /maximum context length (?:is|of) (\d+)/i, context: 1 },
]

export function overflowSizes(text: string): { promptTokens?: number; contextTokens?: number } {
  const plain = text.replace(/(\d),(?=\d{3})/g, "$1")
  let promptTokens = number(/"n_prompt_tokens"\s*:\s*(\d+)/.exec(plain)?.[1])
  let contextTokens = number(/"n_ctx"\s*:\s*(\d+)/.exec(plain)?.[1])
  for (const { at, prompt, context } of SIZES) {
    const found = at.exec(plain)
    if (!found) continue
    if (prompt !== undefined) promptTokens ??= typeof prompt === "number" ? number(found[prompt]) : Number(found[prompt[0]]) - Number(found[prompt[1]])
    if (context !== undefined) contextTokens ??= number(found[context])
  }
  return { ...(promptTokens !== undefined ? { promptTokens } : {}), ...(contextTokens !== undefined ? { contextTokens } : {}) }
}

function number(text: string | undefined): number | undefined {
  return text === undefined ? undefined : Number(text)
}

// ─────────────────────────────────────────────── Classes of failure

/** Bun's names next to the ones of the operating system */
const UNREACHABLE = /\b(econnrefused|connectionrefused|enotfound|ehostunreach|enetunreach|eai_again)\b|unable to connect|dns_/i
const BROKEN = /\b(econnreset|epipe|connectionclosed)\b|connection was closed|premature close|ended without a finish reason/i
const REFUSED = /\b(econnrefused|connectionrefused)\b|unable to connect/i
const TLS = /\b(self.signed|unable_to_(verify|get)|cert_|certificate|err_tls)/i

/**
 * The server ran the model's chat template over this very conversation and the template said
 * no. Some report that as a 500, which looks like something that might pass.
 */
const TEMPLATE_REFUSES: RegExp[] = [
  /raise_exception|jinja/i,
  /while executing \w+ at line/i,
  /unknown \(built-in\) filter/i,
  /must be at the beginning/i,
  /no user query found/i,
  /not supported by the chat template/i,
]
/** llama.cpp without --mmproj says it with a 500, Ollama too. The image stays in the history, so waiting is no help */
export const IMAGE_REFUSED = /image input is not supported|missing data required for image input/i
/** Sampling can turn out differently, so this one is worth a second try and no more */
const UNPARSABLE = /does not match the expected .*format/i
/** The account is empty. A 429 like any other by its number */
const OUT_OF_MONEY = /\binsufficient_quota\b/i

export type FailureClass = "never" | "unreachable" | "loading" | "stalled" | "once-more" | "passing"

export function errorKind(error: unknown): LLMErrorKind {
  for (const link of chain(error)) if (link instanceof LLMError) return link.kind
  if (chain(error).some((link) => link instanceof ContextOverflowError)) return "context_overflow"
  if (error instanceof NoCredentialsError) return "authentication_failed"
  if (error instanceof UnknownModelError) return "model_not_found"
  const status = statusOf(error), text = messageOf(error)
  if (isLoading(status, text)) return "model_loading"
  if (OUT_OF_MONEY.test(text) || status === 402) return "billing_error"
  if (status === 401 || status === 403) return "authentication_failed"
  if (status === 429) return "rate_limit"
  if (status !== undefined) return status >= 500 ? "server_error" : "invalid_request"
  if (UNREACHABLE.test(text)) return "endpoint_unreachable"
  if (BROKEN.test(text)) return "server_error"
  if (/\b(timeout|timed out)\b/i.test(text)) return "timeout"
  return "unknown"
}

/** As it is kept with the message it ended */
export function storedError(error: Error): { name: string; message: string; kind?: LLMErrorKind } {
  const kind = errorKind(error)
  return { name: error.name, message: error.message, ...(kind === "unknown" ? {} : { kind }) }
}

/** Whether, and how patiently, to ask again. `passing` = the usual backoff */
export function classify(error: unknown): FailureClass {
  if (chain(error).some((link) => link instanceof ContextOverflowError)) return "never"
  const text = messageOf(error), status = statusOf(error), kind = errorKind(error)
  if (kind === "model_loading") return "loading"
  if (kind === "billing_error" || IMAGE_REFUSED.test(text) || TEMPLATE_REFUSES.some((one) => one.test(text))) return "never"
  if (status === undefined && TLS.test(text)) return "never"
  if (UNPARSABLE.test(text)) return "once-more"
  if (kind === "timeout" && chain(error).some((link) => link instanceof StalledError)) return "stalled"
  // A hosted name that doesn't resolve is usually a laptop between two networks, and comes back
  if (kind === "endpoint_unreachable" && (REFUSED.test(text) || chain(error).some((link) => link instanceof EndpointUnreachableError) || isPrivateAddress(urlOf(error) ?? ""))) return "unreachable"
  return isRetryable(error) ? "passing" : "never"
}

function isLoading(status: number | undefined, text: string): boolean {
  return status === 503 && /\bloading\b[^.]{0,20}\bmodel\b|\bmodel\b[^.]{0,30}\bloading\b/i.test(text)
}

/**
 * 408 request timeout / 409 conflict / 425 too early / 429 rate limit / 5xx / 529
 * Anthropic overloaded. Every other 4xx is never retried — wrong key, wrong parameters:
 * retry ten thousand times and it's still wrong.
 */
const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529])

/**
 * Only used when **there's no HTTP status code** (network-layer errors, a provider that
 * swallowed the status). When there is a status code it wins — a 400 whose error message
 * happens to contain "timeout" should not be retried.
 */
const RETRYABLE_MESSAGE: RegExp[] = [
  /\b(429|too many requests|rate.?limit)/i,
  /\b(500|502|503|504|internal server error|bad gateway|service unavailable|gateway time-?out)/i,
  /\b(overloaded|capacity|try again later|temporarily unavailable)/i,
  /\b(econnreset|econnrefused|connectionrefused|etimedout|epipe|enotfound|eai_again|ehostunreach|enetunreach)\b/i,
  /(socket hang up|network error|fetch failed|premature close|connection (was )?(closed|reset|error)|connectionclosed|stream (closed|terminated)|unable to connect)/i,
  /ended without a finish reason/i,
  /\b(timeout|timed out)\b/i,
]

export function isRetryable(error: unknown): boolean {
  if (error instanceof ContextOverflowError) return false

  const status = statusOf(error)
  if (status !== undefined) return RETRYABLE_STATUS.has(status)

  // The AI SDK's APICallError carries this verdict itself, and it's more accurate than
  // guessing from strings
  const flag = pick(error, "isRetryable")
  if (typeof flag === "boolean") return flag

  const message = messageOf(error)
  return RETRYABLE_MESSAGE.some((pattern) => pattern.test(message))
}

/** The user stopped it. A time limit of ours is not that, whatever its name says */
export function isAbort(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (chain(error).some((link) => link instanceof LLMError)) return false
  if (pick(error, "name") === "AbortError") return true
  return /\b(aborted|abortederror|operation was aborted)\b/i.test(messageOf(error))
}

// ─────────────────────────────────────────────── A better error

/**
 * The same failure, as its own type and with the sentence that explains it.
 *
 * The SDK shows a server's own words only if they come in exactly OpenAI's shape. LM Studio's
 * don't, and all that was left of an overflow was "Bad Request"; llama.cpp starts a template
 * error with an empty line and a drawing of the source.
 */
export function explain(error: Error): Error {
  // The SDK may have wrapped an error of ours in one that says less
  const ours = chain(error).find((link) => link instanceof ContextOverflowError || link instanceof LLMError)
  if (ours) return ours as Error
  const text = messageOf(error), status = statusOf(error)
  // ⚠ Not for 429: "too many tokens per minute" is a rate limit, and waiting does help
  if (status !== 429 && OVERFLOW.some((pattern) => pattern.test(text))) {
    const overflow = new ContextOverflowError(said(error) ?? error.message, overflowSizes(text))
    overflow.cause = error
    return overflow
  }
  const kind = errorKind(error)
  if (kind === "model_loading") {
    return new LLMError(uiText("The server is still loading the model.", "服务器仍在加载模型。", "サーバーはまだモデルを読み込んでいます。"), kind, error)
  }
  if (kind === "endpoint_unreachable") return new EndpointUnreachableError(urlOf(error), error)
  if (status === undefined && kind === "server_error") {
    const at = place(urlOf(error) ?? "")
    return new LLMError(at
      ? uiText(`The connection to ${at} broke off`, `与 ${at} 的连接中断`, `${at} との接続が切れました`)
      : uiText("The connection broke off", "连接中断", "接続が切れました"), kind, error)
  }
  const sentence = said(error)
  return sentence === undefined || sentence === error.message ? error : new LLMError(sentence, kind, error)
}

/** The server's own sentence, if it is more than what the error already says */
function said(error: Error): string | undefined {
  const bodies = chain(error).flatMap((link) => { const body = pick(link, "responseBody"); return typeof body === "string" ? [wordsOf(body)] : [] })
  for (const words of [error.message, ...bodies]) {
    const template = /Jinja Exception:\s*(.+)/i.exec(words ?? "")?.[1]?.trim()
    if (template) return uiText(`The model's chat template refused the request: ${template}`, `模型的聊天模板拒绝了请求：${template}`, `モデルのチャットテンプレートがリクエストを拒否しました：${template}`)
  }
  for (const words of bodies) {
    // Already there, in whatever form the SDK found it
    if (words && !error.message.includes(words)) return words
  }
  const plain = error.message.trim()
  return plain.length > 0 ? plain : undefined
}

function wordsOf(body: string): string | undefined {
  let value: unknown
  try { value = JSON.parse(body) } catch { return undefined }
  for (const one of [isRecord(value) ? value["error"] : undefined, value]) {
    if (typeof one === "string" && one.trim()) return one.trim()
    if (!isRecord(one)) continue
    for (const key of ["message", "detail", "error"]) {
      const words = one[key]
      if (typeof words === "string" && words.trim()) return words.trim()
    }
  }
  return undefined
}

// ─────────────────────────────────────────────── Digging into errors

const MAX_CAUSE_DEPTH = 5

function chain(error: unknown): unknown[] {
  const out: unknown[] = []
  let current = error
  for (let i = 0; i < MAX_CAUSE_DEPTH && current; i++) {
    out.push(current)
    const next = pick(current, "cause")
    if (next === current) break
    current = next
  }
  return out
}

function pick(value: unknown, key: string): unknown {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return undefined
  return (value as Record<string, unknown>)[key]
}

/**
 * ⚠ Only a status that is an error. A reply that breaks off in the middle began with 200, and
 *   the SDK says so on the error: taken for the server's verdict, a lost connection would be
 *   the one failure that is never asked again.
 */
export function statusOf(error: unknown): number | undefined {
  const failed = (value: unknown): value is number => typeof value === "number" && value >= 400 && value < 600
  for (const link of chain(error)) {
    for (const value of [pick(link, "statusCode"), pick(link, "status"), pick(pick(link, "response"), "status")]) if (failed(value)) return value
  }
  return undefined
}

export type HeaderLike = Headers | Record<string, string | string[] | undefined> | undefined

export function headersOf(error: unknown): HeaderLike {
  for (const link of chain(error)) {
    for (const key of ["responseHeaders", "headers"]) {
      const value = pick(link, key)
      if (value && typeof value === "object") return value as HeaderLike
    }
    const response = pick(link, "response")
    const headers = pick(response, "headers")
    if (headers && typeof headers === "object") return headers as HeaderLike
  }
  return undefined
}

function urlOf(error: unknown): string | undefined {
  for (const link of chain(error)) {
    const url = pick(link, "url")
    if (typeof url === "string") return url
  }
  return undefined
}

export function messageOf(error: unknown): string {
  const parts: string[] = []
  for (const link of chain(error)) {
    const message = pick(link, "message")
    if (typeof message === "string") parts.push(message)
    else if (typeof link === "string") parts.push(link)
    for (const key of ["code", "type"]) {
      const value = pick(link, key)
      if (typeof value === "string") parts.push(value)
    }
    // Providers often stuff the real reason into responseBody
    const body = pick(link, "responseBody")
    if (typeof body === "string") parts.push(body.slice(0, 2000))
    // An error inside the stream carries its numbers in the raw object
    const data = pick(link, "data")
    if (isRecord(data)) parts.push(JSON.stringify(data).slice(0, 2000))
  }
  return parts.join(" | ")
}

export function toError(value: unknown): Error {
  if (value instanceof Error) return value
  if (isRecord(value) && typeof value["message"] === "string") return Object.assign(new Error(value["message"]), value)
  return new Error(typeof value === "string" ? value : JSON.stringify(value))
}
