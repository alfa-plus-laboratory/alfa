/**
 * What changes the session itself: clear, resume, fork, compact. Without a word on screen.
 *
 * Each of these is a list of things that have to change together, and leaving one out
 * raises no error: the tokens of the last session on the gauge, a file that counts as read,
 * a subagent reporting into a conversation it never belonged to. So there is one list for
 * every front end, and the front end says what happened.
 *
 * After clear, resume and fork, call host.settleContext() once that has been said: it may
 * add a line of its own about the window.
 */
import type { FoldOutcome } from "../agent/auto-compact.ts"
import { latestPlan } from "../agent/plan.ts"
import { billedFromHistory } from "../agent/tokens.ts"
import { forgetReads } from "../fs/freshness.ts"
import { newSessionID } from "../session/id.ts"
import type { MessageWithParts } from "../session/schema.ts"
import { killAll as killAllJobs } from "../tool/bash/jobs.ts"
import { SessionInUseError, UnknownSessionError, type HostSession } from "./types.ts"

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

// ─────────────────────────────────────────────── Compaction

export type CompactOutcome = FoldOutcome

/**
 * Fold the history into a summary because the user asked for it. The loop makes room by
 * itself, through the same Relief (agent/auto-compact.ts): written once for each, sooner or
 * later you get "manual compaction cleared the ledger, automatic didn't", which only shows in
 * long sessions.
 *
 * Its start and end go out as compaction.start / compaction.end events.
 */
export async function compactSession(host: HostSession, options: { focus?: string } = {}): Promise<CompactOutcome> {
  const outcome = await host.relief.fold({ sessionID: host.session.id, trigger: "manual", midTurn: false, ...(options.focus ? { focus: options.focus } : {}) })
  // Re-arm the "nearly full" reminder. If it's still above the yellow line (possible in a
  // session piled with tens of MB of output), it says so again on the spot
  if (outcome.status === "done") host.settleContext()
  return outcome
}

/**
 * A turn finished: make room now if the next one would have to. The loop would do it too, but
 * then the user waits for it with their next question already asked.
 *
 * ⚠ Not after an interrupt: the user just asked for things to **stop**, and this takes tens
 *   of seconds.
 */
export async function compactAtBoundary(host: HostSession): Promise<void> {
  const { used, compactAt } = host.meter.snapshot
  if (!host.autoCompact() || compactAt === 0 || used < compactAt) return
  const done = await host.relief.relieve({ sessionID: host.session.id, reason: "pressure", promptTokens: used, signal: new AbortController().signal, idle: true })
  if (done === "freed") host.settleContext()
}
