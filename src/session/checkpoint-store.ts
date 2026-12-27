/**
 * Copies of the files the tools changed, in the data directory: one folder per session with
 * a journal and the contents, named by their hash.
 *
 * Plain copies rather than a private git store: they need no git, work outside a repository,
 * and hold only the files that were touched.
 *
 * ★ The journal keeps the order in which things happened, not only the first copy per
 *   message. A subagent sent out by an earlier message still edits while a later one is
 *   answered, so the state before a message is the oldest copy **in time** among it and
 *   everything after it, and not the one of the oldest message.
 *
 * Everything between looking at a file and writing the journal is synchronous: tools run in
 * parallel, and two of them must not take each other's half-written state for a change from
 * outside.
 */
import { createHash } from "node:crypto"
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { ensureDirSync } from "../fs/dir.ts"
import { canonicalPath } from "../fs/guard.ts"
import { withFileLock } from "../fs/mutex.ts"
import { uiText } from "../i18n/index.ts"
import { logger } from "../util/log.ts"
import { dataDir, ensureDataDir } from "../util/xdg.ts"
import type { Checkpoint, Checkpoints, RewindOptions, RewindResult } from "./checkpoint.ts"

const log = logger("checkpoint")
const MB = 1024 * 1024

export interface CheckpointLimits {
  /** A larger file is noted but not copied */
  fileBytes: number
  /** Beyond it the oldest copies of the session go */
  sessionBytes: number
  /** Beyond it whole sessions go, the one untouched the longest first */
  totalBytes: number
  maxAgeMs: number
}

export const CHECKPOINT_LIMITS: CheckpointLimits = { fileBytes: 10 * MB, sessionBytes: 100 * MB, totalBytes: 500 * MB, maxAgeMs: 30 * 24 * 60 * 60 * 1000 }

/** What a path held before a change */
type Was =
  /** Nothing. `made` = the topmost folder the tool had to create for it */
  | { type: "none"; made?: string }
  | { type: "file"; sha: string; mode: number }
  | { type: "uncopied"; why: "large" | "special" | "failed"; print: string }

type Entry =
  | { kind: "keep"; path: string; message: string; at: number; was: Was }
  /** What our tool left behind, as a fingerprint */
  | { kind: "wrote"; path: string; now: string }
  /** Found to hold something we didn't write */
  | { kind: "foreign"; path: string }

type Keep = Extract<Entry, { kind: "keep" }>

interface Look {
  /** Same fingerprint = same content. The mode isn't part of it */
  print: string
  was: Was
  bytes?: Buffer
}

interface Journal {
  entries: Entry[]
  /** Size of the file these entries were read from or written to */
  size: number
  /** What each path held when we last had to do with it */
  known: Map<string, string>
}

const NOTHING = "none"
const HASHED = /^[0-9a-f]{64}$/

export class CheckpointStore implements Checkpoints {
  private readonly journals = new Map<string, Journal>()

  constructor(private readonly options: { dir?: string; limits?: Partial<CheckpointLimits> } = {}) {}

  private get limits(): CheckpointLimits {
    return { ...CHECKPOINT_LIMITS, ...this.options.limits }
  }

  private get base(): string {
    return this.options.dir ?? join(dataDir(), "checkpoints")
  }

  async keep(sessionID: string, messageID: string, path: string): Promise<void> {
    try {
      const file = targetOf(path), journal = this.load(sessionID), now = this.look(file), known = journal.known.get(file)
      const added: Entry[] = []
      if (known !== undefined && known !== now.print) added.push({ kind: "foreign", path: file })
      if (!journal.entries.some((one) => one.kind === "keep" && one.path === file && one.message === messageID)) {
        if (now.was.type === "file") this.storeContent(sessionID, now.was.sha, now.bytes!)
        added.push({ kind: "keep", path: file, message: messageID, at: Date.now(), was: now.was })
      }
      journal.known.set(file, now.print)
      this.append(sessionID, journal, added)
      if (now.was.type === "file") this.trim(sessionID, journal)
    } catch (error) {
      log.warn("no copy kept", { path, why: (error as Error).message })
      this.noteFailure(sessionID, messageID, path)
    }
  }

