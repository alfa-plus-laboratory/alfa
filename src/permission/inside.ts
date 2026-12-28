/**
 * What a command runs besides itself, for the user's rules: `sudo rm x`, `sh -c 'rm x'`,
 * `find … -exec rm {} +` and `uv run rm x` are all an `rm x`.
 *
 * ⚠ Only for rules that refuse or ask. Which word belongs to the wrapper (`sudo -u bob rm x`,
 *   `timeout 5 rm x`) isn't known, so every ending of the line counts. That may ask once too
 *   often, and must never allow anything.
 *
 * A program nobody here knows may be a wrapper as well (`mise exec -- rm x`, `fd -x rm`). What
 * stands behind it is no refusal, because it may just as well be an argument, but a question.
 */
import type { ShellCommand, Word } from "../tool/bash/parse.ts"
import { baseName, INDIRECT_EXEC, isPlain, scan, SHELL_RUNNERS, type ScanResult } from "../tool/bash/scan.ts"
import { runnerWords } from "./arity.ts"
import { LOOKING } from "./options.ts"

const WRAPPERS: ReadonlySet<string> = new Set([
  ...INDIRECT_EXEC, "time", "busybox", "toybox", "taskset", "chrt", "strace", "ltrace", "script", "systemd-run", "runuser", "setpriv", "caffeinate", "alias",
])
/** They take a text for a shell after `-c`, like the shells do */
const WITH_SCRIPT: ReadonlySet<string> = new Set([...SHELL_RUNNERS, "su", "runuser", "flock", "script"])

/** They have `rm`, `push` and the like as words of their own, and none of them runs what stands behind it */
const NO_WRAPPERS: ReadonlySet<string> = new Set([
  ...Object.keys(LOOKING), "cd", "test", "[", "[[", "git", "gh", "glab", "npm", "pnpm", "yarn", "bun", "deno", "node", "python", "python3", "pip", "pip3", "cargo", "go", "gem", "composer", "docker", "podman", "kubectl", "helm", "terraform", "brew", "apt", "apt-get",
  "make", "cmake", "curl", "wget", "awk", "sed", "perl", "less", "export", "read", "cp", "mv", "ln", "rm", "mkdir", "touch", "tee", "chmod", "chown", "tar", "zip", "unzip",
])

export interface Inside {
  /** The command as written, and every command it may start */
  words: Word[][]
  /** What a program that isn't known here gets, or a text in quotes, read as commands: nobody can tell whether they run */
  maybe: Word[][]
  /** It gives a shell a text that can't be read from here */
  unread: boolean
}

export function inside(command: ShellCommand, depth = 0): Inside & { scripts: ShellCommand[] } {
  const out = { words: [] as Word[][], maybe: [] as Word[][], scripts: [] as ShellCommand[], unread: depth > 4 }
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
    if (name === "git") for (const each of ofGit(rest)) script(each, true)
    // The binaries of the project's packages, besides its scripts
    if (name === "yarn" && texts[1] === "run") queue.push({ words: words.slice(2), behind: false, direct: true, option: false })
    if (!wraps && !behind && !NO_WRAPPERS.has(name)) {
      for (let at = 1; at < Math.min(words.length, 40); at++) out.maybe.push(words.slice(at))
      for (const word of rest) if (/\s/.test(word.text)) out.maybe.push(...commandsIn(word.text))
    }
    if (name === "eval") script(joined(rest), true)
    else if (name === "trap") script(rest[0], true)
    // `watch 'git push'`, `env -S 'git push'`, `alias p='git push'`
    else if (wraps) for (const word of rest) if (name === "alias" || /\s/.test(word.text)) script(name === "alias" ? { ...word, text: word.text.replace(/^[^=]*=/, "") } : word, false)
    if (/^(?:at|batch|crontab)$/.test(name) || (/^(?:source|\.)$/.test(name) && rest[0] && isInput(rest[0]))) out.unread = true
    if (!WITH_SCRIPT.has(name)) continue
    const at = texts.findIndex((text) => /^-[a-z]*c$/.test(text)), after = rest.slice(Math.max(0, at)).filter((word) => !/^[-+]/.test(word.text))
    if (at > 0) for (const word of new Set([after[0], after.find((each) => /\s/.test(each.text))])) script(word, true)
    // Without a file it reads its commands from the pipe in front of it
    else if (direct && SHELL_RUNNERS.has(name) && !texts.includes("--version") && (after.length === 0 || texts.includes("-s") || isInput(after[0]!))) out.unread = true
  }
  return out
}

