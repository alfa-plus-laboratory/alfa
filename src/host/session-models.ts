/**
 * The model a session works with, the ones next to it, and how large their windows are.
 *
 * A window has several sources (configuration, server, a host's cap) and can change while the
 * session runs: a server started anew with more context, `/model`, a cap. Each of these used
 * to be a few lines somewhere else that all had to set the same three variables. Now a change
 * of the model or its window ends in `changed`, or it did not happen.
 */
import { windowTooSmall } from "../agent/limits.ts"
import type { AuthStore } from "../config/auth.ts"
import { rememberClassifierEnabled, rememberClassifierModel, setDefaultModel } from "../config/config.ts"
import { atPrompt } from "../env/reader.ts"
import { envNameInUse } from "../env/vars.ts"
import { uiText } from "../i18n/index.ts"
import { chooseProfile, parseModelRef, resolveTypedModel, type LLMRegistry } from "../llm/registry.ts"
import { buildRegistry, resolveProviders } from "../llm/setup.ts"
import { NoCredentialsError, UnknownModelError, type ModelInfo, type ModelRef } from "../llm/types.ts"
import type { SessionSettings } from "./session-settings.ts"
import type { HostOptions, HostSession, HostView, LimitCaps } from "./types.ts"

export type SessionModels = ReturnType<typeof createModels>

function capLimit(limit: ModelInfo["limit"], caps: LimitCaps): ModelInfo["limit"] {
  const context = Math.min(limit.context, caps.context ?? Infinity)
  return {
    context, output: Math.min(limit.output, caps.output ?? Infinity),
    ...(caps.compactPercent !== undefined ? { compactAt: Math.floor(context * caps.compactPercent / 100) } : {}),
  }
}

