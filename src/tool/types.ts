/**
 * ★ The tool registration boundary.
 *
 * This file is a hard-constraint line: no file under src/tool/** may import "ai" or
 * "@ai-sdk/*". Tools only know the ToolDef / ToolContext here; translating them into the
 * SDK's shape happens in one place, src/llm/adapt-tools.ts.
 *
 * Why it had to be drawn on day one: later on we will add our own capabilities (a memory
 * layer, managing remote hosts, our own tool ecosystem), and those tools run in an
 * execution environment completely different from local tools. If tools grew directly on
 * the SDK's tool(), every new kind of tool would mean touching the loop.
 */
import type { ContextLimits } from "../agent/limits.ts"
import type { AccessManager } from "../security/access.ts"
import type { ZodType } from "zod"
import type { SkillSet } from "../prompt/skills.ts"
import type { AgentJobs } from "./background.ts"

/** Outcome of a permission prompt. */
export type AskDecision = "once" | "session" | "always" | "reject"

export interface AskInput {
  /** Permission key, usually the tool name (edit/write share "edit"). */
  permission: string
  /**
   * Concrete targets: paths, commands, URLs. One ask can cover several (after bash
   * splits a command, one per sub-command).
   */
  patterns: string[]
  /** Extra information for the UI to render, e.g. edit's diff. */
  metadata?: Record<string, unknown>
  /**
   * How the bash tool read its command. The gate decides by this reading and the tool runs the
   * line by it, so that both speak of the same line on the same disk.
   */
  shell?: import("../permission/shell.ts").ShellView
  /**
   * When true, the user may not pick "always" (e.g. the command contains a subshell, so
   * the reduction can't be trusted).
   */
  forbidAlways?: boolean
  /**
   * Override allow rules and force a prompt.
   *
   * For the case "the rules seem to allow it, but this call itself is risky": when the bash
   * splitter finds a subshell / redirect / privilege elevation / network egress, it must
   * ask even if `git *` is configured as allow — because the danger isn't in the command
   * name, it is in the structure around it.
   * (Pipes are **not** on this list: each segment goes through the rule table on its own,
   * see the note in bash/scan.ts.)
   * Note: force **cannot** turn a deny into an ask; under default/confirm, deny
   * short-circuits; auto allows everything wholesale, ahead of the rules.
   */
  force?: boolean
  /**
   * Which tool call this prompt belongs to.
   *
   * ★ **Filled in by ToolContext; tools must not pass it themselves** (see
   *   tool/context.ts). The callID is known the moment the context is built, and tools
   *   shouldn't care how the UI matches "what was asked" to "which card" — that is
   *   rendering's business.
   *
   * The UI uses it to **draw the authorization outcome back onto that very call**, rather
   * than starting another line below. Several tools may be running at once (the SDK runs
   * multiple calls in the same step concurrently), so it can't just guess "the last one
   * that's running".
   */
  callID?: string
  /**
   * Whose death this prompt dies with.
   *
   * ★ Without it, the UI hangs it on **the current turn** — right for the main agent,
   *   wrong for a subagent: that one runs in the background, and whether it lives or dies
   *   has nothing to do with the turn in the user's hands. The consequence of not wiring
   *   this is very concrete — after a subagent is stopped by `/clear`, its box is still in
   *   the queue; a while later the user presses "allow", and the edit / command of an
   *   **already dead** agent lands anyway.
   */
  signal?: AbortSignal
  /**
   * Which session's tool call this is. Filled in by the host, like callID; tools must
   * not pass it. auto mode's classifier reads the user's words from the main session and,
   * when this is a subagent's session, that subagent's brief (see permission/auto/).
   */
  sessionID?: string
}

/**
 * A question put to the user. See tool/ask.ts.
 *
 * ★ It is **not** the same thing as AskInput; don't think of them together: AskInput is
 *   "I'm about to touch this, may I", with only three answers, defined by the permission
 *   gate; this is "how do you want this handled", with options the model lists itself.
 *   The former is a security boundary, the latter part of the conversation — the only
 *   thing they share is that both have to stop and wait for a human, so both share the
 *   same modal queue in the UI (see `modal` in cli/terminal-view.ts).
 */
export interface Question {
  /** The question itself. One sentence, not a paragraph. */
  question: string
  options: QuestionOption[]
  /** Multi-select: the user may tick several. */
  multiple: boolean
  /**
   * Which tool call this question belongs to.
   *
   * ★ Same rule as AskInput.callID: **filled in by ToolContext; tools must not pass it
   *   themselves**.
   */
  callID?: string
  /**
   * When several are asked at once, which one this is.
   *
   * The UI must show it: someone answers one question and another box pops up on screen —
   * without "2/3" they can't tell whether this is "two more to go" or "it just thought of
   * another one". Omitted when there is only one in total.
   */
  position?: { index: number; total: number }
  /**
   * What this question was last answered with (present only when **going back to
   * change it**).
   *
   * The UI uses it to put the state back: what was ticked stays ticked, what was typed is
   * still there. Without putting it back, "go back to the previous question to see what I
   * just picked" simply can't be done — going back shows a blank question, when what the
   * user wants to confirm is precisely which one they picked.
   */
  previous?: Answer
}