/** Not a file whose name stands there, but what comes out of a pipe or of `<(…)` */
const isInput = (word: Word): boolean => /^\/dev\/(?:stdin|fd\/\d+)$/.test(word.text) || word.parts.some((part) => "hidden" in part && part.hidden.startsWith("<("))

/** The texts git hands to a shell: `submodule foreach x`, `rebase -x x`, `bisect run x`, and an alias that begins with `!` */
function ofGit(rest: Word[]): Word[] {
  const texts = rest.map((word) => word.text), found: Word[] = []
  const at = texts.findIndex((text, index) => (text === "foreach" && texts[index - 1] === "submodule") || (text === "run" && texts[index - 1] === "bisect"))
  if (at >= 0) found.push(...[joined(rest.slice(at + 1).filter((word) => !/^--?(?:recursive|quiet|q)$/.test(word.text)))].flatMap((word) => word ?? []))
  if (texts.includes("rebase")) texts.forEach((text, index) => {
    const own = /^(?:--exec=|-x(?=.))(.*)$/s.exec(text)?.[1]
    if (own !== undefined) found.push({ ...rest[index]!, text: own })
    else if ((text === "-x" || text === "--exec") && rest[index + 1]) found.push(rest[index + 1]!)
  })
  rest.forEach((word, index) => {
    const own = /^(?:alias\.[^=]*=)?!(.*)$/s.exec(word.text)?.[1]
    if (own !== undefined && (word.text.startsWith("alias.") || /^alias\./.test(texts[index - 1] ?? ""))) found.push({ ...word, text: own })
  })
  return found
}

/** ★ Kept short: a text like this can have commands in it that have texts like this */
const commandsIn = (text: string): Word[][] => (text.length > 20_000 ? [] : scan(text).commands.map((each) => each.words))

/** What `xargs` puts behind the command it is given */
export const FROM_STDIN: Word = { raw: "", text: "", parts: [{ hidden: "", bare: true }], literal: false, glob: false, quoted: false }

function joined(words: Word[]): Word | undefined {
  return words[0] && { ...words[0], text: words.map((word) => word.text).join(" "), parts: words.flatMap((word) => word.parts) }
}

/** The same with the commands in those texts, and in the texts in them */
export function allInside(command: ShellCommand, depth = 0): Inside {
  const { words, maybe, scripts, unread } = inside(command, depth), deeper = scripts.map((each) => allInside(each, depth + 1))
  return {
    words: [...words, ...deeper.flatMap((each) => each.words)], unread: unread || deeper.some((each) => each.unread),
    maybe: [...maybe.map((each) => inside({ ...command, words: each, redirects: [] }, depth + 1)).flatMap((each) => [...each.words, ...each.maybe]), ...deeper.flatMap((each) => each.maybe)],
  }
}

/** They compute with what they are given, and in `a[$(rm x)]` that runs the command, in quotes too */
const COMPUTES: ReadonlySet<string> = new Set(["[[", "[", "test", "printf", "let", "declare", "typeset", "local", "export", "readonly"])
/** `${x}`, `${#x}`, `${x:-y}`, `${x%y}`, `${x/y/z}`. The rest looks up `a[…]`, computes, or reads its value as shell text */
const TELLS = /^\$\{#?\w+(?:(?::?[-=+?]|%|#|\/|\^|,)[^@]*)?\}$/s

/** Commands in texts that the line itself may run after all: values of variables and what `[[` computes with */
export function hiddenIn(line: ScanResult): { maybe: Word[][]; unread: boolean } {
  const values = [...line.loose, ...line.loops.flatMap((loop) => loop.words), ...line.commands.flatMap((each) => [...each.assignments, ...(COMPUTES.has(each.words[0]?.text ?? "") ? each.words : [])])]
  const all = [...values, ...line.commands.flatMap((each) => [...each.words, ...each.redirects.map((one) => one.target)])]
  return {
    // `GIT_PAGER='rm x' git log`
    maybe: [...values.flatMap((word) => word.parts.flatMap((part) => ("text" in part && /\$\(|`/.test(part.text) ? [part.text] : []))), ...line.commands.flatMap((each) => each.assignments.map((one) => one.text.replace(/^[^=]*=/, "")))].flatMap(commandsIn),
    unread: all.some((word) => word.parts.some((part) => "hidden" in part && part.hidden.startsWith("${") && !TELLS.test(part.hidden))),
  }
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
