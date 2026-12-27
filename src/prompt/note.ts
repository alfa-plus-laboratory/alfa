/**
 * How the program speaks inside a conversation: one tag, built in one place.
 *
 * Reports, reminders and changed settings enter as user messages, the only role that fits
 * between two steps. A sentence saying "not from the user" could be written by any web page;
 * a tag can be taken out of outside text (see sanitize in tool/untrusted.ts), so only the
 * program can produce one.
 */
export const NOTE_TAG = "alfa-note"

/** Text a note quotes must not end the note early */
function defuse(text: string): string {
  return text.replace(/<(\/?)\s*(alfa-note)\b[^>]*>/gi, "[$1$2]")
}

export function note(text: string): string {
  const body = defuse(text.trim())
  return body.includes("\n") ? `<${NOTE_TAG}>\n${body}\n</${NOTE_TAG}>` : `<${NOTE_TAG}>${body}</${NOTE_TAG}>`
}