export interface QuestionOption {
  /** The option itself. The answer goes back to the model verbatim, so it must stand alone */
  label: string
  /** One more line: why pick it, what it costs. If there's nothing to say, don't invent it */
  description?: string
  /**
   * The model's own pick. At most one per question, and always first (see normalize in
   * tool/ask.ts), so ⏎ and the card's starting cursor land on it without either needing
   * to know about it
   */
  recommended?: boolean
}

/**
 * The user's answer.
 *
 * ★ The four **must** be kept apart; merging any two of them makes the model do the
 *   wrong thing:
 *   picked      chose one of the given options — do that
 *   typed       none fit, typed something of their own — that's a new instruction, and
 *               it takes priority over the question itself
 *   cancelled   saw it but doesn't want to answer — don't ask the same thing again, find
 *               another way forward
 *   unavailable there is nobody on this path at all (-p / pipe / CI) — decide for
 *               yourself, and say plainly what you assumed
 */
export type Answer =
  | { kind: "picked"; choices: string[] }
  | { kind: "typed"; text: string }
  | { kind: "cancelled" }
  | { kind: "unavailable" }
  /**
   * "I want to go back to the previous question". **Not an answer** but a navigation — it
   * can only come up when several are asked at once, and it is always consumed by the ask
   * tool itself, never reaching the model (see tool/ask.ts).
   *
   * It lives in Answer rather than getting a return channel of its own: all four layers of
   * the asking path (tool → host → modal queue → state machine) pass this type along, and
   * one more channel would mean one more branch in each of the four.
   */
  | { kind: "back" }

export type PlanDecision =
  /** Plan mode isn't on */
  | { kind: "off" }
  /** Plan mode is over; `mode` is the one that holds now */
  | { kind: "approved"; mode: string }
  | { kind: "rejected"; comment?: string }

