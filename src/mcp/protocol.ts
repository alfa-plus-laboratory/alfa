/**
 * JSON-RPC 2.0, running over one Transport.
 *
 * MCP's wire format is simply JSON-RPC 2.0, and we only act as the **client**: send
 * requests, receive responses, receive notifications. This layer is hand-written instead
 * of installing the official SDK because this repo has only seven runtime dependencies in
 * total and has to `bun build --compile` into a single file — the client side of the
 * protocol is small (handshake, list tools, call tools), too small to be worth dragging in
 * a whole package that ships a server implementation. The cost of switching back to the
 * SDK is also contained in this layer: client.ts only knows the three methods exported
 * here.
 */
export interface RpcOptions {
  signal?: AbortSignal
  timeoutMs?: number
  /** Asks the server to say how far it is. Each word from it also starts the timeout anew */
  onProgress?(text: string): void
}

export interface JsonRpcClientOptions {
  /** A notification the server sent on its own (tool list changed and the like) */
  onNotification?(method: string, params: unknown): void
  /** Default timeout. Individual requests can override it */
  timeoutMs?: number
}

/** A JSON-RPC-level error. Carries code, which the layer above uses to word things apart */
export class RpcError extends Error {
  readonly code: number
  readonly data: unknown
  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = "RpcError"
    this.code = code
    this.data = data
  }
}

/**
 * The other end is gone. `sent` = the request may have reached it, so nobody knows whether
 * it was carried out; false = it certainly didn't, and can be made again elsewhere.
 */
export class ConnectionLostError extends Error {
  readonly sent: boolean
  constructor(message: string, sent: boolean) {
    super(message)
    this.name = "ConnectionLostError"
    this.sent = sent
  }
}

export class RpcTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RpcTimeoutError"
  }
}

/** One message may not be longer. A server that never ends a line would fill the memory */
export const MAX_MESSAGE_CHARS = 32 * 1024 * 1024

const DEFAULT_TIMEOUT_MS = 120_000
/**
 * Cap on a single request's timeout: 30 minutes.
 *
 * Same reason as MAX_TIMEOUT_MS in tool/bash.ts, and that one has already bitten in real
 * runs: a setTimeout delay above 2^31-1 ms doesn't error, it's **silently changed to 1 ms**
 * — so the request "times out" on the spot, and the reported cause points in completely
 * the wrong direction. The number here can be passed in by the caller, so it must be
 * clamped.
 */
const MAX_TIMEOUT_MS = 1_800_000

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  progress(params: Record<string, unknown>): void
  cleanup(): void
}

/** What a transport needs to know where each request is an exchange of its own (HTTP) */
export interface SendOptions {
  /** Set for a request, which waits for an answer */
  id?: number
  /** Nobody waits for the answer any more */
  signal?: AbortSignal
  /** This one request failed, the connection may be fine */
  failed?(error: Error): void
}

export interface Transportish {
  send(line: string, options?: SendOptions): void
  onMessage(handler: (line: string) => void): void
  onClose(handler: (why: string) => void): void
}

export class JsonRpcClient {
  private readonly transport: Transportish
  private readonly options: JsonRpcClientOptions
  private readonly pending = new Map<number, Pending>()
  private nextID = 1
  private dead: string | undefined

  constructor(transport: Transportish, options: JsonRpcClientOptions = {}) {
    this.transport = transport
    this.options = options
    transport.onMessage((line) => this.receive(line))
    transport.onClose((why) => this.die(why))
  }

  notify(method: string, params?: unknown): void {
    if (this.dead) return
    try {
      this.transport.send(JSON.stringify({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }))
    } catch {
      // Nobody waits for the outcome of a notification
    }
  }

