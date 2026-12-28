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
 * tell: redirects and the usual file commands. `Read(...)` the same for reading. A command
 * can still open a file in ways its text doesn't show; that needs a sandbox, not a rule.
 *
 * ⚠ A rule that can't be read is an error, never skipped: whoever wrote a deny believes that
 *   it holds.
 */
import { existsSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { canonicalPath, within } from "../fs/guard.ts"
import type { AskInput } from "../tool/types.ts"
import type { Action } from "./rules.ts"
import { filesBelow, shellView, unwrapped, type CommandView, type ShellView } from "./shell.ts"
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
}

/** What a rule decides about a request, and on which of its targets */
export interface RuleVerdict {
  action: Action
  rule: UserRule
  permission: string
  target: string
}

/** Names from other agents and alfa's own tool names → the key the tool asks with */
const TOOLS: Record<string, string> = {
  bash: "bash", shell: "bash",
  read: "read", edit: "edit", write: "edit", multiedit: "edit", notebookedit: "edit", apply_patch: "edit",
  grep: "grep", glob: "glob", webfetch: "webfetch", websearch: "websearch",
  task: "task", agent: "task", todo: "todo", todowrite: "todo", askuserquestion: "ask",
}

const ACTIONS = ["deny", "ask", "allow"] as const

