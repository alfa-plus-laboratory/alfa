/**
 * Process-tree termination.
 *
 * ── Why proc.kill() alone won't do ──
 * `npm test` forks a whole pile of children, and `sleep 60 &` detaches outright. Kill only
 * the direct child and after Ctrl-C `pgrep` still shows a field of orphans, still eating
 * CPU, still writing files. So the child must be started `detached: true` in its **own
 * process group**, and kill uses a negative pid to take out the whole group.
 *
 * ── ★ Direct child exited ≠ process group empty ──
 * This is an escape route caught in real runs:
 *
 *   bash -c 'trap "" TERM; exec sleep 60' >/dev/null 2>&1 </dev/null & wait
 *
 * The outer shell doesn't trap, so it dies on SIGTERM; the grandchild traps TERM (and
 * SIG_IGN is **inherited across fork/exec**, so sleep is immune as well), and it also
 * redirects its stdio away so it no longer holds the parent's pipes — so ChildProcess's
 * 'close' fires immediately, the old implementation returned after 2ms declaring success,
 * and that sleep in the process group stayed alive the whole time.
 *
 * So once the direct child has exited we still have to **ask once more whether the process
 * group is there**, and if it is, escalate to SIGKILL. SIGKILL cannot be ignored; it is the
 * last line.
 *
 * The same holds when the direct child was gone before we came. `server & sleep 1` leaves a
 * shell that has exited and a server that has not. This function used to do nothing then,
 * and to say "stopped"; the model read "was killed", and the next start found the port taken.
 *
 * ── The degraded path must exist ──
 * In some containers / PID namespaces detached fails, and then `process.kill(-pid)` throws
 * ESRCH. Catch it and degrade to killing only the direct child — an incomplete kill beats
 * the whole tool crashing. This degraded path is covered by tests; it is not a
 * better-than-nothing try/catch.
 */
import { spawn, type ChildProcess } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { win32 } from "node:path"
import { plainEnv } from "../../env/whitelist.ts"

/**
 * Grace period from SIGTERM to SIGKILL.
 *
 * 300ms rather than the usual 3s. Not for the prompt: after Ctrl-C it comes back within
 * CANCEL_TIMEOUT_MS (200ms, agent/runner.ts) however long this takes — a kill still under
 * way carries on in the background, and drain() waits for it before the process exits.
 * But drain() gives up after 2s, and a 3s grace would outlast it: quit right after an
 * interrupt and a group that ignores SIGTERM is orphaned before SIGKILL is ever sent. A
 * well-behaved program has plenty of time to wrap up in 300ms after SIGTERM; one that
 * refuses to leave wasn't going to leave within 3s either.
 */
const SIGKILL_GRACE_MS = 300
/** Polling limits for confirming the process group is gone after SIGKILL. */
const REAP_POLL_MS = 20
const REAP_MAX_POLLS = 10

/**
 * The outcome of this termination. It **must exist** — see tool/job.ts:
 * this used to return void, so "stopped" was reported unconditionally, when all it
 * actually said was "our bookkeeping has been marked done". That is exactly what the user
 * ran into in real runs: `job kill` said Stopped, and the port was still taken.
 */
export interface KillOutcome {
  /** The direct child is really gone (or was gone to begin with) */
  stopped: boolean
  /** If the kill was incomplete, one sentence to follow up on. Absent on a clean kill */
  detail?: string
}

/**
 * @param options.left The caller saw processes of this group after its shell had exited, so
 *   the group is certainly still the one that was started. A group that is alive keeps its
 *   number from being given to another one.
 */
export async function killGroup(proc: ChildProcess, options: { left?: boolean } = {}): Promise<KillOutcome> {
  const pid = proc.pid
  if (pid === undefined) return { stopped: true }

  // Windows has no such thing as a process group, and a negative pid doesn't mean "the
  // whole group" — none of the sequence above (SIGTERM → wait → check the group is still
  // there → SIGKILL) holds over there. See killTree
  if (process.platform === "win32") return killTree(proc, pid)

  /**
   * Whether we have successfully signalled the **process group**.
   *
   * Only when this is true may we later send SIGKILL to -pid: it proves that a moment ago
   * -pid really was a process group we had permission to act on. Fire at -pid without that
   * evidence and, should detached not have taken effect and the number happen to collide
   * with someone else's process group, we kill unrelated processes.
   */
  let groupSignalled = false

  if (proc.exitCode === null && proc.signalCode === null) {
    groupSignalled = send(proc, pid, "SIGTERM")
    await raceExit(proc, SIGKILL_GRACE_MS)
  } else if ((options.left || holdsPipe(proc)) && groupAlive(pid)) {
    groupSignalled = send(proc, pid, "SIGTERM")
    for (let waited = 0; waited < SIGKILL_GRACE_MS && groupAlive(pid); waited += REAP_POLL_MS) await Bun.sleep(REAP_POLL_MS)
  }

  // detached didn't take effect (already degraded to killing only the direct child), or the
  // process was already gone when we came in — this is as far as we go.
  // ★ On the degraded path **we don't know whether the kill was complete**: only the direct
  //   child got the signal, and whatever it forked is out of reach. Say so plainly; don't
  //   report a "stopped" nobody can follow up on
  if (!groupSignalled) {
    return gone(proc)
      ? { stopped: true }
      : { stopped: false, detail: "only the direct child could be signalled (no process group here)" }
  }
  if (!groupAlive(pid)) return { stopped: true }

  // Something in the group is still alive. SIGKILL cannot be caught or ignored.
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    return gone(proc) ? { stopped: true } : { stopped: false, detail: "SIGKILL to the process group failed" }
  }

  if (proc.exitCode === null && proc.signalCode === null) {
    await raceExit(proc, SIGKILL_GRACE_MS)
  }
  // Confirm the group really is empty before returning — Runner's drain() relies on this
  // to guarantee "no orphans on exit"
  for (let i = 0; i < REAP_MAX_POLLS && groupAlive(pid); i++) {
    await Bun.sleep(REAP_POLL_MS)
  }
  if (groupAlive(pid)) {
    return { stopped: false, detail: "the process group survived SIGKILL (a stuck uninterruptible child?)" }
  }
  return { stopped: true }
}

