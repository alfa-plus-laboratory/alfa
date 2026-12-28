/**
 * The options alfa knows of read-only commands.
 *
 * It used to be the other way round, a list of the dangerous ones, and that list was never
 * complete: GNU tools take any unique beginning of a long option, so the name on the list
 * and the name on the command line could differ. Now an option that isn't listed here, or
 * isn't spelled out, sends the command to review. A missing entry costs one question.
 *
 * ⚠ Before adding one, look at every platform's manual page: does the option write, run
 *   another program, or take a file whose lines end up in an error message? `tree -R`,
 *   `date -s`, `file -C`, `diff -l`, `find -fls`, `wc --files0-from`, `git grep -O` and
 *   `printf -v` all look harmless in the first line of their description.
 */

/** Letters are short options. Long ones: `name`, `name=` needs a value, `name?` may have one */
export interface Known {
  flags?: string
  /** Short options whose value is attached or the next word */
  values?: string
  long?: string
  /** What the words without a dash are. Default "files" */
  operands?: "files" | "text" | "none" | "pattern"
  /** `-20` */
  count?: true
  /** The output doesn't show what the files hold, so naming a secret one is harmless */
  namesOnly?: true
  /** Options whose value is a file it reads */
  reads?: readonly string[]
}

const grep: Known = {
  reads: ["f", "file", "exclude-from"],
  flags: "abcEFGHhiILlnoPqRrsTUVvwxyZz", values: "ABCmefd", count: true, operands: "pattern",
  long: "extended-regexp fixed-strings basic-regexp perl-regexp regexp= file= ignore-case no-ignore-case invert-match word-regexp line-regexp count color? colour? files-without-match files-with-matches max-count= only-matching quiet silent no-messages byte-offset with-filename no-filename label= line-number initial-tab null after-context= before-context= context= text binary-files= directories= exclude= exclude-from= exclude-dir= include= recursive dereference-recursive line-buffered null-data no-group-separator group-separator=",
}
const digest: Known = { flags: "btz", long: "binary text tag zero" }

