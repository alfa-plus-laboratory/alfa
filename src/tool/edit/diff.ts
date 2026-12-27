/**
 * The diff of a change, for the terminal and for the permission question.
 *
 * ⚠ It **does not enter the model's context**: it travels in metadata. A diff tells the
 * model nothing new (it wrote the text itself), so it would only burn tokens.
 */
import { createTwoFilesPatch } from "diff"

export interface Change {
  patch: string
  additions: number
  deletions: number
}

/**
 * The search for the shortest diff takes quadratic time where little is shared: a file of
 * 6,000 lines rewritten from start to end held the whole program for 47 seconds.
 */
const DIFF_TIMEOUT_MS = 400

/** Both sides must be normalized to LF first, or the patch is all \r noise. */
export function describeChange(filePath: string, oldLF: string, newLF: string): Change {
  const patch = createTwoFilesPatch(filePath, filePath, oldLF, newLF, undefined, undefined, { timeout: DIFF_TIMEOUT_MS }) ?? wholePatch(filePath, oldLF, newLF)
  let additions = 0, deletions = 0
  const lines = patch.split("\n")
  for (const line of lines.slice(lines.findIndex((one) => one.startsWith("@@")) >>> 0)) {
    if (line.startsWith("+")) additions++
    else if (line.startsWith("-")) deletions++
  }
  return { patch: trimDiff(patch), additions, deletions }
}

/** Everything between the first and the last line that differs, as one piece */
function wholePatch(filePath: string, oldLF: string, newLF: string): string {
  const before = split(oldLF), after = split(newLF)
  let head = 0, tail = 0
  while (head < before.length && head < after.length && before[head] === after[head]) head++
  while (tail < before.length - head && tail < after.length - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++
  const from = Math.max(0, head - 3), left = Math.min(3, tail)
  const context = (lines: string[]) => lines.map((line) => ` ${line}`)
  const rows = (lines: string[]) => lines.length - tail + left - from
  return [
    `Index: ${filePath}`, "=".repeat(67), `--- ${filePath}`, `+++ ${filePath}`,
    `@@ -${from + 1},${rows(before)} +${from + 1},${rows(after)} @@`,
    ...context(before.slice(from, head)),
    ...before.slice(head, before.length - tail).map((line) => `-${line}`),
    ...after.slice(head, after.length - tail).map((line) => `+${line}`),
    ...context(before.slice(before.length - tail, before.length - tail + left)),
    "",
  ].join("\n")
}

function split(text: string): string[] {
  const lines = text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  return lines
}

/**
 * Uniform dedent: when the content lines share a deep common indent, they get squeezed out
 * of sight in the terminal. Only content lines (starting with + / - / space) are touched;
 * @@ / Index: / === lines are left alone.
 */
export function trimDiff(patch: string): string {
  const lines = patch.split("\n")
  const isContent = (line: string) =>
    (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) &&
    !line.startsWith("---") &&
    !line.startsWith("+++")

  let min = Infinity
  for (const line of lines) {
    if (!isContent(line)) continue
    const body = line.slice(1)
    if (body.trim().length === 0) continue
    min = Math.min(min, body.length - body.trimStart().length)
  }
  if (min === Infinity || min === 0) return patch

  return lines.map((line) => (isContent(line) ? line[0]! + line.slice(1).slice(min) : line)).join("\n")
}

/** Short preview for the terminal / approval card: caps line count and per-line length. */
export function renderDiffPreview(patch: string, maxLines = 40, maxLineChars = 240): string {
  const lines = patch.split("\n").filter((l) => !l.startsWith("Index:") && !l.startsWith("==="))
  const clipped = lines.slice(0, maxLines).map((l) => (l.length > maxLineChars ? l.slice(0, maxLineChars) + "…" : l))
  if (lines.length > maxLines) clipped.push(`… ${lines.length - maxLines} more lines`)
  return clipped.join("\n")
}
