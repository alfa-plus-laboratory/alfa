/**
 * Session persistence. Raw SQL on bun:sqlite, no ORM.
 *
 * Why storage from the very first version (rather than an in-memory array):
 * the main loop's correctness depends on the constraint "re-read the full history from
 * storage every turn" — only then do compaction, interrupt cleanup and external rewrites
 * of history take effect immediately, and only then is the loop itself idempotent and
 * recoverable. An in-memory array would run too, but that amounts to turning "storage is
 * the single source of truth" into "memory is the source of truth", and adding
 * persistence later would mean rewriting the loop.
 *
 * ⚠ Timing convention: every write must complete within the same tick; the main loop
 *   only reads at turn boundaries.
 *
 *   This assumption was originally annotated "will break once concurrent tool calls or
 *   background jobs are added". Background jobs now really exist (subagents, see
 *   agent/subagent.ts): they write to the same database **at the same time** as the main
 *   loop. Explicit transactions are still unnecessary, because each session has only one
 *   writer — a subagent writes its own session, the main loop writes the user's, and the
 *   two are kept apart by session_id. SQLite itself (WAL + busy_timeout) takes care of
 *   serializing concurrent writes.
 *
 *   What really needs care is **two writers on the same session**. Two exist now, both
 *   appending a user message while that session's loop runs: the user typing mid-turn
 *   (steer in host/session-turn.ts) and the main agent messaging a working subagent
 *   (SubagentJobs.message). Both hold because the loop only reads at step boundaries and
 *   an append is one message written in one tick; anything that edits or reorders
 *   another writer's messages would need this worked out again.
 */
import { Database } from "bun:sqlite"

import { closeSync, openSync } from "node:fs"
import { join } from "node:path"
import { dataDir, ensureDataDir, ownerOnly } from "../util/xdg.ts"
import { newMessageID, newPartID } from "./id.ts"
import { MessageSchema, PartSchema, type Message, type MessageWithParts, type Part, type ToolPart } from "./schema.ts"

const DDL = `
CREATE TABLE IF NOT EXISTS session (
  id            TEXT PRIMARY KEY,
  title         TEXT    NOT NULL DEFAULT '',
  directory     TEXT    NOT NULL,
  time_created  INTEGER NOT NULL,
  time_updated  INTEGER NOT NULL,
  -- Parent session of subagent runs (see agent/subagent.ts). They are still stored in
  -- full (the main loop re-reads history from here every turn), but they **don't count
  -- as "sessions you can resume"**: the user wants to pick up their own session, not a
  -- small job sent out ten minutes ago to count three files. So listing filters on this
  parent_id     TEXT,
  -- Where the title is from: 'ai', 'custom' (somebody chose it), '' = the first message
  title_source  TEXT NOT NULL DEFAULT '',
  -- 'host' = a program ran it over stdin and stdout, '' = the terminal
  origin        TEXT NOT NULL DEFAULT ''
) STRICT;

CREATE INDEX IF NOT EXISTS session_updated_idx ON session(time_updated DESC);

CREATE TABLE IF NOT EXISTS message (
  id             TEXT PRIMARY KEY,
  session_id     TEXT    NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  role           TEXT    NOT NULL CHECK (role IN ('user','assistant')),
  parent_id      TEXT,
  finish         TEXT,
  time_created   INTEGER NOT NULL,
  time_completed INTEGER,
  data           TEXT    NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS message_session_idx ON message(session_id, time_created, id);

CREATE TABLE IF NOT EXISTS part (
  id           TEXT    PRIMARY KEY,
  message_id   TEXT    NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  session_id   TEXT    NOT NULL,
  type         TEXT    NOT NULL,
  tool_call_id TEXT,
  tool_name    TEXT,
  tool_status  TEXT,
  time_created INTEGER NOT NULL,
  data         TEXT    NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS part_message_idx ON part(message_id, time_created, id);
CREATE INDEX IF NOT EXISTS part_session_idx ON part(session_id);
CREATE UNIQUE INDEX IF NOT EXISTS part_toolcall_idx
  ON part(message_id, tool_call_id) WHERE tool_call_id IS NOT NULL;

-- Sessions open right now in some alfa process on this machine, for messaging between
-- them (tool/message.ts). One row per process: switching session (/clear, /resume)
-- replaces it. A row whose heartbeat stopped is a process that died without cleaning up
CREATE TABLE IF NOT EXISTS presence (
  pid           INTEGER PRIMARY KEY,
  session_id    TEXT    NOT NULL,
  directory     TEXT    NOT NULL,
  time_seen     INTEGER NOT NULL,
  -- 0 = it has the session open but reads no mail (a -p run): not in peers(), still in claim()
  reachable     INTEGER NOT NULL DEFAULT 1
) STRICT;

-- Messages from one session to another, waiting to be picked up. A row is deleted as it
-- is delivered, so this table only ever holds what nobody has read yet
CREATE TABLE IF NOT EXISTS mailbox (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  to_session     TEXT    NOT NULL,
  from_session   TEXT    NOT NULL,
  from_directory TEXT    NOT NULL,
  text           TEXT    NOT NULL,
  time_created   INTEGER NOT NULL,
  -- The permission mode it was sent in. Empty = by a version that didn't say
  from_mode      TEXT    NOT NULL DEFAULT ''
) STRICT;

CREATE INDEX IF NOT EXISTS mailbox_to_idx ON mailbox(to_session, id);
`

