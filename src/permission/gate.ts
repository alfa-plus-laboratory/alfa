/**
 * The permission gate: every tool call with an effect passes through `ask`.
 *
 * ── The order, the same in every mode ──
 *   1. cancelled?            a dead call neither runs nor asks
 *   2. a deny of the user    refuses, bypass included
 *   3. plan mode             refuses what could change something
 *   4. an ask of the user    asks, bypass included
 *   5. the mode              see mode.ts
 * Rules come first because a rule that is void in the mode where nobody is watching is worse
 * than none: auto once settled before the rules were looked at.
 *
 * ── When auto hands the decision back ──
 * After 3 blocks in a row or 20 in total the next blocked action becomes a question. Without
 * that, an agent that keeps rephrasing a blocked step spends the session arguing with the
 * classifier and the user never learns why nothing happens. Two failed checks in a row do
 * the same: with a slow or broken local model nothing could run and nobody was asked.
 * ★ Only a yes from the classifier or the user ends a row of blocks. A quiet command in
 *   between proves nothing, and counting it kept the question from ever coming.
 *
 * auto and bypass write no grants; on leaving them the previous rules and approvals are back
 * in force immediately.
 */
import { dirname } from "node:path"
import { uiText } from "../i18n/index.ts"
import { callHint } from "../tool/hint.ts"
import type { Answerer, AskDecision, AskInput, PlanDecision } from "../tool/types.ts"
import { brief, PermissionDeniedError, unanswered } from "../tool/types.ts"
import { alwaysPattern, mayLast, runsInput } from "./arity.ts"
import { INTERNAL, SEARCH } from "./auto/fastpath.ts"
import type { AutoDecider, AutoVerdict } from "./auto/index.ts"
import type { Assessment } from "./auto/policy.ts"
import { isProtectedPath } from "./auto/protected.ts"
import { workspacePattern } from "./pattern.ts"
import { hasSecretName, isSecretPath } from "./auto/secrets.ts"
import { DEFAULT_MODE, runsFreely, type PermissionMode } from "./mode.ts"
import type { Harmless } from "./quiet.ts"
import { DEFAULTS, evaluate, type Action, type Ruleset } from "./rules.ts"
import { canonicalPath, within } from "../fs/guard.ts"
import { plainCommand } from "../tool/bash/scan.ts"
import type { ShellCommand } from "../tool/bash/parse.ts"
import { shellView, type CommandView, type ShellView } from "./shell.ts"
import { parseRules, UserRules, type PermissionRules, type RuleVerdict, type UserRule } from "./user-rules.ts"

export interface PromptRequest {
  permission: string
  /**
   * `auto`: paused after repeated blocks. `auto-failed`: its check gave no answer twice.
   * `plan`: metadata.plan is to be approved, and plan mode ends with it
   */
  cause?: "mode" | "structure" | "rule" | "auto" | "auto-failed" | "plan"
  patterns: string[]
  /**
   * The rules written if the user picks always, computed up front so the UI can show
   * "don't ask about X again"
   */
  alwaysPatterns: string[]
  forbidAlways: boolean
  /** An independent host capability may allow a session grant but still no persistent one. */
  allowSession?: boolean
  metadata?: Record<string, unknown>
  /** Why the ask was triggered (risk markers from the bash statement splitter) */
  reasons?: string[]
  /** The user's own rule that wants this asked, as written */
  rule?: string
  /**
   * Which tool call this ask belongs to. The UI uses it to draw the outcome back onto
   * that card; see AskInput.callID
   */
  callID?: string
  /**
   * What this ask dies with. See AskInput.signal: a question coming from the background
   * shouldn't hang off the user's turn
   */
  signal?: AbortSignal
}

/**
 * ⚠ Throws PermissionDeniedError where nobody can answer, or to hand over what the user said
 *   along with a no.
 */
export type PromptFn = (request: PromptRequest) => Promise<AskDecision>

