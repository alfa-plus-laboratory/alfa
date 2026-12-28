/**
 * The rules a user writes: `permissions: { allow, ask, deny }` in config.json, and the same
 * from a host program.
 *
 * The notation is Claude Code's, `Bash(git push *)`, `Edit(//etc/**)`, because people and
 * host programs already have lists in it. Deny is stronger than ask, ask is stronger than
 * allow, whatever the order.
 *
 * ── Rules about files hold for the shell too ──
 * `Edit(...)` covers every tool that writes, and what a command writes as far as shell.ts can
 * tell: redirects and the usual file commands, behind `sudo` and in `sh -c` as well. `Read(...)`
 * the same for reading. A command can still open a file in ways its text doesn't show, and a
 * script does what it likes; that needs a sandbox, not a rule.
 *
 * ⚠ A rule that can't be read is an error, never skipped: whoever wrote a deny believes that
 *   it holds. The same for one that can be read and is about nothing, `Bash(a && b)` or
 *   `Read(/etc/passwd)`, see never(). Not for an allow: nothing is left open by it.
 */
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { canonicalPath, within } from "../fs/guard.ts"
import type { AskInput } from "../tool/types.ts"
import type { Action } from "./rules.ts"
import type { ShellCommand, Word } from "../tool/bash/parse.ts"
import { plainCommand } from "../tool/bash/scan.ts"
import { filesBelow, isFolder } from "./files.ts"
import { allInside, hiddenIn, isAbout, mayBe } from "./inside.ts"
import { shellView, type CommandView, type ShellView } from "./shell.ts"
import { SOMETHING, type LeavesOut, type Mode } from "./touches.ts"
import { isProtectedPath } from "./auto/protected.ts"
import { isSecretPath } from "./auto/secrets.ts"
import { match } from "./wildcard.ts"

export interface PermissionRules {
  allow?: string[]
  ask?: string[]
  deny?: string[]
}

export interface UserRule {
  action: Action
  /** As written */
  text: string
  /** The permission key the tools ask with */
  permission: string
  /** undefined = the whole tool */
  specifier?: string
  /** `npm run deploy:*` stands for `npm run deploy x` and for `npm run deploy:prod`; this is the second one */
  other?: string
}

/** What a rule decides about a request, and on which of its targets */
export interface RuleVerdict {
  action: Action
  rule: UserRule
  permission: string
  target: string
  /** The target isn't named by the call, which goes through a folder and comes across it */
  within?: string
  /** It may do so, or not. ★ Then a deny asks: refused outright, `black .` was impossible for everybody with a rule about `.env` */
  doubtful?: true
}

/** A file a rule is about, among those a call touches */
interface Hit { path: string; within?: string; doubtful?: true }

/** Names from other agents and alfa's own tool names → the key the tool asks with */
const TOOLS: Record<string, string> = {
  bash: "bash", shell: "bash",
  read: "read", edit: "edit", write: "edit", multiedit: "edit", notebookedit: "edit", apply_patch: "edit",
  grep: "grep", glob: "glob", webfetch: "webfetch", websearch: "websearch",
  task: "task", agent: "task", todo: "todo", todowrite: "todo", ask: "ask", askuserquestion: "ask",
  message: "message", sendmessage: "message", memory: "memory", context: "context", environment: "environment", recall: "recall",
  ssh: "ssh", mcp: "mcp", extension: "extension", exit_plan: "exit_plan", exitplanmode: "exit_plan",
  job: "job", bashoutput: "job", killshell: "job", taskoutput: "job", taskstop: "job", skill: "skill", more_tools: "more_tools",
}
/** Their use is never asked about, so only a deny of the whole tool means something */
const NEVER_ASKED: ReadonlySet<string> = new Set(["job", "skill", "more_tools"])
/** Claude Code's that alfa doesn't have. Lists written for it may name them, and nothing is left unprotected */
const ELSEWHERE = /^(?:enterplanmode|enterworktree|exitworktree|lsp|ls|slashcommand|task(?:create|get|list|update)|cron\w+|toolsearch|monitor|notebookread|powershell|workflow|sleep|\w*mcpresource\w*|remotetrigger|pushnotification|structuredoutput|team\w+)$/

const ACTIONS = ["deny", "ask", "allow"] as const

/**
 * @param root The workspace, to notice paths that were meant to be absolute
 * @throws Error naming the rule that can't be read
 */
