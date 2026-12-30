/**
 * File patterns the way models write them.
 *
 * ★ What a pattern leaves out must be what its author meant to leave out. `*.ts,*.tsx`, `.ts`,
 *   `!*.md` and the folder `app/[id]` of a web framework all matched nothing, and a model takes
 *   "no match" as proof that the code isn't there.
 */
import { oneForm } from "./guard.ts"

export interface PathGlob {
  match(path: string): boolean
  /** Can anything below this folder match? What can't need not be looked at */
  into(folder: string): boolean
  /** The patterns, if each is only about the name of a file and nothing is excluded */
  names?: string[]
}

/** @param anyDepth A pattern without a slash counts in every folder, as ripgrep has it */
export function pathGlob(text: string, options: { anyDepth?: boolean } = {}): PathGlob {
  const wanted: string[] = [], unwanted: string[] = []
  for (const part of split(oneForm(text))) {
    const not = part.startsWith("!"), pattern = part.slice(not ? 1 : 0).replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "/**")
    if (pattern) (not ? unwanted : wanted).push(pattern, ...(/^\.\w+$/.test(pattern) ? [`*${pattern}`] : []))
  }
  const place = (pattern: string) => (options.anyDepth && !pattern.includes("/") ? `**/${pattern}` : pattern)
  const all = (patterns: string[]) => patterns.map(place).flatMap(readings)
  const yes = all(wanted.length > 0 || unwanted.length === 0 ? wanted : ["**"]), no = all(unwanted).map((pattern) => new Bun.Glob(pattern))
  const globs = yes.map((pattern) => new Bun.Glob(pattern)), folders = yes.map(foldersOf)
  const plain = wanted.map((pattern) => pattern.replace(/^(?:\*\*\/)+/, ""))
  return {
    match: (name) => { const path = oneForm(name); return globs.some((glob) => glob.match(path)) && !no.some((glob) => glob.match(path)) },
    into: (folder) => folders.some((reaches) => reaches(oneForm(folder))),
    ...(options.anyDepth && no.length === 0 && plain.every((pattern) => !pattern.includes("/")) ? { names: plain.flatMap(readings) } : {}),
  }
}

/** At commas; at spaces only where every piece is a pattern, because a name may have one */
function split(text: string): string[] {
  const outside = (separator: string) => new RegExp(`${separator}(?![^{]*\\})`)
  const parts = text.split(outside(",")).map((part) => part.trim())
  const words = parts.flatMap((part) => part.split(outside("\\s+")))
  return (words.every((word) => /^[.!]|\*/.test(word)) ? words : parts).filter(Boolean)
}

/** Brackets are a set of characters, or the name of a folder: `app/[id]/page.tsx` */
function readings(pattern: string): string[] {
  return pattern.includes("[") ? [pattern, pattern.replace(/[[\]]/g, "\\$&")] : [pattern]
}

function foldersOf(pattern: string): (folder: string) => boolean {
  // `{a/b,c}` has no one depth
  if (/\{[^}]*\//.test(pattern)) return () => true
  const parts = pattern.split("/").map((part) => (part.includes("**") ? undefined : new Bun.Glob(part)))
  return (folder) => {
    for (const [at, name] of folder.split("/").entries()) {
      if (at >= parts.length - 1) return parts[at] === undefined && at < parts.length
      if (parts[at] === undefined) return true
      if (!parts[at].match(name)) return false
    }
    return true
  }
}
