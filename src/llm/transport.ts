/**
 * fetch with a patience of its own for each phase of a streamed reply.
 *
 * The runtime gives up after 300 s without a byte. A home machine can need longer than that
 * to read a long prompt, so the request was killed every time just before its first word. A
 * server that died in the middle, on the other hand, was noticed only after those 300 s.
 */
import { EndpointUnreachableError, StalledError } from "./errors.ts"
import { trimSlash } from "./endpoint.ts"

export interface Patience {
  /** No headers for this long: check that anything listens at all. Unset = don't check */
  connectMs?: number
  /** Until the first real chunk; progress reports start it anew */
  firstMs: number
  /** Without a single byte after that */
  idleMs: number
  /**
   * A keep-alive proves that a hosted service is still at it. A local server sends them from
   * another thread, so before the first chunk they say nothing about the model.
   */
  keepAliveCounts: boolean
}

const MINUTE = 60_000
export const HOSTED_PATIENCE: Patience = { firstMs: 5 * MINUTE, idleMs: 5 * MINUTE, keepAliveCounts: true }
/** idleMs covers servers that hold back a long tool call until it is complete */
export const LOCAL_PATIENCE: Patience = { connectMs: 5_000, firstMs: 15 * MINUTE, idleMs: 5 * MINUTE, keepAliveCounts: false }
/** Sends every token, and a keep-alive every 30 s */
export const LLAMA_CPP_PATIENCE: Patience = { ...LOCAL_PATIENCE, idleMs: 2 * MINUTE }

type FetchInput = Parameters<typeof fetch>[0]

export async function patientFetch(input: FetchInput, init: RequestInit | undefined, patience: Patience): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input)
  const stop = new AbortController()
  const outside = init?.signal
  let timer: ReturnType<typeof setTimeout> | undefined
  let check: ReturnType<typeof setTimeout> | undefined
  let started = false

  const wait = () => {
    clearTimeout(timer)
    const ms = started ? patience.idleMs : patience.firstMs
    timer = setTimeout(() => stop.abort(new StalledError(url, ms, started)), ms)
  }
  const done = () => { clearTimeout(timer); clearTimeout(check) }

  wait()
  if (patience.connectMs !== undefined && !proxied()) {
    check = setTimeout(() => void listens(url).then((yes) => { if (!yes) stop.abort(new EndpointUnreachableError(url)) }), patience.connectMs)
  }
  let response: Response
  try {
    response = await globalThis.fetch(input, {
      ...init,
      signal: outside ? AbortSignal.any([outside, stop.signal]) : stop.signal,
      // Bun's own limit; ours replaces it
      timeout: false,
    } as RequestInit)
  } catch (error) {
    done()
    throw stop.signal.aborted && !outside?.aborted ? stop.signal.reason : error
  }
  clearTimeout(check)
  if (!response.body) { done(); return response }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done: ended, value } = await reader.read()
        if (ended) { done(); controller.close(); return }
        if (started || patience.keepAliveCounts) wait()
        else if (decoder.decode(value, { stream: true }).includes("data:")) {
          // Reading reports are chunks too, but the first word is still to come
          started = !new TextDecoder().decode(value).includes("prompt_progress")
          wait()
        }
        controller.enqueue(value)
      } catch (error) {
        done()
        controller.error(stop.signal.aborted && !outside?.aborted ? stop.signal.reason : error)
      }
    },
    cancel(reason) { done(); return reader.cancel(reason) },
  })
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

/** Through a proxy a direct connection proves nothing */
function proxied(): boolean {
  return ["http_proxy", "https_proxy", "all_proxy"].some((name) => process.env[name] || process.env[name.toUpperCase()])
}

/** Whether something accepts connections there. A machine that is off or firewalled just never answers */
async function listens(url: string): Promise<boolean> {
  const { hostname, port, protocol } = new URL(trimSlash(url))
  const late = Promise.withResolvers<false>()
  const timer = setTimeout(() => late.resolve(false), 5_000)
  const socket = Bun.connect({
    hostname: hostname.replace(/^\[|\]$/g, ""),
    port: port ? Number(port) : protocol === "https:" ? 443 : 80,
    socket: { data() {} },
  })
  try {
    return await Promise.race([socket.then((one) => { one.end(); return true }, () => false), late.promise])
  } finally {
    clearTimeout(timer)
  }
}
