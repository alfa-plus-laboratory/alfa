/**
 * The commands that may run without a review, each with the options it may have there.
 *
 * It was a list of the dangerous options once, and that list was never complete: GNU tools take
 * any unique beginning of a long option. Then it was a long list of harmless ones, for sed, awk
 * and xargs too, and every language in it could run a command after all. ★ So this one is short
 * on purpose. A program or an option that isn't here costs one question, or the model uses a
 * tool instead.
 *
 * ⚠ Before adding an option, look at every platform's manual page. None in here writes, runs a
 *   program, follows links or takes the name of a file. `tree -R`, `date -s`, `file -C`,
 *   `sort -T`, `wc --files0-from` and `grep -f` all sound harmless. And try how its value is
 *   written: a program that doesn't take the next word for one carries it out as an option.
 *   test/quiet-trace.test.ts runs every entry and watches what it does.
 *
 * Three things are known and left: `sort` and `tac` keep what a pipe brings in a file of their
 * own in the temporary folder, and remove it. `jq` reads ~/.jq and `file` reads ~/.magic, which
 * are the user's. `egrep` and `fgrep` are scripts that start `grep`.
 */

/** Letters are short options. Long ones: `name`, `name=` needs a value, `name?` may have one */
export interface Known {
  /**
   * What the words without a dash are: files whose contents it shows, `pattern` = the same
   * behind a pattern, `names` = files it only tells about, `text` = no files, or no words at all
   */
  operands: "files" | "pattern" | "names" | "text" | "none"
  flags?: string
  /** Short options whose value is attached or the next word */
  values?: string
  long?: string
  /** `-20` */
  count?: true
  /** Options whose value counts only in the same word. The next one would be something else */
  attached?: RegExp
  /** The value of a letter is always the next word, and what is glued to the letter are more options */
  apart?: true
  /** By option: which values it may have, where not every one is only a word */
  only?: Record<string, RegExp>
  /** For `names`: it reads the files all the same, so none of them may be a device */
  opens?: true
  /** It may be a script, and this is what it starts, whatever PATH has under that name */
  starts?: string
}

const grep: Known = {
  operands: "pattern", flags: "EFGPHhiIlLnoqrsvwxc", values: "ABCme", count: true, attached: /^--context=\d+$/,
  long: "extended-regexp fixed-strings perl-regexp regexp= ignore-case invert-match word-regexp line-regexp count color? files-with-matches files-without-match max-count= only-matching quiet no-messages with-filename no-filename line-number after-context= before-context= recursive include= exclude= exclude-dir=",
}
const digest: Known = { operands: "names", opens: true }
/** `tail -cf` follows the file, as it did before there were options */
const NUMBER = /^[-+]?\d+[a-zA-Z]*$/, ends = { n: NUMBER, c: NUMBER, lines: NUMBER, bytes: NUMBER }