export function createModels({ options, probed, settings, auth, view, changed, counted, closing }: {
  options: HostOptions
  /** The model of the options, as its server describes it */
  probed: ModelInfo
  settings: SessionSettings
  auth: () => AuthStore
  view: HostView
  /** Another model is in use, or the same one with another window */
  changed: (info: ModelInfo) => void
  /** Whether a request of this session has been answered and counted */
  counted: () => boolean
  closing: () => boolean
}) {
  const { save } = settings
  const notice: HostView["notice"] = (one) => view.notice(one)
  /** See HostSession.models.cap. In the registry, so that requests and subagents keep to them too */
  let caps: LimitCaps = {}
  const capped = (one: LLMRegistry): LLMRegistry => one.seenAs((info) => {
    const limit = capLimit(info.limit, caps), { providerID, modelID } = info.ref
    if (limit.context === info.limit.context) return { ...info, limit }
    // Less room than the model has: the long prompt may no longer fit into it
    return { ...info, limit, profile: chooseProfile(settings.config.providers?.[providerID]?.models?.[modelID]?.profile, { local: info.local === true, context: limit.context }) }
  })
  let registry = capped(options.registry)
  let model = { ...options.model, info: probed }
  /**
   * The model auto mode's classifier asks (Settings → Auto classifier). Unset = the
   * conversation's own model, followed through /model switches.
   */
  let classifierSpec = settings.config.classifier?.model
  /** Settings → Auto classifier → Off; see permission/auto/index.ts */
  let classifierOn = settings.config.classifier?.enabled !== false
  const classifierModel = (): { spec: string; ref: ModelRef; info?: ModelInfo } => {
    if (!classifierSpec) return model
    let info: ModelInfo | undefined
    try { info = registry.resolve(classifierSpec).info } catch { /* the request itself says what is missing */ }
    return { spec: classifierSpec, ref: parseModelRef(classifierSpec), ...(info ? { info } : {}) }
  }

  /** For the models next to the conversation's own: what the server says counts from the next request on */
  const probeInBackground = (spec: string): void => { void registry.probe(spec).catch(() => {}) }
  /** A task's `model`. Read live: registry and model both change under /model and /setting */
  const resolveForSubagent = (raw: string) => {
    const found = resolveTypedModel(registry, raw, model)
    probeInBackground(found.spec)
    return found
  }

  const adoptInfo = (info: ModelInfo): void => {
    const { context } = model.info.limit
    model = { ...model, info }
    if (info.limit.context !== context) {
      changed(info)
    }
    sayWindow()
  }
  let saidWindow = ""
  /** Once per model and window: it is too small, less than the configuration promises, or assumed */
  const sayWindow = (): void => {
    const { declaredContext, limit, limitSource, local, server } = model.info, said = `${model.spec} ${limit.context}`
    if (said === saidWindow) return
    const small = windowTooSmall(model.spec, model.info)
    // Ollama says it with the first reply, once the model is loaded, and a server that isn't up
    // yet will be asked again before the first turn
    const assumed = local && limitSource === "default" && (server ? server !== "ollama" : counted())
    if (!small && !assumed && declaredContext === undefined) return
    saidWindow = said
    if (small) return notice({ tone: "bad", mark: "✗", text: options.openAnyway ? `${uiText("This model can't be used, /model chooses another one.", "此模型无法使用，可用 /model 选择其他模型。", "このモデルは使えません。/model で別のモデルを選べます。")} ${small}` : small })
    if (assumed) return notice({ tone: "warn", mark: "⌁", text: uiText(
      `The window of ${model.spec} is not known, ${limit.context} tokens are assumed. Set the real one in ${atPrompt("/settings → Model window", "the settings of the model")}.`,
      `无法得知 ${model.spec} 的窗口大小，暂按 ${limit.context} tokens 计算。可在${atPrompt(" /settings → 模型窗口", "模型设置")}中设置实际值。`,
      `${model.spec} のウィンドウの大きさが不明なため、${limit.context} トークンと仮定します。実際の値は${atPrompt(" /settings → モデル上限", "モデルの設定")}で設定できます。`,
    ) })
    notice({ tone: "warn", mark: "⌁", text: uiText(
      `The server runs ${model.spec} with a window of ${limit.context} tokens, not the configured ${declaredContext}. Using ${limit.context}.`,
      `服务器以 ${limit.context} tokens 的窗口运行 ${model.spec}，而不是配置的 ${declaredContext}。按 ${limit.context} 使用。`,
      `サーバーは ${model.spec} を ${limit.context} トークンのウィンドウで実行しています（設定は ${declaredContext}）。${limit.context} を使用します。`,
    ) })
  }
  /** A changed configuration holds at once; what the server says follows */
  const refreshModel = async (): Promise<void> => {
    const { spec } = model
    const info = await registry.probe(spec).catch(() => undefined)
    if (info && !closing() && model.spec === spec) adoptInfo(info)
  }

  const api: HostSession["models"] = {
    limit: () => ({ ...model.info.limit }),
    cap: (next) => {
      const before = caps
      caps = next
      const { info } = registry.resolve(model.spec), small = windowTooSmall(model.spec, info)
      if (small) {
        caps = before
        return small
      }
      model = { ...model, info }
      changed(model.info)
      return undefined
    },
    setLimit: limit => {
      if (![limit.context, limit.output].every(n => Number.isSafeInteger(n) && n > 0) || limit.output > limit.context) throw new Error(uiText(
        "Use positive integer token limits; output must not exceed context.",
        "令牌上限必须为正整数，且输出上限不能超过上下文上限。",
        "トークン上限には正の整数を指定し、出力上限はコンテキスト上限以下にしてください。",
      ))
      const small = windowTooSmall(model.spec, { limit })
      if (small) throw new Error(small)
      const ref = parseModelRef(model.spec)
      settings.change((next) => {
        const effective = resolveProviders({ config: next, auth: auth() }).find(p => p.id === ref.providerID)
        if (!effective) throw new Error(uiText("Current provider is unavailable", "当前 provider 不可用", "現在のプロバイダーは利用できません"))
        next.providers ??= {}
        const provider = next.providers[ref.providerID] ??= { type: effective.type }
        provider.models ??= {}
        provider.models[ref.modelID] = { ...provider.models[ref.modelID], limit: { ...limit } }
      })
      registry = capped(buildRegistry({ config: settings.config, auth: auth() }))
      model = { ...model, info: registry.resolve(model.spec).info }
      changed(model.info)
      view.modelsChanged?.(registry.catalog())
    },
    reload: () => { settings.reload(); registry = capped(buildRegistry({ config: settings.config, auth: auth() })); view.modelsChanged?.(registry.catalog()); model = { ...model, info: registry.resolve(model.spec).info }; changed(model.info); void refreshModel() },
    choices: () => registry.catalog(),
    supportsThinking: () => model.info.supportsThinking,
    thinksUnasked: () => model.info.thinksUnasked,
    // The only reason it can't be remembered. The environment variable overrides config
    // at startup (see defaultModelSpec in llm/setup.ts) — quietly writing a config that
    // won't stick means the next start mysteriously switches back
    rememberBlockedBy: () => envNameInUse("MODEL"),
    switch: async (next, remember = true) => {
      let info: ModelInfo
      try {
        // ★ Resolve first, then switch. If resolving fails (unknown provider, no key for
        //   it) not a single field may change — a half-switched model is far worse than
        //   none: spec shows the new one while every turn's request still goes to the
        //   old one, or every turn reports the same credential error. Its server is asked
        //   first: what the receipt says and what is saved must hold for the next turn
        info = await registry.probe(next)
      } catch (error) {
        if (error instanceof NoCredentialsError || error instanceof UnknownModelError) return error.message
        throw error
      }
      const small = windowTooSmall(next, info)
      if (small) return small
      model = { spec: next, ref: parseModelRef(next), info }
      if (remember && !envNameInUse("MODEL")) save(() => setDefaultModel(next))
      // The window and the cache accounting all change with it; the reported number was
      // counted by the previous model
      changed(info)
      sayWindow()
      return undefined
    },
    classifier: () => classifierSpec,
    setClassifier: (next) => {
      if (next !== undefined) {
        try {
          registry.resolve(next)
        } catch (error) {
          if (error instanceof NoCredentialsError || error instanceof UnknownModelError) return error.message
          throw error
        }
      }
      classifierSpec = next
      if (next !== undefined) probeInBackground(next)
      save(() => rememberClassifierModel(next))
      return undefined
    },
    classifierEnabled: () => classifierOn,
    setClassifierEnabled: (on) => {
      classifierOn = on
      // Not saved = still in force for this session, like the other remember* calls
      try { save(() => rememberClassifierEnabled(on)) } catch {}
    },
  }

  return {
    get current() { return model },
    get registry() { return registry },
    api, classifierModel, resolveForSubagent, probeInBackground, sayWindow,
    adopt: adoptInfo, refresh: refreshModel,
  }
}
