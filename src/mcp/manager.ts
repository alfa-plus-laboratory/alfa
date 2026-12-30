/**
 * Manager of every MCP server in a session: who connected, who didn't, where tools come
 * from, and who's responsible for killing what on exit.
 *
 * ── One principle throughout: a server's problem must cost only "a few fewer tools" ──
 * Not a slower startup, not a screenful of errors, and certainly not failing to start. MCP
 * servers are programs someone else wrote, specified by the user's config file — a
 * misspelled command, a missing dependency, failing to reach its own backend: all
 * routine. So connecting always runs in the background, failures are recorded as-is for
 * `/mcp` to show, and the main flow doesn't wait a single step.
 *
 * ── A server that died keeps its tools ──
 * Taking them away would change the start of the prompt, and nothing would ever call the
 * server again. So they stay, the state says what happened, and the next call starts the
 * server anew: at once the first time, then after 1, 2, 4 … seconds, until a call comes back.
 *
 * ★ A call is repeated on the new connection only when it certainly never arrived. When the
 *   server died over it, nobody knows whether the mail went out, and the model is told so.
 */
import { pickTools, toToolDefs, type ToolCaller } from "./tools.ts"
import { McpClient, RpcError } from "./client.ts"
import { ConnectionLostError, RpcTimeoutError } from "./protocol.ts"
import { openTransport, type Transport } from "./transport.ts"
import type { McpServerEntry } from "./config.ts"
import { atPrompt } from "../env/reader.ts"
import type { ToolDef } from "../tool/types.ts"
import { logger } from "../util/log.ts"
import { redact } from "../util/redact.ts"

const log = logger("mcp")

/**
 * Permission key for the grant "this server from the project may be started".
 *
 * It borrows the ready-made persistence behind "以后不再问" (the "always" / don't-ask-again
 * choice; per workspace, stores allows only) — which answers exactly the same kind of
 * question: for this repo on this machine, what has the user nodded to. A separate store
 * would just add one more source of truth to maintain on its own. Kept apart from the
 * tool-call permission (`mcp`): one governs "may this process be started", the other
 * "may this be done".
 */
export const MCP_SERVER_PERMISSION = "mcp-server"

/**
 * What an approval is stored under: the name and the command it was given for.
 *
 * ⚠ The name alone used to be enough, so whoever could change `.alfa/mcp.json` afterwards,
 *   by a commit for instance, could have any command started. Approvals from before don't
 *   match, and each server is asked about once more.
 */
export function serverApproval(entry: McpServerEntry): string {
  return `${entry.name}@${entry.fingerprint ?? "unknown"}`
}

/** Between two attempts to start a server that keeps failing */
const FIRST_DELAY_MS = 1_000
const MAX_DELAY_MS = 60_000
/** A call waits this long for the next attempt. If it is further off, it fails and says when */
const PATIENCE_MS = 5_000
/** A server that let a call time out has to answer this fast before it gets another */
const PING_TIMEOUT_MS = 5_000

export type McpState =
  /** Config says enabled: false */
  | "off"
  /** From the project, not yet approved by the user. **No process has been started** */
  | "needs-approval"
  | "connecting"
  | "ready"
  /** Not running. With `tools` above 0 it was, and the next call tries again */
  | "failed"

export interface McpStatus {
  name: string
  origin: McpServerEntry["origin"]
  source: string
  state: McpState
  /** How many tools the model is offered */
  tools: number
  /** Names in `tools.include` that the server doesn't have */
  unknownTools?: string[]
  /** What the definition starts or calls, as written: variables by name, no header values */
  shown?: string
  /** Why, when failed */
  why?: string
  /** The server's self-reported name and version */
  server?: { name?: string; version?: string }
}

