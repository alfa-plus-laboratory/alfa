/**
 * What changes the session itself: clear, resume, fork, rewind, compact. Without a word on
 * screen.
 *
 * Each of these is a list of things that have to change together, and leaving one out
 * raises no error: the tokens of the last session on the gauge, a file that counts as read,
 * a subagent reporting into a conversation it never belonged to. So there is one list for
 * every front end, and the front end says what happened.
 *
 * After clear, resume, fork and rewind, call host.settleContext() once that has been said: it may
 * add a line of its own about the window.
 */
import { applyCompaction, midTurnNote, type CompactResult } from "../agent/compact.ts"
import { unmeasuredTokens } from "../agent/context.ts"
import { latestPlan } from "../agent/plan.ts"
import { compactionIndex } from "../agent/to-model-messages.ts"
import { billedFromHistory } from "../agent/tokens.ts"
import { forgetReads } from "../fs/freshness.ts"
import { newSessionID } from "../session/id.ts"
import type { RewindResult } from "../session/checkpoint.ts"
import { typedText } from "../session/checkpoint-turn.ts"
import type { MessageWithParts } from "../session/schema.ts"
import { killAll as killAllJobs } from "../tool/bash/jobs.ts"
import { planLines } from "../tool/todo.ts"
import { SessionInUseError, TurnRunningError, UnknownSessionError, type HostSession } from "./types.ts"

export interface SwitchResult {
  sessionID: string
  /** Subagents of the session left behind that were stopped */
  stoppedAgents: number
  history: MessageWithParts[]
}

/** Start a new session. The old one loses nothing; it can be resumed */
export function clearSession(host: HostSession, sessionID = newSessionID()): SwitchResult {
  return change(host, sessionID, [])
}

/** Throws UnknownSessionError or SessionInUseError, and then nothing has changed */
export function resumeSession(host: HostSession, sessionID: string): SwitchResult {
  const info = host.store.getSession(sessionID)
  if (!info) throw new UnknownSessionError(sessionID)
  const result = change(host, sessionID, host.store.listAll(sessionID))
  host.store.touchSession(sessionID)
  void host.titleSession(sessionID, info.preview)
  return result
}

/** Go on in a copy of the current session. @param options.before copy only what came before this message */
export function forkSession(host: HostSession, options: { sessionID?: string; before?: string } = {}): SwitchResult {
  const target = options.sessionID ?? newSessionID()
  host.store.fork(host.session.id, target, { directory: host.cwd, ...(options.before ? { before: options.before } : {}) })
  return change(host, target, host.store.listAll(target))
}

function change(host: HostSession, sessionID: string, history: MessageWithParts[]): SwitchResult {
  const taken = host.claimSession(sessionID)
  if (taken) throw new SessionInUseError(taken)
  // ★ Stop subagents first, then switch. They were dispatched by the **previous** session,
  //   and their answers have nowhere left to go
  const stoppedAgents = host.stopAgents()
  host.sshAccess.revoke()
  host.access.clearSession()
  host.gate.clearSession()
  void killAllJobs()
  host.session.id = sessionID
  host.plan.items = latestPlan(history)
  // The number the provider reported belongs to the previous session
  host.meter.drop()
  // ★ Spend **continues** from what this session had spent before: those tokens were really
  //   spent, and a restart doesn't refund them. Zero for a new one
  host.meter.resetSpend(billedFromHistory(history))
  // What was read changes too. The read outputs in a resumed history are still in context,
  // but they may be from three days ago, and a resume after a restart has to read again
  // anyway. The same command must not give two levels of safety
  forgetReads()
  return { sessionID, stoppedAgents, history }
}

// ─────────────────────────────────────────────── Rewind

/** A message that can be gone back to: one somebody typed */
export interface RewindPoint {
  messageID: string
  text: string
  timeCreated: number
  /** Files changed while it was answered */
  files: number
}

/** Oldest first */
export function rewindPoints(host: HostSession): RewindPoint[] {
  const files = new Map(host.checkpoints.list(host.session.id).map((one) => [one.messageID, one.files.length]))
  return host.store.listAll(host.session.id).flatMap((message) => {
    const text = typedText(message), { id, timeCreated } = message.info
    return text === undefined ? [] : [{ messageID: id, text, timeCreated, files: files.get(id) ?? 0 }]
  })
}

