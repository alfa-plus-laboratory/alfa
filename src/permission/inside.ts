/**
 * What a command runs besides itself, for the user's rules: `sudo rm x`, `sh -c 'rm x'`,
 * `find … -exec rm {} +` and `uv run rm x` are all an `rm x`.
 *
 * ⚠ Only for rules that refuse or ask. Which word belongs to the wrapper (`sudo -u bob rm x`,
 *   `timeout 5 rm x`) isn't known, so the line is looked at from each of the first words on.
 *   That may ask once too often, and must never allow anything.
 *
 * A program nobody here knows may be a wrapper as well (`fd -x rm`, `concurrently 'rm x'`). What
 * stands behind it is no refusal, because it may just as well be an argument, but a question.
 */
import type { ShellCommand, Word } from "../tool/bash/parse.ts"
import { baseName, isPlain, isShell, scan, type ScanResult } from "../tool/bash/scan.ts"
import { LOOKING, valuesOf } from "./options.ts"
import { CHECKS, ofPackages, PASSES_ON, pastOptions, programName, RUNS } from "./programs.ts"
import { match } from "./wildcard.ts"

/** They take a text for a shell after `-c`, like the shells do */
const WITH_SCRIPT: ReadonlySet<string> = new Set(["su", "runuser", "flock", "script"])
/** Others with an option for such a text. ★ Every text in quotes counted as one once, and `timeout 10 grep "git push" .` was refused as a push */
const SCRIPT_OPTION: Record<string, [letter: string, long: string]> = { env: ["S", "split-string"], npx: ["c", "call"], npm: ["c", "call"], pnpx: ["c", "shell-mode"], pnpm: ["c", "shell-mode"] }