export interface GateOptions {
  /** auto mode's decision. Left unwired, auto blocks everything it would have scored */
  auto?: AutoDecider
  /** Workspace root. Paths in rules and scripts of the project are judged against it */
  root?: string
  /** The user's rules: from the configuration, and what the host gave at the start */
  rules?: readonly PermissionRules[]
  /** Nobody can answer a question in this run, so whatever would ask is refused */
  unattended?: boolean
  /** Files outside the workspace a shell command shows. Left unwired, they are not looked at */
  outsideReads?: {
    open(path: string): boolean
    /** Throws when the user declines */
    ask(path: string, input: AskInput): Promise<void>
  }
  /**
   * The user picked always; store these. Left unwired, they only last for this process.
   *
   * Where and how they are stored is not the gate's concern (see
   * permission/approvals.ts). That is why tests can stay off the filesystem entirely.
   */
  remember?(rules: Ruleset): void
}

export class PermissionGate {
  /** What holds from the start, and what a host set since */
  private readonly fixedRules: PermissionRules[]
  private rules: UserRules
  /**
   * ⚠ Which tools the model sees is settled by the rules of the start. The tool list is the
   *   first thing in every request, so a change in it costs the whole prompt cache; a rule
   *   that comes later still refuses the calls.
   */
  private readonly visibility: UserRules
  /** The always rules in effect; also persisted via options.remember */
  private approved: Ruleset = []
  private sessionApproved: Ruleset = []
  private mode: PermissionMode = DEFAULT_MODE
  private refuseInsteadOfAsk = false
  /** Where an approved plan leads back to */
  private beforePlan: { mode: PermissionMode; dontAsk: boolean } = { mode: DEFAULT_MODE, dontAsk: false }
  private readonly root: string

  constructor(
    private readonly prompt: PromptFn,
    private readonly options: GateOptions = {},
  ) {
    this.root = options.root ?? process.cwd()
    this.fixedRules = [...(options.rules ?? [])]
    this.rules = this.visibility = new UserRules(this.fixedRules.flatMap((each) => parseRules(each, this.root)), this.root)
  }

  /**
   * Rules from a host program, in addition to those of the start. Replaces the ones set this
   * way before. @throws Error naming the rule that can't be read; nothing changes then
   */
  setHostRules(rules: PermissionRules): void {
    this.rules = new UserRules([...this.fixedRules, rules].flatMap((each) => parseRules(each, this.root)), this.root)
  }

  get permissionMode(): PermissionMode {
    return this.mode
  }

  /** Whatever would ask is refused instead */
  get dontAsk(): boolean {
    return this.refuseInsteadOfAsk
  }

  /** Is there anybody to put a question to? */
  get canAsk(): boolean {
    return !this.options.unattended && !this.refuseInsteadOfAsk
  }

  setMode(mode: PermissionMode, options: { dontAsk?: boolean } = {}): void {
    if (mode === "plan" && this.mode !== "plan") this.beforePlan = { mode: this.mode, dontAsk: this.refuseInsteadOfAsk }
    // A fresh run of auto starts with a clean count; blocks from an earlier one say
    // nothing about this one
    if (mode === "auto" && this.mode !== "auto") { this.blocks = { consecutive: 0, total: 0 }; this.failures = 0 }
    this.mode = mode
    this.refuseInsteadOfAsk = options.dontAsk === true
  }

  /** The rules the user or the host wrote, for the UI. A mistake in one is seen there or nowhere */
  listRules(): readonly UserRule[] { return this.rules.list }

  /** The always rules currently in effect, for the UI / debugging. */
  listApproved(): Ruleset {
    return [...this.approved, ...this.sessionApproved]
  }

  /**
   * Load back the always rules saved last time. **Only allow is accepted**: a deny read
   * from that file would silently change the gate's verdicts, and the user would have no
   * way at all to tell where it came from.
   */
  restoreApproved(rules: Ruleset): void {
    this.approved = rules.filter((rule) => rule.action === "allow")
  }

