/**
 * Which commands a shell text runs: a reader for the part of the bash grammar agents write.
 *
 * A single pass that tracked quotes and parentheses came before this. It had no notion of a
 * word, a comment or `$'…'`, so text the shell runs could sit inside what the pass took for
 * a string. The permission gate can only judge commands it is shown.
 *
 * ★ Two promises, and test/shell-parse.test.ts holds them against a real bash:
 *   · complete = every command the text can start is in `commands`, nested ones included;
 *   · a literal word has exactly the text the program gets as its argument.
 * Where the grammar isn't followed (quotes inside `${…}`, `$[…]`, coproc), complete is false.
 * ⚠ Guessing there instead would break the first promise without any error. Reading goes on
 * behind the next sign between commands, for the rules of the user alone: everything behind
 * such a place was hidden from them, and a deny was void for the rest of the line.
 *
 * dash agrees with bash in the part read here, except that `((x))` is two groups for it. So
 * a command without words stands for that, which no approval covers. zsh, the login shell of macOS, runs the user's
 * commands there, so the promises hold for it too (env/shell.ts gives them to no other shell).
 * Where the two part, neither reading is taken: glob qualifiers and `=(…)` stop the reader by
 * their parenthesis, `if true { rm x }` by the brace among the arguments, `>! file` by the
 * exclamation mark; `$~HOME`, `$HOME:h`, `$HOME[1]`, `$é` and `=ls` are hidden parts.
 */

export type Part =
  | { text: string }
  /** `$NAME` or `${NAME}`. `bare` = without quotes, so it may become several words, or none */
  | { variable: string; bare?: true }
  /** Whatever the shell puts here can't be told from the text */
  | { hidden: string; bare?: true }

export interface Word {
  raw: string
  /** Quotes and escapes taken off; expansions stay as they were written */
  text: string
  parts: Part[]
  /** The program gets `text` as it is, apart from `glob` and `tilde` */
  literal: boolean
  /** Has an unquoted `*`, `?` or `[` */
  glob: boolean
  /** "home" = begins with an unquoted `~` or `~/`; "other" = `~user`, `~+` … */
  tilde?: "home" | "other"
  quoted: boolean
}

export interface Redirect {
  op: string
  /** A file name, or the number of `2>&1` */
  target: Word
}

export interface ShellCommand {
  /** As written, assignments and redirects included */
  raw: string
  /** `NAME=value` in front of the command */
  assignments: Word[]
  words: Word[]
  redirects: Redirect[]
  /** Runs inside `$(…)`, backquotes, `<(…)` or an unquoted here-document */
  nested: boolean
  /** Reads what the command in front of it writes */
  piped?: true
  /** The `(…)` or `$(…)` it runs in: a `cd` in there is over with it. Without one it is the line itself */
  shell?: Subshell
}

export interface Subshell { outer?: Subshell }

export type Form =
  | "substitution" | "process-substitution" | "heredoc" | "background" | "group" | "function"
  | "control" | "arithmetic" | "ansi-quote"

/** What the first unreadable place is */
export type Stop = "quote" | "escape" | "parenthesis" | "syntax"

export interface Parsed {
  commands: ShellCommand[]
  forms: Set<Form>
  complete: boolean
  stop?: Stop
}

class Unreadable extends Error {
  constructor(readonly why: Stop) { super(why) }
}

const BLANK = /[ \t]/
/** Ends a word when unquoted */
const META = /[ \t\n;&|<>()]/
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/
const ANSI_LETTERS: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" }
/** These may directly follow a finished block: `fi fi`, `(…) then` */
const CLOSERS = new Set(["then", "elif", "else", "fi", "do", "done", "esac", "}"])
/** Deeper than any honest command, and far from the end of our own stack */
const MAX_DEPTH = 40

