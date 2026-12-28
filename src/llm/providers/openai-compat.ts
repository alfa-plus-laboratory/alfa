/**
 * OpenAI-compatible endpoints.
 *
 * One provider covers official OpenAI, DeepSeek, Qwen, local vLLM/Ollama and all kinds of
 * self-hosted gateways, all over chat/completions. It stays clear of the Responses API and
 * its itemId pitfalls on purpose: that API got its own provider (providers/openai.ts,
 * the only user of @ai-sdk/openai) instead of a mode switch in this one.
 *
 * What a request carries besides messages and tools is decided in tuning.ts, from what the
 * server said about itself and what is known about the model's family.
 */
import { captureProviderRequest } from "../request-metrics.ts"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { extractReasoningMiddleware, wrapLanguageModel } from "ai"
import { settledFinish } from "../finish-reason.ts"
import type { ModelConfig, ModelLimit } from "../../config/config.ts"
import { contextLimits } from "../../agent/limits.ts"
import { authHeaders, isLocalEndpoint } from "../endpoint.ts"
import { isHostedName } from "../family.ts"
import { refreshFacts, serverFacts } from "../probe.ts"
import { chooseProfile, CLAUDE_NAME, decideLimit, type Provider, type ResolvedModel } from "../registry.ts"
import { HOSTED_PATIENCE, LLAMA_CPP_PATIENCE, LOCAL_PATIENCE, patientFetch } from "../transport.ts"
import { tune } from "../tuning.ts"
import { DEFAULT_CONTEXT_LIMIT, LOCAL_CONTEXT_LIMIT } from "../types.ts"

const DEFAULT_OUTPUT = 16_000