export interface ManagerDeps {
  root: string
  entries: McpServerEntry[]
  /**
   * Whether the user has approved this server from the project.
   *
   * ★ Only asked for project-origin ones. The global config is something the user wrote in
   *   their own home directory; asking again would treat "a decision they made themselves"
   *   as "someone else's input".
   */
  isTrusted(entry: McpServerEntry): boolean
  /** Swaps out the transport, for tests */
  open?(entry: McpServerEntry, root: string): Transport
  /**
   * Put around every tool: the cap on what one result may take from the window. Without it a
   * tool cuts its own output, and what is cut is gone.
   */
  wrap?(tool: ToolDef<any>): ToolDef<any>
  /** Some server's state changed (connected / died). The UI redraws on this */
  onChange?(): void
}

interface Slot {
  entry: McpServerEntry
  state: McpState
  why?: string
  client?: McpClient
  tools: ToolDef<any>[]
  unknownTools: string[]
  /** One attempt for everybody who needs the server now */
  connecting?: Promise<void>
  /** Attempts and calls lost in a row, and when the next attempt may be made */
  failures: number
  retryAt: number
  /** A call timed out, and nothing has come from it since */
  suspect: boolean
  /** Calls under way */
  active: number
}

export class McpManager {
  private readonly deps: ManagerDeps
  private readonly slots = new Map<string, Slot>()
  /** One shared table of taken tool names — two servers each having a `search` is common */
  private readonly taken = new Set<string>()
  private closed = false

  constructor(deps: ManagerDeps) {
    this.deps = deps
    for (const entry of deps.entries) {
      this.slots.set(entry.name, {
        entry,
        state:
          entry.enabled === false
            ? "off"
            : entry.origin === "project" && !deps.isTrusted(entry)
              ? "needs-approval"
              : "connecting",
        tools: [], unknownTools: [], failures: 0, retryAt: 0, suspect: false, active: 0,
      })
    }
  }

  /**
   * Start connecting. **Returns immediately** — each server connects on its own, so a slow
   * one holds up neither the others nor, above all, the user typing their first message.
   */
  start(): void {
    for (const slot of this.slots.values()) {
      if (slot.state === "connecting") void this.connect(slot)
    }
  }

