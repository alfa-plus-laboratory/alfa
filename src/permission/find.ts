/**
 * Which files a `find` hands on, for the user's rules: `find … -exec rm {} +`, `find … | xargs`.
 *
 * Only a lone `-name` counted here once, and every other condition was left out. ★ That made
 * the list too long, and a rule about `.env` refused `find . -name '*.ts' -not -path
 * './node_modules/*' | xargs wc -l`, in bypass too. So conditions on names, places and kinds
 * are applied, and for all others (sizes, times, `-regex`) the answer is that it can't be told:
 * such a file is no refusal but a question.
 */
import { basename, dirname, relative } from "node:path"
import { filesBelow, isFolder } from "./files.ts"

export interface Found {
  /** Handed on whatever happens, folders among them */
  sure: string[]
  /** Depends on something that shows only when it runs */
  perhaps: string[]
}

/** undefined = can't be told from here */
type Answer = boolean | undefined
/** `named` is the name as find sees it: the start as it was typed, and the rest */
interface Entry { path: string; named: string; depth: number; kind: "f" | "d" | "l" }
/** @param reached Is it asked for this file at all? Behind `-a` and `-o` that depends on what is in front */
type Test = (entry: Entry, reached: Answer, note: (action: number | "prune", reached: Answer) => void) => Answer

const VALUE = /^-(?:size|[acm]time|[acm]min|newer(?:[aBcm][aBcmt])?|[ac]newer|perm|user|group|[ug]id|links|inum|samefile|i?regex|regextype|used|xtype|fstype|i?lname|context|flags)$/
const ALONE = /^-(?:empty|readable|writable|executable|nouser|nogroup)$/
const GLOBAL = /^-(?:depth|d|mount|xdev|x|noleaf|daystart|warn|nowarn|follow|ignore_readdir_race)$/
const ACTION = /^-(?:print0?|ls|delete|exec(?:dir)?|ok(?:dir)?|fprint0?|fls|fprintf)$/

const both = (a: Answer, b: Answer): Answer => (a === false || b === false ? false : a === true && b === true ? true : undefined)

/**
 * @param args The words behind `find`, as it gets them
 * @param at Name → the places it may be
 * @returns undefined = it hands on something else, or has a word nobody here knows
 */
export function filesFound(args: readonly string[], at: (name: string) => string[]): Found | undefined {
  const all = args.filter((arg) => !/^-[HLP]$/.test(arg)), end = all.findIndex((arg) => /^[-(!)]/.test(arg))
  const starts = end < 0 ? all : all.slice(0, end), read = new Expression(end < 0 ? [] : all.slice(end))
  const test = read.whole()
  if (!test) return undefined
  const found: Found = { sure: [], perhaps: [] }
  for (const start of starts.length > 0 ? starts : ["."]) for (const top of at(start)) {
    const below = filesBelow(top)
    if (!below) return undefined
    const pruned = new Map<string, Answer>()
    const look = (path: string, kind: Entry["kind"]) => {
      const rest = relative(top, path), left = rest === "" ? false : pruned.get(dirname(path)), depth = rest === "" ? 0 : rest.split("/").length
      const seen = new Map<number | "prune", Answer>(), reached: Answer = left === false ? true : undefined
      if (left !== true && depth >= read.least && depth <= read.most) test({ path, named: rest === "" ? start : `${start.replace(/\/$/, "")}/${rest}`, depth, kind }, reached, (action, sure) => seen.set(action, sure))
      // With -depth, which -delete brings along, -prune does nothing
      if (kind === "d") pruned.set(path, left === true ? true : read.deepFirst || !seen.has("prune") ? left : seen.get("prune"))
      seen.delete("prune")
      if (seen.size > 0) (!read.stops && seen.size === read.actions && [...seen.values()].every(Boolean) ? found.sure : found.perhaps).push(path)
    }
    for (const folder of [...(isFolder(top) ? [top] : []), ...below.folders]) look(folder, "d")
    for (const file of below.files) if (!below.folders.has(file)) look(file, below.links.has(file) ? "l" : "f")
  }
  return found
}

class Expression {
  private at = 0
  actions = 0
  readonly deepFirst: boolean
  /** Before it has seen all files, maybe */
  readonly stops: boolean
  /** These two count for all of it, wherever they stand */
  least = 0
  most = Infinity

