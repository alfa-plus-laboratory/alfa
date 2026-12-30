/** Slash commands about conversations: a new one, an older one, a shorter one, none at all. */
import { statSync } from "node:fs"
import { clearSession, compactSession, resumeSession, type SwitchResult } from "../host/actions.ts"
import { SessionInUseError } from "../host/types.ts"
import { t } from "../i18n/index.ts"
import type { SessionInfo } from "../session/store.ts"
import { compact as compactNumber } from "../util/format.ts"
import { renderContextReport } from "./context.ts"
import { replay } from "./replay.ts"
import { resetScope } from "./reset.ts"
import { relativeTime } from "./sessions.ts"
import type { InteractiveDeps } from "./slash.ts"
import { theme } from "./theme.ts"
import { displayWidth, padToWidth } from "./width.ts"

/**
 * `/clear`: start a new session.
 *
 * Clearing only the screen left the model in the old conversation. Switch sessions instead. The old one **loses not a single word** — it still sits
 * in `/resume`, ready to be picked up any time. That's also the precondition for safely
 * changing this command's semantics: the cost is one extra `/resume`, not lost data.
 *
 * ── Why start a new one rather than empty the current one ──
 * Emptying means DELETEing a whole session's messages. And "I pressed clear to change the
 * subject" and "I pressed clear to destroy the last half hour" are two entirely different
 * things; nobody has ever asked for the latter.
 */
export function clearCommand(deps: InteractiveDeps): void {
  const { stoppedAgents } = clearSession(deps)
  // ★ Reset the renderer first: it may be holding a half line of markdown the previous
  //   session never closed, and that would land in the new session's transcript
  deps.renderer.reset()
  deps.renderer.resetPlan()
  deps.settleContext()
  // Nothing else on screen changes — the old session's lines stay in the scrollback above
  // — so this line is the **only** evidence that the keypress did anything
  deps.reply(theme.dim(`  ${t.cleared}`))
  // Also say how many were stopped. Otherwise the ones the user sent out just never
  // report back, with no word why
  if (stoppedAgents > 0) deps.reply(theme.dim(`  ${t.agentsStopped(stoppedAgents)}`))
}

/**
 * How old `/history-clean` clears when no day count is given. One week — see
 * cleanHistoryCommand
 */
export const CLEAN_HISTORY_DAYS = 7

/**
 * Max lines in the directory list. Beyond that, just a count — the table is for spotting
 * "which project takes the space", not a ledger
 */
const CLEAN_DIR_LINES = 5

/**
 * `/history-clean [days] [confirm]`: delete old sessions sitting on this machine.
 *
 * ── Why this exists ──
 * Sessions **only ever accumulate**: one per start, another per `/clear`, and `/resume`
 * lists only the latest 50. After half a year, most of what sits in the store is stuff
 * nobody will ever open again, full text and all — code, paths, diffs. Undeletable
 * history is both an ever-growing chunk of disk and an unmanaged trail.
 *
 * ── Two steps, same reason as `/reset` ──
 * Without confirm it only **lists** what would be deleted: how many sessions, how many
 * messages, when the oldest one was, which directories they're spread across. This list
 * is the only chance to notice "wait, there's stuff in there I still want" before
 * pressing it. So `confirm` still **isn't a completion candidate** (see cli/commands.ts).
 *
 * ── The session in hand is never touched ──
 * Resume a three-week-old session and then tidy up while you're at it, and what gets
 * cleared is the very ground you're standing on. So the current session (along with the
 * subagents it dispatched) is kept unconditionally, guaranteed on the store side (see
 * staleHistory).
 */