export const READ_ONLY: Record<string, Known> = {
  ls: { flags: "1aAbBcCdDfFgGhHiklLmnNopqQrRsStuUvxXZ", values: "IwT", namesOnly: true, long: "all almost-all author escape block-size= ignore-backups color? directory classify? full-time group-directories-first no-group human-readable si dereference-command-line hide= indicator-style= inode ignore= kibibytes dereference numeric-uid-gid literal hide-control-chars quote-name quoting-style= reverse recursive size sort= time= time-style= width= zero" },
  pwd: { flags: "LP", operands: "none" },
  cat: { flags: "AbeEnstTuv", long: "show-all number-nonblank show-ends number squeeze-blank show-tabs show-nonprinting" },
  head: { flags: "qvz", values: "nc", count: true, long: "lines= bytes= quiet silent verbose zero-terminated" },
  tail: { flags: "fFqvrz", values: "ncsb", count: true, long: "lines= bytes= follow? retry pid= quiet silent verbose sleep-interval= zero-terminated" },
  tac: { flags: "b" },
  less: { flags: "EeFIiMmNnRrSsX" },
  wc: { flags: "clmwL", namesOnly: true, long: "bytes chars lines words max-line-length total=" },
  file: { flags: "bhiIkLN0", namesOnly: true, long: "brief mime mime-type mime-encoding dereference no-dereference no-pad print0" },
  stat: { flags: "fFLtxlnqrs", values: "c", namesOnly: true, long: "dereference file-system format= printf= terse cached=" },
  which: { flags: "as", operands: "text" },
  type: { flags: "afptP", operands: "text" },
  whoami: { operands: "none" },
  id: { flags: "aGgnruz", operands: "text", long: "group groups name real user zero" },
  groups: { operands: "text" },
  hostname: { flags: "fsiIdA", operands: "none", long: "fqdn long short ip-address all-ip-addresses domain all-fqdns" },
  uname: { flags: "asnrvmpio", operands: "none", long: "all kernel-name nodename kernel-release kernel-version machine processor hardware-platform operating-system" },
  uptime: { flags: "ps", operands: "none", long: "pretty since" },
  nproc: { operands: "none", long: "all ignore=" },
  free: { flags: "bkmghtlw", operands: "none", long: "bytes kibi mebi gibi human total lohi wide" },
  // `ps e`, `ps -E` and the column `environ` show the keys of other programs; see shell.ts
  ps: { flags: "AaefFlwxujMLTHcr", values: "puCgto", operands: "text", long: "sort= pid= ppid= user= format= forest no-headers headers" },
  lsof: { flags: "nPtlUaR", values: "ips", namesOnly: true },
  ss: { flags: "tulnpaxsemio460H", operands: "text" },
  netstat: { flags: "tulnpasrieW46", operands: "text" },
  sw_vers: { operands: "none", long: "productName productVersion buildVersion" },
  vm_stat: { operands: "none" },
  df: { flags: "ahHiklmPT", values: "Btx", namesOnly: true, long: "all block-size= human-readable si inodes local total type= exclude-type= print-type portability" },
  du: { flags: "0aAbcDhHkLlmnPsSx", values: "dtBI", namesOnly: true, long: "null all apparent-size block-size= bytes total dereference-args max-depth= human-readable inodes count-links dereference no-dereference separate-dirs si summarize threshold= time? time-style= exclude= one-file-system" },
  tree: { flags: "adlfxshugpDFiqNQCnAStcUrvJX", values: "LPI", namesOnly: true, long: "dirsfirst filesfirst noreport gitignore prune filelimit= du si matchdirs ignore-case sort= charset= inodes device timefmt= metafirst" },
  grep, egrep: grep, fgrep: grep,
  rg: {
    reads: ["f", "file"],
    flags: "acFHhiILlnNopPqsSuUvVwx.0", values: "ABCdefgjmMrtTE", operands: "pattern",
    long: "after-context= before-context= context= context-separator= count count-matches color= column crlf case-sensitive files files-with-matches files-without-match fixed-strings follow glob= iglob= glob-case-insensitive heading no-heading hidden no-hidden ignore-case smart-case invert-match json line-number no-line-number line-regexp max-columns= max-columns-preview max-count= max-depth= max-filesize= multiline multiline-dotall no-config no-filename with-filename no-ignore no-ignore-vcs no-ignore-global no-ignore-parent no-ignore-dot no-messages null one-file-system only-matching passthru pcre2 pretty quiet regexp= file= replace= sort= sortr= stats text threads= trim type= type-not= type-list type-add= unrestricted vimgrep word-regexp encoding= engine= no-pcre2 no-mmap mmap",
  },
  sort: { flags: "bdfghiMnRrVcCmsuz", values: "ktS", long: "ignore-leading-blanks dictionary-order ignore-case general-numeric-sort ignore-nonprinting month-sort human-numeric-sort numeric-sort random-sort reverse version-sort sort= check? merge key= field-separator= buffer-size= stable unique zero-terminated parallel= debug" },
  uniq: { flags: "cdDiuz", values: "fsw", long: "count repeated all-repeated? group? ignore-case skip-fields= skip-chars= check-chars= unique zero-terminated" },
  diff: { reads: ["X", "exclude-from", "from-file", "to-file"], flags: "abBcdeEiNnpqrstTuvwyZ", values: "UCWIxXSFL", count: true, long: "normal brief report-identical-files context? unified? ed rcs side-by-side width= left-column suppress-common-lines show-c-function show-function-line= label= expand-tabs initial-tab tabsize= recursive no-dereference new-file unidirectional-new-file ignore-file-name-case exclude= exclude-from= starting-file= from-file= to-file= ignore-case ignore-tab-expansion ignore-trailing-space ignore-space-change ignore-all-space ignore-blank-lines ignore-matching-lines= text strip-trailing-cr minimal speed-large-files color?" },
  cmp: { flags: "bls", values: "in", long: "print-bytes ignore-initial= verbose bytes= quiet silent" },
  comm: { flags: "123iz", long: "check-order nocheck-order output-delimiter= total zero-terminated" },
  cut: { flags: "nsz", values: "bcdf", long: "bytes= characters= delimiter= fields= complement only-delimited output-delimiter= zero-terminated" },
  tr: { flags: "cCdstu", operands: "text", long: "complement delete squeeze-repeats truncate-set1" },
  column: { flags: "txeLJ", values: "scoNRHOETn", long: "table separator= output-separator= output-width= fillrows json table-columns=" },
  nl: { flags: "p", values: "bdfhilnsvw", long: "body-numbering= header-numbering= footer-numbering= number-format= number-separator= number-width= starting-line-number= line-increment=" },
  rev: {},
  paste: { flags: "sz", values: "d", long: "delimiters= serial zero-terminated" },
  fold: { flags: "bs", values: "w", count: true, long: "bytes spaces width=" },
  basename: { flags: "az", values: "s", operands: "text", long: "multiple suffix= zero" },
  dirname: { flags: "z", operands: "text", long: "zero" },
  realpath: { flags: "emLPqsz", namesOnly: true, long: "canonicalize canonicalize-existing canonicalize-missing logical physical quiet relative-to= relative-base= strip no-symlinks zero" },
  readlink: { flags: "femnqsvz", namesOnly: true, long: "canonicalize canonicalize-existing canonicalize-missing no-newline quiet silent verbose zero" },
  true: { operands: "text" },
  false: { operands: "text" },
  ":": { operands: "text" },
  sleep: { operands: "text" },
  seq: { flags: "w", values: "sf", operands: "text" },
  md5: { flags: "qr" }, md5sum: digest, sha1sum: digest, sha256sum: digest, sha512sum: digest, shasum: { flags: "bt", values: "a", long: "algorithm= binary text" },
  strings: { flags: "af", values: "nte", long: "all print-file-name bytes= radix= encoding=" },
  od: { flags: "abcdfiloxsv", values: "AjNtSw", long: "address-radix= skip-bytes= read-bytes= format= output-duplicates width? strings?" },
  hexdump: { flags: "bCcdovx", values: "nse" },
  jq: { flags: "acCejMnrRsS", operands: "pattern", long: "compact-output color-output monochrome-output null-input raw-output join-output raw-input slurp sort-keys exit-status ascii-output tab" },
}

