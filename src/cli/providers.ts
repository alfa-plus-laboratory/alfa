/**
 * Creating and editing share one draft, committed only after a real request succeeds.
 * ★ What gets tested is the effective config (env overrides included), not just the draft.
 * ★ Credentials are asked exactly once, with hidden input; no mode choice that also looks
 *   like it wants a key may come before it.
 * Keys still go separately into auth.json; if the second write fails the first one is
 * rolled back, and cancelling / a failed test never leaves half a provider behind.
 * Adding models reuses the saved connection and writes only model records. Returning a
 * model spec means the user explicitly chose to switch; saving alone returns nothing.
 */
import { MIN_CONTEXT, windowTooSmall } from "../agent/limits.ts"
import { uiText } from "../i18n/index.ts"
import { loadConfig, saveConfig, type ProviderConfig } from "../config/config.ts"
import { loadAuth, saveAuth } from "../config/auth.ts"
import { buildRegistry, resolveProviders } from "../llm/setup.ts"
import { discoverModels } from "../llm/discover.ts"
import { isPrivateAddress } from "../llm/endpoint.ts"
import { LOCAL_SERVERS, PROVIDER_TEMPLATES } from "../llm/templates.ts"
import { verifyConfiguredModel, verifyModel, type VerifyOutput } from "./auth.ts"
import { choose, section, type Choice, type Form } from "./form.ts"
import { InputCancelled } from "./secret-input.ts"

/**
 * The settings page and the startup repair page must offer the same three options; two
 * copies would sooner or later diverge in wording or order.
 */
export function providerProtocolChoices(): Choice[] {
  return [
    { value: "openai-responses", label: "OpenAI-compatible (Responses API)", description: uiText("Default", "默认", "既定") },
    { value: "anthropic", label: "Anthropic-compatible (Anthropic API)", description: "Messages" },
    { value: "openai-chat", label: "Chat Completions (OpenAI-compatible)", description: "/chat/completions" },
  ]
}

const protocolName = (type: ProviderConfig["type"]) => providerProtocolChoices().find((one) => one.value === type)!.label

/** Preserve the live area's erase/write/redraw order while a network probe is running. */
function verificationOutput(form: Form): VerifyOutput {
  const say = (text: string) => form.say(text.replace(/^\n/, "").replace(/\n$/, ""))
  return { write: say, error: say }
}

export async function configureProvider(form: Form, editing?: string, options: { startup?: boolean } = {}): Promise<string | undefined> {
  if (editing) return connect(form, editing, undefined, options)
  const tr = uiText
  for (;;) {
    section(form, 1, 5, tr("Connect a model", "连接模型", "モデルに接続"), tr("Nothing is saved until the connection test passes.", "连接测试通过后才会保存。", "接続テストに成功するまで保存されません。"))
    const template = await choose(form, tr("Provider", "选择厂商", "プロバイダー"), [
      { value: "anthropic", label: "Anthropic", description: "Claude API" },
      { value: "openai", label: "OpenAI", description: "Responses API" },
      { value: "local", label: tr("Local model", "本地模型", "ローカルモデル"), description: LOCAL_SERVERS.map((one) => one.name).join(" / ") },
      { value: "custom", label: tr("Custom API / gateway", "自定义 API / 网关", "カスタム API / ゲートウェイ"), description: tr("You enter protocol and address", "自行填写协议和地址", "プロトコルとアドレスを指定") },
    ], undefined, options.startup ? { cancelHint: tr("Esc exit alfa", "Esc 退出 alfa", "Esc で alfa を終了") } : undefined)
    try { return await connect(form, undefined, template, options) }
    catch (error) { if (!(error instanceof InputCancelled && error.back)) throw error }
  }
}