export function cleanHistoryCommand(arg: string, deps: InteractiveDeps): void {
  const words = arg.split(/\s+/).filter(Boolean)
  const confirmed = words.includes("confirm")
  const rest = words.filter((word) => word !== "confirm")
  const days = rest.length === 0 ? CLEAN_HISTORY_DAYS : Number(rest[0])
  if (rest.length > 1 || !Number.isFinite(days) || days < 0) {
    deps.reply(theme.red(`  ${t.cleanBadDays(rest.join(" "))}`) + theme.dim(`\n  ${t.cleanUsage}`))
    return
  }

  const now = Date.now()
  const sweep = deps.store.staleHistory(now - days * 86_400_000, [deps.session.id])
  if (sweep.ids.length === 0) {
    deps.reply(theme.dim(`  ${t.cleanNothing(days)}`))
    return
  }

  if (!confirmed) {
    const lines = [theme.bold(`  ${t.cleanTitle(days)}`)]
    lines.push(`    ${theme.bold(t.cleanCounts(sweep.sessions, sweep.messages))}`)
    if (sweep.agents > 0) lines.push(theme.dim(`    ${t.cleanAgents(sweep.agents)}`))
    if (sweep.oldest !== undefined && sweep.newest !== undefined) {
      lines.push(
        theme.dim(`    ${t.cleanRange(relativeTime(sweep.oldest, now), relativeTime(sweep.newest, now))}`),
      )
    }
    // Which directory takes the space. **Aligned by display width** — paths may contain
    // Chinese, and counting characters would skew the column
    const shown = sweep.directories.slice(0, CLEAN_DIR_LINES)
    const pad = Math.max(0, ...shown.map((entry) => displayWidth(entry.directory)))
    for (const entry of shown) {
      lines.push(theme.dim(`    ${padToWidth(entry.directory, pad)}  ${entry.sessions}`))
    }
    if (sweep.directories.length > shown.length) {
      lines.push(theme.dim(`    ${t.cleanMoreDirs(sweep.directories.length - shown.length)}`))
    }
    // The two weightiest lines each stand on their own, not mixed into the table above —
    // a table gets skimmed, these two need to be read
    lines.push(theme.yellow(`  ! ${t.cleanWarn}`))
    lines.push(theme.dim(`  ${t.cleanKeeps}`))
    lines.push("")
    lines.push(theme.bold(`  ${t.cleanConfirm(`/history-clean ${days === CLEAN_HISTORY_DAYS ? "" : `${days} `}confirm`)}`))
    deps.reply(lines.join("\n"))
    return
  }

  const was = fileBytes(deps.store.file)
  deps.store.deleteSessions(sweep.ids)
  deps.checkpoints.forget(sweep.ids)
  // After deleting we must VACUUM, or the file won't shrink by a single byte (see
  // store.vacuum). Failing to get the exclusive lock isn't a failure — the data is already
  // deleted; the file just couldn't be shrunk this time
  const blocked = deps.store.vacuum()
  const freed = was - fileBytes(deps.store.file)
  const done = [theme.dim(`  ${t.cleanDone(sweep.sessions + sweep.agents, sweep.messages)}`)]
  if (blocked !== undefined) done.push(theme.dim(`  ${t.cleanNotShrunk}`))
  else if (freed > 0) done.push(theme.dim(`  ${t.cleanFreed(`${compactNumber(freed)}B`)}`))
  deps.reply(done.join("\n"))
}

/**
 * How much disk the store takes.
 *
 * ★ **Count all three files together**: the store runs in WAL mode, and the few hundred KB
 *   just deleted are most likely still in `sessions.db-wal`; count only the main file and
 *   it reports "freed 0" — while `du` clearly shows half gone. Unreadable counts as 0: the
 *   number is only used to report "how much was freed", not worth aborting cleanup over.
 */
function fileBytes(path: string): number {
  let total = 0
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      total += statSync(path + suffix).size
    } catch {
      // Not having this file is perfectly normal (no WAL, or just checkpointed)
    }
  }
  return total
}

