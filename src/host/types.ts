/**
 * What a front end and a session say to each other. The terminal is one front end; a host
 * program on the other end of a pipe is another.
 */
import type { Relief } from "../agent/auto-compact.ts"
import type { CompactFn } from "../agent/compact.ts"
import type { ContextMeter, ContextReport } from "../agent/context.ts"
import type { Emitter, UIEvent } from "../agent/events.ts"
import type { Verdict } from "../agent/loop.ts"
import type { Runner } from "../agent/runner.ts"
import type { SubagentJobs } from "../agent/subagent.ts"
import type { Attachment } from "../agent/user-message.ts"
import type { AuthStore } from "../config/auth.ts"
import type { Config, LanguageConfig, TrustState } from "../config/config.ts"
import type { Extensions } from "../extension/api.ts"
import type { WorkspaceLabel } from "../fs/workspace.ts"
import { t, uiText } from "../i18n/index.ts"
import type { DiagnosticSnapshot } from "../llm/diagnostics.ts"
import type { LLMErrorKind } from "../llm/errors.ts"
import type { buildRegistry } from "../llm/setup.ts"
import type { ModelInfo, ModelRef, ReasoningEffort } from "../llm/types.ts"
import type { McpProblem } from "../mcp/config.ts"
import type { McpStatus } from "../mcp/manager.ts"
import type { PermissionGate, PromptRequest } from "../permission/gate.ts"
import type { PermissionMode } from "../permission/mode.ts"
import type { PermissionRules } from "../permission/user-rules.ts"
import type { SkillSet } from "../prompt/skills.ts"
import type { AccessManager } from "../security/access.ts"
import type { SshHostAccess } from "../security/ssh-access.ts"
import type { Checkpoints } from "../session/checkpoint.ts"
import type { Store, SessionInfo } from "../session/store.ts"
import type { JobSnapshot } from "../tool/background.ts"
import type { TodoItem } from "../tool/todo.ts"
import type { Answer, AskDecision, Question, ToolDef } from "../tool/types.ts"

export type NoteTone = "info" | "good" | "warn" | "bad"

/** One line of record: something happened that isn't part of the model's answer */
export interface Notice {
  tone: NoteTone
  /** Plain text; how a tone looks is up to the view */
  text: string
  /** The character the terminal puts in front */
  mark?: string
  /** True for good news nobody needs to look at */
  quiet?: boolean
}

/** What whoever shows the session has to supply */
export interface HostView {
  event(event: UIEvent): void
  /** The same for a subagent's own stream, named by its job */
  subagentEvent?(job: string, event: UIEvent): void
  /** Live output of a running tool, the latest tail each time. undefined = it settled */
  progress?(callID: string, tool: string, text: string | undefined): void
  /** The signal is the asker's: once it aborts, nobody waits for the answer any more */
  permission(request: PromptRequest, signal: AbortSignal | undefined): Promise<AskDecision>
  ask(question: Question, signal: AbortSignal | undefined): Promise<Answer>
  notice(notice: Notice): void
  /** A longer answer to the user, not from the model */
  reply(text: string, tone?: NoteTone): void
  turnStart?(): void
  /** Somebody is writing the next message at this moment, or one waits for its turn. News that can wait goes along with it */
  writing?(): boolean
  /** What `/model` can switch to, at the start and whenever it changes */
  modelsChanged?(choices: string[]): void
}

export interface HostOptions {
  cwd: string
  root: string
  config: Config
  /** Credentials to use instead of the stored ones, e.g. a key handed over for this run */
  auth?: AuthStore
  registry: ReturnType<typeof buildRegistry>
  model: { spec: string; ref: ModelRef; info: ModelInfo }
  /** Default: what the configuration remembers, and "auto" without that */
  mode?: PermissionMode
  /** Refuse whatever the mode would ask about. A host calls default with this "dontAsk" */
  dontAsk?: boolean
  /** Rules on top of the user's own, e.g. files the host protects. They hold in every mode */
  permissions?: PermissionRules
  thinking?: boolean
  /** null = send none, even if the configuration remembers one */
  effort?: ReasoningEffort | null
  /** Carry on with this session. UnknownSessionError if there is none */
  sessionID?: string
  /** Carry on with the newest session of this directory, if there is one */
  continueLatest?: boolean
  /** Work in a copy of the session that is carried on with; the original stays as it is */
  fork?: boolean
  /** The id of the new session or copy. It must not exist yet */
  newSessionID?: string
  /** Whether a new session gets a title from the model. Default true */
  title?: boolean
  /** Whether other sessions on this machine can send this one messages. Default true */
  reachable?: boolean
  /** Write the metrics of the run to this file when it closes */
  report?: string
  /**
   * Write settings changed in the session to the user's configuration, as the terminal does.
   * Default true. False for a driven session: its mode, model or effort is not what the user
   * wants for every session after it
   */
  persist?: boolean
  /** Whether to trust this folder, for this run only. Default: what is remembered for it */
  trust?: "trusted" | "untrusted"
  /** Tools the front end implements itself, offered next to the built-in ones */
  tools?: ToolDef<any>[]
  /**
   * Nobody can answer a question or approve a call in this run: `-p`, a pipe, a host without
   * a channel for it. The model is told so, and gets no tool that asks
   */
  unattended?: boolean
  /** Added to the end of the main agent's system prompt. Subagents don't get it */
  appendSystemPrompt?: string
  /** Model requests per turn at most. Default MAX_STEPS */
  maxTurns?: number
  /**
   * Open even if the model's window is too small to work in. Every turn then fails with the
   * reason, until another model is chosen or the server has more. Default: ContextTooSmallError
   */
  openAnyway?: boolean
}

