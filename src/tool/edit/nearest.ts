/**
 * The place in a file that looks most like a text that isn't in it, for the error of edit.
 *
 * A model that only hears "not found" reads the file again or guesses a second time; one
 * that sees the lines copies them. ⚠ For showing only: applying the change there is what
 * replace.ts explains it doesn't do.
 */

export interface Closest {
  /** 1-based, inclusive */
  from: number
  to: number
  lines: string[]
  /** "text" = in its words, so it may well be another place that only looks like it */
  differs: "indentation" | "spacing" | "punctuation" | "text"
  /** Which side uses tabs, if that is the difference */
  tabs?: string
}

const MAX_SHOWN = 12
const MAX_LINE = 400
/** Beyond these, comparing line with line would take noticeable time */
const MAX_COMPARED = 20_000
const MAX_COMPARED_CHARS = 1_000

export function closest(content: string, wanted: string): Closest | undefined {
  const lines = content.split("\n"), search = trimBlank(wanted.split("\n"))
  if (search.length === 0) return undefined
  const at = block(lines, search) ?? similar(lines, search)
  if (!at) return undefined
  let { from, to } = at
  const whole = lines.slice(from, to + 1)
  if (whole.length > MAX_SHOWN) {
    // The first difference is what the model has to see
    const first = whole.findIndex((line, i) => line.trim() !== (search[i] ?? "").trim())
    from += Math.min(Math.max(0, first - 3), whole.length - MAX_SHOWN)
    to = from + MAX_SHOWN - 1
  }
  const equal = (same: (line: string) => string) => whole.length === search.length && whole.every((line, i) => same(line) === same(search[i]!))
  const words = (some: string[]) => some.join("\n").match(/[\p{L}\p{N}_]+/gu)?.join(" ")
  const differs = equal((line) => line.trim()) ? "indentation" : equal(squeeze) ? "spacing" : words(whole) === words(search) ? "punctuation" : "text"
  const tabs = differs === "indentation" ? tabNote(whole, search) : undefined
  return { from: from + 1, to: to + 1, lines: lines.slice(from, to + 1).map((line) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line)), differs, ...(tabs ? { tabs } : {}) }
}

/** As read prints them */
export function numbered(lines: readonly string[], from: number): string {
  return lines.map((line, i) => `${from + i}: ${line}`).join("\n")
}

const squeeze = (line: string) => line.trim().replace(/\s+/g, " ")

function trimBlank(lines: string[]): string[] {
  let from = 0, to = lines.length
  while (from < to && !lines[from]!.trim()) from++
  while (to > from && !lines[to - 1]!.trim()) to--
  return lines.slice(from, to)
}

/** Lines that are there word for word vote for where the text starts; most votes win */
function block(lines: string[], search: string[]): { from: number; to: number } | undefined {
  const places = new Map<string, number[]>()
  for (const [i, line] of lines.entries()) {
    const key = squeeze(line)
    // `}` and blank lines are everywhere and say nothing about where
    if (key.length < 3) continue
    const known = places.get(key)
    if (known) known.push(i)
    else places.set(key, [i])
  }
  const votes = new Map<number, number>()
  const hits: Array<{ i: number; at: number[] }> = []
  for (const [i, line] of search.entries()) {
    const at = places.get(squeeze(line))
    // A line that is there hundreds of times can't tell one place from another
    if (!at || at.length > 200) continue
    hits.push({ i, at })
    for (const place of at) votes.set(place - i, (votes.get(place - i) ?? 0) + 1)
  }
  const best = [...votes].toSorted((a, b) => b[1] - a[1] || a[0] - b[0])[0]
  if (!best) return undefined
  // Lines left out or made up shift the ones behind them, so both ends are looked up again
  const slack = Math.max(2, Math.ceil(search.length / 4)), start = best[0]
  const near = hits.flatMap(({ i, at }) => {
    const place = at.reduce((one, other) => (Math.abs(other - i - start) < Math.abs(one - i - start) ? other : one))
    return Math.abs(place - i - start) <= slack ? [{ i, place }] : []
  })
  const from = near[0]!.place - near[0]!.i, to = near.at(-1)!.place + (search.length - 1 - near.at(-1)!.i)
  return { from: Math.max(0, Math.min(from, start)), to: Math.min(lines.length - 1, Math.max(to, start + search.length - 1)) }
}

/** No line is there as it is: the one that shares most with the longest line wanted */
function similar(lines: string[], search: string[]): { from: number; to: number } | undefined {
  const at = search.reduce((best, line, i) => (line.trim().length > search[best]!.trim().length ? i : best), 0)
  const wanted = pairs(search[at]!)
  if (wanted.size < 3) return undefined
  let best = -1, score = 0.5
  for (const [i, line] of lines.slice(0, MAX_COMPARED).entries()) {
    if (line.length > MAX_COMPARED_CHARS) continue
    const have = pairs(line)
    if (have.size < 3) continue
    let shared = 0
    for (const pair of have) if (wanted.has(pair)) shared++
    const value = (2 * shared) / (have.size + wanted.size)
    if (value > score) [best, score] = [i, value]
  }
  if (best < 0) return undefined
  const from = Math.max(0, best - at)
  return { from, to: Math.min(lines.length - 1, from + search.length - 1) }
}

function pairs(line: string): Set<string> {
  const text = squeeze(line).slice(0, MAX_COMPARED_CHARS).toLowerCase(), out = new Set<string>()
  for (let i = 0; i + 1 < text.length; i++) out.add(text.slice(i, i + 2))
  return out
}

function tabNote(file: string[], search: string[]): string | undefined {
  const tabs = (lines: string[]) => lines.some((line) => /^ *\t/.test(line)), spaces = (lines: string[]) => lines.some((line) => /^ {2}/.test(line))
  if (tabs(file) && !tabs(search) && spaces(search)) return "tabs in the file, spaces in oldString"
  if (tabs(search) && !tabs(file) && spaces(file)) return "spaces in the file, tabs in oldString"
  return undefined
}