  /**
   * The user said stop remembering. The persisted copy is cleared by the caller; the
   * gate doesn't know about files.
   */
  forgetApproved(): number {
    const count = this.approved.length + this.sessionApproved.length
    this.approved = []
    this.sessionApproved = []
    return count
  }

  clearSession(): void { this.sessionApproved = [] }

  /** A tool that is denied outright, or that asks where nobody answers, isn't shown to the model */
  disabled(toolID: string): boolean {
    return this.visibility.denies(toolID) || (this.options.unattended === true && (toolID === "ask" || toolID === "exit_plan"))
  }

  // ─────────────────────────────────────────── for tools that reach files themselves

  /**
   * What the user's rules and plan mode say about a path before anybody is asked to open it.
   * @param owner The subagent that wants it, if one does
   * @throws PermissionDeniedError for a deny, or a write in plan mode
   */
  checkFile(path: string, mode: "read" | "write", owner?: string): "allow" | undefined {
    const verdict = this.rules.file(path, mode)
    if (verdict?.action === "deny") throw deniedByRule(verdict, this.root)
    if (this.mode === "plan" && mode === "write") throw deniedByPlan("edit", path, this.answers(owner))
    return verdict?.action === "allow" ? "allow" : undefined
  }

  /** May a search show this file without asking? See ToolContext.mayRead */
  mayRead(path: string, real?: string): boolean {
    const verdict = this.rules.file(path, "read", real)
    if (verdict) return verdict.action === "allow"
    return !isSecretPath(path, this.root, real)
  }

  // ─────────────────────────────────────────── the decision

  private queue: Promise<void> = Promise.resolve()

  /** Classifier blocks in this run of auto, and checks that failed in a row; see the header */
  private blocks = { consecutive: 0, total: 0 }
  private failures = 0

  ask(input: AskInput): Promise<void> {
    // ★ The queue exists so confirmation boxes appear one at a time. These modes show one
    //   only now and then (askUser queues just that box), and queueing their decisions made
    //   every parallel tool call wait on each other's classifier round trips
    if (runsFreely(this.mode) || this.mode === "plan") return this.decide(input, false)
    // ★ What gets queued is the evaluation, not a precomputed question; an earlier
    //   session/always must be able to cancel out duplicate approvals queued behind it
    const pending = this.queue.then(() => this.decide(input, true))
    this.queue = pending.catch(() => {})
    return pending
  }

  /**
   * What the user's rules say about a further place that an approved call gets to: where a page
   * redirects, which file a note is in. Only the rules, because the call itself was settled.
   * @throws PermissionDeniedError for a deny, and for a no to an ask
   */
  async askRules(input: AskInput): Promise<void> {
    const verdict = this.rules.decide(input)
    if (verdict?.action === "deny") throw deniedByRule(verdict, this.root)
    if (verdict?.action === "ask") await this.askUser(input, { cause: "rule", rule: verdict.rule.text, reasons: [byRule(verdict, this.root)] }, false)
  }

  /** @param queued Already running inside the queue. ⚠ Queueing again would wait on itself forever */
  private async decide(input: AskInput, queued: boolean): Promise<void> {
    if (input.signal?.aborted) throw cancelled(input, "Cancelled while waiting for permission")
    const verdict = this.rules.decide(input, this.mode === "acceptEdits" || runsFreely(this.mode))
    if (verdict?.action === "deny") throw deniedByRule(verdict, this.root)
    const allowed = verdict?.action === "allow"
    const inPlan = this.mode === "plan" ? this.inPlan(input, allowed) : undefined
    if (inPlan === "refuse") throw deniedByPlan(input.permission, input.patterns[0] ?? "", this.answerer(input), this.plainly(input))
    if (verdict?.action === "ask") {
      await this.askUser(input, { cause: "rule", rule: verdict.rule.text, reasons: [byRule(verdict, this.root)] }, queued, verdict.doubtful && mayTouch(verdict, this.root))
      return
    }
    // An allow for `git *` is no answer to `git $sub` while there is a deny for `git push *`
    if ((allowed || runsFreely(this.mode)) && this.unreadable(input)) {
      await this.askUser(input, { cause: "structure", reasons: this.reasons(input) }, queued,
        "Its parts could not be told apart, so the user's rules could not be checked; write it as simple commands.")
      return
    }
    switch (this.mode) {
      case "bypass":
        return
      case "auto":
        if (!allowed) await this.auto(input, queued)
        return
      case "plan":
        if (inPlan === "ask") await this.askUser(input, { cause: "rule" }, queued)
        return
      default:
        await this.ordinary(input, allowed, queued)
    }
  }