const DIFF = "stat? numstat shortstat dirstat? summary name-only name-status patch no-patch raw patch-with-stat patch-with-raw color? no-color color-words? color-moved? word-diff? word-diff-regex= minimal patience histogram diff-algorithm= ignore-space-at-eol ignore-space-change ignore-all-space ignore-blank-lines ignore-cr-at-eol function-context unified= inter-hunk-context= find-renames? find-copies? find-copies-harder no-renames diff-filter= submodule? ignore-submodules? binary full-index abbrev? exit-code quiet check relative? no-relative no-ext-diff no-textconv text no-prefix src-prefix= dst-prefix= compact-summary pickaxe-regex pickaxe-all find-object= stat-width= stat-name-width= stat-count= cached staged merge-base irreversible-delete reverse"
const LOG = `${DIFF} oneline graph decorate? no-decorate decorate-refs= all branches? tags? remotes? author= committer= grep= all-match invert-grep regexp-ignore-case extended-regexp fixed-strings perl-regexp since= after= until= before= max-count= skip= merges no-merges min-parents= max-parents= first-parent date= pretty? format= abbrev-commit no-abbrev-commit follow topo-order date-order author-date-order left-right left-only right-only cherry-pick cherry-mark cherry boundary no-walk? simplify-by-decoration full-history ancestry-path? source parents children walk-reflogs not no-notes notes? encoding= cc root exclude= glob= reflog`
const DIFF_FLAGS = "abpsuRrtwWzciEFPBCDM"
const DIFF_VALUES = "UGSlnL"

