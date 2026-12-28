/**
 * One session, assembled: model, store, tools, permissions, subagents, loop. No terminal.
 *
 * Whoever shows the session (the terminal, a host program on the other end of a pipe)
 * supplies a HostView and drives the HostSession it gets back. The two used to be one
 * function of 1,700 lines inside the terminal's main(), so nothing else could open a
 * session at all.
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
import { writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { createRelief } from "../agent/auto-compact.ts"
import { createCompactor, type CompactFn } from "../agent/compact.ts"
import { contextReport, fixedTokens, type ContextReport } from "../agent/context.ts"
import { Emitter, type RecoveryKind, type UIEvent } from "../agent/events.ts"
import { isSettled, Loop, type Verdict } from "../agent/loop.ts"
import { latestPlan } from "../agent/plan.ts"
import { Runner } from "../agent/runner.ts"
import { createSessionTitler } from "../agent/session-title.ts"
import { SubagentJobs } from "../agent/subagent.ts"
import { liveHistory } from "../agent/to-model-messages.ts"
import { windowTooSmall } from "../agent/limits.ts"
import { billedFromHistory } from "../agent/tokens.ts"
import { appendUserMessage, type Attachment } from "../agent/user-message.ts"
import { loadAuth } from "../config/auth.ts"
import { configPath, rememberAutoOutsideReads, rememberPermission } from "../config/config.ts"
import { mayInstruct } from "../config/folders.ts"
import { programName } from "../env/program.ts"
import { Extensions } from "../extension/api.ts"
import { workspaceLabel } from "../fs/workspace.ts"
import { t, uiText } from "../i18n/index.ts"
import { OPENAI_CACHE_RULES } from "../llm/cache/openai.ts"
import { CACHE_ADAPTERS } from "../llm/cache/protocols.ts"
import { Diagnostics } from "../llm/diagnostics.ts"
import { aggregateCacheDiagnostics } from "../llm/cache/index.ts"
import { errorKind } from "../llm/errors.ts"
import { aggregateExecutionUsage } from "../llm/execution-usage.ts"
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
import { discoverSkills, LIBRARY_DIR, skillCatalogue } from "../prompt/skills.ts"
import { AccessManager } from "../security/access.ts"
import { runtimeSnapshot } from "../security/runtime.ts"
import { sandboxStatus } from "../security/sandbox.ts"
import { SshHostAccess } from "../security/ssh-access.ts"
import { runSsh } from "../security/ssh.ts"
import { CheckpointStore } from "../session/checkpoint-store.ts"
import { messageOfChange } from "../session/checkpoint-turn.ts"
import { newSessionID } from "../session/id.ts"
import { Store, type Peer } from "../session/store.ts"
import type { JobSnapshot } from "../tool/background.ts"
import { kill as killJob, killAll as killAllJobs, list as listJobs, read as readJob, setJobObserver } from "../tool/bash/jobs.ts"
import { registerBuiltins } from "../tool/builtin.ts"
import { createToolContext } from "../tool/context.ts"
import { MORE_TOOLS } from "../tool/more_tools.ts"
import { ToolRegistry, withLimit } from "../tool/registry.ts"
import { parseTodos, PlanNudge, type TodoItem } from "../tool/todo.ts"
import type { Question } from "../tool/types.ts"
import { compact as compactNumber } from "../util/format.ts"
import { redact } from "../util/redact.ts"
import { configDir, dataDir, startToolOutputGC } from "../util/xdg.ts"
import { collectImages, hasDataImage, imageReferences, saveDataImages, type ImageProblem } from "./attachments.ts"
import { createCheck } from "./session-check.ts"
import { createGauge } from "./session-gauge.ts"
import { createInbox } from "./session-inbox.ts"
import { createMessages } from "./session-messages.ts"
import { createModels } from "./session-models.ts"
import { createPrompt } from "./session-prompt.ts"
import { createSettings } from "./session-settings.ts"
import { createTrust } from "./session-trust.ts"
import { ContextTooSmallError, SessionExistsError, SessionInUseError, UnknownSessionError, type HostOptions, type HostSession, type HostView, type Notice, type TurnInput, type TurnOutcome } from "./types.ts"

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
  let interruptions = 0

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
   * a repaint; everywhere else it stays a no-op.
   */
  let liveChanged = (): void => {}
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

  /**
   * The current turn's abort signal, handed along with every question so an interrupt
   * takes it down at once
   */
  let turnSignal: AbortSignal | undefined
  emitter.on((event) => view.event(event))
  const askPermission: PromptFn = (request) => {
    approvalCount++
    // The request's own signal wins: a background subagent's question dies with **it**, not
    // with the user's current turn
    return view.permission(request, request.signal ?? turnSignal)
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
  /** The first request waits this long for servers still connecting. See McpManager.settled */
  const MCP_PATIENCE_MS = 5_000
  let awaitServers = true
  let stopWaiting = (): void => {}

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
  const { visibleSkills, settled, activeTools, systemPrompt, subagentTools, subagentSystem } = prompt

  // ── Trail of background jobs ──
  //
  // Background processes are the only thing in this program that lives across turns.
  // Their starting and dying aren't the result of any single tool call, so this is the
  // only place to report them — otherwise a dev server that quietly died leaves the user
  // debugging an unreachable port for ages with no clue on screen.
  setJobObserver((event) => {
    liveChanged()
    // ★ Processes started by subagents are **not written into the conversation**. The user
    //   didn't ask anyone to start them, and this conversation is about something else —
    //   a `▸ dev started` out of nowhere only makes people think they missed something.
    //   `/jobs` still shows it (that's state, not content), and `job list` still shows it
    //   too
    if (event.job.owner !== undefined) return
    if (event.kind === "started") {
      const line = t.jobStarted(event.job.id, event.job.command)
      notice({ tone: "info", mark: "▸", text: line })
      return
    }
    const line = event.stopped ? t.jobStopped(event.job.id) : t.jobEnded(event.job.id, exitLabel(event.job.exit, event.job.signal))
    // A non-zero exit is drawn in red: a background build failing and it finishing are
    // two entirely different things
    const bad = !event.stopped && event.job.exit !== 0 && event.job.exit !== undefined
    if (event.tell && !closing) messages.tellJobEnded(event.job, event.tell)
    notice(bad ? { tone: "bad", mark: "✗", text: line } : { tone: "good", mark: "·", text: line, quiet: true })
  })

  /**
   * The context for one tool call. **Shared by the main agent and subagents.**
   *
   * There are only three differences, each for a reason:
   *   ① A subagent has no inquire and no agents — it can't ask the user, and can't
   *      dispatch anyone further (see the agent/subagent.ts file header). Withholding a
   *      capability beats granting it and then blocking: the model won't call a tool it
   *      can't see, while a blocked call takes a whole turn to find out it was wasted
   *   ② Progress isn't pushed to the live preview — that follows **the turn you're
   *      watching**, and background tool output squeezing in would only make it look
   *      like the main agent went off track
   *   ③ Context reports are computed per session — when a subagent asks "how much do I
   *      have left", the answer is of course its own window
   *
   * The gatekeeper is **the same one**: the same rule table, the same "don't ask again".
   * Background isn't a back door around authorization; it just doesn't stand there
   * waiting.
   */
  const makeToolContext = (
    sessionID: string,
    call: { messageID: string; callID: string; abortSignal: AbortSignal },
    options: { subagent?: string } = {},
  ) => {
    // A subagent's changes are undone with the turn that sent it out
    const owner = (options.subagent && subagents.parentOf(options.subagent)) || session.id
    const kept = new Set<string>()
    return createToolContext(
      {
        checkpoint: async (path) => {
          const message = messageOfChange(store, owner, options.subagent ? sessionID : undefined)
          if (message === undefined) return
          kept.add(path)
          await checkpoints.keep(owner, message, path)
        },
        access,
        runtime: () => runtimeSnapshot(access, gate.dontAsk ? "dontAsk" : gate.permissionMode, sshAccess.list(), models.api.classifierEnabled()),
        ssh: async (input, signal, onProgress) => {
          // In every mode: rules and plan mode are settled there. Outside auto and bypass the
          // host itself is asked about after it, see SshHostAccess
          await gate.ask({ permission: "ssh", patterns: [input.host], metadata: { ...input, workdir: cwd, ...(options.subagent ? { job: options.subagent } : {}) }, signal, callID: call.callID, sessionID })
          return runSsh(input, { access: sshAccess, auto: () => runsFreely(gate.permissionMode), prompt: request => gate.put({ ...request, callID: call.callID }), signal, cwd, onProgress, ...(options.subagent ? { owner: options.subagent } : {}) })
        },
        cwd,
        root,
        sessionID,
        // A request from the background must say who wants it: a box pops up while the
        // user is talking to the main agent, and without naming which subagent it's from,
        // what they see is something they never asked anyone to do requesting permission
        ask: (input) =>
          gate.ask(
            options.subagent
              ? {
                  ...input,
                  metadata: { ...input.metadata, job: options.subagent },
                  // When it dies, this box should go away. See AskInput.signal
                  signal: call.abortSignal,
                  sessionID,
                }
              : { ...input, signal: call.abortSignal, sessionID },
          ),
        ...(options.subagent
          ? { owner: options.subagent, messenger: messages.childMessenger(options.subagent) }
          : {
              inquire: async (question: Question) => gate.canAsk ? view.ask(question, turnSignal) : { kind: "unavailable" as const },
              exitPlan: (plan: string, callID: string) => gate.exitPlan(plan, { callID, signal: call.abortSignal }),
              agents: subagents, messenger: messages.mainMessenger, nudge: (id: string) => id === MORE_TOOLS ? undefined : planNudge.after(id) }),
        onProgress: options.subagent
          ? () => {}
          : (callID, text) => view.progress?.(callID, toolNames.get(callID) ?? "running", text),
        // The tools report the path once the file is written, and again with their result
        onMetadata: (_callID, patch) => {
          const path = patch["filePath"]
          if (typeof path === "string" && kept.has(path)) checkpoints.wrote(owner, path)
        },
        // recall's source: this session's whole record, compacted turns included. Read live
        // — the turn in progress is part of what it may look up
        history: () => store.listAll(sessionID),
        // The same object as the catalogue in system; see the star above
        skills: () => visibleSkills(),
        mayRead: (path, real) => gate.mayRead(path, real),
        // The tool the model uses to look at its own context (see tool/context-window.ts).
        // Computed live — it's asked **in the middle** of a turn, and that turn has already
        // stuffed quite a lot into the window.
        // ★ The main session's copy goes through the same measure() as the gauge in the
        //   UI; compute it separately on each side and sooner or later you get "it says
        //   there's plenty of room, while the status line is red"
        context: () =>
          options.subagent
            ? toContextView(
                contextReport({
                  history: store.listAll(sessionID),
                  system: subagentSystem(),
                  tools: subagentTools(),
                  skills: skillCatalogue(visibleSkills()),
                  info: models.current.info,
                }),
              )
            : toContextView(gauge.measure()),
      },
      call,
    )
  }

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
    tools: subagentTools,
    toolNames: prompt.subagentToolNames,
    system: subagentSystem,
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
    // Leave a trail on start and finish. Same reason as background processes — something
    // spending money in the background should at least leave one line when it starts and
    // one when it ends
    observer: (event) => {
      if (event.kind === "started") {
        const line = t.agentStarted(event.job.id, event.job.command)
        notice({ tone: "info", mark: "▸", text: line })
        return
      }
      // A stopped one (exit is null) doesn't count as a failure: the user pressed that
      // themselves, and a red ✗ would only make them think something went wrong
      const bad = event.job.signal === undefined && event.job.exit !== 0
      const how = event.job.signal
        ? t.agentStopped
        : bad
          ? t.agentFailed(t.jobExitCode(String(event.job.exit ?? "?")))
          : `${t.agentDone(event.job.steps ?? 0)} · ${t.ctxSpentShort(
              compactNumber(event.job.tokensIn ?? 0),
              compactNumber(event.job.tokensOut ?? 0),
            )}`
      const line = t.agentEnded(event.job.id, how)
      notice(bad ? { tone: "bad", mark: "✗", text: line } : { tone: "good", mark: "·", text: line, quiet: true })
      // ★ Reports are **pushed** to the main agent, not fetched by it. See deliverReport
      messages.deliverReport(event.job)
    },
    // Read live. `/agentflow` changes scheduling for the **next** task; ones already
    // running are left alone
    flow: () => settings.agentflow,
    flowTotal: prompt.subagentTotal,
    // The pinned agents row reads list() at paint time; this only says "paint again"
    onChange: () => liveChanged(),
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
    if (event.type === "recovery") notice({ tone: "info", mark: "↻", text: recoveryLine(event.kind), quiet: true })
    else if (event.type === "results.cleared") notice({ tone: "info", mark: "⌦", quiet: true, text: uiText(
      `context nearly full: ${event.results} old tool results set aside, ${compactNumber(event.tokensBefore - event.tokensAfter)} freed`,
      `上下文将满：已移出 ${event.results} 条旧工具结果，释放 ${compactNumber(event.tokensBefore - event.tokensAfter)}`,
      `コンテキストが残りわずか：古いツール結果 ${event.results} 件を外し、${compactNumber(event.tokensBefore - event.tokensAfter)} を空けました`,
    ) })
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

  /**
   * @param text What the user said this turn. **Omitted = go on answering the unanswered
   *   message in history** — that's how subagent reports come in (see deliverReport): it's
   *   a synthetic message, not a new user request.
   */
  /**
   * Read the images the user's line refers to (see host/attachments.ts) and say what was
   * attached — the line alone shows `@shot.png`, not whether shot.png got in.
   *
   * ★ A problem never blocks the turn: the text still goes, and the receipt says which
   *   image didn't. Refusing to send a whole question over one oversized screenshot would
   *   trade the user's words for our limit.
   */
  const attachImages = async (text: string): Promise<Attachment[]> => {
    if (imageReferences(text).length === 0) return []
    const { images, problems } = await collectImages(text, { cwd })
    for (const image of images) {
      const line = t.imageAttached(image.filename, formatBytes(image.bytes), image.resized)
      notice({ tone: "info", mark: "⧉", text: line })
    }
    for (const problem of problems) {
      const line = imageProblem(problem)
      notice({ tone: "warn", mark: "⌁", text: line })
    }
    // Kept even so: switching to a model that takes images later makes them visible, and
    // this one gets a note saying an image was there (see toModelMessages). Only shown
    // when the user set false themselves — the default is yes
    if (images.length > 0 && models.current.info.images === false) {
      const line = t.imageTextOnly(models.current.spec)
      notice({ tone: "warn", mark: "⌁", text: line })
    }
    return images.map((image) => ({ mediaType: image.mediaType, filename: image.filename, url: image.url }))
  }

  const runTurn = async (input?: TurnInput): Promise<TurnOutcome> => {
    let text = input?.text
    // The interactive box already did this on paste (ShellDeps.pasteText); -p and piped
    // input arrive here with the data: URL still in them
    if (text !== undefined) text = saveDataImages(text, join(dataDir(), "clipboard"))
    store.createSession(session.id, cwd)
    if (text !== undefined) void titleSession(session.id, store.getSession(session.id)?.preview || text)
    let stopped = false
    // Before the notes: what they say is fitted to the tools this session has, and the list of
    // tools stands from here on
    if (awaitServers) {
      awaitServers = false
      await Promise.race([mcp.settled(MCP_PATIENCE_MS), new Promise<void>((resolve) => { stopWaiting = () => { stopped = true; resolve() } })])
      stopWaiting = () => {}
    }
    // ★ **Before** the user's message — reading down, it's "the switch was flipped, then they
    //   said this"; the other order would read as an extra demand attached to their message
    prompt.tellChanges()
    view.turnStart?.()
    const attachments = [...(input?.attachments ?? []), ...(text !== undefined ? await attachImages(text) : [])]
    if (closing) return { interrupted: true }
    const run = runner.start({
      sessionID: session.id,
      model: models.current.ref,
      ...(text !== undefined ? { text } : {}),
      ...(input?.id ? { clientID: input.id } : {}),
      ...(input?.context ? { background: [{ type: "text", text: input.context }] } : {}),
      ...(options.maxTurns !== undefined ? { maxSteps: options.maxTurns } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...settings.request(),
    })
    turnSignal = run.controller.signal
    // Interrupted before there was a turn: it still records what was asked, and stops there
    if (stopped) void runner.cancel(session.id)
    const outcome: TurnOutcome = {}
    try {
      const result = await run.promise
      outcome.verdict = result.verdict
      // ★ Images are sent by default (see ModelConfig.images), so a text-only endpoint
      //   fails every turn from the first image on — and its error rarely names the
      //   switch. Worded as "if" because the failure may be anything else; one extra line
      //   on a failed turn is cheap, a session stuck with no clue is not.
      if (result.error && models.current.info.images !== false && liveHistory(store.listAll(session.id)).messages.some((entry) => entry.parts.some((part) => part.type === "file"))) {
        const line = t.imageRejectedHint(models.current.spec)
        notice({ tone: "warn", mark: "⌁", text: line })
      }
      // The error event already put it on screen; callers need it for the exit code and to
      // not resume. Without it `-p` exited 0, and an unanswered history was sent again at once
      if (result.error) {
        outcome.error = describe(result.error)
        outcome.errorKind = errorKind(result.error)
      }
      if (result.interrupted) {
        interruptions++
        outcome.interrupted = true
        notice({ tone: "warn", mark: "⌁", text: t.interrupted })
      }
      if (result.hitStepLimit) {
        outcome.hitStepLimit = true
        notice({ tone: "warn", mark: "⌁", text: t.stepLimit })
      }
      const why = verdictLine(result.verdict)
      if (why) notice({ tone: "warn", mark: "⌁", text: why })
    } catch (error) {
      outcome.error = describe(error)
      outcome.errorKind = errorKind(error)
      notice({ tone: "bad", mark: "✗", text: outcome.error })
    } finally {
      turnSignal = undefined
    }
    return outcome
  }

  /**
   * Whether history holds a message nobody has answered.
   *
   * The criterion is **shared** with the main loop (isSettled in agent/loop.ts) — write it
   * twice and sooner or later "the UI thinks it's answered, while the loop wants another
   * turn".
   */
  const hasUnanswered = (): boolean => {
    const history = store.listLive(session.id)
    return history.at(-1)?.info.id !== heldAt && !isSettled(history)
  }

  /** The message a rewind left as the last one. See HostSession.rewound */
  let heldAt: string | undefined

  // After a tool call another request follows, so a note costs no round of its own
  emitter.on((event) => {
    if (event.type === "tool.state" && event.part.state.status === "completed" && turnSignal?.aborted === false) prompt.tellChanges()
  })

  /**
   * A message the user slips in **while it's still running**, inserted into the current
   * session on the spot.
   *
   * ── Why not queue it until this turn ends ──
   * The main loop rereads the full history from the store every turn (see agent/loop.ts),
   * so the inserted message is seen at the **next turn boundary** — it may be reading its
   * third file just as the user says "never mind that, run the tests first". Queued, the
   * message would only take effect once it had finished the whole thing, which is exactly
   * what the user wanted to stop.
   *
   * ★ This path is **the same mechanism** as subagent reports (see injectSynthetic); the
   *   only difference is a synthetic flag: a report isn't something the user said, while
   *   this is — it must show up in the scrollback and be recognized as
   *   the user's own words when resuming a session.
   *
   * ⚠ Slash commands don't take this path (the caller filters them out). `/clear` swaps
   *   the session, `/compact` folds history; touching them mid-run pulls the ground out
   *   from under it — those still queue and run after this turn ends.
   */
  const steer = ({ text, id, attachments, context }: TurnInput): boolean => {
    // A line that names images waits for its own turn: this is synchronous and reading
    // (maybe shrinking) them isn't, and a message the running turn sees at its next step
    // without its images would be answered as if there were none
    if (imageReferences(text).length > 0 || hasDataImage(text)) return false
    appendUserMessage(store, { sessionID: session.id, text, ...(id ? { clientID: id } : {}), ...(attachments ? { attachments } : {}), ...(context ? { background: [{ type: "text", text: context }] } : {}) }, emitter)
    return true
  }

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
    if (options.report) writeFileSync(resolve(options.report), JSON.stringify({
      version: 1, model: models.current.spec, sessionID: session.id,
      elapsedMs: Date.now() - invocationStarted, approvals: approvalCount, interruptions,
      requests: usageRecords,
      execution: aggregateExecutionUsage(usageRecords),
      cache: {
        ...aggregateCacheDiagnostics(usageRecords.flatMap(record => record.cache ? [record.cache] : [])),
        adapter: OPENAI_CACHE_RULES,
        adapters: CACHE_ADAPTERS,
        unsupportedOrUncapturedRequests: usageRecords.filter(record => !record.cache).length,
        scope: "Responses, Chat Completions and Anthropic requests captured in this invocation only. Unknown token ceilings and TTL remain null/uncertain; segment matching is not token LCP.",
      },
      tokens: billedFromHistory(usageRecords.map(record => ({ parts: [{ type: "step-finish", tokens: record.tokens }] }))),
      subagents: subagents.list().map(j => ({ id: j.id, input: j.tokensIn ?? null, output: j.tokensOut ?? null })),
      apiCostUSD: null, costNote: "No provider prices configured; token counts are reported, not a fabricated dollar amount.",
      tokenScope: "Invocation only, including main, subagents, titles and compaction. Requests without usage have unknown cost.",
      sandbox: sandboxStatus(access),
    }, null, 2) + "\n", { mode: 0o600 })
    stopUsage()
    access.dispose()
    titleAbort.abort()
    store.close()
  }

  const host: HostSession = {
    emitter, subagents, runner, runTurn, session, cwd, root,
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
      stopWaiting()
      void runner.cancel(session.id)
      compaction?.abort()
      check.abort()
    },
    turnSignal: () => turnSignal,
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
    steer,
    noteToModel: (text) => inbox.later(text),
    hasUnanswered,
    rewound: ({ cut, note }) => {
      if (cut) {
        heldAt = store.listLive(session.id).at(-1)?.info.id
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
        ...(turnSignal ? [uiText("this turn", "当前这一轮", "このターン")] : []),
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

/**
 * Report → the shape the tool side understands (see ContextView in tool/types.ts).
 *
 * The tool layer doesn't know ContextReport, and shouldn't — it's the main loop's ledger,
 * which also holds things like ratio / limitSource that only the UI has use for.
 */
function toContextView(report: ContextReport): {
  used: number
  budget: number
  limit: number
  estimated: boolean
  messages: number
  folded: number
  slices: Array<{ key: string; tokens: number }>
} {
  return {
    used: report.used,
    budget: report.budget,
    limit: report.limit,
    estimated: report.estimated,
    messages: report.messages,
    folded: report.folded,
    slices: report.slices,
  }
}

/**
 * A one-line description of how it exited. Killed by a signal and exit 1 are two
 * different things; don't write both as "failed"
 */
function exitLabel(exit: number | null | undefined, signal: string | undefined): string {
  if (signal) return t.jobExitKilled(signal)
  if (exit === undefined) return uiText("exit code unknown", "退出码未知", "終了コード不明")
  return t.jobExitCode(exit === null ? "?" : String(exit))
}

/** 1.2 MB / 340 KB — for the attachment receipts, where exact bytes mean nothing */
function formatBytes(bytes: number): string {
  return bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1_000))} KB`
}

function imageProblem(problem: ImageProblem): string {
  if (problem.kind === "too-many") return t.imageTooMany(problem.limit)
  const name = basename(problem.path)
  return problem.kind === "not-image" ? t.imageNotImage(name) : t.imageTooLarge(name, formatBytes(problem.bytes))
}

/** What went wrong with a reply, while the turn goes on */
function recoveryLine(kind: RecoveryKind): string {
  switch (kind) {
    case "repeat": return uiText("the model repeated a call; told it so", "模型重复了同一调用，已提示", "同じ呼び出しの繰り返しをモデルに伝えました")
    case "leaked-call": return uiText("a tool call came out as text; asked for it again", "工具调用被写成了文本，已要求重发", "ツール呼び出しがテキストで出力されたため、再送を求めました")
    case "thinking": return uiText("thinking didn't come to an end; asking again without it", "思考没有结束，关闭思考后重试", "思考が終わらないため、思考なしで再試行します")
    case "empty": return uiText("the reply was empty; asked again", "回复为空，已重新请求", "空の応答だったため、再度求めました")
    case "truncated": return uiText("the reply hit the output limit; asked for the rest", "回复达到输出上限，已要求继续", "応答が出力上限に達したため、続きを求めました")
    case "cut-call": return uiText("a tool call was cut off and didn't run", "工具调用被截断，未执行", "ツール呼び出しが途中で切れ、実行されませんでした")
  }
}

/** Why the turn ended without an answer. undefined = it has one, or its own line was shown already */
function verdictLine(verdict: Verdict): string | undefined {
  switch (verdict) {
    case "empty": return uiText("stopped: the model gave no answer", "已停止：模型没有给出回答", "停止しました：モデルが回答を返しませんでした")
    case "truncated": return uiText("stopped: the reply was cut off by the output limit", "已停止：回复被输出上限截断", "停止しました：応答が出力上限で途切れました")
    case "loop": return uiText("stopped: the model kept making the same calls", "已停止：模型一直重复相同的调用", "停止しました：モデルが同じ呼び出しを繰り返しました")
    case "leaked-tool-call": return uiText(
      "stopped: the model's tool calls arrive as text. The server may need --jinja (llama.cpp) or --tool-call-parser (vLLM)",
      "已停止：模型的工具调用以文本形式返回。服务器可能需要 --jinja（llama.cpp）或 --tool-call-parser（vLLM）",
      "停止しました：ツール呼び出しがテキストで届きます。サーバーに --jinja（llama.cpp）または --tool-call-parser（vLLM）が必要な可能性があります",
    )
    default: return undefined
  }
}

function describe(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error))
}

function sessionInUse(holder: Peer): string {
  return uiText(
    `This session is open in another alfa (process ${holder.pid}, ${holder.directory}). Close it there first.`,
    `此会话已在另一个 alfa 中打开（进程 ${holder.pid}，${holder.directory}）。请先在那里关闭。`,
    `このセッションは別の alfa（プロセス ${holder.pid}、${holder.directory}）で開かれています。先にそちらを閉じてください。`,
  )
}