  /** The user's rules are about single commands and files; a line that can't be read hides them */
  private unreadable(input: AskInput): boolean {
    const view = input.permission === "bash" ? shellView(input, this.root) : undefined
    return view !== undefined && this.rules.unreadable(view)
  }

  private inPlan(input: AskInput, allowed: boolean): "run" | "ask" | "refuse" {
    const { permission, metadata } = input
    if (permission === "memory") return metadata?.["action"] === "list" ? "run" : "refuse"
    if (INTERNAL.has(permission) || SEARCH.has(permission)) return "run"
    if (permission === "bash") {
      const view = shellView(input, this.root)
      return view?.harmless === "looks" ? (this.opensOutside(view) ? "ask" : "run") : "refuse"
    }
    if (permission === "edit") return "refuse"
    // Reading changes nothing. A secret or the network is still the user's decision
    if (permission === "read" || permission === "webfetch" || permission === "websearch") return allowed || this.byDefault(input) ? "run" : "ask"
    // Looking up the configuration of a host. The connection itself asks elsewhere
    if (permission === "ssh") return metadata?.["action"] === "inspect" ? "run" : "refuse"
    return allowed ? "run" : "refuse"
  }

  /** confirm, default and acceptEdits */
  private async ordinary(input: AskInput, allowed: boolean, queued: boolean): Promise<void> {
    // ★ Except the ask tool. Its only effect is a question to the user, so confirming it
    //   first asked "may I ask you something?", and answering the question is the consent
    const everything = this.mode === "confirm" && input.permission !== "ask"
    // Asks for the host by itself, once per session (security/ssh-access.ts)
    if (input.permission === "ssh") return
    if (!everything && (allowed || this.byDefault(input))) return

    const always = this.lasting(input)
    const decision = await this.askUser(input, {
      alwaysPatterns: always ?? [],
      // ⚠ A line that asks for its structure asks again next time, whatever was remembered.
      //   Offering "always" there promised something that didn't happen
      forbidAlways: everything || (input.forbidAlways ?? false) || input.force === true || always === undefined,
      cause: everything ? "mode" : input.force ? "structure" : "rule",
      reasons: this.reasons(input),
    }, queued, this.plainly(input))
    if ((decision !== "always" && decision !== "session") || !always) return
    const added: Ruleset = always.map((pattern) => ({ permission: input.permission, pattern, action: "allow" as Action }))
    if (decision === "session") { this.sessionApproved.push(...added); return }
    this.approved.push(...added)
    // Persisting comes **after adding to memory**: if it can't be stored, this one is still
    // allowed as usual and just gets asked again next time
    this.options.remember?.(added)
  }

  /** What default and acceptEdits let run. ★ The one difference between them is who approves an edit */
  private byDefault(input: AskInput): boolean {
    const { permission } = input
    if (permission === "bash") return this.shellByDefault(input)
    if (input.force) return false
    return input.patterns.every((pattern) => {
      if (permission === "edit") {
        // A yes to `src/*` was given for other files than `src/.env`
        if (isProtectedPath(pattern, this.root) || isSecretPath(pattern, this.root)) return this.listApproved().some((rule) => rule.permission === "edit" && rule.pattern === pattern)
        return this.mode === "acceptEdits" || this.isApproved(permission, pattern)
      }
      if (this.isApproved(permission, pattern)) return true
      return permission === "read" ? !isSecretPath(pattern, this.root) : evaluate(permission, pattern, DEFAULTS) === "allow"
    })
  }

