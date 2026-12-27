/**
 * Thinking that arrives as the answer.
 *
 * Many chat templates write the opening `<think>` into the prompt, so the reply starts in the
 * middle of the thinking and only the closing tag is in it. A server that was started without
 * its reasoning parser passes that on as plain text: the user reads the thinking as the
 * answer, and the next request sends it back to the model as something it said.
 *
 * It can't be known before the tag comes. So what went out as text is taken back with a
 * "restart", and sent again as what it is.
 */
import type { LLMEvent } from "./types.ts"

const TAG = "</think>"

export async function* closeThinking(events: AsyncIterable<LLMEvent>): AsyncGenerator<LLMEvent> {
  let text = "", settled = false
  /** The blank lines behind the tag belong to neither side */
  let blank = false
  for await (const event of events) {
    // With thinking of its own the server does split the reply, and a tag in it is only text
    if (event.type === "reasoning-start" || event.type === "tool-input-start") settled = true
    if (blank && event.type === "text-delta") {
      const answer = event.text.trimStart()
      if (!answer) continue
      blank = false
      yield { ...event, text: answer }
      continue
    }
    if (settled || event.type !== "text-delta") {
      yield event
      continue
    }
    const from = Math.max(0, text.length - TAG.length)
    text += event.text
    const at = text.indexOf(TAG, from)
    if (at < 0) {
      yield event
      continue
    }
    settled = true
    // On a line with other words it is being talked about
    if (!/^\s*(\n|$)/.test(text.slice(at + TAG.length)) || text[at - 1] === "`") {
      yield event
      continue
    }
    const thinking = text.slice(0, at).trim(), answer = text.slice(at + TAG.length).trimStart()
    yield { type: "restart" }
    yield { type: "step-start" }
    if (thinking) {
      yield { type: "reasoning-start", id: "unopened" }
      yield { type: "reasoning-delta", id: "unopened", text: thinking }
      yield { type: "reasoning-end", id: "unopened" }
    }
    if (answer) yield { type: "text-delta", id: event.id, text: answer }
    else blank = true
  }
}