/**
 * `/reset [all] confirm`: delete everything belonging to alfa on this machine.
 *
 * ── Two steps, not one ──
 * Without confirm it only **lists** what would be deleted: which directories, how big,
 * what's in them. This list is the only chance to notice "wait, there's stuff in there I
 * don't want to lose" before pressing it — a y/N prompt can't give that chance, because
 * it doesn't spell out what's being deleted.
 *
 * ── confirm must be typed out in full ──
 * So it **isn't a completion candidate** (see cli/commands.ts): this command's only
 * safety boundary is "typing it out takes a few seconds", and a confirmation tab can fill
 * in is no confirmation at all.
 *
 * ── Exit after deleting ──
 * The process holds a resolved model and an open sessions.db. With the files gone but
 * those still around, the program enters a state that "looks normal but operates on
 * nonexistent things at every step". The actual deletion happens after cleanup (see
 * shutdown), otherwise SQLite would write the database file back when closing.
 */
export function resetCommand(arg: string, deps: InteractiveDeps, exit: () => void): void {
  const words = arg.split(/\s+/).filter(Boolean)
  const all = words.includes("all")
  const confirmed = words.includes("confirm")

  const scope = resetScope(deps.root)
  const targets = all ? [...scope.global, ...scope.project] : scope.global
  if (targets.length === 0) {
    deps.reply(theme.dim(`  ${t.resetNothing}`))
    return
  }

  if (!confirmed) {
    const lines = [theme.bold(`  ${t.resetTitle}`)]
    for (const target of targets) {
      lines.push(`    ${theme.bold(target.path)}  ${theme.dim(`${compactNumber(target.bytes)}B`)}`)
      lines.push(theme.dim(`      ${target.what}`))
    }
    // The two weightiest lines each stand on their own, not mixed into the table above —
    // a table gets skimmed, these two need to be read
    if (targets.some((target) => target.hasCredentials)) lines.push(theme.yellow(`  ! ${t.resetHasKeys}`))
    lines.push(theme.yellow(`  ! ${t.resetSessions}`))
    // The project directory is **not deleted by default**, but we must say it's there —
    // otherwise after a "complete reset" the model still remembers last round's notes, and
    // the user has no idea where they came from
    if (!all && scope.project.length > 0) {
      lines.push(theme.dim(`  ${t.resetProjectNote(scope.project[0]!.path)}`))
    }
    lines.push("")
    lines.push(theme.bold(`  ${t.resetConfirm(`/reset ${all ? "all " : ""}confirm`)}`))
    deps.reply(lines.join("\n"))
    return
  }

  deps.reset(targets)
  deps.reply(theme.dim(`  ${t.resetExiting}`))
  exit()
}

/**
 * `/resume`: switch to another session and carry on.
 *
 * Only responsible for "is there anything to pick" and "bring up the UI". Which session
 * to pick is asked by the host, and switching over is done by restore() — keeping these
 * three apart is what lets `--resume` (at startup) and `/resume` (once running) take the
 * same path.
 */
export function resumeCommand(deps: InteractiveDeps): void {
  if (sessionChoices(deps).length === 0) {
    deps.reply(theme.dim(`  ${t.resumeEmpty}`))
    return
  }
  deps.openResume()
}

/**
 * Sessions in this directory that can be resumed. Capped at 50: beyond that they can't be
 * told apart by date anyway.
 */
export function sessionChoices(deps: InteractiveDeps): SessionInfo[] {
  return deps.store.listSessions({ directory: deps.cwd, limit: 50 })
}

/** A pipe cannot ask which row to choose; prefer the newest session that is not current. */
export function pipedResumeTarget(sessions: readonly SessionInfo[], currentID: string): SessionInfo | undefined {
  return sessions.find((session) => session.id !== currentID)
}

/**
 * Resume an old session.
 *
 * Two things done together; leave out either and it breaks:
 *   ① Swap the current session — otherwise new messages are written into another
 *      session, with no error
 *   ② Replay history into the scrollback — otherwise "it remembers, you can't see", and
 *      people start repeating what they already said
 */