/** @throws Error naming the rule that can't be read */
export function parseRules(rules: PermissionRules): UserRule[] {
  return ACTIONS.flatMap((action) => (rules[action] ?? []).map((text) => parseRule(action, text)))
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

function parseRule(action: Action, text: string): UserRule {
  const parts = /^\s*(mcp__[\w.*-]+|[A-Za-z][\w.-]*)\s*(?:\((.*)\))?\s*$/s.exec(text)
  if (!parts) throw new Error(`"${text}" is not a rule. Write Tool or Tool(pattern), like "Bash(git push *)" or "Edit(//etc/**)"`)
  const name = parts[1]!
  let specifier = parts[2]?.trim()
  if (specifier === "" ) throw new Error(`"${text}" has nothing between the parentheses`)
  if (name.startsWith("mcp__")) {
    if (specifier !== undefined && specifier !== "*") throw new Error(`"${text}": a rule for an MCP tool has no pattern, only the tool's name`)
    return { action, text, permission: "mcp", specifier: name }
  }
  const permission = TOOLS[name.toLowerCase()] ?? name
  if (specifier === "*" || specifier === "**") specifier = undefined
  // `git log:*`, the older way to write `git log *`
  if (permission === "bash" && specifier?.endsWith(":*")) specifier = `${specifier.slice(0, -2)} *`
  return { action, text, permission, ...(specifier === undefined ? {} : { specifier }) }
}

export class UserRules {
  private readonly rules: UserRule[]
  private readonly paths = new Map<UserRule, PathPattern>()

  constructor(rules: readonly UserRule[], private readonly root: string) {
    this.rules = ACTIONS.flatMap((action) => rules.filter((rule) => rule.action === action))
  }

  get empty(): boolean { return this.rules.length === 0 }

  /** Is the whole tool denied, so there's no use in showing it to the model? */
  denies(toolID: string): boolean {
    const permission = TOOLS[toolID] ?? toolID
    return this.rules.some((rule) => rule.action === "deny" && (rule.permission === "mcp"
      ? toolID.startsWith("mcp__") && (rule.specifier === undefined || namesMcpTool(rule.specifier, toolID))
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
      if (rule.permission === permission && this.hits(rule, path, mode, false, real)) return { action: rule.action, rule, permission, target: path }
    }
    return undefined
  }

  decide(input: AskInput): RuleVerdict | undefined {
    if (this.empty) return undefined
    if (input.permission === "bash") {
      const view = shellView(input, this.root)
      return view ? this.shell(view) : this.plain(input)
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

  /** Could a rule that refuses or asks be about this command? Then it has to be readable */
  restrictsShell(): boolean {
    return this.rules.some((rule) => rule.action !== "allow" && ["bash", "edit", "read"].includes(rule.permission))
  }

  private plain(input: AskInput): RuleVerdict | undefined {
    return strongest(input.patterns.map((target) => {
      const rule = this.rules.find((each) => samePermission(each, input.permission) && matches(each, target))
      return rule && { action: rule.action, rule, permission: input.permission, target }
    }))
  }

  private shell(view: ShellView): RuleVerdict | undefined {
    const whole = this.rules.find((rule) => rule.permission === "bash" && rule.specifier === undefined)
    if (whole?.action === "deny") return { action: "deny", rule: whole, permission: "bash", target: view.text }
    for (const action of ["deny", "ask"] as const) {
      for (const rule of this.rules) {
        if (rule.action !== action) continue
        if (rule === whole) return { action, rule, permission: "bash", target: view.text }
        for (const each of view.commands) {
          if (rule.permission === "bash") {
            if (unwrapped(each.command).some((form) => match(rule.specifier!, form.text))) return { action, rule, permission: "bash", target: each.command.raw }
          } else if (rule.permission === "read" || rule.permission === "edit") {
            const mode = rule.permission === "edit" ? "write" : "read"
            const path = (mode === "write" ? each.writes : each.reads).find((one) => this.hits(rule, one, mode, true))
            if (path !== undefined) return { action, rule, permission: rule.permission, target: path }
          }
        }
      }
    }
    if (whole) return { action: "allow", rule: whole, permission: "bash", target: view.text }
    const allowed = this.allowsAll(view)
    return allowed && { action: "allow", rule: allowed, permission: "bash", target: view.text }
  }

  /**
   * ★ An allow speaks for the command it names and for nothing that comes with it: every other
   *   command of the line has to be allowed or only look at things, and a redirect may write
   *   only where an edit would run without a question.
   */
  private allowsAll(view: ShellView): UserRule | undefined {
    const { scan } = view
    if (!view.posix || !scan.complete || scan.forms.has("background") || scan.forms.has("function")) return undefined
    let first: UserRule | undefined
    for (const each of view.commands) {
      if (each.quiet) continue
      const rule = this.rules.find((one) => one.action === "allow" && one.permission === "bash" && this.allowsOne(one, each, view))
      if (!rule) return undefined
      first ??= rule
    }
    return first
  }

  private allowsOne(rule: UserRule, view: CommandView, line: ShellView): boolean {
    const { command } = view
    if (command.words.length === 0) return false
    const text = [...command.assignments, ...command.words].map((word) => word.raw).join(" ")
    if (!match(rule.specifier!, text)) return false
    // `find *` was written with searching in mind, not `find … -delete`
    if (rule.specifier!.includes("*") && line.scan.details.some((reason) => reason.kind === "structure" && reason.command === command)) return false
    return command.redirects.length === 0 || view.redirected.every((path) => path !== undefined && this.mayWrite(path))
  }

  private mayWrite(path: string): boolean {
    const real = canonicalPath(path)
    if (real === "/dev/null" || this.file(path, "write")?.action === "allow") return true
    return within(real, canonicalPath(this.root)) && !isProtectedPath(real, canonicalPath(this.root)) && !isSecretPath(real, this.root)
  }

  /** @param deep Reading a folder reads what is in it, as `grep -r` does */
  private hits(rule: UserRule, path: string, mode: "read" | "write", deep = false, real = canonicalPath(path)): boolean {
    if (rule.specifier === undefined) return true
    let pattern = this.paths.get(rule)
    if (!pattern) this.paths.set(rule, pattern = pathPattern(rule.specifier, this.root))
    const { matches, inside } = pattern
    // An allow has to hold for what is really opened
    if (rule.action === "allow") return matches(real)
    if (matches(real) || matches(path)) return true
    // Moving or deleting a folder does it to everything inside
    if (mode === "write") return inside.some((place) => within(place, real)) && existsSync(real)
    return deep && isFolder(real) && (filesBelow(real)?.some((file) => matches(file)) ?? true)
  }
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
  const domain = rule.permission === "webfetch" ? /^domain:(.+)$/.exec(specifier)?.[1] : undefined
  if (domain) {
    try { return match(domain.toLowerCase(), new URL(target).hostname) } catch { return false }
  }
  return match(specifier, target)
}

/** `mcp__github` stands for all its tools */
function namesMcpTool(specifier: string, id: string): boolean {
  return match(specifier, id) || id.startsWith(`${specifier}__`)
}

function isFolder(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true
}

/** Has to agree with toolID in mcp/tools.ts */
function plainName(name: string): string {
  return name.replaceAll(/[^a-zA-Z0-9_-]/g, "_")
}

interface PathPattern {
  matches(path: string): boolean
  /** Where the files it is about are: the part before the first wildcard */
  inside: string[]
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
  return { matches: (path) => expressions.some((each) => each.test(path.replaceAll("\\", "/"))), inside: starts }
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
