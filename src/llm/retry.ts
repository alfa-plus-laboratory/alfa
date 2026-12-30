/**
 * Retry. Wraps the **whole stream**, not the HTTP request.
 *
 * ── Why not the SDK's own maxRetries ──
 * The SDK's retry: no UI feedback (the user just sees a hang), ignores the retry-after
 * header, and can't tell "rate limited" apart from "your key is wrong". So stream.ts
 * hard-codes maxRetries: 0 and this file takes over.
 *
 * ── Core constraint: what was shown can't be shown twice ──
 * So this keeps a **commit point**: until the first event "carrying content" goes out, the
 * stream can be redone and nobody notices. After that it can only be redone if the reader
 * knows how to throw away what it has (LLMRequest.restartable), and never once a tool has
 * begun: its effect is real, and the second reply would ask for it again.
 *
 * step-start doesn't count as content — it arrives **before** the HTTP error, and if it
 * were passed straight through, downstream would see a ghost like "step-start → (retry) →
 * step-start". So content-free events before the commit point are held back and released
 * together once real content arrives. On retry the buffer is thrown away too, and
 * downstream never sees that a retry happened at all.
 */
import { classify, errorKind, explain, headersOf, isAbort, isRetryable, toError, type FailureClass, type HeaderLike, type LLMErrorKind } from "./errors.ts"
import { ContextOverflowError, type LLMEvent } from "./types.ts"
import { stream, type StreamHandle } from "./stream.ts"
import type { LLMRegistry } from "./registry.ts"
import type { LLMRequest } from "./types.ts"

export { errorKind, isRetryable, type LLMErrorKind }

/** Cap on total attempts (incl. the first). Throws when reached — not infinite retry. */
export const MAX_ATTEMPTS = 8
export const BASE_DELAY_MS = 2_000
export const MAX_DELAY_MS = 30_000

/**
 * How often in all a request may fail this way.
 *
 * ★ Two minutes of backoff suit an overloaded service. A server that isn't running won't
 *   start by itself, and the user, who is about to start it, should hear about it now. One
 *   that is loading its model is the opposite: it says so itself, and takes what it takes.
 */
const ATTEMPTS: Record<FailureClass, number> = { never: 1, unreachable: 3, stalled: 2, "once-more": 2, loading: 120, passing: MAX_ATTEMPTS }
const LOADING_POLL_MS = 5_000
/** Repeating a whole reply is expensive on a slow machine */
const MAX_RESTARTS = 2

export interface RetryInfo {
  /** Which attempt just failed (1-based) */
  attempt: number
  maxAttempts: number
  delayMs: number
  error: Error
  kind: LLMErrorKind
}

export interface RetryOptions {
  maxAttempts?: number
  /**
   * Called once each time we decide to retry, so the CLI can print "rate limited,
   * retrying in 2s (2/8)"
   */
  onRetry?(info: RetryInfo): void
  /** Abort signal. Aborts are never retried, and an abort mid-wait must wake at once. */
  signal?: AbortSignal
  /** Test injection, so tests don't actually sleep 30 seconds */
  sleep?(ms: number, signal?: AbortSignal): Promise<void>
  /** The reader understands "restart". See LLMRequest.restartable */
  restartable?: boolean
  /** Whether a tool of the current attempt has begun */
  toolsStarted?(): boolean
  /** Before asking a server again that wasn't there: it may have come back with other settings */
  beforeRetry?(kind: FailureClass): Promise<void>
}

// ─────────────────────────────────────────────── Public entry points

/**
 * Retrying version of stream(). info is resolved once; events rebuilds the stream on every
 * attempt.
 */
export function streamWithRetry(
  registry: LLMRegistry,
  request: LLMRequest,
  options: RetryOptions = {},
): StreamHandle {
  const spec = `${request.model.providerID}/${request.model.modelID}`
  const probe = stream(registry, request)
  let current = probe
  let first = true
  const factory = () => {
    // The first time, reuse the probe directly, to avoid resolving the model again
    if (!first) current = stream(registry, request)
    first = false
    return current.events
  }
  async function* events(): AsyncGenerator<LLMEvent> {
    try {
      yield* withRetry(factory, {
        signal: request.abortSignal,
        ...(request.restartable ? { restartable: true } : {}),
        toolsStarted: () => current.toolsStarted(),
        beforeRetry: async (kind) => { if (kind === "unreachable" || kind === "loading") await registry.probe(spec, request.abortSignal) },
        ...options,
      })
    } catch (error) {
      // The server refused without saying where its limit is. Whoever makes room now has to know
      if (error instanceof ContextOverflowError && error.contextTokens === undefined) await registry.probe(spec, request.abortSignal)
      throw error
    }
  }
  return { info: probe.info, events: events(), toolsStarted: () => current.toolsStarted() }
}