export function openAICompatProvider(options: {
  noKey?: boolean
  keyHeader?: string
  id?: string
  label?: string
  apiKey?: string
  baseURL?: string
  /** This provider's default window. Used only for models that don't set their own */
  limit?: ModelLimit
  /** See ProviderConfig.local in config.ts */
  local?: boolean
  /** false = don't send thinking from history back. See the replayReasoning note below */
  replayReasoning?: boolean
  /**
   * `/model` candidates + their windows. There is **no** fallback table on this side —
   * see ProviderConfig.models in config.ts
   */
  models?: Record<string, ModelConfig>
  /** See ModelConfig.images in config.ts. Default yes */
  images?: boolean
} = {}): Provider {
  const id = options.id ?? "openai-chat"
  const apiKey = options.apiKey ?? (options.id ? undefined : process.env["OPENAI_API_KEY"])
  // Same rule as apiKey above: with an id we were assembled by setup.ts, which already
  // read the environment through its injectable `env` — reading process.env again here
  // would leak the real environment into a registry built with `env: {}`.
  const baseURL = options.baseURL ?? (options.id ? undefined : process.env["OPENAI_BASE_URL"]) ?? "https://api.openai.com/v1"
  const local = isLocalEndpoint({ type: "openai-chat", baseURL, ...(options.noKey ? { noKey: true } : {}), ...(options.local !== undefined ? { local: options.local } : {}) })
  const headers = authHeaders({ type: "openai-chat", ...(apiKey && !options.noKey ? { apiKey } : {}), ...(options.keyHeader ? { keyHeader: options.keyHeader } : {}) })

  return {
    id,
    label: options.label ?? "OpenAI-compatible",
    missingCredentials() {
      if (apiKey || options.noKey) return undefined
      return `set OPENAI_API_KEY (and OPENAI_BASE_URL if not api.openai.com), or configure a provider with an explicit key`
    },
    models: () => Object.entries(options.models ?? {}).filter(([, m]) => !m.disabled).map(([id]) => id),
    async probe(modelID, signal) {
      if (local) await refreshFacts({ baseURL, modelID, headers, ...(signal ? { signal } : {}) })
    },
    resolve(modelID, request): ResolvedModel {
      const config = options.models?.[modelID]
      if (config?.disabled) throw new Error(`Model disabled: ${modelID}`)
      const facts = serverFacts(baseURL, modelID)
      // A gateway to hosted models, on this machine or next to it: nothing here is small
      const gateway = local && options.local === undefined && isHostedName(modelID) && (facts?.kind ?? "unknown") === "unknown"
      const own = local && !gateway
      const window = decideLimit({
        configured: { ...options.limit, ...config?.limit },
        ...(facts?.context !== undefined ? { reported: facts.context } : {}),
        fallback: { context: own && !facts?.outgrown ? LOCAL_CONTEXT_LIMIT : DEFAULT_CONTEXT_LIMIT, output: DEFAULT_OUTPUT },
      })
      const off = request.thinking === false || request.effort === "none"
      const tuning = tune({
        modelID, local: own,
        ...(facts ? { facts } : {}),
        ...(config ? { config } : {}),
        ...(off ? { thinking: false } : request.thinking ? { thinking: true } : {}),
        ...(request.effort && request.effort !== "none" ? { effort: request.effort } : {}),
        ...(request.sampling ? { sampling: request.sampling } : {}),
        ...(request.jsonSchema ? { jsonSchema: request.jsonSchema } : {}),
        maxOutput: request.maxOutput ?? contextLimits(window.limit).maxOutput,
      })
      const patience = !own ? HOSTED_PATIENCE : facts?.kind === "llama.cpp" ? LLAMA_CPP_PATIENCE : LOCAL_PATIENCE
      const client = createOpenAICompatible({
        fetch: Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          captureProviderRequest("openai-chat", id, input, init)
          return patientFetch(input, init, patience)
        }, { preconnect: globalThis.fetch.preconnect }),
        name: id,
        // The key goes in as a header, so that probing and asking can't differ
        apiKey: "",
        headers,
        baseURL,
        transformRequestBody: (body) => {
          const { max_tokens, ...rest } = body
          return {
            ...rest,
            // The current name, which OpenAI's reasoning models insist on and older servers don't know
            ...(facts?.refuses?.includes("max_tokens") ? { max_completion_tokens: max_tokens } : { max_tokens }),
            // A server renders the tools all the same, so its cached prompt still fits
            ...(request.noToolCalls && body["tools"] ? { tool_choice: "none" } : {}),
            ...tuning.body,
          }
        },
        // Without this, streaming responses carry no usage at all — in real runs MiniMax
        // returns 0 for both in/out with stream=true, while a non-streaming curl has
        // values. Token counts collapsing to 0 skew every context-budget and cost display.
        includeUsage: true,
      })
      return {
        // Some models (the DeepSeek-R1 kind) put their reasoning **inline in content** on
        // the OpenAI-compatible path, wrapped in <think></think>. Left unhandled, the
        // model's private thinking gets rendered to the user as body text. The
        // Anthropic-compatible path doesn't have this problem — a live example of "one
        // provider path verified is not the same as verified".
        model: wrapLanguageModel({
          model: client(modelID),
          middleware: [extractReasoningMiddleware({ tagName: "think" }), settledFinish],
        }),
        /**
         * There's no such thing as a signature on this path, so either send the text
         * verbatim or don't send it.
         *
         * Send by default: within one tool loop, a model that can't see what it thought
         * last step can only reverse-engineer its earlier judgment from "which tool I
         * called and what came back". The SDK handles it, serializing it as
         * `reasoning_content`.
         *
         * But this is not a standard — some endpoints 400 outright on this field (and for
         * the `<think>`-inline kind of model, it never came out of this field in the first
         * place). Hence the switch: `providers.<id>.replayReasoning: false` in
         * config.json.
         */
        replayReasoning: options.replayReasoning === false ? "none" : "text",
        /**
         * system is merged into one message. See ResolvedModel.singleSystem in registry.ts.
         *
         * Splitting it in two normally serves only Anthropic's explicit cache breakpoints,
         * and breakpoints live in the `{ anthropic: … }` namespace — dead data on this
         * path. In other words, splitting **buys nothing** here, while the cost is a
         * local inference server returning 500 outright: the vast majority of models' own
         * Jinja chat templates allow only one system message (the official Llama /
         * Mistral / Qwen / Gemma templates all have this gate), and the moment a second
         * one arrives it's `raise_exception('System message must be at the beginning.')`.
         *
         * ★ Not made a config option: no compatible endpoint gets better for receiving
         *   two. A switch with only one correct value is asking the user to make a
         *   choice for us that doesn't exist.
         */
        singleSystem: true,
        baseURL,
        ...(own ? { rawChunks: true } : {}),
        callIDs: tuning.callIDs ?? "short",
        plainSchemas: true,
        info: {
          ref: { providerID: id, modelID },
          ...window,
          profile: chooseProfile(config?.profile, { local: own, context: window.limit.context }),
          supportsThinking: tuning.supportsThinking,
          promptTemplate: CLAUDE_NAME.test(modelID) ? "anthropic" : "default",
          // prompt_tokens already includes prompt_tokens_details.cached_tokens; don't add
          // them again
          cacheInInput: true,
          images: config?.images ?? options.images ?? facts?.vision ?? true,
          keepReasoning: tuning.keepReasoning,
          ...(tuning.efforts ? { efforts: tuning.efforts } : {}),
          ...(own ? { local: true } : {}),
          ...(facts?.tokenRatio !== undefined ? { tokenRatio: facts.tokenRatio } : {}),
          ...(facts?.kind ? { server: facts.kind } : {}),
          ...(facts?.slots !== undefined ? { slots: facts.slots } : {}),
        },
      }
    },
  }
}
