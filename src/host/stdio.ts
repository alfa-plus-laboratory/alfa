/**
 * A session driven by another program: JSON lines in, JSON lines out, in Claude Code's
 * stream-json. Programs that keep such sessions already speak it, so alfa has no protocol of
 * its own and needs no bridge.
 *
 * Three promises a host builds on, and that every path here has to keep:
 *   - every control request gets an answer; an unanswered one costs the host its timeout
 *   - every turn ends with exactly one `result`, however it ends; the host shows the session
 *     as working until then
 *   - stdout has nothing but these lines
 *
 * ★ The session opens with the first line that needs it, not before. Its tools, its prompt
 *   and its limits can all come from the host, and the host sends them as the first lines.
 */
import { compactSession } from "./actions.ts"
import { HostRequests, asRecord, callOf, NobodyThereError, parseAnswers, permissionSuggestions, ruleSuggestion, toRules, type Json } from "./stream-requests.ts"
import { hostTools, hostToolsRequest } from "./host-tools.ts"
import { TurnQueue } from "./queue.ts"
import { commandTaskID, compactPart, encodeLine, errorKind, errorLine, handBack, reportOf, sessionUUID, syntheticText, toolUseID, typedContent, userLine, userUUID, wireUsage, wireUUID, type ErrorKind, type Line, type WireUsage } from "./stream-json.ts"
import { openSession } from "./session.ts"
import { SessionStream } from "./stream-session.ts"
import { outputFile, sweepTaskOutput, Tasks } from "./stream-tasks.ts"
import { changedInput, wireQuestion, wireTool, wireToolName, type ToolNaming, type WireQuestion } from "./stream-tools.ts"
import { Partials } from "./stream-partial.ts"
import type { HostOptions, HostSession, HostView, LimitCaps, TurnInput, TurnOutcome } from "./types.ts"
import type { UIEvent } from "../agent/events.ts"
import type { Attachment } from "../agent/user-message.ts"
import { uiText } from "../i18n/index.ts"
import { isReasoningEffort, REASONING_EFFORTS, type ModelInfo, type ReasoningEffort } from "../llm/types.ts"
import { observeUsage } from "../llm/usage.ts"
import type { PromptRequest } from "../permission/gate.ts"
import { fromWireMode, MODES, wireMode, type PermissionMode } from "../permission/mode.ts"
import type { Ruleset } from "../permission/rules.ts"
import { match } from "../permission/wildcard.ts"
import type { Checkpoints } from "../session/checkpoint.ts"
import type { AssistantMessage, ToolPart } from "../session/schema.ts"
import { Store } from "../session/store.ts"
import { kill as killCommand, list as listCommands, read as readCommand } from "../tool/bash/jobs.ts"
import { PermissionDeniedError, type Answer, type AskDecision, type Question } from "../tool/types.ts"
import { compact as compactNumber } from "../util/format.ts"
import { redact } from "../util/redact.ts"

export const CAPABILITIES = ["ask_user_question_unanswered_v1", "msg_lifecycle_v1", "alfa_partial_v1", "rewind_files_v1", "interrupt_send_now_v1"]

/** Terminal commands that make no sense here, or would change the session under the host */
const TERMINAL_ONLY = new Set(["access", "agents", "jobs", "detail", "ssh", "permission", "view", "language", "think", "effort", "agentflow", "model", "setting", "settings", "resume", "cache-hit", "debugger", "mcp", "trust", "upgrade", "history-clean", "rewind", "reset", "clear", "exit", "quit", "help"])

export interface DriveOptions {
  /** What the command line and the configuration say. The host's first lines may add to it */
  session: HostOptions
  /** Lines of stdin, or the one prompt of a run without a driver */
  input: { lines: AsyncIterator<string> } | { prompt: string }
  output: LineOutput
  version: string
  /** The mode `dontAsk`: what would be asked is refused */
  dontAsk?: boolean
  /** Turns `/init …` into the prompt behind it */
  init?(note: string): string
}

export interface LineOutput {
  write(line: Line, options?: { droppable?: boolean }): void
  flush(timeoutMs?: number): Promise<void>
}

/**
 * Lines to a pipe. When the reader is slower than the model, lines wait here instead of in
 * the stream's buffer, and progress that is out of date by then is not sent at all.
 */
export class LineWriter implements LineOutput {
  private readonly waiting: string[] = []
  private blocked = false
  private gone = false
  private idle: Array<() => void> = []

  /** @param closed called once when the reader is gone */
  constructor(private readonly stream: NodeJS.WritableStream, closed: () => void = () => {}) {
    stream.on("error", () => {
      if (this.gone) return
      this.gone = true
      this.waiting.length = 0
      this.settle()
      closed()
    })
    stream.on("drain", () => {
      this.blocked = false
      while (!this.blocked && this.waiting.length > 0) this.blocked = !this.stream.write(this.waiting.shift()!)
      this.settle()
    })
  }

  write(line: Line, options: { droppable?: boolean } = {}): void {
    if (this.gone || (this.blocked && options.droppable)) return
    const text = `${encodeLine(line)}\n`
    if (this.blocked) this.waiting.push(text)
    else this.blocked = !this.stream.write(text)
  }

  /** Until everything is with the reader, or it doesn't take it for this long */
  async flush(timeoutMs = 5_000): Promise<void> {
    if (this.gone) return
    const sent = (async () => {
      if (this.blocked) await new Promise<void>((resolve) => this.idle.push(resolve))
      await new Promise<void>((resolve) => this.stream.write("", () => resolve()))
    })()
    await Promise.race([sent, new Promise<void>((resolve) => { setTimeout(resolve, timeoutMs).unref?.() })])
  }

  private settle(): void {
    if (this.blocked && !this.gone) return
    for (const resolve of this.idle.splice(0)) resolve()
  }
}

/** `--output-format json`: the result alone, once everything is over */
export class ResultWriter implements LineOutput {
  private result: Line | undefined

  constructor(private readonly stream: NodeJS.WritableStream) {}

  write(line: Line): void {
    if (line.type === "result" && line["origin"] === undefined) this.result = line
  }