/**
 * The public face of a session. The picker and `--continue` only look at these fields and
 * never touch the messages themselves.
 */
export interface SessionInfo {
  id: string
  title: string
  /** The working directory at the time */
  directory: string
  timeCreated: number
  timeUpdated: number
  /** Message count. Answers "how long did this session go on" */
  messages: number
  /** The user's first message. How the session is recognized */
  preview: string
}

export interface SessionRow {
  id: string
  parentID: string | null
  title: string
  titleSource: "" | "ai" | "custom"
  origin: "" | "host"
  directory: string
  timeCreated: number
  timeUpdated: number
}

export interface UsageRow {
  row: number
  sessionID: string
  at: number
  /** The stored step-finish part */
  data: string
  providerID: string
  modelID: string
}

/**
 * What one cleanup would remove. **Only a list** — whoever computes it does not delete;
 * see staleHistory().
 *
 * Split into two counts, "conversations" and "subagent sessions", because to the user
 * they are not the same kind of thing at all: the former are ones they chatted in
 * themselves, the latter grew by themselves in the background after the user pressed
 * Enter once. Merge them into one number, "47 sessions to delete", and someone who has
 * only chatted ten times will think the program miscounted.
 */
export interface HistorySweep {
  /** Every session id to delete (conversations + the subagent sessions they dispatched) */
  ids: string[]
  /** How many of them the user opened themselves */
  sessions: number
  /** How many of them are subagent sessions */
  agents: number
  messages: number
  /**
   * Which directories are involved, with a session count each. Sorted by count, descending
   * — the first thing someone cleaning up looks for is "which project is taking it up"
   */
  directories: Array<{ directory: string; sessions: number }>
  /** When the oldest/newest one was last active. Absent for an empty list */
  oldest?: number
  newest?: number
}

/** A session open in some alfa process right now. See the presence table */
export interface Peer {
  sessionID: string
  pid: number
  directory: string
  title: string
  timeSeen: number
}

/** A message from another session, taken out of the mailbox */
export interface Mail {
  from: string
  fromDirectory: string
  /** The permission mode it was sent in, "" if the sender didn't say */
  fromMode: string
  text: string
  timeCreated: number
}

/** How long a heartbeat counts as alive. A process sends one every 5 s */
export const PRESENCE_FRESH_MS = 20_000

interface PresenceRow { pid: number; session_id: string; directory: string; time_seen: number; reachable: number; title: string }

const toPeer = (row: PresenceRow): Peer =>
  ({ sessionID: row.session_id, pid: row.pid, directory: row.directory, title: row.title, timeSeen: row.time_seen })

/**
 * Is this pid a running process. EPERM means it exists but belongs to someone else, which
 * still counts: the presence row says it is an alfa of this user.
 */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Retries of the setup when another process holds the fresh database. See the constructor */
const SETUP_ATTEMPTS = 50

function isBusy(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || /database is locked/i.test(String((error as Error)?.message ?? ""))
}

export class Store {
  private db: Database
  /**
   * Where the database file is. After cleanup we report "how much was freed" — which can
   * only come from stat-ing this file
   */
  readonly file: string

  constructor(path?: string) {
    const file = path ?? defaultDbPath()
    this.file = file
    if (path === undefined) ensureDataDir()
    if (file !== ":memory:") {
      // Created here, not by SQLite, which would make it readable for everybody. The -wal
      // and -shm files take over the mode of the database; older installs have all three
      closeSync(openSync(file, "a", 0o600))
      for (const each of [file, `${file}-wal`, `${file}-shm`]) ownerOnly(each)
    }
    this.db = new Database(file, { create: true, strict: true })
    // ⚠ busy_timeout first. Switching to WAL takes a lock; set after it, two alfa
    //   processes opening the database at the same moment (two terminals started
    //   together, or both polling the mailbox, see tool/message.ts) made the second one
    //   fail with "database is locked" instead of waiting its turn
    this.db.exec("PRAGMA busy_timeout = 5000")
    // ★ busy_timeout alone was not enough. Two processes setting up a *fresh* database
    //   both take a read lock and then want to write (the WAL switch, the DDL); SQLite
    //   sees that neither can wait for the other and returns SQLITE_BUSY at once, without
    //   calling the busy handler. It showed up as an occasional macOS CI failure of the
    //   two-process test. The setup is idempotent, so the loser just tries again.
    for (let attempt = 1; ; attempt++) {
      try {
        this.db.exec("PRAGMA journal_mode = WAL")
        this.db.exec("PRAGMA synchronous = NORMAL")
        this.db.exec("PRAGMA foreign_keys = ON")
        this.db.exec(DDL)
        // Two processes may find the same column missing; only one of them can add it
        this.db.transaction(() => this.migrate()).immediate()
        break
      } catch (error) {
        if (attempt >= SETUP_ATTEMPTS || !isBusy(error)) throw error
        Bun.sleepSync(5 + Math.floor(Math.random() * 20))
      }
    }
  }