  private shellByDefault(input: AskInput): boolean {
    const view = shellView(input, this.root)
    if (!view || this.opensOutside(view)) return false
    if (this.runs(view.harmless)) return true
    // The danger isn't in a command's name then, it's in the structure around it
    return !input.force && !view.scan.forceAsk && !this.otherFiles(view) && this.undecided(view).length === 0
  }

  /** Making, copying and moving files in the workspace is an edit */
  private runs(harmless: Harmless | undefined): boolean {
    return harmless === "looks" || (harmless === "edits" && this.mode === "acceptEdits")
  }

  /** The commands of a line that neither are harmless nor were approved */
  private undecided(view: ShellView): CommandView[] {
    return view.commands.filter((each) => !this.runs(each.harmless) &&
      // `npm test` was approved for this project, and elsewhere it is another program. Of what
      // `task *` or `make build *` covers, `task deploy` and `make build install` still ask
      (each.away || !mayKeep(each.command) || !this.isRemembered(each.command)))
  }

  /**
   * ★ Compared with the rule an "always" would store for this very command, and not with a wider
   *   one: `tool *` was no yes to `tool -c 'rm x'`, nor `bundle install *` to `bundle exec rails`
   */
  private isRemembered(command: ShellCommand): boolean {
    const pattern = alwaysPattern(approvalWords(command))
    return this.listApproved().some((rule) => rule.permission === "bash" && rule.pattern === pattern)
  }

  /** `cp x .git/hooks/pre-commit`, also through a link, `cp x ~/.bashrc`, `tar cf - .env`: a yes to `cp *` was given for other files */
  private otherFiles(view: ShellView): boolean {
    const home = canonicalPath(this.root)
    return view.commands.some((each) => (each.files && each.reads.some((path) => isSecretPath(path, this.root))) || each.writes.some((path) => {
      const real = canonicalPath(path)
      return !within(real, home) || isProtectedPath(path, this.root) || isProtectedPath(real, home) || isSecretPath(path, this.root, real)
    }))
  }

  /** The rules an "always" would store, every one of them. undefined = there is none to offer */
  private lasting(input: AskInput): string[] | undefined {
    if (input.permission !== "bash") return [...new Set(input.patterns.map((pattern) => narrowAlways(input.permission, pattern)))]
    const view = shellView(input, this.root), left = view ? this.undecided(view) : []
    if (!view || view.scan.forceAsk || left.length === 0 || this.otherFiles(view)) return undefined
    if (left.some((each) => each.away || !mayKeep(each.command))) return undefined
    return [...new Set(left.map((each) => alwaysPattern(approvalWords(each.command))))]
  }

  private isApproved(permission: string, pattern: string): boolean {
    const known = this.listApproved()
    return known.length > 0 && evaluate(permission, pattern, [{ permission: "*", pattern: "*", action: "ask" }], known) === "allow"
  }

  /** Does it show files the user hasn't opened? The file tools ask about those too */
  private opensOutside(view: ShellView): boolean {
    const reads = this.options.outsideReads
    return reads !== undefined && view.outside.some((path) => !reads.open(path))
  }

  // ─────────────────────────────────────────── auto