  async flush(): Promise<void> {
    const { result } = this
    this.result = undefined
    if (result) await new Promise<void>((resolve) => this.stream.write(`${encodeLine(result)}\n`, () => resolve()))
  }
}

interface Turn {
  /** The host's ids of the messages it answers */
  ids: string[]
  startedAt: number
  apiMs: number
  requests: number
  usage: WireUsage
  /** Text of the last answer */
  text: string[]
  failed: boolean
  /** The last thing the session had to say about itself */
  notice?: string
}

const newTurn = (): Turn => ({ ids: [], startedAt: Date.now(), apiMs: 0, requests: 0, usage: wireUsage(undefined, false), text: [], failed: false })

interface ModelUsage {
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
  webSearchRequests: number
  costUSD: number
}

export class Driver {
  private host: HostSession | undefined
  private queue: TurnQueue | undefined
  private failure: string | undefined
  private closed: Promise<void> | undefined
  private readonly requests = new HostRequests((line) => this.send(line))
  private readonly naming: ToolNaming
  private readonly main: SessionStream
  private readonly partials: Partials
  private readonly tasks: Tasks
  private readonly agents = new Map<string, SessionStream>()

  /** Messages that came while something was running, in order */
  private readonly waiting: Array<TurnInput & { id: string }> = []
  private readonly seen = new Set<string>()
  /** What to show of a message whose text for the model is an expansion of it */
  private readonly echoes = new Map<string, string>()
  private turn = newTurn()
  private lastResult: Line | undefined
  /** Lines that need a `result` behind them were sent outside a turn */
  private owesResult = false
  private marked = false
  private command: string[] | undefined

  private dontAsk: boolean
  /** Lines before the session is open */
  private caps: LimitCaps = {}
  private readonly rules: Ruleset = []
  private readonly questions = new Map<string, Promise<Map<string, Answer>>>()
  /** Calls the host has changed and allowed: the model sends them again, and they pass once */
  private readonly allowed = new Set<string>()
  private readonly modelUsage: Record<string, ModelUsage> = {}
  private readonly models = new Map<string, ModelInfo | undefined>()
  private lastInit = ""
  private stopUsage = (): void => {}

  constructor(private readonly options: DriveOptions) {
    this.dontAsk = options.dontAsk ?? false
    this.naming = {
      cwd: options.session.cwd,
      taskID: (job) => this.tasks.taskID(job),
      command: (part) => ({ id: commandTaskID(part.id), file: outputFile(part) }),
    }
    const cacheInInput = (message: AssistantMessage) => this.modelInfo(`${message.providerID}/${message.modelID}`)?.cacheInInput ?? true
    this.main = new SessionStream({
      naming: this.naming, cacheInInput, send: (line) => this.send(line),
      contextTokens: () => this.host?.meter.snapshot.used ?? 0,
    })
    this.partials = new Partials((line) => this.send(line, true), this.naming)
    this.tasks = new Tasks(
      { agents: () => this.host?.agents() ?? [], commands: () => listCommands(), output: async (id) => (await readCommand(id, 0, "user")).output },
      (line) => this.send(line),
      (task, event) => {
        let stream = this.agents.get(task.job)
        if (!stream) {
          stream = new SessionStream({ naming: this.naming, cacheInInput, send: (line) => this.send(line), extra: { parent_tool_use_id: task.call, agent_id: task.id } })
          this.agents.set(task.job, stream)
        }
        stream.handle(event)
      },
    )
  }

  // ───────────────────────────────────────────── Start and end

  async run(): Promise<number> {
    sweepTaskOutput()
    const { input } = this.options
    if ("prompt" in input) {
      this.requests.hangUp()
      await this.open().catch(() => {})
      if (this.host) this.submit({ id: crypto.randomUUID(), text: input.prompt })
    } else {
      await this.read(input.lines)
      // Whoever could answer is gone, and a turn must not wait for that
      this.requests.hangUp()
    }
    if (this.failure !== undefined) {
      process.stderr.write(`${redact(this.failure)}\n`)
      await this.close()
      return 1
    }
    const outcome = await this.queue?.drain()
    await this.close()
    return outcome?.interrupted ? 130 : this.lastResult?.["is_error"] === true ? 1 : 0
  }

  /** Safe to call at any time, and again. The lines about it still go out */
  close(): Promise<void> {
    return (this.closed ??= (async () => {
      this.requests.hangUp()
      this.host?.interrupt()
      await this.host?.close()
      await this.queue?.idle()
      // The turn that was running has ended with its result by now; its jobs end here
      this.tasks.sync()
      await this.tasks.close()
      this.partials.stop()
      this.stopUsage()
      await this.options.output.flush()
    })())
  }

  private async read(lines: AsyncIterator<string>): Promise<void> {
    let order: Promise<void> = Promise.resolve(), failed = (): void => {}
    const stop = new Promise<"stop">((resolve) => { failed = () => resolve("stop") })
    while (true) {
      const next = await Promise.race([lines.next(), stop])
      if (next === "stop" || next.done) break
      const message = parseLine(next.value)
      if (!message) continue
      // An answer is what the lines before it may be waiting for
      if (message["type"] === "control_response") {
        this.requests.answer(asRecord(message["response"]))
        continue
      }
      order = order.then(() => this.receive(message)).catch((error: unknown) => {
        this.failure ??= describe(error)
      }).then(() => { if (this.failure !== undefined) failed() })
    }
    await order
  }

  private opening: Promise<HostSession> | undefined

  private open(): Promise<HostSession> {
    return (this.opening ??= this.start().catch((error: unknown) => {
      this.failure = describe(error)
      throw error
    }))
  }

