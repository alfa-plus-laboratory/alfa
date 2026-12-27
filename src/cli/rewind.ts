/**
 * `/rewind`: pick a message, see what would change, choose files, conversation or both.
 *
 * The list of files comes before the choice, not after it: both halves can't be undone in
 * their turn, and the list is where somebody notices a file they want to keep.
 *
 * Without a keyboard the same three steps are three commands, each printing what the next
 * one would do.
 */
import { homePath } from "../fs/workspace.ts"
import { canonicalPath } from "../fs/guard.ts"
import { rewindPoints, rewindSession, type RewindOutcome, type RewindPoint } from "../host/actions.ts"
import type { HostSession } from "../host/types.ts"
import { t } from "../i18n/index.ts"
import type { Choice } from "./form.ts"
import { relativeTime } from "./sessions.ts"
import { relative } from "node:path"
import { terminalText } from "./terminal-text.ts"
import { theme } from "./theme.ts"
import { padToWidth, displayWidth, truncateToWidth } from "./width.ts"

/** Past this many files, a number */
const FILE_ROWS = 20
/** Messages listed when nobody can scroll */
const LISTED = 20

export interface RewindUI {
  reply(text: string): void
  /** Let the user pick; undefined = they backed out. Absent = no keyboard here */
  choose?(label: string, choices: Choice[], initial?: string): Promise<string | undefined>
  /** Put text into the input box, to be sent again or changed */
  draft?(text: string): void
}

type What = "both" | "files" | "conversation"
const WHATS: readonly What[] = ["both", "files", "conversation"]

export async function rewindCommand(arg: string, host: HostSession, ui: RewindUI): Promise<void> {
  const points = rewindPoints(host).toReversed()
  if (points.length === 0) return ui.reply(theme.dim(`  ${t.rewindEmpty}`))
  const [number, what, force, ...rest] = arg.toLowerCase().split(/\s+/).filter(Boolean)

  let point: RewindPoint | undefined
  if (number !== undefined) {
    point = /^\d+$/.test(number) ? points[Number(number) - 1] : undefined
    if (!point) return ui.reply(theme.red(`  ${t.rewindUnknown(number)}`) + "\n" + theme.dim(`  ${t.rewindUsage}`))
    const known = what === undefined || (WHATS.includes(what as What) && (force === undefined || force === "force") && rest.length === 0)
    if (!known) return ui.reply(theme.dim(`  ${t.rewindUsage}`))
  } else if (ui.choose) {
    const now = Date.now()
    const picked = await ui.choose(t.rewindTitle, points.map((one) => ({
      value: one.messageID, label: label(one), current: facts(one, now), description: terminalText(one.text).replace(/\s+/g, " ").trim(),
    })))
    if (picked === undefined) return ui.reply(theme.dim(`  ${t.rewindCancelled}`))
    point = points.find((one) => one.messageID === picked)!
  } else {
    const now = Date.now(), shown = points.slice(0, LISTED)
    return ui.reply([
      ...shown.map((one, index) => `  ${String(index + 1).padStart(2)}  ${truncateToWidth(label(one), 60)}  ${theme.dim(facts(one, now))}`),
      ...(points.length > shown.length ? [theme.dim(`      ${t.rewindMore(points.length - shown.length)}`)] : []),
      theme.dim(`  ${t.rewindUsage}`),
    ].join("\n"))
  }

  if (what !== undefined) return finish(host, ui, point, what as What, force === "force")

  const plan = await rewindSession(host, point.messageID, { files: true, dryRun: true })
  ui.reply([`  ${theme.bold(t.rewindTo(truncateToWidth(label(point), 60)))}`, ...planLines(plan, host.root), theme.yellow(`  ! ${t.rewindShell}`)].join("\n"))
  if (!ui.choose) return ui.reply(theme.dim(`  ${t.rewindUsage}`))

  const files = plan.filesChanged.length > 0, conflicts = plan.skipped.some((one) => one.forceable)
  const names: Record<What, string> = { both: t.rewindBoth, files: t.rewindFilesOnly, conversation: t.rewindConversationOnly }
  const choices: Choice[] = [
    ...(files ? [{ value: "both", label: names.both }, { value: "files", label: names.files }] : []),
    { value: "conversation", label: names.conversation },
    ...(conflicts ? [{ value: "both force", label: t.rewindOverwrite(names.both) }, { value: "files force", label: t.rewindOverwrite(names.files) }] : []),
  ]
  const picked = await ui.choose(t.rewindWhat, choices)
  if (picked === undefined) return ui.reply(theme.dim(`  ${t.rewindCancelled}`))
  const [chosen, overwrite] = picked.split(" ")
  await finish(host, ui, point, chosen as What, overwrite === "force")
}

async function finish(host: HostSession, ui: RewindUI, point: RewindPoint, what: What, force: boolean): Promise<void> {
  const outcome = await rewindSession(host, point.messageID, { files: what !== "conversation", conversation: what !== "files", force })
  const lines = [theme.green(`  ⏎ ${t.rewindDone(outcome.filesChanged.length, outcome.messagesRemoved)}`)]
  // Said again here: it may not have been in the list, which is as old as the question
  if (outcome.skipped.length > 0) lines.push(...planLines({ ...outcome, filesChanged: [], removed: [] }, host.root))
  if (outcome.stoppedAgents.length > 0) lines.push(theme.dim(`  · ${t.rewindAgents(outcome.stoppedAgents.length)}`))
  ui.reply(lines.join("\n"))
  host.settleContext()
  if (outcome.messagesRemoved > 0 && outcome.text.length > 0) ui.draft?.(outcome.text)
}

function label(point: RewindPoint): string {
  return terminalText(point.text).split("\n").find((line) => line.trim().length > 0)?.trim() ?? t.rewindImage
}

function facts(point: RewindPoint, now: number): string {
  return [relativeTime(point.timeCreated, now), ...(point.files > 0 ? [t.rewindFiles(point.files)] : [])].join(" · ")
}

function planLines(plan: Pick<RewindOutcome, "filesChanged" | "removed" | "skipped">, root: string): string[] {
  const base = canonicalPath(root), gone = new Set(plan.removed)
  const show = (path: string): string => {
    const inside = relative(base, path)
    return terminalText(inside.length > 0 && !inside.startsWith("..") ? inside : homePath(path))
  }
  const width = Math.max(...[t.rewindRestore, t.rewindRemove, t.rewindLeave].map(displayWidth))
  const row = (verb: string, path: string): string => `    ${padToWidth(verb, width)}  ${show(path)}`
  const rows = [
    ...plan.skipped.map((one) => theme.yellow(row(t.rewindLeave, one.path)) + theme.dim(`  ${terminalText(one.reason)}`)),
    ...plan.filesChanged.map((path) => (gone.has(path) ? theme.red(row(t.rewindRemove, path)) : row(t.rewindRestore, path))),
  ]
  if (rows.length === 0) return [theme.dim(`    ${t.rewindNoFiles}`)]
  return rows.length <= FILE_ROWS ? rows : [...rows.slice(0, FILE_ROWS), theme.dim(`    ${t.rewindMore(rows.length - FILE_ROWS)}`)]
}