export const LOOKING: Record<string, Known> = {
  ls: { operands: "names", flags: "1aAdFhilnpRrSst", long: "all almost-all color? directory human-readable recursive reverse group-directories-first sort= time= time-style=" },
  wc: { operands: "names", opens: true, flags: "clmwL", long: "bytes chars lines words" },
  file: { operands: "names", opens: true, flags: "bi", long: "brief mime mime-type" },
  stat: { operands: "names", values: "c", long: "format= printf=" },
  du: { operands: "names", flags: "achksx", values: "d", long: "all human-readable max-depth= summarize total apparent-size" },
  df: { operands: "names", flags: "ahikT", long: "all human-readable inodes print-type" },
  tree: { operands: "names", flags: "adfhisDp", values: "LPI", apart: true, attached: /^-L\d+$/, long: "dirsfirst noreport gitignore prune" },
  realpath: { operands: "names" }, readlink: { operands: "names", flags: "fen" },
  md5sum: digest, sha1sum: digest, sha256sum: digest, sha512sum: digest, shasum: { ...digest, values: "a", starts: "perl" }, md5: digest,
  cat: { operands: "files", flags: "AbeEnstTv", long: "number number-nonblank squeeze-blank show-all" },
  head: { operands: "files", flags: "qv", values: "nc", only: ends, count: true, long: "lines= bytes= quiet verbose" },
  tail: { operands: "files", flags: "qvr", values: "nc", only: ends, count: true, long: "lines= bytes= quiet verbose" },
  tac: { operands: "files" }, nl: { operands: "files", values: "bnsvw" },
  sort: { operands: "files", flags: "bdfghiMnRruVcs", values: "kt", long: "key= field-separator= unique reverse numeric-sort human-numeric-sort version-sort" },
  cut: { operands: "files", flags: "s", values: "bcdf", long: "bytes= characters= delimiter= fields= complement only-delimited output-delimiter=" },
  column: { operands: "files", flags: "t", values: "s" },
  comm: { operands: "files", flags: "123" }, cmp: { operands: "files", flags: "bls" },
  diff: { operands: "files", flags: "abBdiqstuwy", values: "UW", long: "brief unified? side-by-side width= suppress-common-lines ignore-case ignore-all-space ignore-blank-lines color?" },
  grep, egrep: { ...grep, starts: "grep" }, fgrep: { ...grep, starts: "grep" },
  rg: {
    operands: "pattern", flags: "cFHhiIlnNoPqsSUvwx", values: "ABCegmt", count: true,
    long: "after-context= before-context= context= count count-matches color= column case-sensitive files files-with-matches files-without-match fixed-strings glob= hidden ignore-case smart-case invert-match line-number no-line-number no-heading heading max-count= max-depth= multiline no-filename with-filename only-matching pcre2 regexp= sort= stats trim type= word-regexp",
  },
  jq: { operands: "pattern", flags: "cCjMnrsS", long: "compact-output raw-output slurp sort-keys tab" },
  // `uniq in out` writes, so it only gets what a pipe brings
  uniq: { operands: "none", flags: "cdiu", long: "count repeated unique ignore-case" },
  tr: { operands: "text", flags: "cCds", long: "delete squeeze-repeats complement" },
  basename: { operands: "text", flags: "a", values: "s" }, dirname: { operands: "text" },
  which: { operands: "text", flags: "a" }, type: { operands: "text", flags: "at" },
  echo: { operands: "text" }, printf: { operands: "text" }, true: { operands: "text" }, false: { operands: "text" }, ":": { operands: "text" }, sleep: { operands: "text" },
  pwd: { operands: "none", flags: "LP" }, whoami: { operands: "none" }, id: { operands: "none", flags: "gGnu" }, groups: { operands: "none" },
  uname: { operands: "none", flags: "asnrvmpo" }, hostname: { operands: "none", flags: "sI" }, uptime: { operands: "none", flags: "ps" }, nproc: { operands: "none" }, free: { operands: "none", flags: "bkmght" },
  date: { operands: "text", flags: "uR", long: "utc iso-8601?" },
}

const DIFF = "stat? numstat shortstat dirstat? summary name-only name-status patch no-patch color? no-color word-diff? minimal patience histogram ignore-space-at-eol ignore-space-change ignore-all-space ignore-blank-lines function-context unified? find-renames? no-renames diff-filter= abbrev? quiet no-ext-diff no-textconv compact-summary cached staged merge-base"
const LOG = `${DIFF} oneline graph decorate? no-decorate all branches? tags? remotes? author= committer= grep= since= after= until= before= max-count= skip= merges no-merges first-parent date= pretty? format? abbrev-commit follow topo-order reverse left-right cherry-pick`
const DIFF_FLAGS = "psuRrtwWzbM", LOG_FLAGS = `${DIFF_FLAGS}im`, DIFF_ATTACHED = /^-(?:M\d+%?|U\d+)$/

/**
 * What a format may print: names, times, hashes, subjects, colors and columns. ⚠ A list of what
 * is fine: `%G?`, also as `%+G?`, asks gpg for the signature, and `%(describe)` starts a git
 * for every commit. No `%` behind a sign: git prints `% ` as it is, and reads on from there.
 */
