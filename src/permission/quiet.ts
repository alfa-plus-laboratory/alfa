/**
 * May this command line run without anybody looking at it?
 *
 * ★ Yes is only for what is boring beyond doubt: simple commands joined by `|`, `&&`, `||`, `;`
 *   or a new line, made of plain words, each a known program with known options, and none of
 *   them about a file that holds a secret or that a rule of the user is about.
 *
 * For a while this reader knew loops, `case`, sed, awk, `find -exec` and xargs, so that fewer
 * lines would ask, and each of them ran a hidden command in plan mode. ⚠ So a harmless line that
 * is stopped here is no defect. What is stopped goes to whoever decides in the current mode, and
 * the text on the way back names a plain alternative.
 *
 * The grammar is what bash and zsh read alike; test/quiet.test.ts compares it with both. The
 * line runs as it was written, with nothing in its environment that is worth showing and
 * nothing that makes one of these programs start another (plainEnv, lookingGitEnv).
 */
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, delimiter, dirname, join, relative, resolve } from "node:path"
import { GitOfLine } from "../env/git.ts"
import { isPlaceholder } from "../env/installed.ts"
import { firstBytes } from "../fs/binary.ts"
import { canonicalPath, within } from "../fs/guard.ts"
import { findWorkspaceRoot } from "../fs/workspace.ts"
import { isProtectedPath } from "./auto/protected.ts"
import { hasSecretName, isSecretPath } from "./auto/secrets.ts"
import { expand, filesBelow, follow, isDevice, isFolder, leavesOut, MANY, ofGitBash, ofTheSystem, THIRD_PARTY, type Below } from "./files.ts"
import { FIND_WITH_VALUE, FIND_WORDS, GIT_LOOKING, LOOKING, PINS_VERSION, printsPatch, readOptions, VERSION_OF, type Known, type ReadOptions } from "./options.ts"

const WINDOWS = process.platform === "win32"

/** `edits` = nothing but looking, and making, copying or moving files in the workspace */
export type Harmless = "looks" | "edits"

/** One command. A line with an approved one in it needs only the others to be harmless */
export interface Judged {
  /** Without it somebody has to look at the command */
  harmless?: Harmless
  /** For the model: what stands in the way */
  why?: string
  /** Files outside the workspace whose contents it shows; those of the system left out */
  outside: string[]
  /** What stands in the way are files: one with secrets or with a rule, or it can't be told which. A stored approval says nothing about those */
  guarded?: true
}

export interface Judgement {
  /** If all of them are harmless */
  line?: Harmless
  /** In order. None, if the line can't be read */
  commands: Judged[]
  /** The first of the reasons */
  why?: string
  /** Those that tell the user more than that the program isn't in the list, for the card */
  about: string[]
  /** Secret files that a search would come across */
  secrets: string[]
}

/**
 * Do the user's rules let this file be shown without a question? See ToolContext.mayRead.
 * @param below It is a folder that nobody looks through: is there no rule about something in it?
 */
export type MayRead = (path: string, real?: string, below?: boolean) => boolean

/** Thrown wherever the answer is no. ★ Any other error means the same, see judge() */
class NotQuiet extends Error {
  /** @param about Says something to the user too, and about what */
  constructor(why: string, readonly about?: "files" | "place") { super(why) }
}
function no(why: string, about?: "files" | "place"): never { throw new NotQuiet(why, about) }

export const holdsSecret = (path: string): string => `${path} may hold a secret`
export const isTrusted = (path: string): string => `${path} is a file that other programs run or trust`
const isRuled = (path: string): string => `a rule of the user is about ${path}`
const CHANGED_BEFORE = "a command in front of it may change which files it shows"