async function connect(form: Form, editing: string | undefined, template: string | undefined, options: { startup?: boolean }): Promise<string | undefined> {
  const original = loadConfig(), oldAuth = loadAuth()
  const tr = uiText
  const previous = editing ? original.providers?.[editing] : undefined
  const provider: ProviderConfig = { ...(previous ?? PROVIDER_TEMPLATES[template ?? "custom"]!) }
  if (template === "local") {
    const server = await choose(form, tr("Which server?", "使用哪种服务器？", "どのサーバーですか？"), [
      ...LOCAL_SERVERS.map((one) => ({ value: one.baseURL, label: one.name, description: one.baseURL })),
      { value: "other", label: tr("Another address", "其他地址", "別のアドレス"), description: tr("Another port, or a machine in your network", "其他端口，或内网中的机器", "別のポート、またはネットワーク内のマシン") },
    ])
    if (server !== "other") provider.baseURL = server
  }
  let id = editing ?? ""
  while (!id) {
    const fallback = template !== "custom" ? template : undefined
    const value = (await form.ask(tr(`Connection name${fallback ? ` [${fallback}]` : ""}`, `连接名称${fallback ? ` [${fallback}]` : ""}`, `接続名${fallback ? ` [${fallback}]` : ""}`))).trim() || fallback || ""
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(value)) { form.say(tr("Use letters, digits, dot, dash or underscore.", "请使用字母、数字、点、连字符或下划线。", "英数字・点・ハイフン・下線を使ってください。")); continue }
    if (original.providers?.[value]) { form.say(tr("This name already exists. Choose another name or edit it in settings.", "名称已存在，请换个名称，或在设置里编辑原连接。", "名前が存在します。別名を指定するか設定から編集してください。")); continue }
    id = value
  }
  let apiKey = oldAuth[id]?.apiKey, model = "", stage = 2
  for (;;) {
    if (stage === 2) {
      section(form, 2, 5, tr("Connection", "连接信息", "接続先"), id)
      if (provider.baseURL) form.say(`${protocolName(provider.type)}\n${provider.baseURL}`)
      const change = !provider.baseURL || await choose(form, tr("Connection settings", "连接设置", "接続設定"), [
        { value: "continue", label: tr("Use these settings", "使用以上设置", "この設定を使用") },
        { value: "edit", label: tr("Change address / protocol", "修改地址 / 协议", "アドレス / プロトコルを変更") },
        { value: "advanced", label: tr("Advanced settings", "高级设置", "詳細設定"), description: tr("Header that carries the key, list of models", "携带密钥的请求头、模型列表", "キーを送るヘッダー、モデル一覧") },
      ])
      if (change === true || change === "edit") {
        // Every server of LOCAL_SERVERS speaks the one the template has
        if (change === "edit" || template !== "local") provider.type = await choose(form, tr("API protocol", "API 协议", "API プロトコル"), providerProtocolChoices(), provider.type) as ProviderConfig["type"]
        for (;;) {
          const candidate = (await form.ask(tr("API address", "API 地址", "API アドレス") + (provider.baseURL ? ` [${provider.baseURL}]` : template === "local" ? tr(", such as ", "，例如 ", "、例：") + LOCAL_SERVERS[0]!.baseURL : ""))).trim() || provider.baseURL
          try {
            const url = new URL(candidate ?? "")
            if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error()
            provider.baseURL = candidate; break
          } catch { form.say(tr("Enter a complete http(s) address, without a key or query in it.", "请输入完整的 http(s) 地址，其中不要包含密钥或查询参数。", "キーやクエリを含まない完全な http(s) アドレスを入力してください。")) }
        }
      } else if (change === "advanced") {
        const header = (await form.ask(tr("Name of the header that carries the key (blank for the usual one)", "携带密钥的请求头名称（留空使用默认值）", "キーを送るヘッダーの名前（空欄で既定値）"))).trim()
        if (header && !/^[a-zA-Z0-9-]+$/.test(header)) { form.say(tr("Invalid header name.", "请求头名称无效。", "ヘッダー名が正しくありません。")); continue }
        provider.keyHeader = header || undefined
        provider.discovery = await choose(form, tr("List of models", "模型列表", "モデル一覧"), [
          { value: "models", label: tr("Ask the server", "从服务器获取", "サーバーから取得") },
          { value: "none", label: tr("Enter model IDs manually", "手动输入模型 ID", "モデル ID を手入力") },
        ], provider.discovery ?? "models") as "models" | "none"
        continue
      }
      stage = 3
    }
    if (stage === 3) {
      section(form, 3, 5, tr("API key", "API 密钥", "API キー"), tr("Hidden while you type, and stored apart from the settings.", "输入时不显示，与其他设置分开保存。", "入力中は表示されず、設定とは別に保存されます。"))
      const noKey = isPrivateAddress(provider.baseURL!) && await choose(form, tr("Does this server need a key?", "这个服务器需要密钥吗？", "このサーバーにキーは必要ですか？"), [
        { value: "none", label: tr("No", "不需要", "不要") },
        { value: "key", label: tr("Yes", "需要", "必要") },
      ], provider.noKey ? "none" : "key") === "none"
      provider.noKey = noKey
      if (!noKey) {
        const entered = (await form.ask(tr("API key (blank keeps the one that is saved or in the environment)", "API 密钥（留空则使用已保存的或环境变量中的密钥）", "API キー（空欄で保存済みまたは環境変数のキーを使用）"), true)).trim()
        apiKey = entered || apiKey
        const key = resolveProviders({ config: { ...original, providers: { ...original.providers, [id]: provider } }, auth: { ...oldAuth, ...(apiKey ? { [id]: { apiKey } } : {}) } }).find(p => p.id === id)?.apiKey
        if (!key || /\s/.test(key)) { form.say(tr("A key without whitespace is required. Please try again.", "请输入不含空白字符的密钥。", "空白を含まないキーを入力してください。")); continue }
      }
      stage = model ? 5 : 4
    }
    const config = { ...original, providers: { ...original.providers, [id]: { ...provider, disabled: false } } }
    const auth = { ...oldAuth }
    if (apiKey && !provider.noKey) auth[id] = { apiKey }; else delete auth[id]
    const effective = resolveProviders({ config, auth }).find(p => p.id === id)!
    if (provider.noKey && !isPrivateAddress(effective.baseURL!)) throw new Error(tr(
      "An environment variable points this server without a key at an address outside your own network. Check ALFA_BASE_URL_<NAME>.",
      "环境变量把这个无需密钥的服务器指向了内网以外的地址。请检查 ALFA_BASE_URL_<NAME>。",
      "環境変数により、キー不要の接続先が内部ネットワーク以外へ変更されています。ALFA_BASE_URL_<NAME> を確認してください。",
    ))
    if (stage === 4) {
      section(form, 4, 5, tr("Choose a model", "选择模型", "モデルを選択"), tr("Pick one, or enter its ID exactly as the provider writes it.", "从列表选择，或按厂商的写法输入模型 ID。", "一覧から選ぶか、提供元の表記どおりに ID を入力してください。"))
      let candidates = Object.keys(provider.models ?? {})
      if (provider.discovery !== "none") {
        form.say(tr("Asking for the list of models…", "正在获取模型列表…", "モデル一覧を取得中…"))
        const found = await discoverModels({ type: provider.type, apiKey: effective.apiKey ?? "", baseURL: effective.baseURL, keyHeader: provider.keyHeader })
        candidates = [...new Set([...candidates, ...(found?.models ?? [])])]
        if (!found) form.say(tr("No list available; enter the model ID.", "无法获取列表，请输入模型 ID。", "一覧を取得できません。モデル ID を入力してください。"))
      }
      const selected = candidates.length ? await choose(form, tr("Model", "模型", "モデル"), [...candidates.map(value => ({ value, label: value })), { value: "__manual", label: tr("Enter another model ID", "输入其他模型 ID", "別のモデル ID を入力") }]) : "__manual"
      model = selected === "__manual" ? (await form.ask(tr(`Model ID${model ? ` [${model}]` : ""}`, `模型 ID${model ? ` [${model}]` : ""}`, `モデル ID${model ? ` [${model}]` : ""}`))).trim() || model : selected
      if (!model) { form.say(tr("A model ID is required.", "模型 ID 不能为空。", "モデル ID が必要です。")); continue }
      const currentRecord = provider.models?.[model] ?? {}
      const registry = buildRegistry({
        config: { ...config, providers: { ...config.providers, [id]: { ...provider, models: { ...provider.models, [model]: currentRecord } } } },
        auth,
        env: process.env,
      })
      // A server of the user's own says how large its window is; without that the form shows a guess
      const { limit: effectiveLimit, ...known } = await registry.probe(`${id}/${model}`)
      // Then there is nothing to choose. The test asks again, in case it has more by then
      const small = known.limitSource === "server" ? windowTooSmall(`${id}/${model}`, { ...known, limit: effectiveLimit }) : undefined
      if (small) form.say(small)
      const window = small ? "" : (await form.ask(tr(
        `Context window in tokens [${effectiveLimit.context}]`,
        `上下文窗口（token 数）[${effectiveLimit.context}]`,
        `コンテキストウィンドウ（token 数）[${effectiveLimit.context}]`,
      ))).trim()
      if (window) {
        const context = Number(window)
        const least = Math.max(MIN_CONTEXT, effectiveLimit.output)
        if (!Number.isSafeInteger(context) || context < least) {
          form.say(tr(
            `Enter a whole number of at least ${least}.`,
            `请输入不小于 ${least} 的整数。`,
            `${least} 以上の整数を入力してください。`,
          ))
          continue
        }
        provider.models = { ...provider.models, [model]: { ...currentRecord, limit: { context, output: effectiveLimit.output } } }
      }
      stage = 5
    }
    section(form, 5, 5, tr("Test the connection", "测试连接", "接続テスト"))
    const fromEnv = tr(" (from the environment)", "（来自环境变量）", "（環境変数）")
    form.say(`${id}/${model}
${protocolName(effective.type)} · ${effective.baseURL}${effective.baseURLSource === "env" ? fromEnv : ""}
${tr("API key: ", "API 密钥：", "API キー：")}${provider.noKey ? tr("not needed", "不需要", "不要") : tr("set", "已设置", "設定済み") + (effective.source === "env" ? fromEnv : "")}`)
    if (process.env.ALFA_MODEL) form.say(tr("ALFA_MODEL overrides the saved startup default.", "ALFA_MODEL 会覆盖已保存的启动模型。", "ALFA_MODEL は保存済みの起動モデルより優先されます。"))
    const action = await choose(form, tr("Is this right?", "以上信息正确吗？", "この内容でよろしいですか？"), [
      { value: "test", label: tr("Yes, test it", "正确，开始测试", "はい、テストする"), ...(provider.noKey ? {} : { description: tr("Sends one short request, which may cost a little", "发送一次简短请求，可能产生少量费用", "短いリクエストを 1 回送ります。少額の料金がかかる場合があります") }) },
      { value: "connection", label: tr("Change the connection", "修改连接", "接続先を変更") },
      { value: "credentials", label: tr("Change the API key", "修改密钥", "キーを変更") },
      { value: "model", label: tr("Change the model", "修改模型", "モデルを変更") },
      { value: "cancel", label: tr("Cancel without saving", "取消，不保存", "保存せず中止") },
    ])
    if (action === "cancel") return undefined
    if (action !== "test") { stage = action === "connection" ? 2 : action === "credentials" ? 3 : 4; continue }
    const spec = `${id}/${model}`
    config.providers[id]!.models = { ...provider.models, [model]: { ...provider.models?.[model], disabled: false } }
    if (!await verifyConfiguredModel(spec, config, auth, verificationOutput(form))) { form.say(tr("Nothing saved. Edit the settings above or retry.", "尚未保存，可以修改配置或重试。", "未保存です。設定を編集するか再試行してください。")); continue }
    // At the start there is nothing to switch from
    const save = options.startup ? "default" : await choose(form, tr("Connected", "连接成功", "接続しました"), [
      { value: "save", label: tr("Save without switching", "保存，不切换", "切り替えずに保存") },
      { value: "switch", label: tr("Save, and use it in this session", "保存，并在当前会话使用", "保存して、このセッションで使う") },
      { value: "default", label: tr("Save, and use it from now on", "保存，以后都使用它", "保存して、今後も使う") },
      { value: "cancel", label: tr("Cancel without saving", "取消，不保存", "保存せず中止") },
    ])
    if (save === "cancel") return undefined
    if (save === "default") config.model = spec
    try { saveAuth(auth); saveConfig(config) } catch (error) { saveAuth(oldAuth); throw error }
    form.say(tr(`Ready · ${spec}`, `已就绪 · ${spec}`, `準備完了 · ${spec}`))
    return save === "save" ? undefined : spec
  }
}