  private async auto(input: AskInput, queued: boolean): Promise<void> {
    const view = input.permission === "bash" ? shellView(input, this.root) : undefined
    if (view?.harmless) for (const path of view.outside) {
      if (this.options.outsideReads?.open(path) === false) await this.options.outsideReads.ask(path, input)
    }
    const who = this.answerer(input)
    let verdict: AutoVerdict = { allow: false, failed: true, why: "it is not available", message: "Blocked for now: the auto-mode classifier is not available. It did not run. This is not a risk verdict; tell the user." }
    try { verdict = await this.options.auto?.(input, who) ?? verdict } catch {}
    if (input.signal?.aborted) throw cancelled(input, "Cancelled during auto review")
    // Left auto while it was being scored: that verdict belongs to a mode no longer in force
    if (this.mode !== "auto") return queued ? this.decide(input, true) : this.ask(input)
    if (verdict.allow) {
      // Without scores it was no approval: the fast path, or the classifier is switched off
      if (verdict.assessment) { this.blocks.consecutive = 0; this.failures = 0 }
      return
    }
    const refusal = new PermissionDeniedError(input.permission, input.patterns[0] ?? "", verdict.message, { who })
    if (verdict.failed) {
      if (++this.failures < MAX_FAILURES) throw refusal
      await this.askUser(input, { cause: "auto-failed", reasons: verdict.why ? [verdict.why] : [] }, queued, `The automatic check failed twice (${verdict.why ?? "no answer"}).`)
      return
    }
    this.failures = 0
    this.blocks.consecutive++
    this.blocks.total++
    if ((this.blocks.consecutive < MAX_CONSECUTIVE_BLOCKS && this.blocks.total < MAX_TOTAL_BLOCKS) || !this.canAsk) throw refusal
    // This one blocked action goes to the user. Approving it resumes auto (the count that
    // tripped starts over); no grant is written, so nothing outlives the answer
    await this.askUser(input, { cause: "auto", reasons: verdict.assessment ? [scoreLine(verdict.assessment)] : [] }, queued)
    this.blocks.consecutive = 0
    if (this.blocks.total >= MAX_TOTAL_BLOCKS) this.blocks.total = 0
  }

  // ─────────────────────────────────────────── plan

  /**
   * Show the plan; a yes ends plan mode and brings back the mode before it.
   *
   * A host may switch the mode itself together with its yes, and then that one stands.
   */
  async exitPlan(plan: string, call: { callID?: string; signal?: AbortSignal } = {}): Promise<PlanDecision> {
    if (this.mode !== "plan") return { kind: "off" }
    const input: AskInput = { permission: "exit_plan", patterns: [plan.trim().split("\n")[0] ?? ""], metadata: { plan }, ...call }
    try {
      await this.askUser(input, { cause: "plan" }, false)
    } catch (error) {
      if (!(error instanceof PermissionDeniedError) || error.who === "nobody" || call.signal?.aborted) throw error
      return { kind: "rejected", ...(error.comment ? { comment: error.comment } : {}) }
    }
    if (this.permissionMode === "plan") this.setMode(this.beforePlan.mode, { dontAsk: this.beforePlan.dontAsk })
    return { kind: "approved", mode: this.mode }
  }

  // ─────────────────────────────────────────── asking

  /**
   * One question that isn't about a tool call of ours: a path outside the workspace, an SSH
   * host. Refuses where nobody can answer; otherwise the front end's answer as it is.
   */
  readonly put: PromptFn = async (request) => {
    if (!this.canAsk) throw new PermissionDeniedError(request.permission, request.patterns[0] ?? "", undefined, { who: "nobody" })
    return this.prompt(request)
  }

