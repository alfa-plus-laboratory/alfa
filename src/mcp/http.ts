/**
 * MCP over streamable HTTP: each message is a POST, the answer is one JSON text or an event
 * stream, and the server may name a session that every later request has to carry.
 *
 * There is no connection here that could break, so "the server is gone" has to be read from
 * single requests: refused, or answered with "I don't know your session" after a restart.
 * Both are safe to repeat on a new session, because nothing was carried out. An answer that
 * breaks off is not.
 *
 * ★ The address and the headers may hold tokens. Every message built here uses the address as
 *   it was written in the config, and a redirect to another host is refused: the headers
 *   would go along.
 */
import { VERSION } from "../update/release.ts"
import { logger } from "../util/log.ts"
import type { McpServerEntry } from "./config.ts"
import { ConnectionLostError, MAX_MESSAGE_CHARS, type SendOptions } from "./protocol.ts"
import type { Transport } from "./transport.ts"

const log = logger("mcp")

const MAX_REDIRECTS = 3
/** For the goodbye on exit. A server that is gone must not hold it up */
const CLOSE_TIMEOUT_MS = 1_000
/** How often a broken-off event stream is picked up again without anything new in it */
const MAX_RESUMES = 5
const RESUME_DELAY_MS = 1_000
const MAX_RESUME_DELAY_MS = 30_000
const TOO_LONG = "the answer is too long"

/** The request never got there: no such host, nobody listening */
const UNREACHED = new Set(["ConnectionRefused", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "FailedToOpenSocket", "DNSException"])

/** Not only this answer: the whole session is over */
class Gone extends ConnectionLostError {}

