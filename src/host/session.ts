/**
 * One session, assembled: model, store, tools, permissions, subagents, loop. No terminal.
 *
 * Whoever shows the session (the terminal, a host program on the other end of a pipe)
 * supplies a HostView and drives the HostSession it gets back.
 *
 * ★ This file is the wiring: which part gets which, and in what order a session opens and
 *   closes. What a part does is in session-*.ts beside it. The parts need each other in
 *   circles (trust decides about the prompt, a report about trust arrives as a message), so
 *   one that is made later is handed over as a function that is called later. Too early, that
 *   fails loudly; a placeholder that does nothing until somebody replaces it does not.
 *
 * ⚠ Nothing here may import from src/cli (CI checks it), and nothing may write to stdout: a
 *   driven session has one protocol line per line there.
 *
 * ── One session per process ──
 * Background jobs, job names, the file-read ledger, usage observers and the interface
 * language are state of the module, not of the session. A second session in the same
 * process would share all of them.
 */
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { createRelief } from "../agent/auto-compact.ts"
import { createCompactor, type CompactFn } from "../agent/compact.ts"
import { fixedTokens } from "../agent/context.ts"
import { Emitter, type UIEvent } from "../agent/events.ts"
import { Loop } from "../agent/loop.ts"
import { latestPlan } from "../agent/plan.ts"
import { Runner } from "../agent/runner.ts"
import { createSessionTitler } from "../agent/session-title.ts"
import { SubagentJobs } from "../agent/subagent.ts"
import { windowTooSmall } from "../agent/limits.ts"
import { loadAuth } from "../config/auth.ts"
import { configPath, rememberAutoOutsideReads, rememberPermission } from "../config/config.ts"
import { mayInstruct } from "../config/folders.ts"
import { programName } from "../env/program.ts"
import { Extensions } from "../extension/api.ts"
import { workspaceLabel } from "../fs/workspace.ts"
import { t, uiText } from "../i18n/index.ts"
import { Diagnostics } from "../llm/diagnostics.ts"
import { streamWithRetry } from "../llm/retry.ts"
import { stream } from "../llm/stream.ts"
import type { LLMRequest } from "../llm/types.ts"
import { observeUsage, type UsageRecord } from "../llm/usage.ts"
import { loadMcpConfig, type McpServerConfig } from "../mcp/config.ts"
import { McpManager, MCP_SERVER_PERMISSION, serverApproval } from "../mcp/manager.ts"
import { loadApprovals, rememberApprovals, toRuleset } from "../permission/approvals.ts"
import { delegatedTask, userVoice } from "../permission/auto/evidence.ts"
import { CLASSIFIER_TIMEOUT_MS, createAutoDecider, LOCAL_CLASSIFIER_TIMEOUT_MS } from "../permission/auto/index.ts"
import { createLLMClassifier } from "../permission/auto/llm.ts"
import { PermissionGate, type PromptFn } from "../permission/gate.ts"
import { runsFreely } from "../permission/mode.ts"
import { flowTotal } from "../prompt/agentflow.ts"
import { builtinSkills } from "../prompt/builtin-skills.ts"
import { note } from "../prompt/note.ts"
import { openingLines } from "../prompt/session-note.ts"
import { discoverSkills, LIBRARY_DIR } from "../prompt/skills.ts"
import { AccessManager } from "../security/access.ts"
import { SshHostAccess } from "../security/ssh-access.ts"
import { CheckpointStore } from "../session/checkpoint-store.ts"
import { newSessionID } from "../session/id.ts"
import { Store, type Peer } from "../session/store.ts"
import type { JobSnapshot } from "../tool/background.ts"
import { kill as killJob, killAll as killAllJobs, list as listJobs, read as readJob, setJobObserver } from "../tool/bash/jobs.ts"
import { registerBuiltins } from "../tool/builtin.ts"
import { ToolRegistry, withLimit } from "../tool/registry.ts"
import { parseTodos, PlanNudge, type TodoItem } from "../tool/todo.ts"
import { configDir, startToolOutputGC } from "../util/xdg.ts"
import { createCheck } from "./session-check.ts"
import { createGauge } from "./session-gauge.ts"
import { createInbox } from "./session-inbox.ts"
import { createMessages } from "./session-messages.ts"
import { createModels } from "./session-models.ts"
import { createPrompt } from "./session-prompt.ts"
import { agentReceipt, clearedReceipt, jobReceipt, recoveryReceipt } from "./session-receipts.ts"
import { writeReport } from "./session-report.ts"
import { createSettings } from "./session-settings.ts"
import { createToolContexts } from "./session-tools.ts"
import { createTrust } from "./session-trust.ts"
import { createTurns } from "./session-turn.ts"
import { ContextTooSmallError, SessionExistsError, SessionInUseError, UnknownSessionError, type HostOptions, type HostSession, type HostView, type Notice } from "./types.ts"