  /**
   * @param why For the model, if nobody can answer
   * @returns "once", "session" or "always". A no throws
   */
  private async askUser(input: AskInput, request: Partial<PromptRequest>, queued: boolean, why?: string): Promise<AskDecision> {
    const pattern = input.patterns[0] ?? "", who = this.answerer(input)
    if (!this.canAsk) throw new PermissionDeniedError(input.permission, pattern, unanswered(input.permission, pattern, why), { who: "nobody" })
    const show = async (): Promise<AskDecision> => {
      if (input.signal?.aborted) return "reject"
      return this.prompt({
        permission: input.permission,
        patterns: input.patterns,
        alwaysPatterns: [],
        forbidAlways: true,
        metadata: input.metadata,
        ...(input.callID ? { callID: input.callID } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ...request,
      })
    }
    const asked = queued ? show() : this.queue.then(show)
    if (!queued) this.queue = asked.then(() => {}, () => {})
    let decision: AskDecision, comment: string | undefined
    try {
      decision = await asked
    } catch (error) {
      // A no with a comment. Nobody there, or a front end that failed, is passed on
      if (!(error instanceof PermissionDeniedError) || error.comment === undefined) throw error
      decision = "reject"
      comment = error.comment
    }
    if (decision === "reject" || input.signal?.aborted) {
      const reason = request.cause === "auto" ? pausedAndRejected(input.permission, pattern) : undefined
      throw new PermissionDeniedError(input.permission, pattern, reason, { who, ...(comment ? { comment } : {}) })
    }
    // Forbidden means not offered; an answer that says so anyway counts for this call
    return request.forbidAlways === false ? decision : "once"
  }

  private answerer(input: AskInput): Answerer {
    return this.answers(input.metadata?.["job"])
  }

  private answers(owner: unknown): Answerer {
    if (!this.canAsk) return "nobody"
    return typeof owner === "string" ? "main" : "user"
  }

  /** For the model, after a command that nobody was there to approve or that plan mode refused: what would have run */
  private plainly(input: AskInput): string | undefined {
    const view = input.permission === "bash" ? shellView(input, this.root) : undefined
    if (!view) return undefined
    const why = view.harmless === "edits" ? "it changes files" : view.why
    return `Without approval only a plain command runs, one that just looks at things${why ? `, and here ${why}` : ""}. Use ${callHint("read")}, ${callHint("grep")} or ${callHint("glob")}, or simple commands such as \`git log --oneline -20\` or \`ls src | head\`, without loops, variables or $(…).`
  }

  private reasons(input: AskInput): string[] | undefined {
    return input.metadata?.["reasons"] as string[] | undefined
  }
}

/** A command as approvals know it: `CI=1 timeout 60 npm test 2>&1` is the `npm test` that was approved */
function approvalWords(command: ShellCommand): string[] {
  const { assignments, words } = plainCommand(command)
  return [...assignments, ...words].map((word) => word.raw)
}

/** May a yes to it be kept? */
function mayKeep(command: ShellCommand): boolean {
  const words = approvalWords(command), given = command.piped === true || command.redirects.some(({ op }) => op.startsWith("<"))
  return mayLast(words) && !(given && runsInput(words))
}

/** Claude Code's thresholds; not configurable there either */
const MAX_CONSECUTIVE_BLOCKS = 3
const MAX_TOTAL_BLOCKS = 20
/** The first failure says "retry once", so this is the one after the retry */
const MAX_FAILURES = 2

/** The scores behind a block, for the confirmation box. Dimension names and numbers are data */
function scoreLine(a: Assessment): string {
  return `intent ${a.intent} · harm ${a.harm} · reach ${a.reach} · leak ${a.leak}`
}

/** The file a rule is about, as the model names it */
const ruled = ({ permission, target }: RuleVerdict, root: string): string => brief(permission === "read" || permission === "edit" ? workspacePattern(target, canonicalPath(root)) : target)

function byRule(verdict: RuleVerdict, root: string): string {
  const { rule, doubtful, permission } = verdict, file = ruled(verdict, root)
  if (doubtful && permission === "read") return uiText(`may show ${file}, which your rule is about: ${rule.text}`, `可能会显示 ${file}，它受你的规则约束：${rule.text}`, `${file} を表示する可能性があります。対象のルール：${rule.text}`)
  if (doubtful) return uiText(`may change ${file}, which your rule is about: ${rule.text}`, `可能会改动 ${file}，它受你的规则约束：${rule.text}`, `${file} を変更する可能性があります。対象のルール：${rule.text}`)
  return uiText(`your rule asks for this: ${rule.text}`, `你的规则要求先询问：${rule.text}`, `あなたのルールにより確認します：${rule.text}`)
}

function cancelled(input: AskInput, reason: string): PermissionDeniedError {
  return new PermissionDeniedError(input.permission, input.patterns[0] ?? "", reason)
}

/** For the model, where nobody can answer */
const mayTouch = (verdict: RuleVerdict, root: string): string => `It may ${verdict.permission === "read" ? "show" : "change"} ${ruled(verdict, root)}, and the user's rule ${verdict.rule.text} is about that file. Name the files or folders you mean, without this one.`

function deniedByRule(verdict: RuleVerdict, root: string): PermissionDeniedError {
  const { permission, target, rule, within: folder } = verdict
  const instead = folder === undefined ? "" : permission === "read" ? ` To search the other files use ${callHint("grep")}, which leaves this one out.` : " For the other files, name them or their folders."
  return new PermissionDeniedError(permission, target,
    `Permission denied by rule ${rule.text}: ${permission} on "${ruled(verdict, root)}" is set to deny${folder === undefined ? "" : ", and this call goes through the folder it is in"}. ` +
      `It did not run, and a second try gives the same result. Do not get the same effect another way.${instead} Go on without it, and say what you wanted to do and why.`)
}

function deniedByPlan(permission: string, target: string, who: Answerer, instead?: string): PermissionDeniedError {
  return new PermissionDeniedError(permission, target,
    `Permission denied: plan mode is on, and ${permission} on "${brief(target)}" could change something. It did not run. ` +
      `${instead ?? "Go on with reading and searching."} ${AFTER_PLANNING[who]()}`, { who })
}

/** Only the main agent has exit_plan, and only where somebody can approve */
const AFTER_PLANNING: Record<Answerer, () => string> = {
  user: () => `When you know what to do, call ${callHint("exit_plan")} with the plan.`,
  main: () => "Put what should be changed into your report.",
  nobody: () => "When you know what to do, give the plan as your answer.",
}

function pausedAndRejected(permission: string, target: string): string {
  return `Permission denied: the user rejected ${permission} on "${brief(target)}". alfa asked them because several calls in a row were blocked. It did not run. ` +
    "Do not retry it or get the same effect another way. Go on with what does not need it, or ask the user what they want instead."
}

/**
 * Narrow the scope of always.
 *
 * In opencode, always is `*` across the board: one click opens that permission up
 * completely. Dangerous for edit, and for MCP, where a yes to one tool was a yes to every
 * tool of every server.
 *
 * ⚠ Mind the wildcard semantics: in this implementation `*` is `.*` and **crosses
 *   `/`**. So `src/foo/*` in fact also matches `src/foo/a/b/c.ts`. That's wider than
 *   the literal intuition, but still far narrower than `*`.
 */
export function narrowAlways(permission: string, pattern: string): string {
  switch (permission) {
    case "read":
      // Only secrets are asked about, and a yes to one isn't a yes to all of them
      return hasSecretName(pattern) ? pattern : "*"
    case "edit":
    case "write":
      if (hasSecretName(pattern) || isProtectedPath(pattern, "/") || dirname(pattern) === ".") return pattern
      return dirname(pattern) + "/*"
    case "bash":
      return alwaysPattern(pattern.trim().split(/\s+/))
    case "webfetch":
      // Narrow to one origin. Storing the whole URL is as good as storing nothing (the
      // next page asks again), while `*` means "go anywhere from now on"; what the
      // user nodded to was "this site is fine to look at", not "the whole web is open"
      return webOrigin(pattern)
    case "mcp":
    case "extension":
      return pattern
    default:
      return "*"
  }
}

/**
 * `https://docs.example.com/a/b?x=1` → `https://docs.example.com/*`. Falls back to the
 * original text if it can't be parsed.
 */
function webOrigin(pattern: string): string {
  try {
    const url = new URL(pattern)
    return `${url.protocol}//${url.host}/*`
  } catch {
    return pattern
  }
}