/** @param mayRead null = whose files they are doesn't matter: could the line change anything? */
export function judge(line: string, workdir: string, root: string, mayRead: MayRead | null = () => true): Judgement {
  const judged: Judgement = { commands: [], about: [], secrets: [] }
  const because = (error: unknown): Pick<Judged, "why" | "guarded"> => {
    const { message, about } = error instanceof NotQuiet ? error : new NotQuiet("alfa can't read it")
    judged.why ??= message
    if (about) judged.about.push(message)
    return { why: message, ...(about === "files" ? { guarded: true } : {}) }
  }
  let commands: Simple[]
  try { commands = split(line, workdir) } catch (error) { because(error); return judged }
  const reader = new Judge(workdir, root, mayRead)
  let lost = false
  for (const [at, command] of commands.entries()) {
    const found: Judged = { outside: [] }
    judged.commands.push(found)
    if (lost) continue
    try { found.harmless = reader.command(command, at, found.outside) } catch (error) {
      Object.assign(found, because(error))
      // It may have changed any file: `git add -A && git diff --cached` printed the `.env` that had just been added
      reader.changed.push(reader.home)
      // Names behind a `cd` to somewhere unknown are those of other files
      lost = /^(?:cd|pushd|popd)$/.test(command.words[0]!.text)
    }
  }
  const quiet = () => judged.commands.every((each) => each.harmless)
  // A line has one environment. Next to a command that needs the user's git lacks the settings that keep it from starting something
  if (!quiet()) for (const [at, dir] of reader.gits) {
    const why = reader.repo.starts(dir)
    if (why) judged.commands[at] = { ...because(new NotQuiet(why, "place")), outside: [] }
  }
  return { ...judged, ...(quiet() ? { line: judged.commands.some((each) => each.harmless === "edits") ? "edits" : "looks" } : {}), secrets: [...reader.secrets] }
}

// ─────────────────────────────────────────── the grammar

export interface Word {
  /** What the program gets */
  text: string
  /** Has a `*` or `?` that the shell replaces */
  glob: boolean
  /** Which variables are in it */
  uses: string
}
/** `then` is what stands behind it: `|`, `&&`, `||`, `;`, a new line, or nothing */
export interface Simple { words: Word[]; then: string }

/** Longer than anything boring */
const MAX_LINE = 10_000
/** ⚠ Only ASCII: macOS takes one byte of `à` for a blank. Not in here: everything that means something to one of the shells */
const BARE = /[\w.\/:,+@%=*?~^-]+/y
const SINGLE = /'([^']*)'/y
const DOUBLE = /"((?:[^"$`\\]|\\[^\n]|\$(?=[" |)])|\$(?:\?|HOME|PWD)(?=["\/ ]))*)"/y
const VARIABLE = /\$(\?|HOME|PWD)(?=[ \t\n|&;]|$)/y
const BRACKET = /[[\]](?=[ \t\n|&;]|$)/y
const REDIRECT = /(?:2>&1|[12]?>[ \t]*\/dev\/null|<[ \t]*\/dev\/null)(?=[ \t\n|&;]|$)/y
const JOINT = /(\|\||&&|\||;|\n)[ \t\n]*/y

/** @throws NotQuiet for everything that isn't a row of simple commands */
export function split(line: string, workdir: string): Simple[] {
  if (line.length > MAX_LINE) no("it is very long")
  let at = 0
  const take = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at
    const found = pattern.exec(line)
    if (found) at = pattern.lastIndex
    return found
  }
  const values: Record<string, string> = { "?": "0", HOME: homedir(), PWD: workdir }
  const word = (): Word | undefined => {
    const from = at
    const whole = take(VARIABLE)
    if (whole) {
      const text = values[whole[1]!]!
      // Without quotes the shell splits it at blanks and looks for wildcards in it
      return /^[\w.\/@+-]+$/.test(text) ? { text, glob: false, uses: whole[1]! } : no(`${whole[0]} stands without quotes`)
    }
    if (take(BRACKET)) return { text: line[from]!, glob: false, uses: "" }
    let text = "", glob = false, uses = "", quoted = false
    for (;;) {
      const bare = take(BARE)?.[0]
      if (bare !== undefined) {
        // In zsh `=ls` is the path of ls. `~` is a folder at the start of a word and, as in `x=~`, elsewhere; behind a name it is git's
        if (/^=|(?:^|[^\w@^~])[~^]|\*\*/.test(bare)) no(`${bare} may mean something else to the shell`)
        if (/^\d+$/.test(bare) && /[<>]/.test(line[at] ?? "")) no("it redirects a file")
        glob ||= /[*?]/.test(bare)
        text += bare
        continue
      }
      const single = take(SINGLE), double = single ? null : take(DOUBLE)
      if (!single && !double) break
      quoted = true
      text += single ? single[1]! : double![1]!.replaceAll(/\\([$`"\\])|\$(\?|HOME|PWD)(?=[/ ]|$)/g, (all, escaped: string | undefined, name: string | undefined) => {
        if (name !== undefined) uses += name
        return escaped ?? values[name!] ?? all
      })
    }
    if (at === from) return undefined
    if (glob && quoted) no("a wildcard stands next to quotes")
    return { text, glob, uses }
  }
  const commands: Simple[] = []
  take(/[ \t\n]*/y)
  for (;;) {
    const words: Word[] = []
    for (;;) {
      take(/[ \t]*/y)
      if (take(REDIRECT)) continue
      const next = word()
      if (!next) break
      words.push(next)
      if (!/^[ \t\n|&;<>]?$/.test(line[at] ?? "")) no(means(line, at))
    }
    const joint = take(JOINT)?.[1]
    if (words.length === 0 || (joint === undefined && at < line.length)) no(means(line, at))
    commands.push({ words, then: joint ?? "" })
    if (at === line.length) return joint === undefined || /[;\n]/.test(joint) ? commands : no(`it ends in ${joint}`)
  }
}