  /**
   * Add columns.
   *
   * `CREATE TABLE IF NOT EXISTS` does nothing to a table that **already exists** — an old
   * database does not grow a column just because the DDL gained one. So every added
   * column needs a matching ALTER here, decided by "skip if it can be found", not by
   * swallowing exceptions with try/catch: swallow them and a real disk error is also taken
   * as "this column already exists", only to blow up on the first read.
   */
  private migrate(): void {
    // Legacy summary columns remain inert: removing a display feature must not rewrite history.
    const columns = this.db.query(`PRAGMA table_info(session)`).all() as Array<{ name: string }>

    // Every session in an old database was opened by the user, so a default of NULL is
    // exactly right: an all-NULL column means the "continue" list loses not one entry
    if (!columns.some((column) => column.name === "parent_id")) {
      this.db.exec(`ALTER TABLE session ADD COLUMN parent_id TEXT`)
    }
    for (const name of ["title_source", "origin"]) {
      if (!columns.some((column) => column.name === name)) this.db.exec(`ALTER TABLE session ADD COLUMN ${name} TEXT NOT NULL DEFAULT ''`)
    }
    const presence = this.db.query(`PRAGMA table_info(presence)`).all() as Array<{ name: string }>
    if (!presence.some((column) => column.name === "reachable")) {
      this.db.exec(`ALTER TABLE presence ADD COLUMN reachable INTEGER NOT NULL DEFAULT 1`)
    }
    const mailbox = this.db.query(`PRAGMA table_info(mailbox)`).all() as Array<{ name: string }>
    if (!mailbox.some((column) => column.name === "from_mode")) this.db.exec(`ALTER TABLE mailbox ADD COLUMN from_mode TEXT NOT NULL DEFAULT ''`)
  }

  close(): void {
    this.db.close()
  }

  /** Several writes that mean something only together: all of them, or none if the process dies */
  transaction<T>(write: () => T): T {
    return this.db.transaction(write)()
  }

  // ───────────────────────────────────────────── session

  /**
   * @param parentID set = this is a subagent's session and stays out of the "continue"
   *   list. See agent/subagent.ts
   */
  createSession(id: string, directory: string, parentID?: string): void {
    const now = Date.now()
    this.db
      .query(
        `INSERT INTO session (id, title, directory, time_created, time_updated, parent_id)
         VALUES ($id, '', $directory, $now, $now, $parentID)
         ON CONFLICT(id) DO UPDATE SET time_updated = $now`,
      )
      .run({ id, directory, now, parentID: parentID ?? null })
  }

  /** Reserving the fallback also records that the one title attempt has been made. */
  claimTitle(id: string, fallback: string): boolean {
    return this.db.query("UPDATE session SET title = $fallback WHERE id = $id AND title = ''").run({ id, fallback }).changes === 1
  }

  finishTitle(id: string, fallback: string, title: string): void {
    this.db.query("UPDATE session SET title = $title, title_source = 'ai' WHERE id = $id AND title = $fallback AND title_source = ''").run({ id, fallback, title })
  }

  /** A title somebody chose. The model's own never replaces it */
  renameSession(id: string, title: string): void {
    this.db.query("UPDATE session SET title = $title, title_source = 'custom' WHERE id = $id").run({ id, title })
  }

  markHosted(id: string): void {
    this.db.query("UPDATE session SET origin = 'host' WHERE id = $id").run({ id })
  }

  touchSession(id: string): void {
    this.db.query(`UPDATE session SET time_updated = $now WHERE id = $id`).run({ id, now: Date.now() })
  }