  /** Without a trace, a rewind would leave the file out and nobody would know */
  private noteFailure(sessionID: string, messageID: string, path: string): void {
    try {
      const file = resolve(path)
      this.append(sessionID, this.load(sessionID), [{ kind: "keep", path: file, message: messageID, at: Date.now(), was: { type: "uncopied", why: "failed", print: "" } }])
    } catch {
      // The disk is full, or the data directory can't be written at all
    }
  }

  wrote(sessionID: string, path: string): void {
    try {
      const file = targetOf(path), journal = this.load(sessionID), { print } = this.look(file)
      if (journal.known.get(file) === print) return
      journal.known.set(file, print)
      this.append(sessionID, journal, [{ kind: "wrote", path: file, now: print }])
    } catch (error) {
      log.warn("write not noted", { path, why: (error as Error).message })
    }
  }

  list(sessionID: string): Checkpoint[] {
    const found = new Map<string, Checkpoint>()
    for (const entry of this.load(sessionID).entries) {
      if (entry.kind !== "keep") continue
      const one = found.get(entry.message)
      if (one) one.files.push(entry.path)
      else found.set(entry.message, { messageID: entry.message, timeCreated: entry.at, files: [entry.path] })
    }
    return [...found.values()].toSorted((a, b) => (a.messageID < b.messageID ? -1 : 1))
  }

  async rewind(sessionID: string, messageID: string, options: RewindOptions = {}): Promise<RewindResult> {
    const result: RewindResult = { filesChanged: [], removed: [], skipped: [] }
    // Message ids sort by time (see id.ts)
    const paths = new Set(this.load(sessionID).entries.flatMap((one) => (one.kind === "keep" && one.message >= messageID ? [one.path] : [])))
    for (const path of paths) await withFileLock(path, async () => this.rewindFile(sessionID, messageID, path, options, result))
    return result
  }

  private rewindFile(sessionID: string, messageID: string, path: string, options: RewindOptions, result: RewindResult): void {
    const journal = this.load(sessionID)
    const first = journal.entries.findIndex((one) => one.kind === "keep" && one.path === path && one.message >= messageID)
    if (first < 0) return
    const { was } = journal.entries[first] as Keep
    const skip = (reason: string, forceable = false): void => { result.skipped.push({ path, reason, forceable }) }
    try {
      const now = this.look(path)
      const settled = (): void => { if (!options.dryRun) this.drop(sessionID, journal, path, first) }
      const mode = now.was.type === "file" ? now.was.mode : undefined
      if (printOf(was) === now.print && (was.type !== "file" || was.mode === mode)) return settled()
      if (was.type === "uncopied") {
        return skip(was.why === "large"
          ? uiText("too large, no copy was kept", "文件太大，没有保留副本", "大きすぎるためコピーがありません")
          : uiText("no copy could be kept", "没有保留副本", "コピーを保存できませんでした"))
      }
      if (was.type === "file" && !existsSync(this.contentPath(sessionID, was.sha))) {
        return skip(uiText("the copy was removed to save space", "为节省空间，副本已被清理", "容量節約のためコピーは削除されました"))
      }
      // A folder on the way was replaced by a link, or the file itself: writing would land elsewhere
      if (targetOf(path) !== path || (now.was.type === "uncopied" && now.was.why === "special")) {
        return skip(uiText("the path leads somewhere else now", "该路径现在指向别处", "このパスは別の場所を指しています"))
      }
      const foreign = journal.known.get(path) !== now.print || journal.entries.some((one, index) => index > first && one.kind === "foreign" && one.path === path)
      if (foreign && !options.force) return skip(uiText("changed since by something else", "之后被其他程序改过", "その後ほかの何かが変更しました"), true)
      if (!options.dryRun) this.restore(sessionID, path, was, mode !== undefined)
      result.filesChanged.push(path)
      if (was.type === "none") result.removed.push(path)
      settled()
    } catch (error) {
      skip((error as Error).message)
    }
  }

