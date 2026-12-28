/**
 * alfa's tools under the names, inputs and result texts a host program knows.
 *
 * Hosts pick an icon, draw a diff, and above all check a call against their own list of
 * sensitive paths and commands by tool name and field name. A tool they don't know by name is
 * shown as raw JSON at best, and runs unchecked at worst. So paths are absolute here, and a
 * call that goes through a wrapper (more_tools) is shown as the call it makes.
 */
import { isAbsolute, resolve } from "node:path"
import type { ToolPart } from "../session/schema.ts"
import { slugName } from "../tool/background.ts"
import { timeoutMs } from "../tool/bash.ts"
import { withoutNudge } from "../tool/todo.ts"

export interface WireTool {
  name: string
  input: Record<string, unknown>
}

export interface WireResult {
  text: string
  isError: boolean
  images?: Array<{ mediaType: string; data: string }>
}

/** What a call can't say by itself */
export interface ToolNaming {
  /** Relative paths are relative to this */
  cwd: string
  /** The id a host knows a background job or subagent by */
  taskID?(job: string): string | undefined
  /** The background command that this call started */
  command?(part: ToolPart): { id: string; file: string }
}

export const INTERRUPTED_CALL = "[Request interrupted by user for tool use]"
export const SKIPPED_ANSWER = "The user skipped this question."

const NAMES: Record<string, string> = {
  read: "Read", write: "Write", edit: "Edit", apply_patch: "Edit", bash: "Bash", grep: "Grep", glob: "Glob",
  webfetch: "WebFetch", websearch: "WebSearch", todo: "TodoWrite", ask: "AskUserQuestion", task: "Agent",
  message: "SendMessage", skill: "Skill", exit_plan: "ExitPlanMode",
}

/** The name in the list of tools. A single call may get another one, see wireTool */
export function wireToolName(id: string): string {
  return NAMES[id] ?? id
}

/** The model may write either vocabulary */
const TODO_STATUS: Record<string, string> = { active: "in_progress", in_progress: "in_progress", done: "completed", completed: "completed" }

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
const string = (value: unknown): string => typeof value === "string" ? value : ""
/** Fields without a value are left out: a host reads `limit: null` as a limit */
const given = (fields: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null && value !== ""))

/** The call behind a wrapper. `more_tools {name, arguments}` runs a tool that isn't declared */
export function innerCall(tool: string, raw: unknown): { tool: string; input: Record<string, unknown> } {
  const input = record(raw)
  if (tool !== "more_tools" || typeof input["name"] !== "string" || input["arguments"] === undefined) return { tool, input }
  return innerCall(input["name"], input["arguments"])
}

export function wireTool(tool: string, raw: unknown, naming: ToolNaming): WireTool {
  const { tool: id, input } = innerCall(tool, raw)
  const path = (value: unknown): string => {
    const text = string(value)
    return text === "" || isAbsolute(text) || text.startsWith("~") ? text : resolve(naming.cwd, text)
  }
  const name = wireToolName(id)
  switch (id) {
    case "read":
      return { name, input: given({ file_path: path(input["filePath"]), offset: input["offset"], limit: input["limit"] }) }
    case "write":
      return { name, input: { file_path: path(input["filePath"]), content: string(input["content"]) } }
    case "edit":
      return { name, input: { file_path: path(input["filePath"]), old_string: string(input["oldString"]), new_string: string(input["newString"]), ...(input["replaceAll"] === true ? { replace_all: true } : {}) } }
    case "apply_patch":
      return patchCall(record(input["operation"]), path)
    case "bash": {
      const command = string(input["command"]), workdir = path(input["workdir"])
      return { name, input: given({
        command: workdir && workdir !== naming.cwd ? `cd ${quote(workdir)} && ${command}` : command,
        description: input["description"],
        timeout: typeof input["timeout"] === "number" ? timeoutMs(input["timeout"]) : undefined,
        run_in_background: input["background"] === true ? true : undefined,
      }) }
    }
    case "grep":
      return { name, input: given({ pattern: input["pattern"], path: path(input["path"]), glob: input["include"] }) }
    case "glob":
      return { name, input: given({ pattern: input["pattern"], path: path(input["path"]) }) }
    case "todo": {
      const items = input["clear"] !== true && Array.isArray(input["items"]) ? input["items"].map(record) : []
      return { name, input: { todos: items.map((item) => ({ content: string(item["text"]), status: TODO_STATUS[string(item["status"])] ?? "pending", activeForm: string(item["text"]) })) } }
    }
    case "ask":
      return { name, input: { questions: (Array.isArray(input["questions"]) ? input["questions"] : []).map((one) => wireQuestion(record(one))) } }
    case "task":
      return { name, input: given({
        description: input["name"], prompt: input["prompt"], subagent_type: "general",
        name: slugName(string(input["name"])), model: input["model"], run_in_background: true,
      }) }
    case "message":
      // Without a recipient it only lists who there is
      if (!input["to"]) return { name: id, input }
      return { name, input: given({ to: input["to"], message: input["text"], wait: input["wait"] }) }
    case "skill":
      if (input["action"] === "library") return { name: id, input }
      return { name, input: given({ skill: input["name"] }) }
    case "job": {
      const job = string(input["id"])
      if (input["action"] === "list" || !job) return { name: id, input }
      return { name: input["action"] === "kill" ? "TaskStop" : "TaskOutput", input: { task_id: naming.taskID?.(job) ?? job } }
    }
    case "ssh":
      // `command` is the field a host checks, whatever the action is
      return { name, input: { ...input, command: string(input["command"]) || `ssh -G ${string(input["host"])}` } }
    default:
      return { name, input }
  }
}