  /**
   * Until every server is up or has failed, at most this long. For the moment before the
   * first request: a server that joins later changes the tool list, and with it the start of
   * the prompt, and a run with a single question would never see its tools.
   */
  async settled(timeoutMs: number): Promise<void> {
    const waiting = [...this.slots.values()].flatMap((slot) => slot.connecting ?? [])
    if (waiting.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([Promise.all(waiting), new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs) })])
    clearTimeout(timer)
  }

  /** Tools the model is offered. A server that never connected has none, not erroring ones */
  tools(): ToolDef<any>[] {
    const all: ToolDef<any>[] = []
    for (const slot of this.slots.values()) all.push(...slot.tools)
    return all
  }

  statuses(): McpStatus[] {
    return [...this.slots.values()]
      .map((slot) => ({
        name: slot.entry.name,
        origin: slot.entry.origin,
        source: slot.entry.source,
        state: slot.state,
        tools: slot.tools.length,
        ...(slot.unknownTools.length > 0 ? { unknownTools: slot.unknownTools } : {}),
        ...(slot.entry.shown ? { shown: slot.entry.shown } : {}),
        ...(slot.why ? { why: slot.why } : {}),
        ...(slot.client ? { server: slot.client.serverInfo } : {}),
      }))
      .toSorted((a, b) => a.name.localeCompare(b.name))
  }

  /** Any waiting for the user's approval. The startup banner mentions them based on this */
  pending(): McpStatus[] {
    return this.statuses().filter((one) => one.state === "needs-approval")
  }

  /**
   * The user approved: connect now.
   *
   * Persisting is the caller's job (`src/mcp` shouldn't know which file grants are stored
   * in) — this only handles "from this moment on, it may connect".
   */
  approve(name: string): boolean {
    const slot = this.slots.get(name)
    if (!slot || slot.state !== "needs-approval") return false
    slot.state = "connecting"
    void this.connect(slot)
    return true
  }

  /**
   * Ask every server that counts as ready whether it still answers. For the moment somebody
   * looks at the list: one that hangs shows nothing by itself, and an HTTP server that is gone
   * is only noticed when it is called.
   */
  async check(timeoutMs = 3_000): Promise<McpStatus[]> {
    await Promise.all([...this.slots.values()].map(async (slot) => {
      // At work: a simple server doesn't answer anything else until it is done
      if (slot.state !== "ready" || !slot.client || slot.active > 0) return
      const client = slot.client
      if (!(await client.ping(timeoutMs)) && slot.active === 0) this.lost(slot, client, client.closed ?? "it does not answer")
    }))
    return this.statuses()
  }

  /** Start it again and ask for its tools anew. False = no such server, or it may not run */
  async reconnect(name: string): Promise<boolean> {
    const slot = this.slots.get(name)
    if (!slot || slot.state === "needs-approval" || slot.state === "off") return false
    await slot.connecting
    await this.disconnect(slot)
    slot.failures = 0
    slot.retryAt = 0
    await this.connect(slot)
    return slot.state === "ready"
  }

  /** Switch a server off or on for this session. False = no such server, or it needs approval first */
  async setEnabled(name: string, enabled: boolean): Promise<boolean> {
    const slot = this.slots.get(name)
    if (!slot || slot.state === "needs-approval") return false
    if (enabled === (slot.state !== "off")) return true
    await slot.connecting
    if (enabled) {
      // The definition may be off in the config, and then nobody has asked about it yet
      if (slot.entry.origin === "project" && !this.deps.isTrusted(slot.entry)) {
        slot.state = "needs-approval"
        this.deps.onChange?.()
        return false
      }
      await this.connect(slot)
    } else {
      await this.disconnect(slot)
      slot.state = "off"
      slot.why = undefined
      this.deps.onChange?.()
    }
    return true
  }

  /**
   * Wrap up: kill every child process along with its descendants. **Must be awaited** —
   * otherwise shutdown can leave orphaned processes running.
   */
  async close(): Promise<void> {
    this.closed = true
    await Promise.all([...this.slots.values()].map((slot) => this.disconnect(slot)))
  }

  // ───────────────────────────────────────────── one server

  private connect(slot: Slot): Promise<void> {
    return (slot.connecting ??= this.open(slot).finally(() => {
      slot.connecting = undefined
      this.deps.onChange?.()
    }))
  }

  /** Never throws: what went wrong is in the slot */
  private async open(slot: Slot): Promise<void> {
    const { entry } = slot
    slot.state = "connecting"
    let client: McpClient | undefined
    try {
      client = new McpClient(entry.name, (this.deps.open ?? openTransport)(entry, this.deps.root))
      slot.client = client
      await client.initialize()
      // The tools of a server that comes back stay the ones the model has been told about
      if (slot.tools.length === 0) {
        const { offered, unknown } = pickTools(await client.listTools(), entry.tools)
        const tools = toToolDefs(entry.name, offered, this.caller(slot), this.taken, this.deps.wrap !== undefined)
        slot.tools = this.deps.wrap ? tools.map((tool) => this.deps.wrap!(tool)) : tools
        slot.unknownTools = unknown
      }
      if (client.closed) throw new Error(client.closed)
      if (this.closed) return void (await client.close())
      slot.state = "ready"
      slot.why = undefined
      slot.suspect = false
      const connected = client
      client.onClose((why) => this.lost(slot, connected, why))
      log.warn("connected", { server: entry.name, tools: slot.tools.length })
    } catch (error) {
      slot.state = "failed"
      slot.why = this.reason(slot, (error as Error).message, client)
      this.backOff(slot)
      try {
        await client?.close()
      } catch {
        // It never even connected; failing to clean up after it doesn't matter
      }
      log.warn("connect failed", { server: entry.name, why: slot.why })
    }
  }

  /** What's reported must **say where to go fix it next** — all the user has is "it didn't show up" */
  private reason(slot: Slot, why: string, client: McpClient | undefined): string {
    const words = client?.lastWords()
    return redact(`${why}${words && !why.includes(words) ? `: ${words.slice(0, 200)}` : ""} (defined in ${slot.entry.source})`)
  }

  private lost(slot: Slot, client: McpClient, why: string): void {
    if (slot.client !== client || slot.state !== "ready" || this.closed) return
    slot.state = "failed"
    slot.why = this.reason(slot, why, client)
    log.warn("connection lost", { server: slot.entry.name, why: slot.why })
    void client.close().catch(() => {})
    this.deps.onChange?.()
  }

  private async disconnect(slot: Slot): Promise<void> {
    const { client } = slot
    // First of all, so that its end isn't taken for a loss
    slot.client = undefined
    for (const tool of slot.tools) this.taken.delete(tool.id)
    slot.tools = []
    try {
      await client?.close()
    } catch (error) {
      log.warn("close failed", { server: slot.entry.name, why: (error as Error).message })
    }
  }

  private backOff(slot: Slot): void {
    slot.retryAt = Date.now() + Math.min(FIRST_DELAY_MS * 2 ** slot.failures++, MAX_DELAY_MS)
  }

  private caller(slot: Slot): ToolCaller {
    return { call: (name, args, options) => this.call(slot, name, args, options) }
  }

  private async call(slot: Slot, tool: string, args: unknown, options: Parameters<ToolCaller["call"]>[2]): ReturnType<ToolCaller["call"]> {
    const { entry } = slot
    for (let again = false; ; again = true) {
      const client = await this.running(slot, options.signal)
      slot.active++
      try {
        const result = await client.call(tool, args, { ...options, ...(entry.timeout ? { timeoutMs: entry.timeout * 1_000 } : {}) })
        slot.failures = 0
        slot.suspect = false
        return result
      } catch (error) {
        if (error instanceof RpcError) slot.failures = 0
        if (error instanceof RpcTimeoutError) {
          slot.suspect = true
          throw new Error(`${error.message}. The server was told to stop; it may have done part of the work.`)
        }
        if (!(error instanceof ConnectionLostError)) throw error
        this.lost(slot, client, error.message)
        if (!error.sent && !again) continue
        this.backOff(slot)
        throw new Error(error.sent
          ? `The connection to the MCP server "${entry.name}" was lost during this call (${error.message}). It is not known whether the call took effect: check before you repeat it. The next call connects again.`
          : `The MCP server "${entry.name}" cannot be reached: ${error.message}.`)
      } finally {
        slot.active--
      }
    }
  }

  /** The server's connection, started anew if it has to be. Throws a sentence for the model */
  private async running(slot: Slot, signal: AbortSignal | undefined): Promise<McpClient> {
    const { entry } = slot
    if (slot.connecting) await unlessAborted(slot.connecting, signal)
    if (slot.state === "ready" && slot.client && slot.suspect && slot.active === 0) {
      const { client } = slot
      if (await client.ping(PING_TIMEOUT_MS)) slot.suspect = false
      else this.lost(slot, client, "it stopped answering")
    }
    if (slot.state === "ready" && slot.client) return slot.client
    if (this.closed || slot.state === "off" || slot.state === "needs-approval") throw new Error(`The MCP server "${entry.name}" is switched off.`)

    const wait = slot.retryAt - Date.now()
    if (wait > PATIENCE_MS) {
      throw new Error(`The MCP server "${entry.name}" is not running, after ${slot.failures} attempts. The next one is in ${Math.ceil(wait / 1_000)} s. Work without it, or tell the user${atPrompt(": /mcp shows why", "")}.`)
    }
    if (wait > 0) await unlessAborted(new Promise((resolve) => setTimeout(resolve, wait)), signal)
    await unlessAborted(this.connect(slot), signal)
    // connect() leaves its outcome in the slot, which the type checker can't see
    if ((slot.state as McpState) !== "ready" || !slot.client) throw new Error(`The MCP server "${entry.name}" could not be connected again.${atPrompt(" /mcp shows the user why.", "")}`)
    return slot.client
  }
}

function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new Error("Interrupted."))
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(new Error("Interrupted."))
    signal.addEventListener("abort", stop, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop))
  })
}