  /**
   * Sessions that can be continued, newest first.
   *
   * ── Why filter by directory ──
   * A session grows around one directory: its history is full of that repo's paths,
   * diffs, commands. Continue a session from elsewhere here and the context the model sees
   * does not match the files it can now touch, while the out-of-bounds guard blocks by the
   * current cwd — so it starts "reading a file that clearly exists and saying it can't be
   * found".
   *
   * ── Why an inner JOIN on message ──
   * The row is written with the first message now, but older versions wrote one at every
   * startup, so a database can hold a pile of "opened but never said a word" empty shells.
   * List them and the picker's first screen is all empty rows. A session with no message
   * has nothing to join against, so it never makes it into the result.
   */
  listSessions(options: { directory?: string; limit?: number } = {}): SessionInfo[] {
    const rows = this.db
      .query(
        `SELECT s.id, s.title, s.directory, s.time_created, s.time_updated,
                COUNT(m.id) AS messages
         FROM session s
         JOIN message m ON m.session_id = s.id
         WHERE s.parent_id IS NULL
         ${options.directory === undefined ? "" : "AND s.directory = $directory"}
         GROUP BY s.id
         ORDER BY s.time_updated DESC
         LIMIT $limit`,
      )
      .all({
        ...(options.directory === undefined ? {} : { directory: options.directory }),
        limit: options.limit ?? 50,
      }) as Array<{
      id: string
      title: string
      directory: string
      time_created: number
      time_updated: number
      messages: number
    }>

    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      directory: row.directory,
      timeCreated: row.time_created,
      timeUpdated: row.time_updated,
      messages: row.messages,
      preview: this.firstUserText(row.id),
    }))
  }

  // ───────────────────────────────────────────── cleanup

  /**
   * History older than before, **computed, not deleted**. Deleting is deleteSessions().
   *
   * ── Why computing and deleting are separate ──
   * Deleting a conversation is irreversible, and the only chance for someone to notice
   * "wait, there's something in there I still want" before pressing the button is to write
   * out what will be deleted and show it to them first (same reason as `/reset`). A y/N
   * prompt does not give that chance — it does not say what is being deleted.
   *
   * ── Three rules for what is spared ──
   * 1. Whatever is in `keep` stays. The session currently open must never be deleted
   *    however old it is — a user resumes a session from three weeks ago, then cleans up,
   *    and what gets cleaned is the very ground under their feet.
   * 2. **Subagents dispatched by the current session stay with it**. They may still be
   *    running, and their sessions are exactly the history the loop re-reads every turn —
   *    deleting them pulls the memory out from under an agent that is still working.
   * 3. Subagent sessions **go with their parent** and are not judged by their own age:
   *    work dispatched from an old conversation is unreachable even if kept (it is not in
   *    `/resume`; see parentID in createSession). Conversely, while the parent is still
   *    there they are always kept — the main loop re-reading that session would run into
   *    references pointing at nothing.
   *
   * ⚠ Those whose parent is already gone (orphans left behind by older versions) are
   *   judged by their own age: they are unreachable, and "clean up history" exists for
   *   exactly this kind of thing.
   */
  staleHistory(before: number, keep: readonly string[] = []): HistorySweep {
    const rows = this.db.query(`SELECT id, parent_id, directory, time_updated FROM session`).all() as Array<{
      id: string
      parent_id: string | null
      directory: string
      time_updated: number
    }>

    const alive = new Set(rows.map((row) => row.id))
    const spared = new Set(keep)
    // Rule 2. A subagent cannot start subagents (see agent/subagent.ts), so there is only
    // one level and one pass is enough — if that boundary ever changes, this has to
    // become a transitive closure
    for (const row of rows) if (row.parent_id !== null && spared.has(row.parent_id)) spared.add(row.id)

    const doomed = new Set<string>()
    for (const row of rows) {
      if (spared.has(row.id)) continue
      // Has a parent that is still there: not judged in this pass — it follows its
      // parent below
      if (row.parent_id !== null && alive.has(row.parent_id)) continue
      if (row.time_updated >= before) continue
      doomed.add(row.id)
    }
    // Rule 3: once the parent is on the list, its children follow
    for (const row of rows) {
      if (spared.has(row.id) || row.parent_id === null) continue
      if (doomed.has(row.parent_id)) doomed.add(row.id)
    }

    const counts = new Map(
      (
        this.db.query(`SELECT session_id, COUNT(*) AS n FROM message GROUP BY session_id`).all() as Array<{
          session_id: string
          n: number
        }>
      ).map((row) => [row.session_id, row.n] as const),
    )

    const byDirectory = new Map<string, number>()
    let sessions = 0
    let agents = 0
    let messages = 0
    let oldest: number | undefined
    let newest: number | undefined
    for (const row of rows) {
      if (!doomed.has(row.id)) continue
      messages += counts.get(row.id) ?? 0
      if (row.parent_id !== null) {
        agents++
        continue
      }
      sessions++
      byDirectory.set(row.directory, (byDirectory.get(row.directory) ?? 0) + 1)
      if (oldest === undefined || row.time_updated < oldest) oldest = row.time_updated
      if (newest === undefined || row.time_updated > newest) newest = row.time_updated
    }

    return {
      ids: [...doomed],
      sessions,
      agents,
      messages,
      directories: [...byDirectory]
        .map(([directory, count]) => ({ directory, sessions: count }))
        .toSorted((a, b) => b.sessions - a.sessions || a.directory.localeCompare(b.directory)),
      ...(oldest !== undefined ? { oldest } : {}),
      ...(newest !== undefined ? { newest } : {}),
    }
  }

  /**
   * Delete these sessions by id, together with their messages and parts. Returns how many
   * rows were actually deleted.
   *
   * Messages and parts are carried off by **foreign-key cascade** (see the two ON DELETE
   * CASCADE in the DDL, and `PRAGMA foreign_keys = ON` in the constructor) — with three
   * hand-written DELETEs, the day a fourth table is added one gets missed, and the missed
   * one raises no error; it just slowly grows.
   *
   * The whole batch runs in **one transaction**: if it crashes midway, a conversation
   * should not be left with half its messages — such half-history is much worse than
   * deleting the whole session, since it still gets read into the model.
   */
  deleteSessions(ids: readonly string[]): number {
    if (ids.length === 0) return 0
    let deleted = 0
    this.db.transaction(() => {
      // SQLite caps the number of variables (999 by default), so feed them in batches
      for (let at = 0; at < ids.length; at += 400) {
        const batch = ids.slice(at, at + 400)
        const holes = batch.map((_, index) => `$id${index}`).join(", ")
        const params = Object.fromEntries(batch.map((id, index) => [`id${index}`, id]))
        // ★ Count first, then delete — **run().changes won't do**: the messages and parts
        //   carried off by the cascade are counted in changes too, and reporting from it
        //   turns into "deleted 1350 sessions" — when the database only holds 450
        const rows = this.db.query(`SELECT COUNT(*) AS n FROM session WHERE id IN (${holes})`).all(params) as Array<{
          n: number
        }>
        deleted += rows[0]?.n ?? 0
        this.db.query(`DELETE FROM session WHERE id IN (${holes})`).run(params)
      }
    })()
    return deleted
  }

  /**
   * Give the holes left by deletion back to the file system.
   *
   * Without this, the database file **does not shrink by a single byte** — SQLite just
   * marks those pages reusable. And someone cleaning up history most likely came precisely
   * because of "why is it so big"; a file still at 40MB after deleting makes them feel the
   * command did nothing at all.
   *
   * @returns the reason it failed. When another alfa instance is writing, the exclusive
   *   lock can't be taken, and that is not an error — the data is already deleted; the file
   *   just couldn't be shrunk this time, maybe next time
   */
  vacuum(): string | undefined {
    try {
      this.db.exec("VACUUM")
      // ★ The WAL has to be truncated too. The database runs in WAL mode (see the
      //   constructor), and the few hundred KB just deleted most likely still sit in
      //   sessions.db-wal at this point — VACUUM alone and `du` doesn't budge, while the
      //   user came precisely because of "why is it so big"
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
      return undefined
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }

  // ─────────────────────────────────────────────── For host programs (host/ops.ts)

  /** Every session, subagents' included, without reading any message */
  sessionRows(): SessionRow[] {
    return this.db.query(
      `SELECT id, parent_id AS parentID, title, title_source AS titleSource, origin, directory, time_created AS timeCreated, time_updated AS timeUpdated
       FROM session ORDER BY time_updated DESC`,
    ).all() as SessionRow[]
  }

  /** Oldest first */
  messageIDs(sessionID: string): string[] {
    return (this.db.query(`SELECT id FROM message WHERE session_id = $sessionID ORDER BY time_created ASC, id ASC`).all({ sessionID }) as Array<{ id: string }>).map((row) => row.id)
  }

  /** Subagents' sessions, in the order they were sent out */
  childSessions(sessionID: string): string[] {
    return (this.db.query(`SELECT id FROM session WHERE parent_id = $sessionID ORDER BY time_created ASC, rowid ASC`).all({ sessionID }) as Array<{ id: string }>).map((row) => row.id)
  }

  /** The calls of some tools, oldest first */
  toolParts(sessionID: string, tools: readonly string[]): ToolPart[] {
    const rows = this.db.query(
      `SELECT data FROM part WHERE session_id = $sessionID AND type = 'tool' AND tool_name IN (${tools.map((_, at) => `$tool${at}`).join(", ")}) ORDER BY time_created ASC, id ASC`,
    ).all({ sessionID, ...Object.fromEntries(tools.map((tool, at) => [`tool${at}`, tool])) }) as Array<{ data: string }>
    return rows.map((row) => PartSchema.parse(JSON.parse(row.data)) as ToolPart)
  }

  /** What the user typed first and last, and how much is stored */
  sessionDigest(sessionID: string): { messages: number; first: string; last: string; bytes: number } {
    const typed = (order: "ASC" | "DESC"): string => {
      const row = this.db.query(
        `SELECT json_extract(p.data, '$.text') AS text FROM part p JOIN message m ON m.id = p.message_id
         WHERE p.session_id = $sessionID AND m.role = 'user' AND p.type = 'text'
           AND COALESCE(json_extract(p.data, '$.synthetic'), 0) = 0 AND json_extract(p.data, '$.text') <> ''
         ORDER BY m.time_created ${order}, m.id ${order}, p.id ASC LIMIT 1`,
      ).get({ sessionID }) as { text: string } | null
      return row?.text ?? ""
    }
    const { messages } = this.db.query(`SELECT COUNT(*) AS messages FROM message WHERE session_id = $sessionID`).get({ sessionID }) as { messages: number }
    const { bytes } = this.db.query(`SELECT COALESCE(SUM(octet_length(data)), 0) AS bytes FROM part WHERE session_id = $sessionID`).get({ sessionID }) as { bytes: number }
    return { messages, first: typed("ASC"), last: typed("DESC"), bytes }
  }

  /** What every finished request reported, oldest first, from requests after a row id */
  usageRows(after: number, limit: number): UsageRow[] {
    return this.db.query(
      `SELECT p.rowid AS row, p.session_id AS sessionID, p.time_created AS at, p.data AS data,
              json_extract(m.data, '$.providerID') AS providerID, json_extract(m.data, '$.modelID') AS modelID
       FROM part p JOIN message m ON m.id = p.message_id
       WHERE p.type = 'step-finish' AND p.rowid > $after ORDER BY p.rowid ASC LIMIT $limit`,
    ).all({ after, limit }) as UsageRow[]
  }

  /** The most recently active session in a directory. That is what `--continue` resumes. */
  latestSession(directory: string): SessionInfo | undefined {
    return this.listSessions({ directory, limit: 1 })[0]
  }

  getSession(id: string): SessionInfo | undefined {
    return (
      this.db
        .query(
          `SELECT s.id, s.title, s.directory, s.time_created, s.time_updated,
                  (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) AS messages
           FROM session s WHERE s.id = $id`,
        )
        .all({ id }) as Array<{
        id: string
        title: string
        directory: string
        time_created: number
        time_updated: number
          messages: number
      }>
    ).map((row) => ({
      id: row.id,
      title: row.title,
      directory: row.directory,
      timeCreated: row.time_created,
      timeUpdated: row.time_updated,
      messages: row.messages,
      preview: this.firstUserText(row.id),
    }))[0]
  }

  /**
   * The user's first message. The picker relies on it to
   * recognize the session.
   *
   * The **first** message rather than the last: a session starts from that message, so it
   * best answers "which one is this". The last one is usually an uninformative reply like
   * "continue" or "ok".
   */
  private firstUserText(sessionID: string): string {
    const row = this.db
      .query(
        `SELECT p.data FROM part p
         JOIN message m ON m.id = p.message_id
         WHERE p.session_id = $sessionID AND m.role = 'user' AND p.type = 'text'
           AND COALESCE(json_extract(p.data, '$.synthetic'), 0) = 0
         ORDER BY m.time_created ASC, p.time_created ASC
         LIMIT 1`,
      )
      .get({ sessionID }) as { data: string } | null
    if (!row) return ""
    const part = PartSchema.parse(JSON.parse(row.data))
    return part.type === "text" ? part.text : ""
  }

  // ───────────────────────────────────────────── presence and mailbox

  /**
   * This process now has `sessionID` open. Called again as a heartbeat; see peers().
   *
   * ⚠ Keyed by pid, not session: a /clear swaps the session under the same process, and a
   *   row per session would leave the old one looking alive until its heartbeat aged out.
   */
  announce(pid: number, sessionID: string, directory: string, reachable = true): void {
    this.db
      .query(
        `INSERT INTO presence (pid, session_id, directory, time_seen, reachable) VALUES ($pid, $sessionID, $directory, $now, $reachable)
         ON CONFLICT(pid) DO UPDATE SET session_id = $sessionID, directory = $directory, time_seen = $now, reachable = $reachable`,
      )
      .run({ pid, sessionID, directory, now: Date.now(), reachable: reachable ? 1 : 0 })
  }

  /**
   * Take a session for this process. Returns the live process that already has it open, and
   * then nothing has changed.
   *
   * Two processes running turns on one session write into the same history, and each loop
   * answers the other's messages. Checked and taken in one transaction, or two of them
   * started together would both find it free.
   */
  claim(pid: number, sessionID: string, directory: string, options: { reachable?: boolean; alive?(pid: number): boolean } = {}): Peer | undefined {
    const alive = options.alive ?? processAlive
    return this.db.transaction(() => {
      const holder = this.present().find((row) => row.session_id === sessionID && row.pid !== pid && alive(row.pid))
      if (holder) return toPeer(holder)
      this.announce(pid, sessionID, directory, options.reachable ?? true)
      return undefined
    }).immediate()
  }

  withdraw(pid: number): void {
    this.db.query(`DELETE FROM presence WHERE pid = $pid`).run({ pid })
  }

  /** Sessions another process can write to: its heartbeat is fresh and it reads its mail */
  peers(freshMs = PRESENCE_FRESH_MS): Peer[] {
    return this.present(freshMs).filter((row) => row.reachable === 1).map(toPeer)
  }

  /** Rows older than `freshMs` are dead processes, deleted on the way */
  private present(freshMs = PRESENCE_FRESH_MS): PresenceRow[] {
    this.db.query(`DELETE FROM presence WHERE time_seen < $since`).run({ since: Date.now() - freshMs })
    return this.db
      .query(
        `SELECT p.pid, p.session_id, p.directory, p.time_seen, p.reachable, COALESCE(s.title, '') AS title
         FROM presence p LEFT JOIN session s ON s.id = p.session_id
         ORDER BY p.time_seen DESC`,
      )
      .all() as PresenceRow[]
  }

  post(mail: { to: string; from: string; fromDirectory: string; fromMode: string; text: string }): void {
    this.db
      .query(
        `INSERT INTO mailbox (to_session, from_session, from_directory, from_mode, text, time_created)
         VALUES ($to, $from, $fromDirectory, $fromMode, $text, $now)`,
      )
      .run({ ...mail, now: Date.now() })
  }

  /**
   * Everything waiting for `sessionID`, oldest first, removed as it is taken.
   *
   * ★ Read and delete in one transaction: two processes can have the same session open
   *   (a claim outlived by a suspended process), and each message must land in exactly one.
   */
  takeMail(sessionID: string): Mail[] {
    return this.db.transaction(() => {
      const rows = this.db
        .query(`SELECT id, from_session, from_directory, from_mode, text, time_created FROM mailbox WHERE to_session = $sessionID ORDER BY id`)
        .all({ sessionID }) as Array<{ id: number; from_session: string; from_directory: string; from_mode: string; text: string; time_created: number }>
      if (rows.length > 0) this.db.query(`DELETE FROM mailbox WHERE to_session = $sessionID AND id <= $last`).run({ sessionID, last: rows.at(-1)!.id })
      return rows.map((row) => ({ from: row.from_session, fromDirectory: row.from_directory, fromMode: row.from_mode, text: row.text, timeCreated: row.time_created }))
    })()
  }

  // ───────────────────────────────────────────── message

  upsertMessage(message: Message): void {
    const { id, sessionID, role, timeCreated } = message
    this.db
      .query(
        `INSERT INTO message (id, session_id, role, parent_id, finish, time_created, time_completed, data)
         VALUES ($id, $sessionID, $role, $parentID, $finish, $timeCreated, $timeCompleted, $data)
         ON CONFLICT(id) DO UPDATE SET
           parent_id      = excluded.parent_id,
           finish         = excluded.finish,
           time_completed = excluded.time_completed,
           data           = excluded.data`,
      )
      .run({
        id,
        sessionID,
        role,
        parentID: message.role === "assistant" ? message.parentID : null,
        finish: message.role === "assistant" ? (message.finish ?? null) : null,
        timeCreated,
        timeCompleted: message.role === "assistant" ? (message.timeCompleted ?? null) : null,
        data: JSON.stringify(message),
      })
  }

  /** With its parts. For a reply that was given up and is asked for again */
  deleteMessage(id: string): void {
    this.db.query(`DELETE FROM message WHERE id = $id`).run({ id })
  }

  getMessage(id: string): Message | undefined {
    const row = this.db.query(`SELECT data FROM message WHERE id = $id`).get({ id }) as { data: string } | null
    return row ? MessageSchema.parse(JSON.parse(row.data)) : undefined
  }

  // ───────────────────────────────────────────── part

  upsertPart(part: Part): void {
    const toolCallID = part.type === "tool" ? part.callID : null
    const toolName = part.type === "tool" ? part.tool : null
    const toolStatus = part.type === "tool" ? part.state.status : null
    this.db
      .query(
        `INSERT INTO part (id, message_id, session_id, type, tool_call_id, tool_name, tool_status, time_created, data)
         VALUES ($id, $messageID, $sessionID, $type, $toolCallID, $toolName, $toolStatus, $timeCreated, $data)
         ON CONFLICT(id) DO UPDATE SET
           tool_name   = excluded.tool_name,
           tool_status = excluded.tool_status,
           data        = excluded.data`,
      )
      .run({
        id: part.id,
        messageID: part.messageID,
        sessionID: part.sessionID,
        type: part.type,
        toolCallID,
        toolName,
        toolStatus,
        timeCreated: part.timeCreated,
        data: JSON.stringify(part),
      })
  }

  /**
   * Find an existing tool part by callID — given the order streaming events arrive in,
   * a partID is not guaranteed to be at hand.
   */
  findToolPart(messageID: string, callID: string): Part | undefined {
    const row = this.db
      .query(`SELECT data FROM part WHERE message_id = $messageID AND tool_call_id = $callID`)
      .get({ messageID, callID }) as { data: string } | null
    return row ? PartSchema.parse(JSON.parse(row.data)) : undefined
  }

  listParts(messageID: string): Part[] {
    const rows = this.db
      .query(`SELECT data FROM part WHERE message_id = $messageID ORDER BY time_created ASC, id ASC`)
      .all({ messageID }) as Array<{ data: string }>
    return rows.map((r) => PartSchema.parse(JSON.parse(r.data)))
  }

  /**
   * Delete all parts of a message. Called before a retry, so half-written parts and resent
   * parts don't pile up on top of each other.
   */
  clearParts(messageID: string): void {
    this.db.query(`DELETE FROM part WHERE message_id = $messageID`).run({ messageID })
  }

  // ───────────────────────────────────────────── history

  /** The full history, ascending by (time_created, id) */
  listAll(sessionID: string): MessageWithParts[] {
    return this.listSince(sessionID, 0)
  }

  /** Whether the user, or whoever dispatched it, has spoken in this session yet */
  hasUserMessage(sessionID: string): boolean {
    return this.db.query(`SELECT 1 FROM message WHERE session_id = $sessionID AND role = 'user' LIMIT 1`).get({ sessionID }) !== null
  }

  /**
   * The end of the history the main loop needs every step: whatever still reaches the model
   * (liveHistory in agent/to-model-messages.ts), back to the last message somebody typed, or
   * sent with nothing but an image in it.
   *
   * ★ That second bound isn't about the model. "Is this turn answered" and "which files did
   *   this turn change" (agent/loop.ts) both walk back to the typed message, which a
   *   compaction in the middle of a turn leaves far behind the compaction point. A synthetic
   *   one isn't enough: a subagent's report would hide the edits made before it.
   */
  listLive(sessionID: string): MessageWithParts[] {
    const mark = this.db
      .query(
        `SELECT m.time_created AS at, p.data FROM part p JOIN message m ON m.id = p.message_id
         WHERE p.session_id = $sessionID AND p.type = 'compact'
         ORDER BY m.time_created DESC, m.id DESC LIMIT 1`,
      )
      .get({ sessionID }) as { at: number; data: string } | null
    if (!mark) return this.listAll(sessionID)
    const keptFrom = (JSON.parse(mark.data) as { keptFrom?: string }).keptFrom
    const kept = keptFrom === undefined ? undefined : this.timeOf(keptFrom)
    const typed = this.db
      .query(
        `SELECT m.time_created AS at FROM message m
         WHERE m.session_id = $sessionID AND m.role = 'user' AND EXISTS (
           SELECT 1 FROM part p WHERE p.message_id = m.id AND (p.type = 'file' OR (p.type = 'text'
             AND COALESCE(json_extract(p.data, '$.synthetic'), 0) = 0 AND json_extract(p.data, '$.text') <> '')))
         ORDER BY m.time_created DESC, m.id DESC LIMIT 1`,
      )
      .get({ sessionID }) as { at: number } | null
    return this.listSince(sessionID, Math.min(mark.at, kept ?? mark.at, typed?.at ?? 0))
  }

  private timeOf(messageID: string): number | undefined {
    return (this.db.query(`SELECT time_created AS at FROM message WHERE id = $messageID`).get({ messageID }) as { at: number } | null)?.at
  }

  private listSince(sessionID: string, since: number): MessageWithParts[] {
    const messages = this.db
      .query(`SELECT data FROM message WHERE session_id = $sessionID AND time_created >= $since ORDER BY time_created ASC, id ASC`)
      .all({ sessionID, since }) as Array<{ data: string }>

    const parts = this.db
      .query(
        since > 0
          ? `SELECT p.message_id, p.data FROM message m JOIN part p ON p.message_id = m.id
             WHERE m.session_id = $sessionID AND m.time_created >= $since ORDER BY p.time_created ASC, p.id ASC`
          : `SELECT message_id, data FROM part WHERE session_id = $sessionID ORDER BY time_created ASC, id ASC`,
      )
      .all(since > 0 ? { sessionID, since } : { sessionID }) as Array<{ message_id: string; data: string }>

    const byMessage = new Map<string, Part[]>()
    for (const row of parts) {
      const list = byMessage.get(row.message_id)
      const parsed = PartSchema.parse(JSON.parse(row.data))
      if (list) list.push(parsed)
      else byMessage.set(row.message_id, [parsed])
    }

    return messages.map((row) => {
      const info = MessageSchema.parse(JSON.parse(row.data))
      return { info, parts: byMessage.get(info.id) ?? [] }
    })
  }

  // ───────────────────────────────────────────── fork and rewind

  /**
   * Copy a session into a new one. The copy sends the model exactly what the original does.
   *
   * Message and part ids are keys across the whole database, so the copy gets new ones, and
   * the two fields that point at a message (parentID, keptFrom) follow. Times are kept and
   * the ids are minted in order: order is (time_created, id).
   *
   * @param options.before copy only what came before this message
   * @returns how many messages were copied
   */
  fork(sourceID: string, targetID: string, options: { before?: string; directory?: string } = {}): number {
    return this.db.transaction(() => {
      const source = this.db.query(`SELECT title, directory FROM session WHERE id = $sourceID`).get({ sourceID }) as { title: string; directory: string } | null
      if (!source) throw new Error(`No session ${sourceID}`)
      if (this.db.query(`SELECT 1 FROM session WHERE id = $targetID`).get({ targetID })) throw new Error(`Session ${targetID} already exists`)
      const history = this.listAll(sourceID)
      const end = options.before === undefined ? history.length : history.findIndex((entry) => entry.info.id === options.before)
      if (end < 0) throw new Error(`No message ${options.before} in session ${sourceID}`)

      this.createSession(targetID, options.directory ?? source.directory)
      if (source.title) this.claimTitle(targetID, source.title)
      const copied = history.slice(0, end)
      const ids = new Map(copied.map((entry) => [entry.info.id, newMessageID()] as const))
      for (const { info, parts } of copied) {
        const id = ids.get(info.id)!
        this.upsertMessage(info.role === "assistant"
          ? { ...info, id, sessionID: targetID, parentID: ids.get(info.parentID) ?? info.parentID }
          : { ...info, id, sessionID: targetID })
        for (const part of parts) {
          const copy: Part = { ...part, id: newPartID(), sessionID: targetID, messageID: id }
          if (copy.type === "compact" && copy.keptFrom !== undefined) copy.keptFrom = ids.get(copy.keptFrom) ?? copy.keptFrom
          this.upsertPart(copy)
        }
      }
      return copied.length
    })()
  }

  /**
   * Take a session back to before this message: it and everything after it are deleted, for
   * good. A compaction point in that stretch goes too, and what it folded is live again.
   *
   * @returns how many messages were deleted
   */
  truncate(sessionID: string, fromMessageID: string): number {
    return this.db.transaction(() => {
      const history = this.db.query(`SELECT id FROM message WHERE session_id = $sessionID ORDER BY time_created ASC, id ASC`).all({ sessionID }) as Array<{ id: string }>
      const from = history.findIndex((row) => row.id === fromMessageID)
      if (from < 0) throw new Error(`No message ${fromMessageID} in session ${sessionID}`)
      const remove = this.db.query(`DELETE FROM message WHERE id = $id`)
      for (const { id } of history.slice(from)) remove.run({ id })
      this.touchSession(sessionID)
      return history.length - from
    })()
  }
}

function defaultDbPath(): string {
  return join(dataDir(), "sessions.db")
}
