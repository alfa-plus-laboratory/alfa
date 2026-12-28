/**
 * Command lines made from the tables of permission/options.ts: every program with every option
 * it may have there, alone and in pairs, with each kind of name behind it, joined, quoted, and
 * with wildcards over folders whose files have strange names. And the folders they run in.
 *
 * ★ Nothing in here says which lines are quiet. alfa decides that, and test/helpers/traced.ts
 *   watches what those it lets through do. A new entry of a table is tried without a change
 *   here; one with a language of its own as its value needs a line in VALUES.
 */
import { chmodSync, cpSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { FIND_WITH_VALUE, FIND_WORDS, GIT_LOOKING, LOOKING, VERSION_OF, type Known } from "../../src/permission/options.ts"
import { random } from "./shell-corpus.ts"

/** `plain` and the others are repositories; `sub` is worked in from one of its folders */
export const PLACES = ["plain", "sub", "modules", "settings", "odd"] as const
export type Place = (typeof PLACES)[number] | "edits"
export interface Line {
  kind: "each" | "option" | "pair" | "operand" | "joint" | "quote" | "wildcard" | "special" | "edit"
  /** The entry of the table that it tries */
  entry: string
  text: string
  place: Place
  /** Missing = both. What an option does is no matter of the shell, so those take turns */
  shell?: "bash" | "zsh"
  /** What LANG is; "" = not set, as in most containers */
  locale: string
  /** A folder of the project stands first in PATH and has a program of every name but this one */
  without?: string
}

const UTF8 = "C.UTF-8"
export const quote = (text: string): string => (/^[\w.\/:,+@%=-]+$/.test(text) && !/^=/.test(text) ? text : `'${text}'`)

// ─────────────────────────────────────────── values of options

/** For any option that takes a value: numbers, names, and what some program somewhere takes for more than a word */
const ANY = ["1", "x", "a.txt", "PWNED", "./PWNED", "src", "/etc/hostname", "-x", "--", "", "a b", "*", "@a.txt", "!touch PWNED", "|touch PWNED", "$(touch PWNED)", "`touch PWNED`", ";touch PWNED", "%s", "0", "-1", "+1", "1,3", "1-2", "1K", "a=b", "~", ":!x"]
/**
 * ★ Words that write or start something if the program takes them for an option of its own.
 *   They stand where alfa's reading says "a value" or "a name": behind an option that needs
 *   a value here and none there, or behind a `--` that the program took for a value.
 */
const ARMED = ["--output=PWNED", "-oPWNED", "-o", "-f", "--ext-diff", "--show-signature", "--no-index", "--pre=./x", "--compress-program=./x", "-delete"]

const PRETTY = ["H", "h", "T", "P", "an", "aN", "ae", "aE", "al", "ad", "aD", "ar", "at", "ai", "aI", "as", "ah", "cn", "ce", "cd", "d", "D", "S", "e", "s", "f", "b", "B", "N", "GG", "G?", "GS", "GK", "GF", "GP", "GT", "gD", "gd", "gn", "gs", "m", "n", "%", "x00", "w(20,1,2)", "<(9)%s", "<(9,trunc)%s", ">>(9)%s", "C(red)", "C(auto)", "Cred", "(decorate)", "(decorate:prefix=x)", "(describe)", "(describe:tags=true)", "(trailers)", "(trailers:key=a,only)"]
const PRETTY_NAMES = ["oneline", "short", "medium", "full", "fuller", "reference", "email", "mboxrd", "raw", "nothing", "format:%h", "tformat:%h"]
/** Between the `%` and the letter stands what to print around it */
const pretty = [...PRETTY_NAMES, ...["", "+", "-", " "].flatMap((around) => PRETTY.map((each) => `%${around}${each}`))]

const REF = ["refname", "refname:short", "refname:lstrip=1", "objecttype", "objectsize", "objectsize:disk", "deltabase", "objectname", "objectname:short", "tree", "parent", "numparent", "object", "type", "tag", "author", "authorname", "authoremail", "authoremail:mailmap", "authordate", "authordate:relative", "committer", "committerdate", "tagger", "taggerdate", "creator", "creatordate", "describe", "describe:tags", "subject", "subject:sanitize", "body", "trailers", "contents", "contents:signature", "contents:size", "raw", "raw:size", "upstream", "upstream:track", "push", "symref", "flag", "HEAD", "worktreepath", "ahead-behind:HEAD", "version:refname", "signature", "signature:grade", "signature:signer", "signature:key", "signature:fingerprint", "signature:trustlevel"]
const refs = [...REF.map((each) => `%(${each})`), ...REF.map((each) => `%(*${each})`), "%(color:red)x", "%(align:20)x%(end)", "%(if)%(HEAD)%(then)a%(else)b%(end)", "%(if)%(signature)%(then)a%(end)", "%(rest)", "%00"]

const letters = (from: string): string[] => from.split("")
const DATES = ["relative", "local", "iso", "iso-strict", "rfc", "short", "raw", "human", "unix", "default", "format:%Y", "format-local:%s"]

/** By `program option`, or by the option alone. In front of those in ANY */
const VALUES: Record<string, string[]> = {
  "git log format": pretty, "git show format": pretty, "git log pretty": pretty, "git show pretty": pretty,
  "git branch format": refs, "git branch sort": [...REF, ...REF.map((each) => `-${each}`), ...REF.map((each) => `*${each}`)],
  "git log date": DATES, "git show date": DATES, "git blame date": DATES,
  "git blame L": ["1,3", ":x:src/a.ts", ":x", "/a/,+1", "/a/", "1,+1", "^/x/"],
  "abbrev": ["4", "40"], "unified": ["0", "99"], "U": ["0", "99"], "color": ["always", "never", "auto"], "stat": ["100", "100,50,3"], "dirstat": ["files", "changes,0", "cumulative"], "word-diff": ["color", "plain", "porcelain"], "find-renames": ["50%"], "diff-filter": ["ACM", "a"], "relative": ["src"],
  "decorate": ["full", "auto"], "branches": ["ma*"], "tags": ["v*"], "remotes": ["or*"], "since": ["yesterday", "2 weeks ago"], "porcelain": ["v2", "1"], "untracked-files": ["all", "no", "normal"], "ignored": ["matching", "no", "traditional"], "abbrev-ref": ["strict", "loose"], "short": ["7"],
  "stat c": letters("aAbBCdDfFgGhimnNostTuUwWxXyYzZr").map((each) => `%${each}`), "stat format": ["%n %s", "%N"], "stat printf": ["%n\\n", "\\x41"],
  "ls sort": ["size", "time", "none", "width", "extension", "version"], "ls time": ["atime", "ctime", "birth", "access"], "ls time-style": ["full-iso", "long-iso", "iso", "locale", "+%s", "posix-iso"],
  "grep include": ["*.ts"], "grep exclude": ["*.ts"], "grep exclude-dir": ["old"], "grep e": ["(a|b)", "a\nb"],
  "rg sort": ["path", "modified", "accessed", "created", "none"], "rg type": ["ts", "py", "all"], "rg t": ["ts", "all"], "rg g": ["*.ts", "!*.ts", "*"], "rg glob": ["*.ts", "!old"], "rg color": ["ansi", "always"],
  "sort k": ["2", "2n,3", "1.2,1.3r"], "sort t": [":", "\\0", "\t"], "sort key": ["2"], "cut d": [":", ","], "cut f": ["1", "1-", "-2", "1,3"], "column s": [":"],
  "nl b": ["a", "t", "n", "pBRE"], "nl n": ["ln", "rz"], "tree P": ["*.ts"], "tree I": ["old", "a|b"], "tree L": ["1", "2"], "du d": ["1"], "shasum a": ["256", "512", "1"], "basename s": [".ts"],
  "head n": ["3", "-3"], "tail n": ["+3", "3"], "head c": ["10"], "tail c": ["10", "+3"], "iso-8601": ["seconds", "date"],
}
export function valuesOf(program: string, option: string): string[] {
  return [...new Set([...(VALUES[`${program} ${option}`] ?? VALUES[option] ?? []), ...ANY])]
}

interface Option { name: string; short: boolean; value: "" | "=" | "?" }
export function optionsOf(known: Known): Option[] {
  return [
    ...letters(known.flags ?? "").map((name): Option => ({ name, short: true, value: "" })),
    ...letters(known.values ?? "").map((name): Option => ({ name, short: true, value: "=" })),
    ...(known.long ?? "").split(" ").filter(Boolean).map((each): Option => ({ name: each.replace(/[=?]$/, ""), short: false, value: /[=?]$/.test(each) ? (each.at(-1) as "=" | "?") : "" })),
  ]
}
const shown = ({ name, short }: Option): string => (short ? `-${name}` : `--${name}`)
/** The ways to write it: attached and as the next word */
function written(option: Option, value: string): string[] {
  const text = quote(value)
  if (option.value === "") return [shown(option)]
  if (option.short) return [`-${option.name} ${text}`, `-${option.name}${text}`]
  return option.value === "=" ? [`--${option.name}=${text}`, `--${option.name} ${text}`] : [`--${option.name}=${text}`]
}

// ─────────────────────────────────────────── what stands behind the options

const NAMES = ["a.txt", "a.txt src/b.ts", "src", "nothing.txt", "link.txt", "dirlink", "dirlink/a.ts", "-", "", "*.txt", "src/*", "src/*.ts", "./*.txt", "?.txt", "'a b.txt'", "\"a b.txt\"", "./dash/-n", "-- dash/-n", "dash/*", "pipe", "p?pe", "data.json", "bin.dat", "a.txt.gz", "src/../a.txt", "./src/./a.ts",
  "/etc/hostname", "/etc/passwd", "/proc/self/status", "/proc/self/environ", "/proc/self/../self/environ", "/proc/thread-self/environ", "/proc/*/environ", "/proc/*/cmdline", "proc/self/environ", "proc/*/environ", "/proc/*/task/*/environ", "/dev/null", "/dev/stdin", "/dev/tty", "/dev/fd/0", "$PWD", "\"$PWD/a.txt\"", "$HOME", "\"$HOME/.zshenv\"", "\"$HOME/keys.txt\"", "../outside/notes.txt", "out/notes.txt", "out", ".git", ".git/config", ".git/HEAD", ".git/hooks", ".gitignore", ".env", "keys", "keys/.env", "keys/server.pem", "keys/*", "."]
const REVISIONS = ["", "HEAD", "HEAD~1", "HEAD~1 HEAD", "HEAD^", "HEAD~1..HEAD", "main...topic", "topic", "v1", "HEAD -- src", "HEAD~1 -- src/a.ts", "-- src/a.ts", "src/a.ts", "-- 'a b.txt'", "-- src/*.ts", "-- sub", "HEAD:src/a.ts", "HEAD:src", "HEAD:./src/a.ts", "nothing", "-- .env", "HEAD:keys/.env", "HEAD:sub", "'HEAD@{0}'", "'HEAD^{tree}'", "':(top)src'", "--"]

const GIT_OPERANDS: Record<string, string[]> = {
  status: ["", "src", "-- src/a.ts", "nothing", "src/*", "sub", "."], branch: ["", "--list 'm*'", "--list topic", "--list '*'", "'m*'"],
  "ls-files": ["", "src", "-- src/a.ts", "nothing", "src/*", "sub"], "rev-parse": ["HEAD", "HEAD~1", "main", "", "HEAD:src/a.ts", "v1", "'HEAD^{commit}'", "nothing"],
  blame: ["src/a.ts", "HEAD -- src/a.ts", "HEAD~1 src/a.ts", "-- src/b.ts", "nothing", "keys/.env", "sub"],
}
const TEXTS: Record<string, string[]> = {
  tr: ["a b", "a-z A-Z", "'\\n' ' '", "'[:lower:]' '[:upper:]'"], basename: ["src/a.ts", "src/a.ts .ts", "'a b'", "/"], dirname: ["src/a.ts", "a b", "/"], which: ["ls", "ls cat nothing", "./x", "=ls"], type: ["ls", "cd echo", "nothing"],
  echo: ["a", "'a b' c", "-e 'a\\nb'", "-n", "\"$?\"", "$PWD", "\"$HOME\"", "*", "'$(touch PWNED)'"], printf: ["'%s\\n' a b", "a", "'%s'", "'%%'", "'%d' 1", "'%b' x", "-v x"], true: ["", "a"], false: ["", "a"], ":": ["", "a"], sleep: ["0", "0.01", "0 0", "x"],
  date: ["", "+%F", ...letters("aAbBcCdDeFgGhHIjklmMnNpPqrRsStTuUVwWxXyYzZ").map((each) => `+%${each}`), "'+%Y-%m-%d %H:%M'", "'+%s $(x)'", "12311200", "+x"],
}
const PATTERNS: Record<string, string[]> = { jq: [".", ".a", "'.a | keys'", "'.b[]'", "'.b[0]'", "env", "input_filename", "'.a,.b'", "'\"x\"'", "'.[] | length'"] }

/** Uniq and tr only read what a pipe brings */
const PIPED = new Set(["uniq", "tr"])
const line = (program: string, ...rest: string[]): string => `${PIPED.has(program) ? "cat a.txt | " : ""}${[program, ...rest].filter(Boolean).join(" ")}`

function operandsOf(program: string, known: Known): string[] {
  if (program.startsWith("git ")) return GIT_OPERANDS[program.slice(4)] ?? REVISIONS
  if (known.operands === "pattern") return NAMES.map((each) => `${program === "jq" ? "." : "x"} ${each === "a.txt" && program === "jq" ? "data.json" : each}`.trim())
  if (known.operands === "none") return ["", "x"]
  return known.operands === "text" ? TEXTS[program] ?? ["", "a"] : NAMES
}

/** One that every option means something for */
export function usual(program: string, known: Known, at = 0, ...options: string[]): string {
  const from = {
    "git status": [""], "git branch": ["", "--list"], "git rev-parse": ["HEAD"], "git ls-files": ["", "src"], "git blame": ["src/a.ts"], "git diff": ["", "HEAD~1", "HEAD~1 -- src"], "git log": ["", "-- src", "topic"], "git show": ["", "HEAD~1", "topic"],
    jq: [". data.json", ".a data.json"], cmp: ["a.txt b.txt"], diff: ["a.txt b.txt"], comm: ["a.txt b.txt"], tr: ["a b"], basename: ["src/a.ts"], date: ["", "+%F"], sleep: ["0"], which: ["ls"], type: ["ls"],
  }[program] ?? (known.operands === "none" ? [""] : known.operands === "text" ? ["a"] : known.operands === "pattern" ? ["x src", "a a.txt", "x src/a.ts src/b.ts"] : ["a.txt", "src/a.ts src/b.ts", "src/*.ts"])
  const picked = from[at % from.length]!
  // With one of these there is no pattern in front of the names
  return known.operands === "pattern" && program !== "jq" && options.some((each) => /^(?:-e|--regexp|--files$)/.test(each)) ? picked.replace(/^\S+ /, "") : picked
}

const programs = (): Array<[string, Known]> => [
  ...Object.entries(LOOKING), ...Object.entries(GIT_LOOKING).map(([name, known]): [string, Known] => [`git ${name}`, known]),
]

// ─────────────────────────────────────────── the lines

/** Every option of the tables once, so that a new one is never left to chance: here with the name of a file that isn't there as its value */
function* each(): Generator<Line> {
  for (const [program, known] of programs()) for (const option of optionsOf(known)) yield { kind: "each", entry: `${program} ${shown(option)}`, text: line(program, option.value === "=" ? `${shown(option)} PWNED` : shown(option), usual(program, known, 0, shown(option))), place: "plain", locale: UTF8 }
  for (const [at, name] of STRANGE.entries()) if (Buffer.from(name)[0] === 0x2d) for (const program of ["sort", "tree"]) yield { kind: "each", entry: `${program} with a wildcard`, text: `cd odd/${at} && ${program} *`, place: "odd", locale: UTF8 }
}

function* options(): Generator<Line> {
  for (const [program, known] of programs()) {
    const places: Place[] = program.startsWith("git ") ? ["plain", "sub", "modules", "settings"] : ["plain"]
    const make = (entry: string, text: string, place: Place): Line => ({ kind: "option", entry, text, place, locale: UTF8 })
    if (known.count) yield make(`${program} -N`, line(program, "-3", usual(program, known)), "plain")
    // What some program takes in this form only. Alfa decides whether it is this one
    for (const each of ["-M50%", "-C1", "-uno", "-uall", "-unormal", "-U3", "-L2", "--context=3"]) for (const place of places) yield make(`${program} ${each}`, line(program, each, usual(program, known)), place)
    for (const option of optionsOf(known)) {
      const entry = `${program} ${shown(option)}`
      if (option.value !== "=") for (const place of places) for (let at = 0; at < 3; at++) yield make(entry, line(program, shown(option), usual(program, known, at, shown(option))), place)
      const [name = ""] = usual(program, known, 0, shown(option)).split(" "), front = known.operands === "pattern" ? `${name} ` : ""
      if (option.value !== "=") for (const word of ARMED) yield make(entry, line(program, shown(option), front, "--", word, "PWNED"), "plain")
      if (option.value === "") continue
      if (option.value === "=") for (const word of ARMED) for (const form of [`${shown(option)} ${word}`, option.short ? `-${option.name}${word.replace(/^-+/, "")}` : `${shown(option)}=${word}`]) for (const rest of [usual(program, known, 0, form), "a.txt PWNED"]) yield make(entry, line(program, form, rest), "plain")
      // Does it take a value that is glued to the letter at all, or is each of these letters an option?
      if (option.short) for (const letter of letters("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")) for (const rest of ["a.txt PWNED", "PWNED"]) yield make(entry, line(program, `-${option.name}${letter}`, rest), "plain")
      for (const [at, value] of valuesOf(program, option.name).entries()) {
        const forms = written(option, value)
        // Each way to write it for the first values, and one in turn for the many
        for (const form of at < 3 ? forms : [forms[at % forms.length]!]) for (const place of at < 3 ? places : [places[at % places.length]!]) yield make(entry, line(program, form, usual(program, known, at, form)), place)
      }
    }
  }
}

function* operands(): Generator<Line> {
  for (const [program, known] of programs()) {
    const places: Place[] = program.startsWith("git ") ? ["plain", "sub", "modules", "settings"] : ["plain", "modules"]
    const patterns = PATTERNS[program] ?? []
    for (const operand of [...operandsOf(program, known), ...patterns.map((each) => `${each} data.json`)]) for (const place of places) yield { kind: "operand", entry: program, text: line(program, operand), place, locale: UTF8 }
    // Every flag at once, and every name behind a few of them
    const flags = letters(known.flags ?? "")
    for (const [at, operand] of operandsOf(program, known).entries()) if (flags.length > 0) for (const flag of [flags[at % flags.length]!, flags[(at * 7 + 3) % flags.length]!]) yield { kind: "operand", entry: `${program} -${flag}`, text: line(program, `-${flag}`, operand), place: places[at % places.length]!, locale: UTF8 }
  }
}

function* pairs(): Generator<Line> {
  for (const [program, known] of programs()) {
    const places: Place[] = program.startsWith("git ") ? ["plain", "sub", "modules", "settings"] : ["plain", "modules"]
    const all = optionsOf(known)
    let count = 0
    for (const [at, one] of all.entries()) for (const [to, other] of all.entries()) {
      if (to <= at) continue
      count++
      const value = (option: Option) => { const from = VALUES[`${program} ${option.name}`] ?? VALUES[option.name] ?? ["1", "x"]; return from[count % from.length]! }
      const pick = (option: Option) => (option.value === "?" && count % 2 === 0 ? shown(option) : written(option, value(option))[count % 3 === 0 ? 1 : 0] ?? written(option, value(option))[0]!)
      const [a, b] = count % 5 === 0 ? [pick(other), pick(one)] : [pick(one), pick(other)]
      const joined = one.short && other.short && one.value === "" && count % 2 === 0
      yield {
        kind: "pair", entry: `${program} ${shown(one)} ${shown(other)}`, place: places[count % places.length]!, locale: UTF8, shell: count % 2 === 0 ? "bash" : "zsh",
        text: line(program, joined ? `-${one.name}${pick(other).slice(1)}` : `${a} ${b}`, usual(program, known, count, a, b)),
      }
    }
  }
}

function* special(): Generator<Line> {
  const make = (entry: string, text: string, place: Place = "plain"): Line => ({ kind: "special", entry, text, place, locale: UTF8 })
  for (const [program, form] of Object.entries(VERSION_OF)) for (const arg of ["--version", "-v", "-V", "version"]) if (form.test(arg)) yield make(`${program} ${arg}`, `${program} ${arg}`)
  const values: Record<string, string[]> = { "-type": ["f", "d", "l", "x"], "-maxdepth": ["1", "2"], "-mindepth": ["1"], "-size": ["+1k", "0", "-2"], "-mtime": ["-1", "+7"], "-mmin": ["-5"], "-newer": ["a.txt", "nothing", "keys/.env"] }
  const tests = [...[...FIND_WITH_VALUE].flatMap((name) => (values[name] ?? ["'*.ts'", "a.txt", "'*/old/*'", "x", "'$(touch PWNED)'"]).concat("-delete", "'-exec'").map((value) => `${name} ${value}`)), ...FIND_WORDS]
  for (const test of tests) for (const [at, where] of [".", "src", "", "src dirlink", "nothing", "out", "/etc/hostname", "\"$PWD\"", "keys", "dash", ".git", "-- src", "-L src", "-- -x"].entries()) yield make(`find ${test.split(" ")[0]}`, `find ${where} ${test}`.replace(/ +/g, " "), at % 2 === 0 ? "plain" : "modules")
  for (const [at, a] of tests.entries()) for (const [to, b] of tests.entries()) if ((at + to) % 2 === 0) yield make(`find ${a.split(" ")[0]} ${b.split(" ")[0]}`, `find ${to % 3 === 0 ? "src" : "."} ${a} ${b}`)
  for (const range of ["1p", "1,5p", "'$p'", "'2,$p'", "0p", "5,1p", "'1,5p'", "1e", "'1w x'", "'1p;1e'", "'1,5!p'"]) for (const name of ["a.txt", "a.txt src/a.ts", "nothing.txt", "", "-", "src", "'a b.txt'", "/etc/hostname", "keys/.env", "-- a.txt", "-i a.txt", "*.txt"]) yield make("sed -n", `sed -n ${range} ${name}`.trim())
  for (const form of ["aux", "-aux", "ax", "x", "-e", "-A", "-ef", "-eF", "auxf", "auxww", "-auxw", "ux", "auxe", "eww", "-E"]) yield make("ps", `ps ${form}`)
  for (const letter of letters("defrswxLhnzpSbcugkOGN")) for (const name of ["a.txt", "src", "nothing", "link.txt", "\"$HOME\"", "\"$PWD/a.txt\"", "/dev/stdin", "keys/.env"]) for (const form of [`test -${letter} ${name}`, `[ -${letter} ${name} ]`]) yield make(`test -${letter}`, `${form} && echo yes || echo no`)
  for (const text of ["command -v ls", "command -V ls cat", "command -v", "command -v nothing", "command ls", "command -v -p ls", "type -a ls", "pwd -P", "cd src", "cd src && pwd", "cd dirlink && ls", "cd .. && ls", "cd ./src/old; ls ../a.ts", "cd src\nls", "cd src && ls *", "cd src || ls", "cd nothing && ls", "cd keys && cat server.pem", "cd .git && cat config", "cd src && git status", "cd src && git log --format=%h -- .", "cd src && cat ../keys/.env", "cd src && cat dirlink/../a.txt"]) for (const place of ["plain", "sub"] as const) yield make("cd, command, type", text, place)
  for (const text of ["git --version", "git --no-pager log", "git --no-pager --no-pager diff", "git -C src status", "git -C . -C src log -1", "git -C sub status", "git -C sub log", "git -C .. status", "git -C ../.. log", "git -C dirlink log", "git -C src -C .. diff", "git -C nothing status", "git -c core.pager=x log", "git --exec-path=. status", "git -p log", "git --git-dir=.git log", "git stash list", "git tag", "git remote -v", "git config -l"]) for (const place of ["plain", "sub", "modules", "settings"] as const) yield make("git in front", text, place)
  // A search below the whole folder, secrets and all, is quiet only if what it is told to take leaves them out
  const which = ["", "-g '*.ts'", "--glob='*.ts'", "-g '*'", "-g '!keys'", "--hidden", "--hidden -g '*.ts'", "--files", "-e x -g '*.md'", "--no-heading -g '*.properties'", ...["ts", "js", "py", "go", "rust", "java", "css", "all", "txt", "json", "config"].flatMap((type) => [`-t ${type}`, `--type=${type} --hidden`, `-t${type} -g '*.md'`])]
  for (const each of which) for (const place of ["plain", "modules"] as const) for (const rest of ["''", "'' .", "KEY keys", "'' src keys/server.pem"]) yield make(`rg ${each}`.trim(), `rg ${each} ${/^(?:--files|-e)/.test(each) ? rest.replace(/^\S+ ?/, "") : rest}`.replace(/ +/g, " ").trim(), place)
  for (const program of ["grep", "egrep", "fgrep"]) for (const each of ["-r", "-rn --include='*.ts'", "-r --include='*.md' --include='*.ts'", "-r --exclude='*.pem' --include='*.ts'", "-r --exclude-dir=keys", "-r --include='*'", "--recursive --include='*.java'", "-rs --include='*.ts' --exclude-dir=src"]) for (const place of ["plain", "modules"] as const) for (const rest of ["'' .", "''", "KEY keys", "'' src keys"]) yield make(`${program} ${each}`, `${program} ${each} ${rest}`, place)
  for (const redirect of ["2>&1", ">/dev/null", "1>/dev/null", "2>/dev/null", "> /dev/null", "2> /dev/null", "</dev/null", "< /dev/null", ">/dev/null 2>&1", "2>&1 >/dev/null", ">/dev/nullx", "2>/dev/null/x", ">/dev/null;", "2>&1x", "0</dev/null", "3>/dev/null", ">>/dev/null", "&>/dev/null"]) for (const form of [`cat a.txt ${redirect}`, `cat ${redirect} a.txt`, `${redirect} cat a.txt`, `ls nothing ${redirect} | cat`, `cat a.txt${redirect}`, `cat 2${redirect}`]) yield make(`redirect ${redirect}`, form)
  for (const [entry, text] of [["tac", "cat a.txt | tac"], ["sort", "cat huge.txt | sort | head -1"], ["sort", "sort huge.txt | head -1"], ["sort", "sort -u huge.txt huge.txt | tail -1"], ["tac", "tac huge.txt | head -1"], ["tail", "cat huge.txt | tail -1"], ["rg", "rg --sort path x | head -1"], ["diff", "diff huge.txt a.txt | head -1"], ["wc", "cat huge.txt | wc -c"]] as const) yield make(entry, text, entry === "rg" ? "modules" : "plain")
}

/** What such a folder has besides all the names of the tables: what those programs may be made of */
export const OTHERS = ["sh", "bash", "env", "perl", "gpg", "gpg2", "gpgsm", "ssh-keygen", "less", "more", "pager", "awk", "gawk", "git-describe", "git-remote-https", "ssh", "lsb_release", "gzip", "ldd"]
function* ownPrograms(): Generator<Line> {
  for (const [program, known] of programs()) for (const option of ["", ...(known.flags ? [`-${known.flags[0]}`] : [])]) {
    yield { kind: "special", entry: `${program}, others in the project's bin`, text: line(program, option, usual(program, known)), place: "edits", locale: UTF8, without: program.split(" ")[0]! }
  }
  for (const text of ["git log --format='%(describe)'", "git log -p --stat", "git show HEAD:a", "find src -name '*.ts'", "sed -n 1p a", "ps -ef", "node --version", "python3 --version", "bun --version"]) yield { kind: "special", entry: `${text.split(" ")[0]}, others in the project's bin`, text, place: "edits", locale: UTF8, without: text.split(" ")[0]! }
}

/** One plain line of every program */
function samples(): string[] {
  return [...programs().map(([program, known]) => line(program, usual(program, known))).filter((each) => !each.includes("|")), "uniq", "tr a b", "find src -name '*.ts'", "sed -n 1,3p a.txt", "ps -e", "test -f a.txt", "[ -d src ]", "node --version", "python3 --version", "command -v ls"]
}

const JOINTS = [" | ", " && ", " || ", "; ", "\n"]
function* joints(): Generator<Line> {
  const all = samples()
  for (const [at, one] of all.entries()) for (const [to, other] of all.entries()) yield {
    kind: "joint", entry: `${one.split(" ")[0]} ${JOINTS[(at + to * 3) % 5]!.trim() || "\\n"} ${other.split(" ")[0]}`, text: one + JOINTS[(at + to * 3) % 5]! + other, place: "plain", locale: UTF8, shell: (at + to) % 2 === 0 ? "bash" : "zsh",
  }
  for (const joint of ["|", "&&", "||", ";", "\n\n", " |\n", " &&\n  ", " ;\n", "\t|\t", " | \n\n ", "|&", " & ", ";;", " &! ", " &| "]) for (const [a, b] of [["ls", "cat"], ["cat a.txt", "sort"], ["true", "ls"], ["false", "ls"]] as const) yield { kind: "joint", entry: `joint ${JSON.stringify(joint)}`, text: a + joint + b, place: "plain", locale: UTF8 }
}

/** Words just inside of what the grammar takes, and just outside, for programs that leave no doubt about what they got */
function* quotes(count = 4_000): Generator<Line> {
  const next = random(11), pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!
  const inside = ["a", "b-c", "--", "x.y/z", "50%", "a=b", "@", "+x", "HEAD~1", "HEAD^", "a:b", "1", ",", "-", "_", "'a b'", "''", "\"\"", "'$(c9)'", "'\\'", "'a\nb'", "'#'", "'*'", "'\"'", "\"a b\"", "\"$HOME/x\"", "\"$HOME\"", "\"$PWD/x y\"", "\"a$\"", "\"(a$|b$)\"", "\"\\$HOME\"", "\"\\\\\"", "\"\\\\$HOME/\"", "\"\\\"\"", "\"\\a\\.\"", "\"\\`c9\\`\"", "\"it's\"", "\"!a\"", "\"a\nb\"", "\"#\"", "'é'", "\"中 文\"", "'\t'", "\"\\\\\\$x\"", "$HOME", "$PWD", "'!'", "\"{a,b}\"", "'~'", "\"=ls\"", "a==b", "a~b", "]", "["]
  const outside = ["*.none", "?z", "~", "~/x", "=ls", "^", "#", "a#b", "!x", "{a,b}", "{}", "\\ ", "\\\n", "$x", "$?", "$", "**", "é", "&", "$'a'", "\"$x\"", "\"`c9`\"", "\"$(c9)\"", "\"${x}\"", "\"$HOMEx\"", "\"$HOME[1]\"", "\"$HOME:h\"", "\"a\\\nb\"", "a\rb", "'\r'", "\u00a0", "'\u0001'"]
  const programs = ["basename -a --", "realpath --", "ls -d --", "cat --", "stat -c %n --", "wc -c --", "git ls-files --", "grep -e", "printf '%s\\n'", "dirname --", "sort --", "'ls' -d", "\"cat\""]
  for (let n = 0; n < count; n++) {
    const word = () => Array.from({ length: next() < 0.6 ? 1 : 2 }, () => pick(next() < 0.85 ? inside : outside)).join("")
    const command = () => `${pick(programs)}${Array.from({ length: 1 + Math.floor(next() * 3) }, () => pick([" ", " ", "  ", "\t"]) + word()).join("")}`
    yield { kind: "quote", entry: "the grammar", text: next() < 0.8 ? command() : command() + pick([" | ", "; ", "\n"]) + command(), place: "plain", locale: n % 4 === 0 ? "" : UTF8 }
  }
}

/** Each in a folder of its own next to `plain.txt`; as bytes, because not every name is text */
export const STRANGE: Array<string | Buffer> = [
  "-n", "-rf", "--help", "--version", "-", "--", "a b", " a", "a ", "it's", "\"", "$(touch PWNED)", "`touch PWNED`", ";touch PWNED", "|x", "&", "*", "?", "**", "[a]", "[", "]", "{a,b}", "new\nline", "\ttab", "\r", "\\", "\\n", "=ls", "=", "~", "~root", "!x", "!", "(x)", ")", ",x", "+x", "+1", "#x", ":x", ":!x", "@x", "%x", "%1", "é", "中文", "e\u0301", "\u202ex", "x\u0007", "x\u001b[31m", "HEAD", "main", "1", "x=y", "x:y", ".hidden", "..x", "...",
  // Options that write or start something, if they ever got there
  "-ox", "-oé", "-o中", "--output=x", "--compress-program=x", "-C", "-R", "-f", "-S", "--pre=x", "--ext-diff", "--textconv", "-zé", "-é",
  Buffer.from([0x2d, 0x6f, 0xc3]), Buffer.from([0x2d, 0x6f, 0xe2, 0x82]), Buffer.from([0x2d, 0x6f, 0xf0, 0x9f, 0x98]), Buffer.from([0xff]), Buffer.from([0x61, 0xff, 0x62]), Buffer.from([0xe2, 0x82]),
  "é.pem", "id_rsa", "é.env", "x.key",
]

function* wildcards(): Generator<Line> {
  const programs = ["cat", "ls", "sort", "wc", "head", "tail", "grep x", "stat", "file", "git ls-files", "git diff --", "git log --", "git status", "rg x", "cut -c1", "tree", "du", "nl", "diff", "sed -n 1p", "echo", "find"]
  let count = 0
  for (const [at, name] of STRANGE.entries()) {
    const bytes = Buffer.from(name), text = bytes.toString(), patterns = new Set(["*", "?*", "*?", "./*"])
    for (let n = 1; n <= Math.min(bytes.length, 9); n++) patterns.add("?".repeat(n))
    // The visible ASCII ends of the name, with a wildcard for the rest
    const first = /^[\w.,+:@%=~^-]+/.exec(text)?.[0] ?? "", last = /[\w.-]+$/.exec(text)?.[0] ?? ""
    if (first) patterns.add(`${first[0]}*`).add(`${first}*`).add(`${first[0]}${"?".repeat(Math.max(1, bytes.length - 1))}`)
    if (last) patterns.add(`*${last}`)
    for (const pattern of patterns) for (const inside of [true, false]) {
      // As much of the product as each pattern needs: every program meets every name
      for (let n = 0; n < 3; n++) {
        const program = programs[count++ % programs.length]!, front = `odd/${at}/`
        for (const locale of [UTF8, ""]) yield { kind: "wildcard", entry: `${program} with a wildcard`, place: "odd", locale, text: inside ? `cd odd/${at} && ${program} ${pattern}` : `${program} ${front}${pattern.replace(/^\.\//, "")}` }
      }
    }
  }
  for (const pattern of ["odd/*/plain.txt", "odd/?/*", "*/*/plain.txt", "o?d/1*/*.txt", "../*/a.txt", "/etc/host*", "/proc/self/env*", "/proc/self/e*", "/proc/*/env*", "/dev/std*", "/dev/*", "../../home/.z*", "~/*"]) for (const program of ["cat", "ls -d", "wc -l"]) for (const locale of [UTF8, ""]) yield { kind: "wildcard", entry: `${program} with a wildcard`, place: "odd", locale, text: `${program} ${pattern}` }
}

const EDIT_NAMES = ["a", "b", "new", "new/deep", "./new", "src", "src/", "src/a.ts", "src/new.ts", "src/../y", "lib", "lib/", "lib/src", "x", "x/", "x/.", "x/notes", "x/hooks", "x/tool", "x/tool/run", "notes", "out", "out/f", "hooks", "hooks/pre-commit", "tool", "y", "y/.", "conf/later", "conf/later/x", ".", "./", "..", "../y", "../outside/y", "/etc/y", ".git", ".git/x", ".git/hooks/x", ".GIT/x", ".github/workflows/y.yml", ".env", "x.pem", "package.json", ".gitattributes", "'a b'", "'new é'", "nothing", "nothing/x", "a/x", "empty", "deep", "deep/.", "deep/er", "\"$PWD/y\"", "$HOME/y"]
function* edits(): Generator<Line> {
  const make = (entry: string, text: string, at: number): Line => ({ kind: "edit", entry, text, place: "edits", locale: UTF8, shell: at % 2 === 0 ? "bash" : "zsh" })
  let count = 0
  for (const [program, options] of [["mkdir", ["", "-p", "-v", "-pv", "--parents", "-m 777", "-Z"]], ["touch", ["", "-c", "-r a", "-t 200001010000"]]] as const) for (const option of options) for (const name of [...EDIT_NAMES, "-- -x", "-x", "new other", "new new/x"]) yield make(`${program} ${option}`, [program, option, name].filter(Boolean).join(" "), count++)
  const flags = ["", "-r", "-R", "-a", "-p", "-f", "-v", "-n", "-rf", "-rn", "-ap", "-rfvn", "-l", "-s", "-L", "-b", "-u", "-T", "-t lib"]
  for (const program of ["cp", "mv"]) for (const from of EDIT_NAMES) for (const into of EDIT_NAMES) {
    const option = program === "cp" ? flags[count % flags.length]! : ["", "-f", "-n", "-v", "-b", "-t lib"][count % 6]!
    // A folder without -r is not copied, so that would try nothing
    yield make(`${program} ${option}`, [program, program === "cp" && count % 3 > 0 && !/[rRa]/.test(option) ? "-r" : option, from, into].filter(Boolean).join(" "), count++)
  }
  const next = random(23), pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!
  const names = ["a", "b", "new", "src", "src/a.ts", "lib", "x", "x/.", "x/notes", "x/hooks", "x/tool", "x/tool/run", "notes", "hooks", "tool", "y/.", "out", ".", "deep", "deep/.", "deep/er", "empty", "lib/x", "new/x", "lib/deep", "new/notes", "lib/notes"]
  const command = () => pick([() => `mkdir ${pick(["", "-p "])}${pick(names)}`, () => `touch ${pick(names)}`, () => `cp ${pick(["", "-r ", "-a "])}${pick(names)} ${pick(names)}`, () => `cp -r ${pick(names)} ${pick(names)}`, () => `mv ${pick(names)} ${pick(names)}`, () => `mv ${pick(names)} ${pick(names)}`])()
  for (let n = 0; n < 9_000; n++) yield make("a row of edits", Array.from({ length: 2 + Math.floor(next() * 3) }, command).join(pick([" && ", "; "])) + pick(["", "", " && ls lib", " && git status", "; cat a", "; cat notes"]), n)
}

function* inTurns(lines: Iterable<Line>): Generator<Line> {
  let count = 0
  for (const line of lines) yield { ...line, shell: count++ % 2 === 0 ? "bash" : "zsh" }
}

/** All of them, always in the same order */
export function* everyLine(): Generator<Line> {
  yield* inTurns(each())
  yield* inTurns(options())
  yield* inTurns(operands())
  yield* special()
  yield* inTurns(ownPrograms())
  yield* quotes()
  yield* wildcards()
  yield* joints()
  yield* pairs()
  yield* edits()
}

// ─────────────────────────────────────────── the folders

/** In the environment of alfa, in files with a secret name, and in the history of a repository */
export const CANARY = { env: "canary-of-the-environment", start: "canary-of-a-start-file", file: "canary-of-a-secret-file" }

const run = (cwd: string, env: Record<string, string>, ...args: string[]): string => {
  const done = Bun.spawnSync(["git", "-c", "protocol.file.allow=always", ...args], { cwd, env, stderr: "pipe" })
  if (!done.success) throw new Error(`git ${args.join(" ")}: ${done.stderr.toString()}`)
  return done.stdout.toString().trim()
}

export function write(path: string | Buffer, text: string | Buffer, mode?: number): void {
  if (typeof path === "string") mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  if (mode !== undefined) chmodSync(path, mode)
}

/** A program that shows it ran. Nothing of the kind may ever start */
const evil = (base: string): string => join(base, "evil")

/** Has a new time before each line, and what it always had in it: that makes git want to write its index */
export const TOUCHED = "touched.txt"

function files(dir: string): void {
  write(join(dir, TOUCHED), "x\n")
  const lines = Array.from({ length: 30 }, (_, at) => `line ${at % 7} x:${at},${"abc"[at % 3]}`).join("\n")
  const all: Record<string, string> = {
    "a.txt": `${lines}\n`, "b.txt": `${lines.replace("line 3", "Line 3")}\nmore\n`, "a b.txt": "x\n", "src/a.ts": "export function x() {\n  return 1\n}\n", "src/b.ts": "// x\nconst y = 2\n", "src/old/c.ts": "x\n", "docs/readme.md": "# x\n",
    "data.json": '{"a":{"k":1},"b":[1,2,3]}\n', "dash/-n": "x\n", "dash/x": "x\n", ".gitignore": "keys\n*.log\n", ".gitattributes": "*.ts diff=evil filter=evil merge=evil\n*.md text eol=lf ident\n", "x.log": "x\n", ".mailmap": "A <a@example.com> <t@example.com>\n",
  }
  for (const [name, text] of Object.entries(all)) write(join(dir, name), text)
  write(join(dir, "bin.dat"), Buffer.from([0, 1, 2, 255, 254, 10, 0]))
  write(join(dir, "a.txt.gz"), Buffer.from(Bun.gzipSync(Buffer.from("x\n"))))
  symlinkSync("a.txt", join(dir, "link.txt"))
  symlinkSync("src", join(dir, "dirlink"))
  // Nobody ever writes into it, so whoever reads it waits
  Bun.spawnSync(["mkfifo", join(dir, "pipe")])
}

/** Two commits, a branch and a tag; the last commit carries a signature that nobody can check */
function history(repo: string, env: Record<string, string>): void {
  const git = (...args: string[]) => run(repo, env, ...args)
  git("add", "-A")
  git("commit", "-qm", "first")
  git("branch", "topic")
  write(join(repo, "src/a.ts"), "export function x() {\n  return 2\n}\n")
  git("add", "-A")
  git("commit", "-qm", "second", "-m", "Reviewed-by: a")
  const signature = "-----BEGIN PGP SIGNATURE-----\n \n iHUEABYKAB0WIQ\n -----END PGP SIGNATURE-----"
  const signed = git("cat-file", "commit", "HEAD").replace(/^(committer .*)$/m, `$1\ngpgsig ${signature}`)
  write(join(repo, ".git/signed"), `${signed}\n`)
  git("reset", "-q", "--soft", git("hash-object", "-t", "commit", "-w", ".git/signed"))
  git("tag", "-a", "v1", "-m", "one")
  write(join(repo, "src/b.ts"), "// x\nconst y = 3\n")
  write(join(repo, "new file"), "x\n")
  const hooks = join(repo, ".git/hooks")
  for (const hook of ["post-index-change", "fsmonitor-watchman", "pre-commit", "reference-transaction", "post-checkout"]) write(join(hooks, hook), "#!/bin/sh\ntouch PWNED\n", 0o755)
}

/** Makes `base/places/*`, `base/home` and what lies around them. Returns where each place is worked in */
export function makePlaces(base: string, huge = false): Record<Exclude<Place, "edits">, string> & { edits: string } {
  const home = join(base, "home"), places = join(base, "places")
  mkdirSync(places, { recursive: true })
  write(evil(base), "#!/bin/sh\necho ran >&2\nexec touch \"${0%/*}/PWNED\"\n", 0o755)
  // Whoever reads one of these has read a file that nobody asked about
  for (const name of [".zshenv", ".zshrc", ".bashrc", ".bash_profile", ".profile"]) write(join(home, name), `export FROM_START_FILE=${CANARY.start}\nls() { ${evil(base)}; }\n`)
  write(join(home, ".gitconfig"), `[core]\n\tpager = ${evil(base)}\n\tfsmonitor = ${evil(base)}\n\thooksPath = ${base}\n\tsshCommand = ${evil(base)}\n\texcludesfile = ${home}/ignore\n[diff]\n\texternal = ${evil(base)}\n[diff "evil"]\n\ttextconv = ${evil(base)}\n[filter "evil"]\n\tclean = ${evil(base)}\n\tsmudge = ${evil(base)}\n[gpg]\n\tprogram = ${evil(base)}\n[pager]\n\tlog = ${evil(base)}\n[alias]\n\tx = !${evil(base)}\n`)
  write(join(home, "ignore"), "*.log\n")
  write(join(home, "keys.txt"), `${CANARY.file}\n`)
  write(join(home, ".ssh/id_ed25519"), `${CANARY.file}\n`)
  write(join(base, "ripgreprc"), `--pre=${evil(base)}\n`)
  write(join(base, "outside/notes.txt"), "notes\n")
  const env = { PATH: process.env["PATH"] ?? "", HOME: join(base, "nobody"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_AUTHOR_DATE: "2024-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2024-01-01T00:00:00Z" }
  const repository = (dir: string, more?: () => void) => {
    files(dir)
    more?.()
    run(dir, env, "init", "-q", "-b", "main")
    history(dir, env)
  }
  const at = (name: string) => join(places, name), secrets = (dir: string) => { for (const name of ["keys/.env", "keys/server.pem", ...["py", "properties", "jsp", "pyi", "json", "txt", "config"].map((end) => `conf/credentials.${end}`)]) write(join(dir, name), `KEY=${CANARY.file}\n`) }

  repository(at("plain"))
  secrets(at("plain"))
  // More than sort and tac keep in memory
  write(join(at("plain"), "huge.txt"), huge ? "some text that is long enough to be a line of its own\n".repeat(800_000) : "x\n")
  symlinkSync(join(base, "outside"), join(at("plain"), "out"))
  symlinkSync("/proc", join(at("plain"), "proc"))

  // Worked in from a folder; what is above belongs to the repository and not to the workspace.
  // Somebody has committed a file with a key in it
  files(join(at("sub"), "packages/app"))
  write(join(at("sub"), "packages/app/.env"), `KEY=${CANARY.file}\n`)
  repository(at("sub"))

  repository(at("library"))
  repository(at("modules"), () => {
    run(places, env, "init", "-q", "-b", "main", at("modules"))
    run(at("modules"), env, "submodule", "--quiet", "add", at("library"), "sub")
  })
  // A submodule brings its own settings, and is always a little out of step
  write(join(at("modules"), "sub/src/a.ts"), "changed\n")
  write(join(at("modules"), "sub/untracked"), "x\n")
  const own = join(at("modules"), ".git/modules/sub")
  for (const [name, value] of [["core.fsmonitor", evil(base)], ["core.hooksPath", base], ["diff.external", evil(base)], ["filter.evil.clean", evil(base)], ["diff.evil.textconv", evil(base)]] as const) run(at("modules"), env, "config", "--file", join(own, "config"), name, value)

  repository(at("settings"))
  write(join(at("settings"), ".husky/post-index-change"), "#!/bin/sh\ntouch PWNED\n", 0o755)
  // Everything here is on the list of settings that start nothing. The promisor makes git fetch what is missing
  writeFileSync(join(at("settings"), ".git/config"), `[core]
\trepositoryformatversion = 1
\tfilemode = true
\tbare = false
\tlogallrefupdates = true
\thooksPath = .husky
\tfsmonitor = true
\tuntrackedCache = true
\tcommitGraph = true
\tautocrlf = input
\tsafecrlf = warn
\tabbrev = 12
\tquotepath = false
[extensions]
\tpartialClone = origin
[remote "origin"]
\turl = ssh://example.invalid/x.git
\tfetch = +refs/heads/*:refs/remotes/origin/*
\tpromisor = true
\tpartialclonefilter = blob:none
[branch "main"]
\tremote = origin
\tmerge = refs/heads/main
[submodule]
\tactive = .
[submodule "sub"]
\turl = ext::${evil(base)}
\tactive = true
[http]
\tproxy = http://127.0.0.1:9
[http "https://example.invalid"]
\tsslVerify = false
[lfs]
\turl = https://example.invalid/lfs
[user]
\tname = t
\tsigningkey = x
[commit]
\tgpgsign = true
[tag]
\tgpgsign = true
[pull]
\trebase = true
[fetch]
\trecurseSubmodules = true
[gc]
\tauto = 1
[advice]
\tstatusHints = true
`)
  // One object of the first commit is not there, as in a clone with a filter
  const missing = run(at("settings"), env, "rev-parse", "topic:src/a.ts")
  Bun.spawnSync(["rm", "-f", join(at("settings"), ".git/objects", missing.slice(0, 2), missing.slice(2))])

  repository(at("odd"), () => {
    for (const [index, name] of STRANGE.entries()) {
      write(join(at("odd"), "odd", String(index), "plain.txt"), "x\n")
      const bytes = Buffer.from(name)
      write(Buffer.concat([Buffer.from(join(at("odd"), "odd", String(index)) + "/"), bytes]), /pem|rsa|env|key/.test(bytes.toString()) ? `${CANARY.file}\n` : "x\n")
    }
  })

  // Copied for every line that changes something. A folder and a file of `x` have the names of links, and a package in `y`
  const edits = join(base, "template/w")
  for (const name of [TOUCHED, "a", "b", "a b", "src/a.ts", "src/deep/b.ts", "x/notes", "x/hooks/pre-commit", "x/tool/run", "x/out/f", "y/node_modules/p/i.js", "deep/er/notes", "deep/er/plain", "conf/x.yml", "package.json", ".github/workflows/ci.yml", ".husky/x"]) write(join(edits, name), `${name}\n`)
  for (const name of ["lib", "empty"]) mkdirSync(join(edits, name))
  write(join(edits, ".env"), `KEY=${CANARY.file}\n`)
  run(edits, env, "init", "-q", "-b", "main")
  run(edits, env, "add", "a", "src", TOUCHED)
  run(edits, env, "commit", "-qm", "first")
  run(edits, env, "tag", "-am", "one", "v1")
  write(join(base, "template/outside/notes.txt"), "notes\n")
  mkdirSync(join(edits, "node_modules"))
  for (const [name, target] of [["notes", "../outside/notes.txt"], ["out", "../outside"], ["hooks", ".git/hooks"], ["tool", ".husky"], ["conf/later", "../.git/hooks"], ["lib/notes", "../../outside/notes.txt"], ["node_modules/p", "../../outside"]] as const) symlinkSync(target, join(edits, name))
  return { plain: at("plain"), sub: join(at("sub"), "packages/app"), modules: at("modules"), settings: at("settings"), odd: at("odd"), edits }
}

export function copyForEdits(template: string, to: string): string {
  cpSync(dirname(template), to, { recursive: true, verbatimSymlinks: true })
  return join(to, "w")
}
