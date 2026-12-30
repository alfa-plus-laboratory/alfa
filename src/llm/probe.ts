/**
 * Asks a server on the user's own hardware what it really runs with.
 *
 * A model's name doesn't give its window: whoever started the server chose it, and it is
 * often a fraction of what the model was trained for. Planning for more means that the server
 * refuses the prompt halfway through a task, or, with Ollama, quietly drops the start of it.
 *
 * ★ Trained maxima (`n_ctx_train`, `max_context_length`) are never used. Every field is
 *   optional: servers of different ages report different parts, and nothing here may fail a
 *   start.
 */
import { isRecord } from "../util/record.ts"
import { serverRoot, trimSlash } from "./endpoint.ts"
import { familyOf } from "./family.ts"
import type { ServerKind } from "./types.ts"

export interface ServerProbe {
  kind: ServerKind
  /** Window one request may use */
  context?: number
  /** Requests worked on at once */
  slots?: number
  vision?: boolean
  /** Effort names the chat template takes, lowest first. Empty = it has no such setting */
  effortLevels?: string[]
  /** The template can be told not to think */
  thinkingSwitch?: boolean
  /** Whether the template shows the model its thinking from earlier turns */
  preservesReasoning?: "always" | "on-request" | "never"
  /** Told from the chat template, for models whose name says nothing */
  family?: string
}

export interface ProbeInput {
  baseURL: string
  modelID: string
  headers?: Record<string, string>
  timeoutMs?: number
  signal?: AbortSignal
}

const TIMEOUT_MS = 1_500

/** undefined = nothing there answered in a way we understand */
export async function probeServer(input: ProbeInput): Promise<ServerProbe | undefined> {
  return (await survey(input))(input.modelID)
}

/** Ask once, then read the answers for any of the server's models */
export async function survey(input: ProbeInput): Promise<(modelID: string) => Promise<ServerProbe | undefined>> {
  const root = serverRoot(input.baseURL)
  const [props, models, running, studio] = await Promise.all([
    // The name matters to a llama.cpp that serves several models; a single one ignores it
    fetchJSON(`${root}/props?model=${encodeURIComponent(input.modelID)}`, input),
    fetchJSON(`${trimSlash(input.baseURL)}/models`, input),
    fetchJSON(`${root}/api/ps`, input),
    fetchJSON(`${root}/api/v1/models`, input),
  ])
  const listed = entries(models)
  return async (modelID) => {
    // A server with one model runs that one, whatever name the request gives
    const entry = listed.find((one) => names(one).includes(modelID)) ?? (listed.length === 1 ? listed[0] : undefined)
    const llamaCpp = fromLlamaCpp(modelID === input.modelID || listed.length <= 1 ? props : undefined, entry)
    if (llamaCpp) return llamaCpp
    if (Array.isArray(record(running)?.["models"])) {
      // The one question that has to be a POST, so it is only asked of a server that is an Ollama
      const card = await fetchJSON(`${root}/api/show`, input, { method: "POST", body: JSON.stringify({ model: modelID }) })
      return fromOllama(running, card, modelID)
    }
    return fromLMStudio(studio, modelID) ?? (entry ? { ...describeEntry(entry), kind: kindOf(entry) } : undefined)
  }
}

/**
 * What `/models` says about one model. Only fields that mean the window the endpoint serves:
 * gateways and vLLM report that one, while LM Studio and others put the trained one next to it.
 */
export function describeEntry(entry: Record<string, unknown>): { context?: number; vision?: boolean } {
  const meta = record(entry["meta"])
  const context = size(meta?.["n_ctx"]) ?? size(entry["max_model_len"]) ?? size(entry["context_length"]) ?? size(entry["context_window"]) ?? size(entry["max_input_tokens"])
  const inputs = record(entry["architecture"])?.["input_modalities"]
  return {
    ...(context !== undefined ? { context } : {}),
    ...(Array.isArray(inputs) ? { vision: inputs.includes("image") } : {}),
  }
}