export interface ToolContext {
  runtime?(): import("../security/runtime.ts").RuntimeSnapshot
  ssh?(input: import("../security/ssh.ts").SshRequest, signal: AbortSignal, onProgress: (text: string) => void): Promise<import("../security/ssh.ts").SshResult>
  access?: AccessManager
  /** Current working directory. The base tools resolve relative paths against. */
  cwd: string
  /**
   * Workspace root (the git worktree root; falls back to cwd when it can't be derived).
   * The boundary for the out-of-bounds guard.
   */
  root: string
  sessionID: string
  messageID: string
  /** The toolCallId given by the provider. */
  callID: string
  /**
   * Abort signal. Long-running operations must check it themselves or forward it to child
   * processes.
   */
  abortSignal: AbortSignal
  /**
   * Request authorization from the user. Throws when rejected, so tools don't handle the
   * rejection branch themselves — the thrown error goes back to the model as the tool
   * result, so it tries a different approach.
   */
  ask(input: AskInput): Promise<void>
  /**
   * For a place that shows only while the call runs, such as the target of a redirect: throws if
   * a rule of the user forbids it, and asks if one wants that. Not wired = no rules on this path.
   */
  askRules?(input: AskInput): Promise<void>
  /**
   * Stop and ask the user something (see tool/ask.ts).
   *
   * Not wired means **there is no UI on this path** (test fixtures, a future
   * non-interactive host), and the tool must treat it as unavailable — not as "the user is
   * ignoring me" and hang there waiting. The genuine "nobody to ask" case is answered with
   * unavailable by the implementation itself: in -p and pipe mode the keyboard isn't
   * available, but the function is still wired then; it just replies "nobody here" at
   * once.
   */
  inquire?(question: Question): Promise<Answer>
  /**
   * **Which subagent** this call happens in (its name). Absent when the main agent runs
   * it itself.
   *
   * It has exactly one use: background processes it starts must be booked to it (see
   * JobSnapshot.owner in tool/background.ts) — a dev server a subagent started in passing,
   * with its start and stop reported into the conversation the user is reading, is a
   * crossed wire; the user didn't ask anyone to start it.
   */
  owner?: string
  /**
   * Subagents running in the background (see agent/subagent.ts).
   *
   * ★ It is **injected**, not imported — a subagent has to start a whole Loop, and
   *   src/tool doesn't know about the loop.
   *   Only the interface is known here. Not wired = this host can't start subagents, and
   *   the `task` tool says so plainly.
   */
  agents?: AgentJobs
  /**
   * Where `message` sends to (see tool/message.ts). Wired per caller: the main agent
   * reaches its subagents and other live sessions, a subagent reaches only "main".
   */
  messenger?: import("./message.ts").Messenger
  /**
   * Asked after a tool call succeeds: text to append to what the model reads, or
   * undefined. Only the main agent's context has one (see PlanNudge in tool/todo.ts).
   */
  nudge?(toolId: string): string | undefined
  /**
   * This session's whole stored history, compacted parts included (see tool/recall.ts).
   * Not wired = no store on this path.
   */
  history?(): import("../session/schema.ts").MessageWithParts[]
  /**
   * Show the user a plan and ask to begin (see tool/exit-plan.ts). Not wired = there is nobody
   * who could approve one on this path.
   */
  exitPlan?(plan: string): Promise<PlanDecision>
  /**
   * May this file (absolute path) be read without a question? False when a rule forbids it or
   * it may hold secrets. For tools that go through many files, which skip such a file and name
   * it: one `.env` used to be enough to refuse a whole search. Not wired = only the built-in
   * list of secret names decides.
   *
   * @param real Where the file really is, if the tool knows: finding out takes longer than the rest
   */
  mayRead?(path: string, real?: string): boolean
  /**
   * To be called with the absolute path right before a tool changes a file, so the change can
   * be undone (see session/checkpoint.ts). Not wired = nothing keeps copies on this path.
   */
  checkpoint?(path: string): Promise<void>
  /** What the model's window allows. Absent = the numbers of a large window; read it through limitsOf */
  limits?: ContextLimits
  /** Push intermediate progress to the UI (never enters the model's context). */
  onProgress(text: string): void
  /** Accumulate into this call's metadata; visible to both the UI and storage. */
  metadata(patch: Record<string, unknown>): void
  /**
   * Which skills this session has at hand (see prompt/skills.ts).
   *
   * ★ **Injected** rather than letting the tool scan the disk itself: the catalogue is
   *   that passage in the system prompt, the body is fetched by this tool — if each side
   *   scanned on its own, sooner or later you'd get "listed in the catalogue, but opening
   *   it says it doesn't exist". The same thing should only be found once.
   *
   * Not wired = no skills on this path (test fixtures), and the tool says so plainly.
   */
  skills?(): SkillSet | undefined
  /**
   * What the context window holds right now. See tool/context-window.ts.
   *
   * Not wired means undefined — that is "no such capability here" (one-shot mode, test
   * fixtures), not "the window is empty", and the tool must tell the two apart.
   */
  context?(): ContextView | undefined
}

/**
 * The **shape** of context usage.
 *
 * Only the shape is declared; ContextReport from `src/agent/context.ts` is not imported:
 * `src/tool` doesn't know about the loop.
 * The value is injected by the CLI layer when it builds the ToolContext.
 */
export interface ContextView {
  /** How many tokens are in use now */
  used: number
  /**
   * The line that counts as 100%. Smaller than limit — room has to be left for the reply
   * and for compaction itself
   */
  budget: number
  /** The model's context window */
  limit: number
  /** This number is a local estimate (the provider hasn't reported yet) */
  estimated: boolean
  /** Number of messages that will be sent to the model */
  messages: number
  /** Number folded away by compaction and no longer sent */
  folded: number
  slices: Array<{ key: string; tokens: number }>
}

export interface ToolResult {
  /** The text returned to the model. */
  output: string
  /** Structured extras for the UI / storage. truncated is a convention field, required. */
  metadata: Record<string, unknown> & { truncated: boolean }
  /** A one-line summary, used as the tool card title in terminal rendering. */
  title?: string
}

/**
 * What a description may depend on. All of it holds for a whole session with one model: a
 * text that changed between two calls would change the start of the prompt, and the cache
 * with it.
 */
export interface ToolSetup {
  limits: ContextLimits
}

/** Fixed, or rendered for the model. Without a setup: a large window */
export type ToolText = string | ((setup?: ToolSetup) => string)

/** The texts of a tool. Who gets which is decided in tool/present.ts */
export interface ToolTexts {
  description: ToolText
  /** Only what the model is shown. The arguments are checked against ToolDef.parameters */
  parameters?: ZodType | ((setup?: ToolSetup) => ZodType)
}