  private async start(): Promise<HostSession> {
    const host = await openSession(this.options.session, this.view())
    this.host = host
    this.stopUsage = observeUsage((record) => {
      if (record.execution === undefined || record.execution.requestKind === "main") this.turn.apiMs += record.elapsedMs
      if (!record.tokens) return
      const usage = wireUsage(record.tokens, record.cacheInInput)
      const total = this.modelUsage[`${record.model.providerID}/${record.model.modelID}`] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0 }
      total.inputTokens += usage.input_tokens
      total.outputTokens += usage.output_tokens
      total.cacheReadInputTokens += usage.cache_read_input_tokens
      total.cacheCreationInputTokens += usage.cache_creation_input_tokens
    })
    host.onLiveChange(() => this.tasks.sync())
    this.applyCaps()
    this.queue = new TurnQueue(host, {
      take: () => this.waiting.shift(),
      prepare: (item) => this.prepare(item),
      start: (item) => {
        this.turn = newTurn()
        this.init()
        if (item?.id) this.begin(item.id)
      },
      end: (_item, outcome) => this.finishTurn(outcome),
      settled: () => this.payResult(),
      failed: (error) => {
        this.failTurn(describe(error))
        this.payResult()
      },
    }, { compactWhenIdle: !("prompt" in this.options.input) })
    return host
  }

  // ───────────────────────────────────────────── Lines in

  private async receive(message: Json): Promise<void> {
    if (message["type"] === "user") {
      await this.open()
      const item = userInput(message)
      if (item && !this.seen.has(item.id)) this.submit(item)
      return
    }
    if (message["type"] !== "control_request") return
    const id = String(message["request_id"] ?? ""), request = asRecord(message["request"])
    try {
      const response = await this.control(String(request["subtype"] ?? ""), request)
      this.send({ type: "control_response", response: { subtype: "success", request_id: id, response: response ?? {} } })
      if (request["subtype"] === "initialize") this.init()
    } catch (error) {
      this.send({ type: "control_response", response: { subtype: "error", request_id: id, error: describe(error) } })
    }
  }

  private submit(item: TurnInput & { id: string }): void {
    this.seen.add(item.id)
    this.waiting.push(item)
    // A reader learns first which session the lines belong to
    if (this.lastInit === undefined) this.init()
    this.lifecycle(item.id, "queued")
    this.queue!.wake()
  }

  private async control(subtype: string, request: Json): Promise<Json | undefined> {
    switch (subtype) {
      case "initialize":
        return this.initialize(request)
      case "apply_flag_settings":
        return this.applySettings(asRecord(request["settings"]))
      case "rename_session":
        return this.rename(String(request["title"] ?? ""))
      case "cancel_async_message": {
        const at = this.waiting.findIndex((item) => item.id === request["message_uuid"])
        const [item] = at < 0 ? [] : this.waiting.splice(at, 1)
        if (item) this.lifecycle(item.id, "cancelled")
        return { cancelled: item !== undefined }
      }
      case "get_usage":
        return { rate_limits_available: false }
      case "interrupt":
        // Nothing can be running before the session is open
        if (this.host) this.interrupt(request)
        return {}
      case "set_permission_mode":
        return this.setMode(String(request["mode"] ?? ""))
      case "set_model":
        return this.setModel(await this.open(), request["model"])
      case "set_max_thinking_tokens": {
        const host = await this.open(), tokens = request["max_thinking_tokens"]
        host.setThinking(tokens !== 0)
        return {}
      }
      case "get_context_usage":
        return contextUsage(await this.open())
      case "mcp_status":
        return { mcpServers: this.mcpServers(await this.open()) }
      case "rewind_files":
        return this.rewind(await this.open(), String(request["user_message_id"] ?? ""), request["dry_run"] === true)
      case "background_tasks":
        if (request["tool_use_id"] === undefined) throw new Error("not supported")
        // A command decides at its start whether it runs in the background
        return { backgrounded: false }
      case "stop_task":
        return this.stopTask(await this.open(), String(request["task_id"] ?? ""))
      default:
        throw new Error("not supported")
    }
  }

  // ───────────────────────────────────────────── Requests of the host

  private async initialize(request: Json): Promise<Json> {
    const { session } = this.options, append = request["appendSystemPrompt"], tools = hostToolsRequest(request)
    if (typeof append === "string" && append.length > 0) {
      session.appendSystemPrompt = [this.options.session.appendSystemPrompt, append].filter(Boolean).join("\n\n")
    }
    if (tools && !this.opening) {
      session.tools = [...(session.tools ?? []), ...await hostTools(
        tools,
        async (server, message, options) => (await this.requests.ask({ subtype: "mcp_message", server_name: server, message }, options))["mcp_response"],
        (server, why) => warn(`MCP server "${server}" of the host: ${why}`),
      )]
      this.hostServers = tools.servers
    } else if (tools) warn("The tools of the host came after the session had started and are not used.")
    const host = await this.open()
    return {
      models: this.modelList(host),
      commands: this.commands(host),
      agents: [],
      capabilities: CAPABILITIES,
    }
  }

  private hostServers: string[] = []

  private modelList(host: HostSession): Json[] {
    const current = host.spec(), specs = host.models.choices()
    // What servers have said about themselves since
    this.models.clear()
    return [...new Set(specs.includes(current) ? specs : [current, ...specs])].map((spec) => {
      const info = this.modelInfo(spec)
      const efforts = (info as { efforts?: readonly string[] } | undefined)?.efforts ?? REASONING_EFFORTS
      return {
        value: spec,
        displayName: spec.slice(spec.indexOf("/") + 1),
        description: info ? uiText(`${compactNumber(info.limit.context)} context`, `${compactNumber(info.limit.context)} 上下文`, `コンテキスト ${compactNumber(info.limit.context)}`) : "",
        supportedEffortLevels: [...efforts],
        images: info?.images !== false,
      }
    })
  }

  private modelInfo(spec: string): ModelInfo | undefined {
    if (!this.models.has(spec)) {
      let info: ModelInfo | undefined
      try { info = this.options.session.registry.resolve(spec).info } catch { /* a model of an earlier configuration */ }
      this.models.set(spec, info)
    }
    return this.models.get(spec)
  }

  private commands(host: HostSession): Json[] {
    return [
      { name: "compact", description: uiText("Summarise the conversation to free up context", "压缩对话，腾出上下文", "会話を要約してコンテキストを空ける"), argumentHint: uiText("[what to keep]", "[要保留什么]", "[残す内容]") },
      ...(this.options.init ? [{ name: "init", description: uiText("Write an AGENTS.md for this project", "为此项目编写 AGENTS.md", "このプロジェクトの AGENTS.md を書く"), argumentHint: uiText("[note]", "[说明]", "[メモ]") }] : []),
      { name: "context", description: uiText("What fills the context", "上下文占用情况", "コンテキストの内訳"), argumentHint: "" },
      ...host.skillSet().skills.map((one) => ({ name: one.name, description: one.description, argumentHint: "" })),
    ]
  }

  private init(): void {
    const host = this.host
    if (!host) return
    const line: Line = {
      type: "system", subtype: "init", session_id: sessionUUID(host.session.id), cwd: host.cwd, model: host.spec(), permissionMode: wireMode(host.gate.permissionMode, this.dontAsk),
      claude_code_version: this.options.version,
      tools: host.toolIDs().map(wireToolName), mcp_servers: this.mcpServers(host),
      slash_commands: this.commands(host).map((one) => one["name"]), skills: host.skillSet().skills.map((one) => one.name),
      agents: ["general"], capabilities: CAPABILITIES,
    }
    // Once at the start, and again when something in it has changed
    const text = JSON.stringify(line)
    if (text === this.lastInit) return
    this.lastInit = text
    this.saidMode = String(line["permissionMode"])
    this.send(line)
  }

  private mcpServers(host: HostSession): Json[] {
    const states: Record<string, string> = { ready: "connected", failed: "failed", untrusted: "needs-auth", disabled: "disabled" }
    return [
      ...this.hostServers.map((name) => ({ name, status: "connected" })),
      ...host.mcpStatuses().map((one) => ({ name: one.name, status: states[one.state] ?? "pending", ...(one.why ? { error: redact(one.why) } : {}) })),
    ]
  }

  /** Settings the session doesn't have are ignored: hosts send one set to every engine */
  private async applySettings(settings: Json): Promise<Json> {
    const problems: string[] = []
    // The host puts its own name in front of the key
    const own = Object.keys(settings).find((key) => /alfa$/i.test(key))
    if (own !== undefined) {
      const wanted = asRecord(settings[own])
      const number = (key: string): number | undefined => {
        const value = Number(wanted[key])
        return Number.isFinite(value) && value > 0 ? value : undefined
      }
      const context = number("contextWindow"), output = number("maxOutputTokens"), percent = number("compactAt")
      this.caps = {
        ...(context !== undefined ? { context: Math.floor(context) } : {}), ...(output !== undefined ? { output: Math.floor(output) } : {}),
        ...(percent !== undefined && percent < 100 ? { compactPercent: percent } : {}),
      }
      const problem = this.applyCaps()
      if (problem) problems.push(problem)
    }
    if ("effortLevel" in settings) {
      const level = settings["effortLevel"]
      const known = level === null || level === undefined || level === "none" || isReasoningEffort(level)
      if (!known) throw new Error(`Unknown effort level "${String(level)}".`)
      const { session } = this.options
      if (this.host) setEffort(this.host, level as Effort)
      else if (level === "none") Object.assign(session, { thinking: false, effort: isReasoningEffort("none") ? "none" : null })
      else session.effort = (level as ReasoningEffort | null | undefined) ?? null
    }
    const permissions = asRecord(settings["permissions"])
    if (["ask", "allow", "deny"].some((key) => Array.isArray(permissions[key]))) {
      const host = await this.open()
      if (!applyRules(host, permissions)) throw new Error("permission rules are not supported")
    }
    if (problems.length > 0) warn(problems.join(" "))
    return problems.length > 0 ? { warnings: problems } : {}
  }

  /** A limit that leaves no room to work is reported, not applied */
  private applyCaps(): string | undefined {
    return this.host && Object.keys(this.caps).length > 0 ? this.host.models.cap(this.caps) : undefined
  }

  private async rename(title: string): Promise<Json> {
    const text = title.replaceAll(/\s+/g, " ").trim().slice(0, 200)
    if (text.length === 0) throw new Error("a title is needed")
    const { session } = this.options
    // A process may be started for this alone: then no session is opened and nothing asked
    if (!this.opening && session.sessionID !== undefined && !session.fork) {
      const store = new Store()
      try { store.renameSession(session.sessionID, text) } finally { store.close() }
      return {}
    }
    const { store, session: { id }, cwd } = await this.open()
    if (!store.getSession(id)) store.createSession(id, cwd)
    store.renameSession(id, text)
    return {}
  }

  private async setMode(name: string): Promise<Json> {
    const wanted = fromWireMode(name)
    if (!wanted || !offered(wanted.mode)) throw new Error(`permission mode "${name}" is not supported`)
    const host = await this.open()
    if (host.gate.permissionMode !== wanted.mode) await host.setMode(wanted.mode)
    this.dontAsk = wanted.dontAsk
    this.saidMode = undefined
    this.sayMode()
    return {}
  }

  private saidMode: string | undefined

  /** Also when it wasn't the host that changed it: an approved plan ends plan mode */
  private sayMode(): void {
    const mode = wireMode(this.host!.gate.permissionMode, this.dontAsk)
    if (mode === this.saidMode) return
    this.saidMode = mode
    this.send({ type: "system", subtype: "status", status: null, permissionMode: mode })
  }

  private setModel(host: HostSession, raw: unknown): Json {
    const known = host.models.choices(), start = this.options.session.model.spec
    const wanted = typeof raw === "string" && raw !== "" && raw !== "default" ? raw : start
    const current = host.spec(), provider = current.slice(0, current.indexOf("/"))
    // A bare name stays with the provider in use; a model's own name may contain a slash
    const spec = known.includes(wanted) || wanted === start ? wanted : known.includes(`${provider}/${wanted}`) || !wanted.includes("/") ? `${provider}/${wanted}` : wanted
    const problem = host.models.switch(spec, false)
    if (problem) throw new Error(problem)
    return {}
  }

  private async rewind(host: HostSession, id: string, dryRun: boolean): Promise<Json> {
    const { checkpoints } = host as HostSession & { checkpoints?: Checkpoints }
    if (!checkpoints) throw new Error("not supported")
    const message = host.store.listAll(host.session.id).find(({ info }) => info.role === "user" && userUUID(info) === id)
    if (!message) throw new Error(`No message ${id} in this session.`)
    if (!dryRun && this.queue?.busy()) throw new Error(uiText("Stop the current turn first.", "请先停止当前这一轮。", "先に現在のターンを停止してください。"))
    const result = await checkpoints.rewind(host.session.id, message.info.id, { dryRun })
    return { canRewind: true, filesChanged: result.filesChanged, skipped: result.skipped.map(({ path, reason }) => ({ path, reason })) }
  }

  private async stopTask(host: HostSession, id: string): Promise<Json> {
    this.tasks.sync()
    const task = this.tasks.byID(id)
    if (!task) throw new Error(`No task ${id}.`)
    if (!task.over) await (task.kind === "local_agent" ? host.suspendAgent(task.job) : killCommand(task.job, "user"))
    this.tasks.sync()
    return {}
  }

  private interrupt(request: Json): void {
    const host = this.host!, sendNow = request["send_now"] === true
    host.interrupt()
    // Subagents would go on, and wake the session again with their reports: that is not what
    // "stop" means. A command in the background is a server somebody may still be using
    if (!sendNow && request["spare_background_tasks"] !== true) void host.killAgents().catch((error: unknown) => warn(describe(error)))
    // A message the turn had taken but not answered yet
    if (sendNow && this.waiting.length === 0) this.queue?.wake()
  }

  // ───────────────────────────────────────────── Turns

  private begin(id: string): void {
    this.turn.ids.push(id)
    this.lifecycle(id, "started")
  }

  /**
   * Between two steps the model can take in what was said meanwhile. Not earlier: until then
   * the message can still be taken back.
   */
  private interject(): void {
    while (this.waiting.length > 0 && !slashName(this.waiting[0]!.text)) {
      if (!this.host!.steer(this.waiting[0]!)) return
      this.begin(this.waiting.shift()!.id)
    }
  }

  private finishTurn(outcome: TurnOutcome): void {
    const { turn } = this, verdict = outcome.verdict ?? "answered"
    const failed = !outcome.interrupted && (outcome.error !== undefined || verdict !== "answered")
    if (failed && !turn.failed) {
      this.failTurn(outcome.error ?? turn.notice ?? verdictText(verdict), verdict === "truncated" ? "max_output_tokens" : verdict === "context-too-small" ? "context_overflow" : undefined)
    }
    this.result({
      subtype: outcome.interrupted ? "error_during_execution" : verdict === "step-limit" ? "error_max_turns" : "success",
      is_error: failed || outcome.interrupted === true,
      ...(verdict === "answered" ? {} : { terminal_reason: verdict }),
    })
  }

  private failTurn(text: string, kind?: ErrorKind): void {
    this.turn.failed = true
    this.turn.text = [text]
    this.send(errorLine(crypto.randomUUID(), kind ?? errorKind({ message: text }), redact(text), Date.now()))
    this.owesResult = true
  }

  private result(fields: Json): void {
    const { turn } = this
    this.tasks.sync()
    for (const id of turn.ids) this.lifecycle(id, "completed")
    const line: Line = {
      type: "result", ...fields, duration_ms: Date.now() - turn.startedAt, duration_api_ms: Math.round(turn.apiMs), num_turns: turn.requests,
      result: turn.text.join("\n\n"), stop_reason: null, total_cost_usd: 0, usage: turn.usage, modelUsage: structuredClone(this.modelUsage), permission_denials: [],
      ...(turn.ids.length > 0 ? { user_message_uuid: turn.ids[0], user_message_uuids: turn.ids } : {}),
    }
    this.owesResult = false
    this.lastResult = line
    this.send(line)
    this.turn = newTurn()
  }

  /** A host shows the session as working from the first line of a conversation to a result */
  private payResult(): void {
    if (!this.owesResult) return
    const before = this.lastResult
    this.result({ subtype: "success", is_error: this.turn.failed, ...(this.turn.failed ? {} : { origin: { kind: "task-notification" } }) })
    // The outcome of the run is that of its last real turn
    if (this.lastResult?.["is_error"] !== true) this.lastResult = before
  }

  // ───────────────────────────────────────────── Slash commands

  private async prepare(item: TurnInput): Promise<TurnInput | undefined> {
    const name = slashName(item.text), host = this.host!
    if (!name) return item
    const args = item.text.slice(name.length + 1).trim()
    const expand = (text: string): TurnInput => {
      if (item.id) this.echoes.set(item.id, commandEcho(name, args))
      return { ...item, text }
    }
    if (name === "init" && this.options.init) return expand(this.options.init(args))
    const skill = host.skillSet().skills.find((one) => one.name === name)
    if (skill) return expand(`Open the skill "${name}" with the skill tool and follow it.${args ? `\n\n${args}` : ""}`)
    if (name !== "compact" && name !== "context" && !TERMINAL_ONLY.has(name)) return item

    this.turn = newTurn()
    if (item.id) this.begin(item.id)
    this.command = []
    this.owesResult = true
    this.send({ type: "user", uuid: item.id ?? crypto.randomUUID(), parent_tool_use_id: null, message: { role: "user", content: commandEcho(name, args) } })
    try {
      if (name === "compact") {
        const outcome = await compactSession(host, args ? { focus: args } : {})
        this.command.push(outcome.status === "done" ? uiText(`Compacted: ${outcome.folded} messages`, `Compacted：${outcome.folded} 条消息`, `Compacted：${outcome.folded} 件`)
          : outcome.status === "nothing" ? uiText("Nothing to compact yet.", "暂时没有可压缩的内容。", "まだ圧縮するものはありません。")
            : uiText(`Compaction failed: ${outcome.reason}`, `压缩失败：${outcome.reason}`, `圧縮に失敗しました：${outcome.reason}`))
      } else if (name === "context") {
        const { slices, used, limit } = host.measure()
        this.command.push([`${compactNumber(used)} / ${compactNumber(limit)}`, ...slices.filter((one) => one.tokens > 0).map((one) => `${one.key}: ${compactNumber(one.tokens)}`)].join("\n"))
      } else {
        this.command.push(uiText(`/${name} works in the terminal only.`, `/${name} 只能在终端里使用。`, `/${name} はターミナルでのみ使えます。`))
      }
    } finally {
      const text = this.command.join("\n")
      this.command = undefined
      this.send({ type: "user", uuid: crypto.randomUUID(), parent_tool_use_id: null, message: { role: "user", content: `<local-command-stdout>${redact(text)}</local-command-stdout>` } })
      this.turn.text = [text]
      this.result({ subtype: "success", is_error: false })
    }
    return undefined
  }

  // ───────────────────────────────────────────── The session's side

  private view(): HostView {
    return {
      event: (event) => this.event(event),
      subagentEvent: (job, event) => this.tasks.agentEvent(job, event),
      permission: (request, signal) => this.permission(request, signal),
      ask: (question, signal) => this.ask(question, signal),
      notice: ({ tone, text }) => {
        if (tone !== "warn" && tone !== "bad") return
        this.turn.notice = text
        warn(text)
      },
      reply: (text) => { if (this.command) this.command.push(text); else warn(text) },
    }
  }

  private event(event: UIEvent): void {
    this.partials.handle(event)
    this.main.handle(event)
    switch (event.type) {
      case "message.user": {
        const { message, parts } = event, typed = typedContent(parts)
        if (typed) this.send(userLine(message, this.echoes.get(message.clientID ?? "") ?? typed))
        else {
          const text = syntheticText(parts), done = reportOf(text)
          // Hosts add a report to the end they have already heard of
          if (done) this.tasks.sync()
          this.send({ ...userLine(message, done ? handBack(this.tasks.taskID(done.job) ?? done.job, done.report) : text), isSynthetic: true })
        }
        this.owesResult = true
        // Where it was started is what it stays: going on with it elsewhere changes nothing
        if (!this.marked && (!this.host?.continued || this.options.session.fork)) this.host?.store.markHosted(message.sessionID)
        this.marked = true
        break
      }
      case "message.start":
        this.owesResult = true
        this.turn.requests++
        this.turn.text = []
        break
      case "message.restart":
        this.turn.text = []
        break
      case "part.end":
        if (event.part.type === "text" && event.part.text.trim().length > 0) this.turn.text.push(event.part.text)
        break
      case "tool.state":
        this.tasks.call(event.part)
        // The id may come back with the next call
        if (event.part.state.status === "completed" || event.part.state.status === "error") this.questions.delete(event.part.callID)
        this.sayMode()
        break
      case "step.finish": {
        const info = this.modelInfo(this.host?.spec() ?? ""), usage = wireUsage(event.part.tokens, info?.cacheInInput ?? true)
        for (const key of Object.keys(usage) as Array<keyof WireUsage>) this.turn.usage[key] += usage[key]
        break
      }
      case "message.end":
        if (event.message.error) {
          this.turn.failed = true
          this.turn.text = [event.message.error.message]
        } else if (event.message.finish === "tool-calls") this.interject()
        break
      case "retry":
        // A server that is off is tried for minutes. The outcome comes as a line of its own
        this.send({
          type: "system", subtype: "api_retry", attempt: event.attempt, max_retries: event.maxAttempts - 1, retry_delay_ms: Math.round(event.delayMs),
          error_status: null, error: errorKind({ message: event.message }),
        })
        break
      case "compaction.start":
        this.send({ type: "system", subtype: "status", status: "compacting", written_at: new Date().toISOString() })
        break
      case "compaction.end":
        this.compacted(event)
        break
      default:
        break
    }
  }

  private compacted(event: Extract<UIEvent, { type: "compaction.end" }>): void {
    this.send({ type: "system", subtype: "status", status: null, compact_result: event.failed === undefined ? "success" : "failed", ...(event.failed === undefined ? {} : { compact_error: event.failed }) })
    if (event.failed !== undefined) return
    const stored = this.host!.store.listLive(event.sessionID).findLast(({ parts }) => compactPart(parts))
    const part = stored && compactPart(stored.parts)
    this.send({
      type: "system", subtype: "compact_boundary", uuid: part ? wireUUID(part.id) : crypto.randomUUID(),
      compact_metadata: { trigger: event.trigger, pre_tokens: event.tokensBefore, post_tokens: event.tokensAfter },
    })
    if (!stored || stored.info.role !== "user" || !part) return
    this.send({ ...userLine(stored.info, part.text), isSynthetic: true })
    this.owesResult = true
  }

  // ───────────────────────────────────────────── Questions to the host

  /** The call a request belongs to, once the host has seen its line */
  private async callFor(callID: string | undefined, job: unknown): Promise<ToolPart | undefined> {
    const stream = typeof job === "string" ? this.agents.get(job) : this.main
    return stream?.call(callID)
  }

  private async permission(request: PromptRequest, signal: AbortSignal | undefined): Promise<AskDecision> {
    const job = request.metadata?.["job"], target = request.patterns[0] ?? ""
    if (this.dontAsk) throw refuseUnasked(request)
    const part = await this.callFor(request.callID, job)
    if (signal?.aborted) return "reject"
    const input = part && "input" in part.state ? part.state.input : undefined
    const call = part ? wireTool(part.tool, input, this.naming) : callOf(request)
    if (part && this.allowed.delete(`${part.tool} ${JSON.stringify(input)}`)) return "once"
    if (this.ruled(request)) return "once"
    const suggestions = permissionSuggestions(request, call.name, { acceptEdits: offered("acceptEdits") })
    const reason = [...new Set(request.reasons ?? [])].join(" ")
    let response: Json
    try {
      response = await this.requests.ask({
        subtype: "can_use_tool", tool_name: call.name, tool_use_id: part ? toolUseID(part.id) : `toolu_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`,
        input: call.input, permission_suggestions: suggestions,
        ...(reason ? { decision_reason: reason } : {}),
        ...(request.permission.startsWith("path.") ? { blocked_path: target } : {}),
        ...(typeof job === "string" ? { agent_id: this.tasks.taskID(job) } : {}),
      }, signal ? { signal } : {})
    } catch (error) {
      if (signal?.aborted) return "reject"
      throw denied(request, error instanceof NobodyThereError ? nobody(request) : `Permission denied: the approval of ${request.permission} on "${target}" failed (${describe(error)}). It did not run. This is not a user rejection.`)
    }
    if (response["behavior"] !== "allow") {
      if (response["interrupt"] === true) this.host?.interrupt()
      const comment = String(response["message"] ?? "").trim()
      // With the comment on it the gate can word the refusal for whoever made the call
      throw Object.assign(denied(request, refusal(request, comment)), { comment })
    }
    const changed = changedInput(call.input, asRecord(response["updatedInput"]))
    if (changed && part) {
      // The tool holds the input it was called with. Running that one would do what the user
      // has just corrected, so the model sends the call again, and then it isn't asked about
      const next = { ...asRecord(input), ...changed }
      this.allowed.add(`${part.tool} ${JSON.stringify(next)}`)
      throw denied(request, `Permission denied for this input: the user changed the call. Nothing ran. Send it again with exactly this input: ${JSON.stringify(next)}`)
    }
    // A mode picked along with a plan holds before the plan is carried out, or the first
    // steps run in the mode from before it
    if (request.permission === "exit_plan") {
      const mode = (Array.isArray(response["updatedPermissions"]) ? response["updatedPermissions"] : []).map(asRecord).find((one) => one["type"] === "setMode")?.["mode"]
      if (mode !== undefined) await this.setMode(String(mode)).catch((error: unknown) => warn(describe(error)))
      return "once"
    }
    return this.granted(request, call.name, response["updatedPermissions"])
  }

  /** What to remember, going by what came back and not by what was offered */
  private granted(request: PromptRequest, tool: string, updates: unknown): AskDecision {
    let decision: AskDecision = "once"
    const widen = (destination: unknown) => { decision = destination === "session" && decision !== "always" ? "session" : "always" }
    const offeredRules = JSON.stringify(ruleSuggestion(request, tool))
    for (const update of (Array.isArray(updates) ? updates : []).map(asRecord)) {
      if (update["type"] === "setMode") {
        const wanted = fromWireMode(String(update["mode"] ?? ""))
        // Behind the answer: leaving auto stops the turn this very call belongs to
        if (wanted && offered(wanted.mode)) setTimeout(() => void this.setMode(String(update["mode"])).catch((error: unknown) => warn(describe(error))), 0)
      } else if (update["type"] === "addRules" && update["behavior"] === "allow") {
        if (JSON.stringify(update["rules"]) === offeredRules) widen(update["destination"])
        else this.rules.push(...toRules(update["rules"], "allow"))
      } else if (update["type"] === "addDirectories" && request.permission.startsWith("path.")) {
        const paths = Array.isArray(update["directories"]) ? update["directories"] : []
        if (JSON.stringify(paths) === JSON.stringify(request.patterns)) widen(update["destination"])
      }
    }
    return decision
  }

  /** Allowed by a rule the host wrote itself. Never for a call asked about for its structure */
  private ruled(request: PromptRequest): boolean {
    if (this.rules.length === 0 || request.forbidAlways || request.cause === "auto") return false
    return request.patterns.length > 0 && request.patterns.every((pattern) => this.rules.some((rule) => rule.permission === request.permission && match(rule.pattern, pattern)))
  }

  /** The tool asks its questions one by one, the host gets them as the one card they are */
  private async ask(question: Question, signal: AbortSignal | undefined): Promise<Answer> {
    if (this.dontAsk) return { kind: "unavailable" }
    const key = question.callID ?? crypto.randomUUID()
    let answers = this.questions.get(key)
    if (!answers) {
      answers = this.askAll(question, signal)
      this.questions.set(key, answers)
    }
    try {
      return (await answers).get(question.question) ?? { kind: "cancelled" }
    } catch (error) {
      if (signal?.aborted) return { kind: "cancelled" }
      if (error instanceof NobodyThereError) return { kind: "unavailable" }
      throw error
    }
  }

  private async askAll(first: Question, signal: AbortSignal | undefined): Promise<Map<string, Answer>> {
    const part = await this.callFor(first.callID, undefined)
    const input = part && "input" in part.state ? wireTool("ask", part.state.input, this.naming).input : undefined
    const questions = input ? input["questions"] as WireQuestion[] : [wireQuestion({ ...first })]
    const response = await this.requests.ask({
      subtype: "can_use_tool", tool_name: "AskUserQuestion", tool_use_id: part ? toolUseID(part.id) : crypto.randomUUID(), input: { questions }, permission_suggestions: [],
    }, signal ? { signal } : {})
    if (response["behavior"] === "allow") return parseAnswers(questions, response)
    const message = String(response["message"] ?? "").trim()
    throw new PermissionDeniedError("ask", "*", `The user rejected these questions.${message ? ` The user says: ${message}` : ""} Do not ask them again; go on with the most reasonable choice and name it.`)
  }

  // ───────────────────────────────────────────── Lines out

  private lifecycle(id: string, state: string): void {
    // Nobody gave the prompt of the command line an id
    if ("prompt" in this.options.input) return
    this.send({ type: "command_lifecycle", command_uuid: id, state })
  }

  /** @param progress out of date by the time the reader catches up, so better not sent then */
  private send(line: Line, progress = false): void {
    const { type, ...rest } = line, { sessionID, newSessionID, fork } = this.options.session
    const id = this.host?.session.id ?? (fork ? newSessionID : sessionID) ?? newSessionID
    this.options.output.write({ type, ...rest, ...(id && !("session_id" in rest) ? { session_id: sessionUUID(id) } : {}), ...("uuid" in rest ? {} : { uuid: crypto.randomUUID() }) }, { droppable: progress })
  }
}

