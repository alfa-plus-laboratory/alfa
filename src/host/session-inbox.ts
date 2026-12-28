/**
 * What the program itself writes into the conversation, and when the model hears of it.
 *
 * There are two ways, and the choice is about money. `now` adds the message to the history,
 * and an unanswered message starts a turn once the session is idle. `later` waits for a
 * request that goes out anyway: a switch the user flipped must not cost a model call.
 */
import type { Emitter, UIEvent } from "../agent/events.ts"
import { appendUserMessage } from "../agent/user-message.ts"
import type { TextPart } from "../session/schema.ts"
import type { Store } from "../session/store.ts"

export type Inbox = ReturnType<typeof createInbox>

export function createInbox({ store, emitter, session, cwd, busy }: {
  store: Store
  emitter: Emitter<UIEvent>
  session: { readonly id: string }
  cwd: string
  /** Whether a turn is running in the current session */
  busy: () => boolean
}) {
  /**
   * Notes that wait for the next request. See noteToModel.
   *
   * ⚠ When idle a note must **not** be inserted immediately: that would make hasUnanswered()
   *   true, and pump would then start a turn out of nowhere — the user flips a switch and
   *   gets a model call nobody asked for, plus a bill.
   */
  const pendingNotes: Array<{ text: string; sessionID?: string }> = []
  /** Without those about a session that is no longer the current one */
  const takeNotes = (): string[] =>
    pendingNotes.splice(0).flatMap((one) => one.sessionID === undefined || one.sessionID === session.id ? [one.text] : [])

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

  return {
    now: injectSynthetic,
    /** With a session: only if it is still the current one by then */
    later: (text: string, sessionID?: string): void => { pendingNotes.push({ text, ...(sessionID ? { sessionID } : {}) }) },
    take: takeNotes,
    wake: (): void => { if (!busy()) onWake?.() },
    onWake: (handler: () => void): void => { onWake = handler },
  }
}