export function parseRules(rules: PermissionRules, root?: string): UserRule[] {
  return ACTIONS.flatMap((action) => (rules[action] ?? []).map((text) => parseRule(action, text, root)))
}

/** For config.json: the value as it stands there. A returned string says what is wrong with it */
export function checkRules(value: unknown): PermissionRules | string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return `must be an object like { "deny": ["Edit(~/.ssh/**)"] }`
  const rules: PermissionRules = {}
  for (const [key, list] of Object.entries(value)) {
    if (!(ACTIONS as readonly string[]).includes(key)) return `has no "${key}", only "allow", "ask" and "deny"`
    if (!Array.isArray(list) || list.some((one) => typeof one !== "string")) return `"${key}" must be a list of strings`
    rules[key as Action] = list as string[]
  }
  try {
    parseRules(rules)
  } catch (error) {
    return (error as Error).message
  }
  return rules
}

function parseRule(action: Action, text: string, root?: string): UserRule {
  const parts = /^\s*(mcp__[\w.*-]+|[A-Za-z][\w.-]*)\s*(?:\((.*)\))?\s*$/s.exec(text)
  if (!parts) throw new Error(`"${text}" is not a rule. Write Tool or Tool(pattern), like "Bash(git push *)" or "Edit(//etc/**)"`)
  const name = parts[1]!
  if (action !== "allow" && /\)[\s,;]*[A-Za-z]\w*\(/.test(unquoted(text))) throw new Error(`"${text}" is more than one rule. Put each of them into a string of its own`)
  let specifier = parts[2]?.trim()
  if (specifier === "" ) throw new Error(`"${text}" has nothing between the parentheses`)
  if (name.startsWith("mcp__")) {
    if (specifier !== undefined && specifier !== "*") throw new Error(`"${text}": a rule for an MCP tool has no pattern, only the tool's name`)
    // As the model sees it, see plainName
    return { action, text, permission: "mcp", specifier: name.replaceAll(/[^\w*-]/g, "_") }
  }
  if (/^x_[a-z0-9_]+$/.test(name)) return { action, text, permission: "extension", specifier: name }
  const key = name.toLowerCase(), permission = Object.hasOwn(TOOLS, key) ? TOOLS[key]! : name
  if (action !== "allow" && permission === name && !Object.hasOwn(TOOLS, key) && !ELSEWHERE.test(key)) throw new Error(`"${text}": there is no tool called ${name}.${nearest(key)}`)
  if (NEVER_ASKED.has(permission) && action !== "allow" && (action === "ask" || (specifier !== undefined && specifier !== "*"))) {
    throw new Error(`"${text}": using ${name} is never asked about. A rule can only deny it as a whole: put "${name}" into "deny"`)
  }
  if (specifier === "*" || specifier === "**") specifier = undefined
  const wrong = action === "allow" || specifier === undefined ? undefined : never(name, permission, specifier, root)
  if (wrong) throw new Error(`"${text}" would never apply: ${wrong}`)
  if (permission === "webfetch") specifier = specifier?.replace(/^domain:\s+/, "domain:")
  // The same for a site without a page
  if (permission === "webfetch" && action !== "allow") specifier = specifier?.replace(/^(https?:\/\/[^/*?]+)\/?$/i, "$1/*")
  // ★ `Bash(curl)` in a deny was about a `curl` without any address, and stopped nothing. An allow stays what was written
  if (permission === "bash" && action !== "allow" && specifier !== undefined && !/[*?]/.test(specifier)) specifier += " *"
  // `git log:*`, the older way to write `git log *`
  const front = permission === "bash" && specifier?.endsWith(":*") ? specifier.slice(0, -2) : undefined
  if (front !== undefined) return { action, text, permission, specifier: `${front} *`, ...(action === "allow" ? {} : { other: specifier! }) }
  return { action, text, permission, ...(specifier === undefined ? {} : { specifier }) }
}

const unquoted = (text: string): string => text.replaceAll(/\\.|'[^']*'|"(?:[^"\\]|\\.)*"/gs, "_")
/** These tools ask whether they may be used at all, not for what */
const ASKED_WHOLE: ReadonlySet<string> = new Set(["task", "todo", "ask", "memory", "context", "environment", "recall", "exit_plan"])

/** Why nothing can ever match this pattern, with the right way to write it */
function never(name: string, permission: string, specifier: string, root: string | undefined): string | undefined {
  if (ASKED_WHOLE.has(permission)) return `${name} has no pattern. Write "${name}" for all of it`
  if (/^(["'`]).*\1$/s.test(specifier)) return `the quotes are taken for a part of it. Write "${name}(${specifier.slice(1, -1)})"`
  if (permission === "bash") {
    const sign = /&&|\|\||[;|<>&]/.exec(unquoted(specifier))?.[0]
    if (sign) return `a rule is compared with one command at a time, without redirects, and this one has "${sign}" in it. Write one rule for each command, like "Bash(git push *)", and "Edit(path)" for files that commands write`
    // `Bash(kubectl get pods,svc *)` is one command
    if (/,\s|\*,|^[^\s,]*,/.test(unquoted(specifier))) return `it has more than one command in it. Write one rule for each, like "Bash(git push *)". If the comma belongs to the command, write "?" in its place`
  }
  if ((permission === "grep" || permission === "glob") && specifier.includes("/")) return `for files and folders write "Read(${specifier})", which searches keep to as well`
  if (permission === "read" || permission === "edit") {
    if (specifier.startsWith("!")) return `"!" has no meaning here. An exception is a rule of its own, and "deny" is stronger than "allow"`
    if (/\{[^{}]*,[^{}]*\}/.test(specifier)) return "braces stand for themselves. Write one rule for each of the names in them"
    const literal = /^[^*?[]*/.exec(specifier)![0], isThere = root !== undefined && [specifier, literal, dirname(literal)].some((each) => /[,|(\s]/.test(each) && existsSync(resolve(root, each.replace(/^\/\//, "/").replace(/^~(?=\/)/, homedir()))))
    if (!isThere && (/[,|]|[?*+@!]\(/.test(specifier) || /^\S*[*.]\S*\s+(?:\S*\/)?[*.]/.test(specifier))) return 'it has more than one path in it. Write one rule for each. If the sign belongs to the name of a file, write "?" in its place'
    if (/^\$\{?\w/.test(specifier)) return `variables are not filled in. The home folder is "~/": "${name}(~/.ssh/**)"`
    const first = /^\/([^/*?[]+)/.exec(specifier)?.[1]
    if (first && root !== undefined && existsSync(`/${first}`) && !existsSync(join(root, first))) return `"/" is the project folder, which has no ${first}. Write "${name}(/${specifier})" for the ${first} of this computer, or "${name}(.${specifier})" for one in the project`
  }
  if (permission === "webfetch") {
    const domain = /^domain:\s*(.*)$/s.exec(specifier)?.[1], host = (domain ?? specifier).replace(/^\w+:\/\//, "").replace(/[/:].*$/s, "")
    if (/[,|]/.test(host)) return `it has more than one site in it. Write one rule for each, like "${name}(domain:${host.split(/[,|]/)[0]!.trim()})"`
    if (domain?.startsWith(".")) return `the sites below another one are "${name}(domain:*${host})"`
    if (domain !== undefined ? /[/:\s]/.test(domain) && !domain.startsWith("[") : !/^https?:\/\/|^\*.*[/*]/i.test(specifier)) return `a site is its name alone. Write "${name}(domain:${host})"`
  }
  return undefined
}

/** For a typing mistake: the name that takes at most two corrections */
function nearest(name: string): string {
  const distance = (a: string, b: string): number => {
    let row = Array.from({ length: b.length + 1 }, (_, at) => at)
    for (const [at, letter] of [...a].entries()) row = b.split("").reduce((next, other, to) => [...next, Math.min(next[to]! + 1, row[to + 1]! + 1, row[to]! + (letter === other ? 0 : 1))], [at + 1])
    return row.at(-1)!
  }
  const best = ["Bash", "Read", "Edit", "Write", "Grep", "Glob", "WebFetch", "WebSearch", "Agent", "Skill"].map((each) => ({ each, off: distance(name, each.toLowerCase()) })).toSorted((a, b) => a.off - b.off)[0]!
  return best.off <= 2 ? ` Did you mean ${best.each}?` : ""
}

export class UserRules {
  private readonly rules: UserRule[]
  private readonly paths = new Map<UserRule, PathPattern>()

  constructor(rules: readonly UserRule[], private readonly root: string) {
    this.rules = ACTIONS.flatMap((action) => rules.filter((rule) => rule.action === action))
  }

  get empty(): boolean { return this.rules.length === 0 }
  get list(): readonly UserRule[] { return this.rules }

  /** Is the whole tool denied, so there's no use in showing it to the model? */
  denies(toolID: string): boolean {
    const permission = TOOLS[toolID] ?? toolID
    return this.rules.some((rule) => rule.action === "deny" && (rule.permission === "mcp"
      ? toolID.startsWith("mcp__") && (rule.specifier === undefined || namesMcpTool(rule.specifier, toolID))
      : rule.permission === "extension" ? toolID.startsWith("x_") && (rule.specifier === undefined || rule.specifier === toolID)
      : rule.specifier === undefined && samePermission(rule, permission)))
  }

  /**
   * The strongest rule about a file, for tools that reach it without asking for a permission of their own
   *
   * @param real Where it really is, if the caller knows
   */
  file(path: string, mode: "read" | "write", real?: string): RuleVerdict | undefined {
    const permission = mode === "write" ? "edit" : "read"
    for (const rule of this.rules) {
      const hit = rule.permission === permission ? this.hit(rule, path, mode, mode === "write", undefined, real) : undefined
      if (hit) return verdictOf(rule, permission, hit)
    }
    return undefined
  }

  /** @param editing Edits in the workspace run by themselves in this mode, so an allowed command may have some with it */
  decide(input: AskInput, editing = false): RuleVerdict | undefined {
    if (this.empty) return undefined
    if (input.permission === "bash") {
      const view = shellView(input, this.root)
      return view ? this.shell(view, editing) : this.plain(input)
    }
    if (input.permission === "read" || input.permission === "edit") {
      const mode = input.permission === "edit" ? "write" : "read"
      const file = input.metadata?.["filePath"]
      const paths = typeof file === "string" ? [file] : input.patterns.map((pattern) => resolve(this.root, pattern))
      return strongest(paths.map((path) => this.file(path, mode)))
    }
    const own = this.plain(input)
    // Searching a folder reads it. Single files in it are left out by the tool, see PermissionGate.mayRead
    const folder = input.permission === "grep" || input.permission === "glob" ? input.metadata?.["path"] : undefined
    if (typeof folder !== "string" || own?.action === "deny") return own
    const reading = this.file(folder, "read") ?? this.file(join(folder, "*"), "read")
    return reading === undefined || reading.action === "allow" ? own : own?.action === "ask" ? own : reading
  }

  /** Could a rule that refuses or asks be about this line, and its text can't tell? */
  unreadable(view: ShellView): boolean {
    const rules = this.rules.filter((rule) => rule.action !== "allow" && ["bash", "edit", "read"].includes(rule.permission))
    if (rules.length === 0) return false
    const about = (permission: string) => rules.some((rule) => rule.permission === permission)
    if (!view.posix || !view.scan.complete || view.commands.some((each) => each.unread || (each.unclear.read && about("read")) || (each.unclear.write && about("edit")))) return true
    const named = rules.flatMap((rule) => (rule.permission === "bash" ? [rule.specifier, rule.other] : [])).filter((each) => each !== undefined)
    if (named.length === 0 || view.harmless) return false
    const hidden = hiddenIn(view.scan), found = view.commands.filter((each) => !each.harmless).map((each) => allInside(each.command))
    return hidden.unread || found.some((each) => each.words.some((words) => named.some((specifier) => mayBe(words, specifier)))) ||
      [...hidden.maybe, ...found.flatMap((each) => each.maybe)].some((words) => named.some((specifier) => isAbout(words, specifier)))
  }

  private plain(input: AskInput): RuleVerdict | undefined {
    return strongest(input.patterns.map((target) => {
      const rule = this.rules.find((each) => samePermission(each, input.permission) && matches(each, target))
      return rule && { action: rule.action, rule, permission: input.permission, target }
    }))
  }

  private shell(view: ShellView, editing: boolean): RuleVerdict | undefined {
    const whole = this.rules.find((rule) => rule.permission === "bash" && rule.specifier === undefined)
    if (whole?.action === "deny") return { action: "deny", rule: whole, permission: "bash", target: view.text }
    const inside = new Map<CommandView, Word[][]>()
    const insideOf = (each: CommandView) => {
      if (!inside.has(each)) inside.set(each, [...withSettings(each.command), ...allInside(each.command).words])
      return inside.get(each)!
    }
    let doubtful: RuleVerdict | undefined
    for (const action of ["deny", "ask"] as const) {
      for (const rule of this.rules) {
        if (rule.action !== action) continue
        if (rule === whole) return { action, rule, permission: "bash", target: view.text }
        for (const each of view.commands) {
          if (rule.permission === "bash") {
            if (insideOf(each).some((words) => [rule.specifier!, ...(rule.other ? [rule.other] : [])].some((one) => isAbout(words, one)))) return { action, rule, permission: "bash", target: each.command.raw }
          } else if (rule.permission === "read" || rule.permission === "edit") {
            const hit = this.touched(rule, each, rule.permission === "edit" ? "write" : "read")
            if (hit && !hit.doubtful) return verdictOf(rule, rule.permission, hit)
            if (hit) doubtful ??= verdictOf(rule, rule.permission, hit)
          }
        }
      }
    }
    if (doubtful) return doubtful
    if (whole) return { action: "allow", rule: whole, permission: "bash", target: view.text }
    const allowed = this.allowsAll(view, editing)
    return allowed && { action: "allow", rule: allowed, permission: "bash", target: view.text }
  }

  private touched(rule: UserRule, view: CommandView, mode: Mode): Hit | undefined {
    let doubtful: Hit | undefined
    for (const path of mode === "write" ? view.writes : view.reads) {
      const hit = this.hit(rule, path, mode, true, view.leavesOut)
      if (hit && !hit.doubtful) return hit
      doubtful ??= hit
    }
    for (const each of view.through) {
      if (each.mode !== mode) continue
      const hit = this.hit(rule, each.folder, mode, true, each.leavesOut)
      // A folder that belongs to the rule itself
      if (hit && !hit.within) return hit
      doubtful ??= hit && { ...hit, doubtful: true }
      doubtful ??= each.gone && this.gone(rule, each.folder, each.gone())
    }
    if (mode === "write") for (const folder of view.folders) if ([folder, join(folder, SOMETHING)].some((path) => this.hit(rule, path, mode, false))) return { path: folder }
    for (const path of doubtful ? [] : view.perhaps[mode]) doubtful ??= this.hit(rule, path, mode, true) && { path, doubtful: true }
    return doubtful
  }

  /** Is the rule about a file that is no longer there, and that an older commit may show? */
  private gone(rule: UserRule, folder: string, files: Iterable<string> | undefined): Hit | undefined {
    if (files === undefined) return { path: folder, doubtful: true }
    for (const path of files) if (within(path, folder) && this.hit(rule, path, "read", false, undefined, path)) return { path, doubtful: true }
    return undefined
  }

  /**
   * ★ An allow speaks for the command it names and for nothing that comes with it: every other
   *   command of the line has to be allowed or only look at things, and what it writes beside
   *   its work (`>`, `git diff --output=x`) may only go where an edit would run without a
   *   question, which in default is nowhere. In a loop, a condition or a group the same words
   *   can be another program.
   */
  private allowsAll(view: ShellView, editing: boolean): UserRule | undefined {
    const { scan } = view
    if (!view.posix || !scan.complete || (["background", "function", "control", "group"] as const).some((form) => scan.forms.has(form))) return undefined
    let first: UserRule | undefined
    for (const each of view.commands) {
      if (each.harmless === "looks" || (editing && each.harmless)) continue
      const rule = this.rules.find((one) => one.action === "allow" && one.permission === "bash" && this.allowsOne(one, each, view, editing))
      if (!rule) return undefined
      first ??= rule
    }
    return first
  }

  private allowsOne(rule: UserRule, view: CommandView, line: ShellView, editing: boolean): boolean {
    const { command } = view
    if (command.words.length === 0) return false
    if (![command, plainCommand(command)].some((each) => match(rule.specifier!, [...each.assignments, ...each.words].map((word) => word.raw).join(" ")))) return false
    // `find *` was written with searching in mind, not `find … -delete`, and `go test *` not with another program
    if (rule.specifier!.includes("*") && (line.scan.details.some((reason) => reason.kind === "structure" && reason.command === command) || (command.words[0]?.text === "go" && command.words.some(({ text }) => /^--?(?:exec|toolexec|vettool)(?:=|$)/.test(text))))) return false
    if (!view.beside.every((path) => path !== undefined && this.mayWrite(path, editing))) return false
    // Writing is the work of `cp` and `tar`, but `cp *` was no yes to a git hook
    const home = canonicalPath(this.root)
    return view.writes.every((path) => { const real = canonicalPath(path); return !(isProtectedPath(path, this.root) || isProtectedPath(real, home) || isSecretPath(path, this.root, real)) || this.mayWrite(path, editing) })
  }

  private mayWrite(path: string, editing: boolean): boolean {
    const real = canonicalPath(path)
    if (real === "/dev/null" || this.file(path, "write")?.action === "allow") return true
    return editing && within(real, canonicalPath(this.root)) && !isProtectedPath(real, canonicalPath(this.root)) && !isSecretPath(real, this.root)
  }

  /**
   * @param below Reading a folder reads what is in it, as `grep -r` does, and moving or deleting it does the same to all of that
   * @param leavesOut Which files in it stay out?
   * @param real Where it really is, if the caller knows
   */
  private hit(rule: UserRule, path: string, mode: Mode, below: boolean, leavesOut?: LeavesOut, real = canonicalPath(path)): Hit | undefined {
    if (rule.specifier === undefined) return { path }
    let pattern = this.paths.get(rule)
    if (!pattern) this.paths.set(rule, pattern = pathPattern(rule.specifier, this.root))
    const { matches, inside, anywhere } = pattern
    // An allow has to hold for what is really opened
    if (rule.action === "allow") return matches(real) ? { path } : undefined
    if (matches(path)) return { path }
    if (matches(real)) return { path: real }
    if (!below) return undefined
    // The folder that the rule is about, there or not
    if (!anywhere && [path, real].some((each) => inside.includes(each))) return { path }
    if (!isFolder(real)) return undefined
    const places = anywhere ? [real] : inside.flatMap((place) => (within(place, real) && existsSync(place) ? [place] : within(real, place) ? [real] : []))
    for (const place of new Set(places)) {
      // Everything goes with the folder, an empty one of the rule as well
      if (mode === "write" && !leavesOut && place !== real) return { path: place, within: real }
      const found = filesBelow(place)
      if (!found) return { path: place, within: real, doubtful: true }
      for (const file of found.files) {
        // Folders that aren't looked into stand among the files
        const target = found.links.has(file) && mode === "read" ? canonicalPath(file) : file, own = matches(file) || matches(`${file}/${SOMETHING}`)
        // Whether a program follows the links it comes across isn't known
        if ((own || matches(target)) && !leavesOut?.(file, real)) return { path: file, within: real, ...(own ? {} : { doubtful: true as const }) }
      }
    }
    return undefined
  }
}

function verdictOf(rule: UserRule, permission: string, { path, within, doubtful }: Hit): RuleVerdict {
  return { action: doubtful && rule.action === "deny" ? "ask" : rule.action, rule, permission, target: path, ...(within ? { within } : {}), ...(doubtful ? { doubtful } : {}) }
}

/** `NODE_ENV=production npm run deploy` for a rule that has the setting in it, and `export NODE_ENV=production` */
function withSettings({ assignments, words }: ShellCommand): Word[][] {
  const program = words[0]?.text ?? ""
  return [...(assignments.length > 0 ? [[...assignments, ...words], ...assignments.map((each) => [each, ...words])] : []), ...(/^(?:export|declare|typeset|readonly|local)$/.test(program) ? [words.slice(1)] : [])]
}

function strongest(verdicts: Array<RuleVerdict | undefined>): RuleVerdict | undefined {
  for (const action of ["deny", "ask"] as const) {
    const found = verdicts.find((each) => each?.action === action)
    if (found) return found
  }
  // One target without a rule, and the request is not allowed as a whole
  return verdicts.length > 0 && verdicts.every((each) => each !== undefined) ? verdicts[0] : undefined
}

function samePermission(rule: UserRule, permission: string): boolean {
  return rule.permission === permission || rule.permission.toLowerCase() === permission.toLowerCase()
}

function matches(rule: UserRule, target: string): boolean {
  const { specifier } = rule
  if (specifier === undefined) return true
  if (rule.permission === "mcp") {
    // The tools ask with `server/tool`; a rule uses the name the model sees
    const [server = "", ...tool] = target.split("/")
    return target === specifier || namesMcpTool(specifier, `mcp__${plainName(server)}__${plainName(tool.join("/"))}`)
  }
  if (rule.permission !== "webfetch") return match(specifier, target)
  // `localhost.` is the same host as `localhost`
  const plain = (host: string) => host.toLowerCase().replace(/\.$/, "")
  const domain = /^domain:(.+)$/.exec(specifier)?.[1]
  let url: URL
  try { url = new URL(target) } catch { return domain === undefined && match(specifier, target) }
  if (domain) return match(plain(domain), plain(url.hostname))
  // As the tool writes an address: `HTTPS://Example.com:443/a` is `https://example.com/a`
  const own = specifier.replace(/^(https?):\/\/([^/*?]*)/i, (_, scheme: string, host: string) => `${scheme.toLowerCase()}://${plain(host.replace(scheme.length > 4 ? /:443$/ : /:80$/, ""))}`).replace(/^(\w+:\/\/[^/*?]+)$/, "$1/")
  return [target, `${url.protocol}//${plain(url.hostname)}${url.port ? `:${url.port}` : ""}${url.pathname}${url.search}`].some((each) => match(own, each))
}

/** `mcp__github` stands for all its tools */
function namesMcpTool(specifier: string, id: string): boolean {
  return match(specifier, id) || id.startsWith(`${specifier}__`)
}

/** Has to agree with toolID in mcp/tools.ts */
function plainName(name: string): string {
  return name.replaceAll(/[^a-zA-Z0-9_-]/g, "_")
}

interface PathPattern {
  matches(path: string): boolean
  /** Where the files it is about are: the part before the first wildcard */
  inside: string[]
  /** There is no such part, as in `.env` or `*.pem`: anywhere below `inside` */
  anywhere: boolean
}

const FOLDED = process.platform === "darwin" || process.platform === "win32"

/**
 * .gitignore patterns: `*` stays in one folder, `**` doesn't, a pattern without a slash counts
 * at any depth, and whatever matches a folder matches everything in it. `//` starts at the
 * root of the disk, `~/` at home; everything else at the workspace.
 */
export function pathPattern(specifier: string, root: string): PathPattern {
  let base = root, pattern = specifier.replaceAll("\\\\", "/")
  if (pattern.startsWith("//")) { base = "/"; pattern = pattern.slice(2) }
  else if (pattern === "~" || pattern.startsWith("~/")) { base = homedir(); pattern = pattern.slice(2) }
  else if (pattern.startsWith("/") || pattern.startsWith("./")) pattern = pattern.replace(/^\.?\/+/, "")
  else if (!pattern.replace(/\/+$/, "").includes("/")) pattern = `**/${pattern}`
  pattern = pattern.replace(/\/+$/, "")
  const at = pattern.search(/[*?[]/)
  const literal = at < 0 ? pattern : pattern.slice(0, pattern.lastIndexOf("/", at) + 1)
  const rest = pattern.slice(literal.length)
  // The same place may have two names: /tmp is a link on macOS, a home folder can be one
  const starts = [...new Set([join(base, literal), canonicalPath(join(base, literal))].map((each) => each.replace(/(.)\/+$/, "$1")))]
  const flags = FOLDED ? "is" : "s"
  const expressions = starts.map((start) => new RegExp(`^${escape(start === "/" ? "" : start)}${rest === "" ? "" : `/${globSource(rest)}`}(?:/.*)?$`, flags))
  // ★ Elsewhere a backslash is a letter, and `s/process\.env/x/` no file called `.env`
  return { matches: (path) => expressions.some((each) => each.test(process.platform === "win32" ? path.replaceAll("\\", "/") : path)), inside: starts, anywhere: literal === "" && /[^*/]/.test(rest) }
}

function escape(text: string): string {
  return text.replaceAll("\\", "/").replaceAll(/[.+^${}()|[\]\\*?]/g, "\\$&")
}

function globSource(glob: string): string {
  let source = ""
  for (let at = 0; at < glob.length; at++) {
    const ch = glob[at]!
    if (glob.startsWith("**/", at)) { source += "(?:.*/)?"; at += 2 }
    else if (glob.startsWith("**", at)) { source += ".*"; at += 1 }
    else if (ch === "*") source += "[^/]*"
    else if (ch === "?") source += "[^/]"
    else if (ch === "[" && glob.indexOf("]", at + 2) > 0) {
      const end = glob.indexOf("]", at + 2)
      source += `[${glob.slice(at + 1, end).replace(/^!/, "^").replaceAll("\\", "\\\\")}]`
      at = end
    } else source += escape(ch)
  }
  return source
}
