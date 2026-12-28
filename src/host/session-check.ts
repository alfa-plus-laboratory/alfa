/**
 * The automatic check before wrapping up, for one session. What a check is, is in
 * agent/check.ts; this decides three things: whether we recognize a checker, whether it can
 * run, and how the result becomes one line the user can see and one paragraph the model
 * receives.
 */
import { checkReminder, detectChecker, runCheck, worthChecking } from "../agent/check.ts"
import { rememberCheck } from "../config/config.ts"
import { resolveShell } from "../env/shell.ts"
import { t } from "../i18n/index.ts"
import type { PermissionGate } from "../permission/gate.ts"
import { readShell } from "../permission/shell.ts"
import type { AccessManager } from "../security/access.ts"
import { firstLine } from "../util/format.ts"
import type { SessionSettings } from "./session-settings.ts"
import type { HostSession, HostView } from "./types.ts"
import type { AskInput } from "../tool/types.ts"

export function createCheck({ root, settings, gate, access, notice }: {
  root: string
  settings: SessionSettings
  gate: PermissionGate
  access: AccessManager
  notice: HostView["notice"]
}) {
  const { save } = settings
  let checker = detectChecker(root, settings.config.check)
  /**
   * No more checks this session.
   *
   * Two paths lead here: the user denied that authorization, or the checker can't run at
   * all (the binary isn't there). In both cases, keeping on trying every turn means a
   * prompt every turn / a wasted timeout every turn.
   */
  let checkOff = false
  /**
   * The raw text of the previous failure.
   *
   * ★ Used to recognize "this error was already there". A repo that didn't compile to
   *   begin with (which is exactly why many people open an agent) would get every turn
   *   bounced back to fix a pile of things unrelated to the task. Identical raw text = this
   *   change neither fixed it nor broke anything else, so don't block; the receipt is
   *   still written.
   */
  let lastFailure: string | undefined
  /** Abort handle for a manual `/check` run. esc must be able to stop it */
  let manualCheck: AbortController | undefined

  /**
   * Run one check and write the result as a receipt. Returns the text to feed the model
   * (undefined if none).
   */
  const runProjectCheck = async (
    signal: AbortSignal | undefined,
    options: { manual?: boolean } = {},
  ): Promise<string | undefined> => {
    if (!checker) return undefined
    const current = checker
    const { posix } = resolveShell()
    // One reading for the gate and for the run, as in tool/bash.ts
    let harmless = false
    const shell: AskInput["shell"] = (mayRead) => {
      const read = readShell(current.command, root, root, { posix, mayRead })
      harmless = read.harmless !== undefined
      return read
    }
    try {
      // Goes through the gatekeeper as usual. In a freshly cloned repo the detected binary
      // is still something someone else wrote
      await gate.ask({ permission: "bash", patterns: [current.command], shell, metadata: { command: current.command, workdir: root, shellPosix: posix }, signal })
    } catch {
      checkOff = true
      notice({ tone: "info", mark: "·", text: t.checkSkipped })
      return undefined
    }

    const outcome = await runCheck(current, { root, harmless, access, ...(signal ? { signal } : {}) })
    if (outcome.status === "unavailable") {
      const why = outcome.reason ?? "failed to run"
      // An interruption is temporary (the user pressed esc); don't turn off checks for the
      // whole session over it
      if (why !== "interrupted") checkOff = true
      const line = t.checkUnavailable(current.id, why)
      notice({ tone: "warn", mark: "⌁", text: line })
      return undefined
    }
    if (outcome.status === "ok") {
      lastFailure = undefined
      const line = t.checkPassed(current.id)
      notice({ tone: "good", mark: "✓", text: line, quiet: true })
      return undefined
    }

    const first = firstLine(outcome.output) || `exit ${outcome.code ?? "?"}`
    const unchanged = outcome.output === lastFailure
    lastFailure = outcome.output
    const line = unchanged ? t.checkStill(current.id) : t.checkFailed(current.id, first)
    notice(unchanged ? { tone: "warn", mark: "⌁", text: line } : { tone: "bad", mark: "✗", text: line })
    // A manual run isn't fed back to the model: the user wanted to take a look
    // themselves, not direct it to go fix things
    if (options.manual || unchanged) return undefined
    return checkReminder(current, outcome.output)
  }

  const api: HostSession["check"] = {
    command: () => checker?.command,
    enabled: () => checker !== undefined && !checkOff,
    setEnabled: (value) => {
      checkOff = !value
      // On = delete the false from config and go back to auto-detection; while at it,
      // rerun this session's detection (the user may have just run npm install, and tsc
      // wasn't there at last startup)
      save(() => rememberCheck(value ? undefined : false))
      checker = value ? detectChecker(root) : detectChecker(root, settings.config.check)
    },
    run: async () => {
      // Its own controller, same reason as compaction: esc must be able to stop it. tsc
      // on a big repo takes tens of seconds, and when it's stuck esc is the only thing
      // the user has
      const controller = new AbortController()
      manualCheck = controller
      try {
        await runProjectCheck(controller.signal, { manual: true })
      } finally {
        manualCheck = undefined
      }
    },
  }

  return {
    api,
    /** For the loop, at the end of a turn that changed `touched` */
    verify: async ({ touched, abortSignal }: { touched: readonly string[]; abortSignal: AbortSignal }): Promise<string | undefined> => {
      if (!checker || checkOff) return undefined
      if (!worthChecking(checker, touched)) return undefined
      return runProjectCheck(abortSignal)
    },
    /** One that the user started */
    running: (): boolean => manualCheck !== undefined,
    abort: (): void => manualCheck?.abort(),
  }
}