// ─────────────────────────────────────────────── Helpers

type Effort = ReasoningEffort | "none" | null | undefined

/** "none" turns thinking off; a level is a wish to think that hard; nothing = the default */
function setEffort(host: HostSession, level: Effort): void {
  if (level === "none") {
    host.setThinking(false)
    // Where the scale has no such level, no effort is what is left of it
    host.setEffort(isReasoningEffort(level) ? level : undefined)
    return
  }
  host.setEffort(level ?? undefined)
  if (level && host.models.supportsThinking()) host.setThinking(true)
}

/** The gate has to know a mode before anyone may pick it: "plan" that lets edits pass is worse than none */
export function offered(mode: PermissionMode): boolean {
  return MODES.includes(mode) || (mode === "bypass" && MODES.includes("plan"))
}

/** Rules in the host's notation. False = the gate takes none */
function applyRules(host: HostSession, permissions: Json): boolean {
  const gate = host.gate as unknown as { setHostRules?(rules: { allow: string[]; ask: string[]; deny: string[] }): void }
  if (!gate.setHostRules) return false
  const list = (key: string) => (Array.isArray(permissions[key]) ? permissions[key] : []).filter((one): one is string => typeof one === "string")
  gate.setHostRules({ allow: list("allow"), ask: list("ask"), deny: list("deny") })
  return true
}

