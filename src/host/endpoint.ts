/**
 * A model for one run, handed over by the host as the first line of stdin.
 *
 * ★ A command line shows in the process list and an environment is inherited by every
 *   command the model runs, so neither may carry the key. And a run that was given an
 *   endpoint must not fall back to one of this machine's: the person who started it would
 *   be sending their code to a server somebody else configured, with somebody else's key.
 */
import type { AuthStore } from "../config/auth.ts"
import type { Config, ProviderType } from "../config/config.ts"
import { registerSecret } from "../util/redact.ts"

export interface Endpoint {
  config: Config
  auth: AuthStore
  spec: string
}

const PROVIDER = "endpoint"
const TYPES: Record<string, ProviderType> = { "openai-chat": "openai-chat", "openai-responses": "openai-responses", anthropic: "anthropic" }
/** Until it is known: small enough for a local server, and the server's own word wins */
const DEFAULT_OUTPUT = 8_192

export class EndpointError extends Error {
  constructor(why: string) {
    super(`endpoint: ${why}`)
    this.name = "EndpointError"
  }
}

/**
 * @param base the machine's configuration, for everything that isn't about the model
 * @param model what `--model` said, for a line without a model
 */
export function readEndpoint(line: string | undefined, base: Config, model?: string): Endpoint {
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(line ?? "") as Record<string, unknown>
  } catch {
    // Not the parser's message: it quotes the text, and the text has the key in it
    throw new EndpointError("the first line of stdin is not JSON")
  }
  const text = (key: string): string | undefined => typeof raw?.[key] === "string" && raw[key] !== "" ? raw[key] as string : undefined
  if (raw?.["kind"] !== "llm_endpoint") throw new EndpointError('the first line of stdin has no "kind": "llm_endpoint"')
  const key = text("key")
  registerSecret(key)
  const baseURL = text("base_url"), type = TYPES[text("protocol") ?? "openai-chat"]
  if (!baseURL || !/^https?:\/\//i.test(baseURL)) throw new EndpointError("base_url is missing or not an http address")
  if (!type) throw new EndpointError(`unknown protocol "${text("protocol")}"`)
  const name = text("model") ?? (model?.startsWith(`${PROVIDER}/`) ? model.slice(PROVIDER.length + 1) : model)
  if (!name) throw new EndpointError("model is missing")
  const style = text("auth_style") ?? (key ? "bearer" : "none")
  if (style !== "none" && !key) throw new EndpointError("key is missing")

  const size = (field: string): number | undefined => {
    const value = Number(raw[field])
    return Number.isSafeInteger(value) && value > 0 ? value : undefined
  }
  const context = size("context"), caps = raw["caps"] !== null && typeof raw["caps"] === "object" ? raw["caps"] as Record<string, unknown> : {}
  const { classifier, providers: _, ...rest } = base
  return {
    config: {
      ...rest,
      // The classifier may name a model of the machine
      ...(classifier?.enabled === false ? { classifier: { enabled: false } } : {}),
      model: `${PROVIDER}/${name}`,
      providers: {
        [PROVIDER]: {
          type, baseURL, ...(style === "none" ? { noKey: true } : {}), ...(style !== "none" && style !== "bearer" ? { keyHeader: style } : {}),
          models: { [name]: {
            ...(context !== undefined ? { limit: { context, output: Math.min(size("max_output") ?? DEFAULT_OUTPUT, context) } } : {}),
            ...(typeof caps["vision"] === "boolean" ? { images: caps["vision"] } : {}),
          } },
        },
      },
    },
    auth: key && style !== "none" ? { [PROVIDER]: { apiKey: key } } : {},
    spec: `${PROVIDER}/${name}`,
  }
}

const MODEL_VARIABLES = /^(?:(?:ALFA|APCODE)_(?:KEY_|BASE_URL_|MODEL$)|(?:OPENAI|ANTHROPIC)_(?:API_KEY|BASE_URL)$)/

/**
 * Take this machine's providers out of the environment. They would win over the endpoint
 * (a variable beats a stored key), or stand next to it as a second way out.
 */
export function forgetMachineModels(env: Record<string, string | undefined> = process.env): void {
  for (const name of Object.keys(env)) if (MODEL_VARIABLES.test(name)) delete env[name]
}
