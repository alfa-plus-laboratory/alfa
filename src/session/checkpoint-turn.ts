/**
 * Which message a file change belongs to, and which messages can be gone back to: the ones
 * somebody typed. Reports, reminders and other synthetic messages belong to the typed one
 * before them, because nobody can remember them as a point in time.
 */
import type { MessageWithParts } from "./schema.ts"
import type { Store } from "./store.ts"

/** What was typed; "" if it was only an image. undefined = nobody typed this message */
export function typedText(message: MessageWithParts): string | undefined {
  if (message.info.role !== "user") return undefined
  const typed = message.parts.flatMap((part) => (part.type === "text" && !part.synthetic ? [part.text] : []))
  return typed.length > 0 ? typed.join("\n") : undefined
}

/**
 * The typed message of `sessionID` that a change made now answers.
 *
 * @param agentSessionID the subagent's session, if one makes the change. It belongs to the
 *   turn that gave the subagent its work, even when the user has typed something since. Its
 *   first instruction is only stored once it gets to run, so what counts for that one is
 *   when it was sent out
 */
export function messageOfChange(store: Store, sessionID: string, agentSessionID?: string): string | undefined {
  let until = Number.POSITIVE_INFINITY
  if (agentSessionID !== undefined) {
    const told = store.listAll(agentSessionID).filter((one) => typedText(one) !== undefined)
    until = told.length > 1 ? told.at(-1)!.info.timeCreated : (store.getSession(agentSessionID)?.timeCreated ?? until)
  }
  const find = (history: MessageWithParts[]) => history.findLast((one) => typedText(one) !== undefined && one.info.timeCreated <= until)?.info.id
  return find(store.listLive(sessionID)) ?? find(store.listAll(sessionID))
}