/** Discovery is a read, not a provider edit or a paid connection test. Keep its results
 * in this form so adding several models does not repeat credentials or network discovery.
 * A saved record preserves its limits/profile; switching is a separate explicit outcome. */
export async function addProviderModels(form: Form): Promise<string | undefined> {
  let config = loadConfig()
  const auth = loadAuth()
  const available = resolveProviders({ config, auth }).filter(p => config.providers?.[p.id] || p.source !== "none" || p.noKey)
  if (!available.length) {
    form.say(uiText("Add a provider connection first.", "请先添加厂商连接。", "先に接続を追加してください。"))
    return undefined
  }
  const id = await choose(form, uiText("Add models from provider", "从厂商添加模型", "接続からモデルを追加"), [
    ...available.map(p => ({ value: p.id, label: p.id, description: p.baseURL ?? p.type })),
    { value: "__back__", label: uiText("Back", "返回", "戻る") },
  ])
  if (id === "__back__") return undefined
  const effective = available.find(p => p.id === id)!
  form.say(uiText("Asking for the list of models…", "正在获取模型列表…", "モデル一覧を取得中…"))
  const found = effective.apiKey || effective.noKey ? await discoverModels({ type: effective.type, apiKey: effective.apiKey ?? "", baseURL: effective.baseURL, keyHeader: effective.keyHeader }) : undefined
  if (!found) form.say(uiText("No list available; enter the model ID.", "无法获取列表，请输入模型 ID。", "一覧を取得できません。モデル ID を入力してください。"))
  else if (found.dropped || found.truncated) form.say(uiText("Some results were filtered or omitted; manual model IDs are always accepted.", "部分结果已过滤或省略，仍可手动输入模型 ID。", "一部の結果は省略されています。モデル ID は手入力も可能です。"))
  for (;;) {
    config = loadConfig()
    const provider = config.providers?.[id] ?? { type: effective.type }
    const candidates = [...new Set([...(found?.models ?? []), ...Object.keys(provider.models ?? {})])]
    const picked = await choose(form, uiText("Choose a model to add", "选择要添加的模型", "追加するモデルを選択"), [
      ...candidates.map(model => ({ value: `model:${model}`, label: model, current: provider.models?.[model] ? uiText("Saved", "已保存", "保存済み") : undefined })),
      { value: "__manual__", label: uiText("Enter model ID…", "手动输入模型 ID…", "モデル ID を入力…") },
      { value: "__back__", label: uiText("Back", "返回", "戻る") },
    ])
    if (picked === "__back__") return undefined
    const model = picked === "__manual__" ? (await form.ask(uiText("Model ID:", "模型 ID：", "モデル ID："))).trim() : picked.slice("model:".length)
    if (!model) continue
    const spec = `${id}/${model}`
    const record = { ...provider.models?.[model], disabled: false }
    const draft = { ...config, providers: { ...config.providers, [id]: { ...provider, models: { ...provider.models, [model]: record } } } }
    for (;;) {
      const action = await choose(form, spec, [
        { value: "save", label: uiText("Save without switching", "保存，不切换", "切り替えずに保存") },
        { value: "another", label: uiText("Save & add another", "保存并继续添加", "保存して次を追加") },
        { value: "switch", label: uiText("Save & switch now", "保存并切换当前对话", "保存して今すぐ切り替え") },
        { value: "default", label: uiText("Save as default & switch", "设为默认并切换", "デフォルトに設定して切り替え") },
        { value: "limits", label: uiText("Edit token limits", "修改 token 上限", "トークン上限を編集") },
        { value: "test", label: uiText("Test connection (sends a request)", "测试连接（发送一次请求）", "接続テスト（リクエストを送信）") },
        { value: "cancel", label: uiText("Back without saving", "返回，不保存", "保存せず戻る") },
      ], "save")
      if (action === "cancel") break
      if (action === "test") { await verifyConfiguredModel(spec, draft, auth, verificationOutput(form)); continue }
      if (action === "limits") {
        const current = buildRegistry({ config: draft, auth }).resolve(spec).info.limit
        const context = (await form.ask(uiText(`Context tokens [${current.context}]`, `上下文 token 数 [${current.context}]`, `コンテキスト token 数 [${current.context}]`))).trim()
        const output = (await form.ask(uiText(`Maximum output tokens [${current.output}]`, `最大输出 token 数 [${current.output}]`, `最大出力 token 数 [${current.output}]`))).trim()
        if (context || output) {
          const limit = { context: Number(context || current.context), output: Number(output || current.output) }
          if (![limit.context, limit.output].every(n => Number.isSafeInteger(n) && n > 0) || limit.output > limit.context) {
            form.say(uiText("Use positive integers; output must not exceed context.", "请填写正整数，输出不能超过上下文。", "正の整数を入力。出力はコンテキスト以下。"))
            continue
          }
          record.limit = limit
        }
        continue
      }
      if (action === "default" || action === "switch") {
        const small = windowTooSmall(spec, await buildRegistry({ config: draft, auth }).probe(spec))
        if (small) { form.say(small); continue }
      }
      if (action === "default") draft.model = spec
      saveConfig(draft)
      form.say(uiText(`Saved model: ${spec}`, `已保存模型：${spec}`, `モデルを保存しました: ${spec}`))
      if (action === "another") break
      return action === "switch" || action === "default" ? spec : undefined
    }
  }
}

