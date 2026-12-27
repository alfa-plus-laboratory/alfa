/**
 * Undo for files: what `/rewind` and a host's rewind need from whoever keeps the copies.
 * The implementation is in checkpoint-store.ts.
 *
 * Only write, edit and apply_patch go through it. What a shell command changed can't be
 * known beforehand, so it isn't covered, and the user is told so.
 */

export interface Checkpoint {
  /** The user message the changes behind it answer. Rewinding to it undoes them and all later ones */
  messageID: string
  timeCreated: number
  /** Absolute paths, each once. For a file reached through a symlink, the file itself */
  files: string[]
}

export interface RewindResult {
  /** Paths put back or removed again; with dryRun, the ones that would be */
  filesChanged: string[]
  /** Those of filesChanged that didn't exist before, so they are removed */
  removed: string[]
  /** Paths left alone, with the reason in words for the user, e.g. changed since by someone else */
  skipped: Array<{
    path: string
    reason: string
    /** `force` would overwrite it. False = there is no copy, or it can't be written */
    forceable: boolean
  }>
}

export interface RewindOptions {
  dryRun?: boolean
  /** Overwrite files that something else has changed since, too. What it wrote is lost */
  force?: boolean
}

export interface Checkpoints {
  /**
   * Keep what the file holds now, before a tool changes it. A path that doesn't exist yet
   * is noted as such, so rewinding removes the file. Only the first call for a path and
   * message counts. Must not throw for a file it can't copy: an edit is worth more than
   * its undo.
   */
  keep(sessionID: string, messageID: string, path: string): Promise<void>
  /**
   * The tool has written the file. Whatever it holds from here on that isn't this was put
   * there by something else. Must not throw either.
   */
  wrote(sessionID: string, path: string): void
  /** Oldest first; messages that changed no file are left out */
  list(sessionID: string): Checkpoint[]
  /**
   * Undo what was changed for this message and every later one. The message needs no copies
   * of its own.
   */
  rewind(sessionID: string, messageID: string, options?: RewindOptions): Promise<RewindResult>
  /** Delete the copies of these sessions. Theirs is the content of the user's files */
  forget(sessionIDs: readonly string[]): void
}
