/**
 * Decides when the next turn starts, for every front end alike: what was typed, what was
 * piped in, the one prompt of `-p`, a driver's messages, and the reports that wake an idle
 * session.
 *
 * The terminal had this loop inside its input box and the other modes had a second one of
 * their own. The second one repeated failed turns and never compacted.
 *
 * ★ A message is steered into the running turn only while the runner is busy, not while
 *   the queue is. A turn reads the images its message names before it stores it, so in
 *   that gap a second message would be stored first: the two arrive in the wrong order, and
 *   the repo snapshot and project memory hang on the wrong one.
 */
import { compactAtBoundary } from "./actions.ts"
import { finished, type HostSession, type TurnInput, type TurnOutcome } from "./types.ts"

/**
 * How long drain() waits for subagents at most. Not distrust of them (they have their own
 * step limit): this path mostly runs in scripts, and a command that never returns is harder
 * to debug than an incomplete answer.
 */
const DRAIN_LIMIT_MS = 15 * 60_000

export interface QueueHooks {
  /**
   * The last look before an item becomes a turn, once everything before it has run. Returns
   * what to send; undefined = there is nothing to send (a slash command, done by now).
   */
  prepare?(item: TurnInput): Promise<TurnInput | undefined>
  /** Another place input waits in, asked once the queue itself is empty */
  take?(): TurnInput | undefined
  /** undefined = woken: a report or a message from another agent, nothing somebody typed */
  start?(item: TurnInput | undefined): void
  /** Before the context is looked at, so a notice about it comes after the turn's own lines */
  end?(item: TurnInput | undefined, outcome: TurnOutcome): void
  /** Everything after the turn is done too. The next one may follow at once */
  settled?(): void
  /** prepare() or a hook threw. The item is lost; the ones behind it still run */
  failed?(error: unknown): void
}

export interface QueueOptions {
  /**
   * False = the run is over with the last answer, so compacting behind it would be a model
   * call for nobody. Default true: the next message finds the room it needs.
   */
  compactWhenIdle?: boolean
}

export class TurnQueue {
  private pending: TurnInput[] = []
  private running: Promise<void> | undefined
  /**
   * Woken while running.
   *
   * ★ Without recording this there's a hole: a report lands after runTurn returns but before
   *   the loop has decided, that wake is blocked by the running turn, and if the user had
   *   interrupted it the loop just wraps up. The report sits in the store until the user
   *   speaks, while the screen says "you'll be woken". A report is **new input**, not
   *   "carry on after an interrupt".
   */
  private woken = false
  private last: TurnOutcome = {}

  constructor(private readonly host: HostSession, private readonly hooks: QueueHooks = {}, private readonly options: QueueOptions = {}) {
    host.onWake(() => this.wake())
  }

  /** Hand it to the turn that is running. False = no turn can take it, and it is nowhere */
  steer(item: TurnInput): boolean {
    // One waiting already would be overtaken
    return this.pending.length === 0 && this.host.runner.isBusy(this.host.session.id) && this.host.steer(item)
  }

  /** @param options.steer hand it to the turn that is running, if one can take it */
  submit(item: TurnInput, options: { steer?: boolean } = {}): "steered" | "queued" {
    if (options.steer && this.steer(item)) return "steered"
    if (!this.running) this.last = {}
    this.pending.push(item)
    this.pump()
    return "queued"
  }

  /** Take back an item that hasn't started. False = it has, or it never was here */
  cancel(id: string): boolean {
    const at = this.pending.findIndex((item) => item.id === id)
    if (at < 0) return false
    this.pending.splice(at, 1)
    return true
  }

  wake(): void {
    if (this.running) this.woken = true
    else this.pump()
  }

  busy(): boolean {
    return this.running !== undefined
  }

  /** Until nothing is running or waiting here. Subagents may still be at work */
  async idle(): Promise<void> {
    while (this.running) await this.running
  }

  /**
   * Until nothing is left to come: the queue is idle and every subagent has reported. For a
   * front end that ends with the answer. Without it, "it dispatched three investigators and
   * exited" hands the caller an unfinished one.
   *
   * ★ A turn that didn't finish ends it: history stays "unanswered" behind a step limit or a
   *   failed request, and waiting on would end in the same turn again.
   */
  async drain(): Promise<TurnOutcome> {
    const until = Date.now() + DRAIN_LIMIT_MS
    while (true) {
      await this.idle()
      if (this.host.closing()) return { interrupted: true }
      if (!finished(this.last) || !this.host.agentsPending() || Date.now() >= until) return this.last
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }

  private pump(): void {
    this.running ??= this.run().catch((error: unknown) => this.hooks.failed?.(error)).finally(() => {
      this.running = undefined
      // Something that came in while the last iteration was already on its way out
      if (!this.host.closing() && (this.pending.length > 0 || this.woken)) this.pump()
    })
  }

  private async run(): Promise<void> {
    // After an interrupt it must not resume on its own; what is waiting still runs
    let mayResume = true
    while (!this.host.closing()) {
      const next = this.pending.shift() ?? this.hooks.take?.()
      const woken = this.woken
      this.woken = false
      if (next === undefined && (!(mayResume || woken) || !this.host.hasUnanswered())) return
      try {
        const item = next && this.hooks.prepare ? await this.hooks.prepare(next) : next
        if (next && !item) continue
        this.hooks.start?.(item)
        const outcome = await this.host.runTurn(item)
        this.last = outcome
        this.hooks.end?.(item, outcome)
        mayResume = finished(outcome)
        if (this.host.closing()) return
        this.host.settleContext()
        if (!outcome.interrupted && this.moreToCome()) await compactAtBoundary(this.host)
        this.hooks.settled?.()
      } catch (error) {
        mayResume = false
        this.last = { error: error instanceof Error ? error.message : String(error) }
        this.hooks.failed?.(error)
      }
    }
  }

  private moreToCome(): boolean {
    return this.options.compactWhenIdle !== false || this.pending.length > 0 || this.host.agentsPending() || this.host.hasUnanswered()
  }
}