/** Something still has our end of its output open, so what is left of the group is ours */
function holdsPipe(proc: ChildProcess): boolean {
  return [proc.stdout, proc.stderr].some((stream) => stream !== null && !stream.readableEnded && !stream.destroyed)
}

/** Is the direct child already gone */
function gone(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null
}

/**
 * The Windows half: `taskkill /T /F`.
 *
 * ── Why proc.kill() alone won't do ──
 * Same reason as on POSIX, only the means differ: Node's kill on Windows terminates only
 * the direct child, while in `cmd /c npm test` what is really running is the grandchild
 * layer. `/T` is "along with all descendants", `/F` is force — there is no SIGTERM-style
 * "ask nicely first" over there; a console program waiting on stdin gets no signal it
 * could exit gracefully on.
 *
 * If taskkill itself won't start (PATH was changed, a stripped-down system), degrade to
 * killing only the direct child — an incomplete kill beats the whole tool crashing, the
 * same stance as the degraded path on POSIX.
 */
async function killTree(proc: ChildProcess, pid: number): Promise<KillOutcome> {
  if (gone(proc)) return { stopped: true }
  // ★ taskkill's exit code **must be checked**. This used to be
  //   `once("close", () => resolve())`, where success and "access denied" looked exactly
  //   alike — and the layer above still reported "stopped". 1 = access denied (an
  //   elevated process, someone else's session), 128 = no such pid (most likely it is
  //   already gone)
  let why: string | undefined
  try {
    // By its path: Windows looks in the current folder first, which is the project's
    const taskkill = win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "taskkill.exe")
    const killer = spawn(taskkill, ["/pid", String(pid), "/T", "/F"], { env: plainEnv(), stdio: "ignore", windowsHide: true })
    const code = await new Promise<number | null>((resolve) => {
      killer.once("close", (value) => resolve(value))
      killer.once("error", () => resolve(null))
    })
    if (code === null) why = "taskkill could not be started"
    else if (code !== 0 && code !== 128) why = `taskkill exited with ${code}`
  } catch {
    why = "taskkill could not be started"
  }
  if (!gone(proc)) {
    try {
      proc.kill()
    } catch {
      // already gone
    }
    await raceExit(proc, SIGKILL_GRACE_MS)
  }
  if (gone(proc)) {
    // ⚠ The direct child being gone **does not mean** the tree is gone: when taskkill /T
    //   fails, what is really listening on the port in `cmd /c npm run dev` is the
    //   grandchild layer, which Node's kill can't reach. So carry taskkill's failure
    //   reason up regardless
    if (why) return { stopped: true, detail: `${why} — its child processes may still be running` }
    // ★ Nor when it succeeds, behind Git Bash. A shell in there that hands over to another program
    //   (`exec`, a pipe, an npm script) ends, and /T, which goes from parent to child, stops there
    return /\b(?:ba|z)?sh(?:\.exe)?$/i.test(proc.spawnfile) ? { stopped: true, detail: "that is the shell; on Windows a program it started may go on" } : { stopped: true }
  }
  return { stopped: false, detail: why ?? "the process did not exit" }
}

/**
 * @returns whether the whole process group got the signal (false = degraded to killing
 * only the direct child)
 */
function send(proc: ChildProcess, pid: number, signal: NodeJS.Signals): boolean {
  try {
    // Negative pid = the whole process group. With detached in effect, this is the only
    // way to kill cleanly.
    process.kill(-pid, signal)
    return true
  } catch {
    // detached didn't take effect (some containers / PID namespaces): degrade to killing
    // only the direct child
    try {
      proc.kill(signal)
    } catch {
      // the process is already gone
    }
    return false
  }
}

/**
 * Whether a process group still has a process that runs.
 *
 * Signal 0 only checks existence and permission; no signal is delivered. EPERM means there
 * is one that belongs to someone else (sudo), except on macOS, which answers so for a group
 * of finished processes nobody has collected yet.
 *
 * On Linux those count as existing. In a container whose first process doesn't collect
 * them they stay for ever, and every command would have left a job that can't be stopped.
 */
export function groupAlive(pid: number): boolean {
  if (process.platform === "win32") return false
  try {
    process.kill(-pid, 0)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM" && process.platform !== "darwin"
  }
  return !onlyZombies(pid)
}

function onlyZombies(group: number): boolean {
  if (process.platform !== "linux") return false
  try {
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue
      let stat: string
      try { stat = readFileSync(`/proc/${name}/stat`, "utf8") } catch { continue }
      // `pid (name) state parent group …`, and the name may hold anything
      const [state, , owner] = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
      if (Number(owner) === group && state !== "Z" && state !== "X") return false
    }
    return true
  } catch {
    return false // no /proc to look at
  }
}

function raceExit(proc: ChildProcess, ms: number): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      proc.off("close", onClose)
      resolve(false)
    }, ms)
    const onClose = () => {
      clearTimeout(timer)
      resolve(true)
    }
    proc.once("close", onClose)
  })
}