export function httpTransport(entry: McpServerEntry): Transport {
  const shown = (entry.shown ?? "the server").split(" (")[0]!
  const messageHandlers: Array<(line: string) => void> = []
  const closeHandlers: Array<(why: string) => void> = []
  const open = new AbortController()
  let url = entry.url!
  let session: string | undefined
  let version: string | undefined
  let closed: string | undefined
  /** A request must not overtake the notification that the handshake is over */
  let ready: Promise<unknown> = Promise.resolve()

  const finish = (why: string): void => {
    if (closed) return
    closed = why
    open.abort()
    for (const handler of closeHandlers) handler(why)
  }

  const headers = (extra: Record<string, string>): Headers => {
    const all = new Headers({ "user-agent": `alfa/${VERSION}` })
    for (const [name, value] of Object.entries(entry.headers ?? {})) all.set(name, value)
    for (const [name, value] of Object.entries(extra)) all.set(name, value)
    if (session !== undefined) all.set("mcp-session-id", session)
    if (version !== undefined) all.set("mcp-protocol-version", version)
    return all
  }

  /** @returns the response, or throws ConnectionLostError / a sentence for the user */
  const request = async (method: "GET" | "POST" | "DELETE", extra: Record<string, string>, body: string | undefined, signal: AbortSignal): Promise<Response> => {
    for (let hop = 0; ; hop++) {
      let response: Response
      try {
        // A connection kept open from before a restart fails in a way that doesn't tell
        // whether the server saw the request. Bun's own limit of five minutes is off: the
        // caller has one
        response = await fetch(url, { method, headers: headers(extra), signal, redirect: "manual", keepalive: false, timeout: false, ...(body === undefined ? {} : { body }) } as RequestInit)
      } catch (error) {
        if (signal.aborted) throw error
        const { code } = error as { code?: string }
        const unreached = code !== undefined && UNREACHED.has(code)
        throw new Gone(unreached ? `could not connect to ${shown}` : `the request to ${shown} failed — ${reason(error as Error)}`, !unreached)
      }
      if (response.status < 300 || response.status >= 400 || response.status === 304) return response
      const target = URL.parse(response.headers.get("location") ?? "", url)
      void response.body?.cancel()
      if (!target || target.origin !== new URL(url).origin) {
        throw new Error(`${shown} redirects to ${target?.origin ?? "nowhere"} — put the address it really has into the config`)
      }
      if (hop >= MAX_REDIRECTS) throw new Error(`${shown} redirects in circles`)
      url = target.href
    }
  }

  /** Hand a message on. True = it was the answer to request `id` */
  const deliver = (text: string, id: number | undefined): boolean => {
    let messages: unknown[]
    try {
      const parsed = JSON.parse(text) as unknown
      messages = Array.isArray(parsed) ? parsed : [parsed]
    } catch { return false }
    let answered = false
    for (const one of messages as Array<Record<string, unknown> | null>) {
      if (one === null || typeof one !== "object") continue
      if (one["id"] === id && one["method"] === undefined && ("result" in one || "error" in one)) answered = true
      const negotiated = (one["result"] as { protocolVersion?: unknown } | undefined)?.protocolVersion
      if (version === undefined && typeof negotiated === "string") version = negotiated
      for (const handler of messageHandlers) handler(JSON.stringify(one))
    }
    return answered
  }

  /**
   * Read events until the answer is there. A stream may end before it: servers behind a proxy
   * close it on purpose and expect the client to come back with the last event it has seen.
   */
  const readEvents = async (first: Response, id: number, signal: AbortSignal): Promise<void> => {
    let last: string | undefined, delay = RESUME_DELAY_MS, response = first
    for (let empty = 0; ; empty++) {
      let failure: string | undefined
      try {
        for await (const event of events(response)) {
          if (event.retry !== undefined) delay = Math.min(event.retry, MAX_RESUME_DELAY_MS)
          if (event.id !== undefined) { last = event.id; empty = 0 }
          if (event.data.length > 0 && deliver(event.data, id)) return
        }
      } catch (error) {
        if (signal.aborted) throw error
        failure = reason(error as Error)
      }
      if (last === undefined || empty >= MAX_RESUMES) {
        throw new ConnectionLostError(`the answer from ${shown} broke off${failure ? ` — ${failure}` : ""}`, true)
      }
      await wait(delay, signal)
      response = await request("GET", { accept: "text/event-stream", "last-event-id": last }, undefined, signal)
        .catch((error: Error) => { throw error instanceof Gone ? new Gone(error.message, true) : error })
      if (!response.ok) {
        void response.body?.cancel()
        throw new ConnectionLostError(`the answer from ${shown} broke off and could not be picked up again (HTTP ${response.status})`, true)
      }
    }
  }

  const post = async (line: string, options: SendOptions): Promise<void> => {
    const signal = options.signal ? AbortSignal.any([options.signal, open.signal]) : open.signal
    const response = await request("POST", { accept: "application/json, text/event-stream", "content-type": "application/json" }, line, signal)
    const id = options.id
    const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase()
    if (!response.ok) {
      const body = await limited(response, 100_000).catch(() => "")
      // Some servers send their JSON-RPC errors with an HTTP error on top
      const known = expired(response.status, body)
      if (known && session !== undefined) throw new Gone(`${shown} no longer knows this session`, false)
      if (id !== undefined && !known && deliver(body, id)) return
      throw new Error(refusal(response.status, body, shown, Object.keys(entry.headers ?? {})))
    }
    session = response.headers.get("mcp-session-id") ?? session
    if (id === undefined || response.status === 202 || response.status === 204) {
      void response.body?.cancel()
      if (id !== undefined) throw new Error(`${shown} accepted the request and gave no answer`)
      return
    }
    if (type === "text/event-stream") return readEvents(response, id, signal)
    const body = await limited(response, MAX_MESSAGE_CHARS).catch((error: Error) => {
      throw signal.aborted || error.message === TOO_LONG ? error : new ConnectionLostError(`the answer from ${shown} broke off — ${reason(error)}`, true)
    })
    if (!deliver(body, id)) throw new Error(`${shown} answered with something that is not an MCP message (${type || "no content type"}: ${clip(body)})`)
  }

  return {
    send(line, options = {}): void {
      if (closed) throw new Error(closed)
      const handshake = options.id === undefined && line.includes('"notifications/initialized"')
      const sent = (options.id === undefined ? Promise.resolve() : ready).then(() => post(line, options))
      if (handshake) ready = sent.catch(() => {})
      sent.catch((error: Error) => {
        if (options.signal?.aborted) return
        log.warn(`${entry.name} request failed`, { why: error.message })
        // The request first: finish() settles all the others, for which nobody knows
        options.failed?.(error)
        if (error instanceof Gone) finish(error.message)
      })
    },
    onMessage: (handler) => { messageHandlers.push(handler) },
    onClose: (handler) => {
      closeHandlers.push(handler)
      if (closed) handler(closed)
    },
    async close(): Promise<void> {
      const goodbye = closed === undefined && session !== undefined
      finish("the connection to the server was closed")
      if (!goodbye) return
      try {
        const response = await request("DELETE", {}, undefined, AbortSignal.timeout(CLOSE_TIMEOUT_MS))
        void response.body?.cancel()
      } catch {
        // It forgets the session by itself some day
      }
    },
  }
}