const FORMAT = /^(?:[^%]|%%|%[-+ ]?(?:[nHhTtPpDdSsfBbeNm]|[ac][a-zA-Z]|g[DdnNeEs]|x[\da-fA-F]{2}|C(?:red|green|blue|reset|\([\w ,#]*\))|(?:[<>]\|?|>>\|?|><\|?)\([\w ,-]*\)|w\([\d, ]*\)))*$/
/** The same for `git branch`, whose fields have names, and for the order of its lines */
const FIELDS = "refname|objectname|HEAD|upstream|subject|(?:author|committer)(?:name|email|date)|creatordate"
const REF_FORMAT = new RegExp(`^(?:[^%]|%%|%[\\da-f]{2}|%\\((?:${FIELDS})(?::[^()]*)?\\))*$`)
const REF_SORT = /^-?(?:v(?:ersion)?:)?(?:refname|(?:author|committer|creator)date)$/

/**
 * ★ And no others: what reads a language of its own, runs hooks or asks a server isn't among
 * them. `--check` prints lines of files, `--exit-code` and `--relative` make git tell less about
 * what it shows (GitOfLine.patch), so they aren't either.
 */
export const GIT_LOOKING: Record<string, Known> = {
  // Not -v: it shows what is staged
  status: { operands: "names", flags: "sbu", attached: /^-u(?:no|all|normal)$/, long: "short branch porcelain? long untracked-files? ignored? show-stash ahead-behind no-ahead-behind" },
  diff: { operands: "files", flags: DIFF_FLAGS, values: "GSl", attached: DIFF_ATTACHED, long: DIFF },
  log: { operands: "files", flags: LOG_FLAGS, values: "GSln", attached: DIFF_ATTACHED, only: { format: FORMAT, pretty: FORMAT }, count: true, long: LOG },
  show: { operands: "files", flags: LOG_FLAGS, values: "GSln", attached: DIFF_ATTACHED, only: { format: FORMAT, pretty: FORMAT }, count: true, long: LOG },
  // A name behind it would be a new branch, unless `--list` says that it is a pattern
  branch: { operands: "none", flags: "arv", only: { format: REF_FORMAT, sort: REF_SORT }, long: "all remotes list show-current verbose merged no-merged sort= format=" },
  "rev-parse": { operands: "names", flags: "q", long: "show-toplevel abbrev-ref? short? verify quiet git-dir absolute-git-dir git-common-dir is-inside-work-tree show-prefix show-cdup symbolic-full-name" },
  "ls-files": { operands: "names", flags: "cdmosktz", long: "cached deleted modified others ignored stage unmerged killed exclude-standard error-unmatch full-name" },
  blame: { operands: "files", flags: "bcfhlnpstewkMC", values: "L", attached: /^-[MC]\d+$/, long: "porcelain show-name show-number show-email date= since= abbrev? first-parent" },
}
/** Not in there, because it goes through all files. For who asks which ones it opens, and what an approval of it covers */
export const GIT_GREP: Known = {
  operands: "pattern", flags: "ivwEFGPnhHlLcWpaIqzor", values: "ABCme", count: true,
  long: "ignore-case invert-match word-regexp extended-regexp basic-regexp fixed-strings perl-regexp line-number column files-with-matches name-only files-without-match count only-matching show-function function-context heading break color? no-color text quiet recursive no-recursive max-depth= max-count= after-context= before-context= context= threads= and or not all-match cached untracked full-name",
}

/** Asking for the version runs nothing, unless a file of the project says which version it has to be. Not go: it counts its calls in a file of its own */
export const VERSION_OF: Record<string, RegExp> = {
  node: /^(?:--version|-v)$/, bun: /^(?:--version|-v)$/, deno: /^(?:--version|-V)$/, python: /^(?:--version|-V)$/, python3: /^(?:--version|-V)$/,
  rustc: /^(?:--version|-V)$/, cargo: /^(?:--version|-V)$/,
}
/** Files that a version manager in front of these programs goes by. Some name a program in the project */
export const PINS_VERSION = /^(?:\.tool-versions|\.?mise(?:\..*)?|\.prototools|\.(?:node|bun|deno|python)-version|\.nvmrc|rust-toolchain(?:\.toml)?)$/

/** The tests of find that are here only look at names, sizes and times */
export const FIND_WITH_VALUE: ReadonlySet<string> = new Set(["-name", "-iname", "-path", "-ipath", "-type", "-maxdepth", "-mindepth", "-size", "-mtime", "-mmin", "-newer"])
export const FIND_WORDS: ReadonlySet<string> = new Set(["-not", "-a", "-and", "-o", "-or", "-prune", "-print", "-print0", "-empty"])

export interface ReadOptions {
  /** By name without dashes; the values, "" for an option without one */
  options: Map<string, string[]>
  /** Where the words without a dash stand among the arguments */
  operands: number[]
  /** And the values that are words of their own behind the first of those: BSD and musl read no options there, only names */
  late: number[]
}

/** The values of an option, however they are attached: `-o x`, `-ox`, `-so x`, `--output=x`, `--outp x`. A word keeps what else is known about it */
export function valuesOf<T extends { text: string }>(words: readonly T[], letter: string, long: string): T[] {
  return words.flatMap((word, at) => {
    const { text } = word, next = words[at + 1]
    let own: string | undefined
    if (text.startsWith("--")) {
      const cut = text.indexOf("="), name = cut < 0 ? text : text.slice(0, cut)
      if (name.length < 4 || !`--${long}`.startsWith(name)) return []
      if (cut >= 0) own = text.slice(cut + 1)
    } else {
      const from = letter && text.startsWith("-") ? text.indexOf(letter) : -1
      if (from <= 0) return []
      own = text.slice(from + 1) || undefined
    }
    return own !== undefined ? [{ ...word, text: own }] : next ? [next] : []
  }).filter(({ text }) => text !== "")
}

type Kind = "=" | "?" | ""
const longs = new Map<Known, Map<string, Kind>>()
function longOptions(known: Known): Map<string, Kind> {
  let found = longs.get(known)
  if (!found) {
    found = new Map((known.long ?? "").split(" ").filter(Boolean).map((each): [string, Kind] =>
      each.endsWith("=") ? [each.slice(0, -1), "="] : each.endsWith("?") ? [each.slice(0, -1), "?"] : [each, ""]))
    longs.set(known, found)
  }
  return found
}

/** A returned string is the option that isn't known, or that lacks its value */
export function readOptions(known: Known, args: readonly string[]): ReadOptions | string {
  const options = new Map<string, string[]>(), operands: number[] = [], late: number[] = []
  /** @returns whether the option may have this value */
  const note = (name: string, value: string): boolean => {
    options.set(name, [...(options.get(name) ?? []), value])
    return known.only?.[name]?.test(value) !== false
  }
  /** ★ A value that looks like an option is one as soon as the program reads the line in another way than this */
  const next = (at: number): string | undefined => {
    const value = args[at]
    if (value === undefined || value.startsWith("-")) return undefined
    if (operands.length > 0) late.push(at)
    return value
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--") { for (i++; i < args.length; i++) operands.push(i); break }
    if (arg === "-" || !arg.startsWith("-")) { operands.push(i); continue }
    if ((known.count && /^-\d+$/.test(arg)) || known.attached?.test(arg)) continue
    if (arg.startsWith("--")) {
      const at = arg.indexOf("="), name = arg.slice(2, at < 0 ? undefined : at), kind = longOptions(known).get(name)
      if (kind === undefined || (at >= 0 && kind === "")) return `--${name}`
      const value = at >= 0 ? arg.slice(at + 1) : kind === "=" ? next(++i) : ""
      if (value === undefined || !note(name, value)) return shown(args, i, arg)
      continue
    }
    for (let at = 1; at < arg.length; at++) {
      const letter = arg[at]!
      if (known.values?.includes(letter)) {
        const glued = arg.slice(at + 1), value = glued ? (known.apart ? undefined : glued) : next(++i)
        if (value === undefined || !note(letter, value)) return shown(args, i, arg)
        break
      }
      if (!known.flags?.includes(letter)) return `-${letter}`
      note(letter, "")
    }
  }
  return { options, operands, late }
}

/** `-n -3` */
const shown = (args: readonly string[], at: number, option: string): string => (args[at] === undefined || args[at] === option ? option : `${option} ${args[at]}`)