  private restore(sessionID: string, path: string, was: Exclude<Was, { type: "uncopied" }>, exists: boolean): void {
    if (was.type === "none") {
      unlinkSync(path)
      if (was.made) removeEmpty(dirname(path), was.made)
      return
    }
    const bytes = readFileSync(this.contentPath(sessionID, was.sha))
    // In place, so that a hard link, the owner and other attributes stay as they are
    if (!exists) ensureDirSync(dirname(path))
    writeFileSync(path, bytes, { mode: was.mode })
    if (process.platform !== "win32") chmodSync(path, was.mode)
  }

  /** The path is back to what it held before entry `from`: nothing from there on counts any more */
  private drop(sessionID: string, journal: Journal, path: string, from: number): void {
    const { print } = this.look(path)
    journal.entries = journal.entries.filter((one, index) => index < from || one.path !== path)
    journal.entries.push({ kind: "wrote", path, now: print })
    journal.known.set(path, print)
    const file = this.journalPath(sessionID), text = journal.entries.map((one) => JSON.stringify(one) + "\n").join("")
    writeFileSync(`${file}.tmp`, text, { mode: 0o600 })
    renameSync(`${file}.tmp`, file)
    journal.size = Buffer.byteLength(text)
  }

  forget(sessionIDs: readonly string[]): void {
    for (const id of sessionIDs) {
      this.journals.delete(id)
      try { rmSync(this.folder(id), { recursive: true, force: true }) } catch { /* the sweep tries again */ }
    }
  }

  /** Delete what is too old, belongs to no session any more, or is over the limit for all together */
  sweep(exists: (sessionID: string) => boolean, now = Date.now()): void {
    let names: string[]
    try { names = readdirSync(this.base) } catch { return }
    const folders = names.flatMap((name) => {
      const path = join(this.base, name)
      try {
        const used = statSync(join(path, "journal.jsonl")).mtimeMs
        return [{ name, path, used, bytes: readdirSync(path).reduce((sum, file) => sum + sizeOf(join(path, file)), 0) }]
      } catch {
        // No journal: nothing in there can be put back. A folder just being made has none either
        try { return now - statSync(path).mtimeMs > 60_000 ? [{ name, path, used: 0, bytes: 0 }] : [] } catch { return [] }
      }
    }).toSorted((a, b) => b.used - a.used)
    let total = 0
    for (const { name, path, used, bytes } of folders) {
      total += bytes
      // A hashed name says nothing about its session; age takes care of those
      if (now - used <= this.limits.maxAgeMs && total <= this.limits.totalBytes && (HASHED.test(name) || exists(name))) continue
      total -= bytes
      this.journals.delete(name)
      try { rmSync(path, { recursive: true, force: true }) } catch { /* next time */ }
    }
  }

  // ───────────────────────────────────────────── journal

  private folder(sessionID: string): string {
    // A host names its sessions itself
    return join(this.base, /^[\w-]{1,100}$/.test(sessionID) ? sessionID : createHash("sha256").update(sessionID).digest("hex"))
  }

  private journalPath(sessionID: string): string {
    return join(this.folder(sessionID), "journal.jsonl")
  }

  private contentPath(sessionID: string, sha: string): string {
    return join(this.folder(sessionID), sha)
  }

