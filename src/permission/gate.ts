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
import { alwaysRules, isCovered } from "./always.ts"
import { INTERNAL, SEARCH } from "./auto/fastpath.ts"
import type { AutoDecider, AutoVerdict } from "./auto/index.ts"
import type { Assessment } from "./auto/policy.ts"
import { isGuarded, isProtectedPath } from "./auto/protected.ts"
import { workspacePattern } from "./pattern.ts"
import { hasSecretName, isSecretPath } from "./auto/secrets.ts"
import { DEFAULT_MODE, runsFreely, type PermissionMode } from "./mode.ts"
import { holdsSecret, isTrusted, type Harmless, type MayRead } from "./quiet.ts"
import { DEFAULTS, evaluate, type Action, type Ruleset } from "./rules.ts"
import { readShell, shellView, type CommandView, type ShellView } from "./shell.ts"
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
  /** The user picked always; store these (see approvals.ts). Left unwired, they last for this process */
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

  /** The always rules saved last time. Only allows: nobody could tell where a deny came from */
  restoreApproved(rules: Ruleset): void {
    this.approved = rules.filter((rule) => rule.action === "allow")
  }

  /** The persisted copy is cleared by the caller; the gate doesn't know about files */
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

  /** May a search show this file without asking? See MayRead in quiet.ts */
  readonly mayRead: MayRead = (path, real, below) => {
    if (below) return !this.rules.beginsBelow(path)
    const verdict = this.rules.file(path, "read", real)
    if (verdict) return verdict.action === "allow"
    return !isSecretPath(path, this.root, real)
  }

  /** The rule of the user that keeps alfa from loading or naming this file by itself. An ask does as well: nobody is asked there */
  readonly closedBy = (path: string): string | undefined => {
    const verdict = this.rules.file(path, "read")
    return verdict && verdict.action !== "allow" ? verdict.rule.text : undefined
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
    const verdict = this.rules.decide(input, this.view(input))
    if (verdict?.action === "deny") throw deniedByRule(verdict, this.root)
    if (verdict?.action === "ask") await this.askUser(input, { cause: "rule", rule: verdict.rule.text, reasons: [byRule(verdict)] }, false)
  }

  /** @param queued Already running inside the queue. ⚠ Queueing again would wait on itself forever */
  private async decide(input: AskInput, queued: boolean): Promise<void> {
    if (input.signal?.aborted) throw cancelled(input, "Cancelled while waiting for permission")
    const verdict = this.rules.decide(input, this.view(input), this.mode === "acceptEdits" || runsFreely(this.mode))
    if (verdict?.action === "deny") throw deniedByRule(verdict, this.root)
    const allowed = verdict?.action === "allow"
    const inPlan = this.mode === "plan" ? this.inPlan(input, allowed) : undefined
    if (inPlan === "refuse" && !(verdict?.action === "ask" && this.changesNothing(input))) throw deniedByPlan(input.permission, this.target(input), this.answerer(input), this.plainly(input))
    if (verdict?.action === "ask") {
      await this.askUser(input, verdict.unknown ? { cause: "structure", reasons: this.reasons(input) } : { cause: "rule", rule: verdict.rule.text, reasons: [byRule(verdict)] }, queued,
        verdict.unknown ? `Which program "${brief(verdict.target)}" starts shows only when it runs, so the user's rules for commands could not be checked. Write the program's name.` : undefined)
      return
    }
    switch (this.mode) {
      case "bypass":
        return
      case "auto":
        await (allowed ? this.askOutside(input) : this.auto(input, queued))
        return
      case "plan":
        if (inPlan === "ask") await this.askUser(input, { cause: "rule", reasons: this.reasons(input) }, queued)
        else await this.askOutside(input)
        return
      default:
        await this.ordinary(input, allowed, queued)
    }
  }

  /** For bash: the line as it was read, once per request. In bypass only its environment depends on that, and looking up whose files it shows can take half a second */
  private view(input: AskInput): ShellView | undefined {
    return input.permission === "bash" ? shellView(input, this.root, this.mode === "bypass" ? null : this.mayRead) : undefined
  }

  /** What a text is about: of a shell line all of it, since its first command is often not the one in the way */
  private target(input: AskInput): string {
    return this.view(input)?.text ?? input.patterns[0] ?? ""
  }

  private inPlan(input: AskInput, allowed: boolean): "run" | "ask" | "refuse" {
    const { permission, metadata } = input
    if (permission === "memory") return metadata?.["action"] === "list" ? "run" : "refuse"
    if (INTERNAL.has(permission) || SEARCH.has(permission)) return "run"
    if (permission === "bash") return this.view(input)?.harmless === "looks" ? "run" : "refuse"
    if (permission === "edit") return "refuse"
    // Reading changes nothing. A secret or the network is still the user's decision
    if (permission === "read" || permission === "webfetch" || permission === "websearch") return allowed || this.byDefault(input) ? "run" : "ask"
    // Looking up the configuration of a host. The connection itself asks elsewhere
    if (permission === "ssh") return metadata?.["action"] === "inspect" ? "run" : "refuse"
    // What a server or an extension does nobody here can tell, so an allow for daily work doesn't count while planning
    return "refuse"
  }

  /** Is a line that isn't quiet only kept from it by whose files it shows? An ask of the user about them is a question in plan mode too */
  private changesNothing(input: AskInput): boolean {
    const view = this.view(input), workdir = input.metadata?.["workdir"]
    return view?.posix === true && readShell(view.text, typeof workdir === "string" ? workdir : this.root, this.root, { mayRead: null }).harmless === "looks"
  }

  /** confirm, default and acceptEdits */
  private async ordinary(input: AskInput, allowed: boolean, queued: boolean): Promise<void> {
    // ★ Except the ask tool. Its only effect is a question to the user, so confirming it
    //   first asked "may I ask you something?", and answering the question is the consent
    const everything = this.mode === "confirm" && input.permission !== "ask"
    // Asks for the host by itself, once per session (security/ssh-access.ts)
    if (input.permission === "ssh") return
    if (!everything && (allowed || this.byDefault(input))) return this.askOutside(input)

    const always = this.lasting(input), view = this.view(input)
    const decision = await this.askUser(input, {
      alwaysPatterns: always ?? [],
      forbidAlways: everything || always === undefined,
      cause: everything ? "mode" : view && (view.scan.forceAsk || !view.posix) ? "structure" : "rule",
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
    return input.patterns.every((pattern, at) => {
      if (permission === "edit") {
        // A yes to `src/*` was given for other files than `src/.env`
        if (this.isDelicate(permission, pattern)) return this.listApproved().some((rule) => rule.permission === "edit" && rule.pattern === pattern)
        // The second is the name of a link, see filePatterns()
        return this.mode === "acceptEdits" || at > 0 || this.isApproved(permission, pattern)
      }
      if (this.isApproved(permission, pattern)) return true
      return permission === "read" ? !isSecretPath(pattern, this.root) : evaluate(permission, pattern, DEFAULTS) === "allow"
    })
  }

  /** By its name the file has secrets in it, or other programs trust it */
  private isDelicate(permission: string, pattern: string): boolean {
    return (permission === "edit" && isProtectedPath(pattern, this.root)) || ((permission === "edit" || permission === "read") && isSecretPath(pattern, this.root))
  }

  private shellByDefault(input: AskInput): boolean {
    const view = this.view(input)
    if (!view) return false
    return this.runs(view.harmless) || (view.posix && !view.scan.forceAsk && !this.touchesGuarded(view) && this.undecided(view).length === 0)
  }

  /** Making, copying and moving files in the workspace is an edit */
  private runs(harmless: Harmless | undefined): boolean {
    return harmless === "looks" || (harmless === "edits" && this.mode === "acceptEdits")
  }

  /** The commands of a line that neither are harmless nor were approved nor have an allow */
  private undecided(view: ShellView): CommandView[] {
    const approved = new Set(this.listApproved().flatMap((rule) => (rule.permission === "bash" ? [rule.pattern] : [])))
    // `npm test` was approved for this project, and elsewhere it is another program
    const isKnown = (each: CommandView) => !each.away && (approved.has(view.text.trim()) || isCovered(each.command, approved, this.root)) || this.rules.allowing(each, view, this.mode === "acceptEdits") !== undefined
    return view.commands.filter((each) => !this.runs(each.harmless) && !isKnown(each))
  }

  /** `cp x .git/hooks/pre-commit`, `cat .env`, a `git diff` with `.env` in it: like the same thing with the file tools it is asked about every time */
  private touchesGuarded(view: ShellView): boolean {
    return view.commands.some(({ runs, guarded }) => guarded || runs.some(({ reads, writes }) => reads.some((path) => isSecretPath(path, this.root)) || writes.some((path) => isGuarded(path, this.root))))
  }

  /**
   * The rules an "always" would store, every one of them. undefined = there is none to offer.
   * ⚠ Nor for a line that asks again next time, whatever was stored: that promised something
   *   that didn't happen
   */
  private lasting(input: AskInput): string[] | undefined {
    const { permission, patterns } = input
    // Next to `.env`, a link, stands the harmless name that it leads to, and that isn't what was asked about
    const onlyDelicate = permission === "read" || (permission === "edit" && this.mode === "acceptEdits")
    if (permission !== "bash") return [...new Set(patterns.flatMap((pattern, at) => (this.isDelicate(permission, pattern) ? [pattern] : at > 0 || onlyDelicate ? [] : [narrowAlways(permission, pattern)])))]
    const view = this.view(input), left = view ? this.undecided(view) : []
    if (!view?.posix || view.scan.forceAsk || left.length === 0 || left.some((each) => each.away) || this.touchesGuarded(view)) return undefined
    return alwaysRules(view, left, this.root)
  }

  private isApproved(permission: string, pattern: string): boolean {
    const known = this.listApproved()
    return known.length > 0 && evaluate(permission, pattern, [{ permission: "*", pattern: "*", action: "ask" }], known) === "allow"
  }

  /**
   * About files outside the workspace that a line would show, as the file tools do: file by file,
   * with an answer that holds for the next line too. As a question about the line it came every time
   */
  private async askOutside(input: AskInput): Promise<void> {
    const view = this.view(input), { outsideReads } = this.options
    // An allow is for its own command
    const shown = view?.commands.flatMap((each) => (each.outside.length > 0 && !this.rules.allowing(each, view, false) ? each.outside : []))
    for (const path of new Set(shown)) if (outsideReads?.open(path) === false) await outsideReads.ask(path, input)
  }

  // ─────────────────────────────────────────── auto

  private async auto(input: AskInput, queued: boolean): Promise<void> {
    if (this.view(input)?.harmless) await this.askOutside(input)
    const who = this.answerer(input)
    let verdict: AutoVerdict = { allow: false, failed: true, why: "it is not available", message: "Blocked for now: the auto-mode classifier is not available. It did not run. This is not a risk verdict; tell the user." }
    try { verdict = await this.options.auto?.(input, who) ?? verdict } catch {}
    if (input.signal?.aborted) throw cancelled(input, "Cancelled during auto review")
    // Left auto while it was being scored: that verdict belongs to a mode no longer in force
    if (this.mode !== "auto") return queued ? this.decide({ ...input }, true) : this.ask({ ...input })
    if (verdict.allow) {
      // Without scores it was no approval: the fast path, or the classifier is switched off
      if (verdict.assessment) { this.blocks.consecutive = 0; this.failures = 0 }
      return
    }
    const refusal = new PermissionDeniedError(input.permission, this.target(input), verdict.message, { who })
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
    if (this.mode !== "confirm" || request.permission === "ssh.host") return this.prompt(request)
    // It asks again whatever was said, and offers nothing that promises otherwise
    return (await this.prompt({ ...request, alwaysPatterns: [], forbidAlways: true })) === "reject" ? "reject" : "once"
  }

  /**
   * @param why For the model, if nobody can answer
   * @returns "once", "session" or "always". A no throws
   */
  private async askUser(input: AskInput, request: Partial<PromptRequest>, queued: boolean, why?: string): Promise<AskDecision> {
    const pattern = this.target(input), who = this.answerer(input)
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
    const view = this.view(input)
    if (!view) return undefined
    if (!view.posix) return `Without approval no command runs on this machine, because it has no POSIX shell. Use ${callHint("read")}, ${callHint("grep")} or ${callHint("glob")}.`
    // Not the command that was approved or has an allow. In plan mode neither counts
    const [first] = this.mode === "plan" ? view.commands.filter((each) => each.harmless !== "looks") : this.undecided(view), why = first?.harmless ? "it changes files" : first?.why ?? view.why
    return `Without approval only a plain command runs, one that just looks at things${why ? `, and here ${why}` : ""}. Use ${callHint("read")}, ${callHint("grep")} or ${callHint("glob")}, or simple commands such as \`git log --oneline -20\` or \`ls src | head\`, without loops, variables or $(…).`
  }

  /** What was found about it, for the card and for a host. ★ The file as well, if that is why it asks: `cat .env` was "may change something" */
  private reasons(input: AskInput): string[] {
    const { permission, patterns, metadata } = input
    return [
      ...((metadata?.["reasons"] as string[] | undefined) ?? []), ...(this.view(input)?.about ?? []),
      ...(permission !== "read" && permission !== "edit" ? [] : patterns).flatMap((path) =>
        isSecretPath(path, this.root) ? [holdsSecret(path)] : permission === "edit" && isProtectedPath(path, this.root) ? [isTrusted(path)] : []),
    ]
  }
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

const byRule = ({ rule }: RuleVerdict): string => uiText(`your rule asks for this: ${rule.text}`, `你的规则要求先询问：${rule.text}`, `あなたのルールにより確認します：${rule.text}`)

function cancelled(input: AskInput, reason: string): PermissionDeniedError {
  return new PermissionDeniedError(input.permission, input.patterns[0] ?? "", reason)
}

function deniedByRule({ permission, target, rule }: RuleVerdict, root: string): PermissionDeniedError {
  // As the model names it
  const about = brief(permission === "read" || permission === "edit" ? workspacePattern(target, root) : target)
  return new PermissionDeniedError(permission, target,
    `Permission denied by rule ${rule.text}: ${permission} on "${about}" is set to deny. ` +
      "It did not run, and a second try gives the same result. Do not get the same effect another way. Go on without it, and say what you wanted to do and why.")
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
 * What an always covers. Not `*`: with that a yes to one tool of an MCP server was one to every
 * tool of every server. ⚠ `*` crosses `/` here, so `src/foo/*` has `src/foo/a/b.ts` in it.
 */
export function narrowAlways(permission: string, pattern: string): string {
  switch (permission) {
    case "edit":
    case "write":
      if (hasSecretName(pattern) || isProtectedPath(pattern, "/") || dirname(pattern) === ".") return pattern
      return dirname(pattern) + "/*"
    case "webfetch":
      // With the whole URL the next page asks again. What the user nodded to is this site
      return webOrigin(pattern)
    // Only secrets are asked about, and a yes to one isn't a yes to all of them
    case "read":
    case "mcp":
    case "extension":
      return pattern
    default:
      return "*"
  }
}

/** `https://docs.example.com/a/b?x=1` → `https://docs.example.com/*` */
function webOrigin(pattern: string): string {
  try {
    const url = new URL(pattern)
    return `${url.protocol}//${url.host}/*`
  } catch {
    return pattern
  }
}