/** 404 is what the protocol says; servers built after its reference example say 400 with a sentence */
function expired(status: number, body: string): boolean {
  return status === 404 || (status === 400 && /session/i.test(body))
}

function refusal(status: number, body: string, shown: string, headers: string[]): string {
  if (status === 401 || status === 403) {
    return `${shown} refused the credentials (HTTP ${status})${headers.length > 0 ? ` — check ${headers.join(", ")} in "headers"` : ` — it wants "headers" with a token`}`
  }
  if (status === 404) return `nothing answers MCP requests at ${shown} (HTTP 404)`
  if (status === 405 || status === 406) return `${shown} does not speak streamable HTTP (HTTP ${status})`
  const said = clip(body)
  return `${shown} answered with HTTP ${status}${said ? `: ${said}` : ""}`
}

function clip(text: string): string {
  const flat = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim()
  return flat.length > 160 ? `${flat.slice(0, 159)}…` : flat
}

/** Without the advice Bun has for whoever wrote the fetch call */
function reason(error: Error): string {
  return error.message.replace(/ For more information, pass .*$/s, "")
}

async function limited(response: Response, max: number): Promise<string> {
  const decoder = new TextDecoder()
  let text = ""
  if (response.body) for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    text += decoder.decode(chunk, { stream: true })
    if (text.length > max) throw new Error(TOO_LONG)
  }
  return text + decoder.decode()
}

interface ServerEvent {
  data: string
  id?: string
  retry?: number
}

/** An event without data still counts: it carries the id to come back with */
async function* events(response: Response): AsyncGenerator<ServerEvent> {
  if (!response.body) return
  const decoder = new TextDecoder()
  let pieces: string[] = [], size = 0, event: ServerEvent = { data: "" }, data: string[] = []
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    const text = decoder.decode(chunk, { stream: true })
    size += text.length
    if (size > MAX_MESSAGE_CHARS) throw new Error(TOO_LONG)
    const halfBreak = pieces.at(-1)?.endsWith("\r") === true
    pieces.push(text)
    if (!halfBreak && !/[\r\n]/.test(text)) continue
    // The line break may be \r\n, \n or \r, and a \r at the very end may be half of one
    const lines = pieces.join("").split(/\r\n|\n|\r(?!$)/)
    pieces = [lines.pop()!]
    for (const line of lines) {
      if (line === "") {
        if (data.length > 0 || event.id !== undefined || event.retry !== undefined) yield { ...event, data: data.join("\n") }
        event = { data: "" }; data = []; size = pieces[0]!.length
        continue
      }
      const at = line.indexOf(":"), field = at < 0 ? line : line.slice(0, at), value = at < 0 ? "" : line.slice(at + 1).replace(/^ /, "")
      if (field === "data") data.push(value)
      else if (field === "id" && !value.includes("\0")) event.id = value
      else if (field === "retry" && /^\d+$/.test(value)) event.retry = Number(value)
    }
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve() }, ms)
    const stop = (): void => { clearTimeout(timer); reject(signal.reason) }
    if (signal.aborted) return stop()
    signal.addEventListener("abort", stop, { once: true })
  })
}
