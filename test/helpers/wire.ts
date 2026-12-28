/**
 * Replies of the two hosted protocols as they come over the wire, including the ones that end
 * in a way their documentation doesn't know: an unknown stop word, or no end at all.
 */
export interface WireReply {
  thinking?: string
  /** Of the thinking, or the encrypted reasoning on Responses */
  signature?: string
  text?: string
  calls?: Array<{ name: string; args?: unknown }>
  /** Anthropic only. null = the field is there and empty */
  stop?: string | null
  details?: { category?: string; explanation?: string }
  /** The connection closes behind the content, without the closing events */
  cut?: boolean
  usage?: number
}

function sse(events: Array<Record<string, unknown>>): Response {
  return new Response(events.map((one) => `event: ${one["type"]}\ndata: ${JSON.stringify(one)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } })
}

export function anthropicReply(reply: WireReply): Response {
  const events: Array<Record<string, unknown>> = [{ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: reply.usage ?? 100, output_tokens: 1 } } }]
  let index = 0
  const block = (start: object, deltas: object[]): void => {
    events.push({ type: "content_block_start", index, content_block: start }, ...deltas.map((delta) => ({ type: "content_block_delta", index, delta })), { type: "content_block_stop", index })
    index++
  }
  if (reply.signature !== undefined) block({ type: "thinking", thinking: "", signature: "" }, [...(reply.thinking ? [{ type: "thinking_delta", thinking: reply.thinking }] : []), { type: "signature_delta", signature: reply.signature }])
  if (reply.text) block({ type: "text", text: "" }, [{ type: "text_delta", text: reply.text }])
  for (const call of reply.calls ?? []) block({ type: "tool_use", id: `toolu_${index}`, name: call.name, input: {} }, [{ type: "input_json_delta", partial_json: JSON.stringify(call.args ?? {}) }])
  if (!reply.cut) events.push(
    { type: "message_delta", delta: { stop_reason: reply.stop === undefined ? reply.calls ? "tool_use" : "end_turn" : reply.stop, stop_sequence: null, ...(reply.details ? { stop_details: { type: "refusal", ...reply.details } } : {}) }, usage: { output_tokens: 50 } },
    { type: "message_stop" },
  )
  return sse(events)
}

export function responsesReply(reply: WireReply): Response {
  const events: Array<Record<string, unknown>> = [{ type: "response.created", response: { id: "resp_1", created_at: 1, model: "m" } }]
  let index = 0
  const item = (added: object, middle: Array<Record<string, unknown>>, done: object): void => {
    events.push({ type: "response.output_item.added", output_index: index, item: added }, ...middle.map((one) => ({ output_index: index, ...one })), { type: "response.output_item.done", output_index: index, item: done })
    index++
  }
  if (reply.signature !== undefined) {
    const id = "rs_1", reasoning = { type: "reasoning", id, summary: [], encrypted_content: reply.signature }
    item(reasoning, reply.thinking ? [{ type: "response.reasoning_summary_text.delta", item_id: id, summary_index: 0, delta: reply.thinking }] : [], reasoning)
  }
  if (reply.text) item({ type: "message", id: "msg_1" }, [{ type: "response.output_text.delta", item_id: "msg_1", delta: reply.text }], { type: "message", id: "msg_1" })
  for (const call of reply.calls ?? []) {
    const id = `fc_${index}`, args = JSON.stringify(call.args ?? {}), one = { type: "function_call", id, call_id: `call_${index}`, name: call.name }
    item({ ...one, arguments: "" }, [{ type: "response.function_call_arguments.delta", item_id: id, delta: args }], { ...one, arguments: args, status: "completed" })
  }
  if (!reply.cut) events.push({ type: "response.completed", response: { usage: { input_tokens: reply.usage ?? 100, output_tokens: 50 } } })
  return sse(events)
}
