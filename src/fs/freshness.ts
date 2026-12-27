/**
 * A ledger of "has it been read, and has it changed since".
 *
 * ── What it blocks is a class of failure that **doesn't error** ──
 * If edit's exact match misses, it looks for the same text with other white space (see
 * tool/edit/replace.ts). That tolerates a model that gets a few spaces wrong, and the price
 * is that it can find a place that only looks right. So two things turn into silent data
 * corruption:
 *
 *   1. The model never read the file at all — after compaction all it has is a summary,
 *      or it goes purely from memory of the previous session, builds an oldString that
 *      "looks right", and it matches a place that is similar but not the one.
 *   2. It was read, but someone changed the file afterwards — another window, a
 *      formatter, git checkout, a `sed -i` it just ran itself. The oldString built from
 *      the old content lands on the new content.
 *
 * What the two have in common is that **nothing errors**: the file is damaged, the diff
 * even looks reasonable, and it only blows up the next time the tests run, by which time
 * it's a dozen steps later. So this gate isn't "stricter is better", it trades a class of
 * silent errors for one that speaks up.
 *
 * ── Why stat and not a content hash ──
 * read reads **streaming, line by line**, and may stop early on the 50KB byte cap — there
 * are no "bytes of the whole file" to hash. stat is one syscall, and edit/write already
 * stat once anyway to check for directories.
 *
 * The cost is that a `touch` (content unchanged) also counts as stale. The false positive
 * errs on the safe side: just one more read of the file, and the message says clearly
 * what to do. The other way round, one miss means one damaged file.
 *
 * ── A partial read is enough for edit, not for write ──
 * Otherwise files longer than one read could never be edited, and edit has a last line of
 * defense of its own: oldString must hit exactly one place in the whole file. write has
 * none. A model that had read 20 of 5,000 lines replaced the file with one line. So the
 * ledger also knows which lines were seen, and paging through the whole file adds up.
 *
 * ── State lives in the process; a new session must clear it explicitly ──
 * A module-level Map, like fs/mutex.ts. What it records is "what's in the model's head",
 * so `/clear`, `/resume` and `/compact` all need forgetReads() — after those three, the
 * file contents really are no longer in its context.
 *
 * ── ★ Ledgers are per **session**, not one big ledger keyed by path ──
 * "Has it been read" asks **who** read it. A subagent has its own session and its own
 * context (see agent/subagent.ts); it having read foo.ts has nothing to do with whether
 * the main agent holds foo.ts's content. The consequence of one big ledger: a file some
 * background scout read, the main agent could edit without reading — and what this gate
 * guards against is exactly the **silent** corruption where an edit lands in the
 * wrong place because nobody had read it. The reverse holds too: the main agent having read it
 * shouldn't let a subagent slip through.
 */
import { readFileSync, statSync } from "node:fs"

export interface FileStamp {
  mtimeMs: number
  size: number
}

/** Lines from..to (1-based, inclusive) were shown in full. `end`: the file has no line after `to` */
export interface SeenLines {
  from: number
  to: number
  end: boolean
}

interface Entry extends FileStamp {
  /** Everything in it has been seen */
  complete: boolean
  /** The parts seen so far, while it isn't complete */
  seen: SeenLines[]
}

/**
 * Not read / changed since it was read. A separate type, so upper layers can tell "the
 * model's mistake" from "the tool is broken".
 */
export class StaleFileError extends Error {
  readonly path: string
  constructor(path: string, message: string) {
    super(message)
    this.name = "StaleFileError"
    this.path = path
  }
}

/** sessionID → (path → stamp). Per the star in the header: "read" asks **who** read it */
const ledgers = new Map<string, Map<string, Entry>>()

function ledgerOf(sessionID: string): Map<string, Entry> {
  let ledger = ledgers.get(sessionID)
  if (!ledger) {
    ledger = new Map<string, Entry>()
    ledgers.set(sessionID, ledger)
  }
  return ledger
}

/** Take a stamp. undefined if the file is missing / unreadable; the caller decides. */
export function stampOf(path: string): FileStamp | undefined {
  try {
    const stat = statSync(path)
    if (!stat.isFile()) return undefined
    return { mtimeMs: stat.mtimeMs, size: stat.size }
  } catch {
    return undefined
  }
}

/**
 * Record "this file looks like this now, and the model has seen it", all of it or, with
 * `lines`, that part.
 *
 * ⚠ read must pass the stamp taken **before reading**: if the file changes while being
 * streamed, recording the new stamp would claim "it saw the new content", when what it
 * actually saw was half old, half new. Record the old stamp and the next edit judges it
 * stale and makes it re-read — again erring on the safe side.
 */
