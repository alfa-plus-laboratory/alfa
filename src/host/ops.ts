/**
 * `alfa host <op>`: what a host program needs to know or change outside a session. JSON on
 * stdin, one line of JSON on stdout, then the end. alfa answers for its own files, so no
 * host has to read a database or a configuration whose shape may change.
 *
 * ★ A key goes in and never comes out: not in an answer, not in an error, not on stderr.
 *   Whether one is stored is all a caller learns.
 */
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { loadAuth, removeCredential, setCredential } from "../config/auth.ts"
import { loadConfig, saveConfig, type Config, type ModelConfig, type ModelLimit, type ProviderConfig, type ProviderType } from "../config/config.ts"
import { MIN_CONTEXT } from "../agent/limits.ts"
import { setReader } from "../env/reader.ts"
import { uiText } from "../i18n/index.ts"
import { DiscoverError, discoverEndpoint, type DiscoveredEndpoint } from "../llm/discover.ts"
import { isLocalEndpoint } from "../llm/endpoint.ts"
import { parseModelRef } from "../llm/registry.ts"
import { buildRegistry, defaultModelSpec, resolveProviders, type ResolvedProvider } from "../llm/setup.ts"
import { CheckpointStore } from "../session/checkpoint-store.ts"
import { TokensSchema, type AssistantMessage } from "../session/schema.ts"
import { Store, type SessionRow } from "../session/store.ts"
import { redact, registerSecret } from "../util/redact.ts"
import { dataDir } from "../util/xdg.ts"
import { agentTaskID, sessionUUID, wireUsage } from "./stream-json.ts"
import { agentCalls, agentPages, databasePath, readImage, readPage, transcriptPath } from "./transcript.ts"

/** Raised only when an old host could no longer work with the answers */
const PROTOCOL = 1
const TYPES: readonly ProviderType[] = ["openai-chat", "openai-responses", "anthropic"]
const DEFAULT_OUTPUT = 8_192
const PROBE_LOOK_MS = 2_000
/** Characters of base64. More than this and hosts refuse the answer */
const MAX_IMAGE = 11 * 1024 * 1024

type Args = Record<string, unknown>
const asArgs = (value: unknown): Args => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Args : {}

/** Its message starts with a code the host has words for */
class OpError extends Error {
  constructor(code: string, detail = "") {
    super(detail ? `${code}: ${detail}` : code)
    this.name = "OpError"
  }
}

type Op = (args: Args, version: string) => unknown

/** A code the host has words for, and what is behind it */
const said = (error: unknown): string =>
  error instanceof DiscoverError ? `${error.code}: ${error.message}` : error instanceof OpError ? error.message : `failed: ${error instanceof Error ? error.message : String(error)}`

const OPS: Record<string, Op> = {
  probe: (_args, version) => probe(version),
  discover, configure,
  list_sessions: listSessions, read_transcript: readTranscript, transcript_image: transcriptImage, delete_session: deleteSession, rename_session: renameSession, usage_scan: usageScan,
}

/** @returns the exit code */
export async function hostCommand(argv: readonly string[], version: string): Promise<number> {
  const [name, ...rest] = argv, op = name === undefined ? undefined : OPS[name]
  if (!op || rest.length > 0) {
    process.stderr.write(`Usage: alfa host <${Object.keys(OPS).join("|")}>   (arguments as JSON on stdin)\n`)
    return 2
  }
  setReader("program")
  let answer: { ok: true; data: unknown } | { ok: false; error: string }
  try {
    answer = { ok: true, data: await op(await readArgs(), version) }
  } catch (error) {
    answer = { ok: false, error: redact(said(error)) }
  }
  await new Promise<void>((resolve) => process.stdout.write(`${JSON.stringify(answer)}\n`, () => resolve()))
  return answer.ok ? 0 : 1
}

async function readArgs(): Promise<Args> {
  if (process.stdin.isTTY) return {}
  const text = (await new Response(Bun.stdin.stream()).text()).trim()
  if (text === "") return {}
  try {
    const args = asArgs(JSON.parse(text))
    // Before anything can fail with it in hand
    for (const holder of [args, asArgs(args["provider"])]) if (typeof holder["api_key"] === "string") registerSecret(holder["api_key"])
    return args
  } catch {
    throw new OpError("bad_args", "stdin is not JSON")
  }
}

// ─────────────────────────────────────────────── The model