  request(method: string, params?: unknown, options: RpcOptions = {}): Promise<unknown> {
    if (this.dead) return Promise.reject(new ConnectionLostError(this.dead, false))
    if (options.signal?.aborted) return Promise.reject(new Error("Interrupted."))
    const id = this.nextID++
    const timeoutMs = Math.min(options.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS)
    const started = Date.now()

    return new Promise<unknown>((resolve, reject) => {
      const exchange = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = (): void => {
        clearTimeout(timer)
        options.signal?.removeEventListener("abort", onAbort)
        this.pending.delete(id)
      }
      const fail = (error: Error): void => {
        cleanup()
        reject(error)
      }
      /** We stop waiting, but the server is still at it: let it know. Fine if it ignores us */
      const giveUp = (reason: string, error: Error): void => {
        fail(error)
        // The handshake is the one request that must not be cancelled this way
        if (method !== "initialize") this.notify("notifications/cancelled", { requestId: id, reason })
        exchange.abort()
      }
      const onAbort = (): void => giveUp("client aborted", new Error("Interrupted."))
      const arm = (ms: number): void => {
        clearTimeout(timer)
        timer = setTimeout(() => giveUp("timed out", new RpcTimeoutError(`${method} timed out after ${Math.round((Date.now() - started) / 100) / 10} s`)), ms)
      }

      arm(timeoutMs)
      options.signal?.addEventListener("abort", onAbort, { once: true })
      this.pending.set(id, {
        cleanup, resolve, reject,
        progress: (progress) => {
          arm(Math.min(timeoutMs, started + MAX_TIMEOUT_MS - Date.now()))
          options.onProgress?.(progressText(progress))
        },
      })

      const body = options.onProgress === undefined ? params : { ...(params as object), _meta: { progressToken: id } }
      try {
        this.transport.send(JSON.stringify({ jsonrpc: "2.0", id, method, ...(body === undefined ? {} : { params: body }) }), {
          id, signal: exchange.signal,
          failed: (error) => { if (this.pending.has(id)) fail(error) },
        })
      } catch (error) {
        fail(new ConnectionLostError((error as Error).message, false))
      }
    })
  }

  /**
   * Once the pipe breaks, not one pending request may be left behind — what's left is a
   * Promise that will never settle
   */
  private die(why: string): void {
    if (this.dead) return
    this.dead = why
    for (const one of [...this.pending.values()]) {
      one.cleanup()
      one.reject(new ConnectionLostError(why, true))
    }
  }

  private receive(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      // Got a line that isn't JSON: most likely the server printed its logs to stdout.
      // That's its bug, not ours — drop the line and keep reading; don't let the whole
      // connection go down
      return
    }
    // Several in one line is what the protocol calls a batch. `null` or `42` is JSON too
    for (const one of Array.isArray(parsed) ? parsed : [parsed]) {
      if (one !== null && typeof one === "object") this.handle(one as Record<string, unknown>)
    }
  }

  private handle(message: Record<string, unknown>): void {
    const id = message["id"]

    // ① A request the server sent on its own. ping is a health check, and a server may hang
    //    up on a client that fails it. The others (sampling / elicitation / roots) we don't
    //    support, and **must reply with an error**: without a reply it waits forever, and
    //    the whole call hangs there. Silence and refusal are two different things in the
    //    protocol; to the user, the difference between them is a hang.
    if (message["method"] !== undefined && id !== undefined && id !== null) {
      const answer = message["method"] === "ping"
        ? { result: {} }
        : { error: { code: -32601, message: `alfa is an MCP client only; it does not implement ${String(message["method"])}` } }
      try {
        this.transport.send(JSON.stringify({ jsonrpc: "2.0", id, ...answer }))
      } catch {
        // It asked and died; there is nobody to answer
      }
      return
    }

    // ② Notifications
    if (message["method"] !== undefined) {
      const params = message["params"] as Record<string, unknown> | null | undefined
      if (message["method"] === "notifications/progress" && params && typeof params["progressToken"] === "number") {
        this.pending.get(params["progressToken"])?.progress(params)
        return
      }
      this.options.onNotification?.(String(message["method"]), message["params"])
      return
    }

    // ③ Responses
    if (typeof id !== "number") return
    const waiting = this.pending.get(id)
    if (!waiting) return
    waiting.cleanup()

    const error = message["error"]
    if (error !== undefined && error !== null) {
      const shape = error as { code?: unknown; message?: unknown; data?: unknown }
      waiting.reject(
        new RpcError(
          typeof shape.code === "number" ? shape.code : -1,
          typeof shape.message === "string" ? shape.message : "unknown error",
          shape.data,
        ),
      )
      return
    }
    waiting.resolve(message["result"])
  }
}

/** "3/10 indexing files", or as much of it as the server gives */
function progressText(params: Record<string, unknown>): string {
  const { progress, total, message } = params
  const share = typeof progress === "number" ? (typeof total === "number" ? `${progress}/${total}` : String(progress)) : ""
  return [share, typeof message === "string" ? message : ""].filter(Boolean).join(" ")
}