  /** Read again whenever the file isn't the one we left: another process may have had the session in between */
  private load(sessionID: string): Journal {
    const file = this.journalPath(sessionID), size = sizeOf(file)
    const cached = this.journals.get(sessionID)
    if (cached && cached.size === size) return cached
    const entries = size === 0 ? [] : readFileSync(file, "utf8").split("\n").flatMap(parseEntry)
    const known = new Map(entries.flatMap((one) => (one.kind === "keep" ? [[one.path, printOf(one.was)] as const] : one.kind === "wrote" ? [[one.path, one.now] as const] : [])))
    const journal: Journal = { entries, size, known }
    this.journals.set(sessionID, journal)
    return journal
  }

  private append(sessionID: string, journal: Journal, entries: Entry[]): void {
    if (entries.length === 0) return
    const text = entries.map((one) => JSON.stringify(one) + "\n").join("")
    this.ensureFolder(sessionID)
    appendFileSync(this.journalPath(sessionID), text, { mode: 0o600 })
    journal.entries.push(...entries)
    journal.size += Buffer.byteLength(text)
  }

  private ensureFolder(sessionID: string): void {
    if (this.options.dir === undefined) ensureDataDir()
    mkdirSync(this.folder(sessionID), { recursive: true, mode: 0o700 })
  }

  // ───────────────────────────────────────────── contents

  private look(path: string): Look {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) {
      const made = missingFolder(path)
      return { print: NOTHING, was: { type: "none", ...(made ? { made } : {}) } }
    }
    const print = `${stat.size}:${stat.mtimeMs}`
    if (!stat.isFile()) return { print, was: { type: "uncopied", why: "special", print } }
    if (stat.size > this.limits.fileBytes) return { print, was: { type: "uncopied", why: "large", print } }
    const bytes = readFileSync(path), sha = createHash("sha256").update(bytes).digest("hex")
    return { print: sha, was: { type: "file", sha, mode: stat.mode & 0o7777 }, bytes }
  }

  private storeContent(sessionID: string, sha: string, bytes: Buffer): void {
    const path = this.contentPath(sessionID, sha)
    if (existsSync(path)) return
    this.ensureFolder(sessionID)
    writeFileSync(`${path}.tmp`, bytes, { mode: 0o600 })
    renameSync(`${path}.tmp`, path)
  }

  /** Over the session's limit: the oldest contents go, unless a newer entry needs the same */
  private trim(sessionID: string, journal: Journal): void {
    const last = new Map<string, number>()
    for (const [index, one] of journal.entries.entries()) if (one.kind === "keep" && one.was.type === "file") last.set(one.was.sha, index)
    const contents = [...last].toSorted((a, b) => b[1] - a[1])
    let total = 0
    for (const [sha] of contents) {
      const path = this.contentPath(sessionID, sha)
      total += sizeOf(path)
      if (total > this.limits.sessionBytes) rmSync(path, { force: true })
    }
  }
}

/** The file a write to this path really lands in. A link to a file that isn't there yet is followed too */
function targetOf(path: string): string {
  let at = canonicalPath(resolve(path))
  for (let hops = 0; hops < 40 && lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink(); hops++) {
    at = canonicalPath(resolve(dirname(at), readlinkSync(at)))
  }
  return at
}

function printOf(was: Was): string {
  return was.type === "file" ? was.sha : was.type === "none" ? NOTHING : was.print
}

function missingFolder(path: string): string | undefined {
  let missing: string | undefined
  for (let at = dirname(path); !existsSync(at) && at !== dirname(at); at = dirname(at)) missing = at
  return missing
}

/** From `folder` up to and including `last`, as long as nothing else is in there */
function removeEmpty(folder: string, last: string): void {
  for (let at = folder; at.length >= last.length; at = dirname(at)) {
    try { rmdirSync(at) } catch { return }
  }
}

function sizeOf(path: string): number {
  return statSync(path, { throwIfNoEntry: false })?.size ?? 0
}

function parseEntry(line: string): Entry[] {
  try {
    const one = JSON.parse(line) as Entry
    return typeof one?.path === "string" && ["keep", "wrote", "foreign"].includes(one.kind) ? [one] : []
  } catch {
    // The last line of a process that was killed while writing it
    return []
  }
}
