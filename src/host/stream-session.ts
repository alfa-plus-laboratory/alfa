/**
 * One session's events, as they happen, in the lines of stream-json. The main conversation
 * has one of these and so does every subagent; a subagent's lines say whose they are.
 */
import { estimateTokens } from "../agent/context.ts"
import type { UIEvent } from "../agent/events.ts"
import type { AssistantMessage, ReasoningPart, TextPart, ToolPart } from "../session/schema.ts"
import { blockLine, errorKind, errorLine, errorUUID, toolResultLine, wireUsage, type Line, type MessageFrame, type WireUsage } from "./stream-json.ts"

export interface SessionStreamOptions extends MessageFrame {
  send(line: Line): void
  /** Added to every line, e.g. the call a subagent belongs to */
  extra?: Record<string, unknown>
  /** Tokens in the window now, for the lines that go out before the server has reported */
  contextTokens?(): number
}

export class SessionStream {
  private message: AssistantMessage | undefined
  private usage: WireUsage | undefined
  /**
   * Finished text and thinking. It waits for the next thing that happens in the message, or
   * its end: by then the usage of the request is known, and whether any of it counts. A reply
   * can break off, go round in circles, or turn out to be a tool call written as text
   */
  private held: Array<TextPart | ReasoningPart> = []
  /** Estimated output of the blocks sent so far */
  private written = 0
  private readonly calls = new Set<string>()
  private readonly results = new Set<string>()
  /** By the server's call id, only while the call runs: servers use the same id again */
  private readonly running = new Map<string, ToolPart>()
  private waiters: Array<{ callID: string; resolve(part: ToolPart): void }> = []

  constructor(private readonly options: SessionStreamOptions) {}

  handle(event: UIEvent): void {
    switch (event.type) {
      case "message.start":
        this.message = event.message
        this.usage = undefined
        this.held = []
        this.written = 0
        break
      case "message.restart":
        this.held = []
        break
      case "part.start":
        this.flush()
        break
      case "part.end":
        if (event.part.type === "text" || event.part.type === "reasoning") this.held.push(event.part)
        break
      case "tool.state":
        this.tool(event.part)
        break
      case "step.finish":
        if (this.message) this.usage = wireUsage(event.part.tokens, this.options.cacheInInput(this.message))
        break
      case "message.user":
        this.flush()
        break
      case "message.end":
        // The history doesn't have it either
        if (event.message.finish === "discarded") this.held = []
        this.flush()
        if (event.message.error) {
          this.line(errorLine(errorUUID(event.message), errorKind(event.message.error), event.message.error.message, event.message.timeCompleted ?? Date.now()))
        }
        break
      default:
        break
    }
  }

  /**
   * The running call with this id, once its line is out. The tool itself may get here first:
   * it starts as soon as its arguments are complete, before anyone has read that event.
   */
  async call(callID: string | undefined, timeoutMs = 2_000): Promise<ToolPart | undefined> {
    if (callID === undefined) return undefined
    const part = this.running.get(callID)
    if (part) return part
    return new Promise((resolve) => {
      const waiter = { callID, resolve: (found: ToolPart | undefined) => { clearTimeout(timer); resolve(found) } }
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((one) => one !== waiter)
        resolve(undefined)
      }, timeoutMs)
      this.waiters.push(waiter)
    })
  }

  openCalls(): readonly ToolPart[] {
    return [...this.running.values()]
  }

  private tool(part: ToolPart): void {
    if (part.state.status === "pending") return
    this.flush()
    if (!this.calls.has(part.id)) {
      this.calls.add(part.id)
      this.block(part)
      if (part.state.status === "running") {
        this.running.set(part.callID, part)
        const ready = this.waiters.filter((one) => one.callID === part.callID)
        this.waiters = this.waiters.filter((one) => one.callID !== part.callID)
        for (const one of ready) one.resolve(part)
      }
    }
    if (part.state.status === "running" || this.results.has(part.id)) return
    this.results.add(part.id)
    if (this.running.get(part.callID)?.id === part.id) this.running.delete(part.callID)
    const line = toolResultLine(part, this.options.naming)
    if (line) this.line(line)
  }

  private flush(): void {
    for (const part of this.held.splice(0)) this.block(part)
  }

  private block(part: TextPart | ReasoningPart | ToolPart): void {
    if (!this.message) return
    this.written += estimateTokens(part.type === "tool" ? ("input" in part.state ? JSON.stringify(part.state.input) ?? "" : "") : part.text)
    // The real numbers come with the end of the request, and that is after its tools have
    // run. A line can't be corrected later, so this one says what is known
    const usage = this.usage ?? { ...wireUsage(undefined, false), input_tokens: this.options.contextTokens?.() ?? 0, output_tokens: this.written }
    const line = blockLine(this.message, part, usage, this.options.naming)
    if (line) this.line(line)
  }

  private line(line: Line): void {
    this.options.send(this.options.extra ? { ...line, ...this.options.extra } : line)
  }
}