const MEANING: Record<string, string> = {
  $: "it has a variable or $(…) in it", "`": "it runs a command inside another", "(": "it has parentheses in it", ")": "it has parentheses in it", "{": "it has braces in it", "}": "it has braces in it",
  "[": "it has a [ outside quotes", "]": "it has a ] outside quotes", "<": "it reads from a file with <", ">": "it writes to a file with >", "&": "it runs in the background", "\\": "it has a backslash outside quotes",
  "#": "it has a # outside quotes", "!": "it has a ! outside quotes", "'": "a quote is not closed", '"': "a quote is not closed, or has a variable or $(…) in it",
}
const means = (line: string, at: number): string => MEANING[line[at] ?? ""] ?? "it is not made of plain words"

// ─────────────────────────────────────────── the commands

/** Of the shell itself, so no file of that name can take their place */
const BUILT_IN: ReadonlySet<string> = new Set(["cd", "echo", "printf", "test", "[", "true", "false", ":", "pwd", "type", "command"])
/** Of these only the first form shows no other program's environment */
const PROCESSES = /^(?:a?u?x|-?aux(?:f|w{1,2})?|-e|-A|-ef|-eF)$/
/** `.scripts | keys`: paths into the data. The rest of the language reads files and the environment */
const JQ_PATH = /^(?:\s|\||,|\.[\w-]*|\."[\w@\/. -]*"|\[\d*\]|\?|\b(?:keys|length|type|to_entries)\b)+$/

class Judge {
  private outside: string[] = []
  readonly secrets = new Set<string>()
  readonly home: string
  readonly repo: GitOfLine
  /** Which commands are a quiet git, and where it looks */
  readonly gits = new Map<number, string>()
  private dir: string
  private moved = false
  /** ★ What was found out about files holds until the first change in the line. Behind one only plain names count */
  readonly changed: string[] = []
  /** ★ For one line only: kept any longer, a search printed the `.env` that the command before it had made */
  private readonly walked = new Map<string, Below | undefined>()

  constructor(workdir: string, private readonly root: string, private readonly mayRead: MayRead | null) {
    this.home = canonicalPath(root)
    this.repo = new GitOfLine(root)
    this.dir = workdir
  }