export interface RewindInput {
  /** Put back the files changed for this message and every later one */
  files?: boolean
  /** Delete this message and everything after it */
  conversation?: boolean
  /** Only say what would happen to the files */
  dryRun?: boolean
  /** Also overwrite files something else has changed since. See RewindResult.skipped */
  force?: boolean
}

export interface RewindOutcome extends RewindResult {
  messagesRemoved: number
  /** Subagents that were at work and had to stop: their reports belong to what is gone */
  stoppedAgents: string[]
  /** What the message said, for sending it again in other words */
  text: string
}

/**
 * Go back to before a message. Files first: if that throws, the conversation still says what
 * was done to them.
 *
 * ⚠ Only where no turn can start meanwhile: in a queue's prepare(), or with the queue idle.
 *   Throws TurnRunningError if one is running.
 */
export async function rewindSession(host: HostSession, messageID: string, input: RewindInput): Promise<RewindOutcome> {
  const sessionID = host.session.id
  if (host.turnSignal() || host.runner.hasPending()) throw new TurnRunningError()
  const message = host.store.listAll(sessionID).find((one) => one.info.id === messageID)
  if (!message) throw new Error(`No message ${messageID} in session ${sessionID}`)
  const nothing: RewindResult = { filesChanged: [], removed: [], skipped: [] }
  if (input.dryRun) {
    const files = input.files ? await host.checkpoints.rewind(sessionID, messageID, { dryRun: true, ...(input.force ? { force: true } : {}) }) : nothing
    return { ...files, messagesRemoved: 0, stoppedAgents: [], text: typedText(message) ?? "" }
  }

  const stoppedAgents = await host.killAgents()
  const files = input.files ? await host.checkpoints.rewind(sessionID, messageID, input.force ? { force: true } : {}) : nothing
  const messagesRemoved = input.conversation ? host.store.truncate(sessionID, messageID) : 0
  if (messagesRemoved > 0) {
    host.plan.items = latestPlan(host.store.listAll(sessionID))
    // Measured on a history that is gone. What was spent stays spent
    host.meter.drop()
  }
  // What was read may be gone from the conversation, or no longer be what is on disk
  forgetReads()
  const tell = messagesRemoved + files.filesChanged.length > 0 && host.store.hasUserMessage(sessionID)
  host.rewound({ cut: messagesRemoved > 0, ...(tell ? { note: rewindNote(files.filesChanged, messagesRemoved > 0) } : {}) })
  return { ...files, messagesRemoved, stoppedAgents, text: typedText(message) ?? "" }
}

/** More names than this say no more than their number */
const NOTE_PATHS = 20

export function rewindNote(paths: readonly string[], conversation: boolean): string {
  const named = paths.slice(0, NOTE_PATHS).join(", ") + (paths.length > NOTE_PATHS ? ` and ${paths.length - NOTE_PATHS} more` : "")
  const files = paths.length > 0 ? `Files changed after it were put back: ${named}.` : "Files were left as they are."
  const text = conversation
    ? `The user went back to this point. ${files} What was said after it is gone.`
    : `The user put files back to what they were before one of the messages above: ${named}.`
  return `<alfa-note>\n${text} Read a file again before you edit it.\n</alfa-note>`
}

// ─────────────────────────────────────────────── Compaction

/** With fewer messages than this there's nothing worth compacting; it costs a request too */
const COMPACT_MIN_MESSAGES = 4
/**
 * The same between two rounds of a turn. Lower: there each message is a whole round, and on
 * a small window the request plus two large reads is already all of it
 */
const COMPACT_MIN_MID_TURN = 3

export type CompactOutcome =
  /** Too little to fold. No event was sent */
  | { status: "nothing" }
  | { status: "failed"; reason: string }
  | { status: "done"; folded: number; kept: number; freed: number }

/**
 * Fold the history into a summary, for `/compact` and the automatic trigger alike. Written
 * once for each, sooner or later you get "manual compaction cleared the ledger, automatic
 * didn't", which only shows in long sessions.
 *
 * Its start and end go out as compaction.start / compaction.end events.
 *
 * @param options.midTurn the running turn's signal, when compacting between two of its rounds
 */
