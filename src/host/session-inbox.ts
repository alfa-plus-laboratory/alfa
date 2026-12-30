/**
 * What the program itself writes into the conversation, and when the model hears of it.
 *
 * There are three ways, and the choice is about money. `now` adds the message to the history,
 * and an unanswered message starts a turn once the session is idle. `later` waits for a
 * request that goes out anyway: a switch the user flipped must not cost a model call. `soon`
 * waits for one as well, but not for ever.
 */
import type { Emitter, UIEvent } from "../agent/events.ts"
import { appendUserMessage } from "../agent/user-message.ts"
import type { TextPart } from "../session/schema.ts"
import type { Store } from "../session/store.ts"

export type Inbox = ReturnType<typeof createInbox>

/** Long enough for a message that is on its way, too short to keep anybody waiting for news */
const SOON_MS = 5_000
const LOOK_AGAIN_MS = 1_000

export function createInbox({ store, emitter, session, cwd, busy, writing = () => false, closing, soonMs = SOON_MS }: {
  store: Store
  emitter: Emitter<UIEvent>
  session: { readonly id: string }
  cwd: string
  /** Whether a turn is running in the current session */
  busy: () => boolean
  /** Whether somebody is writing the next message at this moment, or one is waiting */
  writing?: () => boolean
  closing: () => boolean
  soonMs?: number
}) {
  /**
   * Notes that wait for the next request. See noteToModel.
   *
   * ⚠ When idle a note must **not** be inserted immediately: that would make hasUnanswered()
   *   true, and pump would then start a turn out of nowhere — the user flips a switch and
   *   gets a model call nobody asked for, plus a bill.
   */
  const pendingNotes: Array<{ text: string; sessionID?: string; forUser?: boolean }> = []
  /**
   * Without those about a session that is no longer the current one
   * @param userSpoke The request carries something that the user has just written
   */
  const takeNotes = (userSpoke: boolean): string[] => pendingNotes.splice(0).flatMap((one) => {
    if (one.sessionID !== undefined && one.sessionID !== session.id) return []
    if (!one.forUser || userSpoke) return [one.text]
    pendingNotes.push(one)
    return []
  })

  /**
   * Insert a piece of text into the current session as a **synthetic user message**.
   *
   * For what synthetic means, see session/schema.ts: the model sees it, while the
   * scrollback transcript never treats it as the user's own words — a subagent's report is obviously not
   * something the user said.
   */
  const injectSynthetic = (text: string, report?: TextPart["report"]): string => {
    store.createSession(session.id, cwd)
    return appendUserMessage(store, { sessionID: session.id, text, synthetic: true, ...(report ? { report } : {}) }, emitter).id
  }

  /**
   * When the main agent is idle, wake it up to digest the report that just came in.
   *
   * ── Why not "wait there" ──
   * The version where the main agent stood waiting for subagents held the whole turn, and
   * the user couldn't get a word in (see the three back-and-forth versions in the
   * tool/task.ts file header). Now it wraps up as soon as it has dispatched and hands the
   * conversation back to the user; when a report arrives it gets woken up again. Anything
   * the user says in between is a normal conversation turn as usual.
   *
   * ── Nothing to do while it's busy ──
   * The message is already in the store, and the main loop rereads the full history from
   * the store every turn (see agent/loop.ts): it will see this one on its own at the next
   * turn boundary and go around again. That's also exactly why "take the first subagent's
   * result and dispatch another" works.
   */
  let onWake: (() => void) | undefined
  const wake = (): void => { if (!busy()) onWake?.() }

  /**
   * News that is worth a request of its own, but not next to one that goes out anyway: it goes
   * along with whatever is said within a moment, or being written now, and only then wakes the
   * session.
   *
   * @param along what it says next to a message
   * @param alone what it says when it is all there is
   */
  const soon = ({ along, alone }: { along: string; alone: string }): void => {
    const pending = { text: along, sessionID: session.id }
    pendingNotes.push(pending)
    const look = (afterMs: number): void => {
      setTimeout(() => {
        const at = pendingNotes.indexOf(pending)
        if (at < 0 || closing()) return
        if (pending.sessionID === session.id && writing()) return look(LOOK_AGAIN_MS)
        pendingNotes.splice(at, 1)
        if (pending.sessionID !== session.id) return
        injectSynthetic(alone)
        wake()
      }, afterMs).unref?.()
    }
    look(soonMs)
  }

  return {
    now: injectSynthetic,
    /**
     * With a session: only if it is still the current one by then. ★ `forUser` = only next to
     * words of the user: other requests go out by themselves, after a tool call or a report
     */
    later: (text: string, sessionID?: string, forUser = false): void => { pendingNotes.push({ text, forUser, ...(sessionID ? { sessionID } : {}) }) },
    soon,
    take: takeNotes,
    wake,
    onWake: (handler: () => void): void => { onWake = handler },
  }
}