export function contextUsage(host: HostSession): Json {
  const report = host.measure(), { compactAt } = host.meter.snapshot
  const size = (keys: readonly string[]) => report.slices.filter((one) => keys.includes(one.key)).reduce((sum, one) => sum + one.tokens, 0)
  const auto = host.autoCompact(), buffer = auto && compactAt > 0 ? Math.max(0, report.limit - Math.max(compactAt, report.used)) : 0
  const categories = [
    { id: "system_prompt", name: "System prompt", tokens: size(["system"]), kind: "used" },
    { id: "system_tools", name: "System tools", tokens: size(["tools"]), kind: "used" },
    { id: "mcp_tools", name: "MCP tools", tokens: size(["mcp"]), kind: "used" },
    { id: "memory_files", name: "Memory files", tokens: size(["memory"]), kind: "used" },
    { id: "skills", name: "Skills", tokens: size(["skills"]), kind: "used" },
    { id: "messages", name: "Messages", tokens: size(["summary", "env", "user", "handoff", "reply", "thinking", "call", "result"]), kind: "used" },
    { id: "autocompact_buffer", name: "Autocompact buffer", tokens: buffer, kind: "buffer" },
    { id: "free_space", name: "Free space", tokens: Math.max(0, report.limit - report.used - buffer), kind: "free" },
  ].filter((one) => one.tokens > 0 || one.kind === "free")
  return {
    model: host.spec(), totalTokens: report.used, maxTokens: report.limit, rawMaxTokens: report.limit,
    percentage: report.limit > 0 ? Math.min(100, Math.round(report.used / report.limit * 100)) : 0,
    isAutoCompactEnabled: auto, autoCompactThreshold: compactAt, autocompactSource: "auto", categories,
  }
}