export async function manageProviders(form: Form): Promise<string | undefined> {
  const config = loadConfig()
  const auth = loadAuth()
  const providers = resolveProviders({ config, auth, includeDisabled: true })
  const action = await choose(form, uiText("Manage connections", "管理连接", "接続の管理"), [
    {value:"add",label:uiText("Add provider", "添加厂商", "追加")},
    {value:"add-model",label:uiText("Add models from its list", "从厂商列表添加模型", "一覧からモデルを追加")},
    {value:"switch",label:uiText("Switch model", "切换模型", "モデル切替")},
    {value:"edit",label:uiText("Edit provider", "编辑厂商", "編集")},
    {value:"model",label:uiText("Manage models", "管理模型", "モデル管理")},
    {value:"test",label:uiText("Test connection", "测试连接", "接続テスト")},
    {value:"disable",label:uiText("Disable provider", "禁用厂商", "無効化")},
    {value:"enable",label:uiText("Enable provider", "启用厂商", "有効化")},
    {value:"key-clear",label:uiText("Remove saved key", "删除已存密钥", "保存キーを削除")},
    {value:"delete",label:uiText("Delete provider", "删除厂商", "接続を削除")},
    {value:"back",label:uiText("Back", "返回", "戻る")},
  ])
  if (action === "back" || !action) return undefined
  if (action === "add") return configureProvider(form)
  if (action === "add-model") return addProviderModels(form)
  if (action === "switch" || action === "test") {
    const candidates = providers.filter(p => !p.disabled).flatMap(p => Object.entries(p.models ?? {}).filter(([, m]) => !m.disabled).map(([id]) => `${p.id}/${id}`))
    const selected = await choose(form, uiText("Choose a model", "选择模型", "モデルを選択"), [...candidates.map(value => ({ value, label: value })), { value: "manual", label: uiText("Enter model ID…", "手动输入模型 ID…", "モデル ID を入力…") }])
    const spec = selected === "manual" ? (await form.ask(uiText("provider/model:", "provider/model：", "provider/model："))).trim() : selected
    if (action === "test") { await verifyModel(spec, undefined, verificationOutput(form)); return undefined }
    return spec
  }
  const saved = providers.filter(p => config.providers?.[p.id])
  if (!saved.length) { form.say(uiText("No saved providers. Add a connection first.", "没有已保存的厂商，请先添加连接。", "保存済みの接続がありません。")); return undefined }
  const id = await choose(form, uiText("Provider", "厂商", "プロバイダー"), saved.map(p => ({
    value: p.id,
    label: p.id,
    current: p.disabled ? uiText("disabled", "已禁用", "無効") : protocolName(p.type),
    description: `${p.baseURL ?? uiText("the usual address", "默认地址", "既定のアドレス")} · ${p.noKey ? uiText("no key needed", "不需要密钥", "キー不要") : p.source === "none" ? uiText("no key", "没有密钥", "キーなし") : p.source === "env" ? uiText("key from the environment", "密钥来自环境变量", "キーは環境変数") : uiText("key saved", "密钥已保存", "キー保存済み")}`,
  })))
  if (action === "edit") return configureProvider(form, id)
  const provider = config.providers?.[id]
  if (!provider) throw new Error(uiText("Edit this provider first to create a saved configuration.", "请先编辑该厂商以创建已保存的配置。", "先にこのプロバイダーを編集して設定を保存してください。"))
  if (action === "key-clear") {
    if (await form.ask(uiText(
      `Type ${id} to remove its saved key (one in the environment stays):`,
      `输入 ${id} 以删除已保存的密钥（不影响环境变量中的密钥）：`,
      `${id} と入力すると保存済みキーを削除します（環境変数の認証情報には影響しません）：`,
    )) !== id) return undefined
    delete auth[id]
    if (!provider.noKey) provider.disabled = true
  } else if (action === "delete") {
    if (await form.ask(uiText(`Type ${id} to delete its settings and saved key:`, `输入 ${id} 以删除其设置和已保存的密钥：`, `${id} と入力すると設定と保存済みキーを削除します：`)) !== id) return undefined
    delete config.providers![id]; delete auth[id]
  } else if (action === "disable" || action === "enable") provider.disabled = action === "disable"
  else if (action === "model") {
    const selected = await choose(form, uiText("Models", "模型", "モデル"), [...Object.keys(provider.models ?? {}).map(value => ({ value, label: value })), { value: "__new__", label: uiText("Add model…", "添加模型…", "モデルを追加…") }])
    const model = selected === "__new__" ? (await form.ask(uiText("Model ID:", "模型 ID：", "モデル ID："))).trim() : selected
    if (!model) throw new Error(uiText("Model ID required.", "请输入模型 ID。", "モデル ID が必要です。"))
    const op = selected === "__new__" ? "add" : await choose(form, uiText("Model action", "模型操作", "モデル操作"), [
      { value: "edit", label: uiText("Edit ID / limits", "编辑 ID / 上下文限制", "ID / 上限を編集") },
      { value: "enable", label: uiText("Enable", "启用", "有効化") },
      { value: "disable", label: uiText("Disable", "禁用", "無効化") },
      { value: "delete", label: uiText("Delete", "删除", "削除") },
    ])
    provider.models ??= {}
    if (op === "edit") {
      const nextID = (await form.ask(uiText(`Model ID [${model}]:`, `模型 ID [${model}]：`, `モデル ID [${model}]：`))).trim() || model
      if (nextID !== model && provider.models[nextID]) throw new Error(uiText("Target model ID already exists.", "目标模型 ID 已存在。", "変更先のモデル ID は既に存在します。"))
      const record = { ...provider.models[model] }
      const effectiveLimit = buildRegistry({ config: { ...config, providers: { ...config.providers, [id]: { ...provider, disabled: false, noKey: true, models: { ...provider.models, [model]: { ...record, disabled: false } } } } }, auth }).resolve(`${id}/${model}`).info.limit
      const context = (await form.ask(uiText(`Context tokens [${effectiveLimit.context}]:`, `上下文 token 数 [${effectiveLimit.context}]：`, `コンテキスト token 数 [${effectiveLimit.context}]：`))).trim()
      const output = (await form.ask(uiText(`Output tokens [${effectiveLimit.output}]:`, `输出 token 数 [${effectiveLimit.output}]：`, `出力 token 数 [${effectiveLimit.output}]：`))).trim()
      if (context || output) {
        const limit = { context: Number(context || effectiveLimit.context), output: Number(output || effectiveLimit.output) }
        if (!Object.values(limit).every(n => Number.isSafeInteger(n) && n > 0) || limit.output > limit.context) throw new Error(uiText("Use positive context/output limits with output no greater than context.", "上下文和输出上限必须为正整数，且输出不得超过上下文。", "コンテキストと出力の上限は正の整数で、出力はコンテキスト以下にしてください。"))
        record.limit = limit
      }
      delete provider.models[model]; provider.models[nextID] = record
      if (config.model === `${id}/${model}`) config.model = `${id}/${nextID}`
    } else if (op === "delete") delete provider.models[model]
    else if (["add", "disable", "enable"].includes(op)) provider.models[model] = { ...provider.models[model], disabled: op === "disable" }
    else throw new Error(uiText("Unknown model action.", "未知的模型操作。", "不明なモデル操作です。"))
    if (config.model === `${id}/${model}` && ["delete", "disable"].includes(op)) delete config.model
  } else throw new Error(uiText("Unknown action.", "未知操作。", "不明な操作です。"))
  if ((action === "delete" || action === "disable" || action === "key-clear") && config.model?.startsWith(id + "/")) delete config.model
  const oldAuth = loadAuth()
  try { saveAuth(auth); saveConfig(config) } catch (error) { saveAuth(oldAuth); throw error }
  form.say(uiText("Saved. Environment overrides remain active until unset in your shell.", "已保存。环境变量仍会优先生效，直至在 Shell 中取消设置。", "保存しました。環境変数は Shell で解除するまで引き続き優先されます。"))
  return undefined
}
