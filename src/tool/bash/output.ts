/**
 * Collecting and truncating command output.
 *
 * Three consumers, three budgets, don't merge them:
 *   - **The model**: the end, as much as its window allows (ContextLimits.bash). The rest
 *     stays on disk for it to dig through itself with grep / read. This is the only copy
 *     that enters the LLM context.
 *   - **Disk**: the full output, as it came. Once it passes the model's budget it switches
 *     to appending, so the file on disk is **always complete**.
 *   - **UI**: a 30KB rolling tail, only for live refresh, never enters the context.
 *
 * The ring buffer keeps more than the model's budget, because what a terminal would have
 * overwritten is taken out only at the end: a progress bar can be 100KB of frames and one
 * line of text.
 */
import { createWriteStream, type WriteStream } from "node:fs"
import { tail } from "../../util/truncate.ts"
import { outputFile, saveOutput } from "../fit.ts"

export const MAX_LINES = 2000
export const MAX_BYTES = 50 * 1024
const MIN_RING_BYTES = 100 * 1024
const UI_PREVIEW_CHARS = 30_000

export interface CollectResult {
  /** The text fed to the model (with the truncation note and on-disk path already added) */
  output: string
  /** The same without the note, for the screen */
  body: string
  truncated: boolean
  /** On-disk path of the full output; present only when truncation happened */
  outputPath?: string
}

export interface CollectOptions {
  lines?: number
  bytes?: number
  /** Write to the file from the first byte on, so that something else can follow it */
  follow?: boolean
}

export class OutputCollector {
  private chunks: Array<{ text: string; size: number }> = []
  private used = 0
  /** Full accumulation while nothing has been written to disk yet */
  private full = ""
  private fullBytes = 0
  private breaks = 0
  private sink: WriteStream | undefined
  private file: string | undefined
  private dropped = false
  private finished = false
  private readonly lines: number
  private readonly bytes: number

  constructor(private readonly id: string, options: CollectOptions = {}) {
    this.lines = options.lines ?? MAX_LINES
    this.bytes = options.bytes ?? MAX_BYTES
    if (options.follow) this.spill()
  }

  /** Where the output is being written. undefined = only in memory so far */
  get path(): string | undefined {
    return this.file
  }

  push(text: string): void {
    // What comes after the result was given would start a second file over the first
    if (text.length === 0 || this.finished) return
    const size = Buffer.byteLength(text, "utf8")
    for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) this.breaks++

    // ── Ring buffer (serves the final return) ──
    this.chunks.push({ text, size })
    this.used += size
    while (this.used > Math.max(MIN_RING_BYTES, this.bytes * 2) && this.chunks.length > 1) {
      this.used -= this.chunks.shift()!.size
      this.dropped = true
    }

    // ── To disk (serves "the full output") ──
    if (this.sink) {
      this.sink.write(text)
      return
    }
    this.full += text
    this.fullBytes += size
    if (this.fullBytes > this.bytes) this.spill()
  }

  /** Everything before the switch point is written in one go, then appended */
  private spill(): void {
    this.file = outputFile(`tool_${this.id}`)
    this.sink = createWriteStream(this.file, { flags: "w", mode: 0o600 })
    // A full disk must not end the program. The model still gets the end of the output
    this.sink.on("error", () => { this.file = undefined })
    if (this.full) this.sink.write(this.full)
    this.full = ""
  }

  /** The rolling tail for the UI. */
  livePreview(): string {
    const text = this.chunks.map((c) => c.text).join("")
    if (text.length <= UI_PREVIEW_CHARS) return text
    return "…\n\n" + text.slice(-UI_PREVIEW_CHARS)
  }

  async finish(): Promise<CollectResult> {
    this.finished = true
    const raw = this.chunks.map((c) => c.text).join("")
    const shown = lastPart(cleanOutput(raw), this.lines, this.bytes)
    if (this.sink) {
      const sink = this.sink
      await new Promise<void>((resolve) => { sink.once("error", () => resolve()); sink.end(() => resolve()) })
      this.sink = undefined
    }
    if (!this.dropped && !shown.cut) return { output: shown.text, body: shown.text, truncated: false }
    // Too many lines but not too many bytes → nothing was spilled along the way
    const file = this.file ?? saveOutput(`tool_${this.id}`, raw)
    return {
      output: `${cutNote(shown.text, this.breaks + (raw.endsWith("\n") ? 0 : 1), file)}\n${shown.text}`,
      body: shown.text,
      truncated: true,
      ...(file ? { outputPath: file } : {}),
    }
  }
}

/** The end of a text that is within both limits, from the start of a line where possible */
export function lastPart(full: string, maxLines: number, maxBytes: number): { text: string; cut: boolean } {
  // The break behind the last line is not a line of its own
  const text = full.replace(/\n$/, "")
  const trimmed = tail(text, maxLines, maxBytes)
  if (!trimmed.truncated) return { text: full, cut: false }
  const kept = trimmed.text, from = text.length - kept.length
  // Half a line at the top reads like a line. Only drop it if something is left
  const next = kept.indexOf("\n")
  const whole = from === 0 || text[from - 1] === "\n" || next === -1 || next === kept.length - 1
  return { text: whole ? kept : kept.slice(next + 1), cut: true }
}

export function cutNote(shown: string, total: number, file: string | undefined): string {
  const lines = shown.split("\n").length
  const what = total > 1 ? `Only the last ${lines} of ${total} lines are here.` : "Only the end of one very long line is here."
  return `[${what}${file ? ` Full output saved to: ${file}. Search it with grep, or read a part of it.` : ""}]`
}

/** Colours, cursor movement, window titles */
const ESCAPES = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[PX^_][^\u001b]*(?:\u001b\\)?|[ -/]*[0-~])/g

/**
 * What a terminal would show in the end: no colours, and of a line that was drawn over and
 * over only the last state. A download used to send the model a hundred frames of a bar.
 */
export function cleanOutput(raw: string): string {
  if (!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(raw)) return raw
  return raw
    .replace(ESCAPES, "")
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => {
      if (line.includes("\r")) line = line.split("\r").findLast((frame) => frame.trim() !== "") ?? ""
      while (/[^\b]\u0008/.test(line)) line = line.replace(/[^\b]\u0008/g, "")
      return line.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    })
    .join("\n")
}