async function probe(version: string): Promise<unknown> {
  const base = {
    installed: true, version, path: process.execPath, home: dataDir(), protocol: PROTOCOL,
    configured: false, provider: "", provider_type: "", base_url: "", key_set: false, model: "", models: [] as string[],
    context: null as number | null, context_source: null as string | null, vision: null as boolean | null, error: "",
  }
  let config: Config, auth
  try {
    config = loadConfig()
    auth = loadAuth()
  } catch (error) {
    return { ...base, error: `config_unparseable: ${redact((error as Error).message)}` }
  }
  const registry = buildRegistry({ config, auth }), spec = defaultModelSpec({ config, auth })
  if (!spec) return { ...base, models: registry.catalog() }
  const { providerID, modelID } = parseModelRef(spec)
  const provider = resolveProviders({ config, auth }).find((one) => one.id === providerID)
  const known = { ...base, model: spec, models: [...new Set([spec, ...registry.catalog()])], provider: providerID, provider_type: provider?.type ?? "", base_url: withoutSecrets(provider?.baseURL ?? ""), key_set: provider?.apiKey !== undefined }
  let info
  try {
    info = registry.resolve(spec).info
  } catch (error) {
    return { ...known, error: redact((error as Error).message) }
  }
  const result = { ...known, configured: true, context: info.limit.context, context_source: info.limitSource ?? "default", vision: info.images ?? null }
  if (!provider?.baseURL || !isLocalEndpoint(provider)) return result
  // The server knows better what it runs with than a number somebody typed. It may be off
  // now, and that is no reason to call alfa unconfigured
  try {
    const { models } = await discoverEndpoint({ ...serverOf(provider), timeoutMs: PROBE_LOOK_MS })
    const model = models.find((one) => one.id === modelID)
    if (model?.context && !(result.context_source === "config" && result.context <= model.context)) Object.assign(result, { context: model.context, context_source: "server" })
    if (model?.vision !== null && model?.vision !== undefined && provider.models?.[modelID]?.images === undefined) result.vision = model.vision
    if (!model && models.length > 0) result.error = `model_not_found: ${modelID}`
  } catch (error) {
    result.error = redact(said(error))
  }
  return result
}

const serverOf = (provider: ResolvedProvider) => ({
  type: provider.type, baseURL: provider.baseURL!, apiKey: provider.noKey ? "" : provider.apiKey ?? "",
  ...(provider.keyHeader ? { keyHeader: provider.keyHeader } : {}), ...(provider.local !== undefined ? { local: provider.local } : {}),
})

/** An address may carry a password or a token of its own */
function withoutSecrets(address: string): string {
  const url = URL.parse(address)
  if (!url) return ""
  url.username = url.password = url.search = url.hash = ""
  return url.href.replace(/\/$/, "")
}