export interface LimitCaps {
  context?: number
  output?: number
  /** Where history is relieved, in percent of the window */
  compactPercent?: number
}

export class UnknownSessionError extends Error {
  constructor(id: string) {
    super(uiText(`No session "${id}".`, `没有会话“${id}”。`, `セッション「${id}」はありません。`))
    this.name = "UnknownSessionError"
  }
}

/** The id asked for a new session belongs to one already */
export class SessionExistsError extends Error {
  constructor(id: string) {
    super(uiText(`Session "${id}" already exists.`, `会话“${id}”已存在。`, `セッション「${id}」はすでに存在します。`))
    this.name = "SessionExistsError"
  }
}

/** The model's window can't hold the instructions, one tool result and a reply */
export class ContextTooSmallError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ContextTooSmallError"
  }
}

/** Another live process has the session open. See Store.claim */
export class SessionInUseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SessionInUseError"
  }
}

/** The history and the files can't be changed under a turn that is running */
export class TurnRunningError extends Error {
  constructor() {
    super(t.resumeBusy)
    this.name = "TurnRunningError"
  }
}

export interface TurnInput {
  text: string
  /** The sender's own id for the message. See UserMessage.clientID */
  id?: string
  /** Images already at hand. The ones the text names (`@shot.png`) are read by runTurn */
  attachments?: Attachment[]
  /** For the model alone, ahead of the text: what the message refers to, e.g. the skill it runs */
  context?: string
}

/**
 * Turn outcomes decide whether automatic continuation and compaction may proceed.
 */
export interface TurnOutcome {
  /** Absent if the turn never got to the model */
  verdict?: Verdict
  interrupted?: boolean
  hitStepLimit?: boolean
  error?: string
  /** What kind of error, with one */
  errorKind?: LLMErrorKind
}

/** Ended on its own terms. Anything else must not be carried on with automatically */
export function finished(outcome: TurnOutcome): boolean {
  return !outcome.interrupted && !outcome.hitStepLimit && outcome.error === undefined && (outcome.verdict ?? "answered") === "answered"
}

