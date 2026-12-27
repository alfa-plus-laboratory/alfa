/**
 * Undo for files: what `/rewind` and a host's rewind need from whoever keeps the copies.
 *
 * Only write, edit and apply_patch go through it. What a shell command changed can't be
 * known beforehand, so it isn't covered, and the user is told so.
 */

export interface Checkpoint {
  /** The user message the changes behind it answer. Rewinding to it undoes them and all later ones */
  messageID: string
  timeCreated: number
  /** Absolute paths, each once */
  files: string[]
}

export interface RewindResult {
  /** Paths put back or removed again; with dryRun, the ones that would be */
  filesChanged: string[]
  /** Paths left alone, with the reason in words for the user, e.g. changed since by someone else */
  skipped: Array<{ path: string; reason: string }>
}

export interface Checkpoints {
  /**
   * Keep what the file holds now, before a tool changes it. A path that doesn't exist yet
   * is noted as such, so rewinding removes the file. Only the first call for a path and
   * message counts. Must not throw for a file it can't copy: an edit is worth more than
   * its undo.
   */
  keep(sessionID: string, messageID: string, path: string): Promise<void>
  /** Oldest first; messages that changed no file are left out */
  list(sessionID: string): Checkpoint[]
  rewind(sessionID: string, messageID: string, options?: { dryRun?: boolean }): Promise<RewindResult>
}