/** They have `rm`, `push` and the like as words of their own, and none of them runs what stands behind it */
const NO_WRAPPERS: ReadonlySet<string> = new Set([
  ...Object.keys(LOOKING), ...CHECKS, "cd", "test", "[", "[[", "git", "gh", "glab", "npm", "pnpm", "yarn", "bun", "deno", "node", "python", "python3", "pip", "pip3", "cargo", "go", "gem", "composer", "docker", "podman", "kubectl", "helm", "terraform", "brew", "apt", "apt-get",
  "make", "cmake", "curl", "wget", "awk", "sed", "perl", "less", "export", "read", "cp", "mv", "ln", "rm", "mkdir", "touch", "tee", "chmod", "chown", "tar", "zip", "unzip",
])
/** How many words behind the first program that isn't a wrapper may still be another one's: `flock lock rm x`. ⚠ With no end to it, 1500 file names took five seconds */
const FURTHER = 6
/** Of any program: options that take a command line. `tar --to-command='rm x'`, `go test -exec 'rm x'` */
const COMMAND_OPTION = /^--?(?:exec|toolexec|to-command|use-compress-program|compress-program|checkpoint-action|rsh|pre|call|command|cmd)(?:=(?:exec=)?(.+))?$/s
/** The commands these are given run on another machine or in a container, so it is worth a question and no refusal */
const REMOTE = /^(?:ssh|docker|podman|nerdctl|kubectl|oc|lxc|nsenter|wsl|vagrant)$/
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/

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
  const name = programName(command.words[0]?.text ?? ""), lists = /^(?:xargs|parallel)$/.test(name)
  /** What stands for a name that comes from elsewhere: `xargs -I% sh -c %` */
  const listed = name === "find" ? "{}" : lists ? valuesOf(command.words, "I", "replace")[0]?.text ?? "{}" : ""
  /** @param sure A shell runs it for certain, so not being able to read it counts */
  const script = (word: Word | undefined, sure: boolean) => {
    if (!word) return
    const read = scan(word.text)
    out.scripts.push(...read.commands)
    if (listed && read.commands.some((each) => each.words[0]?.text.includes(listed))) out.unread = true
    if (sure && !(read.complete && word.parts.every((part) => "text" in part || ("variable" in part && /^(?:HOME|PWD)$/.test(part.variable))))) out.unread = true
  }
  const given = command.piped === true || command.redirects.some(({ op }) => op.startsWith("<")), input = inputOf(command)
  /** A shell that reads its commands from the pipe or the here-document */
  const reads = () => { if (input) script(input, true); else out.unread = true }
  /** `direct`: nothing but wrappers and their options in front, so this is the program that runs. `left`: how many places further on are looked at */
  interface Place { words: Word[]; behind?: boolean; direct: boolean; option?: boolean; left?: number }
  const queue: Place[] = [{ words: lists ? [...command.words, FROM_STDIN] : command.words, direct: true }]
  for (const { words, behind = false, direct, option = false, left = FURTHER } of queue) {
    if (words.length === 0) continue
    if (queue.length > 100) { out.unread = true; break }
    out.words.push(words)
    const [first, ...rest] = words as [Word, ...Word[]], texts = words.map((word) => word.text), name = programName(first.text)
    const wraps = PASSES_ON.has(name), isOption = first.text.startsWith("-"), ofWrapper = isOption || /^\d/.test(first.text) || ASSIGNMENT.test(first.text), runs = Object.hasOwn(RUNS, name) ? RUNS[name]! : undefined
    if (listed && !isOption && first.text.includes(listed)) out.unread = true
    const own = name === "xargs" ? ofXargs(rest) : undefined
    if (own) { if (own[0] !== FROM_STDIN) queue.push({ words: own, direct }) }
    else if ((behind || wraps) && left > 0) {
      const goesOn = wraps || (left === FURTHER && (option || ofWrapper))
      queue.push({ words: rest, behind: true, direct: direct && goesOn, option: isOption && !/^(?:-[a-zA-Z][\d{%]|--[\w-]+=|--$)/.test(first.text), left: goesOn ? FURTHER : left - 1 })
    }
    if (runs) texts.forEach((text, at) => { if (at > 0 && runs.test(text)) queue.push({ words: words.slice(at + 1), behind: true, direct }) })
    for (const at of ofPackages(name, texts)) if (isPlain(words[at]!)) queue.push({ words: words.slice(at), direct })
    if (name === "find") texts.forEach((text, at) => {
      if (!/^-(?:exec|ok)(?:dir)?$/.test(text)) return
      const end = texts.findIndex((each, to) => to > at && (each === ";" || (each === "+" && texts[to - 1] === "{}")))
      queue.push({ words: words.slice(at + 1, end < 0 ? undefined : end), direct })
    })
    if (name === "git") for (const each of ofGit(rest)) script(each, true)
    // Behind an option it may be the value of that one: `sudo -u bob grep "git push" .`
    if (direct && !wraps && !runs && !ofWrapper && !NO_WRAPPERS.has(name) && !(option && NO_WRAPPERS.has(programName(rest[0]?.text ?? "")))) {
      for (let at = 1; at < Math.min(words.length, 20); at++) out.maybe.push(words.slice(at))
      for (const word of rest) if (/\s/.test(word.text)) out.maybe.push(...commandsIn(word.text))
    }
    rest.forEach((word, at) => {
      const value = COMMAND_OPTION.exec(word.text)
      if (value) out.maybe.push(...commandsIn(value[1] ?? rest[at + 1]?.text ?? ""))
      // `env GIT_EDITOR='rm x' git commit`
      if (wraps && ASSIGNMENT.test(word.text)) out.maybe.push(...commandsIn(word.text.replace(/^[^=]*=/, "")))
    })
    // Without a command it runs the lines it reads
    if (name === "parallel" && command.words.slice(1).every((word) => /^-|^\d+$/.test(word.text))) out.unread = true
    if (name.endsWith("tar")) for (const each of valuesOf(rest, "I", "")) out.maybe.push(...commandsIn(each.text))
    if (REMOTE.test(name) && input) out.maybe.push(...commandsIn(input.text))
    if (name === "eval") script(joined(rest), true)
    else if (name === "trap") script(rest[0], true)
    else if (name === "alias") for (const word of rest) script({ ...word, text: word.text.replace(/^[^=]*=/, "") }, false)
    // `watch 'git push'`, `npx 'git push'`: a text where the program's name should be
    else if (behind && direct && !ofWrapper && /\s/.test(first.text)) script(joined(words), false)
    // `env -S 'git push'`, `npx --call='git push'`, `pnpm -c exec 'git push'`
    if (Object.hasOwn(SCRIPT_OPTION, name) && (!runs || texts.some((text) => runs.test(text)))) {
      const end = texts.indexOf("--")
      for (const each of valuesOf(rest.slice(0, end < 0 ? undefined : end - 1), ...SCRIPT_OPTION[name]!)) script(each, false)
    }
    if (/^(?:at|batch|crontab)$/.test(name) || (/^(?:source|\.)$/.test(name) && rest[0] && isInput(rest[0]))) out.unread = true
    if (!isShell(name) && !WITH_SCRIPT.has(name) && (isPlain(first) || first === FROM_STDIN || !direct)) {
      if (given && opensShell(name, texts.slice(1))) reads()
      continue
    }
    // `$SHELL -c x` may be any of them
    const { at, sure } = firstOperand(rest), file = rest[at], options = texts.slice(1, at + 1), isCode = isShell(name) ? /^-[a-zA-Z]*c[a-zA-Z]*$/ : /^-[a-zA-Z]*c/
    const code = (sure && isShell(name) ? options : texts).findIndex((text) => isCode.test(text) || /^--command(?:=|$)/.test(text)), coded = code >= 0
    if (coded || name === "fish") {
      const behindCode = rest.slice(Math.max(0, code)).filter((word) => !/^[-+]/.test(word.text))
      for (const word of new Set([...(isShell(name) ? [file] : []), behindCode[0], ...rest.filter((each) => /\s/.test(each.text)).slice(0, name === "fish" ? 9 : 1)])) script(word?.text.startsWith("-") ? { ...word, text: word.text.replace(/^(?:--[\w-]+=|-\w)/, "") } : word, true)
    }
    if (WITH_SCRIPT.has(name)) { if (given && !coded && opensShell(name, texts.slice(1))) reads(); continue }
    if ((coded && name !== "fish") || !(direct || given) || options.some((text) => /^--(?:version|help)$/.test(text))) continue
    // ★ Without a file it runs what it reads, and a word counts as a file only if nothing else can be meant
    if ((isPlain(first) && file === undefined) || (isShell(name) && options.some((text) => /^-[a-zA-Z]*s/.test(text))) || (file && isInput(file)) || (given && (!sure || file === undefined || !isPlain(file)))) reads()
  }
  return out
}

