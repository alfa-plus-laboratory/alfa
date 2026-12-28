/**
 * What a command runs besides itself, for the user's rules: `sudo rm x`, `sh -c 'rm x'`,
 * `find … -exec rm {} +` and `uv run rm x` are all an `rm x`.
 *
 * ⚠ Only for rules that refuse or ask. Which word belongs to the wrapper (`sudo -u bob rm x`,
 *   `timeout 5 rm x`) isn't known, so every ending of the line counts. That may ask once too
 *   often, and must never allow anything.
 */
import type { ShellCommand, Word } from "../tool/bash/parse.ts"
import { baseName, INDIRECT_EXEC, isPlain, scan, SHELL_RUNNERS } from "../tool/bash/scan.ts"

const WRAPPERS: ReadonlySet<string> = new Set([
  ...INDIRECT_EXEC, "time", "busybox", "toybox", "taskset", "chrt", "strace", "ltrace", "script", "systemd-run", "runuser", "setpriv", "caffeinate", "alias",
])
/** They take a text for a shell after `-c`, like the shells do */
const WITH_SCRIPT: ReadonlySet<string> = new Set([...SHELL_RUNNERS, "su", "runuser", "flock", "script"])

/** How many words in front only say which environment the program behind them runs in */
export function runnerWords(texts: readonly string[]): number {
  const found = /^(?:(?:npx|pnpx|bunx|uvx)(?= |$)|(?:(?:uv|poetry|pipenv|pdm|hatch|rye) run|(?:npm|pnpm|yarn|bundle|bun) (?:exec|dlx|x))(?= |$))/.exec(texts.slice(0, 2).join(" "))
  return found ? found[0].split(" ").length : 0
}

export interface Inside {
  /** The command as written, and every command it may start */
  words: Word[][]
  /** It gives a shell a text that can't be read from here */
  unread: boolean
}

export function inside(command: ShellCommand, depth = 0): Inside & { scripts: ShellCommand[] } {
  const out = { words: [] as Word[][], scripts: [] as ShellCommand[], unread: depth > 4 }
  if (out.unread) return out
  /** @param sure A shell runs it for certain, so not being able to read it counts */
  const script = (word: Word | undefined, sure: boolean) => {
    if (!word) return
    const read = scan(word.text)
    out.scripts.push(...read.commands)
    if (sure && !(read.complete && word.parts.every((part) => "text" in part || ("variable" in part && /^(?:HOME|PWD)$/.test(part.variable))))) out.unread = true
  }
  /** `direct`: nothing but wrappers and their options in front, so this is the program that runs */
  const queue = [{ words: /^(?:xargs|parallel)$/.test(baseName(command.words[0]?.text ?? "")) ? [...command.words, FROM_STDIN] : command.words, behind: false, direct: true, option: false }]
  for (const { words, behind, direct, option } of queue) {
    if (words.length === 0) continue
    if (queue.length > 400) { out.unread = true; break }
    out.words.push(words)
    const texts = words.map((word) => word.text), name = baseName(texts[0]!), rest = words.slice(1)
    const wraps = WRAPPERS.has(name) || runnerWords(texts) > 0
    if (behind || wraps) queue.push({ words: rest, behind: true, direct: direct && (wraps || option || /^-|^\d|=/.test(texts[0]!)), option: texts[0]!.startsWith("-") })
    if (name === "find") texts.forEach((text, at) => { if (/^-(?:exec|ok)(?:dir)?$/.test(text)) queue.push({ words: words.slice(at + 1), behind: false, direct: true, option: false }) })
    if (name === "eval") script(joined(rest), true)
    else if (name === "trap") script(rest[0], true)
    // `watch 'git push'`, `env -S 'git push'`, `alias p='git push'`
    else if (wraps) for (const word of rest) if (name === "alias" || /\s/.test(word.text)) script(name === "alias" ? { ...word, text: word.text.replace(/^[^=]*=/, "") } : word, false)
    if (!WITH_SCRIPT.has(name)) continue
    const at = texts.findIndex((text) => /^-[a-z]*c$/.test(text)), after = rest.slice(Math.max(0, at)).filter((word) => !/^[-+]/.test(word.text))
    if (at > 0) for (const word of new Set([after[0], after.find((each) => /\s/.test(each.text))])) script(word, true)
    // Without a file it reads its commands from the pipe in front of it
    else if (direct && SHELL_RUNNERS.has(name) && !texts.includes("--version") && (after.length === 0 || texts.includes("-s") || /^\/dev\/(?:stdin|fd\/0)$/.test(after[0]!.text))) out.unread = true
  }
  return out
}

/** What `xargs` puts behind the command it is given */
const FROM_STDIN: Word = { raw: "", text: "", parts: [{ hidden: "", bare: true }], literal: false, glob: false, quoted: false }

function joined(words: Word[]): Word | undefined {
  return words[0] && { ...words[0], text: words.map((word) => word.text).join(" "), parts: words.flatMap((word) => word.parts) }
}

/** The same with the commands in those texts, and in the texts in them */
export function allInside(command: ShellCommand, depth = 0): Inside {
  const { words, scripts, unread } = inside(command, depth), deeper = scripts.map((each) => allInside(each, depth + 1))
  return { words: [...words, ...deeper.flatMap((each) => each.words)], unread: unread || deeper.some((each) => each.unread) }
}

/**
 * The ways to write one command that a rule may have been written for. ★ `git -C dir push` is
 * a `git push`: options in front of the subcommand go, with the next word and without it,
 * because which of them take a value isn't known.
 */
export function spellings(words: readonly Word[]): string[] {
  const texts = words.map((word) => word.text), name = baseName(texts[0] ?? "")
  const starts = new Set([1])
  for (const at of starts) if (at < 40 && texts[at]?.startsWith("-")) starts.add(at + 1).add(at + 2)
  return [words.map((word) => word.raw).join(" "), texts.join(" "), ...[...starts].filter((at) => at <= texts.length).map((at) => [name, ...texts.slice(at)].join(" "))].map((text) => text.trimEnd())
}

/**
 * Could the command be one the rule is about, if the parts nobody can read here were the right
 * ones? `X=rm; $X file` for `rm *`, `git $sub origin` for `git push *`.
 */
export function mayBe(words: readonly Word[], specifier: string): boolean {
  if (words.every(isPlain)) return false
  const [fixed = "", ...rest] = specifier.split("*"), wanted = fixed.split(/\s+/).filter(Boolean)
  // The last one goes on in the wildcard: `git push*`
  if (rest.length > 0 && !/(?:^|\s)$/.test(fixed)) wanted.pop()
  const further = rest.join("").trim() !== ""
  const from = (want: number, at: number, hidden: boolean): boolean => {
    if (want === wanted.length) return hidden || (further && words.slice(at).some((word) => !isPlain(word)))
    // So many words that can be none: the search would take longer than the answer is worth
    if (at > 30) return hidden
    const word = words[at]
    if (!word) return false
    if (isPlain(word)) return (at === 0 ? baseName(word.text) : word.text) === wanted[want] ? from(want + 1, at + 1, hidden) : at > 0 && word.text.startsWith("-") && want < 2 && (from(want, at + 1, hidden) || from(want, at + 2, hidden))
    return from(want + 1, at + 1, true) || (several(word) && (from(want + 1, at, true) || from(want, at + 1, true)))
  }
  return from(0, 0, false)
}

/** One word of the text that may be none or many for the program */
function several(word: Word): boolean {
  return word.glob || word.parts.some((part) => !("text" in part) && (part.bare === true || ("variable" in part && "@*".includes(part.variable)) || ("hidden" in part && part.hidden === "")))
}
