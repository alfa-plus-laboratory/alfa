/**
 * The answer a turn ended with, for whoever hands it on as one text: a subagent's report, the
 * output of a script run, a host's result.
 *
 * ★ Not just the last message. An answer the output limit cut off is continued in the next
 *   one, and the last message alone would begin in the middle of a sentence. What was said
 *   before a question that came after it doesn't count, nor do progress notes: a run that was
 *   stopped at one must not hand on the answer of the run before.
 */
import type { MessageWithParts } from "../session/schema.ts"
import { isTruncatedNote } from "./recovery.ts"

export function answerText(history: readonly MessageWithParts[]): string {
  let answer = ""
  /** A note in between asked for the rest of a reply that was cut off */
  let continued = false
  for (let i = history.length - 1; i >= 0; i--) {
    const { info, parts } = history[i]!
    if (info.role === "user") {
      if (parts.some((part) => part.type === "text" && part.synthetic && isTruncatedNote(part.text))) continued = true
      else if (parts.some((part) => part.type !== "compact")) break
      continue
    }
    if (answer.length > 0 && !continued) break
    const text = parts.flatMap((part) => part.type === "text" && !part.synthetic && part.responses?.phase !== "commentary" ? [part.text] : []).join("")
    if (text.trim().length === 0) continue
    answer = text + answer
    continued = false
  }
  return answer.trim()
}