/** The command xargs is given, if its options are ordinary ones. ★ Known, because what it adds could else be any program, and `| xargs wc -l` was a question for everybody with a rule about `rm` */
function ofXargs(rest: Word[]): Word[] | undefined {
  let at = 0
  for (; at < rest.length && rest[at]!.text.startsWith("-"); at++) {
    const known = /^(?:-[0rtpox]*(?:([nPIdLasE])(.+)?)?|--(?:null|no-run-if-empty|verbose|[\w-]+=.*))$/s.exec(rest[at]!.text)
    if (!known) return undefined
    if (known[1] && !known[2]) at++
  }
  return rest.slice(at)
}

/** Options of the shells that take the next word: `pipefail` in `bash -euo pipefail` is no script */
const TAKES_NEXT = /^(?:[-+][a-zA-Z]*[oO][a-zA-Z]*|--(?:rcfile|init-file|emulate|init-command|features|profile))$/
const TAKES_NONE = /^(?:[-+][a-zA-Z]+|--(?:command|login|posix|norc|noprofile|no-config|private|restricted|verbose|noediting|interactive|version|help))$/

/** Where the first word stands that belongs to no option, and whether that is certain */
function firstOperand(rest: readonly Word[]): { at: number; sure: boolean } {
  let at = 0, sure = true
  for (; at < rest.length; at++) {
    const { text } = rest[at]!
    if (text === "-" || text === "--") return { at: at + 1, sure }
    if (!/^[-+]/.test(text)) break
    if (TAKES_NEXT.test(text)) at++
    else if (!TAKES_NONE.test(text)) sure = false
  }
  return { at, sure }
}