/**
 * Generic retry wrapper. Every call to factory must produce a **brand-new** stream.
 */
export async function* withRetry(
  factory: () => AsyncIterable<LLMEvent>,
  options: RetryOptions = {},
): AsyncGenerator<LLMEvent> {
  const nap = options.sleep ?? sleep
  const failures = new Map<FailureClass, number>()
  let attempt = 0
  let restarts = 0

  while (true) {
    attempt++
    /** Whether any content has gone out downstream yet */
    let committed = false
    /** Content-free events held back before the commit point */
    const held: LLMEvent[] = []
    let failure: Error | undefined
    let thrown = false

    try {
      for await (const event of factory()) {
        if (event.type === "error") {
          failure = toError(event.error)
          break
        }
        // Says how far the server has come, nothing about the reply
        if (event.type === "prefill") {
          yield event
          continue
        }
        if (!carriesContent(event)) {
          if (committed) yield event
          else held.push(event)
          continue
        }
        if (!committed) {
          committed = true
          for (const earlier of held) yield earlier
          held.length = 0
        }
        yield event
      }
    } catch (error) {
      failure = toError(error)
      thrown = true
    }

    if (!failure) {
      // Ended normally but without a single content event (empty response) — the held
      // events still have to go out
      for (const earlier of held) yield earlier
      return
    }

    const error = explain(failure)
    const kind = error instanceof ContextOverflowError ? "never" : classify(failure)
    const count = (failures.get(kind) ?? 0) + 1
    failures.set(kind, count)
    const maxAttempts = Math.min(ATTEMPTS[kind], options.maxAttempts ?? Infinity)
    const again = kind !== "never" && count < maxAttempts && attempt < (options.maxAttempts ?? Infinity) && !isAbort(failure, options.signal)
    if (committed && !(again && options.restartable && !options.toolsStarted?.() && restarts < MAX_RESTARTS)) {
      // A stream that has landed: downstream decides how to display it
      if (thrown) throw error
      yield { type: "error", error }
      return
    }
    if (!again) throw error

    if (committed) {
      restarts++
      yield { type: "restart" }
    }
    const delayMs = kind === "loading" ? LOADING_POLL_MS : retryDelay(count, headersOf(failure))
    options.onRetry?.({ attempt: count, maxAttempts, delayMs, error, kind: errorKind(error) })
    await nap(delayMs, options.signal)
    await options.beforeRetry?.(kind)
  }
}

// ─────────────────────────────────────────────── Classification

/**
 * Only these events count as "content". step-start doesn't — it arrives before the HTTP
 * error. step-finish does, because it carries token usage; missing it would leave a hole
 * in the billing stats.
 */
function carriesContent(event: LLMEvent): boolean {
  return event.type !== "step-start"
}

/**
 * Backoff duration. The server has the final say; only if it says nothing do we use
 * exponential backoff starting at 2s.
 *
 * The 30s cap is hard: when the server asks us to wait 10 minutes we still retry after
 * 30s, and after a few tries we hit the 8-attempt limit and throw. For an interactive CLI,
 * making the user watch the terminal sleep for ten minutes is worse than just erroring —
 * with an error they at least know what happened.
 */
export function retryDelay(attempt: number, headers?: HeaderLike): number {
  const asked = headerDelay(headers)
  if (asked !== undefined) return clamp(asked)
  // Jitter is pointless: a single-user CLI has no thundering herd
  return clamp(BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1))
}

function clamp(ms: number): number {
  if (!Number.isFinite(ms)) return BASE_DELAY_MS
  return Math.min(MAX_DELAY_MS, Math.max(0, Math.round(ms)))
}

function headerDelay(headers: HeaderLike): number | undefined {
  const ms = header(headers, "retry-after-ms")
  if (ms) {
    const value = Number(ms)
    if (Number.isFinite(value)) return Math.max(0, value)
  }
  const after = header(headers, "retry-after")
  if (after) {
    // Integer seconds
    const seconds = Number(after)
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
    // HTTP date
    const at = Date.parse(after)
    if (Number.isFinite(at)) return Math.max(0, at - Date.now())
  }
  return undefined
}

function header(headers: HeaderLike, name: string): string | undefined {
  if (!headers) return undefined
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) ?? undefined
  }
  const record = headers as Record<string, string | string[] | undefined>
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() !== name) continue
    const value = record[key]
    const flat = Array.isArray(value) ? value[0] : value
    if (typeof flat === "string" && flat.trim().length > 0) return flat.trim()
  }
  return undefined
}

// ─────────────────────────────────────────────── Waiting

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return signal?.aborted ? Promise.reject(abortError()) : Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function abortError(): Error {
  const error = new Error("aborted")
  error.name = "AbortError"
  return error
}