export function restore(
  deps: InteractiveDeps,
  info: SessionInfo,
  options: { replay?: boolean } = {},
): void {
  let switched: SwitchResult
  try {
    switched = resumeSession(deps, info.id)
  } catch (error) {
    if (!(error instanceof SessionInUseError)) throw error
    deps.receipt(theme.yellow(`  ⌁ ${error.message}`))
    return
  }
  const { history, stoppedAgents } = switched
  // The renderer may be holding a half line of markdown the previous session never closed
  deps.renderer.reset()

  let restored = info.messages
  deps.renderer.resetPlan()
  if (options.replay !== false) {
    restored = replay(history, {
      line: (text) => deps.renderer.line(text),
      handle: (event) => deps.renderer.handle(event),
    })
    // After replay, finalize the half line markdown is holding, so it doesn't stick to
    // the first thing the user says next
    deps.renderer.reset()
  }
  deps.receipt(theme.dim(`  ⏎ ${t.resumed(restored)}`))
  if (stoppedAgents > 0) deps.receipt(theme.dim(`  · ${t.agentsStopped(stoppedAgents)}`))
  // After "resumed": for a nearly full session the reminder then won't jump ahead of
  // "restored N messages" and read as if it were about another session
  deps.settleContext()
}

/**
 * `/context` (alias `/content`): what's in the window right now.
 *
 * ── Why this command exists ──
 * The cell on the status line only answers "how much is left", while the decision people
 * really need to make when the window is nearly full is "which chunk to cut". That
 * decision depends on the composition: if 80% is tool results, the answer is compaction;
 * if 80% is the system prompt, the answer is stop piling things into AGENTS.md. A gauge
 * that only reports the total keeps people guessing wrong.
 */
export function contextCommand(deps: InteractiveDeps): void {
  deps.reply(renderContextReport(deps.measure(), deps.spec(), process.stdout.columns ?? 80))
}

/**
 * `/compact [auto on|off] [what to keep]`: fold history into handoff notes.
 *
 * ── It folds **the copy sent to the model**, not the one in the store ──
 * See CompactPart in session/schema.ts: not a word of the original is deleted; it's all
 * still in the store, and `/resume` replays it. So this command is safe — the worst case
 * is a poorly written summary, and even then the original is still there and `/resume`
 * can pick it back up.
 *
 * ── The argument is free text, not a subcommand ──
 * Apart from the `auto` branch, everything that follows is handed as-is to the compaction
 * agent as "what to take special care to keep this time" (see CompactRequest.focus).
 * Compaction is lossy, and only the user knows which part can't afford the loss — looking
 * at a whole session, the model can't tell that "those three lines of error are the
 * whole point of the last two days".
 */
export async function compactCommand(arg: string, deps: InteractiveDeps): Promise<void> {
  const words = arg.split(/\s+/).filter(Boolean)
  if (words[0]?.toLowerCase() === "auto") {
    autoCompactCommand(words.slice(1).join(" ").toLowerCase(), deps)
    return
  }
  const outcome = await compactSession(deps, { ...(arg.length > 0 ? { focus: arg } : {}) })
  if (outcome.status === "nothing") deps.reply(theme.dim(`  ${t.compactNothing}`))
}

/** `/compact auto [on|off]`: the auto-compaction switch, remembered in config */
function autoCompactCommand(arg: string, deps: InteractiveDeps): void {
  let next: boolean
  if (arg.length === 0) next = !deps.autoCompact()
  else if (arg === "on") next = true
  else if (arg === "off") next = false
  else {
    deps.reply(theme.red(`  ${t.unknownThink(arg)}`) + theme.dim(`\n  ${t.autoCompactUsage}`))
    return
  }
  deps.setAutoCompact(next)
  const { budget, compactAt } = deps.meter.snapshot
  const line = theme.dim("  ") + theme.bold(next ? t.autoCompactOn : t.autoCompactOff)
  deps.reply(`${line}\n${theme.dim(`  ${next ? t.autoCompactOnHint(budget > 0 ? Math.round((compactAt / budget) * 100) : 100) : t.autoCompactOffHint}`)}`)
}