  /**
   * @param outside Gets the files outside that it shows
   * @throws NotQuiet, or whatever a strange name makes the disk say
   */
  command({ words, then }: Simple, at: number, outside: string[]): Harmless {
    this.outside = outside
    const [first, ...args] = words as [Word, ...Word[]], name = first.text
    if (first.glob || first.uses) no("which program it runs shows only when it runs")
    if (!BUILT_IN.has(name)) this.installed(name)
    if (this.moved && args.some((word) => word.uses.includes("PWD"))) no("it uses $PWD after cd")
    if (WINDOWS && args.some((word) => /(?:^|=)[\\/]{2}[^\\/\s]/.test(word.text))) no("it names another computer, and Windows would sign in to that", "place")
    if (args.some((word) => word.uses.includes("?")) && name !== "echo" && name !== "printf") no("it uses $? in something else than echo")
    const texts = args.map((word) => word.text)
    const known = Object.hasOwn(LOOKING, name) ? LOOKING[name]! : undefined
    if (name !== "git" && !/^(?:files|names|pattern)$/.test(known?.operands ?? "") && args.some((word) => word.glob)) no("a wildcard stands where no file is expected")
    switch (name) {
      case "echo": return "looks"
      case "cd": return this.enter(args, then, at)
      case "mkdir": case "touch": case "cp": case "mv": return this.edit(name, args)
      case "git": this.git(args, at); return "looks"
      case "find": this.find(texts); return "looks"
      case "sed":
        if (texts[0] !== "-n" || !/^(?:\d+|\$)(?:,(?:\d+|\$))?p$/.test(texts[1] ?? "") || texts.slice(2).some((text) => text.startsWith("-"))) no("of sed only `sed -n '10,20p' file` just prints")
        for (const word of args.slice(2)) this.show(word)
        return "looks"
      case "printf":
        if (!/^(?!-)(?:[^%]|%%|%s)*$/.test(texts[0] ?? "-")) no("of printf only %s just prints")
        return "looks"
      case "[":
      case "test":
        if (name === "[" && texts.pop() !== "]") no("the ] is missing")
        if (texts.length !== 2 || !/^-[defrswxLh]$/.test(texts[0]!)) no(`of ${name} only a question like \`test -f file\` is plain`)
        return "looks"
      case "ps":
        if (texts.length !== 1 || !PROCESSES.test(texts[0]!)) no("of ps only `ps aux` and `ps -ef` are plain")
        return "looks"
      case "command":
        if (!/^-[vV]$/.test(texts[0] ?? "") || texts.slice(1).some((text) => text.startsWith("-"))) no("command runs another program")
        return "looks"
    }
    if (Object.hasOwn(VERSION_OF, name)) { this.version(name, texts); return "looks" }
    const what = /^\w+=/.test(name) ? "it sets a variable" : /^(?:if|for|while|until|case|function|time|select|then|do|else)$/.test(name) ? "it has a condition or a loop in it" : `${name} is not one of the programs that only look at things`
    this.look(name, known ?? no(what), args)
    return "looks"
  }

  /** ★ As the first command it runs for certain, and with nothing but `&&`, `;` or a new line behind it the rest runs in there */
  private enter(args: Word[], then: string, at: number): Harmless {
    if (at > 0 || !/^(?:&&|;|\n|)$/.test(then)) no("cd stands in the middle of the line")
    if (args.length !== 1 || /^[-+]/.test(args[0]!.text)) no("cd goes to more than one place")
    this.dir = this.folder(args[0]!.text)
    this.moved = true
    return "looks"
  }

  /** A folder in the workspace, there already, and without a link on the way: for `..` behind one, shell and programs go to different places */
  private folder(path: string): string {
    const to = WINDOWS ? ofGitBash(path) : path, dir = resolve(this.dir, to)
    if (!statSync(dir).isDirectory() || canonicalPath(dir) !== resolve(canonicalPath(this.dir), to) || !within(canonicalPath(dir), this.home)) no(`${path} is not a folder of the workspace`)
    return dir
  }

  /**
   * A folder of the project in PATH makes any name a program of the project, and so does a link
   * to one of its files. @returns the file that the shell takes: the first that it may run
   */
  private installed(name: string): string | undefined {
    for (const each of (process.env["PATH"] ?? "").split(delimiter)) for (const own of process.platform === "win32" ? [name, `${name}.exe`] : [name]) {
      const dir = canonicalPath(resolve(this.dir, each)), file = join(dir, own), there = isThere(file)
      if (within(dir, this.home) ? there || this.changed.some((path) => within(path, dir)) : there && within(canonicalPath(file), this.home)) no(`${name} may be a file of this project`)
      if (there && mayRun(file)) return file
    }
    return undefined
  }

