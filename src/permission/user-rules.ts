/**
 * The rules a user writes: `permissions: { allow, ask, deny }` in config.json, and the same
 * from a host program. The notation is Claude Code's, `Bash(git push *)`, `Edit(//etc/**)`,
 * because people and host programs already have lists in it. Deny is stronger than ask, ask is
 * stronger than allow, whatever the order.
 *
 * ★ A rule is a guardrail against what the model does in the ordinary way, matched on the plain
 *   text of a line. A program can open any file and start any other in ways its text doesn't
 *   show; the border against that is the sandbox and the operating system. This code went after
 *   every new spelling for a while, and at the end refused `black .` and `npx eslint src/docker`.
 *   So there are three answers: a deny that matches refuses, an ask that matches asks, and in
 *   everything else the mode decides. test/rules-shell.test.ts has the table of what is in and
 *   what is out.
 *
 * ⚠ A rule that can't be read is an error, never skipped: whoever wrote a deny believes that
 *   it holds. The same for one that can be read and is about nothing, `Bash(a && b)` or
 *   `Read(/etc/passwd)`, see broken(). Not for an allow: nothing is left open by it.
 */
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { domainToASCII } from "node:url"
import { canonicalPath, oneForm, within } from "../fs/guard.ts"
import type { Word } from "../tool/bash/parse.ts"
import { baseName, plainCommand } from "../tool/bash/scan.ts"
import type { AskInput } from "../tool/types.ts"
import { isGuarded } from "./auto/protected.ts"
import type { Action } from "./rules.ts"
import type { CommandView, ShellView } from "./shell.ts"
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
  /** The rule is about commands, and which program this one starts shows only when it runs. Then somebody is asked */
  unknown?: true
}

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
    // As the model sees it, see plainName()
    return { action, text, permission: "mcp", specifier: name.replaceAll(/[^\w*-]/g, "_") }
  }
  if (/^x_[a-z0-9_]+$/.test(name)) return { action, text, permission: "extension", specifier: name }
  const key = name.toLowerCase(), permission = Object.hasOwn(TOOLS, key) ? TOOLS[key]! : name
  if (action !== "allow" && permission === name && !Object.hasOwn(TOOLS, key) && !ELSEWHERE.test(key)) throw new Error(`"${text}": there is no tool called ${name}.${nearest(key)}`)
  if (NEVER_ASKED.has(permission) && action !== "allow" && (action === "ask" || (specifier !== undefined && specifier !== "*"))) {
    throw new Error(`"${text}": using ${name} is never asked about. A rule can only deny it as a whole: put "${name}" into "deny"`)
  }
  if (specifier === "*" || specifier === "**") specifier = undefined
  const wrong = action === "allow" || specifier === undefined ? undefined : broken(name, permission, specifier, root)
  if (wrong) throw new Error(`"${text}" would never apply: ${wrong}`)
  if (permission === "webfetch") specifier = specifier?.replace(/^domain:\s+/, "domain:")
  // The same for a site without a page
  if (permission === "webfetch" && action !== "allow") specifier = specifier?.replace(/^(https?:\/\/[^/*?]+)\/?$/i, "$1/*")
  // ★ `Bash(curl)` in a deny was about a `curl` without any address, and stopped nothing. An allow stays what was written
  if (permission === "bash" && action !== "allow" && specifier !== undefined && !/[*?]/.test(specifier)) specifier += " *"
  return { action, text, permission, ...(specifier === undefined ? {} : { specifier }) }
}

const unquoted = (text: string): string => text.replaceAll(/\\.|'[^']*'|"(?:[^"\\]|\\.)*"/gs, "_")
/** These tools ask whether they may be used at all, not for what */
const ASKED_WHOLE: ReadonlySet<string> = new Set(["task", "todo", "ask", "memory", "context", "environment", "recall", "exit_plan"])

/** Does every bracket have its partner? */
function balanced(text: string, [open, close]: string): boolean {
  let depth = 0
  for (const letter of text) if ((depth += letter === open ? 1 : letter === close ? -1 : 0) < 0) return false
  return depth === 0
}

/** Why nothing can ever match this pattern, with the right way to write it */
function broken(name: string, permission: string, specifier: string, root: string | undefined): string | undefined {
  const plain = unquoted(specifier), isFile = permission === "read" || permission === "edit"
  if (ASKED_WHOLE.has(permission)) return `${name} has no pattern. Write "${name}" for all of it`
  if (permission === "mcp") return `a tool of an MCP server goes by the name the model sees, "mcp__server__tool", or "mcp__server" for all of them`
  if (/^(["'`]).*\1$/s.test(specifier)) return `the quotes are taken for a part of it. Write "${name}(${specifier.slice(1, -1)})"`
  if (!balanced(plain, "()") || (isFile && !balanced(plain, "[]"))) return `a bracket has no partner. If it belongs to a name, write "?" in its place`
  if (permission === "bash") {
    const sign = /&&|\|\||[;|<>&]/.exec(plain)?.[0]
    if (sign) return `a rule is compared with one command at a time, without redirects, and this one has "${sign}" in it. Write one rule for each command, like "Bash(git push *)", and "Edit(path)" for files that commands write`
    // `Bash(kubectl get pods,svc *)` is one command
    if (/,\s|\*,|^[^\s,]*,|^(\S+)\s.*,\1(?:\s|$)/.test(plain)) return `it has more than one command in it. Write one rule for each, like "Bash(git push *)". If the comma belongs to the command, write "?" in its place`
  }
  if ((permission === "grep" || permission === "glob") && specifier.includes("/")) return `for files and folders write "Read(${specifier})", which searches keep to as well`
  if (isFile) {
    if (WINDOWS && specifier.startsWith("\\\\")) return "a rule can't name a folder of another computer. Give it a drive letter in Windows and name that"
    if (specifier.startsWith("!")) return `"!" has no meaning here. An exception is a rule of its own, and "deny" is stronger than "allow"`
    if (/\{[^{}]*,[^{}]*\}/.test(specifier)) return "braces stand for themselves. Write one rule for each of the names in them"
    if (/^\$\{?\w/.test(specifier)) return `variables are not filled in. The home folder is "~/": "${name}(~/.ssh/**)"`
    const literal = /^[^*?[]*/.exec(specifier)![0], isThere = root !== undefined && [specifier, literal, dirname(literal)].some((each) => /[,|(\s]/.test(each) && existsSync(resolve(root, each.replace(/^\/\//, "/").replace(/^~(?=\/)/, homedir()))))
    if (!isThere && (/[,|]|[?*+@!]\(/.test(specifier) || /^\S*(?:\*\S*|\.\w+)\s+(?:\S*[*.\/]|id_)/.test(specifier))) return 'it has more than one path in it. Write one rule for each. If the sign belongs to the name of a file, write "?" in its place'
    const user = /^~[a-z_][\w-]*(?=\/)/.exec(specifier)?.[0]
    if (user && !(root !== undefined && existsSync(join(root, user)))) return `the home folder of somebody else is not filled in. Write "${name}(/${join(dirname(homedir()), specifier.slice(1))})"`
    const first = /^\/([^/*?[]+)/.exec(specifier)?.[1]
    if (first && !(WINDOWS && DRIVE.test(specifier)) && root !== undefined && existsSync(`/${first}`) && !existsSync(join(root, first))) return `"/" is the project folder, which has no ${first}. Write "${name}(/${specifier})" for the ${first} of this computer, or "${name}(.${specifier})" for one in the project`
  }
  if (permission === "webfetch") {
    const domain = /^domain:\s*(.*)$/s.exec(specifier)?.[1], host = (domain ?? specifier).replace(/^\w+:\/\//, "").replace(/[/:].*$/s, "")
    if (/[,|]/.test(host)) return `it has more than one site in it. Write one rule for each, like "${name}(domain:${host.split(/[,|]/)[0]!.trim()})"`
    if (domain === "") return `it names no site. Write "${name}(domain:example.com)"`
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
  /** The strongest first */
  private readonly rules: UserRule[]
  private readonly paths = new Map<UserRule, PathPattern>()
  private begins: string[] | undefined

  constructor(rules: readonly UserRule[], private readonly root: string) {
    this.rules = ACTIONS.flatMap((action) => rules.filter((rule) => rule.action === action))
  }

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
   * The strongest rule about a file.
   * @param real Where it really is, if the caller knows
   */
  file(path: string, mode: "read" | "write", real?: string): RuleVerdict | undefined {
    const permission = mode === "write" ? "edit" : "read", about = this.rules.filter((rule) => rule.permission === permission)
    if (about.length === 0) return undefined
    const place = real ?? canonicalPath(path), rule = about.find((each) => this.covers(each, path, place))
    // Of a link's two names the one that the rule is about
    return rule && { action: rule.action, rule, permission, target: this.covers(rule, path, path) ? path : place }
  }

  /**
   * @param view What the bash tool wants to run, read by shell.ts
   * @param editing Edits in the workspace run by themselves in this mode, so an allowed command may have some with it
   */
  decide(input: AskInput, view: ShellView | undefined, editing = false): RuleVerdict | undefined {
    if (this.rules.length === 0) return undefined
    if (view) return this.shell(view, editing)
    if (input.permission === "read" || input.permission === "edit") {
      return strongest(input.patterns.map((pattern) => this.file(resolve(this.root, pattern), input.permission === "edit" ? "write" : "read")))
    }
    const own = strongest(input.patterns.map((target) => {
      const rule = this.rules.find((each) => samePermission(each, input.permission) && matches(each, target))
      return rule && { action: rule.action, rule, permission: input.permission, target }
    }))
    // Searching a folder reads it. ★ An ask is no question here: the tool leaves such files out and
    // names them, and the question comes with `read`. After a yes to a grep it had found nothing
    const folder = input.permission === "grep" || input.permission === "glob" ? input.metadata?.["path"] : undefined
    const reading = typeof folder === "string" && own?.action !== "deny" ? this.file(folder, "read") : undefined
    return reading?.action === "deny" ? reading : own
  }

  /** Does a deny or an ask about reading begin with a place in this folder? */
  beginsBelow(folder: string): boolean {
    this.begins ??= this.rules.flatMap((rule) => (rule.action !== "allow" && rule.permission === "read" && rule.specifier !== undefined ? parted(rule.specifier, this.root).starts : []))
    return this.begins.some((start) => within(start, folder))
  }

  private shell(view: ShellView, editing: boolean): RuleVerdict | undefined {
    const about = (rule: UserRule): string | undefined => {
      if (rule.permission === "bash") {
        const { specifier } = rule
        return specifier === undefined ? view.text : view.commands.find((each) => each.runs.some((run) => run.stages.some((words) => names(specifier, words))))?.command.raw
      }
      if (rule.permission !== "read" && rule.permission !== "edit") return undefined
      for (const { runs } of view.commands) for (const run of runs) {
        const found = run[rule.permission === "read" ? "reads" : "writes"].find((path) => this.covers(rule, path, canonicalPath(path)))
        if (found !== undefined) return found
      }
      return undefined
    }
    for (const rule of this.rules) {
      const target = rule.action === "allow" ? undefined : about(rule)
      if (target !== undefined) return { action: rule.action, rule, permission: rule.permission, target }
    }
    const strict = this.rules.find((rule) => rule.action !== "allow" && rule.permission === "bash"), hidden = strict && view.commands.find((each) => each.runs.some((run) => run.unknown))
    if (hidden) return { action: "ask", rule: strict, permission: "bash", target: hidden.command.raw, unknown: true }
    const allow = this.rules.find((rule) => rule.action === "allow" && rule.permission === "bash" && rule.specifier === undefined) ?? this.allowsAll(view, editing)
    return allow && { action: "allow", rule: allow, permission: "bash", target: view.text }
  }

  /**
   * ★ An allow speaks for the command it names as it stands there, and for nothing that comes
   *   with it: every other command of the line has to be allowed or only look at things, and a
   *   redirect may only go where an edit would run without a question, which in default is
   *   nowhere. In a loop, a condition or a group the same words can be another program.
   */
  private allowsAll(view: ShellView, editing: boolean): UserRule | undefined {
    const { scan } = view
    if (!view.posix || !scan.complete || (["background", "function", "control", "group"] as const).some((form) => scan.forms.has(form))) return undefined
    let first: UserRule | undefined
    for (const each of view.commands) {
      const rule = this.allowing(each, view, editing)
      if (!rule && each.harmless !== "looks" && !(editing && each.harmless)) return undefined
      first ??= rule
    }
    return first
  }

  /** The allow that speaks for this command of the line. One that only looks may have one too, for the file outside that it shows */
  allowing(each: CommandView, view: ShellView, editing: boolean): UserRule | undefined {
    return this.rules.find((one) => one.action === "allow" && one.permission === "bash" && (one.specifier === undefined || this.allowsOne(one.specifier, each, view, editing)))
  }

  private allowsOne(specifier: string, { command, runs }: CommandView, line: ShellView, editing: boolean): boolean {
    const lines = [command, plainCommand(command)].map((each) => [...each.assignments, ...each.words].map((word) => word.raw).join(" "))
    if (command.words.length === 0 || !prefixForms(specifier).some((pattern) => lines.some((each) => match(pattern, each)))) return false
    // `find *` was written with searching in mind, not `find … -delete`
    if (specifier.includes("*") && line.scan.details.some((reason) => reason.kind === "structure" && reason.command === command)) return false
    // Writing is the work of `cp` and `tar`, but `cp *` was no yes to a git hook
    return runs.every((run) => run.redirects.every((path) => path !== undefined && this.mayWrite(path, editing)) && run.writes.every((path) => !isGuarded(path, this.root) || this.mayWrite(path, editing)))
  }

  private mayWrite(path: string, editing: boolean): boolean {
    return this.file(path, "write")?.action === "allow" || (editing && within(canonicalPath(path), canonicalPath(this.root)) && !isGuarded(path, this.root))
  }

  private covers(rule: UserRule, path: string, real: string): boolean {
    if (rule.specifier === undefined) return true
    let pattern = this.paths.get(rule)
    if (!pattern) this.paths.set(rule, pattern = pathPattern(rule.specifier, this.root))
    // An allow has to hold for what is really opened
    return pattern(real) || (rule.action !== "allow" && pattern(path))
  }
}

/** `npm run test:*` is `npm run test` with anything behind it, and `npm run test:unit` */
const prefixForms = (rule: string): string[] => (rule.endsWith(":*") ? [`${rule.slice(0, -2)} *`, rule] : [rule])

/** Quotes, extra blanks and the folder of the program make no difference, in the line and in the rule */
function names(specifier: string, words: readonly Word[]): boolean {
  const rule = specifier.replaceAll(/\s+/g, " "), [head = ""] = rule.split(" "), texts = words.map((word) => word.text), lines = [texts, words.map((word) => word.raw), [baseName(texts[0]!), ...texts.slice(1)]].map((each) => each.join(" "))
  const own = baseName(head)
  // `./scripts/*` without its folder would be every program
  return [rule, ...(own === head || own === "" || /[*?]/.test(own) ? [] : [own + rule.slice(head.length)])]
    .flatMap(prefixForms).some((each) => lines.some((line) => match(each, line)))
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
  const plain = (host: string) => (domainToASCII(host) || host.toLowerCase()).replace(/\.$/, "")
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

export type PathPattern = (path: string) => boolean

const WINDOWS = process.platform === "win32", FOLDED = process.platform === "darwin" || WINDOWS

/**
 * .gitignore patterns: `*` stays in one folder, `**` doesn't, a pattern without a slash counts
 * at any depth, and whatever matches a folder matches everything in it; `x/**` is about the
 * folder x as well. `//` starts at the root of the disk, `~/` at home; everything else at the
 * workspace. On Windows `//c/x`, `C:/x` and `C:\x` are on that drive, and `//**` is on any.
 */
export function pathPattern(specifier: string, root: string): PathPattern {
  const { starts, rest } = parted(oneForm(specifier), root)
  const expressions = starts.map((start) => new RegExp(`^${start === "" && WINDOWS ? "[a-z]:" : escape(oneForm(start))}${rest === "" ? "" : `/${globSource(rest, start)}`}(?:/.*)?$`, FOLDED ? "is" : "s"))
  // ★ Elsewhere a backslash is a letter
  return (path) => expressions.some((each) => each.test(WINDOWS ? path.replaceAll("\\", "/") : oneForm(path)))
}

/** The folder that a pattern begins with, under both its names if it has two: /tmp is a link on macOS, a home folder can be one */
function parted(specifier: string, root: string): { starts: string[]; rest: string } {
  let base = root, pattern = specifier.replaceAll("\\\\", "/")
  if (WINDOWS) pattern = pattern.replace(/\\(?![[\]])/g, "/")
  const drive = WINDOWS ? DRIVE.exec(pattern) : null
  if (drive) { base = `${(drive[1] ?? drive[2])!}:\\`; pattern = pattern.slice(drive[0].length) }
  else if (pattern.startsWith("//")) { base = "/"; pattern = pattern.slice(2) }
  else if (pattern === "~" || pattern.startsWith("~/")) { base = homedir(); pattern = pattern.slice(2) }
  else if (/^\.?(?:\/|$)/.test(pattern)) pattern = pattern.replace(/^\.?\/*/, "")
  else if (!pattern.replace(/\/+$/, "").includes("/")) pattern = `**/${pattern}`
  pattern = pattern.replace(/(?:\/\*\*)?\/*$/, "")
  const at = pattern.search(/[*?[\\]/)
  const literal = at < 0 ? pattern : pattern.slice(0, pattern.lastIndexOf("/", at) + 1), rest = pattern.slice(literal.length)
  if (WINDOWS && base === "/" && literal === "") return { starts: [""], rest }
  return { starts: [...new Set([join(base, literal), canonicalPath(join(base, literal))].map((each) => each.replace(WINDOWS ? /[\\/]+$/ : /\/+$/, "")))], rest }
}

/** `C:/x`, also with slashes in front, and `//c/x` */
const DRIVE = /^\/*([a-z]):(?:\/|$)|^\/\/([a-z])(?:\/|$)/i

const escape = (text: string): string => text.replaceAll("\\", "/").replaceAll(/[.+^${}()|[\]*?]/g, "\\$&")

/** @param base The folder it starts in */
function globSource(glob: string, base: string): string {
  let source = ""
  for (let at = 0; at < glob.length; at++) {
    const ch = glob[at]!, brackets = /^\[(?:\[[^\][/]+\]|[^\][/]+)\]/.exec(glob.slice(at))?.[0]
    if (glob.startsWith("**/", at)) { source += "(?:.*/)?"; at += 2 }
    else if (glob.startsWith("**", at)) { source += ".*"; at += 1 }
    else if (ch === "*") source += "[^/]*"
    else if (ch === "?") source += "[^/]"
    else if (brackets) { source += bracketSource(brackets, glob.slice(0, at), glob.slice(at + brackets.length).split("/")[0]!, base); at += brackets.length - 1 }
    // `app/\[id\]/page.tsx`, as .gitignore wants a bracket that is one
    else if (ch === "\\" && /[[\]*?]/.test(glob[at + 1] ?? "")) source += `\\${glob[++at]}`
    else source += escape(ch)
  }
  return source
}

/**
 * ★ `[id]` is one letter, i or d, for .gitignore, and a folder of that name for Next.js and its
 *   like. The name counts if it is there, or if nobody would write such letters (`[...slug]`).
 *   Where that can't be told, both do: the folder may not have been made yet.
 */
function bracketSource(brackets: string, front: string, behind: string, base: string): string {
  const name = escape(brackets), letters = brackets.slice(1, -1), once = letters.replace(/^[!^]/, "").replaceAll(/.-./g, "")
  const isWild = /[*?[]/.test(front + behind)
  const letter = `[${letters.replace(/^!/, "^").replaceAll("\\", "\\\\")}]`
  if (letters.startsWith("[") || new Set(once).size < once.length || !compiles(letter) || (!isWild && existsSync(join(base, front + brackets + behind)))) return name
  return `(?:${name}|${letter})`
}

/** `[z-a]` is no letter at all */
function compiles(source: string): boolean {
  try { return new RegExp(source) !== undefined } catch { return false }
}
