/**
 * The files a command names, for the user's rules about reading and editing.
 *
 * ★ A fixed list of everyday programs and the plain words behind them. What a program does by
 *   itself is not in here, and what isn't in here is no question either: a formatter, an archive
 *   and a compiler touch files that their line doesn't name, and the tables that tried to tell
 *   which refused `black .` to everybody with a rule about `.env`. docs/terminal.md has the list.
 */
import type { Word } from "../tool/bash/parse.ts"
import { programOf } from "./inside.ts"

export interface Named {
  reads: Word[]
  writes: Word[]
  /** A folder that `from` goes into, or a new name for it */
  into?: { place: Word; from: Word[] }
}

interface Program {
  does: "reads" | "writes"
  /** Letters of options whose value is the next word. Whoever adds a program looks them up: a value taken for a file refuses too much */
  values?: string
  /** Its own long options that may have their value in the next word, next to those of LONG_VALUE */
  long?: RegExp
  /** The first word is no file but a pattern or a piece of code, unless an option with one of these letters brings it along */
  code?: string
}
const reads = (values = "", code?: string): Program => ({ does: "reads", values, ...(code === undefined ? {} : { code }) })
const writes = (values = "", code?: string): Program => ({ does: "writes", values, ...(code === undefined ? {} : { code }) })
const grep = reads("ABCDdefm", "ef")

const PROGRAMS: Record<string, Program> = {
  cat: reads(), head: reads("cn"), tail: reads("cns"), less: reads("jkopPTtxyz"), more: reads("n"), nl: reads("bdfhilnsvw"), tac: reads("s"), wc: reads(),
  grep, egrep: grep, fgrep: grep, rg: { ...reads("ABCEMTdefgjmrt", "ef"), long: /^--(?:colors?|sortr?|max-(?:columns|filesize)|threads|replace|engine|encoding|type-(?:add|clear)|(?:field-)?context-separator|pre(?:-glob)?)$/ }, sed: reads("efl", "ef"), awk: reads("Fv", "f"), jq: reads("L", "f"),
  sort: reads("kotST"), uniq: reads("fsw"), cut: reads("bcdf"), diff: reads("CFILUWx"), cmp: reads("in"), xxd: reads("cglos"), od: reads("AjNSt"),
  strings: reads("ent"), base64: reads("w"), bat: reads("Hlmr"), source: reads(), ".": reads(),
  rm: writes(), mv: writes("St"), cp: writes("St"), ln: writes("St"), install: writes("gmoSt"), tee: writes(), touch: writes("drt"), truncate: writes("rs"), chmod: writes(), chown: writes(),
  perl: writes("eE", "eE"),
}
/** Long options that may have their value in the next word */
const LONG_VALUE = /^--(?:regexp|file|from-file|expression|(?:in|ex)clude(?:-dir|-from)?|i?glob|type(?:-not)?|max-(?:count|depth)|(?:(?:after|before)-)?context|lines|line-range|bytes|delimiter|fields?(?:-separator)?|key|suffix|mode|owner|group|reference|date|size|language|indent)$/
const CODE_OPTION = /^--(?:regexp|file|from-file|expression)(?:=|$)/
/** `sed -i`, `sed -Ei.bak`, `perl -0pi` */
const IN_PLACE: Record<string, RegExp> = { sed: /^(?:-[Enrsuz]*i|--in-place)/, perl: /^-[0-9alnpsw]*i/ }

export function filesNamed([first, ...rest]: readonly Word[]): Named {
  const found: Named = { reads: [], writes: [] }, name = (first && programOf(first)) ?? ""
  if (name === "dd") { found.writes = rest.filter(({ text }) => text.startsWith("of=")).map((word) => behind(word, 3)); return found }
  const program = Object.hasOwn(PROGRAMS, name) ? PROGRAMS[name]! : undefined
  const inPlace = Object.hasOwn(IN_PLACE, name) && rest.some(({ text }) => IN_PLACE[name]!.test(text))
  // Of perl only this use is one everybody knows
  if (!program || (name === "perl" && !inPlace)) return found
  const copies = /^(?:cp|mv|ln|install)$/.test(name), { files, target } = operands(rest, program, copies)
  // `sed -i '' s/a/b/ x`, as macOS wants it
  if (inPlace && (files[0]?.text === "" || (files.length > 2 && /^\.\w+$/.test(files[0]!.text)))) files.shift()
  if (program.code !== undefined && !rest.some(({ text }) => CODE_OPTION.test(text) || new RegExp(`^-[a-zA-Z0-9]*[${program.code}]`).test(text))) files.shift()
  if (copies) {
    const place = target ?? (files.length > 1 ? files.pop() : undefined)
    if (name !== "install") found.reads = files
    if (name === "mv") found.writes = files
    if (place) found.into = { place, from: files }
  } else found[inPlace ? "writes" : program.does] = files
  return found
}

/** The words that are neither an option nor the value of one */
function operands(words: readonly Word[], { values = "", long }: Program, copies: boolean): { files: Word[]; target?: Word } {
  const files: Word[] = []
  let target: Word | undefined
  for (let at = 0; at < words.length; at++) {
    const word = words[at]!, { text } = word
    if (text === "--") { files.push(...words.slice(at + 1)); break }
    if (!/^-./.test(text)) { files.push(word); continue }
    // For cp and mv: the folder comes first
    if (/^--target-directory/.test(text)) { target = text.includes("=") ? behind(word, text.indexOf("=") + 1) : words[++at]; continue }
    // `jq --arg name value`
    if (/^--(?:arg|argjson|slurpfile|rawfile)$/.test(text)) at += 2
    else if (LONG_VALUE.test(text) || long?.test(text)) at++
    // The first letter that takes a value has what stands behind it in the word. `xxd -ps` is one option
    else if (!text.startsWith("--") && text !== "-ps" && [...text].findIndex((letter, place) => place > 0 && values.includes(letter)) === text.length - 1) { at++; if (copies && text.endsWith("t")) target = words[at] }
  }
  return { files, ...(target ? { target } : {}) }
}

/** What stands behind the first letters of a word */
function behind(word: Word, letters: number): Word {
  const [first, ...parts] = word.parts, text = first && "text" in first ? first.text.slice(letters) : ""
  return { ...word, text: word.text.slice(letters), parts: [{ text }, ...parts] }
}