/** One file per call. A deletion has no counterpart, but a path in it is still checked */
function patchCall(operation: Record<string, unknown>, path: (value: unknown) => string): WireTool {
  const file_path = path(operation["path"]), diff = string(operation["diff"]).split("\n")
  if (operation["type"] === "delete_file") return { name: "Delete", input: { file_path } }
  const side = (drop: string) => diff.filter((line) => !line.startsWith("@@") && !line.startsWith(drop)).map((line) => /^[ +-]/.test(line) ? line.slice(1) : line).join("\n")
  if (operation["type"] === "create_file") return { name: "Write", input: { file_path, content: side("-") } }
  return { name: "Edit", input: { file_path, old_string: side("+"), new_string: side("-") } }
}

export interface WireQuestion {
  question: string
  header: string
  multiSelect: boolean
  options: Array<{ label: string; description: string }>
}

const RECOMMENDED = " (Recommended)"

export function wireQuestion(raw: Record<string, unknown>): WireQuestion {
  const question = string(raw["question"]).replaceAll(/\s+/g, " ").trim()
  const options = (Array.isArray(raw["options"]) ? raw["options"] : []).map(record)
  // The recommended one first, as the terminal shows it; hosts recognise the suffix
  const ordered = [...options.filter((one) => one["recommended"] === true), ...options.filter((one) => one["recommended"] !== true)]
  return {
    question,
    // Nobody gave one, and the first letters of the question say nothing it doesn't
    header: "",
    multiSelect: raw["multiple"] === true,
    options: ordered.map((one) => ({ label: string(one["label"]).trim() + (one["recommended"] === true ? RECOMMENDED : ""), description: string(one["description"]) })),
  }
}

export const plainLabel = (label: string): string => label.endsWith(RECOMMENDED) ? label.slice(0, -RECOMMENDED.length) : label

