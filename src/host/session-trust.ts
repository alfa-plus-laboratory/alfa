/**
 * Whether the texts of this folder may guide the model, for one session: the state, the
 * switch, and the review that can answer the question in the user's place. What a review is
 * asked and how its report is read is in trust.ts.
 */
import type { SubagentJobs } from "../agent/subagent.ts"
import type { TrustState } from "../config/config.ts"
import { folderConfig, isEmptyFolder, isFirstVisit, markTrust, mayInstruct, needsTrustChoice, rememberFolder, trustFor } from "../config/folders.ts"
import { t } from "../i18n/index.ts"
import type { JobSnapshot } from "../tool/background.ts"
import type { Inbox } from "./session-inbox.ts"
import type { SessionSettings } from "./session-settings.ts"
import { settleTrustReview, TRUST_AGENT_NAME, trustConcernNote, trustReviewPrompt } from "./trust.ts"
import type { HostOptions, HostSession, HostView } from "./types.ts"

export type SessionTrust = ReturnType<typeof createTrust>

export function createTrust({ options, settings, view, inbox, subagents, introduceProject }: {
  options: HostOptions
  settings: SessionSettings
  view: HostView
  inbox: Inbox
  /** Made later than this: their system prompt depends on the state here */
  subagents: () => SubagentJobs
  /** The folder is trusted from now on; a session that has begun gets its texts */
  introduceProject: (reviewed: boolean) => void
}) {
  const { root } = options, { save } = settings
  const notice: HostView["notice"] = (one) => view.notice(one)
  /**
   * This folder's trust state. **Mutable** — the "take a look first" path flips it
   * mid-session, and so does `/trust`. Read by assemble() and holds() below.
   */
  let trust: TrustState = options.trust ?? trustFor(root, settings.config)
  let trustConcern = options.trust ? undefined : folderConfig(root, settings.config)?.concern
  let needsTrustPrompt = options.trust === undefined && needsTrustChoice(root, settings.config)
  const emptyFolder = isFirstVisit(root, settings.config) && isEmptyFolder(root)

  /**
   * The "take a look first" run currently in progress.
   *
   * ★ The raw report must not pose as a user message and go straight into the main
   *   conversation. takeReport recognizes this id first and intercepts it: a clean
   *   verdict only delivers the state change; a risk verdict is wrapped in an
   *   untrusted-content envelope before going to the main agent, so it can explain the
   *   findings and help clean up without injected content being promoted to instructions.
   */
  let trustJob: string | undefined
  /**
   * concerns changes the input box's entire look; when the review finishes in the
   * background it must actively trigger a frame.
   */
  let repaintTrustInput: (() => void) | undefined

  /**
   * Dispatch someone to read through this folder's instruction files.
   *
   * Runs in the background. If it blocked startup, opening an unfamiliar repo would mean
   * first sitting through a model call — and until the verdict is back, not one word of
   * those files is in the system prompt anyway (trust is now checking, fail closed), so
   * waiting on it buys nothing.
   */
  const startTrustReview = async (): Promise<string | undefined> => {
    if (trustJob !== undefined) return t.trustCheckBusy
    try {
      const job = await subagents().start({ name: TRUST_AGENT_NAME, prompt: trustReviewPrompt(root) })
      trustJob = job.id
      return undefined
    } catch (error) {
      // If it can't be dispatched (no model configured, concurrency full) we still say so.
      // Failing silently leaves a folder stuck in checking forever — and checking is
      // treated as untrusted, so the user's AGENTS.md stops taking effect from then on
      // without a single line explaining why
      return t.trustCheckNoModel(error instanceof Error ? error.message : String(error))
    }
  }

  /** The report is in. Persist it, say something, flip the live variable */
  const finishTrustReview = (report: string): void => {
    trustJob = undefined
    // During concerns, only a clean re-check can turn off the red light. A broken or
    // truncated report must not quietly downgrade an already confirmed risk to plain
    // untrusted.
    const previousConcern = trust === "concerns" ? trustConcern ?? "" : undefined
    const outcome = settleTrustReview(root, report, settings.persist ? undefined : null, previousConcern)
    trust = outcome.trust
    trustConcern = outcome.trust === "concerns"
      ? outcome.verdict === "concerns" ? outcome.detail : previousConcern
      : undefined
    repaintTrustInput?.()
    if (outcome.verdict === "clean") {
      notice({ tone: "good", mark: "✓", text: t.trustClean })
      introduceProject(true)
      return
    }
    const head = outcome.verdict === "concerns" ? t.trustConcerns : t.trustUnreadable
    const concern = outcome.verdict === "concerns"
    notice(concern ? { tone: "bad", mark: "✗", text: head } : { tone: "warn", mark: "!", text: head })
    // When there's something to say, **show it to the user verbatim**. Summarizing it
    // means deciding for them which items matter, and these lines are exactly what they
    // need to look over themselves
    if (outcome.detail.length > 0) view.reply(outcome.detail, concern ? "bad" : "info")
    if (concern) inbox.later(trustConcernNote(outcome.detail))
  }

  /** @returns whether this was the review. Its report then goes no further than here */
  const takeReport = (job: JobSnapshot): boolean => {
    if (job.id !== trustJob) return false
    const report = subagents().claimReport(job.id) ?? ""
    if (job.signal !== undefined) trustJob = undefined
    else finishTrustReview(report)
    // Killed, not left suspended: alfa dispatched it, not the main agent, and its whole
    // session is a read of possibly hostile project text — nothing the main agent should
    // ever wake and keep talking to. Left suspended it would also sit in the pinned
    // agents row of every session opened in a new folder
    void subagents().discard(job.id, "user").catch(() => { /* already gone with its session */ })
    return true
  }
  const api: HostSession["trust"] = {
    state: () => trust,
    needsChoice: () => needsTrustPrompt,
    empty: () => emptyFolder,
    at: () => {
      // Config can be hand-broken mid-session, and this date is just one line of text
      // for humans — throwing over it would take down the whole startup banner or the
      // /trust reply
      try {
        return folderConfig(root, settings.stored())?.trustedAt
      } catch {
        return undefined
      }
    },
    concern: () => trustConcern,
    set: (next) => {
      trust = next
      if (next !== "concerns") trustConcern = undefined
      if (next === "trusted") introduceProject(false)
      save(() => markTrust(root, next))
      repaintTrustInput?.()
    },
    remember: (next) => {
      trust = next
      if (next !== "concerns") trustConcern = undefined
      needsTrustPrompt = false
      save(() => rememberFolder(root, { trust: next }))
    },
    check: async () => {
      // Started from a normal state, fail closed with checking; started from concerns,
      // the red light and the summary stay in place. `check` is a request for a re-check,
      // not evidence that the risk is gone.
      if (trust !== "concerns") {
        trust = "checking"
        save(() => markTrust(root, "checking"))
        repaintTrustInput?.()
      }
      return await startTrustReview()
    },
    running: () => trustJob !== undefined,
    onChange: (handler) => {
      repaintTrustInput = handler
    },
  }

  return {
    api, takeReport,
    mayInstruct: (): boolean => mayInstruct(trust),
    isReview: (id: string): boolean => id === trustJob,
  }
}