/** `sudo -s`, `su bob`, `chroot /mnt`: the user's shell, without a word that says so */
function opensShell(name: string, args: readonly string[]): boolean {
  if (/^(?:su|runuser)$/.test(name)) return true
  if (/^(?:sudo|doas)$/.test(name)) return args.some((arg) => /^(?:-[a-zA-Z]*[si]|--(?:shell|login)$)/.test(arg))
  return /^(?:chroot|unshare)$/.test(name) && args.filter((arg) => !arg.startsWith("-")).length < 2
}

/** What the line itself gives the command to read. undefined = nothing, or it can't be told */
export function inputOf({ piped, redirects }: ShellCommand): Word | undefined {
  // zsh reads one behind the other if there are several
  const [only, second] = redirects.filter(({ op, fd }) => op.startsWith("<") && (fd ?? "0") === "0")
  if (piped || !only || second) return undefined
  return only.op === "<<<" ? only.target : only.body === undefined ? undefined : { ...only.target, text: only.body, parts: [{ text: only.body }] }
}

/** Not a file whose name stands there, but what comes out of a pipe or of `<(…)` */
const isInput = (word: Word): boolean => /^\/(?:dev\/(?:stdin|fd\/)|proc\/[^/]+\/(?:task\/[^/]+\/)?fd\/)/.test(word.text) || word.parts.some((part) => "hidden" in part && part.hidden.startsWith("<("))

/** Settings of git that name a program */
const PROGRAMS = /^(?:alias|pager|credential|gpg)\.|^(?:core\.(?:pager|editor|sshcommand|fsmonitor|askpass|gitproxy)|sequence\.editor|diff\.external)$|\.(?:cmd|textconv|clean|smudge|process|driver|command|program|helper|uploadpack|receivepack)$/i
/** Options of git with a text for a shell in them */
const FOR_SHELL = ["exec", "extcmd", "open-files-in-pager", "upload-pack", "receive-pack"]
const FILTERS = ["setup", ...["env", "tree", "index", "parent", "msg", "commit", "tag-name"].map((each) => `${each}-filter`)]

