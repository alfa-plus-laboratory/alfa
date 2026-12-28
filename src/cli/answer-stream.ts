/**
 * What `-p` writes to stdout: the answer, while the model writes it, and nothing else. On a
 * model of one's own a run that shows nothing until its end looks hung for minutes, and
 * stopping it threw away everything it had written.
 *
 * ★ Whether a text is the answer shows only behind it: "Let me look at the file" is followed
 *   by a tool call and belongs to stderr. So in a pipe a text waits until the run is over, or
 *   until it is longer than what a model says on the way. A terminal is read by a person, who
 *   sees both anyway, and there it goes out at once.
 */
import type { UIEvent } from "../agent/events.ts"
import type { TextPart } from "../session/schema.ts"
import { redact } from "../util/redact.ts"
import { MarkdownStream } from "./markdown.ts"

/** Longer than a remark before a tool call, in characters */
const REMARK = 400
/** Up to where nothing that comes later can turn it into a key: keys have no spaces in them */
const SAFE = /^[\s\S]*(?:\s|[^\x00-\x7f])(?<!\bbearer\s+)/i

export class AnswerStream {
  /** The text in hand; more than one message if the output limit cut the answer off */
  private parts: TextPart[] = []
  /** Characters of it that are out */
  private sent = 0
  private goesOn = false
  private wrote = false
  private lineStart = true
  private over = false
  private readonly markdown: MarkdownStream | undefined

  /** @param aside where a text goes that turned out not to be the answer */
  constructor(private readonly out: { write(text: string): unknown }, private readonly aside: (text: string) => void, private readonly options: { terminal: boolean; markdown: boolean }) {
    if (options.markdown) this.markdown = new MarkdownStream()
  }

  /** True = it is about the text of a message, which the view must not print itself */
  take(event: UIEvent): boolean {
    switch (event.type) {
      case "message.start":
        if (!this.goesOn) this.settle()
        this.goesOn = false
        return false
      case "recovery":
        this.goesOn = event.kind === "truncated"
        return false
      case "message.restart":
        this.drop()
        return false
      case "message.end":
        if (event.message.finish === "discarded") this.drop()
        return false
      case "tool.state":
        this.settle()
        return false
      case "step.finish":
      case "error":
        // The line about it comes next, on the same screen
        if (this.options.terminal && !(event.type === "step.finish" && event.part.finishReason === "length")) this.endLine()
        return false
      case "part.start":
      case "part.delta":
      case "part.end": {
        const { part } = event
        if (part.type !== "text") return false
        if (part.responses?.phase === "commentary") {
          if (event.type === "part.end") this.aside(part.text)
          return true
        }
        if (this.over) return true
        if (!this.parts.includes(part)) this.parts.push(part)
        const rest = this.text().slice(this.sent)
        if (this.sent > 0 || this.options.terminal || rest.length > REMARK) this.send(event.type === "part.end" ? rest : SAFE.exec(rest)?.[0] ?? "")
        return true
      }
      default:
        return false
    }
  }

  /** The run is over, or was stopped: what is in hand is all the answer there will be */
  end(): void {
    if (this.over) return
    this.send(this.text().slice(this.sent))
    this.endLine()
    this.over = true
  }

  private text(): string {
    return this.parts.map((part) => part.text).join("")
  }

  /** Something else follows, so this wasn't the answer. What is out already stays */
  private settle(): void {
    const text = this.text()
    if (this.sent > 0) this.send(text.slice(this.sent))
    else if (text.trim().length > 0) this.aside(text.trim())
    this.drop()
  }

  private drop(): void {
    this.endLine()
    this.parts = []
    this.sent = 0
  }

  /** Without the empty lines around it: those at the end go out with what follows them, if anything does */
  private send(text: string): void {
    const cut = text.trimEnd(), shown = this.sent === 0 ? cut.trimStart() : cut
    if (shown.length === 0) return
    if (this.sent === 0 && this.wrote) this.out.write("\n")
    this.sent += cut.length
    this.wrote = true
    if (this.markdown) {
      this.markdown.push(shown)
      this.lines(this.markdown.drain())
    } else {
      this.out.write(redact(shown))
      this.lineStart = false
    }
  }

  private endLine(): void {
    if (this.markdown) this.lines(this.markdown.end())
    else if (!this.lineStart) this.out.write("\n")
    this.lineStart = true
  }

  private lines(lines: string[]): void {
    for (const line of lines) this.out.write(`${redact(line)}\n`)
  }
}