export interface ToolDef<Args = unknown> {
  id: string
  description: ToolText
  parameters: ZodType<Args>
  /**
   * JSON Schema handed straight to the provider. For tools whose **parameter shape isn't
   * ours to define** (today only MCP: whatever shape the server reports is the shape).
   *
   * ── Why not convert it to zod ──
   * JSON Schema → zod → back to JSON Schema is a lossy round trip: anyOf, $ref, custom
   * formats, nested oneOf — each needs a zod equivalent, and whatever has none can only be
   * dropped. And the dropped part raises no error — it shows up as the model receiving a
   * looser shape than the server actually requires, then getting rejected by the server
   * at call time, with the error pointing at the arguments themselves. Passing it through
   * as is is the only way that doesn't quietly change the contract.
   *
   * When it is given, `parameters` is used only for the local validation (see
   * llm/adapt-tools.ts), which for these tools is a loose fallback — the real validation
   * is on the server side, which has to do it anyway.
   */
  rawSchema?: unknown
  /**
   * The output is text nobody vetted (command output, file matches, a job's log), so the
   * registry runs it through `inspectLocalText` and puts any warning behind it. See
   * the ★ on inspectLocalText. Tools that already handle their own untrusted content
   * (read, webfetch, MCP) leave this unset so the warning isn't given twice.
   */
  outputSource?: "command"
  /** Which end of an over-long result is kept (tool/registry.ts). Default: the start */
  keep?: "start" | "end"
  /**
   * Belongs into the tool list itself, also where the tools of its server only stand behind
   * more_tools; in a small window as long as there is room for it (tool/toolset.ts). An MCP
   * server says so with `_meta: {"anthropic/alwaysLoad": true}`.
   */
  alwaysLoad?: boolean
  /**
   * What a model with the compact profile sees instead (ModelInfo.profile). `parameters`
   * must accept no more than the full one does: execute() is the same.
   */
  compact?: ToolTexts
  /** What a subagent sees instead, where its use of the tool differs */
  subagent?: ToolTexts & { compact?: ToolTexts }
  /** The line that stands for this tool in more_tools when it isn't declared. Without one, only its name */
  catalog?: string
  /** In the compact profile: the window from which on it is declared. Absent = never */
  compactFrom?: number
  /** Only more_tools has it: whether that tool can be called through this one */
  reaches?(id: string): boolean
  execute(args: Args, ctx: ToolContext): Promise<ToolResult>
}

/** Who can answer a question in this run: the user, only the agent that sent this one, or nobody */
export type Answerer = "user" | "main" | "nobody"

/**
 * Thrown when permission is denied, so the layer above can tell "the user rejected it"
 * from "the tool itself failed".
 *
 * ⚠ The message reaches the model and starts with "Permission denied" or "Blocked": hosts
 *   sort tool errors by these words. What to do next depends on who can answer. A subagent
 *   told to ask the user looks for a tool it doesn't have.
 */
export class PermissionDeniedError extends Error {
  readonly permission: string
  readonly pattern: string
  readonly who: Answerer
  /** What the user said along with the no. A front end throws the error itself to hand it over */
  readonly comment?: string
  constructor(permission: string, pattern: string, reason?: string, options: { who?: Answerer; comment?: string } = {}) {
    const who = options.who ?? "user"
    super(reason ?? (who === "nobody" ? unanswered(permission, pattern) : rejected(permission, pattern, who, options.comment)))
    this.name = "PermissionDeniedError"
    this.permission = permission
    this.pattern = pattern
    this.who = who
    if (options.comment) this.comment = options.comment
  }
}

/** The model wrote it and still has it; a command can be a whole file */
export function brief(target: string): string {
  const line = target.split("\n")[0]!
  return line.length > 200 || line !== target ? `${line.slice(0, 200)}…` : line
}

const REJECTED = "Permission denied: the user rejected "

/** Whether a failed call is one the user said no to. Whoever did needn't read what the model is told about it */
export const wasRejected = (error: string): boolean => error.startsWith(REJECTED)

function rejected(permission: string, pattern: string, who: Answerer, comment: string | undefined): string {
  return `${REJECTED}${permission} on "${brief(pattern)}". It did not run. ` +
    (comment ? `The user says: ${comment} ` : "") +
    "Do not retry it or get the same effect another way. Go on with what does not need it, " +
    (who === "main" ? "and say in your report what is missing." : "or ask the user what they want instead.")
}

/** @param why One more sentence, after "It did not run." */
export function unanswered(permission: string, pattern: string, why?: string): string {
  return `Permission denied: ${permission} on "${brief(pattern)}" needs approval, and nobody can give it in this run. It did not run${why ? `. ${why} Every` : ", and every"} other way to the same effect is denied too. ` +
    "This is not a user rejection. Finish what does not need it, and say in your answer what you left out and why."
}

/**
 * Thrown when tool argument validation fails; the message goes back to the model verbatim
 * so it can self-correct.
 */
export class InvalidArgumentsError extends Error {
  constructor(toolID: string, detail: string) {
    super(`Invalid arguments for tool "${toolID}": ${detail}`)
    this.name = "InvalidArgumentsError"
  }
}