  private look(name: string, known: Known, args: Word[]): void {
    const read = this.options(name, known, args), operands = read.operands.map((at) => args[at]!)
    if (known.starts) this.installed(known.starts)
    const has = (...names: string[]) => names.some((each) => read.options.has(each))
    if (known.operands === "none" && operands.length > 0) no(`${name} gets more than options`)
    if (name === "date" && operands.some((word) => !word.text.startsWith("+"))) no("date may set the clock")
    let files = known.operands === "files" || known.operands === "names" ? operands : []
    if (known.operands === "pattern") {
      files = has("e", "regexp", "files") ? operands : operands.slice(1)
      if (name === "jq" && !JQ_PATH.test(operands[0]?.text ?? "")) no("of jq only a path such as `.scripts.test` is plain")
    }
    if (args.some((word) => word.glob && !files.includes(word))) no("a wildcard stands where no file is expected")
    if (known.operands === "names" || has("files")) {
      // What it tells about the text is something about the secret too: `file` prints the first words of a script
      for (const path of files.flatMap((word) => this.names(word))) if (known.opens) { this.allowed(path); this.opens(path) }
      return
    }
    // These two read an option wherever it stands, on every platform
    if (name !== "rg" && name !== "jq") for (const at of read.late) this.show(args[at]!)
    if (name === "rg" || has("r", "recursive") && name.endsWith("grep")) return this.search(name, files, read)
    for (const word of files) this.show(word)
    // Given a folder, diff shows the files in it without being told to
    if (name === "diff" && files.some((word) => this.names(word).some(isFolder))) no("diff goes through a whole folder")
  }

  private options(name: string, known: Known, args: Word[]): ReadOptions {
    const read = readOptions(known, args.map((word) => word.text))
    return typeof read === "string" ? no(`${name} has the option ${read}`) : read
  }

  /** The word, and behind it the names that the shell puts there for a wildcard. One with a dash in front would be an option */
  private found(word: Word): Word[] {
    if (!word.glob) return [word]
    if (this.changed.length > 0) no(CHANGED_BEFORE, "files")
    const names = expand(word.text, this.dir) ?? no(`${word.text} is too many files, or some whose names are no text`)
    if ([word.text, ...names].some((each) => /^[-(!),+]/.test(each))) no(`${word.text} finds a name that looks like an option`)
    return [word, ...names.map((text) => ({ ...word, text }))]
  }

  /** Where the files of a word are */
  private names(word: Word): string[] {
    return word.text === "-" ? [] : this.found(word).map((each) => this.place(each.text))
  }

  private place(path: string): string {
    return WINDOWS && ofGitBash(path).startsWith("/") ? no("alfa can't tell where Git Bash has this path") : follow(this.dir, path)
  }

  private show(word: Word): void {
    const paths = this.names(word)
    for (const [at, path] of paths.entries()) {
      const real = canonicalPath(path)
      this.allowed(path, real)
      this.opens(path, real)
      // Where the shell puts names in its place the pattern is no file: `cat ../*.md` asked about one called `*.md`
      if (at === 0 && paths.length > 1) continue
      if (!within(real, this.home) && !ofTheSystem(real)) this.outside.push(real)
    }
  }

  private allowed(path: string, real?: string): void {
    if (!this.mayRead) return
    if (isSecretPath(path, this.root, real)) no(holdsSecret(relative(this.home, path)), "files")
    if (!this.mayRead(path, real)) no(isRuled(relative(this.home, path)), "files")
  }

  private opens(path: string, real?: string): void {
    if (isDevice(path, real)) no(`${path} is a device or a pipe`)
  }

  private below(dir: string): Below | undefined {
    if (!this.walked.has(dir)) this.walked.set(dir, filesBelow(dir))
    return this.walked.get(dir)
  }

  /** A search goes through everything below; naming only the folder hid the secrets in it */
  private search(name: string, folders: Word[], read: ReadOptions): void {
    if (this.changed.length > 0) no(CHANGED_BEFORE, "files")
    const skips = leavesOut(name, read)
    for (const path of folders.length > 0 ? folders.flatMap((word) => this.names(word)) : [this.dir]) {
      const at = canonicalPath(path)
      this.allowed(path, at)
      if (!within(at, this.home)) no("it searches outside the workspace")
      this.opens(path, at)
      if (!this.mayRead) continue
      const below = this.below(path) ?? no("it searches too many files, or some whose names are no text")
      // Only links are followed: that costs a look at the disk each, and there can be thousands of files. The folder itself may be one
      for (const file of below.files) {
        const real = below.links.has(file) ? canonicalPath(file) : at + file.slice(path.length)
        if ((hasSecretName(file) || real !== file) && isSecretPath(file, this.root, real)) { if (!skips(file, path)) this.secrets.add(relative(this.home, file)) }
        else if ((!this.mayRead(file, real) || (THIRD_PARTY.has(basename(file)) && !this.mayRead(file, real, true))) && !skips(file, path)) no(`it would also search files, and ${isRuled(relative(this.home, file))}`, "files")
      }
    }
    if (this.secrets.size > 0) no(`it would also search files, and ${holdsSecret([...this.secrets].slice(0, 3).join(", "))}`, "files")
  }