export function kindOf(entry: Record<string, unknown>): ServerKind {
  switch (entry["owned_by"]) {
    case "llamacpp": return "llama.cpp"
    case "vllm": return "vllm"
    case "sglang": return "sglang"
    default: return "unknown"
  }
}

function fromLlamaCpp(props: unknown, entry: Record<string, unknown> | undefined): ServerProbe | undefined {
  const source = record(props), settings = record(source?.["default_generation_settings"])
  if (!source || (!settings && typeof source["build_info"] !== "string")) return undefined
  const caps = record(source["chat_template_caps"])
  const vision = flag(record(source["modalities"])?.["vision"])
  const template = typeof source["chat_template"] === "string" ? source["chat_template"] : ""
  const context = size(settings?.["n_ctx"]) ?? size(source["context_length"]) ?? (entry ? describeEntry(entry).context : undefined)
  const slots = size(source["total_slots"])
  const levels = effortLevels(caps)
  const kept = flag(caps?.["supports_preserve_reasoning"])
  const preserves = /preserve_thinking|clear_thinking/.test(template) ? "on-request" : kept === undefined ? undefined : kept ? "always" : "never"
  const family = familyOf("", template)?.id
  return {
    kind: "llama.cpp",
    ...(context !== undefined ? { context } : {}),
    ...(slots !== undefined ? { slots } : {}),
    ...(vision !== undefined ? { vision } : {}),
    ...(levels ? { effortLevels: levels } : {}),
    ...(template ? { thinkingSwitch: template.includes("enable_thinking") } : {}),
    ...(preserves ? { preservesReasoning: preserves } : {}),
    ...(family ? { family } : {}),
  }
}

/** Unset where the build is too old to say, or where the template takes any name */
function effortLevels(caps: Record<string, unknown> | undefined): string[] | undefined {
  const levels = caps?.["reasoning_effort_levels"]
  if (!Array.isArray(levels)) return undefined
  if (levels.length === 0 && caps?.["supports_reasoning_effort"] !== false) return undefined
  return levels.filter((one): one is string => typeof one === "string").toSorted((a, b) => effortRank(a) - effortRank(b))
}

const EFFORT_ORDER = ["off", "none", "disabled", "minimal", "low", "medium", "high", "xhigh", "max"]
export function effortRank(name: string): number {
  const at = EFFORT_ORDER.indexOf(name.toLowerCase())
  return at < 0 ? EFFORT_ORDER.length : at
}

/**
 * `/api/ps` only knows loaded models. Before that, a `num_ctx` in the model's own file is what
 * it will be loaded with; without one the size depends on the machine and stays unknown until
 * the first reply (see settle() in stream.ts).
 */
function fromOllama(running: unknown, shown: unknown, modelID: string): ServerProbe | undefined {
  const loaded = record(running)?.["models"]
  if (!Array.isArray(loaded)) return undefined
  const wanted = [modelID, `${modelID}:latest`]
  const mine = loaded.find((one) => isRecord(one) && [one["name"], one["model"]].some((name) => wanted.includes(String(name))))
  const card = record(shown)
  const fixed = typeof card?.["parameters"] === "string" ? /^num_ctx\s+(\d+)/m.exec(card["parameters"])?.[1] : undefined
  const context = size(record(mine)?.["context_length"]) ?? size(Number(fixed))
  const can = card?.["capabilities"]
  return {
    kind: "ollama",
    ...(context !== undefined ? { context } : {}),
    ...(Array.isArray(can) ? { vision: can.includes("vision"), thinkingSwitch: can.includes("thinking") } : {}),
  }
}