export async function compactSession(host: HostSession, options: { focus?: string; auto?: boolean; midTurn?: AbortSignal } = {}): Promise<CompactOutcome> {
  const { store, session, meter } = host
  const sessionID = session.id
  const history = store.listAll(sessionID)
  if (history.length - compactionIndex(history) < (options.midTurn ? COMPACT_MIN_MID_TURN : COMPACT_MIN_MESSAGES)) return { status: "nothing" }

  const tokensBefore = meter.snapshot.used
  const about = { sessionID, trigger: options.auto ? "auto" as const : "manual" as const, midTurn: options.midTurn !== undefined, tokensBefore }
  host.emitter.emit({ type: "compaction.start", ...about })
  // A start without an end would leave every front end waiting for one
  const result = await host.compact(history, options.focus, options.midTurn).catch((error: unknown): CompactResult =>
    ({ text: "", failed: error instanceof Error ? error.message : String(error), dropped: 0, folded: 0, kept: 0 }))
  if (result.failed || result.text.length === 0) {
    const reason = options.midTurn?.aborted ? "interrupted" : result.failed ?? "empty summary"
    host.emitter.emit({ type: "compaction.end", ...about, tokensAfter: tokensBefore, failed: reason })
    return { status: "failed", reason }
  }

  applyCompaction(store, sessionID, result.text, {
    folded: result.folded,
    tokensBefore,
    ...(result.keptFrom ? { keptFrom: result.keptFrom } : {}),
  }, {
    after: history.at(-1)!,
    ...(options.midTurn ? { note: midTurnNote(history, planLines(host.plan.items), result.keptFrom) } : {}),
  })
  // The reported number is from the request **before** compaction. Without clearing it the
  // gauge would stay frozen, right at the moment the user is staring at it
  meter.drop()
  // The pinned plan follows what the model is sent: folded away → gone, kept tail → stays.
  // Mid-turn the note hands the plan back, so it stays pinned
  if (!options.midTurn) host.plan.items = latestPlan(store.listAll(sessionID))
  // The folded history includes those read outputs. Handoff notes often say "next: change X
  // to Y in foo.ts", and without clearing the ledger the model would act on that line
  // directly, while it no longer has foo.ts in hand
  forgetReads()
  host.remeasure()
  const tokensAfter = meter.snapshot.used
  host.emitter.emit({ type: "compaction.end", ...about, tokensAfter, folded: result.folded, kept: result.kept, summary: result.text })
  // Re-arm the "nearly full" reminder. If it's still above the yellow line (possible in a
  // session piled with tens of MB of output), it says so again on the spot
  host.settleContext()
  return { status: "done", folded: result.folded, kept: result.kept, freed: Math.max(0, tokensBefore - tokensAfter) }
}

/**
 * A turn finished; see whether to compact on our own.
 *
 * At the turn boundary the history is complete and nobody is reading it, so this is where it
 * should happen. compactBetweenRounds is the fallback for a turn that fills the window
 * before its boundary comes.
 *
 * ⚠ Not after an interrupt: the user just asked for things to **stop**, and this takes tens
 *   of seconds.
 */
export async function compactAtBoundary(host: HostSession): Promise<void> {
  const { used, compactAt } = host.meter.snapshot
  if (!host.autoCompact() || compactAt === 0 || used < compactAt) return
  await compactSession(host, { auto: true })
}

/**
 * The gap between two rounds of a turn: never mid-call, every tool of the last round has its
 * result. See LoopDeps.between.
 *
 * @returns done = history changed; spent = it didn't help, so don't try again this turn. Each
 *   try is a summarizer request. Having too little to fold yet isn't spent: a small window
 *   is over the line from the start
 */
export async function compactBetweenRounds(host: HostSession, signal: AbortSignal): Promise<{ done: boolean; spent: boolean }> {
  const no = { done: false, spent: false }
  if (!host.autoCompact()) return no
  // No usage reported (some compatible servers send none): the estimate is all there is, and
  // it was last taken at the turn boundary
  if (host.meter.real === undefined) host.remeasure()
  const { used, compactAt } = host.meter.snapshot
  const next = used + (host.meter.real === undefined ? 0 : unmeasuredTokens(host.store.listLive(host.session.id)))
  if (compactAt === 0 || next < compactAt) return no
  const outcome = await compactSession(host, { auto: true, midTurn: signal })
  if (outcome.status === "nothing") return no
  const done = outcome.status === "done"
  return { done, spent: !done || host.meter.snapshot.used >= compactAt }
}
