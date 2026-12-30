/**
 * The one way a user message enters a session, whoever wrote it: typed, slipped in while a
 * turn runs, or synthetic (a report, a reminder, a settings note).
 *
 * It was written out four times, and none of them told anybody: a front end that shows the
 * conversation learned neither that a message had landed nor under which id.
 */
import { newMessageID, newPartID } from "../session/id.ts"
import type { Part, TextPart, UserMessage } from "../session/schema.ts"
import type { Store } from "../session/store.ts"
import type { Emitter, UIEvent } from "./events.ts"

/**
 * An image the user attached to a message; becomes a file part right after the text (see
 * FilePartSchema). Built by the host: only it knows where the user's files are.
 */
export interface Attachment {
  mediaType: string
  filename: string
  /** `data:` URL */
  url: string
}

export interface UserMessageInput {
  sessionID: string
  text: string
  /** The model sees it, the transcript doesn't. See TextPart.synthetic */
  synthetic?: boolean
  /** The subagent's report that `text` is written around */
  report?: TextPart["report"]
  /** The id the sender gave it. See UserMessage.clientID */
  clientID?: string
  attachments?: readonly Attachment[]
  /**
   * Background for this very message, sent ahead of the text in this order. It hangs on
   * the message instead of being one of its own: given two user messages in a row, some
   * providers merge them and some answer 400.
   */
  background?: ReadonlyArray<{ type: "text"; text: string } | { type: "memory"; text: string; notes: number }>
}

export function appendUserMessage(store: Store, input: UserMessageInput, emitter?: Emitter<UIEvent>): UserMessage {
  const { sessionID } = input, now = Date.now(), messageID = newMessageID()
  const message: UserMessage = { id: messageID, sessionID, role: "user", timeCreated: now, ...(input.clientID ? { clientID: input.clientID } : {}) }
  const background = input.background ?? []
  const base = (timeCreated: number) => ({ id: newPartID(), sessionID, messageID, timeCreated })
  // ★ Parts are ordered by (time_created, id), so the background gets earlier times
  const parts: Part[] = [
    ...background.map((one, index): Part => {
      const at = base(now - background.length + index)
      return one.type === "text" ? { ...at, ...one, synthetic: true } : { ...at, ...one }
    }),
    { ...base(now), type: "text", text: input.text, ...(input.synthetic ? { synthetic: true } : {}), ...(input.report ? { report: input.report } : {}) },
    // After the text, in the order they were named: the text says which image is which
    // ("compare @before.png with @after.png"), and the model reads them in that order
    ...(input.attachments ?? []).map((file): Part => ({ ...base(now), type: "file", mediaType: file.mediaType, filename: file.filename, url: file.url })),
  ]
  store.upsertMessage(message)
  for (const part of parts) store.upsertPart(part)
  store.touchSession(sessionID)
  emitter?.emit({ type: "message.user", message, parts })
  return message
}