/** Written across a joined line these still mean what they mean, and keyword() would miss them */
const JOINABLE = /^(?:if|then|elif|else|fi|while|until|do|done|for|select|case|esac|function|time|coproc|[{}!]|\[\[)$/

/** After which word each of these may stand, and what it makes of the block. Without `now` it ends there */
const BLOCKS: Record<string, { after: readonly string[]; now?: string }> = {
  then: { after: ["if"], now: "then" }, elif: { after: ["then"], now: "if" }, else: { after: ["then"], now: "else" }, do: { after: ["loop"], now: "do" },
  fi: { after: ["then", "else"] }, done: { after: ["do"] }, "}": { after: ["{"] },
}

interface Heredoc { delimiter: string; quoted: boolean; stripTabs: boolean }

export function parseShell(text: string): Parsed {
  const parsed: Parsed = { commands: [], forms: new Set(), complete: true }
  const reader = new Reader(text, parsed, 0, 0)
  do {
    try {
      reader.list("end")
      return parsed
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error
      parsed.complete = false
      parsed.stop ??= error.why
    }
  } while (reader.goOn())
  return parsed
}

class Reader {
  private at = 0
  private heredocs: Heredoc[] = []
  /** A here-document was read since the last `$(`, see inside() */
  private innerDoc = false

  /** @param nested How many `$(…)`, backquotes or `<(…)` this text sits in */
  constructor(private readonly src: string, private readonly out: Parsed, private nested: number, private depth: number, private shell?: Subshell) {}

  private resumed = 0
  /** Behind something unreadable, from the next place where a command may begin. False = there is none */
  goOn(): boolean {
    // At the start of a line it was a here-document above
    const from = this.src[this.at - 1] === "\n" && this.at > this.resumed ? 0 : this.src.slice(this.at).search(/[;&|)\n]/)
    if (from < 0) return false
    // The new line itself is still to be read: here-documents begin there
    this.at += from + (/[;&|)]/.test(this.src[this.at + from] ?? "") ? 1 : 0)
    Object.assign(this, { resumed: this.at, nested: 0, depth: 0, shell: undefined })
    return true
  }

  /** Reads what runs in a shell of its own */
  private inShell(read: () => void): void {
    const { shell } = this
    this.shell = shell ? { outer: shell } : {}
    read()
    this.shell = shell
  }

  /** Commands up to `)` or the end of the text; `case` branches end at `;;` or `esac` */
  list(until: "end" | "paren" | "case"): "end" | "paren" | "branch" | "esac" {
    if (++this.depth > MAX_DEPTH) throw new Unreadable("syntax")
    const blocks: string[] = []
    const top = () => blocks[blocks.length - 1]
    const closed = <T>(value: T): T => {
      if (blocks.length > 0 || (until !== "case" && this.heredocs.length > 0)) throw new Unreadable("syntax")
      this.depth--
      return value
    }
    /** After `fi`, `}`, `)` … only redirects and an operator may follow */
    let afterBlock = false
    /** In the middle of a pipeline `time` is a program like any other */
    let piped = false
    for (;;) {
      this.blanks()
      const ch = this.src[this.at]
      if (ch === undefined) {
        if (until !== "end") throw new Unreadable(until === "paren" ? "parenthesis" : "syntax")
        return closed("end" as const)
      }
      if (ch === "\n") { this.newline(); afterBlock = false; continue }
      if (ch === ";") {
        if (/^;(?:;&?|&)/.test(this.src.slice(this.at, this.at + 3))) {
          if (until !== "case") throw new Unreadable("syntax")
          this.at += this.src.startsWith(";;&", this.at) ? 3 : 2
          return closed("branch" as const)
        }
        this.at++; afterBlock = false; continue
      }
      if (ch === "&" && !this.src.startsWith("&>", this.at)) {
        if (this.src[this.at + 1] === "&") this.at += 2
        // zsh: `&!` is one sign, so `&!x` runs x and not `!x`
        else if (/^&![^ \t\n]/.test(this.src.slice(this.at, this.at + 3))) throw new Unreadable("syntax")
        else { this.at++; this.out.forms.add("background") }
        afterBlock = false
        continue
      }
      if (ch === "|") {
        const two = this.src[this.at + 1]
        piped = two !== "|"
        this.at += two === "|" || two === "&" ? 2 : 1
        afterBlock = false
        continue
      }
      if (ch === ")") {
        if (until !== "paren") throw new Unreadable("parenthesis")
        this.at++
        return closed("paren" as const)
      }
      if (afterBlock && !CLOSERS.has(this.keyword() ?? "")) {
        const from = this.at, redirect = this.redirect()
        if (!redirect) throw new Unreadable("syntax")
        this.withoutWords(from, [redirect])
        continue
      }
      if (ch === "(") {
        const from = this.at
        if (this.src[from + 1] === "(") {
          this.arithmetic(2)
          this.withoutWords(from, [])
        } else {
          this.at++
          this.out.forms.add("group")
          this.inShell(() => this.list("paren"))
        }
        afterBlock = true
        piped = false
        continue
      }
      const keyword = this.keyword()
      if (keyword === undefined || (piped && keyword === "time")) { this.simple(piped); piped = false; continue }
      afterBlock = piped = false
      this.at += keyword.length
      if (keyword !== "!" && keyword !== "time") this.out.forms.add(keyword === "{" || keyword === "}" ? "group" : "control")
      switch (keyword) {
        case "!":
          break
        case "time": {
          this.blanks()
          if (/^-p(?=[\s;&|<>()]|$)/.test(this.src.slice(this.at, this.at + 3))) this.at += 2
          // The word of the shell or the program of that name: shells don't agree
          else if (this.src[this.at] === "-") throw new Unreadable("syntax")
          break
        }
        case "{": blocks.push("{"); break
        case "if": blocks.push("if"); break
        case "while": case "until": blocks.push("loop"); break
        case "for": case "select": this.loopHeader(); blocks.push("loop"); break
        case "case": this.branches(); afterBlock = true; break
        case "function":
          this.blanks()
          this.word()
          this.blanks()
          if (this.src[this.at] === "(") this.emptyParens()
          this.out.forms.add("function")
          break
        case "esac":
          if (until !== "case") throw new Unreadable("syntax")
          return closed("esac" as const)
        default: {
          const step = BLOCKS[keyword]
          if (step?.after.includes(top() ?? "")) {
            blocks.pop()
            if (step.now) blocks.push(step.now)
            else afterBlock = true
          // Behind something unreadable nobody knows which block this is. The other one is coproc
          } else if (!step || this.out.complete) throw new Unreadable("syntax")
        }
      }
    }
  }

  private withoutWords(from: number, redirects: Redirect[]): void {
    this.out.commands.push({ raw: this.src.slice(from, this.at), assignments: [], words: [], redirects, nested: this.nested > 0, ...(this.shell ? { shell: this.shell } : {}) })
  }

  /** Blanks, joined lines and a comment; only ever called between words */
  private blanks(): void {
    for (;;) {
      const ch = this.src[this.at]
      if (ch !== undefined && BLANK.test(ch)) this.at++
      else if (ch === "\\" && this.src[this.at + 1] === "\n") this.at += 2
      else if (ch === "#") {
        const end = this.src.indexOf("\n", this.at)
        this.at = end < 0 ? this.src.length : end
        return
      } else return
    }
  }

  private newline(): void {
    this.at++
    for (const doc of this.heredocs.splice(0)) this.heredocBody(doc)
  }

  private heredocBody(doc: Heredoc): void {
    const lines: string[] = []
    /** The line in front, if a backslash joins this one to it */
    let joined = ""
    for (;;) {
      if (this.at >= this.src.length) throw new Unreadable("syntax")
      const end = this.src.indexOf("\n", this.at)
      let line = end < 0 ? this.src.slice(this.at) : this.src.slice(this.at, end)
      this.at = end < 0 ? this.src.length : end + 1
      if (doc.stripTabs) line = line.replace(/^\t+/, "")
      // Shells may not agree whether this is the end
      if (joined !== "" && (line === doc.delimiter || joined + line === doc.delimiter)) throw new Unreadable("syntax")
      if (line === doc.delimiter) break
      joined = !doc.quoted && /(?:^|[^\\])(?:\\\\)*\\$/.test(line) ? (joined + line).slice(0, -1) : ""
      lines.push(line)
    }
    this.innerDoc = true
    if (!doc.quoted) this.expansionsIn(lines.join("\n"))
  }

  /** Text the shell expands without reading it as words: the body of a here-document */
  private expansionsIn(text: string): void {
    const inner = new Reader(text, this.out, this.nested, this.depth, this.shell)
    while (inner.at < text.length) {
      const ch = text[inner.at]
      if (ch === "\\") inner.at += 2
      else if (ch === "`") inner.backquotes(false)
      else if (ch === "$") inner.dollar([], true)
      else inner.at++
    }
  }

  /** A reserved word at the start of a command. Quoted ones are ordinary names */
  private keyword(): string | undefined {
    return /^(?:if|then|elif|else|fi|while|until|do|done|for|select|case|esac|function|time|coproc|[{}!])(?=[ \t\n;&|<>()]|$)/.exec(this.src.slice(this.at, this.at + 9))?.[0]
  }

  private skipLines(): void {
    for (;;) {
      this.blanks()
      if (this.src[this.at] !== "\n") return
      this.newline()
    }
  }

  private loopHeader(): void {
    this.blanks()
    if (this.src.startsWith("((", this.at)) return this.arithmetic(2)
    this.word()
    this.skipLines()
    if (!/^in(?=[ \t\n;&|<>()]|$)/.test(this.src.slice(this.at, this.at + 3))) return
    this.at += 2
    for (;;) {
      this.blanks()
      const ch = this.src[this.at]
      if (ch === undefined) throw new Unreadable("syntax")
      if (ch === ";" || ch === "\n") return
      this.word()
    }
  }

  private branches(): void {
    this.blanks()
    this.word()
    this.skipLines()
    if (!/^in(?=[ \t\n;&|<>()]|$)/.test(this.src.slice(this.at, this.at + 3))) throw new Unreadable("syntax")
    this.at += 2
    for (;;) {
      this.skipLines()
      if (this.src[this.at] === undefined) throw new Unreadable("syntax")
      if (this.keyword() === "esac") { this.at += 4; return }
      if (this.src[this.at] === "(") this.at++
      for (;;) {
        this.blanks()
        this.word()
        this.blanks()
        const ch = this.src[this.at++]
        if (ch === ")") break
        if (ch !== "|") throw new Unreadable("syntax")
      }
      if (this.list("case") === "esac") return
    }
  }

  private emptyParens(): void {
    this.at++
    this.blanks()
    if (this.src[this.at] !== ")") throw new Unreadable("parenthesis")
    this.at++
  }

  private simple(piped: boolean): void {
    const from = this.at
    const command: ShellCommand = { raw: "", assignments: [], words: [], redirects: [], nested: this.nested > 0, ...(piped ? { piped } : {}), ...(this.shell ? { shell: this.shell } : {}) }
    // Before the commands inside its own substitutions, so the order is the one on screen
    this.out.commands.push(command)
    let end = from
    for (;;) {
      this.blanks()
      const ch = this.src[this.at]
      if (ch === undefined || ch === "\n" || ch === ";" || ch === "|" || ch === ")") break
      if (ch === "&" && !this.src.startsWith("&>", this.at)) break
      if (ch === "(") {
        // `name ()` defines a function; anything else here is glob syntax we don't read
        if (command.words.length !== 1 || command.assignments.length > 0 || command.redirects.length > 0) throw new Unreadable("parenthesis")
        this.emptyParens()
        this.out.forms.add("function")
        this.out.commands.splice(this.out.commands.indexOf(command), 1)
        return
      }
      const redirect = this.redirect()
      if (redirect) { command.redirects.push(redirect); end = this.at; command.raw = this.src.slice(from, end); continue }
      const word = this.word()
      if (word.raw === "{" || word.raw === "}") throw new Unreadable("syntax")
      // zsh: `{ls}` is a group, and a name in front of `=` may have any letter
      if (command.words.length === 0 && (word.raw.startsWith("{") || /^[^=]*[^\x00-\x7f][^=]*=/.test(word.raw))) throw new Unreadable("syntax")
      if (command.words.length === 0 && ASSIGNMENT.test(word.raw)) command.assignments.push(word)
      else command.words.push(word)
      end = this.at
      command.raw = this.src.slice(from, end)
      if (command.words.length === 1 && word.raw === "[[") { this.conditional(command, from); break }
    }
  }

  /**
   * `[[ … ]]` has its own words: `<`, `(` and `&&` mean something else in there. Only quotes
   * and expansions matter to us, so it is read as one long text.
   */
  private conditional(command: ShellCommand, from: number): void {
    for (;;) {
      const ch = this.src[this.at]
      // Inside a pattern `#` is a character, elsewhere it begins a comment
      if (ch === undefined || ch === "#" || (ch === "\n" && this.heredocs.length > 0)) throw new Unreadable("syntax")
      if (ch === "\\" && this.src[this.at + 1] === "\n") { this.at += 2; continue }
      if (META.test(ch) && !this.processSubstitution()) { this.at++; continue }
      const word = this.word()
      command.words.push(word)
      if (word.raw === "]]") break
    }
    command.raw = this.src.slice(from, this.at)
  }

  private redirect(): Redirect | undefined {
    // zsh: `<1-9>` is a wildcard
    if (/^<\d*-\d*>/.test(this.src.slice(this.at, this.at + 24))) throw new Unreadable("syntax")
    const match = /^(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*\})?(<<<|<<-|<<|<>|<&|>>|>&|>\||[<>](?!\())|^(&>>|&>)/.exec(this.src.slice(this.at, this.at + 64))
    const op = match?.[1] || match?.[2]
    if (!match || !op) return undefined
    this.at += match[0].length
    if (this.src.startsWith("\\\n", this.at)) throw new Unreadable("syntax")
    this.blanks()
    const next = this.src[this.at]
    if (next === undefined || (META.test(next) && !this.processSubstitution()) || (next === "!" && op.includes(">"))) throw new Unreadable("syntax")
    const target = this.word()
    if (op === "<<" || op === "<<-") {
      this.out.forms.add("heredoc")
      if (target.parts.some((part) => !("text" in part))) throw new Unreadable("syntax")
      this.heredocs.push({ delimiter: target.text, quoted: target.quoted, stripTabs: op === "<<-" })
    }
    return { op, target }
  }

  private processSubstitution(): boolean {
    return (this.src[this.at] === "<" || this.src[this.at] === ">") && this.src[this.at + 1] === "("
  }

  private word(): Word {
    const from = this.at
    const parts: Part[] = []
    let glob = false, quoted = false, brace = false
    const add = (text: string) => {
      const last = parts[parts.length - 1]
      if (last && "text" in last) last.text += text
      else parts.push({ text })
    }
    // zsh: `=ls` is the path of ls
    if (/^=[^= \t\n;&|<>()]/.test(this.src.slice(from, from + 2))) { parts.push({ hidden: "=" }); this.at++ }
    for (;;) {
      const ch = this.src[this.at]
      if (ch === undefined) break
      if (this.processSubstitution()) {
        const start = this.at
        this.out.forms.add("process-substitution")
        this.at += 2
        this.inside()
        parts.push({ hidden: this.src.slice(start, this.at) })
        continue
      }
      if (ch === "(" && this.at > from && !quoted && /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=$/.test(this.src.slice(from, this.at))) {
        this.arrayLiteral(parts)
        break
      }
      if (META.test(ch)) break
      if (ch === "\\") {
        const next = this.src[this.at + 1]
        if (next === undefined) throw new Unreadable("escape")
        this.at += 2
        if (next === "\n") continue
        quoted = true
        add(next)
        continue
      }
      if (ch === "'") {
        const end = this.src.indexOf("'", this.at + 1)
        if (end < 0) throw new Unreadable("quote")
        add(this.src.slice(this.at + 1, end))
        quoted = true
        this.at = end + 1
        continue
      }
      if (ch === '"') { quoted = true; add(""); this.doubleQuotes(parts); continue }
      if (ch === "`") { parts.push({ hidden: this.backquotes(false), bare: true }); continue }
      if (ch === "$") {
        const next = this.src[this.at + 1]
        if (next === "'") { quoted = true; parts.push({ hidden: this.ansiQuotes() }); continue }
        // Translated by bash, a dollar sign and a string for zsh
        if (next === '"') { this.at++; parts.push({ hidden: "" }); continue }
        this.dollar(parts, false)
        continue
      }
      if (ch === "*" || ch === "?" || ch === "[") glob = true
      if (ch === "{") brace = true
      // zsh: ends a group even without a blank in front
      if (ch === "}" && !brace && this.at > from && /^}(?:$|[ \t\n;&|<>()\\])/.test(this.src.slice(this.at, this.at + 2))) throw new Unreadable("syntax")
      add(ch)
      this.at++
    }
    // ⚠ Nothing read = the caller would ask for the same word for ever
    if (this.at === from) throw new Unreadable("syntax")
    const raw = this.src.slice(from, this.at)
    // `a[ 1 ]=x` is one word for the shell where an assignment may stand, blanks included
    if (/^[A-Za-z_][A-Za-z0-9_]*\[/.test(raw) && raw.split("[").length > raw.split("]").length) throw new Unreadable("syntax")
    // `{a,b}` and `{1..3}` become several words
    if (brace && /\{.*(?:,|\.\.).*\}/s.test(raw)) parts.push({ hidden: "" })
    const plain = raw.replaceAll("\\\n", "")
    if (this.nested > 1 && quoted && plain.includes("\n")) throw new Unreadable("syntax")
    if (plain !== raw && (/[<>]/.test(this.src[this.at] ?? "") || JOINABLE.test(plain))) throw new Unreadable("syntax")
    return {
      raw, parts, quoted,
      // The commands `[` and `[[` are no patterns
      glob: glob && raw !== "[" && raw !== "[[",
      text: parts.map((part) => ("text" in part ? part.text : "variable" in part ? `$${part.variable}` : part.hidden)).join(""),
      literal: parts.every((part) => "text" in part),
      // The shell also looks for `~` in arguments that look like an assignment
      ...(/^[A-Za-z_][A-Za-z0-9_]*\+?=(?:.*:)?~/s.test(plain) ? { tilde: "other" as const } : {}),
      // zsh doesn't mind empty quotes in front
      ...(/^(?:""|'')*~/.test(plain) ? { tilde: plain === "~" || plain.startsWith("~/") ? "home" as const : "other" as const } : {}),
    }
  }

  private arrayLiteral(parts: Part[]): void {
    const start = this.at++
    for (;;) {
      this.skipLines()
      const ch = this.src[this.at]
      if (ch === undefined) throw new Unreadable("parenthesis")
      if (ch === ")") break
      this.word()
    }
    this.at++
    parts.push({ hidden: this.src.slice(start, this.at) })
  }

  /**
   * Commands up to the closing `)`, which run in a shell of their own.
   *
   * ⚠ bash 5.2 prints a substitution it has parsed and reads that text a second time, and the
   *   print has faults: around a here-document `;` gets lost and the body runs as commands, a
   *   new line made by `$'\n'` or quoted two levels deep ends a command. What runs is then not
   *   what is written, so such texts count as not understood. `$(cat <<'EOF' …)`, how every
   *   agent writes a commit message, isn't affected.
   */
  private inside(): void {
    const before = { nested: this.nested, heredocs: this.heredocs, innerDoc: this.innerDoc }
    this.nested++
    this.innerDoc = false
    this.heredocs = []
    const start = this.at, known = this.out.commands.length
    this.inShell(() => this.list("paren"))
    if (this.innerDoc && this.out.commands.length !== known + 1) throw new Unreadable("syntax")
    // A here-document opened outside begins at the first new line, and that was in here
    if (before.heredocs.length > 0 && this.src.slice(start, this.at).includes("\n")) throw new Unreadable("syntax")
    this.nested = before.nested
    this.innerDoc = before.innerDoc
    this.heredocs = before.heredocs
  }

  private doubleQuotes(parts: Part[]): void {
    this.at++
    const add = (text: string) => {
      const last = parts[parts.length - 1]
      if (last && "text" in last) last.text += text
      else parts.push({ text })
    }
    for (;;) {
      const ch = this.src[this.at]
      if (ch === undefined) throw new Unreadable("quote")
      if (ch === '"') { this.at++; return }
      if (ch === "\\") {
        const next = this.src[this.at + 1]
        if (next === undefined) throw new Unreadable("quote")
        this.at += 2
        if (next === "\n") continue
        add('$`"\\'.includes(next) ? next : ch + next)
        continue
      }
      if (ch === "`") { parts.push({ hidden: this.backquotes(true) }); continue }
      if (ch === "$") { this.dollar(parts, true); continue }
      add(ch)
      this.at++
    }
  }

  /** `$name`, `${…}`, `$(…)`, `$((…))`, or a plain dollar sign */
  private dollar(parts: Part[], quoted: boolean): void {
    const from = this.at, bare = quoted ? {} : { bare: true as const }
    const next = this.src[this.at + 1]
    if (this.src.startsWith("\\\n", this.at + 1)) throw new Unreadable("syntax")
    if (next === "(") {
      if (this.src[this.at + 2] === "(") { this.arithmetic(3); parts.push({ hidden: this.src.slice(from, this.at) }); return }
      this.out.forms.add("substitution")
      this.at += 2
      this.inside()
      parts.push({ hidden: this.src.slice(from, this.at), ...bare })
      return
    }
    if (next === "[") throw new Unreadable("syntax")
    if (next === "{") { this.parameter(parts, quoted); return }
    // zsh: `$~name` looks for files called like that, `$=name` splits, `$+name` asks if it is set
    if (next !== undefined && "~=^+".includes(next)) {
      parts.push({ hidden: `$${next}` })
      this.at += 2
      return
    }
    const name = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(this.src.slice(this.at + 1, this.at + 256))?.[0]
    // zsh: a letter of any alphabet belongs to a name, so `$é.env` is `.env`
    if (this.src.charCodeAt(this.at + 1 + (name?.length ?? 0)) > 0x7f) {
      parts.push({ hidden: `$${name ?? ""}` })
      this.at += 1 + (name?.length ?? 0)
      return
    }
    if (name === undefined) {
      const last = parts[parts.length - 1]
      if (last && "text" in last) last.text += "$"
      else parts.push({ text: "$" })
      this.at++
      return
    }
    this.at += 1 + name.length
    // zsh: `$HOME:h` is the folder above it, `$path[1]` one element
    parts.push(/^(?:\[|:[A-Za-z&#])/.test(this.src.slice(this.at, this.at + 2)) ? { hidden: `$${name}` } : { variable: name, ...bare })
  }

  /**
   * ⚠ Quotes inside `${…}` follow rules of their own that also differ between shells and
   *   between quoted and unquoted text, so a text with them doesn't count as read. The rules of
   *   the user go on behind it all the same, and where it ends is what most shells say: in
   *   `"${A:-"x"}; docker is up"` the rest was a command once, and was refused.
   */
  private quoteInside(ch: string, quoted: boolean): void {
    this.out.complete = false
    this.out.stop ??= "syntax"
    if (ch === '"') return this.doubleQuotes([])
    const end = ch === "\\" ? this.at + 1 : quoted ? this.at : this.src.indexOf("'", this.at + 1)
    if (end < this.at || end >= this.src.length) throw new Unreadable("quote")
    this.at = end + 1
  }

  private parameter(parts: Part[], quoted: boolean): void {
    const from = this.at
    this.at += 2
    // `${ cmd; }` runs commands in newer shells
    if (/[\s|]/.test(this.src[this.at] ?? " ") || ++this.depth > MAX_DEPTH) throw new Unreadable("syntax")
    let depth = 1
    while (depth > 0) {
      const ch = this.src[this.at]
      if (ch === undefined || ch === "\n") throw new Unreadable("syntax")
      if (ch === "'" || ch === '"' || ch === "\\") { this.quoteInside(ch, quoted); continue }
      if (ch === "`") { this.backquotes(quoted); continue }
      if (ch === "$") { this.dollar([], quoted); continue }
      if (ch === "}") depth--
      if (ch === "{" || ch === "(" || ch === "<" || ch === ">") throw new Unreadable("syntax")
      this.at++
    }
    this.depth--
    const body = this.src.slice(from + 2, this.at - 1)
    const bare = quoted ? {} : { bare: true as const }
    parts.push(/^[A-Za-z_][A-Za-z0-9_]*$/.test(body) ? { variable: body, ...bare } : { hidden: this.src.slice(from, this.at), ...bare })
  }

  /**
   * `$((…))` and `((…))`: up to two `)` that belong together. Where the second one is missing,
   * bash takes the first two for groups. @param open How many signs it begins with
   */
  private arithmetic(open: number): void {
    this.out.forms.add("arithmetic")
    this.at += open
    let depth = 0
    for (;;) {
      const ch = this.src[this.at]
      if (ch === undefined || ch === "'" || ch === "\\" || (ch === "\n" && this.heredocs.length > 0)) throw new Unreadable("syntax")
      if (ch === '"') { this.doubleQuotes([]); continue }
      if (ch === "`") { this.backquotes(true); continue }
      if (ch === "$") { this.dollar([], true); continue }
      if (ch === "(") depth++
      if (ch === ")") {
        if (depth === 0) {
          if (this.src[this.at + 1] !== ")") throw new Unreadable("syntax")
          this.at += 2
          return
        }
        depth--
      }
      this.at++
    }
  }

  private backquotes(quoted: boolean): string {
    const from = this.at++
    this.out.forms.add("substitution")
    let body = ""
    for (;;) {
      const ch = this.src[this.at]
      if (ch === undefined) throw new Unreadable("quote")
      if (ch === "`") break
      if (ch === "\\") {
        const next = this.src[this.at + 1]
        if (next === undefined) throw new Unreadable("escape")
        body += next === "$" || next === "`" || next === "\\" || (quoted && next === '"') ? next : ch + next
        this.at += 2
        continue
      }
      body += ch
      this.at++
    }
    this.at++
    if (this.heredocs.length > 0 && body.includes("\n")) throw new Unreadable("syntax")
    this.inShell(() => new Reader(body, this.out, this.nested + 1, this.depth, this.shell).list("end"))
    return this.src.slice(from, this.at)
  }

  /** @returns the decoded text: right in practice, but hidden, so nothing relies on it alone */
  private ansiQuotes(): string {
    this.out.forms.add("ansi-quote")
    this.at += 2
    let text = ""
    for (;;) {
      const ch = this.src[this.at]
      if (ch === undefined) throw new Unreadable("quote")
      if (ch === "'") {
        this.at++
        if (this.nested > 0 && text.includes("\n")) throw new Unreadable("syntax")
        return text
      }
      if (ch !== "\\") { text += ch; this.at++; continue }
      const rest = this.src.slice(this.at + 1, this.at + 10)
      const code = /^(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3}))/.exec(rest)
      if (code) {
        const value = code[4] !== undefined ? parseInt(code[4], 8) & 0xff : parseInt((code[1] ?? code[2] ?? code[3])!, 16)
        text += value <= 0x10ffff ? String.fromCodePoint(value) : ""
        this.at += 1 + code[0].length
        continue
      }
      if (rest === "") throw new Unreadable("quote")
      text += ANSI_LETTERS[rest[0]!] ?? ("\\'\"?".includes(rest[0]!) ? rest[0]! : `\\${rest[0]}`)
      this.at += 2
    }
  }
}