  private find(args: string[]): void {
    let at = 0
    while (at < args.length && !args[at]!.startsWith("-")) if (/^[(!),]/.test(args[at++]!)) no("find has a condition in parentheses")
    for (; at < args.length; at++) {
      if (FIND_WITH_VALUE.has(args[at]!)) at++
      else if (!FIND_WORDS.has(args[at]!)) no(`find has ${args[at]}`)
    }
  }

  private version(name: string, args: string[]): void {
    if (args.length !== 1 || !VERSION_OF[name]!.test(args[0]!)) no(`${name} runs a program`)
    if (this.changed.length > 0) no(`it asks ${name} behind a change in the same line`)
    // Which files of the project it goes by, and what it starts or fetches then, differs from one manager to the next
    const file = this.installed(name)
    if (file && (isShim(file, name) || isPlaceholder(file))) no(`a version manager decides which ${name} runs`)
    // They look up to the top of the disk
    for (let at = canonicalPath(this.dir); ; at = dirname(at)) {
      const pins = readdirSync(at).find((each) => PINS_VERSION.test(each) || (each === "package.json" && /"volta"/.test(readFileSync(join(at, each), "utf8"))))
      if (pins) no(`${pins} says which ${name} runs`)
      if (at === dirname(at)) return
    }
  }

  /** ★ Git that looks is quiet only in a repository whose config starts nothing, see env/git.ts */
  private git(args: Word[], at: number): void {
    let dir = this.dir, rest = args
    if (rest.length === 1 && rest[0]!.text === "--version") return
    for (;;) {
      if (rest[0]?.text === "--no-pager") rest = rest.slice(1)
      else if (rest[0]?.text === "-C" && rest[1]) { dir = this.folder(rest[1].text); rest = rest.slice(2) } else break
    }
    const sub = rest[0]?.text ?? "", known = Object.hasOwn(GIT_LOOKING, sub) ? GIT_LOOKING[sub]! : no(`git ${sub} is not one of the git commands that only look`)
    // ★ Judged is what git gets: the names in place of a wildcard. The pattern itself looks as harmless as `git blame .en*`
    const words = rest.slice(1).flatMap((word) => { const [itself, ...names] = this.found(word); return names.length > 0 ? names : [itself!] }), read = this.options(`git ${sub}`, known, words), operands = read.operands.map((at) => words[at]!)
    if (known.operands === "none" && operands.length > 0 && !read.options.has("list")) no(`git ${sub} may change something`)
    if (words.some((word) => word.glob && !operands.includes(word))) no("a wildcard stands where no file is expected")
    if (known.operands === "files") for (const { text } of operands) {
      // Git looks for files by itself, and compares two files outside of the repository
      // ★ A quoted wildcard is fine: which files it finds is asked of git below, with the same words
      if (/\\|^[:!]|^\/|(?:^|[/:])\.\.(?:\/|$)/.test(text)) no(`${text} is not a plain name for git`)
      // ★ With a colon it is one file only in `git show HEAD:src/a.ts` by itself. In a range or a comparison git prints files without their names
      const inCommit = /^[\w.\/~^@-]+(?:\{[\w-]+\})?:([^:{}]+)$/.exec(text)?.[1]
      if (text.includes(":") && (!inCommit || sub !== "show" || words.length > 1 || text.includes(".."))) no("git shows parts of commits then, and doesn't tell which files they are. `git diff HEAD~1 -- src` does")
      this.allowed(follow(inCommit === undefined || inCommit.startsWith("./") ? dir : findWorkspaceRoot(dir), inCommit ?? text))
    }
    const obstacle = within(canonicalPath(dir), this.home) ? this.repo.obstacle(dir) : "it looks at a folder outside the workspace"
    if (obstacle) no(obstacle, "place")
    const texts = words.map((word) => word.text), prints = printsPatch(sub, texts.filter((_, at) => !read.operands.includes(at)))
    if (prints && this.changed.length > 0) no(CHANGED_BEFORE, "files")
    // ★ `git show` and `git log -p` name no file, and show every one that the commits have. `cat .env` asks, so this does
    const files = this.mayRead ? this.repo.patch(dir, sub, texts, read.operands, prints) : []
    if (typeof files === "string") no(files, "place")
    for (const file of files) this.allowed(file, file)
    this.gits.set(at, dir)
  }

