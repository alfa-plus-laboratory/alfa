/**
 * The files that a sed script names. `w x` and `s/a/b/w x` write one, `r x` reads one, and `e`
 * runs a command, in the middle of a text that is otherwise about lines.
 *
 * Looking for a `w` with a name behind it took parts of words and of patterns for commands,
 * and missed `w.git/hooks/x`, because the blank isn't needed. So the script is read, as far as
 * it goes. ⚠ Not for what may run without a review: there only `sed -n '10,20p'` counts.
 */
export interface SedTouches {
  reads: string[]
  writes: string[]
  /** False = it runs a command, or has something in it that isn't understood */
  known: boolean
}

const ADDRESS = /(?:\d+(?:~\d+)?|\$|[+~]\d+|\/(?:\\[\s\S]|[^\\/\n])*\/[IM]*|\\([^\n])(?:\\[\s\S]|(?!\1)[^\\\n])*\1[IM]*)/y
const TWO_PARTS = /([^\\\n])((?:\\[\s\S]|(?!\1)[^\\])*)\1(?:\\[\s\S]|(?!\1)[^\\])*\1/y
/** `s/[/]…`: GNU ends the pattern at the slash in the brackets, and BSD doesn't */
const OPEN_BRACKET = /\[\^?\]?[^\]]*$/

export function sedTouches(script: string): SedTouches {
  const found: SedTouches = { reads: [], writes: [], known: true }
  let at = 0
  const take = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at
    const text = pattern.exec(script)?.[0]
    if (text !== undefined) at = pattern.lastIndex
    return text
  }
  const name = () => (take(/[^\n]*/y) ?? "").trim()
  const unknown = () => { found.known = false; return found }
  for (;;) {
    take(/(?:[\s;{}]|#[^\n]*)*/y)
    if (at >= script.length) return found
    if (take(ADDRESS) !== undefined && take(/\s*,\s*/y) !== undefined && take(ADDRESS) === undefined) return unknown()
    take(/[\s!]*/y)
    const command = script[at++] ?? ""
    if (command === "{") continue
    if (/^[dDgGhHnNpPxz=F]$/.test(command)) take(/[ \t]*/y)
    else if (command === "s" || command === "y") {
      TWO_PARTS.lastIndex = at
      const pattern = TWO_PARTS.exec(script)?.[2]
      if (pattern === undefined || OPEN_BRACKET.test(pattern)) return unknown()
      at = TWO_PARTS.lastIndex
      if (command === "s") {
        take(/[gpiImM\d]*/y)
        if (script[at] === "w") { at++; found.writes.push(name()) }
      }
    } else if (command === "w" || command === "W") found.writes.push(name())
    else if (command === "r" || command === "R") found.reads.push(name())
    // The text goes on in the next line behind a backslash
    else if (/^[aic]$/.test(command)) take(/(?:\\[\s\S]|[^\\\n])*/y)
    // Where the name of a place ends differs between the systems, so nothing may stand behind it
    else if (/^[btT:]$/.test(command)) { if (take(/[ \t]*[\w.-]*[ \t]*(?=[;\n}]|$)/y) === undefined) return unknown() }
    else if (/^[qQlL]$/.test(command)) take(/[ \t]*\d*/y)
    else return unknown()
    if (at < script.length && !/[\s;}#]/.test(script[at]!)) return unknown()
  }
}