export async function openSession(options: HostOptions, view: HostView): Promise<HostSession> {
  const { cwd, root } = options
  // First of all what can be refused before anything is open
  const probed = await options.registry.probe(options.model.spec)
  const small = windowTooSmall(options.model.spec, probed)
  if (small && !options.openAnyway) throw new ContextTooSmallError(small)
  const tools = registerBuiltins(new ToolRegistry())
  const builtinTools: ReadonlySet<string> = new Set(tools.ids())
  for (const tool of options.tools ?? []) tools.register(tool)
  const auth = () => options.auth ?? loadAuth()
  const settings = createSettings(options)
  const { language, save } = settings
  /** Shutting down. Once the store is closed, any write is a write to a dead handle */
  let closing = false
  const models = createModels({
    options, probed, settings, auth, view,
    changed: (info) => { gauge.meter.retarget(info); gauge.remeasure() },
    counted: () => gauge.meter.real !== undefined,
    closing: () => closing,
  })
  const reachable = options.reachable !== false
  const invocationStarted = Date.now()
  const usageRecords: UsageRecord[] = []
  // The debugger needs observations from before it was opened. Its ring stays bounded;
  // only an explicit report keeps the complete invocation history.
  const diagnostics = new Diagnostics()
  let approvalCount = 0

  const store = new Store()
  const checkpoints = new CheckpointStore()
  /**
   * The current session. **A mutable box**, not an id.
   *
   * `/resume` swaps it while the program is running, and the loop and tool context
   * must both follow. If each captured its own id, only one of
   * them would switch — which shows up as "resumed the old session, but new messages are
   * written next door to it", with no error.
   */
  const session = { id: newSessionID() }
  // Continuing needs no answer from anyone, so it is settled before assembly. Picking one
  // from a list means asking the user, so the front end does that on the finished session
  const continued = options.sessionID !== undefined ? store.getSession(options.sessionID) : options.continueLatest ? store.latestSession(cwd) : undefined
  if (options.sessionID !== undefined && !continued) {
    store.close()
    throw new UnknownSessionError(options.sessionID)
  }
  const minted = options.newSessionID ?? session.id
  if ((options.fork || !continued) && store.getSession(minted)) {
    store.close()
    throw new SessionExistsError(minted)
  }
  if (continued && options.fork) store.fork(continued.id, minted, { directory: cwd })
  session.id = continued && !options.fork ? continued.id : minted
  /**
   * Make a session the one this process writes to. A returned sentence = another process
   * has it open, and nothing changed. See Store.claim
   */
  const claimSession = (id: string): string | undefined => {
    const holder = store.claim(process.pid, id, cwd, { reachable })
    return holder ? sessionInUse(holder) : undefined
  }
  const taken = claimSession(session.id)
  if (taken) {
    store.close()
    throw new SessionInUseError(taken)
  }
  // From here on there is something to close, and nothing above it leaves anything behind
  const stopUsage = observeUsage(record => {
    diagnostics.add(record)
    if (options.report) usageRecords.push(record)
  }, { cache: true })
  startToolOutputGC()
  // Late, so that starting up stays quick; a run that ends before does it on its way out
  const sweepCheckpoints = (): void => { checkpointSweep = undefined; checkpoints.sweep((id) => store.getSession(id) !== undefined) }
  let checkpointSweep: ReturnType<typeof setTimeout> | undefined = setTimeout(sweepCheckpoints, 60_000)
  checkpointSweep.unref?.()

  const emitter = new Emitter<UIEvent>()
  /** Receipts go into the transcript; auto's silent allows don't get one of their own */
  const notice = (one: Notice): void => view.notice(one)
  const inbox = createInbox({ store, emitter, session, cwd, busy: () => runner.isBusy(session.id) })
  /**
   * The main agent's current checklist, for the pinned plan row. Fed by its own todo
   * calls; on session switch and compaction it is recomputed by latestPlan so it always
   * equals the list the model is actually sent.
   *
   * ⚠ Registered before the view's listener. A terminal repaints synchronously when the
   *   todo call ends (with the animation off, nothing else repaints until the next event);
   *   registered after it, that frame still showed the old progress and the new one
   *   waited for whatever the model did next.
   */
  const plan: { items: TodoItem[] } = { items: [] }
  emitter.on((event) => {
    if (event.type !== "tool.state" || event.part.tool !== "todo" || event.part.state.status !== "completed") return
    if (event.part.state.metadata["cleared"] === true) { plan.items = []; return }
    const items = parseTodos(event.part.state.metadata["todos"])
    if (items.length > 0) plan.items = items
  })
  // Reminds the main agent when its unfinished plan has gone quiet. See PlanNudge
  const planNudge = new PlanNudge(() => plan.items)
  /**
   * Something the pinned rows show changed outside the main event stream (a subagent's
   * step, a background process starting or dying). A front end that shows them installs
   * a repaint.
   */
  let liveChanged: (() => void) | undefined
  // A tool's live output carries only the callID; the tool name has to be picked up from
  // the event stream
  const toolNames = new Map<string, string>()
  emitter.on((event) => {
    if (event.type !== "tool.state") return
    const part = event.part
    if (part.state.status === "running") {
      toolNames.set(part.callID, part.tool)
    } else if (part.state.status !== "pending") {
      toolNames.delete(part.callID)
      view.progress?.(part.callID, part.tool, undefined)
    }
  })

  emitter.on((event) => view.event(event))
  const askPermission: PromptFn = (request) => {
    approvalCount++
    // The request's own signal wins: a background subagent's question dies with **it**, not
    // with the user's current turn
    return view.permission(request, request.signal ?? turns.signal())
  }
  const access = new AccessManager(root, request => gate.put(request), join(configDir(), `access-${createHash("sha256").update(root).digest("hex")}.json`), () => runsFreely(gate.permissionMode), {
    allowed: () => { try { return settings.stored().autoOutsideReads === true } catch { return false } },
    remember: () => { try { save(rememberAutoOutsideReads) } catch { /* not saved: the next session asks again */ } },
  }, (path, mode, owner) => gate.checkFile(path, mode, owner), { bypass: () => gate.permissionMode === "bypass" })
  access.sandboxEnabled = settings.config.sandbox === true
  const sshAccess = new SshHostAccess()
  const llmClassifier = createLLMClassifier({ stream: request => stream(models.registry, request), model: models.classifierModel, onUsage: tokens => gauge.meter.bill(tokens) })
  const gate = new PermissionGate((request) => askPermission(request), {
    auto: createAutoDecider({
      root,
      classifier: () => llmClassifier,
      enabled: models.api.classifierEnabled,
      timeoutMs: () => {
        if (settings.config.classifier?.timeout !== undefined) return settings.config.classifier.timeout * 1000
        return models.classifierModel().info?.profile === "compact" ? LOCAL_CLASSIFIER_TIMEOUT_MS : CLASSIFIER_TIMEOUT_MS
      },
      execution: input => {
        const sessionId = input.sessionID ?? session.id
        const parent = typeof input.metadata?.job === "string" ? subagents.parentOf(input.metadata.job) : undefined
        return {
          sessionId, agentInstanceId: sessionId,
          ...(parent ? { rootSessionId: parent, parentAgentInstanceId: parent, depth: 1 } :
            sessionId === session.id ? { rootSessionId: sessionId, depth: 0 } : {}),
        }
      },
      // ★ Read from the session every time rather than kept in a variable: answers to the
      //   ask tool and a /resume'd conversation are both already there (see
      //   permission/auto/evidence.ts)
      context: input => ({
        user: userVoice(store.listAll(session.id)),
        // Its presence is also what tells the policy this is a subagent, so never undefined
        ...(input.sessionID && input.sessionID !== session.id ? { delegatedTask: delegatedTask(store.listAll(input.sessionID)) ?? "(brief unavailable)" } : {}),
      }),
    }),
    root,
    rules: [settings.config.permissions, options.permissions].filter((rules) => rules !== undefined),
    unattended: options.unattended === true,
    outsideReads: {
      open: (path) => access.readable(path),
      ask: async (path, input) => { await access.authorize(path, cwd, "read", input.signal, typeof input.metadata?.["job"] === "string" ? input.metadata["job"] : undefined) },
    },
    // Also where settings are not kept: somebody picked "always", and was told that it stays
    remember: (rules) => rememberApprovals(root, rules),
  })
  // auto is the product's main path. That is decided here, in the assembly, so constructing
  // the bare PermissionGate doesn't also grant full host permission: tests and standalone
  // callers that don't choose stay at its safe default.
  gate.setMode(options.mode ?? settings.config.permission ?? "auto", { dontAsk: options.dontAsk === true })
  // The "always" answers given in this workspace last time. Keyed by root, not cwd: paths
  // in the rules are relative to the workspace, and starting from a subdirectory must see
  // the same set
  const remembered = loadApprovals(root)
  gate.restoreApproved(toRuleset(remembered))

  const extensions = new Extensions(tools, text => view.reply(text))
  await extensions.load(settings.config.extensions ?? [])

  /**
   * MCP: the second tool source (the boundary design constraint #2 talks about only
   * really gets exercised here).
   *
   * Config is read from both places — the global one is "which servers this machine has",
   * the project one is "which of them this repo wants". The latter is **a file someone
   * else may have written**, and it can specify processes to run, so servers whose origin
   * is project connect only after the user nods (the permission is stored in the same
   * place as "don't ask again", separated per workspace). Connecting happens entirely in
   * the background; the cost of a server failing to connect is a few missing tools.
   */
  const mcpConfig = loadMcpConfig({
    ...(settings.config.mcp?.servers ? { global: settings.config.mcp.servers as Record<string, McpServerConfig> } : {}),
    // The shelf: defined in global config, but connected only when the project names it
    // in `use: [...]`
    ...(settings.config.mcp?.library ? { library: settings.config.mcp.library as Record<string, McpServerConfig> } : {}),
    globalSource: configPath(),
    root,
  })
  const mcpTrusted = new Set(remembered.filter((one) => one.permission === MCP_SERVER_PERMISSION).map((one) => one.pattern))
  const mcp = new McpManager({
    root,
    entries: mcpConfig.servers,
    isTrusted: (entry) => mcpTrusted.has(serverApproval(entry)),
    wrap: withLimit,
  })
  mcp.start()

  /**
   * Skills: the catalogue goes into system (one line each); the body is fetched by name
   * through the `skill` tool.
   *
   * ★ Discover only once, here, then feed **the same copy** to both system and the tool.
   *   Scan separately on each side and sooner or later you get "listed in the catalogue,
   *   but opening it says it doesn't exist" — and that inconsistency is invisible from the
   *   model's point of view; it just assumes it mistyped the name and tries another one.
   */
  const skills = discoverSkills({
    root,
    program: programName(),
    userDir: join(configDir(), "skills"),
    // The shelf: stored but inactive. Not in the catalogue, not in context; costs money
    // only when named
    libraryDir: join(configDir(), LIBRARY_DIR),
    // The other vendor's user-level directory — shelf only, never the catalogue. The
    // project half is built from root inside discoverSkills (see CLAUDE_SKILLS_DIR)
    claudeUserDir: join(homedir(), ".claude", "skills"),
    builtin: builtinSkills(),
  })

  const trust = createTrust({
    options, settings, view, inbox, subagents: () => subagents, introduceProject: (reviewed) => prompt.introduceProject(reviewed),
  })
  const check = createCheck({ root, settings, gate, access, notice })
  const prompt = createPrompt({
    options, settings, models, tools, builtinTools, mcp, gate, access, skills, store, session, inbox,
    mayInstruct: trust.mayInstruct, settleMessages: () => messages.settleChildMessages(), closing: () => closing,
  })
  const { visibleSkills, settled, activeTools, systemPrompt } = prompt

  setJobObserver((event) => {
    liveChanged?.()
    // ★ Processes started by subagents are **not written into the conversation**. The user
    //   didn't ask anyone to start them, and this conversation is about something else —
    //   a `▸ dev started` out of nowhere only makes people think they missed something.
    //   `/jobs` still shows it (that's state, not content), and `job list` still shows it
    //   too
    if (event.job.owner !== undefined) return
    if (event.kind === "exited" && event.tell && !closing) messages.tellJobEnded(event.job, event.tell)
    notice(jobReceipt(event))
  })

  /**
   * Background subagents.
   *
   * The stream / model / memory / gitContext they get are **the same ones** as the main
   * loop's — in other words, the one sent out and the one you're talking to share the same
   * model, the same memory, the same repo state. The only differences are the tool list
   * (two fewer), system (one extra section) and its own session.
   */
  const subagents = new SubagentJobs({
    store,
    stream: (request) => streamWithRetry(models.registry, request),
    model: () => models.current.ref,
    info: () => models.current.info,
    tools: prompt.subagentTools,
    toolNames: prompt.subagentToolNames,
    system: prompt.subagentSystem,
    openingLines: prompt.subagentOpening,
    resolveModel: models.resolveForSubagent,
    // Read live, like model: a subagent started after /effort follows the new level
    effort: () => settings.effort,
    language: () => language.reply,
    makeToolContext: (job, call) => makeToolContext(job.sessionID, call, { subagent: job.id }),
    memory: prompt.projectMemory,
    gitContext: prompt.repositorySnapshot,
    directory: cwd,
    // Read live: a subagent belongs to **the session that dispatched it** (see
    // deliverReport)
    session: () => session.id,
    // What subagents spend goes into this session's total. Via bill(), not observe() —
    // the latter would overwrite the main conversation's context usage with this
    // subagent's (see ContextMeter.bill)
    bill: (tokens) => gauge.meter.bill(tokens),
    // Subagents edit files too, and their event stream doesn't pass through the emitter
    // above — without this hook the diffs they write never reach the transcript (see
    // SubagentDeps)
    onToolEvent: (job, event) => view.subagentEvent?.(job, event),
    observer: (event) => {
      notice(agentReceipt(event))
      // ★ Reports are **pushed** to the main agent, not fetched by it. See session-messages.ts
      if (event.kind !== "started") messages.deliverReport(event.job)
    },
    // Read live. `/agentflow` changes scheduling for the **next** task; ones already
    // running are left alone
    flow: () => settings.agentflow,
    flowTotal: prompt.subagentTotal,
    // The pinned agents row reads list() at paint time; this only says "paint again"
    onChange: () => liveChanged?.(),
  })

  const messages = createMessages({ store, emitter, session, cwd, reachable, subagents, inbox, trust, closing: () => closing })

  /**
   * Data sources for `/jobs` and `/agents`. **Separate**, not one.
   *
   * A dev server and a subagent digging through the repo are the same kind of thing to
   * **the model** (both are viewed/awaited/stopped with `job`, so that tool still manages
   * them together), but not to **the user**: the former is "is the process I started
   * still alive", the latter is "how are the ones I sent out doing".
   */
  const processJobs = (): readonly JobSnapshot[] => listJobs()
  const agentJobs = (): readonly JobSnapshot[] => subagents.list()

  const makeToolContext = createToolContexts({
    view, cwd, root, session, store, checkpoints, access, sshAccess, gate, models, prompt, subagents, messages, planNudge, toolNames,
    turnSignal: () => turns.signal(), measure: () => gauge.measure(),
  })

  const relief = createRelief({
    store, emitter, cwd,
    info: () => models.current.info,
    fixedTokens: () => fixedTokens(systemPrompt(), activeTools()),
    compact: (history, request) => host.compact(history, request),
    enabled: () => settings.autoCompact,
    lines: prompt.standingLines,
    plan: () => plan.items,
    // The reported number is from a request that will never be sent like that again. Left in
    // place, the gauge would stay frozen right at the moment the user is staring at it
    changed: () => {
      gauge.meter.drop()
      gauge.remeasure()
      plan.items = latestPlan(store.listLive(session.id))
    },
  })
  const loop = new Loop({
    store,
    emitter,
    info: () => models.current.info,
    ready: async (outgrown) => {
      const { info, spec } = models.current
      // It may have been started, or started anew, since it was asked
      if (outgrown || (info.local && !info.server) || windowTooSmall(spec, info)) await models.refresh()
      return windowTooSmall(models.current.spec, models.current.info)
    },
    relieve: relief.relieve,
    verify: check.verify,
    opening: prompt.openingNotes,
    memory: prompt.projectMemory,
    gitContext: prompt.repositorySnapshot,
    tools: () => settled().toolset.declared,
    system: () => settled().system,
    // Read session.id live — after /resume swaps it, this turn's tools must write into the
    // new session
    makeToolContext: (call) => makeToolContext(session.id, call),
    stream: (request) =>
      streamWithRetry(models.registry, request, {
        onRetry: (info) =>
          emitter.emit({
            type: "retry",
            attempt: info.attempt,
            maxAttempts: info.maxAttempts,
            delayMs: info.delayMs,
            message: info.error.message.split("\n")[0] ?? "request failed",
            kind: info.kind,
          }),
      }),
  })

  emitter.on((event) => {
    if (event.type === "recovery") notice(recoveryReceipt(event.kind))
    else if (event.type === "results.cleared") notice(clearedReceipt(event))
  })

  const runner = new Runner(loop)

  const titleAbort = new AbortController()
  const titler = createSessionTitler({
    store, stream: request => stream(models.registry, request), model: () => models.current.ref,
    language: () => language.reply, signal: titleAbort.signal, ask: () => models.current.info.local !== true,
  })
  const titleSession: HostSession["titleSession"] = (id, prompt) => options.title === false ? Promise.resolve() : titler(id, prompt)

  const gauge = createGauge({
    info: () => models.current.info, history: () => store.listAll(session.id),
    system: () => systemPrompt(), tools: () => activeTools(), skills: visibleSkills, notice,
  })
  emitter.on((event) => {
    // What the server said or refused in this step may have changed what is known about it
    if (event.type === "message.end") models.adopt(models.registry.resolve(models.current.spec).info)
    if (event.type === "step.finish") gauge.meter.observe(event.part.tokens)
  })

  /**
   * The compaction in progress. esc must be able to stop it — it takes as long as a
   * conversation turn, and when it's stuck esc is the only thing the user has.
   */
  let compaction: AbortController | undefined
  const compactor: CompactFn = createCompactor({
    execution: () => ({ sessionId: session.id, rootSessionId: session.id, agentInstanceId: session.id, depth: 0 }),
    stream: (request: LLMRequest) => streamWithRetry(models.registry, request),
    model: () => models.current.ref,
    info: () => models.current.info,
    language: () => language.reply,
  })

  const turns = createTurns({ options, settings, models, view, store, emitter, session, runner, mcp, prompt, titleSession, closing: () => closing })
  // After a tool call another request follows, so a note costs no round of its own
  emitter.on((event) => {
    if (event.type === "tool.state" && event.part.state.status === "completed" && turns.signal()?.aborted === false) prompt.tellChanges()
  })

  let stopping: Promise<void> | undefined
  /** Once: a signal starts it while main() is still on its way to the same call */
  const shutdown = (): Promise<void> => (stopping ??= stop())
  const stop = async (): Promise<void> => {
    closing = true
    messages.stopPolling()
    if (checkpointSweep) { clearTimeout(checkpointSweep); sweepCheckpoints() }
    try { store.withdraw(process.pid) } catch { /* the heartbeat ages out anyway */ }
    await runner.cancelAll()
    await runner.drain()
    // ★ Background jobs don't end with a turn, so this is the only place to clean them up.
    //   Don't kill them and a dev server started in its own process group gets adopted by
    //   init and keeps running — the user thinks they've exited, but they've left a mess
    //   of processes behind with the port still taken, and the next start reports "address
    //   in use" with no way to tell who's holding it
    await killAllJobs()
    // ★ Subagents must be fully cleaned up **before** store.close(): if one is still
    //   alive, its next tool result written to the store hits an already-closed SQLite
    //   handle — that's not a mess of processes left behind, it's an exception thrown
    //   where nobody catches it
    await subagents.killAll()
    // ★ MCP servers are child processes we started — same reason as background jobs: not
    //   cleaned up, they get adopted by init and keep running while the user thinks
    //   they've exited. killGroup goes the bash way (see mcp/transport.ts) — with `npx …`
    //   the one doing the real work is its grandchild
    await mcp.close()
    if (options.report) writeReport(options.report, {
      model: models.current.spec, sessionID: session.id, started: invocationStarted, approvals: approvalCount, interruptions: turns.interruptions(),
      records: usageRecords, subagents: subagents.list(), access,
    })
    stopUsage()
    access.dispose()
    titleAbort.abort()
    store.close()
  }

  const host: HostSession = {
    emitter, subagents, runner, runTurn: turns.runTurn, session, cwd, root,
    spec: () => models.current.spec,
    workspace: workspaceLabel(root, cwd),
    store, checkpoints, language, titleSession,
    meter: gauge.meter, measure: gauge.measure, settleContext: gauge.settleContext,
    models: models.api,
    diagnostics: () => diagnostics.snapshot(),
    relief,
    compact: (history, request = {}) => {
      const controller = new AbortController()
      compaction = controller
      // In a turn its own signal stops it too: quitting or switching the sandbox cancels the turn
      // without going through interrupt(), and the turn waits for this to come back
      const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal
      return compactor(history, { ...request, signal }).finally(() => {
        compaction = undefined
      })
    },
    interrupt: () => {
      turns.stopWaiting()
      void runner.cancel(session.id)
      compaction?.abort()
      check.abort()
    },
    turnSignal: turns.signal,
    jobs: processJobs,
    agents: agentJobs,
    // Stops whatever is working; finished ones keep their conversation and drop out of
    // the pinned row on their own (see the header of agent/subagent.ts)
    killAgents: async () => {
      const ids = subagents.list().filter(job => job.status !== "exited").map(job => job.id)
      for (const id of ids) await subagents.suspend(id, "user")
      return ids
    },
    suspendAgent: async (id) => {
      const result = await subagents.suspend(id, "user")
      return `${result.job.id}: ${result.job.status === "exited" ? uiText("suspended", "挂起", "一時停止") : result.job.status}\n${result.output}`
    },
    plan,
    onLiveChange: (handler) => { liveChanged = handler },
    jobOutput: async (id, stop) => {
      if (subagents.list().some(j => j.id === id)) {
        if (!stop) {
          const read = await subagents.read(id, 0, "user")
          return `${read.job.id}: ${read.job.status}\n${read.output}`
        }
        const stopped = await subagents.suspend(id, "user")
        return `${id}: ${stopped.job.status === "exited" ? uiText("stopped", "已停止", "停止済み") : stopped.job.status}\n${stopped.output}`
      }
      const result = await (stop ? killJob(id, "user") : readJob(id, 0, "user"))
      return `${result.job.id}: ${result.job.status}\n${result.output}`
    },
    steer: turns.steer,
    noteToModel: (text) => inbox.later(text),
    hasUnanswered: turns.hasUnanswered,
    rewound: ({ cut, note }) => {
      if (cut) {
        turns.hold()
        prompt.retell()
      }
      if (note !== undefined) inbox.later(note, session.id)
    },
    // Queued ones too: "it dispatched three investigators and exited" and "exited with
    // three still in the queue" are the same kind of unfinished answer
    agentsPending: () => subagents.list().some((job) => job.status !== "exited"),
    closing: () => closing,
    stopAgents: () => subagents.abort(),
    onWake: inbox.onWake,
    extensions,
    access,
    gate,
    setPermissions: (rules) => gate.setHostRules(rules),
    setMode: async (mode, options = {}) => {
      // ★ Nothing that runs is ended. Shift-tab passes four modes on the way to the fifth, and
      //   each time it left auto it took the turn and the user's dev server along. The gate
      //   goes by the new mode from the next call on, also for one it is just thinking about
      const stricter = mode === "plan" || (runsFreely(gate.permissionMode) && !runsFreely(mode))
      const going = [
        ...(turns.signal() ? [uiText("this turn", "当前这一轮", "このターン")] : []),
        ...[...subagents.list(), ...listJobs()].filter((job) => job.status === "running").map((job) => job.id),
      ]
      if (stricter && going.length > 0) notice({ tone: "info", mark: "·", text: t.modeKeepsRunning(mode, going.join(", ")) })
      // A plan is about one task; the next session is a new one. And one word typed today must
      // not leave the next session, in another folder, without a single question
      if (mode !== "plan" && mode !== "bypass") save(() => rememberPermission(mode))
      gate.setMode(mode, options)
    },
    flowTotal: prompt.subagentTotal,
    standingLines: prompt.standingLines,
    thinking: () => settings.thinking, setThinking: settings.setThinking,
    effort: () => settings.effort, setEffort: settings.setEffort,
    autoCompact: () => settings.autoCompact, setAutoCompact: settings.setAutoCompact,
    agentflow: () => settings.agentflow, setAgentflow: settings.setAgentflow,
    trust: trust.api,
    check: check.api,
    sshAccess,
    setSandbox: async enabled => {
      compaction?.abort()
      check.abort()
      await runner.cancelAll()
      await subagents.killAll()
      await killAllJobs()
      await runner.drain()
      if (runner.hasPending() || check.running() || subagents.list().some(job => job.status !== "exited") || listJobs().some(job => job.status === "running")) throw new Error(uiText(
        "Tasks are still stopping; sandbox setting was not changed. Retry after they finish.",
        "任务仍在停止中，沙盒设置尚未更改。请稍后重试。",
        "タスクを停止中のため、サンドボックス設定は変更されませんでした。停止後に再試行してください。",
      ))
      settings.change((next) => { next.sandbox = enabled })
      access.sandboxEnabled = enabled
    },
    toolIDs: () => activeTools().map((tool) => tool.id).toSorted(),
    skillSet: () => visibleSkills(),
    mcpStatuses: () => mcp.statuses(),
    mcpCheck: () => mcp.check(),
    mcpReconnect: (name) => mcp.reconnect(name),
    mcpSetEnabled: (name, enabled) => mcp.setEnabled(name, enabled),
    // What's on the shelf but not named this time. See shelf in mcp/config.ts — a shelf you
    // can't browse might as well not exist
    mcpShelf: () => mcpConfig.shelf,
    mcpProblems: () => mcpConfig.problems,
    claimSession,
    mcpApprove: (name) => {
      const entry = mcpConfig.servers.find((one) => one.name === name)
      if (!entry || !mcp.approve(name)) return false
      // ★ Persisting is this layer's job (src/mcp shouldn't know which file permissions
      //   live in). It goes the "don't ask again" way: separated per workspace, allow only
      mcpTrusted.add(serverApproval(entry))
      save(() => rememberApprovals(root, [{ permission: MCP_SERVER_PERMISSION, pattern: serverApproval(entry), action: "allow" }]))
      return true
    },
    ...(continued ? { continued } : {}),
    close: shutdown,
  }

  view.modelsChanged?.(models.registry.catalog())
  models.sayWindow()
  const classifier = models.api.classifier()
  if (classifier) models.probeInBackground(classifier)
  messages.startPolling()
  return host
}

function sessionInUse(holder: Peer): string {
  return uiText(
    `This session is open in another alfa (process ${holder.pid}, ${holder.directory}). Close it there first.`,
    `此会话已在另一个 alfa 中打开（进程 ${holder.pid}，${holder.directory}）。请先在那里关闭。`,
    `このセッションは別の alfa（プロセス ${holder.pid}、${holder.directory}）で開かれています。先にそちらを閉じてください。`,
  )
}