  // ─────────────────────────────────────────── changes, which count as edits

  private edit(name: string, args: Word[]): Harmless {
    if (args.some((word) => word.uses)) no(`${name} gets a name that shows only when it runs`)
    const known: Known = { operands: "names", ...(name === "mkdir" ? { flags: "pv", long: "parents" } : name === "touch" ? {} : { flags: name === "cp" ? "aprRfvn" : "fvn" }) }
    const read = this.options(name, known, args), paths = read.operands.map((at) => this.place(args[at]!.text))
    if (name === "mkdir" || name === "touch") {
      if (paths.length === 0) no(`${name} gets no name`)
      for (const path of paths) this.writes(path)
    } else {
      const into = paths.pop()
      if (into === undefined || paths.length === 0) no(`${name} gets no two names`)
      for (const from of paths) this.copies(name, from, into!)
    }
    return "edits"
  }

  /** ⚠ No links: moved to another folder, a link leads to another place, and the next command goes there */
  private copies(name: string, from: string, into: string): void {
    const stat = lstatSync(from)
    if (!stat.isFile() && !stat.isDirectory()) no(`${name} gets something that is no ordinary file`)
    const below = stat.isFile() ? { files: [from], links: new Set<string>() } : this.below(from)
    if (!below || below.files.length > MANY || below.links.size > 0) return no(`${name} gets a folder with links or too many files in it`)
    // Whether `into` is a folder may change until it runs, so both places have to be fine
    for (const path of [from, ...below.files]) {
      // Such as node_modules, which nobody has looked into
      if (path !== from && isFolder(path)) no(`${name} gets ${relative(this.home, path)}, a folder of other people's files`)
      if (!within(canonicalPath(path), this.home)) no(`${name} reaches outside the workspace`)
      // Its rule doesn't come along to the new place
      this.allowed(path)
      if (name === "mv") this.writes(path)
      // `cp -r x/. .` puts what is in x next to x
      if (path !== from || canonicalPath(into) !== this.home) this.writes(join(into, relative(from, path)))
      this.writes(join(into, basename(from), relative(from, path)))
    }
  }

  /** Where the edit tool would write without a question, judged at the real place too */
  private writes(path: string): void {
    const real = canonicalPath(path)
    if (!within(real, this.home) || real === this.home) no("it changes something outside the workspace")
    if (isProtectedPath(relative(this.home, real), this.home) || isProtectedPath(relative(this.root, path), this.root)) no(isTrusted(relative(this.home, real)), "files")
    if (isSecretPath(path, this.root, real)) no(holdsSecret(relative(this.home, real)), "files")
    this.changed.push(real)
  }
}

/** Also a link that leads to nothing yet */
function isThere(path: string): boolean {
  try { return lstatSync(path, { throwIfNoEntry: false }) !== undefined } catch { return false }
}

function mayRun(file: string): boolean {
  try { accessSync(file, constants.X_OK); return statSync(file).isFile() } catch { return false }
}

/** Is it a version manager that answers to this name? As a script, as a link to itself, in a folder for that, or, rustup, as another name of the same file */
function isShim(file: string, name: string): boolean {
  const real = canonicalPath(file), start = firstBytes(real, 2)
  return !basename(real).startsWith(name.replace(/3$/, "")) || /[\\/]shims[\\/]/.test(`${file}\n${real}`) || existsSync(join(dirname(real), "rustup")) || !start || Buffer.from(start).toString() === "#!"
}