const quote = (text: string): string => /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`

/** Undefined while the call is still running */
export function wireResult(part: ToolPart, naming: ToolNaming): WireResult | undefined {
  const { state } = part
  if (state.status === "error") return { text: state.metadata["interrupted"] === true ? INTERRUPTED_CALL : state.error, isError: true }
  if (state.status !== "completed") return undefined
  // Without what is written for the model alone: the reminder of its plan, a warning
  const { tool } = innerCall(part.tool, state.input), { metadata } = state, output = withoutNudge(state.output)
  const job = string(metadata["job"])
  switch (tool) {
    case "read":
      return { text: readText(output), isError: false }
    case "bash":
    case "ssh": {
      if (metadata["background"] === true && metadata["alive"] === true) {
        const started = naming.command?.(part)
        return { text: `Command running in background with ID: ${started?.id ?? job}.${started ? ` Output is being written to: ${started.file}` : ""}`, isError: false }
      }
      const shown = typeof metadata["displayOutput"] === "string" ? metadata["displayOutput"] : output.replace(/\n*<meta [^>]*\/>\s*$/, "")
      if (metadata["aborted"] === true) return { text: `${INTERRUPTED_CALL}\n${shown}`, isError: true }
      const exit = metadata["exit"]
      if (typeof exit === "number" && exit !== 0) return { text: `Exit code ${exit}\n${shown}`, isError: true }
      return { text: shown, isError: metadata["timedOut"] === true }
    }
    case "todo":
      return { text: output, isError: false }
    case "ask":
      return { text: askText(metadata["asked"]) ?? output, isError: false }
    case "exit_plan":
      // Hosts tell "approved" from "still planning" by this alone
      return { text: output, isError: "decision" in metadata && metadata["decision"] !== "approved" }
    case "task": {
      const id = naming.taskID?.(job) ?? job
      // Done before the call came back: the answer is in the result, as with a subagent that
      // was waited for
      if (metadata["answered"] !== undefined) return { text: `${output}\n\nagentId: ${id}`, isError: metadata["answered"] !== true }
      return { text: `Async agent launched successfully.\nagentId: ${id}\n${output}`, isError: false }
    }
    default:
      return {
        text: output,
        isError: metadata["failed"] === true,
        ...(Array.isArray(metadata["images"]) ? { images: metadata["images"] as NonNullable<WireResult["images"]> } : {}),
      }
  }
}

/** Numbered lines the way hosts recognise a file, without the wrapper written for the model */
function readText(output: string): string {
  const inner = /<(content|entries)>\n([\s\S]*?)\n?<\/\1>/.exec(output)?.[2] ?? output
  const lines = inner.replace(/\n+\((?:End of file|end of file)[^\n]*\)\s*$/, "").split("\n")
  let next: number | undefined
  return lines.map((line) => {
    const numbered = /^(\d+): ?/.exec(line)
    // Only the run of numbers counts: a file may contain a line like "3: x" of its own
    if (!numbered || (next !== undefined && Number(numbered[1]) !== next)) return line
    next = Number(numbered[1]) + 1
    return `${numbered[1]!.padStart(6)}\t${line.slice(numbered[0].length)}`
  }).join("\n")
}

/** `"question"="answer"` is how hosts find the answers again when they redraw the card */
function askText(raw: unknown): string | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const clean = (text: string) => text.replaceAll('"', "'")
  const pairs = raw.map(record).map((one) => {
    const answered = one["kind"] === "picked" || one["kind"] === "typed"
    return `"${clean(string(one["question"]))}"="${answered ? clean(string(one["answer"])) : SKIPPED_ANSWER}"`
  })
  return `The user has answered your questions: ${pairs.join(", ")}.`
}

/** The fields of a call that a host may change, and the tool's own names for them. A tool that isn't here is shown with its own */
const FIELDS: Record<string, Record<string, string>> = {
  read: { file_path: "filePath", offset: "offset", limit: "limit" },
  write: { file_path: "filePath", content: "content" },
  edit: { file_path: "filePath", old_string: "oldString", new_string: "newString", replace_all: "replaceAll" },
  bash: { command: "command", timeout: "timeout", run_in_background: "background" },
  grep: { pattern: "pattern", path: "path", glob: "include" }, glob: { pattern: "pattern", path: "path" },
  task: { prompt: "prompt", description: "name", model: "model" },
  message: { to: "to", message: "text", wait: "wait" },
  skill: { skill: "name" },
}
/** What hosts add to an answer about a question card, and some to every answer */
const ADDED = /^(?:answers|annotations)$/

/**
 * What a host changed in the input it was asked about, in the tool's own names and units.
 * Undefined = nothing. ★ In this protocol the answer takes the place of the whole input: a
 * field that is missing was taken away (its value here is undefined), and one that the tool
 * has was added. Looking only at fields in both ran `replace_all` after the user had taken
 * it out. A field the tool doesn't have says nothing about the call.
 *
 * ⚠ A tool from a server may have any name for its fields, so whatever was in the call is one:
 *   an issue went out with the `description` that the user had just cut.
 */
export function changedInput(sent: Record<string, unknown>, received: Record<string, unknown>, tool = ""): Record<string, unknown> | undefined {
  // Some answer with an empty object for "as it is"
  if (Object.keys(received).length === 0) return undefined
  const { [tool]: fields } = FIELDS, changes: Record<string, unknown> = {}
  for (const key of new Set([...Object.keys(sent), ...Object.keys(received)])) {
    const own = fields ? fields[key] : key, now = received[key]
    if (own === undefined || inOrder(now) === inOrder(sent[key])) continue
    if (!(key in sent) && (now === undefined || now === null || (fields ? now === false : ADDED.test(key)))) continue
    changes[own] = key === "timeout" && tool === "bash" && typeof now === "number" ? now / 1_000 : fields ? now ?? undefined : now
  }
  return Object.keys(changes).length === 0 ? undefined : changes
}

/**
 * The call as the model has to send it, also behind a wrapper.
 *
 * ★ A folder of its own is shown as `cd folder && ` in front of the command (`shown`, see
 *   wireTool). What came back is the whole truth: without that front the call has no folder.
 */
export function withChanges(tool: string, input: Record<string, unknown>, changes: Record<string, unknown>, shown: Record<string, unknown> = {}): Record<string, unknown> {
  if (innerCall(tool, input).tool !== tool) return { ...input, arguments: withChanges(string(input["name"]), record(input["arguments"]), changes, shown) }
  const command = string(changes["command"])
  if (tool === "bash" && command && input["workdir"] !== undefined) {
    const before = string(shown["command"]), front = before.slice(0, before.length - string(input["command"]).length)
    changes = { ...changes, ...(front && command.startsWith(front) ? { command: command.slice(front.length) } : { workdir: undefined }) }
  }
  return Object.fromEntries(Object.entries({ ...input, ...changes }).filter(([, value]) => value !== undefined))
}

/** The same call, in whatever order its fields come */
export const callKey = (tool: string, input: unknown): string => `${tool} ${inOrder(input)}`

function inOrder(input: unknown): string | undefined {
  return JSON.stringify(input, (_, value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1))) : value)
}