  constructor(private readonly words: readonly string[]) {
    this.deepFirst = words.some((word) => /^-(?:depth|d|delete)$/.test(word))
    this.stops = words.includes("-quit")
  }

  whole(): Test | undefined {
    const test = this.words.length === 0 ? (() => true) as Test : this.either()
    if (!test || this.at < this.words.length) return undefined
    if (this.actions > 0) return test
    this.actions = 1
    return (entry, reached, note) => {
      const answer = test(entry, reached, note)
      if (answer !== false) note(0, both(answer, reached))
      return answer
    }
  }

  private either(): Test | undefined {
    let left = this.every()
    while (left && /^-or?$/.test(this.words[this.at] ?? "")) {
      this.at++
      const first: Test = left, second = this.every()
      if (!second) return undefined
      left = (entry, reached, note) => {
        const answer = first(entry, reached, note)
        if (answer === true) return true
        const other = second(entry, answer === false ? reached : undefined, note)
        return answer === false || other === true ? other : undefined
      }
    }
    return left
  }

  private every(): Test | undefined {
    let left = this.one()
    while (left && this.at < this.words.length && !/^(?:-or?|\))$/.test(this.words[this.at]!)) {
      if (/^-a(?:nd)?$/.test(this.words[this.at]!)) this.at++
      const first: Test = left, second = this.one()
      if (!second) return undefined
      left = (entry, reached, note) => {
        const answer = first(entry, reached, note)
        return answer === false ? false : both(answer, second(entry, answer === true ? reached : undefined, note))
      }
    }
    return left
  }

  private one(): Test | undefined {
    const word = this.words[this.at++] ?? ""
    if (/^(?:!|-not)$/.test(word)) {
      const test = this.one()
      return test && ((entry, reached, note) => { const answer = test(entry, reached, note); return answer === undefined ? undefined : !answer })
    }
    if (word === "(") {
      const test = this.either()
      return test && this.words[this.at++] === ")" ? test : undefined
    }
    if (word === "-prune") { const last = this.isLast(); return (_, reached, note) => { note("prune", last ? reached : undefined); return true } }
    if (/^-(?:true|quit)$/.test(word) || GLOBAL.test(word)) return () => true
    if (word === "-false") return () => false
    if (ALONE.test(word)) return () => undefined
    if (ACTION.test(word)) return this.action(word)
    const value = this.words[this.at++]
    if (value === undefined) return undefined
    if (/^-i?(?:name|path|wholename)$/.test(word)) {
      const matches = pattern(value, word.startsWith("-i")), short = word.endsWith("name") && !word.endsWith("wholename")
      return ({ path, named, depth }) => matches(short ? basename(depth === 0 ? named : path) : named)
    }
    if (word === "-type") return ({ kind }) => value.split(",").includes(kind)
    if (/^-m(?:ax|in)depth$/.test(word)) { if (word === "-maxdepth") this.most = Number(value); else this.least = Number(value); return () => true }
    return VALUE.test(word) ? () => undefined : undefined
  }

  private action(word: string): Test {
    const action = this.actions++
    if (/^-f/.test(word)) this.at += word === "-fprintf" ? 2 : 1
    const runs = /^-(?:exec|ok)/.test(word)
    let answer: Answer = true
    if (runs) {
      while (this.at < this.words.length && this.words[this.at] !== ";" && !(this.words[this.at] === "+" && this.words[this.at - 1] === "{}")) this.at++
      // What the program says decides whether the rest is asked
      if (this.words[this.at++] !== "+") answer = undefined
    }
    const last = this.isLast()
    return (_, reached, note) => { note(action, last ? reached : undefined); return answer }
  }

  /** ★ GNU find asks for names first, whatever stands in front of them: `-print -name x` prints only x */
  private isLast(): boolean {
    const next = this.words[this.at]
    return next === undefined || /^(?:-or?|\))$/.test(next) || ACTION.test(next)
  }
}

/** A `*` goes over folders here, unlike in the shell. ⚠ Classes like `[[:alpha:]]` differ between programs, so from a bracket on it can't be told */
function pattern(glob: string, folded: boolean): (name: string) => Answer {
  const at = glob.search(/[[\\]/), known = at < 0 ? glob : glob.slice(0, at)
  const matcher = new RegExp(`^${known.replaceAll(/[.+^${}()|\]]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}${at < 0 ? "$" : ""}`, folded ? "sui" : "su")
  return (name) => (matcher.test(name) ? (at < 0 ? true : undefined) : false)
}