/** Read-only subcommands of git, checked like the commands above */
export const GIT_READ_ONLY: Record<string, Known> = {
  status: { flags: "sbvzu", namesOnly: true, long: "short branch porcelain? long verbose untracked-files? ignored? ignore-submodules? show-stash ahead-behind no-ahead-behind renames no-renames find-renames? column? no-column" },
  diff: { flags: DIFF_FLAGS, values: DIFF_VALUES, long: DIFF },
  log: { flags: `${DIFF_FLAGS}gm`, values: DIFF_VALUES, count: true, long: LOG },
  show: { flags: `${DIFF_FLAGS}gm`, values: DIFF_VALUES, count: true, long: LOG },
  shortlog: { flags: "nse", count: true, long: `numbered summary email group= ${LOG}` },
  "rev-parse": { flags: "q", namesOnly: true, long: "show-toplevel abbrev-ref? short? verify quiet git-dir absolute-git-dir git-common-dir is-inside-work-tree is-inside-git-dir is-bare-repository show-prefix show-cdup symbolic symbolic-full-name all branches? tags? remotes? show-superproject-working-tree is-shallow-repository" },
  "ls-files": { flags: "cdmosuktvfzi", values: "x", namesOnly: true, long: "cached deleted modified others ignored stage unmerged killed exclude= exclude-standard error-unmatch full-name abbrev? recurse-submodules deduplicate eol directory no-empty-directory" },
  "ls-tree": { flags: "drtlz", namesOnly: true, long: "long name-only name-status object-only full-name full-tree abbrev? format=" },
  blame: { flags: "bcfhlnpstewkMC", values: "L", long: "porcelain line-porcelain incremental show-stats root show-name show-number show-email date= since= ignore-rev= abbrev? color-lines color-by-age first-parent" },
  "rev-list": { flags: "n", count: true, namesOnly: true, long: `count objects ${LOG}` },
  "merge-base": { flags: "a", namesOnly: true, long: "all octopus is-ancestor fork-point independent" },
  "show-ref": { flags: "dhsq", namesOnly: true, long: "head heads tags branches dereference hash? verify abbrev? quiet" },
  "for-each-ref": { namesOnly: true, long: "count= sort= format= points-at= merged? no-merged? contains? no-contains? ignore-case" },
  "cat-file": { flags: "tsep" },
  "check-ignore": { flags: "qvnz", namesOnly: true, long: "quiet verbose non-matching no-index" },
  "count-objects": { flags: "vH", namesOnly: true, long: "verbose human-readable" },
  describe: { namesOnly: true, long: "tags always long dirty? broken? abbrev? all contains match= exclude= exact-match first-parent candidates=" },
  grep: { flags: "aciEFGHhIlLnopPqvwWz", values: "eABCm", count: true, operands: "pattern", long: "count ignore-case line-number column name-only files-with-matches files-without-match fixed-strings extended-regexp perl-regexp basic-regexp word-regexp invert-match cached untracked heading break show-function function-context color? no-color max-depth= max-count= after-context= before-context= context= and or not all-match text full-name quiet" },
}
/** Their short options that may have a value attached: `-M50%`, `-uno` */
const ATTACHED = /^-(?:[MCB]\d+%?|u(?:no|all|normal))$/

/** Subcommands that only look, of programs that otherwise don't */
export const SUBCOMMANDS: Record<string, Record<string, Known>> = {
  // Not pnpm: it loads the project's .pnpmfile.cjs whatever it is asked
  npm: Object.fromEntries(["ls", "list", "root", "prefix"].map((name): [string, Known] => [name, { flags: "galp", operands: "text", long: "depth= all global json long parseable omit= include=" }])),
  ...Object.fromEntries(["pip", "pip3"].map((name): [string, Record<string, Known>] => [name, {
    list: { operands: "none", long: "format= not-required user local" }, freeze: { operands: "none", long: "all user local" }, show: { flags: "f", operands: "text", long: "files verbose" },
  }])),
  docker: {
    ps: { flags: "aqnls", operands: "none", long: "all quiet no-trunc latest size last= filter= format=" },
    images: { flags: "aq", operands: "text", long: "all quiet no-trunc digests filter= format=" },
    logs: { flags: "ft", values: "n", operands: "text", long: "follow timestamps tail= since= until= details" },
  },
}

/** `sed` and `awk` with these options, and a script that ONLY_PRINTS or AWK_ACTS decides on */
export const SED: Known = { flags: "nErsuz", values: "e", operands: "pattern", long: "quiet silent regexp-extended expression= separate unbuffered null-data" }
export const AWK: Known = { values: "Fv", operands: "pattern" }

/**
 * Addresses, `p`, `d`, `q`, `=` and `s` without the flags `e` and `w`.
 *
 * ⚠ A bracket has to be a plain one that ends before the delimiter. For sed `/` in `[/]` is a
 *   character, so `s/[/]/;s/w out/x/` writes a file and only looks like two replacements.
 */
