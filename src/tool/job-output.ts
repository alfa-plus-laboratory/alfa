/**
 * The output of something in the background, a process or a subagent, and those who wait for it.
 *
 * The model and the user each read with a cursor of their own, so that looking at a job in
 * the terminal doesn't take its output away from the model.
 */
import type { JobReader } from "./background.ts"

const MAX_KEEP_CHARS = 200_000

export interface JobOutput {
  status: "queued" | "running" | "exited"
  /** All output so far, up to the cap */
  seen: string
  /** How much of it the model has had, and the user */
  cursor: number
  userCursor: number
  /** Woken by new output and by the end */
  waiters: Array<() => void>
  /**
   * Woken by the end alone. In one list with the others, a single line of output would wake
   * whoever has to tell "died on the spot" from "up and running".
   */
  exitWaiters: Array<() => void>
}

export function appendOutput(job: JobOutput, text: string): void {
  job.seen += text
  const over = job.seen.length - MAX_KEEP_CHARS
  if (over > 0) {
    job.seen = job.seen.slice(over)
    // The cursors move along, or what was cut would count as read
    job.cursor = Math.max(0, job.cursor - over)
    job.userCursor = Math.max(0, job.userCursor - over)
  }
  wake(job)
}

export function cursor(job: JobOutput, reader: JobReader): number {
  return reader === "user" ? job.userCursor : job.cursor
}

/** What this reader hasn't had yet */
export function drain(job: JobOutput, reader: JobReader = "model"): string {
  const out = job.seen.slice(cursor(job, reader))
  if (reader === "user") job.userCursor = job.seen.length
  else job.cursor = job.seen.length
  return out
}

export function wake(job: JobOutput): void {
  for (const resolve of job.waiters.splice(0)) resolve()
  if (job.status === "exited") for (const resolve of job.exitWaiters.splice(0)) resolve()
}

/** @returns true = new output or the end, false = the time is up */
export function waitForChange(job: JobOutput, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms)
    timer.unref?.()
    job.waiters.push(() => { clearTimeout(timer); resolve(true) })
  })
}

export function exited(job: JobOutput): Promise<void> {
  if (job.status === "exited") return Promise.resolve()
  return new Promise((resolve) => job.exitWaiters.push(resolve))
}