export interface HostSession {
  emitter: Emitter<UIEvent>
  subagents: SubagentJobs
  extensions: Extensions
  access: AccessManager
  sshAccess: SshHostAccess
  runner: Runner
  /**
   * One turn, start to end. Nothing given = go on answering the unanswered message in
   * history (subagent reports use this). Turns go through a TurnQueue (host/queue.ts);
   * call this directly only where nothing else can arrive.
   */
  runTurn(input?: TurnInput): Promise<TurnOutcome>
  /**
   * Mutable box for the current session. **Don't pull the id out and keep it** — /resume
   * swaps it
   */
  session: { id: string }
  cwd: string
  root: string
  /** cwd / root as shown to the user. The always-visible "where am I" in the UI */
  workspace: WorkspaceLabel
  /**
   * The current model string. **Read live** — `/model` swaps it, and anywhere that stores
   * a copy stays stuck on the old one forever
   */
  spec(): string
  store: Store
  /** Copies of the files the tools changed. rewindSession in host/actions.ts is the way to go back */
  checkpoints: Checkpoints
  titleSession(sessionID: string, initialPrompt: string): Promise<void>
  /**
   * The context gauge. The status line reads it every frame, so it must be **cached**, not
   * computed live
   */
  meter: ContextMeter
  /** How much is used now, and by whom. Used by `/context` */
  diagnostics(): DiagnosticSnapshot
  measure(): ContextReport
  /** A turn finished: re-estimate + one reminder when nearly full */
  settleContext(): void
  /** Have the summary written, and nothing else. `relief` does the rest */
  compact: CompactFn
  /** Makes room in the history: the loop, /compact and the end of a turn all go through it */
  relief: Relief
  /**
   * The user wants to stop what's in progress.
   *
   * Not just this turn: compaction is also something **that takes tens of seconds**, and
   * when the user presses esc they don't know which kind they're waiting on. Both share
   * one entry point so that "I pressed it and nothing happened" never occurs.
   */
  interrupt(): void
  /**
   * Interface / reply language. /language can change it, so it's a live object, not a
   * snapshot
   */
  language: Required<LanguageConfig>
  /**
   * The current turn's abort signal. On interrupt, any pending permission question must be
   * taken down along with it.
   */
  turnSignal(): AbortSignal | undefined
  /** Background processes started by bash */
  jobs(): readonly JobSnapshot[]
  /** The checklist the pinned plan row shows; replaced on session switch and compaction */
  plan: { items: TodoItem[] }
  /** Install the repaint for changes the main event stream doesn't carry */
  onLiveChange(handler: () => void): void
  /**
   * Subagents dispatched by task. **Listed separately** from processes (`/agents` vs
   * `/jobs`); see the two data sources in main()
   */
  agents(): readonly JobSnapshot[]
  /** `/agents kill`: stop every working subagent. They keep their conversations. Returns their names. */
  killAgents(): Promise<string[]>
  /** `/agents <id> suspend`: stop it but keep its memory for resume. Returns the receipt. */
  suspendAgent(id: string): Promise<string>
  jobOutput(id: string, kill: boolean): Promise<string>
  /**
   * Put a message into the turn that is running: the model sees it at its next step.
   *
   * Returns false = it has to be a turn of its own. Its text names images, which have to be
   * read first, and by then the running turn may have seen the text without them.
   */
  steer(input: TurnInput): boolean
  /**
   * Something the model should know with its next request, built with note() in
   * prompt/note.ts. Synthetic: the transcript doesn't show it. It never starts a turn.
   *
   * Changes of mode, sandbox, grants, trust and agentflow need no call: the session compares
   * what the model was told with what holds, and says the difference itself.
   */
  noteToModel(text: string): void
  /** Whether history holds an unanswered message (that's how subagent reports come in) */
  hasUnanswered(): boolean
  /**
   * Called by rewindSession (host/actions.ts) once it is done.
   *
   * cut = messages were deleted, so what history ends with now needs no answer until
   * something is added: it can be the first half of a turn, and the queue would go on with
   * it. The note reaches the model with the next message, if it still belongs to this session.
   */
  rewound(result: { cut: boolean; note?: string }): void
  /** Subagents still at work or waiting for their turn. Their reports are yet to come */
  agentsPending(): boolean
  /** Being closed: the store may be gone, so nothing may read or write history */
  closing(): boolean
  /**
   * Called when something needs answering and no turn is running: a report, a message from
   * another agent. TurnQueue installs itself here
   */
  onWake(handler: () => void): void
  /**
   * Stop all subagents; returns how many were stopped.
   *
   * Used by `/clear` and `/resume`: after switching conversations, the conclusions those
   * subagents bring back have nowhere to go (the session that dispatched them is gone),
   * while they keep burning money. **Background processes are not included** — a dev
   * server has nothing to do with which session you're in.
   */
  stopAgents(): number
  /** What the model is offered now, by id */
  toolIDs(): string[]
  /**
   * The permission gatekeeper. Both commands and the UI read its mode — there's only one
   * source of truth.
   */
  gate: PermissionGate
  setMode(mode: PermissionMode, options?: { dontAsk?: boolean }): Promise<void>
  /**
   * Rules on top of the user's own and those of HostOptions.permissions; they replace the ones
   * set here before. In force from the next call on. Throws if one can't be read, and then
   * nothing has changed.
   */
  setPermissions(rules: PermissionRules): void
  /** What the next request says about extended thinking; undefined = nothing, the model decides */
  thinking(): boolean | undefined
  /** Toggle extended thinking and remember it. Effective next turn — no restart needed */
  setThinking(value: boolean): void
  /** Reasoning effort; undefined = the model's default, "none" exactly when thinking is off */
  effort(): ReasoningEffort | undefined
  setEffort(value: ReasoningEffort | undefined): void
  /**
   * agentflow: when on, the max number of concurrent subagents; false = off. Read and
   * written by `/agentflow`
   */
  agentflow(): number | false
  setAgentflow(value: number | false): void
  /** How many subagents may be queued or running at once while agentflow is on */
  flowTotal(): number
  /** What notes in the conversation have told and still holds, for the text that replaces them */
  standingLines(): string[]
  /** Self-compact when the window is nearly full. Read and written by `/compact auto` */
  autoCompact(): boolean
  setAutoCompact(value: boolean): void
  setSandbox(enabled: boolean): Promise<void>
  /** Read and written by `/model` and the `/setting` screen */
  models: {
    limit(): { context: number; output: number }
    /**
     * Upper limits for this run, whichever model it uses. They never raise what the model
     * has. A returned sentence = the window would be too small, and nothing changed.
     */
    cap(caps: LimitCaps): string | undefined
    setLimit(limit: { context: number; output: number }): void
    /**
     * Which ones to list on tab. Empty doesn't mean broken, just that nobody configured any
     * (see catalog in llm/registry.ts)
     */
    choices(): string[]
    /**
     * Whether the current model supports extended thinking. Switching to one that doesn't
     * while /think is on must be called out on the spot
     */
    supportsThinking(): boolean
    /** Whether the model thinks when nothing was chosen. undefined = nobody knows */
    thinksUnasked(): boolean | undefined
    /**
     * The reason it can't be saved (the environment variable overrides config at
     * startup). undefined if it can be saved
     */
    rememberBlockedBy(): string | undefined
    reload(): void
    /**
     * Switch over. **Either everything switches or not a single field changes** — a
     * returned sentence means it didn't switch, and says why (unknown provider / no key
     * for it, a window too small to work in). Its server is asked first, which may take a
     * moment.
     */
    switch(spec: string, remember?: boolean): Promise<string | undefined>
    /** auto mode's classifier model; undefined = the conversation's model */
    classifier(): string | undefined
    /**
     * Change it and save it. Resolved first, like switch: a returned sentence means
     * nothing changed. undefined = follow the conversation's model again
     */
    setClassifier(spec: string | undefined): string | undefined
    /** false = auto runs everything unscored (Settings → Auto classifier → Off) */
    classifierEnabled(): boolean
    /** Takes effect on the next operation and is saved */
    setClassifierEnabled(on: boolean): void
  }
  /** Auto check before wrapping up (see agent/check.ts). Read/written by `/check` */
  check: {
    /** The command currently recognized. undefined = none detected in this project */
    command(): string | undefined
    enabled(): boolean
    setEnabled(value: boolean): void
    /** Run once right now. By the time it returns the receipt has been written */
    run(): Promise<void>
  }
  /** Which skills this session has loaded. See prompt/skills.ts */
  skillSet(): SkillSet
  /** MCP status and approval. See mcp/manager.ts */
  mcpStatuses(): McpStatus[]
  /** The same after asking every connected server whether it still answers; a few seconds at most */
  mcpCheck(): Promise<McpStatus[]>
  /** Start a server again and ask for its tools anew. True = it is ready */
  mcpReconnect(name: string): Promise<boolean>
  /** For this session. False = no such server, or it still needs approval */
  mcpSetEnabled(name: string, enabled: boolean): Promise<boolean>
  mcpShelf(): string[]
  /**
   * The config entries that couldn't be read. **Someone must speak them out loud** — see
   * the star in mcpCommand
   */
  mcpProblems(): McpProblem[]
  /** Take over writing to a session, before session.id changes to it. A returned sentence
   *  = another process has it open */
  claimSession(id: string): string | undefined
  /** This folder's trust piece. See host/trust.ts */
  trust: {
    state(): TrustState
    /**
     * Never asked, or trust was explicitly turned off last time. Only a host with a
     * keyboard can choose again.
     */
    needsChoice(): boolean
    empty(): boolean
    /** The day the trust mark was set. undefined if none (or not trusted now) */
    at(): string | undefined
    /**
     * The summary of what the review explicitly found. Only meaningful in the concerns
     * state; must be wrapped in an untrusted envelope before reaching the model.
     */
    concern(): string | undefined
    set(next: TrustState): void
    /** The opening choice: updates both this session's state and seenAt. */
    remember(next: TrustState): void
    /** Dispatch someone to read it through. A returned sentence = not dispatched: why */
    check(): Promise<string | undefined>
    running(): boolean
    /**
     * A background review can change the state at a moment with no keypress, so the input
     * host must actively redraw on it.
     */
    onChange(handler: () => void): void
  }
  mcpApprove(name: string): boolean
  /** The session `--continue` resumed at startup. Absent means a fresh one */
  continued?: SessionInfo
  /**
   * End it: turn, background jobs, subagents, MCP servers, store. Safe to call again, and
   * the only thing that leaves no process behind
   */
  close(): Promise<void>
}