const ONLY_PRINTS = (() => {
  const pattern = (end: string) => String.raw`(?:[^${end}\\\n[]|\\[^\n]|\[(?!\^?\])[^\]${end}\\\n[]+\])*`
  const address = String.raw`(?:\d+(?:~\d+)?|\$|/${pattern("/")}/I?)`
  const replace = ["/", "|", "#", ",", ":", "@"].map((end) => { const mark = end === "|" ? "\\|" : end; return String.raw`s${mark}${pattern(mark)}${mark}(?:[^${mark}\\\n]|\\[^\n])*${mark}[gpI\d]*` })
  const step = String.raw`(?:${address}(?:,(?:${address}|\+\d+))?\s*!?\s*)?(?:[pdq=]|${replace.join("|")})`
  return new RegExp(String.raw`^\s*${step}(?:\s*;\s*${step})*\s*;?\s*$`)
})()
export const sedOnlyPrints = (script: string): boolean => ONLY_PRINTS.test(script)

/** Everything awk has to start a program, open a file of its own choice or see the environment */
export const awkOnlyPrints = (script: string): boolean =>
  !/[|@>]|\b(?:system|getline|close|fflush|ENVIRON|PROCINFO|SYMTAB|FUNCTAB|ARGV|ARGC)\b/.test(script)

/**
 * Asking a tool for its version runs nothing of the project, unless the project says which
 * version: then the program itself may be a file of the project.
 */
export const PINNED_BY: Record<string, readonly string[]> = {
  yarn: [".yarnrc", ".yarnrc.yml"], cargo: ["rust-toolchain", "rust-toolchain.toml"], rustc: ["rust-toolchain", "rust-toolchain.toml"],
}
export const VERSIONED: ReadonlySet<string> = new Set([
  "node", "npm", "pnpm", "yarn", "bun", "deno", "python", "python3", "pip", "pip3", "uv", "ruby", "php", "perl", "go", "cargo", "rustc",
  "java", "javac", "gcc", "g++", "clang", "cmake", "make", "docker", "git", "bash", "zsh", "tsc", "rg", "jq", "curl",
])

/** The tests of find that only look. The rest isn't here: -exec, -delete, -fprint, -files0-from … */
const FIND_WITH_VALUE: ReadonlySet<string> = new Set("name iname path ipath wholename iwholename regex iregex type xtype size mtime atime ctime mmin amin cmin newer anewer cnewer maxdepth mindepth user group uid gid perm links inum samefile regextype fstype used lname ilname printf".split(" "))
const FIND_WORDS: ReadonlySet<string> = new Set("depth not a and o or empty prune print print0 ls mount xdev follow daystart noleaf readable writable executable true false quit nouser nogroup warn nowarn L H P E X d s x".split(" "))

export function findOnlyLooks(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (!arg.startsWith("-") || arg === "-") continue
    const name = arg.slice(1)
    if (FIND_WITH_VALUE.has(name) || /^newer[aBcm][aBcmt]$/.test(name)) i++
    else if (!FIND_WORDS.has(name)) return false
  }
  return true
}

export interface ReadOptions {
  /** By name without dashes; the values, "" for an option without one */
  options: Map<string, string[]>
  operands: string[]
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

/** undefined = there is an option in it that isn't known */
export function readOptions(known: Known, args: readonly string[]): ReadOptions | undefined {
  const options = new Map<string, string[]>(), operands: string[] = []
  const note = (name: string, value: string) => { options.set(name, [...(options.get(name) ?? []), value]) }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--") { operands.push(...args.slice(i + 1)); break }
    if (arg === "-" || !arg.startsWith("-")) { operands.push(arg); continue }
    if (known.count && /^-\d+$/.test(arg)) continue
    if (arg.startsWith("--")) {
      const at = arg.indexOf("="), name = arg.slice(2, at < 0 ? undefined : at), kind = longOptions(known).get(name)
      if (kind === undefined || (at >= 0 && kind === "")) return undefined
      if (at >= 0) note(name, arg.slice(at + 1))
      else if (kind === "=") {
        if (++i >= args.length) return undefined
        note(name, args[i]!)
      } else note(name, "")
      continue
    }
    if (known.flags?.includes(arg[1]!) && ATTACHED.test(arg)) { note(arg[1]!, arg.slice(2)); continue }
    for (let at = 1; at < arg.length; at++) {
      const letter = arg[at]!
      if (known.values?.includes(letter)) {
        const value = arg.slice(at + 1) || args[++i]
        if (value === undefined) return undefined
        note(letter, value)
        break
      }
      if (!known.flags?.includes(letter)) return undefined
      note(letter, "")
    }
  }
  return { options, operands }
}