export function noteRead(sessionID: string, path: string, stamp = stampOf(path), lines?: SeenLines): void {
  if (!stamp) return
  const ledger = ledgerOf(sessionID), before = ledger.get(path)
  const same = before !== undefined && before.mtimeMs === stamp.mtimeMs && before.size === stamp.size
  if (!lines || (same && before.complete)) return void ledger.set(path, { ...stamp, complete: true, seen: [] })
  const seen = [...(same ? before.seen : []), lines].toSorted((a, b) => a.from - b.from)
  let next = 1, complete = false
  for (const part of seen) {
    if (part.from > next) break
    next = Math.max(next, part.to + 1)
    if (part.end) complete = true
  }
  ledger.set(path, { ...stamp, complete, seen: complete ? [] : seen })
}

/**
 * After a change to one part: what the model has seen of the rest is what it was. The line
 * numbers behind the change have moved, though, so the parts seen so far no longer count.
 */
export function noteEdited(sessionID: string, path: string): void {
  const stamp = stampOf(path)
  if (stamp) ledgerOf(sessionID).set(path, { ...stamp, complete: ledgerOf(sessionID).get(path)?.complete ?? false, seen: [] })
}

/**
 * The gate before changing a file. Throws if it was never read, if it changed since, or, for
 * write, if part of it was never seen.
 *
 * The caller must already have confirmed the file exists (edit/write both call this
 * after their own existence check) — if stat fails here we just let it through; in
 * that case the disk read right after reports a more accurate error itself.
 */
export function assertFresh(
  sessionID: string,
  path: string,
  label: string,
  tool: "edit" | "write" | "apply_patch",
): void {
  const now = stampOf(path)
  if (!now) return

  const seen = ledgerOf(sessionID).get(path)
  if (!seen) throw new StaleFileError(path, `Nothing changed: you have not read ${label} in this session. Read it, then send this ${tool} again.`)
  if (seen.mtimeMs !== now.mtimeMs || seen.size !== now.size) throw changedOnDisk(path, label)
  if (tool === "write" && !seen.complete) {
    throw new StaleFileError(path, `Nothing changed: you have read only part of ${label}, and write replaces all of it. Read the rest first, or change the part you know with edit.`)
  }
}

/**
 * The same question once more, right before writing. The user may take a minute to approve,
 * and what an editor saved in that minute was lost.
 *
 * @param before the bytes the change was made from; undefined if the file didn't exist
 */
export function assertUnchanged(path: string, label: string, before: Uint8Array | undefined): void {
  let now: Uint8Array | undefined
  try { now = readFileSync(path) } catch { now = undefined }
  if (before === undefined ? now !== undefined : now === undefined || Buffer.compare(before, now) !== 0) throw changedOnDisk(path, label)
}

function changedOnDisk(path: string, label: string): StaleFileError {
  return new StaleFileError(path, `Nothing changed: ${label} is different on disk from what you read, through a command you ran or another program. Read it again and redo the change on what is there now.`)
}

/**
 * Forget everything. Called after switching sessions (`/clear`, `/resume`) and after
 * compaction (`/compact`).
 *
 * The compaction one is easy to mistake for overcaution, but it's the most necessary of
 * the three: after compaction the model holds only a handoff note, and the handoff note
 * often says "next step: change X to Y in foo.ts". Without clearing the ledger it would
 * edit straight off that sentence — exactly why this module exists. The cost is one
 * re-read, and the compaction prompt already says "files must be re-read".
 *
 * @param keep Paths whose content is still in the context, because the read that brought it
 *   was kept. Forgotten too, a file read right before a compaction had to be read again before
 *   the edit it was read for, and in a small window that read filled it up again.
 */
export function forgetReads(sessionID?: string, keep: ReadonlySet<string> = new Set()): void {
  // No id = clear everything. `/clear` and `/resume` go this way: after switching
  // sessions, the subagents' ledgers are voided too (they've already been stopped
  // anyway, see stopAgents in cli/main.ts)
  if (sessionID === undefined) ledgers.clear()
  else if (keep.size === 0) ledgers.delete(sessionID)
  else for (const path of ledgers.get(sessionID)?.keys() ?? []) if (!keep.has(path)) ledgers.get(sessionID)!.delete(path)
}

/** For tests only. */
export function __ledgerSizeForTest(sessionID?: string): number {
  if (sessionID !== undefined) return ledgers.get(sessionID)?.size ?? 0
  let total = 0
  for (const ledger of ledgers.values()) total += ledger.size
  return total
}
