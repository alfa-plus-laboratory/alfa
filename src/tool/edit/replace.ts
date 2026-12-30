/**
 * Finding the text to replace — the heart of the edit tool, a pure function without IO.
 *
 * The model copies a piece of the file back, and what goes wrong is mostly white space:
 * the common indentation left out, blank lines around the piece, runs of spaces tidied up.
 * Sending it back for that costs a whole round trip, so those three are matched anyway.
 *
 * ★ What is matched loosely has to be put right, and said:
 *   - newString was written in oldString's indentation, so it gets the same shift. Inserted
 *     as it was, a Python method body lost its eight spaces and the model read "applied
 *     successfully". Where the shift isn't clear, nothing is changed.
 *   - Nothing but white space may differ. There used to be a level that took a block with
 *     the same first and last line and a similar middle. It deleted two lines the model had
 *     left out, and took `allowDelete(id)` for `allowUpdate(id)`. Similarity is now only
 *     used to show the closest place in the error (nearest.ts), so the next call is exact.
 */
import { closest, numbered, type Closest } from "./nearest.ts"

/** Where a change landed, and what was done to make it fit */
export interface ReplaceResult {
  content: string
  /** How oldString was found */
  match: "exact" | "indentation" | "spacing"
  replacements: number
  /** First and last changed line of `content`, 1-based */
  lines: { from: number; to: number }
  /** Set when newString was not taken as it was: what was done to it, for the model */
  fitted?: string
}

/** The text isn't there, or isn't there once. Counts as a failed edit (tool/edit.ts) */
export class NoMatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "NoMatchError"
  }
}

export const IDENTICAL = "Nothing changed: oldString and newString are the same. If the file already says what you want, go on."

export function replace(content: string, oldString: string, newString: string, options: { replaceAll?: boolean; path?: string } = {}): ReplaceResult {
  const path = options.path ?? "the file"
  if (oldString === newString) throw new Error(IDENTICAL)
  if (oldString === "") {
    throw new Error(`Nothing changed: ${path} exists, and an empty oldString only creates a new file. Give the text to replace, or use write to replace the whole file.`)
  }

  const exact = offsets(content, oldString)
  if (exact.length === 1 || (exact.length > 1 && options.replaceAll)) {
    const from = lineAt(content, exact[0]!)
    // ⚠ Not content.replaceAll(old, new): there `$$`, `$&` and `$'` in newString are patterns
    const next = content.split(oldString).join(newString)
    // A line break at the end belongs to the line before it
    const last = exact.length === 1 ? from + lineCount(newString.replace(/\n$/, "")) - 1 : lineAt(next, next.length - (content.length - exact.at(-1)! - oldString.length))
    return { content: next, match: "exact", replacements: exact.length, lines: { from, to: Math.max(from, last) } }
  }
  if (exact.length > 1) throw several(path, exact.map((at) => lineAt(content, at)))

  // Nothing but white space has no text to hold on to: every blank line would match
  if (oldString.trim() === "") throw new NoMatchError(`Nothing changed: oldString is only white space, and ${path} has none like it.`)

  const found = loose(content, oldString, newString)
  if (found.length > 1) {
    throw new NoMatchError(`Nothing changed: oldString is not in ${path} as it is, but ${found.length} places differ from it only in white space, at lines ${list(found.map((one) => one.line))}. Read them and copy the one you mean exactly.`)
  }
  const only = found[0]
  // Loosely matched, "all" would mean the ones that happen to be indented alike
  if (!only || only.text === undefined || options.replaceAll) throw missing(path, content, oldString)
  if (content.slice(only.at, only.at + only.length) === only.text) throw new Error(IDENTICAL)
  return {
    content: content.slice(0, only.at) + only.text + content.slice(only.at + only.length),
    match: only.match,
    replacements: 1,
    lines: { from: only.line, to: only.line + Math.max(0, lineCount(only.text.replace(/\n$/, "")) - 1) },
    ...(only.fitted ? { fitted: only.fitted } : {}),
  }
}

