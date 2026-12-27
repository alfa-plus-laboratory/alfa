/**
 * What answers at an address: which models, how large a window, can they see pictures.
 *
 * A form on somebody's screen shows this while they type, so a failure has to say which of
 * the few things it was. "Not reachable", "wrong key" and "that is a web page" are fixed in
 * three different places.
 */
import type { ProviderType } from "../config/config.ts"

export type ServerProblem = "unreachable" | "timeout" | "tls_error" | "not_openai" | "auth_failed"

export class ModelServerError extends Error {
  constructor(readonly code: ServerProblem, detail: string) {
    super(`${code}: ${detail}`)
    this.name = "ModelServerError"
  }
}

export interface ServedModel {
  id: string
  context: number | null
  vision: boolean | null
  efforts?: string[]
}

export interface ModelServer {
  /** The address that answered: as typed, or with /v1 behind it */
  baseURL: string
  server: string
  models: ServedModel[]
  latencyMs: number
}

export interface ServerInput {
  type: ProviderType
  baseURL: string
  apiKey?: string
  keyHeader?: string
  timeoutMs?: number
}

type Fields = Record<string, unknown>
const fields = (value: unknown): Fields => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : {}
const size = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined

/** Owners that say nothing about the server */
const NOBODY = new Set(["", "openai", "system", "organization", "organization_owner", "user", "library"])

export async function lookAtServer(input: ServerInput): Promise<ModelServer> {
  const typed = input.baseURL.trim().replace(/\/+$/, "")
  // People leave the version out. Behind a path of its own a gateway may really have none
  const addresses = /\/v\d+$/.test(typed) ? [typed] : URL.parse(typed)?.pathname === "/" ? [`${typed}/v1`, typed] : [typed, `${typed}/v1`]
  let first: ModelServerError | undefined
  for (const baseURL of addresses) {
    const started = performance.now()
    try {
      const listed = fields(await get(`${baseURL}/models`, input))["data"]
      if (!Array.isArray(listed)) throw new ModelServerError("not_openai", `${baseURL}/models has no list of models`)
      const latencyMs = Math.round(performance.now() - started)
      const entries = listed.map(fields).filter((one) => typeof one["id"] === "string" && one["id"] !== "")
      return { baseURL, latencyMs, ...await describe(baseURL, entries, input) }
    } catch (error) {
      const problem = error instanceof ModelServerError ? error : new ModelServerError("unreachable", "no answer")
      // Something is there but not this: the other spelling may be right. No answer at all
      // won't get better with a longer path
      if (problem.code !== "not_openai" && problem.code !== "auth_failed") throw problem
      first = first?.code === "auth_failed" ? first : problem
    }
  }
  throw first!
}