const slashName = (text: string): string | undefined => /^\/([a-z][\w-]*)(?=\s|$)/i.exec(text)?.[1]?.toLowerCase()
const commandEcho = (name: string, args: string): string => `<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`

/** Undefined = no message in it */
function userInput(message: Json): (TurnInput & { id: string }) | undefined {
  const content = asRecord(message["message"])["content"], id = typeof message["uuid"] === "string" && message["uuid"] ? message["uuid"] : crypto.randomUUID()
  if (typeof content === "string") return content.trim() ? { id, text: content } : undefined
  const text: string[] = [], attachments: Attachment[] = []
  for (const block of (Array.isArray(content) ? content : []).map(asRecord)) {
    if (block["type"] === "text" && typeof block["text"] === "string") text.push(block["text"])
    const source = asRecord(block["source"])
    if (block["type"] !== "image" || typeof source["data"] !== "string") continue
    const mediaType = typeof source["media_type"] === "string" ? source["media_type"] : "image/png"
    attachments.push({ mediaType, filename: `image-${attachments.length + 1}.${mediaType.split("/")[1] ?? "png"}`, url: `data:${mediaType};base64,${source["data"]}` })
  }
  const joined = text.join("\n")
  return joined.trim() || attachments.length > 0 ? { id, text: joined, ...(attachments.length > 0 ? { attachments } : {}) } : undefined
}

