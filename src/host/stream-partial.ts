/**
 * What the model is doing before a block of its answer is finished.
 *
 * The protocol has a line per finished block and nothing in between. A local model may read
 * its prompt for a minute and write a file for three, so without this a host shows nothing
 * at all in that time. These lines are progress only: each one holds everything so far, the
 * finished block replaces them, and history never has them.
 */
import { estimateTokens } from "../agent/context.ts"
import type { UIEvent } from "../agent/events.ts"
import type { Line } from "./stream-json.ts"
import { innerCall, wireTool, type ToolNaming } from "./stream-tools.ts"

export const PARTIAL_EVERY_MS = 500
/** Of a long text only the end: the host has the rest from the lines before */
const TAIL_CHARS = 4_096
/** The path or command stands at the start of the arguments; the file's content comes after */
const HEAD_CHARS = 4_096

export class Partials {
  private sentAt = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  /** Built when it is sent, not per token: counting a long text for each one takes minutes */
  private next: (() => Line) | undefined
  /** Tokens of the message in blocks that are finished, estimated */
  private before = 0
  /** The block being written */
  private growing: { id: string; text: string } | undefined
  /** Arguments of the calls in this message so far, by part */
  private readonly inputs = new Map<string, string>()

  constructor(private readonly send: (line: Line) => void, private readonly naming: ToolNaming, private readonly everyMs = PARTIAL_EVERY_MS) {}

  handle(event: UIEvent): void {
    switch (event.type) {
      case "message.start":
      // What it wrote so far is void, and it begins again
      case "message.restart":
        this.stop()
        break
      case "prefill":
        this.offer(() => ({ type: "system", subtype: "partial", phase: "prefill", processed: event.processed, total: event.total, cached: event.cached }))
        break
      case "part.delta": {
        const { part } = event
        if (part.type !== "text" && part.type !== "reasoning") break
        this.grow(part.id, part.text)
        // Thinking has a line of its own that hosts already know
        this.offer(part.type === "reasoning"
          ? () => ({ type: "system", subtype: "thinking_tokens", estimated_tokens: this.estimate() })
          : () => ({ type: "system", subtype: "partial", phase: "text", message_id: part.messageID, text: part.text.slice(-TAIL_CHARS), estimated_tokens: this.estimate() }))
        break
      }
      case "tool.input": {
        const { part } = event, text = (this.inputs.get(part.id) ?? "") + event.delta
        this.inputs.set(part.id, text)
        this.grow(part.id, text)
        this.offer(() => {
          const { name, target } = this.target(part.tool, text)
          return { type: "system", subtype: "partial", phase: "tool", message_id: part.messageID, tool_name: name, target, estimated_tokens: this.estimate() }
        })
        break
      }
      case "part.end":
      case "tool.state":
        // An earlier call of the same answer may finish while the next block is being written
        if (event.part.id !== this.growing?.id || event.part.type === "tool" && event.part.state.status === "pending") break
        // The finished block is out or about to be: a line about it now would bring it back
        this.settle()
        this.drop()
        break
      case "message.end":
        this.drop()
        break
      default:
        break
    }
  }

  /** What the message has cost so far, before the server has said */
  estimate(): number {
    return this.before + (this.growing ? estimateTokens(this.growing.text) : 0)
  }

  stop(): void {
    this.before = 0
    this.growing = undefined
    this.inputs.clear()
    this.drop()
  }

  private grow(id: string, text: string): void {
    if (this.growing?.id !== id) this.settle()
    this.growing = { id, text }
  }

  private settle(): void {
    this.before = this.estimate()
    this.growing = undefined
  }

  private drop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.next = undefined
  }

  /** At most one line per interval, and the newest one always gets out */
  private offer(line: () => Line): void {
    this.next = line
    if (this.timer) return
    const wait = this.sentAt + this.everyMs - Date.now()
    if (wait <= 0) return this.flush()
    this.timer = setTimeout(() => this.flush(), wait)
    this.timer.unref?.()
  }

  private flush(): void {
    this.timer = undefined
    const line = this.next?.()
    this.next = undefined
    if (!line) return
    this.sentAt = Date.now()
    this.send(line)
  }

  /** Read out of arguments that aren't complete yet, so not even JSON */
  private target(tool: string, text: string): { name: string; target: string } {
    const field = (name: string): string | undefined => {
      const match = new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(text.slice(0, HEAD_CHARS))
      if (!match) return undefined
      try { return JSON.parse(`"${match[1]}"`) as string } catch { return undefined }
    }
    const id = tool === "more_tools" ? field("name") ?? tool : tool
    const input = Object.fromEntries(["filePath", "command", "pattern", "url", "query"].flatMap((name) => {
      const value = field(name)
      return value === undefined ? [] : [[name, value]]
    }))
    const call = wireTool(innerCall(id, input).tool, input, this.naming)
    const { file_path, command, pattern, url, query } = call.input
    return { name: call.name, target: String(file_path ?? command ?? pattern ?? url ?? query ?? "") }
  }
}