/** The texts git hands to a shell: `submodule foreach x`, `rebase -x x`, `bisect run x`, `filter-branch --tree-filter x`, `-c core.pager=x`, and an alias that begins with `!` */
function ofGit(rest: Word[]): Word[] {
  const texts = rest.map((word) => word.text), has = (name: string) => texts.includes(name)
  const at = texts.findIndex((text, index) => (text === "foreach" || text === "run") && texts.slice(0, index).includes(text === "run" ? "bisect" : "submodule"))
  const settings = rest.flatMap((word, index) => {
    const before = texts[index - 1] ?? "", [, key = "", value = ""] = before === "-c" ? /^([^=]*)=(.*)$/s.exec(word.text) ?? [] : has("config") ? ["", before, word.text] : []
    return PROGRAMS.test(key) ? [{ ...word, text: value.startsWith("!") ? value.slice(1) : key.startsWith("alias.") ? `git ${value}` : value }] : []
  })
  return [
    ...(at < 0 ? [] : [joined(rest.slice(at + 1).filter((word) => !/^--?(?:recursive|quiet|q)$/.test(word.text)))]).flatMap((word) => word ?? []),
    ...[...FOR_SHELL, ...(has("filter-branch") ? FILTERS : [])].flatMap((long) => valuesOf(rest, "", long)),
    ...(has("rebase") || has("difftool") ? valuesOf(rest, "x", "") : []), ...(has("grep") ? valuesOf(rest, "O", "") : []), ...(has("clone") ? valuesOf(rest, "u", "") : []),
    ...settings,
  ]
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
const COMPUTES: ReadonlySet<string> = new Set(["[[", "[", "test", "printf", "read", "let", "declare", "typeset", "local", "export", "readonly"])
/** `${x}`, `${#x}`, `${PIPESTATUS[0]}`, `${x:-y}`, `${x%y}`, `${x/y/z}`. The rest looks up `a[…]`, computes, or reads its value as shell text */
const TELLS = /^\$\{#?\w+(?:\[(?:\d+|[@*])\])?(?:(?::?[-=+?]|%|#|\/|\^|,)[^@]*)?\}$/s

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

/** Another word for the same thing, by the word a rule has */
const SAME: Record<string, RegExp> = { install: /^(?:i|in|ins|inst|insta|instal|add)$/, uninstall: /^(?:un|r|rm|remove|unlink)$/, run: /^(?:run-script|rum|urn)$/, test: /^(?:t|tst)$/, exec: /^x$/, publish: /^publ?i?s?$/, ci: /^clean-install$/ }

/** One letter and the whole name of the same option, for the rules that people write most */
const SPELLINGS: Record<string, Record<string, string>> = { rm: { r: "recursive", f: "force" }, cp: { r: "recursive" }, "git push": { f: "force", d: "delete" }, "git commit": { n: "no-verify" }, "git clean": { f: "force" } }
const isCluster = (text: string): boolean => /^-[a-zA-Z]+$/.test(text)

/** ★ `rm -Rf x` and `rm --recursive --force x` are an `rm -rf x`, in a rule as in a command */
function spelled(texts: readonly string[]): string[] {
  const name = programName(texts[0] ?? ""), sub = name === "git" ? [...pastOptions([1], texts)].map((at) => texts[at]).find((text) => text !== undefined && Object.hasOwn(SPELLINGS, `git ${text}`)) : undefined
  const key = sub ? `git ${sub}` : name, names = Object.hasOwn(SPELLINGS, key) ? Object.entries(SPELLINGS[key]!) : []
  return names.length === 0 ? [...texts] : texts.map((text) => {
    // A unique beginning is enough: `--forc`
    const long = text.length > (name === "git" ? 4 : 2) ? names.find(([, each]) => `--${each}`.startsWith(text)) : undefined
    return long ? `-${long[0]}` : name !== "git" && isCluster(text) ? text.replaceAll("R", "r") : text
  })
}

/** The words of a rule or a command in the form in which they are compared */
function plainWords(texts: string[]): string[] {
  const name = programName(texts[0] ?? "")
  if (name === "docker-compose") return ["docker", "compose", ...texts.slice(1)]
  // `cargo +nightly publish`
  return spelled(/^(?:cargo|rustc|rustdoc|rustfmt)$/.test(name) && texts[1]?.startsWith("+") ? [texts[0]!, ...texts.slice(2)] : texts)
}

/**
 * Is this command one that the rule is about? Compared as written, without its quotes, and
 * word by word: ★ `git -C dir push` is a `git push`, and `docker compose -f x.yml down` a
 * `docker compose down`. So options between the words of the rule go, with the next word and
 * without it, because which of them take a value isn't known.
 */
export function isAbout(words: readonly Word[], specifier: string): boolean {
  const [first] = words, head = /^\S*/.exec(specifier)![0]
  // Most rules are about another program, and a line can have thousands of words
  if (!first || !(/[*?]/.test(head) || sameProgram(first.text, head) || [first.raw, first.text].some((each) => each.startsWith(head)))) return false
  // A text with blanks keeps its quotes, or `grep "git push" .` had a push in it
  const plain = words.map((word) => word.text), written = words.map((word) => (/\s/.test(word.text) ? word.raw : word.text))
  if ([words.map((word) => word.raw), written].some((each) => match(specifier, each.join(" ")))) return true
  const texts = plainWords(plain), wanted = plainWords(specifier.split(/\s+/).filter(Boolean))
  if (follows(texts, wanted)) return true
  // The options of the rule may stand elsewhere, and apart: `rm -r -f x` for `rm -rf *`. Behind a script they are the script's
  const wild = wanted.findIndex((each) => /[*?]/.test(each)), named = wanted.slice(1, wild < 0 ? undefined : wild).filter((each) => /^-./.test(each))
  if (named.length === 0 || /^(?:python|node|ruby|perl|php|\w*sh$)/.test(baseName(wanted[0]!))) return false
  const letters = named.filter(isCluster).join(""), given = texts.filter(isCluster).join("")
  if (!named.every((each) => texts.includes(each) || (isCluster(each) && [...each].every((letter) => given.includes(letter))))) return false
  const isNamed = (text: string) => named.includes(text) || (isCluster(text) && [...text].every((letter) => letters.includes(letter)))
  return follows(texts.filter((text) => !isNamed(text)), wanted.filter((each) => !named.includes(each)))
}

const sameProgram = (own: string, wanted: string): boolean =>
  [own, baseName(own), programName(own)].includes(wanted) || (!own.includes("/") && baseName(wanted) === own) || [own, wanted].every((each) => /^docker(?:-compose)?$/.test(baseName(each)))

/** Behind these a name may have a version: `npx vercel@latest` */
const INSTALLS = /^(?:npm|pnpm|yarn|bun|npx|pnpx|bunx|uvx|uv|pipx|corepack)$/

/** The words of a rule, one behind the other in those of a command */
function follows(texts: readonly string[], wanted: readonly string[]): boolean {
  const wild = wanted.findIndex((each) => /[*?]/.test(each)), name = programName(texts[0] ?? ""), isNpm = /^(?:npm|pnpm)$/.test(name)
  const fixed = wild < 0 ? wanted : wanted.slice(0, wild), open = wild < 0 ? undefined : wanted.slice(wild).join(" ")
  if (fixed.length === 0) return [...pastOptions([1], texts)].some((at) => match(wanted.join(" "), [name, ...texts.slice(at)].join(" ")))
  if (!texts[0] || !sameProgram(texts[0], fixed[0]!)) return false
  let places = new Set([1])
  for (const word of fixed.slice(1)) {
    places = new Set([...pastOptions(places, texts)].filter((at) => texts[at] === word || (INSTALLS.test(name) && texts[at] !== undefined && !texts[at].startsWith("-") && programName(texts[at]) === word) || (isNpm && Object.hasOwn(SAME, word) && SAME[word]!.test(texts[at] ?? ""))).map((at) => at + 1))
  }
  if (open === undefined) return places.has(texts.length)
  return [...pastOptions(places, texts)].some((at) => match(open, texts.slice(at).join(" ")))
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
  /** Where the next word is looked for, twice the place and one more if a hidden word was taken for a right one */
  let states = new Set([0])
  const each = (from: Iterable<number>, more: boolean) => {
    const found = new Set(from)
    for (const state of found) {
      const at = state >> 1, word = words[at]
      if (!word) continue
      if (at > 0 && more && word.text.startsWith("-")) found.add(state + 2).add(state + 4)
      // It may be no word at all
      if (!isPlain(word) && several(word)) found.add((at + 1) * 2 + 1)
    }
    return [...found].map((state) => ({ at: state >> 1, hidden: state & 1, word: words[state >> 1] })).filter((one) => one.word !== undefined)
  }
  for (const [index, want] of wanted.entries()) {
    const next = new Set<number>()
    for (const { at, hidden, word } of each(states, index > 0)) {
      if (!isPlain(word!)) { if (canBe(word!, want, at === 0)) { next.add((at + 1) * 2 + 1); if (several(word!)) next.add(at * 2 + 1) } }
      else if (at === 0 ? sameProgram(word!.text, want) : word!.text === want) next.add((at + 1) * 2 + hidden)
    }
    states = next
  }
  return [...states].some((state) => (state & 1) === 1 || (further && words.slice(state >> 1).some((word) => !isPlain(word))))
}

/** `--dir=$X` is no `push`, `pu$X` may be one */
function canBe(word: Word, want: string, program: boolean): boolean {
  const [first] = word.parts, front = first && "text" in first ? first.text.replace(/[*?[{].*$/s, "") : ""
  return word.tilde !== undefined || (program && front.includes("/")) || want.startsWith(front)
}

/** One word of the text that may be none or many for the program */
export function several(word: Word): boolean {
  return word.glob || word.parts.some((part) => !("text" in part) && (part.bare === true || ("variable" in part && "@*".includes(part.variable)) || ("hidden" in part && part.hidden === "")))
}