async function describe(baseURL: string, entries: Fields[], input: ServerInput): Promise<{ server: string; models: ServedModel[] }> {
  const owners = new Set(entries.map((one) => String(one["owned_by"] ?? "").toLowerCase()))
  const owner = owners.size === 1 ? [...owners][0]! : ""
  const models = entries.map((one): ServedModel => {
    const inputs = fields(one["architecture"])["input_modalities"], efforts = one["reasoning_efforts"]
    return {
      id: String(one["id"]),
      // Only what the endpoint serves. The window a model was trained with is no use here
      context: size(fields(one["meta"])["n_ctx"]) ?? size(one["max_model_len"]) ?? size(one["context_length"]) ?? size(one["context_window"]) ?? null,
      vision: typeof one["vision"] === "boolean" ? one["vision"] : Array.isArray(inputs) ? inputs.includes("image") : null,
      ...(Array.isArray(efforts) ? { efforts: efforts.filter((level): level is string => typeof level === "string") } : {}),
    }
  })
  if (input.type === "anthropic") return { server: "unknown", models }
  const root = baseURL.replace(/\/v\d+$/, ""), quick = { ...input, timeoutMs: 1_500 }
  const ask = (path: string, init?: RequestInit) => get(`${root}${path}`, quick, init).then(fields, () => undefined)
  if (owner === "llamacpp" || owner === "") {
    const props = await ask("/props"), settings = fields(props?.["default_generation_settings"])
    if (props && (typeof props["build_info"] === "string" || size(settings["n_ctx"]))) {
      const context = size(settings["n_ctx"]), vision = fields(props["modalities"])["vision"]
      const efforts = fields(props["chat_template_caps"])["reasoning_effort_levels"]
      const template = typeof props["chat_template"] === "string" ? props["chat_template"] : ""
      const levels = [
        ...(template.includes("enable_thinking") ? ["none"] : []),
        ...(Array.isArray(efforts) ? efforts.filter((level): level is string => typeof level === "string" && level !== "none") : []),
      ]
      // It serves one model; the properties are that model's
      const only = models.length === 1 ? models[0] : undefined
      if (only) {
        only.context = context ?? only.context
        if (typeof vision === "boolean") only.vision = vision
        if (template || Array.isArray(efforts)) only.efforts ??= levels
      }
      return { server: "llama.cpp", models }
    }
  }
  if (owner === "llamacpp") return { server: "llama.cpp", models }
  if (owner === "vllm") return { server: "vllm", models }
  const running = (owner === "library" || owner === "") ? await ask("/api/ps") : undefined
  if (Array.isArray(running?.["models"])) {
    const loaded = running["models"].map(fields)
    await Promise.all(models.slice(0, 40).map(async (model) => {
      const at = loaded.find((one) => one["name"] === model.id || one["model"] === model.id)
      model.context = size(at?.["context_length"]) ?? model.context
      const shown = await ask("/api/show", { method: "POST", body: JSON.stringify({ model: model.id }) })
      if (Array.isArray(shown?.["capabilities"])) model.vision = shown["capabilities"].includes("vision")
    }))
    return { server: "ollama", models }
  }
  return { server: !NOBODY.has(owner) && /^[a-z][a-z0-9 ._-]{1,30}$/.test(owner) ? owner : "unknown", models }
}

async function get(url: string, input: ServerInput, init: RequestInit = {}): Promise<unknown> {
  const { apiKey: key, keyHeader } = input
  const auth: Record<string, string> = !key ? {}
    : keyHeader && keyHeader.toLowerCase() !== "authorization" ? { [keyHeader]: key }
      : input.type === "anthropic" ? { "x-api-key": key } : { authorization: `Bearer ${key}` }
  let response: Response
  try {
    response = await fetch(url, {
      ...init,
      // The key goes where the user said and nowhere else
      redirect: "error",
      headers: { ...auth, ...(input.type === "anthropic" ? { "anthropic-version": "2023-06-01" } : {}), ...(init.body ? { "content-type": "application/json" } : {}) },
      signal: AbortSignal.timeout(input.timeoutMs ?? 10_000),
    })
  } catch (error) {
    throw problemOf(error, url)
  }
  if (response.status === 401 || response.status === 403) throw new ModelServerError("auth_failed", `HTTP ${response.status}`)
  if (!response.ok) throw new ModelServerError("not_openai", `HTTP ${response.status} from ${new URL(url).pathname}`)
  try {
    return await response.json()
  } catch (error) {
    if ((error as Error).name === "TimeoutError") throw problemOf(error, url)
    throw new ModelServerError("not_openai", `${new URL(url).pathname} is not JSON`)
  }
}

function problemOf(error: unknown, url: string): ModelServerError {
  const { name = "", code = "", message = "" } = error as { name?: string; code?: string; message?: string }
  const { host } = new URL(url), said = `${code} ${message}`
  if (name === "TimeoutError" || name === "AbortError" || /ETIMEDOUT|timed? ?out/i.test(said)) return new ModelServerError("timeout", host)
  if (/cert|ssl|tls|self[ -]signed|UNABLE_TO_|WRONG_VERSION/i.test(said)) return new ModelServerError("tls_error", `${host} ${code}`.trim())
  if (/redirect/i.test(said)) return new ModelServerError("not_openai", `${host} redirects somewhere else`)
  return new ModelServerError("unreachable", `${host} ${code}`.trim())
}