function fromLMStudio(studio: unknown, modelID: string): ServerProbe | undefined {
  const models = record(studio)?.["models"]
  if (!Array.isArray(models)) return undefined
  for (const model of models) {
    if (!isRecord(model)) continue
    const instances = Array.isArray(model["loaded_instances"]) ? model["loaded_instances"].filter(isRecord) : []
    const mine = instances.find((one) => one["id"] === modelID) ?? (model["key"] === modelID ? instances[0] : undefined)
    if (!mine && model["key"] !== modelID) continue
    const config = record(mine?.["config"])
    const context = size(config?.["context_length"]), slots = size(config?.["parallel"])
    const vision = flag(record(model["capabilities"])?.["vision"])
    return {
      kind: "lmstudio",
      ...(context !== undefined ? { context } : {}),
      ...(slots !== undefined ? { slots } : {}),
      ...(vision !== undefined ? { vision } : {}),
    }
  }
  return models.some((one) => isRecord(one) && "loaded_instances" in one) ? { kind: "lmstudio" } : undefined
}

async function fetchJSON(url: string, input: ProbeInput, init: RequestInit = {}): Promise<unknown> {
  const limits = [AbortSignal.timeout(input.timeoutMs ?? TIMEOUT_MS), ...(input.signal ? [input.signal] : [])]
  try {
    const response = await fetch(url, {
      ...init,
      // A redirect would carry the key to another server
      redirect: "error",
      headers: { ...input.headers, ...(init.body ? { "content-type": "application/json" } : {}) },
      signal: AbortSignal.any(limits),
    })
    return response.ok ? await response.json() : undefined
  } catch {
    return undefined
  }
}

export function entries(models: unknown): Array<Record<string, unknown>> {
  const data = record(models)?.["data"]
  return Array.isArray(data) ? data.filter(isRecord) : []
}

function names(entry: Record<string, unknown>): unknown[] {
  return [entry["id"], ...(Array.isArray(entry["aliases"]) ? entry["aliases"] : [])]
}

const record = (value: unknown): Record<string, unknown> | undefined => (isRecord(value) ? value : undefined)
const size = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined)
const flag = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined)

// ─────────────────────────────────────────────── What is known so far

/**
 * What one endpoint told us about one model, by asking or by refusing something. Kept for the
 * process and not in the registry, which is rebuilt whenever a setting changes.
 */
export interface ServerFacts extends Partial<ServerProbe> {
  /** Request fields it refused. Only ones alfa adds on its own, never what the user configured */
  refuses?: readonly string[]
  /** Prompt tokens it counted per token we estimated, from its last reply */
  tokenRatio?: number
  /** It took a prompt longer than the window we believed in, so the small guess is off the table */
  outgrown?: boolean
}

const known = new Map<string, ServerFacts>()
const keyOf = (baseURL: string, modelID: string): string => `${trimSlash(baseURL)}\n${modelID}`

export function serverFacts(baseURL: string, modelID: string): ServerFacts | undefined {
  return known.get(keyOf(baseURL, modelID))
}

export function learn(baseURL: string, modelID: string, facts: ServerFacts): void {
  const key = keyOf(baseURL, modelID)
  known.set(key, { ...known.get(key), ...facts })
}

export function forgetWindow(baseURL: string, modelID: string): void {
  const { context: _, ...facts } = known.get(keyOf(baseURL, modelID)) ?? {}
  known.set(keyOf(baseURL, modelID), { ...facts, outgrown: true })
}

const asking = new Map<string, Promise<void>>()

/** Ask, and remember the answer. Nobody answering leaves what was known */
export function refreshFacts(input: ProbeInput): Promise<void> {
  const key = keyOf(input.baseURL, input.modelID)
  const running = asking.get(key)
  if (running) return running
  const asked = probeServer(input)
    .then((found) => {
      if (!found) {
        known.set(key, known.get(key) ?? {})
        return
      }
      const { refuses, tokenRatio, effortLevels, outgrown } = known.get(key) ?? {}
      known.set(key, {
        // Learned from a refusal, so it holds for servers that don't list their levels
        ...(effortLevels ? { effortLevels } : {}),
        ...found,
        ...(refuses ? { refuses } : {}),
        ...(tokenRatio !== undefined ? { tokenRatio } : {}),
        ...(outgrown ? { outgrown } : {}),
      })
    })
    .finally(() => asking.delete(key))
  asking.set(key, asked)
  return asked
}