function providerArgs(raw: Args): { type: ProviderType; baseURL: string; key: string } {
  const type = raw["type"] ?? "openai-chat", base = typeof raw["base_url"] === "string" ? raw["base_url"].trim().replace(/\/+$/, "") : ""
  if (!TYPES.includes(type as ProviderType)) throw new OpError("bad_provider", `unknown type "${String(type)}", use one of ${TYPES.join(", ")}`)
  const url = URL.parse(base)
  if (!url || !["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new OpError("bad_base_url", "an http address without a password or a query is needed")
  }
  const key = typeof raw["api_key"] === "string" ? raw["api_key"].trim() : ""
  if (/[^\x21-\x7e]/.test(key)) throw new OpError("bad_key", "it has characters no key has")
  return { type: type as ProviderType, baseURL: base, key }
}

/** Never with a stored key: the address is from outside, and it would be sent there */
async function discover(args: Args): Promise<unknown> {
  const { type, baseURL, key } = providerArgs(args)
  const found = await discoverEndpoint({ type, baseURL, apiKey: key })
  return { base_url: found.baseURL, server: found.server, models: found.models, latency_ms: found.latencyMs }
}

async function configure(args: Args): Promise<unknown> {
  const raw = asArgs(args["provider"]), { type, baseURL: typed, key } = providerArgs(raw)
  const id = String(raw["id"] ?? ""), model = typeof args["model"] === "string" ? args["model"].trim() : ""
  if (!/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(id)) throw new OpError("bad_provider", "id is missing or not a plain name")
  if (model === "") throw new OpError("need_model")
  if (!/^[A-Za-z0-9._[\]:/@+][A-Za-z0-9._\-[\]:/@+]{0,199}$/.test(model)) throw new OpError("bad_model", "it has characters no model name has")
  const number = (name: string): number | undefined => {
    const value = args[name]
    if (value === undefined || value === null) return undefined
    if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new OpError("bad_context", `${name} must be a positive number`)
    return value as number
  }
  const context = number("context"), output = number("max_output")
  if (context !== undefined && context < MIN_CONTEXT) throw new OpError("bad_context", `at least ${MIN_CONTEXT} tokens are needed`)
  if (context !== undefined && output !== undefined && output >= context) throw new OpError("bad_context", "the answer can't be as long as the window")

  let config: Config, auth
  try {
    config = loadConfig()
    auth = loadAuth()
  } catch (error) {
    throw new OpError("config_unparseable", (error as Error).message)
  }
  const before = config.providers?.[id]
  const sameAddress = before !== undefined && trimmed(before.baseURL ?? "") === trimmed(typed)
  const keep = key === "" && raw["no_key"] !== true && sameAddress
  const useKey = key || (keep ? auth[id]?.apiKey ?? "" : "")

  // Asked before anything is written: the answer decides which address and window to store
  let server: DiscoveredEndpoint | undefined, warning: string | null = null, failure: DiscoverError | undefined
  try {
    server = await discoverEndpoint({ type, baseURL: typed, apiKey: useKey, ...(raw["local"] === true ? { local: true } : {}), ...(sameAddress && before?.keyHeader ? { keyHeader: before.keyHeader } : {}), timeoutMs: 5_000 })
  } catch (error) {
    // It may be switched off right now. What was typed is stored, and the caller is told
    warning = said(error)
    if (error instanceof DiscoverError) failure = error
  }
  const served = server?.models.find((one) => one.id === model)
  if (server && !served && server.models.length > 0) warning = `model_not_found: ${model}`
  if (context === undefined && !served?.context && type !== "anthropic") {
    // A wrong key or address isn't mended by a number. A server without a list of models may be fine
    if (failure && failure.code !== "not_openai") throw failure
    throw new OpError("need_context", "the server doesn't say how large the window is")
  }
  if (context === undefined && served?.context && served.context < MIN_CONTEXT) throw new OpError("bad_context", `the server runs with ${served.context} tokens, and at least ${MIN_CONTEXT} are needed`)
  const excess = context !== undefined && !!served?.context && context > served.context
  if (excess) warning = `window: ${uiText(`the server runs with ${served.context} tokens, so that is what counts`, `服务器实际只有 ${served.context} tokens，以此为准`, `サーバーは ${served.context} トークンで動いているため、その値を使います`)}`

  // ★ alfa asks a server of the user's own at every start. What it says today, written down,
  //   would look like the user's choice, and hold when the server is started with a larger
  //   window or with its vision part. A number above the server's is no choice either
  const asked = (context === undefined || excess) && isLocalEndpoint({ type, baseURL: typed, ...(useKey ? {} : { noKey: true }), ...(raw["local"] === true ? { local: true } : {}) })
  const room = Math.min(context ?? Infinity, served?.context ?? Infinity)
  const limit: ModelLimit = asked || room === Infinity ? {} : { context: room, output: DEFAULT_OUTPUT }
  if (output !== undefined) limit.output = output
  if (limit.output !== undefined) limit.output = Math.min(limit.output, Math.floor(room / 2))
  const { limit: _limit, images: _images, disabled: _disabled, ...modelBefore } = (sameAddress ? before?.models?.[model] : undefined) ?? {}
  const entry: ModelConfig = {
    ...modelBefore,
    ...(limit.output !== undefined ? { limit } : {}),
    ...(typeof args["vision"] === "boolean" ? { images: args["vision"] } : {}),
  }
  const { noKey: _noKey, disabled: _off, models: listed, local: _local, ...kept } = (sameAddress && before ? before : {}) as Partial<ProviderConfig>
  const provider: ProviderConfig = {
    ...kept, type, baseURL: server?.baseURL ?? typed,
    ...(useKey ? {} : { noKey: true }), ...(raw["local"] === true ? { local: true } : {}),
    models: { ...(sameAddress ? listed : {}), [model]: entry },
  }
  const next: Config = { ...config, model: `${id}/${model}`, providers: { ...config.providers, [id]: provider } }
  // The key first: a provider without its key fails with every message, a spare key harms nobody
  if (key) setCredential(id, { apiKey: key })
  else if (!keep) removeCredential(id)
  saveConfig(next)
  return { provider: id, model: `${id}/${model}`, models: buildRegistry({ config: next, auth: loadAuth() }).catalog(), key_set: useKey !== "", warning }
}

const trimmed = (address: string): string => address.replace(/\/+$/, "").replace(/\/v\d+$/, "")

// ─────────────────────────────────────────────── Sessions

/** No database = no session yet, and asking is no reason to make one */
function withStore<T>(empty: T, use: (store: Store) => T): T {
  if (!existsSync(databasePath())) return empty
  const store = new Store()
  try { return use(store) } finally { store.close() }
}

/** A session by its id or by the UUID hosts know an old one by */
export function findSession(store: Store, id: string): string | undefined {
  if (store.getSession(id)) return id
  const wanted = id.toLowerCase()
  return store.sessionRows().find((row) => sessionUUID(row.id) === wanted)?.id
}

/** For `--resume <id>`, before anything else is set up */
export const storedSession = (id: string): string | undefined => withStore(undefined, (store) => findSession(store, id))

const oneLine = (text: string, max: number): string => {
  const flat = text.replaceAll(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function titleOf(row: SessionRow, first: string): { title: string; title_source: string } {
  if (row.titleSource === "custom") return { title: oneLine(row.title, 160), title_source: "custom" }
  // Titles from before their source was noted: the model's own unless it is what was typed
  const typed = first.replaceAll(/\s+/g, " ").trim()
  const own = row.title !== "" && (row.titleSource === "ai" || !typed.startsWith(row.title.replace(/…$/, "").trim()))
  return own ? { title: oneLine(row.title, 160), title_source: "ai" } : { title: oneLine(typed || row.title, 160), title_source: "prompt" }
}

function listSessions(args: Args): unknown {
  const limit = Math.min(500, Math.max(1, Number(args["limit"]) || 200))
  const include = new Set((Array.isArray(args["include"]) ? args["include"] : []).map((id) => String(id).toLowerCase()))
  return withStore([], (store) => {
    const out: unknown[] = []
    let count = 0
    for (const row of store.sessionRows()) {
      if (row.parentID !== null) continue
      const id = sessionUUID(row.id), wanted = include.has(id) || include.has(row.id)
      if (count >= limit && !wanted) continue
      const { messages, first, last, bytes } = store.sessionDigest(row.id)
      if (messages === 0 && !wanted) continue
      count++
      out.push({
        session_id: id, path: transcriptPath(row.id), cwd: row.directory, entrypoint: row.origin === "host" ? "host" : "cli",
        ...titleOf(row, first), last_prompt: oneLine(last, 200), mtime: Math.floor(row.timeUpdated / 1_000), size: bytes,
      })
    }
    return out
  })
}

/** Whether a model's reported input has the cached part in it, for models that may be gone */
function cacheAccounting(): (message: Pick<AssistantMessage, "providerID" | "modelID">) => boolean {
  let types: Map<string, ProviderType>
  try {
    types = new Map(resolveProviders({ config: loadConfig(), auth: {}, includeDisabled: true }).map((one) => [one.id, one.type]))
  } catch {
    types = new Map()
  }
  return ({ providerID, modelID }) => (types.get(providerID) ?? (/claude/i.test(modelID) ? "anthropic" : "openai-chat")) !== "anthropic"
}

function readTranscript(args: Args): unknown {
  const path = String(args["path"] ?? ""), at = path.lastIndexOf("#")
  if (at < 0 || path.slice(0, at) !== databasePath()) throw new OpError("bad_path", "not a session of this alfa")
  return withStore(undefined, (store) => {
    const id = findSession(store, path.slice(at + 1)), row = store.sessionRows().find((one) => one.id === id)
    if (id === undefined || !row) throw new OpError("not_found", "no such session")
    const before = Number(args["before"]), maxBytes = Number(args["max_bytes"])
    const options = { cwd: row.directory, cacheInInput: cacheAccounting() }
    const call = row.parentID === null ? undefined : agentCalls(store, row.parentID).find((one) => one.sessionID === id)
    const agent = row.parentID === null ? undefined : { parent_tool_use_id: call?.call ?? "", agent_id: agentTaskID(id) }
    const page = readPage(store, id, {
      ...options, ...(agent ? { agent } : {}),
      // There is nothing in front of the first message: 0 is how a host asks for the newest page
      ...(before > 0 ? { before } : {}), ...(maxBytes > 0 ? { maxBytes } : {}),
    })
    return { ...page, ...agent, ...(args["subagents"] === true && !agent ? { subagents: agentPages(store, id, page, options) } : {}) }
  }) ?? (() => { throw new OpError("not_found", "no such session") })()
}

/** The fields of a `ref` in, one image out */
function transcriptImage(args: Args): unknown {
  const image = withStore(undefined, (store) => {
    const id = findSession(store, String(args["session_id"] ?? "")), row = store.sessionRows().find((one) => one.id === id)
    return id === undefined || !row ? undefined : readImage(store, id, String(args["uuid"] ?? ""), Number(args["k"]), { cwd: row.directory, cacheInInput: cacheAccounting() })
  })
  if (!image) throw new OpError("not_found", "no such image")
  return image.b64.length > MAX_IMAGE ? { kind: "too_large" } : { kind: "image", ...image }
}

function deleteSession(args: Args): unknown {
  return withStore({ removed: [] as string[] }, (store) => {
    const id = findSession(store, String(args["session_id"] ?? ""))
    if (id === undefined) return { removed: [] }
    // The same claim a session makes when it opens, so none can open under our hands
    const holder = store.claim(process.pid, id, homedir(), { reachable: false })
    if (holder) throw new OpError("in_use", `process ${holder.pid} has it open`)
    try {
      const removed = [id, ...store.childSessions(id)]
      store.deleteSessions(removed)
      new CheckpointStore().forget(removed)
      return { removed: removed.map(transcriptPath) }
    } finally {
      store.withdraw(process.pid)
    }
  })
}

function renameSession(args: Args): unknown {
  const title = String(args["title"] ?? "").replaceAll(/\s+/g, " ").trim().slice(0, 200)
  if (title === "") throw new OpError("bad_args", "a title is needed")
  return withStore(undefined, (store) => {
    const id = findSession(store, String(args["session_id"] ?? ""))
    if (id === undefined) throw new OpError("not_found", "no such session")
    store.renameSession(id, title)
    return { title }
  }) ?? (() => { throw new OpError("not_found", "no such session") })()
}

// ─────────────────────────────────────────────── Usage

const HOUR = 3_600_000
const ROWS_AT_ONCE = 5_000

function usageScan(args: Args): unknown {
  const until = Date.now() + (Number(args["budget_ms"]) || 20_000)
  const empty = { scanned_at: Date.now(), files: 0, bytes: 0, read_bytes: 0, pending_bytes: 0, oldest: 0, models: [] as string[], sessions: [] as unknown[] }
  return withStore(empty, (store) => {
    const rows = store.sessionRows(), byID = new Map(rows.map((row) => [row.id, row])), cached = cacheAccounting()
    const models = new Map<string, number>()
    const sessions = new Map<string, { row: SessionRow; last: number; hours: Map<string, number[]> }>()
    // A copy of a session has its requests too, with their times. They were paid for once
    const seen = new Set<string>()
    let after = 0, read = 0, oldest = Infinity, complete = false
    while (Date.now() < until) {
      const batch = store.usageRows(after, ROWS_AT_ONCE)
      if (batch.length === 0) {
        complete = true
        break
      }
      after = batch.at(-1)!.row
      for (const one of batch) {
        read += one.data.length
        const same = `${one.at} ${one.providerID}/${one.modelID} ${one.data.slice(one.data.indexOf('"tokens"'))}`
        if (seen.has(same)) continue
        seen.add(same)
        const row = byID.get(one.sessionID), owner = row?.parentID ? byID.get(row.parentID) ?? row : row
        const tokens = TokensSchema.safeParse((JSON.parse(one.data) as { tokens?: unknown }).tokens)
        if (!owner || !tokens.success) continue
        const name = `${one.providerID}/${one.modelID}`, usage = wireUsage(tokens.data, cached(one))
        if (!models.has(name)) models.set(name, models.size)
        const session = sessions.get(owner.id) ?? { row: owner, last: 0, hours: new Map() }
        sessions.set(owner.id, session)
        session.last = Math.max(session.last, one.at)
        oldest = Math.min(oldest, one.at)
        const hour = Math.floor(one.at / HOUR), key = `${hour} ${models.get(name)}`
        const sum = session.hours.get(key) ?? [hour, models.get(name)!, 0, 0, 0, 0, 0, 0]
        session.hours.set(key, sum)
        sum[2]! += usage.input_tokens
        sum[3]! += usage.output_tokens
        sum[4]! += usage.cache_read_input_tokens
        sum[5]! += usage.cache_creation_input_tokens
      }
    }
    return {
      ...empty, files: sessions.size, bytes: read, read_bytes: read, pending_bytes: complete ? 0 : 1, oldest: Number.isFinite(oldest) ? Math.floor(oldest / 1_000) : 0,
      models: [...models.keys()],
      sessions: [...sessions.values()].map(({ row, last, hours }) => ({
        session_id: sessionUUID(row.id), ...titleOf(row, row.title === "" || row.titleSource === "" ? store.sessionDigest(row.id).first : ""), cwd: row.directory,
        entrypoint: row.origin === "host" ? "host" : "cli", last: Math.floor(last / 1_000), rows: [...hours.values()],
      })),
    }
  })
}