function several(path: string, lines: number[]): NoMatchError {
  return new NoMatchError(
    `Nothing changed: oldString occurs ${lines.length} times in ${path}, at lines ${list(lines)}. To change one, add the line above or below it to oldString and newString. To change all, set replaceAll to true.`,
  )
}

function list(lines: number[]): string {
  const shown = lines.slice(0, 10), more = lines.length - shown.length
  return more > 0 ? `${shown.join(", ")} and ${more} more` : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`
}

function missing(path: string, content: string, oldString: string): NoMatchError {
  const near = closest(content, oldString)
  if (!near) return new NoMatchError(`Nothing changed: oldString is not in ${path}, and nothing there looks like it. Read the file again; this may be the wrong file.`)
  const at = near.from === near.to ? `line ${near.from}` : `lines ${near.from}-${near.to}`
  // ★ The order to copy only where it can be no other place. For a missing getUserByName the
  //   closest was getUserById, and a model that does as it is told replaces that one
  const sure = near.differs !== "text"
  return new NoMatchError([
    `Nothing changed: oldString is not in ${path}. ${sure ? "The closest" : "Similar"} text is at ${at}:`,
    numbered(near.lines, near.from),
    sure
      ? `Copy oldString from there exactly, without the numbers.${whiteSpaceNote(near)}`
      : "If that is the place you mean, copy oldString from there exactly, without the numbers. If not, look for the right one with grep; it may be in another file.",
  ].join("\n"))
}

function whiteSpaceNote(near: Closest): string {
  if (near.differs === "spacing") return " Only the white space differs."
  return near.differs === "indentation" ? ` Only the indentation differs${near.tabs ? ` (${near.tabs})` : ""}.` : ""
}

// ─────────────────────────────────────────────── white space

interface Place {
  /** Offset and length of the matched text in the content */
  at: number
  length: number
  line: number
  match: "indentation" | "spacing"
  /** What to put there. undefined = found, but how newString should be indented is unclear */
  text: string | undefined
  fitted?: string
}

/**
 * Places that equal oldString but for white space: first line by line without their ends,
 * then with inner runs of white space taken as one, then as a piece of a single line.
 */
function loose(content: string, oldString: string, newString: string): Place[] {
  // Blank lines around the piece are the model's; those of newString go with them
  const old = strip(oldString), next = strip(newString)
  const wanted = old.body.split("\n"), lines = content.split("\n")
  const newBody = next.body === "" ? newString.trim() === "" ? "" : newString : next.body
  for (const [match, same] of [["indentation", (line: string) => line.trim()], ["spacing", squeeze]] as const) {
    const places = windows(lines, wanted, same)
    if (places.length === 0) continue
    return places.map((index) => {
      const block = lines.slice(index, index + wanted.length)
      const fit = newBody === "" ? { text: "" } : reindent(block, wanted, newBody)
      let at = 0
      for (let i = 0; i < index; i++) at += lines[i]!.length + 1
      let length = block.join("\n").length
      // Text that goes away with its line break takes the line with it
      if (newBody === "" && old.after.includes("\n") && content[at + length] === "\n") length++
      return { at, length, line: index + 1, match, text: fit?.text, ...(fit?.said ? { fitted: fit.said } : {}) }
    })
  }
  return wanted.length === 1 ? inLine(lines, wanted[0]!, newBody) : []
}

/** Blank lines at both ends, taken off. `body` keeps the indentation of its first line */
function strip(text: string): { body: string; after: string } {
  const head = /^(?:[ \t]*\n)+/.exec(text)?.[0].length ?? 0
  const body = text.slice(head).replace(/(?:\n[ \t]*)+$/, "")
  return { body, after: text.slice(head + body.length) }
}

function squeeze(line: string): string {
  return line.trim().replace(/\s+/g, " ")
}

function windows(lines: string[], wanted: string[], same: (line: string) => string): number[] {
  const have = lines.map(same), want = wanted.map(same)
  const out: number[] = []
  for (let i = 0; i + want.length <= have.length; i++) {
    if (want.every((line, at) => have[i + at] === line)) out.push(i)
  }
  return out
}

/** `foo( a, b )` inside a longer line that has other spaces between the same words */
function inLine(lines: string[], wanted: string, newString: string): Place[] {
  const words = wanted.trim().split(/\s+/)
  if (words.length < 2) return []
  const pattern = new RegExp(words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"), "g")
  const out: Place[] = []
  let at = 0
  for (const [index, line] of lines.entries()) {
    for (const hit of line.matchAll(pattern)) {
      out.push({ at: at + hit.index, length: hit[0].length, line: index + 1, match: "spacing", text: newString.trim() })
    }
    at += line.length + 1
  }
  return out
}

const lead = (line: string) => /^[ \t]*/.exec(line)![0]

/**
 * newString, moved from the indentation of oldString to that of the file.
 *
 * If all lines are off by the same amount, everything moves by it. If they are off by the
 * same factor (2 spaces per level where the file has 4, spaces where it has tabs), it is
 * scaled. undefined = neither, so it can't be told what newString should look like.
 */
function reindent(file: string[], old: string[], newString: string): { text: string; said?: string } | undefined {
  const pairs = file.flatMap((line, at) => (line.trim() ? [{ have: lead(line), said: lead(old[at]!) }] : []))
  if (pairs.every((pair) => pair.have === pair.said)) return { text: newString }
  const lines = newString.split("\n")
  const first = lines.find((line) => line.trim())!
  // Only oldString was off: newString is already written the way the file is
  if (lead(first) === pairs[0]!.have && lead(first) !== pairs[0]!.said) return { text: newString }

  const move = (to: (indent: string) => string | undefined): string | undefined => {
    const moved = lines.map((line) => {
      if (!line.trim()) return line
      const indent = to(lead(line))
      return indent === undefined ? undefined : indent + line.slice(lead(line).length)
    })
    return moved.includes(undefined) ? undefined : moved.join("\n")
  }

  const { have, said } = pairs[0]!
  if (have.endsWith(said)) {
    const more = have.slice(0, have.length - said.length)
    if (more && pairs.every((pair) => pair.have === more + pair.said)) return { text: move((indent) => more + indent)!, said: `was indented by ${amount(more)} more` }
  } else if (said.endsWith(have)) {
    const less = said.slice(0, said.length - have.length)
    if (pairs.every((pair) => pair.said === less + pair.have)) {
      const text = move((indent) => (indent.startsWith(less) ? indent.slice(less.length) : undefined))
      return text === undefined ? undefined : { text, said: `was indented by ${amount(less)} less` }
    }
  }
  const deepest = pairs.reduce((one, other) => (other.said.length > one.said.length ? other : one))
  const unit = deepest.have[0], ratio = deepest.have.length / deepest.said.length
  if (!unit || !Number.isFinite(ratio)) return undefined
  const scale = (indent: string) => (Number.isInteger(indent.length * ratio) ? unit.repeat(indent.length * ratio) : undefined)
  if (!pairs.every((pair) => scale(pair.said) === pair.have)) return undefined
  const text = move(scale)
  return text === undefined ? undefined : { text, said: "was indented" }
}

function amount(indent: string): string {
  const tabs = indent.split("\t").length - 1, spaces = indent.length - tabs
  return [tabs ? `${tabs} tab${tabs === 1 ? "" : "s"}` : "", spaces ? `${spaces} space${spaces === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ")
}

// ─────────────────────────────────────────────── positions

function offsets(content: string, search: string): number[] {
  const out: number[] = []
  for (let at = content.indexOf(search); at !== -1; at = content.indexOf(search, at + search.length)) out.push(at)
  return out
}

function lineAt(content: string, offset: number): number {
  let line = 1
  for (let at = content.indexOf("\n"); at !== -1 && at < offset; at = content.indexOf("\n", at + 1)) line++
  return line
}

function lineCount(text: string): number {
  return text.split("\n").length
}