function parseLine(line: string): Json | undefined {
  if (line.trim().length === 0) return undefined
  try {
    const value: unknown = JSON.parse(line)
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Json
  } catch {
    // Said below. Never with the line itself: it may hold a key
  }
  warn("A line on stdin is not a JSON object and was ignored.")
  return undefined
}

/** The mode dontAsk: whatever would be asked is refused */
export const refuseUnasked = (request: PromptRequest): PermissionDeniedError => denied(request, nobody(request))

const denied = (request: PromptRequest, text: string): PermissionDeniedError => new PermissionDeniedError(request.permission, request.patterns[0] ?? "", text)

const nobody = ({ permission, patterns }: PromptRequest): string =>
  `Permission denied: ${permission} on "${patterns[0] ?? ""}" needs approval, and nobody can give it in this run. It did not run, and every other way to the same effect is denied too. ` +
  "This is not a user rejection. Finish what does not need it, and say in your answer what you left out and why."

function refusal({ permission, patterns }: PromptRequest, message: string): string {
  return `Permission denied: the user rejected ${permission} on "${patterns[0] ?? ""}". It did not run.${message ? ` The user says: ${message}` : ""} ` +
    "Do not retry it or get the same effect another way. Go on with what does not need it, or ask the user what they want instead."
}

function verdictText(verdict: string): string {
  switch (verdict) {
    case "step-limit": return uiText("Stopped: this turn has used all its steps.", "已停止：这一轮的步数用完了。", "停止しました：このターンのステップを使い切りました。")
    case "empty": return uiText("The model gave no answer.", "模型没有给出回答。", "モデルが回答しませんでした。")
    case "truncated": return uiText("The answer was cut off at the output limit.", "回答超出输出上限，被截断了。", "回答が出力上限で途切れました。")
    case "leaked-tool-call": return uiText("The model wrote its tool calls as text, so nothing ran.", "模型把工具调用写成了文字，没有执行。", "モデルがツール呼び出しを文章として書いたため、実行されませんでした。")
    case "loop": return uiText("Stopped: the model kept repeating itself.", "已停止：模型一直在重复。", "停止しました：モデルが同じことを繰り返しました。")
    case "context-too-small": return uiText("The conversation no longer fits the model's window.", "对话已超出模型的上下文窗口。", "会話がモデルのコンテキストに収まりません。")
    default: return uiText("The turn failed.", "这一轮失败了。", "このターンは失敗しました。")
  }
}

/** stderr. Its end is what a host shows when the process is gone */
function warn(text: string): void {
  process.stderr.write(`${redact(text)}\n`)
}

function describe(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error))
}

